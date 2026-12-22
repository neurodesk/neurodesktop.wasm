/**
 * Pure URL validation, GitHub blob->raw rewriting, curated academic host checks,
 * and `?bundle=<https-url>` Workshop Share Link builder.
 *
 * Shared by both `src/storage/hosted-bundle.ts` (runtime downloader + Containers modal)
 * and `jupyter/src/session-bundle-ui.ts` (JupyterLite Share Workshop Link dialog).
 */

export const TRUSTED_BUNDLE_HOST_SUFFIXES: readonly string[] = [
  "zenodo.org",
  "osf.io",
  "openneuro.org",
  "neurodesk.org",
  "neurodesktop.github.io",
];

export type WorkshopShareTargetView = "jupyter" | "containers" | "vscode" | "desktop";

export interface ValidatedHostedBundleUrl {
  href: string;
  host: string;
  trustedHost: boolean;
  isLoopback: boolean;
  filename: string;
}

export interface WorkshopShareLinkResult {
  shareUrl: string;
  targetView: WorkshopShareTargetView;
  bundle: ValidatedHostedBundleUrl;
  rewrittenFromGitHubBlob: boolean;
}

export function isTrustedBundleHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!lower) return false;
  return TRUSTED_BUNDLE_HOST_SUFFIXES.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

export function rewriteHostedBundleUrl(raw: string): string {
  const trimmed = raw.trim();
  const ghBlob = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i.exec(trimmed);
  if (ghBlob) {
    const [, owner, repo, ref, path] = ghBlob;
    return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path}`;
  }
  return trimmed;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function isCurrentOriginLoopback(): boolean {
  if (typeof location === "undefined") return false;
  return isLoopbackHost(location.hostname);
}

export function validateHostedBundleUrl(
  rawUrl: string,
  options?: { allowLoopback?: boolean },
): ValidatedHostedBundleUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Bundle URL is empty.");
  }
  const rewritten = rewriteHostedBundleUrl(trimmed);
  let parsed: URL;
  try {
    parsed = new URL(rewritten);
  } catch {
    throw new Error(`Invalid bundle URL: ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Bundle URL must not contain embedded credentials.");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = isLoopbackHost(host);
  const loopbackAllowed = options?.allowLoopback ?? isCurrentOriginLoopback();
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback && loopbackAllowed)) {
    throw new Error(`Bundle URL must use HTTPS (got ${parsed.protocol}).`);
  }
  const lastSeg = parsed.pathname.split("/").pop() ?? "";
  let rawName = lastSeg;
  try {
    rawName = decodeURIComponent(lastSeg);
  } catch {
    rawName = lastSeg;
  }
  const cleanName = rawName.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  const filename = cleanName || "workshop.neurodesk-session.zip";
  return {
    href: parsed.href,
    host,
    trustedHost: (isLoopback && loopbackAllowed) || isTrustedBundleHost(host),
    isLoopback,
    filename,
  };
}

const TARGET_VIEW_PAGE: Record<WorkshopShareTargetView, string> = {
  jupyter: "jupyter.html",
  containers: "containers.html",
  vscode: "vscode.html",
  desktop: "index.html",
};

/**
 * Resolves the Neurodesk app root URL from any outer shell page (`jupyter.html`, `containers.html`,
 * `vscode.html`, `index.html`) OR from the nested JupyterLite iframe (`/jupyter/lab/index.html`),
 * preserving GitHub Pages subpath prefixes such as `/neurodesktop.wasm/`.
 */
export function resolveNeurodeskAppRootUrl(baseHref: string): URL {
  const parsed = new URL(baseHref);
  parsed.search = "";
  parsed.hash = "";
  const jupyterSub = parsed.pathname.indexOf("/jupyter/lab/");
  if (jupyterSub >= 0) {
    parsed.pathname = `${parsed.pathname.slice(0, jupyterSub)}/`;
    return parsed;
  }
  return new URL("./", parsed.href);
}

/**
 * Constructs a validated, shareable `?bundle=<url>` workshop link targeting the chosen
 * Neurodesk view (`jupyter`, `containers`, `vscode`, or `desktop`).
 */
export function buildWorkshopShareLink(
  rawBundleUrl: string,
  options: {
    targetView: WorkshopShareTargetView;
    baseOriginHref: string;
    container?: string;
    allowLoopback?: boolean;
  },
): WorkshopShareLinkResult {
  const trimmed = rawBundleUrl.trim();
  const rewritten = rewriteHostedBundleUrl(trimmed);
  const rewrittenFromGitHubBlob = rewritten !== trimmed;
  const bundle = validateHostedBundleUrl(trimmed, { allowLoopback: options.allowLoopback });
  const pageName = TARGET_VIEW_PAGE[options.targetView];
  if (!pageName) {
    throw new Error(`Unsupported target view: ${String(options.targetView)}`);
  }
  const appRoot = resolveNeurodeskAppRootUrl(options.baseOriginHref);
  const share = new URL(pageName, appRoot);
  share.searchParams.set("bundle", bundle.href);
  const container = options.container?.trim();
  if (container && options.targetView !== "desktop") {
    share.searchParams.set("container", container);
  }
  return {
    shareUrl: share.href,
    targetView: options.targetView,
    bundle,
    rewrittenFromGitHubBlob,
  };
}
