import type { Workspace } from "../app/files.ts";
import type { OpfsState } from "./opfs-slots.ts";

export const WRITER_LOCK_NAME = "neurodesk-opfs-writer";
export const STARTUP_LOCK_WAIT_MS = 3000;
export const FLUSH_DEBOUNCE_MS = 120;
export const MAX_BACKOFF_MS = 15_000;
export const OPFS_LOCK_HINT_CHANNEL = "neurodesk-opfs-lock-hint-v1";

export interface OpfsInitResult {
  state: OpfsState;
  files: number;
  bytes: number;
  error?: string;
}

export interface FlushResult {
  ok: boolean;
  pending: number;
  error?: string;
}

export type LockResult =
  | { acquired: true }
  | { acquired: false; reason: "busy" | "error"; error?: unknown };

export type OpfsPersistenceOptions =
  | ((message: string) => void)
  | {
      onError?: (message: string) => void;
      onStateChange?: (state: OpfsState) => void;
    };

/**
 * Shared mutable session state for `OpfsPersistence` and its extracted subsystems
 * (`opfs-writer-lock`, `opfs-sync`, `opfs-drain`). Kept as a leaf module to avoid
 * import cycles across the OPFS data plane.
 */
export class OpfsSession {
  readonly workspace: Workspace;
  readonly onError?: (message: string) => void;
  readonly onStateChange?: (state: OpfsState) => void;

  state: OpfsState = "disabled";
  loadedRevision: string | undefined;
  lastError: string | undefined;

  readonly dirtyPaths = new Set<string>();
  readonly removedPaths = new Set<string>();
  metaDirty = false;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  retryAttempt = 0;
  opChain: Promise<void> = Promise.resolve();
  lifecycleChain: Promise<void> = Promise.resolve();
  flushing = false;
  stopRequested = false;
  opInFlightCount = 0;
  toggleInFlightCount = 0;
  writerLockAvailable = false;

  constructor(workspace: Workspace, options?: OpfsPersistenceOptions) {
    this.workspace = workspace;
    if (typeof options === "function") {
      this.onError = options;
    } else if (options) {
      this.onError = options.onError;
      this.onStateChange = options.onStateChange;
    }
  }

  runLifecycle<T>(task: () => Promise<T>, options?: { isToggle?: boolean }): Promise<T> {
    if (options?.isToggle) this.toggleInFlightCount++;
    const next = this.lifecycleChain.then(task, task);
    this.lifecycleChain = next.then(
      () => {},
      () => {},
    );
    return options?.isToggle
      ? next.finally(() => {
          this.toggleInFlightCount--;
        })
      : next;
  }

  runSerialized<T>(task: () => Promise<T>): Promise<T> {
    this.opInFlightCount++;
    const next = this.opChain.then(task, task);
    this.opChain = next.then(
      () => {},
      () => {},
    );
    return next.finally(() => {
      this.opInFlightCount--;
    });
  }

  clearDirtyState(): void {
    this.dirtyPaths.clear();
    this.removedPaths.clear();
    this.metaDirty = false;
    this.retryAttempt = 0;
  }

  hasPendingDirty(): boolean {
    return this.dirtyPaths.size > 0 || this.removedPaths.size > 0 || this.metaDirty;
  }
}
