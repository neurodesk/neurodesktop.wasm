import type { Workspace } from "../app/files.ts";
import type { LocalMountsLike } from "../storage/local-mount-types.ts";
import { memoryOutputPathFor, outputPathFor } from "../storage/mount-paths.ts";
import type {
  BridgeCappedMemoryReadResult,
  BridgeCopyToWorkspacePlan,
  BridgeCopyToWorkspaceResult,
  BridgeLocalFolderEntry,
  BridgeLocalMount,
  BridgeLocalMountEvent,
  BridgeMemoryFilePrecondition,
  BridgeWriteBackPlan,
  BridgeWriteBackResult,
  WorkspaceEntry,
  WorkspaceStat,
} from "../../jupyter/src/bridge.ts";
import type { DirMtimeCache } from "./dir-mtimes.ts";

export function normalizeBridgePath(path: string): string {
  return path.replace(/^\/+|\/+$/g, "");
}

export interface WorkspaceBridgeSlice {
  list(path: string): Promise<WorkspaceEntry[]>;
  stat(path: string): Promise<WorkspaceStat>;
  read(path: string): Promise<Uint8Array>;
  readRange(path: string, offset: number, length: number): Promise<Uint8Array>;
  readMemoryFileCapped(path: string, maxBytes: number): Promise<BridgeCappedMemoryReadResult>;
  commitStagedMemoryFiles(
    files: Array<{ path: string; bytes: Uint8Array }>,
    preconditions?: BridgeMemoryFilePrecondition[],
  ): Promise<string[]>;
  blob(path: string): Promise<Blob>;
  isReadOnly(path: string): boolean;
  outputPathFor(wantedPath: string): { path: string; redirected: boolean; mountName?: string };
  memoryOutputPathFor(wantedPath: string): { path: string; redirected: boolean; mountName?: string };
  write(path: string, bytes: Uint8Array): Promise<void>;
  writeIfAbsent(path: string, bytes: Uint8Array): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unique(dir: string, name: string): Promise<string>;
  writeMemoryBundleDir(
    parentDir: string,
    folderSlug: string,
    files: Record<string, string>,
  ): Promise<{ dirPath: string; fileCount: number }>;
  writeNiivueSidecar(relPath: string, bytes: Uint8Array): Promise<void>;
  removeNiivueSidecar(relPath: string): Promise<void>;
  onMountChange(listener: (folderName: string) => void): () => void;
  onMountEvent(listener: (event: BridgeLocalMountEvent) => void): () => void;
  localMountCapability(): "fsa" | "file-list" | "none";
  listLocalMounts(): BridgeLocalMount[];
  listLocalFolders(): BridgeLocalFolderEntry[];
  restoreLocalFolders(): Promise<BridgeLocalFolderEntry[]>;
  mountLocalFolder(access?: "read" | "readwrite"): Promise<BridgeLocalMount | undefined>;
  reconnectLocalFolder(savedId: string): Promise<BridgeLocalMount>;
  forgetLocalFolder(savedId: string): Promise<void>;
  allowLocalMountWrites(name: string): Promise<BridgeLocalMount>;
  unmountLocalFolder(name: string): Promise<void>;
  planCopyFromMount(sourcePath: string, destDir?: string): Promise<BridgeCopyToWorkspacePlan>;
  commitCopyFromMount(plan: BridgeCopyToWorkspacePlan): Promise<BridgeCopyToWorkspaceResult>;
  planExportToMount(sourcePath: string, mountName: string, targetSubdir?: string): Promise<BridgeWriteBackPlan>;
  commitExportToMount(plan: BridgeWriteBackPlan, conflictPolicy?: "skip" | "overwrite"): Promise<BridgeWriteBackResult>;
}

/**
 * Builds the workspace filesystem + local-folder mount slice of `window.__neurodesk`,
 * decoupling file routing, stable directory mtimes, and mount/transfer operations from
 * the shell entry in `src/jupyter/main.ts`.
 */
export function createWorkspaceBridge(options: {
  workspace: Workspace;
  dirMtimes: DirMtimeCache;
  localMounts: LocalMountsLike;
}): WorkspaceBridgeSlice {
  const { workspace, dirMtimes, localMounts } = options;

  return {
    async list(path: string): Promise<WorkspaceEntry[]> {
      const clean = normalizeBridgePath(path);
      const entries = await workspace.list(clean);
      return entries.map((entry) => ({
        name: entry.name,
        path: entry.path,
        dir: entry.dir,
        symlink: entry.symlink,
        size: entry.size ?? 0,
        mtimeMs: entry.dir ? dirMtimes.stable(entry.path, entry.mtimeMs) : (entry.mtimeMs ?? Date.now()),
        mounted: entry.mounted,
        readOnly: entry.readOnly,
      }));
    },

    async stat(path: string): Promise<WorkspaceStat> {
      const clean = normalizeBridgePath(path);
      if (!clean) {
        return { dir: true, size: 0, mtimeMs: dirMtimes.stable("") };
      }
      const attr = await workspace.stat(clean);
      const dir = attr.type === "dir" || workspace.folders.has(clean);
      const symlink = !dir && attr.type === "symlink";
      const readOnly = workspace.isReadOnly(clean);
      return {
        dir,
        symlink: symlink || undefined,
        size: attr.size ?? 0,
        mtimeMs: dir ? dirMtimes.stable(clean, attr.mtimeMs) : (attr.mtimeMs ?? Date.now()),
        version: typeof attr.version === "number" ? attr.version : undefined,
        ino:
          typeof attr.ino === "bigint"
            ? attr.ino.toString()
            : typeof attr.ino === "number" && Number.isFinite(attr.ino)
              ? String(attr.ino)
              : undefined,
        readOnly: readOnly || undefined,
      };
    },

    async read(path: string): Promise<Uint8Array> {
      return workspace.read(normalizeBridgePath(path));
    },

    async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
      return workspace.readRange(normalizeBridgePath(path), offset, length);
    },

    async readMemoryFileCapped(path: string, maxBytes: number): Promise<BridgeCappedMemoryReadResult> {
      return workspace.readMemoryFileCapped(normalizeBridgePath(path), maxBytes);
    },

    async commitStagedMemoryFiles(
      files: Array<{ path: string; bytes: Uint8Array }>,
      preconditions?: BridgeMemoryFilePrecondition[],
    ): Promise<string[]> {
      const staged = new Map<string, Uint8Array>();
      for (const item of files) {
        staged.set(normalizeBridgePath(item.path), new Uint8Array(item.bytes));
      }
      const preMap = preconditions
        ? new Map(
            preconditions.map((p) => [
              normalizeBridgePath(p.path),
              {
                existed: p.existed,
                type: p.type,
                size: p.size,
                mtimeMs: p.mtimeMs,
                version: p.version,
                ino: p.ino,
              },
            ]),
          )
        : undefined;
      const committed = workspace.commitStagedMemoryFiles(staged, preMap);
      const now = Date.now();
      for (const p of committed) {
        const slash = p.lastIndexOf("/");
        if (slash > 0) dirMtimes.stable(p.slice(0, slash), now);
      }
      return committed;
    },

    async blob(path: string): Promise<Blob> {
      return workspace.blob(normalizeBridgePath(path));
    },

    isReadOnly(path: string): boolean {
      return workspace.isReadOnly(normalizeBridgePath(path));
    },

    outputPathFor(wantedPath: string) {
      return outputPathFor(workspace, wantedPath);
    },

    memoryOutputPathFor(wantedPath: string) {
      return memoryOutputPathFor(workspace, wantedPath);
    },

    async write(path: string, bytes: Uint8Array): Promise<void> {
      // Copy across iframe realm so unkernel/FolderFs sees a parent-realm Uint8Array.
      await workspace.write(normalizeBridgePath(path), new Uint8Array(bytes));
    },

    async writeIfAbsent(path: string, bytes: Uint8Array): Promise<boolean> {
      const clean = normalizeBridgePath(path);
      if (!clean) throw new Error("Path cannot be empty.");
      const segs = clean.split("/");
      if (segs.some((s) => !s || s === "." || s === ".." || s.includes("\0"))) {
        throw new Error(`Invalid path "${path}".`);
      }
      if (workspace.folders.has(segs[0])) {
        throw new Error(`writeIfAbsent only supports in-memory workspace paths (not mounted folder "${segs[0]}").`);
      }
      // Atomic single-tick check + parent creation + write against all workspace operations.
      if (workspace.memory.exists(`/${clean}`)) return false;
      workspace.commitStagedMemoryFiles(new Map([[clean, new Uint8Array(bytes)]]));
      const slash = clean.lastIndexOf("/");
      if (slash > 0) dirMtimes.stable(clean.slice(0, slash), Date.now());
      return true;
    },

    async mkdir(path: string): Promise<void> {
      const clean = normalizeBridgePath(path);
      await workspace.mkdir(clean);
      dirMtimes.stable(clean, Date.now());
    },

    async remove(path: string): Promise<void> {
      const clean = normalizeBridgePath(path);
      await workspace.remove(clean);
      dirMtimes.delete(clean);
    },

    async rename(from: string, to: string): Promise<void> {
      const cleanFrom = normalizeBridgePath(from);
      const cleanTo = normalizeBridgePath(to);
      await workspace.rename(cleanFrom, cleanTo);
      dirMtimes.rename(cleanFrom, cleanTo);
    },

    async unique(dir: string, name: string): Promise<string> {
      return workspace.unique(normalizeBridgePath(dir), name);
    },

    async writeMemoryBundleDir(
      parentDir: string,
      folderSlug: string,
      files: Record<string, string>,
    ): Promise<{ dirPath: string; fileCount: number }> {
      const enc = new TextEncoder();
      const map = new Map<string, Uint8Array>();
      for (const [name, content] of Object.entries(files)) {
        map.set(name, enc.encode(content));
      }
      const res = workspace.commitUniqueMemoryBundleDir(parentDir, folderSlug, map);
      dirMtimes.stable(parentDir.replace(/^\/+|\/+$/g, ""), Date.now());
      dirMtimes.stable(res.dirPath, Date.now());
      return res;
    },

    async writeNiivueSidecar(relPath: string, bytes: Uint8Array): Promise<void> {
      const clean = normalizeBridgePath(relPath);
      if (!clean.startsWith(".neurodesk-niivue/")) {
        throw new Error(`Invalid NiiVue sidecar path "${relPath}".`);
      }
      workspace.writeMemoryOnlyFile(clean, new Uint8Array(bytes));
      dirMtimes.stable(".neurodesk-niivue", Date.now());
    },

    async removeNiivueSidecar(relPath: string): Promise<void> {
      const clean = normalizeBridgePath(relPath);
      if (!clean.startsWith(".neurodesk-niivue/")) {
        throw new Error(`Invalid NiiVue sidecar path "${relPath}".`);
      }
      workspace.removeMemoryOnlyFile(clean);
    },

    onMountChange(listener: (folderName: string) => void): () => void {
      return localMounts.onChange((event) => {
        if (event.type === "attach" || event.type === "detach" || event.type === "update") {
          listener(event.name);
        }
      });
    },

    onMountEvent(listener: (event: BridgeLocalMountEvent) => void): () => void {
      return localMounts.onChange((event) => listener(event));
    },

    localMountCapability() {
      return localMounts.capability;
    },

    listLocalMounts(): BridgeLocalMount[] {
      return localMounts.list();
    },

    listLocalFolders(): BridgeLocalFolderEntry[] {
      return localMounts.entries();
    },

    async restoreLocalFolders(): Promise<BridgeLocalFolderEntry[]> {
      const entries = await localMounts.restore();
      for (const e of entries) {
        if (e.state === "mounted") dirMtimes.stable(e.name, Date.now());
      }
      return entries;
    },

    async mountLocalFolder(access: "read" | "readwrite" = "read"): Promise<BridgeLocalMount | undefined> {
      const mounted = await localMounts.mount(access);
      if (mounted) dirMtimes.stable(mounted.name, Date.now());
      return mounted;
    },

    async reconnectLocalFolder(savedId: string): Promise<BridgeLocalMount> {
      const mounted = await localMounts.reconnect(savedId);
      dirMtimes.stable(mounted.name, Date.now());
      return mounted;
    },

    async forgetLocalFolder(savedId: string): Promise<void> {
      const before = localMounts.entries().find((e) => e.savedId === savedId);
      await localMounts.forget(savedId);
      if (before?.state === "mounted") dirMtimes.delete(before.name);
    },

    async allowLocalMountWrites(name: string): Promise<BridgeLocalMount> {
      return await localMounts.allowWrites(name);
    },

    async unmountLocalFolder(name: string): Promise<void> {
      await localMounts.unmount(name);
      dirMtimes.delete(name);
    },

    async planCopyFromMount(sourcePath: string, destDir?: string): Promise<BridgeCopyToWorkspacePlan> {
      return await (await loadMountTransfer()).planCopyToWorkspace(workspace, sourcePath, { destDir, localMounts });
    },

    async commitCopyFromMount(plan: BridgeCopyToWorkspacePlan): Promise<BridgeCopyToWorkspaceResult> {
      const res = await (await loadMountTransfer()).commitCopyToWorkspace(workspace, plan, { localMounts });
      dirMtimes.stable(res.destRoot, Date.now());
      return res;
    },

    async planExportToMount(
      sourcePath: string,
      mountName: string,
      targetSubdir?: string,
    ): Promise<BridgeWriteBackPlan> {
      return await (await loadMountTransfer()).planWriteBack(workspace, localMounts, sourcePath, mountName, targetSubdir);
    },

    async commitExportToMount(
      plan: BridgeWriteBackPlan,
      conflictPolicy: "skip" | "overwrite" = "skip",
    ): Promise<BridgeWriteBackResult> {
      return await (await loadMountTransfer()).commitWriteBack(workspace, localMounts, plan, { conflictPolicy });
    },
  };
}

const loadMountTransfer = () => import("../storage/mount-transfer.ts");
