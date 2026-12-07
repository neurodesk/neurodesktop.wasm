import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  voltageScaleToUv,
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
import { localPairingsForWebapp, WEBAPP_LOCAL_PAIRINGS } from "../jupyter/src/webapps-local.ts";
import { buildBidsProvenanceBundle, provenanceMatchesContext } from "../jupyter/src/provenance.ts";
import { buildEegAnalysisNotebook } from "../jupyter/src/eeg-notebook.ts";
import {
  buildQcReportHtmlFromTsv,
  escapeSpreadsheetTsvField,
  escapeTsvField,
  unescapeSpreadsheetTsvField,
} from "../jupyter/src/qc-report.ts";
import { formatPatch, MAX_RAW_DIFF_BYTES, runGit } from "../src/git/cli.ts";
import { hashGitBlobBytes, hashGitBlobStream, StreamingSha1 } from "../src/git/sha1.ts";
import { diffNotebookBlobs, MAX_NOTEBOOK_DIFF_BYTES, MAX_RENDERED_CELLS } from "../src/git/notebook-diff.ts";
import { buildSanitizedDiagnosticsReport, sanitizeMirrorOrigin } from "../src/diagnostics.ts";
import { downloadBidsSubset, planBidsSubset } from "../src/jupyter/bids-subset.ts";
import { convertDicomInWorkspace, MAX_DICOM_INPUT_BYTES } from "../src/jupyter/dicom.ts";
import {
  commitDicomBidsImport,
  mergeParticipantsTsv,
  planDicomBidsImport,
  prepareDatasetDescription,
  scanDicomBidsSource,
} from "../src/jupyter/dicom-bids.ts";
import { rasVoxelToNativeIjk } from "../src/niivue/analysis.ts";
import { findToolDescriptor, TOOL_DESCRIPTORS } from "../src/tools/registry.ts";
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

// ---------------------------------------------------------------------------
// 11. Wave I: Two-way NiiVue IJK mapping, Webapp local pairings, new descriptors,
//     BIDS Derivatives Provenance, and Notebook cell-by-cell Git diff
// ---------------------------------------------------------------------------
{
  // 11a. rasVoxelToNativeIjk handles flipped-X orientation matching NiiVue's img2RASstart/step
  const flippedVol = {
    id: "v1",
    hdr: { dims: [3, 10, 12, 8] },
    dimsRAS: [3, 10, 12, 8],
    // X axis reversed: native i = 9 - rx; Y normal: j = ry; Z normal: k = rz
    img2RASstart: [9, 0, 0],
    img2RASstep: [-1, 10, 120],
  };
  assert.deepEqual(rasVoxelToNativeIjk(flippedVol, [2, 5, 3]), [7, 5, 3]);
  assert.deepEqual(rasVoxelToNativeIjk(flippedVol, [0, 0, 0]), [9, 0, 0]);
  assert.deepEqual(rasVoxelToNativeIjk(flippedVol, [9, 11, 7]), [0, 11, 7]);
  assert.equal(rasVoxelToNativeIjk({ id: "bad", hdr: { dims: [3, 0, 4, 4] } }, [0, 0, 0]), undefined);

  // 11b. Every WEBAPP_LOCAL_PAIRINGS entry resolves to a real webapp ID & real Boutiques descriptor
  const webappIds = new Set(BUNDLED_WEBAPPS.map((w) => w.id));
  const descriptorIds = new Set(TOOL_DESCRIPTORS.map((d) => d.id));
  assert.ok(TOOL_DESCRIPTORS.length >= 12, `Expected >= 12 descriptors, got ${TOOL_DESCRIPTORS.length}`);
  const pairingEntries = Object.entries(WEBAPP_LOCAL_PAIRINGS);
  assert.ok(pairingEntries.length >= 6, `Expected >= 6 webapp local pairings, got ${pairingEntries.length}`);
  for (const [webappId, pairings] of pairingEntries) {
    assert.ok(webappIds.has(webappId), `Pairing references unknown webappId: ${webappId}`);
    assert.ok(pairings.length >= 1);
    assert.deepEqual(localPairingsForWebapp(webappId), pairings);
    for (const p of pairings) {
      assert.ok(descriptorIds.has(p.descriptorId), `Pairing references unknown descriptorId: ${p.descriptorId}`);
    }
  }
  assert.deepEqual(localPairingsForWebapp("constructor"), [], "Inherited Object.prototype properties must not leak");
  assert.deepEqual(localPairingsForWebapp("toString"), [], "Inherited Object.prototype properties must not leak");

  // 11c. New Wave I3 arm64 Boutiques descriptors (fsl-fslmaths, ants-apply-transforms, pydeface)
  const fslmaths = findToolDescriptor("fsl-fslmaths");
  const antsApply = findToolDescriptor("ants-apply-transforms");
  const pydeface = findToolDescriptor("pydeface");
  assert.ok(fslmaths && antsApply && pydeface, "Wave I3 descriptors must be registered");

  assert.deepEqual(
    buildArgv(fslmaths, { input: "t1.nii.gz", threshold: 0.5, binarize: true, output: "out.nii.gz" }),
    ["fslmaths", "t1.nii.gz", "-thr", "0.5", "-bin", "out.nii.gz"],
  );
  assert.throws(
    () => buildArgv(fslmaths, { input: "../etc/passwd", threshold: 0.5, output: "out.nii.gz" }),
    /escapes|invalid|path|relative/i,
  );
  assert.deepEqual(
    resolveOutputs(fslmaths, { input: "t1.nii.gz", threshold: 0.5, binarize: true, output: "out.nii.gz" }).map((o) => o.path),
    ["out.nii.gz"],
  );

  assert.deepEqual(
    buildArgv(antsApply, {
      dim: 3,
      input: "mov.nii.gz",
      reference: "ref.nii.gz",
      transform1: "reg0GenericAffine.mat",
      interpolation: "Linear",
      output: "warped.nii.gz",
    }),
    [
      "antsApplyTransforms", "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz",
      "-o", "warped.nii.gz", "-t", "reg0GenericAffine.mat", "-n", "Linear",
    ],
  );
  assert.throws(
    () => buildArgv(antsApply, {
      dim: 3, input: "mov.nii.gz", reference: "ref.nii.gz", transform1: "x.mat",
      interpolation: "BogusInterp", output: "warped.nii.gz",
    }),
    /must be one of/i,
  );

  assert.deepEqual(
    buildArgv(pydeface, { input: "t1.nii.gz", output: "t1_defaced.nii.gz", force: true }),
    ["pydeface", "t1.nii.gz", "--outfile", "t1_defaced.nii.gz", "--force"],
  );
  assert.deepEqual(
    resolveOutputs(pydeface, { input: "t1.nii.gz", output: "t1_defaced.nii.gz", force: true }).map((o) => o.path),
    ["t1_defaced.nii.gz"],
  );

  // 11d. BIDS Derivatives Provenance bundle builder (pinned + unpinned draft + optional QC files)
  const draft = {
    schemaVersion: 1 as const,
    name: "Smooth & Stats",
    steps: [
      { stepId: "step-1", descriptorId: "niimath", values: { input: "t1.nii.gz", operations: "-s 2", output: "s.nii.gz" }, bindings: {} },
    ],
  };
  const pinnedBundle = buildBidsProvenanceBundle(
    {
      runId: "run-abc",
      name: "Smooth & Stats",
      startedAt: "2026-12-06T00:00:00.000Z",
      finishedAt: "2026-12-06T00:00:05.000Z",
      appVersion: "1.0.0",
      cvmfs: {
        initialized: true,
        mode: "online",
        repository: "neurodesk.ardc.edu.au",
        revision: 1234,
        rootCatalog: "abcdef123456",
        mirror: "https://cvmfs-brisbane.neurodesk.org",
        laggingMirrors: [],
      },
      pipelineDraft: draft,
      steps: [
        {
          stepId: "step-1",
          descriptorId: "fsl-fslstats",
          toolName: "fsl fslstats",
          image: "fsl",
          argv: ["fslstats", "s.nii.gz", "-M"],
          build: "fsl_6.0.7.24_20260101",
          source: "cvmfs",
          viaWasm: false,
          exitCode: 0,
          outputs: [],
          startedAt: "2026-12-06T00:00:01.000Z",
          finishedAt: "2026-12-06T00:00:04.000Z",
        },
      ],
    },
    { ratingsTsv: "path\trating\ns.nii.gz\tpass\n", reportHtml: "<html><body>QC</body></html>" },
  );
  assert.equal(pinnedBundle.pinned, true);
  assert.equal(pinnedBundle.folderSlug, "neurodesk-smooth-stats");
  const descJson = JSON.parse(pinnedBundle.files["dataset_description.json"]) as {
    BIDSVersion: string;
    DatasetType: string;
    GeneratedBy: { Name: string; Container?: { Type: string; Tag: string } }[];
  };
  assert.equal(descJson.BIDSVersion, "1.10.0");
  assert.equal(descJson.DatasetType, "derivative");
  assert.ok(descJson.GeneratedBy.some((g) => g.Container?.Tag === "fsl_6.0.7.24_20260101"));
  assert.ok(pinnedBundle.files[".neurodesk-pipeline.json"]);
  assert.ok(pinnedBundle.files["neurodesk_run_manifest.json"]);
  assert.ok(pinnedBundle.files[".bidsignore"].includes("neurodesk_run_manifest.json"));
  assert.ok(pinnedBundle.files["qc_ratings.tsv"]?.includes("pass"));
  assert.ok(pinnedBundle.files["qc_report.html"]?.includes("QC"));

  const unpinnedBundle = buildBidsProvenanceBundle({
    runId: "draft-1",
    name: "Unrun Draft",
    startedAt: "2026-12-06T00:00:00.000Z",
    finishedAt: "2026-12-06T00:00:00.000Z",
    appVersion: "1.0.0",
    cvmfs: { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
    pipelineDraft: draft,
    steps: [],
  });
  assert.equal(unpinnedBundle.pinned, false);

  // 11e. Notebook cell-by-cell Git diff (added, removed, modified, outputs-only, invalid JSON, >5MB cap)
  const enc = new TextEncoder();
  const nbOld = JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: [
      { id: "c1", cell_type: "markdown", metadata: {}, source: ["# Title\n"] },
      { id: "c2", cell_type: "code", metadata: {}, execution_count: 1, source: ["x = 1\n", "print(x)\n"], outputs: [{ output_type: "stream", text: ["1\n"] }] },
      { id: "c3", cell_type: "code", metadata: {}, execution_count: 2, source: ["old_cell()\n"], outputs: [] },
      { id: "c4", cell_type: "code", metadata: {}, execution_count: 3, source: ["same_code()\n"], outputs: [{ output_type: "stream", text: ["old\n"] }] },
    ],
  });
  const nbNew = JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: [
      { id: "c1", cell_type: "markdown", metadata: {}, source: ["# Title\n"] },
      { id: "c2", cell_type: "code", metadata: {}, execution_count: 1, source: ["x = 42\n", "print(x)\n"], outputs: [{ output_type: "stream", text: ["42\n"] }] },
      { id: "c4", cell_type: "code", metadata: {}, execution_count: 4, source: ["same_code()\n"], outputs: [{ output_type: "stream", text: ["new\n"] }] },
      { id: "c5", cell_type: "code", metadata: {}, execution_count: null, source: ["brand_new()\n"], outputs: [] },
    ],
  });
  const diffRes = diffNotebookBlobs(enc.encode(nbOld), enc.encode(nbNew));
  assert.equal(diffRes.ok, true);
  if (diffRes.ok) {
    assert.equal(diffRes.summary.added, 1);
    assert.equal(diffRes.summary.removed, 1);
    assert.equal(diffRes.summary.modified, 1);
    assert.equal(diffRes.summary.outputsOnly, 1);
    assert.equal(diffRes.summary.unchanged, 1);
    const c2Diff = diffRes.cells.find((c) => c.cellId === "c2");
    assert.equal(c2Diff?.status, "modified");
    assert.equal(c2Diff?.outputsChanged, true);
    assert.ok(c2Diff?.lines.some((l) => l === "-x = 1"));
    assert.ok(c2Diff?.lines.some((l) => l === "+x = 42"));
    const c4Diff = diffRes.cells.find((c) => c.cellId === "c4");
    assert.equal(c4Diff?.status, "modified");
    assert.equal(c4Diff?.lines.length, 0);
    assert.equal(c4Diff?.outputsChanged, true);
  }

  // Invalid JSON falls back cleanly with ok: false
  const badJson = diffNotebookBlobs(enc.encode("{not-json"), enc.encode(nbNew));
  assert.equal(badJson.ok, false);
  if (!badJson.ok) {
    assert.match(badJson.reason, /json|notebook|parse/i);
  }

  // Oversized notebook (> 5 MB) falls back cleanly without parsing
  const huge = new Uint8Array(MAX_NOTEBOOK_DIFF_BYTES + 16);
  const hugeDiff = diffNotebookBlobs(huge, enc.encode(nbNew));
  assert.equal(hugeDiff.ok, false);
  if (!hugeDiff.ok) {
    assert.match(hugeDiff.reason, /limit|exceed|MB/i);
  }

  // Many small changed cells (> MAX_RENDERED_CELLS) cap rendered cards while preserving summary
  const manyCells = Array.from({ length: MAX_RENDERED_CELLS + 25 }, (_, i) => ({
    id: `m-${i}`,
    cell_type: "code",
    metadata: {},
    execution_count: null,
    source: [`val = ${i}\n`],
    outputs: [],
  }));
  const manyDiff = diffNotebookBlobs(
    undefined,
    enc.encode(JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: manyCells })),
  );
  assert.equal(manyDiff.ok, true);
  if (manyDiff.ok) {
    assert.equal(manyDiff.summary.added, MAX_RENDERED_CELLS + 25);
    assert.equal(manyDiff.cells.length, MAX_RENDERED_CELLS);
    assert.equal(manyDiff.truncated, true);
  }

  // Huge single cell (> 64 KiB) short-circuits diffLines and reports truncation
  const bigCellNb = JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: [{ id: "big", cell_type: "code", metadata: {}, execution_count: null, source: ["x = 1\n".repeat(15000)], outputs: [] }],
  });
  const bigDiff = diffNotebookBlobs(undefined, enc.encode(bigCellNb));
  assert.equal(bigDiff.ok, true);
  if (bigDiff.ok) {
    assert.equal(bigDiff.truncated, true);
    assert.equal(bigDiff.cells[0]?.truncated, true);
  }

  // 11f. Atomic collision-free memory bundle export & memory-only sidecar isolation
  const wsAtom = new Workspace(new LocalMemoryFs());
  const b1 = wsAtom.commitUniqueMemoryBundleDir("derivatives", "neurodesk-demo", new Map([["a.json", enc.encode("1")]]));
  const b2 = wsAtom.commitUniqueMemoryBundleDir("derivatives", "neurodesk-demo", new Map([["a.json", enc.encode("2")]]));
  assert.notEqual(b1.dirPath, b2.dirPath, "Back-to-back bundle exports must allocate distinct directories");
  assert.equal(new TextDecoder().decode(await wsAtom.read(`${b1.dirPath}/a.json`)), "1");
  assert.equal(new TextDecoder().decode(await wsAtom.read(`${b2.dirPath}/a.json`)), "2");
  wsAtom.folders.set("derivatives", {} as never);
  assert.throws(
    () => wsAtom.commitUniqueMemoryBundleDir("derivatives", "neurodesk-demo", new Map([["a.json", enc.encode("3")]])),
    /mounted host folder/i,
  );
  wsAtom.folders.set(".neurodesk-niivue", {} as never);
  assert.throws(
    () => wsAtom.writeMemoryOnlyFile(".neurodesk-niivue/test.json", enc.encode("{}")),
    /mounted host folder/i,
  );
  assert.throws(
    () => wsAtom.removeMemoryOnlyFile(".neurodesk-niivue/test.json"),
    /mounted host folder/i,
  );

  // 11g. Batch provenance context matching (dataset switch, glob/deriv/skipExisting/mode change)
  const batchSnap = {
    runId: "batch-a",
    name: "Smooth & Stats",
    startedAt: "2026-12-06T00:00:00.000Z",
    finishedAt: "2026-12-06T00:00:05.000Z",
    appVersion: "1.0.0",
    cvmfs: { initialized: false, mode: "not-initialized" as const, repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
    pipelineDraft: draft,
    runMode: "batch" as const,
    batchConfig: { root: "dsA", glob: "sub-*/anat/*_T1w.nii.gz", derivativesRoot: "derivatives/smooth", skipExisting: true },
    steps: [],
    batchOutcomes: [{ itemId: "sub-01", inputPath: "dsA/sub-01/anat/sub-01_T1w.nii.gz", status: "done" as const, outputs: [] }],
  };
  assert.equal(
    provenanceMatchesContext(batchSnap, {
      draft,
      runMode: "batch",
      batchConfig: { root: "dsA", glob: "sub-*/anat/*_T1w.nii.gz", derivativesRoot: "derivatives/smooth", skipExisting: true },
    }),
    true,
    "Identical draft + batch config must match",
  );
  assert.equal(
    provenanceMatchesContext(batchSnap, {
      draft,
      runMode: "batch",
      batchConfig: { root: "dsB", glob: "sub-*/anat/*_T1w.nii.gz", derivativesRoot: "derivatives/smooth", skipExisting: true },
    }),
    false,
    "Switching batch dataset from dsA to dsB MUST invalidate previous batch provenance",
  );
  assert.equal(
    provenanceMatchesContext(batchSnap, { draft, runMode: "single" }),
    false,
    "Switching from batch mode to single mode MUST invalidate batch provenance",
  );
  assert.equal(
    provenanceMatchesContext(batchSnap, {
      draft,
      runMode: "batch",
      batchConfig: { root: "dsA", glob: "sub-*/anat/*_T2w.nii.gz", derivativesRoot: "derivatives/smooth", skipExisting: true },
    }),
    false,
    "Changing batch glob MUST invalidate previous batch provenance",
  );

  // 11h. Bounded raw git diff: >512 KiB working-tree read & <512 KiB 50k-line full rewrite stay sub-second
  const bigRawA = new Uint8Array(MAX_RAW_DIFF_BYTES + 128).fill(65);
  const bigRawB = new Uint8Array(MAX_RAW_DIFF_BYTES + 128).fill(66);
  const bigRawPatch = formatPatch("huge.ipynb", bigRawA, bigRawB);
  assert.match(bigRawPatch, /raw diff skipped/i);
  assert.match(bigRawPatch, /512 KiB/);

  // 50,000-line full rewrite under 512 KiB must hit edit-distance/timeout budget quickly (< 1s)
  const lines50kA = enc.encode("a\n".repeat(50_000));
  const lines50kB = enc.encode("b\n".repeat(50_000));
  assert.ok(lines50kA.byteLength < MAX_RAW_DIFF_BYTES && lines50kB.byteLength < MAX_RAW_DIFF_BYTES);
  const t0 = performance.now();
  const rewritePatch = formatPatch("rewrite.csv", lines50kA, lines50kB);
  const elapsedMs = performance.now() - t0;
  assert.match(rewritePatch, /edit-distance budget/i);
  assert.ok(elapsedMs < 1000, `50k-line raw diff took too long: ${elapsedMs.toFixed(1)} ms`);

  // Real working-tree `git diff` (both single-file AND general plain `git diff`) uses bounded
  // stat/readRange (never full read()) on >512 KiB files AND reports empty diff for clean >512 KiB files.
  const wsGit = new Workspace(new LocalMemoryFs());
  let fullReadCalledOnBig = false;
  const origRead = wsGit.read.bind(wsGit);
  wsGit.read = async (p: string) => {
    if (p === "huge.ipynb" || p === "clean_big.ipynb") fullReadCalledOnBig = true;
    return origRead(p);
  };
  let gitDiffOut = "";
  const gitOpts = { workspace: wsGit, cwd: "/data", stdout: (t: string) => { gitDiffOut += t; }, stderr: () => {} };
  assert.equal(await runGit(["init"], gitOpts), 0);
  await wsGit.write("huge.ipynb", enc.encode('{"cells":[]}\n'));
  const cleanBigBytes = new Uint8Array(MAX_RAW_DIFF_BYTES + 4096).fill(121);
  await wsGit.write("clean_big.ipynb", cleanBigBytes);
  assert.equal(await runGit(["add", "huge.ipynb", "clean_big.ipynb"], gitOpts), 0);
  assert.equal(await runGit(["commit", "-m", "init"], gitOpts), 0);

  // Clean committed >512 KiB file must emit empty diff on working, single-file, and cached diff!
  fullReadCalledOnBig = false;
  gitDiffOut = "";
  assert.equal(await runGit(["diff", "--", "clean_big.ipynb"], gitOpts), 0);
  assert.equal(gitDiffOut, "", "Clean >512 KiB file must not emit a working diff header");
  assert.equal(fullReadCalledOnBig, false, "Clean >512 KiB working diff must not call full read()");
  gitDiffOut = "";
  assert.equal(await runGit(["diff", "--cached", "--", "clean_big.ipynb"], gitOpts), 0);
  assert.equal(gitDiffOut, "", "Clean >512 KiB file must not emit a cached diff header");

  // Modified >512 KiB file: BOTH single-file AND plain `git diff` skip without full read()!
  await wsGit.write("huge.ipynb", new Uint8Array(MAX_RAW_DIFF_BYTES + 4096).fill(120));
  gitDiffOut = "";
  fullReadCalledOnBig = false;
  assert.equal(await runGit(["diff", "--", "huge.ipynb"], gitOpts), 0);
  assert.equal(fullReadCalledOnBig, false, "Single-file working-tree git diff must use bounded readRange, not full read()");
  assert.match(gitDiffOut, /raw diff skipped/i);
  assert.match(gitDiffOut, /512 KiB/);

  gitDiffOut = "";
  fullReadCalledOnBig = false;
  assert.equal(await runGit(["diff"], gitOpts), 0);
  assert.equal(fullReadCalledOnBig, false, "Plain working-tree git diff must NOT call full read() on >512 KiB files");
  assert.match(gitDiffOut, /huge\.ipynb/);
  assert.match(gitDiffOut, /raw diff skipped/i);
  assert.ok(!gitDiffOut.includes("clean_big.ipynb"), "Clean >512 KiB file must not appear in plain git diff");

  // File replaced by directory must report deletion in both working and cached diff
  await wsGit.write("report.ipynb", enc.encode('{"cells":[]}\n'));
  assert.equal(await runGit(["add", "report.ipynb"], gitOpts), 0);
  assert.equal(await runGit(["commit", "-m", "add report"], gitOpts), 0);
  await wsGit.remove("report.ipynb");
  await wsGit.mkdir("report.ipynb");
  await wsGit.write("report.ipynb/notes.txt", enc.encode("nested\n"));
  gitDiffOut = "";
  assert.equal(await runGit(["diff", "--", "report.ipynb"], gitOpts), 0);
  assert.match(gitDiffOut, /diff --git a\/report\.ipynb b\/report\.ipynb/, "File replaced by dir must report deletion in working diff");
  assert.match(gitDiffOut, /\+\+\+ \/dev\/null/);
  assert.equal(await runGit(["rm", "--cached", "report.ipynb"], gitOpts), 0);
  assert.equal(await runGit(["add", "report.ipynb/notes.txt"], gitOpts), 0);
  gitDiffOut = "";
  assert.equal(await runGit(["diff", "--cached"], gitOpts), 0);
  assert.match(gitDiffOut, /diff --git a\/report\.ipynb b\/report\.ipynb/, "Staged file-to-dir replacement must report deletion of parent blob");
  assert.match(gitDiffOut, /diff --git a\/report\.ipynb\/notes\.txt b\/report\.ipynb\/notes\.txt/);

  // 11i. Whole-notebook time budget: 60 adversarial 3,200-line rewritten cells finish in < 1.5s
  const advOldCells = Array.from({ length: 60 }, (_, i) => ({
    id: `adv-${i}`,
    cell_type: "code",
    metadata: {},
    execution_count: null,
    source: [`a${i}\n`.repeat(3200)],
    outputs: [],
  }));
  const advNewCells = Array.from({ length: 60 }, (_, i) => ({
    id: `adv-${i}`,
    cell_type: "code",
    metadata: {},
    execution_count: null,
    source: [`b${i}\n`.repeat(3200)],
    outputs: [],
  }));
  const nbAdvOld = enc.encode(JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: advOldCells }));
  const nbAdvNew = enc.encode(JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: advNewCells }));
  const tNb0 = performance.now();
  const advRes = diffNotebookBlobs(nbAdvOld, nbAdvNew);
  const nbElapsedMs = performance.now() - tNb0;
  assert.equal(advRes.ok, true);
  if (advRes.ok) {
    assert.equal(advRes.summary.modified, 60);
    assert.equal(advRes.truncated, true);
  }
  assert.ok(nbElapsedMs < 1500, `60-cell adversarial notebook diff took too long: ${nbElapsedMs.toFixed(1)} ms`);
}
console.log("Verified Wave I: NiiVue IJK mapping, Webapp pairings, 3 new arm64 descriptors, BIDS provenance, and notebook cell diff.");

// --- 12. Wave J unit tests (Streaming SHA-1 Git diff, Shared Diagnostics, BIDS-Subset, DICOM->BIDS, QC/EEG/ROI loops) ---
{
  const enc = new TextEncoder();

  // 12a. FIPS-180-4 StreamingSha1 vectors + Git blob streaming hash + zero-readBlob working-tree diff
  const hEmpty = new StreamingSha1().digestHex();
  assert.equal(hEmpty, "da39a3ee5e6b4b0d3255bfef95601890afd80709");

  const hAbc = new StreamingSha1();
  hAbc.update(enc.encode("abc"));
  assert.equal(hAbc.digestHex(), "a9993e364706816aba3e25717850c26c9cd0d89d");

  const hMillion = new StreamingSha1();
  const blockA = new Uint8Array(100_000).fill(97); // 'a'
  for (let i = 0; i < 10; i++) hMillion.update(blockA);
  assert.equal(hMillion.digestHex(), "34aa973cd4c4daa4f61eeb2bdbad27316534016f");

  const sampleBlob = new Uint8Array(700_000);
  for (let i = 0; i < sampleBlob.length; i++) sampleBlob[i] = (i * 31) & 0xff;
  const directOid = hashGitBlobBytes(sampleBlob);
  const streamedOid = await hashGitBlobStream(
    sampleBlob.byteLength,
    async (offset, length) => sampleBlob.subarray(offset, offset + length),
    { chunkBytes: 131_072 },
  );
  assert.equal(streamedOid, directOid, "Streamed Git blob SHA-1 must exactly match one-shot Git blob SHA-1");

  // Same-size modified oversized file must be detected by streaming SHA-1 without full read()!
  const wsJ4 = new Workspace(new LocalMemoryFs());
  let fullReadHit = false;
  const origJ4Read = wsJ4.read.bind(wsJ4);
  wsJ4.read = async (p: string) => {
    if (p === "same_size_big.bin") fullReadHit = true;
    return origJ4Read(p);
  };
  let j4Out = "";
  const j4Opts = { workspace: wsJ4, cwd: "/data", stdout: (t: string) => { j4Out += t; }, stderr: () => {} };
  assert.equal(await runGit(["init"], j4Opts), 0);
  const bigA = new Uint8Array(MAX_RAW_DIFF_BYTES + 8192).fill(65);
  await wsJ4.write("same_size_big.bin", bigA);
  assert.equal(await runGit(["add", "same_size_big.bin"], j4Opts), 0);
  assert.equal(await runGit(["commit", "-m", "bigA"], j4Opts), 0);
  // Flip one byte at the very end while keeping exact byte length identical
  const bigB = new Uint8Array(bigA);
  bigB[bigB.length - 1] = 66;
  await wsJ4.write("same_size_big.bin", bigB);
  fullReadHit = false;
  j4Out = "";
  assert.equal(await runGit(["diff"], j4Opts), 0);
  assert.equal(fullReadHit, false, "Same-size >512 KiB working-tree diff must hash via readRange, not full read()");
  assert.match(j4Out, /same_size_big\.bin/);
  assert.match(j4Out, /raw diff skipped/i);

  // 12b. Shared observational System Diagnostics key parity & origin sanitization across all 3 views
  assert.equal(
    sanitizeMirrorOrigin("https://alice:s3cr3t@mirror.example.org:8443/cvmfs/neurodesk?token=abc#frag"),
    "https://mirror.example.org:8443",
  );
  assert.equal(sanitizeMirrorOrigin("file:///etc/passwd"), null);
  const diagReports = (["jupyter", "containers", "vscode"] as const).map((view) =>
    buildSanitizedDiagnosticsReport({
      view,
      appVersion: "1.0.0",
      crossOriginIsolated: true,
      sharedArrayBuffer: true,
      hardwareConcurrency: 4,
      webgpu: { status: "unavailable" },
      cvmfs: {
        initialized: true,
        mode: "online",
        repository: "neurodesk.ardc.edu.au",
        revision: 42,
        rootCatalog: "abc123",
        mirror: "https://user:pw@stratum1.example.org/cvmfs/secret?k=1",
        laggingMirrors: [{ mirror: "https://u:p@lag.example.org/x?y=2", revision: 40 }],
      },
      storage: {
        opfsState: "disabled",
        persistEnabled: false,
        opfsFiles: 0,
        opfsBytes: 0,
        cvmfsObjects: 10,
        cvmfsBytes: 4096,
        cvmfsBudgetPreset: "auto",
        archiveRangeEntries: 0,
        mlCacheEntries: 1,
        mlCacheBytes: 1024,
        mlCacheUnknownSizeEntries: 0,
        assetCacheEntries: 12,
        assetCacheBytes: 24576,
      },
    }),
  );
  const baseKeys = Object.keys(diagReports[0]).sort().join(",");
  for (const rep of diagReports) {
    assert.equal(Object.keys(rep).sort().join(","), baseKeys, "All 3 views must share identical diagnostics keys");
    assert.equal(rep.cvmfs.mirror, "https://stratum1.example.org");
    assert.equal(rep.cvmfs.laggingMirrors[0].mirror, "https://lag.example.org");
    assert.equal(rep.caches.assetCacheEntries, 12);
    assert.equal(rep.caches.assetCacheBytes, 24576);
  }

  // 12c. BIDS-Subset Planner & Host Batch Downloader
  const listingItems = [
    { relPath: "dataset_description.json", remoteKey: "dataset_description.json", size: 40 },
    { relPath: "participants.tsv", remoteKey: "participants.tsv", size: 25 },
    { relPath: "task-rest_bold.json", remoteKey: "task-rest_bold.json", size: 30 },
    { relPath: "sub-01/sub-01_scans.tsv", remoteKey: "sub-01/sub-01_scans.tsv", size: 20 },
    { relPath: "sub-01/anat/sub-01_T1w.nii.gz", remoteKey: "sub-01/anat/sub-01_T1w.nii.gz", size: 100, subject: "sub-01", modality: "anat" },
    { relPath: "sub-01/anat/sub-01_T1w.json", remoteKey: "sub-01/anat/sub-01_T1w.json", size: 35, subject: "sub-01", modality: "anat" },
    { relPath: "sub-01/func/sub-01_task-rest_bold.nii.gz", remoteKey: "sub-01/func/sub-01_task-rest_bold.nii.gz", size: 120, subject: "sub-01", modality: "func" },
    { relPath: "sub-01/func/sub-01_task-rest_events.tsv", remoteKey: "sub-01/func/sub-01_task-rest_events.tsv", size: 18, subject: "sub-01", modality: "func" },
    { relPath: "sub-02/anat/sub-02_T1w.nii.gz", remoteKey: "sub-02/anat/sub-02_T1w.nii.gz", size: 100, subject: "sub-02", modality: "anat" },
    { relPath: "derivatives/fmriprep/sub-01_desc-preproc_bold.nii.gz", remoteKey: "derivatives/fmriprep/sub-01_desc-preproc_bold.nii.gz", size: 500 },
  ];
  const truncPlan = planBidsSubset(listingItems, true, { subjects: ["sub-01"] });
  assert.equal(truncPlan.truncatedBlocked, true, "Truncated listing must block subset download");

  const funcPlan = planBidsSubset(listingItems, false, { subjects: ["sub-01"], modalities: ["func"] });
  const plannedPaths = funcPlan.items.map((i) => i.relPath);
  assert.ok(plannedPaths.includes("dataset_description.json"));
  assert.ok(plannedPaths.includes("participants.tsv"));
  assert.ok(plannedPaths.includes("task-rest_bold.json"), "Inherited root task-rest_bold.json must be included");
  assert.ok(plannedPaths.includes("sub-01/sub-01_scans.tsv"), "Subject scans.tsv must be included");
  assert.ok(plannedPaths.includes("sub-01/func/sub-01_task-rest_bold.nii.gz"));
  assert.ok(plannedPaths.includes("sub-01/func/sub-01_task-rest_events.tsv"));
  assert.ok(!plannedPaths.some((p) => p.startsWith("derivatives/")), "derivatives/ excluded by default");
  assert.ok(!plannedPaths.some((p) => p.startsWith("sub-02/")), "Unmatched sub-02 excluded");

  const wsBids = new Workspace(new LocalMemoryFs());
  await wsBids.write("ds000001/participants.tsv", new Uint8Array(25).fill(80)); // exact size -> skip!
  const mockFetcher: typeof fetch = async (input) => {
    const u = String(input);
    if (u.endsWith("sub-01_scans.tsv")) {
      return new Response("forbidden", { status: 403 });
    }
    const body = new Uint8Array(u.endsWith(".nii.gz") ? 120 : 30).fill(66);
    return new Response(body, { status: 200, headers: { "content-length": String(body.byteLength) } });
  };
  await assert.rejects(
    downloadBidsSubset(wsBids, {
      source: "openneuro",
      datasetId: "ds000001",
      destRoot: "ds000001",
      files: funcPlan.items,
      truncated: true,
    }, { fetcher: mockFetcher }),
    /truncated/i,
  );
  const dlRes = await downloadBidsSubset(wsBids, {
    source: "openneuro",
    datasetId: "ds000001",
    destRoot: "ds000001",
    files: funcPlan.items,
    truncated: false,
    budgetBytes: 1024 * 1024,
  }, { fetcher: mockFetcher });
  assert.ok(dlRes.skipped.includes("ds000001/participants.tsv"), "Exact-size existing file must be skipped");
  assert.equal(dlRes.failed.length, 1, "Single HTTP 403 must be isolated without aborting remaining files");
  assert.equal(dlRes.failed[0].relPath, "sub-01/sub-01_scans.tsv");
  assert.ok(dlRes.downloaded.includes("ds000001/sub-01/func/sub-01_task-rest_bold.nii.gz"));

  // Sol #1 regression: monotonic shared receive budget across concurrent workers & failed files + Opus #2/#3 key traversal isolation
  const wsBudget = new Workspace(new LocalMemoryFs());
  const budgetRes = await downloadBidsSubset(
    wsBudget,
    {
      source: "openneuro",
      datasetId: "ds000001",
      destRoot: "ds000001",
      truncated: false,
      budgetBytes: 1024,
      concurrency: 3,
      files: [
        { relPath: "a.bin", remoteKey: "a.bin", size: 512 },
        { relPath: "b.bin", remoteKey: "b.bin", size: 512 },
        { relPath: "c.bin", remoteKey: "c.bin", size: 512 },
        { relPath: "d.bin", remoteKey: "d.bin", size: 512 },
      ],
    },
    {
      fetcher: async () =>
        new Response(
          new ReadableStream({
            start(ctl) {
              ctl.enqueue(new Uint8Array(512).fill(7));
              ctl.close();
            },
          }),
          { status: 200 },
        ),
    },
  );
  assert.equal(budgetRes.budgetExceeded, true, "Shared 1024-byte budget must stop a 4x512 batch");
  assert.ok(budgetRes.downloaded.length <= 2, `At most 2 x 512B files fit in 1024B budget, got ${budgetRes.downloaded.length}`);

  const wsTrav = new Workspace(new LocalMemoryFs());
  const travRes = await downloadBidsSubset(
    wsTrav,
    {
      source: "openneuro",
      datasetId: "ds000001",
      destRoot: "ds000001",
      truncated: false,
      files: [
        { relPath: "evil.txt", remoteKey: "../../other-bucket/secret.txt", size: 10 },
        { relPath: "ok.txt", remoteKey: "ok.txt", size: 4 },
      ],
    },
    {
      fetcher: async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    },
  );
  assert.equal(travRes.failed.length, 1, "Traversal remoteKey must fail inside per-file isolation");
  assert.match(travRes.failed[0].error, /Invalid S3 object key/i);
  assert.deepEqual(travRes.downloaded, ["ds000001/ok.txt"]);

  // Sol #2 regression: bounded DICOM read must reject >512 MiB BEFORE calling workspace.read()
  const wsBigDcm = new Workspace(new LocalMemoryFs());
  let dcmFullReadCalled = false;
  wsBigDcm.stat = async () => ({ type: "file", size: MAX_DICOM_INPUT_BYTES + 1024, mtimeMs: 0 });
  wsBigDcm.read = async () => {
    dcmFullReadCalled = true;
    return new Uint8Array(0);
  };
  await assert.rejects(convertDicomInWorkspace(wsBigDcm, "huge.dcm"), /exceeds maximum size/i);
  assert.equal(dcmFullReadCalled, false, "convertDicomInWorkspace must never call full workspace.read() past cap");

  // 12d. Guided DICOM -> BIDS planner, BOM+CRLF participants.tsv merge, truncation, and atomic commit
  const wsDicom = new Workspace(new LocalMemoryFs());
  await wsDicom.write("raw/001_t1.nii.gz", enc.encode("T1W-BYTES"));
  await wsDicom.write("raw/001_t1.json", enc.encode(JSON.stringify({ SeriesNumber: 1, SeriesDescription: "MPRAGE_T1w" })));
  await wsDicom.write("raw/002_bold_a.nii.gz", enc.encode("BOLD-A"));
  await wsDicom.write("raw/002_bold_a.json", enc.encode(JSON.stringify({ SeriesNumber: 2, SeriesDescription: "ep2d_bold_rest" })));
  await wsDicom.write("raw/003_bold_b.nii.gz", enc.encode("BOLD-B"));
  await wsDicom.write("raw/003_bold_b.json", enc.encode(JSON.stringify({ SeriesNumber: 3, SeriesDescription: "ep2d_bold_rest" })));
  await wsDicom.write("raw/004_scout.nii.gz", enc.encode("SCOUT"));
  await wsDicom.write("raw/004_scout.json", enc.encode(JSON.stringify({ SeriesNumber: 4, ImageType: ["DERIVED", "LOCALIZER"], SeriesDescription: "AAHead_Scout" })));

  const scanRes = await scanDicomBidsSource(wsDicom, "raw");
  assert.equal(scanRes.truncated, false);
  const scanned = scanRes.series;
  assert.equal(scanned.length, 4);
  const scoutSeries = scanned.find((s) => s.niftiPath.endsWith("004_scout.nii.gz"))!;
  assert.equal(scoutSeries.derivedOrScout, true, "DERIVED/LOCALIZER must default-exclude");

  // Truncated scan must block commit (Sol #6 / Opus #8)
  const truncScan = await scanDicomBidsSource(wsDicom, "raw", 2);
  assert.equal(truncScan.truncated, true, "Exceeding maxFiles must report truncated=true");
  await assert.rejects(
    commitDicomBidsImport(
      wsDicom,
      {
        sourceDir: "raw",
        datasetDir: "study_trunc",
        subject: "sub-01",
        series: truncScan.series.map((s) => ({
          id: s.id,
          include: true,
          datatype: s.suggestedDatatype,
          suffix: s.suggestedSuffix,
          task: "rest",
        })),
      },
      { maxScanFiles: 2 },
    ),
    /scan limit/i,
  );

  // Missing task on bold & non-integer run must fail validation
  const badBoldPlan = planDicomBidsImport(scanned, {
    sourceDir: "raw",
    datasetDir: "study1",
    subject: "sub-01",
    series: scanned.map((s) => ({
      id: s.id,
      include: !s.derivedOrScout,
      datatype: s.suggestedDatatype,
      suffix: s.suggestedSuffix,
      task: undefined,
      run: s.suggestedDatatype === "anat" ? "abc" : undefined,
    })),
  });
  assert.equal(badBoldPlan.valid, false);
  assert.ok(badBoldPlan.errors.some((e) => /requires a task/i.test(e.message)));
  assert.ok(badBoldPlan.errors.some((e) => /must be an integer/i.test(e.message)));

  // Repeated bold series without explicit run auto-assigns run-01 / run-02
  const goodConfig = {
    sourceDir: "raw",
    datasetDir: "study1",
    datasetName: "Unit Study",
    subject: "sub-01",
    session: "01",
    series: scanned.map((s) => ({
      id: s.id,
      include: !s.derivedOrScout,
      datatype: s.suggestedDatatype,
      suffix: s.suggestedSuffix,
      task: s.suggestedDatatype === "func" ? "rest" : undefined,
    })),
  };
  // Pre-seed BOM + CRLF participants.tsv to verify commitDicomBidsImport preserves BOM end-to-end (Sol #7)
  await wsDicom.write("study1/participants.tsv", enc.encode("\uFEFFparticipant_id\tage\r\nsub-00\t31\r\n"));
  const commitRes = await commitDicomBidsImport(wsDicom, goodConfig);
  assert.equal(commitRes.subjectId, "sub-01");
  assert.equal(commitRes.sessionId, "ses-01");
  assert.equal(commitRes.createdDatasetDescription, true);
  assert.ok(commitRes.writtenFiles.includes("study1/sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz"));
  assert.ok(commitRes.writtenFiles.includes("study1/sub-01/ses-01/func/sub-01_ses-01_task-rest_run-01_bold.nii.gz"));
  assert.ok(commitRes.writtenFiles.includes("study1/sub-01/ses-01/func/sub-01_ses-01_task-rest_run-02_bold.nii.gz"));
  const committedPartBytes = wsDicom.memory.readFile("/study1/participants.tsv");
  assert.equal(committedPartBytes[0], 0xef, "Committed participants.tsv must preserve UTF-8 BOM byte 0");
  assert.equal(committedPartBytes[1], 0xbb, "Committed participants.tsv must preserve UTF-8 BOM byte 1");
  assert.equal(committedPartBytes[2], 0xbf, "Committed participants.tsv must preserve UTF-8 BOM byte 2");
  const committedPartText = new TextDecoder("utf-8", { ignoreBOM: true }).decode(committedPartBytes);
  assert.equal(committedPartText, "\uFEFFparticipant_id\tage\r\nsub-00\t31\r\nsub-01\tn/a\r\n");

  const boldJson = JSON.parse(wsDicom.memory.readText("/study1/sub-01/ses-01/func/sub-01_ses-01_task-rest_run-01_bold.json"));
  assert.equal(boldJson.TaskName, "rest", "Committed bold JSON sidecar must inject TaskName");
  const srcBoldJson = JSON.parse(wsDicom.memory.readText("/raw/002_bold_a.json"));
  assert.equal(srcBoldJson.TaskName, undefined, "Source sidecar must not be mutated");

  // BOM + CRLF + extra columns participants.tsv merge
  const bomTsv = "\uFEFFparticipant_id\tage\tsex\r\nsub-01\t29\tF\r\n";
  const merged = mergeParticipantsTsv(bomTsv, "sub-02");
  assert.equal(merged.changed, true);
  assert.equal(merged.content, "\uFEFFparticipant_id\tage\tsex\r\nsub-01\t29\tF\r\nsub-02\tn/a\tn/a\r\n");
  assert.equal(mergeParticipantsTsv(merged.content, "sub-02").changed, false);
  assert.throws(() => mergeParticipantsTsv("id\tage\n1\t20\n", "sub-01"), /participant_id/);
  assert.throws(() => prepareDatasetDescription("{bad json", "X"), /invalid JSON/i);

  // 12e. Bijective spreadsheet-safe QC TSV round-trip (Sol #4 / Opus #1), CSP-hardened QC report, provenance qcRoot, and EEG notebook (Sol #2/#3/#4/#5)
  assert.equal(escapeSpreadsheetTsvField("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(escapeSpreadsheetTsvField("'=literal"), "''=literal");
  assert.equal(unescapeSpreadsheetTsvField("''=literal"), "'=literal");
  assert.equal(unescapeSpreadsheetTsvField(escapeSpreadsheetTsvField("'=literal")), "'=literal");
  assert.equal(unescapeSpreadsheetTsvField(escapeSpreadsheetTsvField("'normal")), "'normal");
  assert.equal(escapeSpreadsheetTsvField("+1+2"), "'+1+2");
  assert.equal(unescapeSpreadsheetTsvField(escapeSpreadsheetTsvField("- mild motion")), "- mild motion");
  assert.equal(unescapeSpreadsheetTsvField(escapeSpreadsheetTsvField("=SUM(A1:A2)")), "=SUM(A1:A2)");
  assert.equal(escapeTsvField("@eaDir/scan.nii.gz"), "@eaDir/scan.nii.gz", "Join-key paths must not get spreadsheet prefix");
  const safeQcHtml = buildQcReportHtmlFromTsv(
    "study1",
    `file\tsubject\trating\tnote\tdims\tvoxel_mm\ttsv_format\nstudy1/sub-01_T1w.nii.gz\tsub-01\tfail\t${escapeSpreadsheetTsvField("- mild <script>alert(1)</script>")}\t8x8x8\t2x2x2\tspreadsheet-v1\n`,
  );
  assert.match(safeQcHtml, /Content-Security-Policy/);
  assert.ok(!safeQcHtml.includes("<script>alert(1)</script>"), "HTML report must escape raw script tags");
  assert.ok(safeQcHtml.includes("- mild &lt;script&gt;alert(1)&lt;/script&gt;"), "HTML report must unescape spreadsheet quote cleanly");
  assert.ok(!safeQcHtml.includes("'- mild"), "HTML report must not show spurious leading quote");
  // Legacy TSV (no tsv_format marker) must preserve literal leading apostrophe verbatim (Sol R3 #3)
  const legacyQcHtml = buildQcReportHtmlFromTsv(
    "study1",
    "file\tsubject\trating\tnote\tdims\tvoxel_mm\nstudy1/sub-01_T1w.nii.gz\tsub-01\twarn\t'=literal\t8x8x8\t2x2x2\n",
  );
  assert.ok(legacyQcHtml.includes("&#39;=literal"), "Legacy TSV without tsv_format must not strip leading apostrophe");

  const provWithQc = buildBidsProvenanceBundle(
    {
      runId: "r-qc",
      name: "qc_pipe",
      startedAt: "2026-12-07T00:00:00Z",
      finishedAt: "2026-12-07T00:01:00Z",
      appVersion: "1.0.0",
      cvmfs: { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
      pipelineDraft: { schemaVersion: 1, name: "qc_pipe", steps: [] },
      steps: [],
    },
    { qcRoot: "study1", ratingsTsv: "file\trating\n", reportHtml: safeQcHtml },
  );
  const provManifest = JSON.parse(provWithQc.files["neurodesk_run_manifest.json"]);
  assert.equal(provManifest.qcRoot, "study1");
  assert.ok("qc_ratings.tsv" in provWithQc.files);
  assert.ok("qc_report.html" in provWithQc.files);

  const adversarialCh = '"); import os; os.system("echo pwned") #';
  const eegNb = buildEegAnalysisNotebook({
    recordingPath: 'bids/sub-01/eeg/sub-01_eeg.vhdr',
    format: "BrainVision",
    montage: "bipolar",
    startSec: 2,
    windowSec: 5,
    highPassHz: 1,
    lowPassHz: 40,
    notchHz: 50,
    demean: true,
    channels: ["Fp1-F7", adversarialCh],
    derivations: [
      { label: "Fp1-F7", kind: "bipolar", primary: "Fp1", secondary: "F7" },
      { label: adversarialCh, kind: "raw", primary: adversarialCh },
    ],
    psdChannel: "Fp1-F7",
  });
  const nbJson = JSON.stringify(eegNb);
  const cell1Src = ((eegNb.cells[1] as { source: string[] }).source).join("");
  assert.ok(cell1Src.includes("CFG = json.loads("), "EEG notebook must load config strictly via json.loads");
  assert.ok(!cell1Src.includes('import os; os.system("echo pwned")'), "Unescaped adversarial payload must never appear verbatim in Python code");
  assert.ok(!cell1Src.includes("np.fromfile("), "BrainVision reader must use bounded seek/read, never full np.fromfile()");
  assert.ok(cell1Src.includes("voltage_scale_to_uv("), "Both EDF/BDF and BrainVision readers must convert voltage units to uV");
  // Verify generated Python voltage_scale_to_uv() matches TypeScript voltageScaleToUv() across all aliases (Sol R4)
  const fnMatch = /def voltage_scale_to_uv\(unit\):[\s\S]*?\n\ndef /.exec(cell1Src);
  assert.ok(fnMatch, "Generated notebook must define voltage_scale_to_uv(unit)");
  const pyUnits = ["", "V", "volt", "volts", "mV", "millivolt", "millivolts", "uV", "µV", "μV", "microvolt", "microvolts", "nV", "nanovolt", "nanovolts", "degC"];
  const pyOut = execFileSync(
    "python3",
    [
      "-c",
      `${fnMatch[0].replace(/\n\ndef $/, "")}\nimport json, sys\nprint(json.dumps([voltage_scale_to_uv(u) for u in json.loads(sys.argv[1])]))`,
      JSON.stringify(pyUnits),
    ],
    { encoding: "utf-8" },
  );
  const pyScales = JSON.parse(pyOut) as number[];
  pyUnits.forEach((u, idx) => {
    const expected = voltageScaleToUv(u) ?? 1;
    assert.equal(pyScales[idx], expected, `voltage_scale_to_uv(${JSON.stringify(u)}) must equal ${expected}`);
  });
  assert.ok(cell1Src.includes("kind == 'bipolar'") && cell1Src.includes("x - raw_traces[s_ch]"), "EEG notebook must apply bipolar derivation before filtering/PSD");
  assert.ok(cell1Src.includes("len(car_pool_names) >= 2") && cell1Src.includes("len(aligned) >= 2"), "EEG notebook CAR must require >= 2 aligned pool channels");
  assert.ok(nbJson.includes("scipy"));

  // Sol #2 regression: off-page PSD derivation beyond the 16-channel cap MUST be preserved
  const manyDerivs = Array.from({ length: 20 }, (_, i) => ({
    label: `Ch${i + 1}`,
    kind: "raw" as const,
    primary: `Ch${i + 1}`,
  }));
  const offPageNb = buildEegAnalysisNotebook({
    recordingPath: "sub-01_eeg.edf",
    format: "EDF",
    montage: "raw",
    startSec: 0,
    windowSec: 5,
    highPassHz: 0,
    lowPassHz: 0,
    notchHz: 0,
    demean: true,
    channels: manyDerivs.map((d) => d.label),
    derivations: manyDerivs,
    psdChannel: "Ch19",
  });
  const offPageSrc = ((offPageNb.cells[1] as { source: string[] }).source).join("");
  assert.ok(offPageSrc.includes("Ch19"), "Selected off-page PSD derivation must survive the 16-channel cap");
}
console.log("Verified Wave J: Streaming SHA-1 Git diff, shared diagnostics parity, BIDS-subset downloader, guided DICOM->BIDS importer, and QC/EEG/ROI loops.");
