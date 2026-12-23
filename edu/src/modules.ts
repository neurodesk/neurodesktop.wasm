import { KEEP, resolveModule, UNSET } from "../../src/container/modules.ts";
import type { Build, ContainerRuntime } from "../../src/container/runtime.ts";

export { compareVersions, resolveModule, type Resolved } from "../../src/container/modules.ts";

/** Wrapper scripts run a loaded tool's commands in that tool's container. */
function wrapper(build: string): string {
  return `#!/bin/sh
# Runs a command from ${build}, loaded with module.load, in its own container.
exec env ${UNSET.map((name) => `-u ${name}`).join(" ")} \\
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
      if ! grep -qs " $dest " /proc/mounts; then
        mount --rbind "$src" "$dest"
        # Share the notebook host's /tmp with loaded tools so tempfile/Nipype nodes work across containers.
        mount --bind "$host/tmp" "$dest/tmp"
      fi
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
