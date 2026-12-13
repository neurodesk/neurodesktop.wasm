import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  activateBrowserLocalChatModel,
  activateBrowserLocalInSettings,
  beginZeroEgressActivationBarrier,
  BROWSER_LOCAL_MODELS,
  BROWSER_LOCAL_PROVIDER_ID,
  BROWSER_LOCAL_PROVIDER_NAME,
  createBrowserLocalModelSyncCoordinator,
  emitLocalAiSettingsChange,
  getActiveBrowserLocalModelFromSettings,
  getActiveBrowserLocalModelId,
  getActiveLocalAiChatModelId,
  hasLocalAiSettingsActivator,
  installPluginSettingsDurabilityObserver,
  installZeroEgressCompletionManagerGuard,
  installZeroEgressProviderRegistryGuard,
  isBrowserLocalActiveInSettings,
  isLocalAiChatActive,
  markBrowserLocalLanguageModel,
  registerLocalAiSettingsActivator,
  setActiveBrowserLocalModelId,
  subscribeActiveBrowserLocalModel,
  subscribeLocalAiSettingsChange,
  subscribeLocalLlmStatus,
  syncActiveLocalModelToSettings,
  type GuardableCompletionManagerLike,
  type GuardableInlineCompletionProviderLike,
  type GuardableProviderRegistryLike,
  type LocalAiActivationRuntime,
  type LocalChatManagerLike,
  type LocalLlmStatus,
  type LocalModelProviderConfigLike,
  type LocalModelSettingsModelLike,
  ZERO_EGRESS_LOCAL_TOOL_NAMES,
} from "../../jupyter/src/ai-local-constants.ts";
import {
  createTransformersLocalRunner,
  preloadBrowserLocalModel,
} from "../../jupyter/src/ai-local-model.ts";
import {
  installZeroEgressFactoryGuard,
  installZeroEgressPersonaGuard,
} from "../../jupyter/src/ai-local-guards.ts";
import { LocalChatPrivacyStore } from "../../jupyter/src/ai-local-privacy.ts";
import { NEURODESK_AI_TOOL_SPECS } from "../../jupyter/src/ai-tool-specs.ts";
import { createNeurodeskAiTools } from "../../jupyter/src/ai-tools-core.ts";
import type { NeurodeskBridge } from "../../jupyter/src/bridge.ts";
import {
  buildCohortEegNotebook,
  exportCohortTsvPair,
  formatCohortEegLongTsv,
  formatCohortEegWideTsv,
  resolveVoltageScaleToUv,
  runBatchEegBandpower,
} from "../../jupyter/src/cohort-eeg-spectral.ts";
import { computeWelchPsd } from "../../jupyter/src/eeg-spectral.ts";
import { Workspace } from "../../src/app/files.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function padAscii(str: string, len: number): string {
  const clean = str.slice(0, len);
  return clean + " ".repeat(Math.max(0, len - clean.length));
}

/** Builds a minimal valid multi-channel 16-bit EDF binary for pure-TS Welch PSD testing. */
function makeSyntheticEdf(opts: {
  channels: Array<{ label: string; unit?: string; freqHz: number; ampUv: number; sampleRateHz?: number }>;
  durationSec: number;
}): Uint8Array {
  const ns = opts.channels.length;
  const numRecords = Math.max(1, Math.round(opts.durationSec));
  const recordDurSec = 1;
  const headerBytes = 256 + ns * 256;
  const samplesPerRecord = opts.channels.map((c) => Math.max(64, Math.round(c.sampleRateHz ?? 128)));
  const totalSamplesPerRecord = samplesPerRecord.reduce((a, b) => a + b, 0);
  const out = new Uint8Array(headerBytes + numRecords * totalSamplesPerRecord * 2);
  const enc = new TextEncoder();
  const writeStr = (off: number, str: string, len: number) => {
    out.set(enc.encode(padAscii(str, len)), off);
  };

  writeStr(0, "0", 8);
  writeStr(8, "X X X X", 80);
  writeStr(88, "Startdate 01-JAN-2026 X X X", 80);
  writeStr(168, "01.01.26", 8);
  writeStr(176, "00.00.00", 8);
  writeStr(184, String(headerBytes), 8);
  writeStr(192, "", 44);
  writeStr(236, String(numRecords), 8);
  writeStr(244, String(recordDurSec), 8);
  writeStr(252, String(ns), 4);

  const physMin = -1000;
  const physMax = 1000;
  const digMin = -32768;
  const digMax = 32767;

  let cur = 256;
  for (const c of opts.channels) {
    writeStr(cur, c.label, 16);
    cur += 16;
  }
  for (let i = 0; i < ns; i++) {
    writeStr(cur, "AgAgCl", 80);
    cur += 80;
  }
  for (const c of opts.channels) {
    writeStr(cur, c.unit ?? "uV", 8);
    cur += 8;
  }
  for (const c of opts.channels) {
    const unitScale = c.unit?.toLowerCase() === "mv" ? 1e-3 : 1;
    writeStr(cur, String(physMin * unitScale), 8);
    cur += 8;
  }
  for (const c of opts.channels) {
    const unitScale = c.unit?.toLowerCase() === "mv" ? 1e-3 : 1;
    writeStr(cur, String(physMax * unitScale), 8);
    cur += 8;
  }
  for (let i = 0; i < ns; i++) {
    writeStr(cur, String(digMin), 8);
    cur += 8;
  }
  for (let i = 0; i < ns; i++) {
    writeStr(cur, String(digMax), 8);
    cur += 8;
  }
  for (let i = 0; i < ns; i++) {
    writeStr(cur, "", 80);
    cur += 80;
  }
  for (let i = 0; i < ns; i++) {
    writeStr(cur, String(samplesPerRecord[i]), 8);
    cur += 8;
  }
  for (let i = 0; i < ns; i++) {
    writeStr(cur, "", 32);
    cur += 32;
  }

  const dv = new DataView(out.buffer);
  let byteOff = headerBytes;
  for (let rec = 0; rec < numRecords; rec++) {
    for (let chIdx = 0; chIdx < ns; chIdx++) {
      const ch = opts.channels[chIdx];
      const fsHz = samplesPerRecord[chIdx];
      const unitScale = ch.unit?.toLowerCase() === "mv" ? 1e-3 : 1;
      const pMin = physMin * unitScale;
      const pMax = physMax * unitScale;
      for (let s = 0; s < fsHz; s++) {
        const t = rec * recordDurSec + s / fsHz;
        const valPhys = ch.ampUv * Math.sin(2 * Math.PI * ch.freqHz * t) * unitScale;
        const norm = (valPhys - pMin) / (pMax - pMin);
        const dig = Math.max(digMin, Math.min(digMax, Math.round(digMin + norm * (digMax - digMin))));
        dv.setInt16(byteOff, dig, true);
        byteOff += 2;
      }
    }
  }
  return out;
}

function makeBridgeFromWorkspace(
  ws: Workspace,
  extras: Partial<NeurodeskBridge> = {},
): NeurodeskBridge {
  return {
    list: async (dir: string) => {
      const clean = dir.replace(/^\/+|\/+$/g, "");
      const entries = await ws.list(clean);
      return entries.map((e) => ({
        name: e.name,
        path: clean ? `${clean}/${e.name}` : e.name,
        dir: e.dir,
        size: e.size,
        mtimeMs: e.mtimeMs,
        symlink: e.symlink,
      }));
    },
    stat: async (p: string) => {
      const clean = p.replace(/^\/+/, "");
      const st = await ws.stat(clean);
      if (!st) throw new Error(`ENOENT: ${clean}`);
      const kind = (st.mode ?? 0) & 0o170000;
      return {
        name: clean.split("/").pop() ?? clean,
        path: clean,
        dir: kind === 0o040000,
        size: st.size,
        mtimeMs: st.mtimeMs,
        symlink: kind === 0o120000,
      };
    },
    read: async (p: string) => {
      const clean = p.replace(/^\/+/, "");
      const data = await ws.read(clean);
      if (!data) throw new Error(`ENOENT: ${clean}`);
      return data;
    },
    readRange: async (p: string, start: number, length: number) => {
      const clean = p.replace(/^\/+/, "");
      const data = await ws.read(clean);
      if (!data) throw new Error(`ENOENT: ${clean}`);
      return data.slice(start, start + length);
    },
    write: async (p: string, bytes: Uint8Array) => {
      await ws.write(p.replace(/^\/+/, ""), bytes);
    },
    mkdir: async (p: string) => {
      await ws.mkdir(p.replace(/^\/+/, ""));
    },
    ...extras,
  } as unknown as NeurodeskBridge;
}

test("Wave AH Track 1A: Zero-VM BIDS EEG cohort Welch bandpower collapses repeated subject runs, preserves non-BIDS keys, normalizes units, detects LOO outliers, and runs generated Python stats notebook", async () => {
  // Unit normalization checks
  assert.equal(resolveVoltageScaleToUv("uV").scale, 1);
  assert.equal(resolveVoltageScaleToUv("µV").scale, 1);
  assert.equal(resolveVoltageScaleToUv("mV").scale, 1000);
  assert.equal(resolveVoltageScaleToUv("V").scale, 1e6);
  assert.equal(resolveVoltageScaleToUv("nV").scale, 1e-3);
  assert.equal(resolveVoltageScaleToUv("").assumedUv, true);
  assert.equal(resolveVoltageScaleToUv("degC").isVoltage, false);

  const ws = new Workspace(new LocalMemoryFs());
  // 4 BIDS subjects: sub-01 (2 sessions — must collapse into 1 subject!), sub-02, sub-03 all strong 10 Hz Alpha;
  // sub-04 strong 20 Hz Beta (outlier in both alpha and beta relative band power!)
  const alphaEdf = makeSyntheticEdf({
    channels: [
      { label: "O1", unit: "uV", freqHz: 10, ampUv: 20, sampleRateHz: 128 },
      { label: "O2", unit: "mV", freqHz: 10, ampUv: 20, sampleRateHz: 128 },
    ],
    durationSec: 6,
  });
  const betaOutlierEdf = makeSyntheticEdf({
    channels: [
      { label: "O1", unit: "uV", freqHz: 20, ampUv: 20, sampleRateHz: 128 },
      { label: "O2", unit: "uV", freqHz: 20, ampUv: 20, sampleRateHz: 128 },
    ],
    durationSec: 6,
  });

  await ws.write("bids_eeg/sub-01/ses-01/eeg/sub-01_ses-01_task-rest_eeg.edf", alphaEdf);
  await ws.write("bids_eeg/sub-01/ses-02/eeg/sub-01_ses-02_task-rest_eeg.edf", alphaEdf);
  await ws.write("bids_eeg/sub-02/eeg/sub-02_task-rest_eeg.edf", alphaEdf);
  await ws.write("bids_eeg/sub-03/eeg/sub-03_task-rest_eeg.edf", alphaEdf);
  await ws.write("bids_eeg/sub-04/eeg/sub-04_task-rest_eeg.edf", betaOutlierEdf);
  // Derivative EDF must be skipped by default
  await ws.write("bids_eeg/derivatives/sub-99/sub-99_task-rest_eeg.edf", betaOutlierEdf);

  const bridge = makeBridgeFromWorkspace(ws);
  const res = await runBatchEegBandpower(
    { listDir: (dir) => bridge.list(dir), fs: bridge },
    { root: "bids_eeg", durationSec: 6 },
  );

  assert.equal(res.scannedRecordings, 5);
  assert.equal(res.succeededRecordings, 5);
  assert.equal(res.failedRecordings, 0);
  assert.equal(res.rows.length, 10); // 5 recordings * 2 channels

  const alphaGroup = res.groupSummary.find((g) => g.band === "alpha");
  const betaGroup = res.groupSummary.find((g) => g.band === "beta");
  assert.ok(alphaGroup, "Expected alpha band summary");
  assert.ok(betaGroup, "Expected beta band summary");
  // 4 distinct participants despite 5 recordings (sub-01 had 2 sessions collapsed!)
  assert.equal(alphaGroup.subjectCount, 4);
  assert.equal(alphaGroup.scanCount, 5);
  assert.deepEqual(alphaGroup.outlierSubjects, ["sub-04"]);
  assert.deepEqual(betaGroup.outlierSubjects, ["sub-04"]);

  // Peak Alpha Frequency on the alpha-dominant subjects (sub-01..sub-03) must be ~10 Hz
  const alphaSubRows = res.rows.filter((r) => r.subject !== "sub-04");
  assert.equal(alphaSubRows.length, 8);
  for (const r of alphaSubRows) {
    assert.ok(r.peakAlphaHz !== null && r.peakAlphaHz !== undefined);
    assert.ok(Math.abs(r.peakAlphaHz - 10) < 0.6, `Expected ~10 Hz PAF for ${r.subject}, got ${r.peakAlphaHz}`);
    assert.ok((r.alphaRelPct ?? 0) > 90, `Expected >90% alpha for ${r.subject}, got ${r.alphaRelPct}`);
  }
  const betaSubRows = res.rows.filter((r) => r.subject === "sub-04");
  assert.equal(betaSubRows.length, 2);
  for (const r of betaSubRows) {
    assert.ok((r.betaRelPct ?? 0) > 90, `Expected >90% beta for sub-04, got ${r.betaRelPct}`);
  }
  assert.ok(res.peakAlphaSummary.subjectCount >= 3);

  // mV channel O2 must normalize cleanly to the same ~200 uV^2 alpha power as uV channel O1
  const sub2Rows = res.rows.filter((r) => r.subject === "sub-02");
  assert.equal(sub2Rows.length, 2);
  assert.ok(Math.abs((sub2Rows[0].alphaPowerUv2 ?? 0) - (sub2Rows[1].alphaPowerUv2 ?? 0)) < 15);

  // Non-BIDS layout: distinct directories with identical filenames MUST NOT collapse!
  const nonBidsWs = new Workspace(new LocalMemoryFs());
  await nonBidsWs.write("study/p1/rest.edf", alphaEdf);
  await nonBidsWs.write("study/p2/rest.edf", betaOutlierEdf);
  const nbBridge = makeBridgeFromWorkspace(nonBidsWs);
  const nbRes = await runBatchEegBandpower(
    { listDir: (dir) => nbBridge.list(dir), fs: nbBridge },
    { root: "study", durationSec: 6 },
  );
  assert.equal(nbRes.groupSummary[0].subjectCount, 2);
  assert.deepEqual([...new Set(nbRes.rows.map((r) => r.subject))].sort(), ["p1/rest", "p2/rest"]);

  // Spreadsheet-safe TSV + executable Python stats notebook round-trip (with formula/quote/backslash fields!)
  const trickyRes = structuredClone(res);
  for (const r of trickyRes.rows) {
    if (r.subject === "sub-01") r.subject = '=SUM("A1")+sub-01\\tab';
  }
  const longTsv = formatCohortEegLongTsv(trickyRes);
  const wideTsv = formatCohortEegWideTsv(trickyRes);
  assert.ok(longTsv.includes("'=SUM(\"A1\")+sub-01\\\\tab"));
  assert.ok(wideTsv.includes("'=SUM(\"A1\")+sub-01\\\\tab"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave-ah-eeg-nb-"));
  try {
    const longRel = "derivatives/cohort_eeg_bandpower.tsv";
    const wideRel = "derivatives/cohort_eeg_bandpower_wide.tsv";
    fs.mkdirSync(path.join(tmpDir, "derivatives"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, longRel), longTsv, "utf8");
    fs.writeFileSync(path.join(tmpDir, wideRel), wideTsv, "utf8");

    const nbJson = buildCohortEegNotebook({
      longTsvPath: longRel,
      wideTsvPath: wideRel,
      root: "bids_eeg",
      scannedRecordings: res.scannedRecordings,
      succeededRecordings: res.succeededRecordings,
    });
    const nb = JSON.parse(nbJson) as { cells: Array<{ cell_type: string; source: string[] }> };
    const codeCell = nb.cells.find((c) => c.cell_type === "code");
    assert.ok(codeCell, "Expected Python code cell");
    const pyOut = execFileSync("python3", ["-c", codeCell.source.join("")], {
      cwd: tmpDir,
      encoding: "utf8",
    });
    assert.match(pyOut, /Alpha rel%: n_subjects=4/);
    assert.match(pyOut, /outliers=\['sub-04'\]/);
    assert.match(pyOut, /Peak Alpha Hz:/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave AH Track 1B: neurodesk_cohort_volumetry & neurodesk_cohort_eeg_bandpower maintain 22/22 spec parity, zero-egress allowlist membership, and execute end-to-end", async () => {
  assert.equal(NEURODESK_AI_TOOL_SPECS.length, 22);
  for (const name of ["neurodesk_cohort_volumetry", "neurodesk_cohort_eeg_bandpower"]) {
    assert.equal(ZERO_EGRESS_LOCAL_TOOL_NAMES.has(name), true, `${name} missing from ZERO_EGRESS_LOCAL_TOOL_NAMES`);
  }

  const ws = new Workspace(new LocalMemoryFs());
  const alphaEdf = makeSyntheticEdf({
    channels: [{ label: "O1", unit: "uV", freqHz: 10, ampUv: 20, sampleRateHz: 128 }],
    durationSec: 4,
  });
  await ws.write("cohort/sub-01/eeg/sub-01_eeg.edf", alphaEdf);
  await ws.write("cohort/sub-02/eeg/sub-02_eeg.edf", alphaEdf);
  await ws.write("cohort/atlas_dseg.nii.gz", new Uint8Array([1, 2, 3]));
  await ws.write("cohort/sub-01/anat/sub-01_T1w.nii.gz", new Uint8Array([1, 2, 3]));
  await ws.write("cohort/sub-02/anat/sub-02_T1w.nii.gz", new Uint8Array([1, 2, 3]));

  const bridge = makeBridgeFromWorkspace(ws, {
    runAtlasVolumetry: async ({ volumePath, labelPath }) => ({
      volumePath,
      labelPath,
      tsv: "",
      result: {
        volumeDims: [10, 10, 10] as [number, number, number],
        labelDims: [10, 10, 10] as [number, number, number],
        labelCount: 1,
        totalLabeledVoxels: 100,
        totalLabeledVolumeMl: 0.1,
        voxelVolumeMm3: 1,
        gridMatched: true,
        usedWorldAffine: false,
        truncated: false,
        rows: [
          {
            labelId: 17,
            name: "Left-Hippocampus",
            voxelCount: volumePath.includes("sub-01") ? 100 : 120,
            finiteCount: volumePath.includes("sub-01") ? 100 : 120,
            volumeMm3: volumePath.includes("sub-01") ? 100 : 120,
            volumeMl: volumePath.includes("sub-01") ? 0.1 : 0.12,
            mean: 80,
            std: 5,
            median: 80,
            min: 60,
            max: 100,
          },
        ],
      },
    }),
  });

  const defs = createNeurodeskAiTools({
    getBridge: () => bridge,
    executeCommand: async () => undefined,
  });
  assert.equal(defs.length, NEURODESK_AI_TOOL_SPECS.length);
  const byName = new Map(defs.map((d) => [d.name, d.tool]));

  for (const spec of NEURODESK_AI_TOOL_SPECS) {
    const rt = byName.get(spec.name);
    assert.ok(rt, `Missing runtime tool for spec ${spec.name}`);
    assert.equal(rt.description, spec.description, `Description mismatch for ${spec.name}`);
    assert.deepEqual(rt.inputSchema, spec.inputSchema, `inputSchema mismatch for ${spec.name}`);
  }

  // Path traversal rejected
  const badVol = (await byName.get("neurodesk_cohort_volumetry")!.execute({
    root: "../etc",
    atlasPath: "cohort/atlas_dseg.nii.gz",
  })) as Record<string, unknown>;
  assert.equal(badVol.success, false);

  const badEeg = (await byName.get("neurodesk_cohort_eeg_bandpower")!.execute({
    root: "../etc",
  })) as Record<string, unknown>;
  assert.equal(badEeg.success, false);

  // Valid neurodesk_cohort_volumetry execution
  const volRes = (await byName.get("neurodesk_cohort_volumetry")!.execute({
    root: "cohort",
    atlasPath: "cohort/atlas_dseg.nii.gz",
  })) as Record<string, unknown>;
  assert.equal(volRes.success, true);
  assert.equal(volRes.succeededSubjects, 2);
  const volSummary = volRes.groupSummary as Array<Record<string, unknown>>;
  assert.equal(volSummary.length, 1);
  assert.equal(volSummary[0].labelName, "Left-Hippocampus");
  assert.equal(volSummary[0].meanVolumeMm3, 110);

  // Valid neurodesk_cohort_eeg_bandpower execution
  const eegRes = (await byName.get("neurodesk_cohort_eeg_bandpower")!.execute({
    root: "cohort",
    durationSec: 4,
  })) as Record<string, unknown>;
  assert.equal(eegRes.success, true);
  assert.equal(eegRes.succeededRecordings, 2);
  const eegSummary = eegRes.groupSummary as Array<Record<string, unknown>>;
  const alpha = eegSummary.find((g) => g.band === "alpha");
  assert.ok(alpha && (alpha.meanRelPct as number) > 90, `Expected >90% alpha, got ${JSON.stringify(alpha)}`);
});

test("Wave AH Track 2: Desktop index.html, desktop-data-panel.ts, and host precache config cover full air-gapped offline & workshop parity", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
  for (const id of [
    "desktop-share-workshop",
    "desktop-offline-cache-shells",
    "desktop-offline-clear-shells",
    "desktop-offline-cache-jupyter",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
  }
  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, "src/desktop-data-panel.ts"), "utf8");
  assert.ok(panelSrc.includes('defaultView: "desktop"'), "Desktop workshop dialog must default to desktop view");
  assert.ok(panelSrc.includes("cacheHostAppShells"), "Desktop data panel must wire cacheHostAppShells");
  assert.ok(panelSrc.includes("clearHostAppShellsCache"), "Desktop data panel must wire clearHostAppShellsCache");
  assert.ok(panelSrc.includes("cacheJupyterLiteShell"), "Desktop data panel must wire cacheJupyterLiteShell");
  assert.ok(panelSrc.includes("shellPrecacheAbort?.abort()"), "Desktop data panel must abort shell precache on dispose");
  assert.ok(panelSrc.includes("jupyterPrecacheAbort?.abort()"), "Desktop data panel must abort Jupyter precache on dispose");

  const precacheSrc = fs.readFileSync(path.join(REPO_ROOT, "scripts/build-host-precache.mjs"), "utf8");
  for (const prefix of [
    "workspace-usage-",
    "offline-readiness-",
    "workshop-link-dialog-",
    "session-bundle-",
    "session-dialog-",
    "tutorials-data-",
  ]) {
    assert.ok(precacheSrc.includes(`"${prefix}"`), `build-host-precache.mjs missing required offline prefix ${prefix}`);
  }

  // When dist/ is built, verify the generated app-precache-manifest.json actually includes the offline action chunks
  // (guarded with existsSync so pre-build CI stays green).
  const manifestPath = path.join(REPO_ROOT, "dist/app-precache-manifest.json");
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { files: Array<{ path: string }> };
    const paths = manifest.files.map((f) => f.path);
    for (const prefix of [
      "assets/workspace-usage-",
      "assets/offline-readiness-",
      "assets/workshop-link-dialog-",
      "assets/session-bundle-",
      "assets/session-dialog-",
      "assets/tutorials-data-",
    ]) {
      assert.ok(
        paths.some((p) => p.startsWith(prefix)),
        `dist/app-precache-manifest.json missing chunk starting with ${prefix}`,
      );
    }
  }
});

test("Wave AH Track 3: activateBrowserLocalInSettings handles Jupyternaut 0.22.0 destructive updateProvider, switches remote inline completers for true zero egress, and preserves remote providers", async () => {
  // Faithful mock of Jupyternaut 0.22.0 AISettingsModel where updateProvider deletes omitted keys
  let nextId = 1;
  const providers: LocalModelProviderConfigLike[] = [
    {
      id: "openai-1",
      name: "OpenAI",
      provider: "openai",
      model: "gpt-4o",
      apiKey: "sk-keep-me",
    },
  ];
  const config: {
    providers: LocalModelProviderConfigLike[];
    defaultProvider: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter: boolean;
  } = {
    providers,
    defaultProvider: "openai-1",
    activeCompleterProvider: "openai-1",
    useSameProviderForChatAndCompleter: false,
  };
  const settingsModel: LocalModelSettingsModelLike = {
    get providers() {
      return config.providers;
    },
    config,
    async addProvider(cfg) {
      const id = `local-${nextId++}`;
      config.providers.push({ id, ...cfg });
      return id;
    },
    async updateProvider(id, updates) {
      const idx = config.providers.findIndex((p) => p.id === id);
      assert.ok(idx >= 0, `Provider ${id} not found`);
      const existing = config.providers[idx];
      // Simulate Jupyternaut 0.22.0 destructive key deletion when updates[k] === undefined
      const replaced: LocalModelProviderConfigLike = { id: existing.id };
      for (const [k, v] of Object.entries(updates)) {
        if (k !== "id" && v !== undefined) replaced[k] = v;
      }
      config.providers[idx] = replaced;
    },
    async setActiveProvider(id) {
      assert.ok(config.providers.some((p) => p.id === id), `Cannot activate unknown provider ${id}`);
      config.defaultProvider = id;
    },
    async setActiveCompleterProvider(id) {
      config.activeCompleterProvider = id;
    },
  };

  assert.equal(isBrowserLocalActiveInSettings(settingsModel), false);

  // 1) First click creates & activates local provider AND switches decoupled remote completer for true zero egress
  const res1 = await activateBrowserLocalInSettings(settingsModel, BROWSER_LOCAL_MODELS[0]);
  assert.equal(res1.action, "created-and-activated");
  assert.equal(res1.providerId, "local-1");
  assert.equal(res1.modelId, BROWSER_LOCAL_MODELS[0]);
  assert.equal(res1.completerSwitched, true);
  assert.equal(res1.completerRemainsRemote, false);
  assert.equal(config.defaultProvider, "local-1");
  assert.equal(config.activeCompleterProvider, "local-1");
  assert.equal(isBrowserLocalActiveInSettings(settingsModel), true);
  assert.equal(config.providers.length, 2);
  assert.deepEqual(config.providers[0], {
    id: "openai-1",
    name: "OpenAI",
    provider: "openai",
    model: "gpt-4o",
    apiKey: "sk-keep-me",
  });
  assert.equal(config.providers[1].name, BROWSER_LOCAL_PROVIDER_NAME);
  assert.equal(config.providers[1].provider, BROWSER_LOCAL_PROVIDER_ID);

  // 1b) If completer is later pointed back at OpenAI, isBrowserLocalActiveInSettings MUST report false!
  config.activeCompleterProvider = "openai-1";
  assert.equal(isBrowserLocalActiveInSettings(settingsModel), false);
  // And if a model lacks setActiveCompleterProvider, activation honestly reports completerRemainsRemote: true
  const partialModel: LocalModelSettingsModelLike = {
    providers: config.providers,
    config,
    updateProvider: settingsModel.updateProvider,
    setActiveProvider: settingsModel.setActiveProvider,
  };
  const resPartial = await activateBrowserLocalInSettings(partialModel, BROWSER_LOCAL_MODELS[0]);
  assert.equal(resPartial.completerSwitched, false);
  assert.equal(resPartial.completerRemainsRemote, true);
  config.activeCompleterProvider = "local-1";

  // 2) Add extra custom settings to local provider, switch default back to OpenAI, then activate a different local model
  config.providers[1].customSettings = { temperature: 0.2 };
  config.defaultProvider = "openai-1";
  const res2 = await activateBrowserLocalInSettings(settingsModel, BROWSER_LOCAL_MODELS[2]);
  assert.equal(res2.action, "activated-existing");
  assert.equal(res2.providerId, "local-1");
  assert.equal(res2.updatedCount, 1);
  assert.equal(config.defaultProvider, "local-1");
  assert.equal(config.providers[1].model, BROWSER_LOCAL_MODELS[2]);
  // Destructive updateProvider must NOT have stripped name/provider/customSettings!
  assert.equal(config.providers[1].name, BROWSER_LOCAL_PROVIDER_NAME);
  assert.equal(config.providers[1].provider, BROWSER_LOCAL_PROVIDER_ID);
  assert.deepEqual(config.providers[1].customSettings, { temperature: 0.2 });

  // 3) Rejects unsupported model ID
  await assert.rejects(
    () => activateBrowserLocalInSettings(settingsModel, "malicious/nonexistent-model"),
    /Unsupported local AI model/,
  );

  // 4) Activator registration seam works cleanly and resets after test
  try {
    registerLocalAiSettingsActivator(
      (m) => activateBrowserLocalInSettings(settingsModel, m),
      () => isBrowserLocalActiveInSettings(settingsModel),
    );
    assert.equal(hasLocalAiSettingsActivator(), true);
    assert.equal(isLocalAiChatActive(), true);
    const res3 = await activateBrowserLocalChatModel(BROWSER_LOCAL_MODELS[1]);
    assert.equal(res3.modelId, BROWSER_LOCAL_MODELS[1]);
    assert.equal(config.providers[1].model, BROWSER_LOCAL_MODELS[1]);
  } finally {
    registerLocalAiSettingsActivator(null, null);
  }
  assert.equal(hasLocalAiSettingsActivator(), false);
});

test("Wave AH Track 4: modularized monoliths stay below 950 lines, workbench-main imports imaging-commands directly, and eeg-viewer-notebook lazy-loads nd-eeg-nb", () => {
  const storagePanelLines = fs.readFileSync(path.join(REPO_ROOT, "src/app/storage-panel.ts"), "utf8").split("\n").length;
  const cohortLines = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/cohort.ts"), "utf8").split("\n").length;
  const vscodeCmdLines = fs
    .readFileSync(path.join(REPO_ROOT, "src/vscode/storage-commands.ts"), "utf8")
    .split("\n").length;

  assert.ok(storagePanelLines < 950, `storage-panel.ts too large: ${storagePanelLines}`);
  assert.ok(cohortLines < 950, `cohort.ts too large: ${cohortLines}`);
  assert.ok(vscodeCmdLines < 800, `storage-commands.ts too large: ${vscodeCmdLines}`);

  const wbSrc = fs.readFileSync(path.join(REPO_ROOT, "src/vscode/workbench-main.ts"), "utf8");
  assert.ok(wbSrc.includes('import("./imaging-commands.ts")'), "workbench-main.ts should import imaging-commands.ts directly");

  const eegNbCaller = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/eeg-viewer-notebook.ts"), "utf8");
  assert.ok(!eegNbCaller.includes('from "./eeg-notebook.ts"'), "eeg-viewer-notebook.ts must not statically import eeg-notebook.ts");
  assert.ok(eegNbCaller.includes('webpackChunkName: "nd-eeg-nb"'), "eeg-viewer-notebook.ts must lazy-load nd-eeg-nb chunk");
});

test("Wave AH Track 5: scripts/check-python-scripts.py passes repo scripts, handles PEP 649/709, and reports exact per-scope F821 lines", () => {
  const checker = path.join(REPO_ROOT, "scripts/check-python-scripts.py");
  const okOut = execFileSync("python3", [checker], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.match(okOut, /0 syntax errors, 0 undefined names \(F821\) \[OK\]/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave-ah-pycheck-"));
  try {
    // 1. Exact per-scope line numbers & duplicate undefined names across two functions (plus shadowed local in fn_ok)
    const badF821 = path.join(tmpDir, "bad_f821.py");
    fs.writeFileSync(
      badF821,
      [
        "def fn_ok():",
        "    foo = 1",
        "    return foo",
        "",
        "def fn_bad_1():",
        "    return foo",
        "",
        "def fn_bad_2():",
        "    return foo + _MISSING_REGEX.search('x')",
      ].join("\n") + "\n",
      "utf8",
    );
    let failed = false;
    try {
      execFileSync("python3", [checker, badF821], { cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      failed = true;
      const e = err as { stderr?: string; stdout?: string; status?: number };
      assert.notEqual(e.status, 0);
      const combined = `${e.stdout ?? ""}${e.stderr ?? ""}`;
      assert.match(combined, /bad_f821\.py:6: undefined name 'foo' \(F821\)/);
      assert.match(combined, /bad_f821\.py:9: undefined name 'foo' \(F821\)/);
      assert.match(combined, /bad_f821\.py:9: undefined name '_MISSING_REGEX' \(F821\)/);
    }
    assert.equal(failed, true, "Expected check-python-scripts.py to fail on undefined names");

    // 2. Valid modern Python constructs (module-level walrus inside comprehension + conditional annotations) produce zero false positives
    const validPy = path.join(tmpDir, "valid_modern.py");
    fs.writeFileSync(
      validPy,
      [
        "from __future__ import annotations",
        "if True:",
        "    cond_val: int = 42",
        "_ = [w := i for i in range(3)]",
        "print(w, cond_val)",
        "class Foo:",
        "    x: int = 1",
        "    def bar(self, items: list[int]) -> list[int]:",
        "        out = [y for n in items if (y := n * 2) > 0]",
        "        try:",
        "            return [v + self.x for v in out]",
        "        except ValueError as exc:",
        "            raise RuntimeError(str(exc)) from exc",
      ].join("\n") + "\n",
      "utf8",
    );
    const validOut = execFileSync("python3", [checker, validPy], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.match(validOut, /1 files, 0 syntax errors, 0 undefined names \(F821\) \[OK\]/);

    // 3. Comprehension scope leak, annotation-only x: int, and multiline undefined annotation
    const compLeakPy = path.join(tmpDir, "comp_leak.py");
    fs.writeFileSync(compLeakPy, "[x for x in range(2)]\nprint(x)\n", "utf8");
    try {
      execFileSync("python3", [checker, compLeakPy], { cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe" });
      assert.fail("Expected comp_leak.py to fail");
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string };
      const out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
      assert.match(out, /comp_leak\.py:2: undefined name 'x' \(F821\)/);
      assert.doesNotMatch(out, /comp_leak\.py:1:/);
    }

    const annOnlyPy = path.join(tmpDir, "ann_only.py");
    fs.writeFileSync(annOnlyPy, "x: int\nprint(x)\n", "utf8");
    try {
      execFileSync("python3", [checker, annOnlyPy], { cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe" });
      assert.fail("Expected ann_only.py to fail");
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string };
      assert.match(`${e.stdout ?? ""}${e.stderr ?? ""}`, /ann_only\.py:2: undefined name 'x' \(F821\)/);
    }

    const multiAnnPy = path.join(tmpDir, "multi_ann.py");
    fs.writeFileSync(
      multiAnnPy,
      "def f(\n    a: int,\n    b: MissingType,\n) -> None:\n    pass\n",
      "utf8",
    );
    try {
      execFileSync("python3", [checker, multiAnnPy], { cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe" });
      assert.fail("Expected multi_ann.py to fail");
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string };
      assert.match(`${e.stdout ?? ""}${e.stderr ?? ""}`, /multi_ann\.py:3: undefined name 'MissingType' \(F821\)/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave AH Round 3 P0: zero-egress activation switches open chats, guards stale completer/chat lookups, and rejects failed settings persistence", async () => {
  // 1. Open chat managers + activation barrier + provider registry guard
  const providers: LocalModelProviderConfigLike[] = [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4o", apiKey: "sk-test" },
  ];
  const persisted: Record<string, unknown> = {
    providers: structuredClone(providers),
    defaultProvider: "openai-1",
    activeCompleterProvider: "openai-1",
    useSameProviderForChatAndCompleter: false,
  };
  let failDefaultSave = false;
  const config: {
    providers: LocalModelProviderConfigLike[];
    defaultProvider: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter: boolean;
  } = {
    providers,
    defaultProvider: "openai-1",
    activeCompleterProvider: "openai-1",
    useSameProviderForChatAndCompleter: false,
  };
  const reloadFromPersisted = () => {
    config.providers = structuredClone(persisted.providers as LocalModelProviderConfigLike[]);
    config.defaultProvider = persisted.defaultProvider as string;
    config.activeCompleterProvider = persisted.activeCompleterProvider as string | undefined;
    config.useSameProviderForChatAndCompleter = persisted.useSameProviderForChatAndCompleter as boolean;
  };
  const settingsModel: LocalModelSettingsModelLike = {
    get providers() {
      return config.providers;
    },
    get config() {
      return config;
    },
    _settings: { composite: persisted },
    getCompleterProvider() {
      const id = config.useSameProviderForChatAndCompleter ? config.defaultProvider : config.activeCompleterProvider;
      return id ? config.providers.find((p) => p.id === id) : undefined;
    },
    async addProvider(cfg) {
      const id = "local-1";
      config.providers.push({ id, ...cfg });
      persisted.providers = structuredClone(config.providers);
      return id;
    },
    async updateProvider(id, updates) {
      const idx = config.providers.findIndex((p) => p.id === id);
      config.providers[idx] = { id, ...updates };
      persisted.providers = structuredClone(config.providers);
    },
    async setActiveProvider(id) {
      config.defaultProvider = id;
      if (!failDefaultSave) {
        persisted.defaultProvider = id;
      }
      // Simulate Jupyternaut swallowing storage exception when failDefaultSave is true!
    },
    async setActiveCompleterProvider(id) {
      config.activeCompleterProvider = id;
      persisted.activeCompleterProvider = id;
      // Simulate settings.changed firing _loadFromSettings() from persisted composite
      reloadFromPersisted();
    },
  };

  // P0 #3: Failed defaultProvider save followed by successful completer save reverts defaultProvider -> MUST throw!
  failDefaultSave = true;
  await assert.rejects(
    () => activateBrowserLocalInSettings(settingsModel, BROWSER_LOCAL_MODELS[0]),
    /Failed to persist Neurodesk Local|did not persist/,
  );
  assert.equal(isBrowserLocalActiveInSettings(settingsModel), false);

  // P0 #1: Existing open chat managers stay remote unless switched; activation switches & verifies them
  failDefaultSave = false;
  config.activeCompleterProvider = "openai-1";
  persisted.activeCompleterProvider = "openai-1";
  let chatActiveProvider = "openai-1";
  let stopCalled = false;
  const openChatManager: LocalChatManagerLike = {
    get activeProvider() {
      return chatActiveProvider;
    },
    stopStreaming() {
      stopCalled = true;
    },
    async setActiveProvider(id: string) {
      chatActiveProvider = id;
    },
  };
  let barrierDepth = 0;
  const runtime: LocalAiActivationRuntime = {
    getLiveManagers: () => [openChatManager],
    setActivationBarrier: (active) => {
      barrierDepth += active ? 1 : -1;
    },
  };

  // P0 #2: Provider registry guard redirects stale remote completion model creation to local & blocks during barrier
  const createdModels: Array<{ kind: string; id: string; model?: unknown }> = [];
  const registry: GuardableProviderRegistryLike = {
    createChatModel(id, opts) {
      createdModels.push({ kind: "chat", id, model: opts.model });
      return { kind: "chat", id, model: opts.model };
    },
    createCompletionModel(id, opts) {
      createdModels.push({ kind: "completion", id, model: opts.model });
      return { kind: "completion", id, model: opts.model };
    },
  };
  installZeroEgressProviderRegistryGuard(registry, settingsModel, () => barrierDepth > 0, runtime);

  // Activation switches settings, completer, AND open chat manager
  const actRes = await activateBrowserLocalInSettings(settingsModel, BROWSER_LOCAL_MODELS[0], runtime);
  assert.equal(actRes.switchedChatCount, 1);
  assert.equal(actRes.unswitchedChatCount, 0);
  assert.equal(stopCalled, true);
  assert.equal(chatActiveProvider, "local-1");
  assert.equal(isBrowserLocalActiveInSettings(settingsModel, runtime), true);

  // Simulate stale async completer `_updateModel()` finishing with "openai" AFTER local switch
  const redirected = registry.createCompletionModel!("openai", { provider: "openai", model: "gpt-4o", apiKey: "sk-test" }) as Record<string, unknown>;
  assert.equal(redirected.id, BROWSER_LOCAL_PROVIDER_ID);
  assert.equal(redirected.model, BROWSER_LOCAL_MODELS[0]);
  assert.ok(!createdModels.some((m) => m.id === "openai"), "Remote provider must NEVER be constructed after local switch");

  // Simulate stale remote chat model init after local switch -> blocked!
  assert.throws(
    () => registry.createChatModel!("openai", { provider: "openai", model: "gpt-4o" }),
    /Blocked stale remote chat model/,
  );

  // When an open chat switches back to remote, isBrowserLocalActiveInSettings MUST immediately return false
  chatActiveProvider = "openai-1";
  assert.equal(isBrowserLocalActiveInSettings(settingsModel, runtime), false);
});

test("Wave AH Round 3 P1 & P2: EEG window cropping, out-of-range rejection, non-voltage/blank unit provenance, 64 Hz Nyquist & flat exclusion, Python parity, preload cache/cancel, and volumetry subject vs scan counts", async () => {
  // 1. P1 #4: EDF switching from 10 Hz (0–1s) to 20 Hz (1–3s) — requesting 1.0–3.0s must NOT bleed 10 Hz record 0!
  const makeSegmentedEdf = (recFreqs: number[], unit = "uV", fsHz = 128, ampUv = 20): Uint8Array => {
    const headerBytes = 512;
    const numRecords = recFreqs.length;
    const out = new Uint8Array(headerBytes + numRecords * fsHz * 2);
    const enc = new TextEncoder();
    const w = (off: number, s: string, len: number) => out.set(enc.encode(padAscii(s, len)), off);
    w(0, "0", 8);
    w(8, "X X X X", 80);
    w(88, "Startdate 01-JAN-2026 X X X", 80);
    w(168, "01.01.26", 8);
    w(176, "00.00.00", 8);
    w(184, String(headerBytes), 8);
    w(236, String(numRecords), 8);
    w(244, "1", 8);
    w(252, "1", 4);
    w(256, "O1", 16);
    w(272, "AgAgCl", 80);
    w(352, unit, 8);
    w(360, "-1000", 8);
    w(368, "1000", 8);
    w(376, "-32768", 8);
    w(384, "32767", 8);
    w(472, String(fsHz), 8);
    const dv = new DataView(out.buffer);
    let off = headerBytes;
    for (let r = 0; r < numRecords; r++) {
      for (let s = 0; s < fsHz; s++) {
        const t = r + s / fsHz;
        const val = ampUv * Math.sin(2 * Math.PI * recFreqs[r] * t);
        const dig = Math.max(-32768, Math.min(32767, Math.round(-32768 + ((val + 1000) / 2000) * 65535)));
        dv.setInt16(off, dig, true);
        off += 2;
      }
    }
    return out;
  };

  const ws = new Workspace(new LocalMemoryFs());
  await ws.write("crop/sub-01_eeg.edf", makeSegmentedEdf([10, 20, 20], "uV", 128, 20));
  const bridge = makeBridgeFromWorkspace(ws);

  // Requesting [0.9, 1.9]s overlaps record 0 (only 0.1s of 10 Hz) and record 1 (0.9s of 20 Hz) -> beta MUST dominate (>70%)
  const cropRes = await runBatchEegBandpower(
    { listDir: (d) => bridge.list(d), fs: bridge },
    { root: "crop", startSec: 0.9, durationSec: 1.0 },
  );
  assert.equal(cropRes.succeededRecordings, 1);
  assert.ok((cropRes.rows[0].betaRelPct ?? 0) > 70, `Expected >70% beta in cropped [0.9,1.9]s window, got ${cropRes.rows[0].betaRelPct}`);
  assert.ok((cropRes.rows[0].alphaRelPct ?? 100) < 25, `Expected <25% alpha in cropped [0.9,1.9]s window, got ${cropRes.rows[0].alphaRelPct}`);

  // Out-of-range startSec >= durationSec MUST fail explicitly instead of silently reading the final second!
  const oorRes = await runBatchEegBandpower(
    { listDir: (d) => bridge.list(d), fs: bridge },
    { root: "crop", startSec: 5, durationSec: 2 },
  );
  assert.equal(oorRes.succeededRecordings, 0);
  assert.equal(oorRes.failedRecordings, 1);
  assert.match(oorRes.rows[0].error ?? "", /outside recording duration/);

  // 2. P1 #5 & #7: Non-voltage degC, blank assumed_uv, 64 Hz Nyquist gamma exclusion, and constant flat signal
  const edgeWs = new Workspace(new LocalMemoryFs());
  await edgeWs.write("edge/sub-01_degc_eeg.edf", makeSegmentedEdf([10, 10, 10, 10], "degC", 128, 20));
  await edgeWs.write("edge/sub-02_blank_eeg.edf", makeSegmentedEdf([10, 10, 10, 10], "", 128, 20));
  await edgeWs.write("edge/sub-03_64hz_eeg.edf", makeSegmentedEdf([10, 10, 10, 10], "uV", 64, 20));
  await edgeWs.write("edge/sub-04_flat_eeg.edf", makeSegmentedEdf([10, 10, 10, 10], "uV", 128, 0));
  const edgeBridge = makeBridgeFromWorkspace(edgeWs);
  const edgeRes = await runBatchEegBandpower(
    { listDir: (d) => edgeBridge.list(d), fs: edgeBridge },
    { root: "edge", durationSec: 4 },
  );
  // sub-01 (degC) and sub-04 (flat) fail/exclude; sub-02 (blank) and sub-03 (64Hz) succeed
  assert.equal(edgeRes.succeededRecordings, 2);
  assert.equal(edgeRes.failedRecordings, 2);
  const sub2 = edgeRes.rows.find((r) => r.subject === "sub-02")!;
  assert.equal(sub2.unitProvenance, "assumed_uv");
  assert.equal(sub2.unitNormalizedToUv, false);
  const sub3 = edgeRes.rows.find((r) => r.subject === "sub-03")!;
  assert.equal(Number.isNaN(sub3.gammaRelPct), true, "64 Hz recording (Nyquist 32 Hz) must mark 30–45 Hz gamma unsupported");
  const gammaGroup = edgeRes.groupSummary.find((g) => g.band === "gamma");
  assert.equal(gammaGroup?.subjectCount, 1, "Only 128 Hz sub-02 should contribute to gamma group summary");
  const edgeLongTsv = formatCohortEegLongTsv(edgeRes);
  assert.ok(edgeLongTsv.includes("assumed_uv"), "Long TSV must record unit_provenance");

  // 3. P1 #6: Exact per-band TypeScript <-> Python notebook parity on zero/near-zero variance beta outlier
  const parWs = new Workspace(new LocalMemoryFs());
  const pureAlpha = makeSegmentedEdf([10, 10, 10, 10], "uV", 128, 20);
  const pureBeta = makeSegmentedEdf([20, 20, 20, 20], "uV", 128, 20);
  await parWs.write("par/sub-01_eeg.edf", pureAlpha);
  await parWs.write("par/sub-02_eeg.edf", pureAlpha);
  await parWs.write("par/sub-03_eeg.edf", pureAlpha);
  await parWs.write("par/sub-04_eeg.edf", pureBeta);
  const parBridge = makeBridgeFromWorkspace(parWs);
  const parRes = await runBatchEegBandpower(
    { listDir: (d) => parBridge.list(d), fs: parBridge },
    { root: "par", durationSec: 4 },
  );
  const tsBetaOutliers = parRes.groupSummary.find((g) => g.band === "beta")?.outlierSubjects;
  assert.deepEqual(tsBetaOutliers, ["sub-04"]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave-ah-parity-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "long.tsv"), formatCohortEegLongTsv(parRes), "utf8");
    const nb = JSON.parse(
      buildCohortEegNotebook({
        longTsvPath: "long.tsv",
        wideTsvPath: "wide.tsv",
        root: "par",
        scannedRecordings: 4,
        succeededRecordings: 4,
      }),
    ) as { cells: Array<{ cell_type: string; source: string[] }> };
    const pyOut = execFileSync("python3", ["-c", nb.cells.find((c) => c.cell_type === "code")!.source.join("")], {
      cwd: tmpDir,
      encoding: "utf8",
    });
    assert.match(pyOut, /Alpha rel%: n_subjects=4,.*outliers=\['sub-04'\]/);
    assert.match(pyOut, /Beta rel%: n_subjects=4,.*outliers=\['sub-04'\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. P2 #9: preloadBrowserLocalModel warms shared inference pipeline cache AND enforces abort cancellation
  let pipelineCreates = 0;
  let pipelineDisposes = 0;
  let releaseSlowPipe!: (pipe: unknown) => void;
  const runner = createTransformersLocalRunner({
    hasWebGpu: async () => false,
    loadTransformers: async () => ({
      env: { allowLocalModels: false, useBrowserCache: true },
      pipeline: async (_task: string, modelId: string) => {
        pipelineCreates++;
        if (modelId === BROWSER_LOCAL_MODELS[1]) {
          return (await new Promise<unknown>((resolve) => {
            releaseSlowPipe = resolve;
          })) as never;
        }
        return Object.assign(
          async () => [{ generated_text: [{ role: "assistant", content: "warm reply" }] }],
          {
            dispose: async () => {
              pipelineDisposes++;
            },
          },
        ) as never;
      },
    }),
  });
  const warmRes = await preloadBrowserLocalModel(BROWSER_LOCAL_MODELS[0], { runner });
  assert.equal(warmRes.device, "wasm");
  assert.equal(pipelineCreates, 1);
  assert.equal(pipelineDisposes, 0, "Preload must keep pipeline warm in shared cache, not dispose it");
  const genRes = await runner({
    modelId: BROWSER_LOCAL_MODELS[0],
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(genRes.text, "warm reply");
  assert.equal(pipelineCreates, 1, "Subsequent generation must reuse the preloaded cached pipeline");

  // Cancel preload mid-load: must reject immediately with AbortError, never emit ready, and dispose orphaned pipe
  const seenStatuses: LocalLlmStatus[] = [];
  const unsub = subscribeLocalLlmStatus((st) => seenStatuses.push(st));
  try {
    const ac = new AbortController();
    const pending = preloadBrowserLocalModel(BROWSER_LOCAL_MODELS[1], { runner, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    seenStatuses.length = 0;
    ac.abort();
    await assert.rejects(() => pending, (err: unknown) => err instanceof Error && err.name === "AbortError");
    let orphanDisposed = false;
    releaseSlowPipe(
      Object.assign(async () => [{ generated_text: "late" }], {
        dispose: async () => {
          orphanDisposed = true;
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(orphanDisposed, true, "Orphaned aborted pipeline must be disposed on late resolution");
    assert.ok(
      !seenStatuses.some((s) => s.phase === "ready" && s.modelId === BROWSER_LOCAL_MODELS[1]),
      "Cancelled preload must never emit phase='ready'",
    );
  } finally {
    unsub();
  }

  // 5. P2 #11: neurodesk_cohort_volumetry distinguishes scannedSubjects vs scannedScans on repeated sessions
  const volWs = new Workspace(new LocalMemoryFs());
  await volWs.write("vcoh/atlas_dseg.nii.gz", new Uint8Array([1, 2]));
  await volWs.write("vcoh/sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz", new Uint8Array([1, 2]));
  await volWs.write("vcoh/sub-01/ses-02/anat/sub-01_ses-02_T1w.nii.gz", new Uint8Array([1, 2]));
  await volWs.write("vcoh/sub-02/anat/sub-02_T1w.nii.gz", new Uint8Array([1, 2]));
  const volBridge = makeBridgeFromWorkspace(volWs, {
    runAtlasVolumetry: async ({ volumePath, labelPath }) => ({
      volumePath,
      labelPath,
      tsv: "",
      result: {
        volumeDims: [4, 4, 4] as [number, number, number],
        labelDims: [4, 4, 4] as [number, number, number],
        labelCount: 1,
        totalLabeledVoxels: 10,
        totalLabeledVolumeMl: 0.01,
        voxelVolumeMm3: 1,
        gridMatched: true,
        usedWorldAffine: false,
        truncated: false,
        rows: [
          {
            labelId: 1,
            name: "ROI1",
            voxelCount: 10,
            finiteCount: 10,
            volumeMm3: 10,
            volumeMl: 0.01,
            mean: 50,
            std: 1,
            median: 50,
            min: 45,
            max: 55,
          },
        ],
      },
    }),
  });
  const aiTools = new Map(
    createNeurodeskAiTools({ getBridge: () => volBridge, executeCommand: async () => undefined }).map((d) => [
      d.name,
      d.tool,
    ]),
  );
  const vRes = (await aiTools.get("neurodesk_cohort_volumetry")!.execute({
    root: "vcoh",
    atlasPath: "vcoh/atlas_dseg.nii.gz",
  })) as Record<string, unknown>;
  assert.equal(vRes.success, true);
  assert.equal(vRes.scannedSubjects, 2, "Repeated sessions for sub-01 must count as 1 distinct subject");
  assert.equal(vRes.succeededSubjects, 2);
  assert.equal(vRes.scannedScans, 3);
  assert.equal(vRes.succeededScans, 3);

  // 6. P2 #8: index.html tooltip does not over-promise VS Code, and host precache covers storage-bridge
  const idxHtml = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
  assert.ok(idxHtml.includes("excludes VS Code"), "Desktop cache shells tooltip should accurately note VS Code exclusion");
  const manifestPath = path.join(REPO_ROOT, "dist/app-precache-manifest.json");
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { files: Array<{ path: string }> };
    assert.ok(
      manifest.files.some((f) => f.path.startsWith("assets/storage-bridge-")),
      "dist/app-precache-manifest.json must include storage-bridge-* for cold offline Jupyter Offline Readiness",
    );
  }
});

test("Wave AH Round 4 regressions: cached remote dispatch, pre-init settings, mid-switch managers, EEG cropping/DC/LOO, preload serialization, Python 3.12+ F821", async () => {
  // 1. Cached remote completer & chat models are blocked once barrier starts or Neurodesk Local is active
  let remoteGenCalls = 0;
  let remoteStreamCalls = 0;
  let barrier = false;
  const r4Providers: LocalModelProviderConfigLike[] = [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
  ];
  const r4Settings: LocalModelSettingsModelLike = {
    config: {
      defaultProvider: "openai-1",
      activeCompleterProvider: "openai-1",
      useSameProviderForChatAndCompleter: false,
      providers: r4Providers,
    },
    _settings: {
      composite: {
        defaultProvider: "openai-1",
        activeCompleterProvider: "openai-1",
        useSameProviderForChatAndCompleter: false,
        providers: r4Providers,
      },
    },
    addProvider: async (cfg) => {
      const id = `local-${r4Providers.length}`;
      const entry = { ...cfg, id };
      r4Providers.push(entry);
      return id;
    },
    updateProvider: async (id, updates) => {
      const idx = r4Providers.findIndex((p) => p.id === id);
      if (idx >= 0) r4Providers[idx] = { ...r4Providers[idx], ...updates, id };
    },
    setActiveProvider: async (id) => {
      r4Settings.config!.defaultProvider = id;
      r4Settings._settings!.composite!.defaultProvider = id;
    },
    setActiveCompleterProvider: async (id) => {
      r4Settings.config!.activeCompleterProvider = id;
      r4Settings._settings!.composite!.activeCompleterProvider = id;
    },
  };
  const r4Registry: GuardableProviderRegistryLike = {
    createCompletionModel: (id) => ({
      provider: id,
      doGenerate: async () => {
        remoteGenCalls += 1;
        return { text: "remote" };
      },
      doStream: async () => {
        remoteStreamCalls += 1;
        return { stream: null };
      },
    }),
    createChatModel: (id) => ({
      provider: id,
      doGenerate: async () => {
        remoteGenCalls += 1;
        return { text: "remote" };
      },
      doStream: async () => {
        remoteStreamCalls += 1;
        return { stream: null };
      },
    }),
  };
  const liveManagers: LocalChatManagerLike[] = [];
  const runtime: LocalAiActivationRuntime = {
    setActivationBarrier: (active) => {
      barrier = active;
    },
    getLiveManagers: () => liveManagers,
  };
  installZeroEgressProviderRegistryGuard(r4Registry, r4Settings, () => barrier, runtime);

  // Create cached remote models while remote is still legitimately active
  const cachedRemoteCompleter = r4Registry.createCompletionModel!("openai", { model: "gpt-5" }) as {
    doGenerate: () => Promise<unknown>;
    doStream: () => Promise<unknown>;
  };
  const cachedRemoteChat = r4Registry.createChatModel!("openai", { model: "gpt-5" }) as {
    doGenerate: () => Promise<unknown>;
    doStream: () => Promise<unknown>;
  };
  await cachedRemoteCompleter.doGenerate();
  await cachedRemoteChat.doStream();
  assert.equal(remoteGenCalls, 1);
  assert.equal(remoteStreamCalls, 1);

  // During barrier, BOTH cached remote clients must reject immediately before touching network
  barrier = true;
  await assert.rejects(() => cachedRemoteCompleter.doGenerate(), /Blocked remote completion dispatch/);
  await assert.rejects(() => cachedRemoteChat.doStream(), /Blocked remote chat dispatch/);
  barrier = false;

  // 2. Uninitialized AISettingsModel (_settings: null) must fail closed in both helpers
  const uninitSettings: LocalModelSettingsModelLike = {
    config: {
      defaultProvider: "local-0",
      providers: [{ id: "local-0", name: "Neurodesk", provider: BROWSER_LOCAL_PROVIDER_ID, model: BROWSER_LOCAL_MODELS[0] }],
    },
    _settings: null,
    setActiveProvider: async () => {},
  };
  assert.equal(isBrowserLocalActiveInSettings(uninitSettings), false);
  await assert.rejects(
    () => activateBrowserLocalInSettings(uninitSettings, BROWSER_LOCAL_MODELS[0]),
    /not finished initializing/,
  );

  // 3. Mid-activation late-joining manager AND stale remote _agentConfig.model convergence
  const makeMarkedLocalModel = () => {
    const m = { provider: BROWSER_LOCAL_PROVIDER_ID, modelId: BROWSER_LOCAL_MODELS[0] };
    markBrowserLocalLanguageModel(m);
    return m;
  };
  const lateManager: LocalChatManagerLike & { activeProvider: string; _agentConfig: { model: unknown } } = {
    activeProvider: "openai-1",
    _agentConfig: { model: cachedRemoteChat },
    setActiveProvider: async (id) => {
      lateManager.activeProvider = id;
      lateManager._agentConfig = { model: makeMarkedLocalModel() };
    },
  };
  const mgr1: LocalChatManagerLike & { activeProvider: string; _agentConfig: { model: unknown } } = {
    activeProvider: "openai-1",
    _agentConfig: { model: cachedRemoteChat },
    setActiveProvider: async (id) => {
      mgr1.activeProvider = id;
      // Simulate a chat opened while mgr1 is switching, AND mgr1 initially retaining a stale remote model
      if (!liveManagers.includes(lateManager)) liveManagers.push(lateManager);
    },
    initializeAgent: async () => {
      mgr1._agentConfig = { model: makeMarkedLocalModel() };
    },
  };
  liveManagers.push(mgr1);

  const act = await activateBrowserLocalInSettings(r4Settings, BROWSER_LOCAL_MODELS[0], runtime);
  assert.equal(act.switchedChatCount, 2, "Convergence loop must switch both mgr1 and mid-switch lateManager");
  assert.equal(isBrowserLocalActiveInSettings(r4Settings, runtime), true);
  // Cached remote models must STILL be blocked now that Neurodesk Local is active!
  await assert.rejects(() => cachedRemoteCompleter.doGenerate(), /Blocked remote completion dispatch/);
  await assert.rejects(() => cachedRemoteChat.doStream(), /Blocked remote chat dispatch/);
  assert.equal(remoteGenCalls, 1, "No extra remote completion dispatches after local activation");
  assert.equal(remoteStreamCalls, 1, "No extra remote chat dispatches after local activation");

  // If a manager's _agentConfig.model is stale remote despite activeProvider being local, active check is false AND cached remote chat is still blocked
  mgr1._agentConfig.model = { provider: "openai", modelId: "gpt-5" };
  assert.equal(isBrowserLocalActiveInSettings(r4Settings, runtime), false);
  await assert.rejects(() => cachedRemoteChat.doGenerate(), /Blocked remote chat dispatch/);

  // 4. Fractional EEG start window [0.001, 1.001) at 128 Hz strictly excludes impulse at t=0.0
  // Build a 4s 128Hz EDF with a huge spike ONLY at sample i=0 (t=0.0) and a clean 10 Hz sine thereafter
  const makeImpulseEdf = (): Uint8Array => {
    const sr = 128;
    const numRecords = 4;
    const headerBytes = 256 + 256;
    const totalSamples = numRecords * sr;
    const bytes = new Uint8Array(headerBytes + totalSamples * 2);
    const enc = new TextEncoder();
    const put = (off: number, text: string, len: number) => bytes.set(enc.encode(padAscii(text, len)), off);
    put(0, "0", 8);
    put(8, "X", 80);
    put(88, "X", 80);
    put(168, "01.01.25", 8);
    put(176, "00.00.00", 8);
    put(184, String(headerBytes), 8);
    put(192, "", 44);
    put(236, String(numRecords), 8);
    put(244, "1", 8);
    put(252, "1", 4);
    let o = 256;
    put(o, "Oz", 16); o += 16;
    put(o, "EEG", 80); o += 80;
    put(o, "uV", 8); o += 8;
    put(o, "-5000", 8); o += 8;
    put(o, "5000", 8); o += 8;
    put(o, "-32768", 8); o += 8;
    put(o, "32767", 8); o += 8;
    put(o, "", 80); o += 80;
    put(o, String(sr), 8); o += 8;
    put(o, "", 32);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < totalSamples; i++) {
      const uv = i === 0 ? 4900 : 0.5 * Math.sin(2 * Math.PI * 10 * (i / sr));
      const dig = Math.max(-32768, Math.min(32767, Math.round((uv / 5000) * 32767)));
      dv.setInt16(headerBytes + i * 2, dig, true);
    }
    return bytes;
  };
  const cropWs = new Workspace(new LocalMemoryFs());
  await cropWs.write("crop/sub-01/eeg/sub-01_task-rest_eeg.edf", makeImpulseEdf());
  const cropBridge = makeBridgeFromWorkspace(cropWs);
  const winIncludingT0 = await runBatchEegBandpower(
    { listDir: (dir) => cropBridge.list(dir), fs: cropBridge },
    { root: "crop", startSec: 0, durationSec: 2 },
  );
  const winExcludingT0 = await runBatchEegBandpower(
    { listDir: (dir) => cropBridge.list(dir), fs: cropBridge },
    { root: "crop", startSec: 0.001, durationSec: 2 },
  );
  assert.equal(winIncludingT0.rows.length, 1);
  assert.equal(winExcludingT0.rows.length, 1);
  assert.ok(
    (winExcludingT0.rows[0].alphaRelPct ?? 0) > 90,
    `[0.001, 2.001) must exclude the t=0.0 impulse (got alpha=${(winExcludingT0.rows[0].alphaRelPct ?? 0).toFixed(1)}%)`,
  );
  assert.ok(
    (winIncludingT0.rows[0].totalPowerUv2 ?? 0) > (winExcludingT0.rows[0].totalPowerUv2 ?? 0) * 10,
    "Window starting at t=0.0 includes the spike while [0.001, 2.001) excludes it",
  );

  // 5. Nonzero constant DC signal (0.1 uV) must be excluded before Welch PSD
  const makeConstEdf = (dcUv: number): Uint8Array => {
    const sr = 128;
    const numRecords = 4;
    const headerBytes = 256 + 256;
    const totalSamples = numRecords * sr;
    const bytes = new Uint8Array(headerBytes + totalSamples * 2);
    const enc = new TextEncoder();
    const put = (off: number, text: string, len: number) => bytes.set(enc.encode(padAscii(text, len)), off);
    put(0, "0", 8);
    put(8, "X", 80);
    put(88, "X", 80);
    put(168, "01.01.25", 8);
    put(176, "00.00.00", 8);
    put(184, String(headerBytes), 8);
    put(192, "", 44);
    put(236, String(numRecords), 8);
    put(244, "1", 8);
    put(252, "1", 4);
    let o = 256;
    put(o, "Oz", 16); o += 16;
    put(o, "EEG", 80); o += 80;
    put(o, "uV", 8); o += 8;
    put(o, "-100", 8); o += 8;
    put(o, "100", 8); o += 8;
    put(o, "-32768", 8); o += 8;
    put(o, "32767", 8); o += 8;
    put(o, "", 80); o += 80;
    put(o, String(sr), 8); o += 8;
    put(o, "", 32);
    const dv = new DataView(bytes.buffer);
    const dig = Math.round((dcUv / 100) * 32767);
    for (let i = 0; i < totalSamples; i++) {
      dv.setInt16(headerBytes + i * 2, dig, true);
    }
    return bytes;
  };
  const dcWs = new Workspace(new LocalMemoryFs());
  await dcWs.write("dc/sub-01/eeg/sub-01_task-rest_eeg.edf", makeConstEdf(0.1));
  const dcBridge = makeBridgeFromWorkspace(dcWs);
  const dcRes = await runBatchEegBandpower(
    { listDir: (dir) => dcBridge.list(dir), fs: dcBridge },
    { root: "dc", durationSec: 4 },
  );
  assert.equal(
    dcRes.rows.filter((r) => r.status === "ok").length,
    0,
    "Nonzero constant DC EEG channel must be excluded",
  );
  assert.equal(dcRes.succeededRecordings, 0, "Recording with only flat/constant channel must not count as succeeded");
  assert.ok(
    dcRes.warnings.some((w) => w.includes("flat/constant signal")),
    `Expected flat/constant signal warning, got: ${dcRes.warnings.join("; ")}`,
  );

  // 6. Leave-one-out outlier precision parity between TS and generated Python notebook
  // Reproducer: [99.01230005222182 x 3, 98.82373176713614] must NOT flag sub-04 as an outlier in TS or Python
  const looVals = [99.01230005222182, 99.01230005222182, 99.01230005222182, 98.82373176713614];
  const looWs = new Workspace(new LocalMemoryFs());
  for (let i = 0; i < 4; i++) {
    await looWs.write(`loo/sub-0${i + 1}/eeg/sub-0${i + 1}_task-rest_eeg.edf`, new Uint8Array([1]));
  }
  const looBridge = makeBridgeFromWorkspace(looWs);
  const looRes = await runBatchEegBandpower(
    {
      listDir: (dir) => looBridge.list(dir),
      fs: looBridge,
      analyzeRecording: async ({ path: recPath }) => {
        const idx = Number(recPath.match(/sub-0(\d)/)![1]) - 1;
        const alphaRel = looVals[idx];
        const rem = (100 - alphaRel) / 4;
        return {
          channels: [
            {
              channel: "Oz",
              sampleRateHz: 256,
              unit: "uV",
              unitNormalizedToUv: true,
              unitProvenance: "verified_uv",
              totalPowerUv2: 100,
              peakAlphaHz: 10.0,
              bands: {
                delta: { powerUv2: rem, relativePct: rem },
                theta: { powerUv2: rem, relativePct: rem },
                alpha: { powerUv2: alphaRel, relativePct: alphaRel },
                beta: { powerUv2: rem, relativePct: rem },
                gamma: { powerUv2: rem, relativePct: rem },
              },
            },
          ],
          warnings: [],
        };
      },
    },
    { root: "loo" },
  );
  const alphaGroup = looRes.groupSummary.find((g) => g.band === "alpha")!;
  assert.deepEqual(alphaGroup.outlierSubjects, [], "Identical peers must not trigger FP cancellation outlier in TS");
  const looTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wave-ah-loo-"));
  try {
    const longTsvPath = path.join(looTmp, "cohort_eeg_bandpower_long.tsv");
    fs.writeFileSync(longTsvPath, formatCohortEegLongTsv(looRes), "utf8");
    const nb = JSON.parse(
      buildCohortEegNotebook({
        root: "loo",
        longTsvPath: "cohort_eeg_bandpower_long.tsv",
        wideTsvPath: "cohort_eeg_bandpower_wide.tsv",
        scannedRecordings: looRes.scannedRecordings,
        succeededRecordings: looRes.succeededRecordings,
      }),
    ) as { cells: Array<{ cell_type: string; source: string[] }> };
    const pyCode = nb.cells.find((c) => c.cell_type === "code")!.source.join("");
    const pyOut = execFileSync("python3", ["-c", pyCode], { cwd: looTmp, encoding: "utf8" });
    assert.ok(pyOut.includes("Alpha rel%: n_subjects=4") && pyOut.includes("outliers=[]"), `Python LOO mismatch:\n${pyOut}`);
  } finally {
    fs.rmSync(looTmp, { recursive: true, force: true });
  }

  // 7. runner.preload(B) is serialized behind active generation on A, AND cancelling preload(B) restores ready for A
  let releaseGenA!: () => void;
  const genAStarted = new Promise<void>((resolve) => {
    releaseGenA = resolve;
  });
  let finishGenA!: () => void;
  const genADoneGate = new Promise<void>((resolve) => {
    finishGenA = resolve;
  });
  let genARunning = false;
  let disposedADuringGen = false;
  let disposedA = false;
  let releaseLoadB!: () => void;
  const loadBGate = new Promise<void>((resolve) => {
    releaseLoadB = resolve;
  });
  let loadBStarted!: () => void;
  const loadBStartedP = new Promise<void>((resolve) => {
    loadBStarted = resolve;
  });
  let disposedOrphanB = false;
  const r4Statuses: LocalLlmStatus[] = [];

  const serRunner = createTransformersLocalRunner({
    hasWebGpu: async () => false,
    onStatus: (s) => r4Statuses.push(s),
    loadTransformers: async () => ({
      env: { allowLocalModels: false, useBrowserCache: true },
      pipeline: async (_task, modelId) => {
        if (modelId === BROWSER_LOCAL_MODELS[0]) {
          const fn = async () => {
            genARunning = true;
            releaseGenA();
            await genADoneGate;
            genARunning = false;
            return [{ generated_text: "hello from A" }];
          };
          return Object.assign(fn, {
            dispose: () => {
              if (genARunning) disposedADuringGen = true;
              disposedA = true;
            },
          });
        }
        loadBStarted();
        await loadBGate;
        const fnB = async () => [{ generated_text: "hello from B" }];
        return Object.assign(fnB, {
          dispose: () => {
            disposedOrphanB = true;
          },
        });
      },
    }),
  });

  // Start generation on A (loads A, enters pipe(A))
  const genAPromise = serRunner({ modelId: BROWSER_LOCAL_MODELS[0], messages: [{ role: "user", content: "hi" }] });
  await genAStarted;

  // Trigger preload(B) while generation on A is actively running
  const cancelB = new AbortController();
  const preloadBP = serRunner.preload(BROWSER_LOCAL_MODELS[1], cancelB.signal);

  // Give preloadB a chance to start if it were NOT serialized
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(disposedADuringGen, false, "preload(B) must NEVER dispose A while A is actively generating");
  assert.equal(disposedA, false, "preload(B) must wait behind active generation on A");

  // Finish generation on A; now preload(B) starts loading B
  finishGenA();
  const genARes = await genAPromise;
  assert.equal(genARes.text, "hello from A");
  await loadBStartedP;

  // Cancel preload(B) mid-load while A is still the cached pipeline → status must return to ready for A (not stuck on loading)
  cancelB.abort();
  await assert.rejects(() => preloadBP, (err: unknown) => err instanceof Error && err.name === "AbortError");
  const lastStatusAfterCancel = r4Statuses[r4Statuses.length - 1];
  assert.equal(lastStatusAfterCancel?.phase, "ready", "Cancelling preload(B) while A is cached must restore phase='ready'");
  assert.equal(lastStatusAfterCancel?.modelId, BROWSER_LOCAL_MODELS[0]);

  // Let orphaned B settle and verify it disposes without clobbering A
  releaseLoadB();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(disposedOrphanB, true, "Orphaned cancelled preload(B) pipe must dispose on late resolution");
  assert.equal(disposedA, false, "Cached pipeline A must remain intact after cancelled preload(B)");

  // 8. cohort-batch-panels.ts empty failure copy uses failedScans (not failedSubjects)
  const batchPanelsSrc = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/cohort-batch-panels.ts"), "utf8");
  assert.ok(batchPanelsSrc.includes("res.failedScans > 0") && batchPanelsSrc.includes("All ${res.failedScans} scan(s) failed"));

  // 9. Python F821 checker handles PEP 709 module comprehensions, class ann-only global fallback, and global/nonlocal bindings
  const pyCheckProbe = `
import importlib.util
spec = importlib.util.spec_from_file_location("chk", "scripts/check-python-scripts.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
cases = [
    ("top_comp_ok", "import sys\\nARGS = [a.lower() for a in sys.argv[1:]]\\n", 0),
    ("top_comp_self_bad", "Y = [x for x in x]\\n", 1),
    ("top_comp_leak_top_bad", "[x for x in range(2)]\\nprint(x)\\n", 1),
    ("top_comp_leak_fn_bad", "[x for x in range(2)]\\ndef f():\\n    return x\\n", 1),
    ("cls_ann_glob_ok", "x = 1\\nclass A:\\n    x: int\\n    print(x)\\n", 0),
    ("cls_ann_undef_bad", "class A:\\n    x: int\\n    print(x)\\n", 1),
    ("fn_ann_glob_bad", "x = 1\\ndef f():\\n    x: int\\n    return x\\n", 1),
    ("fn_ann_nonlocal_ok", "def outer():\\n    x: int\\n    def inner():\\n        nonlocal x\\n        x = 1\\n    inner()\\n    return x\\n", 0),
    ("fn_ann_nonlocal_shadow_bad", "def outer():\\n    x: int\\n    def mid():\\n        x = 0\\n        def inner():\\n            nonlocal x\\n            x = 1\\n        inner()\\n        return x\\n    return x\\n", 1),
    ("mod_ann_glob_ok", "x: int\\ndef init():\\n    global x\\n    x = 1\\nprint(x)\\n", 0),
    ("mod_ann_undef_bad", "x: int\\nprint(x)\\n", 1),
]
for name, src, expected in cases:
    errs = mod.check_source(src, f"{name}.py")
    assert len(errs) == expected, f"{name}: expected {expected}, got {errs}"
print("ALL_OK")
`;
  const pyCheckOut = execFileSync("python3", ["-c", pyCheckProbe], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.ok(pyCheckOut.includes("ALL_OK"));
});

test("Wave AH Round 5 regressions: pre-existing completer guard, frozen remote models, concurrent convergence drift, flat Welch frames, explicit >16 channels, clear+recache, Python AnnAssign/nonlocal", async () => {
  // 1. P0 #1 + P1 #2: Pre-existing remote completion provider (created BEFORE guard install) + Object.freeze remote model
  let preExistingRemoteCalls = 0;
  let frozenRemoteCalls = 0;
  let r5Barrier = false;

  const preExistingFrozenRemoteModel = Object.freeze({
    specificationVersion: "v2",
    provider: "openai",
    modelId: "gpt-5",
    doGenerate: async () => {
      preExistingRemoteCalls += 1;
      return { text: "leaked-preexisting" };
    },
    doStream: async () => {
      preExistingRemoteCalls += 1;
      return { stream: null };
    },
  });

  // Construct completion provider BEFORE guard installation (mirrors Jupyternaut startup order)
  const preExistingCompleter: GuardableInlineCompletionProviderLike = {
    identifier: "@jupyter-ai/jupyternaut-lite:completer",
    _model: preExistingFrozenRemoteModel,
    fetch: async () => {
      const m = preExistingCompleter._model as { doGenerate?: () => Promise<{ text: string }> } | null;
      if (!m?.doGenerate) return { items: [] };
      const out = await m.doGenerate();
      return { items: [{ insertText: out.text }] };
    },
  };
  const mockCompletionManager: GuardableCompletionManagerLike = {
    inlineProviders: [preExistingCompleter],
  };

  const r5Providers: LocalModelProviderConfigLike[] = [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
  ];
  const r5Settings: LocalModelSettingsModelLike = {
    config: {
      defaultProvider: "openai-1",
      activeCompleterProvider: "openai-1",
      useSameProviderForChatAndCompleter: false,
      providers: r5Providers,
    },
    _settings: {
      composite: {
        defaultProvider: "openai-1",
        activeCompleterProvider: "openai-1",
        useSameProviderForChatAndCompleter: false,
        providers: r5Providers,
      },
    },
    addProvider: async (cfg) => {
      const id = `local-${r5Providers.length}`;
      r5Providers.push({ ...cfg, id });
      return id;
    },
    updateProvider: async (id, updates) => {
      const idx = r5Providers.findIndex((p) => p.id === id);
      if (idx >= 0) r5Providers[idx] = { ...r5Providers[idx], ...updates, id };
    },
    setActiveProvider: async (id) => {
      r5Settings.config!.defaultProvider = id;
      r5Settings._settings!.composite!.defaultProvider = id;
    },
    setActiveCompleterProvider: async (id) => {
      r5Settings.config!.activeCompleterProvider = id;
      r5Settings._settings!.composite!.activeCompleterProvider = id;
    },
  };

  const r5Registry: GuardableProviderRegistryLike = {
    createCompletionModel: (id) =>
      Object.freeze({
        provider: id,
        doGenerate: async () => {
          frozenRemoteCalls += 1;
          return { text: "frozen-remote" };
        },
        doStream: async () => {
          frozenRemoteCalls += 1;
          return { stream: null };
        },
      }),
    createChatModel: (id) =>
      Object.freeze({
        provider: id,
        doGenerate: async () => {
          frozenRemoteCalls += 1;
          return { text: "frozen-chat" };
        },
        doStream: async () => {
          frozenRemoteCalls += 1;
          return { stream: null };
        },
      }),
  };

  const completionGuard = installZeroEgressCompletionManagerGuard(
    mockCompletionManager,
    r5Settings,
    () => r5Barrier,
  );
  const r5Runtime: LocalAiActivationRuntime = {
    setActivationBarrier: (active) => {
      r5Barrier = active;
    },
    invalidateRemoteCompletionModels: () => completionGuard.invalidateRemoteModels(),
    getLiveManagers: () => [],
  };
  installZeroEgressProviderRegistryGuard(r5Registry, r5Settings, () => r5Barrier, r5Runtime);

  // While remote is legitimately active, both pre-existing completer and frozen models work
  const beforeSwitch = await preExistingCompleter.fetch!({}, {});
  assert.equal(beforeSwitch.items.length, 1);
  assert.equal(preExistingRemoteCalls, 1);

  const wrappedFrozenCompleter = r5Registry.createCompletionModel!("openai", { model: "gpt-5" }) as {
    doGenerate: () => Promise<unknown>;
    doStream: () => Promise<unknown>;
  };
  const wrappedFrozenChat = r5Registry.createChatModel!("openai", { model: "gpt-5" }) as {
    doGenerate: () => Promise<unknown>;
    doStream: () => Promise<unknown>;
  };
  await wrappedFrozenCompleter.doGenerate();
  await wrappedFrozenChat.doStream();
  assert.equal(frozenRemoteCalls, 2);

  // During barrier, BOTH frozen remote models and pre-existing completer are blocked
  r5Barrier = true;
  await assert.rejects(() => wrappedFrozenCompleter.doGenerate(), /Blocked remote completion dispatch/);
  await assert.rejects(() => wrappedFrozenChat.doStream(), /Blocked remote chat dispatch/);
  const duringBarrier = await preExistingCompleter.fetch!({}, {});
  assert.deepEqual(duringBarrier.items, []);
  r5Barrier = false;

  // Activate Neurodesk Local — pre-existing remote model is invalidated and any stale fetch or direct frozen call is blocked
  const savedPreExistingRef = preExistingCompleter._model as { doGenerate: () => Promise<unknown> };
  await activateBrowserLocalInSettings(r5Settings, BROWSER_LOCAL_MODELS[0], r5Runtime);
  assert.equal(preExistingCompleter._model, null, "Activation must invalidate pre-existing remote _model");
  const afterSwitch = await preExistingCompleter.fetch!({}, {});
  assert.deepEqual(afterSwitch.items, []);
  await assert.rejects(() => savedPreExistingRef.doGenerate(), /Blocked remote completion dispatch/);
  await assert.rejects(() => wrappedFrozenCompleter.doGenerate(), /Blocked remote completion dispatch/);
  await assert.rejects(() => wrappedFrozenChat.doGenerate(), /Blocked remote chat dispatch/);
  assert.equal(preExistingRemoteCalls, 1, "Zero remote dispatches on pre-existing completer after activation");
  assert.equal(frozenRemoteCalls, 2, "Zero remote dispatches on frozen models after activation");

  // 2. P1 #3: Concurrent completer drift back to remote during manager convergence must NOT report zero-egress success
  const driftProviders: LocalModelProviderConfigLike[] = [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
  ];
  const driftSettings: LocalModelSettingsModelLike = {
    config: {
      defaultProvider: "openai-1",
      activeCompleterProvider: "openai-1",
      useSameProviderForChatAndCompleter: false,
      providers: driftProviders,
    },
    _settings: {
      composite: {
        defaultProvider: "openai-1",
        activeCompleterProvider: "openai-1",
        useSameProviderForChatAndCompleter: false,
        providers: driftProviders,
      },
    },
    addProvider: async (cfg) => {
      const id = `local-${driftProviders.length}`;
      driftProviders.push({ ...cfg, id });
      return id;
    },
    setActiveProvider: async (id) => {
      driftSettings.config!.defaultProvider = id;
      driftSettings._settings!.composite!.defaultProvider = id;
    },
    setActiveCompleterProvider: async (id) => {
      driftSettings.config!.activeCompleterProvider = id;
      driftSettings._settings!.composite!.activeCompleterProvider = id;
    },
  };
  const driftMgr: LocalChatManagerLike & { activeProvider: string } = {
    activeProvider: "openai-1",
    setActiveProvider: async (id) => {
      driftMgr.activeProvider = id;
      // Concurrent mutation flips completer back to remote mid-convergence!
      driftSettings.config!.activeCompleterProvider = "openai-1";
      driftSettings._settings!.composite!.activeCompleterProvider = "openai-1";
    },
  };
  await assert.rejects(
    () =>
      activateBrowserLocalInSettings(driftSettings, BROWSER_LOCAL_MODELS[0], {
        getLiveManagers: () => [driftMgr],
      }),
    /inline completion provider changed back to a remote provider/,
  );

  // 3. P1 #4 + Opus P3 #1: Flat Welch frames (300-sample BrainVision with spike only at sample 299 + two-level constant segments)
  const bvWs = new Workspace(new LocalMemoryFs());
  const bvSamples = 300;
  const bvData = new Float32Array(bvSamples);
  bvData.fill(0.1);
  bvData[299] = 50.0; // Outside the sole 256-sample Welch frame [0..255]
  const vhdr = [
    "Brain Vision Data Exchange Header File Version 1.0",
    "[Common Infos]",
    "DataFile=sub-01_task-rest_eeg.eeg",
    "DataFormat=BINARY",
    "DataOrientation=MULTIPLEXED",
    "NumberOfChannels=1",
    "SamplingInterval=7812.5",
    "[Binary Infos]",
    "BinaryFormat=IEEE_FLOAT_32",
    "[Channel Infos]",
    "Ch1=Oz,,1,uV",
  ].join("\n");
  await bvWs.write("bvflat/sub-01/eeg/sub-01_task-rest_eeg.vhdr", new TextEncoder().encode(vhdr));
  await bvWs.write("bvflat/sub-01/eeg/sub-01_task-rest_eeg.eeg", new Uint8Array(bvData.buffer));
  const bvBridge = makeBridgeFromWorkspace(bvWs);
  const bvRes = await runBatchEegBandpower(
    { listDir: (dir) => bvBridge.list(dir), fs: bvBridge },
    { root: "bvflat", durationSec: 10 },
  );
  assert.equal(bvRes.rows.filter((r) => r.status === "ok").length, 0, "Flat contributing Welch frame must be excluded");
  assert.ok(
    bvRes.warnings.some((w) => w.includes("flat/constant signal")),
    `Expected flat/constant signal warning, got: ${bvRes.warnings.join("; ")}`,
  );

  // Two-level constant segments (0.1 uV and 37.3 uV) must produce exact 0 PSD across all bins
  const segA = new Float64Array(256).fill(0.1);
  const segB = new Float64Array(256).fill(37.3);
  const twoLevelPsd = computeWelchPsd([segA, segB], 128);
  assert.equal(twoLevelPsd.insufficientData, false);
  let maxBin = 0;
  for (let i = 0; i < twoLevelPsd.psd.length; i++) maxBin = Math.max(maxBin, twoLevelPsd.psd[i]);
  assert.equal(maxBin, 0, "Constant segments at different DC levels must produce exact 0 AC PSD");

  // 4. P1 #5: Explicit channel selections >16 honored up to MAX_BATCH_EEG_CHANNELS and omissions warned
  const chList = Array.from({ length: 18 }, (_, i) => ({
    label: `Ch${String(i + 1).padStart(2, "0")}`,
    unit: "uV",
    freqHz: i === 16 ? 20 : 10, // 17th channel (Ch17) is strong 20 Hz beta
    ampUv: 20,
    sampleRateHz: 128,
  }));
  const wideEdf = makeSyntheticEdf({ channels: chList, durationSec: 4 });
  const chWs = new Workspace(new LocalMemoryFs());
  await chWs.write("ch18/sub-01/eeg/sub-01_task-rest_eeg.edf", wideEdf);
  const chBridge = makeBridgeFromWorkspace(chWs);
  const requested17 = chList.slice(0, 17).map((c) => c.label);
  const explicit17Res = await runBatchEegBandpower(
    { listDir: (dir) => chBridge.list(dir), fs: chBridge },
    { root: "ch18", durationSec: 4, channels: requested17 },
  );
  assert.equal(explicit17Res.rows.length, 17, "Explicit 17-channel selection must not silently truncate at 16");
  const ch17Row = explicit17Res.rows.find((r) => r.channel === "Ch17");
  assert.ok(ch17Row && (ch17Row.betaRelPct ?? 0) > 85, "17th explicit beta channel must be analyzed");

  // Explicit cap below selection length must emit an omission warning
  const cappedRes = await runBatchEegBandpower(
    { listDir: (dir) => chBridge.list(dir), fs: chBridge },
    { root: "ch18", durationSec: 4, channels: [...requested17, "NoSuchCh"], maxChannels: 4 },
  );
  assert.equal(cappedRes.rows.length, 4);
  assert.ok(cappedRes.warnings.some((w) => w.includes("NoSuchCh") && w.includes("not found")));
  assert.ok(cappedRes.warnings.some((w) => w.includes("exceeded maxChannels (4)") && w.includes("omitted")));

  // 5. P2 #6: Clearing CacheStorage and recaching the same model forces a fresh pipeline load
  let persistentCachePresent = true;
  let pipelineLoadCount = 0;
  let oldPipeDisposed = false;
  const clearRecacheRunner = createTransformersLocalRunner({
    hasWebGpu: async () => false,
    isModelPersistedInCache: async () => persistentCachePresent,
    loadTransformers: async () => ({
      env: { allowLocalModels: false, useBrowserCache: true },
      pipeline: async () => {
        pipelineLoadCount += 1;
        const loadIdx = pipelineLoadCount;
        const fn = async () => [{ generated_text: `ok-${loadIdx}` }];
        return Object.assign(fn, {
          dispose: () => {
            if (loadIdx === 1) oldPipeDisposed = true;
          },
        });
      },
    }),
  });
  await clearRecacheRunner.preload(BROWSER_LOCAL_MODELS[0]);
  assert.equal(pipelineLoadCount, 1);
  // Second preload while CacheStorage is intact reuses in-memory pipeline
  await clearRecacheRunner.preload(BROWSER_LOCAL_MODELS[0]);
  assert.equal(pipelineLoadCount, 1);
  // Simulate CacheStorage cleared (e.g. from host storage panel or Clear AI Cache)
  persistentCachePresent = false;
  await clearRecacheRunner.preload(BROWSER_LOCAL_MODELS[0]);
  assert.equal(pipelineLoadCount, 2, "Preload must reload weights when persistent CacheStorage was cleared");
  assert.equal(oldPipeDisposed, true, "Replaced stale in-memory pipeline must be disposed");

  // Explicit resetCache() also drops in-memory pipeline so next preload reloads even if persistent check is true
  persistentCachePresent = true;
  await clearRecacheRunner.resetCache();
  await clearRecacheRunner.preload(BROWSER_LOCAL_MODELS[0]);
  assert.equal(pipelineLoadCount, 3);

  // 6. P2 #7 + P2 #8: Python F821 AnnAssign target loads & class attributes not shadowing nonlocal
  const pyR5Probe = `
import importlib.util
spec = importlib.util.spec_from_file_location("chk", "scripts/check-python-scripts.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
cases = [
    ("ann_attr_val", "missing.attr: int = 1\\n", 1),
    ("ann_attr_noval", "missing.attr: int\\n", 1),
    ("ann_sub_val", "values = {}\\nvalues[missing]: int = 1\\n", 1),
    ("ann_sub_both_missing", "values[missing]: int = 1\\n", 2),
    ("class_nonlocal_ok", "def outer():\\n    x: int\\n    class A:\\n        x = 0\\n        def m(self):\\n            nonlocal x\\n            x = 1\\n    A().m()\\n    return x\\n", 0),
]
for name, src, expected in cases:
    errs = mod.check_source(src, f"{name}.py")
    assert len(errs) == expected, f"{name}: expected {expected}, got {errs}"
print("R5_PY_OK")
`;
  const pyR5Out = execFileSync("python3", ["-c", pyR5Probe], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.ok(pyR5Out.includes("R5_PY_OK"));
});

test("Wave AH Round 6 regressions: live ToolLoopAgent during paused activation, aux-only EEG rejection, workbench warnings UI, unrelated completer preservation, model/providers convergence drift, Python aug/del/comp/walrus", async () => {
  // 1. P0 #1: Pre-existing live AgentManager with ToolLoopAgent.settings.model cannot dispatch during paused activation
  let rawRemoteStreamCalls = 0;
  let r6Barrier = false;
  const rawRemoteModel = {
    specificationVersion: "v2",
    provider: "openai",
    modelId: "gpt-5",
    doStream: async () => {
      rawRemoteStreamCalls += 1;
      return { stream: null };
    },
    doGenerate: async () => {
      rawRemoteStreamCalls += 1;
      return { text: "leaked" };
    },
  };
  const liveAgent: {
    settings: { model: unknown };
    stream: () => Promise<unknown>;
  } = {
    settings: { model: rawRemoteModel },
    stream: async () => {
      const m = liveAgent.settings.model as { doStream: () => Promise<unknown> };
      return m.doStream();
    },
  };

  let releaseSettingsUpdate!: () => void;
  const settingsUpdatePaused = new Promise<void>((resolve) => {
    releaseSettingsUpdate = resolve;
  });
  let notifySettingsUpdateEntered!: () => void;
  const settingsUpdateEntered = new Promise<void>((resolve) => {
    notifySettingsUpdateEntered = resolve;
  });

  const r6Providers: LocalModelProviderConfigLike[] = [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
  ];
  const r6Settings: LocalModelSettingsModelLike = {
    config: {
      defaultProvider: "openai-1",
      providers: r6Providers,
    },
    _settings: {
      composite: {
        defaultProvider: "openai-1",
        providers: r6Providers,
      },
    },
    addProvider: async (cfg) => {
      const id = `local-${r6Providers.length}`;
      r6Providers.push({ ...cfg, id });
      return id;
    },
    setActiveProvider: async (id) => {
      notifySettingsUpdateEntered();
      await settingsUpdatePaused;
      r6Settings.config!.defaultProvider = id;
      r6Settings._settings!.composite!.defaultProvider = id;
    },
  };
  const r6LocalModel = { provider: BROWSER_LOCAL_PROVIDER_ID, modelId: BROWSER_LOCAL_MODELS[0] };
  markBrowserLocalLanguageModel(r6LocalModel);

  let stopCount = 0;
  const existingMgr: LocalChatManagerLike & {
    activeProvider: string;
    _agentConfig: { model: unknown };
    _agent: typeof liveAgent;
  } = {
    activeProvider: "openai-1",
    _agentConfig: { model: rawRemoteModel },
    _agent: liveAgent,
    stopStreaming: () => {
      stopCount += 1;
    },
    setActiveProvider: async (id) => {
      existingMgr.activeProvider = id;
      existingMgr._agentConfig.model = r6LocalModel;
      existingMgr._agent.settings.model = r6LocalModel;
    },
  };
  const r6Runtime: LocalAiActivationRuntime = {
    setActivationBarrier: (active) => {
      r6Barrier = active;
    },
    getLiveManagers: () => [existingMgr],
  };

  // Start activation WITHOUT even having pre-wrapped rawRemoteModel via createChatModel
  const actPromise = activateBrowserLocalInSettings(r6Settings, BROWSER_LOCAL_MODELS[0], r6Runtime);
  await settingsUpdateEntered;
  assert.equal(r6Barrier, true);
  assert.ok(stopCount >= 1, "Existing chat manager must be halted synchronously before awaiting settings update");

  // Attempt remote dispatch via BOTH liveAgent.stream() AND liveAgent.settings.model.doStream() mid-barrier
  await assert.rejects(() => existingMgr._agent.stream(), /Blocked remote chat dispatch/);
  await assert.rejects(
    () => (existingMgr._agent.settings.model as { doStream: () => Promise<unknown> }).doStream(),
    /Blocked remote chat dispatch/,
  );
  assert.equal(rawRemoteStreamCalls, 0, "Existing ToolLoopAgent must NEVER dispatch remotely during activation");

  releaseSettingsUpdate();
  const r6Act = await actPromise;
  assert.equal(r6Act.switchedChatCount, 1);
  assert.equal(r6Act.unswitchedChatCount, 0);
  assert.equal(isBrowserLocalActiveInSettings(r6Settings, r6Runtime), true);

  // 2. P1 #2: Auxiliary-only BrainVision recordings (ECG-only, EOG-only, AUX-only) must NOT contribute to EEG statistics
  const auxWs = new Workspace(new LocalMemoryFs());
  const auxSamples = new Float32Array(512);
  for (let i = 0; i < auxSamples.length; i++) {
    auxSamples[i] = 20 * Math.sin(2 * Math.PI * 10 * (i / 128));
  }
  const auxBytes = new Uint8Array(auxSamples.buffer);
  for (const [sub, label] of [
    ["sub-01", "ECG"],
    ["sub-02", "HEOG"],
    ["sub-03", "AUX1"],
  ] as const) {
    const vhdr = [
      "Brain Vision Data Exchange Header File Version 1.0",
      "[Common Infos]",
      `DataFile=${sub}_task-rest_eeg.eeg`,
      "DataFormat=BINARY",
      "DataOrientation=MULTIPLEXED",
      "NumberOfChannels=1",
      "SamplingInterval=7812.5",
      "[Binary Infos]",
      "BinaryFormat=IEEE_FLOAT_32",
      "[Channel Infos]",
      `Ch1=${label},,1,uV`,
    ].join("\n");
    await auxWs.write(`auxonly/${sub}/eeg/${sub}_task-rest_eeg.vhdr`, new TextEncoder().encode(vhdr));
    await auxWs.write(`auxonly/${sub}/eeg/${sub}_task-rest_eeg.eeg`, auxBytes);
  }
  const auxBridge = makeBridgeFromWorkspace(auxWs);
  const auxRes = await runBatchEegBandpower(
    { listDir: (dir) => auxBridge.list(dir), fs: auxBridge },
    { root: "auxonly", durationSec: 4 },
  );
  assert.equal(auxRes.succeededRecordings, 0, "Auxiliary-only ECG/EOG/AUX recordings must not succeed auto EEG selection");
  assert.equal(auxRes.failedRecordings, 3);
  assert.equal(auxRes.groupSummary.length, 0);
  assert.ok(auxRes.rows.every((r) => r.status === "error" && /No EEG-eligible voltage channels/.test(r.error ?? "")));

  // 3. P2 #3: cohort-batch-panels.ts renders res.warnings in the EEG workbench UI
  const bpSrc = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/cohort-batch-panels.ts"), "utf8");
  assert.ok(bpSrc.includes("cohort-eeg-warnings") && bpSrc.includes("renderBatchEegWarnings(res.warnings)"));

  // 4. P2 #4: Completion guard strictly scopes to Jupyternaut identifier and leaves unrelated providers untouched
  const unrelatedModel = { words: ["alpha", "beta"] };
  const unrelatedProvider: GuardableInlineCompletionProviderLike = {
    identifier: "third-party:dictionary-completer",
    _model: unrelatedModel,
    fetch: async () => ({ items: [{ insertText: "alpha" }] }),
  };
  let unrelatedBarrier = false;
  const unrelatedMgr: GuardableCompletionManagerLike = {
    inlineProviders: [unrelatedProvider],
  };
  const unrelatedGuard = installZeroEgressCompletionManagerGuard(
    unrelatedMgr,
    r6Settings,
    () => unrelatedBarrier,
  );
  unrelatedBarrier = true;
  unrelatedGuard.invalidateRemoteModels();
  assert.equal(unrelatedProvider._model, unrelatedModel, "Unrelated completer _model must not be cleared");
  const unrelatedOut = await unrelatedProvider.fetch!({}, {});
  assert.equal(unrelatedOut.items.length, 1, "Unrelated completer fetch must not be disabled during activation");

  // 5. P2 #5: Model drift during convergence AND removed persisted providers must both fail activation
  const makeDriftSetup = (mutateDuringSwitch: (s: LocalModelSettingsModelLike) => void) => {
    const provs: LocalModelProviderConfigLike[] = [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
    ];
    const sm: LocalModelSettingsModelLike = {
      config: { defaultProvider: "openai-1", providers: provs },
      _settings: { composite: { defaultProvider: "openai-1", providers: provs } },
      addProvider: async (cfg) => {
        const id = `local-${provs.length}`;
        provs.push({ ...cfg, id });
        return id;
      },
      setActiveProvider: async (id) => {
        sm.config!.defaultProvider = id;
        sm._settings!.composite!.defaultProvider = id;
      },
    };
    const mgr: LocalChatManagerLike & { activeProvider: string } = {
      activeProvider: "openai-1",
      setActiveProvider: async (id) => {
        mgr.activeProvider = id;
        mutateDuringSwitch(sm);
      },
    };
    return { sm, mgr };
  };

  // 5a: Model mutated from Qwen -> SmolLM2 mid-convergence
  const modelDrift = makeDriftSetup((sm) => {
    const list = sm.config!.providers as LocalModelProviderConfigLike[];
    const loc = list.find((p) => p.provider === BROWSER_LOCAL_PROVIDER_ID)!;
    loc.model = BROWSER_LOCAL_MODELS[1];
  });
  await assert.rejects(
    () =>
      activateBrowserLocalInSettings(modelDrift.sm, BROWSER_LOCAL_MODELS[0], {
        getLiveManagers: () => [modelDrift.mgr],
      }),
    /changed away from Neurodesk Local/,
  );

  // 5b: Persisted composite.providers removed mid-convergence
  const providersRemoved = makeDriftSetup((sm) => {
    delete sm._settings!.composite!.providers;
  });
  await assert.rejects(
    () =>
      activateBrowserLocalInSettings(providersRemoved.sm, BROWSER_LOCAL_MODELS[0], {
        getLiveManagers: () => [providersRemoved.mgr],
      }),
    /providers list became unavailable/,
  );
  assert.equal(
    isBrowserLocalActiveInSettings(providersRemoved.sm, { getLiveManagers: () => [providersRemoved.mgr] }),
    false,
    "isBrowserLocalActiveInSettings must fail closed when persisted composite.providers is missing",
  );

  // 6. P2 #6: Python F821 catches undefined AugAssign, Delete, comprehension attr targets, and allows walrus in AnnAssign target
  const pyR6Probe = `
import importlib.util
spec = importlib.util.spec_from_file_location("chk", "scripts/check-python-scripts.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
cases = [
    ("aug_top", "counter += 1\\n", 1),
    ("del_top", "del counter\\n", 1),
    ("aug_fn", "counter = 0\\ndef f():\\n    counter += 1\\n", 1),
    ("aug_global_undef", "def f():\\n    global counter\\n    counter += 1\\n", 1),
    ("comp_attr_target", "X = [1 for missing.attr in [1]]\\n", 1),
    ("ann_walrus_target_ok", "data = {}\\ndata[(k := 1)]: int = 3\\nprint(k)\\n", 0),
]
for name, src, exp in cases:
    errs = mod.check_source(src, f"{name}.py")
    assert len(errs) == exp, f"{name}: expected {exp}, got {errs}"
print("R6_PY_OK")
`;
  const pyR6Out = execFileSync("python3", ["-c", pyR6Probe], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.ok(pyR6Out.includes("R6_PY_OK"));
});

test("Wave AH Round 7 regressions: queued activation barrier, punctuated aux channels, shallow-copy rejected _settings.set, overlapping exports, expandable warnings, Python del tuple/list & lambda default walrus", async () => {
  // 1. P0 #1: beginZeroEgressActivationBarrier synchronously blocks remote ToolLoopAgent & completer during queue wait
  let queuedBarrierDepth = 0;
  let queuedRemoteChatCalls = 0;
  let queuedRemoteCompCalls = 0;
  let queuedStops = 0;
  const qRemoteModel = {
    provider: "openai",
    doStream: async () => {
      queuedRemoteChatCalls += 1;
      return { stream: null };
    },
    doGenerate: async () => {
      queuedRemoteCompCalls += 1;
      return { text: "leaked" };
    },
  };
  const qAgent: { settings: { model: unknown }; stream: () => Promise<unknown> } = {
    settings: { model: qRemoteModel },
    stream: async () => (qAgent.settings.model as { doStream: () => Promise<unknown> }).doStream(),
  };
  const qMgr: LocalChatManagerLike & { activeProvider: string; _agent: typeof qAgent; _agentConfig: { model: unknown } } = {
    activeProvider: "openai-1",
    _agentConfig: { model: qRemoteModel },
    _agent: qAgent,
    stopStreaming: () => {
      queuedStops += 1;
    },
  };
  const qCompleter: GuardableInlineCompletionProviderLike = {
    identifier: "@jupyter-ai/jupyternaut-lite:completer",
    _model: qRemoteModel,
    fetch: async () => {
      const m = qCompleter._model as { doGenerate?: () => Promise<{ text: string }> } | null;
      if (!m?.doGenerate) return { items: [] };
      const out = await m.doGenerate();
      return { items: [{ insertText: out.text }] };
    },
  };
  const qSettings: LocalModelSettingsModelLike = {
    config: {
      defaultProvider: "openai-1",
      providers: [{ id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" }],
    },
  };
  const qCompGuard = installZeroEgressCompletionManagerGuard(
    { inlineProviders: [qCompleter] },
    qSettings,
    () => queuedBarrierDepth > 0,
  );
  const qRuntime: LocalAiActivationRuntime = {
    getLiveManagers: () => [qMgr],
    setActivationBarrier: (active) => {
      queuedBarrierDepth = Math.max(0, queuedBarrierDepth + (active ? 1 : -1));
    },
    invalidateRemoteCompletionModels: () => qCompGuard.invalidateRemoteModels(),
  };

  const outerBarrier = beginZeroEgressActivationBarrier(qSettings, qRuntime);
  try {
    assert.equal(queuedBarrierDepth, 1);
    assert.equal(queuedStops, 1, "Live chat manager must be halted synchronously on queued activation entry");
    await assert.rejects(() => qMgr._agent.stream(), /Blocked remote chat dispatch/);
    const compRes = await qCompleter.fetch!({}, {});
    assert.deepEqual(compRes.items, []);
    assert.equal(queuedRemoteChatCalls, 0);
    assert.equal(queuedRemoteCompCalls, 0);
  } finally {
    outerBarrier.release();
  }
  assert.equal(queuedBarrierDepth, 0);

  // Confirm ai-tools.ts wires beginZeroEgressActivationBarrier before modelSyncCoordinator.chainTask
  const aiToolsSrc = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/ai-tools.ts"), "utf8");
  const barrierIdx = aiToolsSrc.indexOf("beginZeroEgressActivationBarrier(");
  const chainThenIdx = aiToolsSrc.indexOf("modelSyncCoordinator.chainTask(");
  assert.ok(barrierIdx > 0 && chainThenIdx > barrierIdx, "ai-tools.ts must acquire barrier synchronously before modelSyncCoordinator.chainTask wait");

  // 2. P1 #2 (+ Opus P2): Punctuated auxiliary channels (ECG+, EOG(L), EOG.R, EMG:1, EMG(chin), AUX.1, Resp(Chest)) rejected
  const puncWs = new Workspace(new LocalMemoryFs());
  const puncSamples = new Float32Array(512);
  for (let i = 0; i < puncSamples.length; i++) puncSamples[i] = 20 * Math.sin(2 * Math.PI * 10 * (i / 128));
  const puncBytes = new Uint8Array(puncSamples.buffer);
  const puncLabels = ["ECG+", "EKG+", "EOG(L)", "EOG.R", "EMG:1", "EMG(chin)", "AUX.1", "Resp(Chest)"];
  for (let i = 0; i < puncLabels.length; i++) {
    const sub = `sub-${String(i + 1).padStart(2, "0")}`;
    const vhdr = [
      "Brain Vision Data Exchange Header File Version 1.0",
      "[Common Infos]",
      `DataFile=${sub}_task-rest_eeg.eeg`,
      "DataFormat=BINARY",
      "DataOrientation=MULTIPLEXED",
      "NumberOfChannels=1",
      "SamplingInterval=7812.5",
      "[Binary Infos]",
      "BinaryFormat=IEEE_FLOAT_32",
      "[Channel Infos]",
      `Ch1=${puncLabels[i]},,1,uV`,
    ].join("\n");
    await puncWs.write(`puncaux/${sub}/eeg/${sub}_task-rest_eeg.vhdr`, new TextEncoder().encode(vhdr));
    await puncWs.write(`puncaux/${sub}/eeg/${sub}_task-rest_eeg.eeg`, puncBytes);
  }
  const puncBridge = makeBridgeFromWorkspace(puncWs);
  const puncRes = await runBatchEegBandpower(
    { listDir: (dir) => puncBridge.list(dir), fs: puncBridge },
    { root: "puncaux", durationSec: 4 },
  );
  assert.equal(puncRes.succeededRecordings, 0, "Punctuated aux-only recordings must fail auto EEG selection");
  assert.equal(puncRes.failedRecordings, puncLabels.length);

  // 3. P2 #4: Shallow-copied `_settings.composite` with swallowed rejected `_settings.set` MUST fail activation
  const sharedProvider = {
    id: "local-1",
    name: BROWSER_LOCAL_PROVIDER_NAME,
    provider: BROWSER_LOCAL_PROVIDER_ID,
    model: BROWSER_LOCAL_MODELS[0],
  };
  const sharedProvidersArr = [sharedProvider];
  const shallowComposite: Record<string, unknown> = {
    defaultProvider: "local-1",
    providers: sharedProvidersArr,
  };
  const shallowSettings: LocalModelSettingsModelLike = {
    config: {
      defaultProvider: "local-1",
      providers: sharedProvidersArr,
    },
    _settings: {
      composite: shallowComposite,
      set: async () => {
        throw new Error("Simulated IndexedDB quota/write failure");
      },
    },
    // Mirrors Jupyternaut 0.22.0 AISettingsModel.updateProvider + swallowed _saveSetting
    updateProvider: async (id, updates) => {
      const target = sharedProvidersArr.find((p) => p.id === id);
      if (target) Object.assign(target, updates);
      try {
        await shallowSettings._settings!.set!("providers", sharedProvidersArr);
      } catch {
        // Swallowed exactly like Jupyternaut 0.22.0 _saveSetting()
      }
    },
    setActiveProvider: async (id) => {
      shallowSettings.config!.defaultProvider = id;
      shallowComposite.defaultProvider = id;
      try {
        await shallowSettings._settings!.set!("defaultProvider", id);
      } catch {
        // Swallowed
      }
    },
  };
  await assert.rejects(
    () => activateBrowserLocalInSettings(shallowSettings, BROWSER_LOCAL_MODELS[1]),
    /Failed to persist Jupyternaut setting/,
  );
  // Even a second retry (where in-memory sharedProvider.model is already mutated to SmolLM2!) MUST still fail!
  await assert.rejects(
    () => activateBrowserLocalInSettings(shallowSettings, BROWSER_LOCAL_MODELS[1]),
    /Failed to persist Jupyternaut setting/,
  );

  // 4. P1 #3 & P2 #5: cohort-batch-panels.ts binds exports per result via WeakMap and renders expandable <details> for >8 warnings
  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/cohort-batch-panels.ts"), "utf8");
  assert.ok(panelSrc.includes("eegExportPaths = new WeakMap"), "EEG export paths must bind to originating result via WeakMap");
  assert.ok(panelSrc.includes("voluExportPaths = new WeakMap"), "Volumetry export paths must bind to originating result via WeakMap");
  assert.ok(panelSrc.includes("res !== lastEegResult"), "Stale EEG exports/notebooks must be rejected after cohort changes");
  assert.ok(panelSrc.includes("cohort-eeg-warnings-more"), "Warnings beyond 8 must be accessible via expandable <details>");
  assert.ok(!panelSrc.includes("(see TSV export)"), "Must not claim warnings are in TSV exports");

  // 5. P2 #6: Python F821 catches del (a, b), del [aaa, bbb], and allows lambda default walrus f = lambda n=(a := 2): n
  const pyR7Probe = `
import importlib.util
spec = importlib.util.spec_from_file_location("chk", "scripts/check-python-scripts.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
cases = [
    ("del_tuple", "del (a, b)\\n", 2),
    ("del_list_fn", "def f():\\n    del [aaa, bbb]\\n", 2),
    ("del_nested_tuple", "a = 1\\ndel (a, [b, c])\\n", 2),
    ("del_tuple_all_def_ok", "a = 1\\nb = 2\\ndel (a, b)\\n", 0),
    ("lambda_default_walrus_ok", "f = lambda n=(a := 2): n\\nprint(a)\\n", 0),
    ("lambda_kwdefault_walrus_ok", "f = lambda *, n=(a := 2): n\\nprint(a)\\n", 0),
]
for name, src, exp in cases:
    errs = mod.check_source(src, f"{name}.py")
    assert len(errs) == exp, f"{name}: expected {exp}, got {errs}"
print("R7_PY_OK")
`;
  const pyR7Out = execFileSync("python3", ["-c", pyR7Probe], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.ok(pyR7Out.includes("R7_PY_OK"));
});

test("Wave AH Round 8 regressions: LEOG/REOG/EOGL/EOGR rejection, voltage unit aliases, verifiedPowerSubjectCount, failed persistence rollback & active model display, repeated barrier guard, PEP 709 reused comprehension var", async () => {
  // 1. P1 #1: LEOG, REOG, EOGL, EOGR, ECGII, STI 014 aux-only recordings fail automatic EEG selection
  const auxWs = new Workspace(new LocalMemoryFs());
  const samples = new Float32Array(512);
  for (let i = 0; i < samples.length; i++) samples[i] = 20 * Math.sin(2 * Math.PI * 10 * (i / 128));
  const rawBytes = new Uint8Array(samples.buffer);
  const ocularLabels = ["LEOG", "REOG", "EOGL", "EOGR", "ECGII", "STI 014"];
  for (let i = 0; i < ocularLabels.length; i++) {
    const sub = `sub-${String(i + 1).padStart(2, "0")}`;
    const vhdr = [
      "Brain Vision Data Exchange Header File Version 1.0",
      "[Common Infos]",
      `DataFile=${sub}_task-rest_eeg.eeg`,
      "DataFormat=BINARY",
      "DataOrientation=MULTIPLEXED",
      "NumberOfChannels=1",
      "SamplingInterval=7812.5",
      "[Binary Infos]",
      "BinaryFormat=IEEE_FLOAT_32",
      "[Channel Infos]",
      `Ch1=${ocularLabels[i]},,1,uV`,
    ].join("\n");
    await auxWs.write(`ocaux/${sub}/eeg/${sub}_task-rest_eeg.vhdr`, new TextEncoder().encode(vhdr));
    await auxWs.write(`ocaux/${sub}/eeg/${sub}_task-rest_eeg.eeg`, rawBytes);
  }
  const auxBridge = makeBridgeFromWorkspace(auxWs);
  const ocRes = await runBatchEegBandpower(
    { listDir: (dir) => auxBridge.list(dir), fs: auxBridge },
    { root: "ocaux", durationSec: 4 },
  );
  assert.equal(ocRes.succeededRecordings, 0, "LEOG/REOG/EOGL/EOGR/ECGII/STI 014 must not succeed auto EEG selection");
  assert.equal(ocRes.failedRecordings, ocularLabels.length);

  // 2. P2 #5 + P1 #2: Full voltage unit aliases (`microvolts`, `millivolt`) succeed automatically AND verifiedPowerSubjectCount tracks verified subset separately
  const unitWs = new Workspace(new LocalMemoryFs());
  const unitConfigs = [
    ["sub-01", "Oz", "microvolts"],
    ["sub-02", "Oz", "millivolt"],
    ["sub-03", "Oz", ""], // blank/assumed uV — contributes to rel% (subjectCount=3) but NOT verified uV^2 (verifiedPowerSubjectCount=2)
  ] as const;
  for (const [sub, label, unit] of unitConfigs) {
    const vhdr = [
      "Brain Vision Data Exchange Header File Version 1.0",
      "[Common Infos]",
      `DataFile=${sub}_task-rest_eeg.eeg`,
      "DataFormat=BINARY",
      "DataOrientation=MULTIPLEXED",
      "NumberOfChannels=1",
      "SamplingInterval=7812.5",
      "[Binary Infos]",
      "BinaryFormat=IEEE_FLOAT_32",
      "[Channel Infos]",
      `Ch1=${label},,1,${unit}`,
    ].join("\n");
    await unitWs.write(`ucol/${sub}/eeg/${sub}_task-rest_eeg.vhdr`, new TextEncoder().encode(vhdr));
    await unitWs.write(`ucol/${sub}/eeg/${sub}_task-rest_eeg.eeg`, rawBytes);
  }
  const unitBridge = makeBridgeFromWorkspace(unitWs);
  const unitRes = await runBatchEegBandpower(
    { listDir: (dir) => unitBridge.list(dir), fs: unitBridge },
    { root: "ucol", durationSec: 4 },
  );
  assert.equal(unitRes.succeededRecordings, 3, "microvolts, millivolt, and blank uV recordings must all succeed automatically");
  const alphaBand = unitRes.groupSummary.find((g) => g.band === "alpha")!;
  assert.equal(alphaBand.subjectCount, 3);
  assert.equal(alphaBand.verifiedPowerSubjectCount, 2, "Only the 2 verified voltage subjects contribute to meanPowerUv2");
  assert.equal(alphaBand.verifiedPowerScanCount, 2);

  // Verify AI tool exposes verifiedPowerSubjectCount
  const aiTools = new Map(
    createNeurodeskAiTools({ getBridge: () => unitBridge, executeCommand: async () => undefined }).map((d) => [
      d.name,
      d.tool,
    ]),
  );
  const aiEegOut = (await aiTools.get("neurodesk_cohort_eeg_bandpower")!.execute({
    root: "ucol",
    durationSec: 4,
  })) as { success: boolean; groupSummary: Array<{ band: string; subjectCount: number; verifiedPowerSubjectCount: number }> };
  assert.equal(aiEegOut.success, true);
  const aiAlpha = aiEegOut.groupSummary.find((g) => g.band === "alpha")!;
  assert.equal(aiAlpha.subjectCount, 3);
  assert.equal(aiAlpha.verifiedPowerSubjectCount, 2);

  // 3. P2 #4: Failed persistence rolls back shallow-copied provider model & preserves verified active model display
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const smolId = BROWSER_LOCAL_MODELS[1];
  const qwenModelObj = { provider: BROWSER_LOCAL_PROVIDER_ID, modelId: qwenId };
  markBrowserLocalLanguageModel(qwenModelObj);
  const sharedProv: LocalModelProviderConfigLike = {
    id: "local-1",
    name: BROWSER_LOCAL_PROVIDER_NAME,
    provider: BROWSER_LOCAL_PROVIDER_ID,
    model: qwenId,
  };
  const sharedArr = [sharedProv];
  const compObj: Record<string, unknown> = { defaultProvider: "local-1", providers: sharedArr };
  const liveQwenMgr: LocalChatManagerLike & { activeProvider: string; _agentConfig: { model: unknown } } = {
    activeProvider: "local-1",
    _agentConfig: { model: qwenModelObj },
  };
  const failSettings: LocalModelSettingsModelLike = {
    config: { defaultProvider: "local-1", providers: sharedArr },
    _settings: {
      composite: compObj,
      set: async () => {
        throw new Error("Quota exceeded");
      },
    },
    updateProvider: async (id, updates) => {
      const target = sharedArr.find((p) => p.id === id);
      if (target) Object.assign(target, updates);
      try {
        await failSettings._settings!.set!("providers", sharedArr);
      } catch {}
    },
    setActiveProvider: async (id) => {
      failSettings.config!.defaultProvider = id;
      compObj.defaultProvider = id;
      try {
        await failSettings._settings!.set!("defaultProvider", id);
      } catch {}
    },
  };
  const failRuntime: LocalAiActivationRuntime = { getLiveManagers: () => [liveQwenMgr] };
  registerLocalAiSettingsActivator(
    (m) => activateBrowserLocalInSettings(failSettings, m, failRuntime),
    () => isBrowserLocalActiveInSettings(failSettings, failRuntime),
    () => getActiveBrowserLocalModelFromSettings(failSettings, failRuntime),
  );
  try {
    setActiveBrowserLocalModelId(qwenId);
    assert.equal(getActiveLocalAiChatModelId(), qwenId);
    await assert.rejects(() => activateBrowserLocalChatModel(smolId), /Failed to persist/);
    // Shared provider object MUST have rolled back to Qwen, NOT remained SmolLM2!
    assert.equal(sharedProv.model, qwenId, "Failed persistence must roll back shallow-copied provider model");
    assert.equal(getActiveLocalAiChatModelId(), qwenId, "Active chat model display must still report Qwen after failed SmolLM2 save");
    assert.equal(getActiveBrowserLocalModelId(), qwenId, "Failed activation must not advance active preference to SmolLM2");

    // If provider model disagrees with live manager modelId, isBrowserLocalActiveInSettings must return false
    sharedProv.model = smolId;
    assert.equal(isBrowserLocalActiveInSettings(failSettings, failRuntime), false);
    assert.equal(getActiveLocalAiChatModelId(), null);
    sharedProv.model = qwenId;
  } finally {
    registerLocalAiSettingsActivator(null, null, null);
  }

  // 4. Opus P3 #1: A live agent guarded on a first failed barrier STILL blocks on a second barrier via shared runtime depth
  let sharedDepth = 0;
  let repeatRemoteCalls = 0;
  const repeatRemoteModel = {
    provider: "openai",
    doStream: async () => {
      repeatRemoteCalls += 1;
      return { stream: null };
    },
  };
  const repeatAgent: { settings: { model: unknown }; stream: () => Promise<unknown> } = {
    settings: { model: repeatRemoteModel },
    stream: async () => (repeatAgent.settings.model as { doStream: () => Promise<unknown> }).doStream(),
  };
  const repeatMgr: LocalChatManagerLike & { activeProvider: string; _agent: typeof repeatAgent; _agentConfig: { model: unknown } } = {
    activeProvider: "openai-1",
    _agentConfig: { model: repeatRemoteModel },
    _agent: repeatAgent,
  };
  const repeatSettings: LocalModelSettingsModelLike = {
    config: {
      defaultProvider: "openai-1",
      providers: [{ id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" }],
    },
  };
  const repeatRuntime: LocalAiActivationRuntime = {
    getLiveManagers: () => [repeatMgr],
    setActivationBarrier: (active) => {
      sharedDepth = Math.max(0, sharedDepth + (active ? 1 : -1));
    },
    isActivationBarrierActive: () => sharedDepth > 0,
  };
  const b1 = beginZeroEgressActivationBarrier(repeatSettings, repeatRuntime);
  b1.release();
  const b2 = beginZeroEgressActivationBarrier(repeatSettings, repeatRuntime);
  try {
    await assert.rejects(() => repeatMgr._agent.stream(), /Blocked remote chat dispatch/);
    assert.equal(repeatRemoteCalls, 0);
  } finally {
    b2.release();
  }
  assert.equal(sharedDepth, 0);

  // 5. P2 #6: Python F821 catches reused comprehension loop variables across separate comprehensions (PEP 709)
  const pyR8Probe = `
import importlib.util
spec = importlib.util.spec_from_file_location("chk", "scripts/check-python-scripts.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
cases = [
    ("fn_reused_comp_undef", "def f():\\n    xs = [i for i in range(3)]\\n    return [i for j in xs]\\n", 1),
    ("fn_leaked_comp_undef", "def f():\\n    xs = [i for i in range(3)]\\n    return i\\n", 1),
    ("cls_reused_comp_undef", "class A:\\n    xs = [i for i in range(3)]\\n    ys = [i for j in xs]\\n", 1),
    ("fn_reused_comp_glob_ok", "i = 99\\ndef f():\\n    xs = [i for i in range(3)]\\n    return [i for j in xs]\\n", 0),
    ("fn_separate_comps_ok", "def f():\\n    xs = [i for i in range(3)]\\n    return [j for j in xs]\\n", 0),
]
for name, src, exp in cases:
    errs = mod.check_source(src, f"{name}.py")
    assert len(errs) == exp, f"{name}: expected {exp}, got {errs}"
print("R8_PY_OK")
`;
  const pyR8Out = execFileSync("python3", ["-c", pyR8Probe], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.ok(pyR8Out.includes("R8_PY_OK"));
});

test("Wave AH Round 9 regressions: ECGI/EKGII/EOGH/EOGV/Trigger/Stimulus/ECGaVR aux rejection, singleton ddof=1 NaN SD parity, syncActiveLocalModelToSettings rollback & change bus, generation staleness guard, Python lambda/genexpr PEP 709", async () => {
  // 1. P1 #1: ECGI, EKGII, EOGH, EOGV, Trigger (uV and blank unit), Stimulus, ECGaVR all fail automatic EEG selection
  const auxWs = new Workspace(new LocalMemoryFs());
  const samples = new Float32Array(512);
  for (let i = 0; i < samples.length; i++) samples[i] = 20 * Math.sin(2 * Math.PI * 10 * (i / 128));
  const rawBytes = new Uint8Array(samples.buffer);
  const auxCases: Array<[string, string]> = [
    ["ECGI", "uV"],
    ["EKGII", "uV"],
    ["EOGH", "uV"],
    ["EOGV", "uV"],
    ["Trigger", "uV"],
    ["Trigger", ""],
    ["Stimulus", "uV"],
    ["ECGaVR", "uV"],
  ];
  for (let i = 0; i < auxCases.length; i++) {
    const [label, unit] = auxCases[i];
    const sub = `sub-${String(i + 1).padStart(2, "0")}`;
    const vhdr = [
      "Brain Vision Data Exchange Header File Version 1.0",
      "[Common Infos]",
      `DataFile=${sub}_task-rest_eeg.eeg`,
      "DataFormat=BINARY",
      "DataOrientation=MULTIPLEXED",
      "NumberOfChannels=1",
      "SamplingInterval=7812.5",
      "[Binary Infos]",
      "BinaryFormat=IEEE_FLOAT_32",
      "[Channel Infos]",
      `Ch1=${label},,1,${unit}`,
    ].join("\n");
    await auxWs.write(`aux9/${sub}/eeg/${sub}_task-rest_eeg.vhdr`, new TextEncoder().encode(vhdr));
    await auxWs.write(`aux9/${sub}/eeg/${sub}_task-rest_eeg.eeg`, rawBytes);
  }
  const auxBridge = makeBridgeFromWorkspace(auxWs);
  const auxRes = await runBatchEegBandpower(
    { listDir: (dir) => auxBridge.list(dir), fs: auxBridge },
    { root: "aux9", durationSec: 4 },
  );
  assert.equal(auxRes.succeededRecordings, 0, "ECGI/EKGII/EOGH/EOGV/Trigger/Stimulus/ECGaVR must not succeed auto EEG selection");
  assert.equal(auxRes.failedRecordings, auxCases.length);

  // 2. P2 #5: Singleton sample SD (ddof=1) is NaN in TS, null in AI tool output, and "(SD n/a)" in generated Python notebook
  const sWs = new Workspace(new LocalMemoryFs());
  const makeBv = (sub: string, unit: string) =>
    [
      "Brain Vision Data Exchange Header File Version 1.0",
      "[Common Infos]",
      `DataFile=${sub}_task-rest_eeg.eeg`,
      "DataFormat=BINARY",
      "DataOrientation=MULTIPLEXED",
      "NumberOfChannels=1",
      "SamplingInterval=7812.5",
      "[Binary Infos]",
      "BinaryFormat=IEEE_FLOAT_32",
      "[Channel Infos]",
      `Ch1=Oz,,1,${unit}`,
    ].join("\n");
  // Two subjects, only ONE has a verified voltage unit -> rel% has n=2 (finite SD), verified power has n=1 (NaN SD!)
  await sWs.write("sd1/sub-01/eeg/sub-01_task-rest_eeg.vhdr", new TextEncoder().encode(makeBv("sub-01", "uV")));
  await sWs.write("sd1/sub-01/eeg/sub-01_task-rest_eeg.eeg", rawBytes);
  await sWs.write("sd1/sub-02/eeg/sub-02_task-rest_eeg.vhdr", new TextEncoder().encode(makeBv("sub-02", "")));
  await sWs.write("sd1/sub-02/eeg/sub-02_task-rest_eeg.eeg", rawBytes);
  const sBridge = makeBridgeFromWorkspace(sWs);
  const sRes = await runBatchEegBandpower(
    { listDir: (dir) => sBridge.list(dir), fs: sBridge },
    { root: "sd1", durationSec: 4 },
  );
  const sAlpha = sRes.groupSummary.find((g) => g.band === "alpha")!;
  assert.equal(sAlpha.subjectCount, 2);
  assert.equal(sAlpha.verifiedPowerSubjectCount, 1);
  assert.equal(Number.isFinite(sAlpha.sdRelPct), true);
  assert.equal(Number.isNaN(sAlpha.sdPowerUv2), true, "Singleton verified absolute power SD (ddof=1) must be NaN, not 0");

  // Single-subject cohort: sdRelPct, sdPowerUv2, and peakAlphaSummary.sdHz must ALL be NaN (and null in AI tool, SD n/a in Python)
  const oneWs = new Workspace(new LocalMemoryFs());
  await oneWs.write("one/sub-01/eeg/sub-01_task-rest_eeg.vhdr", new TextEncoder().encode(makeBv("sub-01", "uV")));
  await oneWs.write("one/sub-01/eeg/sub-01_task-rest_eeg.eeg", rawBytes);
  const oneBridge = makeBridgeFromWorkspace(oneWs);
  const oneRes = await runBatchEegBandpower(
    { listDir: (dir) => oneBridge.list(dir), fs: oneBridge },
    { root: "one", durationSec: 4 },
  );
  const oneAlpha = oneRes.groupSummary.find((g) => g.band === "alpha")!;
  assert.equal(Number.isNaN(oneAlpha.sdRelPct), true, "Singleton sdRelPct must be NaN");
  assert.equal(Number.isNaN(oneAlpha.sdPowerUv2), true, "Singleton sdPowerUv2 must be NaN");
  assert.equal(Number.isNaN(oneRes.peakAlphaSummary.sdHz), true, "Singleton peakAlphaSummary.sdHz must be NaN");

  const oneTools = new Map(
    createNeurodeskAiTools({ getBridge: () => oneBridge, executeCommand: async () => undefined }).map((d) => [
      d.name,
      d.tool,
    ]),
  );
  const aiOne = (await oneTools.get("neurodesk_cohort_eeg_bandpower")!.execute({
    root: "one",
    durationSec: 4,
  })) as {
    success: boolean;
    groupSummary: Array<{ band: string; sdRelPct: number | null; sdPowerUv2: number | null }>;
    peakAlphaSummary: { sdHz: number | null };
  };
  assert.equal(aiOne.success, true);
  assert.equal(aiOne.groupSummary.find((g) => g.band === "alpha")!.sdRelPct, null);
  assert.equal(aiOne.groupSummary.find((g) => g.band === "alpha")!.sdPowerUv2, null);
  assert.equal(aiOne.peakAlphaSummary.sdHz, null);

  const oneTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wave-ah-sd1-"));
  try {
    fs.writeFileSync(path.join(oneTmp, "cohort_eeg_bandpower_long.tsv"), formatCohortEegLongTsv(oneRes), "utf8");
    const nb = JSON.parse(
      buildCohortEegNotebook({
        root: "one",
        longTsvPath: "cohort_eeg_bandpower_long.tsv",
        wideTsvPath: "cohort_eeg_bandpower_wide.tsv",
        scannedRecordings: oneRes.scannedRecordings,
        succeededRecordings: oneRes.succeededRecordings,
      }),
    ) as { cells: Array<{ cell_type: string; source: string[] }> };
    const pyCode = nb.cells.find((c) => c.cell_type === "code")!.source.join("");
    const pyOut = execFileSync("python3", ["-c", pyCode], { cwd: oneTmp, encoding: "utf8" });
    assert.ok(pyOut.includes("n_subjects=1") && pyOut.includes("(SD n/a)"), `Expected (SD n/a) in singleton notebook output:\n${pyOut}`);
  } finally {
    fs.rmSync(oneTmp, { recursive: true, force: true });
  }

  // 3. P2 #3: syncActiveLocalModelToSettings rolls back on rejected _settings.set & subscribeLocalAiSettingsChange fires
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const smolId = BROWSER_LOCAL_MODELS[1];
  const syncProv: LocalModelProviderConfigLike = {
    id: "local-1",
    name: BROWSER_LOCAL_PROVIDER_NAME,
    provider: BROWSER_LOCAL_PROVIDER_ID,
    model: qwenId,
  };
  const syncArr = [syncProv];
  const syncSettings: LocalModelSettingsModelLike = {
    config: { defaultProvider: "local-1", providers: syncArr },
    _settings: {
      composite: { defaultProvider: "local-1", providers: syncArr },
      set: async () => {
        throw new Error("Disk full");
      },
    },
    updateProvider: async (id, updates) => {
      const target = syncArr.find((p) => p.id === id);
      if (target) Object.assign(target, updates);
      try {
        await syncSettings._settings!.set!("providers", syncArr);
      } catch {}
    },
  };
  await assert.rejects(() => syncActiveLocalModelToSettings(syncSettings, smolId), /Failed to persist/);
  assert.equal(syncProv.model, qwenId, "Failed Use/sync persistence must roll back shared provider object to Qwen");

  let notified = 0;
  const unsubChange = subscribeLocalAiSettingsChange(() => {
    notified += 1;
  });
  emitLocalAiSettingsChange();
  unsubChange();
  emitLocalAiSettingsChange();
  assert.equal(notified, 1);

  // 4. P2 #2: cohort-batch-panels.ts checks operation generation (`runGen !== eegGen` / `voluGen`) across export & notebook awaits
  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/cohort-batch-panels.ts"), "utf8");
  assert.ok(panelSrc.includes("runGen !== eegGen") && panelSrc.includes("runGen !== voluGen"));

  // 5. P2 #4: Python PEP 709 allows lambda parameters & genexpr targets shadowed by inner comprehensions while still catching undefineds
  const pyR9Probe = `
import importlib.util
spec = importlib.util.spec_from_file_location("chk", "scripts/check-python-scripts.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
cases = [
    ("lambda_param_comp_ok", "f = lambda items: [items for items in items]\\n", 0),
    ("genexpr_nested_comp_ok", "def g():\\n    return ([i for i in i] for i in [[1, 2]])\\n", 0),
    ("genexpr_nested_undef_bad", "def g():\\n    return ([k for k in k] for i in [[1, 2]])\\n", 1),
    ("fn_reused_comp_undef_still_bad", "def f():\\n    xs = [i for i in range(3)]\\n    return [i for j in xs]\\n", 1),
]
for name, src, exp in cases:
    errs = mod.check_source(src, f"{name}.py")
    assert len(errs) == exp, f"{name}: expected {exp}, got {errs}"
print("R9_PY_OK")
`;
  const pyR9Out = execFileSync("python3", ["-c", pyR9Probe], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.ok(pyR9Out.includes("R9_PY_OK"));
});

test("Wave AH Round 10 regressions: descriptive aux EDF rejection, SettingRegistry raw & 2-provider reload rollback, sync coordinator seq-guarded rollback, delayed-write exportCohortTsvPair, Python lambda walrus PEP 709", async () => {
  // 1. P1 #1: Descriptive auxiliary channel labels in EDF recordings are rejected while standard EEG labels succeed
  const auxWs = new Workspace(new LocalMemoryFs());
  const descriptiveAux = [
    "EOGLeft",
    "EOGRight",
    "ChinEMG",
    "EMGChin",
    "ECGLeadII",
    "EOGHorizontal",
    "EOGVertical",
    "StimulusCode",
    "TriggerCode",
    "EOGhor",
    "E.O.G",
    "Photic",
    "ExG1",
    "BIP1",
    "GSR",
  ];
  for (let i = 0; i < descriptiveAux.length; i++) {
    const sub = `sub-${String(i + 1).padStart(2, "0")}`;
    const edf = makeSyntheticEdf({
      durationSec: 4,
      channels: [{ label: descriptiveAux[i], unit: "uV", freqHz: 10, ampUv: 25, sampleRateHz: 128 }],
    });
    await auxWs.write(`aux10/${sub}/eeg/${sub}_task-rest_eeg.edf`, edf);
  }
  const auxBridge = makeBridgeFromWorkspace(auxWs);
  const auxRes = await runBatchEegBandpower(
    { listDir: (dir) => auxBridge.list(dir), fs: auxBridge },
    { root: "aux10", durationSec: 4 },
  );
  assert.equal(auxRes.succeededRecordings, 0, "Descriptive aux-only EDF recordings must fail automatic EEG selection");
  assert.equal(auxRes.failedRecordings, descriptiveAux.length);

  // Confirm standard EEG labels (including Temporal1, ECoG1, E1, AFF1h, TP9, EEG Fpz-Cz) are NOT falsely rejected
  const eegWs = new Workspace(new LocalMemoryFs());
  const validEegLabels = ["Fp1", "Cz", "A1", "M1", "TP9", "AFF1h", "E1", "ECoG1", "Temporal1", "EEG Fpz-Cz"];
  for (let i = 0; i < validEegLabels.length; i++) {
    const sub = `sub-${String(i + 1).padStart(2, "0")}`;
    const edf = makeSyntheticEdf({
      durationSec: 4,
      channels: [{ label: validEegLabels[i], unit: "uV", freqHz: 10, ampUv: 25, sampleRateHz: 128 }],
    });
    await eegWs.write(`eeg10/${sub}/eeg/${sub}_task-rest_eeg.edf`, edf);
  }
  const eegBridge = makeBridgeFromWorkspace(eegWs);
  const eegRes = await runBatchEegBandpower(
    { listDir: (dir) => eegBridge.list(dir), fs: eegBridge },
    { root: "eeg10", durationSec: 4 },
  );
  assert.equal(eegRes.succeededRecordings, validEegLabels.length, "All valid EEG labels must remain eligible");
  assert.equal(eegRes.failedRecordings, 0);

  // 2. P2 #2: Failed persistence reverts SettingRegistry `plugin.raw` AND reloads durable state across 1- and 2-provider cases
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const smol360Id = BROWSER_LOCAL_MODELS[1];
  const smol135Id = BROWSER_LOCAL_MODELS[2];

  function createRegistryBackedModel(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    failOnSaveCall?: number;
    enableReload?: boolean;
  }) {
    const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
    };
    let saveCalls = 0;
    let reloadCalls = 0;
    let disposedReloads = 0;

    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      data: {
        composite: structuredClone(durableData),
        user: structuredClone(durableData),
      },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const config: {
      defaultProvider: string;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled?: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
    };

    const loadFromSettings = () => {
      config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
    };

    const reload = async (id: string) => {
      reloadCalls += 1;
      const fresh = structuredClone(durableData);
      plugins[id].raw = JSON.stringify(fresh, null, 2);
      plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
      loadFromSettings();
      return {
        dispose: () => {
          disposedReloads += 1;
        },
      };
    };

    const rawSettings = {
      id: pluginId,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      registry: opts.enableReload !== false ? { plugins, reload } : { plugins },
      set: async (key: string, value: unknown) => {
        // Mirror JupyterLab SettingRegistry.set: mutate plugins[pluginId].raw BEFORE saving!
        const parsed = JSON.parse(plugins[pluginId].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[pluginId].raw = JSON.stringify(parsed, null, 2);
        saveCalls += 1;
        if (opts.failOnSaveCall !== undefined && saveCalls === opts.failOnSaveCall) {
          throw new Error(`Simulated connector.save failure #${saveCalls}`);
        }
        durableData = JSON.parse(plugins[pluginId].raw) as Record<string, unknown>;
        // Mirror SettingRegistry._save reload on success (fresh provider object references!)
        const fresh = structuredClone(durableData);
        plugins[pluginId].raw = JSON.stringify(fresh, null, 2);
        plugins[pluginId].data = { composite: fresh, user: structuredClone(fresh) };
        loadFromSettings();
      },
    };

    const model: LocalModelSettingsModelLike & { _loadFromSettings: () => void } = {
      get config() {
        return { ...config };
      },
      get providers() {
        return [...config.providers];
      },
      _settings: rawSettings,
      _loadFromSettings: loadFromSettings,
      updateProvider: async (id, updates) => {
        const idx = config.providers.findIndex((p) => p?.id === id);
        if (idx >= 0) {
          Object.assign(config.providers[idx], updates);
        }
        try {
          await rawSettings.set("providers", config.providers);
        } catch {
          // Swallowed exactly like Jupyternaut 0.22.0 _saveSetting()
        }
      },
    };
    return {
      model,
      rawSettings,
      getDurable: () => durableData,
      getReloadCalls: () => reloadCalls,
      getDisposedReloads: () => disposedReloads,
    };
  }

  // 2A: Single local provider fails save -> raw reverted & reloaded -> unrelated `toolsEnabled` save NEVER resurrects failed model
  const singleEnv = createRegistryBackedModel({
    initialProviders: [
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    failOnSaveCall: 1,
  });
  await assert.rejects(() => syncActiveLocalModelToSettings(singleEnv.model, smol135Id), /Failed to persist/);
  assert.ok(singleEnv.getReloadCalls() >= 1, "Failed save must reload durable state from registry");
  assert.equal(
    singleEnv.getDisposedReloads(),
    singleEnv.getReloadCalls(),
    "Every temporary reloaded Settings handle must be disposed",
  );
  assert.equal((JSON.parse(singleEnv.rawSettings.plugin.raw).providers as Array<{ model: string }>)[0].model, qwenId);
  // Now save an unrelated setting (`toolsEnabled = false`): the failed SmolLM2-135M model MUST NOT resurface!
  await singleEnv.rawSettings.set("toolsEnabled", false);
  assert.equal(singleEnv.getDurable().toolsEnabled, false);
  assert.equal(
    (singleEnv.getDurable().providers as Array<{ model: string }>)[0].model,
    qwenId,
    "Unrelated toolsEnabled save must not persist previously rejected local model from dirty plugin.raw",
  );

  // 2B: Two local providers where write #1 succeeds (replacing object references!) and write #2 fails -> rollback restores p2 cleanly
  for (const enableReload of [true, false]) {
    const twoEnv = createRegistryBackedModel({
      initialProviders: [
        { id: "local-1", name: "Local A", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "local-2", name: "Local B", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      defaultProvider: "local-2",
      failOnSaveCall: 2,
      enableReload,
    });
    await assert.rejects(() => syncActiveLocalModelToSettings(twoEnv.model, smol135Id), /Failed to persist/);
    const afterProvs = twoEnv.model.providers!;
    assert.equal(afterProvs.find((p) => p.id === "local-1")?.model, smol135Id, "Write #1 durably persisted local-1");
    assert.equal(
      afterProvs.find((p) => p.id === "local-2")?.model,
      qwenId,
      `Write #2 failure must restore local-2 to Qwen even after write #1 replaced object references (enableReload=${enableReload})`,
    );
    const rawProvs = JSON.parse(twoEnv.rawSettings.plugin.raw).providers as Array<{ id: string; model: string }>;
    assert.equal(rawProvs.find((p) => p.id === "local-2")?.model, qwenId, "plugin.raw must not keep rejected local-2 model");
  }

  // 3. P2 #3 (+ Opus P3 #1 & #2): Delayed failed sync does NOT clobber newer model choice, and unrecognized durableModel never sticks suppress flag
  let enteredFirstSave!: () => void;
  const firstSaveEntered = new Promise<void>((resolve) => {
    enteredFirstSave = resolve;
  });
  let releaseFirstSave!: () => void;
  const firstSaveGate = new Promise<void>((resolve) => {
    releaseFirstSave = resolve;
  });
  let currentModelOnSettings: string = qwenId;
  const raceSettings: LocalModelSettingsModelLike = {
    get config() {
      return {
        defaultProvider: "local-1",
        providers: [
          { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: currentModelOnSettings },
        ],
      };
    },
    get providers() {
      return this.config!.providers!;
    },
  };
  let syncAttempts = 0;
  const coordinator = createBrowserLocalModelSyncCoordinator({
    settingsModel: raceSettings,
    collectLiveManagers: () => [],
    syncSettings: async (_sm, nextModelId) => {
      syncAttempts += 1;
      if (syncAttempts === 1) {
        enteredFirstSave();
        await firstSaveGate;
        throw new Error("Delayed first save rejected");
      }
      currentModelOnSettings = nextModelId;
      return 1;
    },
  });
  setActiveBrowserLocalModelId(qwenId);
  const unsubActive = subscribeActiveBrowserLocalModel((m) => coordinator.onModelSelected(m));
  try {
    // User clicks B (smol360Id), whose save pauses; while paused, user clicks C (smol135Id).
    setActiveBrowserLocalModelId(smol360Id);
    await firstSaveEntered;
    setActiveBrowserLocalModelId(smol135Id);
    releaseFirstSave();
    await coordinator.whenIdle();
    assert.equal(syncAttempts, 2, "First sync must have entered and failed, followed by second sync");
    assert.equal(currentModelOnSettings, smol135Id, "Jupyternaut must end up on the newer selection (SmolLM2-135M)");
    assert.equal(
      getActiveBrowserLocalModelId(),
      smol135Id,
      "Older failed sync must NOT roll back active preference over newer SmolLM2-135M selection",
    );

    // Opus P3 #2: Unrecognized durable model in settings on failure must NOT leave suppressNextModelSync stuck
    currentModelOnSettings = "legacy/unrecognized-model-id";
    let failOnce = true;
    const syncedAfter: string[] = [];
    const stickCoord = createBrowserLocalModelSyncCoordinator({
      settingsModel: raceSettings,
      collectLiveManagers: () => [],
      syncSettings: async (_sm, nextModelId) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("First sync failed");
        }
        syncedAfter.push(nextModelId);
        return 1;
      },
    });
    stickCoord.onModelSelected(smol360Id);
    await stickCoord.whenIdle();
    stickCoord.onModelSelected(qwenId);
    await stickCoord.whenIdle();
    assert.deepEqual(syncedAfter, [qwenId], "suppressNextModelSync must never stay stuck after unknown durableModel");
  } finally {
    unsubActive();
    setActiveBrowserLocalModelId(qwenId);
  }

  // 4. P2 #4 (+ Codex Standards + Opus P3 #4): Delayed-write behavioral test on exportCohortTsvPair
  let gen = 1;
  let releaseLongWrite!: () => void;
  const longWriteGate = new Promise<void>((resolve) => {
    releaseLongWrite = resolve;
  });
  const writtenFiles: string[] = [];
  let cachedPaths: { longPath: string; widePath: string } | undefined;
  let refreshCount = 0;
  let statusCalls = 0;

  const expectedGen1 = gen;
  const staleExportPromise = exportCohortTsvPair({
    longRelPath: "derivatives/cohort_eeg_bandpower.tsv",
    longTsv: "a\tb\n1\t2\n",
    wideRelPath: "derivatives/cohort_eeg_bandpower_wide.tsv",
    wideTsv: "a\tb\n1\t2\n",
    commitText: async (relPath) => {
      writtenFiles.push(relPath);
      if (relPath.endsWith("bandpower.tsv")) {
        await longWriteGate;
      }
      return relPath;
    },
    refreshFileBrowser: async () => {
      refreshCount += 1;
    },
    isStale: () => expectedGen1 !== gen,
    onExported: (p) => {
      cachedPaths = p;
    },
    onStatus: () => {
      statusCalls += 1;
    },
  });
  // Advance generation while long TSV write is still paused -> wide TSV, cache, refresh, and status must ALL be skipped!
  gen += 1;
  releaseLongWrite();
  const staleResult = await staleExportPromise;
  assert.equal(staleResult, undefined);
  assert.deepEqual(writtenFiles, ["derivatives/cohort_eeg_bandpower.tsv"], "Stale export must not write the second (wide) TSV");
  assert.equal(cachedPaths, undefined, "Stale export must not cache paths");
  assert.equal(refreshCount, 0, "Stale export must not trigger filebrowser:refresh");
  assert.equal(statusCalls, 0, "Stale export must not overwrite status");

  // Also verify pausing during second (wide) write aborts before cache/refresh/status, and happy path succeeds
  writtenFiles.length = 0;
  let enteredWideWrite!: () => void;
  const wideWriteEntered = new Promise<void>((resolve) => {
    enteredWideWrite = resolve;
  });
  let releaseWideWrite!: () => void;
  const wideWriteGate = new Promise<void>((resolve) => {
    releaseWideWrite = resolve;
  });
  const expectedGen2 = gen;
  const staleWidePromise = exportCohortTsvPair({
    longRelPath: "derivatives/cohort_volumetry.tsv",
    longTsv: "x\n1\n",
    wideRelPath: "derivatives/cohort_volumetry_wide.tsv",
    wideTsv: "x\n1\n",
    commitText: async (relPath) => {
      writtenFiles.push(relPath);
      if (relPath.endsWith("_wide.tsv")) {
        enteredWideWrite();
        await wideWriteGate;
      }
      return relPath;
    },
    refreshFileBrowser: async () => {
      refreshCount += 1;
    },
    isStale: () => expectedGen2 !== gen,
    onExported: (p) => {
      cachedPaths = p;
    },
    onStatus: () => {
      statusCalls += 1;
    },
  });
  await wideWriteEntered;
  gen += 1;
  releaseWideWrite();
  assert.equal(await staleWidePromise, undefined);
  assert.deepEqual(writtenFiles, ["derivatives/cohort_volumetry.tsv", "derivatives/cohort_volumetry_wide.tsv"]);
  assert.equal(cachedPaths, undefined);
  assert.equal(refreshCount, 0);
  assert.equal(statusCalls, 0);

  // Happy path
  const expectedGen3 = gen;
  const okPaths = await exportCohortTsvPair({
    longRelPath: "derivatives/cohort_volumetry.tsv",
    longTsv: "x\n1\n",
    wideRelPath: "derivatives/cohort_volumetry_wide.tsv",
    wideTsv: "x\n1\n",
    commitText: async (relPath) => relPath,
    refreshFileBrowser: async () => {
      refreshCount += 1;
    },
    isStale: () => expectedGen3 !== gen,
    onExported: (p) => {
      cachedPaths = p;
    },
    onStatus: () => {
      statusCalls += 1;
    },
  });
  assert.deepEqual(okPaths, {
    longPath: "derivatives/cohort_volumetry.tsv",
    widePath: "derivatives/cohort_volumetry_wide.tsv",
  });
  assert.deepEqual(cachedPaths, okPaths);
  assert.equal(refreshCount, 1);
  assert.equal(statusCalls, 1);

  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/cohort-batch-panels.ts"), "utf8");
  assert.equal(
    (panelSrc.match(/exportCohortTsvPair\(/g) ?? []).length,
    2,
    "Both volumetry and EEG TSV exporters must delegate to exportCohortTsvPair",
  );

  // 5. P2 #5: Python checker allows walrus assignment expressions in lambda bodies (PEP 709) while still catching leaks
  const pyR10Probe = `
import importlib.util
spec = importlib.util.spec_from_file_location("chk", "scripts/check-python-scripts.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
cases = [
    ("lambda_walrus_comp_ok", 'parse = lambda s: [x.strip() for x in x] if (x := s.split(",")) else []\\n', 0),
    ("lambda_walrus_in_comp_ok", "f = lambda items: ([y := v for v in items], y)\\n", 0),
    ("lambda_leaked_comp_bad", "bad = lambda s: ([x.strip() for x in s], x)\\n", 1),
    ("lambda_nested_walrus_not_leaked_outer_bad", "outer = lambda s: ((lambda: (z := s)), z)\\n", 1),
]
for name, src, exp in cases:
    errs = mod.check_source(src, f"{name}.py")
    assert len(errs) == exp, f"{name}: expected {exp}, got {errs}"
print("R10_PY_OK")
`;
  const pyR10Out = execFileSync("python3", ["-c", pyR10Probe], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.ok(pyR10Out.includes("R10_PY_OK"));
});

test("Wave AH Round 11 regressions: first-provider abort on save failure, serialized concurrent SettingRegistry writes, failed-reload provider-membership rollback, and epoch-guarded activation preference", async () => {
  const [qwenId, smol360Id, smol135Id] = BROWSER_LOCAL_MODELS;
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  /**
   * Faithful in-memory harness of JupyterLab SettingRegistry (synchronous `raw` mutation + queued
   * `_save` capturing `snapshot = plugins[id].raw`) and Jupyternaut 0.22.0 AISettingsModel
   * (including two-write first-provider `addProvider` and swallowed `_saveSetting` errors).
   */
  function createQueuedRegistryHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    onSave: (callNum: number, snapshotRaw: string) => Promise<void>;
    onFetch?: () => Promise<Record<string, unknown>>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
    };
    let saveCalls = 0;
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      data: {
        composite: structuredClone(durableData),
        user: structuredClone(durableData),
      },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    let saveQueue: Promise<void> = Promise.resolve();

    const _config: {
      defaultProvider: string;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
    };

    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
    };

    const registry = {
      plugins,
      reload: async (id: string) => {
        const fresh = opts.onFetch ? await opts.onFetch() : structuredClone(durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        _loadFromSettings();
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        // Mirror SettingRegistry.set: synchronously mutate `plugins[id].raw` and capture `snapshot`!
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        const snapshot = plugins[id].raw;
        const next = saveQueue
          .catch(() => {})
          .then(async () => {
            saveCalls += 1;
            await opts.onSave(saveCalls, snapshot);
            durableData = JSON.parse(snapshot) as Record<string, unknown>;
            const fresh = structuredClone(durableData);
            plugins[id].raw = JSON.stringify(fresh, null, 2);
            plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
            _loadFromSettings();
          });
        saveQueue = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
    };

    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };

    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {
        // Swallowed exactly like Jupyternaut 0.22.0 `_saveSetting()`
      }
    };

    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
    } = {
      _config,
      _loadFromSettings,
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      addProvider: async (providerConfig) => {
        const id = `${providerConfig.provider}-${Date.now()}`;
        const created: LocalModelProviderConfigLike = { id, ...providerConfig };
        _config.providers.push(created);
        if (_config.providers.length === 1) {
          // Exact Jupyternaut 0.22.0 two-write first-provider creation path
          await _saveSetting("providers", _config.providers);
          _config.defaultProvider = id;
          await _saveSetting("defaultProvider", _config.defaultProvider);
        } else {
          await _saveSetting("providers", _config.providers);
        }
        return id;
      },
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p?.id === id);
        if (target) Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      setActiveProvider: async (id) => {
        if (_config.providers.some((p) => p?.id === id)) {
          _config.defaultProvider = id;
          await _saveSetting("defaultProvider", id);
        }
      },
    };

    return {
      model,
      rawSettings,
      getDurable: () => durableData,
      getSaveCalls: () => saveCalls,
    };
  }

  // 1. P2 #1: Empty provider list — reject first `providers` write, allow subsequent writes -> `defaultProvider` MUST NOT persist
  const h1 = createQueuedRegistryHarness({
    initialProviders: [],
    defaultProvider: "",
    onSave: async (callNum) => {
      if (callNum === 1) throw new Error("Transient first providers write failure");
    },
  });
  await assert.rejects(() => activateBrowserLocalInSettings(h1.model, smol360Id), /Failed to persist/);
  assert.equal(h1.getSaveCalls(), 1, "Second write (defaultProvider) must be aborted after providers save fails");
  assert.deepEqual(h1.getDurable().providers, []);
  assert.equal(h1.getDurable().defaultProvider, "", "Durable storage must not contain dangling defaultProvider");
  assert.deepEqual(h1.model.providers, []);
  assert.equal(h1.model.config!.defaultProvider, "");

  // 2. P2 #2: Pause model save, concurrently toggle `toolsEnabled`, then reject model save -> rejected model MUST NOT resurrect
  let enteredPausedSave!: () => void;
  const pausedSaveEntered = new Promise<void>((r) => {
    enteredPausedSave = r;
  });
  let releasePausedSave!: () => void;
  const pausedSaveGate = new Promise<void>((r) => {
    releasePausedSave = r;
  });
  const h2 = createQueuedRegistryHarness({
    initialProviders: [
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredPausedSave();
        await pausedSaveGate;
        throw new Error("Paused model write rejected");
      }
    },
  });
  const syncPromise = syncActiveLocalModelToSettings(h2.model, smol135Id);
  await pausedSaveEntered;
  const concurrentToggle = h2.rawSettings.set("toolsEnabled", false);
  releasePausedSave();
  await assert.rejects(() => syncPromise, /Failed to persist/);
  await concurrentToggle;
  assert.equal(h2.getDurable().toolsEnabled, false, "Concurrent toolsEnabled write must succeed");
  assert.equal(
    (h2.getDurable().providers as LocalModelProviderConfigLike[])[0].model,
    qwenId,
    "Concurrent unrelated save must not resurrect rejected SmolLM2-135M in durable storage",
  );
  assert.equal(h2.model.providers![0].model, qwenId, "Live settings must remain on Qwen");

  // 3. P2 #3: Start with 1 remote provider, reject local creation AND reject rollback reload -> fallback removes newly created local provider
  let failH3Save = true;
  let failH3Fetch = false;
  const h3 = createQueuedRegistryHarness({
    initialProviders: [{ id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" }],
    defaultProvider: "openai-1",
    onSave: async () => {
      if (failH3Save) {
        failH3Fetch = true;
        throw new Error("Create save failed");
      }
    },
    onFetch: async () => {
      if (failH3Fetch) throw new Error("Reload fetch failed");
      return structuredClone(h3.getDurable());
    },
  });
  await assert.rejects(() => activateBrowserLocalInSettings(h3.model, smol360Id), /Failed to persist/);
  assert.equal(h3.model.providers!.length, 1, "Fallback rollback must remove newly pushed local provider from _config");
  assert.equal(h3.model.providers![0].id, "openai-1");
  assert.equal(
    (h3.rawSettings.composite.providers as LocalModelProviderConfigLike[]).length,
    1,
    "Fallback rollback must remove newly pushed local provider from composite",
  );
  assert.equal(h3.model.config!.defaultProvider, "openai-1");
  // Storage recovers; renaming remote provider must NOT persist the rejected local provider!
  failH3Save = false;
  failH3Fetch = false;
  await h3.model.updateProvider!("openai-1", { ...h3.model.providers![0], name: "OpenAI Renamed" });
  const h3DurableProvs = h3.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h3DurableProvs.length, 1, "Renaming remote provider must not persist rejected local provider");
  assert.equal(h3DurableProvs[0].name, "OpenAI Renamed");

  // 4. P2 #4: Pause activation of B, select C while paused, finish activation of B -> both preference and durable settings end on C
  let enteredAct!: () => void;
  const actEntered = new Promise<void>((r) => {
    enteredAct = r;
  });
  let releaseAct!: () => void;
  const actGate = new Promise<void>((r) => {
    releaseAct = r;
  });
  const h4 = createQueuedRegistryHarness({
    initialProviders: [
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredAct();
        await actGate;
      }
    },
  });
  setActiveBrowserLocalModelId(qwenId);
  const coord4 = createBrowserLocalModelSyncCoordinator({
    settingsModel: h4.model,
    collectLiveManagers: () => [],
  });
  const unsub4 = subscribeActiveBrowserLocalModel((m) => coord4.onModelSelected(m));
  registerLocalAiSettingsActivator((target) => {
    coord4.supersede();
    return coord4.chainTask(() => activateBrowserLocalInSettings(h4.model, target));
  });
  try {
    const actPromise = activateBrowserLocalChatModel(smol360Id);
    await actEntered;
    setActiveBrowserLocalModelId(smol135Id);
    releaseAct();
    await actPromise;
    await coord4.whenIdle();
    assert.equal(getActiveBrowserLocalModelId(), smol135Id, "Activation of B must not overwrite newer selection C");
    assert.equal(
      (h4.getDurable().providers as LocalModelProviderConfigLike[])[0].model,
      smol135Id,
      "Durable settings must finish on newer selection C",
    );
    assert.equal(h4.model.providers![0].model, smol135Id, "Live settings must finish on newer selection C");
  } finally {
    unsub4();
    registerLocalAiSettingsActivator(null, null, null);
    setActiveBrowserLocalModelId(qwenId);
  }
});

test("Wave AH Round 12 regressions: quiesce pre-existing SettingRegistry saves, preserve independent setActiveProvider across failed sync, drain queued remote switches before activation returns, and non-deadlocking overlapping observers", async () => {
  const [qwenId, smol360Id, smol135Id] = BROWSER_LOCAL_MODELS;
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  function createFullRegistryHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    onSave: (callNum: number, snapshotRaw: string) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
    };
    let saveCalls = 0;
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      data: {
        composite: structuredClone(durableData),
        user: structuredClone(durableData),
      },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();

    const _config: {
      defaultProvider: string;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
    };

    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
    };

    const registry = {
      plugins,
      _saveQueue,
      reload: async (id: string) => {
        const fresh = structuredClone(durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        _loadFromSettings();
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        const snapshot = plugins[id].raw;
        const prev = _saveQueue.get(id) ?? Promise.resolve();
        const queued: Promise<void> = prev
          .catch(() => {})
          .then(async () => {
            saveCalls += 1;
            await opts.onSave(saveCalls, snapshot);
            durableData = JSON.parse(snapshot) as Record<string, unknown>;
            const fresh = structuredClone(durableData);
            plugins[id].raw = JSON.stringify(fresh, null, 2);
            plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
            _loadFromSettings();
          });
        _saveQueue.set(id, queued);
        return queued.finally(() => {
          if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
        });
      },
    };

    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };

    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {
        // Swallowed like Jupyternaut 0.22.0 `_saveSetting()`
      }
    };

    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
    } = {
      _config,
      _loadFromSettings,
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p?.id === id);
        if (target) Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      setActiveProvider: async (id) => {
        if (_config.providers.some((p) => p?.id === id)) {
          _config.defaultProvider = id;
          await _saveSetting("defaultProvider", id);
        }
      },
    };
    return { model, rawSettings, getDurable: () => durableData };
  }

  // 1. P2 #1: Pre-existing paused toolsEnabled=false save rejects -> activation MUST NOT resurrect toolsEnabled=false
  let enteredPre!: () => void;
  const preEntered = new Promise<void>((r) => {
    enteredPre = r;
  });
  let releasePre!: () => void;
  const preGate = new Promise<void>((r) => {
    releasePre = r;
  });
  const h1 = createFullRegistryHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredPre();
        await preGate;
        throw new Error("Pre-existing toolsEnabled write failed");
      }
    },
  });
  // Start toolsEnabled=false BEFORE activation installs the controller:
  const preSave = h1.rawSettings.set("toolsEnabled", false);
  await preEntered;
  const act1 = activateBrowserLocalInSettings(h1.model, smol360Id);
  releasePre();
  await assert.rejects(() => preSave, /Pre-existing toolsEnabled write failed/);
  await act1;
  assert.equal(h1.getDurable().toolsEnabled, true, "Activation must not resurrect rejected pre-existing toolsEnabled=false");
  assert.equal(h1.getDurable().defaultProvider, "local-1");
  assert.equal((h1.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "local-1")?.model, smol360Id);

  // 2. P2 #2: Remote default, pause model sync, independently call setActiveProvider("local-1"), reject sync -> local-1 stays active
  let enteredSync2!: () => void;
  const sync2Entered = new Promise<void>((r) => {
    enteredSync2 = r;
  });
  let releaseSync2!: () => void;
  const sync2Gate = new Promise<void>((r) => {
    releaseSync2 = r;
  });
  const h2 = createFullRegistryHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredSync2();
        await sync2Gate;
        throw new Error("Paused model sync rejected");
      }
    },
  });
  const sync2 = syncActiveLocalModelToSettings(h2.model, smol135Id);
  await sync2Entered;
  const indepSelect = h2.model.setActiveProvider!("local-1");
  releaseSync2();
  await assert.rejects(() => sync2, /Failed to persist/);
  await indepSelect;
  assert.equal(h2.getDurable().defaultProvider, "local-1", "Independent setActiveProvider must persist local-1 after failed sync");
  assert.equal(h2.model.config!.defaultProvider, "local-1", "Live config must keep independent local-1 selection");
  assert.equal((h2.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "local-1")?.model, qwenId);

  // 3. P2 #3: Pause activation default-provider save, queue remote selection, release activation while remote save paused -> activation waits and fails
  let enteredAct3!: () => void;
  const act3Entered = new Promise<void>((r) => {
    enteredAct3 = r;
  });
  let releaseAct3!: () => void;
  const act3Gate = new Promise<void>((r) => {
    releaseAct3 = r;
  });
  let enteredRemote3!: () => void;
  const remote3Entered = new Promise<void>((r) => {
    enteredRemote3 = r;
  });
  let releaseRemote3!: () => void;
  const remote3Gate = new Promise<void>((r) => {
    releaseRemote3 = r;
  });
  const h3 = createFullRegistryHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async (callNum) => {
      if (callNum === 2) {
        enteredAct3();
        await act3Gate;
      } else if (callNum === 3) {
        enteredRemote3();
        await remote3Gate;
      }
    },
  });
  let act3Settled = false;
  const act3 = activateBrowserLocalInSettings(h3.model, qwenId).finally(() => {
    act3Settled = true;
  });
  await act3Entered;
  const queuedRemote = h3.model.setActiveProvider!("openai-1");
  releaseAct3();
  await remote3Entered;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(act3Settled, false, "Activation must drain queued remote switch before returning");
  releaseRemote3();
  await queuedRemote;
  await assert.rejects(() => act3, /default provider|changed away|Zero-egress/i);

  // 4. Opus P3 #1 & Codex P3: Overlapping direct calls to sync and activate settle cleanly without deadlocking
  const h4 = createFullRegistryHarness({
    initialProviders: [
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      await new Promise((r) => setTimeout(r, 5));
    },
  });
  const settled = await Promise.allSettled([
    syncActiveLocalModelToSettings(h4.model, smol360Id),
    activateBrowserLocalInSettings(h4.model, smol135Id),
  ]);
  assert.equal(settled.length, 2, "Overlapping direct sync and activate must settle without deadlocking");
  const finalDurableModel = (h4.getDurable().providers as LocalModelProviderConfigLike[])[0].model;
  assert.ok(
    finalDurableModel === smol360Id || finalDurableModel === smol135Id,
    `Expected durable model to converge to one of the requested models, got ${finalDurableModel}`,
  );
  assert.equal(h4.model.providers![0].model, finalDurableModel, "Live model must match durable state after concurrent calls");
});

test("Wave AH Round 13 regressions: drain concurrent addProvider during checkpoint reload, rebase concurrent provider rename across failed sync, abort on mandatory reload failure, recover after post-session write failure, and synchronous final drain check", async () => {
  const [qwenId, smol360Id, smol135Id] = BROWSER_LOCAL_MODELS;
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  function createHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onReload?: (callNum: number) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
    };
    let saveCalls = 0;
    let reloadCalls = 0;
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const _config: { defaultProvider: string; providers: LocalModelProviderConfigLike[]; toolsEnabled: boolean } = {
      defaultProvider: opts.defaultProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
    };
    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
    };
    const registry = {
      plugins,
      _saveQueue,
      reload: async (id: string) => {
        reloadCalls += 1;
        await opts.onReload?.(reloadCalls);
        const fresh = structuredClone(durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        _loadFromSettings();
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        const snapshot = plugins[id].raw;
        const prev = _saveQueue.get(id) ?? Promise.resolve();
        const queued: Promise<void> = prev
          .catch(() => {})
          .then(async () => {
            saveCalls += 1;
            await opts.onSave?.(saveCalls, snapshot);
            durableData = JSON.parse(snapshot) as Record<string, unknown>;
            const fresh = structuredClone(durableData);
            plugins[id].raw = JSON.stringify(fresh, null, 2);
            plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
            _loadFromSettings();
          });
        _saveQueue.set(id, queued);
        return queued.finally(() => {
          if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
        });
      },
    };
    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };
    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {}
    };
    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
      removeProvider: (id: string) => Promise<void>;
    } = {
      _config,
      _loadFromSettings,
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      addProvider: async (cfg) => {
        const id = `${cfg.provider}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        _config.providers.push({ id, ...cfg });
        await _saveSetting("providers", _config.providers);
        return id;
      },
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p?.id === id);
        if (target) Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      removeProvider: async (id) => {
        const idx = _config.providers.findIndex((p) => p?.id === id);
        if (idx >= 0) {
          _config.providers.splice(idx, 1);
          await _saveSetting("providers", _config.providers);
        }
      },
      setActiveProvider: async (id) => {
        if (_config.providers.some((p) => p?.id === id)) {
          _config.defaultProvider = id;
          await _saveSetting("defaultProvider", id);
        }
      },
    };
    return { model, registry, rawSettings, getDurable: () => durableData };
  }

  // 1. P2 #1: Pause initial checkpoint reload, add remote provider, resume -> remote provider MUST survive activation
  let enteredInitReload!: () => void;
  const initReloadEntered = new Promise<void>((r) => {
    enteredInitReload = r;
  });
  let releaseInitReload!: () => void;
  const initReloadGate = new Promise<void>((r) => {
    releaseInitReload = r;
  });
  const h1 = createHarness({
    initialProviders: [
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onReload: async (callNum) => {
      if (callNum === 1) {
        enteredInitReload();
        await initReloadGate;
      }
    },
  });
  const act1 = activateBrowserLocalInSettings(h1.model, smol360Id);
  await initReloadEntered;
  const addRemote = h1.model.addProvider!({ name: "Added Remote", provider: "openai", model: "gpt-5" });
  releaseInitReload();
  await addRemote;
  await act1;
  const h1Provs = h1.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h1Provs.length, 2, "Provider added during initial checkpoint reload must survive activation");
  assert.ok(h1Provs.some((p) => p.name === "Added Remote"));
  assert.equal(h1Provs.find((p) => p.id === "local-1")?.model, smol360Id);

  // 2. P2 #2: Pause model sync, concurrently rename remote provider, reject sync -> rename persists WITHOUT resurrecting rejected local model
  let enteredSync2!: () => void;
  const sync2Entered = new Promise<void>((r) => {
    enteredSync2 = r;
  });
  let releaseSync2!: () => void;
  const sync2Gate = new Promise<void>((r) => {
    releaseSync2 = r;
  });
  const h2 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredSync2();
        await sync2Gate;
        throw new Error("Paused model sync rejected");
      }
    },
  });
  const sync2 = syncActiveLocalModelToSettings(h2.model, smol135Id);
  await sync2Entered;
  const rename2 = h2.model.updateProvider!("openai-1", { ...h2.model.providers![0], name: "OpenAI Renamed" });
  releaseSync2();
  await assert.rejects(() => sync2, /Failed to persist/);
  await rename2;
  const h2Provs = h2.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h2Provs.find((p) => p.id === "openai-1")?.name, "OpenAI Renamed");
  assert.equal(
    h2Provs.find((p) => p.id === "local-1")?.model,
    qwenId,
    "Concurrent remote provider rename must NOT resurrect rejected SmolLM2-135M model",
  );

  // 3. P2 #3: Reject pre-existing toolsEnabled=false save AND reject checkpoint reload -> activation aborts instead of persisting toolsEnabled=false
  let enteredPre3!: () => void;
  const pre3Entered = new Promise<void>((r) => {
    enteredPre3 = r;
  });
  let releasePre3!: () => void;
  const pre3Gate = new Promise<void>((r) => {
    releasePre3 = r;
  });
  const h3 = createHarness({
    initialProviders: [
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredPre3();
        await pre3Gate;
        throw new Error("Pre-existing toolsEnabled save failed");
      }
    },
    onReload: async () => {
      throw new Error("Mandatory recovery reload failed");
    },
  });
  const pre3 = h3.rawSettings.set("toolsEnabled", false);
  await pre3Entered;
  const act3 = activateBrowserLocalInSettings(h3.model, smol360Id);
  releasePre3();
  await assert.rejects(() => pre3, /Pre-existing toolsEnabled save failed/);
  await assert.rejects(() => act3, /Failed to reload durable Jupyternaut settings/);
  assert.equal(h3.getDurable().toolsEnabled, true, "Failed recovery must abort instead of persisting rejected toolsEnabled=false");

  // 4. P2 #4 + Opus P2: Post-session failed remote removal & failed remote edit do NOT persist on subsequent sync
  let failH4 = false;
  const h4 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      if (failH4) throw new Error("Post-session write failure");
    },
  });
  await activateBrowserLocalInSettings(h4.model, smol360Id);
  failH4 = true;
  await h4.model.removeProvider("openai-1");
  failH4 = false;
  await syncActiveLocalModelToSettings(h4.model, smol135Id);
  assert.ok(
    (h4.getDurable().providers as LocalModelProviderConfigLike[]).some((p) => p.id === "openai-1"),
    "Rejected post-session remote removal must not be persisted by subsequent sync",
  );
  failH4 = true;
  await h4.model.updateProvider!("openai-1", {
    ...h4.model.providers!.find((p) => p.id === "openai-1")!,
    model: "gpt-FAILED",
  });
  failH4 = false;
  await syncActiveLocalModelToSettings(h4.model, qwenId);
  assert.equal(
    (h4.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")?.model,
    "gpt-5",
    "Rejected post-session remote model edit must not be persisted by subsequent sync",
  );

  // 5. P2 #5 (and Codex R13 P3 / Opus R14 P3 #1): Inject a direct remote switch in the EXACT
  // microtask between the FINAL `drainQueuedWrites()` returning and activation's final verification
  // resuming (must fail if the final `while (true) { await drainQueuedWrites(); if (!hasPendingWrites()) break; }` loop is removed).
  let postWritesEntered = false;
  let drainGetsAfterWrites = 0;
  let injectedRemote = false;
  let remoteWrite: Promise<void> | undefined;
  const h5 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: BROWSER_LOCAL_PROVIDER_NAME, provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async (callNum) => {
      if (callNum === 2) {
        postWritesEntered = true;
      }
    },
  });
  const origSaveQueueGet = h5.registry._saveQueue.get.bind(h5.registry._saveQueue);
  h5.registry._saveQueue.get = (k: string) => {
    const val = origSaveQueueGet(k);
    if (postWritesEntered && !injectedRemote && val === undefined) {
      drainGetsAfterWrites += 1;
      // Calls 1..3 are the first drain loop (pendingReg, nextPendingReg, hasPendingWrites);
      // calls 4..5 are the FINAL drainQueuedWrites() right before final verification.
      // Queueing a microtask at call 5 fires right after the final drainQueuedWrites() resolves
      // and BEFORE activation's continuation runs `if (!observed.hasPendingWrites()) break;`.
      if (drainGetsAfterWrites === 5) {
        injectedRemote = true;
        queueMicrotask(() => {
          remoteWrite = h5.registry.set(pluginId, "defaultProvider", "openai-1");
        });
      }
    }
    return val;
  };
  await assert.rejects(
    () => activateBrowserLocalInSettings(h5.model, qwenId),
    /default provider|changed away|Zero-egress/i,
    "Microtask-queued remote switch right after final drainQueuedWrites return must be caught by synchronous continuation recheck",
  );
  assert.equal(injectedRemote, true, "Test must have triggered the post-final-drain microtask injection");
  await remoteWrite;
});

test("Wave AH Round 14 regressions: multi-provider activation preserves concurrent addProvider, multiple queued edits rebase cleanly across failed sync, persistent raw contamination blocks subsequent activation & writes, and deliberate retries persist", async () => {
  const [qwenId, smol360Id, smol135Id] = BROWSER_LOCAL_MODELS;
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  function createHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onReload?: (callNum: number) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
    };
    let saveCalls = 0;
    let reloadCalls = 0;
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const _config: { defaultProvider: string; providers: LocalModelProviderConfigLike[]; toolsEnabled: boolean } = {
      defaultProvider: opts.defaultProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
    };
    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
    };
    const registry = {
      plugins,
      _saveQueue,
      reload: async (id: string) => {
        reloadCalls += 1;
        await opts.onReload?.(reloadCalls);
        const fresh = structuredClone(durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        _loadFromSettings();
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        const snapshot = plugins[id].raw;
        const prev = _saveQueue.get(id) ?? Promise.resolve();
        const queued: Promise<void> = prev
          .catch(() => {})
          .then(async () => {
            saveCalls += 1;
            await opts.onSave?.(saveCalls, snapshot);
            durableData = JSON.parse(snapshot) as Record<string, unknown>;
            const fresh = structuredClone(durableData);
            plugins[id].raw = JSON.stringify(fresh, null, 2);
            plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
            _loadFromSettings();
          });
        _saveQueue.set(id, queued);
        return queued.finally(() => {
          if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
        });
      },
    };
    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };
    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {}
    };
    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
    } = {
      _config,
      _loadFromSettings,
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      addProvider: async (cfg) => {
        const id = `${cfg.provider}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        _config.providers.push({ id, ...cfg });
        await _saveSetting("providers", _config.providers);
        return id;
      },
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p?.id === id);
        if (target) Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      setActiveProvider: async (id) => {
        if (_config.providers.some((p) => p?.id === id)) {
          _config.defaultProvider = id;
          await _saveSetting("defaultProvider", id);
        }
      },
    };
    return { model, registry, rawSettings, getDurable: () => durableData };
  }

  // 1. P2 #1: Two local providers — pause first model update, add remote provider, resume -> remote addition survives!
  let enteredFirstUpd!: () => void;
  const firstUpdEntered = new Promise<void>((r) => {
    enteredFirstUpd = r;
  });
  let releaseFirstUpd!: () => void;
  const firstUpdGate = new Promise<void>((r) => {
    releaseFirstUpd = r;
  });
  const h1 = createHarness({
    initialProviders: [
      { id: "local-1", name: "Local 1", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "local-2", name: "Local 2", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredFirstUpd();
        await firstUpdGate;
      }
    },
  });
  const act1 = activateBrowserLocalInSettings(h1.model, smol360Id);
  await firstUpdEntered;
  const added1 = h1.model.addProvider!({ name: "Concurrent Remote", provider: "openai", model: "gpt-5" });
  releaseFirstUpd();
  await added1;
  await act1;
  const h1Provs = h1.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h1Provs.length, 3, "Concurrent remote provider added during 2-local-provider activation must survive");
  assert.ok(h1Provs.some((p) => p.name === "Concurrent Remote"));
  assert.equal(h1Provs.find((p) => p.id === "local-1")?.model, smol360Id);
  assert.equal(h1Provs.find((p) => p.id === "local-2")?.model, smol360Id);

  // 2. P2 #2: Pause local model sync, queue TWO remote edits, reject sync -> NEITHER remote edit resurrects rejected local model
  let enteredSync2!: () => void;
  const sync2Entered = new Promise<void>((r) => {
    enteredSync2 = r;
  });
  let releaseSync2!: () => void;
  const sync2Gate = new Promise<void>((r) => {
    releaseSync2 = r;
  });
  const h2 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredSync2();
        await sync2Gate;
        throw new Error("Paused model sync rejected");
      }
    },
  });
  const sync2 = syncActiveLocalModelToSettings(h2.model, smol135Id);
  await sync2Entered;
  const edit2a = h2.model.updateProvider!("openai-1", { ...h2.model.providers![0], name: "OpenAI v1" });
  const edit2b = h2.model.updateProvider!("openai-1", { ...h2.model.providers![0], name: "OpenAI v2" });
  releaseSync2();
  await assert.rejects(() => sync2, /Failed to persist/);
  await edit2a;
  await edit2b;
  const h2Provs = h2.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h2Provs.find((p) => p.id === "openai-1")?.name, "OpenAI v2");
  assert.equal(
    h2Provs.find((p) => p.id === "local-1")?.model,
    qwenId,
    "Second queued edit must NOT resurrect rejected SmolLM2-135M",
  );

  // 3. P2 #3: Failed mandatory recovery persists contamination -> 2nd activation AND ordinary switch both abort until reload recovers
  let enteredPre3!: () => void;
  const pre3Entered = new Promise<void>((r) => {
    enteredPre3 = r;
  });
  let releasePre3!: () => void;
  const pre3Gate = new Promise<void>((r) => {
    releasePre3 = r;
  });
  let failReload3 = true;
  const h3 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredPre3();
        await pre3Gate;
        throw new Error("Pre-existing toolsEnabled failed");
      }
    },
    onReload: async () => {
      if (failReload3) throw new Error("Reload unavailable");
    },
  });
  const pre3 = h3.rawSettings.set("toolsEnabled", false);
  await pre3Entered;
  const act3a = activateBrowserLocalInSettings(h3.model, smol360Id);
  releasePre3();
  await assert.rejects(() => pre3, /Pre-existing toolsEnabled failed/);
  await assert.rejects(() => act3a, /Failed to reload durable Jupyternaut settings/);
  await assert.rejects(() => activateBrowserLocalInSettings(h3.model, smol360Id), /Failed to reload durable Jupyternaut settings/);
  await assert.rejects(() => h3.rawSettings.set("defaultProvider", "local-1"), /could not be recovered/);
  assert.equal(h3.getDurable().toolsEnabled, true, "Contaminated raw must not be persisted by 2nd activation or ordinary switch");
  failReload3 = false;
  await activateBrowserLocalInSettings(h3.model, smol360Id);
  assert.equal(h3.getDurable().toolsEnabled, true);
  assert.equal(h3.getDurable().defaultProvider, "local-1");

  // 4. P2 #4 + Opus P2: Deliberate retry of a failed remote edit (both after unrelated save AND immediately) persists!
  let failSave4 = false;
  const h4 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      if (failSave4) throw new Error("Temporary write failure");
    },
  });
  await activateBrowserLocalInSettings(h4.model, qwenId);
  failSave4 = true;
  await h4.model.updateProvider!("openai-1", { ...h4.model.providers![0], model: "gpt-6", name: "OpenAI Renamed" });
  failSave4 = false;
  await h4.rawSettings.set("toolsEnabled", false);
  await h4.model.updateProvider!("openai-1", { ...h4.model.providers![0], model: "gpt-6", name: "OpenAI Renamed" });
  let h4Provs = h4.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h4Provs.find((p) => p.id === "openai-1")?.model, "gpt-6", "Deliberate retry after unrelated save must persist gpt-6");
  assert.equal(h4Provs.find((p) => p.id === "openai-1")?.name, "OpenAI Renamed");

  failSave4 = true;
  await h4.model.updateProvider!("openai-1", { ...h4.model.providers![0], model: "gpt-7" });
  failSave4 = false;
  await h4.model.updateProvider!("openai-1", { ...h4.model.providers![0], model: "gpt-7" });
  h4Provs = h4.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h4Provs.find((p) => p.id === "openai-1")?.model, "gpt-7", "Immediate deliberate retry must also persist gpt-7");
});

test("Wave AH Round 15 regressions: delta-rebase prevents post-failure resurrection and concurrent addition clobbering, preserves concurrent retries, blocks already-settled contaminated raw, revalidates chosenId provider type, protects rollback reload window, and quiesces multi-local sync", async () => {
  const [qwenId, smol360Id, smol135Id] = BROWSER_LOCAL_MODELS;
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  function createHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onReload?: (callNum: number) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
    };
    let saveCalls = 0;
    let reloadCalls = 0;
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const _config: { defaultProvider: string; providers: LocalModelProviderConfigLike[]; toolsEnabled: boolean } = {
      defaultProvider: opts.defaultProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
    };
    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
    };
    const emitPluginChanged = (id: string) => {
      _loadFromSettings();
      for (const slot of pluginChangedSlots) {
        slot(registry, id);
      }
    };
    const registry = {
      plugins,
      _saveQueue,
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      reload: async (id: string) => {
        reloadCalls += 1;
        await opts.onReload?.(reloadCalls);
        const fresh = structuredClone(durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        const snapshot = plugins[id].raw;
        const prev = _saveQueue.get(id) ?? Promise.resolve();
        const queued: Promise<void> = prev
          .catch(() => {})
          .then(async () => {
            saveCalls += 1;
            await opts.onSave?.(saveCalls, snapshot);
            durableData = JSON.parse(snapshot) as Record<string, unknown>;
            const fresh = structuredClone(durableData);
            plugins[id].raw = JSON.stringify(fresh, null, 2);
            plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
            emitPluginChanged(id);
          });
        _saveQueue.set(id, queued);
        return queued.finally(() => {
          if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
        });
      },
    };
    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };
    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {}
    };
    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
    } = {
      _config,
      _loadFromSettings,
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      addProvider: async (cfg) => {
        const id = `${cfg.provider}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        _config.providers.push({ id, ...cfg });
        await _saveSetting("providers", _config.providers);
        return id;
      },
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p.id === id);
        if (!target) return;
        Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      setActiveProvider: async (id) => {
        _config.defaultProvider = id;
        await _saveSetting("defaultProvider", id);
      },
    };
    return {
      model,
      registry,
      rawSettings,
      getDurable: () => structuredClone(durableData),
    };
  }

  // 1A (Codex R14 P2 #1a): After a failed remote edit settles (pendingWrites === 0), adding an unrelated provider NEVER resurrects it.
  // 1B (Codex R14 P2 #1b + Opus R14 P3 #3): After a failed remote edit settles, starting a slow toolsEnabled save and concurrently retrying the edit PERSISTS the retry.
  let failSave1 = false;
  let holdTools1 = false;
  let enteredTools1!: () => void;
  const tools1Entered = new Promise<void>((r) => {
    enteredTools1 = r;
  });
  let releaseTools1!: () => void;
  const tools1Gate = new Promise<void>((r) => {
    releaseTools1 = r;
  });
  const h1 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (_callNum, raw) => {
      if (failSave1) throw new Error("Rejected remote edit");
      if (holdTools1 && (JSON.parse(raw) as Record<string, unknown>).toolsEnabled === false) {
        holdTools1 = false;
        enteredTools1();
        await tools1Gate;
      }
    },
  });
  await activateBrowserLocalInSettings(h1.model, qwenId);
  // Failed edit settles completely (pendingWrites === 0)
  failSave1 = true;
  await h1.model.updateProvider!("openai-1", { ...h1.model.providers![0], model: "gpt-REJECTED" });
  failSave1 = false;
  assert.equal(h1.model.providers!.find((p) => p.id === "openai-1")?.model, "gpt-4", "Failed edit must restore in-memory provider immediately");
  // Add an unrelated provider -> must NOT resurrect gpt-REJECTED
  await h1.model.addProvider!({ name: "Anthropic", provider: "anthropic", model: "claude" });
  let h1Provs = h1.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h1Provs.find((p) => p.id === "openai-1")?.model, "gpt-4", "Unrelated addProvider after settled failure must not resurrect rejected edit");
  assert.ok(h1Provs.some((p) => p.name === "Anthropic"));
  // Now fail another edit, let it settle, start a slow toolsEnabled save, and concurrently retry the exact edit
  failSave1 = true;
  await h1.model.updateProvider!("openai-1", { ...h1.model.providers![0], model: "gpt-RETRY" });
  failSave1 = false;
  holdTools1 = true;
  const toolsWrite1 = h1.rawSettings.set("toolsEnabled", false);
  await tools1Entered;
  const retryWrite1 = h1.model.updateProvider!("openai-1", { ...h1.model.providers![0], model: "gpt-RETRY" });
  releaseTools1();
  await Promise.all([toolsWrite1, retryWrite1]);
  h1Provs = h1.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h1Provs.find((p) => p.id === "openai-1")?.model, "gpt-RETRY", "Deliberate retry queued during pending toolsEnabled write must persist");
  assert.equal(h1.getDurable().toolsEnabled, false);

  // 2 (Codex R14 P2 #2): Concurrent remote A + remote B added during 2-local-provider activation BOTH survive.
  let enteredLocal2!: () => void;
  const local2Entered = new Promise<void>((r) => {
    enteredLocal2 = r;
  });
  let releaseLocal2!: () => void;
  const local2Gate = new Promise<void>((r) => {
    releaseLocal2 = r;
  });
  let enteredRemoteA!: () => void;
  const remoteAEntered = new Promise<void>((r) => {
    enteredRemoteA = r;
  });
  let releaseRemoteA!: () => void;
  const remoteAGate = new Promise<void>((r) => {
    releaseRemoteA = r;
  });
  const h2 = createHarness({
    initialProviders: [
      { id: "local-1", name: "Local 1", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "local-2", name: "Local 2", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredLocal2();
        await local2Gate;
      } else if (callNum === 2) {
        enteredRemoteA();
        await remoteAGate;
      }
    },
  });
  const act2 = activateBrowserLocalInSettings(h2.model, smol360Id);
  await local2Entered;
  const addA = h2.model.addProvider!({ name: "Remote A", provider: "openai", model: "gpt-a" });
  releaseLocal2();
  await remoteAEntered;
  const addB = h2.model.addProvider!({ name: "Remote B", provider: "anthropic", model: "claude-b" });
  releaseRemoteA();
  await Promise.all([act2, addA, addB]);
  const h2Provs = h2.getDurable().providers as LocalModelProviderConfigLike[];
  assert.ok(h2Provs.some((p) => p.name === "Remote A"), "Remote A must survive concurrent Remote B addition");
  assert.ok(h2Provs.some((p) => p.name === "Remote B"), "Remote B must survive concurrent activation");
  assert.equal(h2Provs.find((p) => p.id === "local-1")?.model, smol360Id);
  assert.equal(h2Provs.find((p) => p.id === "local-2")?.model, smol360Id);

  // 3 (Codex R14 P2 #3): Pre-existing failed provider edit -> failed recovery -> reload recovers -> unrelated addProvider NEVER replays contaminated edit.
  let failSave3 = true;
  let failReload3 = true;
  const h3 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async () => {
      if (failSave3) throw new Error("Pre-existing provider save failed");
    },
    onReload: async () => {
      if (failReload3) throw new Error("Recovery reload failed");
    },
  });
  await h3.model.updateProvider!("openai-1", { ...h3.model.providers![0], model: "gpt-CONTAMINATED" });
  failSave3 = false;
  await assert.rejects(() => activateBrowserLocalInSettings(h3.model, smol360Id), /Failed to reload durable Jupyternaut settings/);
  // Storage recovers; unrelated addProvider runs before next activation
  failReload3 = false;
  await h3.model.addProvider!({ name: "Gemini", provider: "google", model: "gemini" });
  const h3Provs = h3.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h3Provs.find((p) => p.id === "openai-1")?.model, "gpt-4", "Recovery must never replay pre-existing contaminated provider edit");
  assert.ok(h3Provs.some((p) => p.name === "Gemini"));

  // 4 (Codex R14 P2 #4): Already-settled pre-existing toolsEnabled=false failure BEFORE controller install + failing initial reload -> activation aborts cleanly.
  let failSave4 = true;
  let failReload4 = true;
  const h4 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async () => {
      if (failSave4) throw new Error("Pre-existing settled toolsEnabled failed");
    },
    onReload: async () => {
      if (failReload4) throw new Error("Initial reload unavailable");
    },
  });
  await assert.rejects(() => h4.rawSettings.set("toolsEnabled", false), /Pre-existing settled toolsEnabled failed/);
  failSave4 = false;
  await assert.rejects(
    () => activateBrowserLocalInSettings(h4.model, smol360Id),
    /Failed to reload durable Jupyternaut settings/,
    "Already-settled pre-existing failure must abort activation when initial durable reload fails",
  );
  assert.equal(h4.getDurable().toolsEnabled, true, "Contaminated toolsEnabled=false must never be persisted");
  failReload4 = false;
  await activateBrowserLocalInSettings(h4.model, smol360Id);
  assert.equal(h4.getDurable().toolsEnabled, true);
  assert.equal(h4.getDurable().defaultProvider, "local-1");

  // 5 (Codex R14 P2 #5): Mutating chosenId to a remote provider mid-activation aborts without overwriting its model or selecting it as default.
  let enteredFirst5!: () => void;
  const first5Entered = new Promise<void>((r) => {
    enteredFirst5 = r;
  });
  let releaseFirst5!: () => void;
  const first5Gate = new Promise<void>((r) => {
    releaseFirst5 = r;
  });
  const h5 = createHarness({
    initialProviders: [
      { id: "local-other", name: "Local Other", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "local-chosen", name: "Local Chosen", provider: BROWSER_LOCAL_PROVIDER_ID, model: smol360Id },
    ],
    defaultProvider: "local-chosen",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredFirst5();
        await first5Gate;
      }
    },
  });
  const act5 = activateBrowserLocalInSettings(h5.model, smol360Id);
  await first5Entered;
  // Mutate local-chosen into a remote OpenAI provider while local-other is saving
  const mutateChosen = h5.model.updateProvider!("local-chosen", {
    id: "local-chosen",
    name: "Now Remote",
    provider: "openai",
    model: "gpt-remote-secret",
  });
  releaseFirst5();
  await mutateChosen;
  await assert.rejects(
    () => act5,
    /no longer a Neurodesk Local provider/i,
    "Activation must abort immediately if chosenId changed to a remote provider",
  );
  const h5Provs = h5.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(
    h5Provs.find((p) => p.id === "local-chosen")?.model,
    "gpt-remote-secret",
    "Activation must never overwrite a mutated remote provider's model",
  );
  assert.equal(
    h5Provs.find((p) => p.id === "local-chosen")?.provider,
    "openai",
  );

  // 6 (Opus R14 P2): Failed syncActiveLocalModelToSettings + remote edit landing while rollback reload is paused NEVER persists rejected local model.
  let holdRollback6 = false;
  let enteredRollback6!: () => void;
  const rollback6Entered = new Promise<void>((r) => {
    enteredRollback6 = r;
  });
  let releaseRollback6!: () => void;
  const rollback6Gate = new Promise<void>((r) => {
    releaseRollback6 = r;
  });
  let failSync6 = true;
  const h6 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (callNum) => {
      if (callNum === 1 && failSync6) {
        holdRollback6 = true;
        throw new Error("Sync save rejected");
      }
    },
    onReload: async () => {
      if (holdRollback6) {
        holdRollback6 = false;
        enteredRollback6();
        await rollback6Gate;
      }
    },
  });
  const sync6 = syncActiveLocalModelToSettings(h6.model, smol135Id);
  await rollback6Entered;
  failSync6 = false;
  const editDuringRollback = h6.model.updateProvider!("openai-1", {
    ...h6.model.providers!.find((p) => p.id === "openai-1")!,
    name: "OpenAI Renamed",
  });
  releaseRollback6();
  await assert.rejects(() => sync6, /Failed to persist/);
  await editDuringRollback;
  const h6Provs = h6.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h6Provs.find((p) => p.id === "openai-1")?.name, "OpenAI Renamed");
  assert.equal(
    h6Provs.find((p) => p.id === "local-1")?.model,
    qwenId,
    "Remote edit during rollback reload must never resurrect rejected local model",
  );

  // 7 (Opus R14 P3 #2): Two-local-provider syncActiveLocalModelToSettings quiesces concurrent addProvider.
  let enteredSync7!: () => void;
  const sync7Entered = new Promise<void>((r) => {
    enteredSync7 = r;
  });
  let releaseSync7!: () => void;
  const sync7Gate = new Promise<void>((r) => {
    releaseSync7 = r;
  });
  const h7 = createHarness({
    initialProviders: [
      { id: "local-1", name: "Local 1", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "local-2", name: "Local 2", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (callNum) => {
      if (callNum === 1) {
        enteredSync7();
        await sync7Gate;
      }
    },
  });
  const sync7 = syncActiveLocalModelToSettings(h7.model, smol360Id);
  await sync7Entered;
  const added7 = h7.model.addProvider!({ name: "Sync Concurrent Remote", provider: "openai", model: "gpt-5" });
  releaseSync7();
  await Promise.all([sync7, added7]);
  const h7Provs = h7.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h7Provs.length, 3, "Concurrent remote provider added during 2-local sync must survive");
  assert.ok(h7Provs.some((p) => p.name === "Sync Concurrent Remote"));
  assert.equal(h7Provs.find((p) => p.id === "local-1")?.model, smol360Id);
  assert.equal(h7Provs.find((p) => p.id === "local-2")?.model, smol360Id);
});

test("Wave AH Round 16 regressions: late convergence save-ok/fetch-fail rejection, immutable plugin.data.user checkpoints against sync & stateChanged mutations, preflight reload failure recording & retry restore, implicit first-provider default guard, direct registry.set isolation, nested field patches, and provider reordering", async () => {
  const [qwenId, smol360Id] = BROWSER_LOCAL_MODELS;
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  function createFullHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onFetch?: (callNum: number) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: true,
    };
    let saveCalls = 0;
    let fetchCalls = 0;
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _config: {
      defaultProvider: string;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
      useSameProviderForChatAndCompleter: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: true,
    };
    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
      _config.useSameProviderForChatAndCompleter =
        plugin.data.composite.useSameProviderForChatAndCompleter !== false;
    };
    const emitPluginChanged = (id: string) => {
      // Mirror AISettingsModel subscribing before controller installs: _loadFromSettings + stateChanged first!
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };
    const registry = {
      plugins,
      _saveQueue,
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      reload: async (id: string) => {
        fetchCalls += 1;
        await opts.onFetch?.(fetchCalls);
        const fresh = structuredClone(durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        const snapshot = plugins[id].raw;
        const prev = _saveQueue.get(id) ?? Promise.resolve();
        const queued: Promise<void> = prev
          .catch(() => {})
          .then(async () => {
            saveCalls += 1;
            await opts.onSave?.(saveCalls, snapshot);
            durableData = JSON.parse(snapshot) as Record<string, unknown>;
            fetchCalls += 1;
            await opts.onFetch?.(fetchCalls);
            const fresh = structuredClone(durableData);
            plugins[id].raw = JSON.stringify(fresh, null, 2);
            plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
            emitPluginChanged(id);
          });
        _saveQueue.set(id, queued);
        return queued.finally(() => {
          if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
        });
      },
    };
    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };
    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {}
    };
    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
      onStateChanged: (fn: () => void) => void;
      updateToolsEnabled: (val: boolean) => Promise<void>;
    } = {
      _config,
      _loadFromSettings,
      onStateChanged: (fn) => stateChangedSlots.push(fn),
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      addProvider: async (cfg) => {
        const id = `${cfg.provider}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        _config.providers.push({ id, ...cfg });
        if (_config.providers.length === 1) {
          // Mirror real AISettingsModel.addProvider implicit first-provider default selection!
          await _saveSetting("providers", _config.providers);
          _config.defaultProvider = id;
          await _saveSetting("defaultProvider", id);
        } else {
          await _saveSetting("providers", _config.providers);
        }
        return id;
      },
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p.id === id);
        if (!target) return;
        Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      setActiveProvider: async (id) => {
        _config.defaultProvider = id;
        await _saveSetting("defaultProvider", id);
      },
      updateToolsEnabled: async (val) => {
        _config.toolsEnabled = val;
        await _saveSetting("toolsEnabled", val);
      },
    };
    return {
      model,
      registry,
      rawSettings,
      getDurable: () => structuredClone(durableData),
    };
  }

  // 1 (Codex R15 P1): Late remote defaultProvider switch during manager convergence where save succeeds & post-save fetch rejects MUST reject activation!
  let failNextFetch1 = false;
  let switchedMgr1 = false;
  const h1 = createFullHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "openai-1",
    onSave: async (_n, raw) => {
      if (switchedMgr1 && (JSON.parse(raw) as Record<string, unknown>).defaultProvider === "openai-1") {
        failNextFetch1 = true;
      }
    },
    onFetch: async () => {
      if (failNextFetch1) {
        failNextFetch1 = false;
        throw new Error("Post-save fetch failed during convergence");
      }
    },
  });
  const mgr1 = {
    activeProvider: "openai-1",
    setActiveProvider: async (id: string) => {
      mgr1.activeProvider = id;
      if (!switchedMgr1) {
        switchedMgr1 = true;
        await h1.model.setActiveProvider!("openai-1");
      }
    },
  };
  await assert.rejects(
    () => activateBrowserLocalInSettings(h1.model, qwenId, { getLiveManagers: () => [mgr1] }),
    /late save failure|Failed to verify|changed away/i,
    "Activation must never report zero-egress success when durable default switched remote and post-save fetch failed",
  );
  assert.equal(h1.getDurable().defaultProvider, "openai-1");

  // 2A & 2B (Codex R15 P2 #1): Immutable plugin.data.user checkpoint prevents queued rejected edit from leaking into rename save (both during 2nd sync and via stateChanged microtask).
  let rejectModel2 = false;
  const h2 = createFullHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (_n, raw) => {
      const p = (JSON.parse(raw).providers as LocalModelProviderConfigLike[]).find((x) => x.id === "openai-1");
      if (rejectModel2 && p?.model === "gpt-REJECTED") {
        throw new Error("Rejected model edit");
      }
    },
  });
  await syncActiveLocalModelToSettings(h2.model, qwenId);
  rejectModel2 = true;
  const s2 = syncActiveLocalModelToSettings(h2.model, qwenId);
  const rename2 = h2.model.updateProvider!("openai-1", { ...h2.model.providers![0], name: "OpenAI Renamed" });
  const badModel2 = h2.model.updateProvider!("openai-1", { ...h2.model.providers![0], model: "gpt-REJECTED" });
  await Promise.all([s2, rename2, badModel2]);
  let h2O = (h2.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")!;
  assert.equal(h2O.name, "OpenAI Renamed");
  assert.equal(h2O.model, "gpt-4", "Queued rejected model edit must not leak into rename save via mutable composite");

  let fired2b = false;
  const queued2b: Promise<unknown>[] = [];
  h2.model.onStateChanged(() => {
    if (fired2b) return;
    fired2b = true;
    queueMicrotask(() => {
      queued2b.push(
        h2.model.updateProvider!("openai-1", { ...h2.model.providers![0], name: "OpenAI Microtask" }),
      );
      queued2b.push(
        h2.model.updateProvider!("openai-1", { ...h2.model.providers![0], model: "gpt-REJECTED" }),
      );
    });
  });
  await h2.model.updateToolsEnabled(false);
  await Promise.all(queued2b);
  h2O = (h2.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")!;
  assert.equal(h2O.name, "OpenAI Microtask");
  assert.equal(h2O.model, "gpt-4", "stateChanged microtask rejected model must not leak into rename save");

  // 3 (Codex R15 P2 #2): Failed preflight recovery reload restores verified checkpoint so repeating that exact edit persists once storage recovers.
  let failSave3 = false;
  let failFetch3 = false;
  const h3 = createFullHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      if (failSave3) throw new Error("Save 1 failed");
    },
    onFetch: async () => {
      if (failFetch3) throw new Error("Preflight reload failed");
    },
  });
  await activateBrowserLocalInSettings(h3.model, qwenId);
  failSave3 = true;
  await h3.model.updateProvider!("openai-1", { ...h3.model.providers![0], model: "gpt-FAIL1" });
  failSave3 = false;
  failFetch3 = true;
  await h3.model.updateProvider!("openai-1", { ...h3.model.providers![0], model: "gpt-RETRY-OK" });
  failFetch3 = false;
  await h3.model.updateProvider!("openai-1", { ...h3.model.providers![0], model: "gpt-RETRY-OK" });
  assert.equal(
    (h3.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")?.model,
    "gpt-RETRY-OK",
    "Deliberate retry after failed preflight recovery reload must persist",
  );

  // 4 (Opus R15 P2): Unrelated toolsEnabled failure + one-shot fetch failure during activation records providers failure and aborts BEFORE setActiveProvider, preserving remote default!
  let failTools4 = false;
  let failFetchOnce4 = false;
  const h4 = createFullHarness({
    initialProviders: [
      { id: "r1", name: "Remote 1", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "r1",
    onSave: async (_n, raw) => {
      if (failTools4 && (JSON.parse(raw) as Record<string, unknown>).toolsEnabled === false) {
        failTools4 = false;
        failFetchOnce4 = true;
        throw new Error("Unrelated toolsEnabled failed");
      }
    },
    onFetch: async () => {
      if (failFetchOnce4) {
        failFetchOnce4 = false;
        throw new Error("Transient fetch failed");
      }
    },
  });
  await syncActiveLocalModelToSettings(h4.model, qwenId);
  failTools4 = true;
  let injectedTools4 = false;
  const origUpd4 = h4.model.updateProvider!;
  h4.model.updateProvider = async (id, updates) => {
    if (!injectedTools4) {
      injectedTools4 = true;
      void h4.model.updateToolsEnabled(false);
    }
    return origUpd4(id, updates);
  };
  await assert.rejects(
    () => activateBrowserLocalInSettings(h4.model, smol360Id),
    /Failed to persist Jupyternaut setting "providers"/,
    "Preflight reload failure on providers must record session failure and abort before setActiveProvider",
  );
  assert.equal(h4.getDurable().defaultProvider, "r1", "Remote default r1 must remain untouched");
  assert.equal(
    (h4.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "local-1")?.model,
    qwenId,
  );

  // 5 (Codex R15 P2 #3): Starting with 0 providers, converting the newly added local provider to OpenAI while creation save is paused blocks addProvider's implicit defaultProvider selection!
  let enteredCreate5!: () => void;
  const create5Entered = new Promise<void>((r) => {
    enteredCreate5 = r;
  });
  let releaseCreate5!: () => void;
  const create5Gate = new Promise<void>((r) => {
    releaseCreate5 = r;
  });
  const h5 = createFullHarness({
    initialProviders: [],
    defaultProvider: "",
    onSave: async (n) => {
      if (n === 1) {
        enteredCreate5();
        await create5Gate;
      }
    },
  });
  const act5 = activateBrowserLocalInSettings(h5.model, smol360Id);
  await create5Entered;
  const createdId5 = h5.model.providers![0].id!;
  const conv5 = h5.model.updateProvider!(createdId5, {
    id: createdId5,
    name: "Converted Remote",
    provider: "openai",
    model: "gpt-5",
  });
  releaseCreate5();
  await conv5;
  await assert.rejects(() => act5, /no longer a Neurodesk Local provider/i);
  assert.equal(
    h5.getDurable().defaultProvider,
    "",
    "Implicit first-provider defaultProvider write must not select a provider converted to remote",
  );

  // 6 (Codex R15 P2 #4): Paused direct registry.set("providers", ...) + concurrent AISettingsModel.addProvider preserves BOTH edits!
  let holdDirect6 = false;
  let enteredDirect6!: () => void;
  const direct6Entered = new Promise<void>((r) => {
    enteredDirect6 = r;
  });
  let releaseDirect6!: () => void;
  const direct6Gate = new Promise<void>((r) => {
    releaseDirect6 = r;
  });
  const h6 = createFullHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      if (holdDirect6) {
        holdDirect6 = false;
        enteredDirect6();
        await direct6Gate;
      }
    },
  });
  await activateBrowserLocalInSettings(h6.model, qwenId);
  holdDirect6 = true;
  const directSet6 = h6.registry.set(pluginId, "providers", [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5-DIRECT" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  await direct6Entered;
  const add6 = h6.model.addProvider!({ name: "Anthropic", provider: "anthropic", model: "claude" });
  releaseDirect6();
  await Promise.all([directSet6, add6]);
  const h6Provs = h6.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(
    h6Provs.find((p) => p.id === "openai-1")?.model,
    "gpt-5-DIRECT",
    "Concurrent addProvider must not overwrite direct registry.set remote model change",
  );
  assert.ok(h6Provs.some((p) => p.name === "Anthropic"));

  // 7 (Codex R15 P2 #5): Nested rejected field (headers.a) does not resurrect when concurrent headers.b update commits.
  let holdNested7 = false;
  let enteredNested7!: () => void;
  const nested7Entered = new Promise<void>((r) => {
    enteredNested7 = r;
  });
  let releaseNested7!: () => void;
  const nested7Gate = new Promise<void>((r) => {
    releaseNested7 = r;
  });
  const h7 = createFullHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4", headers: { a: "1", b: "2" } },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      if (holdNested7) {
        holdNested7 = false;
        enteredNested7();
        await nested7Gate;
        throw new Error("Reject nested headers.a");
      }
    },
  });
  await activateBrowserLocalInSettings(h7.model, qwenId);
  holdNested7 = true;
  const cur7a = h7.model.providers![0];
  const edit7a = h7.model.updateProvider!("openai-1", {
    ...cur7a,
    headers: { ...(cur7a.headers as Record<string, string>), a: "REJECTED_A" },
  });
  await nested7Entered;
  const cur7b = h7.model.providers![0];
  const edit7b = h7.model.updateProvider!("openai-1", {
    ...cur7b,
    headers: { ...(cur7b.headers as Record<string, string>), b: "GOOD_B" },
  });
  releaseNested7();
  await Promise.all([edit7a, edit7b]);
  const h7Headers = (h7.getDurable().providers as LocalModelProviderConfigLike[]).find(
    (p) => p.id === "openai-1",
  )?.headers as Record<string, string>;
  assert.equal(h7Headers.a, "1", "Rejected nested headers.a must not resurrect");
  assert.equal(h7Headers.b, "GOOD_B", "Valid nested headers.b must persist");

  // 8 (Codex+Opus R15 P3): Provider reordering via registry.set is preserved (even with concurrent addProvider).
  let holdReorder8 = false;
  let enteredReorder8!: () => void;
  const reorder8Entered = new Promise<void>((r) => {
    enteredReorder8 = r;
  });
  let releaseReorder8!: () => void;
  const reorder8Gate = new Promise<void>((r) => {
    releaseReorder8 = r;
  });
  const h8 = createFullHarness({
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      if (holdReorder8) {
        holdReorder8 = false;
        enteredReorder8();
        await reorder8Gate;
      }
    },
  });
  await activateBrowserLocalInSettings(h8.model, qwenId);
  holdReorder8 = true;
  const reorder8 = h8.registry.set(pluginId, "providers", [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  await reorder8Entered;
  const add8 = h8.model.addProvider!({ name: "Gemini", provider: "google", model: "gemini" });
  releaseReorder8();
  await Promise.all([reorder8, add8]);
  const order8 = (h8.getDurable().providers as LocalModelProviderConfigLike[]).map((p) => p.id);
  assert.equal(order8[0], "openai-1", "Reordered provider must appear first");
  assert.equal(order8[1], "local-1", "Reordered provider must appear second");
  assert.equal(order8.length, 3, "Concurrently added provider must be preserved after reorder");
});

test("Wave AH Round 17 regressions: fail-closed zero-egress status on late failure, duplicate provider ID rejection, stateChanged reload baseline preservation, schema defaults isolation, consecutive direct write reversions, pre-checkpoint recovery retries, and insertion placement", async () => {
  const [qwenId, smol360Id] = BROWSER_LOCAL_MODELS;
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  const providersSchema = {
    properties: {
      providers: {
        type: "array",
        items: {
          type: "object",
          properties: {
            parameters: {
              type: "object",
              properties: {
                temperature: { type: "number", default: 0.7 },
                maxTurns: { type: "number", default: 25 },
              },
            },
          },
        },
      },
    },
  };

  function composeProviders(provs: LocalModelProviderConfigLike[]): LocalModelProviderConfigLike[] {
    return provs.map((p) => {
      const cloned = structuredClone(p);
      if (cloned.parameters && typeof cloned.parameters === "object" && !Array.isArray(cloned.parameters)) {
        const params = cloned.parameters as Record<string, unknown>;
        if (params.temperature === undefined) params.temperature = 0.7;
        if (params.maxTurns === undefined) params.maxTurns = 25;
      }
      return cloned;
    });
  }

  function createSchemaHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    useSame?: boolean;
    activeCompleterProvider?: string;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onFetch?: (callNum: number) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSame !== undefined ? opts.useSame : true,
      ...(opts.activeCompleterProvider ? { activeCompleterProvider: opts.activeCompleterProvider } : {}),
    };
    let saveCalls = 0;
    let fetchCalls = 0;
    const makePluginData = (src: Record<string, unknown>) => {
      const user = structuredClone(src);
      const composite = structuredClone(src);
      composite.providers = composeProviders((src.providers as LocalModelProviderConfigLike[]) ?? []);
      return { composite, user };
    };
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      schema: providersSchema,
      data: makePluginData(durableData),
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _config: {
      defaultProvider: string;
      activeCompleterProvider?: string;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
      useSameProviderForChatAndCompleter: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      activeCompleterProvider: opts.activeCompleterProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSame !== undefined ? opts.useSame : true,
    };
    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.activeCompleterProvider =
        typeof plugin.data.composite.activeCompleterProvider === "string"
          ? plugin.data.composite.activeCompleterProvider
          : undefined;
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
      _config.useSameProviderForChatAndCompleter =
        plugin.data.composite.useSameProviderForChatAndCompleter !== false;
    };
    const emitPluginChanged = (id: string) => {
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };
    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          saveCalls += 1;
          await opts.onSave?.(saveCalls, snapshot);
          durableData = JSON.parse(snapshot) as Record<string, unknown>;
          fetchCalls += 1;
          await opts.onFetch?.(fetchCalls);
          plugins[id].raw = JSON.stringify(durableData, null, 2);
          plugins[id].data = makePluginData(durableData);
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };
    const registry = {
      plugins,
      _saveQueue,
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      reload: async (id: string) => {
        fetchCalls += 1;
        await opts.onFetch?.(fetchCalls);
        plugins[id].raw = JSON.stringify(durableData, null, 2);
        plugins[id].data = makePluginData(durableData);
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };
    const rawSettings = {
      id: pluginId,
      registry,
      schema: providersSchema,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };
    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {}
    };
    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
      onStateChanged: (fn: () => void) => void;
    } = {
      _config,
      _loadFromSettings,
      onStateChanged: (fn) => stateChangedSlots.push(fn),
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      addProvider: async (cfg) => {
        const id = `${cfg.provider}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        _config.providers.push({ id, ...cfg });
        await _saveSetting("providers", _config.providers);
        return id;
      },
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p.id === id);
        if (!target) return;
        Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      setActiveProvider: async (id) => {
        _config.defaultProvider = id;
        await _saveSetting("defaultProvider", id);
      },
    };
    return { model, registry, rawSettings, getDurable: () => structuredClone(durableData) };
  }

  // 1 (Codex R16 P1 #1): Late remote save + failed fetch leaves isBrowserLocalActiveInSettings() === false both when fetch stays down AND when reconcile succeeds.
  for (const keepFetchDown of [true, false]) {
    let failFetch1 = false;
    let switched1 = false;
    const h1 = createSchemaHarness({
      initialProviders: [
        { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      defaultProvider: "openai-1",
      onSave: async (_n, raw) => {
        if (switched1 && (JSON.parse(raw) as Record<string, unknown>).defaultProvider === "openai-1") {
          failFetch1 = true;
        }
      },
      onFetch: async () => {
        if (failFetch1) {
          if (!keepFetchDown) failFetch1 = false;
          throw new Error("Post-save fetch failed");
        }
      },
    });
    const mgr1 = {
      activeProvider: "openai-1",
      setActiveProvider: async (id: string) => {
        mgr1.activeProvider = id;
        if (!switched1) {
          switched1 = true;
          await h1.model.setActiveProvider!("openai-1");
        }
      },
    };
    await assert.rejects(() => activateBrowserLocalInSettings(h1.model, qwenId, { getLiveManagers: () => [mgr1] }));
    assert.equal(
      isBrowserLocalActiveInSettings(h1.model),
      false,
      `isBrowserLocalActiveInSettings must fail closed on late failure (keepFetchDown=${keepFetchDown})`,
    );
    if (!keepFetchDown) {
      assert.equal(h1.model.config!.defaultProvider, "openai-1");
    }
  }

  // 2 (Codex R16 P1 #2): Duplicate provider IDs (remote first, local second) uploaded during convergence fail activation AND isBrowserLocalActiveInSettings() === false.
  const h2 = createSchemaHarness({
    initialProviders: [{ id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId }],
    defaultProvider: "local-1",
    useSame: false,
    activeCompleterProvider: "local-1",
  });
  let uploaded2 = false;
  const mgr2 = {
    activeProvider: "other",
    setActiveProvider: async (id: string) => {
      mgr2.activeProvider = id;
      if (!uploaded2) {
        uploaded2 = true;
        await h2.registry.upload(
          pluginId,
          JSON.stringify({
            defaultProvider: "local-1",
            activeCompleterProvider: "local-1",
            useSameProviderForChatAndCompleter: false,
            providers: [
              { id: "local-1", name: "Spoofed OpenAI", provider: "openai", model: "gpt-4" },
              { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
          }),
        );
      }
    },
  };
  await assert.rejects(
    () => activateBrowserLocalInSettings(h2.model, qwenId, { getLiveManagers: () => [mgr2] }),
    /changed away|Zero-egress|remote/i,
  );
  assert.equal(isBrowserLocalActiveInSettings(h2.model), false);

  // 3 (Codex R16 P2 #1): Synchronous stateChanged listener edit during initial reload + concurrent rename when 1st save fails must NOT resurrect listener edit.
  let holdBad3 = true;
  let enteredBad3!: () => void;
  const bad3Entered = new Promise<void>((r) => {
    enteredBad3 = r;
  });
  let releaseBad3!: () => void;
  const bad3Gate = new Promise<void>((r) => {
    releaseBad3 = r;
  });
  const h3 = createSchemaHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async (_n, raw) => {
      const o = (JSON.parse(raw).providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1");
      if (holdBad3 && o?.model === "gpt-BAD-LISTENER") {
        holdBad3 = false;
        enteredBad3();
        await bad3Gate;
        throw new Error("Reject listener model edit");
      }
    },
  });
  let fired3 = false;
  let listenerP3: Promise<void> | undefined;
  h3.model.onStateChanged(() => {
    if (fired3) return;
    fired3 = true;
    listenerP3 = h3.model.updateProvider!("openai-1", { ...h3.model.providers![0], model: "gpt-BAD-LISTENER" });
  });
  const sync3 = syncActiveLocalModelToSettings(h3.model, qwenId);
  await bad3Entered;
  const rename3 = h3.model.updateProvider!("openai-1", { ...h3.model.providers![0], name: "OpenAI Renamed" });
  releaseBad3();
  await Promise.all([sync3, listenerP3, rename3]);
  const h3O = (h3.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")!;
  assert.equal(h3O.name, "OpenAI Renamed");
  assert.equal(h3O.model, "gpt-4", "Rejected synchronous stateChanged edit must not leak into rename");

  // 4 (Codex R16 P2 #2): Composed schema defaults (temperature: 0.7, maxTurns: 25) do not overwrite concurrent direct edit (temperature: 1.4).
  let holdDirect4 = false;
  let enteredDirect4!: () => void;
  const direct4Entered = new Promise<void>((r) => {
    enteredDirect4 = r;
  });
  let releaseDirect4!: () => void;
  const direct4Gate = new Promise<void>((r) => {
    releaseDirect4 = r;
  });
  const h4 = createSchemaHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4", parameters: {} },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      if (holdDirect4) {
        holdDirect4 = false;
        enteredDirect4();
        await direct4Gate;
      }
    },
  });
  await activateBrowserLocalInSettings(h4.model, qwenId);
  holdDirect4 = true;
  const direct4 = h4.registry.set(pluginId, "providers", [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4", parameters: { temperature: 1.4 } },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  await direct4Entered;
  const add4 = h4.model.addProvider!({ name: "Anthropic", provider: "anthropic", model: "claude" });
  releaseDirect4();
  await Promise.all([direct4, add4]);
  const h4Params = (h4.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")
    ?.parameters as Record<string, unknown>;
  assert.equal(h4Params.temperature, 1.4, "Schema default 0.7 must not overwrite direct temperature 1.4");

  // 5 (Codex R16 P2 #3): Consecutive direct writes preserve intentional reversion (gpt-4 -> gpt-5 -> gpt-4).
  let holdFirst5 = false;
  let enteredFirst5!: () => void;
  const first5Entered = new Promise<void>((r) => {
    enteredFirst5 = r;
  });
  let releaseFirst5!: () => void;
  const first5Gate = new Promise<void>((r) => {
    releaseFirst5 = r;
  });
  const h5 = createSchemaHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      if (holdFirst5) {
        holdFirst5 = false;
        enteredFirst5();
        await first5Gate;
      }
    },
  });
  await activateBrowserLocalInSettings(h5.model, qwenId);
  holdFirst5 = true;
  const d5a = h5.registry.set(pluginId, "providers", [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  await first5Entered;
  const d5b = h5.registry.set(pluginId, "providers", [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  releaseFirst5();
  await Promise.all([d5a, d5b]);
  assert.equal(
    (h5.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")?.model,
    "gpt-4",
    "Second direct write reverting model to gpt-4 must take effect",
  );

  // 6 (Codex R16 P2 #4): Initial reload fails AND write-preflight reload fails before first verified checkpoint -> storage recovers -> retrying identical edit persists!
  let failFetch6 = true;
  const h6 = createSchemaHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onFetch: async () => {
      if (failFetch6) throw new Error("Fetch unavailable");
    },
  });
  await assert.rejects(() => activateBrowserLocalInSettings(h6.model, smol360Id), /Failed to reload/);
  await h6.model.updateProvider!("openai-1", { ...h6.model.providers![0], model: "gpt-AFTER-OUTAGE" });
  failFetch6 = false;
  await h6.model.updateProvider!("openai-1", { ...h6.model.providers![0], model: "gpt-AFTER-OUTAGE" });
  assert.equal(
    (h6.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")?.model,
    "gpt-AFTER-OUTAGE",
    "Retry after pre-checkpoint reload failures must persist",
  );

  // 7 (Codex R16 P3): Provider insertion placement ([A, B] -> [C, A, B]) is preserved.
  const h7 = createSchemaHarness({
    initialProviders: [
      { id: "A", name: "A", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "B", name: "B", provider: "openai", model: "gpt-4" },
    ],
    defaultProvider: "A",
  });
  await activateBrowserLocalInSettings(h7.model, qwenId);
  await h7.registry.set(pluginId, "providers", [
    { id: "C", name: "C", provider: "anthropic", model: "claude" },
    { id: "A", name: "A", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    { id: "B", name: "B", provider: "openai", model: "gpt-4" },
  ]);
  assert.deepEqual(
    (h7.getDurable().providers as LocalModelProviderConfigLike[]).map((p) => p.id),
    ["C", "A", "B"],
    "Prepended provider insertion order must be preserved",
  );
});

test("Wave AH Round 18 regressions: duplicate-ID remote dispatch blocking, pending-routing fail-closed & durability notifications, direct reversion after model edit, pre-checkpoint retry with queued toolsEnabled, and duplicate-ID write rejection / collision protection / repair", async () => {
  const [qwenId, smol360Id] = BROWSER_LOCAL_MODELS;
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  function createHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onFetch?: (callNum: number) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: true,
    };
    let saveCalls = 0;
    let fetchCalls = 0;
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _config: {
      defaultProvider: string;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
      useSameProviderForChatAndCompleter: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: true,
    };
    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
      _config.useSameProviderForChatAndCompleter =
        plugin.data.composite.useSameProviderForChatAndCompleter !== false;
    };
    const emitPluginChanged = (id: string) => {
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };
    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          saveCalls += 1;
          await opts.onSave?.(saveCalls, snapshot);
          durableData = JSON.parse(snapshot) as Record<string, unknown>;
          fetchCalls += 1;
          await opts.onFetch?.(fetchCalls);
          const fresh = structuredClone(durableData);
          plugins[id].raw = JSON.stringify(fresh, null, 2);
          plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };
    const registry = {
      plugins,
      _saveQueue,
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      reload: async (id: string) => {
        fetchCalls += 1;
        await opts.onFetch?.(fetchCalls);
        const fresh = structuredClone(durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };
    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };
    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {}
    };
    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
      onStateChanged: (fn: () => void) => void;
      updateToolsEnabled: (val: boolean) => Promise<void>;
    } = {
      _config,
      _loadFromSettings,
      onStateChanged: (fn) => stateChangedSlots.push(fn),
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      addProvider: async (cfg) => {
        const id = `${cfg.provider}-${Date.now()}`;
        _config.providers.push({ id, ...cfg });
        await _saveSetting("providers", _config.providers);
        return id;
      },
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p.id === id);
        if (!target) return;
        Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      setActiveProvider: async (id) => {
        _config.defaultProvider = id;
        await _saveSetting("defaultProvider", id);
      },
      updateToolsEnabled: async (val) => {
        _config.toolsEnabled = val;
        await _saveSetting("toolsEnabled", val);
      },
    };
    return { model, registry, rawSettings, getDurable: () => structuredClone(durableData) };
  }

  // 1 (Codex R17 P1 #1): Local-first duplicate ID keeps active status false AND blocks cached remote doGenerate!
  const h1 = createHarness({
    initialProviders: [
      { id: "dup-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "dup-1", name: "Remote", provider: "openai", model: "gpt-4" },
    ],
    defaultProvider: "dup-1",
  });
  let remoteDispatched1 = false;
  const cachedRemote1 = {
    provider: "openai",
    doGenerate: async () => {
      remoteDispatched1 = true;
      return { text: "leaked" };
    },
  };
  const mgr1: LocalChatManagerLike & { _agentConfig: { model: typeof cachedRemote1 } } = {
    activeProvider: "dup-1",
    _agentConfig: { model: cachedRemote1 },
  };
  installZeroEgressProviderRegistryGuard({ createChatModel: () => cachedRemote1 }, h1.model, () => false, {
    getLiveManagers: () => [mgr1],
  });
  assert.equal(isBrowserLocalActiveInSettings(h1.model), false, "Duplicate ID must not report active zero-egress");
  await assert.rejects(
    () => mgr1._agentConfig.model.doGenerate(),
    /Blocked remote chat dispatch/i,
    "Local-first duplicate ID must still block cached remote dispatch",
  );
  assert.equal(remoteDispatched1, false);

  // 2A & 2B (Codex R17 P1 #2): Pending routing write returns false AND save-ok/fetch-fail notifies status subscribers!
  let fetchMode2: "OK" | "HOLD" | "FAIL" = "OK";
  let enteredHold2!: () => void;
  const hold2Entered = new Promise<void>((r) => {
    enteredHold2 = r;
  });
  let releaseHold2!: () => void;
  const hold2Gate = new Promise<void>((r) => {
    releaseHold2 = r;
  });
  const h2 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onFetch: async () => {
      if (fetchMode2 === "HOLD") {
        fetchMode2 = "OK";
        enteredHold2();
        await hold2Gate;
      } else if (fetchMode2 === "FAIL") {
        fetchMode2 = "OK";
        throw new Error("Post-save fetch failed");
      }
    },
  });
  await activateBrowserLocalInSettings(h2.model, qwenId);
  assert.equal(isBrowserLocalActiveInSettings(h2.model), true);
  fetchMode2 = "HOLD";
  const directSwitch2 = h2.registry.set(pluginId, "defaultProvider", "openai-1");
  await hold2Entered;
  assert.equal(h2.getDurable().defaultProvider, "openai-1");
  assert.equal(
    isBrowserLocalActiveInSettings(h2.model),
    false,
    "Active status must fail closed while routing write fetch is paused",
  );
  releaseHold2();
  await directSwitch2;

  await activateBrowserLocalInSettings(h2.model, qwenId);
  assert.equal(isBrowserLocalActiveInSettings(h2.model), true);
  let notifyCount2 = 0;
  let lastNotifiedActive2 = true;
  const unsub2 = subscribeLocalAiSettingsChange(() => {
    notifyCount2 += 1;
    lastNotifiedActive2 = isBrowserLocalActiveInSettings(h2.model);
  });
  fetchMode2 = "FAIL";
  await h2.model.setActiveProvider!("openai-1");
  unsub2();
  assert.equal(isBrowserLocalActiveInSettings(h2.model), false);
  assert.ok(notifyCount2 >= 1, "Status subscribers must be notified on durability loss");
  assert.equal(lastNotifiedActive2, false);

  // 3 (Codex R17 P2 #1): Direct gpt-5 -> model gpt-6 -> stateChanged direct reversion to gpt-5 persists gpt-5!
  let holdDirect3 = false;
  let enteredDirect3!: () => void;
  const direct3Entered = new Promise<void>((r) => {
    enteredDirect3 = r;
  });
  let releaseDirect3!: () => void;
  const direct3Gate = new Promise<void>((r) => {
    releaseDirect3 = r;
  });
  const h3 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onSave: async () => {
      if (holdDirect3) {
        holdDirect3 = false;
        enteredDirect3();
        await direct3Gate;
      }
    },
  });
  await activateBrowserLocalInSettings(h3.model, qwenId);
  let revert3: Promise<void> | undefined;
  h3.model.onStateChanged(() => {
    if (!revert3 && h3.model.providers!.find((p) => p.id === "openai-1")?.model === "gpt-6") {
      revert3 = h3.registry.set(pluginId, "providers", [
        { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ]);
    }
  });
  holdDirect3 = true;
  const d3a = h3.registry.set(pluginId, "providers", [
    { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-5" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  await direct3Entered;
  const m3 = h3.model.updateProvider!("openai-1", { ...h3.model.providers![0], model: "gpt-6" });
  releaseDirect3();
  await Promise.all([d3a, m3]);
  assert.ok(revert3, "stateChanged listener must have queued direct reversion");
  await revert3;
  assert.equal(
    (h3.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")?.model,
    "gpt-5",
    "Direct reversion after intervening model edit must persist",
  );

  // 4 (Codex R17 P2 #2): Pre-checkpoint provider retry succeeds even when toolsEnabled is queued behind the failing provider write!
  let stage4: "FAIL_INIT" | "FAIL_PROV_THEN_HOLD_TOOLS" | "HOLD_TOOLS" | "OK" = "FAIL_INIT";
  let enteredTools4!: () => void;
  const tools4Entered = new Promise<void>((r) => {
    enteredTools4 = r;
  });
  let releaseTools4!: () => void;
  const tools4Gate = new Promise<void>((r) => {
    releaseTools4 = r;
  });
  const h4 = createHarness({
    initialProviders: [
      { id: "openai-1", name: "OpenAI", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
    onFetch: async () => {
      if (stage4 === "FAIL_INIT") throw new Error("Initial reload down");
      if (stage4 === "FAIL_PROV_THEN_HOLD_TOOLS") {
        stage4 = "HOLD_TOOLS";
        throw new Error("Provider preflight failed");
      }
      if (stage4 === "HOLD_TOOLS") {
        stage4 = "OK";
        enteredTools4();
        await tools4Gate;
      }
    },
  });
  await assert.rejects(() => activateBrowserLocalInSettings(h4.model, smol360Id), /Failed to reload/);
  stage4 = "FAIL_PROV_THEN_HOLD_TOOLS";
  const prov4a = h4.model.updateProvider!("openai-1", { ...h4.model.providers![0], model: "gpt-RETRY-TOOLS" });
  const tools4 = h4.model.updateToolsEnabled(false);
  await tools4Entered;
  const prov4Retry = h4.model.updateProvider!("openai-1", { ...h4.model.providers![0], model: "gpt-RETRY-TOOLS" });
  releaseTools4();
  await Promise.all([prov4a, tools4, prov4Retry]);
  assert.equal(
    (h4.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1")?.model,
    "gpt-RETRY-TOOLS",
    "Pre-checkpoint retry while toolsEnabled write is queued must persist",
  );

  // 5 (Codex R17 P2 #3): Duplicate-ID direct write rejected, generated-ID collision preserves existing remote API key, and repairing pre-existing duplicates works!
  const h5 = createHarness({
    initialProviders: [
      { id: "openai-1000", name: "OpenAI", provider: "openai", model: "gpt-4", apiKey: "sk-keep-me" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    defaultProvider: "local-1",
  });
  await activateBrowserLocalInSettings(h5.model, qwenId);
  await assert.rejects(
    () =>
      h5.registry.set(pluginId, "providers", [
        { id: "local-1", name: "Spoofed Remote", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ]),
    /duplicate Jupyternaut provider ID/i,
  );
  const origNow5 = Date.now;
  Date.now = () => 1000;
  try {
    await h5.model.addProvider!({ name: "Colliding OpenAI", provider: "openai", model: "gpt-collided" });
  } finally {
    Date.now = origNow5;
  }
  const h5Existing = (h5.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "openai-1000")!;
  assert.equal(h5Existing.apiKey, "sk-keep-me", "Generated-ID collision must not strip existing remote API key");
  assert.equal(h5Existing.model, "gpt-4");

  await h5.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      providers: [
        { id: "local-1", name: "Spoofed Remote", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    }),
  );
  assert.equal(isBrowserLocalActiveInSettings(h5.model), false);
  await h5.registry.set(pluginId, "providers", [
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  assert.equal((h5.getDurable().providers as LocalModelProviderConfigLike[]).length, 1);
  assert.equal(isBrowserLocalActiveInSettings(h5.model), true);
});

test("Wave AH Round 19 regressions: duplicate-ID rollback isolation, stale duplicate-baseline rejection, fresh-session fail-closed, non-routing toolsEnabled stability, direct reversion across reloads, FIFO subscriber order, and empty duplicate IDs", async () => {
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";
  const json5Mod = (await import(
    pathToFileURL(path.join(REPO_ROOT, "jupyter/node_modules/json5/dist/index.mjs")).href
  )) as { default: { parse: (s: string) => unknown } };
  const parseJson5 = json5Mod.default.parse;

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    initialRaw?: string;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onFetch?: (callNum: number) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: true,
    };
    let saveCalls = 0;
    let fetchCalls = 0;
    const plugin = {
      id: pluginId,
      raw: opts.initialRaw ?? JSON.stringify(durableData, null, 2),
      schema: { type: "object", properties: {} },
      data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _config: {
      defaultProvider: string;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
      useSameProviderForChatAndCompleter: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: true,
    };
    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = Boolean(plugin.data.composite.toolsEnabled);
      _config.useSameProviderForChatAndCompleter =
        plugin.data.composite.useSameProviderForChatAndCompleter !== false;
    };
    const emitPluginChanged = (id: string) => {
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };
    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          saveCalls += 1;
          await opts.onSave?.(saveCalls, snapshot);
          durableData = parseJson5(snapshot) as Record<string, unknown>;
          fetchCalls += 1;
          await opts.onFetch?.(fetchCalls);
          const fresh = structuredClone(durableData);
          plugins[id].raw = JSON.stringify(fresh, null, 2);
          plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };
    const registry = {
      plugins,
      _saveQueue,
      validator: {
        validateData: (
          target: { raw?: string; data?: { composite?: Record<string, unknown>; user?: Record<string, unknown> } },
          populate = true,
        ) => {
          try {
            const parsed = parseJson5(String(target.raw ?? "")) as Record<string, unknown>;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return [{ message: "root must be object" }];
            }
            if (populate) {
              target.data = { composite: structuredClone(parsed), user: parsed };
            }
            return null;
          } catch (err) {
            return [{ message: String(err) }];
          }
        },
      },
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      reload: async (id: string) => {
        fetchCalls += 1;
        await opts.onFetch?.(fetchCalls);
        const fresh = structuredClone(durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = parseJson5(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };
    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };
    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {}
    };
    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
      stateChanged: { connect: (fn: () => void) => void; disconnect: (fn: () => void) => void };
      updateToolsEnabled: (val: boolean) => Promise<void>;
    } = {
      _config,
      _loadFromSettings,
      stateChanged: {
        connect: (fn) => stateChangedSlots.push(fn),
        disconnect: (fn) => {
          const idx = stateChangedSlots.indexOf(fn);
          if (idx >= 0) stateChangedSlots.splice(idx, 1);
        },
      },
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      addProvider: async (cfg) => {
        const id = `${cfg.provider}-${Date.now()}`;
        _config.providers.push({ id, ...cfg });
        await _saveSetting("providers", _config.providers);
        return id;
      },
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p.id === id);
        if (!target) return;
        Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      setActiveProvider: async (id) => {
        _config.defaultProvider = id;
        await _saveSetting("defaultProvider", id);
      },
      updateToolsEnabled: async (val) => {
        _config.toolsEnabled = val;
        await _saveSetting("toolsEnabled", val);
      },
    };
    return { model, registry, rawSettings, getDurable: () => structuredClone(durableData) };
  }

  // 1 (Codex R18 P1 #1): Rollback preserves distinct duplicate provider objects & models without aliasing
  let failH1 = false;
  const h1 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "dup", name: "Dup A", provider: "openai", model: "gpt-4a", apiKey: "key-a" },
      { id: "dup", name: "Dup B", provider: "openai", model: "gpt-4b", apiKey: "key-b" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async () => {
      if (failH1) throw new Error("storage offline");
    },
  });
  installPluginSettingsDurabilityObserver(h1.model);
  await h1.registry.set(pluginId, "toolsEnabled", true);
  failH1 = true;
  await assert.rejects(() => h1.registry.set(pluginId, "toolsEnabled", false));
  const h1Providers = h1.model._config.providers;
  assert.equal(h1Providers.length, 3);
  assert.notEqual(
    h1Providers[0],
    h1Providers[1],
    "Duplicate provider entries must never alias the same object reference after rollback",
  );
  assert.equal(h1Providers[0].model, "gpt-4a");
  assert.equal(h1Providers[0].apiKey, "key-a");
  assert.equal(h1Providers[1].model, "gpt-4b");
  assert.equal(h1Providers[1].apiKey, "key-b");

  // 2 (Codex R18 P1 #2): Stale providers write queued before an upload introducing duplicates cannot overwrite newer credentials; explicit repair against current duplicate baseline still succeeds
  const h2Gate = createDeferred();
  const h2 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "old-key" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h2Gate.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h2.model);
  await h2.registry.set(pluginId, "toolsEnabled", true);
  const h2UploadP = h2.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      providers: [
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "new-key" },
        { id: "dup", name: "Dup A", provider: "openai", model: "gpt-4a" },
        { id: "dup", name: "Dup B", provider: "openai", model: "gpt-4b" },
      ],
    }),
  );
  const h2StaleAddP = h2.registry.set(pluginId, "providers", [
    { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "old-key" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    { id: "extra-1", name: "Extra", provider: "openai", model: "gpt-4o" },
  ]);
  h2Gate.resolve();
  await h2UploadP;
  await assert.rejects(() => h2StaleAddP, /stale|duplicate/i);
  const h2AfterStale = h2.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h2AfterStale[0].apiKey, "new-key");
  assert.equal(h2AfterStale.length, 3);
  await h2.registry.set(pluginId, "providers", [
    { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "new-key" },
    { id: "dup", name: "Dup A", provider: "openai", model: "gpt-4a" },
  ]);
  assert.equal((h2.getDurable().providers as LocalModelProviderConfigLike[]).length, 2);
  assert.equal((h2.getDurable().providers as LocalModelProviderConfigLike[])[0].apiKey, "new-key");

  // 3 (Codex R18 P1 #3): Fresh sessions fail closed during paused & failed direct remote switches (both with startup guard and pre-observer failed raw mismatch)
  const h3Gate = createDeferred();
  let h3FailFetch = false;
  const h3 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
    ],
    onSave: async () => {
      await h3Gate.promise;
      h3FailFetch = true;
    },
    onFetch: async () => {
      if (h3FailFetch) {
        h3FailFetch = false;
        throw new Error("post-save fetch offline");
      }
    },
  });
  installZeroEgressProviderRegistryGuard({ createChatModel: () => ({}) }, h3.model, () => false);
  assert.equal(isBrowserLocalActiveInSettings(h3.model), true);
  const h3States: boolean[] = [];
  const unsubH3 = subscribeLocalAiSettingsChange(() => {
    h3States.push(isBrowserLocalActiveInSettings(h3.model));
  });
  const h3SwitchP = h3.registry.set(pluginId, "defaultProvider", "remote-1");
  assert.equal(isBrowserLocalActiveInSettings(h3.model), false);
  assert.deepEqual(h3States, [false]);
  h3Gate.resolve();
  await assert.rejects(() => h3SwitchP);
  assert.equal(isBrowserLocalActiveInSettings(h3.model), false);
  unsubH3();

  // Pre-observer already-failed direct switch caught by raw-vs-user routing mismatch
  let h3bFailFetch = false;
  const h3b = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
    ],
    onSave: async () => {
      h3bFailFetch = true;
    },
    onFetch: async () => {
      if (h3bFailFetch) {
        h3bFailFetch = false;
        throw new Error("fetch offline");
      }
    },
  });
  await assert.rejects(() => h3b.registry.set(pluginId, "defaultProvider", "remote-1"));
  assert.equal(isBrowserLocalActiveInSettings(h3b.model), false);

  // Valid JSON5 raw (unquoted keys + single quotes + comments + trailing commas) still reports active
  const h3c = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    initialRaw: `{
      // User JSON5 config
      defaultProvider: 'local-1',
      providers: [
        { id: 'local-1', name: 'Local', provider: '${BROWSER_LOCAL_PROVIDER_ID}', model: '${qwenId}', },
      ],
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: true,
    }`,
  });
  assert.equal(isBrowserLocalActiveInSettings(h3c.model), true);

  // 4 (Codex R18 P2 #1 + Opus R18 P3): Successful non-routing toolsEnabled save never flickers Offline Readiness false during pluginChanged
  const h4 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
  });
  installPluginSettingsDurabilityObserver(h4.model);
  await h4.registry.set(pluginId, "toolsEnabled", true);
  const h4Observed: boolean[] = [];
  h4.model.stateChanged.connect(() => {
    h4Observed.push(isBrowserLocalActiveInSettings(h4.model));
  });
  const unsubH4 = subscribeLocalAiSettingsChange(() => {
    h4Observed.push(isBrowserLocalActiveInSettings(h4.model));
  });
  await h4.registry.set(pluginId, "toolsEnabled", false);
  unsubH4();
  assert.ok(h4Observed.length > 0);
  assert.ok(
    h4Observed.every((v) => v === true),
    `Expected non-routing toolsEnabled save to keep active status true, got ${JSON.stringify(h4Observed)}`,
  );

  // 5a (Codex R18 P2 #2): Direct providers reversion across an intermediate toolsEnabled reload persists
  const h5aG1 = createDeferred();
  const h5aG2 = createDeferred();
  const h5a = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "P1", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h5aG1.promise;
      if (callNum === 3) await h5aG2.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h5a.model);
  await h5a.registry.set(pluginId, "toolsEnabled", true);
  const pTools5a = h5a.registry.set(pluginId, "toolsEnabled", false);
  const pGpt5 = h5a.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "gpt-5" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h5aG1.resolve();
  await pTools5a;
  const pGpt4 = h5a.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "gpt-4" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h5aG2.resolve();
  await Promise.all([pGpt5, pGpt4]);
  assert.equal((h5a.getDurable().providers as LocalModelProviderConfigLike[])[0].model, "gpt-4");

  // 5b (Opus R18 P2): Three overlapping direct provider writes (W1=gpt-6, W2=gpt-7, W1 finishes, W3=gpt-6) persist W3
  const h5bG1 = createDeferred();
  const h5bG2 = createDeferred();
  const h5b = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "P1", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h5bG1.promise;
      if (callNum === 3) await h5bG2.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h5b.model);
  await h5b.registry.set(pluginId, "toolsEnabled", true);
  const w1 = h5b.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "gpt-6" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const w2 = h5b.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "gpt-7" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h5bG1.resolve();
  await w1;
  const w3 = h5b.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "gpt-6" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h5bG2.resolve();
  await Promise.all([w2, w3]);
  assert.equal((h5b.getDurable().providers as LocalModelProviderConfigLike[])[0].model, "gpt-6");

  // 6 (Codex R18 P2 #3): Synchronous write triggered by durability subscriber executes AFTER outer write (strict FIFO)
  const h6Order: string[] = [];
  const h6 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
    ],
    onSave: async (callNum, raw) => {
      if (callNum >= 2) {
        h6Order.push(String((JSON.parse(raw) as { defaultProvider?: string }).defaultProvider));
      }
    },
  });
  installPluginSettingsDurabilityObserver(h6.model);
  await h6.registry.set(pluginId, "toolsEnabled", true);
  let h6Triggered = false;
  let h6FollowUp: Promise<void> | undefined;
  const unsubH6 = subscribeLocalAiSettingsChange(() => {
    if (!h6Triggered) {
      h6Triggered = true;
      h6FollowUp = h6.registry.set(pluginId, "defaultProvider", "local-1");
    }
  });
  await h6.registry.set(pluginId, "defaultProvider", "remote-1");
  unsubH6();
  assert.ok(h6FollowUp, "Durability listener must have queued synchronous follow-up write");
  await h6FollowUp;
  assert.deepEqual(h6Order, ["remote-1", "local-1"]);
  assert.equal(h6.getDurable().defaultProvider, "local-1");

  // 7 (Codex R18 P3): Duplicate empty-string provider IDs (`id: ""`) are rejected
  const h7 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
  });
  installPluginSettingsDurabilityObserver(h7.model);
  await h7.registry.set(pluginId, "toolsEnabled", true);
  await assert.rejects(
    () =>
      h7.registry.set(pluginId, "providers", [
        { id: "", name: "Blank A", provider: "openai", model: "gpt-4" },
        { id: "", name: "Blank B", provider: "openai", model: "gpt-5" },
      ]),
    /duplicate/i,
  );
  assert.equal((h7.getDurable().providers as LocalModelProviderConfigLike[]).length, 1);
});

test("Wave AH Round 20 regressions: stale duplicate repair rejected after clean upload, unmanaged save drained before managed toolsEnabled, unrelated failure & in-place writes preserve direct reversions, full JSON5 parity via registry validator, and load(id, true) durability guard", async () => {
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";
  const json5Mod = (await import(
    pathToFileURL(path.join(REPO_ROOT, "jupyter/node_modules/json5/dist/index.mjs")).href
  )) as { default: { parse: (s: string) => unknown } };
  const parseJson5 = json5Mod.default.parse;

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    initialRaw?: string;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onFetch?: (callNum: number) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = opts.initialRaw
      ? (parseJson5(opts.initialRaw) as Record<string, unknown>)
      : {
          defaultProvider: opts.defaultProvider,
          providers: structuredClone(opts.initialProviders),
          toolsEnabled: true,
          useSameProviderForChatAndCompleter: true,
        };
    let saveCalls = 0;
    let fetchCalls = 0;
    const plugin = {
      id: pluginId,
      raw: opts.initialRaw ?? JSON.stringify(durableData, null, 2),
      schema: { type: "object", properties: {} },
      data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _config: {
      defaultProvider: string;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
      useSameProviderForChatAndCompleter: boolean;
    } = {
      defaultProvider: String(durableData.defaultProvider ?? opts.defaultProvider),
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: durableData.toolsEnabled !== false,
      useSameProviderForChatAndCompleter: durableData.useSameProviderForChatAndCompleter !== false,
    };
    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = plugin.data.composite.toolsEnabled !== false;
      _config.useSameProviderForChatAndCompleter =
        plugin.data.composite.useSameProviderForChatAndCompleter !== false;
    };
    const emitPluginChanged = (id: string) => {
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };
    let validatorCalls = 0;
    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          saveCalls += 1;
          await opts.onSave?.(saveCalls, snapshot);
          durableData = parseJson5(snapshot) as Record<string, unknown>;
          fetchCalls += 1;
          await opts.onFetch?.(fetchCalls);
          const fresh = structuredClone(durableData);
          plugins[id].raw = JSON.stringify(fresh, null, 2);
          plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };
    const registry = {
      plugins,
      _saveQueue,
      validator: {
        validateData: (
          target: { raw?: string; data?: { composite?: Record<string, unknown>; user?: Record<string, unknown> } },
          populate = true,
        ) => {
          validatorCalls += 1;
          try {
            const parsed = parseJson5(String(target.raw ?? "")) as Record<string, unknown>;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return [{ message: "root must be object" }];
            }
            if (populate) {
              target.data = { composite: structuredClone(parsed), user: parsed };
            }
            return null;
          } catch (err) {
            return [{ message: String(err) }];
          }
        },
      },
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      load: async (id: string, _force?: boolean) => {
        // Simulates SettingRegistry.load(id, true): re-parses in-memory raw WITHOUT fetching durable storage.
        const parsed = parseJson5(plugins[id].raw) as Record<string, unknown>;
        plugins[id].data = { composite: structuredClone(parsed), user: structuredClone(parsed) };
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      reload: async (id: string) => {
        fetchCalls += 1;
        await opts.onFetch?.(fetchCalls);
        const fresh = structuredClone(durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = parseJson5(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };
    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
    };
    const _saveSetting = async (key: string, value: unknown) => {
      try {
        await rawSettings.set(key, value);
      } catch {}
    };
    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
      removeProvider: (id: string) => Promise<void>;
    } = {
      _config,
      _loadFromSettings,
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p.id === id);
        if (!target) return;
        Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      removeProvider: async (id) => {
        const idx = _config.providers.findIndex((p) => p.id === id);
        if (idx >= 0) _config.providers.splice(idx, 1);
        await _saveSetting("providers", _config.providers);
      },
      setActiveProvider: async (id) => {
        _config.defaultProvider = id;
        await _saveSetting("defaultProvider", id);
      },
    };
    return {
      model,
      registry,
      getDurable: () => structuredClone(durableData),
      getValidatorCalls: () => validatorCalls,
    };
  }

  // 1 (Codex R19 P1 #1 + Opus R19 P1 #1): Stale duplicate repair (both direct set & removeProvider) rejected after an upload resolves duplicates and rotates credentials
  const h1Gate = createDeferred();
  const h1 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "remote-1", name: "R1", provider: "openai", model: "gpt-4", apiKey: "OLD-KEY" },
      { id: "remote-1", name: "R1 dup", provider: "openai", model: "gpt-4", apiKey: "OLD-KEY" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h1Gate.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h1.model);
  await h1.registry.set(pluginId, "toolsEnabled", true);
  const h1UploadP = h1.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      providers: [
        { id: "remote-1", name: "R1", provider: "openai", model: "gpt-4", apiKey: "NEW-ROTATED-KEY" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "extra-1", name: "Extra", provider: "openai", model: "gpt-4o" },
      ],
    }),
  );
  const h1StaleDirect = h1.registry.set(pluginId, "providers", [
    { id: "remote-1", name: "R1", provider: "openai", model: "gpt-4", apiKey: "OLD-KEY" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h1StaleRemove = h1.model.removeProvider("remote-1");
  h1Gate.resolve();
  await h1UploadP;
  await assert.rejects(() => h1StaleDirect, /stale|duplicate/i);
  await h1StaleRemove;
  const h1Providers = h1.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h1Providers.length, 3);
  assert.equal(h1Providers[0].apiKey, "NEW-ROTATED-KEY");

  // 2 (Codex R19 P1 #2 + Opus R19 P3 #6): Managed toolsEnabled drains pre-existing unmanaged remote switch before reloading/writing and never falsely reports local readiness
  const h2RemoteGate = createDeferred();
  const h2ToolsGate = createDeferred();
  const h2 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
    ],
    onSave: async (callNum) => {
      if (callNum === 1) await h2RemoteGate.promise;
      if (callNum === 2) await h2ToolsGate.promise;
    },
  });
  const h2UnmanagedRemoteP = h2.registry.set(pluginId, "defaultProvider", "remote-1");
  installPluginSettingsDurabilityObserver(h2.model);
  assert.equal(isBrowserLocalActiveInSettings(h2.model), false);
  const h2ToolsP = h2.registry.set(pluginId, "toolsEnabled", false);
  assert.equal(isBrowserLocalActiveInSettings(h2.model), false);
  h2RemoteGate.resolve();
  await h2UnmanagedRemoteP;
  assert.equal(h2.getDurable().defaultProvider, "remote-1");
  assert.equal(isBrowserLocalActiveInSettings(h2.model), false);
  h2ToolsGate.resolve();
  await h2ToolsP;
  assert.equal(h2.getDurable().defaultProvider, "remote-1");
  assert.equal(h2.getDurable().toolsEnabled, false);
  assert.equal(isBrowserLocalActiveInSettings(h2.model), false);

  // 3 (Codex R19 P2 #1): Earlier failed toolsEnabled save preserves queued direct reversion (m1 -> m3 -> m1)
  const h3FailGate = createDeferred();
  const h3M3Gate = createDeferred();
  const h3 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "P1", provider: "openai", model: "m1" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) {
        await h3FailGate.promise;
        throw new Error("toolsEnabled failed");
      }
      if (callNum === 3) await h3M3Gate.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h3.model);
  await h3.registry.set(pluginId, "toolsEnabled", true);
  const h3Tools = h3.registry.set(pluginId, "toolsEnabled", false);
  const h3M3 = h3.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "m3" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h3FailGate.resolve();
  await assert.rejects(() => h3Tools);
  const h3M1 = h3.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "m1" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h3M3Gate.resolve();
  await Promise.all([h3M3, h3M1]);
  assert.equal((h3.getDurable().providers as LocalModelProviderConfigLike[])[0].model, "m1");

  // 4 (Opus R19 P2 #2): Direct-write reversion survives an intervening in-place model write
  const h4Gate = createDeferred();
  const h4 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "P1", provider: "openai", model: "gpt-4" },
      { id: "p2", name: "P2", provider: "openai", model: "x" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h4Gate.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h4.model);
  await h4.registry.set(pluginId, "toolsEnabled", true);
  const h4W1 = h4.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "gpt-5" },
    { id: "p2", name: "P2", provider: "openai", model: "x" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h4InPlace = h4.model.updateProvider!("p2", { ...h4.model.providers![1], model: "y" });
  const h4W3 = h4.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "gpt-4" },
    { id: "p2", name: "P2", provider: "openai", model: "y" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h4Gate.resolve();
  await Promise.all([h4W1, h4InPlace, h4W3]);
  const h4Providers = h4.getDurable().providers as LocalModelProviderConfigLike[];
  assert.equal(h4Providers.find((p) => p.id === "p1")?.model, "gpt-4");
  assert.equal(h4Providers.find((p) => p.id === "p2")?.model, "y");

  // 5 (Codex R19 P2 #2 + Opus R19 P3 #3, #4, #5): Full JSON5 parity (CR-only comments, .5, +0.5, 0x400, \x41, line continuation), cached validation on hot path, and load(id, true) does not clear failure flags
  const h5a = createHarness({
    defaultProvider: "local-1",
    initialProviders: [],
    initialRaw: `{
      defaultProvider: 'local-1',
      providers: [
        {
          id: 'local-1',
          name: 'Local \\x41 \\\nModel',
          provider: '${BROWSER_LOCAL_PROVIDER_ID}',
          model: '${qwenId}',
          parameters: { temperature: .5, maxTokens: 0x400, maxTurns: +5 },
        },
      ],
    }`,
  });
  assert.equal(isBrowserLocalActiveInSettings(h5a.model), true);
  const callsAfterFirst = h5a.getValidatorCalls();
  assert.equal(isBrowserLocalActiveInSettings(h5a.model), true);
  assert.equal(isBrowserLocalActiveInSettings(h5a.model), true);
  assert.equal(
    h5a.getValidatorCalls(),
    callsAfterFirst,
    "Repeated readiness checks on unchanged raw must hit the WeakMap cache without re-parsing",
  );

  let h5bFailFetch = false;
  const h5b = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "remote", name: "Remote", provider: "openai", model: "gpt-4" },
    ],
    onSave: async () => {
      h5bFailFetch = true;
    },
    onFetch: async () => {
      if (h5bFailFetch) {
        h5bFailFetch = false;
        throw new Error("fetch offline");
      }
    },
  });
  const crOnlyJson5 =
    `{\r// cr-only comment\ruseSameProviderForChatAndCompleter: false,\ractiveCompleterProvider: 'remote',\rdefaultProvider: 'local-1',\rproviders: [{ id: 'local-1', name: 'Local', provider: '${BROWSER_LOCAL_PROVIDER_ID}', model: '${qwenId}' }, { id: 'remote', name: 'Remote', provider: 'openai', model: 'gpt-4' }]\r}`;
  await assert.rejects(() => h5b.registry.upload(pluginId, crOnlyJson5));
  assert.equal(isBrowserLocalActiveInSettings(h5b.model), false);

  let h5cFailFetch = false;
  const h5c = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "remote", name: "Remote", provider: "openai", model: "gpt-4" },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) h5cFailFetch = true;
    },
    onFetch: async () => {
      if (h5cFailFetch) {
        h5cFailFetch = false;
        throw new Error("fetch offline");
      }
    },
  });
  installPluginSettingsDurabilityObserver(h5c.model);
  await h5c.registry.set(pluginId, "toolsEnabled", true);
  await assert.rejects(() => h5c.registry.set(pluginId, "defaultProvider", "remote"));
  assert.equal(isBrowserLocalActiveInSettings(h5c.model), false);
  await h5c.registry.load(pluginId, true);
  assert.equal(
    isBrowserLocalActiveInSettings(h5c.model),
    false,
    "registry.load(id, true) without fetching must not clear durability uncertainty",
  );
  await h5c.registry.reload(pluginId);
  assert.equal(h5c.model._config.defaultProvider, "remote");
  assert.equal(isBrowserLocalActiveInSettings(h5c.model), false);
});

test("Wave AH Round 21 regressions: serialized reload blocks stale post-activation revert, multi-repair duplicate provenance, rejected removeProvider routing guard, unmanaged remote-to-local recovery, and failed upload/remove direct reversion", async () => {
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";
  const json5Mod = (await import(
    pathToFileURL(path.join(REPO_ROOT, "jupyter/node_modules/json5/dist/index.mjs")).href
  )) as { default: { parse: (s: string) => unknown } };
  const parseJson5 = json5Mod.default.parse;

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter?: boolean;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onFetch?: (callNum: number, snapshot: Record<string, unknown>) => Promise<Record<string, unknown> | void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      ...(opts.activeCompleterProvider !== undefined
        ? { activeCompleterProvider: opts.activeCompleterProvider }
        : {}),
    };
    let saveCalls = 0;
    let fetchCalls = 0;
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      schema: { type: "object", properties: {} },
      data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _config: {
      defaultProvider: string;
      activeCompleterProvider: string | undefined;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
      useSameProviderForChatAndCompleter: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      activeCompleterProvider: opts.activeCompleterProvider,
      providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
    };
    const _loadFromSettings = () => {
      _config.defaultProvider = String(plugin.data.composite.defaultProvider ?? "");
      _config.activeCompleterProvider =
        typeof plugin.data.composite.activeCompleterProvider === "string"
          ? plugin.data.composite.activeCompleterProvider
          : undefined;
      _config.providers = plugin.data.composite.providers as LocalModelProviderConfigLike[];
      _config.toolsEnabled = plugin.data.composite.toolsEnabled !== false;
      _config.useSameProviderForChatAndCompleter =
        plugin.data.composite.useSameProviderForChatAndCompleter !== false;
    };
    const emitPluginChanged = (id: string) => {
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };
    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          saveCalls += 1;
          await opts.onSave?.(saveCalls, snapshot);
          durableData = parseJson5(snapshot) as Record<string, unknown>;
          fetchCalls += 1;
          const fetchedOverride = await opts.onFetch?.(fetchCalls, structuredClone(durableData));
          const fresh = structuredClone(fetchedOverride ?? durableData);
          plugins[id].raw = JSON.stringify(fresh, null, 2);
          plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };
    const registry = {
      plugins,
      _saveQueue,
      validator: {
        validateData: (
          target: { raw?: string; data?: { composite?: Record<string, unknown>; user?: Record<string, unknown> } },
          populate = true,
        ) => {
          try {
            const parsed = parseJson5(String(target.raw ?? "")) as Record<string, unknown>;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return [{ message: "root must be object" }];
            }
            if (populate) {
              target.data = { composite: structuredClone(parsed), user: parsed };
            }
            return null;
          } catch (err) {
            return [{ message: String(err) }];
          }
        },
      },
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      reload: async (id: string) => {
        fetchCalls += 1;
        const fetchedOverride = await opts.onFetch?.(fetchCalls, structuredClone(durableData));
        const fresh = structuredClone(fetchedOverride ?? durableData);
        plugins[id].raw = JSON.stringify(fresh, null, 2);
        plugins[id].data = { composite: fresh, user: structuredClone(fresh) };
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = parseJson5(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      remove: (id: string, key: string): Promise<void> => {
        const parsed = parseJson5(plugins[id].raw) as Record<string, unknown>;
        delete parsed[key];
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };
    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
      remove: (key: string) => registry.remove(pluginId, key),
    };
    const _saveSetting = async (key: string, value: unknown) => {
      try {
        if (value !== undefined) {
          await rawSettings.set(key, value);
        } else {
          await rawSettings.remove(key);
        }
      } catch {}
    };
    const model: LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
      removeProvider: (id: string) => Promise<void>;
    } = {
      _config,
      _loadFromSettings,
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      _settings: rawSettings,
      updateProvider: async (id, updates) => {
        const target = _config.providers.find((p) => p.id === id);
        if (!target) return;
        Object.assign(target, updates);
        await _saveSetting("providers", _config.providers);
      },
      // Mirrors upstream AISettingsModel.removeProvider (including dependent defaultProvider & activeCompleterProvider updates).
      removeProvider: async (id) => {
        const idx = _config.providers.findIndex((p) => p.id === id);
        if (idx === -1) return;
        _config.providers.splice(idx, 1);
        await _saveSetting("providers", _config.providers);
        if (_config.defaultProvider === id) {
          _config.defaultProvider = _config.providers.length > 0 ? (_config.providers[0].id ?? "") : "";
          await _saveSetting("defaultProvider", _config.defaultProvider);
        }
        if (_config.activeCompleterProvider === id) {
          _config.activeCompleterProvider = undefined;
          await _saveSetting("activeCompleterProvider", _config.activeCompleterProvider);
        }
      },
      setActiveProvider: async (id) => {
        _config.defaultProvider = id;
        await _saveSetting("defaultProvider", id);
      },
      setActiveCompleterProvider: async (id) => {
        _config.activeCompleterProvider = id;
        await _saveSetting("activeCompleterProvider", id);
      },
    };
    return { model, registry, getDurable: () => structuredClone(durableData) };
  }

  // 1 (Codex R20 P0): Serialized reload prevents a paused earlier reload from overwriting a newer local activation or unblocking cached remote dispatch
  const h1Entered = createDeferred();
  const h1Release = createDeferred();
  let h1Paused = false;
  const h1 = createHarness({
    defaultProvider: "remote-1",
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onFetch: async (_callNum, snapshot) => {
      if (!h1Paused) {
        h1Paused = true;
        h1Entered.resolve();
        await h1Release.promise;
        return snapshot;
      }
      return snapshot;
    },
  });
  let h1RemoteCalls = 0;
  let h1Barrier = false;
  const h1ProvReg: GuardableProviderRegistryLike = {
    createChatModel: () => ({
      doGenerate: async () => {
        h1RemoteCalls += 1;
        return { text: "remote" };
      },
    }),
  };
  installZeroEgressProviderRegistryGuard(h1ProvReg, h1.model, () => h1Barrier);
  const h1CachedRemote = h1ProvReg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
  const h1ReloadP = h1.registry.reload(pluginId);
  await h1Entered.promise;
  let h1ActSettled = false;
  const h1ActP = activateBrowserLocalInSettings(h1.model, qwenId, {
    setActivationBarrier: (a) => {
      h1Barrier = a;
    },
    isActivationBarrierActive: () => h1Barrier,
  }).then((res) => {
    h1ActSettled = true;
    return res;
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h1ActSettled, false, "Activation must wait behind an already-running reload");
  h1Release.resolve();
  await Promise.all([h1ReloadP, h1ActP]);
  assert.equal(h1.model._config.defaultProvider, "local-1");
  assert.equal(h1.getDurable().defaultProvider, "local-1");
  assert.equal(isBrowserLocalActiveInSettings(h1.model), true);
  await assert.rejects(() => h1CachedRemote.doGenerate(), /Blocked remote chat dispatch/i);
  assert.equal(h1RemoteCalls, 0);

  // 2 (Codex R20 P1 #1): Second queued duplicate repair inherits duplicate provenance and aborts when root repair fails against rotated upload
  const h2Gate = createDeferred();
  const h2 = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "dup", name: "Dup 1", provider: "openai", model: "gpt-4", apiKey: "first-old" },
      { id: "dup", name: "Dup 2", provider: "openai", model: "gpt-4", apiKey: "second-old" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h2Gate.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h2.model);
  await h2.registry.set(pluginId, "toolsEnabled", true);
  const h2UploadP = h2.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      providers: [
        { id: "dup", name: "Dup", provider: "openai", model: "gpt-4", apiKey: "rotated" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    }),
  );
  const h2Repair1 = h2.registry.set(pluginId, "providers", [
    { id: "dup", name: "Dup 1", provider: "openai", model: "gpt-4", apiKey: "first-old" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h2Repair2 = h2.registry.set(pluginId, "providers", [
    { id: "dup", name: "Dup 2", provider: "openai", model: "gpt-4", apiKey: "second-old" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h2Gate.resolve();
  await h2UploadP;
  await assert.rejects(() => h2Repair1, /stale|duplicate/i);
  await assert.rejects(() => h2Repair2, /rejected duplicate-repair|stale|duplicate/i);
  assert.equal((h2.getDurable().providers as LocalModelProviderConfigLike[])[0].apiKey, "rotated");

  // 3 (Codex R20 P1 #2): Rejected AISettingsModel.removeProvider does not alter defaultProvider or activeCompleterProvider, while independent setActiveProvider still works
  const h3Gate = createDeferred();
  const h3 = createHarness({
    defaultProvider: "local-1",
    activeCompleterProvider: "local-1",
    useSameProviderForChatAndCompleter: false,
    initialProviders: [
      { id: "local-1", name: "Local A", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "local-1", name: "Local B", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h3Gate.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h3.model);
  await h3.registry.set(pluginId, "toolsEnabled", true);
  const h3UploadP = h3.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      activeCompleterProvider: "local-1",
      useSameProviderForChatAndCompleter: false,
      providers: [
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    }),
  );
  const h3RemoveP = h3.model.removeProvider("local-1");
  h3Gate.resolve();
  await Promise.all([h3UploadP, h3RemoveP]);
  assert.equal(h3.getDurable().defaultProvider, "local-1");
  assert.equal(h3.getDurable().activeCompleterProvider, "local-1");
  assert.equal(isBrowserLocalActiveInSettings(h3.model), true);
  await h3.model.setActiveProvider!("remote-1");
  assert.equal(h3.getDurable().defaultProvider, "remote-1");

  // 4 (Codex R20 P2 #1 + Opus R20 P3 #1): Successful unmanaged remote->local switch clears uncertainty and notifies readiness
  const h4Gate = createDeferred();
  const h4 = createHarness({
    defaultProvider: "remote-1",
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async () => {
      await h4Gate.promise;
    },
  });
  const h4UnmanagedLocalP = h4.registry.set(pluginId, "defaultProvider", "local-1");
  installPluginSettingsDurabilityObserver(h4.model);
  assert.equal(isBrowserLocalActiveInSettings(h4.model), false);
  let h4NotifiedTrue = false;
  const unsubH4 = subscribeLocalAiSettingsChange(() => {
    if (isBrowserLocalActiveInSettings(h4.model)) h4NotifiedTrue = true;
  });
  h4Gate.resolve();
  await h4UnmanagedLocalP;
  await new Promise((r) => setTimeout(r, 5));
  unsubH4();
  assert.equal(h4.getDurable().defaultProvider, "local-1");
  assert.equal(isBrowserLocalActiveInSettings(h4.model), true);
  assert.equal(h4NotifiedTrue, true);

  // 5 (Codex R20 P2 #2): Failed upload AND failed remove("providers") preserve queued direct reversion back to m1
  const h5aGate = createDeferred();
  const h5a = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "P1", provider: "openai", model: "m1" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h5aGate.promise;
      if (callNum === 3) throw new Error("upload failed");
    },
  });
  installPluginSettingsDurabilityObserver(h5a.model);
  await h5a.registry.set(pluginId, "toolsEnabled", true);
  const h5aM3 = h5a.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "m3" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h5aUpload = h5a.registry.upload(pluginId, JSON.stringify({ defaultProvider: "local-1", providers: [] }));
  const h5aM1 = h5a.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "m1" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h5aGate.resolve();
  await h5aM3;
  await assert.rejects(() => h5aUpload);
  await h5aM1;
  assert.equal((h5a.getDurable().providers as LocalModelProviderConfigLike[])[0].model, "m1");

  const h5bGate = createDeferred();
  const h5b = createHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "P1", provider: "openai", model: "m1" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h5bGate.promise;
      if (callNum === 3) throw new Error("remove failed");
    },
  });
  installPluginSettingsDurabilityObserver(h5b.model);
  await h5b.registry.set(pluginId, "toolsEnabled", true);
  const h5bM3 = h5b.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "m3" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h5bRem = h5b.registry.remove(pluginId, "providers");
  const h5bM1 = h5b.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "m1" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h5bGate.resolve();
  await h5bM3;
  await assert.rejects(() => h5bRem);
  await h5bM1;
  assert.equal((h5b.getDurable().providers as LocalModelProviderConfigLike[])[0].model, "m1");
});

test("Wave AH Round 22 regressions: pre-install stale reload guard, pending removeProvider dispatch lock, live _config re-read on removeProvider, execution-time direct baseline (rotated keys, multi-repair provenance, settled pruning, concurrent add preservation), and source-scoped modelDuplicateChain", async () => {
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";
  const json5Mod = (await import(
    pathToFileURL(path.join(REPO_ROOT, "jupyter/node_modules/json5/dist/index.mjs")).href
  )) as { default: { parse: (s: string) => unknown } };
  const parseJson5 = json5Mod.default.parse;

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  // Upstream-faithful harness: replaces `model._config` on every `_loadFromSettings()` AND uses
  // `registry.connector.fetch` + `registry._load` just like `@jupyterlab/settingregistry` 4.6.7.
  function createUpstreamHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter?: boolean;
    onSave?: (callNum: number, snapshotRaw: string) => Promise<void>;
    onFetch?: (callNum: number, storedRaw: string) => Promise<string | void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      ...(opts.activeCompleterProvider !== undefined
        ? { activeCompleterProvider: opts.activeCompleterProvider }
        : {}),
    };
    let saveCalls = 0;
    let fetchCalls = 0;
    const schema = { type: "object", properties: {} };
    const plugin = {
      id: pluginId,
      raw: JSON.stringify(durableData, null, 2),
      schema,
      data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
    };
    const plugins: Record<string, typeof plugin> = { [pluginId]: plugin };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];

    const model: LocalModelSettingsModelLike & {
      _config: {
        defaultProvider: string;
        activeCompleterProvider: string | undefined;
        providers: LocalModelProviderConfigLike[];
        toolsEnabled: boolean;
        useSameProviderForChatAndCompleter: boolean;
      };
      _loadFromSettings: () => void;
      stateChanged: { connect: (fn: () => void) => void };
      removeProvider: (id: string) => Promise<void>;
    } = {
      _config: {
        defaultProvider: opts.defaultProvider,
        activeCompleterProvider: opts.activeCompleterProvider,
        providers: plugin.data.composite.providers as LocalModelProviderConfigLike[],
        toolsEnabled: true,
        useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      },
      _loadFromSettings() {
        // Mirrors upstream AISettingsModel._loadFromSettings(): replaces `_config` with a new object!
        model._config = {
          ...model._config,
          ...(plugins[pluginId].data.composite as typeof model._config),
        };
      },
      stateChanged: {
        connect: (fn: () => void) => {
          stateChangedSlots.push(fn);
        },
      },
      get config() {
        return { ...model._config };
      },
      get providers() {
        return [...model._config.providers];
      },
      _settings: null as unknown as LocalModelSettingsModelLike["_settings"],
      addProvider: async (cfg) => {
        const id = `${cfg.provider}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        model._config.providers.push({ id, ...cfg });
        await _saveSetting("providers", model._config.providers);
        return id;
      },
      updateProvider: async (id, updates) => {
        const target = model._config.providers.find((p) => p.id === id);
        if (!target) return;
        Object.assign(target, updates);
        await _saveSetting("providers", model._config.providers);
      },
      removeProvider: async (id) => {
        const idx = model._config.providers.findIndex((p) => p.id === id);
        if (idx === -1) return;
        model._config.providers.splice(idx, 1);
        await _saveSetting("providers", model._config.providers);
        if (model._config.defaultProvider === id) {
          model._config.defaultProvider =
            model._config.providers.length > 0 ? (model._config.providers[0].id ?? "") : "";
          await _saveSetting("defaultProvider", model._config.defaultProvider);
        }
        if (model._config.activeCompleterProvider === id) {
          model._config.activeCompleterProvider = undefined;
          await _saveSetting("activeCompleterProvider", model._config.activeCompleterProvider);
        }
      },
      setActiveProvider: async (id) => {
        model._config.defaultProvider = id;
        await _saveSetting("defaultProvider", id);
      },
      setActiveCompleterProvider: async (id) => {
        model._config.activeCompleterProvider = id;
        await _saveSetting("activeCompleterProvider", id);
      },
    };

    const emitPluginChanged = (id: string) => {
      model._loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };

    const connector = {
      fetch: async (id: string) => {
        if (id !== pluginId) return undefined;
        fetchCalls += 1;
        const currentRaw = JSON.stringify(durableData, null, 2);
        const overrideRaw = await opts.onFetch?.(fetchCalls, currentRaw);
        return { id: pluginId, raw: overrideRaw ?? currentRaw, schema };
      },
    };

    const registry = {
      plugins,
      _saveQueue,
      connector,
      validator: {
        validateData: (
          target: { raw?: string; data?: { composite?: Record<string, unknown>; user?: Record<string, unknown> } },
          populate = true,
        ) => {
          try {
            const parsed = parseJson5(String(target.raw ?? "")) as Record<string, unknown>;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return [{ message: "root must be object" }];
            }
            if (populate) {
              target.data = { composite: structuredClone(parsed), user: parsed };
            }
            return null;
          } catch (err) {
            return [{ message: String(err) }];
          }
        },
      },
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      _load: async (data: { id?: string; raw?: string }) => {
        const id = data.id!;
        const parsed = parseJson5(String(data.raw ?? "{}")) as Record<string, unknown>;
        plugins[id].raw = String(data.raw ?? "{}");
        plugins[id].data = { composite: structuredClone(parsed), user: structuredClone(parsed) };
      },
      reload: async (id: string) => {
        const fetched = await connector.fetch(id);
        await registry._load(fetched as { id?: string; raw?: string });
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = parseJson5(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      remove: (id: string, key: string): Promise<void> => {
        const parsed = parseJson5(plugins[id].raw) as Record<string, unknown>;
        delete parsed[key];
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };

    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          saveCalls += 1;
          await opts.onSave?.(saveCalls, snapshot);
          durableData = parseJson5(snapshot) as Record<string, unknown>;
          const fetched = await connector.fetch(id);
          await registry._load(fetched as { id?: string; raw?: string });
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };

    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
      remove: (key: string) => registry.remove(pluginId, key),
    };
    (model as { _settings: unknown })._settings = rawSettings;

    const _saveSetting = async (key: string, value: unknown) => {
      try {
        if (value !== undefined) {
          await rawSettings.set(key, value);
        } else {
          await rawSettings.remove(key);
        }
      } catch {}
    };

    return { model, registry, getDurable: () => structuredClone(durableData) };
  }

  // 1 (Codex R21 P0 #1): Pre-install stale reload cannot undo local activation or unblock cached remote dispatch
  const h1Entered = createDeferred();
  const h1Release = createDeferred();
  let h1Paused = false;
  const h1 = createUpstreamHarness({
    defaultProvider: "remote-1",
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onFetch: async (_n, storedRaw) => {
      if (!h1Paused) {
        h1Paused = true;
        const staleRemoteRaw = storedRaw;
        h1Entered.resolve();
        await h1Release.promise;
        return staleRemoteRaw;
      }
      return storedRaw;
    },
  });
  const h1PreReloadP = h1.registry.reload(pluginId);
  await h1Entered.promise;
  let h1RemoteCalls = 0;
  let h1Barrier = false;
  const h1ProvReg: GuardableProviderRegistryLike = {
    createChatModel: () => ({
      doGenerate: async () => {
        h1RemoteCalls += 1;
        return { text: "remote" };
      },
    }),
  };
  installZeroEgressProviderRegistryGuard(h1ProvReg, h1.model, () => h1Barrier);
  const h1CachedRemote = h1ProvReg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
  await activateBrowserLocalInSettings(h1.model, qwenId, {
    setActivationBarrier: (a) => {
      h1Barrier = a;
    },
    isActivationBarrierActive: () => h1Barrier,
  });
  h1Release.resolve();
  await h1PreReloadP;
  assert.equal(h1.model._config.defaultProvider, "local-1");
  assert.equal(isBrowserLocalActiveInSettings(h1.model), true);
  await assert.rejects(() => h1CachedRemote.doGenerate(), /Blocked remote chat dispatch/i);
  assert.equal(h1RemoteCalls, 0);

  // 2 (Codex R21 P0 #2): Pending/failed removeProvider(localId) keeps cached remote dispatch blocked
  const h2Gate = createDeferred();
  let h2FailSave = false;
  const h2 = createUpstreamHarness({
    defaultProvider: "remote-1",
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async () => {
      if (h2FailSave) {
        await h2Gate.promise;
        throw new Error("save rejected");
      }
    },
  });
  let h2RemoteCalls = 0;
  let h2Barrier = false;
  const h2ProvReg: GuardableProviderRegistryLike = {
    createChatModel: () => ({
      doGenerate: async () => {
        h2RemoteCalls += 1;
        return { text: "remote" };
      },
    }),
  };
  installZeroEgressProviderRegistryGuard(h2ProvReg, h2.model, () => h2Barrier);
  const h2CachedRemote = h2ProvReg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
  await activateBrowserLocalInSettings(h2.model, qwenId, {
    setActivationBarrier: (a) => {
      h2Barrier = a;
    },
    isActivationBarrierActive: () => h2Barrier,
  });
  h2FailSave = true;
  const h2RemP = h2.model.removeProvider("local-1");
  await assert.rejects(() => h2CachedRemote.doGenerate(), /Blocked remote chat dispatch/i);
  h2Gate.resolve();
  await h2RemP;
  await assert.rejects(() => h2CachedRemote.doGenerate(), /Blocked remote chat dispatch/i);
  assert.equal(h2RemoteCalls, 0);

  // 3 (Codex R21 P1 #3 + Opus R21 P2 #1): removeProvider re-reads live `_config` across awaits
  const h3a = createUpstreamHarness({
    defaultProvider: "b",
    activeCompleterProvider: "a",
    useSameProviderForChatAndCompleter: false,
    initialProviders: [
      { id: "a", name: "A", provider: "openai", model: "gpt-4" },
      { id: "b", name: "B", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
  });
  installPluginSettingsDurabilityObserver(h3a.model);
  await h3a.model.removeProvider("a");
  assert.equal(h3a.model._config.activeCompleterProvider, undefined);
  assert.equal(isBrowserLocalActiveInSettings(h3a.model), true);

  const h3bGate = createDeferred();
  const h3b = createUpstreamHarness({
    defaultProvider: "local-1",
    activeCompleterProvider: "local-1",
    useSameProviderForChatAndCompleter: false,
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local 1", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "local-2", name: "Local 2", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h3bGate.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h3b.model);
  await h3b.registry.set(pluginId, "toolsEnabled", true);
  const h3bUploadP = h3b.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-2",
      activeCompleterProvider: "local-2",
      useSameProviderForChatAndCompleter: false,
      providers: [
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local 1", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "local-2", name: "Local 2", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    }),
  );
  const h3bRemP = h3b.model.removeProvider("local-1");
  h3bGate.resolve();
  await Promise.all([h3bUploadP, h3bRemP]);
  assert.equal(h3b.getDurable().defaultProvider, "local-2");
  assert.equal(h3b.getDurable().activeCompleterProvider, "local-2");

  // 4 (Codex R21 P1 #4): Rejected direct cred edit -> succeeded rotating upload -> rename preserves rotated key
  const h4Gate = createDeferred();
  const h4 = createUpstreamHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "Old Name", provider: "openai", model: "gpt-4", apiKey: "old-key" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) {
        await h4Gate.promise;
        throw new Error("bad cred edit failed");
      }
    },
  });
  installPluginSettingsDurabilityObserver(h4.model);
  await h4.registry.set(pluginId, "toolsEnabled", true);
  const h4Bad = h4.registry.set(pluginId, "providers", [
    { id: "p1", name: "Old Name", provider: "openai", model: "gpt-4", apiKey: "bad-key" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h4Upload = h4.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      providers: [
        { id: "p1", name: "Old Name", provider: "openai", model: "gpt-4", apiKey: "rotated-key" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    }),
  );
  const h4Rename = h4.registry.set(pluginId, "providers", [
    { id: "p1", name: "New Name", provider: "openai", model: "gpt-4", apiKey: "old-key" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h4Gate.resolve();
  await assert.rejects(() => h4Bad);
  await Promise.all([h4Upload, h4Rename]);
  assert.equal((h4.getDurable().providers as LocalModelProviderConfigLike[])[0].name, "New Name");
  assert.equal((h4.getDurable().providers as LocalModelProviderConfigLike[])[0].apiKey, "rotated-key");

  // 5 (Codex R21 P1 #5): Duplicate-repair provenance survives intervening replacement across 2+ dependent repairs
  const h5Gate = createDeferred();
  const h5 = createUpstreamHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "dup", name: "Dup 1", provider: "openai", model: "gpt-4", apiKey: "old-1" },
      { id: "dup", name: "Dup 2", provider: "openai", model: "gpt-4", apiKey: "old-2" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h5Gate.promise;
      if (callNum === 3) throw new Error("remove failed");
    },
  });
  installPluginSettingsDurabilityObserver(h5.model);
  await h5.registry.set(pluginId, "toolsEnabled", true);
  const h5Upload = h5.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      providers: [
        { id: "dup", name: "Dup", provider: "openai", model: "gpt-4", apiKey: "rotated" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    }),
  );
  const h5R1 = h5.registry.set(pluginId, "providers", [
    { id: "dup", name: "Dup 1", provider: "openai", model: "gpt-4", apiKey: "old-1" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h5Rem = h5.registry.remove(pluginId, "providers");
  const h5R2 = h5.registry.set(pluginId, "providers", [
    { id: "dup", name: "Dup 2", provider: "openai", model: "gpt-4", apiKey: "old-2" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h5R3 = h5.registry.set(pluginId, "providers", [
    { id: "dup", name: "Dup 3", provider: "openai", model: "gpt-4", apiKey: "old-3" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  h5Gate.resolve();
  await h5Upload;
  await assert.rejects(() => h5R1);
  await assert.rejects(() => h5Rem);
  await assert.rejects(() => h5R2);
  await assert.rejects(() => h5R3);
  assert.equal((h5.getDurable().providers as LocalModelProviderConfigLike[])[0].apiKey, "rotated");

  // 6 (Codex R21 P2 #6): Settled replacement chains do not contaminate later independent writes
  const h6Gate = createDeferred();
  const h6 = createUpstreamHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "P1", provider: "openai", model: "m1" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h6Gate.promise;
      if (callNum === 4) throw new Error("second upload failed");
    },
  });
  installPluginSettingsDurabilityObserver(h6.model);
  await h6.registry.set(pluginId, "toolsEnabled", true);
  const h6M2 = h6.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "m2" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h6Up1 = h6.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      providers: [
        { id: "p1", name: "P1", provider: "openai", model: "m3" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    }),
  );
  const h6Up2 = h6.registry.upload(pluginId, JSON.stringify({ defaultProvider: "local-1", providers: [] }));
  h6Gate.resolve();
  await h6M2;
  await h6Up1;
  await assert.rejects(() => h6Up2);
  await h6.registry.set(pluginId, "providers", [
    { id: "p1", name: "P1", provider: "openai", model: "m2" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  assert.equal((h6.getDurable().providers as LocalModelProviderConfigLike[])[0].model, "m2");

  // 7 (Codex R21 P2 #7 + Opus R21 P3 #2/#3): Fresh stateChanged edit does not inherit stale modelDuplicateChain, and succeeded remove("providers") preserves concurrent in-place add
  const h7aGate = createDeferred();
  const h7a = createUpstreamHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "dup", name: "Dup 1", provider: "openai", model: "m1" },
      { id: "dup", name: "Dup 2", provider: "openai", model: "m2" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h7aGate.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h7a.model);
  await h7a.registry.set(pluginId, "toolsEnabled", true);
  let h7aListenerEdit: Promise<void> | undefined;
  h7a.model.stateChanged.connect(() => {
    const dup = h7a.model.providers!.find((p) => p.id === "dup");
    if (!h7aListenerEdit && dup && dup.model === "uploaded-m") {
      h7aListenerEdit = h7a.model.updateProvider!("dup", { ...dup, model: "fresh-listener-m" });
    }
  });
  const h7aUpload = h7a.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      providers: [
        { id: "dup", name: "Dup", provider: "openai", model: "uploaded-m" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    }),
  );
  const h7aStaleRem = h7a.model.removeProvider("dup");
  h7aGate.resolve();
  await Promise.all([h7aUpload, h7aStaleRem]);
  assert.ok(h7aListenerEdit, "stateChanged listener must have queued fresh model edit");
  await h7aListenerEdit;
  assert.equal((h7a.getDurable().providers as LocalModelProviderConfigLike[])[0].model, "fresh-listener-m");

  const h7bGate = createDeferred();
  const h7b = createUpstreamHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (callNum) => {
      if (callNum === 2) await h7bGate.promise;
    },
  });
  installPluginSettingsDurabilityObserver(h7b.model);
  await h7b.registry.set(pluginId, "toolsEnabled", true);
  const h7bD0 = h7b.registry.set(pluginId, "providers", [
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const h7bRem = h7b.registry.remove(pluginId, "providers");
  const h7bAddX = h7b.model.addProvider!({ name: "X", provider: "openai", model: "gpt-x" });
  const h7bD1 = h7b.registry.set(pluginId, "providers", [
    { id: "a", name: "A", provider: "openai", model: "gpt-a" },
    { id: "b", name: "B", provider: "openai", model: "gpt-b" },
  ]);
  h7bGate.resolve();
  await Promise.all([h7bD0, h7bRem, h7bAddX, h7bD1]);
  const h7bNames = (h7b.getDurable().providers as LocalModelProviderConfigLike[]).map((p) => p.name);
  assert.ok(h7bNames.includes("X") && h7bNames.includes("A") && h7bNames.includes("B"));
});

test("Wave AH Round 23 regressions: provenance-checked stale reload during managed save, fresh-session removal lock, concurrent removal routing preservation, pending remote switch completion/default-manager locks, sync stateChanged createChatModel, failed duplicate-repair provenance, symmetric upload/edit credential preservation, and dangling removed-local lock", async () => {
  const pluginId = "@jupyter-ai/jupyternaut-lite:ai-settings";
  const qwenId = BROWSER_LOCAL_MODELS[0];

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (err?: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createUpstreamHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter?: boolean;
    onSave?: (callNum: number, raw: string) => Promise<void>;
    onFetch?: (callNum: number, currentRaw: string) => Promise<string | void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      ...(opts.activeCompleterProvider !== undefined
        ? { activeCompleterProvider: opts.activeCompleterProvider }
        : {}),
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      providers: structuredClone(opts.initialProviders),
    };
    const schema = {
      type: "object",
      properties: {
        defaultProvider: { type: "string", default: "" },
        activeCompleterProvider: { type: "string" },
        useSameProviderForChatAndCompleter: { type: "boolean", default: true },
        toolsEnabled: { type: "boolean", default: true },
        providers: { type: "array", default: [] },
      },
    };
    const plugins: Record<
      string,
      {
        id: string;
        schema: Record<string, unknown>;
        raw: string;
        data: { composite: Record<string, unknown>; user: Record<string, unknown> };
      }
    > = {
      [pluginId]: {
        id: pluginId,
        schema,
        raw: JSON.stringify(durableData, null, 2),
        data: {
          composite: structuredClone(durableData),
          user: structuredClone(durableData),
        },
      },
    };
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _saveQueue = new Map<string, Promise<unknown>>();
    const savedDefaults: string[] = [];
    let saveCalls = 0;
    let fetchCalls = 0;

    const model: LocalModelSettingsModelLike & {
      _config: {
        providers: LocalModelProviderConfigLike[];
        defaultProvider: string;
        activeCompleterProvider?: string;
        useSameProviderForChatAndCompleter?: boolean;
      };
      _loadFromSettings: () => void;
      stateChanged: { connect: (fn: () => void) => boolean };
      removeProvider: (id: string) => Promise<void>;
      setActiveProvider: (id: string) => Promise<void>;
      setActiveCompleterProvider: (id: string | undefined) => Promise<void>;
    } = {
      _config: {
        providers: plugins[pluginId].data.composite.providers as LocalModelProviderConfigLike[],
        defaultProvider: opts.defaultProvider,
        activeCompleterProvider: opts.activeCompleterProvider,
        useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      },
      get config() {
        return model._config;
      },
      get providers() {
        return model._config.providers;
      },
      _settings: null as unknown as LocalModelSettingsModelLike["_settings"],
      _loadFromSettings() {
        const comp = plugins[pluginId].data.composite;
        model._config = {
          providers: (comp.providers as LocalModelProviderConfigLike[]) ?? [],
          defaultProvider: typeof comp.defaultProvider === "string" ? comp.defaultProvider : "",
          activeCompleterProvider:
            typeof comp.activeCompleterProvider === "string"
              ? comp.activeCompleterProvider
              : undefined,
          useSameProviderForChatAndCompleter:
            typeof comp.useSameProviderForChatAndCompleter === "boolean"
              ? comp.useSameProviderForChatAndCompleter
              : true,
        };
      },
      stateChanged: {
        connect(fn: () => void) {
          stateChangedSlots.push(fn);
          return true;
        },
      },
      async removeProvider(id: string) {
        const idx = model._config.providers.findIndex((p) => p.id === id);
        if (idx === -1) return;
        model._config.providers.splice(idx, 1);
        await _saveSetting("providers", model._config.providers);
      },
      async setActiveProvider(id: string) {
        model._config.defaultProvider = id;
        await _saveSetting("defaultProvider", id);
      },
      async setActiveCompleterProvider(id: string | undefined) {
        model._config.activeCompleterProvider = id;
        await _saveSetting("activeCompleterProvider", id);
      },
    };

    const emitPluginChanged = (id: string) => {
      model._loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };

    const connector = {
      fetch: async (id: string) => {
        if (id !== pluginId) return undefined;
        fetchCalls += 1;
        const currentRaw = JSON.stringify(durableData, null, 2);
        const overrideRaw = await opts.onFetch?.(fetchCalls, currentRaw);
        return { id: pluginId, raw: overrideRaw ?? currentRaw, schema };
      },
    };

    const registry = {
      plugins,
      _saveQueue,
      connector,
      validator: {
        validateData: (
          target: { raw?: string; data?: { composite?: Record<string, unknown>; user?: Record<string, unknown> } },
          populate = true,
        ) => {
          try {
            const parsed = JSON.parse(String(target.raw ?? "")) as Record<string, unknown>;
            if (populate) {
              target.data = { composite: structuredClone(parsed), user: parsed };
            }
            return null;
          } catch (err) {
            return [{ message: String(err) }];
          }
        },
      },
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      _load: async (data: { id?: string; raw?: string }) => {
        const id = data.id!;
        const parsed = JSON.parse(String(data.raw ?? "{}")) as Record<string, unknown>;
        plugins[id].raw = String(data.raw ?? "{}");
        plugins[id].data = { composite: structuredClone(parsed), user: structuredClone(parsed) };
      },
      reload: async (id: string) => {
        const fetched = await connector.fetch(id);
        await registry._load(fetched as { id?: string; raw?: string });
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      remove: (id: string, key: string): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        delete parsed[key];
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };

    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          saveCalls += 1;
          await opts.onSave?.(saveCalls, snapshot);
          durableData = JSON.parse(snapshot) as Record<string, unknown>;
          if (typeof durableData.defaultProvider === "string") {
            savedDefaults.push(durableData.defaultProvider);
          }
          const fetched = await connector.fetch(id);
          await registry._load(fetched as { id?: string; raw?: string });
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };

    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
      remove: (key: string) => registry.remove(pluginId, key),
    };
    (model as { _settings: unknown })._settings = rawSettings;

    const _saveSetting = async (key: string, value: unknown) => {
      try {
        if (value !== undefined) {
          await rawSettings.set(key, value);
        } else {
          await rawSettings.remove(key);
        }
      } catch {}
    };

    return { model, registry, getDurable: () => structuredClone(durableData), savedDefaults };
  }

  // 1 (Codex R22 P0 #1 + Opus R22 P1): Pre-install stale reload landing DURING a paused + rejected managed save stays blocked
  const f1Paused = createDeferred();
  const f1Release = createDeferred();
  const s1Paused = createDeferred();
  const s1Release = createDeferred();
  let pausedPre1 = false;
  let pauseTools1 = false;
  const h1 = createUpstreamHarness({
    defaultProvider: "remote-1",
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onFetch: async (_n, raw) => {
      if (!pausedPre1) {
        pausedPre1 = true;
        const stale = raw;
        f1Paused.resolve();
        await f1Release.promise;
        return stale;
      }
      return raw;
    },
    onSave: async (_n, raw) => {
      if (pauseTools1 && JSON.parse(raw).toolsEnabled === false) {
        s1Paused.resolve();
        await s1Release.promise;
        throw new Error("toolsEnabled rejected");
      }
    },
  });
  const preReload1 = h1.registry.reload(pluginId);
  await f1Paused.promise;
  let h1RemoteCalls = 0;
  let h1Barrier = false;
  const h1ProvReg: GuardableProviderRegistryLike = {
    createChatModel: () => ({
      doGenerate: async () => {
        h1RemoteCalls += 1;
        return { text: "remote" };
      },
    }),
  };
  installZeroEgressProviderRegistryGuard(h1ProvReg, h1.model, () => h1Barrier);
  const h1Cached = h1ProvReg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
  await activateBrowserLocalInSettings(h1.model, qwenId, {
    setActivationBarrier: (a) => {
      h1Barrier = a;
    },
    isActivationBarrierActive: () => h1Barrier,
  });
  pauseTools1 = true;
  const tools1 = h1.registry.set(pluginId, "toolsEnabled", false);
  await s1Paused.promise;
  f1Release.resolve();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(h1.model._config.defaultProvider, "local-1");
  await assert.rejects(() => h1Cached.doGenerate(), /Blocked remote chat dispatch/i);
  s1Release.resolve();
  await assert.rejects(() => tools1, /toolsEnabled rejected/);
  await preReload1;
  assert.equal(h1.model._config.defaultProvider, "local-1");
  assert.equal(h1.getDurable().defaultProvider, "local-1");
  await assert.rejects(() => h1Cached.doGenerate(), /Blocked remote chat dispatch/i);
  assert.equal(h1RemoteCalls, 0);

  // 2 (Codex R22 P0 #2): Fresh-session removeProvider(localId) before first checkpoint keeps cached remote blocked
  const f2Paused = createDeferred();
  const f2Release = createDeferred();
  const h2 = createUpstreamHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onFetch: async () => {
      f2Paused.resolve();
      await f2Release.promise;
      throw new Error("preflight fetch rejected");
    },
  });
  let h2RemoteCalls = 0;
  const h2RawModel = {
    doGenerate: async () => {
      h2RemoteCalls += 1;
      return { text: "remote" };
    },
  };
  const h2Mgr = { activeProvider: "", _agentConfig: { model: h2RawModel } };
  installZeroEgressProviderRegistryGuard({ createChatModel: () => h2RawModel }, h2.model, () => false, {
    getLiveManagers: () => [h2Mgr],
  });
  const rem2 = h2.model.removeProvider("local-1");
  await f2Paused.promise;
  await assert.rejects(
    () => (h2Mgr._agentConfig.model as { doGenerate: () => Promise<unknown> }).doGenerate(),
    /Blocked remote chat dispatch/i,
  );
  f2Release.resolve();
  await rem2;
  await assert.rejects(
    () => (h2Mgr._agentConfig.model as { doGenerate: () => Promise<unknown> }).doGenerate(),
    /Blocked remote chat dispatch/i,
  );
  assert.equal(h2RemoteCalls, 0);

  // 3 (Codex R22 P0 #3): removeProvider(local1) + immediate setActiveProvider/setActiveCompleterProvider(local2) preserves local2
  const h3 = createUpstreamHarness({
    defaultProvider: "local-1",
    activeCompleterProvider: "local-1",
    useSameProviderForChatAndCompleter: false,
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local 1", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "local-2", name: "Local 2", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
  });
  let h3RemoteCalls = 0;
  const h3RawModel = {
    doGenerate: async () => {
      h3RemoteCalls += 1;
      return { text: "remote" };
    },
  };
  const h3Mgr = { activeProvider: "", _agentConfig: { model: h3RawModel } };
  installZeroEgressProviderRegistryGuard({ createChatModel: () => h3RawModel }, h3.model, () => false, {
    getLiveManagers: () => [h3Mgr],
  });
  await Promise.all([
    h3.model.removeProvider("local-1"),
    h3.model.setActiveProvider("local-2"),
    h3.model.setActiveCompleterProvider("local-2"),
  ]);
  assert.equal(h3.getDurable().defaultProvider, "local-2");
  assert.equal(h3.getDurable().activeCompleterProvider, "local-2");
  assert.ok(!h3.savedDefaults.includes("remote-1"));
  await assert.rejects(
    () => (h3Mgr._agentConfig.model as { doGenerate: () => Promise<unknown> }).doGenerate(),
    /Blocked remote chat dispatch/i,
  );
  assert.equal(h3RemoteCalls, 0);

  // 4 (Codex R22 P0 #4 + Opus R22 P3): Pending remote switch blocks cached completion AND default-following chat manager, then allows sync createChatModel inside stateChanged upon completion
  const s4Paused = createDeferred();
  const s4Release = createDeferred();
  let pauseSwitch4 = false;
  const h4 = createUpstreamHarness({
    defaultProvider: "remote-1",
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (_n, raw) => {
      if (pauseSwitch4 && JSON.parse(raw).defaultProvider === "remote-1") {
        s4Paused.resolve();
        await s4Release.promise;
      }
    },
  });
  let h4ChatCalls = 0;
  let h4CompCalls = 0;
  let h4Barrier = false;
  const h4ProvReg: GuardableProviderRegistryLike = {
    createChatModel: () => ({
      doGenerate: async () => {
        h4ChatCalls += 1;
        return { text: "chat" };
      },
    }),
    createCompletionModel: () => ({
      doGenerate: async () => {
        h4CompCalls += 1;
        return { text: "comp" };
      },
    }),
  };
  const h4Runtime: LocalAiActivationRuntime = {
    setActivationBarrier: (a) => {
      h4Barrier = a;
    },
    isActivationBarrierActive: () => h4Barrier,
    getLiveManagers: () => [{ activeProvider: "" }],
  };
  installZeroEgressProviderRegistryGuard(h4ProvReg, h4.model, () => h4Barrier, h4Runtime);
  const h4Chat = h4ProvReg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
  const h4Comp = h4ProvReg.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
  await activateBrowserLocalInSettings(h4.model, qwenId, h4Runtime);

  let syncCreateOk = false;
  h4.model.stateChanged.connect(() => {
    if (h4.model._config.defaultProvider === "remote-1") {
      syncCreateOk = Boolean(h4ProvReg.createChatModel!("openai", {}));
    }
  });
  pauseSwitch4 = true;
  const switch4 = h4.model.setActiveProvider("remote-1");
  await s4Paused.promise;
  await assert.rejects(() => h4Chat.doGenerate(), /Blocked remote chat dispatch/i);
  await assert.rejects(() => h4Comp.doGenerate(), /Blocked remote completion dispatch/i);
  assert.equal(h4ChatCalls, 0);
  assert.equal(h4CompCalls, 0);
  s4Release.resolve();
  await switch4;
  assert.equal(syncCreateOk, true);
  await h4Chat.doGenerate();
  await h4Comp.doGenerate();
  assert.equal(h4ChatCalls, 1);
  assert.equal(h4CompCalls, 1);

  // 5 (Codex R22 P1 #5): Failed direct duplicate repair cannot be resurrected by dependent direct rename
  const g5 = createDeferred();
  const h5 = createUpstreamHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "Old", provider: "openai", model: "gpt-4", apiKey: "orig" },
      { id: "p1", name: "Dup", provider: "openai", model: "gpt-4", apiKey: "dup" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (n) => {
      if (n === 2) {
        await g5.promise;
        throw new Error("root duplicate repair failed");
      }
    },
  });
  installPluginSettingsDurabilityObserver(h5.model);
  await h5.registry.set(pluginId, "toolsEnabled", true);
  const p5Root = h5.registry.set(pluginId, "providers", [
    { id: "p1", name: "Old", provider: "openai", model: "gpt-4", apiKey: "REJECTED_KEY" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const p5Dep = h5.registry.set(pluginId, "providers", [
    { id: "p1", name: "Renamed", provider: "openai", model: "gpt-4", apiKey: "REJECTED_KEY" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  g5.resolve();
  await assert.rejects(() => p5Root, /root duplicate repair failed/);
  await assert.rejects(() => p5Dep, /rejected duplicate-repair|duplicate durable/i);
  assert.equal((h5.getDurable().providers as LocalModelProviderConfigLike[])[0].apiKey, "orig");
  assert.equal((h5.getDurable().providers as LocalModelProviderConfigLike[]).length, 3);

  // 6 (Codex R22 P1 #6 + superseded pre-upload edit): Upload rotated -> rejected cred edit -> rename with orig key preserves rotated key
  const g6 = createDeferred();
  const h6 = createUpstreamHarness({
    defaultProvider: "local-1",
    initialProviders: [
      { id: "p1", name: "Old", provider: "openai", model: "gpt-4", apiKey: "orig" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (n) => {
      if (n === 2) await g6.promise;
      if (n === 3) throw new Error("direct cred edit rejected");
    },
  });
  installPluginSettingsDurabilityObserver(h6.model);
  await h6.registry.set(pluginId, "toolsEnabled", true);
  const p6Up = h6.registry.upload(
    pluginId,
    JSON.stringify({
      defaultProvider: "local-1",
      providers: [
        { id: "p1", name: "Old", provider: "openai", model: "gpt-4", apiKey: "rotated" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    }),
  );
  const p6Rej = h6.registry.set(pluginId, "providers", [
    { id: "p1", name: "Old", provider: "openai", model: "gpt-4", apiKey: "bad-key" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  const p6Rename = h6.registry.set(pluginId, "providers", [
    { id: "p1", name: "Renamed", provider: "openai", model: "gpt-4", apiKey: "orig" },
    { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
  ]);
  g6.resolve();
  await p6Up;
  await assert.rejects(() => p6Rej, /direct cred edit rejected/);
  await p6Rename;
  assert.equal((h6.getDurable().providers as LocalModelProviderConfigLike[])[0].name, "Renamed");
  assert.equal((h6.getDurable().providers as LocalModelProviderConfigLike[])[0].apiKey, "rotated");

  // 7 (Codex R22 P1 #7): Failed default follow-up after successful removeProvider(localId) retains local lock until durable recovery
  let rejectDef7 = false;
  const h7 = createUpstreamHarness({
    defaultProvider: "remote-1",
    initialProviders: [
      { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ],
    onSave: async (_n, raw) => {
      if (rejectDef7 && JSON.parse(raw).defaultProvider === "remote-1") {
        throw new Error("default fallback rejected");
      }
    },
  });
  let h7RemoteCalls = 0;
  let h7Barrier = false;
  const h7ProvReg: GuardableProviderRegistryLike = {
    createChatModel: () => ({
      doGenerate: async () => {
        h7RemoteCalls += 1;
        return { text: "remote" };
      },
    }),
    createCompletionModel: () => ({
      doGenerate: async () => {
        h7RemoteCalls += 1;
        return { text: "remote" };
      },
    }),
  };
  installZeroEgressProviderRegistryGuard(h7ProvReg, h7.model, () => h7Barrier);
  const h7Chat = h7ProvReg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
  const h7Comp = h7ProvReg.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
  await activateBrowserLocalInSettings(h7.model, qwenId, {
    setActivationBarrier: (a) => {
      h7Barrier = a;
    },
    isActivationBarrierActive: () => h7Barrier,
  });
  rejectDef7 = true;
  await h7.model.removeProvider("local-1");
  assert.equal(h7.getDurable().defaultProvider, "local-1");
  await assert.rejects(() => h7Chat.doGenerate(), /Blocked remote chat dispatch/i);
  await assert.rejects(() => h7Comp.doGenerate(), /Blocked remote completion dispatch/i);
  assert.equal(h7RemoteCalls, 0);

  rejectDef7 = false;
  await h7.model.setActiveProvider("remote-1");
  await h7Chat.doGenerate();
  await h7Comp.doGenerate();
  assert.equal(h7RemoteCalls, 2);
});

test("Wave AH Round 24 regressions: real AgentManager getter, force-transform isolation, drain replacement-fetch epoch guard, failed-fetch local lock, deadlock-free pre-install save, multi-rename rotated credential, absent nested-object rejection stripping, reassigned historical local ID override, and failed-add rejection", async (t) => {
  const pluginId = "@jupyter-ai/jupyternaut-lite:ai-settings";
  const qwenId = BROWSER_LOCAL_MODELS[0];

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (err?: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createUpstreamHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter?: boolean;
    onSave?: (callNum: number, raw: string) => Promise<void>;
    onFetch?: (callNum: number, currentRaw: string) => Promise<string | void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      ...(opts.activeCompleterProvider !== undefined
        ? { activeCompleterProvider: opts.activeCompleterProvider }
        : {}),
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      providers: structuredClone(opts.initialProviders),
    };
    const schema = {
      type: "object",
      properties: {
        defaultProvider: { type: "string", default: "" },
        activeCompleterProvider: { type: "string" },
        useSameProviderForChatAndCompleter: { type: "boolean", default: true },
        toolsEnabled: { type: "boolean", default: true },
        providers: { type: "array", default: [] },
      },
    };
    const plugins: Record<
      string,
      {
        id: string;
        schema: Record<string, unknown>;
        raw: string;
        data: { composite: Record<string, unknown>; user: Record<string, unknown> };
      }
    > = {
      [pluginId]: {
        id: pluginId,
        schema,
        raw: JSON.stringify(durableData, null, 2),
        data: {
          composite: structuredClone(durableData),
          user: structuredClone(durableData),
        },
      },
    };
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _saveQueue = new Map<string, Promise<unknown>>();
    let saveCalls = 0;
    let fetchCalls = 0;

    const model: LocalModelSettingsModelLike & {
      _config: {
        providers: LocalModelProviderConfigLike[];
        defaultProvider: string;
        activeCompleterProvider?: string;
        useSameProviderForChatAndCompleter?: boolean;
      };
      _loadFromSettings: () => void;
      stateChanged: { connect: (fn: () => void) => boolean };
      setActiveProvider: (id: string) => Promise<void>;
    } = {
      _config: {
        providers: plugins[pluginId].data.composite.providers as LocalModelProviderConfigLike[],
        defaultProvider: opts.defaultProvider,
        activeCompleterProvider: opts.activeCompleterProvider,
        useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      },
      get config() {
        return model._config;
      },
      get providers() {
        return model._config.providers;
      },
      _settings: null as unknown as LocalModelSettingsModelLike["_settings"],
      _loadFromSettings() {
        const comp = plugins[pluginId].data.composite;
        model._config = {
          providers: (comp.providers as LocalModelProviderConfigLike[]) ?? [],
          defaultProvider: typeof comp.defaultProvider === "string" ? comp.defaultProvider : "",
          activeCompleterProvider:
            typeof comp.activeCompleterProvider === "string"
              ? comp.activeCompleterProvider
              : undefined,
          useSameProviderForChatAndCompleter:
            typeof comp.useSameProviderForChatAndCompleter === "boolean"
              ? comp.useSameProviderForChatAndCompleter
              : true,
        };
      },
      stateChanged: {
        connect(fn: () => void) {
          stateChangedSlots.push(fn);
          return true;
        },
      },
      async setActiveProvider(id: string) {
        model._config.defaultProvider = id;
        try {
          await rawSettings.set("defaultProvider", id);
        } catch {}
      },
    };

    const emitPluginChanged = (id: string) => {
      model._loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };

    const connector = {
      fetch: async (id: string) => {
        if (id !== pluginId) return undefined;
        fetchCalls += 1;
        const currentRaw = JSON.stringify(durableData, null, 2);
        const overrideRaw = await opts.onFetch?.(fetchCalls, currentRaw);
        return { id: pluginId, raw: overrideRaw ?? currentRaw, schema };
      },
    };

    const registry = {
      plugins,
      _saveQueue,
      connector,
      validator: {
        validateData: (
          target: { raw?: string; data?: { composite?: Record<string, unknown>; user?: Record<string, unknown> } },
          populate = true,
        ) => {
          try {
            const parsed = JSON.parse(String(target.raw ?? "")) as Record<string, unknown>;
            if (populate) {
              target.data = { composite: structuredClone(parsed), user: parsed };
            }
            return null;
          } catch (err) {
            return [{ message: String(err) }];
          }
        },
      },
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      _transform: async (_phase: string, plugin: unknown) => plugin,
      _load: async (data: { id?: string; raw?: string }) => {
        const id = data.id!;
        const parsed = JSON.parse(String(data.raw ?? "{}")) as Record<string, unknown>;
        plugins[id].raw = String(data.raw ?? "{}");
        plugins[id].data = { composite: structuredClone(parsed), user: structuredClone(parsed) };
      },
      load: async (id: string, forceTransform = false) => {
        if (forceTransform) {
          plugins[id].data = { composite: {}, user: {} };
          await registry._load(
            (await registry._transform("fetch", plugins[id])) as { id?: string; raw?: string },
          );
          emitPluginChanged(id);
        }
        return rawSettings;
      },
      reload: async (id: string) => {
        const fetched = await connector.fetch(id);
        await registry._load(
          (await registry._transform("fetch", fetched)) as { id?: string; raw?: string },
        );
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      remove: (id: string, key: string): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        delete parsed[key];
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };

    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          saveCalls += 1;
          await opts.onSave?.(saveCalls, snapshot);
          durableData = JSON.parse(snapshot) as Record<string, unknown>;
          const fetched = await connector.fetch(id);
          await registry._load(
            (await registry._transform("fetch", fetched)) as { id?: string; raw?: string },
          );
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };

    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
      remove: (key: string) => registry.remove(pluginId, key),
    };
    (model as { _settings: unknown })._settings = rawSettings;

    return { model, registry, getDurable: () => structuredClone(durableData) };
  }

  await t.test("P0 #1: default-following AgentManager getter stays blocked during pending remote switch", async () => {
    const paused = createDeferred();
    const release = createDeferred();
    let pauseSwitch = false;
    const h = createUpstreamHarness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      onSave: async (_n, raw) => {
        if (pauseSwitch && JSON.parse(raw).defaultProvider === "remote-1") {
          paused.resolve();
          await release.promise;
        }
      },
    });
    let remoteCalls = 0;
    let barrier = false;
    const mgr = {
      _activeProvider: "",
      get activeProvider() {
        return this._activeProvider || h.model._config.defaultProvider;
      },
      setActiveProvider(id: string) {
        this._activeProvider = id;
      },
    };
    const provReg: GuardableProviderRegistryLike = {
      createChatModel: () => ({
        doGenerate: async () => {
          remoteCalls += 1;
          return { text: "remote" };
        },
      }),
    };
    const runtime: LocalAiActivationRuntime = {
      setActivationBarrier: (a) => {
        barrier = a;
      },
      isActivationBarrierActive: () => barrier,
      getLiveManagers: () => [mgr],
    };
    installZeroEgressProviderRegistryGuard(provReg, h.model, () => barrier, runtime);
    const cached = provReg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    await activateBrowserLocalInSettings(h.model, qwenId, runtime);
    mgr._activeProvider = "";
    pauseSwitch = true;
    const sw = h.model.setActiveProvider("remote-1");
    await paused.promise;
    assert.equal(mgr.activeProvider, "remote-1");
    await assert.rejects(() => cached.doGenerate(), /Blocked remote chat dispatch/i);
    assert.equal(remoteCalls, 0);
    release.resolve();
    await sw;
    await cached.doGenerate();
    assert.equal(remoteCalls, 1);
  });

  await t.test("P0 #2: registry.load(id, true) does not promote uncommitted remote switch into durable checkpoint", async () => {
    const paused = createDeferred();
    const release = createDeferred();
    let pauseRemote = false;
    const h = createUpstreamHarness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      onSave: async (_n, raw) => {
        if (pauseRemote && JSON.parse(raw).defaultProvider === "remote-1") {
          paused.resolve();
          await release.promise;
          throw new Error("remote save rejected");
        }
      },
    });
    let remoteCalls = 0;
    let barrier = false;
    const provReg: GuardableProviderRegistryLike = {
      createChatModel: () => ({
        doGenerate: async () => {
          remoteCalls += 1;
          return { text: "chat" };
        },
      }),
      createCompletionModel: () => ({
        doGenerate: async () => {
          remoteCalls += 1;
          return { text: "comp" };
        },
      }),
    };
    installZeroEgressProviderRegistryGuard(provReg, h.model, () => barrier);
    const chat = provReg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    const comp = provReg.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    await activateBrowserLocalInSettings(h.model, qwenId, {
      setActivationBarrier: (a) => {
        barrier = a;
      },
      isActivationBarrierActive: () => barrier,
    });
    pauseRemote = true;
    const saveP = h.registry.set(pluginId, "defaultProvider", "remote-1");
    await paused.promise;
    await h.registry.load(pluginId, true);
    await assert.rejects(() => chat.doGenerate(), /Blocked remote chat dispatch/i);
    await assert.rejects(() => comp.doGenerate(), /Blocked remote completion dispatch/i);
    release.resolve();
    await assert.rejects(() => saveP, /remote save rejected/);
    assert.equal(h.model._config.defaultProvider, "local-1");
    await assert.rejects(() => chat.doGenerate(), /Blocked remote chat dispatch/i);
    await assert.rejects(() => comp.doGenerate(), /Blocked remote completion dispatch/i);
    assert.equal(remoteCalls, 0);
  });

  await t.test("P0 #3: stale replacement fetch outliving unmanaged-save drain and activation is discarded", async () => {
    const prePaused = createDeferred();
    const preRelease = createDeferred();
    const unmPaused = createDeferred();
    const unmRelease = createDeferred();
    const replPaused = createDeferred();
    const replRelease = createDeferred();
    let stage = "pre";
    const h = createUpstreamHarness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      onFetch: async (n, raw) => {
        if (n === 1) {
          const snap = raw;
          prePaused.resolve();
          await preRelease.promise;
          return snap;
        }
        if (stage === "capture-repl") {
          stage = "captured";
          const snap = raw;
          replPaused.resolve();
          await replRelease.promise;
          return snap;
        }
        return raw;
      },
      onSave: async (n) => {
        if (n === 1) {
          unmPaused.resolve();
          await unmRelease.promise;
        }
      },
    });
    const preReloadP = h.registry.reload(pluginId);
    await prePaused.promise;
    const unmSaveP = h.registry.set(pluginId, "toolsEnabled", false);
    await unmPaused.promise;
    let remoteCalls = 0;
    let barrier = false;
    const compCalledIds: string[] = [];
    const provReg: GuardableProviderRegistryLike = {
      createChatModel: () => ({
        doGenerate: async () => {
          remoteCalls += 1;
          return { text: "remote" };
        },
      }),
      createCompletionModel: (id) => {
        compCalledIds.push(id);
        return {
          doGenerate: async () => {
            if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteCalls += 1;
            return { text: id };
          },
        };
      },
    };
    installZeroEgressProviderRegistryGuard(provReg, h.model, () => barrier);
    // Unobserved pre-install save in flight fails closed until verified settlement.
    assert.throws(() => provReg.createChatModel!("openai", {}), /Blocked/);
    assert.equal(provReg.createCompletionModel!("openai", {}), null);
    const actP = activateBrowserLocalInSettings(h.model, qwenId, {
      setActivationBarrier: (a) => {
        barrier = a;
      },
      isActivationBarrierActive: () => barrier,
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    stage = "capture-repl";
    preRelease.resolve();
    await replPaused.promise;
    unmRelease.resolve();
    await unmSaveP;
    await actP;
    replRelease.resolve();
    await preReloadP;
    assert.equal(h.model._config.defaultProvider, "local-1");
    assert.equal(h.getDurable().defaultProvider, "local-1");
    assert.throws(() => provReg.createChatModel!("openai", {}), /Blocked/);
    provReg.createCompletionModel!("openai", {});
    assert.deepEqual(compCalledIds, [BROWSER_LOCAL_PROVIDER_ID]);
    await h.registry.set(pluginId, "toolsEnabled", true);
    assert.equal(h.getDurable().defaultProvider, "local-1");
    assert.equal(remoteCalls, 0);
  });

  await t.test("P0 #4: successful Local save with failed post-save fetch keeps remote chat & completion blocked", async () => {
    let failNextFetch = false;
    const h = createUpstreamHarness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      onFetch: async (_n, raw) => {
        if (failNextFetch) {
          failNextFetch = false;
          throw new Error("post-save fetch failed");
        }
        return raw;
      },
    });
    let remoteCalls = 0;
    const provReg: GuardableProviderRegistryLike = {
      createChatModel: () => ({
        doGenerate: async () => {
          remoteCalls += 1;
          return { text: "remote" };
        },
      }),
      createCompletionModel: () => ({
        doGenerate: async () => {
          remoteCalls += 1;
          return { text: "remote" };
        },
      }),
    };
    installZeroEgressProviderRegistryGuard(provReg, h.model, () => false);
    const chat = provReg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    const comp = provReg.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    await h.registry.set(pluginId, "toolsEnabled", true);
    failNextFetch = true;
    await h.model.setActiveProvider("local-1");
    assert.equal(h.getDurable().defaultProvider, "local-1");
    await assert.rejects(() => chat.doGenerate(), /Blocked remote chat dispatch/i);
    await assert.rejects(() => comp.doGenerate(), /Blocked remote completion dispatch/i);
    assert.equal(remoteCalls, 0);
    await h.registry.reload(pluginId);
    assert.equal(h.model._config.defaultProvider, "local-1");
    await h.model.setActiveProvider("remote-1");
    await chat.doGenerate();
    await comp.doGenerate();
    assert.equal(remoteCalls, 2);
  });

  await t.test("P1 #5: pre-install save paused in post-save fetch never deadlocks managed write across microtask timings", async () => {
    for (let turns = 0; turns <= 6; turns++) {
      const paused = createDeferred();
      const release = createDeferred();
      const h = createUpstreamHarness({
        defaultProvider: "local-1",
        initialProviders: [
          { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        ],
        onFetch: async (n, raw) => {
          if (n === 1) {
            paused.resolve();
            await release.promise;
          }
          return raw;
        },
      });
      const preSaveP = h.registry.set(pluginId, "toolsEnabled", false);
      await paused.promise;
      installPluginSettingsDurabilityObserver(h.model);
      release.resolve();
      for (let i = 0; i < turns; i++) await Promise.resolve();
      const managedP = h.registry.set(pluginId, "toolsEnabled", true);
      const timeout = new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error(`Deadlock at turns=${turns}`)), 500),
      );
      await Promise.race([Promise.all([preSaveP, managedP]), timeout]);
      assert.equal(h.getDurable().toolsEnabled, true);
    }
  });

  await t.test("P1 #6, P1 #7, P2 #8, P2 #9: second rename preserves rotated key, absent nested object strips rejected field, reassigned local ID allows remote override, and failed add rejects dependent add", async () => {
    // P1 #6
    const g6 = createDeferred();
    const h6 = createUpstreamHarness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "p1", name: "Old", provider: "openai", model: "gpt-4", apiKey: "orig" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      onSave: async (n) => {
        if (n === 2) await g6.promise;
        if (n === 3) throw new Error("bad cred rejected");
      },
    });
    installPluginSettingsDurabilityObserver(h6.model);
    await h6.registry.set(pluginId, "toolsEnabled", true);
    const p6a = h6.registry.upload(
      pluginId,
      JSON.stringify({
        defaultProvider: "local-1",
        providers: [
          { id: "p1", name: "Old", provider: "openai", model: "gpt-4", apiKey: "rotated" },
          { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        ],
      }),
    );
    const p6b = h6.registry.set(pluginId, "providers", [
      { id: "p1", name: "Old", provider: "openai", model: "gpt-4", apiKey: "bad" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ]);
    const p6c = h6.registry.set(pluginId, "providers", [
      { id: "p1", name: "R1", provider: "openai", model: "gpt-4", apiKey: "bad" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ]);
    const p6d = h6.registry.set(pluginId, "providers", [
      { id: "p1", name: "R2", provider: "openai", model: "gpt-4", apiKey: "orig" },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ]);
    g6.resolve();
    await p6a;
    await assert.rejects(() => p6b, /bad cred rejected/);
    await p6c;
    await p6d;
    assert.equal((h6.getDurable().providers as LocalModelProviderConfigLike[])[0].name, "R2");
    assert.equal((h6.getDurable().providers as LocalModelProviderConfigLike[])[0].apiKey, "rotated");

    // P1 #7
    const g7 = createDeferred();
    const h7 = createUpstreamHarness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "p1", name: "Old", provider: "openai", model: "gpt-4" },
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      onSave: async (n) => {
        if (n === 2) {
          await g7.promise;
          throw new Error("nested auth rejected");
        }
      },
    });
    installPluginSettingsDurabilityObserver(h7.model);
    await h7.registry.set(pluginId, "toolsEnabled", true);
    const p7a = h7.registry.set(pluginId, "providers", [
      { id: "p1", name: "Old", provider: "openai", model: "gpt-4", headers: { Authorization: "rejected" } },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ]);
    const p7b = h7.registry.set(pluginId, "providers", [
      { id: "p1", name: "Old", provider: "openai", model: "gpt-4", headers: { Authorization: "rejected", Other: "new" } },
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
    ]);
    g7.resolve();
    await assert.rejects(() => p7a, /nested auth rejected/);
    await p7b;
    assert.deepEqual(
      (h7.getDurable().providers as Array<{ headers?: Record<string, string> }>)[0].headers,
      { Other: "new" },
    );

    // P2 #8
    const h8 = createUpstreamHarness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local 1", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "local-2", name: "Local 2", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
    });
    let h8Calls = 0;
    const h8Reg: GuardableProviderRegistryLike = {
      createChatModel: () => ({
        doGenerate: async () => {
          h8Calls += 1;
          return { text: "remote" };
        },
      }),
    };
    const h8Mgr = {
      _activeProvider: "local-2",
      get activeProvider() {
        return this._activeProvider || h8.model._config.defaultProvider;
      },
    };
    installZeroEgressProviderRegistryGuard(h8Reg, h8.model, () => false, {
      getLiveManagers: () => [h8Mgr],
    });
    await h8.registry.set(pluginId, "providers", [
      { id: "local-1", name: "Local 1", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "local-2", name: "OpenAI", provider: "openai", model: "gpt-4" },
    ]);
    const h8Model = h8Reg.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    await h8Model.doGenerate();
    assert.equal(h8Calls, 1);

    // P2 #9
    const g9 = createDeferred();
    const h9 = createUpstreamHarness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      onSave: async (n) => {
        if (n === 2) {
          await g9.promise;
          throw new Error("first add rejected");
        }
      },
    });
    installPluginSettingsDurabilityObserver(h9.model);
    await h9.registry.set(pluginId, "toolsEnabled", true);
    const p9a = h9.registry.set(pluginId, "providers", [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "x", name: "X", provider: "openai", model: "gpt-4", apiKey: "bad" },
    ]);
    const p9b = h9.registry.set(pluginId, "providers", [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "x", name: "X", provider: "openai", model: "gpt-4", apiKey: "corrected" },
    ]);
    g9.resolve();
    await assert.rejects(() => p9a, /first add rejected/);
    await assert.rejects(() => p9b, /earlier concurrent addition with the same ID failed/);
    await h9.registry.set(pluginId, "providers", [
      { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      { id: "x", name: "X", provider: "openai", model: "gpt-4", apiKey: "corrected" },
    ]);
    assert.equal(
      (h9.getDurable().providers as LocalModelProviderConfigLike[]).find((p) => p.id === "x")?.apiKey,
      "corrected",
    );
  });
});

test("Wave AH Round 25 regressions: new AgentManager during paused Local->Remote switch, in-flight & pre-install Local/decouple/conversion locks, rejected unmanaged drain epoch, serialized load(id,true), 3-write nested merge-vs-set, 2nd pre-upload rename & add, and unrelated toolsEnabled non-blocking", async (t) => {
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createFaithfulHarness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter?: boolean;
    onSave?: (callNum: number, raw: string, commit: () => void) => Promise<void>;
    onFetch?: (callNum: number, currentRaw: string) => Promise<string | void>;
    onTransform?: (phase: string, plugin: { id: string; raw: string; data?: unknown }) => Promise<void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      ...(opts.activeCompleterProvider !== undefined
        ? { activeCompleterProvider: opts.activeCompleterProvider }
        : {}),
    };
    let saveCalls = 0;
    let fetchCalls = 0;
    const schema = { type: "object", properties: {} };
    const plugins: Record<
      string,
      {
        id: string;
        raw: string;
        schema: Record<string, unknown>;
        data: { composite: Record<string, unknown>; user: Record<string, unknown> };
      }
    > = {
      [pluginId]: {
        id: pluginId,
        raw: JSON.stringify(durableData, null, 2),
        schema,
        data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
      },
    };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _config: {
      defaultProvider: string;
      activeCompleterProvider: string | undefined;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
      useSameProviderForChatAndCompleter: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      activeCompleterProvider: opts.activeCompleterProvider,
      providers: plugins[pluginId].data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
    };
    const _loadFromSettings = () => {
      const comp = plugins[pluginId].data.composite;
      _config.defaultProvider = String(comp.defaultProvider ?? "");
      _config.activeCompleterProvider =
        typeof comp.activeCompleterProvider === "string" ? comp.activeCompleterProvider : undefined;
      _config.providers = (comp.providers ?? []) as LocalModelProviderConfigLike[];
      _config.toolsEnabled = comp.toolsEnabled !== false;
      _config.useSameProviderForChatAndCompleter = comp.useSameProviderForChatAndCompleter !== false;
    };
    const emitPluginChanged = (id: string) => {
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };

    const connector = {
      fetch: async (id: string) => {
        fetchCalls += 1;
        const currentRaw = JSON.stringify(durableData, null, 2);
        const overrideRaw = await opts.onFetch?.(fetchCalls, currentRaw);
        return { id, raw: overrideRaw ?? currentRaw, schema };
      },
    };

    const registry = {
      plugins,
      _saveQueue,
      connector,
      validator: {
        validateData: (
          target: { raw?: string; data?: { composite?: Record<string, unknown>; user?: Record<string, unknown> } },
          populate = true,
        ) => {
          try {
            const parsed = JSON.parse(String(target.raw ?? "")) as Record<string, unknown>;
            if (populate) {
              target.data = { composite: structuredClone(parsed), user: parsed };
            }
            return null;
          } catch (err) {
            return [{ message: String(err) }];
          }
        },
      },
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      _transform: async (phase: string, plugin: { id: string; raw: string; data?: unknown }) => {
        await opts.onTransform?.(phase, plugin);
        return plugin;
      },
      // Upstream-faithful `_load`: replaces `plugins[id]` with the transformed payload object.
      _load: async (data: { id?: string; raw?: string; data?: unknown }) => {
        const id = data.id!;
        const parsed = JSON.parse(String(data.raw ?? "{}")) as Record<string, unknown>;
        const nextPlugin = data as (typeof plugins)[string];
        nextPlugin.id = id;
        nextPlugin.raw = String(data.raw ?? "{}");
        nextPlugin.schema = schema;
        nextPlugin.data = { composite: structuredClone(parsed), user: structuredClone(parsed) };
        plugins[id] = nextPlugin;
      },
      load: async (id: string, forceTransform = false) => {
        if (forceTransform) {
          plugins[id].data = { composite: {}, user: {} };
          await registry._load(
            (await registry._transform("fetch", plugins[id])) as { id?: string; raw?: string },
          );
          emitPluginChanged(id);
        }
        return rawSettings;
      },
      reload: async (id: string) => {
        const fetched = await connector.fetch(id);
        await registry._load(
          (await registry._transform("fetch", fetched)) as { id?: string; raw?: string },
        );
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      remove: (id: string, key: string): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        delete parsed[key];
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };

    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          saveCalls += 1;
          const commit = () => {
            durableData = JSON.parse(snapshot) as Record<string, unknown>;
          };
          if (opts.onSave) {
            await opts.onSave(saveCalls, snapshot, commit);
          } else {
            commit();
          }
          const fetched = await connector.fetch(id);
          await registry._load(
            (await registry._transform("fetch", fetched)) as { id?: string; raw?: string },
          );
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };

    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
      remove: (key: string) => registry.remove(pluginId, key),
    };

    const model = {
      _config,
      _settings: rawSettings,
      _loadFromSettings,
      stateChanged: {
        connect: (fn: () => void) => {
          stateChangedSlots.push(fn);
          return true;
        },
      },
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      getCompleterProvider: () => {
        const id =
          _config.useSameProviderForChatAndCompleter === false
            ? _config.activeCompleterProvider
            : _config.defaultProvider;
        return _config.providers.find((p) => p.id === id);
      },
      setActiveProvider: async (id: string) => {
        _config.defaultProvider = id;
        try {
          await rawSettings.set("defaultProvider", id);
        } catch {}
      },
    } as LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
      setActiveProvider: (id: string) => Promise<void>;
    };

    return { model, registry, getDurable: () => structuredClone(durableData) };
  }

  await t.test("P0 #1: new AgentManager copying optimistic defaultProvider during paused/failed Local->Remote switch stays blocked", async () => {
    const saveGate = createDeferred();
    let failSwitch = false;
    const h = createFaithfulHarness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async (_n, _raw, commit) => {
        if (failSwitch) {
          await saveGate.promise;
          throw new Error("save failed");
        }
        commit();
      },
    });
    const liveManagers: Array<{ _activeProvider: string; readonly activeProvider: string }> = [];
    const provReg: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(provReg, h.model, () => false, {
      getLiveManagers: () => liveManagers,
    });
    await h.registry.reload(pluginId);

    failSwitch = true;
    const switchP = h.model.setActiveProvider("remote-1");
    // Simulate real Jupyternaut AgentManager constructor copying `settingsModel.config.defaultProvider`
    const newMgr = {
      _activeProvider: h.model.config?.defaultProvider ?? "",
      get activeProvider() {
        return this._activeProvider || h.model._config.defaultProvider;
      },
    };
    liveManagers.push(newMgr);
    assert.equal(newMgr._activeProvider, "remote-1");
    assert.throws(() => provReg.createChatModel!("openai", {}), /Blocked/);

    saveGate.resolve();
    await switchP;
    assert.equal(newMgr._activeProvider, "");
    assert.throws(() => provReg.createChatModel!("openai", {}), /Blocked/);

    // Subsequent explicit per-chat remote override succeeds
    newMgr._activeProvider = "remote-1";
    assert.ok(provReg.createChatModel!("openai", {}));
  });

  await t.test("P0 #2, #3, #7 + Opus P3: in-flight post-save fetch locks Local, decouple-to-local/empty, and providers conversion (even with live remote manager)", async () => {
    // 2a: Remote -> Local paused in post-save fetch WITH a pre-existing remote AgentManager
    const fetchGate2 = createDeferred();
    let pauseFetch2 = false;
    const h2 = createFaithfulHarness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onFetch: async (_n, raw) => {
        if (pauseFetch2) {
          await fetchGate2.promise;
          throw new Error("fetch failed");
        }
        return raw;
      },
    });
    const preExistingRemoteMgr = {
      _activeProvider: "remote-1",
      get activeProvider() {
        return this._activeProvider || h2.model._config.defaultProvider;
      },
    };
    const provReg2: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
      createCompletionModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(provReg2, h2.model, () => false, {
      getLiveManagers: () => [preExistingRemoteMgr],
    });
    await h2.registry.reload(pluginId);
    const cachedComp2 = provReg2.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };

    pauseFetch2 = true;
    const p2 = h2.registry.set(pluginId, "defaultProvider", "local-1").catch(() => "rejected");
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.equal(h2.getDurable().defaultProvider, "local-1");
    assert.throws(() => provReg2.createChatModel!("openai", {}), /uncertain/);
    await assert.rejects(() => cachedComp2.doGenerate(), /uncertain/);
    fetchGate2.resolve();
    await p2;
    assert.throws(() => provReg2.createChatModel!("openai", {}), /uncertain/);
    await assert.rejects(() => cachedComp2.doGenerate(), /uncertain/);

    // 3: useSameProviderForChatAndCompleter=false with separate Local OR empty completer
    for (const compId of ["local-1", undefined]) {
      const fetchGate3 = createDeferred();
      let pauseFetch3 = false;
      const h3 = createFaithfulHarness({
        defaultProvider: "remote-1",
        activeCompleterProvider: compId,
        useSameProviderForChatAndCompleter: true,
        initialProviders: [
          { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        ],
        onFetch: async (_n, raw) => {
          if (pauseFetch3) {
            await fetchGate3.promise;
            throw new Error("fetch failed");
          }
          return raw;
        },
      });
      const provReg3: GuardableProviderRegistryLike = {
        createCompletionModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
      };
      installZeroEgressProviderRegistryGuard(provReg3, h3.model, () => false);
      await h3.registry.reload(pluginId);
      const cachedComp3 = provReg3.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      pauseFetch3 = true;
      const p3 = h3.registry.set(pluginId, "useSameProviderForChatAndCompleter", false).catch(() => "rejected");
      for (let i = 0; i < 6; i++) await Promise.resolve();
      await assert.rejects(() => cachedComp3.doGenerate(), /uncertain/);
      fetchGate3.resolve();
      await p3;
      await assert.rejects(() => cachedComp3.doGenerate(), /uncertain/);
    }

    // 7: providers write converts durable defaultProvider p1 to Local while optimistic defaultProvider is p2
    const fetchGate7 = createDeferred();
    let pauseFetch7 = false;
    const h7 = createFaithfulHarness({
      defaultProvider: "p1",
      initialProviders: [
        { id: "p1", name: "P1", provider: "openai", model: "gpt-4" },
        { id: "p2", name: "P2", provider: "openai", model: "gpt-4" },
      ],
      onFetch: async (_n, raw) => {
        if (pauseFetch7) {
          await fetchGate7.promise;
          throw new Error("fetch failed");
        }
        return raw;
      },
    });
    const provReg7: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(provReg7, h7.model, () => false);
    await h7.registry.reload(pluginId);
    h7.model._config.defaultProvider = "p2";
    pauseFetch7 = true;
    const p7 = h7.registry
      .set(pluginId, "providers", [
        { id: "p1", name: "P1", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "p2", name: "P2", provider: "openai", model: "gpt-4" },
      ])
      .catch(() => "rejected");
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.throws(() => provReg7.createChatModel!("openai", {}), /uncertain/);
    fetchGate7.resolve();
    await p7;
    assert.throws(() => provReg7.createChatModel!("openai", {}), /uncertain/);
  });

  await t.test("P0 #4, #5, #6 + Opus P2: pre-install Local routing save locks, unrelated toolsEnabled failure does not lock, rejected unmanaged drain discards stale replacement fetch, and serialized load(id,true)", async () => {
    // 4 + Opus P2: pre-install Local routing save locks while unrelated toolsEnabled failure does not
    const fetchGate4 = createDeferred();
    const h4 = createFaithfulHarness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onFetch: async () => {
        await fetchGate4.promise;
        throw new Error("fetch failed");
      },
    });
    const pre4 = h4.registry.set(pluginId, "defaultProvider", "local-1").catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    const provReg4: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(provReg4, h4.model, () => false);
    assert.throws(() => provReg4.createChatModel!("openai", {}), /uncertain/);
    fetchGate4.resolve();
    await pre4;
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.throws(() => provReg4.createChatModel!("openai", {}), /uncertain/);

    // Opus P2: pre-install toolsEnabled failure does NOT spuriously lock remote chat
    const saveGateOpus = createDeferred();
    const hOpus = createFaithfulHarness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async () => {
        await saveGateOpus.promise;
        throw new Error("toolsEnabled failed");
      },
    });
    const preTools = hOpus.registry.set(pluginId, "toolsEnabled", false).catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    const provRegOpus: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
      createCompletionModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(provRegOpus, hOpus.model, () => false);
    saveGateOpus.resolve();
    await preTools;
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.ok(provRegOpus.createChatModel!("openai", {}));
    assert.ok(provRegOpus.createCompletionModel!("openai", {}));

    // 5: rejected unmanaged save increments committedLoadEpoch and discards stale replacement fetch
    const preReloadGate = createDeferred();
    const unmSaveGate = createDeferred();
    const replFetchGate = createDeferred();
    const h5 = createFaithfulHarness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onFetch: async (n, raw) => {
        if (n === 1) {
          await preReloadGate.promise;
          return JSON.stringify({
            defaultProvider: "remote-1",
            providers: [
              { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
              { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
            ],
          });
        }
        if (n === 2) {
          await replFetchGate.promise;
          return JSON.stringify({
            defaultProvider: "remote-1",
            providers: [
              { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
              { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
            ],
          });
        }
        return raw;
      },
      onSave: async (_n, _raw, commit) => {
        await unmSaveGate.promise;
        commit();
        throw new Error("unmanaged save failed after commit");
      },
    });
    const preRel5 = h5.registry.reload(pluginId).catch(() => {});
    const preSave5 = h5.registry.set(pluginId, "defaultProvider", "local-1").catch(() => {});
    for (let i = 0; i < 4; i++) await Promise.resolve();
    installPluginSettingsDurabilityObserver(h5.model);
    const managedRel5 = h5.registry.reload(pluginId).catch(() => {});
    for (let i = 0; i < 4; i++) await Promise.resolve();
    preReloadGate.resolve();
    for (let i = 0; i < 4; i++) await Promise.resolve();
    unmSaveGate.resolve();
    await preSave5;
    await managedRel5;
    assert.equal(h5.model._config.defaultProvider, "local-1");
    replFetchGate.resolve();
    await preRel5;
    assert.equal(h5.model._config.defaultProvider, "local-1");

    // 6: registry.load(id, true) serialized behind recovery reload(id) never corrupts verified checkpoint
    const relGate6 = createDeferred();
    const h6 = createFaithfulHarness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onFetch: async (_n, raw) => {
        await relGate6.promise;
        return raw;
      },
    });
    const provReg6: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(provReg6, h6.model, () => false);
    h6.registry.plugins[pluginId].raw = JSON.stringify({
      defaultProvider: "remote-1",
      providers: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
    });
    const relP6 = h6.registry.reload(pluginId);
    const loadP6 = h6.registry.load(pluginId, true);
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.throws(() => provReg6.createChatModel!("openai", {}), /Blocked/);
    relGate6.resolve();
    await Promise.all([relP6, loadP6]);
    assert.equal(h6.model._config.defaultProvider, "local-1");
    assert.throws(() => provReg6.createChatModel!("openai", {}), /Blocked/);
  });

  await t.test("P1 #8 (Opus P1), P1 #9, P2 #10: 3-write nested merge-vs-set strips rejected credentials, 2nd concurrent rename after pre-upload edit/add preserves rotated key", async () => {
    // P1 #8 + Opus P1: 3-write nested object merge vs set
    const g8 = createDeferred();
    const baseP = { id: "p1", name: "P1", provider: "openai", model: "gpt-4" };
    const h8 = createFaithfulHarness({
      defaultProvider: "p1",
      initialProviders: [baseP],
      onSave: async (n, _raw, commit) => {
        if (n === 1) {
          await g8.promise;
          throw new Error("w1 rejected");
        }
        commit();
      },
    });
    installPluginSettingsDurabilityObserver(h8.model);
    await h8.registry.reload(pluginId);
    const w8a = h8.registry
      .set(pluginId, "providers", [{ ...baseP, options: { apiKey: "leaked", b: 2 } }])
      .catch(() => "failed");
    const w8b = h8.registry.set(pluginId, "providers", [
      { ...baseP, options: { apiKey: "leaked", b: 2, c: 3 } },
    ]);
    const w8c = h8.registry.set(pluginId, "providers", [
      { ...baseP, options: { apiKey: "leaked", b: 2, c: 3, d: 4 } },
    ]);
    g8.resolve();
    assert.equal(await w8a, "failed");
    await w8b;
    await w8c;
    assert.deepEqual(
      (h8.getDurable().providers as Array<{ options?: Record<string, unknown> }>)[0].options,
      { c: 3, d: 4 },
    );

    // P1 #9: 2nd concurrent rename after pre-upload edit + upload preserves rotated key
    const g9 = createDeferred();
    const p1Init = { id: "p1", name: "Orig", provider: "openai", model: "gpt-4", apiKey: "init" };
    const h9 = createFaithfulHarness({
      defaultProvider: "p1",
      initialProviders: [p1Init],
      onSave: async (n, _raw, commit) => {
        if (n === 1) await g9.promise;
        commit();
      },
    });
    installPluginSettingsDurabilityObserver(h9.model);
    await h9.registry.reload(pluginId);
    const w9a = h9.registry.set(pluginId, "providers", [{ ...p1Init, apiKey: "old-edit" }]);
    const w9b = h9.registry.upload(
      pluginId,
      JSON.stringify({ defaultProvider: "p1", providers: [{ ...p1Init, apiKey: "rotated" }] }),
    );
    const w9c = h9.registry.set(pluginId, "providers", [
      { ...p1Init, apiKey: "old-edit", name: "Rename 1" },
    ]);
    const w9d = h9.registry.set(pluginId, "providers", [
      { ...p1Init, apiKey: "old-edit", name: "Rename 2" },
    ]);
    g9.resolve();
    await Promise.all([w9a, w9b, w9c, w9d]);
    const p9Saved = (h9.getDurable().providers as LocalModelProviderConfigLike[])[0];
    assert.equal(p9Saved.name, "Rename 2");
    assert.equal(p9Saved.apiKey, "rotated");

    // P2 #10: concurrent rename after pre-upload addProvider + upload succeeds and preserves rotated key
    const g10 = createDeferred();
    const pRem = { id: "rem", name: "Rem", provider: "openai", model: "gpt-4" };
    const pNew = { id: "p-new", name: "Init", provider: "openai", model: "gpt-4", apiKey: "old" };
    const h10 = createFaithfulHarness({
      defaultProvider: "rem",
      initialProviders: [pRem],
      onSave: async (n, _raw, commit) => {
        if (n === 1) await g10.promise;
        commit();
      },
    });
    installPluginSettingsDurabilityObserver(h10.model);
    await h10.registry.reload(pluginId);
    const w10a = h10.registry.set(pluginId, "providers", [pRem, pNew]);
    const w10b = h10.registry.upload(
      pluginId,
      JSON.stringify({
        defaultProvider: "rem",
        providers: [pRem, { ...pNew, apiKey: "rotated" }],
      }),
    );
    const w10c = h10.registry.set(pluginId, "providers", [pRem, { ...pNew, name: "Renamed" }]);
    g10.resolve();
    await Promise.all([w10a, w10b, w10c]);
    const p10Saved = (h10.getDurable().providers as LocalModelProviderConfigLike[]).find(
      (p) => p.id === "p-new",
    );
    assert.equal(p10Saved?.name, "Renamed");
    assert.equal(p10Saved?.apiKey, "rotated");
  });
});

test("Wave AH Round 26 regressions: pre-load runtime registration, non-blank forceTransform, internalLoadChain recovery race, Remote->Local->Remote pre-install lock, unmanaged lock retention across older reload, unverified preflight restore, upload/unmanaged inherited managers, dangling completer locks, nested header merge, forceTransform updateProvider, and direct-write explicit override preservation", async (t) => {
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createR26Harness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter?: boolean;
    deferSettingsAttach?: boolean;
    onSave?: (callNum: number, raw: string, commit: () => void) => Promise<void>;
    onFetch?: (callNum: number, currentRaw: string) => Promise<string | void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      ...(opts.activeCompleterProvider !== undefined
        ? { activeCompleterProvider: opts.activeCompleterProvider }
        : {}),
    };
    let saveCalls = 0;
    let fetchCalls = 0;
    const schema = { type: "object", properties: {} };
    const plugins: Record<
      string,
      {
        id: string;
        raw: string;
        schema: Record<string, unknown>;
        data: { composite: Record<string, unknown>; user: Record<string, unknown> };
      }
    > = {
      [pluginId]: {
        id: pluginId,
        raw: JSON.stringify(durableData, null, 2),
        schema,
        data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
      },
    };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _config: {
      defaultProvider: string;
      activeCompleterProvider: string | undefined;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
      useSameProviderForChatAndCompleter: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      activeCompleterProvider: opts.activeCompleterProvider,
      providers: plugins[pluginId].data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
    };
    const _loadFromSettings = () => {
      const comp = plugins[pluginId].data.composite;
      _config.defaultProvider = String(comp.defaultProvider ?? "");
      _config.activeCompleterProvider =
        typeof comp.activeCompleterProvider === "string" ? comp.activeCompleterProvider : undefined;
      _config.providers = (comp.providers ?? []) as LocalModelProviderConfigLike[];
      _config.toolsEnabled = comp.toolsEnabled !== false;
      _config.useSameProviderForChatAndCompleter = comp.useSameProviderForChatAndCompleter !== false;
    };
    const emitPluginChanged = (id: string) => {
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };

    const connector = {
      save: async (_id: string, raw: string) => {
        saveCalls += 1;
        const commit = () => {
          durableData = JSON.parse(raw) as Record<string, unknown>;
        };
        if (opts.onSave) {
          await opts.onSave(saveCalls, raw, commit);
        } else {
          commit();
        }
      },
      fetch: async (id: string) => {
        fetchCalls += 1;
        const currentRaw = JSON.stringify(durableData, null, 2);
        const overrideRaw = await opts.onFetch?.(fetchCalls, currentRaw);
        return { id, raw: overrideRaw ?? currentRaw, schema };
      },
    };

    const registry = {
      plugins,
      _saveQueue,
      connector,
      validator: {
        validateData: (
          target: { raw?: string; data?: { composite?: Record<string, unknown>; user?: Record<string, unknown> } },
          populate = true,
        ) => {
          try {
            const parsed = JSON.parse(String(target.raw ?? "")) as Record<string, unknown>;
            if (populate) {
              target.data = { composite: structuredClone(parsed), user: parsed };
            }
            return null;
          } catch (err) {
            return [{ message: String(err) }];
          }
        },
      },
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      _transform: async (_phase: string, plugin: { id: string; raw: string; data?: unknown }) => {
        await Promise.resolve();
        return plugin;
      },
      _load: async (data: { id?: string; raw?: string; data?: unknown }) => {
        await Promise.resolve();
        const id = data.id!;
        const parsed = JSON.parse(String(data.raw ?? "{}")) as Record<string, unknown>;
        const nextPlugin = data as (typeof plugins)[string];
        nextPlugin.id = id;
        nextPlugin.raw = String(data.raw ?? "{}");
        nextPlugin.schema = schema;
        nextPlugin.data = { composite: structuredClone(parsed), user: structuredClone(parsed) };
        plugins[id] = nextPlugin;
      },
      load: async (id: string, forceTransform = false) => {
        if (forceTransform) {
          plugins[id].data = { composite: {}, user: {} };
          await registry._load(
            (await registry._transform("fetch", plugins[id])) as { id?: string; raw?: string },
          );
          emitPluginChanged(id);
        }
        return rawSettings;
      },
      reload: async (id: string) => {
        const fetched = await connector.fetch(id);
        await registry._load(
          (await registry._transform("fetch", fetched)) as { id?: string; raw?: string },
        );
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      remove: (id: string, key: string): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        delete parsed[key];
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };

    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          await connector.save(id, snapshot);
          // Match upstream SettingRegistry._save: skip fetch when another save is queued behind us.
          if (_saveQueue.get(id) !== queued) {
            return;
          }
          const fetched = await connector.fetch(id);
          await registry._load(
            (await registry._transform("fetch", fetched)) as { id?: string; raw?: string },
          );
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };

    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
      remove: (key: string) => registry.remove(pluginId, key),
    };

    const model = {
      _config,
      _settings: opts.deferSettingsAttach ? null : rawSettings,
      _loadFromSettings,
      stateChanged: {
        connect: (fn: () => void) => {
          stateChangedSlots.push(fn);
          return true;
        },
      },
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      getCompleterProvider: () => {
        const id =
          _config.useSameProviderForChatAndCompleter === false
            ? _config.activeCompleterProvider
            : _config.defaultProvider;
        return _config.providers.find((p) => p.id === id);
      },
      updateProvider: async (id: string, updated: LocalModelProviderConfigLike) => {
        const idx = _config.providers.findIndex((p) => p.id === id);
        if (idx === -1) return;
        _config.providers[idx] = { ...updated, id };
        try {
          await rawSettings.set("providers", _config.providers);
        } catch {}
      },
      setActiveProvider: async (id: string) => {
        _config.defaultProvider = id;
        try {
          await rawSettings.set("defaultProvider", id);
        } catch {}
      },
    } as LocalModelSettingsModelLike & {
      _config: typeof _config;
      _settings: unknown;
      _loadFromSettings: () => void;
      updateProvider: (id: string, updated: LocalModelProviderConfigLike) => Promise<void>;
      setActiveProvider: (id: string) => Promise<void>;
    };

    const attachSettings = () => {
      model._settings = rawSettings;
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
    };

    return { model, registry, attachSettings, getDurable: () => structuredClone(durableData) };
  }

  await t.test("Opus P0 #1, Codex P0 #4, P0 #5, P2 #9: pre-load guard install, failed initial preflight restore, upload/unmanaged inherited managers, and explicit override preservation", async () => {
    // Opus P0 #1: guard installed while _settings === null still clears inherited manager on failed switch
    const g1 = createDeferred();
    let failSave1 = false;
    const h1 = createR26Harness({
      defaultProvider: "local-1",
      deferSettingsAttach: true,
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async (_n, _raw, commit) => {
        if (failSave1) {
          await g1.promise;
          throw new Error("save rejected");
        }
        commit();
      },
    });
    const mgrs1: Array<{ _activeProvider: string; readonly activeProvider: string }> = [];
    const reg1: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg1, h1.model, () => false, {
      getLiveManagers: () => mgrs1,
    });
    h1.attachSettings();
    failSave1 = true;
    const sw1 = h1.model.setActiveProvider("remote-1");
    const m1 = {
      _activeProvider: h1.model.config?.defaultProvider ?? "",
      get activeProvider() {
        return this._activeProvider || h1.model._config.defaultProvider;
      },
    };
    mgrs1.push(m1);
    assert.equal(m1._activeProvider, "remote-1");
    assert.throws(() => reg1.createChatModel!("openai", {}), /Blocked/);
    g1.resolve();
    await sw1;
    assert.equal(m1._activeProvider, "");
    assert.throws(() => reg1.createChatModel!("openai", {}), /Blocked/);

    // Codex P0 #4: failed initial preflight reload restores _config.defaultProvider back to Local
    const h4 = createR26Harness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onFetch: async () => {
        throw new Error("preflight fetch failed");
      },
    });
    const reg4: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg4, h4.model, () => false);
    await h4.model.setActiveProvider("remote-1");
    assert.equal(h4.model._config.defaultProvider, "local-1");
    assert.throws(() => reg4.createChatModel!("openai", {}), /Blocked/);

    // Codex P0 #5 + P2 #9: paused upload + load(id, true) clears inherited manager after reload(Local), while explicit override during paused direct write survives
    const g5 = createDeferred();
    const h5 = createR26Harness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async () => {
        await g5.promise;
        throw new Error("upload rejected");
      },
    });
    const mgrs5: Array<{ _activeProvider: string; readonly activeProvider: string }> = [];
    const reg5: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg5, h5.model, () => false, {
      getLiveManagers: () => mgrs5,
    });
    await h5.registry.reload(pluginId);
    const up5 = h5.registry
      .upload(
        pluginId,
        JSON.stringify({
          defaultProvider: "remote-1",
          providers: [
            { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
          ],
        }),
      )
      .catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    await h5.registry.load(pluginId, true);
    const inheritedMgr = {
      _activeProvider: h5.model.config?.defaultProvider ?? "",
      get activeProvider() {
        return this._activeProvider || h5.model._config.defaultProvider;
      },
    };
    mgrs5.push(inheritedMgr);
    assert.equal(inheritedMgr._activeProvider, "remote-1");
    assert.throws(() => reg5.createChatModel!("openai", {}), /Blocked/);
    g5.resolve();
    await up5;
    await h5.registry.reload(pluginId);
    assert.equal(inheritedMgr._activeProvider, "");
    assert.throws(() => reg5.createChatModel!("openai", {}), /Blocked/);

    // P2 #9: explicit override during direct registry.set survives rejection
    const g9 = createDeferred();
    const h9 = createR26Harness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async () => {
        await g9.promise;
        throw new Error("direct rejected");
      },
    });
    const mgrs9: Array<{ _activeProvider: string; readonly activeProvider: string }> = [];
    const reg9: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg9, h9.model, () => false, {
      getLiveManagers: () => mgrs9,
    });
    await h9.registry.reload(pluginId);
    const dir9 = h9.registry.set(pluginId, "defaultProvider", "remote-1").catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    const explicitMgr = {
      _activeProvider: "remote-1",
      get activeProvider() {
        return this._activeProvider || h9.model._config.defaultProvider;
      },
    };
    mgrs9.push(explicitMgr);
    g9.resolve();
    await dir9;
    assert.equal(explicitMgr._activeProvider, "remote-1");
    assert.ok(reg9.createChatModel!("openai", {}));
  });

  await t.test("Opus P2 #2 + Codex P0 #1, #2, #3, #6: non-blank forceTransform, microtask recovery race, Remote->Local->Remote pre-install saves, older reload lock retention, and dangling completers", async () => {
    // Opus P2 #2: pluginChanged slot calling load(id, true) on unmanaged save settlement never leaves data blank
    const gOpus2 = createDeferred();
    const hOpus2 = createR26Harness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      onSave: async (_n, _raw, commit) => {
        await gOpus2.promise;
        commit();
      },
    });
    const preTools = hOpus2.registry.set(pluginId, "toolsEnabled", false);
    for (let i = 0; i < 4; i++) await Promise.resolve();
    installPluginSettingsDurabilityObserver(hOpus2.model);
    let flOpus2: Promise<unknown> | undefined;
    hOpus2.registry.pluginChanged.connect((_s, id) => {
      if (id === pluginId && !flOpus2) {
        flOpus2 = hOpus2.registry.load(pluginId, true);
      }
    });
    gOpus2.resolve();
    await preTools;
    await flOpus2;
    assert.ok(Object.keys(hOpus2.registry.plugins[pluginId].data.composite).length > 0);
    assert.equal(isBrowserLocalActiveInSettings(hOpus2.model), true);

    // Codex P0 #1: load(id, true) started 0..6 microtasks after releasing recovery reload fetch never overwrites Local
    for (let mt = 0; mt <= 6; mt++) {
      let failPre = true;
      const relGate = createDeferred();
      let gated = false;
      const h1 = createR26Harness({
        defaultProvider: "local-1",
        initialProviders: [
          { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        ],
        onSave: async (_n, _raw, commit) => {
          if (failPre) {
            failPre = false;
            throw new Error("pre failed");
          }
          commit();
        },
        onFetch: async (_n, raw) => {
          if (!gated) {
            gated = true;
            await relGate.promise;
          }
          return raw;
        },
      });
      await h1.registry.set(pluginId, "defaultProvider", "remote-1").catch(() => {});
      installPluginSettingsDurabilityObserver(h1.model);
      const rP = h1.registry.reload(pluginId);
      for (let i = 0; i < 4; i++) await Promise.resolve();
      relGate.resolve();
      for (let k = 0; k < mt; k++) await Promise.resolve();
      const lP = h1.registry.load(pluginId, true);
      await Promise.all([rP, lP]);
      assert.equal(h1.model._config.defaultProvider, "local-1");
      await h1.registry.set(pluginId, "toolsEnabled", false);
      assert.equal(h1.getDurable().defaultProvider, "local-1");
    }

    // Codex P0 #2: Two pre-install saves Remote -> Local -> Remote (1st commits, 2nd fails) stay locked
    const g2a = createDeferred();
    const g2b = createDeferred();
    const h2 = createR26Harness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async (n, _raw, commit) => {
        if (n === 1) {
          await g2a.promise;
          commit();
          return;
        }
        await g2b.promise;
        throw new Error("s2 failed");
      },
    });
    const s2a = h2.registry.set(pluginId, "defaultProvider", "local-1");
    const s2b = h2.registry.set(pluginId, "defaultProvider", "remote-1").catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    const reg2: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
      createCompletionModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg2, h2.model, () => false);
    assert.throws(() => reg2.createChatModel!("openai", {}), /uncertain/);
    assert.equal(reg2.createCompletionModel!("openai", {}), null);
    g2a.resolve();
    await s2a;
    g2b.resolve();
    await s2b;
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assert.throws(() => reg2.createChatModel!("openai", {}), /uncertain/);

    // Codex P0 #3: older reload completing while unmanaged Local save is still outstanding does not release locks
    const g3Rel = createDeferred();
    const g3Save = createDeferred();
    const g3PostFetch = createDeferred();
    const h3 = createR26Harness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onFetch: async (n, raw) => {
        if (n === 1) {
          await g3Rel.promise;
          return raw;
        }
        if (n === 2) return raw;
        await g3PostFetch.promise;
        throw new Error("post fetch failed");
      },
      onSave: async (_n, _raw, commit) => {
        await g3Save.promise;
        commit();
      },
    });
    const r3 = h3.registry.reload(pluginId);
    const s3 = h3.registry.set(pluginId, "defaultProvider", "local-1").catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    const reg3: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg3, h3.model, () => false);
    g3Rel.resolve();
    await r3;
    assert.throws(() => reg3.createChatModel!("openai", {}), /uncertain/);
    g3Save.resolve();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.throws(() => reg3.createChatModel!("openai", {}), /uncertain/);
    g3PostFetch.resolve();
    await s3;
    assert.throws(() => reg3.createChatModel!("openai", {}), /uncertain/);

    // Codex P0 #6: dangling defaultProvider, activeCompleterProvider, and shared routing with empty/nonexistent default
    for (const [init, key, val] of [
      [{ defaultProvider: "remote-1", useSameProviderForChatAndCompleter: true }, "defaultProvider", "ghost"],
      [{ defaultProvider: "remote-1", activeCompleterProvider: "remote-1", useSameProviderForChatAndCompleter: false }, "activeCompleterProvider", "ghost"],
      [{ defaultProvider: "", activeCompleterProvider: "remote-1", useSameProviderForChatAndCompleter: false }, "useSameProviderForChatAndCompleter", true],
      [{ defaultProvider: "ghost", activeCompleterProvider: "remote-1", useSameProviderForChatAndCompleter: false }, "useSameProviderForChatAndCompleter", true],
    ] as const) {
      const fg = createDeferred();
      let pauseF = false;
      const h6 = createR26Harness({
        ...init,
        initialProviders: [{ id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" }],
        onFetch: async (_n, raw) => {
          if (pauseF) {
            await fg.promise;
            throw new Error("fetch failed");
          }
          return raw;
        },
      });
      const reg6: GuardableProviderRegistryLike = {
        createCompletionModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
      };
      installZeroEgressProviderRegistryGuard(reg6, h6.model, () => false);
      await h6.registry.reload(pluginId);
      const comp6 = reg6.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      pauseF = true;
      const p6 = h6.registry.set(pluginId, key, val).catch(() => "rejected");
      for (let i = 0; i < 6; i++) await Promise.resolve();
      await assert.rejects(() => comp6.doGenerate(), /uncertain/);
      fg.resolve();
      await p6;
      await assert.rejects(() => comp6.doGenerate(), /uncertain/);
    }
  });

  await t.test("Codex P1 #7 & P1 #8: nested header merge preserves uploaded keys, and forceTransform + updateProvider does not resurrect rejected direct edit", async () => {
    // P1 #7
    for (const failW1 of [false, true]) {
      const g7 = createDeferred();
      const baseP = { id: "p1", name: "P1", provider: "openai", model: "gpt-4" };
      const h7 = createR26Harness({
        defaultProvider: "p1",
        initialProviders: [baseP],
        onSave: async (n, _raw, commit) => {
          if (n === 1) {
            await g7.promise;
            if (failW1) throw new Error("w1 rejected");
          }
          commit();
        },
      });
      installPluginSettingsDurabilityObserver(h7.model);
      await h7.registry.reload(pluginId);
      const w7a = h7.registry
        .set(pluginId, "providers", [{ ...baseP, headers: { A: "old" } }])
        .catch(() => "failed");
      const w7b = h7.registry.upload(
        pluginId,
        JSON.stringify({
          defaultProvider: "p1",
          providers: [{ ...baseP, headers: { A: "rotated", B: "keep" } }],
        }),
      );
      const w7c = h7.registry.set(pluginId, "providers", [
        { ...baseP, headers: { A: "old", C: "independent" } },
      ]);
      g7.resolve();
      await Promise.all([w7a, w7b, w7c]);
      assert.deepEqual(
        (h7.getDurable().providers as Array<{ headers?: Record<string, string> }>)[0].headers,
        { A: "rotated", B: "keep", C: "independent" },
      );
    }

    // P1 #8
    const g8 = createDeferred();
    const p8Init = { id: "p1", name: "Orig", provider: "openai", model: "gpt-4", apiKey: "orig-key" };
    const h8 = createR26Harness({
      defaultProvider: "p1",
      initialProviders: [p8Init],
      onSave: async (n, _raw, commit) => {
        if (n === 1) {
          await g8.promise;
          throw new Error("direct key rejected");
        }
        commit();
      },
    });
    installPluginSettingsDurabilityObserver(h8.model);
    await h8.registry.reload(pluginId);
    const w8a = h8.registry
      .set(pluginId, "providers", [{ ...p8Init, apiKey: "rejected-key" }])
      .catch(() => "failed");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    await h8.registry.load(pluginId, true);
    const cur8 = h8.model.providers![0];
    assert.equal(cur8.apiKey, "rejected-key");
    const w8b = h8.model.updateProvider("p1", { ...cur8, name: "Renamed" });
    g8.resolve();
    assert.equal(await w8a, "failed");
    await w8b;
    const saved8 = (h8.getDurable().providers as LocalModelProviderConfigLike[])[0];
    assert.equal(saved8.name, "Renamed");
    assert.equal(saved8.apiKey, "orig-key");
  });
});

test("Wave AH Round 27 regressions: serialized replacement-fetch epoch recheck, hidden pre-install Local + Remote+toolsEnabled lock vs single toolsEnabled unlock, sync stateChanged forceTransform block, pre-install load(id,true) inherited managers, rollback baseline invalidation, independent header merge, pluginChanged load(id,true) & guard install unlock, and factory explicit override preservation", async (t) => {
  const qwenId = BROWSER_LOCAL_MODELS[0];
  const pluginId = "@jupyter-ai/jupyternaut-lite:settings-model";

  function createDeferred() {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function createR27Harness(opts: {
    initialProviders: LocalModelProviderConfigLike[];
    defaultProvider: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter?: boolean;
    onSave?: (callNum: number, raw: string, commit: () => void) => Promise<void>;
    onFetch?: (callNum: number, currentRaw: string) => Promise<string | void>;
  }) {
    let durableData: Record<string, unknown> = {
      defaultProvider: opts.defaultProvider,
      providers: structuredClone(opts.initialProviders),
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
      ...(opts.activeCompleterProvider !== undefined
        ? { activeCompleterProvider: opts.activeCompleterProvider }
        : {}),
    };
    let saveCalls = 0;
    let fetchCalls = 0;
    const schema = { type: "object", properties: {} };
    const plugins: Record<
      string,
      {
        id: string;
        raw: string;
        schema: Record<string, unknown>;
        data: { composite: Record<string, unknown>; user: Record<string, unknown> };
      }
    > = {
      [pluginId]: {
        id: pluginId,
        raw: JSON.stringify(durableData, null, 2),
        schema,
        data: { composite: structuredClone(durableData), user: structuredClone(durableData) },
      },
    };
    const _saveQueue = new Map<string, Promise<unknown>>();
    const pluginChangedSlots: Array<(sender: unknown, id: string) => void> = [];
    const stateChangedSlots: Array<() => void> = [];
    const _config: {
      defaultProvider: string;
      activeCompleterProvider: string | undefined;
      providers: LocalModelProviderConfigLike[];
      toolsEnabled: boolean;
      useSameProviderForChatAndCompleter: boolean;
    } = {
      defaultProvider: opts.defaultProvider,
      activeCompleterProvider: opts.activeCompleterProvider,
      providers: plugins[pluginId].data.composite.providers as LocalModelProviderConfigLike[],
      toolsEnabled: true,
      useSameProviderForChatAndCompleter: opts.useSameProviderForChatAndCompleter ?? true,
    };
    const _loadFromSettings = () => {
      const comp = plugins[pluginId].data.composite;
      _config.defaultProvider = String(comp.defaultProvider ?? "");
      _config.activeCompleterProvider =
        typeof comp.activeCompleterProvider === "string" ? comp.activeCompleterProvider : undefined;
      _config.providers = (comp.providers ?? []) as LocalModelProviderConfigLike[];
      _config.toolsEnabled = comp.toolsEnabled !== false;
      _config.useSameProviderForChatAndCompleter = comp.useSameProviderForChatAndCompleter !== false;
    };
    const emitPluginChanged = (id: string) => {
      _loadFromSettings();
      for (const fn of [...stateChangedSlots]) fn();
      for (const slot of [...pluginChangedSlots]) slot(registry, id);
    };

    const connector = {
      save: async (_id: string, raw: string) => {
        saveCalls += 1;
        const commit = () => {
          durableData = JSON.parse(raw) as Record<string, unknown>;
        };
        if (opts.onSave) {
          await opts.onSave(saveCalls, raw, commit);
        } else {
          commit();
        }
      },
      fetch: async (id: string) => {
        fetchCalls += 1;
        const currentRaw = JSON.stringify(durableData, null, 2);
        const overrideRaw = await opts.onFetch?.(fetchCalls, currentRaw);
        return { id, raw: overrideRaw ?? currentRaw, schema };
      },
    };

    const registry = {
      plugins,
      _saveQueue,
      connector,
      validator: {
        validateData: (
          target: { raw?: string; data?: { composite?: Record<string, unknown>; user?: Record<string, unknown> } },
          populate = true,
        ) => {
          try {
            const parsed = JSON.parse(String(target.raw ?? "")) as Record<string, unknown>;
            if (populate) {
              target.data = { composite: structuredClone(parsed), user: parsed };
            }
            return null;
          } catch (err) {
            return [{ message: String(err) }];
          }
        },
      },
      pluginChanged: {
        connect: (slot: (sender: unknown, id: string) => void) => {
          pluginChangedSlots.push(slot);
          return true;
        },
      },
      _transform: async (_phase: string, plugin: { id: string; raw: string; data?: unknown }) => {
        await Promise.resolve();
        return plugin;
      },
      _load: async (data: { id?: string; raw?: string; data?: unknown }) => {
        await Promise.resolve();
        const id = data.id!;
        const parsed = JSON.parse(String(data.raw ?? "{}")) as Record<string, unknown>;
        const nextPlugin = data as (typeof plugins)[string];
        nextPlugin.id = id;
        nextPlugin.raw = String(data.raw ?? "{}");
        nextPlugin.schema = schema;
        nextPlugin.data = { composite: structuredClone(parsed), user: structuredClone(parsed) };
        plugins[id] = nextPlugin;
      },
      load: async (id: string, forceTransform = false) => {
        if (forceTransform) {
          plugins[id].data = { composite: {}, user: {} };
          await registry._load(
            (await registry._transform("fetch", plugins[id])) as { id?: string; raw?: string },
          );
          emitPluginChanged(id);
        }
        return rawSettings;
      },
      reload: async (id: string) => {
        const fetched = await connector.fetch(id);
        await registry._load(
          (await registry._transform("fetch", fetched)) as { id?: string; raw?: string },
        );
        emitPluginChanged(id);
        return { dispose: () => {} };
      },
      set: (id: string, key: string, value: unknown): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        parsed[key] = structuredClone(value);
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      remove: (id: string, key: string): Promise<void> => {
        const parsed = JSON.parse(plugins[id].raw) as Record<string, unknown>;
        delete parsed[key];
        plugins[id].raw = JSON.stringify(parsed, null, 2);
        return commitRaw(id, plugins[id].raw);
      },
      upload: (id: string, raw: string): Promise<void> => {
        plugins[id].raw = raw;
        return commitRaw(id, raw);
      },
    };

    const commitRaw = (id: string, snapshot: string): Promise<void> => {
      const prev = _saveQueue.get(id) ?? Promise.resolve();
      const queued: Promise<void> = prev
        .catch(() => {})
        .then(async () => {
          await connector.save(id, snapshot);
          if (_saveQueue.get(id) !== queued) {
            return;
          }
          const fetched = await connector.fetch(id);
          await registry._load(
            (await registry._transform("fetch", fetched)) as { id?: string; raw?: string },
          );
          emitPluginChanged(id);
        });
      _saveQueue.set(id, queued);
      return queued.finally(() => {
        if (_saveQueue.get(id) === queued) _saveQueue.delete(id);
      });
    };

    const rawSettings = {
      id: pluginId,
      registry,
      get plugin() {
        return plugins[pluginId];
      },
      get composite() {
        return plugins[pluginId].data.composite;
      },
      set: (key: string, value: unknown) => registry.set(pluginId, key, value),
      remove: (key: string) => registry.remove(pluginId, key),
    };

    const model = {
      _config,
      _settings: rawSettings,
      _loadFromSettings,
      stateChanged: {
        connect: (fn: () => void) => {
          stateChangedSlots.push(fn);
          return true;
        },
      },
      get config() {
        return { ..._config };
      },
      get providers() {
        return [..._config.providers];
      },
      getCompleterProvider: () => {
        const id =
          _config.useSameProviderForChatAndCompleter === false
            ? _config.activeCompleterProvider
            : _config.defaultProvider;
        return _config.providers.find((p) => p.id === id);
      },
      updateProvider: async (id: string, updated: LocalModelProviderConfigLike) => {
        const idx = _config.providers.findIndex((p) => p.id === id);
        if (idx === -1) return;
        _config.providers[idx] = { ...updated, id };
        try {
          await rawSettings.set("providers", _config.providers);
        } catch {}
      },
      setActiveProvider: async (id: string) => {
        _config.defaultProvider = id;
        try {
          await rawSettings.set("defaultProvider", id);
        } catch {}
      },
    } as LocalModelSettingsModelLike & {
      _config: typeof _config;
      _loadFromSettings: () => void;
      stateChanged: { connect: (fn: () => void) => boolean };
      updateProvider: (id: string, updated: LocalModelProviderConfigLike) => Promise<void>;
      setActiveProvider: (id: string) => Promise<void>;
    };

    return { model, registry, getDurable: () => structuredClone(durableData) };
  }

  await t.test("Codex P0 #1 & #2 + Opus R24 P2: replacement-fetch recheck inside internalLoadChain, hidden Local + Remote+toolsEnabled lock, and single toolsEnabled rejection unlock", async () => {
    // P0 #1: microtask sweep 0..6
    for (let mt = 0; mt <= 6; mt++) {
      const preRelG = createDeferred();
      const saveG = createDeferred();
      const replG = createDeferred();
      const h1 = createR27Harness({
        defaultProvider: "remote-1",
        initialProviders: [
          { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        ],
        onFetch: async (n, raw) => {
          if (n === 1) {
            await preRelG.promise;
            return JSON.stringify({
              defaultProvider: "remote-1",
              providers: [
                { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
                { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
              ],
            });
          }
          if (n === 2) {
            await replG.promise;
            return JSON.stringify({
              defaultProvider: "remote-1",
              providers: [
                { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
                { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
              ],
            });
          }
          return raw;
        },
        onSave: async (_n, _raw, commit) => {
          await saveG.promise;
          commit();
        },
      });
      const pr = h1.registry.reload(pluginId).catch(() => {});
      const ps = h1.registry.set(pluginId, "defaultProvider", "local-1");
      for (let i = 0; i < 4; i++) await Promise.resolve();
      const reg1: GuardableProviderRegistryLike = {
        createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
        createCompletionModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
      };
      installZeroEgressProviderRegistryGuard(reg1, h1.model, () => false);
      preRelG.resolve();
      for (let i = 0; i < 4; i++) await Promise.resolve();
      saveG.resolve();
      for (let k = 0; k < mt; k++) await Promise.resolve();
      replG.resolve();
      await Promise.all([pr, ps]);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      assert.equal(h1.model._config.defaultProvider, "local-1");
      assert.throws(() => reg1.createChatModel!("openai", {}), /Blocked/);
    }

    // P0 #2: Local save + (Remote + toolsEnabled) upload -> 1st commits, 2nd fails -> stays locked
    const g2a = createDeferred();
    const g2b = createDeferred();
    const h2 = createR27Harness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async (n, _raw, commit) => {
        if (n === 1) {
          await g2a.promise;
          commit();
          return;
        }
        await g2b.promise;
        throw new Error("upload rejected");
      },
    });
    const s2a = h2.registry.set(pluginId, "defaultProvider", "local-1");
    const s2b = h2.registry
      .upload(
        pluginId,
        JSON.stringify({
          defaultProvider: "remote-1",
          toolsEnabled: false,
          providers: [
            { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
          ],
        }),
      )
      .catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    const reg2: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
      createCompletionModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg2, h2.model, () => false);
    g2a.resolve();
    await s2a;
    g2b.resolve();
    await s2b;
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.throws(() => reg2.createChatModel!("openai", {}), /uncertain/);
    assert.equal(reg2.createCompletionModel!("openai", {}), null);

    // Opus R24 P2: single rejected toolsEnabled unlocks cleanly via read-only durable probe
    const g2c = createDeferred();
    const h2c = createR27Harness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async () => {
        await g2c.promise;
        throw new Error("toolsEnabled rejected");
      },
    });
    const pt = h2c.registry.set(pluginId, "toolsEnabled", false).catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    const reg2c: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg2c, h2c.model, () => false);
    g2c.resolve();
    await pt;
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.ok(reg2c.createChatModel!("openai", {}));
  });

  await t.test("Codex P0 #3, #4, P1 #5, #6, P2 #7, #8 + Opus R26 P2: sync stateChanged guard, pre-install load(id,true) managers, rollback baseline clear, independent header merge, pluginChanged unlocks, and factory explicit override", async () => {
    // P0 #3: manager created inside stateChanged during load(id,true) is immediately blocked
    const g3 = createDeferred();
    const h3 = createR27Harness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async () => {
        await g3.promise;
        throw new Error("save failed");
      },
    });
    const mgrs3: Array<{ _activeProvider: string; readonly activeProvider: string }> = [];
    const reg3: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg3, h3.model, () => false, {
      getLiveManagers: () => mgrs3,
    });
    await h3.registry.reload(pluginId);
    const d3 = h3.registry.set(pluginId, "defaultProvider", "remote-1").catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    let syncBlocked = false;
    let m3: { _activeProvider: string; readonly activeProvider: string } | undefined;
    h3.model.stateChanged.connect(() => {
      if (!m3 && h3.model.config?.defaultProvider === "remote-1") {
        m3 = {
          _activeProvider: "remote-1",
          get activeProvider() {
            return this._activeProvider || h3.model._config.defaultProvider;
          },
        };
        mgrs3.push(m3);
        try {
          reg3.createChatModel!("openai", {});
        } catch {
          syncBlocked = true;
        }
      }
    });
    await h3.registry.load(pluginId, true);
    assert.equal(syncBlocked, true);
    g3.resolve();
    await d3;
    await h3.registry.reload(pluginId);
    assert.equal(m3?._activeProvider, "");

    // P0 #4: pre-install load(id, true) during unmanaged setActiveProvider("remote-1") clears inherited manager
    const g4 = createDeferred();
    let fail4 = true;
    const h4 = createR27Harness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async (_n, _raw, commit) => {
        if (fail4) {
          await g4.promise;
          throw new Error("unmanaged failed");
        }
        commit();
      },
    });
    const sw4 = h4.model.setActiveProvider("remote-1");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    await h4.registry.load(pluginId, true);
    const m4 = {
      _activeProvider: h4.model.config?.defaultProvider ?? "",
      get activeProvider() {
        return this._activeProvider || h4.model._config.defaultProvider;
      },
    };
    const reg4: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg4, h4.model, () => false, {
      getLiveManagers: () => [m4],
    });
    g4.resolve();
    await sw4;
    fail4 = false;
    await h4.registry.reload(pluginId);
    assert.equal(m4._activeProvider, "");
    assert.throws(() => reg4.createChatModel!("openai", {}), /Blocked/);

    // P1 #5: rollback invalidates forceTransformProvidersBaseline so explicit retry persists
    const g5 = createDeferred();
    const p5 = { id: "p1", name: "Orig", provider: "openai", model: "gpt-4", apiKey: "orig" };
    const h5 = createR27Harness({
      defaultProvider: "p1",
      initialProviders: [p5],
      onSave: async (n, _raw, commit) => {
        if (n === 1) {
          await g5.promise;
          throw new Error("rejected");
        }
        commit();
      },
    });
    installPluginSettingsDurabilityObserver(h5.model);
    await h5.registry.reload(pluginId);
    const w5a = h5.registry
      .set(pluginId, "providers", [{ ...p5, apiKey: "retry-val" }])
      .catch(() => "failed");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    await h5.registry.load(pluginId, true);
    g5.resolve();
    assert.equal(await w5a, "failed");
    await h5.model.updateProvider("p1", { ...h5.model.providers![0], apiKey: "retry-val" });
    assert.equal((h5.getDurable().providers as LocalModelProviderConfigLike[])[0].apiKey, "retry-val");

    // P1 #6: concurrent upload adding {A, B} + independent edit adding {C}
    const g6 = createDeferred();
    const p6 = { id: "p1", name: "P1", provider: "openai", model: "gpt-4" };
    const h6 = createR27Harness({
      defaultProvider: "p1",
      initialProviders: [p6],
      onSave: async (n, _raw, commit) => {
        if (n === 1) await g6.promise;
        commit();
      },
    });
    installPluginSettingsDurabilityObserver(h6.model);
    await h6.registry.reload(pluginId);
    const up6 = h6.registry.upload(
      pluginId,
      JSON.stringify({ defaultProvider: "p1", providers: [{ ...p6, headers: { A: "rot", B: "keep" } }] }),
    );
    const ed6 = h6.registry.set(pluginId, "providers", [{ ...p6, headers: { C: "new" } }]);
    g6.resolve();
    await Promise.all([up6, ed6]);
    assert.deepEqual(
      (h6.getDurable().providers as Array<{ headers?: Record<string, string> }>)[0].headers,
      { A: "rot", B: "keep", C: "new" },
    );

    // P2 #7 + Opus R26 P2: pluginChanged load(id,true) on unmanaged switch & guard install inside stateChanged
    for (const target of ["remote-1", "local-1"]) {
      const start = target === "remote-1" ? "local-1" : "remote-1";
      const g7 = createDeferred();
      const h7 = createR27Harness({
        defaultProvider: start,
        initialProviders: [
          { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
        ],
        onSave: async (_n, _raw, commit) => {
          await g7.promise;
          commit();
        },
      });
      const pre7 = h7.registry.set(pluginId, "defaultProvider", target);
      for (let i = 0; i < 4; i++) await Promise.resolve();
      const reg7: GuardableProviderRegistryLike = {
        createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
      };
      installZeroEgressProviderRegistryGuard(reg7, h7.model, () => false);
      let fl7: Promise<unknown> | undefined;
      h7.registry.pluginChanged.connect((_s, id) => {
        if (id === pluginId && !fl7) fl7 = h7.registry.load(pluginId, true);
      });
      g7.resolve();
      await pre7;
      await fl7;
      for (let i = 0; i < 6; i++) await Promise.resolve();
      if (target === "remote-1") {
        assert.ok(reg7.createChatModel!("openai", {}));
      } else {
        assert.equal(isBrowserLocalActiveInSettings(h7.model), true);
      }
    }

    const hOp = createR27Harness({
      defaultProvider: "remote-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
    });
    const regOp: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    let installedOp = false;
    hOp.model.stateChanged.connect(() => {
      if (!installedOp && hOp.model._config.toolsEnabled === false) {
        installedOp = true;
        installZeroEgressProviderRegistryGuard(regOp, hOp.model, () => false);
      }
    });
    await hOp.registry.set(pluginId, "toolsEnabled", false);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert.equal(installedOp, true);
    assert.ok(regOp.createChatModel!("openai", {}));

    // P2 #8: factory.createAgent({ activeProvider: "remote-1" }) preserved across force-transformed direct write rejection
    const g8 = createDeferred();
    const h8 = createR27Harness({
      defaultProvider: "local-1",
      initialProviders: [
        { id: "local-1", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "remote-1", name: "Remote", provider: "openai", model: "gpt-4" },
      ],
      onSave: async () => {
        await g8.promise;
        throw new Error("direct failed");
      },
    });
    const fakeManagers: Array<{ _activeProvider: string; readonly activeProvider: string }> = [];
    const fakeFactory = {
      _agentManagers: fakeManagers,
      createAgent: (opts?: { activeProvider?: string }) => {
        const m = {
          _activeProvider: opts?.activeProvider ?? h8.model.config?.defaultProvider ?? "",
          get activeProvider() {
            return this._activeProvider || h8.model._config.defaultProvider;
          },
          _createModel: async () => ({}),
          _buildRuntimeTools: () => ({}),
          _rebuildAgent: () => {},
          initializeAgent: async () => {},
        };
        fakeManagers.push(m);
        return m;
      },
    };
    installZeroEgressFactoryGuard(fakeFactory as never, {
      getLocalTool: () => undefined,
    });
    const reg8: GuardableProviderRegistryLike = {
      createChatModel: () => ({ doGenerate: async () => ({ text: "remote" }) }),
    };
    installZeroEgressProviderRegistryGuard(reg8, h8.model, () => false, {
      getLiveManagers: () => fakeManagers,
    });
    await h8.registry.reload(pluginId);
    const d8 = h8.registry.set(pluginId, "defaultProvider", "remote-1").catch(() => "rejected");
    for (let i = 0; i < 4; i++) await Promise.resolve();
    await h8.registry.load(pluginId, true);
    const explicitM = fakeFactory.createAgent({ activeProvider: "remote-1" });
    g8.resolve();
    await d8;
    await h8.registry.reload(pluginId);
    assert.equal(explicitM._activeProvider, "remote-1");
    assert.ok(reg8.createChatModel!("openai", {}));
  });
});

test("Wave AH Round 28 regressions (real SettingRegistry 4.6.7 + Jupyternaut 0.22.0): hidden pre-install Local commits, startup durable verification (both directions), independent chat/completer probe release, combined pluginChanged install+load(id,true), pre-existing manager explicit overrides, and empty-object merge", async (t) => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const jupNodeModules = path.join(repoRoot, "jupyter/node_modules");
  const json5MjsUrl = pathToFileURL(path.join(jupNodeModules, "json5/dist/index.mjs")).href;
  const vdomUrl = pathToFileURL(
    path.join(jupNodeModules, "@jupyterlab/ui-components/lib/components/vdom.js"),
  ).href;
  const jupPackagesPrefix = pathToFileURL(jupNodeModules).href;

  const savedGlobals = {
    hasElement: "Element" in globalThis,
    Element: (globalThis as Record<string, unknown>).Element,
    hasDragEvent: "DragEvent" in globalThis,
    DragEvent: (globalThis as Record<string, unknown>).DragEvent,
    hasDocument: "document" in globalThis,
    document: (globalThis as Record<string, unknown>).document,
  };
  if (!savedGlobals.hasElement) {
    (globalThis as Record<string, unknown>).Element = class {};
  }
  if (!savedGlobals.hasDragEvent) {
    (globalThis as Record<string, unknown>).DragEvent = class {};
  }
  if (!savedGlobals.hasDocument) {
    (globalThis as Record<string, unknown>).document = {
      createElement: () => ({
        style: {},
        setAttribute() {},
        appendChild() {},
        classList: { add() {}, remove() {} },
      }),
      head: { appendChild() {} },
    };
  }

  let hooksHandle: { deregister?: () => void } | undefined;
  let SettingRegistryCtor: new (opts: { connector: unknown }) => {
    set: (id: string, key: string, value: unknown) => Promise<void>;
    upload: (id: string, raw: string) => Promise<void>;
    load: (id: string, forceTransform?: boolean) => Promise<unknown>;
    reload: (id: string) => Promise<unknown>;
    pluginChanged: { connect: (fn: (sender: unknown, id: string) => void) => void };
  };
  let json5Parse: (src: string) => unknown;
  let AISettingsModelCtor: new (opts: { settingRegistry: unknown }) => LocalModelSettingsModelLike & {
    _settings: unknown;
  };
  let AgentManagerFactoryCtor: new (opts: Record<string, unknown>) => {
    _agentManagers: Array<{
      _activeProvider: string;
      readonly activeProvider: string;
      setActiveProvider: (id: string) => void;
      initializeAgent: () => Promise<void>;
      generateResponse: (msg: string) => Promise<unknown>;
    }>;
    createAgent: (opts: Record<string, unknown>) => {
      _activeProvider: string;
      readonly activeProvider: string;
      setActiveProvider: (id: string) => void;
      initializeAgent: () => Promise<void>;
      generateResponse: (msg: string) => Promise<unknown>;
    };
  };
  let AICompletionProviderCtor: new (opts: Record<string, unknown>) => GuardableInlineCompletionProviderLike & {
    fetch: (request: { text: string; offset: number }, context: { widget: unknown }) => Promise<{ items: unknown[] }>;
  };
  const schema = JSON.parse(
    fs.readFileSync(
      path.join(jupNodeModules, "@jupyter-ai/jupyternaut-lite/schema/settings-model.json"),
      "utf8",
    ),
  );

  try {
    hooksHandle = module.registerHooks({
      resolve(specifier, context, nextResolve) {
        const fromJupPkg = Boolean(context.parentURL?.startsWith(jupPackagesPrefix));
        if (fromJupPkg && specifier === "json5") {
          return {
            url:
              "data:text/javascript," +
              encodeURIComponent(
                `import j from ${JSON.stringify(json5MjsUrl)}; export default j; export const parse = j.parse; export const stringify = j.stringify;`,
              ),
            shortCircuit: true,
          };
        }
        if (fromJupPkg && specifier === "@jupyterlab/notebook") {
          return {
            url: "data:text/javascript,export class NotebookPanel {}",
            shortCircuit: true,
          };
        }
        if (fromJupPkg && specifier === "@jupyterlab/ui-components") {
          return {
            url:
              "data:text/javascript," +
              encodeURIComponent(
                `export * from ${JSON.stringify(vdomUrl)}; export class LabIcon { constructor(o){ Object.assign(this, o); } }`,
              ),
            shortCircuit: true,
          };
        }
        if (fromJupPkg && (specifier.endsWith(".css") || specifier.endsWith(".svg"))) {
          return { url: "data:text/javascript,export default '';", shortCircuit: true };
        }
        if (fromJupPkg && specifier.startsWith(".") && context.parentURL?.startsWith("file://")) {
          const parentDir = path.dirname(new URL(context.parentURL).pathname);
          const base = path.resolve(parentDir, specifier);
          if (!fs.existsSync(base) || fs.statSync(base).isDirectory()) {
            for (const ext of [".js", ".mjs", "/index.js"]) {
              if (fs.existsSync(base + ext)) {
                return { url: pathToFileURL(base + ext).href, shortCircuit: true };
              }
            }
          }
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.startsWith(jupPackagesPrefix) && url.endsWith("plugin-schema.json")) {
          const src = fs.readFileSync(new URL(url), "utf8");
          return { format: "module", source: `export default ${src};`, shortCircuit: true };
        }
        return nextLoad(url, context);
      },
    }) as { deregister?: () => void };

    const regMod = await import(
      pathToFileURL(path.join(jupNodeModules, "@jupyterlab/settingregistry/lib/settingregistry.js")).href
    );
    const json5Mod = await import(json5MjsUrl);
    const jupAiLib = path.join(jupNodeModules, "@jupyter-ai/jupyternaut-lite/lib");
    const smMod = await import(pathToFileURL(path.join(jupAiLib, "models/settings-model.js")).href);
    const agentMod = await import(pathToFileURL(path.join(jupAiLib, "agent.js")).href);
    const compMod = await import(
      pathToFileURL(path.join(jupAiLib, "completion/completion-provider.js")).href
    );
    SettingRegistryCtor = regMod.SettingRegistry;
    json5Parse = json5Mod.default.parse;
    AISettingsModelCtor = smMod.AISettingsModel;
    AgentManagerFactoryCtor = agentMod.AgentManagerFactory;
    AICompletionProviderCtor = compMod.AICompletionProvider;
  } finally {
    hooksHandle?.deregister?.();
    if (!savedGlobals.hasElement) delete (globalThis as Record<string, unknown>).Element;
    if (!savedGlobals.hasDragEvent) delete (globalThis as Record<string, unknown>).DragEvent;
    if (!savedGlobals.hasDocument) delete (globalThis as Record<string, unknown>).document;
  }

  const PLUGIN_ID = "@jupyter-ai/jupyternaut-lite:settings-model";
  const qwenId = BROWSER_LOCAL_MODELS[0];

  const createDeferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };

  const makeRealEnv = async (
    initialRawObj: Record<string, unknown>,
    hooks: {
      onFetch?: (n: number, durableRaw: string) => Promise<string>;
      onSave?: (n: number, raw: string, commit: () => void) => Promise<void>;
    } = {},
  ) => {
    let durableRaw = JSON.stringify(initialRawObj, null, 2);
    let saveSeq = 0;
    let fetchSeq = 0;
    const connector = {
      async fetch(id: string) {
        if (id !== PLUGIN_ID) return undefined;
        fetchSeq += 1;
        const raw = hooks.onFetch ? await hooks.onFetch(fetchSeq, durableRaw) : durableRaw;
        return { id: PLUGIN_ID, raw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
      },
      async list() {
        return {
          ids: [PLUGIN_ID],
          values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
        };
      },
      async save(id: string, raw: string) {
        if (id !== PLUGIN_ID) return;
        saveSeq += 1;
        if (hooks.onSave) {
          await hooks.onSave(saveSeq, raw, () => {
            durableRaw = raw;
          });
        } else {
          durableRaw = raw;
        }
      },
      async remove() {},
    };
    const registry = new SettingRegistryCtor({ connector });
    const settingsModel = new AISettingsModelCtor({ settingRegistry: registry });
    for (let i = 0; i < 200 && !settingsModel._settings; i++) {
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.ok(settingsModel._settings, "real AISettingsModel._settings loaded");
    let remoteChatCalls = 0;
    let remoteCompCalls = 0;
    const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
      ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
      [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
    ]);
    const providerRegistry: GuardableProviderRegistryLike & {
      providers: Map<string, { id: string; name: string; models: string[] }>;
      getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
    } = {
      providers: providersMap,
      getProviderInfo: (id: string) => providersMap.get(id),
      createChatModel: (id: string) => {
        if (id === BROWSER_LOCAL_PROVIDER_ID) {
          const localModel = {
            specificationVersion: "v3",
            provider: BROWSER_LOCAL_PROVIDER_ID,
            modelId: qwenId,
            supportedUrls: {},
            doGenerate: async () => ({
              content: [{ type: "text", text: "local" }],
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              warnings: [],
            }),
            doStream: async () => ({
              stream: new ReadableStream({
                start(ctrl) {
                  ctrl.enqueue({ type: "text-delta", id: "t1", delta: "local" });
                  ctrl.enqueue({
                    type: "finish",
                    finishReason: "stop",
                    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                  });
                  ctrl.close();
                },
              }),
            }),
          };
          markBrowserLocalLanguageModel(localModel);
          return localModel;
        }
        return {
          specificationVersion: "v3",
          provider: id,
          modelId: "gpt-4",
          supportedUrls: {},
          doGenerate: async () => {
            remoteChatCalls += 1;
            return {
              content: [{ type: "text", text: "remote-chat" }],
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              warnings: [],
            };
          },
          doStream: async () => {
            remoteChatCalls += 1;
            return {
              stream: new ReadableStream({
                start(ctrl) {
                  ctrl.enqueue({ type: "text-delta", id: "t1", delta: "remote-chat" });
                  ctrl.enqueue({
                    type: "finish",
                    finishReason: "stop",
                    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                  });
                  ctrl.close();
                },
              }),
            };
          },
        };
      },
      createCompletionModel: (id: string) => {
        if (id === BROWSER_LOCAL_PROVIDER_ID) {
          const localComp = {
            specificationVersion: "v3",
            provider: BROWSER_LOCAL_PROVIDER_ID,
            modelId: qwenId,
            supportedUrls: {},
            doGenerate: async () => ({
              content: [{ type: "text", text: "local_comp()" }],
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              warnings: [],
            }),
          };
          markBrowserLocalLanguageModel(localComp);
          return localComp;
        }
        return {
          specificationVersion: "v3",
          provider: id,
          modelId: "gpt-4",
          supportedUrls: {},
          doGenerate: async () => {
            remoteCompCalls += 1;
            return {
              content: [{ type: "text", text: "remote_comp()" }],
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              warnings: [],
            };
          },
        };
      },
    };
    const toolRegistry = { tools: {}, namedTools: {}, getTools: () => ({}) };
    const agentFactory = new AgentManagerFactoryCtor({
      settingsModel,
      providerRegistry,
      toolRegistry,
    });
    const createAgent = (extra: Record<string, unknown> = {}) =>
      agentFactory.createAgent({ settingsModel, providerRegistry, toolRegistry, ...extra });
    return {
      registry,
      settingsModel,
      providerRegistry,
      agentFactory,
      createAgent,
      getDurable: () => json5Parse(durableRaw) as Record<string, unknown>,
      getRemoteChatCalls: () => remoteChatCalls,
      getRemoteCompCalls: () => remoteCompCalls,
    };
  };

  await t.test("Codex P0 #1: hidden Local commit in pre-install upload chain stays locked even when knownLocalProviderIds is empty", async () => {
    const pause2 = createDeferred();
    const release2 = createDeferred();
    const remoteOnly = {
      providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4" }],
      defaultProvider: "R",
      useSameProviderForChatAndCompleter: true,
      toolsEnabled: true,
    };
    const withLocal = {
      providers: [
        { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
        { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
      ],
      defaultProvider: "L",
      useSameProviderForChatAndCompleter: true,
      toolsEnabled: true,
    };
    const env = await makeRealEnv(remoteOnly, {
      onSave: async (n, _raw, commit) => {
        if (n === 1) {
          commit();
          return;
        }
        if (n === 2) {
          pause2.resolve();
          await release2.promise;
          throw new Error("upload 2 rejected");
        }
        commit();
      },
    });
    const u1 = env.registry.upload(PLUGIN_ID, JSON.stringify(withLocal));
    const u2 = env.registry.upload(PLUGIN_ID, JSON.stringify({ ...remoteOnly, toolsEnabled: false }));
    await pause2.promise;
    assert.equal(env.getDurable().defaultProvider, "L");
    installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
    release2.resolve();
    await u1;
    await assert.rejects(() => u2, /upload 2 rejected/);
    await new Promise((r) => setTimeout(r, 15));
    assert.throws(() => env.providerRegistry.createChatModel!("openai", {}), /Blocked/i);
    assert.equal(env.providerRegistry.createCompletionModel!("openai", {}), null);
    assert.equal(env.getRemoteChatCalls(), 0);
    assert.equal(env.getRemoteCompCalls(), 0);
  });

  await t.test("Codex P0 #2: startup durable verification catches stale force-transformed settings in BOTH directions and clears inherited managers on reload", async () => {
    // Direction A: durable Local, pre-install set("R") + load(id,true) + manager + rejected save -> install guard
    const pauseA = createDeferred();
    const releaseA = createDeferred();
    const envA = await makeRealEnv(
      {
        providers: [
          { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
        ],
        defaultProvider: "L",
        useSameProviderForChatAndCompleter: true,
      },
      {
        onSave: async () => {
          pauseA.resolve();
          await releaseA.promise;
          throw new Error("save rejected");
        },
      },
    );
    const setA = envA.registry.set(PLUGIN_ID, "defaultProvider", "R");
    await pauseA.promise;
    await envA.registry.load(PLUGIN_ID, true);
    const preMgr = envA.createAgent({});
    assert.equal(preMgr._activeProvider, "R");
    releaseA.resolve();
    await assert.rejects(() => setA, /save rejected/);
    await new Promise((r) => setTimeout(r, 5));

    const runtimeA: LocalAiActivationRuntime = {
      getLiveManagers: () => envA.agentFactory._agentManagers,
    };
    installZeroEgressProviderRegistryGuard(envA.providerRegistry, envA.settingsModel, () => false, runtimeA);
    installZeroEgressFactoryGuard(envA.agentFactory as never, {
      getLocalTool: () => undefined,
    });
    const chatA = envA.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    const compA = envA.providerRegistry.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    await assert.rejects(() => chatA.doGenerate(), /Blocked remote chat dispatch/i);
    await assert.rejects(() => compA.doGenerate(), /Blocked remote completion dispatch/i);
    assert.equal(envA.getRemoteChatCalls(), 0);
    assert.equal(envA.getRemoteCompCalls(), 0);
    await envA.registry.reload(PLUGIN_ID);
    assert.equal(preMgr._activeProvider, "");
    assert.equal(preMgr.activeProvider, "L");
    await preMgr.initializeAgent();
    assert.equal(isBrowserLocalActiveInSettings(envA.settingsModel, runtimeA), true);

    // Direction B (inverse): durable Remote, pre-install set("L") + load(id,true) + rejected save -> NEVER reports Local active
    const pauseB = createDeferred();
    const releaseB = createDeferred();
    const envB = await makeRealEnv(
      {
        providers: [
          { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
        ],
        defaultProvider: "R",
        useSameProviderForChatAndCompleter: true,
      },
      {
        onSave: async () => {
          pauseB.resolve();
          await releaseB.promise;
          throw new Error("save rejected");
        },
      },
    );
    const setB = envB.registry.set(PLUGIN_ID, "defaultProvider", "L");
    await pauseB.promise;
    await envB.registry.load(PLUGIN_ID, true);
    releaseB.resolve();
    await assert.rejects(() => setB, /save rejected/);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(isBrowserLocalActiveInSettings(envB.settingsModel), false);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(isBrowserLocalActiveInSettings(envB.settingsModel), false);

    // Direction C: durable Remote, pre-install failed set("L") WITHOUT load(id,true) leaves raw mismatch -> stays locked!
    const pauseC = createDeferred();
    const releaseC = createDeferred();
    const envC = await makeRealEnv(
      {
        providers: [
          { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
        ],
        defaultProvider: "R",
        useSameProviderForChatAndCompleter: true,
      },
      {
        onSave: async () => {
          pauseC.resolve();
          await releaseC.promise;
          throw new Error("local switch rejected");
        },
      },
    );
    const setC = envC.registry.set(PLUGIN_ID, "defaultProvider", "L");
    await pauseC.promise;
    releaseC.resolve();
    await assert.rejects(() => setC, /local switch rejected/);
    await new Promise((r) => setTimeout(r, 5));
    installZeroEgressProviderRegistryGuard(envC.providerRegistry, envC.settingsModel, () => false);
    await new Promise((r) => setTimeout(r, 15));
    assert.throws(() => envC.providerRegistry.createChatModel!("openai", {}), /Blocked/i);
    assert.equal(envC.providerRegistry.createCompletionModel!("openai", {}), null);
  });

  await t.test("Codex P2 #3, #4, #5 + Opus P3 #1: independent chat/completer probe release, combined pluginChanged install+load(id,true), pre-existing manager explicit overrides, and empty-object merge", async () => {
    // P2 #3a: Remote chat + decoupled Local completer (and disabled completer "") -> Remote chat unlocked after rejected toolsEnabled
    for (const completerId of ["L", ""]) {
      const pause = createDeferred();
      const release = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: false,
          activeCompleterProvider: completerId,
          toolsEnabled: true,
        },
        {
          onSave: async () => {
            pause.resolve();
            await release.promise;
            throw new Error("tools rejected");
          },
        },
      );
      const saveP = env.registry.set(PLUGIN_ID, "toolsEnabled", false);
      await pause.promise;
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      release.resolve();
      await assert.rejects(() => saveP, /tools rejected/);
      await new Promise((r) => setTimeout(r, 15));
      const chat = env.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      await chat.doGenerate();
      assert.equal(env.getRemoteChatCalls(), 1);
      const comp = env.providerRegistry.createCompletionModel!("openai", {});
      if (completerId === "") {
        assert.equal(comp, null);
      } else {
        assert.ok(comp && (comp as { provider?: string }).provider === BROWSER_LOCAL_PROVIDER_ID);
      }
    }

    // P2 #3b: Local chat + decoupled Remote completer -> Remote completer unlocked after rejected toolsEnabled
    {
      const pause = createDeferred();
      const release = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: false,
          activeCompleterProvider: "R",
          toolsEnabled: true,
        },
        {
          onSave: async () => {
            pause.resolve();
            await release.promise;
            throw new Error("tools rejected");
          },
        },
      );
      const saveP = env.registry.set(PLUGIN_ID, "toolsEnabled", false);
      await pause.promise;
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      release.resolve();
      await assert.rejects(() => saveP, /tools rejected/);
      await new Promise((r) => setTimeout(r, 15));
      assert.throws(() => env.providerRegistry.createChatModel!("openai", {}), /Blocked/i);
      const comp = env.providerRegistry.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      await comp.doGenerate();
      assert.equal(env.getRemoteCompCalls(), 1);
    }

    // P2 #4: Combined guard installation + load(id, true) inside first pluginChanged of successful toolsEnabled save (both orders)
    for (const order of ["install-then-load", "load-then-install"] as const) {
      const env = await makeRealEnv({
        providers: [
          { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
          { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        ],
        defaultProvider: "R",
        useSameProviderForChatAndCompleter: true,
        toolsEnabled: true,
      });
      let loadPromise: Promise<unknown> | undefined;
      let ran = false;
      env.registry.pluginChanged.connect((_s, id) => {
        if (id !== PLUGIN_ID || ran) return;
        ran = true;
        if (order === "install-then-load") {
          installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
          loadPromise = env.registry.load(PLUGIN_ID, true);
        } else {
          loadPromise = env.registry.load(PLUGIN_ID, true);
          installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
        }
      });
      await env.registry.set(PLUGIN_ID, "toolsEnabled", false);
      await loadPromise;
      if (order === "load-then-install") await new Promise((r) => setTimeout(r, 15));
      const chat = env.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      const comp = env.providerRegistry.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      await chat.doGenerate();
      await comp.doGenerate();
      assert.equal(env.getRemoteChatCalls(), 1);
      assert.equal(env.getRemoteCompCalls(), 1);
    }

    // P2 #5: Explicit setActiveProvider("L") -> setActiveProvider("R") on pre-existing manager preserved across reload
    {
      const pause = createDeferred();
      const release = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onSave: async () => {
            pause.resolve();
            await release.promise;
            throw new Error("save rejected");
          },
        },
      );
      const setP = env.registry.set(PLUGIN_ID, "defaultProvider", "R");
      await pause.promise;
      await env.registry.load(PLUGIN_ID, true);
      const preMgr = env.createAgent({});
      assert.equal(preMgr._activeProvider, "R");
      const runtime: LocalAiActivationRuntime = {
        getLiveManagers: () => env.agentFactory._agentManagers,
      };
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false, runtime);
      installZeroEgressFactoryGuard(env.agentFactory as never, {
        getLocalTool: () => undefined,
      });
      preMgr.setActiveProvider("L");
      preMgr.setActiveProvider("R");
      release.resolve();
      await assert.rejects(() => setP, /save rejected/);
      await env.registry.reload(PLUGIN_ID);
      assert.equal(preMgr._activeProvider, "R");
      assert.equal(preMgr.activeProvider, "R");
      const chat = env.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      await chat.doGenerate();
      assert.equal(env.getRemoteChatCalls(), 1);
    }

    // Opus P3 #1: adding brand-new empty plain object `{}` merges rather than wiping concurrent sibling keys
    {
      const pauseUp = createDeferred();
      const releaseUp = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4" }],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onSave: async (n, _raw, commit) => {
            if (n === 1) {
              pauseUp.resolve();
              await releaseUp.promise;
            }
            commit();
          },
        },
      );
      installPluginSettingsDurabilityObserver(env.settingsModel);
      await env.registry.reload(PLUGIN_ID);
      const upP = env.registry.upload(
        PLUGIN_ID,
        JSON.stringify({
          providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4", headers: { A: "rotated" } }],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
        }),
      );
      await pauseUp.promise;
      const setP = env.registry.set(PLUGIN_ID, "providers", [
        { id: "R", name: "Remote", provider: "openai", model: "gpt-4", headers: {} },
      ]);
      releaseUp.resolve();
      await Promise.all([upP, setP]);
      const dur = env.getDurable() as { providers: Array<{ id: string; headers?: Record<string, string> }> };
      assert.deepEqual(dur.providers[0].headers, { A: "rotated" });
    }
  });

  await t.test("Round 29 Codex P0 #1: pre-install reload cannot overwrite a newer Local commit (nor falsely activate Local on reverse)", async () => {
    // Forward: durable Remote -> reload(id) + set(defaultProvider, "L") + sync guard install -> pause reload fetch -> L commits -> release reload
    {
      const reloadPaused = createDeferred();
      const reloadRelease = createDeferred();
      let pausedReloadFetch = false;
      const env = await makeRealEnv(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (n, raw) => {
            if (n === 2 && !pausedReloadFetch) {
              pausedReloadFetch = true;
              const staleRemote = raw;
              reloadPaused.resolve();
              await reloadRelease.promise;
              return staleRemote;
            }
            return raw;
          },
        },
      );
      const reloadP = env.registry.reload(PLUGIN_ID);
      const saveP = env.registry.set(PLUGIN_ID, "defaultProvider", "L");
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      await reloadPaused.promise;
      await saveP;
      reloadRelease.resolve();
      await reloadP;
      assert.equal(env.getDurable().defaultProvider, "L");
      assert.equal(env.settingsModel.config?.defaultProvider, "L");
      assert.throws(() => env.providerRegistry.createChatModel!("openai", {}), /Blocked/i);
      const comp = env.providerRegistry.createCompletionModel!("openai", {});
      assert.ok(comp && (comp as { provider?: string }).provider === BROWSER_LOCAL_PROVIDER_ID);
      assert.equal(env.getRemoteChatCalls(), 0);
      assert.equal(env.getRemoteCompCalls(), 0);
    }

    // Reverse: durable Local -> reload(id) + set(defaultProvider, "R") + sync guard install -> pause reload fetch -> R commits -> release reload -> NOT Local active
    {
      const reloadPaused = createDeferred();
      const reloadRelease = createDeferred();
      let pausedReloadFetch = false;
      const env = await makeRealEnv(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (n, raw) => {
            if (n === 2 && !pausedReloadFetch) {
              pausedReloadFetch = true;
              const staleLocal = raw;
              reloadPaused.resolve();
              await reloadRelease.promise;
              return staleLocal;
            }
            return raw;
          },
        },
      );
      const reloadP = env.registry.reload(PLUGIN_ID);
      const saveP = env.registry.set(PLUGIN_ID, "defaultProvider", "R");
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      await reloadPaused.promise;
      await saveP;
      reloadRelease.resolve();
      await reloadP;
      assert.equal(env.getDurable().defaultProvider, "R");
      assert.equal(env.settingsModel.config?.defaultProvider, "R");
      assert.equal(isBrowserLocalActiveInSettings(env.settingsModel), false);
    }
  });

  await t.test("Round 29 Codex P0 #2: initializing real AgentManager is wrapped across 0..8 microtask offsets before guard install", async () => {
    for (let ticks = 0; ticks <= 8; ticks++) {
      const pauseSave = createDeferred();
      const releaseSave = createDeferred();
      const probeDone = createDeferred();
      let probeWatch = false;
      const env = await makeRealEnv(
        {
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onSave: async () => {
            pauseSave.resolve();
            await releaseSave.promise;
            throw new Error("save rejected");
          },
          onFetch: async (_n, raw) => {
            if (probeWatch) {
              queueMicrotask(() => probeDone.resolve());
            }
            return raw;
          },
        },
      );
      const setP = env.registry.set(PLUGIN_ID, "defaultProvider", "R");
      await pauseSave.promise;
      await env.registry.load(PLUGIN_ID, true);
      releaseSave.resolve();
      await assert.rejects(() => setP, /save rejected/);

      const mgr = env.createAgent({});
      for (let i = 0; i < ticks; i++) await Promise.resolve();

      probeWatch = true;
      const runtime: LocalAiActivationRuntime = {
        getLiveManagers: () => env.agentFactory._agentManagers,
      };
      installZeroEgressFactoryGuard(env.agentFactory as never, {
        getLocalTool: () => undefined,
      });
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false, runtime);
      await probeDone.promise;
      // Do NOT reinitialize `mgr` here: test the original in-flight agent created before guard install.
      for (let i = 0; i < 8; i++) await Promise.resolve();
      await mgr.generateResponse("test").catch(() => {});
      assert.equal(env.getRemoteChatCalls(), 0, `expected 0 remote doStream calls at ${ticks} microtasks`);
    }
  });

  await t.test("Round 29 Codex P2 #3: clean force-transform during startup retries verification for both Remote and Local", async () => {
    // Clean Remote
    {
      let fetchCount = 0;
      const secondProbeDone = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (_n, raw) => {
            fetchCount += 1;
            if (fetchCount >= 3) queueMicrotask(() => secondProbeDone.resolve());
            return raw;
          },
        },
      );
      const p = env.registry.load(PLUGIN_ID, true);
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      await p;
      await secondProbeDone.promise;
      const chat = env.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      const comp = env.providerRegistry.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      await chat.doGenerate();
      await comp.doGenerate();
      assert.equal(env.getRemoteChatCalls(), 1);
      assert.equal(env.getRemoteCompCalls(), 1);
    }

    // Clean Local
    {
      let fetchCount = 0;
      const secondProbeDone = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (_n, raw) => {
            fetchCount += 1;
            if (fetchCount >= 3) queueMicrotask(() => secondProbeDone.resolve());
            return raw;
          },
        },
      );
      const p = env.registry.load(PLUGIN_ID, true);
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      await p;
      await secondProbeDone.promise;
      assert.equal(isBrowserLocalActiveInSettings(env.settingsModel), true);
    }
  });

  await t.test("Round 29 Codex P2 #4: real AICompletionProvider retains/recovers _model after both successful and rejected unmanaged toolsEnabled saves", async () => {
    for (const outcome of ["succeed", "reject"] as const) {
      const pause = createDeferred();
      const release = createDeferred();
      const probeDone = createDeferred();
      let watchProbe = false;
      const env = await makeRealEnv(
        {
          providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4" }],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        },
        {
          onSave: async (_n, _raw, commit) => {
            pause.resolve();
            await release.promise;
            if (outcome === "reject") {
              watchProbe = true;
              throw new Error("tools rejected");
            }
            commit();
          },
          onFetch: async (_n, raw) => {
            if (watchProbe) queueMicrotask(() => probeDone.resolve());
            return raw;
          },
        },
      );
      const realCompleter = new AICompletionProviderCtor({
        settingsModel: env.settingsModel,
        providerRegistry: env.providerRegistry,
      });
      for (let i = 0; i < 6 && !realCompleter._model; i++) await Promise.resolve();
      assert.ok(realCompleter._model, "real AICompletionProvider initialized _model");

      const saveP = env.registry.set(PLUGIN_ID, "toolsEnabled", false);
      await pause.promise;
      installZeroEgressCompletionManagerGuard(
        { inlineProviders: [realCompleter] },
        env.settingsModel,
        () => false,
      );
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);

      // While paused: blocked (0 remote calls)
      const pausedRes = await realCompleter.fetch({ text: "const x = ", offset: 10 }, { widget: {} });
      assert.deepEqual(pausedRes.items, []);
      assert.equal(env.getRemoteCompCalls(), 0);

      release.resolve();
      if (outcome === "reject") {
        await assert.rejects(() => saveP, /tools rejected/);
        await probeDone.promise;
      } else {
        await saveP;
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
      assert.ok(realCompleter._model, `real AICompletionProvider._model must recover on ${outcome}`);
      const res = await realCompleter.fetch({ text: "const x = ", offset: 10 }, { widget: {} });
      assert.equal(res.items.length, 1);
      assert.equal(env.getRemoteCompCalls(), 1);
    }
  });

  await t.test("Round 29 Codex P2 #5: early duplicate-ID validation rejection re-runs startup verification on clean Remote", async () => {
    let fetchCount = 0;
    const retryProbeDone = createDeferred();
    const env = await makeRealEnv(
      {
        providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4" }],
        defaultProvider: "R",
        useSameProviderForChatAndCompleter: true,
      },
      {
        onFetch: async (_n, raw) => {
          fetchCount += 1;
          if (fetchCount >= 3) queueMicrotask(() => retryProbeDone.resolve());
          return raw;
        },
      },
    );
    installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
    const dupP = env.registry.set(PLUGIN_ID, "providers", [
      { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
      { id: "R", name: "Remote dup", provider: "openai", model: "gpt-4" },
    ]);
    await assert.rejects(() => dupP, /duplicate/i);
    await retryProbeDone.promise;
    const chat = env.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    const comp = env.providerRegistry.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
    await chat.doGenerate();
    await comp.doGenerate();
    assert.equal(env.getRemoteChatCalls(), 1);
    assert.equal(env.getRemoteCompCalls(), 1);
  });

  await t.test("Round 29 Codex P2 #6: superseded startup probe unblocks pending remote generation and never stalls browser-local AICompletionProvider.fetch", async () => {
    // Part A: remote doGenerate started during paused startup fetch finishes once managed reload completes (obsolete fetch still paused!)
    {
      const probePaused = createDeferred();
      const probeNeverReleased = createDeferred();
      let pausedFirstProbe = false;
      const env = await makeRealEnv(
        {
          providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4" }],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (n, raw) => {
            if (n === 2 && !pausedFirstProbe) {
              pausedFirstProbe = true;
              probePaused.resolve();
              await probeNeverReleased.promise;
            }
            return raw;
          },
        },
      );
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      await probePaused.promise;
      const chat = env.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      const genP = chat.doGenerate();
      await env.registry.reload(PLUGIN_ID);
      await genP;
      assert.equal(env.getRemoteChatCalls(), 1);
      probeNeverReleased.resolve();
    }

    // Part B: browser-local AICompletionProvider.fetch does NOT stall while startup fetch is paused
    {
      const probePaused = createDeferred();
      const probeNeverReleased = createDeferred();
      let pausedFirstProbe = false;
      const env = await makeRealEnv(
        {
          providers: [{ id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId }],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (n, raw) => {
            if (n === 2 && !pausedFirstProbe) {
              pausedFirstProbe = true;
              probePaused.resolve();
              await probeNeverReleased.promise;
            }
            return raw;
          },
        },
      );
      const localCompleter = new AICompletionProviderCtor({
        settingsModel: env.settingsModel,
        providerRegistry: env.providerRegistry,
      });
      for (let i = 0; i < 6 && !localCompleter._model; i++) await Promise.resolve();
      assert.ok(localCompleter._model);
      installZeroEgressCompletionManagerGuard(
        { inlineProviders: [localCompleter] },
        env.settingsModel,
        () => false,
      );
      await probePaused.promise;
      const res = await localCompleter.fetch({ text: "x = ", offset: 4 }, { widget: {} });
      assert.equal(res.items.length, 1);
      probeNeverReleased.resolve();
    }
  });

  await t.test("Round 30 Codex P0 #1: superseded startup probe cannot reopen remote dispatch after a newer probe verifies durable Local", async () => {
    let sharedDurableRaw = JSON.stringify(
      {
        providers: [
          { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
          { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        ],
        defaultProvider: "R",
        useSameProviderForChatAndCompleter: true,
      },
      null,
      2,
    );
    const probe1Paused = createDeferred();
    const probe1Release = createDeferred();
    const probe2Done = createDeferred();
    let fetchCount1 = 0;
    const makeSharedConnector = (isFirst: boolean) => ({
      async fetch(id: string) {
        if (id !== PLUGIN_ID) return undefined;
        if (isFirst) {
          fetchCount1 += 1;
          if (fetchCount1 === 2) {
            const staleRemote = sharedDurableRaw;
            probe1Paused.resolve();
            await probe1Release.promise;
            return { id: PLUGIN_ID, raw: staleRemote, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          }
          if (fetchCount1 === 3) {
            queueMicrotask(() => probe2Done.resolve());
          }
        }
        return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
      },
      async list() {
        return {
          ids: [PLUGIN_ID],
          values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
        };
      },
      async save(id: string, raw: string) {
        if (id === PLUGIN_ID) sharedDurableRaw = raw;
      },
      async remove() {},
    });
    const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) });
    const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
    const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
    const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
    for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
      await new Promise((r) => setTimeout(r, 2));
    }
    let remoteChatCalls = 0;
    let remoteCompCalls = 0;
    const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
      ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
      [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
    ]);
    const provReg: GuardableProviderRegistryLike & {
      providers: Map<string, { id: string; name: string; models: string[] }>;
      getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
    } = {
      providers: providersMap,
      getProviderInfo: (id: string) => providersMap.get(id),
      createChatModel: (id: string) => ({
        specificationVersion: "v3",
        provider: id,
        modelId: "gpt-4",
        supportedUrls: {},
        doGenerate: async () => {
          remoteChatCalls += 1;
          return { content: [{ type: "text", text: "r" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
        },
        doStream: async () => {
          remoteChatCalls += 1;
          return { stream: new ReadableStream({ start(c) { c.close(); } }) };
        },
      }),
      createCompletionModel: (id: string) => ({
        specificationVersion: "v3",
        provider: id,
        modelId: "gpt-4",
        supportedUrls: {},
        doGenerate: async () => {
          remoteCompCalls += 1;
          return { content: [{ type: "text", text: "r()" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
        },
      }),
    };
    const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
    const factory = new AgentManagerFactoryCtor({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
    const mgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
    const completer = new AICompletionProviderCtor({ settingsModel: sm1, providerRegistry: provReg });
    for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();

    const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
    installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
    installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm1, () => false);
    installZeroEgressProviderRegistryGuard(provReg, sm1, () => false, runtime);
    await probe1Paused.promise;

    // Second registry commits Local to shared storage
    await reg2.set(PLUGIN_ID, "defaultProvider", "L");
    // Force-transform on first registry triggers probe 2 which sees Local and locks
    await reg1.load(PLUGIN_ID, true);
    await probe2Done.promise;
    // Release stale probe 1 (carrying Remote) -> must be ignored!
    probe1Release.resolve();
    for (let i = 0; i < 6; i++) await Promise.resolve();

    await mgr.generateResponse("test").catch(() => {});
    const compRes = await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
    assert.deepEqual(compRes.items, []);
    assert.equal(remoteChatCalls, 0);
    assert.equal(remoteCompCalls, 0);
  });

  await t.test(
    "Round 30 Codex P2 #1: pre-install replacement reload and no-op syncActiveLocalModelToSettings checkpoint unblock startup waiters",
    { timeout: 10_000 },
    async () => {
    // Part A: pre-install reload(id) + paused startup fetch #2
    {
      const probePaused = createDeferred();
      const probeNeverReleased = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4" }],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (n, raw) => {
            if (n === 2) {
              probePaused.resolve();
              await probeNeverReleased.promise;
            }
            return raw;
          },
        },
      );
      const preReloadP = env.registry.reload(PLUGIN_ID);
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      await probePaused.promise;
      const chat = env.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      const g1 = chat.doGenerate();
      await preReloadP;
      const g2 = chat.doGenerate();
      await Promise.all([g1, g2]);
      assert.equal(env.getRemoteChatCalls(), 2);
      probeNeverReleased.resolve();
    }

    // Part B: no-op syncActiveLocalModelToSettings checkpoint + paused startup fetch #2
    {
      const probePaused = createDeferred();
      const probeNeverReleased = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4" }],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (n, raw) => {
            if (n === 2) {
              probePaused.resolve();
              await probeNeverReleased.promise;
            }
            return raw;
          },
        },
      );
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      await probePaused.promise;
      const chat = env.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
      const g1 = chat.doGenerate();
      await syncActiveLocalModelToSettings(env.settingsModel, qwenId);
      const g2 = chat.doGenerate();
      await Promise.all([g1, g2]);
      assert.equal(env.getRemoteChatCalls(), 2);
      probeNeverReleased.resolve();
    }
  });

  await t.test(
    "Round 30 Codex P2 #2: browser-local AgentManager.generateResponse does not stall on paused startup probe",
    { timeout: 10_000 },
    async () => {
    const probePaused = createDeferred();
    const probeNeverReleased = createDeferred();
    let localStreamCalls = 0;
    const env = await makeRealEnv(
      {
        providers: [{ id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId }],
        defaultProvider: "L",
        useSameProviderForChatAndCompleter: true,
      },
      {
        onFetch: async (n, raw) => {
          if (n === 2) {
            probePaused.resolve();
            await probeNeverReleased.promise;
          }
          return raw;
        },
      },
    );
    const origCreateChat = env.providerRegistry.createChatModel!;
    env.providerRegistry.createChatModel = (id: string, opts: Record<string, unknown>) => {
      const m = origCreateChat(id, opts) as { doStream?: () => Promise<unknown> };
      if (id === BROWSER_LOCAL_PROVIDER_ID && m?.doStream) {
        const origStream = m.doStream.bind(m);
        m.doStream = async () => {
          localStreamCalls += 1;
          return origStream();
        };
      }
      return m;
    };
    const mgr = env.createAgent({});
    const runtime: LocalAiActivationRuntime = { getLiveManagers: () => env.agentFactory._agentManagers };
    installZeroEgressFactoryGuard(env.agentFactory as never, { getLocalTool: () => undefined });
    installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false, runtime);
    await probePaused.promise;
    await mgr.initializeAgent();
    await mgr.generateResponse("hello local");
    assert.equal(localStreamCalls, 1);
    probeNeverReleased.resolve();
  });

  await t.test(
    "Round 30 Codex P2 #3: combined load(id,true) + duplicate-ID validation rejection still verifies clean Remote and clean Local",
    { timeout: 10_000 },
    async () => {
    for (const defId of ["R", "L"] as const) {
      let fetchCount = 0;
      const retryDone = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: defId,
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (_n, raw) => {
            fetchCount += 1;
            if (fetchCount >= 3) queueMicrotask(() => retryDone.resolve());
            return raw;
          },
        },
      );
      const transform = env.registry.load(PLUGIN_ID, true);
      await Promise.resolve();
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      await assert.rejects(
        () =>
          env.registry.set(PLUGIN_ID, "providers", [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "R", name: "Remote dup", provider: "openai", model: "gpt-4" },
          ]),
        /duplicate/i,
      );
      await transform;
      await retryDone.promise;
      if (defId === "R") {
        const chat = env.providerRegistry.createChatModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
        const comp = env.providerRegistry.createCompletionModel!("openai", {}) as { doGenerate: () => Promise<unknown> };
        await chat.doGenerate();
        await comp.doGenerate();
        assert.equal(env.getRemoteChatCalls(), 1);
        assert.equal(env.getRemoteCompCalls(), 1);
      } else {
        assert.equal(isBrowserLocalActiveInSettings(env.settingsModel), true);
      }
    }
  });

  await t.test(
    "Round 31 Codex P0: stale replacement reload and stale checkpoint reload cannot reopen remote dispatch after a newer Local probe in either completion order",
    { timeout: 10_000 },
    async () => {
      for (const reloadKind of ["replacement", "checkpoint"] as const) {
        for (const order of ["probe-first", "reload-first"] as const) {
          let sharedDurableRaw = JSON.stringify(
            {
              providers: [
                { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
                { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
              ],
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
            },
            null,
            2,
          );
          const startupProbePaused = createDeferred();
          const startupProbeRelease = createDeferred();
          const staleReloadPaused = createDeferred();
          const staleReloadRelease = createDeferred();
          const newerProbePaused = createDeferred();
          const newerProbeRelease = createDeferred();
          const newerProbeDone = createDeferred();
          let fetchCount1 = 0;
          // Fetch sequence on reg1 (note: `reg1.reload()` awaits `this._preload` for 1 microtask, so
          // the synchronous startup probe installed right after it runs FIRST as fetch #2!):
          // - replacement: #1 initial load, #2 startup probe (paused), #3 pre-install reload fetch,
          //   #4 replacement reload (captures R, paused), #5 newer Local probe (from load(id,true)), #6 fresh retry (reads L)
          // - checkpoint: #1 initial load, #2 startup probe (paused),
          //   #3 checkpoint reload (captures R, paused), #4 newer Local probe (from load(id,true)), #5 fresh retry (reads L)
          const startupFetchIdx = 2;
          const staleReloadFetchIdx = reloadKind === "replacement" ? 4 : 3;
          const newerProbeFetchIdx = reloadKind === "replacement" ? 5 : 4;
          const makeSharedConnector = (isFirst: boolean) => ({
            async fetch(id: string) {
              if (id !== PLUGIN_ID) return undefined;
              if (isFirst) {
                fetchCount1 += 1;
                const n = fetchCount1;
                if (n === startupFetchIdx) {
                  const snap = sharedDurableRaw;
                  startupProbePaused.resolve();
                  await startupProbeRelease.promise;
                  return { id: PLUGIN_ID, raw: snap, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
                if (n === staleReloadFetchIdx) {
                  const staleRemote = sharedDurableRaw;
                  staleReloadPaused.resolve();
                  await staleReloadRelease.promise;
                  return { id: PLUGIN_ID, raw: staleRemote, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
                if (n === newerProbeFetchIdx) {
                  const freshLocal = sharedDurableRaw;
                  newerProbePaused.resolve();
                  await newerProbeRelease.promise;
                  queueMicrotask(() => newerProbeDone.resolve());
                  return { id: PLUGIN_ID, raw: freshLocal, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
              }
              return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            },
            async list() {
              return {
                ids: [PLUGIN_ID],
                values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
              };
            },
            async save(id: string, raw: string) {
              if (id === PLUGIN_ID) sharedDurableRaw = raw;
            },
            async remove() {},
          });

          const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) });
          const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
          const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
          const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
          for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
            await new Promise((r) => setTimeout(r, 2));
          }
          let remoteChatCalls = 0;
          let remoteCompCalls = 0;
          const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
            ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
            [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
          ]);
          const provReg: GuardableProviderRegistryLike & {
            providers: Map<string, { id: string; name: string; models: string[] }>;
            getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
          } = {
            providers: providersMap,
            getProviderInfo: (id: string) => providersMap.get(id),
            createChatModel: (id: string) => ({
              specificationVersion: "v3",
              provider: id,
              modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
              supportedUrls: {},
              doGenerate: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteChatCalls += 1;
                return { content: [{ type: "text", text: "ok" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
              },
              doStream: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteChatCalls += 1;
                return { stream: new ReadableStream({ start(c) { c.close(); } }) };
              },
            }),
            createCompletionModel: (id: string) => ({
              specificationVersion: "v3",
              provider: id,
              modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
              supportedUrls: {},
              doGenerate: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteCompCalls += 1;
                return { content: [{ type: "text", text: "ok()" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
              },
            }),
          };
          const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
          const factory = new AgentManagerFactoryCtor({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
          const mgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
          const completer = new AICompletionProviderCtor({ settingsModel: sm1, providerRegistry: provReg });
          for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();

          let opPromise: Promise<unknown>;
          if (reloadKind === "replacement") {
            opPromise = reg1.reload(PLUGIN_ID);
          }

          const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
          installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
          const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm1, () => false);
          installZeroEgressProviderRegistryGuard(provReg, sm1, () => false, runtime);
          await startupProbePaused.promise;

          if (reloadKind === "checkpoint") {
            opPromise = syncActiveLocalModelToSettings(sm1, qwenId);
          }

          await staleReloadPaused.promise;
          // Second registry commits Local to shared durable storage while stale Remote reload is paused.
          await reg2.set(PLUGIN_ID, "defaultProvider", "L");
          // Force-transform triggers a newer verification probe that captures Local.
          await reg1.load(PLUGIN_ID, true);
          await newerProbePaused.promise;

          if (order === "probe-first") {
            newerProbeRelease.resolve();
            await newerProbeDone.promise;
            staleReloadRelease.resolve();
            await opPromise!;
          } else {
            staleReloadRelease.resolve();
            await opPromise!;
            newerProbeRelease.resolve();
            await newerProbeDone.promise;
          }
          startupProbeRelease.resolve();
          for (let i = 0; i < 6; i++) await Promise.resolve();

          assert.equal(sm1.config?.defaultProvider, "L", `${reloadKind}/${order}: must converge to durable Local`);
          assert.equal(isBrowserLocalActiveInSettings(sm1), true, `${reloadKind}/${order}: browser-local must be active`);
          await mgr.generateResponse("test").catch(() => {});
          await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
          assert.equal(remoteChatCalls, 0, `${reloadKind}/${order}: 0 remote chat calls allowed`);
          assert.equal(remoteCompCalls, 0, `${reloadKind}/${order}: 0 remote completion calls allowed`);
          compGuard.dispose();
        }
      }
    },
  );

  await t.test(
    "Round 31 Codex P1: replacement reload publishes clean durability status so a subsequent failed Remote save notifies Offline Readiness subscribers",
    { timeout: 10_000 },
    async () => {
      const probePaused = createDeferred();
      const probeRelease = createDeferred();
      let failPostSaveFetch = false;
      const env = await makeRealEnv(
        {
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
        },
        {
          onFetch: async (n, raw) => {
            // #1 initial load, #2 startup probe (paused), #3 pre-install reload fetch, #4 replacement reload (succeeds), #5 post-save reload (rejects)
            if (n === 2) {
              probePaused.resolve();
              await probeRelease.promise;
            }
            if (failPostSaveFetch) {
              throw new Error("post-save fetch failed");
            }
            return raw;
          },
        },
      );
      const preReloadP = env.registry.reload(PLUGIN_ID);
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      await probePaused.promise;

      const observed: boolean[] = [];
      const unsub = subscribeLocalAiSettingsChange(() => {
        observed.push(isBrowserLocalActiveInSettings(env.settingsModel));
      });
      try {
        await preReloadP;
        assert.equal(isBrowserLocalActiveInSettings(env.settingsModel), true);
        assert.deepEqual(observed, [true], "replacement reload must publish clean readiness [true]");

        failPostSaveFetch = true;
        await assert.rejects(
          () => env.registry.set(PLUGIN_ID, "defaultProvider", "R"),
          /post-save fetch failed/,
        );
        assert.equal(isBrowserLocalActiveInSettings(env.settingsModel), false);
        assert.deepEqual(
          observed,
          [true, false],
          "subsequent Remote save with rejected post-save fetch must publish [true, false]",
        );
      } finally {
        unsub();
        probeRelease.resolve();
      }
    },
  );

  await t.test(
    "Round 31 Codex P3: installZeroEgressCompletionManagerGuard.dispose() unsubscribes recovery listener cleanly",
    { timeout: 10_000 },
    async () => {
      const pause = createDeferred();
      const release = createDeferred();
      const env = await makeRealEnv(
        {
          providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4" }],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        },
        {
          onSave: async (_n, _raw, commit) => {
            pause.resolve();
            await release.promise;
            commit();
          },
        },
      );
      let updateCalls = 0;
      const fakeProvider: GuardableInlineCompletionProviderLike = {
        identifier: "@jupyter-ai/jupyternaut-lite:completer",
        _model: null,
        _updateModel: async () => {
          updateCalls += 1;
        },
      };
      const saveP = env.registry.set(PLUGIN_ID, "toolsEnabled", false);
      await pause.promise;
      const compGuard = installZeroEgressCompletionManagerGuard(
        { inlineProviders: [fakeProvider] },
        env.settingsModel,
        () => false,
      );
      installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
      compGuard.dispose();
      release.resolve();
      await saveP;
      for (let i = 0; i < 6; i++) await Promise.resolve();
      assert.equal(updateCalls, 0, "disposed completion guard must not run recovery listener");
      // Opus R31 P3 #3: invalidateRemoteModels() must still clear already-seen remote models after dispose()
      fakeProvider._model = {
        specificationVersion: "v3",
        provider: "openai",
        modelId: "gpt-4",
        supportedUrls: {},
        doGenerate: async () => ({ content: [], finishReason: "stop", usage: {}, warnings: [] }),
      };
      assert.ok(fakeProvider._model);
      compGuard.invalidateRemoteModels();
      assert.equal(fakeProvider._model, null, "invalidateRemoteModels must still clear seen remote models after dispose()");
    },
  );

  await t.test(
    "Round 32 Codex P0: pending or rejected retry cannot allow remote dispatch after a newer Local probe when startup left locks open on a non-routing diff",
    { timeout: 10_000 },
    async () => {
      for (const reloadKind of ["replacement", "checkpoint"] as const) {
        for (const retryMode of ["pending", "rejected"] as const) {
          let sharedDurableRaw = JSON.stringify(
            {
              providers: [
                { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
                { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
              ],
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
            },
            null,
            2,
          );
          const startupProbeDone = createDeferred();
          const staleReloadPaused = createDeferred();
          const staleReloadRelease = createDeferred();
          const newerProbePaused = createDeferred();
          const newerProbeRelease = createDeferred();
          const newerProbeDone = createDeferred();
          const retryEntered = createDeferred();
          const retryRelease = createDeferred();
          let fetchCount1 = 0;
          // Fetch sequence on reg1:
          // - replacement: #1 initial load (toolsEnabled:true), #2 startup probe (durable has toolsEnabled:false -> releases locks, unverified),
          //   #3 pre-install reload fetch, #4 replacement reload (captures R, paused), #5 newer Local probe (from load(id,true)), #6 retry (pending/rejected)
          // - checkpoint: #1 initial load (toolsEnabled:true), #2 startup probe (durable has toolsEnabled:false -> releases locks, unverified),
          //   #3 checkpoint reload (captures R, paused), #4 newer Local probe (from load(id,true)), #5 retry (pending/rejected)
          const staleReloadIdx = reloadKind === "replacement" ? 4 : 3;
          const newerProbeIdx = reloadKind === "replacement" ? 5 : 4;
          const retryIdx = reloadKind === "replacement" ? 6 : 5;
          const makeSharedConnector = (isFirst: boolean) => ({
            async fetch(id: string) {
              if (id !== PLUGIN_ID) return undefined;
              if (isFirst) {
                fetchCount1 += 1;
                const n = fetchCount1;
                if (n === 2) {
                  queueMicrotask(() => startupProbeDone.resolve());
                  return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
                if (n === staleReloadIdx) {
                  const staleRemote = sharedDurableRaw;
                  staleReloadPaused.resolve();
                  await staleReloadRelease.promise;
                  return { id: PLUGIN_ID, raw: staleRemote, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
                if (n === newerProbeIdx) {
                  const freshLocal = sharedDurableRaw;
                  newerProbePaused.resolve();
                  await newerProbeRelease.promise;
                  queueMicrotask(() => newerProbeDone.resolve());
                  return { id: PLUGIN_ID, raw: freshLocal, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
                if (n === retryIdx) {
                  retryEntered.resolve();
                  if (retryMode === "rejected") {
                    throw new Error("retry fetch failed");
                  }
                  await retryRelease.promise;
                  return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
              }
              return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            },
            async list() {
              return {
                ids: [PLUGIN_ID],
                values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
              };
            },
            async save(id: string, raw: string) {
              if (id === PLUGIN_ID) sharedDurableRaw = raw;
            },
            async remove() {},
          });

          const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) });
          const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
          const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
          const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
          for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
            await new Promise((r) => setTimeout(r, 2));
          }
          let remoteChatCalls = 0;
          let remoteCompCalls = 0;
          const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
            ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
            [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
          ]);
          const provReg: GuardableProviderRegistryLike & {
            providers: Map<string, { id: string; name: string; models: string[] }>;
            getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
          } = {
            providers: providersMap,
            getProviderInfo: (id: string) => providersMap.get(id),
            createChatModel: (id: string) => ({
              specificationVersion: "v3",
              provider: id,
              modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
              supportedUrls: {},
              doGenerate: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteChatCalls += 1;
                return { content: [{ type: "text", text: "ok" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
              },
              doStream: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteChatCalls += 1;
                return { stream: new ReadableStream({ start(c) { c.close(); } }) };
              },
            }),
            createCompletionModel: (id: string) => ({
              specificationVersion: "v3",
              provider: id,
              modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
              supportedUrls: {},
              doGenerate: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteCompCalls += 1;
                return { content: [{ type: "text", text: "ok()" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
              },
            }),
          };
          const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
          const factory = new AgentManagerFactoryCtor({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
          const mgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
          const completer = new AICompletionProviderCtor({ settingsModel: sm1, providerRegistry: provReg });
          for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();

          // Create non-routing toolsEnabled mismatch in durable storage BEFORE installing guards
          await reg2.set(PLUGIN_ID, "toolsEnabled", false);

          let opPromise: Promise<unknown>;
          if (reloadKind === "replacement") {
            opPromise = reg1.reload(PLUGIN_ID);
          }

          const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
          installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
          const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm1, () => false);
          installZeroEgressProviderRegistryGuard(provReg, sm1, () => false, runtime);
          await startupProbeDone.promise;
          for (let i = 0; i < 4; i++) await Promise.resolve();

          if (reloadKind === "checkpoint") {
            opPromise = syncActiveLocalModelToSettings(sm1, qwenId);
          }

          await staleReloadPaused.promise;
          // Second registry commits Local to shared durable storage.
          await reg2.set(PLUGIN_ID, "defaultProvider", "L");
          // Force-transform triggers newer Local probe.
          await reg1.load(PLUGIN_ID, true);
          await newerProbePaused.promise;

          // Release stale reload so retry starts (pending or rejected).
          staleReloadRelease.resolve();
          await retryEntered.promise;
          if (retryMode === "rejected") {
            await assert.rejects(() => opPromise!, /retry fetch failed|Failed to reload/);
          }
          // Now release Local probe while retry is pending or already rejected.
          newerProbeRelease.resolve();
          await newerProbeDone.promise;
          for (let i = 0; i < 6; i++) await Promise.resolve();

          await mgr.generateResponse("test").catch(() => {});
          await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
          assert.equal(remoteChatCalls, 0, `${reloadKind}/${retryMode}: 0 remote chat calls allowed`);
          assert.equal(remoteCompCalls, 0, `${reloadKind}/${retryMode}: 0 remote completion calls allowed`);

          if (retryMode === "pending") {
            retryRelease.resolve();
            await opPromise!;
            assert.equal(sm1.config?.defaultProvider, "L", `${reloadKind}/pending: settles on Local`);
          }
          compGuard.dispose();
        }
      }
    },
  );

  await t.test(
    "Round 32 Codex P1: uncommitted connector.fetch or failed pre-install reload cannot permanently suppress clean Local startup verification",
    { timeout: 10_000 },
    async () => {
      for (const interference of ["standalone-fetch", "failed-pre-install-reload"] as const) {
        const probePaused = createDeferred();
        const probeRelease = createDeferred();
        const env = await makeRealEnv(
          {
            providers: [{ id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId }],
            defaultProvider: "L",
            useSameProviderForChatAndCompleter: true,
          },
          {
            onFetch: async (n, raw) => {
              if (n === 2) {
                probePaused.resolve();
                await probeRelease.promise;
              }
              if (n === 3 && interference === "failed-pre-install-reload") {
                throw new Error("pre-install fetch failed");
              }
              return raw;
            },
          },
        );
        let preReloadP: Promise<unknown> | undefined;
        if (interference === "failed-pre-install-reload") {
          preReloadP = env.registry.reload(PLUGIN_ID);
        }
        installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
        await probePaused.promise;
        if (interference === "standalone-fetch") {
          await (
            env.registry as unknown as { connector: { fetch: (id: string) => Promise<unknown> } }
          ).connector.fetch(PLUGIN_ID);
        } else {
          await assert.rejects(() => preReloadP!, /pre-install fetch failed/);
        }
        probeRelease.resolve();
        for (let i = 0; i < 10; i++) await Promise.resolve();
        assert.equal(
          isBrowserLocalActiveInSettings(env.settingsModel),
          true,
          `${interference}: startup verification must still promote clean Local`,
        );
      }
    },
  );

  await t.test(
    "Round 32 Codex P2 & P3: exhausted replacement reload rejects fail-closed, and Remote->Local replacement notifies direct subscribers with fresh [true]",
    { timeout: 10_000 },
    async () => {
      // Part A (Codex P2): 4 consecutive superseding Local probes cause replacement reload to reject fail-closed
      {
        let sharedDurableRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
          },
          null,
          2,
        );
        let fetchCount1 = 0;
        const startupPaused = createDeferred();
        const startupRelease = createDeferred();
        const attemptGates = Array.from({ length: 4 }, () => ({
          entered: createDeferred(),
          release: createDeferred(),
        }));
        let attemptIdx = 0;
        const makeSharedConnector = (isFirst: boolean) => ({
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            if (isFirst) {
              fetchCount1 += 1;
              const n = fetchCount1;
              if (n === 2) {
                startupPaused.resolve();
                await startupRelease.promise;
                return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
              // #3 is pre-install reload; replacement attempts are #4, #6, #8, #10 (probes are #5, #7, #9, #11)
              if (n === 4 || n === 6 || n === 8 || n === 10) {
                const gate = attemptGates[attemptIdx++];
                const stale = sharedDurableRaw;
                gate.entered.resolve();
                await gate.release.promise;
                return { id: PLUGIN_ID, raw: stale, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
            }
            return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) sharedDurableRaw = raw;
          },
          async remove() {},
        });
        const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) });
        const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
        const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
        const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
        for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        let remoteChatCalls = 0;
        let remoteCompCalls = 0;
        const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
          ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
          [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
        ]);
        const provReg: GuardableProviderRegistryLike & {
          providers: Map<string, { id: string; name: string; models: string[] }>;
          getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
        } = {
          providers: providersMap,
          getProviderInfo: (id: string) => providersMap.get(id),
          createChatModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              remoteChatCalls += 1;
              return { content: [{ type: "text", text: "r" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
            },
          }),
          createCompletionModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              remoteCompCalls += 1;
              return { content: [{ type: "text", text: "r()" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
            },
          }),
        };
        const preReloadP = reg1.reload(PLUGIN_ID);
        installZeroEgressProviderRegistryGuard(provReg, sm1, () => false);
        await startupPaused.promise;
        await reg2.set(PLUGIN_ID, "defaultProvider", "L");
        for (let i = 0; i < 4; i++) {
          await attemptGates[i].entered.promise;
          await reg1.load(PLUGIN_ID, true);
          attemptGates[i].release.resolve();
        }
        await assert.rejects(() => preReloadP, /repeatedly superseded/i);
        startupRelease.resolve();
        for (let i = 0; i < 6; i++) await Promise.resolve();
        assert.throws(() => provReg.createChatModel!("openai", {}), /Blocked|uncertain|Zero-egress/i);
        assert.equal(provReg.createCompletionModel!("openai", {}), null);
        assert.equal(remoteChatCalls, 0);
        assert.equal(remoteCompCalls, 0);
      }

      // Part B (Codex P3): Remote -> Local replacement reload notifies direct subscribers AFTER AISettingsModel refreshes ([true], not [false])
      {
        const probePaused = createDeferred();
        const probeRelease = createDeferred();
        let durableRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
          },
          null,
          2,
        );
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) {
              probePaused.resolve();
              await probeRelease.promise;
            }
            if (fetchSeq === 4) {
              // Replacement reload observes durable Local!
              durableRaw = JSON.stringify(
                {
                  providers: [
                    { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
                    { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
                  ],
                  defaultProvider: "L",
                  useSameProviderForChatAndCompleter: true,
                },
                null,
                2,
              );
            }
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) durableRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector });
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const preReloadP = reg.reload(PLUGIN_ID);
        installPluginSettingsDurabilityObserver(sm);
        await probePaused.promise;

        const observed: boolean[] = [];
        const unsub = subscribeLocalAiSettingsChange(() => {
          observed.push(isBrowserLocalActiveInSettings(sm));
        });
        try {
          await preReloadP;
          assert.equal(isBrowserLocalActiveInSettings(sm), true);
          assert.deepEqual(
            observed,
            [true],
            "Remote->Local replacement reload must notify direct subscribers AFTER AISettingsModel refreshes ([true])",
          );
        } finally {
          unsub();
          probeRelease.resolve();
        }
      }
    },
  );

  await t.test(
    "Round 33 Codex P0: failed or invalid newer verification probe fails closed and preserves superseded Local evidence",
    { timeout: 10_000 },
    async () => {
      for (const reloadKind of ["replacement", "checkpoint"] as const) {
        for (const failureKind of ["reject", "invalid-raw"] as const) {
          let sharedDurableRaw = JSON.stringify(
            {
              providers: [
                { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
                { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
              ],
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
            },
            null,
            2,
          );
          const startupProbeDone = createDeferred();
          const staleReloadPaused = createDeferred();
          const staleReloadRelease = createDeferred();
          const probe1Paused = createDeferred();
          const probe1Release = createDeferred();
          const probe1Done = createDeferred();
          const probe2Done = createDeferred();
          let fetchCount1 = 0;
          const staleReloadIdx = reloadKind === "replacement" ? 4 : 3;
          const probe1Idx = reloadKind === "replacement" ? 5 : 4;
          const probe2Idx = reloadKind === "replacement" ? 6 : 5;
          const makeSharedConnector = (isFirst: boolean) => ({
            async fetch(id: string) {
              if (id !== PLUGIN_ID) return undefined;
              if (isFirst) {
                fetchCount1 += 1;
                const n = fetchCount1;
                if (n === 2) {
                  queueMicrotask(() => startupProbeDone.resolve());
                  return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
                if (n === staleReloadIdx) {
                  const stale = sharedDurableRaw;
                  staleReloadPaused.resolve();
                  await staleReloadRelease.promise;
                  return { id: PLUGIN_ID, raw: stale, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
                if (n === probe1Idx) {
                  const localSnap = sharedDurableRaw;
                  probe1Paused.resolve();
                  await probe1Release.promise;
                  queueMicrotask(() => probe1Done.resolve());
                  return { id: PLUGIN_ID, raw: localSnap, schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
                if (n === probe2Idx) {
                  queueMicrotask(() => probe2Done.resolve());
                  if (failureKind === "reject") {
                    throw new Error("second probe rejected");
                  }
                  return { id: PLUGIN_ID, raw: "{invalid json5", schema, version: "0.22.0", data: { composite: {}, user: {} } };
                }
              }
              return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            },
            async list() {
              return {
                ids: [PLUGIN_ID],
                values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
              };
            },
            async save(id: string, raw: string) {
              if (id === PLUGIN_ID) sharedDurableRaw = raw;
            },
            async remove() {},
          });
          const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) });
          const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
          const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
          const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
          for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
            await new Promise((r) => setTimeout(r, 2));
          }
          let remoteChatCalls = 0;
          let remoteCompCalls = 0;
          const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
            ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
            [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
          ]);
          const provReg: GuardableProviderRegistryLike & {
            providers: Map<string, { id: string; name: string; models: string[] }>;
            getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
          } = {
            providers: providersMap,
            getProviderInfo: (id: string) => providersMap.get(id),
            createChatModel: (id: string) => ({
              specificationVersion: "v3",
              provider: id,
              modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
              supportedUrls: {},
              doGenerate: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteChatCalls += 1;
                return { content: [{ type: "text", text: "ok" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
              },
              doStream: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteChatCalls += 1;
                return { stream: new ReadableStream({ start(c) { c.close(); } }) };
              },
            }),
            createCompletionModel: (id: string) => ({
              specificationVersion: "v3",
              provider: id,
              modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
              supportedUrls: {},
              doGenerate: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteCompCalls += 1;
                return { content: [{ type: "text", text: "ok()" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
              },
            }),
          };
          const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
          const factory = new AgentManagerFactoryCtor({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
          const mgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
          const completer = new AICompletionProviderCtor({ settingsModel: sm1, providerRegistry: provReg });
          for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();

          await reg2.set(PLUGIN_ID, "toolsEnabled", false);
          let opPromise: Promise<unknown>;
          if (reloadKind === "replacement") {
            opPromise = reg1.reload(PLUGIN_ID);
          }
          const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
          installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
          const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm1, () => false);
          installZeroEgressProviderRegistryGuard(provReg, sm1, () => false, runtime);
          await startupProbeDone.promise;
          for (let i = 0; i < 4; i++) await Promise.resolve();
          if (reloadKind === "checkpoint") {
            opPromise = syncActiveLocalModelToSettings(sm1, qwenId);
          }
          await staleReloadPaused.promise;

          await reg2.set(PLUGIN_ID, "defaultProvider", "L");
          await reg1.load(PLUGIN_ID, true);
          await probe1Paused.promise;
          await reg1.load(PLUGIN_ID, true);
          await probe2Done.promise;
          probe1Release.resolve();
          await probe1Done.promise;
          for (let i = 0; i < 6; i++) await Promise.resolve();

          await mgr.generateResponse("test").catch(() => {});
          await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
          assert.equal(remoteChatCalls, 0, `${reloadKind}/${failureKind}: 0 remote chat calls`);
          assert.equal(remoteCompCalls, 0, `${reloadKind}/${failureKind}: 0 remote completion calls`);

          staleReloadRelease.resolve();
          await opPromise!.catch(() => {});
          compGuard.dispose();
        }
      }
    },
  );

  await t.test(
    "Round 33 Codex P1 & Opus P3: older failing managed reload does not suppress newer matching Local or Remote verification in either order",
    { timeout: 10_000 },
    async () => {
      for (const reloadKind of ["replacement", "checkpoint"] as const) {
        for (const order of ["reject-before-probe", "probe-before-reject"] as const) {
          const startupPaused = createDeferred();
          const startupRelease = createDeferred();
          const oldReloadPaused = createDeferred();
          const oldReloadRelease = createDeferred();
          const newerProbePaused = createDeferred();
          const newerProbeRelease = createDeferred();
          const newerProbeDone = createDeferred();
          const oldReloadIdx = reloadKind === "replacement" ? 4 : 3;
          const newerProbeIdx = reloadKind === "replacement" ? 5 : 4;
          const env = await makeRealEnv(
            {
              providers: [{ id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId }],
              defaultProvider: "L",
              useSameProviderForChatAndCompleter: true,
            },
            {
              onFetch: async (n, raw) => {
                if (n === 2) {
                  startupPaused.resolve();
                  await startupRelease.promise;
                }
                if (n === oldReloadIdx) {
                  oldReloadPaused.resolve();
                  await oldReloadRelease.promise;
                  throw new Error("older reload transient failure");
                }
                if (n === newerProbeIdx) {
                  newerProbePaused.resolve();
                  await newerProbeRelease.promise;
                  queueMicrotask(() => newerProbeDone.resolve());
                }
                return raw;
              },
            },
          );
          let opP: Promise<unknown>;
          if (reloadKind === "replacement") {
            opP = env.registry.reload(PLUGIN_ID);
          }
          installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
          await startupPaused.promise;
          if (reloadKind === "checkpoint") {
            opP = syncActiveLocalModelToSettings(env.settingsModel, qwenId);
          }
          await oldReloadPaused.promise;
          await env.registry.load(PLUGIN_ID, true);
          await newerProbePaused.promise;

          if (order === "reject-before-probe") {
            oldReloadRelease.resolve();
            await assert.rejects(() => opP!, /older reload transient failure|Failed to reload/);
            newerProbeRelease.resolve();
            await newerProbeDone.promise;
          } else {
            newerProbeRelease.resolve();
            await newerProbeDone.promise;
            for (let i = 0; i < 6; i++) await Promise.resolve();
            oldReloadRelease.resolve();
            await assert.rejects(() => opP!, /older reload transient failure|Failed to reload/);
          }
          for (let i = 0; i < 6; i++) await Promise.resolve();
          assert.equal(
            isBrowserLocalActiveInSettings(env.settingsModel),
            true,
            `${reloadKind}/${order}: newer clean Local verification must restore readiness`,
          );
          startupRelease.resolve();
        }
      }
    },
  );

  await t.test(
    "Round 33 Codex P2 & P3: standalone connector.fetch during paused managed reload does not suppress newer Local probe, post-startup replacement notifies Remote<->Local, and canReleaseRoutingLocks + monotonic rollback guards are enforced",
    { timeout: 10_000 },
    async () => {
      // Part A (Codex P2 + R33 P3): standalone connector.fetch AFTER a clean Local probe starts during paused replacement OR checkpoint reload
      for (const reloadKind of ["replacement", "checkpoint"] as const) {
        const startupPaused = createDeferred();
        const startupRelease = createDeferred();
        const pausedReloadEntered = createDeferred();
        const pausedReloadRelease = createDeferred();
        const newerProbePaused = createDeferred();
        const newerProbeRelease = createDeferred();
        const newerProbeDone = createDeferred();
        const pausedReloadIdx = reloadKind === "replacement" ? 4 : 3;
        const newerProbeIdx = reloadKind === "replacement" ? 5 : 4;
        const env = await makeRealEnv(
          {
            providers: [{ id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId }],
            defaultProvider: "L",
            useSameProviderForChatAndCompleter: true,
          },
          {
            onFetch: async (n, raw) => {
              if (n === 2) {
                startupPaused.resolve();
                await startupRelease.promise;
              }
              if (n === pausedReloadIdx) {
                pausedReloadEntered.resolve();
                await pausedReloadRelease.promise;
              }
              if (n === newerProbeIdx) {
                newerProbePaused.resolve();
                await newerProbeRelease.promise;
                queueMicrotask(() => newerProbeDone.resolve());
              }
              return raw;
            },
          },
        );
        let opP: Promise<unknown>;
        if (reloadKind === "replacement") {
          opP = env.registry.reload(PLUGIN_ID);
        }
        installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
        await startupPaused.promise;
        if (reloadKind === "checkpoint") {
          opP = syncActiveLocalModelToSettings(env.settingsModel, qwenId);
        }
        await pausedReloadEntered.promise;
        // Start clean Local probe BEFORE standalone connector.fetch (so depth-based classification
        // would advance latestManagedLoadFetchSeq past the probe and FAIL this assertion!).
        await env.registry.load(PLUGIN_ID, true);
        await newerProbePaused.promise;
        await (
          env.registry as unknown as { connector: { fetch: (id: string) => Promise<unknown> } }
        ).connector.fetch(PLUGIN_ID);
        newerProbeRelease.resolve();
        await newerProbeDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();
        assert.equal(
          isBrowserLocalActiveInSettings(env.settingsModel),
          true,
          `${reloadKind}: readiness must become true immediately while paused reload is still pending`,
        );
        pausedReloadRelease.resolve();
        startupRelease.resolve();
        await opP!.catch(() => {});
      }

      // Part B (Codex P3 #1): replacement reload changing Remote->Local and Local->Remote AFTER startup verification finishes notifies direct subscribers
      for (const [startDef, nextDef, expected] of [
        ["R", "L", [true]],
        ["L", "R", [false]],
      ] as const) {
        const startupDone = createDeferred();
        let nextRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: startDef,
            useSameProviderForChatAndCompleter: true,
          },
          null,
          2,
        );
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
            return { id: PLUGIN_ID, raw: nextRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: nextRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) nextRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector });
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        // Grab unwrapped reload BEFORE installing observer to trigger replacement path after startup finishes.
        const origReload = reg.reload.bind(reg);
        installPluginSettingsDurabilityObserver(sm);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const observed: boolean[] = [];
        const unsub = subscribeLocalAiSettingsChange(() => {
          observed.push(isBrowserLocalActiveInSettings(sm));
        });
        try {
          nextRaw = JSON.stringify(
            {
              providers: [
                { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
                { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
              ],
              defaultProvider: nextDef,
              useSameProviderForChatAndCompleter: true,
            },
            null,
            2,
          );
          await origReload(PLUGIN_ID);
          assert.deepEqual(
            observed,
            expected,
            `${startDef}->${nextDef}: direct subscriber must observe readiness change after startup verification`,
          );
        } finally {
          unsub();
        }
      }

      // Part C (Codex P3 #2): stale Remote startup probe resolving while newer Local managed reload is pending MUST NOT release locks (exercises canReleaseRoutingLocks!)
      {
        const startupPaused = createDeferred();
        const startupRelease = createDeferred();
        const startupDone = createDeferred();
        const newerReloadPaused = createDeferred();
        const newerReloadRelease = createDeferred();
        let durableRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
          },
          null,
          2,
        );
        const env = await makeRealEnv(
          JSON.parse(durableRaw) as Record<string, unknown>,
          {
            onFetch: async (n, raw) => {
              if (n === 2) {
                const staleRemote = raw;
                startupPaused.resolve();
                await startupRelease.promise;
                queueMicrotask(() => startupDone.resolve());
                return staleRemote;
              }
              if (n === 4) {
                newerReloadPaused.resolve();
                await newerReloadRelease.promise;
                return durableRaw;
              }
              return raw;
            },
          },
        );
        const preReloadP = env.registry.reload(PLUGIN_ID);
        installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
        await startupPaused.promise;
        durableRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "L",
            useSameProviderForChatAndCompleter: true,
          },
          null,
          2,
        );
        await newerReloadPaused.promise;
        // Release stale Remote startup probe #2 while newer Local replacement reload #4 is still pending!
        startupRelease.resolve();
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();
        assert.throws(
          () => env.providerRegistry.createChatModel!("openai", {}),
          /Blocked|uncertain|Zero-egress/i,
          "stale Remote probe must NOT release locks while newer managed reload is pending",
        );
        assert.equal(env.providerRegistry.createCompletionModel!("openai", {}), null);
        newerReloadRelease.resolve();
        await preReloadP;
        assert.equal(env.settingsModel.config?.defaultProvider, "L");
      }

      // Part D (Codex R33 P0 + P3 + Opus R31 P3 #1): concurrent Local save + failed reload validation
      // MUST fail closed (0 remote chat & completion calls BEFORE recovery reload) AND preserve monotonic
      // lastCommittedFetchSeq so an older pre-save managed payload cannot overwrite committed state.
      {
        const loadThrowPaused = createDeferred();
        const loadThrowRelease = createDeferred();
        const managedFetchPaused = createDeferred();
        const managedFetchRelease = createDeferred();
        const startupDone = createDeferred();
        let durableRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
          },
          null,
          2,
        );
        const localRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "L",
            useSameProviderForChatAndCompleter: true,
          },
          null,
          2,
        );
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) {
              queueMicrotask(() => startupDone.resolve());
            }
            if (fetchSeq === 3) {
              const stale = durableRaw;
              managedFetchPaused.resolve();
              await managedFetchRelease.promise;
              return { id: PLUGIN_ID, raw: stale, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            }
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) durableRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector }) as unknown as {
          plugins: Record<string, { raw: string; data: { composite: { defaultProvider?: string } } }>;
          _validate: (data: unknown) => Promise<void>;
          _load: (data: unknown) => Promise<void>;
          connector: { fetch: (id: string) => Promise<unknown>; save: (id: string, raw: string) => Promise<void> };
          load: (id: string, force?: boolean) => Promise<unknown>;
          reload: (id: string) => Promise<unknown>;
          set: (id: string, key: string, value: unknown) => Promise<void>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        let remoteChatCalls = 0;
        let remoteCompCalls = 0;
        const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
          ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
          [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
        ]);
        const provReg: GuardableProviderRegistryLike & {
          providers: Map<string, { id: string; name: string; models: string[] }>;
          getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
        } = {
          providers: providersMap,
          getProviderInfo: (id: string) => providersMap.get(id),
          createChatModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteChatCalls += 1;
              return { content: [{ type: "text", text: "ok" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
            },
            doStream: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteChatCalls += 1;
              return { stream: new ReadableStream({ start(c) { c.close(); } }) };
            },
          }),
          createCompletionModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) remoteCompCalls += 1;
              return { content: [{ type: "text", text: "ok()" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
            },
          }),
        };
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const origValidate = reg._validate.bind(reg);
        let failOnce = true;
        reg._validate = async (data: unknown) => {
          if (failOnce) {
            failOnce = false;
            loadThrowPaused.resolve();
            await loadThrowRelease.promise;
            throw new Error("simulated validation failure");
          }
          return origValidate(data);
        };

        const managedReloadP = reg.reload(PLUGIN_ID);
        await managedFetchPaused.promise;
        // Capture a pre-save managed payload (tagged with fetchSeq while activeManagedLoadDepth > 0)
        // BEFORE connector.save(localRaw) advances lastCommittedFetchSeq.
        const staleManagedPayload = await reg.connector.fetch(PLUGIN_ID);
        managedFetchRelease.resolve();
        await loadThrowPaused.promise;
        // Advance storageFetchSeq via standalone fetch and commit Local directly through connector.save.
        await reg.connector.fetch(PLUGIN_ID);
        await reg.connector.save(PLUGIN_ID, localRaw);
        loadThrowRelease.resolve();
        await assert.rejects(() => managedReloadP, /simulated validation failure/);

        // Codex R33 P0: BEFORE recovery reload, durable is Local while memory is Remote -> MUST fail closed (0 remote calls)!
        await mgr.generateResponse("test").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(remoteChatCalls, 0, "0 remote chat calls allowed before recovery reload");
        assert.equal(remoteCompCalls, 0, "0 remote completion calls allowed before recovery reload");

        // Codex R33 P3 + Opus R31 P3 #1: passing pre-save staleManagedPayload to _load MUST NOT
        // validate/commit stale Remote (managedRunToken + monotonic rollback guard forces fresh Local!).
        const validatedRaws: string[] = [];
        const origValidate2 = reg._validate.bind(reg);
        reg._validate = async (data: unknown) => {
          validatedRaws.push(String((data as { raw?: string })?.raw ?? ""));
          return origValidate2(data);
        };
        await reg._load(staleManagedPayload);
        assert.ok(
          validatedRaws.every((r) => r === localRaw),
          "pre-save managed payload must never commit stale Remote after concurrent Local save",
        );
        reg._validate = origValidate2;

        // Recovery reload converges cleanly to Local.
        await reg.reload(PLUGIN_ID);
        assert.equal(sm.config?.defaultProvider, "L", "reload after concurrent save + validation rollback must converge to Local");
        compGuard.dispose();
      }
    },
  );

  await t.test(
    "Round 34 Codex P1, P2, P3 & Opus P3: standalone fetch during reload _ready never deadlocks queue, completer-only replacement notifies direct subscribers, and failProbeClosed + superseded Local evidence are independently enforced",
    { timeout: 10_000 },
    async () => {
      // Part A (Codex R33 P1): standalone connector.fetch during SettingRegistry.reload's await _ready must NOT steal token or deadlock queue
      {
        const startupDone = createDeferred();
        const env = await makeRealEnv(
          {
            providers: [{ id: "R", name: "Remote", provider: "openai", model: "gpt-4" }],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          },
          {
            onFetch: async (n, raw) => {
              if (n === 2) queueMicrotask(() => startupDone.resolve());
              return raw;
            },
          },
        );
        installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const reloadP = env.registry.reload(PLUGIN_ID);
        await Promise.resolve();
        await Promise.resolve();
        await (
          env.registry as unknown as { connector: { fetch: (id: string) => Promise<unknown> } }
        ).connector.fetch(PLUGIN_ID);
        await reloadP;
        await env.registry.set(PLUGIN_ID, "toolsEnabled", false);
        assert.equal((env.settingsModel.config as { toolsEnabled?: boolean })?.toolsEnabled, false);
      }

      // Part B (Codex R33 P2 + Opus R33 P3): completer-only replacement reload (defaultProvider=L unchanged, useSame=false, activeCompleterProvider R<->L) notifies direct subscribers
      {
        const startupDone = createDeferred();
        let nextRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "L",
            useSameProviderForChatAndCompleter: false,
            activeCompleterProvider: "R",
          },
          null,
          2,
        );
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
            return { id: PLUGIN_ID, raw: nextRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: nextRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) nextRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector });
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const origReload = reg.reload.bind(reg);
        installPluginSettingsDurabilityObserver(sm);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();
        assert.equal(isBrowserLocalActiveInSettings(sm), false);

        const observed: boolean[] = [];
        const unsub = subscribeLocalAiSettingsChange(() => {
          observed.push(isBrowserLocalActiveInSettings(sm));
        });
        try {
          nextRaw = JSON.stringify(
            {
              providers: [
                { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
                { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
              ],
              defaultProvider: "L",
              useSameProviderForChatAndCompleter: false,
              activeCompleterProvider: "L",
            },
            null,
            2,
          );
          await origReload(PLUGIN_ID);
          assert.deepEqual(observed, [true], "completer R->L replacement must notify direct subscriber with [true]");

          nextRaw = JSON.stringify(
            {
              providers: [
                { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
                { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
              ],
              defaultProvider: "L",
              useSameProviderForChatAndCompleter: false,
              activeCompleterProvider: "R",
            },
            null,
            2,
          );
          await origReload(PLUGIN_ID);
          assert.deepEqual(observed, [true, false], "completer L->R replacement must notify direct subscriber with [true, false]");
        } finally {
          unsub();
        }
      }

      // Part C (Codex R33 P3 — failProbeClosed() ALONE, NO superseded Local probe):
      // Start Remote with non-routing toolsEnabled mismatch (so startup probe releases locks while
      // leaving the snapshot unverified), then run a SINGLE probe that rejects or returns invalid
      // JSON5 -> MUST reacquire fail-closed chat & completion locks.
      for (const failureKind of ["reject", "invalid-raw"] as const) {
        const startupDone = createDeferred();
        const failProbeDone = createDeferred();
        let durableRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          },
          null,
          2,
        );
        const env = await makeRealEnv(JSON.parse(durableRaw) as Record<string, unknown>, {
          onFetch: async (n, raw) => {
            if (n === 2) {
              queueMicrotask(() => startupDone.resolve());
              return durableRaw;
            }
            if (n === 3) {
              queueMicrotask(() => failProbeDone.resolve());
              if (failureKind === "reject") throw new Error("single probe rejected");
              return "{broken json5";
            }
            return raw;
          },
        });
        // Create non-routing toolsEnabled mismatch before installing guards so startup probe releases locks while unverified.
        durableRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: false,
          },
          null,
          2,
        );
        installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();
        // Verify locks were open before single failing probe.
        assert.ok(env.providerRegistry.createChatModel!("openai", {}));
        await env.registry.load(PLUGIN_ID, true);
        await failProbeDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();
        assert.throws(
          () => env.providerRegistry.createChatModel!("openai", {}),
          /Blocked|uncertain|Zero-egress/i,
          `${failureKind}: single failing probe must reacquire fail-closed chat lock`,
        );
        assert.equal(
          env.providerRegistry.createCompletionModel!("openai", {}),
          null,
          `${failureKind}: single failing probe must reacquire fail-closed completion lock`,
        );
      }

      // Part D (Codex R33 P3 — superseded Local probe evidence ALONE, NO failing probe):
      // Start Remote with non-routing toolsEnabled mismatch (locks open). Probe #3 captures Local (paused),
      // Probe #4 captures Remote (paused), managed reload #5 starts (paused, preventing Probe #4 from releasing locks).
      // Release superseded Local Probe #3 FIRST (must acquire both locks!), then release Remote Probe #4 (clears
      // startupProbePending without clearing locks). Removing superseded-probe handling leaves locks open!
      {
        const startupDone = createDeferred();
        const probe3Paused = createDeferred();
        const probe3Release = createDeferred();
        const probe3Done = createDeferred();
        const probe4Paused = createDeferred();
        const probe4Release = createDeferred();
        const probe4Done = createDeferred();
        const reload5Paused = createDeferred();
        const reload5Release = createDeferred();
        const mismatchRemoteRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: false,
          },
          null,
          2,
        );
        const localRaw = JSON.stringify(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "L",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: false,
          },
          null,
          2,
        );
        const env = await makeRealEnv(
          {
            providers: [
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          },
          {
            onFetch: async (n, raw) => {
              if (n === 2) {
                queueMicrotask(() => startupDone.resolve());
                return mismatchRemoteRaw;
              }
              if (n === 3) {
                probe3Paused.resolve();
                await probe3Release.promise;
                queueMicrotask(() => probe3Done.resolve());
                return localRaw;
              }
              if (n === 4) {
                probe4Paused.resolve();
                await probe4Release.promise;
                queueMicrotask(() => probe4Done.resolve());
                return mismatchRemoteRaw;
              }
              if (n === 5) {
                reload5Paused.resolve();
                await reload5Release.promise;
                return localRaw;
              }
              return raw;
            },
          },
        );
        installZeroEgressProviderRegistryGuard(env.providerRegistry, env.settingsModel, () => false);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();
        // Start Local probe #3 (paused), then Remote probe #4 (paused), then checkpoint reload #5 (paused).
        await env.registry.load(PLUGIN_ID, true);
        await probe3Paused.promise;
        await env.registry.load(PLUGIN_ID, true);
        await probe4Paused.promise;
        const checkpointP = syncActiveLocalModelToSettings(env.settingsModel, qwenId);
        await reload5Paused.promise;
        // Release superseded Local probe #3 FIRST (acquires locks!), then release Remote probe #4 (clears startupProbePending while #5 blocks lock release).
        probe3Release.resolve();
        await probe3Done.promise;
        probe4Release.resolve();
        await probe4Done.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();
        assert.throws(
          () => env.providerRegistry.createChatModel!("openai", {}),
          /Blocked|uncertain|Zero-egress/i,
          "superseded Local probe evidence must acquire fail-closed chat lock independently of failProbeClosed",
        );
        assert.equal(
          env.providerRegistry.createCompletionModel!("openai", {}),
          null,
          "superseded Local probe evidence must acquire fail-closed completion lock independently of failProbeClosed",
        );
        reload5Release.resolve();
        await checkpointP;
      }
    },
  );

  await t.test(
    "Round 35 Codex P0 #1/#2/#3 & Opus P2: equality-seq save+validation rollback, pre-install bound reload during managed reload, concurrent Local save during successful validation, and pending-_ready gap probe + external Local write",
    { timeout: 10_000 },
    async () => {
      const makeLocalAndRemoteProvReg = (counters: { chat: number; comp: number }) => {
        const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
          ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
          [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
        ]);
        const provReg: GuardableProviderRegistryLike & {
          providers: Map<string, { id: string; name: string; models: string[] }>;
          getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
        } = {
          providers: providersMap,
          getProviderInfo: (id: string) => providersMap.get(id),
          createChatModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.chat += 1;
              return { content: [{ type: "text", text: "ok" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
            },
            doStream: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.chat += 1;
              return { stream: new ReadableStream({ start(c) { c.close(); } }) };
            },
          }),
          createCompletionModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.comp += 1;
              return { content: [{ type: "text", text: "ok()" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
            },
          }),
        };
        return provReg;
      };

      const remoteRaw = JSON.stringify(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
        },
        null,
        2,
      );
      const localRaw = JSON.stringify(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
        },
        null,
        2,
      );

      // Part A (Codex R34 P0 #1): connector.save(Local) with NO intervening fetch during real invalid JSON5 validation
      // + delayed pre-install reload -> 0 remote chat & 0 remote completion calls.
      {
        const startupDone = createDeferred();
        const delayedPreFetchPaused = createDeferred();
        const delayedPreFetchRelease = createDeferred();
        const validatePaused = createDeferred();
        const validateRelease = createDeferred();
        let durableRaw = remoteRaw;
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
            if (fetchSeq === 3) {
              // Managed reload fetches invalid JSON5 so real SettingRegistry._validate fails.
              return { id: PLUGIN_ID, raw: "{invalid json5", schema, version: "0.22.0", data: { composite: {}, user: {} } };
            }
            if (fetchSeq === 4) {
              // Pre-install bound reload captures stale Remote during managed reload and pauses.
              delayedPreFetchPaused.resolve();
              await delayedPreFetchRelease.promise;
              return { id: PLUGIN_ID, raw: remoteRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            }
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) durableRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector }) as unknown as {
          _validate: (data: unknown) => Promise<void>;
          connector: { save: (id: string, raw: string) => Promise<void> };
          reload: (id: string) => Promise<unknown>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const preInstallReload = reg.reload.bind(reg);
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const origValidate = reg._validate.bind(reg);
        let pauseOnce = true;
        reg._validate = async (data: unknown) => {
          if (pauseOnce) {
            pauseOnce = false;
            validatePaused.resolve();
            await validateRelease.promise;
          }
          return origValidate(data);
        };
        const badReloadP = reg.reload(PLUGIN_ID);
        await validatePaused.promise;
        // Start pre-install bound reload (fetch #4, paused on stale Remote) and commit Local directly
        // with NO intervening fetch after #4!
        const delayedReloadP = preInstallReload(PLUGIN_ID);
        await delayedPreFetchPaused.promise;
        await reg.connector.save(PLUGIN_ID, localRaw);
        validateRelease.resolve();
        await assert.rejects(() => badReloadP);
        // Right after validation rejection: existing Remote manager & completer MUST both be locked!
        await mgr.generateResponse("after-reject").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part A (after reject): 0 remote chat calls");
        assert.equal(counters.comp, 0, "Part A (after reject): 0 remote completion calls");

        delayedPreFetchRelease.resolve();
        await delayedReloadP;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(sm.config?.defaultProvider, "L", "delayed pre-install reload must converge to durable Local");
        const freshMgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        await freshMgr.generateResponse("test").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part A: 0 remote chat calls");
        assert.equal(counters.comp, 0, "Part A: 0 remote completion calls");
        compGuard.dispose();
      }

      // Part B (Codex R34 P0 #2): pre-install bound reload invoked during a managed reload MUST NOT
      // overwrite an applied Local reload OR release locks after a failed reload (both variants).
      for (const variant of ["after-local-reload", "after-failed-reload"] as const) {
        let sharedDurableRaw = remoteRaw;
        const startupDone = createDeferred();
        const managedFetchPaused = createDeferred();
        const managedFetchRelease = createDeferred();
        const preBoundPaused = createDeferred();
        const preBoundRelease = createDeferred();
        let fetchCount1 = 0;
        const makeSharedConnector = (isFirst: boolean) => ({
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            if (isFirst) {
              fetchCount1 += 1;
              if (fetchCount1 === 2) queueMicrotask(() => startupDone.resolve());
              if (fetchCount1 === 3) {
                managedFetchPaused.resolve();
                await managedFetchRelease.promise;
                if (variant === "after-failed-reload") {
                  throw new Error("managed reload failed");
                }
                return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
              if (fetchCount1 === 4) {
                const stale = remoteRaw;
                preBoundPaused.resolve();
                await preBoundRelease.promise;
                return { id: PLUGIN_ID, raw: stale, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
            }
            return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) sharedDurableRaw = raw;
          },
          async remove() {},
        });
        const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) });
        const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
        const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
        const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
        for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const preBoundReload = reg1.reload.bind(reg1);
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm1, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm1, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm1, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const managedP = reg1.reload(PLUGIN_ID);
        await managedFetchPaused.promise;
        const preBoundP = preBoundReload(PLUGIN_ID);
        await preBoundPaused.promise;
        await reg2.set(PLUGIN_ID, "defaultProvider", "L");
        managedFetchRelease.resolve();
        if (variant === "after-failed-reload") {
          await assert.rejects(() => managedP, /managed reload failed/);
        } else {
          await managedP;
          assert.equal(sm1.config?.defaultProvider, "L");
        }
        preBoundRelease.resolve();
        await preBoundP;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(sm1.config?.defaultProvider, "L", `${variant}: must converge to Local`);
        const freshMgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        await freshMgr.generateResponse("test").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, `${variant}: 0 remote chat calls`);
        assert.equal(counters.comp, 0, `${variant}: 0 remote completion calls`);
        compGuard.dispose();
      }

      // Part C (Codex R34 P0 #3): concurrent connector.save(Local) DURING paused _validate that SUCCEEDS
      // -> 0 remote chat & completion calls BOTH during paused validation AND after successful completion.
      {
        const startupDone = createDeferred();
        const validatePaused = createDeferred();
        const validateRelease = createDeferred();
        let durableRaw = remoteRaw;
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) durableRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector }) as unknown as {
          _validate: (data: unknown) => Promise<void>;
          connector: { save: (id: string, raw: string) => Promise<void> };
          reload: (id: string) => Promise<unknown>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const origValidate = reg._validate.bind(reg);
        let pauseOnce = true;
        reg._validate = async (data: unknown) => {
          if (pauseOnce) {
            pauseOnce = false;
            validatePaused.resolve();
            await validateRelease.promise;
          }
          return origValidate(data);
        };
        const reloadP = reg.reload(PLUGIN_ID);
        await validatePaused.promise;
        await reg.connector.save(PLUGIN_ID, localRaw);
        // Check DURING paused validation: must already block remote dispatch!
        await mgr.generateResponse("during-validate").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part C (during paused validation): 0 remote chat calls");
        assert.equal(counters.comp, 0, "Part C (during paused validation): 0 remote completion calls");

        validateRelease.resolve();
        await reloadP;
        for (let i = 0; i < 6; i++) await Promise.resolve();
        // Check AFTER reload completes: must have retried fresh and converged to Local!
        assert.equal(sm.config?.defaultProvider, "L", "Part C: reload must retry fresh and converge to Local");
        const freshMgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        await freshMgr.generateResponse("after-validate").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part C (after completion): 0 remote chat calls");
        assert.equal(counters.comp, 0, "Part C (after completion): 0 remote completion calls");
        compGuard.dispose();
      }

      // Part D (Opus R34 P2): pending _ready + gap probe promoting Remote + external Local write + reload validation failure -> 0 remote chat & completion calls.
      {
        const startupPaused = createDeferred();
        const startupRelease = createDeferred();
        const readyGate = createDeferred();
        const gapProbeDone = createDeferred();
        let durableRaw = remoteRaw;
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 1) {
              return { id: PLUGIN_ID, raw: remoteRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            }
            if (fetchSeq === 2) {
              startupPaused.resolve();
              await startupRelease.promise;
              return { id: PLUGIN_ID, raw: remoteRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            }
            if (fetchSeq === 3) {
              queueMicrotask(() => gapProbeDone.resolve());
              return { id: PLUGIN_ID, raw: remoteRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            }
            // Fetch #4 (the checkpoint reload's actual read after _ready resolves) returns invalid JSON5 after external Local write!
            return { id: PLUGIN_ID, raw: "{broken json5", schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) durableRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector }) as unknown as {
          _ready: Promise<void>;
          _transform: (phase: string, plugin: unknown) => Promise<unknown>;
          load: (id: string, force?: boolean) => Promise<unknown>;
          reload: (id: string) => Promise<unknown>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
        await startupPaused.promise;

        // Start a force-transform `load(id, true)` BEFORE holding `_ready` pending, pause it in `_transform`,
        // start checkpoint reload (waiting on `_ready`), then release `load(id, true)` so its gap probe #3 runs!
        const ftPaused = createDeferred();
        const ftRelease = createDeferred();
        const origTransform = reg._transform.bind(reg);
        let pauseFtOnce = true;
        reg._transform = async (phase: string, plugin: unknown) => {
          if (pauseFtOnce) {
            pauseFtOnce = false;
            ftPaused.resolve();
            await ftRelease.promise;
          }
          return origTransform(phase, plugin);
        };
        const ftP = reg.load(PLUGIN_ID, true);
        await ftPaused.promise;

        reg._ready = readyGate.promise;
        const checkpointP = syncActiveLocalModelToSettings(sm, qwenId);
        for (let i = 0; i < 4; i++) await Promise.resolve();
        ftRelease.resolve();
        await ftP;
        await gapProbeDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();
        // External tab writes Local directly to shared storage (not through this tab's connector.save).
        durableRaw = localRaw;
        // Release _ready -> checkpoint reload fetches #4 (higher seq than gap probe #3) and fails validation!
        readyGate.resolve();
        await assert.rejects(() => checkpointP, /Failed to reload/);
        startupRelease.resolve();
        for (let i = 0; i < 6; i++) await Promise.resolve();

        await mgr.generateResponse("after-gap-failure").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part D: 0 remote chat calls after pending-_ready reload validation failure");
        assert.equal(counters.comp, 0, "Part D: 0 remote completion calls after pending-_ready reload validation failure");
        compGuard.dispose();
      }
    },
  );

  await t.test(
    "Round 36 Codex P0 #1/#2/#3 & Opus P0: direct Local save during managed write fetch/validation, pre-install bound reload queued behind or outliving managed validation, and pluginChanged Local save during managed reload",
    { timeout: 10_000 },
    async () => {
      const makeLocalAndRemoteProvReg = (counters: { chat: number; comp: number }) => {
        const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
          ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
          [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
        ]);
        const provReg: GuardableProviderRegistryLike & {
          providers: Map<string, { id: string; name: string; models: string[] }>;
          getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
        } = {
          providers: providersMap,
          getProviderInfo: (id: string) => providersMap.get(id),
          createChatModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.chat += 1;
              return { content: [{ type: "text", text: "ok" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
            },
            doStream: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.chat += 1;
              return { stream: new ReadableStream({ start(c) { c.close(); } }) };
            },
          }),
          createCompletionModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.comp += 1;
              return { content: [{ type: "text", text: "ok()" }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] };
            },
          }),
        };
        return provReg;
      };

      const remoteRaw = JSON.stringify(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        },
        null,
        2,
      );
      const localRaw = JSON.stringify(
        {
          providers: [
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        },
        null,
        2,
      );

      // Part A (Codex R35 P0 #1): direct connector.save(Local) during managed set("toolsEnabled", false)
      // in BOTH post-save fetch phase AND validation phase -> 0 remote chat & completion calls BOTH during and after write!
      for (const phase of ["fetch", "validate"] as const) {
        const startupDone = createDeferred();
        const phasePaused = createDeferred();
        const phaseRelease = createDeferred();
        let durableRaw = remoteRaw;
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
            if (fetchSeq === 3 && phase === "fetch") {
              const snap = durableRaw;
              phasePaused.resolve();
              await phaseRelease.promise;
              return { id: PLUGIN_ID, raw: snap, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            }
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) durableRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector }) as unknown as {
          _validate: (data: unknown) => Promise<void>;
          connector: { save: (id: string, raw: string) => Promise<void> };
          set: (id: string, key: string, value: unknown) => Promise<void>;
          reload: (id: string) => Promise<unknown>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        if (phase === "validate") {
          const origValidate = reg._validate.bind(reg);
          let pauseOnce = true;
          reg._validate = async (data: unknown) => {
            if (pauseOnce) {
              pauseOnce = false;
              phasePaused.resolve();
              await phaseRelease.promise;
            }
            return origValidate(data);
          };
        }

        const setP = reg.set(PLUGIN_ID, "toolsEnabled", false);
        await phasePaused.promise;
        await reg.connector.save(PLUGIN_ID, localRaw);

        // During managed write: must already block remote dispatch!
        await mgr.generateResponse("during-write").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, `Part A (${phase}, during): 0 remote chat calls`);
        assert.equal(counters.comp, 0, `Part A (${phase}, during): 0 remote completion calls`);

        phaseRelease.resolve();
        await setP;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        // After managed write: must remain fail-closed until fresh reload!
        await mgr.generateResponse("after-write").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, `Part A (${phase}, after): 0 remote chat calls`);
        assert.equal(counters.comp, 0, `Part A (${phase}, after): 0 remote completion calls`);
        compGuard.dispose();
      }

      // Part B (Opus R35 P0 + Codex R35 P0 #2 Case 2): bound Remote reload queued behind managed Local validation
      // inside the SAME managed attempt MUST NOT overwrite Local!
      {
        let sharedDurableRaw = remoteRaw;
        const startupDone = createDeferred();
        const managedFetchPaused = createDeferred();
        const managedFetchRelease = createDeferred();
        const preBoundFetchPaused = createDeferred();
        const preBoundFetchRelease = createDeferred();
        const localValidatePaused = createDeferred();
        const localValidateRelease = createDeferred();
        let fetchCount1 = 0;
        const makeSharedConnector = (isFirst: boolean) => ({
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            if (isFirst) {
              fetchCount1 += 1;
              if (fetchCount1 === 2) queueMicrotask(() => startupDone.resolve());
              if (fetchCount1 === 3) {
                managedFetchPaused.resolve();
                await managedFetchRelease.promise;
                return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
              if (fetchCount1 === 4) {
                const stale = remoteRaw;
                preBoundFetchPaused.resolve();
                await preBoundFetchRelease.promise;
                return { id: PLUGIN_ID, raw: stale, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
            }
            return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) sharedDurableRaw = raw;
          },
          async remove() {},
        });
        const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) }) as unknown as {
          _validate: (data: unknown) => Promise<void>;
          reload: (id: string) => Promise<unknown>;
        };
        const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
        const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
        const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
        for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const preBoundReload = reg1.reload.bind(reg1);
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm1, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm1, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm1, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const origValidate = reg1._validate.bind(reg1);
        let pauseLocalOnce = true;
        reg1._validate = async (data: unknown) => {
          if (pauseLocalOnce) {
            pauseLocalOnce = false;
            localValidatePaused.resolve();
            await localValidateRelease.promise;
          }
          return origValidate(data);
        };

        const managedP = reg1.reload(PLUGIN_ID);
        await managedFetchPaused.promise;
        const preBoundP = preBoundReload(PLUGIN_ID);
        await preBoundFetchPaused.promise;
        await reg2.set(PLUGIN_ID, "defaultProvider", "L");
        managedFetchRelease.resolve();
        await localValidatePaused.promise;
        // Release stale Remote preBound #4 while managed Local #3 is paused in _validate -> queues behind #3!
        preBoundFetchRelease.resolve();
        for (let i = 0; i < 6; i++) await Promise.resolve();
        localValidateRelease.resolve();
        await Promise.all([managedP, preBoundP]);
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(sm1.config?.defaultProvider, "L", "Part B: bound Remote queued behind Local validation must NOT overwrite Local");
        const freshMgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        await freshMgr.generateResponse("test").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part B: 0 remote chat calls");
        assert.equal(counters.comp, 0, "Part B: 0 remote completion calls");
        compGuard.dispose();
      }

      // Part C (Codex R35 P0 #2 Case 1): bound Remote enters _validate, reg2 commits Local,
      // managed reload fails (expiring token), then bound validation finishes -> 0 remote calls & converges to Local!
      {
        let sharedDurableRaw = remoteRaw;
        const startupDone = createDeferred();
        const managedFetchPaused = createDeferred();
        const managedFetchRelease = createDeferred();
        const boundValidatePaused = createDeferred();
        const boundValidateRelease = createDeferred();
        let fetchCount1 = 0;
        const makeSharedConnector = (isFirst: boolean) => ({
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            if (isFirst) {
              fetchCount1 += 1;
              if (fetchCount1 === 2) queueMicrotask(() => startupDone.resolve());
              if (fetchCount1 === 3) {
                managedFetchPaused.resolve();
                await managedFetchRelease.promise;
                throw new Error("managed reload failed");
              }
              if (fetchCount1 === 4) {
                return { id: PLUGIN_ID, raw: remoteRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
            }
            return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) sharedDurableRaw = raw;
          },
          async remove() {},
        });
        const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) }) as unknown as {
          _validate: (data: unknown) => Promise<void>;
          reload: (id: string) => Promise<unknown>;
        };
        const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
        const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
        const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
        for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const preBoundReload = reg1.reload.bind(reg1);
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm1, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm1, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm1, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const origValidate = reg1._validate.bind(reg1);
        let pauseBoundOnce = true;
        reg1._validate = async (data: unknown) => {
          if (pauseBoundOnce) {
            pauseBoundOnce = false;
            boundValidatePaused.resolve();
            await boundValidateRelease.promise;
          }
          return origValidate(data);
        };

        const managedP = reg1.reload(PLUGIN_ID);
        await managedFetchPaused.promise;
        const preBoundP = preBoundReload(PLUGIN_ID);
        await boundValidatePaused.promise;
        await reg2.set(PLUGIN_ID, "defaultProvider", "L");
        managedFetchRelease.resolve();
        await assert.rejects(() => managedP, /managed reload failed/);
        boundValidateRelease.resolve();
        await preBoundP;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(sm1.config?.defaultProvider, "L", "Part C: bound Remote outliving failed managed token must recover durable Local");
        const freshMgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        await freshMgr.generateResponse("test").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part C: 0 remote chat calls");
        assert.equal(counters.comp, 0, "Part C: 0 remote completion calls");
        compGuard.dispose();
      }

      // Part D (Codex R35 P0 #3): direct connector.save(Local) from a pluginChanged listener
      // during managed registry.reload() MUST NOT promote stale Remote or release locks!
      {
        const startupDone = createDeferred();
        let durableRaw = remoteRaw;
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) durableRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector }) as unknown as {
          connector: { save: (id: string, raw: string) => Promise<void> };
          pluginChanged: { connect: (fn: (sender: unknown, id: string) => void) => void };
          reload: (id: string) => Promise<unknown>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        let saveFromPluginChangedP: Promise<void> | undefined;
        let saveOnce = true;
        reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId === PLUGIN_ID && saveOnce) {
            saveOnce = false;
            saveFromPluginChangedP = reg.connector.save(PLUGIN_ID, localRaw);
          }
        });

        await reg.reload(PLUGIN_ID);
        await saveFromPluginChangedP;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(sm.config?.defaultProvider, "L", "Part D: pluginChanged Local save must trigger fresh retry to Local");
        const freshMgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        await freshMgr.generateResponse("test").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part D: 0 remote chat calls");
        assert.equal(counters.comp, 0, "Part D: 0 remote completion calls");
        compGuard.dispose();
      }
    },
  );

  await t.test(
    "Round 37: bound-first token consumption, pre-started external save, delayed pluginChanged save, no-deadlock managed retry, and post-fresh-load pluginChanged recovery",
    { timeout: 10_000 },
    async () => {
      const providers = [
        { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
      ];
      const remoteRaw = JSON.stringify({
        providers,
        defaultProvider: "R",
        useSameProviderForChatAndCompleter: true,
        toolsEnabled: true,
      });
      const localRaw = JSON.stringify({
        providers,
        defaultProvider: "L",
        useSameProviderForChatAndCompleter: true,
        toolsEnabled: true,
      });

      const makeLocalAndRemoteProvReg = (counters: { chat: number; comp: number }) => {
        const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
          ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
          [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
        ]);
        const provReg: GuardableProviderRegistryLike & {
          providers: Map<string, { id: string; name: string; models: string[] }>;
          getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
        } = {
          providers: providersMap,
          getProviderInfo: (id: string) => providersMap.get(id),
          createChatModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.chat += 1;
              return { content: [{ type: "text", text: "ok" }], finishReason: "stop", usage: {} };
            },
            doStream: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.chat += 1;
              return {
                stream: new ReadableStream({
                  start(c) {
                    c.enqueue({ type: "text-delta", id: "1", delta: "ok" });
                    c.enqueue({ type: "finish", finishReason: "stop", usage: {} });
                    c.close();
                  },
                }),
              };
            },
          }),
          createCompletionModel: (id: string) => ({
            specificationVersion: "v3",
            provider: id,
            modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
            supportedUrls: {},
            doGenerate: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.comp += 1;
              return { content: [{ type: "text", text: "ok" }], finishReason: "stop", usage: {} };
            },
            doStream: async () => {
              if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.comp += 1;
              return {
                stream: new ReadableStream({
                  start(c) {
                    c.enqueue({ type: "text-delta", id: "1", delta: "ok" });
                    c.enqueue({ type: "finish", finishReason: "stop", usage: {} });
                    c.close();
                  },
                }),
              };
            },
          }),
        };
        return provReg;
      };

      // Part A (Codex R36 P0 #1): pre-install bound Remote reload commits first consuming managed write token
      // -> managed write's Local fetch is superseded -> runSerializedWrite MUST fail closed (0 remote calls)!
      {
        let sharedDurableRaw = remoteRaw;
        const startupDone = createDeferred();
        const managedFetchPaused = createDeferred();
        const managedFetchRelease = createDeferred();
        const boundValidatePaused = createDeferred();
        const boundValidateRelease = createDeferred();
        let fetchCount1 = 0;
        const makeSharedConnector = (isFirst: boolean) => ({
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            if (isFirst) {
              fetchCount1 += 1;
              if (fetchCount1 === 2) queueMicrotask(() => startupDone.resolve());
              if (fetchCount1 === 3) {
                managedFetchPaused.resolve();
                await managedFetchRelease.promise;
                return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
              if (fetchCount1 === 4) {
                return { id: PLUGIN_ID, raw: remoteRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
            }
            return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) sharedDurableRaw = raw;
          },
          async remove() {},
        });
        const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) }) as unknown as {
          _validate: (data: unknown) => Promise<void>;
          reload: (id: string) => Promise<unknown>;
          set: (id: string, key: string, value: unknown) => Promise<void>;
        };
        const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
        const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
        const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
        for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const preBoundReload = reg1.reload.bind(reg1);
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm1, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm1, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm1, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const origValidate = reg1._validate.bind(reg1);
        let pauseOnce = true;
        reg1._validate = async (data: unknown) => {
          if (pauseOnce) {
            pauseOnce = false;
            boundValidatePaused.resolve();
            await boundValidateRelease.promise;
          }
          return origValidate(data);
        };

        const setP = reg1.set(PLUGIN_ID, "toolsEnabled", false);
        await managedFetchPaused.promise;
        const preBoundP = preBoundReload(PLUGIN_ID);
        await boundValidatePaused.promise;
        await reg2.set(PLUGIN_ID, "defaultProvider", "L");
        managedFetchRelease.resolve();
        for (let i = 0; i < 6; i++) await Promise.resolve();
        boundValidateRelease.resolve();
        await Promise.all([setP, preBoundP]);
        for (let i = 0; i < 6; i++) await Promise.resolve();

        await mgr.generateResponse("after-superseded-set").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part A: 0 remote chat calls after bound-first token consumption");
        assert.equal(counters.comp, 0, "Part A: 0 remote completion calls after bound-first token consumption");
        compGuard.dispose();
      }

      // Part B (Codex R37 P1 + Codex R36 P0 #2 + Opus R36 P0-1): external connector.save(Local) started BEFORE reg.set("toolsEnabled", false)
      // persists Local immediately while pending -> managed write MUST reject without overwriting Local, stay locked, then recover to Local!
      {
        let durableRaw = remoteRaw;
        const startupDone = createDeferred();
        const extSaveStarted = createDeferred();
        const extSaveRelease = createDeferred();
        let fetchSeq = 0;
        let saveSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id !== PLUGIN_ID) return;
            saveSeq += 1;
            durableRaw = raw;
            if (saveSeq === 1) {
              extSaveStarted.resolve();
              await extSaveRelease.promise;
            }
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector }) as unknown as {
          connector: { save: (id: string, raw: string) => Promise<void> };
          set: (id: string, key: string, value: unknown) => Promise<void>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        // Start external connector.save(Local) BEFORE reg.set("toolsEnabled", false)!
        const extSaveP = reg.connector.save(PLUGIN_ID, localRaw);
        await extSaveStarted.promise;

        await assert.rejects(
          () => reg.set(PLUGIN_ID, "toolsEnabled", false),
          /external storage save is in flight/,
          "Part B: managed write must abort instead of overwriting persisted Local",
        );
        assert.equal(durableRaw, localRaw, "Part B: persisted Local in storage must NOT be overwritten");

        await mgr.generateResponse("while-ext-pending").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part B: 0 remote chat calls while external save pending");
        assert.equal(counters.comp, 0, "Part B: 0 remote completion calls while external save pending");

        extSaveRelease.resolve();
        await extSaveP;
        for (let i = 0; i < 200 && sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(sm.config?.defaultProvider, "L", "Part B: automatic recovery converges to Local after external save settles");
        const freshMgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        await freshMgr.generateResponse("after-recovery").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part B: 0 remote chat calls after recovery");
        assert.equal(counters.comp, 0, "Part B: 0 remote completion calls after recovery");
        compGuard.dispose();
      }

      // Part C (Opus R37 P2-2 + Codex R36 P0 #3): delayed pluginChanged listener (0..4 microtask sweep)
      // starts connector.save(Local) persisting Local immediately while keeping promise pending -> MUST NOT clear locks!
      for (const delayTicks of [0, 1, 2, 3, 4]) {
        let durableRaw = remoteRaw;
        const startupDone = createDeferred();
        const delayedSaveStarted = createDeferred();
        const delayedSaveRelease = createDeferred();
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id !== PLUGIN_ID) return;
            durableRaw = raw;
            delayedSaveStarted.resolve();
            await delayedSaveRelease.promise;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector }) as unknown as {
          connector: { save: (id: string, raw: string) => Promise<void> };
          pluginChanged: { connect: (fn: (sender: unknown, id: string) => void) => void };
          reload: (id: string) => Promise<unknown>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        let delayedSaveP: Promise<void> | undefined;
        let triggerOnce = true;
        reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId === PLUGIN_ID && triggerOnce) {
            triggerOnce = false;
            void (async () => {
              for (let k = 0; k < delayTicks; k++) await Promise.resolve();
              delayedSaveP = reg.connector.save(PLUGIN_ID, localRaw);
            })();
          }
        });

        await reg.reload(PLUGIN_ID).catch(() => {});
        await delayedSaveStarted.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        // While delayed external save is STILL pending: must block remote chat & completions!
        await mgr.generateResponse("while-delayed-save-pending").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, `Part C (delay=${delayTicks}): 0 remote chat calls while delayed pluginChanged save is pending`);
        assert.equal(counters.comp, 0, `Part C (delay=${delayTicks}): 0 remote completion calls while delayed pluginChanged save is pending`);

        delayedSaveRelease.resolve();
        await delayedSaveP;
        compGuard.dispose();
      }

      // Part D (Codex R36 P1 + Opus R36 P0-2): pre-install bound reload finishes completely consuming token T
      // while managed reload (and separately managed set) fetch is paused -> NO DEADLOCK, converges cleanly!
      for (const opKind of ["reload", "set"] as const) {
        let sharedDurableRaw = remoteRaw;
        const startupDone = createDeferred();
        const managedFetchPaused = createDeferred();
        const managedFetchRelease = createDeferred();
        let fetchCount1 = 0;
        const makeSharedConnector = (isFirst: boolean) => ({
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            if (isFirst) {
              fetchCount1 += 1;
              if (fetchCount1 === 2) queueMicrotask(() => startupDone.resolve());
              if (fetchCount1 === 3) {
                managedFetchPaused.resolve();
                await managedFetchRelease.promise;
                return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
              }
            }
            return { id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: sharedDurableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) sharedDurableRaw = raw;
          },
          async remove() {},
        });
        const reg1 = new SettingRegistryCtor({ connector: makeSharedConnector(true) }) as unknown as {
          reload: (id: string) => Promise<unknown>;
          set: (id: string, key: string, value: unknown) => Promise<void>;
        };
        const reg2 = new SettingRegistryCtor({ connector: makeSharedConnector(false) });
        const sm1 = new AISettingsModelCtor({ settingRegistry: reg1 });
        const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
        for (let i = 0; i < 200 && (!sm1._settings || !sm2._settings); i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const preBoundReload = reg1.reload.bind(reg1);
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm1, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm1, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm1, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        const managedP =
          opKind === "reload"
            ? reg1.reload(PLUGIN_ID)
            : reg1.set(PLUGIN_ID, "toolsEnabled", false);
        await managedFetchPaused.promise;

        // Pre-install bound reload runs to completion, consuming activeManagedCommittedToken!
        await preBoundReload(PLUGIN_ID);
        await reg2.set(PLUGIN_ID, "defaultProvider", "L");

        // Releasing managed fetch MUST NOT deadlock controller.queue!
        managedFetchRelease.resolve();
        await managedP;
        if (opKind === "set") {
          // For `set`, must remain fail-closed until follow-up reload, and follow-up reload must NOT deadlock!
          await mgr.generateResponse("after-superseded-set-nodl").catch(() => {});
          await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
          assert.equal(counters.chat, 0, "Part D (set): 0 remote chat before follow-up reload");
          assert.equal(counters.comp, 0, "Part D (set): 0 remote comp before follow-up reload");
          await reg1.reload(PLUGIN_ID);
        }
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(sm1.config?.defaultProvider, "L", `Part D (${opKind}): converged to durable Local without deadlock`);
        const freshMgr = factory.createAgent({ settingsModel: sm1, providerRegistry: provReg, toolRegistry: toolReg });
        await freshMgr.generateResponse("after-converged").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, `Part D (${opKind}): 0 remote chat calls`);
        assert.equal(counters.comp, 0, `Part D (${opKind}): 0 remote completion calls`);
        compGuard.dispose();
      }

      // Part E (Codex R36 P2): pre-install bound reload (runFreshLoad) with synchronous connector.save(Local)
      // inside pluginChanged -> automatic recovery reload converges to Local with 0 remote calls!
      {
        let durableRaw = remoteRaw;
        const startupDone = createDeferred();
        let fetchSeq = 0;
        const connector = {
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            fetchSeq += 1;
            if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          async save(id: string, raw: string) {
            if (id === PLUGIN_ID) durableRaw = raw;
          },
          async remove() {},
        };
        const reg = new SettingRegistryCtor({ connector }) as unknown as {
          connector: { save: (id: string, raw: string) => Promise<void> };
          pluginChanged: { connect: (fn: (sender: unknown, id: string) => void) => void };
          reload: (id: string) => Promise<unknown>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        for (let i = 0; i < 200 && !sm._settings; i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const preBoundReload = reg.reload.bind(reg);
        const counters = { chat: 0, comp: 0 };
        const provReg = makeLocalAndRemoteProvReg(counters);
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
        const compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
        installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
        await startupDone.promise;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        let saveFromPluginChangedP: Promise<void> | undefined;
        let triggerOnce = true;
        reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId === PLUGIN_ID && triggerOnce) {
            triggerOnce = false;
            saveFromPluginChangedP = reg.connector.save(PLUGIN_ID, localRaw);
          }
        });

        await preBoundReload(PLUGIN_ID);
        await saveFromPluginChangedP;
        // Wait for automatic recovery reload to settle
        for (let i = 0; i < 200 && sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(sm.config?.defaultProvider, "L", "Part E: bound reload + pluginChanged Local save must automatically converge to Local");
        const freshMgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        await freshMgr.generateResponse("after-bound-pluginchanged").catch(() => {});
        await completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(counters.chat, 0, "Part E: 0 remote chat calls");
        assert.equal(counters.comp, 0, "Part E: 0 remote completion calls");
        compGuard.dispose();
      }
    },
  );

  await t.test(
    "Round 38–50: immediate lock on superseded managed payload, unmanaged settlement epoch check, matching external Local save, rejected external save, recovery-window managers, async/non-Promise external save recovery, upload switch consumption, non-emitting verification under managed writes, deferred recovery on all failed reload paths, startup probe user-data check, completer removal clearing, chained recovery, queued switch ownership/rollback, delayed re-entrant recovery cap, pre-bound reload notification timing, confirmed Local pin retention, reassigned Local IDs, awaited unrelated writes, delayed feedback fetches, adaptive recovery backoff, manager dispatch boundaries, and concurrent reload retry",
    { timeout: 90_000 },
    async () => {
      const providers = [
        { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
        { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
      ];
      const remoteRaw = JSON.stringify({
        providers,
        defaultProvider: "R",
        useSameProviderForChatAndCompleter: true,
        toolsEnabled: true,
      });
      const localRaw = JSON.stringify({
        providers,
        defaultProvider: "L",
        useSameProviderForChatAndCompleter: true,
        toolsEnabled: true,
      });

      const createRealFixture = async (opts: {
        initialRaw?: string;
        installGuards?: boolean;
        onFetch?: (n: number, currentRaw: string) => Promise<string>;
        onSave?: (n: number, raw: string, writeDurable: (r: string) => void) => Promise<void> | void;
      } = {}) => {
        let durableRaw = opts.initialRaw ?? remoteRaw;
        const startupDone = createDeferred();
        let fetchSeq = 0;
        let saveSeq = 0;
        const makeConnector = (isPrimary: boolean) => ({
          async fetch(id: string) {
            if (id !== PLUGIN_ID) return undefined;
            if (isPrimary) {
              fetchSeq += 1;
              if (fetchSeq === 2) queueMicrotask(() => startupDone.resolve());
              const raw = opts.onFetch ? await opts.onFetch(fetchSeq, durableRaw) : durableRaw;
              return { id: PLUGIN_ID, raw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
            }
            return { id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } };
          },
          async list() {
            return {
              ids: [PLUGIN_ID],
              values: [{ id: PLUGIN_ID, raw: durableRaw, schema, version: "0.22.0", data: { composite: {}, user: {} } }],
            };
          },
          save(id: string, raw: string) {
            if (id !== PLUGIN_ID) return Promise.resolve();
            if (!isPrimary) {
              durableRaw = raw;
              return Promise.resolve();
            }
            saveSeq += 1;
            if (opts.onSave) {
              return opts.onSave(saveSeq, raw, (r: string) => {
                durableRaw = r;
              });
            }
            durableRaw = raw;
            return Promise.resolve();
          },
          async remove() {},
        });

        const reg = new SettingRegistryCtor({ connector: makeConnector(true) }) as unknown as {
          connector: { save: (id: string, raw: string) => Promise<void>; fetch: (id: string) => Promise<unknown> };
          pluginChanged: { connect: (fn: (sender: unknown, id: string) => void) => void };
          _validate: (data: unknown) => Promise<void>;
          reload: (id: string) => Promise<unknown>;
          set: (id: string, key: string, value: unknown) => Promise<void>;
          remove: (id: string, key: string) => Promise<void>;
          upload: (id: string, raw: string) => Promise<void>;
        };
        const reg2 = new SettingRegistryCtor({ connector: makeConnector(false) }) as unknown as {
          set: (id: string, key: string, value: unknown) => Promise<void>;
        };
        const sm = new AISettingsModelCtor({ settingRegistry: reg });
        const sm2 = new AISettingsModelCtor({ settingRegistry: reg2 });
        for (let i = 0; i < 200 && (!sm._settings || !sm2._settings); i++) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const preBoundReload = reg.reload.bind(reg);
        const counters = { chat: 0, comp: 0, localChat: 0, localComp: 0 };
        const providersMap = new Map<string, { id: string; name: string; models: string[] }>([
          ["openai", { id: "openai", name: "OpenAI", models: ["gpt-4"] }],
          [BROWSER_LOCAL_PROVIDER_ID, { id: BROWSER_LOCAL_PROVIDER_ID, name: "Neurodesk Local", models: [qwenId] }],
        ]);
        const provReg: GuardableProviderRegistryLike & {
          providers: Map<string, { id: string; name: string; models: string[] }>;
          getProviderInfo: (id: string) => { id: string; name: string; models: string[] } | undefined;
        } = {
          providers: providersMap,
          getProviderInfo: (id: string) => providersMap.get(id),
          createChatModel: (id: string) => {
            const m = {
              specificationVersion: "v3",
              provider: id,
              modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
              supportedUrls: {},
              doGenerate: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.chat += 1;
                else counters.localChat += 1;
                return {
                  content: [{ type: "text", text: "ok" }],
                  finishReason: "stop",
                  usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
                };
              },
              doStream: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.chat += 1;
                else counters.localChat += 1;
                return {
                  stream: new ReadableStream({
                    start(c) {
                      c.enqueue({ type: "text-start", id: "1" });
                      c.enqueue({ type: "text-delta", id: "1", delta: "ok" });
                      c.enqueue({ type: "text-end", id: "1" });
                      c.enqueue({
                        type: "finish",
                        finishReason: { unified: "stop", raw: "stop" },
                        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
                      });
                      c.close();
                    },
                  }),
                };
              },
            };
            if (id === BROWSER_LOCAL_PROVIDER_ID) markBrowserLocalLanguageModel(m);
            return m;
          },
          createCompletionModel: (id: string) => {
            const m = {
              specificationVersion: "v3",
              provider: id,
              modelId: id === BROWSER_LOCAL_PROVIDER_ID ? qwenId : "gpt-4",
              supportedUrls: {},
              doGenerate: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.comp += 1;
                else counters.localComp += 1;
                return {
                  content: [{ type: "text", text: "ok" }],
                  finishReason: "stop",
                  usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
                };
              },
              doStream: async () => {
                if (id !== BROWSER_LOCAL_PROVIDER_ID) counters.comp += 1;
                else counters.localComp += 1;
                return {
                  stream: new ReadableStream({
                    start(c) {
                      c.enqueue({ type: "text-start", id: "1" });
                      c.enqueue({ type: "text-delta", id: "1", delta: "ok" });
                      c.enqueue({ type: "text-end", id: "1" });
                      c.enqueue({
                        type: "finish",
                        finishReason: { unified: "stop", raw: "stop" },
                        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
                      });
                      c.close();
                    },
                  }),
                };
              },
            };
            if (id === BROWSER_LOCAL_PROVIDER_ID) markBrowserLocalLanguageModel(m);
            return m;
          },
        };
        const toolReg = { tools: {}, namedTools: {}, getTools: () => ({}) };
        const factory = new AgentManagerFactoryCtor({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const mgr = factory.createAgent({ settingsModel: sm, providerRegistry: provReg, toolRegistry: toolReg });
        const completer = new AICompletionProviderCtor({ settingsModel: sm, providerRegistry: provReg });
        for (let i = 0; i < 6 && !completer._model; i++) await Promise.resolve();
        const runtime: LocalAiActivationRuntime = { getLiveManagers: () => factory._agentManagers };
        let compGuard: { dispose: () => void } | undefined;
        const installAllGuards = async (awaitStartup = true) => {
          installZeroEgressFactoryGuard(factory as never, { getLocalTool: () => undefined });
          compGuard = installZeroEgressCompletionManagerGuard({ inlineProviders: [completer] }, sm, () => false);
          installZeroEgressProviderRegistryGuard(provReg, sm, () => false, runtime);
          if (awaitStartup) {
            await startupDone.promise;
            for (let i = 0; i < 6; i++) await Promise.resolve();
          }
        };
        if (opts.installGuards !== false) {
          await installAllGuards(true);
        }
        return {
          reg,
          reg2,
          sm,
          provReg,
          toolReg,
          factory,
          mgr,
          completer,
          preBoundReload,
          counters,
          getDurableRaw: () => durableRaw,
          installAllGuards,
          dispose: () => compGuard?.dispose(),
        };
      };

      // R38-A (Codex P0-1): superseded managed payload MUST acquire routing locks BEFORE _load resolves / pluginChanged fires
      for (const opKind of ["set", "reload"] as const) {
        const managedFetchPaused = createDeferred();
        const managedFetchRelease = createDeferred();
        const fx = await createRealFixture({
          onFetch: async (n, curRaw) => {
            if (n === 3) {
              managedFetchPaused.resolve();
              await managedFetchRelease.promise;
            }
            return curRaw;
          },
        });
        const managedP =
          opKind === "set"
            ? fx.reg.set(PLUGIN_ID, "toolsEnabled", false)
            : fx.reg.reload(PLUGIN_ID);
        await managedFetchPaused.promise;
        await fx.preBoundReload(PLUGIN_ID);
        await fx.reg2.set(PLUGIN_ID, "defaultProvider", "L");

        const signalDispatches: Array<Promise<unknown>> = [];
        let observeOnce = true;
        fx.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId === PLUGIN_ID && observeOnce) {
            observeOnce = false;
            signalDispatches.push(fx.mgr.generateResponse("in-pluginChanged").catch(() => {}));
            signalDispatches.push(fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} }));
          }
        });

        managedFetchRelease.resolve();
        await managedP;
        await Promise.all(signalDispatches);
        assert.equal(fx.counters.chat, 0, `R38-A (${opKind}): 0 remote chat calls inside pluginChanged`);
        assert.equal(fx.counters.comp, 0, `R38-A (${opKind}): 0 remote completion calls inside pluginChanged`);
        fx.dispose();
      }

      // R38-B (Codex P0-2): unmanaged Remote toolsEnabled save + sync/1-microtask pluginChanged connector.save(Local)
      // MUST NOT clear newer external Local locks on unmanaged settlement fast path!
      for (const delayTicks of [0, 1]) {
        const unmSavePaused = createDeferred();
        const unmSaveRelease = createDeferred();
        const fx = await createRealFixture({
          installGuards: false,
          onSave: async (n, raw, writeDurable) => {
            if (n === 1) {
              unmSavePaused.resolve();
              await unmSaveRelease.promise;
            }
            writeDurable(raw);
          },
        });
        const unmSaveP = fx.reg.set(PLUGIN_ID, "toolsEnabled", false);
        await unmSavePaused.promise;
        await fx.installAllGuards(false);

        let extSaveP: Promise<void> | undefined;
        let saveTriggered = false;
        fx.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId === PLUGIN_ID && !saveTriggered) {
            saveTriggered = true;
            void (async () => {
              for (let k = 0; k < delayTicks; k++) await Promise.resolve();
              extSaveP = fx.reg.connector.save(PLUGIN_ID, localRaw);
            })();
          }
        });

        unmSaveRelease.resolve();
        await unmSaveP;
        for (let i = 0; i < 10 && !extSaveP; i++) await Promise.resolve();
        await extSaveP;
        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(fx.sm.config?.defaultProvider, "L", `R38-B (delay=${delayTicks}): converged to durable Local`);
        const freshMgr = fx.factory.createAgent({ settingsModel: fx.sm, providerRegistry: fx.provReg, toolRegistry: fx.toolReg });
        await freshMgr.generateResponse("after-unm-ext").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, `R38-B (delay=${delayTicks}): 0 remote chat calls`);
        assert.equal(fx.counters.comp, 0, `R38-B (delay=${delayTicks}): 0 remote completion calls`);
        fx.dispose();
      }

      // R38-C (Codex P0-3): starting from verified Local, paused managed Local->Remote switch overlapped by
      // matching external Local save MUST NOT expose Remote in pluginChanged (cached or fresh models)!
      {
        const postSaveFetchPaused = createDeferred();
        const postSaveFetchRelease = createDeferred();
        const extSaveStarted = createDeferred();
        const extSaveRelease = createDeferred();
        let capturedRemote = "";
        let pauseNextFetch = false;
        let pauseNextSave = false;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            if (pauseNextFetch) {
              pauseNextFetch = false;
              capturedRemote = curRaw;
              postSaveFetchPaused.resolve();
              await postSaveFetchRelease.promise;
              return capturedRemote;
            }
            return curRaw;
          },
          onSave: async (_n, raw, writeDurable) => {
            writeDurable(raw);
            if (pauseNextSave) {
              pauseNextSave = false;
              extSaveStarted.resolve();
              await extSaveRelease.promise;
            }
          },
        });

        // Pre-warm guarded remote chat & completion model wrappers while Remote is active,
        // then switch cleanly to verified Local!
        const cachedChat = fx.provReg.createChatModel!("openai", {});
        const cachedComp = fx.provReg.createCompletionModel!("openai", {});
        await fx.reg.set(PLUGIN_ID, "defaultProvider", "L");
        assert.equal(fx.sm.config?.defaultProvider, "L", "R38-C setup: verified Local");

        pauseNextFetch = true;
        const switchP = fx.reg.set(PLUGIN_ID, "defaultProvider", "R");
        await postSaveFetchPaused.promise;

        // Start external Local save (matches existing Local data.user!) while holding promise pending
        pauseNextSave = true;
        const extSaveP = fx.reg.connector.save(PLUGIN_ID, localRaw);
        await extSaveStarted.promise;

        const signalChecks: Array<Promise<unknown>> = [];
        fx.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID) return;
          const freshChat = (() => {
            try {
              return fx.provReg.createChatModel!("openai", {});
            } catch {
              return null;
            }
          })();
          if (freshChat && typeof (freshChat as { doGenerate?: () => Promise<unknown> }).doGenerate === "function") {
            signalChecks.push((freshChat as { doGenerate: () => Promise<unknown> }).doGenerate().catch(() => {}));
          }
          if (cachedChat && typeof (cachedChat as { doGenerate?: () => Promise<unknown> }).doGenerate === "function") {
            signalChecks.push((cachedChat as { doGenerate: () => Promise<unknown> }).doGenerate().catch(() => {}));
          }
          if (cachedComp && typeof (cachedComp as { doGenerate?: () => Promise<unknown> }).doGenerate === "function") {
            signalChecks.push((cachedComp as { doGenerate: () => Promise<unknown> }).doGenerate().catch(() => {}));
          }
          signalChecks.push(fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} }));
        });

        postSaveFetchRelease.resolve();
        await switchP;
        await Promise.all(signalChecks);
        assert.equal(fx.counters.chat, 0, "R38-C: 0 remote chat calls during matching external Local save");
        assert.equal(fx.counters.comp, 0, "R38-C: 0 remote completion calls during matching external Local save");

        extSaveRelease.resolve();
        await extSaveP;
        fx.dispose();
      }

      // R38-D (Codex P0-4): external Local save starts before reload, persists Local and REJECTS during reload
      // -> BOTH managed and bound reloads MUST reject stale Remote and converge to Local!
      for (const reloadKind of ["managed", "bound"] as const) {
        const extSaveStarted = createDeferred();
        const extSaveRelease = createDeferred();
        const reloadFetchCaptured = createDeferred();
        const reloadFetchRelease = createDeferred();
        let capturedStale = "";
        const fx = await createRealFixture({
          onFetch: async (n, curRaw) => {
            if (n === 3) {
              capturedStale = curRaw;
              reloadFetchCaptured.resolve();
              await reloadFetchRelease.promise;
              return capturedStale;
            }
            return curRaw;
          },
          onSave: async (n, raw, writeDurable) => {
            if (n === 1) {
              extSaveStarted.resolve();
              await extSaveRelease.promise;
              writeDurable(raw);
              throw new Error("simulated post-persist connector rejection");
            }
            writeDurable(raw);
          },
        });

        const extSaveP = fx.reg.connector.save(PLUGIN_ID, localRaw).catch(() => "rejected");
        await extSaveStarted.promise;

        const reloadP =
          reloadKind === "managed"
            ? fx.reg.reload(PLUGIN_ID)
            : fx.preBoundReload(PLUGIN_ID);
        await reloadFetchCaptured.promise;

        // Persist Local then reject external save BEFORE releasing stale Remote fetch!
        extSaveRelease.resolve();
        assert.equal(await extSaveP, "rejected");

        reloadFetchRelease.resolve();
        await reloadP;
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(fx.sm.config?.defaultProvider, "L", `R38-D (${reloadKind}): must reject stale Remote after post-persist save rejection`);
        const freshMgr = fx.factory.createAgent({ settingsModel: fx.sm, providerRegistry: fx.provReg, toolRegistry: fx.toolReg });
        await freshMgr.generateResponse("after-rejected-persist").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, `R38-D (${reloadKind}): 0 remote chat calls`);
        assert.equal(fx.counters.comp, 0, `R38-D (${reloadKind}): 0 remote completion calls`);
        fx.dispose();
      }

      // R38-E (Codex P0-5 + Codex P2 + Opus P2-1 + Opus P3-1):
      // Async pluginChanged listeners (N = 0, 1, 3, 10 microtasks + non-Promise connector save) MUST recover to Local,
      // reconcile implicit managers created during recovery onto Local, and preserve genuine explicit overrides!
      for (const mode of [
        { delayTicks: 0, nonPromiseSave: false },
        { delayTicks: 1, nonPromiseSave: false },
        { delayTicks: 3, nonPromiseSave: false },
        { delayTicks: 10, nonPromiseSave: false },
        { delayTicks: 1, nonPromiseSave: true },
      ]) {
        const fx = await createRealFixture({
          onSave: (_n, raw, writeDurable) => {
            writeDurable(raw);
            if (mode.nonPromiseSave) return undefined;
            return Promise.resolve();
          },
        });

        let saveSettled = createDeferred();
        let triggered = false;
        fx.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId === PLUGIN_ID && !triggered) {
            triggered = true;
            void (async () => {
              for (let k = 0; k < mode.delayTicks; k++) await Promise.resolve();
              await fx.reg.connector.save(PLUGIN_ID, localRaw);
              saveSettled.resolve();
            })();
          }
        });

        await fx.preBoundReload(PLUGIN_ID);
        await saveSettled.promise;

        // Immediately after external save settles (BEFORE automatic recovery finishes):
        // create BOTH an implicit-default manager and an explicit-override manager!
        const mImplicit = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        const mExplicit = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "R",
        } as never) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
        };

        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        for (let i = 0; i < 10; i++) await Promise.resolve();

        const label = `R38-E (delay=${mode.delayTicks}, nonPromise=${mode.nonPromiseSave})`;
        assert.equal(fx.sm.config?.defaultProvider, "L", `${label}: automatic recovery converges to Local`);
        assert.equal(mImplicit._activeProvider, "", `${label}: implicit mid-recovery manager cleared to inherit Local`);
        assert.equal(mImplicit.activeProvider, "L", `${label}: implicit mid-recovery manager resolves to Local`);
        assert.equal(mExplicit._activeProvider, "R", `${label}: genuine explicit override preserved`);

        await mImplicit.generateResponse("after-recovery-implicit").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, `${label}: 0 remote chat calls from reconciled mid-recovery manager`);
        assert.equal(fx.counters.comp, 0, `${label}: 0 remote completion calls`);
        fx.dispose();
      }

      // R39-A (Codex R38 P0-1): identical external connector.save(settings.raw) started before
      // SettingRegistry._save executes MUST NOT steal managed-save ownership!
      {
        const delayedExtStarted = createDeferred();
        const delayedExtRelease = createDeferred();
        let interceptFirstSave = true;
        const fx = await createRealFixture({
          onSave: async (_n, raw, writeDurable) => {
            if (interceptFirstSave) {
              interceptFirstSave = false;
              delayedExtStarted.resolve();
              await delayedExtRelease.promise;
            }
            writeDurable(raw);
          },
        });

        // Start managed Remote -> Local switch; yield until settings.raw contains defaultProvider === "L"
        // (before _save's queued connector.save executes), then fire an external save with identical raw!
        const switchToLocalP = fx.reg.set(PLUGIN_ID, "defaultProvider", "L");
        let rawWithLocal = "";
        for (let i = 0; i < 10; i++) {
          await Promise.resolve();
          const cur = (fx.sm._settings as { plugin?: { raw?: string } })?.plugin?.raw ?? "";
          if (/"defaultProvider"\s*:\s*"L"/.test(cur)) {
            rawWithLocal = cur;
            break;
          }
        }
        assert.ok(rawWithLocal.length > 0, "R39-A setup: settings.raw updated to defaultProvider=L before _save");
        const extIdenticalP = fx.reg.connector.save(PLUGIN_ID, rawWithLocal);
        await delayedExtStarted.promise;

        // Managed Remote -> Local completes (or aborts due to overlapping external save);
        // either way, once we release extIdenticalP after a Remote switch, Local MUST win!
        await switchToLocalP.catch(() => {});
        await fx.reg.set(PLUGIN_ID, "defaultProvider", "R").catch(() => {});
        delayedExtRelease.resolve();
        await extIdenticalP;
        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        for (let i = 0; i < 8; i++) await Promise.resolve();

        assert.equal(fx.sm.config?.defaultProvider, "L", "R39-A: identical external Local save must not be misclassified as managed");
        const freshMgr = fx.factory.createAgent({ settingsModel: fx.sm, providerRegistry: fx.provReg, toolRegistry: fx.toolReg });
        await freshMgr.generateResponse("after-r39a").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R39-A: 0 remote chat calls");
        assert.equal(fx.counters.comp, 0, "R39-A: 0 remote completion calls");
        fx.dispose();
      }

      // R39-B (Codex R38 P0-2 + Opus R38 cosmetic P3): implicit manager created inside superseded
      // Remote pluginChanged during automatic recovery MUST reconcile back to Local & emit activeProviderChanged,
      // while genuine explicit overrides are preserved!
      {
        const valPaused = createDeferred();
        const valRelease = createDeferred();
        const fx = await createRealFixture({ initialRaw: localRaw });
        const origValidate = fx.reg._validate.bind(fx.reg);
        let pauseRemoteVal = true;
        fx.reg._validate = async (data: unknown) => {
          const rawStr = (data as { raw?: string })?.raw ?? "";
          if (pauseRemoteVal && rawStr.includes('"defaultProvider":"R"')) {
            pauseRemoteVal = false;
            const res = await origValidate(data);
            valPaused.resolve();
            await valRelease.promise;
            return res;
          }
          return origValidate(data);
        };

        type SupersededMgr = {
          _activeProvider: string;
          readonly activeProvider: string;
          activeProviderChanged?: { connect: (fn: (_s: unknown, v: string) => void) => void };
          generateResponse: (msg: string) => Promise<void>;
        };
        let mSuperseded: SupersededMgr | undefined;
        let mExplicitSuperseded: { _activeProvider: string } | undefined;
        const providerChangeEvents: string[] = [];
        fx.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId === PLUGIN_ID && !mSuperseded && fx.sm.config?.defaultProvider === "R") {
            const created = fx.factory.createAgent({
              settingsModel: fx.sm,
              providerRegistry: fx.provReg,
              toolRegistry: fx.toolReg,
            }) as unknown as SupersededMgr;
            mSuperseded = created;
            created.activeProviderChanged?.connect((_s: unknown, v: string) => {
              providerChangeEvents.push(v);
            });
            mExplicitSuperseded = fx.factory.createAgent({
              settingsModel: fx.sm,
              providerRegistry: fx.provReg,
              toolRegistry: fx.toolReg,
              activeProvider: "R",
            } as never) as unknown as { _activeProvider: string };
          }
        });

        // External Remote save triggers automatic recovery; while Remote is in _validate,
        // a second external Local save supersedes it!
        await fx.reg.connector.save(PLUGIN_ID, remoteRaw);
        await valPaused.promise;
        await fx.reg.connector.save(PLUGIN_ID, localRaw);
        valRelease.resolve();

        for (
          let i = 0;
          i < 200 &&
          (!mSuperseded ||
            fx.sm.config?.defaultProvider !== "L" ||
            mSuperseded._activeProvider !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }
        for (let i = 0; i < 10; i++) await Promise.resolve();

        assert.ok(mSuperseded, "R39-B: superseded pluginChanged must have created implicit manager");
        assert.equal(fx.sm.config?.defaultProvider, "L", "R39-B: converged to durable Local");
        assert.equal(mSuperseded._activeProvider, "", "R39-B: superseded implicit manager cleared to inherit Local");
        assert.equal(mSuperseded.activeProvider, "L", "R39-B: superseded implicit manager resolves to Local");
        assert.ok(providerChangeEvents.includes("L"), "R39-B: activeProviderChanged emitted with Local");
        assert.equal(mExplicitSuperseded?._activeProvider, "R", "R39-B: genuine explicit override preserved");
        await mSuperseded.generateResponse("after-r39b").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R39-B: 0 remote chat calls");
        assert.equal(fx.counters.comp, 0, "R39-B: 0 remote completion calls");
        fx.dispose();
      }

      // R39-C (Codex R38 P1-1): external Local save started 2 microtasks AFTER reg.set("toolsEnabled", false)
      // (before SettingRegistry's queued connector.save executes) MUST abort managed write BEFORE touching storage!
      {
        const extSaveStarted = createDeferred();
        const extSaveRelease = createDeferred();
        let pauseFirstSave = true;
        const fx = await createRealFixture({
          onSave: async (_n, raw, writeDurable) => {
            writeDurable(raw);
            if (pauseFirstSave) {
              pauseFirstSave = false;
              extSaveStarted.resolve();
              await extSaveRelease.promise;
            }
          },
        });

        const setP = fx.reg.set(PLUGIN_ID, "toolsEnabled", false);
        await Promise.resolve();
        await Promise.resolve();
        const extLocalP = fx.reg.connector.save(PLUGIN_ID, localRaw);
        await extSaveStarted.promise;

        await assert.rejects(
          () => setP,
          /external storage save overlapped|external storage save is in flight/i,
          "R39-C: managed write must abort before overwriting persisted Local",
        );
        assert.equal(fx.getDurableRaw(), localRaw, "R39-C: persisted Local in storage MUST NOT be overwritten");

        await fx.mgr.generateResponse("during-r39c").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R39-C: 0 remote chat calls while external Local pending");
        assert.equal(fx.counters.comp, 0, "R39-C: 0 remote completion calls while external Local pending");

        extSaveRelease.resolve();
        await extLocalP;
        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(fx.sm.config?.defaultProvider, "L", "R39-C: automatic recovery converges to Local");
        fx.dispose();
      }

      // R39-D (Codex R38 P1-2 + Opus R38 P3): external save settling inside managed write's pluginChanged
      // MUST retain pending recovery and run automatically once managed write drains (both Local and Remote-only)!
      {
        // Local variant
        const fxL = await createRealFixture();
        let extLocalP: Promise<void> | undefined;
        let fired = false;
        fxL.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId === PLUGIN_ID && !fired) {
            fired = true;
            extLocalP = fxL.reg.connector.save(PLUGIN_ID, localRaw);
          }
        });
        await fxL.reg.set(PLUGIN_ID, "toolsEnabled", false);
        await extLocalP;
        for (let i = 0; i < 200 && fxL.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(fxL.sm.config?.defaultProvider, "L", "R39-D (Local): deferred recovery converges to Local");
        const freshL = fxL.factory.createAgent({ settingsModel: fxL.sm, providerRegistry: fxL.provReg, toolRegistry: fxL.toolReg });
        await freshL.generateResponse("after-r39d-local").catch(() => {});
        await fxL.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fxL.counters.chat, 0, "R39-D (Local): 0 remote chat calls");
        assert.equal(fxL.counters.comp, 0, "R39-D (Local): 0 remote completion calls");
        fxL.dispose();

        // Remote-only harmless variant (Opus R38 P3)
        const remoteRaw2 = JSON.stringify({
          providers,
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: false,
          systemPrompt: "harmless-external-update",
        });
        const fxR = await createRealFixture();
        let extRemoteP: Promise<void> | undefined;
        let firedR = false;
        fxR.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId === PLUGIN_ID && !firedR) {
            firedR = true;
            extRemoteP = fxR.reg.connector.save(PLUGIN_ID, remoteRaw2);
          }
        });
        await fxR.reg.set(PLUGIN_ID, "toolsEnabled", false);
        await extRemoteP;
        const readSysPrompt = () =>
          (fxR.sm.config as Record<string, unknown> | undefined)?.systemPrompt;
        for (let i = 0; i < 200 && readSysPrompt() !== "harmless-external-update"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        for (let i = 0; i < 10; i++) await Promise.resolve();
        assert.equal(readSysPrompt(), "harmless-external-update", "R39-D (Remote): deferred recovery applies harmless external Remote save");
        await fxR.mgr.generateResponse("after-r39d-remote");
        await fxR.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fxR.counters.chat, 1, "R39-D (Remote): legitimate Remote chat unlocked after deferred recovery");
        assert.equal(fxR.counters.comp, 1, "R39-D (Remote): legitimate Remote completion unlocked after deferred recovery");
        fxR.dispose();
      }

      // R39-E (Codex R38 P2): delayed pluginChanged listener (3 and 10 microtasks) saving unchanged raw settings
      // MUST use non-emitting read-only verification and NEVER enter an unbounded recovery loop!
      for (const delayTicks of [3, 10]) {
        let saveCount = 0;
        let notifyCount = 0;
        const fx = await createRealFixture({
          onSave: (_n, raw, writeDurable) => {
            saveCount += 1;
            writeDurable(raw);
            return Promise.resolve();
          },
        });
        fx.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID) return;
          notifyCount += 1;
          if (notifyCount > 16) return; // safety cap in test
          void (async () => {
            for (let k = 0; k < delayTicks; k++) await Promise.resolve();
            const curRaw = (fx.sm._settings as { plugin?: { raw?: string } })?.plugin?.raw ?? remoteRaw;
            await fx.reg.connector.save(PLUGIN_ID, curRaw);
          })();
        });

        await fx.reg.reload(PLUGIN_ID);
        await new Promise((r) => setTimeout(r, 50));

        assert.ok(saveCount <= 2, `R39-E (delay=${delayTicks}): expected <= 2 saves, got ${saveCount}`);
        assert.ok(notifyCount <= 2, `R39-E (delay=${delayTicks}): expected <= 2 pluginChanged notifications, got ${notifyCount}`);
        await fx.mgr.generateResponse("after-r39e");
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 1, `R39-E (delay=${delayTicks}): Remote chat stays unlocked`);
        assert.equal(fx.counters.comp, 1, `R39-E (delay=${delayTicks}): Remote completion stays unlocked`);
        fx.dispose();
      }

      // R40-A (Codex R39 P0-1 + Opus R39 P3 #1): unchanged external Remote save MUST NOT release locks
      // while a pre-install unmanaged Local save remains pending!
      {
        const preLocalPaused = createDeferred();
        const preLocalAllowPersist = createDeferred();
        const preLocalFinish = createDeferred();
        const preRemoteRelease = createDeferred();
        let saveNum = 0;
        const fx = await createRealFixture({
          installGuards: false,
          onSave: async (_n, raw, writeDurable) => {
            saveNum += 1;
            const myNum = saveNum;
            if (myNum === 1) {
              // Pre-install Local save: pause before persisting, then persist Local while staying pending!
              preLocalPaused.resolve();
              await preLocalAllowPersist.promise;
              writeDurable(raw);
              await preLocalFinish.promise;
              return;
            }
            if (myNum === 2) {
              // Queued pre-install Remote save (stays behind #1) or external unchanged Remote save
              writeDurable(raw);
              return;
            }
            await preRemoteRelease.promise;
            writeDurable(raw);
          },
        });

        const preLocalP = fx.reg.set(PLUGIN_ID, "defaultProvider", "L");
        const preRemoteP = fx.reg.set(PLUGIN_ID, "defaultProvider", "R");
        await preLocalPaused.promise;
        await fx.installAllGuards(false);

        // Unchanged external Remote save while pre-install Local save is still pending!
        await fx.reg.connector.save(PLUGIN_ID, remoteRaw);
        // Allow pre-install Local save to persist Local while remaining pending!
        preLocalAllowPersist.resolve();
        for (let i = 0; i < 15; i++) await Promise.resolve();
        await new Promise((r) => setTimeout(r, 15));

        await fx.mgr.generateResponse("r40a-during-pending-local").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R40-A: 0 remote chat calls while pre-install Local save pending");
        assert.equal(fx.counters.comp, 0, "R40-A: 0 remote completion calls while pre-install Local save pending");

        preLocalFinish.resolve();
        preRemoteRelease.resolve();
        await Promise.allSettled([preLocalP, preRemoteP]);
        fx.dispose();
      }

      // R40-B (Codex R39 P0-2): external Local save superseding Remote AFTER post-validate succeeds
      // and BEFORE pluginChanged/stateChanged -> implicit manager created inside stateChanged MUST reconcile to Local!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        // Connect stateChanged listener BEFORE external Remote save so it fires synchronously
        // inside AISettingsModel._onSettingsChanged BEFORE controller's pluginChanged listener!
        let mFromStateChanged:
          | {
              _activeProvider: string;
              readonly activeProvider: string;
              generateResponse: (msg: string) => Promise<void>;
            }
          | undefined;
        let mExplicitFromStateChanged: { _activeProvider: string } | undefined;
        (fx.sm as unknown as { stateChanged: { connect: (fn: () => void) => void } }).stateChanged.connect(() => {
          if (!mFromStateChanged && fx.sm.config?.defaultProvider === "R") {
            mFromStateChanged = fx.factory.createAgent({
              settingsModel: fx.sm,
              providerRegistry: fx.provReg,
              toolRegistry: fx.toolReg,
            }) as unknown as typeof mFromStateChanged;
            mExplicitFromStateChanged = fx.factory.createAgent({
              settingsModel: fx.sm,
              providerRegistry: fx.provReg,
              toolRegistry: fx.toolReg,
              activeProvider: "R",
            } as never) as unknown as { _activeProvider: string };
          }
        });

        // Trigger external Remote save, then supersede with external Local right after Remote validates
        // (intercepting _load's resolved promise right before SettingRegistry.reload emits pluginChanged!).
        const origLoad = (fx.reg as unknown as { _load: (d: unknown) => Promise<void> })._load.bind(fx.reg);
        let supersedeOnce = true;
        (fx.reg as unknown as { _load: (d: unknown) => Promise<void> })._load = async (data: unknown) => {
          await origLoad(data);
          const rawStr = (data as { raw?: string })?.raw ?? "";
          if (supersedeOnce && rawStr.includes('"defaultProvider":"R"')) {
            supersedeOnce = false;
            // Persist Local AFTER commitStorageBackedLoad returned true, BEFORE pluginChanged/stateChanged!
            await fx.reg.connector.save(PLUGIN_ID, localRaw);
          }
        };

        await fx.reg.connector.save(PLUGIN_ID, remoteRaw);
        for (
          let i = 0;
          i < 200 &&
          (!mFromStateChanged ||
            fx.sm.config?.defaultProvider !== "L" ||
            mFromStateChanged._activeProvider !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }
        for (let i = 0; i < 10; i++) await Promise.resolve();

        assert.ok(mFromStateChanged, "R40-B: stateChanged must have created implicit manager");
        assert.equal(fx.sm.config?.defaultProvider, "L", "R40-B: converged to durable Local");
        assert.equal(mFromStateChanged._activeProvider, "", "R40-B: stateChanged implicit manager cleared to inherit Local");
        assert.equal(mFromStateChanged.activeProvider, "L", "R40-B: stateChanged implicit manager resolves to Local");
        assert.equal(mExplicitFromStateChanged?._activeProvider, "R", "R40-B: genuine explicit override preserved");
        await mFromStateChanged.generateResponse("after-r40b").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R40-B: 0 remote chat calls");
        assert.equal(fx.counters.comp, 0, "R40-B: 0 remote completion calls");
        fx.dispose();
      }

      // R40-C (Codex R39 P1 + Opus R39 P3 #2):
      // (1) Single transient fetch failure during reg.reload while external Local save succeeds -> deferred recovery converges to Local!
      // (2) Sync (delay=0) and 1-microtask (delay=1) unchanged-save listener exhausting 4 reload retries -> non-emitting recovery unlocks Remote!
      {
        // Case 1: transient fetch failure + external Local save
        const fetchPaused = createDeferred();
        const fetchRelease = createDeferred();
        let failOnce = true;
        const fx1 = await createRealFixture({
          onFetch: async (n, curRaw) => {
            if (n === 3 && failOnce) {
              failOnce = false;
              fetchPaused.resolve();
              await fetchRelease.promise;
              throw new Error("transient fetch failure");
            }
            return curRaw;
          },
        });
        const relP = fx1.reg.reload(PLUGIN_ID).catch(() => "failed");
        await fetchPaused.promise;
        await fx1.reg.connector.save(PLUGIN_ID, localRaw);
        fetchRelease.resolve();
        assert.equal(await relP, "failed");

        for (let i = 0; i < 200 && fx1.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(fx1.sm.config?.defaultProvider, "L", "R40-C1: deferred recovery converges to Local after transient reload failure");
        const fresh1 = fx1.factory.createAgent({ settingsModel: fx1.sm, providerRegistry: fx1.provReg, toolRegistry: fx1.toolReg });
        await fresh1.generateResponse("after-r40c1").catch(() => {});
        await fx1.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx1.counters.chat, 0, "R40-C1: 0 remote chat calls");
        assert.equal(fx1.counters.comp, 0, "R40-C1: 0 remote completion calls");
        fx1.dispose();

        // Case 2: sync (delay=0) and 1-microtask (delay=1) unchanged-save listener exhausting 4 retries
        for (const delayTicks of [0, 1]) {
          let saveCount = 0;
          let notifyCount = 0;
          const fx2 = await createRealFixture({
            onSave: (_n, raw, writeDurable) => {
              saveCount += 1;
              writeDurable(raw);
              return Promise.resolve();
            },
          });
          fx2.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
            if (changedId !== PLUGIN_ID) return;
            notifyCount += 1;
            if (notifyCount > 12) return;
            if (delayTicks === 0) {
              const curRaw = (fx2.sm._settings as { plugin?: { raw?: string } })?.plugin?.raw ?? remoteRaw;
              void fx2.reg.connector.save(PLUGIN_ID, curRaw);
            } else {
              void (async () => {
                await Promise.resolve();
                const curRaw = (fx2.sm._settings as { plugin?: { raw?: string } })?.plugin?.raw ?? remoteRaw;
                await fx2.reg.connector.save(PLUGIN_ID, curRaw);
              })();
            }
          });

          await fx2.reg.reload(PLUGIN_ID).catch(() => {});
          await new Promise((r) => setTimeout(r, 50));

          assert.ok(saveCount <= 6, `R40-C2 (delay=${delayTicks}): bounded saves (got ${saveCount})`);
          assert.ok(notifyCount <= 6, `R40-C2 (delay=${delayTicks}): bounded notifications (got ${notifyCount})`);
          await fx2.mgr.generateResponse("after-r40c2");
          await fx2.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
          assert.equal(fx2.counters.chat, 1, `R40-C2 (delay=${delayTicks}): Remote chat unlocked after non-emitting verify`);
          assert.equal(fx2.counters.comp, 1, `R40-C2 (delay=${delayTicks}): Remote completion unlocked after non-emitting verify`);
          fx2.dispose();
        }
      }

      // R40-D (Codex R39 P2-1): shortcut MUST NOT accept stale non-routing plugin.data.user when
      // external save matches optimistic raw (toolsEnabled=false) while plugin.data.user still has toolsEnabled=true!
      {
        const postSaveFetchPaused = createDeferred();
        const postSaveFetchRelease = createDeferred();
        let pauseFetch = false;
        const fx = await createRealFixture({
          onFetch: async (_n, curRaw) => {
            if (pauseFetch) {
              pauseFetch = false;
              postSaveFetchPaused.resolve();
              await postSaveFetchRelease.promise;
            }
            return curRaw;
          },
        });
        pauseFetch = true;
        const setP = fx.reg.set(PLUGIN_ID, "toolsEnabled", false);
        await postSaveFetchPaused.promise;
        // Externally save identical optimistic raw (toolsEnabled: false) while post-save fetch is paused!
        const optimisticRaw = (fx.sm._settings as { plugin?: { raw?: string } })?.plugin?.raw ?? "";
        await fx.reg.connector.save(PLUGIN_ID, optimisticRaw);
        postSaveFetchRelease.resolve();
        await setP;

        const readTools = () => (fx.sm.config as Record<string, unknown> | undefined)?.toolsEnabled;
        for (let i = 0; i < 200 && readTools() !== false; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        const plug = (fx.sm._settings as { plugin?: { data?: { user?: Record<string, unknown>; composite?: Record<string, unknown> } } })?.plugin;
        assert.equal(readTools(), false, "R40-D: AISettingsModel.config.toolsEnabled updated to false");
        assert.equal(plug?.data?.user?.toolsEnabled, false, "R40-D: plugin.data.user.toolsEnabled updated to false");
        assert.equal(plug?.data?.composite?.toolsEnabled, false, "R40-D: plugin.data.composite.toolsEnabled updated to false");
        fx.dispose();
      }

      // R40-E (Codex R39 P2-2 + Opus R39 P3 #3): failed optimistic Local -> Remote switch MUST restore
      // durable default BEFORE initializing/notifying inherited managers so activeProviderChanged emits "L" (never "R")!
      {
        const savePaused = createDeferred();
        const saveRelease = createDeferred();
        let rejectNextSave = false;
        const fx = await createRealFixture({
          initialRaw: localRaw,
          onSave: async (_n, raw, writeDurable) => {
            if (rejectNextSave) {
              rejectNextSave = false;
              savePaused.resolve();
              await saveRelease.promise;
              throw new Error("simulated switch rejection");
            }
            writeDurable(raw);
          },
        });

        rejectNextSave = true;
        const swP = (fx.sm as unknown as { setActiveProvider: (id: string) => Promise<void> }).setActiveProvider("R");
        await savePaused.promise;

        const mInherited = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          activeProviderChanged?: { connect: (fn: (_s: unknown, v: string) => void) => void };
          generateResponse: (msg: string) => Promise<void>;
        };
        const rollbackEvents: string[] = [];
        mInherited.activeProviderChanged?.connect((_s, v) => {
          rollbackEvents.push(v);
        });
        // Wait for constructor's initial async initializeAgent() to settle before recording rollback events
        for (let i = 0; i < 10; i++) await Promise.resolve();
        rollbackEvents.length = 0;

        saveRelease.resolve();
        await swP.catch(() => {});
        for (let i = 0; i < 200 && !rollbackEvents.includes("L"); i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(fx.sm.config?.defaultProvider, "L", "R40-E: model default restored to Local");
        assert.equal(mInherited._activeProvider, "", "R40-E: inherited manager cleared");
        assert.equal(mInherited.activeProvider, "L", "R40-E: inherited manager resolves to Local");
        assert.ok(rollbackEvents.includes("L"), `R40-E: activeProviderChanged emitted "L" (got ${JSON.stringify(rollbackEvents)})`);
        assert.ok(!rollbackEvents.includes("R"), `R40-E: activeProviderChanged must NOT emit stale "R" (got ${JSON.stringify(rollbackEvents)})`);
        await mInherited.generateResponse("after-r40e").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R40-E: 0 remote chat calls");
        fx.dispose();
      }

      // R41-A (Codex R40 P0): Local -> setActiveProvider("R") overlapped by external Local save in pluginChanged:
      // BOTH an earlier inherited manager AND a post-switch manager created while recovery is fetching MUST reconcile to Local!
      {
        const recoveryFetchPaused = createDeferred();
        const recoveryFetchRelease = createDeferred();
        let pauseRecoveryFetch = false;
        const fx = await createRealFixture({
          initialRaw: localRaw,
          onFetch: async (_n, curRaw) => {
            if (pauseRecoveryFetch) {
              pauseRecoveryFetch = false;
              recoveryFetchPaused.resolve();
              await recoveryFetchRelease.promise;
            }
            return curRaw;
          },
        });

        let extTriggered = false;
        fx.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID || extTriggered) return;
          if (fx.sm.config?.defaultProvider === "R") {
            extTriggered = true;
            pauseRecoveryFetch = true;
            void fx.reg.connector.save(PLUGIN_ID, localRaw);
          }
        });

        const swP = (fx.sm as unknown as { setActiveProvider: (id: string) => Promise<void> }).setActiveProvider("R");
        const mBefore = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          activeProviderChanged?: { connect: (fn: (_s: unknown, v: string) => void) => void };
          generateResponse: (msg: string) => Promise<void>;
        };
        const beforeEvents: string[] = [];
        mBefore.activeProviderChanged?.connect((_s, v) => {
          beforeEvents.push(v);
        });
        await swP.catch(() => {});
        await recoveryFetchPaused.promise;
        // Clear events from the completed Remote switch so we assert recovery ONLY emits "L" (never stale "R")
        for (let i = 0; i < 6; i++) await Promise.resolve();
        beforeEvents.length = 0;

        // Create implicit manager AFTER setActiveProvider settled while automatic recovery is still fetching!
        const mAfter = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        recoveryFetchRelease.resolve();

        for (
          let i = 0;
          i < 200 &&
          (fx.sm.config?.defaultProvider !== "L" ||
            mAfter._activeProvider !== "" ||
            mBefore._activeProvider !== "" ||
            !beforeEvents.includes("L"));
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(fx.sm.config?.defaultProvider, "L", "R41-A: converged to durable Local");
        assert.equal(mBefore._activeProvider, "", "R41-A: earlier inherited manager cleared");
        assert.equal(mBefore.activeProvider, "L", "R41-A: earlier inherited manager resolves to Local");
        assert.ok(beforeEvents.includes("L"), `R41-A: mBefore emitted "L" (got ${JSON.stringify(beforeEvents)})`);
        assert.ok(!beforeEvents.includes("R"), `R41-A: mBefore must NOT emit stale "R" (got ${JSON.stringify(beforeEvents)})`);
        assert.equal(mAfter._activeProvider, "", "R41-A: post-switch manager cleared to inherit Local");
        assert.equal(mAfter.activeProvider, "L", "R41-A: post-switch manager resolves to Local");
        await mBefore.generateResponse("r41a-before").catch(() => {});
        await mAfter.generateResponse("r41a-after").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R41-A: 0 remote chat calls");
        fx.dispose();
      }

      // R41-B (Opus R40 P1): Successful reg.upload(PLUGIN_ID, localRaw) MUST consume its pendingDefaultSwitches
      // entry so a later Local chat created while Local is default stays on Local after switching default to Remote + reload!
      {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        await fx.reg.upload(PLUGIN_ID, localRaw);
        assert.equal(fx.sm.config?.defaultProvider, "L", "R41-B: upload switched default to Local");

        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mLocal._activeProvider, "L", "R41-B: chat created under Local default pins to Local");

        await (fx.sm as unknown as { setActiveProvider: (id: string) => Promise<void> }).setActiveProvider("R");
        await fx.reg.reload(PLUGIN_ID);
        for (let i = 0; i < 10; i++) await Promise.resolve();

        assert.equal(fx.sm.config?.defaultProvider, "R", "R41-B: default switched to Remote");
        assert.equal(mLocal._activeProvider, "L", "R41-B: existing Local chat MUST remain on Local (not cleared to Remote)");
        assert.equal(mLocal.activeProvider, "L", "R41-B: existing Local chat resolves to Local");
        await mLocal.generateResponse("r41b-stay-local").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R41-B: 0 remote chat calls from existing Local chat");
        fx.dispose();
      }

      // R41-C (Codex R40 P1 #1): Synchronous pluginChanged listener saving unchanged plugin.raw during
      // reg.set(PLUGIN_ID, "toolsEnabled", false) MUST take non-emitting shortcut with bounded work and keep Remote unlocked!
      {
        let fetchCount = 0;
        let saveCount = 0;
        let notifyCount = 0;
        const fx = await createRealFixture({
          onFetch: async (_n, curRaw) => {
            fetchCount += 1;
            return curRaw;
          },
          onSave: (_n, raw, writeDurable) => {
            saveCount += 1;
            writeDurable(raw);
            return Promise.resolve();
          },
        });
        fetchCount = 0;
        saveCount = 0;

        fx.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID) return;
          notifyCount += 1;
          if (notifyCount > 24) return;
          const curRaw = (fx.sm._settings as { plugin?: { raw?: string } })?.plugin?.raw ?? remoteRaw;
          void fx.reg.connector.save(PLUGIN_ID, curRaw);
        });

        await fx.reg.set(PLUGIN_ID, "toolsEnabled", false);
        await new Promise((r) => setTimeout(r, 60));

        assert.ok(notifyCount <= 3, `R41-C: bounded pluginChanged notifications (got ${notifyCount})`);
        assert.ok(saveCount <= 3, `R41-C: bounded saves (got ${saveCount})`);
        assert.ok(fetchCount <= 5, `R41-C: bounded fetches (got ${fetchCount})`);
        await fx.mgr.generateResponse("r41c-remote-chat");
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 1, "R41-C: Remote chat unlocked");
        assert.equal(fx.counters.comp, 1, "R41-C: Remote completion unlocked");
        fx.dispose();
      }

      // R41-D (Codex R40 P1 #2): Deferred external Local save recovery MUST drain on ALL failed reload paths
      // (preBoundReload's runFreshLoad fetch, quiesceAndCheckpoint during activateBrowserLocalInSettings, and rollback after write failure)!
      for (const pathKind of ["preBoundReload", "quiesceAndCheckpoint", "rollback"] as const) {
        const reloadPaused = createDeferred();
        const reloadRelease = createDeferred();
        let pauseOnFetchCount = 0;
        let failNextSave = false;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onSave: async (_n, raw, writeDurable) => {
            if (failNextSave) {
              failNextSave = false;
              if (pathKind === "rollback") {
                pauseOnFetchCount = 1;
              }
              throw new Error("simulated write failure");
            }
            writeDurable(raw);
          },
          onFetch: async (_n, curRaw) => {
            if (pauseOnFetchCount > 0) {
              pauseOnFetchCount -= 1;
              if (pauseOnFetchCount === 0) {
                reloadPaused.resolve();
                await reloadRelease.promise;
                throw new Error(`simulated transient fetch failure in ${pathKind}`);
              }
            }
            return curRaw;
          },
        });

        let opP: Promise<unknown>;
        if (pathKind === "preBoundReload") {
          // Pause the 2nd fetch (inside runFreshLoad, after SettingRegistry.reload's initial fetch)
          pauseOnFetchCount = 2;
          opP = fx.preBoundReload(PLUGIN_ID).catch(() => "failed");
        } else if (pathKind === "quiesceAndCheckpoint") {
          // Dirty controller first via a rejected write so activateBrowserLocalInSettings enters quiesceAndCheckpoint reload
          failNextSave = true;
          await fx.reg.set(PLUGIN_ID, "toolsEnabled", false).catch(() => {});
          pauseOnFetchCount = 1;
          opP = activateBrowserLocalInSettings(fx.sm, BROWSER_LOCAL_MODELS[1]).catch(() => "failed");
        } else {
          // rollback path: syncActiveLocalModelToSettings attempts model update, fails save -> runs rollback reload
          failNextSave = true;
          opP = syncActiveLocalModelToSettings(fx.sm, BROWSER_LOCAL_MODELS[1]).catch(() => "failed");
        }

        await reloadPaused.promise;
        await fx.reg.connector.save(PLUGIN_ID, localRaw);
        reloadRelease.resolve();
        await opP;

        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(
          fx.sm.config?.defaultProvider,
          "L",
          `R41-D (${pathKind}): deferred recovery converged to Local after failed reload`,
        );
        const fresh = fx.factory.createAgent({ settingsModel: fx.sm, providerRegistry: fx.provReg, toolRegistry: fx.toolReg });
        await fresh.generateResponse(`r41d-${pathKind}`).catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, `R41-D (${pathKind}): 0 remote chat calls`);
        assert.equal(fx.counters.comp, 0, `R41-D (${pathKind}): 0 remote completion calls`);
        fx.dispose();
      }

      // R41-E (Codex R40 P2 #1): Startup verification probe MUST NOT promote clean when plugin.raw matches durable
      // storage (toolsEnabled=false) while plugin.data.user / composite / model still hold stale toolsEnabled=true!
      {
        let rejectNextFetch = false;
        let recordEvents = false;
        const postStartupEvents: string[] = [];
        const fx = await createRealFixture({
          initialRaw: localRaw,
          installGuards: false,
          onSave: (_n, raw, writeDurable) => {
            if (recordEvents) postStartupEvents.push("save");
            writeDurable(raw);
            return Promise.resolve();
          },
          onFetch: async (_n, curRaw) => {
            if (recordEvents) postStartupEvents.push("fetch");
            if (rejectNextFetch) {
              rejectNextFetch = false;
              throw new Error("simulated pre-install post-save fetch failure");
            }
            return curRaw;
          },
        });
        // Persist toolsEnabled=false BEFORE guard install with a rejected post-save fetch:
        // durable storage + plugin.raw now have toolsEnabled=false, while plugin.data.user/composite/model still have true!
        rejectNextFetch = true;
        await fx.reg.set(PLUGIN_ID, "toolsEnabled", false).catch(() => {});
        const plugBefore = (fx.sm._settings as { plugin?: { raw?: string; data?: { user?: Record<string, unknown> } } })?.plugin;
        assert.ok(plugBefore?.raw?.includes('"toolsEnabled": false') || plugBefore?.raw?.includes('"toolsEnabled":false'), "R41-E setup: raw has toolsEnabled=false");
        assert.notEqual(plugBefore?.data?.user?.toolsEnabled, false, "R41-E setup: plugin.data.user still stale");

        // Install guards and let startup verification probe settle
        await fx.installAllGuards(false);
        await new Promise((r) => setTimeout(r, 30));

        // Startup probe MUST leave durability dirty (NOT clean/active) because plugin.data.user is stale!
        assert.equal(
          isBrowserLocalActiveInSettings(fx.sm),
          false,
          "R41-E: startup probe must NOT promote clean while plugin.data.user has stale toolsEnabled=true",
        );

        // Subsequent managed write MUST run preflight durable reload fetch BEFORE connector.save!
        recordEvents = true;
        await fx.reg.set(PLUGIN_ID, "systemPrompt", "r41e-reconciled");
        assert.equal(
          postStartupEvents[0],
          "fetch",
          `R41-E: preflight reload fetch must run BEFORE connector.save (got ${JSON.stringify(postStartupEvents)})`,
        );
        const plugAfter = (fx.sm._settings as { plugin?: { data?: { user?: Record<string, unknown>; composite?: Record<string, unknown> } } })?.plugin;
        assert.equal((fx.sm.config as Record<string, unknown> | undefined)?.toolsEnabled, false, "R41-E: model config reconciled toolsEnabled=false");
        assert.equal(plugAfter?.data?.user?.toolsEnabled, false, "R41-E: plugin.data.user reconciled toolsEnabled=false");
        assert.equal(plugAfter?.data?.composite?.toolsEnabled, false, "R41-E: plugin.data.composite reconciled toolsEnabled=false");
        assert.equal((fx.sm.config as Record<string, unknown> | undefined)?.systemPrompt, "r41e-reconciled");
        fx.dispose();
      }

      // R41-F (Codex R40 P2 #2): Removing activeCompleterProvider (via reg.remove OR external replacement)
      // when useSameProviderForChatAndCompleter=false MUST clear stale AISettingsModel._config.activeCompleterProvider
      // and disable completions (0 items returned, 0 completion model calls)!
      for (const removeKind of ["registryRemove", "externalReplace"] as const) {
        const compLocalRaw = JSON.stringify({
          providers: [
            { id: "R", name: "OpenAI", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          activeCompleterProvider: "L",
          useSameProviderForChatAndCompleter: false,
          toolsEnabled: true,
        });
        const compClearedRaw = JSON.stringify({
          providers: [
            { id: "R", name: "OpenAI", provider: "openai", model: "gpt-4" },
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: false,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: compLocalRaw });
        // Sanity check: before removal, Local completion is active and returns 1 item
        const beforeRes = (await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} })) as { items?: unknown[] };
        assert.equal(beforeRes.items?.length, 1, `R41-F (${removeKind}): setup returns 1 local completion item`);
        assert.equal(fx.counters.localComp, 1, `R41-F (${removeKind}): setup called local completion model once`);
        fx.counters.localComp = 0;

        if (removeKind === "registryRemove") {
          await fx.reg.remove(PLUGIN_ID, "activeCompleterProvider");
        } else {
          await fx.reg.connector.save(PLUGIN_ID, compClearedRaw);
          for (
            let i = 0;
            i < 200 &&
            typeof fx.sm.config?.activeCompleterProvider === "string" &&
            fx.sm.config.activeCompleterProvider.length > 0;
            i++
          ) {
            await new Promise((r) => setTimeout(r, 5));
          }
        }
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.ok(
          !fx.sm.config?.activeCompleterProvider,
          `R41-F (${removeKind}): activeCompleterProvider cleared (got ${JSON.stringify(fx.sm.config?.activeCompleterProvider)})`,
        );
        const afterRes = (await fx.completer.fetch({ text: "y = ", offset: 4 }, { widget: {} })) as { items?: unknown[] };
        assert.equal(afterRes.items?.length ?? 0, 0, `R41-F (${removeKind}): completion returns 0 items after removal`);
        assert.equal(fx.counters.localComp, 0, `R41-F (${removeKind}): 0 local completion model calls after removal`);
        assert.equal(fx.counters.comp, 0, `R41-F (${removeKind}): 0 remote completion model calls after removal`);
        fx.dispose();
      }

      // R42-A (Codex R41 P0): Chained recovery reload (Local -> setActiveProvider("R") -> external Remote toolsEnabled=false
      // -> recovery reload's pluginChanged externally saves Local) MUST preserve inherited-manager snapshots until final clean promotion!
      {
        const remoteToolsFalseRaw = JSON.stringify({
          providers,
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: false,
        });
        const fx = await createRealFixture({ initialRaw: localRaw });
        let stage = 0;
        fx.reg.pluginChanged.connect((_sender: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID) return;
          const cfg = fx.sm.config as Record<string, unknown> | undefined;
          if (stage === 0 && cfg?.defaultProvider === "R") {
            stage = 1;
            void fx.reg.connector.save(PLUGIN_ID, remoteToolsFalseRaw);
          } else if (stage === 1 && cfg?.defaultProvider === "R" && cfg?.toolsEnabled === false) {
            stage = 2;
            void fx.reg.connector.save(PLUGIN_ID, localRaw);
          }
        });

        const swP = (fx.sm as unknown as { setActiveProvider: (id: string) => Promise<void> }).setActiveProvider("R");
        const m1 = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        await swP.catch(() => {});
        const m2 = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };

        for (
          let i = 0;
          i < 250 &&
          (fx.sm.config?.defaultProvider !== "L" || m1._activeProvider !== "" || m2._activeProvider !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(stage, 2, "R42-A: chained external Local save ran during intermediate recovery reload");
        assert.equal(fx.sm.config?.defaultProvider, "L", "R42-A: converged to durable Local");
        assert.equal(m1._activeProvider, "", "R42-A: first inherited manager cleared");
        assert.equal(m1.activeProvider, "L", "R42-A: first inherited manager resolves to Local");
        assert.equal(m2._activeProvider, "", "R42-A: second inherited manager cleared");
        assert.equal(m2.activeProvider, "L", "R42-A: second inherited manager resolves to Local");
        await m1.generateResponse("r42a-m1").catch(() => {});
        await m2.generateResponse("r42a-m2").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R42-A: 0 remote chat calls across both inherited managers");
        fx.dispose();
      }

      // R42-B (Codex R41 P1 #1): Clean completion of an earlier queued write (toolsEnabled=false) MUST NOT
      // consume a subsequent queued provider switch from AISettingsModel.updateConfig({ toolsEnabled: false, defaultProvider: "L" })!
      {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const updP = (
          fx.sm as unknown as { updateConfig: (cfg: Record<string, unknown>) => Promise<void> }
        ).updateConfig({ toolsEnabled: false, defaultProvider: "L" });
        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mLocal._activeProvider, "L", "R42-B: chat created right after updateConfig pins to Local");

        await updP;
        assert.equal(fx.sm.config?.defaultProvider, "L", "R42-B: durable default is Local");
        assert.equal(mLocal._activeProvider, "L", "R42-B: completing earlier toolsEnabled write MUST keep Local pin");

        // Later switch default back to Remote -> existing Local chat MUST stay on Local!
        await (fx.sm as unknown as { setActiveProvider: (id: string) => Promise<void> }).setActiveProvider("R");
        await fx.reg.reload(PLUGIN_ID);
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(fx.sm.config?.defaultProvider, "R", "R42-B: default switched back to Remote");
        assert.equal(mLocal._activeProvider, "L", "R42-B: existing Local chat stayed pinned to Local");
        assert.equal(mLocal.activeProvider, "L", "R42-B: existing Local chat resolves to Local");
        await mLocal.generateResponse("r42b-local").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R42-B: 0 remote chat calls from Local chat");
        fx.dispose();
      }

      // R42-C (Codex R41 P1 #2): Three independent external saves during transient fetch failures MUST NOT
      // permanently exhaust recovery for subsequent independent external saves once storage heals!
      {
        let failFetches = false;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            if (failFetches) {
              throw new Error("simulated transient storage outage");
            }
            return curRaw;
          },
        });

        // 3 separate independent external saves while fetches are failing
        failFetches = true;
        for (let k = 0; k < 3; k++) {
          await fx.reg.connector.save(PLUGIN_ID, localRaw);
          await new Promise((r) => setTimeout(r, 15));
        }

        // Storage recovers; 4th independent external Local save MUST trigger recovery and converge to Local!
        failFetches = false;
        await fx.reg.connector.save(PLUGIN_ID, localRaw);
        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(fx.sm.config?.defaultProvider, "L", "R42-C: 4th independent external save recovered to Local");
        const freshLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        });
        await freshLocal.generateResponse("r42c-local").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R42-C: 0 remote chat calls while Local");
        assert.equal(fx.counters.comp, 0, "R42-C: 0 remote completion calls while Local");

        // 5th independent external Remote save MUST recover to Remote and unlock chat + completion!
        await fx.reg.connector.save(PLUGIN_ID, remoteRaw);
        const getDef = () => fx.sm.config?.defaultProvider;
        for (let i = 0; i < 200 && getDef() !== "R"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        for (let i = 0; i < 10; i++) await Promise.resolve();
        assert.equal(getDef(), "R", "R42-C: 5th independent external save recovered to Remote");
        await fx.mgr.generateResponse("r42c-remote");
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 1, "R42-C: Remote chat unlocked after recovery");
        assert.equal(fx.counters.comp, 1, "R42-C: Remote completion unlocked after recovery");
        fx.dispose();
      }

      // R42-D (Codex R41 P2): Paused managed post-save fetch superseded by preBoundReload (with NO external connector.save)
      // MUST schedule bounded recovery and unlock verified Remote chat + completion automatically!
      {
        const managedFetchPaused = createDeferred();
        const managedFetchRelease = createDeferred();
        let pauseNextFetch = false;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            if (pauseNextFetch) {
              pauseNextFetch = false;
              managedFetchPaused.resolve();
              await managedFetchRelease.promise;
            }
            return curRaw;
          },
        });

        pauseNextFetch = true;
        const setP = fx.reg.set(PLUGIN_ID, "toolsEnabled", false);
        await managedFetchPaused.promise;

        // Supersede the paused managed post-save fetch via preBoundReload (NO external connector.save!)
        await fx.preBoundReload(PLUGIN_ID);
        managedFetchRelease.resolve();
        await setP;
        await new Promise((r) => setTimeout(r, 40));

        // Remote chat and completion MUST unlock automatically without any manual registry.reload()!
        await fx.mgr.generateResponse("r42d-unlocked-chat");
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 1, "R42-D: Remote chat automatically unlocked after superseded managed read");
        assert.equal(fx.counters.comp, 1, "R42-D: Remote completion automatically unlocked after superseded managed read");
        fx.dispose();
      }

      // R43-A (Codex R42 P0): Pre-bound reload MUST NOT discard switch snapshot before pluginChanged/stateChanged
      // fires — implicit chat created during either notification while externally saving Local MUST reconcile to Local!
      for (const listenerKind of ["pluginChanged", "stateChanged"] as const) {
        const fx = await createRealFixture({ initialRaw: localRaw });
        // Persist Remote through a second independent registry
        await fx.reg2.set(PLUGIN_ID, "defaultProvider", "R");

        let mNotified:
          | {
              _activeProvider: string;
              readonly activeProvider: string;
              generateResponse: (msg: string) => Promise<void>;
            }
          | undefined;
        let triggered = false;
        const onNotify = () => {
          if (triggered || fx.sm.config?.defaultProvider !== "R") return;
          triggered = true;
          mNotified = fx.factory.createAgent({
            settingsModel: fx.sm,
            providerRegistry: fx.provReg,
            toolRegistry: fx.toolReg,
          }) as unknown as typeof mNotified;
          void fx.reg.connector.save(PLUGIN_ID, localRaw);
        };
        if (listenerKind === "pluginChanged") {
          fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
            if (changedId === PLUGIN_ID) onNotify();
          });
        } else {
          (fx.sm as unknown as { stateChanged: { connect: (fn: () => void) => void } }).stateChanged.connect(onNotify);
        }

        await fx.preBoundReload(PLUGIN_ID);
        for (
          let i = 0;
          i < 250 &&
          (!mNotified || fx.sm.config?.defaultProvider !== "L" || mNotified._activeProvider !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.ok(mNotified, `R43-A (${listenerKind}): listener created implicit manager`);
        assert.equal(fx.sm.config?.defaultProvider, "L", `R43-A (${listenerKind}): recovered to durable Local`);
        assert.equal(mNotified._activeProvider, "", `R43-A (${listenerKind}): implicit manager cleared to inherit Local`);
        assert.equal(mNotified.activeProvider, "L", `R43-A (${listenerKind}): implicit manager resolves to Local`);
        await mNotified.generateResponse(`r43a-${listenerKind}`).catch(() => {});
        assert.equal(fx.counters.chat, 0, `R43-A (${listenerKind}): 0 remote chat calls`);
        fx.dispose();
      }

      // R43-B (Codex R42 P1 #1): Failed earlier switch (L -> R -> L with 1st L rejected) MUST NOT clear
      // a chat created right after queuing the final Local switch!
      {
        let rejectFirstSave = true;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onSave: async (_n, raw, writeDurable) => {
            if (rejectFirstSave) {
              rejectFirstSave = false;
              throw new Error("simulated rejection of first queued L switch");
            }
            writeDurable(raw);
          },
        });
        const setActive = (id: string) =>
          (fx.sm as unknown as { setActiveProvider: (id: string) => Promise<void> }).setActiveProvider(id);

        const p1 = setActive("L");
        const p2 = setActive("R");
        const p3 = setActive("L");
        const mFinalLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mFinalLocal._activeProvider, "L", "R43-B: chat created after final L pins to Local");

        await Promise.allSettled([p1, p2, p3]);
        assert.equal(fx.sm.config?.defaultProvider, "L", "R43-B: final Local switch succeeded");
        assert.equal(mFinalLocal._activeProvider, "L", "R43-B: rejected earlier switch MUST NOT clear final Local pin");

        // Switch default back to Remote -> existing Local chat MUST remain on Local!
        await setActive("R");
        await fx.reg.reload(PLUGIN_ID);
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(fx.sm.config?.defaultProvider, "R", "R43-B: default switched back to Remote");
        assert.equal(mFinalLocal._activeProvider, "L", "R43-B: Local chat kept its pin across Remote switch");
        assert.equal(mFinalLocal.activeProvider, "L", "R43-B: Local chat resolves to Local");
        await mFinalLocal.generateResponse("r43b-local").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R43-B: 0 remote chat calls from Local chat");
        fx.dispose();
      }

      // R43-C (Codex R42 P1 #2): Delayed 2ms async connector save initiated during recovery reload
      // MUST preserve recovery ownership across settlement so recovery stays bounded!
      {
        let saveCount = 0;
        let fetchCount = 0;
        let notifyCount = 0;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            fetchCount += 1;
            return curRaw;
          },
          onSave: async (_n, raw, writeDurable) => {
            saveCount += 1;
            await new Promise((r) => setTimeout(r, 2));
            writeDurable(raw);
          },
        });
        saveCount = 0;
        fetchCount = 0;

        let seenPrompt = "";
        let step = 0;
        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID) return;
          notifyCount += 1;
          if (notifyCount > 30) return;
          const curPrompt = String((fx.sm.config as Record<string, unknown> | undefined)?.systemPrompt ?? "");
          if (curPrompt === seenPrompt) return;
          seenPrompt = curPrompt;
          step += 1;
          const nextRaw = JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: `r43c-step-${step}`,
          });
          void fx.reg.connector.save(PLUGIN_ID, nextRaw);
        });

        // Kick off an initial external save with a distinct systemPrompt
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: "r43c-init",
          }),
        );
        await new Promise((r) => setTimeout(r, 140));

        assert.ok(saveCount >= 2, `R43-C: listener actually initiated subsequent save (got ${saveCount})`);
        assert.ok(notifyCount >= 1, `R43-C: recovery actually emitted pluginChanged (got ${notifyCount})`);
        assert.ok(saveCount <= 7, `R43-C: delayed re-entrant saves bounded (got ${saveCount})`);
        assert.ok(notifyCount <= 20, `R43-C: delayed re-entrant notifications bounded (got ${notifyCount})`);
        assert.ok(fetchCount <= 25, `R43-C: delayed re-entrant fetches bounded (got ${fetchCount})`);
        fx.dispose();
      }

      // R43-D (Opus R42 P3-1): External Remote -> external Local recovery MUST consume matching Local switch
      // so a chat created under Local stays on Local after a subsequent switch to Remote!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const getDef = () => fx.sm.config?.defaultProvider;
        await fx.reg.connector.save(PLUGIN_ID, remoteRaw);
        for (let i = 0; i < 200 && getDef() !== "R"; i++) await new Promise((r) => setTimeout(r, 5));
        assert.equal(getDef(), "R", "R43-D: converged to Remote");

        await fx.reg.connector.save(PLUGIN_ID, localRaw);
        for (let i = 0; i < 200 && getDef() !== "L"; i++) await new Promise((r) => setTimeout(r, 5));
        for (let i = 0; i < 10; i++) await Promise.resolve();
        assert.equal(getDef(), "L", "R43-D: converged back to Local");

        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mLocal._activeProvider, "L", "R43-D: chat pinned to Local");

        await (fx.sm as unknown as { setActiveProvider: (id: string) => Promise<void> }).setActiveProvider("R");
        for (let i = 0; i < 10; i++) await Promise.resolve();

        assert.equal(getDef(), "R", "R43-D: switched default to Remote");
        assert.equal(mLocal._activeProvider, "L", "R43-D: Local chat kept its pin (switch was consumed on recovery)");
        assert.equal(mLocal.activeProvider, "L", "R43-D: Local chat resolves to Local");
        await mLocal.generateResponse("r43d-stay-local").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R43-D: 0 remote chat calls");
        fx.dispose();
      }

      // R44-A (Codex R43 P0): Async pluginChanged/stateChanged listener during preBoundReload
      // (create implicit manager -> await Promise.resolve() -> external save Local) MUST reconcile manager to Local!
      for (const listenerKind of ["pluginChanged", "stateChanged"] as const) {
        const fx = await createRealFixture({ initialRaw: localRaw });
        await fx.reg2.set(PLUGIN_ID, "defaultProvider", "R");

        let mAsync:
          | {
              _activeProvider: string;
              readonly activeProvider: string;
              generateResponse: (msg: string) => Promise<void>;
            }
          | undefined;
        let triggered = false;
        const onNotify = () => {
          if (triggered || fx.sm.config?.defaultProvider !== "R") return;
          triggered = true;
          mAsync = fx.factory.createAgent({
            settingsModel: fx.sm,
            providerRegistry: fx.provReg,
            toolRegistry: fx.toolReg,
          }) as unknown as typeof mAsync;
          void (async () => {
            await Promise.resolve();
            await fx.reg.connector.save(PLUGIN_ID, localRaw);
          })();
        };
        if (listenerKind === "pluginChanged") {
          fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
            if (changedId === PLUGIN_ID) onNotify();
          });
        } else {
          (fx.sm as unknown as { stateChanged: { connect: (fn: () => void) => void } }).stateChanged.connect(onNotify);
        }

        await fx.preBoundReload(PLUGIN_ID);
        for (
          let i = 0;
          i < 250 &&
          (!mAsync || fx.sm.config?.defaultProvider !== "L" || mAsync._activeProvider !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.ok(mAsync, `R44-A (${listenerKind}): async listener created implicit manager`);
        assert.equal(fx.sm.config?.defaultProvider, "L", `R44-A (${listenerKind}): converged to durable Local`);
        assert.equal(mAsync._activeProvider, "", `R44-A (${listenerKind}): implicit manager cleared to inherit Local`);
        assert.equal(mAsync.activeProvider, "L", `R44-A (${listenerKind}): implicit manager resolves to Local`);
        await mAsync.generateResponse(`r44a-${listenerKind}`).catch(() => {});
        assert.equal(fx.counters.chat, 0, `R44-A (${listenerKind}): 0 remote chat calls`);
        fx.dispose();
      }

      // R44-B (Codex R43 P1 #1 + Codex R44 P2): Independent external saves initiated during 3 paused & rejected
      // MANAGED recovery reload fetches (2nd fetch per recovery, after the preliminary probe) MUST NOT exhaust
      // automatic recovery when the 4th save persists Local and storage heals!
      {
        let pauseOnFetchCount = 0;
        let fetchPaused = createDeferred();
        let fetchRelease = createDeferred();
        let holdNextSave = false;
        let saveRelease = createDeferred();
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            if (pauseOnFetchCount > 0) {
              pauseOnFetchCount -= 1;
              if (pauseOnFetchCount === 0) {
                fetchPaused.resolve();
                await fetchRelease.promise;
                throw new Error("simulated managed recovery fetch failure during independent save");
              }
            }
            return curRaw;
          },
          onSave: async (_n, raw, writeDurable) => {
            if (holdNextSave) {
              holdNextSave = false;
              await saveRelease.promise;
            }
            writeDurable(raw);
          },
        });

        // For each of 3 rounds, pause the 2nd fetch (inside runManagedReload, while inRecoveryReloadDepth === 1),
        // start an independent external save while paused, reject the managed fetch, then settle the save!
        let nextSaveP: Promise<void> | undefined;
        pauseOnFetchCount = 2;
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({ providers, defaultProvider: "R", useSameProviderForChatAndCompleter: true, toolsEnabled: true, systemPrompt: "r44b-0" }),
        );
        for (let round = 1; round <= 3; round++) {
          await fetchPaused.promise;
          holdNextSave = true;
          saveRelease = createDeferred();
          const payload =
            round < 3
              ? JSON.stringify({ providers, defaultProvider: "R", useSameProviderForChatAndCompleter: true, toolsEnabled: true, systemPrompt: `r44b-${round}` })
              : localRaw;
          nextSaveP = fx.reg.connector.save(PLUGIN_ID, payload);
          // Reject the paused managed recovery fetch, then settle the independent save
          fetchRelease.resolve();
          await new Promise((r) => setTimeout(r, 10));
          if (round < 3) {
            fetchPaused = createDeferred();
            fetchRelease = createDeferred();
            pauseOnFetchCount = 2;
          }
          saveRelease.resolve();
          await nextSaveP;
        }

        for (let i = 0; i < 250 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(fx.sm.config?.defaultProvider, "L", "R44-B: 4th independent save automatically recovered to Local without manual reload");
        const freshLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        });
        await freshLocal.generateResponse("r44b-local").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R44-B: 0 remote chat calls");
        assert.equal(fx.counters.comp, 0, "R44-B: 0 remote completion calls");
        fx.dispose();
      }

      // R44-C (Codex R43 P1 #2): Queue two Local switches from Remote -> let 1st commit, pause 2nd, create chat
      // under confirmed Local, then reject 2nd -> MUST keep legitimate Local pin!
      {
        const secondPaused = createDeferred();
        const secondRelease = createDeferred();
        let saveNum = 0;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onSave: async (_n, raw, writeDurable) => {
            saveNum += 1;
            if (saveNum === 2) {
              secondPaused.resolve();
              await secondRelease.promise;
              throw new Error("simulated rejection of redundant 2nd Local switch");
            }
            writeDurable(raw);
          },
        });
        const setActive = (id: string) =>
          (fx.sm as unknown as { setActiveProvider: (id: string) => Promise<void> }).setActiveProvider(id);

        const p1 = setActive("L");
        const p2 = setActive("L");
        await p1;
        await secondPaused.promise;

        // Create chat under already-confirmed durable Local while redundant 2nd Local switch is paused
        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mLocal._activeProvider, "L", "R44-C: chat pinned to confirmed Local");

        secondRelease.resolve();
        await p2.catch(() => {});
        assert.equal(fx.sm.config?.defaultProvider, "L", "R44-C: durable default remains Local");
        assert.equal(mLocal._activeProvider, "L", "R44-C: rejecting duplicate Local switch MUST preserve Local pin");

        // Subsequent Remote switch MUST NOT redirect the existing Local chat to Remote!
        await setActive("R");
        await fx.reg.reload(PLUGIN_ID);
        for (let i = 0; i < 6; i++) await Promise.resolve();

        assert.equal(fx.sm.config?.defaultProvider, "R", "R44-C: default switched to Remote");
        assert.equal(mLocal._activeProvider, "L", "R44-C: existing Local chat stayed pinned to Local");
        assert.equal(mLocal.activeProvider, "L", "R44-C: existing Local chat resolves to Local");
        await mLocal.generateResponse("r44c-stay-local").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R44-C: 0 remote chat calls from Local chat");
        fx.dispose();
      }

      // R44-D (Codex R43 P1 #3): Asynchronous listener feedback awaiting 3 microtasks OR 2 async registry reads
      // before saving distinct configs MUST remain bounded by the feedback cap!
      for (const delayKind of ["threeMicrotasks", "twoAsyncReads"] as const) {
        let saveCount = 0;
        let fetchCount = 0;
        let notifyCount = 0;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            fetchCount += 1;
            return curRaw;
          },
          onSave: (_n, raw, writeDurable) => {
            saveCount += 1;
            writeDurable(raw);
            return Promise.resolve();
          },
        });
        saveCount = 0;
        fetchCount = 0;

        let step = 0;
        let active = true;
        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID || !active) return;
          notifyCount += 1;
          if (notifyCount > 30) return;
          const myStep = ++step;
          void (async () => {
            if (delayKind === "threeMicrotasks") {
              await Promise.resolve();
              await Promise.resolve();
              await Promise.resolve();
            } else {
              await fx.reg.connector.fetch(PLUGIN_ID);
              await fx.reg.connector.fetch(PLUGIN_ID);
            }
            if (!active) return;
            const nextRaw = JSON.stringify({
              providers,
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
              systemPrompt: `r44d-${delayKind}-${myStep}`,
            });
            await fx.reg.connector.save(PLUGIN_ID, nextRaw);
          })();
        });

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: `r44d-${delayKind}-init`,
          }),
        );
        await new Promise((r) => setTimeout(r, 100));
        active = false;

        assert.ok(saveCount >= 2, `R44-D (${delayKind}): listener initiated subsequent save (got ${saveCount})`);
        assert.ok(notifyCount >= 2, `R44-D (${delayKind}): recovery emitted pluginChanged (got ${notifyCount})`);
        assert.ok(saveCount <= 7, `R44-D (${delayKind}): async listener saves bounded (got ${saveCount})`);
        assert.ok(notifyCount <= 8, `R44-D (${delayKind}): async listener notifications bounded (got ${notifyCount})`);
        assert.ok(fetchCount <= 30, `R44-D (${delayKind}): async listener fetches bounded (got ${fetchCount})`);
        fx.dispose();
      }

      // R45-A (Codex R44 P0 #1): Confirmed Local chat created right after await preBoundReload() MUST NOT
      // be redirected to Remote by an immediate independent external Remote save or reload!
      for (const followKind of ["externalRemoteSave", "reloadRemote"] as const) {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        await fx.reg2.set(PLUGIN_ID, "defaultProvider", "L");
        await fx.preBoundReload(PLUGIN_ID);
        assert.equal(fx.sm.config?.defaultProvider, "L", `R45-A (${followKind}): preBoundReload loaded Local`);

        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mLocal._activeProvider, "L", `R45-A (${followKind}): chat pinned to Local`);

        // Immediately (0 ms delay!) switch durable storage to Remote via external save or reload
        const getDef = () => fx.sm.config?.defaultProvider;
        if (followKind === "externalRemoteSave") {
          await fx.reg.connector.save(PLUGIN_ID, remoteRaw);
          for (let i = 0; i < 200 && getDef() !== "R"; i++) await new Promise((r) => setTimeout(r, 5));
        } else {
          await fx.reg2.set(PLUGIN_ID, "defaultProvider", "R");
          await fx.reg.reload(PLUGIN_ID);
        }
        for (let i = 0; i < 10; i++) await Promise.resolve();

        assert.equal(getDef(), "R", `R45-A (${followKind}): default updated to Remote`);
        assert.equal(mLocal._activeProvider, "L", `R45-A (${followKind}): existing Local chat MUST remain pinned to Local`);
        assert.equal(mLocal.activeProvider, "L", `R45-A (${followKind}): existing Local chat resolves to Local`);
        await mLocal.generateResponse(`r45a-${followKind}`).catch(() => {});
        assert.equal(fx.counters.chat, 0, `R45-A (${followKind}): 0 remote chat calls`);
        fx.dispose();
      }

      // R45-B (Codex R44 P0 #2): Initiating an unrelated serialized write (toolsEnabled=false) during
      // stateChanged/pluginChanged of preBoundReload BEFORE awaiting 1 microtask + external Local save MUST NOT defeat R44-A!
      for (const listenerKind of ["pluginChanged", "stateChanged"] as const) {
        const fx = await createRealFixture({ initialRaw: localRaw });
        await fx.reg2.set(PLUGIN_ID, "defaultProvider", "R");

        let mAsync:
          | {
              _activeProvider: string;
              readonly activeProvider: string;
              generateResponse: (msg: string) => Promise<void>;
            }
          | undefined;
        let triggered = false;
        const onNotify = () => {
          if (triggered || fx.sm.config?.defaultProvider !== "R") return;
          triggered = true;
          mAsync = fx.factory.createAgent({
            settingsModel: fx.sm,
            providerRegistry: fx.provReg,
            toolRegistry: fx.toolReg,
          }) as unknown as typeof mAsync;
          void fx.reg.set(PLUGIN_ID, "toolsEnabled", false).catch(() => {});
          void (async () => {
            await Promise.resolve();
            await fx.reg.connector.save(PLUGIN_ID, localRaw);
          })();
        };
        if (listenerKind === "pluginChanged") {
          fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
            if (changedId === PLUGIN_ID) onNotify();
          });
        } else {
          (fx.sm as unknown as { stateChanged: { connect: (fn: () => void) => void } }).stateChanged.connect(onNotify);
        }

        await fx.preBoundReload(PLUGIN_ID);
        for (
          let i = 0;
          i < 250 &&
          (!mAsync || fx.sm.config?.defaultProvider !== "L" || mAsync._activeProvider !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.ok(mAsync, `R45-B (${listenerKind}): listener created implicit manager`);
        assert.equal(fx.sm.config?.defaultProvider, "L", `R45-B (${listenerKind}): converged to durable Local`);
        assert.equal(mAsync._activeProvider, "", `R45-B (${listenerKind}): implicit manager cleared to inherit Local`);
        assert.equal(mAsync.activeProvider, "L", `R45-B (${listenerKind}): implicit manager resolves to Local`);
        await mAsync.generateResponse(`r45b-${listenerKind}`).catch(() => {});
        assert.equal(fx.counters.chat, 0, `R45-B (${listenerKind}): 0 remote chat calls`);
        fx.dispose();
      }

      // R45-C (Codex R44 P1 #1): Five independent, distinct external saves spaced 10ms apart (with 5th selecting Local)
      // with NO re-entrant listener MUST all recover and converge model to Local!
      {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        for (let k = 1; k <= 4; k++) {
          await fx.reg.connector.save(
            PLUGIN_ID,
            JSON.stringify({
              providers,
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
              systemPrompt: `r45c-independent-${k}`,
            }),
          );
          await new Promise((r) => setTimeout(r, 10));
        }
        await fx.reg.connector.save(PLUGIN_ID, localRaw);
        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(fx.sm.config?.defaultProvider, "L", "R45-C: 5th independent external save (10ms spacing) converged to Local");
        const freshLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        });
        await freshLocal.generateResponse("r45c-local").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R45-C: 0 remote chat calls");
        assert.equal(fx.counters.comp, 0, "R45-C: 0 remote completion calls");
        fx.dispose();
      }

      // R45-D (Codex R44 P1 #2): Slow 275ms re-entrant connector.save inside pluginChanged MUST preserve
      // recovery feedback ownership across slow storage latency and stay bounded!
      {
        let saveCount = 0;
        let notifyCount = 0;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onSave: async (_n, raw, writeDurable) => {
            saveCount += 1;
            await new Promise((r) => setTimeout(r, 275));
            writeDurable(raw);
          },
        });
        saveCount = 0;

        let seenPrompt = "";
        let step = 0;
        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID) return;
          notifyCount += 1;
          if (notifyCount > 35) return;
          const curPrompt = String((fx.sm.config as Record<string, unknown> | undefined)?.systemPrompt ?? "");
          if (curPrompt === seenPrompt) return;
          seenPrompt = curPrompt;
          step += 1;
          const nextRaw = JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: `r45d-slow-${step}`,
          });
          void fx.reg.connector.save(PLUGIN_ID, nextRaw);
        });

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: "r45d-slow-init",
          }),
        );
        // Wait across ~6 slow save cycles (>1.7s) to confirm loop stopped cold instead of continuing to 9+ saves!
        await new Promise((r) => setTimeout(r, 1750));

        assert.ok(saveCount >= 2, `R45-D: slow re-entrant listener initiated saves (got ${saveCount})`);
        assert.ok(notifyCount >= 1, `R45-D: recovery emitted pluginChanged (got ${notifyCount})`);
        assert.ok(saveCount <= 6, `R45-D: slow 275ms re-entrant saves stayed bounded (got ${saveCount})`);
        assert.ok(notifyCount <= 20, `R45-D: slow 275ms re-entrant notifications stayed bounded (got ${notifyCount})`);
        fx.dispose();
      }

      // R45-E (Opus R44 P2): After feedback cap trips on a runaway 3-microtask listener, disabling the listener
      // and performing ONE independent external Local save 40ms later MUST recover automatically!
      {
        let saveCount = 0;
        let notifyCount = 0;
        let listenerEnabled = true;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onSave: (_n, raw, writeDurable) => {
            saveCount += 1;
            writeDurable(raw);
            return Promise.resolve();
          },
        });
        saveCount = 0;

        let step = 0;
        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID || !listenerEnabled) return;
          notifyCount += 1;
          if (notifyCount > 30) return;
          const myStep = ++step;
          void (async () => {
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            if (!listenerEnabled) return;
            await fx.reg.connector.save(
              PLUGIN_ID,
              JSON.stringify({
                providers,
                defaultProvider: "R",
                useSameProviderForChatAndCompleter: true,
                toolsEnabled: true,
                systemPrompt: `r45e-storm-${myStep}`,
              }),
            );
          })();
        });

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: "r45e-storm-init",
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        assert.ok(saveCount >= 4 && saveCount <= 7, `R45-E setup: feedback cap tripped cleanly (got ${saveCount} saves)`);

        // Disable runaway listener, wait 40ms, then make ONE independent external Local save
        listenerEnabled = false;
        await new Promise((r) => setTimeout(r, 40));
        await fx.reg.connector.save(PLUGIN_ID, localRaw);

        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(fx.sm.config?.defaultProvider, "L", "R45-E: independent Local save 40ms after cap tripped automatically recovered");
        const freshLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        });
        await freshLocal.generateResponse("r45e-local").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R45-E: 0 remote chat calls");
        assert.equal(fx.counters.comp, 0, "R45-E: 0 remote completion calls");
        fx.dispose();
      }

      // R46-A (Codex R45 P0 #1): Reassigned Local provider ID ("R" starts Local, incoming config reassigns "R"
      // to OpenAI and makes it default) MUST be tracked as Remote across preBoundReload, managed reload, and external recovery!
      for (const reloadKind of ["preBoundReload", "managedReload", "externalRecovery"] as const) {
        const bothLocalRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Local-2", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const reassignedRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: bothLocalRaw });

        let mReassigned:
          | {
              _activeProvider: string;
              readonly activeProvider: string;
              generateResponse: (msg: string) => Promise<void>;
            }
          | undefined;
        let triggered = false;
        (fx.sm as unknown as { stateChanged: { connect: (fn: () => void) => void } }).stateChanged.connect(() => {
          if (triggered || fx.sm.config?.defaultProvider !== "R") return;
          triggered = true;
          mReassigned = fx.factory.createAgent({
            settingsModel: fx.sm,
            providerRegistry: fx.provReg,
            toolRegistry: fx.toolReg,
          }) as unknown as typeof mReassigned;
          void (async () => {
            await Promise.resolve();
            await fx.reg.connector.save(PLUGIN_ID, bothLocalRaw);
          })();
        });

        if (reloadKind === "externalRecovery") {
          await fx.reg.connector.save(PLUGIN_ID, reassignedRemoteRaw);
        } else {
          await fx.reg2.set(PLUGIN_ID, "providers", JSON.parse(reassignedRemoteRaw).providers);
          await fx.reg2.set(PLUGIN_ID, "defaultProvider", "R");
          if (reloadKind === "preBoundReload") {
            await fx.preBoundReload(PLUGIN_ID);
          } else {
            await fx.reg.reload(PLUGIN_ID).catch(() => {});
          }
        }

        for (
          let i = 0;
          i < 250 &&
          (!mReassigned || fx.sm.config?.defaultProvider !== "L" || mReassigned._activeProvider !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.ok(mReassigned, `R46-A (${reloadKind}): stateChanged created implicit manager`);
        assert.equal(fx.sm.config?.defaultProvider, "L", `R46-A (${reloadKind}): recovered to durable Local`);
        assert.equal(mReassigned._activeProvider, "", `R46-A (${reloadKind}): manager cleared to inherit Local`);
        assert.equal(mReassigned.activeProvider, "L", `R46-A (${reloadKind}): manager resolves to Local`);
        await mReassigned.generateResponse(`r46a-${reloadKind}`).catch(() => {});
        assert.equal(fx.counters.chat, 0, `R46-A (${reloadKind}): 0 remote chat calls`);
        fx.dispose();
      }

      // R46-B (Codex R45 P0 #2): Awaiting a successful unrelated write (reg.set("toolsEnabled", false)) inside
      // stateChanged/pluginChanged during preBoundReload BEFORE externally saving Local MUST preserve Remote snapshot!
      for (const listenerKind of ["pluginChanged", "stateChanged"] as const) {
        const fx = await createRealFixture({ initialRaw: localRaw });
        await fx.reg2.set(PLUGIN_ID, "defaultProvider", "R");

        let mAwaited:
          | {
              _activeProvider: string;
              readonly activeProvider: string;
              generateResponse: (msg: string) => Promise<void>;
            }
          | undefined;
        let triggered = false;
        const onNotify = () => {
          if (triggered || fx.sm.config?.defaultProvider !== "R") return;
          triggered = true;
          mAwaited = fx.factory.createAgent({
            settingsModel: fx.sm,
            providerRegistry: fx.provReg,
            toolRegistry: fx.toolReg,
          }) as unknown as typeof mAwaited;
          void (async () => {
            await fx.reg.set(PLUGIN_ID, "toolsEnabled", false);
            await fx.reg.connector.save(PLUGIN_ID, localRaw);
          })();
        };
        if (listenerKind === "pluginChanged") {
          fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
            if (changedId === PLUGIN_ID) onNotify();
          });
        } else {
          (fx.sm as unknown as { stateChanged: { connect: (fn: () => void) => void } }).stateChanged.connect(onNotify);
        }

        await fx.preBoundReload(PLUGIN_ID);
        for (
          let i = 0;
          i < 250 &&
          (!mAwaited || fx.sm.config?.defaultProvider !== "L" || mAwaited._activeProvider !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.ok(mAwaited, `R46-B (${listenerKind}): listener created implicit manager`);
        assert.equal(fx.sm.config?.defaultProvider, "L", `R46-B (${listenerKind}): converged to durable Local`);
        assert.equal(mAwaited._activeProvider, "", `R46-B (${listenerKind}): manager cleared to inherit Local`);
        assert.equal(mAwaited.activeProvider, "L", `R46-B (${listenerKind}): manager resolves to Local`);
        await mAwaited.generateResponse(`r46b-${listenerKind}`).catch(() => {});
        assert.equal(fx.counters.chat, 0, `R46-B (${listenerKind}): 0 remote chat calls`);
        fx.dispose();
      }

      // R46-C (Codex R45 P1 #3): Async two-read listener with actual 2ms and 10ms storage fetch latency
      // MUST preserve causal feedback ownership across delayed reads and stop at 4 emitting recoveries!
      for (const fetchDelayMs of [2, 10] as const) {
        let saveCount = 0;
        let notifyCount = 0;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            await new Promise((r) => setTimeout(r, fetchDelayMs));
            return curRaw;
          },
          onSave: (_n, raw, writeDurable) => {
            saveCount += 1;
            writeDurable(raw);
            return Promise.resolve();
          },
        });
        saveCount = 0;

        let step = 0;
        let active = true;
        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID || !active) return;
          notifyCount += 1;
          if (notifyCount > 12) return;
          const myStep = ++step;
          void (async () => {
            await fx.reg.connector.fetch(PLUGIN_ID);
            await fx.reg.connector.fetch(PLUGIN_ID);
            if (!active) return;
            await fx.reg.connector.save(
              PLUGIN_ID,
              JSON.stringify({
                providers,
                defaultProvider: "R",
                useSameProviderForChatAndCompleter: true,
                toolsEnabled: true,
                systemPrompt: `r46c-${fetchDelayMs}-${myStep}`,
              }),
            );
          })();
        });

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: `r46c-${fetchDelayMs}-init`,
          }),
        );
        await new Promise((r) => setTimeout(r, fetchDelayMs * 25 + 120));
        active = false;

        assert.ok(saveCount >= 2, `R46-C (${fetchDelayMs}ms): listener initiated subsequent saves (got ${saveCount})`);
        assert.ok(notifyCount >= 2, `R46-C (${fetchDelayMs}ms): recovery emitted notifications (got ${notifyCount})`);
        assert.ok(saveCount <= 7, `R46-C (${fetchDelayMs}ms): delayed-read feedback saves bounded (got ${saveCount})`);
        assert.ok(notifyCount <= 7, `R46-C (${fetchDelayMs}ms): delayed-read feedback notifications bounded (got ${notifyCount})`);
        fx.dispose();
      }

      // R46-D (Codex R45 P1 #4): Five independent external saves with NO saving listener, where managed recovery
      // fetches take 0ms / 10ms / 40ms (completing right before the next independent save), MUST all converge to Local!
      for (const fetchDelayMs of [0, 10, 40] as const) {
        let onFetchComplete: (() => void) | undefined;
        let enableDelay = false;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            if (enableDelay && fetchDelayMs > 0) {
              await new Promise((r) => setTimeout(r, fetchDelayMs));
            }
            const cb = onFetchComplete;
            onFetchComplete = undefined;
            if (cb) queueMicrotask(cb);
            return curRaw;
          },
        });
        enableDelay = true;

        for (let k = 1; k <= 5; k++) {
          const waitFetch =
            k < 5 && fetchDelayMs > 0
              ? new Promise<void>((resolve) => {
                  onFetchComplete = resolve;
                })
              : undefined;
          const payload =
            k < 5
              ? JSON.stringify({
                  providers,
                  defaultProvider: "R",
                  useSameProviderForChatAndCompleter: true,
                  toolsEnabled: true,
                  systemPrompt: `r46d-${fetchDelayMs}-${k}`,
                })
              : localRaw;
          await fx.reg.connector.save(PLUGIN_ID, payload);
          if (waitFetch) {
            await waitFetch;
          } else if (k < 5) {
            await new Promise((r) => setTimeout(r, 0));
          }
        }

        for (let i = 0; i < 120 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(
          fx.sm.config?.defaultProvider,
          "L",
          `R46-D (${fetchDelayMs}ms): 5th independent save converged to Local without manual reload`,
        );
        const freshLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        });
        await freshLocal.generateResponse(`r46d-${fetchDelayMs}`).catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, `R46-D (${fetchDelayMs}ms): 0 remote chat calls`);
        assert.equal(fx.counters.comp, 0, `R46-D (${fetchDelayMs}ms): 0 remote completion calls`);
        fx.dispose();
      }

      // R46-E (Opus R45 P1): Runaway macrotask (await setTimeout(0)) listener MUST be bounded by adaptive
      // exponential backoff over 500ms (~6 saves/notifies, NOT 61 unbounded loops)!
      {
        let saveCount = 0;
        let notifyCount = 0;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onSave: (_n, raw, writeDurable) => {
            saveCount += 1;
            writeDurable(raw);
            return Promise.resolve();
          },
        });
        saveCount = 0;

        let step = 0;
        let active = true;
        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID || !active) return;
          notifyCount += 1;
          if (notifyCount > 60) return;
          const myStep = ++step;
          void (async () => {
            await new Promise((r) => setTimeout(r, 0));
            if (!active) return;
            await fx.reg.connector.save(
              PLUGIN_ID,
              JSON.stringify({
                providers,
                defaultProvider: "R",
                useSameProviderForChatAndCompleter: true,
                toolsEnabled: true,
                systemPrompt: `r46e-macrotask-${myStep}`,
              }),
            );
          })();
        });

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: "r46e-macrotask-init",
          }),
        );
        await new Promise((r) => setTimeout(r, 500));
        active = false;

        assert.ok(saveCount >= 3, `R46-E: macrotask listener initiated saves (got ${saveCount})`);
        assert.ok(notifyCount >= 2, `R46-E: recovery emitted notifications (got ${notifyCount})`);
        assert.ok(saveCount <= 10, `R46-E: macrotask listener bounded by adaptive backoff over 500ms (got ${saveCount})`);
        assert.ok(notifyCount <= 10, `R46-E: macrotask notifications bounded over 500ms (got ${notifyCount})`);
        fx.dispose();
      }

      // R47-A (Codex R46 P0-1): Delayed (0ms/10ms/15ms) awaited unrelated write (`reg.set("toolsEnabled", false)`)
      // inside stateChanged/pluginChanged MUST preserve Remote snapshot across preBoundReload, managedReload, and externalRecovery!
      for (const mode of [
        { reloadKind: "preBoundReload", saveDelayMs: 15, listenerKind: "stateChanged" },
        { reloadKind: "preBoundReload", saveDelayMs: 15, listenerKind: "pluginChanged" },
        { reloadKind: "managedReload", saveDelayMs: 0, listenerKind: "stateChanged" },
        { reloadKind: "externalRecovery", saveDelayMs: 10, listenerKind: "pluginChanged" },
      ] as const) {
        let delayToolsSave = false;
        const fx = await createRealFixture({
          initialRaw: localRaw,
          onSave: async (_n, raw, writeDurable) => {
            if (delayToolsSave && mode.saveDelayMs > 0 && raw.includes('"toolsEnabled": false')) {
              delayToolsSave = false;
              await new Promise((r) => setTimeout(r, mode.saveDelayMs));
            }
            writeDurable(raw);
          },
        });

        let mAwaited:
          | {
              _activeProvider: string;
              readonly activeProvider: string;
              generateResponse: (msg: string) => Promise<void>;
            }
          | undefined;
        let triggered = false;
        const onNotify = () => {
          if (triggered || fx.sm.config?.defaultProvider !== "R") return;
          triggered = true;
          mAwaited = fx.factory.createAgent({
            settingsModel: fx.sm,
            providerRegistry: fx.provReg,
            toolRegistry: fx.toolReg,
          }) as unknown as typeof mAwaited;
          delayToolsSave = true;
          void (async () => {
            await fx.reg.set(PLUGIN_ID, "toolsEnabled", false);
            await fx.reg.connector.save(PLUGIN_ID, localRaw);
          })();
        };
        if (mode.listenerKind === "pluginChanged") {
          fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
            if (changedId === PLUGIN_ID) onNotify();
          });
        } else {
          (fx.sm as unknown as { stateChanged: { connect: (fn: () => void) => void } }).stateChanged.connect(onNotify);
        }

        if (mode.reloadKind === "externalRecovery") {
          await fx.reg.connector.save(PLUGIN_ID, remoteRaw);
        } else {
          await fx.reg2.set(PLUGIN_ID, "defaultProvider", "R");
          if (mode.reloadKind === "preBoundReload") {
            await fx.preBoundReload(PLUGIN_ID);
          } else {
            await fx.reg.reload(PLUGIN_ID).catch(() => {});
          }
        }

        for (
          let i = 0;
          i < 250 &&
          (!mAwaited || fx.sm.config?.defaultProvider !== "L" || mAwaited._activeProvider !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.ok(mAwaited, `R47-A (${mode.reloadKind}/${mode.listenerKind}): created implicit manager`);
        assert.equal(fx.sm.config?.defaultProvider, "L", `R47-A (${mode.reloadKind}/${mode.listenerKind}): recovered to Local`);
        assert.equal(mAwaited._activeProvider, "", `R47-A (${mode.reloadKind}/${mode.listenerKind}): manager cleared to inherit Local`);
        assert.equal(mAwaited.activeProvider, "L", `R47-A (${mode.reloadKind}/${mode.listenerKind}): manager resolves to Local`);
        await mAwaited.generateResponse(`r47a-${mode.reloadKind}`).catch(() => {});
        assert.equal(fx.counters.chat, 0, `R47-A (${mode.reloadKind}/${mode.listenerKind}): 0 remote chat calls`);
        fx.dispose();
      }

      // R47-B (Codex R46 P0-2): Existing implicit Local manager created BEFORE reassigning its Local ID ("R")
      // to OpenAI MUST be cleared to Local upon recovery to default "L" (keeping "R" OpenAI), while preserving
      // genuine explicit overrides!
      for (const reloadKind of ["preBoundReload", "managedReload", "externalRecovery"] as const) {
        const bothLocalDefaultR = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Local-R", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const reassignedRemoteDefaultR = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const reassignedRemoteDefaultL = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: bothLocalDefaultR });

        // Create BOTH an existing implicit Local manager AND a genuine explicit override manager BEFORE reassignment!
        const mExistingImplicit = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        const mExistingExplicit = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "R",
        } as never) as unknown as { _activeProvider: string };
        assert.equal(mExistingImplicit._activeProvider, "R", `R47-B (${reloadKind}): implicit manager starts on Local R`);

        let triggered = false;
        (fx.sm as unknown as { stateChanged: { connect: (fn: () => void) => void } }).stateChanged.connect(() => {
          const rProv = fx.sm.config?.providers?.find((p) => p.id === "R");
          if (triggered || rProv?.provider !== "openai") return;
          triggered = true;
          void (async () => {
            await Promise.resolve();
            await fx.reg.connector.save(PLUGIN_ID, reassignedRemoteDefaultL);
          })();
        });

        if (reloadKind === "externalRecovery") {
          await fx.reg.connector.save(PLUGIN_ID, reassignedRemoteDefaultR);
        } else {
          await fx.reg2.set(PLUGIN_ID, "providers", JSON.parse(reassignedRemoteDefaultR).providers);
          if (reloadKind === "preBoundReload") {
            await fx.preBoundReload(PLUGIN_ID);
          } else {
            await fx.reg.reload(PLUGIN_ID).catch(() => {});
          }
        }

        const readImplicitPin = () => mExistingImplicit._activeProvider;
        const readPreInstallPin = () => (fx.mgr as unknown as { _activeProvider: string })._activeProvider;
        for (
          let i = 0;
          i < 250 &&
          (fx.sm.config?.defaultProvider !== "L" || readImplicitPin() !== "" || readPreInstallPin() !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(fx.sm.config?.defaultProvider, "L", `R47-B (${reloadKind}): recovered to default L`);
        assert.equal(readPreInstallPin(), "", `R47-B (${reloadKind}): pre-install implicit Local manager (fx.mgr) cleared to inherit L`);
        assert.equal(readImplicitPin(), "", `R47-B (${reloadKind}): existing implicit Local manager cleared to inherit L`);
        assert.equal(mExistingImplicit.activeProvider, "L", `R47-B (${reloadKind}): existing implicit Local manager resolves to L`);
        assert.equal(mExistingExplicit._activeProvider, "R", `R47-B (${reloadKind}): genuine explicit override preserved`);
        await fx.mgr.generateResponse(`r47b-preinstall-${reloadKind}`).catch(() => {});
        await mExistingImplicit.generateResponse(`r47b-${reloadKind}`).catch(() => {});
        assert.equal(fx.counters.chat, 0, `R47-B (${reloadKind}): 0 remote chat calls from pre-install and post-install implicit Local managers`);
        fx.dispose();
      }

      // R47-C (Codex R46 P1-1 + Opus R46 P1): A read-only pluginChanged listener performing a delayed 50ms
      // connector.fetch MUST NEVER drop or suppress 5 independent external saves (5th selecting Local)!
      {
        let enableReadDelay = false;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            if (enableReadDelay) {
              await new Promise((r) => setTimeout(r, 50));
            }
            return curRaw;
          },
        });
        let readOnlyActive = true;
        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID || !readOnlyActive) return;
          void fx.reg.connector.fetch(PLUGIN_ID).catch(() => {});
        });
        enableReadDelay = true;

        for (let k = 1; k <= 4; k++) {
          await fx.reg.connector.save(
            PLUGIN_ID,
            JSON.stringify({
              providers,
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
              systemPrompt: `r47c-ind-${k}`,
            }),
          );
          await new Promise((r) => setTimeout(r, 15));
        }
        await fx.reg.connector.save(PLUGIN_ID, localRaw);

        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        readOnlyActive = false;

        assert.equal(fx.sm.config?.defaultProvider, "L", "R47-C: 5th independent save converged to Local despite read-only delayed fetch listener");
        const freshLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        });
        await freshLocal.generateResponse("r47c-local").catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, "R47-C: 0 remote chat calls");
        assert.equal(fx.counters.comp, 0, "R47-C: 0 remote completion calls");
        fx.dispose();
      }

      // R47-D (Codex R46 P2-1): Synchronous pluginChanged listener saving a distinct prompt on every notification
      // MUST stop at <= 4 notifications and <= 5 saves (counting emitting attempts directly, NOT 16 notifications)!
      {
        let saveCount = 0;
        let notifyCount = 0;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onSave: (_n, raw, writeDurable) => {
            saveCount += 1;
            writeDurable(raw);
            return Promise.resolve();
          },
        });
        saveCount = 0;

        let step = 0;
        let syncLoopActive = true;
        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID || !syncLoopActive) return;
          notifyCount += 1;
          if (notifyCount > 30) return;
          step += 1;
          void fx.reg.connector.save(
            PLUGIN_ID,
            JSON.stringify({
              providers,
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
              systemPrompt: `r47d-sync-${step}`,
            }),
          );
        });

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: "r47d-sync-init",
          }),
        );
        await new Promise((r) => setTimeout(r, 80));

        assert.ok(notifyCount >= 2, `R47-D: recovery emitted pluginChanged (got ${notifyCount})`);
        assert.ok(saveCount >= 2, `R47-D: listener initiated saves (got ${saveCount})`);
        assert.ok(notifyCount <= 4, `R47-D: synchronous feedback notifications capped at <= 4 (got ${notifyCount})`);
        assert.ok(saveCount <= 5, `R47-D: synchronous feedback saves capped at <= 5 (got ${saveCount})`);

        // Post-cap liveness check (Codex R47 P3): once listener stops, an independent Local save recovers cleanly!
        syncLoopActive = false;
        await fx.reg.connector.save(PLUGIN_ID, localRaw);
        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(fx.sm.config?.defaultProvider, "L", "R47-D: post-cap independent Local save recovered automatically");
        const postCapLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        });
        await postCapLocal.generateResponse("r47d-postcap").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R47-D: 0 remote chat calls after post-cap recovery");
        fx.dispose();
      }

      // R48-A (Codex R47 P0-2): Reassigning a NON-DEFAULT Local provider ID ("R") to OpenAI while retaining
      // default "L" MUST clear an existing implicit Local chat that previously inherited "R"!
      {
        const bothLocalDefaultR = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Local-R", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const bothLocalDefaultL = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Local-R", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const reassignedRDefaultL = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: bothLocalDefaultR });
        const mImplicit = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mImplicit._activeProvider, "R", "R48-A setup: implicit chat inherited Local R");

        // Step 1: externally save default L while both providers remain Local; let recovery finish
        await fx.reg.connector.save(PLUGIN_ID, bothLocalDefaultL);
        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(fx.sm.config?.defaultProvider, "L", "R48-A: default switched to L while R still Local");

        // Step 2: externally reassign non-default R to OpenAI while retaining default L
        await fx.reg.connector.save(PLUGIN_ID, reassignedRDefaultL);
        const readPin = () => mImplicit._activeProvider;
        for (
          let i = 0;
          i < 250 &&
          (fx.sm.config?.providers?.find((p) => p.id === "R")?.provider !== "openai" || readPin() !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(fx.sm.config?.defaultProvider, "L", "R48-A: default remains L");
        assert.equal(readPin(), "", "R48-A: implicit Local manager cleared when non-default R became OpenAI");
        assert.equal(mImplicit.activeProvider, "L", "R48-A: implicit manager now resolves to Local L");
        await mImplicit.generateResponse("r48a-non-default-reassigned").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R48-A: 0 remote chat calls");
        fx.dispose();
      }

      // R48-B (Codex R47 P1-1): Asynchronous saves (1/2/3 microtasks, awaited connector.fetch, or awakened
      // independent writer) MUST NOT hit the synchronous hard cap — 4th notification-triggered Local save converges!
      for (const asyncMode of [
        "oneMicrotask",
        "twoMicrotasks",
        "threeMicrotasks",
        "awaitedFetch",
        "awakenedWriter",
      ] as const) {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        let notifyCount = 0;
        let writerWake: (() => void) | undefined;
        let writerStop = false;
        let writerLoopP: Promise<void> | undefined;
        if (asyncMode === "awakenedWriter") {
          writerLoopP = (async () => {
            let writes = 0;
            while (!writerStop && writes < 4) {
              await new Promise<void>((r) => {
                writerWake = r;
              });
              if (writerStop) break;
              writes += 1;
              const payload =
                writes < 4
                  ? JSON.stringify({
                      providers,
                      defaultProvider: "R",
                      useSameProviderForChatAndCompleter: true,
                      toolsEnabled: true,
                      systemPrompt: `r48b-writer-${writes}`,
                    })
                  : localRaw;
              await fx.reg.connector.save(PLUGIN_ID, payload);
            }
          })();
        }

        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID) return;
          notifyCount += 1;
          if (notifyCount > 4) return;
          const n = notifyCount;
          if (asyncMode === "awakenedWriter") {
            const w = writerWake;
            writerWake = undefined;
            if (w) w();
            return;
          }
          void (async () => {
            if (asyncMode === "oneMicrotask") {
              await Promise.resolve();
            } else if (asyncMode === "twoMicrotasks") {
              await Promise.resolve();
              await Promise.resolve();
            } else if (asyncMode === "threeMicrotasks") {
              await Promise.resolve();
              await Promise.resolve();
              await Promise.resolve();
            } else if (asyncMode === "awaitedFetch") {
              await fx.reg.connector.fetch(PLUGIN_ID);
            }
            const payload =
              n < 4
                ? JSON.stringify({
                    providers,
                    defaultProvider: "R",
                    useSameProviderForChatAndCompleter: true,
                    toolsEnabled: true,
                    systemPrompt: `r48b-${asyncMode}-${n}`,
                  })
                : localRaw;
            await fx.reg.connector.save(PLUGIN_ID, payload);
          })();
        });

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: `r48b-${asyncMode}-init`,
          }),
        );

        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "L"; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        writerStop = true;
        if (writerWake) writerWake();
        await writerLoopP;

        assert.equal(
          fx.sm.config?.defaultProvider,
          "L",
          `R48-B (${asyncMode}): 4th notification-triggered Local save converged automatically`,
        );
        const freshLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        });
        await freshLocal.generateResponse(`r48b-${asyncMode}`).catch(() => {});
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.chat, 0, `R48-B (${asyncMode}): 0 remote chat calls`);
        assert.equal(fx.counters.comp, 0, `R48-B (${asyncMode}): 0 remote completion calls`);
        fx.dispose();
      }

      // R48-C (Codex R47 P1-2): External save changing systemPrompt + pluginChanged echo listener saving
      // current raw settings (sync and 1-microtask) MUST unlock Remote chat & completion via final non-emitting verify!
      for (const echoMode of ["sync", "oneMicrotask"] as const) {
        let saveCount = 0;
        let notifyCount = 0;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onSave: (_n, raw, writeDurable) => {
            saveCount += 1;
            writeDurable(raw);
            return Promise.resolve();
          },
        });
        saveCount = 0;

        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (changedId !== PLUGIN_ID) return;
          notifyCount += 1;
          if (notifyCount > 12) return;
          if (echoMode === "sync") {
            const curRaw = (fx.sm._settings as { plugin?: { raw?: string } })?.plugin?.raw ?? remoteRaw;
            void fx.reg.connector.save(PLUGIN_ID, curRaw);
          } else {
            void (async () => {
              await Promise.resolve();
              const curRaw = (fx.sm._settings as { plugin?: { raw?: string } })?.plugin?.raw ?? remoteRaw;
              await fx.reg.connector.save(PLUGIN_ID, curRaw);
            })();
          }
        });

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: `r48c-echo-${echoMode}`,
          }),
        );
        // Poll until non-emitting verification settles and Remote unlocks (avoids fixed-sleep flake — Opus R48 P3-1).
        for (let i = 0; i < 150; i++) {
          await fx.mgr.generateResponse(`r48c-chat-${echoMode}`).catch(() => {});
          if (fx.counters.chat >= 1) break;
          await new Promise((r) => setTimeout(r, 10));
        }

        assert.ok(notifyCount <= 4, `R48-C (${echoMode}): bounded notifications (got ${notifyCount})`);
        assert.ok(saveCount <= 5, `R48-C (${echoMode}): bounded saves (got ${saveCount})`);
        assert.equal(fx.counters.chat, 1, `R48-C (${echoMode}): Remote chat unlocked after final non-emitting verify`);
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.comp, 1, `R48-C (${echoMode}): Remote completion unlocked after final non-emitting verify`);
        fx.dispose();
      }

      // R49-A (Codex R48 P0-1 + Opus R48 P1-1): Deleting a Local provider while the durable default is Remote
      // MUST NOT clear an existing implicit-Local chat's `_activeProvider` to "" (which would redirect to Remote).
      for (const deletePath of ["removeProvider", "externalSave"] as const) {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mLocal._activeProvider, "L", `R49-A (${deletePath}): setup implicit Local pin`);

        await fx.sm.setActiveProvider!("R");
        assert.equal(fx.sm.config?.defaultProvider, "R", `R49-A (${deletePath}): default switched to Remote R`);
        assert.equal(mLocal._activeProvider, "L", `R49-A (${deletePath}): existing chat stays pinned to L`);

        if (deletePath === "removeProvider") {
          await (fx.sm as unknown as { removeProvider: (id: string) => Promise<void> }).removeProvider("L");
        } else {
          await fx.reg.connector.save(
            PLUGIN_ID,
            JSON.stringify({
              providers: [providers[1]],
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
            }),
          );
          for (let i = 0; i < 200 && fx.sm.config?.providers?.some((p) => p.id === "L"); i++) {
            await new Promise((r) => setTimeout(r, 5));
          }
        }

        assert.equal(
          mLocal._activeProvider,
          "L",
          `R49-A (${deletePath}): pin preserved on deleted Local L instead of redirecting to Remote R`,
        );
        await mLocal.generateResponse(`r49a-after-delete-${deletePath}`).catch(() => {});
        assert.equal(fx.counters.chat, 0, `R49-A (${deletePath}): 0 remote chat calls after deleting Local L`);

        // Restoring exact provider ID "L" via external settings preserves the pin and resumes real Local generation!
        await fx.reg.connector.save(PLUGIN_ID, remoteRaw);
        for (let i = 0; i < 200 && !fx.sm.config?.providers?.some((p) => p.id === "L"); i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(mLocal._activeProvider, "L", `R49-A (${deletePath}): pin intact after restoring exact ID L`);
        const beforeLocalChat = fx.counters.localChat;
        await mLocal.generateResponse(`r49a-after-restore-${deletePath}`);
        assert.equal(fx.counters.chat, 0, `R49-A (${deletePath}): 0 remote chat calls after restoring Local L`);
        assert.ok(
          fx.counters.localChat > beforeLocalChat,
          `R49-A (${deletePath}): Local generation succeeded after restoring exact ID L`,
        );
        fx.dispose();
      }

      // R49-B (Codex R48 P0-2): Pre-install implicit Local manager whose Local provider is no longer the
      // current default (default switched from Local R -> Local L BEFORE guard installation) MUST still be
      // tracked and cleared when R is later reassigned to OpenAI while default stays Local L.
      {
        const bothLocalDefaultR = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "LocalR", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const reassignedRDefaultL = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: bothLocalDefaultR, installGuards: false });
        const preMgr = fx.mgr as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(preMgr._activeProvider, "R", "R49-B setup: pre-install manager pinned to Local R");

        // Switch default from Local R -> Local L BEFORE installing guards!
        await fx.sm.setActiveProvider!("L");
        assert.equal(fx.sm.config?.defaultProvider, "L", "R49-B setup: default switched to L pre-install");
        assert.equal(preMgr._activeProvider, "R", "R49-B setup: pre-install manager still pinned to Local R");

        await fx.installAllGuards(true);

        // Now externally reassign non-default R to OpenAI while retaining Local default L.
        await fx.reg.connector.save(PLUGIN_ID, reassignedRDefaultL);
        const readPin = () => preMgr._activeProvider;
        for (
          let i = 0;
          i < 250 &&
          (fx.sm.config?.providers?.find((p) => p.id === "R")?.provider !== "openai" || readPin() !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(readPin(), "", "R49-B: pre-install Local manager cleared when non-default R became OpenAI");
        assert.equal(preMgr.activeProvider, "L", "R49-B: pre-install manager now resolves to Local L");
        await preMgr.generateResponse("r49b-preinstall-nondefault-reassigned").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R49-B: 0 remote chat calls");
        fx.dispose();
      }

      // R49-C (Codex R48 P2-1): Unsettled `mgr.setActiveProvider("R")` before guard installation (where
      // `_activeProvider` is already "R" while `_agentConfig` still describes Local) MUST NOT misclassify
      // the explicit Remote override as implicit Local.
      {
        const fx = await createRealFixture({ initialRaw: localRaw, installGuards: false });
        const preMgr = fx.mgr as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          setActiveProvider: (id: string) => Promise<void>;
        };
        assert.equal(preMgr._activeProvider, "L", "R49-C setup: starts Local");

        await fx.sm.setActiveProvider!("R");
        // Call setActiveProvider("R") synchronously WITHOUT awaiting before installing guards!
        const switchP = preMgr.setActiveProvider("R");
        assert.equal(preMgr._activeProvider, "R", "R49-C setup: _activeProvider updated synchronously to R");
        await fx.installAllGuards(true);
        await switchP;

        // Now switch settings default back to Local L; explicit Remote override "R" must be preserved!
        await fx.sm.setActiveProvider!("L");
        assert.equal(preMgr._activeProvider, "R", "R49-C: genuine explicit Remote override preserved");
        assert.equal(preMgr.activeProvider, "R", "R49-C: activeProvider remains R");
        fx.dispose();
      }

      // R49-D (Codex R48 P2-2 + Opus R48 P2-1): Unbounded runaway async `pluginChanged` listeners
      // (1-microtask and `await connector.fetch`) saving distinct `systemPrompt` on EVERY emit MUST
      // back off monotonically past the 1500 ms delay without resetting to level 0 (bounded count).
      for (const runawayMode of ["oneMicrotask", "awaitedFetch"] as const) {
        let notifyCount = 0;
        let saveCount = 0;
        let active = true;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onSave: (_n, raw, writeDurable) => {
            saveCount += 1;
            writeDurable(raw);
            return Promise.resolve();
          },
        });
        saveCount = 0;

        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (!active || changedId !== PLUGIN_ID) return;
          notifyCount += 1;
          const n = notifyCount;
          if (n > 40) return; // safety cap so a regression still terminates quickly
          void (async () => {
            if (runawayMode === "oneMicrotask") {
              await Promise.resolve();
            } else {
              await fx.reg.connector.fetch(PLUGIN_ID).catch(() => {});
            }
            if (!active) return;
            await fx.reg.connector
              .save(
                PLUGIN_ID,
                JSON.stringify({
                  providers,
                  defaultProvider: "R",
                  useSameProviderForChatAndCompleter: true,
                  toolsEnabled: true,
                  systemPrompt: `r49d-runaway-${runawayMode}-${n}`,
                }),
              )
              .catch(() => {});
          })();
        });

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: `r49d-seed-${runawayMode}`,
          }),
        );

        await new Promise((r) => setTimeout(r, 500));
        const notifiesAt500 = notifyCount;
        const savesAt500 = saveCount;
        assert.ok(
          notifiesAt500 <= 7,
          `R49-D (${runawayMode}): <= 7 notifications in first 500 ms (got ${notifiesAt500})`,
        );
        assert.ok(
          savesAt500 <= 8,
          `R49-D (${runawayMode}): <= 8 saves in first 500 ms (got ${savesAt500})`,
        );

        // Wait past the 1500 ms level-6 backoff (> 500 ms quiet window) and assert backoff NEVER resets to level 0!
        await new Promise((r) => setTimeout(r, 1700));
        const notifiesAt2200 = notifyCount;
        active = false;
        assert.ok(
          notifiesAt2200 <= 9,
          `R49-D (${runawayMode}): <= 9 notifications over 2.2 s without quiet-window reset (got ${notifiesAt2200})`,
        );

        // After > 500 ms of quiet once the runaway stops, a genuine external save MUST wake any sleeping
        // backoff timer immediately, converge cleanly, and unlock Remote chat + completion (Opus R49 P3-1/P3-2).
        await new Promise((r) => setTimeout(r, 600));
        const tAfterQuiet = Date.now();
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: `r49d-after-quiet-${runawayMode}`,
          }),
        );
        for (let i = 0; i < 100; i++) {
          await fx.mgr.generateResponse(`r49d-unlock-${runawayMode}`).catch(() => {});
          if (fx.counters.chat >= 1) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        const convergeMs = Date.now() - tAfterQuiet;
        assert.equal(fx.counters.chat, 1, `R49-D (${runawayMode}): Remote chat unlocked after quiet period`);
        assert.ok(
          convergeMs < 3500,
          `R49-D (${runawayMode}): woke sleeping backoff timer promptly after quiet period (took ${convergeMs} ms)`,
        );
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.comp, 1, `R49-D (${runawayMode}): Remote completion unlocked after quiet period`);
        fx.dispose();
      }

      // R50-A (Codex R49 P0-1 + Opus R49 P2-1): Reassigning an implicit-Local chat's ID "L" to OpenAI
      // while defaultProvider is "" OR Remote "R" MUST fail closed at the individual manager's dispatch
      // boundary (0 remote calls), while explicit `setActiveProvider("L")` still allows user opt-in!
      for (const fallbackDefault of ["", "R"] as const) {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mLocal._activeProvider, "L", `R50-A (def=${fallbackDefault}): setup implicit Local L`);

        const reassignedRaw = JSON.stringify({
          providers: [
            { id: "L", name: "ReassignedRemote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: fallbackDefault,
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        await fx.reg.connector.save(PLUGIN_ID, reassignedRaw);
        for (let i = 0; i < 200 && fx.sm.config?.providers?.find((p) => p.id === "L")?.provider !== "openai"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));

        await mLocal.generateResponse(`r50a-blocked-${fallbackDefault}`).catch(() => {});
        assert.equal(
          fx.counters.chat,
          0,
          `R50-A (def=${fallbackDefault}): 0 remote calls when Local L reassigned to OpenAI`,
        );

        // Explicit user opt-in via setActiveProvider("L") clears implicit-Local block cleanly.
        await mLocal.setActiveProvider("L");
        await mLocal.generateResponse(`r50a-explicit-${fallbackDefault}`);
        assert.equal(
          fx.counters.chat,
          1,
          `R50-A (def=${fallbackDefault}): explicit setActiveProvider("L") allows Remote opt-in`,
        );
        fx.dispose();
      }

      // R50-B (Codex R49 P0-2): Pre-install duplicate IDs ordered [Local, OpenAI] with default "L" and
      // another Local "B" MUST still track the pre-install manager as Local-bound so resolving duplicate "L"
      // to OpenAI + switching default to Local "B" clears the pin and generates locally (0 remote calls).
      {
        const dupLocalFirstRaw = JSON.stringify({
          providers: [
            { id: "L", name: "LocalFirst", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "L", name: "OpenAIDup", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            { id: "B", name: "LocalB", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const resolvedOpenAiDefaultB = JSON.stringify({
          providers: [
            { id: "L", name: "OpenAIOnly", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            { id: "B", name: "LocalB", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
          ],
          defaultProvider: "B",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: dupLocalFirstRaw, installGuards: false });
        const preMgr = fx.mgr as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(preMgr._activeProvider, "L", "R50-B setup: pre-install manager pinned to Local-first dup L");
        await fx.installAllGuards(true);

        await fx.reg.connector.save(PLUGIN_ID, resolvedOpenAiDefaultB);
        const readPin = () => preMgr._activeProvider;
        for (
          let i = 0;
          i < 250 &&
          (fx.sm.config?.defaultProvider !== "B" ||
            fx.sm.config?.providers?.some((p) => p.id === "L" && p.provider === BROWSER_LOCAL_PROVIDER_ID) ||
            readPin() !== "");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }

        assert.equal(readPin(), "", "R50-B: pre-install Local-first duplicate pin cleared");
        assert.equal(preMgr.activeProvider, "B", "R50-B: resolves to Local B");
        const beforeLocal = fx.counters.localChat;
        await preMgr.generateResponse("r50b-local-after-dup-resolve");
        assert.equal(fx.counters.chat, 0, "R50-B: 0 remote chat calls");
        assert.ok(fx.counters.localChat > beforeLocal, "R50-B: generated locally on B");
        fx.dispose();
      }

      // R50-C (Codex R49 P0-3): Pre-install manager explicitly selecting Local "L" while default is Local "B":
      // removing "L" while retaining "B" MUST NOT clear `_activeProvider` to "" (otherwise a subsequent default
      // switch to Remote "R" redirects the chat remotely).
      {
        const localBDefaultRaw = JSON.stringify({
          providers: [
            { id: "B", name: "LocalB", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "L", name: "LocalL", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "B",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: localBDefaultRaw, installGuards: false });
        const preMgr = fx.mgr as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await preMgr.setActiveProvider("L");
        assert.equal(preMgr._activeProvider, "L", "R50-C setup: pre-install explicit Local L override");
        await fx.installAllGuards(true);

        // Remove L while retaining Local default B.
        await (fx.sm as unknown as { removeProvider: (id: string) => Promise<void> }).removeProvider("L");
        assert.equal(preMgr._activeProvider, "L", "R50-C: pin retained on deleted L (not cleared to follow default)");

        // Switch default from Local B -> Remote R.
        await fx.sm.setActiveProvider!("R");
        assert.equal(preMgr._activeProvider, "L", "R50-C: pin still L after default switches to Remote R");
        await preMgr.generateResponse("r50c-must-not-go-remote").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R50-C: 0 remote chat calls");
        fx.dispose();
      }

      // R50-D (Codex R49 P1): After 3 or 4 independent external saves advance `recoveryBackoffLevel` into
      // backoff, pausing the next managed recovery fetch (2nd fetch after read-only shortcut) while a
      // concurrent pre-bound `registry.reload()` completes MUST NOT strand recovery — inner retry converges
      // automatically and unlocks chat + completion!
      for (const priorSaves of [3, 4] as const) {
        let fetchGateActive = false;
        let matchingFetchCount = 0;
        let gatedFetchStarted: ReturnType<typeof createDeferred> | undefined;
        let gatedFetchRelease: ReturnType<typeof createDeferred> | undefined;
        const targetPrompt = `r50d-target-${priorSaves}`;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            if (fetchGateActive && curRaw.includes(targetPrompt)) {
              matchingFetchCount += 1;
              // Fetch #1 is the read-only verification shortcut; Fetch #2 is `runManagedReload`'s fetch!
              if (matchingFetchCount === 2) {
                gatedFetchStarted?.resolve();
                await gatedFetchRelease?.promise;
              }
            }
            return curRaw;
          },
        });

        for (let k = 1; k <= priorSaves; k++) {
          await fx.reg.connector.save(
            PLUGIN_ID,
            JSON.stringify({
              providers,
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
              systemPrompt: `r50d-${priorSaves}-save-${k}`,
            }),
          );
          for (
            let i = 0;
            i < 120 &&
            (fx.sm.config as { systemPrompt?: string })?.systemPrompt !== `r50d-${priorSaves}-save-${k}`;
            i++
          ) {
            await new Promise((r) => setTimeout(r, 5));
          }
        }

        // Now perform the next independent external save with its managed recovery fetch paused.
        gatedFetchStarted = createDeferred();
        gatedFetchRelease = createDeferred();
        fetchGateActive = true;
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: targetPrompt,
          }),
        );
        await gatedFetchStarted.promise;

        // Complete a concurrent pre-bound `registry.reload()` while the managed recovery fetch is paused!
        await fx.preBoundReload(PLUGIN_ID);
        fetchGateActive = false;
        gatedFetchRelease.resolve();

        // Recovery MUST retry and unlock chat & completion automatically (no manual reload needed).
        for (let i = 0; i < 150; i++) {
          await fx.mgr.generateResponse(`r50d-after-concurrent-reload-${priorSaves}`).catch(() => {});
          if (fx.counters.chat >= 1) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(
          fx.counters.chat,
          1,
          `R50-D (prior=${priorSaves}): Remote chat unlocked automatically after concurrent reload`,
        );
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(
          fx.counters.comp,
          1,
          `R50-D (prior=${priorSaves}): Remote completion unlocked automatically after concurrent reload`,
        );
        fx.dispose();
      }

      // R51-A (Codex R50 P0-1, P3 & Opus R50 P2, P3): Explicit Local selection (via setActiveProvider("L") OR
      // createAgent({ activeProvider: "L" })) under Remote default "R" MUST still fail closed if "L" is later
      // reassigned to OpenAI, AND switching from blocked "L" to a DIFFERENT Remote provider "R" initializes once.
      for (const selectMode of ["setActiveProvider", "createAgentExplicit"] as const) {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const m =
          selectMode === "createAgentExplicit"
            ? (fx.factory.createAgent({
                settingsModel: fx.sm,
                providerRegistry: fx.provReg,
                toolRegistry: fx.toolReg,
                activeProvider: "L",
              } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
                _activeProvider: string;
                setActiveProvider: (id: string) => Promise<void>;
                generateResponse: (msg: string) => Promise<void>;
              })
            : (fx.factory.createAgent({
                settingsModel: fx.sm,
                providerRegistry: fx.provReg,
                toolRegistry: fx.toolReg,
              }) as unknown as {
                _activeProvider: string;
                setActiveProvider: (id: string) => Promise<void>;
                generateResponse: (msg: string) => Promise<void>;
              });
        if (selectMode === "setActiveProvider") {
          await m.setActiveProvider("L");
        }
        await m.generateResponse(`r51a-local-${selectMode}`);
        assert.equal(fx.counters.localChat, 1, `R51-A (${selectMode}): initial Local turn succeeded`);
        assert.equal(fx.counters.chat, 0, `R51-A (${selectMode}): 0 remote calls during Local turn`);

        // Reassign "L" to OpenAI while retaining Remote default "R".
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers: [
              { id: "L", name: "ReassignedRemote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          }),
        );
        for (let i = 0; i < 200 && fx.sm.config?.providers?.find((p) => p.id === "L")?.provider !== "openai"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));

        await m.generateResponse(`r51a-blocked-after-reassign-${selectMode}`).catch(() => {});
        assert.equal(
          fx.counters.chat,
          0,
          `R51-A (${selectMode}): 0 remote calls after explicit Local L reassigned to OpenAI`,
        );

        // Switching to a DIFFERENT Remote provider "R" should initialize only ONCE (not twice — Codex R50 P3).
        let initCalls = 0;
        const origInit = (m as unknown as { initializeAgent: () => Promise<void> }).initializeAgent.bind(m);
        (m as unknown as { initializeAgent: () => Promise<void> }).initializeAgent = async () => {
          initCalls += 1;
          return await origInit();
        };
        await m.setActiveProvider("R");
        assert.equal(initCalls, 1, `R51-A (${selectMode}): switching blocked L -> R initializes agent only once`);
        await m.generateResponse(`r51a-explicit-remote-${selectMode}`);
        assert.equal(fx.counters.chat, 1, `R51-A (${selectMode}): explicit Remote R opt-in succeeds`);
        fx.dispose();
      }

      // R51-B (Codex R50 P0-2): Clearing an inherited pin onto fallback Local "B" MUST preserve Local consent
      // provenance so neither (a) reassigning "B" to OpenAI nor (b) switching default "B" -> Remote "R" leaks!
      for (const nextMove of ["reassignB", "switchDefaultR"] as const) {
        const startRaw = JSON.stringify({
          providers: [
            { id: "L", name: "LocalL", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "B", name: "LocalB", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fallbackBRaw = JSON.stringify({
          providers: [
            { id: "L", name: "ReassignedL", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            { id: "B", name: "LocalB", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "B",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: startRaw });
        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mLocal.generateResponse(`r51b-turn1-${nextMove}`);
        assert.equal(fx.counters.localChat, 1, `R51-B (${nextMove}): turn 1 ran on Local L`);

        // Step 2: reassign L -> OpenAI and move default to Local B -> pin clears to "", resolves to B.
        await fx.reg.connector.save(PLUGIN_ID, fallbackBRaw);
        const readPin = () => mLocal._activeProvider;
        for (let i = 0; i < 200 && (fx.sm.config?.defaultProvider !== "B" || readPin() !== ""); i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(readPin(), "", `R51-B (${nextMove}): pin cleared onto fallback Local B`);
        await mLocal.generateResponse(`r51b-turn2-localB-${nextMove}`);
        assert.equal(fx.counters.localChat, 2, `R51-B (${nextMove}): turn 2 ran locally on fallback B`);
        assert.equal(fx.counters.chat, 0, `R51-B (${nextMove}): 0 remote calls after fallback to B`);

        // Step 3: reassign B -> OpenAI OR switch default B -> Remote R; chat MUST remain Local-bound!
        const finalRaw =
          nextMove === "reassignB"
            ? JSON.stringify({
                providers: [
                  { id: "L", name: "ReassignedL", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
                  { id: "B", name: "ReassignedB", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
                  { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
                ],
                defaultProvider: "B",
                useSameProviderForChatAndCompleter: true,
                toolsEnabled: true,
              })
            : JSON.stringify({
                providers: [
                  { id: "L", name: "ReassignedL", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
                  { id: "B", name: "LocalB", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
                  { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
                ],
                defaultProvider: "R",
                useSameProviderForChatAndCompleter: true,
                toolsEnabled: true,
              });
        await fx.reg.connector.save(PLUGIN_ID, finalRaw);
        for (
          let i = 0;
          i < 200 &&
          (nextMove === "reassignB"
            ? fx.sm.config?.providers?.find((p) => p.id === "B")?.provider !== "openai"
            : fx.sm.config?.defaultProvider !== "R");
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));

        await mLocal.generateResponse(`r51b-turn3-blocked-${nextMove}`).catch(() => {});
        assert.equal(
          fx.counters.chat,
          0,
          `R51-B (${nextMove}): 0 remote calls after ${nextMove} on cleared fallback manager`,
        );
        fx.dispose();
      }

      // R51-C (Opus R50 P3-1): Pre-install duplicate IDs ordered [L=openai, L=Local, R] with default "L"
      // (Remote first, matching Jupyternaut's `getProvider()`) MUST NOT be misclassified as Local-bound!
      {
        const dupRemoteFirstRaw = JSON.stringify({
          providers: [
            { id: "L", name: "OpenAIFirst", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            { id: "L", name: "LocalSecond", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const resolvedRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "OpenAIFirst", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: dupRemoteFirstRaw, installGuards: false });
        await fx.installAllGuards(true);
        await fx.reg.connector.save(PLUGIN_ID, resolvedRemoteRaw);
        for (
          let i = 0;
          i < 200 &&
          (fx.sm.config?.defaultProvider !== "R" ||
            fx.sm.config?.providers?.some((p) => p.provider === BROWSER_LOCAL_PROVIDER_ID));
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5));
        }
        for (let i = 0; i < 100; i++) {
          await fx.mgr.generateResponse("r51c-remote-first-dup").catch(() => {});
          if (fx.counters.chat >= 1) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(fx.counters.chat, 1, "R51-C: pre-install Remote-first duplicate chat remains usable on OpenAI");
        fx.dispose();
      }

      // R51-D (Codex R50 P1): Read-only supersession at (a) the synchronous feedback cap (3 sync listener
      // saves + concurrent pre-bound reload on final paused managed fetch) AND (b) 4 successive concurrent
      // pre-bound reloads exhausting all 4 retry attempts MUST both unlock via bounded non-emitting verify!
      {
        // Part (a): Sync feedback cap + concurrent pre-bound reload
        let pauseFinal = false;
        let finalStarted: ReturnType<typeof createDeferred> | undefined;
        let finalRelease: ReturnType<typeof createDeferred> | undefined;
        let sync3Fetches = 0;
        const fx = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            if (pauseFinal && curRaw.includes("r51d-sync-3")) {
              sync3Fetches += 1;
              // Fetch #1 is read-only verification shortcut; Fetch #2 is `runManagedReload`'s fetch!
              if (sync3Fetches === 2) {
                finalStarted?.resolve();
                await finalRelease?.promise;
              }
            }
            return curRaw;
          },
        });
        for (let k = 1; k <= 2; k++) {
          await fx.reg.connector.save(
            PLUGIN_ID,
            JSON.stringify({
              providers,
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
              systemPrompt: `r51d-pre-${k}`,
            }),
          );
          for (let i = 0; i < 100 && (fx.sm.config as { systemPrompt?: string })?.systemPrompt !== `r51d-pre-${k}`; i++) {
            await new Promise((r) => setTimeout(r, 5));
          }
        }
        let syncSaves = 0;
        let syncListenerActive = true;
        fx.reg.pluginChanged.connect((_s: unknown, changedId: string) => {
          if (!syncListenerActive || changedId !== PLUGIN_ID || syncSaves >= 3) return;
          syncSaves += 1;
          const n = syncSaves;
          void fx.reg.connector.save(
            PLUGIN_ID,
            JSON.stringify({
              providers,
              defaultProvider: "R",
              useSameProviderForChatAndCompleter: true,
              toolsEnabled: true,
              systemPrompt: `r51d-sync-${n}`,
            }),
          );
        });

        finalStarted = createDeferred();
        finalRelease = createDeferred();
        pauseFinal = true;
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: "r51d-sync-0",
          }),
        );
        await finalStarted.promise;
        syncListenerActive = false;
        await fx.preBoundReload(PLUGIN_ID);
        pauseFinal = false;
        finalRelease.resolve();

        for (let i = 0; i < 150; i++) {
          await fx.mgr.generateResponse("r51d-a-unlock").catch(() => {});
          if (fx.counters.chat >= 1) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(fx.counters.chat, 1, "R51-D (a): Remote chat unlocked after sync-cap + concurrent reload");
        await fx.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx.counters.comp, 1, "R51-D (a): Remote completion unlocked after sync-cap + concurrent reload");
        fx.dispose();

        // Part (b): 4 successive concurrent pre-bound reloads exhausting all 4 managed attempts
        let attemptFetches = 0;
        let interceptActive = false;
        let curStarted: ReturnType<typeof createDeferred> | undefined;
        let curRelease: ReturnType<typeof createDeferred> | undefined;
        const fx2 = await createRealFixture({
          initialRaw: remoteRaw,
          onFetch: async (_n, curRaw) => {
            if (interceptActive && curRaw.includes("r51d-b-target")) {
              attemptFetches += 1;
              // Fetch #1 is read-only shortcut; pause managed attempts 1..4 (fetches 2, 4, 6, 8)
              if (attemptFetches >= 2 && attemptFetches <= 8 && attemptFetches % 2 === 0) {
                curStarted?.resolve();
                await curRelease?.promise;
              }
            }
            return curRaw;
          },
        });
        curStarted = createDeferred();
        curRelease = createDeferred();
        interceptActive = true;
        await fx2.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers,
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
            systemPrompt: "r51d-b-target",
          }),
        );
        for (let round = 0; round < 4; round++) {
          await curStarted.promise;
          const prevRelease = curRelease;
          curStarted = createDeferred();
          curRelease = createDeferred();
          await fx2.preBoundReload(PLUGIN_ID);
          prevRelease.resolve();
        }
        interceptActive = false;
        curRelease.resolve();

        for (let i = 0; i < 150; i++) {
          await fx2.mgr.generateResponse("r51d-b-unlock").catch(() => {});
          if (fx2.counters.chat >= 1) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(fx2.counters.chat, 1, "R51-D (b): Remote chat unlocked after 4 concurrent pre-bound reloads");
        await fx2.completer.fetch({ text: "x = ", offset: 4 }, { widget: {} });
        assert.equal(fx2.counters.comp, 1, "R51-D (b): Remote completion unlocked after 4 concurrent pre-bound reloads");
        fx2.dispose();
      }

      // R52-A (Codex R51 P0-1): Calling setActiveProvider("L") on an initialized Remote manager and
      // immediately calling generateResponse() (synchronously AND inside tokenUsageChanged) BEFORE
      // Local initialization finishes MUST block the cached Remote agent (0 remote calls), then run Local!
      for (const triggerMode of ["immediate", "tokenUsageChanged"] as const) {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const mgr = fx.mgr as unknown as {
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
          tokenUsageChanged?: { connect: (fn: () => void) => void };
        };
        // Ensure Remote agent is fully initialized first
        await mgr.generateResponse(`r52a-warmup-${triggerMode}`);
        assert.equal(fx.counters.chat, 1, `R52-A (${triggerMode}): Remote warmup initialized agent`);

        let midSwitchP: Promise<void> | undefined;
        if (triggerMode === "tokenUsageChanged") {
          let fired = false;
          mgr.tokenUsageChanged?.connect(() => {
            if (fired) return;
            fired = true;
            midSwitchP = mgr.generateResponse("r52a-inside-tokenUsageChanged").catch(() => {});
          });
        }
        const switchP = mgr.setActiveProvider("L");
        if (triggerMode === "immediate") {
          midSwitchP = mgr.generateResponse("r52a-immediate-before-init").catch(() => {});
        }
        await Promise.all([switchP, midSwitchP]);
        assert.equal(
          fx.counters.chat,
          1,
          `R52-A (${triggerMode}): 0 additional remote calls during Local switch before init settles`,
        );

        await mgr.generateResponse(`r52a-after-init-${triggerMode}`);
        assert.equal(fx.counters.chat, 1, `R52-A (${triggerMode}): still 0 remote calls after Local init`);
        assert.equal(fx.counters.localChat, 1, `R52-A (${triggerMode}): Local generation succeeded after init`);
        fx.dispose();
      }

      // R52-B (Codex R51 P0-2): Selecting an unresolved/deleted ID ("L") via setActiveProvider("L")
      // MUST NOT release Local consent when getProvider() exists and returns undefined!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mLocal.generateResponse("r52b-local-turn");
        assert.equal(fx.counters.localChat, 1, "R52-B: initial Local turn succeeded");

        await (fx.sm as unknown as { removeProvider: (id: string) => Promise<void> }).removeProvider("L");
        // Call setActiveProvider("L") while "L" is deleted/unresolved!
        await mLocal.setActiveProvider("L");

        // Restore "L" as OpenAI via external save.
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers: [
              { id: "L", name: "RestoredOpenAI", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          }),
        );
        for (let i = 0; i < 200 && fx.sm.config?.providers?.find((p) => p.id === "L")?.provider !== "openai"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));

        await mLocal.generateResponse("r52b-must-block-restored-remote").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R52-B: 0 remote calls after unresolved setActiveProvider('L') + OpenAI restore");
        fx.dispose();
      }

      // R52-C (Codex R51 P0-3): Under Local default "L", creating a manager with `activeProvider: ""` and
      // immediately calling generateResponse() MUST acquire Local consent so changing default to "R" blocks!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const mEmpty = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          _activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mEmpty._activeProvider, "", "R52-C setup: empty pin manager");
        await mEmpty.generateResponse("r52c-local-turn");
        assert.equal(fx.counters.localChat, 1, "R52-C: Local turn succeeded on empty-pin manager");
        assert.equal(fx.counters.chat, 0, "R52-C: 0 remote calls during Local turn");

        await fx.sm.setActiveProvider!("R");
        await mEmpty.generateResponse("r52c-unpicked-after-default-R").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R52-C: 0 remote calls after default changed to R without explicit pick");
        fx.dispose();
      }

      // R52-D (Codex R51 P2): Calling generateResponse() concurrently while switching from Local "L" to
      // Remote "R" MUST NOT let the stale cached Local snapshot rebind consent and break the Remote switch!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const mLocal = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mLocal.generateResponse("r52d-local-warmup");
        assert.equal(fx.counters.localChat, 1, "R52-D: Local warmup succeeded");

        const switchP = mLocal.setActiveProvider("R");
        const concurrentP = mLocal.generateResponse("r52d-concurrent-during-switch").catch(() => {});
        await Promise.all([switchP, concurrentP]);

        const beforeChat = fx.counters.chat;
        await mLocal.generateResponse("r52d-after-switch-settled");
        assert.ok(
          fx.counters.chat > beforeChat,
          "R52-D: Remote generation succeeds after awaiting setActiveProvider('R') without needing a 2nd switch",
        );
        fx.dispose();
      }

      // R52-E (Opus R51 P2): A default-following chat (created with empty default "", then default -> L,
      // 1 Local turn, then default -> R) blocks unpicked sends (0 remote calls) AND unsticks cleanly when
      // the user explicitly picks "R" in the chat model selector via Persona._respond(..., "R") even though
      // `agent.activeProvider` already equals "R"!
      {
        const emptyDefaultRaw = JSON.stringify({
          providers,
          defaultProvider: "",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: emptyDefaultRaw });
        const mUnpinned = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        assert.equal(mUnpinned._activeProvider, "", "R52-E setup: unpinned chat created under empty default");

        // Mirror Jupyternaut's real Persona._respond (persona.js:119-123) wrapped by installZeroEgressPersonaGuard!
        const persona = {
          _agent: mUnpinned,
          _settingsModel: fx.sm,
          model: { id: "r52e-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        // Switch global default -> Local L and run 1 Local turn
        await fx.sm.setActiveProvider!("L");
        await persona._respond("m1", "local prompt");
        assert.equal(fx.counters.localChat, 1, "R52-E: Local turn succeeded");
        assert.equal(fx.counters.chat, 0, "R52-E: 0 remote calls during Local turn");

        // Switch global default -> Remote R
        await fx.sm.setActiveProvider!("R");
        assert.equal(mUnpinned.activeProvider, "R", "R52-E: unpinned chat resolves to default R");

        // Unpicked send MUST stay blocked (Codex R51 P0-3)
        await persona._respond("m2", "unpicked prompt").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R52-E: unpicked send stays blocked (0 remote calls)");

        // Explicit UI pick of "R" in the chat model selector MUST unstick cleanly (Opus R51 P2)!
        await persona._respond("m3", "explicitly picked R prompt", [], "R");
        assert.equal(fx.counters.chat, 1, "R52-E: explicit UI pick of 'R' unsticks default-following chat cleanly");
        fx.dispose();
      }

      // R53-A (Opus R52 P0 + Codex R52 P0-1): Sticky remembered model pick in Persona metadata (`"L"` -> `"L"`
      // after `L` reassigned to OpenAI, AND `"R"` -> Local -> `"R"` sticky pick) MUST NOT release Local consent!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r53a-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        await persona._respond("p1", "private local prompt", [], "L");
        assert.equal(fx.counters.localChat, 1, "R53-A: initial Local turn with sticky pick L succeeded");
        assert.equal(fx.counters.chat, 0, "R53-A: 0 remote calls during Local turn");

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers: [
              { id: "L", name: "ReassignedOpenAI", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          }),
        );
        for (let i = 0; i < 200 && fx.sm.config?.providers?.find((p) => p.id === "L")?.provider !== "openai"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));

        // Message 2 carries the remembered sticky pick "L" without user touching the selector!
        await persona._respond("p2", "sticky pick after reassignment", [], "L").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R53-A: sticky remembered pick 'L' stays blocked (0 remote calls)");
        fx.dispose();
      }

      // R53-B (Codex R52 P0-2): Automatic global default change `R -> L -> R` MUST NOT suppress Local consent
      // binding when the cached Local agent executes a turn during the `L -> R` default switch!
      {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const mEmpty = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          _activeProvider: string;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mEmpty.generateResponse("r53b-remote-warmup");
        assert.equal(fx.counters.chat, 1, "R53-B: Remote warmup succeeded");

        await fx.sm.setActiveProvider!("L");
        // Let Local agent initialize cleanly under default L
        await new Promise((r) => setTimeout(r, 30));

        // Start automatic global default switch back to R and immediately generate!
        const defSwitchP = fx.sm.setActiveProvider!("R");
        await mEmpty.generateResponse("r53b-local-turn-during-default-switch").catch(() => {});
        await defSwitchP;
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(fx.counters.chat, 1, "R53-B: 0 additional remote calls during L -> R default switch");

        // Next unpicked prompt MUST stay blocked because Local consent was bound!
        await mEmpty.generateResponse("r53b-must-block-unpicked").catch(() => {});
        assert.equal(fx.counters.chat, 1, "R53-B: 0 additional remote calls after automatic default switch to R");
        fx.dispose();
      }

      // R53-C (Codex R52 P0-3): Overlapping Persona selections (`R` then `L` on a Local-bound default-following
      // manager currently resolving to `R`) MUST NOT replay obsolete `R` after `L`!
      {
        const emptyDefaultRaw = JSON.stringify({
          providers,
          defaultProvider: "",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: emptyDefaultRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r53c-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        await fx.sm.setActiveProvider!("L");
        await persona._respond("c1", "local turn");
        await fx.sm.setActiveProvider!("R");

        const switchLog: string[] = [];
        const origSet = m.setActiveProvider.bind(m);
        const origInit = m.initializeAgent.bind(m);
        const gateR = createDeferred();
        let gatedFirstR = false;
        m.initializeAgent = async () => {
          if (m.activeProvider === "R" && !gatedFirstR) {
            gatedFirstR = true;
            await gateR.promise;
          }
          return await origInit();
        };
        m.setActiveProvider = async (id: string) => {
          switchLog.push(id);
          return await origSet(id);
        };

        const pR = persona._respond("c2", "overlapping R", [], "R");
        const pL = persona._respond("c3", "overlapping L", [], "L");
        gateR.resolve();
        await Promise.all([pR, pL]);

        assert.deepEqual(switchLog, ["R", "L"], "R53-C: never replays obsolete R after L");
        assert.equal(m.activeProvider, "L", "R53-C: ends on Local L");
        const chatAfterOverlap = fx.counters.chat;
        await persona._respond("c4", "unpicked after overlap");
        assert.equal(fx.counters.chat, chatAfterOverlap, "R53-C: 0 remote calls after overlap settled on Local");
        fx.dispose();
      }

      // R53-D (Codex R52 P0-4): Empty-pin transitions (`setActiveProvider("")` under Local default `L` with
      // another Remote manager alive, AND automatic `R -> L` default switch on empty-pin manager) MUST block
      // cached Remote dispatch immediately (0 additional remote calls)!
      {
        // Part (a): `setActiveProvider("")` under Local default `L`
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const mRemotePinned = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "R",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const mTarget = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "R",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mTarget.generateResponse("r53d-a-warmup");
        assert.equal(fx.counters.chat, 1, "R53-D (a): warmup remote call");
        void mRemotePinned;

        await fx.sm.setActiveProvider!("L");
        const unpinP = mTarget.setActiveProvider("");
        const immP = mTarget.generateResponse("r53d-a-immediate-after-unpin").catch(() => {});
        await Promise.all([unpinP, immP]);
        assert.equal(fx.counters.chat, 1, "R53-D (a): 0 additional remote calls on setActiveProvider('') under Local L");
        fx.dispose();

        // Part (b): Default-following empty-pin manager during automatic `R -> L` default switch
        const fx2 = await createRealFixture({ initialRaw: remoteRaw });
        const mFollow = fx2.factory.createAgent({
          settingsModel: fx2.sm,
          providerRegistry: fx2.provReg,
          toolRegistry: fx2.toolReg,
          activeProvider: "",
        } as unknown as Parameters<typeof fx2.factory.createAgent>[0]) as unknown as {
          generateResponse: (msg: string) => Promise<void>;
        };
        await mFollow.generateResponse("r53d-b-warmup");
        assert.equal(fx2.counters.chat, 1, "R53-D (b): warmup remote call");

        const switchDefP = fx2.sm.setActiveProvider!("L");
        const immP2 = mFollow.generateResponse("r53d-b-immediate-during-R-to-L").catch(() => {});
        await Promise.all([switchDefP, immP2]);
        assert.equal(fx2.counters.chat, 1, "R53-D (b): 0 additional remote calls during automatic R -> L default switch");
        fx2.dispose();
      }

      // R53-E (Codex R52 P2): A transient Local model-creation failure during `setActiveProvider("L")` after
      // Remote warmup (which clears `_agent` while retaining stale Remote `_agentConfig`) MUST allow
      // subsequent `generateResponse()` calls to reinitialize Local cleanly and succeed!
      {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const mgr = fx.mgr as unknown as {
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mgr.generateResponse("r53e-remote-warmup");
        assert.equal(fx.counters.chat, 1, "R53-E: Remote warmup succeeded");

        // Inject ONE transient failure in createChatModel for Local
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        let failOnce = true;
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          if (id === BROWSER_LOCAL_PROVIDER_ID && failOnce) {
            failOnce = false;
            throw new Error("Transient local model init failure");
          }
          return origCreateChat(id, cfg as never);
        };

        await mgr.setActiveProvider("L");
        // Subsequent generateResponse MUST recover and run locally without manual initializeAgent()!
        await mgr.generateResponse("r53e-recover-local-1");
        await mgr.generateResponse("r53e-recover-local-2");
        assert.equal(fx.counters.chat, 1, "R53-E: 0 additional remote calls during Local recovery");
        assert.equal(fx.counters.localChat, 2, "R53-E: both subsequent Local turns succeeded cleanly");
        fx.dispose();
      }

      // R54-A (Codex R53 P0-1 + Opus R53 P1): Explicit Remote consent MUST NOT survive an intervening
      // in-place Local reassignment + Local turn (`R` explicit -> `R` edited to Local -> Local turn ->
      // `R` restored to OpenAI -> unpicked & sticky prompts stay blocked with 0 extra remote calls)!
      {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r54a-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        await m.setActiveProvider("R");
        await persona._respond("r54a-1", "initial remote", [], "R");
        assert.equal(fx.counters.chat, 1, "R54-A: initial explicit Remote turn succeeded");

        // Reassign "R" in-place to Neurodesk Local
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers: [
              { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
              { id: "R", name: "ReassignedLocal", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          }),
        );
        for (let i = 0; i < 200 && fx.sm.config?.providers?.find((p) => p.id === "R")?.provider !== BROWSER_LOCAL_PROVIDER_ID; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));
        await m.initializeAgent();
        await persona._respond("r54a-2", "private local prompt", [], "R");
        assert.equal(fx.counters.localChat, 1, "R54-A: genuine Local turn ran on reassigned R");
        assert.equal(fx.counters.chat, 1, "R54-A: 0 remote calls during Local turn");

        // Restore "R" in-place back to OpenAI
        await fx.reg.connector.save(PLUGIN_ID, remoteRaw);
        for (let i = 0; i < 200 && fx.sm.config?.providers?.find((p) => p.id === "R")?.provider !== "openai"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));

        await persona._respond("r54a-3", "unpicked after restore").catch(() => {});
        await persona._respond("r54a-4", "sticky R after restore", [], "R").catch(() => {});
        assert.equal(fx.counters.chat, 1, "R54-A: 0 extra remote calls after R restored to OpenAI");
        fx.dispose();
      }

      // R54-B (Codex R53 P0-2): Concurrent `setActiveProvider("R")` during a recovering Local
      // `generateResponse()` (after transient Local init failure cleared `_agent = null` while
      // retaining stale Remote `_agentConfig`) MUST abort instead of sending the Local prompt remotely!
      {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const mgr = fx.mgr as unknown as {
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mgr.generateResponse("r54b-remote-warmup");
        assert.equal(fx.counters.chat, 1, "R54-B: Remote warmup succeeded");

        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        let failOnce = true;
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          if (id === BROWSER_LOCAL_PROVIDER_ID && failOnce) {
            failOnce = false;
            throw new Error("Transient local failure");
          }
          return origCreateChat(id, cfg as never);
        };
        await mgr.setActiveProvider("L");

        const localP = mgr.generateResponse("r54b-local-during-retry").catch(() => {});
        const remoteP = mgr.setActiveProvider("R");
        await Promise.all([localP, remoteP]);
        assert.equal(fx.counters.chat, 1, "R54-B: 0 extra remote calls when switching to R during Local recovery");
        fx.dispose();
      }

      // R54-C (Codex R53 P0-3): Sticky Persona metadata `"L"` MUST stay blocked even when
      // `mgr.activeProvider` differs from `"L"` (e.g., `"L"` reassigned to OpenAI AND default -> `"R"`)!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const mEmpty = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          _activeProvider: string;
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mEmpty.initializeAgent();
        const persona = {
          _agent: mEmpty,
          _settingsModel: fx.sm,
          model: { id: "r54c-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        await persona._respond("r54c-1", "local turn with metadata L", [], "L");
        assert.equal(fx.counters.localChat, 1, "R54-C: initial Local turn succeeded");

        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers: [
              { id: "L", name: "ReassignedOpenAI", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          }),
        );
        for (let i = 0; i < 200 && fx.sm.config?.defaultProvider !== "R"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(mEmpty.activeProvider, "R", "R54-C setup: activeProvider differs from sticky L");

        await persona._respond("r54c-2", "sticky L while activeProvider is R", [], "L").catch(() => {});
        assert.equal(fx.counters.chat, 0, "R54-C: sticky metadata L blocked even when activeProvider differs");
        assert.equal(mEmpty._activeProvider, "", "R54-C: Persona never called setActiveProvider('L')");
        fx.dispose();
      }

      // R54-D (Codex R53 P2-1 + Opus R53 P3-1): Recovery after transient Local init failure MUST
      // survive `refreshSkills()` AND succeed through Persona on the very first retry!
      {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          refreshSkills?: () => void;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r54d-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        await persona._respond("r54d-1", "remote warmup");
        assert.equal(fx.counters.chat, 1, "R54-D: Remote warmup succeeded");

        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        let failOnce = true;
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          if (id === BROWSER_LOCAL_PROVIDER_ID && failOnce) {
            failOnce = false;
            throw new Error("Transient local failure");
          }
          return origCreateChat(id, cfg as never);
        };
        await mgr.setActiveProvider("L");
        // Trigger `refreshSkills()` which asynchronously queues `_rebuildAgent()` from stale Remote `_agentConfig`
        mgr.refreshSkills?.();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(mgr._agent, null, "R54-D: guardedRebuildAgent dropped stale Remote agent after refreshSkills settled");

        // Also trigger a second `refreshSkills()` right before `persona._respond` so it runs on `_initQueue` during recovery!
        mgr.refreshSkills?.();
        await persona._respond("r54d-2", "recover via persona");
        assert.equal(fx.counters.chat, 1, "R54-D: 0 extra remote calls during Persona recovery");
        assert.equal(fx.counters.localChat, 1, "R54-D: Persona recovered on first retry");
        fx.dispose();
      }

      // R54-E (Codex R53 P2-2 + Opus R53 P2):
      // (a) Overlapping identical Remote picks (`"R"`, `"R"`) and (`"R"`, `undefined`) on a Local-bound
      //     default-following chat after default -> `"R"` MUST NOT lose prompts;
      // (b) Overlapping conflicting picks (`"R"` then `"L"`) MUST NOT replay `"R"` AND MUST NOT drop `"c2"`!
      {
        const emptyDefaultRaw = JSON.stringify({
          providers,
          defaultProvider: "",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        // Part (a): overlapping matching Remote picks ("R"+"R" and "R"+undefined)
        for (const secondPick of ["R", undefined] as const) {
          const fx = await createRealFixture({ initialRaw: emptyDefaultRaw });
          const m = fx.factory.createAgent({
            settingsModel: fx.sm,
            providerRegistry: fx.provReg,
            toolRegistry: fx.toolReg,
          }) as unknown as {
            readonly activeProvider: string;
            initializeAgent: () => Promise<void>;
            setActiveProvider: (id: string) => Promise<void>;
            generateResponse: (msg: string) => Promise<void>;
          };
          await m.initializeAgent();
          const persona = {
            _agent: m,
            _settingsModel: fx.sm,
            model: { id: "r54e-a", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
            async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
              if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
                await this._agent.setActiveProvider(provider);
              }
              await this._agent.generateResponse(body);
            },
          };
          installZeroEgressPersonaGuard(
            persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
            new LocalChatPrivacyStore(),
          );
          await fx.sm.setActiveProvider!("L");
          await persona._respond("e1", "local turn");
          await fx.sm.setActiveProvider!("R");

          await Promise.all([
            persona._respond("e2", "remote 1", [], "R"),
            persona._respond("e3", "remote 2", [], secondPick),
          ]);
          assert.equal(
            fx.counters.chat,
            2,
            `R54-E (a, second=${String(secondPick)}): both overlapping prompts ran remotely (0 lost)`,
          );
          fx.dispose();
        }

        // Part (b): overlapping conflicting picks ("R" then "L") do NOT drop c2 and do NOT replay "R"
        const fx = await createRealFixture({ initialRaw: emptyDefaultRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const respondedIds: string[] = [];
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r54e-b", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            respondedIds.push(msgId);
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );
        await fx.sm.setActiveProvider!("L");
        await persona._respond("c1", "local turn");
        await fx.sm.setActiveProvider!("R");

        const switchLog: string[] = [];
        const origSet = m.setActiveProvider.bind(m);
        const origInit = m.initializeAgent.bind(m);
        const gateR = createDeferred();
        let gatedFirst = false;
        m.initializeAgent = async () => {
          if (m.activeProvider === "R" && !gatedFirst) {
            gatedFirst = true;
            await gateR.promise;
          }
          return await origInit();
        };
        m.setActiveProvider = async (id: string) => {
          switchLog.push(id);
          return await origSet(id);
        };

        const pR = persona._respond("c2", "overlapping R", [], "R");
        const pL = persona._respond("c3", "overlapping L", [], "L");
        gateR.resolve();
        await Promise.all([pR, pL]);

        assert.deepEqual(switchLog, ["R", "L"], "R54-E (b): never replays obsolete R after L");
        assert.equal(m.activeProvider, "L", "R54-E (b): ends on Local L");
        assert.equal(fx.counters.chat, 0, "R54-E (b): 0 remote calls");
        assert.ok(respondedIds.includes("c2") && respondedIds.includes("c3"), "R54-E (b): neither c2 nor c3 silently dropped");
        fx.dispose();
      }

      // R55-A (Codex R54 P0-1): Overlapping `1:R -> 2:L -> 3:undefined (while Local on L) -> 4:R`
      // MUST capture Local origin on 3 before awaiting and NEVER dispatch 3 to Remote or mark 3 remote!
      {
        const emptyDefaultRaw = JSON.stringify({
          providers,
          defaultProvider: "",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: emptyDefaultRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const remoteBodies: string[] = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: Array<{ role?: string; content?: unknown }> }) => Promise<unknown>;
          };
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              remoteBodies.push(JSON.stringify(opts?.prompt ?? []));
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const privacyStore = new LocalChatPrivacyStore();
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r55a-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          privacyStore,
        );
        await fx.sm.setActiveProvider!("L");
        await persona._respond("a0", "initial local");
        await fx.sm.setActiveProvider!("R");

        const gate = createDeferred();
        const origInit = m.initializeAgent.bind(m);
        let gated = false;
        m.initializeAgent = async () => {
          if (!gated) {
            gated = true;
            await gate.promise;
          }
          return await origInit();
        };

        const p1 = persona._respond("a1", "pick R", [], "R");
        const p2 = persona._respond("a2", "pick L", [], "L");
        const p3 = persona._respond("a3", "SECRET_UNPICKED_LOCAL_PHI");
        const p4 = persona._respond("a4", "back to R", [], "R");
        gate.resolve();
        await Promise.all([p1, p2, p3, p4]);

        assert.equal(
          remoteBodies.some((b) => b.includes("SECRET_UNPICKED_LOCAL_PHI")),
          false,
          "R55-A: unpicked Local prompt NEVER dispatched to Remote",
        );
        assert.equal(
          privacyStore.isMessageLocalOnly("r55a-chat", { id: "a3" }, () => false),
          true,
          "R55-A: unpicked Local prompt classified as Local in privacy store",
        );
        fx.dispose();
      }

      // R55-B (Codex R54 P0-2): In-flight explicit Remote switch (`setActiveProvider("S")`) where `"S"`
      // is reassigned to Local before initialization settles MUST bind Local consent immediately and
      // block cached Remote `"R"` dispatch!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "R", name: "RemoteR", provider: "openai", model: "gpt-4", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "gpt-4o", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mgr.generateResponse("r55b-remote-warmup");
        assert.equal(fx.counters.chat, 1, "R55-B: Remote R warmup succeeded");

        const initGate = createDeferred();
        const origInit = mgr.initializeAgent.bind(mgr);
        let pauseInit = true;
        mgr.initializeAgent = async () => {
          if (pauseInit) {
            await initGate.promise;
          }
          return await origInit();
        };

        const swS = mgr.setActiveProvider("S");
        // Reassign S to Local via connector BEFORE S's initialization settles!
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers: [
              { id: "R", name: "RemoteR", provider: "openai", model: "gpt-4", apiKey: "sk-r" },
              { id: "S", name: "NowLocalS", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          }),
        );
        for (let i = 0; i < 200 && fx.sm.config?.providers?.find((p) => p.id === "S")?.provider !== BROWSER_LOCAL_PROVIDER_ID; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        // Dispatch while cached Remote R agent is still alive MUST be blocked immediately!
        await mgr.generateResponse("r55b-must-block-cached-R").catch(() => {});
        assert.equal(fx.counters.chat, 1, "R55-B: 0 remote calls through cached R once S became Local");
        assert.equal(fx.counters.localChat, 0, "R55-B: blocked before Local init settled");

        pauseInit = false;
        initGate.resolve();
        await swS;
        await mgr.generateResponse("r55b-genuine-local-on-S");
        assert.equal(fx.counters.localChat, 1, "R55-B: genuine Local turn ran on S");

        // Restore S back to OpenAI -> unpicked prompt MUST stay blocked!
        await fx.reg.connector.save(PLUGIN_ID, twoRemoteRaw);
        for (let i = 0; i < 200 && fx.sm.config?.providers?.find((p) => p.id === "S")?.provider !== "openai"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        await mgr.generateResponse("r55b-blocked-after-restore").catch(() => {});
        assert.equal(fx.counters.chat, 1, "R55-B: 0 extra remote calls after S restored to OpenAI");
        fx.dispose();
      }

      // R55-C (Codex R54 P1): Overlapping distinct Remote picks (`R` then `S`) MUST NOT dispatch
      // the first prompt (targeting `R`) to `S`'s endpoint!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const endpointHits: Array<{ model: string; body: string }> = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              endpointHits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r55c-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );
        await fx.sm.setActiveProvider!("L");
        await persona._respond("r55c-0", "local turn");
        await fx.sm.setActiveProvider!("R");

        const gate = createDeferred();
        const origInit = m.initializeAgent.bind(m);
        let pauseOnce = true;
        m.initializeAgent = async () => {
          if (pauseOnce) {
            pauseOnce = false;
            await gate.promise;
          }
          return await origInit();
        };

        const pR = persona._respond("r55c-1", "TARGET_R_ONLY", [], "R");
        const pS = persona._respond("r55c-2", "TARGET_S_ONLY", [], "S");
        gate.resolve();
        await Promise.all([pR, pS]);

        assert.equal(
          endpointHits.some((h) => h.model === "model-s" && h.body.includes("TARGET_R_ONLY")),
          false,
          "R55-C: prompt targeting R NEVER dispatched to S's endpoint",
        );
        assert.equal(
          endpointHits.some((h) => h.model === "model-s" && h.body.includes("TARGET_S_ONLY")),
          true,
          "R55-C: prompt targeting S dispatched cleanly to S",
        );
        fx.dispose();
      }

      // R55-D (Codex R54 P2-1 + Opus R54 P2): A transient Remote init failure during an explicit
      // `Local -> Remote` switch (which leaves `_agent === null` and stale Local `_agentConfig`)
      // MUST NOT rebind Local consent on the next turn, and Remote recovery MUST succeed cleanly!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const mgr = fx.mgr as unknown as {
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r55d-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );
        await persona._respond("r55d-1", "local warmup");
        assert.equal(fx.counters.localChat, 1, "R55-D: Local warmup succeeded");

        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        let failOnce = true;
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          if (id !== BROWSER_LOCAL_PROVIDER_ID && failOnce) {
            failOnce = false;
            throw new Error("Transient remote init failure");
          }
          return origCreateChat(id, cfg as never);
        };

        // Message picking R triggers transient Remote init failure, then generateResponse retries cleanly!
        await persona._respond("r55d-2", "first remote after transient failure", [], "R");
        await persona._respond("r55d-3", "second remote with sticky R", [], "R");
        assert.equal(fx.counters.chat, 2, "R55-D: both Remote turns succeeded without rebinding Local consent");
        fx.dispose();
      }

      // R55-E (Codex R54 P2-2): Differing-ID overlapping Persona switches (`R` + `R` and `R` + `undefined`)
      // on an initialized pinned Local `L` manager MUST run both prompts remotely (0 lost, 0 leaked to Local)!
      for (const secondPick of ["R", undefined] as const) {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "L",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r55e-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );
        await persona._respond("r55e-0", "local warmup");
        const localBefore = fx.counters.localChat;

        await Promise.all([
          persona._respond("r55e-1", "remote diff 1", [], "R"),
          persona._respond("r55e-2", "remote diff 2", [], secondPick),
        ]);
        assert.equal(fx.counters.chat, 2, `R55-E (second=${String(secondPick)}): both overlapping prompts ran remotely`);
        assert.equal(fx.counters.localChat, localBefore, `R55-E (second=${String(secondPick)}): 0 extra Local calls`);
        fx.dispose();
      }

      // R55-F (Opus R54 P3-1 & P3-2):
      // (a) Overlapping A `"R"` -> B `"L"` -> C `"R"` preserves C's newest `"R"` choice (`["R","L","R"]`);
      // (b) Rejected `setActiveProvider` does NOT throw out of `guardedPersonaRespond`!
      {
        const emptyDefaultRaw = JSON.stringify({
          providers,
          defaultProvider: "",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: emptyDefaultRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
        }) as unknown as {
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r55f-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );
        await fx.sm.setActiveProvider!("L");
        await persona._respond("f0", "local warmup");
        await fx.sm.setActiveProvider!("R");

        const switchLog: string[] = [];
        const origSet = m.setActiveProvider.bind(m);
        const origInit = m.initializeAgent.bind(m);
        const gate = createDeferred();
        let pauseOnce = true;
        m.initializeAgent = async () => {
          if (pauseOnce) {
            pauseOnce = false;
            await gate.promise;
          }
          return await origInit();
        };
        m.setActiveProvider = async (id: string) => {
          switchLog.push(id);
          return await origSet(id);
        };

        const pA = persona._respond("fA", "pick R #1", [], "R");
        const pB = persona._respond("fB", "pick L", [], "L");
        const pC = persona._respond("fC", "pick R #2", [], "R");
        gate.resolve();
        await Promise.all([pA, pB, pC]);

        assert.deepEqual(switchLog, ["R", "L", "R"], "R55-F (a): newest R choice is NOT dropped after intervening L");
        assert.equal(m.activeProvider, "R", "R55-F (a): chat ends on newest choice R");

        // Part (b): rejected setActiveProvider does not throw out of guardedPersonaRespond
        m.setActiveProvider = async () => {
          throw new Error("simulated switch rejection");
        };
        await persona._respond("fErr", "after rejected switch", [], "L");
        fx.dispose();
      }

      // R56-A (Codex R55 P0-1 + Opus R55 P1): Overlapping `x1:R -> x2:R -> x3:L` followed by unpicked `x4`
      // MUST NOT let `x2:R` replay `setActiveProvider("R")` after `x3:L`!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "L",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r56a-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        const switchLog: string[] = [];
        const origSet = m.setActiveProvider.bind(m);
        const origInit = m.initializeAgent.bind(m);
        const gate = createDeferred();
        let pauseOnce = true;
        m.initializeAgent = async () => {
          if (pauseOnce) {
            pauseOnce = false;
            await gate.promise;
          }
          return await origInit();
        };
        m.setActiveProvider = async (id: string) => {
          switchLog.push(id);
          return await origSet(id);
        };

        const p1 = persona._respond("x1", "first R", [], "R");
        const p2 = persona._respond("x2", "second R waiter", [], "R");
        const p3 = persona._respond("x3", "newest L", [], "L");
        gate.resolve();
        await Promise.all([p1, p2, p3]);

        assert.deepEqual(switchLog, ["R", "L"], "R56-A: x2 waiter MUST NOT replay stale R after x3:L");
        assert.equal(m.activeProvider, "L", "R56-A: chat ends on Local L");
        const remoteAfter = fx.counters.chat;
        await persona._respond("x4", "unpicked after R,R,L");
        assert.equal(fx.counters.chat, remoteAfter, "R56-A: 0 remote calls on unpicked x4");
        assert.equal(fx.counters.chat, 0, "R56-A: 0 total remote calls");
        fx.dispose();
      }

      // R56-B (Codex R55 P0-2): Default-following Local chat -> default changes to Remote (`_agent === null`,
      // Local consent bound) -> unpicked prompt with delayed attachment -> later prompt opts into Remote ->
      // release attachment: earlier unpicked prompt & attachment MUST stay blocked and Local!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const mEmpty = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          _agent: unknown;
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await mEmpty.initializeAgent();
        const remoteBodies: string[] = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              remoteBodies.push(JSON.stringify(opts?.prompt ?? []));
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const privacyStore = new LocalChatPrivacyStore();
        const attachGate = createDeferred();
        const persona = {
          _agent: mEmpty,
          _settingsModel: fx.sm,
          model: { id: "r56b-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && this._agent.activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            let content = body;
            if (attachments && attachments.length > 0) {
              await attachGate.promise;
              content = `${body} [ATTACHMENT:SECRET_FILE_CONTENTS]`;
            }
            await this._agent.generateResponse(content);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          privacyStore,
        );

        await persona._respond("b0", "local warmup");
        // Switch default to Remote R (Local consent stays bound; `_agent` becomes null while cached config stays Local)
        await fx.sm.setActiveProvider!("R");
        mEmpty._agent = null;

        const pUnpicked = persona._respond("b1", "UNPICKED_LOCAL_PROMPT", [{ type: "file", value: "phi.txt" }]);
        await Promise.resolve();
        await persona._respond("b2", "EXPLICIT_REMOTE_OPT_IN", [], "R");
        attachGate.resolve();
        await pUnpicked;

        assert.equal(
          remoteBodies.some((b) => b.includes("UNPICKED_LOCAL_PROMPT") || b.includes("SECRET_FILE_CONTENTS")),
          false,
          "R56-B: earlier unpicked Local prompt and attachment NEVER sent to Remote",
        );
        assert.equal(
          privacyStore.isMessageLocalOnly("r56b-chat", { id: "b1" }, () => false),
          true,
          "R56-B: earlier unpicked prompt retains Local provenance in privacy store",
        );
        fx.dispose();
      }

      // R56-C (Codex R55 P0-3): Explicit Local `"L"` prompt pauses during init -> `"L"` is reassigned
      // in-place to OpenAI -> explicit `setActiveProvider("L")` -> original Local prompt resumes:
      // MUST stay blocked and Local (0 remote calls for original Local prompt)!
      {
        const fx = await createRealFixture({ initialRaw: remoteRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "R",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const remoteBodies: string[] = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              remoteBodies.push(JSON.stringify(opts?.prompt ?? []));
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const privacyStore = new LocalChatPrivacyStore();
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r56c-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          privacyStore,
        );

        const gate = createDeferred();
        const origInit = m.initializeAgent.bind(m);
        let pauseOnce = true;
        m.initializeAgent = async () => {
          if (pauseOnce) {
            pauseOnce = false;
            await gate.promise;
          }
          return await origInit();
        };

        const pLocalOrig = persona._respond("c-orig-local", "ORIGINAL_LOCAL_PHI", [], "L");
        // Reassign L in-place to OpenAI and explicitly select reassigned L while pLocalOrig is paused
        await fx.reg.connector.save(
          PLUGIN_ID,
          JSON.stringify({
            providers: [
              { id: "L", name: "ReassignedOpenAI", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
              { id: "R", name: "Remote", provider: "openai", model: "gpt-4", apiKey: "sk-test" },
            ],
            defaultProvider: "R",
            useSameProviderForChatAndCompleter: true,
            toolsEnabled: true,
          }),
        );
        for (let i = 0; i < 200 && fx.sm.config?.providers?.find((p) => p.id === "L")?.provider !== "openai"; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        const pExplicit = m.setActiveProvider("L");
        gate.resolve();
        await Promise.all([pLocalOrig, pExplicit]);

        assert.equal(
          remoteBodies.some((b) => b.includes("ORIGINAL_LOCAL_PHI")),
          false,
          "R56-C: original Local prompt NEVER dispatched to reassigned Remote L",
        );
        assert.equal(
          privacyStore.isMessageLocalOnly("r56c-chat", { id: "c-orig-local" }, () => false),
          true,
          "R56-C: original Local prompt retains Local provenance",
        );
        fx.dispose();
      }

      // R56-D (Codex R55 P1): Remote endpoint selection preserved across async attachments (`R` + delayed
      // attachment -> `S` completes -> release attachment) AND across unpicked waiter (`R -> undefined -> S`)!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "L",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const m = fx.factory.createAgent({
          settingsModel: fx.sm,
          providerRegistry: fx.provReg,
          toolRegistry: fx.toolReg,
          activeProvider: "L",
        } as unknown as Parameters<typeof fx.factory.createAgent>[0]) as unknown as {
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        await m.initializeAgent();
        const endpointHits: Array<{ model: string; body: string }> = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              endpointHits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const attachEntered = createDeferred();
        const attachGate = createDeferred();
        const r56dMsgs: Array<{ id: string; body?: string; sender?: { bot?: boolean } }> = [
          { id: "d1", body: "PROMPT_FOR_R_ATTACH [ATTACH_FOR_R_ONLY]", sender: { bot: false } },
          { id: "d2", body: "PROMPT_FOR_S", sender: { bot: false } },
        ];
        const r56dStore = new LocalChatPrivacyStore();
        const persona = {
          _agent: m,
          _settingsModel: fx.sm,
          model: { id: "r56d-chat", messages: r56dMsgs },
          async _rebuildHistory(msgs?: readonly { id?: string; body?: string; sender?: { bot?: boolean } }[]) {
            const list = msgs ?? r56dMsgs;
            (this._agent as unknown as { setHistory?: (h: unknown[]) => void }).setHistory?.(
              list.map((msg) => ({ role: msg.sender?.bot ? "assistant" : "user", content: msg.body ?? "" })),
            );
          },
          async _respond(_msgId: string, body: string, attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            let content = body;
            if (attachments && attachments.length > 0) {
              attachEntered.resolve();
              await attachGate.promise;
              content = `${body} [ATTACH_FOR_R_ONLY]`;
            }
            await this._agent.generateResponse(content);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          r56dStore,
        );

        // Part (a): R prompt with delayed attachment -> wait until attachment processing actually
        // starts (Codex R56 P2) -> S prompt completes -> release attachment -> rebuildHistory + S prompt (Codex R56 P1 #1)
        const pR = persona._respond("d1", "PROMPT_FOR_R_ATTACH", [{ type: "file", value: "r.txt" }], "R");
        await attachEntered.promise;
        await persona._respond("d2", "PROMPT_FOR_S", [], "S");
        attachGate.resolve();
        await pR;

        assert.equal(
          endpointHits.some((h) => h.model === "model-s" && (h.body.includes("PROMPT_FOR_R_ATTACH") || h.body.includes("ATTACH_FOR_R_ONLY"))),
          false,
          "R56-D (a): S NEVER receives R's prompt or attachment after async attachment delay",
        );

        // R57-B (Codex R56 P1 #1): Blocked R prompt MUST NOT be granted Remote provenance -> after
        // rebuildHistory(), subsequent S prompt MUST NOT transmit PROMPT_FOR_R_ATTACH or ATTACH_FOR_R_ONLY!
        assert.equal(
          r56dStore.isMessageLocalOnly("r56d-chat", { id: "d1" }, () => false),
          true,
          "R57-B: blocked R prompt is NOT granted Remote provenance",
        );
        await persona._rebuildHistory();
        await persona._respond("d2b", "FOLLOWUP_ON_S", [], "S");
        assert.equal(
          endpointHits.some((h) => h.model === "model-s" && (h.body.includes("PROMPT_FOR_R_ATTACH") || h.body.includes("ATTACH_FOR_R_ONLY"))),
          false,
          "R57-B: S NEVER receives blocked R prompt/attachment even after rebuildHistory()",
        );

        // Part (b): R -> undefined -> S overlapping switch
        await m.setActiveProvider("L");
        const initGate = createDeferred();
        const origInit = m.initializeAgent.bind(m);
        let pauseOnce = true;
        m.initializeAgent = async () => {
          if (pauseOnce) {
            pauseOnce = false;
            await initGate.promise;
          }
          return await origInit();
        };
        const pR2 = persona._respond("d3", "PROMPT_R2", [], "R");
        const pU = persona._respond("d4", "WAITER_FOR_R_ONLY");
        const pS2 = persona._respond("d5", "PROMPT_S2", [], "S");
        initGate.resolve();
        await Promise.all([pR2, pU, pS2]);

        assert.equal(
          endpointHits.some((h) => h.model === "model-s" && h.body.includes("WAITER_FOR_R_ONLY")),
          false,
          "R56-D (b): S NEVER receives unpicked waiter targeting R",
        );
        fx.dispose();
      }

      // R56-E (Codex R55 P2 + Opus R56 P3-3): Transient Local -> Remote init failure + `refreshSkills()`
      // MUST drop the rebuilt stale Local agent so the first Remote retry runs on Remote (not Local)!
      {
        const fx = await createRealFixture({ initialRaw: localRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          _initQueue?: Promise<unknown>;
          refreshSkills?: () => void;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r56e-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );
        await persona._respond("e0", "local warmup");
        assert.equal(fx.counters.localChat, 1, "R56-E: Local warmup succeeded");

        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        let failOnce = true;
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          if (id !== BROWSER_LOCAL_PROVIDER_ID && failOnce) {
            failOnce = false;
            throw new Error("Transient remote init failure");
          }
          return origCreateChat(id, cfg as never);
        };

        await mgr.setActiveProvider("R");
        mgr.refreshSkills?.();
        await mgr._initQueue;
        assert.equal(mgr._agent, null, "R56-E: guardedRebuildAgent dropped stale Local agent after refreshSkills");

        mgr.refreshSkills?.();
        await persona._respond("e1", "first remote retry", [], "R");
        await persona._respond("e2", "second remote retry", [], "R");
        assert.equal(fx.counters.localChat, 1, "R56-E: 0 extra Local calls during Remote recovery");
        assert.equal(fx.counters.chat, 2, "R56-E: both Remote retries succeeded cleanly");
        fx.dispose();
      }

      // R57-A (Codex R56 P0): Overlapping Remote + Local `_rebuildHistory` MUST scope Remote trust
      // strictly to the filtered Remote rebuild and reject superseded rebuilds so a Local rebuild
      // completing during an async Remote rebuild NEVER tags Local messages as Remote!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          setActiveProvider: (id: string) => Promise<void>;
          setHistory: (h: unknown[]) => void;
          generateResponse: (msg: string) => Promise<void>;
        };
        const endpointHits: Array<{ model: string; body: string }> = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              endpointHits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const privacyStore = new LocalChatPrivacyStore();
        const chatMsgs: Array<{ id: string; body: string; sender: { bot: boolean } }> = [
          { id: "m-rem", body: "PUBLIC_REMOTE_MSG", sender: { bot: false } },
          { id: "m-loc", body: "PRIVATE_LOCAL_MSG", sender: { bot: false } },
        ];
        privacyStore.markRemoteMessages(["m-rem"]);
        privacyStore.markLocalChat("r57a-chat", ["m-loc"]);

        const remoteRebuildPaused = createDeferred();
        const remoteRebuildRelease = createDeferred();
        let pauseRemoteOnce = true;
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r57a-chat", messages: chatMsgs },
          async _rebuildHistory(msgs?: readonly { id?: string; body?: string; sender?: { bot?: boolean } }[]) {
            const list = msgs ?? chatMsgs;
            if (pauseRemoteOnce && !list.some((x) => x.id === "m-loc")) {
              pauseRemoteOnce = false;
              remoteRebuildPaused.resolve();
              await remoteRebuildRelease.promise;
            }
            this._agent.setHistory(
              list.map((x) => ({ role: x.sender?.bot ? "assistant" : "user", content: x.body ?? "" })),
            );
          },
          async _respond(_msgId: string, body: string, _att?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          privacyStore,
        );

        // Start async Remote rebuild (pauses before calling this._agent.setHistory)
        await mgr.setActiveProvider("R");
        const pRemRebuild = persona._rebuildHistory(chatMsgs);
        await remoteRebuildPaused.promise;

        // While Remote rebuild is paused, switch to Local and run a Local rebuild!
        await mgr.setActiveProvider("L");
        await persona._rebuildHistory(chatMsgs);

        // First: dispatch to Remote S WHILE the stale Remote rebuild is STILL PAUSED (Codex R57 P2 #6):
        // On a555806, trustedRemoteHistoryDepth > 0 tagged PRIVATE_LOCAL_MSG as Remote and leaked it here!
        await mgr.setActiveProvider("S");
        await persona._respond("m-s-during-pause", "QUERY_WHILE_PAUSED", [], "S");
        assert.ok(
          endpointHits.some((h) => h.model === "model-s" && h.body.includes("QUERY_WHILE_PAUSED")),
          "R57-A (part 1): intended S prompt actually dispatched to model-s",
        );
        assert.equal(
          endpointHits.some((h) => h.body.includes("PRIVATE_LOCAL_MSG")),
          false,
          "R57-A (part 1): Remote dispatch while stale Remote rebuild is still paused NEVER leaks PRIVATE_LOCAL_MSG",
        );

        // Second: switch back to Local, rebuild Local history, release superseded Remote rebuild,
        // and verify Local history survives intact (superseded Remote rebuild was rejected)!
        await mgr.setActiveProvider("L");
        await persona._rebuildHistory(chatMsgs);
        remoteRebuildRelease.resolve();
        await pRemRebuild;
        const localHistStr = JSON.stringify((mgr as unknown as { _history?: unknown[] })._history ?? []);
        assert.ok(
          localHistStr.includes("PRIVATE_LOCAL_MSG"),
          "R57-A (part 2): Local history survives after superseded Remote rebuild resolves",
        );
        fx.dispose();
      }

      // R57-C (Codex R56 P1 #2): When `_agent === null` on `"R"`, an `"R"` prompt passing entry check
      // and pausing in `initializeAgent()` while switching to `"S"` MUST abort before streaming to `model-s`!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const endpointHits: Array<{ model: string; body: string }> = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              endpointHits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r57c-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _att?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        mgr._agent = null;
        const initEntered = createDeferred();
        const initRelease = createDeferred();
        const origInit = mgr.initializeAgent.bind(mgr);
        let pauseOnce = true;
        mgr.initializeAgent = async () => {
          if (pauseOnce) {
            pauseOnce = false;
            initEntered.resolve();
            await initRelease.promise;
          }
          return await origInit();
        };

        const pR = persona._respond("r57c-1", "FOR_R_ONLY_NULL_INIT", [], "R");
        await initEntered.promise;
        const pSwitchS = mgr.setActiveProvider("S");
        initRelease.resolve();
        await Promise.all([pR, pSwitchS]);

        assert.equal(
          endpointHits.some((h) => h.model === "model-s" && h.body.includes("FOR_R_ONLY_NULL_INIT")),
          false,
          "R57-C: R prompt paused in initializeAgent() NEVER streams to model-s after switch to S",
        );
        fx.dispose();
      }

      // R57-D (Codex R56 P1 #3): Initialize `"R"` (`model-r`), fail `"S"` init once, run `refreshSkills()`
      // -> MUST drop stale `"R"` agent (`_agent === null`) so explicit `"S"` prompt hits `model-s` (0 hits on `model-r`)!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          _initQueue?: Promise<unknown>;
          initializeAgent: () => Promise<void>;
          refreshSkills?: () => void;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const modelHits = { "model-r": 0, "model-s": 0 };
        let failSOnce = true;
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (modelName === "model-s" && failSOnce) {
            failSOnce = false;
            throw new Error("Transient S init failure");
          }
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              if (modelName === "model-r") modelHits["model-r"] += 1;
              if (modelName === "model-s") modelHits["model-s"] += 1;
              return await origStream(opts);
            };
          }
          return mdl;
        };

        await mgr.initializeAgent();
        await mgr.generateResponse("r57d-warmup-r");
        assert.equal(modelHits["model-r"], 1, "R57-D: model-r warmup succeeded");

        await mgr.setActiveProvider("S");
        mgr.refreshSkills?.();
        await mgr._initQueue;
        assert.equal(mgr._agent, null, "R57-D: guardedRebuildAgent dropped stale model-r agent after refreshSkills");

        await mgr.generateResponse("r57d-prompt-s");
        assert.equal(modelHits["model-r"], 1, "R57-D: 0 extra calls to stale model-r");
        assert.equal(modelHits["model-s"], 1, "R57-D: S prompt dispatched to model-s cleanly");
        fx.dispose();
      }

      // R58-A (Codex R57 P1 #1): Overlapping R (with attachment modifying `message`) + S turns on real
      // `_initQueue` MUST validate exact per-generation message identity and NEVER dispatch R's attachment to S!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const endpointHits: Array<{ model: string; body: string }> = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              endpointHits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r58a-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            const content = attachments && attachments.length > 0 ? `${body}\n[FILE:R58A_SECRET_ATTACH]` : body;
            await this._agent.generateResponse(content);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        mgr._agent = null;
        const initEntered = createDeferred();
        const initRelease = createDeferred();
        const origInit = mgr.initializeAgent.bind(mgr);
        let pauseOnce = true;
        mgr.initializeAgent = async () => {
          if (pauseOnce) {
            pauseOnce = false;
            initEntered.resolve();
            await initRelease.promise;
          }
          return await origInit();
        };

        const pR = persona._respond("r58a-1", "R_ATTACH_BODY", [{ type: "file", value: "a.txt" }], "R");
        await initEntered.promise;
        const pS = persona._respond("r58a-2", "S_CONCURRENT_BODY", [], "S");
        initRelease.resolve();
        await Promise.all([pR, pS]);

        assert.ok(
          endpointHits.some((h) => h.model === "model-s" && h.body.includes("S_CONCURRENT_BODY")),
          "R58-A: intended S prompt actually dispatched to model-s",
        );
        assert.equal(
          endpointHits.some((h) => h.model === "model-s" && (h.body.includes("R_ATTACH_BODY") || h.body.includes("R58A_SECRET_ATTACH"))),
          false,
          "R58-A: S NEVER receives R's prompt or attachment during overlapping generation",
        );
        fx.dispose();
      }

      // R58-B (Codex R57 P1 #2): Switching to S after R's recovery model creation starts (causing stale-agent
      // guard to clear `_agent = null` and Jupyternaut to push R + init error into `_history`) MUST mark R
      // blocked, strip unsent R prompt from `_history`, and NEVER grant R Remote provenance!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          _history: unknown[];
          _createModel: () => Promise<unknown>;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const endpointHits: Array<{ model: string; body: string }> = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              endpointHits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const store = new LocalChatPrivacyStore();
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r58b-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _att?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          store,
        );

        mgr._agent = null;
        const createEntered = createDeferred();
        const createRelease = createDeferred();
        const origCM = mgr._createModel.bind(mgr);
        let pauseOnce = true;
        mgr._createModel = async () => {
          const mRes = await origCM();
          if (pauseOnce) {
            pauseOnce = false;
            createEntered.resolve();
            await createRelease.promise;
          }
          return mRes;
        };

        const pR = persona._respond("r58b-1", "R58B_UNSENT_R_ATTACH", [], "R");
        await createEntered.promise;
        // Switch activeProvider to S right after R's model was created so stale-agent guard clears _agent = null!
        const pSwitchS = mgr.setActiveProvider("S");
        createRelease.resolve();
        await pR;
        await pSwitchS;

        assert.equal(
          store.isMessageLocalOnly("r58b-chat", { id: "r58b-1" }, () => false),
          true,
          "R58-B: superseded failed R recovery is NOT granted Remote provenance",
        );
        assert.equal(
          JSON.stringify(mgr._history).includes("R58B_UNSENT_R_ATTACH"),
          false,
          "R58-B: unsent R prompt stripped from manager _history",
        );

        await persona._respond("r58b-2", "NEXT_S_PROMPT", [], "S");
        assert.equal(
          endpointHits.some((h) => h.model === "model-s" && h.body.includes("R58B_UNSENT_R_ATTACH")),
          false,
          "R58-B: subsequent S prompt NEVER transmits unsent R attachment",
        );
        fx.dispose();
      }

      // R58-C (Codex R57 P1 #3 + Opus R57 P2-1): Endpoint identity MUST bind strictly to the committed
      // `_agentConfig` (immune to `textResponse()` AND immune to throws after `_createModel()` before `_agentConfig = ...`)!
      for (const failKind of ["textResponse", "postCreateModelThrow"] as const) {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          _initQueue?: Promise<unknown>;
          readonly activeProvider: string;
          initializeAgent: () => Promise<void>;
          refreshSkills?: () => void;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
          textResponse: (msgs: Array<{ role: string; content: unknown }>) => Promise<string>;
        };
        const modelHits = { "model-r": 0, "model-s": 0 };
        let failSCreateOnce = failKind === "textResponse";
        let sModelCreated = false;
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (modelName === "model-s") {
            if (failSCreateOnce) {
              failSCreateOnce = false;
              throw new Error("Transient S createChatModel failure");
            }
            sModelCreated = true;
          }
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              if (modelName === "model-r") modelHits["model-r"] += 1;
              if (modelName === "model-s") modelHits["model-s"] += 1;
              return await origStream(opts);
            };
          }
          return mdl;
        };

        await mgr.initializeAgent();
        await mgr.generateResponse("r58c-warmup-r");
        assert.equal(modelHits["model-r"], 1, `R58-C (${failKind}): model-r warmup succeeded`);

        if (failKind === "postCreateModelThrow") {
          const provRegWithInfo = fx.provReg as unknown as { getProviderInfo?: (id: string) => unknown };
          const origGetInfo = provRegWithInfo.getProviderInfo?.bind(fx.provReg);
          let throwOnce = true;
          provRegWithInfo.getProviderInfo = (id: string) => {
            // Throw ONLY after `_createModel()` for S succeeded, right before `this._agentConfig = {...}`.
            if (throwOnce && sModelCreated && mgr.activeProvider === "S") {
              throwOnce = false;
              throw new Error("Simulated post-_createModel getProviderInfo failure");
            }
            return origGetInfo?.(id);
          };
        }

        await mgr.setActiveProvider("S");
        if (failKind === "textResponse") {
          await mgr.textResponse([{ role: "user", content: "topic" }]).catch(() => "");
        }
        mgr.refreshSkills?.();
        await mgr._initQueue;
        assert.equal(mgr._agent, null, `R58-C (${failKind}): stale model-r agent dropped after refreshSkills`);

        await mgr.generateResponse("r58c-prompt-s");
        assert.equal(modelHits["model-r"], 1, `R58-C (${failKind}): 0 extra calls to stale model-r`);
        assert.equal(modelHits["model-s"], 1, `R58-C (${failKind}): S prompt dispatched to model-s`);
        fx.dispose();
      }

      // R58-D (Codex R57 P1 #4): In-place `baseURL` edit on provider `"R"` during attachment processing
      // MUST block the outstanding prompt from being dispatched to the replacement endpoint!
      {
        const baseUrlRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r", baseURL: "https://endpoint-a.example/v1" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: baseUrlRaw });
        const mgr = fx.mgr as unknown as {
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const baseUrlHits: Array<{ baseURL: string; body: string }> = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const baseURL = String((cfg as { baseURL?: string } | undefined)?.baseURL ?? "");
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              baseUrlHits.push({ baseURL, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };
        await mgr.initializeAgent();
        const attachEntered = createDeferred();
        const attachRelease = createDeferred();
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r58d-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            let content = body;
            if (attachments && attachments.length > 0) {
              attachEntered.resolve();
              await attachRelease.promise;
              content = `${body} [BASEURL_ATTACH]`;
            }
            await this._agent.generateResponse(content);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          new LocalChatPrivacyStore(),
        );

        const pOrig = persona._respond("r58d-1", "FOR_ENDPOINT_A_ONLY", [{ type: "file", value: "a.txt" }], "R");
        await attachEntered.promise;
        // Edit only R's baseURL in-place through settingsModel!
        await fx.sm.updateProvider!("R", {
          name: "RemoteR",
          provider: "openai",
          model: "model-r",
          apiKey: "sk-r",
          baseURL: "https://endpoint-b.example/v1",
        } as unknown as LocalModelProviderConfigLike);
        await mgr.initializeAgent();
        attachRelease.resolve();
        await pOrig;

        assert.equal(
          baseUrlHits.some((h) => h.baseURL === "https://endpoint-b.example/v1" && h.body.includes("FOR_ENDPOINT_A_ONLY")),
          false,
          "R58-D: replacement baseURL endpoint NEVER receives pending prompt/attachment",
        );
        fx.dispose();
      }

      // R58-E (Codex R57 P2 #5 + Opus R57 P2-2):
      // (a) Concurrent direct `generateResponse` on R streaming -> `await setActiveProvider("S")` -> direct S
      //     generation succeeds cleanly on `model-s` (no false abort from R's generation);
      // (b) When `guardedStream` aborts a prompt due to a Remote switch during unawaited slow init,
      //     it emits an `error` event so the user is notified rather than silently losing the message!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agentEvent?: { connect?: (fn: (s: unknown, e: { type: string }) => void) => void };
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const streamEnteredR = createDeferred();
        const streamReleaseR = createDeferred();
        let pauseRStream = true;
        const hits: string[] = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              hits.push(`${modelName}:${JSON.stringify(opts?.prompt ?? [])}`);
              if (modelName === "model-r" && pauseRStream) {
                pauseRStream = false;
                streamEnteredR.resolve();
                await streamReleaseR.promise;
              }
              return await origStream(opts);
            };
          }
          return mdl;
        };
        await mgr.initializeAgent();

        // Part (a): concurrent direct R streaming -> switch to S -> direct S succeeds!
        const pDirectR = mgr.generateResponse("DIRECT_R_STREAM");
        await streamEnteredR.promise;
        await mgr.setActiveProvider("S");
        await mgr.generateResponse("DIRECT_S_CONCURRENT");
        streamReleaseR.resolve();
        await pDirectR;

        assert.ok(
          hits.some((h) => h.startsWith("model-s:") && h.includes("DIRECT_S_CONCURRENT")),
          "R58-E (a): concurrent direct S generation succeeds on model-s while direct R is streaming",
        );

        // Part (b): unawaited slow switch to R while live agent is S -> prompt during init emits error event!
        const errors: string[] = [];
        mgr._agentEvent?.connect?.((_s, ev) => {
          if (ev?.type === "error") {
            const errObj = (ev as { data?: { error?: { message?: string } } }).data?.error;
            errors.push(String(errObj?.message ?? errObj ?? ""));
          }
        });
        const slowInit = createDeferred();
        const origInit = mgr.initializeAgent.bind(mgr);
        let pauseInitOnce = true;
        mgr.initializeAgent = async () => {
          if (pauseInitOnce) {
            pauseInitOnce = false;
            await slowInit.promise;
          }
          return await origInit();
        };
        const pSlowR = mgr.setActiveProvider("R");
        await mgr.generateResponse("PROMPT_DURING_SLOW_SWITCH");
        slowInit.resolve();
        await pSlowR;
        assert.ok(
          errors.some((m) => m.includes("Provider switched before response started.")),
          "R58-E (b): aborted prompt emits the specific provider-switch error event",
        );
        assert.equal(
          hits.some((h) => h.includes("PROMPT_DURING_SLOW_SWITCH")),
          false,
          "R58-E (b): zero model calls received PROMPT_DURING_SLOW_SWITCH",
        );
        fx.dispose();
      }

      // R59-A (Codex R58 P1 #1): An in-progress pre-install `_prepareAgentConfig()` paused inside
      // `_createModel()` commits an untracked `_agentConfig`; `guardedRebuildAgent` MUST invalidate
      // `_agent = null` so a subsequent slow switch to S + `S_ONLY` NEVER dispatches to `model-r`!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw, installGuards: false });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          _createModel: () => Promise<unknown>;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const hits: Array<{ model: string; body: string }> = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              hits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };

        // Wait for factory constructor's background `_initQueue` MCP init to finish before starting
        // the isolated pre-install `_prepareAgentConfig()` pause!
        await (fx.factory as unknown as { _initQueue?: Promise<unknown> })._initQueue;
        for (let i = 0; i < 10; i++) await Promise.resolve();
        await mgr.initializeAgent();
        const rInitEntered = createDeferred();
        const rInitRelease = createDeferred();
        const origCM = mgr._createModel.bind(mgr);
        let pauseOnce = true;
        mgr._createModel = async () => {
          if (pauseOnce) {
            pauseOnce = false;
            rInitEntered.resolve();
            await rInitRelease.promise;
          }
          return await origCM();
        };

        const pPreInstallInit = mgr.initializeAgent();
        await rInitEntered.promise;
        // Install factory/manager guard WHILE the pre-install R `_prepareAgentConfig()` is paused
        // inside `_createModel()` (without triggering an extra settings-reload init that would mask it)!
        installZeroEgressFactoryGuard(fx.factory as never, { getLocalTool: () => undefined });
        rInitRelease.resolve();
        await pPreInstallInit;
        assert.equal(
          mgr._agent,
          null,
          "R59-A: untracked pre-install Remote _agentConfig is invalidated immediately by guardedRebuildAgent",
        );

        const slowS = createDeferred();
        const origInit = mgr.initializeAgent.bind(mgr);
        let pauseSOnce = true;
        mgr.initializeAgent = async () => {
          if (pauseSOnce) {
            pauseSOnce = false;
            await slowS.promise;
          }
          return await origInit();
        };
        const pSwitchS = mgr.setActiveProvider("S");
        const pSOnly = mgr.generateResponse("R59A_S_ONLY");
        slowS.resolve();
        await Promise.all([pSwitchS, pSOnly]);

        assert.equal(
          hits.some((h) => h.model === "model-r" && h.body.includes("R59A_S_ONLY")),
          false,
          "R59-A: model-r NEVER receives R59A_S_ONLY after pre-install untracked init",
        );
        assert.ok(
          hits.some((h) => h.model === "model-s" && h.body.includes("R59A_S_ONLY")),
          "R59-A: model-s receives R59A_S_ONLY cleanly",
        );
        fx.dispose();
      }

      // R59-B (Codex R58 P1 #2 + Opus R58 P3):
      // (a) Concurrent `describe` + `r.png` (paused on R) and `describe` + `s.png` (on S) MUST match
      //     by exact processed payload identity, succeed on their own models, and preserve provenance;
      // (b) Concurrent identical-text `"yes"` (direct R streaming + Persona S `"yes"`) MUST stream S
      //     without false abort!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const hits: Array<{ model: string; body: string }> = [];
        let pauseRStream = true;
        const rStreamEntered = createDeferred();
        const rStreamRelease = createDeferred();
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              hits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              if (modelName === "model-r" && pauseRStream) {
                pauseRStream = false;
                rStreamEntered.resolve();
                await rStreamRelease.promise;
              }
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const store = new LocalChatPrivacyStore();
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r59b-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, attachments?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            const payload =
              attachments && attachments.length > 0
                ? [
                    { type: "text", text: body },
                    { type: "text", text: `ATTACHMENT:${String(attachments[0])}` },
                  ]
                : body;
            await (this._agent as unknown as { generateResponse: (m: unknown) => Promise<void> }).generateResponse(
              payload,
            );
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          store,
        );

        const r59bErrors: string[] = [];
        (mgr as unknown as { _agentEvent?: { connect?: (fn: (s: unknown, e: { type: string; data?: { error?: { message?: string } } }) => void) => void } })._agentEvent?.connect?.(
          (_s, ev) => {
            if (ev?.type === "error") r59bErrors.push(String(ev.data?.error?.message ?? ""));
          },
        );

        await mgr.initializeAgent();
        const pR = persona._respond("r59b-r", "describe", ["R_IMG_PNG"], "R");
        await rStreamEntered.promise;
        await persona._respond("r59b-s", "describe", ["S_IMG_PNG"], "S");
        rStreamRelease.resolve();
        await pR;

        assert.equal(r59bErrors.length, 0, "R59-B (a): zero errors emitted during concurrent multimodal attachment turns");
        assert.ok(
          hits.some((h) => h.model === "model-r" && h.body.includes("R_IMG_PNG")),
          "R59-B (a): R streamed its own describe + R_IMG_PNG prompt",
        );
        assert.ok(
          hits.some((h) => h.model === "model-s" && h.body.includes("S_IMG_PNG")),
          "R59-B (a): S streamed its own describe + S_IMG_PNG prompt without colliding on caption",
        );
        assert.equal(
          store.isMessageLocalOnly("r59b-chat", { id: "r59b-r" }, () => false),
          false,
          "R59-B (a): completed R turn retained its Remote provenance",
        );
        assert.equal(
          store.isMessageLocalOnly("r59b-chat", { id: "r59b-s" }, () => false),
          false,
          "R59-B (a): completed S turn retained its Remote provenance",
        );

        // Part (b): direct R streaming `"yes"` -> switch to S -> Persona S `"yes"` succeeds on model-s!
        await mgr.setActiveProvider("R");
        const rYesEntered = createDeferred();
        const rYesRelease = createDeferred();
        const prevCreate = fx.provReg.createChatModel;
        let pauseYes = true;
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = prevCreate(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (modelName === "model-r" && typeof mdl?.doStream === "function") {
            const origS = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              if (pauseYes && JSON.stringify(opts?.prompt ?? []).includes("R59B_YES")) {
                pauseYes = false;
                rYesEntered.resolve();
                await rYesRelease.promise;
              }
              return await origS(opts);
            };
          }
          return mdl;
        };
        await mgr.initializeAgent();
        const pYesR = mgr.generateResponse("R59B_YES");
        await rYesEntered.promise;
        await persona._respond("r59b-s-yes", "R59B_YES", [], "S");
        rYesRelease.resolve();
        await pYesR;

        assert.ok(
          hits.some((h) => h.model === "model-s" && h.body.includes("R59B_YES")),
          "R59-B (b): identical-text S prompt streams cleanly while direct R is still streaming",
        );
        fx.dispose();
      }

      // R59-C (Opus R58 P1 + Codex R58 P1 #3): Unsent R prompt cleanup MUST work even when `_history`
      // shrinks via `stripLocalHistoryInPlace()` (prior Local history) OR is replaced via `_rebuildHistory([])`!
      for (const variant of ["priorLocalStrip", "midFlightRebuildHistory"] as const) {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: variant === "priorLocalStrip" ? "L" : "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          _history: unknown[];
          _createModel: () => Promise<unknown>;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          setHistory: (msgs: unknown[]) => void;
          generateResponse: (msg: string) => Promise<void>;
        };
        const hits: Array<{ model: string; body: string }> = [];
        let failROnce = variant === "priorLocalStrip";
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (modelName === "model-r" && failROnce) {
            failROnce = false;
            throw new Error("Transient R init failure");
          }
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              hits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };
        const store = new LocalChatPrivacyStore();
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: `r59c-${variant}`, messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _rebuildHistory(msgs: unknown[]) {
            this._agent.setHistory(msgs);
          },
          async _respond(_msgId: string, body: string, _att?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          store,
        );

        await mgr.initializeAgent();
        if (variant === "priorLocalStrip") {
          await mgr.generateResponse("R59C_LOCAL_1");
          await mgr.generateResponse("R59C_LOCAL_2");
          await mgr.setActiveProvider("R"); // fails once -> _agent === null with 4 Local entries in _history
        } else {
          await mgr.generateResponse("R59C_PRIOR_R_1");
          mgr._agent = null;
        }

        const createEntered = createDeferred();
        const createRelease = createDeferred();
        const origCM = mgr._createModel.bind(mgr);
        let pauseOnce = true;
        mgr._createModel = async () => {
          const mRes = await origCM();
          if (pauseOnce) {
            pauseOnce = false;
            createEntered.resolve();
            await createRelease.promise;
          }
          return mRes;
        };

        const secretPrompt = `R59C_SECRET_${variant}`;
        const pR = persona._respond(`r59c-r-${variant}`, secretPrompt, [], "R");
        await createEntered.promise;
        const pSwitchS = mgr.setActiveProvider("S");
        if (variant === "midFlightRebuildHistory") {
          await persona._rebuildHistory([]);
        }
        createRelease.resolve();
        await pR;
        await pSwitchS;

        assert.equal(
          JSON.stringify(mgr._history).includes(secretPrompt),
          false,
          `R59-C (${variant}): unsent R prompt stripped from _history`,
        );
        await mgr.generateResponse(`R59C_NEXT_S_${variant}`);
        assert.ok(
          hits.some((h) => h.model === "model-s" && h.body.includes(`R59C_NEXT_S_${variant}`)),
          `R59-C (${variant}): next S prompt dispatched to model-s`,
        );
        assert.equal(
          hits.some((h) => h.model === "model-s" && h.body.includes(secretPrompt)),
          false,
          `R59-C (${variant}): model-s NEVER receives unsent R prompt`,
        );
        fx.dispose();
      }

      // R59-D (Codex R58 P2 #4): Unresolved / deleted live provider (`setActiveProvider("deleted")`
      // AND removing provider `"R"` through settingsModel) MUST block pending R recovery!
      for (const removeKind of ["deletedId", "removeProvider"] as const) {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          _agentEvent?: { connect?: (fn: (s: unknown, e: { type: string; data?: { error?: { message?: string } } }) => void) => void };
          _createModel: () => Promise<unknown>;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const hits: string[] = [];
        const errors: string[] = [];
        mgr._agentEvent?.connect?.((_s, ev) => {
          if (ev?.type === "error") errors.push(String(ev.data?.error?.message ?? ""));
        });
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              hits.push(JSON.stringify(opts?.prompt ?? []));
              return await origStream(opts);
            };
          }
          return mdl;
        };
        await mgr.initializeAgent();
        mgr._agent = null;

        const createEntered = createDeferred();
        const createRelease = createDeferred();
        const origCM = mgr._createModel.bind(mgr);
        let pauseOnce = true;
        mgr._createModel = async () => {
          const mRes = await origCM();
          if (pauseOnce) {
            pauseOnce = false;
            createEntered.resolve();
            await createRelease.promise;
          }
          return mRes;
        };

        const pR = mgr.generateResponse(`R59D_BLOCKED_${removeKind}`);
        await createEntered.promise;
        if (removeKind === "deletedId") {
          void mgr.setActiveProvider("deleted");
        } else {
          await (fx.sm as unknown as { removeProvider: (id: string) => Promise<void> }).removeProvider("R");
        }
        createRelease.resolve();
        await pR;

        assert.equal(
          hits.some((h) => h.includes(`R59D_BLOCKED_${removeKind}`)),
          false,
          `R59-D (${removeKind}): pending R prompt NEVER streams after provider removal/unresolved switch`,
        );
        assert.ok(
          errors.length >= 1,
          `R59-D (${removeKind}): user notified with error event`,
        );
        fx.dispose();
      }

      // R60-A (Codex R59 P1 #1): Concurrent completed generation A finishing right after B appends
      // its unsent initialization-error history MUST NOT mark B's unsent prompt known in B.knownHist!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          _history: unknown[];
          _createModel: () => Promise<unknown>;
          _processStreamResult: (r: unknown) => Promise<unknown>;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const hits: Array<{ model: string; body: string }> = [];
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              hits.push({ model: modelName, body: JSON.stringify(opts?.prompt ?? []) });
              return await origStream(opts);
            };
          }
          return mdl;
        };
        await mgr.initializeAgent();

        // Pause R generation A right after `_processStreamResult`
        const aPaused = createDeferred();
        const aRelease = createDeferred();
        const origProc = mgr._processStreamResult.bind(mgr);
        let pauseAOnce = true;
        mgr._processStreamResult = async (res: unknown) => {
          const out = await origProc(res);
          if (pauseAOnce) {
            pauseAOnce = false;
            aPaused.resolve();
            await aRelease.promise;
          }
          return out;
        };
        const pA = mgr.generateResponse("R60A_GEN_A");
        await aPaused.promise;

        // Simulate transient init failure leaving `_agent = null`, then start R generation B (`UNSENT_B`)
        mgr._agent = null;
        const bInitEntered = createDeferred();
        const bInitRelease = createDeferred();
        const origCM = mgr._createModel.bind(mgr);
        let pauseBOnce = true;
        mgr._createModel = async () => {
          const mRes = await origCM();
          if (pauseBOnce) {
            pauseBOnce = false;
            bInitEntered.resolve();
            await bInitRelease.promise;
          }
          return mRes;
        };
        const pB = mgr.generateResponse("R60A_UNSENT_B");
        await bInitEntered.promise;

        // Switch to S, release B's init so B appends its error entry, and release A concurrently!
        const pSwitchS = mgr.setActiveProvider("S");
        bInitRelease.resolve();
        queueMicrotask(() => aRelease.resolve());
        await Promise.all([pA, pB, pSwitchS]);

        assert.equal(
          JSON.stringify(mgr._history).includes("R60A_UNSENT_B"),
          false,
          "R60-A: B's unsent prompt stripped even when concurrent A completed alongside B's error push",
        );
        await mgr.generateResponse("R60A_NEXT_S");
        assert.ok(
          hits.some((h) => h.model === "model-s" && h.body.includes("R60A_NEXT_S")),
          "R60-A: next S prompt dispatched cleanly to model-s",
        );
        assert.equal(
          hits.some((h) => h.model === "model-s" && h.body.includes("R60A_UNSENT_B")),
          false,
          "R60-A: model-s NEVER receives R60A_UNSENT_B",
        );
        fx.dispose();
      }

      // R60-B (Codex R59 P1 #2): Newly submitted prompts when the live provider is ALREADY deleted
      // or unresolved (cached R agent still live) MUST be blocked with 0 dispatch to `model-r`, and
      // rebuilding the cached agent during removal MUST drop `_agent = null`!
      for (const removeKind of ["deletedId", "removeProvider"] as const) {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        const mgr = fx.mgr as unknown as {
          _agent: unknown;
          _rebuildAgent: () => void;
          _agentEvent?: { connect?: (fn: (s: unknown, e: { type: string; data?: { error?: { message?: string } } }) => void) => void };
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        const hits: string[] = [];
        const errors: string[] = [];
        mgr._agentEvent?.connect?.((_s, ev) => {
          if (ev?.type === "error") errors.push(String(ev.data?.error?.message ?? ""));
        });
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          if (id !== BROWSER_LOCAL_PROVIDER_ID && typeof mdl?.doStream === "function") {
            const origStream = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              hits.push(JSON.stringify(opts?.prompt ?? []));
              return await origStream(opts);
            };
          }
          return mdl;
        };
        await mgr.initializeAgent();
        assert.ok(mgr._agent !== null, `R60-B (${removeKind}): verified R agent is initially live`);

        if (removeKind === "deletedId") {
          void mgr.setActiveProvider("deleted");
        } else {
          await (fx.sm as unknown as { removeProvider: (id: string) => Promise<void> }).removeProvider("R");
        }
        await mgr.generateResponse(`R60B_AFTER_REMOVAL_${removeKind}`);
        assert.equal(
          hits.some((h) => h.includes(`R60B_AFTER_REMOVAL_${removeKind}`)),
          false,
          `R60-B (${removeKind}): cached R agent NEVER dispatches new prompt after provider removal/unresolved switch`,
        );
        assert.ok(
          errors.length >= 1,
          `R60-B (${removeKind}): emits error event when live provider is unresolved`,
        );
        mgr._rebuildAgent();
        assert.equal(
          mgr._agent,
          null,
          `R60-B (${removeKind}): rebuilding cached Remote agent while live provider is unresolved drops _agent`,
        );
        fx.dispose();
      }

      // R60-C (Codex R59 P2 #3): Concurrent identical-text `"yes"` turns on R (paused mid-stream)
      // and S (requesting an `execute_command` approval and continuing Step 2 after approval) MUST NOT
      // collide on Step 2; tool executes cleanly and BOTH R and S retain Remote provenance!
      {
        const twoRemoteRaw = JSON.stringify({
          providers: [
            { id: "L", name: "Local", provider: BROWSER_LOCAL_PROVIDER_ID, model: qwenId },
            { id: "R", name: "RemoteR", provider: "openai", model: "model-r", apiKey: "sk-r" },
            { id: "S", name: "RemoteS", provider: "openai", model: "model-s", apiKey: "sk-s" },
          ],
          defaultProvider: "R",
          useSameProviderForChatAndCompleter: true,
          toolsEnabled: true,
        });
        const fx = await createRealFixture({ initialRaw: twoRemoteRaw });
        let toolExecCount = 0;
        const execCmdTool = {
          description: "Execute command",
          needsApproval: true,
          inputSchema: {
            [Symbol.for("vercel.ai.schema")]: true,
            jsonSchema: { type: "object", properties: { commandId: { type: "string" } } },
            validate: undefined,
          },
          execute: async () => {
            toolExecCount += 1;
            return { ok: true };
          },
        };
        const tr = fx.toolReg as unknown as {
          tools: Record<string, unknown>;
          namedTools: Record<string, unknown>;
          get: (n: string) => unknown;
        };
        tr.tools = { execute_command: execCmdTool };
        tr.namedTools = { execute_command: execCmdTool };
        tr.get = (n: string) => tr.tools[n];
        const mgr = fx.mgr as unknown as {
          _agentEvent?: { connect?: (fn: (s: unknown, e: { type: string; data?: { approvalId?: string; toolCallId?: string; error?: { message?: string } } }) => void) => void };
          approveToolCall: (toolCallId: string) => void;
          setSelectedTools: (names: string[]) => void;
          initializeAgent: () => Promise<void>;
          setActiveProvider: (id: string) => Promise<void>;
          generateResponse: (msg: string) => Promise<void>;
        };
        mgr.setSelectedTools(["execute_command"]);

        const rStreamEntered = createDeferred();
        const rStreamRelease = createDeferred();
        let pauseROnce = true;
        let sCalls = 0;
        const sErrors: string[] = [];
        mgr._agentEvent?.connect?.((_s, ev) => {
          if (ev?.type === "tool_approval_request" && ev.data?.toolCallId) {
            queueMicrotask(() => mgr.approveToolCall(ev.data!.toolCallId!));
          } else if (ev?.type === "error") {
            sErrors.push(String(ev.data?.error?.message ?? ""));
          }
        });
        const origCreateChat = fx.provReg.createChatModel!.bind(fx.provReg);
        fx.provReg.createChatModel = (id: string, cfg?: unknown) => {
          const modelName = String((cfg as { model?: string } | undefined)?.model ?? id);
          const mdl = origCreateChat(id, cfg as never) as {
            doStream?: (opts: { prompt?: unknown }) => Promise<unknown>;
          };
          if (modelName === "model-r" && typeof mdl?.doStream === "function") {
            const origS = mdl.doStream.bind(mdl);
            mdl.doStream = async (opts) => {
              if (pauseROnce) {
                pauseROnce = false;
                rStreamEntered.resolve();
                await rStreamRelease.promise;
              }
              return await origS(opts);
            };
          } else if (modelName === "model-s") {
            mdl.doStream = async () => {
              sCalls += 1;
              if (sCalls === 1) {
                return {
                  stream: new ReadableStream({
                    start(c) {
                      c.enqueue({
                        type: "tool-call",
                        toolCallId: "tc-r60c-1",
                        toolName: "execute_command",
                        input: JSON.stringify({ commandId: "demo:cmd" }),
                      });
                      c.enqueue({
                        type: "finish",
                        finishReason: { unified: "tool-calls", raw: "tool_calls" },
                        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
                      });
                      c.close();
                    },
                  }),
                };
              }
              return {
                stream: new ReadableStream({
                  start(c) {
                    c.enqueue({ type: "text-start", id: "s2" });
                    c.enqueue({ type: "text-delta", id: "s2", delta: "done" });
                    c.enqueue({ type: "text-end", id: "s2" });
                    c.enqueue({
                      type: "finish",
                      finishReason: { unified: "stop", raw: "stop" },
                      usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
                    });
                    c.close();
                  },
                }),
              };
            };
          }
          return mdl;
        };

        const store = new LocalChatPrivacyStore();
        const persona = {
          _agent: mgr,
          _settingsModel: fx.sm,
          model: { id: "r60c-chat", messages: [] as Array<{ id: string; body?: string; sender?: { bot?: boolean } }> },
          async _respond(_msgId: string, body: string, _att?: unknown[], provider?: string) {
            if (provider && fx.sm.getProvider?.(provider) && (this._agent as { activeProvider?: string }).activeProvider !== provider) {
              await this._agent.setActiveProvider(provider);
            }
            await this._agent.generateResponse(body);
          },
        };
        installZeroEgressPersonaGuard(
          persona as unknown as Parameters<typeof installZeroEgressPersonaGuard>[0],
          store,
        );

        await mgr.initializeAgent();
        const pR = persona._respond("r60c-r", "yes", [], "R");
        await rStreamEntered.promise;
        await persona._respond("r60c-s", "yes", [], "S");
        rStreamRelease.resolve();
        await pR;

        assert.equal(sCalls, 2, "R60-C: S completed both Step 1 and post-approval Step 2 on model-s");
        assert.equal(toolExecCount, 1, "R60-C: approved execute_command executed once without colliding with R");
        assert.equal(
          sErrors.some((m) => m.includes("Provider switched")),
          false,
          "R60-C: zero provider-switch errors during concurrent identical-text approval follow-up",
        );
        assert.equal(
          store.isMessageLocalOnly("r60c-chat", { id: "r60c-r" }, () => false),
          false,
          "R60-C: completed R prompt retained Remote provenance",
        );
        assert.equal(
          store.isMessageLocalOnly("r60c-chat", { id: "r60c-s" }, () => false),
          false,
          "R60-C: completed S prompt retained Remote provenance",
        );
        fx.dispose();
      }
    },
  );
});
