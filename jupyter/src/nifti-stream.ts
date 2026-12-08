import {
  GZIP_CHUNK_BYTES,
  MAX_EXTENSION_BYTES,
  MAX_FRAME0_BYTES,
  type NiftiRangeReader,
  type ParsedNiftiHeader,
} from "./nifti-types.ts";
import { parseNiftiHeader, readVoxel, sniffNiftiHeaderFormat } from "./nifti-header.ts";

export async function computeContentFingerprint(
  fileSize: number,
  headerBytes: Uint8Array,
  frameBytes: Uint8Array,
): Promise<string> {
  // Deterministic content fingerprint over file size + NIfTI header (348 bytes for NIfTI-1,
  // 540 bytes for NIfTI-2) + frame 0 bytes. Preserves exact NIfTI-1 fingerprints!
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

export async function readBoundedFrame0(
  bridge: NiftiRangeReader,
  path: string,
  fileSize: number,
  isCancelled: () => boolean,
): Promise<{ header: ParsedNiftiHeader; headerBytes: Uint8Array; frameBytes: Uint8Array }> {
  const headProbe = await bridge.readRange(path, 0, Math.min(544, fileSize));
  if (isCancelled()) throw new Error("Cancelled");
  const isGzip = headProbe.byteLength >= 2 && headProbe[0] === 0x1f && headProbe[1] === 0x8b;

  if (!isGzip) {
    const header = parseNiftiHeader(headProbe);
    const need = header.nx * header.ny * header.nz * header.bytesPerVoxel;
    if (header.voxOffset + need > fileSize) {
      throw new Error(`Truncated NIfTI-${header.version} volume (need ${header.voxOffset + need} bytes, got ${fileSize}).`);
    }
    const frameBytes = await bridge.readRange(path, header.voxOffset, need);
    if (isCancelled()) throw new Error("Cancelled");
    if (frameBytes.byteLength < need) {
      throw new Error(`Truncated NIfTI-${header.version} voxel payload.`);
    }
    return { header, headerBytes: headProbe.subarray(0, header.headerSize), frameBytes };
  }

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
  let expectedHeaderSize: 348 | 540 | undefined;
  let header: ParsedNiftiHeader | undefined;
  let headerBytes: Uint8Array | undefined;
  const hardCap = MAX_FRAME0_BYTES + MAX_EXTENSION_BYTES + 4096;
  let targetBytes = hardCap;

  const copyPrefix = (len: number): Uint8Array => {
    const buf = new Uint8Array(len);
    let pos = 0;
    for (const c of chunks) {
      const take = Math.min(len - pos, c.byteLength);
      buf.set(c.subarray(0, take), pos);
      pos += take;
      if (pos >= len) break;
    }
    return buf;
  };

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

      if (!expectedHeaderSize && total >= 4) {
        const sniff = sniffNiftiHeaderFormat(copyPrefix(4));
        expectedHeaderSize = sniff.headerSize;
      }

      if (!header && expectedHeaderSize && total >= expectedHeaderSize) {
        const hdrBuf = copyPrefix(expectedHeaderSize);
        headerBytes = hdrBuf;
        header = parseNiftiHeader(hdrBuf);
        targetBytes = header.voxOffset + header.nx * header.ny * header.nz * header.bytesPerVoxel;
        if (targetBytes > hardCap) {
          stopFeeding = true;
          await reader.cancel().catch(() => {});
          throw new Error("Decompressed NIfTI prefix + frame 0 exceeds memory cap.");
        }
      }

      if (total >= targetBytes) {
        stopFeeding = true;
        await reader.cancel().catch(() => {});
        break;
      }
      if (total > hardCap) {
        stopFeeding = true;
        await reader.cancel().catch(() => {});
        throw new Error("Decompressed NIfTI volume exceeded QC thumbnail cap.");
      }
    }
  } finally {
    stopFeeding = true;
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await feedTask.catch(() => {});
  }

  if (feedError) throw feedError;
  if (!header || !headerBytes) throw new Error("Gzipped NIfTI file ended before its header.");
  const need = header.nx * header.ny * header.nz * header.bytesPerVoxel;
  if (total < header.voxOffset + need) {
    throw new Error(`Truncated compressed NIfTI-${header.version} volume.`);
  }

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

export const STREAM_4D_MAX_SAMPLES = 60_000_000;
const MAX_VERIFY_4D_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Streams a NIfTI-1/2 volume (uncompressed `.nii` or gzip `.nii.gz`) frame by frame,
 * decoding each 3D frame into a single reusable `Float64Array(nVox3D)` with `scl_slope`/`scl_inter`
 * applied so peak memory stays `O(nVox3D)` regardless of the number of 4D frames.
 *
 * - Enforces `nx * ny * nz * nt <= maxSamples` immediately after parsing the header
 *   (unless `validateOnly` is set, e.g. for DWI payload verification which does not accumulate
 *   per-voxel temporal stats and only checks byte length + gzip EOF CRC32/ISIZE integrity).
 * - Always drains gzip streams to EOF after the last declared frame so truncated/missing-trailer
 *   `.nii.gz` files are rejected by `DecompressionStream("gzip")`.
 */
export async function streamNiftiFrames(
  bridge: NiftiRangeReader,
  path: string,
  fileSize: number,
  opts: { maxSamples?: number; validateOnly?: boolean; isCancelled: () => boolean },
  onFrame: (frameIndex: number, scaledVoxels: Float64Array, header: ParsedNiftiHeader) => void,
): Promise<{ header: ParsedNiftiHeader; framesRead: number }> {
  const validateOnly = Boolean(opts.validateOnly);
  const maxSamples = opts.maxSamples ?? (validateOnly ? Number.POSITIVE_INFINITY : STREAM_4D_MAX_SAMPLES);
  const isCancelled = opts.isCancelled;
  const headProbe = await bridge.readRange(path, 0, Math.min(544, fileSize));
  if (isCancelled()) throw new Error("Cancelled");
  const isGzip = headProbe.byteLength >= 2 && headProbe[0] === 0x1f && headProbe[1] === 0x8b;

  const decodeFrameInto = (
    header: ParsedNiftiHeader,
    rawFrame: Uint8Array,
    dst: Float64Array,
  ): void => {
    const dv = new DataView(rawFrame.buffer, rawFrame.byteOffset, rawFrame.byteLength);
    const nVox3D = header.nx * header.ny * header.nz;
    const { bytesPerVoxel, datatype, littleEndian, slope, inter } = header;
    for (let v = 0; v < nVox3D; v++) {
      const raw = readVoxel(dv, v * bytesPerVoxel, datatype, littleEndian);
      dst[v] = Number.isFinite(raw) ? raw * slope + inter : Number.NaN;
    }
  };

  if (!isGzip) {
    const header = parseNiftiHeader(headProbe);
    const nVox3D = header.nx * header.ny * header.nz;
    const totalSamples = nVox3D * header.nt;
    if (totalSamples > maxSamples) {
      throw Object.assign(
        new Error(
          `4D volume has ${totalSamples.toLocaleString()} samples, exceeding streaming QC cap (${maxSamples.toLocaleString()}).`,
        ),
        { code: "SAMPLE_CAP" },
      );
    }
    const frameBytes = nVox3D * header.bytesPerVoxel;
    const neededTotalBytes = header.voxOffset + frameBytes * header.nt;
    if (fileSize < neededTotalBytes) {
      const availFrames = Math.floor(Math.max(0, fileSize - header.voxOffset) / frameBytes);
      throw new Error(
        `Truncated 4D NIfTI-${header.version} volume (expected ${header.nt} frames, file only holds ${availFrames}).`,
      );
    }
    if (validateOnly) {
      return { header, framesRead: header.nt };
    }
    const scaled = new Float64Array(nVox3D);
    let framesRead = 0;
    for (let t = 0; t < header.nt; t++) {
      if (isCancelled()) throw new Error("Cancelled");
      const raw = await bridge.readRange(path, header.voxOffset + t * frameBytes, frameBytes);
      if (isCancelled()) throw new Error("Cancelled");
      if (raw.byteLength < frameBytes) {
        throw new Error(
          `Truncated 4D NIfTI-${header.version} frame ${t} (expected ${frameBytes} bytes, got ${raw.byteLength}).`,
        );
      }
      decodeFrameInto(header, raw, scaled);
      onFrame(t, scaled, header);
      framesRead++;
      if ((t + 1) % 8 === 0) {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    }
    return { header, framesRead };
  }

  // Streaming gzip decompression: hold at most one 3D frame buffer (or zero buffers in validateOnly mode)
  // and drain to EOF so DecompressionStream validates the 8-byte gzip CRC32/ISIZE trailer.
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

  const hdrPrefixChunks: Uint8Array[] = [];
  let hdrPrefixTotal = 0;
  let expectedHeaderSize: 348 | 540 | undefined;
  let header: ParsedNiftiHeader | undefined;
  let streamOffset = 0;
  let frameBytes = 0;
  let expectedEndBytes = 0;
  let maxAllowedStreamBytes = MAX_VERIFY_4D_UNCOMPRESSED_BYTES;
  let frameBuf: Uint8Array | undefined;
  let scaledBuf: Float64Array | undefined;
  let framePos = 0;
  let framesRead = 0;

  const copyHdrPrefix = (len: number): Uint8Array => {
    const out = new Uint8Array(len);
    let pos = 0;
    for (const c of hdrPrefixChunks) {
      const take = Math.min(len - pos, c.byteLength);
      out.set(c.subarray(0, take), pos);
      pos += take;
      if (pos >= len) break;
    }
    return out;
  };

  try {
    for (;;) {
      if (isCancelled()) {
        stopFeeding = true;
        throw new Error("Cancelled");
      }
      const { done, value } = await reader.read();
      if (done) break;
      const chunkStart = streamOffset;
      streamOffset += value.byteLength;

      if (!header) {
        hdrPrefixChunks.push(value);
        hdrPrefixTotal += value.byteLength;
        if (!expectedHeaderSize && hdrPrefixTotal >= 4) {
          expectedHeaderSize = sniffNiftiHeaderFormat(copyHdrPrefix(4)).headerSize;
        }
        if (expectedHeaderSize && hdrPrefixTotal >= expectedHeaderSize) {
          header = parseNiftiHeader(copyHdrPrefix(expectedHeaderSize));
          const nVox3D = header.nx * header.ny * header.nz;
          const totalSamples = nVox3D * header.nt;
          if (totalSamples > maxSamples) {
            stopFeeding = true;
            await reader.cancel().catch(() => {});
            throw Object.assign(
              new Error(
                `4D volume has ${totalSamples.toLocaleString()} samples, exceeding streaming QC cap (${maxSamples.toLocaleString()}).`,
              ),
              { code: "SAMPLE_CAP" },
            );
          }
          frameBytes = nVox3D * header.bytesPerVoxel;
          expectedEndBytes = header.voxOffset + frameBytes * header.nt;
          if (expectedEndBytes > MAX_VERIFY_4D_UNCOMPRESSED_BYTES) {
            stopFeeding = true;
            await reader.cancel().catch(() => {});
            throw Object.assign(
              new Error(
                `4D uncompressed volume size (${expectedEndBytes.toLocaleString()} bytes) exceeds streaming cap.`,
              ),
              { code: "SIZE_CAP" },
            );
          }
          maxAllowedStreamBytes = expectedEndBytes + 64 * 1024;
          if (!validateOnly) {
            frameBuf = new Uint8Array(frameBytes);
            scaledBuf = new Float64Array(nVox3D);

            // Drain any voxel bytes already buffered beyond header.voxOffset
            let pos = 0;
            for (const c of hdrPrefixChunks) {
              const cEnd = pos + c.byteLength;
              if (cEnd > header.voxOffset) {
                let idx = Math.max(0, header.voxOffset - pos);
                while (idx < c.byteLength && framesRead < header.nt) {
                  const take = Math.min(frameBytes - framePos, c.byteLength - idx);
                  frameBuf.set(c.subarray(idx, idx + take), framePos);
                  framePos += take;
                  idx += take;
                  if (framePos === frameBytes) {
                    decodeFrameInto(header, frameBuf, scaledBuf);
                    onFrame(framesRead, scaledBuf, header);
                    framesRead++;
                    framePos = 0;
                  }
                }
              }
              pos = cEnd;
            }
          }
          hdrPrefixChunks.length = 0;
        }
        if (streamOffset > maxAllowedStreamBytes) {
          stopFeeding = true;
          await reader.cancel().catch(() => {});
          throw new Error("Decompressed 4D NIfTI stream exceeded expected payload size.");
        }
        continue;
      }

      if (streamOffset > maxAllowedStreamBytes) {
        stopFeeding = true;
        await reader.cancel().catch(() => {});
        throw new Error("Decompressed 4D NIfTI stream exceeded expected payload size.");
      }
      if (validateOnly || !frameBuf || !scaledBuf) continue;
      if (streamOffset <= header.voxOffset || framesRead >= header.nt) continue;
      let idx = Math.max(0, header.voxOffset - chunkStart);
      while (idx < value.byteLength && framesRead < header.nt) {
        const take = Math.min(frameBytes - framePos, value.byteLength - idx);
        frameBuf.set(value.subarray(idx, idx + take), framePos);
        framePos += take;
        idx += take;
        if (framePos === frameBytes) {
          decodeFrameInto(header, frameBuf, scaledBuf);
          onFrame(framesRead, scaledBuf, header);
          framesRead++;
          framePos = 0;
        }
      }
    }
  } finally {
    stopFeeding = true;
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await feedTask.catch(() => {});
  }

  if (feedError) throw feedError;
  if (!header) throw new Error("Gzipped NIfTI file ended before its header.");
  if (validateOnly) {
    const availFrames = frameBytes > 0 ? Math.min(header.nt, Math.floor(Math.max(0, streamOffset - header.voxOffset) / frameBytes)) : 0;
    if (availFrames < header.nt) {
      throw new Error(
        `Truncated compressed 4D NIfTI-${header.version} volume (expected ${header.nt} frames, read ${availFrames}).`,
      );
    }
    return { header, framesRead: availFrames };
  }
  if (framesRead < header.nt) {
    throw new Error(
      `Truncated compressed 4D NIfTI-${header.version} volume (expected ${header.nt} frames, read ${framesRead}).`,
    );
  }
  return { header, framesRead };
}
