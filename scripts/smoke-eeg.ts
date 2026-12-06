import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildChannelDerivations,
  buildFilterChain,
  computeStftSpectrogram,
  computeTopomapGrid,
  computeWelchPsd,
  deriveBidsEventsPath,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  integrateBandPowerLinear,
  LosslessBidsEventsModel,
  parseBidsEventsTsv,
  TOPOMAP_BANDS,
} from "../jupyter/src/eeg-dsp.ts";
import { checkOverlayGeometry, parseNiftiHeader } from "../jupyter/src/nifti-slices.ts";
import {
  compileBidsBatchPlan,
  discoverBidsBatchItems,
  matchRelativeGlob,
} from "../jupyter/src/pipeline-batch.ts";
import {
  decodePipelineFragment,
  encodePipelineFragment,
  parseAndValidatePipelineDraft,
  serializePipelineDraft,
} from "../jupyter/src/pipeline-schema.ts";
import { BUNDLED_WEBAPPS } from "../jupyter/src/webapps-data.ts";
import {
  compatibleWebappsForPath,
  filterWebapps,
  loadInitialWebappsCatalog,
  MAX_CATALOG_HTML_BYTES,
  normalizeParsedWebappCards,
  refreshLiveWebappsCatalog,
  validateWebappUrl,
  WEBAPPS_CACHE_KEY,
} from "../jupyter/src/webapps-catalog.ts";
import type { BridgeToolDescriptor } from "../jupyter/src/bridge.ts";
import { Workspace } from "../src/app/files.ts";
import { buildArgv, resolveOutputs } from "../src/container/descriptor.ts";
import {
  listPublicS3Bucket,
  listZenodoRecordFiles,
  normalizePublicS3Target,
  searchZenodoRecords,
  streamDownloadToWorkspace,
} from "../src/jupyter/connectors.ts";
import {
  checkAtlasSpaceCompatibility,
  coordinateSpaceLabel,
  lookupAtlasLabelAtWorldMm,
  parseAndValidateSceneBookmark,
  parseLabelAtlasNifti,
  parseRawNiftiEffectiveXformCode,
  parseLabelLutText,
  serializeSceneBookmark,
} from "../src/niivue/atlas.ts";
import { LocalMemoryFs } from "../src/storage/memory-fs.ts";

// ---------------------------------------------------------------------------
// 1. Zero-phase Butterworth filtfilt + Notch + DC offset + overlapping windows + NaN split
// ---------------------------------------------------------------------------
{
  const fs = 256;
  const dur = 20;
  const n = fs * dur;
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / fs;
    // Large BDF-like DC offset (50,000 uV) + 10 Hz alpha (40 uV) + 60 Hz line noise (30 uV)
    x[i] = 50_000 + 40 * Math.sin(2 * Math.PI * 10 * t) + 30 * Math.sin(2 * Math.PI * 60 * t);
  }

  const cfg = { highPassHz: 0.5, lowPassHz: 45, notchHz: 60, notchQ: 30 };
  const chain = buildFilterChain(cfg, fs);
  assert.equal(chain.length, 3, "HP + LP + Notch chain should have 3 biquads at 256 Hz");

  // Filter full trace and verify DC offset removed & 60 Hz suppressed while 10 Hz preserved.
  const fullFiltered = filterContiguousFiniteRuns(x, chain);
  // Check interior [4s..16s]
  let mean = 0;
  let count = 0;
  for (let i = 4 * fs; i < 16 * fs; i++) {
    mean += fullFiltered[i];
    count++;
  }
  mean /= count;
  assert.ok(Math.abs(mean) < 0.05, `DC offset should be removed (<0.05 uV), got ${mean}`);

  // Overlapping viewport invariance: [4s..10s] vs [6s..12s] with margin should match over [6s..10s]!
  const margin = filterContextMarginSec(cfg);
  assert.ok(margin >= 6, `Expected >=6s margin for 0.5 Hz HP, got ${margin}`);
  const mSamp = Math.round(margin * fs);

  const sliceA = filterContiguousFiniteRuns(x.subarray(Math.max(0, 4 * fs - mSamp), Math.min(n, 10 * fs + mSamp)), chain);
  const offsetA = 4 * fs - Math.max(0, 4 * fs - mSamp);
  const cropA = sliceA.subarray(offsetA + 2 * fs, offsetA + 6 * fs); // [6s..10s]

  const sliceB = filterContiguousFiniteRuns(x.subarray(Math.max(0, 6 * fs - mSamp), Math.min(n, 12 * fs + mSamp)), chain);
  const offsetB = 6 * fs - Math.max(0, 6 * fs - mSamp);
  const cropB = sliceB.subarray(offsetB, offsetB + 4 * fs); // [6s..10s]

  let maxPanDiff = 0;
  for (let i = 0; i < cropA.length; i++) {
    const d = Math.abs(cropA[i] - cropB[i]);
    if (d > maxPanDiff) maxPanDiff = d;
  }
  assert.ok(maxPanDiff < 0.05, `Overlapping filtered windows diverged by ${maxPanDiff} uV`);

  // Single NaN must not poison neighboring finite runs.
  const withNan = x.slice(0, 4 * fs);
  withNan[2 * fs] = Number.NaN;
  const nanOut = filterContiguousFiniteRuns(withNan, chain);
  assert.ok(Number.isNaN(nanOut[2 * fs]), "NaN sample must remain NaN");
  assert.ok(Number.isFinite(nanOut[fs]) && Number.isFinite(nanOut[3 * fs]), "Finite runs around NaN must stay finite");
}
console.log("Verified Butterworth filtfilt, BDF DC stability, overlapping-window invariance, and NaN isolation.");

// ---------------------------------------------------------------------------
// 2. Welch PSD peak frequency AND exact integrated power (A^2 / 2)
// ---------------------------------------------------------------------------
{
  const fs = 256;
  const amp = 40; // uV -> theoretical total power = A^2 / 2 = 800 uV^2
  const n = fs * 12;
  const sig = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    sig[i] = amp * Math.sin((2 * Math.PI * 10 * i) / fs);
  }
  const psd = computeWelchPsd([sig], fs, 512);
  assert.equal(psd.insufficientData, false);
  assert.equal(psd.nperseg, 512);
  assert.equal(psd.df, 0.5);

  let peakIdx = 0;
  let totalPower = 0;
  for (let i = 0; i < psd.psd.length; i++) {
    if (psd.psd[i] > psd.psd[peakIdx]) peakIdx = i;
    totalPower += psd.psd[i] * psd.df;
  }
  assert.equal(psd.freqs[peakIdx], 10.0, `Expected 10.0 Hz peak, got ${psd.freqs[peakIdx]}`);
  const expectedPower = (amp * amp) / 2;
  const relErr = Math.abs(totalPower - expectedPower) / expectedPower;
  assert.ok(relErr < 0.02, `Welch integrated power ${totalPower.toFixed(2)} vs expected ${expectedPower} (relErr=${relErr})`);

  // Insufficient-data guard
  const tooShort = computeWelchPsd([new Float64Array(16)], fs);
  assert.equal(tooShort.insufficientData, true);
}
console.log("Verified Welch PSD peak frequency, exact integrated power A^2/2, and short-segment guard.");

// ---------------------------------------------------------------------------
// 3. Bipolar 10-20 double-banana & BIDS *_events.tsv
// ---------------------------------------------------------------------------
{
  const channels = [
    { index: 0, label: "EEG Fp1-REF", unit: "uV", sampleRate: 256, isEegEligible: true },
    { index: 1, label: "EEG F7-REF", unit: "uV", sampleRate: 256, isEegEligible: true },
    { index: 2, label: "EEG T3-REF", unit: "uV", sampleRate: 256, isEegEligible: true }, // alias -> T7
    { index: 3, label: "EEG T5-REF", unit: "uV", sampleRate: 256, isEegEligible: true }, // alias -> P7
    { index: 4, label: "EEG O1-A1", unit: "uV", sampleRate: 256, isEegEligible: true },  // incompatible ref!
    { index: 5, label: "Status", unit: "", sampleRate: 256, isEegEligible: false },
  ];
  const bip = buildChannelDerivations(channels, "bipolar");
  assert.deepEqual(
    bip.derivations.map((d) => d.label),
    ["Fp1-F7", "F7-T3", "T3-T5"],
    "Should normalize T3/T5 aliases and reject incompatible O1-A1 reference",
  );

  // Already-bipolar recording must be detected and disabled
  const alreadyBip = buildChannelDerivations(
    [
      { index: 0, label: "Fp1-F7", unit: "uV", sampleRate: 256, isEegEligible: true },
      { index: 1, label: "F7-T7", unit: "uV", sampleRate: 256, isEegEligible: true },
    ],
    "bipolar",
  );
  assert.equal(alreadyBip.derivations.length, 0);
  assert.match(alreadyBip.unavailableReason ?? "", /already.*bipolar/i);

  // BIDS events path & parser
  assert.equal(deriveBidsEventsPath("sub-01/eeg/sub-01_task-rest_eeg.edf"), "sub-01/eeg/sub-01_task-rest_events.tsv");
  assert.equal(deriveBidsEventsPath("random_recording.edf"), undefined);
  const parsed = parseBidsEventsTsv("\uFEFFonset\tduration\ttrial_type\r\n5.0\tn/a\tstim\r\n-0.5\t1.25\tbaseline\r\n");
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.events[0].onsetSec, -0.5);
  assert.equal(parsed.events[0].durationSec, 1.25);
  assert.equal(parsed.events[1].onsetSec, 5.0);
  assert.equal(parsed.events[1].durationSec, 0);
}
console.log("Verified 10-20 double-banana montage derivation and BIDS *_events.tsv parsing.");

// ---------------------------------------------------------------------------
// 4. NIfTI-2 header reader (LE, BE, CIFTI-2 rejection, bad offset) & affine geometry check
// ---------------------------------------------------------------------------
function makeNifti2Header(opts: {
  littleEndian?: boolean;
  voxOffset?: bigint;
  intentCode?: number;
  dims?: [bigint, bigint, bigint, bigint];
  srowX?: [number, number, number, number];
  srowY?: [number, number, number, number];
  srowZ?: [number, number, number, number];
  sformCode?: number;
  bitpix?: number;
} = {}): Uint8Array {
  const le = opts.littleEndian ?? true;
  const buf = new Uint8Array(544);
  const dv = new DataView(buf.buffer);
  dv.setInt32(0, 540, le);
  buf.set([0x6e, 0x2b, 0x32, 0x00, 0x0d, 0x0a, 0x1a, 0x0a], 4); // n+2\0\r\n\x1a\n
  dv.setInt16(12, 16, le); // FLOAT32
  dv.setInt16(14, opts.bitpix ?? 32, le);
  const [ndim, nx, ny, nz] = opts.dims ?? [3n, 8n, 8n, 8n];
  dv.setBigInt64(16, ndim, le);
  dv.setBigInt64(24, nx, le);
  dv.setBigInt64(32, ny, le);
  dv.setBigInt64(40, nz, le);
  dv.setBigInt64(48, 1n, le);
  dv.setFloat64(104, 1.0, le);
  dv.setFloat64(112, 2.0, le);
  dv.setFloat64(120, 2.0, le);
  dv.setFloat64(128, 2.0, le);
  dv.setBigInt64(168, opts.voxOffset ?? 544n, le);
  dv.setFloat64(176, 1.0, le);
  dv.setFloat64(184, 0.0, le);
  dv.setInt32(344, 0, le);
  dv.setInt32(348, opts.sformCode ?? 1, le);
  const sx = opts.srowX ?? [2, 0, 0, -8];
  const sy = opts.srowY ?? [0, 2, 0, -8];
  const sz = opts.srowZ ?? [0, 0, 2, -8];
  for (let i = 0; i < 4; i++) {
    dv.setFloat64(400 + i * 8, sx[i], le);
    dv.setFloat64(432 + i * 8, sy[i], le);
    dv.setFloat64(464 + i * 8, sz[i], le);
  }
  dv.setInt32(500, 2, le); // mm
  dv.setInt32(504, opts.intentCode ?? 0, le);
  return buf;
}

{
  const hLe = parseNiftiHeader(makeNifti2Header({ littleEndian: true, voxOffset: 1024n }));
  assert.equal(hLe.version, 2);
  assert.equal(hLe.littleEndian, true);
  assert.equal(hLe.voxOffset, 1024);
  assert.deepEqual([hLe.nx, hLe.ny, hLe.nz], [8, 8, 8]);

  const hBe = parseNiftiHeader(makeNifti2Header({ littleEndian: false }));
  assert.equal(hBe.version, 2);
  assert.equal(hBe.littleEndian, false);

  assert.throws(() => parseNiftiHeader(makeNifti2Header({ voxOffset: 540n })), /544/);
  assert.throws(() => parseNiftiHeader(makeNifti2Header({ intentCode: 3002 })), /CIFTI-2/i);
  assert.throws(() => parseNiftiHeader(makeNifti2Header({ bitpix: 16 })), /bitpix/i);
  assert.throws(() => parseNiftiHeader(makeNifti2Header({ dims: [3n, 9007199254740993n, 8n, 8n] })), /safe bounds/i);

  // Overlay geometry matching: identical passes, translated or L-R flipped fails!
  const same = parseNiftiHeader(makeNifti2Header());
  assert.equal(checkOverlayGeometry(hLe, same).ok, true);

  const translated = parseNiftiHeader(makeNifti2Header({ srowX: [2, 0, 0, -6] }));
  assert.equal(checkOverlayGeometry(hLe, translated).ok, false, "Translated same-size mask must be rejected");

  const flipped = parseNiftiHeader(makeNifti2Header({ srowX: [-2, 0, 0, 8] }));
  assert.equal(checkOverlayGeometry(hLe, flipped).ok, false, "Left-right flipped same-size mask must be rejected");

  const unoriented = parseNiftiHeader(makeNifti2Header({ sformCode: 0 }));
  assert.equal(checkOverlayGeometry(hLe, unoriented).ok, false, "Unoriented mask without affine must be rejected");
}
console.log("Verified NIfTI-2 LE/BE/CIFTI-2/bounds parsing and affine overlay geometry checks.");

// ---------------------------------------------------------------------------
// 5. Pipeline JSON editable draft validation & fragment roundtrip
// ---------------------------------------------------------------------------
{
  const loadDesc = (name: string): BridgeToolDescriptor =>
    JSON.parse(readFileSync(resolve(process.cwd(), "src/tools", `${name}.json`), "utf8")) as BridgeToolDescriptor;
  const descriptors = [loadDesc("niimath"), loadDesc("fsl-fslstats")];
  const byId = new Map<string, BridgeToolDescriptor>(
    descriptors.map((d) => [d.id ?? d.name, d]),
  );

  const validJson = serializePipelineDraft("demo_pipe", [
    {
      stepId: "step-1",
      descriptorId: "niimath",
      values: { input: "mni152.nii.gz", operations: "-s 2", output: "smooth.nii.gz" },
      bindings: {},
    },
    {
      stepId: "step-2",
      descriptorId: "fsl-fslstats",
      values: { mean: true },
      bindings: { input: { fromStepId: "step-1", outputId: "result" } },
    },
  ]);

  const parsed = parseAndValidatePipelineDraft(validJson, byId);
  assert.equal(parsed.steps.length, 2);
  assert.equal(parsed.steps[1].bindings.input.fromStepId, "step-1");

  // Fragment encode/decode roundtrip
  const frag = encodePipelineFragment(validJson);
  assert.equal(decodePipelineFragment(frag), validJson);

  // Rejections
  assert.throws(
    () => parseAndValidatePipelineDraft(JSON.stringify({ schemaVersion: 2, name: "x", steps: [] }), byId),
    /schemaVersion/i,
  );
  assert.throws(
    () => parseAndValidatePipelineDraft(JSON.stringify({
      schemaVersion: 1, name: "x",
      steps: [{ stepId: "s1", descriptorId: "evil-shell", values: {}, bindings: {} }],
    }), byId),
    /unknown tool descriptor/i,
  );
  assert.throws(
    () => parseAndValidatePipelineDraft(JSON.stringify({
      schemaVersion: 1, name: "x",
      steps: [{ stepId: "s1", descriptorId: "niimath", values: { unknown_key: "1" }, bindings: {} }],
    }), byId),
    /unknown input/i,
  );
  assert.throws(
    () => parseAndValidatePipelineDraft(JSON.stringify({
      schemaVersion: 1, name: "x",
      steps: [
        { stepId: "s1", descriptorId: "niimath", values: {}, bindings: { input: { fromStepId: "s2", outputId: "result" } } },
        { stepId: "s2", descriptorId: "niimath", values: {}, bindings: {} },
      ],
    }), byId),
    /earlier step/i,
  );
}
console.log("Verified .neurodesk-pipeline.json validation, fragment roundtrip, and rejection cases.");

// ---------------------------------------------------------------------------
// 6. Wave G1: EEG v3 — STFT Spectrogram, 10-20 Topomap, Lossless *_events.tsv
// ---------------------------------------------------------------------------
{
  const fs = 256;
  const n = fs * 4;
  const seg1 = new Float64Array(n);
  for (let i = 0; i < n; i++) seg1[i] = 20 * Math.sin((2 * Math.PI * 10 * i) / fs);
  const seg2 = seg1.slice();
  seg2[fs * 2] = Number.NaN;

  const stft = computeStftSpectrogram(
    [
      { startSec: 0, values: seg1 },
      { startSec: 6, values: seg2 },
    ],
    fs,
    0,
    10,
    { nperseg: 256, maxCols: 60 },
  );
  assert.equal(stft.insufficientData, false);
  let gapBlankCount = 0;
  let nanBlankCount = 0;
  let validPeakOk = 0;
  for (let c = 0; c < stft.nCols; c++) {
    const t = stft.timesSec[c];
    if (t > 4.1 && t < 5.9) {
      assert.equal(stft.validCols[c], 0, `STFT frame at gap t=${t} must be blank`);
      gapBlankCount++;
    }
    if (t > 7.6 && t < 8.4 && stft.validCols[c] === 0) nanBlankCount++;
    if (stft.validCols[c]) {
      let bestF = 0;
      let bestDb = -Infinity;
      for (let f = 1; f < stft.nFreqs; f++) {
        const db = stft.dbGrid[c * stft.nFreqs + f];
        if (db > bestDb) {
          bestDb = db;
          bestF = stft.freqsHz[f];
        }
      }
      if (Math.abs(bestF - 10) <= 1.1) validPeakOk++;
    }
  }
  assert.ok(gapBlankCount >= 2, "Gap columns must be detected and blanked");
  assert.ok(nanBlankCount >= 1, "NaN-contaminated frame must be blanked");
  assert.ok(validPeakOk >= 5, "Valid STFT frames must peak at 10 Hz");

  const psd10 = computeWelchPsd([seg1], fs);
  const alphaBand = TOPOMAP_BANDS.find((b) => b.id === "alpha")!;
  const power = integrateBandPowerLinear(psd10, alphaBand.loHz, alphaBand.hiHz)!;
  assert.ok(Math.abs(power.linearUv2 - 200) < 25, `Expected ~200 µV² alpha power, got ${power.linearUv2}`);
  assert.equal(integrateBandPowerLinear(psd10, 140, 180), undefined, "Band above Nyquist must return undefined");
  assert.equal(integrateBandPowerLinear(psd10, 100, 140), undefined, "Band partially above Nyquist must be disabled");

  const fiveSites = ["Fp1", "Fp2", "T3", "O1", "O2", "A1"].map((label) => ({ label, psd: psd10 }));
  assert.equal(computeTopomapGrid(fiveSites, "bipolar", alphaBand).available, false, "Bipolar topomap must be disabled");
  assert.equal(computeTopomapGrid(fiveSites, "adjacent", alphaBand).available, false, "Adjacent topomap must be disabled");
  assert.equal(computeTopomapGrid(fiveSites.slice(0, 3), "raw", alphaBand).available, false, "<4 sites must be disabled");
  const topo = computeTopomapGrid(fiveSites, "raw", alphaBand, 24);
  assert.equal(topo.available, true);
  assert.equal(topo.electrodes.length, 5, "A1 mastoid must be excluded while T3 aliases to T7");
  assert.ok(topo.electrodes.some((e) => e.canonical === "T7"), "T3 must alias to T7");
  assert.ok(Boolean(topo.sparseWarning), "5 electrodes must emit sparse warning");

  const rawTsv = "\ufeffonset\tduration\ttrial_type\tsample\tcustom_col\r\n1.25\t0.5\tstim_a\t320\tkeep_me\r\nn/a\tn/a\tboundary\t0\tuntouched_na\r\n";
  const model = LosslessBidsEventsModel.parse(rawTsv);
  assert.equal(model.canSave, true);
  const addedId = model.addEvent(3.5, 0.2, "target\tbad\nchar");
  assert.ok(addedId > 0);
  const serialized = model.serialize();
  assert.ok(serialized.startsWith("\ufeffonset\tduration\ttrial_type\tsample\tcustom_col\r\n"), "BOM + CRLF + header preserved");
  assert.ok(serialized.includes("1.25\t0.5\tstim_a\t320\tkeep_me\r\n"), "Untouched row preserved verbatim");
  assert.ok(serialized.includes("n/a\tn/a\tboundary\t0\tuntouched_na\r\n"), "n/a row preserved verbatim");
  assert.ok(serialized.includes("3.5\t0.2\ttarget bad char\tn/a\tn/a\r\n"), "Added row fills unknown columns with n/a and sanitizes tabs/newlines");

  const truncModel = LosslessBidsEventsModel.parse(rawTsv, { byteTruncated: true });
  assert.equal(truncModel.canSave, false);
  assert.throws(() => truncModel.serialize(), /read-only/i);
  const badModel = LosslessBidsEventsModel.parse("foo\tbar\n1\t2\n");
  assert.equal(badModel.canSave, false);
}
console.log("Verified Wave G1 EEG v3: STFT spectrogram, 10-20 topomap, and lossless *_events.tsv editor.");

// ---------------------------------------------------------------------------
// 7. Wave F2: BIDS Batch Runner globbing, discovery, and collision detection
// ---------------------------------------------------------------------------
{
  assert.equal(matchRelativeGlob("sub-01/anat/sub-01_T1w.nii.gz", "sub-*/anat/*_T1w.nii.gz"), true);
  assert.equal(matchRelativeGlob("sub-01/ses-02/anat/sub-01_ses-02_T1w.nii.gz", "sub-*/**/anat/*_T1w.nii.gz"), true);
  assert.equal(matchRelativeGlob("sub-01/func/sub-01_bold.nii.gz", "sub-*/anat/*_T1w.nii.gz"), false);

  const items = discoverBidsBatchItems(
    [
      { path: "bids/sub-01/ses-01/anat/sub-01_ses-01_run-01_T1w.nii.gz", size: 1000 },
      { path: "bids/sub-01/ses-02/anat/sub-01_ses-02_run-01_T1w.nii.gz", size: 1000 },
      { path: "bids/sub-02/anat/sub-02_T1w.nii.gz", size: 1000 },
      { path: "bids/derivatives/sub-01/anat/sub-01_T1w.nii.gz", size: 1000 },
    ],
    "bids",
    "sub-*/**/anat/*_T1w.nii.gz",
  );
  assert.equal(items.length, 3, "Must iterate matched files across sessions and exclude derivatives/");
  assert.equal(items[0].subject, "sub-01");
  assert.equal(items[0].session, "ses-01");

  const loadDesc = (name: string): BridgeToolDescriptor =>
    JSON.parse(readFileSync(resolve(process.cwd(), "src/tools", `${name}.json`), "utf8")) as BridgeToolDescriptor;
  const niimathDesc = loadDesc("niimath");
  const byId = new Map<string, BridgeToolDescriptor>([["niimath", niimathDesc]]);

  const plan = compileBidsBatchPlan({
    steps: [{ stepId: "step-1", descriptorId: "niimath", values: { operations: "-s 2", output: "smooth.nii.gz" }, bindings: {} }],
    descriptorsById: byId,
    items,
    rootDir: "bids",
    pattern: "sub-*/**/anat/*_T1w.nii.gz",
    derivativesRoot: "derivatives/smooth",
    buildToolArgv: (_id, vals) => buildArgv(niimathDesc as never, vals),
    resolveToolOutputs: (_id, vals) => resolveOutputs(niimathDesc as never, vals),
  });
  assert.equal(plan.errors.length, 0, `Unexpected batch errors: ${plan.errors.join("; ")}`);
  assert.equal(plan.items.length, 3);
  assert.equal(new Set(plan.items.flatMap((it) => it.allOutputPaths)).size, 3, "Every matched file must have a unique output path");

  const mountedPlan = compileBidsBatchPlan({
    steps: [{ stepId: "step-1", descriptorId: "niimath", values: { operations: "-s 2", output: "smooth.nii.gz" }, bindings: {} }],
    descriptorsById: byId,
    items,
    rootDir: "bids",
    pattern: "sub-*/**/anat/*_T1w.nii.gz",
    derivativesRoot: "host_mount/out",
    mountedRoots: new Set(["host_mount"]),
    buildToolArgv: (_id, vals) => buildArgv(niimathDesc as never, vals),
    resolveToolOutputs: (_id, vals) => resolveOutputs(niimathDesc as never, vals),
  });
  assert.ok(mountedPlan.errors.some((e) => /mounted host folder/i.test(e)), "Mounted host derivatives target must be an error");

  // Output path escaping derivativesRoot (e.g. tool output resolved beside input or via "..") must be rejected
  const escapingPlan = compileBidsBatchPlan({
    steps: [{ stepId: "step-1", descriptorId: "niimath", values: { operations: "-s 2", output: "smooth.nii.gz" }, bindings: {} }],
    descriptorsById: byId,
    items: items.slice(0, 1),
    rootDir: "bids",
    pattern: "sub-*/**/anat/*_T1w.nii.gz",
    derivativesRoot: "derivatives/smooth",
    buildToolArgv: (_id, vals) => buildArgv(niimathDesc as never, vals),
    resolveToolOutputs: () => [{ id: "result", name: "Result", path: "bids/sub-01/outside.nii.gz", kind: "nifti" }],
  });
  assert.ok(escapingPlan.errors.some((e) => /escapes derivatives/i.test(e)), "Output outside derivativesRoot must fail plan compilation");
  const traversalPlan = compileBidsBatchPlan({
    steps: [{ stepId: "step-1", descriptorId: "niimath", values: { operations: "-s 2", output: "smooth.nii.gz" }, bindings: {} }],
    descriptorsById: byId,
    items: items.slice(0, 1),
    rootDir: "bids",
    pattern: "sub-*/**/anat/*_T1w.nii.gz",
    derivativesRoot: "derivatives/smooth",
    buildToolArgv: (_id, vals) => buildArgv(niimathDesc as never, vals),
    resolveToolOutputs: () => [{ id: "result", name: "Result", path: "derivatives/smooth/../../escaped.nii.gz", kind: "nifti" }],
  });
  assert.ok(traversalPlan.errors.some((e) => /escapes derivatives/i.test(e)), "Traversal output path must fail plan compilation");

  // Clearing optional dcm2niix `outdir` MUST still populate a staged derivatives dir output (never bypass staging!)
  const dcmDesc = loadDesc("dcm2niix");
  const dcmById = new Map<string, BridgeToolDescriptor>([["dcm2niix", dcmDesc]]);
  const dcmPlan = compileBidsBatchPlan({
    steps: [{ stepId: "step-1", descriptorId: "dcm2niix", values: { outdir: "" }, bindings: {} }],
    descriptorsById: dcmById,
    items: items.slice(0, 1),
    rootDir: "bids",
    pattern: "sub-*/**/anat/*_T1w.nii.gz",
    derivativesRoot: "derivatives/dcm",
    buildToolArgv: (_id, vals) => buildArgv(dcmDesc as never, vals),
    resolveToolOutputs: (_id, vals) => resolveOutputs(dcmDesc as never, vals),
  });
  assert.equal(dcmPlan.errors.length, 0, `Unexpected dcm2niix batch errors: ${dcmPlan.errors.join("; ")}`);
  assert.equal(dcmPlan.items[0].steps[0].argv.includes("-o"), true, "Cleared optional dcm2niix outdir must still pass -o");
  assert.equal(dcmPlan.items[0].allOutputs.length, 1);
  assert.equal(dcmPlan.items[0].allOutputs[0].kind, "dir");
  assert.ok(dcmPlan.items[0].allOutputs[0].path.startsWith("derivatives/dcm/"));

  // Non-stdout tool resolving zero output paths MUST fail plan compilation
  const emptyOutPlan = compileBidsBatchPlan({
    steps: [{ stepId: "step-1", descriptorId: "niimath", values: { operations: "-s 2", output: "smooth.nii.gz" }, bindings: {} }],
    descriptorsById: byId,
    items: items.slice(0, 1),
    rootDir: "bids",
    pattern: "sub-*/**/anat/*_T1w.nii.gz",
    derivativesRoot: "derivatives/smooth",
    buildToolArgv: (_id, vals) => buildArgv(niimathDesc as never, vals),
    resolveToolOutputs: () => [],
  });
  assert.ok(emptyOutPlan.errors.some((e) => /no output path resolved/i.test(e)), "Tool resolving zero non-stdout outputs must fail plan compilation");

  // Atomic WASM staged commit: EISDIR on destination #2 must NOT mutate or create destination #1!
  const stagedWs = new Workspace(new LocalMemoryFs());
  stagedWs.memory.writeFile("/derivatives/existing.nii.gz", new Uint8Array([1, 2, 3]));
  stagedWs.memory.mkdirp("/derivatives/is_a_dir");
  assert.throws(
    () =>
      stagedWs.commitStagedMemoryFiles(
        new Map([
          ["derivatives/existing.nii.gz", new Uint8Array([9, 9, 9, 9])],
          ["derivatives/new_file.nii.gz", new Uint8Array([4, 5])],
          ["derivatives/is_a_dir", new Uint8Array([6, 7])],
        ]),
      ),
    /EISDIR/i,
  );
  assert.deepEqual(
    stagedWs.memory.readFile("/derivatives/existing.nii.gz"),
    new Uint8Array([1, 2, 3]),
    "EISDIR on second output must NOT overwrite earlier output",
  );
  assert.equal(
    stagedWs.memory.exists("/derivatives/new_file.nii.gz"),
    false,
    "EISDIR on second output must NOT create earlier new output",
  );
}
console.log("Verified Wave F2 BIDS batch globbing, multi-session discovery, and collision checks.");

// ---------------------------------------------------------------------------
// 8. Wave F3: Public Data Connectors (S3, Zenodo, bounded cancellable streaming)
// ---------------------------------------------------------------------------
{
  const norm1 = normalizePublicS3Target("s3://openneuro.org/ds000001");
  assert.equal(norm1.endpointUrl, "https://openneuro.org.s3.amazonaws.com");
  assert.equal(norm1.prefix, "ds000001");
  const norm2 = normalizePublicS3Target("https://s3.amazonaws.com/openneuro.org", "ds000001/");
  assert.equal(norm2.endpointUrl, "https://s3.amazonaws.com/openneuro.org");
  assert.throws(() => normalizePublicS3Target("http://example.com/bucket"), /HTTPS/i);
  assert.throws(() => normalizePublicS3Target("https://127.0.0.1/bucket"), /Disallowed local/i);

  const ws = new Workspace(new LocalMemoryFs());
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("list-type=2")) {
      return new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>ds000001/sub-01/anat/t1.nii.gz</Key><Size>12</Size></Contents></ListBucketResult>`,
        { status: 200, headers: { "content-type": "application/xml" } },
      );
    }
    if (url.includes("zenodo.org/api/records?")) {
      return new Response(
        JSON.stringify({ hits: { hits: [{ id: 12345, metadata: { title: "Demo Brain", description: "<p>Safe <b>HTML</b></p>" }, files: [{ size: 10 }] }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("zenodo.org/api/records/12345")) {
      return new Response(
        JSON.stringify({
          id: 12345,
          metadata: { title: "Demo Brain" },
          files: [
            { key: "brain.nii.gz", size: 4, links: { self: "https://zenodo.org/api/records/12345/files/brain.nii.gz/content" } },
            { key: "evil.bin", size: 4, links: { self: "https://evil.example.com/payload" } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { status: 200 });
  };

  const s3List = await listPublicS3Bucket("https://s3.amazonaws.com/openneuro.org", "ds000001/", { fetcher: mockFetch });
  assert.equal(s3List.files.length, 1);
  assert.equal(s3List.files[0].relPath, "sub-01/anat/t1.nii.gz");

  const zHits = await searchZenodoRecords("brain", { fetcher: mockFetch });
  assert.equal(zHits.length, 1);
  assert.equal(zHits[0].description, "Safe HTML", "HTML description must be stripped to plain text");

  const zFiles = await listZenodoRecordFiles("12345", { fetcher: mockFetch });
  assert.equal(zFiles.files.length, 1, "Non-zenodo.org file links must be rejected");
  assert.equal(zFiles.files[0].key, "brain.nii.gz");

  const saved = await streamDownloadToWorkspace(ws, "https://zenodo.org/api/records/12345/files/brain.nii.gz/content", "zenodo-12345/brain.nii.gz", {
    allowedHosts: ["zenodo.org"],
    maxBytes: 100,
    fetcher: mockFetch,
  });
  assert.equal(saved, "zenodo-12345/brain.nii.gz");
  assert.equal((await ws.read(saved)).byteLength, 8);

  await assert.rejects(
    streamDownloadToWorkspace(ws, "https://zenodo.org/file", "too-big.bin", {
      allowedHosts: ["zenodo.org"],
      maxBytes: 4,
      fetcher: mockFetch,
    }),
    /maximum/i,
  );
  assert.equal(await ws.exists("too-big.bin"), false, "Oversized download must not write partial file");

  ws.folders.set("mounted_host", {} as never);
  await assert.rejects(
    streamDownloadToWorkspace(ws, "https://zenodo.org/file", "mounted_host/x.bin", {
      allowedHosts: ["zenodo.org"],
      fetcher: mockFetch,
    }),
    /mounted host folder/i,
  );

  // Mid-download mount race: folder mounted while fetch is in flight MUST be rejected before write!
  await assert.rejects(
    streamDownloadToWorkspace(ws, "https://zenodo.org/file", "race_mount/x.bin", {
      allowedHosts: ["zenodo.org"],
      fetcher: async (input) => {
        ws.folders.set("race_mount", {} as never);
        return mockFetch(input);
      },
    }),
    /mounted host folder/i,
  );
  assert.equal(ws.memory.exists("/race_mount/x.bin"), false);

  // Rolling idle timeout: slow chunked stream > idleTimeoutMs succeeds when each chunk arrives in time
  const slowChunkedFetch: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 35));
          controller.enqueue(new Uint8Array([i + 1, i + 2]));
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  };
  const slowSaved = await streamDownloadToWorkspace(ws, "https://zenodo.org/slow.bin", "zenodo-slow/slow.bin", {
    allowedHosts: ["zenodo.org"],
    idleTimeoutMs: 90,
    fetcher: slowChunkedFetch,
  });
  assert.equal((await ws.read(slowSaved)).byteLength, 8, "Slow chunked stream exceeding idleTimeoutMs total must succeed");

  // Stalled stream exceeding idleTimeoutMs must abort with timeout error and leave no partial file
  const stalledFetch: typeof fetch = async (_input, init) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([9, 9]));
        init?.signal?.addEventListener("abort", () => {
          controller.error(init.signal?.reason ?? new Error("aborted"));
        });
      },
    });
    return new Response(stream, { status: 200 });
  };
  await assert.rejects(
    streamDownloadToWorkspace(ws, "https://zenodo.org/stalled.bin", "zenodo-slow/stalled.bin", {
      allowedHosts: ["zenodo.org"],
      idleTimeoutMs: 50,
      fetcher: stalledFetch,
    }),
    /timed out/i,
  );
  assert.equal(ws.memory.exists("/zenodo-slow/stalled.bin"), false);
}
console.log("Verified Wave F3 public S3 & Zenodo connectors, host allowlists, and bounded streaming.");

// ---------------------------------------------------------------------------
// 9. Wave G3: NiiVue v3 — Label Atlas inverse-affine lookup & .niivue.json bookmarks
// ---------------------------------------------------------------------------
{
  assert.equal(coordinateSpaceLabel({ sform_code: 4 }), "MNI");
  assert.equal(coordinateSpaceLabel({ sform_code: 1 }), "World (mm)");
  assert.equal(coordinateSpaceLabel(undefined), "World (mm)");

  const atlasBuf = new Uint8Array(352 + 64);
  const dv = new DataView(atlasBuf.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, 4, true);
  dv.setInt16(44, 4, true);
  dv.setInt16(46, 4, true);
  dv.setInt16(70, 2, true);
  dv.setInt16(72, 8, true);
  dv.setFloat32(108, 352, true);
  atlasBuf[123] = 2;
  dv.setInt16(254, 4, true);
  dv.setFloat32(280, 2, true); dv.setFloat32(292, -4, true);
  dv.setFloat32(300, 2, true); dv.setFloat32(308, -4, true);
  dv.setFloat32(320, 2, true); dv.setFloat32(324, -4, true);
  atlasBuf.set(Buffer.from("n+1\0"), 344);
  atlasBuf[352 + (2 + 4 * (1 + 4 * 3))] = 17;

  const lutText = "index\tname\n17\tLeft Hippocampus\n";
  const lut = parseLabelLutText(lutText);
  assert.equal(lut.get(17), "Left Hippocampus");

  const atlas = await parseLabelAtlasNifti("atlases/demo.nii", atlasBuf, lutText, "atlases/demo.tsv");
  const hit = lookupAtlasLabelAtWorldMm(atlas, [0, -2, 2]);
  assert.deepEqual(hit, { labelId: 17, name: "Left Hippocampus", vox: [2, 1, 3] });
  assert.equal(lookupAtlasLabelAtWorldMm(atlas, [100, 100, 100]), undefined);
  // Coordinate-space compatibility checks matching NiiVue's AffineProcessor precedence:
  // MNI vs MNI passes; Scanner vs MNI fails; sform=3 + qform=4 uses qform=4 (MNI)!
  assert.equal(checkAtlasSpaceCompatibility({ hdr: { sform_code: 4 } }, atlas).ok, true);
  assert.equal(checkAtlasSpaceCompatibility({ hdr: { sform_code: 3, qform_code: 4 } }, atlas).ok, true, "qform_code > sform_code selects MNI (4) matching NiiVue");
  assert.equal(coordinateSpaceLabel({ sform_code: 3, qform_code: 4 }), "MNI");
  const talBuf = atlasBuf.slice();
  new DataView(talBuf.buffer).setInt16(254, 3, true);
  const talAtlas = await parseLabelAtlasNifti("atlases/tal.nii", talBuf, lutText);
  assert.equal(
    checkAtlasSpaceCompatibility({ hdr: { sform_code: 3, qform_code: 4 } }, talAtlas).ok,
    false,
    "Background with sform=3, qform=4 uses MNI in NiiVue and MUST NOT match a Talairach (3) atlas",
  );
  assert.equal(
    checkAtlasSpaceCompatibility({ hdr: { sform_code: 4, qform_code: 1 } }, atlas, true).ok,
    false,
    "useQFormNotSForm=true selects qform=1 and MUST NOT match MNI (4) atlas",
  );
  // Zero-row invalid sform with sform_code=4 and qform_code=1 (valid qform): NiiVue falls back to qform (1)!
  const zeroRowSform = atlasBuf.slice(0, 348);
  const zdv = new DataView(zeroRowSform.buffer);
  zdv.setFloat32(76, 1, true); // pixdim[0] = qfac = 1
  zdv.setFloat32(80, 2, true); // pixdim[1] = 2
  zdv.setFloat32(84, 2, true); // pixdim[2] = 2
  zdv.setFloat32(88, 2, true); // pixdim[3] = 2
  zdv.setInt16(252, 1, true); // qform_code = 1 (Scanner)
  zdv.setInt16(254, 4, true); // sform_code = 4 (MNI)
  zdv.setFloat32(280, 0, true); zdv.setFloat32(284, 0, true); zdv.setFloat32(288, 0, true); // zero spatial row!
  const effectiveFromRaw = parseRawNiftiEffectiveXformCode(zeroRowSform, false);
  assert.equal(effectiveFromRaw, 1, "Zero spatial row sform must fall back to qform_code=1 matching NiiVue");
  assert.equal(coordinateSpaceLabel({ sform_code: 4, qform_code: 1 }, false, effectiveFromRaw), "World (mm)");
  assert.equal(
    checkAtlasSpaceCompatibility({ hdr: { sform_code: 4, qform_code: 1 }, effectiveXformCode: effectiveFromRaw }, atlas).ok,
    false,
    "Invalid sform fallback to qform=1 must reject MNI (4) atlas",
  );
  // Zero-row invalid sform + MNI-coded qform with NaN qoffset: NiiVue repairs affine to identity -> MUST be unknown space (0)!
  const repairedHdr = zeroRowSform.slice();
  const rdv = new DataView(repairedHdr.buffer);
  rdv.setInt16(252, 4, true); // qform_code = 4 (MNI)
  rdv.setFloat32(268, Number.NaN, true); // qoffset_x = NaN -> triggers NiiVue repairDefectiveAffine()!
  const repairedCode = parseRawNiftiEffectiveXformCode(repairedHdr, false);
  assert.equal(repairedCode, 0, "Repaired affine (NaN qoffset) must resolve to unknown space (0)");
  assert.equal(coordinateSpaceLabel({ sform_code: 4, qform_code: 4 }, false, repairedCode), "World (mm)");
  assert.equal(
    checkAtlasSpaceCompatibility({ hdr: { sform_code: 4, qform_code: 4 }, effectiveXformCode: repairedCode }, atlas).ok,
    false,
    "Repaired affine must NOT match an MNI (4) atlas",
  );
  // Malformed atlas qform (qform_code=4, sform_code=0, quatern_b=2) MUST be rejected at atlas parse time!
  const badQformAtlas = atlasBuf.slice();
  const bqdv = new DataView(badQformAtlas.buffer);
  bqdv.setFloat32(76, 1, true);
  bqdv.setFloat32(80, 2, true);
  bqdv.setFloat32(84, 2, true);
  bqdv.setFloat32(88, 2, true);
  bqdv.setInt16(252, 4, true); // qform_code = 4 (MNI)
  bqdv.setInt16(254, 0, true); // sform_code = 0
  bqdv.setFloat32(256, 2, true); // quatern_b = 2 (invalid: b^2 > 1!)
  await assert.rejects(
    parseLabelAtlasNifti("atlases/bad-qform.nii", badQformAtlas, lutText),
    /quaternion|invalid/i,
    "Malformed qform quaternion (quatern_b=2) must be rejected instead of clamped to MNI",
  );
  const mismatch = checkAtlasSpaceCompatibility({ hdr: { sform_code: 1 } }, atlas);
  assert.equal(mismatch.ok, false, "Scanner-space volume must NOT look up labels in an MNI atlas");
  assert.match(mismatch.reason ?? "", /Space mismatch/i);
  // Unknown coordinate space codes must fail closed
  assert.equal(checkAtlasSpaceCompatibility({ hdr: { sform_code: 99 } }, atlas).ok, false);
  // Code 5 ("other template") must require matching grid + affine, never match solely on code 5!
  const code5Buf = atlasBuf.slice();
  new DataView(code5Buf.buffer).setInt16(254, 5, true);
  const code5Atlas = await parseLabelAtlasNifti("atlases/other-tpl.nii", code5Buf, lutText);
  assert.equal(
    checkAtlasSpaceCompatibility(
      { hdr: { sform_code: 5, dims: [3, 4, 4, 4], affine: [[2, 0, 0, -4], [0, 2, 0, -4], [0, 0, 2, -4], [0, 0, 0, 1]] } },
      code5Atlas,
    ).ok,
    true,
    "Code-5 volume matching dims & affine must pass",
  );
  assert.equal(
    checkAtlasSpaceCompatibility(
      { hdr: { sform_code: 5, dims: [3, 4, 4, 4], affine: [[2, 0, 0, 10], [0, 2, 0, -4], [0, 0, 2, -4], [0, 0, 0, 1]] } },
      code5Atlas,
    ).ok,
    false,
    "Code-5 volume with different affine must fail closed",
  );
  assert.equal(
    checkAtlasSpaceCompatibility({ hdr: { sform_code: 5 } }, code5Atlas).ok,
    false,
    "Code-5 volume without affine/dims must fail closed",
  );

  const bmJson = serializeSceneBookmark({
    schemaVersion: 1,
    sliceType: "multiplanar",
    crosshairMM: [0, -2, 2],
    frame4D: 0,
    volumes: [{ path: "mni152.nii.gz", colormap: "gray", opacity: 1, cal_min: 10, cal_max: 200 }],
    atlasPath: "atlases/demo.nii",
  });
  const parsedBm = parseAndValidateSceneBookmark(bmJson);
  assert.equal(parsedBm.volumes[0].path, "mni152.nii.gz");
  assert.equal(parsedBm.atlasPath, "atlases/demo.nii");

  assert.throws(
    () => parseAndValidateSceneBookmark(JSON.stringify({ schemaVersion: 1, volumes: [{ path: "https://evil.com/x.nii.gz" }] })),
    /external URLs are forbidden/i,
  );
  assert.throws(
    () => parseAndValidateSceneBookmark(JSON.stringify({ schemaVersion: 1, volumes: [{ path: "../secret.nii.gz" }] })),
    /escape/i,
  );
  assert.throws(
    () => parseAndValidateSceneBookmark(JSON.stringify({ schemaVersion: 1, volumes: [{ path: "a.nii.gz", cal_min: 50, cal_max: 10 }] })),
    /strictly less/i,
  );
}
console.log("Verified Wave G3 NiiVue v3: sform MNI/World label, inverse-affine atlas lookup, and .niivue.json bookmarks.");

// ---------------------------------------------------------------------------
// 10. Wave H3: Neurodesk Webapps catalog validation, dedupe, and compatibility
// ---------------------------------------------------------------------------
{
  assert.ok(BUNDLED_WEBAPPS.length >= 50, `Expected >= 50 bundled Neurodesk webapps, got ${BUNDLED_WEBAPPS.length}`);
  const uniqueIds = new Set(BUNDLED_WEBAPPS.map((a) => a.id));
  assert.equal(uniqueIds.size, BUNDLED_WEBAPPS.length, "Bundled webapps must be deduplicated by id");
  for (const app of BUNDLED_WEBAPPS) {
    assert.equal(validateWebappUrl(app.url), app.url, `Bundled webapp URL must pass strict validation: ${app.url}`);
    assert.ok(!app.url.includes("sciget.org"), `Neurodesk catalog must not contain sciget.org URLs: ${app.url}`);
  }
  const sct = BUNDLED_WEBAPPS.find((a) => a.id === "spinalcordtoolbox");
  assert.ok(sct, "Spinal Cord Toolbox must be in bundled catalog");
  assert.equal(sct.url, "https://webapps.neurodesk.org/sct/", "SCT URL must use path slug ./sct/, not app id");

  // Strict URL validation
  assert.equal(validateWebappUrl("./sct/"), "https://webapps.neurodesk.org/sct/");
  assert.equal(validateWebappUrl("https://webapps.neurodesk.org/brainchop/"), "https://webapps.neurodesk.org/brainchop/");
  assert.equal(validateWebappUrl("https://mskapps.sciget.org/musclemap/"), null, "Off-origin sciget URL must fail");
  assert.equal(validateWebappUrl("javascript:alert(1)"), null, "javascript: URL must fail");
  assert.equal(validateWebappUrl("http://webapps.neurodesk.org/sct/"), null, "Non-HTTPS URL must fail");
  assert.equal(validateWebappUrl("https://webapps.neurodesk.org/sct/?file=foo.nii"), null, "Query params must fail");
  assert.equal(validateWebappUrl("https://webapps.neurodesk.org/sct/#frag"), null, "Hash fragments must fail");
  assert.equal(validateWebappUrl("https://webapps.neurodesk.org/a/b/"), null, "Multi-segment path must fail");
  assert.equal(validateWebappUrl("https://user@webapps.neurodesk.org/sct/"), null, "Credentials in URL must fail");
  assert.equal(validateWebappUrl("https://webapps.neurodesk.org/"), null, "Root URL without app slug must fail");

  // Deduplication across categories, off-origin filtering, and <30 atomic rejection
  const syntheticCards = Array.from({ length: 32 }, (_, idx) => ({
    id: idx === 0 ? "spinalcordtoolbox" : `demo-app-${idx}`,
    href: idx === 0 ? "./sct/" : `./demo-app-${idx}/`,
    title: idx === 0 ? "Spinal Cord Toolbox" : `Demo App ${idx}`,
    description: `Description ${idx}`,
    category: "segmentation",
    tags: ["DICOM, NIfTI", "WebGPU optional"],
  }));
  // Duplicate SCT under a second category + inject an off-origin card and javascript: card
  syntheticCards.push(
    {
      id: "spinalcordtoolbox",
      href: "./sct/",
      title: "Spinal Cord Toolbox",
      description: "Duplicate card in second category",
      category: "registration",
      tags: ["Compute server option", "Command line"],
    },
    {
      id: "evil-app",
      href: "https://mskapps.sciget.org/evil/",
      title: "Evil App",
      description: "Off-origin",
      category: "segmentation",
      tags: [],
    },
    {
      id: "xss-app",
      href: "javascript:alert(1)",
      title: "XSS App",
      description: "Bad scheme",
      category: "segmentation",
      tags: [],
    },
  );
  const parsedOk = normalizeParsedWebappCards(syntheticCards, BUNDLED_WEBAPPS);
  assert.equal(parsedOk.ok, true);
  if (parsedOk.ok) {
    assert.equal(parsedOk.apps.length, 32, "Must deduplicate repeated cards and drop invalid/off-origin links");
    const parsedSct = parsedOk.apps.find((a) => a.id === "spinalcordtoolbox");
    assert.ok(parsedSct);
    assert.equal(parsedSct.url, "https://webapps.neurodesk.org/sct/");
    assert.ok(parsedSct.categories.includes("segmentation") && parsedSct.categories.includes("registration"));
    assert.equal(parsedSct.remoteCompute, true);
    assert.equal(parsedSct.hasCli, true);
  }

  // Duplicate-inflated card list with only 10 unique apps MUST fail atomic >=30 threshold
  const tooFewCards = Array.from({ length: 40 }, (_, idx) => ({
    id: `dup-${idx % 10}`,
    href: `./dup-${idx % 10}/`,
    title: `Dup ${idx % 10}`,
    description: "Dup",
    category: `cat-${Math.floor(idx / 10)}`,
  }));
  const parsedTooFew = normalizeParsedWebappCards(tooFewCards, BUNDLED_WEBAPPS);
  assert.equal(parsedTooFew.ok, false, "Fewer than 30 unique apps must be rejected atomically");

  // Search, filter, and file-format compatibility
  const sctHits = filterWebapps(BUNDLED_WEBAPPS, { query: "spinalcordtoolbox" });
  assert.equal(sctHits.length, 1);
  assert.equal(sctHits[0].url, "https://webapps.neurodesk.org/sct/");

  const niftiCompat = compatibleWebappsForPath("sub-01/anat/sub-01_T1w.nii.gz", false, BUNDLED_WEBAPPS);
  assert.equal(niftiCompat.kind, "nifti");
  assert.ok(niftiCompat.apps.some((a) => a.id === "brainchop"), "Brainchop must match NIfTI");
  assert.ok(niftiCompat.apps.some((a) => a.id === "spinalcordtoolbox"), "SCT must match NIfTI");
  assert.ok(niftiCompat.apps.every((a) => a.handoff !== "none"), "handoff:none apps must be excluded from file handoff");

  const dicomDirCompat = compatibleWebappsForPath("scanner_export", true, BUNDLED_WEBAPPS);
  assert.equal(dicomDirCompat.kind, "dir");
  assert.ok(dicomDirCompat.apps.some((a) => a.id === "dcm2niix"), "dcm2niix must match DICOM folder");
  assert.match(dicomDirCompat.note, /folder/i);

  // Streaming 1 MB byte cap on live catalog refresh without Content-Length must cancel stream early
  let chunksPulled = 0;
  let streamCancelled = false;
  const oversizedFetch: typeof fetch = async () => {
    const chunk = new Uint8Array(200_000).fill(65);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        controller.enqueue(chunk);
      },
      cancel() {
        streamCancelled = true;
      },
    });
    return new Response(body, { status: 200 });
  };
  const oversizedRes = await refreshLiveWebappsCatalog(BUNDLED_WEBAPPS, oversizedFetch);
  assert.equal(oversizedRes.ok, false, "Oversized streaming HTML without Content-Length must fail");
  assert.equal(streamCancelled, true, "Oversized streaming HTML reader must be cancelled early");
  assert.ok(chunksPulled <= Math.ceil(MAX_CATALOG_HTML_BYTES / 200_000) + 2, `Pulled too many chunks: ${chunksPulled}`);

  // Corrupted/legacy localStorage entry missing modalities/anatomy/keywords must be rejected cleanly
  const prevLs = (globalThis as Record<string, unknown>).localStorage;
  const fakeLs = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => fakeLs.get(k) ?? null,
    setItem: (k: string, v: string) => { fakeLs.set(k, v); },
    removeItem: (k: string) => { fakeLs.delete(k); },
  };
  try {
    const badCachedApps = Array.from({ length: 35 }, (_, i) => ({
      id: `bad-${i}`,
      title: `Bad ${i}`,
      description: "Missing modalities/anatomy/keywords",
      url: `https://webapps.neurodesk.org/bad-${i}/`,
      categories: ["segmentation"],
      inputs: ["nifti"],
      hardware: "cpu",
    }));
    fakeLs.set(WEBAPPS_CACHE_KEY, JSON.stringify({ fetchedAt: Date.now(), apps: badCachedApps }));
    const loaded = loadInitialWebappsCatalog(BUNDLED_WEBAPPS);
    assert.equal(loaded.source, "bundled", "Corrupted cached entry missing string-array fields must fall back to bundled");
    assert.equal(loaded.apps.length, BUNDLED_WEBAPPS.length);
  } finally {
    if (prevLs === undefined) delete (globalThis as Record<string, unknown>).localStorage;
    else (globalThis as Record<string, unknown>).localStorage = prevLs;
  }
}
console.log("Verified Wave H3 Neurodesk Webapps catalog validation, deduplication, streaming cap, and format compatibility.");
