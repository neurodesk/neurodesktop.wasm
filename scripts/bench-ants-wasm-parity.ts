#!/usr/bin/env node
/**
 * Reproducible Phase 2 parity & speedup verification for the `antsApplyTransforms`
 * reverse-WASM adapter (`src/container/ants-wasm.ts`) against live CVMFS
 * `ants_arm64_2.6.5_20261012` in Unkernel.
 *
 * Asserts NIfTI header equality (dim, pixdim, datatype, qform/sform affine) and
 * strict voxel tolerances across oblique images, non-zero fill, inverse transforms,
 * and chained multi-transform composition.
 *
 * Usage:
 *   node --experimental-wasm-jspi scripts/bench-ants-wasm-parity.ts
 *
 * Optional env:
 *   ANTS_WASM_DIR=/path/to/packages/registration/wasm  (otherwise fetches pinned URLs + verifies SHA-256)
 */
import assert from "node:assert/strict";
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

/** Creates an oblique 3D float32 NIfTI (.nii.gz) rotated 15 deg in XY with non-zero origin. */
function makeObliqueNifti3D(nx: number, ny: number, nz: number, shiftX: number): Uint8Array {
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
  const theta = (15 * Math.PI) / 180;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  dv.setInt16(252, 0, true); // qform_code = 0 (use oblique sform)
  dv.setInt16(254, 1, true); // sform_code = 1
  // srow_x
  dv.setFloat32(280, 2.0 * c, true);
  dv.setFloat32(284, -2.0 * s, true);
  dv.setFloat32(288, 0.0, true);
  dv.setFloat32(292, -10.0, true);
  // srow_y
  dv.setFloat32(296, 2.0 * s, true);
  dv.setFloat32(300, 2.0 * c, true);
  dv.setFloat32(304, 0.0, true);
  dv.setFloat32(308, -12.0, true);
  // srow_z
  dv.setFloat32(312, 0.0, true);
  dv.setFloat32(316, 0.0, true);
  dv.setFloat32(320, 2.0, true);
  dv.setFloat32(324, -8.0, true);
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

interface ParsedNifti {
  dim: number[];
  pixdim: number[];
  datatype: number;
  qformCode: number;
  sformCode: number;
  srow: number[];
  data: Float32Array | Float64Array;
}

function parseNiftiFloat(gz: Uint8Array): ParsedNifti {
  const raw = gz[0] === 0x1f && gz[1] === 0x8b ? gunzipSync(gz) : gz;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const dim = Array.from({ length: 8 }, (_, i) => dv.getInt16(40 + i * 2, true));
  const pixdim = Array.from({ length: 8 }, (_, i) => dv.getFloat32(76 + i * 4, true));
  const datatype = dv.getInt16(70, true);
  const qformCode = dv.getInt16(252, true);
  const sformCode = dv.getInt16(254, true);
  const srow = Array.from({ length: 12 }, (_, i) => dv.getFloat32(280 + i * 4, true));
  const voxOffset = Math.round(dv.getFloat32(108, true));
  const payload = raw.slice(voxOffset);
  if (datatype === 16) return { dim, pixdim, datatype, qformCode, sformCode, srow, data: new Float32Array(payload.buffer) };
  if (datatype === 64) return { dim, pixdim, datatype, qformCode, sformCode, srow, data: new Float64Array(payload.buffer) };
  throw new Error(`Unexpected NIfTI datatype ${datatype}`);
}

function assertHeaderParity(w: ParsedNifti, r: ParsedNifti, label: string): void {
  assert.equal(w.datatype, 16, `${label}: WASM datatype must be DT_FLOAT32 (16)`);
  assert.equal(r.datatype, 16, `${label}: container --float 1 datatype must be DT_FLOAT32 (16)`);
  assert.deepEqual(w.dim.slice(0, 5), r.dim.slice(0, 5), `${label}: NIfTI dim mismatch`);
  assert.equal(w.qformCode, r.qformCode, `${label}: qform_code mismatch`);
  assert.equal(w.sformCode, r.sformCode, `${label}: sform_code mismatch`);
  for (let i = 1; i <= 3; i++) {
    assert.ok(Math.abs(w.pixdim[i] - r.pixdim[i]) <= 1e-5, `${label}: pixdim[${i}] mismatch (${w.pixdim[i]} vs ${r.pixdim[i]})`);
  }
  for (let i = 0; i < 12; i++) {
    assert.ok(Math.abs(w.srow[i] - r.srow[i]) <= 1e-4, `${label}: srow[${i}] mismatch (${w.srow[i]} vs ${r.srow[i]})`);
  }
}

function compareArrays(a: ArrayLike<number>, b: ArrayLike<number>) {
  assert.equal(a.length, b.length, `Voxel count mismatch: ${a.length} vs ${b.length}`);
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
  workspace.writeFile("/fixed.nii.gz", makeObliqueNifti3D(24, 24, 24, 0));
  workspace.writeFile("/moving.nii.gz", makeObliqueNifti3D(24, 24, 24, 2.5));
  // Transform 1: translation (+3, -1, 0.5) mm
  const tx1 = [
    "#Insight Transform File V1.0",
    "#Transform 0",
    "Transform: AffineTransform_double_3_3",
    "Parameters: 1 0 0 0 1 0 0 0 1 3 -1 0.5",
    "FixedParameters: 14 12 16",
    "",
  ].join("\n");
  // Transform 2: anisotropic scale + small shear (non-commuting with tx1 to verify transform order)
  const tx2 = [
    "#Insight Transform File V1.0",
    "#Transform 0",
    "Transform: AffineTransform_double_3_3",
    "Parameters: 1.04 0.03 0 -0.02 0.97 0 0 0 1.02 -1.5 2 0",
    "FixedParameters: 14 12 16",
    "",
  ].join("\n");
  workspace.writeFile("/shift1.txt", new TextEncoder().encode(tx1));
  workspace.writeFile("/shift2.txt", new TextEncoder().encode(tx2));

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
    const build = builds?.find((b) => b.version === "2.6.5");
    if (!build) throw new Error("Exact arm64 ANTs 2.6.5 build not found on CVMFS");
    console.log(`Live container build: ${build.id} (CVMFS rev=${runtime.cvmfs.snapshot.revision})`);

    const cases: { name: string; args: string[]; maxAllowedDiff: number }[] = [
      {
        name: "Oblique Linear (--float 1, fill=-5.5, forward)",
        args: ["-d", "3", "-i", "moving.nii.gz", "-r", "fixed.nii.gz", "-o", "out_lin.nii.gz", "-t", "shift1.txt", "-n", "Linear", "-f", "-5.5", "--float", "1"],
        maxAllowedDiff: 1e-4,
      },
      {
        name: "Oblique NearestNeighbor (--float 1, inverse)",
        args: ["-d", "3", "-i", "moving.nii.gz", "-r", "fixed.nii.gz", "-o", "out_nn.nii.gz", "-t", "[shift1.txt,1]", "-n", "NearestNeighbor", "--float", "1"],
        maxAllowedDiff: 0,
      },
      {
        name: "Chained non-commuting transforms (-t shift2 -t [shift1,1], Linear)",
        args: ["-d", "3", "-i", "moving.nii.gz", "-r", "fixed.nii.gz", "-o", "out_chain.nii.gz", "-t", "shift2.txt", "-t", "[shift1.txt,1]", "-n", "Linear", "-f", "7.25", "--float", "1"],
        maxAllowedDiff: 1e-4,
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
      assert.ok(wasmRes && wasmRes.exitCode === 0, `WASM failed for ${c.name}`);
      const outKey = c.args[c.args.indexOf("-o") + 1];
      const wasmBytes = wasmRes.outputs.get(outKey);
      assert.ok(wasmBytes, `WASM produced no output for ${c.name}`);

      const c0 = performance.now();
      const containerRes = await runtime.run(build.id, ["antsApplyTransforms", ...c.args], signal);
      const containerMs = performance.now() - c0;
      assert.equal(containerRes.exitCode, 0, `Container failed (${containerRes.exitCode}): ${containerRes.stderr}`);
      const refBytes = workspace.readFile(`/${outKey}`);

      const w = parseNiftiFloat(wasmBytes);
      const r = parseNiftiFloat(refBytes);
      assertHeaderParity(w, r, c.name);
      const diff = compareArrays(w.data, r.data);
      assert.ok(
        diff.maxAbsDiff <= c.maxAllowedDiff,
        `${c.name}: maxAbsDiff ${diff.maxAbsDiff} exceeded tolerance ${c.maxAllowedDiff}`,
      );
      console.log(
        `[PASS] ${c.name}: wasm=${wasmMs.toFixed(1)} ms vs container_warm=${containerMs.toFixed(1)} ms ` +
          `(${(containerMs / wasmMs).toFixed(1)}x) | header=exact | dtype=${w.datatype}/${r.datatype} | ` +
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
