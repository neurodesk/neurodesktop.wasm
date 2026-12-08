import type { Workspace } from "../app/files.ts";

const PERSIST_KEY = "neurodesk.persistData";
const LEGACY_PERSIST_KEY = "neurodesk.jupyter.persistData";
const CONTAINER_SOURCE_KEY = "neurodesk.containerSource";
export const OPFS_CONTAINER = "neurodesk-opfs";
export const LEGACY_OPFS_DIR = "neurodesk-data";
const ACTIVE_POINTER_FILE = "active.txt";
export const FILES_SUBDIR = "files";
const META_FILE = "meta.json";
const LEGACY_SYMLINKS_FILE = ".neurodesk-symlinks.json";
export const SLOTS = ["slot-a", "slot-b"] as const;
export type SlotName = (typeof SLOTS)[number];

export type OpfsState = "disabled" | "writing" | "readonly" | "error";
export type ContainerSourceMode = "cvmfs" | "auto";

export interface SlotMetaV2 {
  version: 2;
  revision: string;
  symlinks: Record<string, string>;
}

export interface ActivePointer {
  version: 1 | 2;
  slot: SlotName;
}

export interface ResolvedSlot {
  layout: "v2" | "v1" | "legacy";
  slot?: SlotName;
  slotDir: FileSystemDirectoryHandle;
  filesDir?: FileSystemDirectoryHandle;
  revision: string;
  symlinks: Record<string, string>;
}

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

export function newRevision(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isNotFoundError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "NotFoundError";
}

export function normalizeRel(raw: string): string {
  return raw.replace(/^\/+|\/+$/g, "");
}

export function isMountedTopLevel(workspace: Workspace, relPath: string): boolean {
  const top = relPath.split("/")[0];
  return Boolean(top && workspace.folders.has(top));
}

export async function getContainerDir(create: boolean): Promise<FileSystemDirectoryHandle | undefined> {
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
export async function readActivePointer(container: FileSystemDirectoryHandle): Promise<ActivePointer | undefined> {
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

export async function writeActivePointerV2(container: FileSystemDirectoryHandle, slot: SlotName): Promise<void> {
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

export async function readMetaV2(slotDir: FileSystemDirectoryHandle): Promise<SlotMetaV2> {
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

export async function writeMetaV2(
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
export async function resolveExistingSlot(): Promise<ResolvedSlot | undefined> {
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
export async function ensureActiveV2Slot(): Promise<{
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

export async function getDirHandle(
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

export async function writeOpfsFile(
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

export async function removeOpfsEntry(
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

export async function copyOpfsTopLevelEntry(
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

export async function walkOpfsDir(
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

export async function restoreSlotIntoWorkspace(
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
