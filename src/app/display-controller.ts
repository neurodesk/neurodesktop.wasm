import type { WorkerKernel } from "unkernel/web";
import type { ContainerRuntime, LaunchOptions, RunResult } from "../container/runtime.ts";
import type { XServer } from "../container/xserver.ts";
import type { DisplayView } from "./display-tab.ts";
import { errorText } from "./dom.ts";
import type { TabManager } from "./tabs.ts";
import { toast } from "./ui.ts";

export const DISPLAY_TAB = "\0display";

export interface DisplayControllerHost {
  tabs: TabManager;
  getRuntime: () => ContainerRuntime | undefined;
  appendLog: (message: string) => void;
}

/**
 * Manages `containers.html`'s lazy X11 Display tab, display-epoch-guarded startup
 * and GUI app launching, and window notifications.
 */
export class DisplayController {
  private readonly host: DisplayControllerHost;
  private display: DisplayView | undefined;
  private openingDisplay: Promise<DisplayView | undefined> | undefined;
  private knownWindows = new Set<string>();

  constructor(host: DisplayControllerHost) {
    this.host = host;
  }

  onTabClosed(path: string): void {
    if (path === DISPLAY_TAB) {
      this.display = undefined;
    }
  }

  /**
   * Computes initial virtio-gpu dimensions without statically importing `src/display.ts`
   * (which depends on `unkernel/web` input helpers and stays in the lazy display-tab chunk).
   */
  initialDisplaySize(): { width: number; height: number } {
    const width = Math.max(1, this.host.tabs.tabPanels.clientWidth);
    const height = Math.max(1, this.host.tabs.tabPanels.clientHeight);
    const cap = Math.min(1440 / width, 900 / height);
    const scale = Math.min(1, cap);
    return {
      width: Math.max(640, Math.round(width * scale)),
      height: Math.max(480, Math.round(height * scale)),
    };
  }

  async mountDisplayTabWith(
    vm: WorkerKernel,
    x: XServer,
    callbacks: { onStop?: () => Promise<void>; onRestart?: () => Promise<void> } = {},
  ): Promise<DisplayView> {
    if (this.display && this.host.tabs.tabs.has(DISPLAY_TAB)) {
      this.host.tabs.closeTab(DISPLAY_TAB);
    }
    const { displayView } = await import("./display-tab.ts");
    const view = displayView(
      vm,
      x,
      (windows) => {
        const fresh = windows.filter((window) => !this.knownWindows.has(window.id));
        this.knownWindows = new Set(windows.map((window) => window.id));
        if (fresh.length && this.host.tabs.activeTab !== DISPLAY_TAB) {
          toast(`${fresh[0].title || "A window"} opened on the display.`, "info", {
            label: "Show",
            run: () => void this.openDisplay(),
          });
        }
      },
      {
        onStop: callbacks.onStop,
        onRestart: callbacks.onRestart,
        onNotify: (msg, kind) => toast(msg, kind),
      },
    );
    this.display = view;
    this.host.tabs.openPanelTab({
      key: DISPLAY_TAB,
      label: "▣ Display",
      title: "The X display of graphical apps (DISPLAY=:0 in every container)",
      closeTitle: "Close (apps keep running)",
      panel: view.element,
      view,
    });
    return view;
  }

  async openDisplay(): Promise<DisplayView | undefined> {
    const runtime = this.host.getRuntime();
    if (!runtime?.hasDisplay) return undefined;
    if (this.display && this.host.tabs.tabs.has(DISPLAY_TAB)) {
      this.host.tabs.activate(DISPLAY_TAB);
      return this.display;
    }
    if (this.openingDisplay) return this.openingDisplay;
    const currentRuntime = runtime;
    const opening = (async () => {
      const x = await currentRuntime.xserver();
      if (this.host.getRuntime() !== currentRuntime) return undefined;
      if (this.display && this.host.tabs.tabs.has(DISPLAY_TAB)) {
        this.host.tabs.activate(DISPLAY_TAB);
        return this.display;
      }
      return await this.mountDisplayTabWith(currentRuntime.kernel as WorkerKernel, x, {
        onStop: async () => {
          this.knownWindows.clear();
          await currentRuntime.stopDisplay();
        },
        onRestart: async () => {
          this.knownWindows.clear();
          await currentRuntime.restartDisplay();
        },
      });
    })().finally(() => {
      if (this.openingDisplay === opening) this.openingDisplay = undefined;
    });
    this.openingDisplay = opening;
    return opening;
  }

  async startDisplay(): Promise<void> {
    const currentRuntime = this.host.getRuntime();
    if (!currentRuntime?.hasDisplay) return;
    const startEpoch = currentRuntime.displayEpoch;
    let view: DisplayView | undefined;
    try {
      view = await this.openDisplay();
      if (!view || this.host.getRuntime() !== currentRuntime || !currentRuntime.hasDisplay) return;
      if (currentRuntime.displayEpoch !== startEpoch) return;
      const x = await currentRuntime.xserver();
      if (currentRuntime.displayEpoch !== startEpoch) return;
      if (x.running) return;
      view.status("Starting the X server…");
      await x.start();
      if (currentRuntime.displayEpoch !== startEpoch) return;
      view.status("");
    } catch (error) {
      if (currentRuntime.displayEpoch !== startEpoch) return;
      const msg = errorText(error);
      view?.status(`The X server failed: ${msg}`);
      if (!view) toast(`The X server failed: ${msg}`);
      this.host.appendLog(`${msg}\n`);
    }
  }

  async launchApp(
    build: string,
    label: string,
    exec: string,
    args: string[],
    launchOptions?: LaunchOptions,
    expectedEpoch?: number,
  ): Promise<void> {
    const currentRuntime = this.host.getRuntime();
    if (!currentRuntime?.hasDisplay) return;
    const launchEpoch = expectedEpoch ?? currentRuntime.displayEpoch;
    let view: DisplayView | undefined;
    let settled = false;
    try {
      if (currentRuntime.displayEpoch !== launchEpoch) return;
      view = await this.openDisplay();
      if (this.host.getRuntime() !== currentRuntime || !currentRuntime.hasDisplay) return;
      if (currentRuntime.displayEpoch !== launchEpoch) return;
      const x = await currentRuntime.xserver();
      if (currentRuntime.displayEpoch !== launchEpoch) return;
      view?.status(x.running ? `Starting ${label}…` : "Starting the X server…");
      const started = currentRuntime.launch(build, exec, args, launchOptions);
      const updateStartingStatus = () => {
        if (!settled && currentRuntime.displayEpoch === launchEpoch) {
          view?.status(
            `Starting ${label}… The first start downloads it from CVMFS (see the counter at the top): large apps such as FSLeyes take 10 minutes or more.`,
          );
        }
      };
      const unsubState = x.onStateChange((state) => {
        if (state === "running") {
          unsubState();
          updateStartingStatus();
        }
      });
      if (x.running) {
        unsubState();
        updateStartingStatus();
      }
      let exited: Promise<RunResult>;
      try {
        ({ exited } = await started);
      } finally {
        unsubState();
      }
      void exited.then(
        (result) => {
          settled = true;
          if (currentRuntime.displayEpoch !== launchEpoch) return;
          view?.status("");
          if (result.exitCode !== 0) {
            const detail = (result.stderr || result.stdout).trim().split("\n").slice(-6).join("\n");
            toast(`${label} exited with code ${result.exitCode}.${detail ? ` ${detail}` : ""}`);
            const renderedCmd = args.length ? `${exec} ${args.join(" ")}` : exec;
            this.host.appendLog(`$ ${renderedCmd}\n${result.stdout}${result.stderr}[exit ${result.exitCode}]\n`);
          }
        },
        (error) => {
          settled = true;
          if (currentRuntime.displayEpoch !== launchEpoch) return;
          toast(`${label}: ${errorText(error)}`);
        },
      );
    } catch (error) {
      settled = true;
      if (currentRuntime.displayEpoch !== launchEpoch) return;
      const msg = errorText(error);
      view?.status(`Could not start ${label}: ${msg}`);
      toast(`Could not start ${label}: ${msg}`);
    }
  }
}
