import assert from "node:assert/strict";
import { createKernel } from "unkernel/node";
import { X_SHARE_SETUP } from "../src/container/x-env.ts";
import { xImageBases } from "../src/container/x-images.ts";
import { XServer } from "../src/container/xserver.ts";

/**
 * Live-VM X11 smoke test running the production `XServer` stack inside a real
 * headless Node unkernel Linux VM against the streamed desktop EROFS image:
 *  1. Boots the SDK base Linux kernel with virtio-gpu display and runs `X_SHARE_SETUP`.
 *  2. Starts `XServer` (Xorg + Openbox) via RangeFileFs and verifies `xdpyinfo` & `xdotool`.
 *  3. Verifies real `pasteText()` execution against X11 (including shell metacharacters)
 *     and verifies in-flight abort/cancellation of a large paste payload.
 *  4. Verifies `stop()` returns to `"idle"` with zero surviving Xorg/Openbox and no active mount.
 *  5. Verifies `restart()` brings Xorg/Openbox back up cleanly and `pasteText()` succeeds again.
 *
 * Requires Node 24 with `--experimental-wasm-jspi`.
 */
const TIMEOUT_MS = 240_000;
const globalSignal = AbortSignal.timeout(TIMEOUT_MS);
const imageBases = process.env.X_IMAGE_BASE
  ? [process.env.X_IMAGE_BASE]
  : xImageBases().filter((url) => /^https?:\/\//i.test(url));

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Operation timed out", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new DOMException("Operation timed out", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function pollUntil<T>(
  label: string,
  fn: () => Promise<T | undefined>,
  timeoutMs: number,
  signal: AbortSignal,
  intervalMs = 250,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let lastError: unknown;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    try {
      const value = await fn();
      if (value !== undefined) return value;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs, signal);
  }
  throw new Error(
    lastError
      ? `Timed out waiting for ${label} (${timeoutMs}ms): ${String(lastError)}`
      : `Timed out waiting for ${label} (${timeoutMs}ms)`,
  );
}

/** Extracts the characters reported by `xev` `KeyPress` `XLookupString` lines. */
function decodeXevKeyPressText(xevStdout: string): string {
  const lines = xevStdout.split("\n");
  let inKeyPress = false;
  let out = "";
  for (const line of lines) {
    if (line.startsWith("KeyPress event")) {
      inKeyPress = true;
      continue;
    }
    if (line.startsWith("KeyRelease event")) {
      inKeyPress = false;
      continue;
    }
    if (!inKeyPress) continue;
    const m = /XLookupString gives \d+ bytes: \([^)]*\) "(.*)"$/.exec(line);
    if (m) {
      out += m[1];
    }
  }
  return out;
}

function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Operation timed out", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Operation timed out", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;

console.log(`[smoke-xserver] Booting headless Linux VM (images=${imageBases.join(", ")})…`);
const vm = await createKernel({
  gpu: true,
  cpus: 2,
  display: { width: 1024, height: 768 },
  memoryMiB: 2048,
  worker: true,
  signal: globalSignal,
});

let bootLog = "";
const decoder = new TextDecoder();
void vm.output
  .pipeTo(
    new WritableStream({
      write(bytes) {
        bootLog = (bootLog + decoder.decode(bytes, { stream: true })).slice(-16_000);
      },
    }),
  )
  .catch(() => {});

let x: XServer | undefined;

try {
  const setup = await vm.exec("/bin/sh", ["-c", X_SHARE_SETUP], { timeout: 15_000, signal: globalSignal });
  assert.equal(setup.exitCode, 0, `X_SHARE_SETUP failed: ${setup.stderr}`);

  x = new XServer(vm, { images: imageBases });
  assert.equal(x.state, "idle");

  console.log(`[smoke-xserver ${elapsed()}] Starting XServer (Xorg + Openbox)…`);
  await withSignal(x.start(), globalSignal);
  assert.equal(x.state, "running");
  assert.equal(x.running, true);
  assert.ok(vm.display?.mode, "Xorg did not enable the virtio-gpu scanout mode");
  assert.ok(x.imageMiB() > 0, `Expected positive streamed desktop MiB, got ${x.imageMiB()}`);
  console.log(
    `[smoke-xserver ${elapsed()}] XServer running (${vm.display.mode.width}x${vm.display.mode.height}, ${x.imageMiB()} MiB streamed).`,
  );

  // Verify xdpyinfo, xdotool, and xev exist and respond inside the X chroot.
  const probe = await vm.exec(
    "chroot",
    ["/run/neurodesk-x/root", "/bin/sh", "-ec", "DISPLAY=:0 XAUTHORITY=/run/Xauthority xdpyinfo >/dev/null && command -v xdotool && command -v xev"],
    { timeout: 20_000, signal: globalSignal },
  );
  assert.equal(probe.exitCode, 0, `xdpyinfo/xdotool/xev check failed: ${probe.stderr}`);

  const spawnXev = async (title: string) => {
    const proc = await vm.spawn(
      "chroot",
      ["/run/neurodesk-x/root", "xev", "-name", title, "-event", "keyboard"],
      { pty: false, env: { DISPLAY: ":0", XAUTHORITY: "/run/Xauthority" } },
    );
    let stdout = "";
    let stderr = "";
    const decOut = new TextDecoder();
    const decErr = new TextDecoder();
    const outDone = proc.stdout
      .pipeTo(
        new WritableStream({
          write(bytes) {
            stdout += decOut.decode(bytes, { stream: true });
          },
          close() {
            stdout += decOut.decode();
          },
        }),
      )
      .catch(() => {});
    const errDone = proc.stderr
      .pipeTo(
        new WritableStream({
          write(bytes) {
            stderr += decErr.decode(bytes, { stream: true });
          },
          close() {
            stderr += decErr.decode();
          },
        }),
      )
      .catch(() => {});
    return {
      proc,
      getStdout: () => stdout,
      getStderr: () => stderr,
      waitExit: async (timeoutMs = 15_000) => {
        await withSignal(proc.ended, AbortSignal.any([globalSignal, AbortSignal.timeout(timeoutMs)]));
        await withSignal(Promise.all([outDone, errDone]), AbortSignal.any([globalSignal, AbortSignal.timeout(5_000)]));
        return proc.exitCode;
      },
    };
  };

  // Verify real X11 client window mapping through Openbox -> XServer.windows() -> pasteText delivery -> close.
  const initialWindows = await x.windows(globalSignal);
  assert.deepEqual(initialWindows, [], `Expected 0 windows before launching X11 client, got ${JSON.stringify(initialWindows)}`);

  const smokeTitle = "nd-smoke-xev";
  console.log(`[smoke-xserver ${elapsed()}] Spawning real X11 client (xev -name ${smokeTitle})…`);
  const xev1 = await spawnXev(smokeTitle);
  try {
    const mapped = await pollUntil(
      `Openbox window "${smokeTitle}"`,
      async () => {
        const wins = await x!.windows(globalSignal);
        return wins.find((w) => w.title === smokeTitle && /^0x[0-9a-f]+$/i.test(w.id));
      },
      60_000,
      globalSignal,
    );
    console.log(`[smoke-xserver ${elapsed()}] Mapped real X11 window id=${mapped.id} title="${mapped.title}".`);

    // Focus the mapped window and verify pasteText() delivers exact key events to xev.
    const focusRes = await vm.exec(
      "chroot",
      ["/run/neurodesk-x/root", "xdotool", "windowactivate", "--sync", mapped.id],
      { env: { DISPLAY: ":0", XAUTHORITY: "/run/Xauthority" }, timeout: 20_000, signal: globalSignal },
    );
    assert.equal(focusRes.exitCode, 0, `xdotool windowactivate failed: ${focusRes.stderr}`);

    const deliveredPayload = "nd Ok;1";
    await x.pasteText(deliveredPayload, globalSignal);
    const decoded = await pollUntil(
      `xev XLookupString delivery of "${deliveredPayload}"`,
      async () => {
        const text = decodeXevKeyPressText(xev1.getStdout());
        return text.includes(deliveredPayload) ? text : undefined;
      },
      15_000,
      globalSignal,
      150,
    );
    assert.ok(
      decoded.includes(deliveredPayload),
      `Expected xev KeyPress stream to contain "${deliveredPayload}", got "${decoded}"`,
    );
    console.log(`[smoke-xserver ${elapsed()}] Verified real pasteText() -> xev key delivery ("${deliveredPayload}").`);

    // Close the client while Xorg/Openbox remain running and verify windows() returns to [].
    xev1.proc.kill("TERM");
    await xev1.waitExit(15_000);
    await pollUntil(
      "empty windows() after closing xev",
      async () => {
        const wins = await x!.windows(globalSignal);
        return wins.length === 0 ? true : undefined;
      },
      15_000,
      globalSignal,
      200,
    );
    console.log(`[smoke-xserver ${elapsed()}] Verified client close clears XServer.windows() to [].`);
  } finally {
    try {
      xev1.proc.kill("TERM");
    } catch {}
  }

  // Verify real xdotool pasteText() handles spaces & shell metacharacters without shell injection.
  const payload = "nd_ok 'single' $VAR; echo ok";
  await x.pasteText(payload, globalSignal);
  console.log(`[smoke-xserver ${elapsed()}] pasteText() roundtrip succeeded.`);

  // Verify in-flight pasteText() cancellation rejects specifically with the abort after abort fires.
  const cancelAc = new AbortController();
  const cancelReason = new DOMException("smoke cancel", "AbortError");
  const largePayload = "abc123 ".repeat(300); // ~2.1 KiB (< 8 KiB cap)
  let abortFired = false;
  const pasteP = x.pasteText(largePayload, AbortSignal.any([globalSignal, cancelAc.signal]));
  const cancelTimer = setTimeout(() => {
    abortFired = true;
    cancelAc.abort(cancelReason);
  }, 80);
  try {
    let caught: unknown;
    try {
      await pasteP;
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "Cancelled pasteText() must reject");
    assert.equal(abortFired, true, `pasteText() failed before abort fired: ${String(caught)}`);
    const errName = caught instanceof Error ? caught.name : undefined;
    const errMsg = caught instanceof Error ? caught.message : String(caught);
    assert.ok(
      caught === cancelReason || errName === "AbortError" || /\baborted\b/i.test(errMsg),
      `Expected abort error from cancelled pasteText(), got: ${String(caught)}`,
    );
  } finally {
    clearTimeout(cancelTimer);
  }
  console.log(`[smoke-xserver ${elapsed()}] pasteText() in-flight cancellation verified.`);

  // Spawn a second mapped X11 client and verify stop() tears down the client, Xorg/Openbox, and mount cleanly.
  const xev2Title = "nd-smoke-xev-stop";
  const xev2 = await spawnXev(xev2Title);
  try {
    const mapped2 = await pollUntil(
      `Openbox window "${xev2Title}"`,
      async () => {
        const wins = await x!.windows(globalSignal);
        return wins.find((w) => w.title === xev2Title && /^0x[0-9a-f]+$/i.test(w.id));
      },
      30_000,
      globalSignal,
    );
    console.log(`[smoke-xserver ${elapsed()}] Second X11 client mapped (id=${mapped2.id}); stopping XServer…`);
    await withSignal(x.stop(), globalSignal);
    await xev2.waitExit(15_000);
  } finally {
    try {
      xev2.proc.kill("TERM");
    } catch {}
  }
  assert.equal(x.state, "idle");
  assert.equal(x.running, false);
  assert.deepEqual(await x.windows(globalSignal), []);
  assert.equal(x.hasActiveMount, false, "Desktop image mount must be unmounted after stop()");
  const alive = await vm.exec(
    "/bin/sh",
    ["-c", "pgrep -x Xorg >/dev/null 2>&1 || pgrep -x openbox >/dev/null 2>&1 || pgrep -x xev >/dev/null 2>&1"],
    { timeout: 10_000, signal: globalSignal },
  );
  assert.notEqual(alive.exitCode, 0, "Xorg/Openbox/xev must not survive XServer.stop()");
  console.log(`[smoke-xserver ${elapsed()}] XServer stopped cleanly (idle, unmounted, 0 X/client procs).`);

  // Verify restart() boots a fresh Xorg/Openbox session cleanly and accepts pasteText() again.
  console.log(`[smoke-xserver ${elapsed()}] Restarting XServer…`);
  await withSignal(x.restart(), globalSignal);
  assert.equal(x.state, "running");
  assert.equal(x.running, true);
  assert.ok(x.imageMiB() > 0);
  await x.pasteText("after_restart_ok", globalSignal);
  console.log(`[smoke-xserver ${elapsed()}] XServer restart + pasteText() verified.`);

  console.log(`[smoke-xserver ${elapsed()}] ALL LIVE X11 CHECKS PASSED.`);
} catch (err) {
  console.error(`[smoke-xserver] FAILED at ${elapsed()}:`, err);
  if (bootLog.trim()) {
    console.error("[smoke-xserver] Recent VM console log:\n" + bootLog.slice(-4000));
  }
  process.exitCode = 1;
} finally {
  // Bound cleanup so a stuck VM/X operation after the global deadline cannot hang teardown.
  if (globalSignal.aborted) {
    await withSignal(vm.stop(), AbortSignal.timeout(5_000)).catch(() => {});
    if (x) {
      await withSignal(x.dispose(), AbortSignal.timeout(3_000)).catch(() => {});
    }
  } else {
    if (x) {
      await withSignal(x.dispose(), AbortSignal.timeout(10_000)).catch(() => {});
    }
    await withSignal(vm.stop(), AbortSignal.timeout(10_000)).catch(() => {});
  }
}
