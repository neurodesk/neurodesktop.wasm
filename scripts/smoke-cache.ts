import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { sha1 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import forge from "node-forge";
import "fake-indexeddb/auto";
import { openDB } from "idb";
import initSqlJs from "sql.js";
import { DiskCache, PARALLEL_READS, parallel } from "../src/cvmfs/cache.ts";
import { Cvmfs } from "../src/cvmfs/filesystem.ts";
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

  // 12. Wave H2: AggregateError classification, ObjectStore mirror demotion, mixed-failure preservation,
  //     and root-validated Cvmfs.open() racing!
  assert.equal(
    isCvmfsTransportError(new AggregateError([new CvmfsTransportError("m1 down"), new CvmfsTransportError("m2 down")])),
    true,
    "AggregateError of all-transport errors must classify as transport",
  );
  assert.equal(
    isCvmfsTransportError(new AggregateError([new CvmfsTransportError("m1 down"), new Error("bad hash")])),
    false,
    "AggregateError containing any non-transport error must NOT classify as transport",
  );

  // Mixed-failure inside fetchSnapshotBundle: fast transport failure on manifest + expired whitelist received MUST fail closed!
  let mixedErr: unknown;
  try {
    await verifiedSnapshotWithBundle("https://mirror.invalid", repoName, masterPem, async (input) => {
      const u = String(input);
      if (u.endsWith("/.cvmfspublished")) throw new TypeError("fast manifest network error");
      if (u.endsWith("/.cvmfswhitelist")) return new Response(expiredWhitelistBytes);
      throw new Error("unexpected cert fetch");
    });
  } catch (err) {
    mixedErr = err;
  }
  assert.equal(isCvmfsTransportError(mixedErr), false, "Expired whitelist received alongside manifest transport error must fail closed");

  // ObjectStore mirror demotion: black-holed Mirror 0 gets demoted after first transport error
  {
    const hits: string[] = [];
    const objBytes1 = Uint8Array.from(deflateSync(new TextEncoder().encode("payload-1")));
    const objHash1 = bytesToHex(sha1(objBytes1));
    const objBytes2 = Uint8Array.from(deflateSync(new TextEncoder().encode("payload-2")));
    const objHash2 = bytesToHex(sha1(objBytes2));
    const demoteStore = new ObjectStore(
      ["https://m0.invalid", "https://m1.invalid"],
      async (input) => {
        const u = String(input);
        if (u.startsWith("https://m0.invalid")) {
          hits.push("m0");
          throw new TypeError("m0 black-holed");
        }
        hits.push("m1");
        if (u.includes(objHash1.slice(2))) return new Response(objBytes1);
        return new Response(objBytes2);
      },
    );
    await demoteStore.get("/p1", objHash1, "");
    assert.deepEqual(hits, ["m0", "m1"], "First miss tries m0 then fails over to m1");
    hits.length = 0;
    await demoteStore.get("/p2", objHash2, "");
    assert.deepEqual(hits, ["m1"], "Demoted m0 must be skipped on subsequent reads while m1 is healthy");
    demoteStore.close();
  }

  // Build a real minimal SQLite CVMFS root catalog for deterministic Cvmfs.open() racing tests
  const sqlite = await initSqlJs();
  const makeRootCatalogBytes = (revisionTag: number) => {
    const db = new sqlite.Database();
    db.run(`
      CREATE TABLE properties (key TEXT, value TEXT);
      INSERT INTO properties VALUES ('schema', '2.5'), ('root_prefix', '');
      CREATE TABLE catalog (
        md5path_1 INTEGER, md5path_2 INTEGER, parent_1 INTEGER, parent_2 INTEGER,
        hardlinks INTEGER, hash BLOB, size INTEGER, mode INTEGER, mtime INTEGER,
        flags INTEGER, name TEXT, symlink TEXT, uid INTEGER, gid INTEGER
      );
      CREATE TABLE nested_catalogs (path TEXT, sha1 TEXT, size INTEGER);
      CREATE TABLE chunks (md5path_1 INTEGER, md5path_2 INTEGER, offset INTEGER, size INTEGER, hash BLOB);
    `);
    // Root "/" has md5("") = d41d8cd98f00b204 e9800998ecf8427e -> signed 64-bit little-endian halves
    // Use md5("") computed via node crypto to match filesystem.ts splitHash("")
    const md5Empty = createHash("md5").update("").digest();
    const dv = new DataView(md5Empty.buffer, md5Empty.byteOffset, md5Empty.byteLength);
    const md5_1 = dv.getBigInt64(0, true).toString();
    const md5_2 = dv.getBigInt64(8, true).toString();
    db.run(
      `INSERT INTO catalog VALUES (${md5_1}, ${md5_2}, 0, 0, 2, X'', 4096, ${0o040755}, ${1700000000 + revisionTag}, 1, '', '', 0, 0)`,
    );
    const raw = db.export();
    db.close();
    const deflated = Uint8Array.from(deflateSync(raw));
    return { deflated, hash: bytesToHex(sha1(deflated)) };
  };

  const cat42 = makeRootCatalogBytes(42);
  const cat43 = makeRootCatalogBytes(43);
  const makeSignedManifest = (rev: number, catHash: string) => {
    const payload = `C${catHash}\nR${"d41d8cd98f00b204e9800998ecf8427e"}\nX${certObjHash}\nS${rev}\nN${repoName}\n`;
    return makeLetter(payload, (h) => {
      const md = forge.md.sha1.create();
      md.update(h, "utf8");
      const rawSig = pubKeys.privateKey.sign(md);
      return Uint8Array.from(rawSig, (c) => c.charCodeAt(0));
    });
  };
  const manifest42 = makeSignedManifest(42, cat42.hash);
  const manifest43 = makeSignedManifest(43, cat43.hash);
  const testNow = Date.parse("2026-06-01T00:00:00Z");

  // 12a. Fast mirror wins & slow probe is aborted; winning store stays alive after probe abort!
  {
    let slowAborted = false;
    const fs = await Cvmfs.open({
      repository: repoName,
      mirrors: ["https://slow.invalid", "https://fast.invalid"],
      masterKey: masterPem,
      sqlite,
      raceGraceMs: 0,
      nowMs: testNow,
      persistMirrorSelection: false,
      fetch: async (input, init) => {
        const u = String(input);
        if (u.startsWith("https://slow.invalid")) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              slowAborted = true;
              reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
            }, { once: true });
          });
        }
        if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
        if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
        if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
        if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(fs.mirror, "https://fast.invalid");
    assert.equal(fs.snapshot.revision, 42);
    assert.equal(fs.offline, false);
    assert.equal(slowAborted, true, "Losing slow mirror probe must be aborted");
    assert.equal((await fs.getattr("/")).type, "dir");
    fs.close();
  }

  // 12b. Higher revision responding within grace window beats faster older mirror!
  {
    const fs = await Cvmfs.open({
      repository: repoName,
      mirrors: ["https://older.invalid", "https://newer.invalid"],
      masterKey: masterPem,
      sqlite,
      raceGraceMs: 120,
      nowMs: testNow,
      persistMirrorSelection: false,
      fetch: async (input) => {
        const u = String(input);
        if (u.startsWith("https://newer.invalid")) {
          await new Promise((r) => setTimeout(r, 15));
          if (u.endsWith("/.cvmfspublished")) return new Response(manifest43);
          if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
          if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
          if (u.endsWith(`${cat43.hash.slice(2)}C`)) return new Response(cat43.deflated);
        }
        if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
        if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
        if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
        if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(fs.mirror, "https://newer.invalid", "Higher revision within grace window must win");
    assert.equal(fs.snapshot.revision, 43);
    fs.close();
  }

  // 12c. Fast mirror whose root catalog is missing falls through cleanly to second mirror!
  {
    const fs = await Cvmfs.open({
      repository: repoName,
      mirrors: ["https://missing-root.invalid", "https://complete.invalid"],
      masterKey: masterPem,
      sqlite,
      raceGraceMs: 0,
      nowMs: testNow,
      persistMirrorSelection: false,
      fetch: async (input, init) => {
        const u = String(input);
        if (u.startsWith("https://missing-root.invalid")) {
          if (u.endsWith("/.cvmfspublished")) return new Response(manifest43);
          if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
          if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
          return new Response("missing catalog", { status: 404 });
        }
        // Delay slightly on pass 1 so missing-root wins pass 1, then complete serves rev 42 on pass 2!
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
        if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
        if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
        if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(fs.mirror, "https://complete.invalid", "Must fall through when winning manifest's root catalog is missing");
    assert.equal(fs.snapshot.revision, 42);
    fs.close();
  }

  // 12d. Offline fallback security: all-transport falls back to cached snapshot,
  //      while ONE expired/invalid mirror + ONE transport-down mirror MUST fail closed!
  {
    const raceDisk = await DiskCache.open("h2-offline-gate", { maxBytes: 0, protectWindowMs: 0 });
    // Seed a valid online mount first so DiskCache holds verified snapshot + root catalog
    const seeded = await Cvmfs.open({
      repository: repoName,
      mirrors: ["https://seed.invalid"],
      masterKey: masterPem,
      sqlite,
      disk: raceDisk,
      nowMs: testNow,
      persistMirrorSelection: false,
      fetch: async (input) => {
        const u = String(input);
        if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
        if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
        if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
        if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
        return new Response("not found", { status: 404 });
      },
    });
    seeded.close();

    // All mirrors transport-down -> offline fallback succeeds!
    const offline = await Cvmfs.open({
      repository: repoName,
      mirrors: ["https://down1.invalid", "https://down2.invalid"],
      masterKey: masterPem,
      sqlite,
      disk: raceDisk,
      nowMs: testNow,
      persistMirrorSelection: false,
      fetch: async () => { throw new TypeError("network unreachable"); },
    });
    assert.equal(offline.offline, true);
    assert.equal(offline.snapshot.revision, 42);
    offline.close();

    // One mirror serves expired whitelist, other is transport-down -> MUST fail closed (NO offline fallback)!
    await assert.rejects(
      Cvmfs.open({
        repository: repoName,
        mirrors: ["https://expired.invalid", "https://down2.invalid"],
        masterKey: masterPem,
        sqlite,
        disk: raceDisk,
        nowMs: testNow,
        persistMirrorSelection: false,
        fetch: async (input) => {
          const u = String(input);
          if (u.startsWith("https://down2.invalid")) throw new TypeError("network unreachable");
          if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
          if (u.endsWith("/.cvmfswhitelist")) return new Response(expiredWhitelistBytes);
          return new Response("not found", { status: 404 });
        },
      }),
      /expired|Could not open/i,
      "One invalid/expired mirror + one offline mirror must fail closed without offline fallback",
    );

    // 12e. Grace timer + already-received expired whitelist + transport-only root/retry MUST fail closed!
    // Mirror A verifies manifest first (starting grace timer), while Mirror B has ALREADY downloaded an
    // expired whitelist and is waiting on its manifest. Grace timer fires -> Mirror A's root catalog fetch
    // fails with transport error -> if Mirror B retries it fails with transport error. The expired whitelist
    // from pass 1 MUST NOT be discarded by the grace abort, so offline fallback MUST NOT trigger!
    {
      let mirrorBAttempt = 0;
      await assert.rejects(
        Cvmfs.open({
          repository: repoName,
          mirrors: ["https://fast-no-root.invalid", "https://slow-expired.invalid"],
          masterKey: masterPem,
          sqlite,
          disk: raceDisk,
          raceGraceMs: 25,
          nowMs: testNow,
          persistMirrorSelection: false,
          fetch: async (input, init) => {
            const u = String(input);
            if (u.startsWith("https://fast-no-root.invalid")) {
              if (u.endsWith("/.cvmfspublished")) {
                await new Promise((r) => setTimeout(r, 10));
                return new Response(manifest43);
              }
              if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
              if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
              // Root catalog fails with transport error (not cached for rev 43)
              throw new TypeError("fast-no-root transport drop on root catalog");
            }
            // Mirror B: immediately serves expired whitelist on pass 1 while manifest hangs until grace abort;
            // on any pass-2 retry fails with transport error.
            if (u.endsWith("/.cvmfswhitelist")) {
              mirrorBAttempt++;
              if (mirrorBAttempt === 1) return new Response(expiredWhitelistBytes);
              throw new TypeError("mirror B transport down on retry");
            }
            if (u.endsWith("/.cvmfspublished")) {
              if (mirrorBAttempt <= 1) {
                return new Promise<Response>((_, reject) => {
                  init?.signal?.addEventListener("abort", () => {
                    reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
                  }, { once: true });
                });
              }
              throw new TypeError("mirror B transport down on retry");
            }
            throw new TypeError("unexpected request");
          },
        }),
        /expired|Could not open/i,
        "Grace abort must preserve integrity failure from already-received expired whitelist and block offline fallback",
      );

      // Fetch-layer rejection variant (oversized > 64 KiB whitelist rejected in fetchBytes before parsing)
      // combined with grace expiry + transport-only root/retry MUST ALSO fail closed!
      let oversizedAttempt = 0;
      await assert.rejects(
        Cvmfs.open({
          repository: repoName,
          mirrors: ["https://fast-no-root2.invalid", "https://oversized-wl.invalid"],
          masterKey: masterPem,
          sqlite,
          disk: raceDisk,
          raceGraceMs: 25,
          nowMs: testNow,
          persistMirrorSelection: false,
          fetch: async (input, init) => {
            const u = String(input);
            if (u.startsWith("https://fast-no-root2.invalid")) {
              if (u.endsWith("/.cvmfspublished")) {
                await new Promise((r) => setTimeout(r, 10));
                return new Response(manifest43);
              }
              if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
              if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
              throw new TypeError("fast-no-root2 transport drop on root catalog");
            }
            if (u.endsWith("/.cvmfswhitelist")) {
              oversizedAttempt++;
              if (oversizedAttempt === 1) return new Response(new Uint8Array(70 * 1024));
              throw new TypeError("oversized-wl transport down on retry");
            }
            if (u.endsWith("/.cvmfspublished")) {
              if (oversizedAttempt <= 1) {
                return new Promise<Response>((_, reject) => {
                  init?.signal?.addEventListener("abort", () => {
                    reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
                  }, { once: true });
                });
              }
              throw new TypeError("oversized-wl transport down on retry");
            }
            throw new TypeError("unexpected request");
          },
        }),
        /too large|exceed|Could not open/i,
        "Grace abort must preserve fetch-layer oversized whitelist rejection and block offline fallback",
      );
    }

    // 12f. Local verified revision floor:
    //  - Seed verified rev 43 into DiskCache.
    //  - If only a lagging rev 42 mirror is reachable (while another is transport-down), rollback to rev 42
    //    is rejected AND Cvmfs.open() falls back cleanly to verified cached rev 43 (NOT a hard failure!).
    //  - If the stored snapshot's whitelist has expired, floor is disabled (with warning) so online rev 42 mounts!
    {
      const floorDisk = await DiskCache.open("h2-rev-floor", { maxBytes: 0, protectWindowMs: 0 });
      const seeded43 = await Cvmfs.open({
        repository: repoName,
        mirrors: ["https://seed43.invalid"],
        masterKey: masterPem,
        sqlite,
        disk: floorDisk,
        nowMs: testNow,
        persistMirrorSelection: false,
        fetch: async (input) => {
          const u = String(input);
          if (u.endsWith("/.cvmfspublished")) return new Response(manifest43);
          if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
          if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
          if (u.endsWith(`${cat43.hash.slice(2)}C`)) return new Response(cat43.deflated);
          return new Response("not found", { status: 404 });
        },
      });
      seeded43.close();

      // Lagging rev 42 mirror only -> must NOT roll back to 42; mounts verified local rev 43 instead!
      const preserved = await Cvmfs.open({
        repository: repoName,
        mirrors: ["https://lagging42.invalid", "https://down43.invalid"],
        masterKey: masterPem,
        sqlite,
        disk: floorDisk,
        raceGraceMs: 0,
        nowMs: testNow,
        persistMirrorSelection: false,
        fetch: async (input) => {
          const u = String(input);
          if (u.startsWith("https://down43.invalid")) throw new TypeError("down");
          if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
          if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
          if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
          if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
          return new Response("not found", { status: 404 });
        },
      });
      assert.equal(preserved.mode, "cached-lagging", "Lagging mirror must mount verified cached snapshot with lagging mirrors as object sources");
      assert.equal(preserved.offline, false, "cached-lagging mode is NOT offline");
      assert.equal(preserved.snapshot.revision, 43);
      assert.deepEqual(preserved.laggingMirrors, [{ mirror: "https://lagging42.invalid", revision: 42 }]);
      preserved.close();

      // Wave I4: Verify ObjectStore missingIsTransport behavior on lagging mirror:
      //  - Uncached shared object is served & SHA-1 verified from lagging mirror
      //  - Tampered object from lagging mirror is rejected (NOT classified as transport)
      //  - Rev-43-only missing object (404) throws CvmfsTransportError (availability, not integrity)
      {
        const sharedBytes = Uint8Array.from(deflateSync(new TextEncoder().encode("shared-object-body")));
        const sharedHash = bytesToHex(sha1(sharedBytes));
        const missingHash = "f".repeat(40);
        const tamperHash = "a".repeat(40);
        const lagStore = new ObjectStore(
          ["https://lagging42.invalid"],
          async (input) => {
            const u = String(input);
            if (u.endsWith(sharedHash.slice(2))) return new Response(sharedBytes);
            if (u.endsWith(tamperHash.slice(2))) return new Response(Uint8Array.from(deflateSync(new TextEncoder().encode("tampered!"))));
            return new Response("not found", { status: 404 });
          },
          undefined,
          undefined,
          { missingIsTransport: true },
        );
        const gotShared = await lagStore.get("/shared.txt", sharedHash, "");
        assert.equal(new TextDecoder().decode(gotShared), "shared-object-body");

        let tamperErr: unknown;
        try { await lagStore.get("/tampered.txt", tamperHash, ""); } catch (e) { tamperErr = e; }
        assert.ok(tamperErr, "Tampered object from lagging mirror must fail SHA-1 check");
        assert.equal(isCvmfsTransportError(tamperErr), false, "Tampered object must NOT classify as transport error");

        let missingErr: unknown;
        try { await lagStore.get("/rev43-only.txt", missingHash, ""); } catch (e) { missingErr = e; }
        assert.ok(missingErr, "404 on lagging mirror must reject");
        assert.equal(isCvmfsTransportError(missingErr), true, "404 on lagging mirror in missingIsTransport mode must classify as transport/availability error");
        lagStore.close();
      }

      // Expired stored whitelist (2031) -> floor disabled, valid 2031 online rev 42 mounts cleanly!
      const futureNow = Date.parse("2031-06-01T00:00:00Z");
      const futureWhitelistPayload = `20260101000000\nE20350101000000\nN${repoName}\n${certFingerprint}\n`;
      const futureWhitelistBytes = makeLetter(futureWhitelistPayload, (h) => {
        const rawSig = masterKeys.privateKey.sign(h as unknown as forge.md.MessageDigest, "NONE");
        return Uint8Array.from(rawSig, (c) => c.charCodeAt(0));
      });
      const mountedAfterExpiry = await Cvmfs.open({
        repository: repoName,
        mirrors: ["https://fresh42.invalid"],
        masterKey: masterPem,
        sqlite,
        disk: floorDisk,
        nowMs: futureNow,
        persistMirrorSelection: false,
        fetch: async (input) => {
          const u = String(input);
          if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
          if (u.endsWith("/.cvmfswhitelist")) return new Response(futureWhitelistBytes);
          if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
          if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
          return new Response("not found", { status: 404 });
        },
      });
      assert.equal(mountedAfterExpiry.offline, false);
      assert.equal(mountedAfterExpiry.snapshot.revision, 42);
      mountedAfterExpiry.close();

      // Reopen OFFLINE after recovering from expired rev 43 -> must mount newly persisted rev 42 cleanly!
      const offlineAfterRecovery = await Cvmfs.open({
        repository: repoName,
        mirrors: ["https://down-after-recovery.invalid"],
        masterKey: masterPem,
        sqlite,
        disk: floorDisk,
        nowMs: futureNow,
        persistMirrorSelection: false,
        fetch: async () => { throw new TypeError("network unreachable"); },
      });
      assert.equal(offlineAfterRecovery.offline, true, "Offline reopen after expired-snapshot recovery must succeed");
      assert.equal(offlineAfterRecovery.snapshot.revision, 42);
      offlineAfterRecovery.close();

      // Concurrent-refresh interleaving through Cvmfs.open():
      // Seed expired rev 43, start Cvmfs.open() at futureNow against a rev 42 mirror, and while
      // rev 42's root catalog is being fetched, simulate another tab writing a fresh valid rev 43!
      // Cvmfs.open() MUST NOT return the older rev 42 session — it must reject the downgrade and
      // mount the concurrently verified rev 43!
      {
        const concDisk = await DiskCache.open("h2-concurrent-refresh", { maxBytes: 0, protectWindowMs: 0 });
        await concDisk.write(objectKey(cat43.hash, "C", 0), "/", cat43.deflated);
        await concDisk.writeSnapshot({
          revision: 43,
          savedAt: testNow,
          manifestBytes: manifest43,
          whitelistBytes, // expired at futureNow!
          certificateObjectBytes: certCompressed,
        }, objectKey(cat43.hash, "C", 0), { requirePinStored: true });

        let injectedFresh43 = false;
        const concurrentRes = await Cvmfs.open({
          repository: repoName,
          mirrors: ["https://lagging42-concurrent.invalid"],
          masterKey: masterPem,
          sqlite,
          disk: concDisk,
          nowMs: futureNow,
          persistMirrorSelection: false,
          fetch: async (input) => {
            const u = String(input);
            if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
            if (u.endsWith("/.cvmfswhitelist")) return new Response(futureWhitelistBytes);
            if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
            if (u.endsWith(`${cat42.hash.slice(2)}C`)) {
              if (!injectedFresh43) {
                injectedFresh43 = true;
                // Simulate concurrent tab finishing a fresh valid rev 43 mount before our writeSnapshot!
                await concDisk.writeSnapshot({
                  revision: 43,
                  savedAt: futureNow,
                  manifestBytes: manifest43,
                  whitelistBytes: futureWhitelistBytes,
                  certificateObjectBytes: certCompressed,
                }, objectKey(cat43.hash, "C", 0), { requirePinStored: true });
              }
              return new Response(cat42.deflated);
            }
            return new Response("not found", { status: 404 });
          },
        });
        assert.equal(injectedFresh43, true);
        assert.equal(concurrentRes.mode, "cached-lagging");
        assert.equal(concurrentRes.offline, false);
        assert.deepEqual(concurrentRes.laggingMirrors, [{ mirror: "https://lagging42-concurrent.invalid", revision: 42 }]);
        assert.equal(
          concurrentRes.snapshot.revision,
          43,
          "Concurrent fresh rev 43 written during rev 42 open must prevent returning older rev 42",
        );
        assert.equal((await concDisk.readSnapshot())?.revision, 43);
        concurrentRes.close();

        // Missing candidate root entry (requirePinStored fails) MUST STILL report a higher stored revision conflict!
        let missingPinConflictRev = -1;
        const wroteMissingPin = await concDisk.writeSnapshot(
          {
            revision: 42,
            savedAt: futureNow + 10,
            manifestBytes: manifest42,
            whitelistBytes: futureWhitelistBytes,
            certificateObjectBytes: certCompressed,
          },
          "nonexistent-pin-key",
          {
            requirePinStored: true,
            onRevisionConflict: (newer) => {
              missingPinConflictRev = newer.revision;
            },
          },
        );
        assert.equal(wroteMissingPin, false);
        assert.equal(missingPinConflictRev, 43, "Conflict detection must run before requirePinStored early return");

        // Retry CAS race: attempt 0 sees a different expired rev 43 row, and before attempt 1's retry
        // another tab writes fresh valid rev 43 -> Cvmfs.open() MUST catch the retry conflict and return rev 43!
        const retryDisk = await DiskCache.open("h2-retry-cas-race", { maxBytes: 0, protectWindowMs: 0 });
        await retryDisk.write(objectKey(cat43.hash, "C", 0), "/", cat43.deflated);
        await retryDisk.writeSnapshot({
          revision: 43,
          savedAt: testNow,
          manifestBytes: manifest43,
          whitelistBytes, // expired at futureNow
          certificateObjectBytes: certCompressed,
        }, objectKey(cat43.hash, "C", 0), { requirePinStored: true });
        const origWriteSnapshot = retryDisk.writeSnapshot.bind(retryDisk);
        let wsCall = 0;
        retryDisk.writeSnapshot = async (bundle, pinKey, opts) => {
          wsCall++;
          if (wsCall === 1) {
            // Before attempt 0 runs, another writer changed expired rev 43's savedAt (still expired)
            await origWriteSnapshot({
              revision: 43,
              savedAt: testNow + 5,
              manifestBytes: manifest43,
              whitelistBytes,
              certificateObjectBytes: certCompressed,
            }, objectKey(cat43.hash, "C", 0), { requirePinStored: true });
          } else if (wsCall === 2) {
            // Before attempt 1's retry runs, another tab writes a FRESH valid rev 43!
            await origWriteSnapshot({
              revision: 43,
              savedAt: futureNow,
              manifestBytes: manifest43,
              whitelistBytes: futureWhitelistBytes,
              certificateObjectBytes: certCompressed,
            }, objectKey(cat43.hash, "C", 0), { requirePinStored: true });
          }
          return origWriteSnapshot(bundle, pinKey, opts);
        };
        const retryRes = await Cvmfs.open({
          repository: repoName,
          mirrors: ["https://lagging42-retry-cas.invalid"],
          masterKey: masterPem,
          sqlite,
          disk: retryDisk,
          nowMs: futureNow,
          persistMirrorSelection: false,
          fetch: async (input) => {
            const u = String(input);
            if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
            if (u.endsWith("/.cvmfswhitelist")) return new Response(futureWhitelistBytes);
            if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
            if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
            return new Response("not found", { status: 404 });
          },
        });
        assert.equal(wsCall, 2, "Must have exercised both initial write and CAS retry");
        assert.equal(retryRes.mode, "cached-lagging");
        assert.equal(retryRes.offline, false);
        assert.equal(retryRes.snapshot.revision, 43, "CAS retry must catch newly arrived valid rev 43 instead of returning rev 42");
        retryRes.close();
        retryDisk.close();

        // Retry exhaustion: cached rev 41 + online candidate rev 42 + 3 successive conflicting expired rev 43 rows
        // MUST fail closed (must NOT fall back to pre-race cached rev 41)!
        const exhaustDisk = await DiskCache.open("h2-retry-exhaust", { maxBytes: 0, protectWindowMs: 0 });
        const cat41 = makeRootCatalogBytes(41);
        const manifest41 = makeSignedManifest(41, cat41.hash);
        await exhaustDisk.write(objectKey(cat41.hash, "C", 0), "/", cat41.deflated);
        await exhaustDisk.writeSnapshot({
          revision: 41,
          savedAt: futureNow,
          manifestBytes: manifest41,
          whitelistBytes: futureWhitelistBytes,
          certificateObjectBytes: certCompressed,
        }, objectKey(cat41.hash, "C", 0), { requirePinStored: true });
        const origExhaustWrite = exhaustDisk.writeSnapshot.bind(exhaustDisk);
        let exhaustCalls = 0;
        exhaustDisk.writeSnapshot = async (bundle, pinKey, opts) => {
          exhaustCalls++;
          // Inject a distinct conflicting expired rev 43 row before every attempt (1, 2, 3)
          const rawDb = (exhaustDisk as unknown as { db: { put: (store: string, value: unknown) => Promise<unknown> } }).db;
          await rawDb.put("meta", {
            id: "snapshot",
            revision: 43,
            savedAt: testNow + exhaustCalls,
            manifestBytes: manifest43,
            whitelistBytes, // expired at futureNow
            certificateObjectBytes: certCompressed,
          });
          return origExhaustWrite(bundle, pinKey, opts);
        };
        await assert.rejects(
          Cvmfs.open({
            repository: repoName,
            mirrors: ["https://online42-exhaust.invalid"],
            masterKey: masterPem,
            sqlite,
            disk: exhaustDisk,
            nowMs: futureNow,
            persistMirrorSelection: false,
            fetch: async (input) => {
              const u = String(input);
              if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
              if (u.endsWith("/.cvmfswhitelist")) return new Response(futureWhitelistBytes);
              if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
              if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
              return new Response("not found", { status: 404 });
            },
          }),
          /concurrent snapshot updates|Could not open/i,
          "Exhausting CAS retries must fail closed instead of falling back to pre-race cached rev 41",
        );
        assert.equal(exhaustCalls, 3, "Must have attempted all 3 CAS retries before failing closed");
        exhaustDisk.close();

        concDisk.close();
      }

      // Malformed higher-revision cache row MUST NOT block writeSnapshot or subsequent offline recovery!
      {
        const badRowDisk = await DiskCache.open("h2-malformed-row", { maxBytes: 0, protectWindowMs: 0 });
        const rawDb = (badRowDisk as unknown as { db: { put: (store: string, value: unknown) => Promise<unknown> } }).db;
        await rawDb.put("meta", {
          id: "snapshot",
          revision: 99,
          savedAt: futureNow,
          manifestBytes: "corrupted-not-uint8array",
          whitelistBytes: null,
          certificateObjectBytes: null,
        });
        assert.equal(await badRowDisk.readSnapshot(), undefined, "Malformed snapshot row must be hidden by readSnapshot");

        const recovered = await Cvmfs.open({
          repository: repoName,
          mirrors: ["https://recover42.invalid"],
          masterKey: masterPem,
          sqlite,
          disk: badRowDisk,
          nowMs: futureNow,
          persistMirrorSelection: false,
          fetch: async (input) => {
            const u = String(input);
            if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
            if (u.endsWith("/.cvmfswhitelist")) return new Response(futureWhitelistBytes);
            if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
            if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
            return new Response("not found", { status: 404 });
          },
        });
        assert.equal(recovered.snapshot.revision, 42);
        recovered.close();

        const offlineRecovered = await Cvmfs.open({
          repository: repoName,
          mirrors: ["https://down-after-malformed.invalid"],
          masterKey: masterPem,
          sqlite,
          disk: badRowDisk,
          nowMs: futureNow,
          persistMirrorSelection: false,
          fetch: async () => { throw new TypeError("network unreachable"); },
        });
        assert.equal(offlineRecovered.offline, true, "Offline recovery must succeed after replacing malformed higher-revision row");
        assert.equal(offlineRecovered.snapshot.revision, 42);
        offlineRecovered.close();
        badRowDisk.close();
      }

      floorDisk.close();
    }

    // 12g. Caller AbortSignal cancelled during root catalog fetch MUST abort and NOT return a mounted Cvmfs!
    {
      const callerCtl = new AbortController();
      const abortReason = new DOMException("Caller cancelled open", "AbortError");
      let rootAborted = false;
      await assert.rejects(
        Cvmfs.open({
          repository: repoName,
          mirrors: ["https://abort-root.invalid"],
          masterKey: masterPem,
          sqlite,
          signal: callerCtl.signal,
          nowMs: testNow,
          persistMirrorSelection: false,
          fetch: async (input, init) => {
            const u = String(input);
            if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
            if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
            if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
            if (u.endsWith(`${cat42.hash.slice(2)}C`)) {
              return new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener("abort", () => {
                  rootAborted = true;
                  reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
                }, { once: true });
                setTimeout(() => callerCtl.abort(abortReason), 10);
              });
            }
            return new Response("not found", { status: 404 });
          },
        }),
        /Caller cancelled open|Aborted/i,
        "Caller abort during root validation must propagate abort reason instead of returning a mounted Cvmfs",
      );
      assert.equal(rootAborted, true, "Caller abort must propagate to candidate ObjectStore root fetch");
    }

    // 12h. Sticky mirror latency bonus: within 30ms of another equal-revision mirror, sticky mirror wins!
    {
      const storageMap = new Map<string, string>();
      const prevLS = (globalThis as Record<string, unknown>).localStorage;
      (globalThis as Record<string, unknown>).localStorage = {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storageMap.set(k, v); },
        removeItem: (k: string) => { storageMap.delete(k); },
      };
      try {
        // First mount persists https://sticky.invalid as sticky mirror via writeStickyMirror()
        const firstMount = await Cvmfs.open({
          repository: repoName,
          mirrors: ["https://sticky.invalid"],
          masterKey: masterPem,
          sqlite,
          nowMs: testNow,
          persistMirrorSelection: true,
          fetch: async (input) => {
            const u = String(input);
            if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
            if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
            if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
            if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
            return new Response("not found", { status: 404 });
          },
        });
        firstMount.close();
        // Second mount races other.invalid (faster by 10ms) against sticky.invalid -> sticky wins within 30ms bonus!
        const fs = await Cvmfs.open({
          repository: repoName,
          mirrors: ["https://other.invalid", "https://sticky.invalid"],
          masterKey: masterPem,
          sqlite,
          raceGraceMs: 120,
          nowMs: testNow,
          persistMirrorSelection: true,
          fetch: async (input) => {
            const u = String(input);
            if (u.startsWith("https://sticky.invalid") && u.endsWith("/.cvmfspublished")) {
              await new Promise((r) => setTimeout(r, 10));
            }
            if (u.endsWith("/.cvmfspublished")) return new Response(manifest42);
            if (u.endsWith("/.cvmfswhitelist")) return new Response(whitelistBytes);
            if (u.endsWith(`${certObjHash.slice(2)}X`)) return new Response(certCompressed);
            if (u.endsWith(`${cat42.hash.slice(2)}C`)) return new Response(cat42.deflated);
            return new Response("not found", { status: 404 });
          },
        });
        assert.equal(fs.mirror, "https://sticky.invalid", "Sticky mirror within 30ms bonus should win at equal revision");
        fs.close();
      } finally {
        if (prevLS === undefined) delete (globalThis as Record<string, unknown>).localStorage;
        else (globalThis as Record<string, unknown>).localStorage = prevLS;
      }
    }

    raceDisk.close();
  }
}

console.log("Verified v2->v3 upgrade, LRU eviction, touch batching, quota recovery, clear/prune serialization, durable reads, bounded cancellation, offline CVMFS snapshot verification/pinning, and Wave H2 mirror racing/demotion.");
