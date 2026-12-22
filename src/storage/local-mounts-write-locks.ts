import type { InternalMountRecord, LocalMountsState } from "./local-mounts-state.ts";
import { handlesMatch } from "./mount-handles.ts";
import { acquireMountWriteLock } from "./mount-permissions.ts";

/**
 * Exclusive cross-tab + same-tab write-lock acquisition and canonical saved-handle
 * identity reconciliation for FSAA local folder mounts.
 */
export class LocalMountWriteLocks {
  private readonly state: LocalMountsState;

  constructor(state: LocalMountsState) {
    this.state = state;
  }

  private async acquireWriteLockForSavedId(
    savedId: string,
    label: string,
    excludeAlias?: string,
  ): Promise<() => void> {
    const localWriter = this.state.findLocalWriterBySavedId(savedId, excludeAlias);
    if (localWriter) {
      throw new Error(
        `Local folder "${label}" is already mounted read-write at "/data/${localWriter.info.name}" in this tab.`,
      );
    }
    if (this.state.localWriteLockHeld.has(savedId)) {
      throw new Error(`Local folder "${label}" already has an active or pending read-write mount in this tab.`);
    }
    this.state.localWriteLockHeld.add(savedId);
    let released = false;
    let releaseWebLock: (() => void) | undefined;
    try {
      releaseWebLock = await acquireMountWriteLock(savedId);
      if (!releaseWebLock) {
        this.state.localWriteLockHeld.delete(savedId);
        throw new Error(
          `Another Neurodesk tab already holds read-write access to "${label}". Close it or keep this tab read-only.`,
        );
      }
    } catch (err) {
      this.state.localWriteLockHeld.delete(savedId);
      throw err;
    }
    return () => {
      if (released) return;
      released = true;
      this.state.localWriteLockHeld.delete(savedId);
      releaseWebLock?.();
    };
  }

  /**
   * Reassigns active aliases matching `handle` (and `primaryAlias`, if provided) from `prevId`
   * to the canonical durable `canonicalId`, emitting `"update"` so UI controls stay in sync.
   * Only records `supersededIds` when `prevId` was confirmed absent from durable storage
   * (never when `prevId` still exists as a durable record, e.g. rebound to a replacement folder).
   */
  private async adoptCanonicalSavedId(
    prevId: string | undefined,
    canonicalId: string,
    canonicalSavedAt: number,
    handle: FileSystemDirectoryHandle,
    expectedIdAbsent: boolean,
    primaryAlias?: string,
  ): Promise<void> {
    const updated: InternalMountRecord[] = [];
    for (const [alias, rec] of Array.from(this.state.records.entries())) {
      if (alias === primaryAlias) {
        if (this.state.records.get(alias) === rec && rec.info.savedId !== canonicalId) {
          rec.info = { ...rec.info, savedId: canonicalId };
          rec.savedAt = canonicalSavedAt;
          updated.push(rec);
        }
        continue;
      }
      if (!prevId || rec.info.savedId !== prevId || !rec.folderFs) continue;
      if (rec.info.access === "readwrite" || rec.releaseWriteLock) continue;
      if (await handlesMatch(rec.folderFs.rootHandle, handle)) {
        // Re-check live alias state after async handlesMatch so a concurrent upgrade or
        // unmount on this sibling cannot be overwritten with a stale canonical ID.
        const liveRec = this.state.records.get(alias);
        if (
          liveRec === rec &&
          liveRec.info.savedId === prevId &&
          liveRec.info.access !== "readwrite" &&
          !liveRec.releaseWriteLock
        ) {
          liveRec.info = { ...liveRec.info, savedId: canonicalId };
          liveRec.savedAt = canonicalSavedAt;
          updated.push(liveRec);
        }
      }
    }
    if (prevId && prevId !== canonicalId && expectedIdAbsent) {
      this.state.supersededIds.set(prevId, canonicalId);
      this.state.remembered.delete(prevId);
    }
    for (const rec of updated) {
      this.state.emit({ type: "update", name: rec.info.name, mount: { ...rec.info }, savedId: canonicalId });
    }
  }

  /**
   * Acquires the exclusive write lock AND verifies (while holding the lock) that the
   * lock's `savedId` still canonically identifies `handle` in the handle store. If a
   * peer tab forgot the old ID and re-registered the folder under a new canonical ID,
   * switches to the canonical ID and contends on its lock before granting write access.
   */
  async acquireVerifiedWriteLock(
    initialSavedId: string | undefined,
    alias: string,
    label: string,
    handle: FileSystemDirectoryHandle,
    excludeAlias?: string,
    primaryAlias?: string,
  ): Promise<{ savedId: string; savedAt: number; releaseWriteLock: () => void }> {
    let savedId = initialSavedId;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!savedId) {
        const stored = await this.state.handleStore.upsert({ alias, label, handle });
        savedId = stored.id;
      }
      const releaseWriteLock = await this.acquireWriteLockForSavedId(savedId, label, excludeAlias);
      let nextCanonical: { id: string; savedAt: number; expectedIdAbsent: boolean } | undefined;
      try {
        if (typeof this.state.handleStore.verifyWriteIdentity === "function") {
          const verified = await this.state.handleStore.verifyWriteIdentity(savedId, { alias, label, handle });
          if (verified.matchesExpected) {
            return { savedId: verified.id, savedAt: verified.savedAt, releaseWriteLock };
          }
          releaseWriteLock();
          nextCanonical = {
            id: verified.id,
            savedAt: verified.savedAt,
            expectedIdAbsent: Boolean(verified.expectedIdAbsent),
          };
        } else {
          // Fallback for custom MountHandleStore implementations without verifyWriteIdentity.
          const existing = await this.state.handleStore.get(savedId);
          if (existing) {
            return { savedId: existing.id, savedAt: existing.savedAt, releaseWriteLock };
          }
          const registered = await this.state.handleStore.upsert({ alias, label, handle, existingId: savedId });
          if (registered.id === savedId) {
            return { savedId: registered.id, savedAt: registered.savedAt, releaseWriteLock };
          }
          releaseWriteLock();
          nextCanonical = { id: registered.id, savedAt: registered.savedAt, expectedIdAbsent: true };
        }
      } catch (err) {
        releaseWriteLock();
        throw err;
      }
      if (nextCanonical) {
        const prevId = savedId;
        savedId = nextCanonical.id;
        await this.adoptCanonicalSavedId(
          prevId,
          nextCanonical.id,
          nextCanonical.savedAt,
          handle,
          nextCanonical.expectedIdAbsent,
          primaryAlias,
        );
      }
    }
    throw new Error(`Could not stabilize exclusive write lock identity for "${label}". Please try again.`);
  }
}
