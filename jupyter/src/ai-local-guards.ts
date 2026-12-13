import {
  BROWSER_LOCAL_PROVIDER_ID,
  isBrowserLocalLanguageModel,
  isManagerLocalConsentBound,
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
const isFn = <T>(v: T): v is Extract<T, (...args: any[]) => any> => typeof v === "function";
const isStr = (v: unknown): v is string => typeof v === "string";
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isObj = <T>(v: T): v is Extract<NonNullable<T>, object> => Boolean(v && typeof v === "object");
const isArr = Array.isArray;
const proxyWith = <T extends object>(
  obj: T,
  onGet: (target: T, prop: string | symbol) => { value: unknown } | undefined,
): T =>
  new Proxy(obj, {
    get(target, prop) {
      const hit = onGet(target, prop);
      if (hit) return hit.value;
      const v = Reflect.get(target, prop, target);
      return isFn(v) ? v.bind(target) : v;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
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
}

export interface GuardablePersona {
  model?: GuardableChatModel;
  _model?: GuardableChatModel;
  agentManager?: GuardableAgentManager;
  _agent?: GuardableAgentManager;
  _streamingMessage?: Map<string, { id?: string }>;
  _settingsModel?: {
    config?: { defaultProvider?: string };
    getProvider?: (id?: string) => { id?: string; provider?: string } | null | undefined;
  };
  _respond?: (
    messageId: string,
    body: string,
    attachments?: unknown[],
    provider?: string,
  ) => Promise<void>;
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
  readonly body: string;
  readonly startedLocal: boolean;
  readonly intendedRemoteProviderId?: string;
  touchedLocal: boolean;
  generationStarted: boolean;
  generationBlocked: boolean;
  usedProxy: boolean;
  readonly onGenerationStart?: () => void;
  readonly onGenerationEnd?: () => void;
}

interface ManagerPrivacyBridge {
  markLocalTainted: () => void;
  runSyncTrustedRemoteHistory: <T>(fn: () => T) => T;
  commitTrustedRemoteHistory: (messages: unknown[]) => void;
  registerImplicitTurnCandidates: (getCandidates: () => readonly LocalTurnGuardContext[]) => void;
  generateResponseForTurn: (turn: LocalTurnGuardContext, message: unknown) => Promise<unknown>;
  hasEventOriginTracking: () => boolean;
  getEventOrigin: (eventKey: string) => boolean | undefined;
}

const guardedAgentManagers = new WeakSet<object>();
const managerPrivacyBridges = new WeakMap<object, ManagerPrivacyBridge>();
const personaUnguardedTurnState = new WeakMap<
  object,
  {
    pendingTurn: LocalTurnGuardContext | undefined;
    candidatePools: Array<() => readonly LocalTurnGuardContext[]>;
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
  const anyLocal = matchingCandidates.some((t) => t.startedLocal);
  let touched = false;
  return {
    body: "",
    startedLocal: anyLocal,
    get touchedLocal() {
      return touched;
    },
    set touchedLocal(value: boolean) {
      touched = value;
      if (value) {
        for (const c of matchingCandidates) {
          c.touchedLocal = true;
        }
      }
    },
    generationStarted: false,
    generationBlocked: false,
    usedProxy: false,
  };
}

function resolveImplicitTurnFromPools(
  pools: ReadonlyArray<() => readonly LocalTurnGuardContext[]>,
  message: unknown,
): LocalTurnGuardContext | undefined {
  const allCandidates: LocalTurnGuardContext[] = [];
  for (const getPool of pools) {
    for (const t of getPool()) {
      if (!t.usedProxy && !t.generationStarted) {
        allCandidates.push(t);
      }
    }
  }
  if (allCandidates.length === 0) return undefined;
  const bodyMatches = allCandidates.filter((t) => messageMatchesTurnBody(message, t.body));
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
  configId: string | undefined;
  providerId: string | undefined;
  model: unknown;
  isLocalModel: boolean;
  modelProviderMismatch: boolean;
  tools: Record<string, unknown>;
}

interface ApprovalBinding {
  toolCallId?: string;
  toolName: string;
  toolImpl: unknown;
  providerId: string | undefined;
  isLocalModel: boolean;
}

const isRemoteSnapshot = (s: AgentBuildSnapshot): boolean =>
  Boolean(s.providerId && s.providerId !== LOCAL_ID) ||
  (s.model !== undefined && !s.isLocalModel);

const getLiveProviderCfg = (
  mgr: GuardableAgentManager | null | undefined,
  id: unknown = mgr?.activeProvider,
): { id?: string; provider?: string } | null | undefined =>
  isNonEmptyStr(id) ? mgr?._settingsModel?.getProvider?.(id) : undefined;

const REMOTE_OPT_IN_MSG = "Neurodesk Local chat requires explicit Remote opt-in.";
const APPROVAL_CHANGED_MSG = "Tool implementation or provider changed while approval was pending.";
const LOCAL_SWITCHED_MSG = "Switched provider before a Neurodesk Local zero-egress prompt started.";
const PROVIDER_SWITCHED_MSG = "Provider switched before response started.";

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
  const origTextResponse = manager.textResponse;
  const origCreateModel = manager._createModel;

  let turnDepth = 0;
  let activeTurnStartedLocal = false;
  let activeTurnIntendedRemoteId: string | undefined;
  let activeTurnAbortedForProviderSwitch = false;
  let localHistoryTainted = false;
  let trustedRemoteHistoryDepth = 0;
  const trackPreparedConfigId = isFn(origSetActiveProvider) && isFn(origCreateModel);
  let lastPreparedConfigId: string | undefined =
    trackPreparedConfigId && manager._agent && isNonEmptyStr(manager.activeProvider)
      ? manager.activeProvider
      : undefined;
  let pendingExplicitTurn: LocalTurnGuardContext | undefined;
  const implicitTurnCandidatePools: Array<() => readonly LocalTurnGuardContext[]> = [];
  const activeGenerateTurns: LocalTurnGuardContext[] = [];
  let liveLocalStreams = 0;
  let lastYieldedStreamIsLocal: boolean | undefined = undefined;
  const eventOrigins = new Map<string, boolean>();
  const recordEventOrigin = (key: string, isLocal: boolean): void => {
    const prev = eventOrigins.get(key);
    eventOrigins.set(key, prev === true || isLocal);
    if (eventOrigins.size > 2000) {
      const oldest = eventOrigins.keys().next().value;
      if (oldest !== undefined) eventOrigins.delete(oldest);
    }
  };
  let eventOriginTrackingActive = false;
  const localOriginMessages = new WeakSet<object>();
  const remoteOriginMessages = new WeakSet<object>();
  const pendingBindings = new Map<string, ApprovalBinding>();
  const approvalIdBindings = new Map<string, ApprovalBinding>();
  const toolCallBindings = new Map<string, ApprovalBinding>();

  const captureCurrentSnapshot = (): AgentBuildSnapshot => {
    const providerId = manager._agentConfig?.providerInfo?.id;
    const model = manager._agentConfig?.model;
    const providerClaimsLocal = providerId === LOCAL_ID;
    const isBrandedLocal = model !== undefined ? isLocalModelFn(model) : false;
    // Reject mismatches in BOTH directions (remote model labeled local OR local model labeled remote).
    const modelProviderMismatch = model !== undefined && providerClaimsLocal !== isBrandedLocal;
    const isLocalModel =
      model !== undefined ? isBrandedLocal && providerClaimsLocal : providerClaimsLocal;
    return {
      configId: lastPreparedConfigId,
      providerId,
      model,
      isLocalModel,
      modelProviderMismatch,
      tools: { ...(manager._agentConfig?.tools ?? {}) },
    };
  };

  // Counts in-flight explicit per-chat Remote switches (`setActiveProvider(remote)`), scoped strictly
  // to the switch duration so concurrent Local turns during `Local -> Remote` do not rebind consent
  // (Codex R51 P2), while later Local reassignments / turns still bind Local consent (Codex R53 P0-1, Opus R53 P1).
  let pendingExplicitRemoteSwitches = 0;

  const bindLocalConsentIfAllowed = (
    mgr: GuardableAgentManager,
    liveId: unknown = mgr.activeProvider,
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
    const effectiveId = mgr.activeProvider;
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
    return snap.isLocalModel && !snap.modelProviderMismatch;
  };

  const matchesSnapshot = (binding: ApprovalBinding, snapshot: AgentBuildSnapshot): boolean => {
    if (snapshot.modelProviderMismatch) return false;
    if (snapshot.providerId !== binding.providerId) return false;
    if (snapshot.isLocalModel !== binding.isLocalModel) return false;
    const toolImpl = snapshot.tools[binding.toolName];
    return binding.toolImpl !== undefined && toolImpl === binding.toolImpl;
  };

  const matchesCurrentImplementation = (binding: ApprovalBinding): boolean =>
    matchesSnapshot(binding, captureCurrentSnapshot());

  const clearTurnBindings = (): void => {
    pendingBindings.clear();
    approvalIdBindings.clear();
    toolCallBindings.clear();
    activeTurnStartedLocal = false;
    activeTurnIntendedRemoteId = undefined;
    activeTurnAbortedForProviderSwitch = false;
  };

  const abortLocalTurnForProviderChange = (): void => {
    activeTurnAbortedForProviderSwitch = true;
    localHistoryTainted = true;
    if (isFn(manager.stopStreaming)) {
      manager.stopStreaming("Switched provider while a Neurodesk Local zero-egress turn was in progress.");
    }
  };

  // Directly filters `_history` WITHOUT calling `setHistory()` (which calls `stopStreaming()`
  // and would abort an active remote controller!), keeping post-switch remote messages intact.
  const stripLocalHistoryInPlace = (): void => {
    if (!localHistoryTainted || !isArr(manager._history)) return;
    manager._history = manager._history.filter(
      (m) => isObj(m) && remoteOriginMessages.has(m) && !localOriginMessages.has(m),
    );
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
      // Fail closed whenever ANY local stream is live (so a concurrent remote iterator cannot
      // overwrite local attribution); otherwise prefer the exact `agentSnapshot.isLocalModel` of
      // the yielding stream so rebuilding `_agentConfig` for local mid-stream does not misclassify
      // a lone remote stream's reply!
      const originIsLocal =
        liveLocalStreams > 0 ||
        (lastYieldedStreamIsLocal !== undefined
          ? lastYieldedStreamIsLocal
          : activeTurnStartedLocal ||
            activeGenerateTurns.some((t) => t.startedLocal || t.touchedLocal) ||
            isCurrentAgentStrictlyLocal());
      const data = event?.data as { messageId?: unknown; callId?: unknown } | undefined;
      if (event?.type === "message_start" && isStr(data?.messageId) && data.messageId) {
        recordEventOrigin(`msg:${data.messageId}`, originIsLocal);
      } else if (
        (event?.type === "tool_call_start" || event?.type === "tool_call_complete") &&
        isStr(data?.callId) &&
        data.callId
      ) {
        recordEventOrigin(`tool:${data.callId}`, originIsLocal);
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

  managerPrivacyBridges.set(manager, {
    markLocalTainted: () => {
      localHistoryTainted = true;
      tagHistoryEntries(true);
    },
    runSyncTrustedRemoteHistory: <T>(fn: () => T): T => {
      trustedRemoteHistoryDepth += 1;
      try {
        return fn();
      } finally {
        trustedRemoteHistoryDepth -= 1;
      }
    },
    commitTrustedRemoteHistory: (messages: unknown[]): void => {
      if (!isFn(origSetHistory)) return;
      origSetHistory.call(manager, messages);
      tagRemoteHistory(manager._history);
    },
    registerImplicitTurnCandidates: (getCandidates) => {
      if (!implicitTurnCandidatePools.includes(getCandidates)) {
        implicitTurnCandidatePools.push(getCandidates);
      }
    },
    generateResponseForTurn: async (turn, message) => {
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
    hasEventOriginTracking: () => eventOriginTrackingActive,
    getEventOrigin: (eventKey: string) => eventOrigins.get(eventKey),
  });

  const wrapAgentStreamForApprovalBinding = (): void => {
    const agent = manager._agent;
    if (!agent || !isFn(agent.stream)) return;
    const origStream = agent.stream;
    // Freeze the provider, model identity, and executable tool map for THIS built agent instance
    // so approvals emitted by its streams always bind to the emitting implementation.
    const agentSnapshot = captureCurrentSnapshot();

    agent.stream = async function guardedStream(
      this: typeof agent,
      args: { messages?: unknown[]; [key: string]: unknown },
    ) {
      // Never stream through a mismatched model/provider pairing or a Local-bound chat dispatched remotely.
      if (
        agentSnapshot.modelProviderMismatch ||
        (!agentSnapshot.isLocalModel && isLocalBoundDispatchedRemotely(manager, agentSnapshot, true))
      ) {
        throw makeAbortError();
      }
      if (turnDepth > 0 && !activeTurnStartedLocal && agentSnapshot.isLocalModel) {
        activeTurnStartedLocal = true;
      }
      if (agentSnapshot.isLocalModel) {
        localHistoryTainted = true;
        bindLocalConsentIfAllowed(manager);
        for (const t of activeGenerateTurns) {
          t.touchedLocal = true;
        }
      }
      if (
        activeTurnAbortedForProviderSwitch ||
        ((activeTurnStartedLocal || activeGenerateTurns.some((t) => t.startedLocal)) && !agentSnapshot.isLocalModel)
      ) {
        throw makeAbortError();
      }
      // Revalidate the intended Remote provider against the actual built agent BEFORE streaming so
      // a Remote-to-Remote switch during `initializeAgent()` (when `_agent === null`) never sends
      // prompt R to endpoint S (Codex R56 P1 #2).
      if (!agentSnapshot.isLocalModel) {
        let matchedTurn: LocalTurnGuardContext | undefined;
        if (activeGenerateTurns.length > 0 && isArr(args?.messages)) {
          for (let i = args.messages.length - 1; i >= 0; i--) {
            const m = args.messages[i] as { role?: unknown; content?: unknown } | undefined;
            if (isObj(m) && m.role === "user") {
              matchedTurn = activeGenerateTurns.find((t) => messageMatchesTurnBody(m.content, t.body));
              break;
            }
          }
        }
        const intendedRemoteId =
          matchedTurn?.intendedRemoteProviderId ??
          (activeGenerateTurns.length === 1
            ? activeGenerateTurns[0].intendedRemoteProviderId
            : activeGenerateTurns.length === 0
              ? activeTurnIntendedRemoteId
              : undefined);
        if (
          intendedRemoteId &&
          ((agentSnapshot.configId && agentSnapshot.configId !== intendedRemoteId) ||
            (isNonEmptyStr(manager.activeProvider) && manager.activeProvider !== intendedRemoteId))
        ) {
          if (matchedTurn) {
            matchedTurn.generationBlocked = true;
          } else if (activeGenerateTurns.length === 1) {
            activeGenerateTurns[0].generationBlocked = true;
          }
          throw makeAbortError();
        }
      }

      let callArgs = args;
      if (args && isArr(args.messages)) {
        let messages = args.messages;

        // Strip any local-origin messages from remote streams without calling setHistory/stopStreaming.
        if (localHistoryTainted && !agentSnapshot.isLocalModel) {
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
          lastMsg &&
          typeof lastMsg === "object" &&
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
                p.type === "tool-approval-request" &&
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
            if (p.type === "tool-approval-response" && p.approved === true) {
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
                binding?.toolCallId !== undefined &&
                binding.toolCallId === linkedTcId;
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
      // Read `streamResult.stream` ONCE so AI SDK's `teeStream()` getter never creates unused branches.
      if (isObj(streamResult) && "stream" in streamResult) {
        const rawStream = (streamResult as { stream?: unknown }).stream;
        if (
          rawStream &&
          typeof rawStream === "object" &&
          typeof (rawStream as Record<symbol, unknown>)[Symbol.asyncIterator] === "function"
        ) {
          const rawIterable = rawStream as AsyncIterable<unknown>;
          const interceptedIterable: AsyncIterable<unknown> = {
            async *[Symbol.asyncIterator]() {
              if (agentSnapshot.isLocalModel) {
                liveLocalStreams += 1;
              }
              try {
                for await (const part of rawIterable) {
                  if (isObj(part)) {
                    const p = part as {
                      type?: string;
                      approvalId?: string;
                      toolCallId?: string;
                      toolCall?: { toolCallId?: string; toolName?: string };
                    };
                    if (p.type === "tool-approval-request") {
                      const toolName = p.toolCall?.toolName;
                      const toolCallId = p.toolCall?.toolCallId;
                      const approvalId = p.approvalId;
                      if (isStr(toolName)) {
                        const binding: ApprovalBinding = {
                          toolCallId,
                          toolName,
                          toolImpl: agentSnapshot.tools[toolName],
                          providerId: agentSnapshot.providerId,
                          isLocalModel: agentSnapshot.isLocalModel,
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
                        if (b.toolCallId === p.toolCallId) {
                          approvalIdBindings.delete(aid);
                        }
                      }
                    }
                  }
                  lastYieldedStreamIsLocal = agentSnapshot.isLocalModel;
                  yield part;
                }
              } finally {
                if (agentSnapshot.isLocalModel) {
                  liveLocalStreams = Math.max(0, liveLocalStreams - 1);
                }
                if (lastYieldedStreamIsLocal === agentSnapshot.isLocalModel) {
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
      if (trustedRemoteHistoryDepth > 0) {
        const res = origSetHistory.call(this, messages);
        tagRemoteHistory(this._history);
        return res;
      }
      if (localHistoryTainted && !isCurrentAgentStrictlyLocal()) {
        const remoteOnly = messages.filter(
          (m) => isObj(m) && remoteOriginMessages.has(m) && !localOriginMessages.has(m),
        );
        const res = origSetHistory.call(this, remoteOnly);
        tagRemoteHistory(this._history);
        return res;
      }
      const isLocal = isCurrentAgentStrictlyLocal();
      const res = origSetHistory.call(this, messages);
      if (isLocal) {
        localHistoryTainted = true;
        if (isArr(this._history)) {
          for (const m of this._history) {
            if (isObj(m) && !remoteOriginMessages.has(m)) {
              localOriginMessages.add(m);
            }
          }
        }
      }
      return res;
    };
  }

  if (isFn(origSetActiveProvider)) {
    manager.setActiveProvider = function guardedSetActiveProvider(
      this: GuardableAgentManager,
      provider: string,
    ) {
      const prevProvider = this.activeProvider;
      const prevPin = (this as { _activeProvider?: unknown })._activeProvider;
      if (turnDepth > 0 && activeTurnStartedLocal && provider !== prevProvider) {
        abortLocalTurnForProviderChange();
      }
      const wasBlockedLocal = isLocalBoundDispatchedRemotely(this);
      markExplicitManagerProviderOverride(this, provider);
      const effectiveTargetId =
        isNonEmptyStr(provider)
          ? provider
          : this._settingsModel?.config?.defaultProvider;
      const selectedCfg = getLiveProviderCfg(this, effectiveTargetId);
      let enteredExplicitRemote = false;
      if (selectedCfg && selectedCfg.provider === LOCAL_ID) {
        // Explicit Local selection (or `setActiveProvider("")` resolving to Local default)
        // binds Local-only consent (Codex R50 P0-1, R52 P0-4 & Opus R50 P2).
        setLocalBound(this, true);
        recordManagerLocalProviderId(this, effectiveTargetId);
      } else if (
        isStr(provider) &&
        provider.length > 0 &&
        selectedCfg &&
        selectedCfg.provider !== LOCAL_ID
      ) {
        // Explicit selection of a currently-Remote provider grants Remote consent for this switch.
        enteredExplicitRemote = true;
        pendingExplicitRemoteSwitches += 1;
        setLocalBound(this, false);
      } else if (
        !selectedCfg &&
        !isFn(this._settingsModel?.getProvider) &&
        isStr(provider) &&
        provider.length > 0
      ) {
        // Minimal stub manager without `getProvider()`: treat explicit non-empty selection as opt-in.
        // When real `getProvider()` exists and returns undefined (deleted/unresolved ID), preserve
        // Local consent so later restoring that ID as Remote cannot bypass consent (Codex R51 P0-2).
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
      const createdForId = this.activeProvider;
      const model = await origCreateModel.call(this);
      if (trackPreparedConfigId) {
        lastPreparedConfigId = isNonEmptyStr(createdForId) ? createdForId : undefined;
      }
      return model;
    };
  }

  if (isFn(origTextResponse)) {
    const LOCAL_TEXT_RESPONSE_BLOCKED = "__NEURODESK_LOCAL_TEXT_RESPONSE_BLOCKED__";
    manager.textResponse = async function guardedTextResponse(
      this: GuardableAgentManager,
      messages: Array<{ role: string; content: unknown }>,
    ): Promise<string> {
      const snap = captureCurrentSnapshot();
      if (snap.modelProviderMismatch) {
        throw makeAbortError();
      }
      // Check BOTH cached `_agentConfig` AND live `activeProvider` (which `_createModel()` actually uses).
      const liveProviderCfg = this._settingsModel?.getProvider?.(this.activeProvider);
      const liveIsLocal =
        liveProviderCfg !== undefined
          ? liveProviderCfg?.provider === LOCAL_ID
          : snap.isLocalModel;
      if (
        (localHistoryTainted && (!snap.isLocalModel || !liveIsLocal)) ||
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
      if (pendingExplicitTurn === turn) {
        pendingExplicitTurn = undefined;
      }
      if (!turn) {
        turn = resolveImplicitTurnFromPools(implicitTurnCandidatePools, message);
      }
      // If THIS individual Persona._respond turn started under a local provider/agent and the
      // provider switched away during pre-generateResponse awaits (_syncHistory / processAttachments),
      // refuse to forward this local prompt and its attachments to a remote provider WITHOUT calling
      // manager-wide `stopStreaming()` (which would abort an unrelated active remote stream)!
      const entrySnap = captureCurrentSnapshot();
      const liveEntryId = this.activeProvider;
      const liveEntryCfg = getLiveProviderCfg(this, liveEntryId);
      // Distinguish a live `_agent` from a stale `_agentConfig` left behind when a transient init
      // failure set `_agent = null`:
      // - Live Local + `_agent === null`: allow recovery AND retain Local turn origin across the
      //   async rebuild so concurrent `setActiveProvider(remote)` aborts (Codex R53 P0-2 & P2-1).
      // - Live Remote + `_agent === null`: do NOT treat stale Local `_agentConfig` as a Local start
      //   or rebind Local consent during Remote recovery (Codex R54 P2-1 & Opus R54 P2).
      const hasLiveAgent =
        this._agent !== null && (Boolean(this._agent) || this._settingsModel?.getProvider === undefined);
      const recoveringLocalWithoutAgent =
        !hasLiveAgent && liveEntryCfg?.provider === LOCAL_ID;
      const entryStrictlyLocal = hasLiveAgent ? entrySnap.isLocalModel : recoveringLocalWithoutAgent;
      const entryClaimsLocal = hasLiveAgent
        ? entrySnap.isLocalModel || entrySnap.providerId === LOCAL_ID
        : recoveringLocalWithoutAgent;
      if (isLocalBoundDispatchedRemotely(this, entrySnap)) {
        if (turn) {
          turn.generationBlocked = true;
          turn.touchedLocal = true;
        }
        localHistoryTainted = true;
        emitAgentError(this, `Blocked remote chat dispatch: ${REMOTE_OPT_IN_MSG}`);
        return;
      }
      if (
        turn?.startedLocal &&
        !recoveringLocalWithoutAgent &&
        (!entryStrictlyLocal || entrySnap.modelProviderMismatch)
      ) {
        turn.generationBlocked = true;
        turn.touchedLocal = true;
        localHistoryTainted = true;
        emitAgentError(this, LOCAL_SWITCHED_MSG);
        return;
      }
      if (
        turn?.intendedRemoteProviderId &&
        liveEntryId !== turn.intendedRemoteProviderId &&
        liveEntryCfg?.provider !== LOCAL_ID
      ) {
        turn.generationBlocked = true;
        emitAgentError(this, PROVIDER_SWITCHED_MSG);
        return;
      }

      if (turn) {
        turn.generationStarted = true;
        if (entryClaimsLocal) {
          turn.touchedLocal = true;
        }
        turn.onGenerationStart?.();
        activeGenerateTurns.push(turn);
      }

      turnDepth += 1;
      let startedAsLocal = false;
      if (turnDepth === 1) {
        startedAsLocal = entryClaimsLocal;
        activeTurnStartedLocal = entryStrictlyLocal;
        activeTurnIntendedRemoteId =
          !entryClaimsLocal && liveEntryCfg && liveEntryCfg.provider !== LOCAL_ID
            ? (turn?.intendedRemoteProviderId ?? (isNonEmptyStr(liveEntryId) ? liveEntryId : undefined))
            : undefined;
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
      try {
        return await origGenerateResponse.call(this, message);
      } finally {
        const endedAsLocal =
          startedAsLocal || activeTurnStartedLocal || activeTurnAbortedForProviderSwitch;
        if (turn) {
          if (endedAsLocal) {
            turn.touchedLocal = true;
          }
          const idx = activeGenerateTurns.lastIndexOf(turn);
          if (idx >= 0) activeGenerateTurns.splice(idx, 1);
          turn.onGenerationEnd?.();
        }
        if (turnDepth === 1) {
          lastYieldedStreamIsLocal = undefined;
          tagHistoryEntries(endedAsLocal);
        }
        turnDepth -= 1;
        if (turnDepth === 0) {
          clearTurnBindings();
        }
      }
    };
  }

  if (isFn(origStopStreaming)) {
    manager.stopStreaming = function guardedStopStreaming(this: GuardableAgentManager, reason?: string) {
      pendingBindings.clear();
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
    const staleRemoteForLocal =
      isLocalBound(self) && liveCfg?.provider === LOCAL_ID && isRemoteSnapshot(snap);
    const staleLocalForRemote =
      hadNullAgent && isFn(origSetActiveProvider) && !isLocalBound(self) && liveIsRemote && snap.isLocalModel;
    const staleRemoteForOtherRemote =
      hadNullAgent &&
      isFn(origSetActiveProvider) &&
      liveIsRemote &&
      Boolean(lastPreparedConfigId && isNonEmptyStr(self.activeProvider) && lastPreparedConfigId !== self.activeProvider);
    if (staleRemoteForLocal || staleLocalForRemote || staleRemoteForOtherRemote) {
      // Stale `_agentConfig` was rebuilt (e.g. by `refreshSkills()`) after a transient init failure:
      // drop the rebuilt stale agent without aborting queued recovery so `!this._agent` re-runs init
      // for the live provider cleanly (Opus R53 P3-1, Codex R55 P2 & Codex R56 P1 #3).
      self._agent = null;
      return;
    }
    wrapAgentStreamForApprovalBinding();

    const localTurnSwitchedAway =
      (activeTurnStartedLocal || activeGenerateTurns.some((t) => t.startedLocal)) &&
      (!snap.isLocalModel || snap.modelProviderMismatch);

    if (localTurnSwitchedAway || (turnDepth > 0 && snap.modelProviderMismatch)) {
      abortLocalTurnForProviderChange();
      return;
    }

    if (localHistoryTainted && !snap.isLocalModel && turnDepth === 0) {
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
          toolCallId,
          toolName,
          toolImpl: snap.tools[toolName],
          providerId: snap.providerId,
          isLocalModel: snap.isLocalModel,
        };
      }
      if (binding && isStr(approvalId) && !approvalIdBindings.has(approvalId)) {
        approvalIdBindings.set(approvalId, binding);
      }

      // If a rebuild ALREADY replaced the tool or switched providers before this request
      // was handled (e.g. second approval from an earlier stream), deny immediately without prompting.
      if (binding && !matchesCurrentImplementation(binding)) {
        if (binding.isLocalModel && !isCurrentAgentStrictlyLocal()) {
          result.aborted = true;
          abortLocalTurnForProviderChange();
          return;
        }
        result.approvalProcessed = true;
        const denied = { type: "tool-approval-response", approvalId, approved: false };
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
            if (entry && entry.type === "tool-approval-response" && entry.approvalId === approvalId) {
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
  const getChatKey = (): string | undefined => {
    const m = getModel();
    return m?.name || m?.id || undefined;
  };
  const getAgent = (): GuardableAgentManager | undefined => persona.agentManager ?? persona._agent;
  const isLocalProviderConfigId = (configId: string | undefined): boolean => {
    if (!configId) return false;
    if (configId === LOCAL_ID) return true;
    const cfg = persona._settingsModel?.getProvider?.(configId);
    return cfg?.provider === LOCAL_ID;
  };
  const isKnownRemoteProviderConfigId = (configId: string | undefined): boolean => {
    if (!configId || configId === LOCAL_ID) return false;
    const cfg = persona._settingsModel?.getProvider?.(configId);
    return Boolean(cfg && cfg.provider && cfg.provider !== LOCAL_ID);
  };

  const isAgentStrictlyLocal = (mgr: GuardableAgentManager | undefined): boolean =>
    Boolean(
      mgr &&
        mgr._agent !== null &&
        (mgr._agentConfig?.providerInfo?.id === LOCAL_ID ||
          (mgr._agentConfig?.model !== undefined && isLocalModelFn(mgr._agentConfig.model))),
    );

  // Per-persona turn isolation state so overlapping `_respond()` calls neither cross-block nor
  // cross-attribute user prompts or bot replies, and in-flight remote prompts are NOT persisted
  // to disk until the turn actually completes without touching a local model/agent.
  const activeTurns = new Set<LocalTurnGuardContext>();
  const inFlightRemotePromptIds = new Set<string>();
  const knownPromptIds = new Set<string>();
  const claimedBotIds = new Set<string>();

  const getActiveTurnCandidates = (): readonly LocalTurnGuardContext[] => [...activeTurns];

  const attachImplicitResolver = (mgr: GuardableAgentManager | undefined): void => {
    if (!mgr) return;
    const bridge = managerPrivacyBridges.get(mgr);
    if (bridge) {
      bridge.registerImplicitTurnCandidates(getActiveTurnCandidates);
      return;
    }
    let state = personaUnguardedTurnState.get(mgr);
    if (!state) {
      state = { pendingTurn: undefined, candidatePools: [getActiveTurnCandidates] };
      personaUnguardedTurnState.set(mgr, state);
      const origMgrGenerate = mgr.generateResponse;
      if (isFn(origMgrGenerate)) {
        const capturedState = state;
        mgr.generateResponse = async function personaGuardedGenerateResponse(
          this: GuardableAgentManager,
          message: unknown,
        ) {
          const turn =
            capturedState.pendingTurn ?? resolveImplicitTurnFromPools(capturedState.candidatePools, message);
          if (capturedState.pendingTurn === turn) {
            capturedState.pendingTurn = undefined;
          }
          const hasAgentConfig = Boolean(this._agentConfig);
          const entryLocal = hasAgentConfig
            ? isAgentStrictlyLocal(this) && isLocalProviderConfigId(this.activeProvider)
            : isLocalProviderConfigId(this.activeProvider);
          if (turn?.startedLocal && !entryLocal) {
            turn.generationBlocked = true;
            turn.touchedLocal = true;
            emitAgentError(this, LOCAL_SWITCHED_MSG);
            return;
          }
          if (
            turn?.intendedRemoteProviderId &&
            this.activeProvider !== turn.intendedRemoteProviderId &&
            !isLocalProviderConfigId(this.activeProvider)
          ) {
            turn.generationBlocked = true;
            emitAgentError(this, PROVIDER_SWITCHED_MSG);
            return;
          }
          if (turn) {
            turn.generationStarted = true;
            if (entryLocal || isAgentStrictlyLocal(this) || isLocalProviderConfigId(this.activeProvider)) {
              turn.touchedLocal = true;
            }
            turn.onGenerationStart?.();
          }
          try {
            return await origMgrGenerate.call(this, message);
          } finally {
            if (turn) {
              if (isAgentStrictlyLocal(this) || isLocalProviderConfigId(this.activeProvider)) {
                turn.touchedLocal = true;
              }
              turn.onGenerationEnd?.();
            }
          }
        };
      }
    } else if (!state.candidatePools.includes(getActiveTurnCandidates)) {
      state.candidatePools.push(getActiveTurnCandidates);
    }
  };

  // Sync once per operation using a zero-copy O(1) snapshot so reopening a saved chat with
  // local or unknown-provenance messages taints its AgentManager without blocking the main thread.
  const syncReopenedLocalTaint = (): LocalChatPrivacySnapshot => {
    const chatKey = getChatKey();
    const msgs = getModel()?.messages ?? [];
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
      const mgr = getAgent();
      if (mgr) managerPrivacyBridges.get(mgr)?.markLocalTainted();
    }
    return snap;
  };
  syncReopenedLocalTaint();
  void getModel()?.ready?.then(() => syncReopenedLocalTaint()).catch(() => {});

  // Event-based reply attribution for Jupyternaut 0.22.0 (`_handleMessageStart`, `_handleToolCallStart`,
  // `_handleToolCallComplete`): intercepts `_model.sendMessage` per event so a local reply whose
  // async `sendMessage` / `_waitForMessage` completes during a subsequent remote turn is STILL
  // attributed to its originating local generation and NEVER claimed as remote history!
  const resolveEventOriginIsLocal = (eventKey: string | undefined): boolean => {
    const mgr = getAgent();
    const bridge = mgr ? managerPrivacyBridges.get(mgr) : undefined;
    if (eventKey && bridge?.hasEventOriginTracking()) {
      const origin = bridge.getEventOrigin(eventKey);
      // Fail closed if the manager tracks events but this event ID was never recorded as remote.
      return origin !== false;
    }
    return (
      [...activeTurns].some((t) => t.startedLocal || t.touchedLocal) ||
      isLocalProviderConfigId(mgr?.activeProvider) ||
      isAgentStrictlyLocal(mgr)
    );
  };

  const recordAttributedBotMessage = (
    chatMsgId: string | null | undefined,
    originIsLocal: boolean,
    allowRemoteMark: boolean,
  ): void => {
    if (!isNonEmptyStr(chatMsgId)) return;
    claimedBotIds.add(chatMsgId);
    if (originIsLocal) {
      store.markLocalChat(getChatKey(), [chatMsgId]);
    } else if (allowRemoteMark) {
      store.markRemoteMessages([chatMsgId]);
    }
  };

  const createSendMessageProxyPersona = (
    self: GuardablePersona,
    originIsLocal: boolean,
    allowRemoteMark: boolean,
    onCaptured?: (id: string) => void,
  ): GuardablePersona =>
    proxyWith(self, (target, prop) => {
      if (prop !== "_model" && prop !== "model") return undefined;
      const m = Reflect.get(target, prop, target) as GuardableChatModel | undefined;
      if (!m || !isFn(m.sendMessage)) return { value: m };
      return {
        value: proxyWith(m, (mTarget, mProp) =>
          mProp === "sendMessage"
            ? {
                value: async (...args: unknown[]) => {
                  const chatMsgId = await mTarget.sendMessage!(...args);
                  if (isNonEmptyStr(chatMsgId)) {
                    onCaptured?.(chatMsgId);
                    recordAttributedBotMessage(chatMsgId, originIsLocal, allowRemoteMark);
                  }
                  return chatMsgId;
                },
              }
            : undefined,
        ),
      };
    });

  const hasEventMessageAttribution = isFn(persona._handleMessageStart);
  if (isFn(persona._handleMessageStart)) {
    const origHandleMessageStart = persona._handleMessageStart;
    persona._handleMessageStart = async function guardedHandleMessageStart(
      this: GuardablePersona,
      event: { type?: string; data?: { messageId?: string } },
    ) {
      const eventMsgId = isStr(event?.data?.messageId) ? event.data.messageId : undefined;
      const originIsLocal = resolveEventOriginIsLocal(eventMsgId ? `msg:${eventMsgId}` : undefined);
      let capturedId: string | undefined;
      const proxied = createSendMessageProxyPersona(this, originIsLocal, true, (id) => {
        capturedId = id;
      });
      const res = await origHandleMessageStart.call(proxied, event);
      if (!capturedId) {
        const streamedId = eventMsgId ? this._streamingMessage?.get?.(eventMsgId)?.id : undefined;
        recordAttributedBotMessage(streamedId, originIsLocal, true);
      }
      return res;
    };
  }
  if (isFn(persona._handleToolCallStart)) {
    const origHandleToolCallStart = persona._handleToolCallStart;
    persona._handleToolCallStart = async function guardedHandleToolCallStart(
      this: GuardablePersona,
      event: { type?: string; data?: { callId?: string } },
    ) {
      const callId = isStr(event?.data?.callId) ? event.data.callId : undefined;
      const originIsLocal = resolveEventOriginIsLocal(callId ? `tool:${callId}` : undefined);
      const proxied = createSendMessageProxyPersona(this, originIsLocal, false);
      return await origHandleToolCallStart.call(proxied, event);
    };
  }
  if (isFn(persona._handleToolCallComplete)) {
    const origHandleToolCallComplete = persona._handleToolCallComplete;
    persona._handleToolCallComplete = async function guardedHandleToolCallComplete(
      this: GuardablePersona,
      event: { type?: string; data?: { callId?: string } },
    ) {
      const callId = isStr(event?.data?.callId) ? event.data.callId : undefined;
      const originIsLocal = resolveEventOriginIsLocal(callId ? `tool:${callId}` : undefined);
      const proxied = createSendMessageProxyPersona(this, originIsLocal, false);
      return await origHandleToolCallComplete.call(proxied, event);
    };
  }

  const runTurnGenerateResponse = async (
    mgr: GuardableAgentManager,
    turn: LocalTurnGuardContext,
    message: unknown,
  ): Promise<unknown> => {
    turn.usedProxy = true;
    const bridge = managerPrivacyBridges.get(mgr);
    if (bridge) {
      return await bridge.generateResponseForTurn(turn, message);
    }
    attachImplicitResolver(mgr);
    const state = personaUnguardedTurnState.get(mgr);
    if (state) {
      const prev = state.pendingTurn;
      state.pendingTurn = turn;
      try {
        return await mgr.generateResponse?.(message);
      } finally {
        if (state.pendingTurn === turn) {
          state.pendingTurn = prev;
        }
      }
    }
    return await mgr.generateResponse?.(message);
  };

  const createAgentTurnProxy = (
    mgr: GuardableAgentManager,
    turn: LocalTurnGuardContext,
  ): GuardableAgentManager =>
    proxyWith(mgr, (target, prop) =>
      prop === "generateResponse" && isFn(target.generateResponse)
        ? { value: (message: unknown) => runTurnGenerateResponse(target, turn, message) }
        : undefined,
    );

  const createPersonaTurnProxy = (self: GuardablePersona, turn: LocalTurnGuardContext): GuardablePersona =>
    proxyWith(self, (target, prop) => {
      if (prop !== "_agent" && prop !== "agentManager") return undefined;
      const mgr = Reflect.get(target, prop, target) as GuardableAgentManager | undefined;
      return { value: mgr ? createAgentTurnProxy(mgr, turn) : mgr };
    });

  const markLocalTurn = (chatKey: string | undefined, mgr: GuardableAgentManager | undefined, msgId?: string): void => {
    store.markLocalChat(chatKey, msgId ? [msgId] : []);
    if (mgr) managerPrivacyBridges.get(mgr)?.markLocalTainted();
  };

  const origRespond = persona._respond;
  if (isFn(origRespond)) {
    let lastSeenProviderPick: string | undefined;
    const seenLocalProviderIds = new Set<string>();
    let pendingSwitch: { provider: string; promise: Promise<void> } | undefined;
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
      // Match Jupyternaut `_respond()` (`persona.js:119-123`): `setActiveProvider(provider)` is ONLY
      // called when `provider` resolves AND differs from `this._agent.activeProvider`. If the cached
      // agent is already local and `setActiveProvider` will be skipped, the turn still runs locally!
      const hasValidExplicitProvider = Boolean(provider && this._settingsModel?.getProvider?.(provider));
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
      const needsSameIdRemoteOptIn = Boolean(
        targetProvider &&
          !pickIsLocal &&
          mgrPin === "" &&
          mgr &&
          mgr.activeProvider === targetProvider &&
          isLocalBound(mgr),
      );
      const needsDifferingSwitch = Boolean(targetProvider && mgr?.activeProvider !== targetProvider);
      let willSwitchProvider = needsDifferingSwitch || needsSameIdRemoteOptIn;
      // Capture Local / Remote origin BEFORE awaiting any switch so:
      // - an unpicked Local prompt stays Local across delayed attachments & overlapping switches (Codex R54 P0-1 & R55 P0-2),
      // - an explicit Local pick stays Local even if that ID is reassigned to Remote mid-init (Codex R55 P0-3),
      // - a Remote turn retains its intended Remote endpoint across async history/attachment work (Codex R54 P1 & R55 P1).
      const startedLocalAtEntry =
        !targetProvider &&
        Boolean(isLocalProviderConfigId(mgr?.activeProvider) || (mgr && isLocalBound(mgr)));
      const entryStartedLocal = pickIsLocal || startedLocalAtEntry;
      const intendedRemoteAtEntry = !entryStartedLocal
        ? (targetProvider ??
          (isKnownRemoteProviderConfigId(mgr?.activeProvider) ? mgr?.activeProvider : undefined))
        : undefined;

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
        const entry = { provider: targetProvider, promise: swP };
        pendingSwitch = entry;
        try {
          await swP;
        } finally {
          if (pendingSwitch === entry) {
            pendingSwitch = undefined;
          }
        }
        // If an explicit Local pick's target became non-Local (either switched away OR reassigned
        // in-place to Remote — Codex R55 P0-3), block and preserve Local provenance immediately.
        if (pickIsLocal && !isLocalProviderConfigId(mgr.activeProvider)) {
          markLocalTurn(chatKey, mgr, messageId);
          emitAgentError(mgr, LOCAL_SWITCHED_MSG);
          return;
        }
        // If another call switched to a DIFFERENT non-Local endpoint while this switch was awaiting
        // (e.g. overlapping distinct Remote picks `R` then `S`), refuse to dispatch to the wrong endpoint.
        if (mgr.activeProvider !== targetProvider && !isLocalProviderConfigId(mgr.activeProvider)) {
          emitAgentError(mgr, PROVIDER_SWITCHED_MSG);
          return;
        }
      } else if (
        pendingSwitch &&
        mgr?.activeProvider === pendingSwitch.provider &&
        (!targetProvider || targetProvider === pendingSwitch.provider)
      ) {
        // Coordinate overlapping matching/unpicked prompts with an in-flight switch (both same-ID
        // and differing-ID — Codex R53 P2-2 & R54 P2-2) so neither observes a stale `_agent` snapshot.
        const inFlight = pendingSwitch;
        await inFlight.promise;
        // Clear unconditionally once coordinated so a superseded waiter never replays a stale
        // Remote pick after a newer Local switch (Codex R55 P0-1 & Opus R55 P1).
        if (forwardedProviderArg === inFlight.provider) {
          forwardedProviderArg = undefined;
        }
        if (entryStartedLocal && !isLocalProviderConfigId(mgr?.activeProvider)) {
          markLocalTurn(chatKey, mgr, messageId);
          emitAgentError(mgr, LOCAL_SWITCHED_MSG);
          return;
        }
        if (
          intendedRemoteAtEntry &&
          mgr?.activeProvider !== intendedRemoteAtEntry &&
          !isLocalProviderConfigId(mgr?.activeProvider)
        ) {
          emitAgentError(mgr, PROVIDER_SWITCHED_MSG);
          return;
        }
      }

      const effectiveProviderId =
        forwardedProviderArg && this._settingsModel?.getProvider?.(forwardedProviderArg)
          ? forwardedProviderArg
          : mgr?.activeProvider;
      const startAgentLocal = isAgentStrictlyLocal(mgr);
      const isLocal =
        entryStartedLocal ||
        isLocalProviderConfigId(effectiveProviderId) ||
        (!willSwitchProvider && startAgentLocal);
      if (isLocalProviderConfigId(effectiveProviderId) && isStr(effectiveProviderId)) {
        seenLocalProviderIds.add(effectiveProviderId);
      }
      const intendedRemoteProviderId = !isLocal
        ? (intendedRemoteAtEntry ??
          (isKnownRemoteProviderConfigId(effectiveProviderId) ? effectiveProviderId : undefined))
        : undefined;
      const isConfirmedRemote =
        !isLocal &&
        (isKnownRemoteProviderConfigId(effectiveProviderId) ||
          (!this._settingsModel?.getProvider &&
            Boolean(mgr?._agentConfig?.providerInfo?.id) &&
            mgr?._agentConfig?.providerInfo?.id !== LOCAL_ID &&
            !startAgentLocal));

      if (messageId) {
        knownPromptIds.add(messageId);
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
        (getModel()?.messages ?? []).map((m) => m.id).filter((id): id is string => isStr(id)),
      );

      let preGenBotIds = new Set<string>();
      const turnBotReplies: GuardableChatMessage[] = [];
      const captureTurnBotReplies = (baselineIds: ReadonlySet<string>) => {
        for (const m of getModel()?.messages ?? []) {
          if (!isNonEmptyStr(m.id)) continue;
          if (m.sender?.bot !== true) continue;
          if (baselineIds.has(m.id) || claimedBotIds.has(m.id) || knownPromptIds.has(m.id)) continue;
          claimedBotIds.add(m.id);
          turnBotReplies.push(m);
        }
      };

      const turn: LocalTurnGuardContext = {
        body,
        startedLocal: isLocal,
        intendedRemoteProviderId,
        touchedLocal: isLocal,
        generationStarted: false,
        generationBlocked: false,
        usedProxy: false,
        onGenerationStart: () => {
          preGenBotIds = new Set(
            (getModel()?.messages ?? [])
              .filter((m) => m.sender?.bot === true && isStr(m.id))
              .map((m) => m.id as string),
          );
        },
        onGenerationEnd: () => {
          if (!hasEventMessageAttribution) {
            captureTurnBotReplies(preGenBotIds);
          }
        },
      };

      activeTurns.add(turn);
      const turnProxy = createPersonaTurnProxy(this, turn);
      try {
        await origRespond.call(turnProxy, messageId, body, attachments, forwardedProviderArg);
      } finally {
        activeTurns.delete(turn);
        if (messageId) {
          inFlightRemotePromptIds.delete(messageId);
        }
        // Only sweep trailing bot replies by time window when event-based message attribution
        // (`_handleMessageStart`) is unavailable, this turn was NOT blocked, and no other turn is in flight.
        if (!hasEventMessageAttribution && !turn.generationBlocked && activeTurns.size === 0) {
          captureTurnBotReplies(beforeIds);
        }
        const endMgr = getAgent();
        const endLocal =
          turn.touchedLocal ||
          isLocal ||
          (!turn.generationStarted &&
            (isLocalProviderConfigId(endMgr?.activeProvider) || isAgentStrictlyLocal(endMgr)));
        if (endLocal) {
          const allLocalIds: string[] = [];
          if (messageId) allLocalIds.push(messageId);
          for (const m of turnBotReplies) {
            if (isStr(m.id)) allLocalIds.push(m.id);
          }
          store.markLocalChat(chatKey, allLocalIds);
        } else if (isConfirmedRemote && !turn.generationBlocked) {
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
      const snap = syncReopenedLocalTaint();
      const source = messages ?? getModel()?.messages ?? [];
      const mgr = getAgent();
      const isLocal = isLocalProviderConfigId(mgr?.activeProvider) || isAgentStrictlyLocal(mgr);
      // Scope trusted remote history commits strictly to THIS filtered rebuild and reject
      // superseded rebuilds before committing so overlapping Local/Remote rebuilds never tag
      // Local messages as remote (Codex R56 P0).
      const wrapHistoryProxy = (self: GuardablePersona, trustedRemote: boolean): GuardablePersona =>
        proxyWith(self, (target, prop) => {
          if (prop !== "_agent" && prop !== "agentManager") return undefined;
          const targetMgr = Reflect.get(target, prop, target) as GuardableAgentManager | undefined;
          if (!targetMgr || !isFn(targetMgr.setHistory)) return { value: targetMgr };
          return {
            value: proxyWith(targetMgr, (mTarget, mProp) =>
              mProp === "setHistory"
                ? {
                    value: (msgs: unknown[]) => {
                      if (myRebuildSeq !== rebuildHistorySeq) return;
                      if (trustedRemote) {
                        const b = managerPrivacyBridges.get(mTarget);
                        if (b) {
                          b.commitTrustedRemoteHistory(msgs);
                          return;
                        }
                      }
                      return mTarget.setHistory?.(msgs);
                    },
                  }
                : undefined,
            ),
          };
        });

      if (isLocal) {
        markLocalTurn(getChatKey(), mgr);
        return await origRebuildHistory.call(wrapHistoryProxy(this, false), source);
      }
      const chatKey = getChatKey();
      // Single zero-copy O(1) snapshot for the entire history filter pass (never per-message storage reads).
      const remoteOnly = source.filter((m) => !snap.isMessageLocalOnly(chatKey, m, isLocalProviderConfigId));
      const bridge = mgr ? managerPrivacyBridges.get(mgr) : undefined;
      const proxied = wrapHistoryProxy(this, true);
      // Synchronous-only trust window covers closure-based sync mocks without ever spanning an `await`.
      const rebuildP = bridge
        ? bridge.runSyncTrustedRemoteHistory(() => origRebuildHistory.call(proxied, remoteOnly))
        : origRebuildHistory.call(proxied, remoteOnly);
      return await rebuildP;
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
    const explicitActiveProvider =
      isStr(firstArg?.activeProvider) && firstArg.activeProvider.length > 0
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
        const inheritedId = (manager as { _activeProvider?: unknown })._activeProvider;
        const hasPin = isNonEmptyStr(inheritedId);
        const effectiveId = hasPin
          ? (inheritedId as string)
          : (manager as { activeProvider?: unknown }).activeProvider;
        const firstMatch =
          isNonEmptyStr(effectiveId) && isArr(providersList)
            ? providersList.find((p) => p?.id === effectiveId)
            : undefined;
        if (firstMatch?.provider === LOCAL_ID) {
          if (hasPin) {
            markImplicitLocalManagerProvider(manager, inheritedId as string);
          } else if (typeof (manager as { setActiveProvider?: unknown }).setActiveProvider === "function") {
            // Empty-pin manager (e.g. `activeProvider: ""`) resolving to Local default still
            // acquires Local consent provenance (Codex R51 P0-3 & Opus R52 P3-2).
            setLocalBound(manager, true);
          }
          recordManagerLocalProviderId(manager, effectiveId);
        }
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
      const ok = installZeroEgressAgentManagerGuard(manager, deps);
      if (!ok) {
        unguardedManagerSeen = true;
        continue;
      }
      const mgrRec = manager as {
        _activeProvider?: unknown;
        activeProvider?: unknown;
        _settingsModel?: {
          config?: {
            defaultProvider?: string;
            providers?: ReadonlyArray<{ id?: string; provider?: string }>;
          };
        };
      };
      const existingProviderId = mgrRec._activeProvider;
      const hasPin = isNonEmptyStr(existingProviderId);
      const smCfg = mgrRec._settingsModel?.config ?? factorySm?.config;
      const effectiveId = hasPin ? (existingProviderId as string) : mgrRec.activeProvider;
      if (isNonEmptyStr(effectiveId)) {
        const firstMatch = isArr(smCfg?.providers)
          ? smCfg.providers.find((p) => p?.id === effectiveId)
          : undefined;
        // Mirror Jupyternaut's `getProvider()` first-match semantics so Local-first duplicates
        // stay protected (R50-B) while Remote-first duplicates and unsettled Remote overrides
        // are NOT misclassified as Local (Codex R48 P0-2/P2-1, R49 P0-2 & Opus R50 P3-1).
        const isCurrentlyLocal =
          firstMatch !== undefined
            ? firstMatch.provider === LOCAL_ID
            : manager._agentConfig?.providerInfo?.id === LOCAL_ID;
        if (isCurrentlyLocal) {
          if (hasPin) {
            markImplicitLocalManagerProvider(manager, existingProviderId as string);
          } else if (isFn(manager.setActiveProvider)) {
            setLocalBound(manager, true);
          }
          recordManagerLocalProviderId(manager, effectiveId);
        }
      }
      if (manager._agentConfig?.providerInfo?.id === LOCAL_ID) {
        if (manager._agentConfig.tools) {
          manager._agentConfig.tools = manager._buildRuntimeTools?.({
            providerInfo: manager._agentConfig.providerInfo,
            functionTools: manager._agentConfig.tools,
            includeProviderTools: manager._agentConfig.shouldUseTools !== false,
          });
          manager._rebuildAgent?.();
        }
        void manager.initializeAgent?.();
      }
    }
  }
  return handle;
}
