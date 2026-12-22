import type { Workspace } from "../app/files.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import type { TrafficStats } from "../container/traffic.ts";
import type { DiskCache } from "../cvmfs/cache.ts";
import type { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import type { AppInfo, Catalogue } from "./containers.ts";

const DEFAULT_TOOL = "niimath";

function initialDisplaySize(): { width: number; height: number } {
  const width = Math.max(1, window.innerWidth - 24);
  const height = Math.max(1, window.innerHeight - 62);
  const cap = Math.min(1440 / width, 900 / height);
  const scale = Math.min(1, cap);
  return {
    width: Math.max(640, Math.round(width * scale)),
    height: Math.max(480, Math.round(height * scale)),
  };
}

async function loadApps(started: ContainerRuntime): Promise<Record<string, AppInfo>> {
  try {
    const path = "/neurocommand/neurodesk/apps.json";
    const size = (await started.cvmfs.getattr(path)).size ?? 0;
    const file = await started.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
    return JSON.parse(new TextDecoder().decode(await file.read(0, size)));
  } catch {
    return {};
  }
}

export interface VsCodeRuntimeSessionOptions {
  workspace: Workspace;
  localMounts: LazyLocalMounts;
  noboot: boolean;
  displayWanted: boolean;
}

export interface VsCodeRuntimeSession {
  readonly runtime: Promise<ContainerRuntime>;
  readonly catalogue: Promise<Catalogue>;
  readonly defaultBuild: { id: string };
  readonly startedAt: number;
  getCurrentRuntime(): ContainerRuntime | undefined;
  getActiveDiskCache(): DiskCache | undefined;
  getLog(): readonly string[];
  setTrafficSink(sink: (stats: TrafficStats) => void): void;
}

/**
 * Owns `vscode.html`'s lazy Linux VM / CVMFS runtime promise, `apps.json` catalogue,
 * default terminal build, kernel log buffer, active disk cache, and traffic reporting.
 */
export function createVsCodeRuntimeSession(options: VsCodeRuntimeSessionOptions): VsCodeRuntimeSession {
  const { workspace, localMounts, noboot, displayWanted } = options;
  let reportTraffic: (stats: TrafficStats) => void = () => {};
  const log: string[] = [];
  let activeDiskCache: DiskCache | undefined;
  let readyRuntime: ContainerRuntime | undefined;
  const startedAt = performance.now();

  const runtime: Promise<ContainerRuntime> = noboot
    ? new Promise<ContainerRuntime>(() => {})
    : import("./runtime-host.ts").then(async ({ startVsCodeRuntime }) => {
        const { runtime: started } = await startVsCodeRuntime({
          workspace: workspace.memory,
          onTraffic: (stats) => reportTraffic(stats),
          onLog: (message) => {
            log.push(message);
          },
          onDiskCache: (disk) => {
            activeDiskCache = disk;
          },
          display: displayWanted ? initialDisplaySize() : undefined,
        });
        readyRuntime = started;
        await localMounts.attachRuntime(started);
        return started;
      });

  const catalogue: Promise<Catalogue> = runtime.then(async (started) => {
    const [tools, apps] = await Promise.all([started.tools(), loadApps(started)]);
    return { tools, apps };
  });

  /** The build the terminal panel's + button opens in: ?container= (build or tool), else niimath's newest. */
  const wantedContainer = new URLSearchParams(location.search).get("container")?.trim() || "";
  const defaultBuild = { id: "" };
  void catalogue.then(
    ({ tools }) => {
      if (defaultBuild.id) return;
      if (wantedContainer) {
        const direct = tools.get(wantedContainer);
        if (direct?.length) {
          defaultBuild.id = direct[0].id;
          return;
        }
        for (const builds of tools.values()) {
          const matched = builds.find((b) => b.id === wantedContainer);
          if (matched) {
            defaultBuild.id = matched.id;
            return;
          }
        }
        const prefix = wantedContainer.split("_")[0];
        const byPrefix = prefix ? tools.get(prefix) : undefined;
        if (byPrefix?.length) {
          defaultBuild.id = byPrefix[0].id;
          return;
        }
      }
      defaultBuild.id = (tools.get(DEFAULT_TOOL) ?? tools.values().next().value!)[0].id;
    },
    () => {},
  );

  return {
    runtime,
    catalogue,
    defaultBuild,
    startedAt,
    getCurrentRuntime: () => readyRuntime,
    getActiveDiskCache: () => activeDiskCache,
    getLog: () => log,
    setTrafficSink: (sink) => {
      reportTraffic = sink;
    },
  };
}
