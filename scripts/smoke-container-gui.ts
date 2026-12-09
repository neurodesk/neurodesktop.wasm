import assert from "node:assert/strict";
import initSqlJs from "sql.js";
import { createKernel } from "unkernel/node";
import { ContainerRuntime } from "../src/container/runtime.ts";
import { xImageBases } from "../src/container/x-images.ts";
import { LocalMemoryFs } from "../src/storage/memory-fs.ts";
import { CHECK_NO_SURVIVING_PROCS_SH, pollUntil, withSignal } from "./smoke-utils.ts";

/**
 * Live-VM end-to-end container GUI launch smoke test running production `ContainerRuntime.launch()`
 * inside a headless Node `unkernel/node` Linux VM against signed CVMFS and the streamed desktop EROFS:
 *  1. Boots `ContainerRuntime.start()` with `LocalMemoryFs` (mounted at `/work` in base VM and `/data`
 *     in the container), signed CVMFS (`containerSource: "cvmfs"`), and virtio-gpu X11 display.
 *  2. Seeds binary workspace input (including NUL & 0xff) under a filename containing spaces and `$`.
 *  3. Launches `/usr/bin/xev` inside the pinned CVMFS container (`sigviewer_arm64_0.6.4_20261024`),
 *     verifying `PWD=/data`, exact binary `/data` round-trip, `runtime.source(build) === "cvmfs"`,
 *     and a real Openbox-mapped window ID/title from `XServer.windows()`.
 *  4. While the window is mapped, gates a second `launch()` inside `beforeSpawn`, calls `stopDisplay()`,
 *     and verifies display-epoch cancellation, absent sentinel file, clean Xorg/Openbox/xev teardown,
 *     and a responsive base VM.
 *  5. Stops `ContainerRuntime` cleanly and verifies a post-stop launch rejects.
 *
 * Requires Node 24 with `--experimental-wasm-jspi`.
 */
const TIMEOUT_MS = 240_000;
const PINNED_BUILD = process.env.CONTAINER_GUI_BUILD || "sigviewer_arm64_0.6.4_20261024";
const globalSignal = AbortSignal.timeout(TIMEOUT_MS);
const imageBases = process.env.X_IMAGE_BASE
  ? [process.env.X_IMAGE_BASE]
  : xImageBases().filter((url) => /^https?:\/\//i.test(url));

const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;

let guestLog = "";
const workspace = new LocalMemoryFs();
let runtime: ContainerRuntime | undefined;
let startPromise: Promise<ContainerRuntime> | undefined;
let tearingDown = false;
let releaseCancelGate: (() => void) | undefined;
const stopPromises = new WeakMap<ContainerRuntime, Promise<void>>();

async function stopRuntimeOnce(rt: ContainerRuntime, timeoutMs: number): Promise<void> {
  let pending = stopPromises.get(rt);
  if (!pending) {
    pending = rt.stop();
    stopPromises.set(rt, pending);
  }
  await withSignal(pending, AbortSignal.timeout(timeoutMs));
}

try {
  console.log(
    `[smoke-container-gui] Booting production ContainerRuntime (build=${PINNED_BUILD}, images=${imageBases.join(", ")})…`,
  );
  const sqlite = await initSqlJs();
  const started = ContainerRuntime.start({
    sqlite,
    workspace,
    containerSource: "cvmfs",
    boot: (mounts) =>
      createKernel({
        mounts,
        worker: true,
        cpus: 2,
        gpu: true,
        display: { width: 1024, height: 768 },
        memoryMiB: 2048,
        signal: globalSignal,
      }),
    display: {
      images: imageBases,
      log: (chunk) => {
        guestLog = (guestLog + chunk).slice(-16_000);
      },
    },
  });
  startPromise = started;
  // Ensure a runtime that finishes starting AFTER a timeout/abort is still stopped cleanly.
  started.then(
    (r) => {
      if (tearingDown) {
        void stopRuntimeOnce(r, 10_000).catch(() => {});
      } else {
        runtime = r;
      }
    },
    () => {},
  );
  runtime = await withSignal(started, globalSignal);

  const revision = runtime.cvmfs.snapshot.revision;
  console.log(`[smoke-container-gui ${elapsed()}] ContainerRuntime ready (CVMFS r${revision}).`);

  // Verify the pinned build exists in the signed CVMFS catalog.
  const tools = await withSignal(runtime.tools(), globalSignal);
  const buildExists = [...tools.values()].some((builds) => builds.some((b) => b.id === PINNED_BUILD));
  assert.ok(buildExists, `Pinned build "${PINNED_BUILD}" not found in signed CVMFS catalog r${revision}`);

  // Seed binary input with NUL and 0xff under a tricky filename with spaces and `$`.
  const inputRel = "gui smoke $in.bin";
  const outputRel = "gui smoke $out.bin";
  const sentinelRel = "gui-smoke-cancelled-sentinel.txt";
  const seedBytes = new Uint8Array([0x00, 0x01, 0x24, 0x4e, 0x44, 0x00, 0xfe, 0xff, 0x42, 0x7f, 0x00, 0x55]);
  workspace.writeFile(`/${inputRel}`, seedBytes);

  const smokeTitle = `nd-container-gui-${Date.now()}`;
  const containerScript = [
    'set -eu',
    '[ "$PWD" = "/data" ] || { echo "unexpected PWD=$PWD" >&2; exit 21; }',
    'cp -- "$1" "$2"',
    'exec /usr/bin/xev -name "$3" -event keyboard',
  ].join("\n");

  console.log(`[smoke-container-gui ${elapsed()}] Launching /usr/bin/xev inside ${PINNED_BUILD}…`);
  const handle = await withSignal(
    runtime.launch(PINNED_BUILD, "/bin/sh", ["-c", containerScript, "nd-gui-smoke", inputRel, outputRel, smokeTitle]),
    globalSignal,
  );
  assert.equal(runtime.source(PINNED_BUILD), "cvmfs", "Expected container source to be signed CVMFS");

  const x = await withSignal(runtime.xserver(), globalSignal);
  const pollAc = new AbortController();
  const earlyExitFail = handle.exited.then(
    (res) => {
      const err = new Error(
        `Container GUI client exited before mapping window (code=${res.exitCode}): ${(res.stderr || res.stdout).slice(-1000)}`,
      );
      pollAc.abort(err);
      throw err;
    },
    (err) => {
      const wrapped = err instanceof Error ? err : new Error(String(err));
      pollAc.abort(wrapped);
      throw wrapped;
    },
  );
  earlyExitFail.catch(() => {});

  const mapped = await Promise.race([
    pollUntil(
      `mapped container window "${smokeTitle}"`,
      async () => {
        const wins = await x.windows(globalSignal);
        return wins.find((w) => w.title === smokeTitle && /^0x[0-9a-f]+$/i.test(w.id));
      },
      90_000,
      AbortSignal.any([globalSignal, pollAc.signal]),
    ),
    earlyExitFail,
  ]);
  console.log(
    `[smoke-container-gui ${elapsed()}] Container window mapped (id=${mapped.id}, title="${mapped.title}", xImage=${x.imageMiB()} MiB).`,
  );

  // Verify exact binary /data workspace round-trip on the host LocalMemoryFs.
  assert.equal(workspace.exists(`/${outputRel}`), true, `Expected /data/${outputRel} to be created by container`);
  const roundTripped = workspace.readFile(`/${outputRel}`);
  assert.deepEqual(roundTripped, seedBytes, "Container /data binary round-trip bytes did not match");
  console.log(`[smoke-container-gui ${elapsed()}] Verified /data binary round-trip (${roundTripped.byteLength} bytes).`);

  // While window is mapped, hold a second launch in beforeSpawn, call stopDisplay(), and verify cancellation.
  let enteredGate!: () => void;
  const gateEntered = new Promise<void>((resolve) => {
    enteredGate = resolve;
  });
  const gateRelease = new Promise<void>((resolve) => {
    releaseCancelGate = resolve;
  });

  const cancelledLaunch = runtime.launch(
    PINNED_BUILD,
    "/bin/sh",
    ["-c", `printf leaked > "/data/${sentinelRel}"`],
    {
      beforeSpawn: async () => {
        enteredGate();
        await gateRelease;
      },
    },
  );
  // Prevent unhandled rejection while we await gate entry & stopDisplay.
  cancelledLaunch.catch(() => {});

  await withSignal(gateEntered, AbortSignal.any([globalSignal, AbortSignal.timeout(30_000)]));
  console.log(`[smoke-container-gui ${elapsed()}] Second launch gated in beforeSpawn; calling stopDisplay()…`);

  try {
    await withSignal(runtime.stopDisplay(), globalSignal);
  } finally {
    releaseCancelGate?.();
    releaseCancelGate = undefined;
  }

  await assert.rejects(cancelledLaunch, /Display was stopped or restarted during app launch\./);
  assert.equal(workspace.exists(`/${sentinelRel}`), false, "Cancelled launch must not create sentinel file");

  // First GUI client must exit after X teardown; XServer must be idle & unmounted with 0 surviving X/xev procs.
  const firstResult = await withSignal(handle.exited, AbortSignal.any([globalSignal, AbortSignal.timeout(20_000)]));
  assert.deepEqual(firstResult.changed, []);
  assert.equal(x.state, "idle");
  assert.equal(x.running, false);
  assert.equal(x.hasActiveMount, false, "X desktop mount must be unmounted after stopDisplay()");
  assert.deepEqual(await x.windows(globalSignal), []);

  const alive = await runtime.kernel.exec(
    "/bin/sh",
    ["-c", CHECK_NO_SURVIVING_PROCS_SH, "check-procs", "Xorg", "openbox", "xev"],
    { timeout: 10_000, signal: globalSignal },
  );
  assert.equal(
    alive.exitCode,
    0,
    `Expected pgrep to confirm 0 surviving Xorg/Openbox/xev procs (exit 0), got ${alive.exitCode}: ${alive.stderr.trim()}`,
  );

  const ping = await runtime.kernel.exec("/bin/true", [], { timeout: 10_000, signal: globalSignal });
  assert.equal(ping.exitCode, 0, "Base VM must remain responsive after stopDisplay()");
  console.log(`[smoke-container-gui ${elapsed()}] Verified gated cancellation, teardown, and base VM health.`);

  // Stop the runtime cleanly and verify post-stop launch rejects.
  const stoppedRuntime = runtime;
  runtime = undefined;
  startPromise = undefined;
  await stopRuntimeOnce(stoppedRuntime, 15_000);
  await assert.rejects(
    () => stoppedRuntime.launch(PINNED_BUILD, "/bin/true", []),
    /stopped|disposed/i,
  );
  console.log(`[smoke-container-gui ${elapsed()}] ALL LIVE CONTAINER GUI SMOKE CHECKS PASSED.`);
} catch (err) {
  console.error(`[smoke-container-gui] FAILED at ${elapsed()}:`, err);
  if (guestLog.trim()) {
    console.error("[smoke-container-gui] Recent guest/X log:\n" + guestLog.slice(-4000));
  }
  process.exitCode = 1;
} finally {
  tearingDown = true;
  releaseCancelGate?.();
  if (runtime) {
    const rt = runtime;
    runtime = undefined;
    startPromise = undefined;
    await stopRuntimeOnce(rt, 10_000).catch(() => {});
  } else if (startPromise) {
    const lateRuntime = await withSignal(startPromise, AbortSignal.timeout(5_000)).catch(() => undefined);
    if (lateRuntime) {
      await stopRuntimeOnce(lateRuntime, 10_000).catch(() => {});
    }
  }
}
