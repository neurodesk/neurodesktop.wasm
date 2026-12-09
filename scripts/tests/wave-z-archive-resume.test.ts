import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { ArchiveLibrary, type ArchiveSaveProgress } from "../../src/archives/library.ts";
import type { ArchiveSource } from "../../src/archives/source.ts";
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
    assert.deepEqual(progressEvents, [[sif.byteLength, sif.byteLength]]);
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
});
