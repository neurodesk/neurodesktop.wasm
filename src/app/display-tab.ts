import type { WorkerKernel } from "unkernel/web";
import type { XServer, XWindow } from "../container/xserver.ts";
import { attachDesktop, desktopSize } from "../display.ts";
import type { View } from "./viewers.ts";

export type DisplayScaleMode = "fit" | "1:1";

export interface DisplayView extends View {
  /** Shows a line of status in the bar (empty: the window list); returns an ownership token. */
  status(text: string): number;
  /** Clears the status line only if `token` still owns the current status text. */
  clearStatus(token: number | undefined): void;
  getScaleMode(): DisplayScaleMode;
  setScaleMode(mode: DisplayScaleMode): void;
  refreshStatus(): void;
}

export interface DisplayViewOptions {
  onStop?: () => Promise<void>;
  onRestart?: () => Promise<void>;
  onPasteText?: (text: string, signal?: AbortSignal) => Promise<void>;
  onNotify?: (message: string, kind?: "info" | "error") => void;
  onClose?: () => void;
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

function openPasteDialog(
  onSubmit: (text: string) => Promise<void>,
  onNotify?: (msg: string, kind?: "info" | "error") => void,
): void {
  const dialog = document.createElement("dialog");
  dialog.className = "ask display-paste-dialog";
  dialog.dataset.testid = "display-paste-dialog";

  const heading = document.createElement("p");
  heading.textContent = "Paste text into the focused X11 window (typed via xdotool; max 8 KiB):";

  const textarea = document.createElement("textarea");
  textarea.rows = 4;
  textarea.placeholder = "Enter or paste text to send to the focused GUI window…";
  textarea.dataset.testid = "display-paste-input";
  textarea.style.cssText =
    "width:100%;min-width:280px;box-sizing:border-box;margin:6px 0 10px;padding:6px 8px;font-family:var(--mono, monospace);font-size:12px;";

  const buttons = document.createElement("div");
  buttons.className = "ask-buttons";

  const readClip = document.createElement("button");
  readClip.type = "button";
  readClip.textContent = "Read Clipboard";
  readClip.dataset.testid = "display-paste-read-clipboard";
  readClip.addEventListener("click", () => {
    void (async () => {
      try {
        if (!navigator.clipboard?.readText) {
          onNotify?.("Clipboard read API is unavailable in this browser; paste manually into the box.", "info");
          return;
        }
        textarea.value = await navigator.clipboard.readText();
        textarea.focus();
      } catch (err) {
        onNotify?.(`Clipboard read blocked: ${err instanceof Error ? err.message : String(err)}`, "info");
      }
    })();
  });

  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";

  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "primary";
  submit.textContent = "Type into X11";
  submit.dataset.testid = "display-paste-submit";

  const close = () => {
    if (dialog.open) dialog.close();
    dialog.remove();
  };

  cancel.addEventListener("click", close);
  submit.addEventListener("click", () => {
    const text = textarea.value;
    close();
    if (!text) return;
    void onSubmit(text).catch((err) => {
      onNotify?.(`Paste into X11 failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    });
  });
  dialog.addEventListener("cancel", (ev) => {
    ev.preventDefault();
    close();
  });
  dialog.addEventListener("click", (ev) => {
    if (ev.target === dialog) close();
  });

  buttons.append(readClip, cancel, submit);
  dialog.append(heading, textarea, buttons);
  document.body.append(dialog);
  if (typeof dialog.showModal === "function") dialog.showModal();
  textarea.focus();
}

/**
 * The X screen of the container runtime in a tab or overlay: the kernel's display
 * (its GPU scanout where there is one) on a canvas, with keyboard, mouse, wheel,
 * Fit/1:1 HiDPI scaling, fullscreen, clipboard paste helper, and Stop/Restart X11 controls.
 */
export function displayView(
  vm: WorkerKernel,
  x: XServer,
  onWindows: (windows: XWindow[]) => void,
  options: DisplayViewOptions = {},
): DisplayView {
  const element = document.createElement("div");
  element.className = "panel display-panel";
  element.dataset.testid = "display-panel";

  const bar = document.createElement("div");
  bar.className = "panel-bar display-bar";

  const note = document.createElement("code");
  note.className = "display-status";
  note.dataset.testid = "display-status";
  note.textContent = "Starting the X server…";

  const controls = document.createElement("div");
  controls.className = "display-controls";

  const makeBtn = (label: string, title: string, testId: string): HTMLButtonElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    btn.title = title;
    btn.dataset.testid = testId;
    return btn;
  };

  const scaleBtn = makeBtn("Fit", "Toggle Fit to pane vs 1:1 HiDPI pixel scaling", "display-scale-toggle");
  scaleBtn.setAttribute("aria-pressed", "false");

  const fullscreenBtn = makeBtn("Fullscreen", "Toggle fullscreen X11 display", "display-fullscreen");
  fullscreenBtn.setAttribute("aria-pressed", "false");

  const copyEnvBtn = makeBtn("Copy DISPLAY", "Copy DISPLAY=:0 to clipboard", "display-copy-env");
  const pasteBtn = makeBtn("Paste…", "Type text into the focused X11 window", "display-paste");
  const restartBtn = makeBtn("Restart X11", "Cleanly stop and restart the X server", "display-restart");
  const stopBtn = makeBtn("Stop X11", "Stop Xorg/Openbox and release desktop image mounts", "display-stop");

  controls.append(scaleBtn, fullscreenBtn, copyEnvBtn, pasteBtn, restartBtn, stopBtn);
  if (options.onClose) {
    const closeBtn = makeBtn("×", "Close Display overlay", "display-close");
    closeBtn.addEventListener("click", () => options.onClose?.());
    controls.append(closeBtn);
  }

  bar.append(note, controls);

  const host = document.createElement("div");
  host.className = "display-host";
  const canvas = document.createElement("canvas");
  canvas.className = "display-screen";
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "X display of the containers");
  host.append(canvas);
  element.append(bar, host);

  let scaleMode: DisplayScaleMode = "fit";
  let statusText = "";
  let statusGen = 0;
  const setStatusText = (text: string): number => {
    statusText = text;
    return ++statusGen;
  };
  let windows: XWindow[] = [];
  let tabActive = true;
  let lifecycleBusy = false;
  let pasteController: AbortController | undefined;

  const session = new AbortController();
  const desktop = attachDesktop(vm, canvas, session.signal, {
    resized: (signal) => x.resized(signal),
    size: (h) => desktopSize(h, { scaleMode }),
    // Use the actual positive devicePixelRatio as CSS divisor (including <1 zoomed-out
    // and >2 HiDPI displays) so 1 framebuffer pixel maps to 1 physical screen pixel.
    dpr: () =>
      scaleMode === "1:1" &&
      typeof window !== "undefined" &&
      Number.isFinite(window.devicePixelRatio) &&
      window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1,
  });

  const syncControlStates = () => {
    const running = x.running;
    const isStopped = x.state === "stopped";
    const hasBusyMount = Boolean((x as { hasActiveMount?: boolean }).hasActiveMount);
    if (pasteController) {
      pasteBtn.textContent = "Cancel Paste";
      pasteBtn.disabled = false;
    } else {
      pasteBtn.textContent = "Paste…";
      pasteBtn.disabled = !running || lifecycleBusy;
    }
    stopBtn.disabled = (!running && x.state !== "starting" && !hasBusyMount) || lifecycleBusy;
    restartBtn.disabled = isStopped || lifecycleBusy;
  };

  const render = () => {
    syncControlStates();
    const mib = typeof x.imageMiB === "function" ? x.imageMiB() : 0;
    const mibSuffix = mib > 0 ? ` · ${mib} MiB` : "";
    const hasBusyMount = Boolean((x as { hasActiveMount?: boolean }).hasActiveMount);
    if (statusText) {
      note.textContent = statusText;
    } else if (!x.running) {
      note.textContent =
        x.state === "starting"
          ? "Starting the X server…"
          : hasBusyMount
            ? "X11 idle · image mount still busy — click Stop X11 to retry cleanup"
            : "X11 idle · starts with the first graphical app or Restart X11";
    } else {
      note.textContent = windows.length
        ? `DISPLAY=:0${mibSuffix} · ${windows.map((window) => window.title || window.id).join(" · ")}`
        : `DISPLAY=:0${mibSuffix} · no windows yet: launch an app, or start one from the terminal`;
    }
  };

  const setScaleMode = (next: DisplayScaleMode) => {
    scaleMode = next;
    const isNative = next === "1:1";
    host.classList.toggle("scale-native", isNative);
    scaleBtn.textContent = isNative ? "1:1" : "Fit";
    scaleBtn.setAttribute("aria-pressed", String(isNative));
    desktop.requestResize();
  };

  scaleBtn.addEventListener("click", () => {
    setScaleMode(scaleMode === "fit" ? "1:1" : "fit");
    canvas.focus();
  });

  const syncFullscreen = () => {
    const active = typeof document !== "undefined" && document.fullscreenElement === element;
    fullscreenBtn.textContent = active ? "Exit Fullscreen" : "Fullscreen";
    fullscreenBtn.setAttribute("aria-pressed", String(active));
    desktop.requestResize();
  };

  const exitFullscreenIfActive = () => {
    if (typeof document !== "undefined" && document.fullscreenElement === element) {
      void document.exitFullscreen?.().catch(() => {});
    }
  };

  fullscreenBtn.addEventListener("click", () => {
    if (typeof document !== "undefined" && document.fullscreenElement === element) {
      exitFullscreenIfActive();
    } else if (typeof element.requestFullscreen === "function") {
      void element.requestFullscreen().catch((err) => {
        options.onNotify?.(`Fullscreen unavailable: ${err instanceof Error ? err.message : String(err)}`, "info");
      });
    } else {
      options.onNotify?.("Fullscreen is not supported in this browser.", "info");
    }
  });

  copyEnvBtn.addEventListener("click", () => {
    void (async () => {
      try {
        if (!navigator.clipboard?.writeText) {
          options.onNotify?.("DISPLAY=:0 (clipboard API unavailable)", "info");
          return;
        }
        await navigator.clipboard.writeText("DISPLAY=:0");
        options.onNotify?.("Copied DISPLAY=:0 to clipboard.", "info");
      } catch (err) {
        options.onNotify?.(`Could not copy DISPLAY=:0: ${err instanceof Error ? err.message : String(err)}`, "info");
      }
    })();
  });

  pasteBtn.addEventListener("click", () => {
    if (pasteController) {
      pasteController.abort(new DOMException("Paste cancelled", "AbortError"));
      pasteController = undefined;
      syncControlStates();
      options.onNotify?.("Cancelled X11 paste.", "info");
      return;
    }
    if (!x.running) return;
    openPasteDialog(
      async (text) => {
        const ctrl = new AbortController();
        pasteController = ctrl;
        syncControlStates();
        const combined = AbortSignal.any([session.signal, ctrl.signal]);
        try {
          if (options.onPasteText) {
            await options.onPasteText(text, combined);
          } else {
            await x.pasteText(text, combined);
          }
          if (!ctrl.signal.aborted) {
            options.onNotify?.(`Typed ${text.length} character(s) into X11.`, "info");
            canvas.focus();
          }
        } catch (err) {
          if (!ctrl.signal.aborted) throw err;
        } finally {
          if (pasteController === ctrl) pasteController = undefined;
          syncControlStates();
        }
      },
      options.onNotify,
    );
  });

  stopBtn.addEventListener("click", () => {
    if (lifecycleBusy) return;
    pasteController?.abort(new DOMException("X server stopping", "AbortError"));
    pasteController = undefined;
    lifecycleBusy = true;
    const stopToken = setStatusText("Stopping X11…");
    render();
    void (async () => {
      try {
        if (options.onStop) await options.onStop();
        else await x.stop();
        windows = [];
        onWindows([]);
        if (statusGen === stopToken) setStatusText("");
        options.onNotify?.("Stopped X11 server.", "info");
      } catch (err) {
        const retryHint = Boolean((x as { hasActiveMount?: boolean }).hasActiveMount)
          ? " — click Stop X11 to retry cleanup"
          : "";
        setStatusText(`Stop X11 failed: ${err instanceof Error ? err.message : String(err)}${retryHint}`);
        options.onNotify?.(statusText, "error");
      } finally {
        lifecycleBusy = false;
        render();
      }
    })();
  });

  restartBtn.addEventListener("click", () => {
    if (lifecycleBusy) return;
    pasteController?.abort(new DOMException("X server restarting", "AbortError"));
    pasteController = undefined;
    lifecycleBusy = true;
    const restartToken = setStatusText("Restarting X11…");
    render();
    void (async () => {
      try {
        windows = [];
        onWindows([]);
        if (options.onRestart) await options.onRestart();
        else await x.restart();
        if (statusGen === restartToken) setStatusText("");
        options.onNotify?.("Restarted X11 server.", "info");
        canvas.focus();
      } catch (err) {
        setStatusText(`Restart X11 failed: ${err instanceof Error ? err.message : String(err)}`);
        options.onNotify?.(statusText, "error");
      } finally {
        lifecycleBusy = false;
        render();
      }
    })();
  });

  const unsubState = typeof x.onStateChange === "function" ? x.onStateChange(() => render()) : undefined;

  const syncPollMode = () => {
    if (document.hidden) poller.setMode("paused");
    else poller.setMode(tabActive ? "active" : "background");
  };

  const poller = createWindowPoller({
    isRunning: () => x.running,
    pollWindows: (signal) => x.windows(signal),
    onChange: (now, prevCount) => {
      if (now.length > prevCount) setStatusText("");
      windows = now;
      render();
      onWindows(now);
    },
  });

  document.addEventListener("visibilitychange", syncPollMode, { signal: session.signal });
  document.addEventListener("fullscreenchange", syncFullscreen, { signal: session.signal });

  render();

  return {
    element,
    status(text) {
      const token = setStatusText(text);
      render();
      return token;
    },
    clearStatus(token) {
      if (token !== undefined && statusGen === token) {
        setStatusText("");
        render();
      }
    },
    getScaleMode: () => scaleMode,
    setScaleMode,
    refreshStatus: () => render(),
    focus: () => canvas.focus(),
    shown: () => {
      tabActive = true;
      syncPollMode();
      render();
      canvas.focus();
    },
    hidden: () => {
      tabActive = false;
      exitFullscreenIfActive();
      syncPollMode();
    },
    dispose: () => {
      exitFullscreenIfActive();
      pasteController?.abort(new DOMException("Display disposed", "AbortError"));
      pasteController = undefined;
      unsubState?.();
      poller.dispose();
      session.abort();
    },
  };
}
