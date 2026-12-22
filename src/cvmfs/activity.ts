type ReceiveBytes = (count: number) => void;
type Download<T> = (receive?: ReceiveBytes) => Promise<T>;

const BUCKET_MS = 250;
const WINDOW_MS = 2000;

export class CvmfsActivity {
  readonly active = new Set<{ path: string }>();
  // In insertion order; several chunks can belong to the same file.
  readonly history = new Map<string, number>();
  requests = 0;
  historyVersion = 0;
  private readonly starts = new Map<number, number>();
  private readonly buckets = new Map<number, number>();

  private readonly changed: () => void;
  private readonly now: () => number;

  constructor(changed: () => void, now = () => performance.now()) {
    this.changed = changed;
    this.now = now;
  }

  rate(): number { return this.windowRate(this.buckets); }
  requestRate(): number { return this.windowRate(this.starts); }

  private windowRate(samples: Map<number, number>): number {
    const oldest = Math.floor(this.now() / BUCKET_MS) - WINDOW_MS / BUCKET_MS + 1;
    let bytes = 0;
    for (const [bucket, count] of samples) {
      if (bucket < oldest) samples.delete(bucket);
      else bytes += count;
    }
    return bytes * 1000 / WINDOW_MS;
  }

  private readonly external = new Map<number, { req: { path: string }; size: number }>();

  beginExternal(id: number, path: string): void {
    const req = { path };
    this.active.add(req);
    this.external.set(id, { req, size: 0 });
    this.requests++;
    const started = Math.floor(this.now() / BUCKET_MS);
    this.requestRate();
    this.starts.set(started, (this.starts.get(started) ?? 0) + 1);
    this.changed();
  }

  receiveExternal(id: number, count: number): void {
    const entry = this.external.get(id);
    if (!entry || count <= 0) return;
    entry.size += count;
    const bucket = Math.floor(this.now() / BUCKET_MS);
    if (!this.buckets.has(bucket)) this.rate();
    this.buckets.set(bucket, (this.buckets.get(bucket) ?? 0) + count);
    this.changed();
  }

  endExternal(id: number, path: string, totalBytes: number): void {
    const entry = this.external.get(id);
    if (entry) {
      this.active.delete(entry.req);
      this.external.delete(id);
      const sz = totalBytes > 0 ? totalBytes : entry.size;
      const total = (this.history.get(path) ?? 0) + sz;
      this.history.delete(path);
      this.history.set(path, total);
      if (this.history.size > 100) this.history.delete(this.history.keys().next().value!);
      this.historyVersion++;
      this.changed();
    }
  }

  async track<T>(path: string, download: Download<T>): Promise<T> {
    const request = { path };
    this.active.add(request);
    this.requests++;
    const started = Math.floor(this.now() / BUCKET_MS);
    this.requestRate();
    this.starts.set(started, (this.starts.get(started) ?? 0) + 1);
    this.changed();
    let size = 0;
    try {
      const result = await download(count => {
        size += count;
        const bucket = Math.floor(this.now() / BUCKET_MS);
        if (!this.buckets.has(bucket)) this.rate();
        this.buckets.set(bucket, (this.buckets.get(bucket) ?? 0) + count);
        this.changed();
      });
      const total = (this.history.get(path) ?? 0) + size;
      this.history.delete(path);
      this.history.set(path, total);
      if (this.history.size > 100) this.history.delete(this.history.keys().next().value!);
      this.historyVersion++;
      return result;
    } finally {
      this.active.delete(request);
      this.changed();
    }
  }
}

export function trackDownload<T>(activity: CvmfsActivity | undefined, path: string, download: Download<T>): Promise<T> {
  return activity ? activity.track(path, download) : download();
}
