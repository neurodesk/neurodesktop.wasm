import type { Workspace } from "../app/files.ts";
import type { CacheBudgetPreset, PruneResult } from "../cvmfs/cache.ts";
import { OpfsDrainController } from "./opfs-drain.ts";
import {
  OpfsSession,
  STARTUP_LOCK_WAIT_MS,
  type FlushResult,
  type OpfsInitResult,
  type OpfsPersistenceOptions,
} from "./opfs-session.ts";
import {
  clearOpfsData,
  errorText,
  getContainerSourceMode,
  isOpfsSupported,
  isPersistEnabled,
  resolveExistingSlot,
  restoreSlotIntoWorkspace,
  setContainerSourceMode,
  setPersistPreference,
  type ContainerSourceMode,
  type OpfsState,
} from "./opfs-slots.ts";
import { OpfsWriterLock } from "./opfs-writer-lock.ts";
import type { OpfsSummaryReader, StorageSummary } from "./storage-summary.ts";

export {
  clearOpfsData,
  getContainerSourceMode,
  isOpfsSupported,
  isPersistEnabled,
  setContainerSourceMode,
  setPersistPreference,
  type CacheBudgetPreset,
  type ContainerSourceMode,
  type FlushResult,
  type OpfsInitResult,
  type OpfsState,
  type OpfsSummaryReader,
  type PruneResult,
  type StorageSummary,
};

/**
 * Shared cross-view OPFS `/data` persistence engine used by JupyterLite,
 * Containers, and VS Code.
 *
 * Safety invariants:
 * - Acquires the single-writer Web Lock BEFORE restoring a writable session (with
 *   a bounded startup wait so page-to-page navigation handoffs succeed cleanly).
 * - Never fails open on lock errors; if another tab holds the writer lock, restores
 *   a strictly read-only snapshot (`state === "readonly"`) and requires a reload to
 *   resume writing so stale snapshots can never overwrite newer edits.
 * - Uses unambiguous `v2:slot-a` / `v2:slot-b` pointers in `active.txt` with separated
 *   `<slot>/files/...` and `<slot>/meta.json` (`{ version: 2, revision, symlinks }`),
 *   so legacy user paths like `/data/files/` or `/data/meta.json` never collide.
 * - Tracks committed `revision` IDs so disabling and re-enabling after another tab
 *   saved newer data refuses to clobber it instead of overwriting stale memory.
 * - Holds the writer lock until all in-flight OPFS mutations finish before releasing,
 *   and serializes `initOnStartup`, `enableAndSync`, `disable`, and `clearStored`.
 * - Rebuilds symlinks authoritatively from `workspace.memory` on every `meta.json` write
 *   so metadata write retries never drop symlink changes, and preserves stored OPFS entries
 *   whose top-level name collides with a mounted local folder.
 */
export class OpfsPersistence {
  private readonly session: OpfsSession;
  private readonly writerLock: OpfsWriterLock;
  private readonly drain: OpfsDrainController;

  constructor(workspace: Workspace, options?: OpfsPersistenceOptions) {
    this.session = new OpfsSession(workspace, options);
    this.drain = new OpfsDrainController(this.session);
    this.writerLock = new OpfsWriterLock(this.session, {
      onFlushForHide: () => {
        void this.drain.flushNow(3000);
      },
    });
  }

  state(): OpfsState {
    return this.session.state;
  }

  isEnabled(): boolean {
    return this.session.state === "writing";
  }

  isReadOnly(): boolean {
    return this.session.state === "readonly";
  }

  writerLockAvailable(): boolean {
    return this.session.state === "readonly" && this.session.writerLockAvailable;
  }

  /**
   * Probes whether the OPFS writer lock is currently unheld (read-only hint only;
   * NEVER promotes a read-only tab to writing in place — caller must reload to acquire).
   */
  probeWriterLockAvailable(): Promise<boolean> {
    return this.writerLock.probeAvailable();
  }

  lastError(): string | undefined {
    return this.session.lastError;
  }

  hasPendingWrites(): boolean {
    return (
      this.session.flushing ||
      this.session.opInFlightCount > 0 ||
      this.session.dirtyPaths.size > 0 ||
      this.session.removedPaths.size > 0 ||
      this.session.metaDirty ||
      Boolean(this.session.flushTimer) ||
      this.session.retryAttempt > 0
    );
  }

  private setState(next: OpfsState, errorMsg?: string): void {
    this.session.state = next;
    this.session.lastError = errorMsg;
    this.writerLock.syncReadonlyWatcher();
    if (errorMsg) this.session.onError?.(errorMsg);
    this.session.onStateChange?.(next);
  }

  /**
   * Stops accepting new mutations and waits for any already-started OPFS batch/operation
   * to complete atomically BEFORE switching state and releasing the writer lock.
   * Does not modify localStorage preference.
   */
  private async stopMirroringAsync(state: "disabled" | "readonly" | "error", errorMsg?: string): Promise<void> {
    this.session.stopRequested = true;
    this.drain.teardownWatchers();
    await this.session.opChain.catch(() => {});
    this.session.state = state;
    this.session.lastError = errorMsg;
    this.session.stopRequested = false;
    this.writerLock.syncReadonlyWatcher();
    this.writerLock.release();
    if (errorMsg) this.session.onError?.(errorMsg);
    this.session.onStateChange?.(state);
  }

  /**
   * Startup lifecycle for every view: acquires the writer lock BEFORE restoring
   * from OPFS, migrates legacy layouts atomically under the lock, and falls back
   * cleanly to read-only restore if another tab holds the writer lock.
   */
  initOnStartup(
    options: {
      waitMs?: number;
      onProgress?: (msg: string) => void;
    } = {},
  ): Promise<OpfsInitResult> {
    return this.session.runLifecycle(async () => {
      this.writerLock.attachLifecycleListeners();
      if (!isPersistEnabled()) {
        this.setState("disabled");
        return { state: "disabled", files: 0, bytes: 0 };
      }

      options.onProgress?.("Restoring persisted /data files from OPFS…");
      const lock = await this.writerLock.acquire(options.waitMs ?? STARTUP_LOCK_WAIT_MS);

      if (!lock.acquired) {
        if (lock.reason === "busy") {
          let files = 0;
          let bytes = 0;
          try {
            const resolved = await resolveExistingSlot();
            if (resolved) {
              const restored = await restoreSlotIntoWorkspace(this.session.workspace, resolved, {
                tolerateMissing: true,
              });
              files = restored.files;
              bytes = restored.bytes;
            }
          } catch (err) {
            const msg = `Another Neurodesk tab is saving /data; read-only restore failed: ${errorText(err)}`;
            this.setState("readonly", msg);
            return { state: "readonly", files: 0, bytes: 0, error: msg };
          }
          const msg = "Another Neurodesk tab is saving /data (not saving in this tab).";
          this.setState("readonly", msg);
          return { state: "readonly", files, bytes, error: msg };
        }

        const msg = `Could not acquire OPFS writer lock: ${errorText(lock.error)}`;
        this.setState("error", msg);
        return { state: "error", files: 0, bytes: 0, error: msg };
      }

      // Exclusive writer lock is held: restore BEFORE exposing workspace or installing watchers.
      let files = 0;
      let bytes = 0;
      let needsV2Snapshot = false;
      try {
        const resolved = await resolveExistingSlot();
        if (resolved) {
          const restored = await restoreSlotIntoWorkspace(this.session.workspace, resolved);
          files = restored.files;
          bytes = restored.bytes;
          if (resolved.layout === "v2") {
            this.session.loadedRevision = resolved.revision;
          } else {
            needsV2Snapshot = true;
          }
        } else {
          needsV2Snapshot = true;
        }
      } catch (err) {
        const msg = `OPFS restore failed (writes paused to protect stored data): ${errorText(err)}`;
        await this.stopMirroringAsync("error", msg);
        return { state: "error", files: 0, bytes: 0, error: msg };
      }

      this.session.state = "writing";
      this.session.lastError = undefined;
      this.writerLock.syncReadonlyWatcher();

      if (needsV2Snapshot) {
        try {
          await this.drain.syncAll();
        } catch (err) {
          const msg = `OPFS format initialization failed: ${errorText(err)}`;
          await this.stopMirroringAsync("error", msg);
          return { state: "error", files, bytes, error: msg };
        }
      }

      this.drain.installWatchers();
      this.session.onStateChange?.("writing");
      return { state: "writing", files, bytes };
    });
  }

  markDirty(path: string, isMetaChange = false, wasRemoved = false): void {
    this.drain.markDirty(path, isMetaChange, wasRemoved);
  }

  /**
   * Explicit user opt-out: disables persistence, writes preference `"0"`, discards
   * pending dirty paths, waits for any in-flight OPFS writes to finish, and only then
   * releases the writer lock. Keeps `loadedRevision` so re-enabling detects external writes.
   */
  disable(): Promise<void> {
    return this.session.runLifecycle(
      async () => {
        setPersistPreference(false);
        this.session.clearDirtyState();
        await this.stopMirroringAsync("disabled");
      },
      { isToggle: true },
    );
  }

  /**
   * Enables persistence, acquires the writer lock, checks revision/read-only safety so
   * stale tabs never overwrite newer OPFS snapshots, merges non-conflicting entries if
   * this session has never restored from OPFS, snapshots atomically into the inactive
   * v2 slot (preserving any stored entries under mounted folder names), and flips `active.txt`.
   */
  enableAndSync(): Promise<{ mergedFiles: number }> {
    return this.session.runLifecycle(async () => {
      this.writerLock.attachLifecycleListeners();
      if (!isOpfsSupported()) {
        throw new Error("Origin Private File System (OPFS) is not available in this browser.");
      }
      if (this.session.state === "readonly") {
        throw new Error(
          "This tab opened in read-only mode while another tab held /data. Reload this tab to resume saving without overwriting newer changes.",
        );
      }
      if (this.session.state === "writing") {
        return { mergedFiles: 0 };
      }

      const lock = await this.writerLock.acquire(0);
      if (!lock.acquired) {
        if (lock.reason === "busy") {
          const msg = "Another Neurodesk tab is already saving /data to OPFS. Close it or disable persistence there first.";
          this.setState("readonly", msg);
          throw new Error(msg);
        }
        const msg = `Could not acquire OPFS writer lock: ${errorText(lock.error)}`;
        this.setState("error", msg);
        throw new Error(msg);
      }

      let mergedFiles = 0;
      try {
        await navigator.storage?.persist?.().catch(() => false);
        const existing = await resolveExistingSlot();
        if (this.session.loadedRevision !== undefined) {
          if (!existing) {
            throw new Error(
              "Browser storage (/data) was cleared in another tab. Reload this tab before enabling persistence.",
            );
          }
          if (existing.revision !== this.session.loadedRevision) {
            throw new Error(
              "Another tab saved newer changes to /data in browser storage. Reload this tab to load the latest /data before enabling persistence.",
            );
          }
        } else if (existing) {
          const restored = await restoreSlotIntoWorkspace(this.session.workspace, existing, {
            skipExisting: true,
          });
          mergedFiles = restored.files;
          this.session.loadedRevision = existing.revision;
        }

        this.session.stopRequested = false;
        this.session.state = "writing";
        this.session.lastError = undefined;
        this.writerLock.syncReadonlyWatcher();
        this.drain.installWatchers();
        await this.drain.syncAll();
        if (this.session.state === "writing") {
          setPersistPreference(true);
          this.session.onStateChange?.("writing");
        }
        return { mergedFiles };
      } catch (err) {
        const msg = errorText(err);
        await this.stopMirroringAsync(isPersistEnabled() ? "error" : "disabled", msg);
        throw err;
      }
    }, { isToggle: true });
  }

  /**
   * Atomically snapshots all in-memory `/data` files into the inactive v2 slot
   * (`<slot>/files` + `<slot>/meta.json`), preserves any stored entries colliding with
   * currently mounted local folders, flips `active.txt` to `v2:<slot>`, and only then
   * cleans up the previous slot and any legacy directory.
   */
  syncAll(options: { tolerateBrokenExisting?: boolean } = {}): Promise<void> {
    return this.drain.syncAll(options);
  }

  /**
   * Drains all pending dirty writes and in-flight operations up to `timeoutMs`,
   * reporting exact completion status so view navigation never drops unsaved files.
   */
  flushNow(timeoutMs = 5000): Promise<FlushResult> {
    return this.drain.flushNow(timeoutMs);
  }

  /**
   * Detaches OPFS mirroring and releases the writer lock without clearing persisted OPFS files
   * or changing the user's preference (used when a guest `/data` mount fails).
   */
  suspend(reason: string): Promise<void> {
    return this.session.runLifecycle(() => this.stopMirroringAsync("error", reason));
  }

  /**
   * Flushes pending OPFS writes before same-tab navigation to another Neurodesk view.
   * Waits for any in-flight enable/disable lifecycle toggle first so toggling Persist `/data`
   * immediately before switching views never silently drops the pending snapshot.
   * Keeps the writer lock held until document teardown so a cancelled unload never
   * drops lock ownership. Prompts the user if pending changes could not be flushed.
   */
  async beforeNavigate(): Promise<boolean> {
    if (this.session.toggleInFlightCount > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        this.session.lifecycleChain.then(() => true, () => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 5000);
        }),
      ]);
      clearTimeout(timer);
      if (!settled) {
        return window.confirm(
          "Still updating /data persistence in browser storage. Leave anyway?",
        );
      }
    }
    if (this.session.state !== "writing") return true;
    const res = await this.flushNow(5000);
    if (res.ok) return true;
    const countText = res.pending > 0 ? `${res.pending} pending change(s)` : "recent changes";
    return window.confirm(
      `Could not finish saving ${countText} in /data to browser storage (${res.error ?? "unknown error"}). Leave anyway?`,
    );
  }

  /**
   * Acquires the cross-tab writer lock and deletes all OPFS data BEFORE disabling
   * persistence or clearing dirty paths/preferences.
   */
  clearStored(): Promise<void> {
    return this.session.runLifecycle(async () => {
      const hadLock = this.writerLock.isHeld();
      const lock = await this.writerLock.acquire(0);
      if (!lock.acquired) {
        throw new Error(
          lock.reason === "busy"
            ? "Another Neurodesk tab is actively writing to OPFS. Close it or disable persistence there before clearing."
            : `Could not acquire OPFS writer lock: ${errorText(lock.error)}`,
        );
      }
      const wasWriting = this.session.state === "writing";
      let cleared = false;
      try {
        // Pause scheduling/draining flushes while keeping watchers active so edits made
        // during clearOpfsData() are still recorded in dirtyPaths if deletion fails.
        this.session.stopRequested = true;
        this.drain.clearFlushTimer();
        await this.session.runSerialized(async () => {
          await clearOpfsData();
          cleared = true;
        });
        this.session.loadedRevision = undefined;
        setPersistPreference(false);
        this.session.clearDirtyState();
        await this.stopMirroringAsync("disabled");
      } catch (err) {
        this.session.stopRequested = false;
        if (wasWriting && this.session.state === "writing") {
          // Repair any partially removed slot and durably save edits collected during the failed clear.
          try {
            await this.drain.syncAll({ tolerateBrokenExisting: true });
          } catch (syncErr) {
            await this.stopMirroringAsync(
              "error",
              `OPFS clear failed and recovery snapshot failed: ${errorText(syncErr)}`,
            );
          }
        }
        throw err;
      } finally {
        if (cleared || !hadLock) {
          this.writerLock.release();
        }
      }
    });
  }
}
