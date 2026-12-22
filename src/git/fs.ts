import { Buffer } from "buffer";
import type { Workspace } from "../app/files.ts";

function posixError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: ${message}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

/** Normalizes a git fs path (rooted at `/` = `/data`) to a Workspace relative path (`""` for root). */
export function toWorkspacePath(filepath: string): string {
  const parts: string[] = [];
  for (const part of filepath.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function parentDir(wsPath: string): string {
  const slash = wsPath.lastIndexOf("/");
  return slash >= 0 ? wsPath.slice(0, slash) : "";
}

interface StatLike {
  type: "file" | "dir" | "symlink";
  mode: number;
  size: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  uid: number;
  gid: number;
  dev: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

function makeStat(type: "file" | "dir" | "symlink", size: number, mtimeMs: number, mode?: number): StatLike {
  const resolvedMode = mode ?? (type === "dir" ? 0o040755 : type === "symlink" ? 0o120777 : 0o100644);
  return {
    type,
    mode: resolvedMode,
    size,
    ino: 0,
    mtimeMs,
    ctimeMs: mtimeMs,
    uid: 0,
    gid: 0,
    dev: 1,
    isFile: () => type === "file",
    isDirectory: () => type === "dir",
    isSymbolicLink: () => type === "symlink",
  };
}

/**
 * Adapts Neurodesk's `Workspace` (in-memory `/data` + mounted local folders)
 * to `isomorphic-git`'s promise-based filesystem client interface.
 */
export function createGitFs(workspace: Workspace) {
  const isMounted = (wsPath: string): boolean => {
    const top = wsPath.split("/")[0];
    return Boolean(top && workspace.folders.has(top));
  };

  const statImpl = async (filepath: string): Promise<StatLike> => {
    const wsPath = toWorkspacePath(filepath);
    if (!wsPath) {
      return makeStat("dir", 0, Date.now());
    }
    try {
      const attr = await workspace.stat(wsPath);
      const isDir = attr.type === "dir" || workspace.folders.has(wsPath);
      const type = isDir ? "dir" : attr.type === "symlink" ? "symlink" : "file";
      return makeStat(type, attr.size ?? 0, attr.mtimeMs ?? Date.now(), attr.mode);
    } catch {
      throw posixError("ENOENT", `no such file or directory, stat '${filepath}'`);
    }
  };

  const promises = {
    async readFile(
      filepath: string,
      options?: string | { encoding?: string },
    ): Promise<Uint8Array | string> {
      const wsPath = toWorkspacePath(filepath);
      if (!wsPath) throw posixError("EISDIR", `illegal operation on a directory, read '${filepath}'`);
      let st: StatLike;
      try {
        st = await statImpl(filepath);
      } catch {
        throw posixError("ENOENT", `no such file or directory, open '${filepath}'`);
      }
      if (st.isDirectory()) throw posixError("EISDIR", `illegal operation on a directory, read '${filepath}'`);
      const bytes = await workspace.read(wsPath);
      const encoding = typeof options === "string" ? options : options?.encoding;
      if (encoding === "utf8" || encoding === "utf-8") {
        return new TextDecoder().decode(bytes);
      }
      return Buffer.from(bytes);
    },

    async writeFile(
      filepath: string,
      data: Uint8Array | string,
      _options?: string | { encoding?: string; mode?: number },
    ): Promise<void> {
      const wsPath = toWorkspacePath(filepath);
      if (!wsPath) throw posixError("EISDIR", `illegal operation on a directory, open '${filepath}'`);
      const parent = parentDir(wsPath);
      if (parent && !(await workspace.exists(parent))) {
        throw posixError("ENOENT", `no such file or directory, open '${filepath}'`);
      }
      const bytes = typeof data === "string"
        ? new TextEncoder().encode(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      await workspace.write(wsPath, bytes);
    },

    async unlink(filepath: string): Promise<void> {
      const wsPath = toWorkspacePath(filepath);
      if (!wsPath) throw posixError("EISDIR", `illegal operation on a directory, unlink '${filepath}'`);
      const st = await statImpl(filepath);
      if (st.isDirectory()) throw posixError("EISDIR", `illegal operation on a directory, unlink '${filepath}'`);
      await workspace.remove(wsPath);
    },

    async readdir(filepath: string): Promise<string[]> {
      const wsPath = toWorkspacePath(filepath);
      const st = await statImpl(filepath);
      if (!st.isDirectory()) throw posixError("ENOTDIR", `not a directory, scandir '${filepath}'`);
      const entries = await workspace.list(wsPath);
      return entries.map((e) => e.name);
    },

    async mkdir(filepath: string, _options?: number | { mode?: number; recursive?: boolean }): Promise<void> {
      const wsPath = toWorkspacePath(filepath);
      if (!wsPath) throw posixError("EEXIST", `file already exists, mkdir '${filepath}'`);
      if (await workspace.exists(wsPath)) {
        throw posixError("EEXIST", `file already exists, mkdir '${filepath}'`);
      }
      const parent = parentDir(wsPath);
      if (parent && !(await workspace.exists(parent))) {
        throw posixError("ENOENT", `no such file or directory, mkdir '${filepath}'`);
      }
      await workspace.mkdir(wsPath);
    },

    async rmdir(filepath: string): Promise<void> {
      const wsPath = toWorkspacePath(filepath);
      if (!wsPath) throw posixError("EBUSY", `cannot remove root directory '${filepath}'`);
      const st = await statImpl(filepath);
      if (!st.isDirectory()) throw posixError("ENOTDIR", `not a directory, rmdir '${filepath}'`);
      const entries = await workspace.list(wsPath);
      if (entries.length > 0) throw posixError("ENOTEMPTY", `directory not empty, rmdir '${filepath}'`);
      await workspace.remove(wsPath);
    },

    stat: statImpl,
    lstat: statImpl,

    async readlink(filepath: string): Promise<Buffer> {
      const wsPath = toWorkspacePath(filepath);
      if (!wsPath) throw posixError("EINVAL", `invalid argument, readlink '${filepath}'`);
      if (!isMounted(wsPath)) {
        try {
          const target = workspace.memory.readlink(`/${wsPath}`);
          return Buffer.from(target, "utf8");
        } catch {
          throw posixError("ENOENT", `no such file or directory, readlink '${filepath}'`);
        }
      }
      throw posixError("EINVAL", `not a symbolic link, readlink '${filepath}'`);
    },

    async symlink(target: string, filepath: string): Promise<void> {
      const wsPath = toWorkspacePath(filepath);
      if (!wsPath) throw posixError("EISDIR", `illegal operation on a directory, symlink '${filepath}'`);
      const parent = parentDir(wsPath);
      if (parent && !(await workspace.exists(parent))) {
        throw posixError("ENOENT", `no such file or directory, symlink '${filepath}'`);
      }
      if (!isMounted(wsPath)) {
        workspace.memory.writeLink(`/${wsPath}`, target);
        return;
      }
      // Mounted local folders cannot create OS symlinks via File System Access API;
      // fall back to Git's core.symlinks=false representation (plain file with target text).
      await workspace.write(wsPath, new TextEncoder().encode(target));
    },

    async chmod(_filepath: string, _mode: number): Promise<void> {
      // No-op: browser workspace uses core.filemode = false.
    },
  };

  return { promises };
}
