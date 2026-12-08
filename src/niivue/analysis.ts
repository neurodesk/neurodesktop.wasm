/**
 * Pure, zero-copy neuroimaging voxel sampling, 4D signal curves, and drawn-ROI statistics
 * matching NiiVue 0.69's RAS <-> storage orientation and NIfTI-1 scaling/unit semantics.
 */
import {
  emptyFmriQcResult,
  fastPositiveQuantile,
  finalizeFmriQcMetrics,
  FMRI_QC_FOREGROUND_RULE,
  FMRI_QC_MAX_SAMPLES,
  FMRI_QC_SPIKE_RULE,
  type GlobalFmriQcResult,
} from "../../jupyter/src/fmri-qc-core.ts";

export {
  FMRI_QC_FOREGROUND_RULE,
  FMRI_QC_MAX_SAMPLES,
  FMRI_QC_SPIKE_RULE,
  type GlobalFmriQcResult,
};

export interface NiiVueVolumeLike {
  id: string;
  name?: string;
  hdr?: {
    dims?: number[];
    pixDims?: number[];
    affine?: number[][];
    scl_slope?: number;
    scl_inter?: number;
    xyzt_units?: number;
    datatypeCode?: number;
  };
  img?: ArrayLike<number>;
  dimsRAS?: number[];
  img2RASstart?: number[];
  img2RASstep?: number[];
  nFrame4D?: number;
  getValue?: (x: number, y: number, z: number, frame4D?: number) => number;
}

export interface TemporalInfo {
  frames: number;
  trSec?: number;
  unitLabel: string;
}

export interface VoxelTimeSeries {
  vox: [number, number, number];
  frames: number;
  values: number[];
  min: number;
  max: number;
  trSec?: number;
}

export interface RoiStats {
  /** Label pen value (1..255), or 0 for "all non-zero labels". */
  label: number;
  frame: number;
  voxelCount: number;
  finiteCount: number;
  volumeMm3: number;
  min: number;
  max: number;
  mean: number;
  /** Population standard deviation across finite samples. */
  std: number;
}

export interface IntensityScaling {
  slope: number;
  inter: number;
}

/** Spatial unit scale factor converting NIfTI header spatial units to millimetres. */
export function spatialUnitToMm(xyztUnits?: number): number {
  const code = (xyztUnits ?? 0) & 0x07;
  if (code === 1) return 1000; // meter -> mm
  if (code === 3) return 0.001; // micron -> mm
  return 1; // 2 = mm, 0 = unspecified (standard neuroimaging convention: mm)
}

/**
 * Parses original NIfTI-1 or NIfTI-2 scaling (`scl_slope` / `scl_inter`) directly from raw
 * uncompressed header bytes BEFORE NiiVue mutates `scl_slope = 0` to `1`.
 * Per the NIfTI spec, when `scl_slope == 0` or non-finite, NO scaling is applied (`slope=1, inter=0`).
 */
export function parseRawNiftiScaling(headerBytes: Uint8Array): IntensityScaling | undefined {
  if (headerBytes.byteLength < 348) return undefined;
  const view = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  const hdrSizeLE = view.getInt32(0, true);
  const hdrSizeBE = view.getInt32(0, false);

  let rawSlope: number;
  let rawInter: number;
  if (hdrSizeLE === 348 || hdrSizeBE === 348) {
    const le = hdrSizeLE === 348;
    const magic = String.fromCharCode(headerBytes[344], headerBytes[345], headerBytes[346]);
    if (magic !== "n+1" && magic !== "ni1") return undefined;
    rawSlope = view.getFloat32(112, le);
    rawInter = view.getFloat32(116, le);
  } else if (headerBytes.byteLength >= 540 && (hdrSizeLE === 540 || hdrSizeBE === 540)) {
    const le = hdrSizeLE === 540;
    const magic = String.fromCharCode(headerBytes[4], headerBytes[5], headerBytes[6]);
    if (magic !== "n+2" && magic !== "ni2") return undefined;
    rawSlope = view.getFloat64(176, le);
    rawInter = view.getFloat64(184, le);
  } else {
    return undefined;
  }

  if (!Number.isFinite(rawSlope) || rawSlope === 0) {
    return { slope: 1, inter: 0 };
  }
  return {
    slope: rawSlope,
    inter: Number.isFinite(rawInter) ? rawInter : 0,
  };
}

/**
 * Physical volume of a single voxel in mm^3 from `abs(det(affine_3x3)) * unitScale^3`,
 * falling back to `pixDims[1..3]` when affine is absent or degenerate.
 */
export function voxelVolumeMm3(vol: NiiVueVolumeLike): number {
  const hdr = vol.hdr;
  if (!hdr) return 0;
  const scale = spatialUnitToMm(hdr.xyzt_units);
  const scale3 = scale * scale * scale;
  const a = hdr.affine;
  if (
    Array.isArray(a) &&
    a.length >= 3 &&
    a[0]?.length >= 3 &&
    a[1]?.length >= 3 &&
    a[2]?.length >= 3
  ) {
    const det =
      a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) -
      a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) +
      a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
    if (Number.isFinite(det) && Math.abs(det) > 0) {
      return Math.abs(det) * scale3;
    }
  }
  const p = hdr.pixDims;
  if (p && p.length >= 4) {
    const v = Math.abs((p[1] || 0) * (p[2] || 0) * (p[3] || 0));
    if (Number.isFinite(v) && v > 0) return v * scale3;
  }
  return 0;
}

/**
 * Extracts 4D frame count and temporal spacing in seconds ONLY when `pixDims[4] > 0`
 * and `xyzt_units` specifies a known temporal unit (sec / msec / usec).
 */
export function temporalInfo(vol: NiiVueVolumeLike): TemporalInfo {
  const frames = Math.max(1, vol.nFrame4D ?? vol.hdr?.dims?.[4] ?? 1);
  const pix4 = vol.hdr?.pixDims?.[4] ?? 0;
  const tCode = (vol.hdr?.xyzt_units ?? 0) & 0x38;
  let trSec: number | undefined;
  if (Number.isFinite(pix4) && pix4 > 0) {
    if (tCode === 8) trSec = pix4;
    else if (tCode === 16) trSec = pix4 * 1e-3;
    else if (tCode === 24) trSec = pix4 * 1e-6;
  }
  return {
    frames,
    trSec,
    unitLabel: trSec !== undefined ? "Time (s)" : "Frame",
  };
}

export function scalingParams(vol: NiiVueVolumeLike, override?: IntensityScaling): IntensityScaling {
  if (override) return override;
  const rawSlope = vol.hdr?.scl_slope;
  const rawInter = vol.hdr?.scl_inter;
  // Per NIfTI-1/2 specification: when scl_slope == 0 (or non-finite), no scaling
  // is applied at all (neither slope nor intercept).
  if (typeof rawSlope !== "number" || !Number.isFinite(rawSlope) || rawSlope === 0) {
    return { slope: 1, inter: 0 };
  }
  const inter = typeof rawInter === "number" && Number.isFinite(rawInter) ? rawInter : 0;
  return { slope: rawSlope, inter };
}

function rasToNativeIndex(vol: NiiVueVolumeLike, rx: number, ry: number, rz: number): number {
  const start = vol.img2RASstart;
  const step = vol.img2RASstep;
  if (start && step && start.length >= 3 && step.length >= 3) {
    return (start[0] + rx * step[0]) + (start[1] + ry * step[1]) + (start[2] + rz * step[2]);
  }
  const dims = vol.dimsRAS ?? vol.hdr?.dims;
  const nx = dims?.[1] ?? 1;
  const ny = dims?.[2] ?? 1;
  return rx + ry * nx + rz * nx * ny;
}

/**
 * Converts a NiiVue RAS voxel coordinate `[rx, ry, rz]` into the volume's native NIfTI
 * storage index `(i, j, k)` matching `nibabel.load(...).get_fdata()[i, j, k]`.
 */
export function rasVoxelToNativeIjk(
  vol: NiiVueVolumeLike,
  voxRAS: readonly [number, number, number],
): [number, number, number] | undefined {
  const hdrDims = vol.hdr?.dims;
  const dimsRAS = vol.dimsRAS ?? hdrDims;
  const nx = hdrDims?.[1] ?? dimsRAS?.[1] ?? 0;
  const ny = hdrDims?.[2] ?? dimsRAS?.[2] ?? 0;
  const nz = hdrDims?.[3] ?? dimsRAS?.[3] ?? 0;
  if (nx <= 0 || ny <= 0 || nz <= 0) return undefined;

  const rxMax = Math.max(1, dimsRAS?.[1] ?? nx);
  const ryMax = Math.max(1, dimsRAS?.[2] ?? ny);
  const rzMax = Math.max(1, dimsRAS?.[3] ?? nz);
  const rx = Math.max(0, Math.min(Math.round(voxRAS[0]), rxMax - 1));
  const ry = Math.max(0, Math.min(Math.round(voxRAS[1]), ryMax - 1));
  const rz = Math.max(0, Math.min(Math.round(voxRAS[2]), rzMax - 1));

  const nativeIdx = rasToNativeIndex(vol, rx, ry, rz);
  const nVox3D = nx * ny * nz;
  if (!Number.isInteger(nativeIdx) || nativeIdx < 0 || nativeIdx >= nVox3D) return undefined;

  const i = nativeIdx % nx;
  const j = Math.floor(nativeIdx / nx) % ny;
  const k = Math.floor(nativeIdx / (nx * ny));
  return [i, j, k];
}

export function isScalarVolume(vol: NiiVueVolumeLike): boolean {
  const dt = vol.hdr?.datatypeCode;
  // Exclude DT_RGB24 (128) and DT_RGBA32 (2304) multi-channel color volumes.
  return dt !== 128 && dt !== 2304;
}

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
 * Renders a compact, accessible SVG signal plot for a 4D voxel time-series (zero `innerHTML`).
 */
export function renderTimeSeriesSvg(series: VoxelTimeSeries, currentFrame: number): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const width = 460;
  const height = 110;
  const padL = 46;
  const padR = 12;
  const padT = 12;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("class", "nv-ts-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Signal across ${series.frames} frames at voxel ${series.vox.join(",")}`);

  const bg = document.createElementNS(ns, "rect");
  bg.setAttribute("x", String(padL));
  bg.setAttribute("y", String(padT));
  bg.setAttribute("width", String(plotW));
  bg.setAttribute("height", String(plotH));
  bg.setAttribute("fill", "#111318");
  bg.setAttribute("stroke", "#2c313b");
  svg.append(bg);

  const min = series.min;
  const max = series.max;
  const span = max > min ? max - min : 1;
  const denomX = Math.max(1, series.frames - 1);
  const xFor = (i: number) => padL + (i / denomX) * plotW;
  const yFor = (v: number) => padT + plotH - ((v - min) / span) * plotH;

  const points: string[] = [];
  for (let i = 0; i < series.values.length; i++) {
    const v = series.values[i];
    if (!Number.isFinite(v)) continue;
    points.push(`${xFor(i).toFixed(1)},${yFor(v).toFixed(1)}`);
  }

  if (points.length >= 2) {
    const line = document.createElementNS(ns, "polyline");
    line.setAttribute("fill", "none");
    line.setAttribute("stroke", "#5aa9ff");
    line.setAttribute("stroke-width", "1.7");
    line.setAttribute("points", points.join(" "));
    svg.append(line);
  }

  const clamped = Math.max(0, Math.min(currentFrame, series.values.length - 1));
  const curVal = series.values[clamped];
  if (Number.isFinite(curVal)) {
    const cx = xFor(clamped);
    const cy = yFor(curVal);
    const vline = document.createElementNS(ns, "line");
    vline.setAttribute("x1", cx.toFixed(1));
    vline.setAttribute("x2", cx.toFixed(1));
    vline.setAttribute("y1", String(padT));
    vline.setAttribute("y2", String(padT + plotH));
    vline.setAttribute("stroke", "#ff6b6b");
    vline.setAttribute("stroke-dasharray", "2,2");
    svg.append(vline);

    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", cx.toFixed(1));
    dot.setAttribute("cy", cy.toFixed(1));
    dot.setAttribute("r", "3.2");
    dot.setAttribute("fill", "#ff6b6b");
    svg.append(dot);
  }

  const addText = (x: number, y: number, text: string, anchor: "start" | "middle" | "end" = "start") => {
    const el = document.createElementNS(ns, "text");
    el.setAttribute("x", String(x));
    el.setAttribute("y", String(y));
    el.setAttribute("text-anchor", anchor);
    el.setAttribute("fill", "#9aa1ad");
    el.setAttribute("font-size", "9");
    el.setAttribute("font-family", "ui-monospace, SFMono-Regular, Menlo, monospace");
    el.textContent = text;
    svg.append(el);
  };

  addText(padL - 4, padT + 7, max.toPrecision(4), "end");
  addText(padL - 4, padT + plotH, min.toPrecision(4), "end");
  addText(padL, height - 6, series.trSec !== undefined ? "0 s" : "0", "start");
  const endLabel =
    series.trSec !== undefined
      ? `${((series.frames - 1) * series.trSec).toFixed(1)} s (${series.frames} frames)`
      : `Frame ${series.frames - 1}`;
  addText(padL + plotW, height - 6, endLabel, "end");
  addText(padL + 4, padT + 9, "Signal", "start");

  return svg;
}

// ---------------------------------------------------------------------------
// Wave K2c: Multi-Label Drawn ROI Stats Table & Robust 2%–98% Auto-Window
// ---------------------------------------------------------------------------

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

  // Pass 1: find overall & non-zero bounds and zero ratio.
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

  // Pass 2: accumulate 4096-bin histogram over [lo, hi].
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

  // Pass 1: frame-by-frame contiguous Welford accumulation.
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

  // Pass 2: contiguous frame-to-frame DVARS over foreground voxels only.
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

/**
 * Renders a compact inline SVG DVARS trace with spike threshold line and current-frame cursor.
 */
export function renderDvarsSvg(
  qc: GlobalFmriQcResult,
  currentFrame: number,
  width = 360,
  height = 84,
): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("class", "nv-ts-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `DVARS across ${qc.dvars.length} frame transitions`);

  const padL = 44;
  const padR = 10;
  const padT = 8;
  const padB = 18;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);

  const yMin = 0;
  let maxData = 0;
  let hasFinite = false;
  for (let i = 0; i < qc.dvars.length; i++) {
    const v = qc.dvars[i];
    if (Number.isFinite(v)) {
      if (!hasFinite || v > maxData) maxData = v;
      hasFinite = true;
    }
  }
  if (!hasFinite) maxData = 1;
  const maxRef = Number.isFinite(qc.spikeThreshold) ? Math.max(maxData, qc.spikeThreshold) : maxData;
  const yMax = maxRef > 0 ? maxRef * 1.08 : 1;

  const n = Math.max(1, qc.frames - 1);
  const xForFrame = (frame: number) =>
    n <= 1 ? padL : padL + ((Math.max(1, Math.min(qc.frames - 1, frame)) - 1) / Math.max(1, n - 1)) * plotW;
  const yForVal = (val: number) => padT + (1 - Math.max(0, Math.min(1, (val - yMin) / (yMax - yMin)))) * plotH;

  const axis = document.createElementNS(ns, "path");
  axis.setAttribute("d", `M${padL},${padT} V${padT + plotH} H${padL + plotW}`);
  axis.setAttribute("stroke", "#475569");
  axis.setAttribute("fill", "none");
  axis.setAttribute("stroke-width", "1");
  svg.append(axis);

  if (Number.isFinite(qc.spikeThreshold)) {
    const ty = yForVal(qc.spikeThreshold);
    const threshLine = document.createElementNS(ns, "line");
    threshLine.setAttribute("x1", String(padL));
    threshLine.setAttribute("x2", String(padL + plotW));
    threshLine.setAttribute("y1", ty.toFixed(1));
    threshLine.setAttribute("y2", ty.toFixed(1));
    threshLine.setAttribute("stroke", "#f97316");
    threshLine.setAttribute("stroke-dasharray", "3 2");
    threshLine.setAttribute("stroke-width", "1");
    svg.append(threshLine);
  }

  let seg = "";
  for (let i = 0; i < qc.dvars.length; i++) {
    const v = qc.dvars[i];
    if (!Number.isFinite(v)) continue;
    const x = xForFrame(i + 1).toFixed(1);
    const y = yForVal(v).toFixed(1);
    seg += seg ? ` L${x},${y}` : `M${x},${y}`;
  }
  if (seg) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", seg);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "#34d399");
    path.setAttribute("stroke-width", "1.4");
    svg.append(path);
  }

  for (const frame of qc.spikeFrames) {
    const v = qc.dvars[frame - 1];
    if (!Number.isFinite(v)) continue;
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", xForFrame(frame).toFixed(1));
    dot.setAttribute("cy", yForVal(v).toFixed(1));
    dot.setAttribute("r", "2.6");
    dot.setAttribute("fill", "#ef4444");
    svg.append(dot);
  }

  const cursor = document.createElementNS(ns, "line");
  cursor.setAttribute("data-dvars-cursor", "1");
  cursor.setAttribute("y1", String(padT));
  cursor.setAttribute("y2", String(padT + plotH));
  cursor.setAttribute("stroke", "#facc15");
  cursor.setAttribute("stroke-width", "1.2");
  if (currentFrame >= 1 && currentFrame < qc.frames) {
    const cx = xForFrame(currentFrame).toFixed(1);
    cursor.setAttribute("x1", cx);
    cursor.setAttribute("x2", cx);
  } else {
    cursor.setAttribute("x1", String(padL));
    cursor.setAttribute("x2", String(padL));
    cursor.setAttribute("display", "none");
  }
  svg.append(cursor);

  const label = (txt: string, x: number, y: number, anchor: "start" | "end") => {
    const t = document.createElementNS(ns, "text");
    t.textContent = txt;
    t.setAttribute("x", String(x));
    t.setAttribute("y", String(y));
    t.setAttribute("fill", "#94a3b8");
    t.setAttribute("font-size", "9");
    t.setAttribute("text-anchor", anchor);
    svg.append(t);
  };
  label(yMax.toPrecision(3), padL - 4, padT + 7, "end");
  label("0", padL - 4, padT + plotH, "end");
  label(`DVARS (t=1..${Math.max(1, qc.frames - 1)})`, padL + plotW, height - 4, "end");

  return svg;
}

/** Updates only the frame cursor line inside an already-rendered DVARS SVG (O(1), zero DOM rebuild). */
export function updateDvarsSvgCursor(
  svg: SVGSVGElement,
  frames: number,
  currentFrame: number,
  width = 360,
): void {
  const cursor = svg.querySelector("line[data-dvars-cursor]");
  if (!cursor) return;
  if (currentFrame < 1 || currentFrame >= frames) {
    cursor.setAttribute("display", "none");
    return;
  }
  const padL = 44;
  const padR = 10;
  const plotW = Math.max(10, width - padL - padR);
  const n = Math.max(1, frames - 1);
  const cx = n <= 1 ? padL : padL + ((Math.max(1, Math.min(frames - 1, currentFrame)) - 1) / Math.max(1, n - 1)) * plotW;
  cursor.removeAttribute("display");
  cursor.setAttribute("x1", cx.toFixed(1));
  cursor.setAttribute("x2", cx.toFixed(1));
}

export {
  computePowerFd,
  DEFAULT_FD_SCRUB_THRESHOLD_MM,
  deriveMotionSidecarCandidates,
  inspectMotionSidecarText,
  MAX_MOTION_SIDECAR_BYTES,
  parseBidsConfoundsTsv,
  parseMcflirtParText,
  formatMotionScrubConfoundsTsv,
  MAX_SCRUB_TSV_CELLS,
  parseMotionSidecarText,
  parseSpmRpText,
  POWER_FD_RADIUS_MM,
  STRICT_FD_THRESHOLD_MM,
  type Motion6DofRow,
  type MotionScrubTsvResult,
  type MotionSidecarCandidate,
  type MotionSidecarFormat,
  type ParsedMotionSidecar,
  type PowerFdResult,
} from "../../jupyter/src/motion-core.ts";
import type { PowerFdResult } from "../../jupyter/src/motion-core.ts";

/** Renders a Power (2012) Framewise Displacement (FD) trace aligned to frame indices `0..frames-1`. */
export function renderPowerFdSvg(
  qc: PowerFdResult,
  currentFrame: number,
  width = 360,
  height = 88,
): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", String(height));
  svg.setAttribute("data-testid", "nv-motion-fd-svg");
  svg.style.display = "block";
  svg.style.background = "#0f1116";
  svg.style.borderRadius = "4px";
  svg.style.marginTop = "4px";

  const padL = 44;
  const padR = 10;
  const padT = 8;
  const padB = 18;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);

  let maxData = 0;
  for (let i = 0; i < qc.fd.length; i++) {
    const v = qc.fd[i];
    if (Number.isFinite(v) && v > maxData) maxData = v;
  }
  const yMax = Math.max(maxData, qc.scrubThresholdMm * 1.2, 0.6) * 1.08;
  const n = Math.max(1, qc.frames);
  const xForFrame = (frame: number) =>
    n <= 1 ? padL : padL + (Math.max(0, Math.min(n - 1, frame)) / Math.max(1, n - 1)) * plotW;
  const yForVal = (val: number) => padT + (1 - Math.max(0, Math.min(1, val / yMax))) * plotH;

  const axis = document.createElementNS(ns, "path");
  axis.setAttribute("d", `M${padL},${padT} V${padT + plotH} H${padL + plotW}`);
  axis.setAttribute("stroke", "#475569");
  axis.setAttribute("fill", "none");
  axis.setAttribute("stroke-width", "1");
  svg.append(axis);

  // Dashed 0.5 mm scrub threshold line.
  const ty = yForVal(qc.scrubThresholdMm);
  const threshLine = document.createElementNS(ns, "line");
  threshLine.setAttribute("x1", String(padL));
  threshLine.setAttribute("x2", String(padL + plotW));
  threshLine.setAttribute("y1", ty.toFixed(1));
  threshLine.setAttribute("y2", ty.toFixed(1));
  threshLine.setAttribute("stroke", "#f97316");
  threshLine.setAttribute("stroke-dasharray", "3 2");
  threshLine.setAttribute("stroke-width", "1");
  svg.append(threshLine);

  // Break polyline across NaN gaps so missing confounds rows are visibly discontinuous.
  let d = "";
  let inRun = false;
  for (let t = 0; t < qc.fd.length; t++) {
    const v = qc.fd[t];
    if (!Number.isFinite(v)) {
      inRun = false;
      continue;
    }
    const x = xForFrame(t).toFixed(1);
    const y = yForVal(v).toFixed(1);
    d += inRun ? ` L${x},${y}` : ` M${x},${y}`;
    inRun = true;
  }
  if (d) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d.trim());
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "#60a5fa");
    path.setAttribute("stroke-width", "1.4");
    svg.append(path);
  }

  for (const frame of qc.scrubFrames) {
    const v = qc.fd[frame];
    if (!Number.isFinite(v)) continue;
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", xForFrame(frame).toFixed(1));
    dot.setAttribute("cy", yForVal(v).toFixed(1));
    dot.setAttribute("r", "2.6");
    dot.setAttribute("fill", "#ef4444");
    svg.append(dot);
  }

  const cursor = document.createElementNS(ns, "line");
  cursor.setAttribute("data-fd-cursor", "1");
  cursor.setAttribute("y1", String(padT));
  cursor.setAttribute("y2", String(padT + plotH));
  cursor.setAttribute("stroke", "#facc15");
  cursor.setAttribute("stroke-width", "1.2");
  if (currentFrame >= 0 && currentFrame < qc.frames) {
    const cx = xForFrame(currentFrame).toFixed(1);
    cursor.setAttribute("x1", cx);
    cursor.setAttribute("x2", cx);
  } else {
    cursor.setAttribute("x1", String(padL));
    cursor.setAttribute("x2", String(padL));
    cursor.setAttribute("display", "none");
  }
  svg.append(cursor);

  const label = (txt: string, x: number, y: number, anchor: "start" | "end") => {
    const t = document.createElementNS(ns, "text");
    t.textContent = txt;
    t.setAttribute("x", String(x));
    t.setAttribute("y", String(y));
    t.setAttribute("fill", "#94a3b8");
    t.setAttribute("font-size", "9");
    t.setAttribute("text-anchor", anchor);
    svg.append(t);
  };
  label(`${yMax.toFixed(2)}`, padL - 4, padT + 7, "end");
  label("0 mm", padL - 4, padT + plotH, "end");
  label(`Power FD (mm, t=0..${Math.max(0, qc.frames - 1)}, thresh=${qc.scrubThresholdMm})`, padL + plotW, height - 4, "end");

  return svg;
}

/** Updates only the frame cursor line inside an already-rendered Power FD SVG (O(1), zero DOM rebuild). */
export function updatePowerFdSvgCursor(
  svg: SVGSVGElement,
  frames: number,
  currentFrame: number,
  width = 360,
): void {
  const cursor = svg.querySelector("line[data-fd-cursor]");
  if (!cursor) return;
  if (currentFrame < 0 || currentFrame >= frames) {
    cursor.setAttribute("display", "none");
    return;
  }
  const padL = 44;
  const padR = 10;
  const plotW = Math.max(10, width - padL - padR);
  const n = Math.max(1, frames);
  const cx = n <= 1 ? padL : padL + (Math.max(0, Math.min(n - 1, currentFrame)) / Math.max(1, n - 1)) * plotW;
  cursor.removeAttribute("display");
  cursor.setAttribute("x1", cx.toFixed(1));
  cursor.setAttribute("x2", cx.toFixed(1));
}
