import type { Fs, FsAttr, FsFile } from "unkernel";
import { hasDesktopImageStamp } from "../desktop-layout.ts";

export const X_IMAGE_FILENAME = "neurodesktop.erofs";
const DEFAULT_CHUNK_SIZE = 1 << 20;
const DEFAULT_CACHED_CHUNKS = 48;
const DEFAULT_RETRY_DELAYS_MS = [250, 1000, 3000] as const;

export interface ParsedContentRange {
  start: number;
  end: number;
  total: number;
}

const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i;

/** Parses a strict `Content-Range: bytes start-end/total` header. */
export function parseContentRange(header: string | null | undefined): ParsedContentRange | undefined {
  if (!header) return undefined;
  const match = CONTENT_RANGE_RE.exec(header.trim());
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    end >= total
  ) {
    return undefined;
  }
  return { start, end, total };
}

/** Returns true when `etag` is a non-empty strong ETag suitable for `If-Range`. */
export function isStrongEtag(etag: string | null | undefined): etag is string {
  if (!etag) return false;
  const trimmed = etag.trim();
  return trimmed.length > 0 && !trimmed.startsWith("W/") && !trimmed.startsWith("w/");
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Returns true when `url` is a content-addressed v2 desktop image pinned to `expectedImageId`. */
export function isHashPinnedImageUrl(url: string, expectedImageId: string | undefined): boolean {
  if (!expectedImageId || !SHA256_HEX_RE.test(expectedImageId)) return false;
  try {
    return new URL(url, "http://localhost").pathname.endsWith(`-${expectedImageId}.erofs`);
  } catch {
    return false;
  }
}

/** Returns true when `content-type` indicates an HTML page (e.g. SPA 404 fallback). */
export function isHtmlContentType(header: string | null | undefined): boolean {
  if (!header) return false;
  return /(?:^|;)\s*text\/html\b/i.test(header);
}

/** Reads a response body strictly bounded to `expectedLen` bytes, cancelling on overflow or abort. */
export async function readBoundedBytes(
  response: Response,
  expectedLen: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => {});
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    if (bytes.length !== expectedLen) {
      throw new Error(`Unexpected response body length: got ${bytes.length} bytes, expected ${expectedLen}.`);
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const out = new Uint8Array(expectedLen);
  let offset = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (offset + value.byteLength > expectedLen) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response body exceeded expected range length (${expectedLen} bytes).`);
      }
      out.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  if (offset !== expectedLen) {
    throw new Error(`Short response body: got ${offset} bytes, expected ${expectedLen}.`);
  }
  return out;
}

class NonRetryableRangeError extends Error {
  readonly nonRetryable = true;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function isSameOriginUrl(url: string): boolean {
  if (typeof location === "undefined" || !location?.href) return true;
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return true;
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RangeFileOptions {
  url: string;
  size: number;
  fetch: typeof globalThis.fetch;
  /** Optional strong ETag sent via `If-Range` to guard against mid-session image replacement. */
  etag?: string;
  /** Optional 64-hex SHA-256 desktop imageId verified against the `NDIMG1:` stamp in chunk 0. */
  expectedImageId?: string;
  chunkSize?: number;
  maxCachedChunks?: number;
  retryDelaysMs?: readonly number[];
  signal?: AbortSignal;
}

/**
 * One read-only file backed by verified HTTP range requests, exposed as a 9p
 * filesystem that the guest mounts and loop-mounts on demand.
 */
export class RangeFileFs implements Fs {
  private readonly chunks = new Map<number, Promise<Uint8Array>>();
  private readonly lifetime = new AbortController();
  /** Verified payload bytes fetched so far. */
  bytes = 0;
  private closed = false;
  private readonly url: string;
  private readonly size: number;
  private readonly fetch: typeof globalThis.fetch;
  private etag: string | undefined;
  private readonly expectedImageId: string | undefined;
  private readonly immutableUrl: boolean;
  private readonly chunkSize: number;
  private readonly maxCachedChunks: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly signal: AbortSignal;
  private readonly requireContentRange: boolean;

  constructor(options: RangeFileOptions) {
    if (!Number.isSafeInteger(options.size) || options.size <= 0) {
      throw new Error(`Invalid range file size: ${options.size}`);
    }
    this.url = options.url;
    this.size = options.size;
    this.fetch = options.fetch;
    this.etag = isStrongEtag(options.etag) ? options.etag.trim() : undefined;
    this.expectedImageId = options.expectedImageId;
    this.immutableUrl = isHashPinnedImageUrl(this.url, this.expectedImageId);
    this.chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.maxCachedChunks = options.maxCachedChunks ?? DEFAULT_CACHED_CHUNKS;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.signal = options.signal
      ? AbortSignal.any([this.lifetime.signal, options.signal])
      : this.lifetime.signal;
    this.requireContentRange = isSameOriginUrl(this.url);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort(new DOMException("Range reader closed", "AbortError"));
    this.chunks.clear();
  }

  private async fetchChunk(index: number): Promise<Uint8Array> {
    const start = index * this.chunkSize;
    const end = Math.min(this.size, start + this.chunkSize) - 1;
    const expectedLen = end - start + 1;

    const maxAttempts = this.retryDelaysMs.length + 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.closed || this.signal.aborted) {
        throw this.signal.reason ?? new DOMException("Range reader closed", "AbortError");
      }
      const headers: Record<string, string> = { range: `bytes=${start}-${end}` };
      if (this.etag) headers["if-range"] = this.etag;
      try {
        const response = await this.fetch(this.url, { headers, signal: this.signal });
        if (this.closed || this.signal.aborted) {
          await response.body?.cancel().catch(() => {});
          throw this.signal.reason ?? new DOMException("Range reader closed", "AbortError");
        }
        const contentType = response.headers.get("content-type");

        if (response.status === 200) {
          const isWholeSingleChunk = start === 0 && end === this.size - 1;
          const contentLenHeader = response.headers.get("content-length");
          const contentLen = contentLenHeader !== null ? Number(contentLenHeader) : undefined;
          if (!isWholeSingleChunk || isHtmlContentType(contentType) || (contentLen !== undefined && contentLen !== expectedLen)) {
            await response.body?.cancel().catch(() => {});
            const msg = `HTTP 200 instead of 206 Partial Content for ${this.url} (server ignored Range or image changed).`;
            if (isHtmlContentType(contentType)) {
              throw new NonRetryableRangeError(msg);
            }
            const responseEtag = response.headers.get("etag")?.trim();
            if (this.etag) {
              if (this.immutableUrl) {
                // Hash-pinned URLs are content-addressed; drop If-Range on retry so CDN/Pages
                // mtime ETag drift cannot keep forcing HTTP 200 responses.
                this.etag = undefined;
              } else if (responseEtag && responseEtag !== this.etag) {
                throw new NonRetryableRangeError(msg);
              }
            }
            throw new Error(msg);
          }
          const bytes = await readBoundedBytes(response, expectedLen, this.signal);
          if (this.closed || this.signal.aborted) {
            throw this.signal.reason ?? new DOMException("Range reader closed", "AbortError");
          }
          this.verifyChunk0(index, bytes);
          this.bytes += bytes.length;
          return bytes;
        }

        if (response.status === 206) {
          if (isHtmlContentType(contentType)) {
            await response.body?.cancel().catch(() => {});
            throw new NonRetryableRangeError(`HTML response for range of ${this.url}.`);
          }
          const rawRange = response.headers.get("content-range");
          if (rawRange !== null) {
            const parsed = parseContentRange(rawRange);
            if (!parsed || parsed.start !== start || parsed.end !== end || parsed.total !== this.size) {
              await response.body?.cancel().catch(() => {});
              throw new NonRetryableRangeError(
                `Mismatched Content-Range "${rawRange}" for ${this.url} (expected bytes ${start}-${end}/${this.size}).`,
              );
            }
          } else if (this.requireContentRange) {
            await response.body?.cancel().catch(() => {});
            throw new NonRetryableRangeError(`Missing Content-Range header on 206 response for ${this.url}.`);
          }
          const bytes = await readBoundedBytes(response, expectedLen, this.signal);
          if (this.closed || this.signal.aborted) {
            throw this.signal.reason ?? new DOMException("Range reader closed", "AbortError");
          }
          this.verifyChunk0(index, bytes);
          this.bytes += bytes.length;
          return bytes;
        }

        await response.body?.cancel().catch(() => {});
        const msg = `HTTP ${response.status} for range ${start}-${end} of ${this.url}`;
        if (!isRetryableStatus(response.status)) {
          throw new NonRetryableRangeError(msg);
        }
        lastError = new Error(msg);
      } catch (error) {
        if (error instanceof NonRetryableRangeError) throw error;
        if (this.closed || this.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          throw error;
        }
        lastError = error;
      }

      if (attempt < this.retryDelaysMs.length) {
        await abortableDelay(this.retryDelaysMs[attempt], this.signal);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private verifyChunk0(index: number, bytes: Uint8Array): void {
    if (index === 0 && this.expectedImageId && !hasDesktopImageStamp(bytes, this.expectedImageId)) {
      throw new NonRetryableRangeError(
        `Desktop image identity stamp mismatch for ${this.url} (expected ${this.expectedImageId.slice(0, 12)}…).`,
      );
    }
  }

  private chunk(index: number): Promise<Uint8Array> {
    if (this.closed || this.signal.aborted) {
      return Promise.reject(this.signal.reason ?? new DOMException("Range reader closed", "AbortError"));
    }
    const existing = this.chunks.get(index);
    if (existing) {
      // Promote to most recently used.
      this.chunks.delete(index);
      this.chunks.set(index, existing);
      return existing;
    }
    const promise = this.fetchChunk(index);
    promise.catch(() => {
      // Only evict if this rejected promise is still the active entry for `index`.
      if (this.chunks.get(index) === promise) this.chunks.delete(index);
    });
    this.chunks.set(index, promise);
    while (this.chunks.size > this.maxCachedChunks) {
      const oldest = this.chunks.keys().next().value;
      if (oldest === undefined) break;
      this.chunks.delete(oldest);
    }
    return promise;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    if (this.closed || this.signal.aborted) {
      throw this.signal.reason ?? new DOMException("Range reader closed", "AbortError");
    }
    if (offset < 0 || length < 0) {
      throw new RangeError(`Invalid read range: offset=${offset}, length=${length}`);
    }
    const end = Math.min(this.size, offset + length);
    if (end <= offset) return new Uint8Array(0);
    const out = new Uint8Array(end - offset);
    const first = Math.floor(offset / this.chunkSize);
    const last = Math.floor((end - 1) / this.chunkSize);
    const parts = await Promise.all(
      Array.from({ length: last - first + 1 }, (_, i) => this.chunk(first + i)),
    );
    if (this.closed || this.signal.aborted) {
      throw this.signal.reason ?? new DOMException("Range reader closed", "AbortError");
    }
    parts.forEach((part, i) => {
      const base = (first + i) * this.chunkSize;
      const from = Math.max(offset, base) - base;
      const to = Math.min(end, base + part.length) - base;
      out.set(part.subarray(from, to), base + from - offset);
    });
    return out;
  }

  getattr(path: string): FsAttr {
    if (path === "/" || path === "") return { type: "dir", mode: 0o555 };
    if (path === `/${X_IMAGE_FILENAME}`) return { type: "file", mode: 0o444, size: this.size };
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  }

  readdir(): { name: string; type: "file" }[] {
    return [{ name: X_IMAGE_FILENAME, type: "file" }];
  }

  open(path: string): FsFile {
    const attr = this.getattr(path);
    if (attr.type !== "file") throw Object.assign(new Error(`EISDIR: ${path}`), { code: "EISDIR" });
    return { read: (offset, length) => this.read(offset, length), getattr: () => attr };
  }
}
