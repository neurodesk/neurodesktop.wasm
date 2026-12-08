import type { Workspace } from "../app/files.ts";

export const MAX_USAGE_SCAN_ENTRIES = 10_000;
const MAX_USAGE_SCAN_MS = 1500;

export interface WorkspaceUsageEntry {
  path: string;
  isDir: boolean;
  bytes: number;
  fileCount: number;
  mtimeMs: number;
  deletable: boolean;
  reason?: string;
}

export interface WorkspaceUsageSummary {
  totalBytes: number;
  totalFiles: number;
  truncated: boolean;
  entries: WorkspaceUsageEntry[];
  mountedFolders: string[];
}

export interface SafeDeleteRequest {
  path: string;
  expectedBytes: number;
  expectedMtimeMs: number;
  isReadonlyTab?: boolean;
  busyPaths?: ReadonlySet<string>;
}

export interface SafeDeleteResult {
  deleted: boolean;
  path: string;
  freedBytes: number;
}

const PROTECTED_TOP_DIRS = new Set([".neurodesk-niivue", ".git"]);

function normalizeRelPath(raw: string): string | undefined {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.includes("\\")) return undefined;
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return undefined;
    for (let i = 0; i < part.length; i++) {
      if (part.charCodeAt(i) < 0x20) return undefined;
    }
    parts.push(part);
  }
  return parts.length ? parts.join("/") : undefined;
}

function overlapsBusyPath(cleanPath: string, busyPaths?: ReadonlySet<string>): boolean {
  if (!busyPaths || busyPaths.size === 0) return false;
  for (const busy of busyPaths) {
    const cleanBusy = normalizeRelPath(busy);
    if (!cleanBusy) continue;
    if (
      cleanPath === cleanBusy ||
      cleanPath.startsWith(`${cleanBusy}/`) ||
      cleanBusy.startsWith(`${cleanPath}/`)
    ) {
      return true;
    }
  }
  return false;
}

function hasAncestorGitIndexLock(workspace: Workspace, cleanPath: string): boolean {
  // Check if target is inside a git repository with an active `.git/index.lock`.
  const segs = cleanPath.split("/");
  if (workspace.memory.stat("/.git/index.lock")) return true;
  let prefix = "";
  for (const seg of segs) {
    prefix = prefix ? `${prefix}/${seg}` : seg;
    if (workspace.memory.stat(`/${prefix}/.git/index.lock`)) return true;
  }
  return false;
}

function subtreeStatsNoSymlinks(
  workspace: Workspace,
  memDir: string,
  budget: { entries: number; deadline: number; truncated: boolean },
): { bytes: number; files: number; maxMtimeMs: number; hasGitLock: boolean } {
  let bytes = 0;
  let files = 0;
  let maxMtimeMs = 0;
  let hasGitLock = Boolean(workspace.memory.stat(`${memDir}/.git/index.lock`));

  const walk = (dir: string) => {
    if (budget.truncated) return;
    if (budget.entries >= MAX_USAGE_SCAN_ENTRIES || performance.now() > budget.deadline) {
      budget.truncated = true;
      return;
    }
    let children;
    try {
      children = workspace.memory.readdir(dir);
    } catch {
      return;
    }
    for (const child of children) {
      if (child.name === "." || child.name === "..") continue;
      if (budget.entries >= MAX_USAGE_SCAN_ENTRIES || performance.now() > budget.deadline) {
        budget.truncated = true;
        return;
      }
      budget.entries++;
      const childPath = dir === "/" ? `/${child.name}` : `${dir}/${child.name}`;
      const st = workspace.memory.stat(childPath);
      if (!st) continue;
      const stMtime = st.mtimeMs ?? 0;
      if (stMtime > maxMtimeMs) maxMtimeMs = stMtime;
      // Never follow symlinks when computing memory usage.
      if (st.type === "symlink") continue;
      if (st.type === "file") {
        bytes += st.size ?? 0;
        files++;
      } else if (st.type === "dir") {
        if (child.name === ".git" && workspace.memory.stat(`${childPath}/index.lock`)) {
          hasGitLock = true;
        }
        walk(childPath);
      }
    }
  };
  walk(memDir);
  return { bytes, files, maxMtimeMs, hasGitLock };
}

/**
 * Computes a bounded space breakdown of in-memory `/data` top-level folders and files
 * (never following symlinks, keeping mounted host folders strictly separate and non-deletable).
 */
export function inspectWorkspaceUsage(
  workspace: Workspace,
  options: { maxResults?: number; isReadonlyTab?: boolean; busyPaths?: ReadonlySet<string> } = {},
): WorkspaceUsageSummary {
  const maxResults = Math.min(Math.max(1, options.maxResults ?? 20), 100);
  const mountedFolders = [...workspace.folders.keys()].sort();
  const mountedSet = new Set(mountedFolders);
  const budget = {
    entries: 0,
    deadline: performance.now() + MAX_USAGE_SCAN_MS,
    truncated: false,
  };

  let totalBytes = 0;
  let totalFiles = 0;
  const entries: WorkspaceUsageEntry[] = [];

  for (const child of workspace.memory.readdir("/")) {
    if (child.name === "." || child.name === "..") continue;
    if (mountedSet.has(child.name)) continue;
    if (budget.entries >= MAX_USAGE_SCAN_ENTRIES || performance.now() > budget.deadline) {
      budget.truncated = true;
      break;
    }
    budget.entries++;
    const memPath = `/${child.name}`;
    const st = workspace.memory.stat(memPath);
    if (!st || st.type === "symlink") continue;

    let bytes = 0;
    let fileCount = 0;
    let mtimeMs = st.mtimeMs ?? 0;
    let entryTruncated = false;
    let entryHasGitLock = hasAncestorGitIndexLock(workspace, child.name);
    const isDir = st.type === "dir";

    if (isDir) {
      const wasTruncated = budget.truncated;
      const sub = subtreeStatsNoSymlinks(workspace, memPath, budget);
      bytes = sub.bytes;
      fileCount = sub.files;
      if (sub.maxMtimeMs > mtimeMs) mtimeMs = sub.maxMtimeMs;
      if (sub.hasGitLock) entryHasGitLock = true;
      if (!wasTruncated && budget.truncated) entryTruncated = true;
    } else if (st.type === "file") {
      bytes = st.size ?? 0;
      fileCount = 1;
    }

    totalBytes += bytes;
    totalFiles += fileCount;

    let deletable = true;
    let reason: string | undefined;
    if (PROTECTED_TOP_DIRS.has(child.name) || child.name.startsWith(".neurodesk-stage-")) {
      deletable = false;
      reason = "Protected internal folder";
    } else if (options.isReadonlyTab) {
      deletable = false;
      reason = "Tab is read-only (another tab holds /data lock)";
    } else if (overlapsBusyPath(child.name, options.busyPaths)) {
      deletable = false;
      reason = "In use by an active download or job";
    } else if (entryHasGitLock) {
      deletable = false;
      reason = "Git operation lock (.git/index.lock) active";
    } else if (entryTruncated) {
      deletable = false;
      reason = "Directory too large to verify safely for deletion here";
    }

    entries.push({
      path: child.name,
      isDir,
      bytes,
      fileCount,
      mtimeMs,
      deletable,
      reason,
    });
  }

  entries.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  return {
    totalBytes,
    totalFiles,
    truncated: budget.truncated,
    entries: entries.slice(0, maxResults),
    mountedFolders,
  };
}

/**
 * Safely deletes a single in-memory `/data` file or directory from the Storage panel.
 *
 * Invariants:
 * - Refuses mounted host folders AND any descendant inside a mounted host folder.
 * - Refuses read-only OPFS tabs, protected internal directories, symlinks, busy paths, and active git locks.
 * - Re-verifies exact entry identity (bytes & mtimeMs) immediately before deleting via `workspace.remove()`
 *   so stale UI clicks never remove a replaced file or folder, and OPFS persistence observes the removal.
 */
export async function deleteWorkspaceEntrySafe(
  workspace: Workspace,
  req: SafeDeleteRequest,
): Promise<SafeDeleteResult> {
  if (req.isReadonlyTab) {
    throw new Error("Refusing to delete /data files while another tab holds the OPFS write lock.");
  }
  const clean = normalizeRelPath(req.path);
  if (!clean) {
    throw new Error(`Invalid /data path: "${req.path}"`);
  }
  const topDir = clean.split("/")[0];
  if (workspace.folders.has(topDir)) {
    throw new Error(`Refusing to delete inside mounted host folder "/data/${topDir}".`);
  }
  if (PROTECTED_TOP_DIRS.has(topDir) || topDir.startsWith(".neurodesk-stage-")) {
    throw new Error(`Refusing to delete protected internal path "/data/${clean}".`);
  }
  if (overlapsBusyPath(clean, req.busyPaths)) {
    throw new Error(`Refusing to delete "/data/${clean}" while an operation is using it.`);
  }
  if (hasAncestorGitIndexLock(workspace, clean)) {
    throw new Error(`Refusing to delete "/data/${clean}" while a Git index lock is active.`);
  }

  const st = workspace.memory.stat(`/${clean}`);
  if (!st) {
    throw new Error(`"/data/${clean}" no longer exists.`);
  }
  if (st.type === "symlink") {
    throw new Error(`Refusing to delete symlink "/data/${clean}" from Storage breakdown.`);
  }

  let currentBytes = 0;
  let currentMtime = st.mtimeMs ?? 0;
  if (st.type === "file") {
    currentBytes = st.size ?? 0;
  } else if (st.type === "dir") {
    const subBudget = {
      entries: 0,
      deadline: performance.now() + MAX_USAGE_SCAN_MS,
      truncated: false,
    };
    const sub = subtreeStatsNoSymlinks(workspace, `/${clean}`, subBudget);
    if (sub.hasGitLock) {
      throw new Error(`Refusing to delete "/data/${clean}" while a nested Git index lock (.git/index.lock) is active.`);
    }
    if (subBudget.truncated) {
      throw new Error(`"/data/${clean}" has too many entries to verify safely for deletion here.`);
    }
    currentBytes = sub.bytes;
    if (sub.maxMtimeMs > currentMtime) currentMtime = sub.maxMtimeMs;
  }

  if (currentBytes !== req.expectedBytes || Math.round(currentMtime) !== Math.round(req.expectedMtimeMs)) {
    throw new Error(
      `"/data/${clean}" changed since the Storage list was refreshed. Refresh Storage and confirm again.`,
    );
  }

  // Re-check mount synchronously right before invoking workspace.remove (no await between checks).
  if (workspace.folders.has(topDir)) {
    throw new Error(`Refusing to delete inside mounted host folder "/data/${topDir}".`);
  }
  await workspace.remove(clean);
  return { deleted: true, path: clean, freedBytes: currentBytes };
}
