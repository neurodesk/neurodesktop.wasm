// Lmod-compatible `module` and `ml` system for Neurodesktop Web (`linuxemu` x86_64).
//
// Runs completely asynchronously via a non-blocking Host VFS job trigger (`/run/module-rpc/start/...`):
//   1. Guest `/usr/local/bin/_module` triggers a host job (< 0.5 ms RPC, zero kernel stall).
//   2. Host resolves the x86_64 build from CVMFS, streams/mounts its `.simg` via `io.worker.ts`,
//      writes `/run/modules/<buildId>/run`, and writes progress/output files to `/tmp/.ndm-<id>.*`.
//   3. Guest `_module` streams progress to stderr and prints `eval`-able PATH/LOADEDMODULES updates.
//   4. Each loaded command executes transparently inside its container via `/bin/chroot` (`SYS_CHROOT`).

import type { ApplicationBuild, ApplicationCatalog } from "../applications.ts";
import { compareVersions, KEEP, UNSET } from "../container/modules.ts";
import type { Fs, FsAttr, KernelHandle } from "./types.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

const MODULES_DIR = "/run/modules";
const MODULES_BINS_MOUNT = "/run/modules/bins";
const RPC_MOUNT = "/run/module-rpc";

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

const INIT_SH = `# Lmod-compatible module and ml commands for Neurodesktop Web (x86_64)
module() { eval "$(_module module "$@")"; }
ml() { eval "$(_module ml "$@")"; }
`;

const MODULE_CLIENT_SH = `#!/bin/sh
_nonce="$$-$(od -An -N4 -tx4 /dev/urandom 2>/dev/null | tr -d ' \\n')"
_enc=$(
  {
    printf 'N=%s\\n' "$_nonce"
    printf 'M=%s\\n' "\${_ND_MODULES:-}"
    printf 'P=%s\\n' "\${PATH:-}"
    printf 'C=%s\\n' "\${COLUMNS:-88}"
    for _a in "$@"; do
      printf 'A=%s\\n' "$(printf '%s' "$_a" | base64 | tr -d '\\n')"
    done
  } | base64 | tr '+/' '-_' | tr -d '=\\n' | sed 's/.\\{120\\}/&\\//g'
)
_id=$(cat "${RPC_MOUNT}/start/$_enc/run" 2>/dev/null)
if [ -z "$_id" ]; then
  printf 'module: host module bridge unavailable\\n' >&2
  printf 'false\\n'
  exit 1
fi
_err="/tmp/.ndm-\${_id}.err"
_out="/tmp/.ndm-\${_id}.out"
_done="/tmp/.ndm-\${_id}.done"
_seen=0
_flush_err() {
  if [ -f "$_err" ]; then
    _sz=$(wc -c < "$_err" 2>/dev/null)
    _sz=\${_sz##* }
    if [ "\${_sz:-0}" -gt "$_seen" ]; then
      if [ "$_seen" -eq 0 ]; then
        cat "$_err" >&2
      else
        dd if="$_err" bs=1 skip="$_seen" >&2 2>/dev/null
      fi
      _seen="$_sz"
    fi
  fi
}
while [ ! -f "$_done" ]; do
  _flush_err
  sleep 0.05 2>/dev/null || sleep 1
done
_flush_err
_rc=$(cat "$_done" 2>/dev/null)
[ -f "$_out" ] && cat "$_out"
rm -f "$_err" "$_out" "$_done"
exit "\${_rc:-0}"
`;

function containerWrapper(buildId: string, root: string): string {
  return `#!/bin/sh
# Runs a command from ${buildId}, loaded with \`ml\` / \`module load\`, in its x86_64 container.
exec /bin/env ${UNSET.map((name) => `-u ${name}`).join(" ")} \\
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \\
  /bin/chroot ${quote(root)} /.singularity.d/actions/exec \\
  /bin/sh -c 'export PATH="$PATH:/run/ren-apps"; export LD_LIBRARY_PATH="/run/ren-gl:/run/ren-vk\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"; cd "$1" 2>/dev/null || cd /data; shift; _bin=$(command -v "$1" 2>/dev/null || printf "%s" "$1"); shift; exec "$_bin" "$@"' \\
  sh "$PWD" "\${0##*/}" "$@"
`;
}

interface Loaded {
  name: string;
  build: string;
}

interface PreparedModule {
  root: string;
  commands: string[];
}

interface RequestPayload {
  how: string;
  args: string[];
  ndModules: string;
  path: string;
  cols: number;
}

function decodeBase64Url(s: string): Uint8Array {
  let b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeBase64Str(s: string): string {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return dec.decode(out);
}

function parseRequest(encoded: string): RequestPayload {
  const text = dec.decode(decodeBase64Url(encoded));
  let ndModules = "";
  let path = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  let cols = 88;
  const rawArgs: string[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("M=")) ndModules = line.slice(2);
    else if (line.startsWith("P=")) path = line.slice(2);
    else if (line.startsWith("C=")) {
      const n = Number(line.slice(2));
      if (Number.isFinite(n) && n >= 20) cols = Math.floor(n);
    } else if (line.startsWith("A=")) {
      rawArgs.push(decodeBase64Str(line.slice(2)));
    }
  }
  const [how = "module", ...args] = rawArgs;
  return { how, args, ndModules, path, cols };
}

function mlTranslate(args: string[]): string[] {
  if (!args.length) return ["list"];
  if (args[0] === "-t" && args[1] && /^(avail|av|list)$/.test(args[1])) {
    return [args[1], "-t", ...args.slice(2)];
  }
  if (/^(avail|av|spider|load|add|unload|rm|del|purge|list|is-loaded|show|display|help|-h|--help)$/.test(args[0])) {
    return args;
  }
  const unload = args.filter((a) => a.startsWith("-")).map((a) => a.slice(1));
  const load = args.filter((a) => !a.startsWith("-"));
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

const USAGE = `Usage: module <subcommand> [args]   (Lmod-style, x86_64 linuxemu)

  module avail [text]          list x86_64 tools/versions on Neurodesk CVMFS
  module spider [name[/ver]]   search modules; spider name/version lists commands
  module load <name>[/<ver>]   load a module (newest version by default)
  module unload <name>         unload a module
  module is-loaded <name>      exit 0 if loaded, 1 otherwise
  module list                  list currently loaded modules
  module purge                 unload all modules
  module show <name>           show container & commands for a module
  ml                           module list;  ml <name>: load;  ml -<name>: unload

Each loaded command runs transparently in its x86_64 container via chroot,
sharing /data, /tmp, /run (OpenGL/Vulkan/X11), and /cvmfs with your shell.`;

function groupX86Tools(catalog: ApplicationCatalog): Map<string, ApplicationBuild[]> {
  const tools = new Map<string, ApplicationBuild[]>();
  for (const b of catalog.builds) {
    if (b.architecture !== "x86_64") continue;
    let list = tools.get(b.name);
    if (!list) { list = []; tools.set(b.name, list); }
    list.push(b);
  }
  for (const list of tools.values()) {
    list.sort((a, b) => compareVersions(b.version, a.version) || b.date.localeCompare(a.date));
  }
  return tools;
}

function parseModuleSpec(name: string, tools: Map<string, ApplicationBuild[]>): { tool: string; version?: string; date?: string } {
  for (const builds of tools.values()) {
    const exact = builds.find((b) => b.id === name);
    if (exact) return { tool: exact.name, version: exact.version, date: exact.date };
  }
  if (name.includes("/")) {
    const [tool, version] = name.split("/", 2);
    return { tool, version: version || undefined };
  }
  const lower = name.toLowerCase();
  const tool = [...tools.keys()]
    .filter((candidate) => lower.startsWith(`${candidate.toLowerCase()}_`))
    .sort((a, b) => b.length - a.length)[0];
  if (!tool) return { tool: name };
  const rest = name.slice(tool.length + 1);
  const dated = /^(.*)_(\d{8})$/.exec(rest);
  return dated ? { tool, version: dated[1], date: dated[2] } : { tool, version: rest || undefined };
}

function resolveX86Module(name: string, tools: Map<string, ApplicationBuild[]>): { build: ApplicationBuild; note?: string } {
  const { tool, version, date } = parseModuleSpec(name, tools);
  const key = [...tools.keys()].find((c) => c.toLowerCase() === tool.toLowerCase());
  const builds = key ? tools.get(key)! : [];
  if (!builds.length) {
    const close = [...tools.keys()].filter((c) => c.toLowerCase().includes(tool.toLowerCase())).slice(0, 8);
    const hint = close.length ? ` Similar: ${close.join(", ")}.` : ` Try "ml avail" to list available tools.`;
    throw new Error(`Lmod: The following module(s) are unknown: "${name}".${hint}`);
  }
  if (!version) return { build: builds[0] };
  const same = builds.filter((b) => compareVersions(b.version, version) === 0);
  const exact = (date ? same.find((b) => b.date === date) : undefined) ?? same[0];
  if (exact) return { build: exact };
  const newer = builds
    .filter((b) => compareVersions(b.version, version) > 0)
    .sort((a, b) => compareVersions(a.version, b.version) || b.date.localeCompare(a.date));
  const chosen = newer[0] ?? builds[0];
  const available = [...new Set(builds.map((b) => b.version))].join(", ");
  return {
    build: chosen,
    note: `Note: ${tool}/${version} not found; using ${chosen.name}/${chosen.version} (available: ${available}).`,
  };
}

export interface LinuxEmuModulesOptions {
  getCatalog: () => Promise<ApplicationCatalog>;
  resolveContainerRoot: (buildId: string, cvmfsRoot: string) => Promise<string>;
  mountPath: string;
}

export async function installLinuxEmuModules(vm: KernelHandle, options: LinuxEmuModulesOptions): Promise<void> {
  const prepared = new Map<string, Promise<PreparedModule>>();
  const binEntries = new Map<string, { wrapper: Uint8Array; commands: Set<string>; list: string[] }>();
  let nextJobId = 1;

  const prepareBuild = (catalog: ApplicationCatalog, build: ApplicationBuild): Promise<PreparedModule> => {
    let p = prepared.get(build.id);
    if (!p) {
      p = (async () => {
        const cvmfsRoot = `${options.mountPath}/containers/${build.id}/${build.id}.simg`;
        const [root, listed] = await Promise.all([
          options.resolveContainerRoot(build.id, cvmfsRoot),
          catalog.commands(build.id).catch(() => [] as string[]),
        ]);
        const filtered = listed.filter((c) => c && !c.includes("/") && !KEEP.test(c));
        const commands = filtered.length ? filtered : [build.name];
        const wrapper = enc.encode(containerWrapper(build.id, root));
        binEntries.set(build.id, { wrapper, commands: new Set(commands), list: commands });
        return { root, commands };
      })();
      p.catch(() => prepared.delete(build.id));
      prepared.set(build.id, p);
    }
    return p;
  };

  async function runJob(jobId: number, encoded: string): Promise<void> {
    const errPath = `/tmp/.ndm-${jobId}.err`;
    const outPath = `/tmp/.ndm-${jobId}.out`;
    const donePath = `/tmp/.ndm-${jobId}.done`;
    let errText = "";
    const say = async (text: string) => {
      errText += text;
      await vm.writeGuestFile!(errPath, enc.encode(errText), 0o644);
    };

    const codeLines: string[] = [];
    let failed = false;

    try {
      const req = parseRequest(encoded);
      const loaded: Loaded[] = req.ndModules.split(":").filter(Boolean).map((entry) => {
        const [name, build] = entry.split("|");
        return { name, build };
      });
      const before = loaded.map((e) => e.build).join(",");
      const cmdArgs = req.how === "ml" ? mlTranslate(req.args) : req.args;
      const [sub, ...rest] = cmdArgs;

      const needCatalog = async () => {
        let settled = false;
        const p = options.getCatalog();
        void p.finally(() => { settled = true; });
        await Promise.resolve();
        if (!settled) await say("\x1b[2mWaiting for Neurodesk CVMFS catalog…\x1b[0m\n");
        return p;
      };

      const findLoaded = (name: string) => {
        const lower = name.toLowerCase();
        return loaded.findIndex((e) =>
          e.name.toLowerCase() === lower ||
          e.build.toLowerCase() === lower ||
          e.name.split("/")[0].toLowerCase() === lower
        );
      };

      switch (sub) {
        case undefined:
        case "help":
        case "-h":
        case "--help":
          await say(`${USAGE}\n`);
          break;

        case "list": {
          const terse = rest.includes("-t");
          if (!loaded.length) {
            if (!terse) await say("No modules loaded\n");
          } else if (terse) {
            await say(`${loaded.map((e) => e.name).join("\n")}\n`);
          } else {
            await say("\nCurrently Loaded Modules:\n" +
              columns(loaded.map((e, i) => `${i + 1}) ${e.name}`), req.cols, "  ") + "\n\n");
          }
          break;
        }

        case "is-loaded": {
          const ok = rest.length > 0 && rest.every((n) => findLoaded(n) >= 0);
          if (!ok) failed = true;
          break;
        }

        case "purge":
          loaded.length = 0;
          break;

        case "unload":
        case "rm":
        case "del":
          for (const name of rest) {
            const idx = findLoaded(name);
            if (idx < 0) await say(`The following module(s) are not loaded: "${name}"\n`);
            else loaded.splice(idx, 1);
          }
          break;

        case "load":
        case "add": {
          if (!rest.length) {
            await say("module load: name the modules to load, e.g. ml niimath\n");
            failed = true;
            break;
          }
          const catalog = await needCatalog();
          const tools = groupX86Tools(catalog);
          for (const name of rest) {
            const { build, note } = resolveX86Module(name, tools);
            const modName = `${build.name}/${build.version}`;
            const prev = loaded.findIndex((e) => e.name.split("/")[0].toLowerCase() === build.name.toLowerCase());
            if (prev >= 0 && loaded[prev].build === build.id) continue;
            if (!prepared.has(build.id)) {
              await say(`\x1b[2mPreparing ${modName} (${build.id})…\x1b[0m\n`);
            }
            const info = await prepareBuild(catalog, build);
            if (note) await say(`${note}\n`);
            if (prev >= 0) {
              await say(`The following have been reloaded with a version change:\n  1) ${loaded[prev].name} => ${modName}\n`);
              loaded.splice(prev, 1);
            }
            loaded.push({ name: modName, build: build.id });
            const srcTag = info.root.startsWith(options.mountPath) ? "CVMFS" : "S3 stream";
            const count = `${info.commands.length} command${info.commands.length === 1 ? "" : "s"}`;
            await say(`Loaded ${modName} (${count}, ${srcTag}): ${build.id}\n`);
          }
          break;
        }

        case "avail":
        case "av": {
          const terse = rest.includes("-t");
          const filters = rest.filter((a) => a !== "-t");
          const catalog = await needCatalog();
          const tools = groupX86Tools(catalog);
          const allLabels: string[] = [];
          for (const [tool, builds] of [...tools].sort(([a], [b]) => a.localeCompare(b))) {
            const versions = [...new Map(builds.map((b) => [b.version, b])).values()]
              .sort((a, b) => compareVersions(a.version, b.version));
            for (const b of versions) {
              const label = `${tool}/${b.version}`;
              if (filters.length && !filters.some((f) => label.toLowerCase().includes(f.toLowerCase()))) continue;
              if (terse) {
                allLabels.push(label);
              } else {
                const marks = [
                  loaded.some((e) => e.build === b.id) ? "L" : "",
                  b.id === builds[0].id ? "D" : "",
                ].filter(Boolean);
                allLabels.push(marks.length ? `${label} (${marks.join(",")})` : label);
              }
            }
          }
          if (!allLabels.length) {
            await say(`No module(s) found.${filters.length ? ` Try "ml spider ${filters.join(" ")}"` : ""}\n`);
          } else if (terse) {
            await say(`${allLabels.join("\n")}\n`);
          } else {
            const title = " Neurodesk x86_64 Modules ";
            const side = Math.max(3, Math.floor((req.cols - title.length) / 2));
            await say(
              `\n${"-".repeat(side)}${title}${"-".repeat(Math.max(3, req.cols - side - title.length))}\n` +
              columns(allLabels, req.cols, "  ") +
              `\n\n  Where:\n   D:  Default Module (newest x86_64 build)\n   L:  Module is loaded\n\n` +
              `Use "ml <name>" to load a module (e.g. ml niimath).\n`
            );
          }
          break;
        }

        case "spider": {
          const catalog = await needCatalog();
          const tools = groupX86Tools(catalog);
          if (!rest.length) {
            const lines = ["\nThe following x86_64 modules are available:\n"];
            for (const [tool, builds] of [...tools].sort(([a], [b]) => a.localeCompare(b))) {
              const vers = [...new Set(builds.map((b) => `${tool}/${b.version}`))];
              lines.push(`  ${tool}: ${vers.join(", ")}`);
            }
            await say(`${lines.join("\n")}\n`);
            break;
          }
          const rule = "-".repeat(72);
          for (const name of rest) {
            const [tool, ver] = name.split("/", 2);
            const matches = [...tools].filter(([c]) => c.toLowerCase().includes(tool.toLowerCase()));
            if (!matches.length) {
              await say(`Unable to find: "${name}".\n`);
              failed = true;
              continue;
            }
            if (ver) {
              const { build, note } = resolveX86Module(name, tools);
              const cmds = (await catalog.commands(build.id).catch(() => [])).filter((c) => !KEEP.test(c));
              const out = [`\n${rule}\n  ${build.name}: ${build.name}/${build.version}\n${rule}`];
              if (note) out.push(`    ${note}`);
              out.push(`    Container: ${build.id} (x86_64, built ${build.date})`);
              if (cmds.length) {
                out.push(`    Commands (${cmds.length}):\n      ${wrap(cmds.join(" "), 68).join("\n      ")}`);
              }
              out.push(`\n    Load directly with: ml ${build.name}/${build.version}\n`);
              await say(`${out.join("\n")}\n`);
            } else {
              for (const [cand, builds] of matches.sort(([a], [b]) => a.localeCompare(b))) {
                const vers = [...new Set(builds.map((b) => b.version))].sort(compareVersions);
                const out = [`\n${rule}\n  ${cand}:\n${rule}`, "    Versions:"];
                for (const v of vers) out.push(`      ${cand}/${v}`);
                out.push(`\n  Load with: ml ${cand}   (or details: ml spider ${cand}/${vers[vers.length - 1]})\n`);
                await say(`${out.join("\n")}\n`);
              }
            }
          }
          break;
        }

        case "show":
        case "display": {
          const catalog = await needCatalog();
          const tools = groupX86Tools(catalog);
          for (const name of rest) {
            const { build } = resolveX86Module(name, tools);
            const info = await prepareBuild(catalog, build);
            await say(
              `${MODULES_BINS_MOUNT}/${build.id}:\n` +
              `  container  ${build.id} (x86_64) mounted at ${info.root}\n` +
              `  prepend_path("PATH", "${MODULES_BINS_MOUNT}/${build.id}")  (${info.commands.length} commands)\n`
            );
          }
          break;
        }

        default:
          await say(`module: unknown subcommand "${sub}". Try "module help".\n`);
          failed = true;
      }

      const after = loaded.map((e) => e.build).join(",");
      if (before !== after) {
        const isOurs = (dir: string) => dir.startsWith(`${MODULES_DIR}/`);
        const basePath = req.path.split(":").filter((d) => d && !isOurs(d));
        const modDirs = [...loaded].reverse().map((e) => `${MODULES_BINS_MOUNT}/${e.build}`);
        const names = loaded.map((e) => e.name).join(":");
        codeLines.push(`export PATH=${quote([...modDirs, ...basePath].join(":"))}`);
        codeLines.push(names ? `export LOADEDMODULES=${quote(names)}` : "unset LOADEDMODULES");
        codeLines.push(
          loaded.length
            ? `export _ND_MODULES=${quote(loaded.map((e) => `${e.name}|${e.build}`).join(":"))}`
            : "unset _ND_MODULES"
        );
        codeLines.push("hash -r 2>/dev/null || true");
      }
    } catch (error) {
      await say(`${error instanceof Error ? error.message : String(error)}\n`);
      failed = true;
    }

    if (failed) codeLines.push("false");
    await vm.writeGuestFile!(outPath, enc.encode(codeLines.length ? `${codeLines.join("\n")}\n` : ""), 0o644);
    await vm.writeGuestFile!(donePath, enc.encode(failed ? "1\n" : "0\n"), 0o644);
  }

  // Non-blocking Host VFS mounted at `/run/module-rpc`:
  // Opening `/start/<url-safe-b64-segments>` immediately allocates a jobId and starts `runJob`
  // asynchronously, returning in < 0.5 ms so `kernel.worker.ts` NEVER blocks or deadlocks.
  const jobsByPath = new Map<string, Uint8Array>();

  const getOrStartJob = (path: string): Uint8Array | null => {
    if (!path.startsWith("/start/")) return null;
    let resp = jobsByPath.get(path);
    if (!resp) {
      const id = nextJobId++;
      const encoded = path.slice("/start/".length).replace(/\//g, "");
      resp = enc.encode(`${id}\n`);
      jobsByPath.set(path, resp);
      // Evict oldest job path mappings if many calls accumulate
      if (jobsByPath.size > 64) {
        const oldest = jobsByPath.keys().next().value;
        if (oldest !== undefined) jobsByPath.delete(oldest);
      }
      void runJob(id, encoded);
    }
    return resp;
  };

  const rpcFs: Fs = {
    async getattr(path: string): Promise<FsAttr> {
      if (path === "/" || path === "/start") return { type: "dir", mode: 0o555 };
      if (path.startsWith("/start/")) {
        if (path.endsWith("/run")) {
          const data = getOrStartJob(path.slice(0, -4));
          return { type: "file", mode: 0o444, size: data ? data.byteLength : 0 };
        }
        return { type: "dir", mode: 0o555 };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    async readdir(path: string) {
      if (path === "/") return [{ name: "start", type: "dir" as const }];
      return [];
    },
    async open(path: string) {
      const data = path.endsWith("/run") ? (getOrStartJob(path.slice(0, -4)) ?? new Uint8Array(0)) : new Uint8Array(0);
      return {
        async read(offset: number, length: number): Promise<Uint8Array> {
          if (offset >= data.byteLength || length <= 0) return new Uint8Array(0);
          return data.subarray(offset, Math.min(data.byteLength, offset + length));
        },
        async write(): Promise<number> { return 0; },
      };
    },
  };

  // Instant O(1) virtual bin mount (`/run/modules/bins/<buildId>/<cmd>`):
  // Exposes 1,000+ commands (e.g. FSL, FreeSurfer, AFNI) in < 0.1 ms with zero `ln` forks!
  const binsFs: Fs = {
    async getattr(path: string): Promise<FsAttr> {
      if (path === "/") return { type: "dir", mode: 0o555 };
      const parts = path.split("/").filter(Boolean);
      if (parts.length === 1) {
        if (binEntries.has(parts[0])) return { type: "dir", mode: 0o555 };
      } else if (parts.length === 2) {
        const entry = binEntries.get(parts[0]);
        if (entry && (parts[1] === "run" || entry.commands.has(parts[1]))) {
          return { type: "file", mode: 0o755, size: entry.wrapper.byteLength };
        }
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    async readdir(path: string) {
      if (path === "/") {
        return [...binEntries.keys()].map((name) => ({ name, type: "dir" as const }));
      }
      const parts = path.split("/").filter(Boolean);
      if (parts.length === 1) {
        const entry = binEntries.get(parts[0]);
        if (entry) return entry.list.map((name) => ({ name, type: "file" as const }));
      }
      return [];
    },
    async open(path: string) {
      const parts = path.split("/").filter(Boolean);
      const entry = parts.length === 2 ? binEntries.get(parts[0]) : undefined;
      const data = entry && (parts[1] === "run" || entry.commands.has(parts[1])) ? entry.wrapper : new Uint8Array(0);
      return {
        async read(offset: number, length: number): Promise<Uint8Array> {
          if (offset >= data.byteLength || length <= 0) return new Uint8Array(0);
          return data.subarray(offset, Math.min(data.byteLength, offset + length));
        },
        async write(): Promise<number> { return 0; },
      };
    },
  };

  await vm.mount(MODULES_BINS_MOUNT, binsFs, { readOnly: true });
  await vm.mount(RPC_MOUNT, rpcFs, { readOnly: true });
  await vm.writeGuestFile!(`${MODULES_DIR}/init.sh`, enc.encode(INIT_SH), 0o644);
  await vm.writeGuestFile!("/usr/local/bin/_module", enc.encode(MODULE_CLIENT_SH), 0o755);
}
