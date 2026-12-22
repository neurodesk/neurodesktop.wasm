/**
 * Build-time precache manifest parsers & pinned offline asset registries:
 *   1. `/jupyter/precache-manifest.json` — JupyterLite air-gapped shell (631+ verified files)
 *   2. `/app-precache-manifest.json` — Host app shells (`index.html`, `containers.html`,
 *      `niivue.html`, `jupyter.html` + Vite JS/CSS/brand assets)
 *   3. Pinned Local AI Runtime files (`jupyter/vendor/transformers/*`) matching `scripts/lmlite-assets.json`
 */

export const SHELL_CACHE_NAME = "neurodesk-shell-v1";
export const VITE_ASSET_CACHE_NAME = "neurodesk-vite-assets-v1";

export const JUPYTER_SHELL_CACHE_NAME = "neurodesk-jupyter-shell-v1";
export const JUPYTER_SHELL_ACTIVE_CACHE_NAME = "neurodesk-jupyter-shell-active-v1";
export const JUPYTER_SHELL_GEN_PREFIX = "neurodesk-jupyter-shell-gen-";
export const JUPYTER_PRECACHE_MANIFEST_REL = "jupyter/precache-manifest.json";
export const JUPYTER_PRECACHE_ACTIVE_REL = "jupyter/precache-active.json";
export const REQUIRED_JUPYTER_BOOT_FILES: readonly string[] = [
  "index.html",
  "lab/index.html",
  "jupyter-lite.json",
  "overrides.json",
  "config-utils.js",
  "bootstrap.js",
];

export const HOST_SHELL_ACTIVE_CACHE_NAME = "neurodesk-host-shell-active-v1";
export const HOST_SHELL_GEN_PREFIX = "neurodesk-host-shell-gen-";
export const HOST_PRECACHE_MANIFEST_REL = "app-precache-manifest.json";
export const HOST_PRECACHE_ACTIVE_REL = "app-precache-active.json";
export const REQUIRED_HOST_BOOT_FILES: readonly string[] = [
  "index.html",
  "containers.html",
  "niivue.html",
  "jupyter.html",
];

/** Dedicated CacheStorage bucket for verified Local AI Transformers.js + ONNX Runtime Web assets. */
export const LOCAL_AI_RUNTIME_CACHE_NAME = "neurodesk-local-ai-runtime-v1";
export const LOCAL_AI_RUNTIME_GEN_PREFIX = "neurodesk-local-ai-runtime-gen-";
export const LOCAL_AI_RUNTIME_ACTIVE_REL = "jupyter/vendor/transformers/runtime-active.json";

export interface PinnedRuntimeFile {
  readonly name: string;
  readonly relPath: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Exact vendored Local AI runtime files served under `./jupyter/vendor/transformers/`
 * (kept in 1:1 parity with `scripts/lmlite-assets.json`, using patched bytes/SHA-256
 * for the Safari SharedArrayBuffer memory fallback files).
 */
export const LOCAL_AI_RUNTIME_FILES: readonly PinnedRuntimeFile[] = [
  {
    name: "transformers.min.js",
    relPath: "jupyter/vendor/transformers/transformers.min.js",
    bytes: 587917,
    sha256: "8b5a3171f8876bab2b1820a7d65eb87628e3d30bb5ea85b9dd398e76eb34decb",
  },
  {
    name: "ort.webgpu.min.mjs",
    relPath: "jupyter/vendor/transformers/ort.webgpu.min.mjs",
    bytes: 66543,
    sha256: "5dd65363be87d182ce0617665489cab4b78359cea9f04d813b2a423c9be651a1",
  },
  {
    name: "ort-wasm-simd-threaded.asyncify.mjs",
    relPath: "jupyter/vendor/transformers/ort-wasm-simd-threaded.asyncify.mjs",
    bytes: 53145,
    sha256: "45516e26770f808ea045bbb8122e30b9b7408da1ab2310a605eacdec75e6e017",
  },
  {
    name: "ort-wasm-simd-threaded.asyncify.wasm",
    relPath: "jupyter/vendor/transformers/ort-wasm-simd-threaded.asyncify.wasm",
    bytes: 26861777,
    sha256: "49871f5a4409519797e127440868a6d1923339d9185907f301a5b2a1d90af082",
  },
  {
    name: "ort-wasm-simd-threaded.mjs",
    relPath: "jupyter/vendor/transformers/ort-wasm-simd-threaded.mjs",
    bytes: 24469,
    sha256: "0fe9fe3f906f0d5d1efdf57972aa64355e6e601c114bf91c7bdd54e199ee9521",
  },
  {
    name: "ort-wasm-simd-threaded.wasm",
    relPath: "jupyter/vendor/transformers/ort-wasm-simd-threaded.wasm",
    bytes: 14264838,
    sha256: "06ba057753da3847e4c24f02d91ab133455b0817c69a44993a9a53a2146df9e3",
  },
];

export interface JupyterPrecacheManifestFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface JupyterPrecacheManifest {
  schemaVersion: 1;
  version: string;
  totalBytes: number;
  files: JupyterPrecacheManifestFile[];
}

export interface JupyterShellCacheAudit {
  manifestCached: boolean;
  version?: string;
  deployedVersion?: string;
  stale?: boolean;
  activeCacheName?: string;
  manifestFiles: number;
  cachedFiles: number;
  totalBytes: number;
  complete: boolean;
  missingPaths: string[];
}

export interface CacheJupyterShellResult {
  version: string;
  cacheName: string;
  cachedFiles: number;
  totalBytes: number;
}

export interface LocalAiRuntimeCacheAudit {
  complete: boolean;
  cachedFiles: number;
  requiredFiles: number;
  totalBytes: number;
  activeCacheName?: string;
  missingFiles: string[];
}

export function isSafeRelativeManifestPath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s !== raw) return false;
  if (s.startsWith("/") || s.includes("\\") || s.includes("\0") || s.includes("?") || s.includes("#")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return false;
  const parts = s.split("/");
  for (const p of parts) {
    if (!p || p === "." || p === "..") return false;
    let decoded = p;
    try {
      decoded = decodeURIComponent(p);
    } catch {
      return false;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return false;
    }
  }
  return true;
}

export async function sha256HexBuffer(buf: ArrayBuffer): Promise<string> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new Error("WebCrypto SHA-256 is unavailable to verify precache assets.");
  }
  const digest = await crypto.subtle.digest("SHA-256", buf);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function parseSignedPrecacheManifest(
  raw: unknown,
  opts: {
    label: string;
    sentinelPrefix: string;
    requiredFiles: readonly string[];
  },
): JupyterPrecacheManifest {
  const { label, sentinelPrefix, requiredFiles } = opts;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid ${label} precache manifest: expected JSON object.`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(`Unsupported ${label} precache manifest schemaVersion: ${String(obj.schemaVersion)}`);
  }
  if (typeof obj.version !== "string" || !obj.version.trim()) {
    throw new Error(`Invalid ${label} precache manifest: missing version.`);
  }
  if (!Array.isArray(obj.files) || obj.files.length === 0) {
    throw new Error(`Invalid ${label} precache manifest: files list is empty.`);
  }
  const files: JupyterPrecacheManifestFile[] = [];
  const seen = new Set<string>();
  const seenNormalizedUrls = new Set<string>();
  let computedTotal = 0;
  for (const item of obj.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Invalid ${label} precache manifest file entry.`);
    }
    const rec = item as Record<string, unknown>;
    if (!isSafeRelativeManifestPath(rec.path)) {
      throw new Error(`Unsafe ${label} precache manifest path: ${String(rec.path)}`);
    }
    const normalizedPathname = new URL(rec.path, `https://precache.local${sentinelPrefix}`).pathname;
    if (!normalizedPathname.startsWith(sentinelPrefix) || normalizedPathname === sentinelPrefix) {
      throw new Error(`Unsafe ${label} precache manifest path: ${rec.path}`);
    }
    if (seen.has(rec.path) || seenNormalizedUrls.has(normalizedPathname)) {
      throw new Error(`Duplicate ${label} precache manifest path: ${rec.path}`);
    }
    seen.add(rec.path);
    seenNormalizedUrls.add(normalizedPathname);
    if (typeof rec.bytes !== "number" || !Number.isInteger(rec.bytes) || rec.bytes < 0) {
      throw new Error(`Invalid byte length in ${label} precache manifest for ${rec.path}.`);
    }
    if (typeof rec.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(rec.sha256)) {
      throw new Error(`Missing or invalid sha256 digest in ${label} precache manifest for ${rec.path}.`);
    }
    const sha256 = rec.sha256.toLowerCase();
    computedTotal += rec.bytes;
    files.push({
      path: rec.path,
      bytes: rec.bytes,
      sha256,
    });
  }
  const missingBoot = requiredFiles.filter((p) => !seen.has(p));
  if (missingBoot.length > 0) {
    throw new Error(
      `Invalid ${label} precache manifest: missing required boot file(s): ${missingBoot.join(", ")}.`,
    );
  }
  const totalBytes =
    typeof obj.totalBytes === "number" && Number.isInteger(obj.totalBytes) && obj.totalBytes >= 0
      ? obj.totalBytes
      : computedTotal;
  return {
    schemaVersion: 1,
    version: obj.version.trim(),
    totalBytes,
    files,
  };
}

/** Validates a build-time `/jupyter/precache-manifest.json` payload. */
export function parseJupyterPrecacheManifest(raw: unknown): JupyterPrecacheManifest {
  return parseSignedPrecacheManifest(raw, {
    label: "JupyterLite",
    sentinelPrefix: "/_s1/_s2/jupyter/",
    requiredFiles: REQUIRED_JUPYTER_BOOT_FILES,
  });
}

/** Validates a build-time `/app-precache-manifest.json` payload for host app shells. */
export function parseHostPrecacheManifest(raw: unknown): JupyterPrecacheManifest {
  return parseSignedPrecacheManifest(raw, {
    label: "Host App Shell",
    sentinelPrefix: "/_s1/_s2/app/",
    requiredFiles: REQUIRED_HOST_BOOT_FILES,
  });
}
