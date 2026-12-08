import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { toWorkspacePath } from "./fs.ts";
import {
  DEFAULT_CORS_PROXY,
  ensureParentDirs,
  findRepoRoot,
  getAuthor,
  getCorsProxy,
  getToken,
  isOpenNeuroRepo,
  isUntrustedProxy,
  joinGitPath,
  looksLikeCorsOrNetworkError,
  parseGitHubRepo,
  resolveCorsProxy,
  urlHasEmbeddedCredentials,
  withRepoLock,
  type GitCommandContext,
} from "./context.ts";
import { cloneGitHubSnapshot } from "./github-snapshot.ts";

export async function runRemoteCommand(
  sub: string,
  args: string[],
  ctx: GitCommandContext,
): Promise<number | undefined> {
  const { fs, workspace, cwd, env, stdout, stderr, signal } = ctx;
  switch (sub) {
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
    default:
      return undefined;
  }
}
