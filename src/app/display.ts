import type { WorkerKernel } from "unkernel/web";
import type { XServer, XWindow } from "../container/xserver.ts";
import { attachDesktop } from "../display.ts";
import type { View } from "./viewers.ts";

export interface DisplayView extends View {
  /** Shows a line of status in the bar (empty: the window list). */
  status(text: string): void;
}

/**
 * The X screen of the container runtime in a tab: the kernel's display (its
 * GPU scanout where there is one) on a canvas, with keyboard, mouse, wheel
 * and resize, as on the desktop page.
 */
export function displayView(vm: WorkerKernel, x: XServer, onWindows: (windows: XWindow[]) => void): DisplayView {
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
  const render = () => {
    if (statusText) note.textContent = statusText;
    else if (!x.running) note.textContent = "The X server starts with the first graphical app.";
    else note.textContent = windows.length
      ? `DISPLAY=:0 · ${windows.map((window) => window.title || window.id).join(" · ")}`
      : "DISPLAY=:0 · no windows yet: launch an app, or start one from the terminal";
  };
  // Windows opened from the terminal show up here too.
  const poll = async () => {
    if (session.signal.aborted) return;
    if (x.running) {
      try {
        const now = await x.windows();
        if (now.map((w) => w.id + w.title).join() !== windows.map((w) => w.id + w.title).join()) {
          // A new window ends the "starting" note.
          if (now.length > windows.length) statusText = "";
          windows = now;
          render();
          onWindows(now);
        }
      } catch {}
    }
    setTimeout(() => void poll(), 2500);
  };
  void poll();
  render();

  return {
    element,
    status(text) {
      statusText = text;
      render();
    },
    focus: () => canvas.focus(),
    shown: () => canvas.focus(),
    dispose: () => session.abort(),
  };
}
