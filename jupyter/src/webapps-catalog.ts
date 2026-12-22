import type { WebappEntry, WebappHardware } from "./webapps-data.ts";

export type { WebappEntry, WebappHardware };

export const WEBAPPS_ORIGIN = "https://webapps.neurodesk.org";
export const WEBAPPS_URL = `${WEBAPPS_ORIGIN}/`;
export const WEBAPPS_CATALOG_JSON_URL = `${WEBAPPS_ORIGIN}/catalog.json`;
export const WEBAPPS_CACHE_KEY = "neurodesk.webapps.catalog.v1";
export const WEBAPPS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_LIVE_WEBAPPS = 30;
export const MAX_CATALOG_HTML_BYTES = 1_000_000;

const APP_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const SLUG_PATH_RE = /^\/([a-z0-9][a-z0-9-]*)\/$/;

export const CATEGORY_LABELS: Record<string, string> = {
  segmentation: "Segmentation",
  registration: "Registration",
  "quantitative-mri": "Quantitative MRI",
  "lesion-mapping": "Lesion Mapping",
  "diffusion-imaging": "Diffusion Imaging",
  "functional-imaging": "Functional Imaging",
  "fetal-imaging": "Fetal Imaging",
  "quality-control": "Quality Control",
  conversion: "Conversion",
  preprocessing: "Preprocessing",
  privacy: "Privacy",
  reconstruction: "Reconstruction",
  spectroscopy: "Spectroscopy",
  surfaces: "Surfaces",
  visualization: "Visualization",
  pipelines: "Pipelines",
};

export function categoryLabel(slug: string): string {
  if (CATEGORY_LABELS[slug]) return CATEGORY_LABELS[slug];
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

export function hardwareLabel(hw: WebappHardware): string {
  switch (hw) {
    case "webgpu-required":
      return "Needs WebGPU";
    case "webgpu-optional":
      return "WebGPU optional";
    case "webgl-required":
      return "Needs WebGL";
    default:
      return "CPU / No GPU needed";
  }
}

/**
 * Strictly validates a webapp link, requiring exact `https://webapps.neurodesk.org/<slug>/`
 * with no credentials, custom port, query string, fragment, or multi-segment path.
 */
export function validateWebappUrl(rawHref: string, baseUrl: string = WEBAPPS_URL): string | null {
  if (typeof rawHref !== "string") return null;
  const trimmed = rawHref.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.origin !== WEBAPPS_ORIGIN) return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  if (parsed.search || parsed.hash) return null;
  if (!SLUG_PATH_RE.test(parsed.pathname)) return null;
  return parsed.href;
}

export interface RawParsedWebappCard {
  id: string;
  href: string;
  title: string;
  description: string;
  category?: string;
  tags?: string[];
  search?: string;
}

export type ParseWebappsResult =
  | { ok: true; apps: WebappEntry[] }
  | { ok: false; error: string };

function parseTagsToMeta(tags: readonly string[]): {
  inputs: string[];
  hardware?: WebappHardware;
  hasCli: boolean;
  remoteCompute: boolean;
} {
  const inputs = new Set<string>();
  let hardware: WebappHardware | undefined;
  let hasCli = false;
  let remoteCompute = false;

  const inputTokenMap: Record<string, string> = {
    dicom: "dicom",
    nifti: "nifti",
    gifti: "gifti",
    freesurfer: "freesurfer",
    itk: "itk",
    mesh: "mesh",
    mgz: "mgz",
    "mrs-raw": "mrs-raw",
    mrs: "mrs-raw",
    neuroflow: "neuroflow",
    "ome-zarr": "ome-zarr",
    zarr: "ome-zarr",
    tiff: "tiff",
  };

  for (const rawTag of tags) {
    const t = rawTag.trim();
    if (!t) continue;
    const low = t.toLowerCase();
    if (low === "needs webgpu" || low === "webgpu required") {
      hardware = "webgpu-required";
      continue;
    }
    if (low === "webgpu optional") {
      hardware = "webgpu-optional";
      continue;
    }
    if (low === "no gpu needed" || low === "cpu") {
      hardware = "cpu";
      continue;
    }
    if (low === "command line" || low === "cli") {
      hasCli = true;
      continue;
    }
    if (low.includes("compute server")) {
      remoteCompute = true;
      continue;
    }
    for (const part of low.split(/[,/·]+/)) {
      const token = part.trim();
      if (inputTokenMap[token]) {
        inputs.add(inputTokenMap[token]);
      }
    }
  }

  return { inputs: [...inputs], hardware, hasCli, remoteCompute };
}

/**
 * Pure normalization, URL validation, deduplication, and minimum-count check for
 * parsed webapp cards. Used both by `parseWebappsCatalogHtml` and unit tests.
 */
export function normalizeParsedWebappCards(
  rawCards: readonly RawParsedWebappCard[],
  bundledFallback: readonly WebappEntry[] = [],
  minApps: number = MIN_LIVE_WEBAPPS,
): ParseWebappsResult {
  const bundledById = new Map<string, WebappEntry>();
  for (const entry of bundledFallback) {
    bundledById.set(entry.id, entry);
  }

  const byId = new Map<string, WebappEntry>();

  for (const card of rawCards) {
    const id = typeof card.id === "string" ? card.id.trim().toLowerCase() : "";
    if (!APP_ID_RE.test(id)) continue;

    const url = validateWebappUrl(card.href);
    if (!url) continue;

    const title = typeof card.title === "string" ? card.title.trim() : "";
    const description = typeof card.description === "string" ? card.description.trim() : "";
    if (!title || !description) continue;

    const cat = typeof card.category === "string" ? card.category.trim().toLowerCase() : "";
    const tagMeta = parseTagsToMeta(card.tags ?? []);
    const existing = byId.get(id);

    if (existing) {
      if (cat && !existing.categories.includes(cat)) {
        existing.categories.push(cat);
      }
      for (const inp of tagMeta.inputs) {
        if (!existing.inputs.includes(inp)) existing.inputs.push(inp);
      }
      if (tagMeta.hasCli) existing.hasCli = true;
      if (tagMeta.remoteCompute) existing.remoteCompute = true;
      continue;
    }

    const base = bundledById.get(id);
    const categories: string[] = [];
    if (cat) categories.push(cat);
    if (base) {
      for (const c of base.categories) {
        if (!categories.includes(c)) categories.push(c);
      }
    }

    const inputs = tagMeta.inputs.length > 0 ? [...tagMeta.inputs] : [...(base?.inputs ?? [])];
    const keywords = [...(base?.keywords ?? [])];
    if (typeof card.search === "string" && card.search.trim()) {
      for (const tok of card.search.trim().split(/\s+/)) {
        if (tok.length >= 2 && !keywords.includes(tok)) keywords.push(tok);
      }
    }

    const entry: WebappEntry = {
      id,
      title,
      description,
      url,
      categories,
      inputs,
      modalities: [...(base?.modalities ?? [])],
      anatomy: [...(base?.anatomy ?? [])],
      hardware: tagMeta.hardware ?? base?.hardware ?? "cpu",
      remoteCompute: tagMeta.remoteCompute || Boolean(base?.remoteCompute),
      hasCli: tagMeta.hasCli || Boolean(base?.hasCli),
      keywords,
    };
    if (base?.handoff) entry.handoff = base.handoff;

    byId.set(id, entry);
  }

  const apps = [...byId.values()].sort((a, b) =>
    a.title.localeCompare(b.title, "en", { sensitivity: "base" }),
  );

  if (apps.length < minApps) {
    return {
      ok: false,
      error: `Live catalog returned only ${apps.length} valid Neurodesk webapps (expected at least ${minApps}).`,
    };
  }

  return { ok: true, apps };
}

/**
 * Safely parses `https://webapps.neurodesk.org/` HTML via `DOMParser` (zero `innerHTML`,
 * zero script execution). Ignores `#elsewhere-apps` JSON and enforces strict same-host
 * `https://webapps.neurodesk.org/<slug>/` links.
 */
export function parseWebappsCatalogHtml(
  html: string,
  bundledFallback: readonly WebappEntry[] = [],
): ParseWebappsResult {
  if (typeof html !== "string" || !html.trim()) {
    return { ok: false, error: "Catalog HTML was empty." };
  }
  if (html.length > MAX_CATALOG_HTML_BYTES) {
    return {
      ok: false,
      error: `Catalog HTML exceeded ${MAX_CATALOG_HTML_BYTES} byte limit.`,
    };
  }
  if (typeof DOMParser === "undefined") {
    return { ok: false, error: "DOMParser is unavailable in this environment." };
  }

  const doc = new DOMParser().parseFromString(html, "text/html");
  const anchors = doc.querySelectorAll("a[data-app-card][data-app-id]");
  const rawCards: RawParsedWebappCard[] = [];

  for (const anchor of Array.from(anchors)) {
    const id = anchor.getAttribute("data-app-id") ?? "";
    const href = anchor.getAttribute("href") ?? "";
    const category =
      anchor.getAttribute("data-category") ??
      anchor.closest("[data-category-section]")?.getAttribute("data-category-section") ??
      "";
    const title = anchor.querySelector("h3")?.textContent?.trim() ?? "";
    const description = anchor.querySelector("p")?.textContent?.trim() ?? "";
    const tags = Array.from(anchor.querySelectorAll(".app-card__tags li"))
      .map((li) => li.textContent?.trim() ?? "")
      .filter(Boolean);
    const search = anchor.getAttribute("data-search") ?? "";
    rawCards.push({ id, href, title, description, category, tags, search });
  }

  return normalizeParsedWebappCards(rawCards, bundledFallback);
}

const VALID_HARDWARE_VALUES = new Set<WebappHardware>([
  "cpu",
  "webgl-required",
  "webgpu-optional",
  "webgpu-required",
]);

function cleanUniqueStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Parses and validates the versioned machine-readable `/catalog.json` emitted by
 * `webapps.neurodesk.org`. Enforces schemaVersion === 1, strict same-origin
 * `https://webapps.neurodesk.org/<slug>/` links, deduplication, and atomic minimum count.
 */
export function parseWebappsCatalogJson(
  rawText: string,
  bundledFallback: readonly WebappEntry[] = [],
  minApps: number = MIN_LIVE_WEBAPPS,
): ParseWebappsResult {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { ok: false, error: "Catalog JSON was empty." };
  }
  if (rawText.length > MAX_CATALOG_HTML_BYTES) {
    return {
      ok: false,
      error: `Catalog JSON exceeded ${MAX_CATALOG_HTML_BYTES} byte limit.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "Catalog JSON was malformed." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Catalog JSON root must be an object." };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    return { ok: false, error: `Unsupported catalog JSON schemaVersion: ${String(obj.schemaVersion)}.` };
  }
  if (!Array.isArray(obj.apps)) {
    return { ok: false, error: "Catalog JSON is missing an `apps` array." };
  }

  const bundledById = new Map<string, WebappEntry>();
  for (const entry of bundledFallback) bundledById.set(entry.id, entry);

  const byId = new Map<string, WebappEntry>();
  for (const item of obj.apps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.trim().toLowerCase() : "";
    if (!APP_ID_RE.test(id) || byId.has(id)) continue;

    const url = typeof r.url === "string" ? validateWebappUrl(r.url) : null;
    if (!url) continue;

    const title = typeof r.title === "string" ? r.title.trim() : "";
    const description = typeof r.description === "string" ? r.description.trim() : "";
    if (!title || !description) continue;

    const base = bundledById.get(id);
    const hwCandidate = typeof r.hardware === "string" ? (r.hardware as WebappHardware) : undefined;
    const hardware: WebappHardware =
      hwCandidate && VALID_HARDWARE_VALUES.has(hwCandidate) ? hwCandidate : (base?.hardware ?? "cpu");

    const entry: WebappEntry = {
      id,
      title,
      description,
      url,
      categories: cleanUniqueStrings(r.categories),
      inputs: cleanUniqueStrings(r.inputs),
      modalities: cleanUniqueStrings(r.modalities),
      anatomy: cleanUniqueStrings(r.anatomy),
      hardware,
      remoteCompute: r.remoteCompute === true,
      hasCli: r.hasCli === true,
      keywords: cleanUniqueStrings(r.keywords),
    };
    if (typeof r.handoff === "string" && r.handoff.trim()) {
      entry.handoff = r.handoff.trim();
    } else if (base?.handoff) {
      entry.handoff = base.handoff;
    }
    byId.set(id, entry);
  }

  const apps = [...byId.values()].sort((a, b) =>
    a.title.localeCompare(b.title, "en", { sensitivity: "base" }),
  );
  if (apps.length < minApps) {
    return {
      ok: false,
      error: `Live catalog JSON returned only ${apps.length} valid Neurodesk webapps (expected at least ${minApps}).`,
    };
  }
  return { ok: true, apps };
}

export interface WebappsCatalogState {
  apps: readonly WebappEntry[];
  source: "bundled" | "cached" | "live";
  updatedAt?: number;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}

function isValidCachedEntry(raw: unknown): raw is WebappEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !APP_ID_RE.test(r.id)) return false;
  if (typeof r.title !== "string" || !r.title.trim()) return false;
  if (typeof r.description !== "string" || !r.description.trim()) return false;
  if (typeof r.url !== "string" || !validateWebappUrl(r.url)) return false;
  if (
    r.hardware !== "cpu"
    && r.hardware !== "webgl-required"
    && r.hardware !== "webgpu-optional"
    && r.hardware !== "webgpu-required"
  ) {
    return false;
  }
  if (
    !isStringArray(r.categories)
    || !isStringArray(r.inputs)
    || !isStringArray(r.modalities)
    || !isStringArray(r.anatomy)
    || !isStringArray(r.keywords)
  ) {
    return false;
  }
  return true;
}

async function readBoundedTextResponse(
  res: Response,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const contentLength = Number(res.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_CATALOG_HTML_BYTES) {
    return {
      ok: false,
      error: "Catalog response exceeded size limit. Using bundled catalog.",
    };
  }

  try {
    if (res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      const parts: string[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > MAX_CATALOG_HTML_BYTES) {
              await reader.cancel().catch(() => {});
              return {
                ok: false,
                error: "Catalog response exceeded size limit. Using bundled catalog.",
              };
            }
            parts.push(decoder.decode(value, { stream: true }));
          }
        }
        parts.push(decoder.decode());
        return { ok: true, text: parts.join("") };
      } finally {
        reader.releaseLock();
      }
    }
    const text = await res.text();
    if (new TextEncoder().encode(text).byteLength > MAX_CATALOG_HTML_BYTES) {
      return {
        ok: false,
        error: "Catalog response exceeded size limit. Using bundled catalog.",
      };
    }
    return { ok: true, text };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read catalog response (${err instanceof Error ? err.message : String(err)}).`,
    };
  }
}

export function loadInitialWebappsCatalog(bundledApps: readonly WebappEntry[]): WebappsCatalogState {
  try {
    const raw = localStorage.getItem(WEBAPPS_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { fetchedAt?: unknown; apps?: unknown };
      if (
        typeof parsed.fetchedAt === "number" &&
        Date.now() - parsed.fetchedAt < WEBAPPS_CACHE_TTL_MS &&
        Array.isArray(parsed.apps) &&
        parsed.apps.length >= MIN_LIVE_WEBAPPS &&
        parsed.apps.every(isValidCachedEntry)
      ) {
        return { apps: parsed.apps, source: "cached", updatedAt: parsed.fetchedAt };
      }
    }
  } catch {
    // Ignore storage quota / parse errors and fall back to bundled snapshot.
  }
  return { apps: bundledApps, source: "bundled" };
}

export async function refreshLiveWebappsCatalog(
  bundledApps: readonly WebappEntry[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; state: WebappsCatalogState } | { ok: false; error: string }> {
  const fetchOpts = (): RequestInit => ({
    method: "GET",
    mode: "cors",
    credentials: "omit",
    cache: "no-cache",
    signal: AbortSignal.timeout(10_000),
  });

  let parsed: ParseWebappsResult | null = null;
  let tryHtmlFallback = false;

  try {
    const jsonRes = await fetchImpl(WEBAPPS_CATALOG_JSON_URL, fetchOpts());
    if (jsonRes.ok) {
      const body = await readBoundedTextResponse(jsonRes);
      if (!body.ok) return body;
      const contentType = (jsonRes.headers.get("content-type") ?? "").toLowerCase();
      const trimmed = body.text.trimStart();
      if (contentType.includes("text/html") || trimmed.startsWith("<")) {
        const htmlParsed = parseWebappsCatalogHtml(body.text, bundledApps);
        if (htmlParsed.ok) parsed = htmlParsed;
        else tryHtmlFallback = true;
      } else {
        const jsonParsed = parseWebappsCatalogJson(body.text, bundledApps);
        if (jsonParsed.ok) parsed = jsonParsed;
        else tryHtmlFallback = true;
      }
    } else if (jsonRes.status === 404) {
      tryHtmlFallback = true;
    } else {
      return {
        ok: false,
        error: `webapps.neurodesk.org returned HTTP ${jsonRes.status}. Using bundled catalog.`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      error: `Could not reach webapps.neurodesk.org (${err instanceof Error ? err.message : String(err)}). Using bundled catalog.`,
    };
  }

  if (tryHtmlFallback) {
    let res: Response;
    try {
      res = await fetchImpl(WEBAPPS_URL, fetchOpts());
    } catch (err) {
      return {
        ok: false,
        error: `Could not reach webapps.neurodesk.org (${err instanceof Error ? err.message : String(err)}). Using bundled catalog.`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        error: `webapps.neurodesk.org returned HTTP ${res.status}. Using bundled catalog.`,
      };
    }
    const body = await readBoundedTextResponse(res);
    if (!body.ok) return body;
    parsed = parseWebappsCatalogHtml(body.text, bundledApps);
  }

  if (!parsed || !parsed.ok) {
    return { ok: false, error: `${parsed?.error ?? "Invalid catalog response."} Using bundled catalog.` };
  }

  const fetchedAt = Date.now();
  try {
    localStorage.setItem(
      WEBAPPS_CACHE_KEY,
      JSON.stringify({ fetchedAt, apps: parsed.apps }),
    );
  } catch {
    // Non-fatal if localStorage is full or unavailable.
  }

  return {
    ok: true,
    state: { apps: parsed.apps, source: "live", updatedAt: fetchedAt },
  };
}

export interface WebappFilterOptions {
  query?: string;
  category?: string;
  inputFormat?: "" | "nifti" | "dicom" | "surface" | "no-webgpu";
}

export function filterWebapps(
  apps: readonly WebappEntry[],
  opts: WebappFilterOptions,
): WebappEntry[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const cat = (opts.category ?? "").trim().toLowerCase();
  const fmt = opts.inputFormat ?? "";

  return apps.filter((app) => {
    if (cat && !app.categories.includes(cat)) return false;

    if (fmt === "nifti" && !app.inputs.includes("nifti")) return false;
    if (fmt === "dicom" && !app.inputs.includes("dicom")) return false;
    if (
      fmt === "surface" &&
      !app.inputs.some((i) => i === "gifti" || i === "mesh" || i === "freesurfer") &&
      !app.categories.includes("surfaces")
    ) {
      return false;
    }
    if (fmt === "no-webgpu" && app.hardware === "webgpu-required") return false;

    if (terms.length > 0) {
      const haystack = [
        app.id,
        app.title,
        app.description,
        app.url,
        ...app.categories,
        ...app.inputs,
        ...app.modalities,
        ...app.anatomy,
        ...app.keywords,
      ]
        .join(" ")
        .toLowerCase();
      for (const term of terms) {
        if (!haystack.includes(term)) return false;
      }
    }
    return true;
  });
}

export type FileCompatibilityKind = "nifti" | "dicom" | "surface" | "mgz" | "microscopy" | "dir" | "other";

export interface CompatibleWebappsResult {
  kind: FileCompatibilityKind;
  formatLabel: string;
  apps: WebappEntry[];
  note: string;
}

const PREFERRED_ORDER: Record<string, string[]> = {
  nifti: [
    "brainchop",
    "synthseg",
    "ants",
    "spinalcordtoolbox",
    "vesselboost",
    "deface",
    "niimath",
    "browserqc",
    "hd-bet",
    "mri-synthstrip",
  ],
  dicom: ["dcm2niix", "dicompare", "qsmbly", "brainchop", "spinalcordtoolbox"],
};

function sortWithPreference(apps: WebappEntry[], kind: string): WebappEntry[] {
  const prefs = PREFERRED_ORDER[kind] ?? [];
  if (!prefs.length) return apps;
  const rank = new Map<string, number>();
  prefs.forEach((id, idx) => rank.set(id, idx));
  return [...apps].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.title.localeCompare(b.title, "en", { sensitivity: "base" });
  });
}

/**
 * Matches a workspace file or directory path against compatible Neurodesk webapps.
 */
export function compatibleWebappsForPath(
  path: string,
  isDir: boolean,
  apps: readonly WebappEntry[],
): CompatibleWebappsResult {
  const lower = path.toLowerCase();
  const handoffEligible = apps.filter((a) => a.handoff !== "none");

  if (isDir) {
    if (lower.endsWith(".zarr")) {
      return {
        kind: "microscopy",
        formatLabel: "OME-Zarr",
        apps: apps.filter((a) => a.inputs.includes("ome-zarr")),
        note: "Select this OME-Zarr folder directly from your computer once the webapp opens.",
      };
    }
    return {
      kind: "dir",
      formatLabel: "Folder / DICOM",
      apps: sortWithPreference(
        handoffEligible.filter((a) => a.inputs.includes("dicom")),
        "dicom",
      ),
      note: "DICOM studies are multi-file folders. Open a webapp below and pick your local DICOM folder directly (or convert to NIfTI in Neurodesk first via Convert DICOM Folder).",
    };
  }

  if (lower.endsWith(".nii") || lower.endsWith(".nii.gz")) {
    return {
      kind: "nifti",
      formatLabel: "NIfTI volume",
      apps: sortWithPreference(
        handoffEligible.filter((a) => a.inputs.includes("nifti")),
        "nifti",
      ),
      note: "Single-file NIfTI volumes work directly in every browser webapp below.",
    };
  }

  if (lower.endsWith(".dcm") || lower.endsWith(".ima") || lower.endsWith(".dicom")) {
    return {
      kind: "dicom",
      formatLabel: "DICOM file",
      apps: sortWithPreference(
        handoffEligible.filter((a) => a.inputs.includes("dicom")),
        "dicom",
      ),
      note: "Most DICOM studies consist of a full folder of slices. Open a webapp below and select your DICOM folder (or convert the study to NIfTI in Neurodesk first).",
    };
  }

  if (
    lower.endsWith(".gii") ||
    lower.endsWith(".mz3") ||
    lower.endsWith(".vtk") ||
    lower.endsWith(".stl") ||
    lower.endsWith(".ply") ||
    lower.endsWith(".obj") ||
    /\.(pial|white|inflated|sphere|smoothwm)$/.test(lower)
  ) {
    return {
      kind: "surface",
      formatLabel: "Surface / Mesh",
      apps: handoffEligible.filter(
        (a) =>
          a.inputs.includes("gifti") ||
          a.inputs.includes("mesh") ||
          a.inputs.includes("freesurfer") ||
          a.categories.includes("surfaces"),
      ),
      note: "Surface and mesh files can be loaded directly once saved locally.",
    };
  }

  if (lower.endsWith(".mgz") || lower.endsWith(".mgh")) {
    return {
      kind: "mgz",
      formatLabel: "FreeSurfer volume",
      apps: handoffEligible.filter(
        (a) => a.inputs.includes("mgz") || a.inputs.includes("freesurfer") || a.inputs.includes("nifti"),
      ),
      note: "FreeSurfer MGZ/MGH volumes are supported by the apps below.",
    };
  }

  if (lower.endsWith(".tif") || lower.endsWith(".tiff")) {
    return {
      kind: "microscopy",
      formatLabel: "TIFF image",
      apps: handoffEligible.filter((a) => a.inputs.includes("tiff")),
      note: "TIFF microscopy images are supported by the apps below.",
    };
  }

  return {
    kind: "other",
    formatLabel: "File",
    apps: [...apps],
    note: "Choose any Neurodesk browser webapp below and load the local file once the webapp opens.",
  };
}
