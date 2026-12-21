/** One static cell entry: sha256 of the trimmed source, why, and its saved outputs. */
export interface StaticCell {
  sha256: string;
  reason: string;
  outputs?: SavedOutput[];
}

/** What the site's build (build_book.py) says about one interactive page. */
export interface PageConfig {
  /** The container whose Python runs the cells, as a tool name (newest arm64 build) or a build id. */
  host: string;
  /** The interpreter to use in that container, when python3 on its PATH is not the right one. */
  python?: string;
  data?: DataManifest;
  /** Cells that do not run here: sha256 of the trimmed source, why, and their saved outputs. */
  static?: StaticCell[];
  /** Relative path under _static/neurodesk/ to a per-page JSON file containing StaticCell[]. */
  staticFile?: string;
}

/** A notebook output as nbformat stores it. */
export interface SavedOutput {
  output_type: "stream" | "display_data" | "execute_result" | "error";
  name?: "stdout" | "stderr";
  text?: string | string[];
  data?: Record<string, string | string[] | object>;
  ename?: string;
  evalue?: string;
  traceback?: string[];
}

export interface DataManifest {
  /** Download URLs to replace, exactly or by prefix (a key ending in "/"). Relative targets are on this site. */
  urls?: Record<string, string>;
  /** DataLad datasets by the URL the notebook installs. */
  datalad?: Record<string, DataladSource>;
  /** Largest file `datalad get` fetches, in MB; larger ones stay as placeholders. */
  maxFileMB?: number;
}

export type DataladSource =
  | { openneuro: string }
  /** A JSON index ({ files: [{ path, size }] }) of a copy of the dataset, relative to this site. */
  | { index: string };

interface SiteConfig {
  pages: Record<string, PageConfig>;
}

/** The runtime bundle's folder (code-split chunks live below it). */
const bundle = new URL(/* @vite-ignore */ import.meta.url.replace(/(\/_static\/neurodesk\/).*$/, "$1"));

/** The site's root URL: the bundle is at _static/neurodesk/. */
export const siteBase = new URL("../../", bundle);

let site: Promise<SiteConfig> | undefined;
const staticCache = new Map<string, Promise<StaticCell[]>>();

/** The route of the current page, such as "examples/workflows/pybids/". */
export function route(): string {
  let path: string;
  try {
    path = decodeURI(location.pathname);
  } catch {
    path = location.pathname;
  }
  const base = decodeURI(siteBase.pathname);
  if (path.startsWith(base)) path = path.slice(base.length);
  path = path.replace(/^\/+/, "").replace(/index\.html$/, "");
  return path && !path.endsWith("/") ? `${path}/` : path;
}

function loadStaticCells(file: string): Promise<StaticCell[]> {
  let pending = staticCache.get(file);
  if (!pending) {
    pending = fetch(new URL(file, bundle)).then((response) => {
      if (!response.ok) throw new Error(`Could not load static outputs ${file} (${response.status})`);
      return response.json() as Promise<StaticCell[]>;
    });
    staticCache.set(file, pending);
    pending.catch(() => {
      if (staticCache.get(file) === pending) staticCache.delete(file);
    });
  }
  return pending;
}

export async function pageConfig(targetRoute?: string): Promise<PageConfig | undefined> {
  if (!site) {
    const pending = fetch(new URL("pages.json", bundle)).then((response) => {
      if (!response.ok) throw new Error(`Could not load the interactive page list (${response.status})`);
      return response.json() as Promise<SiteConfig>;
    });
    site = pending;
    pending.catch(() => {
      if (site === pending) site = undefined;
    });
  }
  const page = (await site).pages[targetRoute ?? route()];
  if (!page) return undefined;
  if (!page.static && page.staticFile) {
    return { ...page, static: await loadStaticCells(page.staticFile) };
  }
  return page;
}

/** Resolves a manifest URL: absolute ones as they are, others against the site root. */
export function siteUrl(url: string): string {
  return new URL(url, siteBase).href;
}
