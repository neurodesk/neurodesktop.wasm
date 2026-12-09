import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import { bootContainerKernel } from "../container/boot.ts";
import { ContainerRuntime } from "../container/runtime.ts";
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
import { xImageBases } from "../container/x-images.ts";
import { DiskCache } from "../cvmfs/cache.ts";
import { repository } from "../repository.ts";
import { getContainerSourceMode } from "../storage/opfs.ts";
import type { Workspace } from "./files.ts";

export interface ContainersBootOptions {
  workspace: Workspace;
  displayWanted: boolean;
  appGpu: boolean;
  displaySize?: { width: number; height: number };
  onTraffic: (stats: TrafficStats) => void;
  onLog: (message: string) => void;
}

export interface ContainersBootResult {
  runtime: ContainerRuntime;
  disk: DiskCache | undefined;
}

/**
 * Lazy-loaded boot owner for `containers.html`: initializes sql.js, opens the CVMFS
 * DiskCache, configures countingFetch and X11 images, and boots the unkernel Linux VM.
 * Keeps `unkernel`, `sql.js`, CVMFS, and `ContainerRuntime` out of the initial page bundle.
 */
export async function bootContainersRuntime(options: ContainersBootOptions): Promise<ContainersBootResult> {
  let disk: DiskCache | undefined;
  let runtime: ContainerRuntime | undefined;
  try {
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    disk = await DiskCache.open(repository).catch(() => undefined);
    const trackedFetch = countingFetch(options.onTraffic);
    const xImages = xImageBases();
    runtime = await ContainerRuntime.start({
      sqlite,
      fetch: trackedFetch,
      workspace: options.workspace.memory,
      disk,
      containerSource: getContainerSourceMode(),
      boot: (mounts) =>
        bootContainerKernel({
          mounts,
          log: (message) => options.onLog(`${message}\n`),
          display: options.displayWanted ? options.displaySize : undefined,
        }),
      display: options.displayWanted
        ? { images: xImages, fetch: trackedFetch, log: options.onLog, appGpu: options.appGpu }
        : undefined,
    });
    return { runtime, disk };
  } catch (error) {
    if (runtime) {
      await runtime.stop().catch(() => {});
    }
    disk?.close();
    throw error;
  }
}
