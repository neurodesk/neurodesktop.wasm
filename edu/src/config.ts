/** What the site's build (build_book.py) says about one interactive page. */
export interface PageConfig {
  /** The container whose Python runs the cells, as a tool name (newest arm64 build) or a build id. */
  host: string;
  /** The interpreter to use in that container, when python3 on its PATH is not the right one. */
  python?: string;
  data?: DataManifest;
  /** Cells that do not run here: sha256 of the trimmed source, why, and their saved outputs. */
  static?: { sha256: string; reason: string; outputs?: SavedOutput[] }[];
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

/** The route of the current page, such as "examples/workflows/pybids/". */
export function route(): string {
  let path = decodeURI(location.pathname);
  const base = decodeURI(siteBase.pathname);
  if (path.startsWith(base)) path = path.slice(base.length);
  path = path.replace(/^\/+/, "").replace(/index\.html$/, "");
  return path && !path.endsWith("/") ? `${path}/` : path;
}

export async function pageConfig(): Promise<PageConfig | undefined> {
  site ??= fetch(new URL("pages.json", bundle)).then((response) => {
    if (!response.ok) throw new Error(`Could not load the interactive page list (${response.status})`);
    return response.json() as Promise<SiteConfig>;
  });
  return (await site).pages[route()];
}

/** Resolves a manifest URL: absolute ones as they are, others against the site root. */
export function siteUrl(url: string): string {
  return new URL(url, siteBase).href;
}
