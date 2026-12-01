// Each URL identifies one immutable version of an archive. The browser may
// evict these opportunistic reads independently of explicitly saved images.
export class ArchiveRanges {
  private readonly cache: Promise<Cache | undefined>;
  private readonly base: URL;

  constructor(source: string, version: string) {
    this.base = new URL("./.neurodesk-ranges/" + encodeURIComponent(source) + "/" + encodeURIComponent(version), location.origin);
    try { this.cache = caches.open("neurodesk-archive-ranges-v1").catch(() => undefined); }
    catch { this.cache = Promise.resolve(undefined); }
  }

  private key(offset: number) { return this.base.href + "?offset=" + offset; }

  async read(offset: number, size: number) {
    try {
      const response = await (await this.cache)?.match(this.key(offset));
      if (!response) return;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length === size) return bytes;
    } catch { /* A cache miss can always be served by the mirror. */ }
  }

  async write(offset: number, data: Uint8Array<ArrayBuffer>) {
    try { await (await this.cache)?.put(this.key(offset), new Response(data)); }
    catch { /* Continue serving the guest when the browser quota is full. */ }
  }

  async offsets(): Promise<number[]> {
    try {
      const keys = await (await this.cache)?.keys(this.base.href, { ignoreSearch: true });
      return (keys ?? []).map(key => Number(new URL(key.url).searchParams.get("offset")));
    } catch { return []; }
  }

  async clear() {
    const cache = await this.cache;
    if (cache) for (const offset of await this.offsets()) await cache.delete(this.key(offset)).catch(() => {});
  }
}
