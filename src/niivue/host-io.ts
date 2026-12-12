import type { CrosshairSyncBus } from "./sync.ts";

export interface NiivueHostIO {
  readFile: (path: string) => Promise<Uint8Array>;
  readBlob?: (path: string) => Promise<Blob>;
  statFile?: (path: string) => Promise<{ size: number }>;
  writeFile?: (path: string, bytes: Uint8Array) => Promise<void>;
  /** Atomically writes a new file into non-mounted in-memory `/data` (`existed: false`, refusing mounted folders). */
  commitMemoryFile?: (path: string, bytes: Uint8Array) => Promise<void>;
  uniquePath?: (dir: string, name: string) => Promise<string>;
  outputPathFor?: (wantedPath: string) => { path: string; redirected: boolean; mountName?: string };
  /** Maps any mounted path (both read-only and writable mounts) into non-mounted in-memory `derivatives/<mount>/...`. */
  memoryOutputPathFor?: (wantedPath: string) => { path: string; redirected: boolean; mountName?: string };
  listFiles?: (dir: string) => Promise<{ name: string; path: string; dir: boolean }[]>;
  runNiimathQuickOp?: (
    srcPath: string,
    op: "smooth2mm" | "otsuMask" | "inm1000",
  ) => Promise<{ op: string; inputPath: string; outputPath: string; bytes: number; colormap: string; opacity: number }>;
  syncBus?: CrosshairSyncBus;
}
