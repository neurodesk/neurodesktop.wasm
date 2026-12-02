import type { FsAttr, HostCommand } from "unkernel";

/**
 * WebAssembly builds of Neurodesk tools, maintained upstream, that the
 * Modules shell runs on the page instead of in the tool's container. The
 * wrapper a loaded module puts on PATH calls the `_wasm` host command; it
 * reads the inputs from /data, runs the program in a Web Worker and writes
 * the outputs back. When it cannot run a command it exits with
 * WASM_UNSUPPORTED and the wrapper runs the container instead.
 */

/** Exit status of `_wasm` when it cannot run a command, so the wrapper uses the container. */
export const WASM_UNSUPPORTED = 199;

/** The /data workspace as the page reads it (the containers page's Workspace). Paths are relative to /data. */
export interface WorkspaceFiles {
  read(path: string): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  stat(path: string): Promise<FsAttr>;
  list(path: string): Promise<{ name: string; path: string; dir: boolean }[]>;
  mkdir(path: string): Promise<void>;
}

export interface WasmRun {
  args: string[];
  /** The guest's working directory. */
  cwd: string;
  files: WorkspaceFiles;
  stdout: (text: string) => Promise<void>;
  stderr: (text: string) => Promise<void>;
  signal: AbortSignal;
}

export interface WasmResult {
  exitCode: number;
  /** Files to write, by workspace path. */
  outputs: Map<string, Uint8Array>;
}

export interface WasmTool {
  /** The Neurodesk tool (container) it stands in for. */
  tool: string;
  /** The upstream version the WebAssembly build reports; only that container version uses it. */
  version: string;
  /** The npm package and version it comes from. */
  package: string;
  commands: string[];
  /** Runs a command, or returns undefined when the WebAssembly build cannot (the container runs it). */
  run(run: WasmRun): Promise<WasmResult | undefined>;
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** The workspace path (relative to /data) of a guest path, or undefined outside /data. */
export function workspacePath(cwd: string, path: string): string | undefined {
  const absolute = normalize(path.startsWith("/") ? path : `${cwd}/${path}`);
  // The base system mounts the workspace at /work and binds it to /data.
  for (const root of ["/data", "/work"]) {
    if (absolute === root) return "";
    if (absolute.startsWith(`${root}/`)) return absolute.slice(root.length + 1);
  }
  return undefined;
}

const parent = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const join = (dir: string, name: string) => dir ? `${dir}/${name}` : name;

async function kind(files: WorkspaceFiles, path: string): Promise<"file" | "dir" | undefined> {
  if (path === "") return "dir";
  try {
    const type = (await files.stat(path)).type;
    return type === "dir" ? "dir" : type === "file" ? "file" : undefined;
  } catch {
    return undefined;
  }
}

async function mkdirs(files: WorkspaceFiles, dir: string): Promise<void> {
  if (!dir || await kind(files, dir) === "dir") return;
  await mkdirs(files, parent(dir));
  await files.mkdir(dir);
}

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

// niimath: one persistent worker running the Emscripten build (niimath.worker.ts).

interface NiimathReply {
  id: number;
  exitCode?: number;
  error?: string;
  log: [stream: "stdout" | "stderr", text: string][];
  outputs: { name: string; data: Uint8Array }[];
}

class NiimathWorker {
  private worker: Worker | undefined;
  private ids = 0;
  private queue: Promise<unknown> = Promise.resolve();

  run(args: string[], inputs: { name: string; data: Uint8Array }[], outputs: string[], signal: AbortSignal): Promise<NiimathReply> {
    const next = this.queue.then(() => this.send(args, inputs, outputs, signal));
    this.queue = next.catch(() => {});
    return next;
  }

  private send(args: string[], inputs: { name: string; data: Uint8Array }[], outputs: string[], signal: AbortSignal): Promise<NiimathReply> {
    signal.throwIfAborted();
    this.worker ??= new Worker(new URL("./niimath.worker.ts", import.meta.url), { type: "module", name: "niimath" });
    const worker = this.worker;
    const id = ++this.ids;
    return new Promise((resolve, reject) => {
      const stop = (error: Error) => {
        worker.terminate();
        if (this.worker === worker) this.worker = undefined;
        reject(error);
      };
      const abort = () => stop(new Error("Interrupted"));
      signal.addEventListener("abort", abort, { once: true });
      worker.onmessage = (event: MessageEvent<NiimathReply>) => {
        if (event.data.id !== id) return;
        signal.removeEventListener("abort", abort);
        // A failed run can leave the Emscripten runtime in a bad state: start a fresh one next time.
        if (event.data.exitCode !== 0) {
          worker.terminate();
          if (this.worker === worker) this.worker = undefined;
        }
        resolve(event.data);
      };
      worker.onerror = (event) => {
        signal.removeEventListener("abort", abort);
        event.preventDefault();
        stop(new Error(event.message || "The niimath worker failed to start"));
      };
      worker.postMessage({ id, args, inputs, outputs }, inputs.map((input) => input.data.buffer as ArrayBuffer));
    });
  }
}

let niimathWorker: NiimathWorker | undefined;

/** niimath from @niivue/niimath: `niimath input [operations] output [-odt type]` on files in /data. */
const niimath: WasmTool = {
  tool: "niimath",
  version: "1.0.20261016",
  package: "@niivue/niimath@1.4.20261114",
  commands: ["niimath"],
  async run({ args, cwd, files, stdout, stderr, signal }) {
    // Help, version and stdin need the real program.
    if (args.length < 2 || args.includes("-") || workspacePath(cwd, ".") === undefined) return undefined;
    const out = args.length >= 4 && args[args.length - 2] === "-odt" ? args.length - 3 : args.length - 1;
    const target = workspacePath(cwd, args[out]);
    if (target === undefined || !target || args[out].startsWith("-") || await kind(files, parent(target)) !== "dir") return undefined;
    const argv = [...args];
    const inputs: { name: string; data: Uint8Array }[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (i === out || arg.startsWith("-") || NUMBER.test(arg)) continue;
      const path = workspacePath(cwd, arg);
      // A file outside /data (in a container's own tree, say) is only in the container.
      if (path === undefined) return undefined;
      const type = await kind(files, path);
      if (type === "dir") return undefined;
      if (type !== "file") continue;
      const name = `in${i}_${basename(path)}`;
      // A copy: the worker takes the buffer, and the workspace's own read may share its storage.
      inputs.push({ name, data: (await files.read(path)).slice() });
      argv[i] = name;
    }
    const name = `out_${basename(target)}`;
    argv[out] = name;
    // niimath adds .gz (or .nii.gz) to some output names, as FSL does.
    const suffixes = ["", ".gz", ".nii", ".nii.gz"];
    niimathWorker ??= new NiimathWorker();
    const reply = await niimathWorker.run(argv, inputs, suffixes.map((suffix) => name + suffix), signal);
    for (const [stream, text] of reply.log) await (stream === "stdout" ? stdout : stderr)(`${text}\n`);
    if (reply.error) throw new Error(reply.error);
    const outputs = new Map<string, Uint8Array>();
    for (const output of reply.outputs) outputs.set(target + output.name.slice(name.length), output.data);
    return { exitCode: reply.exitCode ?? 1, outputs };
  },
};

async function collect(files: WorkspaceFiles, path: string, relative: string, into: File[]): Promise<void> {
  for (const entry of await files.list(path)) {
    const inner = `${relative}/${entry.name}`;
    if (entry.dir) await collect(files, entry.path, inner, into);
    else into.push(Object.assign(new File([await files.read(entry.path) as Uint8Array<ArrayBuffer>], entry.name), { _webkitRelativePath: inner }));
  }
}

/** dcm2niix from @niivue/dcm2niix: `dcm2niix [options] <folder>`, with -o in /data. */
const dcm2niix: WasmTool = {
  tool: "dcm2niix",
  version: "v1.0.20261029",
  package: "@niivue/dcm2niix@1.4.20261029",
  commands: ["dcm2niix"],
  async run({ args, cwd, files, stdout, stderr, signal }) {
    const input = args[args.length - 1];
    if (!input || input.startsWith("-")) return undefined;
    const options: string[] = [];
    let output: string | undefined;
    for (let i = 0; i < args.length - 1; i++) {
      const arg = args[i];
      if (/^(-h|--help|-u|--version)$/.test(arg)) return undefined;
      // Writing a defaults file or renaming DICOMs in place need the real file system.
      if ((arg === "-g" || arg === "-r") && !/^[n0]/i.test(args[i + 1] ?? "")) return undefined;
      if (arg === "-o") output = args[++i];
      else options.push(arg);
    }
    const source = workspacePath(cwd, input);
    if (source === undefined) return undefined;
    const type = await kind(files, source);
    if (!type) return undefined;
    const outDir = output === undefined ? (type === "dir" ? source : parent(source)) : workspacePath(cwd, output);
    if (outDir === undefined || await kind(files, outDir) !== "dir") return undefined;
    const list: File[] = [];
    if (type === "dir") await collect(files, source, basename(source) || "data", list);
    else list.push(new File([await files.read(source) as Uint8Array<ArrayBuffer>], basename(source)));
    const { convert } = await import("@niivue/dcm2niix");
    const logs: Promise<void>[] = [];
    const result = await convert(list, {
      args: options,
      signal,
      onLog: (text, stream) => { logs.push((stream === "stderr" ? stderr : stdout)(`${text}\n`)); },
    });
    await Promise.all(logs);
    const outputs = new Map<string, Uint8Array>();
    for (const file of result.files) outputs.set(join(outDir, file.relativePath), new Uint8Array(await file.arrayBuffer()));
    return { exitCode: result.exitCode, outputs };
  },
};

/** The WebAssembly builds the Modules shell can use. */
export const wasmTools: WasmTool[] = [niimath, dcm2niix];

/**
 * `_wasm <command> <manifest> [args…]`: runs a command's WebAssembly build.
 * Outputs are written under new names and listed in the manifest as
 * "temporary<TAB>final" lines; the wrapper moves them into place in the
 * guest, which sees a replaced file at once (a file changed from the page
 * can look unchanged to the guest for up to a second).
 */
export function wasmCommand(files: WorkspaceFiles, tools = wasmTools): HostCommand {
  return async (ctx) => {
    const [name, manifest, ...args] = ctx.args;
    const tool = tools.find((candidate) => candidate.commands.includes(name));
    const manifestPath = manifest ? workspacePath("/", manifest) : undefined;
    if (!tool || !manifestPath) return WASM_UNSUPPORTED;
    const out = ctx.stdout.getWriter();
    const err = ctx.stderr.getWriter();
    try {
      let result: WasmResult | undefined;
      try {
        result = await tool.run({
          args, cwd: ctx.cwd, files, signal: ctx.signal,
          stdout: (text) => out.write(text), stderr: (text) => err.write(text),
        });
      } catch (error) {
        if (ctx.signal.aborted) return 130;
        await err.write(`${name} (WebAssembly) failed: ${error instanceof Error ? error.message : String(error)}. Running it in the container.\n`);
        return WASM_UNSUPPORTED;
      }
      if (!result) return WASM_UNSUPPORTED;
      const lines: string[] = [];
      const stamp = Math.random().toString(36).slice(2, 8);
      for (const [path, bytes] of result.outputs) {
        const dir = parent(path);
        const temporary = join(dir, `.${basename(path)}.wasm-${stamp}`);
        await mkdirs(files, dir);
        await files.write(temporary, bytes);
        lines.push(`/data/${temporary}\t/data/${path}`);
      }
      if (lines.length) await files.write(manifestPath, new TextEncoder().encode(`${lines.join("\n")}\n`));
      return result.exitCode;
    } finally {
      out.releaseLock();
      err.releaseLock();
    }
  };
}
