import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseSync } from "vite";
import {
  errorText,
  getContainerSourceMode,
  isNotFoundError,
  normalizeRel,
  setContainerSourceMode,
} from "../../src/storage/opfs-slots.ts";
import {
  clearMlModelCache,
  clearPyodideRuntimeCache,
  getStorageSummary,
  ML_MODEL_CACHE_NAMES,
  PYODIDE_RUNTIME_CACHE_PREFIX,
} from "../../src/storage/storage-summary.ts";
import {
  numpyLinearQuantile,
  pairMaskForScan,
  parseLabelLut,
} from "../../jupyter/src/cohort-parsers.ts";
import {
  compilePipelineSteps,
  PIPELINE_TEMPLATES,
  shellQuote,
  type PipelineStep,
} from "../../jupyter/src/pipeline-compile.ts";
import { buildPipelineNotebook } from "../../jupyter/src/pipeline-export.ts";
import {
  buildAnalysisCsvPayload,
  buildErpTopomapSlice,
  cropSegmentToWindow,
  filterSortedBidsEvents,
  subtractSegments,
} from "../../jupyter/src/eeg-analysis.ts";
import {
  readBoundedBidsSidecar,
  writeOptimisticBidsSidecar,
} from "../../jupyter/src/eeg-bids-ui.ts";
import type { BridgeToolDescriptor } from "../../jupyter/src/bridge.ts";
import { buildArgv, resolveOutputs } from "../../src/container/descriptor.ts";
import { TOOL_DESCRIPTORS } from "../../src/tools/registry.ts";

test("Wave R: opfs-slots & storage-summary seams (targeted cache clearing & summary aggregation)", async () => {
  assert.equal(normalizeRel("/sub-01/anat/"), "sub-01/anat");
  assert.equal(errorText(new Error("boom")), "boom");
  assert.equal(errorText("raw"), "raw");
  assert.equal(isNotFoundError(new DOMException("missing", "NotFoundError")), true);
  assert.equal(isNotFoundError(new Error("missing")), false);
  assert.equal(getContainerSourceMode(), "cvmfs");
  setContainerSourceMode("auto");
  assert.equal(getContainerSourceMode(), "cvmfs"); // no localStorage in Node -> safe fallback

  // Mock CacheStorage to verify getStorageSummary + targeted clearPyodideRuntimeCache / clearMlModelCache
  const buckets = new Map<string, Map<string, Response>>([
    [ML_MODEL_CACHE_NAMES[0], new Map([["https://x/m.onnx", new Response("ok", { headers: { "content-length": "1024" } })]])],
    [`${PYODIDE_RUNTIME_CACHE_PREFIX}v0.29.0`, new Map([
      ["https://cdn.jsdelivr.net/pyodide/v0.29.0/full/pyodide.asm.wasm", new Response("ok", { headers: { "content-length": "4096" } })],
      ["https://cdn.jsdelivr.net/pyodide/v0.29.0/full/extra.whl", new Response("ok")],
    ])],
    ["neurodesk-vite-assets-v1", new Map([["https://site/assets/app.js", new Response("ok", { headers: { "content-length": "256" } })]])],
  ]);

  const origCaches = (globalThis as { caches?: CacheStorage }).caches;
  (globalThis as unknown as { caches: unknown }).caches = {
    async keys() { return [...buckets.keys()]; },
    async has(name: string) { return buckets.has(name); },
    async open(name: string) {
      const m = buckets.get(name) ?? new Map<string, Response>();
      buckets.set(name, m);
      return {
        async keys() { return [...m.keys()].map((u) => new Request(u)); },
        async match(req: Request) { return m.get(req.url); },
      };
    },
    async delete(name: string) { return buckets.delete(name); },
  };
  try {
    const fakeOpfs = {
      state: () => "disabled" as const,
      isEnabled: () => false,
      isReadOnly: () => false,
      probeWriterLockAvailable: async () => false,
      lastError: () => undefined,
    };
    const before = await getStorageSummary("neurodesk.ardc.edu.au", fakeOpfs);
    assert.equal(before.mlCacheEntries, 1);
    assert.equal(before.mlCacheBytes, 1024);
    assert.equal(before.pyodideCacheEntries, 2);
    assert.equal(before.pyodideCacheBytes, 4096);
    assert.equal(before.pyodideCacheUnknownSizeEntries, 1);
    assert.equal(before.assetCacheEntries, 1);
    assert.equal(before.assetCacheBytes, 256);

    await clearPyodideRuntimeCache();
    assert.equal(buckets.has(`${PYODIDE_RUNTIME_CACHE_PREFIX}v0.29.0`), false);
    assert.equal(buckets.has(ML_MODEL_CACHE_NAMES[0]), true);
    assert.equal(buckets.has("neurodesk-vite-assets-v1"), true);

    await clearMlModelCache();
    assert.equal(buckets.has(ML_MODEL_CACHE_NAMES[0]), false);
    assert.equal(buckets.has("neurodesk-vite-assets-v1"), true);

    // Partial counts preserved when a later cache bucket throws during enumeration
    buckets.set(ML_MODEL_CACHE_NAMES[0], new Map([
      ["https://x/m1.onnx", new Response("ok", { headers: { "content-length": "512" } })],
    ]));
    buckets.set(ML_MODEL_CACHE_NAMES[1], new Map());
    const throwingCaches = {
      async keys() { return [...buckets.keys()]; },
      async has(name: string) { return buckets.has(name); },
      async open(name: string) {
        if (name === ML_MODEL_CACHE_NAMES[1]) throw new Error("bucket-2-corrupt");
        const m = buckets.get(name) ?? new Map<string, Response>();
        return {
          async keys() { return [...m.keys()].map((u) => new Request(u)); },
          async match(req: Request) { return m.get(req.url); },
        };
      },
      async delete(name: string) { return buckets.delete(name); },
    };
    (globalThis as unknown as { caches: unknown }).caches = throwingCaches;
    const partial = await getStorageSummary("neurodesk.ardc.edu.au", fakeOpfs);
    assert.equal(partial.mlCacheEntries, 1);
    assert.equal(partial.mlCacheBytes, 512);
    assert.match(partial.mlCacheError ?? "", /bucket-2-corrupt/);
  } finally {
    if (origCaches === undefined) delete (globalThis as { caches?: CacheStorage }).caches;
    else (globalThis as { caches?: CacheStorage }).caches = origCaches;
  }
});

test("Wave R: cohort-parsers seam (LUT, linear quantile, strict BIDS mask pairing)", () => {
  const lut = parseLabelLut("index\tname\n1\tHippocampus_L\n2\tHippocampus_R\n0\tBackground\n");
  assert.equal(lut.get(1), "Hippocampus_L");
  assert.equal(lut.get(2), "Hippocampus_R");
  assert.equal(lut.has(0), false);

  assert.equal(numpyLinearQuantile([10, 20, 30, 40], 0.25), 17.5);
  assert.equal(numpyLinearQuantile([10, 20, 30, 40], 0.5), 25);

  const matched = pairMaskForScan("bids/sub-01/anat/sub-01_T1w.nii.gz", [
    "bids/sub-01/anat/sub-01_T1w_desc-brain_mask.nii.gz",
    "bids/sub-01/anat/sub-01_T2w_desc-brain_mask.nii.gz",
  ]);
  assert.deepEqual(matched, { status: "matched", path: "bids/sub-01/anat/sub-01_T1w_desc-brain_mask.nii.gz" });

  const mismatchRun = pairMaskForScan("bids/sub-01/anat/sub-01_run-1_T1w.nii.gz", [
    "bids/sub-01/anat/sub-01_run-2_desc-brain_mask.nii.gz",
  ]);
  assert.deepEqual(mismatchRun, { status: "missing" });
});

test("Wave R: pipeline-compile & pipeline-export seams (step bindings, collisions, notebook build)", () => {
  assert.equal(shellQuote("simple_path/a-1.nii.gz"), "simple_path/a-1.nii.gz");
  assert.equal(shellQuote("has space's"), "'has space'\"'\"'s'");
  assert.ok(PIPELINE_TEMPLATES.length >= 7);

  const byId = new Map<string, BridgeToolDescriptor>(
    TOOL_DESCRIPTORS.map((d) => [d.id ?? d.name, d as unknown as BridgeToolDescriptor]),
  );
  const compileBridge = {
    buildToolArgv: (id: string, vals: Record<string, unknown>) => {
      const desc = TOOL_DESCRIPTORS.find((d) => (d.id ?? d.name) === id);
      assert.ok(desc, `missing descriptor ${id}`);
      return buildArgv(desc, vals as Record<string, string | number | boolean | readonly string[] | undefined>);
    },
    resolveToolOutputs: (id: string, vals: Record<string, unknown>) => {
      const desc = TOOL_DESCRIPTORS.find((d) => (d.id ?? d.name) === id);
      assert.ok(desc, `missing descriptor ${id}`);
      return resolveOutputs(desc, vals as Record<string, string | number | boolean | readonly string[] | undefined>);
    },
  };

  const steps: PipelineStep[] = [
    {
      stepId: "step-1",
      descriptorId: "fsl-bet",
      values: { input: "sub-01_T1w.nii.gz", output: "brain.nii.gz", fraction: 0.5, mask: true },
      bindings: {},
      status: "done",
      lastBuild: "fsl_6.0.7.16_20250101",
    },
    {
      stepId: "step-2",
      descriptorId: "fsl-fslstats",
      values: { mean: true },
      bindings: { input: { fromStepId: "step-1", outputId: "brain" } },
      status: "done",
      lastBuild: "fsl_6.0.7.16_20250101",
    },
  ];
  const { compiled, globalErrors } = compilePipelineSteps(steps, byId, [...byId.values()][0], compileBridge);
  assert.deepEqual(globalErrors, []);
  assert.equal(compiled.length, 2);
  assert.deepEqual(compiled[0].errors, []);
  assert.deepEqual(compiled[1].errors, []);
  assert.equal(compiled[1].effectiveValues.input, "brain.nii.gz");

  // Output collision between two steps declaring the same file
  const colliding: PipelineStep[] = [
    { stepId: "s1", descriptorId: "fsl-bet", values: { input: "a.nii.gz", output: "same.nii.gz" }, bindings: {}, status: "idle" },
    { stepId: "s2", descriptorId: "fsl-bet", values: { input: "b.nii.gz", output: "same.nii.gz" }, bindings: {}, status: "idle" },
  ];
  const colRes = compilePipelineSteps(colliding, byId, [...byId.values()][0], compileBridge);
  assert.ok(colRes.globalErrors.some((e) => e.includes("Output path collision")));

  const built = buildPipelineNotebook({
    pipelineName: "Test Pipeline",
    compiled,
    knownBuild: () => undefined,
  });
  assert.equal(built.baseName, "Test_Pipeline.ipynb");
  const meta = built.notebook.metadata as { neurodesk_pipeline: { pinned: boolean; steps: unknown[] } };
  assert.equal(meta.neurodesk_pipeline.pinned, true);
  assert.equal(meta.neurodesk_pipeline.steps.length, 2);
});

test("Wave R: eeg-analysis & eeg-bids-ui seams (window crop/subtract, ERP slice, optimistic sidecar I/O)", async () => {
  const cropped = cropSegmentToWindow(
    { startSec: 0, sampleRate: 10, values: new Float64Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) },
    0.2,
    0.5,
  );
  assert.ok(cropped);
  assert.deepEqual([...cropped.values], [2, 3, 4, 5]);

  const diff = subtractSegments(
    [{ startSec: 0, sampleRate: 10, values: new Float64Array([10, 20, 30]) }],
    1,
    [{ startSec: 0, sampleRate: 10, values: new Float64Array([1, 2, 3]) }],
    2,
  );
  assert.equal(diff.length, 1);
  assert.deepEqual([...diff[0].values], [8, 16, 24]);

  const filteredEv = filterSortedBidsEvents(
    [
      { onsetSec: 1.0, durationSec: 0.2, label: "early", source: "bids" },
      { onsetSec: 5.0, durationSec: 0.5, label: "hit", source: "bids" },
      { onsetSec: 12.0, durationSec: 0.1, label: "late", source: "bids" },
    ],
    4.5,
    6.0,
  );
  assert.deepEqual(filteredEv.map((e) => e.label), ["hit"]);

  const slice = buildErpTopomapSlice({
    jointA: {
      available: true,
      fs: 10,
      preSec: 0.1,
      postSec: 0.3,
      nPre: 1,
      nPost: 3,
      timesMs: new Float64Array([-100, 0, 100, 300]),
      channelMeansUv: new Map([
        ["Fz", new Float64Array([0, 1, 2, 8])],
        ["Cz", new Float64Array([0, 1, 3, 12])],
        ["Pz", new Float64Array([0, 1, 4, 15])],
        ["Oz", new Float64Array([0, 1, 2, 6])],
      ]),
      acceptedEpochs: 10,
      rejectedArtifact: 0,
      rejectedBad: 0,
      skippedBoundary: 0,
      totalEvents: 10,
      truncated: false,
    },
    montage: "raw",
    trialTypeA: "target",
    trialTypeB: "",
    requestedSource: "a",
    requestedLatencyMs: 295,
    userPinnedLatency: true,
  });
  assert.equal(slice.snappedLatencyMs, 300);
  assert.equal(slice.topomap.available, true);

  assert.equal(buildAnalysisCsvPayload({ mode: "none" }), undefined);

  // Optimistic sidecar reader/writer seam
  const files = new Map<string, { bytes: Uint8Array; mtimeMs: number; dir?: boolean }>();
  const mockBridge = {
    async stat(p: string) {
      const f = files.get(p);
      if (!f) {
        const err = new Error(`ENOENT: ${p}`) as Error & { code: string };
        err.code = "ENOENT";
        throw err;
      }
      return { dir: Boolean(f.dir), size: f.bytes.byteLength, mtimeMs: f.mtimeMs };
    },
    async readRange(p: string, offset: number, length: number) {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT: ${p}`);
      return f.bytes.subarray(offset, offset + length);
    },
    async write(p: string, bytes: Uint8Array) {
      files.set(p, { bytes, mtimeMs: (files.get(p)?.mtimeMs ?? 1000) + 10 });
    },
  };

  assert.deepEqual(await readBoundedBidsSidecar(mockBridge, "sub-01_events.tsv", 1024), { status: "absent" });
  const saved1 = await writeOptimisticBidsSidecar(mockBridge, {
    path: "sub-01_events.tsv",
    label: "*_events.tsv",
    content: "onset\tduration\ttrial_type\n1.0\t0.2\tstim\n",
    existedOnDisk: false,
  });
  assert.equal(saved1.status, "saved");

  // External creation conflict when caller thinks file does not exist
  const conflict1 = await writeOptimisticBidsSidecar(mockBridge, {
    path: "sub-01_events.tsv",
    label: "*_events.tsv",
    content: "overwrite",
    existedOnDisk: false,
  });
  assert.equal(conflict1.status, "conflict");

  // Stale mtime conflict
  const conflict2 = await writeOptimisticBidsSidecar(mockBridge, {
    path: "sub-01_events.tsv",
    label: "*_events.tsv",
    content: "overwrite",
    existedOnDisk: true,
    expectedMtimeMs: 1,
  });
  assert.equal(conflict2.status, "conflict");

  // Lazy getContent captures edits arriving while initial stat() is pending
  let liveDoc = "v1\n";
  let onFirstStat: (() => void) | undefined;
  const racingBridge = {
    async stat(p: string) {
      if (onFirstStat) {
        const fn = onFirstStat;
        onFirstStat = undefined;
        fn();
      }
      return mockBridge.stat(p);
    },
    readRange: mockBridge.readRange,
    write: mockBridge.write,
  };
  const curSt = await mockBridge.stat("sub-01_events.tsv");
  onFirstStat = () => { liveDoc = "v2-during-stat\n"; };
  const racedSave = await writeOptimisticBidsSidecar(racingBridge, {
    path: "sub-01_events.tsv",
    label: "*_events.tsv",
    getContent: () => liveDoc,
    existedOnDisk: true,
    expectedMtimeMs: curSt.mtimeMs,
  });
  assert.equal(racedSave.status, "saved");
  if (racedSave.status === "saved") {
    assert.equal(racedSave.writtenContent, "v2-during-stat\n");
  }

  // Actual post-write stat() failure on save #1 -> mtimeMs is undefined;
  // save #2 must recover via expectedContent byte verification when untouched,
  // and must reject a same-length external edit.
  let failPostWriteStat = false;
  const flakyPostStatBridge = {
    async stat(p: string) {
      if (failPostWriteStat) {
        failPostWriteStat = false;
        throw new Error("EIO transient stat error");
      }
      return mockBridge.stat(p);
    },
    readRange: mockBridge.readRange,
    async write(p: string, bytes: Uint8Array) {
      await mockBridge.write(p, bytes);
      failPostWriteStat = true;
    },
  };
  const preFlakySt = await mockBridge.stat("sub-01_events.tsv");
  const flakySave = await writeOptimisticBidsSidecar(flakyPostStatBridge, {
    path: "sub-01_events.tsv",
    label: "*_events.tsv",
    getContent: () => "v2-after-flaky-stat\n",
    existedOnDisk: true,
    expectedMtimeMs: preFlakySt.mtimeMs,
  });
  assert.equal(flakySave.status, "saved");
  if (flakySave.status !== "saved") throw new Error("expected saved");
  assert.equal(flakySave.mtimeMs, undefined);

  const recoveredSave = await writeOptimisticBidsSidecar(mockBridge, {
    path: "sub-01_events.tsv",
    label: "*_events.tsv",
    getContent: () => "v3-recovered-clean!\n",
    existedOnDisk: true,
    expectedMtimeMs: flakySave.mtimeMs,
    expectedContent: flakySave.writtenContent,
  });
  assert.equal(recoveredSave.status, "saved");
  if (recoveredSave.status !== "saved") throw new Error("expected recovered save");

  // Trigger a second failed post-write stat(), then externally tamper the mock file on disk
  // with an exact same-length edit while carrying forward the failed-stat mtime (undefined)
  // and last writtenContent; writer must reject and preserve the external edit untouched.
  const preTamperSt = await mockBridge.stat("sub-01_events.tsv");
  const flakySave2 = await writeOptimisticBidsSidecar(flakyPostStatBridge, {
    path: "sub-01_events.tsv",
    label: "*_events.tsv",
    getContent: () => "v3-recovered-clean!\n",
    existedOnDisk: true,
    expectedMtimeMs: preTamperSt.mtimeMs,
  });
  assert.equal(flakySave2.status, "saved");
  if (flakySave2.status !== "saved") throw new Error("expected second flaky save");
  assert.equal(flakySave2.mtimeMs, undefined);

  const externalTamper = "v3-EXT-EDITED-file!\n";
  assert.equal(
    new TextEncoder().encode(externalTamper).byteLength,
    new TextEncoder().encode(flakySave2.writtenContent).byteLength,
  );
  files.set("sub-01_events.tsv", {
    bytes: new TextEncoder().encode(externalTamper),
    mtimeMs: preTamperSt.mtimeMs + 999,
  });

  const tamperConflict = await writeOptimisticBidsSidecar(mockBridge, {
    path: "sub-01_events.tsv",
    label: "*_events.tsv",
    getContent: () => "v4-clobber\n",
    existedOnDisk: true,
    expectedMtimeMs: flakySave2.mtimeMs,
    expectedContent: flakySave2.writtenContent,
  });
  assert.equal(tamperConflict.status, "conflict");
  // External bytes on disk must remain untouched after conflict refusal
  const afterTamper = await readBoundedBidsSidecar(mockBridge, "sub-01_events.tsv", 1024);
  assert.equal(afterTamper.status, "loaded");
  if (afterTamper.status === "loaded") {
    assert.equal(afterTamper.byteTruncated, false);
    assert.equal(afterTamper.text, externalTamper);
  }

  // ESM package hygiene check using Vite's built-in Oxc TypeScript AST parser (root devDependency,
  // works after a root-only `npm ci` without requiring `jupyter/node_modules`). Covers static,
  // side-effect, re-export, and dynamic `import()` specifiers regardless of comments/whitespace.
  const jupPkgPath = resolve(process.cwd(), "jupyter/package.json");
  const jupPkg = JSON.parse(readFileSync(jupPkgPath, "utf8")) as { type?: string };
  assert.equal(jupPkg.type, "module");
  const jupSrcDir = resolve(process.cwd(), "jupyter/src");
  const collectTsFiles = (dir: string, relPrefix = ""): string[] => {
    const out: string[] = [];
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        out.push(...collectTsFiles(resolve(dir, ent.name), rel));
      } else if (ent.isFile() && ent.name.endsWith(".ts")) {
        out.push(rel);
      }
    }
    return out;
  };
  let checkedRelativeSpecifiers = 0;
  for (const fname of collectTsFiles(jupSrcDir)) {
    const fullPath = resolve(jupSrcDir, fname);
    const parsed = parseSync(fullPath, readFileSync(fullPath, "utf8"), { lang: "ts" });
    assert.deepEqual(parsed.errors, [], `Parse errors in jupyter/src/${fname}`);
    const checkSpec = (spec: string) => {
      if (!spec.startsWith("./") && !spec.startsWith("../")) return;
      checkedRelativeSpecifiers++;
      assert.match(
        spec,
        /\.(?:ts|tsx|mts|cts|js|mjs|cjs|json|css)$/,
        `Extensionless relative module specifier "${spec}" in jupyter/src/${fname}`,
      );
    };
    const walkAst = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) walkAst(child);
        return;
      }
      const rec = node as Record<string, unknown>;
      const t = rec.type;
      if (
        (t === "ImportDeclaration" || t === "ExportNamedDeclaration" || t === "ExportAllDeclaration" || t === "ImportExpression")
        && rec.source
        && typeof rec.source === "object"
      ) {
        const srcNode = rec.source as { type?: string; value?: unknown; expressions?: unknown[]; quasis?: { value?: { cooked?: string } }[] };
        if (srcNode.type === "Literal" && typeof srcNode.value === "string") {
          checkSpec(srcNode.value);
        } else if (
          srcNode.type === "TemplateLiteral"
          && Array.isArray(srcNode.expressions)
          && srcNode.expressions.length === 0
          && typeof srcNode.quasis?.[0]?.value?.cooked === "string"
        ) {
          checkSpec(srcNode.quasis[0].value.cooked);
        }
      }
      for (const val of Object.values(rec)) {
        if (val && typeof val === "object") walkAst(val);
      }
    };
    walkAst(parsed.program);
  }
  assert.ok(checkedRelativeSpecifiers >= 100, `Expected >=100 relative specifiers checked, got ${checkedRelativeSpecifiers}`);
});
