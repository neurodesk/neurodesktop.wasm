import type { WorkerKernel } from "unkernel/web";
import type { XServer, XWindow } from "../container/xserver.ts";
import { attachDesktop } from "../display.ts";
import type { View } from "./viewers.ts";

export interface DisplayView extends View {
  /** Shows a line of status in the bar (empty: the window list). */
  status(text: string): void;
}

export type WindowPollMode = "active" | "background" | "paused";

export interface WindowPollerOptions {
  isRunning: () => boolean;
  pollWindows: (signal: AbortSignal) => Promise<XWindow[]>;
  onChange: (windows: XWindow[], prevCount: number) => void;
  /** Poll interval when the Display tab is active and document is visible (default 2500ms). */
  intervalMs?: number;
  /** Slower poll interval when the Display tab is in a background tab while the document is visible (default 10000ms). */
  backgroundIntervalMs?: number;
  isDocumentHidden?: () => boolean;
}

export interface WindowPoller {
  /** Switches polling cadence: `"active"` (fast), `"background"` (slow, for open-window toasts), or `"paused"` (stopped). */
  setMode(mode: WindowPollMode): void;
  /** Convenience wrapper: `true` -> `"active"`, `false` -> `"paused"`. */
  setVisible(visible: boolean): void;
  dispose(): void;
}

function windowSignature(windows: readonly XWindow[]): string {
  return windows.map((w) => `${w.id}\0${w.title}`).join("\n");
}

/**
 * Visibility- and disposal-aware window poller.
 * - `"active"`: polls every `intervalMs` (default 2.5s) while the Display tab is visible.
 * - `"background"`: polls every `backgroundIntervalMs` (default 10s) when another tab is
 *   in front so windows started from a terminal (`DISPLAY=:0`) still surface a toast.
 * - `"paused"` (or `document.hidden` / `dispose()`): cancels in-flight queries, clears
 *   timers, and drops any late results after await.
 */
export function createWindowPoller(options: WindowPollerOptions): WindowPoller {
  const intervalMs = options.intervalMs ?? 2500;
  const backgroundIntervalMs = options.backgroundIntervalMs ?? 10_000;
  const isDocHidden = options.isDocumentHidden ?? (() => typeof document !== "undefined" && document.hidden);

  let mode: WindowPollMode = "active";
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: AbortController | undefined;
  let lastSig = "";
  let lastCount = 0;

  const canPoll = () => !disposed && mode !== "paused" && !isDocHidden();
  const currentInterval = () => (mode === "background" ? backgroundIntervalMs : intervalMs);

  const stopPending = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (inFlight) {
      inFlight.abort();
      inFlight = undefined;
    }
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const schedule = () => {
    if (!canPoll() || timer !== undefined || inFlight) return;
    timer = setTimeout(() => {
      timer = undefined;
      void tick();
    }, currentInterval());
  };

  const tick = async () => {
    if (!canPoll() || inFlight) return;
    if (!options.isRunning()) {
      schedule();
      return;
    }
    const ctrl = new AbortController();
    inFlight = ctrl;
    try {
      const now = await options.pollWindows(ctrl.signal);
      if (ctrl.signal.aborted || !canPoll()) return;
      const sig = windowSignature(now);
      if (sig !== lastSig) {
        const prevCount = lastCount;
        lastSig = sig;
        lastCount = now.length;
        options.onChange(now, prevCount);
      }
    } catch {
      // Transient guest query error or cancellation — handled on next tick if still active.
    } finally {
      if (inFlight === ctrl) inFlight = undefined;
      if (canPoll()) schedule();
    }
  };

  void tick();

  const setMode = (next: WindowPollMode) => {
    if (disposed) return;
    const prev = mode;
    mode = next;
    if (!canPoll()) {
      stopPending();
      return;
    }
    if (prev === "paused" || next === "active") {
      clearTimer();
      if (!inFlight) void tick();
    } else if (prev !== next) {
      // Switched from active -> background: reschedule with the slower background cadence.
      clearTimer();
      if (!inFlight) schedule();
    }
  };

  return {
    setMode,
    setVisible(visible: boolean) {
      setMode(visible ? "active" : "paused");
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      mode = "paused";
      stopPending();
    },
  };
}

/**
 * The X screen of the container runtime in a tab: the kernel's display (its
 * GPU scanout where there is one) on a canvas, with keyboard, mouse, wheel
 * and resize, as on the desktop page.
 */
export function displayView(
  vm: WorkerKernel,
  x: XServer,
  onWindows: (windows: XWindow[]) => void,
): DisplayView {
  const element = document.createElement("div");
  element.className = "panel display-panel";
  const bar = document.createElement("div");
  bar.className = "panel-bar";
  const note = document.createElement("code");
  note.textContent = "Starting the X server…";
  bar.append(note);
  const host = document.createElement("div");
  host.className = "display-host";
  const canvas = document.createElement("canvas");
  canvas.className = "display-screen";
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "X display of the containers");
  host.append(canvas);
  element.append(bar, host);

  const session = new AbortController();
  attachDesktop(vm, canvas, session.signal, { resized: (signal) => x.resized(signal) });

  let statusText = "";
  let windows: XWindow[] = [];
  let tabActive = true;

  const render = () => {
    if (statusText) {
      note.textContent = statusText;
    } else if (!x.running) {
      note.textContent = "The X server starts with the first graphical app.";
    } else {
      note.textContent = windows.length
        ? `DISPLAY=:0 · ${windows.map((window) => window.title || window.id).join(" · ")}`
        : "DISPLAY=:0 · no windows yet: launch an app, or start one from the terminal";
    }
  };

  const syncPollMode = () => {
    if (document.hidden) poller.setMode("paused");
    else poller.setMode(tabActive ? "active" : "background");
  };

  const poller = createWindowPoller({
    isRunning: () => x.running,
    pollWindows: (signal) => x.windows(signal),
    onChange: (now, prevCount) => {
      if (now.length > prevCount) statusText = "";
      windows = now;
      render();
      onWindows(now);
    },
  });

  document.addEventListener("visibilitychange", syncPollMode, { signal: session.signal });

  render();

  return {
    element,
    status(text) {
      statusText = text;
      render();
    },
    focus: () => canvas.focus(),
    shown: () => {
      tabActive = true;
      syncPollMode();
      canvas.focus();
    },
    hidden: () => {
      tabActive = false;
      syncPollMode();
    },
    dispose: () => {
      poller.dispose();
      session.abort();
    },
  };
}
