import type { ContainerRuntime } from "../container/runtime.ts";
import type { DisplayLaunchOptions, DisplayOverlayHost } from "./display-overlay.ts";

export interface DisplayBridgeDeps {
  displayWanted: boolean;
  /** Returns the currently booted runtime if already available (without triggering a boot). */
  getCurrentRuntime: () => ContainerRuntime | undefined;
  /** Boots or returns the active container runtime. */
  ensureRuntime: () => Promise<ContainerRuntime>;
  /** Resolves a container tool/build name to an arm64 build id. */
  resolveBuild: (build: string) => Promise<string>;
  /**
   * Lazily imports and constructs the floating Display overlay host.
   * Receives `onDisplayStop` which must be invoked whenever an overlay UI Stop
   * action runs so queued bridge calls are cancelled cleanly.
   */
  loadHost: (onDisplayStop: () => void) => Promise<DisplayOverlayHost>;
}

export interface DisplayBridgeController {
  displayAvailable(): boolean;
  isOverlayOpen(): boolean;
  /** True only while an active (non-disposed) overlay host is currently mounted on this bridge. */
  isHostLoaded(): boolean;
  /** Loads or returns the memoized overlay host (used by E2E mock hooks). */
  getHost(): Promise<DisplayOverlayHost>;
  openDisplay(): Promise<{ state: string; imageMiB: number }>;
  launchGuiApp(
    build: string,
    exec: string,
    args?: string[],
    launchOptions?: DisplayLaunchOptions,
  ): Promise<{ started: boolean }>;
  stopDisplay(): Promise<void>;
  restartDisplay(): Promise<void>;
  /** Invalidates any in-flight host load and disposes the active overlay host. */
  disposeHost(): void;
}

/**
 * Pure, DOM-free coordinator for lazy X11 Display overlay lifecycle across
 * `jupyter.html` and `vscode.html`.
 *
 * Keeps `displayStopGen`, `hostSessionGen`, and runtime epoch capture in one
 * testable unit without statically referencing display or guest X modules.
 */
export function createDisplayBridge(deps: DisplayBridgeDeps): DisplayBridgeController {
  let host: DisplayOverlayHost | undefined;
  let hostPromise: Promise<DisplayOverlayHost> | undefined;
  let displayStopGen = 0;
  let hostSessionGen = 0;

  const onDisplayStop = () => {
    displayStopGen++;
  };

  const getHost = (): Promise<DisplayOverlayHost> => {
    if (host) return Promise.resolve(host);
    if (!hostPromise) {
      const session = hostSessionGen;
      const pending = deps
        .loadHost(onDisplayStop)
        .then((loaded) => {
          if (session !== hostSessionGen) {
            try {
              loaded.dispose();
            } catch {}
            throw new DOMException("Display host was disposed while loading.", "AbortError");
          }
          host = loaded;
          return loaded;
        })
        .catch((err) => {
          if (hostPromise === pending) hostPromise = undefined;
          throw err;
        });
      hostPromise = pending;
    }
    return hostPromise;
  };

  return {
    displayAvailable(): boolean {
      return deps.displayWanted;
    },

    isOverlayOpen(): boolean {
      return Boolean(host?.isOpen());
    },

    isHostLoaded(): boolean {
      return host !== undefined;
    },

    getHost,

    async openDisplay(): Promise<{ state: string; imageMiB: number }> {
      if (!deps.displayWanted) {
        throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
      }
      const stopGen = displayStopGen;
      const session = hostSessionGen;
      const initialRuntime = deps.getCurrentRuntime();
      const initialEpoch = initialRuntime?.displayEpoch;
      const [run, overlayHost] = await Promise.all([deps.ensureRuntime(), getHost()]);
      if (displayStopGen !== stopGen || hostSessionGen !== session) {
        throw new DOMException("Display was stopped during startup.", "AbortError");
      }
      const expectedEpoch = initialRuntime === run ? initialEpoch : undefined;
      return await overlayHost.openForRuntime(run, expectedEpoch);
    },

    async launchGuiApp(
      build: string,
      exec: string,
      args: string[] = [],
      launchOptions?: DisplayLaunchOptions,
    ): Promise<{ started: boolean }> {
      if (!deps.displayWanted) {
        throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
      }
      const stopGen = displayStopGen;
      const session = hostSessionGen;
      const initialRuntime = deps.getCurrentRuntime();
      const initialEpoch = initialRuntime?.displayEpoch;
      const [resolvedBuild, run, overlayHost] = await Promise.all([
        deps.resolveBuild(build),
        deps.ensureRuntime(),
        getHost(),
      ]);
      if (displayStopGen !== stopGen || hostSessionGen !== session) {
        throw new DOMException("Display was stopped during app launch.", "AbortError");
      }
      const expectedEpoch = initialRuntime === run ? initialEpoch : undefined;
      return await overlayHost.launchApp(run, resolvedBuild, exec, args, expectedEpoch, launchOptions);
    },

    async stopDisplay(): Promise<void> {
      displayStopGen++;
      const currentRuntime = deps.getCurrentRuntime();
      if (host) {
        await host.stopDisplay(currentRuntime);
      } else if (currentRuntime) {
        await currentRuntime.stopDisplay();
      }
    },

    async restartDisplay(): Promise<void> {
      if (!deps.displayWanted) {
        throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
      }
      const stopGen = displayStopGen;
      const session = hostSessionGen;
      const initialRuntime = deps.getCurrentRuntime();
      const initialStopEpoch = initialRuntime?.stopEpoch;
      const [run, overlayHost] = await Promise.all([deps.ensureRuntime(), getHost()]);
      if (
        displayStopGen !== stopGen ||
        hostSessionGen !== session ||
        (initialRuntime === run && run.stopEpoch !== initialStopEpoch)
      ) {
        throw new DOMException("Display restart cancelled by stop", "AbortError");
      }
      await overlayHost.restartDisplay(run);
    },

    disposeHost(): void {
      displayStopGen++;
      hostSessionGen++;
      const prev = host;
      host = undefined;
      hostPromise = undefined;
      try {
        prev?.dispose();
      } catch {}
    },
  };
}
