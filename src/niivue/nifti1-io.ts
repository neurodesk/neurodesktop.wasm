/**
 * Shared pure-TS NIfTI-1 single-file (`.nii` / `.nii.gz`) decoder & FLOAT32 encoder
 * used by Zero-VM brain-mask extraction, multi-label atlas volumetry, and 3D volume/mask math.
 *
 * Zero DOM dependencies so all NIfTI-1 math runs identically in browser workers,
 * NiiVue UI, headless Jupyternaut AI tools, and Node unit tests.
 */
import { spatialUnitToMm, type NiiVueVolumeLike } from "./analysis.ts";
import { isNiftiAffineOK, type Mat4 } from "./atlas.ts";
import { normalizeRawNifti1HeaderToLittleEndian } from "./cluster-export.ts";

export const MAX_NIFTI1_VOXELS = 32_000_000;
export const MAX_NIFTI1_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
export const NIFTI_DT_FLOAT32 = 16;

export interface DecodedNifti1Volume {
  vol: NiiVueVolumeLike & {
    img: Float64Array;
    hdr: NonNullable<NiiVueVolumeLike["hdr"]> & {
      qform_code?: number;
      sform_code?: number;
    };
  };
  rawHeader: Uint8Array;
  dims: [number, number, number];
  frames: number;
  pixDimsMm: [number, number, number];
  voxelVolumeMm3: number;
  xformCode: number;
  affineMm?: Mat4;
}

export async function gunzipNiftiIfNeeded(
  bytes: Uint8Array,
  maxUncompressedBytes: number = MAX_NIFTI1_UNCOMPRESSED_BYTES,
): Promise<Uint8Array> {
  if (bytes.byteLength < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    if (bytes.byteLength > maxUncompressedBytes) {
      throw new Error(`NIfTI exceeds ${Math.round(maxUncompressedBytes / (1024 * 1024))} MiB safety limit.`);
    }
    return bytes;
  }
  if (typeof DecompressionStream !== "function") {
    throw new Error("Browser DecompressionStream('gzip') is unavailable for .nii.gz decoding.");
  }
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  void writer.write(copy).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxUncompressedBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(
            `Decompressed NIfTI exceeds ${Math.round(maxUncompressedBytes / (1024 * 1024))} MiB browser safety limit.`,
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function affineDet3x3(m: Mat4): number {
  return (
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8])
  );
}

function isValidSpatialAffine(m: Mat4 | undefined): m is Mat4 {
  if (!m || !isNiftiAffineOK(m)) return false;
  const c0 = Math.hypot(m[0], m[4], m[8]);
  const c1 = Math.hypot(m[1], m[5], m[9]);
  const c2 = Math.hypot(m[2], m[6], m[10]);
  if (!Number.isFinite(c0) || !Number.isFinite(c1) || !Number.isFinite(c2) || c0 <= 0 || c1 <= 0 || c2 <= 0) {
    return false;
  }
  const det = affineDet3x3(m);
  // Scale-independent singularity check (dimensionless ratio |det(A)| / (||c0||*||c1||*||c2||))
  // so valid sub-millimetre affines encoded in metres are never misclassified as singular.
  const normalizedDet = Math.abs(det) / (c0 * c1 * c2);
  return Number.isFinite(normalizedDet) && normalizedDet > 1e-7;
}

/**
 * Computes physical voxel volume (mm³) from the active spatial affine's `|det(A_3x3)|`
 * when a valid coded spatial affine is selected, falling back to `pixdim[1]*pixdim[2]*pixdim[3]`
 * for uncoded (`xform_code === 0`) volumes.
 */
export function computeAffineVoxelVolumeMm3(
  affineMm: Mat4 | undefined,
  pixDimsMm: readonly [number, number, number],
): number {
  if (isValidSpatialAffine(affineMm)) {
    const det = Math.abs(affineDet3x3(affineMm));
    if (Number.isFinite(det) && det > 0) return det;
  }
  return Math.abs(pixDimsMm[0]) * Math.abs(pixDimsMm[1]) * Math.abs(pixDimsMm[2]);
}

function computeQformMat4(dv: DataView, le: boolean): Mat4 | undefined {
  const pixdim0 = dv.getFloat32(76, le);
  const pixdim1 = dv.getFloat32(80, le);
  const pixdim2 = dv.getFloat32(84, le);
  const pixdim3 = dv.getFloat32(88, le);
  const qb = dv.getFloat32(256, le);
  const qc = dv.getFloat32(260, le);
  const qd = dv.getFloat32(264, le);
  const qx = dv.getFloat32(268, le);
  const qy = dv.getFloat32(272, le);
  const qz = dv.getFloat32(276, le);
  if (
    !Number.isFinite(pixdim1) || pixdim1 <= 0 ||
    !Number.isFinite(pixdim2) || pixdim2 <= 0 ||
    !Number.isFinite(pixdim3) || pixdim3 <= 0
  ) {
    return undefined;
  }
  const qNormSq = qb * qb + qc * qc + qd * qd;
  if (!Number.isFinite(qNormSq) || qNormSq > 1.0001) return undefined;
  const a = Math.sqrt(Math.max(0, 1.0 - qNormSq));
  const qfac = pixdim0 === -1 ? -1 : 1;
  const r00 = a * a + qb * qb - qc * qc - qd * qd;
  const r01 = 2 * (qb * qc - a * qd);
  const r02 = 2 * (qb * qd + a * qc);
  const r10 = 2 * (qb * qc + a * qd);
  const r11 = a * a + qc * qc - qb * qb - qd * qd;
  const r12 = 2 * (qc * qd - a * qb);
  const r20 = 2 * (qb * qd - a * qc);
  const r21 = 2 * (qc * qd + a * qb);
  const r22 = a * a + qd * qd - qb * qb - qc * qc;
  const mat: Mat4 = [
    r00 * pixdim1, r01 * pixdim2, r02 * pixdim3 * qfac, qx,
    r10 * pixdim1, r11 * pixdim2, r12 * pixdim3 * qfac, qy,
    r20 * pixdim1, r21 * pixdim2, r22 * pixdim3 * qfac, qz,
    0, 0, 0, 1,
  ];
  return isValidSpatialAffine(mat) ? mat : undefined;
}

function readSformMat4(dv: DataView, le: boolean): Mat4 | undefined {
  const mat: Mat4 = [
    dv.getFloat32(280, le), dv.getFloat32(284, le), dv.getFloat32(288, le), dv.getFloat32(292, le),
    dv.getFloat32(296, le), dv.getFloat32(300, le), dv.getFloat32(304, le), dv.getFloat32(308, le),
    dv.getFloat32(312, le), dv.getFloat32(316, le), dv.getFloat32(320, le), dv.getFloat32(324, le),
    0, 0, 0, 1,
  ];
  return isValidSpatialAffine(mat) ? mat : undefined;
}

/**
 * Decodes a single-file uncompressed NIfTI-1 volume (3D frame `frame`, default 0) into a
 * `Float64Array` preserving full precision across UINT8/INT8/INT16/UINT16/INT32/UINT32/FLOAT32/FLOAT64.
 */
export function decodeNifti1Volume(
  rawBytes: Uint8Array,
  options: { frame?: number; maxVoxels?: number } = {},
): DecodedNifti1Volume {
  if (rawBytes.byteLength < 348) {
    throw new Error("File is too short to be a valid NIfTI-1 volume (< 348 bytes).");
  }
  const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const leSize = dv.getInt32(0, true);
  const beSize = dv.getInt32(0, false);
  let le: boolean;
  if (leSize === 348) {
    le = true;
  } else if (beSize === 348) {
    le = false;
  } else {
    throw new Error("Only single-file NIfTI-1 volumes (sizeof_hdr = 348) are supported.");
  }

  const magic = String.fromCharCode(rawBytes[344], rawBytes[345], rawBytes[346], rawBytes[347]);
  if (magic === "ni1\0") {
    throw new Error("Dual-file NIfTI-1 (.hdr/.img with magic 'ni1') is not supported; convert to single-file .nii/.nii.gz first.");
  }
  if (magic !== "n+1\0") {
    throw new Error("Invalid NIfTI-1 single-file magic (expected 'n+1\\0').");
  }

  const ndim = dv.getInt16(40, le);
  const nx = dv.getInt16(42, le);
  const ny = dv.getInt16(44, le);
  const nz = dv.getInt16(46, le);
  const nt = ndim >= 4 ? Math.max(1, dv.getInt16(48, le)) : 1;
  if (nx <= 0 || ny <= 0 || nz <= 0) {
    throw new Error(`Invalid NIfTI-1 dimensions: ${nx}x${ny}x${nz}.`);
  }
  const nVox = nx * ny * nz;
  const maxVox = options.maxVoxels ?? MAX_NIFTI1_VOXELS;
  if (nVox > maxVox) {
    throw new Error(`Volume has ${nVox.toLocaleString()} voxels, exceeding browser limit (${maxVox.toLocaleString()}).`);
  }

  let frame = 0;
  if (options.frame !== undefined) {
    if (!Number.isInteger(options.frame) || options.frame < 0 || options.frame >= nt) {
      throw new Error(
        `Requested 4D frame ${options.frame} is out of range (volume has ${nt} frame(s), valid range 0..${nt - 1}).`,
      );
    }
    frame = options.frame;
  }
  const datatype = dv.getInt16(70, le);
  const pixDims = [
    dv.getFloat32(76, le),
    dv.getFloat32(80, le),
    dv.getFloat32(84, le),
    dv.getFloat32(88, le),
    dv.getFloat32(92, le),
  ];
  const voxOffset = Math.max(348, Math.trunc(dv.getFloat32(108, le) || 352));
  const sclSlope = dv.getFloat32(112, le);
  const sclInter = dv.getFloat32(116, le);
  const xyztUnits = dv.getUint8(123);
  const qformCode = dv.getInt16(252, le);
  const sformCode = dv.getInt16(254, le);

  const bytesPerVoxel: Record<number, number> = {
    2: 1,
    4: 2,
    8: 4,
    16: 4,
    64: 8,
    256: 1,
    512: 2,
    768: 4,
  };
  const bpv = bytesPerVoxel[datatype];
  if (!bpv) {
    throw new Error(`Unsupported NIfTI-1 scalar datatype code: ${datatype}.`);
  }
  const frameByteOffset = voxOffset + frame * nVox * bpv;
  const needBytes = frameByteOffset + nVox * bpv;
  if (rawBytes.byteLength < needBytes) {
    throw new Error(`Truncated NIfTI-1 voxel data (expected >= ${needBytes} bytes, got ${rawBytes.byteLength}).`);
  }

  const img = new Float64Array(nVox);
  for (let i = 0; i < nVox; i++) {
    const off = frameByteOffset + i * bpv;
    switch (datatype) {
      case 2: img[i] = dv.getUint8(off); break;
      case 256: img[i] = dv.getInt8(off); break;
      case 4: img[i] = dv.getInt16(off, le); break;
      case 512: img[i] = dv.getUint16(off, le); break;
      case 8: img[i] = dv.getInt32(off, le); break;
      case 768: img[i] = dv.getUint32(off, le); break;
      case 16: img[i] = dv.getFloat32(off, le); break;
      case 64: img[i] = dv.getFloat64(off, le); break;
    }
  }

  const rawHeader = new Uint8Array(348);
  rawHeader.set(rawBytes.subarray(0, 348));

  const unitScale = spatialUnitToMm(xyztUnits & 0x07);
  const pxMm = Math.abs(pixDims[1] || 1) * unitScale;
  const pyMm = Math.abs(pixDims[2] || 1) * unitScale;
  const pzMm = Math.abs(pixDims[3] || 1) * unitScale;

  const qCode = qformCode >= 1 && qformCode <= 5 ? qformCode : 0;
  const sCode = sformCode >= 1 && sformCode <= 5 ? sformCode : 0;
  const sform = sCode > 0 ? readSformMat4(dv, le) : undefined;
  const qform = qCode > 0 ? computeQformMat4(dv, le) : undefined;
  // Select the spatial affine AND effective xform_code from a single unified precedence rule
  // (matching `selectNiftiAffine`), so an invalid higher-coded qform cleanly falls back to a valid sform + sformCode.
  let chosenAffine: Mat4 | undefined;
  let chosenXformCode = 0;
  if (qCode > sCode) {
    if (qform) {
      chosenAffine = qform;
      chosenXformCode = qCode;
    } else if (sform) {
      chosenAffine = sform;
      chosenXformCode = sCode;
    }
  } else if (sCode > 0) {
    if (sform) {
      chosenAffine = sform;
      chosenXformCode = sCode;
    } else if (qform) {
      chosenAffine = qform;
      chosenXformCode = qCode;
    }
  } else if (qform) {
    chosenAffine = qform;
    chosenXformCode = qCode;
  }
  const affineMm: Mat4 | undefined = chosenAffine
    ? [
        chosenAffine[0] * unitScale, chosenAffine[1] * unitScale, chosenAffine[2] * unitScale, chosenAffine[3] * unitScale,
        chosenAffine[4] * unitScale, chosenAffine[5] * unitScale, chosenAffine[6] * unitScale, chosenAffine[7] * unitScale,
        chosenAffine[8] * unitScale, chosenAffine[9] * unitScale, chosenAffine[10] * unitScale, chosenAffine[11] * unitScale,
        0, 0, 0, 1,
      ]
    : undefined;
  const hdrAffine: number[][] | undefined = chosenAffine
    ? [
        [chosenAffine[0], chosenAffine[1], chosenAffine[2], chosenAffine[3]],
        [chosenAffine[4], chosenAffine[5], chosenAffine[6], chosenAffine[7]],
        [chosenAffine[8], chosenAffine[9], chosenAffine[10], chosenAffine[11]],
        [0, 0, 0, 1],
      ]
    : undefined;
  const voxelVolumeMm3 =
    chosenXformCode > 0
      ? computeAffineVoxelVolumeMm3(affineMm, [pxMm, pyMm, pzMm])
      : pxMm * pyMm * pzMm;

  // Per NIfTI-1 spec, scl_slope === 0 disables BOTH slope and intercept scaling.
  const hasScaling = Number.isFinite(sclSlope) && sclSlope !== 0;
  return {
    vol: {
      id: "decoded-nifti1",
      img,
      nFrame4D: 1,
      hdr: {
        dims: [3, nx, ny, nz, 1],
        pixDims,
        datatypeCode: 64,
        scl_slope: hasScaling ? sclSlope : 0,
        scl_inter: hasScaling && Number.isFinite(sclInter) ? sclInter : 0,
        xyzt_units: xyztUnits,
        qform_code: qformCode,
        sform_code: sformCode,
        affine: hdrAffine,
      },
    },
    rawHeader,
    dims: [nx, ny, nz],
    frames: nt,
    pixDimsMm: [pxMm, pyMm, pzMm],
    voxelVolumeMm3,
    xformCode: chosenXformCode,
    affineMm,
  };
}

/**
 * Encodes a 3D `Float32Array` scalar volume into an uncompressed little-endian single-file
 * NIfTI-1 buffer (`vox_offset = 352`, `datatype = FLOAT32 (16)`, `bitpix = 32`,
 * `scl_slope = 1`, `scl_inter = 0`), preserving the exact raw 348-byte source geometry header.
 */
export function encodeNifti1Float32Volume(opts: {
  data: Float32Array;
  nx: number;
  ny: number;
  nz: number;
  rawSourceHeader?: Uint8Array;
  fallbackHdr?: NiiVueVolumeLike["hdr"] & {
    qform_code?: number;
    sform_code?: number;
  };
  descrip?: string;
}): { bytes: Uint8Array; geometryPreservedFromRawHeader: boolean } {
  const { data, nx, ny, nz, rawSourceHeader, fallbackHdr } = opts;
  const nVox3D = nx * ny * nz;
  if (nx <= 0 || ny <= 0 || nz <= 0 || nx > 32767 || ny > 32767 || nz > 32767) {
    throw new Error(`Invalid NIfTI-1 3D dimensions: ${nx}x${ny}x${nz}`);
  }
  if (data.length !== nVox3D) {
    throw new Error(`Float32 array length (${data.length}) does not match ${nx}x${ny}x${nz} (${nVox3D}).`);
  }

  let calMin = Number.POSITIVE_INFINITY;
  let calMax = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < nVox3D; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    if (v < calMin) calMin = v;
    if (v > calMax) calMax = v;
  }
  if (!Number.isFinite(calMin) || !Number.isFinite(calMax)) {
    calMin = 0;
    calMax = 1;
  }

  const out = new Uint8Array(352 + nVox3D * 4);
  const dv = new DataView(out.buffer);
  const copiedHeader = normalizeRawNifti1HeaderToLittleEndian(rawSourceHeader);
  let geometryPreservedFromRawHeader = false;

  if (copiedHeader) {
    out.set(copiedHeader, 0);
    geometryPreservedFromRawHeader = true;
    out[123] = copiedHeader[123] & 0x07;
  } else {
    dv.setInt32(0, 348, true);
    const pix = fallbackHdr?.pixDims;
    const px = Number.isFinite(pix?.[1]) && Math.abs(pix![1]) > 0 ? Math.abs(pix![1]) : 1;
    const py = Number.isFinite(pix?.[2]) && Math.abs(pix![2]) > 0 ? Math.abs(pix![2]) : 1;
    const pz = Number.isFinite(pix?.[3]) && Math.abs(pix![3]) > 0 ? Math.abs(pix![3]) : 1;
    dv.setFloat32(76, 1, true);
    dv.setFloat32(80, px, true);
    dv.setFloat32(84, py, true);
    dv.setFloat32(88, pz, true);
    out[123] = typeof fallbackHdr?.xyzt_units === "number" ? (fallbackHdr.xyzt_units & 0x07) : 2;
    dv.setInt16(252, 0, true);
    const rawAffine = fallbackHdr?.affine;
    const hasAffine =
      Array.isArray(rawAffine) &&
      rawAffine.length >= 3 &&
      rawAffine.slice(0, 3).every(
        (row) => Array.isArray(row) && row.length >= 4 && row.slice(0, 4).every((v) => typeof v === "number" && Number.isFinite(v)),
      );
    const rawS = fallbackHdr?.sform_code;
    const rawQ = fallbackHdr?.qform_code;
    const validCode = (c: unknown): number | undefined =>
      typeof c === "number" && Number.isInteger(c) && c >= 0 && c <= 5 ? c : undefined;
    const sCode = validCode(rawS);
    const qCode = validCode(rawQ);
    const effectiveSformCode =
      sCode !== undefined && sCode > 0
        ? sCode
        : qCode !== undefined && qCode > 0
          ? qCode
          : hasAffine
            ? 1
            : sCode === 0 && (qCode === undefined || qCode === 0)
              ? 0
              : 1;
    dv.setInt16(254, effectiveSformCode, true);
    if (hasAffine) {
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 4; c++) {
          dv.setFloat32(280 + (r * 4 + c) * 4, rawAffine[r][c], true);
        }
      }
    } else {
      dv.setFloat32(280, px, true);
      dv.setFloat32(300, py, true);
      dv.setFloat32(320, pz, true);
    }
  }

  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(50, 1, true);
  dv.setInt16(52, 1, true);
  dv.setInt16(54, 1, true);
  dv.setFloat32(92, 0, true);
  dv.setFloat32(96, 0, true);
  dv.setFloat32(100, 0, true);
  dv.setFloat32(104, 0, true);

  dv.setInt16(68, 0, true); // NIFTI_INTENT_NONE
  dv.setInt16(70, NIFTI_DT_FLOAT32, true);
  dv.setInt16(72, 32, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setFloat32(116, 0, true);
  dv.setFloat32(124, calMax, true);
  dv.setFloat32(128, calMin, true);
  dv.setInt32(140, 0, true);
  dv.setInt32(144, 0, true);

  const descrip = (opts.descrip ?? "Neurodesk Zero-VM Volume Math").slice(0, 79);
  out.fill(0, 148, 228);
  for (let i = 0; i < descrip.length; i++) {
    const code = descrip.charCodeAt(i);
    out[148 + i] = code >= 0x20 && code <= 0x7e ? code : 0x20;
  }

  out.fill(0, 328, 344);
  out[344] = 0x6e; // 'n'
  out[345] = 0x2b; // '+'
  out[346] = 0x31; // '1'
  out[347] = 0x00;
  out[348] = 0;
  out[349] = 0;
  out[350] = 0;
  out[351] = 0;

  for (let i = 0; i < nVox3D; i++) {
    dv.setFloat32(352 + i * 4, data[i], true);
  }

  return { bytes: out, geometryPreservedFromRawHeader };
}
