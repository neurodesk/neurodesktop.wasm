import assert from "node:assert/strict";
import { MIRROR_WINDOW, RemoteArchive } from "../src/archives/image.ts";
import { ArchiveRanges } from "../src/archives/ranges.ts";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ContainerDownloads } from "../src/container-downloads.ts";
import type { KernelHandle } from "unkernel/web";
import type { Cvmfs } from "../src/cvmfs/filesystem.ts";
import { ArchiveSource, WINDOW as INDEXED_WINDOW } from "../src/archives/source.ts";

// Verify ArchiveRanges degrades cleanly in Node without globalThis.location.
const nodeRanges = new ArchiveRanges("https://mirror.invalid/test.simg", '"v1"');
assert.equal(await nodeRanges.read(0, 16), undefined, "ArchiveRanges.read() must return undefined without CacheStorage/location");
assert.deepEqual(await nodeRanges.offsets(), []);

// Exercise the path used when the browser's durable range cache is unavailable.
Object.defineProperty(globalThis, "location", { value: new URL("https://preview.invalid/") });
const WINDOW = MIRROR_WINDOW;
const image = new Uint8Array(5 * WINDOW + 73);
for (let i = 0; i < image.length; i++) image[i] = (i + Math.floor(i / WINDOW)) % 251;
const requests: string[] = [];
let validator = '"first"';
const source = {
  key: "https://mirror.invalid/build.simg",
  async fetch(range: string) {
    requests.push(range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(match[1]), end = Math.min(image.length - 1, Number(match[2]));
    const response = new Response(image.subarray(start, end + 1), {
      status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${image.length}`, ETag: validator },
    });
    return { response, manifest: undefined };
  },
} as unknown as ArchiveSource;
const signal = new AbortController().signal;
const archive = await RemoteArchive.open(source, signal);
const start = 2 * WINDOW + 129;
const reads = await Promise.all([archive.read(start, 2), archive.read(start + 1, 1)]);
assert.deepEqual(reads[0], image.slice(start, start + 2));
assert.deepEqual(reads[1], image.slice(start + 1, start + 2));
assert.equal(requests.length, 2);
await archive.read(5 * WINDOW, 73);
requests.length = 0;
const offset = WINDOW - 17;
const tail = new Uint8Array(await new Response(archive.streamFrom(offset, signal)).arrayBuffer());
assert.deepEqual(tail, image.subarray(offset));
assert.deepEqual(requests, [`bytes=${WINDOW}-${2 * WINDOW - 1}`, `bytes=${3 * WINDOW}-${5 * WINDOW - 1}`]);

validator = '"changed"';
await assert.rejects(archive.read(4 * WINDOW, 1), /changed/);
await assert.rejects(new Response(archive.streamFrom(2 * WINDOW + 1, signal)).arrayBuffer(), /different image/);
console.log("Verified coalesced archive reads, sparse save/resume and mirror version checks.");

const digest = bytesToHex(sha256(image));
const manifest = { size: image.length, digest: "sha256:" + digest, blocks: [digest] };
const indexedSource = {
  ...source, manifest,
  async fetch(range: string) { return { ...(await source.fetch(range, signal)), manifest }; },
} as unknown as ArchiveSource;
requests.length = 0;
const indexed = await RemoteArchive.open(indexedSource, signal);
assert.deepEqual(requests, [`bytes=0-${INDEXED_WINDOW - 1}`]);
assert.deepEqual(await indexed.read(WINDOW, 20), image.slice(WINDOW, WINDOW + 20));
manifest.blocks[0] = "0".repeat(digest.length);
await assert.rejects(RemoteArchive.open(indexedSource, signal), /SHA-256 check/);
console.log("Verified indexed archives still fetch and authenticate their published block size.");

// Verify transient HTTP 503 retry and lifetimeSignal cancellation in RemoteArchive.
{
  let attempts = 0;
  const flakySource = {
    key: "https://mirror.invalid/flaky.simg",
    async fetch(range: string, sig: AbortSignal) {
      if (sig.aborted) throw new DOMException("Aborted", "AbortError");
      attempts++;
      if (attempts === 2) {
        return { response: new Response("busy", { status: 503 }), manifest: undefined };
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      const start = Number(match[1]), end = Math.min(image.length - 1, Number(match[2]));
      const response = new Response(image.subarray(start, end + 1), {
        status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${image.length}`, ETag: '"flaky"' },
      });
      return { response, manifest: undefined };
    },
  } as unknown as ArchiveSource;
  const life = new AbortController();
  const flaky = await RemoteArchive.open(flakySource, signal, life.signal);
  assert.deepEqual(await flaky.read(WINDOW, 16), image.slice(WINDOW, WINDOW + 16));
  assert.equal(attempts, 3, "RemoteArchive must retry transient 503 window reads");
  life.abort();
  await assert.rejects(flaky.read(2 * WINDOW, 16), /abort/i, "lifetimeSignal abort must fail subsequent reads");
}
console.log("Verified RemoteArchive transient retry and lifetimeSignal cancellation.");

// A missing object under the primary key falls back once to the bucket's
// temporary-builds-new prefix, and unreachable mirrors defer to CVMFS.
const nativeFetch = globalThis.fetch, now = Date.now;
const urls: string[] = [];
const build = "workshopdemo_arm64_1.0.0_20261013";
let readable = false;
try {
  globalThis.fetch = async input => {
    const url = String(input);
    urls.push(url);
    if (!readable) throw new TypeError("Failed to fetch");
    return new Response("ok", { status: url.includes("/temporary-builds-new/") ? 206 : 404 });
  };
  const downloads = new ContainerDownloads();
  await downloads.connect({ exec: async () => ({ exitCode: 0 }) } as unknown as KernelHandle, {} as Cvmfs);
  await Promise.all([downloads.resolve(build), downloads.resolve(build)]);
  assert.equal(urls.length, 1, "Concurrent image lookups share one S3 probe");
  assert.ok(urls[0].startsWith("https://neurocontainers.s3.us-east-2.amazonaws.com/"), "S3 is the primary mirror");
  assert.equal(downloads.status(build).mode, "auto");
  await downloads.resolve(build);
  assert.equal(urls.length, 1, "CVMFS fallback must not probe on every lookup");
  Date.now = () => now() + 300_001;
  await downloads.resolve(build);
  assert.equal(urls.length, 2, "An open desktop must retry the mirror after cooldown");
  await downloads.start(build, "cvmfs", "S3");
  Date.now = () => now() + 600_002;
  await downloads.resolve(build);
  assert.equal(urls.length, 2, "An explicit choice of CVMFS must be respected");

  readable = true;
  const mirror = new ArchiveSource(build, "S3");
  assert.equal((await mirror.fetch("bytes=0-1", signal)).response.status, 206);
  assert.deepEqual(urls.slice(2), [mirror.key, mirror.key.replace(build, "temporary-builds-new/" + build)]);
  await mirror.fetch("bytes=2-3", signal);
  assert.equal(urls.length, 5);
  assert.equal(urls[4], urls[3], "Subsequent ranges use the resolved object URL");
} finally {
  globalThis.fetch = nativeFetch;
  Date.now = now;
}
console.log("Verified S3-first streaming, the temporary-builds-new fallback, automatic retry and manual CVMFS selection.");

// ---------------------------------------------------------------------------
// Verify ArchiveStorage lock-safe remove(), atomic save+enable, and corrupt-entry listSaved()
// ---------------------------------------------------------------------------
{
  const { ArchiveStorage, acquireArchiveReadLock } = await import("../src/archives/storage.ts");

  // Minimal in-memory OPFS mock for deterministic ArchiveStorage testing.
  class MemFile {
    data: Uint8Array;
    constructor(data = new Uint8Array(0)) { this.data = data; }
    async getFile(): Promise<File> {
      const bytes = this.data.slice();
      return {
        size: bytes.byteLength,
        text: async () => new TextDecoder().decode(bytes),
        arrayBuffer: async () => bytes.buffer,
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => bytes.slice(s, e).buffer,
        }),
        stream: () => new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
      } as unknown as File;
    }
    async createWritable(opts?: { keepExistingData?: boolean }) {
      let buf = opts?.keepExistingData ? this.data.slice() : new Uint8Array(0);
      let pos = 0;
      const self = this;
      return {
        async seek(n: number) { pos = n; },
        async write(chunk: Uint8Array | string) {
          const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
          const end = pos + bytes.byteLength;
          if (end > buf.byteLength) {
            const next = new Uint8Array(end);
            next.set(buf);
            buf = next;
          }
          buf.set(bytes, pos);
          pos = end;
        },
        async close() { self.data = buf; },
        async abort() {},
      };
    }
  }

  class MemDir {
    dirs = new Map<string, MemDir>();
    files = new Map<string, MemFile>();
    async *keys() { for (const k of this.dirs.keys()) yield k; }
    async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
      let d = this.dirs.get(name);
      if (!d) {
        if (!opts?.create) throw new DOMException("Not found", "NotFoundError");
        d = new MemDir();
        this.dirs.set(name, d);
      }
      return d;
    }
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      let f = this.files.get(name);
      if (!f) {
        if (!opts?.create) throw new DOMException("Not found", "NotFoundError");
        f = new MemFile();
        this.files.set(name, f);
      }
      return f;
    }
    async removeEntry(name: string) {
      if (!this.dirs.delete(name)) throw new DOMException("Not found", "NotFoundError");
    }
  }

  // Minimal in-memory Web Locks implementation matching exclusive/shared + ifAvailable semantics.
  const lockCounts = new Map<string, { shared: number; exclusive: boolean }>();
  const mockLocks = {
    async request<T>(
      name: string,
      opts: { mode?: "exclusive" | "shared"; ifAvailable?: boolean },
      cb: (lock: { name: string; mode: string } | null) => Promise<T> | T,
    ): Promise<T> {
      const mode = opts.mode ?? "exclusive";
      const cur = lockCounts.get(name) ?? { shared: 0, exclusive: false };
      const available = mode === "exclusive" ? (!cur.exclusive && cur.shared === 0) : !cur.exclusive;
      if (!available) {
        if (opts.ifAvailable) return await cb(null);
        throw new Error("Blocking lock wait unexpected in test");
      }
      if (mode === "exclusive") cur.exclusive = true;
      else cur.shared++;
      lockCounts.set(name, cur);
      try {
        return await cb({ name, mode });
      } finally {
        if (mode === "exclusive") cur.exclusive = false;
        else cur.shared = Math.max(0, cur.shared - 1);
      }
    },
  };

  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: { locks: mockLocks },
      configurable: true,
    });

    const root = new MemDir();
    const storage = new ArchiveStorage(root as unknown as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> });

    // Seed: 1 complete entry, 1 partial entry, 1 corrupt entry (bad JSON), 1 size-mismatch entry
    const goodBuild = "fsl_arm64_6.0.7_20250101";
    const goodDir = await root.getDirectoryHandle(goodBuild, { create: true });
    (await goodDir.getFileHandle("image.simg", { create: true })).data = new Uint8Array(128);
    (await goodDir.getFileHandle("state.json", { create: true })).data = new TextEncoder().encode(
      JSON.stringify({ url: "https://s3/good", etag: '"e1"', size: 128, complete: true, enabled: false }),
    );

    const partialBuild = "ants_arm64_2.5.0_20250101";
    const partialDir = await root.getDirectoryHandle(partialBuild, { create: true });
    (await partialDir.getFileHandle("image.simg", { create: true })).data = new Uint8Array(64);
    (await partialDir.getFileHandle("state.json", { create: true })).data = new TextEncoder().encode(
      JSON.stringify({ url: "https://s3/part", etag: '"e2"', size: 256, complete: false, enabled: false }),
    );

    const corruptBuild = "broken_arm64_1.0_20250101";
    const corruptDir = await root.getDirectoryHandle(corruptBuild, { create: true });
    (await corruptDir.getFileHandle("state.json", { create: true })).data = new TextEncoder().encode("{bad json");

    const listed = await storage.listSaved();
    assert.equal(listed.length, 3, "listSaved() must return all entries despite one corrupt state.json");
    assert.equal(listed.find((e) => e.build === goodBuild)?.complete, true);
    assert.equal(listed.find((e) => e.build === partialBuild)?.bytesOnDisk, 64);
    assert.equal(listed.find((e) => e.build === partialBuild)?.expectedBytes, 256);
    assert.equal(listed.find((e) => e.build === corruptBuild)?.corrupt, true);

    // Holding a shared read lock must make remove() immediately return "in-use" (no hang!)
    const readLock = await acquireArchiveReadLock(goodBuild);
    assert.equal(readLock.ok, true);
    const busyRes = await storage.remove(goodBuild);
    assert.equal(busyRes.ok, false);
    if (!busyRes.ok) assert.equal(busyRes.reason, "in-use");

    // Awaiting readLock.release() guarantees the Web Lock is fully released BEFORE an immediate
    // exclusive enable() or remove() request (no setTimeout workaround needed!).
    await readLock.release?.();
    const enabledOk = await storage.enable(goodBuild, false);
    assert.equal(enabledOk, true, "enable() immediately after awaiting release() must acquire exclusive lock");
    const okRes = await storage.remove(goodBuild);
    assert.equal(okRes.ok, true);

    // Corrupt entry can also be deleted cleanly
    const delCorrupt = await storage.remove(corruptBuild);
    assert.equal(delCorrupt.ok, true);

    // Without Web Locks, remove() must refuse deletion safely
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    const noLockRes = await storage.remove(partialBuild);
    assert.equal(noLockRes.ok, false);
    if (!noLockRes.ok) assert.equal(noLockRes.reason, "locks-unavailable");
  } finally {
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
  }
}
console.log("Verified ArchiveStorage listSaved() corrupt isolation and lock-safe non-blocking remove().");
