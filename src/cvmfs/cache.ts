import { openDB, type DBSchema, type IDBPDatabase } from "idb";

export type EntryCursor = [path: string, key: string];

export interface CachedEntry {
  key: string;
  path: string;
  bytes: number;
}

interface CacheSchema extends DBSchema {
  entries: { key: string; value: CachedEntry; indexes: { byPath: EntryCursor } };
  bodies: { key: string; value: Uint8Array<ArrayBuffer> };
}

/** Immutable, repository-scoped objects. The index and body commit together. */
export class DiskCache {
  private readonly db: IDBPDatabase<CacheSchema>;
  writeError = "";

  private constructor(db: IDBPDatabase<CacheSchema>) { this.db = db; }

  static async open(repository: string) {
    const db = await openDB<CacheSchema>(`neurodesktop-cvmfs:${repository}`, 2, {
      upgrade(db, version, _newVersion, tx) {
        const entries = version === 0 ? db.createObjectStore("entries", { keyPath: "key" }) : tx.objectStore("entries");
        if (version === 0) db.createObjectStore("bodies");
        entries.createIndex("byPath", ["path", "key"]);
      },
    });
    db.onversionchange = () => db.close();
    return new DiskCache(db);
  }

  read(key: string) { return this.db.get("bodies", key); }
  async page(prefix: string, after?: EntryCursor) {
    const tx = this.db.transaction("entries");
    const index = tx.store.index("byPath");
    const range = prefix ? IDBKeyRange.bound([prefix], [prefix + "\uffff", "\uffff"]) : undefined;
    const remaining = after ? (range ? IDBKeyRange.bound(after, range.upper, true) : IDBKeyRange.lowerBound(after, true)) : range;
    const [count, rows] = await Promise.all([index.count(range), index.getAll(remaining, 101)]);
    return { count, rows };
  }

  async write(key: string, path: string, body: Uint8Array<ArrayBuffer>) {
    const tx = this.db.transaction(["entries", "bodies"], "readwrite");
    await Promise.all([tx.objectStore("bodies").put(body, key),
      tx.objectStore("entries").put({ key, path, bytes: body.byteLength }), tx.done]);
    this.writeError = "";
  }

  async stats(): Promise<{ count: number; bytes: number }> {
    const tx = this.db.transaction("entries");
    let count = 0;
    let bytes = 0;
    for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
      count++;
      bytes += cursor.value.bytes ?? 0;
    }
    return { count, bytes };
  }

  async clear(): Promise<void> {
    const tx = this.db.transaction(["entries", "bodies"], "readwrite");
    await Promise.all([tx.objectStore("entries").clear(), tx.objectStore("bodies").clear(), tx.done]);
    this.writeError = "";
  }

  close(): void {
    this.db.close();
  }
}

export const PARALLEL_READS = 6;

/** Stop admitting work on error and wait for already-started operations. */
export async function parallel<T>(items: T[], work: (item: T) => Promise<void>, signal?: AbortSignal) {
  let next = 0;
  let failed = false;
  async function worker() {
    try {
      while (!failed && next < items.length) {
        signal?.throwIfAborted();
        await work(items[next++]);
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(PARALLEL_READS, items.length) }, worker));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  signal?.throwIfAborted();
}
