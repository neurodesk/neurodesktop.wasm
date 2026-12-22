import test from "node:test";
import assert from "node:assert/strict";
import { deriveBidsEventsPath, LosslessBidsEventsModel, parseBidsEventsTsv } from "../../jupyter/src/eeg-bids-models.ts";
import {
  buildChannelDerivations,
  buildFilterChain,
  computeStftSpectrogram,
  computeTopomapGrid,
  computeWelchPsd,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  integrateBandPowerLinear,
  TOPOMAP_BANDS,
} from "../../jupyter/src/eeg-dsp.ts";

test("Butterworth filtfilt, BDF DC stability, overlapping-window invariance, and NaN isolation", async () => {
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
});

test("Welch PSD peak frequency, exact integrated power A^2/2, and short-segment guard", async () => {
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
});

test("10-20 double-banana montage derivation and BIDS *_events.tsv parsing", async () => {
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
});

test("Wave G1 EEG v3: STFT spectrogram, 10-20 topomap, and lossless *_events.tsv editor", async () => {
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
});
