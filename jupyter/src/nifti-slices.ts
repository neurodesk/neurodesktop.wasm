import type { NeurodeskBridge } from "./bridge";

const MAX_FRAME0_BYTES = 128 * 1024 * 1024;
const GZIP_CHUNK_BYTES = 256 * 1024;

export interface NiftiSliceEdges {
  left: string;
  right: string;
  top: string;
  bottom: string;
}

export interface NiftiSlicePlane {
  label: string;
  width: number;
  height: number;
  aspectW: number;
  aspectH: number;
  rgba: Uint8ClampedArray;
  edges?: NiftiSliceEdges;
}

export interface NiftiMosaicResult {
  dims: [number, number, number];
  frames: number;
  voxelMm: [number, number, number];
  oriented: boolean;
  windowMin: number;
  windowMax: number;
  fingerprint: string;
  planes: [NiftiSlicePlane, NiftiSlicePlane, NiftiSlicePlane];
}

interface ParsedHeader {
  littleEndian: boolean;
  nx: number;
  ny: number;
  nz: number;
  nt: number;
  datatype: number;
  bytesPerVoxel: number;
  voxOffset: number;
  pixdim: [number, number, number];
  slope: number;
  inter: number;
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

function unsupportedDatatypeReason(datatype: number): string {
  if (datatype === 128 || datatype === 2304) return `RGB/RGBA NIfTI datatype (${datatype}) is not supported in QC thumbnails.`;
  if (datatype === 32 || datatype === 1792 || datatype === 2048) return `Complex NIfTI datatype (${datatype}) is not supported in QC thumbnails.`;
  return `Unsupported NIfTI-1 datatype (${datatype}).`;
}

function deriveRasMap(mat: number[][]): ParsedHeader["rasMap"] {
  // Find the permutation maximizing |det|-aligned axis dominance across rows (R, A, S) vs cols (i, j, k).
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

function qformMatrix(
  qb: number,
  qc: number,
  qd: number,
  qfac: number,
  px: number,
  py: number,
  pz: number,
): number[][] {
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
    [r00 * px, r01 * py, r02 * pz * f],
    [r10 * px, r11 * py, r12 * pz * f],
    [r20 * px, r21 * py, r22 * pz * f],
  ];
}

export function parseNifti1Header(bytes: Uint8Array): ParsedHeader {
  if (bytes.byteLength < 348) {
    throw new Error("File is too small to be a NIfTI-1 volume (<348 bytes).");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdrSizeLE = dv.getInt32(0, true);
  const hdrSizeBE = dv.getInt32(0, false);
  let littleEndian: boolean;
  if (hdrSizeLE === 348) {
    littleEndian = true;
  } else if (hdrSizeBE === 348) {
    littleEndian = false;
  } else if (hdrSizeLE === 540 || hdrSizeBE === 540) {
    throw new Error("NIfTI-2 files are not supported in QC thumbnails (open in NiiVue instead).");
  } else {
    throw new Error(`Invalid NIfTI-1 header size (${hdrSizeLE}).`);
  }

  const magic = String.fromCharCode(bytes[344], bytes[345], bytes[346]);
  if (magic !== "n+1" && magic !== "ni1") {
    throw new Error(`Unsupported NIfTI magic "${magic}" (expected n+1).`);
  }
  if (magic === "ni1") {
    throw new Error("Dual-file .hdr/.img pairs are not supported in QC thumbnails (open in NiiVue instead).");
  }

  const ndim = dv.getInt16(40, littleEndian);
  if (ndim < 2 || ndim > 7) {
    throw new Error(`Invalid NIfTI-1 dimension count (${ndim}).`);
  }
  const nx = Math.max(1, dv.getInt16(42, littleEndian));
  const ny = Math.max(1, dv.getInt16(44, littleEndian));
  const nz = ndim >= 3 ? Math.max(1, dv.getInt16(46, littleEndian)) : 1;
  const nt = ndim >= 4 ? Math.max(1, dv.getInt16(48, littleEndian)) : 1;
  if (nx > 4096 || ny > 4096 || nz > 4096) {
    throw new Error(`Unreasonable NIfTI-1 dimensions (${nx}×${ny}×${nz}).`);
  }

  const datatype = dv.getInt16(70, littleEndian);
  const bytesPerVoxel = bytesPerVoxelForDatatype(datatype);
  if (!bytesPerVoxel) {
    throw new Error(unsupportedDatatypeReason(datatype));
  }

  const frameBytes = nx * ny * nz * bytesPerVoxel;
  if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0 || frameBytes > MAX_FRAME0_BYTES) {
    throw new Error(`Volume frame 0 exceeds QC thumbnail memory cap (${Math.round(frameBytes / (1024 * 1024))} MiB > 128 MiB).`);
  }

  const rawOffset = dv.getFloat32(108, littleEndian);
  const voxOffset = Number.isFinite(rawOffset) && rawOffset >= 348 ? Math.floor(rawOffset) : 352;

  const qfac = dv.getFloat32(76, littleEndian);
  const px = Math.abs(dv.getFloat32(80, littleEndian)) || 1;
  const py = Math.abs(dv.getFloat32(84, littleEndian)) || 1;
  const pz = Math.abs(dv.getFloat32(88, littleEndian)) || 1;

  const rawSlope = dv.getFloat32(112, littleEndian);
  const rawInter = dv.getFloat32(116, littleEndian);
  const hasScale = Number.isFinite(rawSlope) && rawSlope !== 0;
  const slope = hasScale ? rawSlope : 1;
  const inter = hasScale && Number.isFinite(rawInter) ? rawInter : 0;

  const qformCode = dv.getInt16(252, littleEndian);
  const sformCode = dv.getInt16(254, littleEndian);
  let rasMap: ParsedHeader["rasMap"];
  if (sformCode > 0) {
    const mat = [
      [dv.getFloat32(280, littleEndian), dv.getFloat32(284, littleEndian), dv.getFloat32(288, littleEndian)],
      [dv.getFloat32(296, littleEndian), dv.getFloat32(300, littleEndian), dv.getFloat32(304, littleEndian)],
      [dv.getFloat32(312, littleEndian), dv.getFloat32(316, littleEndian), dv.getFloat32(320, littleEndian)],
    ];
    if (mat.every((row) => row.every((v) => Number.isFinite(v)))) {
      rasMap = deriveRasMap(mat);
    }
  } else if (qformCode > 0) {
    const qb = dv.getFloat32(256, littleEndian);
    const qc = dv.getFloat32(260, littleEndian);
    const qd = dv.getFloat32(264, littleEndian);
    if (Number.isFinite(qb) && Number.isFinite(qc) && Number.isFinite(qd)) {
      rasMap = deriveRasMap(qformMatrix(qb, qc, qd, qfac, px, py, pz));
    }
  }

  return {
    littleEndian,
    nx,
    ny,
    nz,
    nt,
    datatype,
    bytesPerVoxel,
    voxOffset,
    pixdim: [px, py, pz],
    slope,
    inter,
    rasMap,
  };
}

function readVoxel(dv: DataView, byteOffset: number, datatype: number, le: boolean): number {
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

/**
 * Reads only header + frame 0 from an uncompressed `.nii` or compressed `.nii.gz`
 * via bounded `bridge.readRange(...)` calls, aborting gzip decompression early once
 * frame 0 is complete.
 */
async function computeContentFingerprint(
  fileSize: number,
  headerBytes: Uint8Array,
  frameBytes: Uint8Array,
): Promise<string> {
  // Deterministic content fingerprint over file size + 348-byte NIfTI header + frame 0 bytes.
  // Detects same-size/same-millisecond voxel edits while remaining stable across OPFS restores.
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

async function readBoundedFrame0(
  bridge: NeurodeskBridge,
  path: string,
  fileSize: number,
  isCancelled: () => boolean,
): Promise<{ header: ParsedHeader; headerBytes: Uint8Array; frameBytes: Uint8Array }> {
  const headProbe = await bridge.readRange(path, 0, Math.min(352, fileSize));
  if (isCancelled()) throw new Error("Cancelled");
  const isGzip = headProbe.byteLength >= 2 && headProbe[0] === 0x1f && headProbe[1] === 0x8b;

  if (!isGzip) {
    const header = parseNifti1Header(headProbe);
    const need = header.nx * header.ny * header.nz * header.bytesPerVoxel;
    if (header.voxOffset + need > fileSize) {
      throw new Error(`Truncated NIfTI-1 volume (need ${header.voxOffset + need} bytes, got ${fileSize}).`);
    }
    const frameBytes = await bridge.readRange(path, header.voxOffset, need);
    if (isCancelled()) throw new Error("Cancelled");
    if (frameBytes.byteLength < need) {
      throw new Error("Truncated NIfTI-1 voxel payload.");
    }
    return { header, headerBytes: headProbe.subarray(0, 348), frameBytes };
  }

  // Stream compressed chunks through DecompressionStream("gzip") and stop as soon as frame 0 finishes.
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
  let header: ParsedHeader | undefined;
  let headerBytes: Uint8Array | undefined;
  let targetBytes = MAX_FRAME0_BYTES + 4096;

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

      if (!header && total >= 352) {
        const hdrBuf = new Uint8Array(352);
        let pos = 0;
        for (const c of chunks) {
          const take = Math.min(352 - pos, c.byteLength);
          hdrBuf.set(c.subarray(0, take), pos);
          pos += take;
          if (pos >= 352) break;
        }
        headerBytes = hdrBuf.subarray(0, 348);
        header = parseNifti1Header(hdrBuf);
        targetBytes = header.voxOffset + header.nx * header.ny * header.nz * header.bytesPerVoxel;
      }

      if (total >= targetBytes) {
        stopFeeding = true;
        await reader.cancel().catch(() => {});
        break;
      }
      if (total > MAX_FRAME0_BYTES + 65536) {
        stopFeeding = true;
        await reader.cancel().catch(() => {});
        throw new Error("Decompressed NIfTI-1 volume exceeded 128 MiB QC thumbnail cap.");
      }
    }
  } finally {
    stopFeeding = true;
    // Always cancel the readable side before awaiting feedTask so writer.write() cannot block forever.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await feedTask.catch(() => {});
  }

  if (feedError) throw feedError;
  if (!header || !headerBytes) throw new Error("Gzipped NIfTI-1 file ended before 348-byte header.");
  const need = header.nx * header.ny * header.nz * header.bytesPerVoxel;
  if (total < header.voxOffset + need) {
    throw new Error("Truncated compressed NIfTI-1 volume.");
  }

  // Extract [voxOffset, voxOffset + need) directly into a single contiguous frame buffer.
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

function renderOrthogonalMosaic(
  header: ParsedHeader,
  frameBytes: Uint8Array,
  fingerprint: string,
): NiftiMosaicResult {
  const { nx, ny, nz, nt, datatype, bytesPerVoxel, littleEndian, slope, inter, pixdim, rasMap } = header;
  const dv = new DataView(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength);
  const dimsArr: [number, number, number] = [nx, ny, nz];
  const strides: [number, number, number] = [1, nx, nx * ny];

  // Canonical axes: when oriented via sform/qform, use RAS mapping; otherwise raw I, J, K.
  const axes: [{ axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }] =
    rasMap ?? [{ axis: 0, sign: 1 }, { axis: 1, sign: 1 }, { axis: 2, sign: 1 }];
  const oriented = Boolean(rasMap);

  const sampleAt = (r: number, a: number, s: number): number => {
    const idx = [0, 0, 0];
    const coords = [r, a, s];
    for (let k = 0; k < 3; k++) {
      const { axis, sign } = axes[k];
      const len = dimsArr[axis];
      idx[axis] = sign === 1 ? coords[k] : (len - 1 - coords[k]);
    }
    const linear = idx[0] * strides[0] + idx[1] * strides[1] + idx[2] * strides[2];
    const raw = readVoxel(dv, linear * bytesPerVoxel, datatype, littleEndian);
    return raw * slope + inter;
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

  // Extract 3 mid-slices in radiological convention (matching NiiVue):
  //   Axial:    left=R (r=nr-1) -> right=L (r=0), top=A (a=na-1) -> bottom=P (a=0)
  //   Coronal:  left=R (r=nr-1) -> right=L (r=0), top=S (s=ns-1) -> bottom=I (s=0)
  //   Sagittal: left=A (a=na-1) -> right=P (a=0), top=S (s=ns-1) -> bottom=I (s=0)
  const extractPlane = (
    label: string,
    w: number,
    h: number,
    aspectW: number,
    aspectH: number,
    edges: NiftiSliceEdges | undefined,
    getter: (x: number, y: number) => number,
  ) => {
    const vals = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      // Flip vertical row so Superior / Anterior is at top of canvas.
      const vy = h - 1 - y;
      for (let x = 0; x < w; x++) {
        vals[y * w + x] = getter(x, vy);
      }
    }
    return { label, w, h, aspectW, aspectH, edges, vals };
  };

  const pAxial = extractPlane(
    oriented ? "Axial (R→L)" : "I–J (unoriented)",
    nr, na, nr * pr, na * pa,
    oriented ? { left: "R", right: "L", top: "A", bottom: "P" } : undefined,
    (x, y) => sampleAt(oriented ? nr - 1 - x : x, y, midS),
  );
  const pCoronal = extractPlane(
    oriented ? "Coronal (R→L)" : "I–K (unoriented)",
    nr, ns, nr * pr, ns * ps,
    oriented ? { left: "R", right: "L", top: "S", bottom: "I" } : undefined,
    (x, y) => sampleAt(oriented ? nr - 1 - x : x, midA, y),
  );
  const pSagittal = extractPlane(
    oriented ? "Sagittal (A→P)" : "J–K (unoriented)",
    na, ns, na * pa, ns * ps,
    oriented ? { left: "A", right: "P", top: "S", bottom: "I" } : undefined,
    (x, y) => sampleAt(midR, oriented ? na - 1 - x : x, y),
  );

  // Robust 2%–98% window over finite nonzero slice voxels (falling back to all finite voxels).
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
    };
  };

  return {
    dims: [nx, ny, nz],
    frames: nt,
    voxelMm: pixdim,
    oriented,
    windowMin,
    windowMax,
    fingerprint,
    planes: [toRgba(pAxial), toRgba(pCoronal), toRgba(pSagittal)],
  };
}

export async function renderNiftiMosaicFromWorkspace(
  bridge: NeurodeskBridge,
  path: string,
  fileSize: number,
  isCancelled: () => boolean,
): Promise<NiftiMosaicResult> {
  const { header, headerBytes, frameBytes } = await readBoundedFrame0(bridge, path, fileSize, isCancelled);
  if (isCancelled()) throw new Error("Cancelled");
  const fingerprint = await computeContentFingerprint(fileSize, headerBytes, frameBytes);
  if (isCancelled()) throw new Error("Cancelled");
  return renderOrthogonalMosaic(header, frameBytes, fingerprint);
}
