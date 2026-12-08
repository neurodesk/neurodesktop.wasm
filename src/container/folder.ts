import type { Fs, FsAttr, FsDirEntry, FsFile, FsOpenFlags, FsSetAttr } from "unkernel";

const MAX_READ_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB per physical slice to avoid huge single-call allocations

function fsError(code: string, path: string, detail?: string) {
  return Object.assign(new Error(detail ? `${code}: ${path} (${detail})` : `${code}: ${path}`), { code });
}

function translate(error: unknown, path: string): never {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    throw error;
  }
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotFoundError") throw fsError("ENOENT", path);
  if (name === "TypeMismatchError") throw fsError("ENOTDIR", path);
  if (name === "InvalidModificationError") throw fsError("ENOTEMPTY", path);
  if (name === "NotAllowedError" || name === "SecurityError") throw fsError("EACCES", path);
  if (name === "NotReadableError") {
    throw fsError("EIO", path, "file changed on disk or permission expired; refresh or remount the folder");
  }
  throw error;
}

function parts(path: string): string[] {
  if (path.includes("\0")) throw fsError("EINVAL", path);
  const names = path.split("/").filter(Boolean);
  if (names.some((name) => name === "." || name === ".." || name.includes("\0"))) {
    throw fsError("EINVAL", path);
  }
  return names;
}

function validateRange(offset: number, length: number, path: string): [number, number] {
  if (!Number.isFinite(offset) || !Number.isFinite(length) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) {
    throw fsError("EINVAL", path, "offset and length must be finite safe integers");
  }
  if (offset < 0 || length < 0) {
    throw fsError("EINVAL", path, "offset and length must be non-negative");
  }
  if (!Number.isSafeInteger(offset + length)) {
    throw fsError("EINVAL", path, "range end exceeds safe integer limit");
  }
  return [offset, length];
}

async function readBlobRange(blob: Blob, offset: number, length: number): Promise<Uint8Array> {
  if (length === 0 || offset >= blob.size) return new Uint8Array(0);
  const clamped = Math.min(length, blob.size - offset);
  if (clamped <= MAX_READ_CHUNK_BYTES) {
    return new Uint8Array(await blob.slice(offset, offset + clamped).arrayBuffer());
  }
  const out = new Uint8Array(clamped);
  let written = 0;
  while (written < clamped) {
    const chunkLen = Math.min(MAX_READ_CHUNK_BYTES, clamped - written);
    const slice = new Uint8Array(await blob.slice(offset + written, offset + written + chunkLen).arrayBuffer());
    if (slice.byteLength === 0) return out.subarray(0, written);
    out.set(slice, written);
    written += slice.byteLength;
    if (slice.byteLength < chunkLen) return out.subarray(0, written);
  }
  return out;
}

export interface FolderFsOptions {
  /** When true (default for safe browsing), all mutating operations throw EROFS. */
  readOnly?: boolean;
}

/**
 * A local folder the user picked (File System Access API), as an unkernel
 * file system. Reads are lazy/bounded via `File.slice()`. When `readOnly` is
 * true, every mutating operation is rejected with `EROFS` at the Fs boundary.
 */
export class FolderFs implements Fs {
  readonly rootHandle: FileSystemDirectoryHandle;
  private _readOnly: boolean;

  constructor(root: FileSystemDirectoryHandle, options?: FolderFsOptions) {
    this.rootHandle = root;
    this._readOnly = Boolean(options?.readOnly);
  }

  get readOnly(): boolean {
    return this._readOnly;
  }

  isReadOnly(): boolean {
    return this._readOnly;
  }

  setReadOnly(value: boolean): void {
    this._readOnly = value;
  }

  private assertWritable(path: string): void {
    if (this._readOnly) {
      throw fsError("EROFS", path, "mounted local folder is read-only");
    }
  }

  private async dir(names: string[], path: string): Promise<FileSystemDirectoryHandle> {
    let dir = this.rootHandle;
    try {
      for (const name of names) dir = await dir.getDirectoryHandle(name);
    } catch (error) {
      translate(error, path);
    }
    return dir;
  }

  private async parent(path: string): Promise<[FileSystemDirectoryHandle, string]> {
    const names = parts(path);
    const name = names.pop();
    if (!name) throw fsError("EINVAL", path);
    return [await this.dir(names, path), name];
  }

  private async handle(path: string): Promise<FileSystemHandle> {
    const names = parts(path);
    if (!names.length) return this.rootHandle;
    const [dir, name] = await this.parent(path);
    try {
      return await dir.getFileHandle(name);
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "TypeMismatchError") translate(error, path);
    }
    try {
      return await dir.getDirectoryHandle(name);
    } catch (error) {
      translate(error, path);
    }
  }

  /** Returns the underlying disk-backed `File` (lazy Blob) without materializing bytes in RAM. */
  async blob(path: string): Promise<File> {
    const handle = await this.handle(path);
    if (handle.kind === "directory") throw fsError("EISDIR", path);
    try {
      return await (handle as FileSystemFileHandle).getFile();
    } catch (error) {
      translate(error, path);
    }
  }

  async getattr(path: string): Promise<FsAttr> {
    const handle = await this.handle(path);
    if (handle.kind === "directory") {
      return { type: "dir", mode: this._readOnly ? 0o555 : 0o755 };
    }
    try {
      const file = await (handle as FileSystemFileHandle).getFile();
      return { type: "file", mode: this._readOnly ? 0o444 : 0o644, size: file.size, mtimeMs: file.lastModified };
    } catch (error) {
      translate(error, path);
    }
  }

  async readdir(path: string): Promise<FsDirEntry[]> {
    const dir = await this.dir(parts(path), path);
    const entries: FsDirEntry[] = [];
    try {
      for await (const handle of dir.values()) {
        entries.push({ name: handle.name, type: handle.kind === "directory" ? "dir" : "file" });
      }
    } catch (error) {
      translate(error, path);
    }
    return entries;
  }

  private async file(handle: FileSystemFileHandle, path: string, flags: FsOpenFlags): Promise<FsFile> {
    const wantsWrite = Boolean(flags.write || flags.append || flags.truncate);
    if (wantsWrite) this.assertWritable(path);
    if (flags.truncate) {
      try {
        await (await handle.createWritable({ keepExistingData: false })).close();
      } catch (error) {
        translate(error, path);
      }
    }
    let writable: FileSystemWritableFileStream | undefined;
    let snapshot: File;
    try {
      snapshot = await handle.getFile();
    } catch (error) {
      translate(error, path);
    }
    let size = snapshot.size;
    const flush = async () => {
      const stream = writable;
      writable = undefined;
      if (stream) {
        try {
          await stream.close();
          snapshot = await handle.getFile();
          size = snapshot.size;
        } catch (error) {
          translate(error, path);
        }
      }
    };
    return {
      read: async (offset, length) => {
        const [start, want] = validateRange(offset, length, path);
        await flush();
        try {
          const current = await handle.getFile();
          return await readBlobRange(current, start, want);
        } catch (error) {
          translate(error, path);
        }
      },
      write: flags.write || flags.append ? async (offset, data) => {
        this.assertWritable(path);
        const [start] = validateRange(offset, data.length, path);
        try {
          writable ??= await handle.createWritable({ keepExistingData: true });
          const pos = flags.append ? size : start;
          await writable.write({ type: "write", position: pos, data: data.slice() });
          size = Math.max(size, pos + data.length);
          return data.length;
        } catch (error) {
          translate(error, path);
        }
      } : undefined,
      getattr: async () => {
        if (writable) return { type: "file", mode: this._readOnly ? 0o444 : 0o644, size };
        try {
          const current = await handle.getFile();
          return { type: "file", mode: this._readOnly ? 0o444 : 0o644, size: current.size, mtimeMs: current.lastModified };
        } catch (error) {
          translate(error, path);
        }
      },
      setattr: (attr) => this.resize(handle, attr, path),
      fsync: flush,
      close: flush,
    };
  }

  private async resize(handle: FileSystemFileHandle, attr: FsSetAttr, path: string): Promise<void> {
    this.assertWritable(path);
    if (attr.size === undefined) return;
    let stream: FileSystemWritableFileStream | undefined;
    try {
      stream = await handle.createWritable({ keepExistingData: true });
      await stream.truncate(attr.size);
      await stream.close();
      stream = undefined;
    } catch (error) {
      if (stream) await stream.abort().catch(() => {});
      translate(error, path);
    }
  }

  async open(path: string, flags: FsOpenFlags): Promise<FsFile> {
    if (flags.write || flags.append || flags.truncate) this.assertWritable(path);
    const handle = await this.handle(path);
    if (handle.kind === "directory") throw fsError("EISDIR", path);
    return this.file(handle as FileSystemFileHandle, path, flags);
  }

  async create(path: string, _mode: number): Promise<FsFile> {
    this.assertWritable(path);
    const [dir, name] = await this.parent(path);
    try {
      const handle = await dir.getFileHandle(name, { create: true });
      return this.file(handle, path, { read: true, write: true, truncate: true, append: false });
    } catch (error) {
      translate(error, path);
    }
  }

  /**
   * Replaces a file through a single writable stream so a failed write aborts
   * its swap file and leaves the existing file on disk intact.
   */
  async writeFile(path: string, bytes: Uint8Array): Promise<void> {
    this.assertWritable(path);
    const [dir, name] = await this.parent(path);
    let stream: FileSystemWritableFileStream | undefined;
    try {
      const handle = await dir.getFileHandle(name, { create: true });
      stream = await handle.createWritable({ keepExistingData: false });
      if (bytes.length) await stream.write(bytes.slice());
      await stream.close();
      stream = undefined;
    } catch (error) {
      if (stream) await stream.abort().catch(() => {});
      translate(error, path);
    }
  }

  async mkdir(path: string, _mode: number): Promise<void> {
    this.assertWritable(path);
    const [dir, name] = await this.parent(path);
    try {
      await dir.getDirectoryHandle(name, { create: true });
    } catch (error) {
      translate(error, path);
    }
  }

  async remove(path: string, _dir: boolean): Promise<void> {
    this.assertWritable(path);
    const [dir, name] = await this.parent(path);
    try {
      await dir.removeEntry(name);
    } catch (error) {
      translate(error, path);
    }
  }

  async rename(from: string, to: string): Promise<void> {
    this.assertWritable(from);
    this.assertWritable(to);
    // Validate both endpoints before any lookup.
    parts(from);
    parts(to);
    const handle = await this.handle(from) as FileSystemHandle & {
      move?: (parent: FileSystemDirectoryHandle, name: string) => Promise<void>;
    };
    const [dir, name] = await this.parent(to);
    if (!handle.move) {
      // Refuse case-only renames in the copy+remove fallback: on case-insensitive
      // disks (macOS/Windows) writing the target and removing the source deletes the file.
      if (from.toLowerCase() === to.toLowerCase()) throw fsError("EXDEV", from);
      // Refuse overwriting any existing destination (including case-insensitive matches).
      try {
        await this.handle(to);
        throw fsError("EEXIST", to);
      } catch (error) {
        if ((error as { code?: string })?.code !== "ENOENT") throw error;
      }
      const [fromDir, fromName] = await this.parent(from);
      if (handle.kind === "file") {
        let written = false;
        try {
          const bytes = new Uint8Array(await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer());
          await this.writeFile(to, bytes);
          written = true;
          await fromDir.removeEntry(fromName);
          return;
        } catch (error) {
          if (written) await dir.removeEntry(name).catch(() => {});
          translate(error, to);
        }
      }
      if (handle.kind === "directory") {
        let empty = true;
        for await (const _entry of (handle as FileSystemDirectoryHandle).values()) {
          empty = false;
          break;
        }
        if (empty) {
          let created = false;
          try {
            await dir.getDirectoryHandle(name, { create: true });
            created = true;
            await fromDir.removeEntry(fromName);
            return;
          } catch (error) {
            if (created) await dir.removeEntry(name).catch(() => {});
            translate(error, to);
          }
        }
      }
      throw fsError("EXDEV", from);
    }
    try {
      await handle.move(dir, name);
    } catch (error) {
      translate(error, from);
    }
  }

  async setattr(path: string, attr: FsSetAttr): Promise<void> {
    this.assertWritable(path);
    const handle = await this.handle(path);
    if (handle.kind === "file") await this.resize(handle as FileSystemFileHandle, attr, path);
  }
}
