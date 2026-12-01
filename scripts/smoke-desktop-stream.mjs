import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

const script = await readFile(new URL("../public/desktop-stream.js", import.meta.url), "utf8");
const bs = 16384, size = bs * 5 + 109, id = "a".repeat(64), session = crypto.randomUUID();
const image = Uint8Array.from({ length: size }, (_, i) => (i * 31 + Math.floor(i / bs)) % 251);
image.set(new TextEncoder().encode("NDIMG1:" + id + "\n"), 256);
const blocks = [0, 3, 5, 1, 4], bundle = new Blob(blocks.map(i => image.subarray(i * bs, (i + 1) * bs)));
const scope = "https://preview.invalid/application/";
const key = scope + "images/neurodesktop.erofs?image=" + id + "&desktop=" + session;
async function check(mode) {
  const callbacks = {}, progress = [], ranges = [];
  const self = { registration: { scope }, addEventListener(type, fn) { callbacks[type] = fn; } };
  async function fetch(input, init) {
    const req = new Request(input, init);
    if (req.url.endsWith(".boot")) return new Response(mode === "truncated" ? bundle.slice(0, 50) : bundle);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("Range")).map(Number);
    ranges.push([start, end]);
    const bytes = image.slice(start, end + 1);
    if (mode === "stale" && start === 0) bytes[256] = 0;
    return new Response(bytes, { status: 206, headers: { ETag: '"disk"', "Content-Range": `bytes ${start}-${end}/${size}` } });
  }
  runInNewContext(script, { self, URL, fetch, Request, Response, Headers, AbortController, Blob, TextDecoder, performance });
  const port = { postMessage: value => progress.push(value), close() {} };
  let finished;
  callbacks.message({ data: { type: "desktop-stream", session, imageId: id, pack: "desktop-" + id + ".boot", size,
    bytes: bundle.size, blockSize: bs, blocks }, ports: [port], waitUntil: work => { finished = work; } });
  async function read(start, end) {
    const request = new Request(key, { headers: { Range: `bytes=${start}-${end}` } });
    let result;
    callbacks.fetch({ request, respondWith(promise) { result = promise; } });
    return new Uint8Array(await (await (result ?? fetch(request))).arrayBuffer());
  }
  await read(0, bs - 1); // The SDK's opening probe validates the physical image.
  await finished;
  ranges.length = 0;
  assert.deepEqual(await read(bs + 3, size - 1), image.slice(bs + 3));
  if (mode === "normal") {
    assert.deepEqual(ranges, [[2 * bs, 3 * bs - 1]]);
    assert(progress.some(p => p.loaded === bundle.size));
  } else {
    assert(progress.some(p => p.fallback));
    assert.deepEqual(ranges, [[bs + 3, size - 1]]);
  }
  port.onmessage();
}
for (const mode of ["normal", "truncated", "stale"]) await check(mode);
console.log("Desktop ranges, byte progress, partial final block and fallback verified.");
