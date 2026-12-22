import {
  ANTS_WASM_SOURCE_COMMIT,
  type AntsWorkerReply,
  type AntsWorkerRequest,
  type AntsWorkerTransformInput,
} from "./ants-assets.ts";
import {
  workspacePath,
  type WasmResult,
  type WasmRun,
  type WasmTool,
  type WorkspaceFiles,
} from "./wasm-types.ts";

/**
 * Narrow reverse-WASM adapter for `antsApplyTransforms` backed by the pinned
 * `@neurodesk/registration` binary (`syncro-registration.wasm`).
 *
 * Parity scope (verified against `ants_arm64_2.6.5_20261012` on CVMFS):
 * - 3D scalar images (`-d 3`, optional `-e 0`)
 * - Explicit float32 output (`--float`, `--float 1`, `--float true`) — omitted
 *   `--float` produces float64 in upstream ANTs and MUST fall back to the container.
 * - `Linear` or `NearestNeighbor` interpolation (`-n`)
 * - Finite numeric fill (`-f`, default `0`)
 * - One or more `.mat`/`.txt`/`.nii`/`.nii.gz` transforms (`-t path` or `-t [path,0|1]`)
 * - All input, reference, transform, and output parent paths inside `/data` (or `/work`)
 *
 * Any unsupported flag, image dimensionality, interpolation mode, output format,
 * or path outside `/data` returns `undefined` before writing outputs, so the
 * Modules shell (`WASM_UNSUPPORTED`) or Jupyter Tool Runner falls back cleanly
 * to the real container.
 */

export interface ParsedTransformArg {
  path: string;
  ext: ".mat" | ".txt" | ".nii" | ".nii.gz";
  invert: boolean;
}

export interface ParsedAntsApplyTransformsArgs {
  input: string;
  inputExt: ".nii" | ".nii.gz";
  reference: string;
  referenceExt: ".nii" | ".nii.gz";
  output: string;
  outputExt: ".nii" | ".nii.gz";
  interpolation: "linear" | "nearest";
  fill: number;
  transforms: ParsedTransformArg[];
}

export interface AntsApplyExecutionRequest {
  fixedExt: ".nii" | ".nii.gz";
  fixed: Uint8Array;
  movingExt: ".nii" | ".nii.gz";
  moving: Uint8Array;
  outputExt: ".nii" | ".nii.gz";
  interpolation: "linear" | "nearest";
  fill: number;
  transforms: AntsWorkerTransformInput[];
}

export interface AntsApplyExecutionResult {
  exitCode?: number;
  unavailable?: string;
  error?: string;
  log: [stream: "stdout" | "stderr", text: string][];
  output?: Uint8Array;
}

export type AntsApplyExecutor = (
  request: AntsApplyExecutionRequest,
  signal: AbortSignal,
) => Promise<AntsApplyExecutionResult>;

const NUMBER_RE = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

function niftiExt(path: string): ".nii" | ".nii.gz" | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".nii.gz")) return ".nii.gz";
  if (lower.endsWith(".nii")) return ".nii";
  return undefined;
}

function transformExt(path: string): ".mat" | ".txt" | ".nii" | ".nii.gz" | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".nii.gz")) return ".nii.gz";
  if (lower.endsWith(".nii")) return ".nii";
  if (lower.endsWith(".mat")) return ".mat";
  if (lower.endsWith(".txt")) return ".txt";
  return undefined;
}

function parseBoolLiteral(value: string): boolean | undefined {
  const lower = value.toLowerCase();
  if (lower === "1" || lower === "true") return true;
  if (lower === "0" || lower === "false") return false;
  return undefined;
}

function parseTransformSpec(raw: string): ParsedTransformArg | undefined {
  if (!raw || raw.toLowerCase() === "identity") return undefined;
  let path = raw;
  let invert = false;
  if (raw.startsWith("[")) {
    if (!raw.endsWith("]")) return undefined;
    const inner = raw.slice(1, -1);
    const parts = inner.split(",");
    if (parts.length !== 2) return undefined;
    path = parts[0].trim();
    const flag = parseBoolLiteral(parts[1].trim());
    if (flag === undefined || !path) return undefined;
    invert = flag;
  } else if (raw.includes("[") || raw.includes("]")) {
    return undefined;
  }
  const ext = transformExt(path);
  if (!ext) return undefined;
  return { path, ext, invert };
}

/**
 * Strictly parses an `antsApplyTransforms` argument vector into the verified
 * 3D float32 WASM subset, or returns `undefined` to trigger container fallback.
 */
export function parseAntsApplyTransformsArgs(args: readonly string[]): ParsedAntsApplyTransformsArgs | undefined {
  if (args.length === 0) return undefined;

  let dim: number | undefined;
  let input: string | undefined;
  let reference: string | undefined;
  let output: string | undefined;
  let interpolation: "linear" | "nearest" = "linear";
  let fill = 0;
  let floatExplicit = false;
  const transforms: ParsedTransformArg[] = [];

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (!raw.startsWith("-")) return undefined;

    // Support `--flag=value` for long options as well as space-separated args.
    let flag = raw;
    let inlineValue: string | undefined;
    if (raw.startsWith("--")) {
      const eq = raw.indexOf("=");
      if (eq > 2) {
        flag = raw.slice(0, eq);
        inlineValue = raw.slice(eq + 1);
      }
    }

    const nextValue = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue;
      if (i + 1 >= args.length) return undefined;
      return args[++i];
    };

    switch (flag) {
      case "-d":
      case "--dimensionality": {
        const val = nextValue();
        if (val !== "3") return undefined;
        dim = 3;
        break;
      }
      case "-e":
      case "--input-image-type": {
        const val = nextValue();
        if (val !== "0") return undefined;
        break;
      }
      case "-i":
      case "--input": {
        if (input !== undefined) return undefined;
        const val = nextValue();
        if (!val || val.startsWith("-")) return undefined;
        input = val;
        break;
      }
      case "-r":
      case "--reference-image": {
        if (reference !== undefined) return undefined;
        const val = nextValue();
        if (!val || val.startsWith("-")) return undefined;
        reference = val;
        break;
      }
      case "-o":
      case "--output": {
        if (output !== undefined) return undefined;
        const val = nextValue();
        if (!val || val.startsWith("-") || val.startsWith("[")) return undefined;
        output = val;
        break;
      }
      case "-n":
      case "--interpolation": {
        const val = nextValue();
        if (val === "Linear") interpolation = "linear";
        else if (val === "NearestNeighbor") interpolation = "nearest";
        else return undefined;
        break;
      }
      case "-f":
      case "--default-value": {
        const val = nextValue();
        if (!val || !NUMBER_RE.test(val)) return undefined;
        const parsed = Number(val);
        if (!Number.isFinite(parsed)) return undefined;
        fill = parsed;
        break;
      }
      case "-t":
      case "--transform": {
        const val = nextValue();
        if (!val || val.startsWith("-")) return undefined;
        const parsed = parseTransformSpec(val);
        if (!parsed) return undefined;
        transforms.push(parsed);
        break;
      }
      case "--float": {
        if (inlineValue !== undefined) {
          const parsed = parseBoolLiteral(inlineValue);
          if (parsed !== true) return undefined;
          floatExplicit = true;
        } else {
          const peek = args[i + 1];
          if (peek === undefined || peek.startsWith("-")) {
            floatExplicit = true;
          } else {
            const parsed = parseBoolLiteral(peek);
            if (parsed !== true) return undefined;
            i++;
            floatExplicit = true;
          }
        }
        break;
      }
      case "-v":
      case "--verbose": {
        // Only quiet `-v 0` matches the silent WASM runner; verbose runs use real ANTs.
        const val = nextValue();
        if (val === undefined) return undefined;
        const parsed = parseBoolLiteral(val);
        if (parsed !== false) return undefined;
        break;
      }
      default:
        return undefined;
    }
  }

  if (dim !== 3 || !floatExplicit) return undefined;
  if (!input || !reference || !output || transforms.length === 0) return undefined;

  const inputExt = niftiExt(input);
  const referenceExt = niftiExt(reference);
  const outputExt = niftiExt(output);
  if (!inputExt || !referenceExt || !outputExt) return undefined;

  return {
    input,
    inputExt,
    reference,
    referenceExt,
    output,
    outputExt,
    interpolation,
    fill,
    transforms,
  };
}

const parentDir = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

async function fileKind(files: WorkspaceFiles, path: string): Promise<"file" | "dir" | undefined> {
  if (path === "") return "dir";
  try {
    const type = (await files.stat(path)).type;
    return type === "dir" ? "dir" : type === "file" ? "file" : undefined;
  } catch {
    return undefined;
  }
}

const DEFAULT_IDLE_TIMEOUT_MS = 180_000;

class AntsWorker {
  private worker: Worker | undefined;
  private ids = 0;
  private inFlight = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly idleTimeoutMs: number;

  constructor(idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS) {
    this.idleTimeoutMs = idleTimeoutMs;
  }

  run(request: AntsApplyExecutionRequest, signal: AbortSignal): Promise<AntsWorkerReply> {
    this.clearIdleTimer();
    this.inFlight++;
    const next = this.queue.then(() => this.send(request, signal));
    const done = next.finally(() => {
      this.inFlight--;
      if (this.inFlight === 0 && this.worker) {
        this.scheduleIdleTerminate();
      }
    });
    this.queue = done.catch(() => {});
    return done;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleTerminate(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inFlight === 0 && this.worker) {
        this.worker.terminate();
        this.worker = undefined;
      }
    }, this.idleTimeoutMs);
    (this.idleTimer as { unref?: () => void }).unref?.();
  }

  private send(request: AntsApplyExecutionRequest, signal: AbortSignal): Promise<AntsWorkerReply> {
    if (signal.aborted) {
      return Promise.reject(new DOMException("Interrupted", "AbortError"));
    }
    if (typeof Worker === "undefined") {
      return Promise.resolve({
        id: 0,
        unavailable: "Web Workers are unavailable in this environment",
        log: [],
      });
    }
    this.worker ??= new Worker(new URL("./ants.worker.ts", import.meta.url), {
      type: "module",
      name: "ants-apply-transforms",
    });
    const worker = this.worker;
    const id = ++this.ids;
    return new Promise((resolve, reject) => {
      const terminate = () => {
        this.clearIdleTimer();
        worker.terminate();
        if (this.worker === worker) this.worker = undefined;
      };
      const abort = () => {
        terminate();
        reject(new DOMException("Interrupted", "AbortError"));
      };
      signal.addEventListener("abort", abort, { once: true });
      worker.onmessage = (event: MessageEvent<AntsWorkerReply>) => {
        if (event.data.id !== id) return;
        signal.removeEventListener("abort", abort);
        if (event.data.unavailable || event.data.error || event.data.exitCode !== 0) {
          terminate();
        }
        resolve(event.data);
      };
      worker.onerror = (event) => {
        signal.removeEventListener("abort", abort);
        event.preventDefault();
        terminate();
        resolve({
          id,
          unavailable: event.message || "The ANTs worker failed to start",
          log: [],
        });
      };
      worker.onmessageerror = () => {
        signal.removeEventListener("abort", abort);
        terminate();
        resolve({
          id,
          unavailable: "The ANTs worker returned an unreadable message",
          log: [],
        });
      };
      const message: AntsWorkerRequest = { id, ...request };
      const transfers: ArrayBuffer[] = [
        request.fixed.buffer as ArrayBuffer,
        request.moving.buffer as ArrayBuffer,
        ...request.transforms.map((t) => t.data.buffer as ArrayBuffer),
      ];
      worker.postMessage(message, transfers);
    });
  }
}

let defaultWorker: AntsWorker | undefined;

const defaultExecutor: AntsApplyExecutor = (request, signal) => {
  defaultWorker ??= new AntsWorker();
  return defaultWorker.run(request, signal);
};

/**
 * Creates the `antsApplyTransforms` `WasmTool` for `ants/2.6.5`.
 * Accepts an injectable executor for hermetic offline testing and Node benchmarks.
 */
export function createAntsApplyTransformsTool(executor: AntsApplyExecutor = defaultExecutor): WasmTool {
  return {
    tool: "ants",
    version: "2.6.5",
    package: `@neurodesk/registration@${ANTS_WASM_SOURCE_COMMIT.slice(0, 12)}`,
    commands: ["antsApplyTransforms"],
    async run({ args, cwd, files, stdout, stderr, signal }: WasmRun): Promise<WasmResult | undefined> {
      const parsed = parseAntsApplyTransformsArgs(args);
      if (!parsed) return undefined;

      const inputPath = workspacePath(cwd, parsed.input);
      const referencePath = workspacePath(cwd, parsed.reference);
      const outputPath = workspacePath(cwd, parsed.output);
      if (!inputPath || !referencePath || !outputPath) return undefined;

      const transformPaths: { path: string; ext: ParsedTransformArg["ext"]; invert: boolean }[] = [];
      for (const tr of parsed.transforms) {
        const resolved = workspacePath(cwd, tr.path);
        if (!resolved) return undefined;
        transformPaths.push({ path: resolved, ext: tr.ext, invert: tr.invert });
      }

      // Validate all inputs exist as regular files and output parent dir exists before reading or running.
      if (await fileKind(files, parentDir(outputPath)) !== "dir") return undefined;
      if (await fileKind(files, outputPath) === "dir") return undefined;
      if (await fileKind(files, inputPath) !== "file") return undefined;
      if (await fileKind(files, referencePath) !== "file") return undefined;
      for (const tr of transformPaths) {
        if (await fileKind(files, tr.path) !== "file") return undefined;
      }

      if (signal.aborted) {
        throw new DOMException("Interrupted", "AbortError");
      }

      // Copy buffers before transfer to the worker so workspace storage is never detached.
      const [moving, fixed, ...transformBytes] = await Promise.all([
        files.read(inputPath).then((b) => b.slice()),
        files.read(referencePath).then((b) => b.slice()),
        ...transformPaths.map((tr) => files.read(tr.path).then((b) => b.slice())),
      ]);

      if (signal.aborted) {
        throw new DOMException("Interrupted", "AbortError");
      }

      const reply = await executor(
        {
          fixedExt: parsed.referenceExt,
          fixed,
          movingExt: parsed.inputExt,
          moving,
          outputExt: parsed.outputExt,
          interpolation: parsed.interpolation,
          fill: parsed.fill,
          transforms: transformPaths.map((tr, idx) => ({
            ext: tr.ext,
            invert: tr.invert,
            data: transformBytes[idx],
          })),
        },
        signal,
      );

      for (const [stream, text] of reply.log) {
        await (stream === "stdout" ? stdout : stderr)(`${text}\n`);
      }

      if (signal.aborted) {
        throw new DOMException("Interrupted", "AbortError");
      }

      // Cleanly fall back to the container if the WASM runtime cannot be fetched/loaded (e.g. offline).
      if (reply.unavailable) {
        await stderr(`antsApplyTransforms (WebAssembly) unavailable: ${reply.unavailable}. Falling back to container.\n`);
        return undefined;
      }

      if (reply.error) {
        throw new Error(reply.error);
      }

      const exitCode = reply.exitCode ?? 1;
      if (exitCode !== 0 || !reply.output) {
        // Let the real container be authoritative on non-zero WASM exits (e.g. extreme -f fill or exotic transform subtypes).
        await stderr(`antsApplyTransforms (WebAssembly) exited with status ${exitCode}. Falling back to container.\n`);
        return undefined;
      }
      const outputs = new Map<string, Uint8Array>();
      outputs.set(outputPath, reply.output);
      return { exitCode: 0, outputs };
    },
  };
}

/** `antsApplyTransforms` from `@neurodesk/registration` (3D float32 Linear / NearestNeighbor). */
export const antsApplyTransforms: WasmTool = createAntsApplyTransformsTool();
