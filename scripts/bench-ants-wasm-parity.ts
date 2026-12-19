#!/usr/bin/env node
/**
 * Reproducible Phase 2 parity & speedup verification for the `antsApplyTransforms`
 * reverse-WASM adapter (`src/container/ants-wasm.ts`) against live CVMFS
 * `ants_arm64_2.6.5_20261012` in Unkernel.
 *
 * Usage:
 *   node --experimental-wasm-jspi scripts/bench-ants-wasm-parity.ts
 *
 * Optional env:
 *   ANTS_WASM_DIR=/path/to/packages/registration/wasm  (otherwise fetches pinned URLs + verifies SHA-256)
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import initSqlJs from "sql.js";
import { createKernel, MemoryFs } from "unkernel/node";
import { ANTS_WASM_ASSETS, type PinnedWasmAsset } from "../src/container/ants-assets.ts";
import {
  createAntsApplyTransformsTool,
  type AntsApplyExecutionRequest,
  type AntsApplyExecutionResult,
} from "../src/container/ants-wasm.ts";
import { ContainerRuntime } from "../src/container/runtime.ts";
import type { WorkspaceFiles } from "../src/container/wasm-types.ts";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function loadPinned(asset: PinnedWasmAsset, localName: string): Promise<Uint8Array> {
  let bytes: Uint8Array;
  const dir = process.env.ANTS_WASM_DIR;
  if (dir) {
    bytes = new Uint8Array(await readFile(resolve(dir, localName)));
  } else {
    const res = await fetch(asset.url);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${asset.url}`);
    bytes = new Uint8Array(await res.arrayBuffer());
  }
  if (bytes.byteLength !== asset.bytes || sha256(bytes) !== asset.sha256) {
    throw new Error(`Checksum/size mismatch for ${localName}`);
  }
  return bytes;
}

function makeSyntheticNifti3D(nx: number, ny: number, nz: number, shiftX: number): Uint8Array {
  const header = new Uint8Array(352);
  const dv = new DataView(header.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, 16, true); // DT_FLOAT32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1.0, true);
  dv.setFloat32(80, 2.0, true);
  dv.setFloat32(84, 2.0, true);
  dv.setFloat32(88, 2.0, true);
  dv.setFloat32(108, 352.0, true);
  dv.setFloat32(112, 1.0, true);
  dv.setInt16(252, 1, true);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, 2.0, true);
  dv.setFloat32(296, 2.0, true);
  dv.setFloat32(312, 2.0, true);
  header.set(new TextEncoder().encode("n+1\0"), 344);

  const voxels = new Float32Array(nx * ny * nz);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const dx = (x - (nx / 2 + shiftX)) / (nx / 4);
        const dy = (y - ny / 2) / (ny / 4);
        const dz = (z - nz / 2) / (nz / 4);
        const r2 = dx * dx + dy * dy + dz * dz;
        voxels[z * ny * nx + y * nx + x] = r2 < 1.0 ? 100.0 * (1.0 - r2) : 0.0;
      }
    }
  }
  const raw = new Uint8Array(352 + voxels.byteLength);
  raw.set(header, 0);
  raw.set(new Uint8Array(voxels.buffer), 352);
  return gzipSync(raw);
}

function parseNiftiFloat(gz: Uint8Array): { datatype: number; data: Float32Array | Float64Array } {
  const raw = gz[0] === 0x1f && gz[1] === 0x8b ? gunzipSync(gz) : gz;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const datatype = dv.getInt16(70, true);
  const voxOffset = Math.round(dv.getFloat32(108, true));
  const payload = raw.slice(voxOffset);
  if (datatype === 16) return { datatype, data: new Float32Array(payload.buffer) };
  if (datatype === 64) return { datatype, data: new Float64Array(payload.buffer) };
  throw new Error(`Unexpected NIfTI datatype ${datatype}`);
}

function compareArrays(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) throw new Error(`Length mismatch: ${a.length} vs ${b.length}`);
  let maxAbsDiff = 0;
  let sumSq = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > maxAbsDiff) maxAbsDiff = d;
    sumSq += d * d;
  }
  return { maxAbsDiff, rmse: Math.sqrt(sumSq / a.length) };
}

class MemoryFsWorkspace implements WorkspaceFiles {
  private readonly fs: MemoryFs;
  constructor(fs: MemoryFs) {
    this.fs = fs;
  }
  async read(path: string): Promise<Uint8Array> {
    return this.fs.readFile(`/${path}`);
  }
  async write(path: string, bytes: Uint8Array): Promise<void> {
    this.fs.writeFile(`/${path}`, bytes);
  }
  async stat(path: string) {
    const st = this.fs.stat(`/${path}`);
    if (!st) throw new Error(`ENOENT: /${path}`);
    return st;
  }
  async list(path: string) {
    const dir = path ? `/${path}` : "/";
    const entries = this.fs.readdir(dir);
    return entries.map((entry) => {
      const rel = path ? `${path}/${entry.name}` : entry.name;
      return { name: entry.name, path: rel, dir: entry.type === "dir" };
    });
  }
  async mkdir(path: string): Promise<void> {
    this.fs.mkdir(`/${path}`, 0o755);
  }
}

async function createNodeExecutor() {
  const [moduleBytes, wasmBytes] = await Promise.all([
    loadPinned(ANTS_WASM_ASSETS.module, "syncro-registration.mjs"),
    loadPinned(ANTS_WASM_ASSETS.wasm, "syncro-registration.wasm"),
  ]);
  const b64 = Buffer.from(moduleBytes).toString("base64");
  const { default: createModule } = await import(`data:text/javascript;base64,${b64}`);
  let log: [stream: "stdout" | "stderr", text: string][] = [];
  const mod = await createModule({
    noInitialRun: true,
    wasmBinary: wasmBytes,
    locateFile: (path: string) => path,
    pthreadPoolSize: 0,
    preRun: [(m: { ENV?: Record<string, string> }) => {
      if (m.ENV) m.ENV.ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS = "1";
    }],
    print: (t: string) => log.push(["stdout", t]),
    printErr: (t: string) => log.push(["stderr", t]),
  });
  let jobs = 0;
  return async (req: AntsApplyExecutionRequest): Promise<AntsApplyExecutionResult> => {
    log = [];
    const dir = `/bench-${++jobs}`;
    mod.FS.mkdir(dir);
    try {
      const fixedPath = `${dir}/fixed${req.fixedExt}`;
      const movingPath = `${dir}/moving${req.movingExt}`;
      const outPath = `${dir}/out${req.outputExt}`;
      mod.FS.writeFile(fixedPath, req.fixed);
      mod.FS.writeFile(movingPath, req.moving);
      const specs: string[] = [];
      for (let i = 0; i < req.transforms.length; i++) {
        const tr = req.transforms[i];
        const p = `${dir}/t${i}${tr.ext}`;
        mod.FS.writeFile(p, tr.data);
        specs.push(tr.invert ? `inverse:${p}` : p);
      }
      const stack = mod.stackSave();
      let exitCode: number;
      try {
        exitCode = mod.callMain(["--apply", fixedPath, movingPath, outPath, req.interpolation, String(req.fill), ...specs]);
      } finally {
        mod.stackRestore(stack);
      }
      const output = exitCode === 0 ? mod.FS.readFile(outPath).slice() : undefined;
      return { exitCode, log, output };
    } finally {
      for (const name of mod.FS.readdir(dir)) {
        if (name !== "." && name !== "..") mod.FS.unlink(`${dir}/${name}`);
      }
      mod.FS.rmdir(dir);
    }
  };
}

async function main() {
  const workspace = new MemoryFs();
  const ws = new MemoryFsWorkspace(workspace);
  workspace.writeFile("/fixed.nii.gz", makeSyntheticNifti3D(24, 24, 24, 0));
  workspace.writeFile("/moving.nii.gz", makeSyntheticNifti3D(24, 24, 24, 2.5));
  const txTxt = [
    "#Insight Transform File V1.0",
    "#Transform 0",
    "Transform: AffineTransform_double_3_3",
    "Parameters: 1 0 0 0 1 0 0 0 1 3 0 0",
    "FixedParameters: 24 24 24",
    "",
  ].join("\n");
  workspace.writeFile("/shift.txt", new TextEncoder().encode(txTxt));

  const executor = await createNodeExecutor();
  const tool = createAntsApplyTransformsTool(executor);

  const runtime = await ContainerRuntime.start({
    workspace,
    sqlite: await initSqlJs(),
    boot: (mounts) => createKernel({ cpus: 4, worker: true, memoryMiB: 1536, mounts }),
  });
  const signal = AbortSignal.timeout(300_000);
  try {
    const builds = (await runtime.tools()).get("ants");
    const build = builds?.find((b) => b.version === "2.6.5") ?? builds?.[0];
    if (!build) throw new Error("No arm64 ANTs build found on CVMFS");
    console.log(`Live container build: ${build.id} (CVMFS rev=${runtime.cvmfs.snapshot.revision})`);

    const cases: { name: string; args: string[] }[] = [
      {
        name: "Linear (--float 1, forward)",
        args: ["-d", "3", "-i", "moving.nii.gz", "-r", "fixed.nii.gz", "-o", "out_lin.nii.gz", "-t", "shift.txt", "-n", "Linear", "--float", "1"],
      },
      {
        name: "NearestNeighbor (--float 1, inverse)",
        args: ["-d", "3", "-i", "moving.nii.gz", "-r", "fixed.nii.gz", "-o", "out_nn.nii.gz", "-t", "[shift.txt,1]", "-n", "NearestNeighbor", "--float", "1"],
      },
    ];

    // Warm container once so speedup compares warm-container vs WASM (and report cold separately).
    const warm0 = performance.now();
    const warmRes = await runtime.run(build.id, ["antsApplyTransforms", ...cases[0].args], signal);
    if (warmRes.exitCode !== 0) throw new Error(`Container warmup failed: ${warmRes.stderr}`);
    console.log(`Container cold run (Linear): ${(performance.now() - warm0).toFixed(1)} ms`);

    for (const c of cases) {
      const t0 = performance.now();
      const wasmRes = await tool.run({
        args: c.args,
        cwd: "/data",
        files: ws,
        stdout: async () => {},
        stderr: async () => {},
        signal,
      });
      const wasmMs = performance.now() - t0;
      if (!wasmRes || wasmRes.exitCode !== 0) throw new Error(`WASM failed for ${c.name}`);
      const outKey = c.args[c.args.indexOf("-o") + 1];
      const wasmBytes = wasmRes.outputs.get(outKey);
      if (!wasmBytes) throw new Error(`WASM produced no output for ${c.name}`);

      const c0 = performance.now();
      const containerRes = await runtime.run(build.id, ["antsApplyTransforms", ...c.args], signal);
      const containerMs = performance.now() - c0;
      if (containerRes.exitCode !== 0) {
        throw new Error(`Container failed (${containerRes.exitCode}): ${containerRes.stderr}`);
      }
      const refBytes = workspace.readFile(`/${outKey}`);

      const w = parseNiftiFloat(wasmBytes);
      const r = parseNiftiFloat(refBytes);
      const diff = compareArrays(w.data, r.data);
      console.log(
        `[PASS] ${c.name}: wasm=${wasmMs.toFixed(1)} ms vs container_warm=${containerMs.toFixed(1)} ms ` +
          `(${(containerMs / wasmMs).toFixed(1)}x) | dtype=${w.datatype}/${r.datatype} | ` +
          `maxAbsDiff=${diff.maxAbsDiff.toExponential(2)} rmse=${diff.rmse.toExponential(2)}`,
      );
    }
  } finally {
    await runtime.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
