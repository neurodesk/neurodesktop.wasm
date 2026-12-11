/**
 * Zero-VM Quantitative Registration QC Metrics for NiiVue:
 * - Normalized Mutual Information (NMI = (H(A) + H(B)) / H(A, B), bounded in [1, 2])
 * - Dice & Jaccard foreground overlap (using Otsu threshold for continuous volumes or `> 0` for binary masks)
 * - Supports both matching-grid volumes (fast direct pass) and mismatched-grid volumes
 *   (resampling overlay into base voxel space via 4×4 affine matrices when present, or overlapping voxel box).
 */
import { isScalarVolume, scalingParams, type IntensityScaling, type NiiVueVolumeLike } from "./analysis.ts";
import { computeOtsuThreshold } from "./brain-mask.ts";

export interface RegistrationQcMetrics {
  nmi: number;
  dice: number;
  jaccard: number;
  overlapVoxels: number;
  sampledVoxels: number;
  gridMatched: boolean;
  usedWorldAffine: boolean;
}

function invertAffine4x4(m: ArrayLike<number>): Float64Array | undefined {
  if (m.length < 16) return undefined;
  // Affine 4x4 stored in row-major order: [r00,r01,r02,tx, r10,r11,r12,ty, r20,r21,r22,tz, 0,0,0,1]
  const a00 = m[0], a01 = m[1], a02 = m[2], tx = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], ty = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], tz = m[11];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return undefined;
  const invDet = 1 / det;

  const r00 = c00 * invDet;
  const r01 = -(a01 * a22 - a02 * a21) * invDet;
  const r02 = (a01 * a12 - a02 * a11) * invDet;
  const r10 = c01 * invDet;
  const r11 = (a00 * a22 - a02 * a20) * invDet;
  const r12 = -(a00 * a12 - a02 * a10) * invDet;
  const r20 = c02 * invDet;
  const r21 = -(a00 * a21 - a01 * a20) * invDet;
  const r22 = (a00 * a11 - a01 * a10) * invDet;

  const out = new Float64Array(16);
  out[0] = r00; out[1] = r01; out[2] = r02; out[3] = -(r00 * tx + r01 * ty + r02 * tz);
  out[4] = r10; out[5] = r11; out[6] = r12; out[7] = -(r10 * tx + r11 * ty + r12 * tz);
  out[8] = r20; out[9] = r21; out[10] = r22; out[11] = -(r20 * tx + r21 * ty + r22 * tz);
  out[15] = 1;
  return out;
}

/**
 * Extracts the 4x4 voxel-to-world affine matching `vol.img`'s native voxel order.
 * Always prefers `vol.hdr.affine` (native voxel -> mm); `vol.matRAS` describes NiiVue's
 * RAS-reoriented texture grid rather than native `vol.img` indices and is used only as
 * a fallback when `hdr.affine` is absent.
 */
function extractNativeAffine4x4(vol: NiiVueVolumeLike & { matRAS?: ArrayLike<number> }): Float64Array | undefined {
  const mat = (vol.hdr as { affine?: number[][] | ArrayLike<number> } | undefined)?.affine ?? vol.matRAS;
  if (!mat) return undefined;
  if (Array.isArray(mat) && mat.length >= 4 && Array.isArray(mat[0])) {
    const flat = new Float64Array(16);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        flat[r * 4 + c] = Number((mat as number[][])[r]?.[c] ?? (r === c ? 1 : 0));
      }
    }
    return flat;
  }
  const flatLike = mat as ArrayLike<number>;
  if (flatLike.length >= 16) {
    const flat = new Float64Array(16);
    for (let i = 0; i < 16; i++) flat[i] = Number(flatLike[i]);
    return flat;
  }
  return undefined;
}

function affinesMatch(a: Float64Array, b: Float64Array, tol = 1e-3): boolean {
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i]) || Math.abs(a[i] - b[i]) > tol) {
      return false;
    }
  }
  return true;
}

function foregroundThreshold(
  values: ArrayLike<number>,
  offset: number,
  count: number,
  slope: number,
  inter: number,
): number {
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  let distinctNonZero = 0;
  let firstNz = Number.NaN;
  for (let i = 0; i < count; i++) {
    const v = values[offset + i] * slope + inter;
    if (!Number.isFinite(v)) continue;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
    if (v !== 0) {
      if (Number.isNaN(firstNz)) {
        firstNz = v;
        distinctNonZero = 1;
      } else if (v !== firstNz) {
        distinctNonZero = 2;
      }
    }
  }
  // Binary mask (0 and 1, or single non-zero value): foreground is simply `> 0`.
  if (minVal >= 0 && distinctNonZero <= 1) return 0;
  try {
    return computeOtsuThreshold(values, offset, count, slope, inter, 128).threshold;
  } catch {
    return (minVal + maxVal) / 2;
  }
}

/**
 * Computes zero-VM Normalized Mutual Information (NMI) and foreground Dice/Jaccard overlap
 * between `baseVol` and `overlayVol`. Caps sampling stride on very large volumes so UI updates
 * remain sub-50ms in the browser.
 */
export function computeRegistrationQcMetrics(
  baseVol: NiiVueVolumeLike & { matRAS?: ArrayLike<number> },
  overlayVol: NiiVueVolumeLike & { matRAS?: ArrayLike<number> },
  opts?: {
    baseScaling?: IntensityScaling;
    overlayScaling?: IntensityScaling;
    baseFrame4D?: number;
    overlayFrame4D?: number;
    bins?: number;
    maxSamples?: number;
  },
): RegistrationQcMetrics | undefined {
  if (!baseVol.img || !overlayVol.img || !baseVol.hdr?.dims || !overlayVol.hdr?.dims) return undefined;
  if (!isScalarVolume(baseVol) || !isScalarVolume(overlayVol)) return undefined;

  const bnx = baseVol.hdr.dims[1] || 0;
  const bny = baseVol.hdr.dims[2] || 0;
  const bnz = baseVol.hdr.dims[3] || 0;
  const onx = overlayVol.hdr.dims[1] || 0;
  const ony = overlayVol.hdr.dims[2] || 0;
  const onz = overlayVol.hdr.dims[3] || 0;
  const baseVox = bnx * bny * bnz;
  const ovVox = onx * ony * onz;
  if (baseVox <= 0 || ovVox <= 0) return undefined;

  const baseFrames = Math.max(1, baseVol.nFrame4D ?? baseVol.hdr.dims[4] ?? 1);
  const ovFrames = Math.max(1, overlayVol.nFrame4D ?? overlayVol.hdr.dims[4] ?? 1);
  const bFrame = Math.max(0, Math.min(Math.floor(opts?.baseFrame4D ?? 0), baseFrames - 1));
  const oFrame = Math.max(0, Math.min(Math.floor(opts?.overlayFrame4D ?? 0), ovFrames - 1));
  const bFrameOff = bFrame * baseVox;
  const oFrameOff = oFrame * ovVox;
  const bAvail = Math.max(0, Math.min(baseVox, baseVol.img.length - bFrameOff));
  const oAvail = Math.max(0, Math.min(ovVox, overlayVol.img.length - oFrameOff));
  if (bAvail <= 0 || oAvail <= 0) return undefined;

  const baseScale = scalingParams(baseVol, opts?.baseScaling);
  const ovScale = scalingParams(overlayVol, opts?.overlayScaling);

  const baseAff = extractNativeAffine4x4(baseVol);
  const ovAff = extractNativeAffine4x4(overlayVol);
  const sameDims = bnx === onx && bny === ony && bnz === onz;
  const gridMatched = sameDims && (!baseAff || !ovAff || affinesMatch(baseAff, ovAff));

  const maxSamples = Math.max(4096, Math.trunc(opts?.maxSamples ?? 250_000));
  const stride = Math.max(1, Math.ceil(Math.cbrt(baseVox / maxSamples)));

  const invOvAff = !gridMatched && ovAff ? invertAffine4x4(ovAff) : undefined;
  const usedWorldAffine = Boolean(!gridMatched && baseAff && invOvAff);

  // First pass: collect sampled pairs (a, b) + min/max for joint histogram + foreground thresholds.
  const bThresh = foregroundThreshold(baseVol.img, bFrameOff, bAvail, baseScale.slope, baseScale.inter);
  const oThresh = foregroundThreshold(overlayVol.img, oFrameOff, oAvail, ovScale.slope, ovScale.inter);

  const estCap = Math.ceil(bnx / stride) * Math.ceil(bny / stride) * Math.ceil(bnz / stride);
  const aVals = new Float32Array(estCap);
  const bVals = new Float32Array(estCap);
  let count = 0;
  let aMin = Number.POSITIVE_INFINITY;
  let aMax = Number.NEGATIVE_INFINITY;
  let bMin = Number.POSITIVE_INFINITY;
  let bMax = Number.NEGATIVE_INFINITY;
  let fgA = 0;
  let fgB = 0;
  let fgBoth = 0;

  const bImg = baseVol.img;
  const oImg = overlayVol.img;
  const bPlane = bnx * bny;
  const oPlane = onx * ony;

  for (let z = 0; z < bnz; z += stride) {
    for (let y = 0; y < bny; y += stride) {
      const bRow = bFrameOff + z * bPlane + y * bnx;
      for (let x = 0; x < bnx; x += stride) {
        const bIdx = bRow + x;
        if (bIdx >= bImg.length) continue;
        const rawA = bImg[bIdx];
        if (!Number.isFinite(rawA)) continue;
        const valA = rawA * baseScale.slope + baseScale.inter;
        if (!Number.isFinite(valA)) continue;

        let ox: number;
        let oy: number;
        let oz: number;
        if (gridMatched) {
          ox = x;
          oy = y;
          oz = z;
        } else if (usedWorldAffine && baseAff && invOvAff) {
          const wx = baseAff[0] * x + baseAff[1] * y + baseAff[2] * z + baseAff[3];
          const wy = baseAff[4] * x + baseAff[5] * y + baseAff[6] * z + baseAff[7];
          const wz = baseAff[8] * x + baseAff[9] * y + baseAff[10] * z + baseAff[11];
          ox = Math.round(invOvAff[0] * wx + invOvAff[1] * wy + invOvAff[2] * wz + invOvAff[3]);
          oy = Math.round(invOvAff[4] * wx + invOvAff[5] * wy + invOvAff[6] * wz + invOvAff[7]);
          oz = Math.round(invOvAff[8] * wx + invOvAff[9] * wy + invOvAff[10] * wz + invOvAff[11]);
        } else {
          ox = x;
          oy = y;
          oz = z;
        }
        if (ox < 0 || ox >= onx || oy < 0 || oy >= ony || oz < 0 || oz >= onz) continue;
        const oIdx = oFrameOff + oz * oPlane + oy * onx + ox;
        if (oIdx >= oImg.length) continue;
        const rawB = oImg[oIdx];
        if (!Number.isFinite(rawB)) continue;
        const valB = rawB * ovScale.slope + ovScale.inter;
        if (!Number.isFinite(valB)) continue;

        aVals[count] = valA;
        bVals[count] = valB;
        count++;
        if (valA < aMin) aMin = valA;
        if (valA > aMax) aMax = valA;
        if (valB < bMin) bMin = valB;
        if (valB > bMax) bMax = valB;

        const isA = valA > bThresh;
        const isB = valB > oThresh;
        if (isA) fgA++;
        if (isB) fgB++;
        if (isA && isB) fgBoth++;
      }
    }
  }

  if (count === 0) return undefined;

  const dice = fgA + fgB > 0 ? (2 * fgBoth) / (fgA + fgB) : 0;
  const union = fgA + fgB - fgBoth;
  const jaccard = union > 0 ? fgBoth / union : 0;

  // Compute Normalized Mutual Information (NMI) over a KxK joint histogram.
  const k = Math.max(8, Math.min(128, Math.trunc(opts?.bins ?? 64)));
  let nmi = 1.0;
  if (aMax > aMin && bMax > bMin) {
    const joint = new Uint32Array(k * k);
    const margA = new Uint32Array(k);
    const margB = new Uint32Array(k);
    const invA = k / (aMax - aMin);
    const invB = k / (bMax - bMin);
    for (let i = 0; i < count; i++) {
      const ba = Math.max(0, Math.min(k - 1, Math.floor((aVals[i] - aMin) * invA)));
      const bb = Math.max(0, Math.min(k - 1, Math.floor((bVals[i] - bMin) * invB)));
      joint[ba * k + bb]++;
      margA[ba]++;
      margB[bb]++;
    }
    const invN = 1 / count;
    let hA = 0;
    let hB = 0;
    let hAB = 0;
    for (let i = 0; i < k; i++) {
      if (margA[i] > 0) {
        const p = margA[i] * invN;
        hA -= p * Math.log2(p);
      }
      if (margB[i] > 0) {
        const p = margB[i] * invN;
        hB -= p * Math.log2(p);
      }
    }
    for (let i = 0; i < k * k; i++) {
      if (joint[i] > 0) {
        const p = joint[i] * invN;
        hAB -= p * Math.log2(p);
      }
    }
    if (hAB > 1e-12) {
      nmi = Math.max(1.0, Math.min(2.0, (hA + hB) / hAB));
    }
  }

  return {
    nmi,
    dice,
    jaccard,
    overlapVoxels: fgBoth,
    sampledVoxels: count,
    gridMatched,
    usedWorldAffine,
  };
}
