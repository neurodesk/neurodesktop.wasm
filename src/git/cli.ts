import { Buffer } from "buffer";
import { createTwoFilesPatch } from "diff";
import { diffNotebookBlobs, MAX_NOTEBOOK_DIFF_BYTES, type NotebookDiffResult } from "./notebook-diff.ts";
export type { NotebookCellDiff, NotebookDiffResult, NotebookDiffSummary } from "./notebook-diff.ts";
import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import type { Workspace } from "../app/files.ts";
import { createGitFs, toWorkspacePath } from "./fs.ts";
import { hashGitBlobBytes, hashGitBlobStream } from "./sha1.ts";

// Ensure isomorphic-git sees global Buffer in browser bundles.
(globalThis as { Buffer?: typeof Buffer }).Buffer ??= Buffer;

export const DEFAULT_CORS_PROXY = "https://cors.isomorphic-git.org";
const GLOBAL_CONFIG_KEY = "neurodesk.git.config";

export interface GitRunOptions {
  workspace: Workspace;
  /** Guest working directory (e.g. `/data` or `/data/sub`) or workspace-relative path. */
  cwd: string;
  env?: Record<string, string>;
  stdout: (text: string) => void | Promise<void>;
  stderr: (text: string) => void | Promise<void>;
  signal?: AbortSignal;
}

interface GlobalGitConfig {
  "user.name"?: string;
  "user.email"?: string;
  "init.defaultbranch"?: string;
  "http.corsproxy"?: string;
}

function loadGlobalConfig(): GlobalGitConfig {
  try {
    const raw = globalThis.localStorage?.getItem(GLOBAL_CONFIG_KEY);
    if (raw) return JSON.parse(raw) as GlobalGitConfig;
  } catch {}
  return {};
}

function saveGlobalConfig(cfg: GlobalGitConfig): void {
  try {
    globalThis.localStorage?.setItem(GLOBAL_CONFIG_KEY, JSON.stringify(cfg));
  } catch {}
}

function urlHasEmbeddedCredentials(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

function isUntrustedProxy(corsProxy: string | undefined, env?: Record<string, string>): boolean {
  if (!corsProxy) return false;
  if (env?.NEURODESK_UNTRUSTED_PROXY === "1") return true;
  try {
    return new URL(corsProxy).hostname === new URL(DEFAULT_CORS_PROXY).hostname;
  } catch {
    return corsProxy.includes("cors.isomorphic-git.org");
  }
}

/** Per-repository mutation queue to prevent concurrent terminal + notebook index races. */
const repoLocks = new Map<string, Promise<unknown>>();
async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  repoLocks.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  }
}

function guestCwdToGitDir(cwd: string): string {
  const clean = cwd.trim();
  if (!clean || clean === "/data" || clean === "/work" || clean === "/") return "/";
  for (const prefix of ["/data/", "/work/"]) {
    if (clean.startsWith(prefix)) {
      const rel = toWorkspacePath(clean.slice(prefix.length));
      return rel ? `/${rel}` : "/";
    }
  }
  if (clean.startsWith("/")) {
    throw new Error(`git: working directory '${clean}' is outside /data. Run git inside /data.`);
  }
  const rel = toWorkspacePath(clean);
  return rel ? `/${rel}` : "/";
}

function joinGitPath(base: string, rel: string): string {
  if (rel.startsWith("/data/") || rel === "/data") {
    const tail = rel === "/data" ? "" : toWorkspacePath(rel.slice("/data/".length));
    return tail ? `/${tail}` : "/";
  }
  if (rel.startsWith("/work/") || rel === "/work") {
    const tail = rel === "/work" ? "" : toWorkspacePath(rel.slice("/work/".length));
    return tail ? `/${tail}` : "/";
  }
  const combined = rel.startsWith("/") ? rel : `${base === "/" ? "" : base}/${rel}`;
  const ws = toWorkspacePath(combined);
  return ws ? `/${ws}` : "/";
}

async function findRepoRoot(fs: ReturnType<typeof createGitFs>, startDir: string): Promise<string> {
  let cur = startDir;
  for (;;) {
    try {
      const st = await fs.promises.stat(`${cur === "/" ? "" : cur}/.git`);
      if (st.isDirectory()) return cur;
    } catch {}
    if (cur === "/") {
      throw new Error("fatal: not a git repository (or any parent up to /data)");
    }
    const slash = cur.lastIndexOf("/");
    cur = slash > 0 ? cur.slice(0, slash) : "/";
  }
}

function repoRelative(repoRoot: string, cwd: string, target: string): string {
  const abs = joinGitPath(cwd, target);
  if (repoRoot === "/") return abs.replace(/^\/+/, "");
  if (abs === repoRoot) return "";
  if (abs.startsWith(`${repoRoot}/`)) return abs.slice(repoRoot.length + 1);
  throw new Error(`fatal: '${target}' is outside repository at '${repoRoot}'`);
}

async function getAuthor(fs: ReturnType<typeof createGitFs>, dir: string, env?: Record<string, string>) {
  const globalCfg = loadGlobalConfig();
  const localName = await git.getConfig({ fs, dir, path: "user.name" }).catch(() => undefined);
  const localEmail = await git.getConfig({ fs, dir, path: "user.email" }).catch(() => undefined);
  const name = env?.GIT_AUTHOR_NAME || localName || globalCfg["user.name"] || "Neurodesk User";
  const email = env?.GIT_AUTHOR_EMAIL || localEmail || globalCfg["user.email"] || "user@neurodesk.org";
  return { name: String(name), email: String(email) };
}

function getToken(env?: Record<string, string>): string | undefined {
  return env?.GIT_TOKEN || env?.GITHUB_TOKEN || undefined;
}

async function resolveCorsProxy(
  fs: ReturnType<typeof createGitFs>,
  dir: string | undefined,
  env?: Record<string, string>,
): Promise<{ url: string; source: "env" | "repo" | "global" } | undefined> {
  if (env?.GIT_CORS_PROXY) return { url: env.GIT_CORS_PROXY, source: "env" };
  if (dir) {
    const local = await git.getConfig({ fs, dir, path: "http.corsProxy" }).catch(() => undefined);
    if (local) return { url: String(local), source: "repo" };
  }
  const globalProxy = loadGlobalConfig()["http.corsproxy"];
  return globalProxy ? { url: globalProxy, source: "global" } : undefined;
}

async function getCorsProxy(
  fs: ReturnType<typeof createGitFs>,
  dir: string | undefined,
  env?: Record<string, string>,
): Promise<string | undefined> {
  return (await resolveCorsProxy(fs, dir, env))?.url;
}

function isBinary(bytes: Uint8Array): boolean {
  const len = Math.min(bytes.length, 8192);
  for (let i = 0; i < len; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function looksLikeCorsOrNetworkError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return msg.includes("failed to fetch")
    || msg.includes("networkerror")
    || msg.includes("cors")
    || msg.includes("load failed")
    || msg.includes("http error: 0");
}

function parseGitHubRepo(url: string): { owner: string; repo: string } | undefined {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (!m) return undefined;
  return { owner: m[1], repo: m[2] };
}

function isOpenNeuroRepo(url: string): boolean {
  return /github\.com\/OpenNeuroDatasets\/ds\d+/i.test(url);
}

async function cloneGitHubSnapshot(
  fs: ReturnType<typeof createGitFs>,
  workspace: Workspace,
  dir: string,
  url: string,
  branch: string | undefined,
  stderr: (text: string) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const parsed = parseGitHubRepo(url);
  if (!parsed) throw new Error("Not a GitHub URL");
  const { owner, repo } = parsed;
  const repoResp = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { signal });
  if (!repoResp.ok) throw new Error(`GitHub API returned ${repoResp.status} for ${owner}/${repo}`);
  const repoInfo = await repoResp.json() as { default_branch?: string };
  const ref = branch || repoInfo.default_branch || "main";

  const treeResp = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    { signal },
  );
  if (!treeResp.ok) throw new Error(`GitHub tree API returned ${treeResp.status} for ${owner}/${repo}@${ref}`);
  const tree = await treeResp.json() as {
    sha: string;
    truncated?: boolean;
    tree: { path: string; type: string; size?: number }[];
  };
  if (tree.truncated) {
    throw new Error(`GitHub tree listing for ${owner}/${repo}@${ref} was truncated; configure \`git config --global http.corsProxy <url>\` for full clone.`);
  }
  const blobs = tree.tree.filter((item) => item.type === "blob");
  if (blobs.length > 400) {
    throw new Error(`Repository has ${blobs.length} files; configure a git CORS proxy (git config --global http.corsProxy <url>) to clone large repos.`);
  }

  const wsBase = toWorkspacePath(dir);
  if (!(await workspace.exists(wsBase))) await workspace.mkdir(wsBase);
  const dirs = new Set<string>();
  for (const blob of blobs) {
    const parts = blob.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }
  for (const d of [...dirs].sort((a, b) => a.length - b.length)) {
    const full = wsBase ? `${wsBase}/${d}` : d;
    if (!(await workspace.exists(full))) await workspace.mkdir(full);
  }

  // Fetch blobs with bounded concurrency (6), aborting and settling all workers on error.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  let nextIdx = 0;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(6, blobs.length) }, async () => {
    while (nextIdx < blobs.length && !controller.signal.aborted) {
      const blob = blobs[nextIdx++];
      try {
        const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${blob.path.split("/").map(encodeURIComponent).join("/")}`;
        const resp = await fetch(rawUrl, { signal: controller.signal });
        if (!resp.ok) throw new Error(`Failed to fetch ${blob.path} (${resp.status})`);
        const data = new Uint8Array(await resp.arrayBuffer());
        if (controller.signal.aborted) return;
        await workspace.write(wsBase ? `${wsBase}/${blob.path}` : blob.path, data);
      } catch (err) {
        if (firstError === undefined) firstError = err;
        controller.abort();
        return;
      }
    }
  });
  await Promise.allSettled(workers);
  signal?.removeEventListener("abort", onAbort);
  if (firstError !== undefined) throw firstError;

  const initBranch = /^[0-9a-f]{40}$/i.test(ref) ? (repoInfo.default_branch || "main") : ref;
  await git.init({ fs, dir, defaultBranch: initBranch });
  await git.setConfig({ fs, dir, path: "core.symlinks", value: false });
  await git.setConfig({ fs, dir, path: "core.filemode", value: false });
  await git.setConfig({ fs, dir, path: "neurodesk.snapshot", value: "true" });
  await git.addRemote({ fs, dir, remote: "origin", url });
  for (const blob of blobs) {
    await git.add({ fs, dir, filepath: blob.path });
  }
  const author = await getAuthor(fs, dir);
  await git.commit({
    fs,
    dir,
    author,
    message: `Snapshot of ${owner}/${repo}@${tree.sha.slice(0, 7)}`,
  });
  await stderr(`Note: cloned as a shallow snapshot of ${tree.sha.slice(0, 7)} via GitHub API (no commit history; set git config --global http.corsProxy for full smart-HTTP git).\n`);
}

async function resolveRevision(
  fs: ReturnType<typeof createGitFs>,
  dir: string,
  expr: string,
): Promise<string> {
  const match = /^([^~^]+)((?:~\d*|\^)+)$/.exec(expr);
  if (!match) {
    return git.resolveRef({ fs, dir, ref: expr });
  }
  let oid = await git.resolveRef({ fs, dir, ref: match[1] });
  const ops = match[2].match(/~\d*|\^/g) ?? [];
  for (const op of ops) {
    const steps = op === "^" ? 1 : (op.length > 1 ? Number(op.slice(1)) : 1);
    for (let s = 0; s < steps; s++) {
      const { commit } = await git.readCommit({ fs, dir, oid });
      if (!commit.parent.length) {
        throw new Error(`fatal: ambiguous argument '${expr}': unknown revision (no parent commit)`);
      }
      oid = commit.parent[0];
    }
  }
  return oid;
}

async function readBlobAtHead(
  fs: ReturnType<typeof createGitFs>,
  dir: string,
  filepath: string,
  ref = "HEAD",
): Promise<Uint8Array | undefined> {
  try {
    const oid = await resolveRevision(fs, dir, ref);
    const { blob } = await git.readBlob({ fs, dir, oid, filepath });
    return blob;
  } catch {
    return undefined;
  }
}

async function readBlobFromIndex(
  fs: ReturnType<typeof createGitFs>,
  dir: string,
  filepath: string,
): Promise<Uint8Array | undefined> {
  let blobOid: string | undefined;
  await git.walk({
    fs,
    dir,
    trees: [git.STAGE()],
    map: async (path, [stage]) => {
      if (path === filepath && stage) {
        blobOid = await stage.oid();
      }
      return undefined;
    },
  });
  if (!blobOid) return undefined;
  try {
    const { blob } = await git.readBlob({ fs, dir, oid: blobOid });
    return blob;
  } catch {
    return undefined;
  }
}

export const MAX_RAW_DIFF_BYTES = 512 * 1024;
const MAX_RAW_DIFF_EDIT_LENGTH = 1000;
const MAX_RAW_DIFF_TIMEOUT_MS = 400;
const MAX_RAW_DIFF_CHARS = 256 * 1024;

export function formatPatch(filepath: string, oldBytes: Uint8Array | undefined, newBytes: Uint8Array | undefined): string {
  if (!oldBytes && !newBytes) return "";
  const oldLen = oldBytes?.length ?? 0;
  const newLen = newBytes?.length ?? 0;
  if (oldLen > MAX_RAW_DIFF_BYTES || newLen > MAX_RAW_DIFF_BYTES) {
    const fmtKb = (n: number) => `${Math.round(n / 1024)} KiB`;
    return (
      `diff --git a/${filepath} b/${filepath}\n`
      + `(raw diff skipped: file exceeds ${Math.round(MAX_RAW_DIFF_BYTES / 1024)} KiB browser diff limit — `
      + `old: ${fmtKb(oldLen)}, new: ${fmtKb(newLen)})\n`
    );
  }
  if (oldBytes && newBytes && oldLen === newLen) {
    let same = true;
    for (let i = 0; i < oldLen; i++) {
      if (oldBytes[i] !== newBytes[i]) { same = false; break; }
    }
    if (same) return "";
  }
  if ((oldBytes && isBinary(oldBytes)) || (newBytes && isBinary(newBytes))) {
    const a = oldBytes ? `a/${filepath}` : "/dev/null";
    const b = newBytes ? `b/${filepath}` : "/dev/null";
    return `diff --git a/${filepath} b/${filepath}\nBinary files ${a} and ${b} differ\n`;
  }
  const decoder = new TextDecoder();
  const oldStr = oldBytes ? decoder.decode(oldBytes) : "";
  const newStr = newBytes ? decoder.decode(newBytes) : "";
  const patch = createTwoFilesPatch(
    oldBytes ? `a/${filepath}` : "/dev/null",
    newBytes ? `b/${filepath}` : "/dev/null",
    oldStr,
    newStr,
    "",
    "",
    { context: 3, maxEditLength: MAX_RAW_DIFF_EDIT_LENGTH, timeout: MAX_RAW_DIFF_TIMEOUT_MS },
  );
  if (!patch) {
    return (
      `diff --git a/${filepath} b/${filepath}\n`
      + `(raw diff skipped: changes exceed browser edit-distance budget for ${filepath})\n`
    );
  }
  // Strip diff's leading "===..." separator line for standard git format.
  let out = `diff --git a/${filepath} b/${filepath}\n${patch.replace(/^=+\n/, "")}`;
  if (out.length > MAX_RAW_DIFF_CHARS) {
    out = `${out.slice(0, MAX_RAW_DIFF_CHARS)}\n… (raw diff truncated at ${Math.round(MAX_RAW_DIFF_CHARS / 1024)} KiB)\n`;
  }
  return out;
}

async function ensureParentDirs(workspace: Workspace, wsPath: string): Promise<void> {
  const parts = wsPath.split("/").slice(0, -1);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!(await workspace.exists(cur))) await workspace.mkdir(cur);
  }
}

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

  try {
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

      case "clone": {
        let depth: number | undefined = 1;
        let singleBranch = true;
        let branch: string | undefined;
        const positional: string[] = [];
        for (let j = 0; j < args.length; j++) {
          const a = args[j];
          if (a === "--depth") {
            const n = Number(args[++j]);
            depth = Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
          } else if (a.startsWith("--depth=")) {
            const n = Number(a.slice("--depth=".length));
            depth = Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
          } else if (a === "--no-single-branch") {
            singleBranch = false;
            depth = undefined;
          } else if (a === "--single-branch") {
            singleBranch = true;
          } else if (a === "-b" || a === "--branch") {
            branch = args[++j];
          } else if (a.startsWith("--branch=")) {
            branch = a.slice("--branch=".length);
          } else if (a === "-q" || a === "--quiet" || a === "--progress") {
            // ignored
          } else if (a.startsWith("-")) {
            await stderr(`git clone: unsupported option '${a}'\n`);
            return 1;
          } else {
            positional.push(a);
          }
        }
        const url = positional[0];
        if (!url) {
          await stderr("usage: git clone [--depth <n>] [-b <branch>] <repository> [<directory>]\n");
          return 1;
        }
        if (isOpenNeuroRepo(url)) {
          await stderr("Tip: OpenNeuro dataset repos use git-annex; use `datalad install <url>` + `datalad get <path>` to download imaging files.\n");
        }
        const repoName = positional[1] || url.replace(/\/+$/, "").split("/").pop()!.replace(/\.git$/, "");
        const dir = joinGitPath(cwd, repoName);
        const wsDir = toWorkspacePath(dir);
        if (!wsDir) {
          await stderr("git clone: refusing to clone directly into /data root; specify a directory name.\n");
          return 1;
        }
        const token = getToken(env);
        const configuredProxy = await getCorsProxy(fs, undefined, env);
        const hasUrlCreds = urlHasEmbeddedCredentials(url);

        return await withRepoLock(dir, async () => {
          const existedBefore = await workspace.exists(wsDir);
          if (existedBefore) {
            const entries = await workspace.list(wsDir).catch(() => []);
            if (entries.length > 0) {
              await stderr(`fatal: destination path '${repoName}' already exists and is not an empty directory.\n`);
              return 1;
            }
          }

          const cleanupAttempt = async () => {
            if (!(await workspace.exists(wsDir))) return;
            if (!existedBefore) {
              await workspace.remove(wsDir).catch(() => {});
            } else {
              // Preserve the pre-existing empty directory, removing only entries created by this failed attempt.
              const created = await workspace.list(wsDir).catch(() => []);
              for (const entry of created) {
                await workspace.remove(entry.path).catch(() => {});
              }
            }
          };

          await stderr(`Cloning into '${repoName}'...\n`);
          const doClone = async (corsProxy?: string) => {
            const untrusted = isUntrustedProxy(corsProxy, env);
            if (untrusted && (hasUrlCreds || token)) {
              throw new Error(
                "Refusing to send credentials through a public or URL-supplied CORS proxy; set `git config --global http.corsProxy <your-proxy>` explicitly.",
              );
            }
            await git.clone({
              fs,
              http,
              dir,
              url,
              ref: branch,
              depth,
              singleBranch,
              corsProxy,
              onAuth: token && !untrusted ? () => ({ username: token }) : undefined,
            });
            if (untrusted) {
              // isomorphic-git persists `corsProxy` into `.git/config` during clone; strip
              // public/URL-supplied proxies so later authenticated operations never inherit them.
              await git.setConfig({ fs, dir, path: "http.corsProxy", value: undefined });
            }
            await git.setConfig({ fs, dir, path: "core.symlinks", value: false });
            await git.setConfig({ fs, dir, path: "core.filemode", value: false });
          };

          try {
            if (configuredProxy) {
              await doClone(configuredProxy);
            } else {
              try {
                await doClone(undefined);
              } catch (directErr) {
                if (!looksLikeCorsOrNetworkError(directErr)) throw directErr;
                await cleanupAttempt();
                if (token || hasUrlCreds) {
                  throw new Error(
                    `Direct clone failed due to CORS (${directErr instanceof Error ? directErr.message : directErr}). Refusing to send credentials through a public CORS proxy; set \`git config --global http.corsProxy <your-proxy>\`.`,
                  );
                }
                await stderr(`Note: using public read-only CORS proxy ${DEFAULT_CORS_PROXY} (set \`git config --global http.corsProxy\` to override).\n`);
                try {
                  await doClone(DEFAULT_CORS_PROXY);
                } catch (proxyErr) {
                  await cleanupAttempt();
                  if (parseGitHubRepo(url)) {
                    await cloneGitHubSnapshot(fs, workspace, dir, url, branch, stderr, signal);
                  } else {
                    throw new Error(
                      `Clone failed via direct fetch and ${DEFAULT_CORS_PROXY}: ${proxyErr instanceof Error ? proxyErr.message : proxyErr}. Configure \`git config --global http.corsProxy <url>\` for this host.`,
                    );
                  }
                }
              }
            }
          } catch (err) {
            await cleanupAttempt();
            throw err;
          }
          await stderr(`Cloned into /data/${wsDir}\n`);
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

      case "remote": {
        const dir = await findRepoRoot(fs, cwd);
        const action = args[0];
        if (!action || action === "-v" || action === "--verbose") {
          const remotes = await git.listRemotes({ fs, dir });
          for (const r of remotes) {
            if (action) {
              await stdout(`${r.remote}\t${r.url} (fetch)\n${r.remote}\t${r.url} (push)\n`);
            } else {
              await stdout(`${r.remote}\n`);
            }
          }
          return 0;
        }
        if (action === "add" && args[1] && args[2]) {
          await withRepoLock(dir, () => git.addRemote({ fs, dir, remote: args[1], url: args[2] }));
          return 0;
        }
        if ((action === "remove" || action === "rm") && args[1]) {
          await withRepoLock(dir, () => git.deleteRemote({ fs, dir, remote: args[1] }));
          return 0;
        }
        if (action === "get-url" && args[1]) {
          const remotes = await git.listRemotes({ fs, dir });
          const found = remotes.find((r) => r.remote === args[1]);
          if (!found) {
            await stderr(`error: No such remote '${args[1]}'\n`);
            return 1;
          }
          await stdout(`${found.url}\n`);
          return 0;
        }
        if (action === "set-url" && args[1] && args[2]) {
          await withRepoLock(dir, () => git.addRemote({ fs, dir, remote: args[1], url: args[2], force: true }));
          return 0;
        }
        await stderr(`git remote: unsupported arguments '${args.join(" ")}'\n`);
        return 1;
      }

      case "fetch":
      case "pull":
      case "push": {
        const dir = await findRepoRoot(fs, cwd);
        const snapshotFlag = await git.getConfig({ fs, dir, path: "neurodesk.snapshot" }).catch(() => undefined);
        if (snapshotFlag === "true" && sub !== "push") {
          await stderr("This repository was cloned as a shallow GitHub API snapshot without smart-HTTP history; configure `git config --global http.corsProxy <url>` and re-clone to pull updates.\n");
          return 1;
        }
        const positional = args.filter((a) => !a.startsWith("-"));
        const remote = positional[0] || "origin";
        const ref = positional[1];
        const token = getToken(env);
        const configuredProxy = await resolveCorsProxy(fs, dir, env);
        const remoteUrl = (await git.listRemotes({ fs, dir })).find((r) => r.remote === remote)?.url ?? "";
        const hasUrlCreds = urlHasEmbeddedCredentials(remoteUrl);

        return await withRepoLock(dir, async () => {
          const runNetwork = async (corsProxy?: string, proxySource?: "env" | "repo" | "global") => {
            const untrusted = isUntrustedProxy(corsProxy, env) || proxySource === "repo";
            if (untrusted && (token || hasUrlCreds || sub === "push")) {
              const reason = proxySource === "repo"
                ? "a repository-local http.corsProxy"
                : "a public or URL-supplied CORS proxy";
              throw new Error(
                `Refusing to run ${sub} with credentials through ${reason}; pass an explicit trusted proxy or set \`git config --global http.corsProxy <your-proxy>\`.`,
              );
            }
            const onAuth = token && !untrusted ? () => ({ username: token }) : undefined;
            if (sub === "fetch") {
              await git.fetch({ fs, http, dir, remote, ref, corsProxy, onAuth });
              await stderr(`Fetched from ${remote}.\n`);
            } else if (sub === "pull") {
              const author = await getAuthor(fs, dir, env);
              await git.pull({ fs, http, dir, remote, ref, fastForwardOnly: true, singleBranch: true, author, corsProxy, onAuth });
              await stdout(`Updated from ${remote}.\n`);
            } else {
              await git.push({ fs, http, dir, remote, ref, corsProxy, onAuth });
              await stdout(`Pushed to ${remote}.\n`);
            }
          };

          if (configuredProxy) {
            await runNetwork(configuredProxy.url, configuredProxy.source);
          } else {
            try {
              await runNetwork(undefined);
            } catch (directErr) {
              if (!looksLikeCorsOrNetworkError(directErr)) throw directErr;
              if (sub === "push" || token || hasUrlCreds) {
                throw new Error(
                  `Direct ${sub} failed due to CORS. Push and authenticated operations never use a public proxy; set \`git config --global http.corsProxy <your-proxy>\`.`,
                );
              }
              await stderr(`Note: using public read-only CORS proxy ${DEFAULT_CORS_PROXY} (set \`git config --global http.corsProxy\` to override).\n`);
              await runNetwork(DEFAULT_CORS_PROXY);
            }
          }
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
        await stderr(`git: '${sub}' is not supported in browser git. Run 'git help' to see supported commands.\n`);
        return 1;
    }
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
