import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { ArchiveLibrary, type ArchiveSaveProgress } from "../../src/archives/library.ts";
import { RemoteArchive } from "../../src/archives/image.ts";
import { ArchiveSource } from "../../src/archives/source.ts";
import { ArchiveStorage } from "../../src/archives/storage.ts";
import { deferred } from "./helpers/deferred.ts";
import { makeMinimalArm64Sif, MemDir } from "./helpers/mem-opfs.ts";

function sha256Digest(bytes: Uint8Array): string {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function makeMockSource(opts: {
  key: string;
  resolvedUrl?: string;
  bytes: Uint8Array<ArrayBuffer>;
  etag?: string;
  digest?: string;
  onFetch?: (range: string | undefined, resolvedUrl: string) => void;
}): ArchiveSource {
  const bytes = opts.bytes;
  const resolvedUrl = opts.resolvedUrl ?? opts.key;
  const fake = {
    key: opts.key,
    manifest: opts.digest ? { size: bytes.byteLength, digest: opts.digest } : undefined,
    get resolvedUrl() {
      return resolvedUrl;
    },
    async fetch(range: string | undefined, signal?: AbortSignal) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      opts.onFetch?.(range, resolvedUrl);
      const respHeaders = new Headers();
      if (opts.etag) respHeaders.set("ETag", opts.etag);
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        assert.ok(m, `unexpected Range header: ${range}`);
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), bytes.byteLength - 1) : bytes.byteLength - 1;
        const slice = bytes.subarray(start, end + 1);
        respHeaders.set("Content-Range", `bytes ${start}-${end}/${bytes.byteLength}`);
        respHeaders.set("Content-Length", String(slice.byteLength));
        return { response: new Response(slice, { status: 206, headers: respHeaders }), manifest: fake.manifest, resolvedUrl };
      }
      respHeaders.set("Content-Length", String(bytes.byteLength));
      return { response: new Response(bytes, { status: 200, headers: respHeaders }), manifest: fake.manifest, resolvedUrl };
    },
  };
  return fake as unknown as ArchiveSource;
}

describe("Wave Z Track 2 — zero-waste archive adoption, resume, and cross-tab progress", () => {
  it("Rule A adopts an already-downloaded file across mirrors via SHA-256 content proof with 0 network bytes fetched", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250101";
    const sif = makeMinimalArm64Sif(256);
    const digest = sha256Digest(sif);

    const bdir = await root.getDirectoryHandle(build, { create: true });
    bdir.seedFile("image.simg", sif);
    bdir.seedFile(
      "state.json",
      JSON.stringify({
        url: "https://old-s3.example/image.simg",
        resolvedUrl: "https://old-s3.example/image.simg",
        etag: '"old-etag"',
        size: sif.byteLength,
        complete: false,
        enabled: false,
      }),
    );

    let fetchCount = 0;
    const source = makeMockSource({
      key: "https://indexed-mirror.example/image.simg",
      bytes: sif,
      etag: '"different-etag"',
      digest,
      onFetch: () => {
        fetchCount++;
      },
    });

    const progressEvents: Array<[number, number]> = [];
    await storage.save(build, source, new AbortController().signal, (n, t) => progressEvents.push([n, t]));

    assert.equal(fetchCount, 0, "Rule A adoption must fetch 0 bytes over the network");
    assert.deepEqual(progressEvents[0], [0, sif.byteLength], "Rule A must emit cancellable hashing start");
    assert.deepEqual(progressEvents[progressEvents.length - 1], [sif.byteLength, sif.byteLength]);
    const saved = await storage.listSaved();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.complete, true);
    assert.equal(saved[0]!.phase, "complete");
  });

  it("Rule B adopts an unindexed S3 download via a single 1-byte range probe when resolvedUrl + strong ETag match", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250102";
    const sif = makeMinimalArm64Sif(128);
    const url = "https://s3.example/containers/niimath_1.0.20250101_20250102.simg";
    const etag = '"strong-abc123"';

    const bdir = await root.getDirectoryHandle(build, { create: true });
    bdir.seedFile("image.simg", sif);
    bdir.seedFile(
      "state.json",
      JSON.stringify({
        url,
        resolvedUrl: url,
        etag,
        size: sif.byteLength,
        complete: false,
        enabled: false,
      }),
    );

    const seenRanges: Array<string | undefined> = [];
    const source = makeMockSource({
      key: url,
      resolvedUrl: url,
      bytes: sif,
      etag,
      onFetch: (range) => {
        seenRanges.push(range);
      },
    });

    await storage.save(build, source, new AbortController().signal, () => {});
    const lastByte = sif.byteLength - 1;
    assert.deepEqual(seenRanges, [`bytes=${lastByte}-${lastByte}`], "Rule B must perform exactly one 1-byte tail probe");
    const saved = await storage.listSaved();
    assert.equal(saved[0]!.complete, true);
    assert.equal(saved[0]!.phase, "complete");
  });

  it("Rule B rejects mismatched resolvedUrl (S3 temporary-builds fallback) and falls back to fresh download", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250103";
    const sif = makeMinimalArm64Sif(64);
    const keyUrl = "https://s3.example/containers/image.simg";
    const etag = '"same-etag"';

    const bdir = await root.getDirectoryHandle(build, { create: true });
    bdir.seedFile("image.simg", sif);
    bdir.seedFile(
      "state.json",
      JSON.stringify({
        url: keyUrl,
        resolvedUrl: "https://s3.example/temporary-builds-new/image.simg",
        etag,
        size: sif.byteLength,
        complete: false,
        enabled: false,
      }),
    );

    const seenRanges: Array<string | undefined> = [];
    const source = makeMockSource({
      key: keyUrl,
      resolvedUrl: keyUrl,
      bytes: sif,
      etag,
      onFetch: (range) => {
        seenRanges.push(range);
      },
    });

    await storage.save(build, source, new AbortController().signal, () => {});
    // Probe checks last byte, sees resolvedUrl mismatch -> falls back to full download (range === undefined).
    assert.equal(seenRanges[seenRanges.length - 1], undefined, "mismatched resolvedUrl must trigger fresh full download");
    const saved = await storage.listSaved();
    assert.equal(saved[0]!.complete, true);
  });

  it("clears etag and resolvedUrl on integrity failure so a subsequent save re-downloads cleanly", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250104";
    const goodSif = makeMinimalArm64Sif(64);
    const badSif = new Uint8Array(goodSif);
    badSif[badSif.byteLength - 1] ^= 0xff;
    const expectedDigest = sha256Digest(goodSif);

    const badSource = makeMockSource({
      key: "https://indexed.example/image.simg",
      bytes: badSif,
      etag: '"etag-bad"',
      digest: expectedDigest,
    });

    await assert.rejects(
      () => storage.save(build, badSource, new AbortController().signal, () => {}),
      /does not match|corrupt|digest|SHA-256/i,
    );

    const bdir = root.getSubdir(build)!;
    const rec = JSON.parse(bdir.readText("state.json")!);
    assert.equal(rec.complete, false);
    assert.equal(rec.etag, "", "integrity failure must clear etag");
    assert.equal(rec.resolvedUrl, undefined, "integrity failure must clear resolvedUrl");

    let sawFullDownload = false;
    const goodSource = makeMockSource({
      key: "https://indexed.example/image.simg",
      bytes: goodSif,
      etag: '"etag-bad"',
      digest: expectedDigest,
      onFetch: (range) => {
        if (!range) sawFullDownload = true;
      },
    });
    await storage.save(build, goodSource, new AbortController().signal, () => {});
    assert.equal(sawFullDownload, true);
    const saved = await storage.listSaved();
    assert.equal(saved[0]!.complete, true);
  });

  it("aborting during final metadata commit leaves phase 'unverified' and next save verifies with 0 bytes fetched", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250105";
    const sif = makeMinimalArm64Sif(96);
    const digest = sha256Digest(sif);

    const bdir = await root.getDirectoryHandle(build, { create: true });
    // 1st state.json write is initial partial record; 2nd is final complete:true commit.
    const finalWriteGate = bdir.gate("state.json", "write", 2);

    const ac = new AbortController();
    const source = makeMockSource({
      key: "https://indexed.example/image.simg",
      bytes: sif,
      etag: '"v1"',
      digest,
    });

    const savePromise = storage.save(build, source, ac.signal, () => {});
    await finalWriteGate.entered;
    ac.abort(new DOMException("Aborted", "AbortError"));
    finalWriteGate.release();

    await assert.rejects(() => savePromise, (err: unknown) => err instanceof DOMException && err.name === "AbortError");

    const afterCancel = await storage.listSaved();
    assert.equal(afterCancel.length, 1);
    assert.equal(afterCancel[0]!.complete, false);
    assert.equal(afterCancel[0]!.phase, "unverified");

    // Re-running save adopts with 0 network bytes fetched.
    let retryFetches = 0;
    const retrySource = makeMockSource({
      key: "https://indexed.example/image.simg",
      bytes: sif,
      etag: '"v1"',
      digest,
      onFetch: () => {
        retryFetches++;
      },
    });
    await storage.save(build, retrySource, new AbortController().signal, () => {});
    assert.equal(retryFetches, 0);
    const afterVerify = await storage.listSaved();
    assert.equal(afterVerify[0]!.complete, true);
    assert.equal(afterVerify[0]!.phase, "complete");
  });

  it("listSaved() accurately classifies all 5 SavedArchivePhase states", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const sif = makeMinimalArm64Sif(32);

    // 1. complete
    const d1 = await root.getDirectoryHandle("tool_1_20250101", { create: true });
    d1.seedFile("image.simg", sif);
    d1.seedFile("state.json", JSON.stringify({ url: "https://x/1", etag: '"e"', size: sif.byteLength, complete: true, enabled: false }));

    // 2. unverified
    const d2 = await root.getDirectoryHandle("tool_2_20250102", { create: true });
    d2.seedFile("image.simg", sif);
    d2.seedFile("state.json", JSON.stringify({ url: "https://x/2", resolvedUrl: "https://x/2", etag: '"e"', size: sif.byteLength, complete: false, enabled: false }));

    // 3. partial-resumable
    const d3 = await root.getDirectoryHandle("tool_3_20250103", { create: true });
    d3.seedFile("image.simg", sif.subarray(0, 500));
    d3.seedFile("state.json", JSON.stringify({ url: "https://x/3", resolvedUrl: "https://x/3", etag: '"e"', size: sif.byteLength, complete: false, enabled: false }));

    // 4. partial-restart (no strong etag)
    const d4 = await root.getDirectoryHandle("tool_4_20250104", { create: true });
    d4.seedFile("image.simg", sif.subarray(0, 500));
    d4.seedFile("state.json", JSON.stringify({ url: "https://x/4", etag: "", size: sif.byteLength, complete: false, enabled: false }));

    // 5. corrupt
    const d5 = await root.getDirectoryHandle("tool_5_20250105", { create: true });
    d5.seedFile("state.json", "{not-json");

    const listed = await storage.listSaved();
    const byBuild = new Map(listed.map((e) => [e.build, e]));
    assert.equal(byBuild.get("tool_1_20250101")?.phase, "complete");
    assert.equal(byBuild.get("tool_2_20250102")?.phase, "unverified");
    assert.equal(byBuild.get("tool_3_20250103")?.phase, "partial-resumable");
    assert.equal(byBuild.get("tool_4_20250104")?.phase, "partial-restart");
    assert.equal(byBuild.get("tool_5_20250105")?.phase, "corrupt");
  });

  it("ArchiveLibrary resets throttle after verifying, clears active before terminal emit, and relays over BroadcastChannel", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250106";

    const hold = deferred<void>();
    storage.save = (async (
      _b: string,
      _src: ArchiveSource,
      _signal: AbortSignal,
      progress: (n: number, total: number) => void,
    ) => {
      // Simulate entering verifying (done === total), then immediately falling back to downloading within 1ms!
      progress(1000, 1000);
      progress(100, 1000);
      await hold.promise;
      progress(1000, 1000);
      return new File([new Uint8Array(1000)], "image.simg");
    }) as unknown as ArchiveStorage["save"];

    const libA = new ArchiveLibrary(async () => storage);
    const libB = new ArchiveLibrary(async () => storage);
    const eventsA: ArchiveSaveProgress[] = [];
    const eventsB: ArchiveSaveProgress[] = [];
    let activeDuringComplete: boolean | undefined;

    const unsubA = libA.subscribe((ev) => {
      eventsA.push(ev);
      if (ev.state === "complete") {
        activeDuringComplete = libA.isSaving(build);
      }
    });
    const unsubB = libB.subscribe((ev) => {
      eventsB.push(ev);
    });

    try {
      const savePromise = libA.saveBuild(build, undefined, { mirror: "S3" });

      for (let i = 0; i < 40; i++) {
        if (eventsA.some((e) => e.state === "downloading" && e.done === 100) && libB.isSavingRemotely(build)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }

      const statesA = eventsA.map((e) => `${e.state}:${e.done}`);
      const verifyIdx = statesA.indexOf("verifying:1000");
      const fallbackDlIdx = statesA.indexOf("downloading:100");
      assert.ok(verifyIdx >= 0, `expected verifying event, got ${statesA.join(", ")}`);
      assert.ok(fallbackDlIdx > verifyIdx, `expected unthrottled downloading event after verifying, got ${statesA.join(", ")}`);

      assert.equal(libB.isSavingRemotely(build), true, "sibling ArchiveLibrary must observe remote save");
      assert.equal(libB.remoteProgress(build)?.remote, true);

      hold.resolve();
      await savePromise;

      for (let i = 0; i < 20; i++) {
        if (!libB.isSavingRemotely(build) && eventsB.some((e) => e.state === "complete")) break;
        await new Promise((r) => setTimeout(r, 10));
      }

      assert.equal(activeDuringComplete, false, "isSaving(build) must be false before terminal complete event fires");
      assert.equal(libB.isSavingRemotely(build), false, "sibling tab must clear remote state on terminal event");
      assert.ok(eventsB.some((e) => e.state === "complete" && e.remote === true));
    } finally {
      unsubA();
      unsubB();
      libA.dispose();
      libB.dispose();
    }
  });

  it("Round 2: real ArchiveSource primary 404 -> temporary-builds-new fallback resumes cleanly across sessions", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250107";
    const sif = makeMinimalArm64Sif(2048);
    const etag = '"fallback-strong"';
    const seenUrls: string[] = [];
    const seenRanges: Array<string | null> = [];

    const makeFetcher = (abortAfterFirstChunk: boolean): typeof fetch => {
      return (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const range = new Headers(init?.headers).get("Range");
        seenUrls.push(url);
        seenRanges.push(range);
        if (!url.includes("temporary-builds-new/")) {
          return new Response("not found", { status: 404 });
        }
        const headers = new Headers({ ETag: etag });
        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(range)!;
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), sif.byteLength - 1) : sif.byteLength - 1;
          const slice = sif.subarray(start, end + 1);
          headers.set("Content-Range", `bytes ${start}-${end}/${sif.byteLength}`);
          headers.set("Content-Length", String(slice.byteLength));
          return new Response(slice, { status: 206, headers });
        }
        headers.set("Content-Length", String(sif.byteLength));
        if (abortAfterFirstChunk) {
          const half = Math.floor(sif.byteLength / 2);
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(sif.subarray(0, half));
            },
          });
          return new Response(stream, { status: 200, headers });
        }
        return new Response(sif, { status: 200, headers });
      }) as unknown as typeof fetch;
    };

    // Session 1: primary 404 -> falls back to temporary-builds-new/, cancel mid-download after first chunk.
    const ac1 = new AbortController();
    const src1 = new ArchiveSource(build, "S3", makeFetcher(true));
    await assert.rejects(
      () =>
        storage.save(build, src1, ac1.signal, (n) => {
          if (n > 0) ac1.abort(new DOMException("Aborted", "AbortError"));
        }),
      (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    );

    const savedMid = await storage.listSaved();
    assert.equal(savedMid[0]?.phase, "partial-resumable");
    assert.ok(src1.resolvedUrl?.includes("temporary-builds-new/"));

    // Session 2: fresh ArchiveSource resumes from offset via temporary-builds-new/ and completes!
    seenRanges.length = 0;
    const src2 = new ArchiveSource(build, "S3", makeFetcher(false));
    await storage.save(build, src2, new AbortController().signal, () => {});
    assert.ok(
      seenRanges.some((r) => r && r.startsWith(`bytes=${Math.floor(sif.byteLength / 2)}-`)),
      `expected range resume from half offset, got ${JSON.stringify(seenRanges)}`,
    );
    assert.equal((await storage.listSaved())[0]?.complete, true);
  });

  it("Round 2: pinned RemoteArchive rejects gap reads from a different resolvedUrl even with matching ETag/size", async () => {
    const build = "niimath_1.0_arm64_20250108";
    const size = 600 * 1024;
    const bytesA = new Uint8Array(size).fill(0x41);
    const bytesB = new Uint8Array(size).fill(0x42);
    let call = 0;
    const fakeSource = {
      key: "https://s3.example/containers/a.simg",
      manifest: undefined,
      get resolvedUrl() {
        return call <= 1 ? "https://s3.example/containers/a.simg" : "https://s3.example/temporary-builds-new/a.simg";
      },
      async fetch(range: string | undefined) {
        call++;
        const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? "")!;
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), size - 1);
        const body = (call === 1 ? bytesA : bytesB).subarray(start, end + 1);
        const resolvedUrl =
          call === 1 ? "https://s3.example/containers/a.simg" : "https://s3.example/temporary-builds-new/a.simg";
        return {
          response: new Response(body, {
            status: 206,
            headers: {
              ETag: '"colliding-etag"',
              "Content-Range": `bytes ${start}-${end}/${size}`,
            },
          }),
          manifest: undefined,
          resolvedUrl,
        };
      },
    } as unknown as ArchiveSource;

    const pinned = await RemoteArchive.open(fakeSource, new AbortController().signal);
    assert.equal(pinned.resolvedUrl, "https://s3.example/containers/a.simg");

    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    await assert.rejects(
      () => storage.save(build, fakeSource, new AbortController().signal, () => {}, undefined, pinned),
      /different image or byte range/i,
    );
  });

  it("Round 3: legacy S3 partial without resolvedUrl restarts cleanly (no mixed bytes), and abort during truncate createWritable preserves prefix", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250109";
    const sif = makeMinimalArm64Sif(512);
    const half = 512;
    const url = "https://s3.example/containers/legacy.simg";

    const bdir = await root.getDirectoryHandle(build, { create: true });
    bdir.seedFile("image.simg", sif.subarray(0, half));
    // Pre-Wave-Z state.json with strong ETag and NO resolvedUrl: could have come from temporary-builds-new/.
    bdir.seedFile("state.json", JSON.stringify({ url, etag: '"legacy-etag"', size: sif.byteLength, complete: false, enabled: false }));

    const listed = await storage.listSaved();
    assert.equal(listed[0]?.phase, "partial-restart", "legacy unindexed S3 record without resolvedUrl must require clean restart");

    // 1. Abort while the truncate `createWritable()` is pending must abort the writer and preserve existing prefix!
    const ac = new AbortController();
    const truncateGate = bdir.gate("image.simg", "createWritable", 1);
    const fullRestartSource = {
      key: url,
      manifest: undefined,
      resolvedUrl: url,
      async fetch() {
        return {
          response: new Response(sif, {
            status: 200,
            headers: { ETag: '"new-etag"', "Content-Length": String(sif.byteLength) },
          }),
          manifest: undefined,
          resolvedUrl: url,
        };
      },
    } as unknown as ArchiveSource;

    const pAbort = storage.save(build, fullRestartSource, ac.signal, () => {});
    await truncateGate.entered;
    ac.abort(new DOMException("Aborted", "AbortError"));
    truncateGate.release();
    await assert.rejects(() => pAbort, (err: unknown) => err instanceof DOMException && err.name === "AbortError");
    assert.equal(bdir.readRaw("image.simg")?.byteLength, half, "abort during truncate createWritable must not erase existing prefix");
    assert.equal(bdir.stats.writerAborts.get("image.simg"), 1);

    // 2. Normal save on legacy unindexed record without resolvedUrl must restart cleanly from byte 0 (no range resume!).
    const seenRanges: Array<string | undefined> = [];
    const freshSource = makeMockSource({
      key: url,
      bytes: sif,
      etag: '"legacy-etag"',
      onFetch: (r) => seenRanges.push(r),
    });
    await storage.save(build, freshSource, new AbortController().signal, () => {});
    assert.deepEqual(seenRanges, [undefined], "legacy unindexed S3 partial without resolvedUrl must fetch from byte 0");
    assert.equal((await storage.listSaved())[0]?.complete, true);
  });

  it("Round 3: ArchiveLibrary.reconcileRemote() keeps live exclusive-lock saves alive past remoteStaleMs and evicts unheld locks", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250111";
    const hold = deferred<void>();
    storage.save = (async (_b: string, _src: ArchiveSource, _sig: AbortSignal, progress: (n: number, t: number) => void) => {
      progress(40, 100);
      await hold.promise;
      return new File([new Uint8Array(100)], "image.simg");
    }) as unknown as ArchiveStorage["save"];

    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    let lockHeld = true;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        locks: {
          async query() {
            return {
              held: lockHeld ? [{ name: `neurodesk-archive:${build}`, mode: "exclusive" }] : [],
              pending: [],
            };
          },
        },
      },
    });

    const libSender = new ArchiveLibrary(async () => storage, { remoteStaleMs: 80 });
    const libObserver = new ArchiveLibrary(async () => storage, { remoteStaleMs: 80 });
    const unsub = libObserver.subscribe(() => {});
    try {
      const p = libSender.saveBuild(build, undefined, { mirror: "S3" });
      for (let i = 0; i < 30 && !libObserver.isSavingRemotely(build); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(libObserver.isSavingRemotely(build), true);

      // Wait longer than remoteStaleMs (80ms) while exclusive lock is STILL held -> must stay alive!
      await new Promise((r) => setTimeout(r, 130));
      const changedWhileHeld = await libObserver.reconcileRemote(build);
      assert.equal(changedWhileHeld, false);
      assert.equal(libObserver.isSavingRemotely(build), true, "live exclusive lock must prevent false expiry");

      // Release exclusive lock (simulating crashed sender) -> reconcileRemote immediately clears remote state!
      lockHeld = false;
      const changedAfterDrop = await libObserver.reconcileRemote(build);
      assert.equal(changedAfterDrop, true);
      assert.equal(libObserver.isSavingRemotely(build), false, "unheld exclusive lock must evict orphaned remote save");

      hold.resolve();
      await p.catch(() => {});
    } finally {
      unsub();
      libSender.dispose();
      libObserver.dispose();
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it("Round 4: competing sender starting/error cannot clear a throttled live remote save while exclusive lock is held", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250112";
    const hold = deferred<void>();
    storage.save = (async (_b: string, _src: ArchiveSource, _sig: AbortSignal, progress: (n: number, t: number) => void) => {
      progress(40, 100);
      await hold.promise;
      return new File([new Uint8Array(100)], "image.simg");
    }) as unknown as ArchiveStorage["save"];

    const failingStorage = {
      save: async () => {
        throw new Error("Archive is currently mounted or being saved in another operation.");
      },
      listSaved: async () => [],
    } as unknown as ArchiveStorage;

    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    let lockHeld = true;
    let queryCount = 0;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        locks: {
          async query() {
            queryCount++;
            return {
              held: lockHeld ? [{ name: `neurodesk-archive:${build}`, mode: "exclusive" }] : [],
              pending: [],
            };
          },
        },
      },
    });

    const libOwner = new ArchiveLibrary(async () => storage, { remoteStaleMs: 40 });
    const libObserver = new ArchiveLibrary(async () => storage, { remoteStaleMs: 40 });
    const libCompetitor = new ArchiveLibrary(async () => failingStorage, { remoteStaleMs: 40 });
    const seenByObserver: Array<{ state: string; error?: string }> = [];
    const unsub = libObserver.subscribe((ev) => {
      if (ev.build === build) seenByObserver.push({ state: ev.state, error: ev.error });
    });

    try {
      const pOwner = libOwner.saveBuild(build, undefined, { mirror: "S3" });
      for (let i = 0; i < 30 && libObserver.remoteProgress(build)?.state !== "downloading"; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(libObserver.isSavingRemotely(build), true);
      assert.equal(libObserver.remoteProgress(build)?.done, 40);

      // Wait 55ms (> remoteStaleMs=40ms, < 100ms periodic sweep interval) so updatedAt is stale
      // while the exclusive lock is still held by libOwner.
      await new Promise((r) => setTimeout(r, 55));
      const queriesBefore = queryCount;

      // Competing tab attempts save -> broadcasts "starting" then lock-contention "error".
      await assert.rejects(() => libCompetitor.saveBuild(build, undefined, { mirror: "S3" }), /another operation/i);
      await new Promise((r) => setTimeout(r, 25));

      assert.ok(queryCount > queriesBefore, "lock ownership check must consult navigator.locks.query");
      assert.equal(libObserver.isSavingRemotely(build), true, "throttled live owner must survive competitor lock error");
      assert.equal(libObserver.remoteProgress(build)?.done, 40, "owner progress must not be clobbered by competitor");
      assert.equal(
        seenByObserver.some((e) => e.state === "error"),
        false,
        "observer must not emit competitor lock-contention error while original owner holds lock",
      );

      // Now verify the unheld-lock branch directly via a fresh observer whose periodic sweep
      // has not yet fired (< 100ms): competitor starting+error replaces and clears the dead record.
      lockHeld = false;
      const libDeadCheck = new ArchiveLibrary(async () => storage, { remoteStaleMs: 30 });
      const seenDeadCheck: string[] = [];
      const unsubDead = libDeadCheck.subscribe((ev) => {
        if (ev.build === build) seenDeadCheck.push(ev.state);
      });
      const bc = new BroadcastChannel("neurodesk-archive-progress-v1");
      try {
        bc.postMessage({
          v: 1,
          sender: "tab-crashed",
          opId: "op-crashed",
          event: { build, done: 50, total: 100, state: "downloading" },
        });
        for (let i = 0; i < 20 && !libDeadCheck.isSavingRemotely(build); i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(libDeadCheck.isSavingRemotely(build), true);
        // Wait 45ms (> remoteStaleMs=30ms, well before 100ms sweep interval).
        await new Promise((r) => setTimeout(r, 45));
        assert.equal(libDeadCheck.isSavingRemotely(build), true, "sweep should not have run yet");
        await assert.rejects(() => libCompetitor.saveBuild(build, undefined, { mirror: "S3" }), /another operation/i);
        for (let i = 0; i < 20 && libDeadCheck.isSavingRemotely(build); i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(libDeadCheck.isSavingRemotely(build), false, "dead remote save with unheld lock must be cleared");
        assert.ok(seenDeadCheck.includes("error"), `expected competitor error to clear dead record, got ${JSON.stringify(seenDeadCheck)}`);
      } finally {
        bc.close();
        unsubDead();
        libDeadCheck.dispose();
      }

      hold.resolve();
      await pOwner.catch(() => {});
    } finally {
      unsub();
      libOwner.dispose();
      libObserver.dispose();
      libCompetitor.dispose();
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it("Round 5: queued starting event from a third tab cannot resurrect a save that already completed", async () => {
    const build = "niimath_1.0_arm64_20250113";
    const lockQueryGate = deferred<{ held: Array<{ name: string; mode: string }>; pending: [] }>();
    let queryCalls = 0;
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        locks: {
          async query() {
            queryCalls++;
            if (queryCalls === 1) return lockQueryGate.promise;
            return { held: [], pending: [] };
          },
        },
      },
    });

    const libObserver = new ArchiveLibrary(undefined, { remoteStaleMs: 30 });
    const seenStates: string[] = [];
    const unsub = libObserver.subscribe((ev) => {
      if (ev.build === build) seenStates.push(ev.state);
    });
    const bc = new BroadcastChannel("neurodesk-archive-progress-v1");
    try {
      // 1. Tab A has an active downloading record that goes stale (> 30ms, before 100ms sweep).
      bc.postMessage({
        v: 1,
        sender: "tab-a",
        opId: "op-a",
        event: { build, done: 10, total: 100, state: "downloading" },
      });
      for (let i = 0; i < 20 && !libObserver.isSavingRemotely(build); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(libObserver.isSavingRemotely(build), true);
      await new Promise((r) => setTimeout(r, 45));

      // 2. Tab B broadcasts "starting" -> triggers deferred navigator.locks.query() (stays pending).
      bc.postMessage({
        v: 1,
        sender: "tab-b",
        opId: "op-b",
        event: { build, done: 0, total: 0, state: "starting" },
      });
      for (let i = 0; i < 20 && queryCalls === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(queryCalls, 1, "Tab B starting must have entered deferred locks.query()");

      // 3. While Tab B's lock query is pending, Tab C broadcasts starting (queued!), then
      // downloading + complete (authoritative, run immediately!).
      bc.postMessage({
        v: 1,
        sender: "tab-c",
        opId: "op-c",
        event: { build, done: 0, total: 0, state: "starting" },
      });
      bc.postMessage({
        v: 1,
        sender: "tab-c",
        opId: "op-c",
        event: { build, done: 50, total: 100, state: "downloading" },
      });
      bc.postMessage({
        v: 1,
        sender: "tab-c",
        opId: "op-c",
        event: { build, done: 100, total: 100, state: "complete" },
      });
      for (let i = 0; i < 20 && !seenStates.includes("complete"); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(libObserver.isSavingRemotely(build), false, "save should be cleared after Tab C complete");

      // 4. Now resolve Tab B's deferred lock query and let the conflict queue drain.
      lockQueryGate.resolve({ held: [], pending: [] });
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(
        libObserver.isSavingRemotely(build),
        false,
        "queued Tab C starting event must NOT resurrect an already-completed save",
      );
      assert.equal(libObserver.remoteProgress(build), undefined);
    } finally {
      lockQueryGate.resolve({ held: [], pending: [] });
      bc.close();
      unsub();
      libObserver.dispose();
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it("Round 6: queued starting + cancelled from a third tab finishes each lock check FIFO and leaves no phantom save", async () => {
    const build = "niimath_1.0_arm64_20250114";
    const lockQueryGate = deferred<{ held: Array<{ name: string; mode: string }>; pending: [] }>();
    let queryCalls = 0;
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        locks: {
          async query() {
            queryCalls++;
            if (queryCalls === 1) return lockQueryGate.promise;
            return { held: [], pending: [] };
          },
        },
      },
    });

    const libObserver = new ArchiveLibrary(undefined, { remoteStaleMs: 25 });
    // Disable periodic sweep reconciliation so only Tab C's own queued cancellation
    // (never the 100ms stale sweep) can clear Tab C's installed remote save record.
    let sweepCalls = 0;
    libObserver.reconcileRemote = async () => {
      sweepCalls++;
      return false;
    };
    const seenStates: string[] = [];
    const unsub = libObserver.subscribe((ev) => {
      if (ev.build === build) seenStates.push(ev.state);
    });
    const bc = new BroadcastChannel("neurodesk-archive-progress-v1");
    try {
      // 1. Tab A publishes progress that goes stale.
      bc.postMessage({
        v: 1,
        sender: "tab-a",
        opId: "op-a",
        event: { build, done: 10, total: 100, state: "downloading" },
      });
      for (let i = 0; i < 20 && !libObserver.isSavingRemotely(build); i++) {
        await new Promise((r) => setTimeout(r, 3));
      }
      await new Promise((r) => setTimeout(r, 30));

      // 2. Tab B sends "starting" -> enters deferred locks.query().
      bc.postMessage({
        v: 1,
        sender: "tab-b",
        opId: "op-b",
        event: { build, done: 0, total: 0, state: "starting" },
      });
      for (let i = 0; i < 20 && queryCalls === 0; i++) {
        await new Promise((r) => setTimeout(r, 3));
      }
      assert.equal(queryCalls, 1);

      // 3. While Tab B's lock query is pending, Tab A publishes newer progress (epoch -> 1)
      // that then goes stale, and Tab C queues "starting" followed by "cancelled".
      bc.postMessage({
        v: 1,
        sender: "tab-a",
        opId: "op-a",
        event: { build, done: 20, total: 100, state: "downloading" },
      });
      for (let i = 0; i < 20 && libObserver.remoteProgress(build)?.done !== 20; i++) {
        await new Promise((r) => setTimeout(r, 3));
      }
      await new Promise((r) => setTimeout(r, 30));

      bc.postMessage({
        v: 1,
        sender: "tab-c",
        opId: "op-c",
        event: { build, done: 0, total: 0, state: "starting" },
      });
      bc.postMessage({
        v: 1,
        sender: "tab-c",
        opId: "op-c",
        event: { build, done: 0, total: 0, state: "cancelled" },
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(queryCalls, 1, "no extra lock query should run before releasing lockQueryGate");
      assert.equal(libObserver.remoteProgress(build)?.done, 20, "Tab A record must still be in map");

      // 4. Release Tab B's deferred query -> queue drains FIFO: B dropped (stale epoch),
      // C's starting runs lock check (query #2) and installs C, then C's cancelled sees
      // sameOwner=C (no query #3) and clears it directly!
      lockQueryGate.resolve({ held: [], pending: [] });
      for (let i = 0; i < 20 && libObserver.isSavingRemotely(build); i++) {
        await new Promise((r) => setTimeout(r, 3));
      }

      assert.equal(
        libObserver.isSavingRemotely(build),
        false,
        "C's queued cancellation must clear C's queued starting instead of leaving a phantom save",
      );
      assert.equal(libObserver.remoteProgress(build), undefined);
      assert.equal(
        queryCalls,
        2,
        `only Tab B and Tab C starting should query locks (sweepCalls=${sweepCalls})`,
      );
      assert.deepEqual(
        seenStates,
        ["downloading", "downloading", "starting", "cancelled"],
        `expected exact state sequence, got ${JSON.stringify(seenStates)}`,
      );
    } finally {
      lockQueryGate.resolve({ held: [], pending: [] });
      bc.close();
      unsub();
      libObserver.dispose();
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it("Round 2: ArchiveLibrary protects replacement saves in finally, isolates competing sender errors, and expires stale remote saves", async () => {
    const root = new MemDir("archives");
    const storage = new ArchiveStorage(root.asDirectoryHandle());
    const build = "niimath_1.0_arm64_20250110";

    const hold1 = deferred<void>();
    const hold2 = deferred<void>();
    let saveCalls = 0;
    storage.save = (async (_b: string, _src: ArchiveSource, _sig: AbortSignal, progress: (n: number, t: number) => void) => {
      saveCalls++;
      const callNum = saveCalls;
      progress(10, 100);
      if (callNum === 1) await hold1.promise;
      else await hold2.promise;
      progress(100, 100);
      return new File([new Uint8Array(100)], "image.simg");
    }) as unknown as ArchiveStorage["save"];

    const libA = new ArchiveLibrary(async () => storage, { remoteStaleMs: 120 });
    const libB = new ArchiveLibrary(async () => storage, { remoteStaleMs: 120 });
    const libC = new ArchiveLibrary(
      async () =>
        ({
          save: async () => {
            throw new Error("Archive is currently mounted or being saved in another operation.");
          },
          listSaved: async () => [],
        }) as unknown as ArchiveStorage,
      { remoteStaleMs: 120 },
    );

    let replacementPromise: Promise<{ build: string; size: number }> | undefined;
    const unsubA = libA.subscribe((ev) => {
      if (!ev.remote && ev.state === "complete" && !replacementPromise) {
        // Synchronously start a replacement save inside the completion listener!
        replacementPromise = libA.saveBuild(build, undefined, { mirror: "S3" });
      }
    });
    const unsubB = libB.subscribe(() => {});

    try {
      const p1 = libA.saveBuild(build, undefined, { mirror: "S3" });
      for (let i = 0; i < 30 && !libB.isSavingRemotely(build); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(libB.isSavingRemotely(build), true);

      // Competing sender libC fails immediately with lock error -> must NOT clear libB's remote state for libA!
      await assert.rejects(() => libC.saveBuild(build, undefined, { mirror: "S3" }), /another operation/i);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(libB.isSavingRemotely(build), true, "competing sender error must not clear owner's remote save");

      // Finish p1 -> triggers synchronous replacement save in listener; p1's finally must NOT delete replacement!
      hold1.resolve();
      await p1;
      assert.ok(replacementPromise, "completion listener should have started replacement save");
      assert.equal(libA.isSaving(build), true, "replacement save must stay registered in active map");
      assert.equal(libA.cancelSave(build), true, "cancelSave must still find replacement controller");
      hold2.resolve();
      await assert.rejects(() => replacementPromise!, /cancelled|Aborted/i);

      // Simulate orphaned remote entry by disposing sender mid-save -> observer expires it after remoteStaleMs.
      const libDead = new ArchiveLibrary(async () => storage, { remoteStaleMs: 120 });
      const holdDead = deferred<void>();
      storage.save = (async (_b: string, _src: ArchiveSource, _sig: AbortSignal, progress: (n: number, t: number) => void) => {
        progress(50, 100);
        await holdDead.promise;
        return new File([new Uint8Array(100)], "image.simg");
      }) as unknown as ArchiveStorage["save"];

      const pDead = libDead.saveBuild(build, undefined, { mirror: "S3" });
      for (let i = 0; i < 30 && !libB.isSavingRemotely(build); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(libB.isSavingRemotely(build), true);
      libDead.dispose(); // Crash/close sender without terminal broadcast!
      for (let i = 0; i < 40 && libB.isSavingRemotely(build); i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(libB.isSavingRemotely(build), false, "orphaned remote save must expire automatically");
      holdDead.resolve();
      await pDead.catch(() => {});
    } finally {
      unsubA();
      unsubB();
      libA.dispose();
      libB.dispose();
      libC.dispose();
    }
  });
});
