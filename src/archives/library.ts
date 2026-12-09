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

const ARCHIVE_PROGRESS_CHANNEL = "neurodesk-archive-progress-v1";
let nextTabSeq = 1;

/**
 * Shared headless archive manager used by JupyterLite, Containers, and VS Code
 * for saving `.simg` container images locally into OPFS, listing saved/partial/corrupt
 * images, cancelling in-flight downloads, and lock-safe deletion.
 */
export class ArchiveLibrary {
  private readonly tabId = `nd-arch-${Date.now()}-${nextTabSeq++}-${Math.random().toString(36).slice(2, 8)}`;
  private readonly active = new Map<string, AbortController>();
  private readonly progressMap = new Map<string, ArchiveSaveProgress>();
  private readonly remoteProgressMap = new Map<string, ArchiveSaveProgress>();
  private readonly listeners = new Set<(event: ArchiveSaveProgress) => void>();
  private readonly openStorage?: () => Promise<ArchiveStorage | undefined>;
  private storagePromise?: Promise<ArchiveStorage | undefined>;
  private channel?: BroadcastChannel;
  private disposed = false;

  constructor(openStorage?: () => Promise<ArchiveStorage | undefined>) {
    this.openStorage = openStorage;
  }

  private ensureChannel(): void {
    if (this.disposed || this.channel || typeof BroadcastChannel === "undefined") return;
    try {
      const ch = new BroadcastChannel(ARCHIVE_PROGRESS_CHANNEL);
      ch.onmessage = (ev) => {
        if (this.disposed) return;
        const msg = ev.data as { v?: number; sender?: string; event?: ArchiveSaveProgress } | undefined;
        if (!msg || msg.v !== 1 || msg.sender === this.tabId || !msg.event || typeof msg.event.build !== "string") {
          return;
        }
        const incoming: ArchiveSaveProgress = { ...msg.event, remote: true };
        if (incoming.state === "complete" || incoming.state === "cancelled" || incoming.state === "error") {
          this.remoteProgressMap.delete(incoming.build);
        } else {
          this.remoteProgressMap.set(incoming.build, incoming);
        }
        for (const listener of [...this.listeners]) {
          try {
            listener(incoming);
          } catch {}
        }
      };
      (ch as unknown as { unref?: () => void }).unref?.();
      this.channel = ch;
    } catch {
      this.channel = undefined;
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
    const remote = this.remoteProgressMap.get(build);
    return Boolean(remote && (remote.state === "starting" || remote.state === "downloading" || remote.state === "verifying"));
  }

  remoteProgress(build: string): ArchiveSaveProgress | undefined {
    return this.remoteProgressMap.get(build);
  }

  activeProgress(build: string): ArchiveSaveProgress | undefined {
    return this.progressMap.get(build);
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
    this.listeners.clear();
    this.remoteProgressMap.clear();
    if (this.channel) {
      try {
        this.channel.close();
      } catch {}
      this.channel = undefined;
    }
  }

  private emit(event: ArchiveSaveProgress): void {
    this.progressMap.set(event.build, event);
    if (this.channel && !this.disposed) {
      try {
        this.channel.postMessage({ v: 1, sender: this.tabId, event });
      } catch {}
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {}
    }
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
    this.active.set(build, controller);

    const publish = (ev: ArchiveSaveProgress) => {
      this.emit(ev);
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
      // `isSaving(build)` immediately observe the settled state.
      this.active.delete(build);
      publish({ build, done: saved.size, total: saved.size, state: "complete" });
      return { build, size: saved.size };
    } catch (err) {
      this.active.delete(build);
      if (controller.signal.aborted) {
        try {
          publish({ build, done: this.progressMap.get(build)?.done ?? 0, total: this.progressMap.get(build)?.total ?? 0, state: "cancelled" });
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
      this.active.delete(build);
    }
  }

  cancelSave(build: string): boolean {
    const controller = this.active.get(build);
    if (!controller) return false;
    controller.abort();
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
