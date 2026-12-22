import type { Pty } from "unkernel";
import type { CatalogTool } from "../../jupyter/src/bridge.ts";
import type { Workspace } from "../app/files.ts";
import type { AppInfo } from "../app/gui-apps.ts";
import type { PythonKernel } from "../container/kernel.ts";
import type { ModuleSystem } from "../container/modules.ts";
import type { Build, ContainerRuntime } from "../container/runtime.ts";
import type { TrafficStats } from "../container/traffic.ts";
import type { DiskCache } from "../cvmfs/cache.ts";
import type { LocalMountsLike } from "../storage/local-mount-types.ts";

export const DEFAULT_CONTAINER = "fsl";

export interface JupyterRuntimeSessionHost {
  workspace: Workspace;
  localMounts: LocalMountsLike;
  displayWanted: boolean;
  initialContainer: string;
  initialDisplaySize: () => { width: number; height: number };
  onTraffic: (stats: TrafficStats) => void;
  onStatus: (text: string, state?: "" | "ready" | "failed") => void;
  onStopVmVisible: (visible: boolean) => void;
  onCatalogLoaded: (tools: Map<string, Build[]>, selectedContainer: string) => string;
  onDisposeDisplayHost: () => void;
  errorText: (error: unknown) => string;
}

const loadRuntimeHost = () => import("./runtime-host.ts");

/**
 * Owns `jupyter.html`'s lazy Linux VM / CVMFS runtime lifecycle, catalog cache,
 * `apps.json` metadata cache, module system, active kernels/terminals, and epoch guards.
 */
export class JupyterRuntimeSession {
  private readonly host: JupyterRuntimeSessionHost;
  readonly activeKernels = new Set<PythonKernel>();
  readonly activeTerminals = new Set<Pty>();

  selectedContainer: string;
  catalog: Map<string, Build[]> | undefined;
  private runtimePromise: Promise<ContainerRuntime> | undefined;
  private runningRuntime: ContainerRuntime | undefined;
  private activeDiskCache: DiskCache | undefined;
  private moduleSystem: ModuleSystem | undefined;
  private appsInfo: Record<string, AppInfo> = {};
  private appsInfoLoaded = false;
  private appsInfoPromise: Promise<Record<string, AppInfo>> | undefined;
  private runtimeEpoch = 0;
  private _stopCount = 0;

  constructor(host: JupyterRuntimeSessionHost) {
    this.host = host;
    this.selectedContainer = host.initialContainer || DEFAULT_CONTAINER;
  }

  /** Monotonic counter incremented synchronously on every `stopRuntime()` call. */
  get stopCount(): number {
    return this._stopCount;
  }

  get currentRuntime(): ContainerRuntime | undefined {
    return this.runningRuntime;
  }

  get diskCache(): DiskCache | undefined {
    return this.activeDiskCache;
  }

  get loadedAppsInfo(): Record<string, AppInfo> {
    return this.appsInfo;
  }

  async ensureRuntime(expectedStopCount?: number): Promise<ContainerRuntime> {
    if (expectedStopCount !== undefined && this._stopCount !== expectedStopCount) {
      throw new Error("Container runtime was stopped during session startup.");
    }
    if (this.runtimePromise) return this.runtimePromise;
    const epoch = ++this.runtimeEpoch;
    this.host.onStatus("Booting Linux & CVMFS…");
    this.host.onStopVmVisible(true);
    const started = performance.now();
    const promise = (async () => {
      const { bootJupyterRuntime } = await loadRuntimeHost();
      const { runtime: run, disk, tools } = await bootJupyterRuntime({
        workspace: this.host.workspace,
        localMounts: this.host.localMounts,
        onTraffic: this.host.onTraffic,
        isCancelled: () => epoch !== this.runtimeEpoch,
        display: this.host.displayWanted,
        displaySize: this.host.displayWanted ? this.host.initialDisplaySize() : undefined,
      });
      if (epoch !== this.runtimeEpoch) {
        await run.stop().catch(() => {});
        disk?.close();
        throw new Error("Container runtime startup was cancelled.");
      }
      this.runningRuntime = run;
      this.activeDiskCache = disk;
      this.populateCatalog(tools);
      const elapsed = ((performance.now() - started) / 1000).toFixed(1);
      const laggingRev = run.cvmfs.laggingMirrors[0]?.revision;
      this.host.onStatus(
        run.cvmfs.mode === "offline"
          ? `Offline (cached CVMFS r${run.cvmfs.snapshot.revision}) · ${elapsed}s`
          : run.cvmfs.mode === "cached-lagging"
            ? `Cached CVMFS r${run.cvmfs.snapshot.revision} (mirrors at r${laggingRev ?? "?"}) · ${elapsed}s`
            : `Linux ready · CVMFS r${run.cvmfs.snapshot.revision} (${elapsed}s)`,
        "ready",
      );
      return run;
    })();
    this.runtimePromise = promise;
    promise.catch((error) => {
      if (epoch === this.runtimeEpoch) {
        this.runtimePromise = undefined;
        this.runningRuntime = undefined;
        this.host.onStopVmVisible(false);
        this.host.onStatus(`VM failed: ${this.host.errorText(error)}`, "failed");
      }
    });
    return promise;
  }

  populateCatalog(tools: Map<string, Build[]>): void {
    this.catalog = tools;
    this.selectedContainer = this.host.onCatalogLoaded(tools, this.selectedContainer);
  }

  async stopRuntime(): Promise<void> {
    this._stopCount++;
    const stopEpoch = ++this.runtimeEpoch;
    const run = this.runningRuntime;
    const disk = this.activeDiskCache;
    const pending = this.runtimePromise;
    this.runtimePromise = undefined;
    this.runningRuntime = undefined;
    this.activeDiskCache = undefined;
    this.host.onDisposeDisplayHost();
    await this.host.localMounts.attachRuntime(undefined);
    this.moduleSystem = undefined;
    this.appsInfo = {};
    this.appsInfoLoaded = false;
    this.appsInfoPromise = undefined;
    this.host.onStopVmVisible(false);
    for (const kernel of this.activeKernels) {
      try {
        kernel.shutdown();
      } catch {}
    }
    this.activeKernels.clear();
    for (const pty of this.activeTerminals) {
      try {
        pty.kill("HUP");
      } catch {}
    }
    this.activeTerminals.clear();
    this.host.onStatus("Stopping Linux VM…");
    try {
      if (run) await run.stop();
      else if (pending) await pending.then((r) => r.stop(), () => {});
    } finally {
      disk?.close();
      if (stopEpoch === this.runtimeEpoch) this.host.onStatus("Container runtime idle");
    }
  }

  async ensureAppsInfo(run: ContainerRuntime): Promise<Record<string, AppInfo>> {
    if (this.appsInfoLoaded && this.runningRuntime === run) {
      return this.appsInfo;
    }
    if (!this.appsInfoPromise) {
      const pending = loadRuntimeHost().then(({ loadAppsInfo }) => loadAppsInfo(run));
      this.appsInfoPromise = pending;
      pending.then(
        (loaded) => {
          if (this.runningRuntime === run && this.appsInfoPromise === pending) {
            this.appsInfo = loaded;
            this.appsInfoLoaded = true;
          }
        },
        () => {
          if (this.appsInfoPromise === pending) this.appsInfoPromise = undefined;
        },
      );
    }
    const loaded = await this.appsInfoPromise;
    if (this.runningRuntime !== run) {
      throw new Error("Container runtime was stopped while loading application metadata.");
    }
    this.appsInfo = loaded;
    this.appsInfoLoaded = true;
    return loaded;
  }

  async getModuleSystem(run: ContainerRuntime): Promise<ModuleSystem> {
    try {
      await this.ensureAppsInfo(run);
    } catch {
      // Transient CVMFS/network error; leave appsInfoLoaded false so later calls retry.
    }
    if (this.runningRuntime !== run) {
      throw new Error("Container runtime was stopped during terminal startup.");
    }
    if (!this.moduleSystem) {
      const { ModuleSystem } = await import("../container/modules.ts");
      if (this.runningRuntime !== run) {
        throw new Error("Container runtime was stopped during terminal startup.");
      }
      this.moduleSystem = new ModuleSystem(run, {
        files: this.host.workspace,
        info: (tool) => this.appsInfo[`${tool}_arm64`],
      });
    }
    return this.moduleSystem;
  }

  resolveKnownBuild(requested?: string): string | undefined {
    if (!this.catalog) return undefined;
    const target = requested?.trim() || this.selectedContainer || DEFAULT_CONTAINER;
    if (this.catalog.has(target)) {
      const builds = this.catalog.get(target)!;
      if (builds.length > 0) return builds[0].id;
    }
    for (const builds of this.catalog.values()) {
      const exact = builds.find((b) => b.id === target);
      if (exact) return exact.id;
    }
    return undefined;
  }

  async resolveBuild(requested?: string): Promise<string> {
    const run = await this.ensureRuntime();
    const tools = this.catalog ?? (await run.tools());
    if (!this.catalog && this.runningRuntime === run) this.populateCatalog(tools);
    const target = requested?.trim() || this.selectedContainer || DEFAULT_CONTAINER;
    if (tools.has(target)) {
      const builds = tools.get(target)!;
      if (builds.length > 0) return builds[0].id;
    }
    for (const builds of tools.values()) {
      const exact = builds.find((b) => b.id === target);
      if (exact) return exact.id;
    }
    throw new Error(`Container "${target}" has no arm64 build on CVMFS.`);
  }

  async listCatalog(): Promise<CatalogTool[]> {
    const run = await this.ensureRuntime();
    await this.getModuleSystem(run);
    const tools = this.catalog ?? (await run.tools());
    if (!this.catalog && this.runningRuntime === run) this.populateCatalog(tools);
    const list: CatalogTool[] = [];
    for (const [tool, builds] of tools) {
      if (!builds.length) continue;
      const meta = this.appsInfo[`${tool}_arm64`];
      list.push({
        tool,
        latestBuild: builds[0].id,
        latestVersion: builds[0].version,
        builds: builds.map((b) => ({ id: b.id, version: b.version, date: b.date })),
        description: meta?.description?.replace(/\s+/g, " ").trim(),
        categories: meta?.categories?.filter(Boolean) ?? [],
      });
    }
    return list;
  }

  async listeningPorts(): Promise<number[]> {
    if (!this.runningRuntime) return [];
    try {
      return await this.runningRuntime.listeningPorts();
    } catch {
      return [];
    }
  }
}
