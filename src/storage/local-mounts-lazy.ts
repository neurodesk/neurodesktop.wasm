import { createBrowserFolderPicker } from "./folder-picker.ts";
import type {
  FolderPicker,
  LocalFolderEntry,
  LocalMountEvent,
  LocalMountInfo,
  LocalMountsHost,
  LocalMountsLike,
  MountAccess,
  MountableRuntime,
} from "./local-mount-types.ts";
import {
  hasSavedMountHandles,
  MOUNT_HANDLES_CHANNEL_NAME,
  MOUNT_HANDLES_DB_NAME,
} from "./mount-handles-schema.ts";

export type LocalMountsModule = typeof import("./local-mounts.ts");

export interface LazyLocalMountsOptions {
  picker?: FolderPicker;
  loader?: () => Promise<LocalMountsModule>;
  probe?: () => Promise<boolean>;
  dbName?: string;
}

/**
 * Dependency-light lazy facade around `LocalMounts` for `jupyter.html`.
 *
 * Keeps `local-mounts.ts`, `mount-handles.ts`, `folder.ts`, and `file-list-fs.ts`
 * out of `jupyter.html`'s initial static bundle on cold profiles with zero remembered
 * folders, while:
 * - calling `picker.pick("read")` synchronously in the user click gesture before loading,
 * - auto-loading and restoring on startup whenever IndexedDB has remembered handles,
 * - listening on `BroadcastChannel` pre-load so folders saved in sibling tabs appear seamlessly,
 * - replaying the latest container runtime (guarded by an epoch) when loaded.
 */
export class LazyLocalMounts implements LocalMountsLike {
  private readonly host: LocalMountsHost;
  private readonly picker: FolderPicker;
  private readonly loader: () => Promise<LocalMountsModule>;
  private readonly probeFn: () => Promise<boolean>;
  private readonly dbName: string;
  private readonly listeners = new Set<(event: LocalMountEvent, all: LocalMountInfo[]) => void>();
  private instance: InstanceType<LocalMountsModule["LocalMounts"]> | undefined;
  private loadPromise: Promise<InstanceType<LocalMountsModule["LocalMounts"]>> | undefined;
  private probePromise: Promise<boolean> | undefined;
  private unsubInstance: (() => void) | undefined;
  private preloadChannel: BroadcastChannel | undefined;
  private currentRuntime: MountableRuntime | undefined;
  private runtimeEpoch = 0;
  private restoreAllowed = false;
  private pendingBroadcastRestore = false;
  private disposed = false;

  constructor(host: LocalMountsHost, options: LazyLocalMountsOptions = {}) {
    this.host = host;
    this.picker = options.picker ?? createBrowserFolderPicker();
    this.loader = options.loader ?? (() => import("./local-mounts.ts"));
    this.dbName = options.dbName ?? MOUNT_HANDLES_DB_NAME;
    this.probeFn = options.probe ?? (() => hasSavedMountHandles(this.dbName));

    // Subscribe to cross-tab updates BEFORE any startup probe so a folder saved in a
    // sibling tab while unloaded triggers automatic load + restore without a gap —
    // while strictly deferring any auto-mount until startup `restore()` runs AFTER OPFS.
    if (typeof BroadcastChannel !== "undefined") {
      try {
        this.preloadChannel = new BroadcastChannel(MOUNT_HANDLES_CHANNEL_NAME);
        this.preloadChannel.onmessage = (event) => {
          if (this.disposed || this.instance) return;
          const data = event.data as { dbName?: string } | undefined;
          if (!data || data.dbName !== this.dbName) return;
          if (!this.restoreAllowed) {
            this.pendingBroadcastRestore = true;
            return;
          }
          void this.ensureLoaded()
            .then((mgr) => mgr.restore())
            .catch(() => {});
        };
      } catch {
        this.preloadChannel = undefined;
      }
    }
  }

  get capability(): "fsa" | "file-list" | "none" {
    return this.picker.capability;
  }

  /** True once the full `LocalMounts` implementation has been loaded. */
  get loaded(): boolean {
    return Boolean(this.instance);
  }

  /**
   * Starts the lightweight IndexedDB probe early; if saved handles exist, begins
   * loading `local-mounts.ts` in parallel with OPFS startup restore.
   */
  prewarm(): void {
    if (this.disposed || this.instance || this.loadPromise) return;
    void this.runProbe()
      .then((hasAny) => {
        if (hasAny && !this.disposed) {
          void this.ensureLoaded().catch(() => {});
        }
      })
      .catch(() => {});
  }

  private runProbe(): Promise<boolean> {
    if (this.instance) return Promise.resolve(true);
    if (!this.probePromise) {
      let settled = false;
      let tracked!: Promise<boolean>;
      tracked = (async () => {
        try {
          return await this.probeFn();
        } catch {
          return true;
        } finally {
          settled = true;
          if (this.probePromise === tracked) this.probePromise = undefined;
        }
      })();
      if (!settled) this.probePromise = tracked;
      return tracked;
    }
    return this.probePromise;
  }

  private closePreloadChannel(): void {
    try {
      this.preloadChannel?.close();
    } catch {}
    this.preloadChannel = undefined;
  }

  async ensureLoaded(): Promise<InstanceType<LocalMountsModule["LocalMounts"]>> {
    if (this.disposed) {
      throw new Error("Local folder manager has been disposed.");
    }
    if (this.instance) return this.instance;
    if (!this.loadPromise) {
      let failed = false;
      let tracked!: Promise<InstanceType<LocalMountsModule["LocalMounts"]>>;
      tracked = (async () => {
        try {
          const mod = await this.loader();
          if (this.disposed) {
            throw new Error("Local folder manager was disposed while loading.");
          }
          const mgr = new mod.LocalMounts(this.host, this.picker);
          // Wire forwarding listeners BEFORE closing the preload channel or attaching runtime
          // so zero events are dropped and unsubscribe-before-load is honored.
          this.unsubInstance = mgr.onChange((event, all) => {
            for (const listener of [...this.listeners]) {
              try {
                listener(event, all);
              } catch {}
            }
          });
          this.instance = mgr;
          this.closePreloadChannel();
          const rt = this.currentRuntime;
          const epoch = this.runtimeEpoch;
          if (rt && !this.disposed) {
            await mgr.attachRuntime(rt);
            if (epoch !== this.runtimeEpoch && !this.disposed) {
              await mgr.attachRuntime(this.currentRuntime);
            }
          }
          return mgr;
        } catch (err) {
          failed = true;
          // Clear single-flight promise on import error so subsequent attempts retry cleanly.
          if (this.loadPromise === tracked) this.loadPromise = undefined;
          throw err;
        }
      })();
      if (!failed) this.loadPromise = tracked;
      return await tracked;
    }
    return await this.loadPromise;
  }

  list(): LocalMountInfo[] {
    return this.instance ? this.instance.list() : [];
  }

  entries(): LocalFolderEntry[] {
    return this.instance ? this.instance.entries() : [];
  }

  get(name: string): LocalMountInfo | undefined {
    return this.instance?.get(name);
  }

  getHandle(name: string): FileSystemDirectoryHandle | undefined {
    return this.instance?.getHandle(name);
  }

  onChange(listener: (event: LocalMountEvent, all: LocalMountInfo[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async restore(): Promise<LocalFolderEntry[]> {
    if (this.disposed) return [];
    this.restoreAllowed = true;
    const hadBroadcast = this.pendingBroadcastRestore;
    this.pendingBroadcastRestore = false;
    if (this.instance) {
      return await this.instance.restore();
    }
    const hasAny = hadBroadcast || (await this.runProbe());
    if (!hasAny || this.disposed) return [];
    const mgr = await this.ensureLoaded();
    return await mgr.restore();
  }

  /**
   * Opens the browser folder picker synchronously in the trusted click gesture BEFORE
   * awaiting any chunk load, so slow/uncached chunk fetches can never expire transient
   * user activation and cancelling a default read-only picker avoids loading the chunk.
   * For explicit read-write mounts (e.g. Shift+click), preloads `LocalMounts` in parallel
   * with the picker so `requestPermission({ mode: "readwrite" })` keeps user activation.
   */
  async mount(access: MountAccess = "read"): Promise<LocalMountInfo | undefined> {
    if (this.picker.capability === "none") {
      throw new Error("This browser does not support local folder selection.");
    }
    const parallelLoad = access === "readwrite" && !this.instance ? this.ensureLoaded() : undefined;
    parallelLoad?.catch(() => {});
    const picked = await this.picker.pick("read");
    if (!picked) return undefined;
    const mgr = await (parallelLoad ?? this.ensureLoaded());
    return await mgr.mountPicked(picked, access);
  }

  reconnect(savedId: string): Promise<LocalMountInfo> {
    if (this.instance) {
      // Delegate synchronously with zero extra await hop so requestPermission keeps activation.
      return this.instance.reconnect(savedId);
    }
    return this.ensureLoaded().then((mgr) => mgr.reconnect(savedId));
  }

  forget(savedId: string): Promise<void> {
    if (this.instance) {
      return this.instance.forget(savedId);
    }
    return this.ensureLoaded().then((mgr) => mgr.forget(savedId));
  }

  allowWrites(name: string): Promise<LocalMountInfo> {
    if (this.instance) {
      return this.instance.allowWrites(name);
    }
    return this.ensureLoaded().then((mgr) => mgr.allowWrites(name));
  }

  unmount(name: string): Promise<void> {
    if (this.instance) {
      return this.instance.unmount(name);
    }
    return this.ensureLoaded().then((mgr) => mgr.unmount(name));
  }

  requestExportHandle(name: string, expectedMountId?: number): Promise<FileSystemDirectoryHandle> {
    if (this.instance) {
      return this.instance.requestExportHandle(name, expectedMountId);
    }
    return this.ensureLoaded().then((mgr) => mgr.requestExportHandle(name, expectedMountId));
  }

  async attachRuntime(rt: MountableRuntime | undefined): Promise<void> {
    this.currentRuntime = rt;
    const epoch = ++this.runtimeEpoch;
    if (!this.instance) {
      // Do not trigger lazy loading just because a container VM booted or stopped.
      return;
    }
    if (epoch === this.runtimeEpoch) {
      await this.instance.attachRuntime(rt);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.currentRuntime = undefined;
    this.runtimeEpoch++;
    this.closePreloadChannel();
    this.unsubInstance?.();
    this.unsubInstance = undefined;
    this.listeners.clear();
    this.instance?.dispose();
    this.instance = undefined;
  }
}
