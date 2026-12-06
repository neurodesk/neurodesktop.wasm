import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { sha1 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import forge from "node-forge";
import "fake-indexeddb/auto";
import { openDB } from "idb";
import { DiskCache, PARALLEL_READS, parallel } from "../src/cvmfs/cache.ts";
import { verifiedSnapshotWithBundle, verifySnapshotBundle } from "../src/cvmfs/manifest.ts";
import { CvmfsTransportError, isCvmfsTransportError, ObjectStore, objectKey } from "../src/cvmfs/objects.ts";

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

// 11. Wave F: Snapshot monotonic persistence, pinned eviction protection, and cryptographic offline re-verification
{
  const repo = "offline-snapshot-test";
  const cache = await DiskCache.open(repo, { maxBytes: 0, protectWindowMs: 0 });

  // Monotonic snapshot write guard + atomic snapshot/pin updates
  const dummyA = new Uint8Array([1, 2, 3]);
  assert.equal(
    await cache.writeSnapshot({
      revision: 200,
      savedAt: 1000,
      manifestBytes: dummyA,
      whitelistBytes: dummyA,
      certificateObjectBytes: dummyA,
    }, "root-200"),
    true,
  );
  assert.deepEqual([...await cache.pinnedKeys()].sort(), ["root-200"]);
  // Same-revision writeSnapshot must preserve existing nested pins
  await cache.pin(["nested-200"]);
  assert.equal(
    await cache.writeSnapshot({
      revision: 200,
      savedAt: 1500,
      manifestBytes: dummyA,
      whitelistBytes: dummyA,
      certificateObjectBytes: dummyA,
    }, "root-200"),
    true,
  );
  assert.deepEqual([...await cache.pinnedKeys()].sort(), ["nested-200", "root-200"], "Same-revision snapshot write must preserve nested pins");
  // Stale revision writeSnapshot must reject and leave pins intact
  assert.equal(
    await cache.writeSnapshot({
      revision: 150,
      savedAt: 2000,
      manifestBytes: new Uint8Array([9]),
      whitelistBytes: new Uint8Array([9]),
      certificateObjectBytes: new Uint8Array([9]),
    }, "root-150"),
    false,
    "Older snapshot revision must not overwrite newer snapshot",
  );
  assert.equal((await cache.readSnapshot())?.revision, 200);
  assert.deepEqual([...await cache.pinnedKeys()].sort(), ["nested-200", "root-200"]);
  // Advancing revision atomically replaces old pins with the new root pin
  assert.equal(
    await cache.writeSnapshot({
      revision: 205,
      savedAt: 3000,
      manifestBytes: new Uint8Array([4, 5]),
      whitelistBytes: dummyA,
      certificateObjectBytes: dummyA,
    }, "root-205"),
    true,
  );
  assert.equal((await cache.readSnapshot())?.revision, 205);
  assert.deepEqual([...await cache.pinnedKeys()], ["root-205"], "Advancing revision must atomically replace old pins");

  // requirePinStored: MUST NOT replace usable snapshot or pins when the new root catalog was not durably written!
  assert.equal(
    await cache.writeSnapshot(
      {
        revision: 210,
        savedAt: 4000,
        manifestBytes: new Uint8Array([7, 8]),
        whitelistBytes: dummyA,
        certificateObjectBytes: dummyA,
      },
      "missing-root-210",
      { requirePinStored: true },
    ),
    false,
    "Snapshot publication must fail when root catalog is absent from durable cache",
  );
  assert.equal((await cache.readSnapshot())?.revision, 205, "Previous usable offline snapshot must remain intact");
  assert.deepEqual([...await cache.pinnedKeys()], ["root-205"], "Previous pins must remain intact");

  // Once the new root catalog IS durably persisted, requirePinStored succeeds atomically
  await cache.write("root-210", "/Catalog210", new Uint8Array(64));
  assert.equal(
    await cache.writeSnapshot(
      {
        revision: 210,
        savedAt: 4500,
        manifestBytes: new Uint8Array([7, 8]),
        whitelistBytes: dummyA,
        certificateObjectBytes: dummyA,
      },
      "root-210",
      { requirePinStored: true },
    ),
    true,
  );
  assert.equal((await cache.readSnapshot())?.revision, 210);
  assert.deepEqual([...await cache.pinnedKeys()], ["root-210"]);

  // Pinning protects catalogs from pruneTo() budget eviction, and setPins replaces old revision pins
  await cache.write("pinned-cat", "/Catalog", new Uint8Array(100));
  await cache.write("evictable-1", "/f1", new Uint8Array(100));
  await cache.write("evictable-2", "/f2", new Uint8Array(100));
  await cache.pin(["pinned-cat"]);
  await cache.pruneTo(100, { protectWindowMs: 0 });
  assert.equal(await cache.has("pinned-cat"), true, "Pinned object must survive budget eviction");
  assert.equal(await cache.has("evictable-1"), false);
  assert.equal(await cache.has("evictable-2"), false);

  await cache.write("new-rev-cat", "/CatalogNew", new Uint8Array(100));
  await cache.setPins(["new-rev-cat"]);
  await cache.pruneTo(100, { protectWindowMs: 0 });
  assert.equal(await cache.has("new-rev-cat"), true, "New revision pin must survive");
  assert.equal(await cache.has("pinned-cat"), false, "Unpinned old revision catalog must be evictable");

  // clear() wipes snapshot & pinned keys cleanly
  await cache.clear();
  assert.equal(await cache.readSnapshot(), undefined);
  assert.equal((await cache.pinnedKeys()).size, 0);
  cache.close();

  // Cryptographic verifySnapshotBundle: valid passes, expired/tampered/wrong-repo/bad-cert-hash fail closed!
  const masterKeys = forge.pki.rsa.generateKeyPair(1024);
  const pubKeys = forge.pki.rsa.generateKeyPair(1024);
  const masterPem = forge.pki.publicKeyToPem(masterKeys.publicKey);

  const cert = forge.pki.createCertificate();
  cert.publicKey = pubKeys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date("2025-01-01T00:00:00Z");
  cert.validity.notAfter = new Date("2035-01-01T00:00:00Z");
  cert.setSubject([{ name: "commonName", value: "test-publisher" }]);
  cert.setIssuer([{ name: "commonName", value: "test-publisher" }]);
  cert.sign(pubKeys.privateKey, forge.md.sha256.create());
  const certPem = forge.pki.certificateToPem(cert);
  const certDer = forge.pem.decode(certPem)[0].body;
  const certFingerprint = bytesToHex(sha1(forge.util.binary.raw.decode(certDer)));

  const certCompressed = new Uint8Array(deflateSync(Buffer.from(certPem, "utf8")));
  const certObjHash = bytesToHex(sha1(certCompressed));
  const rootCatHash = "a".repeat(40);
  const repoName = "test.neurodesk.org";

  const makeLetter = (payloadText: string, signFn: (hashAscii: string) => Uint8Array) => {
    const payload = new TextEncoder().encode(payloadText);
    const digestHex = bytesToHex(sha1(payload));
    const sig = signFn(digestHex);
    const header = new TextEncoder().encode(`--\n${digestHex}\n`);
    const out = new Uint8Array(payload.length + header.length + sig.length);
    out.set(payload, 0);
    out.set(header, payload.length);
    out.set(sig, payload.length + header.length);
    return out;
  };

  const whitelistPayload = `20260101000000\nE20300101000000\nN${repoName}\n${certFingerprint}\n`;
  const whitelistBytes = makeLetter(whitelistPayload, (h) => {
    const rawSig = masterKeys.privateKey.sign(h as unknown as forge.md.MessageDigest, "NONE");
    return Uint8Array.from(rawSig, (c) => c.charCodeAt(0));
  });

  const manifestPayload = `C${rootCatHash}\nR${"d41d8cd98f00b204e9800998ecf8427e"}\nX${certObjHash}\nS42\nN${repoName}\n`;
  const manifestBytes = makeLetter(manifestPayload, (h) => {
    const md = forge.md.sha1.create();
    md.update(h, "utf8");
    const rawSig = pubKeys.privateKey.sign(md);
    return Uint8Array.from(rawSig, (c) => c.charCodeAt(0));
  });

  const validBundle = {
    manifestBytes,
    whitelistBytes,
    certificateObjectBytes: certCompressed,
  };
  const verified = await verifySnapshotBundle(validBundle, repoName, masterPem, Date.parse("2026-06-01T00:00:00Z"));
  assert.deepEqual(verified, { rootCatalog: rootCatHash, revision: 42 });

  // Expired whitelist MUST fail closed!
  await assert.rejects(
    verifySnapshotBundle(validBundle, repoName, masterPem, Date.parse("2031-01-01T00:00:00Z")),
    /expired/i,
  );
  // Wrong repository MUST fail closed!
  await assert.rejects(
    verifySnapshotBundle(validBundle, "other.repo.org", masterPem, Date.parse("2026-06-01T00:00:00Z")),
    /another repository/i,
  );
  // Tampered certificate object bytes MUST fail SHA-1 check!
  const tamperedCert = certCompressed.slice();
  tamperedCert[0] ^= 0xff;
  await assert.rejects(
    verifySnapshotBundle({ ...validBundle, certificateObjectBytes: tamperedCert }, repoName, masterPem, Date.parse("2026-06-01T00:00:00Z")),
    /hash verification/i,
  );

  // Transport error detection helper + expired whitelist BEFORE cert fetch MUST NOT classify as transport error!
  const transportErr = new Error("wrapped", { cause: new CvmfsTransportError("offline") });
  assert.equal(isCvmfsTransportError(transportErr), true);
  assert.equal(isCvmfsTransportError(new Error("CVMFS whitelist signature did not verify")), false);

  const expiredWhitelistPayload = `20200101000000\nE20200102000000\nN${repoName}\n${certFingerprint}\n`;
  const expiredWhitelistBytes = makeLetter(expiredWhitelistPayload, (h) => {
    const rawSig = masterKeys.privateKey.sign(h as unknown as forge.md.MessageDigest, "NONE");
    return Uint8Array.from(rawSig, (c) => c.charCodeAt(0));
  });
  let certFetched = false;
  let caughtErr: unknown;
  try {
    await verifiedSnapshotWithBundle("https://mirror.invalid", repoName, masterPem, async (input) => {
      const u = String(input);
      if (u.endsWith("/.cvmfspublished")) return new Response(manifestBytes);
      if (u.endsWith("/.cvmfswhitelist")) return new Response(expiredWhitelistBytes);
      certFetched = true;
      throw new TypeError("simulated network down on cert fetch");
    });
  } catch (err) {
    caughtErr = err;
  }
  assert.equal(certFetched, false, "Expired whitelist must fail BEFORE fetching certificate");
  assert.equal(isCvmfsTransportError(caughtErr), false, "Expired whitelist must NOT be misclassified as transport error");
}

console.log("Verified v2->v3 upgrade, LRU eviction, touch batching, quota recovery, clear/prune serialization, durable reads, bounded cancellation, and offline CVMFS snapshot verification/pinning.");
