import type { Fs, FsAttr } from "unkernel";
import type { WorkspaceMemoryFs } from "../storage/memory-fs.ts";

export interface MountableFs extends Fs {
  blob?(path: string): Promise<Blob>;
  writeFile?(path: string, bytes: Uint8Array): void | Promise<void>;
  isReadOnly?(): boolean;
}

export interface Entry {
  name: string;
  path: string;
  dir: boolean;
  symlink?: boolean;
  size?: number;
  mtimeMs?: number;
  /** A folder from this computer, mounted at the workspace root. */
  mounted?: boolean;
  /** True when the entry resides inside a read-only mounted folder. */
  readOnly?: boolean;
}

const READ = { read: true, write: false, truncate: false, append: false };
const LIST_STAT_CONCURRENCY = 8;

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  if (error instanceof DOMException && error.name === "NotFoundError") return true;
  const msg = error instanceof Error ? error.message : String(error);
  return msg.startsWith("ENOENT:");
}

function assertCleanPath(path: string): void {
  if (path.includes("\0")) {
    throw Object.assign(new Error(`EINVAL: ${path}`), { code: "EINVAL" });
  }
  const segs = path.split("/").filter(Boolean);
  if (segs.some((s) => s === "." || s === "..")) {
    throw Object.assign(new Error(`EINVAL: ${path}`), { code: "EINVAL" });
  }
}

export interface MemoryFilePrecondition {
  existed: boolean;
  type?: string;
  size?: number;
  mtimeMs?: number;
  version?: number;
  ino?: string;
}

function normalizeIno(ino: number | bigint | string | undefined): string | undefined {
  if (typeof ino === "bigint") return ino.toString();
  if (typeof ino === "number" && Number.isFinite(ino)) return String(ino);
  if (typeof ino === "string" && ino.length > 0) return ino;
  return undefined;
}

export type CappedMemoryReadResult =
  | { status: "ok"; bytes: Uint8Array }
  | { status: "mounted"; mountRoot: string }
  | { status: "too-large"; size: number }
  | { status: "missing" };

/**
 * The /data workspace as the page sees it. Mounted folders are read through
 * their own file system, since the workspace only holds their mount points.
 * Paths are relative to /data, without a leading slash.
 */
export class Workspace {
  readonly memory: WorkspaceMemoryFs;
  readonly folders = new Map<string, MountableFs>();

  constructor(memory: WorkspaceMemoryFs) {
    this.memory = memory;
  }

  private source(path: string): [MountableFs | WorkspaceMemoryFs, string] {
    assertCleanPath(path);
    const clean = path.replace(/^\/+/, "");
    const [top, ...rest] = clean.split("/");
    const folder = top ? this.folders.get(top) : undefined;
    return folder ? [folder, `/${rest.join("/")}`] : [this.memory, `/${clean}`];
  }

  /** Returns the top-level mounted host folder name if `path` resides inside one, else undefined. */
  mountedRootFor(path: string): string | undefined {
    const clean = path.replace(/^\/+/, "");
    const top = clean.split("/")[0];
    return top && this.folders.has(top) ? top : undefined;
  }

  /** Returns true when `path` is inside a mounted folder that is currently read-only. */
  isReadOnly(path: string): boolean {
    const clean = path.replace(/^\/+/, "");
    const top = clean.split("/")[0];
    if (!top) return false;
    const folder = this.folders.get(top);
    if (!folder) return false;
    return folder.isReadOnly ? folder.isReadOnly() : !folder.create;
  }

  /**
   * Returns a lazy `Blob` (disk-backed `File` for mounted folders) without copying
   * multi-GB mounted payloads into an ArrayBuffer.
   */
  async blob(path: string): Promise<Blob> {
    const [fs, inner] = this.source(path);
    if (fs !== this.memory && "blob" in fs && fs.blob) {
      return await fs.blob(inner);
    }
    const bytes = await this.read(path);
    return new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer]);
  }

  async list(path: string): Promise<Entry[]> {
    const clean = path.replace(/^\/+|\/+$/g, "");
    const [fs, inner] = this.source(clean);
    const rawEntries = (await fs.readdir(inner)).filter((e) => e.name !== "." && e.name !== "..");
    const results: Entry[] = new Array(rawEntries.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < rawEntries.length) {
        const idx = cursor++;
        const entry = rawEntries[idx];
        const child = clean ? `${clean}/${entry.name}` : entry.name;
        const mounted = !clean && this.folders.has(entry.name);
        const dir = mounted || entry.type === "dir";
        const symlink = !dir && entry.type === "symlink";
        const readOnly = this.isReadOnly(child);
        let size: number | undefined;
        let mtimeMs: number | undefined;
        if (!dir) {
          try {
            const attr = await fs.getattr(`${inner === "/" ? "" : inner}/${entry.name}`);
            size = attr.size;
            mtimeMs = attr.mtimeMs;
          } catch {}
        }
        results[idx] = {
          name: entry.name,
          path: child,
          dir,
          symlink: symlink || undefined,
          size,
          mtimeMs,
          mounted,
          readOnly: readOnly || undefined,
        };
      }
    };
    const concurrency = Math.min(LIST_STAT_CONCURRENCY, Math.max(1, rawEntries.length));
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return results.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  }

  async read(path: string): Promise<Uint8Array> {
    const [fs, inner] = this.source(path);
    const size = (await fs.getattr(inner)).size ?? 0;
    const file = await fs.open(inner, READ);
    try {
      return await file.read(0, size);
    } finally {
      await file.close?.();
    }
  }

  /** Reads a bounded byte range without loading an entire file into memory. */
  async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
    const start = Math.max(0, Math.floor(offset));
    const want = Math.max(0, Math.floor(length));
    if (want === 0) return new Uint8Array(0);
    const [fs, inner] = this.source(path);
    const size = (await fs.getattr(inner)).size ?? 0;
    if (start >= size) return new Uint8Array(0);
    const clamped = Math.min(want, size - start);
    const file = await fs.open(inner, READ);
    try {
      return await file.read(start, clamped);
    } finally {
      await file.close?.();
    }
  }

  async remove(path: string): Promise<void> {
    const clean = path.replace(/^\/+|\/+$/g, "");
    if (this.folders.has(clean)) throw new Error("Mounted folders must be unmounted from Local Folders rather than deleted.");
    const [fs, inner] = this.source(clean);
    if (fs === this.memory) {
      this.memory.rm(inner, { recursive: true });
      return;
    }
    if ((await fs.getattr(inner)).type === "dir") {
      for (const entry of await this.list(clean)) await this.remove(entry.path);
      await fs.remove?.(inner, true);
    } else {
      await fs.remove?.(inner, false);
    }
  }

  private mountedWriteQueue: Promise<void> = Promise.resolve();

  private async withMountedWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mountedWriteQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.mountedWriteQueue = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Creates or replaces a file. Mounted host writes serialize on `mountedWriteQueue`. */
  async write(path: string, bytes: Uint8Array): Promise<void> {
    const [fs, inner] = this.source(path);
    if (fs === this.memory) {
      this.memory.writeFile(inner, bytes);
      return;
    }
    await this.withMountedWriteLock(async () => {
      const [liveFs, liveInner] = this.source(path);
      if (liveFs === this.memory) {
        this.memory.writeFile(liveInner, bytes);
        return;
      }
      if (liveFs.writeFile) {
        await liveFs.writeFile(liveInner, bytes);
        return;
      }
      if (!liveFs.create || ("isReadOnly" in liveFs && liveFs.isReadOnly?.())) {
        throw Object.assign(new Error(`EROFS: /data/${path} is read-only`), { code: "EROFS" });
      }
      const file = await liveFs.create(liveInner, 0o644);
      try {
        if (bytes.length) await file.write?.(0, bytes);
      } finally {
        await file.close?.();
      }
    });
  }

  /**
   * Atomically creates a new file (refusing to overwrite an existing file) and creates any
   * missing parent directories. For in-memory `/data`, uses synchronous `commitStagedMemoryFiles`;
   * for mounted read-write folders, serializes with all `Workspace.write()` calls via
   * `mountedWriteQueue` and checks existence AFTER `mkdir` immediately before writing.
   */
  async writeCreateOnly(path: string, bytes: Uint8Array): Promise<void> {
    const clean = path.replace(/^\/+|\/+$/g, "");
    const [fs] = this.source(clean);
    if (fs === this.memory) {
      this.commitStagedMemoryFiles(
        new Map([[clean, bytes]]),
        new Map([[clean, { existed: false }]]),
      );
      return;
    }
    await this.withMountedWriteLock(async () => {
      const [liveFs, liveInner] = this.source(clean);
      if (liveFs === this.memory) {
        this.commitStagedMemoryFiles(
          new Map([[clean, bytes]]),
          new Map([[clean, { existed: false }]]),
        );
        return;
      }
      if ("isReadOnly" in liveFs && liveFs.isReadOnly?.()) {
        throw Object.assign(new Error(`EROFS: /data/${clean} is read-only`), { code: "EROFS" });
      }
      // Create missing parent directories FIRST so no async mkdir occurs between `exists` and `writeFile`.
      const parentParts = clean.split("/").slice(0, -1);
      let curDir = "";
      for (const part of parentParts) {
        curDir = curDir ? `${curDir}/${part}` : part;
        if (!(await this.exists(curDir))) {
          await this.mkdir(curDir);
        }
      }
      if (await this.exists(clean)) {
        throw Object.assign(
          new Error(`Destination file already exists (refusing to overwrite): /data/${clean}`),
          { code: "EEXIST" },
        );
      }
      if (liveFs.writeFile) {
        await liveFs.writeFile(liveInner, bytes);
        return;
      }
      if (!liveFs.create) {
        throw Object.assign(new Error(`EROFS: /data/${clean} is read-only`), { code: "EROFS" });
      }
      const file = await liveFs.create(liveInner, 0o644);
      try {
        if (bytes.length) await file.write?.(0, bytes);
      } finally {
        await file.close?.();
      }
    });
  }

  /**
   * Synchronously reads a single in-memory file (never touching mounted host folders)
   * with an atomic byte cap so neither concurrent mounts nor file growth can bypass the limit.
   */
  readMemoryFileCapped(path: string, maxBytes: number): CappedMemoryReadResult {
    assertCleanPath(path);
    const clean = path.replace(/^\/+|\/+$/g, "");
    if (!clean) return { status: "missing" };
    const top = clean.split("/")[0];
    if (top && this.folders.has(top)) {
      return { status: "mounted", mountRoot: top };
    }
    const st = this.memory.stat(`/${clean}`);
    if (!st || st.type !== "file") return { status: "missing" };
    const declaredSize = st.size ?? 0;
    if (declaredSize > maxBytes) {
      return { status: "too-large", size: declaredSize };
    }
    const bytes = this.memory.readFile(`/${clean}`);
    if (bytes.byteLength > maxBytes) {
      return { status: "too-large", size: bytes.byteLength };
    }
    return { status: "ok", bytes };
  }

  /**
   * Atomically validates and commits a batch of in-memory file outputs into
   * `this.memory` (never touching mounted host folders). Rejects BEFORE any
   * mutation if any destination is invalid, targets a mounted host folder,
   * collides with an existing directory (`EISDIR`), traverses a non-directory
   * ancestor (`ENOTDIR`), conflicts with another path in the same batch, or
   * violates an optional preview-time `MemoryFilePrecondition`.
   */
  commitStagedMemoryFiles(
    files: ReadonlyMap<string, Uint8Array>,
    preconditions?: ReadonlyMap<string, MemoryFilePrecondition>,
  ): string[] {
    const normalized = new Map<string, { segs: string[]; bytes: Uint8Array }>();
    for (const [rawPath, bytes] of files) {
      const clean = rawPath.replace(/^\/+|\/+$/g, "");
      if (!clean) throw new Error("Batch output path cannot be empty.");
      const segs = clean.split("/");
      if (segs.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("\0"))) {
        throw new Error(`Invalid batch output path "${rawPath}".`);
      }
      if (this.folders.has(segs[0])) {
        throw new Error(`Refusing to write batch output into mounted host folder "${segs[0]}".`);
      }
      normalized.set(clean, { segs, bytes });
    }
    // Preflight the entire destination tree AND optional preconditions BEFORE mutating any file or directory.
    for (const [clean, { segs }] of normalized) {
      for (let i = 1; i < segs.length; i++) {
        const ancestor = segs.slice(0, i).join("/");
        if (normalized.has(ancestor)) {
          throw new Error(`ENOTDIR: batch output "${clean}" conflicts with file output "${ancestor}".`);
        }
        const st = this.memory.stat(`/${ancestor}`);
        if (st && st.type !== "dir") {
          throw new Error(`ENOTDIR: ancestor "/data/${ancestor}" is not a directory.`);
        }
      }
      const existing = this.memory.stat(`/${clean}`);
      if (existing && existing.type === "dir") {
        throw new Error(`EISDIR: destination "/data/${clean}" is an existing directory.`);
      }
      const pre = preconditions?.get(clean);
      if (pre) {
        if (!pre.existed) {
          if (existing) {
            throw new Error(
              `Workspace state changed for "/data/${clean}" since preview (file created); aborting import before writing.`,
            );
          }
        } else {
          if (!existing) {
            throw new Error(
              `Workspace state changed for "/data/${clean}" since preview (file deleted); aborting import before writing.`,
            );
          }
          if (
            (pre.type !== undefined && existing.type !== pre.type) ||
            (pre.size !== undefined && (existing.size ?? 0) !== pre.size) ||
            (pre.mtimeMs !== undefined && existing.mtimeMs !== pre.mtimeMs) ||
            (pre.version !== undefined && existing.version !== pre.version) ||
            (pre.ino !== undefined && normalizeIno(existing.ino) !== pre.ino)
          ) {
            throw new Error(
              `Destination "/data/${clean}" was modified after preview; aborting import before writing.`,
            );
          }
        }
      }
    }
    const committed: string[] = [];
    for (const [clean, { segs, bytes }] of normalized) {
      if (segs.length > 1) {
        this.memory.mkdirp(`/${segs.slice(0, -1).join("/")}`);
      }
      this.memory.writeFile(`/${clean}`, bytes);
      committed.push(clean);
    }
    return committed;
  }

  /**
   * Atomically allocates a fresh collision-free subdirectory under `parentDir` in
   * `this.memory` (never touching mounted host folders) and writes all files synchronously
   * with zero async yields, so concurrent exports can never collide or overwrite each other.
   */
  commitUniqueMemoryBundleDir(
    parentDir: string,
    folderSlug: string,
    files: ReadonlyMap<string, Uint8Array>,
  ): { dirPath: string; fileCount: number } {
    const cleanParent = parentDir.replace(/^\/+|\/+$/g, "");
    const cleanSlug = folderSlug.replace(/^\/+|\/+$/g, "");
    if (!cleanParent || !cleanSlug) {
      throw new Error("Bundle parent directory and folder slug must be non-empty.");
    }
    const parentSegs = cleanParent.split("/");
    if (parentSegs.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("\0"))) {
      throw new Error(`Invalid bundle parent directory "${parentDir}".`);
    }
    if (cleanSlug.includes("/") || cleanSlug === "." || cleanSlug === ".." || cleanSlug.includes("\0")) {
      throw new Error(`Invalid bundle folder slug "${folderSlug}".`);
    }
    if (this.folders.has(parentSegs[0])) {
      throw new Error(`Refusing to write bundle into mounted host folder "${parentSegs[0]}".`);
    }
    for (let i = 1; i <= parentSegs.length; i++) {
      const ancestor = parentSegs.slice(0, i).join("/");
      const st = this.memory.stat(`/${ancestor}`);
      if (st && st.type !== "dir") {
        throw new Error(`ENOTDIR: "/data/${ancestor}" exists and is not a directory.`);
      }
    }
    const validatedFiles = new Map<string, Uint8Array>();
    for (const [name, bytes] of files) {
      if (!name || name.includes("/") || name === "." || name === ".." || name.includes("\0")) {
        throw new Error(`Invalid bundle filename "${name}".`);
      }
      validatedFiles.set(name, bytes);
    }
    this.memory.mkdirp(`/${cleanParent}`);
    let dirPath = "";
    for (let idx = 0; ; idx++) {
      const candidate = `${cleanParent}/${cleanSlug}${idx ? `-${idx}` : ""}`;
      if (!this.memory.exists(`/${candidate}`)) {
        dirPath = candidate;
        break;
      }
    }
    this.memory.mkdirp(`/${dirPath}`);
    for (const [name, bytes] of validatedFiles) {
      this.memory.writeFile(`/${dirPath}/${name}`, bytes);
    }
    return { dirPath, fileCount: validatedFiles.size };
  }

  /**
   * Writes a file strictly inside an in-memory reserved top-level namespace (never routing
   * into a mounted host folder, even if a folder of that name is mounted).
   */
  writeMemoryOnlyFile(relPath: string, bytes: Uint8Array): void {
    const clean = relPath.replace(/^\/+|\/+$/g, "");
    const segs = clean.split("/");
    if (!clean || segs.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("\0"))) {
      throw new Error(`Invalid memory-only path "${relPath}".`);
    }
    if (this.folders.has(segs[0])) {
      throw new Error(`Refusing to write sidecar into mounted host folder "${segs[0]}".`);
    }
    if (segs.length > 1) {
      for (let i = 1; i < segs.length; i++) {
        const ancestor = segs.slice(0, i).join("/");
        const st = this.memory.stat(`/${ancestor}`);
        if (st && st.type !== "dir") {
          throw new Error(`ENOTDIR: "/data/${ancestor}" is not a directory.`);
        }
      }
      this.memory.mkdirp(`/${segs.slice(0, -1).join("/")}`);
    }
    const existing = this.memory.stat(`/${clean}`);
    if (existing && existing.type === "dir") {
      throw new Error(`EISDIR: "/data/${clean}" is a directory.`);
    }
    this.memory.writeFile(`/${clean}`, bytes);
  }

  /**
   * Removes a file strictly inside `this.memory` (never touching mounted host folders).
   */
  removeMemoryOnlyFile(relPath: string): void {
    const clean = relPath.replace(/^\/+|\/+$/g, "");
    const segs = clean.split("/");
    if (!clean || segs.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("\0"))) {
      throw new Error(`Invalid memory-only path "${relPath}".`);
    }
    if (this.folders.has(segs[0])) {
      throw new Error(`Refusing to remove sidecar in mounted host folder "${segs[0]}".`);
    }
    const existing = this.memory.stat(`/${clean}`);
    if (!existing) return;
    if (existing.type === "dir") {
      throw new Error(`EISDIR: refusing to remove directory "/data/${clean}".`);
    }
    this.memory.rm(`/${clean}`, { force: true });
  }

  async rename(from: string, to: string): Promise<void> {
    if (this.folders.has(from)) throw new Error("Mounted folders cannot be renamed");
    const [source, inner] = this.source(from);
    const [target, innerTarget] = this.source(to);
    if (source !== target) throw new Error("Cannot move directly between a mounted folder and /data; copy and delete instead");
    if (source === this.memory) {
      // Synchronous check + move (no await in between) so concurrent renames cannot overwrite.
      if (this.memory.exists(innerTarget)) throw new Error(`/data/${to} already exists`);
      this.memory.move(inner, innerTarget);
      return;
    }
    await this.withMountedWriteLock(async () => {
      // Mounted folders may be case-insensitive (macOS/Windows):
      // - For non-case-only renames, reject if the destination exists (even differing in case).
      // - For case-only renames, reject if an exact-case entry already exists.
      const [liveSource, liveInner] = this.source(from);
      const [liveTarget, liveInnerTarget] = this.source(to);
      if (liveSource !== liveTarget) {
        throw new Error("Cannot move directly between a mounted folder and /data; copy and delete instead");
      }
      if (liveSource === this.memory) {
        if (this.memory.exists(liveInnerTarget)) throw new Error(`/data/${to} already exists`);
        this.memory.move(liveInner, liveInnerTarget);
        return;
      }
      const caseOnly = from !== to && from.toLowerCase() === to.toLowerCase();
      if (!caseOnly && await this.exists(to)) {
        throw new Error(`/data/${to} already exists`);
      }
      const slash = liveInnerTarget.lastIndexOf("/");
      const targetDir = slash > 0 ? liveInnerTarget.slice(0, slash) : "/";
      const targetName = liveInnerTarget.slice(slash + 1);
      const entries = await Promise.resolve().then(() => liveSource.readdir(targetDir)).catch(() => []);
      if (entries.some((entry) => entry.name === targetName)) {
        throw new Error(`/data/${to} already exists`);
      }
      if (liveSource.rename) await liveSource.rename(liveInner, liveInnerTarget);
      else throw new Error("This folder cannot rename files");
    });
  }

  /** `name` in `dir`, or with -1, -2… before the extension if that exists. */
  async unique(dir: string, name: string): Promise<string> {
    const dot = name.indexOf(".");
    const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let i = 0; ; i++) {
      const candidate = `${dir ? `${dir}/` : ""}${stem}${i ? `-${i}` : ""}${extension}`;
      if (!await this.exists(candidate)) return candidate;
    }
  }

  async stat(path: string): Promise<FsAttr> {
    const [fs, inner] = this.source(path);
    return await fs.getattr(inner);
  }

  async exists(path: string): Promise<boolean> {
    const [fs, inner] = this.source(path);
    try {
      await fs.getattr(inner);
      return true;
    } catch (error) {
      // Only confirmed absence (ENOENT / NotFoundError) means the path is free.
      // Permission, stale-handle, or I/O failures must propagate so callers never treat
      // an inaccessible path as an unused destination.
      if (isNotFoundError(error)) return false;
      throw error;
    }
  }

  async mkdir(path: string): Promise<void> {
    const [fs, inner] = this.source(path);
    if (fs === this.memory) this.memory.mkdirp(inner);
    else await fs.mkdir?.(inner, 0o755);
  }

  /** Files under `path` (a few levels deep) whose names match `pattern`. */
  async find(pattern: RegExp, path = "", depth = 0, found: string[] = []): Promise<string[]> {
    for (const entry of await this.list(path).catch(() => [])) {
      if (entry.dir && depth < 3) await this.find(pattern, entry.path, depth + 1, found);
      else if (!entry.dir && pattern.test(entry.name)) found.push(entry.path);
    }
    return found;
  }
}

export function formatSize(bytes: number | undefined): string {
  if (bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
