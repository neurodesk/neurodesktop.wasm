/**
 * Pure, zero-VM NIfTI-1 cluster parcellation mask & BIDS `*_dseg.tsv` LUT export
 * for NiiVue statistical cluster tables (Wave N1).
 *
 * Conventions:
 * - Refills labels `1..K` from each kept cluster's `peakLinearIdx` using the exact same
 *   26-connectivity and `testSupraThresholdVoxel` predicate as `findStatClusters`.
 * - Encodes a little-endian single-file NIfTI-1 volume with `datatype = INT16 (4)`,
 *   `bitpix = 16`, `intent_code = 1002` (`NIFTI_INTENT_LABEL`), `scl_slope = 1`, `scl_inter = 0`
 *   so NiiVue natively activates its discrete label shader and auto-calibrates `[0, K]`.
 * - When raw 348-byte source NIfTI-1 header bytes are available, copies/converts the source
 *   header verbatim (preserving exact `qform_code`, `sform_code`, quaternions, `srow_*`,
 *   `pixdim[0]` qfac, and `xyzt_units`) so Cohort `checkOverlayGeometry` matches identically.
 * - Allocates `<stem>_clusters_dseg.nii.gz` / `<stem>_clusters2_dseg.nii.gz` + sibling `.tsv`
 *   as an atomic naming pair without ever breaking the terminal `_dseg` BIDS suffix.
 */
import {
  isScalarVolume,
  scalingParams,
  type IntensityScaling,
  type NiiVueVolumeLike,
} from "./analysis.ts";
import {
  testSupraThresholdVoxel,
  type ClusterScanSnapshot,
  type ClusterTableResult,
} from "./clusters.ts";

export const COHORT_MAX_ALL_LABELS_PER_SCAN = 256;
export const NIFTI_DT_INT16 = 4;
export const NIFTI_INTENT_LABEL = 1002;

export interface ClusterLabelMaskResult {
  labels: Int16Array;
  nx: number;
  ny: number;
  nz: number;
  labeledClusterCount: number;
  maxLabel: number;
  truncated: boolean;
  totalClusters: number;
  exceedsCohortLabelCap: boolean;
}

export interface EncodedClusterNifti {
  bytes: Uint8Array;
  geometryPreservedFromRawHeader: boolean;
  warning?: string;
}

/**
 * Reconstructs a 3D `Int16Array` parcellation mask (native x-fastest order) with
 * background = `0` and each kept ranked cluster labeled `1..K` (`c.rank`).
 *
 * Verifies every refilled component's voxel count and peak index against `result.clusters`
 * so stale/mutated volumes are caught rather than silently exporting mismatched masks.
 */
export function labelStatClusters(
  vol: NiiVueVolumeLike,
  result: ClusterTableResult,
  snapshot?: ClusterScanSnapshot,
): ClusterLabelMaskResult {
  if (!vol || !vol.img || !vol.hdr?.dims) {
    throw new Error("Selected volume has no voxel data.");
  }
  if (!isScalarVolume(vol)) {
    throw new Error("Cluster mask export requires a scalar volume.");
  }
  if (vol.id !== result.volumeId) {
    throw new Error("Volume ID changed since cluster scan; re-run Find Clusters before exporting.");
  }
  if (snapshot) {
    if (snapshot.volumeId !== result.volumeId || vol.img !== snapshot.imgRef) {
      throw new Error("Volume data changed since cluster scan; re-run Find Clusters before exporting.");
    }
    if (
      snapshot.frame !== result.frame ||
      snapshot.threshold !== result.threshold ||
      snapshot.tailMode !== result.tailMode ||
      snapshot.minVoxels !== result.minVoxels
    ) {
      throw new Error("Cluster scan parameters do not match snapshot; re-run Find Clusters.");
    }
  }
  if (result.error) {
    throw new Error(`Cannot export cluster mask from errored scan: ${result.error}`);
  }
  if (!result.clusters.length) {
    throw new Error("No clusters available to export.");
  }
  if (result.clusters.length > 32767) {
    throw new Error("Cluster count exceeds INT16 label limit (32767).");
  }

  const nx = Math.floor(vol.hdr.dims[1] ?? 0);
  const ny = Math.floor(vol.hdr.dims[2] ?? 0);
  const nz = Math.floor(vol.hdr.dims[3] ?? 0);
  if (nx <= 0 || ny <= 0 || nz <= 0) {
    throw new Error("Volume has invalid 3D dimensions.");
  }
  const nVox3D = nx * ny * nz;
  const loadedFrames = Math.floor(vol.img.length / nVox3D);
  if (result.frame < 0 || result.frame >= loadedFrames) {
    throw new Error("Cluster scan frame is out of range for the current volume.");
  }
  const frameOffset = result.frame * nVox3D;
  const { slope, inter } = scalingParams(vol, snapshot?.scalingOverride);
  const img = vol.img;
  const threshold = result.threshold;
  if (!Number.isFinite(threshold) || !(threshold > 0)) {
    throw new Error("Cluster scan threshold must be a finite number greater than 0.");
  }

  const strideZ = nx * ny;
  const labels = new Int16Array(nVox3D);
  const visited = new Uint8Array(nVox3D);
  const queue = new Int32Array(nVox3D);
  let maxLabel = 0;

  for (const cluster of result.clusters) {
    const labelId = cluster.rank;
    if (!Number.isInteger(labelId) || labelId < 1 || labelId > 32767) {
      throw new Error(`Invalid cluster rank for INT16 label export: ${labelId}`);
    }
    const seedIdx = cluster.peakLinearIdx;
    if (!Number.isInteger(seedIdx) || seedIdx < 0 || seedIdx >= nVox3D) {
      throw new Error("Volume dimensions changed since cluster scan; re-run Find Clusters.");
    }
    const isPos = cluster.sign === "+";
    const bit = isPos ? 1 : 2;
    if ((visited[seedIdx] & bit) !== 0) {
      throw new Error("Volume data changed since cluster scan (overlapping cluster seeds).");
    }
    const seedVal = testSupraThresholdVoxel(img[frameOffset + seedIdx], slope, inter, threshold, isPos);
    if (seedVal === undefined) {
      throw new Error("Volume data changed since cluster scan; re-run Find Clusters.");
    }

    visited[seedIdx] |= bit;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = seedIdx;

    let count = 0;
    let peakAbs = Math.abs(seedVal);
    let peakIdx = seedIdx;

    while (qHead < qTail) {
      const cur = queue[qHead++];
      labels[cur] = labelId;
      count++;

      const curVal = slope * img[frameOffset + cur] + inter;
      const curAbs = Math.abs(curVal);
      if (curAbs > peakAbs || (curAbs === peakAbs && cur < peakIdx)) {
        peakAbs = curAbs;
        peakIdx = cur;
      }

      const ck = Math.floor(cur / strideZ);
      const rem = cur - ck * strideZ;
      const cj = Math.floor(rem / nx);
      const ci = rem - cj * nx;

      const kMin = ck > 0 ? ck - 1 : 0;
      const kMax = ck + 1 < nz ? ck + 1 : nz - 1;
      const jMin = cj > 0 ? cj - 1 : 0;
      const jMax = cj + 1 < ny ? cj + 1 : ny - 1;
      const iMin = ci > 0 ? ci - 1 : 0;
      const iMax = ci + 1 < nx ? ci + 1 : nx - 1;

      for (let nk = kMin; nk <= kMax; nk++) {
        const nkOff = nk * strideZ;
        for (let nj = jMin; nj <= jMax; nj++) {
          const nkjOff = nkOff + nj * nx;
          for (let ni = iMin; ni <= iMax; ni++) {
            const nIdx = nkjOff + ni;
            if ((visited[nIdx] & bit) !== 0) continue;
            if (testSupraThresholdVoxel(img[frameOffset + nIdx], slope, inter, threshold, isPos) === undefined) continue;
            visited[nIdx] |= bit;
            queue[qTail++] = nIdx;
          }
        }
      }
    }

    if (count !== cluster.voxelCount || peakIdx !== cluster.peakLinearIdx) {
      throw new Error("Volume data changed since cluster scan; re-run Find Clusters before exporting.");
    }
    if (labelId > maxLabel) maxLabel = labelId;
  }

  return {
    labels,
    nx,
    ny,
    nz,
    labeledClusterCount: result.clusters.length,
    maxLabel,
    truncated: result.truncated,
    totalClusters: result.totalClusters,
    exceedsCohortLabelCap: result.clusters.length > COHORT_MAX_ALL_LABELS_PER_SCAN,
  };
}

/**
 * Copies a raw 348-byte NIfTI-1 header into a canonical little-endian 348-byte buffer,
 * byte-swapping all numeric header fields if the source header was big-endian.
 * Returns `undefined` if `raw` is not a valid 348-byte NIfTI-1 header.
 */
export function normalizeRawNifti1HeaderToLittleEndian(raw: Uint8Array | undefined): Uint8Array | undefined {
  if (!raw || raw.byteLength < 348) return undefined;
  const srcDv = new DataView(raw.buffer, raw.byteOffset, 348);
  const leSize = srcDv.getInt32(0, true);
  const beSize = srcDv.getInt32(0, false);
  let srcLe: boolean;
  if (leSize === 348) {
    srcLe = true;
  } else if (beSize === 348) {
    srcLe = false;
  } else {
    return undefined;
  }

  const out = new Uint8Array(348);
  if (srcLe) {
    out.set(raw.subarray(0, 348), 0);
    return out;
  }

  // Convert big-endian NIfTI-1 header fields cleanly to little-endian.
  const dstDv = new DataView(out.buffer);
  dstDv.setInt32(0, 348, true);
  out.set(raw.subarray(4, 39), 4); // data_type, db_name, regular, dim_info
  out[39] = raw[39]; // dim_info
  for (let i = 0; i < 8; i++) dstDv.setInt16(40 + i * 2, srcDv.getInt16(40 + i * 2, false), true);
  dstDv.setFloat32(56, srcDv.getFloat32(56, false), true); // intent_p1
  dstDv.setFloat32(60, srcDv.getFloat32(60, false), true); // intent_p2
  dstDv.setFloat32(64, srcDv.getFloat32(64, false), true); // intent_p3
  dstDv.setInt16(68, srcDv.getInt16(68, false), true); // intent_code
  dstDv.setInt16(70, srcDv.getInt16(70, false), true); // datatype
  dstDv.setInt16(72, srcDv.getInt16(72, false), true); // bitpix
  dstDv.setInt16(74, srcDv.getInt16(74, false), true); // slice_start
  for (let i = 0; i < 8; i++) dstDv.setFloat32(76 + i * 4, srcDv.getFloat32(76 + i * 4, false), true); // pixdim[0..7]
  dstDv.setFloat32(108, srcDv.getFloat32(108, false), true); // vox_offset
  dstDv.setFloat32(112, srcDv.getFloat32(112, false), true); // scl_slope
  dstDv.setFloat32(116, srcDv.getFloat32(116, false), true); // scl_inter
  dstDv.setInt16(120, srcDv.getInt16(120, false), true); // slice_end
  out[122] = raw[122]; // slice_code
  out[123] = raw[123]; // xyzt_units
  dstDv.setFloat32(124, srcDv.getFloat32(124, false), true); // cal_max
  dstDv.setFloat32(128, srcDv.getFloat32(128, false), true); // cal_min
  dstDv.setFloat32(132, srcDv.getFloat32(132, false), true); // slice_duration
  dstDv.setFloat32(136, srcDv.getFloat32(136, false), true); // toffset
  dstDv.setInt32(140, srcDv.getInt32(140, false), true); // glmax
  dstDv.setInt32(144, srcDv.getInt32(144, false), true); // glmin
  out.set(raw.subarray(148, 252), 148); // descrip (80) + aux_file (24)
  dstDv.setInt16(252, srcDv.getInt16(252, false), true); // qform_code
  dstDv.setInt16(254, srcDv.getInt16(254, false), true); // sform_code
  for (let i = 0; i < 6; i++) dstDv.setFloat32(256 + i * 4, srcDv.getFloat32(256 + i * 4, false), true); // quatern + qoffset
  for (let i = 0; i < 12; i++) dstDv.setFloat32(280 + i * 4, srcDv.getFloat32(280 + i * 4, false), true); // srow_x/y/z
  out.set(raw.subarray(328, 348), 328); // intent_name (16) + magic (4)
  return out;
}

/**
 * Encodes a 3D `Int16Array` cluster label mask into an uncompressed little-endian
 * single-file NIfTI-1 byte buffer (`vox_offset = 352`, `datatype = INT16`, `intent_code = 1002`).
 */
export function encodeNifti1LabelVolume(opts: {
  labels: Int16Array;
  nx: number;
  ny: number;
  nz: number;
  maxLabel: number;
  rawSourceHeader?: Uint8Array;
  fallbackHdr?: NiiVueVolumeLike["hdr"] & {
    qform_code?: number;
    sform_code?: number;
  };
  descrip?: string;
}): EncodedClusterNifti {
  const { labels, nx, ny, nz, maxLabel, rawSourceHeader, fallbackHdr } = opts;
  const nVox3D = nx * ny * nz;
  if (nx <= 0 || ny <= 0 || nz <= 0 || nx > 32767 || ny > 32767 || nz > 32767) {
    throw new Error(`Invalid NIfTI-1 3D dimensions: ${nx}x${ny}x${nz}`);
  }
  if (labels.length !== nVox3D) {
    throw new Error(`Label array length (${labels.length}) does not match ${nx}x${ny}x${nz} (${nVox3D}).`);
  }

  const out = new Uint8Array(352 + nVox3D * 2);
  const dv = new DataView(out.buffer);
  const copiedHeader = normalizeRawNifti1HeaderToLittleEndian(rawSourceHeader);
  let geometryPreservedFromRawHeader = false;
  let warning: string | undefined;

  if (copiedHeader) {
    out.set(copiedHeader, 0);
    geometryPreservedFromRawHeader = true;
    // Preserve spatial unit bits (low 3 bits); clear temporal units since output is 3D.
    out[123] = copiedHeader[123] & 0x07;
  } else {
    dv.setInt32(0, 348, true);
    const pix = fallbackHdr?.pixDims;
    const px = Number.isFinite(pix?.[1]) && Math.abs(pix![1]) > 0 ? Math.abs(pix![1]) : 1;
    const py = Number.isFinite(pix?.[2]) && Math.abs(pix![2]) > 0 ? Math.abs(pix![2]) : 1;
    const pz = Number.isFinite(pix?.[3]) && Math.abs(pix![3]) > 0 ? Math.abs(pix![3]) : 1;
    dv.setFloat32(76, 1, true); // pixdim[0] qfac = +1
    dv.setFloat32(80, px, true);
    dv.setFloat32(84, py, true);
    dv.setFloat32(88, pz, true);
    out[123] = typeof fallbackHdr?.xyzt_units === "number" ? (fallbackHdr.xyzt_units & 0x07) : 2; // NIFTI_UNITS_MM

    const a = fallbackHdr?.affine;
    const hasAffine =
      Array.isArray(a) &&
      a.length >= 3 &&
      a[0]?.length >= 4 &&
      a[1]?.length >= 4 &&
      a[2]?.length >= 4 &&
      a.slice(0, 3).every((row) => row.slice(0, 4).every((v) => Number.isFinite(v)));

    const sCode = Math.max(
      typeof fallbackHdr?.sform_code === "number" && fallbackHdr.sform_code > 0 ? Math.floor(fallbackHdr.sform_code) : 0,
      typeof fallbackHdr?.qform_code === "number" && fallbackHdr.qform_code > 0 ? Math.floor(fallbackHdr.qform_code) : 0,
      1,
    );
    dv.setInt16(252, 0, true); // qform_code = 0 (sform-only fallback)
    dv.setInt16(254, sCode, true);
    if (hasAffine) {
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 4; c++) {
          dv.setFloat32(280 + (r * 4 + c) * 4, a![r][c], true);
        }
      }
    } else {
      dv.setFloat32(280, px, true);
      dv.setFloat32(300, py, true);
      dv.setFloat32(320, pz, true);
    }
    warning =
      "Source lacked raw NIfTI-1 header bytes; exported sform from viewer display affine (Cohort pairing may not match if source used a conflicting qform/sform).";
  }

  // Patch required NIfTI-1 label-volume fields in little-endian.
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true); // dim[0] = 3D
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(50, 1, true);
  dv.setInt16(52, 1, true);
  dv.setInt16(54, 1, true);
  // Clear 4D..7D pixdim fields for 3D label mask.
  dv.setFloat32(92, 0, true);
  dv.setFloat32(96, 0, true);
  dv.setFloat32(100, 0, true);
  dv.setFloat32(104, 0, true);

  dv.setInt16(68, NIFTI_INTENT_LABEL, true);
  dv.setInt16(70, NIFTI_DT_INT16, true);
  dv.setInt16(72, 16, true);
  dv.setFloat32(108, 352, true); // vox_offset
  dv.setFloat32(112, 1, true); // scl_slope
  dv.setFloat32(116, 0, true); // scl_inter
  dv.setFloat32(124, Math.max(1, maxLabel), true); // cal_max
  dv.setFloat32(128, 0, true); // cal_min
  dv.setInt32(140, maxLabel, true); // glmax
  dv.setInt32(144, 0, true); // glmin

  // Write descrip (bytes 148..227, 80 bytes NUL-padded).
  const descrip = (opts.descrip ?? `Neurodesk NiiVue clusters (K=${maxLabel})`).slice(0, 79);
  out.fill(0, 148, 228);
  for (let i = 0; i < descrip.length; i++) {
    const code = descrip.charCodeAt(i);
    out[148 + i] = code >= 0x20 && code <= 0x7e ? code : 0x20;
  }

  // Write intent_name (bytes 328..343) = "clusters_dseg\0".
  const intentName = "clusters_dseg";
  out.fill(0, 328, 344);
  for (let i = 0; i < intentName.length; i++) out[328 + i] = intentName.charCodeAt(i);

  // Single-file NIfTI-1 magic "n+1\0" at bytes 344..347 and 4 zero extension bytes 348..351.
  out[344] = 0x6e; // 'n'
  out[345] = 0x2b; // '+'
  out[346] = 0x31; // '1'
  out[347] = 0x00;
  out[348] = 0;
  out[349] = 0;
  out[350] = 0;
  out[351] = 0;

  // Write little-endian INT16 voxel payload.
  for (let i = 0; i < nVox3D; i++) {
    dv.setInt16(352 + i * 2, labels[i], true);
  }

  return { bytes: out, geometryPreservedFromRawHeader, warning };
}

/**
 * Formats a BIDS `*_clusters_dseg.tsv` label lookup table compatible with
 * Cohort `dseg_all_labels` (`parseLabelLut` reads `index` and `name`).
 * Uses `pos`/`neg` in `sign` (never bare `-`) and raw shortest round-trip numbers (`n/a` for non-finite).
 */
export function formatClusterDsegTsv(result: ClusterTableResult): string {
  const fmtNum = (n: number): string => (Number.isFinite(n) ? String(n) : "n/a");
  const lines = [
    ["index", "name", "sign", "voxels", "peak_val", "peak_x_mm", "peak_y_mm", "peak_z_mm"].join("\t"),
  ];
  for (const c of result.clusters) {
    const signStr = c.sign === "+" ? "pos" : "neg";
    const name = `cluster_${String(c.rank).padStart(3, "0")}_${signStr}`;
    lines.push(
      [
        String(c.rank),
        name,
        signStr,
        String(c.voxelCount),
        fmtNum(c.peakValue),
        fmtNum(c.peakWorldMm[0]),
        fmtNum(c.peakWorldMm[1]),
        fmtNum(c.peakWorldMm[2]),
      ].join("\t"),
    );
  }
  return `${lines.join("\n")}\n`;
}

function stripVolumeExtension(pathOrName: string): string {
  return pathOrName
    .replace(/\.nii\.gz$/i, "")
    .replace(/\.(nii|hdr|img|mgz|mgh|nrrd|nhdr|mhd|head|brik(\.gz)?)$/i, "");
}

/**
 * Allocates an unused pair of workspace paths (`<base>_clusters_dseg.nii.gz` + sibling `.tsv`)
 * keeping any numeric collision suffix BEFORE `_dseg` so BIDS `classifyOverlayRule` and
 * Cohort `dseg_all_labels` always recognize the exported mask and LUT.
 */
export async function allocateClusterDsegPaths(
  sourceWorkspacePath: string | undefined,
  sourceName: string,
  exists: (path: string) => Promise<boolean>,
  ext: ".nii.gz" | ".nii" = ".nii.gz",
): Promise<{ niftiPath: string; tsvPath: string }> {
  const cleanedSource = (sourceWorkspacePath ?? "").replace(/^\/+/, "");
  let dir = "";
  let fileBase = "";
  if (cleanedSource) {
    const slash = cleanedSource.lastIndexOf("/");
    if (slash >= 0) {
      dir = cleanedSource.slice(0, slash);
      fileBase = cleanedSource.slice(slash + 1);
    } else {
      fileBase = cleanedSource;
    }
  } else {
    fileBase = sourceName.replace(/[\\/]/g, "_") || "statmap";
  }

  let stem = stripVolumeExtension(fileBase).replace(/[^A-Za-z0-9._-]+/g, "_") || "statmap";
  // Strip trailing `_dseg` if user ran clusters on an existing dseg file so we don't duplicate it.
  stem = stem.replace(/_dseg$/i, "") || "statmap";
  const prefix = dir ? `${dir}/${stem}` : stem;

  for (let n = 1; n <= 999; n++) {
    const tag = n === 1 ? "clusters" : `clusters${n}`;
    const niftiPath = `${prefix}_${tag}_dseg${ext}`;
    const tsvPath = `${prefix}_${tag}_dseg.tsv`;
    const [niftiTaken, tsvTaken] = await Promise.all([exists(niftiPath), exists(tsvPath)]);
    if (!niftiTaken && !tsvTaken) {
      return { niftiPath, tsvPath };
    }
  }
  throw new Error("Could not find an unused cluster mask filename (checked 999 suffixes).");
}

/**
 * Computes NiiVue display calibration values for "Apply to Display" on the scanned cluster volume,
 * translating the cluster threshold from `scalingOverride` units into NiiVue's display units
 * (`vol.hdr.scl_slope` / `scl_inter`) while handling negative slopes and single-tail suppression.
 */
export function computeClusterDisplayParams(
  vol: NiiVueVolumeLike & { global_max?: number; cal_max?: number },
  result: ClusterTableResult,
  scalingOverride?: IntensityScaling,
): {
  calMin: number;
  calMax: number;
  colormapNegative: string;
  calMinNeg: number;
  calMaxNeg: number;
  slopeFlipped: boolean;
} {
  const override = scalingParams(vol, scalingOverride);
  const display = scalingParams(vol, undefined);
  const toDisplay = (v: number): number => {
    const raw = (v - override.inter) / (override.slope !== 0 ? override.slope : 1);
    return display.slope * raw + display.inter;
  };

  let maxAbsPeak = result.threshold;
  for (const c of result.clusters) {
    const a = Math.abs(c.peakValue);
    if (Number.isFinite(a) && a > maxAbsPeak) maxAbsPeak = a;
  }

  const posLow = toDisplay(result.threshold);
  const posHigh = toDisplay(maxAbsPeak);
  const negHigh = toDisplay(-result.threshold);
  const negLow = toDisplay(-maxAbsPeak);
  const slopeFlipped = override.slope * display.slope < 0;

  const ensureSpan = (lo: number, hi: number): [number, number] => {
    const minV = Math.min(lo, hi);
    const maxV = Math.max(lo, hi);
    if (maxV <= minV) {
      const bump = Math.max(1e-5, Math.abs(minV) * 1e-4);
      return [minV, minV + bump];
    }
    return [minV, maxV];
  };

  const [dispPosMin, dispPosMax] = slopeFlipped
    ? ensureSpan(negLow, negHigh)
    : ensureSpan(posLow, posHigh);
  const [dispNegMin, dispNegMax] = slopeFlipped
    ? ensureSpan(posLow, posHigh)
    : ensureSpan(negLow, negHigh);

  const effectiveTail =
    !slopeFlipped
      ? result.tailMode
      : result.tailMode === "positive"
        ? "negative"
        : result.tailMode === "negative"
          ? "positive"
          : "two-sided";

  if (effectiveTail === "positive") {
    return {
      calMin: dispPosMin,
      calMax: dispPosMax,
      colormapNegative: "",
      calMinNeg: Number.NaN,
      calMaxNeg: Number.NaN,
      slopeFlipped,
    };
  }
  if (effectiveTail === "two-sided") {
    return {
      calMin: dispPosMin,
      calMax: dispPosMax,
      colormapNegative: "winter",
      calMinNeg: dispNegMin,
      calMaxNeg: dispNegMax,
      slopeFlipped,
    };
  }
  // Negative-only: push positive cal_min above global_max so positive voxels stay uncolored.
  const gMax = Number.isFinite(vol.global_max)
    ? vol.global_max!
    : Number.isFinite(vol.cal_max)
      ? vol.cal_max!
      : dispPosMax;
  const suppressBase = Math.max(gMax, dispPosMax, 0) + Math.max(1, Math.abs(gMax) * 0.1 + 1e-3);
  return {
    calMin: suppressBase,
    calMax: suppressBase + 1,
    colormapNegative: "winter",
    calMinNeg: dispNegMin,
    calMaxNeg: dispNegMax,
    slopeFlipped,
  };
}
