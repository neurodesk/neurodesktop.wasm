import type { Workspace } from "../app/files.ts";

export const MAX_CONNECTOR_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_S3_PAGES = 5;
const MAX_S3_FILES = 500;
const REQUEST_TIMEOUT_MS = 25_000;

export interface ConnectorProgress {
  loaded: number;
  total: number;
}

export interface PublicS3FileEntry {
  key: string;
  relPath: string;
  size: number;
  lastModified?: string;
}

export interface PublicS3Listing {
  bucketUrl: string;
  bucketName: string;
  prefix: string;
  files: PublicS3FileEntry[];
  truncated: boolean;
}

export interface ZenodoRecordSummary {
  id: string;
  title: string;
  doi?: string;
  description: string;
  fileCount: number;
  totalBytes: number;
}

export interface ZenodoFileEntry {
  key: string;
  size: number;
  checksum?: string;
  downloadUrl: string;
}

export interface ZenodoRecordListing {
  id: string;
  title: string;
  doi?: string;
  files: ZenodoFileEntry[];
}

export interface PublicS3Preset {
  label: string;
  bucketUrl: string;
  prefix: string;
}

export const CURATED_S3_PRESETS: PublicS3Preset[] = [
  {
    label: "OpenNeuro ds000001 (S3)",
    bucketUrl: "https://s3.amazonaws.com/openneuro.org",
    prefix: "ds000001/",
  },
  {
    label: "FCP-INDI ABIDE Phenotypic (S3)",
    bucketUrl: "https://fcp-indi.s3.amazonaws.com",
    prefix: "data/Projects/ABIDE_Initiative/",
  },
];

function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripHtmlToPlainText(raw: string): string {
  return decodeXml(raw.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

export function safeRelativeWorkspacePath(raw: string): string | undefined {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.includes("\\")) return undefined;
  const clean: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return undefined;
    for (let i = 0; i < part.length; i++) {
      if (part.charCodeAt(i) < 0x20) return undefined;
    }
    clean.push(part);
  }
  return clean.length ? clean.join("/") : undefined;
}

/**
 * Validates and URL-encodes a remote S3 key so `.` and `..` path segments cannot escape
 * the target dataset or bucket prefix (since `encodeURIComponent("..")` returns `".."`).
 */
export function encodeValidatedS3Key(rawKey: string): string {
  if (!rawKey || rawKey.includes("\0") || rawKey.startsWith("/") || rawKey.includes("\\")) {
    throw new Error(`Invalid S3 object key: ${rawKey}`);
  }
  const parts = rawKey.split("/");
  const encoded: string[] = [];
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Invalid S3 object key segment in "${rawKey}".`);
    }
    encoded.push(encodeURIComponent(part));
  }
  return encoded.join("/");
}

function isAllowedHost(hostname: string, allowedHosts: string[]): boolean {
  const lower = hostname.toLowerCase();
  return allowedHosts.some((rule) => {
    const r = rule.toLowerCase();
    if (r.startsWith("*.")) {
      const suffix = r.slice(1); // ".example.org"
      return lower.endsWith(suffix) && lower.length > suffix.length;
    }
    return lower === r;
  });
}

function assertHttpsUrl(rawUrl: string, allowedHosts?: string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Only HTTPS URLs are allowed (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  if (/^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|\[::1\]|0\.)/i.test(parsed.hostname)) {
    throw new Error(`Disallowed local/private host: ${parsed.hostname}`);
  }
  if (allowedHosts && !isAllowedHost(parsed.hostname, allowedHosts)) {
    throw new Error(`Disallowed remote host "${parsed.hostname}".`);
  }
  return parsed;
}

/**
 * Normalizes a public S3 bucket input (`https://bucket.s3.amazonaws.com[/prefix]`,
 * `https://s3.amazonaws.com/bucket[/prefix]`, or `s3://bucket[/prefix]`) into a
 * validated HTTPS endpoint and clean prefix.
 */
export function normalizePublicS3Target(
  rawBucket: string,
  rawPrefix = "",
): { endpointUrl: string; bucketName: string; prefix: string; host: string } {
  let input = rawBucket.trim();
  if (!input) throw new Error("Enter a public HTTPS S3 bucket URL (e.g. https://s3.amazonaws.com/openneuro.org).");
  if (/^s3:\/\//i.test(input)) {
    const rest = input.slice(5).replace(/^\/+/, "");
    const slash = rest.indexOf("/");
    const bucket = slash < 0 ? rest : rest.slice(0, slash);
    const tail = slash < 0 ? "" : rest.slice(slash + 1);
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i.test(bucket)) {
      throw new Error(`Invalid S3 bucket name "${bucket}".`);
    }
    input = `https://${bucket}.s3.amazonaws.com${tail ? `/${tail}` : ""}`;
  }
  const url = assertHttpsUrl(input);
  if (url.search || url.hash) {
    throw new Error("S3 bucket URL must not include query parameters or hash fragments.");
  }

  const segs = url.pathname.split("/").filter(Boolean);
  let endpointUrl = `${url.origin}`;
  let bucketName = url.hostname.split(".")[0] || "s3-bucket";
  let inlinePrefix = "";

  if (/^s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/i.test(url.hostname)) {
    if (!segs.length) throw new Error("Path-style S3 URL must include a bucket name (e.g. https://s3.amazonaws.com/openneuro.org).");
    bucketName = segs[0];
    endpointUrl = `${url.origin}/${encodeURIComponent(bucketName)}`;
    inlinePrefix = segs.slice(1).join("/");
  } else {
    inlinePrefix = segs.join("/");
  }

  const cleanBucketName = bucketName.replace(/[^A-Za-z0-9._-]+/g, "_") || "s3-bucket";
  const combinedPrefix = [inlinePrefix, rawPrefix.trim().replace(/^\/+/, "")]
    .filter(Boolean)
    .join("/");

  return {
    endpointUrl,
    bucketName: cleanBucketName,
    prefix: combinedPrefix,
    host: url.hostname,
  };
}

/**
 * Streams a remote HTTPS file into `/data/<destRelPath>` with strict host validation,
 * `credentials: "omit"`, bounded received-byte enforcement, cancellation via `AbortSignal`,
 * progress updates, and mounted-host-folder protection.
 */
export async function streamDownloadToWorkspace(
  workspace: Workspace,
  rawUrl: string,
  destRelPath: string,
  options: {
    allowedHosts?: string[];
    maxBytes?: number;
    idleTimeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: (progress: ConnectorProgress) => void;
    /** Unthrottled per-chunk byte charge invoked BEFORE buffering a chunk; throw to abort cleanly. */
    onChunk?: (chunkBytes: number) => void;
    fetcher?: typeof fetch;
  } = {},
): Promise<string> {
  const safeDest = safeRelativeWorkspacePath(destRelPath);
  if (!safeDest) throw new Error(`Invalid destination path: ${destRelPath}`);
  const topDir = safeDest.split("/")[0];
  if (workspace.folders.has(topDir)) {
    throw new Error(`Refusing to write remote download into mounted host folder "/data/${topDir}".`);
  }

  const targetUrl = assertHttpsUrl(rawUrl, options.allowedHosts);
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const maxBytes = options.maxBytes ?? MAX_CONNECTOR_DOWNLOAD_BYTES;
  const idleTimeoutMs = options.idleTimeoutMs ?? REQUEST_TIMEOUT_MS;

  // Use a per-download AbortController with a rolling idle timer (reset on headers and on every
  // received chunk) so large/slow valid downloads are never cut off at 25s while stalled servers fail cleanly.
  const dlCtl = new AbortController();
  let timedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const armIdleTimer = () => {
    clearIdleTimer();
    if (idleTimeoutMs > 0 && Number.isFinite(idleTimeoutMs)) {
      idleTimer = setTimeout(() => {
        timedOut = true;
        dlCtl.abort();
      }, idleTimeoutMs);
    }
  };
  const onCallerAbort = () => dlCtl.abort();
  if (options.signal) {
    if (options.signal.aborted) throw new DOMException("Download cancelled.", "AbortError");
    options.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  let bytes: Uint8Array;
  try {
    armIdleTimer();
    let resp: Response;
    try {
      resp = await fetcher(targetUrl.href, {
        credentials: "omit",
        signal: dlCtl.signal,
      });
    } catch (err) {
      if (options.signal?.aborted) throw new DOMException("Download cancelled.", "AbortError");
      if (timedOut) {
        throw new Error(`Download timed out waiting for response from ${targetUrl.hostname}.`);
      }
      throw new Error(
        `Network or CORS error fetching ${targetUrl.hostname}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (resp.url) {
      assertHttpsUrl(resp.url, options.allowedHosts);
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      if (resp.status === 403) {
        throw new Error(`Access denied (HTTP 403) from ${targetUrl.hostname}. Only public buckets/records are supported.`);
      }
      throw new Error(`Download failed from ${targetUrl.hostname}: HTTP ${resp.status}`);
    }

    const contentLength = Number(resp.headers.get("content-length") ?? 0);
    const declaredTotal = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
    if (declaredTotal > maxBytes) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`File exceeds maximum allowed download size (${Math.round(maxBytes / (1024 * 1024))} MB).`);
    }

    if (resp.body) {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      let lastEmit = -Infinity;
      try {
        for (;;) {
          options.signal?.throwIfAborted();
          armIdleTimer();
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          received += value.byteLength;
          options.onChunk?.(value.byteLength);
          if (received > maxBytes) {
            throw new Error(`Download exceeded maximum size limit (${Math.round(maxBytes / (1024 * 1024))} MB).`);
          }
          chunks.push(value);
          const now = performance.now();
          if (now - lastEmit >= 120 || (declaredTotal > 0 && received >= declaredTotal)) {
            lastEmit = now;
            options.onProgress?.({ loaded: received, total: declaredTotal });
          }
        }
      } catch (err) {
        await reader.cancel().catch(() => {});
        if (options.signal?.aborted) throw new DOMException("Download cancelled.", "AbortError");
        if (timedOut) {
          throw new Error(`Download timed out while streaming from ${targetUrl.hostname}.`);
        }
        throw err;
      } finally {
        reader.releaseLock();
      }
      bytes = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      options.onProgress?.({ loaded: received, total: declaredTotal || received });
    } else {
      armIdleTimer();
      let buf: Uint8Array;
      try {
        buf = new Uint8Array(await resp.arrayBuffer());
      } catch (err) {
        if (options.signal?.aborted) throw new DOMException("Download cancelled.", "AbortError");
        if (timedOut) {
          throw new Error(`Download timed out while reading from ${targetUrl.hostname}.`);
        }
        throw err;
      }
      options.onChunk?.(buf.byteLength);
      if (buf.byteLength > maxBytes) {
        throw new Error(`Download exceeded maximum size limit (${Math.round(maxBytes / (1024 * 1024))} MB).`);
      }
      bytes = buf;
      options.onProgress?.({ loaded: bytes.byteLength, total: bytes.byteLength });
    }
  } finally {
    clearIdleTimer();
    options.signal?.removeEventListener("abort", onCallerAbort);
  }

  options.signal?.throwIfAborted();
  // Re-check synchronously right before committing directly to in-memory `/data`
  // (zero `await` between check and write) so a host folder mounted mid-download
  // can never be overwritten by a remote connector.
  if (workspace.folders.has(topDir)) {
    throw new Error(`Refusing to write remote download into mounted host folder "/data/${topDir}".`);
  }
  workspace.memory.writeFile(`/${safeDest}`, bytes);
  return safeDest;
}

/**
 * Lists objects in a public CORS-enabled S3 bucket using bounded ListObjectsV2 XML pagination.
 */
export async function listPublicS3Bucket(
  rawBucketUrl: string,
  rawPrefix = "",
  options: { maxFiles?: number; maxPages?: number; fetcher?: typeof fetch } = {},
): Promise<PublicS3Listing> {
  const target = normalizePublicS3Target(rawBucketUrl, rawPrefix);
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const maxFiles = Math.min(options.maxFiles ?? MAX_S3_FILES, 2000);
  const maxPages = Math.min(options.maxPages ?? MAX_S3_PAGES, 10);

  const files: PublicS3FileEntry[] = [];
  let token = "";
  let pages = 0;
  let truncated = false;

  do {
    pages++;
    const params = new URLSearchParams({ "list-type": "2", "max-keys": String(Math.min(250, maxFiles)) });
    if (target.prefix) params.set("prefix", target.prefix);
    if (token) params.set("continuation-token", token);
    const url = `${target.endpointUrl}?${params}`;

    let resp: Response;
    try {
      resp = await fetcher(url, {
        credentials: "omit",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(
        `Could not reach S3 bucket (${target.host}). Check HTTPS URL, network connectivity, and bucket CORS policy (${err instanceof Error ? err.message : String(err)}).`,
      );
    }

    if (resp.status === 403) {
      throw new Error(`S3 bucket returned HTTP 403 (Access Denied). Only anonymous public buckets are supported.`);
    }
    if (!resp.ok) {
      throw new Error(`S3 listing failed with HTTP ${resp.status}.`);
    }

    const xml = await resp.text();
    for (const [, body] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = decodeXml(/<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1] ?? "");
      if (!key || key.endsWith("/")) continue;
      const size = Number(/<Size>(\d+)<\/Size>/.exec(body)?.[1] ?? 0);
      const lastModified = decodeXml(/<LastModified>([\s\S]*?)<\/LastModified>/.exec(body)?.[1] ?? "") || undefined;
      const rawRel = target.prefix && key.startsWith(target.prefix) ? key.slice(target.prefix.length) : key;
      const safeRel = safeRelativeWorkspacePath(rawRel) ?? safeRelativeWorkspacePath(key);
      if (!safeRel) continue;
      files.push({ key, relPath: safeRel, size: Number.isFinite(size) ? size : 0, lastModified });
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
    const isTrunc = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    token = isTrunc
      ? decodeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "")
      : "";
    if (token && pages >= maxPages) {
      truncated = true;
      break;
    }
  } while (token);

  return {
    bucketUrl: target.endpointUrl,
    bucketName: target.bucketName,
    prefix: target.prefix,
    files,
    truncated,
  };
}

/**
 * Resolves the exact validated `/data`-relative destination path for a public S3 object download
 * so busy-path tracking and file writes always target the identical path.
 */
export function resolvePublicS3DestPath(
  rawBucketUrl: string,
  key: string,
  destRelPath?: string,
): string {
  const target = normalizePublicS3Target(rawBucketUrl);
  if (!key || key.includes("\0") || key.startsWith("/")) {
    throw new Error(`Invalid S3 object key: ${key}`);
  }
  const safeKeyPath = safeRelativeWorkspacePath(key);
  if (!safeKeyPath) throw new Error(`Invalid S3 object path: ${key}`);
  const dest = destRelPath
    ? safeRelativeWorkspacePath(destRelPath)
    : safeRelativeWorkspacePath(`s3-${target.bucketName}/${safeKeyPath}`);
  if (!dest) throw new Error(`Invalid destination path for S3 file: ${destRelPath ?? key}`);
  return dest;
}

export async function downloadPublicS3File(
  workspace: Workspace,
  rawBucketUrl: string,
  key: string,
  destRelPath?: string,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: ConnectorProgress) => void;
    /** Unthrottled per-chunk byte charge invoked BEFORE buffering a chunk; throw to abort cleanly. */
    onChunk?: (chunkBytes: number) => void;
    fetcher?: typeof fetch;
  } = {},
): Promise<string> {
  const target = normalizePublicS3Target(rawBucketUrl);
  const dest = resolvePublicS3DestPath(rawBucketUrl, key, destRelPath);
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  const url = `${target.endpointUrl}/${encodedKey}`;

  return streamDownloadToWorkspace(workspace, url, dest, {
    allowedHosts: [target.host],
    signal: options.signal,
    onProgress: options.onProgress,
    fetcher: options.fetcher,
  });
}

/**
 * Searches public Zenodo records via `https://zenodo.org/api/records` (anonymous, CORS-enabled).
 */
export async function searchZenodoRecords(
  query: string,
  options: { fetcher?: typeof fetch } = {},
): Promise<ZenodoRecordSummary[]> {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const trimmed = query.trim();

  // Direct numeric Zenodo record ID lookup
  if (/^\d{4,12}$/.test(trimmed)) {
    const rec = await listZenodoRecordFiles(trimmed, options);
    return [
      {
        id: rec.id,
        title: rec.title,
        doi: rec.doi,
        description: `Zenodo record ${rec.id}`,
        fileCount: rec.files.length,
        totalBytes: rec.files.reduce((sum, f) => sum + f.size, 0),
      },
    ];
  }

  const q = trimmed || "neuroimaging BIDS NIfTI";
  const params = new URLSearchParams({ q, size: "15", sort: "bestmatch" });
  const url = `https://zenodo.org/api/records?${params}`;

  let resp: Response;
  try {
    resp = await fetcher(url, {
      credentials: "omit",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      `Could not reach Zenodo API (network/CORS error): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!resp.ok) {
    throw new Error(`Zenodo search returned HTTP ${resp.status}.`);
  }

  const json = await resp.json() as {
    hits?: {
      hits?: {
        id?: number | string;
        doi?: string;
        metadata?: { title?: string; description?: string };
        files?: { size?: number }[];
      }[];
    };
  };

  const results: ZenodoRecordSummary[] = [];
  for (const hit of json.hits?.hits ?? []) {
    const id = hit.id !== undefined ? String(hit.id) : "";
    if (!/^\d+$/.test(id)) continue;
    const files = Array.isArray(hit.files) ? hit.files : [];
    const totalBytes = files.reduce((sum, f) => sum + (typeof f.size === "number" ? f.size : 0), 0);
    results.push({
      id,
      title: (hit.metadata?.title ?? `Zenodo record ${id}`).trim(),
      doi: hit.doi,
      description: stripHtmlToPlainText(hit.metadata?.description ?? "").slice(0, 220),
      fileCount: files.length,
      totalBytes,
    });
  }
  return results;
}

export async function listZenodoRecordFiles(
  rawRecordId: string,
  options: { fetcher?: typeof fetch } = {},
): Promise<ZenodoRecordListing> {
  const id = rawRecordId.trim();
  if (!/^\d{1,12}$/.test(id)) {
    throw new Error(`Invalid Zenodo record ID "${rawRecordId}" (expected numeric ID).`);
  }
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const url = `https://zenodo.org/api/records/${id}`;
  let resp: Response;
  try {
    resp = await fetcher(url, {
      credentials: "omit",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      `Could not reach Zenodo record ${id}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!resp.ok) {
    throw new Error(`Zenodo record ${id} returned HTTP ${resp.status}.`);
  }

  const json = await resp.json() as {
    id?: number | string;
    doi?: string;
    metadata?: { title?: string };
    files?: { key?: string; size?: number; checksum?: string; links?: { self?: string; download?: string } }[];
  };

  const files: ZenodoFileEntry[] = [];
  for (const f of json.files ?? []) {
    const safeKey = safeRelativeWorkspacePath(f.key ?? "");
    if (!safeKey) continue;
    const rawLink = f.links?.self || f.links?.download || `https://zenodo.org/api/records/${id}/files/${encodeURIComponent(safeKey)}/content`;
    let validatedLink: string;
    try {
      validatedLink = assertHttpsUrl(rawLink, ["zenodo.org", "*.zenodo.org"]).href;
    } catch {
      continue;
    }
    files.push({
      key: safeKey,
      size: typeof f.size === "number" && Number.isFinite(f.size) ? f.size : 0,
      checksum: typeof f.checksum === "string" ? f.checksum : undefined,
      downloadUrl: validatedLink,
    });
  }

  return {
    id,
    title: (json.metadata?.title ?? `Zenodo record ${id}`).trim(),
    doi: json.doi,
    files,
  };
}

export async function downloadZenodoFile(
  workspace: Workspace,
  recordId: string,
  filename: string,
  downloadUrl: string,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: ConnectorProgress) => void;
    /** Unthrottled per-chunk byte charge invoked BEFORE buffering a chunk; throw to abort cleanly. */
    onChunk?: (chunkBytes: number) => void;
    fetcher?: typeof fetch;
  } = {},
): Promise<string> {
  const id = recordId.trim();
  if (!/^\d{1,12}$/.test(id)) throw new Error(`Invalid Zenodo record ID: ${recordId}`);
  const safeName = safeRelativeWorkspacePath(filename);
  if (!safeName) throw new Error(`Invalid Zenodo filename: ${filename}`);
  const dest = `zenodo-${id}/${safeName}`;
  return streamDownloadToWorkspace(workspace, downloadUrl, dest, {
    allowedHosts: ["zenodo.org", "*.zenodo.org"],
    signal: options.signal,
    onProgress: options.onProgress,
    fetcher: options.fetcher,
  });
}
