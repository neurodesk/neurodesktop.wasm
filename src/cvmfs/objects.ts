import type { DiskCache } from "./cache.ts";
import { type CvmfsActivity, trackDownload } from "./activity.ts";
import { sha1 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export const MAX_OBJECT_BYTES = 64 * 1024 * 1024;
const CACHE_BYTES = 96 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Marks mirror transport failures (network offline, DNS/TLS/CORS failure,
 * request timeout, or 5xx/408/429 server unavailability) as distinct from
 * cryptographic/integrity/content errors.
 */
export class CvmfsTransportError extends Error {
  readonly status?: number;

  constructor(message: string, options?: { status?: number; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CvmfsTransportError";
    this.status = options?.status;
  }
}

export function isCvmfsTransportError(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && depth < 6; depth++) {
    if (cur instanceof CvmfsTransportError) return true;
    cur = typeof cur === "object" && "cause" in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return false;
}

export function checkedHash(hash: string): string {
  if (!/^[0-9a-f]{40}$/.test(hash)) throw new Error(`Unsupported CVMFS object hash: ${hash}`);
  return hash;
}

export async function readBytes(stream: ReadableStream<Uint8Array>, limit: number, receive?: (count: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      receive?.(value.length);
      size += value.length;
      if (size > limit) throw new Error(`CVMFS object exceeds ${limit} bytes`);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function fetchBytes(url: string, fetcher: typeof fetch, limit: number, cache: RequestCache, signal?: AbortSignal, receive?: (count: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetcher(url, {
      cache,
      credentials: "omit",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new CvmfsTransportError(`CVMFS GET ${url} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    const msg = `CVMFS GET ${url} returned HTTP ${response.status}`;
    if (response.status === 0 || response.status === 408 || response.status === 429 || response.status >= 500) {
      throw new CvmfsTransportError(msg, { status: response.status });
    }
    throw new Error(msg);
  }
  try {
    return await readBytes(response.body, limit, receive);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof Error && error.message.startsWith("CVMFS object exceeds")) throw error;
    throw new CvmfsTransportError(`CVMFS stream ${url} interrupted: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export async function fetchObject(base: string, fetcher: typeof fetch, hash: string, suffix: "" | "C" | "P" | "X", compression = 0, signal?: AbortSignal, receive?: (count: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  if (compression !== 0 && compression !== 1) throw new Error(`Unsupported CVMFS compression ${compression}`);
  checkedHash(hash);
  const url = `${base}/data/${hash.slice(0, 2)}/${hash.slice(2)}${suffix}`;
  const bytes = await fetchBytes(url, fetcher, MAX_OBJECT_BYTES, "force-cache", signal, receive);
  return decodeObject(bytes, hash, compression);
}

export async function decodeObject(bytes: Uint8Array<ArrayBuffer>, hash: string, compression: number) {
  // On secure origins the browser can hash large catalog and file objects
  // off the UI thread while the desktop continues to present frames.
  const digest = globalThis.crypto?.subtle
    ? new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)) : sha1(bytes);
  if (bytesToHex(digest) !== hash) throw new Error(`CVMFS object failed hash verification: ${hash}`);
  if (compression === 1) return bytes;
  const compressed = new Blob([bytes]).stream();
  return readBytes(compressed.pipeThrough(new DecompressionStream("deflate")), MAX_OBJECT_BYTES);
}

export type ObjectSuffix = "" | "C" | "P";
export function objectKey(hash: string, suffix: ObjectSuffix, compression: number) {
  return `${hash}${suffix}:${compression}`;
}
interface Loaded { bytes: Uint8Array<ArrayBuffer>; stored: boolean }

export class ObjectStore {
  private readonly mirrors: string[];
  private readonly fetcher: typeof fetch;
  private readonly abort = new AbortController();
  private readonly cache = new Map<string, Loaded>();
  private readonly pending = new Map<string, Promise<Loaded>>();
  private bytes = 0;

  private readonly activity?: CvmfsActivity;

  readonly disk?: DiskCache;

  constructor(mirrors: string[], fetcher: typeof fetch, activity?: CvmfsActivity, disk?: DiskCache) {
    this.disk = disk;
    this.activity = activity;
    this.mirrors = mirrors;
    this.fetcher = fetcher;
  }

  async get(path: string, hash: string, suffix: ObjectSuffix, compression = 0, requireStored = false, onMiss?: (path: string) => void) {
    this.abort.signal.throwIfAborted();
    checkedHash(hash);
    if (compression !== 0 && compression !== 1) throw new Error(`Unsupported CVMFS compression ${compression}`);
    const key = objectKey(hash, suffix, compression);
    const cached = this.cache.get(key);
    if (cached && (!requireStored || cached.stored)) {
      if (requireStored && this.disk) {
        // Verify durable presence because another handle or LRU eviction may have removed it.
        const stillStored = await this.disk.has(key).catch(() => false);
        if (!stillStored) {
          cached.stored = false;
        }
      }
      if (!requireStored || cached.stored) {
        this.cache.delete(key);
        this.cache.set(key, cached);
        if (cached.stored) this.disk?.touch(key);
        return cached.bytes;
      }
    }
    let pending = this.pending.get(key);
    if (!pending) {
      pending = this.load(path, hash, suffix, compression, key, onMiss).then(loaded => {
        this.abort.signal.throwIfAborted();
        this.bytes -= this.cache.get(key)?.bytes.length ?? 0;
        this.cache.set(key, loaded);
        this.bytes += loaded.bytes.length;
        for (const [oldKey, old] of this.cache) {
          if (this.bytes <= CACHE_BYTES) break;
          this.cache.delete(oldKey);
          this.bytes -= old.bytes.length;
        }
        return loaded;
      }).finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    const loaded = await pending;
    if (requireStored && !loaded.stored) throw new Error(this.disk?.writeError || "Browser storage is unavailable.");
    return loaded.bytes;
  }

  private async load(path: string, hash: string, suffix: ObjectSuffix, compression: number, key: string, onMiss?: (path: string) => void): Promise<Loaded> {
    const disk = this.disk;
    if (disk) {
      try {
        const local = await disk.read(key);
        if (local) return { bytes: await decodeObject(local, hash, compression), stored: true };
      } catch { /* Recover an unavailable or damaged local object from a mirror. */ }
    }
    onMiss?.(path);
    if (!this.mirrors.length) {
      throw new CvmfsTransportError(`CVMFS object ${hash}${suffix} is not cached locally (offline mode)`);
    }
    const errors: unknown[] = [];
    for (const mirror of this.mirrors) {
      let body: Uint8Array<ArrayBuffer>;
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        const url = `${mirror}/data/${hash.slice(0, 2)}/${hash.slice(2)}${suffix}`;
        ({ body, bytes } = await trackDownload(this.activity, path, async receive => {
          const body = await fetchBytes(url, this.fetcher, MAX_OBJECT_BYTES, "force-cache", this.abort.signal, receive);
          return { body, bytes: await decodeObject(body, hash, compression) };
        }));
      } catch (error) {
        this.abort.signal.throwIfAborted();
        errors.push(error);
        continue;
      }
      if (disk) {
        try {
          await disk.write(key, path, body);
          return { bytes, stored: true };
        } catch (error) {
          disk.writeError = `Could not save CVMFS data in this browser: ${String(error)}`;
        }
      }
      return { bytes, stored: false };
    }
    throw new AggregateError(errors, `CVMFS object ${hash}${suffix} failed on every mirror`);
  }

  close(): void {
    this.abort.abort();
    this.cache.clear();
    this.bytes = 0;
  }
}
