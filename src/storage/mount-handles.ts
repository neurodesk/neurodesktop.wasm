/**
 * Raw IndexedDB persistence for File System Access API `FileSystemDirectoryHandle`
 * records (`neurodesk-local-mounts` / store `handles`).
 *
 * Intentionally avoids the `idb` wrapper so `jupyter.html` keeps zero IndexedDB
 * helper library weight in its static startup graph, and degrades cleanly to an
 * in-memory store whenever IndexedDB is unavailable, blocked, or cannot clone a
 * handle (e.g. private mode or Node unit tests).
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

/** Non-persistent fallback store used in Node tests or browsers where IDB is blocked. */
export class MemoryMountHandleStore implements MountHandleStore {
  readonly persistent = false;
  private readonly records = new Map<string, SavedMountRecord>();

  async list(): Promise<SavedMountRecord[]> {
    return sortRecords(Array.from(this.records.values(), (r) => ({ ...r })));
  }

  async get(id: string): Promise<SavedMountRecord | undefined> {
    const rec = this.records.get(id);
    return rec ? { ...rec } : undefined;
  }

  async upsert(input: UpsertMountHandleInput): Promise<SavedMountRecord> {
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
  }

  async remove(id: string): Promise<void> {
    this.records.delete(id);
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
 * Raw IndexedDB-backed handle store with cross-tab `BroadcastChannel` refresh
 * and graceful degradation to `MemoryMountHandleStore` on IDB errors.
 */
export class IdbMountHandleStore implements MountHandleStore {
  private readonly dbName: string;
  private readonly fallback = new MemoryMountHandleStore();
  private readonly listeners = new Set<() => void>();
  private readonly tabId = generateRecordId();
  private channel: BroadcastChannel | undefined;
  private dbPromise: Promise<IDBDatabase> | undefined;
  private degraded = false;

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
    return !this.degraded && typeof indexedDB !== "undefined";
  }

  private notifyPeers(): void {
    try {
      this.channel?.postMessage({ sender: this.tabId, dbName: this.dbName, ts: Date.now() });
    } catch {}
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.degraded || typeof indexedDB === "undefined") {
      this.degraded = true;
      return Promise.reject(new Error("IndexedDB unavailable"));
    }
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        let settled = false;
        const req = indexedDB.open(this.dbName, DB_VERSION);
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

  async list(): Promise<SavedMountRecord[]> {
    if (this.degraded || typeof indexedDB === "undefined") {
      return this.fallback.list();
    }
    try {
      const db = await this.openDb();
      const tx = db.transaction(STORE_NAME, "readonly");
      const raw = await requestToPromise<unknown[]>(tx.objectStore(STORE_NAME).getAll());
      await txDone(tx);
      const valid = raw.filter(isValidStoredRecord).map((r) => ({ ...r }));
      return sortRecords(valid);
    } catch {
      this.degraded = true;
      return this.fallback.list();
    }
  }

  async get(id: string): Promise<SavedMountRecord | undefined> {
    if (this.degraded || typeof indexedDB === "undefined") {
      return this.fallback.get(id);
    }
    try {
      const db = await this.openDb();
      const tx = db.transaction(STORE_NAME, "readonly");
      const raw = await requestToPromise<unknown>(tx.objectStore(STORE_NAME).get(id));
      await txDone(tx);
      return isValidStoredRecord(raw) ? { ...raw } : undefined;
    } catch {
      this.degraded = true;
      return this.fallback.get(id);
    }
  }

  async upsert(input: UpsertMountHandleInput): Promise<SavedMountRecord> {
    if (this.degraded || typeof indexedDB === "undefined") {
      return this.fallback.upsert(input);
    }
    // IMPORTANT: Perform `isSameEntry` deduplication OUTSIDE any active IDB transaction
    // so async FSAA promises cannot auto-commit an open IndexedDB transaction.
    const existingList = await this.list();
    const now = Date.now();
    let matched: SavedMountRecord | undefined = input.existingId
      ? existingList.find((r) => r.id === input.existingId)
      : undefined;
    if (!matched) {
      for (const existing of existingList) {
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
    try {
      const db = await this.openDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(next);
      await txDone(tx);
      this.notifyPeers();
      return { ...next };
    } catch {
      // Handle DataCloneError (e.g. non-cloneable test stub) or quota/blocked gracefully.
      this.degraded = true;
      return this.fallback.upsert(input);
    }
  }

  async remove(id: string): Promise<void> {
    if (this.degraded || typeof indexedDB === "undefined") {
      await this.fallback.remove(id);
      return;
    }
    try {
      const db = await this.openDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      await txDone(tx);
      this.notifyPeers();
    } catch {
      this.degraded = true;
      await this.fallback.remove(id);
    }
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
    this.fallback.close();
  }
}

export function createDefaultMountHandleStore(): MountHandleStore {
  if (typeof indexedDB === "undefined") return new MemoryMountHandleStore();
  return new IdbMountHandleStore();
}
