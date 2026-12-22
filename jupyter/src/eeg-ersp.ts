/**
 * Event-Related Spectral Perturbation (ERSP) epoch time-frequency computation.
 */

import { intervalOverlapsBad, type BadTimeInterval } from "./eeg-bad-intervals.ts";
import { MAX_ERP_EPOCHS } from "./eeg-erp.ts";
import { fftRadix2, type StftSegmentInput } from "./eeg-spectral.ts";

// ---------------------------------------------------------------------------
// Event-Related Spectral Perturbation — ERSP (Wave O2)
// ---------------------------------------------------------------------------

export interface ErspOptions {
  fs: number;
  /** Displayed pre-stimulus duration in seconds (default 0.6 s). */
  preSec?: number;
  /** Displayed post-stimulus duration in seconds (default 1.0 s). */
  postSec?: number;
  /** Baseline start relative to onset in seconds (default -preSec). */
  baselineStartSec?: number;
  /** Baseline end relative to onset in seconds (default -0.05). */
  baselineEndSec?: number;
  /** Optional symmetric extra padding samples already prepended/appended to each epoch (`halfWin`). */
  padSamples?: number;
  /** Peak-to-peak rejection threshold in µV (`<= 0` disables, default 150). */
  rejectPeakToPeakUv?: number;
  /** Optional explicit power-of-2 window length (`nperseg`). */
  nperseg?: number;
  /** Maximum frequency in Hz (default 45 Hz, clamped to Nyquist). */
  maxFreqHz?: number;
  /** Maximum time columns (default 160, clamped to [16, 200]). */
  maxCols?: number;
}

export interface ErspResult {
  available: boolean;
  reason?: string;
  fs: number;
  preSec: number;
  postSec: number;
  baselineStartSec: number;
  baselineEndSec: number;
  nperseg: number;
  hopSamples: number;
  windowSec: number;
  dfHz: number;
  minReliableFreqHz: number;
  /** Center latencies in milliseconds (`length = nCols`). */
  timesMs: Float64Array;
  /** Frequencies in Hz (`length = nFreqs`). */
  freqsHz: Float64Array;
  /** Row-major `[col * nFreqs + freqIdx]` total-power ERSP in dB (`10 * log10(P_mean / B_mean)`), `NaN` when baseline <= 1e-24. */
  erspDbGrid: Float64Array;
  nCols: number;
  nFreqs: number;
  baselineFrameCount: number;
  minDb: number;
  maxDb: number;
  totalEvents: number;
  acceptedEpochs: number;
  rejectedArtifact: number;
  rejectedBad: number;
  skippedBoundary: number;
  truncated: boolean;
}

/**
 * Chooses a power-of-2 ERSP Hann window (<= 0.5 s, clamped to `[16, 512]`) that is
 * guaranteed to fit at least 2 full-support baseline frames inside `baselineSpanSec`
 * across all standard EEG sampling rates (64, 100, 128, 200, 250, 256, 400, 500, 512, 1000+ Hz).
 */
export function chooseErspNperseg(
  fs: number,
  requestedNperseg?: number,
  baselineSpanSec = 0.55,
): number {
  if (!(fs > 0)) return 64;
  if (requestedNperseg && requestedNperseg >= 16) {
    const clamped = Math.max(16, Math.min(512, requestedNperseg));
    let w = 16;
    while ((w << 1) <= clamped) w <<= 1;
    return w;
  }
  const hopEst = Math.max(1, Math.round(0.02 * fs));
  const baseLimit = baselineSpanSec > 0
    ? Math.floor(baselineSpanSec * fs) - 2 * hopEst
    : Math.floor(0.5 * fs);
  const maxTarget = Math.min(512, Math.floor(0.5 * fs), baseLimit > 0 ? baseLimit : Math.floor(0.5 * fs));
  const clamped = Math.max(16, maxTarget);
  let w = 16;
  while ((w << 1) <= clamped) w <<= 1;
  return w;
}

/**
 * Computes baseline-normalized Total-Power Event-Related Spectral Perturbation (ERSP, dB):
 *   1. Validates finite epochs & peak-to-peak threshold over the full passed epoch array.
 *   2. Computes periodic-Hann STFT density (`detrend='constant'`, `scaling='density'`) matching
 *      `scipy.signal.spectrogram(ep, fs=fs, window='hann', nperseg=W, noverlap=W-hop, detrend='constant', scaling='density', mode='psd')`.
 *   3. Averages linear power across accepted epochs.
 *   4. Computes baseline power `B(f)` strictly over frames whose FULL window support lies inside
 *      `[baselineStartSec, baselineEndSec]` (requiring >= 2 baseline frames; zero post-stimulus leakage).
 *   5. Outputs `10 * log10(P_mean(t, f) / B(f))` with `NaN` wherever `B(f) <= 1e-24` or non-finite.
 */
export function computeErsp(
  epochs: readonly Float64Array[],
  opts: ErspOptions,
  counts: { totalEvents?: number; skippedBoundary?: number; rejectedBad?: number; truncated?: boolean } = {},
): ErspResult {
  const fs = opts.fs;
  const preSec = Number.isFinite(opts.preSec) && (opts.preSec ?? 0) > 0 ? opts.preSec! : 0.6;
  const postSec = Number.isFinite(opts.postSec) && (opts.postSec ?? 0) > 0 ? opts.postSec! : 1.0;
  const baseStartSec = opts.baselineStartSec !== undefined && Number.isFinite(opts.baselineStartSec)
    ? opts.baselineStartSec
    : -preSec;
  const baseEndSec = opts.baselineEndSec !== undefined && Number.isFinite(opts.baselineEndSec)
    ? opts.baselineEndSec
    : Math.min(0, -0.05);
  const rejectUv = Number.isFinite(opts.rejectPeakToPeakUv) ? Math.max(0, opts.rejectPeakToPeakUv ?? 150) : 150;
  const nperseg = chooseErspNperseg(fs, opts.nperseg, Math.max(0, baseEndSec - baseStartSec));
  const padSamples = Math.max(0, Math.floor(opts.padSamples ?? 0));
  const nPre = fs > 0 ? Math.max(0, Math.round(preSec * fs)) : 0;
  const nPost = fs > 0 ? Math.max(0, Math.round(postSec * fs)) : 0;
  const nPreTotal = nPre + padSamples;
  const expectedLen = fs > 0 ? nPre + nPost + 1 + 2 * padSamples : 0;
  const windowSec = fs > 0 ? nperseg / fs : 0;
  const dfHz = fs > 0 ? fs / nperseg : 0;
  const minReliableFreqHz = windowSec > 0 ? 2 / windowSec : 0;

  let skippedBoundary = Math.max(0, counts.skippedBoundary ?? 0);
  const rejectedBad = Math.max(0, counts.rejectedBad ?? 0);
  const truncated = Boolean(counts.truncated);
  const totalEvents = Math.max(
    epochs.length + skippedBoundary + rejectedBad,
    counts.totalEvents ?? epochs.length + skippedBoundary + rejectedBad,
  );

  const empty = (reason: string, rejectedArtifact = 0, hopSamples = 1): ErspResult => ({
    available: false,
    reason,
    fs,
    preSec,
    postSec,
    baselineStartSec: baseStartSec,
    baselineEndSec: baseEndSec,
    nperseg,
    hopSamples,
    windowSec,
    dfHz,
    minReliableFreqHz,
    timesMs: new Float64Array(0),
    freqsHz: new Float64Array(0),
    erspDbGrid: new Float64Array(0),
    nCols: 0,
    nFreqs: 0,
    baselineFrameCount: 0,
    minDb: -6,
    maxDb: 6,
    totalEvents,
    acceptedEpochs: 0,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
  });

  if (!(fs > 0) || expectedLen < nperseg) {
    return empty(`Epoch length (${expectedLen} samples) is shorter than ERSP window (${nperseg} samples = ${windowSec.toFixed(2)} s).`);
  }

  const maxCols = Math.max(16, Math.min(200, opts.maxCols ?? 160));
  const targetHop = Math.max(1, Math.round(0.02 * fs));
  const availSpan = expectedLen - nperseg;
  let hop = targetHop;
  if (Math.floor(availSpan / hop) + 1 > maxCols) {
    hop = Math.max(1, Math.ceil(availSpan / Math.max(1, maxCols - 1)));
  }

  const allOffsets: number[] = [];
  const allStartsSec: number[] = [];
  const allCentersSec: number[] = [];
  const allEndsSec: number[] = [];
  for (let off = 0; off + nperseg <= expectedLen; off += hop) {
    allOffsets.push(off);
    allStartsSec.push((off - nPreTotal) / fs);
    allCentersSec.push((off + nperseg / 2 - nPreTotal) / fs);
    allEndsSec.push((off + nperseg - nPreTotal) / fs);
  }

  const baselineIdx: number[] = [];
  const displayIdx: number[] = [];
  for (let i = 0; i < allOffsets.length; i++) {
    if (allStartsSec[i] >= baseStartSec - 1e-9 && allEndsSec[i] <= baseEndSec + 1e-9) {
      baselineIdx.push(i);
    }
    if (allCentersSec[i] >= -preSec - 1e-9 && allCentersSec[i] <= postSec + 1e-9) {
      displayIdx.push(i);
    }
  }

  if (baselineIdx.length < 2) {
    const neededSec = (nperseg + hop) / fs;
    return empty(
      `Need at least 2 full-support baseline frames inside [${(baseStartSec * 1000).toFixed(0)}, ${(baseEndSec * 1000).toFixed(0)}] ms ` +
      `(window ${(windowSec * 1000).toFixed(0)} ms; require >= ${(neededSec * 1000).toFixed(0)} ms baseline span).`,
      0,
      hop,
    );
  }
  if (displayIdx.length < 2) {
    return empty("Fewer than 2 ERSP time frames fall inside the requested display window.", 0, hop);
  }

  const maxFreq = Math.min(opts.maxFreqHz ?? 45, fs / 2);
  const fullBins = (nperseg >> 1) + 1;
  let nFreqs = 0;
  for (let k = 0; k < fullBins; k++) {
    if (k * dfHz <= maxFreq + 1e-9) nFreqs = k + 1;
  }
  if (nFreqs < 2) {
    return empty("ERSP frequency axis has fewer than 2 bins.", 0, hop);
  }

  // Periodic Hann window matching scipy.signal.get_window("hann", nperseg, fftbins=True)
  const win = new Float64Array(nperseg);
  let winPower = 0;
  for (let k = 0; k < nperseg; k++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * k) / nperseg));
    win[k] = w;
    winPower += w * w;
  }
  const scale = 1 / (fs * winPower);

  const neededSet = new Set<number>([...displayIdx, ...baselineIdx]);
  const neededList = [...neededSet].sort((a, b) => a - b);
  const slotByAllIdx = new Map<number, number>();
  neededList.forEach((allIdx, slot) => slotByAllIdx.set(allIdx, slot));

  const powerSum = new Float64Array(neededList.length * nFreqs);
  const re = new Float64Array(nperseg);
  const im = new Float64Array(nperseg);
  let acceptedEpochs = 0;
  let rejectedArtifact = 0;

  for (const ep of epochs) {
    if (!ep || ep.length !== expectedLen) {
      skippedBoundary++;
      continue;
    }
    let mn = Infinity;
    let mx = -Infinity;
    let allFinite = true;
    for (let k = 0; k < expectedLen; k++) {
      const v = ep[k];
      if (!Number.isFinite(v)) {
        allFinite = false;
        break;
      }
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    if (!allFinite) {
      skippedBoundary++;
      continue;
    }
    if (rejectUv > 0 && mx - mn > rejectUv) {
      rejectedArtifact++;
      continue;
    }

    for (let slot = 0; slot < neededList.length; slot++) {
      const off = allOffsets[neededList[slot]];
      let mean = 0;
      for (let k = 0; k < nperseg; k++) mean += ep[off + k];
      mean /= nperseg;
      for (let k = 0; k < nperseg; k++) {
        re[k] = (ep[off + k] - mean) * win[k];
        im[k] = 0;
      }
      fftRadix2(re, im);
      const base = slot * nFreqs;
      for (let k = 0; k < nFreqs; k++) {
        const mag2 = re[k] * re[k] + im[k] * im[k];
        const twoSided = k === 0 || k === (nperseg >> 1) ? 1 : 2;
        powerSum[base + k] += mag2 * scale * twoSided;
      }
    }
    acceptedEpochs++;
  }

  if (acceptedEpochs === 0) {
    const badPart = rejectedBad > 0 ? `, ${rejectedBad} BAD-segment` : "";
    return empty(
      totalEvents === 0
        ? "No matching events found for ERSP."
        : `0/${totalEvents} epochs accepted (${rejectedArtifact} rejected > ${rejectUv} µV${badPart}, ${skippedBoundary} out-of-bounds/discontinuous).`,
      rejectedArtifact,
      hop,
    );
  }

  const baselinePower = new Float64Array(nFreqs);
  for (const bIdx of baselineIdx) {
    const slot = slotByAllIdx.get(bIdx)!;
    const base = slot * nFreqs;
    for (let k = 0; k < nFreqs; k++) {
      baselinePower[k] += powerSum[base + k] / acceptedEpochs;
    }
  }
  for (let k = 0; k < nFreqs; k++) {
    baselinePower[k] /= baselineIdx.length;
  }

  const nCols = displayIdx.length;
  const timesMs = new Float64Array(nCols);
  const freqsHz = new Float64Array(nFreqs);
  for (let k = 0; k < nFreqs; k++) freqsHz[k] = k * dfHz;

  const erspDbGrid = new Float64Array(nCols * nFreqs);
  let minDb = Infinity;
  let maxDb = -Infinity;

  for (let c = 0; c < nCols; c++) {
    const allIdx = displayIdx[c];
    timesMs[c] = allCentersSec[allIdx] * 1000;
    const slot = slotByAllIdx.get(allIdx)!;
    const srcBase = slot * nFreqs;
    const dstBase = c * nFreqs;
    for (let k = 0; k < nFreqs; k++) {
      const bPow = baselinePower[k];
      if (!Number.isFinite(bPow) || bPow <= 1e-24) {
        erspDbGrid[dstBase + k] = Number.NaN;
        continue;
      }
      const pMean = powerSum[srcBase + k] / acceptedEpochs;
      const db = 10 * Math.log10(Math.max(pMean, 1e-30) / bPow);
      erspDbGrid[dstBase + k] = db;
      if (Number.isFinite(db)) {
        if (db < minDb) minDb = db;
        if (db > maxDb) maxDb = db;
      }
    }
  }

  if (!Number.isFinite(minDb) || !Number.isFinite(maxDb)) {
    minDb = -6;
    maxDb = 6;
  }

  return {
    available: true,
    fs,
    preSec,
    postSec,
    baselineStartSec: baseStartSec,
    baselineEndSec: baseEndSec,
    nperseg,
    hopSamples: hop,
    windowSec,
    dfHz,
    minReliableFreqHz,
    timesMs,
    freqsHz,
    erspDbGrid,
    nCols,
    nFreqs,
    baselineFrameCount: baselineIdx.length,
    minDb,
    maxDb,
    totalEvents,
    acceptedEpochs,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
  };
}
