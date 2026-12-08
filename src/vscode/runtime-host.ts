import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import { bootContainerKernel } from "../container/boot.ts";
import { ContainerRuntime } from "../container/runtime.ts";
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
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
}): Promise<StartedVsCodeRuntime> {
  const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
  const disk = await DiskCache.open(repository).catch(() => undefined);
  options.onDiskCache?.(disk);
  try {
    const runtime = await ContainerRuntime.start({
      sqlite,
      fetch: countingFetch((stats) => options.onTraffic(stats)),
      workspace: options.workspace,
      disk,
      containerSource: getContainerSourceMode(),
      boot: (mounts) => bootContainerKernel({ mounts, log: options.onLog }),
    });
    return { runtime, disk };
  } catch (error) {
    options.onDiskCache?.(undefined);
    disk?.close();
    throw error;
  }
}
