import type { Fs, FsAttr, FsDirEntry, FsFile, FsOpenFlags, FsSetAttr } from "unkernel";

function fsError(code: string, path: string) {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

function translate(error: unknown, path: string): never {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotFoundError") throw fsError("ENOENT", path);
  if (name === "TypeMismatchError") throw fsError("ENOTDIR", path);
  if (name === "InvalidModificationError") throw fsError("ENOTEMPTY", path);
  if (name === "NotAllowedError" || name === "SecurityError") throw fsError("EACCES", path);
  throw error;
}

function parts(path: string): string[] {
  const names = path.split("/").filter(Boolean);
  if (names.some((name) => name === "." || name === "..")) throw fsError("EINVAL", path);
  return names;
}

/**
 * A local folder the user picked (File System Access API), as an unkernel
 * file system. Writes are buffered by the browser and land on disk when the
 * guest closes or syncs the file.
 */
export class FolderFs implements Fs {
  private readonly root: FileSystemDirectoryHandle;

  constructor(root: FileSystemDirectoryHandle) {
    this.root = root;
  }

  private async dir(names: string[], path: string): Promise<FileSystemDirectoryHandle> {
    let dir = this.root;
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
    if (!names.length) return this.root;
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

  async getattr(path: string): Promise<FsAttr> {
    const handle = await this.handle(path);
    if (handle.kind === "directory") return { type: "dir", mode: 0o755 };
    const file = await (handle as FileSystemFileHandle).getFile();
    return { type: "file", mode: 0o644, size: file.size, mtimeMs: file.lastModified };
  }

  async readdir(path: string): Promise<FsDirEntry[]> {
    const dir = await this.dir(parts(path), path);
    const entries: FsDirEntry[] = [];
    for await (const handle of dir.values()) {
      entries.push({ name: handle.name, type: handle.kind === "directory" ? "dir" : "file" });
    }
    return entries;
  }

  private async file(handle: FileSystemFileHandle, path: string, flags: FsOpenFlags): Promise<FsFile> {
    if (flags.truncate) await (await handle.createWritable({ keepExistingData: false })).close();
    let writable: FileSystemWritableFileStream | undefined;
    let size = (await handle.getFile()).size;
    const flush = async () => {
      const stream = writable;
      writable = undefined;
      await stream?.close();
    };
    return {
      read: async (offset, length) => {
        await flush();
        return new Uint8Array(await (await handle.getFile()).slice(offset, offset + length).arrayBuffer());
      },
      write: flags.write || flags.append ? async (offset, data) => {
        writable ??= await handle.createWritable({ keepExistingData: true });
        await writable.write({ type: "write", position: offset, data: data.slice() });
        size = Math.max(size, offset + data.length);
        return data.length;
      } : undefined,
      getattr: async () => {
        if (writable) return { type: "file", mode: 0o644, size };
        const file = await handle.getFile();
        return { type: "file", mode: 0o644, size: file.size, mtimeMs: file.lastModified };
      },
      setattr: (attr) => this.resize(handle, attr, path),
      fsync: flush,
      close: flush,
    };
  }

  private async resize(handle: FileSystemFileHandle, attr: FsSetAttr, path: string): Promise<void> {
    if (attr.size === undefined) return;
    try {
      const stream = await handle.createWritable({ keepExistingData: true });
      await stream.truncate(attr.size);
      await stream.close();
    } catch (error) {
      translate(error, path);
    }
  }

  async open(path: string, flags: FsOpenFlags): Promise<FsFile> {
    const handle = await this.handle(path);
    if (handle.kind === "directory") throw fsError("EISDIR", path);
    return this.file(handle as FileSystemFileHandle, path, flags);
  }

  async create(path: string, _mode: number): Promise<FsFile> {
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
    const [dir, name] = await this.parent(path);
    try {
      await dir.getDirectoryHandle(name, { create: true });
    } catch (error) {
      translate(error, path);
    }
  }

  async remove(path: string, _dir: boolean): Promise<void> {
    const [dir, name] = await this.parent(path);
    try {
      await dir.removeEntry(name);
    } catch (error) {
      translate(error, path);
    }
  }

  async rename(from: string, to: string): Promise<void> {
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
      // Browsers without FileSystemHandle.move can still safely rename ordinary files
      // and empty directories (the latter is used by JupyterLite DriveFS mkdir).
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
    const handle = await this.handle(path);
    if (handle.kind === "file") await this.resize(handle as FileSystemFileHandle, attr, path);
  }
}
