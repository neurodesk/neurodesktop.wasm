/**
 * Raw IndexedDB persistence for File System Access API `FileSystemDirectoryHandle`
 * records (`neurodesk-local-mounts` / store `handles`).
 *
 * Intentionally avoids the `idb` wrapper so `jupyter.html` keeps zero IndexedDB
 * helper library weight in its static startup graph, serializes cross-tab and
 * same-process identity resolution via Web Locks + per-DB queues, keeps durable
 * records addressable even after per-record write failures (e.g. `DataCloneError`),
 * verifies canonical handle identity under write locks, and propagates durable
 * deletion failures whenever durable absence has not been established.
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
  /**
   * When true, requires `existingId` to still exist in the store within the same
   * serialized operation and throws if it was forgotten rather than recreating it.
   */
  requireExisting?: boolean;
}

export interface VerifyWriteIdentityResult {
  id: string;
  matchesExpected: boolean;
  savedAt: number;
  /**
   * True when `expectedId` was confirmed absent from durable storage (either an
   * ephemeral-only ID or a previously deleted durable ID) and safely superseded by `id`.
   */
  expectedIdAbsent?: boolean;
}

/** Thrown by `upsert(..., { requireExisting: true })` ONLY when durable lookup confirms the record was forgotten. */
export class MountHandleNotFoundError extends Error {
  constructor(message = "Remembered local folder was forgotten.") {
    super(message);
    this.name = "MountHandleNotFoundError";
  }
}

/**
 * Thrown by `remove(id, { ensureKeysAbsent })` when one of the redirected source keys
 * reappeared in the store before `id` was deleted, aborting the delete atomically.
 */
export class MountHandleRedirectStaleError extends Error {
  readonly reusedKey: string;

  constructor(reusedKey: string) {
    super(`Redirected local folder key "${reusedKey}" was reused before deletion.`);
    this.name = "MountHandleRedirectStaleError";
    this.reusedKey = reusedKey;
  }
}

export interface RemoveMountHandleOptions {
  /** Keys that must still be absent in the store inside the same atomic lock before deleting `id`. */
  ensureKeysAbsent?: readonly string[];
}

export interface MountHandleStore {
  /** False when running on the in-memory fallback (handles will not survive reload). */
  readonly persistent: boolean;
  list(): Promise<SavedMountRecord[]>;
  get(id: string): Promise<SavedMountRecord | undefined>;
  upsert(input: UpsertMountHandleInput): Promise<SavedMountRecord>;
  remove(id: string, options?: RemoveMountHandleOptions): Promise<void>;
  /**
   * Serialized check/re-registration called while holding `neurodesk-mount-rw:<expectedId>`.
   * Confirms `expectedId` still maps to `input.handle` in the store (or returns the
   * canonical existing ID if another tab forgot `expectedId` and re-registered the folder).
   */
  verifyWriteIdentity?(
    expectedId: string | undefined,
    input: { alias: string; label: string; handle: FileSystemDirectoryHandle },
  ): Promise<VerifyWriteIdentityResult>;
  /**
   * Serialized lookup that returns the record for `id` ONLY if it still exists and
   * matches `handle` within the store's mutation lock (preventing rebind races during `isSameEntry`).
   */
  getIfMatches?(id: string, handle: FileSystemDirectoryHandle): Promise<SavedMountRecord | undefined>;
  /**
   * Serialized raw key-presence check (including malformed rows) under the store lock.
   * Used by `forget()` before following a `supersededIds` redirect.
   */
  hasKey?(id: string): Promise<boolean>;
  onExternalChange(listener: () => void): () => void;
  close(): void;
}

function generateRecordId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `mnt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function handlesMatch(
  a: FileSystemDirectoryHandle | undefined,
  b: FileSystemDirectoryHandle | undefined,
): Promise<boolean> {
  if (!a || !b) return false;
  if (a === b) return true;
  if (typeof a.isSameEntry === "function") {
    try {
      if (await a.isSameEntry(b)) return true;
    } catch {
      // Fall through and try the reverse direction below.
    }
  }
  if (typeof b.isSameEntry === "function") {
    try {
      if (await b.isSameEntry(a)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function isDataCloneError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "DataCloneError") ||
    (error instanceof Error && error.name === "DataCloneError")
  );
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
      if (input.requireExisting) {
        if (!matched) {
          throw new MountHandleNotFoundError();
        }
      } else if (!matched) {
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

  async verifyWriteIdentity(
    expectedId: string | undefined,
    input: { alias: string; label: string; handle: FileSystemDirectoryHandle },
  ): Promise<VerifyWriteIdentityResult> {
    return await serializeKeyed(this.queues, "mem", async () => {
      if (expectedId) {
        const direct = this.records.get(expectedId);
        if (direct && (await handlesMatch(direct.handle, input.handle))) {
          return { id: direct.id, matchesExpected: true, savedAt: direct.savedAt };
        }
      }
      for (const existing of this.records.values()) {
        if (await handlesMatch(existing.handle, input.handle)) {
          return {
            id: existing.id,
            matchesExpected: existing.id === expectedId,
            savedAt: existing.savedAt,
            expectedIdAbsent: Boolean(expectedId && expectedId !== existing.id && !this.records.has(expectedId)),
          };
        }
      }
      const now = Date.now();
      const id = expectedId && !this.records.has(expectedId) ? expectedId : generateRecordId();
      this.records.set(id, {
        id,
        alias: input.alias,
        label: input.label,
        handle: input.handle,
        savedAt: now,
        lastMountedAt: now,
      });
      return { id, matchesExpected: id === expectedId, savedAt: now };
    });
  }

  async remove(id: string, options?: RemoveMountHandleOptions): Promise<void> {
    await serializeKeyed(this.queues, "mem", async () => {
      if (options?.ensureKeysAbsent?.length) {
        for (const absentKey of options.ensureKeysAbsent) {
          if (absentKey !== id && this.records.has(absentKey)) {
            throw new MountHandleRedirectStaleError(absentKey);
          }
        }
      }
      this.records.delete(id);
    });
  }

  async getIfMatches(id: string, handle: FileSystemDirectoryHandle): Promise<SavedMountRecord | undefined> {
    return await serializeKeyed(this.queues, "mem", async () => {
      const rec = this.records.get(id);
      if (!rec) return undefined;
      if (!(await handlesMatch(handle, rec.handle))) return undefined;
      return { ...rec };
    });
  }

  async hasKey(id: string): Promise<boolean> {
    return await serializeKeyed(this.queues, "mem", async () => this.records.has(id));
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
 * handles (`DataCloneError`), canonical write-identity verification, and strict
 * error propagation on durable deletes unless durable absence is established.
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

  private async readDurableAll(): Promise<{ ok: boolean; records: SavedMountRecord[]; rawKeys: Set<string> }> {
    if (typeof indexedDB === "undefined") return { ok: false, records: [], rawKeys: new Set() };
    try {
      const db = await this.openDb();
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const [raw, keys] = await Promise.all([
        requestToPromise<unknown[]>(store.getAll()),
        requestToPromise<IDBValidKey[]>(store.getAllKeys()),
      ]);
      await txDone(tx);
      const rawKeys = new Set<string>(keys.filter((k): k is string => typeof k === "string"));
      return { ok: true, records: raw.filter(isValidStoredRecord).map((r) => ({ ...r })), rawKeys };
    } catch {
      return { ok: false, records: [], rawKeys: new Set() };
    }
  }

  async list(): Promise<SavedMountRecord[]> {
    const durable = await this.readDurableAll();
    const merged = new Map<string, SavedMountRecord>();
    if (durable.ok) {
      for (const id of [...this.ephemeral.keys()]) {
        if (!this.ephemeralOnlyIds.has(id)) {
          this.ephemeral.delete(id);
        }
      }
      for (const r of this.ephemeral.values()) {
        merged.set(r.id, { ...r });
      }
      for (const r of durable.records) {
        merged.set(r.id, { ...r });
      }
    } else {
      for (const r of this.ephemeral.values()) {
        merged.set(r.id, { ...r });
      }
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
        // Durable lookup succeeded and confirmed the record is absent from IndexedDB.
        // Only fall back to ephemeral if this ID was confirmed ephemeral-only.
        if (!this.ephemeralOnlyIds.has(id)) {
          this.ephemeral.delete(id);
          return undefined;
        }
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
      if (typeof indexedDB !== "undefined" && !durable.ok) {
        if (input.requireExisting) {
          throw new Error("Could not verify remembered local folder in IndexedDB.");
        }
        // Scan failed: do NOT write to IDB (avoid minting a duplicate durable ID) and
        // do NOT mark ephemeralOnlyIds (durable absence has NOT been established).
        const now = Date.now();
        let matched = input.existingId ? this.ephemeral.get(input.existingId) : undefined;
        if (!matched) {
          for (const existing of this.ephemeral.values()) {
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
        this.ephemeral.set(next.id, next);
        return { ...next };
      }

      const durableIds = new Set(durable.records.map((r) => r.id));
      const candidates: SavedMountRecord[] = [
        ...durable.records,
        ...Array.from(this.ephemeral.values()).filter(
          (r) => this.ephemeralOnlyIds.has(r.id) && !durableIds.has(r.id),
        ),
      ];

      const now = Date.now();
      let matched: SavedMountRecord | undefined = input.existingId
        ? candidates.find((r) => r.id === input.existingId)
        : undefined;
      if (input.requireExisting) {
        if (!matched) {
          throw new MountHandleNotFoundError();
        }
      } else if (!matched) {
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
        } catch (err) {
          if (input.requireExisting && !isDataCloneError(err)) {
            throw err instanceof Error ? err : new Error(String(err));
          }
          // Keep durable records addressable even if this specific write failed
          // (e.g. DataCloneError for a non-cloneable test handle or transient quota error).
          // durable.ok is guaranteed true here, so !existedInDurable establishes durable absence.
          if (!existedInDurable) {
            this.ephemeral.set(next.id, next);
            this.ephemeralOnlyIds.add(next.id);
          }
          return { ...next };
        }
      }

      this.ephemeral.set(next.id, next);
      this.ephemeralOnlyIds.add(next.id);
      return { ...next };
    });
  }

  async verifyWriteIdentity(
    expectedId: string | undefined,
    input: { alias: string; label: string; handle: FileSystemDirectoryHandle },
  ): Promise<VerifyWriteIdentityResult> {
    return await withCrossTabDbLock(this.dbName, async () => {
      const durable = await this.readDurableAll();
      if (typeof indexedDB !== "undefined" && !durable.ok) {
        throw new Error("Could not verify local folder identity in IndexedDB before enabling writes.");
      }
      // Always resolve durable IndexedDB matches FIRST and deterministically (oldest savedAt,
      // then lexicographic id) so an ephemeral fallback ID in this tab can never bypass a
      // shared durable ID held by another tab.
      const durableMatches: SavedMountRecord[] = [];
      for (const existing of durable.records) {
        if (await handlesMatch(existing.handle, input.handle)) {
          durableMatches.push(existing);
        }
      }
      // Use raw IndexedDB key presence (including malformed rows) to establish durable absence.
      const durableKeys = durable.rawKeys;
      if (durableMatches.length > 0) {
        durableMatches.sort((a, b) => a.savedAt - b.savedAt || a.id.localeCompare(b.id));
        const canon = durableMatches[0];
        const expectedIdAbsent = Boolean(expectedId && expectedId !== canon.id && !durableKeys.has(expectedId));
        if (expectedId && expectedId !== canon.id && this.ephemeralOnlyIds.has(expectedId)) {
          // Always clear local ephemeral entry (whether superseded or shadowed by a peer durable row).
          this.ephemeral.delete(expectedId);
          this.ephemeralOnlyIds.delete(expectedId);
        }
        return {
          id: canon.id,
          matchesExpected: canon.id === expectedId,
          savedAt: canon.savedAt,
          expectedIdAbsent,
        };
      }

      // No durable record matches this folder. Attempt to durably register it under
      // expectedId (if unused by another durable key) while this tab holds the write
      // lock so all tabs share one durable lock ID. Only non-cloneable handles
      // (DataCloneError, e.g. mock handles in tests/E2E) may fall back to ephemeral.
      const now = Date.now();
      const id = expectedId && !durableKeys.has(expectedId) ? expectedId : generateRecordId();
      const next: SavedMountRecord = {
        id,
        alias: input.alias,
        label: input.label,
        handle: input.handle,
        savedAt: now,
        lastMountedAt: now,
      };
      if (typeof indexedDB !== "undefined") {
        try {
          const db = await this.openDb();
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).put(next);
          await txDone(tx);
          this.ephemeral.delete(id);
          this.ephemeralOnlyIds.delete(id);
          this.notifyPeers();
          return { id, matchesExpected: id === expectedId, savedAt: now };
        } catch (err) {
          if (isDataCloneError(err)) {
            // Check ephemeral-only handles only after durable persistence proved non-cloneable.
            for (const existing of this.ephemeral.values()) {
              if (this.ephemeralOnlyIds.has(existing.id) && (await handlesMatch(existing.handle, input.handle))) {
                return {
                  id: existing.id,
                  matchesExpected: existing.id === expectedId,
                  savedAt: existing.savedAt,
                };
              }
            }
            this.ephemeral.set(id, next);
            this.ephemeralOnlyIds.add(id);
            return { id, matchesExpected: id === expectedId, savedAt: now };
          }
          throw err instanceof Error ? err : new Error(String(err));
        }
      }
      this.ephemeral.set(id, next);
      this.ephemeralOnlyIds.add(id);
      return { id, matchesExpected: id === expectedId, savedAt: now };
    });
  }

  async remove(id: string, options?: RemoveMountHandleOptions): Promise<void> {
    await withCrossTabDbLock(this.dbName, async () => {
      const absentChecks = (options?.ensureKeysAbsent ?? []).filter((k) => k !== id);
      if (typeof indexedDB === "undefined") {
        for (const absentKey of absentChecks) {
          if (this.ephemeral.has(absentKey)) {
            throw new MountHandleRedirectStaleError(absentKey);
          }
        }
        this.ephemeral.delete(id);
        this.ephemeralOnlyIds.delete(id);
        return;
      }
      for (const absentKey of absentChecks) {
        if (this.ephemeralOnlyIds.has(absentKey) && this.ephemeral.has(absentKey)) {
          throw new MountHandleRedirectStaleError(absentKey);
        }
      }
      let guardChecksPassed = absentChecks.length === 0;
      try {
        const db = await this.openDb();
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        for (const absentKey of absentChecks) {
          const existingKey = await requestToPromise<IDBValidKey | undefined>(store.getKey(absentKey));
          if (existingKey !== undefined) {
            tx.abort();
            throw new MountHandleRedirectStaleError(absentKey);
          }
        }
        guardChecksPassed = true;
        store.delete(id);
        await txDone(tx);
        this.ephemeral.delete(id);
        this.ephemeralOnlyIds.delete(id);
        this.notifyPeers();
      } catch (err) {
        if (err instanceof MountHandleRedirectStaleError || !guardChecksPassed) {
          throw err instanceof Error ? err : new Error(String(err));
        }
        // Only suppress a delete error if durable absence is freshly confirmed right now
        // under the database lock — never rely on a potentially stale ephemeralOnlyIds marker.
        let confirmedAbsent = false;
        try {
          const db = await this.openDb();
          const tx = db.transaction(STORE_NAME, "readonly");
          const existingKey = await requestToPromise<IDBValidKey | undefined>(
            tx.objectStore(STORE_NAME).getKey(id),
          );
          await txDone(tx);
          confirmedAbsent = existingKey === undefined;
        } catch {
          confirmedAbsent = false;
        }
        if (confirmedAbsent) {
          this.ephemeral.delete(id);
          this.ephemeralOnlyIds.delete(id);
          return;
        }
        // Durable deletion failed and absence was not confirmed: propagate error.
        throw err instanceof Error ? err : new Error(String(err));
      }
    });
  }

  async getIfMatches(id: string, handle: FileSystemDirectoryHandle): Promise<SavedMountRecord | undefined> {
    return await withCrossTabDbLock(this.dbName, async () => {
      let rec: SavedMountRecord | undefined;
      if (typeof indexedDB !== "undefined") {
        try {
          const db = await this.openDb();
          const tx = db.transaction(STORE_NAME, "readonly");
          const raw = await requestToPromise<unknown>(tx.objectStore(STORE_NAME).get(id));
          await txDone(tx);
          if (isValidStoredRecord(raw)) {
            rec = { ...raw };
          } else if (this.ephemeralOnlyIds.has(id)) {
            const eph = this.ephemeral.get(id);
            rec = eph ? { ...eph } : undefined;
          }
        } catch {
          const eph = this.ephemeral.get(id);
          rec = eph ? { ...eph } : undefined;
        }
      } else {
        const eph = this.ephemeral.get(id);
        rec = eph ? { ...eph } : undefined;
      }
      if (!rec) return undefined;
      if (!(await handlesMatch(handle, rec.handle))) return undefined;
      return rec;
    });
  }

  async hasKey(id: string): Promise<boolean> {
    return await withCrossTabDbLock(this.dbName, async () => {
      if (typeof indexedDB === "undefined") {
        return this.ephemeral.has(id);
      }
      const db = await this.openDb();
      const tx = db.transaction(STORE_NAME, "readonly");
      const existingKey = await requestToPromise<IDBValidKey | undefined>(
        tx.objectStore(STORE_NAME).getKey(id),
      );
      await txDone(tx);
      if (existingKey !== undefined) return true;
      return this.ephemeralOnlyIds.has(id) && this.ephemeral.has(id);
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
