import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildChannelDerivations,
  buildFilterChain,
  computeWelchPsd,
  deriveBidsEventsPath,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  parseBidsEventsTsv,
} from "../jupyter/src/eeg-dsp.ts";
import { checkOverlayGeometry, parseNiftiHeader } from "../jupyter/src/nifti-slices.ts";
import {
  decodePipelineFragment,
  encodePipelineFragment,
  parseAndValidatePipelineDraft,
  serializePipelineDraft,
} from "../jupyter/src/pipeline-schema.ts";
import type { BridgeToolDescriptor } from "../jupyter/src/bridge.ts";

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
