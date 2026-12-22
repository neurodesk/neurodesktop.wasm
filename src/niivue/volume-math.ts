/**
 * Pure-TS, Zero-VM 3D Volume & Mask Algebra engine for NIfTI-1 volumes (`.nii` / `.nii.gz`):
 *   - 3D binary morphology: `erode`, `dilate` (spherical Euclidean kernel, radius 1–5 voxels)
 *   - Dual-volume mask algebra: `intersect`, `union`, `subtract`, `apply-mask`
 *   - Intensity normalization: `zscore`, `minmax`
 *
 * Preserves exact raw 348-byte NIfTI-1 qform/sform geometry headers, encoding binary mask
 * outputs as INT16 (`encodeNifti1LabelVolume`) and continuous float outputs as FLOAT32
 * (`encodeNifti1Float32Volume`).
 */
import { scalingParams } from "./analysis.ts";
import { encodeNifti1LabelVolume } from "./cluster-export.ts";
import {
  decodeNifti1Volume,
  encodeNifti1Float32Volume,
  gunzipNiftiIfNeeded,
} from "./nifti1-io.ts";
import { gzipNiftiBytes } from "./view-sidecars.ts";

export const VOLUME_MATH_OPS = [
  "threshold",
  "binarize",
  "erode",
  "dilate",
  "intersect",
  "union",
  "subtract",
  "apply-mask",
  "zscore",
  "minmax",
] as const;

export type VolumeMathOp = (typeof VOLUME_MATH_OPS)[number];

export const DUAL_VOLUME_MATH_OPS: ReadonlySet<VolumeMathOp> = new Set([
  "intersect",
  "union",
  "subtract",
  "apply-mask",
]);

export function isVolumeMathOp(raw: unknown): raw is VolumeMathOp {
  return typeof raw === "string" && (VOLUME_MATH_OPS as readonly string[]).includes(raw);
}

export interface VolumeMathResult {
  bytes: Uint8Array;
  gzipped: boolean;
  op: VolumeMathOp;
  dims: [number, number, number];
  voxelVolumeMm3: number;
  nonzeroVoxels: number;
  nonzeroVolumeMl: number;
  min: number;
  max: number;
  mean: number;
  std: number;
  datatype: "int16" | "float32";
  geometryPreservedFromRawHeader: boolean;
}

function buildSphericalKernelOffsets(radius: number): Array<[number, number, number]> {
  const r = Math.max(1, Math.min(5, Math.trunc(radius)));
  const r2 = r * r;
  const offsets: Array<[number, number, number]> = [];
  for (let dz = -r; dz <= r; dz++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy + dz * dz <= r2) {
          offsets.push([dx, dy, dz]);
        }
      }
    }
  }
  return offsets;
}

function summarizeValues(values: ArrayLike<number>): {
  nonzeroVoxels: number;
  min: number;
  max: number;
  mean: number;
  std: number;
} {
  let nonzeroVoxels = 0;
  let finiteCount = 0;
  let mean = 0;
  let m2 = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v !== 0) nonzeroVoxels++;
    finiteCount++;
    const delta = v - mean;
    mean += delta / finiteCount;
    m2 += delta * (v - mean);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return {
    nonzeroVoxels,
    min: finiteCount > 0 ? min : Number.NaN,
    max: finiteCount > 0 ? max : Number.NaN,
    mean: finiteCount > 0 ? mean : Number.NaN,
    std: finiteCount > 0 ? Math.sqrt(m2 / finiteCount) : Number.NaN,
  };
}

function affinesClose(a: readonly number[], b: readonly number[], tolMm = 1e-3): boolean {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      if (Math.abs(a[r * 4 + c] - b[r * 4 + c]) > tolMm) return false;
    }
  }
  return true;
}

export const MAX_MORPHOLOGY_WORK = 120_000_000;

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Volume math operation aborted.", "AbortError");
  }
}

/**
 * Executes a deterministic Zero-VM 3D volume/mask algebra operation on NIfTI-1 bytes
 * and encodes a geometry-preserving `.nii` or `.nii.gz` output buffer.
 */
export async function computeVolumeMathNiftiBytes(options: {
  op: VolumeMathOp;
  primaryBytes: Uint8Array;
  secondaryBytes?: Uint8Array;
  radius?: number;
  minThreshold?: number;
  maxThreshold?: number;
  maskNonZero?: boolean;
  frame?: number;
  gzip?: boolean;
  signal?: AbortSignal;
}): Promise<VolumeMathResult> {
  const { op, signal } = options;
  checkAbort(signal);
  if (!isVolumeMathOp(op)) {
    throw new Error(`Unsupported volume math operation: ${String(op)}`);
  }
  const hasMinThr = options.minThreshold !== undefined;
  const hasMaxThr = options.maxThreshold !== undefined;
  if (hasMinThr && (typeof options.minThreshold !== "number" || !Number.isFinite(options.minThreshold))) {
    throw new Error(`Invalid minThreshold for "${op}": expected a finite number.`);
  }
  if (hasMaxThr && (typeof options.maxThreshold !== "number" || !Number.isFinite(options.maxThreshold))) {
    throw new Error(`Invalid maxThreshold for "${op}": expected a finite number.`);
  }
  if (hasMinThr && hasMaxThr && options.minThreshold! > options.maxThreshold!) {
    throw new Error(
      `Invalid threshold bounds for "${op}": minThreshold (${options.minThreshold}) exceeds maxThreshold (${options.maxThreshold}).`,
    );
  }
  if (op === "threshold" && !hasMinThr && !hasMaxThr) {
    throw new Error('Volume math operation "threshold" requires minThreshold and/or maxThreshold.');
  }
  const needsSecond = DUAL_VOLUME_MATH_OPS.has(op);
  if (needsSecond && !options.secondaryBytes) {
    throw new Error(`Volume math operation "${op}" requires a second input volume.`);
  }

  const unpackedA = await gunzipNiftiIfNeeded(options.primaryBytes);
  checkAbort(signal);
  const decA = decodeNifti1Volume(unpackedA, { frame: options.frame ?? 0 });
  const [nx, ny, nz] = decA.dims;
  const nVox = nx * ny * nz;
  const scaleA = scalingParams(decA.vol);

  const scaledA = new Float64Array(nVox);
  for (let i = 0; i < nVox; i++) {
    scaledA[i] = decA.vol.img[i] * scaleA.slope + scaleA.inter;
  }

  let scaledB: Float64Array | undefined;
  if (needsSecond) {
    checkAbort(signal);
    const unpackedB = await gunzipNiftiIfNeeded(options.secondaryBytes!);
    checkAbort(signal);
    const decB = decodeNifti1Volume(unpackedB, { frame: 0 });
    if (decB.dims[0] !== nx || decB.dims[1] !== ny || decB.dims[2] !== nz) {
      throw new Error(
        `Volume dimension mismatch for "${op}": primary is ${nx}×${ny}×${nz}, secondary is ${decB.dims.join("×")}.`,
      );
    }
    if (decA.xformCode === 0 && decB.xformCode === 0) {
      const tol = 1e-3;
      if (
        Math.abs(decA.pixDimsMm[0] - decB.pixDimsMm[0]) > tol ||
        Math.abs(decA.pixDimsMm[1] - decB.pixDimsMm[1]) > tol ||
        Math.abs(decA.pixDimsMm[2] - decB.pixDimsMm[2]) > tol
      ) {
        throw new Error(
          `Voxel spacing mismatch between unreferenced volumes for "${op}": primary (${decA.pixDimsMm.map((v) => v.toFixed(3)).join("×")} mm) vs secondary (${decB.pixDimsMm.map((v) => v.toFixed(3)).join("×")} mm).`,
        );
      }
    } else if (decA.xformCode === 0 || decB.xformCode === 0) {
      throw new Error(
        `Coordinate space mismatch for "${op}": primary xform_code=${decA.xformCode}, secondary xform_code=${decB.xformCode} (cannot combine coded and unreferenced volumes).`,
      );
    } else {
      if (decA.xformCode !== decB.xformCode) {
        throw new Error(
          `Coordinate space mismatch for "${op}": primary xform_code=${decA.xformCode}, secondary xform_code=${decB.xformCode}.`,
        );
      }
      if (!decA.affineMm || !decB.affineMm || !affinesClose(decA.affineMm, decB.affineMm)) {
        throw new Error(`Affine mismatch between primary and secondary volumes for "${op}".`);
      }
    }
    const scaleB = scalingParams(decB.vol);
    scaledB = new Float64Array(nVox);
    for (let i = 0; i < nVox; i++) {
      scaledB[i] = decB.vol.img[i] * scaleB.slope + scaleB.inter;
    }
  }

  checkAbort(signal);
  const wantGzip = options.gzip !== false;
  const canGzip = wantGzip && typeof CompressionStream === "function";

  // Binary INT16 mask operations
  if (
    op === "binarize" ||
    op === "erode" ||
    op === "dilate" ||
    op === "intersect" ||
    op === "union" ||
    op === "subtract"
  ) {
    const outMask = new Int16Array(nVox);
    if (op === "binarize") {
      const lo = hasMinThr ? options.minThreshold! : Number.NEGATIVE_INFINITY;
      const hi = hasMaxThr ? options.maxThreshold! : Number.POSITIVE_INFINITY;
      const useRange = hasMinThr || hasMaxThr;
      for (let i = 0; i < nVox; i++) {
        const v = scaledA[i];
        if (!Number.isFinite(v)) continue;
        if (useRange ? v >= lo && v <= hi : v !== 0) outMask[i] = 1;
      }
    } else if (op === "erode" || op === "dilate") {
      const offsets = buildSphericalKernelOffsets(options.radius ?? 1);
      const work = nVox * offsets.length;
      if (work > MAX_MORPHOLOGY_WORK) {
        const effRadius = Math.max(1, Math.min(5, Math.trunc(options.radius ?? 1)));
        throw new Error(
          `Morphological ${op} (radius=${effRadius}, ${offsets.length} kernel offsets × ${nVox.toLocaleString()} voxels = ${work.toLocaleString()} ops) exceeds the main-thread browser work limit (${MAX_MORPHOLOGY_WORK.toLocaleString()}); use a smaller radius or run niimath.`,
        );
      }
      const bin = new Uint8Array(nVox);
      for (let i = 0; i < nVox; i++) {
        const v = scaledA[i];
        if (Number.isFinite(v) && v !== 0) bin[i] = 1;
      }
      const strideZ = nx * ny;
      if (op === "erode") {
        for (let z = 0; z < nz; z++) {
          checkAbort(signal);
          for (let y = 0; y < ny; y++) {
            for (let x = 0; x < nx; x++) {
              const idx = x + y * nx + z * strideZ;
              if (bin[idx] === 0) continue;
              let keep = 1;
              for (let o = 0; o < offsets.length; o++) {
                const [dx, dy, dz] = offsets[o];
                const nx2 = x + dx;
                const ny2 = y + dy;
                const nz2 = z + dz;
                if (
                  nx2 < 0 || nx2 >= nx ||
                  ny2 < 0 || ny2 >= ny ||
                  nz2 < 0 || nz2 >= nz ||
                  bin[nx2 + ny2 * nx + nz2 * strideZ] === 0
                ) {
                  keep = 0;
                  break;
                }
              }
              outMask[idx] = keep;
            }
          }
        }
      } else {
        for (let z = 0; z < nz; z++) {
          checkAbort(signal);
          for (let y = 0; y < ny; y++) {
            for (let x = 0; x < nx; x++) {
              const idx = x + y * nx + z * strideZ;
              let hit = 0;
              for (let o = 0; o < offsets.length; o++) {
                const [dx, dy, dz] = offsets[o];
                const nx2 = x + dx;
                const ny2 = y + dy;
                const nz2 = z + dz;
                if (
                  nx2 >= 0 && nx2 < nx &&
                  ny2 >= 0 && ny2 < ny &&
                  nz2 >= 0 && nz2 < nz &&
                  bin[nx2 + ny2 * nx + nz2 * strideZ] !== 0
                ) {
                  hit = 1;
                  break;
                }
              }
              outMask[idx] = hit;
            }
          }
        }
      }
    } else if (op === "intersect") {
      for (let i = 0; i < nVox; i++) {
        const a = scaledA[i];
        const b = scaledB![i];
        if (Number.isFinite(a) && a !== 0 && Number.isFinite(b) && b !== 0) outMask[i] = 1;
      }
    } else if (op === "union") {
      for (let i = 0; i < nVox; i++) {
        const a = scaledA[i];
        const b = scaledB![i];
        if ((Number.isFinite(a) && a !== 0) || (Number.isFinite(b) && b !== 0)) outMask[i] = 1;
      }
    } else {
      // subtract: A \ B
      for (let i = 0; i < nVox; i++) {
        const a = scaledA[i];
        const b = scaledB![i];
        if (Number.isFinite(a) && a !== 0 && !(Number.isFinite(b) && b !== 0)) outMask[i] = 1;
      }
    }

    checkAbort(signal);
    const encoded = encodeNifti1LabelVolume({
      labels: outMask,
      nx,
      ny,
      nz,
      maxLabel: 1,
      rawSourceHeader: decA.rawHeader,
      fallbackHdr: decA.vol.hdr,
      descrip: `Neurodesk volume-math: ${op}`,
    });
    const bytes = canGzip ? await gzipNiftiBytes(encoded.bytes) : encoded.bytes;
    checkAbort(signal);
    const stats = summarizeValues(outMask);
    return {
      bytes,
      gzipped: canGzip,
      op,
      dims: decA.dims,
      voxelVolumeMm3: decA.voxelVolumeMm3,
      nonzeroVoxels: stats.nonzeroVoxels,
      nonzeroVolumeMl: (stats.nonzeroVoxels * decA.voxelVolumeMm3) / 1000,
      min: stats.min,
      max: stats.max,
      mean: stats.mean,
      std: stats.std,
      datatype: "int16",
      geometryPreservedFromRawHeader: encoded.geometryPreservedFromRawHeader,
    };
  }

  // Continuous FLOAT32 operations: threshold, apply-mask, zscore, minmax
  const outFloat = new Float32Array(nVox);
  if (op === "threshold") {
    const lo = hasMinThr ? options.minThreshold! : Number.NEGATIVE_INFINITY;
    const hi = hasMaxThr ? options.maxThreshold! : Number.POSITIVE_INFINITY;
    for (let i = 0; i < nVox; i++) {
      const v = scaledA[i];
      outFloat[i] = Number.isFinite(v) && v >= lo && v <= hi ? v : 0;
    }
  } else if (op === "apply-mask") {
    for (let i = 0; i < nVox; i++) {
      const a = scaledA[i];
      const b = scaledB![i];
      outFloat[i] = Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? a : 0;
    }
  } else if (op === "zscore") {
    const maskZero = options.maskNonZero !== false;
    let count = 0;
    let mean = 0;
    let m2 = 0;
    for (let i = 0; i < nVox; i++) {
      const v = scaledA[i];
      if (!Number.isFinite(v)) continue;
      if (maskZero && v === 0) continue;
      count++;
      const delta = v - mean;
      mean += delta / count;
      m2 += delta * (v - mean);
    }
    if (count < 2) {
      throw new Error("Cannot compute z-score normalization: fewer than 2 eligible finite voxels.");
    }
    const std = Math.sqrt(m2 / count);
    if (!Number.isFinite(std) || std <= 0) {
      throw new Error("Cannot compute z-score normalization: standard deviation is 0 (constant volume).");
    }
    for (let i = 0; i < nVox; i++) {
      const v = scaledA[i];
      if (!Number.isFinite(v) || (maskZero && v === 0)) {
        outFloat[i] = 0;
      } else {
        outFloat[i] = (v - mean) / std;
      }
    }
  } else {
    // minmax -> [0, 1]
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < nVox; i++) {
      const v = scaledA[i];
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
      throw new Error("Cannot compute min-max normalization: volume has constant or non-finite intensity.");
    }
    const span = max - min;
    for (let i = 0; i < nVox; i++) {
      const v = scaledA[i];
      outFloat[i] = Number.isFinite(v) ? (v - min) / span : 0;
    }
  }

  checkAbort(signal);
  const encoded = encodeNifti1Float32Volume({
    data: outFloat,
    nx,
    ny,
    nz,
    rawSourceHeader: decA.rawHeader,
    fallbackHdr: decA.vol.hdr,
    descrip: `Neurodesk volume-math: ${op}`,
  });
  const bytes = canGzip ? await gzipNiftiBytes(encoded.bytes) : encoded.bytes;
  checkAbort(signal);
  const stats = summarizeValues(outFloat);
  return {
    bytes,
    gzipped: canGzip,
    op,
    dims: decA.dims,
    voxelVolumeMm3: decA.voxelVolumeMm3,
    nonzeroVoxels: stats.nonzeroVoxels,
    nonzeroVolumeMl: (stats.nonzeroVoxels * decA.voxelVolumeMm3) / 1000,
    min: stats.min,
    max: stats.max,
    mean: stats.mean,
    std: stats.std,
    datatype: "float32",
    geometryPreservedFromRawHeader: encoded.geometryPreservedFromRawHeader,
  };
}
