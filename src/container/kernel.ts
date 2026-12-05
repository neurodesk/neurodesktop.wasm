import type { Subprocess } from "unkernel";
import type { ContainerRuntime } from "./runtime.ts";
import script from "./kernel.py?raw";

export interface CompleteReply {
  matches: string[];
  cursor_start: number;
  cursor_end: number;
}

export interface InspectReply {
  found: boolean;
  data: Record<string, string>;
}

export type KernelMessage =
  | { type: "stream"; name: "stdout" | "stderr"; text: string }
  | { type: "display" | "result"; data: Record<string, string> }
  | { type: "error"; ename: string; evalue: string; traceback: string[] }
  | { type: "done"; status: "ok" | "error" };

type WireMessage =
  | KernelMessage
  | { type: "complete_reply"; matches: string[]; cursor_start: number; cursor_end: number }
  | { type: "inspect_reply"; found: boolean; data: Record<string, string> };

/** A UTF-8 decoder typed for the SDK's byte streams. */
function textStream(): TransformStream<Uint8Array, string> {
  return new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>;
}

export type KernelState = "starting" | "idle" | "busy" | "dead";

export interface KernelOptions {
  /** The interpreter to try first, such as a conda environment's python. */
  python?: string;
  /** Python run in the kernel before it is ready, to add site-specific modules or magics. */
  prelude?: string;
  /** Working directory relative to /data (e.g. a notebook's parent folder). */
  cwd?: string;
}

type Pending =
  | {
      kind: "execute";
      id: number;
      code: string;
      onMessage: (message: KernelMessage) => void;
      resolve: (status: "ok" | "error" | "aborted") => void;
    }
  | {
      kind: "complete";
      id: number;
      code: string;
      cursor_pos: number;
      resolve: (reply: CompleteReply) => void;
    }
  | {
      kind: "inspect";
      id: number;
      code: string;
      cursor_pos: number;
      detail_level: number;
      resolve: (reply: InspectReply) => void;
    };

/**
 * Runs notebook cells with a container's own python3 (see kernel.py).
 * Cells run one at a time in a shared namespace, in /data.
 */
export class PythonKernel {
  readonly build: string;
  state: KernelState = "starting";
  python = "";
  /** Whether cells run through IPython (the container has it). */
  ipython = false;
  private process: Subprocess | undefined;
  private queue: Pending[] = [];
  private running: Pending | undefined;
  private auxTimer: ReturnType<typeof setTimeout> | undefined;
  private auxForceTimer: ReturnType<typeof setTimeout> | undefined;
  private ids = 0;
  private readonly stateListeners = new Set<(state: KernelState) => void>();

  private constructor(build: string) {
    this.build = build;
  }

  static async start(runtime: ContainerRuntime, build: string, options: KernelOptions = {}): Promise<PythonKernel> {
    const rawCwd = (options.cwd ?? "").replace(/^\/+|\/+$/g, "");
    const parts = rawCwd ? rawCwd.split("/") : [];
    if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) {
      throw new Error(`Invalid working directory: ${options.cwd}`);
    }
    const targetDir = parts.length ? `/data/${parts.join("/")}` : "/data";
    const kernel = new PythonKernel(build);
    const process = await runtime.process(build, ["/bin/sh", "-c",
      'cd "$4" || { echo "Working directory not accessible: $4" >&2; exit 1; }; ' +
      'for p in "$2" python3 python; do if [ -n "$p" ] && command -v "$p" >/dev/null; then exec "$p" -u -c "$1" "$3"; fi; done; ' +
      'echo "This container has no Python." >&2; exit 127', "sh", script, options.python ?? "", options.prelude ?? "", targetDir]);
    kernel.process = process;
    let stderr = "";
    void process.stderr.pipeThrough(textStream()).pipeTo(new WritableStream({
      write: (text) => { stderr = (stderr + text).slice(-4000); },
    })).catch(() => {});
    const ready = new Promise<void>((resolve, reject) => {
      let buffer = "";
      void process.stdout.pipeThrough(textStream()).pipeTo(new WritableStream({
        write: (text) => {
          buffer += text;
          let newline;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (!line.trim()) continue;
            let message: WireMessage & { id: number | null; python?: string; ipython?: boolean };
            try {
              message = JSON.parse(line);
            } catch {
              continue;
            }
            if ((message as { type: string }).type === "ready") {
              kernel.python = message.python ?? "";
              kernel.ipython = message.ipython ?? false;
              kernel.setState("idle");
              resolve();
            } else {
              kernel.receive(message);
            }
          }
        },
      })).catch(() => {});
      void process.ended.then(() => {
        kernel.clearAuxTimer();
        kernel.setState("dead");
        reject(new Error(stderr.trim() || "The kernel stopped before it started."));
        const abortPending = (p: Pending) => {
          if (p.kind === "execute") p.resolve("aborted");
          else if (p.kind === "complete") p.resolve({ matches: [], cursor_start: p.cursor_pos, cursor_end: p.cursor_pos });
          else p.resolve({ found: false, data: {} });
        };
        if (kernel.running) abortPending(kernel.running);
        for (const pending of kernel.queue) abortPending(pending);
        kernel.running = undefined;
        kernel.queue = [];
      });
    });
    await ready;
    return kernel;
  }

  onState(listener: (state: KernelState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private setState(state: KernelState): void {
    if (this.state === "dead") return;
    this.state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  private clearAuxTimer(): void {
    if (this.auxTimer !== undefined) {
      clearTimeout(this.auxTimer);
      this.auxTimer = undefined;
    }
    if (this.auxForceTimer !== undefined) {
      clearTimeout(this.auxForceTimer);
      this.auxForceTimer = undefined;
    }
  }

  private receive(message: WireMessage & { id: number | null }): void {
    const running = this.running;
    if (!running || message.id !== running.id) return;
    if (running.kind === "complete") {
      if (message.type === "complete_reply") {
        this.clearAuxTimer();
        this.running = undefined;
        running.resolve({ matches: message.matches, cursor_start: message.cursor_start, cursor_end: message.cursor_end });
        this.next();
      } else if (message.type === "done") {
        this.clearAuxTimer();
        this.running = undefined;
        running.resolve({ matches: [], cursor_start: running.cursor_pos, cursor_end: running.cursor_pos });
        this.next();
      }
    } else if (running.kind === "inspect") {
      if (message.type === "inspect_reply") {
        this.clearAuxTimer();
        this.running = undefined;
        running.resolve({ found: message.found, data: message.data });
        this.next();
      } else if (message.type === "done") {
        this.clearAuxTimer();
        this.running = undefined;
        running.resolve({ found: false, data: {} });
        this.next();
      }
    } else if (running.kind === "execute") {
      if (message.type === "done") {
        this.running = undefined;
        running.resolve(message.status);
        this.next();
      } else if (message.type !== "complete_reply" && message.type !== "inspect_reply") {
        running.onMessage(message);
      }
    }
  }

  private next(): void {
    if (this.running || this.state === "dead") return;
    const pending = this.queue.shift();
    if (!pending) {
      this.setState("idle");
      return;
    }
    this.running = pending;
    this.setState("busy");
    this.clearAuxTimer();
    if (pending.kind === "complete" || pending.kind === "inspect") {
      const targetId = pending.id;
      this.auxTimer = setTimeout(() => {
        if (this.running?.id !== targetId) return;
        this.process?.kill("INT");
        // If Python does not reply within 1s after SIGINT, resolve with an empty
        // response and unblock the queue (any late reply with targetId is ignored).
        this.auxForceTimer = setTimeout(() => {
          const cur = this.running;
          if (!cur || cur.id !== targetId) return;
          this.clearAuxTimer();
          this.running = undefined;
          if (cur.kind === "complete") {
            cur.resolve({ matches: [], cursor_start: cur.cursor_pos, cursor_end: cur.cursor_pos });
          } else if (cur.kind === "inspect") {
            cur.resolve({ found: false, data: {} });
          }
          this.next();
        }, 1000);
      }, 5000);
    }
    const payload =
      pending.kind === "execute"
        ? { id: pending.id, type: "execute", code: pending.code }
        : pending.kind === "complete"
          ? { id: pending.id, type: "complete", code: pending.code, cursor_pos: pending.cursor_pos }
          : { id: pending.id, type: "inspect", code: pending.code, cursor_pos: pending.cursor_pos, detail_level: pending.detail_level };
    const writer = this.process!.stdin.getWriter();
    void writer.write(`${JSON.stringify(payload)}\n`).finally(() => writer.releaseLock());
  }

  /** Queues a cell. Resolves when it has finished. */
  execute(code: string, onMessage: (message: KernelMessage) => void): Promise<"ok" | "error" | "aborted"> {
    if (this.state === "dead") return Promise.resolve("aborted");
    return new Promise((resolve) => {
      this.queue.push({ kind: "execute", id: ++this.ids, code, onMessage, resolve });
      this.next();
    });
  }

  /** Requests Tab code completions without blocking on a busy cell. */
  complete(code: string, cursorPos: number): Promise<CompleteReply> {
    if (this.state !== "idle") {
      return Promise.resolve({ matches: [], cursor_start: cursorPos, cursor_end: cursorPos });
    }
    return new Promise((resolve) => {
      this.queue.push({ kind: "complete", id: ++this.ids, code, cursor_pos: cursorPos, resolve });
      this.next();
    });
  }

  /** Requests Shift+Tab docstring/signature inspection without blocking on a busy cell. */
  inspect(code: string, cursorPos: number, detailLevel = 0): Promise<InspectReply> {
    if (this.state !== "idle") {
      return Promise.resolve({ found: false, data: {} });
    }
    return new Promise((resolve) => {
      this.queue.push({ kind: "inspect", id: ++this.ids, code, cursor_pos: cursorPos, detail_level: detailLevel, resolve });
      this.next();
    });
  }

  /** Stops the running cell (KeyboardInterrupt) and drops queued ones. */
  interrupt(): void {
    for (const pending of this.queue) {
      if (pending.kind === "execute") pending.resolve("aborted");
      else if (pending.kind === "complete") pending.resolve({ matches: [], cursor_start: pending.cursor_pos, cursor_end: pending.cursor_pos });
      else pending.resolve({ found: false, data: {} });
    }
    this.queue = [];
    if (this.running) this.process?.kill("INT");
  }

  shutdown(): void {
    this.interrupt();
    this.process?.kill("KILL");
  }
}
