import type { Workspace } from "../app/files.ts";
import {
  copyOpfsTopLevelEntry,
  ensureActiveV2Slot,
  errorText,
  FILES_SUBDIR,
  getContainerDir,
  getDirHandle,
  isMountedTopLevel,
  isNotFoundError,
  LEGACY_OPFS_DIR,
  newRevision,
  readActivePointer,
  removeOpfsEntry,
  resolveExistingSlot,
  writeActivePointerV2,
  writeMetaV2,
  writeOpfsFile,
  type ActivePointer,
  type ResolvedSlot,
  type SlotMetaV2,
  type SlotName,
} from "./opfs-slots.ts";
import type { OpfsSession } from "./opfs-session.ts";

/** Collects the complete authoritative map of non-mounted symlinks directly from `workspace.memory`. */
export function collectMemorySymlinks(workspace: Workspace): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of workspace.memory.list(dir)) {
      const rel = dir === "/" ? name : `${dir.slice(1)}/${name}`;
      if (isMountedTopLevel(workspace, rel)) continue;
      const full = `/${rel}`;
      const st = workspace.memory.stat(full);
      if (!st) continue;
      if (st.type === "dir") {
        walk(full);
      } else if (st.type === "symlink") {
        out[rel] = workspace.memory.readlink(full);
      }
    }
  };
  walk("/");
  return out;
}

export async function syncSubtree(
  session: OpfsSession,
  filesDir: FileSystemDirectoryHandle,
  relDir: string,
  hasRecreatedRemoved: () => boolean,
): Promise<void> {
  if (session.state !== "writing" || isMountedTopLevel(session.workspace, relDir)) return;
  await getDirHandle(filesDir, relDir.split("/").filter(Boolean), true, false);
  const fullDir = `/${relDir}`;
  for (const name of session.workspace.memory.list(fullDir)) {
    if (session.state !== "writing") return;
    if (hasRecreatedRemoved()) throw new DOMException("Concurrent entry recreation", "TypeMismatchError");
    const childRel = `${relDir}/${name}`;
    if (isMountedTopLevel(session.workspace, childRel)) continue;
    const full = `/${childRel}`;
    const st = session.workspace.memory.stat(full);
    if (!st) continue;
    if (st.type === "dir") {
      await syncSubtree(session, filesDir, childRel, hasRecreatedRemoved);
    } else if (st.type === "file") {
      await writeOpfsFile(filesDir, childRel, session.workspace.memory.readFile(full), false);
    } else if (st.type === "symlink") {
      const removed = await removeOpfsEntry(
        filesDir,
        childRel,
        () => session.state !== "writing" || session.workspace.memory.stat(full)?.type !== "symlink" || hasRecreatedRemoved(),
      );
      if (!removed) throw new DOMException("Concurrent entry kind change", "TypeMismatchError");
    }
  }
}

/**
 * Atomically snapshots all in-memory `/data` files into the inactive v2 slot
 * (`<slot>/files` + `<slot>/meta.json`), preserves any stored entries colliding with
 * currently mounted local folders, flips `active.txt` to `v2:<slot>`, and only then
 * cleans up the previous slot and any legacy directory.
 */
export async function syncAllLocked(
  session: OpfsSession,
  options: { tolerateBrokenExisting?: boolean } = {},
  scheduleFollowupFlush?: () => void,
): Promise<void> {
  if (session.state !== "writing" || session.stopRequested) return;
  const priorDirty = [...session.dirtyPaths];
  const priorRemoved = [...session.removedPaths];
  const priorMetaDirty = session.metaDirty;
  session.dirtyPaths.clear();
  session.removedPaths.clear();
  session.metaDirty = false;

  try {
    let prevSlot: ResolvedSlot | undefined;
    try {
      prevSlot = await resolveExistingSlot();
    } catch (err) {
      // Never discard an unreadable slot if mounted folders could collide with surviving stored entries.
      if (!options.tolerateBrokenExisting || session.workspace.folders.size > 0) throw err;
    }
    const container = await getContainerDir(true);
    if (!container) throw new Error("Could not open OPFS storage directory.");
    let currentPtr: ActivePointer | undefined;
    try {
      currentPtr = await readActivePointer(container);
    } catch (err) {
      if (!options.tolerateBrokenExisting || session.workspace.folders.size > 0) throw err;
    }
    const currentSlot: SlotName = currentPtr?.slot ?? "slot-a";
    const stagingSlot: SlotName = currentSlot === "slot-a" ? "slot-b" : "slot-a";

    try {
      await container.removeEntry(stagingSlot, { recursive: true });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
    const stagingDir = await container.getDirectoryHandle(stagingSlot, { create: true });
    const stagingFilesDir = await stagingDir.getDirectoryHandle(FILES_SUBDIR, { create: true });
    const symlinks: Record<string, string> = {};

    // Preserve any previously stored entries whose top-level name collides with a mounted local folder.
    if (prevSlot && session.workspace.folders.size > 0) {
      for (const mountName of session.workspace.folders.keys()) {
        if (prevSlot.filesDir) {
          await copyOpfsTopLevelEntry(
            prevSlot.filesDir,
            stagingFilesDir,
            mountName,
            prevSlot.layout !== "v2",
          );
        }
        const prefix = `${mountName}/`;
        for (const [k, v] of Object.entries(prevSlot.symlinks)) {
          if (k === mountName || k.startsWith(prefix)) {
            symlinks[k] = v;
          }
        }
      }
    }

    const walkMem = async (dir: string) => {
      for (const name of session.workspace.memory.list(dir)) {
        if (session.state !== "writing" || session.stopRequested) return;
        const rel = dir === "/" ? name : `${dir.slice(1)}/${name}`;
        if (isMountedTopLevel(session.workspace, rel)) continue;
        const full = `/${rel}`;
        const st = session.workspace.memory.stat(full);
        if (!st) continue;
        if (st.type === "dir") {
          await getDirHandle(stagingFilesDir, rel.split("/").filter(Boolean), true);
          await walkMem(full);
        } else if (st.type === "file") {
          await writeOpfsFile(stagingFilesDir, rel, session.workspace.memory.readFile(full));
        } else if (st.type === "symlink") {
          symlinks[rel] = session.workspace.memory.readlink(full);
        }
      }
    };

    await walkMem("/");
    if (session.state !== "writing" || session.stopRequested) return;
    const nextRev = newRevision();
    await writeMetaV2(stagingDir, nextRev, symlinks);
    if (session.state !== "writing" || session.stopRequested) return;

    // Atomic cutover: flip pointer first, then clean up old slot and legacy dir.
    await writeActivePointerV2(container, stagingSlot);
    session.loadedRevision = nextRev;
    try {
      await container.removeEntry(currentSlot, { recursive: true });
    } catch {}
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(LEGACY_OPFS_DIR, { recursive: true });
    } catch {}
    session.lastError = undefined;
  } catch (err) {
    for (const p of priorDirty) session.dirtyPaths.add(p);
    for (const p of priorRemoved) session.removedPaths.add(p);
    if (priorMetaDirty) session.metaDirty = true;
    throw err;
  }

  if (session.state === "writing" && session.hasPendingDirty()) {
    scheduleFollowupFlush?.();
  }
}

export async function flushBatch(
  session: OpfsSession,
  paths: string[],
  removedBatch: string[],
  forceMeta: boolean,
  runSyncAllLocked: () => Promise<void>,
): Promise<boolean> {
  if (session.state !== "writing" || (!paths.length && !removedBatch.length && !forceMeta)) return true;

  const hasRecreatedRemoved = (): boolean => {
    for (const rel of removedBatch) {
      if (!isMountedTopLevel(session.workspace, rel) && session.workspace.memory.stat(`/${rel}`)) return true;
    }
    for (const rel of session.removedPaths) {
      if (!isMountedTopLevel(session.workspace, rel) && session.workspace.memory.stat(`/${rel}`)) return true;
    }
    return false;
  };

  let wroteAny = false;
  const runAtomicFallback = async (remainingPaths: string[], remainingRemoved: string[] = []): Promise<boolean> => {
    if (session.state !== "writing") return false;
    for (const p of remainingPaths) session.dirtyPaths.add(p);
    for (const p of removedBatch) session.removedPaths.add(p);
    for (const p of remainingRemoved) session.removedPaths.add(p);
    if (forceMeta || wroteAny) session.metaDirty = true;
    try {
      await runSyncAllLocked();
      return true;
    } catch (err) {
      const msg = `OPFS atomic sync failed: ${errorText(err)}`;
      session.lastError = msg;
      session.onError?.(msg);
      return false;
    }
  };

  // If any explicitly removed path was already recreated in memory, perform an atomic two-slot
  // snapshot so a write failure (e.g. QuotaExceededError) leaves the previous active slot intact.
  if (hasRecreatedRemoved()) {
    return runAtomicFallback(paths, removedBatch);
  }

  let slotDir: FileSystemDirectoryHandle;
  let filesDir: FileSystemDirectoryHandle;
  let existingMeta: SlotMetaV2;
  try {
    ({ slotDir, filesDir, meta: existingMeta } = await ensureActiveV2Slot());
  } catch (err) {
    for (const p of paths) session.dirtyPaths.add(p);
    for (const p of removedBatch) session.removedPaths.add(p);
    if (forceMeta) session.metaDirty = true;
    const msg = `OPFS sync failed (could not open storage): ${errorText(err)}`;
    session.lastError = msg;
    session.onError?.(msg);
    return false;
  }

  // Re-check after awaiting ensureActiveV2Slot() in case a deleted path was recreated during the await.
  if (hasRecreatedRemoved()) {
    return runAtomicFallback(paths, removedBatch);
  }

  const failed: string[] = [];
  const failedRemoved: string[] = [];
  let firstErr: unknown;

  for (let idx = 0; idx < paths.length; idx++) {
    const rel = paths[idx];
    if (session.state !== "writing") return false;
    if (isMountedTopLevel(session.workspace, rel)) continue;
    // Re-check before each write so a recreation happening during a previous await cannot
    // trigger an in-place directory-to-file replacement that destroys the persisted directory.
    if (hasRecreatedRemoved()) {
      return runAtomicFallback([...failed, ...paths.slice(idx)], [...failedRemoved, ...removedBatch]);
    }
    try {
      const full = `/${rel}`;
      const st = session.workspace.memory.stat(full);
      if (!st) {
        const removed = await removeOpfsEntry(
          filesDir,
          rel,
          () => session.state !== "writing" || Boolean(session.workspace.memory.stat(full)) || hasRecreatedRemoved(),
        );
        if (!removed) {
          return runAtomicFallback([...failed, ...paths.slice(idx)], [...failedRemoved, ...removedBatch]);
        }
        wroteAny = true;
      } else if (st.type === "dir") {
        await syncSubtree(session, filesDir, rel, hasRecreatedRemoved);
        wroteAny = true;
      } else if (st.type === "file") {
        await writeOpfsFile(filesDir, rel, session.workspace.memory.readFile(full), false);
        wroteAny = true;
      } else if (st.type === "symlink") {
        const removed = await removeOpfsEntry(
          filesDir,
          rel,
          () => session.state !== "writing" || session.workspace.memory.stat(full)?.type !== "symlink" || hasRecreatedRemoved(),
        );
        if (!removed) {
          return runAtomicFallback([...failed, ...paths.slice(idx)], [...failedRemoved, ...removedBatch]);
        }
        wroteAny = true;
      }
    } catch (err) {
      // Never destructively replace a mismatched file/directory kind inside the active slot;
      // hand off immediately to an atomic two-slot snapshot so the existing entry stays intact.
      if (err instanceof DOMException && err.name === "TypeMismatchError") {
        return runAtomicFallback([...failed, ...paths.slice(idx)], [...failedRemoved, ...removedBatch]);
      }
      failed.push(rel);
      firstErr ??= err;
    }
  }

  for (let rIdx = 0; rIdx < removedBatch.length; rIdx++) {
    const rel = removedBatch[rIdx];
    if (session.state !== "writing") return false;
    if (isMountedTopLevel(session.workspace, rel)) continue;
    const full = `/${rel}`;
    try {
      if (session.workspace.memory.stat(full)) {
        return runAtomicFallback([...failed, rel], [...failedRemoved, ...removedBatch.slice(rIdx)]);
      }
      const removed = await removeOpfsEntry(
        filesDir,
        rel,
        () => session.state !== "writing" || Boolean(session.workspace.memory.stat(full)) || hasRecreatedRemoved(),
      );
      if (!removed) {
        return runAtomicFallback([...failed, rel], [...failedRemoved, ...removedBatch.slice(rIdx)]);
      }
      wroteAny = true;
    } catch (err) {
      failedRemoved.push(rel);
      failed.push(rel);
      firstErr ??= err;
    }
  }

  // Recompute authoritative symlinks directly from workspace.memory (preserving any
  // stored symlinks under currently mounted local folder names) and advance revision.
  let metaFailed = false;
  if ((wroteAny || forceMeta) && session.state === "writing") {
    // Never publish newly recreated symlinks into the active slot's metadata without
    // first taking an atomic two-slot snapshot.
    if (hasRecreatedRemoved()) {
      return runAtomicFallback(failed, removedBatch);
    }
    try {
      const symlinks: Record<string, string> = {};
      for (const [k, v] of Object.entries(existingMeta.symlinks)) {
        if (isMountedTopLevel(session.workspace, k)) symlinks[k] = v;
      }
      Object.assign(symlinks, collectMemorySymlinks(session.workspace));
      const nextRev = newRevision();
      await writeMetaV2(slotDir, nextRev, symlinks);
      session.loadedRevision = nextRev;
    } catch (err) {
      metaFailed = true;
      firstErr ??= err;
    }
  }

  if (failed.length || metaFailed) {
    for (const p of failed) session.dirtyPaths.add(p);
    for (const p of failedRemoved) session.removedPaths.add(p);
    if (metaFailed) session.metaDirty = true;
    const detail = errorText(firstErr);
    const msg = failed.length
      ? `OPFS sync failed for ${failed.length} path(s): ${detail}`
      : `OPFS metadata sync failed: ${detail}`;
    session.lastError = msg;
    session.onError?.(msg);
    return false;
  }

  session.lastError = undefined;
  return true;
}
