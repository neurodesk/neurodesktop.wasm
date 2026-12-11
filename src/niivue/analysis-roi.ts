import {
  isScalarVolume,
  rasToNativeIndex,
  scalingParams,
  temporalInfo,
  voxelVolumeMm3,
  type IntensityScaling,
  type NiiVueVolumeLike,
  type RoiStats,
  type VoxelTimeSeries,
} from "./analysis-geometry.ts";

/**
 * Samples the 4D signal curve at a single RAS voxel coordinate without copying volume data.
 */
export function sampleVoxelTimeSeries(
  vol: NiiVueVolumeLike,
  voxRAS: readonly [number, number, number],
  scalingOverride?: IntensityScaling,
): VoxelTimeSeries | undefined {
  if (!vol.img || !vol.hdr?.dims || !isScalarVolume(vol)) return undefined;
  const dimsRAS = vol.dimsRAS ?? vol.hdr.dims;
  const rxMax = Math.max(1, dimsRAS[1] ?? 1);
  const ryMax = Math.max(1, dimsRAS[2] ?? 1);
  const rzMax = Math.max(1, dimsRAS[3] ?? 1);
  const rx = Math.max(0, Math.min(Math.round(voxRAS[0]), rxMax - 1));
  const ry = Math.max(0, Math.min(Math.round(voxRAS[1]), ryMax - 1));
  const rz = Math.max(0, Math.min(Math.round(voxRAS[2]), rzMax - 1));

  const tInfo = temporalInfo(vol);
  const frames = tInfo.frames;
  const nVox3D = (vol.hdr.dims[1] || 1) * (vol.hdr.dims[2] || 1) * (vol.hdr.dims[3] || 1);
  const nativeIdx = rasToNativeIndex(vol, rx, ry, rz);
  if (nativeIdx < 0 || nativeIdx >= nVox3D) return undefined;

  const { slope, inter } = scalingParams(vol, scalingOverride);
  const img = vol.img;
  const values: number[] = [];
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let f = 0; f < frames; f++) {
    const idx = nativeIdx + f * nVox3D;
    const raw = idx >= 0 && idx < img.length ? img[idx] : Number.NaN;
    const val = Number.isFinite(raw) ? slope * raw + inter : Number.NaN;
    values.push(val);
    if (Number.isFinite(val)) {
      if (val < min) min = val;
      if (val > max) max = val;
    }
  }
  if (!Number.isFinite(min)) {
    min = 0;
    max = 0;
  }
  return {
    vox: [rx, ry, rz],
    frames,
    values,
    min,
    max,
    trSec: tInfo.trSec,
  };
}

/**
 * Computes exact ROI statistics for a drawn label on the background scalar volume at `frame4D`.
 * Uses NiiVue's exact RAS -> storage mapping (`img2RASstart`/`img2RASstep`), applies NIfTI intensity
 * scaling once, uses Welford's algorithm for population SD, and reports finiteCount separately.
 */
export function computeDrawnRoiStats(
  vol: NiiVueVolumeLike,
  drawBitmap: Uint8Array | null | undefined,
  label: number,
  frame4D: number,
  scalingOverride?: IntensityScaling,
): RoiStats | undefined {
  if (!drawBitmap || !vol.img || !vol.hdr?.dims || !isScalarVolume(vol)) return undefined;
  const dimsRAS = vol.dimsRAS ?? vol.hdr.dims;
  const nxR = dimsRAS[1] || 0;
  const nyR = dimsRAS[2] || 0;
  const nzR = dimsRAS[3] || 0;
  const nVox3D = (vol.hdr.dims[1] || 0) * (vol.hdr.dims[2] || 0) * (vol.hdr.dims[3] || 0);
  if (!nxR || !nyR || !nzR || nVox3D <= 0 || drawBitmap.length < nxR * nyR * nzR) return undefined;

  const frames = Math.max(1, vol.nFrame4D ?? vol.hdr.dims[4] ?? 1);
  const clampedFrame = Math.max(0, Math.min(Math.floor(frame4D), frames - 1));
  const frameOffset = clampedFrame * nVox3D;
  const img = vol.img;
  const { slope, inter } = scalingParams(vol, scalingOverride);
  const start = vol.img2RASstart;
  const step = vol.img2RASstep;
  const hasLut = Boolean(start && step && start.length >= 3 && step.length >= 3);

  let voxelCount = 0;
  let finiteCount = 0;
  let mean = 0;
  let m2 = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;

  let rasIdx = 0;
  for (let rz = 0; rz < nzR; rz++) {
    const zi = hasLut ? start![2] + rz * step![2] : rz * nxR * nyR;
    for (let ry = 0; ry < nyR; ry++) {
      const yi = hasLut ? start![1] + ry * step![1] : ry * nxR;
      for (let rx = 0; rx < nxR; rx++) {
        const mark = drawBitmap[rasIdx++];
        if (label > 0 ? mark !== label : mark === 0) continue;
        voxelCount++;
        const nativeIdx = hasLut ? (start![0] + rx * step![0]) + yi + zi : rx + yi + zi;
        if (nativeIdx < 0 || nativeIdx >= nVox3D) continue;
        const idx = frameOffset + nativeIdx;
        if (idx < 0 || idx >= img.length) continue;
        const raw = img[idx];
        if (!Number.isFinite(raw)) continue;
        const val = slope * raw + inter;
        if (!Number.isFinite(val)) continue;
        finiteCount++;
        const delta = val - mean;
        mean += delta / finiteCount;
        m2 += delta * (val - mean);
        if (val < min) min = val;
        if (val > max) max = val;
      }
    }
  }

  const voxVol = voxelVolumeMm3(vol);
  return {
    label,
    frame: clampedFrame,
    voxelCount,
    finiteCount,
    volumeMm3: voxelCount * voxVol,
    min: finiteCount > 0 ? min : Number.NaN,
    max: finiteCount > 0 ? max : Number.NaN,
    mean: finiteCount > 0 ? mean : Number.NaN,
    std: finiteCount > 0 ? Math.sqrt(m2 / finiteCount) : Number.NaN,
  };
}

/**
 * Single-pass statistics across EVERY distinct integer label (`1..255`) in `drawBitmap`,
 * matching `computeDrawnRoiStats` scaling, RAS->native mapping, and population SD (`ddof=0`).
 */
export function computeMultiLabelRoiStats(
  vol: NiiVueVolumeLike,
  drawBitmap: Uint8Array | null | undefined,
  frame4D: number,
  scalingOverride?: IntensityScaling,
): RoiStats[] {
  if (!drawBitmap || !vol.img || !vol.hdr?.dims || !isScalarVolume(vol)) return [];
  const dimsRAS = vol.dimsRAS ?? vol.hdr.dims;
  const nxR = dimsRAS[1] || 0;
  const nyR = dimsRAS[2] || 0;
  const nzR = dimsRAS[3] || 0;
  const nVox3D = (vol.hdr.dims[1] || 0) * (vol.hdr.dims[2] || 0) * (vol.hdr.dims[3] || 0);
  if (!nxR || !nyR || !nzR || nVox3D <= 0 || drawBitmap.length < nxR * nyR * nzR) return [];

  const frames = Math.max(1, vol.nFrame4D ?? vol.hdr.dims[4] ?? 1);
  const clampedFrame = Math.max(0, Math.min(Math.floor(frame4D), frames - 1));
  const frameOffset = clampedFrame * nVox3D;
  const img = vol.img;
  const { slope, inter } = scalingParams(vol, scalingOverride);
  const start = vol.img2RASstart;
  const step = vol.img2RASstep;
  const hasLut = Boolean(start && step && start.length >= 3 && step.length >= 3);

  interface Acc {
    voxelCount: number;
    finiteCount: number;
    mean: number;
    m2: number;
    min: number;
    max: number;
  }
  const byLabel = new Map<number, Acc>();

  let rasIdx = 0;
  for (let rz = 0; rz < nzR; rz++) {
    const zi = hasLut ? start![2] + rz * step![2] : rz * nxR * nyR;
    for (let ry = 0; ry < nyR; ry++) {
      const yi = hasLut ? start![1] + ry * step![1] : ry * nxR;
      for (let rx = 0; rx < nxR; rx++) {
        const mark = drawBitmap[rasIdx++];
        if (mark === 0) continue;
        let acc = byLabel.get(mark);
        if (!acc) {
          acc = {
            voxelCount: 0,
            finiteCount: 0,
            mean: 0,
            m2: 0,
            min: Number.POSITIVE_INFINITY,
            max: Number.NEGATIVE_INFINITY,
          };
          byLabel.set(mark, acc);
        }
        acc.voxelCount++;
        const nativeIdx = hasLut ? (start![0] + rx * step![0]) + yi + zi : rx + yi + zi;
        if (nativeIdx < 0 || nativeIdx >= nVox3D) continue;
        const idx = nativeIdx + frameOffset;
        if (idx < 0 || idx >= img.length) continue;
        const raw = img[idx];
        const val = Number.isFinite(raw) ? slope * raw + inter : Number.NaN;
        if (!Number.isFinite(val)) continue;
        acc.finiteCount++;
        const delta = val - acc.mean;
        acc.mean += delta / acc.finiteCount;
        acc.m2 += delta * (val - acc.mean);
        if (val < acc.min) acc.min = val;
        if (val > acc.max) acc.max = val;
      }
    }
  }

  const voxVol = voxelVolumeMm3(vol);
  const labels = [...byLabel.keys()].sort((a, b) => a - b);
  return labels.map((lbl) => {
    const acc = byLabel.get(lbl)!;
    return {
      label: lbl,
      frame: clampedFrame,
      voxelCount: acc.voxelCount,
      finiteCount: acc.finiteCount,
      volumeMm3: acc.voxelCount * voxVol,
      min: acc.finiteCount > 0 ? acc.min : Number.NaN,
      max: acc.finiteCount > 0 ? acc.max : Number.NaN,
      mean: acc.finiteCount > 0 ? acc.mean : Number.NaN,
      std: acc.finiteCount > 0 ? Math.sqrt(acc.m2 / acc.finiteCount) : Number.NaN,
    };
  });
}

/** Formats multi-label ROI statistics as RFC-4180 CSV with raw numeric values (`n/a` when non-finite). */
export function formatMultiLabelRoiCsv(rows: readonly RoiStats[]): string {
  const num = (v: number, digits = 6) => (Number.isFinite(v) ? Number(v.toFixed(digits)).toString() : "n/a");
  const lines = ["label,frame,voxel_count,finite_count,volume_mm3,mean,std,min,max"];
  for (const r of rows) {
    lines.push([
      String(r.label),
      String(r.frame),
      String(r.voxelCount),
      String(r.finiteCount),
      num(r.volumeMm3, 4),
      num(r.mean, 6),
      num(r.std, 6),
      num(r.min, 6),
      num(r.max, 6),
    ].join(","));
  }
  return `${lines.join("\n")}\n`;
}

export interface RobustWindowRange {
  calMin: number;
  calMax: number;
  excludedZeros: boolean;
  sampleCount: number;
}

/**
 * Computes a robust 2%–98% display intensity window via a bounded 2-pass 4096-bin histogram
 * (zero full-volume array allocation). Excludes exact `0` background only when zeros exceed
 * 30% of finite voxels (and at least 16 non-zero voxels exist), and handles constant volumes safely.
 */
export function computeRobustWindowRange(
  vol: NiiVueVolumeLike,
  frame4D = 0,
  scalingOverride?: IntensityScaling,
  opts: { lowPct?: number; highPct?: number; bins?: number } = {},
): RobustWindowRange | undefined {
  if (!vol.img || !vol.hdr?.dims || !isScalarVolume(vol)) return undefined;
  const nVox3D = (vol.hdr.dims[1] || 0) * (vol.hdr.dims[2] || 0) * (vol.hdr.dims[3] || 0);
  if (nVox3D <= 0) return undefined;

  const frames = Math.max(1, vol.nFrame4D ?? vol.hdr.dims[4] ?? 1);
  const clampedFrame = Math.max(0, Math.min(Math.floor(frame4D), frames - 1));
  const frameOffset = clampedFrame * nVox3D;
  const img = vol.img;
  const end = Math.min(img.length, frameOffset + nVox3D);
  if (end <= frameOffset) return undefined;

  const { slope, inter } = scalingParams(vol, scalingOverride);
  const lowPct = Math.max(0, Math.min(0.49, opts.lowPct ?? 0.02));
  const highPct = Math.max(lowPct + 1e-4, Math.min(1, opts.highPct ?? 0.98));
  const bins = Math.max(64, Math.min(16384, Math.floor(opts.bins ?? 4096)));

  let finiteCount = 0;
  let zeroCount = 0;
  let allMin = Number.POSITIVE_INFINITY;
  let allMax = Number.NEGATIVE_INFINITY;
  let nzMin = Number.POSITIVE_INFINITY;
  let nzMax = Number.NEGATIVE_INFINITY;

  for (let i = frameOffset; i < end; i++) {
    const raw = img[i];
    if (!Number.isFinite(raw)) continue;
    const val = slope * raw + inter;
    if (!Number.isFinite(val)) continue;
    finiteCount++;
    if (val < allMin) allMin = val;
    if (val > allMax) allMax = val;
    if (val === 0) {
      zeroCount++;
    } else {
      if (val < nzMin) nzMin = val;
      if (val > nzMax) nzMax = val;
    }
  }

  if (finiteCount === 0) return undefined;

  const nzCount = finiteCount - zeroCount;
  const excludedZeros = zeroCount > finiteCount * 0.3 && nzCount >= 16;
  const sampleCount = excludedZeros ? nzCount : finiteCount;
  const lo = excludedZeros ? nzMin : allMin;
  const hi = excludedZeros ? nzMax : allMax;

  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return undefined;
  if (hi <= lo) {
    const eps = Math.max(1e-6, Math.abs(lo) * 1e-5);
    return {
      calMin: lo,
      calMax: lo + eps,
      excludedZeros,
      sampleCount,
    };
  }

  const hist = new Uint32Array(bins);
  const invSpan = bins / (hi - lo);
  for (let i = frameOffset; i < end; i++) {
    const raw = img[i];
    if (!Number.isFinite(raw)) continue;
    const val = slope * raw + inter;
    if (!Number.isFinite(val)) continue;
    if (excludedZeros && val === 0) continue;
    const b = Math.max(0, Math.min(bins - 1, Math.floor((val - lo) * invSpan)));
    hist[b]++;
  }

  const quantile = (p: number): number => {
    const target = p * sampleCount;
    let cum = 0;
    for (let b = 0; b < bins; b++) {
      const next = cum + hist[b];
      if (next >= target) {
        const frac = hist[b] > 0 ? (target - cum) / hist[b] : 0;
        return lo + ((b + Math.max(0, Math.min(1, frac))) / bins) * (hi - lo);
      }
      cum = next;
    }
    return hi;
  };

  let calMin = quantile(lowPct);
  let calMax = quantile(highPct);
  if (!Number.isFinite(calMin) || !Number.isFinite(calMax) || calMax <= calMin) {
    calMin = lo;
    calMax = hi;
  }
  return { calMin, calMax, excludedZeros, sampleCount };
}

export interface VolumeHistogramResult {
  bins: number[];
  maxBinCount: number;
  min: number;
  max: number;
  p1: number;
  p2: number;
  p98: number;
  p99: number;
  mean: number;
  std: number;
  sampleCount: number;
  excludedZeros: boolean;
}

/**
 * Computes a compact display histogram plus exact 1%, 2%, 98%, 99% quantiles and mean/SD
 * over finite scalar voxels in `frame4D` (automatically excluding background zeros when >30%
 * of voxels are zero, matching `computeRobustWindowRange`).
 */
export function computeVolumeHistogram(
  vol: NiiVueVolumeLike,
  frame4D = 0,
  scalingOverride?: IntensityScaling,
  displayBins = 64,
): VolumeHistogramResult | undefined {
  if (!vol.img || !vol.hdr?.dims || !isScalarVolume(vol)) return undefined;
  const nVox3D = (vol.hdr.dims[1] || 0) * (vol.hdr.dims[2] || 0) * (vol.hdr.dims[3] || 0);
  if (nVox3D <= 0) return undefined;
  const frames = Math.max(1, vol.nFrame4D ?? vol.hdr.dims[4] ?? 1);
  const clampedFrame = Math.max(0, Math.min(Math.floor(frame4D), frames - 1));
  const frameOffset = clampedFrame * nVox3D;
  const img = vol.img;
  const end = Math.min(img.length, frameOffset + nVox3D);
  if (end <= frameOffset) return undefined;

  const { slope, inter } = scalingParams(vol, scalingOverride);
  let finiteCount = 0;
  let zeroCount = 0;
  let allMin = Number.POSITIVE_INFINITY;
  let allMax = Number.NEGATIVE_INFINITY;
  let nzMin = Number.POSITIVE_INFINITY;
  let nzMax = Number.NEGATIVE_INFINITY;

  for (let i = frameOffset; i < end; i++) {
    const raw = img[i];
    if (!Number.isFinite(raw)) continue;
    const val = slope * raw + inter;
    if (!Number.isFinite(val)) continue;
    finiteCount++;
    if (val < allMin) allMin = val;
    if (val > allMax) allMax = val;
    if (val === 0) {
      zeroCount++;
    } else {
      if (val < nzMin) nzMin = val;
      if (val > nzMax) nzMax = val;
    }
  }
  if (finiteCount === 0) return undefined;

  const nzCount = finiteCount - zeroCount;
  const excludedZeros = zeroCount > finiteCount * 0.3 && nzCount >= 16;
  const sampleCount = excludedZeros ? nzCount : finiteCount;
  const lo = excludedZeros ? nzMin : allMin;
  const hi = excludedZeros ? nzMax : allMax;
  const nBins = Math.max(8, Math.min(256, Math.trunc(displayBins)));
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return undefined;

  if (hi <= lo) {
    const bins = new Array<number>(nBins).fill(0);
    bins[0] = sampleCount;
    return {
      bins,
      maxBinCount: sampleCount,
      min: lo,
      max: lo,
      p1: lo,
      p2: lo,
      p98: lo,
      p99: lo,
      mean: lo,
      std: 0,
      sampleCount,
      excludedZeros,
    };
  }

  // Compute observed-sample percentiles (outlier-proof: never interpolates across wide empty bins)
  // alongside the 64-bin display histogram. Uses 100% of samples up to 131,072 voxels, and
  // deterministic Algorithm R reservoir sampling above that so periodic voxel patterns never alias.
  const MAX_QUANTILE_SAMPLES = 131_072;
  const sampleCap = Math.min(sampleCount, MAX_QUANTILE_SAMPLES);
  const observed = new Float64Array(sampleCap);
  let obsLen = 0;
  let rngState = 0x9e3779b9;
  const nextRandU32 = (): number => {
    rngState ^= rngState << 13;
    rngState ^= rngState >>> 17;
    rngState ^= rngState << 5;
    return rngState >>> 0;
  };

  const coarse = new Array<number>(nBins).fill(0);
  const invCoarse = nBins / (hi - lo);
  let mean = 0;
  let m2 = 0;
  let seen = 0;

  for (let i = frameOffset; i < end; i++) {
    const raw = img[i];
    if (!Number.isFinite(raw)) continue;
    const val = slope * raw + inter;
    if (!Number.isFinite(val)) continue;
    if (excludedZeros && val === 0) continue;
    if (obsLen < sampleCap) {
      observed[obsLen++] = val;
    } else {
      const slot = Math.floor((nextRandU32() / 0x100000000) * (seen + 1));
      if (slot < sampleCap) observed[slot] = val;
    }
    seen++;
    const delta = val - mean;
    mean += delta / seen;
    m2 += delta * (val - mean);
    const cb = Math.max(0, Math.min(nBins - 1, Math.floor((val - lo) * invCoarse)));
    coarse[cb]++;
  }

  const sorted = observed.subarray(0, obsLen);
  sorted.sort();
  const quantile = (p: number): number => {
    if (sorted.length === 0) return lo;
    const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1))));
    return sorted[idx];
  };

  let maxBinCount = 0;
  for (const c of coarse) {
    if (c > maxBinCount) maxBinCount = c;
  }
  const p1 = quantile(0.01);
  const p2 = quantile(0.02);
  const p98 = quantile(0.98);
  const p99 = quantile(0.99);
  return {
    bins: coarse,
    maxBinCount,
    min: lo,
    max: hi,
    p1,
    p2,
    p98: p98 >= p2 ? p98 : p2,
    p99: p99 >= p1 ? p99 : p1,
    mean,
    std: seen > 0 ? Math.sqrt(m2 / seen) : 0,
    sampleCount: seen,
    excludedZeros,
  };
}
