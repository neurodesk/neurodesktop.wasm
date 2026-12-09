import { openDB, type DBSchema, type IDBPDatabase } from "idb";

export type EntryCursor = [path: string, key: string];
type AccessCursor = [accessedAt: number, key: string];

export interface CachedEntry {
  key: string;
  path: string;
  bytes: number;
  accessedAt: number;
}

interface MetaStatsRow {
  id: "stats";
  count: number;
  bytes: number;
}

export interface StoredSnapshotBundle {
  revision: number;
  savedAt: number;
  manifestBytes: Uint8Array<ArrayBuffer>;
  whitelistBytes: Uint8Array<ArrayBuffer>;
  certificateObjectBytes: Uint8Array<ArrayBuffer>;
}

interface MetaSnapshotRow extends StoredSnapshotBundle {
  id: "snapshot";
}

interface MetaPinnedRow {
  id: "pinned";
  keys: string[];
}

type MetaRow = MetaStatsRow | MetaSnapshotRow | MetaPinnedRow;

interface CacheSchema extends DBSchema {
  entries: {
    key: string;
    value: CachedEntry;
    indexes: {
      byPath: EntryCursor;
      byAccess: AccessCursor;
    };
  };
  bodies: { key: string; value: Uint8Array<ArrayBuffer> };
  meta: { key: "stats" | "snapshot" | "pinned"; value: MetaRow };
}

export type CacheBudgetPreset = "auto" | "1g" | "4g" | "unlimited";

export interface DiskCacheOptions {
  /** Override byte budget directly (primarily for tests); undefined reads user preference. */
  maxBytes?: number;
  /** Minimum age (ms) before automatic post-write eviction may remove an entry. Default 120s. */
  protectWindowMs?: number;
  /** Debounce delay (ms) for flushing batched read access timestamps. Default 2500ms. */
  touchFlushMs?: number;
}

export interface PruneResult {
  evictedCount: number;
  evictedBytes: number;
  remainingBytes: number;
}

const BUDGET_PREF_KEY = "neurodesk.cvmfs.budget";
const GIB = 1024 * 1024 * 1024;
const AUTO_MIN_BYTES = 1 * GIB;
const EVICT_TARGET_RATIO = 0.85;
const EVICT_CHUNK_MAX_ENTRIES = 64;
const EVICT_CHUNK_MAX_BYTES = 32 * 1024 * 1024;
const TOUCH_FLUSH_THRESHOLD = 128;
const DEFAULT_TOUCH_FLUSH_MS = 2500;
const DEFAULT_PROTECT_WINDOW_MS = 120_000;
const QUOTA_MIN_FREE_BYTES = 16 * 1024 * 1024;

export function getCvmfsBudgetPreset(): CacheBudgetPreset {
  try {
    const raw = globalThis.localStorage?.getItem(BUDGET_PREF_KEY);
    if (raw === "auto" || raw === "1g" || raw === "4g" || raw === "unlimited") return raw;
  } catch {}
  return "auto";
}

export function setCvmfsBudgetPreset(preset: CacheBudgetPreset): void {
  if (typeof globalThis.localStorage === "undefined") {
    throw new Error("Browser localStorage is unavailable.");
  }
  globalThis.localStorage.setItem(BUDGET_PREF_KEY, preset);
}

/** Resolves the effective CVMFS byte cap (undefined means unlimited). */
export async function resolveBudgetBytes(preset: CacheBudgetPreset): Promise<number | undefined> {
  if (preset === "unlimited") return undefined;
  if (preset === "1g") return 1 * GIB;
  if (preset === "4g") return 4 * GIB;
  try {
    const est = await navigator.storage?.estimate?.();
    if (typeof est?.quota === "number" && Number.isFinite(est.quota) && est.quota > 0) {
      return Math.max(AUTO_MIN_BYTES, Math.floor(est.quota * 0.5));
    }
  } catch {}
  return AUTO_MIN_BYTES;
}

function isQuotaError(error: unknown, txError?: DOMException | null): boolean {
  const check = (err: unknown) => {
    if (!err || typeof err !== "object") return false;
    const name = (err as { name?: unknown }).name;
    return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED";
  };
  return check(error) || check(txError);
}

/**
 * Immutable, repository-scoped CVMFS object cache backed by IndexedDB (schema v3).
 *
 * Invariants:
 * - An `entries` row exists iff its `bodies` row exists; writes/deletes commit both with `meta`.
 * - Read `accessedAt` touches are batched in memory and written to `entries` only (never blocking
 *   `bodies` reads and never resurrecting deleted rows).
 * - Eviction runs single-flight across tabs in bounded chunks and honors a recent-access protection
 *   window so newly launched containers or explicit downloads do not evict their own chunks.
 */
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parseStoredSnapshotRow(row: unknown): StoredSnapshotBundle | undefined {
  if (!row || typeof row !== "object") return undefined;
  const r = row as Record<string, unknown>;
  if (r.id !== "snapshot") return undefined;
  if (
    !(r.manifestBytes instanceof Uint8Array)
    || !(r.whitelistBytes instanceof Uint8Array)
    || !(r.certificateObjectBytes instanceof Uint8Array)
    || typeof r.revision !== "number"
    || !Number.isSafeInteger(r.revision)
    || typeof r.savedAt !== "number"
    || !Number.isFinite(r.savedAt)
  ) {
    return undefined;
  }
  return {
    revision: r.revision,
    savedAt: r.savedAt,
    manifestBytes: (r.manifestBytes.buffer instanceof ArrayBuffer
      ? r.manifestBytes
      : r.manifestBytes.slice()) as Uint8Array<ArrayBuffer>,
    whitelistBytes: (r.whitelistBytes.buffer instanceof ArrayBuffer
      ? r.whitelistBytes
      : r.whitelistBytes.slice()) as Uint8Array<ArrayBuffer>,
    certificateObjectBytes: (r.certificateObjectBytes.buffer instanceof ArrayBuffer
      ? r.certificateObjectBytes
      : r.certificateObjectBytes.slice()) as Uint8Array<ArrayBuffer>,
  };
}

export class DiskCache {
  readonly repository: string;
  private readonly db: IDBPDatabase<CacheSchema>;
  private readonly fixedMaxBytes?: number;
  private readonly protectWindowMs: number;
  private readonly touchFlushMs: number;
  private readonly pendingTouches = new Map<string, number>();
  private touchTimer: ReturnType<typeof setTimeout> | undefined;
  private deferredPruneTimer: ReturnType<typeof setTimeout> | undefined;
  private touchFlushChain: Promise<void> = Promise.resolve();
  private evictInFlight: Promise<PruneResult> | undefined;
  private closed = false;
  writeError = "";

  private constructor(
    repository: string,
    db: IDBPDatabase<CacheSchema>,
    options: DiskCacheOptions = {},
  ) {
    this.repository = repository;
    this.db = db;
    this.fixedMaxBytes = options.maxBytes;
    this.protectWindowMs = options.protectWindowMs ?? DEFAULT_PROTECT_WINDOW_MS;
    this.touchFlushMs = options.touchFlushMs ?? DEFAULT_TOUCH_FLUSH_MS;
  }

  static async open(repository: string, options: DiskCacheOptions = {}): Promise<DiskCache> {
    const db = await openDB<CacheSchema>(`neurodesktop-cvmfs:${repository}`, 3, {
      async upgrade(db, oldVersion, _newVersion, tx) {
        let entries;
        if (oldVersion < 1) {
          entries = db.createObjectStore("entries", { keyPath: "key" });
          db.createObjectStore("bodies");
        } else {
          entries = tx.objectStore("entries");
        }

        if (oldVersion < 2 && !entries.indexNames.contains("byPath")) {
          entries.createIndex("byPath", ["path", "key"]);
        }

        if (oldVersion < 3) {
          const meta = db.objectStoreNames.contains("meta")
            ? tx.objectStore("meta")
            : db.createObjectStore("meta", { keyPath: "id" });

          const now = Date.now();
          let count = 0;
          let bytes = 0;
          for (let cursor = await entries.openCursor(); cursor; cursor = await cursor.continue()) {
            const val = cursor.value as Partial<CachedEntry> & { key: string; path: string; bytes: number };
            const accessedAt = typeof val.accessedAt === "number" && Number.isFinite(val.accessedAt)
              ? val.accessedAt
              : now;
            if (val.accessedAt !== accessedAt) {
              await cursor.update({
                key: val.key,
                path: val.path,
                bytes: val.bytes ?? 0,
                accessedAt,
              });
            }
            count++;
            bytes += val.bytes ?? 0;
          }
          await meta.put({ id: "stats", count, bytes });
          if (!entries.indexNames.contains("byAccess")) {
            entries.createIndex("byAccess", ["accessedAt", "key"]);
          }
        }
      },
    });
    const cache = new DiskCache(repository, db, options);
    db.onversionchange = () => {
      cache.writeError = "CVMFS cache was upgraded in another tab. Reload this tab to re-enable disk caching.";
      cache.close();
    };
    return cache;
  }

  async read(key: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
    if (this.closed) return undefined;
    const body = await this.db.get("bodies", key);
    if (body !== undefined) {
      this.touch(key);
    }
    return body;
  }

  /** Reads the persisted raw signed CVMFS snapshot bundle (re-verified on every offline open). */
  async readSnapshot(): Promise<StoredSnapshotBundle | undefined> {
    if (this.closed) return undefined;
    const row = await this.db.get("meta", "snapshot");
    return parseStoredSnapshotRow(row);
  }

  /**
   * Persists a raw signed snapshot bundle and updates pinned root-catalog keys
   * atomically in a SINGLE IndexedDB readwrite transaction:
   * - When `opts.requirePinStored` is true, atomically verifies `pinKey` exists
   *   in BOTH `entries` and `bodies` inside the same transaction so an online
   *   open whose root catalog failed to persist can NEVER replace a usable
   *   offline snapshot or drop its pins.
   * - Validates any existing snapshot row using the same schema check as
   *   `readSnapshot()` so a malformed higher-revision row cannot block recovery.
   * - Refuses to overwrite a newer valid revision with an older one, UNLESS
   *   `opts.replaceInvalidSnapshot` matches the exact currently stored row
   *   (preserving rollback protection against a concurrent tab's fresh update).
   *   When a revision conflict occurs, invokes `opts.onRevisionConflict` with
   *   the stored newer bundle before returning `false`.
   * - When the revision advances (`>`), replaces an invalid/malformed row, or
   *   no valid prior snapshot existed, replaces pinned keys with `[pinKey]`
   *   (or `[]` if omitted) so prior revisions' catalogs can be evicted under budget.
   * - When the revision is unchanged (`===`), preserves existing pinned keys
   *   (merging `pinKey`) so already-warmed nested catalogs stay pinned across reloads.
   */
  async writeSnapshot(
    bundle: StoredSnapshotBundle,
    pinKey?: string,
    opts?: {
      requirePinStored?: boolean;
      replaceInvalidSnapshot?: StoredSnapshotBundle;
      onRevisionConflict?: (newer: StoredSnapshotBundle) => void;
    },
  ): Promise<boolean> {
    if (this.closed) return false;
    const checkStored = Boolean(opts?.requirePinStored && pinKey);
    const tx = checkStored
      ? this.db.transaction(["entries", "bodies", "meta"], "readwrite")
      : this.db.transaction(["meta"], "readwrite");
    const meta = tx.objectStore("meta");
    const [existing, existingPins] = await Promise.all([meta.get("snapshot"), meta.get("pinned")]);
    const prevSnapshot = parseStoredSnapshotRow(existing);
    const prevRev = prevSnapshot ? prevSnapshot.revision : -1;
    let replacingInvalid = false;
    if (prevSnapshot && prevRev > bundle.revision) {
      const expected = opts?.replaceInvalidSnapshot;
      const matchesInvalid = Boolean(
        expected
        && prevSnapshot.revision === expected.revision
        && prevSnapshot.savedAt === expected.savedAt
        && bytesEqual(prevSnapshot.manifestBytes, expected.manifestBytes)
        && bytesEqual(prevSnapshot.whitelistBytes, expected.whitelistBytes)
        && bytesEqual(prevSnapshot.certificateObjectBytes, expected.certificateObjectBytes),
      );
      if (!matchesInvalid) {
        opts?.onRevisionConflict?.({
          revision: prevSnapshot.revision,
          savedAt: prevSnapshot.savedAt,
          manifestBytes: prevSnapshot.manifestBytes.slice(),
          whitelistBytes: prevSnapshot.whitelistBytes.slice(),
          certificateObjectBytes: prevSnapshot.certificateObjectBytes.slice(),
        });
        await tx.done;
        return false;
      }
      replacingInvalid = true;
    }
    // Check required pin presence AFTER conflict detection so a missing/evicted
    // candidate root entry never hides a concurrently persisted newer revision.
    if (checkStored && pinKey) {
      const [entryKey, bodyKey] = await Promise.all([
        tx.objectStore("entries").getKey(pinKey),
        tx.objectStore("bodies").getKey(pinKey),
      ]);
      if (entryKey === undefined || bodyKey === undefined) {
        await tx.done;
        return false;
      }
    }
    const resetPins = replacingInvalid || bundle.revision > prevRev;
    await meta.put({
      id: "snapshot",
      revision: bundle.revision,
      savedAt: bundle.savedAt,
      manifestBytes: bundle.manifestBytes.slice(),
      whitelistBytes: bundle.whitelistBytes.slice(),
      certificateObjectBytes: bundle.certificateObjectBytes.slice(),
    });
    if (resetPins) {
      await meta.put({ id: "pinned", keys: pinKey ? [pinKey] : [] });
    } else if (pinKey) {
      const set = new Set<string>(existingPins && existingPins.id === "pinned" ? existingPins.keys : []);
      set.add(pinKey);
      await meta.put({ id: "pinned", keys: [...set] });
    }
    await tx.done;
    return true;
  }

  /** Replaces the pinned object key set atomically (so old snapshot catalogs are unpinned on revision upgrade). */
  async setPins(keys: string[]): Promise<void> {
    if (this.closed) return;
    const tx = this.db.transaction("meta", "readwrite");
    const unique = [...new Set(keys.filter(Boolean))];
    await tx.objectStore("meta").put({ id: "pinned", keys: unique });
    await tx.done;
  }

  /** Marks object keys (e.g. root/nested catalogs, commands.txt) as pinned against budget eviction. */
  async pin(keys: string[]): Promise<void> {
    if (this.closed || !keys.length) return;
    const tx = this.db.transaction("meta", "readwrite");
    const meta = tx.objectStore("meta");
    const existing = await meta.get("pinned");
    const set = new Set<string>(existing && existing.id === "pinned" ? existing.keys : []);
    for (const k of keys) {
      if (k) set.add(k);
    }
    await meta.put({ id: "pinned", keys: [...set] });
    await tx.done;
  }

  /** Returns the current set of pinned object keys. */
  async pinnedKeys(): Promise<Set<string>> {
    if (this.closed) return new Set();
    const row = await this.db.get("meta", "pinned");
    return new Set(row && row.id === "pinned" ? row.keys : []);
  }
  async has(key: string): Promise<boolean> {
    if (this.closed) return false;
    const existing = await this.db.getKey("bodies", key);
    return existing !== undefined;
  }

  /** Records an O(1) access timestamp update to be flushed in a batched `entries`-only transaction. */
  touch(key: string, at = Date.now()): void {
    if (this.closed) return;
    const prev = this.pendingTouches.get(key) ?? 0;
    if (at > prev) this.pendingTouches.set(key, at);
    if (this.pendingTouches.size >= TOUCH_FLUSH_THRESHOLD) {
      void this.flushTouches();
      return;
    }
    if (!this.touchTimer) {
      this.touchTimer = setTimeout(() => {
        this.touchTimer = undefined;
        void this.flushTouches();
      }, this.touchFlushMs);
    }
  }

  /** Flushes batched `accessedAt` updates to existing `entries` rows only (never resurrects evicted rows). */
  async flushTouches(): Promise<void> {
    if (this.touchTimer) {
      clearTimeout(this.touchTimer);
      this.touchTimer = undefined;
    }
    if (this.closed || this.pendingTouches.size === 0) return this.touchFlushChain;
    const batch = [...this.pendingTouches.entries()];
    this.pendingTouches.clear();

    const run = this.touchFlushChain.then(async () => {
      if (this.closed || !batch.length) return;
      const tx = this.db.transaction("entries", "readwrite");
      const store = tx.store;
      for (const [key, ts] of batch) {
        const existing = await store.get(key);
        if (existing && ts > (existing.accessedAt ?? 0)) {
          await store.put({ ...existing, accessedAt: ts });
        }
      }
      await tx.done;
    }).catch(() => {});
    this.touchFlushChain = run;
    return run;
  }

  async page(prefix: string, after?: EntryCursor) {
    const tx = this.db.transaction("entries");
    const index = tx.store.index("byPath");
    const range = prefix ? IDBKeyRange.bound([prefix], [prefix + "\uffff", "\uffff"]) : undefined;
    const remaining = after
      ? (range ? IDBKeyRange.bound(after, range.upper, true) : IDBKeyRange.lowerBound(after, true))
      : range;
    const [count, rows] = await Promise.all([index.count(range), index.getAll(remaining, 101)]);
    return { count, rows };
  }

  /**
   * Internal single-transaction write seam (can be wrapped in tests to simulate QuotaExceededError).
   * Commits body, entry, and transactional meta byte totals atomically.
   */
  protected async commitWrite(
    key: string,
    path: string,
    body: Uint8Array<ArrayBuffer>,
    now: number,
  ): Promise<number> {
    const tx = this.db.transaction(["entries", "bodies", "meta"], "readwrite");
    const entries = tx.objectStore("entries");
    const bodies = tx.objectStore("bodies");
    const meta = tx.objectStore("meta");
    try {
      const [existing, rawStats] = await Promise.all([entries.get(key), meta.get("stats")]);
      const statsRow = rawStats && rawStats.id === "stats" ? rawStats : undefined;
      const prevCount = statsRow?.count ?? 0;
      const prevBytes = statsRow?.bytes ?? 0;
      const nextCount = existing ? prevCount : prevCount + 1;
      const nextBytes = Math.max(0, prevBytes - (existing?.bytes ?? 0) + body.byteLength);

      const p1 = bodies.put(body, key);
      const p2 = entries.put({ key, path, bytes: body.byteLength, accessedAt: now });
      const p3 = meta.put({ id: "stats", count: nextCount, bytes: nextBytes });
      // Attach no-op catches so an aborting tx never emits unhandled rejection warnings.
      p1.catch(() => {});
      p2.catch(() => {});
      p3.catch(() => {});
      await Promise.all([p1, p2, p3, tx.done]);
      return nextBytes;
    } catch (error) {
      if (isQuotaError(error, tx.error)) {
        throw new DOMException(
          tx.error?.message || (error instanceof Error ? error.message : "Storage quota exceeded"),
          "QuotaExceededError",
        );
      }
      throw error;
    }
  }

  private async effectiveMaxBytes(): Promise<number | undefined> {
    if (this.fixedMaxBytes !== undefined) {
      return this.fixedMaxBytes > 0 ? this.fixedMaxBytes : undefined;
    }
    return resolveBudgetBytes(getCvmfsBudgetPreset());
  }

  async write(key: string, path: string, body: Uint8Array<ArrayBuffer>): Promise<void> {
    if (this.closed) throw new Error("CVMFS disk cache is closed.");
    const now = Date.now();
    this.pendingTouches.delete(key);

    let totalBytes: number;
    try {
      totalBytes = await this.commitWrite(key, path, body, now);
    } catch (error) {
      if (!isQuotaError(error)) throw error;
      // Quota recovery: evict oldest entries in a separate transaction and retry exactly once.
      const freed = await this.pruneForSpace(
        Math.max(body.byteLength * 2, QUOTA_MIN_FREE_BYTES),
        key,
      );
      if (freed.evictedCount === 0) throw error;
      totalBytes = await this.commitWrite(key, path, body, Date.now());
    }
    this.writeError = "";

    const maxBytes = await this.effectiveMaxBytes();
    if (maxBytes !== undefined && totalBytes > maxBytes) {
      const targetBytes = Math.floor(maxBytes * EVICT_TARGET_RATIO);
      void this.pruneTo(targetBytes, {
        excludeKey: key,
        protectWindowMs: this.protectWindowMs,
        skipIfBusy: true,
        scheduleFollowUp: true,
      }).catch(() => {});
    }
  }

  private async runWithEvictLock(
    skipIfBusy: boolean,
    work: () => Promise<PruneResult>,
  ): Promise<{ skipped: boolean; result: PruneResult }> {
    if (skipIfBusy && this.evictInFlight) {
      const st = await this.stats().catch(() => ({ count: 0, bytes: 0 }));
      return { skipped: true, result: { evictedCount: 0, evictedBytes: 0, remainingBytes: st.bytes } };
    }
    const prev = this.evictInFlight;
    let skipped = false;
    const run = (async (): Promise<PruneResult> => {
      if (prev) await prev.catch(() => {});
      if (this.closed) return { evictedCount: 0, evictedBytes: 0, remainingBytes: 0 };
      const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
      if (locks && typeof locks.request === "function") {
        let result: PruneResult | undefined;
        await locks.request(
          `neurodesk-cvmfs-evict:${this.repository}`,
          skipIfBusy ? { mode: "exclusive", ifAvailable: true } : { mode: "exclusive" },
          async (lock) => {
            if (!lock) {
              skipped = true;
              return;
            }
            result = await work();
          },
        );
        if (skipped || !result) {
          const st = await this.stats().catch(() => ({ count: 0, bytes: 0 }));
          return { evictedCount: 0, evictedBytes: 0, remainingBytes: st.bytes };
        }
        return result;
      }
      return work();
    })();
    this.evictInFlight = run;
    run.finally(() => {
      if (this.evictInFlight === run) this.evictInFlight = undefined;
    }).catch(() => {});
    const result = await run;
    return { skipped, result };
  }

  private scheduleDeferredPrune(delayMs: number): void {
    if (this.closed || this.deferredPruneTimer) return;
    const waitMs = Math.max(20, Math.ceil(delayMs));
    this.deferredPruneTimer = setTimeout(() => {
      this.deferredPruneTimer = undefined;
      if (this.closed) return;
      void (async () => {
        const maxBytes = await this.effectiveMaxBytes();
        if (maxBytes === undefined || this.closed) return;
        const st = await this.stats();
        if (st.bytes <= maxBytes) return;
        const targetBytes = Math.floor(maxBytes * EVICT_TARGET_RATIO);
        await this.pruneTo(targetBytes, {
          protectWindowMs: this.protectWindowMs,
          skipIfBusy: true,
          scheduleFollowUp: true,
        });
      })().catch(() => {});
    }, waitMs);
  }

  /**
   * Evicts least-recently-used entries in bounded chunks until total cached bytes <= `targetBytes`,
   * or no evictable entries remain.
   */
  async pruneTo(
    targetBytes: number,
    options: { excludeKey?: string; protectWindowMs?: number; skipIfBusy?: boolean; scheduleFollowUp?: boolean } = {},
  ): Promise<PruneResult> {
    if (this.closed) return { evictedCount: 0, evictedBytes: 0, remainingBytes: 0 };
    const safeTarget = Math.max(0, Math.floor(targetBytes));
    const protectMs = options.protectWindowMs ?? 0;
    const excludeKey = options.excludeKey;

    const { skipped, result } = await this.runWithEvictLock(Boolean(options.skipIfBusy), async () => {
      await this.flushTouches();
      const cutoff = protectMs > 0 ? Date.now() - protectMs : Number.POSITIVE_INFINITY;
      let evictedCount = 0;
      let evictedBytes = 0;
      let remainingBytes = (await this.stats()).bytes;
      let nextEligibleAt: number | undefined;

      while (!this.closed && remainingBytes > safeTarget) {
        const chunk = await this.evictOneChunk(
          (currentBytes, chunkBytes) => currentBytes - chunkBytes <= safeTarget,
          cutoff,
          excludeKey,
          true,
        );
        evictedCount += chunk.evictedCount;
        evictedBytes += chunk.evictedBytes;
        remainingBytes = chunk.remainingBytes;
        nextEligibleAt = chunk.nextProtectedAccessedAt !== undefined && protectMs > 0
          ? chunk.nextProtectedAccessedAt + protectMs
          : undefined;
        if (chunk.evictedCount === 0) break;
      }

      if (
        !this.closed
        && options.scheduleFollowUp
        && remainingBytes > safeTarget
        && nextEligibleAt !== undefined
      ) {
        this.scheduleDeferredPrune(nextEligibleAt - Date.now() + 25);
      }
      return { evictedCount, evictedBytes, remainingBytes };
    });

    if (skipped && options.scheduleFollowUp && !this.closed) {
      this.scheduleDeferredPrune(50);
    }
    return result;
  }

  /** Emergency quota-recovery eviction: frees at least `bytesToFree` bytes regardless of protection window. */
  async pruneForSpace(bytesToFree: number, excludeKey?: string): Promise<PruneResult> {
    if (this.closed) return { evictedCount: 0, evictedBytes: 0, remainingBytes: 0 };
    const needed = Math.max(1, Math.floor(bytesToFree));
    const { result } = await this.runWithEvictLock(false, async () => {
      await this.flushTouches();
      let evictedCount = 0;
      let evictedBytes = 0;
      let remainingBytes = (await this.stats()).bytes;

      while (!this.closed && evictedBytes < needed && remainingBytes > 0) {
        const chunk = await this.evictOneChunk(
          (_currentBytes, chunkBytes) => evictedBytes + chunkBytes >= needed,
          Number.POSITIVE_INFINITY,
          excludeKey,
          false,
        );
        evictedCount += chunk.evictedCount;
        evictedBytes += chunk.evictedBytes;
        remainingBytes = chunk.remainingBytes;
        if (chunk.evictedCount === 0) break;
      }
      return { evictedCount, evictedBytes, remainingBytes };
    });
    return result;
  }

  private async evictOneChunk(
    stopPredicate: (startingBytes: number, chunkBytes: number) => boolean,
    accessCutoff: number,
    excludeKey?: string,
    respectPins = true,
  ): Promise<PruneResult & { nextProtectedAccessedAt?: number }> {
    const tx = this.db.transaction(["entries", "bodies", "meta"], "readwrite");
    const entries = tx.objectStore("entries");
    const bodies = tx.objectStore("bodies");
    const meta = tx.objectStore("meta");
    const byAccess = entries.index("byAccess");

    const [rawStats, rawPinned] = await Promise.all([meta.get("stats"), respectPins ? meta.get("pinned") : Promise.resolve(undefined)]);
    const statsRow = rawStats && rawStats.id === "stats" ? rawStats : undefined;
    const pinned = rawPinned && rawPinned.id === "pinned" ? new Set(rawPinned.keys) : undefined;
    const startCount = statsRow?.count ?? 0;
    const startBytes = statsRow?.bytes ?? 0;
    if (startCount === 0) {
      await tx.done;
      return { evictedCount: 0, evictedBytes: 0, remainingBytes: 0 };
    }

    let chunkCount = 0;
    let chunkBytes = 0;
    let nextProtectedAccessedAt: number | undefined;
    for (let cursor = await byAccess.openCursor(); cursor; cursor = await cursor.continue()) {
      const entry = cursor.value;
      if (entry.accessedAt > accessCutoff) {
        nextProtectedAccessedAt = entry.accessedAt;
        break;
      }
      if (excludeKey && entry.key === excludeKey) continue;
      if (pinned?.has(entry.key)) continue;

      await bodies.delete(entry.key);
      await cursor.delete();
      chunkCount++;
      chunkBytes += entry.bytes ?? 0;

      if (
        stopPredicate(startBytes, chunkBytes)
        || chunkCount >= EVICT_CHUNK_MAX_ENTRIES
        || chunkBytes >= EVICT_CHUNK_MAX_BYTES
      ) {
        break;
      }
    }

    const remainingCount = Math.max(0, startCount - chunkCount);
    const remainingBytes = Math.max(0, startBytes - chunkBytes);
    if (chunkCount > 0) {
      await meta.put({ id: "stats", count: remainingCount, bytes: remainingBytes });
    }
    await tx.done;
    return { evictedCount: chunkCount, evictedBytes: chunkBytes, remainingBytes, nextProtectedAccessedAt };
  }

  /** Enforces the currently configured budget immediately (manual "Prune now" or after lowering budget). */
  async pruneToBudget(protectWindowMs = 0): Promise<PruneResult> {
    const maxBytes = await this.effectiveMaxBytes();
    if (maxBytes === undefined) {
      const st = await this.stats();
      return { evictedCount: 0, evictedBytes: 0, remainingBytes: st.bytes };
    }
    return this.pruneTo(maxBytes, { protectWindowMs });
  }

  async stats(): Promise<{ count: number; bytes: number }> {
    if (this.closed) return { count: 0, bytes: 0 };
    const tx = this.db.transaction(["meta", "entries"]);
    const row = await tx.objectStore("meta").get("stats");
    if (row && row.id === "stats" && typeof row.count === "number" && typeof row.bytes === "number") {
      return { count: row.count, bytes: row.bytes };
    }
    let count = 0;
    let bytes = 0;
    for (let cursor = await tx.objectStore("entries").openCursor(); cursor; cursor = await cursor.continue()) {
      count++;
      bytes += cursor.value.bytes ?? 0;
    }
    return { count, bytes };
  }

  async clear(): Promise<void> {
    if (this.closed) return;
    await this.runWithEvictLock(false, async () => {
      if (this.closed) return { evictedCount: 0, evictedBytes: 0, remainingBytes: 0 };
      if (this.touchTimer) {
        clearTimeout(this.touchTimer);
        this.touchTimer = undefined;
      }
      if (this.deferredPruneTimer) {
        clearTimeout(this.deferredPruneTimer);
        this.deferredPruneTimer = undefined;
      }
      this.pendingTouches.clear();
      const tx = this.db.transaction(["entries", "bodies", "meta"], "readwrite");
      await tx.objectStore("entries").clear();
      await tx.objectStore("bodies").clear();
      await tx.objectStore("meta").clear();
      await tx.objectStore("meta").put({ id: "stats", count: 0, bytes: 0 });
      await tx.done;
      this.writeError = "";
      return { evictedCount: 0, evictedBytes: 0, remainingBytes: 0 };
    });
  }

  close(): void {
    if (this.closed) return;
    if (this.touchTimer) {
      clearTimeout(this.touchTimer);
      this.touchTimer = undefined;
    }
    if (this.deferredPruneTimer) {
      clearTimeout(this.deferredPruneTimer);
      this.deferredPruneTimer = undefined;
    }
    // Issue a best-effort synchronous-start flush transaction for pending touches before closing.
    if (this.pendingTouches.size > 0) {
      const batch = [...this.pendingTouches.entries()];
      this.pendingTouches.clear();
      try {
        const tx = this.db.transaction("entries", "readwrite");
        const store = tx.store;
        void Promise.all(
          batch.map(async ([key, ts]) => {
            const existing = await store.get(key);
            if (existing && ts > (existing.accessedAt ?? 0)) {
              await store.put({ ...existing, accessedAt: ts });
            }
          }),
        ).catch(() => {});
        tx.done.catch(() => {});
      } catch {}
    }
    this.closed = true;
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
