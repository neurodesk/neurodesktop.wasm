import type { Mirror } from "./mirrors.ts";
import { ArchiveSource, hasIndexedArchive, loadArchiveIndex } from "./source.ts";
import {
  ArchiveStorage,
  isArchiveLockSupported,
  isValidArchiveBuildId,
  type RemoveArchiveResult,
  type SavedArchiveEntry,
} from "./storage.ts";

export interface ArchiveSaveProgress {
  build: string;
  done: number;
  total: number;
  state: "starting" | "downloading" | "verifying" | "complete" | "cancelled" | "error";
  error?: string;
  /** True when the event originated from a sibling tab over BroadcastChannel. */
  remote?: boolean;
}

interface RemoteSaveRecord {
  progress: ArchiveSaveProgress;
  sender: string;
  opId: string;
  updatedAt: number;
}

interface BroadcastEnvelope {
  v?: number;
  sender?: string;
  opId?: string;
  event?: ArchiveSaveProgress;
}

const ARCHIVE_PROGRESS_CHANNEL = "neurodesk-archive-progress-v1";
const ARCHIVE_LOCK_PREFIX = "neurodesk-archive:";
const HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_REMOTE_STALE_MS = 15_000;

let nextTabSeq = 1;
let nextOpSeq = 1;

function isTerminalState(state: ArchiveSaveProgress["state"]): boolean {
  return state === "complete" || state === "cancelled" || state === "error";
}

/**
 * Shared headless archive manager used by JupyterLite, Containers, and VS Code
 * for saving `.simg` container images locally into OPFS, listing saved/partial/corrupt
 * images, cancelling in-flight downloads, and lock-safe deletion.
 */
export class ArchiveLibrary {
  private readonly tabId = `nd-arch-${Date.now()}-${nextTabSeq++}-${Math.random().toString(36).slice(2, 8)}`;
  private readonly active = new Map<string, { controller: AbortController; opId: string }>();
  private readonly progressMap = new Map<string, ArchiveSaveProgress>();
  private readonly remoteProgressMap = new Map<string, RemoteSaveRecord>();
  private readonly listeners = new Set<(event: ArchiveSaveProgress) => void>();
  private readonly openStorage?: () => Promise<ArchiveStorage | undefined>;
  private readonly remoteStaleMs: number;
  private storagePromise?: Promise<ArchiveStorage | undefined>;
  private channel?: BroadcastChannel;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private staleSweepTimer?: ReturnType<typeof setInterval>;
  private pagehideListener?: () => void;
  private disposed = false;

  constructor(
    openStorage?: () => Promise<ArchiveStorage | undefined>,
    options?: { remoteStaleMs?: number },
  ) {
    this.openStorage = openStorage;
    this.remoteStaleMs = options?.remoteStaleMs ?? DEFAULT_REMOTE_STALE_MS;
  }

  private notifyListeners(event: ArchiveSaveProgress): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {}
    }
  }

  private ensureHeartbeat(): void {
    if (this.disposed || this.heartbeatTimer || this.active.size === 0) return;
    const timer = setInterval(() => {
      if (this.disposed || this.active.size === 0) {
        this.stopHeartbeat();
        return;
      }
      if (!this.channel) return;
      for (const [build, entry] of this.active) {
        const prog = this.progressMap.get(build);
        if (!prog || isTerminalState(prog.state)) continue;
        try {
          this.channel.postMessage({ v: 1, sender: this.tabId, opId: entry.opId, event: prog });
        } catch {}
      }
    }, HEARTBEAT_INTERVAL_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.heartbeatTimer = timer;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private hasLockQuery(): boolean {
    return typeof navigator !== "undefined" && typeof navigator.locks?.query === "function";
  }

  private ensureStaleSweep(): void {
    if (this.disposed || this.staleSweepTimer || this.remoteProgressMap.size === 0) return;
    const intervalMs = Math.max(100, Math.min(3000, Math.floor(this.remoteStaleMs / 3)));
    const timer = setInterval(() => {
      if (this.disposed || this.remoteProgressMap.size === 0) {
        this.stopStaleSweep();
        return;
      }
      if (this.hasLockQuery()) {
        // When Web Locks query is available, always consult live lock ownership BEFORE expiring
        // so a throttled background tab's live save is never falsely marked cancelled.
        void this.reconcileRemote().catch(() => {});
      } else {
        this.evictExpiredRemote(true);
      }
    }, intervalMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.staleSweepTimer = timer;
  }

  private stopStaleSweep(): void {
    if (this.staleSweepTimer) {
      clearInterval(this.staleSweepTimer);
      this.staleSweepTimer = undefined;
    }
  }

  private evictExpiredRemote(emitCancellation: boolean): boolean {
    const now = Date.now();
    let evicted = false;
    for (const [build, rec] of [...this.remoteProgressMap]) {
      if (now - rec.updatedAt > this.remoteStaleMs) {
        this.remoteProgressMap.delete(build);
        evicted = true;
        if (emitCancellation) {
          this.notifyListeners({
            build,
            done: rec.progress.done,
            total: rec.progress.total,
            state: "cancelled",
            remote: true,
          });
        }
      }
    }
    if (this.remoteProgressMap.size === 0) this.stopStaleSweep();
    return evicted;
  }

  private ensureChannel(): void {
    if (this.disposed || this.channel || typeof BroadcastChannel === "undefined") return;
    try {
      const ch = new BroadcastChannel(ARCHIVE_PROGRESS_CHANNEL);
      ch.onmessage = (ev) => {
        if (this.disposed) return;
        const msg = ev.data as BroadcastEnvelope | undefined;
        if (
          !msg ||
          msg.v !== 1 ||
          typeof msg.sender !== "string" ||
          msg.sender === this.tabId ||
          typeof msg.opId !== "string" ||
          !msg.event ||
          typeof msg.event.build !== "string"
        ) {
          return;
        }
        const incoming: ArchiveSaveProgress = { ...msg.event, remote: true };
        const now = Date.now();
        const existing = this.remoteProgressMap.get(incoming.build);
        const existingAlive = existing !== undefined && now - existing.updatedAt <= this.remoteStaleMs;
        const sameOwner = existingAlive && existing.sender === msg.sender && existing.opId === msg.opId;

        if (isTerminalState(incoming.state)) {
          // Never let a competing tab's lock-contention error or cancellation clear an
          // active remote save owned by a different sender/operation.
          if (existingAlive && !sameOwner) {
            return;
          }
          if (existing) {
            this.remoteProgressMap.delete(incoming.build);
            if (this.remoteProgressMap.size === 0) this.stopStaleSweep();
          }
        } else {
          // If another owner is already active for this build and not expired, ignore a
          // competing tab's transient "starting" message so it cannot hijack ownership.
          if (existingAlive && !sameOwner && incoming.state === "starting") {
            return;
          }
          this.remoteProgressMap.set(incoming.build, {
            progress: incoming,
            sender: msg.sender,
            opId: msg.opId,
            updatedAt: now,
          });
          this.ensureStaleSweep();
        }
        this.notifyListeners(incoming);
      };
      (ch as unknown as { unref?: () => void }).unref?.();
      this.channel = ch;
    } catch {
      this.channel = undefined;
    }

    if (!this.pagehideListener && typeof window !== "undefined") {
      this.pagehideListener = () => {
        if (this.disposed || !this.channel) return;
        for (const [build, entry] of this.active) {
          const prog = this.progressMap.get(build);
          try {
            this.channel.postMessage({
              v: 1,
              sender: this.tabId,
              opId: entry.opId,
              event: {
                build,
                done: prog?.done ?? 0,
                total: prog?.total ?? 0,
                state: "cancelled",
              } satisfies ArchiveSaveProgress,
            });
          } catch {}
        }
      };
      window.addEventListener("pagehide", this.pagehideListener);
    }
  }

  private getStorage(): Promise<ArchiveStorage | undefined> {
    if (!this.storagePromise) {
      if (this.openStorage) {
        this.storagePromise = this.openStorage();
      } else if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") {
        this.storagePromise = Promise.resolve(undefined);
      } else {
        this.storagePromise = ArchiveStorage.open().catch(() => undefined);
      }
    }
    return this.storagePromise;
  }

  canDelete(): boolean {
    return isArchiveLockSupported();
  }

  isSaving(build: string): boolean {
    return this.active.has(build);
  }

  isSavingRemotely(build: string): boolean {
    if (!this.hasLockQuery()) this.evictExpiredRemote(false);
    const rec = this.remoteProgressMap.get(build);
    return Boolean(
      rec &&
        (rec.progress.state === "starting" ||
          rec.progress.state === "downloading" ||
          rec.progress.state === "verifying"),
    );
  }

  remoteProgress(build: string): ArchiveSaveProgress | undefined {
    if (!this.hasLockQuery()) this.evictExpiredRemote(false);
    return this.remoteProgressMap.get(build)?.progress;
  }

  activeProgress(build: string): ArchiveSaveProgress | undefined {
    return this.progressMap.get(build);
  }

  /**
   * Reconciles cached remote-tab progress entries against live Web Locks (`navigator.locks.query()`).
   * - When the build's exclusive lock IS still held, refreshes `updatedAt` and preserves the entry
   *   even if the sender tab's heartbeat timer was throttled in the background.
   * - Evicts any entry whose exclusive lock is NOT held once past the startup grace window (6s to
   *   cover `loadArchiveIndex()`'s 5s timeout before lock acquisition) and emits a remote cancellation.
   * - Falls back to time-based expiry only when `navigator.locks.query()` is unavailable.
   */
  async reconcileRemote(build?: string): Promise<boolean> {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks || typeof locks.query !== "function") {
      return this.evictExpiredRemote(true);
    }

    const targets = build
      ? this.remoteProgressMap.has(build)
        ? [[build, this.remoteProgressMap.get(build)!] as const]
        : []
      : [...this.remoteProgressMap.entries()];
    if (targets.length === 0) return false;

    let changed = false;
    try {
      const snap = await locks.query();
      const heldExclusive = new Set(
        (snap.held ?? [])
          .filter((l) => l.mode === "exclusive" && typeof l.name === "string")
          .map((l) => l.name!),
      );
      const now = Date.now();
      for (const [targetBuild, rec] of targets) {
        // Re-check current map entry in case a newer broadcast arrived while awaiting query().
        if (this.remoteProgressMap.get(targetBuild) !== rec) continue;
        if (heldExclusive.has(ARCHIVE_LOCK_PREFIX + targetBuild)) {
          // Live exclusive lock proves the remote save is still running; keep it fresh.
          rec.updatedAt = now;
          continue;
        }
        // Allow startup grace (6s > 5s loadArchiveIndex timeout, bounded by remoteStaleMs)
        // while the remote tab is still opening OPFS before acquiring the exclusive lock.
        const startGraceMs = Math.min(6_000, this.remoteStaleMs);
        if (rec.progress.state === "starting" && now - rec.updatedAt < startGraceMs) continue;
        this.remoteProgressMap.delete(targetBuild);
        changed = true;
        this.notifyListeners({
          build: targetBuild,
          done: rec.progress.done,
          total: rec.progress.total,
          state: "cancelled",
          remote: true,
        });
      }
      if (this.remoteProgressMap.size === 0) this.stopStaleSweep();
    } catch {
      return this.evictExpiredRemote(true);
    }
    return changed;
  }

  subscribe(listener: (event: ArchiveSaveProgress) => void): () => void {
    this.ensureChannel();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.stopHeartbeat();
    this.stopStaleSweep();
    if (this.pagehideListener && typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.pagehideListener);
      this.pagehideListener = undefined;
    }
    this.listeners.clear();
    this.remoteProgressMap.clear();
    if (this.channel) {
      try {
        this.channel.close();
      } catch {}
      this.channel = undefined;
    }
  }

  private emit(event: ArchiveSaveProgress, opId: string): void {
    this.progressMap.set(event.build, event);
    if (this.channel && !this.disposed) {
      try {
        this.channel.postMessage({ v: 1, sender: this.tabId, opId, event });
      } catch {}
    }
    this.notifyListeners(event);
  }

  async listSaved(): Promise<SavedArchiveEntry[]> {
    const storage = await this.getStorage();
    if (!storage) return [];
    return storage.listSaved();
  }

  async saveBuild(
    build: string,
    onProgress?: (event: ArchiveSaveProgress) => void,
    options?: { mirror?: Mirror; enableOnComplete?: boolean; signal?: AbortSignal },
  ): Promise<{ build: string; size: number }> {
    if (!isValidArchiveBuildId(build)) {
      throw new Error(`Invalid arm64 container build ID: ${build}`);
    }
    if (this.active.has(build)) {
      throw new Error(`Already saving ${build}.`);
    }

    const controller = new AbortController();
    const opId = `op-${nextOpSeq++}`;
    const externalSignal = options?.signal;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        throw externalSignal.reason instanceof DOMException && externalSignal.reason.name === "AbortError"
          ? externalSignal.reason
          : new DOMException("Aborted", "AbortError");
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    // Register in `this.active` synchronously BEFORE awaiting OPFS storage so Cancel Save
    // works immediately even while `getStorage()` is still initializing.
    this.ensureChannel();
    this.active.set(build, { controller, opId });
    this.ensureHeartbeat();

    const releaseActiveIfMine = () => {
      if (this.active.get(build)?.controller === controller) {
        this.active.delete(build);
      }
      if (this.active.size === 0) this.stopHeartbeat();
    };

    const publish = (ev: ArchiveSaveProgress) => {
      this.emit(ev, opId);
      onProgress?.(ev);
    };

    try {
      publish({ build, done: 0, total: 0, state: "starting" });
      const storage = await this.getStorage();
      if (controller.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (!storage) {
        throw new Error("Origin Private File System (OPFS) is unavailable in this browser.");
      }
      await loadArchiveIndex().catch(() => {});
      const mirrors: Mirror[] = options?.mirror
        ? [options.mirror]
        : hasIndexedArchive(build)
          ? ["Indexed", "S3"]
          : ["S3"];

      let saved: File | undefined;
      let lastError: unknown;
      let lastEmit = -Infinity;

      for (let idx = 0; idx < mirrors.length; idx++) {
        const mirror = mirrors[idx]!;
        controller.signal.throwIfAborted();
        if (idx > 0) {
          // Reset verifying/progress state before starting a fallback mirror attempt so UI
          // re-enables cancellation immediately while the next mirror connects.
          lastEmit = -Infinity;
          publish({ build, done: 0, total: 0, state: "starting" });
        }
        const source = new ArchiveSource(build, mirror);
        try {
          saved = await storage.save(
            build,
            source,
            controller.signal,
            (done, total) => {
              const now = performance.now();
              const isVerifying = total > 0 && done >= total;
              if (!isVerifying && now - lastEmit < 160) return;
              // Reset throttle after verifying so a fallback downloading event is never dropped.
              lastEmit = isVerifying ? -Infinity : now;
              publish({
                build,
                done,
                total,
                state: isVerifying ? "verifying" : "downloading",
              });
            },
            undefined,
            undefined,
            { enableOnComplete: options?.enableOnComplete ?? false },
          );
          break;
        } catch (err) {
          lastError = err;
          if (controller.signal.aborted) throw err;
          // Do not retry a different mirror for lock, quota, or already-different-copy errors.
          const msg = err instanceof Error ? err.message : String(err);
          if (/currently mounted|quota|different copy/i.test(msg)) throw err;
        }
      }

      if (!saved) {
        throw lastError ?? new Error(`Could not download archive for ${build}.`);
      }
      // Clear active ownership BEFORE publishing terminal progress so subscribers querying
      // `isSaving(build)` immediately observe the settled state — and if a subscriber starts a
      // replacement save synchronously, `finally` will not evict the new controller.
      releaseActiveIfMine();
      publish({ build, done: saved.size, total: saved.size, state: "complete" });
      return { build, size: saved.size };
    } catch (err) {
      releaseActiveIfMine();
      if (controller.signal.aborted) {
        try {
          publish({
            build,
            done: this.progressMap.get(build)?.done ?? 0,
            total: this.progressMap.get(build)?.total ?? 0,
            state: "cancelled",
          });
        } catch {}
        throw new DOMException("Download cancelled.", "AbortError");
      }
      const message = err instanceof Error ? err.message : String(err);
      try {
        publish({
          build,
          done: this.progressMap.get(build)?.done ?? 0,
          total: this.progressMap.get(build)?.total ?? 0,
          state: "error",
          error: message,
        });
      } catch {}
      throw err;
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      releaseActiveIfMine();
    }
  }

  cancelSave(build: string): boolean {
    const entry = this.active.get(build);
    if (!entry) return false;
    entry.controller.abort();
    return true;
  }

  async removeBuild(build: string): Promise<RemoveArchiveResult> {
    if (this.active.has(build)) {
      return {
        ok: false,
        reason: "in-use",
        error: `Download for ${build} is in progress. Cancel it before deleting.`,
      };
    }
    const storage = await this.getStorage();
    if (!storage) {
      return {
        ok: false,
        reason: "not-found",
        error: "Browser OPFS storage is unavailable.",
      };
    }
    const res = await storage.remove(build);
    if (res.ok) {
      this.progressMap.delete(build);
    }
    return res;
  }
}
