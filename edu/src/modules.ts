import type { Build, ContainerRuntime } from "../../src/container/runtime.ts";

/** Compares dotted versions numerically, part by part ("6.0.7.16" < "6.0.7.23"). */
export function compareVersions(a: string, b: string): number {
  const parts = (version: string) => version.replace(/^v/i, "").split(/[^0-9A-Za-z]+/).filter(Boolean);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] ?? "0";
    const q = y[i] ?? "0";
    const diff = /^\d+$/.test(p) && /^\d+$/.test(q) ? Number(p) - Number(q) : p.localeCompare(q);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

export interface Resolved {
  build: Build;
  /** Why this build differs from the one asked for, if it does. */
  note?: string;
}

/** The arm64 build for `tool/version`: the same version, else the nearest newer one, else the newest. */
export function resolveModule(name: string, tools: Map<string, Build[]>): Resolved {
  const [tool, version] = name.split("/", 2);
  const key = [...tools.keys()].find((candidate) => candidate.toLowerCase() === tool.toLowerCase());
  const builds = key ? tools.get(key)! : [];
  if (!builds.length) {
    throw new Error(`${tool} has no arm64 build on Neurodesk yet, so it cannot run in the browser. It works in Neurodesk on a computer or in the cloud.`);
  }
  if (!version) return { build: builds[0] };
  const exact = builds.find((build) => compareVersions(build.version, version) === 0);
  if (exact) return { build: exact };
  const newer = builds.filter((build) => compareVersions(build.version, version) > 0)
    .sort((a, b) => compareVersions(a.version, b.version) || b.date.localeCompare(a.date));
  const chosen = newer[0] ?? builds[0];
  const available = [...new Set(builds.map((build) => build.version))].join(", ");
  return {
    build: chosen,
    note: `Note: ${tool} ${version} has no arm64 build, so this page uses ${tool} ${chosen.version} (arm64 builds: ${available}). Results can differ slightly between versions.`,
  };
}

// Programs a tool may list that would shadow the kernel's own.
const KEEP = /^(python[0-9.]*|pip[0-9.]*|sh|bash|dash|env|conda|mamba|micromamba|jupyter.*|ipython[0-9]*|chroot|tar|curl|wget|datalad)$/;

/** Wrapper scripts run a loaded tool's commands in that tool's container. */
function wrapper(build: string): string {
  return `#!/bin/sh
# Runs a command from ${build}, loaded with module.load, in its own container.
exec env -u PYTHONPATH -u PYTHONHOME -u PYTHONSTARTUP -u LD_LIBRARY_PATH -u LD_PRELOAD -u CONDA_PREFIX \\
  -u CONDA_DEFAULT_ENV -u CONDA_SHLVL -u CONDA_EXE -u CONDA_PYTHON_EXE -u VIRTUAL_ENV \\
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \\
  chroot /run/nd/containers/${build} /.singularity.d/actions/exec /bin/sh -c 'cd "$1" 2>/dev/null || cd /data; shift; exec "$@"' sh "$PWD" "\${0##*/}" "$@"
`;
}

/** The module system the notebook's \`module\` stand-in talks to. */
export class Modules {
  private readonly runtime: ContainerRuntime;
  private readonly host: string;
  private tools: Promise<Map<string, Build[]>> | undefined;
  private readonly loaded = new Map<string, string>();

  constructor(runtime: ContainerRuntime, host: string) {
    this.runtime = runtime;
    this.host = host;
  }

  private catalogue(): Promise<Map<string, Build[]>> {
    this.tools ??= this.runtime.tools();
    return this.tools;
  }

  async load(name: string, status: (text: string) => void): Promise<string> {
    const { build, note } = resolveModule(name, await this.catalogue());
    status(`Loading ${build.tool} ${build.version} from CVMFS…`);
    const [hostRoot, root, commands] = await Promise.all([
      this.runtime.prepare(this.host), this.runtime.prepare(build.id), this.runtime.commands(build.id),
    ]);
    const programs = commands.filter((command) => !KEEP.test(command));
    const result = await this.runtime.system(`
      host=$1 src=$2 build=$3 script=$4; shift 4
      dest="$host/run/nd/containers/$build"
      mkdir -p "$dest" "$host/run/nd/tools"
      grep -qs " $dest " /proc/mounts || mount --rbind "$src" "$dest"
      printf '%s' "$script" > "$dest.run"
      chmod 755 "$dest.run"
      printf '%s\\n' "$@" > "$dest.commands"
      for name in "$@"; do ln -sfn "../containers/$build.run" "$host/run/nd/tools/$name"; done
    `, [hostRoot, root, build.id, wrapper(build.id), ...programs]);
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `Could not load ${name}`);
    this.loaded.set(name, build.id);
    const lines = [`Loaded ${build.tool} ${build.version} (arm64, ${programs.length} commands).`];
    if (note) lines.push(note);
    return `${lines.join("\n")}\n`;
  }

  async unload(name: string): Promise<void> {
    const build = this.loaded.get(name);
    if (!build) return;
    this.loaded.delete(name);
    if ([...this.loaded.values()].includes(build)) return;
    const hostRoot = await this.runtime.prepare(this.host);
    await this.runtime.system(`
      tools="$1/run/nd/tools"; list="$1/run/nd/containers/$2.commands"
      [ -f "$list" ] || exit 0
      while IFS= read -r name; do
        [ "$(readlink "$tools/$name" 2>/dev/null)" = "../containers/$2.run" ] && rm -f "$tools/$name"
      done < "$list"
      exit 0
    `, [hostRoot, build]);
  }

  async purge(): Promise<void> {
    for (const name of [...this.loaded.keys()]) await this.unload(name);
  }

  async avail(filter: string[]): Promise<string> {
    const tools = await this.catalogue();
    const lines: string[] = [];
    for (const [tool, builds] of tools) {
      if (filter.length && !filter.some((word) => tool.toLowerCase().includes(word.toLowerCase()))) continue;
      lines.push(`${tool}: ${[...new Set(builds.map((build) => build.version))].join(", ")}`);
    }
    return `${lines.join("\n")}\n`;
  }
}
