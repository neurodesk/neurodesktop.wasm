import assert from "node:assert/strict";
import test from "node:test";
import type { KernelHandle, Mount } from "unkernel";
import {
  DESKTOP_IMAGE_STAMP_OFFSET,
  desktopImageUrl,
  hasDesktopImageStamp,
  parseDesktopLayout,
} from "../../src/desktop-layout.ts";
import {
  isHashPinnedImageUrl,
  isStrongEtag,
  parseContentRange,
  RangeFileFs,
  X_IMAGE_FILENAME,
} from "../../src/container/range-file.ts";
import { resolveXImage, XServer } from "../../src/container/xserver.ts";
import { countingFetch, type TrafficStats } from "../../src/container/traffic.ts";
import { guiApps, parseArgv } from "../../src/app/gui-apps.ts";
import { createWindowPoller } from "../../src/app/display-tab.ts";

const VALID_ID = "a".repeat(64);
const OTHER_ID = "b".repeat(64);

function makeStampedImage(size: number, imageId = VALID_ID): Uint8Array {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) buf[i] = i & 0xff;
  const stamp = new TextEncoder().encode(`NDIMG1:${imageId}\n`);
  buf.set(stamp, DESKTOP_IMAGE_STAMP_OFFSET);
  return buf;
}

function rangeResponse(
  image: Uint8Array,
  start: number,
  end: number,
  extraHeaders: Record<string, string> = {},
): Response {
  const slice = image.slice(start, end + 1);
  return new Response(slice, {
    status: 206,
    headers: {
      "content-type": "application/octet-stream",
      "content-range": `bytes ${start}-${end}/${image.byteLength}`,
      "content-length": String(slice.byteLength),
      ...extraHeaders,
    },
  });
}

test("desktop-layout: parses v1/v2 manifests, resolves URLs, and verifies NDIMG1 stamp", () => {
  const v2 = parseDesktopLayout({
    version: 2,
    imageId: VALID_ID,
    size: 215_867_392,
    bytes: 24_100_864,
    pack: `desktop-${"c".repeat(64)}.boot`,
  });
  assert.ok(v2);
  assert.equal(v2.version, 2);
  assert.equal(v2.size, 215_867_392);
  assert.equal(v2.bytes, 24_100_864);
  assert.equal(
    desktopImageUrl("https://example.org/app/images/", v2),
    `https://example.org/app/images/neurodesktop-${VALID_ID}.erofs`,
  );

  const v1 = parseDesktopLayout({ version: 1, imageId: VALID_ID, size: 4096 });
  assert.ok(v1);
  assert.equal(
    desktopImageUrl("https://example.org/app/images", v1),
    `https://example.org/app/images/neurodesktop.erofs?image=${VALID_ID}`,
  );

  assert.equal(parseDesktopLayout({ version: 3, imageId: VALID_ID }), undefined);
  assert.equal(parseDesktopLayout({ version: 2, imageId: "not-hex" }), undefined);

  const stamped = makeStampedImage(1024, VALID_ID);
  assert.equal(hasDesktopImageStamp(stamped, VALID_ID), true);
  assert.equal(hasDesktopImageStamp(stamped, OTHER_ID), false);
  assert.equal(hasDesktopImageStamp(stamped.subarray(0, 300), VALID_ID), false);
});

test("RangeFileFs: validates 206, Content-Range, If-Range, bounded reads, retries, and safe eviction", async () => {
  assert.deepEqual(parseContentRange("bytes 0-99/1000"), { start: 0, end: 99, total: 1000 });
  assert.equal(parseContentRange("bytes 100-99/1000"), undefined);
  assert.equal(parseContentRange("bytes 0-1000/1000"), undefined);
  assert.equal(isStrongEtag('"abc123"'), true);
  assert.equal(isStrongEtag('W/"abc123"'), false);

  const image = makeStampedImage(2048, VALID_ID);
  const seenHeaders: Array<Record<string, string>> = [];
  let failChunk1Once = true;

  const mockFetch: typeof fetch = async (_input, init) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    seenHeaders.push({ ...hdrs });
    const match = /^bytes=(\d+)-(\d+)$/.exec(hdrs.range ?? "");
    assert.ok(match, `expected Range header, got ${hdrs.range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start === 1024 && failChunk1Once) {
      failChunk1Once = false;
      return new Response("temporary outage", { status: 503 });
    }
    return rangeResponse(image, start, end);
  };

  const fs = new RangeFileFs({
    url: "https://example.org/images/neurodesktop.erofs",
    size: image.byteLength,
    fetch: mockFetch,
    etag: '"strong-v1"',
    expectedImageId: VALID_ID,
    chunkSize: 1024,
    retryDelaysMs: [1, 1],
  });

  // Read across chunk boundary 0 -> 1.
  const out = await fs.read(900, 300);
  assert.deepEqual(out, image.subarray(900, 1200));
  assert.equal(fs.bytes, 2048);
  assert.equal(seenHeaders[0]["if-range"], '"strong-v1"');

  // Verify Fs interface.
  assert.equal(fs.getattr("/").type, "dir");
  assert.equal(fs.getattr(`/${X_IMAGE_FILENAME}`).size, 2048);
  assert.deepEqual(fs.readdir(), [{ name: X_IMAGE_FILENAME, type: "file" }]);

  // Rejects HTTP 200 on partial range AND cancels response body.
  let cancelled200 = false;
  const fs200 = new RangeFileFs({
    url: "https://example.org/images/neurodesktop.erofs",
    size: 2048,
    chunkSize: 1024,
    retryDelaysMs: [1],
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(2048));
          },
          cancel() {
            cancelled200 = true;
          },
        }),
        { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "2048" } },
      ),
  });
  await assert.rejects(() => fs200.read(0, 16), /HTTP 200 instead of 206/);
  assert.equal(cancelled200, true);

  // Rejects mismatched Content-Range total.
  const fsBadRange = new RangeFileFs({
    url: "https://example.org/images/neurodesktop.erofs",
    size: 2048,
    chunkSize: 1024,
    retryDelaysMs: [1],
    fetch: async () =>
      new Response(new Uint8Array(1024), {
        status: 206,
        headers: { "content-range": "bytes 0-1023/4096" },
      }),
  });
  await assert.rejects(() => fsBadRange.read(0, 16), /Mismatched Content-Range/);

  // Rejects HTML response.
  const fsHtml = new RangeFileFs({
    url: "https://example.org/images/neurodesktop.erofs",
    size: 2048,
    chunkSize: 1024,
    retryDelaysMs: [1],
    fetch: async () =>
      new Response(new Uint8Array(1024), {
        status: 206,
        headers: { "content-type": "text/html; charset=utf-8", "content-range": "bytes 0-1023/2048" },
      }),
  });
  await assert.rejects(() => fsHtml.read(0, 16), /HTML response/);

  // Rejects wrong NDIMG1 stamp on chunk 0.
  const fsBadStamp = new RangeFileFs({
    url: "https://example.org/images/neurodesktop.erofs",
    size: 2048,
    chunkSize: 1024,
    expectedImageId: OTHER_ID,
    retryDelaysMs: [1],
    fetch: async () => rangeResponse(image, 0, 1023),
  });
  await assert.rejects(() => fsBadStamp.read(0, 16), /identity stamp mismatch/);

  // Bounded streaming read rejects and cancels overflowing body.
  let overflowCancelled = false;
  const fsOverflow = new RangeFileFs({
    url: "https://example.org/images/neurodesktop.erofs",
    size: 2048,
    chunkSize: 1024,
    retryDelaysMs: [1],
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(600));
            controller.enqueue(new Uint8Array(600));
          },
          cancel() {
            overflowCancelled = true;
          },
        }),
        { status: 206, headers: { "content-range": "bytes 0-1023/2048" } },
      ),
  });
  await assert.rejects(() => fsOverflow.read(0, 16), /exceeded expected range length/);
  assert.equal(overflowCancelled, true);
});

test("resolveXImage: supports v2 manifest, v1 manifest, and local dev fallback", async () => {
  const image = makeStampedImage(4096, VALID_ID);

  // Version 2 published manifest (uses `size`, NOT `bytes` boot-pack length).
  const v2Resolved = await resolveXImage(
    ["https://pages.example/app/images/"],
    async (input, init) => {
      const url = String(input);
      if (url.endsWith("/desktop-boot.json")) {
        return new Response(
          JSON.stringify({ version: 2, imageId: VALID_ID, size: 4096, bytes: 512 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `https://pages.example/app/images/neurodesktop-${VALID_ID}.erofs`) {
        assert.equal((init?.headers as Record<string, string>)?.range, "bytes=0-327");
        return rangeResponse(image, 0, 327, { etag: '"v2-etag"' });
      }
      return new Response("not found", { status: 404 });
    },
  );
  assert.equal(v2Resolved.url, `https://pages.example/app/images/neurodesktop-${VALID_ID}.erofs`);
  assert.equal(v2Resolved.size, 4096);
  assert.equal(v2Resolved.etag, '"v2-etag"');
  assert.equal(v2Resolved.imageId, VALID_ID);

  // Version 1 local manifest.
  const v1Resolved = await resolveXImage(
    ["https://local.example/images/"],
    async (input) => {
      const url = String(input);
      if (url.endsWith("/desktop-boot.json")) {
        return new Response(JSON.stringify({ version: 1, imageId: VALID_ID, size: 4096 }), { status: 200 });
      }
      if (url === `https://local.example/images/neurodesktop.erofs?image=${VALID_ID}`) {
        return rangeResponse(image, 0, 327);
      }
      return new Response("not found", { status: 404 });
    },
  );
  assert.equal(v1Resolved.url, `https://local.example/images/neurodesktop.erofs?image=${VALID_ID}`);
  assert.equal(v1Resolved.size, 4096);

  // Local dev fallback when desktop-boot.json is 404 (and rejects SPA HTML on first source).
  const fallbackResolved = await resolveXImage(
    ["https://spa.example/images/", "https://dev.example/images/"],
    async (input) => {
      const url = String(input);
      if (url.includes("spa.example")) {
        return new Response("<html>404</html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (url.endsWith("/desktop-boot.json")) {
        return new Response("missing", { status: 404 });
      }
      if (url === "https://dev.example/images/neurodesktop.erofs") {
        return rangeResponse(image, 0, 0, { etag: '"dev-etag"' });
      }
      return new Response("missing", { status: 404 });
    },
  );
  assert.equal(fallbackResolved.url, "https://dev.example/images/neurodesktop.erofs");
  assert.equal(fallbackResolved.size, 4096);
  assert.equal(fallbackResolved.etag, '"dev-etag"');
  assert.equal(fallbackResolved.imageId, undefined);
});

test("XServer: state machine, teardown on failure + clean retry, and dispose()", async () => {
  const image = makeStampedImage(4096, VALID_ID);
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/desktop-boot.json")) {
      return new Response(JSON.stringify({ version: 2, imageId: VALID_ID, size: 4096 }), { status: 200 });
    }
    return rangeResponse(image, 0, 327);
  };

  let mountCount = 0;
  let unmountCount = 0;
  let bootAttempts = 0;
  let teardownCount = 0;
  let capturedWindowSignal: AbortSignal | undefined;

  const fakeVm = {
    async mount(path: string): Promise<Mount> {
      mountCount++;
      let isMounted = true;
      return {
        path,
        get mounted() {
          return isMounted;
        },
        stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
        async unmount() {
          if (isMounted) {
            isMounted = false;
            unmountCount++;
          }
        },
      };
    },
    async exec(cmd: string, args: string[], opts?: { signal?: AbortSignal }) {
      const script = args[1] ?? "";
      if (cmd === "/bin/sh" && script.includes("openbox.pid") && script.includes("umount")) {
        teardownCount++;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === "/bin/sh" && script.includes("neurodesk-kms.conf")) {
        bootAttempts++;
        if (bootAttempts === 1) {
          return { exitCode: 1, stdout: "", stderr: "Xorg simulated crash" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === "chroot" && args.some((a) => a.includes("_NET_CLIENT_LIST"))) {
        capturedWindowSignal = opts?.signal;
        return { exitCode: 0, stdout: "0x100\tFSLeyes\n0x200\tMRIcroGL\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as KernelHandle;

  const x = new XServer(fakeVm, { images: ["https://pages.example/images/"], fetch: mockFetch });
  assert.equal(x.state, "idle");
  assert.equal(x.running, false);

  // First boot fails -> cleans up mount & returns to idle.
  await assert.rejects(() => x.start(), /Xorg simulated crash/);
  assert.equal(x.state, "idle");
  assert.equal(mountCount, 1);
  assert.equal(unmountCount, 1);
  assert.ok(teardownCount >= 2);

  // Concurrent retries single-flight and succeed cleanly.
  await Promise.all([x.start(), x.start()]);
  assert.equal(x.state, "running");
  assert.equal(x.running, true);
  assert.equal(bootAttempts, 2);
  assert.equal(mountCount, 2);

  // windows() forwards AbortSignal and parses tab-separated output.
  const winCtrl = new AbortController();
  const wins = await x.windows(winCtrl.signal);
  assert.deepEqual(wins, [
    { id: "0x100", title: "FSLeyes" },
    { id: "0x200", title: "MRIcroGL" },
  ]);
  assert.ok(capturedWindowSignal);

  // dispose() transitions permanently to stopped and releases mount.
  await x.dispose();
  assert.equal(x.state, "stopped");
  assert.equal(x.running, false);
  assert.equal(unmountCount, 2);
  await assert.rejects(() => x.start(), /stopped/);
});

test("guiApps and parseArgv handle apps.json entries and quoted/special arguments safely", () => {
  const apps = {
    fsl_arm64: {
      apps: {
        "fsleyesGUI-fsl_arm64 6.0.7.24": { exec: "fsleyes", version: "20250101" },
        "betGUI-fsl_arm64 6.0.7.24": { exec: "Bet", version: "20250101" },
        "oldGUI-fsl_arm64 6.0.5": { exec: "fsleyes", version: "20230101" },
        "noexec-fsl_arm64 6.0.7.24": { version: "20250101" },
      },
    },
    itksnap_arm64: {
      apps: {
        "ITK-SNAP-itksnap_arm64 4.0.2": { exec: "itksnap", version: "20240505" },
      },
    },
  };

  assert.deepEqual(guiApps(apps, "fsl", "fsl_arm64_6.0.7.24_20250101"), [
    { label: "fsleyes", exec: "fsleyes" },
    { label: "bet", exec: "Bet" },
  ]);
  assert.deepEqual(guiApps(apps, "itksnap", "itksnap_4.0.2_arm64_20240505"), [
    { label: "ITK-SNAP", exec: "itksnap" },
  ]);

  assert.deepEqual(parseArgv('mni152.nii.gz "sub 01/T1w.nii.gz" \'-cm $(id)\' a\\ b'), [
    "mni152.nii.gz",
    "sub 01/T1w.nii.gz",
    "-cm $(id)",
    "a b",
  ]);
  assert.throws(() => parseArgv('"unterminated'), /Unterminated double quote/);
  assert.throws(() => parseArgv("'unterminated"), /Unterminated single quote/);
});

test("createWindowPoller cancels in-flight polls and stops scheduling on hide or dispose", async () => {
  let pollCalls = 0;
  let abortedSignals = 0;
  let resolveSlowPoll: ((wins: Array<{ id: string; title: string }>) => void) | undefined;
  const changes: Array<Array<{ id: string; title: string }>> = [];

  const poller = createWindowPoller({
    intervalMs: 10,
    isRunning: () => true,
    isDocumentHidden: () => false,
    pollWindows: (signal) => {
      pollCalls++;
      signal.addEventListener("abort", () => {
        abortedSignals++;
      });
      if (pollCalls === 1) {
        return new Promise((resolve) => {
          resolveSlowPoll = resolve;
        });
      }
      return Promise.resolve([{ id: "0x1", title: "App" }]);
    },
    onChange: (wins) => {
      changes.push(wins);
    },
  });

  // First poll is in-flight; hide before it resolves -> aborts signal & drops late result.
  assert.equal(pollCalls, 1);
  poller.setVisible(false);
  assert.equal(abortedSignals, 1);
  resolveSlowPoll?.([{ id: "0xstale", title: "Stale" }]);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(changes.length, 0);
  assert.equal(pollCalls, 1);

  // Resume visibility -> immediately polls once and emits change.
  poller.setVisible(true);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], [{ id: "0x1", title: "App" }]);

  // Dispose -> no further polls after waiting > 3 intervals.
  poller.dispose();
  const callsAtDispose = pollCalls;
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(pollCalls, callsAtDispose);
});

test("PR #6 review hardening: close() aborts reads, 200-to-Range skips to fallback, 404 drains traffic, busy unmount retries, background poller fires", async () => {
  const image = makeStampedImage(4096, VALID_ID);

  // 1. RangeFileFs.close() aborts in-flight fetch/stream and never increments bytes afterward.
  let fetchAborted = false;
  let streamCancelled = false;
  let pushLateChunk: (() => void) | undefined;
  const fsClose = new RangeFileFs({
    url: "https://example.org/images/neurodesktop.erofs",
    size: 2048,
    chunkSize: 1024,
    retryDelaysMs: [1],
    fetch: async (_url, init) => {
      init?.signal?.addEventListener("abort", () => {
        fetchAborted = true;
      });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(256));
            pushLateChunk = () => {
              try {
                controller.enqueue(new Uint8Array(768));
                controller.close();
              } catch {}
            };
          },
          cancel() {
            streamCancelled = true;
          },
        }),
        { status: 206, headers: { "content-range": "bytes 0-1023/2048" } },
      );
    },
  });
  const pendingRead = fsClose.read(0, 512);
  await new Promise((r) => setTimeout(r, 10));
  fsClose.close();
  pushLateChunk?.();
  await assert.rejects(() => pendingRead);
  assert.equal(fetchAborted, true);
  assert.equal(streamCancelled, true);
  assert.equal(fsClose.bytes, 0);

  // 2. Local server returning GET 200 to Range (even with HEAD 200) is rejected so fallback wins,
  //    AND countingFetch reports active === 0 after 404 manifests.
  let lastStats: TrafficStats = { requests: 0, active: 0, bytes: 0 };
  const tracked = countingFetch((s) => {
    lastStats = s;
  }, async (input, init) => {
    const url = String(input);
    if (url.includes("broken-local.example")) {
      if (url.endsWith("/desktop-boot.json")) {
        return new Response("missing manifest body", { status: 404 });
      }
      if (init?.method === "HEAD") {
        return new Response(null, { status: 200, headers: { "content-length": "4096" } });
      }
      // Server ignores Range header and returns full 200 body.
      return new Response(new Uint8Array(image), { status: 200, headers: { "content-length": "4096" } });
    }
    if (url.includes("fallback.example")) {
      if (url.endsWith("/desktop-boot.json")) {
        return new Response(JSON.stringify({ version: 2, imageId: VALID_ID, size: 4096 }), { status: 200 });
      }
      if (url === `https://fallback.example/images/neurodesktop-${VALID_ID}.erofs`) {
        return rangeResponse(image, 0, 327);
      }
    }
    return new Response("not found", { status: 404 });
  });

  const resolved = await resolveXImage(
    ["https://broken-local.example/images/", "https://fallback.example/images/"],
    tracked,
  );
  assert.equal(resolved.url, `https://fallback.example/images/neurodesktop-${VALID_ID}.erofs`);
  assert.equal(lastStats.active, 0, `countingFetch left active=${lastStats.active} after 404/200 probes`);

  // 3. XServer teardown retries busy SDK mount.unmount() without discarding the handle.
  let unmountAttempts = 0;
  let mountBusy = true;
  const mountsMap = new Map<string, Mount>();
  const busyVm = {
    mounts: mountsMap,
    async mount(path: string): Promise<Mount> {
      mountBusy = true;
      const handle: Mount = {
        path,
        get mounted() {
          return mountBusy;
        },
        stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
        async unmount() {
          unmountAttempts++;
          if (unmountAttempts === 1) {
            throw new Error("unmount /run/neurodesk-x/image: Resource busy");
          }
          mountBusy = false;
          mountsMap.delete(path);
        },
      };
      mountsMap.set(path, handle);
      return handle;
    },
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as KernelHandle;

  const xBusy = new XServer(busyVm, {
    images: ["https://fallback.example/images/"],
    fetch: tracked,
  });
  await xBusy.start();
  assert.equal(mountsMap.size, 1);
  await xBusy.dispose();
  assert.equal(unmountAttempts, 2);
  assert.equal(mountBusy, false);
  assert.equal(mountsMap.size, 0);

  // 4. createWindowPoller polls at slower backgroundIntervalMs when tab is backgrounded,
  //    enabling open-window toast notifications while pausing completely when doc is hidden.
  let bgPolls = 0;
  let docHidden = false;
  const bgEvents: Array<Array<{ id: string; title: string }>> = [];
  const bgPoller = createWindowPoller({
    intervalMs: 1000,
    backgroundIntervalMs: 15,
    isRunning: () => true,
    isDocumentHidden: () => docHidden,
    pollWindows: async () => {
      bgPolls++;
      return bgPolls >= 2 ? [{ id: "0x9", title: "FSLeyes" }] : [];
    },
    onChange: (wins) => bgEvents.push(wins),
  });
  bgPoller.setMode("background");
  await new Promise((r) => setTimeout(r, 45));
  assert.ok(bgPolls >= 2, `Expected background polls >= 2, got ${bgPolls}`);
  assert.deepEqual(bgEvents.at(-1), [{ id: "0x9", title: "FSLeyes" }]);

  docHidden = true;
  bgPoller.setMode("paused");
  const pollsWhenPaused = bgPolls;
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(bgPolls, pollsWhenPaused);
  bgPoller.dispose();

  // 5. Same-origin 206 without Content-Range (even with HEAD 200) is rejected by probe so fallback wins.
  const noRangeFallback = await resolveXImage(
    ["https://no-content-range.example/images/", "https://fallback.example/images/"],
    async (input, init) => {
      const url = String(input);
      if (url.includes("no-content-range.example")) {
        if (url.endsWith("/desktop-boot.json")) return new Response("missing", { status: 404 });
        if (init?.method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": "4096" } });
        return new Response(new Uint8Array([0]), { status: 206 }); // missing Content-Range!
      }
      if (url.endsWith("/desktop-boot.json")) {
        return new Response(JSON.stringify({ version: 2, imageId: VALID_ID, size: 4096 }), { status: 200 });
      }
      return rangeResponse(image, 0, 327);
    },
  );
  assert.equal(noRangeFallback.url, `https://fallback.example/images/neurodesktop-${VALID_ID}.erofs`);

  // 6. Cached RangeFileFs reads reject when closed mid-read or when caller signal is already aborted.
  const abortCtrl = new AbortController();
  const fsCached = new RangeFileFs({
    url: "https://example.org/images/neurodesktop.erofs",
    size: 2048,
    chunkSize: 1024,
    signal: abortCtrl.signal,
    fetch: async () => rangeResponse(image.subarray(0, 2048), 0, 1023),
  });
  await fsCached.read(0, 16); // warm cache
  const midRead = fsCached.read(0, 16);
  fsCached.close();
  await assert.rejects(() => midRead, /closed|AbortError/i);

  const fsAborted = new RangeFileFs({
    url: "https://example.org/images/neurodesktop.erofs",
    size: 2048,
    chunkSize: 1024,
    signal: abortCtrl.signal,
    fetch: async () => rangeResponse(image.subarray(0, 2048), 0, 1023),
  });
  await fsAborted.read(0, 16); // warm cache
  abortCtrl.abort();
  await assert.rejects(() => fsAborted.read(0, 16));

  // 7. parseArgv matches Python shlex.split(posix=True) inside double quotes (`\"` and `\\` only).
  assert.deepEqual(parseArgv('app "a\\$b" "a\\"b" "a\\\\b" "a\\`b"'), [
    "app",
    "a\\$b",
    'a"b',
    "a\\b",
    "a\\`b",
  ]);
});

test("RangeFileFs: retries transient HTTP 200 and drops If-Range on hash-pinned URL ETag drift", async () => {
  const image = makeStampedImage(2048, VALID_ID);
  const hashPinnedUrl = `https://pages.example/images/neurodesktop-${VALID_ID}.erofs`;
  const mutableUrl = "https://pages.example/images/neurodesktop.erofs";

  assert.equal(isHashPinnedImageUrl(hashPinnedUrl, VALID_ID), true);
  assert.equal(isHashPinnedImageUrl(hashPinnedUrl, OTHER_ID), false);
  assert.equal(isHashPinnedImageUrl(mutableUrl, VALID_ID), false);
  assert.equal(isHashPinnedImageUrl(hashPinnedUrl, undefined), false);

  // 1. Transient HTTP 200 with unchanged ETag (e.g. Fastly/Varnish cache-fill glitch) retries and succeeds.
  let transientAttempts = 0;
  let transientCancelled = false;
  const fsTransient = new RangeFileFs({
    url: mutableUrl,
    size: image.byteLength,
    etag: '"v1"',
    expectedImageId: VALID_ID,
    chunkSize: 1024,
    retryDelaysMs: [1, 1],
    fetch: async (_input, init) => {
      transientAttempts++;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(hdrs["if-range"], '"v1"');
      if (transientAttempts === 1) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(2048));
            },
            cancel() {
              transientCancelled = true;
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/octet-stream", "content-length": "2048", etag: '"v1"' },
          },
        );
      }
      return rangeResponse(image, 0, 1023, { etag: '"v1"' });
    },
  });
  assert.deepEqual(await fsTransient.read(0, 16), image.subarray(0, 16));
  assert.equal(transientAttempts, 2);
  assert.equal(transientCancelled, true);

  // 2. Hash-pinned v2 URL hitting HTTP 200 from ETag drift drops If-Range on retry and subsequent chunks.
  const pinnedHeaders: Array<Record<string, string>> = [];
  let pinnedCancelled = false;
  const fsPinned = new RangeFileFs({
    url: hashPinnedUrl,
    size: image.byteLength,
    etag: '"old-mtime-etag"',
    expectedImageId: VALID_ID,
    chunkSize: 1024,
    retryDelaysMs: [1, 1],
    fetch: async (_input, init) => {
      const hdrs = { ...((init?.headers ?? {}) as Record<string, string>) };
      pinnedHeaders.push(hdrs);
      if (hdrs["if-range"] === '"old-mtime-etag"') {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(2048));
            },
            cancel() {
              pinnedCancelled = true;
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/octet-stream", "content-length": "2048", etag: '"new-mtime-etag"' },
          },
        );
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(hdrs.range ?? "");
      assert.ok(match);
      return rangeResponse(image, Number(match[1]), Number(match[2]), { etag: '"new-mtime-etag"' });
    },
  });
  assert.deepEqual(await fsPinned.read(0, 16), image.subarray(0, 16));
  assert.deepEqual(await fsPinned.read(1024, 16), image.subarray(1024, 1040));
  assert.equal(pinnedCancelled, true);
  assert.equal(pinnedHeaders.length, 3);
  assert.equal(pinnedHeaders[0]["if-range"], '"old-mtime-etag"');
  assert.equal(pinnedHeaders[1]["if-range"], undefined);
  assert.equal(pinnedHeaders[2]["if-range"], undefined);

  // 3. Mutable URL hitting HTTP 200 with a changed ETag fails immediately without retrying.
  let mutableChangedAttempts = 0;
  const fsMutableChanged = new RangeFileFs({
    url: mutableUrl,
    size: image.byteLength,
    etag: '"v1"',
    chunkSize: 1024,
    retryDelaysMs: [1, 1],
    fetch: async () => {
      mutableChangedAttempts++;
      return new Response(new Uint8Array(2048), {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": "2048", etag: '"v2"' },
      });
    },
  });
  await assert.rejects(() => fsMutableChanged.read(0, 16), /HTTP 200 instead of 206/);
  assert.equal(mutableChangedAttempts, 1);

  // 4. HTML HTTP 200 fails immediately without retrying.
  let html200Attempts = 0;
  const fsHtml200 = new RangeFileFs({
    url: hashPinnedUrl,
    size: image.byteLength,
    etag: '"v1"',
    expectedImageId: VALID_ID,
    chunkSize: 1024,
    retryDelaysMs: [1, 1],
    fetch: async () => {
      html200Attempts++;
      return new Response("<html>404</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
  await assert.rejects(() => fsHtml200.read(0, 16), /HTTP 200 instead of 206/);
  assert.equal(html200Attempts, 1);
});
