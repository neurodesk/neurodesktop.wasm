import type { Fs } from "unkernel";
import type { Workspace } from "../app/files.ts";
import type { LocalFolderEntry, MountAccess, MountKind } from "./local-folder-actions.ts";
import type { MountHandleStore } from "./mount-handles.ts";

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
  type: "attach" | "detach" | "update" | "notice" | "unavailable" | "restore" | "forget";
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

/** Structural interface implemented by both `LocalMounts` and `LazyLocalMounts`. */
export interface LocalMountsLike {
  readonly capability: "fsa" | "file-list" | "none";
  list(): LocalMountInfo[];
  entries(): LocalFolderEntry[];
  get(name: string): LocalMountInfo | undefined;
  getHandle(name: string): FileSystemDirectoryHandle | undefined;
  onChange(listener: (event: LocalMountEvent, all: LocalMountInfo[]) => void): () => void;
  restore(): Promise<LocalFolderEntry[]>;
  mount(access?: MountAccess): Promise<LocalMountInfo | undefined>;
  reconnect(savedId: string): Promise<LocalMountInfo>;
  forget(savedId: string): Promise<void>;
  allowWrites(name: string): Promise<LocalMountInfo>;
  unmount(name: string): Promise<void>;
  requestExportHandle(name: string, expectedMountId?: number): Promise<FileSystemDirectoryHandle>;
  attachRuntime(rt: MountableRuntime | undefined): Promise<void>;
  dispose(): void;
}
