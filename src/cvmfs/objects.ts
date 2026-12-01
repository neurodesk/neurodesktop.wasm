import { type CvmfsActivity, trackDownload } from "./activity.ts";
import { sha1 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export const MAX_OBJECT_BYTES = 64 * 1024 * 1024;
const CACHE_BYTES = 96 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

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
  const response = await fetcher(url, {
    cache,
    credentials: "omit",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`CVMFS GET ${url} returned HTTP ${response.status}`);
  }
  return readBytes(response.body, limit, receive);
}

export async function fetchObject(base: string, fetcher: typeof fetch, hash: string, suffix: "" | "C" | "P" | "X", compression = 0, signal?: AbortSignal, receive?: (count: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  if (compression !== 0 && compression !== 1) throw new Error(`Unsupported CVMFS compression ${compression}`);
  checkedHash(hash);
  const url = `${base}/data/${hash.slice(0, 2)}/${hash.slice(2)}${suffix}`;
  const bytes = await fetchBytes(url, fetcher, MAX_OBJECT_BYTES, "force-cache", signal, receive);
  // On secure origins the browser can hash large catalog and file objects
  // off the UI thread while the desktop continues to present frames.
  const digest = globalThis.crypto?.subtle
    ? new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)) : sha1(bytes);
  if (bytesToHex(digest) !== hash) throw new Error(`CVMFS object failed hash verification: ${url}`);
  if (compression === 1) return bytes;
  const compressed = new Blob([bytes]).stream();
  return readBytes(compressed.pipeThrough(new DecompressionStream("deflate")), MAX_OBJECT_BYTES);
}

export class ObjectStore {
  private readonly mirrors: string[];
  private readonly fetcher: typeof fetch;
  private readonly abort = new AbortController();
  private readonly cache = new Map<string, Uint8Array<ArrayBuffer>>();
  private readonly pending = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
  private bytes = 0;

  private readonly activity?: CvmfsActivity;

  constructor(mirrors: string[], fetcher: typeof fetch, activity?: CvmfsActivity) {
    this.activity = activity;
    this.mirrors = mirrors;
    this.fetcher = fetcher;
  }

  get(path: string, hash: string, suffix: "" | "C" | "P", compression = 0): Promise<Uint8Array<ArrayBuffer>> {
    this.abort.signal.throwIfAborted();
    const key = `${hash}${suffix}:${compression}`;
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached);
    }
    const pending = this.pending.get(key);
    if (pending) return pending;
    const load = this.load(path, hash, suffix, compression).then((bytes) => {
      this.abort.signal.throwIfAborted();
      this.cache.set(key, bytes);
      this.bytes += bytes.length;
      for (const [oldKey, oldBytes] of this.cache) {
        if (this.bytes <= CACHE_BYTES || oldKey === key) break;
        this.cache.delete(oldKey);
        this.bytes -= oldBytes.length;
      }
      return bytes;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, load);
    return load;
  }

  private async load(path: string, hash: string, suffix: "" | "C" | "P", compression: number) {
    const errors: unknown[] = [];
    for (const mirror of this.mirrors) {
      try {
        return await trackDownload(this.activity, path, receive =>
          fetchObject(mirror, this.fetcher, hash, suffix, compression, this.abort.signal, receive));
      } catch (error) {
        this.abort.signal.throwIfAborted();
        errors.push(error);
      }
    }
    throw new AggregateError(errors, `CVMFS object ${hash}${suffix} failed on every mirror`);
  }

  close(): void {
    this.abort.abort();
    this.cache.clear();
    this.bytes = 0;
  }
}
