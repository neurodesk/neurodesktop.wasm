/**
 * Zero-dependency SHA-256, strict archive path sanitization, CRC-32,
 * and PKZIP encoder / hardened decoder (STORE + raw DEFLATE) shared across
 * Neurodesk session bundles.
 */

export const MAX_SESSION_ZIP_BYTES = 64 * 1024 * 1024;
export const MAX_SESSION_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const MAX_SESSION_ENTRY_BYTES = 32 * 1024 * 1024;
export const MAX_SESSION_ENTRIES = 512;

export interface ZipEntryInput {
  path: string;
  bytes: Uint8Array;
}

export interface ZipEntryDecoded {
  path: string;
  bytes: Uint8Array;
  compressionMethod: number;
  crc32: number;
}

// ---------------------------------------------------------------------------
// SHA-256 (Web Crypto with pure-JS FIPS 180-4 fallback)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256FallbackHex(data: Uint8Array): string {
  const bitLen = data.byteLength * 8;
  const padLen = ((56 - ((data.byteLength + 1) % 64)) + 64) % 64;
  const buf = new Uint8Array(data.byteLength + 1 + padLen + 8);
  buf.set(data, 0);
  buf[data.byteLength] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(buf.byteLength - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(buf.byteLength - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < buf.byteLength; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("");
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle?.digest) {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
      let out = "";
      for (let i = 0; i < digest.length; i++) out += digest[i].toString(16).padStart(2, "0");
      return out;
    } catch {
      // Fallback below
    }
  }
  return sha256FallbackHex(bytes);
}

// ---------------------------------------------------------------------------
// Strict archive path sanitization
// ---------------------------------------------------------------------------

/** Sanitizes a relative archive/workspace path; rejects traversal, absolute, whitespace padding, NUL, or control chars. */
export function sanitizeSessionEntryPath(raw: string): string {
  if (typeof raw !== "string") throw new Error("Archive path must be a string.");
  if (!raw || raw !== raw.trim()) {
    throw new Error(`Archive path cannot be empty or have leading/trailing whitespace: "${raw}".`);
  }
  if (raw.startsWith("/") || raw.endsWith("/") || raw.includes("\\") || raw.includes("\0")) {
    throw new Error(`Unsafe archive path "${raw}".`);
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    throw new Error(`URI-like archive path is disallowed: "${raw}".`);
  }
  const segs: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Unsafe or non-canonical path segment in "${raw}".`);
    }
    for (let i = 0; i < part.length; i++) {
      const code = part.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) {
        throw new Error(`Archive path contains disallowed control characters: "${raw}".`);
      }
    }
    segs.push(part);
  }
  if (!segs.length) throw new Error("Archive path resolved to empty.");
  return segs.join("/");
}

// ---------------------------------------------------------------------------
// Zero-dependency CRC-32 + ZIP encoder / strict decoder (STORE + raw DEFLATE)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hasZip64ExtraField(extra: Uint8Array): boolean {
  const dv = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  let pos = 0;
  while (pos + 4 <= extra.byteLength) {
    const headerId = dv.getUint16(pos, true);
    const dataSize = dv.getUint16(pos + 2, true);
    if (headerId === 0x0001) return true;
    pos += 4 + dataSize;
  }
  return false;
}

async function compressDeflateRaw(bytes: Uint8Array): Promise<Uint8Array | undefined> {
  if (typeof CompressionStream === "undefined" || bytes.byteLength < 64) return undefined;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return undefined;
  }
}

async function decompressDeflateRaw(
  compressed: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("This environment cannot decompress DEFLATE ZIP entries.");
  }
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`ZIP entry exceeds ${maxBytes} byte uncompressed safety cap.`);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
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

/** Encodes entries into a standard PKZIP archive (UTF-8 names, CRC-32, DEFLATE with STORE fallback). */
export async function encodeZip(entries: readonly ZipEntryInput[]): Promise<Uint8Array> {
  if (entries.length > MAX_SESSION_ENTRIES) {
    throw new Error(`Session bundle cannot exceed ${MAX_SESSION_ENTRIES} files.`);
  }
  const encoder = new TextEncoder();
  const seenLower = new Set<string>();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const rawEntry of entries) {
    const cleanPath = sanitizeSessionEntryPath(rawEntry.path);
    const lowerKey = cleanPath.toLowerCase();
    if (seenLower.has(lowerKey)) throw new Error(`Duplicate ZIP entry path "${cleanPath}".`);
    seenLower.add(lowerKey);
    if (rawEntry.bytes.byteLength > MAX_SESSION_ENTRY_BYTES) {
      throw new Error(`File "${cleanPath}" exceeds ${MAX_SESSION_ENTRY_BYTES} byte entry limit.`);
    }

    const nameBytes = encoder.encode(cleanPath);
    const checksum = crc32(rawEntry.bytes);
    const deflated = await compressDeflateRaw(rawEntry.bytes);
    const useDeflate = deflated !== undefined && deflated.byteLength < rawEntry.bytes.byteLength;
    const payload = useDeflate ? deflated : rawEntry.bytes;
    const method = useDeflate ? 8 : 0;
    const flags = 0x0800; // UTF-8 filename

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const ldv = new DataView(localHeader.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, flags, true);
    ldv.setUint16(8, method, true);
    ldv.setUint16(10, 0, true);
    ldv.setUint16(12, 0x5421, true);
    ldv.setUint32(14, checksum, true);
    ldv.setUint32(18, payload.byteLength, true);
    ldv.setUint32(22, rawEntry.bytes.byteLength, true);
    ldv.setUint16(26, nameBytes.byteLength, true);
    ldv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cdv = new DataView(centralHeader.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, (3 << 8) | 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, flags, true);
    cdv.setUint16(10, method, true);
    cdv.setUint16(12, 0, true);
    cdv.setUint16(14, 0x5421, true);
    cdv.setUint32(16, checksum, true);
    cdv.setUint32(20, payload.byteLength, true);
    cdv.setUint32(24, rawEntry.bytes.byteLength, true);
    cdv.setUint16(28, nameBytes.byteLength, true);
    cdv.setUint16(30, 0, true);
    cdv.setUint16(32, 0, true);
    cdv.setUint16(34, 0, true);
    cdv.setUint16(36, 0, true);
    cdv.setUint32(38, 0o100644 << 16, true);
    cdv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, payload);
    centralParts.push(centralHeader);
    offset += localHeader.byteLength + payload.byteLength;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.byteLength;

  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, centralSize, true);
  edv.setUint32(16, offset, true);
  edv.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  out.set(eocd, pos);
  return out;
}

/**
 * Strictly decodes a PKZIP archive, verifying Central Directory, exact CD consumption,
 * local/CD header parity (flags, method, CRC-32, sizes, filename), rejecting ZIP64,
 * data descriptors, encryption, symlinks, traversal, case-insensitive duplicates, and
 * zip bombs.
 */
export async function decodeZip(
  zipBytes: Uint8Array,
  limits?: {
    maxEntries?: number;
    maxEntryBytes?: number;
    maxTotalBytes?: number;
  },
): Promise<ZipEntryDecoded[]> {
  const maxEntries = limits?.maxEntries ?? MAX_SESSION_ENTRIES;
  const maxEntryBytes = limits?.maxEntryBytes ?? MAX_SESSION_ENTRY_BYTES;
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_SESSION_UNCOMPRESSED_BYTES;

  if (zipBytes.byteLength > MAX_SESSION_ZIP_BYTES) {
    throw new Error(`ZIP archive exceeds ${MAX_SESSION_ZIP_BYTES} byte limit.`);
  }
  if (zipBytes.byteLength < 22) {
    throw new Error("File is too small to be a valid ZIP archive.");
  }

  const dv = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const minEocd = Math.max(0, zipBytes.byteLength - 65557);
  let eocdPos = -1;
  for (let i = zipBytes.byteLength - 22; i >= minEocd; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      const commentLen = dv.getUint16(i + 20, true);
      if (i + 22 + commentLen === zipBytes.byteLength) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0) throw new Error("Invalid ZIP archive: End of Central Directory record not found.");

  const diskNum = dv.getUint16(eocdPos + 4, true);
  const cdDisk = dv.getUint16(eocdPos + 6, true);
  if (diskNum !== 0 || cdDisk !== 0) {
    throw new Error("Multi-disk ZIP archives are not supported.");
  }
  const diskEntries = dv.getUint16(eocdPos + 8, true);
  const entryCount = dv.getUint16(eocdPos + 10, true);
  const cdSize = dv.getUint32(eocdPos + 12, true);
  const cdOffset = dv.getUint32(eocdPos + 16, true);

  if (
    diskEntries === 0xffff ||
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("ZIP64 archives are not supported.");
  }
  if (diskEntries !== entryCount) {
    throw new Error("Invalid ZIP archive: inconsistent Central Directory entry counts.");
  }
  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive contains ${entryCount} entries (limit ${maxEntries}).`);
  }
  if (cdOffset + cdSize !== eocdPos) {
    throw new Error("Invalid ZIP archive: Central Directory bounds do not align with EOCD.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const results: ZipEntryDecoded[] = [];
  const seenLowerPaths = new Set<string>();
  let totalUncompressed = 0;
  let pos = cdOffset;

  for (let idx = 0; idx < entryCount; idx++) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new Error("Invalid ZIP archive: truncated Central Directory header.");
    }
    if (dv.getUint32(pos, true) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: bad Central Directory signature.");
    }
    const versionMadeBy = dv.getUint16(pos + 4, true);
    const flags = dv.getUint16(pos + 8, true);
    const method = dv.getUint16(pos + 10, true);
    const expectedCrc = dv.getUint32(pos + 16, true);
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const externalAttrs = dv.getUint32(pos + 38, true);
    const localOffset = dv.getUint32(pos + 42, true);

    if (
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw new Error("ZIP64 entry sizes/offsets are not supported.");
    }
    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error("Invalid ZIP archive: Central Directory entry out of bounds.");
    }
    const cdNameBytes = zipBytes.subarray(pos + 46, pos + 46 + nameLen);
    const cdExtraBytes = zipBytes.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
    if (hasZip64ExtraField(cdExtraBytes)) {
      throw new Error("ZIP64 extra field is not supported.");
    }
    const rawName = decoder.decode(cdNameBytes);
    pos += 46 + nameLen + extraLen + commentLen;

    if ((flags & 0x0001) !== 0) {
      throw new Error(`Encrypted ZIP entry "${rawName}" is not supported.`);
    }
    if ((flags & 0x0008) !== 0) {
      throw new Error(`Streaming data-descriptor ZIP entry "${rawName}" is not supported.`);
    }
    if ((flags & ~0x0806) !== 0) {
      throw new Error(`Unsupported ZIP general-purpose flags (0x${flags.toString(16)}) for "${rawName}".`);
    }
    const creatorHost = versionMadeBy >>> 8;
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    if (creatorHost === 3 && unixMode === 0o120000) {
      throw new Error(`Symbolic link entry "${rawName}" is forbidden in session bundles.`);
    }
    const isDirectoryEntry = rawName.endsWith("/");
    const cleanPath = sanitizeSessionEntryPath(isDirectoryEntry ? rawName.slice(0, -1) : rawName);
    const lowerKey = cleanPath.toLowerCase();
    if (seenLowerPaths.has(lowerKey)) {
      throw new Error(`Duplicate or case-colliding archive path "${cleanPath}".`);
    }
    seenLowerPaths.add(lowerKey);

    if (isDirectoryEntry) {
      if (compSize !== 0 || uncompSize !== 0) {
        throw new Error(`ZIP directory entry "${rawName}" must have zero payload size.`);
      }
      if (method !== 0) {
        throw new Error(`ZIP directory entry "${rawName}" must use STORE compression (got method ${method}).`);
      }
      if (expectedCrc !== 0) {
        throw new Error(`ZIP directory entry "${rawName}" must have CRC-32 of 0.`);
      }
    }

    if (uncompSize > maxEntryBytes) {
      throw new Error(`Entry "${cleanPath}" (${uncompSize} bytes) exceeds ${maxEntryBytes} byte cap.`);
    }
    if (totalUncompressed + uncompSize > maxTotalBytes) {
      throw new Error(`Archive uncompressed total exceeds ${maxTotalBytes} byte safety cap.`);
    }

    if (localOffset + 30 > cdOffset) {
      throw new Error(`Invalid ZIP local header offset for "${cleanPath}".`);
    }
    if (dv.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header signature for "${cleanPath}".`);
    }
    const localFlags = dv.getUint16(localOffset + 6, true);
    const localMethod = dv.getUint16(localOffset + 8, true);
    const localCrc = dv.getUint32(localOffset + 14, true);
    const localCompSize = dv.getUint32(localOffset + 18, true);
    const localUncompSize = dv.getUint32(localOffset + 22, true);
    const localNameLen = dv.getUint16(localOffset + 26, true);
    const localExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) {
      throw new Error(`ZIP entry payload out of bounds for "${cleanPath}".`);
    }
    const localNameBytes = zipBytes.subarray(localOffset + 30, localOffset + 30 + localNameLen);
    const localExtraBytes = zipBytes.subarray(
      localOffset + 30 + localNameLen,
      localOffset + 30 + localNameLen + localExtraLen,
    );
    if (hasZip64ExtraField(localExtraBytes)) {
      throw new Error(`ZIP64 local extra field is not supported for "${cleanPath}".`);
    }
    if (
      localFlags !== flags ||
      localMethod !== method ||
      localCrc !== expectedCrc ||
      localCompSize !== compSize ||
      localUncompSize !== uncompSize ||
      !bytesEqual(localNameBytes, cdNameBytes)
    ) {
      throw new Error(`ZIP local header disagrees with Central Directory for "${cleanPath}".`);
    }
    if (isDirectoryEntry) {
      continue;
    }

    const compressedPayload = zipBytes.subarray(dataStart, dataEnd);

    let decoded: Uint8Array;
    if (method === 0) {
      if (compSize !== uncompSize) {
        throw new Error(`Corrupt STORE entry "${cleanPath}": size mismatch.`);
      }
      decoded = compressedPayload.slice();
    } else if (method === 8) {
      const cap = Math.min(uncompSize, maxEntryBytes, maxTotalBytes - totalUncompressed);
      decoded = await decompressDeflateRaw(compressedPayload, cap);
      if (decoded.byteLength !== uncompSize) {
        throw new Error(`Corrupt DEFLATE entry "${cleanPath}": uncompressed size mismatch.`);
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${cleanPath}".`);
    }

    const actualCrc = crc32(decoded);
    if (actualCrc !== expectedCrc) {
      throw new Error(`CRC-32 mismatch for "${cleanPath}" (corrupt archive).`);
    }
    totalUncompressed += decoded.byteLength;
    results.push({
      path: cleanPath,
      bytes: decoded,
      compressionMethod: method,
      crc32: actualCrc,
    });
  }

  if (pos !== cdOffset + cdSize) {
    throw new Error("Invalid ZIP archive: trailing unconsumed bytes in Central Directory.");
  }

  return results;
}
