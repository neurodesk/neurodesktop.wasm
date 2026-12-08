import git from "isomorphic-git";
import { toWorkspacePath } from "./fs.ts";
import { hashGitBlobBytes, hashGitBlobStream } from "./sha1.ts";
import {
  ensureParentDirs,
  findRepoRoot,
  getAuthor,
  readBlobAtHead,
  readBlobFromIndex,
  repoRelative,
  resolveRevision,
  withRepoLock,
  type GitCommandContext,
} from "./context.ts";
import { formatPatch, MAX_RAW_DIFF_BYTES } from "./patch.ts";

export async function runHistoryCommand(
  sub: string,
  args: string[],
  ctx: GitCommandContext,
): Promise<number | undefined> {
  const { fs, workspace, cwd, env, stdout, stderr, signal } = ctx;
  switch (sub) {
      case "log": {
        const dir = await findRepoRoot(fs, cwd);
        let oneline = false;
        let depth: number | undefined = 50;
        let ref = "HEAD";
        for (let j = 0; j < args.length; j++) {
          const a = args[j];
          if (a === "--oneline") oneline = true;
          else if (a === "-n" || a === "--max-count") depth = Number(args[++j]) || 50;
          else if (/^-\d+$/.test(a)) depth = Number(a.slice(1)) || 50;
          else if (a.startsWith("-n")) depth = Number(a.slice(2)) || 50;
          else if (a.startsWith("-")) {
            await stderr(`git log: unsupported option '${a}'\n`);
            return 1;
          } else {
            ref = a;
          }
        }
        const resolvedRef = await resolveRevision(fs, dir, ref);
        const commits = await git.log({ fs, dir, ref: resolvedRef, depth });
        for (const entry of commits) {
          if (oneline) {
            await stdout(`${entry.oid.slice(0, 7)} ${entry.commit.message.split(/\r?\n/, 1)[0]}\n`);
          } else {
            const date = new Date(entry.commit.author.timestamp * 1000).toUTCString();
            await stdout(`commit ${entry.oid}\nAuthor: ${entry.commit.author.name} <${entry.commit.author.email}>\nDate:   ${date}\n\n`);
            for (const line of entry.commit.message.trimEnd().split("\n")) {
              await stdout(`    ${line}\n`);
            }
            await stdout("\n");
          }
        }
        return 0;
      }
      case "diff": {
        const dir = await findRepoRoot(fs, cwd);
        let cached = false;
        let nameOnly = false;
        const pathspecs: string[] = [];
        let afterDashDash = false;
        for (const a of args) {
          if (!afterDashDash && a === "--") {
            afterDashDash = true;
          } else if (!afterDashDash && (a === "--cached" || a === "--staged")) {
            cached = true;
          } else if (!afterDashDash && a === "--name-only") {
            nameOnly = true;
          } else if (!afterDashDash && a.startsWith("-")) {
            await stderr(`git diff: unsupported option '${a}'\n`);
            return 1;
          } else {
            pathspecs.push(repoRelative(dir, cwd, a));
          }
        }
        const match = (filepath: string) =>
          pathspecs.length === 0 || pathspecs.some((p) => !p || filepath === p || filepath.startsWith(`${p}/`));

        if (cached) {
          // Compare HEAD vs STAGE by object ID first (zero blob reads for clean files of any size).
          let hasHead = false;
          try {
            await resolveRevision(fs, dir, "HEAD");
            hasHead = true;
          } catch {}
          const entries: { filepath: string; headOid?: string; stageOid?: string }[] = [];
          await git.walk({
            fs,
            dir,
            trees: hasHead ? [git.TREE({ ref: "HEAD" }), git.STAGE()] : [git.STAGE()],
            map: async (filepath, walkers) => {
              if (filepath === ".") return undefined;
              const headW = hasHead ? walkers[0] : null;
              const stageW = hasHead ? walkers[1] : walkers[0];
              const headType = headW ? await headW.type() : null;
              const stageType = stageW ? await stageW.type() : null;
              if (headType !== "blob" && stageType !== "blob") return undefined;
              if (!match(filepath)) return undefined;
              const headOid = headType === "blob" && headW ? await headW.oid() : undefined;
              const stageOid = stageType === "blob" && stageW ? await stageW.oid() : undefined;
              if (headOid === stageOid) return undefined;
              entries.push({ filepath, headOid, stageOid });
              return undefined;
            },
          });
          entries.sort((a, b) => a.filepath.localeCompare(b.filepath));
          for (const { filepath, headOid, stageOid } of entries) {
            if (nameOnly) {
              await stdout(`${filepath}\n`);
              continue;
            }
            const oldBytes = headOid ? (await git.readBlob({ fs, dir, oid: headOid })).blob : undefined;
            const newBytes = stageOid ? (await git.readBlob({ fs, dir, oid: stageOid })).blob : undefined;
            const patch = formatPatch(filepath, oldBytes, newBytes);
            if (patch) await stdout(patch);
          }
          return 0;
        }

        // Working-tree diff (STAGE vs worktree) using git.walk([git.STAGE()]) + streaming
        // Git blob SHA-1 over bounded workspace.readRange chunks so neither oversized working
        // files nor unchanged indexed blobs are ever loaded in full into memory.
        const tracked: { filepath: string; stageOid: string; stageSize?: number }[] = [];
        await git.walk({
          fs,
          dir,
          trees: [git.STAGE()],
          map: async (filepath, [stageW]) => {
            if (filepath === "." || !stageW) return undefined;
            const stageType = await stageW.type();
            if (stageType !== "blob") return undefined;
            if (!match(filepath)) return undefined;
            const stageOid = await stageW.oid();
            let stageSize: number | undefined;
            try {
              const st = await stageW.stat();
              if (st && typeof st.size === "number" && Number.isFinite(st.size) && st.size > 0 && st.size < 0xffffffff) {
                stageSize = st.size;
              }
            } catch {}
            if (stageOid) tracked.push({ filepath, stageOid, stageSize });
            return undefined;
          },
        });
        tracked.sort((a, b) => a.filepath.localeCompare(b.filepath));
        const fmtKb = (n: number | undefined) => (n !== undefined ? `${Math.round(n / 1024)} KiB` : "unknown");
        for (const { filepath, stageOid, stageSize } of tracked) {
          if (signal?.aborted) throw new DOMException("Git diff aborted", "AbortError");
          const wsPath = toWorkspacePath(`${dir === "/" ? "" : dir}/${filepath}`);
          const exists = Boolean(wsPath && (await workspace.exists(wsPath)));
          const st1 = exists ? await workspace.stat(wsPath) : undefined;

          // Tracked file deleted or replaced by a directory
          if (!exists || !st1 || st1.type === "dir") {
            if (nameOnly) {
              await stdout(`${filepath}\n`);
            } else if (stageSize !== undefined && stageSize > MAX_RAW_DIFF_BYTES) {
              await stdout(
                `diff --git a/${filepath} b/${filepath}\n`
                + `(raw diff skipped: deleted file exceeds ${Math.round(MAX_RAW_DIFF_BYTES / 1024)} KiB browser diff limit — `
                + `old: ${fmtKb(stageSize)}, new: 0 KiB)\n`,
              );
            } else {
              const oldBytes = (await git.readBlob({ fs, dir, oid: stageOid })).blob;
              const patch = formatPatch(filepath, oldBytes, undefined);
              if (patch) await stdout(patch);
            }
            continue;
          }

          const workSize = st1.size;

          // Case A: Working-tree file is > 512 KiB — NEVER call git.readBlob or workspace.read!
          if (workSize !== undefined && workSize > MAX_RAW_DIFF_BYTES) {
            let modified = true;
            // Git index stores 32-bit file size (wraps at 4 GiB), so always hash when workSize >= 2^32.
            const indexSizeComparable = workSize < 0x100000000;
            if (stageSize === undefined || !indexSizeComparable || stageSize === workSize) {
              const workOid = await hashGitBlobStream(
                workSize,
                (off, len) => workspace.readRange(wsPath, off, len),
                { signal },
              );
              if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
              const st2 = await workspace.stat(wsPath).catch(() => undefined);
              const movedDuringHash = !st2 || st2.type === "dir" || st2.size !== workSize || st2.mtimeMs !== st1.mtimeMs;
              modified = movedDuringHash || workOid !== stageOid;
            }
            if (!modified) continue;
            if (nameOnly) {
              await stdout(`${filepath}\n`);
            } else {
              await stdout(
                `diff --git a/${filepath} b/${filepath}\n`
                + `(raw diff skipped: file exceeds ${Math.round(MAX_RAW_DIFF_BYTES / 1024)} KiB browser diff limit — `
                + `old: ${fmtKb(stageSize)}, new: ${fmtKb(workSize)})\n`,
              );
            }
            continue;
          }

          // Case B: Working-tree file is <= 512 KiB (or unknown size): read bounded slice first.
          const newBytes = await workspace.readRange(wsPath, 0, MAX_RAW_DIFF_BYTES + 1);
          if (newBytes.length > MAX_RAW_DIFF_BYTES) {
            // Unknown-size stat turned out > 512 KiB; treat as oversized without full read.
            if (nameOnly) {
              await stdout(`${filepath}\n`);
            } else {
              await stdout(
                `diff --git a/${filepath} b/${filepath}\n`
                + `(raw diff skipped: file exceeds ${Math.round(MAX_RAW_DIFF_BYTES / 1024)} KiB browser diff limit — `
                + `old: ${fmtKb(stageSize)}, new: >${Math.round(MAX_RAW_DIFF_BYTES / 1024)} KiB)\n`,
              );
            }
            continue;
          }

          // Hash bounded working bytes against stageOid: zero git.readBlob calls for clean files!
          if (hashGitBlobBytes(newBytes) === stageOid) continue;

          if (nameOnly) {
            await stdout(`${filepath}\n`);
            continue;
          }

          // File is definitely modified; if index entry is known > 512 KiB, skip readBlob!
          if (stageSize !== undefined && stageSize > MAX_RAW_DIFF_BYTES) {
            await stdout(
              `diff --git a/${filepath} b/${filepath}\n`
              + `(raw diff skipped: file exceeds ${Math.round(MAX_RAW_DIFF_BYTES / 1024)} KiB browser diff limit — `
              + `old: ${fmtKb(stageSize)}, new: ${fmtKb(newBytes.length)})\n`,
            );
            continue;
          }

          const oldBytes = (await git.readBlob({ fs, dir, oid: stageOid })).blob;
          const patch = formatPatch(filepath, oldBytes, newBytes);
          if (patch) await stdout(patch);
        }
        return 0;
      }
      case "show": {
        const dir = await findRepoRoot(fs, cwd);
        const ref = args.find((a) => !a.startsWith("-")) || "HEAD";
        const oid = await resolveRevision(fs, dir, ref);
        const { commit } = await git.readCommit({ fs, dir, oid });
        const date = new Date(commit.author.timestamp * 1000).toUTCString();
        await stdout(`commit ${oid}\nAuthor: ${commit.author.name} <${commit.author.email}>\nDate:   ${date}\n\n`);
        for (const line of commit.message.trimEnd().split("\n")) {
          await stdout(`    ${line}\n`);
        }
        await stdout("\n");
        const parentOid = commit.parent[0];
        const trees = parentOid ? [git.TREE({ ref: parentOid }), git.TREE({ ref: oid })] : [git.TREE({ ref: oid })];
        await git.walk({
          fs,
          dir,
          trees,
          map: async (filepath, entries) => {
            if (filepath === ".") return;
            const [a, b] = parentOid ? entries : [null, entries[0]];
            const aType = await a?.type();
            const bType = await b?.type();
            if (aType === "tree" || bType === "tree") return;
            const aOid = await a?.oid();
            const bOid = await b?.oid();
            if (aOid === bOid) return;
            const oldBytes = aOid ? (await git.readBlob({ fs, dir, oid: aOid })).blob : undefined;
            const newBytes = bOid ? (await git.readBlob({ fs, dir, oid: bOid })).blob : undefined;
            const patch = formatPatch(filepath, oldBytes, newBytes);
            if (patch) await stdout(patch);
          },
        });
        return 0;
      }
      case "branch": {
        const dir = await findRepoRoot(fs, cwd);
        let del = false;
        let rename = false;
        const positional: string[] = [];
        for (const a of args) {
          if (a === "-d" || a === "-D" || a === "--delete") del = true;
          else if (a === "-m" || a === "-M") rename = true;
          else if (a === "-a" || a === "--all" || a === "-l" || a === "--list") continue;
          else if (a.startsWith("-")) {
            await stderr(`git branch: unsupported option '${a}'\n`);
            return 1;
          } else {
            positional.push(a);
          }
        }
        if (del) {
          if (!positional[0]) {
            await stderr("fatal: branch name required\n");
            return 1;
          }
          await withRepoLock(dir, () => git.deleteBranch({ fs, dir, ref: positional[0] }));
          await stdout(`Deleted branch ${positional[0]}.\n`);
          return 0;
        }
        if (rename) {
          const current = await git.currentBranch({ fs, dir, fullname: false });
          const oldRef = positional.length === 2 ? positional[0] : current;
          const newRef = positional.length === 2 ? positional[1] : positional[0];
          if (!oldRef || !newRef) {
            await stderr("usage: git branch -m [<oldbranch>] <newbranch>\n");
            return 1;
          }
          await withRepoLock(dir, () => git.renameBranch({ fs, dir, oldref: oldRef, ref: newRef, checkout: oldRef === current }));
          return 0;
        }
        if (positional.length === 0) {
          const current = await git.currentBranch({ fs, dir, fullname: false }).catch(() => undefined);
          const branches = await git.listBranches({ fs, dir });
          for (const b of branches) {
            await stdout(`${b === current ? "* " : "  "}${b}\n`);
          }
          return 0;
        }
        await withRepoLock(dir, () => git.branch({ fs, dir, ref: positional[0], checkout: false }));
        return 0;
      }
      case "checkout":
      case "switch": {
        const dir = await findRepoRoot(fs, cwd);
        let create = false;
        let force = false;
        const beforeDash: string[] = [];
        const afterDash: string[] = [];
        let seenDash = false;
        for (const a of args) {
          if (!seenDash && a === "--") {
            seenDash = true;
          } else if (seenDash) {
            afterDash.push(a);
          } else if (a === "-b" || a === "-c" || a === "--create") {
            create = true;
          } else if (a === "-f" || a === "--force") {
            force = true;
          } else if (a.startsWith("-")) {
            await stderr(`git ${sub}: unsupported option '${a}'\n`);
            return 1;
          } else {
            beforeDash.push(a);
          }
        }
        return await withRepoLock(dir, async () => {
          if (afterDash.length > 0) {
            const ref = beforeDash[0];
            const filepaths = afterDash.map((p) => repoRelative(dir, cwd, p));
            if (ref) {
              await git.checkout({ fs, dir, ref, filepaths, force: true });
            } else {
              // `git checkout -- <paths>` restores from the index, not HEAD.
              for (const filepath of filepaths) {
                const blob = await readBlobFromIndex(fs, dir, filepath);
                if (!blob) throw new Error(`error: pathspec '${filepath}' did not match any file(s) in index`);
                const wsPath = toWorkspacePath(`${dir === "/" ? "" : dir}/${filepath}`);
                await ensureParentDirs(workspace, wsPath);
                await workspace.write(wsPath, blob);
              }
            }
            return 0;
          }
          const ref = beforeDash[0];
          if (!ref) {
            await stderr(`usage: git ${sub} [-b|-c] <branch> [<start-point>]\n`);
            return 1;
          }
          if (create) {
            const startPoint = beforeDash[1];
            const headOid = await git.resolveRef({ fs, dir, ref: "HEAD" }).catch(() => undefined);
            const object = startPoint ? await resolveRevision(fs, dir, startPoint) : undefined;
            if (object && object !== headOid) {
              // Create the branch at `<start>` without moving HEAD yet, then check out
              // `refs/heads/<ref>` so a same-named tag cannot shadow the new branch.
              await git.branch({ fs, dir, ref, object, checkout: false });
              try {
                await git.checkout({ fs, dir, ref: `refs/heads/${ref}`, force });
              } catch (err) {
                await git.deleteBranch({ fs, dir, ref }).catch(() => {});
                throw err;
              }
            } else {
              await git.branch({ fs, dir, ref, object, checkout: true });
            }
            await stderr(`Switched to a new branch '${ref}'\n`);
          } else {
            await git.checkout({ fs, dir, ref, force });
            await stderr(`Switched to branch '${ref}'\n`);
          }
          return 0;
        });
      }
      case "merge": {
        const dir = await findRepoRoot(fs, cwd);
        const theirs = args.find((a) => !a.startsWith("-"));
        if (!theirs) {
          await stderr("usage: git merge <branch>\n");
          return 1;
        }
        return await withRepoLock(dir, async () => {
          const ours = await git.currentBranch({ fs, dir, fullname: false });
          if (!ours) throw new Error("fatal: cannot merge on detached HEAD");
          const oursOid = await git.resolveRef({ fs, dir, ref: `refs/heads/${ours}` });
          const theirsOid = await resolveRevision(fs, dir, theirs);
          if (oursOid === theirsOid || await git.isDescendent({ fs, dir, oid: oursOid, ancestor: theirsOid })) {
            await stdout("Already up to date.\n");
            return 0;
          }
          // Refuse to merge if tracked files have uncommitted edits.
          const matrix = await git.statusMatrix({ fs, dir });
          const dirty: string[] = [];
          for (const [filepath, head, workdir, stage] of matrix) {
            if (head === 0 && stage === 0) continue;
            if (head !== workdir || head !== stage) dirty.push(filepath);
          }
          if (dirty.length > 0) {
            await stderr(
              `error: Your local changes to the following files would be overwritten by merge:\n\t${dirty.join("\n\t")}\nPlease commit or reset your changes before you merge.\n`,
            );
            return 1;
          }
          // Check ALL incoming paths not tracked by HEAD against the actual workspace
          // (including `.gitignore`d files that statusMatrix omits) so forced checkout
          // cannot overwrite untracked or ignored local files.
          const oursFiles = new Set(await git.listFiles({ fs, dir, ref: oursOid }));
          const incomingFiles = await git.listFiles({ fs, dir, ref: theirsOid });
          const collisions: string[] = [];
          const repoPrefix = dir === "/" ? "" : dir;
          for (const f of incomingFiles) {
            if (oursFiles.has(f)) continue;
            const fullWs = toWorkspacePath(`${repoPrefix}/${f}`);
            if (fullWs && await workspace.exists(fullWs)) {
              collisions.push(f);
              continue;
            }
            // Also guard against a local file blocking a parent directory of `f`.
            const parts = f.split("/");
            for (let k = 1; k < parts.length; k++) {
              const anc = parts.slice(0, k).join("/");
              if (oursFiles.has(anc)) continue;
              const ancWs = toWorkspacePath(`${repoPrefix}/${anc}`);
              if (ancWs && await workspace.exists(ancWs)) {
                const st = await workspace.stat(ancWs).catch(() => undefined);
                if (st && st.type !== "dir") {
                  collisions.push(anc);
                  break;
                }
              }
            }
          }
          if (collisions.length > 0) {
            const unique = [...new Set(collisions)];
            await stderr(
              `error: The following untracked or ignored working tree files would be overwritten by merge:\n\t${unique.join("\n\t")}\nPlease move or remove them before you merge.\n`,
            );
            return 1;
          }
          const author = await getAuthor(fs, dir, env);
          const result = await git.merge({ fs, dir, ours: `refs/heads/${ours}`, theirs: theirsOid, author });
          if (result.alreadyMerged) {
            await stdout("Already up to date.\n");
            return 0;
          }
          await git.checkout({ fs, dir, ref: `refs/heads/${ours}`, force: true });
          if (result.fastForward) {
            await stdout(`Fast-forward to ${result.oid?.slice(0, 7)}\n`);
          } else {
            await stdout(`Merge made (${result.oid?.slice(0, 7)})\n`);
          }
          return 0;
        });
      }
      case "tag": {
        const dir = await findRepoRoot(fs, cwd);
        let del = false;
        const positional: string[] = [];
        for (const a of args) {
          if (a === "-d" || a === "--delete") del = true;
          else if (a.startsWith("-")) {
            await stderr(`git tag: unsupported option '${a}'\n`);
            return 1;
          } else positional.push(a);
        }
        if (del) {
          if (!positional[0]) {
            await stderr("usage: git tag -d <tagname>\n");
            return 1;
          }
          await withRepoLock(dir, () => git.deleteTag({ fs, dir, ref: positional[0] }));
          await stdout(`Deleted tag '${positional[0]}'\n`);
          return 0;
        }
        if (!positional.length) {
          const tags = await git.listTags({ fs, dir });
          for (const t of tags) await stdout(`${t}\n`);
          return 0;
        }
        await withRepoLock(dir, () => git.tag({ fs, dir, ref: positional[0] }));
        return 0;
      }
    default:
      return undefined;
  }
}
