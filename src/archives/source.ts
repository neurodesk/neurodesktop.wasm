import { archiveHost, type Mirror } from "./mirrors.ts";

export const WINDOW = 4 * 1024 * 1024;
interface IndexedArchive { digest: string; size: number; blocks: string[] }
const archives = new Map<string, IndexedArchive>();
let indexUrl: URL;
let loading: Promise<void> | undefined;

// This optional file is published with the static images. No runtime API or signed URLs.
export function loadArchiveIndex(fetcher: typeof fetch = fetch): Promise<void> {
  const configured = import.meta.env?.VITE_SIMG_INDEX;
  if (!configured) return Promise.resolve();
  if (!loading) {
    const run = (async () => {
      const base = typeof document !== "undefined" && document.baseURI
        ? document.baseURI
        : (typeof location !== "undefined" ? location.href : undefined);
      indexUrl = base ? new URL(configured, base) : new URL(configured);
      const r = await fetcher(indexUrl, { credentials: "omit", signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error("Archive index unavailable.");
      const entries: Record<string, IndexedArchive> = await r.json();
      for (const [build, entry] of Object.entries(entries)) {
        if (!/^[a-z0-9][a-z0-9_.+-]+_\d{8}$/i.test(build) || !Number.isSafeInteger(entry.size) || entry.size < 128 ||
            !/^sha256:[a-f0-9]{64}$/.test(entry.digest) || !Array.isArray(entry.blocks) ||
            entry.blocks.length !== Math.ceil(entry.size / WINDOW) || !entry.blocks.every(d => /^[a-f0-9]{64}$/.test(d))) continue;
        archives.set(build, entry);
      }
    })();
    run.catch(() => {
      if (loading === run) loading = undefined;
    });
    loading = run;
  }
  return loading;
}

export function hasIndexedArchive(build: string) { return archives.has(build); }

export class ArchiveSource {
  readonly key: string;
  readonly manifest?: IndexedArchive;
  private readonly fetcher: typeof fetch;
  private alternate?: string;
  private resolved?: string;
  static urls(s: ArchiveSource): { resolved?: string; alternate?: string } {
    return { resolved: s.resolved, alternate: s.alternate };
  }
  constructor(build: string, mirror: Mirror, fetcher: typeof fetch = fetch) {
    this.fetcher = fetcher;
    const name = encodeURIComponent(build) + ".simg";
    if (mirror === "Indexed") {
      this.manifest = archives.get(build);
      if (!this.manifest) throw new Error("This build is unavailable on the static mirror.");
      this.key = new URL(name, indexUrl).href;
    } else {
      this.key = archiveHost + name;
      this.alternate = archiveHost + "temporary-builds-new/" + name;
    }
  }
  get resolvedUrl(): string | undefined {
    return this.resolved;
  }
  async fetch(range: string | undefined, signal: AbortSignal) {
    const init: RequestInit = { credentials: "omit", cache: "no-store", headers: range ? { Range: range } : {}, signal };
    let url = this.resolved ?? this.key;
    let response = await this.fetcher(url, init);
    // Some dated builds are published only under temporary-builds-new.
    if (!this.resolved && this.alternate && [403, 404].includes(response.status)) {
      await response.body?.cancel();
      url = this.alternate;
      response = await this.fetcher(url, init);
    }
    // Anchor provenance to the chosen candidate URL (`this.key` vs `this.alternate`) rather than
    // `response.url` so mirrors redirecting to expiring signed URLs remain resumable and readable.
    if (response.ok) this.resolved = url;
    return { response, manifest: this.manifest, resolvedUrl: url };
  }
}
