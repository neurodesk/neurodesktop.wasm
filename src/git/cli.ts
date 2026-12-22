import git from "isomorphic-git";
import type { Workspace } from "../app/files.ts";
import { diffNotebookBlobs, MAX_NOTEBOOK_DIFF_BYTES, type NotebookDiffResult } from "./notebook-diff.ts";
import { createGitFs, toWorkspacePath } from "./fs.ts";
import {
  DEFAULT_CORS_PROXY,
  findRepoRoot,
  guestCwdToGitDir,
  joinGitPath,
  readBlobAtHead,
  readBlobFromIndex,
  repoRelative,
  type GitCommandContext,
  type GitRunOptions,
} from "./context.ts";
import { formatPatch, MAX_RAW_DIFF_BYTES } from "./patch.ts";
import { runWorktreeCommand } from "./commands-worktree.ts";
import { runHistoryCommand } from "./commands-history.ts";
import { runRemoteCommand } from "./commands-remote.ts";

export type { NotebookCellDiff, NotebookDiffResult, NotebookDiffSummary } from "./notebook-diff.ts";
export { DEFAULT_CORS_PROXY, formatPatch, MAX_RAW_DIFF_BYTES };
export type { GitRunOptions };

const HELP_TEXT = `usage: git <command> [<args>]

Supported commands in Neurodesk browser Git:
  init [-b <branch>] [dir]         Create an empty Git repository
  clone [--depth N] [-b br] <url>  Clone a public repository into /data
  status [-s]                      Show working tree status
  add <path>... | -A | .           Stage file changes and deletions
  rm [--cached] [-r] <path>...     Remove files from working tree / index
  mv <src> <dst>                   Move or rename a file
  commit -m <msg> | -am <msg>      Record changes to the repository
  diff [--staged|--cached] [path]  Show changes between commits, index, worktree
  log [--oneline] [-n N] [ref]     Show commit logs
  show [ref]                       Show commit details and diff
  branch [-d|-D|-m] [name]         List, create, rename, or delete branches
  checkout [-b <name>] <ref>       Switch branches or restore working tree files
  switch [-c <name>] <branch>      Switch branches
  reset [--soft|--mixed|--hard]    Reset HEAD or unstage paths (reset -- <path>)
  merge <branch>                   Join a branch into the current branch
  tag [-d <name>] [name]           List, create, or delete tags
  remote [-v | add | remove ...]   Manage tracked repositories
  fetch [remote] [ref]             Download objects and refs from remote
  pull [remote] [branch]           Fetch and fast-forward merge from remote
  push [remote] [ref]              Push refs (requires CORS or http.corsProxy)
  config [--global] [key [val]]    Get and set repository or global options
  rev-parse [opts] <ref>           Resolve a revision or repository root
  ls-files                         Show tracked files in the index
`;

/**
 * Executes a `git` CLI invocation against the shared `/data` Workspace.
 */
export async function runGit(argv: string[], opts: GitRunOptions): Promise<number> {
  const { workspace, env, stdout, stderr, signal } = opts;
  const fs = createGitFs(workspace);

  // Parse leading global options (`-C <dir>`, `--version`, `--help`).
  let cwdStr = opts.cwd;
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "-C" && i + 1 < argv.length) {
      const base = guestCwdToGitDir(cwdStr);
      cwdStr = joinGitPath(base, argv[i + 1]);
      cwdStr = cwdStr === "/" ? "/data" : `/data${cwdStr}`;
      i += 2;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      await stdout(`git version 2.45.0 (neurodesk isomorphic-git ${git.version()})\n`);
      return 0;
    }
    if (arg === "--help" || arg === "-h") {
      await stdout(HELP_TEXT);
      return 0;
    }
    if (arg.startsWith("-")) {
      await stderr(`git: unknown option '${arg}'\n`);
      return 1;
    }
    break;
  }

  const sub = argv[i];
  const args = argv.slice(i + 1);
  if (!sub || sub === "help") {
    await stdout(HELP_TEXT);
    return 0;
  }

  let cwd: string;
  try {
    cwd = guestCwdToGitDir(cwdStr);
  } catch (err) {
    await stderr(`${err instanceof Error ? err.message : err}\n`);
    return 1;
  }


  const ctx: GitCommandContext = { fs, workspace, cwd, env, stdout, stderr, signal };
  try {
    const res =
      (await runWorktreeCommand(sub, args, ctx)) ??
      (await runHistoryCommand(sub, args, ctx)) ??
      (await runRemoteCommand(sub, args, ctx));
    if (res !== undefined) return res;
    await stderr(`git: '${sub}' is not supported in browser git. Run 'git help' to see supported commands.\n`);
    return 1;
  } catch (err) {
    await stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

/**
 * Computes a structured cell-by-cell diff for a `.ipynb` file in a browser Git
 * repository using exact Git blobs:
 * - `staged`: HEAD vs index
 * - `working`: index vs worktree
 * - `untracked`: empty notebook vs worktree
 */
export async function diffNotebookInGit(
  workspace: Workspace,
  cwd: string,
  filepath: string,
  mode: "staged" | "working" | "untracked",
): Promise<NotebookDiffResult> {
  const fs = createGitFs(workspace);
  const gitCwd = guestCwdToGitDir(cwd);
  const dir = await findRepoRoot(fs, gitCwd);
  const rel = repoRelative(dir, gitCwd, filepath);
  const readBoundedWorktree = async (): Promise<Uint8Array | undefined> => {
    const wsPath = toWorkspacePath(`${dir === "/" ? "" : dir}/${rel}`);
    if (!wsPath || !(await workspace.exists(wsPath))) return undefined;
    return workspace.readRange(wsPath, 0, MAX_NOTEBOOK_DIFF_BYTES + 1);
  };
  let oldBytes: Uint8Array | undefined;
  let newBytes: Uint8Array | undefined;
  if (mode === "staged") {
    oldBytes = await readBlobAtHead(fs, dir, rel);
    newBytes = await readBlobFromIndex(fs, dir, rel);
  } else if (mode === "working") {
    oldBytes = await readBlobFromIndex(fs, dir, rel);
    newBytes = await readBoundedWorktree();
  } else {
    oldBytes = undefined;
    newBytes = await readBoundedWorktree();
  }
  return diffNotebookBlobs(oldBytes, newBytes);
}
