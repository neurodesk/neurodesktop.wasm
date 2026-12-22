import { FolderFs } from "../container/folder.ts";
import type { LocalFolderEntry, LocalMountInfo } from "./local-mount-types.ts";
import type { LocalMountsState, MountHandleInternalFn, UnmountInternalFn } from "./local-mounts-state.ts";
import {
  handlesMatch,
  MountHandleNotFoundError,
  MountHandleRedirectStaleError,
  type SavedMountRecord,
} from "./mount-handles.ts";
import { sanitizeMountBaseName } from "./mount-paths.ts";
import {
  detectGitAnnex,
  isUserActivationSecurityError,
  probeDirectoryExists,
  withMountWriteLockExclusiveIfAvailable,
  type PermissionCapableHandle,
} from "./mount-permissions.ts";

export interface RememberedLifecycleCallbacks {
  mountHandleInternal: MountHandleInternalFn;
  unmountInternal: UnmountInternalFn;
}

/**
 * Saved FSAA handle lifecycle: background query-only restore, peer-tab store sync,
 * user-gesture reconnect, superseded-ID redirect resolution, and durable forget.
 */
export class LocalMountRemembered {
  private readonly state: LocalMountsState;
  private readonly callbacks: RememberedLifecycleCallbacks;
  private restorePromise: Promise<LocalFolderEntry[]> | undefined;
  private readonly reconnectInFlight = new Map<string, Promise<LocalMountInfo>>();

  constructor(state: LocalMountsState, callbacks: RememberedLifecycleCallbacks) {
    this.state = state;
    this.callbacks = callbacks;
  }

  /**
   * Restores remembered FSAA folder handles from IndexedDB on startup.
   * Calls ONLY `queryPermission({ mode: "read" })` (never prompts in the background):
   * - Granted + existing on disk: auto-mounts **read-only** (never auto-upgrades to read-write).
   * - Prompt/denied: hydrates the handle in memory as `"needs-permission"` so clicking
   *   `reconnect(savedId)` calls `requestPermission({ mode: "read" })` synchronously on gesture.
   * - Moved/deleted on disk: marks `"unavailable"`.
   */
  restore(): Promise<LocalFolderEntry[]> {
    if (this.restorePromise) return this.restorePromise;
    const run = (async () => {
      const saved = await this.state.handleStore.list().catch(() => [] as SavedMountRecord[]);
      // Snapshot every record's Forget epoch upfront so a same-tab forget() on a later
      // folder while an earlier folder awaits queryPermission() invalidates that entry.
      const startEpochs = new Map(saved.map((rec) => [rec.id, this.state.savedIdEpochs.get(rec.id) ?? 0]));
      for (const rec of saved) {
        const startEpoch = startEpochs.get(rec.id) ?? 0;
        const staleOrForgotten = () =>
          (this.state.savedIdEpochs.get(rec.id) ?? 0) !== startEpoch || this.state.forgettingIds.has(rec.id);
        if (staleOrForgotten() || this.state.findActiveBySavedId(rec.id)) continue;
        const handle = rec.handle as PermissionCapableHandle;
        let perm: PermissionState = "prompt";
        if (typeof handle.queryPermission === "function") {
          perm = await handle.queryPermission({ mode: "read" }).catch(() => "prompt" as PermissionState);
        }
        if (staleOrForgotten() || this.state.findActiveBySavedId(rec.id)) continue;
        if (perm === "granted") {
          const exists = await probeDirectoryExists(handle);
          // Precompute git-annex probe BEFORE the final serialized store existence check
          // so a peer Forget completing during the probe cannot be undone by Restore.
          let precomputed: { folderFs: FolderFs; hasGitAnnex: boolean; alreadyPersisted: boolean } | undefined;
          if (exists.ok && !staleOrForgotten() && !this.state.findActiveBySavedId(rec.id)) {
            const folderFs = new FolderFs(rec.handle, { readOnly: true });
            const hasGitAnnex = await detectGitAnnex(folderFs);
            precomputed = { folderFs, hasGitAnnex, alreadyPersisted: true };
          }
          await this.state.serializeSavedId(rec.id, async () => {
            if (staleOrForgotten() || this.state.findActiveBySavedId(rec.id)) return;
            // Verify inside the store's mutation lock that rec.id still exists and still
            // maps to rec.handle (so a peer cannot rebind rec.id while isSameEntry runs).
            let currentRec: SavedMountRecord | undefined;
            if (typeof this.state.handleStore.getIfMatches === "function") {
              currentRec = await this.state.handleStore.getIfMatches(rec.id, rec.handle).catch(() => undefined);
            } else {
              const fetched = await this.state.handleStore.get(rec.id).catch(() => undefined);
              if (fetched && (fetched.handle === rec.handle || (await handlesMatch(rec.handle, fetched.handle)))) {
                const again = await this.state.handleStore.get(rec.id).catch(() => undefined);
                if (again && again.handle === fetched.handle) {
                  currentRec = again;
                }
              }
            }
            if (!currentRec || staleOrForgotten() || this.state.findActiveBySavedId(rec.id)) return;
            if (!exists.ok) {
              this.state.remembered.set(currentRec.id, {
                record: currentRec,
                state: "unavailable",
                reason: exists.reason,
              });
              return;
            }
            try {
              // Always restore read-only, even if the user previously allowed writes in an earlier session.
              await this.callbacks.mountHandleInternal(rec.handle, "read", {
                savedId: currentRec.id,
                preferredAlias: currentRec.alias,
                persist: false,
                savedAt: currentRec.savedAt,
                expectedEpoch: startEpoch,
                precomputed,
              });
              this.state.remembered.delete(currentRec.id);
            } catch (error) {
              if (!staleOrForgotten()) {
                this.state.remembered.set(currentRec.id, {
                  record: currentRec,
                  state: "unavailable",
                  reason: `Could not auto-mount "${currentRec.label}": ${error instanceof Error ? error.message : String(error)}`,
                });
              }
            }
          });
        } else {
          const currentRec = await this.state.handleStore.get(rec.id).catch(() => undefined);
          if (!currentRec || staleOrForgotten() || this.state.findActiveBySavedId(rec.id)) continue;
          this.state.remembered.set(currentRec.id, {
            record: currentRec,
            state: "needs-permission",
            reason: "Permission required after reload. Click Reconnect to mount read-only.",
          });
        }
      }
      this.state.emit({ type: "restore", name: "" });
      return this.state.entries();
    })();
    const wrapped = run.finally(() => {
      if (this.restorePromise === wrapped) this.restorePromise = undefined;
    });
    this.restorePromise = wrapped;
    return wrapped;
  }

  /** Refreshes the in-memory remembered list when another tab adds or forgets a folder. */
  async syncRememberedFromStore(): Promise<void> {
    const saved = await this.state.handleStore.list().catch(() => [] as SavedMountRecord[]);
    const savedMap = new Map(saved.map((r) => [r.id, r]));
    const activeSavedIds = new Set(
      Array.from(this.state.records.values())
        .map((r) => r.info.savedId)
        .filter((id): id is string => Boolean(id)),
    );
    let changed = false;
    for (const id of [...this.state.remembered.keys()]) {
      if (this.state.forgettingIds.has(id)) continue;
      if (!savedMap.has(id) || activeSavedIds.has(id)) {
        this.state.remembered.delete(id);
        changed = true;
      }
    }
    for (const rec of saved) {
      if (activeSavedIds.has(rec.id) || this.state.forgettingIds.has(rec.id)) continue;
      if (!this.state.remembered.has(rec.id)) {
        this.state.remembered.set(rec.id, {
          record: rec,
          state: "needs-permission",
          reason: "Remembered from another tab. Click Reconnect to mount read-only.",
        });
        changed = true;
      }
    }
    if (changed) {
      this.state.emit({ type: "restore", name: "" });
    }
  }

  /**
   * Re-authorizes and mounts a remembered folder from a user click gesture.
   * Calls `handle.requestPermission({ mode: "read" })` synchronously as the first await
   * on the hydrated handle so browser transient user activation never expires.
   * Always mounts read-only; writes still require explicit `allowWrites(name)`.
   */
  reconnect(savedId: string): Promise<LocalMountInfo> {
    // Only revalidate raw key absence asynchronously when `savedId` has a superseded redirect;
    // the common direct hydrated path stays completely synchronous to preserve user activation.
    if (this.state.supersededIds.has(savedId)) {
      return this.resolveForgetTarget(savedId).then(({ targetId }) => this.reconnectDirect(targetId));
    }
    return this.reconnectDirect(savedId);
  }

  private reconnectDirect(targetId: string): Promise<LocalMountInfo> {
    const inFlight = this.reconnectInFlight.get(targetId);
    if (inFlight) return inFlight;
    const promise = this.doReconnect(targetId).finally(() => {
      if (this.reconnectInFlight.get(targetId) === promise) {
        this.reconnectInFlight.delete(targetId);
      }
    });
    this.reconnectInFlight.set(targetId, promise);
    return promise;
  }

  private async doReconnect(savedId: string): Promise<LocalMountInfo> {
    const existingActive = this.state.findActiveBySavedId(savedId);
    if (existingActive) {
      return { ...existingActive.info };
    }
    if (this.state.forgettingIds.has(savedId)) {
      throw new Error("Remembered local folder is being forgotten.");
    }
    const startEpoch = this.state.savedIdEpochs.get(savedId) ?? 0;
    const isForgotten = () =>
      (this.state.savedIdEpochs.get(savedId) ?? 0) !== startEpoch || this.state.forgettingIds.has(savedId);

    const hydrated = this.state.remembered.get(savedId);
    const rec = hydrated?.record ?? (await this.state.handleStore.get(savedId));
    if (!rec) {
      throw new Error("Remembered local folder was not found.");
    }
    const handle = rec.handle as PermissionCapableHandle;
    // Call requestPermission immediately as the first await while user activation is fresh.
    if (typeof handle.requestPermission === "function") {
      let granted: PermissionState;
      try {
        granted = await handle.requestPermission({ mode: "read" });
      } catch (err) {
        if (isUserActivationSecurityError(err)) {
          throw new Error(`Browser requires a fresh click to re-authorize "${rec.label}". Please click Reconnect again.`);
        }
        throw err;
      }
      if (isForgotten()) {
        throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
      }
      if (granted !== "granted") {
        this.state.remembered.set(rec.id, {
          record: rec,
          state: "needs-permission",
          reason: `Read permission was ${granted}. Click Reconnect to try again.`,
        });
        this.state.emit({
          type: "unavailable",
          name: rec.alias,
          savedId: rec.id,
          reason: `Read permission was not granted for "${rec.label}".`,
        });
        throw new Error(`Read permission was not granted for "${rec.label}".`);
      }
    } else if (typeof handle.queryPermission === "function") {
      const state = await handle.queryPermission({ mode: "read" }).catch(() => "denied" as PermissionState);
      if (isForgotten()) {
        throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
      }
      if (state !== "granted") {
        throw new Error(`Browser does not support re-authorizing "${rec.label}". Please mount it again.`);
      }
    }

    const exists = await probeDirectoryExists(handle);
    if (isForgotten()) {
      throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
    }
    if (!exists.ok) {
      this.state.remembered.set(rec.id, {
        record: rec,
        state: "unavailable",
        reason: exists.reason,
      });
      this.state.emit({ type: "unavailable", name: rec.alias, savedId: rec.id, reason: exists.reason });
      throw new Error(exists.reason || `Local folder "${rec.label}" is no longer available on disk.`);
    }

    // Precompute git-annex probe BEFORE the serialized existence-checked update so a
    // peer tab's Forget completing during the probe cannot be undone by reconnect's upsert.
    const folderFs = new FolderFs(rec.handle, { readOnly: true });
    const hasGitAnnex = await detectGitAnnex(folderFs);
    if (isForgotten()) {
      throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
    }

    return await this.state.serializeSavedId(savedId, async () => {
      if (isForgotten()) {
        throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
      }
      const activeNow = this.state.findActiveBySavedId(savedId);
      if (activeNow) {
        this.state.remembered.delete(savedId);
        return { ...activeNow.info };
      }
      const preferredBase = sanitizeMountBaseName(rec.alias || rec.label, this.state.host.isReservedName);
      // Require the record to still exist within the same serialized store operation so
      // a Forget in another tab can never be recreated by reconnect.
      let updated: SavedMountRecord;
      try {
        updated = await this.state.handleStore.upsert({
          alias: preferredBase,
          label: rec.label,
          handle: rec.handle,
          existingId: savedId,
          requireExisting: true,
        });
      } catch (err) {
        // Only remove the remembered row on a confirmed Forget (MountHandleNotFoundError).
        // Preserve the remembered row on transient storage/quota errors so the user can retry.
        if (err instanceof MountHandleNotFoundError) {
          this.state.remembered.delete(savedId);
        }
        throw err;
      }
      if (isForgotten()) {
        throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
      }
      const mounted = await this.callbacks.mountHandleInternal(rec.handle, "read", {
        savedId: updated.id,
        preferredAlias: rec.alias,
        persist: true,
        savedAt: updated.savedAt,
        expectedEpoch: startEpoch,
        requireExisting: true,
        precomputed: { folderFs, hasGitAnnex, alreadyPersisted: true },
      });
      this.state.remembered.delete(rec.id);
      return mounted;
    });
  }

  /**
   * Resolves a `supersededIds` chain for `forget()`, revalidating raw key absence in the
   * store at every hop so a peer reusing an old ID (or a malformed row at that key) is
   * never bypassed in favor of a different folder's canonical record.
   *
   * Storage errors propagate without deleting the redirect so retries recover cleanly,
   * and concurrent clearing of `supersededIds` safely stops traversal without `undefined`.
   */
  private async resolveForgetTarget(savedId: string): Promise<{ targetId: string; visited: string[] }> {
    let cur = savedId;
    const visited: string[] = [];
    const seen = new Set<string>();
    while (this.state.supersededIds.has(cur) && !seen.has(cur)) {
      const existsInStore =
        typeof this.state.handleStore.hasKey === "function"
          ? await this.state.handleStore.hasKey(cur)
          : Boolean(await this.state.handleStore.get(cur));
      if (existsInStore) {
        this.state.supersededIds.delete(cur);
        break;
      }
      const next = this.state.supersededIds.get(cur);
      if (!next) {
        // Another concurrent forget() cleared this redirect while hasKey() awaited.
        break;
      }
      seen.add(cur);
      visited.push(cur);
      cur = next;
    }
    return { targetId: cur, visited };
  }

  /**
   * Unmounts every active alias for `savedId` and deletes the remembered IndexedDB handle record.
   * Refuses deletion if another tab actively holds read-write access to `savedId`, and propagates
   * durable storage errors instead of reporting a false success. Never touches host files on disk.
   */
  async forget(savedId: string): Promise<void> {
    let resolved = await this.resolveForgetTarget(savedId);
    for (let hop = 0; hop < 4; hop++) {
      const currentId = resolved.targetId;
      const visitedRedirects = new Set<string>(resolved.visited);
      this.state.savedIdEpochs.set(currentId, (this.state.savedIdEpochs.get(currentId) ?? 0) + 1);
      for (const oldId of visitedRedirects) {
        this.state.savedIdEpochs.set(oldId, (this.state.savedIdEpochs.get(oldId) ?? 0) + 1);
      }
      this.state.forgettingIds.add(currentId);
      let nextResolved: { targetId: string; visited: string[] } | undefined;
      try {
        await this.state.serializeSavedId(currentId, async () => {
          const matchIds = new Set<string>([currentId, ...visitedRedirects]);
          const activeAliases = Array.from(this.state.records.entries())
            .filter(([, rec]) => Boolean(rec.info.savedId && matchIds.has(rec.info.savedId)))
            .map(([alias]) => alias);
          for (const alias of activeAliases) {
            await this.callbacks.unmountInternal(alias, matchIds);
          }
          // Re-check from the original `savedId` after unmounting: covers both an in-flight
          // upgrade adding a redirect AND a peer reusing an old redirected key while unmount waited.
          const afterUnmount = await this.resolveForgetTarget(savedId);
          if (afterUnmount.targetId !== currentId) {
            nextResolved = afterUnmount;
            return;
          }
          for (const v of afterUnmount.visited) visitedRedirects.add(v);
          const rem = this.state.remembered.get(currentId) ?? this.state.remembered.get(savedId);
          const labelName = activeAliases[0] || rem?.record.alias || currentId;
          const absentChecks = Array.from(visitedRedirects);
          let lockRes: { acquired: true; value: void } | { acquired: false };
          try {
            lockRes = await withMountWriteLockExclusiveIfAvailable(currentId, () =>
              this.state.handleStore.remove(
                currentId,
                absentChecks.length ? { ensureKeysAbsent: absentChecks } : undefined,
              ),
            );
          } catch (err) {
            if (err instanceof MountHandleRedirectStaleError) {
              // A peer reused one of the redirected source keys atomically before deletion;
              // drop the stale redirect and retry directly on the reused key.
              this.state.supersededIds.delete(err.reusedKey);
              nextResolved = await this.resolveForgetTarget(savedId);
              return;
            }
            throw err;
          }
          if (!lockRes.acquired) {
            throw new Error(
              `Cannot forget "${labelName}" while another Neurodesk tab holds read-write access to it. Close or unmount it in the other tab first.`,
            );
          }
          this.state.remembered.delete(currentId);
          for (const oldId of visitedRedirects) {
            this.state.remembered.delete(oldId);
            this.state.supersededIds.delete(oldId);
          }
          this.state.emit({ type: "forget", name: labelName, savedId: currentId });
        });
      } finally {
        this.state.forgettingIds.delete(currentId);
      }
      if (!nextResolved) return;
      resolved = nextResolved;
    }
    throw new Error(`Could not stabilize forget target for "${savedId}". Please try again.`);
  }
}
