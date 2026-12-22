import type { Workspace } from "../app/files.ts";
import { sanitizeRelativeWorkspacePath } from "../views.ts";
import { decodePipelineFragment, MAX_PIPELINE_JSON_BYTES } from "../../jupyter/src/pipeline-schema.ts";

export const SAMPLE_MNI152_URL = "https://niivue.github.io/niivue-demo-images/mni152.nii.gz";
export const SAMPLE_MNI152_NAME = "mni152.nii.gz";
const PIPELINE_FETCH_TIMEOUT_MS = 15_000;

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

async function fetchBytes(
  rawUrl: string,
  options?: { maxBytes?: number; timeoutMs?: number; credentials?: RequestCredentials },
): Promise<Uint8Array> {
  const url = validateUrl(rewriteDownloadUrl(rawUrl));
  const timeoutMs = options?.timeoutMs;
  const maxBytes = options?.maxBytes;
  const signal =
    timeoutMs !== undefined && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const resp = await fetch(url, {
    credentials: options?.credentials ?? "omit",
    signal,
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${url}`);
  const clHeader = resp.headers.get("Content-Length");
  if (maxBytes !== undefined && clHeader) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Remote file exceeds ${Math.round(maxBytes / 1024)} KiB limit.`);
    }
  }
  if (maxBytes === undefined || !resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (maxBytes !== undefined && buf.byteLength > maxBytes) {
      throw new Error(`Remote file exceeds ${Math.round(maxBytes / 1024)} KiB limit.`);
    }
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Remote file exceeded ${Math.round(maxBytes / 1024)} KiB streamed limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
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
  pendingPipeline?: { rawJson: string; sourceLabel: string };
  pendingBundleUrl?: string;
  warnings: string[];
}

/**
 * Applies URL query/hash parameters on `jupyter.html` before opening JupyterLab:
 * - `?container=<tool-or-build>`
 * - `?gitproxy=<cors-proxy-url>`
 * - `?notebook=<url>` (fetches .ipynb into `/data` and opens it)
 * - `?data=<url>` (repeatable; fetches files into `/data`)
 * - `?repo=<git-url>` (clones a git repository into `/data`)
 * - `#pipeline=<base64url>` or `?pipeline=<url>` (loads an editable `.neurodesk-pipeline.json`
 *   draft into memory for one-shot handoff to the Pipeline Builder without auto-running or
 *   creating duplicate `/data` files on reload)
 */
export async function bootstrapFromUrl(
  search: string,
  workspace: Workspace,
  onStatus: (message: string) => void,
  hash = "",
): Promise<BootstrapOutcome> {
  const params = new URLSearchParams(search);
  const outcome: BootstrapOutcome = { warnings: [] };

  const container = params.get("container")?.trim();
  if (container) outcome.container = container;

  // Validate `?bundle=<https-url>` without auto-importing or writing to `/data`:
  // callers MUST fetch + show the conflict-aware preview & confirmation dialog first!
  const bundleUrl = params.get("bundle")?.trim();
  if (bundleUrl) {
    try {
      const { validateHostedBundleUrl } = await import("../storage/hosted-bundle.ts");
      const validated = validateHostedBundleUrl(bundleUrl);
      outcome.pendingBundleUrl = validated.href;
    } catch (err) {
      outcome.warnings.push(`?bundle=${bundleUrl}: ${err instanceof Error ? err.message : err}`);
    }
  }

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

  // Inline `#pipeline=<base64url>` takes precedence (zero-hosting sharing), then `?pipeline=<url>`.
  const hashClean = hash.startsWith("#") ? hash.slice(1) : hash;
  const hashParams = new URLSearchParams(hashClean);
  const inlinePipeline = hashParams.get("pipeline")?.trim();
  const pipelineUrl = params.get("pipeline")?.trim();

  if (inlinePipeline) {
    try {
      const rawJson = decodePipelineFragment(inlinePipeline);
      outcome.pendingPipeline = { rawJson, sourceLabel: "shared #pipeline link" };
    } catch (err) {
      outcome.warnings.push(`#pipeline: ${err instanceof Error ? err.message : err}`);
    }
  } else if (pipelineUrl) {
    try {
      onStatus("Fetching shared pipeline draft…");
      const bytes = await fetchBytes(pipelineUrl, {
        maxBytes: MAX_PIPELINE_JSON_BYTES,
        timeoutMs: PIPELINE_FETCH_TIMEOUT_MS,
        credentials: "omit",
      });
      const rawJson = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      outcome.pendingPipeline = { rawJson, sourceLabel: pipelineUrl };
    } catch (err) {
      outcome.warnings.push(`?pipeline=${pipelineUrl}: ${err instanceof Error ? err.message : err}`);
    }
  }

  const openParam = sanitizeRelativeWorkspacePath(params.get("open") ?? undefined);
  if (openParam && !outcome.openPath) {
    try {
      const stat = await workspace.stat(openParam);
      if (stat?.type === "file") {
        outcome.openPath = openParam;
      }
    } catch {
      // Ignore missing or unreadable ?open= paths; JupyterLab opens normally.
    }
  }

  return outcome;
}
