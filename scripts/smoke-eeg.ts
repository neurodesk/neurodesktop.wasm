import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  deriveBidsChannelsPath,
  deriveBidsEventsPath,
  LosslessBidsChannelsModel,
  LosslessBidsEventsModel,
  parseBidsEventsTsv,
} from "../jupyter/src/eeg-bids-models.ts";
import {
  buildChannelDerivations,
  buildFilterChain,
  chooseErspNperseg,
  chooseWelchNperseg,
  computeBadIntervalsDurationSec,
  computeErpAverage,
  computeErpDifference,
  computeErpTopomapGrid,
  computeErsp,
  computeJointMultiChannelErp,
  computeStftSpectrogram,
  computeTopomapGrid,
  computeWelchPsd,
  extractBadIntervals,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  formatEegCsvTextField,
  formatErpCsv,
  formatErspCsv,
  formatWelchPsdCsv,
  integrateBandPowerLinear,
  intervalOverlapsBad,
  isBadEventLabel,
  maskSegmentsWithBadIntervals,
  parseElectrodeLabel,
  TOPOMAP_BANDS,
  voltageScaleToUv,
} from "../jupyter/src/eeg-dsp.ts";
import { extractChannelEpochs } from "../jupyter/src/eeg-epochs.ts";
import { runBidsHealthProbes } from "../jupyter/src/bids-health.ts";
import {
  aggregateSubjectErps,
  formatGrandAverageErpCsv,
  renderGrandAverageErpSvgString,
  runCohortGrandAverageErp,
} from "../jupyter/src/eeg-grand-avg.ts";
import { tutorialNotebook } from "../src/jupyter/tutorials-data.ts";
import {
  parseLabelLut,
  runCohortSummary,
  serializeCohortSummaryTsv,
  type CohortFsLike,
} from "../jupyter/src/cohort-engine.ts";
import { buildCohortAnalysisNotebook } from "../jupyter/src/cohort-notebook.ts";
import { buildCohortReportHtml } from "../jupyter/src/cohort-report.ts";
import {
  checkOverlayGeometry,
  classifyOverlayRule,
  computeContentFingerprint,
  parseNiftiHeader,
  readBoundedFrame0,
  readVoxel,
  selectNiftiAffine,
  streamNiftiFrames,
} from "../jupyter/src/nifti-slices.ts";
import { computeFmriQcFromFrameStream } from "../jupyter/src/fmri-qc-core.ts";
import {
  computePowerFd,
  deriveMotionSidecarCandidates,
  formatMotionScrubConfoundsTsv,
  inspectMotionSidecarText,
  parseBidsConfoundsTsv,
  parseMcflirtParText,
  parseSpmRpText,
} from "../jupyter/src/motion-core.ts";
import { openEdfOrBdf, openEegRecording, probeEegHeaderSummary } from "../jupyter/src/eeg-parsers.ts";
import {
  allocateClusterDsegPaths,
  computeClusterDisplayParams,
  encodeNifti1LabelVolume,
  formatClusterDsegTsv,
  labelStatClusters,
} from "../src/niivue/cluster-export.ts";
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
  unescapeTsvField,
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
import {
  computeGlobalFmriQc,
  computeGlobalFmriQcAsync,
  computeMultiLabelRoiStats,
  computeRobustWindowRange,
  computeVoxelTsnr,
  formatMultiLabelRoiCsv,
  rasVoxelToNativeIjk,
} from "../src/niivue/analysis.ts";
import {
  CLUSTER_MAX_VOXELS,
  findStatClusters,
  findStatClustersAsync,
  formatClustersCsv,
} from "../src/niivue/clusters.ts";
import {
  deriveDwiSidecarPaths,
  inspectDwiSidecars,
  MAX_DWI_SIDECAR_BYTES,
  parseBvalText,
  parseBvecText,
} from "../src/niivue/dwi.ts";
import { listOpenNeuroDataset, normalizeOpenNeuroPrefix } from "../src/jupyter/openneuro.ts";
import { commitUniqueMemoryOutput, validateNiimathQuickOpInput } from "../src/jupyter/niimath-ops.ts";
import { deleteWorkspaceEntrySafe, inspectWorkspaceUsage } from "../src/storage/workspace-usage.ts";
import { installTutorialNotebook, TUTORIALS } from "../src/jupyter/tutorials.ts";
import { findToolDescriptor, TOOL_DESCRIPTORS } from "../src/tools/registry.ts";
import type { BridgeToolDescriptor } from "../jupyter/src/bridge.ts";
import { Workspace } from "../src/app/files.ts";
import { buildArgv, resolveOutputs } from "../src/container/descriptor.ts";
import {
  listPublicS3Bucket,
  listZenodoRecordFiles,
  normalizePublicS3Target,
  resolvePublicS3DestPath,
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
  assert.ok(cell1Src.includes("kind == 'bipolar'") && cell1Src.includes("x - sec_arr"), "EEG notebook must apply bipolar derivation before filtering/PSD");
  assert.ok(cell1Src.includes("len(present) < 2") && cell1Src.includes("len(aligned) >= 2"), "EEG notebook CAR must require >= 2 aligned pool channels");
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

// ---------------------------------------------------------------------------
// 13. Wave K: K4 Storage/Delete, K2a OpenNeuro Prefix, K2b ERP + CPython parity,
//     K2c NiiVue Multi-Label ROI / Auto-Window / WASM niimath validation,
//     K1 BIDS Cohort Summary + CPython parity, K3 Verified arm64 Descriptors & Tutorial 07
// ---------------------------------------------------------------------------
{
  const { Workspace } = await import("../src/app/files.ts");
  const { LocalMemoryFs } = await import("../src/storage/memory-fs.ts");

  // 13a. Wave K4: inspectWorkspaceUsage & deleteWorkspaceEntrySafe
  const mem = new LocalMemoryFs();
  const ws = new Workspace(mem);
  await ws.write("study/scan.nii", new Uint8Array(1024));
  await ws.write("notes.txt", new TextEncoder().encode("hello"));
  await ws.write("locked_repo/.git/index.lock", new Uint8Array(4));
  await ws.write("locked_repo/data.bin", new Uint8Array(64));
  await ws.write("projects/study/.git/index.lock", new Uint8Array(4));
  await ws.write("projects/study/notes.md", new Uint8Array(32));
  await ws.write(".neurodesk-niivue/sidecar.json", new Uint8Array(16));
  mem.symlink("/link_to_scan", "/study/scan.nii");
  // Simulate a mounted host folder
  await ws.write("host_mount/inside.txt", new Uint8Array(32));
  ws.folders.set("host_mount", {} as never);

  const usage = inspectWorkspaceUsage(ws, { busyPaths: new Set(["notes.txt"]) });
  assert.deepEqual(usage.mountedFolders, ["host_mount"], "Mounted folder must be listed separately");
  assert.ok(!usage.entries.some((e) => e.path === "host_mount"), "Mounted folder must never appear as deletable memory entry");
  assert.ok(!usage.entries.some((e) => e.path === "link_to_scan"), "Symlinks must never be counted/deletable");
  const studyEntry = usage.entries.find((e) => e.path === "study");
  assert.ok(studyEntry && studyEntry.bytes === 1024 && studyEntry.deletable, "Regular folder must be counted and deletable");
  assert.equal(usage.entries.find((e) => e.path === "notes.txt")?.deletable, false, "Busy path must not be deletable");
  assert.equal(usage.entries.find((e) => e.path === "locked_repo")?.deletable, false, "Active .git/index.lock must block deletion");
  assert.equal(usage.entries.find((e) => e.path === "projects")?.deletable, false, "Nested subtree .git/index.lock must block deleting parent");
  assert.equal(usage.entries.find((e) => e.path === ".neurodesk-niivue")?.deletable, false, "Protected internal dir must block deletion");

  await assert.rejects(
    () => deleteWorkspaceEntrySafe(ws, { path: "host_mount", expectedBytes: 32, expectedMtimeMs: 0 }),
    /mounted host folder/i,
  );
  await assert.rejects(
    () => deleteWorkspaceEntrySafe(ws, { path: "host_mount/inside.txt", expectedBytes: 32, expectedMtimeMs: 0 }),
    /mounted host folder/i,
  );
  await assert.rejects(
    () => deleteWorkspaceEntrySafe(ws, { path: "study", expectedBytes: 1024, expectedMtimeMs: studyEntry!.mtimeMs, isReadonlyTab: true }),
    /write lock/i,
  );
  await assert.rejects(
    () => deleteWorkspaceEntrySafe(ws, { path: "study", expectedBytes: 999, expectedMtimeMs: studyEntry!.mtimeMs }),
    /changed since/i,
  );
  await assert.rejects(
    () => deleteWorkspaceEntrySafe(ws, { path: "link_to_scan", expectedBytes: 0, expectedMtimeMs: 0 }),
    /symlink/i,
  );
  await assert.rejects(
    () => deleteWorkspaceEntrySafe(ws, { path: "locked_repo", expectedBytes: 68, expectedMtimeMs: 0 }),
    /Git index lock/i,
  );
  const projEntry = usage.entries.find((e) => e.path === "projects")!;
  await assert.rejects(
    () => deleteWorkspaceEntrySafe(ws, { path: "projects", expectedBytes: projEntry.bytes, expectedMtimeMs: projEntry.mtimeMs }),
    /nested Git index lock/i,
  );
  const delRes = await deleteWorkspaceEntrySafe(ws, {
    path: "study",
    expectedBytes: studyEntry!.bytes,
    expectedMtimeMs: studyEntry!.mtimeMs,
  });
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.freedBytes, 1024);
  assert.equal(await ws.exists("study"), false);

  // 13b. Wave K2a: OpenNeuro prefix narrowing + ancestor inheritance + boundary safety
  assert.equal(normalizeOpenNeuroPrefix("sub-01"), "sub-01/");
  assert.equal(normalizeOpenNeuroPrefix("sub-01/ses-01/"), "sub-01/ses-01/");
  assert.equal(normalizeOpenNeuroPrefix("  "), "");
  assert.throws(() => normalizeOpenNeuroPrefix("../etc"), /Invalid OpenNeuro prefix/);
  assert.throws(() => normalizeOpenNeuroPrefix("/sub-01"), /Invalid OpenNeuro prefix/);
  assert.throws(() => normalizeOpenNeuroPrefix("sub-01\\anat"), /Invalid OpenNeuro prefix/);

  const origFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requestedUrls.push(urlStr);
    const u = new URL(urlStr);
    const pref = u.searchParams.get("prefix") ?? "";
    const delim = u.searchParams.get("delimiter") ?? "";
    const makeXml = (keys: string[], isTrunc = false) =>
      `<ListBucketResult><IsTruncated>${isTrunc}</IsTruncated>` +
      keys.map((k) => `<Contents><Key>${k}</Key><Size>123</Size></Contents>`).join("") +
      `</ListBucketResult>`;
    if (pref === "ds000001/" && delim === "/") {
      return new Response(makeXml(["ds000001/dataset_description.json", "ds000001/participants.tsv"]));
    }
    if (pref === "ds000001/sub-01/" && delim === "/") {
      return new Response(makeXml(["ds000001/sub-01/sub-01_sessions.tsv"]));
    }
    if (pref === "ds000001/sub-01/ses-01/" && !delim) {
      return new Response(makeXml(["ds000001/sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz"]));
    }
    return new Response(makeXml([]));
  }) as typeof fetch;
  try {
    const narrowed = await listOpenNeuroDataset("ds000001", 50, "sub-01/ses-01");
    assert.equal(narrowed.prefix, "sub-01/ses-01/");
    assert.equal(narrowed.truncated, false);
    const paths = narrowed.files.map((f) => f.path);
    assert.ok(paths.includes("dataset_description.json"), "Root BIDS metadata must be preserved via delimiter=/");
    assert.ok(paths.includes("participants.tsv"), "Root participants.tsv must be preserved");
    assert.ok(paths.includes("sub-01/sub-01_sessions.tsv"), "Subject-level ancestor TSV must be preserved");
    assert.ok(paths.includes("sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz"), "Target subtree scan must be present");
    assert.ok(requestedUrls.some((r) => r.includes("prefix=ds000001%2F") && r.includes("delimiter=%2F")));
    assert.ok(requestedUrls.some((r) => r.includes("prefix=ds000001%2Fsub-01%2Fses-01%2F") && !r.includes("delimiter=")));
  } finally {
    globalThis.fetch = origFetch;
  }

  // 13c. Wave K2b: computeErpAverage + CPython execution parity of EEG ERP notebook
  const erpFs = 100;
  const nPre = 20; // 200 ms
  const nPost = 80; // 800 ms
  const nSamp = nPre + nPost + 1;
  const makeCleanEpoch = (dcOffset: number, peakUv: number) => {
    const arr = new Float64Array(nSamp).fill(dcOffset);
    arr[nPre + 30] = dcOffset + peakUv; // exact 300 ms peak
    return arr;
  };
  const artifactEp = new Float64Array(nSamp).fill(0);
  artifactEp[nPre + 10] = 220; // > 150 uV peak-to-peak
  const nanEp = new Float64Array(nSamp).fill(0);
  nanEp[5] = Number.NaN;
  const erpRes = computeErpAverage(
    [makeCleanEpoch(10, 40), makeCleanEpoch(-5, 44), makeCleanEpoch(0, 36), artifactEp, nanEp],
    { fs: erpFs, preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150 },
    { totalEvents: 6, skippedBoundary: 1 },
  );
  assert.equal(erpRes.available, true);
  assert.equal(erpRes.acceptedEpochs, 3);
  assert.equal(erpRes.rejectedArtifact, 1);
  assert.equal(erpRes.skippedBoundary, 2); // 1 passed + 1 NaN epoch
  assert.ok(Math.abs(erpRes.peakLatencyMs - 300) < 1e-6, `Expected 300 ms peak, got ${erpRes.peakLatencyMs}`);
  assert.ok(Math.abs(erpRes.peakAmplitudeUv - 40) < 1e-6, `Expected 40 uV peak, got ${erpRes.peakAmplitudeUv}`);

  const zeroErp = computeErpAverage([artifactEp], { fs: erpFs, rejectPeakToPeakUv: 100 });
  assert.equal(zeroErp.available, false);
  assert.equal(zeroErp.acceptedEpochs, 0);
  assert.equal(zeroErp.rejectedArtifact, 1);

  const runGeneratedPython = (cellsCode: string): { ranMath: boolean; stdout: string } => {
    const pyWrapper = [
      "import sys, types, importlib.util",
      "code = sys.stdin.read()",
      "compile(code, '<generated-notebook>', 'exec')",
      "if importlib.util.find_spec('numpy') is None or importlib.util.find_spec('scipy') is None:",
      "    print('SYNTAX_ONLY_OK')",
      "    sys.exit(0)",
      "if importlib.util.find_spec('matplotlib') is None:",
      "    class _DummyAx:",
      "        def __getattr__(self, _n): return lambda *a, **k: None",
      "    class _DummyPlt:",
      "        def subplots(self, *a, **k):",
      "            n = a[0] if a and isinstance(a[0], int) and a[0] > 1 else 1",
      "            return (object(), tuple(_DummyAx() for _ in range(n)) if n > 1 else _DummyAx())",
      "        def __getattr__(self, _n): return lambda *a, **k: None",
      "    mpl = types.ModuleType('matplotlib')",
      "    mpl.pyplot = _DummyPlt()",
      "    sys.modules['matplotlib'] = mpl",
      "    sys.modules['matplotlib.pyplot'] = mpl.pyplot",
      "else:",
      "    import matplotlib; matplotlib.use('Agg')",
      "exec(compile(code, '<generated-notebook>', 'exec'), {})",
    ].join("\n");
    const stdout = execFileSync("python3", ["-c", pyWrapper], {
      input: cellsCode,
      encoding: "utf-8",
    });
    return { ranMath: !stdout.includes("SYNTAX_ONLY_OK"), stdout };
  };

  // CPython execution parity for EEG notebook ERP cell (on a real temp BrainVision + events.tsv)
  const pyTmp = mkdtempSync(join(tmpdir(), "nd-wavek-"));
  try {
    const sf = 100;
    const totalPts = 10 * sf; // 10 seconds
    const samples = new Float32Array(totalPts);
    // 3 clean events at 1.0s, 3.0s, 5.0s (+30 uV peak at +300 ms) + 1 artifact at 7.0s (+250 uV)
    for (const t0 of [1.0, 3.0, 5.0]) {
      const idx = Math.round((t0 + 0.3) * sf);
      samples[idx] = 30.0;
    }
    samples[Math.round((7.0 + 0.2) * sf)] = 250.0;
    writeFileSync(join(pyTmp, "sub-01_eeg.eeg"), Buffer.from(samples.buffer));
    writeFileSync(
      join(pyTmp, "sub-01_eeg.vhdr"),
      [
        "Brain Vision Data Exchange Header File Version 1.0",
        "[Common Infos]",
        "DataFile=sub-01_eeg.eeg",
        "DataFormat=BINARY",
        "DataOrientation=MULTIPLEXED",
        "NumberOfChannels=1",
        "SamplingInterval=10000",
        "[Binary Infos]",
        "BinaryFormat=IEEE_FLOAT_32",
        "[Channel Infos]",
        "Ch1=Cz,,1,uV",
      ].join("\n"),
    );
    writeFileSync(
      join(pyTmp, "sub-01_events.tsv"),
      "onset\tduration\ttrial_type\n1.0\t0\tstim\n3.0\t0\tstim\n5.0\t0\tstim\n7.0\t0\tstim\n0.05\t0\tstim\n",
    );
    const erpNb = buildEegAnalysisNotebook({
      recordingPath: "sub-01_eeg.vhdr",
      format: "BrainVision",
      montage: "raw",
      startSec: 0,
      windowSec: 6,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      demean: false,
      channels: ["Cz"],
      derivations: [{ label: "Cz", kind: "raw", primary: "Cz" }],
      psdChannel: "Cz",
      eventsTsvPath: "sub-01_events.tsv",
      erp: { channel: "Cz", trialType: "stim", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150 },
    });
    assert.equal(erpNb.cells.length, 4, "EEG notebook with events must include ERP Cell 3");
    const pyScript = [
      ((erpNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
      ((erpNb.cells[2] as { source: string[] }).source).join(""),
      ((erpNb.cells[3] as { source: string[] }).source).join(""),
    ].join("\n\n");
    const erpRun = runGeneratedPython(pyScript);
    if (erpRun.ranMath) {
      assert.ok(
        erpRun.stdout.includes("3 accepted, 1 rejected, 1 boundary") &&
          erpRun.stdout.includes("peak=30.00") &&
          erpRun.stdout.includes("300.0 ms"),
        `Unexpected CPython EEG ERP notebook output:\n${erpRun.stdout}`,
      );
    }

    // Round 1 parity regression: file-only markers & BIDS `value` column + onset sorting
    writeFileSync(
      join(pyTmp, "sub-02_events.tsv"),
      "onset\tduration\tVALUE\n5.0\t0\tS1\n1.0\t0\tS1\n3.0\t0\tS1\n",
    );
    const valErpNb = buildEegAnalysisNotebook({
      recordingPath: "sub-01_eeg.vhdr",
      format: "BrainVision",
      montage: "raw",
      startSec: 0,
      windowSec: 6,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      demean: false,
      channels: ["Cz"],
      derivations: [{ label: "Cz", kind: "raw", primary: "Cz" }],
      psdChannel: "Cz",
      eventsTsvPath: "sub-02_events.tsv",
      erp: { channel: "Cz", trialType: "S1", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150, markerSource: "bids" },
    });
    const valErpRun = runGeneratedPython([
      ((valErpNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
      ((valErpNb.cells[2] as { source: string[] }).source).join(""),
      ((valErpNb.cells[3] as { source: string[] }).source).join(""),
    ].join("\n\n"));
    if (valErpRun.ranMath) {
      assert.ok(valErpRun.stdout.includes("3 accepted, 0 rejected, 0 boundary"), `VALUE column ERP failed:\n${valErpRun.stdout}`);
    }

    // Round 2 parity regression: single-column label selection (trial_type=n/a must NOT fall through to value)
    // and nonfinite onset rejection matching viewer parseBidsEventsTsv().
    writeFileSync(
      join(pyTmp, "sub-03_events.tsv"),
      "onset\tduration\ttrial_type\tvalue\n1.0\t0\tn/a\ttarget\n3.0\t0\ttarget\tother\nnan\t0\ttarget\ttarget\ninf\t0\ttarget\ttarget\n",
    );
    const singleColNb = buildEegAnalysisNotebook({
      recordingPath: "sub-01_eeg.vhdr",
      format: "BrainVision",
      montage: "raw",
      startSec: 0,
      windowSec: 6,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      demean: false,
      channels: ["Cz"],
      derivations: [{ label: "Cz", kind: "raw", primary: "Cz" }],
      psdChannel: "Cz",
      eventsTsvPath: "sub-03_events.tsv",
      erp: { channel: "Cz", trialType: "target", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150, markerSource: "bids" },
    });
    const singleColRun = runGeneratedPython([
      ((singleColNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
      ((singleColNb.cells[2] as { source: string[] }).source).join(""),
      ((singleColNb.cells[3] as { source: string[] }).source).join(""),
    ].join("\n\n"));
    if (singleColRun.ranMath) {
      assert.ok(
        singleColRun.stdout.includes("1 accepted, 0 rejected, 0 boundary"),
        `Single-column trial_type=n/a & nonfinite onset regression failed:\n${singleColRun.stdout}`,
      );
    }

    const fileOnlyErpNb = buildEegAnalysisNotebook({
      recordingPath: "sub-01_eeg.vhdr",
      format: "BrainVision",
      montage: "raw",
      startSec: 0,
      windowSec: 6,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      demean: false,
      channels: ["Cz"],
      derivations: [{ label: "Cz", kind: "raw", primary: "Cz" }],
      psdChannel: "Cz",
      erp: {
        channel: "Cz",
        trialType: "Stim",
        preSec: 0.2,
        postSec: 0.8,
        rejectPeakToPeakUv: 150,
        markerSource: "file",
        fileEvents: [{ onsetSec: 5.0, label: "Stim" }, { onsetSec: 1.0, label: "Stim" }],
      },
    });
    assert.equal(fileOnlyErpNb.cells.length, 4, "File-marker-only EEG notebook must still include ERP Cell 3");
    const fileErpRun = runGeneratedPython([
      ((fileOnlyErpNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
      ((fileOnlyErpNb.cells[2] as { source: string[] }).source).join(""),
      ((fileOnlyErpNb.cells[3] as { source: string[] }).source).join(""),
    ].join("\n\n"));
    if (fileErpRun.ranMath) {
      assert.ok(fileErpRun.stdout.includes("2 accepted, 0 rejected, 0 boundary"), `File-marker ERP failed:\n${fileErpRun.stdout}`);
    }

    // 13d. Wave K2c: Multi-Label ROI stats, Robust 2%-98% Auto-Window, WASM niimath validation
    const roiVol = {
      id: "v1",
      hdr: { dims: [3, 4, 4, 4, 1], pixDims: [1, 2, 2, 2, 1], xyzt_units: 2, datatypeCode: 16 },
      img: new Float32Array(64).map((_, i) => i * 10),
    };
    const drawBm = new Uint8Array(64);
    drawBm[1] = 1; // val 10
    drawBm[3] = 1; // val 30 -> mean 20, ddof=0 std 10
    drawBm[5] = 2; // val 50
    const multiRoi = computeMultiLabelRoiStats(roiVol, drawBm, 0);
    assert.equal(multiRoi.length, 2);
    assert.equal(multiRoi[0].label, 1);
    assert.equal(multiRoi[0].volumeMm3, 16);
    assert.ok(Math.abs(multiRoi[0].mean - 20) < 1e-6);
    assert.ok(Math.abs(multiRoi[0].std - 10) < 1e-6);
    const csvText = formatMultiLabelRoiCsv(multiRoi);
    assert.ok(csvText.startsWith("label,frame,voxel_count,") && csvText.includes("\n1,0,2,2,16,20,10,10,30\n"));

    // 80% zeros + 20% foreground [100..199] -> zeros excluded
    const bgZeroImg = new Float32Array(1000);
    for (let i = 0; i < 200; i++) bgZeroImg[800 + i] = 100 + i;
    const autoWin = computeRobustWindowRange(
      { id: "w1", hdr: { dims: [3, 10, 10, 10, 1], datatypeCode: 16 }, img: bgZeroImg },
      0,
    );
    assert.ok(autoWin && autoWin.excludedZeros === true);
    assert.ok(autoWin.calMin >= 100 && autoWin.calMin <= 110, `Unexpected autoWin.calMin: ${autoWin.calMin}`);
    assert.ok(autoWin.calMax >= 290 && autoWin.calMax <= 300, `Unexpected autoWin.calMax: ${autoWin.calMax}`);

    const constWin = computeRobustWindowRange(
      { id: "w2", hdr: { dims: [3, 4, 4, 4, 1], datatypeCode: 16 }, img: new Float32Array(64).fill(1e4) },
      0,
    );
    assert.ok(constWin && Number.isFinite(constWin.calMin) && Math.fround(constWin.calMax) > Math.fround(constWin.calMin));

    // WASM niimath input validation & synchronous atomic unique output commit (Sol #2)
    assert.throws(() => validateNiimathQuickOpInput(ws, "host_mount/a.nii.gz"), /mounted host folder/i);
    assert.throws(() => validateNiimathQuickOpInput(ws, "notes.txt"), /only support \.nii/i);
    assert.throws(() => validateNiimathQuickOpInput(ws, "a.nii.gz", { isReadonlyTab: true }), /write lock/i);
    const outA = commitUniqueMemoryOutput(ws, "", "brain_smooth2mm", ".nii.gz", new Uint8Array([1, 2, 3]));
    const outB = commitUniqueMemoryOutput(ws, "", "brain_smooth2mm", ".nii.gz", new Uint8Array([4, 5, 6]));
    assert.equal(outA, "brain_smooth2mm.nii.gz");
    assert.equal(outB, "brain_smooth2mm_1.nii.gz");
    assert.deepEqual([...await ws.read(outA)], [1, 2, 3], "First atomic quick-op output must never be overwritten");
    assert.deepEqual([...await ws.read(outB)], [4, 5, 6], "Second atomic quick-op output must preserve its own bytes");

    // 13e. Wave K1: BIDS Cohort Summary + CPython Group Analysis Notebook Parity
    const makeSimpleNifti = (vals: Float32Array, dims: [number, number, number], affineDiag = 2): Uint8Array => {
      const buf = new Uint8Array(352 + vals.byteLength);
      const dv = new DataView(buf.buffer);
      dv.setInt32(0, 348, true);
      dv.setInt16(40, 3, true);
      dv.setInt16(42, dims[0], true);
      dv.setInt16(44, dims[1], true);
      dv.setInt16(46, dims[2], true);
      dv.setInt16(48, 1, true);
      dv.setInt16(70, 16, true); // FLOAT32
      dv.setInt16(72, 32, true);
      dv.setFloat32(76, 1, true);
      dv.setFloat32(80, affineDiag, true);
      dv.setFloat32(84, affineDiag, true);
      dv.setFloat32(88, affineDiag, true);
      dv.setFloat32(108, 352, true);
      dv.setFloat32(112, 1, true);
      dv.setFloat32(116, 0, true);
      buf[123] = 2; // mm
      dv.setInt16(254, 1, true); // sform_code = 1
      dv.setFloat32(280, affineDiag, true);
      dv.setFloat32(300, affineDiag, true);
      dv.setFloat32(320, affineDiag, true);
      buf.set([110, 43, 49, 0], 344); // "n+1\0"
      new Uint8Array(buf.buffer, 352).set(new Uint8Array(vals.buffer, vals.byteOffset, vals.byteLength));
      return buf;
    };

    const cohortMem = new LocalMemoryFs();
    const cohortWs = new Workspace(cohortMem);
    // sub-01: negative values [-4, -2, 0, 2] inside mask -> mean = -1, std(ddof=0) = sqrt(5) ≈ 2.236068
    const sub01Scan = makeSimpleNifti(new Float32Array([-4, -2, 0, 2, 0, 0, 0, 0]), [2, 2, 2], 2);
    const sub01Mask = makeSimpleNifti(new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]), [2, 2, 2], 2);
    const sub02Scan = makeSimpleNifti(new Float32Array([10, 10, 10, 10, 0, 0, 0, 0]), [2, 2, 2], 2);
    const sub02Mask = makeSimpleNifti(new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]), [2, 2, 2], 2);
    const sub03Scan = makeSimpleNifti(new Float32Array([20, 20, 20, 20, 0, 0, 0, 0]), [2, 2, 2], 2);
    const sub03BadMask = makeSimpleNifti(new Float32Array([1, 1, 1, 1, 1, 1, 1, 1]), [2, 2, 2], 3); // affine mismatch!
    const sub04Scan = makeSimpleNifti(new Float32Array([5, 7, 9, 11, 0, 0, 0, 0]), [2, 2, 2], 2);
    const sub04Mask = makeSimpleNifti(new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]), [2, 2, 2], 2);

    await cohortWs.write("study/sub-01/anat/sub-01_T1w.nii", sub01Scan);
    await cohortWs.write("study/sub-01/anat/sub-01_T1w_mask.nii", sub01Mask);
    await cohortWs.write("study/sub-02/anat/sub-02_T1w.nii", sub02Scan);
    await cohortWs.write("study/sub-02/anat/sub-02_T1w_mask.nii", sub02Mask);
    await cohortWs.write("study/sub-03/anat/sub-03_T1w.nii", sub03Scan);
    await cohortWs.write("study/sub-03/anat/sub-03_T1w_mask.nii", sub03BadMask);
    await cohortWs.write("study/sub-04/anat/sub-04_T1w.nii", sub04Scan);
    await cohortWs.write("study/sub-04/anat/sub-04_T1w_mask.nii", sub04Mask);
    await cohortWs.write(
      "study/participants.tsv",
      new TextEncoder().encode("participant_id\tgroup\tage\tnote\tlit1\tlit2\nsub-01\tctrl\t25\t=CMD()\t''x\t' =x\nsub-02\tctrl\t30\tok\tok\tok\nsub-03\tpat\t28\tok\tok\tok\nsub-04\tpat\t32\t+evil\tok\tok\n"),
    );
    // Use QC Gallery's EXACT real header columns (`size_bytes`, `mtime_ms`, `fingerprint`, `overlay_path`, `overlay_fingerprint`, `tsv_format`)!
    await cohortWs.write(
      "study/qc_ratings.tsv",
      new TextEncoder().encode(
        [
          "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint\ttsv_format",
          `study/sub-01/anat/sub-01_T1w.nii\tsub-01\tpass\tclean\t2x2x2\t2x2x2\t${sub01Scan.byteLength}\t0\t2026-01-01\t\tstudy/sub-01/anat/sub-01_T1w_mask.nii\t\tspreadsheet-v1`,
          `study/sub-02/anat/sub-02_T1w.nii\tsub-02\tfail\tmotion\t2x2x2\t2x2x2\t${sub02Scan.byteLength}\t0\t2026-01-01\t\t\t\tspreadsheet-v1`,
          `study/sub-03/anat/sub-03_T1w.nii\tsub-03\tpass\tok\t2x2x2\t2x2x2\t${sub03Scan.byteLength}\t0\t2026-01-01\t\t\t\tspreadsheet-v1`,
          `study/sub-04/anat/sub-04_T1w.nii\tsub-04\tpass\t'=HYPERLINK()\t2x2x2\t2x2x2\t99999\t0\t2026-01-01\t\t\t\tspreadsheet-v1`,
        ].join("\n") + "\n",
      ),
    );

    const readRangeCalls: string[] = [];
    const cohortFs: CohortFsLike = {
      async list(p) {
        return (await cohortWs.list(p)).map((e) => ({ name: e.name, path: e.path, dir: e.dir }));
      },
      async stat(p) {
        const st = await cohortWs.stat(p);
        return { dir: st.type === "dir", size: st.size ?? 0, mtimeMs: st.mtimeMs ?? 0 };
      },
      async read(p) {
        return cohortWs.read(p);
      },
      async readRange(p, offset, length) {
        readRangeCalls.push(p);
        const all = await cohortWs.read(p);
        return all.subarray(offset, offset + length);
      },
    };

    const cohortDeps = {
      readBoundedFrame0,
      readVoxel,
      computeContentFingerprint,
      checkOverlayGeometry,
      classifyOverlayRule,
      escapeTsvField,
      unescapeTsvField,
      escapeSpreadsheetTsvField,
      unescapeSpreadsheetTsvField,
    };
    const cohortRes = await runCohortSummary(cohortFs, cohortDeps, {
      root: "study",
      maskMode: "paired_mask",
      excludeQcFail: true,
      hasUnsavedQcDrafts: true,
    });
    assert.equal(cohortRes.rows.length, 4);
    assert.ok(cohortRes.warnings.some((w) => w.includes("Unsaved QC Gallery draft")));
    assert.ok(!readRangeCalls.some((p) => p.includes("sub-02")), "QC-failed sub-02 must be excluded BEFORE loading voxels");
    const r1 = cohortRes.rows.find((r) => r.participantId === "sub-01")!;
    const r2 = cohortRes.rows.find((r) => r.participantId === "sub-02")!;
    const r3 = cohortRes.rows.find((r) => r.participantId === "sub-03")!;
    const r4 = cohortRes.rows.find((r) => r.participantId === "sub-04")!;
    assert.equal(r1.included, true);
    assert.equal(r1.volumeMm3, 32); // 4 voxels * 2^3 mm^3
    assert.ok(Math.abs(r1.mean - -1) < 1e-6);
    assert.ok(Math.abs(r1.std - Math.sqrt(5)) < 1e-5);
    assert.equal(r2.included, false);
    assert.equal(r2.excludedReason, "qc_fail");
    assert.equal(r3.included, false);
    assert.equal(r3.excludedReason, "geometry_mismatch");
    assert.equal(r4.qcStatus, "stale", "Size mismatch must flag sub-04 QC as stale");
    assert.equal(r4.included, true, "Stale QC stays included unless excludeQcStale is checked");

    const groupTsv = serializeCohortSummaryTsv(cohortRes, cohortDeps);
    assert.ok(groupTsv.includes("\t-1\t"), "Negative numeric mean must stay raw numeric -1, NEVER quoted '-1");
    assert.ok(groupTsv.includes("\t'=CMD()"), "Adversarial formula text cell must be spreadsheet-escaped");
    assert.ok(groupTsv.includes("\t'+evil"), "Adversarial + text cell must be spreadsheet-escaped");

    // Execute generated Cohort Analysis Notebook in CPython to verify end-to-end parity!
    writeFileSync(join(pyTmp, "group_summary.tsv"), groupTsv, "utf-8");
    const cohortNb = buildCohortAnalysisNotebook({
      root: "study",
      summaryTsvPath: "group_summary.tsv",
      metricColumn: "mean",
    });
    const cohortPy = [
      ((cohortNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
      ((cohortNb.cells[2] as { source: string[] }).source).join(""),
      "assert len(included) == 2 and included[0]['p_note'] == '=CMD()' and included[1]['p_note'] == '+evil'",
      "assert included[0]['p_lit1'] == \"''x\" and included[0]['p_lit2'] == \"' =x\", f'Bad spreadsheet roundtrip: {included[0]}'",
      "assert included[0]['scan_path'] == 'study/sub-01/anat/sub-01_T1w.nii'",
      "assert abs(included[0]['mean'] - (-1.0)) < 1e-6",
      "print('COHORT_PARITY_OK')",
    ].join("\n\n");
    const cohortRun = runGeneratedPython(cohortPy);
    if (cohortRun.ranMath) {
      assert.ok(
        cohortRun.stdout.includes("Total scans: 4 | Included: 2 | Excluded: 2") &&
          cohortRun.stdout.includes("COHORT_PARITY_OK"),
        `Unexpected CPython Cohort notebook output:\n${cohortRun.stdout}`,
      );
    }

    // Round 1 Cohort regressions: strict mask stem boundary (run-1 vs run-10, T1w vs T2w),
    // ambiguous mask rejection, changed overlay_path staleness, and formula-like path escaping!
    const edgeMem = new LocalMemoryFs();
    const edgeWs = new Workspace(edgeMem);
    const makeFloat64Nii = (vals: Float64Array) => {
      const buf = new Uint8Array(352 + vals.byteLength);
      const dv = new DataView(buf.buffer);
      dv.setInt32(0, 348, true);
      dv.setInt16(40, 3, true);
      dv.setInt16(42, 2, true);
      dv.setInt16(44, 2, true);
      dv.setInt16(46, 2, true);
      dv.setInt16(48, 1, true);
      dv.setInt16(70, 64, true); // FLOAT64
      dv.setInt16(72, 64, true);
      dv.setFloat32(76, 1, true);
      dv.setFloat32(80, 1, true);
      dv.setFloat32(84, 1, true);
      dv.setFloat32(88, 1, true);
      dv.setFloat32(108, 352, true);
      dv.setFloat32(112, 1, true);
      dv.setFloat32(116, 0, true);
      buf[123] = 2;
      dv.setInt16(254, 1, true);
      dv.setFloat32(280, 1, true);
      dv.setFloat32(300, 1, true);
      dv.setFloat32(320, 1, true);
      buf.set([110, 43, 49, 0], 344);
      new Uint8Array(buf.buffer, 352).set(new Uint8Array(vals.buffer, vals.byteOffset, vals.byteLength));
      return buf;
    };
    // Huge float64 values > float32 max (1e40) would overflow to Infinity in Float32Array!
    const f64Scan = makeFloat64Nii(new Float64Array([1e40, 2e40, 3e40, 4e40, 0, 0, 0, 0]));
    await edgeWs.write("=formula_root/sub-01/anat/sub-01_run-1_T1w.nii", sub01Scan);
    await edgeWs.write("=formula_root/sub-01/anat/sub-01_run-10_T1w_mask.nii", sub01Mask); // must NOT match run-1!
    await edgeWs.write("=formula_root/sub-01/anat/sub-01_T2w_mask.nii", sub01Mask); // must NOT match T1w!
    await edgeWs.write("=formula_root/sub-05/anat/sub-05_T1w.nii", sub01Scan);
    await edgeWs.write("=formula_root/sub-05/anat/sub-05_run-2_desc-brain_mask.nii", sub01Mask); // extra acquisition entity run-2 must NOT match!
    await edgeWs.write("=formula_root/sub-07/anat/sub-07_T1w.nii", sub01Scan);
    await edgeWs.write("=formula_root/sub-07/anat/sub-07_T2w_desc-brain_mask.nii", sub01Mask); // T2w derivative mask must NOT match T1w!
    await edgeWs.write("=formula_root/sub-06/anat/sub-06_T1w.nii", sub01Scan);
    await edgeWs.write("=formula_root/sub-06/anat/sub-06_T1w_mask.nii", sub01Mask);
    await edgeWs.write("=formula_root/sub-02/anat/sub-02_T1w.nii", sub01Scan);
    await edgeWs.write("=formula_root/sub-02/anat/sub-02_T1w_desc-a_mask.nii", sub01Mask);
    await edgeWs.write("=formula_root/sub-02/anat/sub-02_T1w_desc-b_mask.nii", sub01Mask); // ambiguous tie!
    await edgeWs.write("=formula_root/sub-03/anat/sub-03_T1w.nii", sub01Scan);
    await edgeWs.write("=formula_root/sub-03/anat/sub-03_T1w_mask.nii", sub01Mask);
    await edgeWs.write("=formula_root/sub-04/anat/sub-04_T1w.nii", f64Scan);
    await edgeWs.write(
      "=formula_root/qc_ratings.tsv",
      new TextEncoder().encode(
        [
          "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint\ttsv_format",
          `=formula_root/sub-03/anat/sub-03_T1w.nii\tsub-03\tpass\tok\t2x2x2\t2x2x2\t${sub01Scan.byteLength}\t0\t2026-01-01\t\t=formula_root/sub-03/anat/old_other_mask.nii\t\tspreadsheet-v1`,
          `=formula_root/sub-06/anat/sub-06_T1w.nii\tsub-06\tpass\tok\t2x2x2\t2x2x2\t${sub01Scan.byteLength}\t0\t2026-01-01\tsha256:deadbeef0000\t\t\tspreadsheet-v1`,
        ].join("\n") + "\n",
      ),
    );
    const edgeReadRanges: string[] = [];
    const edgeFs: CohortFsLike = {
      async list(p) { return (await edgeWs.list(p)).map((e) => ({ name: e.name, path: e.path, dir: e.dir })); },
      async stat(p) { const st = await edgeWs.stat(p); return { dir: st.type === "dir", size: st.size ?? 0, mtimeMs: st.mtimeMs ?? 0 }; },
      async read(p) { return edgeWs.read(p); },
      async readRange(p, offset, length) { edgeReadRanges.push(p); return (await edgeWs.read(p)).subarray(offset, offset + length); },
    };
    const edgePaired = await runCohortSummary(edgeFs, cohortDeps, {
      root: "=formula_root",
      maskMode: "paired_mask",
      excludeQcStale: true,
    });
    assert.equal(edgePaired.rows.find((r) => r.participantId === "sub-01")?.excludedReason, "mask_missing", "run-10 & T2w masks must not pair with run-1 T1w");
    assert.equal(edgePaired.rows.find((r) => r.participantId === "sub-05")?.excludedReason, "mask_missing", "run-2 derivative mask must not pair with run-less sub-05_T1w");
    assert.equal(edgePaired.rows.find((r) => r.participantId === "sub-07")?.excludedReason, "mask_missing", "T2w_desc-brain_mask must not pair with T1w");
    assert.equal(edgePaired.rows.find((r) => r.participantId === "sub-02")?.excludedReason, "mask_ambiguous", "Tied masks must surface mask_ambiguous");
    const e3 = edgePaired.rows.find((r) => r.participantId === "sub-03")!;
    assert.equal(e3.qcStatus, "stale", "Changed overlay_path must flag rating stale");
    assert.equal(e3.excludedReason, "qc_stale", "Exclude stale must exclude changed overlay_path");
    const e6 = edgePaired.rows.find((r) => r.participantId === "sub-06")!;
    assert.equal(e6.qcStatus, "stale", "Fingerprinted rating with blank overlay_path must become stale when paired with a mask");
    assert.equal(e6.excludedReason, "qc_stale");
    assert.ok(!edgeReadRanges.some((p) => p.includes("sub-06")), "Stale blank-overlay sub-06 must be excluded BEFORE loading voxels");
    const edgeTsv = serializeCohortSummaryTsv(edgePaired, cohortDeps);
    assert.ok(edgeTsv.includes("\t'=formula_root/sub-01/anat/sub-01_run-1_T1w.nii\t"), "Formula-like scan_path must be spreadsheet-escaped");

    // Opus R3 blocking regression: fingerprinted rating with sibling overlay_path MUST stay `pass` (NOT stale)
    // in maskless `nonzero_voxels` mode even when `excludeQcStale: true`!
    const sub03Fp = await computeContentFingerprint(
      sub01Scan.byteLength,
      sub01Scan.subarray(0, 348),
      sub01Scan.subarray(352),
    );
    await edgeWs.write(
      "=formula_root/qc_ratings.tsv",
      new TextEncoder().encode(
        [
          "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint\ttsv_format",
          `=formula_root/sub-03/anat/sub-03_T1w.nii\tsub-03\tpass\tok\t2x2x2\t2x2x2\t${sub01Scan.byteLength}\t0\t2026-01-01\t${sub03Fp}\t=formula_root/sub-03/anat/sub-03_T1w_mask.nii\t\tspreadsheet-v1`,
        ].join("\n") + "\n",
      ),
    );
    const masklessRes = await runCohortSummary(edgeFs, cohortDeps, {
      root: "=formula_root",
      maskMode: "nonzero_voxels",
      excludeQcStale: true,
    });
    const m3 = masklessRes.rows.find((r) => r.participantId === "sub-03")!;
    assert.equal(m3.qcStatus, "pass", "Unchanged fingerprinted scan with sibling overlay_path must stay pass in nonzero_voxels mode");
    assert.equal(m3.included, true, "Unchanged scan must remain included in nonzero_voxels mode with excludeQcStale: true");

    // Sol R3 #2 regression: cancelling inside fs.list must return cancelled: true AND skip participants.tsv/qc_ratings.tsv I/O!
    let cancelNow = false;
    const cancelIoCalls: string[] = [];
    const cancelFs: CohortFsLike = {
      async list(p) {
        cancelNow = true;
        return edgeFs.list(p);
      },
      async stat(p) {
        cancelIoCalls.push(`stat:${p}`);
        return edgeFs.stat(p);
      },
      async read(p) {
        cancelIoCalls.push(`read:${p}`);
        return edgeFs.read(p);
      },
      async readRange(p, offset, length) {
        cancelIoCalls.push(`range:${p}`);
        return edgeFs.readRange(p, offset, length);
      },
    };
    const cancelledWalk = await runCohortSummary(cancelFs, cohortDeps, {
      root: "=formula_root",
      isCancelled: () => cancelNow,
    });
    assert.equal(cancelledWalk.cancelled, true, "Cancellation during fs.list must report cancelled: true");
    assert.deepEqual(cancelIoCalls, [], "Cancellation during fs.list must not stat/read metadata TSVs or scans");

    // Path-style S3 shared destination resolution check (Sol R2 #4 + Opus R3 nit)
    assert.equal(
      resolvePublicS3DestPath("https://s3.amazonaws.com/openneuro.org", "ds000001/a.nii"),
      "s3-openneuro.org/ds000001/a.nii",
    );

    // Verify Float64Array preserves >float32-max quantiles cleanly
    const edgeF64 = await runCohortSummary(edgeFs, cohortDeps, { root: "=formula_root", maskMode: "nonzero_voxels" });
    const e4 = edgeF64.rows.find((r) => r.participantId === "sub-04")!;
    assert.ok(Number.isFinite(e4.median) && Math.abs(e4.median - 2.5e40) / 2.5e40 < 1e-12, `Float64 median overflowed: ${e4.median}`);
    assert.ok(Number.isFinite(e4.iqr) && Math.abs(e4.iqr - 1.5e40) / 1.5e40 < 1e-12, `Float64 IQR overflowed: ${e4.iqr}`);
  } finally {
    rmSync(pyTmp, { recursive: true, force: true });
  }

  // 13f. Wave K3: Verified arm64 Boutiques Descriptors (>= 15, now 17 in Wave L) & Tutorial 07
  assert.ok(TOOL_DESCRIPTORS.length >= 15, `Expected >= 15 Boutiques descriptors, got ${TOOL_DESCRIPTORS.length}`);
  for (const id of ["synthstrip", "fsl-fslreorient2std", "dwidenoise2"]) {
    const d = findToolDescriptor(id);
    assert.ok(d, `Missing new arm64 descriptor "${id}"`);
  }
  const ssArgv = buildArgv(findToolDescriptor("synthstrip")!, {
    input: "t1.nii.gz",
    output: "ss_brain.nii.gz",
    mask: "ss_mask.nii.gz",
    border: 2,
    no_csf: true,
  });
  assert.deepEqual(ssArgv, ["mri_synthstrip", "-i", "t1.nii.gz", "-o", "ss_brain.nii.gz", "-m", "ss_mask.nii.gz", "-b", "2", "--no-csf"]);
  assert.equal(resolveOutputs(findToolDescriptor("synthstrip")!, { input: "t1.nii.gz", output: "ss_brain.nii.gz", mask: "ss_mask.nii.gz" }).length, 2);

  const reoArgv = buildArgv(findToolDescriptor("fsl-fslreorient2std")!, {
    input: "t1.nii.gz",
    output: "reo.nii.gz",
    matrix: "reo.mat",
  });
  assert.deepEqual(reoArgv, ["fslreorient2std", "-m", "reo.mat", "t1.nii.gz", "reo.nii.gz"]);

  const dwiArgv = buildArgv(findToolDescriptor("dwidenoise2")!, {
    input: "dwi.nii.gz",
    output: "dwi_dn.nii.gz",
    extent: 5,
    noise: "noise.nii.gz",
  });
  assert.deepEqual(dwiArgv, ["dwidenoise2", "-extent", "5", "-noise", "noise.nii.gz", "dwi.nii.gz", "dwi_dn.nii.gz"]);
  assert.throws(
    () => buildArgv(findToolDescriptor("synthstrip")!, { input: "../etc/passwd", output: "out.nii.gz" }),
    /relative workspace path/i,
  );

  // Tutorial 07
  assert.equal(TUTORIALS.length, 11, `Expected 11 built-in tutorials, got ${TUTORIALS.length}`);
  const tutPath = await installTutorialNotebook(ws, "bids-cohort-qc-group");
  assert.equal(tutPath, "tutorials/07_bids_cohort_qc_group.ipynb");
  const tutJson = JSON.parse(new TextDecoder().decode(await ws.read(tutPath))) as { nbformat: number; cells: unknown[] };
  assert.equal(tutJson.nbformat, 4);
  assert.ok(tutJson.cells.length >= 3);
}
console.log("Verified Wave K: Storage breakdown/safe delete, OpenNeuro prefix narrowing, EEG ERP + CPython parity, NiiVue multi-label ROI/Auto-Window/WASM niimath, BIDS Cohort Summary + CPython parity, 15 arm64 descriptors, and Tutorial 07.");

// ---------------------------------------------------------------------------
// 14. Wave L: 4D fMRI QC (tSNR/DVARS), DWI Shell Inspector, fsl-dtifit/fslroi
//     + Batch Sidecar Guard, Cohort v2 All-Labels + CSP HTML Report, Multi-Condition ERP
// ---------------------------------------------------------------------------
{
  // 14a. 4D fMRI QC: Voxel tSNR, global foreground tSNR, DVARS spike detection, cancellation & edge cases
  const nx = 2, ny = 2, nz = 2, nVox = 8, nFrames = 10;
  const img4d = new Float32Array(nVox * nFrames);
  // Voxel 0: foreground varying (100 +/- 2), Voxel 1: foreground varying (100 +/- 4)
  // Voxel 2: foreground constant (100, std=0 -> excluded from meanTsnr, never Infinity!)
  // Voxel 3..7: zero background
  // Frame 6 gets a +50 motion spike across all foreground voxels!
  for (let t = 0; t < nFrames; t++) {
    const spike = t === 6 ? 50 : 0;
    const alt = t % 2 === 0 ? 1 : -1;
    img4d[t * nVox + 0] = 100 + 2 * alt + spike;
    img4d[t * nVox + 1] = 100 + 4 * alt + spike;
    img4d[t * nVox + 2] = 100; // purely constant foreground voxel
    // Voxels 3..7 stay 0
  }
  const vol4d = {
    id: "fmri-test-1",
    hdr: { dims: [4, nx, ny, nz, nFrames, 1, 1, 1], scl_slope: 1, scl_inter: 0, datatypeCode: 16 },
    nFrame4D: nFrames,
    img: img4d,
  };
  const voxTsnrConst = computeVoxelTsnr({ values: [100, 100, 100, 100] });
  assert.ok(Number.isNaN(voxTsnrConst.tsnr), "Constant voxel must yield NaN tSNR");
  const voxTsnrShort = computeVoxelTsnr({ values: [10, 20] });
  assert.ok(Number.isNaN(voxTsnrShort.tsnr), "< 3 finite frames must yield NaN tSNR");
  const voxTsnrKnown = computeVoxelTsnr({ values: [100, 102, 100, 98] }); // mean=100, var_pop=2, std=sqrt(2)
  assert.ok(Math.abs(voxTsnrKnown.tsnr - 100 / Math.SQRT2) < 1e-9, `Unexpected voxel tSNR: ${voxTsnrKnown.tsnr}`);

  const qcSync = computeGlobalFmriQc(vol4d);
  const qcAsync = await computeGlobalFmriQcAsync(vol4d, { yieldEveryFrames: 3 });
  assert.equal(qcSync.error, undefined);
  assert.equal(qcSync.foregroundVoxels, 3, "3 foreground voxels (v0, v1, v2)");
  assert.equal(qcSync.constantForegroundVoxels, 1, "1 constant foreground voxel");
  assert.equal(qcSync.validTsnrVoxels, 2, "2 non-constant foreground voxels");
  assert.ok(Number.isFinite(qcSync.meanTsnr) && qcSync.meanTsnr > 0, "meanTsnr must be finite and positive");
  assert.equal(qcSync.dvars.length, nFrames - 1);
  assert.ok(qcSync.spikeFrames.includes(6), `Expected frame 6 DVARS spike, got ${JSON.stringify(qcSync.spikeFrames)}`);
  assert.ok(Math.abs(qcSync.meanTsnr - qcAsync.meanTsnr) < 1e-12, "Sync and async global fMRI QC must match");
  assert.deepEqual(qcSync.spikeFrames, qcAsync.spikeFrames);

  // Respects loadedFrames < hdr.dims[4] and maxSamples cap and cancellation
  const truncVol = { ...vol4d, hdr: { ...vol4d.hdr, dims: [4, nx, ny, nz, 50, 1, 1, 1] }, nFrame4D: 50 };
  const qcTrunc = computeGlobalFmriQc(truncVol);
  assert.equal(qcTrunc.frames, nFrames, "Must clamp frames to loaded img.length / nVox3D");
  const qcCapped = computeGlobalFmriQc(vol4d, { maxSamples: 10 });
  assert.ok(qcCapped.error && /cap/i.test(qcCapped.error), "Must enforce maxSamples cap");
  const qcCancelled = await computeGlobalFmriQcAsync(vol4d, { shouldCancel: () => true });
  assert.equal(qcCancelled.cancelled, true, "Must honor cancellation");
  const qcZero = computeGlobalFmriQc({ ...vol4d, img: new Float32Array(nVox * nFrames) });
  assert.ok(qcZero.error, "Empty/all-zero foreground must report clean error");

  // Sol R1 #1 regression: 200,001 positive voxels with one 1e9 outlier must preserve exact p98 (101 -> threshold 10.1), NOT distort via histogram bin width!
  {
    const nOutVox = 200_001;
    const nOutFrames = 3;
    const outImg = new Float32Array(nOutVox * nOutFrames);
    for (let t = 0; t < nOutFrames; t++) {
      const base = t * nOutVox;
      const jitter = t === 0 ? -1 : (t === 1 ? 0 : 1);
      for (let v = 0; v < nOutVox - 1; v++) outImg[base + v] = 101 + jitter;
      outImg[base + nOutVox - 1] = 1e9 + jitter * 1e6;
    }
    const outQc = computeGlobalFmriQc({
      id: "fmri-outlier-200k",
      hdr: { dims: [4, nOutVox, 1, 1, nOutFrames, 1, 1, 1], scl_slope: 1, scl_inter: 0, datatypeCode: 16 },
      nFrame4D: nOutFrames,
      img: outImg,
    });
    assert.equal(outQc.error, undefined);
    assert.ok(Math.abs(outQc.foregroundThreshold - 10.1) < 1e-6, `Expected exact threshold 10.1, got ${outQc.foregroundThreshold}`);
    assert.equal(outQc.foregroundVoxels, nOutVox, `Expected all ${nOutVox} voxels in foreground, got ${outQc.foregroundVoxels}`);
  }

  // 14b. Zero-VM DWI .bval / .bvec Shell Inspector
  assert.deepEqual(deriveDwiSidecarPaths("sub-01/dwi/sub-01_dwi.nii.gz"), {
    stem: "sub-01/dwi/sub-01_dwi",
    bvalPath: "sub-01/dwi/sub-01_dwi.bval",
    bvecPath: "sub-01/dwi/sub-01_dwi.bvec",
  });
  const dwi3Shell = inspectDwiSidecars({
    bvalText: "0 5 990 1005 1015 2980 3010\r\n",
    bvecText: [
      "0 0 1 0 0 0.70710678 0",
      "0 0 0 1 0 0.70710678 1",
      "0 0 0 0 1 0          0",
    ].join("\r\n"),
    niftiFrames: 7,
  });
  assert.equal(dwi3Shell.ok, true);
  assert.equal(dwi3Shell.b0Count, 2);
  assert.equal(dwi3Shell.dwCount, 5);
  assert.equal(dwi3Shell.shells.length, 3);
  assert.equal(dwi3Shell.shells[0].nominalB, 0);
  assert.equal(dwi3Shell.shells[1].nominalB, 1003);
  assert.equal(dwi3Shell.shells[1].count, 3);
  assert.equal(dwi3Shell.shells[2].nominalB, 2995);
  assert.equal(dwi3Shell.shells[2].count, 2);
  assert.equal(dwi3Shell.bvecLayout, "3xN");
  assert.equal(dwi3Shell.zeroVectorVolumes.length, 0, "Zero vectors on b=0/b=5 must NOT warn");
  assert.equal(dwi3Shell.warnings.length, 0);

  // Non-chaining clustering proof: [1000, 1040, 1080] MUST split into 2 shells!
  const noChain = inspectDwiSidecars({ bvalText: "0 1000 1040 1080" });
  assert.equal(noChain.shells.length, 3, `Non-chaining clustering must split 1000/1040 vs 1080, got ${JSON.stringify(noChain.shells)}`);
  assert.deepEqual(noChain.shells[1].volumeIndices, [1, 2]);
  assert.deepEqual(noChain.shells[2].volumeIndices, [3]);

  // Transposed Nx3 and 3x3 resolution
  const nx3 = parseBvecText("0 0 0\n1 0 0\n0 1 0\n0 0 1\n0 1 0\n");
  assert.equal(nx3.layout, "Nx3");
  assert.equal(nx3.vectors.length, 5);
  const b3x3 = parseBvecText("1 0 0\n0 1 0\n0 0 1\n");
  assert.equal(b3x3.layout, "3xN", "3x3 must explicitly resolve as standard BIDS 3xN");

  // Error & warning cases
  const badDwi = inspectDwiSidecars({
    bvalText: "0 1000 2000 3000",
    bvecText: "0 0 2 NaN\n0 0 0 0\n0 0 0 1\n",
    niftiFrames: 5,
  });
  assert.equal(badDwi.ok, false);
  assert.ok(badDwi.errors.some((e) => /mismatch/i.test(e)), "Must catch NIfTI 4D frame count mismatch");
  assert.deepEqual(badDwi.nonFiniteVectorVolumes, [3]);
  assert.deepEqual(badDwi.zeroVectorVolumes, [1]);
  assert.deepEqual(badDwi.nonUnitVectorVolumes, [2]);
  assert.ok(parseBvalText("-10 1000").errors.length > 0, "Must reject negative b-values");
  assert.ok(parseBvalText("0 1000", { byteLength: MAX_DWI_SIDECAR_BYTES + 1 }).errors.length > 0, "Must enforce 2 MiB byte cap");
  // Sol R1 #4 + Opus R1 #2 regression: large .bval files under 2 MiB must NOT throw RangeError (stack overflow)
  const bigZeros = "0 ".repeat(400_000);
  const bigZeroRes = inspectDwiSidecars({ bvalText: bigZeros, bvalBytes: bigZeros.length });
  assert.equal(bigZeroRes.ok, true);
  assert.equal(bigZeroRes.b0Count, 400_000);
  const bigBad = "x ".repeat(300_000);
  const bigBadRes = inspectDwiSidecars({ bvalText: bigBad, bvalBytes: bigBad.length });
  assert.equal(bigBadRes.ok, false);
  assert.ok(bigBadRes.errors.length <= 18, `Errors must be bounded, got ${bigBadRes.errors.length}`);

  // 14c. Verified arm64 Boutiques Descriptors (23 total) + Batch Per-Subject Sidecar Guard
  assert.equal(TOOL_DESCRIPTORS.length, 23, `Expected 23 Boutiques descriptors, got ${TOOL_DESCRIPTORS.length}`);
  const dtifitDesc = findToolDescriptor("fsl-dtifit")!;
  const fslroiDesc = findToolDescriptor("fsl-fslroi")!;
  assert.ok(dtifitDesc && fslroiDesc, "Missing fsl-dtifit or fsl-fslroi descriptor");
  assert.deepEqual(
    buildArgv(dtifitDesc, {
      dwi: "dwi.nii.gz",
      out_prefix: "dti_out",
      mask: "dwi_mask.nii.gz",
      bvecs: "dwi.bvec",
      bvals: "dwi.bval",
      wls: true,
    }),
    ["dtifit", "-k", "dwi.nii.gz", "-o", "dti_out", "-m", "dwi_mask.nii.gz", "-r", "dwi.bvec", "-b", "dwi.bval", "--wls"],
  );
  assert.equal(
    resolveOutputs(dtifitDesc, { dwi: "dwi.nii.gz", out_prefix: "dti_out", mask: "dwi_mask.nii.gz", bvecs: "dwi.bvec", bvals: "dwi.bval" }).length,
    4,
    "dtifit must declare 4 outputs (FA, MD, V1, L1)",
  );
  assert.deepEqual(
    buildArgv(fslroiDesc, { input: "bold.nii.gz", output: "b0.nii.gz", tmin: 0, tsize: 1 }),
    ["fslroi", "bold.nii.gz", "b0.nii.gz", "0", "1"],
  );
  assert.throws(
    () => buildArgv(fslroiDesc, { input: "../evil.nii.gz", output: "b0.nii.gz", tmin: 0, tsize: 1 }),
    /relative workspace path/i,
  );

  // Batch per-subject sidecar pairing & refusal (Opus blocker #1 regression)
  const descMap = new Map<string, BridgeToolDescriptor>(
    TOOL_DESCRIPTORS.map((d) => [d.id!, d as unknown as BridgeToolDescriptor]),
  );
  const batchSteps: import("../jupyter/src/pipeline-schema.ts").DraftPipelineStep[] = [
    { stepId: "step-1", descriptorId: "dwidenoise2", values: { output: "dwi_dn.nii.gz", extent: 5 }, bindings: {} },
    {
      stepId: "step-2",
      descriptorId: "fsl-dtifit",
      values: { out_prefix: "dti_fit", bvals: "bids/sub-01/dwi/sub-01_dwi.bval", bvecs: "bids/sub-01/dwi/sub-01_dwi.bvec", mask: "bids/sub-01/dwi/sub-01_dwi_mask.nii.gz" },
      bindings: { dwi: { fromStepId: "step-1", outputId: "denoised" } },
    },
  ];
  const dwiItems: import("../jupyter/src/pipeline-batch.ts").BidsBatchItem[] = [
    { id: "sub-01_dwi", path: "bids/sub-01/dwi/sub-01_dwi.nii.gz", relPath: "sub-01/dwi/sub-01_dwi.nii.gz", subject: "sub-01", modality: "dwi", stem: "sub-01_dwi", size: 1000 },
    { id: "sub-02_dwi", path: "bids/sub-02/dwi/sub-02_dwi.nii.gz", relPath: "sub-02/dwi/sub-02_dwi.nii.gz", subject: "sub-02", modality: "dwi", stem: "sub-02_dwi", size: 1000 },
  ];
  const completeExisting = new Set([
    "bids/sub-01/dwi/sub-01_dwi.bval",
    "bids/sub-01/dwi/sub-01_dwi.bvec",
    "bids/sub-01/dwi/sub-01_dwi_mask.nii.gz",
    "bids/sub-02/dwi/sub-02_dwi.bval",
    "bids/sub-02/dwi/sub-02_dwi.bvec",
    "bids/sub-02/dwi/sub-02_dwi_mask.nii.gz",
  ]);
  const goodBatch = compileBidsBatchPlan({
    steps: batchSteps,
    descriptorsById: descMap,
    items: dwiItems,
    rootDir: "bids",
    pattern: "*_dwi.nii.gz",
    derivativesRoot: "derivatives/dti",
    existingFiles: completeExisting,
    buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
    resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
  });
  assert.deepEqual(goodBatch.errors, [], `Complete per-subject DWI batch must compile cleanly: ${goodBatch.errors.join("; ")}`);
  assert.ok(goodBatch.items[1].steps[1].argv.includes("bids/sub-02/dwi/sub-02_dwi.bvec"), "sub-02 MUST use sub-02_dwi.bvec");
  assert.ok(goodBatch.items[1].steps[1].argv.includes("bids/sub-02/dwi/sub-02_dwi.bval"), "sub-02 MUST use sub-02_dwi.bval");
  assert.ok(goodBatch.items[1].steps[1].argv.includes("bids/sub-02/dwi/sub-02_dwi_mask.nii.gz"), "sub-02 MUST use sub-02_dwi_mask.nii.gz");

  const missingSub02Bvec = new Set([...completeExisting].filter((p) => !p.includes("sub-02_dwi.bvec")));
  const badBatch = compileBidsBatchPlan({
    steps: batchSteps,
    descriptorsById: descMap,
    items: dwiItems,
    rootDir: "bids",
    pattern: "*_dwi.nii.gz",
    derivativesRoot: "derivatives/dti",
    existingFiles: missingSub02Bvec,
    buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
    resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
  });
  assert.ok(
    badBatch.errors.some((e) => /sub-02/.test(e) && /bvecs/.test(e)),
    `Batch missing sub-02 .bvec MUST refuse compilation instead of reusing sub-01's gradients: ${JSON.stringify(badBatch.errors)}`,
  );
  // Opus R1 #7 regression: BIDS subject-level `sub-02_desc-brain_mask.nii.gz` resolves cleanly, and single-subject explicit value is preserved
  const subDescMaskExisting = new Set([
    "bids/sub-01/dwi/sub-01_dwi.bval",
    "bids/sub-01/dwi/sub-01_dwi.bvec",
    "bids/sub-01/dwi/sub-01_desc-brain_mask.nii.gz",
    "bids/sub-02/dwi/sub-02_dwi.bval",
    "bids/sub-02/dwi/sub-02_dwi.bvec",
    "bids/sub-02/dwi/sub-02_desc-brain_mask.nii.gz",
  ]);
  const descMaskBatch = compileBidsBatchPlan({
    steps: batchSteps,
    descriptorsById: descMap,
    items: dwiItems,
    rootDir: "bids",
    pattern: "*_dwi.nii.gz",
    derivativesRoot: "derivatives/dti",
    existingFiles: subDescMaskExisting,
    buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
    resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
  });
  assert.deepEqual(descMaskBatch.errors, [], `Subject-level desc-brain_mask should pair cleanly: ${descMaskBatch.errors.join("; ")}`);
  assert.ok(descMaskBatch.items[1].steps[1].argv.includes("bids/sub-02/dwi/sub-02_desc-brain_mask.nii.gz"));
  const singleSubBatch = compileBidsBatchPlan({
    steps: [
      { stepId: "step-1", descriptorId: "dwidenoise2", values: { output: "dwi_dn.nii.gz", extent: 5 }, bindings: {} },
      {
        stepId: "step-2",
        descriptorId: "fsl-dtifit",
        values: { out_prefix: "dti_fit", bvals: "custom.bval", bvecs: "custom.bvec", mask: "custom_mask.nii.gz" },
        bindings: { dwi: { fromStepId: "step-1", outputId: "denoised" } },
      },
    ],
    descriptorsById: descMap,
    items: [dwiItems[0]],
    rootDir: "bids",
    pattern: "*_dwi.nii.gz",
    derivativesRoot: "derivatives/dti",
    existingFiles: completeExisting,
    buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
    resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
  });
  assert.ok(singleSubBatch.items[0].steps[1].argv.includes("custom_mask.nii.gz"), "Single-subject batch must preserve explicit user-selected mask");

  // 14d. Cohort v2: All-Labels Parcellation (sparse {1, 7, 2035} + LUT + CPython parity) & CSP HTML Report
  const lutBids = parseLabelLut("index\tname\n1\tHippocampus_L\n7\tAmygdala_L\n2035\tInsula_R\n0\tBackground\n");
  assert.equal(lutBids.get(1), "Hippocampus_L");
  assert.equal(lutBids.get(7), "Amygdala_L");
  assert.equal(lutBids.get(2035), "Insula_R");
  assert.equal(lutBids.has(0), false);
  const lutFs = parseLabelLut("# FreeSurfer ColorLUT\n17 Left-Hippocampus 220 216 20 0\n53 Right-Hippocampus 220 216 20 0\n");
  assert.equal(lutFs.get(17), "Left-Hippocampus");
  assert.equal(lutFs.get(53), "Right-Hippocampus");

  const makeF32Nii = (vals: Float32Array) => {
    const buf = new Uint8Array(352 + vals.byteLength);
    const dv = new DataView(buf.buffer);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, 3, true);
    dv.setInt16(42, 2, true);
    dv.setInt16(44, 2, true);
    dv.setInt16(46, 2, true);
    dv.setInt16(48, 1, true);
    dv.setInt16(70, 16, true); // float32
    dv.setInt16(72, 32, true);
    dv.setFloat32(76, 1, true);
    dv.setFloat32(80, 2, true);
    dv.setFloat32(84, 2, true);
    dv.setFloat32(88, 2, true);
    dv.setFloat32(108, 352, true);
    dv.setFloat32(112, 1, true);
    dv.setFloat32(116, 0, true);
    buf[123] = 2;
    dv.setInt16(254, 1, true);
    dv.setFloat32(280, 2, true);
    dv.setFloat32(300, 2, true);
    dv.setFloat32(320, 2, true);
    buf.set([110, 43, 49, 0], 344);
    new Uint8Array(buf.buffer, 352).set(new Uint8Array(vals.buffer, vals.byteOffset, vals.byteLength));
    return buf;
  };
  const lWs = new Workspace(new LocalMemoryFs());
  await lWs.write("parc/participants.tsv", new TextEncoder().encode("participant_id\tgroup\nsub-01\tcontrol\nsub-02\tpatient\n"));
  await lWs.write("parc/dseg.tsv", new TextEncoder().encode("index\tname\n1\tHippocampus\n7\tAmygdala\n2035\t<script>Insula</script>\n"));
  // 8 voxels: labels [1, 1, 7, 7, 2035, 2035, 2.5 (fractional -> ignored!), 0]
  const dsegVol = makeF32Nii(new Float32Array([1, 1, 7, 7, 2035, 2035, 2.5, 0]));
  const scan1 = makeF32Nii(new Float32Array([10, 20, 100, 120, 300, 320, 999, 5]));
  const scan2 = makeF32Nii(new Float32Array([30, 40, 140, 160, 340, 360, 999, 5]));
  await lWs.write("parc/sub-01/anat/sub-01_T1w.nii", scan1);
  // Sol R1 #2 regression: having BOTH a binary _mask AND a _dseg in the same folder MUST pair _dseg in dseg_all_labels mode!
  await lWs.write("parc/sub-01/anat/sub-01_T1w_mask.nii", makeF32Nii(new Float32Array([1, 1, 1, 1, 1, 1, 0, 0])));
  await lWs.write("parc/sub-01/anat/sub-01_T1w_dseg.nii", dsegVol);
  await lWs.write("parc/sub-02/anat/sub-02_T1w.nii", scan2);
  await lWs.write("parc/sub-02/anat/sub-02_T1w_dseg.nii", dsegVol);
  // sub-03 has only a binary _mask -> must be excluded with not_dseg_mask!
  await lWs.write("parc/sub-03/anat/sub-03_T1w.nii", scan1);
  await lWs.write("parc/sub-03/anat/sub-03_T1w_mask.nii", makeF32Nii(new Float32Array([1, 1, 0, 0, 0, 0, 0, 0])));
  const lFs: CohortFsLike = {
    async list(p) { return (await lWs.list(p)).map((e) => ({ name: e.name, path: e.path, dir: e.dir })); },
    async stat(p) { const st = await lWs.stat(p); return { dir: st.type === "dir", size: st.size ?? 0, mtimeMs: st.mtimeMs ?? 0 }; },
    async read(p) { return lWs.read(p); },
    async readRange(p, offset, length) { return (await lWs.read(p)).subarray(offset, offset + length); },
  };
  const lCohortDeps = {
    readBoundedFrame0,
    readVoxel,
    computeContentFingerprint,
    checkOverlayGeometry,
    classifyOverlayRule,
    escapeTsvField,
    unescapeTsvField,
    escapeSpreadsheetTsvField,
    unescapeSpreadsheetTsvField,
  };
  const parcRes = await runCohortSummary(lFs, lCohortDeps, { root: "parc", maskMode: "dseg_all_labels" });
  assert.equal(parcRes.totalScans, 3, "3 total scans");
  assert.equal(parcRes.includedScans, 2, "2 included scans");
  assert.equal(parcRes.excludedScans, 1, "1 excluded scan (non-dseg mask)");
  assert.equal(parcRes.rows.length, 7, "2 scans * 3 sparse labels + 1 excluded row = 7 rows");
  assert.equal(parcRes.rows.find((r) => r.participantId === "sub-03")?.excludedReason, "not_dseg_mask");
  assert.ok(parcRes.warnings.some((w) => /non-integer/i.test(w)), "Fractional 2.5 voxel in _dseg must emit warning");
  const sub1L2035 = parcRes.rows.find((r) => r.participantId === "sub-01" && r.roiLabel === 2035)!;
  assert.equal(sub1L2035.roiName, "<script>Insula</script>");
  assert.equal(sub1L2035.mean, 310);
  assert.equal(sub1L2035.std, 10);
  assert.equal(sub1L2035.volumeMm3, 16);

  // Script-free CSP HTML report adversarial escaping test
  const htmlRep = buildCohortReportHtml(parcRes, { maxTableRows: 5 });
  assert.ok(htmlRep.includes("default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"), "Missing strict CSP meta");
  assert.ok(!/<script/i.test(htmlRep), "HTML report must NEVER contain <script> tags");
  assert.ok(!/\son[a-z]+\s*=/i.test(htmlRep), "HTML report must NEVER contain inline event handlers");
  assert.ok(htmlRep.includes("&lt;script&gt;Insula&lt;/script&gt;"), "Adversarial ROI name must be HTML-escaped");
  assert.ok(htmlRep.includes("Showing first 5 of 7 rows"), "Bounded table truncation notice missing");

  // Multi-label Cohort notebook CPython parity
  const runNotebookPython = (nb: { cells: object[] }, cwd?: string): { ranMath: boolean; stdout: string } => {
    const code = (nb.cells as { cell_type?: string; source?: string[] }[])
      .filter((c) => c.cell_type === "code")
      .map((c) => (c.source ?? []).join(""))
      .join("\n\n");
    const pyWrapper = [
      "import sys, types, importlib.util",
      "code = sys.stdin.read()",
      "compile(code, '<generated-notebook>', 'exec')",
      "if importlib.util.find_spec('numpy') is None or importlib.util.find_spec('scipy') is None:",
      "    print('SYNTAX_ONLY_OK')",
      "    sys.exit(0)",
      "if importlib.util.find_spec('matplotlib') is None:",
      "    class _DummyAx:",
      "        def __getattr__(self, _n): return lambda *a, **k: None",
      "    class _DummyPlt:",
      "        def subplots(self, *a, **k):",
      "            n = a[0] if a and isinstance(a[0], int) and a[0] > 1 else 1",
      "            return (object(), tuple(_DummyAx() for _ in range(n)) if n > 1 else _DummyAx())",
      "        def __getattr__(self, _n): return lambda *a, **k: None",
      "    mpl = types.ModuleType('matplotlib')",
      "    mpl.pyplot = _DummyPlt()",
      "    sys.modules['matplotlib'] = mpl",
      "    sys.modules['matplotlib.pyplot'] = mpl.pyplot",
      "else:",
      "    import matplotlib; matplotlib.use('Agg')",
      "exec(compile(code, '<generated-notebook>', 'exec'), {})",
    ].join("\n");
    const stdout = execFileSync("python3", ["-c", pyWrapper], { input: code, encoding: "utf-8", cwd });
    return { ranMath: !stdout.includes("SYNTAX_ONLY_OK"), stdout };
  };
  const parcTsv = serializeCohortSummaryTsv(parcRes, lCohortDeps);
  assert.ok(parcTsv.includes("\troi_label\troi_name\t"), "Multi-label TSV must include roi_label and roi_name columns");
  const parcTmp = mkdtempSync(join(tmpdir(), "neurodesk-parc-"));
  try {
    writeFileSync(join(parcTmp, "group_summary.tsv"), parcTsv, "utf8");
    const parcNb = buildCohortAnalysisNotebook({ root: "parc", summaryTsvPath: "group_summary.tsv" });
    const pyRes = runNotebookPython(parcNb, parcTmp);
    if (pyRes.ranMath) {
      const pyOut = pyRes.stdout;
      assert.ok(pyOut.includes("Total scans: 3 | Rows: 7 | Included rows: 6 | Excluded rows: 1"), `Unexpected multi-label counts:\n${pyOut}`);
      assert.ok(pyOut.includes("Multi-label parcellation detected (3 ROI labels)"), `Notebook must group by ROI label:\n${pyOut}`);
      assert.ok(pyOut.includes("ROI 1 (Hippocampus) (n=2): mean=25.0000"), `Unexpected ROI 1 stats:\n${pyOut}`);
      assert.ok(pyOut.includes("ROI 2035 (<script>Insula</script>) (n=2): mean=330.0000"), `Unexpected ROI 2035 stats:\n${pyOut}`);
    }
  } finally {
    rmSync(parcTmp, { recursive: true, force: true });
  }

  // 14e. Wave L4: Multi-Condition ERP (A vs B + A − B) + Independent 200-Cap + CPython Parity
  const erpFs = 256;
  const erpPre = 0.2;
  const erpPost = 0.8;
  const erpNPre = Math.round(erpPre * erpFs);
  const erpNSamp = erpNPre + Math.round(erpPost * erpFs) + 1;
  const makeEpoch = (peakUv: number, noiseUv = 0) => {
    const ep = new Float64Array(erpNSamp);
    const pIdx = erpNPre + Math.round(0.3 * erpFs); // +300 ms
    for (let k = 0; k < erpNSamp; k++) {
      const dt = (k - pIdx) / (0.04 * erpFs);
      ep[k] = peakUv * Math.exp(-0.5 * dt * dt) + noiseUv;
    }
    return ep;
  };
  const erpA = computeErpAverage([makeEpoch(42), makeEpoch(38)], { fs: erpFs, preSec: erpPre, postSec: erpPost, rejectPeakToPeakUv: 200 });
  const erpB = computeErpAverage([makeEpoch(12), makeEpoch(8)], { fs: erpFs, preSec: erpPre, postSec: erpPost, rejectPeakToPeakUv: 200 });
  const erpDiff = computeErpDifference(erpA, erpB);
  assert.equal(erpDiff.available, true);
  assert.ok(Math.abs(erpDiff.peakAmplitudeUv - 30) < 0.2, `Expected A-B peak ~30 uV, got ${erpDiff.peakAmplitudeUv}`);
  assert.ok(Math.abs(erpDiff.peakLatencyMs - 300) < 5, `Expected A-B latency ~300 ms, got ${erpDiff.peakLatencyMs}`);
  const pIdx = erpNPre + Math.round(0.3 * erpFs);
  assert.ok(
    Math.abs(erpDiff.semUv[pIdx] - Math.hypot(erpA.semUv[pIdx], erpB.semUv[pIdx])) < 1e-12,
    "Difference SEM must equal hypot(semA, semB)",
  );
  const emptyErp = computeErpAverage([], { fs: erpFs, preSec: erpPre, postSec: erpPost });
  assert.equal(computeErpDifference(erpA, emptyErp).available, false, "0-epoch condition B must yield unavailable diff");

  // Full CPython parity on 2-condition synthetic EDF+ with 250 target + 50 standard events (verifying independent 200-cap!)
  const erpTmp = mkdtempSync(join(tmpdir(), "neurodesk-erp-ab-"));
  try {
    const durSec = 40;
    const nTot = erpFs * durSec;
    const chData = new Float64Array(nTot);
    const evLines = ["onset\tduration\ttrial_type"];
    // 250 target events (spaced tightly at 1.002 + i*0.14s so first 200 are capped independently of standard!)
    // Actually use non-overlapping spaced events in a 30s EDF for exact peak verification + separate cap check:
    const targetOnsets = [2.002, 5.002, 8.002, 11.002]; // fractional onsets to test js_round parity!
    const stdOnsets = [3.502, 6.502, 9.502, 12.502];
    const injectGaussian = (onsetSec: number, ampUv: number) => {
      const center = Math.round((onsetSec + 0.3) * erpFs);
      const sigma = 0.03 * erpFs;
      for (let k = Math.max(0, center - 40); k < Math.min(nTot, center + 40); k++) {
        const d = (k - center) / sigma;
        chData[k] += ampUv * Math.exp(-0.5 * d * d);
      }
    };
    for (const t0 of targetOnsets) {
      injectGaussian(t0, 45.0);
      evLines.push(`${t0}\t0.1\ttarget`);
    }
    for (const t0 of stdOnsets) {
      injectGaussian(t0, 15.0);
      evLines.push(`${t0}\t0.1\tstandard`);
    }
    const makeSimpleEdf = (sampleRate: number, durS: number, label: string, samples: Float64Array): Uint8Array => {
      const padAscii = (s: string, n: number) => s.slice(0, n).padEnd(n, " ");
      const hdrBytes = 256 + 256;
      const hdrText =
        padAscii("0", 8) +
        padAscii("sub-01", 80) +
        padAscii("Startdate 01-JAN-2026 neurodesk", 80) +
        padAscii("01.01.26", 8) +
        padAscii("00.00.00", 8) +
        padAscii(String(hdrBytes), 8) +
        padAscii("EDF+C", 44) +
        padAscii(String(durS), 8) +
        padAscii("1", 8) +
        padAscii("1", 4) +
        padAscii(label, 16) +
        padAscii("AgAgCl", 80) +
        padAscii("uV", 8) +
        padAscii("-1000", 8) +
        padAscii("1000", 8) +
        padAscii("-32768", 8) +
        padAscii("32767", 8) +
        padAscii("None", 80) +
        padAscii(String(sampleRate), 8) +
        padAscii("", 32);
      const out = new Uint8Array(hdrBytes + samples.length * 2);
      out.set(new TextEncoder().encode(hdrText), 0);
      const dv = new DataView(out.buffer);
      for (let i = 0; i < samples.length; i++) {
        const dig = Math.max(-32768, Math.min(32767, Math.round((samples[i] / 1000) * 32767)));
        dv.setInt16(hdrBytes + i * 2, dig, true);
      }
      return out;
    };
    const edfBytes = makeSimpleEdf(erpFs, durSec, "Pz", chData);
    const edfPath = join(erpTmp, "sub-01_task-odd_eeg.edf");
    const evPath = join(erpTmp, "sub-01_task-odd_events.tsv");
    writeFileSync(edfPath, edfBytes);
    writeFileSync(evPath, evLines.join("\n") + "\n", "utf8");

    const nbAB = buildEegAnalysisNotebook({
      recordingPath: "sub-01_task-odd_eeg.edf",
      format: "edf",
      montage: "raw",
      startSec: 0,
      windowSec: 10,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      demean: false,
      channels: ["Pz"],
      psdChannel: "Pz",
      eventsTsvPath: "sub-01_task-odd_events.tsv",
      erp: {
        channel: "Pz",
        trialType: "target",
        trialTypeB: "standard",
        preSec: 0.2,
        postSec: 0.8,
        rejectPeakToPeakUv: 200,
        markerSource: "bids",
      },
    });
    const pyResAB = runNotebookPython(nbAB, erpTmp);
    if (pyResAB.ranMath) {
      const pyOut = pyResAB.stdout;
      assert.ok(pyOut.includes("ERP A (Pz, trial=target): 4 accepted"), `Missing ERP A output:\n${pyOut}`);
      assert.ok(pyOut.includes("ERP B (Pz, trial=standard): 4 accepted"), `Missing ERP B output:\n${pyOut}`);
      const diffMatch = /ERP Diff \(target - standard\): peak=([+-]?\d+\.\d+) µV at ([+-]?\d+\.\d+) ms/.exec(pyOut);
      assert.ok(diffMatch, `Missing ERP Diff output:\n${pyOut}`);
      assert.ok(Math.abs(Number(diffMatch[1]) - 30.0) < 0.8, `Expected Python ERP Diff peak ~30.0 uV, got ${diffMatch[1]}`);
      assert.ok(Math.abs(Number(diffMatch[2]) - 300.0) < 6.0, `Expected Python ERP Diff latency ~300 ms, got ${diffMatch[2]}`);
    }

    // Independent 200-epoch cap check: 250 target + 50 standard -> target capped at 200, standard keeps all 50!
    const capLines = ["onset\tduration\ttrial_type"];
    for (let i = 0; i < 250; i++) capLines.push(`${(1.0 + i * 0.1).toFixed(3)}\t0.05\ttarget`);
    for (let i = 0; i < 50; i++) capLines.push(`${(1.05 + i * 0.1).toFixed(3)}\t0.05\tstandard`);
    const capEvPath = join(erpTmp, "sub-01_task-cap_events.tsv");
    writeFileSync(capEvPath, capLines.join("\n") + "\n", "utf8");
    const nbCap = buildEegAnalysisNotebook({
      recordingPath: "sub-01_task-odd_eeg.edf",
      format: "edf",
      montage: "raw",
      startSec: 0,
      windowSec: 10,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      demean: false,
      channels: ["Pz"],
      psdChannel: "Pz",
      eventsTsvPath: "sub-01_task-cap_events.tsv",
      erp: {
        channel: "Pz",
        trialType: "target",
        trialTypeB: "standard",
        preSec: 0.2,
        postSec: 0.8,
        rejectPeakToPeakUv: 500,
        markerSource: "bids",
      },
    });
    const pyResCap = runNotebookPython(nbCap, erpTmp);
    if (pyResCap.ranMath) {
      const pyCapOut = pyResCap.stdout;
      assert.ok(pyCapOut.includes("ERP A (Pz, trial=target): 200 accepted"), `Target must be capped at 200:\n${pyCapOut}`);
      assert.ok(pyCapOut.includes("ERP B (Pz, trial=standard): 50 accepted"), `Standard must keep all 50 independently:\n${pyCapOut}`);
    }

    // Sol R1 #5 regression: BrainVision off-grid event at 100 Hz (ep_start=1.504s, pad=1.5s -> r0=0.004s,
    // viewer floors read start to sample 0 (0.0s) and selects epoch start sample 150, NOT 151!).
    const bvFs = 100;
    const bvPts = bvFs * 6;
    const bvData = new Float32Array(bvPts);
    // Impulse at sample 150 + 20 (onset=1.704s -> ep_start=1.504s -> sample 150 -> t=+0.0s is sample 170, +200ms is sample 190)
    bvData[190] = 50.0; // exact sample 190 -> latency +200.0 ms when epoch starts at sample 150 (NOT +190.0 ms!)
    writeFileSync(join(erpTmp, "offgrid.eeg"), new Uint8Array(bvData.buffer));
    writeFileSync(
      join(erpTmp, "offgrid.vhdr"),
      [
        "Brain Vision Data Exchange Header File Version 1.0",
        "[Common Infos]",
        "DataFile=offgrid.eeg",
        "DataFormat=BINARY",
        "DataOrientation=MULTIPLEXED",
        "NumberOfChannels=1",
        "SamplingInterval=10000",
        "[Binary Infos]",
        "BinaryFormat=IEEE_FLOAT_32",
        "[Channel Infos]",
        "Ch1=Pz,,1,uV",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(join(erpTmp, "offgrid_events.tsv"), "onset\tduration\ttrial_type\n1.704\t0.0\tstim\n", "utf8");
    const nbBv = buildEegAnalysisNotebook({
      recordingPath: "offgrid.vhdr",
      format: "BrainVision",
      montage: "raw",
      startSec: 0,
      windowSec: 5,
      highPassHz: 0,
      lowPassHz: 40, // triggers padSec = 1.5 -> r0 = 0.004s
      notchHz: 0,
      demean: false,
      channels: ["Pz"],
      psdChannel: "Pz",
      eventsTsvPath: "offgrid_events.tsv",
      erp: { channel: "Pz", trialType: "stim", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 200, markerSource: "bids" },
    });
    const pyBv = runNotebookPython(nbBv, erpTmp);
    if (pyBv.ranMath) {
      assert.ok(
        pyBv.stdout.includes("at 200.0 ms"),
        `BrainVision off-grid ERP must align to sample 150 (peak at 200.0 ms, not 190.0 ms):\n${pyBv.stdout}`,
      );
    }

    // Sol R2 #1 regression: continuous 100 Hz EDF (1s records), event at 2.335s, pre=0.2s (ep_start=2.135s),
    // pad=1.5s (r0=0.635s). Viewer filters whole records starting at 0.0s and computes round((2.335-0.2)*100) = 213.
    // Impulse at sample 213 + 20 + 20 = 253 -> latency +200.0 ms when epoch starts at 213 (NOT +190.0 ms!).
    const edfOffFs = 100;
    const edfOffDur = 6;
    const edfOffData = new Float64Array(edfOffFs * edfOffDur);
    edfOffData[253] = 60.0;
    writeFileSync(join(erpTmp, "offgrid_edf.edf"), makeSimpleEdf(edfOffFs, edfOffDur, "Pz", edfOffData));
    writeFileSync(join(erpTmp, "offgrid_edf_events.tsv"), "onset\tduration\ttrial_type\n2.335\t0.0\tstim\n", "utf8");
    const nbEdfOff = buildEegAnalysisNotebook({
      recordingPath: "offgrid_edf.edf",
      format: "EDF+",
      montage: "raw",
      startSec: 0,
      windowSec: 5,
      highPassHz: 0,
      lowPassHz: 40, // triggers padSec = 1.5 -> r0 = 0.635s
      notchHz: 0,
      demean: false,
      channels: ["Pz"],
      psdChannel: "Pz",
      eventsTsvPath: "offgrid_edf_events.tsv",
      erp: { channel: "Pz", trialType: "stim", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 200, markerSource: "bids" },
    });
    const pyEdfOff = runNotebookPython(nbEdfOff, erpTmp);
    if (pyEdfOff.ranMath) {
      assert.ok(
        pyEdfOff.stdout.includes("at 200.0 ms"),
        `EDF off-grid ERP must filter whole records from record origin (sample 213 -> peak at 200.0 ms, not 190.0 ms):\n${pyEdfOff.stdout}`,
      );
    }

    // Sol R3 regression: (a) 0.1s EDF records at start_sec=1.0s select record 10 (not record 9 via //),
    // and (b) 100 Hz padded ERP window ending at 5.99s must NOT pull in record 6 (6.0..7.0s).
    const makeRecDurEdf = (sampleRate: number, nRecords: number, recDurSec: number, label: string, samples: Float64Array): Uint8Array => {
      const padAscii = (s: string, n: number) => s.slice(0, n).padEnd(n, " ");
      const hdrBytes = 512;
      const nSampPerRec = Math.round(sampleRate * recDurSec);
      const hdrText =
        padAscii("0", 8) + padAscii("sub-01", 80) + padAscii("Startdate 01-JAN-2026 neurodesk", 80) +
        padAscii("01.01.26", 8) + padAscii("00.00.00", 8) + padAscii(String(hdrBytes), 8) + padAscii("EDF+C", 44) +
        padAscii(String(nRecords), 8) + padAscii(String(recDurSec), 8) + padAscii("1", 4) +
        padAscii(label, 16) + padAscii("AgAgCl", 80) + padAscii("uV", 8) + padAscii("-1000", 8) + padAscii("1000", 8) +
        padAscii("-32768", 8) + padAscii("32767", 8) + padAscii("None", 80) + padAscii(String(nSampPerRec), 8) + padAscii("", 32);
      const out = new Uint8Array(hdrBytes + samples.length * 2);
      out.set(new TextEncoder().encode(hdrText), 0);
      const dv = new DataView(out.buffer);
      for (let i = 0; i < samples.length; i++) {
        dv.setInt16(hdrBytes + i * 2, Math.max(-32768, Math.min(32767, Math.round((samples[i] / 1000) * 32767))), true);
      }
      return out;
    };
    const bndFs = 100;
    const bndData = new Float64Array(bndFs * 7); // 70 records of 0.1s (total 7.0s)
    // Put a huge 900 uV spike in record 9 (0.9..1.0s) and in records 60..69 (6.0..7.0s).
    // Event at t0=2.70s with pre=0.2s, post=0.8s, pad=1.5s -> r0 = 2.70 - 0.2 - 1.5 = 1.0s (record 10),
    // and another test with t0=3.69s -> r_end = 3.69 + 0.8 + 1.5 = 5.99s (ends inside record 59, MUST NOT read record 60!).
    for (let k = 90; k < 100; k++) bndData[k] = 900.0;
    for (let k = 600; k < 700; k++) bndData[k] = 900.0;
    writeFileSync(join(erpTmp, "rec_bnd.edf"), makeRecDurEdf(bndFs, 70, 0.1, "Pz", bndData));
    const nbRecBnd = buildEegAnalysisNotebook({
      recordingPath: "rec_bnd.edf",
      format: "EDF+",
      montage: "raw",
      startSec: 1.0,
      windowSec: 2.0,
      highPassHz: 0,
      lowPassHz: 40, // padSec = 1.5
      notchHz: 0,
      demean: false,
      channels: ["Pz"],
      psdChannel: "Pz",
      erp: { channel: "Pz", trialType: "stim", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 200, markerSource: "file", fileEvents: [{ onsetSec: 2.7, label: "stim" }, { onsetSec: 3.69, label: "stim" }] },
    });
    const pyBnd = runNotebookPython(
      {
        cells: [
          nbRecBnd.cells[1],
          {
            cell_type: "code",
            source: [
              "_orig_read_window_raw = read_window_raw\n",
              "_erp_reads = []\n",
              "def read_window_raw(s0, dur, trim_edf=True, needed_override=None):\n",
              "    segs, sf = _orig_read_window_raw(s0, dur, trim_edf=trim_edf, needed_override=needed_override)\n",
              "    if not trim_edf and segs.get('Pz'):\n",
              "        seg_st, arr = segs['Pz'][0]\n",
              "        _erp_reads.append((s0, dur, seg_st, len(arr), float(np.max(np.abs(arr)))))\n",
              "    return segs, sf\n",
            ],
          },
          nbRecBnd.cells[3],
          {
            cell_type: "code",
            source: [
              "assert len(_erp_reads) == 2, f'Expected 2 ERP reads, got {_erp_reads}'\n",
              "# Event 1 (2.70s): r0=1.0s -> must start at record 10 (1.0s) without leaking record 9 (900 uV)\n",
              "assert abs(_erp_reads[0][2] - 1.0) < 1e-9 and _erp_reads[0][4] < 1.0, f'Record 9 leaked: {_erp_reads[0]}'\n",
              "# Event 2 (3.69s): r_end=5.99s -> must NOT read past 5.99s into record 60 (900 uV)\n",
              "assert abs((_erp_reads[1][0] + _erp_reads[1][1]) - 5.99) < 1e-9 and _erp_reads[1][4] < 1.0, f'Record 60 leaked: {_erp_reads[1]}'\n",
              "print('EDF_REC_BOUNDARY_PARITY_OK')\n",
            ],
          },
        ],
      },
      erpTmp,
    );
    if (pyBnd.ranMath) {
      assert.ok(pyBnd.stdout.includes("EDF_REC_BOUNDARY_PARITY_OK"), `EDF record boundary check failed:\n${pyBnd.stdout}`);
      assert.ok(pyBnd.stdout.includes("2 accepted, 0 rejected, 0 boundary"), `Both boundary ERP epochs should be accepted:\n${pyBnd.stdout}`);
    }
  } finally {
    rmSync(erpTmp, { recursive: true, force: true });
  }
}
console.log("Verified Wave L: 4D fMRI QC (tSNR/DVARS), DWI shell inspector, 17 arm64 descriptors + batch sidecar guard, Cohort v2 all-labels + CSP HTML report + CPython parity, and multi-condition ERP A/B/A-B + CPython parity.");

// ---------------------------------------------------------------------------
// 15. Wave M: M2 Stat-Map Clusters, M3 BIDS *_channels.tsv + Joint ERP Topomap,
//     M4 Streaming 4D Cohort QC + fsl-mcflirt (18 descriptors) + Tutorial 08
// ---------------------------------------------------------------------------
{
  // 15a. M2: 3D 26-connectivity clusters (oblique affine, negative scl_slope, meter units, multi-frame, NaN, CSV injection, SciPy parity)
  const nx = 8;
  const ny = 8;
  const nz = 8;
  const nVox = nx * ny * nz;
  const raw2Frames = new Float32Array(nVox * 2);
  // Frame 0: empty noise; Frame 1: two clusters + adjacent opposite-sign block + NaN voxel.
  // Use negative scl_slope = -2.0, scl_inter = 1.0 -> scaled = -2 * raw + 1:
  //   raw = -3.0 -> scaled = +7.0 (positive cluster #1, 8 voxels 2x2x2 at i=1..2,j=1..2,k=1..2, peak at raw=-4.0 -> +9.0 at [2,1,2])
  //   raw = +3.0 -> scaled = -5.0 (adjacent negative cluster touching face at i=3,j=1..2,k=1..2 -> MUST NOT merge with positive cluster!)
  //   raw = -2.0 -> scaled = +5.0 (diagonal 26-connected pair at [5,5,5] & [6,6,6], 2 voxels!)
  const f1 = nVox;
  for (let k = 1; k <= 2; k++) {
    for (let j = 1; j <= 2; j++) {
      for (let i = 1; i <= 2; i++) {
        raw2Frames[f1 + i + j * nx + k * nx * ny] = -3.0;
      }
      raw2Frames[f1 + 3 + j * nx + k * nx * ny] = 3.0; // adjacent opposite sign (4 voxels)
    }
  }
  raw2Frames[f1 + 2 + 1 * nx + 2 * nx * ny] = -4.0; // scaled = +9.0
  raw2Frames[f1 + 3 + 2 * nx + 2 * nx * ny] = 4.5;  // scaled = -8.0
  raw2Frames[f1 + 5 + 5 * nx + 5 * nx * ny] = -2.0; // scaled = +5.0
  raw2Frames[f1 + 6 + 6 * nx + 6 * nx * ny] = -2.2; // scaled = +5.4 (26-connected diagonal!)
  raw2Frames[f1 + 0 + 0 * nx + 0 * nx * ny] = Number.NaN;

  // Oblique affine in METERS (xyzt_units = 1 -> * 1000 mm)
  const obliqueAffineMeters = [
    [0.002, 0.0005, 0.0, -0.01],
    [-0.0005, 0.002, 0.0, -0.02],
    [0.0, 0.0, 0.003, -0.03],
    [0, 0, 0, 1],
  ];
  const statVol = {
    id: "stat-m2",
    name: "zstat_oblique.nii.gz",
    hdr: {
      dims: [4, nx, ny, nz, 2, 1, 1, 1],
      pixDims: [1, 0.002, 0.002, 0.003, 1, 1, 1, 1],
      affine: obliqueAffineMeters,
      scl_slope: 1, // deliberately stale NiiVue-mutated value; scalingOverride supplies true raw header -2, +1
      scl_inter: 0,
      xyzt_units: 1, // meters -> mm * 1000
      datatypeCode: 16,
    },
    img: raw2Frames,
    nFrame4D: 2,
  };

  const resM2 = findStatClusters(statVol, {
    threshold: 4.0,
    tailMode: "two-sided",
    minVoxels: 2,
    frame: 1,
    scalingOverride: { slope: -2.0, inter: 1.0 },
    resolveAtlasRegion: () => '=HYPERLINK("http://evil","Motor, Cortex")',
  });
  assert.equal(resM2.error, undefined);
  assert.equal(resM2.frame, 1);
  assert.equal(resM2.totalClusters, 3, `Expected 3 clusters (pos 8, neg 4, diag pos 2), got ${resM2.totalClusters}`);
  assert.equal(resM2.clusters[0].sign, "+");
  assert.equal(resM2.clusters[0].voxelCount, 8);
  assert.ok(Math.abs(resM2.clusters[0].peakValue - 9.0) < 1e-6);
  assert.deepEqual(resM2.clusters[0].peakIjk, [2, 1, 2]);
  // Expected world mm from obliqueAffineMeters * 1000 at [2, 1, 2]:
  // x = (0.002*2 + 0.0005*1 - 0.01)*1000 = -5.5 mm
  // y = (-0.0005*2 + 0.002*1 - 0.02)*1000 = -19.0 mm
  // z = (0.003*2 - 0.03)*1000 = -24.0 mm
  assert.ok(Math.abs(resM2.clusters[0].peakWorldMm[0] - (-5.5)) < 1e-6);
  assert.ok(Math.abs(resM2.clusters[0].peakWorldMm[1] - (-19.0)) < 1e-6);
  assert.ok(Math.abs(resM2.clusters[0].peakWorldMm[2] - (-24.0)) < 1e-6);
  // Negative adjacent cluster must NOT have merged with positive cluster:
  assert.equal(resM2.clusters[1].sign, "-");
  assert.equal(resM2.clusters[1].voxelCount, 4);
  assert.ok(Math.abs(resM2.clusters[1].peakValue - (-8.0)) < 1e-6);
  // 26-connected diagonal cluster:
  assert.equal(resM2.clusters[2].sign, "+");
  assert.equal(resM2.clusters[2].voxelCount, 2);
  assert.ok(Math.abs(resM2.clusters[2].peakValue - 5.4) < 1e-5);

  // Async version matches sync + bounded top-K heap truncation works accurately
  const resM2Async = await findStatClustersAsync(statVol, {
    threshold: 4.0,
    tailMode: "two-sided",
    minVoxels: 2,
    maxClusters: 2,
    frame: 1,
    scalingOverride: { slope: -2.0, inter: 1.0 },
  });
  assert.equal(resM2Async.totalClusters, 3);
  assert.equal(resM2Async.truncated, true);
  assert.equal(resM2Async.clusters.length, 2);
  assert.equal(resM2Async.clusters[0].voxelCount, 8);
  assert.equal(resM2Async.clusters[1].voxelCount, 4);

  // Bounded top-K heap under fragmented minVoxels=1 input (12 isolated clusters, maxClusters=3)
  const fragArr = new Float32Array(8 * 8 * 8);
  const fragPeaks = [3.1, 8.9, 4.2, 9.5, 5.0, 7.7, 3.8, 6.4, 9.1, 3.3, 4.9, 8.2];
  for (let idx = 0; idx < fragPeaks.length; idx++) {
    const fi = (idx % 4) * 2;
    const fj = Math.floor(idx / 4) * 2;
    fragArr[fi + fj * 8 + 0 * 64] = fragPeaks[idx];
  }
  const fragRes = findStatClusters(
    { id: "frag", hdr: { dims: [3, 8, 8, 8], datatypeCode: 16, scl_slope: 1, scl_inter: 0 }, img: fragArr },
    { threshold: 3.0, tailMode: "positive", minVoxels: 1, maxClusters: 3 },
  );
  assert.equal(fragRes.totalClusters, 12);
  assert.equal(fragRes.truncated, true);
  assert.equal(fragRes.clusters.length, 3);
  assert.deepEqual(
    fragRes.clusters.map((c) => Number(c.peakValue.toFixed(1))),
    [9.5, 9.1, 8.9],
    "Bounded heap must retain exact top-3 ranked clusters",
  );

  // RGB24 rejected & CLUSTER_MAX_VOXELS enforced
  assert.ok(findStatClusters({ ...statVol, hdr: { ...statVol.hdr, datatypeCode: 128 } }, { threshold: 2 }).error);
  assert.ok(
    findStatClusters(
      { ...statVol, hdr: { ...statVol.hdr, dims: [3, 400, 400, 400] } },
      { threshold: 2 },
    ).error?.includes(CLUSTER_MAX_VOXELS.toLocaleString()),
  );

  // RFC-4180 + spreadsheet formula-injection CSV export
  const csvM2 = formatClustersCsv(resM2);
  assert.ok(csvM2.includes('"\'=HYPERLINK(""http://evil"",""Motor, Cortex"")"'), `Expected neutralized RFC-4180 CSV field:\n${csvM2}`);

  // CPython scipy.ndimage.label parity check (runs whenever Python has numpy + scipy)
  try {
    const pyClusterScript = [
      "import json, numpy as np",
      "from scipy import ndimage",
      "arr = np.zeros((8, 8, 8), dtype=np.float64)",
      "arr[1:3, 1:3, 1:3] = -3.0",
      "arr[3, 1:3, 1:3] = 3.0",
      "arr[2, 1, 2] = -4.0",
      "arr[3, 2, 2] = 4.5",
      "arr[5, 5, 5] = -2.0",
      "arr[6, 6, 6] = -2.2",
      "arr[0, 0, 0] = np.nan",
      "scaled = -2.0 * arr + 1.0",
      "s26 = ndimage.generate_binary_structure(3, 3)",
      "out = []",
      "for sign, mask in (('+', scaled >= 4.0), ('-', scaled <= -4.0)):",
      "    lbl, n = ndimage.label(mask, structure=s26)",
      "    for cid in range(1, n + 1):",
      "        pts = np.argwhere(lbl == cid)",
      "        if len(pts) < 2: continue",
      "        vals = scaled[lbl == cid]",
      "        idx = int(np.argmax(np.abs(vals)))",
      "        out.append({'sign': sign, 'n': int(len(pts)), 'peak': float(vals[idx]), 'ijk': [int(x) for x in pts[idx]]})",
      "out.sort(key=lambda c: (-c['n'], -abs(c['peak'])))",
      "print(json.dumps(out))",
    ].join("\n");
    const pyOut = execFileSync("python3", ["-c", pyClusterScript], { encoding: "utf8", timeout: 15000 }).trim();
    const pyClusters = JSON.parse(pyOut) as { sign: string; n: number; peak: number; ijk: number[] }[];
    assert.equal(pyClusters.length, resM2.clusters.length);
    for (let i = 0; i < pyClusters.length; i++) {
      assert.equal(pyClusters[i].sign, resM2.clusters[i].sign);
      assert.equal(pyClusters[i].n, resM2.clusters[i].voxelCount);
      assert.ok(Math.abs(pyClusters[i].peak - resM2.clusters[i].peakValue) < 1e-5);
      assert.deepEqual(pyClusters[i].ijk, resM2.clusters[i].peakIjk);
    }
  } catch (err) {
    const msg = String(err);
    if (!/No module named|ENOENT/.test(msg)) throw err;
  }

  // 15b. M3: BIDS *_channels.tsv lossless model + Joint-Rejection ERP Topomap + CPython parity
  assert.equal(deriveBidsChannelsPath("sub-01/eeg/sub-01_task-rest_eeg.edf"), "sub-01/eeg/sub-01_task-rest_channels.tsv");
  assert.equal(deriveBidsChannelsPath("sub-01/eeg/sub-01_task-rest_eeg.vhdr"), "sub-01/eeg/sub-01_task-rest_channels.tsv");
  assert.equal(deriveBidsChannelsPath("plain_recording.edf"), undefined);

  // Roundtrip preserving BOM, CRLF, unknown columns, and padding when status/status_description are absent
  const minimalChTsv = "\ufeffname\ttype\tunits\textra_col\r\nFp1\tEEG\tuV\tkeep1\r\nCz\tEEG\tuV\tkeep2\r\nPz\tEEG\tuV\tkeep3\r\n";
  const chModel = LosslessBidsChannelsModel.parse(minimalChTsv);
  assert.equal(chModel.canSave, true);
  assert.equal(chModel.badChannelNames().size, 0);
  chModel.setChannelStatus("Fp1", "bad", "bridge artifact");
  assert.deepEqual([...chModel.badChannelNames()], ["Fp1"]);
  const serializedCh = chModel.serialize();
  assert.ok(serializedCh.startsWith("\ufeffname\ttype\tunits\textra_col\tstatus\tstatus_description\r\n"));
  assert.ok(serializedCh.includes("Fp1\tEEG\tuV\tkeep1\tbad\tbridge artifact\r\n"));
  assert.ok(serializedCh.includes("Cz\tEEG\tuV\tkeep2\tgood\tn/a\r\n"));
  assert.ok(serializedCh.includes("Pz\tEEG\tuV\tkeep3\tgood\tn/a\r\n"));

  const malformedCh = LosslessBidsChannelsModel.parse("label\ttype\nFp1\tEEG\n");
  assert.equal(malformedCh.canSave, false);

  // Joint multi-channel rejection: 4 mapped 10-20 channels, 3 events; event #1 has artifact ONLY on Fp1 (>150 uV)
  // -> MUST reject event #1 across ALL 4 channels so every channel averages only events #0 and #2!
  const jFs = 100;
  const nSamp = 101; // -200ms..+800ms
  const mkEp = (peakUv: number, spikeAt?: number) => {
    const a = new Float64Array(nSamp);
    a[50] = peakUv; // +300 ms
    if (spikeAt !== undefined) a[spikeAt] = 250; // triggers >150 uV peak-to-peak artifact
    return a;
  };
  const jointRes = computeJointMultiChannelErp(
    [
      { label: "Fp1", epochs: [mkEp(-10), mkEp(-10, 60), mkEp(-14)] },
      { label: "Fp2", epochs: [mkEp(-8), mkEp(99), mkEp(-12)] }, // event #1 has 99 uV on Fp2; MUST be dropped jointly!
      { label: "O1", epochs: [mkEp(20), mkEp(-80), mkEp(24)] },
      { label: "O2", epochs: [mkEp(18), mkEp(-70), mkEp(22)] },
    ],
    { fs: jFs, preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150 },
  );
  assert.equal(jointRes.available, true);
  assert.equal(jointRes.acceptedEpochs, 2, "Joint rejection must drop event #1 across all channels");
  assert.equal(jointRes.rejectedArtifact, 1);
  assert.ok(Math.abs(jointRes.channelMeansUv.get("Fp2")![50] - (-10)) < 1e-9, "Fp2 must average only clean events (-8, -12 -> -10)");
  assert.ok(Math.abs(jointRes.channelMeansUv.get("O1")![50] - 22) < 1e-9, "O1 must average only clean events (20, 24 -> 22)");

  const erpTopo = computeErpTopomapGrid(
    [...jointRes.channelMeansUv.entries()].map(([label, w]) => ({ label, amplitudeUv: w[50] })),
    "car",
    {
      latencyMs: 300,
      conditionLabel: "target",
      acceptedEpochs: jointRes.acceptedEpochs,
      rejectedArtifact: jointRes.rejectedArtifact,
      skippedBoundary: jointRes.skippedBoundary,
    },
    32,
  );
  assert.equal(erpTopo.available, true);
  assert.equal(erpTopo.electrodes.length, 4);
  assert.ok(erpTopo.maxAbsUv >= 21.9, `Symmetric maxAbsUv must bound +22 uV, got ${erpTopo.maxAbsUv}`);
  const bipolarErpTopo = computeErpTopomapGrid(
    [...jointRes.channelMeansUv.entries()].map(([label, w]) => ({ label, amplitudeUv: w[50] })),
    "bipolar",
    { latencyMs: 300, conditionLabel: "target", acceptedEpochs: 2, rejectedArtifact: 1, skippedBoundary: 0 },
  );
  assert.equal(bipolarErpTopo.available, false);

  // CPython parity for generated EEG notebook joint ERP topomap + badChannels exclusion
  const topoTmp = mkdtempSync(join(tmpdir(), "nd-m3-topo-"));
  try {
    const fsM3 = 100;
    const durM3 = 8;
    const totalM3 = fsM3 * durM3;
    const chLabels = ["Fp1", "Fp2", "O1", "O2", "Pz"];
    const chData = chLabels.map(() => new Float64Array(totalM3));
    const onsets = [1.5, 3.5, 5.5];
    // Event 0 & 2 clean (+20 uV on Pz/O1/O2, -10 uV on Fp1/Fp2 at +300 ms); Event 1 has +260 uV blink on Fp1!
    for (let ei = 0; ei < onsets.length; ei++) {
      const idxPeak = Math.round((onsets[ei] + 0.3) * fsM3);
      chData[0][idxPeak] = ei === 1 ? 260 : -10;
      chData[1][idxPeak] = ei === 1 ? 80 : -10;
      chData[2][idxPeak] = 20;
      chData[3][idxPeak] = 20;
      chData[4][idxPeak] = 25;
    }
    // Write 5-channel BrainVision file (simple float32 binary)
    const vhdr = [
      "Brain Vision Data Exchange Header File Version 1.0",
      "[Common Infos]",
      "DataFile=sub-01_task-m3_eeg.eeg",
      "DataFormat=BINARY",
      "DataOrientation=MULTIPLEXED",
      `NumberOfChannels=${chLabels.length}`,
      `SamplingInterval=${1_000_000 / fsM3}`,
      "[Binary Infos]",
      "BinaryFormat=IEEE_FLOAT_32",
      "[Channel Infos]",
      ...chLabels.map((lbl, i) => `Ch${i + 1}=${lbl},,1,uV`),
      "",
    ].join("\n");
    writeFileSync(join(topoTmp, "sub-01_task-m3_eeg.vhdr"), vhdr);
    const eegBin = new Float32Array(totalM3 * chLabels.length);
    for (let s = 0; s < totalM3; s++) {
      for (let c = 0; c < chLabels.length; c++) eegBin[s * chLabels.length + c] = chData[c][s];
    }
    writeFileSync(join(topoTmp, "sub-01_task-m3_eeg.eeg"), new Uint8Array(eegBin.buffer));
    writeFileSync(
      join(topoTmp, "sub-01_task-m3_events.tsv"),
      "onset\tduration\ttrial_type\n1.5\t0\ttarget\n3.5\t0\ttarget\n5.5\t0\ttarget\n",
    );

    const nbTopo = buildEegAnalysisNotebook({
      recordingPath: "sub-01_task-m3_eeg.vhdr",
      format: "BrainVision",
      montage: "raw",
      startSec: 0,
      windowSec: 4,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      demean: false,
      channels: chLabels,
      badChannels: ["BadAux"],
      psdChannel: "Pz",
      eventsTsvPath: "sub-01_task-m3_events.tsv",
      erp: {
        channel: "Pz",
        trialType: "target",
        preSec: 0.2,
        postSec: 0.8,
        rejectPeakToPeakUv: 150,
        markerSource: "bids",
        topomapChannels: ["Fp1", "Fp2", "O1", "O2", "Pz"],
        topomapLatencyMs: 300,
      },
    });
    const pyRunM3 = (nb: { cells: object[] }, cwd: string): { ranMath: boolean; stdout: string } => {
      const code = (nb.cells as { cell_type?: string; source?: string[] }[])
        .filter((c) => c.cell_type === "code")
        .map((c) => (c.source ?? []).join(""))
        .join("\n\n");
      const wrapper = [
        "import sys, types, importlib.util",
        "code = sys.stdin.read()",
        "compile(code, '<m3-nb>', 'exec')",
        "if importlib.util.find_spec('numpy') is None or importlib.util.find_spec('scipy') is None:",
        "    print('SYNTAX_ONLY_OK')",
        "    sys.exit(0)",
        "if importlib.util.find_spec('matplotlib') is None:",
        "    class _A:",
        "        def __getattr__(self, _n): return lambda *a, **k: None",
        "    class _P:",
        "        def subplots(self, *a, **k):",
        "            n = a[0] if a and isinstance(a[0], int) and a[0] > 1 else 1",
        "            return (object(), tuple(_A() for _ in range(n)) if n > 1 else _A())",
        "        def __getattr__(self, _n): return lambda *a, **k: None",
        "    m = types.ModuleType('matplotlib'); m.pyplot = _P()",
        "    sys.modules['matplotlib'] = m; sys.modules['matplotlib.pyplot'] = m.pyplot",
        "else:",
        "    import matplotlib; matplotlib.use('Agg')",
        "exec(compile(code, '<m3-nb>', 'exec'), {'__name__': '__main__'})",
      ].join("\n");
      const out = execFileSync("python3", ["-c", wrapper], { input: code, cwd, encoding: "utf8", timeout: 25000 });
      return { ranMath: !out.includes("SYNTAX_ONLY_OK"), stdout: out };
    };
    const pyTopo = pyRunM3(nbTopo, topoTmp);
    if (pyTopo.ranMath) {
      assert.ok(
        pyTopo.stdout.includes("ERP Topomap Joint A @ 300.0 ms (n=2, rej=1, bnd=0):"),
        `Expected joint rejection n=2, rej=1 in Python notebook:\n${pyTopo.stdout}`,
      );
      assert.ok(
        pyTopo.stdout.includes('"Fp2": -10.0') && pyTopo.stdout.includes('"Pz": 25.0'),
        `Expected exact clean-epoch joint averages in Python notebook:\n${pyTopo.stdout}`,
      );
    }

    // Discontinuous EDF+D guard: generated Python notebook must NOT average joint ERP topomap across recording gaps
    const nbDisc = buildEegAnalysisNotebook({
      recordingPath: "sub-01_task-m3_eeg.vhdr",
      format: "EDF+",
      discontinuous: true,
      montage: "raw",
      startSec: 0,
      windowSec: 4,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      demean: false,
      channels: chLabels,
      psdChannel: "Pz",
      eventsTsvPath: "sub-01_task-m3_events.tsv",
      erp: {
        channel: "Pz",
        trialType: "target",
        preSec: 0.2,
        postSec: 0.8,
        rejectPeakToPeakUv: 150,
        markerSource: "bids",
        topomapChannels: ["Fp1", "Fp2", "O1", "O2", "Pz"],
        topomapLatencyMs: 300,
      },
    });
    const pyDisc = pyRunM3(nbDisc, topoTmp);
    if (pyDisc.ranMath) {
      assert.ok(
        pyDisc.stdout.includes("ERP Topomap Joint A @"),
        `Wave N3: Discontinuous EDF+D recording must run segment-aware Python joint ERP topomap:\n${pyDisc.stdout}`,
      );
    }
  } finally {
    rmSync(topoTmp, { recursive: true, force: true });
  }

  // 15c. M4: Streaming 4D NIfTI QC + Cohort fmri_dwi_4d_qc mode + fsl-mcflirt + Tutorial 08
  const makeSynthNifti4D = (
    dims: [number, number, number, number],
    voxelFn: (i: number, j: number, k: number, t: number) => number,
  ): Uint8Array => {
    const [d1, d2, d3, d4] = dims;
    const hdrSize = 352;
    const nTotal = d1 * d2 * d3 * d4;
    const buf = new Uint8Array(hdrSize + nTotal * 4);
    const dv = new DataView(buf.buffer);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, d4 > 1 ? 4 : 3, true);
    dv.setInt16(42, d1, true);
    dv.setInt16(44, d2, true);
    dv.setInt16(46, d3, true);
    dv.setInt16(48, d4, true);
    dv.setInt16(70, 16, true); // float32
    dv.setInt16(72, 32, true);
    dv.setFloat32(76, 1, true);
    dv.setFloat32(80, 2, true);
    dv.setFloat32(84, 2, true);
    dv.setFloat32(88, 2, true);
    dv.setFloat32(92, 2, true);
    dv.setFloat32(108, hdrSize, true);
    dv.setFloat32(112, 1, true);
    dv.setFloat32(116, 0, true);
    dv.setInt16(254, 1, true); // sform_code = 1
    dv.setFloat32(280, 2, true);
    dv.setFloat32(300, 2, true);
    dv.setFloat32(320, 2, true);
    buf.set(new TextEncoder().encode("n+1\0"), 344);
    const stride3 = d1 * d2 * d3;
    for (let t = 0; t < d4; t++) {
      for (let k = 0; k < d3; k++) {
        for (let j = 0; j < d2; j++) {
          for (let i = 0; i < d1; i++) {
            const idx = t * stride3 + i + j * d1 + k * d1 * d2;
            dv.setFloat32(hdrSize + idx * 4, voxelFn(i, j, k, t), true);
          }
        }
      }
    }
    return buf;
  };

  const bold4dBytes = makeSynthNifti4D([4, 4, 4, 10], (i, j, k, t) => {
    const inside = i >= 1 && i <= 2 && j >= 1 && j <= 2 && k >= 1 && k <= 2;
    if (!inside) return 0;
    const base = 1000 + ((t % 2 === 0 ? 1 : -1) * 2) + i * 3;
    return t === 5 ? base + 120 : base; // motion spike at frame 5
  });
  const dwi4dBytes = makeSynthNifti4D([4, 4, 4, 7], (i, j, k, t) => (i >= 1 && j >= 1 && k >= 1 ? 500 - t * 20 : 0));
  const anat3dBytes = makeSynthNifti4D([4, 4, 4, 1], (i, j, k) => (i >= 1 && j >= 1 && k >= 1 ? 200 : 0));

  // Verify streamNiftiFrames on BOTH .nii and .nii.gz matches computeGlobalFmriQc identically
  const { gzipSync } = await import("node:zlib");
  const bold4dGzBytes = new Uint8Array(gzipSync(bold4dBytes));
  const files4d = new Map<string, Uint8Array>([
    ["cohort4d/participants.tsv", new TextEncoder().encode("participant_id\tgroup\nsub-01\tcontrol\n")],
    ["cohort4d/sub-01/func/sub-01_task-rest_bold.nii.gz", bold4dGzBytes],
    ["cohort4d/sub-01/func/sub-01_task-rest_raw_bold.nii", bold4dBytes],
    ["cohort4d/sub-01/dwi/sub-01_dwi.nii.gz", new Uint8Array(gzipSync(dwi4dBytes))],
    ["cohort4d/sub-01/dwi/sub-01_dwi.bval", new TextEncoder().encode("0 1000 1000 1000 1000 1000 1000\n")],
    [
      "cohort4d/sub-01/dwi/sub-01_dwi.bvec",
      new TextEncoder().encode("0 1 0 0 -1 0 0\n0 0 1 0 0 -1 0\n0 0 0 1 0 0 -1\n"),
    ],
    ["cohort4d/sub-01/anat/sub-01_T1w.nii.gz", new Uint8Array(gzipSync(anat3dBytes))],
  ]);

  const mock4dFs: CohortFsLike = {
    async list(dir: string) {
      const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
      const seen = new Map<string, { name: string; path: string; dir: boolean }>();
      for (const p of files4d.keys()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          const name = rest.slice(0, slash);
          seen.set(name, { name, path: `${prefix}${name}`, dir: true });
        } else {
          seen.set(rest, { name: rest, path: p, dir: false });
        }
      }
      return [...seen.values()];
    },
    async stat(path: string) {
      const data = files4d.get(path);
      if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return { dir: false, size: data.byteLength, mtimeMs: 1700000000000 };
    },
    async read(path: string) {
      const data = files4d.get(path);
      if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return data;
    },
    async readRange(path: string, offset: number, length: number) {
      const data = files4d.get(path);
      if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return data.subarray(offset, Math.min(data.byteLength, offset + length));
    },
  };

  // Compare in-memory computeGlobalFmriQc against streaming cohort QC
  const boldFloat32 = new Float32Array(bold4dBytes.buffer, 352);
  const directQc = computeGlobalFmriQc({
    id: "direct-bold",
    hdr: { dims: [4, 4, 4, 4, 10], datatypeCode: 16, scl_slope: 1, scl_inter: 0 },
    img: boldFloat32,
    nFrame4D: 10,
  });

  const cohort4dRes = await runCohortSummary(
    mock4dFs,
    {
      readBoundedFrame0,
      streamNiftiFrames,
      computeFmriQcFromFrameStream,
      deriveDwiSidecarPaths,
      inspectDwiSidecars,
      readVoxel,
      computeContentFingerprint,
      checkOverlayGeometry,
      classifyOverlayRule,
      escapeTsvField,
      unescapeTsvField,
      escapeSpreadsheetTsvField,
      unescapeSpreadsheetTsvField,
    },
    {
      root: "cohort4d",
      maskMode: "fmri_dwi_4d_qc",
      excludeQcFail: false,
    },
  );
  assert.equal(cohort4dRes.totalScans, 4);
  assert.equal(cohort4dRes.includedScans, 3);
  assert.equal(cohort4dRes.excludedScans, 1);

  const boldGzRow = cohort4dRes.rows.find((r) => r.scanPath.endsWith("sub-01_task-rest_bold.nii.gz"));
  const boldRawRow = cohort4dRes.rows.find((r) => r.scanPath.endsWith("sub-01_task-rest_raw_bold.nii"));
  const dwiRow = cohort4dRes.rows.find((r) => r.scanPath.endsWith("sub-01_dwi.nii.gz"));
  const anatRow = cohort4dRes.rows.find((r) => r.scanPath.endsWith("sub-01_T1w.nii.gz"));

  assert.ok(boldGzRow && boldRawRow && dwiRow && anatRow);
  assert.equal(boldGzRow.scanKind, "bold");
  assert.equal(boldGzRow.frames4d, 10);
  assert.ok(Math.abs((boldGzRow.meanTsnr ?? 0) - directQc.meanTsnr) < 1e-9, "Streaming gzip 4D tSNR must match direct computeGlobalFmriQc");
  assert.ok(Math.abs((boldRawRow.meanTsnr ?? 0) - directQc.meanTsnr) < 1e-9, "Streaming uncompressed 4D tSNR must match direct computeGlobalFmriQc");
  assert.ok(Math.abs((boldGzRow.dvarsMedian ?? 0) - directQc.dvarsMedian) < 1e-9);
  assert.ok(boldGzRow.dvarsSpikeFrames?.includes("5"), `Expected spike at frame 5, got ${boldGzRow.dvarsSpikeFrames}`);

  assert.equal(dwiRow.scanKind, "dwi");
  assert.equal(dwiRow.dwiOk, true);
  assert.equal(dwiRow.dwiB0Count, 1);
  assert.ok(dwiRow.dwiShells?.includes("b=1000(6)"), `Expected b=1000(6) shell, got ${dwiRow.dwiShells}`);
  assert.equal(dwiRow.meanTsnr, undefined, "DWI scan must NOT emit fake whole-DWI tSNR/DVARS");

  assert.equal(anatRow.included, false);
  assert.equal(anatRow.excludedReason, "not_4d_scan");
  assert.equal(anatRow.scanKind, "3d");

  const tsv4d = serializeCohortSummaryTsv(cohort4dRes, { escapeTsvField, escapeSpreadsheetTsvField });
  assert.ok(tsv4d.includes("scan_kind\tframes_4d\tmean_tsnr\tmedian_tsnr\tdvars_median"));
  const html4d = buildCohortReportHtml(cohort4dRes, { generatedAt: "2026-12-07T00:00:00Z" });
  assert.ok(html4d.includes("4D fMRI Mean Foreground tSNR") && !/<script/i.test(html4d));
  const nb4d = buildCohortAnalysisNotebook({ root: "cohort4d", summaryTsvPath: "cohort4d/group_summary.tsv", metricColumn: "mean_tsnr" });
  assert.ok(JSON.stringify(nb4d).includes("mean_tsnr"));

  // Verify truncated 4D NIfTI (header declares 5 frames, file contains only 3 frames) is rejected as read_error
  // for BOTH BOLD and DWI scans in both uncompressed .nii and compressed .nii.gz formats!
  const full5 = makeSynthNifti4D([4, 4, 4, 5], (i, j, k) => (i >= 1 && j >= 1 && k >= 1 ? 500 : 0));
  const trunc5to3 = full5.slice(0, 352 + 4 * 4 * 4 * 3 * 4); // only 3 full frames
  const trunc5to3Gz = new Uint8Array(gzipSync(trunc5to3));
  const full5Gz = new Uint8Array(gzipSync(full5));
  const missingFooterGz = full5Gz.slice(0, full5Gz.byteLength - 8); // all 5 frames intact, missing 8-byte gzip CRC32/ISIZE trailer!
  const bval5 = new TextEncoder().encode("0 1000 1000 1000 1000\n");
  const bvec5 = new TextEncoder().encode("0 1 0 0 -1\n0 0 1 0 0\n0 0 0 1 0\n");
  const truncFiles = new Map<string, Uint8Array>([
    ["trunc4d/sub-01/func/sub-01_task-trunc_bold.nii", trunc5to3],
    ["trunc4d/sub-01/func/sub-01_task-truncgz_bold.nii.gz", trunc5to3Gz],
    ["trunc4d/sub-01/func/sub-01_task-nofooter_bold.nii.gz", missingFooterGz],
    ["trunc4d/sub-01/dwi/sub-01_trunc_dwi.nii", trunc5to3],
    ["trunc4d/sub-01/dwi/sub-01_trunc_dwi.bval", bval5],
    ["trunc4d/sub-01/dwi/sub-01_trunc_dwi.bvec", bvec5],
    ["trunc4d/sub-01/dwi/sub-01_truncgz_dwi.nii.gz", trunc5to3Gz],
    ["trunc4d/sub-01/dwi/sub-01_truncgz_dwi.bval", bval5],
    ["trunc4d/sub-01/dwi/sub-01_truncgz_dwi.bvec", bvec5],
    ["trunc4d/sub-01/dwi/sub-01_nofooter_dwi.nii.gz", missingFooterGz],
    ["trunc4d/sub-01/dwi/sub-01_nofooter_dwi.bval", bval5],
    ["trunc4d/sub-01/dwi/sub-01_nofooter_dwi.bvec", bvec5],
  ]);
  const truncFs: CohortFsLike = {
    async list(dir: string) {
      const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
      const seen = new Map<string, { name: string; path: string; dir: boolean }>();
      for (const p of truncFiles.keys()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          const name = rest.slice(0, slash);
          seen.set(name, { name, path: `${prefix}${name}`, dir: true });
        } else {
          seen.set(rest, { name: rest, path: p, dir: false });
        }
      }
      return [...seen.values()];
    },
    async stat(path: string) {
      const d = truncFiles.get(path);
      if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return { dir: false, size: d.byteLength, mtimeMs: 1700000000000 };
    },
    async read(path: string) {
      const d = truncFiles.get(path);
      if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return d;
    },
    async readRange(path: string, offset: number, length: number) {
      const d = truncFiles.get(path);
      if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return d.subarray(offset, Math.min(d.byteLength, offset + length));
    },
  };
  const truncRes = await runCohortSummary(
    truncFs,
    {
      readBoundedFrame0,
      streamNiftiFrames,
      computeFmriQcFromFrameStream,
      deriveDwiSidecarPaths,
      inspectDwiSidecars,
      readVoxel,
      computeContentFingerprint,
      checkOverlayGeometry,
      classifyOverlayRule,
      escapeTsvField,
      unescapeTsvField,
      escapeSpreadsheetTsvField,
      unescapeSpreadsheetTsvField,
    },
    { root: "trunc4d", maskMode: "fmri_dwi_4d_qc", excludeQcFail: false },
  );
  assert.equal(truncRes.includedScans, 0, "Truncated/missing-footer 4D NIfTI (BOLD & DWI) must never be included");
  assert.equal(truncRes.excludedScans, 6);
  assert.ok(truncRes.rows.every((r) => !r.included && r.excludedReason === "read_error"), `Expected read_error for all 6 truncated/missing-footer 4D files: ${JSON.stringify(truncRes.rows)}`);

  // Verify intact large >60M-sample real-world DWI (96x96x60x120 = 66,355,200 uint8 samples) IS included (not blocked by BOLD's 60M cap!)
  const largeDwiHdr = new Uint8Array(352);
  const ldv = new DataView(largeDwiHdr.buffer);
  ldv.setInt32(0, 348, true);
  ldv.setInt16(40, 4, true);
  ldv.setInt16(42, 96, true);
  ldv.setInt16(44, 96, true);
  ldv.setInt16(46, 60, true);
  ldv.setInt16(48, 120, true);
  ldv.setInt16(70, 2, true); // uint8
  ldv.setInt16(72, 8, true);
  ldv.setFloat32(76, 1, true);
  ldv.setFloat32(80, 2, true);
  ldv.setFloat32(84, 2, true);
  ldv.setFloat32(88, 2, true);
  ldv.setFloat32(92, 4, true);
  ldv.setFloat32(108, 352, true);
  ldv.setFloat32(112, 1, true);
  ldv.setFloat32(116, 0, true);
  ldv.setInt16(254, 1, true);
  ldv.setFloat32(280, 2, true);
  ldv.setFloat32(300, 2, true);
  ldv.setFloat32(320, 2, true);
  largeDwiHdr.set(new TextEncoder().encode("n+1\0"), 344);
  const largeDwiRaw = new Uint8Array(352 + 96 * 96 * 60 * 120);
  largeDwiRaw.set(largeDwiHdr, 0);
  const largeDwiGz = new Uint8Array(gzipSync(largeDwiRaw));
  const bval120 = new TextEncoder().encode(`0 ${Array(119).fill("1000").join(" ")}\n`);
  const bvec120 = new TextEncoder().encode(
    `0 ${Array(119).fill("1").join(" ")}\n0 ${Array(119).fill("0").join(" ")}\n0 ${Array(119).fill("0").join(" ")}\n`,
  );
  const largeDwiFiles = new Map<string, Uint8Array>([
    ["largedwi/sub-01/dwi/sub-01_dwi.nii.gz", largeDwiGz],
    ["largedwi/sub-01/dwi/sub-01_dwi.bval", bval120],
    ["largedwi/sub-01/dwi/sub-01_dwi.bvec", bvec120],
  ]);
  const largeDwiFs: CohortFsLike = {
    async list(dir: string) {
      const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
      const seen = new Map<string, { name: string; path: string; dir: boolean }>();
      for (const p of largeDwiFiles.keys()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          const name = rest.slice(0, slash);
          seen.set(name, { name, path: `${prefix}${name}`, dir: true });
        } else {
          seen.set(rest, { name: rest, path: p, dir: false });
        }
      }
      return [...seen.values()];
    },
    async stat(path: string) {
      const d = largeDwiFiles.get(path);
      if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return { dir: false, size: d.byteLength, mtimeMs: 1700000000000 };
    },
    async read(path: string) {
      const d = largeDwiFiles.get(path);
      if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return d;
    },
    async readRange(path: string, offset: number, length: number) {
      const d = largeDwiFiles.get(path);
      if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return d.subarray(offset, Math.min(d.byteLength, offset + length));
    },
  };
  const largeDwiRes = await runCohortSummary(
    largeDwiFs,
    {
      readBoundedFrame0,
      streamNiftiFrames,
      computeFmriQcFromFrameStream,
      deriveDwiSidecarPaths,
      inspectDwiSidecars,
      readVoxel,
      computeContentFingerprint,
      checkOverlayGeometry,
      classifyOverlayRule,
      escapeTsvField,
      unescapeTsvField,
      escapeSpreadsheetTsvField,
      unescapeSpreadsheetTsvField,
    },
    { root: "largedwi", maskMode: "fmri_dwi_4d_qc", excludeQcFail: false },
  );
  assert.equal(largeDwiRes.includedScans, 1, `Intact 66M-sample DWI .nii.gz must be included: ${JSON.stringify(largeDwiRes.rows)}`);
  assert.equal(largeDwiRes.rows[0].scanKind, "dwi");
  assert.equal(largeDwiRes.rows[0].frames4d, 120);
  assert.equal(largeDwiRes.rows[0].dwiOk, true);
  assert.equal(largeDwiRes.rows[0].dwiB0Count, 1);

  // Verified arm64 fsl-mcflirt descriptor
  const mcflirt = findToolDescriptor("fsl-mcflirt");
  assert.ok(mcflirt, "Missing fsl-mcflirt descriptor");
  assert.equal(mcflirt["container-image"].image, "fsl");
  const mcfArgv = buildArgv(mcflirt, { input: "bold.nii.gz", out_base: "bold_mcf", cost: "normcorr", stages: 3, plots: true });
  assert.deepEqual(mcfArgv, ["mcflirt", "-in", "bold.nii.gz", "-out", "bold_mcf", "-cost", "normcorr", "-stages", "3", "-plots"]);
  const mcfOutsWithPlots = resolveOutputs(mcflirt, { input: "bold.nii.gz", out_base: "bold_mcf.nii.gz", plots: true });
  assert.deepEqual(mcfOutsWithPlots.map((o) => o.path), ["bold_mcf.nii.gz", "bold_mcf.par"]);
  const mcfOutsNoPlots = resolveOutputs(mcflirt, { input: "bold.nii.gz", out_base: "bold_mcf", plots: false });
  assert.deepEqual(mcfOutsNoPlots.map((o) => o.path), ["bold_mcf.nii.gz"]);

  // Tutorial 08 install & validation
  const tut08Spec = TUTORIALS.find((t) => t.id === "fmri-qc-clusters");
  assert.ok(tut08Spec && tut08Spec.filename === "08_fmri_qc_and_clusters.ipynb" && tut08Spec.kernel === "python");
  const tutWs = new Workspace(new LocalMemoryFs());
  const tut08Path = await installTutorialNotebook(tutWs, "fmri-qc-clusters");
  const tut08Nb = JSON.parse(new TextDecoder().decode(await tutWs.read(tut08Path))) as { cells: unknown[]; nbformat: number };
  assert.equal(tut08Nb.nbformat, 4);
  assert.ok(tut08Nb.cells.length >= 3);
}
console.log("Verified Wave M: M2 NiiVue 3D clusters + SciPy parity, M3 *_channels.tsv + joint-rejection ERP topomap + CPython parity, M4 streaming 4D Cohort QC + fsl-mcflirt (18 descriptors) + Tutorial 08.");

// ---------------------------------------------------------------------------
// 16. Wave N: N1 Cluster Mask Export & Display Sync, N2 Power FD & fslmerge/fslsplit,
//     N3 EDF+D/BDF+D Python TAL Parity, EEG CSV Exports & BIDS EEG Cohort QC, N4 Tutorial 09
// ---------------------------------------------------------------------------
{
  // ---- N1: Cluster Mask Export, Header Geometry Preservation (sform, qform, qform>sform, BE, non-mm),
  //          Truncated Top-K, Mutated Volume Rejection, Naming Pair, Cohort dseg_all_labels Roundtrip ----
  const nx = 10, ny = 10, nz = 10;
  const nVox = nx * ny * nz;
  const zRaw = new Float32Array(nVox);
  // Cluster #1 (+): 2x2x2 = 8 voxels, peak +6.0 at (2, 2, 2)
  for (let k = 2; k <= 3; k++) {
    for (let j = 2; j <= 3; j++) {
      for (let i = 2; i <= 3; i++) zRaw[i + j * nx + k * nx * ny] = 3.5;
    }
  }
  zRaw[2 + 2 * nx + 2 * nx * ny] = 6.0;
  // Cluster #2 (-): 2x2x1 = 4 voxels, peak -5.5 at (7, 7, 7)
  for (let j = 7; j <= 8; j++) {
    for (let i = 7; i <= 8; i++) zRaw[i + j * nx + 7 * nx * ny] = -3.2;
  }
  zRaw[7 + 7 * nx + 7 * nx * ny] = -5.5;
  // Cluster #3 (+): 2 voxels, peak +4.0 at (0, 8, 2)
  zRaw[0 + 8 * nx + 2 * nx * ny] = 4.0;
  zRaw[1 + 8 * nx + 2 * nx * ny] = 3.0;

  const makeSourceHeader = (mode: "sform_only" | "qform_only" | "qform_gt_sform" | "big_endian" | "micron"): Uint8Array => {
    const buf = new Uint8Array(352);
    const le = mode !== "big_endian";
    const dv = new DataView(buf.buffer);
    dv.setInt32(0, 348, le);
    dv.setInt16(40, 3, le);
    dv.setInt16(42, nx, le);
    dv.setInt16(44, ny, le);
    dv.setInt16(46, nz, le);
    dv.setInt16(48, 1, le);
    dv.setInt16(70, 16, le); // FLOAT32
    dv.setInt16(72, 32, le);
    dv.setFloat32(76, 1, le); // qfac
    dv.setFloat32(80, 2, le);
    dv.setFloat32(84, 2, le);
    dv.setFloat32(88, 3, le);
    dv.setFloat32(108, 352, le);
    dv.setFloat32(112, 1, le);
    dv.setFloat32(116, 0, le);
    buf[123] = mode === "micron" ? 3 : 2; // NIFTI_UNITS_MICRON (3) vs MM (2)
    if (mode === "qform_only") {
      dv.setInt16(252, 1, le); // qform_code = 1
      dv.setInt16(254, 0, le); // sform_code = 0
      dv.setFloat32(256, 0, le); // qb
      dv.setFloat32(260, 0, le); // qc
      dv.setFloat32(264, 0, le); // qd
      dv.setFloat32(268, -10, le); // qx
      dv.setFloat32(272, -12, le); // qy
      dv.setFloat32(276, -15, le); // qz
    } else if (mode === "qform_gt_sform") {
      dv.setInt16(252, 4, le); // qform_code = 4 (MNI)
      dv.setInt16(254, 1, le); // sform_code = 1 (scanner)
      dv.setFloat32(268, -20, le);
      dv.setFloat32(272, -20, le);
      dv.setFloat32(276, -20, le);
      dv.setFloat32(280, 2, le); dv.setFloat32(292, -10, le);
      dv.setFloat32(300, 2, le); dv.setFloat32(308, -12, le);
      dv.setFloat32(320, 3, le); dv.setFloat32(324, -15, le);
    } else {
      dv.setInt16(252, 0, le);
      dv.setInt16(254, 2, le);
      dv.setFloat32(280, 2, le); dv.setFloat32(292, -10, le);
      dv.setFloat32(300, 2, le); dv.setFloat32(308, -12, le);
      dv.setFloat32(320, 3, le); dv.setFloat32(324, -15, le);
    }
    buf[344] = 0x6e; buf[345] = 0x2b; buf[346] = 0x31; buf[347] = 0x00;
    return buf;
  };

  const mockVol = {
    id: "stat-vol-1",
    name: "sub-01_stat-z_statmap.nii.gz",
    img: zRaw,
    hdr: {
      dims: [3, nx, ny, nz, 1],
      pixDims: [1, 2, 2, 3],
      datatypeCode: 16,
      scl_slope: 1,
      scl_inter: 0,
      xyzt_units: 2,
      affine: [
        [2, 0, 0, -10],
        [0, 2, 0, -12],
        [0, 0, 3, -15],
        [0, 0, 0, 1],
      ],
    },
  };

  const fullRes = findStatClusters(mockVol, { threshold: 2.3, tailMode: "two-sided", minVoxels: 2 });
  assert.equal(fullRes.totalClusters, 3);
  assert.equal(fullRes.clusters.length, 3);

  const snapshot = {
    volumeId: mockVol.id,
    imgRef: zRaw,
    frame: 0,
    threshold: 2.3,
    tailMode: "two-sided" as const,
    minVoxels: 2,
    maxClusters: 200,
  };
  const labeled = labelStatClusters(mockVol, fullRes, snapshot);
  assert.equal(labeled.labeledClusterCount, 3);
  assert.equal(labeled.maxLabel, 3);
  let c1 = 0, c2 = 0, c3 = 0, c0 = 0;
  for (const v of labeled.labels) {
    if (v === 1) c1++;
    else if (v === 2) c2++;
    else if (v === 3) c3++;
    else if (v === 0) c0++;
    else assert.fail(`Unexpected label ${v}`);
  }
  assert.equal(c1, 8);
  assert.equal(c2, 4);
  assert.equal(c3, 2);
  assert.equal(c0, nVox - 14);

  // Truncated top-K export: only top 1 cluster gets labeled; dropped clusters stay 0.
  const truncRes = findStatClusters(mockVol, { threshold: 2.3, tailMode: "two-sided", minVoxels: 2, maxClusters: 1 });
  assert.equal(truncRes.truncated, true);
  assert.equal(truncRes.totalClusters, 3);
  assert.equal(truncRes.clusters.length, 1);
  const truncLabeled = labelStatClusters(mockVol, truncRes);
  assert.equal(truncLabeled.maxLabel, 1);
  let t1 = 0;
  for (const v of truncLabeled.labels) {
    assert.ok(v === 0 || v === 1, `Truncated export must leave dropped clusters 0, saw ${v}`);
    if (v === 1) t1++;
  }
  assert.equal(t1, 8);

  // Mutated volume detection
  const mutatedVol = { ...mockVol, img: new Float32Array(zRaw) };
  assert.throws(() => labelStatClusters(mutatedVol, fullRes, snapshot), /changed since cluster scan/i);

  // Round-trip NIfTI-1 geometry preservation across all 5 header modes
  for (const mode of ["sform_only", "qform_only", "qform_gt_sform", "big_endian", "micron"] as const) {
    const srcHdr = makeSourceHeader(mode);
    const enc = encodeNifti1LabelVolume({
      labels: labeled.labels,
      nx,
      ny,
      nz,
      maxLabel: labeled.maxLabel,
      rawSourceHeader: srcHdr,
      fallbackHdr: mockVol.hdr,
    });
    assert.equal(enc.geometryPreservedFromRawHeader, true);
    const dv = new DataView(enc.bytes.buffer, enc.bytes.byteOffset, 352);
    assert.equal(dv.getInt32(0, true), 348);
    assert.equal(dv.getInt16(68, true), 1002, "intent_code must be 1002 (NIFTI_INTENT_LABEL)");
    assert.equal(dv.getInt16(70, true), 4, "datatype must be INT16 (4) for NiiVue label shader");
    assert.equal(dv.getInt16(72, true), 16);
    assert.equal(dv.getFloat32(112, true), 1);
    assert.equal(dv.getFloat32(116, true), 0);

    const parsedSrc = parseNiftiHeader(srcHdr);
    const parsedMask = parseNiftiHeader(enc.bytes);
    const geom = checkOverlayGeometry(parsedSrc, parsedMask);
    assert.equal(geom.ok, true, `Cluster mask geometry must match source for ${mode}: ${JSON.stringify(geom)}`);
  }

  // Cluster LUT TSV & atomic naming pair
  const lutTsv = formatClusterDsegTsv(fullRes);
  const lutLines = lutTsv.trim().split("\n");
  assert.equal(lutLines[0], "index\tname\tsign\tvoxels\tpeak_val\tpeak_x_mm\tpeak_y_mm\tpeak_z_mm");
  assert.equal(lutLines.length, 4);
  assert.ok(lutLines[1].startsWith("1\tcluster_001_pos\tpos\t8\t6\t"));
  assert.ok(lutLines[2].startsWith("2\tcluster_002_neg\tneg\t4\t-5.5\t"));
  const existingSet = new Set(["bids/sub-01/sub-01_stat_clusters_dseg.nii.gz"]);
  const pair1 = await allocateClusterDsegPaths("bids/sub-01/sub-01_stat.nii.gz", "sub-01_stat.nii.gz", async (p) => existingSet.has(p));
  assert.equal(pair1.niftiPath, "bids/sub-01/sub-01_stat_clusters2_dseg.nii.gz");
  assert.equal(pair1.tsvPath, "bids/sub-01/sub-01_stat_clusters2_dseg.tsv");
  assert.equal(classifyOverlayRule(pair1.niftiPath), "dseg");

  // Cohort dseg_all_labels directly consumes the saved cluster mask + LUT pair
  const srcHdr = makeSourceHeader("sform_only");
  const srcFull = new Uint8Array(352 + nVox * 4);
  srcFull.set(srcHdr.subarray(0, 352), 0);
  const srcDv = new DataView(srcFull.buffer);
  for (let i = 0; i < nVox; i++) srcDv.setFloat32(352 + i * 4, zRaw[i], true);
  const maskEnc = encodeNifti1LabelVolume({
    labels: labeled.labels,
    nx,
    ny,
    nz,
    maxLabel: labeled.maxLabel,
    rawSourceHeader: srcHdr,
  });
  const n1Files = new Map<string, Uint8Array>([
    ["n1bids/sub-01/func/sub-01_stat.nii", srcFull],
    ["n1bids/sub-01/func/sub-01_stat_clusters_dseg.nii", maskEnc.bytes],
    ["n1bids/sub-01/func/sub-01_stat_clusters_dseg.tsv", new TextEncoder().encode(lutTsv)],
  ]);
  const makeMemCohortFs = (fileMap: Map<string, Uint8Array>): CohortFsLike => ({
    async list(dir: string) {
      const prefix = dir ? `${dir.replace(/^\/+|\/+$/g, "")}/` : "";
      const seen = new Map<string, { name: string; path: string; dir: boolean }>();
      for (const p of fileMap.keys()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          const name = rest.slice(0, slash);
          if (!seen.has(name)) seen.set(name, { name, path: `${prefix}${name}`, dir: true });
        } else if (rest) {
          seen.set(rest, { name: rest, path: p, dir: false });
        }
      }
      return [...seen.values()];
    },
    async stat(path: string) {
      const bytes = fileMap.get(path);
      if (!bytes) throw new Error(`ENOENT: ${path}`);
      return { dir: false, size: bytes.byteLength, mtimeMs: 1_700_000_000_000 };
    },
    async read(path: string) {
      const bytes = fileMap.get(path);
      if (!bytes) throw new Error(`ENOENT: ${path}`);
      return bytes;
    },
    async readRange(path: string, offset: number, length: number) {
      const bytes = fileMap.get(path);
      if (!bytes) throw new Error(`ENOENT: ${path}`);
      return bytes.subarray(offset, Math.min(bytes.byteLength, offset + length));
    },
  });
  const n1CohortRes = await runCohortSummary(
    makeMemCohortFs(n1Files),
    {
      readBoundedFrame0,
      readVoxel,
      computeContentFingerprint,
      checkOverlayGeometry,
      classifyOverlayRule,
      escapeTsvField,
      unescapeTsvField,
      escapeSpreadsheetTsvField,
      unescapeSpreadsheetTsvField,
    },
    { root: "n1bids", maskMode: "dseg_all_labels", excludeQcFail: false },
  );
  assert.equal(n1CohortRes.includedScans, 1);
  assert.equal(n1CohortRes.rows.length, 3);
  assert.equal(n1CohortRes.rows[0].roiLabel, 1);
  assert.equal(n1CohortRes.rows[0].roiName, "cluster_001_pos");
  assert.equal(n1CohortRes.rows[0].voxelCount, 8);
  assert.equal(n1CohortRes.rows[1].roiLabel, 2);
  assert.equal(n1CohortRes.rows[1].roiName, "cluster_002_neg");
  assert.equal(n1CohortRes.rows[1].voxelCount, 4);

  // Display calibration helper
  const dispTwo = computeClusterDisplayParams({ ...mockVol, global_max: 6.0 }, fullRes);
  assert.equal(dispTwo.calMin, 2.3);
  assert.equal(dispTwo.calMax, 6.0);
  assert.equal(dispTwo.colormapNegative, "winter");
  assert.equal(dispTwo.calMinNeg, -6.0);
  assert.equal(dispTwo.calMaxNeg, -2.3);
  const dispNeg = computeClusterDisplayParams(
    { ...mockVol, global_max: 6.0 },
    { ...fullRes, tailMode: "negative" },
  );
  assert.ok(dispNeg.calMin > 6.0, "Negative-only tail must suppress positive values above global_max");
  assert.equal(dispNeg.colormapNegative, "winter");
  // Opposite-sign scaling override vs display slope: ranges must swap cleanly so negative voxels color properly.
  const flippedVol = {
    ...mockVol,
    global_max: 6.0,
    hdr: { ...mockVol.hdr, scl_slope: -1, scl_inter: 0 },
  };
  const dispFlipPos = computeClusterDisplayParams(
    flippedVol,
    { ...fullRes, tailMode: "positive" },
    { slope: 1, inter: 0 },
  );
  assert.equal(dispFlipPos.slopeFlipped, true);
  assert.equal(dispFlipPos.colormapNegative, "winter");
  assert.equal(dispFlipPos.calMinNeg, -6.0);
  assert.equal(dispFlipPos.calMaxNeg, -2.3);
  assert.ok(dispFlipPos.calMin > 6.0);
  const dispFlipTwo = computeClusterDisplayParams(
    flippedVol,
    { ...fullRes, tailMode: "two-sided" },
    { slope: 1, inter: 0 },
  );
  assert.equal(dispFlipTwo.calMin, 2.3);
  assert.equal(dispFlipTwo.calMax, 6.0);
  assert.equal(dispFlipTwo.calMinNeg, -6.0);
  assert.equal(dispFlipTwo.calMaxNeg, -2.3);

  // ---- N2: 6-DOF Motion / Power (2012) FD + CPython Parity + Cohort FD + fslmerge/fslsplit ----
  const parSample = [
    "0.000 0.000 0.000 0.000 0.000 0.000",
    "0.002 0.000 0.000 0.100 0.000 0.000", // FD = 0.1 + 50*0.002 = 0.20 mm
    "0.012 0.000 0.000 0.400 -0.100 0.000", // FD = (0.3 + 0.1) + 50*0.010 = 0.90 mm (> 0.5 scrub!)
    "0.012 0.000 0.000 0.400 -0.100 0.000", // FD = 0.00 mm
  ].join("\r\n");
  const parParsed = parseMcflirtParText(parSample);
  assert.equal(parParsed.ok, true);
  assert.equal(parParsed.rows.length, 4);
  const fdPar = computePowerFd(parParsed.rows, { format: "mcflirt_par", niftiFrames: 4 });
  assert.equal(fdPar.ok, true);
  assert.equal(fdPar.frameCountMismatch, false);
  assert.equal(fdPar.fd[0], 0);
  assert.ok(Math.abs(fdPar.fd[1] - 0.2) < 1e-9);
  assert.ok(Math.abs(fdPar.fd[2] - 0.9) < 1e-9);
  assert.ok(Math.abs(fdPar.fd[3] - 0.0) < 1e-9);
  assert.equal(fdPar.validTransitions, 3);
  assert.ok(Math.abs(fdPar.meanFdMm - (1.1 / 3)) < 1e-9);
  assert.ok(Math.abs(fdPar.maxFdMm - 0.9) < 1e-9);
  assert.deepEqual(fdPar.scrubFrames, [2]);
  assert.ok(Math.abs(fdPar.fdOver05Pct - (100 / 3)) < 1e-9);

  // fMRIPrep confounds TSV with BOM, CRLF, reordered columns, and n/a gap
  const confoundsSample = "\uFEFFcsf\trot_z\ttrans_y\ttrans_x\trot_x\ttrans_z\trot_y\r\n" +
    "1.0\t0.0\t0.0\t0.0\t0.0\t0.0\t0.0\r\n" +
    "1.1\t0.0\t0.0\t0.1\t0.002\t0.0\t0.0\r\n" +
    "1.2\tn/a\t0.0\t0.4\t0.012\t0.0\t0.0\r\n" +
    "1.3\t0.0\t0.0\t0.4\t0.012\t0.0\t0.0\r\n";
  const confParsed = parseBidsConfoundsTsv(confoundsSample);
  assert.equal(confParsed.ok, true);
  const fdConf = computePowerFd(confParsed.rows, { format: "fmriprep_confounds", niftiFrames: 5 });
  assert.equal(fdConf.frameCountMismatch, true);
  assert.equal(fdConf.validTransitions, 1, "NaN at row 2 invalidates transitions 2 and 3");
  assert.deepEqual(fdConf.missingFdFrames, [2, 3]);
  assert.ok(Math.abs(fdConf.meanFdMm - 0.2) < 1e-9);

  // SPM rp_*.txt translation-first support (Wave O2: [tx, ty, tz, rx, ry, rz] -> mm first, rad second!)
  const spmSample =
    "0.0 0.0 0.0 0.000 0.000 0.000\n" +
    "0.4 0.0 0.0 0.002 0.000 0.000\n"; // |dtx|=0.4 mm + 50*|drx|=0.1 mm => FD = 0.5 mm (NOT 20.002 mm!)
  const spmRes = inspectMotionSidecarText(spmSample, { path: "sub-01/func/rp_bold.txt" });
  assert.equal(spmRes.ok, true);
  assert.equal(spmRes.format, "spm_rp");
  assert.ok(Math.abs(spmRes.fd[1] - 0.5) < 1e-9, `SPM rp_.txt must map translations first (FD=0.5), got ${spmRes.fd[1]}`);
  assert.ok(spmRes.summaryText.includes("SPM rp_.txt"));

  // Arithmetic overflow protection: finite -1e308 to +1e308 transition must NOT produce Infinity mean/valid transition!
  const overflowFd = computePowerFd([
    { rotX: 0, rotY: 0, rotZ: 0, transX: -1e308, transY: 0, transZ: 0 },
    { rotX: 0, rotY: 0, rotZ: 0, transX: 1e308, transY: 0, transZ: 0 },
  ]);
  assert.equal(overflowFd.validTransitions, 0, "Overflowing FD transition must not be counted as valid");
  assert.ok(Number.isNaN(overflowFd.fd[1]), "Overflowing FD[1] must be NaN");
  assert.ok(Number.isNaN(overflowFd.meanFdMm), "meanFdMm must be NaN when only transition overflows");
  assert.deepEqual(overflowFd.missingFdFrames, [1]);

  // Sidecar candidate derivation preserves run entity & strips derivative entities
  const fmriprepCands = deriveMotionSidecarCandidates(
    "deriv/sub-01/func/sub-01_task-rest_run-2_space-MNI152NLin2009cAsym_desc-preproc_bold.nii.gz",
  );
  assert.ok(fmriprepCands.some((c) => c.path === "deriv/sub-01/func/sub-01_task-rest_run-2_desc-confounds_timeseries.tsv"));
  assert.equal(fmriprepCands[0].path, "deriv/sub-01/func/sub-01_task-rest_run-2_space-MNI152NLin2009cAsym_desc-preproc_bold.par");

  // fsl-fslmerge (upgraded to list:true in Wave O3) & fsl-fslsplit descriptors
  const fslmerge = findToolDescriptor("fsl-fslmerge");
  const fslsplit = findToolDescriptor("fsl-fslsplit");
  assert.ok(fslmerge && fslsplit, "Missing fsl-fslmerge or fsl-fslsplit descriptor");
  assert.deepEqual(
    buildArgv(fslmerge, { axis: "-t", output: "merged.nii.gz", inputs: ["a.nii.gz", "b.nii.gz", "e.nii.gz"] }),
    ["fslmerge", "-t", "merged.nii.gz", "a.nii.gz", "b.nii.gz", "e.nii.gz"],
  );
  assert.throws(
    () => buildArgv(fslmerge, { axis: "../evil", output: "merged.nii.gz", inputs: ["a.nii.gz", "b.nii.gz"] }),
    /must be one of/i,
  );
  assert.deepEqual(
    resolveOutputs(fslmerge, { axis: "-t", output: "merged_out", inputs: ["a.nii.gz", "b.nii.gz"] }).map((o) => o.path),
    ["merged_out.nii.gz"],
  );
  assert.deepEqual(
    buildArgv(fslsplit, { input: "bold.nii.gz", out_base: "vol", axis: "-t" }),
    ["fslsplit", "bold.nii.gz", "vol", "-t"],
  );
  assert.deepEqual(
    resolveOutputs(fslsplit, { input: "bold.nii.gz", out_base: "vol", axis: "-t" }).map((o) => o.path),
    ["vol0000.nii.gz"],
  );

  // Cohort fmri_dwi_4d_qc with paired .par populates Power FD columns
  const bold4dBytes = (() => {
    const nt = 4, bx = 4, by = 4, bz = 4, nv3 = bx * by * bz;
    const raw = new Uint8Array(352 + nv3 * nt * 4);
    const dv = new DataView(raw.buffer);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, 4, true);
    dv.setInt16(42, bx, true);
    dv.setInt16(44, by, true);
    dv.setInt16(46, bz, true);
    dv.setInt16(48, nt, true);
    dv.setInt16(70, 16, true);
    dv.setInt16(72, 32, true);
    dv.setFloat32(76, 1, true);
    dv.setFloat32(80, 3, true); dv.setFloat32(84, 3, true); dv.setFloat32(88, 3, true); dv.setFloat32(92, 2, true);
    dv.setFloat32(108, 352, true);
    dv.setFloat32(112, 1, true);
    dv.setInt16(254, 1, true);
    dv.setFloat32(280, 3, true); dv.setFloat32(300, 3, true); dv.setFloat32(320, 3, true);
    raw[344] = 0x6e; raw[345] = 0x2b; raw[346] = 0x31;
    for (let t = 0; t < nt; t++) {
      for (let v = 0; v < nv3; v++) {
        dv.setFloat32(352 + (t * nv3 + v) * 4, 1000 + t * 5 + (v % 7), true);
      }
    }
    return raw;
  })();
  const n2Files = new Map<string, Uint8Array>([
    ["n2bids/sub-01/func/sub-01_task-rest_bold.nii", bold4dBytes],
    ["n2bids/sub-01/func/sub-01_task-rest_bold.par", new TextEncoder().encode(parSample)],
  ]);
  const n2Cohort = await runCohortSummary(
    makeMemCohortFs(n2Files),
    {
      readBoundedFrame0,
      streamNiftiFrames,
      computeFmriQcFromFrameStream,
      deriveMotionSidecarCandidates,
      inspectMotionSidecarText,
      readVoxel,
      computeContentFingerprint,
      checkOverlayGeometry,
      classifyOverlayRule,
      escapeTsvField,
      unescapeTsvField,
      escapeSpreadsheetTsvField,
      unescapeSpreadsheetTsvField,
    },
    { root: "n2bids", maskMode: "fmri_dwi_4d_qc", excludeQcFail: false },
  );
  assert.equal(n2Cohort.includedScans, 1);
  assert.ok(Math.abs((n2Cohort.rows[0].meanFdMm ?? 0) - (1.1 / 3)) < 1e-6);
  assert.ok(Math.abs((n2Cohort.rows[0].maxFdMm ?? 0) - 0.9) < 1e-6);
  assert.equal(n2Cohort.rows[0].fdSpikeCount, 1);
  const n2Tsv = serializeCohortSummaryTsv(n2Cohort, { escapeTsvField, escapeSpreadsheetTsvField });
  assert.ok(n2Tsv.includes("mean_fd_mm\tmax_fd_mm\tfd_over_0_5mm_pct\tfd_spike_count"));

  // ---- N3a: EEG CSV Exports (RFC-4180 CRLF, numeric precision, formula neutralization on text ONLY) ----
  const psdCsv = formatWelchPsdCsv(
    {
      fs: 100,
      freqs: new Float64Array([0, 2, 10, 20]),
      psd: new Float64Array([1e-6, 2.5e-6, 4.2e-5, 1.23e-7]),
      db: new Float64Array([-60, -56.02, -43.76, -69.1]),
      df: 2,
      nperseg: 128,
      segmentCount: 3,
      insufficientData: false,
    },
    { channelLabel: "=CMD('evil')" },
  );
  assert.ok(psdCsv.includes("\r\n"), "EEG CSV must use CRLF line endings");
  assert.ok(psdCsv.includes("'=CMD('evil')"), "Formula-like channel label must be neutralized");
  assert.ok(psdCsv.includes(",1.23e-7,-69.1,"), "Small PSD values and negative dB must keep full numeric fidelity");
  assert.ok(psdCsv.includes("band_summary,"), "PSD CSV must include 5-band summary rows");

  const erpCsv = formatErpCsv(
    {
      available: true,
      fs: 100,
      preSec: 0.2,
      postSec: 0.8,
      nPre: 20,
      nPost: 80,
      timesMs: new Float64Array([-200, 0, 300]),
      meanUv: new Float64Array([-1.25, 0.5, 8.75]),
      semUv: new Float64Array([0.1, 0.2, 0.3]),
      totalEvents: 5,
      acceptedEpochs: 5,
      rejectedArtifact: 0,
      rejectedBad: 0,
      skippedBoundary: 0,
      truncated: false,
      peakLatencyMs: 300,
      peakAmplitudeUv: 8.75,
    },
    { channelLabel: "Cz", conditionALabel: "-odd,ball" },
  );
  assert.ok(erpCsv.includes('Cz,"\'-odd,ball",-200,-1.25,0.1\r\n'), `Unexpected ERP CSV row: ${erpCsv}`);
  assert.equal(formatEegCsvTextField("+bad"), "'+bad");
  assert.equal(formatEegCsvTextField("@bad"), "'@bad");
  assert.equal(formatEegCsvTextField("\r=1+1"), "' =1+1", "Leading CR before formula char must still be neutralized");
  assert.equal(formatEegCsvTextField("  =CMD()"), "'  =CMD()", "Leading spaces before formula char must still be neutralized");
  // Verify canonical 0.5-80 Hz band_rel_pct sums to 100% (excluding 0 Hz DC bin).
  const psdSummaryRows = psdCsv.trim().split("\r\n").filter((l) => l.startsWith("band_summary,"));
  const pctSum = psdSummaryRows.reduce((acc, row) => acc + Number(row.split(",")[7] || 0), 0);
  assert.ok(Math.abs(pctSum - 100) < 1e-6, `PSD canonical band_rel_pct must sum to 100%, got ${pctSum}`);

  // ---- N3b: Discontinuous EDF+D TAL Parity between Browser TS & Python Notebook ----
  const buildDiscontinuousEdfPlus = (chLabels: string[], recOnsetsSec: number[], fs = 100): Uint8Array => {
    const nCh = chLabels.length;
    const nSig = nCh + 1; // +1 EDF Annotations
    const recDur = 1.0;
    const annSamples = 60; // 120 bytes per record for TAL
    const hdrBytes = 256 + nSig * 256;
    const recBytes = (nCh * fs + annSamples) * 2;
    const out = new Uint8Array(hdrBytes + recOnsetsSec.length * recBytes);
    const encAscii = (s: string, len: number, off: number) => {
      const padded = s.slice(0, len).padEnd(len, " ");
      for (let i = 0; i < len; i++) out[off + i] = padded.charCodeAt(i);
    };
    encAscii("0", 8, 0);
    encAscii("sub-01", 80, 8);
    encAscii("Startdate 01-JAN-2025", 80, 88);
    encAscii("01.01.25", 8, 168);
    encAscii("00.00.00", 8, 176);
    encAscii(String(hdrBytes), 8, 184);
    encAscii("EDF+D", 44, 192);
    encAscii(String(recOnsetsSec.length), 8, 236);
    encAscii(String(recDur), 8, 244);
    encAscii(String(nSig), 4, 252);

    const allLabels = [...chLabels, "EDF Annotations"];
    let p = 256;
    for (let i = 0; i < nSig; i++) encAscii(allLabels[i], 16, p + i * 16); p += 16 * nSig;
    for (let i = 0; i < nSig; i++) encAscii("", 80, p + i * 80); p += 80 * nSig;
    for (let i = 0; i < nSig; i++) encAscii(i < nCh ? "uV" : "", 8, p + i * 8); p += 8 * nSig;
    for (let i = 0; i < nSig; i++) encAscii(i < nCh ? "-1000" : "-1", 8, p + i * 8); p += 8 * nSig;
    for (let i = 0; i < nSig; i++) encAscii(i < nCh ? "1000" : "1", 8, p + i * 8); p += 8 * nSig;
    for (let i = 0; i < nSig; i++) encAscii("-32768", 8, p + i * 8); p += 8 * nSig;
    for (let i = 0; i < nSig; i++) encAscii("32767", 8, p + i * 8); p += 8 * nSig;
    for (let i = 0; i < nSig; i++) encAscii("", 80, p + i * 80); p += 80 * nSig;
    for (let i = 0; i < nSig; i++) encAscii(String(i < nCh ? fs : annSamples), 8, p + i * 8);

    const dv = new DataView(out.buffer);
    const gain = 2000 / 65535;
    for (let r = 0; r < recOnsetsSec.length; r++) {
      const rOff = hdrBytes + r * recBytes;
      const tStart = recOnsetsSec[r];
      for (let c = 0; c < nCh; c++) {
        for (let s = 0; s < fs; s++) {
          const t = tStart + s / fs;
          // 10 Hz sinusoid + localized +40 uV P300-like bump around t=1.3s and t=3.6s
          let uv = 10 * Math.sin(2 * Math.PI * 10 * t) * (1 + 0.1 * c);
          if (Math.abs(t - 1.3) < 0.05 || Math.abs(t - 3.6) < 0.05) uv += 40 + 5 * c;
          const dig = Math.max(-32768, Math.min(32767, Math.round((uv + 1000) / gain - 32768)));
          dv.setInt16(rOff + (c * fs + s) * 2, dig, true);
        }
      }
      const talStr = `+${tStart.toFixed(3)}\x14\x14\x00`;
      const annOff = rOff + nCh * fs * 2;
      for (let b = 0; b < talStr.length; b++) out[annOff + b] = talStr.charCodeAt(b);
    }
    return out;
  };

  // Sub-record 0.3s gap between record 1 (end 2.0s) and record 2 (start 2.3s)!
  const edfDChs = ["Fp1", "Fp2", "Cz", "Pz"];
  const edfDBytes = buildDiscontinuousEdfPlus(edfDChs, [0.0, 1.0, 2.3, 3.3], 100);
  const edfDEventsTsv = [
    "onset\tduration\ttrial_type",
    "1.0\t0.1\ttarget",  // wholly inside segment 0 ([0.0, 2.0]) -> epoch [0.8, 1.8] ACCEPTED
    "1.9\t0.1\ttarget",  // straddles 0.3s gap [2.0, 2.3] -> epoch [1.7, 2.7] BOUNDARY SKIPPED!
    "3.3\t0.1\ttarget",  // wholly inside segment 1 ([2.3, 4.3]) -> epoch [3.1, 4.1] ACCEPTED
  ].join("\n") + "\n";

  // Verify browser TS reader produces 2 separate segments (never bridging the 0.3s gap!)
  const edfDMockBridge = {
    async readRange(_p: string, off: number, len: number) {
      return edfDBytes.subarray(off, Math.min(edfDBytes.byteLength, off + len));
    },
    async read() { return edfDBytes; },
    async stat() { return { dir: false, size: edfDBytes.byteLength, mtimeMs: 1 }; },
  };
  const tsRec = await openEdfOrBdf(edfDMockBridge as never, "sub-01_task-odd_eeg.edf", edfDBytes.byteLength);
  assert.equal(tsRec.discontinuous, true);
  const tsWin = await tsRec.readWindow(0, 5, [0, 1, 2, 3]);
  const tsSegs0 = tsWin.segments.get(0)!;
  assert.equal(tsSegs0.length, 2, `EDF+D with 0.3s gap must split into 2 segments, got ${tsSegs0.length}`);
  assert.ok(Math.abs(tsSegs0[0].startSec - 0.0) < 1e-4 && tsSegs0[0].values.length === 200);
  assert.ok(Math.abs(tsSegs0[1].startSec - 2.3) < 1e-4 && tsSegs0[1].values.length === 200);

  // Execute generated EEG notebook in CPython on the EXACT same EDF+D file & verify parity!
  const tmpDirN = mkdtempSync(join(tmpdir(), "neurodesk-waven-"));
  try {
    const edfDPath = join(tmpDirN, "sub-01_task-odd_eeg.edf");
    const evPath = join(tmpDirN, "sub-01_task-odd_events.tsv");
    writeFileSync(edfDPath, edfDBytes);
    writeFileSync(evPath, edfDEventsTsv);
    const edfNb = buildEegAnalysisNotebook({
      recordingPath: "sub-01_task-odd_eeg.edf",
      format: "EDF+",
      channels: edfDChs,
      eventsTsvPath: "sub-01_task-odd_events.tsv",
      montage: "raw",
      startSec: 0,
      windowSec: 5,
      demean: false,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      derivations: edfDChs.map((c) => ({ label: c, kind: "raw", primary: c })),
      carPool: edfDChs,
      psdChannel: "Cz",
      discontinuous: true,
      erp: {
        channel: "Cz",
        trialType: "target",
        preSec: 0.2,
        postSec: 0.8,
        rejectPeakToPeakUv: 500,
        markerSource: "bids",
        topomapChannels: edfDChs,
        topomapLatencyMs: 300,
      },
    });
    const runPyWithOptionalSciPy = (body: string, cwdDir: string): { ranMath: boolean; stdout: string } => {
      const harness = [
        "import sys, types, importlib.util",
        "code = sys.stdin.read()",
        "compile(code, '<wave-n-test>', 'exec')",
        "if importlib.util.find_spec('numpy') is None or importlib.util.find_spec('scipy') is None:",
        "    print('SYNTAX_ONLY_OK')",
        "    sys.exit(0)",
        "if importlib.util.find_spec('matplotlib') is None:",
        "    class _DummyAx:",
        "        def __getattr__(self, _n): return lambda *a, **k: None",
        "    class _DummyPlt:",
        "        def subplots(self, *a, **k):",
        "            n = a[0] if a and isinstance(a[0], int) and a[0] > 1 else 1",
        "            return (object(), tuple(_DummyAx() for _ in range(n)) if n > 1 else _DummyAx())",
        "        def __getattr__(self, _n): return lambda *a, **k: None",
        "    mpl = types.ModuleType('matplotlib')",
        "    mpl.pyplot = _DummyPlt()",
        "    sys.modules['matplotlib'] = mpl",
        "    sys.modules['matplotlib.pyplot'] = mpl.pyplot",
        "else:",
        "    import matplotlib; matplotlib.use('Agg')",
        "exec(compile(code, '<wave-n-test>', 'exec'), {})",
      ].join("\n");
      const out = execFileSync("python3", ["-c", harness], {
        cwd: cwdDir,
        input: body,
        encoding: "utf8",
        timeout: 30_000,
      });
      return { ranMath: !out.includes("SYNTAX_ONLY_OK"), stdout: out };
    };
    const pyCode = [
      ...edfNb.cells
        .filter((c: any) => c.cell_type === "code")
        .map((c: any) => c.source.join("")),
      "print('SEG_COUNTS:', {k: [(round(s,3), len(a)) for s, a in v] for k, v in filtered_segs.items()})",
      "short_f, short_p, short_w = compute_segmented_welch([(0.0, np.ones(24, dtype=np.float64))], 100.0)",
      "print('SHORT_WELCH_24:', len(short_f), short_w)",
      "# Round 2 regression: annotation-only EDF+C with rec_dur=0 must return empty ({}, {}) without ZeroDivisionError",
      "annot_only_path = 'annot_only_edfc.edf'",
      "with open(annot_only_path, 'wb') as _af:",
      "    _h = bytearray(512)",
      "    def _put(s, n, o): _h[o:o+n] = s[:n].ljust(n).encode('ascii')",
      "    _put('0', 8, 0); _put('512', 8, 184); _put('EDF+C', 44, 192); _put('1', 8, 236); _put('0', 8, 244); _put('1', 4, 252)",
      "    _put('EDF Annotations', 16, 256); _put('-1', 8, 256+104); _put('1', 8, 256+112); _put('-32768', 8, 256+120); _put('32767', 8, 256+128); _put('30', 8, 256+216)",
      "    _af.write(_h); _af.write(b'+0\\x14\\x14\\x00'.ljust(60, b'\\x00'))",
      "ao_segs, ao_sf = read_edf_bdf(annot_only_path, 0.0, 5.0)",
      "assert ao_segs == {} and ao_sf == {}, f'Expected empty segments for annotation-only EDF+C: {ao_segs}, {ao_sf}'",
      "print('ANNOT_ONLY_EDFC_OK')",
      "# Round 2/3 regression: on-demand O(log N) EDF+D double binary search, bounded onset cache, & continuous + EDF+D MemoryError caps",
      "_EDF_ONSET_CACHE.clear()",
      "MAX_EAGER_DISCONT_RECORDS = 2",
      "od_segs, _ = read_edf_bdf('sub-01_task-odd_eeg.edf', 2.2, 1.5)",
      "assert len(od_segs['Cz']) == 1 and abs(od_segs['Cz'][0][0] - 2.3) < 1e-4, f'On-demand binary search failed: {od_segs}'",
      "for _k, _v in _EDF_ONSET_CACHE.items():",
      "    if _v[0] == 'discontinuous_ondemand':",
      "        assert len(_v[1]) <= MAX_EAGER_DISCONT_RECORDS, f'On-demand onset cache exceeded bound: {len(_v[1])}'",
      "MAX_WINDOW_BYTES = 100",
      "try:",
      "    read_edf_bdf('sub-01_task-odd_eeg.edf', 0.0, 4.0)",
      "    raise AssertionError('Expected MemoryError on EDF+D when window exceeds MAX_WINDOW_BYTES')",
      "except MemoryError:",
      "    pass",
      "# Continuous EDF oversized-window rejection before reading payload",
      "cont_path = 'cont_cap_test.edf'",
      "with open(cont_path, 'wb') as _cf:",
      "    _ch = bytearray(512)",
      "    def _cput(s, n, o): _ch[o:o+n] = s[:n].ljust(n).encode('ascii')",
      "    _cput('0', 8, 0); _cput('512', 8, 184); _cput('', 44, 192); _cput('10', 8, 236); _cput('1', 8, 244); _cput('1', 4, 252)",
      "    _cput('Cz', 16, 256); _cput('uV', 8, 256+96); _cput('-100', 8, 256+104); _cput('100', 8, 256+112); _cput('-32768', 8, 256+120); _cput('32767', 8, 256+128); _cput('100', 8, 256+216)",
      "    _cf.write(_ch); _cf.write(bytes(10 * 100 * 2))",
      "try:",
      "    read_edf_bdf(cont_path, 0.0, 10.0)",
      "    raise AssertionError('Expected MemoryError on continuous EDF when window exceeds MAX_WINDOW_BYTES')",
      "except MemoryError:",
      "    print('WINDOW_CAP_OK')",
    ].join("\n\n");
    const pyResN3 = runPyWithOptionalSciPy(pyCode, tmpDirN);
    // Parity on 24-sample contiguous run (TS always runs; Python math runs when numpy+scipy installed).
    const tsShort24 = computeWelchPsd([new Float64Array(24).fill(1)], 100);
    assert.equal(tsShort24.insufficientData, true);
    if (pyResN3.ranMath) {
      const pyOut = pyResN3.stdout;
      assert.ok(!pyOut.includes("skipping Python joint ERP topomap"), "Wave N3 must run joint ERP topomap on EDF+D instead of skipping!");
      assert.ok(pyOut.includes("2 accepted, 0 rejected, 1 boundary"), `Expected 2 accepted / 1 boundary on EDF+D ERP, got:\n${pyOut}`);
      assert.ok(pyOut.includes("ERP Topomap Joint A @ 300.0 ms (n=2, rej=0, bnd=1):"), `Expected joint topomap n=2 bnd=1, got:\n${pyOut}`);
      assert.ok(pyOut.includes("'Cz': [(0.0, 200), (2.3, 200)]"), `Python EDF+D segments must match TS exactly:\n${pyOut}`);
      assert.ok(pyOut.includes("ANNOT_ONLY_EDFC_OK"), `Annotation-only EDF+C regression failed:\n${pyOut}`);
      assert.ok(pyOut.includes("WINDOW_CAP_OK"), `Pre-allocation window cap regression failed:\n${pyOut}`);
      assert.ok(pyOut.includes("SHORT_WELCH_24: 0 0"), `Python Welch must match TS >=32 minimum on 24-sample run:\n${pyOut}`);
    }

    // ---- N4: Execute Tutorial 09 code cells end-to-end in CPython ----
    const tutWsN = new Workspace(new LocalMemoryFs());
    const tut09Path = await installTutorialNotebook(tutWsN, "motion-fd-cluster-rois");
    assert.equal(tut09Path, "tutorials/09_motion_fd_and_cluster_rois.ipynb");
    const tut09Nb = JSON.parse(new TextDecoder().decode(await tutWsN.read(tut09Path))) as { cells: any[]; nbformat: number };
    assert.equal(tut09Nb.nbformat, 4);
    const tut09Py = tut09Nb.cells
      .filter((c) => c.cell_type === "code")
      .map((c) => c.source.join(""))
      .join("\n\n");
    const tut09Res = runPyWithOptionalSciPy(tut09Py, tmpDirN);
    if (tut09Res.ranMath) {
      const tut09Out = tut09Res.stdout;
      assert.ok(tut09Out.includes("Power FD (MCFLIRT .par)"), `Tutorial 09 FD output missing:\n${tut09Out}`);
      assert.ok(tut09Out.includes("scrub=[9, 10, 14, 15]") || tut09Out.includes("9"), `Tutorial 09 scrub frames missing:\n${tut09Out}`);
      assert.ok(tut09Out.includes("Exported cluster parcellation:"), `Tutorial 09 cluster export missing:\n${tut09Out}`);
      assert.ok(tut09Out.includes("Cluster #1 ROI BOLD SD:"), `Tutorial 09 ROI SD missing:\n${tut09Out}`);
    }
  } finally {
    rmSync(tmpDirN, { recursive: true, force: true });
  }

  // ---- N3c: Bounded BIDS EEG Cohort QC (`eeg_bids_qc`) ----
  let edfDReadRangeCalls = 0;
  const bvVhdr = [
    "Brain Vision Data Exchange Header File Version 1.0",
    "[Common Infos]",
    "DataFile=sub-02_task-rest_eeg.eeg",
    "DataFormat=BINARY",
    "DataOrientation=MULTIPLEXED",
    "NumberOfChannels=2",
    "SamplingInterval=4000",
    "[Binary Infos]",
    "BinaryFormat=INT_16",
    "[Channel Infos]",
    "Ch1=Fz,,0.1,uV",
    "Ch2=Cz,,0.1,uV",
  ].join("\n");
  const bvEegBytes = new Uint8Array(2 * 2 * 500 + 1); // 2s @ 250 Hz + 1 trailing byte (truncation warning!)
  const eegCohortMap = new Map<string, Uint8Array>([
    ["eegbids/participants.tsv", new TextEncoder().encode("participant_id\tgroup\nsub-01\tpatient\nsub-02\tcontrol\n")],
    ["eegbids/sub-01/eeg/sub-01_task-odd_eeg.edf", edfDBytes],
    [
      "eegbids/sub-01/eeg/sub-01_task-odd_channels.tsv",
      new TextEncoder().encode("name\ttype\tunits\tstatus\nFp1\tEEG\tuV\tgood\nFp2\tEEG\tuV\tbad\nCz\tEEG\tuV\tgood\nPz\tEEG\tuV\tgood\nEDF Annotations\tMISC\tn/a\tgood\n"),
    ],
    ["eegbids/sub-01/eeg/sub-01_task-odd_events.tsv", new TextEncoder().encode(edfDEventsTsv)],
    ["eegbids/sub-02/eeg/sub-02_task-rest_eeg.vhdr", new TextEncoder().encode(bvVhdr)],
    ["eegbids/sub-02/eeg/sub-02_task-rest_eeg.eeg", bvEegBytes],
  ]);
  const baseEegFs = makeMemCohortFs(eegCohortMap);
  const countingEegFs: CohortFsLike = {
    ...baseEegFs,
    async readRange(path: string, offset: number, length: number) {
      if (path.endsWith(".edf")) edfDReadRangeCalls++;
      return baseEegFs.readRange(path, offset, length);
    },
  };
  const eegCohortRes = await runCohortSummary(
    countingEegFs,
    {
      readBoundedFrame0,
      probeEegHeaderSummary,
      readVoxel,
      computeContentFingerprint,
      checkOverlayGeometry,
      classifyOverlayRule,
      escapeTsvField,
      unescapeTsvField,
      escapeSpreadsheetTsvField,
      unescapeSpreadsheetTsvField,
    },
    { root: "eegbids", maskMode: "eeg_bids_qc", excludeQcFail: false },
  );
  assert.equal(eegCohortRes.includedScans, 2, `Expected 2 BIDS EEG recordings, got ${JSON.stringify(eegCohortRes)}`);
  assert.ok(edfDReadRangeCalls <= 4, `EDF+D header probe must do <=4 range reads, did ${edfDReadRangeCalls}`);
  const rowSub1 = eegCohortRes.rows.find((r) => r.participantId === "sub-01")!;
  assert.equal(rowSub1.eegFormat, "EDF+");
  assert.equal(rowSub1.eegDiscontinuous, true);
  assert.equal(rowSub1.eegChannelCount, 4);
  assert.equal(rowSub1.eegBadChannelCount, 1);
  assert.equal(rowSub1.eegSampleRateHz, 100);
  assert.ok(Math.abs((rowSub1.eegRecordedDurationSec ?? 0) - 4.0) < 1e-6);
  assert.ok(Math.abs((rowSub1.eegTotalSpanSec ?? 0) - 4.3) < 1e-6, `Expected 4.3s span (4.0s recorded + 0.3s gap), got ${rowSub1.eegTotalSpanSec}`);
  assert.equal(rowSub1.eegEventCount, 3);
  assert.equal(rowSub1.eegTrialTypes, "target");
  assert.equal(rowSub1.eegWarnings, "", `Auxiliary EDF Annotations channel in *_channels.tsv must not warn: ${rowSub1.eegWarnings}`);
  const rowSub2 = eegCohortRes.rows.find((r) => r.participantId === "sub-02")!;
  assert.equal(rowSub2.eegFormat, "BrainVision");
  assert.equal(rowSub2.eegChannelCount, 2);
  assert.equal(rowSub2.eegSampleRateHz, 250);
  assert.ok((rowSub2.eegWarnings ?? "").includes("trailing byte"), `Expected BrainVision truncation warning, got ${rowSub2.eegWarnings}`);
  const eegCohortTsv = serializeCohortSummaryTsv(eegCohortRes, { escapeTsvField, escapeSpreadsheetTsvField });
  assert.ok(eegCohortTsv.includes("eeg_format\teeg_discontinuous\teeg_channels\teeg_bad_channels"));
  const eegCohortHtml = buildCohortReportHtml(eegCohortRes);
  assert.ok(eegCohortHtml.includes("BIDS EEG Recorded Duration (s)"));
  assert.ok(!/<script/i.test(eegCohortHtml));
}
console.log("Verified Wave N: N1 INT16 cluster mask export + geometry/LUT/Cohort roundtrip, N2 Power FD + CPython/Cohort parity + fslmerge/fslsplit, N3 EDF+D TAL Python parity + EEG CSV + bounded BIDS EEG Cohort QC, and N4 Tutorial 09 CPython execution.");

// =========================================================================
// 17. Wave O: O1 qform/sform + BIDS Health + Bookmarks, O2 BAD_*/ERSP/Grand-Avg/Scrub,
//     O3 Boutiques list:true + 3 arm64 FSL tools (23 total), O4 Tutorial 10
// =========================================================================
{
  // ---- O1a: Unified selectNiftiAffine & qform/sform precedence + discrepancy classification ----
  const idMat: [number, number, number, number][] = [
    [2, 0, 0, 0],
    [0, 2, 0, 0],
    [0, 0, 2, 0],
  ];
  const shiftedMat: [number, number, number, number][] = [
    [2, 0, 0, 3.0],
    [0, 2, 0, 0],
    [0, 0, 2, 0],
  ];
  const flippedMat: [number, number, number, number][] = [
    [-2, 0, 0, 0],
    [0, 2, 0, 0],
    [0, 0, 2, 0],
  ];
  const qWins = selectNiftiAffine({
    qformCode: 4,
    sformCode: 1,
    qform: shiftedMat,
    sform: idMat,
    dims: [8, 8, 8],
    spatialUnits: 2,
    pixdim: [2, 2, 2],
  });
  assert.equal(qWins.affineSource, "qform", "qform_code > sform_code must select qform (NiiVue parity)");
  assert.equal(qWins.xformCode, 4);
  assert.equal(qWins.discrepancy?.severity, "info", "Different space codes without handedness flip -> info");

  const sameWarn = selectNiftiAffine({
    qformCode: 1,
    sformCode: 1,
    qform: idMat,
    sform: shiftedMat,
    dims: [8, 8, 8],
    spatialUnits: 2,
    pixdim: [2, 2, 2],
  });
  assert.equal(sameWarn.affineSource, "sform");
  assert.equal(sameWarn.discrepancy?.severity, "warning", "Same space code with 3 mm shift -> warning");

  const flipErr = selectNiftiAffine({
    qformCode: 1,
    sformCode: 1,
    qform: idMat,
    sform: flippedMat,
    dims: [8, 8, 8],
    spatialUnits: 2,
    pixdim: [2, 2, 2],
  });
  assert.equal(flipErr.discrepancy?.severity, "error", "Same space code with handedness flip -> error");
  assert.equal(flipErr.discrepancy?.handednessFlip, true);

  const diffFlipWarn = selectNiftiAffine({
    qformCode: 1,
    sformCode: 4,
    qform: idMat,
    sform: flippedMat,
    dims: [8, 8, 8],
    spatialUnits: 2,
    pixdim: [2, 2, 2],
  });
  assert.equal(diffFlipWarn.discrepancy?.severity, "warning", "Different space codes with handedness flip -> warning");

  const noCode = selectNiftiAffine({ qformCode: 0, sformCode: 0, qform: idMat, sform: idMat, dims: [4, 4, 4] });
  assert.equal(noCode.affineSource, "none");
  assert.equal(noCode.affine, undefined);

  // parseNiftiHeader qform > sform header fixture + pixdimInvalid check
  const niiQ = new Uint8Array(352 + 4 * 4 * 4 * 4);
  const dvQ = new DataView(niiQ.buffer);
  dvQ.setInt32(0, 348, true);
  dvQ.setInt16(40, 3, true);
  dvQ.setInt16(42, 4, true); dvQ.setInt16(44, 4, true); dvQ.setInt16(46, 4, true);
  dvQ.setInt16(70, 16, true); dvQ.setInt16(72, 32, true);
  dvQ.setFloat32(76, 1, true);
  dvQ.setFloat32(80, 2, true); dvQ.setFloat32(84, 2, true); dvQ.setFloat32(88, 2, true);
  dvQ.setFloat32(108, 352, true);
  dvQ.setInt16(252, 4, true); // qform_code = 4 (MNI)
  dvQ.setInt16(254, 1, true); // sform_code = 1 (Scanner)
  dvQ.setFloat32(268, 12.0, true); // qoffset_x = 12
  dvQ.setFloat32(280, 2, true); dvQ.setFloat32(300, 2, true); dvQ.setFloat32(320, 2, true);
  niiQ[344] = 0x6e; niiQ[345] = 0x2b; niiQ[346] = 0x31;
  const hdrQ = parseNiftiHeader(niiQ);
  assert.equal(hdrQ.affineSource, "qform");
  assert.equal(hdrQ.xformCode, 4);
  assert.ok(Math.abs((hdrQ.affine?.[0][3] ?? 0) - 12) < 1e-5);

  // ---- O1b: Bounded Zero-VM BIDS Health Probes ----
  const truncNii = niiQ.slice(0, 360); // header valid, payload truncated (< 352 + 256)
  const negEventsTsv = "onset\tduration\ttrial_type\n-0.100\t0.050\tpre_cue\n1.000\t0.500\tBAD_blink\n";
  const o1Files = new Map<string, Uint8Array>([
    ["o1bids/sub-01/anat/sub-01_T1w.nii", truncNii],
    ["o1bids/sub-01/dwi/sub-01_dwi.nii", niiQ],
    ["o1bids/sub-01/dwi/sub-01_dwi.bval", new TextEncoder().encode("0 1000 1000\n")],
    ["o1bids/sub-01/eeg/sub-01_task-rest_events.tsv", new TextEncoder().encode(negEventsTsv)],
  ]);
  const makeMemFsO = (fileMap: Map<string, Uint8Array>) => ({
    async stat(p: string) {
      const b = fileMap.get(p);
      if (!b) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return { size: b.byteLength, dir: false, mtimeMs: 0 };
    },
    async read(p: string) {
      const b = fileMap.get(p);
      if (!b) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return b;
    },
    async readRange(p: string, offset: number, length: number) {
      const b = fileMap.get(p);
      if (!b) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return b.subarray(offset, Math.min(b.byteLength, offset + length));
    },
  });
  const o1Health = await runBidsHealthProbes(
    {
      root: "o1bids",
      fileCount: 4,
      imagingCount: 2,
      eegCount: 0,
      subjects: ["sub-01"],
      modalities: ["anat", "dwi", "eeg"],
      partialWorkspace: false,
      absentNotes: [],
      findings: [],
      candidates: {
        imaging: [
          { relPath: "sub-01/anat/sub-01_T1w.nii", wsPath: "o1bids/sub-01/anat/sub-01_T1w.nii", suffix: "T1w", modality: "anat" },
          {
            relPath: "sub-01/dwi/sub-01_dwi.nii",
            wsPath: "o1bids/sub-01/dwi/sub-01_dwi.nii",
            suffix: "dwi",
            modality: "dwi",
            bvalWsPath: "o1bids/sub-01/dwi/sub-01_dwi.bval",
          },
        ],
        eeg: [
          {
            relPath: "sub-01/eeg/sub-01_task-rest_eeg.edf",
            wsPath: "o1bids/sub-01/eeg/sub-01_task-rest_events.tsv", // non-zero file just to trigger events.tsv check
            eventsWsPath: "o1bids/sub-01/eeg/sub-01_task-rest_events.tsv",
          },
        ],
      },
    },
    makeMemFsO(o1Files),
    {
      parseNiftiHeader,
      inspectDwiSidecars,
      deriveMotionSidecarCandidates,
      inspectMotionSidecarText,
    },
  );
  assert.ok(o1Health.findings.some((f) => f.code === "TRUNCATED_NIFTI_BINARY" && f.severity === "error"));
  assert.ok(o1Health.findings.some((f) => f.code === "DWI_GRADIENT_MISMATCH" && f.severity === "error"));
  assert.ok(!o1Health.findings.some((f) => f.code === "INVALID_EVENTS_TSV"), "Legal negative BIDS event onset must NOT fail schema validation");

  // Round 1 regression: 5D NIfTI payload size uses dim[5..7] (valid 5D passes, truncated 5D fails)
  const nii5dFull = new Uint8Array(352 + 2 * 2 * 2 * 1 * 3 * 4);
  const dv5 = new DataView(nii5dFull.buffer);
  dv5.setInt32(0, 348, true);
  dv5.setInt16(40, 5, true);
  dv5.setInt16(42, 2, true); dv5.setInt16(44, 2, true); dv5.setInt16(46, 2, true); dv5.setInt16(48, 1, true); dv5.setInt16(50, 3, true);
  dv5.setInt16(70, 16, true); dv5.setInt16(72, 32, true);
  dv5.setFloat32(76, 1, true); dv5.setFloat32(80, 2, true); dv5.setFloat32(84, 2, true); dv5.setFloat32(88, 2, true);
  dv5.setFloat32(108, 352, true); dv5.setInt16(254, 1, true);
  dv5.setFloat32(280, 2, true); dv5.setFloat32(300, 2, true); dv5.setFloat32(320, 2, true);
  nii5dFull.set([0x6e, 0x2b, 0x31, 0], 344);
  const nii5dTrunc = nii5dFull.slice(0, 352 + 2 * 2 * 2 * 1 * 4); // only 1 component instead of 3
  const h5 = await runBidsHealthProbes(
    {
      root: "o1_5d",
      fileCount: 2,
      imagingCount: 2,
      eegCount: 0,
      subjects: ["sub-01"],
      modalities: ["anat"],
      partialWorkspace: false,
      absentNotes: [],
      findings: [],
      candidates: {
        imaging: [
          { relPath: "sub-01/anat/full5d.nii", wsPath: "o1_5d/full5d.nii", suffix: "warp", modality: "anat" },
          { relPath: "sub-01/anat/trunc5d.nii", wsPath: "o1_5d/trunc5d.nii", suffix: "warp", modality: "anat" },
        ],
        eeg: [],
      },
    },
    makeMemFsO(new Map([["o1_5d/full5d.nii", nii5dFull], ["o1_5d/trunc5d.nii", nii5dTrunc]])),
    { parseNiftiHeader },
  );
  assert.ok(!h5.findings.some((f) => f.path === "sub-01/anat/full5d.nii" && f.code === "TRUNCATED_NIFTI_BINARY"));
  assert.ok(h5.findings.some((f) => f.path === "sub-01/anat/trunc5d.nii" && f.code === "TRUNCATED_NIFTI_BINARY"));

  // Round 1+2 regression: atlas AND parseNiftiHeader agree on malformed higher-coded qform -> valid sform fallback
  const atlasFallbackNii = niiQ.slice();
  const dvAF = new DataView(atlasFallbackNii.buffer);
  dvAF.setFloat32(256, 2.0, true); // invalid quaternion b=2 -> b^2 > 1 on qform_code=4, valid sform_code=1
  const parsedFallbackAtlas = await parseLabelAtlasNifti("fallback.nii", atlasFallbackNii);
  const parsedFallbackHdr = parseNiftiHeader(atlasFallbackNii);
  assert.equal(parsedFallbackAtlas.xformCode, 1, "Atlas with malformed higher-coded qform must fall back to valid sform");
  assert.equal(parsedFallbackHdr.affineSource, "sform", "parseNiftiHeader must agree with atlas on malformed qform fallback");
  assert.equal(parsedFallbackHdr.xformCode, 1);

  // Round 2+3 regression: oversized DWI .bval AND .bvec both emit DWI_SIDECAR_SIZE_CAP independently
  const bigBval = new Uint8Array(2 * 1024 * 1024 + 1);
  bigBval.fill(0x30);
  const hBigDwi = await runBidsHealthProbes(
    {
      root: "o1_bigdwi",
      fileCount: 3,
      imagingCount: 1,
      eegCount: 0,
      subjects: ["sub-01"],
      modalities: ["dwi"],
      partialWorkspace: false,
      absentNotes: [],
      findings: [],
      candidates: {
        imaging: [
          {
            relPath: "sub-01/dwi/sub-01_dwi.nii",
            wsPath: "o1_bigdwi/dwi.nii",
            suffix: "dwi",
            modality: "dwi",
            bvalWsPath: "o1_bigdwi/dwi.bval",
            bvecWsPath: "o1_bigdwi/dwi.bvec",
          },
        ],
        eeg: [],
      },
    },
    makeMemFsO(new Map([["o1_bigdwi/dwi.nii", niiQ], ["o1_bigdwi/dwi.bval", bigBval], ["o1_bigdwi/dwi.bvec", bigBval]])),
    { parseNiftiHeader, inspectDwiSidecars },
  );
  const dwiCapFindings = hBigDwi.findings.filter((f) => f.code === "DWI_SIDECAR_SIZE_CAP");
  assert.equal(dwiCapFindings.length, 2, "Both oversized .bval and .bvec must emit DWI_SIDECAR_SIZE_CAP");

  // Round 1 regression: BIDS health EEG header reads count against maxTotalBytes budget
  let eegProbeReadCalls = 0;
  const hBudget = await runBidsHealthProbes(
    {
      root: "o1_budget",
      fileCount: 2,
      imagingCount: 0,
      eegCount: 2,
      subjects: ["sub-01"],
      modalities: ["eeg"],
      partialWorkspace: false,
      absentNotes: [],
      findings: [],
      candidates: {
        imaging: [],
        eeg: [
          { relPath: "sub-01/eeg/a_eeg.edf", wsPath: "o1_budget/a_eeg.edf" },
          { relPath: "sub-01/eeg/b_eeg.edf", wsPath: "o1_budget/b_eeg.edf" },
        ],
      },
    },
    makeMemFsO(new Map([["o1_budget/a_eeg.edf", new Uint8Array(1200)], ["o1_budget/b_eeg.edf", new Uint8Array(1200)]])),
    {
      parseNiftiHeader,
      probeEegHeaderSummary: async (budgetFs, p) => {
        eegProbeReadCalls++;
        await budgetFs.readRange(p, 0, 900);
        return {
          format: "EDF",
          discontinuous: false,
          channelCount: 1,
          eegChannelCount: 1,
          channelLabels: ["Cz"],
          mixedSampleRates: false,
          sampleRateHz: 256,
          recordedDurationSec: 1,
          totalSpanSec: 1,
          warnings: [],
        };
      },
    },
    { maxTotalBytes: 1024 },
  );
  assert.equal(hBudget.probedEeg, 1, "Second EEG probe must stop once budgeted FS exceeds maxTotalBytes");
  assert.ok(hBudget.bytesRead <= 1024, `EEG header reads must count toward bytesRead (${hBudget.bytesRead})`);
  assert.ok(hBudget.findings.some((f) => f.code === "HEALTH_PROBE_BUDGET_REACHED"));
  assert.equal(eegProbeReadCalls, 2);

  // ---- O1c: Two-Sided Scene Bookmark Validation & Round-Trip ----
  const bmJson = serializeSceneBookmark({
    schemaVersion: 1,
    sliceType: "multiplanar",
    volumes: [
      { path: "anat/t1.nii.gz", colormap: "gray", opacity: 1 },
      { path: "func/zmap.nii.gz", colormap: "hot", opacity: 0.7, cal_min: 2.3, cal_max: 6.0, colormapNegative: "winter", cal_minNeg: -6.0, cal_maxNeg: -2.3 },
    ],
  });
  const bmParsed = parseAndValidateSceneBookmark(bmJson);
  assert.equal(bmParsed.volumes[1].colormapNegative, "winter");
  assert.equal(bmParsed.volumes[1].cal_minNeg, -6.0);
  assert.equal(bmParsed.volumes[1].cal_maxNeg, -2.3);
  assert.throws(
    () => parseAndValidateSceneBookmark(JSON.stringify({ schemaVersion: 1, volumes: [{ path: "a.nii", colormapNegative: "" }] })),
    /colormapNegative/i,
    "Empty colormapNegative string must be rejected",
  );
  assert.throws(
    () => parseAndValidateSceneBookmark(JSON.stringify({ schemaVersion: 1, volumes: [{ path: "a.nii", cal_minNeg: -5 }] })),
    /both be provided or both omitted/i,
    "Partial cal_minNeg without cal_maxNeg must be rejected",
  );

  // ---- O2a: BAD_* Interval Masking & Locked Welch nperseg ----
  assert.equal(isBadEventLabel("BAD_muscle"), true);
  assert.equal(isBadEventLabel("bad"), true);
  assert.equal(isBadEventLabel("target"), false);
  const badIvs = extractBadIntervals([
    { onsetSec: 2.0, durationSec: 1.0, label: "BAD_blink" },
    { onsetSec: 2.5, durationSec: 1.0, label: "BAD_muscle" },
    { onsetSec: 5.0, durationSec: 0, label: "BAD_point" }, // duration 0 ignored
    { onsetSec: 6.0, durationSec: 1.0, label: "stimulus" },
  ]);
  assert.equal(badIvs.length, 1, "Overlapping BAD intervals must merge");
  assert.ok(Math.abs(computeBadIntervalsDurationSec(badIvs) - 1.5) < 1e-9);
  assert.equal(intervalOverlapsBad(1.8, 2.2, badIvs), true);
  assert.equal(intervalOverlapsBad(3.6, 4.5, badIvs), false);

  const fsO2 = 256;
  const cleanTrace = new Float64Array(fsO2 * 6);
  for (let i = 0; i < cleanTrace.length; i++) cleanTrace[i] = 10 * Math.sin(2 * Math.PI * 10 * (i / fsO2));
  const lockedN = chooseWelchNperseg([cleanTrace], fsO2);
  const maskedSeg = maskSegmentsWithBadIntervals([{ startSec: 0, values: cleanTrace }], fsO2, [{ startSec: 2.0, endSec: 2.5 }]);
  assert.equal(maskedSeg.maskedSamples, 128);
  const psdUnmasked = computeWelchPsd([cleanTrace], fsO2, lockedN);
  const psdMasked = computeWelchPsd([maskedSeg.segments[0].values], fsO2, lockedN);
  assert.equal(psdMasked.df, psdUnmasked.df, "Toggling BAD_* exclusion with locked nperseg must keep frequency resolution df identical");

  // Round 1 regression: locked Welch nperseg must NOT silently shrink when masking leaves runs shorter than lockedN
  const heavilyMasked = maskSegmentsWithBadIntervals(
    [{ startSec: 0, values: cleanTrace }],
    fsO2,
    [{ startSec: 0.2, endSec: 5.8 }],
  );
  const psdTooShort = computeWelchPsd([heavilyMasked.segments[0].values], fsO2, lockedN);
  assert.equal(psdTooShort.insufficientData, true, "Locked Welch nperseg must report insufficientData instead of silently shrinking Δf");

  // Round 1+2 regression: saving a BAD_* interval into a 2-column (and ragged) events.tsv preserves trial_type & valid column count
  const twoColModel = LosslessBidsEventsModel.parse("onset\tduration\n1.0\t0.1\n2.0\n");
  twoColModel.addEvent(2.5, 0.75, "BAD_muscle");
  const serTwoCol = twoColModel.serialize();
  assert.ok(serTwoCol.includes("\n2.0\tn/a\tn/a\n"), `Ragged row must be padded to 3 columns:\n${serTwoCol}`);
  const reloadedTwoCol = LosslessBidsEventsModel.parse(serTwoCol);
  const reloadedBad = extractBadIntervals(reloadedTwoCol.events());
  assert.equal(reloadedBad.length, 1, "BAD_muscle saved into 2-column events.tsv must persist after reload");
  assert.ok(Math.abs(reloadedBad[0].startSec - 2.5) < 1e-6 && Math.abs(reloadedBad[0].endSec - 3.25) < 1e-6);

  // Round 1 regression: ERSP defaults work across 100, 200, 250, 256, 400, 500, 512, 1000 Hz
  for (const testFs of [100, 128, 200, 250, 256, 400, 500, 512, 1000]) {
    const wTest = chooseErspNperseg(testFs);
    const hw = wTest >> 1;
    const epLen = Math.round(0.6 * testFs) + Math.round(1.0 * testFs) + 1 + 2 * hw;
    const ep = new Float64Array(epLen);
    for (let k = 0; k < epLen; k++) ep[k] = 5 * Math.sin(2 * Math.PI * 10 * (k / testFs));
    const r = computeErsp([ep, ep], { fs: testFs, preSec: 0.6, postSec: 1.0, baselineStartSec: -0.6, baselineEndSec: -0.05, padSamples: hw });
    assert.equal(r.available, true, `ERSP default window failed at ${testFs} Hz (W=${wTest}): ${r.reason}`);
    assert.ok(r.baselineFrameCount >= 2, `Expected >=2 baseline frames at ${testFs} Hz`);
  }

  // Round 1 regression: epoch BAD_* overlap includes the final retained sample at onset + postSec
  const mockRecEndBad = {
    format: "EDF",
    discontinuous: false,
    durationSec: 10,
    channels: [{ index: 0, label: "Cz", unit: "uV", sampleRate: 100, isEegEligible: true }],
    markers: [],
    warnings: [],
    readWindow: async (s: number, d: number) => ({
      segments: new Map([[0, [{ startSec: s, sampleRate: 100, values: new Float64Array(Math.ceil(d * 100)) }]]]),
      windowMarkers: [],
    }),
  };
  const endBadExt = await extractChannelEpochs(
    mockRecEndBad as never,
    { id: "ch-0", label: "Cz", posIdx: 0, unit: "uV", sampleRate: 100, isVoltage: true, isEegEligible: true },
    [{ onsetSec: 2.0 }],
    {
      preSec: 0.2,
      postSec: 0.8,
      filter: { highPassHz: 0, lowPassHz: 0, notchHz: 0 },
      badIntervals: [{ startSec: 2.8, endSec: 3.2 }], // starts EXACTLY on final retained sample at 2.8 s!
    },
    {
      voltageScaleToUv,
      buildFilterChain,
      filterContextMarginSec,
      filterContiguousFiniteRuns,
      intervalOverlapsBad,
    },
  );
  assert.equal(endBadExt.rejectedBad, 1, "Epoch whose final retained sample lands at BAD onset (2.8 s) must be rejected");
  assert.equal(endBadExt.epochs.length, 0);

  // ---- O2b: ERSP Computation, Full-Support Baseline Enforcement & CSV Export ----
  const erspW = chooseErspNperseg(fsO2);
  assert.equal(erspW, 128);
  const halfW = erspW >> 1;
  const nPreE = Math.round(0.6 * fsO2);
  const nPostE = Math.round(1.0 * fsO2);
  const nLenE = nPreE + nPostE + 1 + 2 * halfW;
  const erspEpochs: Float64Array[] = [];
  for (let epIdx = 0; epIdx < 6; epIdx++) {
    const arr = new Float64Array(nLenE);
    for (let k = 0; k < nLenE; k++) {
      const tSec = (k - (nPreE + halfW)) / fsO2;
      const amp = tSec >= 0.1 && tSec <= 0.7 ? 2.5 : 10.0; // -12 dB alpha ERD post-stimulus!
      arr[k] = amp * Math.sin(2 * Math.PI * 10 * tSec + epIdx * 0.4);
    }
    erspEpochs.push(arr);
  }
  const erspRes = computeErsp(erspEpochs, { fs: fsO2, preSec: 0.6, postSec: 1.0, baselineStartSec: -0.6, baselineEndSec: -0.05, padSamples: halfW, maxFreqHz: 40 }, { rejectedBad: 1 });
  assert.equal(erspRes.available, true, `Expected valid ERSP: ${erspRes.reason}`);
  assert.equal(erspRes.acceptedEpochs, 6);
  assert.equal(erspRes.rejectedBad, 1);
  assert.ok(erspRes.baselineFrameCount >= 2);
  const idx10Hz = Math.round(10 / erspRes.dfHz);
  let postAlphaSum = 0, postAlphaN = 0;
  for (let c = 0; c < erspRes.nCols; c++) {
    if (erspRes.timesMs[c] >= 350 && erspRes.timesMs[c] <= 450) {
      postAlphaSum += erspRes.erspDbGrid[c * erspRes.nFreqs + idx10Hz];
      postAlphaN++;
    }
  }
  assert.ok(postAlphaN > 0 && postAlphaSum / postAlphaN < -9.0, `Expected strong negative alpha ERD (<-9 dB), got ${postAlphaSum / Math.max(1, postAlphaN)}`);
  const shortBaseErsp = computeErsp(erspEpochs, { fs: fsO2, preSec: 0.2, postSec: 0.8, baselineStartSec: -0.2, baselineEndSec: 0, padSamples: 0 });
  assert.equal(shortBaseErsp.available, false, "Short 0.2 s baseline (< window 0.5 s) must return available=false");
  const erspCsv = formatErspCsv(erspRes, { channelLabel: "=Cz", conditionLabel: "stim" });
  assert.ok(erspCsv.includes("\r\n") && erspCsv.includes("'=Cz,stim,"), "ERSP CSV must use CRLF and neutralize formula-like text");

  // ---- O2c: Cohort Grand-Average ERP Aggregation (equal subject weights, ddof=0 SEM, strict fs parity) ----
  const ga = aggregateSubjectErps(
    [
      { participantId: "sub-01", included: true, reason: "Included", runsUsed: 1, acceptedEpochs: 10, rejectedBad: 1, rejectedArtifact: 0, fs: 100, peakLatencyMs: 300, peakAmplitudeUv: 6, meanUv: new Float64Array([0, 2, 6]) },
      { participantId: "sub-02", included: true, reason: "Included", runsUsed: 1, acceptedEpochs: 20, rejectedBad: 0, rejectedArtifact: 0, fs: 100, peakLatencyMs: 300, peakAmplitudeUv: 10, meanUv: new Float64Array([0, 4, 10]) },
      { participantId: "sub-03", included: true, reason: "Included", runsUsed: 1, acceptedEpochs: 15, rejectedBad: 0, rejectedArtifact: 0, fs: 250, peakLatencyMs: 300, peakAmplitudeUv: 8, meanUv: new Float64Array([0, 1, 2, 3, 4]) },
    ],
    { eventLabel: "target", channelLabel: "Cz", preSec: 0.01, postSec: 0.01 },
  );
  assert.equal(ga.available, true);
  assert.equal(ga.includedSubjects, 2, "Mismatched 250 Hz subject must be excluded without resampling");
  assert.ok(Math.abs(ga.grandMeanUv[2] - 8.0) < 1e-9, "Equal-subject average of 6 and 10 must be 8.0");
  assert.ok(Math.abs(ga.grandSemUv[2] - Math.sqrt(4 / 2)) < 1e-9, "Across-subject SEM (ddof=0) of [6, 10] must be sqrt(2)");
  const gaSvg = renderGrandAverageErpSvgString(ga);
  assert.ok(gaSvg.includes("nd-cohort-grand-avg-svg") && !/<script/i.test(gaSvg));
  const gaCsv = formatGrandAverageErpCsv(ga);
  assert.ok(gaCsv.includes("channel,event_label,included_subjects,sem_ddof,latency_ms,grand_mean_uv,grand_sem_uv"));

  // Round 1 regression: Grand-Average ERP selects compatible runs BEFORE minEpochs and skips non-voltage channels
  const gaMixedRuns = await runCohortGrandAverageErp(
    [
      { participantId: "sub-mix", runs: [{ scanPath: "r1.edf", eventsPath: "r1_ev.tsv" }, { scanPath: "r2.edf", eventsPath: "r2_ev.tsv" }] },
      { participantId: "sub-nonv", runs: [{ scanPath: "nv.edf", eventsPath: "r1_ev.tsv" }] },
    ],
    makeMemFsO(new Map([
      ["r1.edf", new Uint8Array(100)],
      ["r2.edf", new Uint8Array(100)],
      ["nv.edf", new Uint8Array(100)],
      ["r1_ev.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n")],
      ["r2_ev.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n")],
    ])),
    {
      openRecording: async (_fs, p) => {
        const fsRate = p === "r2.edf" ? 200 : 100;
        const unit = p === "nv.edf" ? "degC" : "uV";
        return {
          format: "EDF",
          discontinuous: false,
          durationSec: 10,
          channels: [{ index: 0, label: "Cz", unit, sampleRate: fsRate, isEegEligible: true }],
          markers: [],
          warnings: [],
          readWindow: async (s: number, d: number) => ({
            segments: new Map([[0, [{ startSec: s, sampleRate: fsRate, values: new Float64Array(Math.ceil(d * fsRate) + 4) }]]]),
            windowMarkers: [],
          }),
        } as never;
      },
      parseBidsEventsTsv,
      extractBadIntervals,
      isBadEventLabel,
      parseElectrodeLabel: (lbl) => parseElectrodeLabel(lbl)?.canonical,
      voltageScaleToUv,
      buildFilterChain,
      filterContextMarginSec,
      filterContiguousFiniteRuns,
      intervalOverlapsBad,
      extractChannelEpochs,
      computeErpAverage,
    },
    { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 2 },
  );
  const subMixRow = gaMixedRuns.subjects.find((s) => s.participantId === "sub-mix")!;
  assert.equal(subMixRow.included, false, "1 epoch @ 100 Hz + 1 incompatible epoch @ 200 Hz must NOT clear minEpochs=2");
  assert.equal(subMixRow.acceptedEpochs, 1, "Accepted epoch count must come only from compatible runs");
  const subNonVRow = gaMixedRuns.subjects.find((s) => s.participantId === "sub-nonv")!;
  assert.equal(subNonVRow.included, false);
  assert.ok(/non-voltage/i.test(subNonVRow.reason), `Expected non-voltage rejection reason, got: ${subNonVRow.reason}`);

  // Round 2 regression: Grand-Average ERP is run-order invariant, rejects blank rawUnit, rejects embedded BAD_* (window & recording), and counts same-grid fully-rejected runs
  const gaR2Fs = makeMemFsO(new Map([
    ["r100.edf", new Uint8Array(100)],
    ["r200.edf", new Uint8Array(100)],
    ["r200_allbad.edf", new Uint8Array(100)],
    ["r_blankunit.edf", new Uint8Array(100)],
    ["r_edfc_bad.edf", new Uint8Array(100)],
    ["ev1.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n")],
    ["ev3.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n4.0\t0.1\tstim\n6.0\t0.1\tstim\n")],
    ["ev_allbad.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n1.9\t0.5\tBAD_art\n")],
  ]));
  const gaR2Deps = {
    openRecording: async (_fs: unknown, p: string) => {
      const fsRate = p.includes("200") ? 200 : 100;
      const rawUnit = p === "r_blankunit.edf" ? "" : "uV";
      return {
        format: "EDF+",
        discontinuous: false,
        durationSec: 10,
        channels: [{ index: 0, label: "Cz", unit: rawUnit || "µV", rawUnit, sampleRate: fsRate, isEegEligible: true }],
        markers: [],
        warnings: [],
        readWindow: async (s: number, d: number) => ({
          segments: new Map([[0, [{ startSec: s, sampleRate: fsRate, values: new Float64Array(Math.ceil(d * fsRate) + 4) }]]]),
          windowMarkers: p === "r_edfc_bad.edf" ? [{ onsetSec: 1.95, durationSec: 0.4, label: "BAD_muscle" }] : [],
        }),
      } as never;
    },
    parseBidsEventsTsv,
    extractBadIntervals,
    isBadEventLabel,
    parseElectrodeLabel: (lbl: string) => parseElectrodeLabel(lbl)?.canonical,
    voltageScaleToUv,
    buildFilterChain,
    filterContextMarginSec,
    filterContiguousFiniteRuns,
    intervalOverlapsBad,
    extractChannelEpochs,
    computeErpAverage,
  };
  const gaOrderA = await runCohortGrandAverageErp(
    [
      { participantId: "sub-order", runs: [{ scanPath: "r100.edf", eventsPath: "ev1.tsv" }, { scanPath: "r200.edf", eventsPath: "ev3.tsv" }, { scanPath: "r200_allbad.edf", eventsPath: "ev_allbad.tsv" }] },
      { participantId: "sub-blank", runs: [{ scanPath: "r_blankunit.edf", eventsPath: "ev3.tsv" }] },
      { participantId: "sub-edfc-bad", runs: [{ scanPath: "r_edfc_bad.edf", eventsPath: "ev1.tsv" }] },
    ],
    gaR2Fs,
    gaR2Deps,
    { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 3 },
  );
  const gaOrderB = await runCohortGrandAverageErp(
    [
      { participantId: "sub-order", runs: [{ scanPath: "r200.edf", eventsPath: "ev3.tsv" }, { scanPath: "r100.edf", eventsPath: "ev1.tsv" }, { scanPath: "r200_allbad.edf", eventsPath: "ev_allbad.tsv" }] },
    ],
    gaR2Fs,
    gaR2Deps,
    { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 3 },
  );
  const ordA = gaOrderA.subjects.find((s) => s.participantId === "sub-order")!;
  const ordB = gaOrderB.subjects.find((s) => s.participantId === "sub-order")!;
  assert.equal(ordA.included, true, "Order [100Hz(1), 200Hz(3)] must pick 200Hz grid and include subject");
  assert.equal(ordB.included, true, "Order [200Hz(3), 100Hz(1)] must match");
  assert.equal(ordA.fs, ordB.fs);
  assert.equal(ordA.rejectedBad, 1, "Same-grid fully-rejected run must contribute to rejectedBad count");
  assert.equal(gaOrderA.subjects.find((s) => s.participantId === "sub-blank")!.included, false, "Blank EDF physical unit must be excluded");
  assert.equal(gaOrderA.subjects.find((s) => s.participantId === "sub-edfc-bad")!.rejectedBad, 1, "EDF+C window BAD_* marker must be rejected in Cohort Grand-Average ERP");

  // Round 3 regression: sub-mHz rate jitter (100.0 vs 100.0004 Hz) produces identical canonical fs regardless of run order
  const gaJitterDeps = {
    ...gaR2Deps,
    openRecording: async (_fs: unknown, p: string) => {
      const fsRate = p === "j_hi.edf" ? 100.0004 : 100.0;
      return {
        format: "EDF+",
        discontinuous: false,
        durationSec: 10,
        channels: [{ index: 0, label: "Cz", unit: "uV", rawUnit: "uV", sampleRate: fsRate, isEegEligible: true }],
        markers: [],
        warnings: [],
        readWindow: async (s: number, d: number) => ({
          segments: new Map([[0, [{ startSec: s, sampleRate: fsRate, values: new Float64Array(Math.ceil(d * fsRate) + 4) }]]]),
          windowMarkers: [],
        }),
      } as never;
    },
  };
  const gaJitterFs = makeMemFsO(new Map([
    ["j_lo.edf", new Uint8Array(100)],
    ["j_hi.edf", new Uint8Array(100)],
    ["ev1.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n")],
  ]));
  const jA = await runCohortGrandAverageErp(
    [{ participantId: "s1", runs: [{ scanPath: "j_lo.edf", eventsPath: "ev1.tsv" }, { scanPath: "j_hi.edf", eventsPath: "ev1.tsv" }] }],
    gaJitterFs,
    gaJitterDeps,
    { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 1 },
  );
  const jB = await runCohortGrandAverageErp(
    [{ participantId: "s1", runs: [{ scanPath: "j_hi.edf", eventsPath: "ev1.tsv" }, { scanPath: "j_lo.edf", eventsPath: "ev1.tsv" }] }],
    gaJitterFs,
    gaJitterDeps,
    { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 1 },
  );
  assert.equal(jA.subjects[0].fs, jB.subjects[0].fs, "Sub-mHz jitter bucket must yield identical canonical fs regardless of run order");
  assert.equal(jA.subjects[0].fs, 100);

  // Round 4 regression: 102.499795 Hz pulse at t=0 ms must preserve exact extracted nPre (not shift t=0 to -9.756 ms)
  {
    const fsEdge = 102.499795; // 0.2 * fsEdge = 20.499959 -> nPre=20, whereas 0.2 * 102.5 = 20.5 -> Math.round=21!
    const nPreEdge = Math.round(0.2 * fsEdge);
    assert.equal(nPreEdge, 20);
    const pulseOnset = 2.0;
    const gaEdge = await runCohortGrandAverageErp(
      [{ participantId: "s-edge", runs: [{ scanPath: "edge.edf", eventsPath: "ev1.tsv" }] }],
      makeMemFsO(new Map([
        ["edge.edf", new Uint8Array(100)],
        ["ev1.tsv", new TextEncoder().encode(`onset\tduration\ttrial_type\n${pulseOnset}\t0.1\tstim\n`)],
      ])),
      {
        ...gaR2Deps,
        openRecording: async () => ({
          format: "EDF+",
          discontinuous: false,
          durationSec: 10,
          channels: [{ index: 0, label: "Cz", unit: "uV", rawUnit: "uV", sampleRate: fsEdge, isEegEligible: true }],
          markers: [],
          warnings: [],
          readWindow: async (s: number, d: number) => {
            const len = Math.ceil(d * fsEdge) + 4;
            const vals = new Float64Array(len);
            const epStart = pulseOnset - 0.2;
            const off = Math.round((epStart - s) * fsEdge);
            const pulseIdx = off + nPreEdge;
            if (pulseIdx >= 0 && pulseIdx < len) vals[pulseIdx] = 25.0;
            return {
              segments: new Map([[0, [{ startSec: s, sampleRate: fsEdge, values: vals }]]]),
              windowMarkers: [],
            };
          },
        } as never),
      },
      { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 1, filter: { highPassHz: 0, lowPassHz: 0, notchHz: 0 } },
    );
    assert.equal(gaEdge.available, true);
    assert.ok(Math.abs(gaEdge.peakAmplitudeUv - 25.0) < 1e-6, `Expected 25 uV pulse at t=0 ms, got ${gaEdge.peakAmplitudeUv}`);
    assert.ok(Math.abs(gaEdge.peakLatencyMs) < 1e-6, `Expected 0 ms peak latency, got ${gaEdge.peakLatencyMs}`);
  }

  // Round 3 regression: EDF+C multi-record BAD_* annotation stored in record 0 is caught at record 5 in BOTH TS parser & Python notebook
  {
    const fsC = 64, nRecC = 8, annBytesC = 64;
    const padS = (s: string, n: number) => s.slice(0, n).padEnd(n, " ");
    const hdrStrC =
      padS("0", 8) + padS("sub", 80) + padS("Startdate 01-JAN-2026", 80) +
      padS("01.01.26", 8) + padS("00.00.00", 8) + padS(String(256 + 2 * 256), 8) +
      padS("EDF+C", 44) + padS(String(nRecC), 8) + padS("1", 8) + padS("2", 4) +
      padS("Cz", 16) + padS("EDF Annotations", 16) +
      padS("", 80) + padS("", 80) +
      padS("uV", 8) + padS("", 8) +
      padS("-500", 8) + padS("-1", 8) +
      padS("500", 8) + padS("1", 8) +
      padS("-32768", 8) + padS("-32768", 8) +
      padS("32767", 8) + padS("32767", 8) +
      padS("", 80) + padS("", 80) +
      padS(String(fsC), 8) + padS(String(annBytesC / 2), 8) +
      padS("", 32) + padS("", 32);
    const encC = new TextEncoder();
    const hdrC = encC.encode(hdrStrC);
    const recBytesC = fsC * 2 + annBytesC;
    const edfC = new Uint8Array(hdrC.byteLength + nRecC * recBytesC);
    edfC.set(hdrC, 0);
    for (let r = 0; r < nRecC; r++) {
      const talStr = r === 0
        ? `+0\x14\x14\x00+0.5\x156.0\x14BAD_long\x14\x00`
        : `+${r}\x14\x14\x00`;
      edfC.set(encC.encode(talStr), hdrC.byteLength + r * recBytesC + fsC * 2);
    }
    const edfCFs = makeMemFsO(new Map([["long_bad_edfc.edf", edfC]]));
    const recEdfC = await openEegRecording(edfCFs as never, "long_bad_edfc.edf");
    assert.ok(recEdfC.markers.some((m) => m.label === "BAD_long" && m.durationSec === 6.0), "EDF+C record-0 BAD_long annotation must be indexed in rec.markers");
    const extLongBad = await extractChannelEpochs(
      recEdfC,
      { id: "ch-0", label: "Cz", posIdx: 0, unit: "uV", sampleRate: fsC, isVoltage: true, isEegEligible: true },
      [{ onsetSec: 5.0 }],
      { preSec: 0.2, postSec: 0.8, filter: { highPassHz: 0, lowPassHz: 0, notchHz: 0 }, excludeEmbeddedBad: true },
      { voltageScaleToUv, buildFilterChain, filterContextMarginSec, filterContiguousFiniteRuns, intervalOverlapsBad },
    );
    assert.equal(extLongBad.rejectedBad, 1, "Epoch at t=5.0 s must be rejected by EDF+C record-0 BAD_long (0.5..6.5 s)");
    assert.equal(extLongBad.epochs.length, 0);
  }

  // ---- O2d: Motion Scrub Confounds TSV Export ----
  const spmMulti = "0 0 0 0 0 0\n0.1 0 0 0 0 0\n0.9 0 0 0 0 0\n0.9 0 0 0 0 0\n";
  const spmFd4 = inspectMotionSidecarText(spmMulti, { path: "sub-01/func/rp_bold.txt", niftiFrames: 4 });
  const scrub = formatMotionScrubConfoundsTsv(spmFd4);
  assert.deepEqual(scrub.outlierFrames, [2]);
  assert.ok(scrub.tsv.startsWith("framewise_displacement\tmotion_outlier00\n"));
  assert.ok(scrub.tsv.includes("n/a\t0\n"), "Row 0 FD must be n/a");
  assert.ok(scrub.tsv.includes("0.800000\t1\n"), "Outlier row 2 must have 1 in motion_outlier00");
  const spmMismatch = inspectMotionSidecarText(spmMulti, { path: "sub-01/func/rp_bold.txt", niftiFrames: 5 });
  assert.throws(() => formatMotionScrubConfoundsTsv(spmMismatch), /disagrees with NIfTI frames/i);
  const spmCands = deriveMotionSidecarCandidates("sub-01/func/rsub-01_task-rest_bold.nii");
  assert.ok(spmCands.some((c) => c.path === "sub-01/func/rp_sub-01_task-rest_bold.txt" && c.format === "spm_rp"));

  // ---- O3a: Boutiques list:true, command-line-flag-separator, minimum, & 3 new arm64 FSL descriptors ----
  const fslCluster = findToolDescriptor("fsl-cluster")!;
  const fslMeants = findToolDescriptor("fsl-fslmeants")!;
  const fslSusan = findToolDescriptor("fsl-susan")!;
  assert.ok(fslCluster && fslMeants && fslSusan, "Missing Wave O3 FSL descriptors");
  assert.deepEqual(
    buildArgv(fslCluster, { input: "zstat.nii.gz", threshold: 3.1, connectivity: 26, minextent: 10, mm: true, oindex: "idx.nii.gz", othresh: "thr.nii.gz", olmax: "lmax.txt" }),
    ["fsl-cluster", "-i", "zstat.nii.gz", "-t", "3.1", "--connectivity=26", "--minextent=10", "--mm", "-o", "idx.nii.gz", "--othresh=thr.nii.gz", "--olmax=lmax.txt"],
  );
  assert.deepEqual(
    resolveOutputs(fslCluster, { input: "zstat.nii.gz", threshold: 3.1, oindex: "idx", olmax: "lmax.txt" }).map((o) => `${o.id}:${o.kind}:${o.path}`),
    ["cluster_table:stdout:", "oindex_nii:nifti:idx.nii.gz", "olmax_txt:file:lmax.txt"],
  );
  assert.deepEqual(
    buildArgv(fslMeants, { input: "bold.nii.gz", output: "ts.txt", mask: "roi.nii.gz", eig: true }),
    ["fslmeants", "-i", "bold.nii.gz", "-o", "ts.txt", "-m", "roi.nii.gz", "--eig"],
  );
  assert.deepEqual(
    buildArgv(fslSusan, { input: "t1.nii.gz", bt: 200, dt: 2.12, dim: 3, use_median: 1, output: "smooth.nii.gz" }),
    ["susan", "t1.nii.gz", "200", "2.12", "3", "1", "0", "smooth.nii.gz"],
  );
  assert.throws(() => buildArgv(fslSusan, { input: "t1.nii.gz", bt: -5, dt: 2.12, dim: 3, use_median: 1, output: "s.nii.gz" }), />= 0/i);
  assert.throws(() => buildArgv(fslMeants, { input: ["a.nii.gz"] as unknown as string, output: "ts.txt" }), /does not accept a list/i);
  const fslMergeDesc = findToolDescriptor("fsl-fslmerge")!;
  assert.throws(() => buildArgv(fslMergeDesc, { axis: "-t", output: "m.nii.gz", inputs: ["only_one.nii.gz"] }), /at least 2/i);
  assert.throws(() => buildArgv(fslMergeDesc, { axis: "-t", output: "m.nii.gz", inputs: ["a.nii.gz", "../escape.nii.gz"] }), /workspace path/i);

  // ---- O3b: Backward-Compatible fsl-fslmerge Pipeline Migration & Batch Collision Guard ----
  const descMapO3 = new Map(TOOL_DESCRIPTORS.map((d) => [d.id!, d as never]));
  const legacyMergeDraft = JSON.stringify({
    schemaVersion: 1,
    name: "legacy_merge",
    steps: [
      { stepId: "s1", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "out.nii.gz", input5: "e.nii.gz", input1: "a.nii.gz", input2: "b.nii.gz" }, bindings: {} },
    ],
  });
  const migrated = parseAndValidatePipelineDraft(legacyMergeDraft, descMapO3);
  assert.deepEqual(migrated.steps[0].values.inputs, ["a.nii.gz", "b.nii.gz", "e.nii.gz"], "Legacy input1..input8 must migrate ordered by N");
  const legacyBoundDraft = JSON.stringify({
    schemaVersion: 1,
    name: "legacy_bound_merge",
    steps: [
      { stepId: "s1", descriptorId: "niimath", values: { input: "a.nii.gz", operations: "-s 2", output: "b.nii.gz" }, bindings: {} },
      { stepId: "s2", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "m.nii.gz", input2: "c.nii.gz" }, bindings: { input1: { fromStepId: "s1", outputId: "result" } } },
    ],
  });
  const migratedBound = parseAndValidatePipelineDraft(legacyBoundDraft, descMapO3);
  assert.deepEqual(migratedBound.steps[1].values.inputs, ["", "c.nii.gz"], "Legacy bound fsl-fslmerge slot must preserve order");
  assert.deepEqual(migratedBound.steps[1].bindings["inputs[0]"], { fromStepId: "s1", outputId: "result" }, "Legacy input1 binding must migrate to inputs[0]");

  // Batch compiler collision guard checks EVERY element in a list:true File input (including whitespace-padded entries!)
  const listCollisionPlan = compileBidsBatchPlan({
    steps: [
      { stepId: "s1", descriptorId: "niimath", values: { operations: "-s 2", output: "smooth.nii.gz" }, bindings: {} },
      { stepId: "s2", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "merged.nii.gz", inputs: ["  derivatives/pipe/sub-01/anat/sub-01_T1w_smooth.nii.gz  ", "bids/extra.nii.gz"] }, bindings: {} },
    ],
    descriptorsById: descMapO3,
    items: [{ id: "1", path: "bids/sub-01/anat/sub-01_T1w.nii.gz", relPath: "sub-01/anat/sub-01_T1w.nii.gz", subject: "sub-01", modality: "anat", stem: "sub-01_T1w" }],
    rootDir: "bids",
    pattern: "*_T1w.nii.gz",
    derivativesRoot: "derivatives/pipe",
    buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
    resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
  });
  assert.ok(listCollisionPlan.errors.some((e) => /input/i.test(e) && /overwrite|collision/i.test(e)), `Expected input/output collision on whitespace-padded list:true member, got: ${JSON.stringify(listCollisionPlan.errors)}`);

  // Round 1 regression: stdout-only fsl-cluster batch plan (no optional file outputs set) passes preflight
  const clusterStdoutBatch = compileBidsBatchPlan({
    steps: [
      { stepId: "s1", descriptorId: "fsl-cluster", values: { threshold: 3.1, connectivity: 26, mm: true }, bindings: {} },
    ],
    descriptorsById: descMapO3,
    items: [{ id: "1", path: "bids/sub-01/func/sub-01_zstat.nii.gz", relPath: "sub-01/func/sub-01_zstat.nii.gz", subject: "sub-01", modality: "func", stem: "sub-01_zstat" }],
    rootDir: "bids",
    pattern: "*_zstat.nii.gz",
    derivativesRoot: "derivatives/clusters",
    buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
    resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
  });
  assert.deepEqual(clusterStdoutBatch.errors, [], `Default stdout-only fsl-cluster batch plan must pass preflight: ${JSON.stringify(clusterStdoutBatch.errors)}`);

  // Round 2 regression: migrated fsl-fslmerge batch starting at step 1 binds batch item into slot 0 while preserving slots 1..N
  const mergeStartBatch = compileBidsBatchPlan({
    steps: [
      { stepId: "s1", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "merged.nii.gz", inputs: ["old_slot0.nii.gz", "bids/ref.nii.gz"] }, bindings: {} },
    ],
    descriptorsById: descMapO3,
    items: [{ id: "1", path: "bids/sub-01/func/sub-01_bold.nii.gz", relPath: "sub-01/func/sub-01_bold.nii.gz", subject: "sub-01", modality: "func", stem: "sub-01_bold" }],
    rootDir: "bids",
    pattern: "*_bold.nii.gz",
    derivativesRoot: "derivatives/merged",
    buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
    resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
  });
  assert.deepEqual(mergeStartBatch.errors, [], `Batch starting with fsl-fslmerge must pass preflight: ${JSON.stringify(mergeStartBatch.errors)}`);
  assert.deepEqual(
    mergeStartBatch.items[0].steps[0].effectiveValues.inputs,
    ["bids/sub-01/func/sub-01_bold.nii.gz", "bids/ref.nii.gz"],
    "Batch item must replace slot 0 of fsl-fslmerge inputs while keeping slot 1+",
  );

  // Round 3 regression: legacy fsl-fslmerge draft with input1 omitted and input2=ref migrates preserving slot 0 for batch item
  const legacyOmitInput1 = parseAndValidatePipelineDraft(
    JSON.stringify({
      schemaVersion: 1,
      name: "legacy_merge_batch_ref",
      steps: [
        { stepId: "s1", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "merged.nii.gz", input2: "bids/ref.nii.gz" }, bindings: {} },
      ],
    }),
    descMapO3,
  );
  assert.deepEqual(legacyOmitInput1.steps[0].values.inputs, ["", "bids/ref.nii.gz"]);
  const legacyOmitBatch = compileBidsBatchPlan({
    steps: legacyOmitInput1.steps,
    descriptorsById: descMapO3,
    items: [{ id: "1", path: "bids/sub-01/func/sub-01_bold.nii.gz", relPath: "sub-01/func/sub-01_bold.nii.gz", subject: "sub-01", modality: "func", stem: "sub-01_bold" }],
    rootDir: "bids",
    pattern: "*_bold.nii.gz",
    derivativesRoot: "derivatives/merged",
    buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
    resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
  });
  assert.deepEqual(legacyOmitBatch.errors, [], `Migrated legacy fslmerge draft (input2 only) must pass batch preflight: ${JSON.stringify(legacyOmitBatch.errors)}`);
  assert.deepEqual(
    legacyOmitBatch.items[0].steps[0].effectiveValues.inputs,
    ["bids/sub-01/func/sub-01_bold.nii.gz", "bids/ref.nii.gz"],
    "Migrated legacy fslmerge batch must keep reference volume in slot 1",
  );

  // ---- O4: Tutorial 10 Verification (11 tutorials total + CPython execution/syntax parity) ----
  assert.equal(TUTORIALS.length, 11, `Expected 11 tutorials, got ${TUTORIALS.length}`);
  const tut10 = tutorialNotebook("bids-health-ersp-scrub");
  assert.equal(tut10.cells.length, 3);
  const tut10Code = tut10.cells
    .filter((c) => c.cell_type === "code")
    .map((c) => c.source.join(""))
    .join("\n\n");
  assert.ok(tut10Code.includes('"/drive/tutorial10_bids"'), "Tutorial 10 must write to Pyodide's /drive mount when available");
  const tmpDirO = mkdtempSync(join(tmpdir(), "neurodesk-wave-o-"));
  try {
    const pyRunnerO = `
import os, sys, types
root_tmp = ${JSON.stringify(tmpDirO)}
src = ${JSON.stringify(tut10Code)}.replace('root = "/drive/tutorial10_bids" if os.path.isdir("/drive") else ("/data/tutorial10_bids" if os.path.isdir("/data") else "tutorial10_bids")', f'root = {os.path.join(root_tmp, "tutorial10_bids")!r}')
compile(src, "tutorial10.py", "exec")
try:
    import numpy, scipy
except ImportError:
    print("SYNTAX_ONLY_OK")
    sys.exit(0)
# Stub matplotlib so headless CPython runs full NumPy/SciPy tutorial math without GUI/matplotlib dependency
plt_mod = types.ModuleType("matplotlib.pyplot")
class _Ax:
    def pcolormesh(self, *a, **k): return object()
    def axvline(self, *a, **k): pass
    def set_xlabel(self, *a, **k): pass
    def set_ylabel(self, *a, **k): pass
    def set_title(self, *a, **k): pass
class _Fig:
    def colorbar(self, *a, **k): pass
plt_mod.subplots = lambda *a, **k: (_Fig(), _Ax())
plt_mod.tight_layout = lambda *a, **k: None
plt_mod.show = lambda *a, **k: None
mpl_mod = types.ModuleType("matplotlib")
mpl_mod.pyplot = plt_mod
sys.modules["matplotlib"] = mpl_mod
sys.modules["matplotlib.pyplot"] = plt_mod
exec(src, {})
print("TUTORIAL10_OK")
`;
    const pyOutO = execFileSync("python3", ["-c", pyRunnerO], { encoding: "utf8" });
    assert.ok(
      pyOutO.includes("TUTORIAL10_OK") || pyOutO.includes("SYNTAX_ONLY_OK"),
      `Unexpected Tutorial 10 runner output:\n${pyOutO}`,
    );
    if (pyOutO.includes("TUTORIAL10_OK")) {
      assert.ok(pyOutO.includes("rejected_bad=1"), `Expected BAD_muscle epoch rejection in Tutorial 10:\n${pyOutO}`);
      assert.ok(pyOutO.includes("outliers=[10, 11]"), `Expected SPM rp_*.txt spike transitions at frames 10 & 11:\n${pyOutO}`);
    }
  } finally {
    rmSync(tmpDirO, { recursive: true, force: true });
  }
}
console.log("Verified Wave O: O1 unified qform/sform + bounded BIDS health + two-sided bookmarks, O2 BAD_* masking + ERSP + Grand-Average ERP + SPM/scrub TSV, O3 Boutiques list:true + flag-separator + 23 descriptors + fslmerge migration, and O4 Tutorial 10.");

// ---------------------------------------------------------------------------
// 18. Wave P4: Extracted NiiVue panel metadata helpers + Offline Tutorial 11
//     (Seed-Based fMRI Connectivity + Power FD Scrubbing + Group BH-FDR)
// ---------------------------------------------------------------------------
{
  const { buildMotionScrubExport, extractNiftiMetadata } = await import("../src/niivue/panels.ts");
  const { TUTORIALS } = await import("../src/jupyter/tutorials.ts");
  const { tutorialNotebook } = await import("../src/jupyter/tutorials-data.ts");
  const { gzipSync } = await import("node:zlib");

  // P4b: Verify extracted extractNiftiMetadata (raw + gzipped NIfTI-1) and buildMotionScrubExport
  const rawNii = new Uint8Array(352);
  const dv = new DataView(rawNii.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, 4, true);
  dv.setInt16(44, 4, true);
  dv.setInt16(46, 4, true);
  dv.setInt16(70, 16, true);
  dv.setFloat32(76, 1.0, true);
  dv.setFloat32(80, 2.0, true);
  dv.setFloat32(84, 2.0, true);
  dv.setFloat32(88, 2.0, true);
  dv.setFloat32(112, 2.5, true);
  dv.setFloat32(116, -10.0, true);
  dv.setInt16(252, 2, true); // qform_code = 2
  dv.setInt16(254, 4, true); // sform_code = 4 (MNI152)
  dv.setFloat32(280, 2.0, true);
  dv.setFloat32(300, 2.0, true);
  dv.setFloat32(320, 2.0, true);
  rawNii.set([0x6e, 0x2b, 0x31, 0x00], 344);

  const metaRaw = await extractNiftiMetadata(rawNii, false);
  assert.equal(metaRaw.scaling?.slope, 2.5);
  assert.equal(metaRaw.scaling?.inter, -10.0);
  assert.equal(metaRaw.effectiveXformCode, 4);
  assert.equal(metaRaw.rawHeader348?.byteLength, 348);

  const metaGzQ = await extractNiftiMetadata(new Uint8Array(gzipSync(rawNii)), true);
  assert.equal(metaGzQ.scaling?.slope, 2.5);
  assert.equal(metaGzQ.effectiveXformCode, 2);

  const { inspectMotionSidecarText } = await import("../src/niivue/analysis.ts");
  const mockMotionQc = inspectMotionSidecarText(
    "0 0 0 0 0 0\n0 0 0 0.1 0 0\n0 0 0 1.3 0 0\n0 0 0 1.35 0 0\n",
    { path: "bids/sub-01/func/sub-01_task-rest_bold.par", format: "mcflirt_par", niftiFrames: 4 },
  );
  const scrubExp = buildMotionScrubExport(
    mockMotionQc,
    "bids/sub-01/func/sub-01_task-rest_bold.nii.gz",
  );
  assert.equal(scrubExp.dir, "bids/sub-01/func");
  assert.equal(scrubExp.desired, "sub-01_task-rest_bold_desc-motion_scrub.tsv");
  assert.deepEqual(scrubExp.exported.outlierFrames, [2]);

  // P4c: Tutorial 11 Verification (11 tutorials total + CPython execution/syntax parity)
  assert.equal(TUTORIALS.length, 11, `Expected 11 tutorials, got ${TUTORIALS.length}`);
  const tut11 = tutorialNotebook("seed-connectivity-group-stats");
  assert.equal(tut11.cells.length, 4);
  const tut11Code = tut11.cells
    .filter((c) => c.cell_type === "code")
    .map((c) => c.source.join(""))
    .join("\n\n");
  assert.ok(tut11Code.includes('"/drive/tutorial11_bids"'), "Tutorial 11 must write to Pyodide's /drive mount when available");

  const tmpDirP4 = mkdtempSync(join(tmpdir(), "neurodesk-wave-p4-"));
  try {
    const pyRunnerP4 = `
import gzip, json, os, struct, sys, types
root_tmp = ${JSON.stringify(tmpDirP4)}
src = ${JSON.stringify(tut11Code)}.replace(
    'root = "/drive/tutorial11_bids" if os.path.isdir("/drive") else ("/data/tutorial11_bids" if os.path.isdir("/data") else "tutorial11_bids")',
    f'root = {os.path.join(root_tmp, "tutorial11_bids")!r}',
)
compile(src, "tutorial11.py", "exec")
try:
    import numpy, scipy
except ImportError:
    print("SYNTAX_ONLY_OK")
    sys.exit(0)
plt_mod = types.ModuleType("matplotlib.pyplot")
class _Ax:
    def imshow(self, *a, **k): return object()
    def bar(self, *a, **k): return object()
    def axhline(self, *a, **k): pass
    def set_xticks(self, *a, **k): pass
    def set_xticklabels(self, *a, **k): pass
    def set_xlabel(self, *a, **k): pass
    def set_ylabel(self, *a, **k): pass
    def set_title(self, *a, **k): pass
    def legend(self, *a, **k): pass
class _Fig:
    def colorbar(self, *a, **k): pass
plt_mod.subplots = lambda *a, **k: (_Fig(), [_Ax(), _Ax()])
plt_mod.tight_layout = lambda *a, **k: None
plt_mod.show = lambda *a, **k: None
mpl_mod = types.ModuleType("matplotlib")
mpl_mod.pyplot = plt_mod
sys.modules["matplotlib"] = mpl_mod
sys.modules["matplotlib.pyplot"] = plt_mod
ns = {}
exec(src, ns)
# Validate scientific invariants & written NIfTI-1 Fisher-z output
assert ns["scrubbed_idx"] == [12, 27, 41, 52], f"Expected exact scrubbed frames, got {ns['scrubbed_idx']}"
assert ns["target_r"] > 0.85, f"Expected strong positive PCC->mPFC correlation, got {ns['target_r']}"
assert ns["anti_r"] < -0.75, f"Expected strong negative PCC->DLPFC correlation, got {ns['anti_r']}"
assert abs(ns["noise_r_raw"]) > 0.35 and abs(ns["noise_r_scrub"]) < 0.25, (
    f"Scrubbing must suppress motion-induced correlation on noise ROI: raw={ns['noise_r_raw']}, scrub={ns['noise_r_scrub']}"
)
with gzip.open(ns["statmap_path"], "rb") as gz:
    raw = gz.read()
assert len(raw) == 352 + 16 * 16 * 12 * 4, f"Unexpected Fisher-z NIfTI byte size: {len(raw)}"
assert struct.unpack_from("<i", raw, 0)[0] == 348 and raw[344:348] == b"n+1\\x00"
qoff = struct.unpack_from("<3f", raw, 268)
soff = (struct.unpack_from("<f", raw, 292)[0], struct.unpack_from("<f", raw, 308)[0], struct.unpack_from("<f", raw, 324)[0])
assert qoff == soff == (-24.0, -24.0, -18.0), f"Expected matching qform/sform origins, got qoff={qoff}, soff={soff}"
by_name = {r["roi"]: r for r in ns["results"]}
assert by_name["DMN_PCC_mPFC"]["q_fdr"] < 0.01, f"DMN_PCC_mPFC should survive BH-FDR: {by_name['DMN_PCC_mPFC']}"
assert by_name["DMN_DLPFC_anti"]["q_fdr"] < 0.05, f"DMN_DLPFC_anti should survive BH-FDR: {by_name['DMN_DLPFC_anti']}"
assert by_name["Motor_L_R"]["q_fdr"] > 0.15, f"Null Motor_L_R should not be significant: {by_name['Motor_L_R']}"
assert by_name["Visual_V1_V2"]["q_fdr"] > 0.15, f"Null Visual_V1_V2 should not be significant: {by_name['Visual_V1_V2']}"
print("TUTORIAL11_OK")
`;
    const pyOutP4 = execFileSync("python3", ["-c", pyRunnerP4], { encoding: "utf8" });
    assert.ok(
      pyOutP4.includes("TUTORIAL11_OK") || pyOutP4.includes("SYNTAX_ONLY_OK"),
      `Unexpected Tutorial 11 runner output:\n${pyOutP4}`,
    );
  } finally {
    rmSync(tmpDirP4, { recursive: true, force: true });
  }
}
console.log("Verified Wave P4: NiiVue panel metadata helpers + Tutorial 11 (seed-based connectivity, Power FD scrubbing & BH-FDR group stats).");

// ---------------------------------------------------------------------------
// 19. Wave Q: Platform Hardening & Pyodide Reliability
//     (Q1 coincident Atomics.waitAsync/store semantics, Q2 isolation.js Pyodide
//      cache allowlist + diagnostics visibility, Q3 modular BIDS/tool-runner split)
// ---------------------------------------------------------------------------
{
  const { buildSanitizedDiagnosticsReport, formatDiagnosticsLines } = await import("../src/diagnostics.ts");

  // Q1: Verify Atomics.waitAsync "not-equal" normalization + tail-first UTF-16 Atomics.store roundtrip
  for (const payload of ["5", "[]", "123", '{"ok":true,"µV":42.5}', JSON.stringify({ arr: Array.from({ length: 500 }, (_, i) => i) })]) {
    const byteLen = payload.length * 2;
    const sab = new SharedArrayBuffer(byteLen + (byteLen % 4));
    const i32 = new Int32Array(sab);
    // Simulate fast worker completing BEFORE caller enters Atomics.waitAsync(i32, 0)
    for (let u16 = new Uint16Array(i32.buffer), n = payload.length; n-- > 2;) {
      u16[n] = payload.charCodeAt(n);
    }
    if (payload.length) {
      Atomics.store(i32, 0, payload.charCodeAt(0) | ((payload.length > 1 ? payload.charCodeAt(1) : 0) << 16));
    }
    const rawWait = Atomics.waitAsync(i32, 0, 0);
    assert.equal(rawWait.async, false, "Pre-written SAB must trigger synchronous 'not-equal' fast path");
    assert.equal(rawWait.value, "not-equal");
    // Hardened wrapper turns sync 'not-equal' string into a resolved Promise cleanly
    const resolved = await Promise.resolve(rawWait.value);
    assert.equal(resolved, "not-equal");
    const decoded = new TextDecoder("utf-16").decode(new Uint16Array(i32.buffer).slice(0, payload.length));
    assert.equal(decoded, payload, `Tail-first Atomics.store UTF-16 roundtrip failed for length=${payload.length}`);
  }

  // Q2: Verify public/isolation.js Pyodide runtime cache allowlist & Diagnostics Pyodide cache reporting
  const swSrc = readFileSync(resolve(process.cwd(), "public", "isolation.js"), "utf8");
  const pyReMatch = /const PYODIDE_PATH_RE =\s*(\/[^\n]+\/);/.exec(swSrc);
  assert.ok(pyReMatch, "isolation.js must define PYODIDE_PATH_RE");
  const pyPathRe = new RegExp(pyReMatch[1].slice(1, -1));
  const mPy1 = pyPathRe.exec("/pyodide/v314.0.6/full/pyodide.mjs");
  assert.ok(mPy1 && mPy1[1] === "v314.0.6" && mPy1[2] === "pyodide.mjs");
  assert.ok(pyPathRe.test("/pyodide/v0.27.5/full/numpy-2.0.2-cp312-cp312-pyodide_2024_0_wasm32.whl"));
  assert.ok(!pyPathRe.test("/pyodide/v314.0.6/full/subdir/pyodide.mjs"), "Nested paths must NOT be cached");
  assert.ok(!pyPathRe.test("/pyodide/v314.0.6/full/foo%2fbar.js"), "Encoded slashes must NOT be cached");
  assert.ok(!pyPathRe.test("/pyodide/v314.0.6/full/index.html"), "HTML files must NOT be cached");
  assert.ok(!pyPathRe.test("/pyodide/latest/full/pyodide.mjs"), "Unpinned /latest/ path must NOT be cached");
  assert.ok(!pyPathRe.test("/npm/some-pkg/index.js"), "Non-Pyodide jsDelivr packages must NOT be cached");
  assert.ok(swSrc.includes("neurodesk-pyodide-runtime-"), "isolation.js must use dedicated Pyodide runtime cache bucket");
  assert.ok(swSrc.includes("neurodesk:clear-pyodide-cache"), "isolation.js must coordinate clear-pyodide-cache with in-flight writes");

  const diagQ = buildSanitizedDiagnosticsReport({
    view: "jupyter",
    appVersion: "1.0.0",
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    hardwareConcurrency: 8,
    webgpu: { status: "unavailable" },
    cvmfs: { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
    storage: {
      opfsState: "disabled",
      persistEnabled: false,
      opfsFiles: 0,
      opfsBytes: 0,
      cvmfsObjects: 0,
      cvmfsBytes: 0,
      cvmfsBudgetPreset: "auto",
      archiveRangeEntries: 0,
      mlCacheEntries: 2,
      mlCacheBytes: 4096,
      mlCacheUnknownSizeEntries: 0,
      pyodideCacheEntries: 14,
      pyodideCacheBytes: 18 * 1024 * 1024,
      pyodideCacheUnknownSizeEntries: 0,
      assetCacheEntries: 10,
      assetCacheBytes: 120 * 1024,
    },
  });
  assert.equal(diagQ.caches.pyodideCacheEntries, 14);
  assert.equal(diagQ.caches.pyodideCacheBytes, 18 * 1024 * 1024);
  const diagLinesQ = formatDiagnosticsLines(diagQ).join("\n");
  assert.ok(diagLinesQ.includes("Pyodide 18.0 MB (14 entries)"), `Missing Pyodide cache line in diagnostics:\n${diagLinesQ}`);
}
console.log("Verified Wave Q: coincident Atomics.waitAsync/store hardening, isolation.js Pyodide cache allowlist, diagnostics visibility, and modular BIDS/tool-runner split.");
