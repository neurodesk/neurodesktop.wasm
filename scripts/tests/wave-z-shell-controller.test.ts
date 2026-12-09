import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ContainerRuntime } from "../../src/container/runtime.ts";
import { ShellController } from "../../src/app/shell-controller.ts";
import type { Workspace } from "../../src/app/files.ts";
import { deferred } from "./helpers/deferred.ts";
import { installMiniDom, MiniElement } from "./helpers/mini-dom.ts";

interface FakeTerminal {
  running: boolean;
  typed: string[];
  detached: Array<{ msg?: string; expectStart: boolean }>;
  failed: string[];
  started: string[];
  type: (text: string) => void;
  detachForSwitch: (msg?: string, expectStart?: boolean) => void;
  failStart: (msg: string) => void;
  start: (label: string, open: (cols: number, rows: number) => Promise<unknown>) => Promise<void>;
}

function makeFakeTerminal(): FakeTerminal {
  const t: FakeTerminal = {
    running: false,
    typed: [],
    detached: [],
    failed: [],
    started: [],
    type(text: string) {
      t.typed.push(text);
    },
    detachForSwitch(msg?: string, expectStart = true) {
      t.running = false;
      t.detached.push({ msg, expectStart });
    },
    failStart(msg: string) {
      t.running = false;
      t.failed.push(msg);
    },
    async start(label: string) {
      t.running = true;
      t.started.push(label);
    },
  };
  return t;
}

function setupShellDom() {
  const dom = installMiniDom();
  dom.register("div", "terminal");
  const buildLabel = dom.register("span", "terminal-build");
  const modeWrap = dom.register("div", "shell-mode");
  const containerBtn = new MiniElement("button");
  containerBtn.setAttribute("data-mode", "container");
  const modulesBtn = new MiniElement("button");
  modulesBtn.setAttribute("data-mode", "modules");
  modeWrap.append(containerBtn, modulesBtn);
  dom.register("button", "restart");
  dom.register("button", "load-module");
  return { dom, buildLabel, containerBtn, modulesBtn };
}

describe("Wave Z Track 2 — ShellController lazy-import and race guards", () => {
  it("buffers keystrokes typed during dynamic terminal import and flushes them once started", async () => {
    const { dom } = setupShellDom();
    try {
      const termLoad = deferred<FakeTerminal>();
      const fakeTerm = makeFakeTerminal();
      const runtime = { shell: async () => ({}) } as unknown as ContainerRuntime;

      const controller = new ShellController({
        workspace: {} as Workspace,
        getRuntime: () => runtime,
        getCatalogue: () => new Map(),
        getApps: () => ({}),
        getSelectedTool: () => "niimath",
        getSelectedBuild: () => "niimath_1_20250101",
        refreshSoon: () => {},
        loadTerminal: () => termLoad.promise as never,
      });

      const runPromise = controller.startShell("niimath_1_20250101");
      controller.typeInTerminal("niimath --help\r");
      controller.typeInTerminal("echo done\r");
      assert.deepEqual(fakeTerm.typed, [], "must buffer until terminal resolves");

      termLoad.resolve(fakeTerm);
      await runPromise;

      assert.deepEqual(fakeTerm.started, ["niimath_1_20250101"]);
      assert.deepEqual(fakeTerm.typed, ["niimath --help\r", "echo done\r"]);
    } finally {
      dom.restore();
    }
  });

  it("superseding startShell(A) with startShell(B) during import only starts B", async () => {
    const { dom, buildLabel } = setupShellDom();
    try {
      const termLoad = deferred<FakeTerminal>();
      const fakeTerm = makeFakeTerminal();
      const runtime = { shell: async () => ({}) } as unknown as ContainerRuntime;

      const controller = new ShellController({
        workspace: {} as Workspace,
        getRuntime: () => runtime,
        getCatalogue: () => new Map(),
        getApps: () => ({}),
        getSelectedTool: () => "tool",
        getSelectedBuild: () => "build-B",
        refreshSoon: () => {},
        loadTerminal: () => termLoad.promise as never,
      });

      const pA = controller.startShell("build-A");
      controller.typeInTerminal("stale-A\r");
      const pB = controller.startShell("build-B");
      controller.typeInTerminal("fresh-B\r");

      termLoad.resolve(fakeTerm);
      await Promise.all([pA, pB]);

      assert.deepEqual(fakeTerm.started, ["build-B"]);
      assert.deepEqual(fakeTerm.typed, ["fresh-B\r"]);
      assert.equal(buildLabel.textContent, "build-B");
    } finally {
      dom.restore();
    }
  });

  it("switching to container mode with no selected build cancels an in-flight Modules load", async () => {
    const { dom, buildLabel } = setupShellDom();
    try {
      const fakeTerm = makeFakeTerminal();
      const modulesLoad = deferred<{ shell: () => Promise<never> }>();
      const runtime = { shell: async () => ({}) } as unknown as ContainerRuntime;

      const controller = new ShellController({
        workspace: {} as Workspace,
        getRuntime: () => runtime,
        getCatalogue: () => new Map(),
        getApps: () => ({}),
        getSelectedTool: () => undefined,
        getSelectedBuild: () => undefined,
        refreshSoon: () => {},
        loadTerminal: async () => fakeTerm as never,
        loadModules: () => modulesLoad.promise as never,
      });

      controller.setShellMode("modules");
      controller.setShellMode("container");
      modulesLoad.resolve({ shell: async () => ({}) as never });
      await new Promise((r) => setTimeout(r, 10));

      assert.deepEqual(fakeTerm.started, [], "cancelled Modules shell must never start");
      assert.equal(buildLabel.textContent, "");
      assert.ok(
        fakeTerm.detached.some((d) => d.msg === "Select a container to start a shell." && d.expectStart === false),
      );
    } finally {
      dom.restore();
    }
  });

  it("recovers cleanly when loadTerminal rejects once, and rebuilds ModuleSystem after runtime swap", async () => {
    const { dom, buildLabel } = setupShellDom();
    try {
      let loadAttempts = 0;
      const fakeTerm = makeFakeTerminal();
      const runtime1 = { id: 1, shell: async () => ({}) } as unknown as ContainerRuntime;
      const runtime2 = { id: 2, shell: async () => ({}) } as unknown as ContainerRuntime;
      let currentRuntime: ContainerRuntime = runtime1;
      const loadedForRuntimes: ContainerRuntime[] = [];

      const controller = new ShellController({
        workspace: {} as Workspace,
        getRuntime: () => currentRuntime,
        getCatalogue: () => new Map(),
        getApps: () => ({}),
        getSelectedTool: () => "tool",
        getSelectedBuild: () => "build-1",
        refreshSoon: () => {},
        loadTerminal: async () => {
          loadAttempts++;
          if (loadAttempts === 1) throw new Error("chunk fetch failed");
          return fakeTerm as never;
        },
        loadModules: async (rt) => {
          loadedForRuntimes.push(rt);
          return { shell: async () => ({}) as never };
        },
      });

      await controller.startShell("build-1");
      assert.equal(buildLabel.textContent, "shell unavailable");

      // Second attempt retries and succeeds.
      await controller.startShell("build-1");
      assert.equal(loadAttempts, 2);
      assert.deepEqual(fakeTerm.started, ["build-1"]);

      // Modules loads once for runtime1, reuses for runtime1, and reloads for runtime2.
      await controller.startModulesShell();
      await controller.startModulesShell();
      currentRuntime = runtime2;
      await controller.startModulesShell();
      assert.deepEqual(loadedForRuntimes, [runtime1, runtime2]);
    } finally {
      dom.restore();
    }
  });
});
