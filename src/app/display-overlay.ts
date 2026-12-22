import type { WorkerKernel } from "unkernel/web";
import type { ContainerRuntime, RunResult } from "../container/runtime.ts";
import type { XServer, XWindow } from "../container/xserver.ts";
import { displayView, type DisplayView, type DisplayViewOptions } from "./display-tab.ts";

export interface DisplayLaunchOptions {
  /** Optional async pre-spawn validation (re-checked after X11 + container root boot). */
  beforeSpawn?: () => Promise<void> | void;
  /** Optional synchronous guard checked right before and after `vm.spawn`. */
  assertReady?: () => void;
  /** Optional async post-spawn validation (kills spawned process on failure). */
  afterSpawn?: () => Promise<void> | void;
}

export interface DisplayOverlayHost {
  isOpen(): boolean;
  openForRuntime(runtime: ContainerRuntime, expectedEpoch?: number): Promise<{ state: string; imageMiB: number }>;
  openWithMock(vm: WorkerKernel, x: XServer): void;
  launchApp(
    runtime: ContainerRuntime,
    build: string,
    exec: string,
    args: string[],
    expectedEpoch?: number,
    launchOptions?: DisplayLaunchOptions,
  ): Promise<{ started: boolean }>;
  stopDisplay(runtime?: ContainerRuntime): Promise<void>;
  restartDisplay(runtime: ContainerRuntime): Promise<void>;
  close(): void;
  dispose(): void;
}

export type DisplayViewFactory = (
  vm: WorkerKernel,
  x: XServer,
  onWindows: (windows: XWindow[]) => void,
  options?: DisplayViewOptions,
) => DisplayView;

export interface DisplayOverlayHostOptions {
  /** Value for `data-testid` on the overlay container (default `"display-overlay"`). */
  testId?: string;
  /** CSS `inset` positioning for the floating overlay (default `"42px 12px 12px 12px"`). */
  inset?: string;
  onStatus: (text: string, state?: "" | "ready" | "failed") => void;
  onVisibilityChange?: (open: boolean) => void;
  onDisplayStop?: () => void;
  /** Optional view factory seam for zero-DOM unit tests (defaults to `displayView`). */
  createView?: DisplayViewFactory;
}

const STYLE_ELEMENT_ID = "nd-display-overlay-style";

/**
 * Shared lazy-loaded parent-page X11 Display overlay reused by `jupyter.html`
 * and `vscode.html`. Renders `displayView()` in the host page so pointer,
 * keyboard, resize, and rAF loops run cleanly without pulling display or
 * X server code into either entry's static startup bundle.
 */
export function createDisplayOverlayHost(options: DisplayOverlayHostOptions): DisplayOverlayHost {
  const viewFactory = options.createView ?? displayView;
  const testId = options.testId ?? "display-overlay";
  const inset = options.inset ?? "42px 12px 12px 12px";

  let overlay: HTMLDivElement | undefined;
  let view: DisplayView | undefined;
  let activeRuntime: ContainerRuntime | undefined;
  let open = false;
  const launchStatuses = new Set<{
    view: DisplayView;
    token: number;
    runtime: ContainerRuntime;
    epoch: number;
  }>();

  const clearInvalidatedLaunchStatuses = (target: ContainerRuntime | undefined) => {
    if (!target) return;
    for (const entry of [...launchStatuses]) {
      if (entry.runtime === target && entry.epoch !== target.displayEpoch) {
        entry.view.clearStatus(entry.token);
        launchStatuses.delete(entry);
      }
    }
  };

  const ensureOverlayStyles = () => {
    if (typeof document === "undefined") return;
    if (document.getElementById(STYLE_ELEMENT_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ELEMENT_ID;
    style.textContent = `
      .nd-display-overlay {
        position: fixed;
        inset: var(--nd-display-overlay-inset, 42px 12px 12px 12px);
        z-index: 9000;
        display: flex;
        flex-direction: column;
        background: #0d1117;
        border: 1px solid #30363d;
        border-radius: 8px;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
        overflow: hidden;
        color: #e6edf3;
        font: 12px/1.4 system-ui, -apple-system, sans-serif;
      }
      .nd-display-overlay[hidden] { display: none; }
      .nd-display-overlay .panel { display: flex; flex-direction: column; flex: 1; min-height: 0; }
      .nd-display-overlay .panel-bar {
        display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
        padding: 6px 10px; background: #161b22; border-bottom: 1px solid #30363d;
      }
      .nd-display-overlay .display-status {
        flex: 1 1 180px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #c9d1d9;
      }
      .nd-display-overlay .display-controls { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }
      .nd-display-overlay .display-controls button {
        padding: 3px 8px; border: 1px solid #30363d; border-radius: 4px;
        background: #21262d; color: #e6edf3; cursor: pointer; font-size: 11px;
      }
      .nd-display-overlay .display-controls button:hover:not(:disabled) { border-color: #58a6ff; }
      .nd-display-overlay .display-controls button:disabled { opacity: 0.45; cursor: default; }
      .nd-display-overlay .display-controls button[aria-pressed="true"] {
        background: #1f3354; border-color: #58a6ff; color: #79c0ff;
      }
      .nd-display-overlay .display-host {
        position: relative; flex: 1; min-height: 0; display: grid; place-items: center;
        overflow: hidden; container-type: size; background: #000;
      }
      .nd-display-overlay .display-host.scale-native { overflow: auto; place-items: start; }
      .nd-display-overlay .display-screen {
        max-width: 100cqw; max-height: 100cqh;
        width: min(100cqw, calc(100cqh * var(--screen-aspect, 1.6)));
        height: auto; cursor: default; touch-action: none; outline: none;
      }
      .nd-display-overlay .display-host.scale-native .display-screen {
        max-width: none; max-height: none; width: var(--screen-css-w, auto); height: var(--screen-css-h, auto);
      }
      .nd-display-overlay .display-panel:fullscreen { background: #000; }
    `;
    document.head.append(style);
  };

  const setOpen = (next: boolean) => {
    const changed = open !== next;
    open = next;
    if (overlay) overlay.hidden = !next;
    if (next) view?.shown?.();
    else view?.hidden?.();
    if (changed) options.onVisibilityChange?.(next);
  };

  const mountView = (
    vm: WorkerKernel,
    x: XServer,
    callbacks: { onStop?: () => Promise<void>; onRestart?: () => Promise<void> } = {},
  ) => {
    ensureOverlayStyles();
    if (view) {
      view.dispose?.();
      view = undefined;
    }
    launchStatuses.clear();
    if (typeof document !== "undefined" && !overlay) {
      overlay = document.createElement("div");
      overlay.className = "nd-display-overlay";
      overlay.dataset.testid = testId;
      overlay.style.setProperty("--nd-display-overlay-inset", inset);
      overlay.hidden = true;
      document.body.append(overlay);
    }
    const handleWindows = (_windows: XWindow[]) => {};
    let mountedView: DisplayView | undefined;
    mountedView = viewFactory(vm, x, handleWindows, {
      onStop: callbacks.onStop,
      onRestart: callbacks.onRestart,
      onNotify: (msg, kind) => {
        if (disposed || view !== mountedView) return;
        options.onStatus(msg, kind === "error" ? "failed" : "ready");
      },
      onClose: () => {
        if (disposed || view !== mountedView) return;
        setOpen(false);
      },
    });
    view = mountedView;
    if (overlay && view.element) {
      overlay.replaceChildren(view.element);
    }
    setOpen(true);
  };

  let disposed = false;

  const assertNotDisposed = () => {
    if (disposed) {
      throw new DOMException("Display host was disposed.", "AbortError");
    }
  };

  const host: DisplayOverlayHost = {
    isOpen: () => !disposed && open,

    openWithMock(vm: WorkerKernel, x: XServer): void {
      if (disposed) return;
      activeRuntime = undefined;
      mountView(vm, x);
    },

    async openForRuntime(
      runtime: ContainerRuntime,
      expectedEpoch?: number,
    ): Promise<{ state: string; imageMiB: number }> {
      assertNotDisposed();
      if (!runtime.hasDisplay) {
        throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
      }
      const startEpoch = expectedEpoch ?? runtime.displayEpoch;
      const x = await runtime.xserver();
      assertNotDisposed();
      if (runtime.displayEpoch !== startEpoch) {
        throw new DOMException("Display was stopped or restarted during startup.", "AbortError");
      }
      if (!view || activeRuntime !== runtime) {
        activeRuntime = runtime;
        mountView(runtime.kernel as WorkerKernel, x, {
          onStop: () => {
            options.onDisplayStop?.();
            return host.stopDisplay(runtime);
          },
          onRestart: () => host.restartDisplay(runtime),
        });
      } else {
        setOpen(true);
      }
      if (!x.running) {
        const startView = view;
        const startToken = startView?.status("Starting the X server…");
        try {
          await x.start();
        } finally {
          startView?.clearStatus(startToken);
        }
        assertNotDisposed();
        if (runtime.displayEpoch !== startEpoch) {
          throw new DOMException("Display was stopped or restarted during startup.", "AbortError");
        }
      }
      assertNotDisposed();
      view?.refreshStatus();
      return { state: x.state, imageMiB: x.imageMiB() };
    },

    async launchApp(
      runtime: ContainerRuntime,
      build: string,
      exec: string,
      args: string[],
      expectedEpoch?: number,
      launchOptions?: DisplayLaunchOptions,
    ): Promise<{ started: boolean }> {
      assertNotDisposed();
      const launchEpoch = expectedEpoch ?? runtime.displayEpoch;
      await host.openForRuntime(runtime, launchEpoch);
      assertNotDisposed();
      if (runtime.displayEpoch !== launchEpoch) {
        throw new DOMException("Display was stopped or restarted during app launch.", "AbortError");
      }
      const launchView = view;
      const launchToken = launchView?.status(`Starting ${exec}…`);
      const launchEntry =
        launchView && launchToken !== undefined
          ? { view: launchView, token: launchToken, runtime, epoch: launchEpoch }
          : undefined;
      if (launchEntry) launchStatuses.add(launchEntry);
      const clearLaunchStatus = () => {
        if (launchEntry) launchStatuses.delete(launchEntry);
        launchView?.clearStatus(launchToken);
      };
      let exited: Promise<RunResult>;
      let kill: (() => void) | undefined;
      try {
        ({ exited, kill } = await runtime.launch(build, exec, args, {
          beforeSpawn: launchOptions?.beforeSpawn,
          assertReady: () => {
            assertNotDisposed();
            launchOptions?.assertReady?.();
          },
          afterSpawn: launchOptions?.afterSpawn,
        }));
      } catch (err) {
        clearLaunchStatus();
        throw err;
      }
      if (disposed) {
        try { kill?.(); } catch {}
        clearLaunchStatus();
        throw new DOMException("Display host was disposed.", "AbortError");
      }
      void exited.then(
        (res) => {
          clearLaunchStatus();
          if (disposed || runtime.displayEpoch !== launchEpoch) return;
          if (res.exitCode !== 0) {
            options.onStatus(`GUI app "${exec}" exited with code ${res.exitCode}.`, "failed");
          }
        },
        (err) => {
          clearLaunchStatus();
          if (disposed || runtime.displayEpoch !== launchEpoch) return;
          options.onStatus(`GUI app failed: ${err instanceof Error ? err.message : String(err)}`, "failed");
        },
      );
      return { started: true };
    },

    async stopDisplay(runtime?: ContainerRuntime): Promise<void> {
      const target = runtime ?? activeRuntime;
      try {
        if (target) {
          await target.stopDisplay();
        }
      } finally {
        clearInvalidatedLaunchStatuses(target);
        if (!disposed) view?.refreshStatus();
      }
    },

    async restartDisplay(runtime: ContainerRuntime): Promise<void> {
      assertNotDisposed();
      try {
        await runtime.restartDisplay();
      } finally {
        clearInvalidatedLaunchStatuses(runtime);
        if (!disposed) view?.refreshStatus();
      }
    },

    close(): void {
      setOpen(false);
    },

    dispose(): void {
      disposed = true;
      setOpen(false);
      launchStatuses.clear();
      view?.dispose?.();
      view = undefined;
      activeRuntime = undefined;
      overlay?.remove();
      overlay = undefined;
    },
  };

  return host;
}
