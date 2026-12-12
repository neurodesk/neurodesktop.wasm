/**
 * Zero-VM, zero-network deterministic 3D browser brain-mask extraction fast path
 * for NiiVue volumes:
 *   1. 256-bin Otsu intensity threshold over finite voxels in the active 3D frame.
 *   2. 6-connected 3D largest connected component (removes detached skull/background noise).
 *   3. 6-connected 3D exterior flood-fill hole filling (fills enclosed ventricles/cavities
 *      without distorting the outer cortical boundary).
 *   4. Geometry-preserving NIfTI-1 INT16 label export (`*_brainmask.nii.gz`) reusing
 *      `encodeNifti1LabelVolume` and `gzipNiftiBytes`.
 */
import {
  isScalarVolume,
  scalingParams,
  spatialUnitToMm,
  type IntensityScaling,
  type NiiVueVolumeLike,
} from "./analysis.ts";
import { encodeNifti1LabelVolume } from "./cluster-export.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { decodeNifti1Volume, gunzipNiftiIfNeeded } from "./nifti1-io.ts";
import { gzipNiftiBytes } from "./view-sidecars.ts";

export const MAX_BRAIN_MASK_VOXELS = 32_000_000;

export interface BrainMaskResult {
  mask: Int16Array;
  nx: number;
  ny: number;
  nz: number;
  threshold: number;
  brainVoxels: number;
  holesFilled: number;
  totalVoxels: number;
  voxelVolumeMm3: number;
  brainVolumeMl: number;
  fraction: number;
}

export interface BrainMaskSaveResult {
  maskPath: string;
  threshold: number;
  brainVoxels: number;
  holesFilled: number;
  brainVolumeMl: number;
  bytes: number;
  geometryPreservedFromRawHeader: boolean;
  addedAsOverlay: boolean;
}

/** Computes a deterministic 256-bin Otsu intensity threshold over finite scalar values. */
export function computeOtsuThreshold(
  values: ArrayLike<number>,
  offset: number,
  count: number,
  slope: number,
  inter: number,
  numBins = 256,
): { threshold: number; minVal: number; maxVal: number; finiteCount: number } {
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  let finiteCount = 0;

  for (let i = 0; i < count; i++) {
    const raw = values[offset + i];
    const v = raw * slope + inter;
    if (!Number.isFinite(v)) continue;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
    finiteCount++;
  }

  if (finiteCount === 0 || !Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    throw new Error("Volume contains no finite voxels for brain mask extraction.");
  }
  if (maxVal <= minVal) {
    throw new Error("Volume intensity is constant; cannot compute an Otsu brain mask threshold.");
  }

  const bins = Math.max(16, Math.min(1024, Math.trunc(numBins)));
  const hist = new Uint32Array(bins);
  const scale = bins / (maxVal - minVal);

  for (let i = 0; i < count; i++) {
    const raw = values[offset + i];
    const v = raw * slope + inter;
    if (!Number.isFinite(v)) continue;
    const b = Math.max(0, Math.min(bins - 1, Math.floor((v - minVal) * scale)));
    hist[b] += 1;
  }

  let totalSum = 0;
  for (let b = 0; b < bins; b++) {
    totalSum += b * hist[b];
  }

  let weightBg = 0;
  let sumBg = 0;
  let bestVariance = -1;
  let bestBinSum = 0;
  let bestBinCount = 0;

  for (let b = 0; b < bins - 1; b++) {
    weightBg += hist[b];
    if (weightBg === 0) continue;
    const weightFg = finiteCount - weightBg;
    if (weightFg === 0) break;
    sumBg += b * hist[b];
    const meanBg = sumBg / weightBg;
    const meanFg = (totalSum - sumBg) / weightFg;
    const diff = meanBg - meanFg;
    const betweenVar = weightBg * weightFg * diff * diff;
    const tol = Math.max(1e-12, Math.abs(bestVariance) * 1e-12);
    if (betweenVar > bestVariance + tol) {
      bestVariance = betweenVar;
      bestBinSum = b;
      bestBinCount = 1;
    } else if (Math.abs(betweenVar - bestVariance) <= tol) {
      bestBinSum += b;
      bestBinCount += 1;
    }
  }

  const bestBin = bestBinCount > 0 ? bestBinSum / bestBinCount : 0;
  // Split threshold at the mean upper bin edge so background stays < threshold and foreground is >= threshold.
  const threshold = minVal + ((bestBin + 1) / bins) * (maxVal - minVal);
  return { threshold, minVal, maxVal, finiteCount };
}

/**
 * Computes a deterministic 3D binary brain mask (`0`/`1` `Int16Array`, x-fastest native order):
 * Otsu threshold -> 6-connected largest 3D component -> 6-connected exterior flood-fill hole fill.
 */
export function computeBrainMask3D(
  vol: NiiVueVolumeLike,
  options: {
    frame?: number;
    scalingOverride?: IntensityScaling;
    fillHoles?: boolean;
  } = {},
): BrainMaskResult {
  if (!vol || !vol.img || !vol.hdr?.dims) {
    throw new Error("Selected volume has no voxel data.");
  }
  if (!isScalarVolume(vol)) {
    throw new Error("Brain mask extraction requires a scalar 3D/4D volume.");
  }

  const nx = Math.floor(vol.hdr.dims[1] ?? 0);
  const ny = Math.floor(vol.hdr.dims[2] ?? 0);
  const nz = Math.floor(vol.hdr.dims[3] ?? 0);
  if (nx <= 0 || ny <= 0 || nz <= 0) {
    throw new Error("Volume has invalid 3D dimensions.");
  }
  const nVox = nx * ny * nz;
  if (nVox > MAX_BRAIN_MASK_VOXELS) {
    throw new Error(`Volume has ${nVox.toLocaleString()} voxels (limit ${MAX_BRAIN_MASK_VOXELS.toLocaleString()}).`);
  }

  const loadedFrames = Math.max(1, Math.floor(vol.img.length / nVox));
  const frame = Math.max(0, Math.min(loadedFrames - 1, Math.trunc(options.frame ?? 0)));
  const frameOffset = frame * nVox;
  if (frameOffset + nVox > vol.img.length) {
    throw new Error("Volume voxel buffer is shorter than declared header dimensions.");
  }

  const { slope, inter } = scalingParams(vol, options.scalingOverride);
  const { threshold } = computeOtsuThreshold(vol.img, frameOffset, nVox, slope, inter);

  // Step 1: Foreground binary mask from Otsu threshold (threshold is the upper edge of bestBin,
  // so values >= threshold map to bins > bestBin and classify as foreground).
  const fg = new Uint8Array(nVox);
  for (let i = 0; i < nVox; i++) {
    const v = vol.img[frameOffset + i] * slope + inter;
    if (Number.isFinite(v) && v >= threshold) {
      fg[i] = 1;
    }
  }

  // Step 2: 6-connected 3D largest connected component (iterative BFS)
  const strideZ = nx * ny;
  const labels = new Int32Array(nVox);
  const queue = new Int32Array(nVox);
  let nextLabel = 0;
  let bestLabel = 0;
  let bestSize = 0;

  for (let i = 0; i < nVox; i++) {
    if (fg[i] === 0 || labels[i] !== 0) continue;
    nextLabel += 1;
    let head = 0;
    let tail = 0;
    labels[i] = nextLabel;
    queue[tail++] = i;
    while (head < tail) {
      const idx = queue[head++];
      const z = Math.floor(idx / strideZ);
      const rem = idx - z * strideZ;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;

      if (x > 0) {
        const n = idx - 1;
        if (fg[n] && labels[n] === 0) { labels[n] = nextLabel; queue[tail++] = n; }
      }
      if (x + 1 < nx) {
        const n = idx + 1;
        if (fg[n] && labels[n] === 0) { labels[n] = nextLabel; queue[tail++] = n; }
      }
      if (y > 0) {
        const n = idx - nx;
        if (fg[n] && labels[n] === 0) { labels[n] = nextLabel; queue[tail++] = n; }
      }
      if (y + 1 < ny) {
        const n = idx + nx;
        if (fg[n] && labels[n] === 0) { labels[n] = nextLabel; queue[tail++] = n; }
      }
      if (z > 0) {
        const n = idx - strideZ;
        if (fg[n] && labels[n] === 0) { labels[n] = nextLabel; queue[tail++] = n; }
      }
      if (z + 1 < nz) {
        const n = idx + strideZ;
        if (fg[n] && labels[n] === 0) { labels[n] = nextLabel; queue[tail++] = n; }
      }
    }
    if (tail > bestSize) {
      bestSize = tail;
      bestLabel = nextLabel;
    }
  }

  const mask = new Int16Array(nVox);
  if (bestLabel === 0) {
    throw new Error("No foreground brain voxels survived thresholding.");
  }
  for (let i = 0; i < nVox; i++) {
    if (labels[i] === bestLabel) mask[i] = 1;
  }

  // Step 3: 6-connected exterior flood-fill from all 6 volume boundary faces to fill enclosed interior holes
  let holesFilled = 0;
  if (options.fillHoles !== false) {
    const exterior = new Uint8Array(nVox);
    let head = 0;
    let tail = 0;
    const seed = (idx: number) => {
      if (mask[idx] === 0 && exterior[idx] === 0) {
        exterior[idx] = 1;
        queue[tail++] = idx;
      }
    };

    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        seed(y * nx + x);
        if (nz > 1) seed((nz - 1) * strideZ + y * nx + x);
      }
    }
    for (let z = 0; z < nz; z++) {
      const zOff = z * strideZ;
      for (let x = 0; x < nx; x++) {
        seed(zOff + x);
        if (ny > 1) seed(zOff + (ny - 1) * nx + x);
      }
      for (let y = 0; y < ny; y++) {
        seed(zOff + y * nx);
        if (nx > 1) seed(zOff + y * nx + (nx - 1));
      }
    }

    while (head < tail) {
      const idx = queue[head++];
      const z = Math.floor(idx / strideZ);
      const rem = idx - z * strideZ;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;

      if (x > 0) seed(idx - 1);
      if (x + 1 < nx) seed(idx + 1);
      if (y > 0) seed(idx - nx);
      if (y + 1 < ny) seed(idx + nx);
      if (z > 0) seed(idx - strideZ);
      if (z + 1 < nz) seed(idx + strideZ);
    }

    for (let i = 0; i < nVox; i++) {
      if (mask[i] === 0 && exterior[i] === 0) {
        mask[i] = 1;
        holesFilled += 1;
      }
    }
  }

  const brainVoxels = bestSize + holesFilled;
  const pixDims = vol.hdr.pixDims;
  const unitScale = spatialUnitToMm(vol.hdr.xyzt_units);
  const dx = Math.abs(pixDims?.[1] || 1) * unitScale;
  const dy = Math.abs(pixDims?.[2] || 1) * unitScale;
  const dz = Math.abs(pixDims?.[3] || 1) * unitScale;
  const voxelVolumeMm3 = dx * dy * dz;
  const brainVolumeMl = (brainVoxels * voxelVolumeMm3) / 1000;

  return {
    mask,
    nx,
    ny,
    nz,
    threshold,
    brainVoxels,
    holesFilled,
    totalVoxels: nVox,
    voxelVolumeMm3,
    brainVolumeMl,
    fraction: brainVoxels / nVox,
  };
}

/** Computes a deterministic 3D brain mask and saves it as a geometry-preserving NIfTI-1 file in non-mounted in-memory `/data`. */
export async function saveBrainMaskArtifact(options: {
  io: NiivueHostIO;
  vol: NiiVueVolumeLike & {
    id: string;
    name?: string;
    hdr?: NiiVueVolumeLike["hdr"] & { qform_code?: number; sform_code?: number };
  };
  rawSourceHeader?: Uint8Array;
  srcWsPath?: string;
  scalingOverride?: IntensityScaling;
  frame?: number;
}): Promise<Omit<BrainMaskSaveResult, "addedAsOverlay">> {
  const { io, vol, rawSourceHeader, srcWsPath, scalingOverride, frame } = options;
  const writer = io.commitMemoryFile ?? io.writeFile;
  if (!writer) throw new Error("Workspace writeFile bridge is not available.");

  // Capture mount redirection BEFORE any await so mid-flight unmounts never lose derivatives/<mount>/ isolation.
  // When committing atomically to memory (`io.commitMemoryFile`), redirect BOTH read-only and writable mounts.
  const mapOut = io.commitMemoryFile ? (io.memoryOutputPathFor ?? io.outputPathFor) : io.outputPathFor;
  const baseRaw = srcWsPath ?? vol.name ?? "volume";
  const redirectedInfo = srcWsPath && mapOut ? mapOut(srcWsPath) : undefined;
  const redirected = redirectedInfo ? redirectedInfo.path : baseRaw;

  const result = computeBrainMask3D(vol, { frame, scalingOverride, fillHoles: true });
  const encoded = encodeNifti1LabelVolume({
    labels: result.mask,
    nx: result.nx,
    ny: result.ny,
    nz: result.nz,
    maxLabel: 1,
    rawSourceHeader,
    fallbackHdr: vol.hdr,
  });

  const canGzip = typeof CompressionStream === "function";
  const outBytes = canGzip ? await gzipNiftiBytes(encoded.bytes) : encoded.bytes;
  const ext = canGzip ? ".nii.gz" : ".nii";

  const slash = redirected.lastIndexOf("/");
  const rawDir = slash >= 0 ? redirected.slice(0, slash) : "derivatives";
  const mappedDir = !redirectedInfo?.redirected && mapOut && rawDir ? mapOut(rawDir) : undefined;
  const dir = mappedDir?.redirected ? mappedDir.path : rawDir;
  const baseName = slash >= 0 ? redirected.slice(slash + 1) : redirected;
  const stem = baseName.replace(/\.(nii(\.gz)?|mgz|mgh|mif(\.gz)?|nrrd|mha)$/i, "") || "volume";
  const desired = `${stem}_brainmask${ext}`;
  const rawDest = io.uniquePath ? await io.uniquePath(dir, desired) : (dir ? `${dir}/${desired}` : desired);
  const maskPath = !redirectedInfo?.redirected && !mappedDir?.redirected && mapOut ? mapOut(rawDest).path : rawDest;

  await writer(maskPath, outBytes);

  return {
    maskPath,
    threshold: result.threshold,
    brainVoxels: result.brainVoxels,
    holesFilled: result.holesFilled,
    brainVolumeMl: result.brainVolumeMl,
    bytes: outBytes.byteLength,
    geometryPreservedFromRawHeader: encoded.geometryPreservedFromRawHeader,
  };
}

/**
 * Headless Zero-VM 3D brain-mask extraction directly from raw `.nii` or `.nii.gz` bytes
 * (used by Jupyternaut `neurodesk_run_brain_mask` without requiring an open NiiVue canvas).
 */
export async function computeBrainMaskNiftiBytes(
  rawBytes: Uint8Array,
  options?: { gzip?: boolean },
): Promise<{
  bytes: Uint8Array;
  gzipped: boolean;
  result: BrainMaskResult;
  geometryPreservedFromRawHeader: boolean;
}> {
  const unpacked = await gunzipNiftiIfNeeded(rawBytes);
  const { vol, rawHeader } = decodeNifti1Volume(unpacked);
  const result = computeBrainMask3D(vol, { frame: 0, fillHoles: true });
  const encoded = encodeNifti1LabelVolume({
    labels: result.mask,
    nx: result.nx,
    ny: result.ny,
    nz: result.nz,
    maxLabel: 1,
    rawSourceHeader: rawHeader,
    fallbackHdr: vol.hdr,
  });
  const wantGzip = options?.gzip !== false;
  const canGzip = wantGzip && typeof CompressionStream === "function";
  const bytes = canGzip ? await gzipNiftiBytes(encoded.bytes) : encoded.bytes;
  return {
    bytes,
    gzipped: canGzip,
    result,
    geometryPreservedFromRawHeader: encoded.geometryPreservedFromRawHeader,
  };
}
