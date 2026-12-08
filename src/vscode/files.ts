import { Emitter, Event } from "@codingame/monaco-vscode-api/vscode/vs/base/common/event";
import type { IDisposable } from "@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  FileChangeType, FilePermission, FileSystemProviderCapabilities, FileSystemProviderError, FileSystemProviderErrorCode, FileType,
  type IFileChange, type IFileDeleteOptions, type IFileOverwriteOptions, type IFileSystemProviderWithFileReadWriteCapability,
  type IFileWriteOptions, type IStat,
} from "@codingame/monaco-vscode-files-service-override";
import type { MemoryFsChange } from "unkernel";
import type { Workspace } from "../app/files.ts";

/** Where the workspace appears in the workbench, the same path containers see. */
export const DATA = URI.file("/data");

function error(message: string, code: FileSystemProviderErrorCode): FileSystemProviderError {
  return FileSystemProviderError.create(message, code);
}

/** Turns the errno-style errors of unkernel file systems into the workbench's. */
function translate(cause: unknown, uri: URI): never {
  if (cause instanceof FileSystemProviderError) throw cause;
  const code = (cause as { code?: string } | undefined)?.code;
  const message = cause instanceof Error ? cause.message : String(cause);
  if (code === "ENOENT") throw error(`${uri.path} does not exist`, FileSystemProviderErrorCode.FileNotFound);
  if (code === "EEXIST") throw error(`${uri.path} already exists`, FileSystemProviderErrorCode.FileExists);
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") throw error(message, FileSystemProviderErrorCode.NoPermissions);
  if (code === "ENOTDIR") throw error(message, FileSystemProviderErrorCode.FileNotADirectory);
  if (code === "EISDIR") throw error(message, FileSystemProviderErrorCode.FileIsADirectory);
  throw error(message, FileSystemProviderErrorCode.Unknown);
}

/**
 * The /data workspace as a file:// overlay for the workbench. Paths outside
 * /data report "not found", so the workbench's own files stay reachable.
 * Changes the guest makes in the workspace arrive through MemoryFs.onChange;
 * mounted folders only report changes when `touched` is called.
 */
export class WorkspaceProvider implements IFileSystemProviderWithFileReadWriteCapability {
  readonly capabilities = FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.PathCaseSensitive;
  readonly onDidChangeCapabilities = Event.None;
  private readonly changes = new Emitter<readonly IFileChange[]>();
  readonly onDidChangeFile = this.changes.event;
  private readonly workspace: Workspace;

  constructor(workspace: Workspace) {
    this.workspace = workspace;
    workspace.memory.onChange((change) => this.changes.fire(this.guestChange(change)));
  }

  private guestChange(change: MemoryFsChange): IFileChange[] {
    const resource = (path: string) => URI.file(`/data${path}`);
    switch (change.type) {
      case "create": case "mkdir": case "symlink":
        return [{ type: FileChangeType.ADDED, resource: resource(change.path) }];
      case "remove":
        return [{ type: FileChangeType.DELETED, resource: resource(change.path) }];
      case "rename":
        return [{ type: FileChangeType.DELETED, resource: resource(change.path) },
          { type: FileChangeType.ADDED, resource: resource(change.to!) }];
      default:
        return [{ type: FileChangeType.UPDATED, resource: resource(change.path) }];
    }
  }

  /** Asks the workbench to read mounted folders again, after the guest may have written to them. */
  touched(): void {
    if (!this.workspace.folders.size) return;
    this.changes.fire([...this.workspace.folders.keys()].map((name) => ({ type: FileChangeType.UPDATED, resource: URI.file(`/data/${name}`) })));
  }

  /** Reports a change made outside the provider, such as a newly mounted folder. */
  changed(path: string, type = FileChangeType.ADDED): void {
    this.changes.fire([{ type, resource: URI.file(`/data/${path}`) }]);
  }

  /** The workspace path ("" for /data itself), or undefined outside /data. */
  private path(uri: URI): string | undefined {
    if (uri.path === "/data") return "";
    return uri.path.startsWith("/data/") ? uri.path.slice(6).replace(/\/+$/, "") : undefined;
  }

  private inside(uri: URI): string {
    const path = this.path(uri);
    if (path === undefined) throw error(`${uri.path} is outside /data`, FileSystemProviderErrorCode.FileNotFound);
    return path;
  }

  watch(): IDisposable {
    return { dispose: () => {} };
  }

  async stat(uri: URI): Promise<IStat> {
    // The root lists /data, so file pickers can find the workspace.
    if (uri.path === "/") return { type: FileType.Directory, mtime: 0, ctime: 0, size: 0 };
    const path = this.inside(uri);
    try {
      const attr = await this.workspace.stat(path);
      const type = attr.type === "dir" || this.workspace.folders.has(path) ? FileType.Directory
        : attr.type === "symlink" ? FileType.SymbolicLink | FileType.File : FileType.File;
      const readOnly = this.workspace.isReadOnly(path);
      return {
        type,
        mtime: attr.mtimeMs ?? 0,
        ctime: attr.ctimeMs ?? 0,
        size: attr.size ?? 0,
        permissions: readOnly ? FilePermission.Readonly : undefined,
      };
    } catch (cause) {
      translate(cause, uri);
    }
  }

  async readdir(uri: URI): Promise<[string, FileType][]> {
    if (uri.path === "/") return [["data", FileType.Directory]];
    const path = this.inside(uri);
    try {
      return (await this.workspace.list(path)).map((entry) => [entry.name, entry.dir ? FileType.Directory : FileType.File]);
    } catch (cause) {
      translate(cause, uri);
    }
  }

  async readFile(uri: URI): Promise<Uint8Array> {
    const path = this.inside(uri);
    try {
      return await this.workspace.read(path);
    } catch (cause) {
      translate(cause, uri);
    }
  }

  async writeFile(uri: URI, content: Uint8Array, opts: IFileWriteOptions): Promise<void> {
    const path = this.inside(uri);
    if (!path) throw error("/data is a folder", FileSystemProviderErrorCode.FileIsADirectory);
    const exists = await this.workspace.exists(path);
    if (exists && !opts.overwrite) throw error(`${uri.path} already exists`, FileSystemProviderErrorCode.FileExists);
    if (!exists && !opts.create) throw error(`${uri.path} does not exist`, FileSystemProviderErrorCode.FileNotFound);
    try {
      await this.workspace.write(path, content);
    } catch (cause) {
      translate(cause, uri);
    }
    this.changes.fire([{ type: exists ? FileChangeType.UPDATED : FileChangeType.ADDED, resource: uri }]);
  }

  async mkdir(uri: URI): Promise<void> {
    const path = this.inside(uri);
    if (await this.workspace.exists(path)) throw error(`${uri.path} already exists`, FileSystemProviderErrorCode.FileExists);
    try {
      await this.workspace.mkdir(path);
    } catch (cause) {
      translate(cause, uri);
    }
    this.changes.fire([{ type: FileChangeType.ADDED, resource: uri }]);
  }

  async delete(uri: URI, _opts: IFileDeleteOptions): Promise<void> {
    const path = this.inside(uri);
    if (!path) throw error("/data cannot be deleted", FileSystemProviderErrorCode.NoPermissions);
    try {
      await this.workspace.remove(path);
    } catch (cause) {
      translate(cause, uri);
    }
    this.changes.fire([{ type: FileChangeType.DELETED, resource: uri }]);
  }

  async rename(from: URI, to: URI, opts: IFileOverwriteOptions): Promise<void> {
    const source = this.inside(from);
    const target = this.inside(to);
    if (opts.overwrite && await this.workspace.exists(target)) await this.workspace.remove(target);
    try {
      await this.workspace.rename(source, target);
    } catch (cause) {
      translate(cause, from);
    }
    this.changes.fire([{ type: FileChangeType.DELETED, resource: from }, { type: FileChangeType.ADDED, resource: to }]);
  }
}
