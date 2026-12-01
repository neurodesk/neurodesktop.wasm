import assert from "node:assert/strict";
import { RemoteArchive } from "../src/archives/image.ts";
import { ArchiveSource, WINDOW } from "../src/archives/source.ts";

// Exercise the path used when the browser's durable range cache is unavailable.
Object.defineProperty(globalThis, "location", { value: new URL("https://preview.invalid/") });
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
} as ArchiveSource;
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
