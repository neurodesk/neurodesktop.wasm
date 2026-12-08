import {
  MAX_EXTENSION_BYTES,
  MAX_FRAME0_BYTES,
  type NiftiAffineDiscrepancy,
  type OverlayRule,
  type ParsedNiftiHeader,
  type SelectedNiftiAffine,
} from "./nifti-types.ts";

const AFFINE_TOLERANCE = 1e-3;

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
