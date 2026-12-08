import { Buffer } from "buffer";
import git from "isomorphic-git";
import type { Workspace } from "../app/files.ts";
import { createGitFs, toWorkspacePath } from "./fs.ts";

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

export interface GlobalGitConfig {
  "user.name"?: string;
  "user.email"?: string;
  "init.defaultbranch"?: string;
  "http.corsproxy"?: string;
}

export function loadGlobalConfig(): GlobalGitConfig {
  try {
    const raw = globalThis.localStorage?.getItem(GLOBAL_CONFIG_KEY);
    if (raw) return JSON.parse(raw) as GlobalGitConfig;
  } catch {}
  return {};
}

export function saveGlobalConfig(cfg: GlobalGitConfig): void {
  try {
    globalThis.localStorage?.setItem(GLOBAL_CONFIG_KEY, JSON.stringify(cfg));
  } catch {}
}

export function urlHasEmbeddedCredentials(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

export function isUntrustedProxy(corsProxy: string | undefined, env?: Record<string, string>): boolean {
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
export async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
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

export function guestCwdToGitDir(cwd: string): string {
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

export function joinGitPath(base: string, rel: string): string {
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

export async function findRepoRoot(fs: ReturnType<typeof createGitFs>, startDir: string): Promise<string> {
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

export function repoRelative(repoRoot: string, cwd: string, target: string): string {
  const abs = joinGitPath(cwd, target);
  if (repoRoot === "/") return abs.replace(/^\/+/, "");
  if (abs === repoRoot) return "";
  if (abs.startsWith(`${repoRoot}/`)) return abs.slice(repoRoot.length + 1);
  throw new Error(`fatal: '${target}' is outside repository at '${repoRoot}'`);
}

export async function getAuthor(fs: ReturnType<typeof createGitFs>, dir: string, env?: Record<string, string>) {
  const globalCfg = loadGlobalConfig();
  const localName = await git.getConfig({ fs, dir, path: "user.name" }).catch(() => undefined);
  const localEmail = await git.getConfig({ fs, dir, path: "user.email" }).catch(() => undefined);
  const name = env?.GIT_AUTHOR_NAME || localName || globalCfg["user.name"] || "Neurodesk User";
  const email = env?.GIT_AUTHOR_EMAIL || localEmail || globalCfg["user.email"] || "user@neurodesk.org";
  return { name: String(name), email: String(email) };
}

export function getToken(env?: Record<string, string>): string | undefined {
  return env?.GIT_TOKEN || env?.GITHUB_TOKEN || undefined;
}

export async function resolveCorsProxy(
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

export async function getCorsProxy(
  fs: ReturnType<typeof createGitFs>,
  dir: string | undefined,
  env?: Record<string, string>,
): Promise<string | undefined> {
  return (await resolveCorsProxy(fs, dir, env))?.url;
}

export function isBinary(bytes: Uint8Array): boolean {
  const len = Math.min(bytes.length, 8192);
  for (let i = 0; i < len; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export function looksLikeCorsOrNetworkError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return msg.includes("failed to fetch")
    || msg.includes("networkerror")
    || msg.includes("cors")
    || msg.includes("load failed")
    || msg.includes("http error: 0");
}

export function parseGitHubRepo(url: string): { owner: string; repo: string } | undefined {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (!m) return undefined;
  return { owner: m[1], repo: m[2] };
}

export function isOpenNeuroRepo(url: string): boolean {
  return /github\.com\/OpenNeuroDatasets\/ds\d+/i.test(url);
}

export type GitFs = ReturnType<typeof createGitFs>;

export interface GitCommandContext {
  fs: GitFs;
  workspace: Workspace;
  cwd: string;
  env?: Record<string, string>;
  stdout: (text: string) => void | Promise<void>;
  stderr: (text: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export async function resolveRevision(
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

export async function readBlobAtHead(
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

export async function readBlobFromIndex(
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

export async function ensureParentDirs(workspace: Workspace, wsPath: string): Promise<void> {
  const parts = wsPath.split("/").slice(0, -1);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!(await workspace.exists(cur))) await workspace.mkdir(cur);
  }
}
