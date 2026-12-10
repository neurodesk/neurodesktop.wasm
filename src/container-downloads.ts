import type { KernelHandle } from "unkernel/web";
import { arm64Build, type Cvmfs } from "./cvmfs/filesystem.ts";
import { GuestArchives } from "./archives/guest.ts";
import { fileArchive, RemoteArchive } from "./archives/image.ts";
import { acquireArchiveReadLock, ArchiveStorage } from "./archives/storage.ts";

import { activeImage } from "./archives/overlay.ts";
import { ArchiveSource, hasIndexedArchive, loadArchiveIndex } from "./archives/source.ts";
import type { Mirror } from "./archives/mirrors.ts";
type Mode = "auto" | "CVMFS" | "stream" | "local";
const archiveRetryMs = 5 * 60_000;
const ARCHIVE_PROGRESS_CHANNEL = "neurodesk-archive-progress-v1";
let nextDownloadTabSeq = 1;
let nextDownloadOpSeq = 1;
export type DownloadState = "idle" | "planning" | "downloading" | "cancelling" | "complete" | "cancelled" | "error";
export interface DownloadStatus {
  build: string; state: DownloadState; done: number; total: number; error: string;
  mode: Mode; saved: boolean; mirror?: Mirror; remote?: boolean;
}

const DEFAULT_REMOTE_STALE_MS = 15_000;

export class ContainerDownloads {
  private readonly tabId = `nd-desk-dl-${Date.now()}-${nextDownloadTabSeq++}-${Math.random().toString(36).slice(2, 8)}`;
  private readonly staleTimeoutMs: number;
  private channel?: BroadcastChannel;
  private staleTimer?: ReturnType<typeof setInterval>;
  private pageHideHandler?: () => void;
  private guest?: GuestArchives;
  private sessionGen = 0;
  private readonly storage = ArchiveStorage.open().catch(() => undefined);
  private readonly remote = new Map<string, RemoteArchive>();
  private readonly readLocks = new Map<string, () => Promise<void>>();
  private readonly tasks = new Map<string, AbortController>();
  private readonly activeSaveOps = new Map<string, { opId: string; done: number; total: number }>();
  private readonly remoteEventSeq = new Map<string, number>();
  private readonly remoteLastSeen = new Map<string, number>();
  private readonly statuses = new Map<string, DownloadStatus>();
  private readonly listeners = new Set<(status: DownloadStatus) => void>();

  private readonly opening = new Map<string, Promise<string>>();
  private readonly retryAfter = new Map<string, number>();
  private readonly preferred = new Map<string, Mirror>();

  constructor(options?: { staleTimeoutMs?: number }) {
    this.staleTimeoutMs = options?.staleTimeoutMs ?? DEFAULT_REMOTE_STALE_MS;
    this.initCrossTabChannel();
    this.initPageHideBroadcast();
  }

  private initPageHideBroadcast(): void {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    this.pageHideHandler = () => {
      for (const [build, op] of this.activeSaveOps) {
        this.broadcastSave(op.opId, { build, done: op.done, total: op.total, state: "cancelled" });
      }
    };
    window.addEventListener("pagehide", this.pageHideHandler);
  }

  private ensureStaleSweep(): void {
    if (this.staleTimer || this.remoteLastSeen.size === 0) return;
    const intervalMs = Math.max(25, Math.min(2000, Math.floor(this.staleTimeoutMs / 3)));
    this.staleTimer = setInterval(() => {
      const now = Date.now();
      for (const [build, ts] of [...this.remoteLastSeen]) {
        if (now - ts < this.staleTimeoutMs) continue;
        this.remoteLastSeen.delete(build);
        if (!this.tasks.has(build) && this.status(build).remote) {
          this.set(build, { state: "idle", done: 0, total: 0, error: "", remote: false });
        }
      }
      if (this.remoteLastSeen.size === 0 && this.staleTimer) {
        clearInterval(this.staleTimer);
        this.staleTimer = undefined;
      }
    }, intervalMs);
    (this.staleTimer as unknown as { unref?: () => void }).unref?.();
  }

  private initCrossTabChannel(): void {
    if (typeof BroadcastChannel === "undefined") return;
    try {
      const ch = new BroadcastChannel(ARCHIVE_PROGRESS_CHANNEL);
      ch.onmessage = (ev) => {
        const msg = ev.data as {
          v?: number;
          sender?: string;
          event?: { build?: string; state?: string; done?: number; total?: number; error?: string };
        } | undefined;
        if (!msg || msg.v !== 1 || msg.sender === this.tabId || !msg.event?.build) return;
        const build = msg.event.build;
        if (!arm64Build.test(build) || this.tasks.has(build)) return;
        const seq = (this.remoteEventSeq.get(build) ?? 0) + 1;
        this.remoteEventSeq.set(build, seq);
        const st = msg.event.state;
        const done = typeof msg.event.done === "number" ? msg.event.done : 0;
        const total = typeof msg.event.total === "number" ? msg.event.total : 0;
        if (st === "starting") {
          this.remoteLastSeen.set(build, Date.now());
          this.ensureStaleSweep();
          this.set(build, { state: "planning", done, total, error: "", remote: true });
        } else if (st === "downloading" || st === "verifying") {
          this.remoteLastSeen.set(build, Date.now());
          this.ensureStaleSweep();
          this.set(build, { state: "downloading", done, total, error: "", remote: true });
        } else if (st === "cancelled" || st === "error") {
          this.remoteLastSeen.delete(build);
          this.set(build, {
            state: "idle",
            done: 0,
            total: 0,
            error: "",
            remote: false,
          });
        } else if (st === "complete") {
          this.remoteLastSeen.delete(build);
          void this.storage.then(async (storage) => {
            if (!storage || this.tasks.has(build) || this.remoteEventSeq.get(build) !== seq) return;
            const info = await storage.info(build).catch(() => undefined);
            if (this.tasks.has(build) || this.remoteEventSeq.get(build) !== seq) return;
            if (info?.state.complete) {
              this.set(build, {
                saved: true,
                total: info.file.size,
                done: info.file.size,
                state: this.status(build).mode === "local" ? "complete" : "idle",
                error: "",
                remote: false,
              });
            } else if (this.status(build).remote) {
              this.set(build, { state: "idle", done: 0, total: 0, error: "", remote: false });
            }
          });
        }
      };
      (ch as unknown as { unref?: () => void }).unref?.();
      this.channel = ch;
    } catch {
      this.channel = undefined;
    }
  }

  private broadcastSave(
    opId: string,
    event: {
      build: string;
      done: number;
      total: number;
      state: "starting" | "downloading" | "verifying" | "complete" | "cancelled" | "error";
      error?: string;
    },
  ): void {
    if (!this.channel) return;
    try {
      this.channel.postMessage({ v: 1, sender: this.tabId, opId, event });
    } catch {}
  }

  dispose(): void {
    if (this.staleTimer) {
      clearInterval(this.staleTimer);
      this.staleTimer = undefined;
    }
    if (this.pageHideHandler && typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.pageHideHandler);
      this.pageHideHandler = undefined;
    }
    if (this.channel) {
      try { this.channel.close(); } catch {}
      this.channel = undefined;
    }
  }
  prefer(build: string, mirror: Mirror) { this.preferred.set(build, mirror); }

  resolve(build: string): Promise<string> {
    let pending = this.opening.get(build);
    if (!pending) {
      pending = this.resolveImage(build).finally(() => this.opening.delete(build));
      this.opening.set(build, pending);
    }
    return pending;
  }

  private async resolveImage(build: string) {
    const guest = this.guest;
    if (!guest) throw new Error("Archive mount unavailable.");
    await guest.prepare(build);
    if (this.status(build).mode === "auto" && !this.running(build) && Date.now() >= (this.retryAfter.get(build) ?? 0)) {
      await loadArchiveIndex().catch(() => {});
      const first = this.preferred.get(build) ?? (hasIndexedArchive(build) ? "Indexed" : "S3");
      for (const mirror of new Set<Mirror>([first, "S3"])) {
        await this.start(build, "stream", mirror, undefined, true);
        if (this.remote.has(build)) break;
      }
      if (!this.remote.has(build)) {
        this.retryAfter.set(build, Date.now() + archiveRetryMs);
        this.set(build, { state: "idle", error: "Using CVMFS. Archive streaming will be checked again on a later access." });
      } else this.retryAfter.delete(build);
    }
    return activeImage(build);
  }

  private async releaseReadLock(build: string): Promise<void> {
    const rel = this.readLocks.get(build);
    if (rel) {
      this.readLocks.delete(build);
      await rel();
    }
  }

  private async releaseAllReadLocks(): Promise<void> {
    const pending = [...this.readLocks.values()];
    this.readLocks.clear();
    await Promise.all(pending.map((rel) => rel().catch(() => {})));
  }

  async connect(vm: KernelHandle, fs: Cvmfs) {
    const gen = ++this.sessionGen;
    const guest = new GuestArchives(vm);
    this.guest = guest;
    const storage = await this.storage;
    if (!storage || gen !== this.sessionGen || this.guest !== guest) return;
    for await (const build of storage.builds()) {
      if (gen !== this.sessionGen || this.guest !== guest) return;
      if (!arm64Build.test(build)) continue;
      let release: (() => Promise<void>) | undefined;
      try {
        const lock = await acquireArchiveReadLock(build);
        if (gen !== this.sessionGen || this.guest !== guest) {
          await lock.release?.();
          return;
        }
        if (!lock.ok) {
          this.set(build, { state: "idle", error: "Archive is busy in another operation." });
          continue;
        }
        release = lock.release;
        const info = await storage.info(build);
        if (gen !== this.sessionGen || this.guest !== guest) {
          await release?.();
          return;
        }
        if (!info) {
          await release?.();
          continue;
        }
        if (!info.state.complete) {
          await release?.();
          this.set(build, { state: "cancelled", done: info.file.size, total: info.state.size });
          continue;
        }
        this.set(build, { saved: true, total: info.file.size });
        if (!info.state.enabled) {
          await release?.();
          this.set(build, { mode: "CVMFS" });
        } else {
          await fs.getattr(`/containers/${build}/${build}.simg`);
          if (gen !== this.sessionGen || this.guest !== guest) {
            await release?.();
            return;
          }
          await guest.use(build, fileArchive(info.file));
          if (gen !== this.sessionGen) {
            // Confirmed VM shutdown while mount was in flight: safe to release lock immediately.
            await release?.();
            return;
          }
          if (this.guest !== guest) {
            // Catalog disconnected while VM is still running: unmount before releasing lock;
            // if unmount fails, retain the lock until vmStopped().
            try {
              await guest.release(build);
              await release?.();
            } catch {
              if (release) this.readLocks.set(build, release);
            }
            return;
          }
          if (release) this.readLocks.set(build, release);
          release = undefined;
          this.set(build, { state: "complete", mode: "local", done: info.file.size });
        }
      } catch (error) {
        await release?.();
        if (gen === this.sessionGen && this.guest === guest) {
          this.set(build, { state: "error", error: String(error) });
        }
      }
    }
  }
  /**
   * Disconnects catalog/UI actions without releasing shared archive locks while the VM
   * may still have SquashFS mounts backed by OPFS files. Call `vmStopped()` once the VM exits.
   */
  disconnect() {
    this.guest = undefined;
  }
  /** Releases all shared archive locks after confirmed VM shutdown. */
  async vmStopped(): Promise<void> {
    this.sessionGen++;
    this.guest = undefined;
    for (const job of this.tasks.values()) job.abort();
    await this.releaseAllReadLocks();
  }
  async blocked() { return this.guest ? "" : "The Neurodesk repository is unavailable."; }
  subscribe(listener: (status: DownloadStatus) => void) { this.listeners.add(listener); }
  status(build: string): DownloadStatus {
    return this.statuses.get(build) ?? { build, state: "idle", done: 0, total: 0, mode: "auto", error: "", saved: false };
  }
  get active() { return [...this.tasks.keys()]; }
  running(build: string) { return this.tasks.has(build); }
  private set(build: string, change: Partial<DownloadStatus>) {
    const status = { ...this.status(build), ...change };
    this.statuses.set(build, status);
    for (const fn of this.listeners) fn(status);
  }

  async start(build: string, action: "stream" | "save" | "cvmfs", mirror: Mirror, file?: File, automatic = false) {
    const guest = this.guest;
    const gen = this.sessionGen;
    if (!guest || this.tasks.has(build) || !arm64Build.test(build)) return;
    if (action === "save" && !file && !this.status(build).saved && this.status(build).mode === "auto") {
      // Selecting Save before launch also reuses ranges from earlier sessions,
      // and keeps demand reads on the archive while the full save is in flight.
      this.prefer(build, mirror);
      try { await this.resolve(build); }
      catch (error) { this.set(build, { state: "error", error: String(error) }); return; }
      if (this.tasks.has(build)) return;
    }
    const job = new AbortController();
    this.tasks.set(build, job);
    this.remoteLastSeen.delete(build);
    let saveOpId = action === "save" ? `desk-op-${nextDownloadOpSeq++}` : undefined;
    if (saveOpId) this.activeSaveOps.set(build, { opId: saveOpId, done: 0, total: 0 });
    let lastSaveDone = 0;
    let lastSaveTotal = 0;
    const previous = this.status(build);
    let final: Partial<DownloadStatus>;
    try {
      if (!automatic) this.set(build, { state: "planning", error: "", remote: false });
      if (saveOpId) this.broadcastSave(saveOpId, { build, done: 0, total: 0, state: "starting" });
      const storage = await this.storage;
      const chosen = new ArchiveSource(build, mirror);
      if (action === "cvmfs") {
        await guest.release(build);
        await this.releaseReadLock(build);
        this.remote.delete(build);
        this.set(build, { mode: "CVMFS" });
        if (previous.saved) await storage?.enable(build, false);
        final = { state: "idle", mode: "CVMFS" };
      } else if (action === "stream") {
        const source = await RemoteArchive.open(chosen, job.signal);
        job.signal.throwIfAborted();
        if (gen !== this.sessionGen || this.guest !== guest) throw new Error("Session disconnected.");
        await guest.use(build, source);
        await this.releaseReadLock(build);
        this.remote.set(build, source);
        final = { state: "complete", mode: "stream", mirror, total: source.size, error: "" };
      } else {
        if (!storage) throw new Error("Browser storage is unavailable for saving an archive.");
        if (file && file.name !== build + ".simg") throw new Error(`Select ${build}.simg for this build.`);
        const source = this.remote.get(build);
        if (file && source) throw new Error("Switch to CVMFS before importing a different file.");
        let last = -Infinity;
        // Release any stale local read lock before acquiring the exclusive save lock.
        if (!source && this.readLocks.has(build)) {
          await guest.release(build);
          await this.releaseReadLock(build);
        }
        await storage.save(build, source?.source ?? chosen, job.signal, (done, total) => {
          lastSaveDone = done;
          lastSaveTotal = total;
          if (saveOpId) this.activeSaveOps.set(build, { opId: saveOpId, done, total });
          const isVerifying = total > 0 && done >= total;
          if (!isVerifying && performance.now() - last < 180) return;
          last = performance.now();
          this.set(build, { state: "downloading", done, total, remote: false });
          if (saveOpId) {
            this.broadcastSave(saveOpId, {
              build,
              done,
              total,
              state: isVerifying ? "verifying" : "downloading",
            });
          }
        }, file, source, { enableOnComplete: true });
        this.set(build, { saved: true, remote: false });
        if (saveOpId) {
          this.activeSaveOps.delete(build);
          this.broadcastSave(saveOpId, {
            build,
            done: lastSaveTotal || lastSaveDone,
            total: lastSaveTotal || lastSaveDone,
            state: "complete",
          });
          saveOpId = undefined;
        }
        if (gen !== this.sessionGen || this.guest !== guest) {
          final = { state: "cancelled" };
        } else {
          // Acquire the shared read lock BEFORE reading the saved OPFS File and mounting it.
          const lock = await acquireArchiveReadLock(build);
          if (!lock.ok) {
            throw new Error("The saved archive is busy in another operation.");
          }
          let mounted = false;
          try {
            const info = await storage.info(build);
            if (!info || !info.state.complete) {
              throw new Error("The saved archive was removed before it could be mounted.");
            }
            if (gen !== this.sessionGen || this.guest !== guest) {
              throw new Error("Session disconnected before archive mount.");
            }
            if (source) {
              guest.localize(build, fileArchive(info.file));
              void source.ranges.clear().catch(() => {});
            } else {
              await guest.use(build, fileArchive(info.file));
            }
            if (gen !== this.sessionGen) {
              throw new Error("VM stopped during archive mount.");
            }
            if (this.guest !== guest) {
              try {
                await guest.release(build);
              } catch {
                // Mount may still be live in the running VM; retain lock until vmStopped().
                if (lock.release) this.readLocks.set(build, lock.release);
                mounted = true;
              }
              throw new Error("Session disconnected during archive mount.");
            }
            if (lock.release) this.readLocks.set(build, lock.release);
            mounted = true;
            this.remote.delete(build);
            final = { state: "complete", mode: "local", total: info.file.size, done: info.file.size };
          } finally {
            if (!mounted) await lock.release?.();
          }
        }
      }
    } catch (error) {
      final = job.signal.aborted ? { state: "cancelled" } : { state: "error", error: error instanceof TypeError && /fetch/i.test(error.message)
        ? "The archive mirror could not be reached. Download the .simg and choose the file below."
        : (error as Error).message || String(error) };
    } finally {
      this.tasks.delete(build);
      this.activeSaveOps.delete(build);
    }
    if (saveOpId) {
      if (final.state === "complete") {
        this.broadcastSave(saveOpId, {
          build,
          done: final.done ?? lastSaveDone,
          total: final.total ?? lastSaveTotal,
          state: "complete",
        });
      } else if (final.state === "cancelled") {
        this.broadcastSave(saveOpId, { build, done: lastSaveDone, total: lastSaveTotal, state: "cancelled" });
      } else if (final.state === "error") {
        this.broadcastSave(saveOpId, {
          build,
          done: lastSaveDone,
          total: lastSaveTotal,
          state: "error",
          error: final.error,
        });
      }
    }
    if (!automatic || final.state !== "error") this.set(build, final);
  }
  cancel(build: string) { this.tasks.get(build)?.abort(); }
}
