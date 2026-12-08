import type { NeurodeskBridge } from "./bridge.ts";
import type {
  NiftiMosaicResult,
  NiftiSliceEdges,
  NiftiSlicePlane,
  OverlayRule,
  PairComparisonResult,
  ParsedNiftiHeader,
} from "./nifti-types.ts";
import { checkOverlayGeometry, classifyOverlayRule, readVoxel } from "./nifti-header.ts";
import { computeContentFingerprint, readBoundedFrame0 } from "./nifti-stream.ts";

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
