/**
 * Event-locked ERP averaging, multi-condition difference waves, joint multi-channel ERP,
 * and ERP peak scalp topomap interpolation.
 */

import type { EegMontageMode } from "./eeg-filters.ts";
import { parseElectrodeLabel } from "./eeg-montage.ts";
import { ELECTRODE_2D_COORDS } from "./eeg-topomap.ts";
import { intervalOverlapsBad, type BadTimeInterval } from "./eeg-bad-intervals.ts";
import type { StftSegmentInput } from "./eeg-spectral.ts";

// ---------------------------------------------------------------------------
// Event-Locked ERP Averaging (Wave K2b)
// ---------------------------------------------------------------------------

export const MAX_ERP_EPOCHS = 200;

export interface ErpOptions {
  fs: number;
  /** Pre-stimulus duration in seconds (default 0.2 s = 200 ms). */
  preSec?: number;
  /** Post-stimulus duration in seconds (default 0.8 s = 800 ms). */
  postSec?: number;
  /** Baseline start relative to onset in seconds (default -preSec). */
  baselineStartSec?: number;
  /** Baseline end relative to onset in seconds (default 0). */
  baselineEndSec?: number;
  /** Peak-to-peak rejection threshold in µV (`<= 0` disables rejection, default 150). */
  rejectPeakToPeakUv?: number;
}

export interface ErpResult {
  available: boolean;
  reason?: string;
  fs: number;
  preSec: number;
  postSec: number;
  nPre: number;
  nPost: number;
  timesMs: Float64Array;
  meanUv: Float64Array;
  semUv: Float64Array;
  totalEvents: number;
  acceptedEpochs: number;
  rejectedArtifact: number;
  rejectedBad: number;
  skippedBoundary: number;
  truncated: boolean;
  peakLatencyMs: number;
  peakAmplitudeUv: number;
}

/**
 * Computes an event-locked ERP average from pre-extracted, scaled, montage-derived,
 * filtered single-channel epochs of identical length `round(preSec*fs) + round(postSec*fs) + 1`.
 *
 * Processing per epoch:
 * 1. Reject any epoch whose length mismatches or that contains non-finite samples (counted in `skippedBoundary`).
 * 2. Compute baseline mean over `[baselineStartSec, baselineEndSec)` and subtract it.
 * 3. If `rejectPeakToPeakUv > 0` and `(max - min) > rejectPeakToPeakUv`, reject as artifact.
 * 4. Accumulate running sum and sum-of-squares (O(nSamples) memory regardless of epoch count).
 * 5. Compute mean waveform, SEM (`sqrt(var_pop / N)`), and post-stimulus (`t >= 0`) max-abs peak.
 */
export function computeErpAverage(
  epochs: readonly Float64Array[],
  opts: ErpOptions,
  counts: { totalEvents?: number; skippedBoundary?: number; rejectedBad?: number; truncated?: boolean } = {},
): ErpResult {
  const fs = opts.fs;
  const preSec = Number.isFinite(opts.preSec) && (opts.preSec ?? 0) >= 0 ? (opts.preSec ?? 0.2) : 0.2;
  const postSec = Number.isFinite(opts.postSec) && (opts.postSec ?? 0) > 0 ? (opts.postSec ?? 0.8) : 0.8;
  const rejectUv = Number.isFinite(opts.rejectPeakToPeakUv) ? Math.max(0, opts.rejectPeakToPeakUv ?? 150) : 150;
  const nPre = Math.max(0, Math.round(preSec * (fs > 0 ? fs : 0)));
  const nPost = Math.max(0, Math.round(postSec * (fs > 0 ? fs : 0)));
  const nSamples = fs > 0 ? nPre + nPost + 1 : 0;

  let skippedBoundary = Math.max(0, counts.skippedBoundary ?? 0);
  const rejectedBad = Math.max(0, counts.rejectedBad ?? 0);
  const truncated = Boolean(counts.truncated);
  const totalEvents = Math.max(
    epochs.length + skippedBoundary + rejectedBad,
    counts.totalEvents ?? epochs.length + skippedBoundary + rejectedBad,
  );

  const emptyResult = (reason: string, rejectedArtifact = 0): ErpResult => ({
    available: false,
    reason,
    fs,
    preSec,
    postSec,
    nPre,
    nPost,
    timesMs: new Float64Array(0),
    meanUv: new Float64Array(0),
    semUv: new Float64Array(0),
    totalEvents,
    acceptedEpochs: 0,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
    peakLatencyMs: 0,
    peakAmplitudeUv: 0,
  });

  if (!(fs > 0) || nSamples < 3) {
    return emptyResult("Invalid sample rate or epoch window for ERP averaging.");
  }

  const baseStartSec = opts.baselineStartSec !== undefined && Number.isFinite(opts.baselineStartSec)
    ? opts.baselineStartSec
    : -preSec;
  const baseEndSec = opts.baselineEndSec !== undefined && Number.isFinite(opts.baselineEndSec)
    ? opts.baselineEndSec
    : 0;
  const b0 = Math.max(0, Math.min(nSamples, nPre + Math.round(baseStartSec * fs)));
  const b1 = Math.max(b0, Math.min(nSamples, nPre + Math.round(baseEndSec * fs)));

  const sum = new Float64Array(nSamples);
  const sumSq = new Float64Array(nSamples);
  const scratch = new Float64Array(nSamples);

  let acceptedEpochs = 0;
  let rejectedArtifact = 0;

  for (const ep of epochs) {
    if (!ep || ep.length !== nSamples) {
      skippedBoundary++;
      continue;
    }
    let allFinite = true;
    for (let k = 0; k < nSamples; k++) {
      if (!Number.isFinite(ep[k])) {
        allFinite = false;
        break;
      }
    }
    if (!allFinite) {
      skippedBoundary++;
      continue;
    }

    let baseMean = 0;
    if (b1 > b0) {
      for (let k = b0; k < b1; k++) baseMean += ep[k];
      baseMean /= b1 - b0;
    }

    let mn = Infinity;
    let mx = -Infinity;
    for (let k = 0; k < nSamples; k++) {
      const v = ep[k] - baseMean;
      scratch[k] = v;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }

    if (rejectUv > 0 && mx - mn > rejectUv) {
      rejectedArtifact++;
      continue;
    }

    for (let k = 0; k < nSamples; k++) {
      const v = scratch[k];
      sum[k] += v;
      sumSq[k] += v * v;
    }
    acceptedEpochs++;
  }

  if (acceptedEpochs === 0) {
    const badPart = rejectedBad > 0 ? `, ${rejectedBad} BAD-segment` : "";
    const detail = totalEvents === 0
      ? "No matching events found for ERP averaging."
      : `0/${totalEvents} epochs accepted (${rejectedArtifact} rejected > ${rejectUv} µV${badPart}, ${skippedBoundary} out-of-bounds/discontinuous).`;
    return emptyResult(detail, rejectedArtifact);
  }

  const timesMs = new Float64Array(nSamples);
  const meanUv = new Float64Array(nSamples);
  const semUv = new Float64Array(nSamples);

  let peakIdx = nPre;
  let peakAbs = -1;
  for (let k = 0; k < nSamples; k++) {
    const tMs = ((k - nPre) / fs) * 1000;
    timesMs[k] = tMs;
    const m = sum[k] / acceptedEpochs;
    meanUv[k] = m;
    const varPop = Math.max(0, sumSq[k] / acceptedEpochs - m * m);
    semUv[k] = acceptedEpochs > 1 ? Math.sqrt(varPop / acceptedEpochs) : 0;
    if (k >= nPre) {
      const absV = Math.abs(m);
      if (absV > peakAbs) {
        peakAbs = absV;
        peakIdx = k;
      }
    }
  }

  return {
    available: true,
    fs,
    preSec,
    postSec,
    nPre,
    nPost,
    timesMs,
    meanUv,
    semUv,
    totalEvents,
    acceptedEpochs,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
    peakLatencyMs: timesMs[peakIdx] ?? 0,
    peakAmplitudeUv: meanUv[peakIdx] ?? 0,
  };
}

export interface ErpDifferenceResult {
  available: boolean;
  reason?: string;
  fs: number;
  nPre: number;
  timesMs: Float64Array;
  meanUv: Float64Array;
  /** Independent combined standard error `sqrt(semA^2 + semB^2)`. */
  semUv: Float64Array;
  peakLatencyMs: number;
  peakAmplitudeUv: number;
}

/**
 * Computes the multi-condition ERP difference wave (`A − B`) with independent combined
 * standard error `sqrt(semA^2 + semB^2)` and post-stimulus (`t >= 0`) max-abs peak.
 */
export function computeErpDifference(
  erpA: ErpResult,
  erpB: ErpResult,
): ErpDifferenceResult {
  const empty = (reason: string): ErpDifferenceResult => ({
    available: false,
    reason,
    fs: erpA.fs,
    nPre: erpA.nPre,
    timesMs: new Float64Array(0),
    meanUv: new Float64Array(0),
    semUv: new Float64Array(0),
    peakLatencyMs: 0,
    peakAmplitudeUv: 0,
  });

  if (!erpA.available || erpA.acceptedEpochs <= 0) {
    return empty("Condition A has 0 accepted epochs.");
  }
  if (!erpB.available || erpB.acceptedEpochs <= 0) {
    return empty("Condition B has 0 accepted epochs.");
  }
  const n = erpA.meanUv.length;
  if (
    n < 3 ||
    erpB.meanUv.length !== n ||
    erpA.nPre !== erpB.nPre ||
    Math.abs(erpA.fs - erpB.fs) > 1e-6 ||
    Math.abs(erpA.preSec - erpB.preSec) > 1e-6 ||
    Math.abs(erpA.postSec - erpB.postSec) > 1e-6
  ) {
    return empty("Condition A and Condition B ERP grids do not match.");
  }

  const timesMs = new Float64Array(erpA.timesMs);
  const meanUv = new Float64Array(n);
  const semUv = new Float64Array(n);

  let peakIdx = erpA.nPre;
  let peakAbs = -1;
  for (let k = 0; k < n; k++) {
    const d = erpA.meanUv[k] - erpB.meanUv[k];
    meanUv[k] = d;
    semUv[k] = Math.hypot(erpA.semUv[k] ?? 0, erpB.semUv[k] ?? 0);
    if (k >= erpA.nPre) {
      const absV = Math.abs(d);
      if (absV > peakAbs) {
        peakAbs = absV;
        peakIdx = k;
      }
    }
  }

  return {
    available: true,
    fs: erpA.fs,
    nPre: erpA.nPre,
    timesMs,
    meanUv,
    semUv,
    peakLatencyMs: timesMs[peakIdx] ?? 0,
    peakAmplitudeUv: meanUv[peakIdx] ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Joint Multi-Channel ERP Averaging & Signed ERP Scalp Topomap (Wave M3)
// ---------------------------------------------------------------------------

export interface JointMultiChannelErpResult {
  available: boolean;
  reason?: string;
  fs: number;
  preSec: number;
  postSec: number;
  nPre: number;
  nPost: number;
  timesMs: Float64Array;
  totalEvents: number;
  acceptedEpochs: number;
  rejectedArtifact: number;
  rejectedBad: number;
  skippedBoundary: number;
  truncated: boolean;
  /** Map from channel label -> averaged ERP waveform (µV) over the exact same jointly accepted epochs. */
  channelMeansUv: Map<string, Float64Array>;
}

/**
 * Computes multi-channel ERP averages using strict JOINT epoch rejection:
 * an event is dropped across ALL electrodes if ANY included electrode has a boundary/non-finite
 * sample or exceeds `rejectPeakToPeakUv` after per-channel baseline subtraction.
 * This guarantees every electrode in a scalp topomap averages the exact same set of trials.
 */
export function computeJointMultiChannelErp(
  channelEpochs: readonly { label: string; epochs: readonly (Float64Array | undefined)[] }[],
  opts: ErpOptions,
  counts: { totalEvents?: number; skippedBoundary?: number; rejectedBad?: number; truncated?: boolean } = {},
): JointMultiChannelErpResult {
  const fs = opts.fs;
  const preSec = Number.isFinite(opts.preSec) && (opts.preSec ?? 0) >= 0 ? (opts.preSec ?? 0.2) : 0.2;
  const postSec = Number.isFinite(opts.postSec) && (opts.postSec ?? 0) > 0 ? (opts.postSec ?? 0.8) : 0.8;
  const rejectUv = Number.isFinite(opts.rejectPeakToPeakUv) ? Math.max(0, opts.rejectPeakToPeakUv ?? 150) : 150;
  const nPre = Math.max(0, Math.round(preSec * (fs > 0 ? fs : 0)));
  const nPost = Math.max(0, Math.round(postSec * (fs > 0 ? fs : 0)));
  const nSamples = fs > 0 ? nPre + nPost + 1 : 0;

  const eventCount = channelEpochs.length > 0 ? channelEpochs[0].epochs.length : 0;
  let skippedBoundary = Math.max(0, counts.skippedBoundary ?? 0);
  const rejectedBad = Math.max(0, counts.rejectedBad ?? 0);
  const truncated = Boolean(counts.truncated);
  const totalEvents = Math.max(
    eventCount + skippedBoundary + rejectedBad,
    counts.totalEvents ?? eventCount + skippedBoundary + rejectedBad,
  );

  const empty = (reason: string, rejectedArtifact = 0): JointMultiChannelErpResult => ({
    available: false,
    reason,
    fs,
    preSec,
    postSec,
    nPre,
    nPost,
    timesMs: new Float64Array(0),
    totalEvents,
    acceptedEpochs: 0,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
    channelMeansUv: new Map(),
  });

  if (channelEpochs.length === 0 || !(fs > 0) || nSamples < 3) {
    return empty("No eligible channels or invalid sample rate for ERP scalp topomap.");
  }

  const baseStartSec = opts.baselineStartSec !== undefined && Number.isFinite(opts.baselineStartSec)
    ? opts.baselineStartSec
    : -preSec;
  const baseEndSec = opts.baselineEndSec !== undefined && Number.isFinite(opts.baselineEndSec)
    ? opts.baselineEndSec
    : 0;
  const b0 = Math.max(0, Math.min(nSamples, nPre + Math.round(baseStartSec * fs)));
  const b1 = Math.max(b0, Math.min(nSamples, nPre + Math.round(baseEndSec * fs)));

  const nCh = channelEpochs.length;
  const sums = Array.from({ length: nCh }, () => new Float64Array(nSamples));
  const scratch = Array.from({ length: nCh }, () => new Float64Array(nSamples));

  let acceptedEpochs = 0;
  let rejectedArtifact = 0;

  for (let e = 0; e < eventCount; e++) {
    let boundaryBad = false;
    let artifactBad = false;

    for (let c = 0; c < nCh; c++) {
      const ep = channelEpochs[c].epochs[e];
      if (!ep || ep.length !== nSamples) {
        boundaryBad = true;
        break;
      }
      let allFinite = true;
      for (let k = 0; k < nSamples; k++) {
        if (!Number.isFinite(ep[k])) {
          allFinite = false;
          break;
        }
      }
      if (!allFinite) {
        boundaryBad = true;
        break;
      }

      let baseMean = 0;
      if (b1 > b0) {
        for (let k = b0; k < b1; k++) baseMean += ep[k];
        baseMean /= b1 - b0;
      }
      let mn = Infinity;
      let mx = -Infinity;
      const dst = scratch[c];
      for (let k = 0; k < nSamples; k++) {
        const v = ep[k] - baseMean;
        dst[k] = v;
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      if (rejectUv > 0 && mx - mn > rejectUv) {
        artifactBad = true;
      }
    }

    if (boundaryBad) {
      skippedBoundary++;
      continue;
    }
    if (artifactBad) {
      rejectedArtifact++;
      continue;
    }
    for (let c = 0; c < nCh; c++) {
      const dst = sums[c];
      const src = scratch[c];
      for (let k = 0; k < nSamples; k++) dst[k] += src[k];
    }
    acceptedEpochs++;
  }

  if (acceptedEpochs === 0) {
    return empty(
      totalEvents === 0
        ? "No matching events found for ERP topomap."
        : `0/${totalEvents} epochs accepted jointly across ${nCh} channels (${rejectedArtifact} rejected > ${rejectUv} µV, ${skippedBoundary} boundary).`,
      rejectedArtifact,
    );
  }

  const timesMs = new Float64Array(nSamples);
  for (let k = 0; k < nSamples; k++) {
    timesMs[k] = ((k - nPre) / fs) * 1000;
  }
  const channelMeansUv = new Map<string, Float64Array>();
  for (let c = 0; c < nCh; c++) {
    const mean = new Float64Array(nSamples);
    const s = sums[c];
    for (let k = 0; k < nSamples; k++) mean[k] = s[k] / acceptedEpochs;
    channelMeansUv.set(channelEpochs[c].label, mean);
  }

  return {
    available: true,
    fs,
    preSec,
    postSec,
    nPre,
    nPost,
    timesMs,
    totalEvents,
    acceptedEpochs,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
    channelMeansUv,
  };
}

export interface ErpTopomapElectrodePoint {
  canonical: string;
  label: string;
  x: number;
  y: number;
  amplitudeUv: number;
}

export interface ErpTopomapGridResult {
  available: boolean;
  reason?: string;
  sparseWarning?: string;
  gridSize: number;
  /** Row-major `gridSize × gridSize` interpolated signed µV values (`NaN` outside head circle). */
  valuesUv: Float64Array;
  /** Symmetric diverging color scale bound `[-maxAbsUv, +maxAbsUv]`. */
  maxAbsUv: number;
  latencyMs: number;
  conditionLabel: string;
  acceptedEpochs: number;
  rejectedArtifact: number;
  skippedBoundary: number;
  electrodes: ErpTopomapElectrodePoint[];
  montage: EegMontageMode;
}

/**
 * Computes a signed 2D 10–20 ERP scalp topography grid (µV) with a symmetric
 * `[-maxAbsUv, +maxAbsUv]` diverging scale. Explicitly disabled for bipolar/adjacent
 * montages or fewer than 4 spatially distributed mapped electrodes.
 */
export function computeErpTopomapGrid(
  channelSamples: readonly { label: string; amplitudeUv: number }[],
  montage: EegMontageMode,
  meta: {
    latencyMs: number;
    conditionLabel: string;
    acceptedEpochs: number;
    rejectedArtifact: number;
    skippedBoundary: number;
  },
  gridSize = 48,
): ErpTopomapGridResult {
  const unavailable = (reason: string): ErpTopomapGridResult => ({
    available: false,
    reason,
    gridSize,
    valuesUv: new Float64Array(0),
    maxAbsUv: 1,
    latencyMs: meta.latencyMs,
    conditionLabel: meta.conditionLabel,
    acceptedEpochs: meta.acceptedEpochs,
    rejectedArtifact: meta.rejectedArtifact,
    skippedBoundary: meta.skippedBoundary,
    electrodes: [],
    montage,
  });

  if (montage === "bipolar" || montage === "adjacent") {
    return unavailable("ERP scalp topomap is disabled for bipolar/adjacent difference montages (switch to Raw or CAR).");
  }

  const byCanonical = new Map<string, ErpTopomapElectrodePoint>();
  for (const ch of channelSamples) {
    if (!Number.isFinite(ch.amplitudeUv)) continue;
    const parsed = parseElectrodeLabel(ch.label);
    if (!parsed || parsed.alreadyBipolar) continue;
    const coord = ELECTRODE_2D_COORDS[parsed.canonical];
    if (!coord || byCanonical.has(parsed.canonical)) continue;
    byCanonical.set(parsed.canonical, {
      canonical: parsed.canonical,
      label: parsed.display,
      x: coord[0],
      y: coord[1],
      amplitudeUv: ch.amplitudeUv,
    });
  }

  const electrodes = [...byCanonical.values()];
  if (electrodes.length < 4) {
    return unavailable(
      `Need at least 4 good mapped 10–20 scalp electrodes for ERP topomap (found ${electrodes.length}).`,
    );
  }

  let maxDistSq = 0;
  for (let i = 0; i < electrodes.length; i++) {
    for (let j = i + 1; j < electrodes.length; j++) {
      const dx = electrodes[i].x - electrodes[j].x;
      const dy = electrodes[i].y - electrodes[j].y;
      const d2 = dx * dx + dy * dy;
      if (d2 > maxDistSq) maxDistSq = d2;
    }
  }
  if (Math.sqrt(maxDistSq) < 0.35) {
    return unavailable("Mapped electrodes lack sufficient spatial spread for 2D scalp interpolation.");
  }

  const valuesUv = new Float64Array(gridSize * gridSize);
  valuesUv.fill(Number.NaN);
  let maxAbsUv = 0;
  for (const el of electrodes) {
    const a = Math.abs(el.amplitudeUv);
    if (a > maxAbsUv) maxAbsUv = a;
  }
  const eps2 = 0.04;

  for (let row = 0; row < gridSize; row++) {
    const y = 1 - (2 * (row + 0.5)) / gridSize;
    for (let col = 0; col < gridSize; col++) {
      const x = -1 + (2 * (col + 0.5)) / gridSize;
      if (x * x + y * y > 1.0) continue;
      let wSum = 0;
      let valSum = 0;
      for (const el of electrodes) {
        const dx = x - el.x;
        const dy = y - el.y;
        const w = 1 / (dx * dx + dy * dy + eps2);
        wSum += w;
        valSum += w * el.amplitudeUv;
      }
      const v = wSum > 0 ? valSum / wSum : Number.NaN;
      valuesUv[row * gridSize + col] = v;
      if (Number.isFinite(v) && Math.abs(v) > maxAbsUv) {
        maxAbsUv = Math.abs(v);
      }
    }
  }

  if (!Number.isFinite(maxAbsUv) || maxAbsUv < 1e-3) {
    maxAbsUv = 1;
  }

  return {
    available: true,
    sparseWarning: electrodes.length < 8
      ? `Sparse montage (${electrodes.length} electrodes): interpolated scalp regions are approximate.`
      : undefined,
    gridSize,
    valuesUv,
    maxAbsUv,
    latencyMs: meta.latencyMs,
    conditionLabel: meta.conditionLabel,
    acceptedEpochs: meta.acceptedEpochs,
    rejectedArtifact: meta.rejectedArtifact,
    skippedBoundary: meta.skippedBoundary,
    electrodes,
    montage,
  };
}
