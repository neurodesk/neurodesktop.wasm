import { archiveHosts, type Mirror } from "./mirrors.ts";

export const WINDOW = 4 * 1024 * 1024;
interface IndexedArchive { digest: string; size: number; blocks: string[] }
const archives = new Map<string, IndexedArchive>();
let indexUrl: URL;
let loading: Promise<void> | undefined;

// This optional file is published with the static images. No runtime API or signed URLs.
export function loadArchiveIndex(): Promise<void> {
  const configured = import.meta.env?.VITE_SIMG_INDEX;
  if (!configured) return Promise.resolve();
  return loading ??= (async () => {
    indexUrl = new URL(configured, document.baseURI);
    const r = await fetch(indexUrl, { credentials: "omit", signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error("Archive index unavailable.");
    const entries: Record<string, IndexedArchive> = await r.json();
    for (const [build, entry] of Object.entries(entries)) {
      if (!/^[a-z0-9][a-z0-9_.+-]+_\d{8}$/i.test(build) || !Number.isSafeInteger(entry.size) || entry.size < 128 ||
          !/^sha256:[a-f0-9]{64}$/.test(entry.digest) || !Array.isArray(entry.blocks) ||
          entry.blocks.length !== Math.ceil(entry.size / WINDOW) || !entry.blocks.every(d => /^[a-f0-9]{64}$/.test(d))) continue;
      archives.set(build, entry);
    }
  })();
}

export function hasIndexedArchive(build: string) { return archives.has(build); }

export class ArchiveSource {
  readonly key: string;
  readonly manifest?: IndexedArchive;
  private alternate?: string;
  private resolved?: string;
  constructor(build: string, mirror: Mirror) {
    const name = encodeURIComponent(build) + ".simg";
    if (mirror === "Indexed") {
      this.manifest = archives.get(build);
      if (!this.manifest) throw new Error("This build is unavailable on the static mirror.");
      this.key = new URL(name, indexUrl).href;
    } else {
      const preview = import.meta.env?.VITE_SIMG_PROXY;
      this.key = preview ? new URL(preview + mirror + "/" + name, location.origin).href : archiveHosts[mirror] + name;
      if (!preview) this.alternate = archiveHosts[mirror] + "temporary-builds-new/" + name;
    }
  }
  async fetch(range: string | undefined, signal: AbortSignal) {
    const init: RequestInit = { credentials: "omit", cache: "no-store", headers: range ? { Range: range } : {}, signal };
    let url = this.resolved ?? this.key;
    let response: Response | undefined;
    try { response = await fetch(url, init); }
    catch (error) {
      // A missing object's 403/404 can omit CORS headers even when the
      // existing object in temporary-builds-new is readable.
      if (!(error instanceof TypeError) || signal.aborted || this.resolved || !this.alternate) throw error;
    }
    if (!response || (!this.resolved && this.alternate && [403, 404].includes(response.status))) {
      await response?.body?.cancel();
      url = this.alternate!;
      response = await fetch(url, init);
    }
    if (response.ok) this.resolved = url;
    return { response, manifest: this.manifest };
  }
}
