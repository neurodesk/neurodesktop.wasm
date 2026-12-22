import type { KernelHandle } from "unkernel/web";
import type { CvmfsActivity } from "./cvmfs/activity.ts";
import type { Cvmfs } from "./cvmfs/filesystem.ts";
import { GuestArchives, matchesActiveArch } from "./archives/guest.ts";
import { fileArchive, RemoteArchive } from "./archives/image.ts";
import { ArchiveStorage } from "./archives/storage.ts";

import { activeImage } from "./archives/overlay.ts";
import { ArchiveSource, hasIndexedArchive, loadArchiveIndex } from "./archives/source.ts";
import type { Mirror } from "./archives/mirrors.ts";
type Mode = "auto" | "CVMFS" | "stream" | "local";
const archiveRetryMs = 5 * 60_000;
export type DownloadState = "idle" | "planning" | "downloading" | "cancelling" | "complete" | "cancelled" | "error";
export interface DownloadStatus {
  build: string; state: DownloadState; done: number; total: number; error: string;
  mode: Mode; saved: boolean; mirror?: Mirror;
}

export class ContainerDownloads {
  private guest?: GuestArchives;
  private readonly activity?: CvmfsActivity;
  private readonly storage = ArchiveStorage.open().catch(() => undefined);
  private readonly remote = new Map<string, RemoteArchive>();
  private readonly tasks = new Map<string, AbortController>();
  private readonly statuses = new Map<string, DownloadStatus>();
  private readonly listeners = new Set<(status: DownloadStatus) => void>();

  constructor(activity?: CvmfsActivity) { this.activity = activity; }

  private readonly opening = new Map<string, Promise<string>>();
  private readonly retryAfter = new Map<string, number>();
  private readonly preferred = new Map<string, Mirror>();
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

  async resolveContainerRoot(build: string, cvmfsFallback: string): Promise<string> {
    const guest = this.guest;
    if (!guest || !matchesActiveArch(build)) return cvmfsFallback;
    if (this.status(build).mode === "CVMFS") return cvmfsFallback;
    const existing = guest.mountedPath(build);
    if (existing) return existing;
    try {
      await this.resolve(build);
      return guest.mountedPath(build) ?? cvmfsFallback;
    } catch {
      return cvmfsFallback;
    }
  }

  async connect(vm: KernelHandle, fs: Cvmfs) {
    this.guest = new GuestArchives(vm);
    const storage = await this.storage;
    if (!storage) return;
    for await (const build of storage.builds()) {
      if (!matchesActiveArch(build)) continue;
      try {
        const info = await storage.info(build);
        if (!info) continue;
        if (!info.state.complete) {
          this.set(build, { state: "cancelled", done: info.file.size, total: info.state.size });
          continue;
        }
        this.set(build, { saved: true, total: info.file.size });
        if (!info.state.enabled) this.set(build, { mode: "CVMFS" });
        if (info.state.enabled) {
          await fs.getattr(`/containers/${build}/${build}.simg`);
          await this.guest.use(build, fileArchive(info.file));
          this.set(build, { state: "complete", mode: "local", done: info.file.size });
        }
      } catch (error) { this.set(build, { state: "error", error: String(error) }); }
    }
  }
  disconnect() { this.guest = undefined; }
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
    if (!guest || this.tasks.has(build) || !matchesActiveArch(build)) return;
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
    const previous = this.status(build);
    let final: Partial<DownloadStatus>;
    try {
      if (!automatic) this.set(build, { state: "planning", error: "" });
      const storage = await this.storage;
      const chosen = new ArchiveSource(build, mirror);
      if (action === "cvmfs") {
        await guest.release(build);
        this.remote.delete(build);
        this.set(build, { mode: "CVMFS" });
        if (previous.saved) await storage?.enable(build, false);
        final = { state: "idle", mode: "CVMFS" };
      } else if (action === "stream") {
        const source = await RemoteArchive.open(chosen, job.signal, this.activity);
        job.signal.throwIfAborted();
        await guest.use(build, source);
        this.remote.set(build, source);
        final = { state: "complete", mode: "stream", mirror, total: source.size, error: "" };
      } else {
        if (!storage) throw new Error("Browser storage is unavailable for saving an archive.");
        if (file && file.name !== build + ".simg") throw new Error(`Select ${build}.simg for this build.`);
        const source = this.remote.get(build);
        if (file && source) throw new Error("Switch to CVMFS before importing a different file.");
        let last = -Infinity;
        const saved = await storage.save(build, source?.source ?? chosen, job.signal, (done, total) => {
          if (done < total && performance.now() - last < 180) return;
          last = performance.now();
          this.set(build, { state: "downloading", done, total });
        }, file, source);
        this.set(build, { saved: true });
        if (source) {
          guest.localize(build, fileArchive(saved));
          void source.ranges.clear().catch(() => {});
        } else await guest.use(build, fileArchive(saved));
        this.remote.delete(build);
        await storage.enable(build, true);
        final = { state: "complete", mode: "local", total: saved.size, done: saved.size };
      }
    } catch (error) {
      final = job.signal.aborted ? { state: "cancelled" } : { state: "error", error: error instanceof TypeError && /fetch/i.test(error.message)
        ? "The archive mirror could not be reached. Download the .simg and choose the file below."
        : (error as Error).message || String(error) };
    } finally { this.tasks.delete(build); }
    if (!automatic || final.state !== "error") this.set(build, final);
  }
  cancel(build: string) { this.tasks.get(build)?.abort(); }
}
