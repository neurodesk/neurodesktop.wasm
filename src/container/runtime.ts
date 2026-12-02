import type { SqlJsStatic } from "sql.js";
import type { Fs, HostCommand, KernelHandle, MemoryFs, Pty, Subprocess } from "unkernel";
import { Cvmfs } from "../cvmfs/filesystem.ts";
import { masterKey, mirrors, mountPath, repository } from "../repository.ts";
import { X_BINDS, X_ENV, X_SHARE_SETUP, XServer, type XServerOptions } from "./xserver.ts";

/** Guest directory holding the workspace; every container sees it at /data. */
const WORK = "/work";

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Workspace paths the command created or changed. */
  changed: string[];
  milliseconds: number;
}

export interface RuntimeOptions {
  /** Boots a kernel with the given host mounts. Callers pick the web or Node SDK. */
  boot: (mounts: Record<string, Fs>) => Promise<KernelHandle>;
  sqlite: SqlJsStatic;
  /** The shared workspace, mounted at /data in every container. */
  workspace: MemoryFs;
  fetch?: typeof fetch;
  /** The kernel has a display: graphical apps get an X server on it (see XServer). */
  display?: XServerOptions;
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

function snapshot(workspace: MemoryFs, dir = "/", into = new Map<string, string>()): Map<string, string> {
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
 * expanded image on CVMFS becomes a chroot with /proc, /dev, a private /tmp
 * and the shared workspace at /data. Commands go through the image's
 * /.singularity.d/actions/exec, so they see the same environment as
 * `apptainer exec`.
 */
export class ContainerRuntime {
  readonly cvmfs: Cvmfs;
  readonly workspace: MemoryFs;
  /** The X server for graphical apps, when the kernel has a display. It starts on first use. */
  readonly display: XServer | undefined;
  private readonly vm: KernelHandle;
  private readonly prepared = new Map<string, Promise<string>>();

  private constructor(vm: KernelHandle, cvmfs: Cvmfs, workspace: MemoryFs, display: XServer | undefined) {
    this.vm = vm;
    this.cvmfs = cvmfs;
    this.workspace = workspace;
    this.display = display;
  }

  /** The kernel, for the page's display and input. */
  get kernel(): KernelHandle {
    return this.vm;
  }

  /** The environment of every container program. */
  private env(): Record<string, string> {
    if (!this.display) return { HOME: "/data" };
    return { HOME: "/data", ...X_ENV, ...(this.display.appGpu ? {} : { LIBGL_ALWAYS_SOFTWARE: "1" }) };
  }

  static async start(options: RuntimeOptions): Promise<ContainerRuntime> {
    const [vm, cvmfs] = await Promise.all([
      options.boot({ [WORK]: options.workspace }),
      Cvmfs.open({ repository, mirrors, masterKey, sqlite: options.sqlite, fetch: options.fetch }),
    ]);
    try {
      await vm.mount(mountPath, cvmfs, { readOnly: true, timeout: 60_000 });
      // Folders mounted under the workspace later reach every container's /data.
      const shared = await vm.exec("mount", ["--make-rshared", WORK]);
      if (shared.exitCode !== 0) throw new Error(`Could not share the workspace: ${shared.stderr}`);
      if (options.display) {
        const x = await vm.exec("/bin/sh", ["-ec", X_SHARE_SETUP]);
        if (x.exitCode !== 0) throw new Error(`Could not prepare the display: ${x.stderr}`);
      }
    } catch (error) {
      cvmfs.close();
      await vm.stop();
      throw error;
    }
    const display = options.display ? new XServer(vm, options.display) : undefined;
    return new ContainerRuntime(vm, cvmfs, options.workspace, display);
  }

  /** Every arm64 build on the mounted revision, by tool, newest first. */
  async tools(): Promise<Map<string, Build[]>> {
    return arm64Builds((await this.cvmfs.readdir("/containers")).map((entry) => entry.name));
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

  /** Mounts a host file system at /data/`name` in every container. */
  async mountFolder(name: string, fs: Fs): Promise<void> {
    if (!/^[^/\0]+$/.test(name) || name === "." || name === "..") throw new Error(`Invalid folder name: ${name}`);
    this.workspace.mkdirp(`/${name}`);
    await this.vm.mount(`${WORK}/${name}`, fs, { timeout: 60_000 });
  }

  private root(build: string): Promise<string> {
    let root = this.prepared.get(build);
    if (!root) {
      root = (async () => {
        if (!/^[A-Za-z0-9][A-Za-z0-9_.+-]*$/.test(build)) throw new Error(`Invalid container build: ${build}`);
        const image = `${mountPath}/containers/${build}/${build}.simg`;
        const path = `/run/containers/${build}`;
        // A memory layer over the read-only image, like `apptainer --writable-tmpfs`,
        // gives every image its mount points and lets programs write where they expect.
        const result = await this.vm.exec("/bin/sh", ["-ec", `
          image=$1 state=$2
          if [ ! -x "$image/.singularity.d/actions/exec" ]; then
            echo "This build has no container image on the mounted CVMFS revision." >&2
            exit 1
          fi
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
          # Host commands (createKernel commands) are links to kwbox in /run/kw/bin.
          if [ -d /run/kw/bin ] && [ -e /usr/bin/kwbox ]; then
            mkdir -p "$root/run/kw" "$root/usr/bin"
            mount --rbind /run/kw "$root/run/kw"
            [ -e "$root/usr/bin/kwbox" ] || : > "$root/usr/bin/kwbox"
            mount --bind /usr/bin/kwbox "$root/usr/bin/kwbox"
          fi
          ${this.display ? X_BINDS : ""}
        `, "sh", image, path]);
        if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `Could not prepare ${build} (exit ${result.exitCode})`);
        return `${path}/root`;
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
    return this.vm.spawn("/bin/sh", ["-c", script, "sh", ...args], { cols, rows, env: { ...this.env(), ...env } });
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
    const result = await this.vm.exec("chroot", [root, "/.singularity.d/actions/exec", "/bin/sh", "-c",
      'cd /data && exec "$@"', "sh", ...argv], { signal, env: this.env() });
    const changed = [...snapshot(this.workspace)].filter(([path, stamp]) => before.get(path) !== stamp).map(([path]) => path);
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, changed,
      milliseconds: performance.now() - started };
  }

  /** Sends an HTTP request to a server listening on the guest's `port`. */
  fetchGuest(port: number, path: string, init?: RequestInit): Promise<Response> {
    return this.vm.fetch(`http://localhost:${port}${path}`, init);
  }

  /** TCP ports with a listening server in the guest (containers share its network). */
  async listeningPorts(): Promise<number[]> {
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
    return this.vm.spawn("chroot", [root, "/.singularity.d/actions/exec", ...argv], { pty: false, env: this.env() });
  }

  /**
   * An interactive shell inside the container, starting in /data. `setup`
   * is shell code run first, after the image's environment (to extend PATH, say).
   */
  async shell(build: string, cols: number, rows: number, setup = ""): Promise<Pty> {
    const root = await this.root(build);
    const tool = build.split("_")[0];
    return this.vm.spawn("chroot", [root, "/.singularity.d/actions/exec", "/bin/sh", "-c",
      // The image's environment scripts set their own PS1, so set ours after them.
      'cd /data; eval "$2"; export PS1="$1"; if command -v bash >/dev/null; then exec bash --norc -i; else exec sh -i; fi',
      "sh", `\\[\\e[36m\\]${tool}\\[\\e[0m\\]:\\w\\$ `, setup], { cols, rows, env: this.env() });
  }

  /**
   * Starts a graphical app in the container, in /data, on the X server
   * (started first if needed). `command` is a shell command line, such as
   * an apps.json `exec` entry with arguments. Resolves once it is running;
   * `exited` settles when it ends.
   */
  async launch(build: string, command: string): Promise<{ exited: Promise<RunResult> }> {
    if (!this.display) throw new Error("This runtime has no display.");
    const [root] = await Promise.all([this.root(build), this.display.start()]);
    const started = performance.now();
    const exited = this.vm.exec("chroot", [root, "/.singularity.d/actions/exec", "/bin/sh", "-c",
      `cd /data && ${command}`], { env: this.env() }).then((result) => ({
      exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, changed: [],
      milliseconds: performance.now() - started,
    }));
    return { exited };
  }

  async stop(): Promise<void> {
    this.cvmfs.close();
    await this.vm.stop();
  }
}
