import type { WorkerKernel } from "unkernel/web";
import type { XServer } from "../container/xserver.ts";
import type { DisplayBridgeController } from "../app/display-bridge.ts";
import type { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import type { BridgeGuiApp } from "../../jupyter/src/bridge.ts";

export interface MockGuiAppLaunchRecord {
  build: string;
  exec: string;
  args: string[];
}

export interface JupyterMockGuiState {
  apps: BridgeGuiApp[];
  launches: MockGuiAppLaunchRecord[];
}

/**
 * Loopback-only `?e2e=1` hooks for `jupyter.html`. Lazy-loaded on demand so zero
 * mock display or E2E harness code sits in `jupyter.html`'s static startup bundle.
 */
export function installJupyterE2EHooks(options: {
  localMounts: LazyLocalMounts;
  displayBridge: DisplayBridgeController;
  isDisplayHostLoaded: () => boolean;
  setMockGuiState: (state: JupyterMockGuiState | undefined) => void;
}): void {
  let activeMockState: JupyterMockGuiState | undefined;

  (window as unknown as { __neurodeskJupyterE2E?: unknown }).__neurodeskJupyterE2E = {
    localMountsLoaded: () => options.localMounts.loaded,
    displayHostLoaded: () => options.isDisplayHostLoaded(),
    isDisplayOpen: () => options.displayBridge.isOverlayOpen(),
    seedMockGuiApps(apps: BridgeGuiApp[]) {
      const state: JupyterMockGuiState = {
        apps: apps.map((a) => ({ ...a })),
        launches: [],
      };
      activeMockState = state;
      options.setMockGuiState(state);
      return state;
    },
    getMockGuiLaunches() {
      return activeMockState ? activeMockState.launches.map((l) => ({ ...l, args: [...l.args] })) : [];
    },
    clearMockGuiApps() {
      activeMockState = undefined;
      options.setMockGuiState(undefined);
    },
    async openMockDisplay() {
      const host = await options.displayBridge.getHost();
      const state = {
        running: true,
        state: "running" as const,
        stopCount: 0,
        restartCount: 0,
        pasted: [] as string[],
      };
      let currentMode = { width: 800, height: 600 };
      const fakeVm = {
        display: { get mode() { return currentMode; } },
        frameSeq: 1,
        frame: (buf: Uint8ClampedArray) => { buf.fill(32); return true; },
        requestFrame: () => {},
        updateDisplaySize: (sz: { width: number; height: number }) => { currentMode = { ...sz }; },
        evdev: { moveTo: () => {}, tabletButton: () => {}, tabletWheel: () => {}, key: () => {} },
      } as unknown as WorkerKernel;
      const fakeX = {
        get running() { return state.running; },
        get state() { return state.state; },
        imageMiB: () => (state.running ? 24 : 0),
        resized: async () => {},
        windows: async () => (state.running ? [{ id: "0x2", title: "MockApp" }] : []),
        stop: async () => {
          state.stopCount++;
          state.running = false;
          (state as { state: string }).state = "idle";
        },
        restart: async () => {
          state.restartCount++;
          state.running = true;
          (state as { state: string }).state = "running";
        },
        pasteText: async (text: string) => { state.pasted.push(text); },
      } as unknown as XServer;
      host.openWithMock(fakeVm, fakeX);
      return state;
    },
  };
}
