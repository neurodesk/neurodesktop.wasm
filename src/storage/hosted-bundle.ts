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

import {
  buildWorkshopShareLink,
  isTrustedBundleHost,
  resolveNeurodeskAppRootUrl,
  rewriteHostedBundleUrl,
  TRUSTED_BUNDLE_HOST_SUFFIXES,
  validateHostedBundleUrl,
  type ValidatedHostedBundleUrl,
  type WorkshopShareLinkResult,
  type WorkshopShareTargetView,
} from "../../jupyter/src/workshop-link.ts";

export {
  buildWorkshopShareLink,
  isTrustedBundleHost,
  resolveNeurodeskAppRootUrl,
  rewriteHostedBundleUrl,
  TRUSTED_BUNDLE_HOST_SUFFIXES,
  validateHostedBundleUrl,
  type ValidatedHostedBundleUrl,
  type WorkshopShareLinkResult,
  type WorkshopShareTargetView,
};

export const MAX_HOSTED_BUNDLE_BYTES = 100 * 1024 * 1024;
export const DEFAULT_HOSTED_BUNDLE_TIMEOUT_MS = 60_000;

export interface HostedBundleDownloadResult extends ValidatedHostedBundleUrl {
  bytes: Uint8Array;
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
  // Redirect policy:
  // - Curated academic hosts (e.g. osf.io -> files.*.osf.io, zenodo.org /record/ -> /records/)
  //   use `redirect: "follow"` with `credentials: "omit"` and `referrerPolicy: "no-referrer"` so
  //   canonical repository redirects work in browsers, then verify the final `resp.url` is still
  //   on the curated academic allowlist before reading any bytes.
  // - Explicitly confirmed external hosts use `redirect: "manual"` so Fetch NEVER contacts an
  //   unapproved third-party host (even in an A -> evil -> A redirect chain): any browser opaque
  //   redirect is rejected immediately, and readable 3xx hops are allowed only on the exact same
  //   `approvedExternalHost`.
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
    let resp: Response | undefined;
    if (approvedExternalHost) {
      let currentInfo = info;
      const maxSameHostRedirects = 3;
      for (let hop = 0; hop <= maxSameHostRedirects; hop++) {
        resp = await fetchFn(currentInfo.href, {
          credentials: "omit",
          referrerPolicy: "no-referrer",
          redirect: "manual",
          signal: controller?.signal,
        });
        if (resp.type === "opaqueredirect" || (resp.redirected && !resp.url)) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(
            `External bundle host "${approvedExternalHost}" returned a redirect that cannot be verified before following. Use a direct non-redirecting HTTPS URL.`,
          );
        }
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get("Location");
          await resp.body?.cancel().catch(() => {});
          if (!loc) {
            throw new Error(`HTTP ${resp.status} redirect from "${approvedExternalHost}" without a readable Location header.`);
          }
          if (hop === maxSameHostRedirects) {
            throw new Error(`Hosted bundle exceeded maximum redirect limit (${maxSameHostRedirects}).`);
          }
          const resolvedHref = new URL(loc, currentInfo.href).href;
          const nextInfo = validateHostedBundleUrl(resolvedHref, { allowLoopback: options?.allowLoopback });
          if (!isHostPermitted(nextInfo)) {
            throw new Error(`Redirected bundle host "${nextInfo.host}" is not permitted without explicit consent.`);
          }
          currentInfo = nextInfo;
          continue;
        }
        break;
      }
    } else {
      resp = await fetchFn(info.href, {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "follow",
        signal: controller?.signal,
      });
    }
    if (!resp) {
      throw new Error(`Failed to fetch hosted session bundle from ${info.host}.`);
    }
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
