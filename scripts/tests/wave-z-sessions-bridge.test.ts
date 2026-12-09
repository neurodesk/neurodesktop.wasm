import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PythonKernel } from "../../src/container/kernel.ts";
import type { ModuleSystem } from "../../src/container/modules.ts";
import type { ContainerRuntime } from "../../src/container/runtime.ts";
import { createSessionsBridge } from "../../src/jupyter/sessions-bridge.ts";
import { deferred } from "./helpers/deferred.ts";

function makeFakeKernel(opts: { throwOnShutdown?: boolean } = {}) {
  let shutdownCount = 0;
  let stateListeners: Array<(state: string) => void> = [];
  let state = "idle";
  const kernel = {
    build: "niimath_1_20250101",
    python: "/usr/bin/python3",
    ipython: false,
    get state() {
      return state;
    },
    onState(fn: (s: string) => void) {
      stateListeners.push(fn);
    },
    shutdown() {
      shutdownCount++;
      if (opts.throwOnShutdown) throw new Error("already dead");
      state = "dead";
      for (const fn of stateListeners) fn("dead");
    },
    interrupt() {},
    emitState(next: string) {
      state = next;
      for (const fn of stateListeners) fn(next);
    },
    get shutdownCount() {
      return shutdownCount;
    },
  };
  return kernel;
}

describe("Wave Z Track 2 — Jupyter sessions-bridge kernel lifecycle guards", () => {
  it("stops and cleans up a kernel when Stop VM occurs while PythonKernel.start() is pending", async () => {
    const rt = { id: "rt1" } as unknown as ContainerRuntime;
    let currentRt: ContainerRuntime | undefined = rt;
    const activeKernels = new Set<PythonKernel>();
    const activeTerminals = new Set<never>();
    const startGate = deferred<PythonKernel>();
    const fakeKernel = makeFakeKernel();

    const bridge = createSessionsBridge({
      ensureRuntime: async () => rt,
      getCurrentRuntime: () => currentRt,
      getModuleSystem: async () => ({ bindForCaller: async () => {} }) as unknown as ModuleSystem,
      normalizePath: (p) => p,
      activeKernels,
      activeTerminals,
      loadKernelModules: async () => ({
        PythonKernel: {
          start: () => startGate.promise,
        },
        prelude: "",
      }),
    });

    const p = bridge.startKernel("niimath_1_20250101", "/data");
    // Allow startKernel to reach PythonKernel.start().
    await new Promise((r) => setTimeout(r, 10));
    // Simulate Stop VM while PythonKernel.start() is still pending.
    currentRt = undefined;
    startGate.resolve(fakeKernel as unknown as PythonKernel);

    await assert.rejects(() => p, /Container runtime was stopped during kernel startup/);
    assert.equal(fakeKernel.shutdownCount, 1, "orphaned kernel must be shut down exactly once");
    assert.equal(activeKernels.size, 0, "activeKernels must remain empty");
  });

  it("swallows a throwing shutdown() during post-stop cleanup and still rejects cleanly", async () => {
    const rt = { id: "rt2" } as unknown as ContainerRuntime;
    let currentRt: ContainerRuntime | undefined = rt;
    const activeKernels = new Set<PythonKernel>();
    const startGate = deferred<PythonKernel>();
    const fakeKernel = makeFakeKernel({ throwOnShutdown: true });

    const bridge = createSessionsBridge({
      ensureRuntime: async () => rt,
      getCurrentRuntime: () => currentRt,
      getModuleSystem: async () => ({ bindForCaller: async () => {} }) as unknown as ModuleSystem,
      normalizePath: (p) => p,
      activeKernels,
      activeTerminals: new Set(),
      loadKernelModules: async () => ({
        PythonKernel: { start: () => startGate.promise },
        prelude: "",
      }),
    });

    const p = bridge.startKernel("niimath_1_20250101", "/data");
    await new Promise((r) => setTimeout(r, 10));
    currentRt = undefined;
    startGate.resolve(fakeKernel as unknown as PythonKernel);

    await assert.rejects(() => p, /Container runtime was stopped during kernel startup/);
    assert.equal(fakeKernel.shutdownCount, 1);
    assert.equal(activeKernels.size, 0);
  });

  it("registers a live kernel in activeKernels and deletes it when state transitions to dead", async () => {
    const rt = { id: "rt3" } as unknown as ContainerRuntime;
    const activeKernels = new Set<PythonKernel>();
    const fakeKernel = makeFakeKernel();

    const bridge = createSessionsBridge({
      ensureRuntime: async () => rt,
      getCurrentRuntime: () => rt,
      getModuleSystem: async () => ({ bindForCaller: async () => {} }) as unknown as ModuleSystem,
      normalizePath: (p) => p,
      activeKernels,
      activeTerminals: new Set(),
      loadKernelModules: async () => ({
        PythonKernel: { start: async () => fakeKernel as unknown as PythonKernel },
        prelude: "",
      }),
    });

    const handle = await bridge.startKernel("niimath_1_20250101", "/data");
    assert.equal(activeKernels.size, 1);
    assert.equal(handle.isDead(), false);

    fakeKernel.emitState("dead");
    assert.equal(activeKernels.size, 0);
    assert.equal(handle.isDead(), true);
  });
});
