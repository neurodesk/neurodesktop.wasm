import type { Subprocess } from "unkernel";
import type { ContainerRuntime } from "./runtime.ts";
import script from "./kernel.py?raw";

export type KernelMessage =
  | { type: "stream"; name: "stdout" | "stderr"; text: string }
  | { type: "display" | "result"; data: Record<string, string> }
  | { type: "error"; ename: string; evalue: string; traceback: string[] }
  | { type: "done"; status: "ok" | "error" };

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

interface Pending {
  id: number;
  code: string;
  onMessage: (message: KernelMessage) => void;
  resolve: (status: "ok" | "error" | "aborted") => void;
}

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
            let message: KernelMessage & { id: number | null; python?: string; ipython?: boolean };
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
        kernel.setState("dead");
        reject(new Error(stderr.trim() || "The kernel stopped before it started."));
        kernel.running?.resolve("aborted");
        for (const pending of kernel.queue) pending.resolve("aborted");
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

  private receive(message: KernelMessage & { id: number | null }): void {
    const running = this.running;
    if (!running || message.id !== running.id) return;
    if (message.type === "done") {
      this.running = undefined;
      running.resolve(message.status);
      this.next();
    } else {
      running.onMessage(message);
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
    const writer = this.process!.stdin.getWriter();
    void writer.write(`${JSON.stringify({ id: pending.id, code: pending.code })}\n`).finally(() => writer.releaseLock());
  }

  /** Queues a cell. Resolves when it has finished. */
  execute(code: string, onMessage: (message: KernelMessage) => void): Promise<"ok" | "error" | "aborted"> {
    if (this.state === "dead") return Promise.resolve("aborted");
    return new Promise((resolve) => {
      this.queue.push({ id: ++this.ids, code, onMessage, resolve });
      this.next();
    });
  }

  /** Stops the running cell (KeyboardInterrupt) and drops queued ones. */
  interrupt(): void {
    for (const pending of this.queue) pending.resolve("aborted");
    this.queue = [];
    if (this.running) this.process?.kill("INT");
  }

  shutdown(): void {
    this.interrupt();
    this.process?.kill("KILL");
  }
}
