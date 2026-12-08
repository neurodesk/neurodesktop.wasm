import type { NeurodeskBridge } from "./bridge.ts";

const MAX_FRAME0_BYTES = 128 * 1024 * 1024;
const MAX_EXTENSION_BYTES = 16 * 1024 * 1024;
const GZIP_CHUNK_BYTES = 256 * 1024;
const AFFINE_TOLERANCE = 1e-3;

export interface NiftiSliceEdges {
  left: string;
  right: string;
  top: string;
  bottom: string;
}

export type OverlayRule = "mask" | "probseg" | "dseg";

export interface NiftiSlicePlane {
  label: string;
  width: number;
  height: number;
  aspectW: number;
  aspectH: number;
  rgba: Uint8ClampedArray;
  edges?: NiftiSliceEdges;
  /** Optional integer label/mask values aligned pixel-for-pixel with `rgba` (0 = background). */
  overlayLabels?: Int32Array;
}

export interface NiftiMosaicResult {
  version: 1 | 2;
  dims: [number, number, number];
  frames: number;
  voxelMm: [number, number, number];
  spatialUnits: number;
  oriented: boolean;
  affine?: [number, number, number, number][];
  windowMin: number;
  windowMax: number;
  fingerprint: string;
  overlayPath?: string;
  overlayFingerprint?: string;
  overlayRule?: OverlayRule;
  overlayError?: string;
  planes: [NiftiSlicePlane, NiftiSlicePlane, NiftiSlicePlane];
}

export interface NiftiAffineDiscrepancy {
  severity: "error" | "warning" | "info";
  maxCornerDisplacementMm: number;
  sameSpaceCode: boolean;
  handednessFlip: boolean;
  axisOrderDiffers: boolean;
  message: string;
}

export interface SelectedNiftiAffine {
  affine?: [number, number, number, number][];
  rasMap?: [{ axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }];
  affineSource: "sform" | "qform" | "none";
  xformCode: number;
  discrepancy?: NiftiAffineDiscrepancy;
}

export interface ParsedNiftiHeader {
  version: 1 | 2;
  headerSize: 348 | 540;
  littleEndian: boolean;
  nx: number;
  ny: number;
  nz: number;
  nt: number;
  /** Number of active NIfTI dimensions (`dim[0]`, 2..7). */
  ndim?: number;
  /** Product of all active dimensions `dim[1..ndim]` (includes `dim[5..7]` for 5D–7D images). */
  totalVoxels?: bigint;
  datatype: number;
  bitpix: number;
  bytesPerVoxel: number;
  voxOffset: number;
  pixdim: [number, number, number];
  spatialUnits: number;
  slope: number;
  inter: number;
  qformCode: number;
  sformCode: number;
  affineSource: "sform" | "qform" | "none";
  xformCode: number;
  qformSformDiscrepancy?: NiftiAffineDiscrepancy;
  /** True when any spatial pixdim[1..3] was non-finite or <= 0 in the raw header. */
  pixdimInvalid?: boolean;
  /** True when qform is active and raw pixdim[0] (qfac) is not -1, 0, or 1. */
  qfacInvalid?: boolean;
  /** Full 3×4 voxel-to-world affine matrix (mm/units), or undefined if qform_code == 0 and sform_code == 0. */
  affine?: [number, number, number, number][];
  /** Mapping from canonical RAS axis [R, A, S] -> { axis: 0|1|2, sign: 1|-1 }, or undefined if unoriented. */
  rasMap?: [{ axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }];
}

function bytesPerVoxelForDatatype(datatype: number): number | undefined {
  switch (datatype) {
    case 2:   // UINT8
    case 256: // INT8
      return 1;
    case 4:   // INT16
    case 512: // UINT16
      return 2;
    case 8:   // INT32
    case 16:  // FLOAT32
    case 768: // UINT32
      return 4;
    case 64:  // FLOAT64
      return 8;
    default:
      return undefined;
  }
}

function unsupportedDatatypeReason(datatype: number, version: 1 | 2): string {
  if (datatype === 128 || datatype === 2304) return `RGB/RGBA NIfTI-${version} datatype (${datatype}) is not supported in QC thumbnails.`;
  if (datatype === 32 || datatype === 1792 || datatype === 2048) return `Complex NIfTI-${version} datatype (${datatype}) is not supported in QC thumbnails.`;
  return `Unsupported NIfTI-${version} datatype (${datatype}).`;
}

function deriveRasMap(mat: number[][]): ParsedNiftiHeader["rasMap"] {
  const perms: [number, number, number][] = [
    [0, 1, 2], [0, 2, 1],
    [1, 0, 2], [1, 2, 0],
    [2, 0, 1], [2, 1, 0],
  ];
  let bestPerm: [number, number, number] = [0, 1, 2];
  let bestScore = -1;
  for (const p of perms) {
    const score = Math.abs(mat[0][p[0]]) + Math.abs(mat[1][p[1]]) + Math.abs(mat[2][p[2]]);
    if (score > bestScore) {
      bestScore = score;
      bestPerm = p;
    }
  }
  if (bestScore <= 1e-8) return undefined;
  return [
    { axis: bestPerm[0], sign: mat[0][bestPerm[0]] < 0 ? -1 : 1 },
    { axis: bestPerm[1], sign: mat[1][bestPerm[1]] < 0 ? -1 : 1 },
    { axis: bestPerm[2], sign: mat[2][bestPerm[2]] < 0 ? -1 : 1 },
  ];
}

function niftiSpatialUnitScaleMm(spatialUnits: number): number {
  if (spatialUnits === 1) return 1000;   // meters -> mm
  if (spatialUnits === 3) return 0.001;  // microns -> mm
  return 1;                              // mm or unknown
}

function affine3x3Det(mat: readonly (readonly number[])[]): number {
  const a00 = mat[0][0], a01 = mat[0][1], a02 = mat[0][2];
  const a10 = mat[1][0], a11 = mat[1][1], a12 = mat[1][2];
  const a20 = mat[2][0], a21 = mat[2][1], a22 = mat[2][2];
  return (
    a00 * (a11 * a22 - a12 * a21)
    - a01 * (a10 * a22 - a12 * a20)
    + a02 * (a10 * a21 - a11 * a20)
  );
}

function isValidNiftiAffine3x4(mat: [number, number, number, number][] | undefined): mat is [number, number, number, number][] {
  if (!mat || mat.length !== 3) return false;
  for (let r = 0; r < 3; r++) {
    if (mat[r].length !== 4) return false;
    for (let c = 0; c < 4; c++) {
      if (!Number.isFinite(mat[r][c])) return false;
    }
  }
  const det = affine3x3Det(mat);
  return Number.isFinite(det) && Math.abs(det) > 1e-12;
}

function rasMapsEqual(
  a: ParsedNiftiHeader["rasMap"],
  b: ParsedNiftiHeader["rasMap"],
): boolean {
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i].axis !== b[i].axis || a[i].sign !== b[i].sign) return false;
  }
  return true;
}

/**
 * Single source of truth for NIfTI qform/sform affine precedence (Wave O1).
 *
 * Precedence matches NiiVue (`AffineProcessor.ts`) for coded transforms:
 * - If `qformCode > sformCode` and `qformCode > 0`: prefer valid `qform`, falling back to valid `sform` if `sformCode > 0`.
 * - Else if `sformCode > 0`: prefer valid `sform`, falling back to valid `qform` if `qformCode > 0`.
 * - Else if `qformCode > 0`: use valid `qform`.
 * - If both codes are `0` (or neither coded transform is valid/invertible): returns `affineSource: "none"` and `xformCode: 0`.
 *
 * When both `qformCode > 0` and `sformCode > 0` have valid invertible affines, computes
 * the maximum Euclidean displacement across all 8 voxel-center bounding-box corners in mm,
 * checks handedness (determinant sign) and axis-order (`rasMap`) agreement, and classifies
 * discrepancies into `error`, `warning`, or `info`.
 */
export function selectNiftiAffine(opts: {
  qformCode: number;
  sformCode: number;
  qform?: [number, number, number, number][];
  sform?: [number, number, number, number][];
  dims: readonly [number, number, number];
  spatialUnits?: number;
  pixdim?: readonly [number, number, number];
}): SelectedNiftiAffine {
  const qCode = Number.isInteger(opts.qformCode) && opts.qformCode > 0 ? opts.qformCode : 0;
  const sCode = Number.isInteger(opts.sformCode) && opts.sformCode > 0 ? opts.sformCode : 0;
  const qValid = qCode > 0 && isValidNiftiAffine3x4(opts.qform) ? opts.qform : undefined;
  const sValid = sCode > 0 && isValidNiftiAffine3x4(opts.sform) ? opts.sform : undefined;

  let affine: [number, number, number, number][] | undefined;
  let affineSource: "sform" | "qform" | "none" = "none";
  let xformCode = 0;

  if (qCode > sCode) {
    if (qValid) {
      affine = qValid;
      affineSource = "qform";
      xformCode = qCode;
    } else if (sValid) {
      affine = sValid;
      affineSource = "sform";
      xformCode = sCode;
    }
  } else if (sCode > 0) {
    if (sValid) {
      affine = sValid;
      affineSource = "sform";
      xformCode = sCode;
    } else if (qValid) {
      affine = qValid;
      affineSource = "qform";
      xformCode = qCode;
    }
  } else if (qValid) {
    affine = qValid;
    affineSource = "qform";
    xformCode = qCode;
  }

  let discrepancy: NiftiAffineDiscrepancy | undefined;
  if (qValid && sValid) {
    const unitScale = niftiSpatialUnitScaleMm(opts.spatialUnits ?? 2);
    const xs = [0, Math.max(0, opts.dims[0] - 1)];
    const ys = [0, Math.max(0, opts.dims[1] - 1)];
    const zs = [0, Math.max(0, opts.dims[2] - 1)];
    let maxDispMm = 0;
    for (const i of xs) {
      for (const j of ys) {
        for (const k of zs) {
          const qx = qValid[0][0] * i + qValid[0][1] * j + qValid[0][2] * k + qValid[0][3];
          const qy = qValid[1][0] * i + qValid[1][1] * j + qValid[1][2] * k + qValid[1][3];
          const qz = qValid[2][0] * i + qValid[2][1] * j + qValid[2][2] * k + qValid[2][3];
          const sx = sValid[0][0] * i + sValid[0][1] * j + sValid[0][2] * k + sValid[0][3];
          const sy = sValid[1][0] * i + sValid[1][1] * j + sValid[1][2] * k + sValid[1][3];
          const sz = sValid[2][0] * i + sValid[2][1] * j + sValid[2][2] * k + sValid[2][3];
          const dMm = Math.hypot(qx - sx, qy - sy, qz - sz) * unitScale;
          if (dMm > maxDispMm) maxDispMm = dMm;
        }
      }
    }

    const handednessFlip = affine3x3Det(qValid) * affine3x3Det(sValid) < 0;
    const qRas = deriveRasMap(qValid);
    const sRas = deriveRasMap(sValid);
    const axisOrderDiffers = !rasMapsEqual(qRas, sRas);
    const sameSpaceCode = qCode === sCode;
    const maxVoxMm = opts.pixdim
      ? Math.max(Math.abs(opts.pixdim[0]), Math.abs(opts.pixdim[1]), Math.abs(opts.pixdim[2])) * unitScale
      : 1;

    if (sameSpaceCode) {
      if (handednessFlip || axisOrderDiffers || maxDispMm > Math.max(5.0, 2 * maxVoxMm)) {
        const reasons: string[] = [];
        if (handednessFlip) reasons.push("opposite handedness (L/R flip)");
        if (axisOrderDiffers) reasons.push("different RAS axis orientation");
        reasons.push(`max corner displacement ${maxDispMm.toFixed(2)} mm`);
        discrepancy = {
          severity: "error",
          maxCornerDisplacementMm: maxDispMm,
          sameSpaceCode,
          handednessFlip,
          axisOrderDiffers,
          message: `qform (code=${qCode}) and sform (code=${sCode}) strongly disagree (${reasons.join(", ")}).`,
        };
      } else if (maxDispMm > 1.0) {
        discrepancy = {
          severity: "warning",
          maxCornerDisplacementMm: maxDispMm,
          sameSpaceCode,
          handednessFlip,
          axisOrderDiffers,
          message: `qform (code=${qCode}) and sform (code=${sCode}) differ by up to ${maxDispMm.toFixed(2)} mm across volume corners.`,
        };
      }
    } else if (handednessFlip) {
      discrepancy = {
        severity: "warning",
        maxCornerDisplacementMm: maxDispMm,
        sameSpaceCode,
        handednessFlip,
        axisOrderDiffers,
        message: `qform (code=${qCode}) and sform (code=${sCode}) have opposite handedness (max corner displacement ${maxDispMm.toFixed(2)} mm).`,
      };
    } else if (maxDispMm > 1.0) {
      discrepancy = {
        severity: "info",
        maxCornerDisplacementMm: maxDispMm,
        sameSpaceCode,
        handednessFlip,
        axisOrderDiffers,
        message: `qform (code=${qCode}) and sform (code=${sCode}) encode different spaces (max corner displacement ${maxDispMm.toFixed(2)} mm; using ${affineSource}).`,
      };
    }
  }

  return {
    affine,
    rasMap: affine ? deriveRasMap(affine) : undefined,
    affineSource,
    xformCode,
    discrepancy,
  };
}

function qformAffine(
  qb: number,
  qc: number,
  qd: number,
  qx: number,
  qy: number,
  qz: number,
  qfac: number,
  px: number,
  py: number,
  pz: number,
): [number, number, number, number][] {
  const aSq = 1 - (qb * qb + qc * qc + qd * qd);
  const qa = aSq > 0 ? Math.sqrt(aSq) : 0;
  const f = qfac < 0 ? -1 : 1;
  const r00 = qa * qa + qb * qb - qc * qc - qd * qd;
  const r01 = 2 * (qb * qc - qa * qd);
  const r02 = 2 * (qb * qd + qa * qc);
  const r10 = 2 * (qb * qc + qa * qd);
  const r11 = qa * qa + qc * qc - qb * qb - qd * qd;
  const r12 = 2 * (qc * qd - qa * qb);
  const r20 = 2 * (qb * qd - qa * qc);
  const r21 = 2 * (qc * qd + qa * qb);
  const r22 = qa * qa + qd * qd - qb * qb - qc * qc;
  return [
    [r00 * px, r01 * py, r02 * pz * f, qx],
    [r10 * px, r11 * py, r12 * pz * f, qy],
    [r20 * px, r21 * py, r22 * pz * f, qz],
  ];
}

/** Sniffs the first 4 bytes to identify NIfTI-1 (348) vs NIfTI-2 (540) and endianness. */
export function sniffNiftiHeaderFormat(bytes: Uint8Array): { version: 1 | 2; headerSize: 348 | 540; littleEndian: boolean } {
  if (bytes.byteLength < 4) {
    throw new Error("File is too small to contain a NIfTI header (<4 bytes).");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const le = dv.getInt32(0, true);
  const be = dv.getInt32(0, false);
  if (le === 348) return { version: 1, headerSize: 348, littleEndian: true };
  if (be === 348) return { version: 1, headerSize: 348, littleEndian: false };
  if (le === 540) return { version: 2, headerSize: 540, littleEndian: true };
  if (be === 540) return { version: 2, headerSize: 540, littleEndian: false };
  throw new Error(`Invalid NIfTI header size (${le}).`);
}

function safeBigIntToNumber(val: bigint, label: string, min: bigint, max: bigint): number {
  if (val < min || val > max) {
    throw new Error(`NIfTI-2 ${label} (${val.toString()}) is out of safe bounds.`);
  }
  return Number(val);
}

/** Parses either a NIfTI-1 (348-byte) or NIfTI-2 (540-byte) single-file header. */
export function parseNiftiHeader(bytes: Uint8Array): ParsedNiftiHeader {
  const sniff = sniffNiftiHeaderFormat(bytes);
  if (bytes.byteLength < sniff.headerSize) {
    throw new Error(`File is too small to be a NIfTI-${sniff.version} volume (<${sniff.headerSize} bytes).`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const le = sniff.littleEndian;

  if (sniff.version === 1) {
    const magic = String.fromCharCode(bytes[344], bytes[345], bytes[346]);
    if (magic !== "n+1" && magic !== "ni1") {
      throw new Error(`Unsupported NIfTI-1 magic "${magic}" (expected n+1).`);
    }
    if (magic === "ni1") {
      throw new Error("Dual-file .hdr/.img pairs are not supported in QC thumbnails (open in NiiVue instead).");
    }

    const ndim = dv.getInt16(40, le);
    if (ndim < 2 || ndim > 7) {
      throw new Error(`Invalid NIfTI-1 dimension count (${ndim}).`);
    }
    const nx = Math.max(1, dv.getInt16(42, le));
    const ny = Math.max(1, dv.getInt16(44, le));
    const nz = ndim >= 3 ? Math.max(1, dv.getInt16(46, le)) : 1;
    const nt = ndim >= 4 ? Math.max(1, dv.getInt16(48, le)) : 1;
    let totalVoxels = BigInt(nx) * BigInt(ny) * BigInt(nz) * BigInt(nt);
    for (let d = 5; d <= ndim; d++) {
      const dimVal = Math.max(1, dv.getInt16(40 + d * 2, le));
      totalVoxels *= BigInt(dimVal);
    }
    if (nx > 4096 || ny > 4096 || nz > 4096) {
      throw new Error(`Unreasonable NIfTI-1 dimensions (${nx}×${ny}×${nz}).`);
    }

    const datatype = dv.getInt16(70, le);
    const bitpix = dv.getInt16(72, le);
    const bytesPerVoxel = bytesPerVoxelForDatatype(datatype);
    if (!bytesPerVoxel) {
      throw new Error(unsupportedDatatypeReason(datatype, 1));
    }
    if (bitpix > 0 && bitpix !== bytesPerVoxel * 8) {
      throw new Error(`NIfTI-1 bitpix (${bitpix}) disagrees with datatype (${datatype}).`);
    }

    const frameBytes = nx * ny * nz * bytesPerVoxel;
    if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0 || frameBytes > MAX_FRAME0_BYTES) {
      throw new Error(`Volume frame 0 exceeds QC thumbnail memory cap (${Math.round(frameBytes / (1024 * 1024))} MiB > 128 MiB).`);
    }

    const rawOffset = dv.getFloat32(108, le);
    const voxOffset = Number.isFinite(rawOffset) && rawOffset >= 348 ? Math.floor(rawOffset) : 352;
    if (voxOffset > 352 + MAX_EXTENSION_BYTES) {
      throw new Error(`NIfTI-1 vox_offset (${voxOffset}) exceeds supported header extension cap.`);
    }

    const qfac = dv.getFloat32(76, le);
    const rawPx = dv.getFloat32(80, le);
    const rawPy = dv.getFloat32(84, le);
    const rawPz = dv.getFloat32(88, le);
    const pixdimInvalid = (
      !Number.isFinite(rawPx) || rawPx <= 0
      || !Number.isFinite(rawPy) || rawPy <= 0
      || !Number.isFinite(rawPz) || rawPz <= 0
    );
    const px = Number.isFinite(rawPx) && rawPx !== 0 ? Math.abs(rawPx) : 1;
    const py = Number.isFinite(rawPy) && rawPy !== 0 ? Math.abs(rawPy) : 1;
    const pz = Number.isFinite(rawPz) && rawPz !== 0 ? Math.abs(rawPz) : 1;
    const spatialUnits = bytes[123] & 0x07;

    const rawSlope = dv.getFloat32(112, le);
    const rawInter = dv.getFloat32(116, le);
    const hasScale = Number.isFinite(rawSlope) && rawSlope !== 0;
    const slope = hasScale ? rawSlope : 1;
    const inter = hasScale && Number.isFinite(rawInter) ? rawInter : 0;

    const qformCode = dv.getInt16(252, le);
    const sformCode = dv.getInt16(254, le);
    const qfacInvalid = qformCode > 0 && (qfac !== 0 && qfac !== 1 && qfac !== -1);
    let sformMat: [number, number, number, number][] | undefined;
    if (sformCode > 0) {
      sformMat = [
        [dv.getFloat32(280, le), dv.getFloat32(284, le), dv.getFloat32(288, le), dv.getFloat32(292, le)],
        [dv.getFloat32(296, le), dv.getFloat32(300, le), dv.getFloat32(304, le), dv.getFloat32(308, le)],
        [dv.getFloat32(312, le), dv.getFloat32(316, le), dv.getFloat32(320, le), dv.getFloat32(324, le)],
      ];
    }
    let qformMat: [number, number, number, number][] | undefined;
    if (qformCode > 0 && !pixdimInvalid && !qfacInvalid) {
      const qb = dv.getFloat32(256, le);
      const qc = dv.getFloat32(260, le);
      const qd = dv.getFloat32(264, le);
      const qx = dv.getFloat32(268, le);
      const qy = dv.getFloat32(272, le);
      const qz = dv.getFloat32(276, le);
      const qNormSq = qb * qb + qc * qc + qd * qd;
      if ([qb, qc, qd, qx, qy, qz].every((v) => Number.isFinite(v)) && Number.isFinite(qNormSq) && qNormSq <= 1) {
        qformMat = qformAffine(qb, qc, qd, qx, qy, qz, qfac, px, py, pz);
      }
    }
    const sel = selectNiftiAffine({
      qformCode,
      sformCode,
      qform: qformMat,
      sform: sformMat,
      dims: [nx, ny, nz],
      spatialUnits,
      pixdim: [px, py, pz],
    });

    return {
      version: 1,
      headerSize: 348,
      littleEndian: le,
      nx,
      ny,
      nz,
      nt,
      ndim,
      totalVoxels,
      datatype,
      bitpix,
      bytesPerVoxel,
      voxOffset,
      pixdim: [px, py, pz],
      spatialUnits,
      slope,
      inter,
      qformCode,
      sformCode,
      affineSource: sel.affineSource,
      xformCode: sel.xformCode,
      qformSformDiscrepancy: sel.discrepancy,
      pixdimInvalid: pixdimInvalid || undefined,
      qfacInvalid: qfacInvalid || undefined,
      affine: sel.affine,
      rasMap: sel.rasMap,
    };
  }

  // NIfTI-2 (540-byte header per nifti2.h)
  // Full 8-byte magic at bytes 4..11: single-file = "n+2\0\r\n\x1a\n"
  const magic8 = bytes.subarray(4, 12);
  const expectedSingle = [0x6e, 0x2b, 0x32, 0x00, 0x0d, 0x0a, 0x1a, 0x0a]; // n+2\0\r\n\x1a\n
  const expectedDual = [0x6e, 0x69, 0x32, 0x00, 0x0d, 0x0a, 0x1a, 0x0a];   // ni2\0\r\n\x1a\n
  const isSingle = expectedSingle.every((b, idx) => magic8[idx] === b);
  const isDual = expectedDual.every((b, idx) => magic8[idx] === b);
  if (isDual) {
    throw new Error("Dual-file NIfTI-2 .hdr/.img pairs are not supported in QC thumbnails.");
  }
  if (!isSingle) {
    throw new Error("Invalid NIfTI-2 8-byte magic string (expected n+2\\0\\r\\n\\x1a\\n).");
  }

  const datatype = dv.getInt16(12, le);
  const bitpix = dv.getInt16(14, le);
  const bytesPerVoxel = bytesPerVoxelForDatatype(datatype);
  if (!bytesPerVoxel) {
    throw new Error(unsupportedDatatypeReason(datatype, 2));
  }
  if (bitpix > 0 && bitpix !== bytesPerVoxel * 8) {
    throw new Error(`NIfTI-2 bitpix (${bitpix}) disagrees with datatype (${datatype}).`);
  }

  const ndimBig = dv.getBigInt64(16, le);
  const ndim = safeBigIntToNumber(ndimBig, "dim[0]", 2n, 7n);
  const intentCode = dv.getInt32(504, le);
  if (intentCode >= 3000 && intentCode <= 3099) {
    throw new Error(`CIFTI-2 files (intent_code=${intentCode}) are not volumetric images and cannot be shown in QC thumbnails.`);
  }

  const nxBig = dv.getBigInt64(24, le);
  const nyBig = dv.getBigInt64(32, le);
  const nzBig = ndim >= 3 ? dv.getBigInt64(40, le) : 1n;
  const ntBig = ndim >= 4 ? dv.getBigInt64(48, le) : 1n;
  if (nxBig === 1n && nyBig === 1n && nzBig === 1n && ndim >= 5) {
    throw new Error("CIFTI-2 / non-spatial 1×1×1 NIfTI-2 matrix files are not supported in QC thumbnails.");
  }
  const nx = safeBigIntToNumber(nxBig, "dim[1]", 1n, 4096n);
  const ny = safeBigIntToNumber(nyBig, "dim[2]", 1n, 4096n);
  const nz = safeBigIntToNumber(nzBig, "dim[3]", 1n, 4096n);
  const nt = safeBigIntToNumber(ntBig, "dim[4]", 1n, 1_000_000n);
  let totalVoxels = BigInt(nx) * BigInt(ny) * BigInt(nz) * BigInt(nt);
  for (let d = 5; d <= ndim; d++) {
    const dimBig = dv.getBigInt64(16 + d * 8, le);
    const dimVal = safeBigIntToNumber(dimBig <= 0n ? 1n : dimBig, `dim[${d}]`, 1n, 1_000_000n);
    totalVoxels *= BigInt(dimVal);
  }

  const frameBytesBig = BigInt(nx) * BigInt(ny) * BigInt(nz) * BigInt(bytesPerVoxel);
  if (frameBytesBig <= 0n || frameBytesBig > BigInt(MAX_FRAME0_BYTES)) {
    throw new Error(`NIfTI-2 frame 0 exceeds QC thumbnail memory cap (>128 MiB).`);
  }

  const voxOffsetBig = dv.getBigInt64(168, le);
  if (voxOffsetBig < 544n) {
    throw new Error(`Invalid NIfTI-2 single-file vox_offset (${voxOffsetBig.toString()} < 544).`);
  }
  const voxOffset = safeBigIntToNumber(
    voxOffsetBig,
    "vox_offset",
    544n,
    BigInt(544 + MAX_EXTENSION_BYTES),
  );
  const totalEndBig = voxOffsetBig + frameBytesBig;
  if (totalEndBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("NIfTI-2 voxel offset + frame size exceeds JS safe integer range.");
  }

  const qfac = dv.getFloat64(104, le);
  const rawPx = dv.getFloat64(112, le);
  const rawPy = dv.getFloat64(120, le);
  const rawPz = dv.getFloat64(128, le);
  const pixdimInvalid = (
    !Number.isFinite(rawPx) || rawPx <= 0
    || !Number.isFinite(rawPy) || rawPy <= 0
    || !Number.isFinite(rawPz) || rawPz <= 0
  );
  const px = Number.isFinite(rawPx) && rawPx !== 0 ? Math.abs(rawPx) : 1;
  const py = Number.isFinite(rawPy) && rawPy !== 0 ? Math.abs(rawPy) : 1;
  const pz = Number.isFinite(rawPz) && rawPz !== 0 ? Math.abs(rawPz) : 1;
  const spatialUnits = dv.getInt32(500, le) & 0x07;

  const rawSlope = dv.getFloat64(176, le);
  const rawInter = dv.getFloat64(184, le);
  const hasScale = Number.isFinite(rawSlope) && rawSlope !== 0;
  const slope = hasScale ? rawSlope : 1;
  const inter = hasScale && Number.isFinite(rawInter) ? rawInter : 0;

  const qformCode = dv.getInt32(344, le);
  const sformCode = dv.getInt32(348, le);
  const qfacInvalid = qformCode > 0 && (qfac !== 0 && qfac !== 1 && qfac !== -1);
  let sformMat: [number, number, number, number][] | undefined;
  if (sformCode > 0) {
    sformMat = [
      [dv.getFloat64(400, le), dv.getFloat64(408, le), dv.getFloat64(416, le), dv.getFloat64(424, le)],
      [dv.getFloat64(432, le), dv.getFloat64(440, le), dv.getFloat64(448, le), dv.getFloat64(456, le)],
      [dv.getFloat64(464, le), dv.getFloat64(472, le), dv.getFloat64(480, le), dv.getFloat64(488, le)],
    ];
  }
  let qformMat: [number, number, number, number][] | undefined;
  if (qformCode > 0 && !pixdimInvalid && !qfacInvalid) {
    const qb = dv.getFloat64(352, le);
    const qc = dv.getFloat64(360, le);
    const qd = dv.getFloat64(368, le);
    const qx = dv.getFloat64(376, le);
    const qy = dv.getFloat64(384, le);
    const qz = dv.getFloat64(392, le);
    const qNormSq = qb * qb + qc * qc + qd * qd;
    if ([qb, qc, qd, qx, qy, qz].every((v) => Number.isFinite(v)) && Number.isFinite(qNormSq) && qNormSq <= 1) {
      qformMat = qformAffine(qb, qc, qd, qx, qy, qz, qfac, px, py, pz);
    }
  }
  const sel = selectNiftiAffine({
    qformCode,
    sformCode,
    qform: qformMat,
    sform: sformMat,
    dims: [nx, ny, nz],
    spatialUnits,
    pixdim: [px, py, pz],
  });

  return {
    version: 2,
    headerSize: 540,
    littleEndian: le,
    nx,
    ny,
    nz,
    nt,
    ndim,
    totalVoxels,
    datatype,
    bitpix,
    bytesPerVoxel,
    voxOffset,
    pixdim: [px, py, pz],
    spatialUnits,
    slope,
    inter,
    qformCode,
    sformCode,
    affineSource: sel.affineSource,
    xformCode: sel.xformCode,
    qformSformDiscrepancy: sel.discrepancy,
    pixdimInvalid: pixdimInvalid || undefined,
    qfacInvalid: qfacInvalid || undefined,
    affine: sel.affine,
    rasMap: sel.rasMap,
  };
}

/** Backwards-compatible alias exporting NIfTI-1/2 header parsing. */
export const parseNifti1Header = parseNiftiHeader;

/**
 * Verifies that an overlay volume shares exact voxel grid dimensions, spatial units,
 * and voxel-to-world affine geometry with the base volume within tolerance (`1e-3`).
 */
export function checkOverlayGeometry(
  base: ParsedNiftiHeader,
  overlay: ParsedNiftiHeader,
  tolerance = AFFINE_TOLERANCE,
): { ok: true } | { ok: false; reason: string } {
  if (base.nx !== overlay.nx || base.ny !== overlay.ny || base.nz !== overlay.nz) {
    return {
      ok: false,
      reason: `Dimensions differ (${overlay.nx}×${overlay.ny}×${overlay.nz} vs ${base.nx}×${base.ny}×${base.nz}).`,
    };
  }
  if (base.spatialUnits !== overlay.spatialUnits) {
    return {
      ok: false,
      reason: `Spatial units differ (${overlay.spatialUnits} vs ${base.spatialUnits}).`,
    };
  }
  if (!base.affine || !overlay.affine) {
    return {
      ok: false,
      reason: "Overlay rejected because base or overlay volume has no sform/qform voxel-to-world affine.",
    };
  }
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      const diff = Math.abs(base.affine[r][c] - overlay.affine[r][c]);
      if (!Number.isFinite(diff) || diff > tolerance) {
        return {
          ok: false,
          reason: `Voxel-to-world affine mismatch at (${r},${c}) (diff=${diff.toFixed(4)} > ${tolerance}).`,
        };
      }
    }
  }
  return { ok: true };
}

/** Infers the overlay mask threshold rule from BIDS/Neurodesk filename conventions. */
export function classifyOverlayRule(path: string): OverlayRule {
  const lower = path.toLowerCase();
  if (/_probseg\.nii(?:\.gz)?$/.test(lower)) return "probseg";
  if (/_dseg\.nii(?:\.gz)?$/.test(lower)) return "dseg";
  return "mask";
}

export interface NiftiRangeReader {
  readRange(path: string, offset: number, length: number): Promise<Uint8Array>;
}

export function readVoxel(dv: DataView, byteOffset: number, datatype: number, le: boolean): number {
  switch (datatype) {
    case 2: return dv.getUint8(byteOffset);
    case 256: return dv.getInt8(byteOffset);
    case 4: return dv.getInt16(byteOffset, le);
    case 512: return dv.getUint16(byteOffset, le);
    case 8: return dv.getInt32(byteOffset, le);
    case 768: return dv.getUint32(byteOffset, le);
    case 16: return dv.getFloat32(byteOffset, le);
    case 64: return dv.getFloat64(byteOffset, le);
    default: return 0;
  }
}

export async function computeContentFingerprint(
  fileSize: number,
  headerBytes: Uint8Array,
  frameBytes: Uint8Array,
): Promise<string> {
  // Deterministic content fingerprint over file size + NIfTI header (348 bytes for NIfTI-1,
  // 540 bytes for NIfTI-2) + frame 0 bytes. Preserves exact NIfTI-1 fingerprints!
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    const combined = new Uint8Array(8 + headerBytes.byteLength + frameBytes.byteLength);
    const dv = new DataView(combined.buffer);
    dv.setFloat64(0, fileSize, true);
    combined.set(headerBytes, 8);
    combined.set(frameBytes, 8 + headerBytes.byteLength);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", combined));
    let hex = "";
    for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, "0");
    return `sha256:${hex}`;
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const mix = (bytes: Uint8Array) => {
    for (let i = 0; i < bytes.byteLength; i++) {
      h1 = Math.imul(h1 ^ bytes[i], 0x01000193);
      h2 = Math.imul(h2 ^ bytes[i], 0x85ebca6b);
    }
  };
  mix(headerBytes);
  mix(frameBytes);
  return `fnv:${fileSize}:${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export async function readBoundedFrame0(
  bridge: NiftiRangeReader,
  path: string,
  fileSize: number,
  isCancelled: () => boolean,
): Promise<{ header: ParsedNiftiHeader; headerBytes: Uint8Array; frameBytes: Uint8Array }> {
  const headProbe = await bridge.readRange(path, 0, Math.min(544, fileSize));
  if (isCancelled()) throw new Error("Cancelled");
  const isGzip = headProbe.byteLength >= 2 && headProbe[0] === 0x1f && headProbe[1] === 0x8b;

  if (!isGzip) {
    const header = parseNiftiHeader(headProbe);
    const need = header.nx * header.ny * header.nz * header.bytesPerVoxel;
    if (header.voxOffset + need > fileSize) {
      throw new Error(`Truncated NIfTI-${header.version} volume (need ${header.voxOffset + need} bytes, got ${fileSize}).`);
    }
    const frameBytes = await bridge.readRange(path, header.voxOffset, need);
    if (isCancelled()) throw new Error("Cancelled");
    if (frameBytes.byteLength < need) {
      throw new Error(`Truncated NIfTI-${header.version} voxel payload.`);
    }
    return { header, headerBytes: headProbe.subarray(0, header.headerSize), frameBytes };
  }

  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  let stopFeeding = false;
  let feedError: unknown;
  const feedTask = (async () => {
    try {
      for (let off = 0; off < fileSize && !stopFeeding && !isCancelled(); off += GZIP_CHUNK_BYTES) {
        const chunk = await bridge.readRange(path, off, Math.min(GZIP_CHUNK_BYTES, fileSize - off));
        if (stopFeeding || isCancelled()) break;
        if (!chunk.byteLength) break;
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        await writer.write(copy);
      }
      if (!stopFeeding && !isCancelled()) {
        await writer.close();
      } else {
        await writer.abort().catch(() => {});
      }
    } catch (err) {
      if (!stopFeeding) feedError = err;
      await writer.abort().catch(() => {});
    } finally {
      writer.releaseLock();
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;
  let expectedHeaderSize: 348 | 540 | undefined;
  let header: ParsedNiftiHeader | undefined;
  let headerBytes: Uint8Array | undefined;
  const hardCap = MAX_FRAME0_BYTES + MAX_EXTENSION_BYTES + 4096;
  let targetBytes = hardCap;

  const copyPrefix = (len: number): Uint8Array => {
    const buf = new Uint8Array(len);
    let pos = 0;
    for (const c of chunks) {
      const take = Math.min(len - pos, c.byteLength);
      buf.set(c.subarray(0, take), pos);
      pos += take;
      if (pos >= len) break;
    }
    return buf;
  };

  try {
    for (;;) {
      if (isCancelled()) {
        stopFeeding = true;
        throw new Error("Cancelled");
      }
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;

      if (!expectedHeaderSize && total >= 4) {
        const sniff = sniffNiftiHeaderFormat(copyPrefix(4));
        expectedHeaderSize = sniff.headerSize;
      }

      if (!header && expectedHeaderSize && total >= expectedHeaderSize) {
        const hdrBuf = copyPrefix(expectedHeaderSize);
        headerBytes = hdrBuf;
        header = parseNiftiHeader(hdrBuf);
        targetBytes = header.voxOffset + header.nx * header.ny * header.nz * header.bytesPerVoxel;
        if (targetBytes > hardCap) {
          stopFeeding = true;
          await reader.cancel().catch(() => {});
          throw new Error("Decompressed NIfTI prefix + frame 0 exceeds memory cap.");
        }
      }

      if (total >= targetBytes) {
        stopFeeding = true;
        await reader.cancel().catch(() => {});
        break;
      }
      if (total > hardCap) {
        stopFeeding = true;
        await reader.cancel().catch(() => {});
        throw new Error("Decompressed NIfTI volume exceeded QC thumbnail cap.");
      }
    }
  } finally {
    stopFeeding = true;
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await feedTask.catch(() => {});
  }

  if (feedError) throw feedError;
  if (!header || !headerBytes) throw new Error("Gzipped NIfTI file ended before its header.");
  const need = header.nx * header.ny * header.nz * header.bytesPerVoxel;
  if (total < header.voxOffset + need) {
    throw new Error(`Truncated compressed NIfTI-${header.version} volume.`);
  }

  const frameBytes = new Uint8Array(need);
  let srcOff = 0;
  const wantStart = header.voxOffset;
  const wantEnd = wantStart + need;
  for (const c of chunks) {
    const cEnd = srcOff + c.byteLength;
    if (cEnd > wantStart && srcOff < wantEnd) {
      const sliceStart = Math.max(0, wantStart - srcOff);
      const sliceEnd = Math.min(c.byteLength, wantEnd - srcOff);
      const dstOff = Math.max(0, srcOff - wantStart);
      frameBytes.set(c.subarray(sliceStart, sliceEnd), dstOff);
    }
    srcOff = cEnd;
    if (srcOff >= wantEnd) break;
  }
  return { header, headerBytes, frameBytes };
}

export const STREAM_4D_MAX_SAMPLES = 60_000_000;
const MAX_VERIFY_4D_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Streams a NIfTI-1/2 volume (uncompressed `.nii` or gzip `.nii.gz`) frame by frame,
 * decoding each 3D frame into a single reusable `Float64Array(nVox3D)` with `scl_slope`/`scl_inter`
 * applied so peak memory stays `O(nVox3D)` regardless of the number of 4D frames.
 *
 * - Enforces `nx * ny * nz * nt <= maxSamples` immediately after parsing the header
 *   (unless `validateOnly` is set, e.g. for DWI payload verification which does not accumulate
 *   per-voxel temporal stats and only checks byte length + gzip EOF CRC32/ISIZE integrity).
 * - Always drains gzip streams to EOF after the last declared frame so truncated/missing-trailer
 *   `.nii.gz` files are rejected by `DecompressionStream("gzip")`.
 */
export async function streamNiftiFrames(
  bridge: NiftiRangeReader,
  path: string,
  fileSize: number,
  opts: { maxSamples?: number; validateOnly?: boolean; isCancelled: () => boolean },
  onFrame: (frameIndex: number, scaledVoxels: Float64Array, header: ParsedNiftiHeader) => void,
): Promise<{ header: ParsedNiftiHeader; framesRead: number }> {
  const validateOnly = Boolean(opts.validateOnly);
  const maxSamples = opts.maxSamples ?? (validateOnly ? Number.POSITIVE_INFINITY : STREAM_4D_MAX_SAMPLES);
  const isCancelled = opts.isCancelled;
  const headProbe = await bridge.readRange(path, 0, Math.min(544, fileSize));
  if (isCancelled()) throw new Error("Cancelled");
  const isGzip = headProbe.byteLength >= 2 && headProbe[0] === 0x1f && headProbe[1] === 0x8b;

  const decodeFrameInto = (
    header: ParsedNiftiHeader,
    rawFrame: Uint8Array,
    dst: Float64Array,
  ): void => {
    const dv = new DataView(rawFrame.buffer, rawFrame.byteOffset, rawFrame.byteLength);
    const nVox3D = header.nx * header.ny * header.nz;
    const { bytesPerVoxel, datatype, littleEndian, slope, inter } = header;
    for (let v = 0; v < nVox3D; v++) {
      const raw = readVoxel(dv, v * bytesPerVoxel, datatype, littleEndian);
      dst[v] = Number.isFinite(raw) ? raw * slope + inter : Number.NaN;
    }
  };

  if (!isGzip) {
    const header = parseNiftiHeader(headProbe);
    const nVox3D = header.nx * header.ny * header.nz;
    const totalSamples = nVox3D * header.nt;
    if (totalSamples > maxSamples) {
      throw Object.assign(
        new Error(
          `4D volume has ${totalSamples.toLocaleString()} samples, exceeding streaming QC cap (${maxSamples.toLocaleString()}).`,
        ),
        { code: "SAMPLE_CAP" },
      );
    }
    const frameBytes = nVox3D * header.bytesPerVoxel;
    const neededTotalBytes = header.voxOffset + frameBytes * header.nt;
    if (fileSize < neededTotalBytes) {
      const availFrames = Math.floor(Math.max(0, fileSize - header.voxOffset) / frameBytes);
      throw new Error(
        `Truncated 4D NIfTI-${header.version} volume (expected ${header.nt} frames, file only holds ${availFrames}).`,
      );
    }
    if (validateOnly) {
      return { header, framesRead: header.nt };
    }
    const scaled = new Float64Array(nVox3D);
    let framesRead = 0;
    for (let t = 0; t < header.nt; t++) {
      if (isCancelled()) throw new Error("Cancelled");
      const raw = await bridge.readRange(path, header.voxOffset + t * frameBytes, frameBytes);
      if (isCancelled()) throw new Error("Cancelled");
      if (raw.byteLength < frameBytes) {
        throw new Error(
          `Truncated 4D NIfTI-${header.version} frame ${t} (expected ${frameBytes} bytes, got ${raw.byteLength}).`,
        );
      }
      decodeFrameInto(header, raw, scaled);
      onFrame(t, scaled, header);
      framesRead++;
      if ((t + 1) % 8 === 0) {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    }
    return { header, framesRead };
  }

  // Streaming gzip decompression: hold at most one 3D frame buffer (or zero buffers in validateOnly mode)
  // and drain to EOF so DecompressionStream validates the 8-byte gzip CRC32/ISIZE trailer.
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  let stopFeeding = false;
  let feedError: unknown;
  const feedTask = (async () => {
    try {
      for (let off = 0; off < fileSize && !stopFeeding && !isCancelled(); off += GZIP_CHUNK_BYTES) {
        const chunk = await bridge.readRange(path, off, Math.min(GZIP_CHUNK_BYTES, fileSize - off));
        if (stopFeeding || isCancelled()) break;
        if (!chunk.byteLength) break;
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        await writer.write(copy);
      }
      if (!stopFeeding && !isCancelled()) {
        await writer.close();
      } else {
        await writer.abort().catch(() => {});
      }
    } catch (err) {
      if (!stopFeeding) feedError = err;
      await writer.abort().catch(() => {});
    } finally {
      writer.releaseLock();
    }
  })();

  const hdrPrefixChunks: Uint8Array[] = [];
  let hdrPrefixTotal = 0;
  let expectedHeaderSize: 348 | 540 | undefined;
  let header: ParsedNiftiHeader | undefined;
  let streamOffset = 0;
  let frameBytes = 0;
  let expectedEndBytes = 0;
  let maxAllowedStreamBytes = MAX_VERIFY_4D_UNCOMPRESSED_BYTES;
  let frameBuf: Uint8Array | undefined;
  let scaledBuf: Float64Array | undefined;
  let framePos = 0;
  let framesRead = 0;

  const copyHdrPrefix = (len: number): Uint8Array => {
    const out = new Uint8Array(len);
    let pos = 0;
    for (const c of hdrPrefixChunks) {
      const take = Math.min(len - pos, c.byteLength);
      out.set(c.subarray(0, take), pos);
      pos += take;
      if (pos >= len) break;
    }
    return out;
  };

  try {
    for (;;) {
      if (isCancelled()) {
        stopFeeding = true;
        throw new Error("Cancelled");
      }
      const { done, value } = await reader.read();
      if (done) break;
      const chunkStart = streamOffset;
      streamOffset += value.byteLength;

      if (!header) {
        hdrPrefixChunks.push(value);
        hdrPrefixTotal += value.byteLength;
        if (!expectedHeaderSize && hdrPrefixTotal >= 4) {
          expectedHeaderSize = sniffNiftiHeaderFormat(copyHdrPrefix(4)).headerSize;
        }
        if (expectedHeaderSize && hdrPrefixTotal >= expectedHeaderSize) {
          header = parseNiftiHeader(copyHdrPrefix(expectedHeaderSize));
          const nVox3D = header.nx * header.ny * header.nz;
          const totalSamples = nVox3D * header.nt;
          if (totalSamples > maxSamples) {
            stopFeeding = true;
            await reader.cancel().catch(() => {});
            throw Object.assign(
              new Error(
                `4D volume has ${totalSamples.toLocaleString()} samples, exceeding streaming QC cap (${maxSamples.toLocaleString()}).`,
              ),
              { code: "SAMPLE_CAP" },
            );
          }
          frameBytes = nVox3D * header.bytesPerVoxel;
          expectedEndBytes = header.voxOffset + frameBytes * header.nt;
          if (expectedEndBytes > MAX_VERIFY_4D_UNCOMPRESSED_BYTES) {
            stopFeeding = true;
            await reader.cancel().catch(() => {});
            throw Object.assign(
              new Error(
                `4D uncompressed volume size (${expectedEndBytes.toLocaleString()} bytes) exceeds streaming cap.`,
              ),
              { code: "SIZE_CAP" },
            );
          }
          maxAllowedStreamBytes = expectedEndBytes + 64 * 1024;
          if (!validateOnly) {
            frameBuf = new Uint8Array(frameBytes);
            scaledBuf = new Float64Array(nVox3D);

            // Drain any voxel bytes already buffered beyond header.voxOffset
            let pos = 0;
            for (const c of hdrPrefixChunks) {
              const cEnd = pos + c.byteLength;
              if (cEnd > header.voxOffset) {
                let idx = Math.max(0, header.voxOffset - pos);
                while (idx < c.byteLength && framesRead < header.nt) {
                  const take = Math.min(frameBytes - framePos, c.byteLength - idx);
                  frameBuf.set(c.subarray(idx, idx + take), framePos);
                  framePos += take;
                  idx += take;
                  if (framePos === frameBytes) {
                    decodeFrameInto(header, frameBuf, scaledBuf);
                    onFrame(framesRead, scaledBuf, header);
                    framesRead++;
                    framePos = 0;
                  }
                }
              }
              pos = cEnd;
            }
          }
          hdrPrefixChunks.length = 0;
        }
        if (streamOffset > maxAllowedStreamBytes) {
          stopFeeding = true;
          await reader.cancel().catch(() => {});
          throw new Error("Decompressed 4D NIfTI stream exceeded expected payload size.");
        }
        continue;
      }

      if (streamOffset > maxAllowedStreamBytes) {
        stopFeeding = true;
        await reader.cancel().catch(() => {});
        throw new Error("Decompressed 4D NIfTI stream exceeded expected payload size.");
      }
      if (validateOnly || !frameBuf || !scaledBuf) continue;
      if (streamOffset <= header.voxOffset || framesRead >= header.nt) continue;
      let idx = Math.max(0, header.voxOffset - chunkStart);
      while (idx < value.byteLength && framesRead < header.nt) {
        const take = Math.min(frameBytes - framePos, value.byteLength - idx);
        frameBuf.set(value.subarray(idx, idx + take), framePos);
        framePos += take;
        idx += take;
        if (framePos === frameBytes) {
          decodeFrameInto(header, frameBuf, scaledBuf);
          onFrame(framesRead, scaledBuf, header);
          framesRead++;
          framePos = 0;
        }
      }
    }
  } finally {
    stopFeeding = true;
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await feedTask.catch(() => {});
  }

  if (feedError) throw feedError;
  if (!header) throw new Error("Gzipped NIfTI file ended before its header.");
  if (validateOnly) {
    const availFrames = frameBytes > 0 ? Math.min(header.nt, Math.floor(Math.max(0, streamOffset - header.voxOffset) / frameBytes)) : 0;
    if (availFrames < header.nt) {
      throw new Error(
        `Truncated compressed 4D NIfTI-${header.version} volume (expected ${header.nt} frames, read ${availFrames}).`,
      );
    }
    return { header, framesRead: availFrames };
  }
  if (framesRead < header.nt) {
    throw new Error(
      `Truncated compressed 4D NIfTI-${header.version} volume (expected ${header.nt} frames, read ${framesRead}).`,
    );
  }
  return { header, framesRead };
}

function renderOrthogonalMosaic(
  header: ParsedNiftiHeader,
  frameBytes: Uint8Array,
  fingerprint: string,
  overlay?: {
    path: string;
    header: ParsedNiftiHeader;
    frameBytes: Uint8Array;
    fingerprint: string;
    rule: OverlayRule;
  },
  overlayError?: string,
): NiftiMosaicResult {
  const { nx, ny, nz, nt, datatype, bytesPerVoxel, littleEndian, slope, inter, pixdim, rasMap } = header;
  const dv = new DataView(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength);
  const ovDv = overlay
    ? new DataView(overlay.frameBytes.buffer, overlay.frameBytes.byteOffset, overlay.frameBytes.byteLength)
    : undefined;
  const dimsArr: [number, number, number] = [nx, ny, nz];
  const strides: [number, number, number] = [1, nx, nx * ny];

  const axes: [{ axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }] =
    rasMap ?? [{ axis: 0, sign: 1 }, { axis: 1, sign: 1 }, { axis: 2, sign: 1 }];
  const oriented = Boolean(rasMap);

  const linearIndexAt = (r: number, a: number, s: number): number => {
    const idx = [0, 0, 0];
    const coords = [r, a, s];
    for (let k = 0; k < 3; k++) {
      const { axis, sign } = axes[k];
      const len = dimsArr[axis];
      idx[axis] = sign === 1 ? coords[k] : (len - 1 - coords[k]);
    }
    return idx[0] * strides[0] + idx[1] * strides[1] + idx[2] * strides[2];
  };

  const sampleAt = (r: number, a: number, s: number): number => {
    const linear = linearIndexAt(r, a, s);
    const raw = readVoxel(dv, linear * bytesPerVoxel, datatype, littleEndian);
    return raw * slope + inter;
  };

  const sampleOverlayLabelAt = (r: number, a: number, s: number): number => {
    if (!overlay || !ovDv) return 0;
    const linear = linearIndexAt(r, a, s);
    const oh = overlay.header;
    const raw = readVoxel(ovDv, linear * oh.bytesPerVoxel, oh.datatype, oh.littleEndian);
    const val = raw * oh.slope + oh.inter;
    if (!Number.isFinite(val)) return 0;
    if (overlay.rule === "probseg") return val >= 0.5 ? 1 : 0;
    if (overlay.rule === "dseg") {
      const lbl = Math.round(val);
      return lbl > 0 ? lbl : 0;
    }
    return val > 0 ? 1 : 0;
  };

  const nr = dimsArr[axes[0].axis];
  const na = dimsArr[axes[1].axis];
  const ns = dimsArr[axes[2].axis];
  const pr = pixdim[axes[0].axis];
  const pa = pixdim[axes[1].axis];
  const ps = pixdim[axes[2].axis];

  const midR = Math.floor(nr / 2);
  const midA = Math.floor(na / 2);
  const midS = Math.floor(ns / 2);

  const extractPlane = (
    label: string,
    w: number,
    h: number,
    aspectW: number,
    aspectH: number,
    edges: NiftiSliceEdges | undefined,
    coords: (x: number, y: number) => [number, number, number],
  ) => {
    const vals = new Float32Array(w * h);
    const overlayLabels = overlay ? new Int32Array(w * h) : undefined;
    for (let y = 0; y < h; y++) {
      const vy = h - 1 - y;
      for (let x = 0; x < w; x++) {
        const [r, a, s] = coords(x, vy);
        const off = y * w + x;
        vals[off] = sampleAt(r, a, s);
        if (overlayLabels) overlayLabels[off] = sampleOverlayLabelAt(r, a, s);
      }
    }
    return { label, w, h, aspectW, aspectH, edges, vals, overlayLabels };
  };

  const pAxial = extractPlane(
    oriented ? "Axial (R→L)" : "I–J (unoriented)",
    nr, na, nr * pr, na * pa,
    oriented ? { left: "R", right: "L", top: "A", bottom: "P" } : undefined,
    (x, y) => [oriented ? nr - 1 - x : x, y, midS],
  );
  const pCoronal = extractPlane(
    oriented ? "Coronal (R→L)" : "I–K (unoriented)",
    nr, ns, nr * pr, ns * ps,
    oriented ? { left: "R", right: "L", top: "S", bottom: "I" } : undefined,
    (x, y) => [oriented ? nr - 1 - x : x, midA, y],
  );
  const pSagittal = extractPlane(
    oriented ? "Sagittal (A→P)" : "J–K (unoriented)",
    na, ns, na * pa, ns * ps,
    oriented ? { left: "A", right: "P", top: "S", bottom: "I" } : undefined,
    (x, y) => [midR, oriented ? na - 1 - x : x, y],
  );

  const nonzero: number[] = [];
  const allFinite: number[] = [];
  for (const p of [pAxial, pCoronal, pSagittal]) {
    for (let i = 0; i < p.vals.length; i++) {
      const v = p.vals[i];
      if (!Number.isFinite(v)) continue;
      allFinite.push(v);
      if (v !== 0) nonzero.push(v);
    }
  }
  const pool = nonzero.length >= 16 ? nonzero : allFinite;
  let windowMin = 0;
  let windowMax = 1;
  if (pool.length > 0) {
    pool.sort((a, b) => a - b);
    windowMin = pool[Math.floor((pool.length - 1) * 0.02)];
    windowMax = pool[Math.floor((pool.length - 1) * 0.98)];
    if (windowMax <= windowMin) {
      windowMin = pool[0];
      windowMax = pool[pool.length - 1];
    }
  }

  const toRgba = (p: ReturnType<typeof extractPlane>): NiftiSlicePlane => {
    const rgba = new Uint8ClampedArray(p.w * p.h * 4);
    const span = windowMax - windowMin;
    for (let i = 0; i < p.vals.length; i++) {
      const v = p.vals[i];
      let g = 0;
      if (Number.isFinite(v)) {
        if (span > 0) {
          const norm = Math.max(0, Math.min(1, (v - windowMin) / span));
          g = Math.round(norm * 255);
        } else {
          g = v === 0 ? 0 : 128;
        }
      }
      const off = i * 4;
      rgba[off] = g;
      rgba[off + 1] = g;
      rgba[off + 2] = g;
      rgba[off + 3] = 255;
    }
    return {
      label: p.label,
      width: p.w,
      height: p.h,
      aspectW: p.aspectW,
      aspectH: p.aspectH,
      rgba,
      edges: p.edges,
      overlayLabels: p.overlayLabels,
    };
  };

  return {
    version: header.version,
    dims: [nx, ny, nz],
    frames: nt,
    voxelMm: pixdim,
    spatialUnits: header.spatialUnits,
    oriented,
    affine: header.affine,
    windowMin,
    windowMax,
    fingerprint,
    overlayPath: overlay?.path,
    overlayFingerprint: overlay?.fingerprint,
    overlayRule: overlay?.rule,
    overlayError,
    planes: [toRgba(pAxial), toRgba(pCoronal), toRgba(pSagittal)],
  };
}

export async function renderNiftiMosaicFromWorkspace(
  bridge: NeurodeskBridge,
  path: string,
  fileSize: number,
  isCancelled: () => boolean,
  overlaySpec?: { path: string; size: number },
): Promise<NiftiMosaicResult> {
  const { header, headerBytes, frameBytes } = await readBoundedFrame0(bridge, path, fileSize, isCancelled);
  if (isCancelled()) throw new Error("Cancelled");
  const fingerprint = await computeContentFingerprint(fileSize, headerBytes, frameBytes);
  if (isCancelled()) throw new Error("Cancelled");

  let verifiedOverlay:
    | {
        path: string;
        header: ParsedNiftiHeader;
        frameBytes: Uint8Array;
        fingerprint: string;
        rule: OverlayRule;
      }
    | undefined;
  let overlayError: string | undefined;

  if (overlaySpec) {
    try {
      const ov = await readBoundedFrame0(bridge, overlaySpec.path, overlaySpec.size, isCancelled);
      if (isCancelled()) throw new Error("Cancelled");
      const geom = checkOverlayGeometry(header, ov.header);
      if (!geom.ok) {
        overlayError = geom.reason;
      } else {
        const ovFp = await computeContentFingerprint(overlaySpec.size, ov.headerBytes, ov.frameBytes);
        if (isCancelled()) throw new Error("Cancelled");
        verifiedOverlay = {
          path: overlaySpec.path,
          header: ov.header,
          frameBytes: ov.frameBytes,
          fingerprint: ovFp,
          rule: classifyOverlayRule(overlaySpec.path),
        };
      }
    } catch (err) {
      if (isCancelled()) throw err;
      overlayError = err instanceof Error ? err.message : String(err);
    }
  }

  return renderOrthogonalMosaic(header, frameBytes, fingerprint, verifiedOverlay, overlayError);
}

export interface PairComparisonResult {
  pathA: string;
  pathB: string;
  mosaicA: NiftiMosaicResult;
  mosaicB: NiftiMosaicResult;
  geometryMatched: boolean;
  mismatchReason?: string;
  /** Signed scaled-voxel `B - A` planes rendered on a symmetric blue-black-red scale (undefined when geometry mismatches). */
  diffPlanes?: [NiftiSlicePlane, NiftiSlicePlane, NiftiSlicePlane];
  diffScaleMax?: number;
  maxAbsDiff?: number;
  meanAbsDiff?: number;
}

/**
 * Renders an explicit before/after side-by-side comparison of two NIfTI-1/2 volumes.
 * - When `checkOverlayGeometry(A, B)` passes: uses a shared A/B intensity window AND computes
 *   signed `B - A` on raw scaled voxel intensities BEFORE windowing/quantization.
 * - When geometry mismatches or is unoriented: renders labeled A and B independently with a
 *   mismatch reason and disables voxel subtraction (`diffPlanes = undefined`).
 */
export async function renderPairComparisonFromWorkspace(
  bridge: NeurodeskBridge,
  pathA: string,
  sizeA: number,
  pathB: string,
  sizeB: number,
  isCancelled: () => boolean,
): Promise<PairComparisonResult> {
  const [volA, volB] = await Promise.all([
    readBoundedFrame0(bridge, pathA, sizeA, isCancelled),
    readBoundedFrame0(bridge, pathB, sizeB, isCancelled),
  ]);
  if (isCancelled()) throw new Error("Cancelled");
  const [fpA, fpB] = await Promise.all([
    computeContentFingerprint(sizeA, volA.headerBytes, volA.frameBytes),
    computeContentFingerprint(sizeB, volB.headerBytes, volB.frameBytes),
  ]);
  if (isCancelled()) throw new Error("Cancelled");

  const geom = checkOverlayGeometry(volA.header, volB.header);
  if (!geom.ok) {
    return {
      pathA,
      pathB,
      mosaicA: renderOrthogonalMosaic(volA.header, volA.frameBytes, fpA),
      mosaicB: renderOrthogonalMosaic(volB.header, volB.frameBytes, fpB),
      geometryMatched: false,
      mismatchReason: geom.reason,
    };
  }

  // Exact matched geometry: extract raw scaled intensities for A and B on identical RAS planes.
  const h = volA.header;
  const { nx, ny, nz, pixdim, rasMap } = h;
  const dims = [nx, ny, nz];
  const oriented = Boolean(rasMap);
  const mapR = rasMap ? rasMap[0] : { axis: 0, sign: 1 as const };
  const mapA = rasMap ? rasMap[1] : { axis: 1, sign: 1 as const };
  const mapS = rasMap ? rasMap[2] : { axis: 2, sign: 1 as const };
  const nr = dims[mapR.axis];
  const na = dims[mapA.axis];
  const ns = dims[mapS.axis];
  const pr = pixdim[mapR.axis];
  const pa = pixdim[mapA.axis];
  const ps = pixdim[mapS.axis];
  const midR = Math.floor(nr / 2);
  const midA = Math.floor(na / 2);
  const midS = Math.floor(ns / 2);

  const dvA = new DataView(volA.frameBytes.buffer, volA.frameBytes.byteOffset, volA.frameBytes.byteLength);
  const dvB = new DataView(volB.frameBytes.buffer, volB.frameBytes.byteOffset, volB.frameBytes.byteLength);

  const samplePair = (r: number, a: number, s: number): [number, number] => {
    const ijk = [0, 0, 0];
    ijk[mapR.axis] = mapR.sign > 0 ? r : nr - 1 - r;
    ijk[mapA.axis] = mapA.sign > 0 ? a : na - 1 - a;
    ijk[mapS.axis] = mapS.sign > 0 ? s : ns - 1 - s;
    const idx = ijk[0] + nx * (ijk[1] + ny * ijk[2]);
    const va = readVoxel(dvA, idx * volA.header.bytesPerVoxel, volA.header.datatype, volA.header.littleEndian) * volA.header.slope + volA.header.inter;
    const vb = readVoxel(dvB, idx * volB.header.bytesPerVoxel, volB.header.datatype, volB.header.littleEndian) * volB.header.slope + volB.header.inter;
    return [va, vb];
  };

  const extractRawPlane = (
    label: string,
    w: number,
    ht: number,
    aspectW: number,
    aspectH: number,
    edges: NiftiSliceEdges | undefined,
    coords: (x: number, y: number) => [number, number, number],
  ) => {
    const valsA = new Float32Array(w * ht);
    const valsB = new Float32Array(w * ht);
    const valsDiff = new Float32Array(w * ht);
    for (let y = 0; y < ht; y++) {
      const vy = ht - 1 - y;
      for (let x = 0; x < w; x++) {
        const [r, a, s] = coords(x, vy);
        const [va, vb] = samplePair(r, a, s);
        const off = y * w + x;
        valsA[off] = va;
        valsB[off] = vb;
        valsDiff[off] = vb - va;
      }
    }
    return { label, w, h: ht, aspectW, aspectH, edges, valsA, valsB, valsDiff };
  };

  const rawPlanes = [
    extractRawPlane(
      oriented ? "Axial (R→L)" : "I–J (unoriented)",
      nr, na, nr * pr, na * pa,
      oriented ? { left: "R", right: "L", top: "A", bottom: "P" } : undefined,
      (x, y) => [oriented ? nr - 1 - x : x, y, midS],
    ),
    extractRawPlane(
      oriented ? "Coronal (R→L)" : "I–K (unoriented)",
      nr, ns, nr * pr, ns * ps,
      oriented ? { left: "R", right: "L", top: "S", bottom: "I" } : undefined,
      (x, y) => [oriented ? nr - 1 - x : x, midA, y],
    ),
    extractRawPlane(
      oriented ? "Sagittal (A→P)" : "J–K (unoriented)",
      na, ns, na * pa, ns * ps,
      oriented ? { left: "A", right: "P", top: "S", bottom: "I" } : undefined,
      (x, y) => [midR, oriented ? na - 1 - x : x, y],
    ),
  ] as const;

  // Common A/B intensity window + signed B - A scale.
  const abPool: number[] = [];
  const diffAbsPool: number[] = [];
  let maxAbsDiff = 0;
  let sumAbsDiff = 0;
  let finiteDiffCount = 0;
  for (const p of rawPlanes) {
    for (let i = 0; i < p.valsA.length; i++) {
      const va = p.valsA[i];
      const vb = p.valsB[i];
      if (Number.isFinite(va) && va !== 0) abPool.push(va);
      if (Number.isFinite(vb) && vb !== 0) abPool.push(vb);
      const d = p.valsDiff[i];
      if (Number.isFinite(d)) {
        const ad = Math.abs(d);
        if (ad > maxAbsDiff) maxAbsDiff = ad;
        sumAbsDiff += ad;
        finiteDiffCount++;
        if (ad > 0) diffAbsPool.push(ad);
      }
    }
  }
  let commonMin = 0;
  let commonMax = 1;
  if (abPool.length > 0) {
    abPool.sort((a, b) => a - b);
    commonMin = abPool[Math.floor((abPool.length - 1) * 0.02)];
    commonMax = abPool[Math.floor((abPool.length - 1) * 0.98)];
    if (commonMax <= commonMin) {
      commonMin = abPool[0];
      commonMax = abPool[abPool.length - 1];
    }
  }
  let diffScaleMax = maxAbsDiff;
  if (diffAbsPool.length > 16) {
    diffAbsPool.sort((a, b) => a - b);
    const p98 = diffAbsPool[Math.floor((diffAbsPool.length - 1) * 0.98)];
    if (p98 > 0) diffScaleMax = p98;
  }
  const meanAbsDiff = finiteDiffCount > 0 ? sumAbsDiff / finiteDiffCount : 0;

  const makeGray = (p: (typeof rawPlanes)[number], vals: Float32Array): NiftiSlicePlane => {
    const rgba = new Uint8ClampedArray(p.w * p.h * 4);
    const span = commonMax - commonMin;
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      let g = 0;
      if (Number.isFinite(v)) {
        g = span > 0 ? Math.round(Math.max(0, Math.min(1, (v - commonMin) / span)) * 255) : (v === 0 ? 0 : 128);
      }
      const off = i * 4;
      rgba[off] = g; rgba[off + 1] = g; rgba[off + 2] = g; rgba[off + 3] = 255;
    }
    return { label: p.label, width: p.w, height: p.h, aspectW: p.aspectW, aspectH: p.aspectH, rgba, edges: p.edges };
  };

  // Diverging blue (B < A) — black (0) — red/orange (B > A) colormap on raw scaled B - A.
  const makeDiff = (p: (typeof rawPlanes)[number]): NiftiSlicePlane => {
    const rgba = new Uint8ClampedArray(p.w * p.h * 4);
    const scale = diffScaleMax > 0 ? diffScaleMax : 1;
    for (let i = 0; i < p.valsDiff.length; i++) {
      const d = p.valsDiff[i];
      const off = i * 4;
      if (!Number.isFinite(d) || d === 0) {
        rgba[off] = 12; rgba[off + 1] = 14; rgba[off + 2] = 18; rgba[off + 3] = 255;
      } else if (d > 0) {
        const t = Math.min(1, d / scale);
        rgba[off] = Math.round(32 + t * 223);
        rgba[off + 1] = Math.round(16 + t * 110);
        rgba[off + 2] = Math.round(18 + t * 24);
        rgba[off + 3] = 255;
      } else {
        const t = Math.min(1, -d / scale);
        rgba[off] = Math.round(16 + t * 38);
        rgba[off + 1] = Math.round(28 + t * 156);
        rgba[off + 2] = Math.round(48 + t * 207);
        rgba[off + 3] = 255;
      }
    }
    return { label: p.label, width: p.w, height: p.h, aspectW: p.aspectW, aspectH: p.aspectH, rgba, edges: p.edges };
  };

  const planesA: [NiftiSlicePlane, NiftiSlicePlane, NiftiSlicePlane] = [
    makeGray(rawPlanes[0], rawPlanes[0].valsA),
    makeGray(rawPlanes[1], rawPlanes[1].valsA),
    makeGray(rawPlanes[2], rawPlanes[2].valsA),
  ];
  const planesB: [NiftiSlicePlane, NiftiSlicePlane, NiftiSlicePlane] = [
    makeGray(rawPlanes[0], rawPlanes[0].valsB),
    makeGray(rawPlanes[1], rawPlanes[1].valsB),
    makeGray(rawPlanes[2], rawPlanes[2].valsB),
  ];
  const diffPlanes: [NiftiSlicePlane, NiftiSlicePlane, NiftiSlicePlane] = [
    makeDiff(rawPlanes[0]),
    makeDiff(rawPlanes[1]),
    makeDiff(rawPlanes[2]),
  ];

  const mosaicA: NiftiMosaicResult = {
    version: volA.header.version,
    dims: [nx, ny, nz],
    frames: volA.header.nt,
    voxelMm: pixdim,
    spatialUnits: volA.header.spatialUnits,
    oriented,
    affine: volA.header.affine,
    windowMin: commonMin,
    windowMax: commonMax,
    fingerprint: fpA,
    planes: planesA,
  };
  const mosaicB: NiftiMosaicResult = {
    version: volB.header.version,
    dims: [nx, ny, nz],
    frames: volB.header.nt,
    voxelMm: pixdim,
    spatialUnits: volB.header.spatialUnits,
    oriented,
    affine: volB.header.affine,
    windowMin: commonMin,
    windowMax: commonMax,
    fingerprint: fpB,
    planes: planesB,
  };

  return {
    pathA,
    pathB,
    mosaicA,
    mosaicB,
    geometryMatched: true,
    diffPlanes,
    diffScaleMax,
    maxAbsDiff,
    meanAbsDiff,
  };
}
