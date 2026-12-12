import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
import { computeVolumeMathNiftiBytes } from "../../src/niivue/volume-math.ts";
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

  // Test atomic runtime caching & tamper rejection using real digest verification over synthetic responses?
  // Because LOCAL_AI_RUNTIME_FILES checks exact real SHA-256 & byte lengths of the 6 vendored files
  // staged in public/jupyter/vendor/transformers/, serve directly from disk if built!
  const vendorDir = resolve(process.cwd(), "public", "jupyter", "vendor", "transformers");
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
});

// ============================================================================
// Round 2 Regressions (from Dual Code Review Round 1)
// ============================================================================

test("Wave AG Round 2: built host precache manifest covers 100% of default-boot startup graphs (Desktop, Containers, NiiVue, Jupyter)", async () => {
  const distDir = resolve(process.cwd(), "dist");
  const manifestRaw = JSON.parse(readFileSync(resolve(distDir, "app-precache-manifest.json"), "utf8"));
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
});

test("Wave AG Round 2: syncActiveLocalModelToSettings updates IAISettingsModel local providers and ignores remote providers", async () => {
  const providers = [
    { id: "prov-local-1", provider: BROWSER_LOCAL_PROVIDER_ID, model: BROWSER_LOCAL_MODELS[0] },
    { id: "prov-openai", provider: "openai", model: "gpt-4o" },
  ];
  const calls: Array<{ id: string; model: string }> = [];
  const fakeSettingsModel = {
    get providers() {
      return providers;
    },
    async updateProvider(id: string, updates: { model: string }) {
      const target = providers.find((p) => p.id === id);
      if (target) target.model = updates.model;
      calls.push({ id, model: updates.model });
    },
  };

  const updated = await syncActiveLocalModelToSettings(fakeSettingsModel, BROWSER_LOCAL_MODELS[2]);
  assert.equal(updated, 1);
  assert.deepEqual(calls, [{ id: "prov-local-1", model: BROWSER_LOCAL_MODELS[2] }]);
  assert.equal(providers[0].model, BROWSER_LOCAL_MODELS[2]);
  assert.equal(providers[1].model, "gpt-4o");
});

test("Wave AG Round 2: atlas discovery ignores parent folder names, anatomical scans, and subject-scoped segmentations", async () => {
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
      { name: "mni_schaefer_dseg.nii.gz", path: "atlas-study/atlases/mni_schaefer_dseg.nii.gz", dir: false },
    ],
  };

  const shared = await discoverAtlasCandidates(async (dir) => tree[dir] ?? [], "atlas-study");
  assert.deepEqual(shared, ["atlas-study/atlases/mni_schaefer_dseg.nii.gz"]);

  const withSubject = await discoverAtlasCandidates(async (dir) => tree[dir] ?? [], "atlas-study", 3, {
    includeSubjectScoped: true,
  });
  assert.deepEqual(withSubject, [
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

test("Wave AG Round 2: cacheLocalAiRuntime does not publish when aborted from the final onProgress callback", async () => {
  const vendorDir = resolve(process.cwd(), "public", "jupyter", "vendor", "transformers");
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

  const ac = new AbortController();
  await assert.rejects(
    cacheLocalAiRuntime({
      baseHref,
      cacheStorage: cs,
      fetchImpl: realFetch,
      signal: ac.signal,
      onProgress: (done, total) => {
        if (done === total) ac.abort();
      },
    }),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
  );
  const audit = await auditLocalAiRuntimeCache(baseHref, cs);
  assert.equal(audit.complete, false, "Aborted runtime cache must NOT publish a verified generation");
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
