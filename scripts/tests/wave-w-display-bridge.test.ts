import assert from "node:assert/strict";
import test from "node:test";
import type { ContainerRuntime } from "../../src/container/runtime.ts";
import type { DisplayOverlayHost } from "../../src/app/display-overlay.ts";
import { createDisplayBridge } from "../../src/app/display-bridge.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeHost(calls: string[]): DisplayOverlayHost {
  let open = false;
  return {
    isOpen: () => open,
    async openForRuntime(_rt, expectedEpoch) {
      open = true;
      calls.push(`openForRuntime:${expectedEpoch ?? "none"}`);
      return { state: "running", imageMiB: 12 };
    },
    openWithMock() {
      open = true;
      calls.push("openWithMock");
    },
    async launchApp(_rt, build, exec, args, expectedEpoch) {
      open = true;
      calls.push(`launchApp:${build}:${exec}:${args.join(",")}:${expectedEpoch ?? "none"}`);
      return { started: true };
    },
    async stopDisplay(rt) {
      calls.push(`host.stopDisplay:${rt ? "rt" : "none"}`);
      if (rt) await rt.stopDisplay();
    },
    async restartDisplay(rt) {
      calls.push("host.restartDisplay");
      await rt.restartDisplay();
    },
    close() {
      open = false;
      calls.push("close");
    },
    dispose() {
      open = false;
      calls.push("dispose");
    },
  };
}

function makeFakeRuntime(calls: string[], name = "rt1") {
  let displayEpoch = 0;
  let stopEpoch = 0;
  const rt = {
    hasDisplay: true,
    get displayEpoch() {
      return displayEpoch;
    },
    get stopEpoch() {
      return stopEpoch;
    },
    bumpRestart() {
      displayEpoch++;
    },
    async stopDisplay() {
      displayEpoch++;
      stopEpoch++;
      calls.push(`${name}.stopDisplay`);
    },
    async restartDisplay() {
      displayEpoch++;
      calls.push(`${name}.restartDisplay`);
    },
  };
  return rt as unknown as ContainerRuntime & { bumpRestart(): void };
}

test("Wave W Track 1: createDisplayBridge cancels pending open/launch/restart on stopDisplay or overlay stop", async () => {
  const calls: string[] = [];
  const rt = makeFakeRuntime(calls, "rt1");
  let currentRt: ContainerRuntime | undefined;
  let rtGate = deferred<ContainerRuntime>();
  let overlayOnStop: (() => void) | undefined;

  const bridge = createDisplayBridge({
    displayWanted: true,
    getCurrentRuntime: () => currentRt,
    ensureRuntime: () => rtGate.promise,
    resolveBuild: async (b) => `resolved_${b}`,
    loadHost: async (onStop) => {
      overlayOnStop = onStop;
      return makeFakeHost(calls);
    },
  });

  // 1. Stop during cold ensureRuntime cancels openDisplay and launchGuiApp cleanly (host never opened).
  const openP = bridge.openDisplay();
  const launchP = bridge.launchGuiApp("fsl", "fsleyes", ["/data/t1.nii.gz"]);
  await bridge.stopDisplay();
  currentRt = rt;
  rtGate.resolve(rt);
  await assert.rejects(() => openP, /stopped during startup/i);
  await assert.rejects(() => launchP, /stopped during app launch/i);
  assert.deepEqual(calls, [], "neither openForRuntime nor launchApp may run after stopDisplay during boot");

  // 2. Normal openDisplay captures initialEpoch when runtime identity matches.
  rt.bumpRestart(); // displayEpoch = 1
  const res = await bridge.openDisplay();
  assert.equal(res.state, "running");
  assert.equal(calls.at(-1), "openForRuntime:1");

  // 3. Overlay Stop callback cancels a queued restartDisplay awaiting ensureRuntime.
  const rtGate2 = deferred<ContainerRuntime>();
  rtGate = rtGate2;
  const restartP = bridge.restartDisplay();
  assert.ok(overlayOnStop, "loadHost must receive onDisplayStop callback");
  overlayOnStop!();
  rtGate2.resolve(rt);
  await assert.rejects(() => restartP, /cancelled by stop/i);

  // 4. Runtime stopEpoch change alone (without displayStopGen bump) also cancels queued restartDisplay.
  const rtGate3 = deferred<ContainerRuntime>();
  rtGate = rtGate3;
  const restartP2 = bridge.restartDisplay();
  await rt.stopDisplay();
  rtGate3.resolve(rt);
  await assert.rejects(() => restartP2, /cancelled by stop/i);
});

test("Wave W Track 1: createDisplayBridge handles runtime swap, loader retry, disposeHost during import, and ?gui=0", async () => {
  const calls: string[] = [];
  const rtA = makeFakeRuntime(calls, "rtA");
  const rtB = makeFakeRuntime(calls, "rtB");
  let currentRt: ContainerRuntime | undefined = rtA;
  let loadAttempt = 0;

  // 1. Loader failure resets single-flight; runtime swap passes undefined expectedEpoch.
  const bridge = createDisplayBridge({
    displayWanted: true,
    getCurrentRuntime: () => currentRt,
    ensureRuntime: async () => rtB, // swapped runtime!
    resolveBuild: async (b) => b,
    loadHost: async () => {
      loadAttempt++;
      if (loadAttempt === 1) throw new Error("chunk load failed");
      return makeFakeHost(calls);
    },
  });

  await assert.rejects(() => bridge.openDisplay(), /chunk load failed/);
  assert.equal(loadAttempt, 1);

  const opened = await bridge.openDisplay();
  assert.equal(opened.state, "running");
  assert.equal(loadAttempt, 2);
  assert.equal(calls.at(-1), "openForRuntime:none", "swapped runtime must not inherit previous runtime's epoch");

  // 2. disposeHost() while loadHost() is in flight disposes the late completion and rejects.
  const lateHostGate = deferred<DisplayOverlayHost>();
  const lateCalls: string[] = [];
  const bridge2 = createDisplayBridge({
    displayWanted: true,
    getCurrentRuntime: () => rtA,
    ensureRuntime: async () => rtA,
    resolveBuild: async (b) => b,
    loadHost: () => lateHostGate.promise,
  });
  const pendingOpen = bridge2.openDisplay();
  bridge2.disposeHost();
  lateHostGate.resolve(makeFakeHost(lateCalls));
  await assert.rejects(() => pendingOpen, /disposed while loading|stopped during startup/i);
  assert.ok(lateCalls.includes("dispose"), "late host completion after disposeHost() must be disposed immediately");
  assert.equal(bridge2.isHostLoaded(), false, "disposed late host must never report isHostLoaded() === true");

  // 3. ?gui=0 rejects before any load, while stopDisplay() still stops runtime directly without loading host.
  let loadedWhenDisabled = false;
  const disabledCalls: string[] = [];
  const rtDisabled = makeFakeRuntime(disabledCalls, "rtDisabled");
  const disabledBridge = createDisplayBridge({
    displayWanted: false,
    getCurrentRuntime: () => rtDisabled,
    ensureRuntime: async () => rtDisabled,
    resolveBuild: async (b) => b,
    loadHost: async () => {
      loadedWhenDisabled = true;
      return makeFakeHost(disabledCalls);
    },
  });
  assert.equal(disabledBridge.displayAvailable(), false);
  await assert.rejects(() => disabledBridge.openDisplay(), /disabled/i);
  await assert.rejects(() => disabledBridge.launchGuiApp("fsl", "fsleyes"), /disabled/i);
  await assert.rejects(() => disabledBridge.restartDisplay(), /disabled/i);
  await disabledBridge.stopDisplay();
  assert.equal(loadedWhenDisabled, false, "stopDisplay with no loaded host must not import overlay");
  assert.deepEqual(disabledCalls, ["rtDisabled.stopDisplay"]);
});
