/**
 * Raw IndexedDB persistence for File System Access API `FileSystemDirectoryHandle`
 * records (`neurodesk-local-mounts` / store `handles`).
 *
 * Intentionally avoids the `idb` wrapper so `jupyter.html` keeps zero IndexedDB
 * helper library weight in its static startup graph, serializes cross-tab and
 * same-process identity resolution via Web Locks + per-DB queues, keeps durable
 * records addressable even after per-record write failures (e.g. `DataCloneError`),
 * and propagates durable deletion failures instead of silently claiming success.
 */

const DB_NAME = "neurodesk-local-mounts";
const DB_VERSION = 1;
const STORE_NAME = "handles";
const CHANNEL_NAME = "neurodesk-local-mounts-v1";

export interface SavedMountRecord {
  id: string;
  /** Preferred `/data/<alias>` mount name from the last session. */
  alias: string;
  /** Original host folder display name. */
  label: string;
  handle: FileSystemDirectoryHandle;
  savedAt: number;
  lastMountedAt: number;
}

export interface UpsertMountHandleInput {
  alias: string;
  label: string;
  handle: FileSystemDirectoryHandle;
  existingId?: string;
}

export interface MountHandleStore {
  /** False when running on the in-memory fallback (handles will not survive reload). */
  readonly persistent: boolean;
  list(): Promise<SavedMountRecord[]>;
  get(id: string): Promise<SavedMountRecord | undefined>;
  upsert(input: UpsertMountHandleInput): Promise<SavedMountRecord>;
  remove(id: string): Promise<void>;
  onExternalChange(listener: () => void): () => void;
  close(): void;
}

function generateRecordId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `mnt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function handlesMatch(
  a: FileSystemDirectoryHandle | undefined,
  b: FileSystemDirectoryHandle | undefined,
): Promise<boolean> {
  if (!a || !b) return false;
  if (a === b) return true;
  if (typeof a.isSameEntry === "function") {
    try {
      return await a.isSameEntry(b);
    } catch {
      return false;
    }
  }
  if (typeof b.isSameEntry === "function") {
    try {
      return await b.isSameEntry(a);
    } catch {
      return false;
    }
  }
  return false;
}

function sortRecords(records: SavedMountRecord[]): SavedMountRecord[] {
  return records.sort((a, b) => b.lastMountedAt - a.lastMountedAt || a.alias.localeCompare(b.alias));
}

function isValidStoredRecord(raw: unknown): raw is SavedMountRecord {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    r.id.length > 0 &&
    typeof r.alias === "string" &&
    typeof r.label === "string" &&
    Boolean(r.handle && typeof r.handle === "object") &&
    typeof r.savedAt === "number" &&
    typeof r.lastMountedAt === "number"
  );
}

/** Per-DB in-process serialization queue (covers same-process connections even when Web Locks is absent). */
const inProcessDbQueues = new Map<string, Promise<unknown>>();

function serializeKeyed<T>(queues: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.then(
    () => {},
    () => {},
  ).finally(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  queues.set(key, tail);
  return run;
}

/**
 * Serializes directory identity resolution and durable mutations across both
 * same-process connections and sibling browser tabs using Web Locks when available.
 */
async function withCrossTabDbLock<T>(dbName: string, fn: () => Promise<T>): Promise<T> {
  return await serializeKeyed(inProcessDbQueues, dbName, async () => {
    if (typeof navigator !== "undefined" && typeof navigator.locks?.request === "function") {
      const lockName = `neurodesk-local-mounts-db:${dbName}`;
      let entered = false;
      try {
        return await navigator.locks.request(lockName, { mode: "exclusive" }, async () => {
          entered = true;
          return await fn();
        });
      } catch (err) {
        if (entered) throw err;
        // Web Locks restricted in this context; fall through to the in-process serialized fn().
      }
    }
    return await fn();
  });
}

/** Non-persistent fallback store used in Node tests or browsers where IDB is unavailable. */
export class MemoryMountHandleStore implements MountHandleStore {
  readonly persistent = false;
  private readonly records = new Map<string, SavedMountRecord>();
  private readonly queues = new Map<string, Promise<unknown>>();

  async list(): Promise<SavedMountRecord[]> {
    return sortRecords(Array.from(this.records.values(), (r) => ({ ...r })));
  }

  async get(id: string): Promise<SavedMountRecord | undefined> {
    const rec = this.records.get(id);
    return rec ? { ...rec } : undefined;
  }

  async upsert(input: UpsertMountHandleInput): Promise<SavedMountRecord> {
    return await serializeKeyed(this.queues, "mem", async () => {
      const now = Date.now();
      let matched: SavedMountRecord | undefined = input.existingId ? this.records.get(input.existingId) : undefined;
      if (!matched) {
        for (const existing of this.records.values()) {
          if (await handlesMatch(existing.handle, input.handle)) {
            matched = existing;
            break;
          }
        }
      }
      const next: SavedMountRecord = {
        id: matched?.id ?? input.existingId ?? generateRecordId(),
        alias: input.alias,
        label: input.label,
        handle: input.handle,
        savedAt: matched?.savedAt ?? now,
        lastMountedAt: now,
      };
      this.records.set(next.id, next);
      return { ...next };
    });
  }

  async remove(id: string): Promise<void> {
    await serializeKeyed(this.queues, "mem", async () => {
      this.records.delete(id);
    });
  }

  onExternalChange(_listener: () => void): () => void {
    return () => {};
  }

  close(): void {
    this.records.clear();
  }
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/**
 * Raw IndexedDB-backed handle store with cross-tab Web Lock serialization,
 * `BroadcastChannel` refresh, per-record ephemeral fallback on non-cloneable
 * handles (`DataCloneError`), and strict error propagation on durable deletes.
 */
export class IdbMountHandleStore implements MountHandleStore {
  private readonly dbName: string;
  private readonly ephemeral = new Map<string, SavedMountRecord>();
  private readonly ephemeralOnlyIds = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly tabId = generateRecordId();
  private channel: BroadcastChannel | undefined;
  private dbPromise: Promise<IDBDatabase> | undefined;

  constructor(dbName = DB_NAME) {
    this.dbName = dbName;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        this.channel = new BroadcastChannel(CHANNEL_NAME);
        this.channel.onmessage = (event) => {
          const data = event.data as { sender?: string; dbName?: string } | undefined;
          if (!data || data.sender === this.tabId || data.dbName !== this.dbName) return;
          for (const listener of this.listeners) {
            try {
              listener();
            } catch {}
          }
        };
      } catch {
        this.channel = undefined;
      }
    }
  }

  get persistent(): boolean {
    return typeof indexedDB !== "undefined";
  }

  private notifyPeers(): void {
    try {
      this.channel?.postMessage({ sender: this.tabId, dbName: this.dbName, ts: Date.now() });
    } catch {}
  }

  private openDb(): Promise<IDBDatabase> {
    if (typeof indexedDB === "undefined") {
      return Promise.reject(new Error("IndexedDB unavailable"));
    }
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        let settled = false;
        let req: IDBOpenDBRequest;
        try {
          req = indexedDB.open(this.dbName, DB_VERSION);
        } catch (err) {
          reject(err);
          return;
        }
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error("Timed out opening local mounts IndexedDB"));
          }
        }, 5000);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: "id" });
          }
        };
        req.onblocked = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error("Local mounts IndexedDB open blocked"));
          }
        };
        req.onerror = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(req.error ?? new Error("Failed to open local mounts IndexedDB"));
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            this.dbPromise = undefined;
          };
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(db);
          } else {
            db.close();
          }
        };
      }).catch((err) => {
        this.dbPromise = undefined;
        throw err;
      });
    }
    return this.dbPromise;
  }

  private async readDurableAll(): Promise<{ ok: boolean; records: SavedMountRecord[] }> {
    if (typeof indexedDB === "undefined") return { ok: false, records: [] };
    try {
      const db = await this.openDb();
      const tx = db.transaction(STORE_NAME, "readonly");
      const raw = await requestToPromise<unknown[]>(tx.objectStore(STORE_NAME).getAll());
      await txDone(tx);
      return { ok: true, records: raw.filter(isValidStoredRecord).map((r) => ({ ...r })) };
    } catch {
      return { ok: false, records: [] };
    }
  }

  async list(): Promise<SavedMountRecord[]> {
    const durable = await this.readDurableAll();
    const merged = new Map<string, SavedMountRecord>();
    for (const r of this.ephemeral.values()) {
      merged.set(r.id, { ...r });
    }
    for (const r of durable.records) {
      merged.set(r.id, { ...r });
    }
    return sortRecords(Array.from(merged.values()));
  }

  async get(id: string): Promise<SavedMountRecord | undefined> {
    if (typeof indexedDB !== "undefined") {
      try {
        const db = await this.openDb();
        const tx = db.transaction(STORE_NAME, "readonly");
        const raw = await requestToPromise<unknown>(tx.objectStore(STORE_NAME).get(id));
        await txDone(tx);
        if (isValidStoredRecord(raw)) return { ...raw };
      } catch {
        // Transient open/read failure: fall through to ephemeral map without disabling IDB.
      }
    }
    const eph = this.ephemeral.get(id);
    return eph ? { ...eph } : undefined;
  }

  async upsert(input: UpsertMountHandleInput): Promise<SavedMountRecord> {
    return await withCrossTabDbLock(this.dbName, async () => {
      // IMPORTANT: Perform `isSameEntry` deduplication OUTSIDE any active IDB transaction
      // (while holding the cross-tab + per-DB lock) so async FSAA promises cannot auto-commit
      // an open IndexedDB transaction AND concurrent tabs cannot mint duplicate IDs.
      const durable = await this.readDurableAll();
      const durableIds = new Set(durable.records.map((r) => r.id));
      const candidates: SavedMountRecord[] = [
        ...durable.records,
        ...Array.from(this.ephemeral.values()).filter((r) => !durableIds.has(r.id)),
      ];

      const now = Date.now();
      let matched: SavedMountRecord | undefined = input.existingId
        ? candidates.find((r) => r.id === input.existingId)
        : undefined;
      if (!matched) {
        for (const existing of candidates) {
          if (await handlesMatch(existing.handle, input.handle)) {
            matched = existing;
            break;
          }
        }
      }
      const next: SavedMountRecord = {
        id: matched?.id ?? input.existingId ?? generateRecordId(),
        alias: input.alias,
        label: input.label,
        handle: input.handle,
        savedAt: matched?.savedAt ?? now,
        lastMountedAt: now,
      };
      const existedInDurable = durableIds.has(next.id);

      if (typeof indexedDB !== "undefined") {
        try {
          const db = await this.openDb();
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).put(next);
          await txDone(tx);
          this.ephemeral.delete(next.id);
          this.ephemeralOnlyIds.delete(next.id);
          this.notifyPeers();
          return { ...next };
        } catch {
          // Keep durable records addressable even if this specific write failed
          // (e.g. DataCloneError for a non-cloneable test handle or transient quota error).
        }
      }

      this.ephemeral.set(next.id, next);
      if (!existedInDurable) {
        this.ephemeralOnlyIds.add(next.id);
      }
      return { ...next };
    });
  }

  async remove(id: string): Promise<void> {
    await withCrossTabDbLock(this.dbName, async () => {
      const wasEphemeralOnly = this.ephemeralOnlyIds.has(id);
      if (typeof indexedDB === "undefined") {
        this.ephemeral.delete(id);
        this.ephemeralOnlyIds.delete(id);
        return;
      }
      try {
        const db = await this.openDb();
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(id);
        await txDone(tx);
        this.ephemeral.delete(id);
        this.ephemeralOnlyIds.delete(id);
        this.notifyPeers();
      } catch (err) {
        if (wasEphemeralOnly) {
          // Record was never persisted to IDB (e.g. DataCloneError mock stub).
          this.ephemeral.delete(id);
          this.ephemeralOnlyIds.delete(id);
          return;
        }
        // Durable deletion failed: propagate so callers do not claim Forget succeeded.
        throw err instanceof Error ? err : new Error(String(err));
      }
    });
  }

  onExternalChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.listeners.clear();
    try {
      this.channel?.close();
    } catch {}
    this.channel = undefined;
    const pending = this.dbPromise;
    this.dbPromise = undefined;
    if (pending) {
      void pending.then((db) => db.close()).catch(() => {});
    }
    this.ephemeral.clear();
    this.ephemeralOnlyIds.clear();
  }
}

export function createDefaultMountHandleStore(): MountHandleStore {
  if (typeof indexedDB === "undefined") return new MemoryMountHandleStore();
  return new IdbMountHandleStore();
}
