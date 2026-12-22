import { selectNiftiAffine } from "../../jupyter/src/nifti-slices.ts";
import { spatialUnitToMm } from "./analysis.ts";

export const SCENE_BOOKMARK_SCHEMA_VERSION = 1;
export const MAX_BOOKMARK_JSON_BYTES = 64 * 1024;
export const MAX_ATLAS_BYTES = 64 * 1024 * 1024;

export type Mat4 = [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
];

export interface LoadedLabelAtlas {
  path: string;
  lutPath?: string;
  dims: [number, number, number];
  /** Active NIfTI transform code (`sform_code > 0 ? sform_code : qform_code`). */
  xformCode: number;
  /** Row-major 4x4 affine mapping voxel (i, j, k, 1) -> world mm (x, y, z, 1). */
  affineMm: Mat4;
  /** Row-major 4x4 inverse affine mapping world mm (x, y, z, 1) -> voxel (i, j, k, 1). */
  invAffineMm: Mat4;
  labels: Int32Array;
  lut: Map<number, string>;
}

export interface AtlasLookupResult {
  labelId: number;
  name: string;
  vox: [number, number, number];
}

export interface SceneBookmarkLayer {
  path: string;
  colormap?: string;
  opacity?: number;
  cal_min?: number;
  cal_max?: number;
  /** Optional negative-tail colormap for two-sided statistical overlays (Wave O1). */
  colormapNegative?: string;
  /** Optional negative-tail display range (both finite or neither). */
  cal_minNeg?: number;
  cal_maxNeg?: number;
}

export const MESH_SHADERS = ["Phong", "Matte", "Toon", "Outline", "Rim"] as const;
export type MeshShaderName = (typeof MESH_SHADERS)[number];

export const FIBER_COLOR_MODES = ["Global", "Local", "Fixed", "DPV0"] as const;
export type FiberColorMode = (typeof FIBER_COLOR_MODES)[number];

export interface SceneBookmarkMeshLayer {
  path: string;
  colormap?: string;
  opacity?: number;
  cal_min?: number;
  cal_max?: number;
}

export interface SceneBookmarkMesh {
  path: string;
  opacity?: number;
  shader?: MeshShaderName;
  fiberRadius?: number;
  fiberColor?: FiberColorMode;
  layers?: SceneBookmarkMeshLayer[];
}

export interface NiivueSceneBookmark {
  schemaVersion: 1;
  sliceType?: "axial" | "coronal" | "sagittal" | "multiplanar" | "render";
  crosshairMM?: [number, number, number];
  /** Optional 3D clip plane `[depth, azimuth, elevation]` (depth in [-1.5, 1.5], azimuth in [-360, 360], elevation in [-90, 90]). */
  clipPlane?: [number, number, number];
  frame4D?: number;
  volumes: SceneBookmarkLayer[];
  meshes?: SceneBookmarkMesh[];
  atlasPath?: string;
  atlasLutPath?: string;
}

const VALID_SLICE_TYPES = new Set(["axial", "coronal", "sagittal", "multiplanar", "render"]);
const VALID_COLORMAPS = new Set([
  "gray", "hot", "cool", "winter", "warm", "plasma", "viridis", "red", "green", "blue", "redyell",
]);
const VALID_MESH_SHADERS = new Set<string>(MESH_SHADERS);
const VALID_FIBER_COLOR_MODES = new Set<string>(FIBER_COLOR_MODES);

export interface XformCodeHeader {
  sform_code?: number;
  qform_code?: number;
}

/**
 * Matches `@niivue/niivue`'s `isAffineOK()` (`src/nvimage/utils.ts:588`):
 * returns false if any entry is `NaN` or if any spatial row or column
 * in the top-left 3×3 submatrix is all zeros.
 */
function isNiiVueAffineOK(m: Mat4): boolean {
  for (let i = 0; i < 16; i++) {
    if (Number.isNaN(m[i])) return false;
  }
  const rowOk = [false, false, false];
  const colOk = [false, false, false];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      if (m[r * 4 + c] !== 0) {
        rowOk[r] = true;
        colOk[c] = true;
      }
    }
  }
  return rowOk[0] && rowOk[1] && rowOk[2] && colOk[0] && colOk[1] && colOk[2];
}

/** Strict finite + non-zero-row/col spatial affine validity check. */
export function isNiftiAffineOK(m: Mat4): boolean {
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(m[i])) return false;
  }
  return isNiiVueAffineOK(m);
}

/** Computes the raw qform 4×4 matrix using `@niivue/niivue`'s exact `AffineProcessor.ts:67-98` math. */
function computeNiiVueQFormMat4(
  qb: number,
  qc: number,
  qd: number,
  qx: number,
  qy: number,
  qz: number,
  pixdim0: number,
  pixdim1: number,
  pixdim2: number,
  pixdim3: number,
): Mat4 {
  const a = Math.sqrt(1.0 - (qb * qb + qc * qc + qd * qd));
  const qfac = pixdim0 === 0 ? 1 : pixdim0;
  const r00 = a * a + qb * qb - qc * qc - qd * qd;
  const r01 = 2 * (qb * qc - a * qd);
  const r02 = 2 * (qb * qd + a * qc);
  const r10 = 2 * (qb * qc + a * qd);
  const r11 = a * a + qc * qc - qb * qb - qd * qd;
  const r12 = 2 * (qc * qd - a * qb);
  const r20 = 2 * (qb * qd - a * qc);
  const r21 = 2 * (qc * qd + a * qb);
  const r22 = a * a + qd * qd - qb * qb - qc * qc;
  return [
    r00 * pixdim1, r01 * pixdim2, r02 * pixdim3 * qfac, qx,
    r10 * pixdim1, r11 * pixdim2, r12 * pixdim3 * qfac, qy,
    r20 * pixdim1, r21 * pixdim2, r22 * pixdim3 * qfac, qz,
    0, 0, 0, 1,
  ];
}

/**
 * Extracts the exact NIfTI transform code that `@niivue/niivue`'s
 * `AffineProcessor.ts:55-163` selects from raw NIfTI-1 (348B) or NIfTI-2 (540B)
 * header bytes:
 * - Selects `sform_code` when `!useQFormNotSForm && isAffineOK(sform) && qform_code <= sform_code`
 *   (and `sform` is finite).
 * - Otherwise computes the qform matrix and checks `isAffineOK(qform)`; if NiiVue
 *   would invoke `repairDefectiveAffine()` (e.g., NaN qoffset/quaternion or zero pixdim),
 *   returns `0` (unknown space) so repaired affines are NEVER labeled MNI or matched to an atlas.
 */
export function parseRawNiftiEffectiveXformCode(
  head: Uint8Array,
  useQFormNotSForm = false,
): number | undefined {
  if (head.byteLength < 348) return undefined;
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const le32 = dv.getInt32(0, true);
  const be32 = dv.getInt32(0, false);

  let qformCode: number;
  let sformCode: number;
  let sform: Mat4;
  let qform: Mat4;

  if (le32 === 348 || be32 === 348) {
    const le = le32 === 348;
    qformCode = dv.getInt16(252, le);
    sformCode = dv.getInt16(254, le);
    sform = [
      dv.getFloat32(280, le), dv.getFloat32(284, le), dv.getFloat32(288, le), dv.getFloat32(292, le),
      dv.getFloat32(296, le), dv.getFloat32(300, le), dv.getFloat32(304, le), dv.getFloat32(308, le),
      dv.getFloat32(312, le), dv.getFloat32(316, le), dv.getFloat32(320, le), dv.getFloat32(324, le),
      0, 0, 0, 1,
    ];
    qform = computeNiiVueQFormMat4(
      dv.getFloat32(256, le), dv.getFloat32(260, le), dv.getFloat32(264, le),
      dv.getFloat32(268, le), dv.getFloat32(272, le), dv.getFloat32(276, le),
      dv.getFloat32(76, le), dv.getFloat32(80, le), dv.getFloat32(84, le), dv.getFloat32(88, le),
    );
  } else if ((le32 === 540 || be32 === 540) && head.byteLength >= 500) {
    const le = le32 === 540;
    qformCode = dv.getInt32(344, le);
    sformCode = dv.getInt32(348, le);
    sform = [
      dv.getFloat64(400, le), dv.getFloat64(408, le), dv.getFloat64(416, le), dv.getFloat64(424, le),
      dv.getFloat64(432, le), dv.getFloat64(440, le), dv.getFloat64(448, le), dv.getFloat64(456, le),
      dv.getFloat64(464, le), dv.getFloat64(472, le), dv.getFloat64(480, le), dv.getFloat64(488, le),
      0, 0, 0, 1,
    ];
    qform = computeNiiVueQFormMat4(
      dv.getFloat64(352, le), dv.getFloat64(360, le), dv.getFloat64(368, le),
      dv.getFloat64(376, le), dv.getFloat64(384, le), dv.getFloat64(392, le),
      dv.getFloat64(104, le), dv.getFloat64(112, le), dv.getFloat64(120, le), dv.getFloat64(128, le),
    );
  } else {
    return undefined;
  }

  if (!useQFormNotSForm && isNiiVueAffineOK(sform) && qformCode <= sformCode) {
    return isNiftiAffineOK(sform) ? sformCode : 0;
  }
  // NiiVue computes QForm and then calls repairDefectiveAffine() if !isAffineOK(qform).
  // Any repaired or non-finite affine has no trustworthy coordinate space -> return 0 (unknown).
  if (!isNiftiAffineOK(qform)) return 0;
  return qformCode;
}

/**
 * Resolves the active NIfTI coordinate transform code using the exact precedence
 * of `@niivue/niivue` (`AffineProcessor.ts:58`):
 * - Uses `qform_code` when `useQFormNotSForm` is true or `qform_code > sform_code`.
 * - Otherwise uses `sform_code` (falling back to `qform_code` only if `sform_code <= 0`).
 */
export function resolveEffectiveXformCode(
  hdr?: XformCodeHeader,
  useQFormNotSForm = false,
): number {
  const sform = typeof hdr?.sform_code === "number" && Number.isInteger(hdr.sform_code) ? hdr.sform_code : 0;
  const qform = typeof hdr?.qform_code === "number" && Number.isInteger(hdr.qform_code) ? hdr.qform_code : 0;
  if (useQFormNotSForm) return qform;
  if (qform > sform) return qform;
  return sform > 0 ? sform : qform;
}

/**
 * Returns `"MNI"` ONLY when the active NIfTI transform code (matching NiiVue's
 * sform/qform precedence and invalid-sform fallback) is `4` (`NIFTI_XFORM_MNI_152`).
 * All other spaces are labeled honestly as `"World (mm)"`.
 */
export function coordinateSpaceLabel(
  hdr?: XformCodeHeader,
  useQFormNotSForm = false,
  effectiveXformCode?: number,
): "MNI" | "World (mm)" {
  const code = typeof effectiveXformCode === "number"
    ? effectiveXformCode
    : resolveEffectiveXformCode(hdr, useQFormNotSForm);
  return code === 4 ? "MNI" : "World (mm)";
}

export function xformCodeName(code: number): string {
  switch (code) {
    case 1: return "Scanner/Native";
    case 2: return "Aligned";
    case 3: return "Talairach";
    case 4: return "MNI-152";
    case 5: return "Template";
    default: return "Unknown";
  }
}

export interface BackgroundSpaceLike {
  hdr?: {
    sform_code?: number;
    qform_code?: number;
    dims?: ArrayLike<number>;
    xyzt_units?: number;
    affine?: ArrayLike<ArrayLike<number>>;
  };
  dims?: ArrayLike<number>;
  matRAS?: ArrayLike<number>;
  /** Exact active transform code captured from raw NIfTI header at volume load (includes invalid-sform fallback). */
  effectiveXformCode?: number;
}

/**
 * Verifies that a background volume and a user-loaded label atlas share a
 * compatible coordinate space before displaying anatomical region names.
 * - Unrecognized transform codes (`< 1` or `> 5`): rejected (fail closed).
 * - Named stereotaxic spaces (Talairach=3, MNI-152=4): require identical xform codes.
 * - Scanner (1), Aligned (2), and Template-Other (5, which can refer to any distinct
 *   template): require identical xform code AND matching voxel dimensions & affine
 *   (within 1e-3 mm), failing closed when dims or affine are unavailable.
 */
export function checkAtlasSpaceCompatibility(
  bg: BackgroundSpaceLike | undefined,
  atlas: LoadedLabelAtlas,
  useQFormNotSForm = false,
): { ok: boolean; reason?: string } {
  const hdr = bg?.hdr;
  const bgCode = typeof bg?.effectiveXformCode === "number"
    ? bg.effectiveXformCode
    : resolveEffectiveXformCode(hdr, useQFormNotSForm);
  if (bgCode < 1 || bgCode > 5 || atlas.xformCode < 1 || atlas.xformCode > 5) {
    return {
      ok: false,
      reason: `Unsupported or missing NIfTI transform code (volume=${bgCode}, atlas=${atlas.xformCode}).`,
    };
  }
  if (bgCode !== atlas.xformCode) {
    return {
      ok: false,
      reason: `Space mismatch: volume is ${xformCodeName(bgCode)} (code ${bgCode}), atlas is ${xformCodeName(atlas.xformCode)} (code ${atlas.xformCode}).`,
    };
  }
  // Named standard stereotaxic spaces (Talairach=3, MNI-152=4) share canonical world mm coordinates.
  if (bgCode === 3 || bgCode === 4) return { ok: true };

  // Native (1), Aligned (2), and Template-Other (5): require matching voxel grid & affine.
  const d = hdr?.dims ?? bg?.dims;
  if (!d || d.length < 4) {
    return {
      ok: false,
      reason: `Cannot verify ${xformCodeName(bgCode)} grid compatibility (missing volume dimensions for code ${bgCode}).`,
    };
  }
  if (d[1] !== atlas.dims[0] || d[2] !== atlas.dims[1] || d[3] !== atlas.dims[2]) {
    return {
      ok: false,
      reason: `${xformCodeName(bgCode)} space mismatch: volume dims (${d[1]}×${d[2]}×${d[3]}) differ from atlas (${atlas.dims.join("×")}).`,
    };
  }
  if (!hdr?.affine || hdr.affine.length < 3) {
    return {
      ok: false,
      reason: `Cannot verify ${xformCodeName(bgCode)} grid compatibility (missing volume affine for code ${bgCode}).`,
    };
  }
  const unitScale = spatialUnitToMm((hdr.xyzt_units ?? 2) & 0x07);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      const bgVal = Number(hdr.affine[r][c]) * unitScale;
      const atVal = atlas.affineMm[r * 4 + c];
      if (!Number.isFinite(bgVal) || Math.abs(bgVal - atVal) > 1e-3) {
        return {
          ok: false,
          reason: `${xformCodeName(bgCode)} affine mismatch between volume and atlas (code ${bgCode}).`,
        };
      }
    }
  }
  return { ok: true };
}

/** Exact analytical inversion of a 4×4 affine matrix (bottom row `[0, 0, 0, 1]`). */
export function invert4x4Affine(m: Mat4): Mat4 | undefined {
  const a00 = m[0], a01 = m[1], a02 = m[2], tx = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], ty = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], tz = m[11];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = a12 * a20 - a10 * a22;
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return undefined;
  const invDet = 1 / det;

  const r00 = c00 * invDet;
  const r01 = (a02 * a21 - a01 * a22) * invDet;
  const r02 = (a01 * a12 - a02 * a11) * invDet;

  const r10 = c01 * invDet;
  const r11 = (a00 * a22 - a02 * a20) * invDet;
  const r12 = (a02 * a10 - a00 * a12) * invDet;

  const r20 = c02 * invDet;
  const r21 = (a01 * a20 - a00 * a21) * invDet;
  const r22 = (a00 * a11 - a01 * a10) * invDet;

  const itx = -(r00 * tx + r01 * ty + r02 * tz);
  const ity = -(r10 * tx + r11 * ty + r12 * tz);
  const itz = -(r20 * tx + r21 * ty + r22 * tz);

  return [
    r00, r01, r02, itx,
    r10, r11, r12, ity,
    r20, r21, r22, itz,
    0, 0, 0, 1,
  ];
}

async function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser cannot decompress gzipped .nii.gz label atlases.");
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_ATLAS_BYTES) {
          throw new Error(`Label atlas exceeds ${MAX_ATLAS_BYTES / (1024 * 1024)} MiB uncompressed limit.`);
        }
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
  if (bytes.byteLength > MAX_ATLAS_BYTES) {
    throw new Error(`Label atlas exceeds ${MAX_ATLAS_BYTES / (1024 * 1024)} MiB limit.`);
  }
  return bytes;
}

function readTypedVoxel(dv: DataView, byteOff: number, datatype: number, le: boolean): number {
  switch (datatype) {
    case 2: return dv.getUint8(byteOff);
    case 256: return dv.getInt8(byteOff);
    case 4: return dv.getInt16(byteOff, le);
    case 512: return dv.getUint16(byteOff, le);
    case 8: return dv.getInt32(byteOff, le);
    case 768: return dv.getUint32(byteOff, le);
    case 16: return dv.getFloat32(byteOff, le);
    case 64: return dv.getFloat64(byteOff, le);
    default: throw new Error(`Unsupported NIfTI label atlas datatype (${datatype}).`);
  }
}

function bytesPerVoxel(datatype: number): number {
  switch (datatype) {
    case 2:
    case 256: return 1;
    case 4:
    case 512: return 2;
    case 8:
    case 16:
    case 768: return 4;
    case 64: return 8;
    default: throw new Error(`Unsupported NIfTI label atlas datatype (${datatype}).`);
  }
}

/**
 * Parses a FreeSurfer `.lut` / `.txt` or BIDS `*_dseg.tsv` label lookup table
 * mapping integer region IDs to human-readable region names.
 */
export function parseLabelLutText(text: string): Map<number, string> {
  const lut = new Map<number, string>();
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = cleaned.split(/\r?\n/);
  let isTsv = false;
  let idxCol = 0;
  let nameCol = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;

    if (i === 0 && line.includes("\t")) {
      const headers = line.split("\t").map((h) => h.trim().toLowerCase());
      const iIdx = headers.indexOf("index") >= 0 ? headers.indexOf("index") : headers.indexOf("id");
      const nIdx =
        headers.indexOf("name") >= 0
          ? headers.indexOf("name")
          : headers.indexOf("label") >= 0
            ? headers.indexOf("label")
            : headers.indexOf("region");
      if (iIdx >= 0 && nIdx >= 0) {
        isTsv = true;
        idxCol = iIdx;
        nameCol = nIdx;
        continue;
      }
    }

    if (isTsv || line.includes("\t")) {
      const cols = line.split("\t");
      const id = Number((cols[idxCol] ?? "").trim());
      const name = (cols[nameCol] ?? "").trim();
      if (Number.isInteger(id) && name) lut.set(id, name);
      continue;
    }

    // Whitespace-delimited LUT: `<index> <name> [R G B A]`
    const m = /^(-?\d+)\s+(\S+)/.exec(line);
    if (m) {
      const id = Number(m[1]);
      if (Number.isInteger(id)) lut.set(id, m[2].replace(/_/g, " "));
    }
  }
  return lut;
}

/**
 * Parses a user-loaded NIfTI-1 label atlas volume (`.nii` / `.nii.gz`) into an
 * in-memory integer label grid with unit-normalized 4×4 inverse affine for
 * exact nearest-neighbor world-coordinate lookup.
 */
export async function parseLabelAtlasNifti(
  path: string,
  rawBytes: Uint8Array,
  lutText?: string,
  lutPath?: string,
): Promise<LoadedLabelAtlas> {
  const bytes = await gunzipIfNeeded(rawBytes);
  if (bytes.byteLength < 348) throw new Error("Label atlas file is too small to be a NIfTI volume.");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const le32 = dv.getInt32(0, true);
  const be32 = dv.getInt32(0, false);
  const le = le32 === 348 ? true : be32 === 348 ? false : undefined;
  if (le === undefined) throw new Error("Only single-file NIfTI-1 label atlases (.nii / .nii.gz) are supported.");

  const magic = String.fromCharCode(bytes[344], bytes[345], bytes[346]);
  if (magic !== "n+1") throw new Error(`Unsupported NIfTI-1 magic "${magic}" (expected n+1).`);

  const nx = Math.max(1, dv.getInt16(42, le));
  const ny = Math.max(1, dv.getInt16(44, le));
  const nz = Math.max(1, dv.getInt16(46, le));
  const datatype = dv.getInt16(70, le);
  const bpv = bytesPerVoxel(datatype);
  const voxOffset = Math.max(352, Math.floor(dv.getFloat32(108, le) || 352));
  const count = nx * ny * nz;
  if (!Number.isSafeInteger(count) || count <= 0 || voxOffset + count * bpv > bytes.byteLength) {
    throw new Error("Label atlas voxel data is truncated or exceeds volume dimensions.");
  }

  const rawPixdim0 = dv.getFloat32(76, le);
  const rawPixdim1 = dv.getFloat32(80, le);
  const rawPixdim2 = dv.getFloat32(84, le);
  const rawPixdim3 = dv.getFloat32(88, le);
  const spatialUnits = bytes[123] & 0x07;
  const unitScale = spatialUnitToMm(spatialUnits);

  const rawSlope = dv.getFloat32(112, le);
  const rawInter = dv.getFloat32(116, le);
  const hasScale = Number.isFinite(rawSlope) && rawSlope !== 0;
  const slope = hasScale ? rawSlope : 1;
  const inter = hasScale && Number.isFinite(rawInter) ? rawInter : 0;

  const qformCode = dv.getInt16(252, le);
  const sformCode = dv.getInt16(254, le);
  const readSform = (): Mat4 => [
    dv.getFloat32(280, le), dv.getFloat32(284, le), dv.getFloat32(288, le), dv.getFloat32(292, le),
    dv.getFloat32(296, le), dv.getFloat32(300, le), dv.getFloat32(304, le), dv.getFloat32(308, le),
    dv.getFloat32(312, le), dv.getFloat32(316, le), dv.getFloat32(320, le), dv.getFloat32(324, le),
    0, 0, 0, 1,
  ];
  // Validate raw quaternion & pixdims WITHOUT clamping (matching NiiVue's AffineProcessor.ts)
  // so malformed qforms (e.g. quatern_b=2, NaN qoffset, or zero pixdim) are rejected cleanly.
  const readRawQform = (): Mat4 => {
    const qb = dv.getFloat32(256, le);
    const qc = dv.getFloat32(260, le);
    const qd = dv.getFloat32(264, le);
    const qx = dv.getFloat32(268, le);
    const qy = dv.getFloat32(272, le);
    const qz = dv.getFloat32(276, le);
    if (
      !Number.isFinite(rawPixdim1) || rawPixdim1 <= 0 ||
      !Number.isFinite(rawPixdim2) || rawPixdim2 <= 0 ||
      !Number.isFinite(rawPixdim3) || rawPixdim3 <= 0 ||
      (rawPixdim0 !== 0 && rawPixdim0 !== 1 && rawPixdim0 !== -1)
    ) {
      throw new Error("Label atlas qform has invalid voxel dimensions (pixdim).");
    }
    const qNormSq = qb * qb + qc * qc + qd * qd;
    if (!Number.isFinite(qNormSq) || qNormSq > 1) {
      throw new Error("Label atlas qform quaternion is invalid (b² + c² + d² > 1).");
    }
    const mat = computeNiiVueQFormMat4(qb, qc, qd, qx, qy, qz, rawPixdim0, rawPixdim1, rawPixdim2, rawPixdim3);
    if (!isNiftiAffineOK(mat)) {
      throw new Error("Label atlas qform affine is invalid.");
    }
    return mat;
  };

  const mat4To3x4 = (m: Mat4): [number, number, number, number][] => [
    [m[0], m[1], m[2], m[3]],
    [m[4], m[5], m[6], m[7]],
    [m[8], m[9], m[10], m[11]],
  ];
  const mat3x4To4 = (m: [number, number, number, number][]): Mat4 => [
    m[0][0], m[0][1], m[0][2], m[0][3],
    m[1][0], m[1][1], m[1][2], m[1][3],
    m[2][0], m[2][1], m[2][2], m[2][3],
    0, 0, 0, 1,
  ];

  // Follow unified NIfTI qform/sform precedence (`selectNiftiAffine`):
  // Validate qform strictly (no clamping), and if the higher-coded transform is malformed,
  // allow `selectNiftiAffine` to fall back to the other valid coded transform before throwing.
  let qformCandidate: Mat4 | undefined;
  let qformErr: Error | undefined;
  if (qformCode > 0) {
    try {
      qformCandidate = readRawQform();
    } catch (err) {
      qformErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  const sformCandidate = sformCode > 0 ? readSform() : undefined;
  const selected = selectNiftiAffine({
    qformCode,
    sformCode,
    qform: qformCandidate ? mat4To3x4(qformCandidate) : undefined,
    sform: sformCandidate ? mat4To3x4(sformCandidate) : undefined,
    dims: [nx, ny, nz],
    spatialUnits,
    pixdim: [rawPixdim1, rawPixdim2, rawPixdim3],
  });
  if (!selected.affine) {
    if (qformErr) throw qformErr;
    if (sformCode > 0) {
      throw new Error("Label atlas has an invalid or singular sform affine and no valid qform.");
    }
    throw new Error("Label atlas has no qform or sform world-coordinate affine.");
  }
  const xformCode = selected.xformCode;
  const affine = mat3x4To4(selected.affine);
  if (!isNiftiAffineOK(affine)) {
    throw new Error("Label atlas affine matrix is invalid (contains NaN/Infinity or a zero spatial axis).");
  }

  // Normalize affine rows 0..2 into millimeters using the NIfTI xyzt_units spatial code.
  const affineMm: Mat4 = [
    affine[0] * unitScale, affine[1] * unitScale, affine[2] * unitScale, affine[3] * unitScale,
    affine[4] * unitScale, affine[5] * unitScale, affine[6] * unitScale, affine[7] * unitScale,
    affine[8] * unitScale, affine[9] * unitScale, affine[10] * unitScale, affine[11] * unitScale,
    0, 0, 0, 1,
  ];
  const invAffineMm = invert4x4Affine(affineMm);
  if (!invAffineMm) throw new Error("Label atlas affine matrix is singular (non-invertible).");

  const labels = new Int32Array(count);
  for (let idx = 0; idx < count; idx++) {
    const val = readTypedVoxel(dv, voxOffset + idx * bpv, datatype, le) * slope + inter;
    labels[idx] = Number.isFinite(val) ? Math.round(val) : 0;
  }

  return {
    path,
    lutPath,
    dims: [nx, ny, nz],
    xformCode,
    affineMm,
    invAffineMm,
    labels,
    lut: lutText ? parseLabelLutText(lutText) : new Map(),
  };
}

/** Samples the nearest-neighbor integer label at world coordinates `worldMm` (mm). */
export function lookupAtlasLabelAtWorldMm(
  atlas: LoadedLabelAtlas,
  worldMm: readonly [number, number, number],
): AtlasLookupResult | undefined {
  const [x, y, z] = worldMm;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  const m = atlas.invAffineMm;
  const i = Math.round(m[0] * x + m[1] * y + m[2] * z + m[3]);
  const j = Math.round(m[4] * x + m[5] * y + m[6] * z + m[7]);
  const k = Math.round(m[8] * x + m[9] * y + m[10] * z + m[11]);
  const [nx, ny, nz] = atlas.dims;
  if (i < 0 || i >= nx || j < 0 || j >= ny || k < 0 || k >= nz) return undefined;
  const labelId = atlas.labels[i + nx * (j + ny * k)];
  if (labelId === 0) return undefined;
  return {
    labelId,
    name: atlas.lut.get(labelId) ?? `Label ${labelId}`,
    vox: [i, j, k],
  };
}

function validateWorkspaceRelativePath(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw new Error(`${label} must be a string path.`);
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${label} cannot be empty.`);
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    throw new Error(`${label} must be a workspace-relative path (external URLs are forbidden).`);
  }
  if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error(`${label} contains disallowed path characters.`);
  }
  const segs: string[] = [];
  for (const part of trimmed.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") throw new Error(`${label} cannot escape /data via "..".`);
    for (let i = 0; i < part.length; i++) {
      if (part.charCodeAt(i) < 0x20) throw new Error(`${label} contains control characters.`);
    }
    segs.push(part);
  }
  if (!segs.length) throw new Error(`${label} cannot be empty.`);
  return segs.join("/");
}

export function serializeSceneBookmark(bookmark: NiivueSceneBookmark): string {
  return JSON.stringify(bookmark, null, 2) + "\n";
}

/**
 * Strictly parses and validates a versioned `.niivue.json` scene bookmark.
 * Enforces 64 KiB cap, workspace-only relative paths (no external URLs, no `..`),
 * finite numeric ranges, and allowed slice types/colormaps.
 */
export function parseAndValidateSceneBookmark(rawJson: string): NiivueSceneBookmark {
  const byteLen = new TextEncoder().encode(rawJson).byteLength;
  if (byteLen > MAX_BOOKMARK_JSON_BYTES) {
    throw new Error(`Scene bookmark exceeds ${MAX_BOOKMARK_JSON_BYTES / 1024} KiB limit.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid scene bookmark JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Scene bookmark must be a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== SCENE_BOOKMARK_SCHEMA_VERSION) {
    throw new Error(`Unsupported scene bookmark schemaVersion "${String(obj.schemaVersion)}" (expected ${SCENE_BOOKMARK_SCHEMA_VERSION}).`);
  }

  let sliceType: NiivueSceneBookmark["sliceType"];
  if (obj.sliceType !== undefined) {
    if (typeof obj.sliceType !== "string" || !VALID_SLICE_TYPES.has(obj.sliceType)) {
      throw new Error(`Invalid sliceType "${String(obj.sliceType)}".`);
    }
    sliceType = obj.sliceType as NiivueSceneBookmark["sliceType"];
  }

  let crosshairMM: [number, number, number] | undefined;
  if (obj.crosshairMM !== undefined) {
    if (
      !Array.isArray(obj.crosshairMM)
      || obj.crosshairMM.length !== 3
      || obj.crosshairMM.some((v) => typeof v !== "number" || !Number.isFinite(v))
    ) {
      throw new Error("crosshairMM must be a 3-element array of finite numbers.");
    }
    crosshairMM = [obj.crosshairMM[0], obj.crosshairMM[1], obj.crosshairMM[2]];
  }

  let frame4D: number | undefined;
  if (obj.frame4D !== undefined) {
    if (typeof obj.frame4D !== "number" || !Number.isInteger(obj.frame4D) || obj.frame4D < 0) {
      throw new Error("frame4D must be a non-negative integer.");
    }
    frame4D = obj.frame4D;
  }

  if (!Array.isArray(obj.volumes) || obj.volumes.length > 16) {
    throw new Error("Scene bookmark volumes must be an array of at most 16 items.");
  }
  const hasMeshes = Array.isArray(obj.meshes) && obj.meshes.length > 0;
  if (obj.volumes.length === 0 && !hasMeshes) {
    throw new Error("Scene bookmark must list at least 1 volume or mesh.");
  }
  const volumes: SceneBookmarkLayer[] = obj.volumes.map((rawVol, idx) => {
    if (!rawVol || typeof rawVol !== "object" || Array.isArray(rawVol)) {
      throw new Error(`volumes[${idx}] must be an object.`);
    }
    const v = rawVol as Record<string, unknown>;
    const path = validateWorkspaceRelativePath(v.path, `volumes[${idx}].path`);
    const layer: SceneBookmarkLayer = { path };
    if (v.colormap !== undefined) {
      if (typeof v.colormap !== "string" || !VALID_COLORMAPS.has(v.colormap)) {
        throw new Error(`volumes[${idx}].colormap "${String(v.colormap)}" is not supported.`);
      }
      layer.colormap = v.colormap;
    }
    if (v.opacity !== undefined) {
      if (typeof v.opacity !== "number" || !Number.isFinite(v.opacity) || v.opacity < 0 || v.opacity > 1) {
        throw new Error(`volumes[${idx}].opacity must be in [0, 1].`);
      }
      layer.opacity = v.opacity;
    }
    if (v.cal_min !== undefined) {
      if (typeof v.cal_min !== "number" || !Number.isFinite(v.cal_min)) {
        throw new Error(`volumes[${idx}].cal_min must be a finite number.`);
      }
      layer.cal_min = v.cal_min;
    }
    if (v.cal_max !== undefined) {
      if (typeof v.cal_max !== "number" || !Number.isFinite(v.cal_max)) {
        throw new Error(`volumes[${idx}].cal_max must be a finite number.`);
      }
      layer.cal_max = v.cal_max;
    }
    if (layer.cal_min !== undefined && layer.cal_max !== undefined && layer.cal_min >= layer.cal_max) {
      throw new Error(`volumes[${idx}].cal_min must be strictly less than cal_max.`);
    }
    if (v.colormapNegative !== undefined) {
      if (typeof v.colormapNegative !== "string" || !v.colormapNegative || !VALID_COLORMAPS.has(v.colormapNegative)) {
        throw new Error(`volumes[${idx}].colormapNegative "${String(v.colormapNegative)}" is not supported.`);
      }
      layer.colormapNegative = v.colormapNegative;
    }
    const hasMinNeg = v.cal_minNeg !== undefined;
    const hasMaxNeg = v.cal_maxNeg !== undefined;
    if (hasMinNeg !== hasMaxNeg) {
      throw new Error(`volumes[${idx}].cal_minNeg and cal_maxNeg must both be provided or both omitted.`);
    }
    if (hasMinNeg && hasMaxNeg) {
      if (typeof v.cal_minNeg !== "number" || !Number.isFinite(v.cal_minNeg)) {
        throw new Error(`volumes[${idx}].cal_minNeg must be a finite number.`);
      }
      if (typeof v.cal_maxNeg !== "number" || !Number.isFinite(v.cal_maxNeg)) {
        throw new Error(`volumes[${idx}].cal_maxNeg must be a finite number.`);
      }
      layer.cal_minNeg = v.cal_minNeg;
      layer.cal_maxNeg = v.cal_maxNeg;
    }
    return layer;
  });

  let meshes: SceneBookmarkMesh[] | undefined;
  if (obj.meshes !== undefined) {
    if (!Array.isArray(obj.meshes) || obj.meshes.length > 16) {
      throw new Error("meshes must be an array of at most 16 items.");
    }
    meshes = obj.meshes.map((rawMesh, idx) => {
      if (!rawMesh || typeof rawMesh !== "object" || Array.isArray(rawMesh)) {
        throw new Error(`meshes[${idx}] must be an object.`);
      }
      const m = rawMesh as Record<string, unknown>;
      const path = validateWorkspaceRelativePath(m.path, `meshes[${idx}].path`);
      const out: SceneBookmarkMesh = { path };
      if (m.opacity !== undefined) {
        if (typeof m.opacity !== "number" || !Number.isFinite(m.opacity) || m.opacity < 0 || m.opacity > 1) {
          throw new Error(`meshes[${idx}].opacity must be in [0, 1].`);
        }
        out.opacity = m.opacity;
      }
      if (m.shader !== undefined) {
        if (typeof m.shader !== "string" || !VALID_MESH_SHADERS.has(m.shader)) {
          throw new Error(`meshes[${idx}].shader "${String(m.shader)}" is not supported.`);
        }
        out.shader = m.shader as MeshShaderName;
      }
      if (m.fiberRadius !== undefined) {
        if (
          typeof m.fiberRadius !== "number" ||
          !Number.isFinite(m.fiberRadius) ||
          m.fiberRadius < 0 ||
          m.fiberRadius > 10
        ) {
          throw new Error(`meshes[${idx}].fiberRadius must be in [0, 10].`);
        }
        out.fiberRadius = m.fiberRadius;
      }
      if (m.fiberColor !== undefined) {
        const normalized = m.fiberColor === "DPV" ? "DPV0" : m.fiberColor;
        if (typeof normalized !== "string" || !VALID_FIBER_COLOR_MODES.has(normalized)) {
          throw new Error(`meshes[${idx}].fiberColor "${String(m.fiberColor)}" is not supported.`);
        }
        out.fiberColor = normalized as FiberColorMode;
      }
      if (m.layers !== undefined) {
        if (!Array.isArray(m.layers) || m.layers.length > 8) {
          throw new Error(`meshes[${idx}].layers must be an array of at most 8 items.`);
        }
        out.layers = m.layers.map((rawLayer, lIdx) => {
          if (!rawLayer || typeof rawLayer !== "object" || Array.isArray(rawLayer)) {
            throw new Error(`meshes[${idx}].layers[${lIdx}] must be an object.`);
          }
          const l = rawLayer as Record<string, unknown>;
          const lPath = validateWorkspaceRelativePath(l.path, `meshes[${idx}].layers[${lIdx}].path`);
          const parsedLayer: SceneBookmarkMeshLayer = { path: lPath };
          if (l.colormap !== undefined) {
            if (typeof l.colormap !== "string" || !VALID_COLORMAPS.has(l.colormap)) {
              throw new Error(`meshes[${idx}].layers[${lIdx}].colormap "${String(l.colormap)}" is not supported.`);
            }
            parsedLayer.colormap = l.colormap;
          }
          if (l.opacity !== undefined) {
            if (typeof l.opacity !== "number" || !Number.isFinite(l.opacity) || l.opacity < 0 || l.opacity > 1) {
              throw new Error(`meshes[${idx}].layers[${lIdx}].opacity must be in [0, 1].`);
            }
            parsedLayer.opacity = l.opacity;
          }
          if (l.cal_min !== undefined) {
            if (typeof l.cal_min !== "number" || !Number.isFinite(l.cal_min)) {
              throw new Error(`meshes[${idx}].layers[${lIdx}].cal_min must be a finite number.`);
            }
            parsedLayer.cal_min = l.cal_min;
          }
          if (l.cal_max !== undefined) {
            if (typeof l.cal_max !== "number" || !Number.isFinite(l.cal_max)) {
              throw new Error(`meshes[${idx}].layers[${lIdx}].cal_max must be a finite number.`);
            }
            parsedLayer.cal_max = l.cal_max;
          }
          if (parsedLayer.cal_min !== undefined && parsedLayer.cal_max !== undefined && parsedLayer.cal_min >= parsedLayer.cal_max) {
            throw new Error(`meshes[${idx}].layers[${lIdx}].cal_min must be strictly less than cal_max.`);
          }
          return parsedLayer;
        });
      }
      return out;
    });
  }

  let clipPlane: [number, number, number] | undefined;
  if (obj.clipPlane !== undefined) {
    if (
      !Array.isArray(obj.clipPlane) ||
      obj.clipPlane.length !== 3 ||
      !obj.clipPlane.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      throw new Error("clipPlane must be a [depth, azimuth, elevation] tuple of finite numbers.");
    }
    const [depth, azi, elev] = obj.clipPlane as [number, number, number];
    if (depth < -1.5 || depth > 1.5 || azi < -360 || azi > 360 || elev < -90 || elev > 90) {
      throw new Error("clipPlane values out of range (depth [-1.5,1.5], azimuth [-360,360], elevation [-90,90]).");
    }
    clipPlane = [depth, azi, elev];
  }

  const atlasPath = obj.atlasPath !== undefined ? validateWorkspaceRelativePath(obj.atlasPath, "atlasPath") : undefined;
  const atlasLutPath = obj.atlasLutPath !== undefined ? validateWorkspaceRelativePath(obj.atlasLutPath, "atlasLutPath") : undefined;

  return {
    schemaVersion: SCENE_BOOKMARK_SCHEMA_VERSION,
    sliceType,
    crosshairMM,
    clipPlane,
    frame4D,
    volumes,
    meshes,
    atlasPath,
    atlasLutPath,
  };
}
