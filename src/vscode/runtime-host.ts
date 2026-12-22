import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import { bootContainerKernel } from "../container/boot.ts";
import { ContainerRuntime } from "../container/runtime.ts";
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
import { xImageBases } from "../container/x-images.ts";
import { DiskCache } from "../cvmfs/cache.ts";
import { repository } from "../repository.ts";
import type { WorkspaceMemoryFs } from "../storage/memory-fs.ts";
import { getContainerSourceMode } from "../storage/opfs.ts";

export interface StartedVsCodeRuntime {
  runtime: ContainerRuntime;
  disk: DiskCache | undefined;
}

export async function startVsCodeRuntime(options: {
  workspace: WorkspaceMemoryFs;
  onTraffic: (stats: TrafficStats) => void;
  onLog: (message: string) => void;
  onDiskCache?: (disk: DiskCache | undefined) => void;
  /** Enables on-demand X11 display when defined; omit for `?gui=0`. */
  display?: { width: number; height: number };
}): Promise<StartedVsCodeRuntime> {
  const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
  const disk = await DiskCache.open(repository).catch(() => undefined);
  options.onDiskCache?.(disk);
  const trackedFetch = countingFetch((stats) => options.onTraffic(stats));
  const wantDisplay = options.display !== undefined;
  try {
    const runtime = await ContainerRuntime.start({
      sqlite,
      fetch: trackedFetch,
      workspace: options.workspace,
      disk,
      containerSource: getContainerSourceMode(),
      boot: (mounts) =>
        bootContainerKernel({
          mounts,
          display: wantDisplay ? options.display : undefined,
          log: options.onLog,
        }),
      display: wantDisplay
        ? { images: xImageBases(), fetch: trackedFetch, exportDisplayEnv: false }
        : undefined,
    });
    return { runtime, disk };
  } catch (error) {
    options.onDiskCache?.(undefined);
    disk?.close();
    throw error;
  }
}
