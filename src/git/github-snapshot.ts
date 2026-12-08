import git from "isomorphic-git";
import type { Workspace } from "../app/files.ts";
import { createGitFs, toWorkspacePath } from "./fs.ts";
import { ensureParentDirs, getAuthor, parseGitHubRepo } from "./context.ts";

export async function cloneGitHubSnapshot(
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
