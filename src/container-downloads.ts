import type { DiskCache } from "./cvmfs/cache.ts";
import type { ContainerPlan, Cvmfs } from "./cvmfs/filesystem.ts";

export type DownloadState = "idle" | "planning" | "downloading" | "cancelling" | "complete" | "cancelled" | "error";

export interface DownloadStatus {
  build: string;
  state: DownloadState;
  /** Objects already saved in browser storage. */
  done: number;
  /** Objects in the container plan, once the signed catalogs have been read. */
  total: number;
  files: number;
  bytes: number;
  error: string;
}

const UPDATE_INTERVAL_MS = 180;

/**
 * Inspect the selected build and run user-requested downloads. Keep the
 * selected plan and interrupted downloads so resuming skips the catalog walk.
 */
export class ContainerDownloads {
  private fs: Cvmfs | undefined;
  private unavailable = "Connecting to the signed repository…";
  private readonly plans = new Map<string, ContainerPlan>();
  private inspection?: AbortController;
  private selection?: ContainerPlan;
  private readonly tasks = new Map<string, AbortController>();
  private readonly statuses = new Map<string, DownloadStatus>();
  private readonly listeners = new Set<(status: DownloadStatus) => void>();

  constructor(private readonly storage: Promise<DiskCache | undefined>, private readonly storageError: () => string) {}

  connect(fs: Cvmfs) { this.fs = fs; }
  disconnect() { this.fs = undefined; this.unavailable = "CVMFS is unavailable in this session."; }

  /** Why downloads cannot start yet, or an empty string. */
  async blocked(): Promise<string> {
    if (!(await this.storage)) return this.storageError() || "Browser storage is unavailable.";
    return this.fs ? "" : this.unavailable;
  }

  subscribe(listener: (status: DownloadStatus) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  status(build: string): DownloadStatus {
    return this.statuses.get(build) ?? { build, state: "idle", done: 0, total: 0, files: 0, bytes: 0, error: "" };
  }

  get active(): string[] { return Array.from(this.tasks.keys()); }
  running(build: string) { return this.tasks.has(build); }

  private set(build: string, change: Partial<DownloadStatus>) {
    const status = { ...this.status(build), ...change };
    this.statuses.set(build, status);
    for (const listener of this.listeners) listener(status);
  }

  stopInspecting() {
    this.inspection?.abort();
    this.inspection = undefined;
  }

  async inspect(build: string) {
    this.stopInspecting();
    if (this.status(build).state !== "idle" || !this.fs) return;
    const controller = this.inspection = new AbortController();
    const { signal } = controller;
    try {
      const disk = await this.storage;
      if (!disk || signal.aborted) return;
      const plan = this.selection?.build === build ? this.selection : await this.fs.planContainer(build, signal);
      const stored = new Set(await disk.keys());
      if (signal.aborted || this.status(build).state !== "idle") return;
      this.selection = plan;
      let done = 0;
      for (const key of plan.objects.keys()) if (stored.has(key)) done++;
      this.set(build, { done, total: plan.objects.size, files: plan.files, bytes: plan.bytes,
        state: done === plan.objects.size ? "complete" : "idle" });
    } catch {
      // Launching and downloading remain available when inspection is interrupted.
      // A user-initiated download reports any catalog or storage error itself.
    }
  }

  /** Start or resume a download. Concurrent requests for one build share a task. */
  async start(build: string): Promise<void> {
    if (this.tasks.has(build)) return;
    this.stopInspecting();
    const controller = new AbortController();
    this.tasks.set(build, controller);
    const { signal } = controller;
    try {
      this.set(build, { state: "planning", error: "" });
      const reason = await this.blocked();
      const fs = this.fs;
      if (reason || !fs) throw new Error(reason);
      let plan = this.plans.get(build) ?? (this.selection?.build === build ? this.selection : undefined);
      if (!plan) {
        plan = await fs.planContainer(build, signal);
      }
      this.plans.set(build, plan);
      signal.throwIfAborted();
      const total = plan.objects.size;
      this.set(build, { state: "downloading", total, files: plan.files, bytes: plan.bytes });
      let last = -Infinity;
      await fs.downloadContainer(plan, signal, done => {
        if (signal.aborted) return;
        const now = performance.now();
        if (done < total && now - last < UPDATE_INTERVAL_MS) {
          this.statuses.get(build)!.done = done;
          return;
        }
        last = now;
        this.set(build, { done });
      });
      this.plans.delete(build);
      this.tasks.delete(build);
      this.set(build, { state: "complete", done: total });
    } catch (error) {
      this.tasks.delete(build);
      if (signal.aborted) this.set(build, { state: "cancelled" });
      else this.set(build, { state: "error", error: error instanceof Error ? error.message : String(error) });
    }
  }

  cancel(build: string) {
    const task = this.tasks.get(build);
    if (!task || task.signal.aborted) return;
    task.abort();
    this.set(build, { state: "cancelling" });
  }
}
