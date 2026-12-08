import git from "isomorphic-git";
import { toWorkspacePath } from "./fs.ts";
import { hashGitBlobBytes, hashGitBlobStream } from "./sha1.ts";
import {
  ensureParentDirs,
  findRepoRoot,
  getAuthor,
  joinGitPath,
  loadGlobalConfig,
  repoRelative,
  resolveRevision,
  saveGlobalConfig,
  withRepoLock,
  type GitCommandContext,
  type GlobalGitConfig,
} from "./context.ts";

export async function runWorktreeCommand(
  sub: string,
  args: string[],
  ctx: GitCommandContext,
): Promise<number | undefined> {
  const { fs, workspace, cwd, env, stdout, stderr } = ctx;
  switch (sub) {
      case "init": {
        let defaultBranch = loadGlobalConfig()["init.defaultbranch"] || "main";
        let targetArg = "";
        for (let j = 0; j < args.length; j++) {
          if (args[j] === "-b" || args[j] === "--initial-branch") {
            defaultBranch = args[++j] || defaultBranch;
          } else if (args[j].startsWith("--initial-branch=")) {
            defaultBranch = args[j].slice("--initial-branch=".length) || defaultBranch;
          } else if (args[j] === "-q" || args[j] === "--quiet") {
            // ignored
          } else if (args[j].startsWith("-")) {
            await stderr(`git init: unsupported option '${args[j]}'\n`);
            return 1;
          } else if (!targetArg) {
            targetArg = args[j];
          }
        }
        const dir = targetArg ? joinGitPath(cwd, targetArg) : cwd;
        return await withRepoLock(dir, async () => {
          const wsDir = toWorkspacePath(dir);
          if (wsDir && !(await workspace.exists(wsDir))) {
            await ensureParentDirs(workspace, wsDir);
            await workspace.mkdir(wsDir);
          }
          await git.init({ fs, dir, defaultBranch });
          await git.setConfig({ fs, dir, path: "core.symlinks", value: false });
          await git.setConfig({ fs, dir, path: "core.filemode", value: false });
          await stdout(`Initialized empty Git repository in /data${dir === "/" ? "" : dir}/.git/\n`);
          return 0;
        });
      }
      case "config": {
        let isGlobal = false;
        let isList = false;
        let isUnset = false;
        const positional: string[] = [];
        for (const a of args) {
          if (a === "--global") isGlobal = true;
          else if (a === "--local") isGlobal = false;
          else if (a === "-l" || a === "--list") isList = true;
          else if (a === "--unset") isUnset = true;
          else if (a.startsWith("-")) {
            await stderr(`git config: unsupported option '${a}'\n`);
            return 1;
          } else {
            positional.push(a);
          }
        }
        if (isGlobal) {
          const cfg = loadGlobalConfig() as Record<string, string | undefined>;
          if (isList) {
            for (const [k, v] of Object.entries(cfg)) {
              if (v !== undefined) await stdout(`${k}=${v}\n`);
            }
            return 0;
          }
          const key = positional[0]?.toLowerCase();
          if (!key) {
            await stderr("usage: git config --global [--list | <key> [<value>]]\n");
            return 1;
          }
          if (isUnset) {
            delete cfg[key];
            saveGlobalConfig(cfg as GlobalGitConfig);
            return 0;
          }
          if (positional.length === 1) {
            if (cfg[key] === undefined) return 1;
            await stdout(`${cfg[key]}\n`);
            return 0;
          }
          cfg[key] = positional[1];
          saveGlobalConfig(cfg as GlobalGitConfig);
          return 0;
        }
        const dir = await findRepoRoot(fs, cwd);
        if (isList) {
          const g = loadGlobalConfig() as Record<string, string | undefined>;
          for (const [k, v] of Object.entries(g)) {
            if (v !== undefined) await stdout(`${k}=${v}\n`);
          }
          for (const key of ["user.name", "user.email", "http.corsProxy", "core.symlinks", "core.filemode", "remote.origin.url"]) {
            const val = await git.getConfig({ fs, dir, path: key }).catch(() => undefined);
            if (val !== undefined) await stdout(`${key}=${val}\n`);
          }
          return 0;
        }
        const key = positional[0];
        if (!key) {
          await stderr("usage: git config [--global] <key> [<value>]\n");
          return 1;
        }
        if (isUnset) {
          await withRepoLock(dir, () => git.setConfig({ fs, dir, path: key, value: undefined }));
          return 0;
        }
        if (positional.length === 1) {
          const local = await git.getConfig({ fs, dir, path: key }).catch(() => undefined);
          const fallback = (loadGlobalConfig() as Record<string, string | undefined>)[key.toLowerCase()];
          const value = local ?? fallback;
          if (value === undefined) return 1;
          await stdout(`${value}\n`);
          return 0;
        }
        await withRepoLock(dir, () => git.setConfig({ fs, dir, path: key, value: positional[1] }));
        return 0;
      }
      case "status": {
        let short = false;
        for (const a of args) {
          if (a === "-s" || a === "--short" || a === "--porcelain") short = true;
          else if (a.startsWith("-")) {
            await stderr(`git status: unsupported option '${a}'\n`);
            return 1;
          }
        }
        const dir = await findRepoRoot(fs, cwd);
        const matrix = await git.statusMatrix({ fs, dir });
        if (short) {
          for (const [filepath, head, workdir, stage] of matrix) {
            if (head === 1 && workdir === 1 && stage === 1) continue;
            let x = " ";
            let y = " ";
            if (head === 0 && stage === 0 && workdir === 2) {
              x = "?"; y = "?";
            } else {
              if (head === 0 && (stage === 2 || stage === 3)) x = "A";
              else if (head === 1 && stage === 0) x = "D";
              else if (head === 1 && (stage === 2 || stage === 3)) x = "M";

              if (workdir === 0 && stage !== 0) y = "D";
              else if (workdir === 2 && stage === 3) y = "M";
              else if (workdir === 2 && stage === 1 && head === 1) y = "M";
              else if (workdir === 2 && stage === 0 && head === 1) y = "?";
            }
            if (x !== " " || y !== " ") {
              await stdout(`${x}${y} ${filepath}\n`);
            }
          }
          return 0;
        }

        const branch = await git.currentBranch({ fs, dir, fullname: false }).catch(() => undefined);
        await stdout(branch ? `On branch ${branch}\n` : "HEAD detached\n");
        const staged: string[] = [];
        const unstaged: string[] = [];
        const untracked: string[] = [];
        for (const [filepath, head, workdir, stage] of matrix) {
          if (head === 0 && stage === 0 && workdir === 2) {
            untracked.push(filepath);
            continue;
          }
          if (head === 0 && (stage === 2 || stage === 3)) staged.push(`new file:   ${filepath}`);
          else if (head === 1 && stage === 0) staged.push(`deleted:    ${filepath}`);
          else if (head === 1 && (stage === 2 || stage === 3)) staged.push(`modified:   ${filepath}`);

          if (workdir === 0 && stage !== 0) unstaged.push(`deleted:    ${filepath}`);
          else if (workdir === 2 && (stage === 3 || (stage === 1 && head === 1))) unstaged.push(`modified:   ${filepath}`);
        }
        if (staged.length) {
          await stdout("\nChanges to be committed:\n");
          for (const line of staged) await stdout(`\t${line}\n`);
        }
        if (unstaged.length) {
          await stdout("\nChanges not staged for commit:\n");
          for (const line of unstaged) await stdout(`\t${line}\n`);
        }
        if (untracked.length) {
          await stdout("\nUntracked files:\n");
          for (const f of untracked) await stdout(`\t${f}\n`);
        }
        if (!staged.length && !unstaged.length && !untracked.length) {
          await stdout("nothing to commit, working tree clean\n");
        }
        return 0;
      }
      case "add": {
        const dir = await findRepoRoot(fs, cwd);
        let all = false;
        let updateOnly = false;
        const specs: string[] = [];
        for (const a of args) {
          if (a === "-A" || a === "--all") all = true;
          else if (a === "-u" || a === "--update") updateOnly = true;
          else if (a === "--") continue;
          else if (a.startsWith("-")) {
            await stderr(`git add: unsupported option '${a}'\n`);
            return 1;
          } else {
            specs.push(a);
          }
        }
        if (!all && !updateOnly && !specs.length) {
          await stderr("Nothing specified, nothing added.\n");
          return 1;
        }
        return await withRepoLock(dir, async () => {
          const matrix = await git.statusMatrix({ fs, dir });
          const targets = (all || (updateOnly && !specs.length)) ? [""] : specs.map((s) => repoRelative(dir, cwd, s));
          const match = (filepath: string) => targets.some((t) => !t || filepath === t || filepath.startsWith(`${t}/`));
          let matchedAny = false;
          for (const [filepath, head, workdir, stage] of matrix) {
            if (!match(filepath)) continue;
            if (updateOnly && head === 0 && stage === 0) continue;
            matchedAny = true;
            // Skip already-up-to-date entries to avoid re-hashing unchanged files.
            if ((workdir === 1 && stage === 1) || (workdir === 2 && stage === 2)) continue;
            if (workdir === 0) {
              if (stage !== 0) await git.remove({ fs, dir, filepath });
            } else {
              await git.add({ fs, dir, filepath });
            }
          }
          if (!all && !updateOnly && !matchedAny) {
            await stderr(`fatal: pathspec '${specs[0]}' did not match any files\n`);
            return 1;
          }
          return 0;
        });
      }
      case "rm": {
        const dir = await findRepoRoot(fs, cwd);
        let cached = false;
        let recursive = false;
        let force = false;
        const specs: string[] = [];
        for (const a of args) {
          if (a === "--cached") cached = true;
          else if (a === "-r") recursive = true;
          else if (a === "-f" || a === "--force") force = true;
          else if (a === "-rf" || a === "-fr") { recursive = true; force = true; }
          else if (a === "--") continue;
          else if (a.startsWith("-")) {
            await stderr(`git rm: unsupported option '${a}'\n`);
            return 1;
          } else {
            specs.push(a);
          }
        }
        if (!specs.length) {
          await stderr("usage: git rm [--cached] [-r] [-f] <file>...\n");
          return 1;
        }
        return await withRepoLock(dir, async () => {
          const tracked = await git.listFiles({ fs, dir });
          const matrix = await git.statusMatrix({ fs, dir });
          const dirtyMap = new Map<string, boolean>();
          for (const [filepath, head, workdir, stage] of matrix) {
            const hasLocalEdits = workdir === 2 && (stage === 3 || (stage === 1 && head === 1));
            const hasStagedEdits = head !== stage;
            dirtyMap.set(filepath, hasLocalEdits || hasStagedEdits);
          }
          const planned: string[] = [];
          for (const spec of specs) {
            const rel = repoRelative(dir, cwd, spec);
            const exact = tracked.includes(rel);
            const children = tracked.filter((f) => f.startsWith(`${rel}/`));
            if (!exact && children.length > 0 && !recursive) {
              await stderr(`fatal: not removing '${spec}' recursively without -r\n`);
              return 1;
            }
            const toRemove = exact ? [rel] : children;
            if (!toRemove.length) {
              await stderr(`fatal: pathspec '${spec}' did not match any files\n`);
              return 1;
            }
            for (const filepath of toRemove) {
              if (!force && !cached && dirtyMap.get(filepath)) {
                await stderr(`error: '${filepath}' has local modifications (use -f to force removal or --cached to keep the file)\n`);
                return 1;
              }
              planned.push(filepath);
            }
          }
          for (const filepath of planned) {
            await git.remove({ fs, dir, filepath });
            if (!cached) {
              const wsPath = toWorkspacePath(`${dir === "/" ? "" : dir}/${filepath}`);
              if (wsPath && await workspace.exists(wsPath)) {
                await workspace.remove(wsPath);
              }
            }
            await stdout(`rm '${filepath}'\n`);
          }
          return 0;
        });
      }
      case "mv": {
        const dir = await findRepoRoot(fs, cwd);
        const positional = args.filter((a) => !a.startsWith("-"));
        if (positional.length !== 2) {
          await stderr("usage: git mv <source> <destination>\n");
          return 1;
        }
        return await withRepoLock(dir, async () => {
          const srcRel = repoRelative(dir, cwd, positional[0]);
          let dstRel = repoRelative(dir, cwd, positional[1]);
          const srcWs = toWorkspacePath(`${dir === "/" ? "" : dir}/${srcRel}`);
          let dstWs = toWorkspacePath(`${dir === "/" ? "" : dir}/${dstRel}`);
          if (!srcWs || !(await workspace.exists(srcWs))) {
            await stderr(`fatal: bad source, source=${positional[0]}, destination=${positional[1]}\n`);
            return 1;
          }
          if (dstWs && await workspace.exists(dstWs)) {
            const dstStat = await workspace.stat(dstWs);
            if (dstStat.type === "dir") {
              const base = srcRel.split("/").pop()!;
              dstRel = dstRel ? `${dstRel}/${base}` : base;
              dstWs = toWorkspacePath(`${dir === "/" ? "" : dir}/${dstRel}`);
            } else {
              await stderr(`fatal: destination exists, source=${positional[0]}, destination=${positional[1]}\n`);
              return 1;
            }
          }
          await ensureParentDirs(workspace, dstWs);
          await workspace.rename(srcWs, dstWs);
          await git.remove({ fs, dir, filepath: srcRel });
          await git.add({ fs, dir, filepath: dstRel });
          return 0;
        });
      }
      case "commit": {
        const dir = await findRepoRoot(fs, cwd);
        let message = "";
        let stageTracked = false;
        let allowEmpty = false;
        for (let j = 0; j < args.length; j++) {
          const a = args[j];
          if (a === "-m" || a === "--message") {
            message = message ? `${message}\n\n${args[++j] ?? ""}` : (args[++j] ?? "");
          } else if (a.startsWith("-m") && a.length > 2) {
            const part = a.slice(2);
            message = message ? `${message}\n\n${part}` : part;
          } else if (a === "-am" || a === "-ma") {
            stageTracked = true;
            const part = args[++j] ?? "";
            message = message ? `${message}\n\n${part}` : part;
          } else if (a === "-a" || a === "--all") {
            stageTracked = true;
          } else if (a === "--allow-empty") {
            allowEmpty = true;
          } else if (a.startsWith("-")) {
            await stderr(`git commit: unsupported option '${a}'\n`);
            return 1;
          }
        }
        if (!message.trim()) {
          await stderr("error: switch `-m <msg>` is required in browser git\n");
          return 1;
        }
        return await withRepoLock(dir, async () => {
          if (stageTracked) {
            const matrix = await git.statusMatrix({ fs, dir });
            for (const [filepath, head, workdir, stage] of matrix) {
              if (head === 0) continue;
              if ((workdir === 1 && stage === 1) || (workdir === 2 && stage === 2)) continue;
              if (workdir === 0) await git.remove({ fs, dir, filepath });
              else await git.add({ fs, dir, filepath });
            }
          }
          if (!allowEmpty) {
            const matrix = await git.statusMatrix({ fs, dir });
            const hasStaged = matrix.some(([, head, , stage]) => head !== stage);
            if (!hasStaged) {
              await stdout("nothing to commit (use `git add` to stage changes)\n");
              return 1;
            }
          }
          const author = await getAuthor(fs, dir, env);
          const oid = await git.commit({ fs, dir, author, message });
          const branch = await git.currentBranch({ fs, dir, fullname: false }).catch(() => "HEAD");
          const firstLine = message.split(/\r?\n/, 1)[0];
          await stdout(`[${branch ?? "HEAD"} ${oid.slice(0, 7)}] ${firstLine}\n`);
          return 0;
        });
      }
      case "reset": {
        const dir = await findRepoRoot(fs, cwd);
        let mode: "soft" | "mixed" | "hard" = "mixed";
        let seenDash = false;
        const beforeDash: string[] = [];
        const afterDash: string[] = [];
        for (const a of args) {
          if (!seenDash && a === "--") {
            seenDash = true;
          } else if (seenDash) {
            afterDash.push(a);
          } else if (a === "--soft") mode = "soft";
          else if (a === "--mixed") mode = "mixed";
          else if (a === "--hard") mode = "hard";
          else if (a.startsWith("-")) {
            await stderr(`git reset: unsupported option '${a}'\n`);
            return 1;
          } else {
            beforeDash.push(a);
          }
        }
        return await withRepoLock(dir, async () => {
          // Path-scoped unstaging: `git reset -- <paths...>` or `git reset <path>`
          let paths = afterDash;
          let targetRef = beforeDash[0] || "HEAD";
          if (!paths.length && beforeDash.length > 0) {
            const isRef = await resolveRevision(fs, dir, beforeDash[0]).then(() => true, () => false);
            if (!isRef) {
              paths = beforeDash;
              targetRef = "HEAD";
            }
          }
          if (paths.length > 0) {
            const resolvedTarget = await resolveRevision(fs, dir, targetRef);
            for (const p of paths) {
              const rel = repoRelative(dir, cwd, p);
              await git.resetIndex({ fs, dir, filepath: rel, ref: resolvedTarget });
            }
            return 0;
          }
          const oid = await resolveRevision(fs, dir, targetRef);
          // Snapshot tracked paths BEFORE moving HEAD/index so `--hard` deletes files
          // introduced only by discarded commits or staged in the previous index.
          const oldTracked = new Set<string>(await git.listFiles({ fs, dir }));
          const headFiles = await git.listFiles({ fs, dir, ref: "HEAD" }).catch(() => [] as string[]);
          for (const f of headFiles) oldTracked.add(f);

          const current = await git.currentBranch({ fs, dir, fullname: false }).catch(() => undefined);
          if (current) {
            await git.writeRef({ fs, dir, ref: `refs/heads/${current}`, value: oid, force: true });
          } else {
            await git.writeRef({ fs, dir, ref: "HEAD", value: oid, force: true });
          }
          const keep = new Set<string>(await git.listFiles({ fs, dir, ref: oid }));
          if (mode === "mixed" || mode === "hard") {
            const allTracked = new Set<string>([...oldTracked, ...keep]);
            for (const filepath of allTracked) {
              await git.resetIndex({ fs, dir, filepath, ref: oid });
            }
          }
          if (mode === "hard") {
            await git.checkout({ fs, dir, ref: current ? `refs/heads/${current}` : oid, force: true });
            for (const filepath of oldTracked) {
              if (keep.has(filepath)) continue;
              const wsPath = toWorkspacePath(`${dir === "/" ? "" : dir}/${filepath}`);
              if (wsPath && await workspace.exists(wsPath)) {
                await workspace.remove(wsPath);
              }
            }
          }
          const { commit } = await git.readCommit({ fs, dir, oid });
          await stdout(`HEAD is now at ${oid.slice(0, 7)} ${commit.message.split(/\r?\n/, 1)[0]}\n`);
          return 0;
        });
      }
      case "rev-parse": {
        const dir = await findRepoRoot(fs, cwd);
        let abbrevRef = false;
        let short = false;
        let showToplevel = false;
        const positional: string[] = [];
        for (const a of args) {
          if (a === "--abbrev-ref") abbrevRef = true;
          else if (a === "--short") short = true;
          else if (a === "--show-toplevel") showToplevel = true;
          else if (a === "--is-inside-work-tree") {
            await stdout("true\n");
            return 0;
          } else if (a.startsWith("-")) {
            await stderr(`git rev-parse: unsupported option '${a}'\n`);
            return 1;
          } else positional.push(a);
        }
        if (showToplevel) {
          await stdout(`/data${dir === "/" ? "" : dir}\n`);
          return 0;
        }
        const ref = positional[0] || "HEAD";
        if (abbrevRef && ref === "HEAD") {
          const branch = await git.currentBranch({ fs, dir, fullname: false });
          await stdout(`${branch ?? "HEAD"}\n`);
          return 0;
        }
        const oid = await resolveRevision(fs, dir, ref);
        await stdout(`${short ? oid.slice(0, 7) : oid}\n`);
        return 0;
      }
      case "ls-files": {
        const dir = await findRepoRoot(fs, cwd);
        const files = await git.listFiles({ fs, dir });
        for (const f of files) await stdout(`${f}\n`);
        return 0;
      }
    default:
      return undefined;
  }
}
