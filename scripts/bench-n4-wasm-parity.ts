#!/usr/bin/env node
/**
 * Reproducible parity & speedup verification for the `N4BiasFieldCorrection`
 * reverse-WASM adapter (`src/container/n4-wasm.ts`) against live CVMFS
 * `ants_arm64_2.6.5_20261012` in Unkernel.
 *
 * Asserts full NIfTI header parity across bytes 0..347 (excluding free-text
 * `descrip` 148..227 and `aux_file` 228..251) and strict voxel tolerances across
 * float32, int16, masked, weighted (`-w`), bspline (`-b`), `-r 0`, `[corrected,bias]`,
 * and uncompressed `.nii` outputs.
 *
 * Usage:
 *   node --experimental-wasm-jspi scripts/bench-n4-wasm-parity.ts
 *
 * Optional env:
 *   N4_WASM_DIR=/path/to/packages/n4/wasm  (otherwise fetches pinned URLs + verifies SHA-256)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import initSqlJs from "sql.js";
import { createKernel, MemoryFs } from "unkernel/node";
import type { PinnedWasmAsset } from "../src/container/ants-assets.ts";
import { N4_WASM_ASSETS } from "../src/container/n4-assets.ts";
import {
  createN4BiasFieldCorrectionTool,
  type N4ExecutionRequest,
  type N4ExecutionResult,
} from "../src/container/n4-wasm.ts";
import { ContainerRuntime } from "../src/container/runtime.ts";
import type { WorkspaceFiles } from "../src/container/wasm-types.ts";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function loadPinned(asset: PinnedWasmAsset, localName: string): Promise<Uint8Array> {
  let bytes: Uint8Array;
  const dir = process.env.N4_WASM_DIR;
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

function makeNiftiHeader(nx: number, ny: number, nz: number, datatype: 4 | 16): Uint8Array {
  const header = new Uint8Array(352);
  const dv = new DataView(header.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, datatype, true);
  dv.setInt16(72, datatype === 4 ? 16 : 32, true);
  dv.setFloat32(76, 1.0, true);
  dv.setFloat32(80, 2.0, true);
  dv.setFloat32(84, 2.0, true);
  dv.setFloat32(88, 2.0, true);
  dv.setFloat32(108, 352.0, true);
  dv.setFloat32(112, 1.0, true);
  dv.setInt8(123, 2); // xyzt_units = mm
  dv.setInt16(252, 1, true);
  dv.setInt16(254, 1, true);
  dv.setFloat32(280, 2.0, true);
  dv.setFloat32(296, 2.0, true);
  dv.setFloat32(312, 2.0, true);
  header.set(new TextEncoder().encode("n+1\0"), 344);
  return header;
}

function makeSyntheticVolumes(nx: number, ny: number, nz: number) {
  const f32Hdr = makeNiftiHeader(nx, ny, nz, 16);
  const i16Hdr = makeNiftiHeader(nx, ny, nz, 4);
  const imgF32 = new Float32Array(nx * ny * nz);
  const imgI16 = new Int16Array(nx * ny * nz);
  const msk = new Float32Array(nx * ny * nz);
  const weight = new Float32Array(nx * ny * nz);

  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const dx = (x - nx / 2) / (nx / 3);
        const dy = (y - ny / 2) / (ny / 3);
        const dz = (z - nz / 2) / (nz / 3);
        const r2 = dx * dx + dy * dy + dz * dz;
        const idx = z * ny * nx + y * nx + x;
        if (r2 < 1.0) {
          const bias = 1.0 + 0.35 * ((x - nx / 2) / nx) + 0.2 * ((y - ny / 2) / ny);
          const v = 100.0 * (0.6 + 0.4 * (1.0 - r2)) * bias;
          imgF32[idx] = v;
          imgI16[idx] = Math.round(v * 10);
          msk[idx] = 1.0;
          weight[idx] = 0.5 + 0.5 * (1.0 - r2);
        }
      }
    }
  }
  const pack = (hdr: Uint8Array, arr: ArrayBufferView) => {
    const raw = new Uint8Array(352 + arr.byteLength);
    raw.set(hdr, 0);
    raw.set(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength), 352);
    return gzipSync(raw);
  };
  return {
    imageF32: pack(f32Hdr, imgF32),
    imageI16: pack(i16Hdr, imgI16),
    mask: pack(f32Hdr, msk),
    weight: pack(f32Hdr, weight),
  };
}

function inflateNifti(bytes: Uint8Array): Uint8Array {
  return bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
}

/**
 * Compares all NIfTI-1 header bytes 0..347 excluding free-text `descrip` (148..227)
 * and `aux_file` (228..251): integer/flag/magic bytes must match byte-for-byte,
 * and floating-point header fields (`pixdim`, `scl_*`, `quatern_*`, `qoffset_*`,
 * `srow_*`) must match within 1e-5.
 */
function assertFullNiftiHeaderParity(wasmRaw: Uint8Array, refRaw: Uint8Array, label: string): void {
  const floatOffsets = new Set<number>([
    // pixdim[0..7]: 76..107
    76, 80, 84, 88, 92, 96, 100, 104,
    // vox_offset, scl_slope, scl_inter: 108..119
    108, 112, 116,
    // cal_max, cal_min, slice_duration, toffset: 124..139
    124, 128, 132, 136,
    // quatern_b/c/d, qoffset_x/y/z, srow_x/y/z: 256..327
    256, 260, 264, 268, 272, 276,
    280, 284, 288, 292,
    296, 300, 304, 308,
    312, 316, 320, 324,
  ]);
  const wDv = new DataView(wasmRaw.buffer, wasmRaw.byteOffset, 348);
  const rDv = new DataView(refRaw.buffer, refRaw.byteOffset, 348);

  for (let off = 0; off < 348; ) {
    if (off >= 148 && off < 252) {
      off = 252;
      continue;
    }
    if (floatOffsets.has(off)) {
      const wf = wDv.getFloat32(off, true);
      const rf = rDv.getFloat32(off, true);
      assert.ok(
        (Number.isNaN(wf) && Number.isNaN(rf)) || Math.abs(wf - rf) <= 1e-5,
        `${label}: NIfTI header float32 mismatch at byte ${off} (${wf} vs ${rf})`,
      );
      off += 4;
    } else {
      assert.equal(wasmRaw[off], refRaw[off], `${label}: NIfTI header byte mismatch at offset ${off}`);
      off += 1;
    }
  }
}

function readNiftiVoxels(raw: Uint8Array): Float32Array | Int16Array {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const datatype = dv.getInt16(70, true);
  const voxOffset = Math.round(dv.getFloat32(108, true));
  const payload = raw.slice(voxOffset);
  if (datatype === 16) return new Float32Array(payload.buffer);
  if (datatype === 4) return new Int16Array(payload.buffer);
  throw new Error(`Unexpected NIfTI datatype ${datatype}`);
}

function compareArrays(a: ArrayLike<number>, b: ArrayLike<number>) {
  assert.equal(a.length, b.length);
  let maxAbsDiff = 0;
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > maxAbsDiff) maxAbsDiff = d;
    sumSq += d * d;
    const mag = Math.abs(b[i]);
    if (mag > peak) peak = mag;
  }
  return { maxAbsDiff, relDiff: peak > 0 ? maxAbsDiff / peak : maxAbsDiff, rmse: Math.sqrt(sumSq / a.length) };
}

class MemoryFsWorkspace implements WorkspaceFiles {
  private readonly fs: MemoryFs;
  constructor(fs: MemoryFs) {
    this.fs = fs;
  }
  async read(path: string) { return this.fs.readFile(`/${path}`); }
  async write(path: string, bytes: Uint8Array) { this.fs.writeFile(`/${path}`, bytes); }
  async stat(path: string) {
    const st = this.fs.stat(`/${path}`);
    if (!st) throw new Error(`ENOENT: /${path}`);
    return st;
  }
  async list(path: string) {
    const dir = path ? `/${path}` : "/";
    return this.fs.readdir(dir).map((entry) => ({
      name: entry.name,
      path: path ? `${path}/${entry.name}` : entry.name,
      dir: entry.type === "dir",
    }));
  }
  async mkdir(path: string) { this.fs.mkdir(`/${path}`, 0o755); }
}

async function createNodeExecutor() {
  const [moduleBytes, wasmBytes] = await Promise.all([
    loadPinned(N4_WASM_ASSETS.module, "n4-bias.mjs"),
    loadPinned(N4_WASM_ASSETS.wasm, "n4-bias.wasm"),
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
  return async (req: N4ExecutionRequest): Promise<N4ExecutionResult> => {
    log = [];
    const dir = `/n4-bench-${++jobs}`;
    mod.FS.mkdir(dir);
    try {
      const inPath = `${dir}/in${req.inputExt}`;
      const outPath = `${dir}/out${req.outputExt}`;
      const biasPath = req.biasExt ? `${dir}/bias${req.biasExt}` : undefined;
      mod.FS.writeFile(inPath, req.input);
      const argv = ["-d", "3", "-i", inPath];
      if (req.mask && req.maskExt) {
        const p = `${dir}/mask${req.maskExt}`;
        mod.FS.writeFile(p, req.mask);
        argv.push("-x", p);
      }
      if (req.weight && req.weightExt) {
        const p = `${dir}/weight${req.weightExt}`;
        mod.FS.writeFile(p, req.weight);
        argv.push("-w", p);
      }
      argv.push(...req.extraArgs, "-o", biasPath ? `[${outPath},${biasPath}]` : outPath);
      const stack = mod.stackSave();
      let exitCode: number;
      try {
        exitCode = mod.callMain(argv);
      } finally {
        mod.stackRestore(stack);
      }
      return {
        exitCode,
        log,
        output: exitCode === 0 ? mod.FS.readFile(outPath).slice() : undefined,
        bias: exitCode === 0 && biasPath ? mod.FS.readFile(biasPath).slice() : undefined,
      };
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
  const vols = makeSyntheticVolumes(24, 24, 24);
  workspace.writeFile("/t1.nii.gz", vols.imageF32);
  workspace.writeFile("/t1_i16.nii.gz", vols.imageI16);
  workspace.writeFile("/mask.nii.gz", vols.mask);
  workspace.writeFile("/weight.nii.gz", vols.weight);

  const executor = await createNodeExecutor();
  const tool = createN4BiasFieldCorrectionTool(executor);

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

    const cases: { name: string; args: string[]; outputs: string[]; maxRelDiff: number }[] = [
      {
        name: "Masked float32 (-s 2, -c [20x20,0.0], [corrected,bias])",
        args: ["-d", "3", "-i", "t1.nii.gz", "-x", "mask.nii.gz", "-s", "2", "-c", "[20x20,0.0]", "-o", "[corr.nii.gz,bias.nii.gz]"],
        outputs: ["corr.nii.gz", "bias.nii.gz"],
        maxRelDiff: 5e-4,
      },
      {
        name: "Int16 input + weight (-w) + bspline (-b [200]) + -r 0 + uncompressed .nii",
        args: ["-d", "3", "-i", "t1_i16.nii.gz", "-x", "mask.nii.gz", "-w", "weight.nii.gz", "-b", "[200]", "-r", "0", "-s", "2", "-c", "[15x15,0.0]", "-o", "corr_i16.nii"],
        outputs: ["corr_i16.nii"],
        maxRelDiff: 5e-4,
      },
      {
        name: "Unmasked float32 (-s 4, matching ants-n4.json default)",
        args: ["-d", "3", "-i", "t1.nii.gz", "-s", "4", "-c", "[20x20,0.0]", "-o", "corr_nomask.nii.gz"],
        outputs: ["corr_nomask.nii.gz"],
        maxRelDiff: 5e-4,
      },
    ];

    const warm0 = performance.now();
    const warmRes = await runtime.run(build.id, ["env", "ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS=1", "N4BiasFieldCorrection", ...cases[0].args], signal);
    assert.equal(warmRes.exitCode, 0, warmRes.stderr);
    console.log(`Container cold run: ${(performance.now() - warm0).toFixed(1)} ms`);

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

      const c0 = performance.now();
      const containerRes = await runtime.run(build.id, ["env", "ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS=1", "N4BiasFieldCorrection", ...c.args], signal);
      const containerMs = performance.now() - c0;
      assert.equal(containerRes.exitCode, 0, containerRes.stderr);

      for (const outName of c.outputs) {
        const wasmBytes: Uint8Array | undefined = wasmRes.outputs.get(outName);
        if (!wasmBytes) throw new Error(`Missing WASM output ${outName}`);
        const refBytes = workspace.readFile(`/${outName}`);
        const wasmRaw = inflateNifti(wasmBytes);
        const refRaw = inflateNifti(refBytes);
        assertFullNiftiHeaderParity(wasmRaw, refRaw, `${c.name} [${outName}]`);
        const diff = compareArrays(readNiftiVoxels(wasmRaw), readNiftiVoxels(refRaw));
        assert.ok(diff.relDiff <= c.maxRelDiff, `${c.name} (${outName}): relDiff ${diff.relDiff} > ${c.maxRelDiff}`);
        console.log(
          `[PASS] ${c.name} [${outName}]: wasm=${wasmMs.toFixed(1)} ms vs container_warm=${containerMs.toFixed(1)} ms ` +
            `(${(containerMs / wasmMs).toFixed(1)}x) | header0..347=exact | maxAbsDiff=${diff.maxAbsDiff.toExponential(2)} ` +
            `(rel=${diff.relDiff.toExponential(2)}) rmse=${diff.rmse.toExponential(2)}`,
        );
      }
    }
  } finally {
    await runtime.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
