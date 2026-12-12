import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { computeAffineVoxelVolumeMm3, decodeNifti1Volume, gunzipNiftiIfNeeded } from "../../src/niivue/nifti1-io.ts";
import { computeVolumeMathNiftiBytes } from "../../src/niivue/volume-math.ts";
import { computeVolumetryFromNiftiBytes, formatVolumetryTsv } from "../../src/niivue/volumetry.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { memoryOutputPathFor } from "../../src/storage/mount-paths.ts";
import {
  auditJupyterShellCache,
  cacheJupyterLiteShell,
  clearJupyterLiteShellCache,
  inspectOfflineReadiness,
  JUPYTER_SHELL_ACTIVE_CACHE_NAME,
  JUPYTER_SHELL_CACHE_NAME,
  parseJupyterPrecacheManifest,
  resolveActiveJupyterShellCacheName,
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

function makeSyntheticEdfSine(
  channelLabel: string,
  freqHz: number,
  ampPhys: number,
  fs = 256,
  durationSec = 4,
  opts: { unit?: string; physMax?: number } = {},
): Uint8Array {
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

  const unit = opts.unit ?? "uV";
  const physMax = opts.physMax ?? 1000;
  // Per-signal header (1 channel)
  putAscii(256, 16, channelLabel);
  putAscii(272, 80, "AgAgCl");
  putAscii(352, 8, unit);
  putAscii(360, 8, String(-physMax));
  putAscii(368, 8, String(physMax));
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
      const val = ampPhys * Math.sin(2 * Math.PI * freqHz * t);
      const dig = Math.max(-32768, Math.min(32767, Math.round((val / physMax) * 32767)));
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

function makeSignedManifest(
  version: string,
  entries: Array<{ path: string; body: string; ct: string }>,
) {
  const files = entries.map((e) => {
    const raw = Buffer.from(e.body, "utf8");
    return {
      path: e.path,
      bytes: raw.byteLength,
      sha256: createHash("sha256").update(raw).digest("hex"),
    };
  });
  const totalBytes = files.reduce((s, f) => s + f.bytes, 0);
  return {
    manifest: { schemaVersion: 1 as const, version, totalBytes, files },
    serverMap: new Map(entries.map((e) => [e.path, { body: e.body, ct: e.ct }])),
  };
}

const BASE_BOOT_FILES = [
  { path: "index.html", body: "<!doctype html><html><body>Root</body></html>", ct: "text/html; charset=utf-8" },
  { path: "lab/index.html", body: "<!doctype html><html><body>Lab</body></html>", ct: "text/html; charset=utf-8" },
  { path: "jupyter-lite.json", body: '{"jupyter-config-data":{}}', ct: "application/json" },
  { path: "overrides.json", body: "{}", ct: "application/json" },
  { path: "config-utils.js", body: "export const cfg = 1;", ct: "application/javascript" },
  { path: "bootstrap.js", body: "console.log('boot');", ct: "application/javascript" },
  { path: "build/bundle.abc.js", body: "console.log('ok');", ct: "application/javascript" },
];

test("Wave AF Track 1: parseJupyterPrecacheManifest enforces required boot set and rejects unsafe paths", () => {
  const { manifest } = makeSignedManifest("abc123456789", BASE_BOOT_FILES);
  const valid = parseJupyterPrecacheManifest(manifest);
  assert.equal(valid.files.length, BASE_BOOT_FILES.length);
  assert.equal(valid.version, "abc123456789");

  assert.throws(() => parseJupyterPrecacheManifest({ schemaVersion: 2, version: "v", files: manifest.files }));
  // Missing index.html MUST be rejected (prevents offline config-utils.js fetch failure)
  assert.throws(
    () =>
      parseJupyterPrecacheManifest({
        ...manifest,
        files: manifest.files.filter((f) => f.path !== "index.html"),
      }),
    /missing required boot file\(s\): index\.html/i,
  );
  assert.throws(
    () =>
      parseJupyterPrecacheManifest({
        ...manifest,
        files: [...manifest.files, { path: "../secret.js", bytes: 1 }],
      }),
    /Unsafe/i,
  );
  assert.throws(
    () =>
      parseJupyterPrecacheManifest({
        ...manifest,
        files: [...manifest.files, { path: "https://evil.example/a.js", bytes: 1 }],
      }),
    /Unsafe/i,
  );
});

test("Wave AF Track 1: atomic generation precache verifies SHA-256 + bytes, preserves prior generation on failure, aborts sibling workers, and detects stale deploys", async () => {
  const cs = new MemoryCacheStorage() as unknown as CacheStorage;
  const baseHref = "https://neurodesk.github.io/neurodesktop.wasm/jupyter.html";
  const jupyterBase = "https://neurodesk.github.io/neurodesktop.wasm/jupyter/";
  const v1 = makeSignedManifest("v1-deadbeef", BASE_BOOT_FILES);

  // Seed legacy v1 bucket to confirm post-publish cleanup retires it
  const legacyCache = await cs.open(JUPYTER_SHELL_CACHE_NAME);
  await legacyCache.put(`${jupyterBase}build/stale-old.js`, new Response("old", { status: 200 }));

  const seenCacheModes: Array<string | undefined> = [];
  const makeFetch = (
    signed: ReturnType<typeof makeSignedManifest>,
    override?: (path: string, init?: RequestInit) => Promise<Response> | Response | undefined,
  ): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${jupyterBase}precache-manifest.json`) {
        return new Response(JSON.stringify(signed.manifest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      seenCacheModes.push(init?.cache);
      const rel = url.startsWith(jupyterBase) ? url.slice(jupyterBase.length) : url;
      if (override) {
        const custom = await override(rel, init);
        if (custom) return custom;
      }
      const hit = signed.serverMap.get(rel);
      if (!hit) return new Response("not found", { status: 404 });
      return new Response(hit.body, { status: 200, headers: { "Content-Type": hit.ct } });
    }) as typeof fetch;

  const progress: Array<[number, number]> = [];
  const res1 = await cacheJupyterLiteShell({
    baseHref,
    cacheStorage: cs,
    onProgress: (d, t) => progress.push([d, t]),
    fetchImpl: makeFetch(v1),
  });

  assert.equal(res1.version, "v1-deadbeef");
  assert.equal(res1.cachedFiles, BASE_BOOT_FILES.length);
  assert.equal(progress.length, BASE_BOOT_FILES.length);
  assert.ok(seenCacheModes.every((m) => m === "no-cache"), `Expected cache:"no-cache" on all asset fetches, got ${JSON.stringify(seenCacheModes)}`);
  assert.equal(await cs.has(JUPYTER_SHELL_CACHE_NAME), false, "Legacy bucket retired after atomic generation publish");
  assert.equal(await cs.has(JUPYTER_SHELL_ACTIVE_CACHE_NAME), true);

  const auditV1 = await auditJupyterShellCache(baseHref, cs);
  assert.equal(auditV1.complete, true);
  assert.equal(auditV1.version, "v1-deadbeef");
  assert.equal(auditV1.cachedFiles, BASE_BOOT_FILES.length);
  assert.deepEqual(auditV1.missingPaths, []);

  // Stale deploy detection: deployedVersion mismatch marks cache stale (not complete)
  const auditStale = await auditJupyterShellCache(baseHref, cs, { deployedVersion: "v2-feedface" });
  assert.equal(auditStale.stale, true);
  assert.equal(auditStale.complete, false);

  // Round 1 Sol P1 #1 + P2 #1: A failed v2 refresh (corrupt SHA-256 or HTML fallback)
  // MUST leave the working v1 generation 100% intact and delete its failed staging bucket!
  const v2 = makeSignedManifest("v2-feedface", [
    ...BASE_BOOT_FILES.slice(0, -1),
    { path: "build/bundle.def.js", body: "console.log('v2-good');", ct: "application/javascript" },
  ]);
  await assert.rejects(
    cacheJupyterLiteShell({
      baseHref,
      cacheStorage: cs,
      fetchImpl: makeFetch(v2, (rel) => {
        if (rel === "build/bundle.def.js") {
          // Same byte length as "console.log('v2-good');" (23 bytes) but different bytes -> SHA-256 mismatch!
          return new Response("console.log('v2-EVIL');", {
            status: 200,
            headers: { "Content-Type": "application/javascript" },
          });
        }
        return undefined;
      }),
    }),
    /SHA-256 mismatch/i,
  );
  // Previous v1 generation is STILL active and 100% verified!
  const auditStillV1 = await auditJupyterShellCache(baseHref, cs);
  assert.equal(auditStillV1.complete, true);
  assert.equal(auditStillV1.version, "v1-deadbeef");
  const allBucketNames = await cs.keys();
  assert.equal(
    allBucketNames.filter((n) => n.startsWith("neurodesk-jupyter-shell-gen-")).length,
    1,
    "Failed staging generation bucket must be deleted",
  );

  // Round 1 Opus P2 #4: First worker failure aborts sibling fetches immediately
  const manyFiles = [
    ...BASE_BOOT_FILES,
    ...Array.from({ length: 20 }, (_, i) => ({
      path: `build/chunk-${i}.js`,
      body: `export const x${i} = ${i};`,
      ct: "application/javascript",
    })),
  ];
  const v3 = makeSignedManifest("v3-abort", manyFiles);
  let abortedSignals = 0;
  let startedFetches = 0;
  await assert.rejects(
    cacheJupyterLiteShell({
      baseHref,
      cacheStorage: cs,
      concurrency: 4,
      fetchImpl: makeFetch(v3, (rel, init) => {
        startedFetches++;
        if (rel === "index.html") {
          return new Response("bad", { status: 500 });
        }
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            abortedSignals++;
            reject(new DOMException("Aborted", "AbortError"));
          });
          setTimeout(() => {
            const hit = v3.serverMap.get(rel)!;
            resolve(new Response(hit.body, { status: 200, headers: { "Content-Type": hit.ct } }));
          }, 50);
        });
      }),
    }),
    /HTTP 500/i,
  );
  assert.ok(abortedSignals >= 1, `Expected sibling worker fetches to be aborted on first failure, got ${abortedSignals}`);
  assert.ok(startedFetches < manyFiles.length, `Expected fail-fast stop before fetching all ${manyFiles.length} files, started ${startedFetches}`);

  // Clearing removes active pointer AND generation bucket cleanly
  assert.equal(await clearJupyterLiteShellCache(cs), true);
  assert.equal(await cs.has(JUPYTER_SHELL_ACTIVE_CACHE_NAME), false);
  assert.equal((await cs.keys()).length, 0);

  // inspectOfflineReadiness reaches READY when jupyterIframeUncached=false and PARTIAL when stale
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
pw_async.Frame = object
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
    "cvmfs_503_brisbane": fn("Failed to load resource: the server responded with a status of 503 ()", "https://s1brisbane-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/data/ab/cd"),
    "desktop_img_404": fn("Failed to load resource: the server responded with a status of 404 (Not Found)", "http://127.0.0.1:4173/images/desktop-boot.json"),
    "local_500": fn("Failed to load resource: the server responded with a status of 500 ()", "http://127.0.0.1:4173/containers.html"),
    "local_404": fn("Failed to load resource: the server responded with a status of 404 ()", "http://127.0.0.1:4173/assets/missing.js"),
    "cvmfs_404": fn("Failed to load resource: the server responded with a status of 404 ()", "https://s1bnl-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/missing"),
    "ardc_app_503": fn("Failed to load resource: the server responded with a status of 503 ()", "https://neurodesk.ardc.edu.au/assets/app.js"),
    "other_host_cvmfs_503": fn("Failed to load resource: the server responded with a status of 503 ()", "https://evil.example/cvmfs/neurodesk.ardc.edu.au/foo"),
    "mirror_wrong_path_503": fn("Failed to load resource: the server responded with a status of 503 ()", "https://s1bnl-cvmfs.openhtc.io/other-repo/foo"),
    "random_ext_500": fn("Failed to load resource: the server responded with a status of 500 ()", "https://example.com/api/foo"),
    "js_typeerror": fn("TypeError: Cannot read properties of null", "https://s1bnl-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/foo"),
}
print(json.dumps(cases))
`;
  const raw = execFileSync("python3", ["-c", pyCode, scriptPath], { encoding: "utf8", timeout: 10_000 });
  const cases = JSON.parse(raw) as Record<string, boolean>;
  assert.equal(cases.cvmfs_521_openhtc, true);
  assert.equal(cases.cvmfs_503_brisbane, true);
  assert.equal(cases.desktop_img_404, true);
  assert.equal(cases.local_500, false);
  assert.equal(cases.local_404, false);
  assert.equal(cases.cvmfs_404, false);
  assert.equal(cases.ardc_app_503, false);
  assert.equal(cases.other_host_cvmfs_503, false);
  assert.equal(cases.mirror_wrong_path_503, false);
  assert.equal(cases.random_ext_500, false);
  assert.equal(cases.js_typeerror, false);

  // Verify smoke-jupyter-kernel.py enforces the exact same strict CVMFS Stratum-1 5xx mirror filter
  const kernelSmokePath = resolve(process.cwd(), "scripts", "smoke-jupyter-kernel.py");
  const rawK = execFileSync("python3", ["-c", pyCode, kernelSmokePath], { encoding: "utf8", timeout: 10_000 });
  const casesK = JSON.parse(rawK) as Record<string, boolean>;
  assert.equal(casesK.cvmfs_521_openhtc, true);
  assert.equal(casesK.cvmfs_503_brisbane, true);
  assert.equal(casesK.desktop_img_404, false);
  assert.equal(casesK.local_500, false);
  assert.equal(casesK.local_404, false);
  assert.equal(casesK.cvmfs_404, false);
  assert.equal(casesK.ardc_app_503, false);
  assert.equal(casesK.other_host_cvmfs_503, false);
  assert.equal(casesK.mirror_wrong_path_503, false);
  assert.equal(casesK.random_ext_500, false);
  assert.equal(casesK.js_typeerror, false);

  // Verify scripts/e2e/harness.py enforces the exact same strict CVMFS Stratum-1 5xx mirror filter
  const pyHarnessCode = `
import json, sys, types
pw = types.ModuleType("playwright")
pw.__path__ = []
pw_sync = types.ModuleType("playwright.sync_api")
for name in ("Browser", "BrowserContext", "Frame", "Page", "Playwright", "sync_playwright"):
    setattr(pw_sync, name, object)
sys.modules["playwright"] = pw
sys.modules["playwright.sync_api"] = pw_sync
sys.path.insert(0, sys.argv[1])
from scripts.e2e.harness import is_benign_cvmfs_mirror_5xx as fn
cases = {
    "cvmfs_521_openhtc": fn("Failed to load resource: the server responded with a status of 521 ()", "https://s1bnl-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/.cvmfspublished"),
    "cvmfs_503_brisbane": fn("Failed to load resource: the server responded with a status of 503 ()", "https://s1brisbane-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/data/ab/cd"),
    "desktop_img_404": fn("Failed to load resource: the server responded with a status of 404 (Not Found)", "http://127.0.0.1:4173/images/desktop-boot.json"),
    "local_500": fn("Failed to load resource: the server responded with a status of 500 ()", "http://127.0.0.1:4173/containers.html"),
    "local_404": fn("Failed to load resource: the server responded with a status of 404 ()", "http://127.0.0.1:4173/assets/missing.js"),
    "cvmfs_404": fn("Failed to load resource: the server responded with a status of 404 ()", "https://s1bnl-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/missing"),
    "ardc_app_503": fn("Failed to load resource: the server responded with a status of 503 ()", "https://neurodesk.ardc.edu.au/assets/app.js"),
    "other_host_cvmfs_503": fn("Failed to load resource: the server responded with a status of 503 ()", "https://evil.example/cvmfs/neurodesk.ardc.edu.au/foo"),
    "mirror_wrong_path_503": fn("Failed to load resource: the server responded with a status of 503 ()", "https://s1bnl-cvmfs.openhtc.io/other-repo/foo"),
    "random_ext_500": fn("Failed to load resource: the server responded with a status of 500 ()", "https://example.com/api/foo"),
    "js_typeerror": fn("TypeError: Cannot read properties of null", "https://s1bnl-cvmfs.openhtc.io/cvmfs/neurodesk.ardc.edu.au/foo"),
}
print(json.dumps(cases))
`;
  const rawH = execFileSync("python3", ["-c", pyHarnessCode, process.cwd()], { encoding: "utf8", timeout: 10_000 });
  const casesH = JSON.parse(rawH) as Record<string, boolean>;
  assert.equal(casesH.cvmfs_521_openhtc, true);
  assert.equal(casesH.cvmfs_503_brisbane, true);
  assert.equal(casesH.desktop_img_404, false);
  assert.equal(casesH.local_500, false);
  assert.equal(casesH.local_404, false);
  assert.equal(casesH.cvmfs_404, false);
  assert.equal(casesH.ardc_app_503, false);
  assert.equal(casesH.other_host_cvmfs_503, false);
  assert.equal(casesH.mirror_wrong_path_503, false);
  assert.equal(casesH.random_ext_500, false);
  assert.equal(casesH.js_typeerror, false);
});

// ============================================================================
// Round 2 Hardening Regressions (NIfTI-1 Geometry, Writable Mounts, Abort, DWI/EEG)
// ============================================================================

test("Wave AF Round 2: scaled sform |det| voxel volume, unified affine+xformCode selection, out-of-range frame rejection, and dual-volume space guards", async () => {
  // 1. Scaled sform (2, 3, 4) with pixdim=[1, 1, 1] -> physical voxel volume MUST be 24 mm^3, not 1 mm^3!
  const scaledVol = makeNifti1Float32([3, 3, 3], () => 10, { pixDims: [1, 1, 1], sformCode: 4 });
  const dvScaled = new DataView(scaledVol.buffer);
  dvScaled.setFloat32(280, 2, true);
  dvScaled.setFloat32(300, 3, true);
  dvScaled.setFloat32(320, 4, true);
  const decScaled = decodeNifti1Volume(scaledVol);
  assert.ok(Math.abs(decScaled.voxelVolumeMm3 - 24) < 1e-6, `Expected 24 mm^3 from |det(sform)|, got ${decScaled.voxelVolumeMm3}`);

  const scaledLbl = new Uint8Array(scaledVol);
  const dvLbl = new DataView(scaledLbl.buffer);
  for (let i = 0; i < 27; i++) dvLbl.setFloat32(352 + i * 4, i === 0 ? 1 : 0, true);
  const voluScaled = await computeVolumetryFromNiftiBytes(scaledVol, scaledLbl);
  assert.ok(Math.abs(voluScaled.voxelVolumeMm3 - 24) < 1e-6);
  assert.ok(Math.abs(voluScaled.rows[0].volumeMm3 - 24) < 1e-6);

  // 2. Invalid higher-coded qform (qform_code=4, zero pixdim) + valid MNI sform (sform_code=3) -> unified (sform, xformCode=3)
  const fallbackVol = makeNifti1Float32([2, 2, 2], () => 5, { pixDims: [1, 1, 1], sformCode: 3 });
  const dvFb = new DataView(fallbackVol.buffer);
  dvFb.setInt16(252, 4, true); // higher qform_code=4
  dvFb.setFloat32(80, 0, true); // invalid pixdim[1]=0 invalidates qform
  const decFb = decodeNifti1Volume(fallbackVol);
  assert.equal(decFb.xformCode, 3, "Must select valid sformCode=3 paired with sform when higher-coded qform is invalid");
  assert.ok(decFb.affineMm);

  // 3. Out-of-range 4D frame throws explicitly instead of silently clamping
  const vol4d = makeNifti1Float32([2, 2, 2, 3], () => 1);
  assert.throws(() => decodeNifti1Volume(vol4d, { frame: 3 }), /out of range/i);
  assert.throws(() => decodeNifti1Volume(vol4d, { frame: -1 }), /out of range/i);

  // 4. Dual-volume math rejects coded + uncoded combination AND uncoded pixdim mismatch
  const codedMask = makeNifti1Float32([3, 3, 3], () => 1, { pixDims: [2, 2, 2], sformCode: 4, originMm: [10, 0, 0] });
  const uncodedMask = makeNifti1Float32([3, 3, 3], () => 1, { pixDims: [2, 2, 2], sformCode: 0 });
  const uncodedDifferentSpacing = makeNifti1Float32([3, 3, 3], () => 1, { pixDims: [3, 3, 3], sformCode: 0 });
  await assert.rejects(
    computeVolumeMathNiftiBytes({ op: "intersect", primaryBytes: codedMask, secondaryBytes: uncodedMask }),
    /Coordinate space mismatch/i,
  );
  await assert.rejects(
    computeVolumeMathNiftiBytes({ op: "intersect", primaryBytes: uncodedMask, secondaryBytes: uncodedDifferentSpacing }),
    /Voxel spacing mismatch/i,
  );
});

test("Wave AF Round 2: writable-mounted inputs redirect cleanly to memory derivatives, volume math respects AbortSignal, DWI rejects corrupt NIfTI, and EEG normalizes V/mV + rejects edge/zero peak alpha", async () => {
  // 1. Writable mount redirection via memoryOutputPathFor + saveBrainMaskArtifact
  const ws = new Workspace(new LocalMemoryFs());
  const rwFs = new LocalMemoryFs();
  ws.folders.set("rw-bids", Object.assign(rwFs, { isReadOnly: () => false }));
  const mappedRw = memoryOutputPathFor(ws, "rw-bids/sub-01/T1w.nii.gz");
  assert.equal(mappedRw.redirected, true);
  assert.equal(mappedRw.path, "derivatives/rw-bids/sub-01/T1w.nii.gz");

  const committed: string[] = [];
  const vol = decodeNifti1Volume(
    makeNifti1Float32([6, 6, 6], (x, y, z) => (x >= 1 && x <= 4 && y >= 1 && y <= 4 && z >= 1 && z <= 4 ? 200 : 10)),
  ).vol;
  const saved = await saveBrainMaskArtifact({
    vol: { ...vol, id: "v-rw", name: "T1w.nii.gz" },
    srcWsPath: "rw-bids/sub-01/T1w.nii.gz",
    io: {
      readFile: async () => new Uint8Array(),
      // outputPathFor leaves RW mount unredirected; memoryOutputPathFor MUST redirect it!
      outputPathFor: (wanted) => ({ path: wanted, redirected: false }),
      memoryOutputPathFor: (wanted) => memoryOutputPathFor(ws, wanted),
      uniquePath: async (dir, name) => (dir ? `${dir}/${name}` : name),
      commitMemoryFile: async (path) => {
        if (ws.mountedRootFor(path)) throw new Error("Mounted write refused");
        committed.push(path);
      },
    },
  });
  assert.match(saved.maskPath, /^derivatives\/rw-bids\/sub-01\/T1w_brainmask\.nii(\.gz)?$/);
  assert.deepEqual(committed, [saved.maskPath]);

  // 2. Volume math AbortSignal cancels before committing output to /data
  const maskA = makeNifti1Float32([4, 4, 4], () => 1);
  await ws.write("cancel_in.nii", maskA);
  const ctx = makeStorageCtx(ws);
  const ac = new AbortController();
  const origRead = ws.read.bind(ws);
  ws.read = async (p: string) => {
    const data = await origRead(p);
    if (p === "cancel_in.nii") ac.abort();
    return data;
  };
  await assert.rejects(
    runVolumeMath(ctx, { op: "dilate", inputPath: "cancel_in.nii", outputPath: "cancel_out.nii", signal: ac.signal }),
    /aborted/i,
  );
  assert.equal(ws.memory.stat("/cancel_out.nii"), undefined, "Aborted volume math must never write output to /data");
  ws.read = origRead;

  // 3. DWI inspection rejects corrupt 10-byte NIfTI even when .bval/.bvec are valid
  await ws.write("corrupt_dwi.nii", new Uint8Array(10));
  await ws.write("corrupt_dwi.bval", new TextEncoder().encode("0 1000\n"));
  await ws.write("corrupt_dwi.bvec", new TextEncoder().encode("0 1\n0 0\n0 0\n"));

  // 4. EEG bandpower normalizes mV channels to uV^2 (20 uV == 0.02 mV -> ~200 uV^2, NOT 0.0002!)
  const edfMv = makeSyntheticEdfSine("Oz", 10, 0.02, 256, 4, { unit: "mV", physMax: 1 });
  await ws.write("rest_mv.edf", edfMv);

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
    runVolumeMath: (opts: Parameters<typeof runVolumeMath>[1]) => runVolumeMath(ctx, opts),
  } as unknown as NeurodeskBridge;
  const tools = new Map(
    createNeurodeskAiTools({ getBridge: () => bridge, executeCommand: async () => ({}) }).map((t) => [t.name, t.tool]),
  );

  const badDwi = (await tools.get("neurodesk_dwi_inspect")!.execute({ path: "corrupt_dwi.nii" })) as Record<string, unknown>;
  assert.equal(badDwi.success, false);
  assert.match(String(badDwi.error), /truncated|Invalid/i);

  const mvRes = (await tools.get("neurodesk_eeg_bandpower")!.execute({ path: "rest_mv.edf", durationSec: 4 })) as Record<string, unknown>;
  assert.equal(mvRes.success, true);
  const mvCh0 = (mvRes.channels as Array<Record<string, unknown>>)[0];
  assert.equal(mvCh0.unitNormalizedToUv, true);
  assert.ok(
    Math.abs(Number(mvCh0.totalPowerUv2) - 200) < 20,
    `Expected mV 0.02 sin(10Hz) normalized to ~200 uV^2, got ${mvCh0.totalPowerUv2}`,
  );

  // 5. All-zero signal AND monotonic 1/f spectrum without alpha bump return peakAlphaHz === null
  const zeros = new Float64Array(256 * 4);
  const zeroBp = computeEegBandPowerFromPsd(computeWelchPsd([zeros], 256));
  assert.equal(zeroBp.peakAlphaHz, null);

  const freqs = new Float64Array(64);
  const oneOverF = new Float64Array(64);
  for (let k = 0; k < 64; k++) {
    freqs[k] = k * 0.5;
    oneOverF[k] = k === 0 ? 100 : 100 / (freqs[k] * freqs[k]);
  }
  const flatSlopeBp = computeEegBandPowerFromPsd({
    freqs,
    psd: oneOverF,
    db: new Float64Array(64),
    df: 0.5,
    nperseg: 512,
    segmentCount: 3,
    fs: 256,
    insufficientData: false,
  });
  assert.equal(flatSlopeBp.peakAlphaHz, null, "Monotonic 1/f spectrum with no local peak must not report 8 Hz band edge");
});

test("Wave AF Round 3: concurrent cross-tab precache handles preserve active generation, unsigned manifests rejected, metre-unit 50um sform keeps xformCode, header-only DWI NIfTI rejected, rising Nyquist peakAlpha=null, and blank EEG unit flagged assumed", async () => {
  // 1. Two independent CacheStorage handles over shared backing map (two tabs without Web Locks)
  const sharedStore = new Map<string, MemoryCache>();
  const makeHandle = (): CacheStorage =>
    ({
      has: async (n: string) => sharedStore.has(n),
      open: async (n: string) => {
        let c = sharedStore.get(n);
        if (!c) {
          c = new MemoryCache();
          sharedStore.set(n, c);
        }
        return c;
      },
      delete: async (n: string) => sharedStore.delete(n),
      keys: async () => [...sharedStore.keys()],
    }) as unknown as CacheStorage;

  const baseHref = "https://neurodesk.github.io/neurodesktop.wasm/jupyter.html";
  const jupyterBase = "https://neurodesk.github.io/neurodesktop.wasm/jupyter/";
  const signedA = makeSignedManifest("v-tab-a", BASE_BOOT_FILES);
  const signedB = makeSignedManifest("v-tab-b", [
    ...BASE_BOOT_FILES.slice(0, -1),
    { path: "build/bundle.abc.js", body: "console.log('tab-b');", ct: "application/javascript" },
  ]);
  const makeSlowFetch = (signed: ReturnType<typeof makeSignedManifest>, delayMs: number): typeof fetch =>
    (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      await new Promise((r) => setTimeout(r, delayMs));
      if (url === `${jupyterBase}precache-manifest.json`) {
        return new Response(JSON.stringify(signed.manifest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const rel = url.slice(jupyterBase.length);
      const hit = signed.serverMap.get(rel)!;
      return new Response(hit.body, { status: 200, headers: { "Content-Type": hit.ct } });
    }) as typeof fetch;

  const [resA, resB] = await Promise.all([
    cacheJupyterLiteShell({ baseHref, cacheStorage: makeHandle(), fetchImpl: makeSlowFetch(signedA, 5) }),
    cacheJupyterLiteShell({ baseHref, cacheStorage: makeHandle(), fetchImpl: makeSlowFetch(signedB, 8) }),
  ]);
  assert.ok(resA.cacheName && resB.cacheName);
  const auditAfterConcurrent = await auditJupyterShellCache(baseHref, makeHandle());
  assert.equal(auditAfterConcurrent.complete, true, "Concurrent refreshes must leave a complete active generation");
  assert.equal(auditAfterConcurrent.manifestCached, true);

  // 2. Unsigned manifest (missing sha256) MUST be rejected before staging
  const unsigned = {
    ...signedA.manifest,
    files: signedA.manifest.files.map(({ path, bytes }) => ({ path, bytes })),
  };
  assert.throws(() => parseJupyterPrecacheManifest(unsigned), /Missing or invalid sha256/i);

  // 3. Valid 50 um (0.05 mm) sform encoded in METRES (xyzt_units=1) retains xformCode & 0.000125 mm^3 volume
  const metreVol = makeNifti1Float32([2, 2, 2], () => 1, { pixDims: [0.00008, 0.00008, 0.00008], sformCode: 4 });
  const dvM = new DataView(metreVol.buffer);
  metreVol[123] = 1; // metres (scale * 1000 -> mm)
  dvM.setFloat32(280, 5e-5, true); // 50 um = 0.05 mm
  dvM.setFloat32(300, 5e-5, true);
  dvM.setFloat32(320, 5e-5, true);
  const decM = decodeNifti1Volume(metreVol);
  assert.equal(decM.xformCode, 4, "50um metre-encoded sform must not be discarded as singular");
  assert.ok(
    Math.abs(decM.voxelVolumeMm3 - 0.000125) < 1e-9,
    `Expected 0.000125 mm^3 from 50um metre sform, got ${decM.voxelVolumeMm3}`,
  );

  // 4. Header-only 348-byte uncompressed .nii declaring 2 frames MUST be rejected by neurodesk_dwi_inspect
  const ws = new Workspace(new LocalMemoryFs());
  const fullDwi = makeNifti1Float32([2, 2, 2, 2], () => 5);
  await ws.write("hdr_only_dwi.nii", fullDwi.subarray(0, 348));
  await ws.write("hdr_only_dwi.bval", new TextEncoder().encode("0 1000\n"));
  await ws.write("hdr_only_dwi.bvec", new TextEncoder().encode("0 1\n0 0\n0 0\n"));

  // 5. Blank EEG unit string flags unitAssumedUv=true and unitNormalizedToUv=false
  const edfBlankUnit = makeSyntheticEdfSine("Oz", 10, 20, 256, 4, { unit: "", physMax: 1000 });
  await ws.write("blank_unit.edf", edfBlankUnit);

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
  } as unknown as NeurodeskBridge;
  const tools = new Map(
    createNeurodeskAiTools({ getBridge: () => bridge, executeCommand: async () => ({}) }).map((t) => [t.name, t.tool]),
  );

  const hdrOnlyRes = (await tools.get("neurodesk_dwi_inspect")!.execute({ path: "hdr_only_dwi.nii" })) as Record<string, unknown>;
  assert.equal(hdrOnlyRes.success, false);
  assert.match(String(hdrOnlyRes.error), /Truncated DWI NIfTI payload/i);

  const blankRes = (await tools.get("neurodesk_eeg_bandpower")!.execute({ path: "blank_unit.edf", durationSec: 4 })) as Record<string, unknown>;
  assert.equal(blankRes.success, true);
  const blankCh0 = (blankRes.channels as Array<Record<string, unknown>>)[0];
  assert.equal(blankCh0.unitAssumedUv, true);
  assert.equal(blankCh0.unitNormalizedToUv, false);

  // 6. Monotonically rising spectrum ending at 10 Hz Nyquist returns peakAlphaHz === null
  const risingFreqs = Float64Array.from([0, 2, 4, 6, 8, 10]);
  const risingPsd = Float64Array.from([1, 2, 3, 4, 5, 6]);
  const risingBp = computeEegBandPowerFromPsd({
    freqs: risingFreqs,
    psd: risingPsd,
    db: new Float64Array(6),
    df: 2,
    nperseg: 10,
    segmentCount: 3,
    fs: 20,
    insufficientData: false,
  });
  assert.equal(risingBp.peakAlphaHz, null, "Last Nyquist bin must not be reported as a local alpha peak");
});

test("Wave AF Round 4: multi-deploy same-origin isolation, unlocked clear-vs-publish race, duplicate manifest rejection, blank BrainVision unit, and singular affine fallback", async () => {
  const sharedStore = new Map<string, MemoryCache>();
  const makeHandle = (): CacheStorage =>
    ({
      has: async (n: string) => sharedStore.has(n),
      open: async (n: string) => {
        let c = sharedStore.get(n);
        if (!c) {
          c = new MemoryCache();
          sharedStore.set(n, c);
        }
        return c;
      },
      delete: async (n: string) => sharedStore.delete(n),
      keys: async () => [...sharedStore.keys()],
    }) as unknown as CacheStorage;

  const signedA = makeSignedManifest("v-deploy-a", BASE_BOOT_FILES);
  const signedB = makeSignedManifest("v-deploy-b", [
    ...BASE_BOOT_FILES.slice(0, -1),
    { path: "build/bundle.abc.js", body: "console.log('deploy-b');", ct: "application/javascript" },
  ]);
  const makeFetchFor = (base: string, signed: ReturnType<typeof makeSignedManifest>): typeof fetch => {
    const jBase = new URL("./jupyter/", base).href;
    return (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${jBase}precache-manifest.json`) {
        return new Response(JSON.stringify(signed.manifest), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const hit = signed.serverMap.get(url.slice(jBase.length))!;
      return new Response(hit.body, { status: 200, headers: { "Content-Type": hit.ct } });
    }) as typeof fetch;
  };

  // 1. Multi-deployment on same origin: caching /deploy-b/ under Web Locks MUST NOT delete /deploy-a/'s active gen
  const baseA = "https://neurodesk.github.io/deploy-a/jupyter.html";
  const baseB = "https://neurodesk.github.io/deploy-b/jupyter.html";
  await cacheJupyterLiteShell({ baseHref: baseA, cacheStorage: makeHandle(), fetchImpl: makeFetchFor(baseA, signedA) });
  await cacheJupyterLiteShell({ baseHref: baseB, cacheStorage: makeHandle(), fetchImpl: makeFetchFor(baseB, signedB) });
  const auditA = await auditJupyterShellCache(baseA, makeHandle());
  const auditB = await auditJupyterShellCache(baseB, makeHandle());
  assert.equal(auditA.complete, true, "/deploy-a/ active generation must survive /deploy-b/ locked cleanup");
  assert.equal(auditB.complete, true);

  // 2. Without Web Locks:
  //    (a) If Clear deletes staging bucket right before pointer put, precache MUST fail AND remove its own dangling pointer.
  //    (b) If another tab publishes concurrently while Tab A's rollback cleanup runs, Tab A MUST NOT delete Tab B's newer pointer!
  const origLocksDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, "locks");
  Object.defineProperty(globalThis.navigator, "locks", { value: undefined, configurable: true });
  try {
    const raceStore = new Map<string, MemoryCache>();
    let clearedOnce = false;
    const raceCs = {
      has: async (n: string) => raceStore.has(n),
      open: async (n: string) => {
        if (n === JUPYTER_SHELL_ACTIVE_CACHE_NAME && !clearedOnce) {
          clearedOnce = true;
          // Simulate another tab clearing all generation buckets right after pre-publish cs.has()
          for (const k of [...raceStore.keys()]) raceStore.delete(k);
        }
        let c = raceStore.get(n);
        if (!c) {
          c = new MemoryCache();
          raceStore.set(n, c);
        }
        return c;
      },
      delete: async (n: string) => raceStore.delete(n),
      keys: async () => [...raceStore.keys()],
    } as unknown as CacheStorage;
    await assert.rejects(
      cacheJupyterLiteShell({ baseHref: baseA, cacheStorage: raceCs, fetchImpl: makeFetchFor(baseA, signedA) }),
      /cleared concurrently/i,
    );
    const activePtrBucket = raceStore.get(JUPYTER_SHELL_ACTIVE_CACHE_NAME);
    const remainingPtrKeys = activePtrBucket ? await activePtrBucket.keys() : [];
    assert.equal(remainingPtrKeys.length, 0, "Dangling pointer entry must be absent after concurrent clear");

    // (b) Interleave Tab B publishing right BEFORE Tab A deletes its rollback pointer
    //     (i.e. inside livePtr.delete(), after any compare-then-delete read would already have succeeded).
    //     Tab A's rollback MUST delete ONLY its own `?gen=...` key, preserving Tab B's pointer!
    const interleaveStore = new Map<string, MemoryCache>();
    let pausedResolve!: () => void;
    let enteredDelete!: () => void;
    const deleteEntered = new Promise<void>((r) => { enteredDelete = r; });
    const resumeDelete = new Promise<void>((r) => { pausedResolve = r; });
    let clearedForInterleave = false;
    const tabACs = {
      has: async (n: string) => interleaveStore.has(n),
      open: async (n: string) => {
        if (n === JUPYTER_SHELL_ACTIVE_CACHE_NAME && !clearedForInterleave) {
          clearedForInterleave = true;
          for (const k of [...interleaveStore.keys()]) interleaveStore.delete(k);
        }
        let c = interleaveStore.get(n);
        if (!c) {
          c = new MemoryCache();
          interleaveStore.set(n, c);
        }
        if (n === JUPYTER_SHELL_ACTIVE_CACHE_NAME) {
          return {
            match: (req: RequestInfo | URL) => c!.match(req),
            put: (req: RequestInfo | URL, resp: Response) => c!.put(req, resp),
            keys: () => c!.keys(),
            delete: async (req: RequestInfo | URL) => {
              enteredDelete();
              await resumeDelete;
              return c!.delete(req);
            },
          };
        }
        return c;
      },
      delete: async (n: string) => interleaveStore.delete(n),
      keys: async () => [...interleaveStore.keys()],
    } as unknown as CacheStorage;
    const tabBCs = {
      has: async (n: string) => interleaveStore.has(n),
      open: async (n: string) => {
        let c = interleaveStore.get(n);
        if (!c) {
          c = new MemoryCache();
          interleaveStore.set(n, c);
        }
        return c;
      },
      delete: async (n: string) => interleaveStore.delete(n),
      keys: async () => [...interleaveStore.keys()],
    } as unknown as CacheStorage;

    const tabAPromise = cacheJupyterLiteShell({
      baseHref: baseA,
      cacheStorage: tabACs,
      fetchImpl: makeFetchFor(baseA, signedA),
    });
    await deleteEntered;
    const tabBRes = await cacheJupyterLiteShell({
      baseHref: baseA,
      cacheStorage: tabBCs,
      fetchImpl: makeFetchFor(baseA, signedB),
    });
    assert.equal(tabBRes.version, "v-deploy-b");
    pausedResolve();
    await assert.rejects(tabAPromise, /cleared concurrently/i);
    const auditAfterInterleave = await auditJupyterShellCache(baseA, tabBCs);
    assert.equal(auditAfterInterleave.complete, true, "Tab A rollback must NEVER delete Tab B's newer pointer");
    assert.equal(auditAfterInterleave.version, "v-deploy-b");

    // (c) Two overlapping unlocked refreshes followed by a sequential unlocked refresh MUST retire
    //     ALL superseded pointers and obsolete generations for THIS deployment (leaving exactly 1 gen-*).
    const gcStore = new Map<string, MemoryCache>();
    const makeGcHandle = (): CacheStorage =>
      ({
        has: async (n: string) => gcStore.has(n),
        open: async (n: string) => {
          let c = gcStore.get(n);
          if (!c) {
            c = new MemoryCache();
            gcStore.set(n, c);
          }
          return c;
        },
        delete: async (n: string) => gcStore.delete(n),
        keys: async () => [...gcStore.keys()],
      }) as unknown as CacheStorage;
    const signedC = makeSignedManifest("v-deploy-c", [
      ...BASE_BOOT_FILES.slice(0, -1),
      { path: "build/bundle.abc.js", body: "console.log('deploy-c');", ct: "application/javascript" },
    ]);
    await Promise.all([
      cacheJupyterLiteShell({ baseHref: baseA, cacheStorage: makeGcHandle(), fetchImpl: makeFetchFor(baseA, signedA) }),
      cacheJupyterLiteShell({ baseHref: baseA, cacheStorage: makeGcHandle(), fetchImpl: makeFetchFor(baseA, signedB) }),
    ]);
    // Ensure a strictly newer millisecond timestamp for the sequential refresh
    await new Promise((r) => setTimeout(r, 5));
    await cacheJupyterLiteShell({ baseHref: baseA, cacheStorage: makeGcHandle(), fetchImpl: makeFetchFor(baseA, signedC) });
    const remainingGens = [...gcStore.keys()].filter((n) => n.startsWith("neurodesk-jupyter-shell-gen-"));
    assert.equal(remainingGens.length, 1, `Expected exactly 1 generation after sequential unlocked refresh, got ${JSON.stringify(remainingGens)}`);
    const remainingGcPtrs = await gcStore.get(JUPYTER_SHELL_ACTIVE_CACHE_NAME)!.keys();
    assert.equal(remainingGcPtrs.length, 1, "Expected exactly 1 active pointer after sequential unlocked refresh");

    // (d) Pointer vanishing between keys() and match() WITH a surviving older pointer present
    //     MUST rescan before accepting the older candidate and resolve newGen!
    const vanishStore = new Map<string, MemoryCache>();
    const ptrBucket = new MemoryCache();
    vanishStore.set(JUPYTER_SHELL_ACTIVE_CACHE_NAME, ptrBucket);
    const staleOlderGen = "neurodesk-jupyter-shell-gen-older-0";
    const oldGen = "neurodesk-jupyter-shell-gen-old-1";
    const newGen = "neurodesk-jupyter-shell-gen-new-2";
    vanishStore.set(staleOlderGen, new MemoryCache());
    vanishStore.set(newGen, new MemoryCache());
    const basePtr = new URL("./jupyter/precache-active.json", baseA).href;
    const olderPtrKey = `${basePtr}?gen=${encodeURIComponent(staleOlderGen)}`;
    const oldPtrKey = `${basePtr}?gen=${encodeURIComponent(oldGen)}`;
    const newPtrKey = `${basePtr}?gen=${encodeURIComponent(newGen)}`;
    await ptrBucket.put(olderPtrKey, new Response(JSON.stringify({ cacheName: staleOlderGen, publishedAtMs: 50 })));
    await ptrBucket.put(oldPtrKey, new Response(JSON.stringify({ cacheName: oldGen, publishedAtMs: 100 })));
    let simulatedSwap = false;
    const vanishCs = {
      has: async (n: string) => vanishStore.has(n),
      open: async (n: string) => {
        const c = vanishStore.get(n)!;
        if (n !== JUPYTER_SHELL_ACTIVE_CACHE_NAME) return c;
        return {
          keys: () => c.keys(),
          match: async (req: RequestInfo | URL) => {
            const url = typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
            if (!simulatedSwap && url === oldPtrKey) {
              simulatedSwap = true;
              // Simulate refresh retiring oldPtrKey and publishing newPtrKey right between keys() and match()!
              await c.delete(oldPtrKey);
              await c.put(newPtrKey, new Response(JSON.stringify({ cacheName: newGen, publishedAtMs: 200 })));
              return undefined;
            }
            return c.match(req);
          },
          put: (req: RequestInfo | URL, resp: Response) => c.put(req, resp),
          delete: (req: RequestInfo | URL) => c.delete(req),
        };
      },
      delete: async (n: string) => vanishStore.delete(n),
      keys: async () => [...vanishStore.keys()],
    } as unknown as CacheStorage;
    const resolvedAfterVanish = await resolveActiveJupyterShellCacheName(baseA, vanishCs);
    assert.equal(resolvedAfterVanish, newGen, "Resolver must rescan before falling back to an older surviving pointer");

    // (e) Unlocked cleanup MUST preserve a newer peer publisher's pointer & generation
    const newerStore = new Map<string, MemoryCache>();
    const newerGen = "neurodesk-jupyter-shell-gen-future-peer";
    const newerBucket = new MemoryCache();
    newerStore.set(newerGen, newerBucket);
    const newerPtrBucket = new MemoryCache();
    const newerPtrKey = `${basePtr}?gen=${encodeURIComponent(newerGen)}`;
    await newerPtrBucket.put(
      newerPtrKey,
      new Response(JSON.stringify({ cacheName: newerGen, publishedAtMs: Date.now() + 60_000 })),
    );
    newerStore.set(JUPYTER_SHELL_ACTIVE_CACHE_NAME, newerPtrBucket);
    const newerCs = {
      has: async (n: string) => newerStore.has(n),
      open: async (n: string) => {
        let c = newerStore.get(n);
        if (!c) {
          c = new MemoryCache();
          newerStore.set(n, c);
        }
        return c;
      },
      delete: async (n: string) => newerStore.delete(n),
      keys: async () => [...newerStore.keys()],
    } as unknown as CacheStorage;
    await cacheJupyterLiteShell({ baseHref: baseA, cacheStorage: newerCs, fetchImpl: makeFetchFor(baseA, signedA) });
    assert.equal(newerStore.has(newerGen), true, "Unlocked cleanup must never delete a newer peer generation");
    assert.ok(await newerPtrBucket.match(newerPtrKey), "Unlocked cleanup must never delete a newer peer pointer");
  } finally {
    if (origLocksDesc) {
      Object.defineProperty(globalThis.navigator, "locks", origLocksDesc);
    } else {
      delete (globalThis.navigator as unknown as Record<string, unknown>).locks;
    }
  }

  // 3. Duplicate manifest paths (exact & URL-normalized) AND percent-encoded traversal (including subpath escape) MUST be rejected
  const dupManifest = {
    ...signedA.manifest,
    files: [...signedA.manifest.files, { path: "index.html", bytes: 1 }],
  };
  assert.throws(() => parseJupyterPrecacheManifest(dupManifest), /Duplicate/i);
  const normDupManifest = {
    ...signedA.manifest,
    files: [
      ...signedA.manifest.files,
      { path: "build/space file.js", bytes: 2, sha256: "a".repeat(64) },
      { path: "build/space%20file.js", bytes: 2, sha256: "b".repeat(64) },
    ],
  };
  assert.throws(() => parseJupyterPrecacheManifest(normDupManifest), /Duplicate/i);
  const encodedTraversalManifest = {
    ...signedA.manifest,
    files: [
      ...signedA.manifest.files,
      { path: "%2e%2e/escape.js", bytes: 2, sha256: "a".repeat(64) },
    ],
  };
  assert.throws(() => parseJupyterPrecacheManifest(encodedTraversalManifest), /Unsafe/i);
  const subpathEscapeManifest = {
    ...signedA.manifest,
    files: [
      ...signedA.manifest.files,
      { path: "%2e%2e/%2e%2e/jupyter/escape.js", bytes: 2, sha256: "a".repeat(64) },
    ],
  };
  assert.throws(() => parseJupyterPrecacheManifest(subpathEscapeManifest), /Unsafe/i);

  // 4. Blank BrainVision .vhdr unit MUST report unitAssumedUv=true and unitNormalizedToUv=false
  const ws = new Workspace(new LocalMemoryFs());
  const fs = 256;
  const nSamp = fs * 4;
  const eegData = new Float32Array(nSamp);
  for (let i = 0; i < nSamp; i++) eegData[i] = 20 * Math.sin((2 * Math.PI * 10 * i) / fs);
  const vhdr = [
    "Brain Vision Data Exchange Header File Version 1.0",
    "[Common Infos]",
    "DataFile=bv_blank.eeg",
    "DataFormat=BINARY",
    "DataOrientation=MULTIPLEXED",
    "NumberOfChannels=1",
    `SamplingInterval=${1_000_000 / fs}`,
    "[Binary Infos]",
    "BinaryFormat=IEEE_FLOAT_32",
    "[Channel Infos]",
    "Ch1=Oz,,1,",
    "",
  ].join("\n");
  await ws.write("bv_blank.vhdr", new TextEncoder().encode(vhdr));
  await ws.write("bv_blank.eeg", new Uint8Array(eegData.buffer));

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
  } as unknown as NeurodeskBridge;
  const tools = new Map(
    createNeurodeskAiTools({ getBridge: () => bridge, executeCommand: async () => ({}) }).map((t) => [t.name, t.tool]),
  );
  const bvRes = (await tools.get("neurodesk_eeg_bandpower")!.execute({ path: "bv_blank.vhdr", durationSec: 4 })) as Record<string, unknown>;
  assert.equal(bvRes.success, true);
  const bvCh0 = (bvRes.channels as Array<Record<string, unknown>>)[0];
  assert.equal(bvCh0.unitAssumedUv, true);
  assert.equal(bvCh0.unitNormalizedToUv, false);
  assert.equal(bvCh0.peakAlphaHz, 10);

  // 5. Nearly singular (collinear columns) affine passed to computeAffineVoxelVolumeMm3 falls back to pixDimsMm
  const nearSingular: [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number] = [
    1, 1, 0, 0,
    1, 1 + 1e-12, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ];
  assert.equal(computeAffineVoxelVolumeMm3(nearSingular, [2, 3, 4]), 24);
});
