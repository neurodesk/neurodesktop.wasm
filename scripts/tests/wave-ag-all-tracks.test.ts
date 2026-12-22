import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import {
  auditHostShellCache,
  auditLocalAiRuntimeCache,
  auditStartupAssetGraph,
  cacheHostAppShells,
  cacheLocalAiRuntime,
  clearHostAppShellsCache,
  clearLocalAiRuntimeCache,
  inspectOfflineReadiness,
  LOCAL_AI_RUNTIME_FILES,
  parseHostPrecacheManifest,
  resolveOfflineLaunchMode,
} from "../../src/storage/offline-readiness.ts";
import type { OpfsSummaryReader, StorageSummary } from "../../src/storage/storage-summary.ts";
import { decodeNifti1Volume, encodeNifti1Float32Volume } from "../../src/niivue/nifti1-io.ts";
import { createOverlaySyncHooks } from "../../src/niivue/view.ts";
import { createNiivueViewState } from "../../src/niivue/view-context.ts";
import { createLayerControls } from "../../src/niivue/view-layers.ts";
import { createRegQcSection } from "../../src/niivue/view-regqc.ts";
import { createVolumeMathSection } from "../../src/niivue/view-volume-math.ts";
import { computeVolumeMathNiftiBytes } from "../../src/niivue/volume-math.ts";
import { installMiniDom, MiniElement } from "./helpers/mini-dom.ts";
import { manifest as vscodeManifest } from "../../src/vscode/manifest.ts";
import {
  BROWSER_LOCAL_MODELS,
  BROWSER_LOCAL_PROVIDER_ID,
  formatLocalLlmStatusLabel,
  getActiveBrowserLocalModelId,
  getLocalModelMemoryWarning,
  setActiveBrowserLocalModelId,
  subscribeActiveBrowserLocalModel,
  syncActiveLocalModelToSettings,
} from "../../jupyter/src/ai-local-constants.ts";
import { createNeurodeskAiTools } from "../../jupyter/src/ai-tools-core.ts";
import { NEURODESK_AI_TOOL_SPECS } from "../../jupyter/src/ai-tool-specs.ts";
import type { NeurodeskBridge } from "../../jupyter/src/bridge.ts";
import {
  buildCohortVolumetryNotebook,
  discoverAtlasCandidates,
  formatCohortVolumetryLongTsv,
  formatCohortVolumetryWideTsv,
  runBatchAtlasVolumetry,
} from "../../jupyter/src/cohort-volumetry.ts";

function makeNifti1Float32(
  dims: [number, number, number],
  fill: (x: number, y: number, z: number) => number,
  opts?: { pixDims?: [number, number, number]; sformCode?: number },
): Uint8Array {
  const [nx, ny, nz] = dims;
  const [dx, dy, dz] = opts?.pixDims ?? [2, 2, 2];
  const sformCode = opts?.sformCode ?? 4;
  const hdr = new ArrayBuffer(348);
  const dv = new DataView(hdr);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, 16, true); // DT_FLOAT32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, dx, true);
  dv.setFloat32(84, dy, true);
  dv.setFloat32(88, dz, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  new Uint8Array(hdr)[123] = 2; // mm
  dv.setInt16(252, 0, true);
  dv.setInt16(254, sformCode, true);
  if (sformCode > 0) {
    dv.setFloat32(280, dx, true);
    dv.setFloat32(300, dy, true);
    dv.setFloat32(320, dz, true);
  }
  const magic = new Uint8Array(hdr, 344, 4);
  magic.set([0x6e, 0x2b, 0x31, 0x00]); // "n+1\0"

  const payload = new Float32Array(nx * ny * nz);
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        payload[x + y * nx + z * nx * ny] = fill(x, y, z);
      }
    }
  }
  const out = new Uint8Array(352 + payload.byteLength);
  out.set(new Uint8Array(hdr), 0);
  out.set(new Uint8Array(payload.buffer), 352);
  return out;
}

class MemoryCache {
  readonly entries = new Map<string, Response>();
  async match(req: RequestInfo | URL): Promise<Response | undefined> {
    const url = typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
    const hit = this.entries.get(url);
    return hit ? hit.clone() : undefined;
  }
  async put(req: RequestInfo | URL, resp: Response): Promise<void> {
    const url = typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
    this.entries.set(url, resp.clone());
  }
  async delete(req: RequestInfo | URL): Promise<boolean> {
    const url = typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
    return this.entries.delete(url);
  }
  async keys(): Promise<Request[]> {
    return [...this.entries.keys()].map((u) => new Request(u));
  }
}

function makeMemoryCacheStorage(): { store: Map<string, MemoryCache>; cs: CacheStorage } {
  const store = new Map<string, MemoryCache>();
  const cs = {
    has: async (name: string) => store.has(name),
    open: async (name: string) => {
      let c = store.get(name);
      if (!c) {
        c = new MemoryCache();
        store.set(name, c);
      }
      return c;
    },
    delete: async (name: string) => store.delete(name),
    keys: async () => [...store.keys()],
  } as unknown as CacheStorage;
  return { store, cs };
}

function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

// ============================================================================
// Track 1A: Volume Math `threshold` and `binarize`
// ============================================================================

test("Wave AG Track 1A: volume-math threshold and binarize preserve geometry and validate bounds", async () => {
  const vol = makeNifti1Float32([4, 4, 4], (x) => (x + 1) * 25); // values 25, 50, 75, 100 (16 voxels each)

  const thr = await computeVolumeMathNiftiBytes({
    op: "threshold",
    primaryBytes: vol,
    minThreshold: 50,
    maxThreshold: 75,
    gzip: false,
  });
  assert.equal(thr.datatype, "float32");
  assert.equal(thr.nonzeroVoxels, 32);
  assert.equal(thr.min, 0);
  assert.equal(thr.max, 75);
  assert.equal(thr.geometryPreservedFromRawHeader, true);

  const bin = await computeVolumeMathNiftiBytes({
    op: "binarize",
    primaryBytes: vol,
    minThreshold: 75,
    gzip: false,
  });
  assert.equal(bin.datatype, "int16");
  assert.equal(bin.nonzeroVoxels, 32);
  assert.equal(bin.min, 0);
  assert.equal(bin.max, 1);

  const binDefault = await computeVolumeMathNiftiBytes({
    op: "binarize",
    primaryBytes: vol,
    gzip: false,
  });
  assert.equal(binDefault.nonzeroVoxels, 64);

  await assert.rejects(
    computeVolumeMathNiftiBytes({ op: "threshold", primaryBytes: vol, gzip: false }),
    /requires minThreshold and\/or maxThreshold/i,
  );
  await assert.rejects(
    computeVolumeMathNiftiBytes({ op: "binarize", primaryBytes: vol, minThreshold: 80, maxThreshold: 40, gzip: false }),
    /exceeds maxThreshold/i,
  );
  await assert.rejects(
    computeVolumeMathNiftiBytes({ op: "threshold", primaryBytes: vol, minThreshold: Number.NaN, gzip: false }),
    /Invalid minThreshold/i,
  );
});

// ============================================================================
// Track 1B: Zero-VM Multi-Subject BIDS Cohort Batch Atlas Volumetry
// ============================================================================

test("Wave AG Track 1B: runBatchAtlasVolumetry aggregates group ROI stats, flags outliers, escapes TSVs, and generates notebook", async () => {
  const files: Record<string, Array<{ name: string; path: string; dir: boolean }>> = {
    study: [
      { name: "sub-01", path: "study/sub-01", dir: true },
      { name: "sub-02", path: "study/sub-02", dir: true },
      { name: "sub-03", path: "study/sub-03", dir: true },
      { name: "sub-04", path: "study/sub-04", dir: true },
      { name: "sub-05", path: "study/sub-05", dir: true },
      { name: "sub-06", path: "study/sub-06", dir: true },
      { name: "sub-07", path: "study/sub-07", dir: true },
      { name: "sub-08", path: "study/sub-08", dir: true },
      { name: "sub-bad", path: "study/sub-bad", dir: true },
      { name: "derivatives", path: "study/derivatives", dir: true },
      { name: "atlas_dseg.nii.gz", path: "study/atlas_dseg.nii.gz", dir: false },
    ],
    "study/derivatives": [
      { name: "sub-99_T1w.nii.gz", path: "study/derivatives/sub-99_T1w.nii.gz", dir: false },
    ],
  };
  const subIds = ["sub-01", "sub-02", "sub-03", "sub-04", "sub-05", "sub-06", "sub-07", "sub-08", "sub-bad"];
  for (const s of subIds) {
    files[`study/${s}`] = [{ name: `${s}_T1w.nii.gz`, path: `study/${s}/${s}_T1w.nii.gz`, dir: false }];
  }

  const volBySub: Record<string, number> = {
    "sub-01": 1000,
    "sub-02": 1005,
    "sub-03": 995,
    "sub-04": 1002,
    "sub-05": 998,
    "sub-06": 1001,
    "sub-07": 999,
    "sub-08": 3500, // clear |z| > 2.5 outlier (z ≈ 2.646 with n=8)
  };

  const res = await runBatchAtlasVolumetry(
    {
      listDir: async (dir) => files[dir] ?? [],
      runAtlasVolumetry: async ({ volumePath, labelPath }) => {
        if (volumePath.includes("sub-bad")) {
          throw new Error("Coordinate space mismatch");
        }
        const sub = volumePath.split("/")[1];
        const v = volBySub[sub] ?? 1000;
        return {
          volumePath,
          labelPath,
          lutPath: "study/atlas_dseg.tsv",
          result: {
            labelCount: 2,
            totalLabeledVoxels: 200,
            totalLabeledVolumeMm3: v + 500,
            totalLabeledVolumeMl: (v + 500) / 1000,
            voxelVolumeMm3: 8,
            gridMatched: true,
            usedWorldAffine: false,
            truncated: false,
            rows: [
              {
                labelId: 1,
                name: "=HYPERLINK(\"bad\")", // test spreadsheet formula escaping
                voxelCount: 125,
                volumeMm3: v,
                volumeMl: v / 1000,
                mean: 120,
                std: 5,
                median: 120,
                min: 100,
                max: 140,
              },
              {
                labelId: 2,
                name: "Right_Hipp",
                voxelCount: 75,
                volumeMm3: 500,
                volumeMl: 0.5,
                mean: 110,
                std: 4,
                median: 110,
                min: 95,
                max: 125,
              },
            ],
          },
        };
      },
    },
    {
      root: "study",
      atlasPath: "study/atlas_dseg.nii.gz",
      suffixFilter: "T1w",
    },
  );

  // derivatives/sub-99 must be excluded; 8 succeeded + 1 failed = 9 scanned
  assert.equal(res.scannedSubjects, 9);
  assert.equal(res.succeededSubjects, 8);
  assert.equal(res.failedSubjects, 1);
  assert.equal(res.groupSummary.length, 2);
  assert.deepEqual(res.groupSummary[0].outlierSubjects, ["sub-08"]);
  assert.deepEqual(res.groupSummary[1].outlierSubjects, []);

  const longTsv = formatCohortVolumetryLongTsv(res);
  assert.ok(longTsv.startsWith("subject\tsession\tpath\tlabel_id\tlabel_name\t"));
  assert.ok(!longTsv.includes("\t=HYPERLINK"), "Formula-leading label names must be spreadsheet-escaped");
  assert.ok(longTsv.includes("Coordinate space mismatch"));

  const wideTsv = formatCohortVolumetryWideTsv(res);
  assert.ok(wideTsv.includes("roi2_Right_Hipp_mm3"));
  assert.equal(wideTsv.trim().split("\n").length, 10); // header + 9 scans

  const nbText = buildCohortVolumetryNotebook({
    longTsvPath: "derivatives/cohort_volumetry.tsv",
    wideTsvPath: "derivatives/cohort_volumetry_wide.tsv",
    atlasPath: "study/atlas_dseg.nii.gz",
    scannedSubjects: res.scannedSubjects,
    roiCount: res.groupSummary.length,
  });
  const nb = JSON.parse(nbText) as { nbformat: number; cells: Array<{ source: string[] }> };
  assert.equal(nb.nbformat, 4);
  assert.equal(nb.cells.length, 2);
  assert.ok(nb.cells[1].source.join("").includes("/data/derivatives/cohort_volumetry.tsv"));
});

// ============================================================================
// Track 2: True Offline Local AI (Runtime + Weights), Model Switching & Telemetry
// ============================================================================

test("Wave AG Track 2: LOCAL_AI_RUNTIME_FILES matches scripts/lmlite-assets.json 1:1 and caches atomically", async () => {
  const assetsJson = JSON.parse(
    readFileSync(resolve(process.cwd(), "scripts", "lmlite-assets.json"), "utf8"),
  ) as {
    vendorFiles: Array<{
      name: string;
      bytes: number;
      sha256: string;
      patchSafariMemory?: boolean;
      patchedBytes?: number;
      patchedSha256?: string;
    }>;
  };
  assert.equal(LOCAL_AI_RUNTIME_FILES.length, assetsJson.vendorFiles.length);
  for (let i = 0; i < assetsJson.vendorFiles.length; i++) {
    const spec = assetsJson.vendorFiles[i];
    const pinned = LOCAL_AI_RUNTIME_FILES[i];
    assert.equal(pinned.name, spec.name);
    assert.equal(pinned.bytes, spec.patchSafariMemory ? spec.patchedBytes : spec.bytes);
    assert.equal(pinned.sha256, spec.patchSafariMemory ? spec.patchedSha256 : spec.sha256);
  }

  // When vendored runtime files are staged in public/jupyter/vendor/transformers/ (post build:jupyter),
  // verify full 6-file atomic caching, tamper rejection, and clear against real bytes.
  // In pre-build CI (before build:jupyter runs), skip the disk-dependent fetch phase cleanly.
  const vendorDir = resolve(process.cwd(), "public", "jupyter", "vendor", "transformers");
  const vendorStaged = LOCAL_AI_RUNTIME_FILES.every((f) => existsSync(resolve(vendorDir, f.name)));
  if (vendorStaged) {
    const baseHref = "https://neurodesk.example/app/jupyter.html";
    const { cs } = makeMemoryCacheStorage();
    const realFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const name = url.split("/").pop()!;
      const raw = readFileSync(resolve(vendorDir, name));
      return new Response(raw, {
        status: 200,
        headers: {
          "Content-Type": name.endsWith(".wasm") ? "application/wasm" : "application/javascript",
          "Content-Length": String(raw.byteLength),
        },
      });
    }) as typeof fetch;

    const cached = await cacheLocalAiRuntime({ baseHref, cacheStorage: cs, fetchImpl: realFetch });
    assert.equal(cached.cachedFiles, 6);
    const auditOk = await auditLocalAiRuntimeCache(baseHref, cs);
    assert.equal(auditOk.complete, true);
    assert.equal(auditOk.cachedFiles, 6);

    // Tampered fetch must fail AND preserve the previously verified generation!
    const badFetch = (async () => new Response("tampered", { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(cacheLocalAiRuntime({ baseHref, cacheStorage: cs, fetchImpl: badFetch }), /mismatch/i);
    const auditStillOk = await auditLocalAiRuntimeCache(baseHref, cs);
    assert.equal(auditStillOk.complete, true, "Failed runtime refresh must preserve prior verified generation");

    assert.equal(await clearLocalAiRuntimeCache(cs), true);
    const auditCleared = await auditLocalAiRuntimeCache(baseHref, cs);
    assert.equal(auditCleared.complete, false);
  }
});

test("Wave AG Track 2: inspectOfflineReadiness requires BOTH weights + runtime for local-ai READY, and model switcher/telemetry/memory guardrails work", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const opfsStub: OpfsSummaryReader = {
    state: () => "disabled",
    isEnabled: () => false,
    isReadOnly: () => false,
    probeWriterLockAvailable: async () => false,
    lastError: () => undefined,
  };
  const summaryStub: StorageSummary = {
    opfsSupported: false,
    persistEnabled: false,
    opfsState: "disabled",
    opfsFiles: 0,
    opfsBytes: 0,
    cvmfsObjects: 0,
    cvmfsBytes: 0,
    cvmfsBudgetBytes: 0,
    cvmfsBudgetPreset: "auto",
    containerSource: "auto",
    archiveRangeEntries: 0,
    assetCacheEntries: 0,
    assetCacheBytes: 0,
    pyodideCacheEntries: 0,
    pyodideCacheBytes: 0,
    pyodideCacheUnknownSizeEntries: 0,
    mlCacheEntries: 0,
    mlCacheBytes: 0,
    mlCacheUnknownSizeEntries: 0,
  };

  const checkLocalAi = async (models: string[], runtimeCached: boolean) => {
    const r = await inspectOfflineReadiness({
      workspace: ws,
      opfs: opfsStub,
      repository: "neurodesk.ardc.edu.au",
      getSummary: async () => summaryStub,
      listSavedArchives: async () => [],
      hasServiceWorkerController: () => true,
      isOnline: () => true,
      inspectCaches: async () => ({
        shellHtmlPaths: ["/jupyter.html"],
        currentShellCached: true,
        requiredShellAssets: 1,
        cachedRequiredShellAssets: 1,
        pyodideCoreComplete: false,
        localAiModelsCached: models,
        localAiRuntimeCached: runtimeCached,
        localAiRuntimeBytes: runtimeCached ? 41_858_689 : 0,
      }),
    });
    return r.checks.find((c) => c.id === "local-ai")!;
  };

  assert.equal((await checkLocalAi([], false)).status, "missing");
  assert.equal((await checkLocalAi([BROWSER_LOCAL_MODELS[0]], false)).status, "partial");
  assert.equal((await checkLocalAi([], true)).status, "partial");
  const readyCheck = await checkLocalAi([BROWSER_LOCAL_MODELS[0]], true);
  assert.equal(readyCheck.status, "ready");
  assert.ok(readyCheck.detail.includes("offline ready"));

  // Active model switcher + subscriber + invalid rejection
  const observed: string[] = [];
  const unsub = subscribeActiveBrowserLocalModel((id) => observed.push(id));
  try {
    setActiveBrowserLocalModelId(BROWSER_LOCAL_MODELS[2]);
    assert.equal(getActiveBrowserLocalModelId(), BROWSER_LOCAL_MODELS[2]);
    assert.deepEqual(observed, [BROWSER_LOCAL_MODELS[2]]);
    assert.throws(() => setActiveBrowserLocalModelId("unknown/model"), /Unsupported local AI model/i);
    setActiveBrowserLocalModelId(BROWSER_LOCAL_MODELS[0]);
  } finally {
    unsub();
  }

  // Memory guardrail & tok/s label
  assert.ok(getLocalModelMemoryWarning(BROWSER_LOCAL_MODELS[0], 2)?.includes("SmolLM2-135M"));
  assert.equal(getLocalModelMemoryWarning(BROWSER_LOCAL_MODELS[0], 8), undefined);
  const lbl = formatLocalLlmStatusLabel({
    phase: "ready",
    modelId: BROWSER_LOCAL_MODELS[0],
    device: "webgpu",
    tokensPerSec: 18.4,
  });
  assert.ok(lbl.includes("18.4 tok/s"));
});

// ============================================================================
// Track 3: Host App Shell Precache + VS Code Parity Commands
// ============================================================================

test("Wave AG Track 3: host app shell precache verifies SHA-256 + rejects missing boot HTML, and VS Code manifest registers Wave AG commands", async () => {
  const baseHref = "https://neurodesk.example/deploy/containers.html";
  const files = [
    { path: "index.html", body: "<html>index</html>", ct: "text/html" },
    { path: "containers.html", body: "<html>containers</html>", ct: "text/html" },
    { path: "niivue.html", body: "<html>niivue</html>", ct: "text/html" },
    { path: "jupyter.html", body: "<html>jupyter</html>", ct: "text/html" },
    { path: "assets/boot.js", body: "console.log('boot');", ct: "application/javascript" },
  ];
  const manifest = {
    schemaVersion: 1,
    version: "host-v1",
    totalBytes: files.reduce((s, f) => s + Buffer.byteLength(f.body), 0),
    files: files.map((f) => ({
      path: f.path,
      bytes: Buffer.byteLength(f.body),
      sha256: sha256Hex(Buffer.from(f.body)),
    })),
  };

  assert.equal(parseHostPrecacheManifest(manifest).files.length, 5);
  assert.throws(
    () => parseHostPrecacheManifest({ ...manifest, files: manifest.files.filter((f) => f.path !== "containers.html") }),
    /missing required boot file/i,
  );
  assert.throws(
    () =>
      parseHostPrecacheManifest({
        ...manifest,
        files: [...manifest.files, { path: "%2e%2e/escape.js", bytes: 1, sha256: "a".repeat(64) }],
      }),
    /Unsafe/i,
  );

  const { cs } = makeMemoryCacheStorage();
  const byUrl = new Map<string, { body: string; ct: string }>();
  byUrl.set(new URL("./app-precache-manifest.json", baseHref).href, {
    body: JSON.stringify(manifest),
    ct: "application/json",
  });
  for (const f of files) {
    byUrl.set(new URL(`./${f.path}`, baseHref).href, { body: f.body, ct: f.ct });
  }
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const hit = byUrl.get(url);
    if (!hit) return new Response("not found", { status: 404 });
    return new Response(hit.body, {
      status: 200,
      headers: { "Content-Type": hit.ct, "Content-Length": String(Buffer.byteLength(hit.body)) },
    });
  }) as typeof fetch;

  const res = await cacheHostAppShells({ baseHref, cacheStorage: cs, fetchImpl });
  assert.equal(res.cachedFiles, 5);
  const audit = await auditHostShellCache(baseHref, cs);
  assert.equal(audit.complete, true);
  assert.equal(await clearHostAppShellsCache(cs), true);
  assert.equal((await auditHostShellCache(baseHref, cs)).complete, false);

  // VS Code manifest registers all new Wave AG parity commands
  const cmdIds = new Set((vscodeManifest.contributes?.commands ?? []).map((c) => c.command));
  assert.ok(cmdIds.has("neurodesk.shareWorkshopLink"));
  assert.ok(cmdIds.has("neurodesk.offlineReadiness"));
  assert.ok(cmdIds.has("neurodesk.runAtlasVolumetry"));
  assert.ok(cmdIds.has("neurodesk.runVolumeMath"));
});

// ============================================================================
// Track 4 & Track 5: AI Tool Split Parity & Shared CVMFS Mirror Parity + skip_vm Guard
// ============================================================================

test("Wave AG Track 4 & 5: modularized ai-tools-core preserves 20/20 spec parity, and scripts/cvmfs_mirrors.py matches src/repository.ts with skip_vm=True guard", () => {
  const dummyBridge = {} as unknown as NeurodeskBridge;
  const tools = createNeurodeskAiTools({
    getBridge: () => dummyBridge,
    executeCommand: async () => ({}),
  });
  assert.equal(tools.length, NEURODESK_AI_TOOL_SPECS.length);
  assert.deepEqual(
    tools.map((t) => t.name),
    NEURODESK_AI_TOOL_SPECS.map((s) => s.name),
  );
  const mathSpec = NEURODESK_AI_TOOL_SPECS.find((s) => s.name === "neurodesk_volume_math");
  assert.ok(mathSpec);
  const opEnum = (mathSpec.inputSchema.jsonSchema.properties as Record<string, { enum?: string[] }>).op.enum ?? [];
  assert.ok(opEnum.includes("threshold") && opEnum.includes("binarize"));

  // Parse exact mirror hosts directly from src/repository.ts and assert 1:1 parity with scripts/cvmfs_mirrors.py
  const repoTs = readFileSync(resolve(process.cwd(), "src", "repository.ts"), "utf8");
  const repoHosts = [...repoTs.matchAll(/https:\/\/([a-z0-9.-]+)\/cvmfs\//gi)].map((m) => m[1].toLowerCase()).sort();
  assert.ok(repoHosts.length >= 6, `Expected >=6 mirrors in src/repository.ts, found ${repoHosts.length}`);

  const pyCheck = `
import json, sys, types
pw = types.ModuleType("playwright")
pw.__path__ = []
pw_sync = types.ModuleType("playwright.sync_api")
for name in ("Browser", "BrowserContext", "Frame", "Page", "Playwright", "sync_playwright"):
    setattr(pw_sync, name, object)
sys.modules["playwright"] = pw
sys.modules["playwright.sync_api"] = pw_sync
sys.path.insert(0, sys.argv[1])
from scripts.cvmfs_mirrors import CVMFS_MIRROR_HOSTS
from scripts.e2e.harness import should_ignore_console_error

msg521 = "Failed to load resource: the server responded with a status of 521 ()"
msg404 = "Failed to load resource: the server responded with a status of 404 (Not Found)"
skip_vm_true_any_ignored = any(
    should_ignore_console_error(msg521, f"https://{h}/cvmfs/neurodesk.ardc.edu.au/.cvmfspublished", skip_vm=True)
    for h in CVMFS_MIRROR_HOSTS
)
skip_vm_false_all_ignored = all(
    should_ignore_console_error(msg521, f"https://{h}/cvmfs/neurodesk.ardc.edu.au/.cvmfspublished", skip_vm=False)
    for h in CVMFS_MIRROR_HOSTS
)
desktop_404_skip_true = should_ignore_console_error(msg404, "http://127.0.0.1:4173/images/desktop-boot.json", skip_vm=True)
desktop_404_skip_false = should_ignore_console_error(msg404, "http://127.0.0.1:4173/images/desktop-boot.json", skip_vm=False)
explicit_port_false = should_ignore_console_error(msg521, "https://s1bnl-cvmfs.openhtc.io:443/cvmfs/neurodesk.ardc.edu.au/x", skip_vm=False)

print(json.dumps({
    "hosts": sorted(CVMFS_MIRROR_HOSTS),
    "skip_vm_true_any_ignored": skip_vm_true_any_ignored,
    "skip_vm_false_all_ignored": skip_vm_false_all_ignored,
    "desktop_404_skip_true": desktop_404_skip_true,
    "desktop_404_skip_false": desktop_404_skip_false,
    "explicit_port_false": explicit_port_false,
}))
`;
  const pyOut = JSON.parse(
    execFileSync("python3", ["-c", pyCheck, process.cwd()], { encoding: "utf8", timeout: 10_000 }),
  ) as {
    hosts: string[];
    skip_vm_true_any_ignored: boolean;
    skip_vm_false_all_ignored: boolean;
    desktop_404_skip_true: boolean;
    desktop_404_skip_false: boolean;
    explicit_port_false: boolean;
  };
  assert.deepEqual(pyOut.hosts, repoHosts, "scripts/cvmfs_mirrors.py MUST stay in 1:1 parity with src/repository.ts");
  assert.equal(pyOut.skip_vm_true_any_ignored, false, "skip_vm=True must NEVER suppress any CVMFS mirror 5xx");
  assert.equal(pyOut.skip_vm_false_all_ignored, true, "skip_vm=False must allow transient 5xx on all 6 CVMFS mirrors");
  assert.equal(pyOut.desktop_404_skip_true, false, "skip_vm=True must NEVER suppress desktop-boot.json 404");
  assert.equal(pyOut.desktop_404_skip_false, true);
  assert.equal(pyOut.explicit_port_false, false);

  // Verify smoke-x11-browser.py & smoke-jupyter-kernel.py have no stale `_HTTP_5XX_RE` NameError
  const x11Src = readFileSync(resolve(process.cwd(), "scripts", "smoke-x11-browser.py"), "utf8");
  const jupSrc = readFileSync(resolve(process.cwd(), "scripts", "smoke-jupyter-kernel.py"), "utf8");
  assert.ok(!x11Src.includes("_HTTP_5XX_RE"), "smoke-x11-browser.py must use is_benign_cvmfs_mirror_5xx, not undefined _HTTP_5XX_RE");
  assert.ok(!jupSrc.includes("_HTTP_5XX_RE"), "smoke-jupyter-kernel.py must not reference undefined _HTTP_5XX_RE");
});

// ============================================================================
// Round 2 Regressions (from Dual Code Review Round 1)
// ============================================================================

test("Wave AG Round 2: built host precache manifest covers 100% of default-boot startup graphs (Desktop, Containers, NiiVue, Jupyter)", async () => {
  const distDir = resolve(process.cwd(), "dist");
  const manifestPath = resolve(distDir, "app-precache-manifest.json");
  if (existsSync(manifestPath)) {
    const manifestRaw = JSON.parse(readFileSync(manifestPath, "utf8"));
    const manifest = parseHostPrecacheManifest(manifestRaw);
    const byPath = new Map<string, string>();
    for (const f of manifest.files) {
      byPath.set(f.path, resolve(distDir, f.path));
    }

    for (const page of ["index.html", "containers.html", "niivue.html", "jupyter.html"]) {
      const htmlPath = byPath.get(page);
      assert.ok(htmlPath, `Manifest missing ${page}`);
      const html = readFileSync(htmlPath, "utf8");
      const pageUrl = `https://neurodesk.example/deploy/${page}`;
      const mode = resolveOfflineLaunchMode(pageUrl);
      const graph = await auditStartupAssetGraph(
        html,
        pageUrl,
        async (assetUrl) => {
          const u = new URL(assetUrl);
          const rel = u.pathname.replace(/^\/deploy\//, "");
          const disk = byPath.get(rel);
          if (!disk) return undefined;
          return /\.(?:mjs|js)$/i.test(rel) ? readFileSync(disk, "utf8") : "";
        },
        mode,
      );
      assert.ok(graph.required > 0, `Expected non-empty startup graph for ${page}`);
      assert.deepEqual(
        graph.missingUrls,
        [],
        `Default-boot startup graph for ${page} has assets missing from app-precache-manifest.json: ${graph.missingUrls.join(", ")}`,
      );
    }
  } else {
    // Pre-build CI fallback (dist/ not built yet; post-build check-bundles.mjs always audits real dist/):
    // Verify auditStartupAssetGraph walks multi-hop boot JS + WASM dependencies accurately.
    const synthAssets: Record<string, string> = {
      "assets/containers-entry.js": 'import("./containers-boot-12345678.js");',
      "assets/containers-boot-12345678.js": 'import("./runtime-boot-12345678.js"); import("./form-12345678.js");',
      "assets/runtime-boot-12345678.js": 'import "./sql-wasm-12345678.js"; import "./boot-12345678.js";',
      "assets/form-12345678.js": "export const form = 1;",
      "assets/sql-wasm-12345678.js": 'export default new URL("sql-wasm-12345678.wasm", import.meta.url).href;',
      "assets/sql-wasm-12345678.wasm": "",
      "assets/boot-12345678.js": 'export const k = new URL("unkernel-12345678.wasm", import.meta.url).href;',
      "assets/unkernel-12345678.wasm": "",
    };
    const html = '<script type="module" src="./assets/containers-entry.js"></script>';
    const pageUrl = "https://neurodesk.example/deploy/containers.html";
    const graph = await auditStartupAssetGraph(
      html,
      pageUrl,
      async (assetUrl) => synthAssets[new URL(assetUrl).pathname.replace(/^\/deploy\//, "")],
      resolveOfflineLaunchMode(pageUrl),
    );
    assert.equal(graph.required, 8);
    assert.deepEqual(graph.missingUrls, []);
  }
});

test("Wave AG Round 2: syncActiveLocalModelToSettings preserves full Jupyternaut provider config across consecutive switches", async () => {
  const providers: Array<Record<string, unknown>> = [
    {
      id: "prov-local-1",
      name: "Neurodesk Local",
      provider: BROWSER_LOCAL_PROVIDER_ID,
      model: BROWSER_LOCAL_MODELS[0],
      parameters: { temperature: 0.2 },
    },
    { id: "prov-openai", name: "OpenAI", provider: "openai", model: "gpt-4o" },
  ];
  // Match Jupyternaut 0.22.0 `settings-model.js:266-278` exact destructive replace semantics:
  // every key on `provider` (except `id`) missing/undefined in `updates` is DELETED!
  const fakeSettingsModel = {
    get providers() {
      return providers;
    },
    async updateProvider(id: string, updates: Record<string, unknown>) {
      const target = providers.find((p) => p.id === id);
      if (!target) return;
      Object.assign(target, updates);
      for (const key of Object.keys(target)) {
        if (key !== "id" && updates[key] === undefined) {
          delete target[key];
        }
      }
    },
  };

  assert.equal(await syncActiveLocalModelToSettings(fakeSettingsModel, BROWSER_LOCAL_MODELS[2]), 1);
  assert.equal(providers[0].model, BROWSER_LOCAL_MODELS[2]);
  assert.equal(providers[0].provider, BROWSER_LOCAL_PROVIDER_ID);
  assert.equal(providers[0].name, "Neurodesk Local");
  assert.deepEqual(providers[0].parameters, { temperature: 0.2 });
  assert.equal(providers[1].model, "gpt-4o");

  // Second consecutive switch MUST still match `provider` and update cleanly!
  assert.equal(await syncActiveLocalModelToSettings(fakeSettingsModel, BROWSER_LOCAL_MODELS[1]), 1);
  assert.equal(providers[0].model, BROWSER_LOCAL_MODELS[1]);
  assert.equal(providers[0].name, "Neurodesk Local");
  assert.deepEqual(providers[0].parameters, { temperature: 0.2 });
});

test("Wave AG Round 2: atlas discovery ignores parent folder names, anatomical/T2starw/probseg scans, and subject-scoped segmentations while matching aparc+aseg", async () => {
  const tree: Record<string, Array<{ name: string; path: string; dir: boolean }>> = {
    "atlas-study": [
      { name: "sub-01", path: "atlas-study/sub-01", dir: true },
      { name: "atlases", path: "atlas-study/atlases", dir: true },
    ],
    "atlas-study/sub-01": [
      { name: "sub-01_T1w.nii.gz", path: "atlas-study/sub-01/sub-01_T1w.nii.gz", dir: false },
      { name: "sub-01_atlas_T1w.nii.gz", path: "atlas-study/sub-01/sub-01_atlas_T1w.nii.gz", dir: false },
      { name: "sub-01_dseg.nii.gz", path: "atlas-study/sub-01/sub-01_dseg.nii.gz", dir: false },
    ],
    "atlas-study/atlases": [
      { name: "template_T1w.nii.gz", path: "atlas-study/atlases/template_T1w.nii.gz", dir: false },
      { name: "atlas-study_T2starw.nii.gz", path: "atlas-study/atlases/atlas-study_T2starw.nii.gz", dir: false },
      { name: "atlas-MNI_probseg.nii.gz", path: "atlas-study/atlases/atlas-MNI_probseg.nii.gz", dir: false },
      { name: "aparc+aseg.nii.gz", path: "atlas-study/atlases/aparc+aseg.nii.gz", dir: false },
      { name: "mni_schaefer_dseg.nii.gz", path: "atlas-study/atlases/mni_schaefer_dseg.nii.gz", dir: false },
    ],
  };

  const shared = await discoverAtlasCandidates(async (dir) => tree[dir] ?? [], "atlas-study");
  assert.deepEqual(shared, [
    "atlas-study/atlases/aparc+aseg.nii.gz",
    "atlas-study/atlases/mni_schaefer_dseg.nii.gz",
  ]);

  const withSubject = await discoverAtlasCandidates(async (dir) => tree[dir] ?? [], "atlas-study", 3, {
    includeSubjectScoped: true,
  });
  assert.deepEqual(withSubject, [
    "atlas-study/atlases/aparc+aseg.nii.gz",
    "atlas-study/atlases/mni_schaefer_dseg.nii.gz",
    "atlas-study/sub-01/sub-01_dseg.nii.gz",
  ]);
});

test("Wave AG Round 2: cohort volumetry collapses repeated acquisitions per subject, detects n=4 outliers, and parses quoted TSV labels in Python", async () => {
  const tree: Record<string, Array<{ name: string; path: string; dir: boolean }>> = {
    cohort: [
      { name: "sub-01", path: "cohort/sub-01", dir: true },
      { name: "sub-02", path: "cohort/sub-02", dir: true },
      { name: "sub-03", path: "cohort/sub-03", dir: true },
      { name: "sub-04", path: "cohort/sub-04", dir: true },
    ],
    "cohort/sub-01": [
      { name: "sub-01_run-01_T1w.nii.gz", path: "cohort/sub-01/sub-01_run-01_T1w.nii.gz", dir: false },
      { name: "sub-01_run-02_T1w.nii.gz", path: "cohort/sub-01/sub-01_run-02_T1w.nii.gz", dir: false },
    ],
    "cohort/sub-02": [{ name: "sub-02_T1w.nii.gz", path: "cohort/sub-02/sub-02_T1w.nii.gz", dir: false }],
    "cohort/sub-03": [{ name: "sub-03_T1w.nii.gz", path: "cohort/sub-03/sub-03_T1w.nii.gz", dir: false }],
    "cohort/sub-04": [{ name: "sub-04_T1w.nii.gz", path: "cohort/sub-04/sub-04_T1w.nii.gz", dir: false }],
  };
  const volByScan: Record<string, number> = {
    "cohort/sub-01/sub-01_run-01_T1w.nii.gz": 990,
    "cohort/sub-01/sub-01_run-02_T1w.nii.gz": 1010, // sub-01 subject mean = 1000
    "cohort/sub-02/sub-02_T1w.nii.gz": 1002,
    "cohort/sub-03/sub-03_T1w.nii.gz": 998,
    "cohort/sub-04/sub-04_T1w.nii.gz": 2500, // clear outlier even at n = 4!
  };

  const res = await runBatchAtlasVolumetry(
    {
      listDir: async (dir) => tree[dir] ?? [],
      runAtlasVolumetry: async ({ volumePath, labelPath }) => ({
        volumePath,
        labelPath,
        result: {
          labelCount: 1,
          totalLabeledVoxels: 100,
          totalLabeledVolumeMl: volByScan[volumePath] / 1000,
          voxelVolumeMm3: 8,
          gridMatched: true,
          usedWorldAffine: false,
          truncated: false,
          rows: [
            {
              labelId: 1,
              name: '"Quoted"_ROI',
              voxelCount: 100,
              volumeMm3: volByScan[volumePath],
              volumeMl: volByScan[volumePath] / 1000,
              mean: 100,
              std: 5,
              median: 100,
              min: 80,
              max: 120,
            },
          ],
        },
      }),
    },
    { root: "cohort", atlasPath: "atlases/shared_dseg.nii.gz" },
  );

  assert.equal(res.groupSummary.length, 1);
  assert.equal(res.groupSummary[0].subjectCount, 4, "Repeated runs for sub-01 must count as 1 distinct subject");
  assert.equal(res.groupSummary[0].scanCount, 5);
  assert.equal(res.groupSummary[0].meanVolumeMm3, (1000 + 1002 + 998 + 2500) / 4);
  assert.deepEqual(res.groupSummary[0].outlierSubjects, ["sub-04"]);

  // Execute the generated Python notebook code against the real long TSV with a quote-prefixed ROI label
  const longTsv = formatCohortVolumetryLongTsv(res);
  const nb = JSON.parse(
    buildCohortVolumetryNotebook({
      longTsvPath: "cohort_volumetry.tsv",
      wideTsvPath: "cohort_volumetry_wide.tsv",
      atlasPath: "atlases/shared_dseg.nii.gz",
      scannedSubjects: res.scannedSubjects,
      roiCount: 1,
    }),
  ) as { cells: Array<{ source: string[] }> };
  const pyCode = nb.cells[1].source.join("");
  const pyRunner = `
import os, tempfile
tsv = ${JSON.stringify(longTsv)}
code = ${JSON.stringify(pyCode)}
with tempfile.TemporaryDirectory() as d:
    p = os.path.join(d, "cohort_volumetry.tsv")
    with open(p, "w", encoding="utf-8") as f:
        f.write(tsv)
    os.chdir(d)
    exec(compile(code, "<nb>", "exec"), {})
`;
  const stdout = execFileSync("python3", ["-c", pyRunner], { encoding: "utf8", timeout: 10_000 });
  assert.ok(stdout.includes("Loaded 5 row(s) across 1 ROI(s):"), `Quoted label broke Python TSV parsing: ${stdout}`);
  assert.ok(stdout.includes('("Quoted"_ROI): n_subjects=4'), `Expected unescaped label and n_subjects=4: ${stdout}`);
  assert.ok(stdout.includes("outliers=['sub-04']"), `Expected sub-04 outlier in notebook output: ${stdout}`);
});

test("Wave AG Round 2: precache does not publish when aborted during final progress or while opening pointer cache", async () => {
  // 1) In-memory host precache abort during `cs.open(activeCacheName)` — works with ZERO disk build artifacts!
  const baseHref = "https://neurodesk.example/app/containers.html";
  const hostFiles = [
    { path: "index.html", body: "<html>i</html>", ct: "text/html" },
    { path: "containers.html", body: "<html>c</html>", ct: "text/html" },
    { path: "niivue.html", body: "<html>n</html>", ct: "text/html" },
    { path: "jupyter.html", body: "<html>j</html>", ct: "text/html" },
  ];
  const manifest = {
    schemaVersion: 1,
    version: "abort-v1",
    totalBytes: hostFiles.reduce((s, f) => s + Buffer.byteLength(f.body), 0),
    files: hostFiles.map((f) => ({
      path: f.path,
      bytes: Buffer.byteLength(f.body),
      sha256: sha256Hex(Buffer.from(f.body)),
    })),
  };
  const byUrl = new Map<string, { body: string; ct: string }>([
    [new URL("./app-precache-manifest.json", baseHref).href, { body: JSON.stringify(manifest), ct: "application/json" }],
    ...hostFiles.map((f): [string, { body: string; ct: string }] => [
      new URL(`./${f.path}`, baseHref).href,
      { body: f.body, ct: f.ct },
    ]),
  ]);
  const hostFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const hit = byUrl.get(url);
    if (!hit) return new Response("404", { status: 404 });
    return new Response(hit.body, {
      status: 200,
      headers: { "Content-Type": hit.ct, "Content-Length": String(Buffer.byteLength(hit.body)) },
    });
  }) as typeof fetch;

  const acOpen = new AbortController();
  const { cs: baseCs } = makeMemoryCacheStorage();
  const abortingCs = {
    has: (name: string) => baseCs.has(name),
    delete: (name: string) => baseCs.delete(name),
    keys: () => baseCs.keys(),
    open: async (name: string) => {
      const c = await baseCs.open(name);
      if (name === "neurodesk-host-shell-active-v1") {
        acOpen.abort();
      }
      return c;
    },
  } as unknown as CacheStorage;

  await assert.rejects(
    cacheHostAppShells({ baseHref, cacheStorage: abortingCs, fetchImpl: hostFetch, signal: acOpen.signal }),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
  );
  assert.equal(
    (await auditHostShellCache(baseHref, baseCs)).complete,
    false,
    "Aborting while opening pointer cache MUST NOT publish generation",
  );

  // 2) When Transformers vendor files are staged, also verify cacheLocalAiRuntime abort from final onProgress
  const vendorDir = resolve(process.cwd(), "public", "jupyter", "vendor", "transformers");
  if (LOCAL_AI_RUNTIME_FILES.every((f) => existsSync(resolve(vendorDir, f.name)))) {
    const rtHref = "https://neurodesk.example/app/jupyter.html";
    const { cs } = makeMemoryCacheStorage();
    const realFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const name = url.split("/").pop()!;
      const raw = readFileSync(resolve(vendorDir, name));
      return new Response(raw, {
        status: 200,
        headers: {
          "Content-Type": name.endsWith(".wasm") ? "application/wasm" : "application/javascript",
          "Content-Length": String(raw.byteLength),
        },
      });
    }) as typeof fetch;

    const ac = new AbortController();
    await assert.rejects(
      cacheLocalAiRuntime({
        baseHref: rtHref,
        cacheStorage: cs,
        fetchImpl: realFetch,
        signal: ac.signal,
        onProgress: (done, total) => {
          if (done === total) ac.abort();
        },
      }),
      (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    );
    const audit = await auditLocalAiRuntimeCache(rtHref, cs);
    assert.equal(audit.complete, false, "Aborted runtime cache must NOT publish a verified generation");
  }
});

test("Wave AG Round 3: non-BIDS cohorts preserve distinct subjects per folder and fallback NIfTI encoder preserves oblique affine + xform code", async () => {
  // 1) Non-BIDS layout `cohort/s01/T1.nii.gz`..`cohort/s05/T1.nii.gz` MUST remain 5 distinct subjects!
  const tree: Record<string, Array<{ name: string; path: string; dir: boolean }>> = {
    cohort: ["s01", "s02", "s03", "s04", "s05"].map((s) => ({ name: s, path: `cohort/${s}`, dir: true })),
  };
  const vols: Record<string, number> = {
    "cohort/s01/T1.nii.gz": 1000,
    "cohort/s02/T1.nii.gz": 1010,
    "cohort/s03/T1.nii.gz": 990,
    "cohort/s04/T1.nii.gz": 1005,
    "cohort/s05/T1.nii.gz": 3000,
  };
  for (const s of ["s01", "s02", "s03", "s04", "s05"]) {
    tree[`cohort/${s}`] = [{ name: "T1.nii.gz", path: `cohort/${s}/T1.nii.gz`, dir: false }];
  }
  const res = await runBatchAtlasVolumetry(
    {
      listDir: async (dir) => tree[dir] ?? [],
      runAtlasVolumetry: async ({ volumePath, labelPath }) => ({
        volumePath,
        labelPath,
        result: {
          labelCount: 1,
          totalLabeledVoxels: 100,
          totalLabeledVolumeMl: vols[volumePath] / 1000,
          voxelVolumeMm3: 8,
          gridMatched: true,
          usedWorldAffine: false,
          truncated: false,
          rows: [
            {
              labelId: 1,
              name: "Cortex",
              voxelCount: 100,
              volumeMm3: vols[volumePath],
              volumeMl: vols[volumePath] / 1000,
              mean: 50,
              std: 2,
              median: 50,
              min: 40,
              max: 60,
            },
          ],
        },
      }),
    },
    { root: "cohort", atlasPath: "atlases/aparc+aseg.nii.gz" },
  );
  assert.equal(res.groupSummary[0].subjectCount, 5);
  assert.equal(res.groupSummary[0].scanCount, 5);
  assert.deepEqual(res.groupSummary[0].outlierSubjects, ["s05/T1"]);

  // 2) Fallback NIfTI-1 encoder preserves full oblique 3x4 affine rotation/translation + sform_code
  const obliqueAffine = [
    [0, -2, 0, 12.5],
    [2, 0, 0, -24.25],
    [0, 0, 3, 7.75],
    [0, 0, 0, 1],
  ];
  const encoded = encodeNifti1Float32Volume({
    data: new Float32Array(8).fill(1),
    nx: 2,
    ny: 2,
    nz: 2,
    fallbackHdr: {
      dims: [3, 2, 2, 2],
      pixDims: [1, 2, 2, 3],
      xyzt_units: 2,
      sform_code: 4,
      qform_code: 0,
      affine: obliqueAffine,
    },
  });
  const decoded = decodeNifti1Volume(encoded.bytes);
  assert.equal(decoded.xformCode, 4);
  assert.ok(decoded.affineMm);
  assert.equal(decoded.affineMm[1], -2);
  assert.equal(decoded.affineMm[3], 12.5);
  assert.equal(decoded.affineMm[4], 2);
  assert.equal(decoded.affineMm[7], -24.25);
  assert.equal(decoded.affineMm[10], 3);
  assert.equal(decoded.affineMm[11], 7.75);
});

test("Wave AG Round 2: neurodesk_volume_math rejects non-numeric string thresholds instead of silently dropping them", async () => {
  let called = false;
  const fakeBridge = {
    runVolumeMath: async () => {
      called = true;
      throw new Error("should not be reached");
    },
  } as unknown as NeurodeskBridge;
  const tools = createNeurodeskAiTools({
    getBridge: () => fakeBridge,
    executeCommand: async () => ({}),
  });
  const mathTool = tools.find((t) => t.name === "neurodesk_volume_math")!;
  const res = (await mathTool.tool.execute({
    op: "binarize",
    inputPath: "t1.nii.gz",
    minThreshold: "100",
  })) as { success: boolean; error?: string };
  assert.equal(res.success, false);
  assert.match(res.error ?? "", /minThreshold must be a finite number/i);
  assert.equal(called, false);
});

test("Wave AG Round 4: .mha zero-xform fallback writes positive sform_code, batch volumetry skips alternate atlases, and jupyter.html startup audit follows host-main", async () => {
  // 1) Non-NIfTI `.mha` loaded via NiiVue has valid rotated/translated affine + sform_code=0, qform_code=0
  const mhaAffine = [
    [0, 1.5, 0, -10.5],
    [-1.5, 0, 0, 22.0],
    [0, 0, 2.0, 5.25],
    [0, 0, 0, 1],
  ];
  const mhaEncoded = encodeNifti1Float32Volume({
    data: new Float32Array(8).fill(2),
    nx: 2,
    ny: 2,
    nz: 2,
    fallbackHdr: {
      dims: [3, 2, 2, 2],
      pixDims: [1, 1.5, 1.5, 2],
      xyzt_units: 2,
      sform_code: 0,
      qform_code: 0,
      affine: mhaAffine,
    },
  });
  const mhaDecoded = decodeNifti1Volume(mhaEncoded.bytes);
  assert.equal(mhaDecoded.xformCode, 1, "Fallback encoder must write positive sform_code for valid affine");
  assert.ok(mhaDecoded.affineMm);
  assert.equal(mhaDecoded.affineMm[1], 1.5);
  assert.equal(mhaDecoded.affineMm[3], -10.5);
  assert.equal(mhaDecoded.affineMm[4], -1.5);
  assert.equal(mhaDecoded.affineMm[7], 22.0);
  assert.equal(mhaDecoded.affineMm[10], 2.0);
  assert.equal(mhaDecoded.affineMm[11], 5.25);

  // 2) Batch volumetry with blank suffixFilter skips alternate atlases like wmparc.nii.gz
  const tree: Record<string, Array<{ name: string; path: string; dir: boolean }>> = {
    study: [
      { name: "aparc+aseg.nii.gz", path: "study/aparc+aseg.nii.gz", dir: false },
      { name: "wmparc.nii.gz", path: "study/wmparc.nii.gz", dir: false },
      { name: "sub-01_T1w.nii.gz", path: "study/sub-01_T1w.nii.gz", dir: false },
      { name: "sub-02_T1w.nii.gz", path: "study/sub-02_T1w.nii.gz", dir: false },
    ],
  };
  const scanned: string[] = [];
  const batchRes = await runBatchAtlasVolumetry(
    {
      listDir: async (dir) => tree[dir] ?? [],
      runAtlasVolumetry: async ({ volumePath, labelPath }) => {
        scanned.push(volumePath);
        return {
          volumePath,
          labelPath,
          result: {
            labelCount: 1,
            totalLabeledVoxels: 10,
            totalLabeledVolumeMl: 0.08,
            voxelVolumeMm3: 8,
            gridMatched: true,
            usedWorldAffine: false,
            truncated: false,
            rows: [
              {
                labelId: 1,
                name: "ROI1",
                voxelCount: 10,
                volumeMm3: 80,
                volumeMl: 0.08,
                mean: 100,
                std: 1,
                median: 100,
                min: 98,
                max: 102,
              },
            ],
          },
        };
      },
    },
    { root: "study", atlasPath: "study/aparc+aseg.nii.gz" },
  );
  assert.deepEqual(scanned, ["study/sub-01_T1w.nii.gz", "study/sub-02_T1w.nii.gz"]);
  assert.equal(batchRes.groupSummary[0].subjectCount, 2);

  // 3) jupyter.html startup audit follows dynamic `host-main-*.js` and detects when it is missing
  const jHtml = '<script type="module" src="./assets/jupyter-12345678.js"></script>';
  const jUrl = "https://neurodesk.example/deploy/jupyter.html";
  const jGraphMissing = await auditStartupAssetGraph(
    jHtml,
    jUrl,
    async (u) => {
      const rel = new URL(u).pathname.replace(/^\/deploy\//, "");
      if (rel === "assets/jupyter-12345678.js") return 'import("./host-main-87654321.js");';
      return undefined;
    },
    resolveOfflineLaunchMode(jUrl),
  );
  assert.deepEqual(jGraphMissing.missingUrls, ["https://neurodesk.example/deploy/assets/host-main-87654321.js"]);
});

test("Wave AG Round 5: unrelated delayed overlay attachment cancels in-flight Volume Math before write, while self-overlay attach succeeds", async () => {
  const miniDom = installMiniDom();
  try {
    const state = createNiivueViewState();
    state.ready = true;
    const bgBytes = makeNifti1Float32([4, 4, 4], (x) => (x + 1) * 30);
    const bgVol = {
      id: "bg-1",
      name: "t1.nii.gz",
      hdr: { dims: [3, 4, 4, 4], pixDims: [1, 2, 2, 2], xyzt_units: 2, sform_code: 4 },
      img: new Float32Array(64).fill(100),
    };
    const volumes: Array<Record<string, unknown>> = [bgVol];
    state.volumeWorkspacePaths.set("bg-1", "t1.nii.gz");

    const nv = {
      volumes,
      getFrame4D: () => 0,
      setSliceType: () => {},
      setColormap: () => {},
      setOpacity: () => {},
      updateGLVolume: () => {},
      saveScene: () => {},
      async addVolumeFromUrl(spec: { name: string }) {
        const added = { id: `ov-${volumes.length}`, name: spec.name };
        volumes.push(added);
        return added;
      },
      removeVolume(v: unknown) {
        const idx = volumes.indexOf(v as Record<string, unknown>);
        if (idx >= 0) volumes.splice(idx, 1);
      },
    };

    const mk = (tag: string) => new MiniElement(tag) as unknown as HTMLElement;
    const dom = {
      bannerEl: mk("div") as unknown as HTMLDivElement,
      sliceSelect: mk("select") as unknown as HTMLSelectElement,
      layerSelect: mk("select") as unknown as HTMLSelectElement,
      visBtn: mk("button") as unknown as HTMLButtonElement,
      cmapSelect: mk("select") as unknown as HTMLSelectElement,
      opacityInput: mk("input") as unknown as HTMLInputElement,
      minInput: mk("input") as unknown as HTMLInputElement,
      maxInput: mk("input") as unknown as HTMLInputElement,
      frameWrap: mk("label") as unknown as HTMLLabelElement,
      frameInput: mk("input") as unknown as HTMLInputElement,
      frameLabel: mk("span") as unknown as HTMLSpanElement,
      plot4dBtn: mk("button") as unknown as HTMLButtonElement,
    };

    let mathSection: ReturnType<typeof createVolumeMathSection> | undefined;
    const writtenPaths: string[] = [];
    const uniqueGate = {
      release: undefined as (() => void) | undefined,
      reset() {
        this.release = undefined;
      },
      fire() {
        this.release?.();
      },
    };
    let blockUnique = false;

    const layerControls = createLayerControls({
      nv: nv as unknown as Parameters<typeof createLayerControls>[0]["nv"],
      spec: { volumes: [{ path: "t1.nii.gz" }] },
      io: {},
      dom,
      state,
      layerResolver: {
        resolveLayer: async (layer) => ({
          url: `blob:${layer.path ?? "ov"}`,
          name: layer.path ?? "ov.nii.gz",
          rawBytes: bgBytes,
        }),
        revokeUrl: () => {},
      },
      getLastClustersVolumeId: () => undefined,
      resetClustersUi: () => {},
      updateAnalysisVisibility: () => {},
      refreshRoiStatsPanel: () => {},
      refreshTimeSeriesPanel: () => {},
      onOverlayAttached: (opts) => {
        if (!opts?.skipMathReset) {
          mathSection?.reset();
        }
      },
      emitStateChange: () => {},
    });

    mathSection = createVolumeMathSection({
      nv: nv as unknown as Parameters<typeof createVolumeMathSection>[0]["nv"],
      io: {
        readFile: async () => bgBytes,
        uniquePath: async (dir, name) => {
          if (blockUnique) {
            await new Promise<void>((r) => {
              uniqueGate.release = r;
            });
          }
          return `${dir}/${name}`;
        },
        writeFile: async (path) => {
          writtenPaths.push(path);
        },
      },
      dom,
      state,
      targetOverlayIndex: () => 1,
      addOverlay: async (layer, opts) => {
        if (!opts?.skipMathReset) mathSection?.reset();
        return layerControls.addOverlay(layer, opts);
      },
      emitStateChange: () => {},
    });

    // 1) Delayed unrelated overlay (e.g. Quick Op / Cluster Mask) attaches while Volume Math awaits uniquePath
    blockUnique = true;
    const mathPromise = mathSection.runVolumeMath({ op: "binarize", minThreshold: 60, addAsOverlay: true });
    for (let i = 0; i < 20 && !uniqueGate.release; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(uniqueGate.release, "Expected math run to pause inside uniquePath");
    // Unrelated overlay finishes and attaches through layerControls.addOverlay (no skipMathReset)
    await layerControls.addOverlay({ path: "derivatives/quickop_otsu.nii.gz" });
    uniqueGate.fire();
    await assert.rejects(mathPromise, (err: unknown) => err instanceof DOMException && err.name === "AbortError");
    assert.deepEqual(writtenPaths, [], "Cancelled math run must NOT write output after unrelated overlay attaches");
    assert.equal(volumes.length, 2, "Only background + unrelated overlay should be present");

    // 2) Same-turn microtask race: NiiVue pushes an unrelated overlay onto nv.volumes BEFORE
    //    onOverlayAttached fires while uniquePath resolves in the same turn.
    uniqueGate.reset();
    blockUnique = true;
    const racePromise = mathSection.runVolumeMath({ op: "binarize", minThreshold: 60, addAsOverlay: true });
    for (let i = 0; i < 20 && !uniqueGate.release; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(uniqueGate.release, "Expected second math run to pause inside uniquePath");
    // Simulate nv.addVolumeFromUrl mutating nv.volumes synchronously BEFORE onOverlayAttached runs:
    volumes.push({ id: "ov-same-turn", name: "cluster_mask.nii.gz" });
    uniqueGate.fire();
    await assert.rejects(racePromise, (err: unknown) => err instanceof DOMException && err.name === "AbortError");
    assert.deepEqual(
      writtenPaths,
      [],
      "Same-turn overlay mutation must abort Volume Math BEFORE calling writer",
    );
    assert.equal(volumes.length, 3);

    // 3) Undisturbed Volume Math run attaches its OWN preview overlay (`skipMathReset: true`) without cancelling itself
    blockUnique = false;
    const okRes = await mathSection.runVolumeMath({ op: "binarize", minThreshold: 60, addAsOverlay: true });
    assert.equal(okRes.addedAsOverlay, true);
    assert.equal(writtenPaths.length, 1);
    assert.equal(volumes.length, 4);

    // 4) Production `createOverlaySyncHooks` + `createLayerControls` + `createRegQcSection` wiring check:
    //    - First cluster-mask preview on a single-volume scene reveals comparison controls (`regQc.syncControls()`).
    //    - Delayed Volume Math preview attaching after user switches to Checkerboard preserves Checkerboard + selectedLayer.
    //    - Cluster-mask preview cancels in-flight Volume Math while preserving active Checkerboard mode.
    //    - Delayed Quick Op attaching while Blink is active preserves Blink + selectedLayer.
    const regState = createNiivueViewState();
    regState.ready = true;
    regState.selectedLayer = 0;
    const regVols: Array<Record<string, unknown>> = [
      { id: "r-bg", name: "t1.nii.gz", opacity: 1, hdr: { dims: [3, 4, 4, 4], pixDims: [1, 2, 2, 2], xyzt_units: 2, sform_code: 4 }, img: new Float32Array(64).fill(100) },
    ];
    regState.volumeWorkspacePaths.set("r-bg", "t1.nii.gz");
    const regNv = {
      volumes: regVols,
      scene: {},
      gl: null,
      getFrame4D: () => 0,
      setSliceType: () => {},
      setColormap: () => {},
      setOpacity: (idx: number, op: number) => {
        if (regVols[idx]) regVols[idx].opacity = op;
      },
      updateGLVolume: () => {},
      drawScene: () => {},
      saveScene: () => {},
      refreshLayers: () => {},
      async addVolumeFromUrl(spec: { name: string }) {
        const added = {
          id: `r-ov-${regVols.length}`,
          name: spec.name,
          opacity: 0.6,
          hdr: { dims: [3, 4, 4, 4], pixDims: [1, 2, 2, 2], xyzt_units: 2, sform_code: 4 },
          img: new Float32Array(64).fill(80),
        };
        regVols.push(added);
        return added;
      },
      removeVolume(v: unknown) {
        const idx = regVols.indexOf(v as Record<string, unknown>);
        if (idx >= 0) regVols.splice(idx, 1);
      },
    };
    const regDom = {
      ...dom,
      canvas: mk("canvas") as unknown as HTMLCanvasElement,
    };
    const regGate = {
      release: undefined as (() => void) | undefined,
      reset() {
        this.release = undefined;
      },
      fire() {
        this.release?.();
      },
    };
    const regWrites: string[] = [];
    const quickOpGate = {
      release: undefined as (() => void) | undefined,
      fire() {
        this.release?.();
      },
    };
    let regQc: ReturnType<typeof createRegQcSection> | undefined;
    let regLayers: ReturnType<typeof createLayerControls> | undefined;
    const prodHooks = createOverlaySyncHooks({
      getRegQc: () => regQc!,
      addOverlayRaw: (layer, opts) => regLayers!.addOverlay(layer, opts),
    });
    regLayers = createLayerControls({
      nv: regNv as unknown as Parameters<typeof createLayerControls>[0]["nv"],
      spec: { volumes: [{ path: "t1.nii.gz" }] },
      io: {
        runNiimathQuickOp: async () => {
          await new Promise<void>((r) => {
            quickOpGate.release = r;
          });
          return { op: "otsuMask", inputPath: "t1.nii.gz", outputPath: "derivatives/q_otsu.nii.gz", bytes: 512, colormap: "green", opacity: 0.5 };
        },
      },
      dom: regDom,
      state: regState,
      layerResolver: {
        resolveLayer: async (layer) => ({
          url: `blob:${layer.path ?? "ov"}`,
          name: layer.path ?? "ov.nii.gz",
          rawBytes: bgBytes,
        }),
        revokeUrl: () => {},
      },
      getLastClustersVolumeId: () => undefined,
      resetClustersUi: () => {},
      updateAnalysisVisibility: () => {},
      refreshRoiStatsPanel: () => {},
      refreshTimeSeriesPanel: () => {},
      shouldPreserveSelectedLayer: prodHooks.shouldPreserveSelectedLayer,
      onOverlayAttached: prodHooks.onOverlayAttached,
      emitStateChange: () => {},
    });
    regQc = createRegQcSection({
      nv: regNv as unknown as Parameters<typeof createRegQcSection>[0]["nv"],
      io: {
        readFile: async () => bgBytes,
        uniquePath: async (dir, name) => {
          await new Promise<void>((r) => {
            regGate.release = r;
          });
          return `${dir}/${name}`;
        },
        writeFile: async (p) => {
          regWrites.push(p);
        },
      },
      dom: regDom,
      state: regState,
      addOverlay: prodHooks.addOverlayAndSync,
      emitStateChange: () => {},
    });

    try {
      // (a) Single-volume scene: comparison controls start hidden; first cluster mask preview reveals them via onOverlayAttached!
      regQc.syncControls();
      const compareWrap = (regQc.element as unknown as MiniElement).children.find(
        (c) => c.dataset?.testid === "nv-regqc-compare",
      );
      assert.ok(compareWrap, "Expected nv-regqc-compare element in RegQC bar");
      assert.equal(compareWrap.hidden, true, "Comparison controls should start hidden with only 1 volume");
      await regLayers.addOverlay({ path: "derivatives/first_cluster_mask.nii.gz" }, { preserveSelectedLayer: true });
      assert.equal(
        compareWrap.hidden,
        false,
        "First cluster-mask preview must reveal RegQC comparison controls via production onOverlayAttached",
      );
      regState.selectedLayer = 1;

      // (b) Compute Atlas Volumetry on layer 1, start delayed Volume Math in Blend, switch to Checkerboard
      //     while uniquePath is pending: preview attaches, Checkerboard + selectedLayer=1 + volumetry survive!
      const initialVolu = await regQc.computeAtlasVolumetry();
      assert.ok(initialVolu && initialVolu.labelCount > 0, "Expected Atlas Volumetry to populate before Volume Math");
      assert.ok(regQc.getLastVolumetry(), "Expected getLastVolumetry() to be populated");
      regQc.setRegQcMode("blend");
      regGate.reset();
      const delayedMath = regQc.runVolumeMath({ op: "binarize", minThreshold: 60, addAsOverlay: true });
      for (let i = 0; i < 20 && !regGate.release; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(regGate.release);
      regQc.setRegQcMode("checkerboard");
      assert.equal(regQc.getMode(), "checkerboard");
      regGate.fire();
      const delayedRes = await delayedMath;
      assert.equal(delayedRes.addedAsOverlay, true);
      assert.equal(regQc.getMode(), "checkerboard", "Delayed Volume Math preview must NOT reset active Checkerboard comparison");
      assert.equal(regState.selectedLayer, 1, "Delayed Volume Math preview must preserve selected comparison layer during Checkerboard");
      assert.ok(
        regQc.getLastVolumetry(),
        "Preserving selected layer during active comparison must keep existing Atlas Volumetry table",
      );

      // (b2) In Blend mode, attaching a Volume Math preview changes selectedLayer to the new preview and MUST clear
      //      the stale Atlas Volumetry table from the previous overlay!
      regQc.setRegQcMode("blend");
      regGate.reset();
      const blendMath = regQc.runVolumeMath({ op: "binarize", minThreshold: 60, addAsOverlay: true });
      for (let i = 0; i < 20 && !regGate.release; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(regGate.release);
      regGate.fire();
      const blendRes = await blendMath;
      assert.equal(blendRes.addedAsOverlay, true);
      assert.equal(regState.selectedLayer, regVols.length - 1, "Blend mode preview must become selected layer");
      assert.equal(
        regQc.getLastVolumetry(),
        undefined,
        "Changing selected overlay to Volume Math preview MUST clear stale Atlas Volumetry results",
      );
      regState.selectedLayer = 1;

      // (c) Cluster-mask preview cancels in-flight Volume Math while preserving active Checkerboard mode
      regQc.setRegQcMode("checkerboard");
      regWrites.length = 0;
      regGate.reset();
      const inFlightMath = regQc.runVolumeMath({ op: "binarize", minThreshold: 60, addAsOverlay: true });
      for (let i = 0; i < 20 && !regGate.release; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(regGate.release);
      await regLayers.addOverlay({ path: "derivatives/cluster_mask.nii.gz" }, { preserveSelectedLayer: true });
      regGate.fire();
      await assert.rejects(inFlightMath, (err: unknown) => err instanceof DOMException && err.name === "AbortError");
      assert.deepEqual(regWrites, [], "Cluster preview must cancel in-flight Volume Math before write");
      assert.equal(regQc.getMode(), "checkerboard", "Cluster preview must preserve active Checkerboard comparison");
      assert.equal(regState.selectedLayer, 1, "Cluster preview must preserve selected comparison layer");

      // (d) Delayed Quick Op started in Blend, user switches to Blink during WASM execution, then Quick Op attaches
      regQc.setRegQcMode("blend");
      const quickPromise = regLayers.runQuickOp("otsuMask");
      for (let i = 0; i < 20 && !quickOpGate.release; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(quickOpGate.release);
      regQc.setRegQcMode("blink");
      assert.equal(regQc.getMode(), "blink");
      assert.equal(regState.selectedLayer, 1);
      quickOpGate.fire();
      await quickPromise;
      assert.equal(regQc.getMode(), "blink", "Delayed Quick Op must preserve active Blink mode");
      assert.equal(
        regState.selectedLayer,
        1,
        "Delayed Quick Op attaching during active comparison must preserve selected comparison layer",
      );
    } finally {
      regQc.dispose();
    }
  } finally {
    miniDom.restore();
  }
});
