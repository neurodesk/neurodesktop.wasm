import type { SqlJsStatic } from "sql.js";
import type { Fs, KernelHandle, MemoryFs, Pty } from "unkernel";
import { Cvmfs } from "../cvmfs/filesystem.ts";
import { masterKey, mirrors, mountPath, repository } from "../repository.ts";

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

/** Date-sorted arm64 builds of a Neurodesk tool, newest first. */
export function arm64Builds(names: string[], tool: string): string[] {
  const escaped = tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}_(arm64_[^_]+|[^_]+_arm64)_(\\d{8})$`);
  return names.filter((name) => pattern.test(name))
    .sort((a, b) => b.slice(-8).localeCompare(a.slice(-8)) || b.localeCompare(a));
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
    const [vm, cvmfs] = await Promise.all([
      options.boot({ [WORK]: options.workspace }),
      Cvmfs.open({ repository, mirrors, masterKey, sqlite: options.sqlite, fetch: options.fetch }),
    ]);
    try {
      await vm.mount(mountPath, cvmfs, { readOnly: true, timeout: 60_000 });
      // Folders mounted under the workspace later reach every container's /data.
      const shared = await vm.exec("mount", ["--make-rshared", WORK]);
      if (shared.exitCode !== 0) throw new Error(`Could not share the workspace: ${shared.stderr}`);
    } catch (error) {
      cvmfs.close();
      await vm.stop();
      throw error;
    }
    return new ContainerRuntime(vm, cvmfs, options.workspace);
  }

  /** Published arm64 builds of `tool` on the mounted revision, newest first. */
  async builds(tool: string): Promise<string[]> {
    return arm64Builds((await this.cvmfs.readdir("/containers")).map((entry) => entry.name), tool);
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
        const path = `${mountPath}/containers/${build}/${build}.simg`;
        // Mount points must already exist because the image is read-only.
        const result = await this.vm.exec("/bin/sh", ["-ec", `
          root=$1
          test -x "$root/.singularity.d/actions/exec"
          for dir in proc dev tmp data; do test -d "$root/$dir"; done
          mount -t proc proc "$root/proc"
          mount --rbind /dev "$root/dev"
          mount -t tmpfs tmpfs "$root/tmp"
          mount --rbind ${WORK} "$root/data"
        `, "sh", path]);
        if (result.exitCode !== 0) throw new Error(`Could not prepare ${build}: ${result.stderr || `exit ${result.exitCode}`}`);
        return path;
      })();
      root.catch(() => this.prepared.delete(build));
      this.prepared.set(build, root);
    }
    return root;
  }

  /** Runs one command in /data and reports which workspace files it changed. */
  async run(build: string, argv: string[], signal?: AbortSignal): Promise<RunResult> {
    const root = await this.root(build);
    const before = snapshot(this.workspace);
    const started = performance.now();
    const result = await this.vm.exec("chroot", [root, "/.singularity.d/actions/exec", "/bin/sh", "-c",
      'cd /data && exec "$@"', "sh", ...argv], { signal, env: { HOME: "/data" } });
    const changed = [...snapshot(this.workspace)].filter(([path, stamp]) => before.get(path) !== stamp).map(([path]) => path);
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, changed,
      milliseconds: performance.now() - started };
  }

  /** An interactive shell inside the container, starting in /data. */
  async shell(build: string, cols: number, rows: number): Promise<Pty> {
    const root = await this.root(build);
    const tool = build.split("_")[0];
    return this.vm.spawn("chroot", [root, "/.singularity.d/actions/exec", "/bin/sh", "-c",
      // The image's environment scripts set their own PS1, so set ours after them.
      'cd /data; export PS1="$1"; if command -v bash >/dev/null; then exec bash --norc -i; else exec sh -i; fi',
      "sh", `\\[\\e[36m\\]${tool}\\[\\e[0m\\]:\\w\\$ `], { cols, rows, env: { HOME: "/data" } });
  }

  async stop(): Promise<void> {
    this.cvmfs.close();
    await this.vm.stop();
  }
}
