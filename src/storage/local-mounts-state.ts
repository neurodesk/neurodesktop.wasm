import type { MountableFs } from "../app/files.ts";
import type { FolderFs } from "../container/folder.ts";
import type {
  LocalFolderEntry,
  LocalMountEvent,
  LocalMountInfo,
  LocalMountsHost,
  MountAccess,
  MountableRuntime,
} from "./local-mount-types.ts";
import { KeyedSerialQueue } from "./local-mounts-queue.ts";
import type { MountHandleStore, SavedMountRecord } from "./mount-handles.ts";
import { isDefaultReservedMountName, sanitizeMountBaseName } from "./mount-paths.ts";

export interface InternalMountRecord {
  info: LocalMountInfo;
  fs: MountableFs;
  folderFs?: FolderFs;
  createdPlaceholder: boolean;
  attachedRuntime?: MountableRuntime;
  releaseWriteLock?: () => void;
  savedAt?: number;
}

export interface RememberedMountRecord {
  record: SavedMountRecord;
  state: "needs-permission" | "unavailable";
  reason?: string;
}

export interface MountHandleInternalOptions {
  savedId?: string;
  preferredAlias?: string;
  persist?: boolean;
  savedAt?: number;
  expectedEpoch?: number;
  requireExisting?: boolean;
  precomputed?: { folderFs: FolderFs; hasGitAnnex: boolean; alreadyPersisted: boolean };
}

/**
 * Shared state bag owned by `LocalMounts` and passed to its focused collaborators
 * (`local-mounts-write-locks.ts`, `local-mounts-remembered.ts`).
 */
export class LocalMountsState {
  readonly host: LocalMountsHost;
  readonly handleStore: MountHandleStore;
  readonly records = new Map<string, InternalMountRecord>();
  readonly remembered = new Map<string, RememberedMountRecord>();
  readonly reservedNames = new Set<string>();
  readonly listeners = new Set<(event: LocalMountEvent, all: LocalMountInfo[]) => void>();
  readonly aliasQueue = new KeyedSerialQueue();
  readonly savedIdQueue = new KeyedSerialQueue();
  readonly savedIdEpochs = new Map<string, number>();
  readonly supersededIds = new Map<string, string>();
  readonly forgettingIds = new Set<string>();
  readonly localWriteLockHeld = new Set<string>();
  runtime: MountableRuntime | undefined;
  nextMountId = 1;

  constructor(host: LocalMountsHost, handleStore: MountHandleStore) {
    this.host = host;
    this.handleStore = handleStore;
  }

  list(): LocalMountInfo[] {
    return Array.from(this.records.values(), (r) => ({ ...r.info }));
  }

  entries(): LocalFolderEntry[] {
    const out: LocalFolderEntry[] = [];
    const activeSavedIds = new Set<string>();
    for (const r of this.records.values()) {
      if (r.info.savedId) activeSavedIds.add(r.info.savedId);
      out.push({
        state: "mounted",
        savedId: r.info.savedId,
        name: r.info.name,
        label: r.info.label,
        kind: r.info.kind,
        access: r.info.access,
        canUpgrade: r.info.canUpgrade,
        hasGitAnnex: r.info.hasGitAnnex,
        skippedEntries: r.info.skippedEntries,
        mountId: r.info.mountId,
      });
    }
    for (const rem of this.remembered.values()) {
      if (activeSavedIds.has(rem.record.id)) continue;
      out.push({
        state: rem.state,
        savedId: rem.record.id,
        name: rem.record.alias,
        label: rem.record.label,
        kind: "fsa",
        access: "read",
        canUpgrade: false,
        reason: rem.reason,
      });
    }
    return out;
  }

  emit(event: LocalMountEvent): void {
    const snapshot = this.list();
    for (const listener of this.listeners) {
      try {
        listener(event, snapshot);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  findActiveBySavedId(savedId: string): InternalMountRecord | undefined {
    for (const rec of this.records.values()) {
      if (rec.info.savedId === savedId) return rec;
    }
    return undefined;
  }

  findLocalWriterBySavedId(savedId: string, excludeAlias?: string): InternalMountRecord | undefined {
    for (const rec of this.records.values()) {
      if (rec.info.savedId === savedId && rec.info.access === "readwrite" && rec.info.name !== excludeAlias) {
        return rec;
      }
    }
    return undefined;
  }

  /** Synchronously allocates and reserves a unique top-level `/data/<name>` alias. */
  reserveUniqueAlias(rawName: string): string {
    const base = sanitizeMountBaseName(rawName, this.host.isReservedName);
    const takenLower = new Set<string>();
    for (const k of this.host.workspace.folders.keys()) takenLower.add(k.toLowerCase());
    for (const k of this.reservedNames) takenLower.add(k.toLowerCase());
    for (const k of this.records.keys()) takenLower.add(k.toLowerCase());
    // Also check existing top-level memory entries (including case-equivalent names).
    try {
      for (const entry of this.host.workspace.memory.readdir("/")) {
        if (entry.name !== "." && entry.name !== "..") {
          takenLower.add(entry.name.toLowerCase());
        }
      }
    } catch {}

    let candidate = base;
    for (let suffix = 1; ; suffix++) {
      const low = candidate.toLowerCase();
      if (
        !takenLower.has(low) &&
        !this.host.workspace.folders.has(candidate) &&
        !this.host.workspace.memory.exists(`/${candidate}`) &&
        !isDefaultReservedMountName(candidate) &&
        !this.host.isReservedName?.(candidate)
      ) {
        this.reservedNames.add(candidate);
        return candidate;
      }
      candidate = `${base}_${suffix}`;
    }
  }

  serializeSavedId<T>(savedId: string, fn: () => Promise<T>): Promise<T> {
    return this.savedIdQueue.run(savedId, fn);
  }

  serializeAlias<T>(alias: string, fn: () => Promise<T>): Promise<T> {
    return this.aliasQueue.run(alias, fn);
  }
}

export type MountHandleInternalFn = (
  handle: FileSystemDirectoryHandle,
  access: MountAccess,
  options: MountHandleInternalOptions,
) => Promise<LocalMountInfo>;

export type UnmountInternalFn = (name: string, onlyIfSavedId?: ReadonlySet<string>) => Promise<void>;
