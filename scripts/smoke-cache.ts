import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import "fake-indexeddb/auto";
import { DiskCache, PARALLEL_READS, parallel } from "../src/cvmfs/cache.ts";
import { ObjectStore, objectKey } from "../src/cvmfs/objects.ts";

const disk = await DiskCache.open("test");
const contents = new TextEncoder().encode("shared content");
const compressed = Uint8Array.from(deflateSync(contents));
const hash = createHash("sha1").update(compressed).digest("hex");
let fetches = 0;
const store = new ObjectStore(["https://mirror.invalid"], async () => {
  fetches++;
  return new Response(compressed);
}, undefined, disk);
const file = "/containers/test/file";
const missed: string[] = [];
const onMiss = (path: string) => missed.push(path);
await Promise.all([store.get(file, hash, "", 0, false, onMiss), store.get(file, hash, "", 0, false, onMiss)]);
assert.equal(fetches, 1);
assert.deepEqual(missed, [file]);
store.close();

const warm = new ObjectStore(["https://offline.invalid"], async () => { throw Error("Offline"); }, undefined, disk);
assert.deepEqual(await warm.get(file, hash, "", 0, false, onMiss), contents);
assert.deepEqual(missed, [file], "A durable hit must not offer a container download");
const entry = (await disk.page("/containers/")).rows[0];
assert.deepEqual(entry, { key: objectKey(hash, "", 0), path: file, bytes: compressed.length });
assert.equal((await disk.page("/other")).count, 0);
warm.close();

// A corrupt local body must be recovered from a mirror before it reaches a guest.
await disk.write(entry.key, file, new Uint8Array([0]));
const recovered = new ObjectStore(["https://mirror.invalid"], async () => new Response(compressed), undefined, disk);
assert.deepEqual(await recovered.get(file, hash, ""), contents);
assert.deepEqual(await disk.read(entry.key), compressed);
recovered.close();

for (let i = 0; i < 105; i++) await disk.write(String(i), "/same", compressed);
const page = await disk.page("/same");
assert.equal(page.count, 105);
const last = page.rows[99];
assert.equal((await disk.page("/same", [last.path, last.key])).rows.length, 5);

disk.write = async () => { throw new DOMException("Full", "QuotaExceededError"); };
const full = new ObjectStore(["https://mirror.invalid"], async () => new Response(compressed), undefined, disk);
assert.deepEqual(await full.get(file, hash, "P"), contents);
await assert.rejects(full.get(file, hash, "P", 0, true), /QuotaExceededError/);
full.close();

const controller = new AbortController();
let active = 0, peak = 0, started = 0;
await assert.rejects(parallel(Array.from({ length: 80 }), async () => {
  started++;
  active++;
  peak = Math.max(peak, active);
  await new Promise(resolve => setTimeout(resolve, 2));
  controller.abort();
  active--;
}, controller.signal), /abort/i);
assert.equal(peak, PARALLEL_READS);
assert.equal(started, peak);
assert.equal(active, 0);
console.log("Verified durable reads, integrity recovery, quota errors, pagination and bounded cancellation.");
