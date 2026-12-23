import type { HostCommandContext, Pty } from "unkernel";
import type { Build, ContainerRuntime } from "./runtime.ts";
import { WASM_UNSUPPORTED, wasmCommand, wasmTools, type WasmTool, type WorkspaceFiles } from "./wasm.ts";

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

/**
 * Splits a module name into tool and version. Takes Lmod names (fsl,
 * fsl/6.0.7.16), Neurodesk container names (fsl_6.0.7.16,
 * fsl_6.0.7.16_20240101) and CVMFS build directories
 * (fsl_arm64_6.0.7.16_20240101).
 */
function parseName(name: string, tools: Map<string, Build[]>): { tool: string; version?: string; date?: string } {
  for (const builds of tools.values()) {
    const build = builds.find((candidate) => candidate.id === name);
    if (build) return { tool: build.tool, version: build.version, date: build.date };
  }
  if (name.includes("/")) {
    const [tool, version] = name.split("/", 2);
    return { tool, version: version || undefined };
  }
  const lower = name.toLowerCase();
  const tool = [...tools.keys()].filter((candidate) => lower.startsWith(`${candidate.toLowerCase()}_`))
    .sort((a, b) => b.length - a.length)[0];
  if (!tool) return { tool: name };
  const rest = name.slice(tool.length + 1).replace(/^arm64_/, "").replace(/_arm64(?=_|$)/, "");
  const dated = /^(.*)_(\d{4})(\d{2})(\d{2})$/.exec(rest);
  return dated ? { tool, version: dated[1], date: `${dated[2]}-${dated[3]}-${dated[4]}` } : { tool, version: rest || undefined };
}

/** The arm64 build for `tool/version`: the same version, else the nearest newer one, else the newest. */
export function resolveModule(name: string, tools: Map<string, Build[]>): Resolved {
  const { tool, version, date } = parseName(name, tools);
  const key = [...tools.keys()].find((candidate) => candidate.toLowerCase() === tool.toLowerCase());
  const builds = key ? tools.get(key)! : [];
  if (!builds.length) {
    throw new Error(`${tool} has no arm64 build on Neurodesk yet, so it cannot run in the browser. It works in Neurodesk on a computer or in the cloud.`);
  }
  if (!version) return { build: builds[0] };
  const same = builds.filter((build) => compareVersions(build.version, version) === 0);
  const exactDate = date ? same.find((build) => build.date === date) : undefined;
  if (exactDate) return { build: exactDate };
  if (same.length > 0) {
    const chosen = same[0];
    return date
      ? {
          build: chosen,
          note: `Note: ${name} (${date}) is not in this CVMFS revision, so this page uses ${chosen.id} (${chosen.date}).`,
        }
      : { build: chosen };
  }
  const newer = builds.filter((build) => compareVersions(build.version, version) > 0)
    .sort((a, b) => compareVersions(a.version, b.version) || b.date.localeCompare(a.date));
  const chosen = newer[0] ?? builds[0];
  const available = [...new Set(builds.map((build) => build.version))].join(", ");
  return {
    build: chosen,
    note: `Note: ${tool} ${version} has no arm64 build, so this page uses ${tool} ${chosen.version} (arm64 builds: ${available}). Results can differ slightly between versions.`,
  };
}

/** Programs a tool may list that would shadow the base system's own. */
export const KEEP = /^(python[0-9.]*|pip[0-9.]*|sh|ash|bash|dash|busybox|env|chroot|module|ml|conda|mamba|micromamba|jupyter.*|ipython[0-9]*|tar|curl|wget|datalad|git)$/;

/** Variables from the calling environment that would break a container's own programs. */
export const UNSET = ["PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "LD_LIBRARY_PATH", "LD_PRELOAD", "CONDA_PREFIX",
  "CONDA_DEFAULT_ENV", "CONDA_SHLVL", "CONDA_EXE", "CONDA_PYTHON_EXE", "VIRTUAL_ENV"];

/** Where the Modules shell keeps its wrappers, in the base system. */
const MODULES = "/run/modules";

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * The wrapper every command of a loaded build links to, like a
 * transparent-singularity wrapper: it runs the command in the build's
 * container from the same directory, with the same arguments and stdio.
 */
function containerWrapper(build: string, root: string): string {
  return `#!/bin/sh
# Runs a command from ${build}, loaded with \`module load\`, in its own container.
PATH="$PATH:/usr/sbin:/sbin"
exec env ${UNSET.map((name) => `-u ${name}`).join(" ")} \\
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \\
  chroot ${root} /.singularity.d/actions/exec /bin/sh -c 'cd "$1" 2>/dev/null || cd /data; shift; exec "$@"' sh "$PWD" "\${0##*/}" "$@"
`;
}

/** The wrapper of a command with a WebAssembly build: that first, the container when it cannot. */
function wasmWrapper(build: string): string {
  return `#!/bin/sh
# Runs a command from ${build} as WebAssembly on the page (see \`module show\`).
# NEURODESK_NO_WASM=1 runs it in the container instead.
name=\${0##*/}
if [ "\${NEURODESK_NO_WASM:-0}" != 1 ]; then
  manifest=/data/.wasm-outputs-$$
  /run/kw/bin/_wasm "$name" "$manifest" "$@"
  status=$?
  if [ "$status" != ${WASM_UNSUPPORTED} ]; then
    if [ -f "$manifest" ]; then
      while IFS='\t' read -r from to; do mv -f "$from" "$to"; done < "$manifest"
      rm -f "$manifest"
    fi
    exit "$status"
  fi
fi
exec ${MODULES}/${build}/bin/"$name" "$@"
`;
}

const INIT = `# The Modules shell's start-up file (ENV): Lmod's module and ml as shell functions.
module() { eval "$(/run/kw/bin/_module module "$@")"; }
ml() { eval "$(/run/kw/bin/_module ml "$@")"; }
if [ -d /run/nd/bin ]; then
  case ":$PATH:" in *:/run/nd/bin:*) ;; *) export PATH="/run/nd/bin:$PATH" ;; esac
fi
case "$-" in *i*) printf '\\033[2mmodule avail lists the tools, module load niimath fsl loads them (ml for short). Files are in /data.\\033[0m\\n' ;; esac
`;

export interface ModuleInfo {
  description?: string;
  categories?: string[];
}

export interface ModuleSystemOptions {
  /** The workspace as the page reads it, for WebAssembly builds. */
  files: WorkspaceFiles;
  /** Descriptions and categories of tools (Neurodesk's apps.json). */
  info?: (tool: string) => ModuleInfo | undefined;
  wasm?: WasmTool[];
}

/** A loaded module, as kept in the shell's environment. */
interface Loaded {
  name: string;
  build: string;
  runner: "wasm" | "container";
}

interface Wrappers {
  commands: string[];
  /** WebAssembly builds for this build's version, if any. */
  wasm?: { commands: string[]; packages: string[] };
}

/** What one `_module` call prints for the user and gives the shell to eval. */
class Reply {
  readonly messages: string[] = [];
  readonly code: string[] = [];
  failed = false;

  say(text = ""): void {
    this.messages.push(text);
  }

  fail(text: string): void {
    this.say(text);
    this.failed = true;
  }
}

/**
 * Lmod's `module` for the Modules shell, which runs in the base system
 * outside every container. Loading a module prepares its container's root
 * once and puts a directory of wrappers, one per command in its
 * commands.txt, on PATH; each runs its command in the container (see
 * containerWrapper), or as WebAssembly where wasm.ts has a build of the
 * same version. Only /data is shared between containers.
 *
 * The state lives in the shell's environment, as with Lmod: LOADEDMODULES,
 * _ND_MODULES (name|build|runner entries) and PATH. The shell functions
 * eval what `_module` prints on stdout; messages go to stderr.
 */
export class ModuleSystem {
  private readonly runtime: ContainerRuntime;
  private readonly options: ModuleSystemOptions;
  private readonly wasm: WasmTool[];
  private installed: Promise<void> | undefined;
  private catalogue: Promise<Map<string, Build[]>> | undefined;
  private readonly wrappers = new Map<string, Promise<Wrappers>>();

  constructor(runtime: ContainerRuntime, options: ModuleSystemOptions) {
    this.runtime = runtime;
    this.options = options;
    this.wasm = options.wasm ?? wasmTools;
  }

  private tools(): Promise<Map<string, Build[]>> {
    this.catalogue ??= this.runtime.tools();
    this.catalogue.catch(() => { this.catalogue = undefined; });
    return this.catalogue;
  }

  /** Adds the host commands and the shell's start-up file, and binds the workspace at /data. */
  install(): Promise<void> {
    this.installed ??= (async () => {
      await this.runtime.addCommand("_module", (ctx) => this.command(ctx));
      await this.runtime.addCommand("_wasm", wasmCommand(this.options.files, this.wasm));
      const result = await this.runtime.system(`
        mkdir -p /data ${MODULES}
        # /data is where containers see the workspace; paths there are the same in every container.
        mountpoint -q /data || mount --rbind /work /data
        printf '%s' "$1" > ${MODULES}/init.sh
      `, [INIT]);
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Could not set up the Modules shell");
    })();
    this.installed.catch(() => { this.installed = undefined; });
    return this.installed;
  }

  /** An interactive shell (busybox ash) in the base system, in /data (or /data/<cwd>), with `module` and `ml`. */
  async shell(cols: number, rows: number, cwd = ""): Promise<Pty> {
    await this.install();
    const clean = cwd.replace(/^\/+|\/+$/g, "");
    const targetDir = clean ? `/data/${clean}` : "/data";
    return this.runtime.systemShell(cols, rows, 'cd "$2" 2>/dev/null || cd /data; export PS1="$1"; exec /bin/sh -i', [
      "\\[\\e[35m\\]modules\\[\\e[0m\\]:\\w\\$ ",
      targetDir,
    ], { HOME: "/data", ENV: `${MODULES}/init.sh` });
  }

  /** The `_module` host command: `_module module|ml <subcommand> [args…]`. */
  private async command(ctx: HostCommandContext): Promise<string> {
    const [how, ...args] = ctx.args;
    const reply = new Reply();
    const loaded = (ctx.env._ND_MODULES ?? "").split(":").filter(Boolean).map((entry) => {
      const [name, build, runner] = entry.split("|");
      return { name, build, runner: runner === "wasm" ? "wasm" : "container" } as Loaded;
    });
    const before = loaded.map((entry) => entry.build);
    const say = async (text: string) => {
      const writer = ctx.stderr.getWriter();
      try {
        await writer.write(text);
      } finally {
        writer.releaseLock();
      }
    };
    try {
      await this.dispatch(how === "ml" ? ml(args) : args, loaded, reply, ctx, say);
    } catch (error) {
      reply.fail(error instanceof Error ? error.message : String(error));
    }
    if (reply.messages.length) await say(`${reply.messages.join("\n")}\n`);
    const after = loaded.map((entry) => entry.build);
    if (before.join() !== after.join() || loaded.length !== before.length) {
      const ours = (dir: string) => dir.startsWith(`${MODULES}/`);
      const path = (ctx.env.PATH ?? "").split(":").filter((dir) => dir && !ours(dir));
      // The last module loaded comes first, as with Lmod's prepend_path; its wasm directory before its bin.
      const dirs = [...loaded].reverse().flatMap((entry) => [
        ...(entry.runner === "wasm" ? [`${MODULES}/${entry.build}/wasm`] : []), `${MODULES}/${entry.build}/bin`,
      ]);
      const names = loaded.map((entry) => entry.name).join(":");
      reply.code.push(`export PATH=${quote([...dirs, ...path].join(":"))}`);
      reply.code.push(names ? `export LOADEDMODULES=${quote(names)}` : "unset LOADEDMODULES");
      reply.code.push(loaded.length
        ? `export _ND_MODULES=${quote(loaded.map((entry) => `${entry.name}|${entry.build}|${entry.runner}`).join(":"))}`
        : "unset _ND_MODULES");
      reply.code.push("hash -r 2>/dev/null");
    }
    if (reply.failed) reply.code.push("false");
    return `${reply.code.join("\n")}\n`;
  }

  private async dispatch(args: string[], loaded: Loaded[], reply: Reply, ctx: HostCommandContext,
    say: (text: string) => Promise<void>): Promise<void> {
    const [sub, ...names] = args;
    switch (sub) {
      case "avail":
      case "av":
        return this.avail(names, loaded, reply, ctx.cols || 80);
      case "spider":
        return this.spider(names, reply);
      case "load":
      case "add":
        for (const name of names) await this.load(name, loaded, reply, ctx, say);
        if (!names.length) reply.fail("module load: name the modules to load, e.g. module load niimath fsl");
        return;
      case "unload":
      case "rm":
      case "del":
        for (const name of names) {
          const index = this.find(name, loaded);
          if (index < 0) reply.say(`The following module(s) are unknown: "${name}"`);
          else loaded.splice(index, 1);
        }
        return;
      case "purge":
        loaded.length = 0;
        return;
      case "list":
        if (!loaded.length) {
          reply.say("No modules loaded");
          return;
        }
        reply.say("\nCurrently Loaded Modules:");
        reply.say(columns(loaded.map((entry, i) => `${i + 1}) ${entry.name}${entry.runner === "wasm" ? " (wasm)" : ""}`), ctx.cols || 80, "  "));
        if (loaded.some((entry) => entry.runner === "wasm")) {
          reply.say("\n  (wasm): runs as WebAssembly on this page; NEURODESK_NO_WASM=1 runs it in its container.");
        }
        reply.say("");
        return;
      case "show":
      case "display":
        for (const name of names) await this.show(name, reply);
        return;
      case undefined:
      case "help":
      case "-h":
      case "--help":
        reply.say(USAGE);
        return;
      default:
        reply.fail(`module: unknown subcommand "${sub}". Try module help.`);
    }
  }

  /** The loaded module `name` (tool, tool/version or build) stands for. */
  private find(name: string, loaded: Loaded[]): number {
    const lower = name.toLowerCase();
    return loaded.findIndex((entry) => entry.name.toLowerCase() === lower || entry.build === name
      || entry.name.split("/")[0].toLowerCase() === lower);
  }

  private async load(name: string, loaded: Loaded[], reply: Reply, ctx: HostCommandContext,
    say: (text: string) => Promise<void>): Promise<void> {
    const { build, note } = resolveModule(name, await this.tools());
    const moduleName = `${build.tool}/${build.version}`;
    const caller = ctx.env._ND_CALLER?.trim();
    if (caller && caller === build.id) {
      if (note) reply.say(note);
      reply.say(`${moduleName} is already the active container for this notebook.`);
      return;
    }
    const previous = loaded.findIndex((entry) => entry.name.split("/")[0] === build.tool);
    if (previous >= 0 && loaded[previous].build === build.id) {
      if (note) reply.say(note);
      return;
    }
    if (!this.wrappers.has(build.id)) await say(`\x1b[2mPreparing ${moduleName} (${build.id}) from CVMFS…\x1b[0m\n`);
    const wrappers = await this.prepare(build);
    if (caller) {
      await this.bindForCaller(caller, build.id);
    }
    if (note) reply.say(note);
    const runner = wrappers.wasm && ctx.env.NEURODESK_NO_WASM !== "1" ? "wasm" : "container";
    const entry: Loaded = { name: moduleName, build: build.id, runner };
    if (previous >= 0) {
      reply.say(`The following have been reloaded with a version change:\n  1) ${loaded[previous].name} => ${moduleName}`);
      loaded.splice(previous, 1);
    }
    loaded.push(entry);
    const count = `${wrappers.commands.length} command${wrappers.commands.length === 1 ? "" : "s"}`;
    if (runner === "wasm") {
      const fast = wrappers.wasm!.commands;
      reply.say(`Loaded ${moduleName} (wasm): ${fast.join(", ")} ${fast.length === 1 ? "runs" : "run"} as WebAssembly on this page `
        + `(${wrappers.wasm!.packages.join(", ")}), or in the container ${build.id} for what that build cannot do. `
        + `NEURODESK_NO_WASM=1 uses the container.`);
    } else {
      const why = wrappers.wasm ? " (NEURODESK_NO_WASM=1, so not WebAssembly)" : "";
      reply.say(`Loaded ${moduleName}: ${count} run in the container ${build.id}${why}.`);
    }
  }

  /**
   * Makes `/run/modules` (and optionally a loaded build's root) visible at identical
   * paths inside a caller container chroot so container notebooks can invoke `ml`/`module`.
   */
  async bindForCaller(callerBuild: string, targetBuild?: string): Promise<void> {
    await this.install();
    const callerRoot = await this.runtime.prepare(callerBuild);
    const targetRoot = targetBuild && targetBuild !== callerBuild
      ? await this.runtime.prepare(targetBuild)
      : "";
    const result = await this.runtime.system(`
      caller=$1 target=$2
      mod_dest="$caller${MODULES}"
      mkdir -p "$mod_dest"
      grep -qs " $mod_dest " /proc/mounts || mount --rbind ${MODULES} "$mod_dest"
      if [ -n "$target" ]; then
        dest="$caller$target"
        mkdir -p "$dest"
        if ! grep -qs " $dest " /proc/mounts; then
          mount --rbind "$target" "$dest"
          mount --bind "$caller/tmp" "$dest/tmp"
        fi
      fi
    `, [callerRoot, targetRoot]);
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || `Could not expose module ${targetBuild ?? ""} inside ${callerBuild}`);
    }
  }

  /** Prepares a build's container root and writes its wrappers, once. */
  private prepare(build: Build): Promise<Wrappers> {
    let wrappers = this.wrappers.get(build.id);
    if (!wrappers) {
      wrappers = (async () => {
        const [root, listed] = await Promise.all([this.runtime.prepare(build.id), this.runtime.commands(build.id)]);
        const commands = listed.filter((command) => !KEEP.test(command));
        const matchedWasm = this.wasm.filter((tool) => tool.tool === build.tool && compareVersions(tool.version, build.version) === 0);
        const fast = [...new Set(matchedWasm.flatMap((tool) => tool.commands.filter((command) => commands.includes(command))))];
        const fastPackages = [...new Set(matchedWasm
          .filter((tool) => tool.commands.some((command) => commands.includes(command)))
          .map((tool) => tool.package))];
        const result = await this.runtime.system(`
          dir=$1/$2 run=$3 wasm=$4; shift 4
          mkdir -p "$dir/bin" "$dir/wasm"
          printf '%s' "$run" > "$dir/run"
          printf '%s' "$wasm" > "$dir/wasm.run"
          chmod 755 "$dir/run" "$dir/wasm.run"
          sub=bin target=../run
          for name in "$@"; do
            if [ "$name" = -- ]; then sub=wasm target=../wasm.run; continue; fi
            ln -sfn "$target" "$dir/$sub/$name"
          done
        `, [MODULES, build.id, containerWrapper(build.id, root),
          wasmWrapper(build.id), ...commands, "--", ...fast]);
        if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `Could not prepare ${build.id}`);
        return { commands, wasm: fast.length ? { commands: fast, packages: fastPackages } : undefined };
      })();
      wrappers.catch(() => this.wrappers.delete(build.id));
      this.wrappers.set(build.id, wrappers);
    }
    return wrappers;
  }

  private async avail(filters: string[], loaded: Loaded[], reply: Reply, width: number): Promise<void> {
    const tools = await this.tools();
    const groups = new Map<string, string[]>();
    let matched = 0;
    for (const [tool, builds] of tools) {
      const versions = [...new Map(builds.map((build) => [build.version, build])).values()]
        .sort((a, b) => compareVersions(a.version, b.version));
      const labels: string[] = [];
      for (const build of versions) {
        const name = `${tool}/${build.version}`;
        if (filters.length && !filters.some((filter) => name.toLowerCase().includes(filter.toLowerCase()))) continue;
        const marks = [
          loaded.some((entry) => entry.build === build.id) ? "L" : "",
          this.wasm.some((wasm) => wasm.tool === tool && compareVersions(wasm.version, build.version) === 0) ? "W" : "",
          build.id === builds[0].id ? "D" : "",
        ].filter(Boolean);
        labels.push(marks.length ? `${name} (${marks.join(",")})` : name);
      }
      if (!labels.length) continue;
      matched++;
      const categories = this.options.info?.(tool)?.categories?.filter(Boolean);
      for (const category of categories?.length ? categories : ["other"]) {
        groups.set(category, [...(groups.get(category) ?? []), ...labels]);
      }
    }
    if (!matched) {
      reply.say(`No module(s) or extension(s) found!${filters.length ? ` Try module spider ${filters.join(" ")}` : ""}`);
      return;
    }
    for (const [category, labels] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      const title = ` ${category} `;
      const side = Math.max(3, Math.floor((width - title.length) / 2));
      reply.say(`\n${"-".repeat(side)}${title}${"-".repeat(Math.max(3, width - side - title.length - 1))}`);
      reply.say(columns(labels, width, "   "));
    }
    reply.say("\n  Where:\n   D:  Default Module (the newest arm64 build)\n   L:  Module is loaded\n"
      + "   W:  Runs as WebAssembly on this page when loaded\n");
    reply.say('Use "module spider" to find all possible modules.\nUse "module load name/version" to load one; a name alone loads the default.\n');
  }

  private async spider(names: string[], reply: Reply): Promise<void> {
    const tools = await this.tools();
    if (!names.length) {
      reply.say("\nThe following is a list of the modules currently available:\n");
      for (const [tool, builds] of tools) {
        reply.say(`  ${tool}: ${[...new Set(builds.map((build) => `${tool}/${build.version}`))].join(", ")}`);
      }
      return;
    }
    for (const name of names) {
      const [tool, version] = name.split("/", 2);
      const lower = tool.toLowerCase();
      const matches = [...tools].filter(([candidate]) => candidate.toLowerCase().includes(lower));
      if (!matches.length) {
        reply.fail(`Unable to find: "${name}". Neurodesk has no arm64 build of it yet; it may still be in Neurodesk on a computer.`);
        continue;
      }
      const rule = "-".repeat(76);
      if (version) {
        const { build, note } = resolveModule(name, tools);
        const commands = (await this.runtime.commands(build.id)).filter((command) => !KEEP.test(command));
        const matchedWasm = this.wasm.filter((entry) => entry.tool === build.tool && compareVersions(entry.version, build.version) === 0);
        reply.say(`\n${rule}\n  ${build.tool}: ${build.tool}/${build.version}\n${rule}`);
        if (note) reply.say(`    ${note}`);
        const description = this.options.info?.(build.tool)?.description?.replace(/\s+/g, " ").trim();
        if (description) reply.say(`    Description:\n      ${wrap(description, 70).join("\n      ")}`);
        reply.say(`\n    Container: ${build.id} (built ${build.date})`);
        if (matchedWasm.length) {
          const summary = matchedWasm.map((entry) => `${entry.commands.join(", ")} from ${entry.package}`).join("; ");
          reply.say(`    WebAssembly: ${summary}`);
        }
        reply.say(`    Commands (${commands.length}):\n      ${wrap(commands.join(" "), 70).join("\n      ")}`);
        reply.say("\n    This module can be loaded directly: module load " + `${build.tool}/${build.version}\n`);
        continue;
      }
      for (const [candidate, builds] of matches) {
        reply.say(`\n${rule}\n  ${candidate}:\n${rule}`);
        const description = this.options.info?.(candidate)?.description?.replace(/\s+/g, " ").trim();
        if (description) reply.say(`    Description:\n      ${wrap(description, 70).join("\n      ")}\n`);
        reply.say("     Versions:");
        const versions = [...new Set(builds.map((build) => build.version))].sort(compareVersions);
        for (const each of versions) reply.say(`        ${candidate}/${each}`);
        reply.say(`\n  For detailed information about a specific "${candidate}" module (its commands, for example), use:\n`
          + `     $ module spider ${candidate}/${versions[versions.length - 1]}\n`);
      }
    }
  }

  private async show(name: string, reply: Reply): Promise<void> {
    const { build, note } = resolveModule(name, await this.tools());
    const wrappers = await this.prepare(build);
    if (note) reply.say(note);
    reply.say(`${MODULES}/${build.id}:`);
    reply.say(`  container   ${build.id} (built ${build.date}), run like transparent-singularity:`);
    reply.say(`              chroot /run/containers/${build.id}/root /.singularity.d/actions/exec <command> "$@"`);
    reply.say(`  prepend_path("PATH", "${MODULES}/${build.id}/bin")   ${wrappers.commands.length} commands`);
    if (wrappers.wasm) {
      reply.say(`  prepend_path("PATH", "${MODULES}/${build.id}/wasm")  ${wrappers.wasm.commands.join(", ")} as WebAssembly (${wrappers.wasm.packages.join(", ")})`);
    }
  }
}

/** `ml`: no arguments lists, a subcommand runs it, names load and -names unload. */
function ml(args: string[]): string[] {
  if (!args.length) return ["list"];
  if (/^(avail|av|spider|load|add|unload|rm|del|purge|list|show|display|help|-h|--help)$/.test(args[0])) return args;
  const unload = args.filter((arg) => arg.startsWith("-")).map((arg) => arg.slice(1));
  const load = args.filter((arg) => !arg.startsWith("-"));
  if (unload.length && load.length) throw new Error("ml: unload (-name) and load in separate commands");
  return unload.length ? ["unload", ...unload] : ["load", ...load];
}

function columns(items: string[], width: number, indent: string): string {
  if (!items.length) return "";
  const cell = Math.max(...items.map((item) => item.length)) + 3;
  const per = Math.max(1, Math.floor((width - indent.length) / cell));
  const rows = Math.ceil(items.length / per);
  const lines: string[] = [];
  for (let row = 0; row < rows; row++) {
    let line = indent;
    for (let col = 0; col < per; col++) {
      const item = items[col * rows + row];
      if (item !== undefined) line += item.padEnd(cell);
    }
    lines.push(line.trimEnd());
  }
  return lines.join("\n");
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

const USAGE = `Usage: module <subcommand> [args]   (Lmod-style, in the browser)

  module avail [text]          list every arm64 tool/version on Neurodesk's CVMFS
  module spider <name>         search; spider name/version shows its commands
  module load <name>[/<ver>]   load (no version: the newest); Neurodesk names
                               such as fsl_6.0.7.24 work too
  module unload <name>         unload
  module list                  the loaded modules; (wasm) ones run as WebAssembly
  module purge                 unload everything
  module show <name>           what loading it does
  ml                           module list;  ml <name>: load;  ml -<name>: unload

Each loaded command runs in its own container, from the same directory, with
its arguments, exit status and stdin/stdout/stderr, so pipes between tools
work. Containers share only /data: keep the files tools pass to each other there.
Set NEURODESK_NO_WASM=1 to run WebAssembly-capable commands in their containers.`;
