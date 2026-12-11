import type { WorkerKernel } from "unkernel/web";
import type { Workspace } from "./app/files.ts";
import type { Cvmfs } from "./cvmfs/filesystem.ts";
import type { DesktopVmMountLike } from "./desktop-data-panel.ts";
import type { LocalMountsLike } from "./storage/local-mount-types.ts";

export interface DesktopE2EHost {
  attachDesktopDisplay: (vm: WorkerKernel, signal: AbortSignal) => HTMLCanvasElement;
  activateDesktopSessionUi: (vm: WorkerKernel, canvas: HTMLCanvasElement, signal: AbortSignal) => void;
  appendLog: (message: string) => void;
  setMockCvmfs: (fs: Cvmfs | undefined) => void;
  workspace: Workspace;
  localMounts: LocalMountsLike;
  attachDataMountRuntime: (vm: DesktopVmMountLike, signal: AbortSignal) => Promise<void>;
  detachDataMountRuntime: () => Promise<void>;
  refreshDataUsage: () => Promise<void>;
  waitOpfsReady: () => Promise<void>;
}

interface MountFsLike {
  create(
    path: string,
    mode: number,
  ): Promise<{ write(offset: number, data: Uint8Array): Promise<number>; close?(): Promise<void> }>;
}

/**
 * Installs loopback-only hermetic E2E hooks on `window.__neurodeskDesktopE2E`
 * when `index.html` is loaded on `localhost`/`127.0.0.1` with `?e2e=1&noboot=1`.
 * Drives the real production `attachDesktop`, `enableTouchControls`, `enableFolderSharing`,
 * Fit/1:1 scaling, responsive toolbar, and sanitized diagnostics collector without booting a VM.
 */
export function installDesktopE2EHooks(host: DesktopE2EHost): void {
  const session = new AbortController();
  let currentMode = { width: 1280, height: 720 };
  const displaySizes: Array<{ width: number; height: number }> = [];
  const execCalls: Array<{ program: string; args: string[] }> = [];
  const mountHistory: Array<{ path: string; readOnly: boolean; action: "mount" | "unmount" }> = [];

  let activeMount:
    | { path: string; readOnly: boolean; fs: MountFsLike; handle: { mounted: boolean } }
    | undefined;
  const queuedMountErrors: Array<string | null> = [];
  let nextUnmountError: string | undefined;
  let pendingMountGate:
    | { promise: Promise<void>; release: () => void; entered: boolean }
    | undefined;

  const fakeVm = {
    display: {
      get mode() {
        return currentMode;
      },
    },
    frameSeq: 1,
    frame: (buf: Uint8ClampedArray) => {
      buf.fill(32);
      return true;
    },
    requestFrame: () => {},
    updateDisplaySize: (sz: { width: number; height: number }) => {
      displaySizes.push({ ...sz });
      currentMode = { ...sz };
    },
    evdev: {
      moveTo: () => {},
      tabletButton: () => {},
      tabletWheel: () => {},
      key: () => {},
    },
    exec: async (program: string, args: string[] = []) => {
      execCalls.push({ program, args: [...args] });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    mount: async (path: string, fs: unknown, opts?: { readOnly?: boolean }) => {
      if (pendingMountGate) {
        const gate = pendingMountGate;
        gate.entered = true;
        await gate.promise;
      }
      const nextErr = queuedMountErrors.shift();
      if (nextErr) {
        throw new Error(nextErr);
      }
      const readOnly = Boolean(opts?.readOnly);
      const handle = {
        path,
        mounted: true,
        async unmount() {
          if (nextUnmountError) {
            const msg = nextUnmountError;
            nextUnmountError = undefined;
            throw new Error(msg);
          }
          handle.mounted = false;
          mountHistory.push({ path, readOnly, action: "unmount" });
          if (activeMount?.handle === handle) {
            activeMount = undefined;
          }
        },
      };
      activeMount = { path, readOnly, fs: fs as MountFsLike, handle };
      mountHistory.push({ path, readOnly, action: "mount" });
      return handle;
    },
  } as unknown as WorkerKernel;

  const canvas = host.attachDesktopDisplay(fakeVm, session.signal);
  host.activateDesktopSessionUi(fakeVm, canvas, session.signal);
  void host.attachDataMountRuntime(fakeVm, session.signal).catch(() => {});

  const api = {
    getState() {
      return {
        currentMode: { ...currentMode },
        displaySizes: displaySizes.map((s) => ({ ...s })),
        execCalls: execCalls.map((c) => ({ program: c.program, args: [...c.args] })),
        mountHistory: mountHistory.map((m) => ({ ...m })),
        activeMount: activeMount ? { path: activeMount.path, readOnly: activeMount.readOnly } : null,
        localDataMounts: host.localMounts.entries(),
      };
    },
    async writeDataFile(relPath: string, text: string) {
      await host.waitOpfsReady();
      await host.workspace.write(relPath, new TextEncoder().encode(text));
      await host.refreshDataUsage();
    },
    async listDataFiles(): Promise<string[]> {
      await host.waitOpfsReady();
      return host.workspace.find(/./);
    },
    async waitOpfsReady(): Promise<void> {
      await host.waitOpfsReady();
    },
    async refreshDataUsage(): Promise<void> {
      await host.refreshDataUsage();
    },
    queueMountOutcomes(errors: Array<string | null>) {
      queuedMountErrors.push(...errors);
    },
    setNextUnmountError(msg: string | undefined) {
      nextUnmountError = msg;
    },
    holdNextMount() {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      pendingMountGate = { promise, release, entered: false };
    },
    isMountHeld() {
      return Boolean(pendingMountGate?.entered);
    },
    releaseHeldMount() {
      const gate = pendingMountGate;
      pendingMountGate = undefined;
      gate?.release();
    },
    async tryWriteMounted(relPath: string, content: string): Promise<{ ok: true } | { ok: false; code?: string; message: string }> {
      if (!activeMount) {
        return { ok: false, message: "No active mount" };
      }
      try {
        const clean = relPath.startsWith("/") ? relPath : `/${relPath}`;
        const file = await activeMount.fs.create(clean, 0o644);
        try {
          await file.write(0, new TextEncoder().encode(content));
        } finally {
          await file.close?.();
        }
        return { ok: true };
      } catch (err) {
        const code = err && typeof err === "object" ? String((err as { code?: unknown }).code ?? "") : undefined;
        return { ok: false, code: code || undefined, message: err instanceof Error ? err.message : String(err) };
      }
    },
    setMockCvmfs(spec: {
      mode?: "online" | "offline" | "cached-lagging";
      revision?: number;
      mirror?: string;
      laggingMirrors?: Array<{ mirror: string; revision: number }>;
    }) {
      host.setMockCvmfs({
        mode: spec.mode ?? "online",
        snapshot: { revision: spec.revision ?? 71291, rootCatalog: "abc", timestamp: Date.now() },
        mirror: spec.mirror,
        laggingMirrors: spec.laggingMirrors ?? [],
      } as unknown as Cvmfs);
    },
    appendSessionLog(text: string) {
      host.appendLog(text);
    },
    dispose() {
      session.abort();
      void host.detachDataMountRuntime().catch(() => {});
    },
  };

  (window as unknown as { __neurodeskDesktopE2E?: typeof api }).__neurodeskDesktopE2E = api;
}
