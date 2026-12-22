#!/usr/bin/env node
/**
 * Phase 1 Measurement Spike: Benchmark FSL arm64 tools (`bet`, `flirt`, `fast`,
 * `mcflirt`, `dtifit`) inside Neurodesktop's headless `ContainerRuntime`
 * (Unkernel + signed CVMFS or `.simg` byte-range streaming).
 *
 * Pre-committed Go/No-Go thresholds (set BEFORE running measurements):
 *   - First-use download bytes per tool (cold): Go <= 250 MiB, Conditional <= 500 MiB, No-Go > 500 MiB
 *   - Warm wall-clock time (desktop 4 vCPUs):
 *       bet     : Go <=  30 s, No-Go >  90 s
 *       flirt   : Go <=  60 s, No-Go > 180 s
 *       fast    : Go <= 180 s, No-Go > 420 s
 *       mcflirt : Go <=  90 s, No-Go > 240 s
 *       dtifit  : Go <=  45 s, No-Go > 150 s
 *   - Guest RAM budget: <= 2048 MiB allocated without OOM
 *
 * Test volumes are constructed in pure Node.js from FSL's MNI152_T1_2mm templates
 * (read directly from CVMFS without invoking guest Python/NumPy) so first-use
 * download bytes reflect only the C++ FSL binaries and shared libraries.
 *
 * Usage:
 *   node --experimental-wasm-jspi scripts/bench-fsl-spike.ts [--cpus 4] [--source cvmfs|auto] [--out report.json]
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import initSqlJs from "sql.js";
import { createKernel, MemoryFs } from "unkernel/node";
import { archiveHost } from "../src/archives/mirrors.ts";
import { ContainerRuntime } from "../src/container/runtime.ts";

export const GO_NOGO_THRESHOLDS = {
  maxGuestRamMiB: 2048,
  downloadMiB: { go: 250, noGo: 500 },
  warmSeconds: {
    bet: { go: 30, noGo: 90 },
    flirt: { go: 60, noGo: 180 },
    fast: { go: 180, noGo: 420 },
    mcflirt: { go: 90, noGo: 240 },
    dtifit: { go: 45, noGo: 150 },
  },
} as const;

type ToolKey = keyof typeof GO_NOGO_THRESHOLDS.warmSeconds;

function parseArgs(argv: string[]) {
  let cpus = 4;
  let source: "cvmfs" | "auto" = "cvmfs";
  let memoryMiB = 2048;
  let outFile = "";
  let onlyTools: Set<string> | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cpus" && argv[i + 1]) cpus = Number(argv[++i]);
    else if (arg === "--source" && argv[i + 1]) source = argv[++i] as "cvmfs" | "auto";
    else if (arg === "--memory-mib" && argv[i + 1]) memoryMiB = Number(argv[++i]);
    else if (arg === "--out" && argv[i + 1]) outFile = argv[++i];
    else if (arg === "--tools" && argv[i + 1]) {
      onlyTools = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    }
  }
  return { cpus, source, memoryMiB, outFile, onlyTools };
}

interface NetCounters {
  requests: number;
  cvmfsRequests: number;
  simgRequests: number;
  totalBytes: number;
  cvmfsBytes: number;
  simgBytes: number;
}

function createCountingFetch() {
  const counters: NetCounters = {
    requests: 0,
    cvmfsRequests: 0,
    simgRequests: 0,
    totalBytes: 0,
    cvmfsBytes: 0,
    simgBytes: 0,
  };

  const countingFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const isSimg = url.startsWith(archiveHost);
    const isCvmfs = url.includes("/cvmfs/");
    counters.requests++;
    if (isSimg) counters.simgRequests++;
    else if (isCvmfs) counters.cvmfsRequests++;

    const response = await fetch(input, init);
    if (!response.body || init?.method === "HEAD") {
      return response;
    }

    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          counters.totalBytes += chunk.byteLength;
          if (isSimg) counters.simgBytes += chunk.byteLength;
          else if (isCvmfs) counters.cvmfsBytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
    );

    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  const snapshot = (): NetCounters => ({ ...counters });
  const delta = (before: NetCounters): NetCounters => ({
    requests: counters.requests - before.requests,
    cvmfsRequests: counters.cvmfsRequests - before.cvmfsRequests,
    simgRequests: counters.simgRequests - before.simgRequests,
    totalBytes: counters.totalBytes - before.totalBytes,
    cvmfsBytes: counters.cvmfsBytes - before.cvmfsBytes,
    simgBytes: counters.simgBytes - before.simgBytes,
  });

  return { countingFetch, snapshot, delta };
}

async function probeSimgArchive(buildId: string) {
  const candidates = [
    `${archiveHost}${encodeURIComponent(buildId)}.simg`,
    `${archiveHost}temporary-builds-new/${encodeURIComponent(buildId)}.simg`,
  ];
  for (const url of candidates) {
    const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(15_000) });
    if (res.ok) {
      return {
        found: true,
        url,
        status: res.status,
        sizeBytes: Number(res.headers.get("content-length") ?? 0),
        sizeMiB: mb(Number(res.headers.get("content-length") ?? 0)),
        etag: res.headers.get("etag"),
        versionId: res.headers.get("x-amz-version-id"),
        acceptRanges: res.headers.get("accept-ranges"),
        corsOrigin: res.headers.get("access-control-allow-origin"),
        lastModified: res.headers.get("last-modified"),
      };
    }
  }
  return { found: false, candidates };
}

function classify(value: number, go: number, noGo: number): "GO" | "CONDITIONAL" | "NO-GO" {
  if (value <= go) return "GO";
  if (value <= noGo) return "CONDITIONAL";
  return "NO-GO";
}

function mb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

// Minimal NIfTI-1 reader/writer for preparing deterministic 3D/4D test volumes from MNI152_T1_2mm
// on the host without fetching guest Python/NumPy/Nibabel.
function parseNifti1Float32(gzBytes: Uint8Array) {
  const raw = gunzipSync(gzBytes);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const sizeofHdr = dv.getInt32(0, true);
  assert.equal(sizeofHdr, 348, `Expected little-endian NIfTI-1 header (348), got ${sizeofHdr}`);
  const nx = dv.getInt16(42, true);
  const ny = dv.getInt16(44, true);
  const nz = dv.getInt16(46, true);
  const datatype = dv.getInt16(70, true);
  const voxOffset = Math.max(352, Math.floor(dv.getFloat32(108, true)));
  const sclSlope = dv.getFloat32(112, true) || 1;
  const sclInter = dv.getFloat32(116, true) || 0;
  const count = nx * ny * nz;
  const data = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    let v = 0;
    if (datatype === 2) v = dv.getUint8(voxOffset + i);
    else if (datatype === 4) v = dv.getInt16(voxOffset + i * 2, true);
    else if (datatype === 8) v = dv.getInt32(voxOffset + i * 4, true);
    else if (datatype === 16) v = dv.getFloat32(voxOffset + i * 4, true);
    else if (datatype === 64) v = dv.getFloat64(voxOffset + i * 8, true);
    else if (datatype === 512) v = dv.getUint16(voxOffset + i * 2, true);
    else throw new Error(`Unsupported NIfTI datatype ${datatype}`);
    data[i] = v * sclSlope + sclInter;
  }
  return { header: new Uint8Array(raw.subarray(0, 352)), nx, ny, nz, data };
}

function writeNifti1Float32(
  templateHeader: Uint8Array,
  dims: [number, number, number] | [number, number, number, number],
  pixdimScale: number,
  data: Float32Array,
  trSec = 2.0,
): Uint8Array {
  const out = new Uint8Array(352 + data.byteLength);
  out.set(templateHeader.subarray(0, 348), 0);
  const dv = new DataView(out.buffer);
  const ndim = dims.length;
  dv.setInt16(40, ndim, true);
  dv.setInt16(42, dims[0], true);
  dv.setInt16(44, dims[1], true);
  dv.setInt16(46, dims[2], true);
  dv.setInt16(48, ndim === 4 ? dims[3]! : 1, true);
  dv.setInt16(70, 16, true); // DT_FLOAT32
  dv.setInt16(72, 32, true); // bitpix
  dv.setFloat32(80, dv.getFloat32(80, true) * pixdimScale, true);
  dv.setFloat32(84, dv.getFloat32(84, true) * pixdimScale, true);
  dv.setFloat32(88, dv.getFloat32(88, true) * pixdimScale, true);
  if (ndim === 4) dv.setFloat32(92, trSec, true);
  dv.setFloat32(108, 352, true); // vox_offset
  dv.setFloat32(112, 1, true); // scl_slope
  dv.setFloat32(116, 0, true); // scl_inter
  if (pixdimScale !== 1) {
    // Scale sform affine rows (bytes 280..328) by pixdimScale on rotation/scale columns (0,1,2)
    for (const rowOff of [280, 296, 312]) {
      for (let c = 0; c < 3; c++) {
        dv.setFloat32(rowOff + c * 4, dv.getFloat32(rowOff + c * 4, true) * pixdimScale, true);
      }
    }
  }
  new Uint8Array(out.buffer, 352).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return gzipSync(out, { level: 1 });
}

function makePrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

async function readCvmfsFile(runtime: ContainerRuntime, path: string): Promise<Uint8Array> {
  const attr = await runtime.cvmfs.getattr(path);
  const size = attr.size ?? 0;
  assert(size > 0, `Empty or missing CVMFS file: ${path}`);
  const file = await runtime.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
  return await file.read(0, size);
}

async function prepareHostDatasets(runtime: ContainerRuntime, build: { id: string; version: string }, workspace: MemoryFs) {
  const stdDir = `/containers/${build.id}/${build.id}.simg/opt/fsl-${build.version}/data/standard`;
  const [t1Gz, brainGz, maskGz] = await Promise.all([
    readCvmfsFile(runtime, `${stdDir}/MNI152_T1_2mm.nii.gz`),
    readCvmfsFile(runtime, `${stdDir}/MNI152_T1_2mm_brain.nii.gz`),
    readCvmfsFile(runtime, `${stdDir}/MNI152_T1_2mm_brain_mask.nii.gz`),
  ]);

  workspace.writeFile("/t1_2mm.nii.gz", t1Gz);
  workspace.writeFile("/mni_2mm_brain.nii.gz", brainGz);

  const brain = parseNifti1Float32(brainGz);
  const mask = parseNifti1Float32(maskGz);
  const { nx, ny, nz } = brain;

  // 1. Shifted T1w brain (+2 x, -2 y) for FLIRT 12-DOF registration
  const shifted = new Float32Array(nx * ny * nz);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      const sy = (y + 2 + ny) % ny;
      for (let x = 0; x < nx; x++) {
        const sx = (x - 2 + nx) % nx;
        shifted[x + nx * (y + ny * z)] = brain.data[sx + nx * (sy + ny * z)]!;
      }
    }
  }
  workspace.writeFile("/t1_brain_shifted.nii.gz", writeNifti1Float32(brain.header, [nx, ny, nz], 1, shifted));

  // 2. Subsampled 2x EPI grid (46x55x46, 4mm) for 30-vol BOLD and 7-dir DWI
  const ex = Math.ceil(nx / 2);
  const ey = Math.ceil(ny / 2);
  const ez = Math.ceil(nz / 2);
  const epiCount = ex * ey * ez;
  const epiBase = new Float32Array(epiCount);
  const epiMask = new Float32Array(epiCount);
  for (let z = 0; z < ez; z++) {
    for (let y = 0; y < ey; y++) {
      for (let x = 0; x < ex; x++) {
        const srcIdx = x * 2 + nx * (y * 2 + ny * (z * 2));
        const dstIdx = x + ex * (y + ey * z);
        epiBase[dstIdx] = brain.data[srcIdx]!;
        epiMask[dstIdx] = mask.data[srcIdx]! > 0.5 ? 1 : 0;
      }
    }
  }

  const rand = makePrng(42);
  const nVols = 30;
  const bold = new Float32Array(epiCount * nVols);
  for (let t = 0; t < nVols; t++) {
    const dx = Math.round(Math.sin(t / 5));
    const offset = t * epiCount;
    for (let z = 0; z < ez; z++) {
      for (let y = 0; y < ey; y++) {
        for (let x = 0; x < ex; x++) {
          const sx = (x - dx + ex) % ex;
          const srcIdx = sx + ex * (y + ey * z);
          const dstIdx = x + ex * (y + ey * z);
          const noise = epiMask[dstIdx] ? (rand() - 0.5) * 30 : 0;
          bold[offset + dstIdx] = Math.max(0, epiBase[srcIdx]! + noise);
        }
      }
    }
  }
  workspace.writeFile("/bold_30vol.nii.gz", writeNifti1Float32(brain.header, [ex, ey, ez, nVols], 2, bold, 2.0));

  // 3. 7-volume DWI (1 b=0 + 6 b=1000 dirs) + mask + bvals + bvecs
  const bvals = [0, 1000, 1000, 1000, 1000, 1000, 1000];
  const bvecs = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [0.707107, 0.707107, 0],
    [0.707107, 0, 0.707107],
    [0, 0.707107, 0.707107],
  ];
  const dwi = new Float32Array(epiCount * bvals.length);
  const D = [0.0012, 0.0005, 0.0005];
  for (let i = 0; i < bvals.length; i++) {
    const b = bvals[i]!;
    const g = bvecs[i]!;
    const adc = g[0]! * g[0]! * D[0]! + g[1]! * g[1]! * D[1]! + g[2]! * g[2]! * D[2]!;
    const atten = Math.exp(-b * adc);
    const offset = i * epiCount;
    for (let p = 0; p < epiCount; p++) {
      if (!epiMask[p]) continue;
      const s0 = Math.max(10, epiBase[p]!);
      const noise = (rand() - 0.5) * 10;
      dwi[offset + p] = Math.max(0, s0 * atten + noise);
    }
  }
  workspace.writeFile("/dwi_7dir.nii.gz", writeNifti1Float32(brain.header, [ex, ey, ez, bvals.length], 2, dwi, 1.0));
  workspace.writeFile("/dwi_mask.nii.gz", writeNifti1Float32(brain.header, [ex, ey, ez], 2, epiMask));
  workspace.writeFile("/bvals", new TextEncoder().encode(`${bvals.join(" ")}\n`));
  const bvecLines = [0, 1, 2].map((axis) => bvecs.map((g) => g[axis]!.toFixed(6)).join(" ")).join("\n") + "\n";
  workspace.writeFile("/bvecs", new TextEncoder().encode(bvecLines));

  return {
    t1Shape: [nx, ny, nz],
    boldShape: [ex, ey, ez, nVols],
    dwiShape: [ex, ey, ez, bvals.length],
  };
}

async function main() {
  const { cpus, source, memoryMiB, outFile, onlyTools } = parseArgs(process.argv.slice(2));
  const { countingFetch, snapshot, delta } = createCountingFetch();

  console.error(`[bench-fsl] Starting Phase 1 spike: cpus=${cpus}, source=${source}, memoryMiB=${memoryMiB}`);
  const bootStart = performance.now();
  const netBeforeBoot = snapshot();
  const workspace = new MemoryFs();
  const runtime = await ContainerRuntime.start({
    workspace,
    sqlite: await initSqlJs(),
    fetch: countingFetch,
    containerSource: source,
    boot: (mounts) => createKernel({ cpus, worker: true, memoryMiB, mounts }),
  });

  try {
    const tools = await runtime.tools();
    const fslBuilds = tools.get("fsl") ?? [];
    assert(fslBuilds.length > 0, "No arm64 fsl build found on CVMFS");
    const build = fslBuilds[0]!;
    const bootMs = performance.now() - bootStart;
    const bootNet = delta(netBeforeBoot);

    const simgProbe = await probeSimgArchive(build.id);
    console.error(
      `[bench-fsl] CVMFS rev=${runtime.cvmfs.snapshot.revision} build=${build.id} (arm64 fsl builds=${fslBuilds.length})`,
    );
    console.error(`[bench-fsl] S3 .simg probe: ${JSON.stringify(simgProbe)}`);

    // Prepare standard inputs on host directly from MNI152_T1_2mm templates (zero guest Python fetched)
    const prepNetBefore = snapshot();
    const prepStart = performance.now();
    const shapes = await prepareHostDatasets(runtime, build, workspace);
    const prepMs = performance.now() - prepStart;
    const prepNet = delta(prepNetBefore);
    console.error(
      `[bench-fsl] Host dataset prep (${Math.round(prepMs)} ms, +${mb(prepNet.totalBytes)} MiB): ${JSON.stringify(shapes)}`,
    );

    const signal = AbortSignal.timeout(900_000);
    const prepareNetBefore = snapshot();
    const nprocRes = await runtime.run(build.id, ["getconf", "_NPROCESSORS_ONLN"], signal);
    const prepareNet = delta(prepareNetBefore);
    assert.equal(nprocRes.exitCode, 0, nprocRes.stderr);
    const guestCpus = Number(nprocRes.stdout.trim());
    const backingSource = runtime.source(build.id);
    console.error(
      `[bench-fsl] Container prepare + getconf (${Math.round(nprocRes.milliseconds)} ms, +${mb(prepareNet.totalBytes)} MiB): vCPUs=${guestCpus}, backing=${backingSource}`,
    );

    const threads = [`OMP_NUM_THREADS=${cpus}`, `OPENBLAS_NUM_THREADS=${cpus}`, "FSLOUTPUTTYPE=NIFTI_GZ"];

    const workloads: Array<{
      id: ToolKey;
      description: string;
      inputSummary: string;
      cmd: (suffix: string) => string[];
      verifyFile: (suffix: string) => string;
    }> = [
      {
        id: "bet",
        description: "FSL BET brain extraction (-f 0.5 -m)",
        inputSummary: "MNI152_T1_2mm (91x109x91)",
        cmd: (s) => ["env", ...threads, "bet", "/data/t1_2mm.nii.gz", `/data/bet_out_${s}.nii.gz`, "-f", "0.5", "-m"],
        verifyFile: (s) => `/bet_out_${s}_mask.nii.gz`,
      },
      {
        id: "flirt",
        description: "FSL FLIRT 12-DOF affine registration",
        inputSummary: "MNI152_T1_2mm_brain shifted -> MNI152_T1_2mm_brain (91x109x91)",
        cmd: (s) => [
          "env", ...threads, "flirt",
          "-in", "/data/t1_brain_shifted.nii.gz",
          "-ref", "/data/mni_2mm_brain.nii.gz",
          "-out", `/data/flirt_out_${s}.nii.gz`,
          "-omat", `/data/flirt_out_${s}.mat`,
          "-dof", "12",
        ],
        verifyFile: (s) => `/flirt_out_${s}.nii.gz`,
      },
      {
        id: "fast",
        description: "FSL FAST 3-class tissue segmentation (-t 1 -n 3)",
        inputSummary: "MNI152_T1_2mm_brain (91x109x91)",
        cmd: (s) => [
          "env", ...threads, "fast",
          "-t", "1", "-n", "3",
          "-o", `/data/fast_out_${s}`,
          "/data/mni_2mm_brain.nii.gz",
        ],
        verifyFile: (s) => `/fast_out_${s}_seg.nii.gz`,
      },
      {
        id: "mcflirt",
        description: "FSL MCFLIRT 4D BOLD motion correction (-plots)",
        inputSummary: "46x55x46x30 synthetic EPI BOLD (30 volumes)",
        cmd: (s) => [
          "env", ...threads, "mcflirt",
          "-in", "/data/bold_30vol.nii.gz",
          "-out", `/data/mcflirt_out_${s}`,
          "-plots",
        ],
        verifyFile: (s) => `/mcflirt_out_${s}.nii.gz`,
      },
      {
        id: "dtifit",
        description: "FSL DTIFIT diffusion tensor fitting",
        inputSummary: "46x55x46x7 DWI (1 b0 + 6 b1000 dirs)",
        cmd: (s) => [
          "env", ...threads, "dtifit",
          "-k", "/data/dwi_7dir.nii.gz",
          "-o", `/data/dtifit_out_${s}`,
          "-m", "/data/dwi_mask.nii.gz",
          "-r", "/data/bvecs",
          "-b", "/data/bvals",
        ],
        verifyFile: (s) => `/dtifit_out_${s}_FA.nii.gz`,
      },
    ];

    const results: Record<string, unknown>[] = [];
    for (const w of workloads) {
      if (onlyTools && !onlyTools.has(w.id)) continue;
      console.error(`[bench-fsl] Running ${w.id} (cold)...`);
      const coldNetBefore = snapshot();
      const coldRes = await runtime.run(build.id, w.cmd("cold"), signal);
      const coldNet = delta(coldNetBefore);
      assert.equal(coldRes.exitCode, 0, `${w.id} cold failed (exit ${coldRes.exitCode}): ${coldRes.stderr}\n${coldRes.stdout}`);
      const coldOut = workspace.readFile(w.verifyFile("cold"));
      const coldSha = createHash("sha256").update(coldOut).digest("hex").slice(0, 16);

      console.error(
        `[bench-fsl] ${w.id} cold: ${(coldRes.milliseconds / 1000).toFixed(2)}s, +${mb(coldNet.totalBytes)} MiB (${coldNet.requests} reqs), out=${coldOut.byteLength} B`,
      );

      console.error(`[bench-fsl] Running ${w.id} (warm)...`);
      const warmNetBefore = snapshot();
      const warmRes = await runtime.run(build.id, w.cmd("warm"), signal);
      const warmNet = delta(warmNetBefore);
      assert.equal(warmRes.exitCode, 0, `${w.id} warm failed (exit ${warmRes.exitCode}): ${warmRes.stderr}\n${warmRes.stdout}`);
      const warmOut = workspace.readFile(w.verifyFile("warm"));
      const warmSha = createHash("sha256").update(warmOut).digest("hex").slice(0, 16);

      const mem = process.memoryUsage();
      const maxRssKiB = process.resourceUsage().maxRSS;
      const warmSeconds = warmRes.milliseconds / 1000;
      const coldDownloadMiB = mb(coldNet.totalBytes);
      const thresh = GO_NOGO_THRESHOLDS.warmSeconds[w.id];
      const timeVerdict = classify(warmSeconds, thresh.go, thresh.noGo);
      const downloadVerdict = classify(
        coldDownloadMiB,
        GO_NOGO_THRESHOLDS.downloadMiB.go,
        GO_NOGO_THRESHOLDS.downloadMiB.noGo,
      );

      const row = {
        tool: w.id,
        description: w.description,
        inputSummary: w.inputSummary,
        coldMs: Math.round(coldRes.milliseconds),
        warmMs: Math.round(warmRes.milliseconds),
        coldSeconds: Math.round((coldRes.milliseconds / 1000) * 100) / 100,
        warmSeconds: Math.round(warmSeconds * 100) / 100,
        coldDownloadBytes: coldNet.totalBytes,
        coldDownloadMiB,
        coldRequests: coldNet.requests,
        coldCvmfsBytes: coldNet.cvmfsBytes,
        coldSimgBytes: coldNet.simgBytes,
        warmDownloadBytes: warmNet.totalBytes,
        warmRequests: warmNet.requests,
        outputBytes: warmOut.byteLength,
        coldOutputSha16: coldSha,
        warmOutputSha16: warmSha,
        rssMiB: mb(mem.rss),
        maxRssMiB: Math.round((maxRssKiB / 1024) * 100) / 100,
        thresholds: {
          warmGoSec: thresh.go,
          warmNoGoSec: thresh.noGo,
          downloadGoMiB: GO_NOGO_THRESHOLDS.downloadMiB.go,
          downloadNoGoMiB: GO_NOGO_THRESHOLDS.downloadMiB.noGo,
        },
        timeVerdict,
        downloadVerdict,
      };
      results.push(row);
      console.error(
        `[bench-fsl] ${w.id} warm: ${row.warmSeconds}s [${timeVerdict}], coldDL=${row.coldDownloadMiB} MiB [${downloadVerdict}], maxRSS=${row.maxRssMiB} MiB`,
      );
    }

    const totalNet = snapshot();
    const report = {
      timestamp: new Date().toISOString(),
      environment: {
        runtime: "node-unkernel",
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        cpusRequested: cpus,
        guestCpusOnline: guestCpus,
        memoryMiB,
        containerSourcePolicy: source,
        containerBackingUsed: backingSource,
      },
      cvmfs: {
        revision: runtime.cvmfs.snapshot.revision,
        fslBuildId: build.id,
        fslVersion: build.version,
        fslDate: build.date,
        availableArm64FslBuilds: fslBuilds.map((b) => b.id),
      },
      simgArchive: simgProbe,
      thresholds: GO_NOGO_THRESHOLDS,
      boot: {
        bootMs: Math.round(bootMs),
        bootDownloadBytes: bootNet.totalBytes,
        bootDownloadMiB: mb(bootNet.totalBytes),
        bootRequests: bootNet.requests,
        prepMs: Math.round(prepMs),
        prepDownloadBytes: prepNet.totalBytes,
        prepDownloadMiB: mb(prepNet.totalBytes),
        containerPrepareMs: Math.round(nprocRes.milliseconds),
        containerPrepareDownloadBytes: prepareNet.totalBytes,
        containerPrepareDownloadMiB: mb(prepareNet.totalBytes),
      },
      totals: {
        totalDownloadBytes: totalNet.totalBytes,
        totalDownloadMiB: mb(totalNet.totalBytes),
        totalCvmfsBytes: totalNet.cvmfsBytes,
        totalSimgBytes: totalNet.simgBytes,
        totalRequests: totalNet.requests,
        peakMaxRssMiB: Math.round((process.resourceUsage().maxRSS / 1024) * 100) / 100,
      },
      results,
    };

    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (outFile) await writeFile(outFile, json, "utf8");
    process.stdout.write(json);
  } finally {
    await runtime.stop();
  }
}

main().catch((err) => {
  console.error("[bench-fsl] ERROR:", err);
  process.exit(1);
});
