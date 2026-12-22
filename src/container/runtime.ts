import type { SqlJsStatic } from "sql.js";
import type { Fs, HostCommand, KernelHandle, MemoryFs, Pty, Subprocess } from "unkernel";
import { Cvmfs } from "../cvmfs/filesystem.ts";
import { isLinuxEmu } from "../engine.ts";
import type { KernelHandle as LinuxEmuHandle } from "../linuxemu/types.ts";
import { masterKey, mirrors, mountPath, repository } from "../repository.ts";
import { installNiimathGzip, mountNiimathGzip, niimathBuild } from "./niimath-gzip.ts";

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
  private readonly vm: KernelHandle;
  private readonly prepared = new Map<string, Promise<string>>();

  private constructor(vm: KernelHandle, cvmfs: Cvmfs, workspace: MemoryFs) {
    this.vm = vm;
    this.cvmfs = cvmfs;
    this.workspace = workspace;
  }

  static async start(options: RuntimeOptions): Promise<ContainerRuntime> {
    const [vmRes, cvmfsRes] = await Promise.allSettled([
      options.boot({ [WORK]: options.workspace }),
      Cvmfs.open({ repository, mirrors, masterKey, sqlite: options.sqlite, fetch: options.fetch }),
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
      }
    } catch (error) {
      cvmfs.close();
      await vm.stop();
      throw error;
    }
    return new ContainerRuntime(vm, cvmfs, options.workspace);
  }

  /** Every native build (x86_64 for linuxemu, arm64 for unkernel) on the mounted revision, by tool, newest first. */
  async tools(): Promise<Map<string, Build[]>> {
    const names = (await this.cvmfs.readdir("/containers")).map((entry) => entry.name);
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
        if (isLinuxEmu()) return image;
        const path = `/run/containers/${build}`;
        const hostGzip = build === niimathBuild && await installNiimathGzip(this.vm, "chroot");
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
          ${hostGzip ? mountNiimathGzip : ""}
          # Host commands (createKernel commands) are links to kwbox in /run/kw/bin.
          if [ -d /run/kw/bin ] && [ -e /usr/bin/kwbox ]; then
            mkdir -p "$root/run/kw" "$root/usr/bin"
            mount --rbind /run/kw "$root/run/kw"
            [ -e "$root/usr/bin/kwbox" ] || : > "$root/usr/bin/kwbox"
            mount --bind /usr/bin/kwbox "$root/usr/bin/kwbox"
          fi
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
    return this.vm.spawn("/bin/sh", ["-c", script, "sh", ...args], { cols, rows, env });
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
        signal, env: { HOME: "/data" }, containerRoot: root,
      })
      : await this.vm.exec("chroot", [root, "/.singularity.d/actions/exec", "/bin/sh", "-c",
        'cd /data && exec "$@"', "sh", ...argv], { signal, env: { HOME: "/data" } });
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
        pty: false, env: { HOME: "/data" }, containerRoot: root,
      })) as unknown as Subprocess;
    }
    return this.vm.spawn("chroot", [root, "/.singularity.d/actions/exec", ...argv], { pty: false, env: { HOME: "/data" } });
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
      "sh", `\\[\\e[36m\\]${tool}\\[\\e[0m\\]:\\w\\$ `, setup], { cols, rows, env: { HOME: "/data" } });
  }

  async stop(): Promise<void> {
    this.cvmfs.close();
    await this.vm.stop();
  }
}
