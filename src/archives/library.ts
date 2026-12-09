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
}

/**
 * Shared headless archive manager used by JupyterLite, Containers, and VS Code
 * for saving `.simg` container images locally into OPFS, listing saved/partial/corrupt
 * images, cancelling in-flight downloads, and lock-safe deletion.
 */
export class ArchiveLibrary {
  private readonly active = new Map<string, AbortController>();
  private readonly progressMap = new Map<string, ArchiveSaveProgress>();
  private readonly listeners = new Set<(event: ArchiveSaveProgress) => void>();
  private readonly openStorage?: () => Promise<ArchiveStorage | undefined>;
  private storagePromise?: Promise<ArchiveStorage | undefined>;

  constructor(openStorage?: () => Promise<ArchiveStorage | undefined>) {
    this.openStorage = openStorage;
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

  activeProgress(build: string): ArchiveSaveProgress | undefined {
    return this.progressMap.get(build);
  }

  subscribe(listener: (event: ArchiveSaveProgress) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ArchiveSaveProgress): void {
    this.progressMap.set(event.build, event);
    for (const listener of this.listeners) {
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
              if (done < total && now - lastEmit < 160) return;
              lastEmit = now;
              publish({
                build,
                done,
                total,
                state: total > 0 && done >= total ? "verifying" : "downloading",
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
      publish({ build, done: saved.size, total: saved.size, state: "complete" });
      return { build, size: saved.size };
    } catch (err) {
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
