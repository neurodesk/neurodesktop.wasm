/// <reference lib="webworker" />
// Runs the pinned @neurodesk/registration ANTs WebAssembly kernel (applyTransforms)
// for `antsApplyTransforms --float 1` (3D Linear / NearestNeighbor) in a dedicated Web Worker.
import {
  ANTS_WASM_ASSETS,
  ANTS_WASM_CACHE_NAME,
  type AntsWorkerReply,
  type AntsWorkerRequest,
  type PinnedWasmAsset,
} from "./ants-assets.ts";

interface EmscriptenFs {
  mkdir(path: string): void;
  readdir(path: string): string[];
  readFile(path: string): Uint8Array;
  rmdir(path: string): void;
  unlink(path: string): void;
  writeFile(path: string, data: Uint8Array): void;
}

interface AntsEmscriptenModule {
  ENV?: Record<string, string>;
  FS: EmscriptenFs;
  callMain(args: string[]): number;
  stackRestore(ptr: number): void;
  stackSave(): number;
}

type CreateAntsModule = (options: {
  noInitialRun: boolean;
  wasmBinary: Uint8Array;
  locateFile: (path: string) => string;
  pthreadPoolSize: number;
  preRun: ((mod: AntsEmscriptenModule) => void)[];
  print: (text: string) => void;
  printErr: (text: string) => void;
}) => Promise<AntsEmscriptenModule>;

let currentLog: [stream: "stdout" | "stderr", text: string][] = [];
let readyPromise: Promise<AntsEmscriptenModule> | undefined;
let jobCounter = 0;

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function verifyAsset(asset: PinnedWasmAsset, bytes: Uint8Array): Promise<boolean> {
  if (bytes.byteLength !== asset.bytes) return false;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return toHex(digest) === asset.sha256;
}

async function pruneStaleCache(cache: Cache): Promise<void> {
  try {
    const keep = new Set([ANTS_WASM_ASSETS.module.url, ANTS_WASM_ASSETS.wasm.url]);
    for (const req of await cache.keys()) {
      if (!keep.has(req.url)) {
        await cache.delete(req).catch(() => {});
      }
    }
  } catch {
    // Ignore non-fatal cache cleanup errors.
  }
}

async function loadPinnedAsset(asset: PinnedWasmAsset, cache: Cache | undefined): Promise<Uint8Array> {
  if (cache) {
    try {
      const cached = await cache.match(asset.url);
      if (cached && cached.ok) {
        const bytes = new Uint8Array(await cached.arrayBuffer());
        if (await verifyAsset(asset, bytes)) return bytes;
        await cache.delete(asset.url).catch(() => {});
      }
    } catch {
      // Fall through to network fetch.
    }
  }

  const response = await fetch(asset.url, { mode: "cors", credentials: "omit" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${asset.url}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!(await verifyAsset(asset, bytes))) {
    throw new Error(`SHA-256 or byte-length verification failed for ${asset.url}`);
  }

  if (cache) {
    try {
      const cacheCopy = new Uint8Array(bytes.byteLength);
      cacheCopy.set(bytes);
      await cache.put(
        asset.url,
        new Response(cacheCopy.buffer, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        }),
      );
    } catch {
      // Ignore quota/storage errors; verified in-memory bytes are still usable.
    }
  }
  return bytes;
}

async function initModule(): Promise<AntsEmscriptenModule> {
  let cache: Cache | undefined;
  try {
    if (typeof caches !== "undefined") {
      cache = await caches.open(ANTS_WASM_CACHE_NAME);
    }
  } catch {
    cache = undefined;
  }

  const [moduleBytes, wasmBytes] = await Promise.all([
    loadPinnedAsset(ANTS_WASM_ASSETS.module, cache),
    loadPinnedAsset(ANTS_WASM_ASSETS.wasm, cache),
  ]);
  if (cache) void pruneStaleCache(cache);
  const moduleCopy = new Uint8Array(moduleBytes.byteLength);
  moduleCopy.set(moduleBytes);
  const moduleUrl = URL.createObjectURL(new Blob([moduleCopy.buffer], { type: "text/javascript" }));
  let createModule: CreateAntsModule;
  try {
    const imported = (await import(/* @vite-ignore */ moduleUrl)) as { default?: CreateAntsModule };
    if (typeof imported.default !== "function") {
      throw new Error("Pinned ANTs WASM module did not export a default factory.");
    }
    createModule = imported.default;
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }

  const mod = await createModule({
    noInitialRun: true,
    wasmBinary: wasmBytes,
    locateFile: (path) => path,
    pthreadPoolSize: 0,
    preRun: [
      (instance) => {
        if (instance.ENV) instance.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS = "1";
      },
    ],
    print: (text) => currentLog.push(["stdout", text]),
    printErr: (text) => currentLog.push(["stderr", text]),
  });
  if (typeof mod.stackSave !== "function" || typeof mod.stackRestore !== "function") {
    throw new Error("ANTs WASM module does not export stackSave/stackRestore.");
  }
  return mod;
}

function getModule(): Promise<AntsEmscriptenModule> {
  if (!readyPromise) {
    readyPromise = initModule().catch((err) => {
      readyPromise = undefined;
      throw err;
    });
  }
  return readyPromise;
}

function cleanupJobDir(mod: AntsEmscriptenModule, dir: string): void {
  try {
    for (const entry of mod.FS.readdir(dir)) {
      if (entry === "." || entry === "..") continue;
      try {
        mod.FS.unlink(`${dir}/${entry}`);
      } catch {}
    }
    mod.FS.rmdir(dir);
  } catch {}
}

self.onmessage = async (event: MessageEvent<AntsWorkerRequest>) => {
  const req = event.data;
  currentLog = [];
  let mod: AntsEmscriptenModule;
  try {
    mod = await getModule();
  } catch (err) {
    const reply: AntsWorkerReply = {
      id: req.id,
      unavailable: err instanceof Error ? err.message : String(err),
      log: currentLog,
    };
    self.postMessage(reply);
    return;
  }

  const dir = `/ants-job-${++jobCounter}`;
  let created = false;
  try {
    mod.FS.mkdir(dir);
    created = true;
    const fixedPath = `${dir}/fixed${req.fixedExt}`;
    const movingPath = `${dir}/moving${req.movingExt}`;
    const outputPath = `${dir}/output${req.outputExt}`;
    mod.FS.writeFile(fixedPath, req.fixed);
    mod.FS.writeFile(movingPath, req.moving);
    const transformSpecs: string[] = [];
    for (let i = 0; i < req.transforms.length; i++) {
      const tr = req.transforms[i];
      const trPath = `${dir}/t${i}${tr.ext}`;
      mod.FS.writeFile(trPath, tr.data);
      transformSpecs.push(tr.invert ? `inverse:${trPath}` : trPath);
    }

    const argv = [
      "--apply",
      fixedPath,
      movingPath,
      outputPath,
      req.interpolation,
      String(req.fill),
      ...transformSpecs,
    ];
    const stack = mod.stackSave();
    let exitCode: number;
    let runError: unknown;
    try {
      exitCode = mod.callMain(argv);
    } catch (err) {
      if (err && typeof err === "object" && "status" in err) {
        exitCode = Number((err as { status: unknown }).status);
      } else {
        runError = err;
        exitCode = 1;
      }
    } finally {
      try {
        mod.stackRestore(stack);
      } catch (restoreErr) {
        if (runError === undefined) runError = restoreErr;
      }
    }
    if (runError !== undefined) throw runError;

    let output: Uint8Array | undefined;
    if (exitCode === 0) {
      output = mod.FS.readFile(outputPath).slice();
    }
    const reply: AntsWorkerReply = {
      id: req.id,
      exitCode,
      log: currentLog,
      output,
    };
    if (output) {
      self.postMessage(reply, [output.buffer as ArrayBuffer]);
    } else {
      self.postMessage(reply);
    }
  } catch (err) {
    const reply: AntsWorkerReply = {
      id: req.id,
      error: err instanceof Error
        ? err.message
        : typeof err === "number"
          ? `uncaught C++ exception (${err})`
          : String(err),
      log: currentLog,
    };
    self.postMessage(reply);
  } finally {
    if (created) cleanupJobDir(mod, dir);
  }
};
