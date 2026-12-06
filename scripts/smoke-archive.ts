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
