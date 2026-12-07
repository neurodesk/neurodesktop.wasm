/**
 * Pure, zero-copy neuroimaging voxel sampling, 4D signal curves, and drawn-ROI statistics
 * matching NiiVue 0.69's RAS <-> storage orientation and NIfTI-1 scaling/unit semantics.
 */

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

function scalingParams(vol: NiiVueVolumeLike, override?: IntensityScaling): IntensityScaling {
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

function isScalarVolume(vol: NiiVueVolumeLike): boolean {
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
