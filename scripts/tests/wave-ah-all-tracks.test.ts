import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  activateBrowserLocalChatModel,
  activateBrowserLocalInSettings,
  BROWSER_LOCAL_MODELS,
  BROWSER_LOCAL_PROVIDER_ID,
  BROWSER_LOCAL_PROVIDER_NAME,
  hasLocalAiSettingsActivator,
  isBrowserLocalActiveInSettings,
  isLocalAiChatActive,
  registerLocalAiSettingsActivator,
  type LocalModelProviderConfigLike,
  type LocalModelSettingsModelLike,
  ZERO_EGRESS_LOCAL_TOOL_NAMES,
} from "../../jupyter/src/ai-local-constants.ts";
import { NEURODESK_AI_TOOL_SPECS } from "../../jupyter/src/ai-tool-specs.ts";
import { createNeurodeskAiTools } from "../../jupyter/src/ai-tools-core.ts";
import type { NeurodeskBridge } from "../../jupyter/src/bridge.ts";
import {
  buildCohortEegNotebook,
  formatCohortEegLongTsv,
  formatCohortEegWideTsv,
  resolveVoltageScaleToUv,
  runBatchEegBandpower,
} from "../../jupyter/src/cohort-eeg-spectral.ts";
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
  trickyRes.rows[0].subject = '=SUM("A1")+sub-01\\tab';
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
    assert.match(pyOut, /Alpha rel%: n_subjects=5|Alpha rel%: n_subjects=4/);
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

test("Wave AH Track 2: Desktop index.html and desktop-data-panel.ts expose full air-gapped offline & workshop share parity with cancellation", () => {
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
});

test("Wave AH Track 3: activateBrowserLocalInSettings handles Jupyternaut 0.22.0 destructive updateProvider, creates/activates local provider, and preserves remote providers", async () => {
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
  const config = {
    providers,
    defaultProvider: "openai-1",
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
  };

  assert.equal(isBrowserLocalActiveInSettings(settingsModel), false);

  // 1) First click creates & activates local provider without touching OpenAI
  const res1 = await activateBrowserLocalInSettings(settingsModel, BROWSER_LOCAL_MODELS[0]);
  assert.equal(res1.action, "created-and-activated");
  assert.equal(res1.providerId, "local-1");
  assert.equal(res1.modelId, BROWSER_LOCAL_MODELS[0]);
  assert.equal(config.defaultProvider, "local-1");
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

test("Wave AH Track 4: modularized monoliths stay below 950 lines and eeg-viewer-notebook lazy-loads eeg-notebook into nd-eeg-nb", () => {
  const storagePanelLines = fs.readFileSync(path.join(REPO_ROOT, "src/app/storage-panel.ts"), "utf8").split("\n").length;
  const cohortLines = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/cohort.ts"), "utf8").split("\n").length;
  const vscodeCmdLines = fs
    .readFileSync(path.join(REPO_ROOT, "src/vscode/storage-commands.ts"), "utf8")
    .split("\n").length;

  assert.ok(storagePanelLines < 950, `storage-panel.ts too large: ${storagePanelLines}`);
  assert.ok(cohortLines < 950, `cohort.ts too large: ${cohortLines}`);
  assert.ok(vscodeCmdLines < 800, `storage-commands.ts too large: ${vscodeCmdLines}`);

  const vscodeCmdSrc = fs.readFileSync(path.join(REPO_ROOT, "src/vscode/storage-commands.ts"), "utf8");
  assert.ok(vscodeCmdSrc.includes('from "./imaging-commands.ts"'), "storage-commands.ts should re-export imaging-commands.ts");

  const eegNbCaller = fs.readFileSync(path.join(REPO_ROOT, "jupyter/src/eeg-viewer-notebook.ts"), "utf8");
  assert.ok(!eegNbCaller.includes('from "./eeg-notebook.ts"'), "eeg-viewer-notebook.ts must not statically import eeg-notebook.ts");
  assert.ok(eegNbCaller.includes('webpackChunkName: "nd-eeg-nb"'), "eeg-viewer-notebook.ts must lazy-load nd-eeg-nb chunk");
});

test("Wave AH Track 5: scripts/check-python-scripts.py passes repo scripts and catches F821 undefined names & syntax errors", () => {
  const checker = path.join(REPO_ROOT, "scripts/check-python-scripts.py");
  const okOut = execFileSync("python3", [checker], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.match(okOut, /0 syntax errors, 0 undefined names \(F821\) \[OK\]/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave-ah-pycheck-"));
  try {
    // 1. Synthetic undefined name (like Wave AG's missing _HTTP_5XX_RE)
    const badF821 = path.join(tmpDir, "bad_f821.py");
    fs.writeFileSync(
      badF821,
      "def handler(msg: str) -> bool:\n    return bool(_MISSING_REGEX.search(msg))\n",
      "utf8",
    );
    let failed = false;
    try {
      execFileSync("python3", [checker, badF821], { cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      failed = true;
      const e = err as { stderr?: string; stdout?: string; status?: number };
      assert.notEqual(e.status, 0);
      assert.match(`${e.stdout ?? ""}${e.stderr ?? ""}`, /undefined name '_MISSING_REGEX' \(F821\)/);
    }
    assert.equal(failed, true, "Expected check-python-scripts.py to fail on undefined name");

    // 2. Valid modern Python constructs produce zero false positives
    const validPy = path.join(tmpDir, "valid_modern.py");
    fs.writeFileSync(
      validPy,
      [
        "from __future__ import annotations",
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
