import type { Workspace } from "../app/files.ts";
import { DiskCache } from "../cvmfs/cache.ts";

const PERSIST_KEY = "neurodesk.jupyter.persistData";
const OPFS_CONTAINER = "neurodesk-opfs";
const LEGACY_OPFS_DIR = "neurodesk-data";
const ACTIVE_POINTER_FILE = "active.txt";
const SYMLINKS_FILE = ".neurodesk-symlinks.json";
const WRITER_LOCK_NAME = "neurodesk-opfs-writer";
const SLOTS = ["slot-a", "slot-b"] as const;
type SlotName = (typeof SLOTS)[number];

export interface StorageSummary {
  opfsSupported: boolean;
  persistEnabled: boolean;
  storagePersisted?: boolean;
  opfsFiles: number;
  opfsBytes: number;
  usageBytes?: number;
  quotaBytes?: number;
  cvmfsObjects: number;
  cvmfsBytes: number;
  lastError?: string;
}

export function isOpfsSupported(): boolean {
  return typeof navigator !== "undefined"
    && typeof navigator.storage?.getDirectory === "function";
}

export function isPersistEnabled(): boolean {
  try {
    return isOpfsSupported() && globalThis.localStorage?.getItem(PERSIST_KEY) === "1";
  } catch {
    return false;
  }
}

export function setPersistPreference(enabled: boolean): void {
  try {
    if (enabled) globalThis.localStorage?.setItem(PERSIST_KEY, "1");
    else globalThis.localStorage?.removeItem(PERSIST_KEY);
  } catch {}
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
    if (err instanceof DOMException && err.name === "NotFoundError") return undefined;
    throw err;
  }
}

async function readActiveSlot(container: FileSystemDirectoryHandle): Promise<SlotName> {
  try {
    const fh = await container.getFileHandle(ACTIVE_POINTER_FILE, { create: false });
    const text = (await (await fh.getFile()).text()).trim();
    if (text === "slot-a" || text === "slot-b") return text;
  } catch {}
  return "slot-a";
}

async function writeActiveSlot(container: FileSystemDirectoryHandle, slot: SlotName): Promise<void> {
  const fh = await container.getFileHandle(ACTIVE_POINTER_FILE, { create: true });
  const w = await fh.createWritable();
  try {
    await w.write(slot);
    await w.close();
  } catch (err) {
    await w.abort().catch(() => {});
    throw err;
  }
}

async function getActiveSlotDir(create: boolean): Promise<FileSystemDirectoryHandle | undefined> {
  const container = await getContainerDir(create);
  if (!container) return undefined;
  const slot = await readActiveSlot(container);
  if (create) {
    return container.getDirectoryHandle(slot, { create: true });
  }
  try {
    return await container.getDirectoryHandle(slot, { create: false });
  } catch (err) {
    if (err instanceof DOMException && err.name === "NotFoundError") return undefined;
    throw err;
  }
}

async function getDirHandle(
  base: FileSystemDirectoryHandle,
  parts: string[],
  create: boolean,
): Promise<FileSystemDirectoryHandle> {
  let cur = base;
  for (const part of parts) {
    try {
      cur = await cur.getDirectoryHandle(part, { create });
    } catch (err) {
      if (create && err instanceof DOMException && err.name === "TypeMismatchError") {
        await cur.removeEntry(part, { recursive: true });
        cur = await cur.getDirectoryHandle(part, { create: true });
      } else {
        throw err;
      }
    }
  }
  return cur;
}

async function writeOpfsFile(base: FileSystemDirectoryHandle, relPath: string, bytes: Uint8Array): Promise<void> {
  const parts = relPath.split("/").filter(Boolean);
  if (!parts.length) return;
  const dir = await getDirHandle(base, parts.slice(0, -1), true);
  const name = parts[parts.length - 1];
  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await dir.getFileHandle(name, { create: true });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TypeMismatchError") {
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

async function removeOpfsEntry(base: FileSystemDirectoryHandle, relPath: string): Promise<void> {
  const parts = relPath.split("/").filter(Boolean);
  if (!parts.length) return;
  try {
    const dir = await getDirHandle(base, parts.slice(0, -1), false);
    await dir.removeEntry(parts[parts.length - 1], { recursive: true });
  } catch {}
}

async function readSymlinkManifest(slotDir: FileSystemDirectoryHandle): Promise<Record<string, string>> {
  try {
    const fh = await slotDir.getFileHandle(SYMLINKS_FILE, { create: false });
    const parsed = JSON.parse(await (await fh.getFile()).text()) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
  } catch {}
  return {};
}

async function writeSymlinkManifest(slotDir: FileSystemDirectoryHandle, links: Record<string, string>): Promise<void> {
  if (Object.keys(links).length === 0) {
    try {
      await slotDir.removeEntry(SYMLINKS_FILE);
    } catch {}
    return;
  }
  const bytes = new TextEncoder().encode(JSON.stringify(links));
  await writeOpfsFile(slotDir, SYMLINKS_FILE, bytes);
}

async function walkOpfsDir(
  dir: FileSystemDirectoryHandle,
  prefix: string,
  onFile: (relPath: string, file: File) => Promise<void>,
  onDir?: (relPath: string) => void,
): Promise<void> {
  const entries = (dir as unknown as {
    entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  }).entries();
  for await (const [name, handle] of entries) {
    if (!prefix && name === SYMLINKS_FILE) continue;
    const rel = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === "directory") {
      onDir?.(rel);
      await walkOpfsDir(handle as FileSystemDirectoryHandle, rel, onFile, onDir);
    } else if (handle.kind === "file") {
      const file = await (handle as FileSystemFileHandle).getFile();
      await onFile(rel, file);
    }
  }
}

/**
 * Restores persisted `/data` files and symlinks from OPFS into `workspace.memory` before JupyterLab starts.
 */
export async function restoreFromOpfs(workspace: Workspace): Promise<{ files: number; bytes: number }> {
  if (!isPersistEnabled()) return { files: 0, bytes: 0 };
  let sourceDir = await getActiveSlotDir(false);
  if (!sourceDir) {
    // Support reading legacy single-directory layout if present.
    try {
      const root = await navigator.storage.getDirectory();
      sourceDir = await root.getDirectoryHandle(LEGACY_OPFS_DIR, { create: false });
    } catch {
      return { files: 0, bytes: 0 };
    }
  }
  let files = 0;
  let bytes = 0;
  await walkOpfsDir(
    sourceDir,
    "",
    async (rel, file) => {
      const data = new Uint8Array(await file.arrayBuffer());
      workspace.memory.writeFile(`/${rel}`, data);
      files++;
      bytes += data.byteLength;
    },
    (dirRel) => {
      workspace.memory.mkdirp(`/${dirRel}`);
    },
  );
  const symlinks = await readSymlinkManifest(sourceDir);
  for (const [rel, target] of Object.entries(symlinks)) {
    const clean = normalizeRel(rel);
    if (!clean || isMountedTopLevel(workspace, clean)) continue;
    try {
      workspace.memory.writeLink(`/${clean}`, target);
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
  // Remove legacy directory first so a legacy cleanup failure preserves the active snapshot.
  for (const name of [LEGACY_OPFS_DIR, OPFS_CONTAINER]) {
    try {
      await root.removeEntry(name, { recursive: true });
    } catch (err) {
      if (err instanceof DOMException && err.name === "NotFoundError") continue;
      throw err;
    }
  }
}

/**
 * Mirrors in-memory `/data` mutations (files, directories, and symlinks) to OPFS
 * with single-writer tab locking, atomic dual-slot snapshots, and per-path retry.
 */
export class OpfsPersistence {
  private readonly workspace: Workspace;
  private readonly onError?: (message: string) => void;
  private enabled = false;
  private unsubscribe: (() => void) | undefined;
  private unhookHost: (() => void) | undefined;
  private releaseLock: (() => void) | undefined;
  private queue: Promise<void> = Promise.resolve();
  private readonly dirtyPaths = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private _lastError: string | undefined;

  constructor(workspace: Workspace, onError?: (message: string) => void) {
    this.workspace = workspace;
    this.onError = onError;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  lastError(): string | undefined {
    return this._lastError;
  }

  private async acquireWriterLock(): Promise<boolean> {
    if (this.releaseLock) return true;
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks || typeof locks.request !== "function") return true;
    return new Promise<boolean>((resolve) => {
      void locks.request(WRITER_LOCK_NAME, { mode: "exclusive", ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false);
          return;
        }
        return new Promise<void>((release) => {
          this.releaseLock = release;
          resolve(true);
        });
      }).catch(() => resolve(true));
    });
  }

  private releaseWriterLock(): void {
    const release = this.releaseLock;
    this.releaseLock = undefined;
    release?.();
  }

  markDirty(path: string): void {
    if (!this.enabled) return;
    const rel = normalizeRel(path);
    if (!rel || isMountedTopLevel(this.workspace, rel)) return;
    this.dirtyPaths.add(rel);
    this.scheduleFlush();
  }

  /**
   * Acquires the cross-tab writer lock and starts watching guest + host mutations.
   * Returns false if another tab is already actively persisting to OPFS.
   */
  async startWatching(): Promise<boolean> {
    if (!isOpfsSupported()) return false;
    const locked = await this.acquireWriterLock();
    if (!locked) {
      this._lastError = "Another Neurodesk tab is already persisting /data to OPFS (read-only in this tab).";
      this.onError?.(this._lastError);
      return false;
    }
    this.enabled = true;
    this._lastError = undefined;
    this.installWatchers();
    return true;
  }

  private installWatchers(): void {
    this.unsubscribe ??= this.workspace.memory.onChange((change) => {
      if (!this.enabled) return;
      if (change.type === "setattr") return;
      this.markDirty(change.path);
      if (change.to) this.markDirty(change.to);
    });
    if (!this.unhookHost) {
      const mem = this.workspace.memory;
      const origWriteFile = mem.writeFile.bind(mem);
      const origMkdirp = mem.mkdirp.bind(mem);
      const origWriteLink = mem.writeLink.bind(mem);
      const origRm = mem.rm.bind(mem);
      const origMove = mem.move.bind(mem);
      const mark = (p: string) => this.markDirty(p);

      mem.writeFile = ((path, content, opts) => {
        origWriteFile(path, content, opts);
        mark(path);
      }) as typeof mem.writeFile;

      mem.mkdirp = ((path, opts) => {
        origMkdirp(path, opts);
        mark(path);
      }) as typeof mem.mkdirp;

      mem.writeLink = ((path, target) => {
        origWriteLink(path, target);
        mark(path);
      }) as typeof mem.writeLink;

      mem.rm = ((path, opts) => {
        origRm(path, opts);
        mark(path);
      }) as typeof mem.rm;

      mem.move = ((from, to) => {
        origMove(from, to);
        mark(from);
        mark(to);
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

  /**
   * Enables persistence, acquires the single-writer lock, atomically snapshots `/data`
   * into the staging OPFS slot, and only then flips the active pointer and preference flag.
   */
  async enableAndSync(): Promise<void> {
    if (!isOpfsSupported()) {
      throw new Error("Origin Private File System (OPFS) is not available in this browser.");
    }
    const locked = await this.acquireWriterLock();
    if (!locked) {
      throw new Error("Another Neurodesk tab is already persisting /data to OPFS. Close it or disable persistence there first.");
    }
    try {
      await navigator.storage?.persist?.().catch(() => false);
      this.enabled = true;
      this._lastError = undefined;
      this.installWatchers();
      await this.syncAll();
      if (this.enabled) {
        setPersistPreference(true);
      }
    } catch (err) {
      this.disable();
      throw err;
    }
  }

  /** Disables automatic mirroring and releases the cross-tab writer lock. */
  disable(): void {
    this.enabled = false;
    setPersistPreference(false);
    this.dirtyPaths.clear();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unhookHost?.();
    this.unhookHost = undefined;
    this.releaseWriterLock();
  }

  private scheduleFlush(delayMs = 100): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const batch = [...this.dirtyPaths];
      this.dirtyPaths.clear();
      this.enqueue(() => this.flushBatch(batch));
    }, delayMs);
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task, task);
    this.queue = next.catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this._lastError = msg;
      this.onError?.(msg);
      console.warn("[neurodesk opfs]", err);
    });
    return next;
  }

  private async syncSubtree(
    slotDir: FileSystemDirectoryHandle,
    relDir: string,
    symlinks: Record<string, string>,
  ): Promise<void> {
    if (!this.enabled || isMountedTopLevel(this.workspace, relDir)) return;
    await getDirHandle(slotDir, relDir.split("/").filter(Boolean), true);
    const fullDir = `/${relDir}`;
    for (const name of this.workspace.memory.list(fullDir)) {
      if (!this.enabled) return;
      const childRel = `${relDir}/${name}`;
      if (isMountedTopLevel(this.workspace, childRel)) continue;
      const full = `/${childRel}`;
      const st = this.workspace.memory.stat(full);
      if (!st) continue;
      if (st.type === "dir") {
        delete symlinks[childRel];
        await this.syncSubtree(slotDir, childRel, symlinks);
      } else if (st.type === "file") {
        delete symlinks[childRel];
        await writeOpfsFile(slotDir, childRel, this.workspace.memory.readFile(full));
      } else if (st.type === "symlink") {
        await removeOpfsEntry(slotDir, childRel);
        symlinks[childRel] = this.workspace.memory.readlink(full);
      }
    }
  }

  private async flushBatch(paths: string[]): Promise<void> {
    if (!this.enabled || !paths.length) return;
    let slotDir: FileSystemDirectoryHandle;
    try {
      const dir = await getActiveSlotDir(true);
      if (!dir) throw new Error("OPFS active slot directory could not be opened.");
      slotDir = dir;
    } catch (err) {
      for (const p of paths) this.dirtyPaths.add(p);
      const msg = err instanceof Error ? err.message : String(err);
      this._lastError = `OPFS sync failed (could not open storage): ${msg}`;
      this.onError?.(this._lastError);
      return;
    }
    const symlinks = await readSymlinkManifest(slotDir);
    let linksChanged = false;
    const failed: string[] = [];
    let firstErr: unknown;

    for (const rel of paths) {
      if (!this.enabled) return;
      if (isMountedTopLevel(this.workspace, rel)) continue;
      try {
        const full = `/${rel}`;
        const st = this.workspace.memory.stat(full);
        if (!st) {
          await removeOpfsEntry(slotDir, rel);
          const prefix = `${rel}/`;
          for (const key of Object.keys(symlinks)) {
            if (key === rel || key.startsWith(prefix)) {
              delete symlinks[key];
              linksChanged = true;
            }
          }
        } else if (st.type === "dir") {
          if (rel in symlinks) {
            delete symlinks[rel];
            linksChanged = true;
          }
          await this.syncSubtree(slotDir, rel, symlinks);
          linksChanged = true;
        } else if (st.type === "file") {
          if (rel in symlinks) {
            delete symlinks[rel];
            linksChanged = true;
          }
          await writeOpfsFile(slotDir, rel, this.workspace.memory.readFile(full));
        } else if (st.type === "symlink") {
          await removeOpfsEntry(slotDir, rel);
          symlinks[rel] = this.workspace.memory.readlink(full);
          linksChanged = true;
        }
      } catch (err) {
        failed.push(rel);
        firstErr ??= err;
      }
    }

    if (linksChanged && this.enabled) {
      try {
        await writeSymlinkManifest(slotDir, symlinks);
      } catch (err) {
        firstErr ??= err;
      }
    }

    if (failed.length) {
      for (const p of failed) this.dirtyPaths.add(p);
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      this._lastError = `OPFS sync failed for ${failed.length} path(s): ${msg}`;
      this.onError?.(this._lastError);
    } else if (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      this._lastError = `OPFS sync error: ${msg}`;
      this.onError?.(this._lastError);
    } else {
      this._lastError = undefined;
    }
  }

  /**
   * Atomically snapshots all in-memory `/data` files into the inactive slot, flips `active.txt`,
   * and only then cleans up the previous slot. Previous persisted data stays intact on error.
   */
  async syncAll(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.enabled) return;
      const container = await getContainerDir(true);
      if (!container) throw new Error("Could not open OPFS storage directory.");
      const currentSlot = await readActiveSlot(container);
      const stagingSlot: SlotName = currentSlot === "slot-a" ? "slot-b" : "slot-a";

      try {
        await container.removeEntry(stagingSlot, { recursive: true });
      } catch {}
      const stagingDir = await container.getDirectoryHandle(stagingSlot, { create: true });
      const symlinks: Record<string, string> = {};

      const walkMem = async (dir: string) => {
        for (const name of this.workspace.memory.list(dir)) {
          if (!this.enabled) return;
          const rel = dir === "/" ? name : `${dir.slice(1)}/${name}`;
          if (isMountedTopLevel(this.workspace, rel)) continue;
          const full = `/${rel}`;
          const st = this.workspace.memory.stat(full);
          if (!st) continue;
          if (st.type === "dir") {
            await getDirHandle(stagingDir, rel.split("/").filter(Boolean), true);
            await walkMem(full);
          } else if (st.type === "file") {
            await writeOpfsFile(stagingDir, rel, this.workspace.memory.readFile(full));
          } else if (st.type === "symlink") {
            symlinks[rel] = this.workspace.memory.readlink(full);
          }
        }
      };

      await walkMem("/");
      if (!this.enabled) return;
      await writeSymlinkManifest(stagingDir, symlinks);
      if (!this.enabled) return;

      // Atomic cutover: flip pointer first, then clean up old slot and legacy dir.
      await writeActiveSlot(container, stagingSlot);
      try {
        await container.removeEntry(currentSlot, { recursive: true });
      } catch {}
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(LEGACY_OPFS_DIR, { recursive: true });
      } catch {}
      this._lastError = undefined;
    });
  }

  async flushNow(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const batch = [...this.dirtyPaths];
    this.dirtyPaths.clear();
    if (batch.length) await this.enqueue(() => this.flushBatch(batch));
    await this.queue;
  }

  /**
   * Acquires the cross-tab writer lock and deletes all OPFS data BEFORE disabling
   * persistence or clearing dirty paths/preferences. If deletion fails, any active
   * persistence, watchers, pending dirty paths, and writer lock remain intact.
   */
  async clearStored(): Promise<void> {
    const hadLock = Boolean(this.releaseLock);
    const locked = await this.acquireWriterLock();
    if (!locked) {
      throw new Error("Another Neurodesk tab is actively writing to OPFS. Close it or disable persistence there before clearing.");
    }
    let cleared = false;
    try {
      await this.enqueue(async () => {
        await clearOpfsData();
        cleared = true;
      });
      // Deletion succeeded: now disable persistence, clear preference & pending writes.
      this.enabled = false;
      setPersistPreference(false);
      this.dirtyPaths.clear();
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.unhookHost?.();
      this.unhookHost = undefined;
      this._lastError = undefined;
    } finally {
      if (cleared || !hadLock) {
        this.releaseWriterLock();
      }
    }
  }
}

/**
 * Gathers live storage statistics across OPFS `/data` persistence, browser quota, and CVMFS DiskCache.
 */
export async function getStorageSummary(
  repository: string,
  persistEnabled: boolean,
  lastError?: string,
): Promise<StorageSummary> {
  const opfsSupported = isOpfsSupported();
  let opfsFiles = 0;
  let opfsBytes = 0;
  if (opfsSupported) {
    try {
      const slotDir = await getActiveSlotDir(false);
      if (slotDir) {
        await walkOpfsDir(slotDir, "", async (_rel, file) => {
          opfsFiles++;
          opfsBytes += file.size;
        });
        const links = await readSymlinkManifest(slotDir);
        opfsFiles += Object.keys(links).length;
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
    const cache = await DiskCache.open(repository);
    try {
      const st = await cache.stats();
      cvmfsObjects = st.count;
      cvmfsBytes = st.bytes;
    } finally {
      cache.close();
    }
  } catch {}

  return {
    opfsSupported,
    persistEnabled,
    storagePersisted,
    opfsFiles,
    opfsBytes,
    usageBytes,
    quotaBytes,
    cvmfsObjects,
    cvmfsBytes,
    lastError,
  };
}

export async function clearCvmfsDiskCache(repository: string): Promise<void> {
  const cache = await DiskCache.open(repository);
  try {
    await cache.clear();
  } finally {
    cache.close();
  }
}
