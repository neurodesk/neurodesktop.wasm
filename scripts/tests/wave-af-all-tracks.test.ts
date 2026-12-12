import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { createNeurodeskAiTools } from "../../jupyter/src/ai-tools-core.ts";
import { NEURODESK_AI_TOOL_SPECS } from "../../jupyter/src/ai-tool-specs.ts";
import { ZERO_EGRESS_LOCAL_TOOL_NAMES } from "../../jupyter/src/ai-local-constants.ts";
import type { NeurodeskBridge } from "../../jupyter/src/bridge.ts";
import { computeEegBandPowerFromPsd, computeWelchPsd } from "../../jupyter/src/eeg-spectral.ts";
import { buildWorkshopShareLink } from "../../jupyter/src/workshop-link.ts";
import { Workspace } from "../../src/app/files.ts";
import { runAtlasVolumetry, runVolumeMath, type StorageBridgeContext } from "../../src/jupyter/storage-bridge.ts";
import { saveBrainMaskArtifact } from "../../src/niivue/brain-mask.ts";
import { decodeNifti1Volume, gunzipNiftiIfNeeded } from "../../src/niivue/nifti1-io.ts";
import { computeVolumeMathNiftiBytes } from "../../src/niivue/volume-math.ts";
import { computeVolumetryFromNiftiBytes, formatVolumetryTsv } from "../../src/niivue/volumetry.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import {
  auditJupyterShellCache,
  cacheJupyterLiteShell,
  clearJupyterLiteShellCache,
  inspectOfflineReadiness,
  JUPYTER_SHELL_CACHE_NAME,
  parseJupyterPrecacheManifest,
} from "../../src/storage/offline-readiness.ts";

// ---------------------------------------------------------------------------
// Helpers: Synthetic NIfTI-1 3D/4D & EDF Builders + In-Memory CacheStorage
// ---------------------------------------------------------------------------

function makeNifti1Float32(
  dims: [number, number, number] | [number, number, number, number],
  fill: (x: number, y: number, z: number, t: number) => number,
  opts: {
    pixDims?: [number, number, number];
    sformCode?: number;
    originMm?: [number, number, number];
  } = {},
): Uint8Array {
  const [nx, ny, nz] = dims;
  const nt = dims.length === 4 ? dims[3] : 1;
  const nVox = nx * ny * nz * nt;
  const buf = new Uint8Array(352 + nVox * 4);
  const dv = new DataView(buf.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, nt > 1 ? 4 : 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, nt, true);
  dv.setInt16(70, 16, true); // FLOAT32
  dv.setInt16(72, 32, true);
  const [px, py, pz] = opts.pixDims ?? [2, 2, 2];
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, px, true);
  dv.setFloat32(84, py, true);
  dv.setFloat32(88, pz, true);
  if (nt > 1) dv.setFloat32(92, 2.0, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  buf[123] = nt > 1 ? (2 | 8) : 2; // mm + sec
  const sCode = opts.sformCode ?? 4; // MNI-152 by default
  const [ox, oy, oz] = opts.originMm ?? [0, 0, 0];
  dv.setInt16(252, 0, true);
  dv.setInt16(254, sCode, true);
  dv.setFloat32(280, px, true);
  dv.setFloat32(292, ox, true);
  dv.setFloat32(300, py, true);
  dv.setFloat32(308, oy, true);
  dv.setFloat32(320, pz, true);
  dv.setFloat32(324, oz, true);
  buf[344] = 0x6e;
  buf[345] = 0x2b;
  buf[346] = 0x31;
  buf[347] = 0x00;

  let idx = 0;
  for (let t = 0; t < nt; t++) {
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          dv.setFloat32(352 + idx * 4, fill(x, y, z, t), true);
          idx++;
        }
      }
    }
  }
  return buf;
}

function makeSyntheticEdfSine(channelLabel: string, freqHz: number, ampUv: number, fs = 256, durationSec = 4): Uint8Array {
  const nRec = durationSec;
  const nSampPerRec = fs;
  const headerBytes = 256 + 256; // 1 signal
  const dataBytes = nRec * nSampPerRec * 2;
  const buf = new Uint8Array(headerBytes + dataBytes);
  const enc = new TextEncoder();
  const putAscii = (off: number, len: number, val: string) => {
    const padded = val.padEnd(len, " ").slice(0, len);
    buf.set(enc.encode(padded), off);
  };
  putAscii(0, 8, "0");
  putAscii(8, 80, "X X X X");
  putAscii(88, 80, "Startdate 01-JAN-2026 X X X");
  putAscii(168, 8, "01.01.26");
  putAscii(176, 8, "00.00.00");
  putAscii(184, 8, String(headerBytes));
  putAscii(192, 44, "");
  putAscii(236, 8, String(nRec));
  putAscii(244, 8, "1");
  putAscii(252, 4, "1");

  // Per-signal header (1 channel)
  putAscii(256, 16, channelLabel);
  putAscii(272, 80, "AgAgCl");
  putAscii(352, 8, "uV");
  putAscii(360, 8, "-1000");
  putAscii(368, 8, "1000");
  putAscii(376, 8, "-32768");
  putAscii(384, 8, "32767");
  putAscii(392, 80, "");
  putAscii(472, 8, String(nSampPerRec));
  putAscii(480, 32, "");

  const dv = new DataView(buf.buffer);
  let sampleIdx = 0;
  for (let r = 0; r < nRec; r++) {
    for (let s = 0; s < nSampPerRec; s++) {
      const t = sampleIdx / fs;
      const uv = ampUv * Math.sin(2 * Math.PI * freqHz * t);
      const dig = Math.max(-32768, Math.min(32767, Math.round((uv / 1000) * 32767)));
      dv.setInt16(headerBytes + sampleIdx * 2, dig, true);
      sampleIdx++;
    }
  }
  return buf;
}

class MemoryCache {
  private readonly map = new Map<string, Response>();
  async match(req: RequestInfo | URL): Promise<Response | undefined> {
    const key = typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
    return this.map.get(key)?.clone();
  }
  async put(req: RequestInfo | URL, resp: Response): Promise<void> {
    const key = typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
    this.map.set(key, resp.clone());
  }
  async delete(req: RequestInfo | URL): Promise<boolean> {
    const key = typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
    return this.map.delete(key);
  }
  async keys(): Promise<Request[]> {
    return [...this.map.keys()].map((url) => new Request(url));
  }
}

class MemoryCacheStorage {
  private readonly caches = new Map<string, MemoryCache>();
  async has(name: string): Promise<boolean> {
    return this.caches.has(name);
  }
  async open(name: string): Promise<MemoryCache> {
    let c = this.caches.get(name);
    if (!c) {
      c = new MemoryCache();
      this.caches.set(name, c);
    }
    return c;
  }
  async delete(name: string): Promise<boolean> {
    return this.caches.delete(name);
  }
  async keys(): Promise<string[]> {
    return [...this.caches.keys()];
  }
}

function makeStorageCtx(workspace: Workspace, readOnlyTab = false): StorageBridgeContext {
  return {
    workspace,
    opfs: {
      isReadOnly: () => readOnlyTab,
      state: () => (readOnlyTab ? "readonly" : "writing"),
      lastError: () => undefined,
      enabled: () => true,
      hasPendingWrites: () => false,
      flushNow: async () => ({ ok: true }),
    } as never,
    dirMtimes: {
      delete: () => {},
      stable: () => {},
    } as never,
    getActiveDiskCache: () => undefined,
    getRunningRuntime: () => undefined,
    getActiveBusyPaths: () => new Set(),
    getArchiveLibrary: async () => ({ listSaved: async () => [] }) as never,
    syncPersistUi: () => {},
    errorText: (e) => (e instanceof Error ? e.message : String(e)),
  };
}

// ============================================================================
// Track 1: Air-Gapped JupyterLite Offline Precache Manifest & Verification
// ============================================================================

test("Wave AF Track 1: parseJupyterPrecacheManifest validates schema and rejects unsafe paths", () => {
  const valid = parseJupyterPrecacheManifest({
    schemaVersion: 1,
    version: "abc123456789",
    totalBytes: 300,
    files: [
      { path: "lab/index.html", bytes: 100 },
      { path: "jupyter-lite.json", bytes: 200 },
    ],
  });
  assert.equal(valid.files.length, 2);
  assert.equal(valid.version, "abc123456789");

  assert.throws(() => parseJupyterPrecacheManifest({ schemaVersion: 2, version: "v", files: [{ path: "lab/index.html", bytes: 1 }] }));
  assert.throws(() => parseJupyterPrecacheManifest({ schemaVersion: 1, version: "v", files: [{ path: "lab/index.html", bytes: 1 }] }), /missing required entrypoints/i);
  assert.throws(() => parseJupyterPrecacheManifest({
    schemaVersion: 1,
    version: "v",
    files: [
      { path: "lab/index.html", bytes: 1 },
      { path: "jupyter-lite.json", bytes: 1 },
      { path: "../secret.js", bytes: 1 },
    ],
  }), /Unsafe/i);
  assert.throws(() => parseJupyterPrecacheManifest({
    schemaVersion: 1,
    version: "v",
    files: [
      { path: "lab/index.html", bytes: 1 },
      { path: "jupyter-lite.json", bytes: 1 },
      { path: "https://evil.example/a.js", bytes: 1 },
    ],
  }), /Unsafe/i);
});

test("Wave AF Track 1: cacheJupyterLiteShell precaches subpath manifest, prunes stale entries, rejects HTML fallback, and reaches 100% READY", async () => {
  const cs = new MemoryCacheStorage() as unknown as CacheStorage;
  const baseHref = "https://neurodesk.github.io/neurodesktop.wasm/jupyter.html";
  const manifestObj = {
    schemaVersion: 1,
    version: "v1-deadbeef",
    totalBytes: 320,
    files: [
      { path: "lab/index.html", bytes: 100 },
      { path: "jupyter-lite.json", bytes: 120 },
      { path: "build/bundle.abc.js", bytes: 100 },
    ],
  };

  // Seed a stale asset from an older deploy to confirm pruning
  const preCache = await cs.open(JUPYTER_SHELL_CACHE_NAME);
  await preCache.put(
    "https://neurodesk.github.io/neurodesktop.wasm/jupyter/build/stale-old.js",
    new Response("old", { status: 200 }),
  );

  const serverFiles: Record<string, { body: string; ct: string }> = {
    "https://neurodesk.github.io/neurodesktop.wasm/jupyter/precache-manifest.json": {
      body: JSON.stringify(manifestObj),
      ct: "application/json",
    },
    "https://neurodesk.github.io/neurodesktop.wasm/jupyter/lab/index.html": {
      body: "<!doctype html><html><body>Lab</body></html>",
      ct: "text/html; charset=utf-8",
    },
    "https://neurodesk.github.io/neurodesktop.wasm/jupyter/jupyter-lite.json": {
      body: '{"jupyter-config-data":{}}',
      ct: "application/json",
    },
    "https://neurodesk.github.io/neurodesktop.wasm/jupyter/build/bundle.abc.js": {
      body: "console.log('ok');",
      ct: "application/javascript",
    },
  };

  const progress: Array<[number, number]> = [];
  const res = await cacheJupyterLiteShell({
    baseHref,
    cacheStorage: cs,
    onProgress: (d, t) => progress.push([d, t]),
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const hit = serverFiles[url];
      if (!hit) return new Response("not found", { status: 404 });
      return new Response(hit.body, { status: 200, headers: { "Content-Type": hit.ct } });
    }) as typeof fetch,
  });

  assert.equal(res.version, "v1-deadbeef");
  assert.equal(res.cachedFiles, 3);
  assert.equal(progress.length, 3);

  const auditFull = await auditJupyterShellCache(baseHref, cs);
  assert.equal(auditFull.complete, true);
  assert.equal(auditFull.cachedFiles, 3);
  assert.equal(auditFull.manifestFiles, 3);
  assert.deepEqual(auditFull.missingPaths, []);
  // Stale asset pruned
  assert.equal(
    await (await cs.open(JUPYTER_SHELL_CACHE_NAME)).match(
      "https://neurodesk.github.io/neurodesktop.wasm/jupyter/build/stale-old.js",
    ),
    undefined,
  );

  // Removing 1 asset immediately marks audit incomplete
  await (await cs.open(JUPYTER_SHELL_CACHE_NAME)).delete(
    "https://neurodesk.github.io/neurodesktop.wasm/jupyter/build/bundle.abc.js",
  );
  const auditMissing = await auditJupyterShellCache(baseHref, cs);
  assert.equal(auditMissing.complete, false);
  assert.equal(auditMissing.cachedFiles, 2);
  assert.deepEqual(auditMissing.missingPaths, ["build/bundle.abc.js"]);

  // HTML 200 fallback for non-HTML asset is rejected AND clears manifest commit marker
  await assert.rejects(
    cacheJupyterLiteShell({
      baseHref,
      cacheStorage: cs,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("bundle.abc.js")) {
          return new Response("<!doctype html>SPA fallback", { status: 200, headers: { "Content-Type": "text/html" } });
        }
        const hit = serverFiles[url];
        return new Response(hit.body, { status: 200, headers: { "Content-Type": hit.ct } });
      }) as typeof fetch,
    }),
    /Refusing to cache HTML fallback/i,
  );
  const auditAfterFail = await auditJupyterShellCache(baseHref, cs);
  assert.equal(auditAfterFail.complete, false);
  assert.equal(auditAfterFail.manifestCached, false);

  // Clearing removes bucket cleanly
  assert.equal(await clearJupyterLiteShellCache(cs), true);
  assert.equal(await cs.has(JUPYTER_SHELL_CACHE_NAME), false);

  // inspectOfflineReadiness reaches READY when jupyterIframeUncached=false and PARTIAL when true
  const ws = new Workspace(new LocalMemoryFs());
  const readyReport = await inspectOfflineReadiness({
    workspace: ws,
    opfs: { state: () => "writing", lastError: () => undefined, enabled: () => true, isReadOnly: () => false } as never,
    repository: "neurodesk.ardc.edu.au",
    hasServiceWorkerController: () => true,
    isOnline: () => false,
    listSavedArchives: async () => [],
    getSummary: async () => ({
      opfsSupported: true,
      persistEnabled: true,
      opfsState: "writing",
      opfsFiles: 12,
      opfsBytes: 1000,
      cvmfsObjects: 0,
      cvmfsBytes: 0,
      cvmfsBudgetPreset: "auto",
      archiveRangeEntries: 0,
      mlCacheEntries: 0,
      mlCacheBytes: 0,
      mlCacheUnknownSizeEntries: 0,
      pyodideCacheEntries: 6,
      pyodideCacheBytes: 25_000_000,
      pyodideCacheUnknownSizeEntries: 0,
      assetCacheEntries: 5,
      assetCacheBytes: 100_000,
      containerSource: "cvmfs",
    }),
    inspectCaches: async () => ({
      shellHtmlPaths: ["/jupyter.html"],
      currentShellCached: true,
      requiredShellAssets: 3,
      cachedRequiredShellAssets: 3,
      jupyterIframeUncached: false,
      jupyterShellManifestFiles: 620,
      jupyterShellCachedFiles: 620,
      jupyterShellCacheBytes: 28_000_000,
      pyodideCoreComplete: true,
    }),
  });
  const appCheck = readyReport.checks.find((c) => c.id === "app-shell")!;
  assert.equal(appCheck.status, "ready");
  assert.match(appCheck.detail, /JupyterLite shell verified \(620\/620 files/);
});

// ============================================================================
// Track 2: Zero-VM Multi-Label Atlas Volumetry & 3D Volume/Mask Math
// ============================================================================

test("Wave AF Track 2: multi-label atlas volumetry computes exact mm3/mL/mean/std/median, world-affine resampling, TSV export, and rejects space mismatch", async () => {
  // 4x4x4 volume with 2mm isotropic voxels -> 8 mm^3 per voxel
  const volBytes = makeNifti1Float32(
    [4, 4, 4],
    (x, y, z) => (x < 2 ? 100 + y * 10 : 200 + z * 20),
    { pixDims: [2, 2, 2], sformCode: 4, originMm: [0, 0, 0] },
  );
  // Label 1: x in {0,1}, y in {0,1}, z = 0 (4 voxels: values 100, 100, 110, 110 -> mean 105, std 5, median 105)
  // Label 2: x = 3, y = 0, z in {0,1,2} (3 voxels: values 200, 220, 240 -> mean 220, median 220, min 200, max 240)
  const labelBytes = makeNifti1Float32(
    [4, 4, 4],
    (x, y, z) => {
      if (z === 0 && x <= 1 && y <= 1) return 1;
      if (x === 3 && y === 0 && z <= 2) return 2;
      return 0;
    },
    { pixDims: [2, 2, 2], sformCode: 4, originMm: [0, 0, 0] },
  );
  const lutText = "index\tname\n1\tLeft_Hippocampus\n2\tRight\tAmygdala\n";
  const res = await computeVolumetryFromNiftiBytes(volBytes, labelBytes, { lutText });

  assert.equal(res.gridMatched, true);
  assert.equal(res.labelCount, 2);
  assert.equal(res.totalLabeledVoxels, 7);
  assert.equal(res.voxelVolumeMm3, 8);

  const r1 = res.rows[0];
  assert.equal(r1.labelId, 1);
  assert.equal(r1.name, "Left_Hippocampus");
  assert.equal(r1.voxelCount, 4);
  assert.equal(r1.volumeMm3, 32);
  assert.ok(Math.abs(r1.volumeMl - 0.032) < 1e-9);
  assert.equal(r1.mean, 105);
  assert.ok(Math.abs(r1.std - 5) < 1e-12, `Expected std 5, got ${r1.std}`);
  assert.equal(r1.median, 105);
  assert.equal(r1.min, 100);
  assert.equal(r1.max, 110);

  const r2 = res.rows[1];
  assert.equal(r2.labelId, 2);
  assert.equal(r2.voxelCount, 3);
  assert.equal(r2.mean, 220);
  assert.equal(r2.median, 220);
  assert.equal(r2.min, 200);
  assert.equal(r2.max, 240);

  const tsv = formatVolumetryTsv(res);
  const lines = tsv.trim().split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[0], "label_id\tlabel_name\tvoxel_count\tvolume_mm3\tvolume_ml\tmean\tstd\tmedian\tmin\tmax");
  // Every data row has exactly 10 tab-separated columns (no embedded tab corruption)
  assert.equal(lines[1].split("\t").length, 10);
  assert.equal(lines[2].split("\t").length, 10);

  // World-space resampling: 2x2x2 atlas at 4mm spacing covering same 0..8mm MNI space
  const coarseAtlas = makeNifti1Float32(
    [2, 2, 2],
    (x, y, z) => (x === 0 && y === 0 && z === 0 ? 5 : 0),
    { pixDims: [4, 4, 4], sformCode: 4, originMm: [0, 0, 0] },
  );
  const resampled = await computeVolumetryFromNiftiBytes(volBytes, coarseAtlas);
  assert.equal(resampled.gridMatched, false);
  assert.equal(resampled.usedWorldAffine, true);
  assert.equal(resampled.labelCount, 1);
  assert.equal(resampled.rows[0].labelId, 5);
  assert.ok(resampled.rows[0].voxelCount > 0);

  // Coordinate space mismatch (MNI volume vs Scanner atlas) MUST fail closed
  const scannerAtlas = makeNifti1Float32([4, 4, 4], () => 1, { pixDims: [2, 2, 2], sformCode: 1 });
  await assert.rejects(
    computeVolumetryFromNiftiBytes(volBytes, scannerAtlas),
    /Coordinate space mismatch/i,
  );
});

test("Wave AF Track 2: 3D volume math supports all 8 operations, preserves header geometry, and enforces atomic in-memory /data policy", async () => {
  // 5x5x5 cube: 3x3x3 filled core at [1..3, 1..3, 1..3] (27 voxels)
  const maskA = makeNifti1Float32([5, 5, 5], (x, y, z) => (x >= 1 && x <= 3 && y >= 1 && y <= 3 && z >= 1 && z <= 3 ? 1 : 0), {
    pixDims: [1, 1, 1],
    sformCode: 4,
    originMm: [-10, -20, -30],
  });
  // Overlapping 3x3x3 box shifted by +1 in X: [2..4, 1..3, 1..3]
  const maskB = makeNifti1Float32([5, 5, 5], (x, y, z) => (x >= 2 && x <= 4 && y >= 1 && y <= 3 && z >= 1 && z <= 3 ? 1 : 0), {
    pixDims: [1, 1, 1],
    sformCode: 4,
    originMm: [-10, -20, -30],
  });
  // Intensity volume with varying positive values inside maskA
  const imgA = makeNifti1Float32([5, 5, 5], (x, y, z) => (x >= 1 && x <= 3 && y >= 1 && y <= 3 && z >= 1 && z <= 3 ? 10 * (x + y + z) : 0), {
    pixDims: [1, 1, 1],
    sformCode: 4,
    originMm: [-10, -20, -30],
  });

  // 1. erode (r=1 on 3x3x3 core -> only center voxel (2,2,2) survives!)
  const eroded = await computeVolumeMathNiftiBytes({ op: "erode", primaryBytes: maskA, radius: 1, gzip: false });
  assert.equal(eroded.datatype, "int16");
  assert.equal(eroded.nonzeroVoxels, 1);
  assert.equal(eroded.geometryPreservedFromRawHeader, true);
  const decEroded = decodeNifti1Volume(await gunzipNiftiIfNeeded(eroded.bytes));
  assert.equal(decEroded.affineMm?.[3], -10);
  assert.equal(decEroded.affineMm?.[7], -20);
  assert.equal(decEroded.affineMm?.[11], -30);

  // 2. dilate (r=1 on single voxel (2,2,2) -> 7 voxels: center + 6 face neighbors)
  const dilated = await computeVolumeMathNiftiBytes({ op: "dilate", primaryBytes: eroded.bytes, radius: 1, gzip: false });
  assert.equal(dilated.nonzeroVoxels, 7);

  // 3. intersect (2*3*3 = 18 voxels)
  const inter = await computeVolumeMathNiftiBytes({ op: "intersect", primaryBytes: maskA, secondaryBytes: maskB, gzip: false });
  assert.equal(inter.nonzeroVoxels, 18);

  // 4. union (27 + 27 - 18 = 36 voxels)
  const uni = await computeVolumeMathNiftiBytes({ op: "union", primaryBytes: maskA, secondaryBytes: maskB, gzip: false });
  assert.equal(uni.nonzeroVoxels, 36);

  // 5. subtract (27 - 18 = 9 voxels)
  const sub = await computeVolumeMathNiftiBytes({ op: "subtract", primaryBytes: maskA, secondaryBytes: maskB, gzip: false });
  assert.equal(sub.nonzeroVoxels, 9);

  // 6. apply-mask (FLOAT32 preserving intensities inside maskB -> 18 nonzero voxels)
  const masked = await computeVolumeMathNiftiBytes({ op: "apply-mask", primaryBytes: imgA, secondaryBytes: maskB, gzip: false });
  assert.equal(masked.datatype, "float32");
  assert.equal(masked.nonzeroVoxels, 18);
  assert.equal(masked.max, 90); // (3+3+3)*10

  // 7. zscore (mean ~0, std ~1 over nonzero voxels)
  const zsc = await computeVolumeMathNiftiBytes({ op: "zscore", primaryBytes: imgA, maskNonZero: true, gzip: false });
  assert.equal(zsc.datatype, "float32");
  const decZ = decodeNifti1Volume(zsc.bytes);
  let zSum = 0;
  let zSq = 0;
  let zN = 0;
  for (let i = 0; i < decZ.vol.img.length; i++) {
    if (maskA[352 + i * 4] !== 0 || decZ.vol.img[i] !== 0) {
      // Check over maskA voxels
    }
  }
  const decMaskA = decodeNifti1Volume(maskA);
  for (let i = 0; i < decZ.vol.img.length; i++) {
    if (decMaskA.vol.img[i] !== 0) {
      zSum += decZ.vol.img[i];
      zSq += decZ.vol.img[i] * decZ.vol.img[i];
      zN++;
    } else {
      assert.equal(decZ.vol.img[i], 0);
    }
  }
  assert.ok(Math.abs(zSum / zN) < 1e-5, `Expected zero mean, got ${zSum / zN}`);
  assert.ok(Math.abs(Math.sqrt(zSq / zN) - 1) < 1e-5, `Expected unit std, got ${Math.sqrt(zSq / zN)}`);

  // 8. minmax -> exact [0, 1]
  const mm = await computeVolumeMathNiftiBytes({ op: "minmax", primaryBytes: imgA, gzip: false });
  assert.equal(mm.datatype, "float32");
  assert.ok(Math.abs(mm.min - 0) < 1e-6);
  assert.ok(Math.abs(mm.max - 1) < 1e-6);

  // Dimension mismatch rejected
  const small = makeNifti1Float32([3, 3, 3], () => 1);
  await assert.rejects(
    computeVolumeMathNiftiBytes({ op: "intersect", primaryBytes: maskA, secondaryBytes: small }),
    /dimension mismatch/i,
  );

  // storage-bridge runVolumeMath atomic in-memory /data & mounted-folder refusal
  const ws = new Workspace(new LocalMemoryFs());
  const mountFs = new LocalMemoryFs();
  const mountWs = new Workspace(mountFs);
  await mountWs.mkdir("sub-01");
  await mountWs.write("sub-01/mask.nii", maskA);
  ws.folders.set(
    "local-bids",
    Object.assign(mountFs, { isReadOnly: () => true }),
  );
  const ctx = makeStorageCtx(ws);

  // Auto-redirects mounted input to derivatives/local-bids/sub-01/mask_erode.nii(.gz)
  const autoRes = await runVolumeMath(ctx, { op: "erode", inputPath: "local-bids/sub-01/mask.nii", radius: 1 });
  assert.match(autoRes.outputPath, /^derivatives\/local-bids\/sub-01\/mask_erode\.nii(\.gz)?$/);
  assert.equal(autoRes.nonzeroVoxels, 1);

  // Explicit mounted host destination MUST be refused
  await assert.rejects(
    runVolumeMath(ctx, { op: "erode", inputPath: "local-bids/sub-01/mask.nii", outputPath: "local-bids/sub-01/out.nii" }),
    /Refusing to write volume math output into mounted host folder/i,
  );

  // Mid-read unmount STILL redirects to derivatives/local-bids/sub-01/
  const origRead = ws.read.bind(ws);
  ws.read = async (p: string) => {
    const data = await origRead(p);
    ws.folders.delete("local-bids");
    return data;
  };
  const unmountRes = await runVolumeMath(ctx, { op: "dilate", inputPath: "local-bids/sub-01/mask.nii", radius: 1 });
  assert.match(unmountRes.outputPath, /^derivatives\/local-bids\/sub-01\/mask_dilate\.nii(\.gz)?$/);
  assert.equal(ws.memory.stat("/local-bids"), undefined, "Must never create memory dir colliding with detached mount");

  // runAtlasVolumetry auto-discovers sibling *_dseg.tsv
  ws.read = origRead;
  await ws.mkdir("anat");
  await ws.write("anat/T1w.nii", imgA);
  await ws.write("anat/atlas_dseg.nii", maskA);
  await ws.write("anat/atlas_dseg.tsv", new TextEncoder().encode("index\tname\n1\tCore_ROI\n"));
  const volu = await runAtlasVolumetry(ctx, { volumePath: "anat/T1w.nii", labelPath: "anat/atlas_dseg.nii" });
  assert.equal(volu.lutPath, "anat/atlas_dseg.tsv");
  assert.equal(volu.result.rows[0].name, "Core_ROI");
  assert.equal(volu.result.rows[0].voxelCount, 27);
});

test("Wave AF Track 5: saveBrainMaskArtifact uses commitMemoryFile when available and captures mount redirect before async gzip", async () => {
  const committed: Array<{ path: string; bytes: number }> = [];
  let wroteLegacy = false;
  let mountedNow = true;
  const vol = decodeNifti1Volume(
    makeNifti1Float32([6, 6, 6], (x, y, z) => (x >= 1 && x <= 4 && y >= 1 && y <= 4 && z >= 1 && z <= 4 ? 200 : 10)),
  ).vol;

  const saved = await saveBrainMaskArtifact({
    vol: { ...vol, id: "v1", name: "T1w.nii.gz" },
    srcWsPath: "bids/sub-01/T1w.nii.gz",
    io: {
      readFile: async () => new Uint8Array(),
      outputPathFor: (wanted) => {
        if (mountedNow && wanted.startsWith("bids/")) {
          // Simulate unmount happening right after the first synchronous check
          mountedNow = false;
          return { path: `derivatives/${wanted}`, redirected: true, mountName: "bids" };
        }
        return { path: wanted, redirected: false };
      },
      uniquePath: async (dir, name) => (dir ? `${dir}/${name}` : name),
      writeFile: async () => {
        wroteLegacy = true;
      },
      commitMemoryFile: async (path, bytes) => {
        committed.push({ path, bytes: bytes.byteLength });
      },
    },
  });

  assert.equal(wroteLegacy, false);
  assert.equal(committed.length, 1);
  assert.match(saved.maskPath, /^derivatives\/bids\/sub-01\/T1w_brainmask\.nii(\.gz)?$/);
});

// ============================================================================
// Track 3: Workshop Link Builder (GitHub blob->raw, Allowlist, Subpaths)
// ============================================================================

test("Wave AF Track 3: buildWorkshopShareLink rewrites GitHub blob URLs, flags trusted vs external hosts, and preserves subpath deployment prefixes", () => {
  const gh = buildWorkshopShareLink(
    "https://github.com/neurodesk/workshops/blob/main/fmri/day1.neurodesk-session.zip",
    {
      targetView: "jupyter",
      baseOriginHref: "https://neurodesk.github.io/neurodesktop.wasm/jupyter/lab/index.html?path=tut.ipynb",
    },
  );
  assert.equal(gh.rewrittenFromGitHubBlob, true);
  assert.equal(gh.bundle.href, "https://raw.githubusercontent.com/neurodesk/workshops/main/fmri/day1.neurodesk-session.zip");
  assert.equal(gh.bundle.trustedHost, false);
  const parsedGh = new URL(gh.shareUrl);
  assert.equal(parsedGh.pathname, "/neurodesktop.wasm/jupyter.html");
  assert.equal(parsedGh.searchParams.get("bundle"), gh.bundle.href);

  const zenodo = buildWorkshopShareLink(
    "https://zenodo.org/records/123456/files/workshop.neurodesk-session.zip",
    {
      targetView: "containers",
      baseOriginHref: "https://neurodesk.github.io/neurodesktop.wasm/containers.html",
      container: "fsl",
    },
  );
  assert.equal(zenodo.rewrittenFromGitHubBlob, false);
  assert.equal(zenodo.bundle.trustedHost, true);
  const parsedZen = new URL(zenodo.shareUrl);
  assert.equal(parsedZen.pathname, "/neurodesktop.wasm/containers.html");
  assert.equal(parsedZen.searchParams.get("bundle"), zenodo.bundle.href);
  assert.equal(parsedZen.searchParams.get("container"), "fsl");

  const desktop = buildWorkshopShareLink(
    "https://osf.io/abcd1/download",
    {
      targetView: "desktop",
      baseOriginHref: "https://neurodesk.github.io/neurodesktop.wasm/vscode.html",
      container: "fsl",
    },
  );
  assert.equal(new URL(desktop.shareUrl).pathname, "/neurodesktop.wasm/index.html");
  assert.equal(new URL(desktop.shareUrl).searchParams.get("container"), null);

  assert.throws(
    () => buildWorkshopShareLink("http://example.com/a.zip", { targetView: "jupyter", baseOriginHref: "https://neurodesk.org/jupyter.html" }),
    /HTTPS/i,
  );
  assert.throws(
    () => buildWorkshopShareLink("https://user:pass@zenodo.org/a.zip", { targetView: "jupyter", baseOriginHref: "https://neurodesk.org/jupyter.html" }),
    /credentials/i,
  );
});

// ============================================================================
// Track 4: Zero-Egress AI Tools (fMRI QC, DWI Inspect, EEG Bandpower, Volumetry, Volume Math)
// ============================================================================

test("Wave AF Track 4: EEG Welch bandpower recovers exact 10 Hz Alpha peak and >95% relative Alpha power", () => {
  const fs = 256;
  const n = fs * 4;
  const amp = 20; // uV -> theoretical variance = A^2 / 2 = 200 uV^2
  const signal = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    signal[i] = amp * Math.sin((2 * Math.PI * 10 * i) / fs);
  }
  const psd = computeWelchPsd([signal], fs);
  assert.equal(psd.insufficientData, false);
  const bp = computeEegBandPowerFromPsd(psd);
  assert.equal(bp.peakAlphaHz, 10);
  assert.ok(bp.bands.alpha.relativePct > 95, `Expected >95% alpha, got ${bp.bands.alpha.relativePct}`);
  assert.ok(Math.abs(bp.bands.alpha.powerUv2 - 200) < 12, `Expected ~200 uV^2, got ${bp.bands.alpha.powerUv2}`);
});

test("Wave AF Track 4: all 5 new zero-egress AI tools execute end-to-end with strict parity", async () => {
  assert.equal(NEURODESK_AI_TOOL_SPECS.length, 20);
  for (const name of [
    "neurodesk_atlas_volumetry",
    "neurodesk_volume_math",
    "neurodesk_fmri_qc",
    "neurodesk_dwi_inspect",
    "neurodesk_eeg_bandpower",
  ]) {
    assert.equal(ZERO_EGRESS_LOCAL_TOOL_NAMES.has(name), true, `${name} missing from ZERO_EGRESS_LOCAL_TOOL_NAMES`);
  }

  // Build synthetic files in an in-memory workspace
  const ws = new Workspace(new LocalMemoryFs());
  // 4D BOLD with 10 frames and a huge spike on frame 5
  const bold4d = makeNifti1Float32([4, 4, 4, 10], (x, y, z, t) => {
    const inside = x >= 1 && x <= 2 && y >= 1 && y <= 2 && z >= 1 && z <= 2;
    if (!inside) return 0;
    const base = 1000 + ((t % 2) === 0 ? 5 : -5);
    return t === 5 ? base + 300 : base;
  });
  await ws.write("bold.nii", bold4d);

  // 4D DWI (4 frames) + .bval + .bvec (one non-unit vector on vol 3)
  const dwi4d = makeNifti1Float32([2, 2, 2, 4], () => 50);
  await ws.write("dwi.nii", dwi4d);
  await ws.write("dwi.bval", new TextEncoder().encode("0 1000 1000 2000\n"));
  await ws.write("dwi.bvec", new TextEncoder().encode("0 1 0 2\n0 0 1 0\n0 0 0 0\n"));

  // Synthetic 10 Hz EDF recording
  const edf = makeSyntheticEdfSine("Oz", 10, 20, 256, 4);
  await ws.write("rest.edf", edf);

  // Synthetic 3D volume + mask for volumetry & volume math
  const t1 = makeNifti1Float32([4, 4, 4], (x, y, z) => (x <= 1 && y <= 1 && z <= 1 ? 100 : 0));
  const lbl = makeNifti1Float32([4, 4, 4], (x, y, z) => (x <= 1 && y <= 1 && z <= 1 ? 1 : 0));
  await ws.write("t1.nii", t1);
  await ws.write("lbl.nii", lbl);

  const storageCtx = makeStorageCtx(ws);
  const bridge = {
    stat: async (p: string) => {
      const st = ws.memory.stat(`/${p}`);
      if (!st) throw new Error(`Not found: ${p}`);
      return { dir: st.type === "dir", size: st.size, mtimeMs: st.mtimeMs };
    },
    read: async (p: string) => {
      const data = await ws.read(p);
      if (!data) throw new Error(`Not found: ${p}`);
      return data;
    },
    readRange: async (p: string, off: number, len: number) => {
      const data = await ws.read(p);
      if (!data) throw new Error(`Not found: ${p}`);
      return data.subarray(off, Math.min(data.byteLength, off + len));
    },
    runAtlasVolumetry: (opts: Parameters<typeof runAtlasVolumetry>[1]) => runAtlasVolumetry(storageCtx, opts),
    runVolumeMath: (opts: Parameters<typeof runVolumeMath>[1]) => runVolumeMath(storageCtx, opts),
  } as unknown as NeurodeskBridge;

  const tools = new Map(
    createNeurodeskAiTools({
      getBridge: () => bridge,
      executeCommand: async () => ({}),
    }).map((t) => [t.name, t.tool]),
  );

  // 1. neurodesk_fmri_qc
  const fmriRes = (await tools.get("neurodesk_fmri_qc")!.execute({ path: "bold.nii" })) as Record<string, unknown>;
  assert.equal(fmriRes.success, true);
  assert.equal(fmriRes.frames, 10);
  assert.equal(fmriRes.foregroundVoxels, 8);
  assert.ok((fmriRes.spikeFrames as number[]).includes(5), `Expected spike on frame 5, got ${JSON.stringify(fmriRes.spikeFrames)}`);

  // 2. neurodesk_dwi_inspect
  const dwiRes = (await tools.get("neurodesk_dwi_inspect")!.execute({ path: "dwi.nii" })) as Record<string, unknown>;
  assert.equal(dwiRes.success, true);
  assert.equal(dwiRes.ok, true);
  assert.equal(dwiRes.b0Count, 1);
  assert.equal(dwiRes.dwCount, 3);
  assert.equal(dwiRes.niftiFrames, 4);
  assert.deepEqual(dwiRes.nonUnitVectorVolumes, [3]);

  // 3. neurodesk_eeg_bandpower
  const eegRes = (await tools.get("neurodesk_eeg_bandpower")!.execute({ path: "rest.edf", durationSec: 4 })) as Record<string, unknown>;
  assert.equal(eegRes.success, true);
  assert.equal(eegRes.analyzedChannels, 1);
  const ch0 = (eegRes.channels as Array<Record<string, unknown>>)[0];
  assert.equal(ch0.label, "Oz");
  assert.equal(ch0.peakAlphaHz, 10);
  const bands = ch0.bands as Record<string, { relativePct: number }>;
  assert.ok(bands.alpha.relativePct > 95);

  // 4. neurodesk_atlas_volumetry
  const voluRes = (await tools.get("neurodesk_atlas_volumetry")!.execute({ volumePath: "t1.nii", labelPath: "lbl.nii" })) as Record<string, unknown>;
  assert.equal(voluRes.success, true);
  assert.equal(voluRes.labelCount, 1);
  assert.equal((voluRes.rows as Array<{ voxelCount: number }>)[0].voxelCount, 8);

  // 5. neurodesk_volume_math
  assert.equal(tools.get("neurodesk_volume_math")!.needsApproval, true);
  const mathRes = (await tools.get("neurodesk_volume_math")!.execute({
    op: "dilate",
    inputPath: "lbl.nii",
    radius: 1,
    openInNiivue: false,
  })) as Record<string, unknown>;
  assert.equal(mathRes.success, true);
  assert.ok((mathRes.nonzeroVoxels as number) > 8);
});

// ============================================================================
// Track 5: Live-VM CI Resilience (smoke-x11-browser.py CVMFS 5xx failover filter)
// ============================================================================

test("Wave AF Track 5: smoke-x11-browser.py ignores transient external CVMFS Stratum-1 5xx failover errors while failing on app/4xx/JS errors", () => {
  const scriptPath = resolve(process.cwd(), "scripts", "smoke-x11-browser.py");
  const pyCode = `
import importlib.util, json, sys, types
pw = types.ModuleType("playwright")
pw.__path__ = []
pw_async = types.ModuleType("playwright.async_api")
pw_async.Page = object
pw_async.TimeoutError = TimeoutError
pw_async.async_playwright = lambda: None
pw_sync = types.ModuleType("playwright.sync_api")
for name in ("Browser", "BrowserContext", "Frame", "Page", "Playwright", "sync_playwright"):
    setattr(pw_sync, name, object)
sys.modules["playwright"] = pw
sys.modules["playwright.async_api"] = pw_async
sys.modules["playwright.sync_api"] = pw_sync
spec = importlib.util.spec_from_file_location("smoke_x11", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
fn = mod.is_benign_console_error
cases = {
    "cvmfs_521_openhtc": fn("Failed to load resource: the server responded with a status of 521 ()", "https://s1bnl-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/.cvmfspublished"),
    "cvmfs_503_cern": fn("Failed to load resource: the server responded with a status of 503 ()", "https://cvmfs-stratum-one.cern.ch/cvmfs/neurodesk.ardc.edu.au/data/ab/cd"),
    "desktop_img_404": fn("Failed to load resource: the server responded with a status of 404 (Not Found)", "http://127.0.0.1:4173/images/desktop-boot.json"),
    "local_500": fn("Failed to load resource: the server responded with a status of 500 ()", "http://127.0.0.1:4173/containers.html"),
    "local_404": fn("Failed to load resource: the server responded with a status of 404 ()", "http://127.0.0.1:4173/assets/missing.js"),
    "cvmfs_404": fn("Failed to load resource: the server responded with a status of 404 ()", "https://s1bnl-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/missing"),
    "random_ext_500": fn("Failed to load resource: the server responded with a status of 500 ()", "https://example.com/api/foo"),
    "js_typeerror": fn("TypeError: Cannot read properties of null", "https://s1bnl-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/foo"),
}
print(json.dumps(cases))
`;
  const raw = execFileSync("python3", ["-c", pyCode, scriptPath], { encoding: "utf8", timeout: 10_000 });
  const cases = JSON.parse(raw) as Record<string, boolean>;
  assert.equal(cases.cvmfs_521_openhtc, true);
  assert.equal(cases.cvmfs_503_cern, true);
  assert.equal(cases.desktop_img_404, true);
  assert.equal(cases.local_500, false);
  assert.equal(cases.local_404, false);
  assert.equal(cases.cvmfs_404, false);
  assert.equal(cases.random_ext_500, false);
  assert.equal(cases.js_typeerror, false);
});
