import type { IntensityScaling } from "./analysis.ts";
import { extractNiftiMetadata } from "./panels.ts";

export interface LayerSourceSpec {
  path?: string;
  url?: string;
  name?: string;
}

export interface LayerSourceIO {
  readFile: (path: string) => Promise<Uint8Array>;
  readBlob?: (path: string) => Promise<Blob>;
  statFile?: (path: string) => Promise<{ size: number }>;
}

export interface ResolvedLayerSource {
  url: string;
  name: string;
  blobUrl?: string;
  urlImgData?: string;
  scaling?: IntensityScaling;
  effectiveXformCode?: number;
  rawHeader348?: Uint8Array;
}

export interface LayerResolverOptions {
  useQFormNotSForm: () => boolean;
  onWarn?: (message: string) => void;
  largeFileWarnBytes?: number;
}

export interface LayerResolver {
  resolveLayer(layer: LayerSourceSpec): Promise<ResolvedLayerSource>;
  resolveLayersBatch(layers: LayerSourceSpec[]): Promise<ResolvedLayerSource[]>;
  revokeUrl(url: string): void;
  dispose(): void;
}

export const DEFAULT_LARGE_FILE_WARN_BYTES = 500 * 1024 * 1024;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

export function normalizeWorkspacePath(raw: string): string {
  let clean = raw.trim();
  if (clean.startsWith("Neurodesk:")) clean = clean.slice("Neurodesk:".length);
  if (clean.startsWith("/data/")) clean = clean.slice("/data/".length);
  else if (clean === "/data") clean = "";
  else if (clean.startsWith("/drive/")) clean = clean.slice("/drive/".length);
  else if (clean === "/drive") clean = "";
  else if (clean.startsWith("/")) {
    throw new Error(`Path "${raw}" is outside /data. Move or save the file in /data to open it in NiiVue.`);
  }
  const parts: string[] = [];
  for (const part of clean.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) throw new Error(`Path escapes workspace: ${raw}`);
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

export function validateRemoteUrl(raw: string): string {
  const base = typeof location !== "undefined" ? location.href : "https://localhost/";
  const parsed = new URL(raw, base);
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.href;
}

export function baseName(pathOrUrl: string): string {
  const clean = pathOrUrl.split("?")[0].split("#")[0];
  return clean.split("/").filter(Boolean).pop() ?? "volume.nii.gz";
}

export function isRemoteUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

export function isNiftiFilename(name: string): boolean {
  return /\.nii(\.gz)?$/i.test(name);
}

export function isNiftiHeaderFilename(name: string): boolean {
  return /\.(nii(\.gz)?|hdr)$/i.test(name);
}

export async function resolvePairedRemoteUrl(url: string): Promise<string | undefined> {
  let baseCompanion: string;
  let gzCompanion: string;
  try {
    const parsed = new URL(url);
    if (/\.hdr$/i.test(parsed.pathname)) {
      const isUpper = parsed.pathname.endsWith(".HDR");
      const stem = parsed.pathname.slice(0, -4);
      parsed.pathname = `${stem}${isUpper ? ".IMG" : ".img"}`;
      baseCompanion = parsed.href;
      parsed.pathname = `${stem}${isUpper ? ".IMG.gz" : ".img.gz"}`;
      gzCompanion = parsed.href;
    } else if (/\.head$/i.test(parsed.pathname)) {
      const isUpper = parsed.pathname.endsWith(".HEAD");
      const stem = parsed.pathname.slice(0, -5);
      parsed.pathname = `${stem}${isUpper ? ".BRIK" : ".brik"}`;
      baseCompanion = parsed.href;
      parsed.pathname = `${stem}${isUpper ? ".BRIK.gz" : ".brik.gz"}`;
      gzCompanion = parsed.href;
    } else {
      return undefined;
    }
  } catch {
    return undefined;
  }

  // Probe uncompressed companion; if 404, return the `.gz` companion with `.gz` inserted
  // on the pathname BEFORE `?query`/`#hash`.
  try {
    const headRes = await fetch(baseCompanion, { method: "HEAD" });
    if (headRes.status === 404) return gzCompanion;
    if (!headRes.ok) {
      const ctrl = new AbortController();
      try {
        const getRes = await fetch(baseCompanion, { signal: ctrl.signal });
        if (getRes.status === 404) return gzCompanion;
      } finally {
        ctrl.abort();
      }
    }
  } catch {}
  return baseCompanion;
}

/**
 * Resolves local workspace and remote NiiVue layer specs into object/remote URLs +
 * raw NIfTI header metadata, while owning and revoking all created Blob URLs.
 * Prefers `io.readBlob()` when available so multi-GB mounted host files do not
 * duplicate payloads into JS memory before NiiVue loads them.
 */
export function createLayerResolver(io: LayerSourceIO, options: LayerResolverOptions): LayerResolver {
  const activeUrls = new Set<string>();
  const warnThreshold = options.largeFileWarnBytes ?? DEFAULT_LARGE_FILE_WARN_BYTES;

  function revokeUrl(url: string): void {
    if (activeUrls.delete(url)) URL.revokeObjectURL(url);
  }

  async function resolveRemoteUrl(rawUrl: string, explicitName?: string): Promise<ResolvedLayerSource> {
    const url = validateRemoteUrl(rawUrl);
    const name = explicitName ?? baseName(url);
    const lower = name.toLowerCase();
    const urlImgData = await resolvePairedRemoteUrl(url);
    if (lower.endsWith(".hdr")) {
      let meta: { scaling?: IntensityScaling; effectiveXformCode?: number; rawHeader348?: Uint8Array } = {};
      try {
        const res = await fetch(url);
        if (res.ok) meta = await extractNiftiMetadata(new Uint8Array(await res.arrayBuffer()), options.useQFormNotSForm());
      } catch {}
      return { url, name, urlImgData, ...meta };
    }
    if (!isNiftiFilename(name)) {
      return { url, name, urlImgData };
    }
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} loading ${name}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > warnThreshold) {
      options.onWarn?.(`Large file (${Math.round(bytes.byteLength / (1024 * 1024))} MB) — loading in browser memory…`);
    }
    const meta = await extractNiftiMetadata(bytes, options.useQFormNotSForm());
    const blobUrl = URL.createObjectURL(new Blob([bytes]));
    activeUrls.add(blobUrl);
    return { url: blobUrl, name, blobUrl, ...meta };
  }

  async function resolveLayer(layer: LayerSourceSpec): Promise<ResolvedLayerSource> {
    const raw = layer.path ?? layer.url ?? "";
    if (!raw) throw new Error("Missing layer path or URL");
    if (layer.url && !layer.path && isRemoteUrl(layer.url)) {
      return resolveRemoteUrl(layer.url, layer.name);
    }
    if (isRemoteUrl(raw)) {
      return resolveRemoteUrl(raw, layer.name);
    }
    const wsPath = normalizeWorkspacePath(raw);
    const displayName = layer.name ?? baseName(wsPath);

    // Preflight size before reading so large files warn upfront.
    let warned = false;
    if (io.statFile) {
      try {
        const st = await io.statFile(wsPath);
        if (st.size > warnThreshold) {
          warned = true;
          options.onWarn?.(`Large file (${Math.round(st.size / (1024 * 1024))} MB) — loading in browser memory…`);
        }
      } catch {}
    }

    if (io.readBlob) {
      const blob = await io.readBlob(wsPath);
      if (!warned && blob.size > warnThreshold) {
        options.onWarn?.(`Large file (${Math.round(blob.size / (1024 * 1024))} MB) — loading in browser memory…`);
      }
      const meta = await extractNiftiMetadata(blob, options.useQFormNotSForm());
      const blobUrl = URL.createObjectURL(blob);
      activeUrls.add(blobUrl);
      return { url: blobUrl, name: displayName, blobUrl, ...meta };
    }

    const bytes = await io.readFile(wsPath);
    if (!warned && bytes.byteLength > warnThreshold) {
      options.onWarn?.(`Large file (${Math.round(bytes.byteLength / (1024 * 1024))} MB) — loading in browser memory…`);
    }
    const meta = await extractNiftiMetadata(bytes, options.useQFormNotSForm());
    const part: BlobPart = bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
    const blobUrl = URL.createObjectURL(new Blob([part]));
    activeUrls.add(blobUrl);
    return { url: blobUrl, name: displayName, blobUrl, ...meta };
  }

  async function resolveLayersBatch(layers: LayerSourceSpec[]): Promise<ResolvedLayerSource[]> {
    const settled = await Promise.allSettled(layers.map((layer) => resolveLayer(layer)));
    const firstRejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstRejected) {
      for (const item of settled) {
        if (item.status === "fulfilled" && item.value.blobUrl) revokeUrl(item.value.blobUrl);
      }
      throw firstRejected.reason;
    }
    return settled.map((r) => (r as PromiseFulfilledResult<ResolvedLayerSource>).value);
  }

  function dispose(): void {
    for (const url of activeUrls) URL.revokeObjectURL(url);
    activeUrls.clear();
  }

  return { resolveLayer, resolveLayersBatch, revokeUrl, dispose };
}
