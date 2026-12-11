import {
  notifyLocalPrivacyQuotaCleared,
  notifyLocalPrivacyQuotaWarning,
} from "./ai-local-constants.ts";

export interface LocalChatStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export interface GuardableChatMessage {
  id?: string;
  body?: string;
  sender?: { bot?: boolean };
  attachments?: unknown[];
  metadata?: { model?: { id?: string } };
}


export const LOCAL_CHAT_HISTORY_STORAGE_KEY = "neurodesk.localAiHistory.v1";
const LOCAL_CHAT_SHARD_PREFIX = `${LOCAL_CHAT_HISTORY_STORAGE_KEY}:`;
const LOCAL_CHAT_SESSION_PREFIX = `${LOCAL_CHAT_SHARD_PREFIX}s:`;
const LOCAL_CHAT_LOCAL_PREFIX = `${LOCAL_CHAT_SESSION_PREFIX}l-`;
const LOCAL_CHAT_REVOKED_PREFIX = `${LOCAL_CHAT_SHARD_PREFIX}r:`;
const MAX_PERSISTED_LOCAL_IDS = 500;
const MAX_PERSISTED_SHARDS = 512;
const MAX_PERSISTED_LOCAL_SHARDS = 32;

let nextPrivacyWriterSeq = 0;
let lastPrivacyTimestamp = 0;
function nextPrivacyTimestamp(): number {
  const now = Date.now();
  // Step by 1/1024 ms (exact in IEEE-754 float64 at epoch-ms scale until year 2248) when multiple
  // writes land in the same wall millisecond, keeping bursts strictly FIFO without advancing
  // ahead of real wall time relative to other tabs!
  const next = now > lastPrivacyTimestamp ? now : lastPrivacyTimestamp + 1 / 1024;
  lastPrivacyTimestamp = next;
  return next;
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (
    e.name === "QuotaExceededError" ||
    e.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    e.code === 22 ||
    e.code === 1014
  ) {
    return true;
  }
  // Only fall back to `/quota/i` on unnamed/generic Error objects, NEVER on explicitly named
  // non-quota DOMExceptions such as `SecurityError` or `InvalidStateError`!
  const isGenericName = e.name === undefined || e.name === "" || e.name === "Error";
  return isGenericName && typeof e.message === "string" && /quota/i.test(e.message);
}

function createPrivacyWriterId(): string {
  nextPrivacyWriterSeq += 1;
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${nextPrivacyWriterSeq.toString(36)}-${rand}`;
}

interface PersistedLocalChatShard {
  updatedAt: number;
  localChatKeys: string[];
  localMessageIds: string[];
  remoteMessageIds: string[];
  /** Legacy/inline revocation field (still accepted on read); dedicated `:r:` shards are immortal. */
  revokedRemoteIds: string[];
}

interface PersistedLocalOnlyShard {
  updatedAt: number;
  localChatKeys: string[];
  localMessageIds: string[];
}

interface PersistedWriteOnceRemoteShard {
  updatedAt: number;
  remoteMessageIds: string[];
}

interface PersistedRevokedShard {
  updatedAt: number;
  revokedRemoteIds: string[];
}

function defaultChatStorage(): LocalChatStorageLike | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

function pushBoundedMru(list: string[], value: string, cap: number): boolean {
  return pushBoundedMruWithEviction(list, value, cap).changed;
}

function pushBoundedMruWithEviction(
  list: string[],
  value: string,
  cap: number,
): { changed: boolean; evicted: string[] } {
  if (!value) return { changed: false, evicted: [] };
  const idx = list.indexOf(value);
  if (idx >= 0 && idx === list.length - 1) return { changed: false, evicted: [] };
  if (idx >= 0) {
    list.splice(idx, 1);
  }
  list.push(value);
  let evicted: string[] = [];
  if (list.length > cap) {
    evicted = list.splice(0, list.length - cap);
  }
  return { changed: true, evicted };
}

function addUnique(list: string[], value: string): boolean {
  if (!value || list.includes(value)) return false;
  list.push(value);
  return true;
}

function parseStrictStringArrayField(value: unknown, fieldName: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`Malformed persisted local chat field: ${fieldName}`);
  }
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`Malformed persisted local chat entry in ${fieldName}`);
    }
  }
  return value;
}

/**
 * Surgically removes every top-level member matching `fieldName` from a valid JSON object string
 * without re-escaping remaining members (preserving literal unpaired surrogates or scientific-notation
 * numbers verbatim so the output is strictly shorter than `raw`).
 */
function stripJsonTopLevelField(raw: string, fieldName: string): string | null {
  const n = raw.length;
  let i = 0;
  const skipWs = () => {
    while (i < n && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\n" || raw[i] === "\r")) i += 1;
  };
  const scanString = (): number => {
    i += 1;
    while (i < n) {
      const ch = raw[i];
      if (ch === "\\") {
        i += 2;
      } else if (ch === '"') {
        i += 1;
        return i;
      } else {
        i += 1;
      }
    }
    return n;
  };
  const scanValue = (): void => {
    skipWs();
    if (i >= n) return;
    const ch = raw[i];
    if (ch === '"') {
      scanString();
      return;
    }
    if (ch === "{" || ch === "[") {
      let depth = 1;
      i += 1;
      while (i < n && depth > 0) {
        const c = raw[i];
        if (c === '"') {
          scanString();
        } else if (c === "{" || c === "[") {
          depth += 1;
          i += 1;
        } else if (c === "}" || c === "]") {
          depth -= 1;
          i += 1;
        } else {
          i += 1;
        }
      }
      return;
    }
    while (i < n && raw[i] !== "," && raw[i] !== "}" && raw[i] !== "]" && !/\s/.test(raw[i])) {
      i += 1;
    }
  };

  skipWs();
  if (raw[i] !== "{") return null;
  i += 1;
  const keptMembers: string[] = [];
  let removedAny = false;
  while (i < n) {
    skipWs();
    if (raw[i] === "}") {
      i += 1;
      break;
    }
    const memberStart = i;
    if (raw[i] !== '"') return null;
    const keyStart = i;
    const keyEnd = scanString();
    let parsedKey: unknown;
    try {
      parsedKey = JSON.parse(raw.slice(keyStart, keyEnd));
    } catch {
      return null;
    }
    skipWs();
    if (raw[i] !== ":") return null;
    i += 1;
    scanValue();
    const memberEnd = i;
    if (parsedKey === fieldName) {
      removedAny = true;
    } else {
      keptMembers.push(raw.slice(memberStart, memberEnd));
    }
    skipWs();
    if (raw[i] === ",") {
      i += 1;
    } else if (raw[i] === "}") {
      i += 1;
      break;
    } else {
      return null;
    }
  }
  if (!removedAny) return null;
  const result = `{${keptMembers.join(",")}}`;
  return result.length < raw.length ? result : null;
}

type StorageModeProbe = "none" | "sharded" | "single" | "error";

export interface LocalChatPrivacySnapshot {
  isLocalChat(chatKey: string | undefined): boolean;
  isMessageLocalOnly(
    chatKey: string | undefined,
    msg: GuardableChatMessage,
    isLocalProviderConfigId: (configId: string | undefined) => boolean,
  ): boolean;
}

/**
 * Fail-closed, cross-tab-safe persistent store for chat provenance:
 * - Default-deny with authorship-time positive remote provenance: a saved message is eligible for
 *   remote providers ONLY when its `id` was positively recorded as remote at authorship time AND
 *   is NOT marked local (and its `metadata.model.id` does not resolve to a local provider).
 *   Mutable `metadata.model.id` alone can NEVER admit a message, so editing a provider's type
 *   while keeping its config ID can never expose saved local prompts.
 * - Lock-free cross-tab disjoint shards + write-once remote shards + immortal revocation shards:
 *   - Local-only session shards (`:s:l-<writerId>`) hold only `localChatKeys` and `localMessageIds`.
 *   - Write-once remote shards (`:s:r-<writerId>-<seq>`) hold ONLY newly-granted remote IDs and are
 *     NEVER rewritten; repeat `markRemoteMessages()` calls for already-granted/seen IDs are no-ops,
 *     making pruned-grant resurrection impossible even across concurrent pruning races.
 *   - Immortal revocation shards (`:r:<writerId>`) store local overrides for any ID ever seen as
 *     remote, are NEVER pruned or garbage-collected, and are persisted BEFORE deleting any victim.
 * - Corrupt/unreadable/malformed storage fails closed: any read error, `length`/`key` throw,
 *   corrupt JSON, or malformed field immediately clears all disk-derived remote permissions
 *   without downgrading to the legacy single key.
 * - Zero-copy O(1) snapshots: `snapshot()` skips JSON parsing when raw storage strings are
 *   unchanged and returns a reusable zero-allocation lookup view over the backing `Set`s.
 */
export class LocalChatPrivacyStore {
  private readonly storage: LocalChatStorageLike | undefined;
  private readonly maxPersistedShards: number;
  private readonly writerId: string;
  private readonly localShardKey: string;
  private remoteWriteSeq = 0;
  private revokedWriteSeq = 0;
  private hasOwnLocalShardWrites = false;
  private ownLocalDirty = false;
  private hasOwnRevokedWrites = false;
  private ownRevokedDirty = false;
  private readonly persistedRevokedIds = new Set<string>();
  private readonly ownRevokedKeys = new Set<string>();
  private compactingInFlight = false;
  private quotaWarningEmitted = false;
  private everUsedShards = false;
  private lastDiskReadFailed = false;
  private readonly ownLocalState: PersistedLocalOnlyShard = {
    updatedAt: 0,
    localChatKeys: [],
    localMessageIds: [],
  };
  private readonly ownRevokedIds: string[] = [];
  // Tracks each successfully persisted write-once remote shard (`key -> grantedIds`) so pruning
  // any of them immediately clears those IDs from `sessionRemoteMsgSet` too.
  private readonly ownRemoteShards = new Map<string, string[]>();
  // Populated ONLY after `setItem` succeeds so transient write failures can retry on recovery,
  // while already-persisted grants remain strict no-ops and can never be resurrected.
  private readonly seenGrantedRemoteMsgSet = new Set<string>();
  private lastSingleRaw: string | null | undefined = undefined;
  private lastShardRaws = new Map<string, string | null>();
  private lastShardSnapshotInitialized = false;
  private diskLocalChatSet = new Set<string>();
  private diskLocalMsgSet = new Set<string>();
  private diskRemoteMsgSet = new Set<string>();
  private diskRawRemoteMsgSet = new Set<string>();
  private readonly seenDiskRemoteMsgSet = new Set<string>();
  // In-session provenance survives even when localStorage is unavailable or quota-exceeded.
  private readonly sessionLocalChatSet = new Set<string>();
  private readonly sessionLocalMsgSet = new Set<string>();
  private readonly sessionRemoteMsgSet = new Set<string>();
  // IDs whose persisted write-once remote shard was pruned/cleared from disk: never admitted or re-marked remote.
  private readonly prunedRemoteMsgSet = new Set<string>();

  private readonly boundSnapshot: LocalChatPrivacySnapshot = {
    isLocalChat: (chatKey) =>
      Boolean(chatKey && (this.diskLocalChatSet.has(chatKey) || this.sessionLocalChatSet.has(chatKey))),
    isMessageLocalOnly: (_chatKey, msg, isLocalProviderConfigId) => {
      const metaProviderId = msg.metadata?.model?.id;
      if (metaProviderId && isLocalProviderConfigId(metaProviderId)) {
        return true;
      }
      const msgId = msg.id;
      if (!msgId) {
        return true;
      }
      if (this.diskLocalMsgSet.has(msgId) || this.sessionLocalMsgSet.has(msgId)) {
        return true;
      }
      // Authorship-time positive remote provenance required: mutable metadata.model.id alone
      // can NEVER admit a message (provider config IDs can be edited from local to remote).
      if (this.diskRemoteMsgSet.has(msgId) || this.sessionRemoteMsgSet.has(msgId)) {
        return false;
      }
      return true;
    },
  };

  constructor(
    storage: LocalChatStorageLike | undefined = defaultChatStorage(),
    options?: { maxPersistedShards?: number },
  ) {
    this.storage = storage;
    const rawCap = options?.maxPersistedShards;
    this.maxPersistedShards =
      typeof rawCap === "number" && Number.isFinite(rawCap)
        ? Math.max(1, Math.floor(rawCap))
        : MAX_PERSISTED_SHARDS;
    this.writerId = createPrivacyWriterId();
    this.localShardKey = `${LOCAL_CHAT_SESSION_PREFIX}l-${this.writerId}`;
    this.refreshFromDisk();
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function" &&
      storage &&
      storage === defaultChatStorage()
    ) {
      window.addEventListener("storage", (ev) => {
        if (
          ev.key === null ||
          ev.key === LOCAL_CHAT_HISTORY_STORAGE_KEY ||
          ev.key.startsWith(LOCAL_CHAT_SHARD_PREFIX)
        ) {
          this.refreshFromDisk();
        }
      });
    }
  }

  private probeStorageMode(): StorageModeProbe {
    if (!this.storage) return "none";
    try {
      const hasLength = typeof this.storage.length === "number";
      const hasKey = typeof this.storage.key === "function";
      if (hasLength && hasKey) {
        this.everUsedShards = true;
        return "sharded";
      }
      // Once sharded mode (or a throwing getter) has been observed, NEVER downgrade to single-key fallback!
      if (this.everUsedShards) return "error";
      return "single";
    } catch {
      // Latch `everUsedShards = true` even on a throwing first probe so a subsequent `length === undefined`
      // can never downgrade to the legacy single key and bypass shard overrides.
      this.everUsedShards = true;
      return "error";
    }
  }

  private hasOwnLocalData(): boolean {
    return this.ownLocalState.localChatKeys.length > 0 || this.ownLocalState.localMessageIds.length > 0;
  }

  private parseShard(raw: string | null): PersistedLocalChatShard {
    if (raw === null) {
      return { updatedAt: 0, localChatKeys: [], localMessageIds: [], remoteMessageIds: [], revokedRemoteIds: [] };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid persisted local chat state");
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.updatedAt !== undefined && (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt))) {
      throw new Error("Malformed persisted local chat updatedAt");
    }
    const updatedAt = typeof obj.updatedAt === "number" ? obj.updatedAt : 0;
    const localChatKeys = parseStrictStringArrayField(obj.localChatKeys, "localChatKeys").slice(
      -MAX_PERSISTED_LOCAL_IDS,
    );
    const localMessageIds = parseStrictStringArrayField(obj.localMessageIds, "localMessageIds").slice(
      -MAX_PERSISTED_LOCAL_IDS,
    );
    const revokedRemoteIds = [
      ...new Set(parseStrictStringArrayField(obj.revokedRemoteIds, "revokedRemoteIds").filter((x) => x.length > 0)),
    ];
    const localIdSet = new Set<string>([...localMessageIds, ...revokedRemoteIds]);
    const remoteMessageIds = parseStrictStringArrayField(obj.remoteMessageIds, "remoteMessageIds")
      .filter((x) => !localIdSet.has(x))
      .slice(-MAX_PERSISTED_LOCAL_IDS);
    return { updatedAt, localChatKeys, localMessageIds, remoteMessageIds, revokedRemoteIds };
  }

  private parseRevokedShard(raw: string | null): PersistedRevokedShard {
    if (raw === null) return { updatedAt: 0, revokedRemoteIds: [] };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid persisted revocation shard");
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.updatedAt !== undefined && (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt))) {
      throw new Error("Malformed persisted revocation updatedAt");
    }
    const updatedAt = typeof obj.updatedAt === "number" ? obj.updatedAt : 0;
    const revokedRemoteIds = [
      ...new Set(parseStrictStringArrayField(obj.revokedRemoteIds, "revokedRemoteIds").filter((x) => x.length > 0)),
    ];
    return { updatedAt, revokedRemoteIds };
  }

  private evictPrunedOwnRemoteShards(presentKeys: ReadonlyMap<string, string | null>): void {
    for (const [key, ids] of [...this.ownRemoteShards.entries()]) {
      if (presentKeys.has(key)) continue;
      this.ownRemoteShards.delete(key);
      for (const id of ids) {
        this.sessionRemoteMsgSet.delete(id);
        this.prunedRemoteMsgSet.add(id);
      }
    }
  }

  private failClosedDiskRead(): void {
    this.diskRemoteMsgSet = new Set();
    this.lastShardRaws = new Map();
    this.lastShardSnapshotInitialized = false;
    this.lastSingleRaw = undefined;
    this.lastDiskReadFailed = true;
  }

  private refreshFromDisk(force = false): void {
    const mode = this.probeStorageMode();
    if (mode === "none") return;
    if (mode === "error") {
      this.failClosedDiskRead();
      return;
    }
    const storage = this.storage!;
    if (mode === "sharded") {
      const currentRaws = new Map<string, string | null>();
      try {
        const len = storage.length!;
        for (let i = 0; i < len; i++) {
          const k = storage.key!(i);
          if (k && (k === LOCAL_CHAT_HISTORY_STORAGE_KEY || k.startsWith(LOCAL_CHAT_SHARD_PREFIX))) {
            currentRaws.set(k, storage.getItem(k));
          }
        }
      } catch {
        // Storage read failed: immediately drop disk-derived remote permissions (fail closed).
        this.failClosedDiskRead();
        return;
      }

      if (!force && this.lastShardSnapshotInitialized && currentRaws.size === this.lastShardRaws.size) {
        let unchanged = true;
        for (const [k, v] of currentRaws) {
          if (!this.lastShardRaws.has(k) || this.lastShardRaws.get(k) !== v) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) return;
      }

      let anyCorrupt = false;
      const nextLocalChats = new Set<string>();
      const nextLocalMsgs = new Set<string>();
      const candidateRemoteMsgs = new Set<string>();
      for (const [key, raw] of currentRaws.entries()) {
        if (raw === null) continue;
        try {
          if (key.startsWith(LOCAL_CHAT_REVOKED_PREFIX)) {
            const rev = this.parseRevokedShard(raw);
            for (const m of rev.revokedRemoteIds) nextLocalMsgs.add(m);
          } else {
            const shard = this.parseShard(raw);
            for (const c of shard.localChatKeys) nextLocalChats.add(c);
            for (const m of shard.localMessageIds) nextLocalMsgs.add(m);
            for (const m of shard.revokedRemoteIds) nextLocalMsgs.add(m);
            for (const m of shard.remoteMessageIds) {
              candidateRemoteMsgs.add(m);
              this.seenDiskRemoteMsgSet.add(m);
            }
          }
        } catch {
          anyCorrupt = true;
        }
      }
      this.diskRawRemoteMsgSet = candidateRemoteMsgs;
      if (anyCorrupt) {
        for (const c of this.diskLocalChatSet) nextLocalChats.add(c);
        for (const m of this.diskLocalMsgSet) nextLocalMsgs.add(m);
        this.diskLocalChatSet = nextLocalChats;
        this.diskLocalMsgSet = nextLocalMsgs;
        // Any unreadable/corrupt/malformed shard could have held local overrides: clear ALL disk remote permissions.
        this.diskRemoteMsgSet = new Set();
        this.lastDiskReadFailed = true;
      } else {
        const nextRemoteMsgs = new Set<string>();
        for (const m of candidateRemoteMsgs) {
          if (!nextLocalMsgs.has(m)) nextRemoteMsgs.add(m);
        }
        this.diskLocalChatSet = nextLocalChats;
        this.diskLocalMsgSet = nextLocalMsgs;
        this.diskRemoteMsgSet = nextRemoteMsgs;
        this.lastDiskReadFailed = false;
      }
      this.lastShardRaws = currentRaws;
      this.lastShardSnapshotInitialized = true;
      // If any write-once remote shard persisted by this tab was pruned or cleared from disk,
      // immediately clear its IDs from `sessionRemoteMsgSet` too.
      this.evictPrunedOwnRemoteShards(currentRaws);
      return;
    }

    // Single-key fallback for minimal Storage mocks without `length`/`key(i)`.
    let raw: string | null;
    try {
      raw = storage.getItem(LOCAL_CHAT_HISTORY_STORAGE_KEY);
    } catch {
      this.failClosedDiskRead();
      return;
    }
    if (!force && raw === this.lastSingleRaw) return;
    try {
      const parsed = this.parseShard(raw);
      const localMsgs = new Set<string>([...parsed.localMessageIds, ...parsed.revokedRemoteIds]);
      this.diskLocalChatSet = new Set(parsed.localChatKeys);
      this.diskLocalMsgSet = localMsgs;
      this.diskRemoteMsgSet = new Set(parsed.remoteMessageIds);
      this.diskRawRemoteMsgSet = new Set(parsed.remoteMessageIds);
      for (const m of parsed.remoteMessageIds) this.seenDiskRemoteMsgSet.add(m);
      this.lastSingleRaw = raw;
      this.lastDiskReadFailed = false;
    } catch {
      // Corrupt/malformed persisted payload: clear disk-derived remote permissions (fail closed).
      this.diskRemoteMsgSet = new Set();
      this.lastSingleRaw = raw;
      this.lastDiskReadFailed = true;
    }
  }

  private needsRevokedPersist(): boolean {
    if (this.ownRevokedIds.length === 0) return false;
    if (this.ownRevokedDirty || !this.hasOwnRevokedWrites) return true;
    return this.ownRevokedIds.some((id) => !this.persistedRevokedIds.has(id) || !this.diskLocalMsgSet.has(id));
  }

  /**
   * Persists revocations to a brand-new **write-once immutable** `:r:w-<writerId>-<seq>` shard.
   * Because writers never mutate an existing `:r:w-*` key after creation, background compaction
   * can merge & delete older `:r:w-*` shards without any possibility of racing a concurrent write.
   */
  private persistRevokedShard(revokedIds?: readonly string[]): { ok: boolean; quotaError: boolean; writtenKey?: string } {
    if (!this.storage) return { ok: true, quotaError: false };
    const idsToWrite =
      revokedIds !== undefined
        ? [...new Set(revokedIds)]
        : this.ownRevokedIds.filter((id) => !this.persistedRevokedIds.has(id) || !this.diskLocalMsgSet.has(id));
    if (idsToWrite.length === 0) {
      if (revokedIds === undefined) this.ownRevokedDirty = false;
      return { ok: true, quotaError: false };
    }
    const key = `${LOCAL_CHAT_REVOKED_PREFIX}w-${this.writerId}-${++this.revokedWriteSeq}`;
    const payload: PersistedRevokedShard = {
      updatedAt: nextPrivacyTimestamp(),
      revokedRemoteIds: idsToWrite,
    };
    try {
      this.storage.setItem(key, JSON.stringify(payload));
      this.ownRevokedKeys.add(key);
      this.hasOwnRevokedWrites = true;
      for (const id of idsToWrite) {
        this.persistedRevokedIds.add(id);
        this.diskLocalMsgSet.add(id);
      }
      if (revokedIds === undefined && this.ownRevokedIds.every((id) => this.persistedRevokedIds.has(id))) {
        this.ownRevokedDirty = false;
      }
      if (revokedIds === undefined && !this.compactingInFlight && this.ownRevokedKeys.size > 16) {
        this.compactingInFlight = true;
        void this.compactRevocationShards()
          .catch(() => {})
          .finally(() => {
            this.compactingInFlight = false;
          });
      }
      return { ok: true, quotaError: false, writtenKey: key };
    } catch (err) {
      return { ok: false, quotaError: isQuotaExceededError(err) };
    }
  }

  private removeRemoteShardsContaining(revokedIds: ReadonlySet<string>): number {
    if (!this.storage || typeof this.storage.removeItem !== "function" || revokedIds.size === 0) return 0;
    let removed = 0;
    // First remove any of this tab's own write-once remote shards containing a revoked ID.
    for (const [key, ids] of [...this.ownRemoteShards.entries()]) {
      if (!ids.some((id) => revokedIds.has(id))) continue;
      try {
        this.storage.removeItem(key);
        this.ownRemoteShards.delete(key);
        for (const id of ids) {
          this.sessionRemoteMsgSet.delete(id);
          this.prunedRemoteMsgSet.add(id);
        }
        removed += 1;
      } catch {
        // Ignore removal errors.
      }
    }
    // Also remove any disk pure-remote shard (even from another tab) granting a revoked ID,
    // without touching shards that carry local overrides or when any shard is corrupt.
    if (this.probeStorageMode() !== "sharded") return removed;
    const storage = this.storage;
    let len: number;
    try {
      len = storage.length!;
    } catch {
      this.failClosedDiskRead();
      return removed;
    }
    const matchingPureRemote: Array<{ key: string; raw: string }> = [];
    const matchingShrinkableRecords: Array<{ key: string; raw: string; nextRaw: string }> = [];
    for (let i = 0; i < len; i++) {
      let k: string | null;
      try {
        k = storage.key!(i);
      } catch {
        this.failClosedDiskRead();
        return removed;
      }
      if (!k || k === this.localShardKey) continue;
      if (k.startsWith(LOCAL_CHAT_REVOKED_PREFIX)) {
        try {
          const raw = storage.getItem(k);
          if (raw !== null) this.parseRevokedShard(raw);
        } catch {
          return removed;
        }
        continue;
      }
      if (k !== LOCAL_CHAT_HISTORY_STORAGE_KEY && !k.startsWith(LOCAL_CHAT_SHARD_PREFIX)) continue;
      try {
        const raw = storage.getItem(k);
        if (raw === null) continue;
        const parsed = this.parseShard(raw);
        if (!parsed.remoteMessageIds.some((id) => revokedIds.has(id))) continue;
        const hasLocalData =
          parsed.localMessageIds.length > 0 ||
          parsed.revokedRemoteIds.length > 0 ||
          parsed.localChatKeys.length > 0;
        if (!hasLocalData) {
          matchingPureRemote.push({ key: k, raw });
        } else {
          // Emergency zero-quota rewrite: clear ALL `remoteMessageIds` while preserving ALL local
          // overrides (`localChatKeys`, `localMessageIds`, `revokedRemoteIds`). Writing zero remote
          // IDs is 100% confluent across concurrent writers (a later interleaved write can never
          // restore another writer's removed grant). If JSON.stringify would not shrink (for example,
          // literal unpaired surrogates in local IDs escaping to `\uD800`), fall back to surgical
          // top-level JSON member stripping so `nextRaw.length < raw.length` ALWAYS holds!
          const compact: Record<string, unknown> = {};
          if (parsed.localChatKeys.length > 0) compact.localChatKeys = parsed.localChatKeys;
          if (parsed.localMessageIds.length > 0) compact.localMessageIds = parsed.localMessageIds;
          if (parsed.revokedRemoteIds.length > 0) compact.revokedRemoteIds = parsed.revokedRemoteIds;
          const withoutTs = JSON.stringify(compact);
          let nextRaw = withoutTs;
          if (parsed.updatedAt !== 0) {
            const withTs = JSON.stringify({ updatedAt: parsed.updatedAt, ...compact });
            if (withTs.length < raw.length) nextRaw = withTs;
          }
          if (nextRaw.length >= raw.length) {
            const stripped = stripJsonTopLevelField(raw, "remoteMessageIds");
            if (stripped !== null) nextRaw = stripped;
          }
          matchingShrinkableRecords.push({ key: k, raw, nextRaw });
        }
      } catch {
        return removed;
      }
    }
    for (const m of matchingPureRemote) {
      try {
        if (storage.getItem(m.key) !== m.raw) continue;
        storage.removeItem!(m.key);
        removed += 1;
      } catch {
        // Ignore removal errors.
      }
    }
    for (const s of matchingShrinkableRecords) {
      try {
        if (storage.getItem(s.key) !== s.raw) continue;
        storage.setItem(s.key, s.nextRaw);
        removed += 1;
      } catch {
        // Never delete a record holding local overrides if `setItem` throws (e.g. SecurityError).
      }
    }
    return removed;
  }

  private maybeClearQuotaWarning(): void {
    if (this.quotaWarningEmitted && !this.needsRevokedPersist() && !this.ownLocalDirty) {
      this.quotaWarningEmitted = false;
      notifyLocalPrivacyQuotaCleared();
    }
  }

  private persistRevokedShardWithQuotaRetry(): boolean {
    if (!this.storage || this.ownRevokedIds.length === 0) return true;
    let freedAny = false;
    let sawQuota = false;
    let lastWasQuotaError = false;
    const maxEvictRounds = 5;
    for (let attempt = 0; attempt <= maxEvictRounds; attempt++) {
      const res = this.persistRevokedShard();
      if (res.ok) {
        if (freedAny) this.refreshFromDisk();
        this.maybeClearQuotaWarning();
        return true;
      }
      lastWasQuotaError = res.quotaError;
      if (res.quotaError) sawQuota = true;
      if (!res.quotaError || attempt === maxEvictRounds) break;
      // Non-recursive: evict only pure-remote shards (requiring zero quota) to free space for `:r:`.
      const freed = this.pruneExcessShards(undefined, undefined, 1 << attempt);
      if (freed > 0) freedAny = true;
      else break;
    }
    // Zero-quota fail-closed fallback (ONLY when the final failure was a quota error — never on SecurityError!):
    // remove pure-remote shards or clear remote grants from local-bearing records, then retry `:r:` once!
    if (lastWasQuotaError) {
      const removedGrants = this.removeRemoteShardsContaining(new Set(this.ownRevokedIds));
      if (removedGrants > 0) {
        freedAny = true;
        const retryRes = this.persistRevokedShard();
        if (retryRes.ok) {
          this.refreshFromDisk();
          this.maybeClearQuotaWarning();
          return true;
        }
        if (retryRes.quotaError) sawQuota = true;
      }
    }
    if (freedAny) this.refreshFromDisk();
    if (sawQuota && !this.quotaWarningEmitted) {
      this.quotaWarningEmitted = true;
      notifyLocalPrivacyQuotaWarning(
        "Browser storage quota is full: local-only revocation markers could not be saved across reloads (active session protection remains enforced).",
      );
    }
    return false;
  }

  private pruneExcessShards(
    protectedRemoteKey?: string,
    protectedRemoteIds?: readonly string[],
    forceEvictCount = 0,
  ): number {
    const mode = this.probeStorageMode();
    const storage = this.storage;
    if (mode !== "sharded" || !storage || typeof storage.removeItem !== "function") return 0;
    let len: number;
    try {
      len = storage.length!;
    } catch {
      this.failClosedDiskRead();
      return 0;
    }
    let anyCorrupt = false;
    let protectedRemoteCount = 0;
    let protectedLocalCount = 0;
    const otherRemoteShards: Array<{ key: string; raw: string; state: PersistedLocalChatShard }> = [];
    const otherLocalOnlyShards: Array<{ key: string; raw: string; state: PersistedLocalChatShard }> = [];
    let legacyState: PersistedLocalChatShard | null = null;
    for (let i = 0; i < len; i++) {
      let k: string | null;
      try {
        k = storage.key!(i);
      } catch {
        this.failClosedDiskRead();
        return 0;
      }
      if (!k) continue;
      if (k === this.localShardKey) {
        protectedLocalCount += 1;
        continue;
      }
      if (protectedRemoteKey && k === protectedRemoteKey) {
        protectedRemoteCount += 1;
        continue;
      }
      // Immortal revocation shards (`:r:*`) are NEVER pruned or deleted.
      if (k.startsWith(LOCAL_CHAT_REVOKED_PREFIX)) {
        try {
          const raw = storage.getItem(k);
          if (raw !== null) this.parseRevokedShard(raw);
        } catch {
          anyCorrupt = true;
        }
        continue;
      }
      if (k === LOCAL_CHAT_HISTORY_STORAGE_KEY) {
        try {
          legacyState = this.parseShard(storage.getItem(k));
        } catch {
          anyCorrupt = true;
        }
        continue;
      }
      if (!k.startsWith(LOCAL_CHAT_SHARD_PREFIX)) continue;
      try {
        const raw = storage.getItem(k);
        if (raw === null) continue;
        const parsed = this.parseShard(raw);
        if (k.startsWith(LOCAL_CHAT_LOCAL_PREFIX) && parsed.remoteMessageIds.length === 0) {
          otherLocalOnlyShards.push({ key: k, raw, state: parsed });
        } else {
          otherRemoteShards.push({ key: k, raw, state: parsed });
        }
      } catch {
        anyCorrupt = true;
      }
    }
    // Never delete shards while any shard is corrupt so fail-closed state & overrides stay intact.
    if (anyCorrupt) return 0;

    otherRemoteShards.sort((a, b) => a.state.updatedAt - b.state.updatedAt);
    otherLocalOnlyShards.sort((a, b) => a.state.updatedAt - b.state.updatedAt);

    // Count remote shards against `maxPersistedShards` independently of other tabs' `:s:l-*` local shards
    // (capping `:s:l-*` separately at `MAX_PERSISTED_LOCAL_SHARDS`), and under quota pressure prefer
    // evicting oldest remote shards first!
    const remoteBudgetExcess = Math.max(0, otherRemoteShards.length + protectedRemoteCount - this.maxPersistedShards);
    const localBudgetExcess = Math.max(0, otherLocalOnlyShards.length + protectedLocalCount - MAX_PERSISTED_LOCAL_SHARDS);
    const allCandidates = [...otherRemoteShards, ...otherLocalOnlyShards];
    if (remoteBudgetExcess === 0 && localBudgetExcess === 0 && forceEvictCount <= 0) {
      return 0;
    }

    // Map EVERY remote ID across protectedRemoteKey, legacy, and all candidates to its source keys.
    const remoteIdSources = new Map<string, Set<string>>();
    const addRemoteSources = (key: string, ids: readonly string[]) => {
      for (const id of ids) {
        let set = remoteIdSources.get(id);
        if (!set) {
          set = new Set<string>();
          remoteIdSources.set(id, set);
        }
        set.add(key);
      }
    };
    if (protectedRemoteKey && protectedRemoteIds) {
      addRemoteSources(protectedRemoteKey, protectedRemoteIds);
    }
    if (legacyState) addRemoteSources(LOCAL_CHAT_HISTORY_STORAGE_KEY, legacyState.remoteMessageIds);
    for (const c of allCandidates) addRemoteSources(c.key, c.state.remoteMessageIds);

    const collidingLocalIdsFor = (v: { key: string; state: PersistedLocalChatShard }): string[] => {
      const colliding: string[] = [];
      for (const localId of [...v.state.localMessageIds, ...v.state.revokedRemoteIds]) {
        const sources = remoteIdSources.get(localId);
        if (!sources) continue;
        for (const srcKey of sources) {
          if (srcKey !== v.key) {
            colliding.push(localId);
            break;
          }
        }
      }
      return colliding;
    };

    const isPureRemoteShard = (v: { state: PersistedLocalChatShard }): boolean =>
      v.state.localMessageIds.length === 0 &&
      v.state.revokedRemoteIds.length === 0 &&
      v.state.localChatKeys.length === 0;
    const pureRemoteCandidates = otherRemoteShards.filter(isPureRemoteShard);

    // Quota-pressure eviction path (`forceEvictCount > 0`): evict ONLY pure-remote shards (non-recursive,
    // never touching mixed or local-only shards or running budget-excess deletions during a quota retry!).
    if (forceEvictCount > 0) {
      const count = Math.min(pureRemoteCandidates.length, forceEvictCount);
      let removed = 0;
      for (let i = 0; i < count; i++) {
        const v = pureRemoteCandidates[i];
        try {
          if (storage.getItem(v.key) !== v.raw) continue;
          storage.removeItem(v.key);
          removed += 1;
        } catch {
          // Ignore removal errors.
        }
      }
      return removed;
    }

    // Post-write budget pruning (`forceEvictCount === 0`): enforce independent 512 remote / 32 local caps,
    // promoting any colliding local overrides to immortal `:r:` shards before deleting their source shard.
    const victimSet = new Set<{ key: string; raw: string; state: PersistedLocalChatShard }>();
    for (let i = 0; i < Math.min(remoteBudgetExcess, otherRemoteShards.length); i++) {
      victimSet.add(otherRemoteShards[i]);
    }
    for (let i = 0; i < Math.min(localBudgetExcess, otherLocalOnlyShards.length); i++) {
      victimSet.add(otherLocalOnlyShards[i]);
    }
    const victims = [...victimSet];

    const candidatePromotions: string[] = [];
    for (const v of victims) {
      for (const localId of collidingLocalIdsFor(v)) {
        if (!this.ownRevokedIds.includes(localId) && !candidatePromotions.includes(localId)) {
          candidatePromotions.push(localId);
        }
      }
    }

    // Persist promotions WITHOUT mutating `this.ownRevokedIds` on failure, so a quota-blocked
    // promotion on one shard never stalls deleting other zero-collision budget victims!
    if (candidatePromotions.length > 0) {
      if (this.persistRevokedShard(candidatePromotions).ok) {
        for (const id of candidatePromotions) addUnique(this.ownRevokedIds, id);
        if (this.ownRevokedIds.every((id) => this.persistedRevokedIds.has(id))) {
          this.ownRevokedDirty = false;
        }
      }
    }

    const retainedRevoked = new Set(this.ownRevokedIds);
    let removedCount = 0;
    for (const v of victims) {
      const unretained = collidingLocalIdsFor(v).some((id) => !retainedRevoked.has(id));
      if (unretained) continue;
      try {
        // Skip deletion if the owning tab concurrently modified this victim shard since inspection.
        if (storage.getItem(v.key) !== v.raw) continue;
        storage.removeItem(v.key);
        removedCount += 1;
      } catch {
        // Ignore removal errors; immortal revocations are already persisted in `:r:`.
      }
    }
    return removedCount;
  }

  private persistLocalAndRevokedShards(): void {
    if (!this.storage) return;
    // Always persist pending immortal revocations FIRST (with bounded quota retry & zero-quota fallback)
    // so revocations are never lost at full quota!
    if (this.needsRevokedPersist() && !this.persistRevokedShardWithQuotaRetry()) {
      return;
    }
    if (this.hasOwnLocalData()) {
      this.ownLocalState.updatedAt = nextPrivacyTimestamp();
      const serialized = JSON.stringify(this.ownLocalState);
      let wrote = false;
      let freedAny = false;
      let sawQuota = false;
      const maxEvictRounds = 4;
      for (let attempt = 0; attempt <= maxEvictRounds; attempt++) {
        try {
          this.storage.setItem(this.localShardKey, serialized);
          this.hasOwnLocalShardWrites = true;
          this.ownLocalDirty = false;
          wrote = true;
          break;
        } catch (err) {
          const isQuota = isQuotaExceededError(err);
          if (isQuota) sawQuota = true;
          if (!isQuota || attempt === maxEvictRounds) break;
          const freed = this.pruneExcessShards(undefined, undefined, 1 << attempt);
          if (freed > 0) freedAny = true;
          else break;
        }
      }
      if (!wrote) {
        if (freedAny) this.refreshFromDisk();
        if (sawQuota && !this.quotaWarningEmitted) {
          this.quotaWarningEmitted = true;
          notifyLocalPrivacyQuotaWarning(
            "Browser storage quota is full: local-only chat markers could not be saved across reloads (message revocations remain protected).",
          );
        }
        return;
      }
    }
    this.maybeClearQuotaWarning();
    this.pruneExcessShards();
    this.refreshFromDisk();
  }

  private persistWriteOnceRemoteShard(brandNewRemoteIds: readonly string[]): void {
    if (!this.storage || brandNewRemoteIds.length === 0) return;
    if (this.needsRevokedPersist() || this.ownLocalDirty) {
      this.persistLocalAndRevokedShards();
      if (this.needsRevokedPersist()) return;
    }
    const blocked = new Set<string>([
      ...this.sessionLocalMsgSet,
      ...this.diskLocalMsgSet,
      ...this.ownLocalState.localMessageIds,
      ...this.ownRevokedIds,
      ...this.prunedRemoteMsgSet,
    ]);
    const safeNewIds = brandNewRemoteIds.filter((id) => !blocked.has(id));
    if (safeNewIds.length === 0) return;

    this.remoteWriteSeq += 1;
    const remoteKey = `${LOCAL_CHAT_SESSION_PREFIX}r-${this.writerId}-${this.remoteWriteSeq}`;
    const payload: PersistedWriteOnceRemoteShard = {
      updatedAt: nextPrivacyTimestamp(),
      remoteMessageIds: safeNewIds,
    };
    const serialized = JSON.stringify(payload);
    let wrote = false;
    let freedAny = false;
    const maxEvictRounds = 4;
    for (let attempt = 0; attempt <= maxEvictRounds; attempt++) {
      try {
        this.storage.setItem(remoteKey, serialized);
        this.ownRemoteShards.set(remoteKey, [...safeNewIds]);
        for (const id of safeNewIds) {
          this.seenGrantedRemoteMsgSet.add(id);
        }
        wrote = true;
        break;
      } catch (err) {
        // Evict oldest shards ONLY on quota errors, and NEVER evict after the final attempt!
        if (!isQuotaExceededError(err) || attempt === maxEvictRounds) break;
        const freed = this.pruneExcessShards(remoteKey, safeNewIds, 1 << attempt);
        if (freed > 0) freedAny = true;
        else break;
      }
    }
    if (!wrote) {
      if (freedAny) this.refreshFromDisk();
      return;
    }
    this.pruneExcessShards(remoteKey, safeNewIds);
    this.refreshFromDisk();
  }

  private commitSingleKeyDelta(mutate: (latest: PersistedLocalChatShard) => boolean): void {
    if (!this.storage) return;
    let latest: PersistedLocalChatShard;
    try {
      const raw = this.storage.getItem(LOCAL_CHAT_HISTORY_STORAGE_KEY);
      latest = this.parseShard(raw);
    } catch {
      // Corrupt or unreadable single key: fail closed by dropping disk remote permissions and
      // recovering from known local markers + the current delta.
      this.failClosedDiskRead();
      latest = {
        updatedAt: Date.now(),
        localChatKeys: [...new Set([...this.diskLocalChatSet, ...this.sessionLocalChatSet])].slice(
          -MAX_PERSISTED_LOCAL_IDS,
        ),
        localMessageIds: [...new Set([...this.diskLocalMsgSet, ...this.sessionLocalMsgSet])].slice(
          -MAX_PERSISTED_LOCAL_IDS,
        ),
        remoteMessageIds: [],
        revokedRemoteIds: [...this.ownRevokedIds],
      };
    }
    if (!mutate(latest)) {
      this.diskLocalChatSet = new Set(latest.localChatKeys);
      this.diskLocalMsgSet = new Set([...latest.localMessageIds, ...latest.revokedRemoteIds]);
      this.diskRemoteMsgSet = new Set(latest.remoteMessageIds);
      return;
    }
    latest.updatedAt = Date.now();
    const serialized = JSON.stringify(latest);
    try {
      this.storage.setItem(LOCAL_CHAT_HISTORY_STORAGE_KEY, serialized);
      this.diskLocalChatSet = new Set(latest.localChatKeys);
      this.diskLocalMsgSet = new Set([...latest.localMessageIds, ...latest.revokedRemoteIds]);
      this.diskRemoteMsgSet = new Set(latest.remoteMessageIds);
      this.diskRawRemoteMsgSet = new Set(latest.remoteMessageIds);
      for (const m of latest.remoteMessageIds) this.seenGrantedRemoteMsgSet.add(m);
      this.lastSingleRaw = serialized;
      this.lastDiskReadFailed = false;
    } catch {
      // Quota/write failure still fails closed because unknown provenance defaults to local-only.
    }
  }

  markLocalChat(chatKey: string | undefined, messageIds: readonly string[] = []): void {
    // Update in-memory session state, ownLocalState, AND ownRevokedIds BEFORE probing storage so even
    // a transient storage probe error never loses a local override!
    let ownChanged = false;
    let revokedChanged = false;
    const evictedIds: string[] = [];

    if (chatKey) {
      this.sessionLocalChatSet.add(chatKey);
      ownChanged = pushBoundedMru(this.ownLocalState.localChatKeys, chatKey, MAX_PERSISTED_LOCAL_IDS) || ownChanged;
    }
    for (const id of messageIds) {
      if (!id) continue;
      const wasSessionRemote = this.sessionRemoteMsgSet.delete(id);
      this.sessionLocalMsgSet.add(id);
      if (
        wasSessionRemote ||
        this.seenGrantedRemoteMsgSet.has(id) ||
        this.diskRawRemoteMsgSet.has(id) ||
        this.seenDiskRemoteMsgSet.has(id) ||
        this.lastDiskReadFailed
      ) {
        revokedChanged = addUnique(this.ownRevokedIds, id) || revokedChanged;
      }
      const res = pushBoundedMruWithEviction(this.ownLocalState.localMessageIds, id, MAX_PERSISTED_LOCAL_IDS);
      if (res.changed) ownChanged = true;
      for (const evictedId of res.evicted) {
        evictedIds.push(evictedId);
        if (
          this.seenGrantedRemoteMsgSet.has(evictedId) ||
          this.diskRawRemoteMsgSet.has(evictedId) ||
          this.seenDiskRemoteMsgSet.has(evictedId) ||
          this.lastDiskReadFailed
        ) {
          revokedChanged = addUnique(this.ownRevokedIds, evictedId) || revokedChanged;
        }
      }
    }
    if (ownChanged) this.ownLocalDirty = true;
    if (revokedChanged) this.ownRevokedDirty = true;

    const mode = this.probeStorageMode();
    if (mode === "none") return;
    if (mode === "error") {
      // Storage probe failed: record all affected IDs in `ownRevokedIds` so the next successful write
      // persists their revocations, and clear disk-derived remote permissions.
      for (const id of messageIds) {
        if (id && addUnique(this.ownRevokedIds, id)) this.ownRevokedDirty = true;
      }
      for (const evictedId of evictedIds) {
        if (evictedId && addUnique(this.ownRevokedIds, evictedId)) this.ownRevokedDirty = true;
      }
      this.failClosedDiskRead();
      return;
    }
    if (mode === "sharded") {
      this.refreshFromDisk();
      for (const id of messageIds) {
        if (id && (this.diskRawRemoteMsgSet.has(id) || this.seenDiskRemoteMsgSet.has(id) || this.lastDiskReadFailed)) {
          revokedChanged = addUnique(this.ownRevokedIds, id) || revokedChanged;
        }
      }
      for (const evictedId of evictedIds) {
        if (
          evictedId &&
          (this.diskRawRemoteMsgSet.has(evictedId) || this.seenDiskRemoteMsgSet.has(evictedId) || this.lastDiskReadFailed)
        ) {
          revokedChanged = addUnique(this.ownRevokedIds, evictedId) || revokedChanged;
        }
      }
      if (revokedChanged) this.ownRevokedDirty = true;
      const needsLocalWrite =
        this.hasOwnLocalData() &&
        (ownChanged || this.ownLocalDirty || !this.hasOwnLocalShardWrites || !this.lastShardRaws.has(this.localShardKey));
      if (needsLocalWrite) this.ownLocalDirty = true;
      const needsRevokedWrite = this.needsRevokedPersist();
      if (needsLocalWrite || needsRevokedWrite) {
        this.persistLocalAndRevokedShards();
      }
      return;
    }
    this.commitSingleKeyDelta((latest) => {
      let changed = false;
      if (chatKey) {
        changed = pushBoundedMru(latest.localChatKeys, chatKey, MAX_PERSISTED_LOCAL_IDS) || changed;
      }
      for (const id of messageIds) {
        if (!id) continue;
        const rIdx = latest.remoteMessageIds.indexOf(id);
        if (rIdx >= 0) {
          latest.remoteMessageIds.splice(rIdx, 1);
          changed = true;
        }
        changed = pushBoundedMru(latest.localMessageIds, id, MAX_PERSISTED_LOCAL_IDS) || changed;
      }
      for (const revId of this.ownRevokedIds) {
        const rIdx = latest.remoteMessageIds.indexOf(revId);
        if (rIdx >= 0) {
          latest.remoteMessageIds.splice(rIdx, 1);
          changed = true;
        }
        changed = addUnique(latest.revokedRemoteIds, revId) || changed;
      }
      return changed;
    });
  }

  markRemoteMessages(messageIds: readonly string[]): void {
    this.refreshFromDisk();
    const brandNewRemoteIds: string[] = [];
    const batchSeen = new Set<string>();
    for (const id of messageIds) {
      if (!id || batchSeen.has(id)) continue;
      batchSeen.add(id);
      if (this.prunedRemoteMsgSet.has(id)) {
        this.sessionRemoteMsgSet.delete(id);
        continue;
      }
      if (this.sessionLocalMsgSet.has(id) || this.diskLocalMsgSet.has(id) || this.ownRevokedIds.includes(id)) {
        this.sessionRemoteMsgSet.delete(id);
        this.sessionLocalMsgSet.add(id);
        continue;
      }
      // Repeat marks for IDs already persisted on this tab or observed on disk are strict no-ops so
      // another tab's pruned grant or our own pruned write-once shard can NEVER be resurrected.
      // (IDs that failed a transient `setItem` are NOT in `seenGrantedRemoteMsgSet` and can retry!)
      if (
        this.seenGrantedRemoteMsgSet.has(id) ||
        this.diskRawRemoteMsgSet.has(id) ||
        this.seenDiskRemoteMsgSet.has(id)
      ) {
        continue;
      }
      this.sessionRemoteMsgSet.add(id);
      brandNewRemoteIds.push(id);
    }
    if (brandNewRemoteIds.length === 0) {
      if ((this.needsRevokedPersist() || this.ownLocalDirty) && this.probeStorageMode() === "sharded") {
        this.persistLocalAndRevokedShards();
      }
      return;
    }
    const mode = this.probeStorageMode();
    if (mode === "none") return;
    if (mode === "error") {
      this.failClosedDiskRead();
      return;
    }
    if (mode === "sharded") {
      this.persistWriteOnceRemoteShard(brandNewRemoteIds);
      return;
    }
    this.commitSingleKeyDelta((latest) => {
      const latestLocal = new Set<string>([
        ...latest.localMessageIds,
        ...latest.revokedRemoteIds,
        ...this.ownRevokedIds,
      ]);
      let changed = false;
      for (const revId of this.ownRevokedIds) {
        const rIdx = latest.remoteMessageIds.indexOf(revId);
        if (rIdx >= 0) {
          latest.remoteMessageIds.splice(rIdx, 1);
          changed = true;
        }
        changed = addUnique(latest.revokedRemoteIds, revId) || changed;
      }
      for (const id of brandNewRemoteIds) {
        if (latestLocal.has(id)) {
          this.sessionRemoteMsgSet.delete(id);
          this.sessionLocalMsgSet.add(id);
          continue;
        }
        changed = pushBoundedMru(latest.remoteMessageIds, id, MAX_PERSISTED_LOCAL_IDS) || changed;
      }
      return changed;
    });
  }

  /**
   * Safely compacts accumulated write-once `:r:w-*` revocation shards into a brand-new immutable
   * `:r:w-<writerId>-<seq>` shard while holding an exclusive Web Lock (`neurodesk.localAiHistory.compact-revoked`).
   * - Never runs if Web Locks are unavailable or another tab holds the compaction lock.
   * - Aborts cleanly without deleting anything if ANY shard on disk is corrupt/unreadable.
   * - Because revocation writers NEVER mutate an existing `:r:w-*` key after creation (and legacy
   *   mutable `:r:<non-w>` shards are merged without ever being deleted), concurrent revocations in
   *   other tabs always land on fresh keys outside the snapshot and cannot be lost during compaction.
   */
  async compactRevocationShards(opts?: {
    minShardCount?: number;
    lockManager?: {
      request: <T>(
        name: string,
        options: { mode: "exclusive"; ifAvailable: true },
        cb: (lock: unknown | null) => Promise<T> | T,
      ) => Promise<T>;
    };
  }): Promise<{ compacted: number; retainedIds: number; skippedReason?: string }> {
    const mode = this.probeStorageMode();
    const storage = this.storage;
    if (mode !== "sharded" || !storage || typeof storage.removeItem !== "function") {
      return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "not-sharded" };
    }
    const lockManager =
      opts?.lockManager ??
      (typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function"
        ? (navigator.locks as unknown as NonNullable<NonNullable<typeof opts>["lockManager"]>)
        : undefined);
    if (!lockManager) {
      return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "no-web-locks" };
    }
    const minShardCount = Math.max(2, Math.trunc(opts?.minShardCount ?? 16));
    const writeOncePrefix = `${LOCAL_CHAT_REVOKED_PREFIX}w-`;
    return await lockManager.request(
      "neurodesk.localAiHistory.compact-revoked",
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (!lock) {
          return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "lock-busy" };
        }
        let len: number;
        try {
          len = storage.length!;
        } catch {
          this.failClosedDiskRead();
          return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "corrupt-or-error" };
        }
        const writeOnceRevoked: Array<{ key: string; raw: string; ids: string[] }> = [];
        const legacyRevokedIds: string[] = [];
        for (let i = 0; i < len; i++) {
          let k: string | null;
          try {
            k = storage.key!(i);
          } catch {
            this.failClosedDiskRead();
            return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "corrupt-or-error" };
          }
          if (!k) continue;
          if (k === LOCAL_CHAT_HISTORY_STORAGE_KEY) {
            try {
              const raw = storage.getItem(k);
              if (raw !== null) this.parseShard(raw);
            } catch {
              return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "corrupt-or-error" };
            }
            continue;
          }
          if (!k.startsWith(LOCAL_CHAT_SHARD_PREFIX)) continue;
          if (k.startsWith(LOCAL_CHAT_REVOKED_PREFIX)) {
            try {
              const raw = storage.getItem(k);
              if (raw === null) continue;
              const parsed = this.parseRevokedShard(raw);
              if (k.startsWith(writeOncePrefix)) {
                writeOnceRevoked.push({ key: k, raw, ids: parsed.revokedRemoteIds });
              } else {
                // Legacy mutable `:r:<writer>` shard: include its IDs in the compacted shard, never delete it.
                for (const id of parsed.revokedRemoteIds) addUnique(legacyRevokedIds, id);
              }
            } catch {
              return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "corrupt-or-error" };
            }
            continue;
          }
          try {
            const raw = storage.getItem(k);
            if (raw !== null) this.parseShard(raw);
          } catch {
            return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "corrupt-or-error" };
          }
        }
        if (writeOnceRevoked.length <= minShardCount) {
          return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "below-threshold" };
        }
        const mergedIds = [...this.ownRevokedIds];
        for (const id of legacyRevokedIds) addUnique(mergedIds, id);
        for (const r of writeOnceRevoked) {
          for (const id of r.ids) addUnique(mergedIds, id);
        }
        if (mergedIds.length === 0) {
          let removed = 0;
          for (const r of writeOnceRevoked) {
            try {
              if (storage.getItem(r.key) !== r.raw) continue;
              storage.removeItem!(r.key);
              this.ownRevokedKeys.delete(r.key);
              removed += 1;
            } catch {}
          }
          this.refreshFromDisk();
          return { compacted: removed, retainedIds: 0 };
        }
        const writeRes = this.persistRevokedShard(mergedIds);
        if (!writeRes.ok || !writeRes.writtenKey) {
          return { compacted: 0, retainedIds: this.ownRevokedIds.length, skippedReason: "write-failed" };
        }
        for (const id of mergedIds) addUnique(this.ownRevokedIds, id);
        this.ownRevokedDirty = false;
        let removed = 0;
        for (const r of writeOnceRevoked) {
          if (r.key === writeRes.writtenKey) continue;
          try {
            if (storage.getItem(r.key) !== r.raw) continue;
            storage.removeItem!(r.key);
            this.ownRevokedKeys.delete(r.key);
            removed += 1;
          } catch {
            // Keep source shard if removal fails; merged write-once shard already contains all IDs.
          }
        }
        this.refreshFromDisk();
        return { compacted: removed, retainedIds: mergedIds.length };
      },
    );
  }

  /** Refreshes from storage once (zero JSON parses when unchanged) and returns a zero-copy O(1) lookup view. */
  snapshot(): LocalChatPrivacySnapshot {
    this.refreshFromDisk();
    return this.boundSnapshot;
  }

  isLocalChat(chatKey: string | undefined): boolean {
    return this.snapshot().isLocalChat(chatKey);
  }

  isMessageLocalOnly(
    chatKey: string | undefined,
    msg: GuardableChatMessage,
    isLocalProviderConfigId: (configId: string | undefined) => boolean,
  ): boolean {
    return this.snapshot().isMessageLocalOnly(chatKey, msg, isLocalProviderConfigId);
  }
}
