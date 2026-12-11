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

/** Computes a deterministic 3D brain mask and saves it as a geometry-preserving NIfTI-1 file in `/data`. */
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
  if (!io.writeFile) throw new Error("Workspace writeFile bridge is not available.");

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

  const baseRaw = srcWsPath ?? vol.name ?? "volume";
  const redirectedInfo = srcWsPath && io.outputPathFor ? io.outputPathFor(srcWsPath) : undefined;
  const redirected = redirectedInfo ? redirectedInfo.path : baseRaw;
  const slash = redirected.lastIndexOf("/");
  const dir = slash >= 0 ? redirected.slice(0, slash) : "derivatives";
  const baseName = slash >= 0 ? redirected.slice(slash + 1) : redirected;
  const stem = baseName.replace(/\.(nii(\.gz)?|mgz|mgh|mif(\.gz)?|nrrd|mha)$/i, "") || "volume";
  const desired = `${stem}_brainmask${ext}`;
  const rawDest = io.uniquePath ? await io.uniquePath(dir, desired) : (dir ? `${dir}/${desired}` : desired);
  const maskPath = !redirectedInfo?.redirected && io.outputPathFor ? io.outputPathFor(rawDest).path : rawDest;

  await io.writeFile(maskPath, outBytes);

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

async function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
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
  const maxUncompressed = 512 * 1024 * 1024;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxUncompressed) {
        await reader.cancel().catch(() => {});
        throw new Error("Decompressed NIfTI exceeds 512 MiB browser brain-mask safety limit.");
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function decodeNifti1Volume(rawBytes: Uint8Array): {
  vol: NiiVueVolumeLike & { hdr: NonNullable<NiiVueVolumeLike["hdr"]> & { qform_code?: number; sform_code?: number } };
  rawHeader: Uint8Array;
} {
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
    throw new Error("Only NIfTI-1 volumes (sizeof_hdr = 348) are supported by the Zero-VM brain-mask fast path.");
  }

  const magic = String.fromCharCode(rawBytes[344], rawBytes[345], rawBytes[346], rawBytes[347]);
  if (magic === "ni1\0") {
    throw new Error("Dual-file NIfTI-1 (.hdr/.img with magic 'ni1') is not supported by headless brain-mask extraction; convert to single-file .nii/.nii.gz first.");
  }
  if (magic !== "n+1\0") {
    throw new Error(`Invalid NIfTI-1 single-file magic (expected 'n+1\\0').`);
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
  if (nVox > MAX_BRAIN_MASK_VOXELS) {
    throw new Error(`Volume has ${nVox.toLocaleString()} voxels, exceeding browser limit.`);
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
  const needBytes = voxOffset + nVox * bpv;
  if (rawBytes.byteLength < needBytes) {
    throw new Error(`Truncated NIfTI-1 voxel data (expected >= ${needBytes} bytes, got ${rawBytes.byteLength}).`);
  }

  // Preserve full precision for UINT32, INT32, and FLOAT64 without Float32 narrowing.
  const img = new Float64Array(nVox);
  for (let i = 0; i < nVox; i++) {
    const off = voxOffset + i * bpv;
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
  // Per NIfTI-1 spec, scl_slope === 0 disables BOTH slope and intercept scaling.
  const hasScaling = Number.isFinite(sclSlope) && sclSlope !== 0;
  return {
    vol: {
      id: "headless-brain-mask",
      img,
      nFrame4D: 1,
      hdr: {
        dims: [ndim, nx, ny, nz, nt],
        pixDims,
        datatypeCode: 64,
        scl_slope: hasScaling ? sclSlope : 0,
        scl_inter: hasScaling && Number.isFinite(sclInter) ? sclInter : 0,
        xyzt_units: xyztUnits,
        qform_code: qformCode,
        sform_code: sformCode,
      },
    },
    rawHeader,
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
  const unpacked = await gunzipIfNeeded(rawBytes);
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
