export const ARCHIVE_RANGES_CACHE = "neurodesk-archive-ranges-v1";

/**
 * Deletes the opportunistic archive range cache. Because `ArchiveRanges` opens the
 * named cache dynamically on each operation instead of pinning a long-lived `Cache`
 * handle, every live reader across all tabs detaches immediately per CacheStorage spec.
 */
export async function clearArchiveRangeCache(): Promise<void> {
  try {
    if (typeof caches !== "undefined") {
      await caches.delete(ARCHIVE_RANGES_CACHE);
    }
  } catch {}
}

// Each URL identifies one immutable version of an archive. The browser may
// evict these opportunistic reads independently of explicitly saved images.
export class ArchiveRanges {
  private readonly base?: URL;

  constructor(source: string, version: string) {
    try {
      const origin = typeof location !== "undefined" && location?.origin && location.origin !== "null"
        ? location.origin
        : undefined;
      if (origin && typeof caches !== "undefined") {
        this.base = new URL("./.neurodesk-ranges/" + encodeURIComponent(source) + "/" + encodeURIComponent(version), origin);
      }
    } catch {}
  }

  private async openExisting(): Promise<Cache | undefined> {
    if (!this.base || typeof caches === "undefined") return undefined;
    try {
      if (!(await caches.has(ARCHIVE_RANGES_CACHE))) return undefined;
      return await caches.open(ARCHIVE_RANGES_CACHE);
    } catch {
      return undefined;
    }
  }

  private async openForWrite(): Promise<Cache | undefined> {
    if (!this.base || typeof caches === "undefined") return undefined;
    try {
      return await caches.open(ARCHIVE_RANGES_CACHE);
    } catch {
      return undefined;
    }
  }

  private key(offset: number) { return this.base ? this.base.href + "?offset=" + offset : ""; }

  async read(offset: number, size: number) {
    if (!this.base) return;
    try {
      const cache = await this.openExisting();
      if (!cache) return;
      const response = await cache.match(this.key(offset));
      if (!response) return;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length === size) return bytes;
    } catch { /* A cache miss can always be served by the mirror. */ }
  }

  async write(offset: number, data: Uint8Array<ArrayBuffer>) {
    if (!this.base) return;
    try {
      const cache = await this.openForWrite();
      if (!cache) return;
      await cache.put(this.key(offset), new Response(data));
    }
    catch { /* Continue serving the guest when the browser quota is full. */ }
  }

  async offsets(): Promise<number[]> {
    if (!this.base) return [];
    try {
      const cache = await this.openExisting();
      if (!cache) return [];
      const keys = await cache.keys(this.base.href, { ignoreSearch: true });
      return (keys ?? []).map(key => Number(new URL(key.url).searchParams.get("offset")));
    } catch { return []; }
  }

  async clear() {
    if (!this.base) return;
    const cache = await this.openExisting();
    if (!cache) return;
    for (const offset of await this.offsets()) await cache.delete(this.key(offset)).catch(() => {});
  }
}
