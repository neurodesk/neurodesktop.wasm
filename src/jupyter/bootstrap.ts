import type { Workspace } from "../app/files.ts";

export const SAMPLE_MNI152_URL = "https://niivue.github.io/niivue-demo-images/mni152.nii.gz";
export const SAMPLE_MNI152_NAME = "mni152.nii.gz";

/** Rewrites GitHub blob URLs to raw.githubusercontent.com for direct CORS fetch. */
export function rewriteDownloadUrl(raw: string): string {
  const ghBlob = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i.exec(raw.trim());
  if (ghBlob) {
    const [, owner, repo, ref, path] = ghBlob;
    return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path}`;
  }
  return raw.trim();
}

function safeFileName(url: string, fallback: string): string {
  try {
    const parsed = new URL(url, location.href);
    const raw = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
    const clean = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
    return clean || fallback;
  } catch {
    return fallback;
  }
}

function validateUrl(raw: string): string {
  const parsed = new URL(raw, location.href);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.href;
}

async function fetchBytes(rawUrl: string): Promise<Uint8Array> {
  const url = validateUrl(rewriteDownloadUrl(rawUrl));
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${url}`);
  return new Uint8Array(await resp.arrayBuffer());
}

/** Downloads the sample MNI152 brain volume into `/data/mni152.nii.gz` (reuses if already present). */
export async function loadSampleMni152(workspace: Workspace): Promise<string> {
  if (!(await workspace.exists(SAMPLE_MNI152_NAME))) {
    const bytes = await fetchBytes(SAMPLE_MNI152_URL);
    await workspace.write(SAMPLE_MNI152_NAME, bytes);
  }
  return SAMPLE_MNI152_NAME;
}

export interface BootstrapOutcome {
  container?: string;
  openPath?: string;
  warnings: string[];
}

/**
 * Applies URL query parameters on `jupyter.html` before opening JupyterLab:
 * - `?container=<tool-or-build>`
 * - `?gitproxy=<cors-proxy-url>`
 * - `?notebook=<url>` (fetches .ipynb into `/data` and opens it)
 * - `?data=<url>` (repeatable; fetches files into `/data`)
 * - `?repo=<git-url>` (clones a git repository into `/data`)
 */
export async function bootstrapFromUrl(
  search: string,
  workspace: Workspace,
  onStatus: (message: string) => void,
): Promise<BootstrapOutcome> {
  const params = new URLSearchParams(search);
  const outcome: BootstrapOutcome = { warnings: [] };

  const container = params.get("container")?.trim();
  if (container) outcome.container = container;

  const gitProxy = params.get("gitproxy")?.trim();
  // Scope `?gitproxy=` strictly to the bootstrap `?repo=` clone; never persist an untrusted URL proxy into localStorage.

  for (const dataUrl of params.getAll("data")) {
    const trimmed = dataUrl.trim();
    if (!trimmed) continue;
    try {
      const name = safeFileName(trimmed, "data.bin");
      onStatus(`Downloading ${name}…`);
      const bytes = await fetchBytes(trimmed);
      const dest = await workspace.unique("", name);
      await workspace.write(dest, bytes);
      if (!outcome.openPath) outcome.openPath = dest;
    } catch (err) {
      outcome.warnings.push(`?data=${trimmed}: ${err instanceof Error ? err.message : err}`);
    }
  }

  const repoUrl = params.get("repo")?.trim();
  if (repoUrl) {
    try {
      onStatus(`Cloning ${repoUrl}…`);
      const { runGit } = await import("../git/cli.ts");
      let errText = "";
      const code = await runGit(["clone", repoUrl], {
        workspace,
        cwd: "/data",
        env: gitProxy ? { GIT_CORS_PROXY: gitProxy, NEURODESK_UNTRUSTED_PROXY: "1" } : undefined,
        stdout: () => {},
        stderr: (chunk) => { errText += chunk; },
      });
      if (code !== 0) {
        outcome.warnings.push(`?repo=${repoUrl}: ${errText.trim() || `git clone exited ${code}`}`);
      }
    } catch (err) {
      outcome.warnings.push(`?repo=${repoUrl}: ${err instanceof Error ? err.message : err}`);
    }
  }

  const notebookUrl = params.get("notebook")?.trim();
  if (notebookUrl) {
    try {
      let name = safeFileName(notebookUrl, "notebook.ipynb");
      if (!name.endsWith(".ipynb")) name += ".ipynb";
      onStatus(`Downloading ${name}…`);
      const bytes = await fetchBytes(notebookUrl);
      const dest = await workspace.unique("", name);
      await workspace.write(dest, bytes);
      outcome.openPath = dest;
    } catch (err) {
      outcome.warnings.push(`?notebook=${notebookUrl}: ${err instanceof Error ? err.message : err}`);
    }
  }

  return outcome;
}
