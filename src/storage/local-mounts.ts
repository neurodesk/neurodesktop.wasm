import type { MountableFs } from "../app/files.ts";
import { FolderFs } from "../container/folder.ts";
import { FileListFs } from "./file-list-fs.ts";
import { createBrowserFolderPicker } from "./folder-picker.ts";
import type {
  FolderPicker,
  LocalFolderEntry,
  LocalMountEvent,
  LocalMountInfo,
  LocalMountsHost,
  LocalMountsLike,
  MountAccess,
  MountKind,
  MountableRuntime,
  PickedFolder,
} from "./local-mount-types.ts";
import { LocalMountRemembered } from "./local-mounts-remembered.ts";
import {
  LocalMountsState,
  type InternalMountRecord,
  type MountHandleInternalOptions,
} from "./local-mounts-state.ts";
import { LocalMountWriteLocks } from "./local-mounts-write-locks.ts";
import { createDefaultMountHandleStore } from "./mount-handles.ts";
import {
  isDefaultReservedMountName,
  outputPathFor,
  sanitizeMountBaseName,
} from "./mount-paths.ts";
import {
  detectGitAnnex,
  ensureWritePermission,
  isUserActivationSecurityError,
  type PermissionCapableHandle,
} from "./mount-permissions.ts";

export {
  createBrowserFolderPicker,
  isDefaultReservedMountName,
  outputPathFor,
  sanitizeMountBaseName,
};
export type {
  FolderPicker,
  LocalFolderEntry,
  LocalMountEvent,
  LocalMountInfo,
  LocalMountsHost,
  LocalMountsLike,
  MountAccess,
  MountKind,
  MountableRuntime,
  PickedFolder,
};

/**
 * Shared local folder mount lifecycle manager for JupyterLite, Containers, and VS Code.
 * Enforces read-only by default, synchronous collision-free alias reservation, OPFS exclusion
 * ordering, explicit write-permission upgrades, and clean unmount + guest VM replay.
 */
export class LocalMounts implements LocalMountsLike {
  private readonly state: LocalMountsState;
  private readonly writeLocks: LocalMountWriteLocks;
  private readonly rememberedOps: LocalMountRemembered;
  private readonly picker: FolderPicker;
  private readonly ownsHandleStore: boolean;
  private readonly unsubscribeExternal: () => void;

  constructor(host: LocalMountsHost, picker?: FolderPicker) {
    this.picker = picker ?? createBrowserFolderPicker();
    this.ownsHandleStore = !host.handleStore;
    const handleStore = host.handleStore ?? createDefaultMountHandleStore();
    this.state = new LocalMountsState(host, handleStore);
    this.writeLocks = new LocalMountWriteLocks(this.state);
    this.rememberedOps = new LocalMountRemembered(this.state, {
      mountHandleInternal: (handle, access, options) => this.mountHandleInternal(handle, access, options),
      unmountInternal: (name, onlyIfSavedId) => this.unmountInternal(name, onlyIfSavedId),
    });
    this.unsubscribeExternal = handleStore.onExternalChange(() => {
      void this.rememberedOps.syncRememberedFromStore();
    });
  }

  get capability(): "fsa" | "file-list" | "none" {
    return this.picker.capability;
  }

  /** False when IndexedDB handle storage is unavailable and fell back to memory-only. */
  get persistentHandles(): boolean {
    return this.state.handleStore.persistent;
  }

  list(): LocalMountInfo[] {
    return this.state.list();
  }

  /**
   * Unified list of active mounted folders AND remembered (unmounted) folders
   * awaiting one-click reconnect or forget.
   */
  entries(): LocalFolderEntry[] {
    return this.state.entries();
  }

  get(name: string): LocalMountInfo | undefined {
    const rec = this.state.records.get(name);
    return rec ? { ...rec.info } : undefined;
  }

  getHandle(name: string): FileSystemDirectoryHandle | undefined {
    return this.state.records.get(name)?.folderFs?.rootHandle;
  }

  onChange(listener: (event: LocalMountEvent, all: LocalMountInfo[]) => void): () => void {
    this.state.listeners.add(listener);
    return () => this.state.listeners.delete(listener);
  }

  restore(): Promise<LocalFolderEntry[]> {
    return this.rememberedOps.restore();
  }

  reconnect(savedId: string): Promise<LocalMountInfo> {
    return this.rememberedOps.reconnect(savedId);
  }

  forget(savedId: string): Promise<void> {
    return this.rememberedOps.forget(savedId);
  }

  dispose(): void {
    this.unsubscribeExternal();
    for (const rec of this.state.records.values()) {
      rec.releaseWriteLock?.();
      rec.releaseWriteLock = undefined;
    }
    if (this.ownsHandleStore) {
      this.state.handleStore.close();
    }
  }

  async mount(access: MountAccess = "read"): Promise<LocalMountInfo | undefined> {
    if (this.picker.capability === "none") {
      throw new Error("This browser does not support local folder selection.");
    }
    // Always open the directory picker in read mode first so write access is never
    // requested before checking exclusive write-lock contention for the chosen folder.
    const picked = await this.picker.pick("read");
    if (!picked) return undefined;
    return await this.mountPicked(picked, access);
  }

  /** Attaches a folder already chosen via `FolderPicker.pick()` (used by `LazyLocalMounts`). */
  async mountPicked(picked: PickedFolder, access: MountAccess = "read"): Promise<LocalMountInfo> {
    if (picked.kind === "fsa") {
      return await this.mountHandle(picked.handle, access);
    }
    return await this.mountFileList(picked.files, picked.name);
  }

  async mountHandle(
    handle: FileSystemDirectoryHandle,
    access: MountAccess = "read",
    options: { savedId?: string; preferredAlias?: string; persist?: boolean } = {},
  ): Promise<LocalMountInfo> {
    const label = handle.name || "folder";
    const folderFs = new FolderFs(handle, { readOnly: access === "read" });
    // Perform async git-annex probe & IDB upsert BEFORE reserving the alias so alias
    // reservation, memory existence check, placeholder creation, and workspace registration
    // execute in one synchronous turn with zero TOCTOU gap.
    const hasGitAnnex = await detectGitAnnex(folderFs);
    const preferredBase = sanitizeMountBaseName(options.preferredAlias || label, this.state.host.isReservedName);
    const preUpsertEpoch = options.savedId ? (this.state.savedIdEpochs.get(options.savedId) ?? 0) : undefined;
    let savedId = options.savedId;
    let savedAt: number | undefined;
    if (options.persist !== false) {
      try {
        const stored = await this.state.handleStore.upsert({
          alias: preferredBase,
          label,
          handle,
          existingId: savedId,
        });
        savedId = stored.id;
        savedAt = stored.savedAt;
      } catch {
        // Non-fatal: mount still succeeds even when IndexedDB is blocked or unavailable.
      }
    }
    if (savedId) {
      const startEpoch =
        preUpsertEpoch !== undefined && savedId === options.savedId
          ? preUpsertEpoch
          : (this.state.savedIdEpochs.get(savedId) ?? 0);
      return await this.state.serializeSavedId(savedId, () =>
        this.mountHandleInternal(handle, access, {
          savedId,
          preferredAlias: options.preferredAlias,
          persist: options.persist,
          savedAt,
          precomputed: { folderFs, hasGitAnnex, alreadyPersisted: options.persist !== false },
          expectedEpoch: startEpoch,
        }),
      );
    }
    return await this.mountHandleInternal(handle, access, {
      preferredAlias: options.preferredAlias,
      persist: false,
      precomputed: { folderFs, hasGitAnnex, alreadyPersisted: true },
    });
  }

  private async mountHandleInternal(
    handle: FileSystemDirectoryHandle,
    access: MountAccess,
    options: MountHandleInternalOptions,
  ): Promise<LocalMountInfo> {
    const label = handle.name || "folder";
    if (
      options.savedId &&
      options.expectedEpoch !== undefined &&
      ((this.state.savedIdEpochs.get(options.savedId) ?? 0) !== options.expectedEpoch ||
        this.state.forgettingIds.has(options.savedId))
    ) {
      throw new Error(`Local folder "${label}" was forgotten while mounting.`);
    }
    const folderFs = options.precomputed?.folderFs ?? new FolderFs(handle, { readOnly: access === "read" });
    const hasGitAnnex = options.precomputed?.hasGitAnnex ?? (await detectGitAnnex(folderFs));
    const preferredBase = sanitizeMountBaseName(options.preferredAlias || label, this.state.host.isReservedName);
    let savedId = options.savedId;
    let savedAt = options.savedAt;
    if (options.persist !== false && !options.precomputed?.alreadyPersisted) {
      try {
        const stored = await this.state.handleStore.upsert({
          alias: preferredBase,
          label,
          handle,
          existingId: savedId,
          requireExisting: options.requireExisting,
        });
        savedId = stored.id;
        savedAt = stored.savedAt;
      } catch (err) {
        if (options.requireExisting) throw err;
        // Non-fatal: mount still succeeds even when IndexedDB is blocked or unavailable.
      }
    }
    let effectiveAccess: MountAccess = access;
    let downgradedForUserActivation = false;
    let releaseWriteLock: (() => void) | undefined;
    if (effectiveAccess === "readwrite") {
      const locked = await this.writeLocks.acquireVerifiedWriteLock(savedId, preferredBase, label, handle);
      savedId = locked.savedId;
      savedAt = locked.savedAt;
      releaseWriteLock = locked.releaseWriteLock;
      try {
        await ensureWritePermission(handle as PermissionCapableHandle, label);
      } catch (err) {
        releaseWriteLock();
        releaseWriteLock = undefined;
        if (isUserActivationSecurityError(err)) {
          // If Chromium's ~5s transient user activation expired while the user navigated
          // the OS directory picker, fall back cleanly to a read-only mount with an
          // upgrade button instead of failing the mount outright.
          effectiveAccess = "read";
          downgradedForUserActivation = true;
          folderFs.setReadOnly(true);
        } else {
          throw err;
        }
      }
    }
    const alias = this.state.reserveUniqueAlias(options.preferredAlias || label);
    try {
      const info = await this.attachPicked(alias, {
        label,
        kind: "fsa",
        access: effectiveAccess,
        canUpgrade: effectiveAccess === "read",
        hasGitAnnex,
        fs: folderFs,
        folderFs,
        savedId,
        savedAt,
        releaseWriteLock,
      });
      if (downgradedForUserActivation) {
        this.state.emit({
          type: "notice",
          name: alias,
          mount: { ...info },
          savedId,
          reason: `Mounted "/data/${alias}" read-only because browser write-permission activation expired while choosing the folder. Click "Allow Writes" to enable writes.`,
        });
      }
      if (savedId) {
        this.state.remembered.delete(savedId);
        // Only compare expectedEpoch when savedId did not switch to a different canonical ID.
        const epochStillValid =
          options.expectedEpoch === undefined ||
          savedId !== options.savedId ||
          (this.state.savedIdEpochs.get(savedId) ?? 0) === options.expectedEpoch;
        if (options.persist !== false && alias !== preferredBase && epochStillValid) {
          await this.state.handleStore
            .upsert({ alias, label, handle, existingId: savedId, requireExisting: true })
            .catch(() => {});
        }
      }
      return info;
    } catch (error) {
      releaseWriteLock?.();
      throw error;
    }
  }

  async mountFileList(files: readonly File[], fallbackName = "local_folder"): Promise<LocalMountInfo> {
    const fs = new FileListFs(files, fallbackName);
    const label = fs.rootName || fallbackName;
    const hasGitAnnex = await detectGitAnnex(fs);
    const alias = this.state.reserveUniqueAlias(label);
    return await this.attachPicked(alias, {
      label,
      kind: "file-list",
      access: "read",
      canUpgrade: false,
      hasGitAnnex,
      skippedEntries: fs.skippedCount,
      fs,
    });
  }

  private async attachPicked(
    alias: string,
    spec: {
      label: string;
      kind: MountKind;
      access: MountAccess;
      canUpgrade: boolean;
      hasGitAnnex: boolean;
      skippedEntries?: number;
      fs: MountableFs;
      folderFs?: FolderFs;
      savedId?: string;
      savedAt?: number;
      releaseWriteLock?: () => void;
    },
  ): Promise<LocalMountInfo> {
    const { workspace } = this.state.host;
    let createdPlaceholder = false;
    let attachedRuntime: MountableRuntime | undefined;
    // Register exclusion, placeholder, and mount record synchronously BEFORE any await
    // so no concurrent workspace write can appear at `/<alias>` and get shadowed.
    if (workspace.memory.exists(`/${alias}`)) {
      this.state.reservedNames.delete(alias);
      throw new Error(`Workspace path "/data/${alias}" already exists; cannot mount over it.`);
    }
    workspace.folders.set(alias, spec.fs);
    let info: LocalMountInfo;
    let record: InternalMountRecord;
    try {
      workspace.memory.mkdirp(`/${alias}`);
      createdPlaceholder = true;
      info = {
        name: alias,
        label: spec.label,
        kind: spec.kind,
        access: spec.access,
        canUpgrade: spec.canUpgrade,
        hasGitAnnex: spec.hasGitAnnex || undefined,
        skippedEntries: spec.skippedEntries || undefined,
        mountId: this.state.nextMountId++,
        savedId: spec.savedId,
      };
      record = {
        info,
        fs: spec.fs,
        folderFs: spec.folderFs,
        createdPlaceholder,
        attachedRuntime,
        releaseWriteLock: spec.releaseWriteLock,
        savedAt: spec.savedAt,
      };
      this.state.records.set(alias, record);
      this.state.reservedNames.delete(alias);
    } catch (error) {
      if (createdPlaceholder) {
        try {
          workspace.memory.rm(`/${alias}`, { recursive: true, force: true });
        } catch {}
      }
      workspace.folders.delete(alias);
      this.state.reservedNames.delete(alias);
      throw error;
    }

    return await this.state.serializeAlias(alias, async () => {
      try {
        if (this.state.runtime && record.attachedRuntime !== this.state.runtime) {
          const rt = this.state.runtime;
          await rt.mountFolder(alias, spec.fs, { readOnly: spec.access === "read" });
          if (this.state.runtime === rt && this.state.records.get(alias) === record) {
            attachedRuntime = rt;
            record.attachedRuntime = rt;
          } else {
            await rt.unmountFolder(alias).catch(() => {});
          }
        }
        this.state.emit({ type: "attach", name: alias, mount: { ...info } });
        return { ...info };
      } catch (error) {
        this.state.records.delete(alias);
        if (attachedRuntime) {
          await attachedRuntime.unmountFolder(alias).catch(() => {});
        }
        if (createdPlaceholder) {
          try {
            workspace.memory.rm(`/${alias}`, { recursive: true, force: true });
          } catch {}
        }
        workspace.folders.delete(alias);
        throw error;
      }
    });
  }

  /**
   * Explicitly upgrades a read-only FSAA mount to `readwrite` from a user gesture.
   * Requests browser `readwrite` permission, unlocks `FolderFs`, and remounts in the guest VM if attached.
   */
  async allowWrites(name: string): Promise<LocalMountInfo> {
    return await this.state.serializeAlias(name, async () => {
      const rec = this.state.records.get(name);
      if (!rec) throw new Error(`Local folder "${name}" is not mounted.`);
      if (rec.info.kind !== "fsa" || !rec.folderFs) {
        throw new Error(`Local folder "${name}" is a read-only browser snapshot and cannot be upgraded to read-write.`);
      }
      if (rec.info.access === "readwrite") return { ...rec.info };
      const handle = rec.folderFs.rootHandle as PermissionCapableHandle;
      const locked = await this.writeLocks.acquireVerifiedWriteLock(
        rec.info.savedId,
        name,
        rec.info.label,
        handle,
        name,
        name,
      );
      const releaseWriteLock = locked.releaseWriteLock;
      try {
        await ensureWritePermission(handle, name);
        const rt = rec.attachedRuntime;
        if (rt && this.state.runtime === rt) {
          await rt.unmountFolder(name);
          rec.folderFs.setReadOnly(false);
          if (this.state.runtime === rt && rec.attachedRuntime === rt) {
            try {
              await rt.mountFolder(name, rec.fs, { readOnly: false });
            } catch (err) {
              rec.folderFs.setReadOnly(true);
              if (this.state.runtime === rt && rec.attachedRuntime === rt) {
                await rt.mountFolder(name, rec.fs, { readOnly: true }).catch(() => {});
              }
              throw err;
            }
            if (this.state.runtime !== rt || rec.attachedRuntime !== rt) {
              await rt.unmountFolder(name).catch(() => {});
            }
          }
        } else {
          rec.folderFs.setReadOnly(false);
        }
      } catch (err) {
        releaseWriteLock();
        throw err;
      }
      rec.releaseWriteLock = releaseWriteLock;
      rec.savedAt = locked.savedAt;
      rec.info = { ...rec.info, savedId: locked.savedId, access: "readwrite", canUpgrade: false };
      this.state.emit({ type: "update", name, mount: { ...rec.info } });
      return { ...rec.info };
    });
  }

  /**
   * Requests browser `readwrite` permission on the underlying FSAA directory handle for an
   * explicit one-shot export WITHOUT unlocking `FolderFs` or remounting the guest VM read-write.
   * Verifies `expectedMountId` when supplied so replacing a mount while a confirmation dialog is
   * open can never write to a different host folder.
   */
  async requestExportHandle(name: string, expectedMountId?: number): Promise<FileSystemDirectoryHandle> {
    return await this.state.serializeAlias(name, async () => {
      const rec = this.state.records.get(name);
      if (!rec) throw new Error(`Local folder "${name}" is not mounted.`);
      if (expectedMountId !== undefined && rec.info.mountId !== expectedMountId) {
        throw new Error(`Local folder "${name}" was replaced after planning; please retry the export.`);
      }
      if (rec.info.kind !== "fsa" || !rec.folderFs) {
        throw new Error(`Local folder "${name}" is a read-only browser snapshot and cannot receive exported files.`);
      }
      const handle = rec.folderFs.rootHandle as PermissionCapableHandle;
      if (typeof handle.queryPermission === "function") {
        const cur = await handle.queryPermission({ mode: "readwrite" }).catch(() => "prompt" as PermissionState);
        if (cur !== "granted") {
          if (typeof handle.requestPermission !== "function") {
            throw new Error(`Browser does not support requesting write permission for "${name}".`);
          }
          const granted = await handle.requestPermission({ mode: "readwrite" });
          if (granted !== "granted") {
            throw new Error(`Write permission was not granted for "${name}".`);
          }
        }
      }
      return rec.folderFs.rootHandle;
    });
  }

  /**
   * Verifies read permission on an FSAA mount; emits `unavailable` if permission was revoked.
   */
  async checkAccess(name: string): Promise<boolean> {
    const rec = this.state.records.get(name);
    if (!rec) return false;
    if (rec.folderFs) {
      const handle = rec.folderFs.rootHandle as PermissionCapableHandle;
      if (typeof handle.queryPermission === "function") {
        const state = await handle.queryPermission({ mode: rec.info.access }).catch(() => "denied" as PermissionState);
        if (state !== "granted") {
          this.state.emit({
            type: "unavailable",
            name,
            mount: { ...rec.info },
            reason: `Permission for "${name}" is ${state}; re-authorize or remount the folder.`,
          });
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Cleanly unmounts a local folder. Unmounts from the guest VM first; if the guest
   * reports `EBUSY`, ownership is retained and an actionable error is thrown.
   */
  async unmount(name: string): Promise<void> {
    await this.unmountInternal(name);
  }

  private async unmountInternal(name: string, onlyIfSavedId?: ReadonlySet<string>): Promise<void> {
    await this.state.serializeAlias(name, async () => {
      const rec = this.state.records.get(name);
      if (!rec) return;
      if (onlyIfSavedId && (!rec.info.savedId || !onlyIfSavedId.has(rec.info.savedId))) {
        return;
      }
      const rt = rec.attachedRuntime;
      if (rt) {
        await rt.unmountFolder(name);
        if (rec.attachedRuntime === rt) rec.attachedRuntime = undefined;
      }
      rec.releaseWriteLock?.();
      rec.releaseWriteLock = undefined;
      // Remove owned empty placeholder BEFORE deleting the OPFS exclusion from `workspace.folders`.
      if (rec.createdPlaceholder) {
        try {
          this.state.host.workspace.memory.rm(`/${name}`, { recursive: true, force: true });
        } catch {}
      }
      this.state.host.workspace.folders.delete(name);
      this.state.records.delete(name);
      if (rec.info.savedId && rec.folderFs) {
        this.state.remembered.set(rec.info.savedId, {
          record: {
            id: rec.info.savedId,
            alias: rec.info.name,
            label: rec.info.label,
            handle: rec.folderFs.rootHandle,
            savedAt: rec.savedAt ?? Date.now(),
            lastMountedAt: Date.now(),
          },
          state: "needs-permission",
          reason: "Unmounted for this session. Click Reconnect to mount read-only or Forget to remove.",
        });
      }
      this.state.emit({ type: "detach", name, mount: { ...rec.info }, savedId: rec.info.savedId });
    });
  }

  /**
   * Attaches (or detaches when `undefined`) a ContainerRuntime, replaying all currently
   * mounted local folders into the guest VM at `/data/<name>`. Per-mount failures are isolated
   * (emitting `unavailable`) so one stale/revoked host folder never aborts VM startup.
   */
  async attachRuntime(rt: MountableRuntime | undefined): Promise<void> {
    this.state.runtime = rt;
    if (!rt) {
      for (const rec of this.state.records.values()) {
        rec.attachedRuntime = undefined;
      }
      return;
    }
    for (const alias of Array.from(this.state.records.keys())) {
      await this.state.serializeAlias(alias, async () => {
        const latest = this.state.records.get(alias);
        if (!latest || this.state.runtime !== rt) return;
        if (latest.attachedRuntime === rt) return;
        try {
          await rt.mountFolder(alias, latest.fs, { readOnly: latest.info.access === "read" });
          if (this.state.runtime === rt && this.state.records.get(alias) === latest) {
            latest.attachedRuntime = rt;
          } else {
            await rt.unmountFolder(alias).catch(() => {});
          }
        } catch (err) {
          this.state.emit({
            type: "unavailable",
            name: alias,
            mount: { ...latest.info },
            reason: `Could not attach "/data/${alias}" to container VM (${err instanceof Error ? err.message : String(err)}).`,
          });
        }
      });
    }
  }
}
