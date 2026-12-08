import type { Fs } from "unkernel";
import type { MountableFs, Workspace } from "../app/files.ts";
import { FolderFs } from "../container/folder.ts";
import { FileListFs } from "./file-list-fs.ts";
import {
  createDefaultMountHandleStore,
  handlesMatch,
  MountHandleNotFoundError,
  MountHandleRedirectStaleError,
  type MountHandleStore,
  type SavedMountRecord,
} from "./mount-handles.ts";
import type { LocalFolderEntry, MountAccess, MountKind } from "./local-folder-actions.ts";

export type { LocalFolderEntry, MountAccess, MountKind };

export interface LocalMountInfo {
  /** Top-level mount name under `/data/<name>`. */
  name: string;
  /** Original host folder display name. */
  label: string;
  kind: MountKind;
  access: MountAccess;
  /** True when `allowWrites(name)` can request readwrite permission via FSAA. */
  canUpgrade: boolean;
  /** True when `.git/annex` was detected (DataLad/git-annex symlinks are invisible to FSAA). */
  hasGitAnnex?: boolean;
  /** Number of entries skipped during FileList indexing (e.g. invalid paths). */
  skippedEntries?: number;
  /** Unique mount generation ID to invalidate stale scans/object URLs. */
  mountId: number;
  /** Persistent IndexedDB handle record ID when remembered across reloads. */
  savedId?: string;
}

export interface LocalMountEvent {
  type: "attach" | "detach" | "update" | "unavailable" | "restore" | "forget";
  name: string;
  mount?: LocalMountInfo;
  savedId?: string;
  reason?: string;
}

export type PickedFolder =
  | { kind: "fsa"; name: string; handle: FileSystemDirectoryHandle }
  | { kind: "file-list"; name: string; files: readonly File[] };

export interface FolderPicker {
  readonly capability: "fsa" | "file-list" | "none";
  pick(access: MountAccess): Promise<PickedFolder | undefined>;
}

export interface MountableRuntime {
  mountFolder(name: string, fs: Fs, options?: { readOnly?: boolean }): Promise<{ unmount(): Promise<void> }>;
  unmountFolder(name: string): Promise<void>;
}

export interface LocalMountsHost {
  workspace: Workspace;
  isReservedName?: (name: string) => boolean;
  /** Optional persistent handle store (defaults to raw IndexedDB with memory fallback). */
  handleStore?: MountHandleStore;
}

interface InternalMountRecord {
  info: LocalMountInfo;
  fs: MountableFs;
  folderFs?: FolderFs;
  createdPlaceholder: boolean;
  attachedRuntime?: MountableRuntime;
  releaseWriteLock?: () => void;
  savedAt?: number;
}

interface RememberedMountRecord {
  record: SavedMountRecord;
  state: "needs-permission" | "unavailable";
  reason?: string;
}

const DEFAULT_RESERVED_NAMES = new Set([".", "..", ".neurodesk-niivue", "derivatives", "imported"]);

export function isDefaultReservedMountName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    !name ||
    DEFAULT_RESERVED_NAMES.has(lower) ||
    lower.startsWith(".neurodesk-stage-") ||
    lower.startsWith(".neurodesk-")
  );
}

/**
 * Produces a safe, sanitized base name BEFORE collision suffixing.
 * Critically replaces reserved prefixes (such as `.neurodesk-stage-*`) with `"folder"`
 * so suffixing can never loop infinitely on a reserved prefix.
 */
export function sanitizeMountBaseName(
  rawName: string,
  isReserved?: (name: string) => boolean,
): string {
  const trimmed = (rawName || "").trim();
  let safe = trimmed.replace(/[^\w.+-]/g, "_").replace(/^\.+/, (dots) => (dots.length === trimmed.length ? "" : dots));
  if (!safe || safe === "." || safe === ".." || isDefaultReservedMountName(safe) || isReserved?.(safe)) {
    safe = "folder";
  }
  return safe;
}

/**
 * Computes a writable output path for save-beside-input operations (QC ratings,
 * EEG events/channels, NiiVue ROI/cluster/bookmarks). When `wantedPath` falls inside
 * a read-only mounted folder `<mount>/<rel>`, redirects to `derivatives/<mount>/<rel>`
 * inside `/data` (in-memory/OPFS workspace) so read-only host data is never mutated.
 */
export function outputPathFor(workspace: Workspace, wantedPath: string): { path: string; redirected: boolean; mountName?: string } {
  const clean = wantedPath.replace(/^\/+|\/+$/g, "");
  if (!clean) return { path: clean, redirected: false };
  const segs = clean.split("/");
  const top = segs[0];
  if (!workspace.folders.has(top) || !workspace.isReadOnly(clean)) {
    return { path: clean, redirected: false };
  }
  const rest = segs.slice(1).join("/");
  // Defensive guard: never redirect into another mounted host folder even if a caller
  // bypassed LocalMounts and registered a mount at "derivatives".
  let prefix = "derivatives";
  if (workspace.folders.has(prefix)) {
    prefix = "neurodesk_derivatives";
    let suffix = 1;
    while (workspace.folders.has(prefix)) {
      prefix = `neurodesk_derivatives_${suffix++}`;
    }
  }
  const redirectedPath = rest ? `${prefix}/${top}/${rest}` : `${prefix}/${top}`;
  return { path: redirectedPath, redirected: true, mountName: top };
}

type PermissionCapableHandle = FileSystemDirectoryHandle & {
  queryPermission?: (desc?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
  requestPermission?: (desc?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
  keys?: () => AsyncIterableIterator<string>;
};

async function probeDirectoryExists(handle: PermissionCapableHandle): Promise<{ ok: boolean; reason?: string }> {
  try {
    if (typeof handle.keys === "function") {
      const iter = handle.keys();
      await iter.next();
    } else if (typeof handle.entries === "function") {
      const iter = handle.entries();
      await iter.next();
    }
    return { ok: true };
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    if (name === "NotFoundError" || name === "TypeMismatchError") {
      return { ok: false, reason: "Folder was moved or deleted on disk. Click Forget or mount a new folder." };
    }
    if (name === "NotAllowedError" || name === "SecurityError") {
      return { ok: false, reason: "Permission was revoked by the browser. Click Reconnect to re-authorize." };
    }
    return {
      ok: false,
      reason: `Folder is currently unavailable (${error instanceof Error ? error.message : String(error)}).`,
    };
  }
}

async function acquireMountWriteLock(savedId: string): Promise<(() => void) | undefined> {
  if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function") {
    return () => {};
  }
  const lockName = `neurodesk-mount-rw:${savedId}`;
  return await new Promise<(() => void) | undefined>((resolve) => {
    let resolved = false;
    void navigator.locks
      .request(lockName, { mode: "exclusive", ifAvailable: true }, (lock) => {
        if (!lock) {
          if (!resolved) {
            resolved = true;
            resolve(undefined);
          }
          return;
        }
        return new Promise<void>((release) => {
          if (!resolved) {
            resolved = true;
            resolve(release);
          } else {
            release();
          }
        });
      })
      .catch(() => {
        if (!resolved) {
          resolved = true;
          // If Web Locks is unavailable/restricted in this context, do not block writes.
          resolve(() => {});
        }
      });
  });
}

/**
 * Runs `fn` while holding `neurodesk-mount-rw:<savedId>` exclusively (non-blocking).
 * Returns `{ acquired: false }` if another tab currently holds read-write access so
 * `forget()` cannot delete the lock identity record while an active writer exists.
 */
async function withMountWriteLockExclusiveIfAvailable<T>(
  savedId: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function") {
    return { acquired: true, value: await fn() };
  }
  const lockName = `neurodesk-mount-rw:${savedId}`;
  let entered = false;
  try {
    return await navigator.locks.request(
      lockName,
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (!lock) return { acquired: false as const };
        entered = true;
        return { acquired: true as const, value: await fn() };
      },
    );
  } catch (err) {
    if (entered) throw err;
    // Web Locks restricted in this context; fall through directly.
    return { acquired: true, value: await fn() };
  }
}

async function detectGitAnnex(fs: MountableFs): Promise<boolean> {
  try {
    const st = await fs.getattr("/.git/annex");
    return st.type === "dir";
  } catch {
    return false;
  }
}

function isUserActivationSecurityError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "SecurityError") ||
    (error instanceof Error && error.name === "SecurityError")
  );
}

async function ensureWritePermission(handle: PermissionCapableHandle, label: string): Promise<void> {
  if (typeof handle.queryPermission === "function") {
    const cur = await handle.queryPermission({ mode: "readwrite" }).catch(() => "prompt" as PermissionState);
    if (cur !== "granted") {
      if (typeof handle.requestPermission !== "function") {
        throw new Error(`Browser does not support upgrading write permission for "${label}".`);
      }
      const granted = await handle.requestPermission({ mode: "readwrite" });
      if (granted !== "granted") {
        throw new Error(`Write permission was not granted for "${label}".`);
      }
    }
  }
}

/**
 * Browser folder picker supporting native File System Access API (`showDirectoryPicker`)
 * with automatic `<input type="file" webkitdirectory>` fallback for Firefox/Safari.
 */
export function createBrowserFolderPicker(): FolderPicker {
  const getShowPicker = () =>
    (globalThis as unknown as {
      showDirectoryPicker?: (options?: { mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker;

  const hasDomInput = typeof document !== "undefined" && typeof document.createElement === "function";

  return {
    get capability(): "fsa" | "file-list" | "none" {
      if (typeof getShowPicker() === "function") return "fsa";
      if (hasDomInput) return "file-list";
      return "none";
    },
    async pick(access: MountAccess): Promise<PickedFolder | undefined> {
      const showPicker = getShowPicker();
      if (typeof showPicker === "function") {
        try {
          const handle = await showPicker.call(globalThis, { mode: access });
          return { kind: "fsa", name: handle.name || "folder", handle };
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return undefined;
          throw error;
        }
      }
      if (!hasDomInput) return undefined;
      return await new Promise<PickedFolder | undefined>((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = true;
        input.setAttribute("webkitdirectory", "");
        input.setAttribute("directory", "");
        input.style.display = "none";
        let settled = false;
        const finish = (result: PickedFolder | undefined) => {
          if (settled) return;
          settled = true;
          input.remove();
          resolve(result);
        };
        input.addEventListener("change", () => {
          const files = input.files ? Array.from(input.files) : [];
          if (!files.length) {
            finish(undefined);
            return;
          }
          const firstRel = ((files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || "").split("/")[0];
          finish({ kind: "file-list", name: firstRel || "local_folder", files });
        });
        input.addEventListener("cancel", () => finish(undefined));
        document.body.append(input);
        input.click();
      });
    },
  };
}

/**
 * Shared local folder mount lifecycle manager for JupyterLite, Containers, and VS Code.
 * Enforces read-only by default, synchronous collision-free alias reservation, OPFS exclusion
 * ordering, explicit write-permission upgrades, and clean unmount + guest VM replay.
 */
export class LocalMounts {
  private readonly host: LocalMountsHost;
  private readonly picker: FolderPicker;
  private readonly handleStore: MountHandleStore;
  private readonly ownsHandleStore: boolean;
  private readonly records = new Map<string, InternalMountRecord>();
  private readonly remembered = new Map<string, RememberedMountRecord>();
  private readonly reservedNames = new Set<string>();
  private readonly listeners = new Set<(event: LocalMountEvent, all: LocalMountInfo[]) => void>();
  private readonly aliasQueues = new Map<string, Promise<unknown>>();
  private readonly savedIdQueues = new Map<string, Promise<unknown>>();
  private readonly savedIdEpochs = new Map<string, number>();
  private readonly supersededIds = new Map<string, string>();
  private readonly forgettingIds = new Set<string>();
  private readonly localWriteLockHeld = new Set<string>();
  private readonly unsubscribeExternal: () => void;
  private runtime: MountableRuntime | undefined;
  private nextMountId = 1;
  private restorePromise: Promise<LocalFolderEntry[]> | undefined;
  private readonly reconnectInFlight = new Map<string, Promise<LocalMountInfo>>();

  constructor(host: LocalMountsHost, picker?: FolderPicker) {
    this.host = host;
    this.picker = picker ?? createBrowserFolderPicker();
    this.ownsHandleStore = !host.handleStore;
    this.handleStore = host.handleStore ?? createDefaultMountHandleStore();
    this.unsubscribeExternal = this.handleStore.onExternalChange(() => {
      void this.syncRememberedFromStore();
    });
  }

  get capability(): "fsa" | "file-list" | "none" {
    return this.picker.capability;
  }

  /** False when IndexedDB handle storage is unavailable and fell back to memory-only. */
  get persistentHandles(): boolean {
    return this.handleStore.persistent;
  }

  list(): LocalMountInfo[] {
    return Array.from(this.records.values(), (r) => ({ ...r.info }));
  }

  /**
   * Unified list of active mounted folders AND remembered (unmounted) folders
   * awaiting one-click reconnect or forget.
   */
  entries(): LocalFolderEntry[] {
    const out: LocalFolderEntry[] = [];
    const activeSavedIds = new Set<string>();
    for (const r of this.records.values()) {
      if (r.info.savedId) activeSavedIds.add(r.info.savedId);
      out.push({
        state: "mounted",
        savedId: r.info.savedId,
        name: r.info.name,
        label: r.info.label,
        kind: r.info.kind,
        access: r.info.access,
        canUpgrade: r.info.canUpgrade,
        hasGitAnnex: r.info.hasGitAnnex,
        skippedEntries: r.info.skippedEntries,
        mountId: r.info.mountId,
      });
    }
    for (const rem of this.remembered.values()) {
      if (activeSavedIds.has(rem.record.id)) continue;
      out.push({
        state: rem.state,
        savedId: rem.record.id,
        name: rem.record.alias,
        label: rem.record.label,
        kind: "fsa",
        access: "read",
        canUpgrade: false,
        reason: rem.reason,
      });
    }
    return out;
  }

  get(name: string): LocalMountInfo | undefined {
    const rec = this.records.get(name);
    return rec ? { ...rec.info } : undefined;
  }

  getHandle(name: string): FileSystemDirectoryHandle | undefined {
    return this.records.get(name)?.folderFs?.rootHandle;
  }

  onChange(listener: (event: LocalMountEvent, all: LocalMountInfo[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: LocalMountEvent): void {
    const snapshot = this.list();
    for (const listener of this.listeners) {
      try {
        listener(event, snapshot);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private resolveCanonicalSavedId(savedId: string): string {
    let cur = savedId;
    const seen = new Set<string>();
    while (this.supersededIds.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = this.supersededIds.get(cur)!;
    }
    return cur;
  }

  private findActiveBySavedId(savedId: string): InternalMountRecord | undefined {
    for (const rec of this.records.values()) {
      if (rec.info.savedId === savedId) return rec;
    }
    return undefined;
  }

  private findLocalWriterBySavedId(savedId: string, excludeAlias?: string): InternalMountRecord | undefined {
    for (const rec of this.records.values()) {
      if (rec.info.savedId === savedId && rec.info.access === "readwrite" && rec.info.name !== excludeAlias) {
        return rec;
      }
    }
    return undefined;
  }

  private async acquireWriteLockForSavedId(savedId: string, label: string, excludeAlias?: string): Promise<() => void> {
    const localWriter = this.findLocalWriterBySavedId(savedId, excludeAlias);
    if (localWriter) {
      throw new Error(
        `Local folder "${label}" is already mounted read-write at "/data/${localWriter.info.name}" in this tab.`,
      );
    }
    if (this.localWriteLockHeld.has(savedId)) {
      throw new Error(`Local folder "${label}" already has an active or pending read-write mount in this tab.`);
    }
    this.localWriteLockHeld.add(savedId);
    let released = false;
    let releaseWebLock: (() => void) | undefined;
    try {
      releaseWebLock = await acquireMountWriteLock(savedId);
      if (!releaseWebLock) {
        this.localWriteLockHeld.delete(savedId);
        throw new Error(
          `Another Neurodesk tab already holds read-write access to "${label}". Close it or keep this tab read-only.`,
        );
      }
    } catch (err) {
      this.localWriteLockHeld.delete(savedId);
      throw err;
    }
    return () => {
      if (released) return;
      released = true;
      this.localWriteLockHeld.delete(savedId);
      releaseWebLock?.();
    };
  }

  /**
   * Acquires the exclusive write lock AND verifies (while holding the lock) that the
   * lock's `savedId` still canonically identifies `handle` in the handle store. If a
   * peer tab forgot the old ID and re-registered the folder under a new canonical ID,
   * switches to the canonical ID and contends on its lock before granting write access.
   */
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
    for (const [alias, rec] of Array.from(this.records.entries())) {
      if (alias === primaryAlias) {
        if (this.records.get(alias) === rec && rec.info.savedId !== canonicalId) {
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
        const liveRec = this.records.get(alias);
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
      this.supersededIds.set(prevId, canonicalId);
      this.remembered.delete(prevId);
    }
    for (const rec of updated) {
      this.emit({ type: "update", name: rec.info.name, mount: { ...rec.info }, savedId: canonicalId });
    }
  }

  private async acquireVerifiedWriteLock(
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
        const stored = await this.handleStore.upsert({ alias, label, handle });
        savedId = stored.id;
      }
      const releaseWriteLock = await this.acquireWriteLockForSavedId(savedId, label, excludeAlias);
      let nextCanonical: { id: string; savedAt: number; expectedIdAbsent: boolean } | undefined;
      try {
        if (typeof this.handleStore.verifyWriteIdentity === "function") {
          const verified = await this.handleStore.verifyWriteIdentity(savedId, { alias, label, handle });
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
          const existing = await this.handleStore.get(savedId);
          if (existing) {
            return { savedId: existing.id, savedAt: existing.savedAt, releaseWriteLock };
          }
          const registered = await this.handleStore.upsert({ alias, label, handle, existingId: savedId });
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

  private serializeSavedId<T>(savedId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.savedIdQueues.get(savedId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(
      () => {},
      () => {},
    ).finally(() => {
      if (this.savedIdQueues.get(savedId) === tail) this.savedIdQueues.delete(savedId);
    });
    this.savedIdQueues.set(savedId, tail);
    return run;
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
      const saved = await this.handleStore.list().catch(() => [] as SavedMountRecord[]);
      // Snapshot every record's Forget epoch upfront so a same-tab forget() on a later
      // folder while an earlier folder awaits queryPermission() invalidates that entry.
      const startEpochs = new Map(saved.map((rec) => [rec.id, this.savedIdEpochs.get(rec.id) ?? 0]));
      for (const rec of saved) {
        const startEpoch = startEpochs.get(rec.id) ?? 0;
        const staleOrForgotten = () =>
          (this.savedIdEpochs.get(rec.id) ?? 0) !== startEpoch || this.forgettingIds.has(rec.id);
        if (staleOrForgotten() || this.findActiveBySavedId(rec.id)) continue;
        const handle = rec.handle as PermissionCapableHandle;
        let perm: PermissionState = "prompt";
        if (typeof handle.queryPermission === "function") {
          perm = await handle.queryPermission({ mode: "read" }).catch(() => "prompt" as PermissionState);
        }
        if (staleOrForgotten() || this.findActiveBySavedId(rec.id)) continue;
        if (perm === "granted") {
          const exists = await probeDirectoryExists(handle);
          // Precompute git-annex probe BEFORE the final serialized store existence check
          // so a peer Forget completing during the probe cannot be undone by Restore.
          let precomputed: { folderFs: FolderFs; hasGitAnnex: boolean; alreadyPersisted: boolean } | undefined;
          if (exists.ok && !staleOrForgotten() && !this.findActiveBySavedId(rec.id)) {
            const folderFs = new FolderFs(rec.handle, { readOnly: true });
            const hasGitAnnex = await detectGitAnnex(folderFs);
            precomputed = { folderFs, hasGitAnnex, alreadyPersisted: true };
          }
          await this.serializeSavedId(rec.id, async () => {
            if (staleOrForgotten() || this.findActiveBySavedId(rec.id)) return;
            // Verify inside the store's mutation lock that rec.id still exists and still
            // maps to rec.handle (so a peer cannot rebind rec.id while isSameEntry runs).
            let currentRec: SavedMountRecord | undefined;
            if (typeof this.handleStore.getIfMatches === "function") {
              currentRec = await this.handleStore.getIfMatches(rec.id, rec.handle).catch(() => undefined);
            } else {
              const fetched = await this.handleStore.get(rec.id).catch(() => undefined);
              if (fetched && (fetched.handle === rec.handle || (await handlesMatch(rec.handle, fetched.handle)))) {
                const again = await this.handleStore.get(rec.id).catch(() => undefined);
                if (again && again.handle === fetched.handle) {
                  currentRec = again;
                }
              }
            }
            if (!currentRec || staleOrForgotten() || this.findActiveBySavedId(rec.id)) return;
            if (!exists.ok) {
              this.remembered.set(currentRec.id, {
                record: currentRec,
                state: "unavailable",
                reason: exists.reason,
              });
              return;
            }
            try {
              // Always restore read-only, even if the user previously allowed writes in an earlier session.
              await this.mountHandleInternal(rec.handle, "read", {
                savedId: currentRec.id,
                preferredAlias: currentRec.alias,
                persist: false,
                savedAt: currentRec.savedAt,
                expectedEpoch: startEpoch,
                precomputed,
              });
              this.remembered.delete(currentRec.id);
            } catch (error) {
              if (!staleOrForgotten()) {
                this.remembered.set(currentRec.id, {
                  record: currentRec,
                  state: "unavailable",
                  reason: `Could not auto-mount "${currentRec.label}": ${error instanceof Error ? error.message : String(error)}`,
                });
              }
            }
          });
        } else {
          const currentRec = await this.handleStore.get(rec.id).catch(() => undefined);
          if (!currentRec || staleOrForgotten() || this.findActiveBySavedId(rec.id)) continue;
          this.remembered.set(currentRec.id, {
            record: currentRec,
            state: "needs-permission",
            reason: "Permission required after reload. Click Reconnect to mount read-only.",
          });
        }
      }
      this.emit({ type: "restore", name: "" });
      return this.entries();
    })();
    this.restorePromise = run.finally(() => {
      if (this.restorePromise === run) this.restorePromise = undefined;
    });
    return this.restorePromise;
  }

  /** Refreshes the in-memory remembered list when another tab adds or forgets a folder. */
  private async syncRememberedFromStore(): Promise<void> {
    const saved = await this.handleStore.list().catch(() => [] as SavedMountRecord[]);
    const savedMap = new Map(saved.map((r) => [r.id, r]));
    const activeSavedIds = new Set(
      Array.from(this.records.values())
        .map((r) => r.info.savedId)
        .filter((id): id is string => Boolean(id)),
    );
    let changed = false;
    for (const id of [...this.remembered.keys()]) {
      if (this.forgettingIds.has(id)) continue;
      if (!savedMap.has(id) || activeSavedIds.has(id)) {
        this.remembered.delete(id);
        changed = true;
      }
    }
    for (const rec of saved) {
      if (activeSavedIds.has(rec.id) || this.forgettingIds.has(rec.id)) continue;
      if (!this.remembered.has(rec.id)) {
        this.remembered.set(rec.id, {
          record: rec,
          state: "needs-permission",
          reason: "Remembered from another tab. Click Reconnect to mount read-only.",
        });
        changed = true;
      }
    }
    if (changed) {
      this.emit({ type: "restore", name: "" });
    }
  }

  /**
   * Re-authorizes and mounts a remembered folder from a user click gesture.
   * Calls `handle.requestPermission({ mode: "read" })` synchronously as the first await
   * on the hydrated handle so browser transient user activation never expires.
   * Always mounts read-only; writes still require explicit `allowWrites(name)`.
   */
  reconnect(savedId: string): Promise<LocalMountInfo> {
    const targetId = this.resolveCanonicalSavedId(savedId);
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
    const existingActive = this.findActiveBySavedId(savedId);
    if (existingActive) {
      return { ...existingActive.info };
    }
    if (this.forgettingIds.has(savedId)) {
      throw new Error("Remembered local folder is being forgotten.");
    }
    const startEpoch = this.savedIdEpochs.get(savedId) ?? 0;
    const isForgotten = () =>
      (this.savedIdEpochs.get(savedId) ?? 0) !== startEpoch || this.forgettingIds.has(savedId);

    const hydrated = this.remembered.get(savedId);
    const rec = hydrated?.record ?? (await this.handleStore.get(savedId));
    if (!rec) {
      throw new Error("Remembered local folder was not found.");
    }
    const handle = rec.handle as PermissionCapableHandle;
    // Call requestPermission immediately as the first await while user activation is fresh.
    if (typeof handle.requestPermission === "function") {
      const granted = await handle.requestPermission({ mode: "read" });
      if (isForgotten()) {
        throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
      }
      if (granted !== "granted") {
        this.remembered.set(rec.id, {
          record: rec,
          state: "needs-permission",
          reason: `Read permission was ${granted}. Click Reconnect to try again.`,
        });
        this.emit({ type: "unavailable", name: rec.alias, savedId: rec.id, reason: `Read permission was not granted for "${rec.label}".` });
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
      this.remembered.set(rec.id, {
        record: rec,
        state: "unavailable",
        reason: exists.reason,
      });
      this.emit({ type: "unavailable", name: rec.alias, savedId: rec.id, reason: exists.reason });
      throw new Error(exists.reason || `Local folder "${rec.label}" is no longer available on disk.`);
    }

    // Precompute git-annex probe BEFORE the serialized existence-checked update so a
    // peer tab's Forget completing during the probe cannot be undone by reconnect's upsert.
    const folderFs = new FolderFs(rec.handle, { readOnly: true });
    const hasGitAnnex = await detectGitAnnex(folderFs);
    if (isForgotten()) {
      throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
    }

    return await this.serializeSavedId(savedId, async () => {
      if (isForgotten()) {
        throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
      }
      const activeNow = this.findActiveBySavedId(savedId);
      if (activeNow) {
        this.remembered.delete(savedId);
        return { ...activeNow.info };
      }
      const preferredBase = sanitizeMountBaseName(rec.alias || rec.label, this.host.isReservedName);
      // Require the record to still exist within the same serialized store operation so
      // a Forget in another tab can never be recreated by reconnect.
      let updated: SavedMountRecord;
      try {
        updated = await this.handleStore.upsert({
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
          this.remembered.delete(savedId);
        }
        throw err;
      }
      if (isForgotten()) {
        throw new Error(`Local folder "${rec.label}" was forgotten while reconnecting.`);
      }
      const mounted = await this.mountHandleInternal(rec.handle, "read", {
        savedId: updated.id,
        preferredAlias: rec.alias,
        persist: true,
        savedAt: updated.savedAt,
        expectedEpoch: startEpoch,
        requireExisting: true,
        precomputed: { folderFs, hasGitAnnex, alreadyPersisted: true },
      });
      this.remembered.delete(rec.id);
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
    while (this.supersededIds.has(cur) && !seen.has(cur)) {
      const existsInStore =
        typeof this.handleStore.hasKey === "function"
          ? await this.handleStore.hasKey(cur)
          : Boolean(await this.handleStore.get(cur));
      if (existsInStore) {
        this.supersededIds.delete(cur);
        break;
      }
      const next = this.supersededIds.get(cur);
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
      this.savedIdEpochs.set(currentId, (this.savedIdEpochs.get(currentId) ?? 0) + 1);
      for (const oldId of visitedRedirects) {
        this.savedIdEpochs.set(oldId, (this.savedIdEpochs.get(oldId) ?? 0) + 1);
      }
      this.forgettingIds.add(currentId);
      let nextResolved: { targetId: string; visited: string[] } | undefined;
      try {
        await this.serializeSavedId(currentId, async () => {
          const matchIds = new Set<string>([currentId, ...visitedRedirects]);
          const activeAliases = Array.from(this.records.entries())
            .filter(([, rec]) => Boolean(rec.info.savedId && matchIds.has(rec.info.savedId)))
            .map(([alias]) => alias);
          for (const alias of activeAliases) {
            await this.unmountInternal(alias, matchIds);
          }
          // Re-check from the original `savedId` after unmounting: covers both an in-flight
          // upgrade adding a redirect AND a peer reusing an old redirected key while unmount waited.
          const afterUnmount = await this.resolveForgetTarget(savedId);
          if (afterUnmount.targetId !== currentId) {
            nextResolved = afterUnmount;
            return;
          }
          for (const v of afterUnmount.visited) visitedRedirects.add(v);
          const rem = this.remembered.get(currentId) ?? this.remembered.get(savedId);
          const labelName = activeAliases[0] || rem?.record.alias || currentId;
          const absentChecks = Array.from(visitedRedirects);
          let lockRes: { acquired: true; value: void } | { acquired: false };
          try {
            lockRes = await withMountWriteLockExclusiveIfAvailable(currentId, () =>
              this.handleStore.remove(
                currentId,
                absentChecks.length ? { ensureKeysAbsent: absentChecks } : undefined,
              ),
            );
          } catch (err) {
            if (err instanceof MountHandleRedirectStaleError) {
              // A peer reused one of the redirected source keys atomically before deletion;
              // drop the stale redirect and retry directly on the reused key.
              this.supersededIds.delete(err.reusedKey);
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
          this.remembered.delete(currentId);
          for (const oldId of visitedRedirects) {
            this.remembered.delete(oldId);
            this.supersededIds.delete(oldId);
          }
          this.emit({ type: "forget", name: labelName, savedId: currentId });
        });
      } finally {
        this.forgettingIds.delete(currentId);
      }
      if (!nextResolved) return;
      resolved = nextResolved;
    }
    throw new Error(`Could not stabilize forget target for "${savedId}". Please try again.`);
  }

  dispose(): void {
    this.unsubscribeExternal();
    for (const rec of this.records.values()) {
      rec.releaseWriteLock?.();
      rec.releaseWriteLock = undefined;
    }
    if (this.ownsHandleStore) {
      this.handleStore.close();
    }
  }

  private serializeAlias<T>(alias: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.aliasQueues.get(alias) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    // Attach a rejection handler on the internal queue tail so a failed alias op
    // never triggers an unhandledrejection even when the caller handles `run`.
    const tail = run.then(
      () => {},
      () => {},
    ).finally(() => {
      if (this.aliasQueues.get(alias) === tail) this.aliasQueues.delete(alias);
    });
    this.aliasQueues.set(alias, tail);
    return run;
  }

  /** Synchronously allocates and reserves a unique top-level `/data/<name>` alias. */
  private reserveUniqueAlias(rawName: string): string {
    const base = sanitizeMountBaseName(rawName, this.host.isReservedName);
    const takenLower = new Set<string>();
    for (const k of this.host.workspace.folders.keys()) takenLower.add(k.toLowerCase());
    for (const k of this.reservedNames) takenLower.add(k.toLowerCase());
    for (const k of this.records.keys()) takenLower.add(k.toLowerCase());
    // Also check existing top-level memory entries (including case-equivalent names).
    try {
      for (const entry of this.host.workspace.memory.readdir("/")) {
        if (entry.name !== "." && entry.name !== "..") {
          takenLower.add(entry.name.toLowerCase());
        }
      }
    } catch {}

    let candidate = base;
    for (let suffix = 1; ; suffix++) {
      const low = candidate.toLowerCase();
      if (
        !takenLower.has(low) &&
        !this.host.workspace.folders.has(candidate) &&
        !this.host.workspace.memory.exists(`/${candidate}`) &&
        !isDefaultReservedMountName(candidate) &&
        !this.host.isReservedName?.(candidate)
      ) {
        this.reservedNames.add(candidate);
        return candidate;
      }
      candidate = `${base}_${suffix}`;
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
    const preferredBase = sanitizeMountBaseName(options.preferredAlias || label, this.host.isReservedName);
    const preUpsertEpoch = options.savedId ? (this.savedIdEpochs.get(options.savedId) ?? 0) : undefined;
    let savedId = options.savedId;
    let savedAt: number | undefined;
    if (options.persist !== false) {
      try {
        const stored = await this.handleStore.upsert({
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
          : (this.savedIdEpochs.get(savedId) ?? 0);
      return await this.serializeSavedId(savedId, () =>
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
    options: {
      savedId?: string;
      preferredAlias?: string;
      persist?: boolean;
      savedAt?: number;
      expectedEpoch?: number;
      requireExisting?: boolean;
      precomputed?: { folderFs: FolderFs; hasGitAnnex: boolean; alreadyPersisted: boolean };
    },
  ): Promise<LocalMountInfo> {
    const label = handle.name || "folder";
    if (
      options.savedId &&
      options.expectedEpoch !== undefined &&
      ((this.savedIdEpochs.get(options.savedId) ?? 0) !== options.expectedEpoch ||
        this.forgettingIds.has(options.savedId))
    ) {
      throw new Error(`Local folder "${label}" was forgotten while mounting.`);
    }
    const folderFs = options.precomputed?.folderFs ?? new FolderFs(handle, { readOnly: access === "read" });
    const hasGitAnnex = options.precomputed?.hasGitAnnex ?? (await detectGitAnnex(folderFs));
    const preferredBase = sanitizeMountBaseName(options.preferredAlias || label, this.host.isReservedName);
    let savedId = options.savedId;
    let savedAt = options.savedAt;
    if (options.persist !== false && !options.precomputed?.alreadyPersisted) {
      try {
        const stored = await this.handleStore.upsert({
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
      const locked = await this.acquireVerifiedWriteLock(savedId, preferredBase, label, handle);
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
    const alias = this.reserveUniqueAlias(options.preferredAlias || label);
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
        this.emit({
          type: "unavailable",
          name: alias,
          mount: { ...info },
          savedId,
          reason: `Mounted "/data/${alias}" read-only because browser write-permission activation expired while choosing the folder. Click "Allow Writes" to enable writes.`,
        });
      }
      if (savedId) {
        this.remembered.delete(savedId);
        // Only compare expectedEpoch when savedId did not switch to a different canonical ID.
        const epochStillValid =
          options.expectedEpoch === undefined ||
          savedId !== options.savedId ||
          (this.savedIdEpochs.get(savedId) ?? 0) === options.expectedEpoch;
        if (options.persist !== false && alias !== preferredBase && epochStillValid) {
          await this.handleStore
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
    const alias = this.reserveUniqueAlias(label);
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
    const { workspace } = this.host;
    let createdPlaceholder = false;
    let attachedRuntime: MountableRuntime | undefined;
    // Register exclusion, placeholder, and mount record synchronously BEFORE any await
    // so no concurrent workspace write can appear at `/<alias>` and get shadowed.
    if (workspace.memory.exists(`/${alias}`)) {
      this.reservedNames.delete(alias);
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
        mountId: this.nextMountId++,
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
      this.records.set(alias, record);
      this.reservedNames.delete(alias);
    } catch (error) {
      if (createdPlaceholder) {
        try {
          workspace.memory.rm(`/${alias}`, { recursive: true, force: true });
        } catch {}
      }
      workspace.folders.delete(alias);
      this.reservedNames.delete(alias);
      throw error;
    }

    return await this.serializeAlias(alias, async () => {
      try {
        if (this.runtime && record.attachedRuntime !== this.runtime) {
          const rt = this.runtime;
          await rt.mountFolder(alias, spec.fs, { readOnly: spec.access === "read" });
          attachedRuntime = rt;
          record.attachedRuntime = rt;
        }
        this.emit({ type: "attach", name: alias, mount: { ...info } });
        return { ...info };
      } catch (error) {
        this.records.delete(alias);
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
    return await this.serializeAlias(name, async () => {
      const rec = this.records.get(name);
      if (!rec) throw new Error(`Local folder "${name}" is not mounted.`);
      if (rec.info.kind !== "fsa" || !rec.folderFs) {
        throw new Error(`Local folder "${name}" is a read-only browser snapshot and cannot be upgraded to read-write.`);
      }
      if (rec.info.access === "readwrite") return { ...rec.info };
      const handle = rec.folderFs.rootHandle as PermissionCapableHandle;
      const locked = await this.acquireVerifiedWriteLock(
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
        if (rec.attachedRuntime) {
          await rec.attachedRuntime.unmountFolder(name);
          rec.folderFs.setReadOnly(false);
          try {
            await rec.attachedRuntime.mountFolder(name, rec.fs, { readOnly: false });
          } catch (err) {
            rec.folderFs.setReadOnly(true);
            await rec.attachedRuntime.mountFolder(name, rec.fs, { readOnly: true }).catch(() => {});
            throw err;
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
      this.emit({ type: "update", name, mount: { ...rec.info } });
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
    return await this.serializeAlias(name, async () => {
      const rec = this.records.get(name);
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
    const rec = this.records.get(name);
    if (!rec) return false;
    if (rec.folderFs) {
      const handle = rec.folderFs.rootHandle as PermissionCapableHandle;
      if (typeof handle.queryPermission === "function") {
        const state = await handle.queryPermission({ mode: rec.info.access }).catch(() => "denied" as PermissionState);
        if (state !== "granted") {
          this.emit({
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
    await this.serializeAlias(name, async () => {
      const rec = this.records.get(name);
      if (!rec) return;
      if (onlyIfSavedId && (!rec.info.savedId || !onlyIfSavedId.has(rec.info.savedId))) {
        return;
      }
      if (rec.attachedRuntime) {
        await rec.attachedRuntime.unmountFolder(name);
        rec.attachedRuntime = undefined;
      }
      rec.releaseWriteLock?.();
      rec.releaseWriteLock = undefined;
      // Remove owned empty placeholder BEFORE deleting the OPFS exclusion from `workspace.folders`.
      if (rec.createdPlaceholder) {
        try {
          this.host.workspace.memory.rm(`/${name}`, { recursive: true, force: true });
        } catch {}
      }
      this.host.workspace.folders.delete(name);
      this.records.delete(name);
      if (rec.info.savedId && rec.folderFs) {
        this.remembered.set(rec.info.savedId, {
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
      this.emit({ type: "detach", name, mount: { ...rec.info }, savedId: rec.info.savedId });
    });
  }

  /**
   * Attaches (or detaches when `undefined`) a ContainerRuntime, replaying all currently
   * mounted local folders into the guest VM at `/data/<name>`. Per-mount failures are isolated
   * (emitting `unavailable`) so one stale/revoked host folder never aborts VM startup.
   */
  async attachRuntime(rt: MountableRuntime | undefined): Promise<void> {
    this.runtime = rt;
    if (!rt) {
      for (const rec of this.records.values()) {
        rec.attachedRuntime = undefined;
      }
      return;
    }
    for (const alias of Array.from(this.records.keys())) {
      await this.serializeAlias(alias, async () => {
        const latest = this.records.get(alias);
        if (!latest || this.runtime !== rt) return;
        if (latest.attachedRuntime === rt) return;
        try {
          await rt.mountFolder(alias, latest.fs, { readOnly: latest.info.access === "read" });
          latest.attachedRuntime = rt;
        } catch (err) {
          this.emit({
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
