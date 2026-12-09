import type { Workspace } from "../app/files.ts";
import type { LocalMountsLike } from "./local-mount-types.ts";

export const DEFAULT_COPY_TO_WORKSPACE_BUDGET_BYTES = 128 * 1024 * 1024; // 128 MiB safe in-memory ceiling
export const DEFAULT_TRANSFER_MAX_ENTRIES = 2_000;
export const DEFAULT_TRANSFER_MAX_DEPTH = 12;
const COPY_CHUNK_BYTES = 2 * 1024 * 1024;

export interface CopyPlanItem {
  sourcePath: string;
  destPath: string;
  size: number;
}

export interface CopyToWorkspacePlan {
  sourcePath: string;
  destRoot: string;
  mountName?: string;
  mountId?: number;
  items: CopyPlanItem[];
  totalBytes: number;
  skippedCount: number;
  budgetBytes: number;
  exceedsBudget: boolean;
}

export interface CopyToWorkspaceResult {
  destRoot: string;
  copiedFiles: string[];
  totalBytes: number;
}

export interface WriteBackItem {
  sourcePath: string;
  targetRelPath: string;
  size: number;
  existsOnHost: boolean;
}

export interface WriteBackPlan {
  sourcePath: string;
  mountName: string;
  mountId: number;
  targetDir: string;
  items: WriteBackItem[];
  totalBytes: number;
  overwriteCount: number;
  skippedSymlinks: number;
}

export interface WriteBackResult {
  written: string[];
  skipped: string[];
  failed: Array<{ path: string; error: string }>;
}

function cleanRel(p: string): string {
  return p.replace(/^\/+|\/+$/g, "");
}

function assertSafeSegments(p: string): string[] {
  const clean = cleanRel(p);
  if (!clean) return [];
  const segs = clean.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || s.includes("\0"))) {
    throw new Error(`Invalid path "${p}".`);
  }
  return segs;
}

/**
 * Walks a file or folder (typically inside a read-only local mount) and computes
 * an explicit Copy-to-Workspace plan with total bytes, entry bounds, and RAM budget check.
 * Does NOT read file payloads or mutate `/data`.
 */
export async function planCopyToWorkspace(
  workspace: Workspace,
  sourcePath: string,
  options?: {
    destDir?: string;
    budgetBytes?: number;
    maxEntries?: number;
    maxDepth?: number;
    localMounts?: LocalMountsLike;
  },
): Promise<CopyToWorkspacePlan> {
  const cleanSrc = cleanRel(sourcePath);
  const srcSegs = assertSafeSegments(cleanSrc);
  if (srcSegs.length === 0) throw new Error("Source path cannot be empty.");

  const srcMount = options?.localMounts?.get(srcSegs[0]);
  const mountName = srcMount?.name;
  const mountId = srcMount?.mountId;

  const maxEntries = options?.maxEntries ?? DEFAULT_TRANSFER_MAX_ENTRIES;
  const maxDepth = options?.maxDepth ?? DEFAULT_TRANSFER_MAX_DEPTH;
  const budgetBytes = options?.budgetBytes ?? DEFAULT_COPY_TO_WORKSPACE_BUDGET_BYTES;

  const destBaseDir = cleanRel(options?.destDir ?? "imported");
  if (destBaseDir) {
    const destSegs = assertSafeSegments(destBaseDir);
    if (workspace.folders.has(destSegs[0])) {
      throw new Error(`Destination "${destBaseDir}" cannot target a mounted host folder.`);
    }
  }

  const baseName = srcSegs[srcSegs.length - 1];
  const destRoot = await workspace.unique(destBaseDir, baseName);
  const items: CopyPlanItem[] = [];
  let totalBytes = 0;
  let skippedCount = 0;

  const rootStat = await workspace.stat(cleanSrc);
  if (rootStat.type !== "dir") {
    const size = rootStat.size ?? 0;
    items.push({ sourcePath: cleanSrc, destPath: destRoot, size });
    totalBytes = size;
  } else {
    const walk = async (curSrc: string, curDest: string, depth: number): Promise<void> => {
      if (depth > maxDepth) {
        skippedCount++;
        return;
      }
      const entries = await workspace.list(curSrc);
      for (const entry of entries) {
        if (items.length >= maxEntries) {
          skippedCount++;
          continue;
        }
        if (entry.symlink) {
          skippedCount++;
          continue;
        }
        const nextDest = `${curDest}/${entry.name}`;
        if (entry.dir) {
          await walk(entry.path, nextDest, depth + 1);
        } else {
          const size = entry.size ?? 0;
          items.push({ sourcePath: entry.path, destPath: nextDest, size });
          totalBytes += size;
        }
      }
    };
    await walk(cleanSrc, destRoot, 0);
  }

  return {
    sourcePath: cleanSrc,
    destRoot,
    ...(mountName !== undefined && mountId !== undefined ? { mountName, mountId } : {}),
    items,
    totalBytes,
    skippedCount,
    budgetBytes,
    exceedsBudget: totalBytes > budgetBytes,
  };
}

/**
 * Executes a `CopyToWorkspacePlan`, copying bytes into `workspace.memory` with chunked reads,
 * progress reporting, and `AbortSignal` rollback if cancelled or failed mid-way.
 */
export async function commitCopyToWorkspace(
  workspace: Workspace,
  plan: CopyToWorkspacePlan,
  options?: {
    signal?: AbortSignal;
    onProgress?: (copiedBytes: number, totalBytes: number, currentFile: string) => void;
    localMounts?: LocalMountsLike;
  },
): Promise<CopyToWorkspaceResult> {
  const assertMountUnchanged = () => {
    if (!plan.mountName || plan.mountId === undefined || !options?.localMounts) return;
    const current = options.localMounts.get(plan.mountName);
    if (!current || current.mountId !== plan.mountId) {
      throw new Error(`Local folder "${plan.mountName}" changed or was unmounted; please re-plan the copy.`);
    }
  };
  assertMountUnchanged();
  if (plan.exceedsBudget) {
    throw new Error(
      `Copy selection (${(plan.totalBytes / (1024 * 1024)).toFixed(1)} MiB) exceeds the workspace RAM budget (${(plan.budgetBytes / (1024 * 1024)).toFixed(0)} MiB). Copy a smaller subfolder or browse directly in read-only mode.`,
    );
  }
  const destRootClean = cleanRel(plan.destRoot);
  const destRootSegs = assertSafeSegments(destRootClean);
  if (destRootSegs.length === 0) throw new Error("Copy destination cannot be empty.");
  if (workspace.folders.has(destRootSegs[0])) {
    throw new Error(`Refusing to copy into mounted folder "${destRootSegs[0]}".`);
  }
  // Preflight before reading so stale plans fail fast.
  if (workspace.memory.exists(`/${destRootClean}`)) {
    throw new Error(`Copy destination "/data/${destRootClean}" already exists; please retry the copy.`);
  }

  // Stage all bounded source reads in memory FIRST so cancelling mid-copy never writes
  // partial workspace files (and can never delete concurrent user edits during rollback),
  // then validate ownership and commit all files synchronously in a single tick.
  const staged = new Map<string, Uint8Array>();
  let copiedBytes = 0;

  for (const item of plan.items) {
    assertMountUnchanged();
    if (options?.signal?.aborted) {
      throw new DOMException("Copy to workspace was cancelled.", "AbortError");
    }
    const segs = assertSafeSegments(item.destPath);
    if (workspace.folders.has(segs[0])) {
      throw new Error(`Refusing to copy into mounted folder "${segs[0]}".`);
    }
    // Stream in bounded slices so huge allocations don't spike concurrently.
    const buf = new Uint8Array(item.size);
    let off = 0;
    while (off < item.size) {
      assertMountUnchanged();
      if (options?.signal?.aborted) {
        throw new DOMException("Copy to workspace was cancelled.", "AbortError");
      }
      const chunkLen = Math.min(COPY_CHUNK_BYTES, item.size - off);
      const chunk = await workspace.readRange(item.sourcePath, off, chunkLen);
      if (chunk.byteLength === 0) break;
      if (chunk.byteLength > item.size - off) {
        throw new Error(
          `Source file "${item.sourcePath}" grew during copy (expected ${item.size} bytes); please retry.`,
        );
      }
      buf.set(chunk, off);
      off += chunk.byteLength;
      copiedBytes += chunk.byteLength;
      options?.onProgress?.(copiedBytes, plan.totalBytes, item.destPath);
    }
    if (off !== item.size) {
      throw new Error(
        `Source file "${item.sourcePath}" changed during copy (expected ${item.size} bytes, got ${off}); please retry.`,
      );
    }
    // Re-check abort AFTER the final chunk/progress callback before staging.
    assertMountUnchanged();
    if (options?.signal?.aborted) {
      throw new DOMException("Copy to workspace was cancelled.", "AbortError");
    }
    staged.set(item.destPath, buf);
  }

  // Final synchronous ownership check + atomic commit (zero awaits between check and write).
  assertMountUnchanged();
  if (options?.signal?.aborted) {
    throw new DOMException("Copy to workspace was cancelled.", "AbortError");
  }
  if (workspace.memory.exists(`/${destRootClean}`)) {
    throw new Error(`Copy destination "/data/${destRootClean}" appeared while copying; aborting to avoid overwriting workspace data.`);
  }
  for (const destPath of staged.keys()) {
    if (workspace.memory.exists(`/${destPath}`)) {
      throw new Error(`Copy target "/data/${destPath}" already exists; aborting to avoid overwriting workspace data.`);
    }
  }
  const copiedFiles = workspace.commitStagedMemoryFiles(staged);
  return { destRoot: plan.destRoot, copiedFiles, totalBytes: copiedBytes };
}

/**
 * Plans an explicit export/write-back of workspace outputs (from `workspace.memory`)
 * into a mounted FSAA host folder. Never deletes host files; enumerates overwrites upfront.
 */
export async function planWriteBack(
  workspace: Workspace,
  localMounts: LocalMountsLike,
  sourcePath: string,
  mountName: string,
  targetSubdir = "",
): Promise<WriteBackPlan> {
  const cleanSrc = cleanRel(sourcePath);
  const srcSegs = assertSafeSegments(cleanSrc);
  if (srcSegs.length === 0) throw new Error("Export source path cannot be empty.");
  if (workspace.folders.has(srcSegs[0])) {
    throw new Error("Source path must be an in-memory workspace file or folder (not already a mounted host folder).");
  }
  const mount = localMounts.get(mountName);
  if (!mount) throw new Error(`Local folder "${mountName}" is not mounted.`);
  if (mount.kind !== "fsa") {
    throw new Error(`Local folder "${mountName}" is a read-only browser snapshot and cannot receive exported files.`);
  }
  const cleanTargetDir = cleanRel(targetSubdir);
  if (cleanTargetDir) assertSafeSegments(cleanTargetDir);

  const items: WriteBackItem[] = [];
  let totalBytes = 0;
  let overwriteCount = 0;
  let skippedSymlinks = 0;

  // Let non-ENOENT permission/IO errors fail closed instead of miscounting overwrites.
  const checkHostExists = async (rel: string): Promise<boolean> => {
    return await workspace.exists(`${mountName}/${rel}`);
  };

  const rootStat = workspace.memory.stat(`/${cleanSrc}`);
  if (!rootStat) throw new Error(`ENOENT: /data/${cleanSrc}`);
  if (rootStat.type === "symlink") {
    throw new Error("Refusing to export a workspace symlink to a host folder.");
  }

  if (rootStat.type !== "dir") {
    const fileName = srcSegs[srcSegs.length - 1];
    const targetRelPath = cleanTargetDir ? `${cleanTargetDir}/${fileName}` : fileName;
    const existsOnHost = await checkHostExists(targetRelPath);
    if (existsOnHost) overwriteCount++;
    const size = rootStat.size ?? 0;
    items.push({ sourcePath: cleanSrc, targetRelPath, size, existsOnHost });
    totalBytes += size;
  } else {
    const folderName = srcSegs[srcSegs.length - 1];
    const baseTarget = cleanTargetDir ? `${cleanTargetDir}/${folderName}` : folderName;
    const walkMem = async (curSrc: string, curTarget: string, depth: number): Promise<void> => {
      if (depth > DEFAULT_TRANSFER_MAX_DEPTH) return;
      for (const entry of workspace.memory.readdir(`/${curSrc}`)) {
        if (entry.name === "." || entry.name === "..") continue;
        if (entry.type === "symlink") {
          skippedSymlinks++;
          continue;
        }
        const nextSrc = `${curSrc}/${entry.name}`;
        const nextTarget = `${curTarget}/${entry.name}`;
        if (entry.type === "dir") {
          await walkMem(nextSrc, nextTarget, depth + 1);
        } else {
          const st = workspace.memory.stat(`/${nextSrc}`);
          const size = st?.size ?? 0;
          const existsOnHost = await checkHostExists(nextTarget);
          if (existsOnHost) overwriteCount++;
          items.push({ sourcePath: nextSrc, targetRelPath: nextTarget, size, existsOnHost });
          totalBytes += size;
        }
      }
    };
    await walkMem(cleanSrc, baseTarget, 0);
  }

  return {
    sourcePath: cleanSrc,
    mountName,
    mountId: mount.mountId,
    targetDir: cleanTargetDir,
    items,
    totalBytes,
    overwriteCount,
    skippedSymlinks,
  };
}

async function dirHasEntry(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name, { create: false });
    return true;
  } catch (err) {
    if (err instanceof DOMException && err.name === "NotFoundError") return false;
    if (err instanceof DOMException && err.name === "TypeMismatchError") return true;
    throw err;
  }
}

// Single app-wide export queue serializes ALL in-app host write-backs through `stream.close()`,
// including duplicate mount aliases or overlapping parent/child mounts of the same host folder.
let exportQueue: Promise<unknown> = Promise.resolve();

function serializeHostExport<T>(fn: () => Promise<T>): Promise<T> {
  const run = exportQueue.catch(() => {}).then(fn);
  exportQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

/**
 * Commits an explicit WriteBackPlan to the mounted FSAA host folder.
 * - Serializes all in-app host exports through `stream.close()` (covering duplicate mount aliases
 *   and overlapping parent/child host folders) so concurrent `skip` exports cannot race on a
 *   newly created zero-byte file.
 * - Requests `readwrite` permission on the underlying handle WITHOUT unlocking the read-only mount.
 * - Verifies `plan.mountId` so a replaced mount cannot receive the export.
 * - Only permits overwriting files already enumerated in `plan.items` with `existsOnHost === true`,
 *   writes each file via a single `FileSystemWritableFileStream`, and never deletes existing host files.
 * - Note: The browser File System Access API lacks OS-level `O_EXCL` create-exclusive locks, so
 *   no-overwrite protection is strictly serialized across in-app exports and best-effort against
 *   simultaneous external OS writers outside the browser.
 */
export async function commitWriteBack(
  workspace: Workspace,
  localMounts: LocalMountsLike,
  plan: WriteBackPlan,
  options?: {
    conflictPolicy?: "skip" | "overwrite";
    signal?: AbortSignal;
    onProgress?: (writtenBytes: number, totalBytes: number, currentFile: string) => void;
  },
): Promise<WriteBackResult> {
  return await serializeHostExport(async () => {
    const conflictPolicy = options?.conflictPolicy ?? "skip";
    const rootHandle = await localMounts.requestExportHandle(plan.mountName, plan.mountId);

    const written: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    let writtenBytes = 0;

    const isMountValid = (): boolean => {
      const currentMount = localMounts.get(plan.mountName);
      return Boolean(currentMount && currentMount.mountId === plan.mountId);
    };

    for (const item of plan.items) {
      if (options?.signal?.aborted) break;
      // Re-check mount identity on every file in case the mount was swapped mid-export.
      if (!isMountValid()) {
        failed.push({
          path: item.targetRelPath,
          error: `Local folder "${plan.mountName}" changed during export; remaining files were not written.`,
        });
        break;
      }
      const segs = assertSafeSegments(item.targetRelPath);
      const fileName = segs[segs.length - 1];
      if (!fileName) continue;

      const allowOverwrite = conflictPolicy === "overwrite" && item.existsOnHost;

      // Read source bytes BEFORE touching host handles so no workspace read sits between
      // destination existence check and file creation.
      let bytes: Uint8Array;
      try {
        bytes = await workspace.read(item.sourcePath);
      } catch (err) {
        failed.push({ path: item.targetRelPath, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      if (options?.signal?.aborted) break;
      if (!isMountValid()) {
        failed.push({
          path: item.targetRelPath,
          error: `Local folder "${plan.mountName}" changed during export; remaining files were not written.`,
        });
        break;
      }

      let stream: FileSystemWritableFileStream | undefined;
      try {
        // Resolve parent directory first, then check leaf existence directly on `dir`
        // immediately before opening/creating the file handle.
        let dir = rootHandle;
        let parentMissing = false;
        for (let i = 0; i < segs.length - 1; i++) {
          if (allowOverwrite) {
            dir = await dir.getDirectoryHandle(segs[i], { create: true });
          } else {
            try {
              dir = await dir.getDirectoryHandle(segs[i], { create: false });
            } catch (err) {
              if (err instanceof DOMException && err.name === "NotFoundError") {
                parentMissing = true;
                break;
              }
              throw err;
            }
          }
        }

        if (!allowOverwrite && !parentMissing) {
          const existsNow = await dirHasEntry(dir, fileName);
          if (existsNow) {
            if (conflictPolicy === "skip") {
              skipped.push(item.targetRelPath);
            } else {
              failed.push({
                path: item.targetRelPath,
                error: "File appeared on disk after export preview; skipped to prevent unconfirmed overwrite.",
              });
            }
            continue;
          }
        }

        if (parentMissing) {
          dir = rootHandle;
          for (let i = 0; i < segs.length - 1; i++) {
            dir = await dir.getDirectoryHandle(segs[i], { create: true });
          }
          // Re-check leaf right after creating missing parent segments in case another writer won the race.
          if (await dirHasEntry(dir, fileName)) {
            if (conflictPolicy === "skip") {
              skipped.push(item.targetRelPath);
            } else {
              failed.push({
                path: item.targetRelPath,
                error: "File appeared on disk after export preview; skipped to prevent unconfirmed overwrite.",
              });
            }
            continue;
          }
        }

        const fileHandle = await dir.getFileHandle(fileName, { create: true });
        if (!allowOverwrite) {
          // FSAA lacks O_EXCL; verify the opened handle does not already hold non-empty data
          // created concurrently by an external OS process between `dirHasEntry` and `create: true`.
          const currentFile = await fileHandle.getFile();
          if (currentFile.size > 0) {
            if (conflictPolicy === "skip") {
              skipped.push(item.targetRelPath);
            } else {
              failed.push({
                path: item.targetRelPath,
                error: "File appeared on disk during export; skipped to prevent unconfirmed overwrite.",
              });
            }
            continue;
          }
        }

        if (options?.signal?.aborted) break;
        if (!isMountValid()) {
          failed.push({
            path: item.targetRelPath,
            error: `Local folder "${plan.mountName}" changed during export; remaining files were not written.`,
          });
          break;
        }
        stream = await fileHandle.createWritable({ keepExistingData: false });
        if (bytes.length) await stream.write(bytes.slice());
        if (options?.signal?.aborted) {
          await stream.abort().catch(() => {});
          stream = undefined;
          break;
        }
        if (!isMountValid()) {
          await stream.abort().catch(() => {});
          stream = undefined;
          failed.push({
            path: item.targetRelPath,
            error: `Local folder "${plan.mountName}" changed during export; remaining files were not written.`,
          });
          break;
        }
        await stream.close();
        stream = undefined;
        written.push(item.targetRelPath);
        writtenBytes += bytes.byteLength;
        options?.onProgress?.(writtenBytes, plan.totalBytes, item.targetRelPath);
      } catch (err) {
        if (stream) await stream.abort().catch(() => {});
        failed.push({ path: item.targetRelPath, error: err instanceof Error ? err.message : String(err) });
      }
    }

    return { written, skipped, failed };
  });
}
