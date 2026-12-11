/**
 * Hosted `.neurodesk-session.zip` Workshop Bundle validator & bounded downloader
 * for `?bundle=<https-url>` one-click shareable workshop links.
 *
 * Security invariants:
 * - Strictly requires `https:` (or loopback `http://127.0.0.1` / `localhost` for local testing).
 * - Rejects embedded credentials (`user:pass@host`) and non-HTTP(S) schemes.
 * - Flags whether the host is in Neurodesk's curated academic/open-science allowlist
 *   (Zenodo, GitHub, OSF, OpenNeuro, Neurodesk) so the UI can prominently display the origin
 *   and warn before downloading/importing untrusted hosts.
 * - Enforces a strict streamed byte cap (`MAX_HOSTED_BUNDLE_BYTES = 100 MiB`) + timeout,
 *   verifies ZIP magic bytes (`PK\x03\x04` or `PK\x05\x06`), and NEVER writes directly to `/data` —
 *   callers MUST pass the downloaded ZIP into the conflict-aware preview & confirmation dialog!
 */

export const MAX_HOSTED_BUNDLE_BYTES = 100 * 1024 * 1024;
export const DEFAULT_HOSTED_BUNDLE_TIMEOUT_MS = 60_000;

export const TRUSTED_BUNDLE_HOST_SUFFIXES: readonly string[] = [
  "zenodo.org",
  "osf.io",
  "openneuro.org",
  "neurodesk.org",
  "neurodesktop.github.io",
];

export interface ValidatedHostedBundleUrl {
  href: string;
  host: string;
  trustedHost: boolean;
  isLoopback: boolean;
  filename: string;
}

export interface HostedBundleDownloadResult extends ValidatedHostedBundleUrl {
  bytes: Uint8Array;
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

export function hasZipMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

/**
 * Downloads a hosted `.neurodesk-session.zip` bundle with strict HTTPS validation,
 * streamed byte-cap enforcement, and ZIP magic-byte verification.
 * Does NOT import or write anything to `/data`.
 */
export async function fetchHostedSessionBundle(
  rawUrl: string,
  options?: {
    maxBytes?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    allowUntrustedHost?: boolean;
    allowLoopback?: boolean;
  },
): Promise<HostedBundleDownloadResult> {
  const info = validateHostedBundleUrl(rawUrl, { allowLoopback: options?.allowLoopback });
  if (!info.trustedHost && options?.allowUntrustedHost !== true) {
    throw new Error(
      `Bundle host "${info.host}" is outside the curated academic allowlist (Zenodo, OSF, OpenNeuro, Neurodesk). Explicit confirmation is required.`,
    );
  }
  const approvedExternalHost = !info.trustedHost && options?.allowUntrustedHost === true ? info.host : undefined;
  // Policy:
  // - If the user explicitly confirmed an external (non-allowlisted) host, pin strictly to that
  //   exact host — never silently accept a redirect to any other host (even an allowlisted one).
  // - If the initial URL is on the curated academic allowlist (e.g. osf.io -> files.*.osf.io or
  //   zenodo.org /record/ -> /records/), permit redirects only within the curated trusted hosts.
  const isHostPermitted = (candidate: ValidatedHostedBundleUrl): boolean => {
    if (approvedExternalHost) return candidate.host === approvedExternalHost;
    return candidate.trustedHost;
  };

  const maxBytes = Math.max(1024, Math.min(MAX_HOSTED_BUNDLE_BYTES, Math.trunc(options?.maxBytes ?? MAX_HOSTED_BUNDLE_BYTES)));
  const timeoutMs = Math.max(1000, Math.trunc(options?.timeoutMs ?? DEFAULT_HOSTED_BUNDLE_TIMEOUT_MS));
  const fetchFn = options?.fetchImpl ?? fetch;

  const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const resp = await fetchFn(info.href, {
      credentials: "omit",
      redirect: "follow",
      signal: controller?.signal,
    });
    if (resp.type === "opaqueredirect" || (resp.redirected && !resp.url)) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(
        `Hosted bundle URL from "${info.host}" redirected to an unverifiable destination and was rejected.`,
      );
    }
    if (resp.url) {
      const finalInfo = validateHostedBundleUrl(resp.url, { allowLoopback: options?.allowLoopback });
      if (!isHostPermitted(finalInfo)) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Redirected bundle host "${finalInfo.host}" is not permitted without explicit consent.`);
      }
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${resp.status} fetching hosted session bundle from ${info.host}`);
    }
    const clHeader = resp.headers.get("Content-Length");
    if (clHeader) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > maxBytes) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Hosted session bundle exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB size limit.`);
      }
    }
    let bytes: Uint8Array;
    if (resp.body && typeof resp.body.getReader === "function") {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Hosted session bundle exceeded ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB streamed limit.`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
    } else {
      bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.byteLength > maxBytes) {
        throw new Error(`Hosted session bundle exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MiB size limit.`);
      }
    }
    if (!hasZipMagicBytes(bytes)) {
      throw new Error(`Downloaded file from ${info.host} is not a valid ZIP session bundle.`);
    }
    return { ...info, bytes };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
