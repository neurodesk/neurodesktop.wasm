/**
 * Pure, zero-dependency 4D fMRI QC core math (Welford temporal mean/std,
 * deterministic 3-way Quickselect foreground threshold, and foreground DVARS + spike flags).
 *
 * Shared by both NiiVue's in-memory 4D QC (`src/niivue/analysis.ts`) and the
 * streaming BIDS 4D Cohort QC engine (`jupyter/src/cohort-engine.ts`) so both
 * compute identical numbers with O(nVox3D) memory.
 */

export const FMRI_QC_MAX_SAMPLES = 60_000_000;
export const FMRI_QC_FOREGROUND_RULE = "temporal_mean > 0.1 * p98_positive_mean";
export const FMRI_QC_SPIKE_RULE = "median + 1.5 * IQR";

export interface GlobalFmriQcResult {
  volumeId: string;
  frames: number;
  nVox3D: number;
  foregroundRule: string;
  foregroundThreshold: number;
  foregroundVoxels: number;
  validTsnrVoxels: number;
  constantForegroundVoxels: number;
  meanTsnr: number;
  medianTsnr: number;
  /** Frame-to-frame RMS change for transitions `t = 1 .. frames - 1` (length `frames - 1`). */
  dvars: number[];
  dvarsMedian: number;
  dvarsIqr: number;
  spikeRule: string;
  spikeThreshold: number;
  /** 0-based frame indices (`1 .. frames - 1`) where `dvars[t - 1] > spikeThreshold`. */
  spikeFrames: number[];
  cancelled?: boolean;
  error?: string;
}

export function linearQuantileSorted(sorted: ArrayLike<number>, p: number): number {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  if (n === 1) return sorted[0];
  const clamped = Math.max(0, Math.min(1, p));
  const idx = clamped * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Deterministic 3-way-partition Quickselect (O(N) average, handles massive duplicates in 1 pass)
 * returning the exact k-th smallest element in `arr[0..n-1]`.
 */
export function selectKthInPlace(arr: Float64Array, k: number): number {
  let left = 0;
  let right = arr.length - 1;
  while (left < right) {
    const mid = (left + right) >>> 1;
    const a = arr[left];
    const b = arr[mid];
    const c = arr[right];
    const pivot = a < b ? (b < c ? b : (a < c ? c : a)) : (a < c ? a : (b < c ? c : b));
    let lt = left;
    let i = left;
    let gt = right;
    while (i <= gt) {
      const v = arr[i];
      if (v < pivot) {
        arr[i] = arr[lt];
        arr[lt] = v;
        lt++;
        i++;
      } else if (v > pivot) {
        arr[i] = arr[gt];
        arr[gt] = v;
        gt--;
      } else {
        i++;
      }
    }
    if (k < lt) {
      right = lt - 1;
    } else if (k > gt) {
      left = gt + 1;
    } else {
      return pivot;
    }
  }
  return arr[k];
}

export function fastPositiveQuantile(
  values: Float64Array,
  counts: Uint32Array,
  p: number,
): { quantile: number; positiveCount: number } {
  let posCount = 0;
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < values.length; i++) {
    if (counts[i] < 3) continue;
    const v = values[i];
    if (!Number.isFinite(v) || v <= 0) continue;
    posCount++;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (posCount === 0) return { quantile: Number.NaN, positiveCount: 0 };
  if (hi <= lo) return { quantile: lo, positiveCount: posCount };

  const arr = new Float64Array(posCount);
  let k = 0;
  for (let i = 0; i < values.length; i++) {
    if (counts[i] < 3) continue;
    const v = values[i];
    if (!Number.isFinite(v) || v <= 0) continue;
    arr[k++] = v;
  }

  const clamped = Math.max(0, Math.min(1, p));
  const idx = clamped * (posCount - 1);
  const loIdx = Math.floor(idx);
  const hiIdx = Math.ceil(idx);
  const vLo = selectKthInPlace(arr, loIdx);
  if (loIdx === hiIdx) return { quantile: vLo, positiveCount: posCount };
  const vHi = selectKthInPlace(arr, hiIdx);
  const frac = idx - loIdx;
  return { quantile: vLo * (1 - frac) + vHi * frac, positiveCount: posCount };
}

export function emptyFmriQcResult(
  volumeId: string,
  frames: number,
  nVox3D: number,
  extra: Partial<GlobalFmriQcResult> = {},
): GlobalFmriQcResult {
  return {
    volumeId,
    frames,
    nVox3D,
    foregroundRule: FMRI_QC_FOREGROUND_RULE,
    foregroundThreshold: Number.NaN,
    foregroundVoxels: 0,
    validTsnrVoxels: 0,
    constantForegroundVoxels: 0,
    meanTsnr: Number.NaN,
    medianTsnr: Number.NaN,
    dvars: [],
    dvarsMedian: Number.NaN,
    dvarsIqr: Number.NaN,
    spikeRule: FMRI_QC_SPIKE_RULE,
    spikeThreshold: Number.NaN,
    spikeFrames: [],
    ...extra,
  };
}

export function finalizeFmriQcMetrics(
  volId: string,
  loadedFrames: number,
  nVox3D: number,
  fgThreshold: number,
  fgVoxels: number,
  validTsnr: number[],
  constantFg: number,
  dvars: number[],
): GlobalFmriQcResult {
  let meanTsnr = Number.NaN;
  let medianTsnr = Number.NaN;
  if (validTsnr.length > 0) {
    let sum = 0;
    for (let i = 0; i < validTsnr.length; i++) sum += validTsnr[i];
    meanTsnr = sum / validTsnr.length;
    validTsnr.sort((a, b) => a - b);
    medianTsnr = linearQuantileSorted(validTsnr, 0.5);
  }

  const finiteDvars = dvars.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  let dvarsMedian = Number.NaN;
  let dvarsIqr = Number.NaN;
  let spikeThreshold = Number.NaN;
  const spikeFrames: number[] = [];

  if (finiteDvars.length > 0) {
    const q25 = linearQuantileSorted(finiteDvars, 0.25);
    dvarsMedian = linearQuantileSorted(finiteDvars, 0.5);
    const q75 = linearQuantileSorted(finiteDvars, 0.75);
    dvarsIqr = q75 - q25;
    spikeThreshold = dvarsIqr > 0
      ? dvarsMedian + 1.5 * dvarsIqr
      : (dvarsMedian > 0 ? dvarsMedian * 1.5 : 1e-6);
    for (let i = 0; i < dvars.length; i++) {
      if (Number.isFinite(dvars[i]) && dvars[i] > spikeThreshold) {
        spikeFrames.push(i + 1);
      }
    }
  }

  return {
    volumeId: volId,
    frames: loadedFrames,
    nVox3D,
    foregroundRule: FMRI_QC_FOREGROUND_RULE,
    foregroundThreshold: fgThreshold,
    foregroundVoxels: fgVoxels,
    validTsnrVoxels: validTsnr.length,
    constantForegroundVoxels: constantFg,
    meanTsnr,
    medianTsnr,
    dvars,
    dvarsMedian,
    dvarsIqr,
    spikeRule: FMRI_QC_SPIKE_RULE,
    spikeThreshold,
    spikeFrames,
  };
}

/**
 * Computes global 4D fMRI QC (tSNR + DVARS + spikes) in two sequential streaming
 * frame passes, keeping only `O(nVox3D)` scratch buffers in memory (never holding
 * all 4D frames simultaneously).
 */
export async function computeFmriQcFromFrameStream(opts: {
  volumeId: string;
  nVox3D: number;
  frames: number;
  maxSamples?: number;
  shouldCancel?: () => boolean;
  /** Streams scaled `Float64Array(nVox3D)` frames `0 .. frames-1` in order for a single pass. */
  streamPass: (onFrame: (frameIndex: number, scaledVoxels: Float64Array) => void) => Promise<number>;
}): Promise<GlobalFmriQcResult> {
  const { volumeId, nVox3D, frames } = opts;
  if (nVox3D <= 0) {
    return emptyFmriQcResult(volumeId, 0, 0, { error: "Volume has empty 3D dimensions." });
  }
  if (frames < 3) {
    return emptyFmriQcResult(volumeId, frames, nVox3D, {
      error: `4D fMRI QC requires at least 3 frames (found ${frames}).`,
    });
  }
  const maxSamples = opts.maxSamples ?? FMRI_QC_MAX_SAMPLES;
  if (nVox3D * frames > maxSamples) {
    return emptyFmriQcResult(volumeId, frames, nVox3D, {
      error: `Volume has ${(nVox3D * frames).toLocaleString()} samples, exceeding browser QC cap (${maxSamples.toLocaleString()}).`,
    });
  }

  const mean = new Float64Array(nVox3D);
  const m2 = new Float64Array(nVox3D);
  const count = new Uint32Array(nVox3D);

  const pass1Frames = await opts.streamPass((_t, vals) => {
    for (let v = 0; v < nVox3D; v++) {
      const val = vals[v];
      if (!Number.isFinite(val)) continue;
      const c = count[v] + 1;
      count[v] = c;
      const delta = val - mean[v];
      const nextMean = mean[v] + delta / c;
      mean[v] = nextMean;
      m2[v] += delta * (val - nextMean);
    }
  });

  if (opts.shouldCancel?.()) {
    return emptyFmriQcResult(volumeId, pass1Frames, nVox3D, { cancelled: true });
  }
  if (pass1Frames !== frames) {
    return emptyFmriQcResult(volumeId, pass1Frames, nVox3D, {
      error: `4D volume truncated during pass 1 (expected ${frames} frames, read ${pass1Frames}).`,
    });
  }
  if (pass1Frames < 3) {
    return emptyFmriQcResult(volumeId, pass1Frames, nVox3D, {
      error: `4D fMRI QC requires at least 3 readable frames (found ${pass1Frames}).`,
    });
  }

  const { quantile: p98Pos, positiveCount } = fastPositiveQuantile(mean, count, 0.98);
  if (positiveCount === 0 || !Number.isFinite(p98Pos) || p98Pos <= 0) {
    return emptyFmriQcResult(volumeId, pass1Frames, nVox3D, {
      error: "No positive foreground voxels found for fMRI QC.",
    });
  }

  const fgThreshold = 0.1 * p98Pos;
  const fgMask = new Uint8Array(nVox3D);
  let fgVoxels = 0;
  let constantFg = 0;
  const validTsnr: number[] = [];

  for (let v = 0; v < nVox3D; v++) {
    if (count[v] < 3 || !Number.isFinite(mean[v]) || mean[v] <= fgThreshold) continue;
    fgMask[v] = 1;
    fgVoxels++;
    const std = Math.sqrt(m2[v] / count[v]);
    if (!Number.isFinite(std) || std <= 0) {
      constantFg++;
    } else {
      const tsnr = mean[v] / std;
      if (Number.isFinite(tsnr)) validTsnr.push(tsnr);
    }
  }

  if (fgVoxels === 0) {
    return emptyFmriQcResult(volumeId, pass1Frames, nVox3D, {
      foregroundThreshold: fgThreshold,
      error: "No foreground voxels passed the temporal mean threshold.",
    });
  }

  // Pass 2: stream frames again, retaining only the single previous foreground frame.
  const prevFg = new Float64Array(fgVoxels);
  const fgIndices = new Int32Array(fgVoxels);
  let fgPos = 0;
  for (let v = 0; v < nVox3D; v++) {
    if (fgMask[v]) fgIndices[fgPos++] = v;
  }

  const dvars: number[] = [];
  let hasPrev = false;
  const pass2Frames = await opts.streamPass((_t, vals) => {
    if (!hasPrev) {
      for (let i = 0; i < fgVoxels; i++) prevFg[i] = vals[fgIndices[i]];
      hasPrev = true;
      return;
    }
    let sumSq = 0;
    let pairCount = 0;
    for (let i = 0; i < fgVoxels; i++) {
      const a = prevFg[i];
      const b = vals[fgIndices[i]];
      prevFg[i] = b;
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      const diff = b - a;
      sumSq += diff * diff;
      pairCount++;
    }
    dvars.push(pairCount > 0 ? Math.sqrt(sumSq / pairCount) : Number.NaN);
  });

  if (opts.shouldCancel?.()) {
    return emptyFmriQcResult(volumeId, pass2Frames, nVox3D, { cancelled: true });
  }
  if (pass2Frames !== frames || pass2Frames !== pass1Frames) {
    return emptyFmriQcResult(volumeId, pass2Frames, nVox3D, {
      error: `4D volume frame count mismatch on pass 2 (expected ${frames}, read ${pass2Frames}).`,
    });
  }

  return finalizeFmriQcMetrics(
    volumeId,
    pass1Frames,
    nVox3D,
    fgThreshold,
    fgVoxels,
    validTsnr,
    constantFg,
    dvars,
  );
}
