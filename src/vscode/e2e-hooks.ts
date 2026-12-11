import * as vscode from "vscode";
import type { WorkerKernel } from "unkernel/web";
import type { XServer } from "../container/xserver.ts";
import type { DisplayBridgeController } from "../app/display-bridge.ts";
import type { Workspace } from "../app/files.ts";
import type { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import type { VsCodeGuiAppCandidate } from "./display.ts";
import type { WorkspaceProvider } from "./files.ts";

/**
 * Loopback-only `?e2e=1` hooks for `vscode.html`. Lazy-loaded on demand so zero
 * mock display or transfer code is pulled into `vscode.html`'s static bundle.
 */
export function installVsCodeE2EHooks(options: {
  workspace: Workspace;
  localMounts: LazyLocalMounts;
  files: WorkspaceProvider;
  displayBridge: DisplayBridgeController;
  isDisplayHostLoaded: () => boolean;
  setMockGuiApps?: (
    apps: VsCodeGuiAppCandidate[] | undefined,
    onLaunch?: (candidate: VsCodeGuiAppCandidate, args: string[]) => void,
  ) => void;
}): void {
  const guiLaunches: Array<{ build: string; tool: string; label: string; exec: string; args: string[] }> = [];

  (window as unknown as { __neurodeskVscodeE2E?: unknown }).__neurodeskVscodeE2E = {
    localMountsLoaded: () => options.localMounts.loaded,
    displayHostLoaded: () => options.isDisplayHostLoaded(),
    displayAvailable: () => options.displayBridge.displayAvailable(),
    isDisplayOpen: () => options.displayBridge.isOverlayOpen(),
    listLocalMounts: () => options.localMounts.list(),
    seedMockGuiApps(apps: VsCodeGuiAppCandidate[] | undefined) {
      guiLaunches.length = 0;
      if (!apps) {
        options.setMockGuiApps?.(undefined);
        return;
      }
      options.setMockGuiApps?.(apps, (candidate, args) => {
        guiLaunches.push({ ...candidate, args: [...args] });
      });
    },
    getMockGuiLaunches() {
      return guiLaunches.map((l) => ({ ...l, args: [...l.args] }));
    },
    async executeCommand(command: string, dataRelPath?: string) {
      if (dataRelPath !== undefined) {
        const clean = dataRelPath.replace(/^\/+/, "");
        return await vscode.commands.executeCommand(command, vscode.Uri.file(`/data/${clean}`));
      }
      return await vscode.commands.executeCommand(command);
    },
    async removeMemoryFile(relPath: string) {
      const clean = relPath.replace(/^\/+/, "");
      await options.workspace.remove(clean);
      options.files.touched();
    },
    async mountLocalFolder(access: "read" | "readwrite" = "read") {
      const m = await options.localMounts.mount(access);
      if (m) options.files.changed(m.name);
      return m;
    },
    async copyFromMount(sourcePath: string) {
      const { planCopyToWorkspace, commitCopyToWorkspace } = await import("../storage/mount-transfer.ts");
      const plan = await planCopyToWorkspace(options.workspace, sourcePath, { localMounts: options.localMounts });
      const res = await commitCopyToWorkspace(options.workspace, plan, { localMounts: options.localMounts });
      options.files.touched();
      return { plan, res };
    },
    async exportToMount(sourcePath: string, mountName: string, conflictPolicy: "skip" | "overwrite" = "skip") {
      const { planWriteBack, commitWriteBack } = await import("../storage/mount-transfer.ts");
      const plan = await planWriteBack(options.workspace, options.localMounts, sourcePath, mountName);
      const res = await commitWriteBack(options.workspace, options.localMounts, plan, { conflictPolicy });
      options.files.changed(mountName);
      options.files.touched();
      return { plan, res };
    },
    async writeMemoryFile(relPath: string, text: string) {
      const clean = relPath.replace(/^\/+/, "");
      await options.workspace.write(clean, new TextEncoder().encode(text));
      options.files.touched();
    },
    async writeMemoryBytes(relPath: string, bytes: number[]) {
      const clean = relPath.replace(/^\/+/, "");
      await options.workspace.write(clean, new Uint8Array(bytes));
      options.files.touched();
    },
    async readMemoryFile(relPath: string) {
      const clean = relPath.replace(/^\/+/, "");
      return new TextDecoder().decode(await options.workspace.read(clean));
    },
    async openMockDisplay() {
      const host = await options.displayBridge.getHost();
      const state = {
        running: true,
        state: "running" as const,
        stopCount: 0,
        restartCount: 0,
        pasted: [] as string[],
        keys: [] as number[],
      };
      let currentMode = { width: 800, height: 600 };
      const fakeVm = {
        display: { get mode() { return currentMode; } },
        frameSeq: 1,
        frame: (buf: Uint8ClampedArray) => { buf.fill(40); return true; },
        requestFrame: () => {},
        updateDisplaySize: (sz: { width: number; height: number }) => { currentMode = { ...sz }; },
        evdev: {
          moveTo: () => {},
          tabletButton: () => {},
          tabletWheel: () => {},
          key: (code: number, down: boolean) => { if (down) state.keys.push(code); },
        },
      } as unknown as WorkerKernel;
      const fakeX = {
        get running() { return state.running; },
        get state() { return state.state; },
        imageMiB: () => (state.running ? 24 : 0),
        resized: async () => {},
        windows: async () => (state.running ? [{ id: "0x3", title: "MockVsCodeApp" }] : []),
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
