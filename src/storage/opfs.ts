import type { Workspace } from "../app/files.ts";
import { ARCHIVE_RANGES_CACHE, clearArchiveRangeCache } from "../archives/ranges.ts";
import {
  DiskCache,
  getCvmfsBudgetPreset,
  resolveBudgetBytes,
  setCvmfsBudgetPreset,
  type CacheBudgetPreset,
  type PruneResult,
} from "../cvmfs/cache.ts";

export {
  clearArchiveRangeCache,
  getCvmfsBudgetPreset,
  resolveBudgetBytes,
  setCvmfsBudgetPreset,
  type CacheBudgetPreset,
  type PruneResult,
};

const PERSIST_KEY = "neurodesk.persistData";
const LEGACY_PERSIST_KEY = "neurodesk.jupyter.persistData";
const CONTAINER_SOURCE_KEY = "neurodesk.containerSource";
const OPFS_CONTAINER = "neurodesk-opfs";
const LEGACY_OPFS_DIR = "neurodesk-data";
const ACTIVE_POINTER_FILE = "active.txt";
const FILES_SUBDIR = "files";
const META_FILE = "meta.json";
const LEGACY_SYMLINKS_FILE = ".neurodesk-symlinks.json";
const WRITER_LOCK_NAME = "neurodesk-opfs-writer";
const SLOTS = ["slot-a", "slot-b"] as const;
type SlotName = (typeof SLOTS)[number];

const STARTUP_LOCK_WAIT_MS = 3000;
const FLUSH_DEBOUNCE_MS = 120;
const MAX_BACKOFF_MS = 15_000;

export type OpfsState = "disabled" | "writing" | "readonly" | "error";
export type ContainerSourceMode = "cvmfs" | "auto";

export interface OpfsInitResult {
  state: OpfsState;
  files: number;
  bytes: number;
  error?: string;
}

export interface FlushResult {
  ok: boolean;
  pending: number;
  error?: string;
}

export const ML_MODEL_CACHE_NAMES = ["lmlite-onnx-models", "transformers-cache"] as const;
export const PYODIDE_RUNTIME_CACHE_PREFIX = "neurodesk-pyodide-runtime-";
const OPFS_LOCK_HINT_CHANNEL = "neurodesk-opfs-lock-hint-v1";

export interface StorageSummary {
  opfsSupported: boolean;
  persistEnabled: boolean;
  opfsState: OpfsState;
  /** True only in a read-only tab once the writer lock appears released (reload required to take lock). */
  writerLockAvailable?: boolean;
  storagePersisted?: boolean;
  opfsFiles: number;
  opfsBytes: number;
  usageBytes?: number;
  quotaBytes?: number;
  cvmfsObjects: number;
  cvmfsBytes: number;
  cvmfsBudgetPreset: CacheBudgetPreset;
  cvmfsBudgetBytes?: number;
  archiveRangeEntries: number;
  mlCacheEntries: number;
  mlCacheBytes: number;
  mlCacheUnknownSizeEntries: number;
  mlCacheError?: string;
  pyodideCacheEntries: number;
  pyodideCacheBytes: number;
  pyodideCacheUnknownSizeEntries: number;
  pyodideCacheError?: string;
  assetCacheEntries: number;
  assetCacheBytes: number;
  containerSource: ContainerSourceMode;
  lastError?: string;
}

interface SlotMetaV2 {
  version: 2;
  revision: string;
  symlinks: Record<string, string>;
}

interface ActivePointer {
  version: 1 | 2;
  slot: SlotName;
}

interface ResolvedSlot {
  layout: "v2" | "v1" | "legacy";
  slot?: SlotName;
  slotDir: FileSystemDirectoryHandle;
  filesDir?: FileSystemDirectoryHandle;
  revision: string;
  symlinks: Record<string, string>;
}

type LockResult =
  | { acquired: true }
  | { acquired: false; reason: "busy" | "error"; error?: unknown };

export function isOpfsSupported(): boolean {
  return typeof navigator !== "undefined"
    && typeof navigator.storage?.getDirectory === "function";
}

/**
 * Reads the shared persistence preference (`neurodesk.persistData`), migrating
 * the legacy `neurodesk.jupyter.persistData` key on first read.
 */
export function isPersistEnabled(): boolean {
  if (!isOpfsSupported()) return false;
  try {
    const raw = globalThis.localStorage?.getItem(PERSIST_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
    const legacy = globalThis.localStorage?.getItem(LEGACY_PERSIST_KEY);
    if (legacy === "1") {
      globalThis.localStorage?.setItem(PERSIST_KEY, "1");
      globalThis.localStorage?.removeItem(LEGACY_PERSIST_KEY);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function setPersistPreference(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(PERSIST_KEY, enabled ? "1" : "0");
    globalThis.localStorage?.removeItem(LEGACY_PERSIST_KEY);
  } catch {}
}

export function getContainerSourceMode(): ContainerSourceMode {
  try {
    const raw = globalThis.localStorage?.getItem(CONTAINER_SOURCE_KEY);
    if (raw === "auto" || raw === "cvmfs") return raw;
  } catch {}
  return "cvmfs";
}

export function setContainerSourceMode(mode: ContainerSourceMode): void {
  try {
    globalThis.localStorage?.setItem(CONTAINER_SOURCE_KEY, mode);
  } catch {}
}

function newRevision(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "NotFoundError";
}

function normalizeRel(raw: string): string {
  return raw.replace(/^\/+|\/+$/g, "");
}

function isMountedTopLevel(workspace: Workspace, relPath: string): boolean {
  const top = relPath.split("/")[0];
  return Boolean(top && workspace.folders.has(top));
}

async function getContainerDir(create: boolean): Promise<FileSystemDirectoryHandle | undefined> {
  const root = await navigator.storage.getDirectory();
  if (create) {
    return root.getDirectoryHandle(OPFS_CONTAINER, { create: true });
  }
  try {
    return await root.getDirectoryHandle(OPFS_CONTAINER, { create: false });
  } catch (err) {
    if (isNotFoundError(err)) return undefined;
    throw err;
  }
}

/**
 * Parses `active.txt` unambiguously:
 * - `"v2:slot-a"` / `"v2:slot-b"` -> v2 layout (`<slot>/files/` + `<slot>/meta.json`)
 * - `"slot-a"` / `"slot-b"` -> legacy v1 flat layout (never confused with user `files/` or `meta.json`)
 * - missing -> `undefined`
 * - anything else -> throws corruption error
 */
async function readActivePointer(container: FileSystemDirectoryHandle): Promise<ActivePointer | undefined> {
  let fh: FileSystemFileHandle;
  try {
    fh = await container.getFileHandle(ACTIVE_POINTER_FILE, { create: false });
  } catch (err) {
    if (isNotFoundError(err)) return undefined;
    throw err;
  }
  const text = (await (await fh.getFile()).text()).trim();
  if (text === "v2:slot-a") return { version: 2, slot: "slot-a" };
  if (text === "v2:slot-b") return { version: 2, slot: "slot-b" };
  if (text === "slot-a") return { version: 1, slot: "slot-a" };
  if (text === "slot-b") return { version: 1, slot: "slot-b" };
  throw new Error(`Corrupt OPFS active slot pointer ("${text.slice(0, 32)}").`);
}

async function writeActivePointerV2(container: FileSystemDirectoryHandle, slot: SlotName): Promise<void> {
  const fh = await container.getFileHandle(ACTIVE_POINTER_FILE, { create: true });
  const w = await fh.createWritable();
  try {
    await w.write(`v2:${slot}`);
    await w.close();
  } catch (err) {
    await w.abort().catch(() => {});
    throw err;
  }
}

async function readMetaV2(slotDir: FileSystemDirectoryHandle): Promise<SlotMetaV2> {
  let fh: FileSystemFileHandle;
  try {
    fh = await slotDir.getFileHandle(META_FILE, { create: false });
  } catch (err) {
    throw new Error(`Missing OPFS metadata (${META_FILE}): ${errorText(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await (await fh.getFile()).text()) as unknown;
  } catch (err) {
    throw new Error(`Corrupt OPFS metadata (${META_FILE}): ${errorText(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid OPFS metadata (${META_FILE}): expected object.`);
  }
  const obj = parsed as Partial<SlotMetaV2>;
  if (
    obj.version !== 2
    || typeof obj.revision !== "string"
    || !obj.revision
    || !obj.symlinks
    || typeof obj.symlinks !== "object"
    || Array.isArray(obj.symlinks)
  ) {
    throw new Error(`Unsupported or corrupt OPFS metadata (${META_FILE}).`);
  }
  const symlinks: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj.symlinks)) {
    if (typeof v === "string") symlinks[k] = v;
  }
  return { version: 2, revision: obj.revision, symlinks };
}

async function writeMetaV2(
  slotDir: FileSystemDirectoryHandle,
  revision: string,
  symlinks: Record<string, string>,
): Promise<void> {
  const payload: SlotMetaV2 = { version: 2, revision, symlinks };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  await writeOpfsFile(slotDir, META_FILE, bytes);
}

async function readLegacySymlinks(slotDir: FileSystemDirectoryHandle): Promise<Record<string, string>> {
  let fh: FileSystemFileHandle;
  try {
    fh = await slotDir.getFileHandle(LEGACY_SYMLINKS_FILE, { create: false });
  } catch (err) {
    if (isNotFoundError(err)) return {};
    throw err;
  }
  const parsed = JSON.parse(await (await fh.getFile()).text()) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Corrupt legacy OPFS symlink manifest (${LEGACY_SYMLINKS_FILE}).`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/**
 * Strictly read-only slot resolution (NEVER creates directories or files in OPFS).
 * Safe to call from read-only tabs and storage summaries without holding the writer lock.
 */
async function resolveExistingSlot(): Promise<ResolvedSlot | undefined> {
  const container = await getContainerDir(false);
  if (container) {
    const ptr = await readActivePointer(container);
    if (ptr?.version === 2) {
      let slotDir: FileSystemDirectoryHandle;
      try {
        slotDir = await container.getDirectoryHandle(ptr.slot, { create: false });
      } catch (err) {
        throw new Error(`OPFS active v2 slot "${ptr.slot}" is missing: ${errorText(err)}`);
      }
      const meta = await readMetaV2(slotDir);
      let filesDir: FileSystemDirectoryHandle | undefined;
      try {
        filesDir = await slotDir.getDirectoryHandle(FILES_SUBDIR, { create: false });
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
      }
      return {
        layout: "v2",
        slot: ptr.slot,
        slotDir,
        filesDir,
        revision: meta.revision,
        symlinks: meta.symlinks,
      };
    }

    const v1SlotName: SlotName = ptr?.slot ?? "slot-a";
    let v1Dir: FileSystemDirectoryHandle | undefined;
    try {
      v1Dir = await container.getDirectoryHandle(v1SlotName, { create: false });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
    if (v1Dir) {
      const symlinks = await readLegacySymlinks(v1Dir);
      return {
        layout: "v1",
        slot: v1SlotName,
        slotDir: v1Dir,
        filesDir: v1Dir,
        revision: `legacy-v1:${v1SlotName}`,
        symlinks,
      };
    }
  }

  try {
    const root = await navigator.storage.getDirectory();
    const legacyDir = await root.getDirectoryHandle(LEGACY_OPFS_DIR, { create: false });
    const symlinks = await readLegacySymlinks(legacyDir);
    return {
      layout: "legacy",
      slotDir: legacyDir,
      filesDir: legacyDir,
      revision: "legacy-v0",
      symlinks,
    };
  } catch (err) {
    if (isNotFoundError(err)) return undefined;
    throw err;
  }
}

/**
 * Opens the active v2 slot for writing (caller MUST hold the exclusive writer lock).
 * Initializes a brand-new v2 slot only when `active.txt` does not exist yet; refuses
 * to write incrementally into an unmigrated v1 slot.
 */
async function ensureActiveV2Slot(): Promise<{
  slotDir: FileSystemDirectoryHandle;
  filesDir: FileSystemDirectoryHandle;
  meta: SlotMetaV2;
}> {
  const container = await getContainerDir(true);
  if (!container) throw new Error("Could not open OPFS storage container.");
  const ptr = await readActivePointer(container);
  if (ptr?.version === 1) {
    throw new Error("OPFS slot is still in legacy v1 format and must be migrated before incremental writes.");
  }
  if (!ptr) {
    const slotDir = await container.getDirectoryHandle("slot-a", { create: true });
    const filesDir = await slotDir.getDirectoryHandle(FILES_SUBDIR, { create: true });
    const rev = newRevision();
    await writeMetaV2(slotDir, rev, {});
    await writeActivePointerV2(container, "slot-a");
    return { slotDir, filesDir, meta: { version: 2, revision: rev, symlinks: {} } };
  }
  const slotDir = await container.getDirectoryHandle(ptr.slot, { create: false });
  const meta = await readMetaV2(slotDir);
  const filesDir = await slotDir.getDirectoryHandle(FILES_SUBDIR, { create: true });
  return { slotDir, filesDir, meta };
}

async function getDirHandle(
  base: FileSystemDirectoryHandle,
  parts: string[],
  create: boolean,
  allowReplaceMismatch = true,
): Promise<FileSystemDirectoryHandle> {
  let cur = base;
  for (const part of parts) {
    try {
      cur = await cur.getDirectoryHandle(part, { create });
    } catch (err) {
      if (create && allowReplaceMismatch && err instanceof DOMException && err.name === "TypeMismatchError") {
        await cur.removeEntry(part, { recursive: true });
        cur = await cur.getDirectoryHandle(part, { create: true });
      } else {
        throw err;
      }
    }
  }
  return cur;
}

async function writeOpfsFile(
  base: FileSystemDirectoryHandle,
  relPath: string,
  bytes: Uint8Array,
  allowReplaceMismatch = true,
): Promise<void> {
  const parts = relPath.split("/").filter(Boolean);
  if (!parts.length) return;
  const dir = await getDirHandle(base, parts.slice(0, -1), true, allowReplaceMismatch);
  const name = parts[parts.length - 1];
  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await dir.getFileHandle(name, { create: true });
  } catch (err) {
    if (allowReplaceMismatch && err instanceof DOMException && err.name === "TypeMismatchError") {
      await dir.removeEntry(name, { recursive: true });
      fileHandle = await dir.getFileHandle(name, { create: true });
    } else {
      throw err;
    }
  }
  const writable = await fileHandle.createWritable();
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await writable.write(copy);
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}

async function removeOpfsEntry(
  base: FileSystemDirectoryHandle,
  relPath: string,
  shouldAbort?: () => boolean,
): Promise<boolean> {
  const parts = relPath.split("/").filter(Boolean);
  if (!parts.length) return true;
  try {
    const dir = await getDirHandle(base, parts.slice(0, -1), false);
    // Re-check synchronously right before removeEntry so a concurrent recreate during the
    // parent-handle await cannot delete a saved entry that is about to be replaced.
    if (shouldAbort?.()) return false;
    await dir.removeEntry(parts[parts.length - 1], { recursive: true });
    return true;
  } catch (err) {
    if (isNotFoundError(err)) return true;
    throw err;
  }
}

async function copyOpfsTopLevelEntry(
  srcFilesDir: FileSystemDirectoryHandle,
  dstFilesDir: FileSystemDirectoryHandle,
  name: string,
  skipLegacyManifest: boolean,
): Promise<void> {
  if (skipLegacyManifest && name === LEGACY_SYMLINKS_FILE) return;
  try {
    const srcSub = await srcFilesDir.getDirectoryHandle(name, { create: false });
    const dstSub = await dstFilesDir.getDirectoryHandle(name, { create: true });
    await walkOpfsDir(
      srcSub,
      "",
      async (rel, file) => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await writeOpfsFile(dstSub, rel, bytes);
      },
      {
        onDir: () => true,
      },
    );
    // Preserve empty nested directories too.
    await ensureEmptyDirs(srcSub, dstSub);
    return;
  } catch (err) {
    if (!isNotFoundError(err) && !(err instanceof DOMException && err.name === "TypeMismatchError")) {
      throw err;
    }
  }

  try {
    const srcFile = await srcFilesDir.getFileHandle(name, { create: false });
    const file = await srcFile.getFile();
    await writeOpfsFile(dstFilesDir, name, new Uint8Array(await file.arrayBuffer()));
  } catch (err) {
    if (isNotFoundError(err) || (err instanceof DOMException && err.name === "TypeMismatchError")) return;
    throw err;
  }
}

async function ensureEmptyDirs(
  srcDir: FileSystemDirectoryHandle,
  dstDir: FileSystemDirectoryHandle,
): Promise<void> {
  const entries = (srcDir as unknown as {
    entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  }).entries();
  for await (const [childName, handle] of entries) {
    if (handle.kind === "directory") {
      const nextDst = await dstDir.getDirectoryHandle(childName, { create: true });
      await ensureEmptyDirs(handle as FileSystemDirectoryHandle, nextDst);
    }
  }
}

async function walkOpfsDir(
  dir: FileSystemDirectoryHandle,
  prefix: string,
  onFile: (relPath: string, file: File) => Promise<void>,
  options: {
    skipLegacyManifest?: boolean;
    tolerateMissing?: boolean;
    onDir?: (relPath: string) => boolean | void;
  } = {},
): Promise<void> {
  const entries = (dir as unknown as {
    entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  }).entries();
  for await (const [name, handle] of entries) {
    if (options.skipLegacyManifest && !prefix && name === LEGACY_SYMLINKS_FILE) continue;
    const rel = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === "directory") {
      const descend = options.onDir?.(rel);
      if (descend === false) continue;
      try {
        await walkOpfsDir(handle as FileSystemDirectoryHandle, rel, onFile, options);
      } catch (err) {
        if (options.tolerateMissing && isNotFoundError(err)) continue;
        throw err;
      }
    } else if (handle.kind === "file") {
      try {
        const file = await (handle as FileSystemFileHandle).getFile();
        await onFile(rel, file);
      } catch (err) {
        if (options.tolerateMissing && isNotFoundError(err)) continue;
        throw err;
      }
    }
  }
}

async function restoreSlotIntoWorkspace(
  workspace: Workspace,
  resolved: ResolvedSlot,
  options: { skipExisting?: boolean; tolerateMissing?: boolean } = {},
): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const skipExisting = Boolean(options.skipExisting);

  if (resolved.filesDir) {
    await walkOpfsDir(
      resolved.filesDir,
      "",
      async (rel, file) => {
        if (isMountedTopLevel(workspace, rel)) return;
        const full = `/${rel}`;
        if (skipExisting && workspace.memory.exists(full)) return;
        const data = new Uint8Array(await file.arrayBuffer());
        workspace.memory.writeFile(full, data);
        files++;
        bytes += data.byteLength;
      },
      {
        skipLegacyManifest: resolved.layout !== "v2",
        tolerateMissing: options.tolerateMissing,
        onDir: (dirRel) => {
          if (isMountedTopLevel(workspace, dirRel)) return false;
          const full = `/${dirRel}`;
          if (skipExisting) {
            const st = workspace.memory.stat(full);
            if (st) return st.type === "dir";
          }
          workspace.memory.mkdirp(full);
          return true;
        },
      },
    );
  }

  for (const [rel, target] of Object.entries(resolved.symlinks)) {
    const clean = normalizeRel(rel);
    if (!clean || isMountedTopLevel(workspace, clean)) continue;
    const full = `/${clean}`;
    if (skipExisting && workspace.memory.exists(full)) continue;
    try {
      workspace.memory.writeLink(full, target);
      files++;
    } catch {}
  }

  return { files, bytes };
}

/**
 * Clears all persisted `/data` entries from OPFS.
 */
export async function clearOpfsData(): Promise<void> {
  if (!isOpfsSupported()) return;
  const root = await navigator.storage.getDirectory();
  for (const name of [LEGACY_OPFS_DIR, OPFS_CONTAINER]) {
    try {
      await root.removeEntry(name, { recursive: true });
    } catch (err) {
      if (isNotFoundError(err)) continue;
      throw err;
    }
  }
}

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
  private readonly workspace: Workspace;
  private readonly onError?: (message: string) => void;
  private readonly onStateChange?: (state: OpfsState) => void;
  private _state: OpfsState = "disabled";
  private _loadedRevision: string | undefined;
  private _lastError: string | undefined;

  private unsubscribe: (() => void) | undefined;
  private unhookHost: (() => void) | undefined;
  private lifecycleAttached = false;
  private releaseLock: (() => void) | undefined;

  private readonly dirtyPaths = new Set<string>();
  private readonly removedPaths = new Set<string>();
  private metaDirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private retryAttempt = 0;
  private opChain: Promise<void> = Promise.resolve();
  private lifecycleChain: Promise<void> = Promise.resolve();
  private flushing = false;
  private stopRequested = false;
  private opInFlightCount = 0;
  private lockHintChannel: BroadcastChannel | undefined;
  private _writerLockAvailable = false;
  private readonlyPollTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    workspace: Workspace,
    options?: ((message: string) => void) | {
      onError?: (message: string) => void;
      onStateChange?: (state: OpfsState) => void;
    },
  ) {
    this.workspace = workspace;
    if (typeof options === "function") {
      this.onError = options;
    } else if (options) {
      this.onError = options.onError;
      this.onStateChange = options.onStateChange;
    }
  }

  state(): OpfsState {
    return this._state;
  }

  isEnabled(): boolean {
    return this._state === "writing";
  }

  isReadOnly(): boolean {
    return this._state === "readonly";
  }

  writerLockAvailable(): boolean {
    return this._state === "readonly" && this._writerLockAvailable;
  }

  /**
   * Probes whether the OPFS writer lock is currently unheld (read-only hint only;
   * NEVER promotes a read-only tab to writing in place — caller must reload to acquire).
   */
  async probeWriterLockAvailable(): Promise<boolean> {
    if (this._state !== "readonly") {
      this._writerLockAvailable = false;
      return false;
    }
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks || typeof locks.query !== "function") return this._writerLockAvailable;
    try {
      const snap = await locks.query();
      const held = (snap.held ?? []).some((l) => l.name === WRITER_LOCK_NAME);
      const next = !held;
      if (next !== this._writerLockAvailable) {
        this._writerLockAvailable = next;
        this.onStateChange?.(this._state);
      }
      return next;
    } catch {
      return this._writerLockAvailable;
    }
  }

  private notifyWriterLockReleased(): void {
    try {
      this.lockHintChannel?.postMessage({ type: "writer-released" });
    } catch {}
  }

  private syncReadonlyWatcher(): void {
    if (this._state === "readonly") {
      if (!this.readonlyPollTimer && typeof setInterval === "function") {
        this.readonlyPollTimer = setInterval(() => {
          if (this._state === "readonly") void this.probeWriterLockAvailable();
        }, 3000);
      }
    } else {
      this._writerLockAvailable = false;
      if (this.readonlyPollTimer) {
        clearInterval(this.readonlyPollTimer);
        this.readonlyPollTimer = undefined;
      }
    }
  }

  lastError(): string | undefined {
    return this._lastError;
  }

  private setState(next: OpfsState, errorMsg?: string): void {
    this._state = next;
    this._lastError = errorMsg;
    this.syncReadonlyWatcher();
    if (errorMsg) this.onError?.(errorMsg);
    this.onStateChange?.(next);
  }

  private runLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const next = this.lifecycleChain.then(task, task);
    this.lifecycleChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private attachLifecycleListeners(): void {
    if (this.lifecycleAttached || typeof window === "undefined") return;
    this.lifecycleAttached = true;

    if (typeof BroadcastChannel === "function" && !this.lockHintChannel) {
      try {
        this.lockHintChannel = new BroadcastChannel(OPFS_LOCK_HINT_CHANNEL);
        this.lockHintChannel.addEventListener("message", (ev) => {
          if (ev.data && typeof ev.data === "object" && (ev.data as { type?: unknown }).type === "writer-released") {
            if (this._state === "readonly") {
              void this.probeWriterLockAvailable();
            }
          }
        });
      } catch {}
    }

    window.addEventListener("pagehide", () => {
      if (this._state === "writing") {
        void this.flushNow(3000);
        this.notifyWriterLockReleased();
      }
    });

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden" && this._state === "writing") {
          void this.flushNow(3000);
        } else if (document.visibilityState === "visible" && this._state === "readonly") {
          void this.probeWriterLockAvailable();
        }
      });
    }

    // Reload on bfcache restore so Web Locks and latest OPFS contents are cleanly reacquired.
    window.addEventListener("pageshow", (event) => {
      if (event.persisted && (isPersistEnabled() || this._state === "writing" || this._state === "readonly")) {
        location.reload();
      }
    });
  }

  private async acquireWriterLock(waitMs = 0): Promise<LockResult> {
    if (this.releaseLock) return { acquired: true };
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks || typeof locks.request !== "function") {
      return { acquired: true };
    }

    if (waitMs > 0) {
      return new Promise<LockResult>((resolve) => {
        const ac = new AbortController();
        let settled = false;
        const timer = setTimeout(() => ac.abort(), waitMs);
        void locks.request(
          WRITER_LOCK_NAME,
          { mode: "exclusive", signal: ac.signal },
          (lock) => {
            clearTimeout(timer);
            if (!lock) {
              if (!settled) {
                settled = true;
                resolve({ acquired: false, reason: "busy" });
              }
              return;
            }
            return new Promise<void>((release) => {
              this.releaseLock = release;
              if (!settled) {
                settled = true;
                resolve({ acquired: true });
              }
            });
          },
        ).catch((err) => {
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          if (err instanceof DOMException && err.name === "AbortError") {
            resolve({ acquired: false, reason: "busy" });
          } else {
            resolve({ acquired: false, reason: "error", error: err });
          }
        });
      });
    }

    return new Promise<LockResult>((resolve) => {
      let settled = false;
      void locks.request(
        WRITER_LOCK_NAME,
        { mode: "exclusive", ifAvailable: true },
        (lock) => {
          if (!lock) {
            if (!settled) {
              settled = true;
              resolve({ acquired: false, reason: "busy" });
            }
            return;
          }
          return new Promise<void>((release) => {
            this.releaseLock = release;
            if (!settled) {
              settled = true;
              resolve({ acquired: true });
            }
          });
        },
      ).catch((err) => {
        if (settled) return;
        settled = true;
        resolve({ acquired: false, reason: "error", error: err });
      });
    });
  }

  private releaseWriterLock(): void {
    const release = this.releaseLock;
    this.releaseLock = undefined;
    release?.();
    if (release) this.notifyWriterLockReleased();
  }

  /**
   * Startup lifecycle for every view: acquires the writer lock BEFORE restoring
   * from OPFS, migrates legacy layouts atomically under the lock, and falls back
   * cleanly to read-only restore if another tab holds the writer lock.
   */
  initOnStartup(options: {
    waitMs?: number;
    onProgress?: (msg: string) => void;
  } = {}): Promise<OpfsInitResult> {
    return this.runLifecycle(async () => {
      this.attachLifecycleListeners();
      if (!isPersistEnabled()) {
        this.setState("disabled");
        return { state: "disabled", files: 0, bytes: 0 };
      }

      options.onProgress?.("Restoring persisted /data files from OPFS…");
      const lock = await this.acquireWriterLock(options.waitMs ?? STARTUP_LOCK_WAIT_MS);

      if (!lock.acquired) {
        if (lock.reason === "busy") {
          let files = 0;
          let bytes = 0;
          try {
            const resolved = await resolveExistingSlot();
            if (resolved) {
              const restored = await restoreSlotIntoWorkspace(this.workspace, resolved, {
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
          const restored = await restoreSlotIntoWorkspace(this.workspace, resolved);
          files = restored.files;
          bytes = restored.bytes;
          if (resolved.layout === "v2") {
            this._loadedRevision = resolved.revision;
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

      this._state = "writing";
      this._lastError = undefined;

      if (needsV2Snapshot) {
        try {
          await this.syncAll();
        } catch (err) {
          const msg = `OPFS format initialization failed: ${errorText(err)}`;
          await this.stopMirroringAsync("error", msg);
          return { state: "error", files, bytes, error: msg };
        }
      }

      this.installWatchers();
      this.onStateChange?.("writing");
      return { state: "writing", files, bytes };
    });
  }

  markDirty(path: string, isMetaChange = false, wasRemoved = false): void {
    if (this._state !== "writing") return;
    const rel = normalizeRel(path);
    if (!rel || isMountedTopLevel(this.workspace, rel)) return;
    if (wasRemoved) this.removedPaths.add(rel);
    this.dirtyPaths.add(rel);
    if (isMetaChange) this.metaDirty = true;
    if (!this.stopRequested) {
      this.scheduleFlush(FLUSH_DEBOUNCE_MS);
    }
  }

  private installWatchers(): void {
    this.unsubscribe ??= this.workspace.memory.onChange((change) => {
      if (this._state !== "writing") return;
      if (change.type === "setattr") return;
      const isRemove = change.type === "remove" || change.type === "rename";
      const metaHint = change.type === "symlink" || isRemove;
      this.markDirty(change.path, metaHint, isRemove);
      if (change.to) this.markDirty(change.to, true);
    });
    if (!this.unhookHost) {
      const mem = this.workspace.memory;
      const origWriteFile = mem.writeFile.bind(mem);
      const origMkdirp = mem.mkdirp.bind(mem);
      const origWriteLink = mem.writeLink.bind(mem);
      const origRm = mem.rm.bind(mem);
      const origMove = mem.move.bind(mem);

      mem.writeFile = ((path, content, opts) => {
        origWriteFile(path, content, opts);
        this.markDirty(path);
      }) as typeof mem.writeFile;

      mem.mkdirp = ((path, opts) => {
        origMkdirp(path, opts);
        this.markDirty(path);
      }) as typeof mem.mkdirp;

      mem.writeLink = ((path, target) => {
        origWriteLink(path, target);
        this.markDirty(path, true);
      }) as typeof mem.writeLink;

      mem.rm = ((path, opts) => {
        origRm(path, opts);
        this.markDirty(path, true, true);
      }) as typeof mem.rm;

      mem.move = ((from, to) => {
        origMove(from, to);
        this.markDirty(from, true, true);
        this.markDirty(to, true);
      }) as typeof mem.move;

      this.unhookHost = () => {
        mem.writeFile = origWriteFile;
        mem.mkdirp = origMkdirp;
        mem.writeLink = origWriteLink;
        mem.rm = origRm;
        mem.move = origMove;
      };
    }
  }

  private teardownWatchers(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unhookHost?.();
    this.unhookHost = undefined;
  }

  /**
   * Stops accepting new mutations and waits for any already-started OPFS batch/operation
   * to complete atomically BEFORE switching state and releasing the writer lock.
   * Does not modify localStorage preference.
   */
  private async stopMirroringAsync(state: "disabled" | "readonly" | "error", errorMsg?: string): Promise<void> {
    this.stopRequested = true;
    this.teardownWatchers();
    await this.opChain.catch(() => {});
    this._state = state;
    this._lastError = errorMsg;
    this.stopRequested = false;
    this.releaseWriterLock();
    if (errorMsg) this.onError?.(errorMsg);
    this.onStateChange?.(state);
  }

  /**
   * Explicit user opt-out: disables persistence, writes preference `"0"`, discards
   * pending dirty paths, waits for any in-flight OPFS writes to finish, and only then
   * releases the writer lock. Keeps `_loadedRevision` so re-enabling detects external writes.
   */
  disable(): Promise<void> {
    return this.runLifecycle(async () => {
      setPersistPreference(false);
      this.dirtyPaths.clear();
      this.removedPaths.clear();
      this.metaDirty = false;
      this.retryAttempt = 0;
      await this.stopMirroringAsync("disabled");
    });
  }

  /**
   * Enables persistence, acquires the writer lock, checks revision/read-only safety so
   * stale tabs never overwrite newer OPFS snapshots, merges non-conflicting entries if
   * this session has never restored from OPFS, snapshots atomically into the inactive
   * v2 slot (preserving any stored entries under mounted folder names), and flips `active.txt`.
   */
  enableAndSync(): Promise<{ mergedFiles: number }> {
    return this.runLifecycle(async () => {
      this.attachLifecycleListeners();
      if (!isOpfsSupported()) {
        throw new Error("Origin Private File System (OPFS) is not available in this browser.");
      }
      if (this._state === "readonly") {
        throw new Error(
          "This tab opened in read-only mode while another tab held /data. Reload this tab to resume saving without overwriting newer changes.",
        );
      }
      if (this._state === "writing") {
        return { mergedFiles: 0 };
      }

      const lock = await this.acquireWriterLock(0);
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
        if (this._loadedRevision !== undefined) {
          if (!existing) {
            throw new Error(
              "Browser storage (/data) was cleared in another tab. Reload this tab before enabling persistence.",
            );
          }
          if (existing.revision !== this._loadedRevision) {
            throw new Error(
              "Another tab saved newer changes to /data in browser storage. Reload this tab to load the latest /data before enabling persistence.",
            );
          }
        } else if (existing) {
          const restored = await restoreSlotIntoWorkspace(this.workspace, existing, {
            skipExisting: true,
          });
          mergedFiles = restored.files;
          this._loadedRevision = existing.revision;
        }

        this.stopRequested = false;
        this._state = "writing";
        this._lastError = undefined;
        this.installWatchers();
        await this.syncAll();
        if (this._state === "writing") {
          setPersistPreference(true);
          this.onStateChange?.("writing");
        }
        return { mergedFiles };
      } catch (err) {
        const msg = errorText(err);
        await this.stopMirroringAsync(isPersistEnabled() ? "error" : "disabled", msg);
        throw err;
      }
    });
  }

  private scheduleFlush(delayMs: number): void {
    if (this._state !== "writing" || this.stopRequested) return;
    if (this.flushing) return;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.triggerDrain();
    }, delayMs);
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    this.opInFlightCount++;
    const next = this.opChain.then(task, task);
    this.opChain = next.then(
      () => {},
      () => {},
    );
    return next.finally(() => {
      this.opInFlightCount--;
    });
  }

  private triggerDrain(): Promise<void> {
    if (this._state !== "writing" || this.stopRequested) return Promise.resolve();
    if (this.dirtyPaths.size === 0 && this.removedPaths.size === 0 && !this.metaDirty) return Promise.resolve();
    if (this.flushing) return this.opChain;
    this.flushing = true;
    return this.runSerialized(async () => {
      try {
        while (
          this._state === "writing"
          && !this.stopRequested
          && (this.dirtyPaths.size > 0 || this.removedPaths.size > 0 || this.metaDirty)
        ) {
          const batch = [...this.dirtyPaths];
          const removedBatch = [...this.removedPaths];
          const forceMeta = this.metaDirty;
          this.dirtyPaths.clear();
          this.removedPaths.clear();
          this.metaDirty = false;

          const ok = await this.flushBatch(batch, removedBatch, forceMeta);
          if (!ok) {
            this.retryAttempt++;
            const backoff = Math.min(MAX_BACKOFF_MS, 400 * 2 ** Math.min(this.retryAttempt, 5));
            if (
              this._state === "writing"
              && !this.stopRequested
              && (this.dirtyPaths.size > 0 || this.removedPaths.size > 0 || this.metaDirty)
            ) {
              if (!this.flushTimer) {
                this.flushTimer = setTimeout(() => {
                  this.flushTimer = undefined;
                  void this.triggerDrain();
                }, backoff);
              }
            }
            break;
          }
          this.retryAttempt = 0;
        }
      } finally {
        this.flushing = false;
        if (
          this._state === "writing"
          && !this.stopRequested
          && this.retryAttempt === 0
          && (this.dirtyPaths.size > 0 || this.removedPaths.size > 0 || this.metaDirty)
        ) {
          this.scheduleFlush(FLUSH_DEBOUNCE_MS);
        }
      }
    });
  }

  /** Collects the complete authoritative map of non-mounted symlinks directly from `workspace.memory`. */
  private collectMemorySymlinks(): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const name of this.workspace.memory.list(dir)) {
        const rel = dir === "/" ? name : `${dir.slice(1)}/${name}`;
        if (isMountedTopLevel(this.workspace, rel)) continue;
        const full = `/${rel}`;
        const st = this.workspace.memory.stat(full);
        if (!st) continue;
        if (st.type === "dir") {
          walk(full);
        } else if (st.type === "symlink") {
          out[rel] = this.workspace.memory.readlink(full);
        }
      }
    };
    walk("/");
    return out;
  }

  private async syncSubtree(
    filesDir: FileSystemDirectoryHandle,
    relDir: string,
    hasRecreatedRemoved: () => boolean,
  ): Promise<void> {
    if (this._state !== "writing" || isMountedTopLevel(this.workspace, relDir)) return;
    await getDirHandle(filesDir, relDir.split("/").filter(Boolean), true, false);
    const fullDir = `/${relDir}`;
    for (const name of this.workspace.memory.list(fullDir)) {
      if (this._state !== "writing") return;
      if (hasRecreatedRemoved()) throw new DOMException("Concurrent entry recreation", "TypeMismatchError");
      const childRel = `${relDir}/${name}`;
      if (isMountedTopLevel(this.workspace, childRel)) continue;
      const full = `/${childRel}`;
      const st = this.workspace.memory.stat(full);
      if (!st) continue;
      if (st.type === "dir") {
        await this.syncSubtree(filesDir, childRel, hasRecreatedRemoved);
      } else if (st.type === "file") {
        await writeOpfsFile(filesDir, childRel, this.workspace.memory.readFile(full), false);
      } else if (st.type === "symlink") {
        const removed = await removeOpfsEntry(
          filesDir,
          childRel,
          () => this._state !== "writing" || this.workspace.memory.stat(full)?.type !== "symlink" || hasRecreatedRemoved(),
        );
        if (!removed) throw new DOMException("Concurrent entry kind change", "TypeMismatchError");
      }
    }
  }

  private async flushBatch(paths: string[], removedBatch: string[], forceMeta: boolean): Promise<boolean> {
    if (this._state !== "writing" || (!paths.length && !removedBatch.length && !forceMeta)) return true;

    const hasRecreatedRemoved = (): boolean => {
      for (const rel of removedBatch) {
        if (!isMountedTopLevel(this.workspace, rel) && this.workspace.memory.stat(`/${rel}`)) return true;
      }
      for (const rel of this.removedPaths) {
        if (!isMountedTopLevel(this.workspace, rel) && this.workspace.memory.stat(`/${rel}`)) return true;
      }
      return false;
    };

    let wroteAny = false;
    const runAtomicFallback = async (remainingPaths: string[], remainingRemoved: string[] = []): Promise<boolean> => {
      if (this._state !== "writing") return false;
      for (const p of remainingPaths) this.dirtyPaths.add(p);
      for (const p of removedBatch) this.removedPaths.add(p);
      for (const p of remainingRemoved) this.removedPaths.add(p);
      if (forceMeta || wroteAny) this.metaDirty = true;
      try {
        await this.syncAllLocked();
        return true;
      } catch (err) {
        const msg = `OPFS atomic sync failed: ${errorText(err)}`;
        this._lastError = msg;
        this.onError?.(msg);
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
      for (const p of paths) this.dirtyPaths.add(p);
      for (const p of removedBatch) this.removedPaths.add(p);
      if (forceMeta) this.metaDirty = true;
      const msg = `OPFS sync failed (could not open storage): ${errorText(err)}`;
      this._lastError = msg;
      this.onError?.(msg);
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
      if (this._state !== "writing") return false;
      if (isMountedTopLevel(this.workspace, rel)) continue;
      // Re-check before each write so a recreation happening during a previous await cannot
      // trigger an in-place directory-to-file replacement that destroys the persisted directory.
      if (hasRecreatedRemoved()) {
        return runAtomicFallback([...failed, ...paths.slice(idx)], [...failedRemoved, ...removedBatch]);
      }
      try {
        const full = `/${rel}`;
        const st = this.workspace.memory.stat(full);
        if (!st) {
          const removed = await removeOpfsEntry(
            filesDir,
            rel,
            () => this._state !== "writing" || Boolean(this.workspace.memory.stat(full)) || hasRecreatedRemoved(),
          );
          if (!removed) {
            return runAtomicFallback([...failed, ...paths.slice(idx)], [...failedRemoved, ...removedBatch]);
          }
          wroteAny = true;
        } else if (st.type === "dir") {
          await this.syncSubtree(filesDir, rel, hasRecreatedRemoved);
          wroteAny = true;
        } else if (st.type === "file") {
          await writeOpfsFile(filesDir, rel, this.workspace.memory.readFile(full), false);
          wroteAny = true;
        } else if (st.type === "symlink") {
          const removed = await removeOpfsEntry(
            filesDir,
            rel,
            () => this._state !== "writing" || this.workspace.memory.stat(full)?.type !== "symlink" || hasRecreatedRemoved(),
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
      if (this._state !== "writing") return false;
      if (isMountedTopLevel(this.workspace, rel)) continue;
      const full = `/${rel}`;
      try {
        if (this.workspace.memory.stat(full)) {
          return runAtomicFallback([...failed, rel], [...failedRemoved, ...removedBatch.slice(rIdx)]);
        }
        const removed = await removeOpfsEntry(
          filesDir,
          rel,
          () => this._state !== "writing" || Boolean(this.workspace.memory.stat(full)) || hasRecreatedRemoved(),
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
    if ((wroteAny || forceMeta) && this._state === "writing") {
      // Never publish newly recreated symlinks into the active slot's metadata without
      // first taking an atomic two-slot snapshot.
      if (hasRecreatedRemoved()) {
        return runAtomicFallback(failed, removedBatch);
      }
      try {
        const symlinks: Record<string, string> = {};
        for (const [k, v] of Object.entries(existingMeta.symlinks)) {
          if (isMountedTopLevel(this.workspace, k)) symlinks[k] = v;
        }
        Object.assign(symlinks, this.collectMemorySymlinks());
        const nextRev = newRevision();
        await writeMetaV2(slotDir, nextRev, symlinks);
        this._loadedRevision = nextRev;
      } catch (err) {
        metaFailed = true;
        firstErr ??= err;
      }
    }

    if (failed.length || metaFailed) {
      for (const p of failed) this.dirtyPaths.add(p);
      for (const p of failedRemoved) this.removedPaths.add(p);
      if (metaFailed) this.metaDirty = true;
      const detail = errorText(firstErr);
      const msg = failed.length
        ? `OPFS sync failed for ${failed.length} path(s): ${detail}`
        : `OPFS metadata sync failed: ${detail}`;
      this._lastError = msg;
      this.onError?.(msg);
      return false;
    }

    this._lastError = undefined;
    return true;
  }

  /**
   * Atomically snapshots all in-memory `/data` files into the inactive v2 slot
   * (`<slot>/files` + `<slot>/meta.json`), preserves any stored entries colliding with
   * currently mounted local folders, flips `active.txt` to `v2:<slot>`, and only then
   * cleans up the previous slot and any legacy directory.
   */
  async syncAll(options: { tolerateBrokenExisting?: boolean } = {}): Promise<void> {
    return this.runSerialized(() => this.syncAllLocked(options));
  }

  private async syncAllLocked(options: { tolerateBrokenExisting?: boolean } = {}): Promise<void> {
      if (this._state !== "writing" || this.stopRequested) return;
      const priorDirty = [...this.dirtyPaths];
      const priorRemoved = [...this.removedPaths];
      const priorMetaDirty = this.metaDirty;
      this.dirtyPaths.clear();
      this.removedPaths.clear();
      this.metaDirty = false;

      try {
        let prevSlot: ResolvedSlot | undefined;
        try {
          prevSlot = await resolveExistingSlot();
        } catch (err) {
          // Never discard an unreadable slot if mounted folders could collide with surviving stored entries.
          if (!options.tolerateBrokenExisting || this.workspace.folders.size > 0) throw err;
        }
        const container = await getContainerDir(true);
        if (!container) throw new Error("Could not open OPFS storage directory.");
        let currentPtr: ActivePointer | undefined;
        try {
          currentPtr = await readActivePointer(container);
        } catch (err) {
          if (!options.tolerateBrokenExisting || this.workspace.folders.size > 0) throw err;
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
        if (prevSlot && this.workspace.folders.size > 0) {
          for (const mountName of this.workspace.folders.keys()) {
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
          for (const name of this.workspace.memory.list(dir)) {
            if (this._state !== "writing" || this.stopRequested) return;
            const rel = dir === "/" ? name : `${dir.slice(1)}/${name}`;
            if (isMountedTopLevel(this.workspace, rel)) continue;
            const full = `/${rel}`;
            const st = this.workspace.memory.stat(full);
            if (!st) continue;
            if (st.type === "dir") {
              await getDirHandle(stagingFilesDir, rel.split("/").filter(Boolean), true);
              await walkMem(full);
            } else if (st.type === "file") {
              await writeOpfsFile(stagingFilesDir, rel, this.workspace.memory.readFile(full));
            } else if (st.type === "symlink") {
              symlinks[rel] = this.workspace.memory.readlink(full);
            }
          }
        };

        await walkMem("/");
        if (this._state !== "writing" || this.stopRequested) return;
        const nextRev = newRevision();
        await writeMetaV2(stagingDir, nextRev, symlinks);
        if (this._state !== "writing" || this.stopRequested) return;

        // Atomic cutover: flip pointer first, then clean up old slot and legacy dir.
        await writeActivePointerV2(container, stagingSlot);
        this._loadedRevision = nextRev;
        try {
          await container.removeEntry(currentSlot, { recursive: true });
        } catch {}
        try {
          const root = await navigator.storage.getDirectory();
          await root.removeEntry(LEGACY_OPFS_DIR, { recursive: true });
        } catch {}
        this._lastError = undefined;
      } catch (err) {
        for (const p of priorDirty) this.dirtyPaths.add(p);
        for (const p of priorRemoved) this.removedPaths.add(p);
        if (priorMetaDirty) this.metaDirty = true;
        throw err;
      }

      if (this._state === "writing" && (this.dirtyPaths.size > 0 || this.removedPaths.size > 0 || this.metaDirty)) {
        this.scheduleFlush(0);
      }
  }

  /**
   * Drains all pending dirty writes and in-flight operations up to `timeoutMs`,
   * reporting exact completion status so view navigation never drops unsaved files.
   */
  async flushNow(timeoutMs = 5000): Promise<FlushResult> {
    if (this._state !== "writing") return { ok: true, pending: 0 };

    const deadline = Date.now() + Math.max(100, timeoutMs);
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }

    const waitWithTimeout = async (promise: Promise<void>): Promise<boolean> => {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise.then(() => true, () => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), remainingMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    for (let pass = 0; pass < 8; pass++) {
      if (this._state !== "writing") break;
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      if (this.dirtyPaths.size > 0 || this.removedPaths.size > 0 || this.metaDirty) {
        const done = await waitWithTimeout(this.triggerDrain());
        if (!done) break;
      }
      if (this.opInFlightCount > 0) {
        const done = await waitWithTimeout(this.opChain);
        if (!done) break;
      }
      if (this.dirtyPaths.size === 0 && this.removedPaths.size === 0 && !this.metaDirty && this.opInFlightCount === 0) {
        break;
      }
      if (this.retryAttempt > 0) break;
      if (Date.now() >= deadline) break;
    }

    const pending = this.dirtyPaths.size + this.removedPaths.size + (this.metaDirty ? 1 : 0);
    const ok = pending === 0 && this.opInFlightCount === 0 && !this._lastError;
    return {
      ok,
      pending,
      error: ok ? undefined : (this._lastError || "Timed out waiting for browser storage flush."),
    };
  }

  /**
   * Flushes pending OPFS writes before same-tab navigation to another Neurodesk view.
   * Keeps the writer lock held until document teardown so a cancelled unload never
   * drops lock ownership. Prompts the user if pending changes could not be flushed.
   */
  async beforeNavigate(): Promise<boolean> {
    if (this._state !== "writing") return true;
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
    return this.runLifecycle(async () => {
      const hadLock = Boolean(this.releaseLock);
      const lock = await this.acquireWriterLock(0);
      if (!lock.acquired) {
        throw new Error(
          lock.reason === "busy"
            ? "Another Neurodesk tab is actively writing to OPFS. Close it or disable persistence there before clearing."
            : `Could not acquire OPFS writer lock: ${errorText(lock.error)}`,
        );
      }
      const wasWriting = this._state === "writing";
      let cleared = false;
      try {
        // Pause scheduling/draining flushes while keeping watchers active so edits made
        // during clearOpfsData() are still recorded in dirtyPaths if deletion fails.
        this.stopRequested = true;
        if (this.flushTimer) {
          clearTimeout(this.flushTimer);
          this.flushTimer = undefined;
        }
        await this.runSerialized(async () => {
          await clearOpfsData();
          cleared = true;
        });
        this._loadedRevision = undefined;
        setPersistPreference(false);
        this.dirtyPaths.clear();
        this.removedPaths.clear();
        this.metaDirty = false;
        this.retryAttempt = 0;
        await this.stopMirroringAsync("disabled");
      } catch (err) {
        this.stopRequested = false;
        if (wasWriting && this._state === "writing") {
          // Repair any partially removed slot and durably save edits collected during the failed clear.
          try {
            await this.syncAll({ tolerateBrokenExisting: true });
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
          this.releaseWriterLock();
        }
      }
    });
  }
}

/**
 * Gathers live storage statistics across OPFS `/data` persistence, browser quota, and CVMFS DiskCache.
 */
export async function getStorageSummary(
  repository: string,
  opfs: OpfsPersistence,
  activeCache?: DiskCache,
): Promise<StorageSummary> {
  const opfsSupported = isOpfsSupported();
  let opfsFiles = 0;
  let opfsBytes = 0;
  if (opfsSupported) {
    try {
      const resolved = await resolveExistingSlot();
      if (resolved) {
        if (resolved.filesDir) {
          await walkOpfsDir(
            resolved.filesDir,
            "",
            async (_rel, file) => {
              opfsFiles++;
              opfsBytes += file.size;
            },
            { skipLegacyManifest: resolved.layout !== "v2", tolerateMissing: true },
          );
        }
        opfsFiles += Object.keys(resolved.symlinks).length;
      }
    } catch {}
  }

  let usageBytes: number | undefined;
  let quotaBytes: number | undefined;
  let storagePersisted: boolean | undefined;
  try {
    const est = await navigator.storage?.estimate?.();
    usageBytes = est?.usage;
    quotaBytes = est?.quota;
    storagePersisted = await navigator.storage?.persisted?.();
  } catch {}

  let cvmfsObjects = 0;
  let cvmfsBytes = 0;
  try {
    if (activeCache) {
      const st = await activeCache.stats();
      cvmfsObjects = st.count;
      cvmfsBytes = st.bytes;
    } else {
      const cache = await DiskCache.open(repository);
      try {
        const st = await cache.stats();
        cvmfsObjects = st.count;
        cvmfsBytes = st.bytes;
      } finally {
        cache.close();
      }
    }
  } catch {}

  const cvmfsBudgetPreset = getCvmfsBudgetPreset();
  const cvmfsBudgetBytes = await resolveBudgetBytes(cvmfsBudgetPreset);

  let archiveRangeEntries = 0;
  try {
    if (typeof caches !== "undefined") {
      const hasCache = await caches.has(ARCHIVE_RANGES_CACHE);
      if (hasCache) {
        const c = await caches.open(ARCHIVE_RANGES_CACHE);
        archiveRangeEntries = (await c.keys()).length;
      }
    }
  } catch {}

  let mlCacheEntries = 0;
  let mlCacheBytes = 0;
  let mlCacheUnknownSizeEntries = 0;
  let mlCacheError: string | undefined;
  try {
    if (typeof caches !== "undefined") {
      for (const name of ML_MODEL_CACHE_NAMES) {
        if (!(await caches.has(name))) continue;
        const c = await caches.open(name);
        const reqs = await c.keys();
        for (const req of reqs) {
          mlCacheEntries++;
          // Read Content-Length header cheaply without materializing multi-hundred-MB model bodies.
          const resp = await c.match(req);
          const lenHeader = resp?.headers.get("content-length");
          const parsedLen = lenHeader !== null && lenHeader !== undefined ? Number(lenHeader) : Number.NaN;
          if (Number.isFinite(parsedLen) && parsedLen >= 0) {
            mlCacheBytes += parsedLen;
          } else {
            mlCacheUnknownSizeEntries++;
          }
        }
      }
    }
  } catch (err) {
    mlCacheError = errorText(err);
  }

  let pyodideCacheEntries = 0;
  let pyodideCacheBytes = 0;
  let pyodideCacheUnknownSizeEntries = 0;
  let pyodideCacheError: string | undefined;
  try {
    if (typeof caches !== "undefined") {
      const names = (await caches.keys()).filter((n) => n.startsWith(PYODIDE_RUNTIME_CACHE_PREFIX));
      for (const name of names) {
        const c = await caches.open(name);
        const reqs = await c.keys();
        for (const req of reqs) {
          pyodideCacheEntries++;
          const resp = await c.match(req);
          const lenHeader = resp?.headers.get("content-length");
          const parsedLen = lenHeader !== null && lenHeader !== undefined ? Number(lenHeader) : Number.NaN;
          if (Number.isFinite(parsedLen) && parsedLen >= 0) {
            pyodideCacheBytes += parsedLen;
          } else {
            pyodideCacheUnknownSizeEntries++;
          }
        }
      }
    }
  } catch (err) {
    pyodideCacheError = errorText(err);
  }

  let assetCacheEntries = 0;
  let assetCacheBytes = 0;
  try {
    if (typeof caches !== "undefined") {
      const names = (await caches.keys()).filter((n) => n.startsWith("neurodesk-vite-assets-"));
      for (const name of names) {
        const c = await caches.open(name);
        const reqs = await c.keys();
        for (const req of reqs) {
          assetCacheEntries++;
          const resp = await c.match(req);
          const lenHeader = resp?.headers.get("content-length");
          const parsedLen = lenHeader !== null && lenHeader !== undefined ? Number(lenHeader) : Number.NaN;
          if (Number.isFinite(parsedLen) && parsedLen >= 0) {
            assetCacheBytes += parsedLen;
          }
        }
      }
    }
  } catch {}

  const writerLockAvailable = opfs.isReadOnly() ? await opfs.probeWriterLockAvailable() : false;

  return {
    opfsSupported,
    persistEnabled: opfs.isEnabled(),
    opfsState: opfs.state(),
    writerLockAvailable,
    storagePersisted,
    opfsFiles,
    opfsBytes,
    usageBytes,
    quotaBytes,
    cvmfsObjects,
    cvmfsBytes,
    cvmfsBudgetPreset,
    cvmfsBudgetBytes,
    archiveRangeEntries,
    mlCacheEntries,
    mlCacheBytes,
    mlCacheUnknownSizeEntries,
    mlCacheError,
    pyodideCacheEntries,
    pyodideCacheBytes,
    pyodideCacheUnknownSizeEntries,
    pyodideCacheError,
    assetCacheEntries,
    assetCacheBytes,
    containerSource: getContainerSourceMode(),
    lastError: opfs.lastError(),
  };
}

/**
 * Clears ONLY the exact lmLite / Transformers.js model caches without touching
 * unrelated origin caches (such as Pyodide runtime, archive ranges, CVMFS, or OPFS).
 */
export async function clearMlModelCache(): Promise<void> {
  if (typeof caches !== "undefined") {
    for (const name of ML_MODEL_CACHE_NAMES) {
      await caches.delete(name);
    }
  }
}

/**
 * Clears ONLY the Service Worker Pyodide runtime caches (`neurodesk-pyodide-runtime-*`)
 * without touching OPFS, CVMFS, ML models, archive ranges, or hashed Vite assets.
 * Coordinates with the active Service Worker first so any in-flight Pyodide fetch started
 * prior to this clear cannot repopulate the cache after deletion.
 */
export async function clearPyodideRuntimeCache(): Promise<void> {
  const sw = typeof navigator !== "undefined" ? navigator.serviceWorker?.controller : undefined;
  if (sw && typeof MessageChannel !== "undefined") {
    await new Promise<void>((resolve) => {
      const ch = new MessageChannel();
      const timer = setTimeout(resolve, 1500);
      ch.port1.onmessage = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        sw.postMessage({ type: "neurodesk:clear-pyodide-cache" }, [ch.port2]);
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
  if (typeof caches !== "undefined") {
    const names = (await caches.keys()).filter((n) => n.startsWith(PYODIDE_RUNTIME_CACHE_PREFIX));
    for (const name of names) {
      await caches.delete(name);
    }
  }
}

export async function clearCvmfsDiskCache(repository: string, activeCache?: DiskCache): Promise<void> {
  if (activeCache) {
    await activeCache.clear();
    return;
  }
  const cache = await DiskCache.open(repository);
  try {
    await cache.clear();
  } finally {
    cache.close();
  }
}

export async function pruneCvmfsDiskCache(repository: string, activeCache?: DiskCache): Promise<PruneResult> {
  if (activeCache) {
    return activeCache.pruneToBudget(0);
  }
  const cache = await DiskCache.open(repository);
  try {
    return await cache.pruneToBudget(0);
  } finally {
    cache.close();
  }
}
