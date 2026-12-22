import type { SqlJsStatic } from "sql.js";
import type { Fs, HostCommand, KernelHandle, Pty, Subprocess } from "unkernel";
import type { DiskCache } from "../cvmfs/cache.ts";
import { Cvmfs } from "../cvmfs/filesystem.ts";
import { isLinuxEmu } from "../engine.ts";
import type { KernelHandle as LinuxEmuHandle } from "../linuxemu/types.ts";
import { masterKey, mirrors, mountPath, repository } from "../repository.ts";
import type { WorkspaceMemoryFs } from "../storage/memory-fs.ts";
import { RuntimeArchives } from "./archives.ts";
import { installNiimathGzip, mountNiimathGzip, niimathBuild } from "./niimath-gzip.ts";
import { parseArgv, X_BINDS, X_SHARE_SETUP, X_UNBINDS, xDisplayEnv } from "./x-env.ts";
import type { XServer, XServerOptions } from "./xserver.ts";

/** Guest directory holding the workspace; every container sees it at /data. */
const WORK = "/work";

export type ContainerRootSource = "local" | "stream" | "cvmfs";

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Workspace paths the command created or changed. */
  changed: string[];
  milliseconds: number;
}

export interface StreamRunOptions {
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface StreamRunResult {
  exitCode: number | null;
  milliseconds: number;
  aborted: boolean;
}

export interface LaunchOptions {
  /** Optional async pre-spawn validation run after container root & X11 startup. */
  beforeSpawn?: () => Promise<void> | void;
  /** Optional synchronous check invoked immediately before/after `vm.spawn` with zero awaits between. */
  assertReady?: () => void;
  /** Optional async post-spawn validation (e.g. re-statting a mounted file); kills `proc` on failure. */
  afterSpawn?: () => Promise<void> | void;
}

export interface RuntimeDisplayOptions extends XServerOptions {
  /**
   * Whether to export `DISPLAY=:0` in non-GUI commands (`run`, `process`, `shell`) even
   * before X11 has started. Defaults to `true` (`containers.html` terminals); set `false`
   * in JupyterLite so headless Python kernels and CLI tools only see `DISPLAY=:0` once X is running.
   */
  exportDisplayEnv?: boolean;
}

export interface RuntimeOptions {
  /** Boots a kernel with the given host mounts. Callers pick the web or Node SDK. */
  boot: (mounts: Record<string, Fs>) => Promise<KernelHandle>;
  sqlite: SqlJsStatic;
  /** The shared workspace, mounted at /data in every container. */
  workspace: WorkspaceMemoryFs;
  fetch?: typeof fetch;
  /** Optional IndexedDB object cache for CVMFS. */
  disk?: DiskCache;
  /**
   * Container root image source policy for newly prepared builds:
   * - `"cvmfs"` (default): always use signed CVMFS expanded directories.
   * - `"auto"`: prefer saved/streamed `.simg` SquashFS archives with prepare-time fallback to CVMFS.
   */
  containerSource?: "cvmfs" | "auto";
  /** Enables the on-demand X server for graphical container apps. */
  display?: RuntimeDisplayOptions;
}

export interface Build {
  /** The directory name under /containers. */
  id: string;
  tool: string;
  version: string;
  /** Build date, YYYY-MM-DD. */
  date: string;
}

// Current builds are tool_arm64_version_date; older ones tool_version_arm64_date.
const BUILD = /^([A-Za-z0-9][A-Za-z0-9_.+-]*)_(?:arm64_([A-Za-z0-9.+-]+)|([A-Za-z0-9.+-]+)_arm64)_(\d{8})$/;
const X86_BUILD = /^([A-Za-z0-9][A-Za-z0-9_.+-]*)_([A-Za-z0-9.+-]+)_(\d{8})$/;

/** The arm64 builds among CVMFS container names, by tool, newest first. */
export function arm64Builds(names: string[]): Map<string, Build[]> {
  const tools = new Map<string, Build[]>();
  for (const id of names) {
    const match = BUILD.exec(id);
    if (!match) continue;
    const [, tool, version, legacyVersion, date] = match;
    const builds = tools.get(tool) ?? [];
    builds.push({ id, tool, version: version ?? legacyVersion, date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}` });
    tools.set(tool, builds);
  }
  for (const builds of tools.values()) builds.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  return new Map([...tools].sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: "base" })));
}

/** The x86_64 builds among CVMFS container names (used when linuxemu is active), by tool, newest first. */
export function x86_64Builds(names: string[]): Map<string, Build[]> {
  const tools = new Map<string, Build[]>();
  for (const id of names) {
    if (BUILD.test(id)) continue;
    const match = X86_BUILD.exec(id);
    if (!match) continue;
    const [, tool, version, date] = match;
    const builds = tools.get(tool) ?? [];
    builds.push({ id, tool, version, date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}` });
    tools.set(tool, builds);
  }
  for (const builds of tools.values()) builds.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  return new Map([...tools].sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: "base" })));
}

function snapshot(workspace: WorkspaceMemoryFs, dir = "/", into = new Map<string, string>()): Map<string, string> {
  for (const name of workspace.list(dir)) {
    const path = `${dir === "/" ? "" : dir}/${name}`;
    const attr = workspace.stat(path);
    if (attr?.type === "dir") snapshot(workspace, path, into);
    else if (attr?.type === "file") into.set(path.slice(1), `${attr.size}:${attr.mtimeMs}`);
  }
  return into;
}

/**
 * Runs commands from Neurodesk containers without a desktop or Apptainer.
 *
 * The kernel boots unkernel's built-in busybox system. Each container's
 * image (from signed CVMFS or an opt-in streamed `.simg` SquashFS archive)
 * becomes an overlay chroot with /proc, /dev, a private /tmp and the shared
 * workspace at /data. Commands go through /.singularity.d/actions/exec, so
 * they see the same environment as `apptainer exec`.
 */
export class ContainerRuntime {
  readonly cvmfs: Cvmfs;
  readonly workspace: WorkspaceMemoryFs;
  /** True when the runtime was booted with a display for graphical apps. */
  readonly hasDisplay: boolean;
  private readonly vm: KernelHandle;
  private readonly fetcher: typeof fetch;
  private readonly displayOptions: RuntimeDisplayOptions | undefined;
  private readonly archives: RuntimeArchives;
  private readonly prepared = new Map<string, Promise<string>>();
  private readonly sources = new Map<string, ContainerRootSource>();
  private containerSourcePolicy: "cvmfs" | "auto";
  private xserverPromise: Promise<XServer> | undefined;
  private xserverInstance: XServer | undefined;
  private _displayEpoch = 0;
  private _stopEpoch = 0;
  private restartDisplayPromise: Promise<void> | undefined;
  private restartDisplayStopEpoch = -1;
  private stopped = false;

  private constructor(
    vm: KernelHandle,
    cvmfs: Cvmfs,
    workspace: WorkspaceMemoryFs,
    fetcher: typeof fetch,
    containerSourcePolicy: "cvmfs" | "auto",
    displayOptions: RuntimeDisplayOptions | undefined,
  ) {
    this.vm = vm;
    this.cvmfs = cvmfs;
    this.workspace = workspace;
    this.fetcher = fetcher;
    this.displayOptions = displayOptions;
    this.hasDisplay = displayOptions !== undefined;
    this.archives = new RuntimeArchives(vm, fetcher);
    this.containerSourcePolicy = containerSourcePolicy;
  }

  /** The underlying browser/Node kernel handle (used by the Display tab). */
  get kernel(): KernelHandle {
    return this.vm;
  }

  /** Returns the memoized lazy-loaded XServer controller (only loads `xserver.ts` on demand). */
  xserver(): Promise<XServer> {
    if (!this.displayOptions) return Promise.reject(new Error("This runtime has no display."));
    if (this.stopped) return Promise.reject(new Error("Container runtime has stopped."));
    if (this.xserverInstance) return Promise.resolve(this.xserverInstance);
    if (!this.xserverPromise) {
      const opts = this.displayOptions;
      this.xserverPromise = import("./xserver.ts").then(async ({ XServer: XServerCtor }) => {
        const instance = new XServerCtor(this.vm, { fetch: this.fetcher, ...opts });
        if (this.stopped) {
          await instance.dispose().catch(() => {});
          throw new Error("Container runtime has stopped.");
        }
        this.xserverInstance = instance;
        return instance;
      }).catch((error) => {
        this.xserverPromise = undefined;
        throw error;
      });
    }
    return this.xserverPromise;
  }

  /** Monotonically incremented whenever X11 is stopped, restarted, or the runtime stops. */
  get displayEpoch(): number {
    return this._displayEpoch;
  }

  /** Monotonically incremented whenever X11 or the runtime is explicitly stopped. */
  get stopEpoch(): number {
    return this._stopEpoch;
  }

  /** Stops the guest X server cleanly (returning it to idle) without stopping the Linux VM. */
  async stopDisplay(): Promise<void> {
    this._displayEpoch++;
    this._stopEpoch++;
    if (this.xserverInstance) {
      await this.xserverInstance.stop();
    } else if (this.xserverPromise) {
      await this.xserverPromise.then((x) => x.stop(), () => {});
    }
  }

  /** Cleanly stops and restarts the guest X server, coalescing overlapping restart calls. */
  restartDisplay(): Promise<void> {
    if (!this.hasDisplay) return Promise.reject(new Error("This runtime has no display."));
    if (this.stopped) return Promise.reject(new Error("Container runtime has stopped."));
    if (this.restartDisplayPromise && this.restartDisplayStopEpoch === this._stopEpoch) {
      return this.restartDisplayPromise;
    }
    const myStopEpoch = this._stopEpoch;
    this._displayEpoch++;
    const run = (async () => {
      const x = await this.xserver();
      if (this.stopped) throw new Error("Container runtime has stopped.");
      if (this._stopEpoch !== myStopEpoch) {
        throw new DOMException("Display restart cancelled by stop", "AbortError");
      }
      await x.restart();
    })().finally(() => {
      if (this.restartDisplayPromise === run) this.restartDisplayPromise = undefined;
    });
    this.restartDisplayStopEpoch = myStopEpoch;
    this.restartDisplayPromise = run;
    return run;
  }

  private env(forceDisplay = false): Record<string, string> {
    if (!this.hasDisplay) return { HOME: "/data" };
    const includeDisplay =
      forceDisplay || this.displayOptions?.exportDisplayEnv !== false || Boolean(this.xserverInstance?.running);
    return includeDisplay
      ? { HOME: "/data", ...xDisplayEnv(this.displayOptions?.appGpu) }
      : { HOME: "/data" };
  }

  static async start(options: RuntimeOptions): Promise<ContainerRuntime> {
    const [vmRes, cvmfsRes] = await Promise.allSettled([
      options.boot({ [WORK]: options.workspace }),
      Cvmfs.open({ repository, mirrors, masterKey, sqlite: options.sqlite, fetch: options.fetch, disk: options.disk }),
    ]);
    if (vmRes.status === "rejected" || cvmfsRes.status === "rejected") {
      if (cvmfsRes.status === "fulfilled") cvmfsRes.value.close();
      if (vmRes.status === "fulfilled") await vmRes.value.stop().catch(() => {});
      throw vmRes.status === "rejected" ? vmRes.reason : (cvmfsRes as PromiseRejectedResult).reason;
    }
    const vm = vmRes.value;
    const cvmfs = cvmfsRes.value;
    try {
      await vm.mount(mountPath, cvmfs, { readOnly: true, timeout: 60_000 });
      if (isLinuxEmu()) {
        // linuxemu mounts workspace directly at /data as well as /work
        await vm.mount("/data", options.workspace, { timeout: 60_000 });
      } else {
        // Folders mounted under the workspace later reach every container's /data.
        const shared = await vm.exec("mount", ["--make-rshared", WORK]);
        if (shared.exitCode !== 0) throw new Error(`Could not share the workspace: ${shared.stderr}`);
        if (options.display) {
          const xShare = await vm.exec("/bin/sh", ["-ec", X_SHARE_SETUP]);
          if (xShare.exitCode !== 0) throw new Error(`Could not prepare X11 share: ${xShare.stderr}`);
        }
      }
    } catch (error) {
      cvmfs.close();
      await vm.stop();
      throw error;
    }
    return new ContainerRuntime(
      vm,
      cvmfs,
      options.workspace,
      options.fetch ?? fetch,
      options.containerSource ?? "cvmfs",
      options.display,
    );
  }

  /** Updates the source policy for builds prepared after this call (cached roots stay immutable). */
  setContainerSource(policy: "cvmfs" | "auto"): void {
    this.containerSourcePolicy = policy;
  }

  /** Returns the backing image source used to prepare `build`, once prepared. */
  source(build: string): ContainerRootSource | undefined {
    return this.sources.get(build);
  }

  /** Returns true when CVMFS was mounted from the verified offline snapshot cache. */
  get offline(): boolean {
    return this.cvmfs.offline;
  }

  /** Pre-warms and pins lightweight CVMFS metadata needed to list/launch locally saved `.simg` builds offline. */
  async warmOfflineBuild(build?: string): Promise<void> {
    if (this.stopped || this.cvmfs.offline) return;
    await this.cvmfs.warmOfflineMetadata(build).catch(() => {});
  }

  /** Every native build (x86_64 for linuxemu, arm64 for unkernel) on the mounted revision, by tool, newest first. */
  async tools(): Promise<Map<string, Build[]>> {
    const entries = await this.cvmfs.readdir("/containers");
    if (!this.cvmfs.offline) {
      void this.cvmfs.warmOfflineMetadata().catch(() => {});
    }
    const names = entries.map((entry) => entry.name);
    return isLinuxEmu() ? x86_64Builds(names) : arm64Builds(names);
  }

  /** The command-line programs a build publishes (its commands.txt). */
  async commands(build: string): Promise<string[]> {
    const path = `/containers/${build}/commands.txt`;
    try {
      const size = (await this.cvmfs.getattr(path)).size ?? 0;
      const file = await this.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
      const text = new TextDecoder().decode(await file.read(0, Math.min(size, 1 << 20)));
      return [...new Set(text.split(/\s+/).filter((name) => /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(name)))].sort();
    } catch {
      return [];
    }
  }

  /** A build's README (Markdown from its recipe), beside the image or inside it. */
  async readme(build: string): Promise<Uint8Array | undefined> {
    for (const path of [`/containers/${build}/README.md`, `/containers/${build}/${build}.simg/README.md`]) {
      try {
        const size = (await this.cvmfs.getattr(path)).size ?? 0;
        const file = await this.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
        return await file.read(0, Math.min(size, 1 << 20));
      } catch {}
    }
    return undefined;
  }

  private readonly folderMounts = new Map<string, { unmount(): Promise<void> }>();

  /** Mounts a host file system at /data/`name` in every container. */
  async mountFolder(name: string, fs: Fs, options?: { readOnly?: boolean }): Promise<{ unmount(): Promise<void> }> {
    if (this.stopped) throw new Error("Container runtime has stopped.");
    if (!/^[^/\0]+$/.test(name) || name === "." || name === "..") throw new Error(`Invalid folder name: ${name}`);
    this.workspace.mkdirp(`/${name}`);
    const mount = await this.vm.mount(`${WORK}/${name}`, fs, {
      timeout: 60_000,
      readOnly: options?.readOnly,
    });
    this.folderMounts.set(name, mount);
    return mount;
  }

  /** Unmounts a previously mounted host folder from the guest VM. */
  async unmountFolder(name: string): Promise<void> {
    const mount = this.folderMounts.get(name);
    if (!mount) return;
    if (this.stopped) {
      this.folderMounts.delete(name);
      return;
    }
    await mount.unmount();
    this.folderMounts.delete(name);
  }

  private async prepareOverlay(build: string, lowerdir: string, statePath: string, hostGzip: boolean): Promise<void> {
    const result = await this.vm.exec("/bin/sh", ["-ec", `
      image=$1 state=$2
      if [ ! -x "$image/.singularity.d/actions/exec" ]; then
        echo "This build has no container image at $image." >&2
        exit 1
      fi
      cleanup() {
        rc=$?
        if [ "$rc" -ne 0 ]; then
          root="$state/root"
          umount -l "$root/usr/bin/kwbox" 2>/dev/null || true
          umount -l "$root/run/kw" 2>/dev/null || true
          ${this.hasDisplay ? X_UNBINDS : ""}
          umount -l "$root/data" 2>/dev/null || true
          umount -l "$root/tmp" 2>/dev/null || true
          umount -l "$root/dev" 2>/dev/null || true
          umount -l "$root/proc" 2>/dev/null || true
          umount -l "$root" 2>/dev/null || true
          umount -l "$state" 2>/dev/null || true
        fi
        exit "$rc"
      }
      trap cleanup EXIT
      mkdir -p "$state"
      mount -t tmpfs tmpfs "$state"
      mkdir "$state/upper" "$state/work" "$state/root"
      mount -t overlay overlay -o "lowerdir=$image,upperdir=$state/upper,workdir=$state/work" "$state/root"
      root=$state/root
      mkdir -p "$root/proc" "$root/dev" "$root/tmp" "$root/data"
      mount -t proc proc "$root/proc"
      mount --rbind /dev "$root/dev"
      mount -t tmpfs tmpfs "$root/tmp"
      mount --rbind ${WORK} "$root/data"
      ${this.hasDisplay ? X_BINDS : ""}
      ${hostGzip ? mountNiimathGzip : ""}
      # Host commands (createKernel commands) are links to kwbox in /run/kw/bin.
      if [ -d /run/kw/bin ] && [ -e /usr/bin/kwbox ]; then
        mkdir -p "$root/run/kw" "$root/usr/bin"
        mount --rbind /run/kw "$root/run/kw"
        [ -e "$root/usr/bin/kwbox" ] || : > "$root/usr/bin/kwbox"
        mount --bind /usr/bin/kwbox "$root/usr/bin/kwbox"
      fi
      trap - EXIT
    `, "sh", lowerdir, statePath]);
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || `Could not prepare ${build} (exit ${result.exitCode})`);
    }
  }

  private root(build: string): Promise<string> {
    if (this.stopped) return Promise.reject(new Error("Container runtime has stopped."));
    let root = this.prepared.get(build);
    if (!root) {
      root = (async () => {
        if (this.stopped) throw new Error("Container runtime has stopped.");
        if (!/^[A-Za-z0-9][A-Za-z0-9_.+-]*$/.test(build)) throw new Error(`Invalid container build: ${build}`);
        const cvmfsImage = `${mountPath}/containers/${build}/${build}.simg`;
        if (isLinuxEmu()) return cvmfsImage;
        const statePath = `/run/containers/${build}`;
        const hostGzip = build === niimathBuild && await installNiimathGzip(this.vm, "chroot");

        // Prepare-time `.simg` archive path:
        // 1) Always check locally saved OPFS `.simg` images first (under both `cvmfs` and `auto`).
        // 2) Only stream remote `.simg` ranges when `containerSourcePolicy === "auto"`.
        // SquashFS mounts outside `$state` at `/run/archives/<build>`; any prepare error
        // cleanly unmounts and falls back once to signed CVMFS.
        const mounted = await this.archives.mount(build, {
          allowRemoteStream: this.containerSourcePolicy === "auto",
        });
        if (mounted) {
          try {
            await this.prepareOverlay(build, mounted.lowerdir, statePath, hostGzip);
            this.sources.set(build, mounted.source);
            return `${statePath}/root`;
          } catch {
            await this.archives.release(build).catch(() => {});
          }
        }

        await this.prepareOverlay(build, cvmfsImage, statePath, hostGzip);
        this.sources.set(build, "cvmfs");
        return `${statePath}/root`;
      })();
      root.catch(() => this.prepared.delete(build));
      this.prepared.set(build, root);
    }
    return root;
  }

  /** Prepares a build's root file system and returns its path in the base system. */
  prepare(build: string): Promise<string> {
    return this.root(build);
  }

  /** Runs a shell script in the base system, outside every container. */
  system(script: string, args: string[] = [], signal?: AbortSignal): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    return this.vm.exec("/bin/sh", ["-ec", script, "sh", ...args], { signal });
  }

  /**
   * An interactive program in the base system, outside every container, on
   * a terminal. `script` is run by /bin/sh with `args`.
   */
  systemShell(cols: number, rows: number, script: string, args: string[] = [], env: Record<string, string> = {}): Promise<Pty> {
    const mergedEnv = this.hasDisplay
      ? { ...xDisplayEnv(this.displayOptions?.appGpu), ...env }
      : env;
    return this.vm.spawn("/bin/sh", ["-c", script, "sh", ...args], { cols, rows, env: mergedEnv });
  }

  /** Adds a guest program, `name`, that runs `handler` on the page (an unkernel host command). */
  addCommand(name: string, handler: HostCommand): Promise<void> {
    return this.vm.addCommand(name, handler);
  }

  /** Runs one command in /data and reports which workspace files it changed. */
  async run(build: string, argv: string[], signal?: AbortSignal): Promise<RunResult> {
    const root = await this.root(build);
    const before = snapshot(this.workspace);
    const started = performance.now();
    const result = isLinuxEmu()
      ? await (this.vm as unknown as LinuxEmuHandle).exec("/.singularity.d/actions/exec", ["/bin/sh", "-c", 'cd /data && exec "$@"', "sh", ...argv], {
        signal, env: this.env(), containerRoot: root,
      })
      : await this.vm.exec("chroot", [root, "/.singularity.d/actions/exec", "/bin/sh", "-c",
        'cd /data && exec "$@"', "sh", ...argv], { signal, env: this.env() });
    const changed = [...snapshot(this.workspace)].filter(([path, stamp]) => before.get(path) !== stamp).map(([path]) => path);
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, changed,
      milliseconds: performance.now() - started };
  }

  /**
   * Runs one command in /data with incremental stdout/stderr streaming and AbortSignal
   * cancellation (used by JupyterLite Tool Forms and the Pipeline Builder).
   */
  async runStreaming(build: string, argv: string[], options: StreamRunOptions = {}): Promise<StreamRunResult> {
    const started = performance.now();
    const signal = options.signal;
    const raceAbort = <T>(promise: Promise<T>): Promise<T> => {
      if (!signal) return promise;
      if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (val) => { signal.removeEventListener("abort", onAbort); resolve(val); },
          (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
        );
      });
    };

    if (signal?.aborted) {
      return { exitCode: 130, milliseconds: 0, aborted: true };
    }

    let root: string;
    try {
      root = await raceAbort(this.root(build));
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return { exitCode: 130, milliseconds: performance.now() - started, aborted: true };
      }
      throw err;
    }

    if (signal?.aborted) {
      return { exitCode: 130, milliseconds: performance.now() - started, aborted: true };
    }

    const spawnPromise = this.vm.spawn(
      "chroot",
      [root, "/.singularity.d/actions/exec", "/bin/sh", "-c", 'cd /data && exec "$@"', "sh", ...argv],
      { pty: false, env: this.env() },
    );
    let proc: Awaited<typeof spawnPromise>;
    try {
      proc = await raceAbort(spawnPromise);
    } catch (err) {
      // If spawn resolves after cancellation, immediately terminate the guest process.
      void spawnPromise.then((lateProc) => {
        try { lateProc.kill("KILL"); } catch {}
      }, () => {});
      if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return { exitCode: 130, milliseconds: performance.now() - started, aborted: true };
      }
      throw err;
    }

    let aborted = false;
    let killEscalation: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      aborted = true;
      try { proc.kill("TERM"); } catch {}
      killEscalation = setTimeout(() => {
        try { proc.kill("KILL"); } catch {}
      }, 2000);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const drainStream = async (
      stream: ReadableStream<Uint8Array>,
      cb?: (chunk: string) => void,
    ) => {
      const dec = new TextDecoder("utf-8");
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = dec.decode(value, { stream: true });
          if (text) cb?.(text);
        }
        const tail = dec.decode();
        if (tail) cb?.(tail);
      } catch {} finally {
        reader.releaseLock();
      }
    };

    try {
      const [exitCode] = await Promise.all([
        proc.ended.then(() => proc.exitCode, () => proc.exitCode ?? 1),
        drainStream(proc.stdout, options.onStdout),
        drainStream(proc.stderr, options.onStderr),
      ]);
      return { exitCode, milliseconds: performance.now() - started, aborted };
    } finally {
      if (killEscalation) clearTimeout(killEscalation);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Sends an HTTP request to a server listening on the guest's `port`. */
  fetchGuest(port: number, path: string, init?: RequestInit): Promise<Response> {
    return this.vm.fetch(`http://localhost:${port}${path}`, init);
  }

  /** TCP ports with a listening server in the guest (containers share its network). */
  async listeningPorts(): Promise<number[]> {
    const le = this.vm as unknown as LinuxEmuHandle;
    if (isLinuxEmu() && le.listPorts) return le.listPorts();
    const result = await this.vm.exec("cat", ["/proc/net/tcp", "/proc/net/tcp6"]);
    const ports = new Set<number>();
    for (const line of result.stdout.split("\n")) {
      const fields = line.trim().split(/\s+/);
      // local_address is ADDRESS:PORT in hex; state 0A is LISTEN.
      if (fields[3] === "0A") ports.add(parseInt(fields[1].split(":").pop()!, 16));
    }
    return [...ports].sort((a, b) => a - b);
  }

  /** A program in the container on pipes, for long-lived helpers such as a notebook kernel. */
  async process(build: string, argv: string[]): Promise<Subprocess> {
    const root = await this.root(build);
    if (isLinuxEmu()) {
      return (await (this.vm as unknown as LinuxEmuHandle).spawn("/.singularity.d/actions/exec", argv, {
        pty: false, env: this.env(), containerRoot: root,
      })) as unknown as Subprocess;
    }
    return this.vm.spawn("chroot", [root, "/.singularity.d/actions/exec", ...argv], { pty: false, env: this.env() });
  }

  /**
   * An interactive shell inside the container, starting in /data. `setup`
   * is shell code run first, after the image's environment (to extend PATH, say).
   */
  async shell(build: string, cols: number, rows: number, setup = ""): Promise<Pty> {
    const root = await this.root(build);
    const tool = build.split("_")[0];
    if (isLinuxEmu()) {
      return (await (this.vm as unknown as LinuxEmuHandle).spawn("/.singularity.d/actions/exec", [
        "/bin/sh", "-c",
        'cd /data; eval "$2"; export PS1="$1"; if command -v bash >/dev/null; then exec bash --norc -i; else exec sh -i; fi',
        "sh", `\\[\\e[36m\\]${tool}\\[\\e[0m\\]:\\w\\$ `, setup,
      ], { cols, rows, env: { HOME: "/data" }, containerRoot: root })) as unknown as Pty;
    }
    return this.vm.spawn("chroot", [root, "/.singularity.d/actions/exec", "/bin/sh", "-c",
      // The image's environment scripts set their own PS1, so set ours after them.
      'cd /data; eval "$2"; export PS1="$1"; if command -v bash >/dev/null; then exec bash --norc -i; else exec sh -i; fi',
      "sh", `\\[\\e[36m\\]${tool}\\[\\e[0m\\]:\\w\\$ `, setup], { cols, rows, env: this.env() });
  }

  /**
   * Starts a graphical app in the container, in `/data`, on the X server
   * (started first if needed). `exec` is the apps.json command prefix; `args`
   * are passed as positional arguments without shell interpolation.
   * Uses a spawned subprocess with bounded stdout/stderr tail capture so
   * noisy long-lived GUI sessions do not hit `exec()`'s output limit.
   */
  async launch(
    build: string,
    exec: string,
    args: string[] = [],
    options?: LaunchOptions,
  ): Promise<{ exited: Promise<RunResult>; kill: () => void }> {
    if (this.stopped) throw new Error("Container runtime has stopped.");
    if (!this.hasDisplay) throw new Error("This runtime has no display.");
    const execArgv = parseArgv(exec.trim());
    if (execArgv.length === 0) throw new Error("Graphical app command is empty.");

    const launchEpoch = this._displayEpoch;
    const x = await this.xserver();
    if (this.stopped) throw new Error("Container runtime has stopped.");
    if (this._displayEpoch !== launchEpoch) {
      throw new Error("Display was stopped or restarted during app launch.");
    }
    const [root] = await Promise.all([this.root(build), x.start()]);
    if (this.stopped) throw new Error("Container runtime has stopped.");
    if (this._displayEpoch !== launchEpoch || !x.running) {
      throw new Error("Display was stopped or restarted during app launch.");
    }
    if (options?.beforeSpawn) {
      await options.beforeSpawn();
    }
    if (this.stopped) throw new Error("Container runtime has stopped.");
    if (this._displayEpoch !== launchEpoch || !x.running) {
      throw new Error("Display was stopped or restarted during app launch.");
    }
    options?.assertReady?.();

    const started = performance.now();
    const proc = await this.vm.spawn(
      "chroot",
      [
        root,
        "/.singularity.d/actions/exec",
        "/bin/sh",
        "-c",
        'cd /data && exec "$@"',
        "sh",
        ...execArgv,
        ...args,
      ],
      { pty: false, env: this.env(true) },
    );
    const verifyPostSpawn = () => {
      if (this.stopped || this._displayEpoch !== launchEpoch || !x.running) {
        throw new Error("Display was stopped or restarted during app launch.");
      }
      options?.assertReady?.();
    };
    try {
      verifyPostSpawn();
      if (options?.afterSpawn) {
        await options.afterSpawn();
        verifyPostSpawn();
      }
    } catch (err) {
      try { proc.kill("TERM"); } catch {}
      throw err;
    }

    const MAX_TAIL = 65_536;
    const drainTail = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
      const dec = new TextDecoder("utf-8");
      const reader = stream.getReader();
      let tail = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = dec.decode(value, { stream: true });
          if (chunk) {
            tail = (tail + chunk).slice(-MAX_TAIL);
          }
        }
        const final = dec.decode();
        if (final) tail = (tail + final).slice(-MAX_TAIL);
      } catch {} finally {
        reader.releaseLock();
      }
      return tail;
    };

    const exited: Promise<RunResult> = Promise.all([
      proc.ended.then(() => proc.exitCode, () => proc.exitCode ?? 1),
      drainTail(proc.stdout),
      drainTail(proc.stderr),
    ]).then(([exitCode, stdout, stderr]) => ({
      exitCode,
      stdout,
      stderr,
      changed: [],
      milliseconds: performance.now() - started,
    }));

    return {
      exited,
      kill: () => {
        try { proc.kill("TERM"); } catch {}
      },
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this._displayEpoch++;
    this._stopEpoch++;
    if (this.xserverInstance) {
      await this.xserverInstance.dispose().catch(() => {});
    } else if (this.xserverPromise) {
      await this.xserverPromise.then((x) => x.dispose()).catch(() => {});
    }
    this.archives.close();
    this.cvmfs.close();
    await this.vm.stop();
  }
}
