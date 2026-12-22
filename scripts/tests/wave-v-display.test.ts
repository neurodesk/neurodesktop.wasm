import assert from "node:assert/strict";
import test from "node:test";
import type { KernelHandle, Mount } from "unkernel";
import { DESKTOP_IMAGE_STAMP_OFFSET } from "../../src/desktop-layout.ts";
import { ContainerRuntime } from "../../src/container/runtime.ts";
import { MAX_X11_PASTE_BYTES, XServer } from "../../src/container/xserver.ts";
import { defaultGuiAppForFile, guestPathFor } from "../../src/app/gui-apps.ts";
import { desktopSize } from "../../src/display.ts";

const VALID_ID = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

function makeStampedImage(size: number, imageId: string): Uint8Array {
  const bytes = new Uint8Array(size);
  const stamp = new TextEncoder().encode(`NDIMG1:${imageId}\n`);
  bytes.set(stamp, DESKTOP_IMAGE_STAMP_OFFSET);
  return bytes;
}

function rangeResponse(image: Uint8Array, start: number, end: number): Response {
  const slice = image.subarray(start, end + 1);
  return new Response(new Uint8Array(slice), {
    status: 206,
    headers: {
      "content-type": "application/octet-stream",
      "content-range": `bytes ${start}-${end}/${image.byteLength}`,
    },
  });
}

test("Wave V Track 4: XServer.stop() returns to idle, restart() reboots cleanly, and pasteText() uses base64 argv without shell interpolation", async () => {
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
  let bootCount = 0;
  const capturedPasteArgs: string[][] = [];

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
    async exec(cmd: string, args: string[]) {
      const script = args[1] ?? "";
      if (cmd === "/bin/sh" && script.includes("neurodesk-kms.conf")) {
        bootCount++;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === "chroot" && args.some((a) => a.includes("xdotool"))) {
        capturedPasteArgs.push([...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as KernelHandle;

  const x = new XServer(fakeVm, { images: ["https://pages.example/images/"], fetch: mockFetch });
  assert.equal(x.state, "idle");

  // Paste while idle must reject cleanly.
  await assert.rejects(() => x.pasteText("hello"), /not running/i);

  // Start -> running.
  await x.start();
  assert.equal(x.state, "running");
  assert.equal(bootCount, 1);
  assert.equal(mountCount, 1);

  // Paste with shell metacharacters is transported as pure base64 in argv $1 (zero interpolation).
  const tricky = `hello 'world' "$(rm -rf /)" ; \`id\`\nline2`;
  await x.pasteText(tricky);
  assert.equal(capturedPasteArgs.length, 1);
  const b64Arg = capturedPasteArgs[0].at(-1)!;
  assert.equal(Buffer.from(b64Arg, "base64").toString("utf8"), tricky);
  assert.equal(
    capturedPasteArgs[0].some((a) => a.includes("rm -rf")),
    false,
    "shell payload must never appear raw in shell command string",
  );

  // Oversized paste payload is rejected cleanly.
  await assert.rejects(() => x.pasteText("a".repeat(MAX_X11_PASTE_BYTES + 1)), /exceeds/i);

  // Non-terminal stop() returns cleanly to idle and releases mount.
  await x.stop();
  assert.equal(x.state, "idle");
  assert.equal(x.running, false);
  assert.equal(unmountCount, 1);

  // Restart brings X back up from idle -> running, and restart from running stops & reboots.
  await x.restart();
  assert.equal(x.state, "running");
  assert.equal(bootCount, 2);
  assert.equal(mountCount, 2);

  await x.restart();
  assert.equal(x.state, "running");
  assert.equal(bootCount, 3);
  assert.equal(mountCount, 3);
  assert.equal(unmountCount, 2);

  // Terminal dispose() permanently prevents restart().
  await x.dispose();
  assert.equal(x.state, "stopped");
  assert.equal(unmountCount, 3);
  await assert.rejects(() => x.restart(), /stopped/i);
});

test("Wave V Track 4 Round 2 hardening: stop->start->stop never boots X, busy unmount fails stop(), and onStateChange fires immediately on starting", async () => {
  const image = makeStampedImage(4096, VALID_ID);
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/desktop-boot.json")) {
      return new Response(JSON.stringify({ version: 2, imageId: VALID_ID, size: 4096 }), { status: 200 });
    }
    return rangeResponse(image, 0, 327);
  };

  // 1. stop -> start -> stop sequence aborts queued start() so X never comes back up.
  let releaseUnmount!: () => void;
  let unmountEntered!: () => void;
  const unmountGate = new Promise<void>((r) => { releaseUnmount = r; });
  const unmountStarted = new Promise<void>((r) => { unmountEntered = r; });
  let pauseFirstUnmount = false;
  let bootCalls = 0;

  const vm1 = {
    async mount(path: string): Promise<Mount> {
      let mounted = true;
      return {
        path,
        get mounted() { return mounted; },
        stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
        async unmount() {
          if (pauseFirstUnmount) {
            pauseFirstUnmount = false;
            unmountEntered();
            await unmountGate;
          }
          mounted = false;
        },
      };
    },
    async exec(cmd: string, args: string[]) {
      if (cmd === "/bin/sh" && (args[1] ?? "").includes("neurodesk-kms.conf")) {
        bootCalls++;
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as KernelHandle;

  const x1 = new XServer(vm1, { images: ["https://pages.example/images/"], fetch: mockFetch });
  const states: string[] = [];
  const unsub = x1.onStateChange((s) => states.push(s));
  await x1.start();
  assert.deepEqual(states, ["starting", "running"], "onStateChange must emit starting then running");

  pauseFirstUnmount = true;
  const stopA = x1.stop();
  await unmountStarted;
  const startB = x1.start();
  const stopC = x1.stop();
  releaseUnmount();
  await Promise.all([stopA, stopC]);
  await assert.rejects(() => startB, /stopped|AbortError/i, "queued start() must abort after second stop()");
  assert.equal(x1.state, "idle");
  assert.equal(bootCalls, 1, "X must not boot a second time after stop -> start -> stop");
  unsub();
  await x1.dispose();

  // 2. Busy mount that never unmounts causes stop() to reject rather than reporting false idle success.
  const mounts2 = new Map<string, Mount>();
  const vm2 = {
    mounts: mounts2,
    async mount(path: string): Promise<Mount> {
      const m: Mount = {
        path,
        mounted: true,
        stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
        async unmount() {
          throw new Error("EBUSY");
        },
      };
      mounts2.set(path, m);
      return m;
    },
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as KernelHandle;

  const x2 = new XServer(vm2, { images: ["https://pages.example/images/"], fetch: mockFetch });
  await x2.start();
  await assert.rejects(() => x2.stop(), /still busy/i, "stop() must surface failure if image mount remains busy");
  assert.equal(x2.state, "idle", "state must drop to idle after guest Xorg/Openbox teardown even if unmount throws");
  assert.equal(x2.running, false, "running must be false after guest Xorg/Openbox teardown even if unmount throws");
  assert.equal(x2.hasActiveMount, true, "hasActiveMount must remain true after busy unmount so UI keeps Stop enabled for retry");
  await x2.dispose();

  // 3. restart() followed by stop() during teardown must abort cleanly and never boot X.
  let releaseRestartUnmount!: () => void;
  let restartUnmountEntered!: () => void;
  const restartUnmountGate = new Promise<void>((r) => { releaseRestartUnmount = r; });
  const restartUnmountStarted = new Promise<void>((r) => { restartUnmountEntered = r; });
  let pauseRestartUnmount = false;
  let restartBootCalls = 0;

  const vm3 = {
    async mount(path: string): Promise<Mount> {
      let mounted = true;
      return {
        path,
        get mounted() { return mounted; },
        stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
        async unmount() {
          if (pauseRestartUnmount) {
            pauseRestartUnmount = false;
            restartUnmountEntered();
            await restartUnmountGate;
          }
          mounted = false;
        },
      };
    },
    async exec(cmd: string, args: string[]) {
      if (cmd === "/bin/sh" && (args[1] ?? "").includes("neurodesk-kms.conf")) {
        restartBootCalls++;
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as KernelHandle;

  const x3 = new XServer(vm3, { images: ["https://pages.example/images/"], fetch: mockFetch });
  await x3.start();
  assert.equal(restartBootCalls, 1);
  pauseRestartUnmount = true;
  const restartP = x3.restart();
  await restartUnmountStarted;
  const stopDuringRestart = x3.stop();
  releaseRestartUnmount();
  await stopDuringRestart;
  await assert.rejects(() => restartP, /cancelled|AbortError|stopped/i, "restart() must abort when stop() interrupts it");
  assert.equal(x3.state, "idle");
  assert.equal(restartBootCalls, 1, "X must not boot after restart() is cancelled by stop()");
  await x3.dispose();
});

test("Wave V Track 4: guestPathFor validates workspace paths and defaultGuiAppForFile selects imaging viewer", () => {
  assert.equal(guestPathFor("sub-01/anat/T1w.nii.gz"), "/data/sub-01/anat/T1w.nii.gz");
  assert.equal(guestPathFor("/sub 01/T1w;echo$.nii.gz/"), "/data/sub 01/T1w;echo$.nii.gz");
  assert.equal(guestPathFor(""), "/data");
  assert.throws(() => guestPathFor("../etc/passwd"), /Invalid workspace path/);
  assert.throws(() => guestPathFor("sub-01/\0bad"), /Invalid workspace path/);

  const apps = [
    { label: "Bet", exec: "Bet" },
    { label: "FSLeyes", exec: "fsleyes" },
  ];
  assert.equal(defaultGuiAppForFile(apps, "mni152.nii.gz")?.exec, "fsleyes");
  assert.equal(defaultGuiAppForFile(apps, "notes.txt")?.exec, "Bet");
  assert.equal(defaultGuiAppForFile([], "mni152.nii.gz"), undefined);
});

test("Wave V Track 4: desktopSize supports Fit (1440x900 cap) and 1:1 HiDPI (2560x1600 cap)", () => {
  const fakeEl = { clientWidth: 1200, clientHeight: 800 } as HTMLElement;
  assert.deepEqual(desktopSize(fakeEl), { width: 1200, height: 800 });

  const hugeEl = { clientWidth: 2400, clientHeight: 1600 } as HTMLElement;
  assert.deepEqual(desktopSize(hugeEl, { scaleMode: "fit" }), { width: 1350, height: 900 });
  assert.deepEqual(desktopSize(hugeEl, { scaleMode: "1:1" }), { width: 2400, height: 1600 });

  const ultraEl = { clientWidth: 4000, clientHeight: 2000 } as HTMLElement;
  const capped = desktopSize(ultraEl, { scaleMode: "1:1" });
  assert.ok(capped.width <= 2560 && capped.height <= 1600, `Expected <=2560x1600, got ${capped.width}x${capped.height}`);
});

test("Wave V Track 4 Round 3: launch() and restartDisplay() never call x.start()/x.restart() if stopDisplay() ran before xserver() settled", async () => {
  let startCalls = 0;
  let restartCalls = 0;
  let stopCalls = 0;
  const fakeX = {
    running: false,
    async start() { startCalls++; this.running = true; },
    async restart() { restartCalls++; this.running = true; },
    async stop() { stopCalls++; this.running = false; },
  };

  let resolveXserver!: (x: typeof fakeX) => void;
  const xserverGate = new Promise<typeof fakeX>((r) => { resolveXserver = r; });

  const rt = Object.assign(Object.create(ContainerRuntime.prototype), {
    hasDisplay: true,
    stopped: false,
    _displayEpoch: 0,
    xserverInstance: undefined,
    xserverPromise: xserverGate,
    xserver: () => xserverGate,
    root: async () => "/fake-root",
  }) as ContainerRuntime;

  const launchP = rt.launch("fsl_arm64_6.0_20260101", "fsleyes", ["/data/a.nii.gz"]);
  const restartP = rt.restartDisplay();
  const stopP = rt.stopDisplay();

  resolveXserver(fakeX);
  await stopP;
  await assert.rejects(() => launchP, /stopped or restarted/i);
  await assert.rejects(() => restartP, /cancelled|AbortError/i);
  assert.equal(startCalls, 0, "launch() must not call x.start() after stopDisplay() incremented displayEpoch");
  assert.equal(restartCalls, 0, "restartDisplay() must not call x.restart() after stopDisplay() incremented displayEpoch");
  assert.equal(stopCalls, 1, "stopDisplay() must still stop the resolved XServer");
});

test("Wave V Track 4 Round 4: overlapping restart() and restartDisplay() coalesce without cancelling each other, and stop->restart succeeds", async () => {
  const image = makeStampedImage(4096, VALID_ID);
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/desktop-boot.json")) {
      return new Response(JSON.stringify({ version: 2, imageId: VALID_ID, size: 4096 }), { status: 200 });
    }
    return rangeResponse(image, 0, 327);
  };

  let releaseBoot!: () => void;
  let bootEntered!: () => void;
  let bootGate = new Promise<void>((r) => { releaseBoot = r; });
  let bootStarted = new Promise<void>((r) => { bootEntered = r; });
  let pauseNextBoot = false;
  let bootCalls = 0;

  const vm = {
    async mount(path: string): Promise<Mount> {
      let mounted = true;
      return {
        path,
        get mounted() { return mounted; },
        stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
        async unmount() { mounted = false; },
      };
    },
    async exec(cmd: string, args: string[]) {
      if (cmd === "/bin/sh" && (args[1] ?? "").includes("neurodesk-kms.conf")) {
        bootCalls++;
        if (pauseNextBoot) {
          pauseNextBoot = false;
          bootEntered();
          await bootGate;
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as KernelHandle;

  const x = new XServer(vm, { images: ["https://pages.example/images/"], fetch: mockFetch });
  await x.start();
  assert.equal(bootCalls, 1);

  // Overlapping XServer.restart() arriving while first restart is in its start() phase must coalesce!
  pauseNextBoot = true;
  const r1 = x.restart();
  await bootStarted;
  const r2 = x.restart();
  releaseBoot();
  await Promise.all([r1, r2]);
  assert.equal(bootCalls, 2, "overlapping XServer.restart() calls must coalesce into a single boot");
  assert.equal(x.running, true);
  await x.dispose();

  // Overlapping ContainerRuntime.restartDisplay() while awaiting xserver() must coalesce (0 rejections),
  // while restartDisplay() -> stopDisplay() -> restartDisplay() cancels the first and runs the second.
  let rtRestartCalls = 0;
  let rtStopCalls = 0;
  const fakeX = {
    running: false,
    async restart() { rtRestartCalls++; this.running = true; },
    async stop() { rtStopCalls++; this.running = false; },
  };
  let resolveX!: (v: typeof fakeX) => void;
  const xGate = new Promise<typeof fakeX>((r) => { resolveX = r; });
  const rt = Object.assign(Object.create(ContainerRuntime.prototype), {
    hasDisplay: true,
    stopped: false,
    _displayEpoch: 0,
    _stopEpoch: 0,
    restartDisplayPromise: undefined,
    restartDisplayStopEpoch: -1,
    xserverInstance: undefined,
    xserverPromise: xGate,
    xserver: () => xGate,
  }) as ContainerRuntime;

  const rd1 = rt.restartDisplay();
  const rd2 = rt.restartDisplay();
  resolveX(fakeX);
  await Promise.all([rd1, rd2]);
  assert.equal(rtRestartCalls, 1, "overlapping restartDisplay() calls must coalesce into one x.restart()");

  // Now test restartDisplay() -> stopDisplay() -> restartDisplay() while xserver() is pending:
  let resolveX2!: (v: typeof fakeX) => void;
  const xGate2 = new Promise<typeof fakeX>((r) => { resolveX2 = r; });
  Object.assign(rt, { xserverInstance: undefined, xserverPromise: xGate2, xserver: () => xGate2 });
  const cancelledRestart = rt.restartDisplay();
  const stopP = rt.stopDisplay();
  const freshRestart = rt.restartDisplay();
  resolveX2(fakeX);
  await stopP;
  await assert.rejects(() => cancelledRestart, /cancelled|AbortError/i);
  await freshRestart;
  assert.equal(rtStopCalls, 1);
  assert.equal(rtRestartCalls, 2, "fresh restartDisplay() after stopDisplay() must succeed");
});

test("Wave X Track 3: XServer.windows() skips destroyed window IDs whose xprop -id fails", async () => {
  const image = makeStampedImage(4096, VALID_ID);
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/desktop-boot.json")) {
      return new Response(JSON.stringify({ version: 2, imageId: VALID_ID, size: 4096 }), { status: 200 });
    }
    return rangeResponse(image, 0, 327);
  };

  let capturedScript = "";
  const fakeVm = {
    async mount(path: string): Promise<Mount> {
      return {
        path,
        mounted: true,
        stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
        async unmount() {},
      };
    },
    async exec(cmd: string, args: string[]) {
      if (cmd === "chroot" && args.some((a) => a.includes("_NET_CLIENT_LIST"))) {
        capturedScript = args.at(-1) ?? "";
        return { exitCode: 0, stdout: "0x200001\tnd-smoke-xev\n0x200002\t\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as KernelHandle;

  const x = new XServer(fakeVm, { images: ["https://pages.example/images/"], fetch: mockFetch });
  await x.start();
  const wins = await x.windows();
  assert.deepEqual(wins, [
    { id: "0x200001", title: "nd-smoke-xev" },
    { id: "0x200002", title: "" },
  ]);
  // Verify the guest shell script checks `xprop -id` exit status (`|| continue`) so destroyed windows are skipped.
  assert.match(capturedScript, /xprop -id "\$id" _NET_WM_NAME WM_NAME 2>\/dev\/null\)\s*\|\|\s*continue/);
  await x.dispose();
});
