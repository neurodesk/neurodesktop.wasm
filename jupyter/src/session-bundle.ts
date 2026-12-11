import type { NeurodeskBridge } from "./bridge.ts";

export const SESSION_BUNDLE_SCHEMA_VERSION = 1;
export const SESSION_MANIFEST_FILENAME = "neurodesk-session.json";
export const MAX_SESSION_ZIP_BYTES = 64 * 1024 * 1024;
export const MAX_SESSION_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const MAX_SESSION_ENTRY_BYTES = 32 * 1024 * 1024;
export const MAX_SESSION_ENTRIES = 512;

export type SessionFileCategory = "notebook" | "pipeline" | "bookmark" | "qc" | "bids-meta";

export interface SessionPinnedContainer {
  container: string;
  source: string;
}

export interface SessionManifestFile {
  path: string;
  category: SessionFileCategory;
  sizeBytes: number;
  sha256: string;
}

export interface SessionBundleManifest {
  schemaVersion: 1;
  createdAt: string;
  sourceView: "jupyter" | "containers" | "desktop";
  pinnedContainers: SessionPinnedContainer[];
  files: SessionManifestFile[];
}

export interface SessionFilePrecondition {
  existed: boolean;
  type?: string;
  size?: number;
  mtimeMs?: number;
  version?: number;
  ino?: string;
}

function normalizeIno(ino: number | bigint | string | undefined): string | undefined {
  if (typeof ino === "bigint") return ino.toString();
  if (typeof ino === "number" && Number.isFinite(ino)) return String(ino);
  if (typeof ino === "string" && ino.length > 0) return ino;
  return undefined;
}

export type SessionCappedReadResult =
  | { status: "ok"; bytes: Uint8Array }
  | { status: "mounted"; mountRoot: string }
  | { status: "too-large"; size: number }
  | { status: "missing" };

export interface SessionBundleWorkspaceLike {
  find(pattern: RegExp): Promise<string[]>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
  stat(
    path: string,
  ): Promise<
    | { type: string; size?: number; mtime?: number; mtimeMs?: number; version?: number; ino?: number | bigint | string }
    | undefined
  >;
  mountedRootFor?: (path: string) => string | undefined;
  /** Optional synchronous/atomic mount-excluding capped read for export. */
  readMemoryFileCapped?: (
    path: string,
    maxBytes: number,
  ) => SessionCappedReadResult | Promise<SessionCappedReadResult>;
  /** Optional atomic memory-only batch commit with synchronous preconditions (never touches mounted host folders). */
  commitStagedMemoryFiles?: (
    files: ReadonlyMap<string, Uint8Array>,
    preconditions?: ReadonlyMap<string, SessionFilePrecondition>,
  ) => string[] | Promise<string[]>;
}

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

export interface SessionPreviewEntry {
  path: string;
  category: SessionFileCategory;
  sizeBytes: number;
  status: "create" | "overwrite" | "blocked";
  reason?: string;
  /** Destination snapshot captured at preview time for TOCTOU revalidation on commit. */
  destSnapshot: {
    existed: boolean;
    type?: string;
    size?: number;
    mtime?: number;
    version?: number;
    ino?: string;
  };
}

export interface SessionBundlePreview {
  manifest: SessionBundleManifest;
  entries: SessionPreviewEntry[];
  conflicts: string[];
  blocked: string[];
  pinnedContainers: SessionPinnedContainer[];
  totalBytes: number;
}

export interface SessionBundleImportResult {
  written: string[];
  renamed: Array<{ from: string; to: string }>;
  skipped: string[];
  blocked: string[];
  pinnedContainers: SessionPinnedContainer[];
  manifest: SessionBundleManifest;
}

export type SessionImportConflictPolicy = "skip" | "overwrite" | "rename";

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
// Strict workspace path sanitization & artifact classification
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

/** Classifies whether a `/data` file belongs in a portable reproducible session bundle. */
export function classifySessionArtifact(path: string): SessionFileCategory | undefined {
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  if (segments.some((seg) => seg.startsWith("."))) return undefined;
  const base = segments[segments.length - 1] ?? "";
  if (lower.endsWith(".ipynb")) return "notebook";
  if (lower.endsWith(".neurodesk-pipeline.json")) return "pipeline";
  if (lower.endsWith(".niivue.json")) return "bookmark";
  if (
    base === "qc_ratings.tsv" ||
    base === "qc_report.html" ||
    base === "cohort_report.html" ||
    base.endsWith("_qc.json") ||
    base.endsWith("_dseg.tsv")
  ) {
    return "qc";
  }
  if (
    base === "dataset_description.json" ||
    base === "participants.tsv" ||
    base === "participants.json"
  ) {
    return "bids-meta";
  }
  return undefined;
}

/** Extracts container/build pins from `.ipynb` (`metadata.neurodesk`) or `.neurodesk-pipeline.json`. */
export function extractPinnedContainers(path: string, bytes: Uint8Array): SessionPinnedContainer[] {
  const pins: SessionPinnedContainer[] = [];
  const lower = path.toLowerCase();
  if (!lower.endsWith(".ipynb") && !lower.endsWith(".neurodesk-pipeline.json")) return pins;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return pins;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return pins;
  const obj = parsed as Record<string, unknown>;
  if (lower.endsWith(".ipynb")) {
    const meta = obj.metadata as Record<string, unknown> | undefined;
    const nd = meta?.neurodesk as Record<string, unknown> | undefined;
    const candidate =
      (typeof nd?.build === "string" && nd.build.trim()) ||
      (typeof nd?.container === "string" && nd.container.trim()) ||
      (typeof nd?.tool === "string" && nd.tool.trim()) ||
      undefined;
    if (candidate) pins.push({ container: candidate, source: path });
  } else if (lower.endsWith(".neurodesk-pipeline.json")) {
    const steps = Array.isArray(obj.steps) ? obj.steps : Array.isArray(obj.nodes) ? obj.nodes : [];
    for (const step of steps) {
      if (!step || typeof step !== "object") continue;
      const s = step as Record<string, unknown>;
      const c =
        (typeof s.build === "string" && s.build.trim()) ||
        (typeof s.container === "string" && s.container.trim()) ||
        (typeof s.tool === "string" && s.tool.trim()) ||
        (typeof s.toolId === "string" && s.toolId.trim()) ||
        undefined;
      if (c) pins.push({ container: c, source: path });
    }
  }
  return pins;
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
      // Tighten DEFLATE cap to the exact declared uncompressed size (never letting a lying entry inflate past uncompSize).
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

// ---------------------------------------------------------------------------
// High-level Session Bundle Export / Preview / Import
// ---------------------------------------------------------------------------

/** Collects reproducible session artifacts from writable `/data` and packs `.neurodesk-session.zip`. */
export async function exportSessionBundleZip(
  workspace: SessionBundleWorkspaceLike,
  options: {
    sourceView: "jupyter" | "containers" | "desktop";
    includePaths?: readonly string[];
  },
): Promise<{
  zipBytes: Uint8Array;
  manifest: SessionBundleManifest;
  filename: string;
  skippedCount: number;
  truncated: boolean;
}> {
  const allPaths = options.includePaths
    ? [...options.includePaths]
    : (await workspace.find(/./)).sort();

  const entries: ZipEntryInput[] = [];
  const manifestFiles: SessionManifestFile[] = [];
  const pinMap = new Map<string, SessionPinnedContainer>();
  // Reserve 512 KiB of the uncompressed cap for the manifest JSON itself.
  const maxPayloadBytes = MAX_SESSION_UNCOMPRESSED_BYTES - 512 * 1024;
  let totalBytes = 0;
  let skippedCount = 0;
  let truncated = false;

  for (const rawPath of allPaths) {
    let clean: string;
    try {
      clean = sanitizeSessionEntryPath(rawPath);
    } catch {
      continue;
    }
    const category = classifySessionArtifact(clean);
    if (!category) continue;
    // Never include files from mounted host folders in portable session bundles.
    if (workspace.mountedRootFor?.(clean)) {
      skippedCount++;
      continue;
    }
    if (entries.length >= MAX_SESSION_ENTRIES - 1) {
      truncated = true;
      break;
    }

    const remainingBudget = maxPayloadBytes - totalBytes;
    const entryCap = Math.min(MAX_SESSION_ENTRY_BYTES, remainingBudget);
    let bytes: Uint8Array;
    if (workspace.readMemoryFileCapped) {
      // Atomic mount-excluding capped read eliminates TOCTOU between stat() and read().
      const readRes = await workspace.readMemoryFileCapped(clean, entryCap);
      if (readRes.status === "missing") continue;
      if (readRes.status === "mounted") {
        skippedCount++;
        continue;
      }
      if (readRes.status === "too-large") {
        if (readRes.size <= MAX_SESSION_ENTRY_BYTES && readRes.size > remainingBudget) {
          truncated = true;
        }
        skippedCount++;
        continue;
      }
      bytes = readRes.bytes;
    } else {
      // Fallback for custom workspace adapters: check stat BEFORE reading bytes into memory.
      const st = await workspace.stat(clean).catch(() => undefined);
      if (!st || st.type === "dir" || st.type === "symlink") continue;
      if (typeof st.size === "number" && st.size > MAX_SESSION_ENTRY_BYTES) {
        skippedCount++;
        continue;
      }
      if (typeof st.size === "number" && st.size > remainingBudget) {
        truncated = true;
        skippedCount++;
        continue;
      }
      try {
        bytes = await workspace.read(clean);
      } catch {
        continue;
      }
      if (bytes.byteLength > MAX_SESSION_ENTRY_BYTES) {
        skippedCount++;
        continue;
      }
      if (bytes.byteLength > remainingBudget) {
        truncated = true;
        skippedCount++;
        continue;
      }
    }
    totalBytes += bytes.byteLength;

    const hash = await sha256Hex(bytes);
    entries.push({ path: clean, bytes });
    manifestFiles.push({
      path: clean,
      category,
      sizeBytes: bytes.byteLength,
      sha256: hash,
    });
    for (const pin of extractPinnedContainers(clean, bytes)) {
      pinMap.set(`${pin.container}\0${pin.source}`, pin);
    }
  }

  const manifest: SessionBundleManifest = {
    schemaVersion: SESSION_BUNDLE_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    sourceView: options.sourceView,
    pinnedContainers: [...pinMap.values()],
    files: manifestFiles,
  };

  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n");
  if (totalBytes + manifestBytes.byteLength > MAX_SESSION_UNCOMPRESSED_BYTES) {
    throw new Error("Session bundle exceeds the 64 MiB uncompressed safety limit.");
  }
  const zipBytes = await encodeZip([
    { path: SESSION_MANIFEST_FILENAME, bytes: manifestBytes },
    ...entries,
  ]);
  if (zipBytes.byteLength > MAX_SESSION_ZIP_BYTES) {
    throw new Error("Encoded session bundle exceeds the 64 MiB ZIP size limit.");
  }

  const stamp = manifest.createdAt.slice(0, 10);
  return {
    zipBytes,
    manifest,
    filename: `neurodesk-session-${stamp}.neurodesk-session.zip`,
    skippedCount,
    truncated,
  };
}

function parseManifest(bytes: Uint8Array): SessionBundleManifest {
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Session manifest must be a JSON object.");
  }
  if (parsed.schemaVersion !== SESSION_BUNDLE_SCHEMA_VERSION) {
    throw new Error(`Unsupported session bundle schemaVersion "${String(parsed.schemaVersion)}".`);
  }
  if (!Array.isArray(parsed.files)) {
    throw new Error("Session manifest is missing required files array.");
  }
  const seenLower = new Set<string>();
  const files: SessionManifestFile[] = [];
  for (let i = 0; i < parsed.files.length; i++) {
    const raw = parsed.files[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Manifest files[${i}] must be an object.`);
    }
    const f = raw as Record<string, unknown>;
    const clean = sanitizeSessionEntryPath(f.path as string);
    const lowerKey = clean.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`Manifest contains duplicate path "${clean}".`);
    }
    seenLower.add(lowerKey);
    const expectedCategory = classifySessionArtifact(clean);
    if (!expectedCategory || f.category !== expectedCategory) {
      throw new Error(`Manifest files[${i}] ("${clean}") has invalid category "${String(f.category)}".`);
    }
    if (
      typeof f.sizeBytes !== "number" ||
      !Number.isInteger(f.sizeBytes) ||
      f.sizeBytes < 0 ||
      f.sizeBytes > MAX_SESSION_ENTRY_BYTES
    ) {
      throw new Error(`Manifest files[${i}] ("${clean}") has invalid sizeBytes.`);
    }
    if (typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(f.sha256)) {
      throw new Error(`Manifest files[${i}] ("${clean}") is missing a valid 64-hex sha256 digest.`);
    }
    files.push({
      path: clean,
      category: expectedCategory,
      sizeBytes: f.sizeBytes,
      sha256: f.sha256.toLowerCase(),
    });
  }
  const pinnedContainers = Array.isArray(parsed.pinnedContainers)
    ? (parsed.pinnedContainers as SessionPinnedContainer[]).filter(
        (p) => p && typeof p.container === "string" && typeof p.source === "string",
      )
    : [];
  const sv = parsed.sourceView;
  const sourceView: SessionBundleManifest["sourceView"] =
    sv === "jupyter" || sv === "containers" || sv === "desktop" ? sv : "containers";
  return {
    schemaVersion: 1,
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
    sourceView,
    pinnedContainers,
    files,
  };
}

/** Validates a `.neurodesk-session.zip` archive (requiring strict manifest bijection + SHA-256 + sizes) and previews creates, overwrites, and blocked mounts. */
export async function previewSessionBundleImport(
  workspace: SessionBundleWorkspaceLike,
  zipBytes: Uint8Array,
): Promise<{ preview: SessionBundlePreview; decodedEntries: ZipEntryDecoded[] }> {
  const decoded = await decodeZip(zipBytes);
  let manifest: SessionBundleManifest | undefined;
  const dataEntries: ZipEntryDecoded[] = [];
  const pinMap = new Map<string, SessionPinnedContainer>();

  for (const entry of decoded) {
    if (entry.path === SESSION_MANIFEST_FILENAME) {
      manifest = parseManifest(entry.bytes);
      continue;
    }
    const category = classifySessionArtifact(entry.path);
    if (!category) {
      throw new Error(
        `Archive contains unsupported or hidden file "${entry.path}". Only reproducible session artifacts (.ipynb, .neurodesk-pipeline.json, .niivue.json, QC/BIDS metadata) are allowed.`,
      );
    }
    dataEntries.push(entry);
    for (const pin of extractPinnedContainers(entry.path, entry.bytes)) {
      pinMap.set(`${pin.container}\0${pin.source}`, pin);
    }
  }

  if (!manifest) {
    throw new Error(`Session bundle is missing required "${SESSION_MANIFEST_FILENAME}" manifest.`);
  }

  // Enforce strict 1-to-1 bijection + exact size + SHA-256 digest for EVERY archive entry.
  const byPath = new Map(dataEntries.map((e) => [e.path, e]));
  const manifestPaths = new Set<string>();
  for (const mf of manifest.files) {
    manifestPaths.add(mf.path);
    const found = byPath.get(mf.path);
    if (!found) {
      throw new Error(`Manifest lists "${mf.path}", but it is missing from the ZIP archive.`);
    }
    if (found.bytes.byteLength !== mf.sizeBytes) {
      throw new Error(`Size mismatch for "${mf.path}" (manifest=${mf.sizeBytes}, actual=${found.bytes.byteLength}).`);
    }
    const actual = await sha256Hex(found.bytes);
    if (actual !== mf.sha256) {
      throw new Error(`SHA-256 digest mismatch for "${mf.path}" in session bundle.`);
    }
  }
  for (const entry of dataEntries) {
    if (!manifestPaths.has(entry.path)) {
      throw new Error(`Archive contains unlisted file "${entry.path}" not declared in ${SESSION_MANIFEST_FILENAME}.`);
    }
  }
  for (const pin of manifest.pinnedContainers) {
    pinMap.set(`${pin.container}\0${pin.source}`, pin);
  }

  const previewEntries: SessionPreviewEntry[] = [];
  const conflicts: string[] = [];
  const blocked: string[] = [];
  let totalBytes = 0;

  for (const entry of dataEntries) {
    const category = classifySessionArtifact(entry.path)!;
    totalBytes += entry.bytes.byteLength;
    const mountedRoot = workspace.mountedRootFor?.(entry.path);
    if (mountedRoot) {
      blocked.push(entry.path);
      previewEntries.push({
        path: entry.path,
        category,
        sizeBytes: entry.bytes.byteLength,
        status: "blocked",
        reason: `Targets mounted local folder /data/${mountedRoot}`,
        destSnapshot: { existed: false },
      });
      continue;
    }
    const existing = await workspace.stat(entry.path).catch(() => undefined);
    if (existing) {
      const mtime = existing.mtime ?? existing.mtimeMs;
      const snapshot = {
        existed: true,
        type: existing.type,
        size: existing.size,
        mtime,
        version: existing.version,
        ino: normalizeIno(existing.ino),
      };
      if (existing.type === "dir") {
        blocked.push(entry.path);
        previewEntries.push({
          path: entry.path,
          category,
          sizeBytes: entry.bytes.byteLength,
          status: "blocked",
          reason: `Destination /data/${entry.path} is an existing directory`,
          destSnapshot: snapshot,
        });
        continue;
      }
      conflicts.push(entry.path);
      previewEntries.push({
        path: entry.path,
        category,
        sizeBytes: entry.bytes.byteLength,
        status: "overwrite",
        destSnapshot: snapshot,
      });
    } else {
      previewEntries.push({
        path: entry.path,
        category,
        sizeBytes: entry.bytes.byteLength,
        status: "create",
        destSnapshot: { existed: false },
      });
    }
  }

  return {
    preview: {
      manifest,
      entries: previewEntries,
      conflicts,
      blocked,
      pinnedContainers: [...pinMap.values()],
      totalBytes,
    },
    decodedEntries: dataEntries,
  };
}

async function allocateNonConflictingPath(
  workspace: SessionBundleWorkspaceLike,
  origPath: string,
  reservedLower: ReadonlySet<string>,
): Promise<string> {
  const slash = origPath.lastIndexOf("/");
  const dir = slash >= 0 ? origPath.slice(0, slash) : "";
  const file = slash >= 0 ? origPath.slice(slash + 1) : origPath;
  const dot = file.indexOf(".");
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : "";
  for (let n = 1; n <= 999; n++) {
    const candidate = `${dir ? `${dir}/` : ""}${stem}-imported-${n}${ext}`;
    if (
      !reservedLower.has(candidate.toLowerCase()) &&
      !workspace.mountedRootFor?.(candidate) &&
      !(await workspace.stat(candidate).catch(() => undefined))
    ) {
      return candidate;
    }
  }
  throw new Error(`Could not allocate non-conflicting path for "${origPath}".`);
}

function assertPreviewStillValid(
  expected: SessionBundlePreview,
  live: SessionBundlePreview,
): void {
  const liveByPath = new Map(live.entries.map((e) => [e.path, e]));
  if (expected.entries.length !== live.entries.length) {
    throw new Error("Session archive contents changed since preview; please retry import.");
  }
  for (const exp of expected.entries) {
    const cur = liveByPath.get(exp.path);
    if (!cur) {
      throw new Error(`Session entry "${exp.path}" missing on commit; please retry import.`);
    }
    if (exp.status !== cur.status) {
      throw new Error(
        `Workspace state changed for "/data/${exp.path}" since preview (${exp.status} -> ${cur.status}); aborting import before writing.`,
      );
    }
    if (
      exp.destSnapshot.existed !== cur.destSnapshot.existed ||
      exp.destSnapshot.type !== cur.destSnapshot.type ||
      exp.destSnapshot.size !== cur.destSnapshot.size ||
      exp.destSnapshot.mtime !== cur.destSnapshot.mtime ||
      exp.destSnapshot.version !== cur.destSnapshot.version ||
      exp.destSnapshot.ino !== cur.destSnapshot.ino
    ) {
      throw new Error(
        `Destination "/data/${exp.path}" was modified after preview; aborting import before writing.`,
      );
    }
  }
}

/** Imports validated session bundle artifacts into `/data` with TOCTOU revalidation and atomic memory commit when available. */
export async function importSessionBundleZip(
  workspace: SessionBundleWorkspaceLike,
  zipBytes: Uint8Array,
  options: {
    conflictPolicy?: SessionImportConflictPolicy;
    expectedPreview?: SessionBundlePreview;
  } = {},
): Promise<SessionBundleImportResult> {
  const policy: SessionImportConflictPolicy = options.conflictPolicy ?? "skip";
  const { preview, decodedEntries } = await previewSessionBundleImport(workspace, zipBytes);
  if (options.expectedPreview) {
    assertPreviewStillValid(options.expectedPreview, preview);
  }
  const byPath = new Map(decodedEntries.map((e) => [e.path, e]));
  const expectedByPath = options.expectedPreview
    ? new Map(options.expectedPreview.entries.map((e) => [e.path, e]))
    : undefined;

  // Reserve all incoming non-skipped target paths first so `rename` never collides with another entry in the same bundle.
  const reservedLower = new Set<string>(
    preview.entries.filter((e) => e.status !== "blocked").map((e) => e.path.toLowerCase()),
  );

  const staged = new Map<string, Uint8Array>();
  const preconditions = new Map<string, SessionFilePrecondition>();
  const renamed: Array<{ from: string; to: string }> = [];
  const skipped: string[] = [];
  const blocked: string[] = [];

  for (const item of preview.entries) {
    if (item.status === "blocked") {
      blocked.push(item.path);
      continue;
    }
    const entry = byPath.get(item.path);
    if (!entry) continue;
    if (item.status === "overwrite") {
      if (policy === "skip") {
        skipped.push(item.path);
        continue;
      }
      if (policy === "rename") {
        const dest = await allocateNonConflictingPath(workspace, item.path, reservedLower);
        reservedLower.add(dest.toLowerCase());
        staged.set(dest, entry.bytes);
        preconditions.set(dest, { existed: false });
        renamed.push({ from: item.path, to: dest });
        continue;
      }
    }
    const snap = expectedByPath?.get(item.path)?.destSnapshot ?? item.destSnapshot;
    staged.set(item.path, entry.bytes);
    preconditions.set(item.path, {
      existed: snap.existed,
      type: snap.type,
      size: snap.size,
      mtimeMs: snap.mtime,
      version: snap.version,
      ino: snap.ino,
    });
  }

  // Preflight every staged destination against mounted roots and ancestor/target type collisions BEFORE any write.
  for (const dest of staged.keys()) {
    const mountedRoot = workspace.mountedRootFor?.(dest);
    if (mountedRoot) {
      throw new Error(`Refusing to import "/data/${dest}" into mounted host folder "/data/${mountedRoot}".`);
    }
    const segs = dest.split("/");
    for (let i = 1; i < segs.length; i++) {
      const ancestor = segs.slice(0, i).join("/");
      if (staged.has(ancestor)) {
        throw new Error(`ENOTDIR: bundle path "${dest}" conflicts with file "${ancestor}".`);
      }
      const st = await workspace.stat(ancestor).catch(() => undefined);
      if (st && st.type !== "dir") {
        throw new Error(`ENOTDIR: ancestor "/data/${ancestor}" is not a directory.`);
      }
    }
    const existing = await workspace.stat(dest).catch(() => undefined);
    if (existing && existing.type === "dir") {
      throw new Error(`EISDIR: destination "/data/${dest}" is an existing directory.`);
    }
  }

  let written: string[];
  if (workspace.commitStagedMemoryFiles) {
    written = await workspace.commitStagedMemoryFiles(staged, preconditions);
  } else {
    written = [];
    for (const [dest, bytes] of staged) {
      const mountedRoot = workspace.mountedRootFor?.(dest);
      if (mountedRoot) {
        throw new Error(`Refusing to import "/data/${dest}" into mounted host folder "/data/${mountedRoot}".`);
      }
      await workspace.write(dest, bytes);
      written.push(dest);
    }
  }

  return {
    written,
    renamed,
    skipped,
    blocked,
    pinnedContainers: preview.pinnedContainers,
    manifest: preview.manifest,
  };
}

/** Adapts `NeurodeskBridge` into `SessionBundleWorkspaceLike` with LIVE host-mount checks & atomic commit. */
export function createBridgeSessionWorkspace(bridge: NeurodeskBridge): SessionBundleWorkspaceLike {
  const liveMountedRootFor = (path: string): string | undefined => {
    const root = path.replace(/^\/+/, "").split("/")[0] ?? "";
    if (!root) return undefined;
    const mounts = bridge.listLocalMounts?.() ?? [];
    return mounts.some((m) => m.name === root) ? root : undefined;
  };

  const LOCAL_ARTIFACT_LIMIT = 2000;
  const MOUNTED_ARTIFACT_LIMIT = 2000;

  const walkLocal = async (
    dir: string,
    pattern: RegExp,
    out: string[],
    mountedRoots: Set<string>,
    depth: number,
  ): Promise<void> => {
    if (depth > 8 || out.length >= LOCAL_ARTIFACT_LIMIT) return;
    const entries = await bridge.list(dir).catch(() => []);
    for (const entry of entries) {
      if (out.length >= LOCAL_ARTIFACT_LIMIT) return;
      if (entry.symlink) continue;
      if (entry.dir && entry.name.startsWith(".")) continue;
      if (entry.mounted || liveMountedRootFor(entry.path)) {
        if (entry.dir && !entry.name.startsWith(".")) mountedRoots.add(entry.path);
        continue;
      }
      if (entry.dir) {
        await walkLocal(entry.path, pattern, out, mountedRoots, depth + 1);
      } else if (pattern.test(entry.path) && classifySessionArtifact(entry.path)) {
        out.push(entry.path);
      }
    }
  };

  const walkMountedArtifacts = async (
    dir: string,
    pattern: RegExp,
    out: string[],
    depth: number,
  ): Promise<void> => {
    // Match `Workspace.find` depth limit (`depth < 3` => top-level mount dir at depth 1, up to depth 3)
    // and only collect session artifacts so huge raw-imaging mounts never crowd out local workspace files.
    if (depth > 3 || out.length >= MOUNTED_ARTIFACT_LIMIT) return;
    const entries = await bridge.list(dir).catch(() => []);
    for (const entry of entries) {
      if (out.length >= MOUNTED_ARTIFACT_LIMIT) return;
      if (entry.symlink) continue;
      if (entry.dir) {
        if (entry.name.startsWith(".")) continue;
        if (depth < 3) {
          await walkMountedArtifacts(entry.path, pattern, out, depth + 1);
        }
      } else if (pattern.test(entry.path) && classifySessionArtifact(entry.path)) {
        out.push(entry.path);
      }
    }
  };

  return {
    async find(pattern) {
      const localOut: string[] = [];
      const mountedRoots = new Set<string>();
      // Seed mounted roots upfront so local file caps can never hide mounted roots from skip accounting.
      for (const m of bridge.listLocalMounts?.() ?? []) {
        if (m.name && !m.name.startsWith(".")) mountedRoots.add(m.name);
      }
      await walkLocal("", pattern, localOut, mountedRoots, 0);
      const mountedOut: string[] = [];
      for (const root of mountedRoots) {
        if (mountedOut.length >= MOUNTED_ARTIFACT_LIMIT) break;
        await walkMountedArtifacts(root, pattern, mountedOut, 1);
      }
      return [...localOut, ...mountedOut];
    },
    read: (path) => bridge.read(path),
    write: (path, data) => {
      const mountedRoot = liveMountedRootFor(path);
      if (mountedRoot) {
        return Promise.reject(
          new Error(`Refusing to write session file into mounted host folder "/data/${mountedRoot}".`),
        );
      }
      return bridge.write(path, data);
    },
    async stat(path) {
      const st = await bridge.stat(path);
      if (!st) return undefined;
      return {
        type: st.symlink ? "symlink" : st.dir ? "dir" : "file",
        size: st.size,
        mtime: st.mtimeMs,
        mtimeMs: st.mtimeMs,
        version: st.version,
        ino: st.ino,
      };
    },
    mountedRootFor: liveMountedRootFor,
    ...(typeof bridge.readMemoryFileCapped === "function"
      ? {
          readMemoryFileCapped: (path: string, maxBytes: number) =>
            bridge.readMemoryFileCapped!(path, maxBytes),
        }
      : {}),
    ...(typeof bridge.commitStagedMemoryFiles === "function"
      ? {
          commitStagedMemoryFiles: (
            files: ReadonlyMap<string, Uint8Array>,
            preconditions?: ReadonlyMap<string, SessionFilePrecondition>,
          ) => {
            const fileArr = [...files.entries()].map(([path, bytes]) => ({ path, bytes }));
            const preArr = preconditions
              ? [...preconditions.entries()].map(([path, pre]) => ({ path, ...pre }))
              : undefined;
            return bridge.commitStagedMemoryFiles!(fileArr, preArr);
          },
        }
      : {}),
  };
}
