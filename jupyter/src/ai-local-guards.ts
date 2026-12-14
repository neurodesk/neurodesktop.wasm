import {
  BROWSER_LOCAL_PROVIDER_ID,
  isBrowserLocalLanguageModel,
  isKnownLocalProviderId,
  isManagerLocalConsentBound,
  isRemoteModelDispatchedForSignal,
  makeAbortError,
  markExplicitManagerProviderOverride,
  markImplicitLocalManagerProvider,
  setManagerLocalConsentBound,
  ZERO_EGRESS_LOCAL_TOOL_NAMES,
} from "./ai-local-constants.ts";
import {
  LocalChatPrivacyStore,
  type GuardableChatMessage,
  type LocalChatPrivacySnapshot,
  type LocalChatStorageLike,
} from "./ai-local-privacy.ts";

// Local helpers keep minified eager chunk references compact (zero behavior change).
const LOCAL_ID = BROWSER_LOCAL_PROVIDER_ID;
const isLocalBound = isManagerLocalConsentBound;
const setLocalBound = setManagerLocalConsentBound;
const isLocalModelFn = isBrowserLocalLanguageModel;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const isFn = <T>(v: T): v is Extract<T, (...args: any[]) => any> => Boolean(v && typeof v === "function");
const isStr = (v: unknown): v is string => typeof v === "string";
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isObj = <T>(v: T): v is Extract<NonNullable<T>, object> => Boolean(v && typeof v === "object");
const isArr = Array.isArray;
const toJson = JSON.stringify;
const safeJson = (v: unknown): string | undefined => {
  try {
    return toJson(v);
  } catch {
    return undefined;
  }
};
const getActive = (m?: GuardableAgentManager | null): string | undefined => m?.activeProvider;
const getSm = (x?: { _settingsModel?: GuardableAgentManager["_settingsModel"] } | null) =>
  x?._settingsModel;
const getCfg = (m?: GuardableAgentManager | null) => m?._agentConfig;
const getProv = (sm?: GuardableAgentManager["_settingsModel"] | null, id?: unknown) =>
  isNonEmptyStr(id) ? sm?.getProvider?.(id) : undefined;
const getBridge = (m?: GuardableAgentManager | null): ManagerPrivacyBridge | undefined =>
  m ? managerPrivacyBridges.get(m) : undefined;
const getHist = (m?: GuardableAgentManager | null) => m?._history;
const proxyWith = <T extends object>(
  obj: T,
  onGet: (target: T, prop: string | symbol) => { value: unknown } | undefined,
  onSet?: (target: T, prop: string | symbol, value: unknown) => boolean | undefined,
): T =>
  new Proxy(obj, {
    get(target, prop) {
      const hit = onGet(target, prop);
      if (hit) return hit.value;
      const v = Reflect.get(target, prop, target);
      return isFn(v) ? v.bind(target) : v;
    },
    set(target, prop, value) {
      const handled = onSet?.(target, prop, value);
      return handled !== undefined ? handled : Reflect.set(target, prop, value, target);
    },
  });
const wrapMethod = <T extends object, K extends keyof T>(
  obj: T,
  method: K,
  fn: T[K],
): T => proxyWith(obj, (t, p) => (p === method && isFn(t[method]) ? { value: fn } : undefined));
const emitAgentError = (mgr: GuardableAgentManager | null | undefined, msg: string): void => {
  mgr?._agentEvent?.emit?.({ type: "error", data: { error: new Error(msg) } });
};

/** Structural contract for Jupyternaut `AgentManager` used by the zero-egress runtime guard. */
export interface GuardableAgentManager {
  activeProvider?: string;
  selectedAgentTools?: Record<string, unknown>;
  _history?: unknown[];
  _settingsModel?: {
    config?: { defaultProvider?: string };
    getProvider?: (id?: string) => { id?: string; provider?: string } | null | undefined;
  };
  _agentConfig?: {
    model?: unknown;
    providerInfo?: { id?: string } | null;
    tools?: Record<string, unknown>;
    shouldUseTools?: boolean;
  } | null;
  _agent?: {
    stream?: (args: { messages?: unknown[]; [key: string]: unknown }) => Promise<unknown>;
  } | null;
  _agentEvent?: {
    emit?: (event: { type: string; data?: unknown }) => void;
  } | null;
  _createModel?: () => Promise<unknown>;
  _prepareAgentConfig?: (...args: unknown[]) => Promise<void>;
  _buildRuntimeTools?: (options: {
    providerInfo?: { id?: string } | null;
    customSettings?: unknown;
    functionTools?: Record<string, unknown>;
    includeProviderTools?: boolean;
  }) => Record<string, unknown>;
  _rebuildAgent?: () => void;
  _handleApprovalRequest?: (
    part: { approvalId?: string; toolCall?: { toolCallId?: string; toolName?: string } },
    result: {
      approvalProcessed?: boolean;
      aborted?: boolean;
      approvalResponse?: {
        role?: string;
        content?: Array<{ type?: string; approvalId?: string; approved?: boolean }>;
      };
    },
  ) => Promise<void>;
  setActiveProvider?: (provider: string) => Promise<void> | void;
  setHistory?: (messages: unknown[]) => void;
  clearHistory?: () => Promise<void>;
  textResponse?: (messages: Array<{ role: string; content: unknown }>) => Promise<string>;
  generateResponse?: (message: unknown) => Promise<unknown>;
  stopStreaming?: (reason?: string) => void;
  approveToolCall?: (toolCallId: string, reason?: string) => void;
  rejectToolCall?: (toolCallId: string, reason?: string) => void;
  initializeAgent?: (mcpTools?: Record<string, unknown>) => Promise<void>;
}

/** Structural contract for Jupyternaut `AgentManagerFactory` used by the zero-egress runtime guard. */
export interface GuardableAgentManagerFactory {
  createAgent?: (...args: unknown[]) => GuardableAgentManager;
  _agentManagers?: GuardableAgentManager[];
}

export interface ZeroEgressGuardDeps {
  getLocalTool: (name: string) => unknown;
  allowedToolNames?: ReadonlySet<string>;
}

export interface ZeroEgressFactoryGuardHandle {
  attached: boolean;
  hasUnguardedManager: () => boolean;
}


export interface GuardableChatModel {
  id?: string;
  name?: string;
  ready?: Promise<unknown>;
  messages?: readonly GuardableChatMessage[];
  sendMessage?: (...args: unknown[]) => Promise<string | null | undefined> | string | null | undefined;
  disposed?: {
    connect?: (slot: () => void) => void;
    disconnect?: (slot: () => void) => void;
  };
}

export interface GuardablePersona {
  model?: GuardableChatModel;
  _model?: GuardableChatModel;
  agentManager?: GuardableAgentManager;
  _agent?: GuardableAgentManager;
  _streamingMessage?: Map<string, { id?: string }>;
  _currentModelKey?: string;
  _settingsModel?: {
    config?: { defaultProvider?: string };
    getProvider?: (id?: string) => { id?: string; provider?: string } | null | undefined;
  };
  dispose?: () => void;
  _respond?: (
    messageId: string,
    body: string,
    attachments?: unknown[],
    provider?: string,
  ) => Promise<void>;
  _syncHistory?: (messageId: string) => Promise<void>;
  _rebuildHistory?: (messages?: readonly GuardableChatMessage[]) => Promise<void>;
  _handleMessageStart?: (event: { type?: string; data?: { messageId?: string } }) => Promise<void> | void;
  _handleToolCallStart?: (event: { type?: string; data?: { callId?: string } }) => Promise<void> | void;
  _handleToolCallComplete?: (event: { type?: string; data?: { callId?: string } }) => Promise<void> | void;
}

export interface GuardablePersonaRegistry {
  personaAdded?: {
    connect: (slot: (sender: unknown, persona: GuardablePersona) => void) => void;
  };
  _personas?: Map<unknown, GuardablePersona>;
}

interface LocalTurnGuardContext {
  readonly id?: string;
  readonly b: string;
  readonly br?: ManagerPrivacyBridge;
  readonly loc: boolean;
  readonly rk?: string;
  readonly ce?: number;
  readonly ss?: number;
  hit: boolean;
  st: boolean;
  ds: boolean;
  chk?: () => boolean;
  blk: boolean;
  px: boolean;
  readonly onS?: () => void;
  readonly onE?: () => void;
}

interface ManagerPrivacyBridge {
  t: () => void;
  rt: <T>(fn: () => T) => T;
  ct: (messages: unknown[], trustedRemote: boolean, directAnchors?: ReadonlyMap<number, number>) => void;
  di: (trustedRemote: boolean) => Set<number>;
  od: (fn: (ds: number) => void) => () => void;
  ap: (getCandidates: () => readonly LocalTurnGuardContext[]) => () => void;
  gt: (turn: LocalTurnGuardContext, message: unknown) => Promise<unknown>;
  te: () => boolean;
  eo: (eventKey: string) => { l: boolean; ce: number; ds?: number } | undefined;
  cs: () => { ce: number; cc: number; ss: number; pc: boolean; gs: number; ad: boolean; hs: number };
  oc: (fn: () => void) => () => void;
}

const guardedAgentManagers = new WeakSet<object>();
const managerPrivacyBridges = new WeakMap<object, ManagerPrivacyBridge>();
const personaUnguardedTurnState = new WeakMap<
  object,
  {
    p: LocalTurnGuardContext | undefined;
    q: Array<() => readonly LocalTurnGuardContext[]>;
  }
>();

function messageMatchesTurnBody(message: unknown, body: string): boolean {
  if (!body) return false;
  if (isStr(message)) return message === body;
  if (isArr(message)) {
    return message.some(
      (part) => isObj(part) && (part as { text?: unknown }).text === body,
    );
  }
  if (isObj(message)) {
    const m = message as { body?: unknown; text?: unknown; content?: unknown };
    if (m.body === body || m.text === body || m.content === body) return true;
  }
  return false;
}

function makeAmbiguousImplicitTurnGuard(
  matchingCandidates: readonly LocalTurnGuardContext[],
): LocalTurnGuardContext {
  const anyLocal = matchingCandidates.some((t) => t.loc);
  let hit = false;
  return {
    b: "",
    loc: anyLocal,
    get hit() {
      return hit;
    },
    set hit(value: boolean) {
      hit = value;
      if (value) {
        for (const c of matchingCandidates) {
          c.hit = true;
        }
      }
    },
    st: false,
    ds: false,
    blk: false,
    px: false,
  };
}

function resolveImplicitTurnFromPools(
  pools: ReadonlyArray<() => readonly LocalTurnGuardContext[]>,
  message: unknown,
): LocalTurnGuardContext | undefined {
  const allCandidates: LocalTurnGuardContext[] = [];
  for (const getPool of pools) {
    for (const t of getPool()) {
      if (!t.px && !t.st) {
        allCandidates.push(t);
      }
    }
  }
  if (allCandidates.length === 0) return undefined;
  const bodyMatches = allCandidates.filter((t) => messageMatchesTurnBody(message, t.b));
  if (bodyMatches.length === 1) return bodyMatches[0];
  if (bodyMatches.length > 1) {
    // Ambiguous match across multiple pending turns: enforce fail-closed local guard WITHOUT
    // consuming (`generationStarted = true`) any real persona's turn!
    return makeAmbiguousImplicitTurnGuard(bodyMatches);
  }
  if (allCandidates.length === 1) return allCandidates[0];
  // Ambiguous multi-turn fallback with no body match: fail closed WITHOUT consuming real turns!
  return makeAmbiguousImplicitTurnGuard(allCandidates);
}
const guardedAgentFactories = new WeakMap<object, ZeroEgressFactoryGuardHandle>();
const guardedPersonas = new WeakSet<object>();
const guardedPersonaRegistries = new WeakSet<object>();
const managerLocalProviderIds = new WeakMap<object, Set<string>>();

const recordManagerLocalProviderId = (mgr: object, id: unknown): void => {
  if (!isNonEmptyStr(id)) return;
  let set = managerLocalProviderIds.get(mgr);
  if (!set) {
    set = new Set<string>();
    managerLocalProviderIds.set(mgr, set);
  }
  set.add(id);
};


interface AgentBuildSnapshot {
  k: string | undefined;
  p: string | undefined;
  m: unknown;
  l: boolean;
  b: boolean;
  t: Record<string, unknown>;
}

interface ActiveGeneration {
  readonly m: unknown;
  readonly t?: LocalTurnGuardContext;
  readonly loc: boolean;
  readonly rk?: string;
  readonly ce: number;
  readonly ds?: number;
  readonly sn: Set<unknown>;
  u?: unknown;
  s: boolean;
  blk: boolean;
}
const blockGen = (g: ActiveGeneration): void => {
  g.blk = true;
  if (g.t) g.t.blk = true;
};
const K_CTRL = "_controller";
const K_TA = "tool-approval-request";
const K_TAR = "tool-approval-response";

const agentConfigEndpointKeys = new WeakMap<object, string>();

interface ApprovalBinding {
  c?: string;
  n: string;
  i: unknown;
  p: string | undefined;
  l: boolean;
}

const isRemoteSnapshot = (s: AgentBuildSnapshot): boolean =>
  Boolean(s.p && s.p !== LOCAL_ID) ||
  (s.m !== undefined && !s.l);

const getLiveProviderCfg = (
  mgr: GuardableAgentManager | null | undefined,
  id: unknown = getActive(mgr),
): { id?: string; provider?: string } | null | undefined => getProv(getSm(mgr), id);

const getRemoteEndpointKey = (
  mgr: GuardableAgentManager | null | undefined,
  id: unknown = getActive(mgr),
): string | undefined => {
  const cfg = getLiveProviderCfg(mgr, id) as
    | {
        id?: string;
        provider?: string;
        model?: string;
        baseURL?: string;
        baseUrl?: string;
        customSettings?: unknown;
      }
    | null
    | undefined;
  if (!cfg || !isNonEmptyStr(id) || cfg.provider === LOCAL_ID) return undefined;
  return toJson([
    id,
    cfg.provider ?? "",
    cfg.model ?? "",
    cfg.baseURL ?? cfg.baseUrl ?? "",
    cfg.customSettings ?? null,
  ]);
};

const BLOCKED_REMOTE_CHAT = "Blocked remote chat dispatch";
const REMOTE_OPT_IN_MSG = "Neurodesk Local chat requires explicit Remote opt-in.";
const APPROVAL_CHANGED_MSG = "Tool implementation or provider changed while approval was pending.";
const LOCAL_SWITCHED_MSG = "Switched provider before a Neurodesk Local zero-egress prompt started.";
const PROVIDER_SWITCHED_MSG = "Provider switched before response started.";
const NO_PROVIDER_MSG = "Failed to initialize agent. Please configure your AI settings first.";

/**
 * Installs runtime zero-egress enforcement, per-stream approval-implementation binding,
 * bidirectional model-identity verification, non-aborting local-history isolation, and
 * cross-provider turn abort protection on a Jupyternaut `AgentManager`:
 * 1. Filters `_buildRuntimeTools` for `Neurodesk Local` so `this._agent.tools` contains ONLY
 *    allowlisted local `IToolRegistry` implementations verified by exact object identity.
 * 2. Verifies BOTH directions of model/provider agreement (`isLocalModelFn(model)`
 *    vs `providerInfo.id === LOCAL_ID`) so async provider-switch races never
 *    stream through a mismatched model or MCP tool map.
 * 3. Freezes `{ providerId, model, isLocalModel, tools }` at `this._agent` build time, reads
 *    `streamResult.stream` once (zero unused SDK tees), binds every `tool-approval-request`
 *    to that stream's immutable snapshot, and enforces AI SDK 7.1.4's final-tool-message
 *    completion rules with strict `toolCallId` equality (including empty-string IDs).
 * 4. Aborts an in-flight `Neurodesk Local` turn on provider switch and isolates local-origin
 *    messages from remote `generateResponse` / `textResponse` turns WITHOUT calling `setHistory`
 *    mid-turn (preserving multi-turn context for post-switch remote turns).
 */
export function installZeroEgressAgentManagerGuard(
  manager: GuardableAgentManager | null | undefined,
  deps: ZeroEgressGuardDeps,
): boolean {
  if (!isObj(manager)) return false;
  if (guardedAgentManagers.has(manager)) return true;
  if (!isFn(manager._buildRuntimeTools) || !isFn(manager._rebuildAgent)) {
    return false;
  }
  guardedAgentManagers.add(manager);

  const allowedNames = deps.allowedToolNames ?? ZERO_EGRESS_LOCAL_TOOL_NAMES;
  const origBuildRuntimeTools = manager._buildRuntimeTools;
  const origRebuildAgent = manager._rebuildAgent;
  const origHandleApprovalRequest = manager._handleApprovalRequest;
  const origApproveToolCall = manager.approveToolCall;
  const origGenerateResponse = manager.generateResponse;
  const origStopStreaming = manager.stopStreaming;
  const origSetActiveProvider = manager.setActiveProvider;
  const origSetHistory = manager.setHistory;
  const origClearHistory = manager.clearHistory;
  const origTextResponse = manager.textResponse;
  const origCreateModel = manager._createModel;
  const origPrepareAgentConfig = manager._prepareAgentConfig;

  let turnDepth = 0;
  let activeTurnStartedLocal = false;
  let activeTurnAbortedForProviderSwitch = false;
  let localHistoryTainted = false;
  let trustedRemoteHistoryDepth = 0;
  const tracksEndpointKey =
    isFn(origSetActiveProvider) &&
    isFn(origPrepareAgentConfig) &&
    isFn(getSm(manager)?.getProvider);
  // Invalidate any pre-install Remote `_agent` whose `_agentConfig` bypassed `guardedPrepareAgentConfig`
  // so it cannot dispatch prompts without verified endpoint identity (Codex R58 P1 #1).
  const initCfg = getCfg(manager);
  if (
    tracksEndpointKey &&
    manager._agent &&
    initCfg &&
    initCfg.providerInfo?.id !== LOCAL_ID &&
    !isLocalModelFn(initCfg.model) &&
    !agentConfigEndpointKeys.has(initCfg)
  ) {
    manager._agent = null;
  }
  let pendingExplicitTurn: LocalTurnGuardContext | undefined;
  let hasWrappedStream = false;
  let clearHistoryEpoch = 0;
  let clearCompleteEpoch = 0;
  let clearInternalStopDepth = 0;
  let externalStopSeq = 0;
  let generationActivitySeq = 0;
  let historyStripSeq = 0;
  let nextDirectSeq = 0;
  const directHistoryEntries = new WeakMap<object, number>();
  let pendingClearPromise: Promise<void> | undefined;
  const clearListeners = new Set<() => void>();
  const directListeners = new Set<(ds: number) => void>();
  const streamArgsGenerations = new WeakMap<object, ActiveGeneration>();
  const activeControllers = new Set<AbortController>();
  const activeGenPromises = new Set<Promise<void>>();
  const implicitTurnCandidatePools: Array<() => readonly LocalTurnGuardContext[]> = [];
  const activeGenerateTurns: LocalTurnGuardContext[] = [];
  const activeGenerations: ActiveGeneration[] = [];
  let liveLocalStreams = 0;
  let lastYieldedStreamIsLocal: boolean | undefined = undefined;
  let activeEmitGen: ActiveGeneration | undefined = undefined;
  const eventOrigins = new Map<string, { l: boolean; ce: number; ds?: number }>();
  const recordEventOrigin = (key: string, isLocal: boolean, ds?: number): void => {
    const eventCe = pendingClearPromise ? clearHistoryEpoch - 1 : clearHistoryEpoch;
    const prev = eventOrigins.get(key);
    eventOrigins.set(key, {
      l: prev?.l === true || isLocal,
      ce: prev ? Math.min(prev.ce, eventCe) : eventCe,
      ds: prev?.ds ?? ds,
    });
    if (eventOrigins.size > 2000) {
      const oldest = eventOrigins.keys().next().value;
      if (oldest !== undefined) eventOrigins.delete(oldest);
    }
  };
  let eventOriginTrackingActive = false;
  const localOriginMessages = new WeakSet<object>();
  const remoteOriginMessages = new WeakSet<object>();
  const streamedUserMsgs = new WeakSet<object>();
  const pendingBindings = new Map<string, ApprovalBinding>();
  const approvalIdBindings = new Map<string, ApprovalBinding>();
  const toolCallBindings = new Map<string, ApprovalBinding>();

  const captureCurrentSnapshot = (): AgentBuildSnapshot => {
    const cfg = getCfg(manager);
    const pid = cfg?.providerInfo?.id;
    const model = cfg?.model;
    const providerClaimsLocal = pid === LOCAL_ID;
    const isBrandedLocal = model !== undefined ? isLocalModelFn(model) : false;
    // Reject mismatches in BOTH directions (remote model labeled local OR local model labeled remote).
    const bad = model !== undefined && providerClaimsLocal !== isBrandedLocal;
    const local =
      model !== undefined ? isBrandedLocal && providerClaimsLocal : providerClaimsLocal;
    return {
      k: cfg ? agentConfigEndpointKeys.get(cfg) : undefined,
      p: pid,
      m: model,
      l: local,
      b: bad,
      t: { ...(cfg?.tools ?? {}) },
    };
  };

  // Counts in-flight explicit per-chat Remote switches (`setActiveProvider(remote)`), scoped strictly
  // to the switch duration so concurrent Local turns during `Local -> Remote` do not rebind consent
  // (Codex R51 P2), while later Local reassignments / turns still bind Local consent (Codex R53 P0-1, Opus R53 P1).
  let pendingExplicitRemoteSwitches = 0;

  const bindLocalConsentIfAllowed = (
    mgr: GuardableAgentManager,
    liveId: unknown = getActive(mgr),
    liveCfg = getLiveProviderCfg(mgr, liveId),
  ): void => {
    const liveIsLocal = liveCfg?.provider === LOCAL_ID;
    // Only suppress binding during an in-flight explicit Remote switch while the live target is
    // still non-Local (`R52-D`). If the live config resolves to Local (e.g. reassigned in-place
    // before the switch settled — Codex R54 P0-2), bind Local consent immediately.
    if (isFn(origSetActiveProvider) && (liveIsLocal || pendingExplicitRemoteSwitches === 0)) {
      setLocalBound(mgr, true);
      if (liveIsLocal) {
        recordManagerLocalProviderId(mgr, liveId);
      }
    }
  };

  const isLocalBoundDispatchedRemotely = (
    mgr: GuardableAgentManager,
    snap?: AgentBuildSnapshot,
    forceLiveAgent = false,
  ): boolean => {
    const effectiveId = getActive(mgr);
    const liveCfg = getLiveProviderCfg(mgr, effectiveId);
    const liveIsLocal = liveCfg?.provider === LOCAL_ID;
    // Establish Local consent before dispatch on empty-pin transitions (e.g. `setActiveProvider("")`
    // under Local default or automatic Remote -> Local default switch — Codex R52 P0-4).
    if (liveIsLocal) {
      bindLocalConsentIfAllowed(mgr, effectiveId, liveCfg);
    }
    const consentBound = isLocalBound(mgr);
    if (!consentBound) return false;
    // Reject cached Remote snapshots ONLY when a live agent actually exists (or inside an active
    // `agent.stream` call). If a transient Local init failure cleared `mgr._agent` while retaining
    // stale Remote `_agentConfig`, allow `generateResponse()` to re-run `initializeAgent()` for live
    // Local `effectiveId` (Codex R51 P0-1 & R52 P2).
    const hasLiveAgent = forceLiveAgent || Boolean(mgr._agent);
    if (snap && hasLiveAgent && isRemoteSnapshot(snap)) {
      return true;
    }
    if (liveCfg !== undefined && liveCfg !== null) {
      return consentBound && liveCfg.provider !== LOCAL_ID;
    }
    return !snap && consentBound && isRemoteSnapshot(captureCurrentSnapshot());
  };

  const isCurrentAgentStrictlyLocal = (): boolean => {
    const snap = captureCurrentSnapshot();
    return snap.l && !snap.b;
  };

  const matchesSnapshot = (binding: ApprovalBinding, snapshot: AgentBuildSnapshot): boolean => {
    if (snapshot.b) return false;
    if (snapshot.p !== binding.p) return false;
    if (snapshot.l !== binding.l) return false;
    const toolImpl = snapshot.t[binding.n];
    return binding.i !== undefined && toolImpl === binding.i;
  };

  const matchesCurrentImplementation = (binding: ApprovalBinding): boolean =>
    matchesSnapshot(binding, captureCurrentSnapshot());

  const clearTurnBindings = (): void => {
    pendingBindings.clear();
    approvalIdBindings.clear();
    toolCallBindings.clear();
    activeTurnStartedLocal = false;
    activeTurnAbortedForProviderSwitch = false;
  };

  const runInternalStop = <T>(fn: () => T): T => {
    clearInternalStopDepth += 1;
    try {
      return fn();
    } finally {
      clearInternalStopDepth -= 1;
    }
  };

  const abortLocalTurnForProviderChange = (): void => {
    activeTurnAbortedForProviderSwitch = true;
    localHistoryTainted = true;
    if (isFn(manager.stopStreaming)) {
      runInternalStop(() =>
        manager.stopStreaming!(
          "Switched provider while a Neurodesk Local zero-egress turn was in progress.",
        ),
      );
    }
  };

  const isRemoteOnlyEntry = (m: unknown): boolean =>
    isObj(m) && remoteOriginMessages.has(m) && !localOriginMessages.has(m);

  // Directly filters `_history` WITHOUT calling `setHistory()` (which calls `stopStreaming()`
  // and would abort an active remote controller!), keeping post-switch remote messages intact.
  const stripLocalHistoryInPlace = (): void => {
    if (!localHistoryTainted || !isArr(manager._history)) return;
    const next = manager._history.filter(isRemoteOnlyEntry);
    if (next.length !== manager._history.length) {
      manager._history = next;
      historyStripSeq += 1;
    }
  };

  const tagHistoryEntries = (asLocal: boolean): void => {
    if (!isArr(manager._history)) return;
    for (const msg of manager._history) {
      if (!isObj(msg)) continue;
      if (asLocal) {
        if (!remoteOriginMessages.has(msg)) {
          localOriginMessages.add(msg);
        }
      } else if (!localOriginMessages.has(msg)) {
        remoteOriginMessages.add(msg);
      }
    }
  };

  // Wrap `_agentEvent.emit` synchronously so every `message_start` / `tool_call_start` / `tool_call_complete`
  // event carries immutable originating-generation local/remote ownership, even when `Persona._handleMessageStart`
  // finishes awaiting `_model.sendMessage` during a subsequent remote turn!
  const agentEventEmitter = manager._agentEvent;
  if (agentEventEmitter && isFn(agentEventEmitter.emit)) {
    eventOriginTrackingActive = true;
    const origEmit = agentEventEmitter.emit;
    agentEventEmitter.emit = function guardedAgentEventEmit(
      this: typeof agentEventEmitter,
      event: { type: string; data?: unknown },
    ) {
      // Prefer the originating generation captured via `activeEmitGen` while still failing closed
      // whenever ANY local stream is live (`liveLocalStreams > 0`), falling back to last-stream /
      // turn state only for emits outside `guardedGenerateResponse`.
      const originIsLocal =
        activeEmitGen !== undefined
          ? activeEmitGen.loc || liveLocalStreams > 0
          : liveLocalStreams > 0 ||
            (lastYieldedStreamIsLocal !== undefined
              ? lastYieldedStreamIsLocal
              : activeTurnStartedLocal ||
                activeGenerateTurns.some((t) => t.loc || t.hit) ||
                isCurrentAgentStrictlyLocal());
      const liveDirect = activeGenerations.filter((g) => !g.t && g.ce === clearHistoryEpoch);
      const originDirectSeq =
        activeEmitGen !== undefined
          ? activeEmitGen.ds
          : liveDirect.length === 1 && activeGenerateTurns.length === 0
            ? liveDirect[0].ds
            : undefined;
      const data = event?.data as { messageId?: unknown; callId?: unknown } | undefined;
      if (event?.type === "message_start" && isNonEmptyStr(data?.messageId)) {
        recordEventOrigin(`msg:${data.messageId}`, originIsLocal, originDirectSeq);
      } else if (
        (event?.type === "tool_call_start" || event?.type === "tool_call_complete") &&
        isNonEmptyStr(data?.callId)
      ) {
        recordEventOrigin(`tool:${data.callId}`, originIsLocal, originDirectSeq);
      }
      return origEmit.call(this, event);
    };
  }

  const tagRemoteHistory = (history: unknown): void => {
    if (!isArr(history)) return;
    for (const m of history) {
      if (isObj(m)) remoteOriginMessages.add(m);
    }
  };
  const recordKnownHistory = (history: unknown): void => {
    if (!isArr(history) || activeGenerations.length === 0) return;
    for (const g of activeGenerations) {
      for (const m of history) g.sn.add(m);
    }
  };

  managerPrivacyBridges.set(manager, {
    t: () => {
      localHistoryTainted = true;
      tagHistoryEntries(true);
    },
    rt: <T>(fn: () => T): T => {
      trustedRemoteHistoryDepth += 1;
      try {
        return fn();
      } finally {
        trustedRemoteHistoryDepth -= 1;
      }
    },
    di: (trustedRemote: boolean): Set<number> => {
      const ids = new Set<number>();
      const curHist = getHist(manager);
      if (isArr(curHist)) {
        for (const m of curHist) {
          if (!isObj(m)) continue;
          const ds = directHistoryEntries.get(m);
          if (ds === undefined) continue;
          if (trustedRemote && localOriginMessages.has(m)) continue;
          ids.add(ds);
        }
      }
      return ids;
    },
    od: (fn: (ds: number) => void) => {
      directListeners.add(fn);
      return () => {
        directListeners.delete(fn);
      };
    },
    ct: (
      messages: unknown[],
      trustedRemote: boolean,
      directAnchors?: ReadonlyMap<number, number>,
    ): void => {
      if (!isFn(origSetHistory)) return;
      const byIdx = new Map<number, Array<{ m: unknown; ds: number; l: boolean }>>();
      let directCount = 0;
      const curHist = getHist(manager);
      if (directAnchors && isArr(curHist)) {
        for (const m of curHist) {
          if (!isObj(m)) continue;
          const ds = directHistoryEntries.get(m);
          if (ds === undefined) continue;
          const isEntryLocal = localOriginMessages.has(m);
          if (trustedRemote && isEntryLocal) continue;
          const rawPos = directAnchors.get(ds) ?? messages.length;
          const pos = Math.max(0, Math.min(messages.length, rawPos));
          let bucket = byIdx.get(pos);
          if (!bucket) {
            bucket = [];
            byIdx.set(pos, bucket);
          }
          bucket.push({ m, ds, l: isEntryLocal });
          directCount += 1;
        }
      }
      const combined: unknown[] = [];
      const meta: Array<{ ds?: number; l?: boolean }> = [];
      if (directCount > 0) {
        for (let i = 0; i <= messages.length; i++) {
          const ins = byIdx.get(i);
          if (ins) {
            for (const d of ins) {
              combined.push(d.m);
              meta.push({ ds: d.ds, l: d.l });
            }
          }
          if (i < messages.length) {
            combined.push(messages[i]);
            meta.push({});
          }
        }
      } else {
        for (const m of messages) combined.push(m);
      }
      runInternalStop(() => origSetHistory.call(manager, combined));
      const hist = getHist(manager);
      if (trustedRemote) {
        tagRemoteHistory(hist);
      } else {
        // Local rebuilds tag all committed entries as `localOriginMessages` + `localHistoryTainted`
        // directly so even if the manager switched to Remote mid-rebuild, `stripLocalHistoryInPlace`
        // and `guardedStream`'s local-origin filter keep Local entries out of Remote prompts.
        localHistoryTainted = true;
        tagHistoryEntries(true);
      }
      recordKnownHistory(hist);
      if (directCount > 0 && isArr(hist)) {
        if (hist.length === combined.length) {
          for (let i = 0; i < hist.length; i++) {
            const md = meta[i];
            const s = hist[i];
            if (!md || md.ds === undefined || !isObj(s)) continue;
            directHistoryEntries.set(s, md.ds);
            if (!trustedRemote && !md.l) {
              localOriginMessages.delete(s);
              remoteOriginMessages.add(s);
            }
          }
        } else {
          const nonDirectSigs = new Set<string>();
          for (const m of messages) {
            const k = safeJson(m);
            if (k !== undefined) nonDirectSigs.add(k);
          }
          const sigs = new Map<string, Array<{ ds: number; l: boolean }>>();
          for (const bucket of byIdx.values()) {
            for (const d of bucket) {
              const k = safeJson(d.m);
              if (k === undefined) continue;
              let q = sigs.get(k);
              if (!q) {
                q = [];
                sigs.set(k, q);
              }
              q.push({ ds: d.ds, l: d.l });
            }
          }
          for (const s of hist) {
            if (!isObj(s) || sigs.size === 0) continue;
            const k = safeJson(s);
            const q = k !== undefined ? sigs.get(k) : undefined;
            if (!q || q.length === 0) continue;
            const hit = q.shift()!;
            if (q.length === 0) sigs.delete(k!);
            directHistoryEntries.set(s, hit.ds);
            if (!trustedRemote && !hit.l && !nonDirectSigs.has(k!)) {
              localOriginMessages.delete(s);
              remoteOriginMessages.add(s);
            }
          }
        }
      }
    },
    ap: (getCandidates) => {
      if (!implicitTurnCandidatePools.includes(getCandidates)) {
        implicitTurnCandidatePools.push(getCandidates);
      }
      return () => {
        const idx = implicitTurnCandidatePools.indexOf(getCandidates);
        if (idx >= 0) implicitTurnCandidatePools.splice(idx, 1);
      };
    },
    gt: async (turn, message) => {
      const prev = pendingExplicitTurn;
      pendingExplicitTurn = turn;
      try {
        return await manager.generateResponse?.(message);
      } finally {
        if (pendingExplicitTurn === turn) {
          pendingExplicitTurn = prev;
        }
      }
    },
    te: () => eventOriginTrackingActive,
    eo: (eventKey: string) => eventOrigins.get(eventKey),
    cs: () => ({
      ce: clearHistoryEpoch,
      cc: clearCompleteEpoch,
      ss: externalStopSeq,
      pc: Boolean(pendingClearPromise),
      gs: generationActivitySeq,
      ad: activeGenerations.some((g) => !g.t && g.ce === clearHistoryEpoch),
      hs: historyStripSeq,
    }),
    oc: (fn: () => void) => {
      clearListeners.add(fn);
      return () => {
        clearListeners.delete(fn);
      };
    },
  });

  const wrapAgentStreamForApprovalBinding = (): void => {
    const agent = manager._agent;
    if (!agent || !isFn(agent.stream)) return;
    hasWrappedStream = true;
    const origStream = agent.stream;
    // Freeze the provider, model identity, and executable tool map for THIS built agent instance
    // so approvals emitted by its streams always bind to the emitting implementation.
    const agentSnapshot = captureCurrentSnapshot();

    agent.stream = async function guardedStream(
      this: typeof agent,
      args: { messages?: unknown[]; [key: string]: unknown },
    ) {
      const directGen = isObj(args) ? streamArgsGenerations.get(args) : undefined;
      if (directGen) streamArgsGenerations.delete(args);
      // Never stream through a mismatched model/provider pairing or a Local-bound chat dispatched remotely.
      if (
        agentSnapshot.b ||
        (!agentSnapshot.l && isLocalBoundDispatchedRemotely(manager, agentSnapshot, true))
      ) {
        throw makeAbortError();
      }
      if (turnDepth > 0 && !activeTurnStartedLocal && agentSnapshot.l) {
        activeTurnStartedLocal = true;
      }
      if (agentSnapshot.l) {
        localHistoryTainted = true;
        bindLocalConsentIfAllowed(manager);
        for (const t of activeGenerateTurns) {
          t.hit = true;
        }
      }
      if (
        activeTurnAbortedForProviderSwitch ||
        ((activeTurnStartedLocal || activeGenerateTurns.some((t) => t.loc)) && !agentSnapshot.l)
      ) {
        throw makeAbortError();
      }
      // Bind stream dispatch deterministically via closure-bound `directGen` from `genProxy` so
      // out-of-order recovery, identical-text concurrent turns, and approval follow-ups NEVER
      // misattribute ownership (Codex R61 P1 #2 & Opus R61 P3-2); fall back to payload matching
      // only for closure-based mocks that bypass `this._agent.stream`.
      let matchedUserMsg: unknown = undefined;
      let isFirstStep = false;
      if (isArr(args?.messages)) {
        const lastEntry = args.messages[args.messages.length - 1] as { role?: unknown } | undefined;
        isFirstStep = isObj(lastEntry) && lastEntry.role === "user";
        for (let i = args.messages.length - 1; i >= 0; i--) {
          const m = args.messages[i] as { role?: unknown; content?: unknown } | undefined;
          if (isObj(m) && m.role === "user") {
            matchedUserMsg = m;
            break;
          }
        }
      }
      let matchedGens: ActiveGeneration[] = directGen ? [directGen] : [];
      if (matchedGens.length === 0 && activeGenerations.length > 0 && isObj(matchedUserMsg)) {
        const content = (matchedUserMsg as { content?: unknown }).content;
        matchedGens = activeGenerations.filter(
          (g) =>
            g.u === matchedUserMsg ||
            g.m === content ||
            Boolean(g.t && messageMatchesTurnBody(content, g.t.b)),
        );
      }
      if (matchedGens.length === 0 && activeGenerations.length === 1) {
        matchedGens = [activeGenerations[0]];
      }
      if (!agentSnapshot.l && activeGenerations.length > 0) {
        const liveKey = getRemoteEndpointKey(manager);
        const candidates = matchedGens.length > 0 ? matchedGens : activeGenerations;
        const mismatched = candidates.filter((g) =>
          tracksEndpointKey
            ? !g.loc &&
              (!g.rk || agentSnapshot.k !== g.rk || liveKey !== g.rk)
            : Boolean(g.rk) &&
              ((agentSnapshot.k !== undefined && agentSnapshot.k !== g.rk) ||
                liveKey !== g.rk),
        );
        if (mismatched.length > 0) {
          const toBlock = directGen
            ? [directGen]
            : isFirstStep
              ? candidates.filter((g) => !g.s)
              : candidates;
          for (const g of toBlock.length > 0 ? toBlock : mismatched) blockGen(g);
          emitAgentError(manager, PROVIDER_SWITCHED_MSG);
          throw makeAbortError();
        }
      }
      if ((args?.abortSignal as { aborted?: boolean } | undefined)?.aborted) {
        for (const g of matchedGens) {
          if (!g.s) blockGen(g);
        }
        throw makeAbortError();
      }
      const owner = isFirstStep
        ? (directGen ?? matchedGens.find((g) => !g.s) ?? matchedGens[0])
        : undefined;

      let callArgs = args;
      if (args && isArr(args.messages)) {
        let messages = args.messages;

        // Strip any local-origin messages from remote streams without calling setHistory/stopStreaming.
        if (localHistoryTainted && !agentSnapshot.l) {
          const filtered = messages.filter(
            (m) => !(isObj(m) && localOriginMessages.has(m)),
          );
          if (filtered.length !== messages.length) {
            messages = filtered;
          }
        }

        // Match AI SDK 7.1.4 `collectToolApprovals`: approvals are ONLY collected from the
        // final message when `lastMessage.role === "tool"`, and ONLY tool results in that
        // same final tool message suppress re-execution.
        const lastIdx = messages.length - 1;
        const lastMsg = lastIdx >= 0 ? messages[lastIdx] : undefined;
        if (
          isObj(lastMsg) &&
          (lastMsg as { role?: string }).role === "tool" &&
          isArr((lastMsg as { content?: unknown }).content)
        ) {
          const lastContent = (lastMsg as { content: unknown[] }).content;
          const approvalToToolCallId = new Map<string, string>();
          for (const msg of messages) {
            if (!isObj(msg)) continue;
            const m = msg as { role?: string; content?: unknown };
            if (m.role !== "assistant" || !isArr(m.content)) continue;
            for (const part of m.content) {
              if (!isObj(part)) continue;
              const p = part as { type?: string; approvalId?: string; toolCallId?: string };
              if (
                p.type === K_TA &&
                isStr(p.approvalId) &&
                isStr(p.toolCallId)
              ) {
                approvalToToolCallId.set(p.approvalId, p.toolCallId);
              }
            }
          }

          const lastMsgToolResultIds = new Set<string>();
          for (const part of lastContent) {
            if (!isObj(part)) continue;
            const p = part as { type?: string; toolCallId?: string };
            if (p.type === "tool-result" && isStr(p.toolCallId)) {
              lastMsgToolResultIds.add(p.toolCallId);
            }
          }

          let contentChanged = false;
          const nextLastContent = lastContent.map((part) => {
            if (!isObj(part)) return part;
            const p = part as { type?: string; approvalId?: string; approved?: boolean };
            if (p.type === K_TAR && p.approved === true) {
              const aid = isStr(p.approvalId) ? p.approvalId : undefined;
              const linkedTcId = aid !== undefined ? approvalToToolCallId.get(aid) : undefined;
              if (linkedTcId !== undefined && lastMsgToolResultIds.has(linkedTcId)) {
                return part;
              }
              const binding = aid !== undefined ? approvalIdBindings.get(aid) : undefined;
              // Fail closed: require a resolved toolCallId (even "") with exact equality against
              // the live stream binding AND an exact snapshot match.
              const toolCallMatches =
                linkedTcId !== undefined &&
                binding?.c !== undefined &&
                binding.c === linkedTcId;
              if (!binding || !matchesSnapshot(binding, agentSnapshot) || !toolCallMatches) {
                contentChanged = true;
                return { ...p, approved: false };
              }
            }
            return part;
          });

          if (contentChanged) {
            const nextMessages = [...messages];
            nextMessages[lastIdx] = { ...(lastMsg as object), content: nextLastContent };
            messages = nextMessages;
          }
        }

        if (messages !== args.messages) {
          callArgs = { ...args, messages };
        }
      }

      const streamResult = await origStream.call(this, callArgs);
      // Mark sent ONLY after `origStream` passes outer/inner pre-dispatch guards (e.g. activation
      // barrier rejection at `ai-local-constants.ts:1112` — Codex R63 P1 #1).
      const prevOwnerSent = owner?.s ?? false;
      if (isFirstStep) {
        if (owner) {
          owner.s = true;
          if (owner.t) {
            if (agentSnapshot.l) {
              owner.t.ds = true;
            } else {
              const m = agentSnapshot.m;
              const sig = args?.abortSignal;
              owner.t.chk = () => isRemoteModelDispatchedForSignal(m, sig) !== false;
            }
          }
          if (matchedUserMsg !== undefined) {
            owner.u = matchedUserMsg;
            if (isObj(matchedUserMsg)) streamedUserMsgs.add(matchedUserMsg);
          }
        }
      } else {
        for (const g of matchedGens) {
          g.s = true;
        }
      }
      // Read `streamResult.stream` ONCE so AI SDK's `teeStream()` getter never creates unused branches.
      if (isObj(streamResult) && "stream" in streamResult) {
        const rawStream = (streamResult as { stream?: unknown }).stream;
        if (
          isObj(rawStream) &&
          isFn((rawStream as Record<symbol, unknown>)[Symbol.asyncIterator])
        ) {
          const rawIterable = rawStream as AsyncIterable<unknown>;
          const interceptedIterable: AsyncIterable<unknown> = {
            async *[Symbol.asyncIterator]() {
              if (agentSnapshot.l) {
                liveLocalStreams += 1;
              }
              let sawOutput = false;
              const revertUnsentBeforeOutput = (isAbort: boolean, err?: unknown): void => {
                // Only revoke Remote provenance & suppress `_history` when NO underlying model
                // dispatch occurred (preserving user-stopped prompts on Local or already-dispatched
                // Remote calls — Codex R64 P1 & Opus R65 P2-1).
                if (!isFirstStep || !owner || sawOutput || agentSnapshot.l) return;
                const dispatched = isRemoteModelDispatchedForSignal(
                  agentSnapshot.m,
                  args?.abortSignal,
                );
                if (dispatched === true) return;
                const isBlocked = String(err ?? "").includes(BLOCKED_REMOTE_CHAT);
                const isPreDispatchAbort =
                  dispatched === false &&
                  (isAbort || (err as { name?: string } | undefined)?.name === "AbortError");
                if (!isBlocked && !isPreDispatchAbort) return;
                owner.s = prevOwnerSent;
                if (!prevOwnerSent) {
                  if (isObj(owner.u)) streamedUserMsgs.delete(owner.u);
                  blockGen(owner);
                }
              };
              try {
                for await (const part of rawIterable) {
                  if (isObj(part)) {
                    const p = part as {
                      type?: string;
                      error?: unknown;
                      approvalId?: string;
                      toolCallId?: string;
                      toolCall?: { toolCallId?: string; toolName?: string };
                    };
                    if (p.type === "abort") {
                      revertUnsentBeforeOutput(true);
                    } else if (p.type === "error") {
                      revertUnsentBeforeOutput(false, p.error);
                    } else if (p.type !== "start" && p.type !== "start-step") {
                      sawOutput = true;
                      if (owner?.t) owner.t.ds = true;
                    }
                    if (p.type === K_TA) {
                      const toolName = p.toolCall?.toolName;
                      const toolCallId = p.toolCall?.toolCallId;
                      const approvalId = p.approvalId;
                      if (isStr(toolName)) {
                        const binding: ApprovalBinding = {
                          c: toolCallId,
                          n: toolName,
                          i: agentSnapshot.t[toolName],
                          p: agentSnapshot.p,
                          l: agentSnapshot.l,
                        };
                        if (isStr(approvalId)) {
                          approvalIdBindings.set(approvalId, binding);
                        }
                        if (isStr(toolCallId)) {
                          toolCallBindings.set(toolCallId, binding);
                        }
                      }
                    } else if (
                      (p.type === "tool-result" || p.type === "tool-error" || p.type === "tool-output-denied") &&
                      isStr(p.toolCallId)
                    ) {
                      toolCallBindings.delete(p.toolCallId);
                      for (const [aid, b] of approvalIdBindings.entries()) {
                        if (b.c === p.toolCallId) {
                          approvalIdBindings.delete(aid);
                        }
                      }
                    }
                  }
                  lastYieldedStreamIsLocal = agentSnapshot.l;
                  yield part;
                }
              } catch (err) {
                revertUnsentBeforeOutput(false, err);
                throw err;
              } finally {
                if (agentSnapshot.l) {
                  liveLocalStreams = Math.max(0, liveLocalStreams - 1);
                }
                if (lastYieldedStreamIsLocal === agentSnapshot.l) {
                  lastYieldedStreamIsLocal = undefined;
                }
              }
            },
          };
          return proxyWith(streamResult as object, (_t, prop) =>
            prop === "stream" ? { value: interceptedIterable } : undefined,
          );
        }
      }
      return streamResult;
    };
  };

  if (isFn(origSetHistory)) {
    manager.setHistory = function guardedSetHistory(this: GuardableAgentManager, messages: unknown[]) {
      const remoteFiltered =
        trustedRemoteHistoryDepth > 0 || (localHistoryTainted && !isCurrentAgentStrictlyLocal());
      const isLocal = !remoteFiltered && isCurrentAgentStrictlyLocal();
      const next =
        trustedRemoteHistoryDepth === 0 && remoteFiltered
          ? messages.filter(isRemoteOnlyEntry)
          : messages;
      const res = runInternalStop(() => origSetHistory.call(this, next));
      if (remoteFiltered) {
        tagRemoteHistory(this._history);
      } else if (isLocal) {
        localHistoryTainted = true;
        tagHistoryEntries(true);
      }
      recordKnownHistory(this._history);
      return res;
    };
  }

  if (isFn(origSetActiveProvider)) {
    manager.setActiveProvider = function guardedSetActiveProvider(
      this: GuardableAgentManager,
      provider: string,
    ) {
      const prevProvider = getActive(this);
      const prevPin = (this as { _activeProvider?: unknown })._activeProvider;
      if (turnDepth > 0 && activeTurnStartedLocal && provider !== prevProvider) {
        abortLocalTurnForProviderChange();
      }
      const wasBlockedLocal = isLocalBoundDispatchedRemotely(this);
      markExplicitManagerProviderOverride(this, provider);
      const hasProvider = isNonEmptyStr(provider);
      const sm = getSm(this);
      const effectiveTargetId = hasProvider ? provider : sm?.config?.defaultProvider;
      const selectedCfg = getLiveProviderCfg(this, effectiveTargetId);
      let enteredExplicitRemote = false;
      if (selectedCfg?.provider === LOCAL_ID) {
        // Explicit Local selection (or `setActiveProvider("")` resolving to Local default)
        // binds Local-only consent (Codex R50 P0-1, R52 P0-4 & Opus R50 P2).
        setLocalBound(this, true);
        recordManagerLocalProviderId(this, effectiveTargetId);
      } else if (
        hasProvider &&
        ((selectedCfg && selectedCfg.provider !== LOCAL_ID) ||
          (!selectedCfg && !isFn(sm?.getProvider)))
      ) {
        // Explicit selection of a currently-Remote provider (or minimal stub without `getProvider()`)
        // grants Remote consent for this switch; unresolved real IDs preserve Local consent (Codex R51 P0-2).
        enteredExplicitRemote = true;
        pendingExplicitRemoteSwitches += 1;
        setLocalBound(this, false);
      }
      let res: void | Promise<void>;
      try {
        res = origSetActiveProvider.call(this, provider);
      } catch (err) {
        if (enteredExplicitRemote) {
          pendingExplicitRemoteSwitches = Math.max(0, pendingExplicitRemoteSwitches - 1);
        }
        throw err;
      }
      // Only force an extra initializeAgent on same-ID opt-in after a block (when Jupyternaut
      // would otherwise no-op because `_activeProvider` already equals `provider` — Codex R50 P3).
      const needsExtraInit =
        wasBlockedLocal && provider === prevPin && isFn(this.initializeAgent);
      if (enteredExplicitRemote || needsExtraInit) {
        return Promise.resolve(res)
          .then(async () => {
            if (needsExtraInit) {
              await this.initializeAgent?.();
            }
          })
          .finally(() => {
            if (enteredExplicitRemote) {
              pendingExplicitRemoteSwitches = Math.max(0, pendingExplicitRemoteSwitches - 1);
            }
          });
      }
      return res;
    };
  }

  if (isFn(origCreateModel)) {
    manager._createModel = async function guardedCreateModel(this: GuardableAgentManager) {
      if (isLocalBoundDispatchedRemotely(this)) {
        throw new Error(`Blocked remote model creation: ${REMOTE_OPT_IN_MSG}`);
      }
      return await origCreateModel.call(this);
    };
  }

  if (isFn(origPrepareAgentConfig)) {
    manager._prepareAgentConfig = async function guardedPrepareAgentConfig(
      this: GuardableAgentManager,
      ...args: unknown[]
    ) {
      const beforeCfg = getCfg(this);
      const prepKey = getRemoteEndpointKey(this);
      const res = await origPrepareAgentConfig.apply(this, args);
      const cfg = getCfg(this);
      // Bind endpoint identity strictly to the NEW `_agentConfig` actually committed so `textResponse()`
      // and failures between `_createModel()` and `_agentConfig = ...` never corrupt identity
      // (Codex R57 P1 #3 & Opus R57 P2-1).
      if (cfg && cfg !== beforeCfg && prepKey) {
        agentConfigEndpointKeys.set(cfg, prepKey);
      }
      return res;
    };
  }

  if (isFn(origTextResponse)) {
    const LOCAL_TEXT_RESPONSE_BLOCKED = "__ND_LOCAL_TEXT_BLOCKED__";
    manager.textResponse = async function guardedTextResponse(
      this: GuardableAgentManager,
      messages: Array<{ role: string; content: unknown }>,
    ): Promise<string> {
      const snap = captureCurrentSnapshot();
      if (snap.b) {
        throw makeAbortError();
      }
      // Check BOTH cached `_agentConfig` AND live `activeProvider` (which `_createModel()` actually uses).
      const liveProviderCfg = getProv(getSm(this), getActive(this));
      const liveIsLocal =
        liveProviderCfg !== undefined
          ? liveProviderCfg?.provider === LOCAL_ID
          : snap.l;
      if (
        (localHistoryTainted && (!snap.l || !liveIsLocal)) ||
        isLocalBoundDispatchedRemotely(this, snap)
      ) {
        return "";
      }

      // Intercept ONLY this textResponse()'s own synchronous `_createModel()` call without touching
      // concurrent `initializeAgent()` / `_prepareAgentConfig()` rebuilds on the same manager!
      const savedCreateModel = this._createModel;
      let textPromise: Promise<string>;
      if (isFn(savedCreateModel)) {
        let consumed = false;
        this._createModel = function oneShotTextResponseCreateModel(this: GuardableAgentManager) {
          this._createModel = savedCreateModel;
          consumed = true;
          return savedCreateModel.call(this).then((model) => {
            if (localHistoryTainted && !isLocalModelFn(model)) {
              throw new Error(LOCAL_TEXT_RESPONSE_BLOCKED);
            }
            return model;
          });
        };
        try {
          textPromise = origTextResponse.call(this, messages);
        } finally {
          if (!consumed && this._createModel !== savedCreateModel) {
            this._createModel = savedCreateModel;
          }
        }
      } else {
        textPromise = origTextResponse.call(this, messages);
      }

      try {
        return await textPromise;
      } catch (err) {
        // Handle both direct Error and Jupyternaut's template-string rethrow (`Error while getting the topic...`).
        if (String(err).includes(LOCAL_TEXT_RESPONSE_BLOCKED)) {
          return "";
        }
        throw err;
      }
    };
  }

  if (isFn(origGenerateResponse)) {
    manager.generateResponse = async function guardedGenerateResponse(
      this: GuardableAgentManager,
      message: unknown,
    ) {
      let turn = pendingExplicitTurn;
      const explicitTurn = Boolean(turn);
      if (pendingExplicitTurn === turn) {
        pendingExplicitTurn = undefined;
      }
      if (!turn) {
        turn = resolveImplicitTurnFromPools(implicitTurnCandidatePools, message);
      }
      // Ownership for cancellation (`ce`/`ss`), endpoint (`rk`), and lifecycle/provenance (`blk`/`st`)
      // requires explicit `turnProxy` invocation (`Persona._respond`), never prompt-text matching,
      // while conservative implicit fallback `turn` stays strictly for fail-closed Local isolation
      // (Codex R67 P2, Codex R68 P2 #2 & Opus R68 P3-1).
      const ownedTurn = explicitTurn ? turn : undefined;
      const rejectBeforeStart = (msg: string, asLocal: boolean): void => {
        if (ownedTurn) {
          ownedTurn.blk = true;
        }
        if (asLocal) {
          if (turn) turn.hit = true;
          localHistoryTainted = true;
        }
        emitAgentError(this, msg);
      };
      const readLiveEntry = () => {
        const snap = captureCurrentSnapshot();
        const id = getActive(this);
        const cfg = getLiveProviderCfg(this, id);
        const hasAgent =
          this._agent !== null && (Boolean(this._agent) || getSm(this)?.getProvider === undefined);
        const recLocal = !hasAgent && cfg?.provider === LOCAL_ID;
        return {
          snap,
          id,
          cfg,
          recLocal,
          strictLocal: hasAgent ? snap.l : recLocal,
          claimsLocal: hasAgent ? snap.l || snap.p === LOCAL_ID : recLocal,
        };
      };
      // Cancel owned Persona turns superseded by Stop or clearHistory() during pre-generateResponse
      // awaits (such as `_syncHistory` / `processAttachments` — Codex R66 P1 #2 & R67 P2 #1).
      if (
        ownedTurn &&
        ((ownedTurn.ce !== undefined && clearHistoryEpoch !== ownedTurn.ce) ||
          (ownedTurn.ss !== undefined && externalStopSeq !== ownedTurn.ss))
      ) {
        ownedTurn.blk = true;
        if (ownedTurn.loc) {
          ownedTurn.hit = true;
          localHistoryTainted = true;
        }
        return;
      }
      // Serialize new generation admission behind any in-flight `clearHistory()` while capturing
      // invocation intent, clear epoch, and external stop sequence BEFORE waiting, then revalidating
      // after admission so queued turns never cross providers, survive Stop, or survive a later clear
      // (Codex R64 P2, R65 P0/P1/P2, R66 P0/P1 & R67 P2).
      if (pendingClearPromise) {
        const queuedClearEpoch = ownedTurn?.ce ?? clearHistoryEpoch;
        const queuedStopSeq = ownedTurn?.ss ?? externalStopSeq;
        const pre = readLiveEntry();
        const preLocal = Boolean(
          turn?.loc || isLocalBound(this) || pre.cfg?.provider === LOCAL_ID || pre.claimsLocal,
        );
        // Capture live endpoint independently of `ownedTurn?.rk` so an unrelated pending Persona
        // turn from the implicit pool can never redirect a queued direct request (Codex R66 P0).
        const preLiveKey = !preLocal ? getRemoteEndpointKey(this, pre.id) : undefined;
        if (
          !preLocal &&
          ((tracksEndpointKey && !preLiveKey) || (ownedTurn?.rk && preLiveKey !== ownedTurn.rk))
        ) {
          rejectBeforeStart(isNonEmptyStr(pre.id) ? PROVIDER_SWITCHED_MSG : NO_PROVIDER_MSG, false);
          return;
        }
        while (pendingClearPromise) {
          await pendingClearPromise;
          if (clearHistoryEpoch !== queuedClearEpoch || externalStopSeq !== queuedStopSeq) {
            if (ownedTurn) ownedTurn.blk = true;
            if (preLocal) {
              if (turn) turn.hit = true;
              localHistoryTainted = true;
            }
            return;
          }
        }
        const post = readLiveEntry();
        if (preLocal && (!post.strictLocal || post.snap.b)) {
          rejectBeforeStart(LOCAL_SWITCHED_MSG, true);
          return;
        }
        const postLiveKey = getRemoteEndpointKey(this, post.id);
        if (preLiveKey && (postLiveKey !== preLiveKey || (ownedTurn?.rk && postLiveKey !== ownedTurn.rk))) {
          rejectBeforeStart(PROVIDER_SWITCHED_MSG, false);
          return;
        }
      }
      // If THIS individual Persona._respond turn started under a local provider/agent and the
      // provider switched away during pre-generateResponse awaits (_syncHistory / processAttachments),
      // refuse to forward this local prompt and its attachments to a remote provider WITHOUT calling
      // manager-wide `stopStreaming()` (which would abort an unrelated active remote stream)!
      const {
        snap: entrySnap,
        id: liveEntryId,
        cfg: liveEntryCfg,
        recLocal: recoveringLocalWithoutAgent,
        strictLocal: entryStrictlyLocal,
        claimsLocal: entryClaimsLocal,
      } = readLiveEntry();
      if (isLocalBoundDispatchedRemotely(this, entrySnap)) {
        rejectBeforeStart(`${BLOCKED_REMOTE_CHAT}: ${REMOTE_OPT_IN_MSG}`, true);
        return;
      }
      if (
        turn?.loc &&
        !recoveringLocalWithoutAgent &&
        (!entryStrictlyLocal || entrySnap.b)
      ) {
        rejectBeforeStart(LOCAL_SWITCHED_MSG, true);
        return;
      }
      const liveRemoteKey = getRemoteEndpointKey(this, liveEntryId);
      if (
        ownedTurn?.rk &&
        liveEntryCfg?.provider !== LOCAL_ID &&
        liveRemoteKey !== ownedTurn.rk
      ) {
        rejectBeforeStart(PROVIDER_SWITCHED_MSG, false);
        return;
      }
      if (tracksEndpointKey && !entryClaimsLocal && !liveRemoteKey) {
        rejectBeforeStart(isNonEmptyStr(liveEntryId) ? PROVIDER_SWITCHED_MSG : NO_PROVIDER_MSG, false);
        return;
      }

      if (entryClaimsLocal && turn) {
        turn.hit = true;
      }
      if (ownedTurn) {
        ownedTurn.st = true;
        ownedTurn.onS?.();
        activeGenerateTurns.push(ownedTurn);
      }

      const myClearEpoch = clearHistoryEpoch;
      const directSeq = !ownedTurn ? ++nextDirectSeq : undefined;
      const gen: ActiveGeneration = {
        m: message,
        t: ownedTurn,
        loc: entryClaimsLocal,
        rk: !entryClaimsLocal ? (ownedTurn?.rk ?? liveRemoteKey) : undefined,
        ce: myClearEpoch,
        ds: directSeq,
        sn: new Set<unknown>(),
        s: false,
        blk: false,
      };
      generationActivitySeq += 1;
      activeGenerations.push(gen);

      turnDepth += 1;
      let startedAsLocal = false;
      if (turnDepth === 1) {
        startedAsLocal = entryClaimsLocal;
        activeTurnStartedLocal = entryStrictlyLocal;
        activeTurnAbortedForProviderSwitch = false;
        if (startedAsLocal) {
          localHistoryTainted = true;
          bindLocalConsentIfAllowed(this, liveEntryId, liveEntryCfg);
          tagHistoryEntries(true);
        } else if (localHistoryTainted) {
          // Strip local-origin history directly BEFORE origGenerateResponse creates `_controller`
          // (never via `setHistory`, which aborts streaming), while keeping post-switch remote history.
          stripLocalHistoryInPlace();
        }
      } else if (recoveringLocalWithoutAgent) {
        startedAsLocal = true;
        activeTurnStartedLocal = true;
        localHistoryTainted = true;
      }
      // Snapshot pre-existing history object identities AFTER `stripLocalHistoryInPlace()` so
      // unsent-prompt cleanup remains exact even if `_history` shrank or was replaced mid-flight
      // (Opus R58 P1 & Codex R58 P1 #3).
      if (isArr(this._history)) {
        for (const m of this._history) gen.sn.add(m);
      }
      // Bind THIS exact `generateResponse` invocation's `streamArgs` directly to `gen` via WeakMap
      // (surviving async outer wrappers added by activation barriers — Opus R62 P3-1 & Codex R61 P1 #2),
      // isolate its `_controller` so concurrent completions never null another turn's signal (Codex R62 P3),
      // and intercept `_history.push` so unsent/cleared generations NEVER append into shared history
      // even for a single microtask (Codex R63 P1 #2 & P2).
      let resolveGenDone!: () => void;
      const genDone = new Promise<void>((r) => {
        resolveGenDone = r;
      });
      activeGenPromises.add(genDone);
      const isUnsentRemote = (t: GuardableAgentManager): boolean =>
        !gen.s &&
        !gen.loc &&
        (gen.blk ||
          hasWrappedStream ||
          t._agent === null ||
          Boolean(gen.rk && getRemoteEndpointKey(t) !== gen.rk));
      let genCtrl: AbortController | null = null;
      const releaseGenCtrl = (): void => {
        if (!genCtrl) return;
        activeControllers.delete(genCtrl);
        const t = this as { _controller?: AbortController | null };
        if (t._controller === genCtrl) {
          t._controller = activeControllers.values().next().value ?? null;
        }
        genCtrl = null;
      };
      const wrapEv = (ev: GuardableAgentManager["_agentEvent"]) =>
        ev && isFn(ev.emit)
          ? wrapMethod(ev, "emit", (event) => {
              const prev = activeEmitGen;
              activeEmitGen = gen;
              try {
                return ev.emit!(event);
              } finally {
                activeEmitGen = prev;
              }
            })
          : ev;
      // Preserve `this === evProxy` across `_processStreamResult` and its helper methods so
      // every `_agentEvent.emit` call binds deterministically to THIS originating `gen` even when
      // concurrent direct and Persona streams interleave in the same microtask (Codex R78 P2 #1).
      const evProxy = new Proxy(this, {
        get(t, p, r) {
          return p === "_agentEvent" ? wrapEv(t._agentEvent) : Reflect.get(t, p, r);
        },
      });
      const genProxy = proxyWith(
        this,
        (target, prop) => {
          if (prop === K_CTRL) {
            return { value: genCtrl ?? (target as { _controller?: AbortController | null })._controller };
          }
          if (prop === "_agentEvent") {
            return { value: wrapEv(target._agentEvent) };
          }
          if (prop === "_processStreamResult") {
            const psr = (target as { _processStreamResult?: (...a: unknown[]) => unknown })._processStreamResult;
            if (isFn(psr)) {
              return { value: (...args: unknown[]) => psr.apply(evProxy, args) };
            }
          }
          if (prop === "_history") {
            const h = target._history;
            return {
              value: isArr(h)
                ? wrapMethod(h, "push", (...items: unknown[]) => {
                    if (clearHistoryEpoch !== myClearEpoch) return h.length;
                    if (isUnsentRemote(target)) {
                      blockGen(gen);
                      return h.length;
                    }
                    return h.push(...items);
                  })
                : h,
            };
          }
          if (prop !== "_agent") return undefined;
          const ag = target._agent;
          return {
            value: ag
              ? wrapMethod(ag, "stream", (streamArgs) => {
                  if (isObj(streamArgs)) streamArgsGenerations.set(streamArgs, gen);
                  return ag.stream!(streamArgs);
                })
              : ag,
          };
        },
        (target, prop, value) => {
          if (prop !== K_CTRL) return undefined;
          const t = target as { _controller?: AbortController | null };
          if (isObj(value) && isFn((value as AbortController).abort)) {
            if (genCtrl) activeControllers.delete(genCtrl);
            genCtrl = value as AbortController;
            activeControllers.add(genCtrl);
            t._controller = genCtrl;
            return true;
          }
          if (genCtrl) {
            releaseGenCtrl();
            return true;
          }
          return undefined;
        },
      );
      try {
        return await origGenerateResponse.call(genProxy, message);
      } finally {
        try {
          releaseGenCtrl();
          const gIdx = activeGenerations.lastIndexOf(gen);
          if (gIdx >= 0) activeGenerations.splice(gIdx, 1);
          // Any non-Local generation that never passed pre-dispatch streaming on a stream-backed manager
          // (e.g. init failure, null `_agent`, activation barrier, pre-stream error, or endpoint switch —
          // Codex R62 P1 & R63 P1 #1) MUST NOT gain Remote provenance or retain unsent `_history`.
          if (!gen.blk && isUnsentRemote(this)) {
            blockGen(gen);
          }
          const hist = this._history;
          const endedAsLocal =
            startedAsLocal || activeTurnStartedLocal || activeTurnAbortedForProviderSwitch;
          const newDirectEntries: object[] = [];
          if (gen.blk && !gen.s && isArr(hist)) {
            for (let i = hist.length - 1; i >= 0; i--) {
              const entry = hist[i] as { role?: unknown; content?: unknown } | undefined;
              if (
                !gen.sn.has(entry) &&
                isObj(entry) &&
                !streamedUserMsgs.has(entry) &&
                entry.role === "user" &&
                entry.content === gen.m
              ) {
                const next = hist[i + 1] as { role?: unknown } | undefined;
                const dropNext = isObj(next) && next.role === "assistant" && !gen.sn.has(next);
                hist.splice(i, dropNext ? 2 : 1);
                break;
              }
            }
          } else if (isArr(hist)) {
            if (activeGenerations.length > 0) {
              // Record ONLY this completed generation's own newly pushed entries into still-active
              // generations so a concurrent generation's pending unsent error history is NEVER marked
              // known before its own cleanup runs (Codex R59 P1 #1).
              let startIdx = gen.u ? hist.lastIndexOf(gen.u) : -1;
              if (startIdx < 0) {
                for (let i = hist.length - 1; i >= 0; i--) {
                  const e = hist[i] as { role?: unknown; content?: unknown } | undefined;
                  if (!gen.sn.has(e) && isObj(e) && e.role === "user" && e.content === gen.m) {
                    startIdx = i;
                    break;
                  }
                }
              }
              if (startIdx >= 0) {
                for (let j = startIdx; j < hist.length; j++) {
                  const m = hist[j] as { role?: unknown } | undefined;
                  if (j > startIdx && isObj(m) && m.role === "user") break;
                  for (const g of activeGenerations) g.sn.add(m);
                  if (!ownedTurn && clearHistoryEpoch === myClearEpoch && isObj(m)) {
                    newDirectEntries.push(m);
                  }
                }
              }
            } else if (!ownedTurn && clearHistoryEpoch === myClearEpoch) {
              for (const m of hist) {
                if (isObj(m) && !gen.sn.has(m)) newDirectEntries.push(m);
              }
            }
          }
          if (directSeq !== undefined && newDirectEntries.length > 0) {
            for (const m of newDirectEntries) {
              directHistoryEntries.set(m, directSeq);
              if (gen.loc || endedAsLocal) {
                localOriginMessages.add(m);
              } else if (!localOriginMessages.has(m)) {
                remoteOriginMessages.add(m);
              }
            }
            for (const fn of [...directListeners]) {
              try {
                fn(directSeq);
              } catch {
                // Isolate listener errors on disposed personas.
              }
            }
          }
          if (endedAsLocal && turn) {
            turn.hit = true;
          }
          if (ownedTurn) {
            const idx = activeGenerateTurns.lastIndexOf(ownedTurn);
            if (idx >= 0) activeGenerateTurns.splice(idx, 1);
            ownedTurn.onE?.();
          }
          if (turnDepth === 1) {
            lastYieldedStreamIsLocal = undefined;
            tagHistoryEntries(endedAsLocal);
          }
          turnDepth -= 1;
          if (turnDepth === 0) {
            clearTurnBindings();
          }
        } finally {
          activeGenPromises.delete(genDone);
          resolveGenDone();
        }
      }
    };
  }

  if (isFn(origClearHistory)) {
    manager.clearHistory = async function guardedClearHistory(this: GuardableAgentManager) {
      clearHistoryEpoch += 1;
      for (const fn of [...clearListeners]) {
        try {
          fn();
        } catch {
          // Isolate listener errors so disposed personas never prevent clearHistory().
        }
      }
      const prevClear = pendingClearPromise;
      let doneClear!: () => void;
      const myClear = new Promise<void>((r) => {
        doneClear = r;
      });
      pendingClearPromise = myClear;
      try {
        if (prevClear) await prevClear;
        runInternalStop(() => this.stopStreaming?.("Chat cleared"));
        if (activeGenPromises.size > 0) {
          await Promise.allSettled([...activeGenPromises]);
        }
        return await runInternalStop(() => origClearHistory.call(this));
      } finally {
        clearCompleteEpoch += 1;
        if (pendingClearPromise === myClear) pendingClearPromise = undefined;
        doneClear();
      }
    };
  }

  if (isFn(origStopStreaming)) {
    manager.stopStreaming = function guardedStopStreaming(this: GuardableAgentManager, reason?: string) {
      pendingBindings.clear();
      if (clearInternalStopDepth === 0) {
        externalStopSeq += 1;
      }
      // Intentionally abort every active generation's controller (fail-closed across overlapping turns).
      for (const c of activeControllers) c.abort();
      return origStopStreaming.call(this, reason);
    };
  }

  manager._buildRuntimeTools = function guardedBuildRuntimeTools(this: GuardableAgentManager, options) {
    if (options?.providerInfo?.id === LOCAL_ID) {
      const safeTools: Record<string, unknown> = {};
      if (options.includeProviderTools !== false) {
        const source =
          isObj(this.selectedAgentTools)
            ? this.selectedAgentTools
            : (options.functionTools ?? {});
        for (const [name, tool] of Object.entries(source)) {
          if (!allowedNames.has(name)) continue;
          const localImpl = deps.getLocalTool(name);
          if (!localImpl || tool !== localImpl) continue;
          safeTools[name] = tool;
        }
      }
      return safeTools;
    }
    return origBuildRuntimeTools.call(this, options);
  };

  manager._rebuildAgent = function guardedRebuildAgent(this: GuardableAgentManager) {
    const self = this ?? manager;
    const hadNullAgent = self._agent === null;
    origRebuildAgent.call(this);
    const snap = captureCurrentSnapshot();
    const liveCfg = getLiveProviderCfg(self);
    const liveIsRemote = Boolean(liveCfg && liveCfg.provider !== LOCAL_ID);
    const liveRemoteKey = liveIsRemote ? getRemoteEndpointKey(self) : undefined;
    const staleRemoteForLocal =
      isLocalBound(self) && liveCfg?.provider === LOCAL_ID && isRemoteSnapshot(snap);
    const staleLocalForRemote =
      hadNullAgent && isFn(origSetActiveProvider) && !isLocalBound(self) && liveIsRemote && snap.l;
    const untrackedPreInstallRemote =
      tracksEndpointKey && Boolean(self._agentConfig) && !snap.l && !snap.k;
    const staleRemoteForOtherRemote =
      tracksEndpointKey &&
      !isLocalBound(self) &&
      liveCfg?.provider !== LOCAL_ID &&
      Boolean(snap.k && snap.k !== liveRemoteKey);
    if (
      staleRemoteForLocal ||
      staleLocalForRemote ||
      untrackedPreInstallRemote ||
      staleRemoteForOtherRemote
    ) {
      // Stale or untracked pre-install `_agentConfig` was rebuilt: drop `_agent` without aborting
      // queued recovery so `!this._agent` re-runs verified init cleanly (Opus R53 P3-1, Codex R55 P2,
      // Codex R56 P1 #3, Codex R58 P1 #1 & P2 #4).
      self._agent = null;
      return;
    }
    wrapAgentStreamForApprovalBinding();

    const localTurnSwitchedAway =
      (activeTurnStartedLocal || activeGenerateTurns.some((t) => t.loc)) &&
      (!snap.l || snap.b);

    if (localTurnSwitchedAway || (turnDepth > 0 && snap.b)) {
      abortLocalTurnForProviderChange();
      return;
    }

    if (localHistoryTainted && !snap.l && turnDepth === 0) {
      stripLocalHistoryInPlace();
    }

    if (pendingBindings.size > 0 && isFn(this.rejectToolCall)) {
      for (const [toolCallId, binding] of [...pendingBindings.entries()]) {
        if (!matchesSnapshot(binding, snap)) {
          pendingBindings.delete(toolCallId);
          this.rejectToolCall(toolCallId, APPROVAL_CHANGED_MSG);
        }
      }
    }
  };

  if (isFn(origApproveToolCall)) {
    manager.approveToolCall = function guardedApproveToolCall(
      this: GuardableAgentManager,
      toolCallId: string,
      reason?: string,
    ) {
      const binding = pendingBindings.get(toolCallId);
      if (binding && !matchesCurrentImplementation(binding)) {
        pendingBindings.delete(toolCallId);
        this.rejectToolCall?.(toolCallId, APPROVAL_CHANGED_MSG);
        return;
      }
      return origApproveToolCall.call(this, toolCallId, reason);
    };
  }

  if (isFn(origHandleApprovalRequest)) {
    manager._handleApprovalRequest = async function guardedHandleApprovalRequest(
      this: GuardableAgentManager,
      part,
      result,
    ) {
      const toolCallId = part?.toolCall?.toolCallId;
      const toolName = part?.toolCall?.toolName;
      const approvalId = part?.approvalId;

      // Prefer the immutable binding captured from the emitting stream; fall back to
      // current `_agentConfig` only when invoked directly without an intercepted stream.
      let binding: ApprovalBinding | undefined =
        (isStr(approvalId) ? approvalIdBindings.get(approvalId) : undefined) ??
        (isStr(toolCallId) ? toolCallBindings.get(toolCallId) : undefined);
      if (!binding && isStr(toolName)) {
        const snap = captureCurrentSnapshot();
        binding = {
          c: toolCallId,
          n: toolName,
          i: snap.t[toolName],
          p: snap.p,
          l: snap.l,
        };
      }
      if (binding && isStr(approvalId) && !approvalIdBindings.has(approvalId)) {
        approvalIdBindings.set(approvalId, binding);
      }

      // If a rebuild ALREADY replaced the tool or switched providers before this request
      // was handled (e.g. second approval from an earlier stream), deny immediately without prompting.
      if (binding && !matchesCurrentImplementation(binding)) {
        if (binding.l && !isCurrentAgentStrictlyLocal()) {
          result.aborted = true;
          abortLocalTurnForProviderChange();
          return;
        }
        result.approvalProcessed = true;
        const denied = { type: K_TAR, approvalId, approved: false };
        if (result.approvalResponse && isArr(result.approvalResponse.content)) {
          result.approvalResponse.content.push(denied);
        } else {
          result.approvalResponse = { role: "tool", content: [denied] };
        }
        return;
      }

      if (binding && isStr(toolCallId)) {
        pendingBindings.set(toolCallId, binding);
      }
      try {
        await origHandleApprovalRequest.call(this, part, result);
        if (activeTurnAbortedForProviderSwitch) {
          result.aborted = true;
        }
        if (binding && !matchesCurrentImplementation(binding) && isArr(result?.approvalResponse?.content)) {
          for (const entry of result.approvalResponse.content) {
            if (entry && entry.type === K_TAR && entry.approvalId === approvalId) {
              entry.approved = false;
            }
          }
        }
      } finally {
        if (isStr(toolCallId)) {
          pendingBindings.delete(toolCallId);
        }
      }
    };
  }

  wrapAgentStreamForApprovalBinding();
  return true;
}

/**
 * Installs persistent chat-level local-history isolation on a Jupyternaut `Persona` instance:
 * - Persists local chat keys & message IDs into `LocalChatPrivacyStore` so reopening a saved
 *   `.chat` file and switching to a remote provider still isolates its local transcript and attachments.
 * - Filters local-origin messages out of `_rebuildHistory()` BEFORE `processAttachments()` runs
 *   for remote providers, while preserving post-switch remote messages for multi-turn context.
 */
export function installZeroEgressPersonaGuard(
  persona: GuardablePersona | null | undefined,
  store: LocalChatPrivacyStore,
): boolean {
  if (!isObj(persona)) return false;
  if (guardedPersonas.has(persona)) return true;
  guardedPersonas.add(persona);

  const getModel = (): GuardableChatModel | undefined => persona._model ?? persona.model;
  const getMsgs = (): readonly GuardableChatMessage[] => getModel()?.messages ?? [];
  const getChatKey = (): string | undefined => {
    const m = getModel();
    return m?.name || m?.id || undefined;
  };
  const getAgent = (): GuardableAgentManager | undefined => persona.agentManager ?? persona._agent;
  const isLocalProviderConfigId = (configId: string | undefined): boolean => {
    if (!configId) return false;
    if (configId === LOCAL_ID) return true;
    return (
      getProv(getSm(persona), configId)?.provider === LOCAL_ID ||
      getProv(getSm(getAgent()), configId)?.provider === LOCAL_ID
    );
  };
  const isMgrLocal = (m: GuardableAgentManager | undefined = getAgent()): boolean =>
    isLocalProviderConfigId(getActive(m));
  const isKnownRemoteProviderConfigId = (configId: string | undefined): boolean => {
    if (!configId || configId === LOCAL_ID || isLocalProviderConfigId(configId)) return false;
    const cfg = getProv(getSm(getAgent()), configId) ?? getProv(getSm(persona), configId);
    return Boolean(cfg && cfg.provider && cfg.provider !== LOCAL_ID);
  };

  const isAgentStrictlyLocal = (mgr: GuardableAgentManager | undefined): boolean => {
    const cfg = getCfg(mgr);
    return Boolean(
      mgr &&
        mgr._agent !== null &&
        (cfg?.providerInfo?.id === LOCAL_ID ||
          (cfg?.model !== undefined && isLocalModelFn(cfg.model))),
    );
  };

  // Per-persona turn isolation state so overlapping `_respond()` calls neither cross-block nor
  // cross-attribute user prompts or bot replies, and in-flight remote prompts are NOT persisted
  // to disk until the turn actually completes without touching a local model/agent.
  const activeTurns = new Set<LocalTurnGuardContext>();
  const inFlightRemotePromptIds = new Set<string>();
  const knownPromptIds = new Set<string>();
  const claimedBotIds = new Set<string>();

  let disposed = false;
  const disposeUnsubs = new Set<() => void>();
  const attachedBridges = new WeakSet<ManagerPrivacyBridge>();
  const cleanupPersona = (): void => {
    if (disposed) return;
    disposed = true;
    for (const unsub of disposeUnsubs) unsub();
    disposeUnsubs.clear();
    try {
      getModel()?.disposed?.disconnect?.(cleanupPersona);
    } catch {
      // Ignore already-disposed signal
    }
  };
  getModel()?.disposed?.connect?.(cleanupPersona);
  const origDispose = persona.dispose;
  if (isFn(origDispose)) {
    persona.dispose = function guardedPersonaDispose(this: GuardablePersona) {
      cleanupPersona();
      return origDispose.call(this);
    };
  }

  const getActiveTurnCandidates = (): readonly LocalTurnGuardContext[] => [...activeTurns];

  const attachImplicitResolver = (mgr: GuardableAgentManager | undefined): void => {
    if (!mgr) return;
    const bridge = getBridge(mgr);
    if (bridge) {
      if (!disposed && !attachedBridges.has(bridge)) {
        attachedBridges.add(bridge);
        disposeUnsubs.add(bridge.ap(getActiveTurnCandidates));
      }
      return;
    }
    let state = personaUnguardedTurnState.get(mgr);
    if (!state) {
      state = { p: undefined, q: [getActiveTurnCandidates] };
      personaUnguardedTurnState.set(mgr, state);
      const origMgrGenerate = mgr.generateResponse;
      if (isFn(origMgrGenerate)) {
        const capturedState = state;
        mgr.generateResponse = async function personaGuardedGenerateResponse(
          this: GuardableAgentManager,
          message: unknown,
        ) {
          const turn =
            capturedState.p ?? resolveImplicitTurnFromPools(capturedState.q, message);
          if (capturedState.p === turn) {
            capturedState.p = undefined;
          }
          const hasAgentConfig = Boolean(getCfg(this));
          const isCurLocal = () => isLocalProviderConfigId(getActive(this));
          const entryLocal = hasAgentConfig
            ? isAgentStrictlyLocal(this) && isCurLocal()
            : isCurLocal();
          if (turn?.loc && !entryLocal) {
            turn.blk = true;
            turn.hit = true;
            emitAgentError(this, LOCAL_SWITCHED_MSG);
            return;
          }
          if (
            turn?.rk &&
            !isCurLocal() &&
            getRemoteEndpointKey(this) !== turn.rk
          ) {
            turn.blk = true;
            emitAgentError(this, PROVIDER_SWITCHED_MSG);
            return;
          }
          if (turn) {
            turn.st = true;
            if (entryLocal || isAgentStrictlyLocal(this) || isCurLocal()) {
              turn.hit = true;
            }
            turn.onS?.();
          }
          try {
            return await origMgrGenerate.call(this, message);
          } finally {
            if (turn) {
              if (isAgentStrictlyLocal(this) || isCurLocal()) {
                turn.hit = true;
              }
              turn.onE?.();
            }
          }
        };
      }
    } else if (!state.q.includes(getActiveTurnCandidates)) {
      state.q.push(getActiveTurnCandidates);
    }
  };

  // Sync once per operation using a zero-copy O(1) snapshot so reopening a saved chat with
  // local or unknown-provenance messages taints its AgentManager without blocking the main thread.
  const syncReopenedLocalTaint = (): LocalChatPrivacySnapshot => {
    const chatKey = getChatKey();
    const msgs = getMsgs();
    const snap = store.snapshot();
    const explicitLocalIds: string[] = [];
    let hasLocalOrUnknownMsg = snap.isLocalChat(chatKey);
    for (const m of msgs) {
      if (m.metadata?.model?.id && isLocalProviderConfigId(m.metadata.model.id) && isStr(m.id)) {
        explicitLocalIds.push(m.id);
      }
      if (isStr(m.id) && inFlightRemotePromptIds.has(m.id)) {
        continue;
      }
      if (!hasLocalOrUnknownMsg && snap.isMessageLocalOnly(chatKey, m, isLocalProviderConfigId)) {
        hasLocalOrUnknownMsg = true;
      }
    }
    if (explicitLocalIds.length > 0) {
      store.markLocalChat(chatKey, explicitLocalIds);
    }
    if (hasLocalOrUnknownMsg) {
      getBridge(getAgent())?.t();
    }
    return snap;
  };
  syncReopenedLocalTaint();
  void getModel()?.ready?.then(() => syncReopenedLocalTaint()).catch(() => {});

  type BridgeState = {
    c: number;
    h: number;
    i: Set<string>;
    o: WeakSet<object>;
    p: Set<string>;
    dm: Map<string, number>;
    da: Map<number, string | null>;
    s: boolean;
  };
  const bridgeStates = new WeakMap<ManagerPrivacyBridge, BridgeState>();
  const pruneDirectMaps = (b: ManagerPrivacyBridge, st: BridgeState): void => {
    if (st.dm.size === 0 && st.da.size === 0) return;
    const live = b.di(false);
    for (const [id, ds] of st.dm) {
      if (!live.has(ds)) st.dm.delete(id);
    }
    for (const ds of st.da.keys()) {
      if (!live.has(ds)) st.da.delete(ds);
    }
  };
  const syncBridgeClearState = (
    b: ManagerPrivacyBridge | undefined,
    upToMessageId?: string,
    fromClear = false,
  ) => {
    if (!b) return undefined;
    const st = getBridgeState(b);
    const liveCe = b.cs().ce;
    if (liveCe > st.c) {
      // Preserve in-flight pending event IDs BEFORE reading `getMsgs()`, and advance `st.c`
      // ONLY AFTER `getMsgs()` succeeds so a transient model-getter failure during `clearHistory()`
      // retries on the next synchronization instead of skipping the epoch (Codex R77 P1 #1).
      for (const pid of st.p) st.i.add(pid);
      if (fromClear) {
        st.dm.clear();
        st.da.clear();
      }
      const msgs = getMsgs();
      const idx = isStr(upToMessageId) ? msgs.findIndex((m) => m.id === upToMessageId) : -1;
      for (const m of idx === -1 ? msgs : msgs.slice(0, idx)) {
        if (isNonEmptyStr(m.id)) st.i.add(m.id);
        if (isObj(m)) st.o.add(m);
      }
      st.c = liveCe;
    }
    return st;
  };
  const getBridgeState = (b: ManagerPrivacyBridge) => {
    let st = bridgeStates.get(b);
    if (!st) {
      st = {
        c: 0,
        h: b.cs().hs,
        i: new Set<string>(),
        o: new WeakSet<object>(),
        p: new Set<string>(),
        dm: new Map<string, number>(),
        da: new Map<number, string | null>(),
        s: false,
      };
      bridgeStates.set(b, st);
      if (!disposed) {
        disposeUnsubs.add(
          b.oc(() => {
            if (!disposed) syncBridgeClearState(b, undefined, true);
          }),
        );
        disposeUnsubs.add(
          b.od((ds) => {
            if (disposed || st!.da.has(ds)) return;
            const msgs = getMsgs();
            let afterId: string | null = null;
            for (let i = msgs.length - 1; i >= 0; i--) {
              const id = msgs[i]?.id;
              if (isNonEmptyStr(id) && st!.dm.get(id) !== ds) {
                afterId = id;
                break;
              }
            }
            st!.da.set(ds, afterId);
          }),
        );
      }
    }
    return st;
  };
  const initB = getBridge(getAgent());
  if (initB) getBridgeState(initB);

  // Event-based reply attribution for Jupyternaut 0.22.0 (`_handleMessageStart`, `_handleToolCallStart`,
  // `_handleToolCallComplete`): intercepts `_model.sendMessage` per event so a local reply whose
  // async `sendMessage` / `_waitForMessage` completes during a subsequent remote turn is STILL
  // attributed to its originating local generation and NEVER claimed as remote history, and a
  // delayed reply whose clear epoch was superseded never leaks across `clearHistory()` (Codex R76 P1 #1).
  type EventOrigin = { l: boolean; br?: ManagerPrivacyBridge; ce?: number; ds?: number };
  const resolveEventOrigin = (eventKey: string | undefined): EventOrigin => {
    const mgr = getAgent();
    const bridge = getBridge(mgr);
    if (eventKey && bridge?.te()) {
      const rec = bridge.eo(eventKey);
      // Fail closed if the manager tracks events but this event ID was never recorded as remote.
      return { l: rec?.l !== false, br: bridge, ce: rec?.ce ?? bridge.cs().ce, ds: rec?.ds };
    }
    return {
      l: [...activeTurns].some((t) => t.loc || t.hit) || isMgrLocal(mgr) || isAgentStrictlyLocal(mgr),
      br: bridge,
      ce: bridge?.cs().ce,
    };
  };
  const isOriginCleared = (o: EventOrigin): boolean =>
    Boolean(o.br && o.ce !== undefined && o.br.cs().ce !== o.ce);

  const recordAttributedBotMessage = (
    chatMsgId: string | null | undefined,
    origin: EventOrigin,
    allowRemoteMark: boolean,
  ): void => {
    if (!isNonEmptyStr(chatMsgId)) return;
    claimedBotIds.add(chatMsgId);
    const cleared = isOriginCleared(origin);
    if (origin.br) {
      const st = getBridgeState(origin.br);
      if (cleared) st.i.add(chatMsgId);
      else if (origin.ds !== undefined) st.dm.set(chatMsgId, origin.ds);
    }
    if (origin.l) {
      store.markLocalChat(getChatKey(), [chatMsgId]);
    } else if (allowRemoteMark && !cleared) {
      store.markRemoteMessages([chatMsgId]);
    }
  };

  const createSendMessageProxyPersona = (
    self: GuardablePersona,
    origin: EventOrigin,
    allowRemoteMark: boolean,
    onCaptured?: (id: string) => void,
  ): GuardablePersona =>
    proxyWith(self, (target, prop) => {
      if (prop !== "_model" && prop !== "model") return undefined;
      const m = Reflect.get(target, prop, target) as GuardableChatModel | undefined;
      if (!m || !isFn(m.sendMessage)) return { value: m };
      return {
        value: wrapMethod(m, "sendMessage", async (...args: unknown[]) => {
          const chatMsgId = await m.sendMessage!(...args);
          if (isNonEmptyStr(chatMsgId)) {
            onCaptured?.(chatMsgId);
            if (origin.br && !isOriginCleared(origin)) {
              getBridgeState(origin.br).p.add(chatMsgId);
            }
            recordAttributedBotMessage(chatMsgId, origin, allowRemoteMark);
          }
          return chatMsgId;
        }),
      };
    });

  const wrapEventHandler = <E>(
    key: "_handleMessageStart" | "_handleToolCallStart" | "_handleToolCallComplete",
    getEventKey: (event: E) => string | undefined,
    allowRemoteMark: boolean,
    getFallbackId?: (self: GuardablePersona, event: E) => string | undefined,
  ): void => {
    const orig = persona[key] as ((event: E) => Promise<void> | void) | undefined;
    if (!isFn(orig)) return;
    (persona as Record<string, unknown>)[key] = async function guardedEventHandler(
      this: GuardablePersona,
      event: E,
    ) {
      const origin = resolveEventOrigin(getEventKey(event));
      const capturedIds: string[] = [];
      const proxied = createSendMessageProxyPersona(this, origin, allowRemoteMark, (id) => {
        capturedIds.push(id);
      });
      try {
        const res = await orig.call(proxied, event);
        if (capturedIds.length === 0 && getFallbackId) {
          const fallbackId = getFallbackId(this, event);
          if (isNonEmptyStr(fallbackId)) {
            capturedIds.push(fallbackId);
            recordAttributedBotMessage(fallbackId, origin, allowRemoteMark);
          }
        }
        return res;
      } finally {
        if (origin.br && capturedIds.length > 0) {
          const st = getBridgeState(origin.br);
          const cleared = isOriginCleared(origin);
          for (const id of capturedIds) {
            st.p.delete(id);
            if (cleared) st.i.add(id);
          }
        }
      }
    };
  };

  const hasEventMessageAttribution = isFn(persona._handleMessageStart);
  wrapEventHandler<{ type?: string; data?: { messageId?: string } }>(
    "_handleMessageStart",
    (e) => (isStr(e?.data?.messageId) ? `msg:${e.data.messageId}` : undefined),
    true,
    (self, e) => (isStr(e?.data?.messageId) ? self._streamingMessage?.get?.(e.data.messageId)?.id : undefined),
  );
  const toolEventKey = (e: { type?: string; data?: { callId?: string } }) =>
    isStr(e?.data?.callId) ? `tool:${e.data.callId}` : undefined;
  wrapEventHandler("_handleToolCallStart", toolEventKey, false);
  wrapEventHandler("_handleToolCallComplete", toolEventKey, false);

  const runTurnGenerateResponse = async (
    mgr: GuardableAgentManager,
    turn: LocalTurnGuardContext,
    message: unknown,
  ): Promise<unknown> => {
    turn.px = true;
    const bridge = getBridge(mgr);
    // Reject dispatch if the persona's manager/bridge was replaced mid-turn so a cancelled turn on
    // the original manager can never dispatch through a replacement manager whose counters match (Codex R71 P1 #2).
    if (turn.br && bridge !== turn.br) {
      turn.blk = true;
      if (turn.loc) {
        turn.hit = true;
        bridge?.t();
      }
      return;
    }
    if (bridge) {
      return await bridge.gt(turn, message);
    }
    attachImplicitResolver(mgr);
    const state = personaUnguardedTurnState.get(mgr);
    if (state) {
      const prev = state.p;
      state.p = turn;
      try {
        return await mgr.generateResponse?.(message);
      } finally {
        if (state.p === turn) {
          state.p = prev;
        }
      }
    }
    return await mgr.generateResponse?.(message);
  };

  const wrapPersonaAgentMethod = <K extends keyof GuardableAgentManager>(
    self: GuardablePersona,
    method: K,
    build: (mgr: GuardableAgentManager) => GuardableAgentManager[K],
  ): GuardablePersona =>
    proxyWith(self, (target, prop) => {
      if (prop !== "_agent" && prop !== "agentManager") return undefined;
      const mgr = Reflect.get(target, prop, target) as GuardableAgentManager | undefined;
      return { value: mgr && isFn(mgr[method]) ? wrapMethod(mgr, method, build(mgr)) : mgr };
    });

  const createPersonaTurnProxy = (self: GuardablePersona, turn: LocalTurnGuardContext): GuardablePersona =>
    wrapPersonaAgentMethod(self, "generateResponse", (mgr) => (msg) => runTurnGenerateResponse(mgr, turn, msg));

  const markLocalTurn = (chatKey: string | undefined, mgr: GuardableAgentManager | undefined, msgId?: string): void => {
    store.markLocalChat(chatKey, msgId ? [msgId] : []);
    getBridge(mgr)?.t();
  };

  type CancelSnap = ReturnType<ManagerPrivacyBridge["cs"]>;
  const wasCleared = (a: CancelSnap, b: CancelSnap): boolean =>
    a.pc || b.pc || b.ce !== a.ce || b.cc !== a.cc;
  // Conservative check: any prior clear or generation on a replacement bridge suppresses chat rebuilds.
  const hasBridgeActivity = (s: CancelSnap): boolean => s.ce > 0 || s.cc > 0 || s.pc || s.gs > 0;
  const getModelKey = (m: GuardableAgentManager | undefined): string | undefined => {
    const cfg = getProv(getSm(persona) ?? getSm(m), getActive(m)) as
      | { provider?: string; model?: string }
      | null
      | undefined;
    return cfg ? `${cfg.provider}:${cfg.model}` : undefined;
  };
  const isTurnDispatched = (t: LocalTurnGuardContext): boolean => t.ds || Boolean(t.chk?.());
  const cancelledPromptIds = new Set<string>();
  const pendingEntryTurns = new Set<{
    id: string;
    br?: ManagerPrivacyBridge;
    ce?: number;
    ss?: number;
  }>();
  const isTurnSnapCancelled = (
    t: { br?: ManagerPrivacyBridge; ce?: number; ss?: number },
    targetBridge: ManagerPrivacyBridge | undefined,
    live: CancelSnap | undefined,
  ): boolean => {
    if (t.br && targetBridge && t.br !== targetBridge) return true;
    const tLive = t.br ? t.br.cs() : live;
    return Boolean(
      tLive &&
        ((t.ce !== undefined && tLive.ce !== t.ce) || (t.ss !== undefined && tLive.ss !== t.ss)),
    );
  };
  const isCancelledPromptId = (
    id: unknown,
    targetBridge: ManagerPrivacyBridge | undefined,
    live: CancelSnap | undefined,
  ): boolean => {
    if (!isStr(id)) return false;
    if (cancelledPromptIds.has(id)) return true;
    for (const p of pendingEntryTurns) {
      if (p.id === id && isTurnSnapCancelled(p, targetBridge, live)) return true;
    }
    for (const t of activeTurns) {
      if (t.id === id && !isTurnDispatched(t) && isTurnSnapCancelled(t, targetBridge, live)) {
        return true;
      }
    }
    return false;
  };
  let pendingRebuild: (CancelSnap & { b: ManagerPrivacyBridge; seq: number; r: boolean }) | undefined;
  const resetSyncKeyIfStopped = (targetMgr: GuardableAgentManager | undefined): void => {
    if (!pendingRebuild) return;
    if (getBridge(targetMgr) !== pendingRebuild.b) {
      pendingRebuild = undefined;
      return;
    }
    const live = pendingRebuild.b.cs();
    if (live.ad || wasCleared(pendingRebuild, live) || live.gs !== pendingRebuild.gs) {
      pendingRebuild = undefined;
      return;
    }
    if (pendingRebuild.r || live.ss !== pendingRebuild.ss) {
      persona._currentModelKey = undefined;
      pendingRebuild = undefined;
    }
  };
  let nextRebuildIsAutoSync = false;
  const origSyncHistory = persona._syncHistory;
  const hasSyncHistory = isFn(origSyncHistory);
  if (hasSyncHistory) {
    persona._syncHistory = async function guardedSyncHistory(
      this: GuardablePersona,
      messageId: string,
    ) {
      const mgr = getAgent();
      const b = getBridge(mgr);
      syncBridgeClearState(b, messageId);
      if (b) {
        const st = getBridgeState(b);
        const live = b.cs();
        // If `stripLocalHistoryInPlace` stripped Local entries during an external provider switch
        // (outside Persona), invalidate `_currentModelKey` so returning to Local rebuilds context
        // (Opus R78 P2).
        if (live.hs !== st.h) {
          st.h = live.hs;
          persona._currentModelKey = undefined;
        }
        // Only skip `_syncHistory` while a direct generation is actively in-flight (`live.ad`)
        // so we never abort it; invalidate `_currentModelKey` when deferring so returning to a
        // prior provider (e.g. Local) still rebuilds context once settled (Codex R77 P2 #2).
        if (live.ad) {
          persona._currentModelKey = undefined;
          pendingRebuild = undefined;
          st.s = true;
          return;
        }
        if (!live.pc) {
          pruneDirectMaps(b, st);
        }
        if (!st.s && !hasBridgeActivity(live)) {
          persona._currentModelKey = undefined;
        }
        st.s = true;
      }
      resetSyncKeyIfStopped(mgr);
      // Scope auto-sync flag strictly to the synchronous `_rebuildHistory` call invoked by THIS
      // `origSyncHistory` frame so an overlapping explicit `persona.rebuildHistory()` during async
      // attachment processing NEVER inherits `isAutoSync = true` (Codex R77 P1 #2 & Opus R77 P3).
      const syncProxy = wrapMethod(this, "_rebuildHistory", (msgs) => {
        nextRebuildIsAutoSync = true;
        try {
          return this._rebuildHistory!(msgs);
        } finally {
          nextRebuildIsAutoSync = false;
        }
      });
      try {
        return await origSyncHistory.call(syncProxy, messageId);
      } finally {
        // When stale `persona._settingsModel` cannot resolve `mgr.activeProvider` (e.g. distinct-ID
        // swap to R2), upstream `_syncHistory` returns early leaving `_currentModelKey` stale on
        // the prior provider (e.g. Local), which would skip rebuilding on return (Codex R76 P2 #2).
        if (getModelKey(getAgent()) === undefined) {
          persona._currentModelKey = undefined;
        }
      }
    };
  }

  const origRespond = persona._respond;
  if (isFn(origRespond)) {
    let lastSeenProviderPick: string | undefined;
    const seenLocalProviderIds = new Set<string>();
    let pendingSwitch: { id: string; p: Promise<void> } | undefined;
    persona._respond = async function guardedPersonaRespond(
      this: GuardablePersona,
      messageId: string,
      body: string,
      attachments?: unknown[],
      provider?: string,
    ) {
      const prevPick = lastSeenProviderPick;
      if (isNonEmptyStr(provider)) {
        lastSeenProviderPick = provider;
      }
      const chatKey = getChatKey();
      const mgr = getAgent();
      attachImplicitResolver(mgr);
      const entryBridge = getBridge(mgr);
      const cancelAtEntry = entryBridge?.cs();
      const markCancelled = (): void => {
        if (messageId) cancelledPromptIds.add(messageId);
      };
      const settingsForLookup = getSm(mgr) ?? getSm(this);
      const hasProviderLookup = isFn(settingsForLookup?.getProvider);
      const hasExplicitProviderArg = isNonEmptyStr(provider);
      // Match Jupyternaut `_respond()` (`persona.js:119-123`): `setActiveProvider(provider)` is ONLY
      // called when `provider` resolves AND differs from `this._agent.activeProvider`.
      const hasValidExplicitProvider = Boolean(
        hasExplicitProviderArg && getProv(settingsForLookup, provider),
      );
      if (hasExplicitProviderArg && hasProviderLookup && !hasValidExplicitProvider) {
        // Explicit message selection (`metadata.model.id`) no longer resolves (deleted Remote or
        // Local provider): reject immediately rather than silently falling back to
        // `mgr.activeProvider` (Codex R61 P1 #1, R72 P2 #3 & Opus R72 P3-1).
        markCancelled();
        if (
          provider === LOCAL_ID ||
          seenLocalProviderIds.has(provider) ||
          (mgr && managerLocalProviderIds.get(mgr)?.has(provider)) ||
          isKnownLocalProviderId(settingsForLookup as never, provider)
        ) {
          markLocalTurn(chatKey, mgr, messageId);
        }
        emitAgentError(mgr, PROVIDER_SWITCHED_MSG);
        return;
      }
      const pickIsLocal = Boolean(provider && isLocalProviderConfigId(provider));
      // Fail-closed remembered-selection check (applies to BOTH same-ID forwarding AND differing-ID
      // switches before passing `provider` to `origRespond` — Opus R52 P0, Codex R52 P0-1 & R53 P0-3):
      // Once a provider ID has been used as Local in this chat/manager (or matches the previous turn's
      // sticky InputModel metadata), picking that ID after an in-place Local->Remote edit cannot
      // implicitly release Local consent (the user must pick a different Remote provider or opt in
      // via AI Settings).
      const isUntrustedStickyRemotePick = Boolean(
        hasValidExplicitProvider &&
          provider &&
          !pickIsLocal &&
          mgr &&
          isLocalBound(mgr) &&
          (provider === prevPick ||
            seenLocalProviderIds.has(provider) ||
            managerLocalProviderIds.get(mgr)?.has(provider)),
      );
      const targetProvider =
        hasValidExplicitProvider && !isUntrustedStickyRemotePick ? provider : undefined;
      let forwardedProviderArg: string | undefined = targetProvider;
      const mgrPin = (mgr as { _activeProvider?: unknown } | undefined)?._activeProvider;
      const mgrActive = getActive(mgr);
      const needsSameIdRemoteOptIn = Boolean(
        targetProvider &&
          !pickIsLocal &&
          mgrPin === "" &&
          mgr &&
          mgrActive === targetProvider &&
          isLocalBound(mgr),
      );
      const needsDifferingSwitch = Boolean(targetProvider && mgrActive !== targetProvider);
      let willSwitchProvider = needsDifferingSwitch || needsSameIdRemoteOptIn;
      // Capture Local / Remote origin BEFORE awaiting any switch so:
      // - an unpicked Local prompt stays Local across delayed attachments & overlapping switches (Codex R54 P0-1 & R55 P0-2),
      // - an explicit Local pick stays Local even if that ID is reassigned to Remote mid-init (Codex R55 P0-3),
      // - a Remote turn retains its intended Remote endpoint across async history/attachment work (Codex R54 P1 & R55 P1).
      const startedLocalAtEntry =
        !targetProvider &&
        Boolean(isMgrLocal(mgr) || (mgr && isLocalBound(mgr)));
      const entryStartedLocal = pickIsLocal || startedLocalAtEntry;
      const endpointKeyFor = (id: unknown): string | undefined =>
        getRemoteEndpointKey({ _settingsModel: settingsForLookup }, id);
      const intendedRemoteKeyAtEntry = !entryStartedLocal
        ? endpointKeyFor(targetProvider ?? mgrActive)
        : undefined;
      // Reject an unresolved non-Local submission immediately so async attachment reads never
      // adopt a different provider switched in mid-flight (Codex R60 P1 #2).
      if (!entryStartedLocal && hasProviderLookup && !intendedRemoteKeyAtEntry) {
        markCancelled();
        emitAgentError(mgr, isNonEmptyStr(mgrActive) ? PROVIDER_SWITCHED_MSG : NO_PROVIDER_MSG);
        return;
      }

      const checkSwitchedAway = (): boolean => {
        if (entryStartedLocal && !isMgrLocal(mgr)) {
          markCancelled();
          markLocalTurn(chatKey, mgr, messageId);
          emitAgentError(mgr, LOCAL_SWITCHED_MSG);
          return true;
        }
        if (
          intendedRemoteKeyAtEntry &&
          !isMgrLocal(mgr) &&
          endpointKeyFor(getActive(mgr)) !== intendedRemoteKeyAtEntry
        ) {
          markCancelled();
          emitAgentError(mgr, PROVIDER_SWITCHED_MSG);
          return true;
        }
        return false;
      };

      const entryPendingRec = messageId
        ? { id: messageId, br: entryBridge, ce: cancelAtEntry?.ce, ss: cancelAtEntry?.ss }
        : undefined;
      if (entryPendingRec) pendingEntryTurns.add(entryPendingRec);
      try {
        if (willSwitchProvider && targetProvider && mgr && isFn(mgr.setActiveProvider)) {
          // Coordinate BOTH differing-ID and same-ID switches uniformly:
          // - Overwrites `pendingSwitch` synchronously so stale switches are invalidated (Codex R54 P0-1, Opus R54 P3-1).
          // - Clears `forwardedProviderArg` so `origRespond` never replays a superseded selection (Codex R52 P0-3).
          // - Catches rejections defensively so `_onMessagesUpdated` batches never drop messages (Opus R54 P3-2).
          forwardedProviderArg = undefined;
          let swP: Promise<void>;
          try {
            swP = Promise.resolve(mgr.setActiveProvider(targetProvider)).catch(() => {});
          } catch {
            swP = Promise.resolve();
          }
          const entry = { id: targetProvider, p: swP };
          pendingSwitch = entry;
          try {
            await swP;
          } finally {
            if (pendingSwitch === entry) {
              pendingSwitch = undefined;
            }
          }
          // If an explicit Local pick's target became non-Local (either switched away OR reassigned
          // in-place to Remote — Codex R55 P0-3) or another call switched to a DIFFERENT non-Local
          // endpoint / edited endpoint settings in place (Codex R57 P1 #4), block immediately.
          if (checkSwitchedAway()) return;
        } else if (
          pendingSwitch &&
          getActive(mgr) === pendingSwitch.id &&
          (!targetProvider || targetProvider === pendingSwitch.id)
        ) {
          // Coordinate overlapping matching/unpicked prompts with an in-flight switch (both same-ID
          // and differing-ID — Codex R53 P2-2 & R54 P2-2) so neither observes a stale `_agent` snapshot.
          const inFlight = pendingSwitch;
          await inFlight.p;
          // Clear unconditionally once coordinated so a superseded waiter never replays a stale
          // Remote pick after a newer Local switch (Codex R55 P0-1 & Opus R55 P1).
          if (forwardedProviderArg === inFlight.id) {
            forwardedProviderArg = undefined;
          }
          if (checkSwitchedAway()) return;
        }
      } finally {
        if (entryPendingRec) pendingEntryTurns.delete(entryPendingRec);
      }

      const selfSm = getSm(this);
      const effectiveProviderId =
        forwardedProviderArg && getProv(selfSm, forwardedProviderArg)
          ? forwardedProviderArg
          : getActive(mgr);
      const startAgentLocal = isAgentStrictlyLocal(mgr);
      const isLocal =
        entryStartedLocal ||
        isLocalProviderConfigId(effectiveProviderId) ||
        (!willSwitchProvider && startAgentLocal);
      if (isLocalProviderConfigId(effectiveProviderId) && isStr(effectiveProviderId)) {
        seenLocalProviderIds.add(effectiveProviderId);
      }
      const intendedRemoteKey = !isLocal
        ? (intendedRemoteKeyAtEntry ?? endpointKeyFor(effectiveProviderId))
        : undefined;
      const mgrCfgPid = getCfg(mgr)?.providerInfo?.id;
      const isConfirmedRemote =
        !isLocal &&
        (isKnownRemoteProviderConfigId(effectiveProviderId) ||
          (!selfSm?.getProvider &&
            Boolean(mgrCfgPid) &&
            mgrCfgPid !== LOCAL_ID &&
            !startAgentLocal));

      if (messageId) {
        knownPromptIds.add(messageId);
      }

      // Check early cancellation (or mid-switch manager swap) BEFORE registering
      // `inFlightRemotePromptIds` so cancelled turns never leave stale in-flight IDs (Codex R67 P3 & R71 P1 #2).
      const liveCancel = entryBridge?.cs();
      const swappedBeforeRun = Boolean(entryBridge && getBridge(getAgent()) !== entryBridge);
      if (
        swappedBeforeRun ||
        (cancelAtEntry &&
          liveCancel &&
          (liveCancel.ce !== cancelAtEntry.ce || liveCancel.ss !== cancelAtEntry.ss))
      ) {
        markCancelled();
        if (isLocal) markLocalTurn(chatKey, mgr, messageId);
        return;
      }

      // Register local turns immediately; hold remote prompt IDs in-memory (`inFlightRemotePromptIds`)
      // and persist them to `store` ONLY in `finally` after confirming the turn never touched a local model!
      if (isLocal) {
        markLocalTurn(chatKey, mgr, messageId);
      } else if (isConfirmedRemote && messageId) {
        inFlightRemotePromptIds.add(messageId);
      }

      syncReopenedLocalTaint();
      const beforeIds = new Set(
        getMsgs().map((m) => m.id).filter((id): id is string => isStr(id)),
      );

      let preGenBotIds = new Set<string>();
      const turnBotReplies: GuardableChatMessage[] = [];
      const captureTurnBotReplies = (baselineIds: ReadonlySet<string>) => {
        for (const m of getMsgs()) {
          if (!isNonEmptyStr(m.id)) continue;
          if (m.sender?.bot !== true) continue;
          if (baselineIds.has(m.id) || claimedBotIds.has(m.id) || knownPromptIds.has(m.id)) continue;
          claimedBotIds.add(m.id);
          turnBotReplies.push(m);
        }
      };

      const turn: LocalTurnGuardContext = {
        id: messageId,
        b: body,
        br: entryBridge,
        loc: isLocal,
        rk: intendedRemoteKey,
        ce: cancelAtEntry?.ce,
        ss: cancelAtEntry?.ss,
        hit: isLocal,
        st: false,
        ds: false,
        blk: false,
        px: false,
        onS: () => {
          preGenBotIds = new Set(
            getMsgs()
              .filter((m) => m.sender?.bot === true && isStr(m.id))
              .map((m) => m.id as string),
          );
        },
        onE: () => {
          if (!hasEventMessageAttribution) {
            captureTurnBotReplies(preGenBotIds);
          }
        },
      };

      activeTurns.add(turn);
      if (!hasSyncHistory) resetSyncKeyIfStopped(mgr);
      const turnProxy = createPersonaTurnProxy(this, turn);
      try {
        await origRespond.call(turnProxy, messageId, body, attachments, forwardedProviderArg);
      } finally {
        activeTurns.delete(turn);
        const endMgr = getAgent();
        const endCancel = entryBridge?.cs();
        const swappedBridgeAtEnd = Boolean(entryBridge && getBridge(endMgr) !== entryBridge);
        if (messageId) {
          inFlightRemotePromptIds.delete(messageId);
          // Exclude any undispatched turn (including pre-dispatch `beforeCheck()` aborts where
          // `turn.st` was set but `isTurnDispatched(turn)` is false, while preserving already-dispatched
          // step-1 turns — Codex R71/R72 P2 & Opus R72 P3-2).
          if (
            !isTurnDispatched(turn) &&
            (turn.blk ||
              swappedBridgeAtEnd ||
              Boolean(
                cancelAtEntry &&
                  endCancel &&
                  (endCancel.ce !== cancelAtEntry.ce || endCancel.ss !== cancelAtEntry.ss),
              ))
          ) {
            markCancelled();
          }
        }
        // Only sweep trailing bot replies by time window when event-based message attribution
        // (`_handleMessageStart`) is unavailable, this turn was NOT blocked, and no other turn is in flight.
        if (!hasEventMessageAttribution && !turn.blk && activeTurns.size === 0) {
          captureTurnBotReplies(beforeIds);
        }
        const endLocal =
          turn.hit ||
          isLocal ||
          (!turn.st && (isMgrLocal(endMgr) || isAgentStrictlyLocal(endMgr)));
        if (endLocal) {
          const allLocalIds: string[] = [];
          if (messageId) allLocalIds.push(messageId);
          for (const m of turnBotReplies) {
            if (isStr(m.id)) allLocalIds.push(m.id);
          }
          store.markLocalChat(chatKey, allLocalIds);
        } else if (isConfirmedRemote && !turn.blk) {
          const localNewIds: string[] = [];
          const remoteNewIds: string[] = [];
          if (messageId) remoteNewIds.push(messageId);
          // When `_handleMessageStart` is present, bot replies are attributed exclusively via their
          // originating `message_start` event so a late local reply can never be marked remote!
          if (!hasEventMessageAttribution) {
            for (const m of turnBotReplies) {
              const id = m.id as string;
              if (m.metadata?.model?.id && isLocalProviderConfigId(m.metadata.model.id)) {
                localNewIds.push(id);
              } else {
                remoteNewIds.push(id);
              }
            }
          }
          if (localNewIds.length > 0) {
            store.markLocalChat(chatKey, localNewIds);
          }
          if (remoteNewIds.length > 0) {
            store.markRemoteMessages(remoteNewIds);
          }
        }
      }
    };
  }

  const origRebuildHistory = persona._rebuildHistory;
  if (isFn(origRebuildHistory)) {
    let rebuildHistorySeq = 0;
    persona._rebuildHistory = async function guardedRebuildHistory(
      this: GuardablePersona,
      messages?: readonly GuardableChatMessage[],
    ) {
      const myRebuildSeq = ++rebuildHistorySeq;
      const isAutoSync = nextRebuildIsAutoSync;
      nextRebuildIsAutoSync = false;
      const snap = syncReopenedLocalTaint();
      const source = messages ?? getMsgs();
      const mgr = getAgent();
      const bridge = getBridge(mgr);
      const cancelAtStart = bridge?.cs();
      pendingRebuild =
        bridge && cancelAtStart
          ? { b: bridge, ...cancelAtStart, seq: myRebuildSeq, r: false }
          : undefined;
      const isLocal = isMgrLocal(mgr) || isAgentStrictlyLocal(mgr);
      const clearedState = syncBridgeClearState(bridge);
      const liveSource = source.filter(
        (m) =>
          !(clearedState && ((isStr(m.id) && clearedState.i.has(m.id)) || clearedState.o.has(m))) &&
          !isCancelledPromptId(m.id, bridge, cancelAtStart),
      );
      const chatKey = getChatKey();
      const eligibleSource = isLocal
        ? liveSource
        : liveSource.filter((m) => !snap.isMessageLocalOnly(chatKey, m, isLocalProviderConfigId));
      // For auto-sync rebuilds (`_syncHistory`), deduplicate direct-generation bot replies that
      // connected Personas also inserted into `model.messages` and compute exact chronological
      // splice indices so direct conversations keep their original order with zero duplicate
      // assistant turns (Codex R77 P2 #1 & Opus R77 P2).
      let directAnchors: Map<number, number> | undefined;
      let rebuildInput = eligibleSource;
      if (isAutoSync && bridge) {
        const liveDirectIds = bridge.di(!isLocal);
        directAnchors = new Map<number, number>();
        if (liveDirectIds.size > 0) {
          const deduped: GuardableChatMessage[] = [];
          const emittedIsBot: boolean[] = [];
          const botPosByDs = new Map<number, number>();
          const emittedAfterId = new Map<string, number>();
          let emittedIdx = 0;
          for (const m of eligibleSource) {
            const msgDs = isNonEmptyStr(m.id) ? clearedState?.dm.get(m.id) : undefined;
            if (msgDs !== undefined && liveDirectIds.has(msgDs)) {
              if (!botPosByDs.has(msgDs)) botPosByDs.set(msgDs, emittedIdx);
              continue;
            }
            deduped.push(m);
            const atts = (m as { attachments?: unknown }).attachments;
            if ((m.sender?.bot !== true && isArr(atts) && atts.length > 0) || Boolean(m.body)) {
              emittedIsBot.push(m.sender?.bot === true);
              emittedIdx += 1;
            }
            if (isNonEmptyStr(m.id)) emittedAfterId.set(m.id, emittedIdx);
          }
          for (const ds of liveDirectIds) {
            let daAnchor: number | undefined;
            if (clearedState?.da.has(ds)) {
              const afterId = clearedState.da.get(ds);
              if (afterId === null) {
                daAnchor = 0;
              } else if (afterId !== undefined && emittedAfterId.has(afterId)) {
                daAnchor = emittedAfterId.get(afterId)!;
              } else if (afterId !== undefined) {
                const srcIdx = source.findIndex((m) => m.id === afterId);
                if (srcIdx >= 0) {
                  let anchor = 0;
                  for (let i = srcIdx - 1; i >= 0; i--) {
                    const prevId = source[i]?.id;
                    if (isNonEmptyStr(prevId) && emittedAfterId.has(prevId)) {
                      anchor = emittedAfterId.get(prevId)!;
                      break;
                    }
                  }
                  daAnchor = anchor;
                }
              }
            }
            // Advance past any immediately following assistant replies of the preceding turn so
            // delayed Persona + direct deliveries never split an earlier user turn from its answer
            // (Codex R79 P2).
            while (daAnchor !== undefined && daAnchor < emittedIsBot.length && emittedIsBot[daAnchor]) {
              daAnchor += 1;
            }
            const botAnchor = botPosByDs.get(ds);
            // Prefer the earlier of completion-time preceding-message anchor (`daAnchor`) and
            // chat-model bot position (`botAnchor`) so delayed `sendMessage` / WebSocket delivery
            // never moves a completed direct conversation after later turns (Codex R78 P2 #2).
            directAnchors.set(
              ds,
              daAnchor !== undefined && botAnchor !== undefined
                ? Math.min(daAnchor, botAnchor)
                : (daAnchor ?? botAnchor ?? emittedIdx),
            );
          }
          rebuildInput = deduped;
        }
      }
      // Scope trusted remote history commits strictly to THIS filtered rebuild and reject
      // superseded rebuilds, swapped bridges, intervening direct generations (`gs`), or
      // post-clear / pending-clear / post-stop stale commits on BOTH trusted & ordinary paths.
      // On Stop-only or bridge-swap drops, retain an epoch-bound `pendingRebuild` record so
      // the next `_respond` resyncs ONLY if no clear or direct generation intervened
      // (Codex R71 P1/P2 & Opus R71 Nit 1/2).
      const wrapHistoryProxy = (self: GuardablePersona, trustedRemote: boolean): GuardablePersona =>
        wrapPersonaAgentMethod(self, "setHistory", (targetMgr) => (msgs) => {
          const b = getBridge(targetMgr);
          const superseded = myRebuildSeq !== rebuildHistorySeq;
          const swappedBridge = Boolean(cancelAtStart && b !== bridge);
          const live = b && b === bridge ? b.cs() : undefined;
          const cleared = Boolean(
            cancelAtStart?.pc || live?.pc || (cancelAtStart && live && wasCleared(cancelAtStart, live)),
          );
          const genIntervened = Boolean(
            cancelAtStart && live && (live.gs !== cancelAtStart.gs || live.ad),
          );
          if (superseded || cleared || genIntervened) {
            if (pendingRebuild?.seq === myRebuildSeq) pendingRebuild = undefined;
            return;
          }
          if (swappedBridge) {
            if (b) syncBridgeClearState(b);
            if (pendingRebuild?.seq === myRebuildSeq) {
              const bSnap = b?.cs();
              pendingRebuild =
                b && bSnap && !hasBridgeActivity(bSnap)
                  ? { b, ...bSnap, seq: myRebuildSeq, r: true }
                  : undefined;
            }
            return;
          }
          if (cancelAtStart && live && live.ss !== cancelAtStart.ss) {
            if (pendingRebuild?.seq === myRebuildSeq) {
              pendingRebuild.r = true;
            }
            return;
          }
          pendingRebuild = undefined;
          if (b) {
            b.ct(msgs, trustedRemote, directAnchors);
            pruneDirectMaps(b, getBridgeState(b));
            return;
          }
          return targetMgr.setHistory?.(msgs);
        });

      try {
        if (isLocal) {
          markLocalTurn(chatKey, mgr);
          return await origRebuildHistory.call(wrapHistoryProxy(this, false), rebuildInput);
        }
        const proxied = wrapHistoryProxy(this, true);
        // Synchronous-only trust window covers closure-based sync mocks without ever spanning an `await`.
        const rebuildP = bridge
          ? bridge.rt(() => origRebuildHistory.call(proxied, rebuildInput))
          : origRebuildHistory.call(proxied, rebuildInput);
        return await rebuildP;
      } finally {
        if (pendingRebuild?.seq === myRebuildSeq && !pendingRebuild.r) {
          const live = pendingRebuild.b.cs();
          if (
            !live.ad &&
            !wasCleared(pendingRebuild, live) &&
            live.gs === pendingRebuild.gs &&
            live.ss !== pendingRebuild.ss
          ) {
            pendingRebuild.r = true;
          } else {
            pendingRebuild = undefined;
          }
        }
      }
    };
  }

  return true;
}

/** Connects persistent local-chat history isolation to `IPersonaRegistry` for all existing & future chats. */
export function installZeroEgressPersonaRegistryGuard(
  registry: GuardablePersonaRegistry | null | undefined,
  store: LocalChatPrivacyStore = new LocalChatPrivacyStore(),
): boolean {
  if (!isObj(registry)) return false;
  if (guardedPersonaRegistries.has(registry)) return true;
  guardedPersonaRegistries.add(registry);

  if (registry._personas instanceof Map) {
    for (const persona of registry._personas.values()) {
      installZeroEgressPersonaGuard(persona, store);
    }
  }
  registry.personaAdded?.connect((_sender, persona) => {
    installZeroEgressPersonaGuard(persona, store);
  });
  return true;
}

/**
 * Installs zero-egress runtime tool filtering and approval binding across all existing
 * and future `AgentManager` instances created by `IAgentManagerFactory`.
 */
export function installZeroEgressFactoryGuard(
  factory: GuardableAgentManagerFactory | null | undefined,
  deps: ZeroEgressGuardDeps,
): ZeroEgressFactoryGuardHandle {
  if (!isObj(factory) || !isFn(factory.createAgent)) {
    return { attached: false, hasUnguardedManager: () => true };
  }
  const existing = guardedAgentFactories.get(factory);
  if (existing) return existing;

  let unguardedManagerSeen = false;
  const handle: ZeroEgressFactoryGuardHandle = {
    attached: true,
    hasUnguardedManager: () => unguardedManagerSeen,
  };
  guardedAgentFactories.set(factory, handle);

  const bindImplicitLocalManager = (
    manager: GuardableAgentManager,
    providersList: ReadonlyArray<{ id?: string; provider?: string }> | undefined,
    fallbackAgentConfig: boolean,
  ): void => {
    const pin = (manager as { _activeProvider?: unknown })._activeProvider;
    const hasPin = isNonEmptyStr(pin);
    const effectiveId = hasPin ? pin : getActive(manager);
    if (!isNonEmptyStr(effectiveId)) return;
    const firstMatch = isArr(providersList)
      ? providersList.find((p) => p?.id === effectiveId)
      : undefined;
    // Mirror Jupyternaut's `getProvider()` first-match semantics so Local-first duplicates
    // stay protected (R50-B) while Remote-first duplicates and unsettled Remote overrides
    // are NOT misclassified as Local (Codex R48 P0-2/P2-1, R49 P0-2 & Opus R50 P3-1).
    const isCurrentlyLocal =
      firstMatch !== undefined
        ? firstMatch.provider === LOCAL_ID
        : fallbackAgentConfig && getCfg(manager)?.providerInfo?.id === LOCAL_ID;
    if (isCurrentlyLocal) {
      if (hasPin) {
        markImplicitLocalManagerProvider(manager, pin);
      } else if (isFn(manager.setActiveProvider)) {
        // Empty-pin manager (e.g. `activeProvider: ""`) resolving to Local default still
        // acquires Local consent provenance (Codex R51 P0-3 & Opus R52 P3-2).
        setLocalBound(manager, true);
      }
      recordManagerLocalProviderId(manager, effectiveId);
    }
  };

  const origCreateAgent = factory.createAgent;
  factory.createAgent = function guardedCreateAgent(this: GuardableAgentManagerFactory, ...args: unknown[]) {
    const firstArg = args[0] as {
      activeProvider?: unknown;
      settingsModel?: {
        config?: {
          defaultProvider?: string;
          providers?: ReadonlyArray<{ id?: string; provider?: string }>;
        };
      };
    } | undefined;
    const explicitActiveProvider = isNonEmptyStr(firstArg?.activeProvider)
      ? firstArg.activeProvider
      : undefined;
    const manager = origCreateAgent.apply(this, args);
    if (isObj(manager)) {
      const providersList = firstArg?.settingsModel?.config?.providers;
      if (explicitActiveProvider) {
        markExplicitManagerProviderOverride(manager, explicitActiveProvider);
        const firstMatch = isArr(providersList)
          ? providersList.find((p) => p?.id === explicitActiveProvider)
          : undefined;
        // Explicitly creating a manager on a Local provider still binds Local-only consent so
        // later Remote reassignment requires fresh consent (Codex R50 P0-1 & Opus R50 P2).
        const isLocalExplicit = firstMatch?.provider === LOCAL_ID;
        setLocalBound(manager, isLocalExplicit);
        if (isLocalExplicit) {
          recordManagerLocalProviderId(manager, explicitActiveProvider);
        }
      } else {
        bindImplicitLocalManager(manager, providersList, false);
      }
    }
    if (!installZeroEgressAgentManagerGuard(manager, deps)) {
      unguardedManagerSeen = true;
    }
    return manager;
  };

  if (isArr(factory._agentManagers)) {
    const factorySm = (
      factory as {
        _settingsModel?: {
          config?: {
            defaultProvider?: string;
            providers?: ReadonlyArray<{ id?: string; provider?: string }>;
          };
        };
      }
    )._settingsModel;
    for (const manager of factory._agentManagers) {
      if (!installZeroEgressAgentManagerGuard(manager, deps)) {
        unguardedManagerSeen = true;
        continue;
      }
      const smCfg = (
        manager._settingsModel as {
          config?: { providers?: ReadonlyArray<{ id?: string; provider?: string }> };
        } | undefined
      )?.config ?? factorySm?.config;
      bindImplicitLocalManager(manager, smCfg?.providers, true);
      const cfg = manager._agentConfig;
      if (cfg?.providerInfo?.id === LOCAL_ID) {
        if (cfg.tools) {
          cfg.tools = manager._buildRuntimeTools?.({
            providerInfo: cfg.providerInfo,
            functionTools: cfg.tools,
            includeProviderTools: cfg.shouldUseTools !== false,
          });
          manager._rebuildAgent?.();
        }
        void manager.initializeAgent?.();
      }
    }
  }
  return handle;
}
