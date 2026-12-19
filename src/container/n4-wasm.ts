import {
  N4_WASM_SOURCE_COMMIT,
  type N4WorkerReply,
  type N4WorkerRequest,
} from "./n4-assets.ts";
import {
  workspacePath,
  type WasmResult,
  type WasmRun,
  type WasmTool,
  type WorkspaceFiles,
} from "./wasm-types.ts";

/**
 * Reverse-WASM adapter for `N4BiasFieldCorrection` (`ants/2.6.5`) backed by the
 * pinned `@neurodesk/n4` WebAssembly binary (`n4-bias.wasm`, upstream ANTs
 * `N4BiasFieldCorrection.cxx` with NIfTI I/O).
 *
 * Parity scope (verified against `ants_arm64_2.6.5_20261012` on CVMFS):
 * - Explicit 3D dimensionality (`-d 3` / `--image-dimensionality 3`)
 * - NIfTI input (`-i`), optional mask (`-x`), optional weight (`-w`), and output
 *   (`-o out.nii.gz` or `-o [out.nii.gz,bias.nii.gz]`) inside `/data` (or `/work`)
 * - Standard N4 parameters: `-s` shrink factor, `-c` convergence, `-b` bspline
 *   fitting, `-t` histogram sharpening, `-r` rescale intensities, `-v` verbose
 *
 * Any unsupported flag, omitted `-d`, non-NIfTI format, path outside `/data`,
 * offline/unavailable runtime fetch, or non-zero WASM exit returns `undefined`
 * with zero partial writes so the real container stays authoritative.
 */

export interface ParsedN4Args {
  input: string;
  inputExt: ".nii" | ".nii.gz";
  mask?: string;
  maskExt?: ".nii" | ".nii.gz";
  weight?: string;
  weightExt?: ".nii" | ".nii.gz";
  output: string;
  outputExt: ".nii" | ".nii.gz";
  bias?: string;
  biasExt?: ".nii" | ".nii.gz";
  extraArgs: string[];
}

export interface N4ExecutionRequest {
  inputExt: ".nii" | ".nii.gz";
  input: Uint8Array;
  maskExt?: ".nii" | ".nii.gz";
  mask?: Uint8Array;
  weightExt?: ".nii" | ".nii.gz";
  weight?: Uint8Array;
  outputExt: ".nii" | ".nii.gz";
  biasExt?: ".nii" | ".nii.gz";
  extraArgs: string[];
}

export interface N4ExecutionResult {
  exitCode?: number;
  unavailable?: string;
  error?: string;
  log: [stream: "stdout" | "stderr", text: string][];
  output?: Uint8Array;
  bias?: Uint8Array;
}

export type N4Executor = (
  request: N4ExecutionRequest,
  signal: AbortSignal,
) => Promise<N4ExecutionResult>;

const SHRINK_RE = /^[1-9]\d*$/;
const CONVERGENCE_RE = /^\[[1-9]\d*(?:x[1-9]\d*)*(?:,[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)?\]$/;
const BSPLINE_RE = /^\[[0-9.x,+-eE]+\]$/;
const HISTOGRAM_RE = /^\[[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?(?:,[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?){0,2}\]$/;

function niftiExt(path: string): ".nii" | ".nii.gz" | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".nii.gz")) return ".nii.gz";
  if (lower.endsWith(".nii")) return ".nii";
  return undefined;
}

function parseBoolFlag(value: string): "0" | "1" | undefined {
  const lower = value.toLowerCase();
  if (lower === "1" || lower === "true") return "1";
  if (lower === "0" || lower === "false") return "0";
  return undefined;
}

function parseOutputSpec(raw: string): { output: string; outputExt: ".nii" | ".nii.gz"; bias?: string; biasExt?: ".nii" | ".nii.gz" } | undefined {
  if (!raw) return undefined;
  if (raw.startsWith("[")) {
    if (!raw.endsWith("]")) return undefined;
    const parts = raw.slice(1, -1).split(",").map((p) => p.trim());
    if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
    const outputExt = niftiExt(parts[0]);
    const biasExt = niftiExt(parts[1]);
    if (!outputExt || !biasExt) return undefined;
    return { output: parts[0], outputExt, bias: parts[1], biasExt };
  }
  if (raw.includes("[") || raw.includes("]")) return undefined;
  const outputExt = niftiExt(raw);
  if (!outputExt) return undefined;
  return { output: raw, outputExt };
}

/**
 * Strictly parses an `N4BiasFieldCorrection` argv into the verified 3D NIfTI
 * WASM subset, or returns `undefined` to fall back to the container.
 */
export function parseN4BiasFieldCorrectionArgs(args: readonly string[]): ParsedN4Args | undefined {
  if (args.length === 0) return undefined;

  let dim: number | undefined;
  let input: string | undefined;
  let mask: string | undefined;
  let weight: string | undefined;
  let outputSpec: ReturnType<typeof parseOutputSpec>;
  const extraArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (!raw.startsWith("-")) return undefined;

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
      case "--image-dimensionality": {
        const val = nextValue();
        if (val !== "3") return undefined;
        dim = 3;
        break;
      }
      case "-i":
      case "--input-image": {
        if (input !== undefined) return undefined;
        const val = nextValue();
        if (!val || val.startsWith("-")) return undefined;
        input = val;
        break;
      }
      case "-x":
      case "--mask-image": {
        if (mask !== undefined) return undefined;
        const val = nextValue();
        if (!val || val.startsWith("-")) return undefined;
        mask = val;
        break;
      }
      case "-w":
      case "--weight-image": {
        if (weight !== undefined) return undefined;
        const val = nextValue();
        if (!val || val.startsWith("-")) return undefined;
        weight = val;
        break;
      }
      case "-o":
      case "--output": {
        if (outputSpec !== undefined) return undefined;
        const val = nextValue();
        if (!val || val.startsWith("-")) return undefined;
        outputSpec = parseOutputSpec(val);
        if (!outputSpec) return undefined;
        break;
      }
      case "-s":
      case "--shrink-factor": {
        const val = nextValue();
        if (!val || !SHRINK_RE.test(val)) return undefined;
        const n = Number(val);
        if (!Number.isSafeInteger(n) || n < 1 || n > 32) return undefined;
        extraArgs.push("-s", String(n));
        break;
      }
      case "-c":
      case "--convergence": {
        const val = nextValue();
        if (!val || !CONVERGENCE_RE.test(val)) return undefined;
        extraArgs.push("-c", val);
        break;
      }
      case "-b":
      case "--bspline-fitting": {
        const val = nextValue();
        if (!val || !BSPLINE_RE.test(val)) return undefined;
        extraArgs.push("-b", val);
        break;
      }
      case "-t":
      case "--histogram-sharpening": {
        const val = nextValue();
        if (!val || !HISTOGRAM_RE.test(val)) return undefined;
        extraArgs.push("-t", val);
        break;
      }
      case "-r":
      case "--rescale-intensities": {
        if (inlineValue !== undefined) {
          const parsed = parseBoolFlag(inlineValue);
          if (!parsed) return undefined;
          extraArgs.push("-r", parsed);
        } else {
          const peek = args[i + 1];
          if (peek === undefined || peek.startsWith("-")) {
            extraArgs.push("-r", "1");
          } else {
            const parsed = parseBoolFlag(peek);
            if (!parsed) return undefined;
            i++;
            extraArgs.push("-r", parsed);
          }
        }
        break;
      }
      case "-v":
      case "--verbose": {
        if (inlineValue !== undefined) {
          const parsed = parseBoolFlag(inlineValue);
          if (!parsed) return undefined;
          extraArgs.push("-v", parsed);
        } else {
          const peek = args[i + 1];
          if (peek === undefined || peek.startsWith("-")) {
            extraArgs.push("-v", "1");
          } else {
            const parsed = parseBoolFlag(peek);
            if (!parsed) return undefined;
            i++;
            extraArgs.push("-v", parsed);
          }
        }
        break;
      }
      default:
        return undefined;
    }
  }

  if (dim !== 3 || !input || !outputSpec) return undefined;
  const inputExt = niftiExt(input);
  if (!inputExt) return undefined;
  const maskExt = mask ? niftiExt(mask) : undefined;
  if (mask && !maskExt) return undefined;
  const weightExt = weight ? niftiExt(weight) : undefined;
  if (weight && !weightExt) return undefined;

  return {
    input,
    inputExt,
    mask,
    maskExt,
    weight,
    weightExt,
    output: outputSpec.output,
    outputExt: outputSpec.outputExt,
    bias: outputSpec.bias,
    biasExt: outputSpec.biasExt,
    extraArgs,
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

class N4Worker {
  private worker: Worker | undefined;
  private ids = 0;
  private inFlight = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly idleTimeoutMs: number;

  constructor(idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS) {
    this.idleTimeoutMs = idleTimeoutMs;
  }

  run(request: N4ExecutionRequest, signal: AbortSignal): Promise<N4WorkerReply> {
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

  private send(request: N4ExecutionRequest, signal: AbortSignal): Promise<N4WorkerReply> {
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
    this.worker ??= new Worker(new URL("./n4.worker.ts", import.meta.url), {
      type: "module",
      name: "ants-n4-bias",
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
      worker.onmessage = (event: MessageEvent<N4WorkerReply>) => {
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
          unavailable: event.message || "The N4 worker failed to start",
          log: [],
        });
      };
      worker.onmessageerror = () => {
        signal.removeEventListener("abort", abort);
        terminate();
        resolve({
          id,
          unavailable: "The N4 worker returned an unreadable message",
          log: [],
        });
      };
      const message: N4WorkerRequest = { id, ...request };
      const transfers: ArrayBuffer[] = [request.input.buffer as ArrayBuffer];
      if (request.mask) transfers.push(request.mask.buffer as ArrayBuffer);
      if (request.weight) transfers.push(request.weight.buffer as ArrayBuffer);
      worker.postMessage(message, transfers);
    });
  }
}

let defaultWorker: N4Worker | undefined;

const defaultExecutor: N4Executor = (request, signal) => {
  defaultWorker ??= new N4Worker();
  return defaultWorker.run(request, signal);
};

/**
 * Creates the `N4BiasFieldCorrection` `WasmTool` for `ants/2.6.5`.
 * Accepts an injectable executor for hermetic offline testing and Node benchmarks.
 */
export function createN4BiasFieldCorrectionTool(executor: N4Executor = defaultExecutor): WasmTool {
  return {
    tool: "ants",
    version: "2.6.5",
    package: `@neurodesk/n4@${N4_WASM_SOURCE_COMMIT.slice(0, 12)}`,
    commands: ["N4BiasFieldCorrection"],
    async run({ args, cwd, files, stdout, stderr, signal }: WasmRun): Promise<WasmResult | undefined> {
      const parsed = parseN4BiasFieldCorrectionArgs(args);
      if (!parsed) return undefined;

      const inputPath = workspacePath(cwd, parsed.input);
      const outputPath = workspacePath(cwd, parsed.output);
      const maskPath = parsed.mask ? workspacePath(cwd, parsed.mask) : undefined;
      const weightPath = parsed.weight ? workspacePath(cwd, parsed.weight) : undefined;
      const biasPath = parsed.bias ? workspacePath(cwd, parsed.bias) : undefined;

      if (!inputPath || !outputPath) return undefined;
      if (parsed.mask && !maskPath) return undefined;
      if (parsed.weight && !weightPath) return undefined;
      if (parsed.bias && !biasPath) return undefined;

      if (await fileKind(files, parentDir(outputPath)) !== "dir") return undefined;
      if (await fileKind(files, outputPath) === "dir") return undefined;
      if (biasPath) {
        if (await fileKind(files, parentDir(biasPath)) !== "dir") return undefined;
        if (await fileKind(files, biasPath) === "dir") return undefined;
      }
      if (await fileKind(files, inputPath) !== "file") return undefined;
      if (maskPath && await fileKind(files, maskPath) !== "file") return undefined;
      if (weightPath && await fileKind(files, weightPath) !== "file") return undefined;

      if (signal.aborted) {
        throw new DOMException("Interrupted", "AbortError");
      }

      const [input, mask, weight] = await Promise.all([
        files.read(inputPath).then((b) => b.slice()),
        maskPath ? files.read(maskPath).then((b) => b.slice()) : Promise.resolve(undefined),
        weightPath ? files.read(weightPath).then((b) => b.slice()) : Promise.resolve(undefined),
      ]);

      if (signal.aborted) {
        throw new DOMException("Interrupted", "AbortError");
      }

      const reply = await executor(
        {
          inputExt: parsed.inputExt,
          input,
          maskExt: parsed.maskExt,
          mask,
          weightExt: parsed.weightExt,
          weight,
          outputExt: parsed.outputExt,
          biasExt: parsed.biasExt,
          extraArgs: parsed.extraArgs,
        },
        signal,
      );

      for (const [stream, text] of reply.log) {
        await (stream === "stdout" ? stdout : stderr)(`${text}\n`);
      }

      if (signal.aborted) {
        throw new DOMException("Interrupted", "AbortError");
      }

      if (reply.unavailable) {
        await stderr(`N4BiasFieldCorrection (WebAssembly) unavailable: ${reply.unavailable}. Falling back to container.\n`);
        return undefined;
      }

      if (reply.error) {
        throw new Error(reply.error);
      }

      const exitCode = reply.exitCode ?? 1;
      if (exitCode !== 0 || !reply.output || (biasPath && !reply.bias)) {
        await stderr(`N4BiasFieldCorrection (WebAssembly) exited with status ${exitCode}. Falling back to container.\n`);
        return undefined;
      }

      const outputs = new Map<string, Uint8Array>();
      outputs.set(outputPath, reply.output);
      if (biasPath && reply.bias) {
        outputs.set(biasPath, reply.bias);
      }
      return { exitCode: 0, outputs };
    },
  };
}

/** `N4BiasFieldCorrection` from `@neurodesk/n4` (3D NIfTI). */
export const n4BiasFieldCorrection: WasmTool = createN4BiasFieldCorrectionTool();
