/**
 * Pure neuroimaging geometry, NIfTI-1/2 intensity scaling, and RAS <-> native voxel
 * indexing helpers matching NiiVue 0.69 semantics.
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

export function rasToNativeIndex(vol: NiiVueVolumeLike, rx: number, ry: number, rz: number): number {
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
