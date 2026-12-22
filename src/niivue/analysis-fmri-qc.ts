import {
  emptyFmriQcResult,
  fastPositiveQuantile,
  finalizeFmriQcMetrics,
  FMRI_QC_MAX_SAMPLES,
  type GlobalFmriQcResult,
} from "../../jupyter/src/fmri-qc-core.ts";
import {
  isScalarVolume,
  scalingParams,
  temporalInfo,
  type IntensityScaling,
  type NiiVueVolumeLike,
  type VoxelTimeSeries,
} from "./analysis-geometry.ts";

export interface VoxelTsnrSummary {
  finiteCount: number;
  mean: number;
  /** Population standard deviation (`sqrt(m2 / N)`). */
  std: number;
  /** Temporal SNR (`mean / std`), or `NaN` if `finiteCount < 3` or `std <= 0`. */
  tsnr: number;
}

/**
 * Computes single-voxel temporal SNR (`mean / std_pop`) from a `VoxelTimeSeries`.
 * Returns `tsnr = NaN` when fewer than 3 finite frames exist or signal is constant (`std === 0`).
 */
export function computeVoxelTsnr(series: Pick<VoxelTimeSeries, "values">): VoxelTsnrSummary {
  let finiteCount = 0;
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < series.values.length; i++) {
    const v = series.values[i];
    if (!Number.isFinite(v)) continue;
    finiteCount++;
    const delta = v - mean;
    mean += delta / finiteCount;
    m2 += delta * (v - mean);
  }
  if (finiteCount === 0) {
    return { finiteCount: 0, mean: Number.NaN, std: Number.NaN, tsnr: Number.NaN };
  }
  const std = Math.sqrt(m2 / finiteCount);
  const tsnr = finiteCount >= 3 && Number.isFinite(std) && std > 0 ? mean / std : Number.NaN;
  return { finiteCount, mean, std, tsnr };
}

export interface GlobalFmriQcOptions {
  scalingOverride?: IntensityScaling;
  maxSamples?: number;
  yieldEveryFrames?: number;
  shouldCancel?: () => boolean;
}

/**
 * Computes global 4D fMRI QC (foreground voxelwise tSNR + DVARS + deterministic spike flags)
 * using zero-copy frame-by-frame traversal (`O(nVox3D)` scratch buffers, never cloning the 4D array).
 */
export async function computeGlobalFmriQcAsync(
  vol: NiiVueVolumeLike,
  opts: GlobalFmriQcOptions = {},
): Promise<GlobalFmriQcResult> {
  if (!vol.img || !vol.hdr?.dims || !isScalarVolume(vol)) {
    return emptyFmriQcResult(vol.id, 0, 0, { error: "Volume is missing scalar 4D image data." });
  }
  const nx = vol.hdr.dims[1] || 0;
  const ny = vol.hdr.dims[2] || 0;
  const nz = vol.hdr.dims[3] || 0;
  const nVox3D = nx * ny * nz;
  if (nVox3D <= 0) {
    return emptyFmriQcResult(vol.id, 0, 0, { error: "Volume has empty 3D dimensions." });
  }
  const tInfo = temporalInfo(vol);
  const loadedFrames = Math.min(tInfo.frames, Math.floor(vol.img.length / nVox3D));
  if (loadedFrames < 3) {
    return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, {
      error: `4D fMRI QC requires at least 3 loaded frames (found ${loadedFrames}).`,
    });
  }
  const maxSamples = opts.maxSamples ?? FMRI_QC_MAX_SAMPLES;
  if (nVox3D * loadedFrames > maxSamples) {
    return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, {
      error: `Volume has ${(nVox3D * loadedFrames).toLocaleString()} samples, exceeding browser QC cap (${maxSamples.toLocaleString()}).`,
    });
  }

  const yieldEvery = Math.max(1, Math.floor(opts.yieldEveryFrames ?? 16));
  const yieldControl = () => new Promise<void>((r) => setTimeout(r, 0));
  const { slope, inter } = scalingParams(vol, opts.scalingOverride);
  const img = vol.img;

  const mean = new Float64Array(nVox3D);
  const m2 = new Float64Array(nVox3D);
  const count = new Uint32Array(nVox3D);

  for (let t = 0; t < loadedFrames; t++) {
    if (opts.shouldCancel?.()) {
      return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, { cancelled: true });
    }
    const base = t * nVox3D;
    for (let v = 0; v < nVox3D; v++) {
      const raw = img[base + v];
      if (!Number.isFinite(raw)) continue;
      const val = slope * raw + inter;
      if (!Number.isFinite(val)) continue;
      const c = count[v] + 1;
      count[v] = c;
      const delta = val - mean[v];
      const nextMean = mean[v] + delta / c;
      mean[v] = nextMean;
      m2[v] += delta * (val - nextMean);
    }
    if ((t + 1) % yieldEvery === 0 && t + 1 < loadedFrames) {
      await yieldControl();
    }
  }

  if (opts.shouldCancel?.()) {
    return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, { cancelled: true });
  }

  const { quantile: p98Pos, positiveCount } = fastPositiveQuantile(mean, count, 0.98);
  if (positiveCount === 0 || !Number.isFinite(p98Pos) || p98Pos <= 0) {
    return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, {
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
    return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, {
      foregroundThreshold: fgThreshold,
      error: "No foreground voxels passed the temporal mean threshold.",
    });
  }

  const dvars = new Array<number>(loadedFrames - 1);
  for (let t = 1; t < loadedFrames; t++) {
    if (opts.shouldCancel?.()) {
      return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, { cancelled: true });
    }
    const prevBase = (t - 1) * nVox3D;
    const curBase = t * nVox3D;
    let sumSq = 0;
    let pairCount = 0;
    for (let v = 0; v < nVox3D; v++) {
      if (!fgMask[v]) continue;
      const rawA = img[prevBase + v];
      const rawB = img[curBase + v];
      if (!Number.isFinite(rawA) || !Number.isFinite(rawB)) continue;
      const a = slope * rawA + inter;
      const b = slope * rawB + inter;
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      const diff = b - a;
      sumSq += diff * diff;
      pairCount++;
    }
    dvars[t - 1] = pairCount > 0 ? Math.sqrt(sumSq / pairCount) : Number.NaN;
    if (t % yieldEvery === 0 && t + 1 < loadedFrames) {
      await yieldControl();
    }
  }

  return finalizeFmriQcMetrics(
    vol.id,
    loadedFrames,
    nVox3D,
    fgThreshold,
    fgVoxels,
    validTsnr,
    constantFg,
    dvars,
  );
}

/** Synchronous variant of global 4D fMRI QC for unit tests and small volumes. */
export function computeGlobalFmriQc(
  vol: NiiVueVolumeLike,
  opts: Omit<GlobalFmriQcOptions, "yieldEveryFrames" | "shouldCancel"> = {},
): GlobalFmriQcResult {
  if (!vol.img || !vol.hdr?.dims || !isScalarVolume(vol)) {
    return emptyFmriQcResult(vol.id, 0, 0, { error: "Volume is missing scalar 4D image data." });
  }
  const nx = vol.hdr.dims[1] || 0;
  const ny = vol.hdr.dims[2] || 0;
  const nz = vol.hdr.dims[3] || 0;
  const nVox3D = nx * ny * nz;
  if (nVox3D <= 0) {
    return emptyFmriQcResult(vol.id, 0, 0, { error: "Volume has empty 3D dimensions." });
  }
  const tInfo = temporalInfo(vol);
  const loadedFrames = Math.min(tInfo.frames, Math.floor(vol.img.length / nVox3D));
  if (loadedFrames < 3) {
    return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, {
      error: `4D fMRI QC requires at least 3 loaded frames (found ${loadedFrames}).`,
    });
  }
  const maxSamples = opts.maxSamples ?? FMRI_QC_MAX_SAMPLES;
  if (nVox3D * loadedFrames > maxSamples) {
    return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, {
      error: `Volume has ${(nVox3D * loadedFrames).toLocaleString()} samples, exceeding browser QC cap (${maxSamples.toLocaleString()}).`,
    });
  }

  const { slope, inter } = scalingParams(vol, opts.scalingOverride);
  const img = vol.img;
  const mean = new Float64Array(nVox3D);
  const m2 = new Float64Array(nVox3D);
  const count = new Uint32Array(nVox3D);

  for (let t = 0; t < loadedFrames; t++) {
    const base = t * nVox3D;
    for (let v = 0; v < nVox3D; v++) {
      const raw = img[base + v];
      if (!Number.isFinite(raw)) continue;
      const val = slope * raw + inter;
      if (!Number.isFinite(val)) continue;
      const c = count[v] + 1;
      count[v] = c;
      const delta = val - mean[v];
      const nextMean = mean[v] + delta / c;
      mean[v] = nextMean;
      m2[v] += delta * (val - nextMean);
    }
  }

  const { quantile: p98Pos, positiveCount } = fastPositiveQuantile(mean, count, 0.98);
  if (positiveCount === 0 || !Number.isFinite(p98Pos) || p98Pos <= 0) {
    return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, {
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
    return emptyFmriQcResult(vol.id, loadedFrames, nVox3D, {
      foregroundThreshold: fgThreshold,
      error: "No foreground voxels passed the temporal mean threshold.",
    });
  }

  const dvars = new Array<number>(loadedFrames - 1);
  for (let t = 1; t < loadedFrames; t++) {
    const prevBase = (t - 1) * nVox3D;
    const curBase = t * nVox3D;
    let sumSq = 0;
    let pairCount = 0;
    for (let v = 0; v < nVox3D; v++) {
      if (!fgMask[v]) continue;
      const rawA = img[prevBase + v];
      const rawB = img[curBase + v];
      if (!Number.isFinite(rawA) || !Number.isFinite(rawB)) continue;
      const a = slope * rawA + inter;
      const b = slope * rawB + inter;
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      const diff = b - a;
      sumSq += diff * diff;
      pairCount++;
    }
    dvars[t - 1] = pairCount > 0 ? Math.sqrt(sumSq / pairCount) : Number.NaN;
  }

  return finalizeFmriQcMetrics(
    vol.id,
    loadedFrames,
    nVox3D,
    fgThreshold,
    fgVoxels,
    validTsnr,
    constantFg,
    dvars,
  );
}
