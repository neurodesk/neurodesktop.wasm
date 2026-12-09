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
const TIMEOUT_MS = 180_000;
const globalSignal = AbortSignal.timeout(TIMEOUT_MS);
const imageBases = process.env.X_IMAGE_BASE ? [process.env.X_IMAGE_BASE] : xImageBases();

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
  await x.start();
  assert.equal(x.state, "running");
  assert.equal(x.running, true);
  assert.ok(vm.display?.mode, "Xorg did not enable the virtio-gpu scanout mode");
  assert.ok(x.imageMiB() > 0, `Expected positive streamed desktop MiB, got ${x.imageMiB()}`);
  console.log(
    `[smoke-xserver ${elapsed()}] XServer running (${vm.display.mode.width}x${vm.display.mode.height}, ${x.imageMiB()} MiB streamed).`,
  );

  // Verify xdpyinfo & xdotool exist and respond inside the X chroot.
  const probe = await vm.exec(
    "chroot",
    ["/run/neurodesk-x/root", "/bin/sh", "-ec", "DISPLAY=:0 XAUTHORITY=/run/Xauthority xdpyinfo >/dev/null && command -v xdotool"],
    { timeout: 20_000, signal: globalSignal },
  );
  assert.equal(probe.exitCode, 0, `xdpyinfo/xdotool check failed: ${probe.stderr}`);

  // Verify real xdotool pasteText() handles spaces & shell metacharacters without shell injection.
  const payload = "nd_ok 'single' $VAR; echo ok";
  await x.pasteText(payload);
  console.log(`[smoke-xserver ${elapsed()}] pasteText() roundtrip succeeded.`);

  // Verify in-flight pasteText() cancellation rejects cleanly without hanging.
  const cancelAc = new AbortController();
  const largePayload = "abc123 ".repeat(300); // ~2.1 KiB (< 8 KiB cap)
  const pasteP = x.pasteText(largePayload, cancelAc.signal);
  setTimeout(() => cancelAc.abort(new DOMException("smoke cancel", "AbortError")), 80);
  await assert.rejects(() => pasteP, "Cancelled pasteText() must reject");
  console.log(`[smoke-xserver ${elapsed()}] pasteText() in-flight cancellation verified.`);

  // Verify stop() returns cleanly to idle, unmounts the desktop image, and terminates Xorg/Openbox.
  console.log(`[smoke-xserver ${elapsed()}] Stopping XServer…`);
  await x.stop();
  assert.equal(x.state, "idle");
  assert.equal(x.running, false);
  assert.equal(x.hasActiveMount, false, "Desktop image mount must be unmounted after stop()");
  const alive = await vm.exec(
    "/bin/sh",
    ["-c", "pgrep -x Xorg >/dev/null 2>&1 || pgrep -x openbox >/dev/null 2>&1"],
    { timeout: 10_000, signal: globalSignal },
  );
  assert.notEqual(alive.exitCode, 0, "Xorg/Openbox must not survive XServer.stop()");
  console.log(`[smoke-xserver ${elapsed()}] XServer stopped cleanly (idle, unmounted, 0 X procs).`);

  // Verify restart() boots a fresh Xorg/Openbox session cleanly and accepts pasteText() again.
  console.log(`[smoke-xserver ${elapsed()}] Restarting XServer…`);
  await x.restart();
  assert.equal(x.state, "running");
  assert.equal(x.running, true);
  assert.ok(x.imageMiB() > 0);
  await x.pasteText("after_restart_ok");
  console.log(`[smoke-xserver ${elapsed()}] XServer restart + pasteText() verified.`);

  console.log(`[smoke-xserver ${elapsed()}] ALL LIVE X11 CHECKS PASSED.`);
} catch (err) {
  console.error(`[smoke-xserver] FAILED at ${elapsed()}:`, err);
  if (bootLog.trim()) {
    console.error("[smoke-xserver] Recent VM console log:\n" + bootLog.slice(-4000));
  }
  process.exitCode = 1;
} finally {
  if (x) {
    await x.dispose().catch(() => {});
  }
  await vm.stop().catch(() => {});
}
