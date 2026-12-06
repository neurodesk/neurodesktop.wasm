import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import "fake-indexeddb/auto";
import { openDB } from "idb";
import { DiskCache, PARALLEL_READS, parallel } from "../src/cvmfs/cache.ts";
import { ObjectStore, objectKey } from "../src/cvmfs/objects.ts";

// 1. Existing durable reads, integrity recovery, pagination, quota errors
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
assert.equal(entry.key, objectKey(hash, "", 0));
assert.equal(entry.path, file);
assert.equal(entry.bytes, compressed.length);
assert.equal(typeof entry.accessedAt, "number");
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

// 2. Real v2 -> v3 IndexedDB schema upgrade fixture (must not fail with ConstraintError on byPath)
{
  const repo = "upgrade-v2-fixture";
  const v2 = await openDB(`neurodesktop-cvmfs:${repo}`, 2, {
    upgrade(db) {
      const entries = db.createObjectStore("entries", { keyPath: "key" });
      entries.createIndex("byPath", ["path", "key"]);
      db.createObjectStore("bodies");
    },
  });
  const payloadA = new Uint8Array([1, 2, 3, 4]);
  const payloadB = new Uint8Array([5, 6, 7, 8, 9, 10]);
  const tx = v2.transaction(["entries", "bodies"], "readwrite");
  await tx.objectStore("entries").put({ key: "k1", path: "/a", bytes: payloadA.byteLength });
  await tx.objectStore("bodies").put(payloadA, "k1");
  await tx.objectStore("entries").put({ key: "k2", path: "/b", bytes: payloadB.byteLength });
  await tx.objectStore("bodies").put(payloadB, "k2");
  await tx.done;
  v2.close();

  const upgraded = await DiskCache.open(repo);
  assert.deepEqual(await upgraded.stats(), { count: 2, bytes: 10 });
  const rows = (await upgraded.page("")).rows;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => typeof r.accessedAt === "number" && r.accessedAt > 0));
  const pruned = await upgraded.pruneTo(6, { protectWindowMs: 0 });
  assert.equal(pruned.evictedCount, 1);
  assert.equal((await upgraded.stats()).count, 1);
  upgraded.close();
}

// 3. Two-handle transactional byte accounting (overwrite, write, prune, clear)
{
  const repo = "two-handles";
  const h1 = await DiskCache.open(repo, { maxBytes: 0 });
  const h2 = await DiskCache.open(repo, { maxBytes: 0 });
  await h1.write("a", "/a", new Uint8Array(100));
  await h2.write("b", "/b", new Uint8Array(250));
  assert.deepEqual(await h1.stats(), { count: 2, bytes: 350 });
  // Overwrite "a" with a smaller payload from h2
  await h2.write("a", "/a", new Uint8Array(40));
  assert.deepEqual(await h1.stats(), { count: 2, bytes: 290 });
  assert.deepEqual(await h2.stats(), { count: 2, bytes: 290 });
  await h1.clear();
  assert.deepEqual(await h2.stats(), { count: 0, bytes: 0 });
  h1.close();
  h2.close();
}

// 4. Batched touch() updates LRU order and NEVER resurrects evicted rows
{
  const repo = "lru-touch";
  const lru = await DiskCache.open(repo, { maxBytes: 0, touchFlushMs: 5000 });
  await lru.write("old-1", "/1", new Uint8Array(100));
  await lru.write("old-2", "/2", new Uint8Array(100));
  await lru.write("old-3", "/3", new Uint8Array(100));
  // Stamp deterministic ordering: old-1 oldest, old-2 middle, old-3 newest, then touch old-1 to make it newest
  const base = Date.now() + 10_000;
  lru.touch("old-1", base + 30);
  lru.touch("old-2", base + 10);
  lru.touch("old-3", base + 20);
  await lru.flushTouches();

  // Evict down to 100 bytes -> should evict old-2 and old-3, keeping old-1
  const res = await lru.pruneTo(100, { protectWindowMs: 0 });
  assert.equal(res.evictedCount, 2);
  assert.equal(res.remainingBytes, 100);
  assert.equal(await lru.has("old-1"), true);
  assert.equal(await lru.has("old-2"), false);
  assert.equal(await lru.has("old-3"), false);

  // Touching an already-evicted key must NOT resurrect an entry row
  lru.touch("old-2", base + 100);
  await lru.flushTouches();
  assert.equal((await lru.page("")).count, 1);
  assert.deepEqual(await lru.stats(), { count: 1, bytes: 100 });
  lru.close();
}

// 5. Protection window shields freshly written entries during automatic post-write eviction,
//    AND schedules a deferred automatic prune once the protection window expires!
{
  const repo = "protect-window";
  const cache = await DiskCache.open(repo, { maxBytes: 200, protectWindowMs: 120 });
  await cache.write("fresh-1", "/f1", new Uint8Array(120));
  await cache.write("fresh-2", "/f2", new Uint8Array(120));
  await new Promise((r) => setTimeout(r, 25));
  // Both are inside the 120ms protection window, so neither should be evicted yet.
  assert.deepEqual(await cache.stats(), { count: 2, bytes: 240 });
  // Wait past protection window expiry with NO further writes or manual prune:
  // the deferred automatic prune must trim the cache down to <= 200 bytes.
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && (await cache.stats()).bytes > 200) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const after = await cache.stats();
  assert.ok(after.bytes <= 200, `Expected deferred automatic prune to enforce budget <=200B, got ${JSON.stringify(after)}`);
  assert.equal(after.count, 1);

  // 5b. Concurrent write crossing budget while a non-evicting prune holds the lock (skipIfBusy):
  //     activePrune evicts 0 entries (target=1000), so ONLY the skipped-prune follow-up retry can enforce <=200B!
  const busyCache = await DiskCache.open("protect-window-busy", { maxBytes: 200, protectWindowMs: 0 });
  await busyCache.write("seed-1", "/s1", new Uint8Array(80));
  await busyCache.write("seed-2", "/s2", new Uint8Array(80));
  assert.deepEqual(await busyCache.stats(), { count: 2, bytes: 160 });

  let enteredPrune!: () => void;
  const pruneEntered = new Promise<void>((r) => { enteredPrune = r; });
  let releasePrune!: () => void;
  const pruneHold = new Promise<void>((r) => { releasePrune = r; });
  const origFlush = busyCache.flushTouches.bind(busyCache);
  let holdOnce = true;
  busyCache.flushTouches = async () => {
    if (holdOnce) {
      holdOnce = false;
      enteredPrune();
      await pruneHold;
    }
    return origFlush();
  };

  const activePrune = busyCache.pruneTo(1000, { protectWindowMs: 0 });
  await pruneEntered;
  // Write pushes total to 250B > 200B while activePrune holds the lock -> hits skipIfBusy!
  await busyCache.write("over-1", "/o1", new Uint8Array(90));
  assert.equal((await busyCache.stats()).bytes, 250);
  releasePrune();
  const activeRes = await activePrune;
  assert.equal(activeRes.evictedCount, 0, "Active prune (target=1000) must not be what enforces the 200B cap");

  const deadline2 = Date.now() + 1500;
  while (Date.now() < deadline2 && (await busyCache.stats()).bytes > 200) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const afterBusy = await busyCache.stats();
  assert.ok(afterBusy.bytes <= 200, `Expected skipped-while-busy follow-up prune to enforce budget <=200B, got ${JSON.stringify(afterBusy)}`);
  busyCache.close();
  cache.close();
}

// 6. ObjectStore.get(requireStored=true) must not trust stale RAM `stored` flag after external eviction/clear
{
  const repo = "require-stored-evict";
  const cache = await DiskCache.open(repo, { maxBytes: 0 });
  let fetchCount = 0;
  const objStore = new ObjectStore(["https://mirror.invalid"], async () => {
    fetchCount++;
    return new Response(compressed);
  }, undefined, cache);

  // Populate both RAM and disk
  assert.deepEqual(await objStore.get(file, hash, "", 0, true), contents);
  assert.equal(fetchCount, 1);
  assert.equal(await cache.has(objectKey(hash, "", 0)), true);

  // Simulate another tab/handle evicting or clearing the disk cache
  await cache.clear();
  assert.equal(await cache.has(objectKey(hash, "", 0)), false);

  // requireStored=true MUST detect missing disk entry and re-persist from mirror
  assert.deepEqual(await objStore.get(file, hash, "", 0, true), contents);
  assert.equal(fetchCount, 2);
  assert.equal(await cache.has(objectKey(hash, "", 0)), true);
  objStore.close();
  cache.close();
}

// 7. QuotaExceededError recovery via commitWrite seam: evict oldest + retry once
{
  const repo = "quota-retry";
  const cache = await DiskCache.open(repo, { maxBytes: 0 });
  await cache.write("victim-1", "/v1", new Uint8Array(100));
  await cache.write("victim-2", "/v2", new Uint8Array(100));

  let attempts = 0;
  const origCommit = (cache as unknown as {
    commitWrite: (k: string, p: string, b: Uint8Array<ArrayBuffer>, now: number) => Promise<number>;
  }).commitWrite.bind(cache);
  (cache as unknown as {
    commitWrite: (k: string, p: string, b: Uint8Array<ArrayBuffer>, now: number) => Promise<number>;
  }).commitWrite = async (k, p, b, now) => {
    attempts++;
    if (attempts === 1) {
      throw new DOMException("Simulated quota full", "QuotaExceededError");
    }
    return origCommit(k, p, b, now);
  };

  await cache.write("new-entry", "/new", new Uint8Array(80));
  assert.equal(attempts, 2, "write() must retry commitWrite once after quota eviction");
  assert.equal(await cache.has("new-entry"), true);
  assert.equal(await cache.has("victim-1"), false);
  assert.deepEqual(await cache.stats(), { count: 1, bytes: 80 });
  cache.close();
}

// 8. Existing hard quota failure propagation into ObjectStore
disk.write = async () => { throw new DOMException("Full", "QuotaExceededError"); };
const full = new ObjectStore(["https://mirror.invalid"], async () => new Response(compressed), undefined, disk);
assert.deepEqual(await full.get(file, hash, "P"), contents);
await assert.rejects(full.get(file, hash, "P", 0, true), /QuotaExceededError/);
full.close();
disk.close();

// 9. Bounded parallel cancellation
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

// 10. clear() serializes with concurrent pruneTo() so meta.stats cannot be clobbered
{
  const repo = "clear-vs-prune";
  const cache = await DiskCache.open(repo, { maxBytes: 0 });
  await cache.write("k1", "/1", new Uint8Array(100));
  await cache.write("k2", "/2", new Uint8Array(100));
  let enteredPrune!: () => void;
  const pruneEntered = new Promise<void>((r) => { enteredPrune = r; });
  let releasePrune!: () => void;
  const pruneHold = new Promise<void>((r) => { releasePrune = r; });
  const origFlush = cache.flushTouches.bind(cache);
  let holdOnce = true;
  cache.flushTouches = async () => {
    if (holdOnce) {
      holdOnce = false;
      enteredPrune();
      await pruneHold;
    }
    return origFlush();
  };

  const prunePromise = cache.pruneTo(100, { protectWindowMs: 0 });
  await pruneEntered;
  const clearPromise = cache.clear();
  releasePrune();
  await Promise.all([prunePromise, clearPromise]);
  assert.deepEqual(await cache.stats(), { count: 0, bytes: 0 }, "clear() must finish after prune and keep stats zeroed");
  cache.close();
}

console.log("Verified v2->v3 upgrade, LRU eviction, touch batching, quota recovery, clear/prune serialization, durable reads, and bounded cancellation.");
