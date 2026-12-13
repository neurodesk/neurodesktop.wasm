export const BROWSER_LOCAL_PROVIDER_ID = "neurodesk-browser-local";
export const BROWSER_LOCAL_PROVIDER_NAME = "Neurodesk Local (WebGPU/WASM — Zero Egress)";
const K_COMPLETER = "activeCompleterProvider" as const;
const K_USE_SAME = "useSameProviderForChatAndCompleter" as const;
const K_DEFAULT = "defaultProvider" as const;

export const BROWSER_LOCAL_MODELS = [
  "onnx-community/Qwen2.5-0.5B-Instruct",
  "HuggingFaceTB/SmolLM2-360M-Instruct",
  "HuggingFaceTB/SmolLM2-135M-Instruct",
] as const;

export const BROWSER_LOCAL_MODEL_INFO: Record<string, { contextWindow: number }> = {
  "onnx-community/Qwen2.5-0.5B-Instruct": { contextWindow: 8192 },
  "HuggingFaceTB/SmolLM2-360M-Instruct": { contextWindow: 4096 },
  "HuggingFaceTB/SmolLM2-135M-Instruct": { contextWindow: 4096 },
};

export const BROWSER_LOCAL_MODEL_DTYPES: Record<string, { webgpu: string; wasm: string }> = {
  "onnx-community/Qwen2.5-0.5B-Instruct": { webgpu: "q4f16", wasm: "q4" },
  "HuggingFaceTB/SmolLM2-360M-Instruct": { webgpu: "q4f16", wasm: "q4" },
  "HuggingFaceTB/SmolLM2-135M-Instruct": { webgpu: "q4f16", wasm: "q4" },
};

/** Recommended minimum device RAM (GiB) per built-in local ONNX model. */
export const BROWSER_LOCAL_MODEL_MEMORY_GB: Record<string, number> = {
  "onnx-community/Qwen2.5-0.5B-Instruct": 4,
  "HuggingFaceTB/SmolLM2-360M-Instruct": 3,
  "HuggingFaceTB/SmolLM2-135M-Instruct": 2,
};

/**
 * Returns a non-blocking memory advisory if the device reports less RAM (`navigator.deviceMemory`)
 * than recommended for `modelId` (recommends SmolLM2-135M on constrained devices).
 */
export function getLocalModelMemoryWarning(modelId: string, deviceMemoryGb?: number): string | undefined {
  const reported =
    typeof deviceMemoryGb === "number"
      ? deviceMemoryGb
      : typeof navigator !== "undefined"
        ? (navigator as unknown as { deviceMemory?: number }).deviceMemory
        : undefined;
  if (typeof reported !== "number" || !Number.isFinite(reported) || reported <= 0) return undefined;
  const required = BROWSER_LOCAL_MODEL_MEMORY_GB[modelId] ?? 4;
  if (reported < required) {
    const short = modelId.split("/").pop() ?? modelId;
    return `Device reports ~${reported} GiB RAM (${short} recommends ≥${required} GiB; SmolLM2-135M-Instruct uses less memory).`;
  }
  return undefined;
}

const ACTIVE_LOCAL_MODEL_STORAGE_KEY = "neurodesk.localAi.activeModel";
let activeBrowserLocalModelId: string | undefined;
let activeBrowserLocalModelEpoch = 0;
let activeLocalActivationSeq = 0;
const activeModelListeners = new Set<(modelId: string) => void>();

export function getActiveBrowserLocalModelId(): string {
  if (activeBrowserLocalModelId && (BROWSER_LOCAL_MODELS as readonly string[]).includes(activeBrowserLocalModelId)) {
    return activeBrowserLocalModelId;
  }
  try {
    const stored = typeof localStorage !== "undefined" ? localStorage.getItem(ACTIVE_LOCAL_MODEL_STORAGE_KEY) : null;
    if (stored && (BROWSER_LOCAL_MODELS as readonly string[]).includes(stored)) {
      activeBrowserLocalModelId = stored;
      return stored;
    }
  } catch {
    // Ignore storage read errors in private/restricted tabs
  }
  return BROWSER_LOCAL_MODELS[0];
}

export function setActiveBrowserLocalModelId(modelId: string): string {
  const clean = modelId.trim();
  if (!(BROWSER_LOCAL_MODELS as readonly string[]).includes(clean)) {
    throw new Error(`Unsupported local AI model: ${modelId}`);
  }
  activeBrowserLocalModelId = clean;
  activeBrowserLocalModelEpoch += 1;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(ACTIVE_LOCAL_MODEL_STORAGE_KEY, clean);
    }
  } catch {
    // Ignore storage quota/security errors
  }
  for (const listener of [...activeModelListeners]) {
    try {
      listener(clean);
    } catch {}
  }
  return clean;
}

export function subscribeActiveBrowserLocalModel(listener: (modelId: string) => void): () => void {
  activeModelListeners.add(listener);
  return () => {
    activeModelListeners.delete(listener);
  };
}

export interface LocalChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LocalGenerateRequest {
  modelId: string;
  messages: LocalChatMessage[];
  maxOutputTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
  onToken?: (delta: string) => void;
}

export interface LocalGenerateResult {
  text: string;
  device?: "webgpu" | "wasm" | "mock";
}

export type LocalGenerateFn = (req: LocalGenerateRequest) => Promise<LocalGenerateResult>;

/**
 * Explicitly audited set of strictly browser-local JupyterLab & Neurodesk tools
 * permitted on the zero-egress `Neurodesk Local` provider. Excludes network tools
 * such as `browser_fetch` and any third-party/remote MCP tools.
 */
export const ZERO_EGRESS_LOCAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "neurodesk_workspace_summary",
  "neurodesk_inspect_bids",
  "neurodesk_inspect_nifti_header",
  "neurodesk_inspect_eeg_header",
  "neurodesk_search_containers",
  "neurodesk_get_tool_descriptor",
  "neurodesk_open_in_niivue",
  "neurodesk_open_in_eeg",
  "neurodesk_compare_volumes",
  "neurodesk_run_brain_mask",
  "neurodesk_atlas_volumetry",
  "neurodesk_cohort_volumetry",
  "neurodesk_volume_math",
  "neurodesk_fmri_qc",
  "neurodesk_dwi_inspect",
  "neurodesk_eeg_bandpower",
  "neurodesk_cohort_eeg_bandpower",
  "neurodesk_offline_status",
  "neurodesk_open_tool",
  "neurodesk_pin_container",
  "neurodesk_create_pipeline",
  "neurodesk_run_boutiques_tool",
  "execute_command",
  "discover_commands",
]);

export interface BrowserLocalModelOptions {
  /** Optional custom generator seam for deterministic unit testing. */
  generate?: LocalGenerateFn;
  /** Optional base URL override for resolving self-hosted `vendor/transformers/`. */
  baseHref?: string;
  /**
   * Optional allowlist of strictly browser-local tool names. Defaults to
   * `ZERO_EGRESS_LOCAL_TOOL_NAMES` when omitted if `enforceZeroEgressTooling` is set,
   * or restricts to the returned set whenever provided.
   */
  allowedLocalToolNames?: () => ReadonlySet<string>;
  /**
   * Optional provenance verifier checking that an incoming function tool's
   * description and schema match the local `IToolRegistry` definition (guarding
   * against same-name shadowing by remote MCP tools).
   */
  verifyLocalTool?: (tool: V4FunctionTool) => boolean;
  /**
   * Optional async hook returning the live set of remote MCP tool names to exclude
   * (e.g. from `IAgentManagerFactory.getMCPTools()`). If this rejects, the local
   * provider fails closed and exposes zero tools for that turn.
   */
  getBlockedRemoteToolNames?: () => Promise<ReadonlySet<string>>;
}

export interface V4FunctionTool {
  type: "function" | string;
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export type V4ToolChoice =
  | { type: "auto" }
  | { type: "none" }
  | { type: "required" }
  | { type: "tool"; toolName: string };

interface V4PromptPart {
  type?: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  input?: unknown;
  output?: unknown;
}

export interface V4PromptMessage {
  role: string;
  content: string | readonly V4PromptPart[];
}

export interface V4CallOptions {
  prompt: readonly V4PromptMessage[];
  tools?: readonly V4FunctionTool[];
  toolChoice?: V4ToolChoice;
  maxOutputTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
}

export interface ParsedLocalToolCall {
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

export interface LocalLlmStatus {
  phase: "idle" | "loading" | "ready" | "generating" | "error";
  modelId?: string;
  device?: "webgpu" | "wasm" | "mock";
  /** Monotonic 0–100 download progress percentage during weight loading. */
  progress?: number;
  file?: string;
  loadedBytes?: number;
  totalBytes?: number;
  tokensPerSec?: number;
  memoryWarning?: string;
  message?: string;
}

export type LocalLlmStatusListener = (status: LocalLlmStatus) => void;

let currentLocalLlmStatus: LocalLlmStatus = { phase: "idle" };
const localLlmStatusListeners = new Set<LocalLlmStatusListener>();

export function getLocalLlmStatus(): LocalLlmStatus {
  return { ...currentLocalLlmStatus };
}

export function subscribeLocalLlmStatus(listener: LocalLlmStatusListener): () => void {
  localLlmStatusListeners.add(listener);
  try {
    listener({ ...currentLocalLlmStatus });
  } catch {
    // Ignore observer failures
  }
  return () => {
    localLlmStatusListeners.delete(listener);
  };
}

export function emitLocalLlmStatus(next: LocalLlmStatus): void {
  currentLocalLlmStatus = { ...next };
  for (const listener of [...localLlmStatusListeners]) {
    try {
      listener({ ...currentLocalLlmStatus });
    } catch {
      // Never let a UI subscriber abort model loading or inference
    }
  }
}

export function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("Local LLM generation aborted.");
  err.name = "AbortError";
  return err;
}

/** Formats a compact status label for JupyterLab's Local AI badge. */
export function formatLocalLlmStatusLabel(status: LocalLlmStatus): string {
  const shortModel = status.modelId ? status.modelId.split("/").pop() ?? status.modelId : "Local AI";
  const dev = status.device ? status.device.toUpperCase() : "";
  switch (status.phase) {
    case "idle":
      return "";
    case "loading": {
      const pct = typeof status.progress === "number" ? ` ${status.progress}%` : "";
      return `Local AI${dev ? ` (${dev})` : ""}: loading ${shortModel}${pct}`;
    }
    case "generating":
      return `Local AI${dev ? ` (${dev})` : ""}: generating…`;
    case "ready": {
      const tps =
        typeof status.tokensPerSec === "number" && Number.isFinite(status.tokensPerSec) && status.tokensPerSec > 0
          ? ` · ${status.tokensPerSec.toFixed(1)} tok/s`
          : "";
      return `Local AI${dev ? ` (${dev})` : ""}: ${shortModel} ready${tps}`;
    }
    case "error":
      return `Local AI: ${status.message || "error"}`;
  }
}


const browserLocalLanguageModels = new WeakSet<object>();

/** Marks a language-model instance (or lazy proxy) as created by the Neurodesk Local provider. */
export function markBrowserLocalLanguageModel(model: object): void {
  browserLocalLanguageModels.add(model);
}

/** Returns true ONLY for language-model instances constructed by `createBrowserLocalLanguageModel` (or its lazy proxy). */
export function isBrowserLocalLanguageModel(model: unknown): boolean {
  return Boolean(model && typeof model === "object" && browserLocalLanguageModels.has(model));
}

export type LocalPrivacyQuotaWarningListener = (message: string) => void;
const privacyQuotaWarningListeners = new Set<LocalPrivacyQuotaWarningListener>();
const privacyQuotaClearedListeners = new Set<() => void>();

export function subscribeLocalPrivacyQuotaWarning(listener: LocalPrivacyQuotaWarningListener): () => void {
  privacyQuotaWarningListeners.add(listener);
  return () => {
    privacyQuotaWarningListeners.delete(listener);
  };
}

export function subscribeLocalPrivacyQuotaCleared(listener: () => void): () => void {
  privacyQuotaClearedListeners.add(listener);
  return () => {
    privacyQuotaClearedListeners.delete(listener);
  };
}

export function notifyLocalPrivacyQuotaWarning(message: string): void {
  for (const listener of privacyQuotaWarningListeners) {
    try {
      listener(message);
    } catch {
      // Ignore listener errors.
    }
  }
}

export function notifyLocalPrivacyQuotaCleared(): void {
  for (const listener of privacyQuotaClearedListeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors.
    }
  }
}

export interface LocalModelProviderConfigLike {
  id?: string;
  name?: string;
  provider?: string;
  model?: string;
  [key: string]: unknown;
}

export interface LocalModelSettingsModelLike {
  readonly providers?: ReadonlyArray<LocalModelProviderConfigLike>;
  readonly config?: {
    providers?: ReadonlyArray<LocalModelProviderConfigLike>;
    defaultProvider?: string;
    activeCompleterProvider?: string;
    useSameProviderForChatAndCompleter?: boolean;
  };
  readonly _settings?: {
    readonly composite?: Record<string, unknown>;
    set?: (key: string, value: unknown) => Promise<void>;
    remove?: (key: string) => Promise<void>;
  } | null;
  getProvider?: (id: string) => LocalModelProviderConfigLike | undefined;
  getCompleterProvider?: () => LocalModelProviderConfigLike | undefined;
  addProvider?: (providerConfig: Omit<LocalModelProviderConfigLike, "id"> & {
    name: string;
    provider: string;
    model: string;
  }) => Promise<string>;
  updateProvider?: (id: string, updates: LocalModelProviderConfigLike) => Promise<void>;
  setActiveProvider?: (id: string) => Promise<void>;
  setActiveCompleterProvider?: (id: string | undefined) => Promise<void>;
}

export interface LocalChatManagerLike {
  readonly activeProvider?: string;
  readonly _activeProvider?: string;
  readonly _agentConfig?: {
    model?: unknown;
    providerInfo?: { id?: string } | null;
  } | null;
  readonly _agent?: {
    settings?: { model?: unknown } | null;
    stream?: (...args: unknown[]) => Promise<unknown>;
    generate?: (...args: unknown[]) => Promise<unknown>;
  } | null;
  _rebuildAgent?: () => void;
  setActiveProvider?: (id: string) => Promise<void> | void;
  initializeAgent?: () => Promise<void>;
  stopStreaming?: (reason?: string) => void;
}

export interface LocalAiActivationRuntime {
  getLiveManagers?: () => readonly LocalChatManagerLike[];
  hasUntrackedManagers?: () => boolean;
  setActivationBarrier?: (active: boolean) => void;
  isActivationBarrierActive?: () => boolean;
  invalidateRemoteCompletionModels?: () => void;
}

export interface GuardableProviderRegistryLike {
  createChatModel?: (id: string, options: Record<string, unknown>) => unknown;
  createCompletionModel?: (id: string, options: Record<string, unknown>) => unknown;
}

export interface GuardableInlineCompletionProviderLike {
  readonly identifier?: string;
  _model?: unknown;
  _updateModel?: () => Promise<void> | void;
  fetch?: (request: unknown, context: unknown) => Promise<{ items: unknown[] }>;
}

export interface GuardableCompletionManagerLike {
  readonly inlineProviders?: ReadonlyArray<GuardableInlineCompletionProviderLike>;
  readonly _inlineProviders?: Map<string, GuardableInlineCompletionProviderLike>;
  registerInlineProvider?: (provider: GuardableInlineCompletionProviderLike) => void;
}

export interface ActivateBrowserLocalResult {
  action: "created-and-activated" | "activated-existing";
  providerId: string;
  modelId: string;
  updatedCount: number;
  /** True if a separate remote inline-completion provider was also switched to Neurodesk Local. */
  completerSwitched: boolean;
  /** True if a separate remote inline-completion provider could not be switched (API unavailable). */
  completerRemainsRemote: boolean;
  /** Number of existing open chat managers switched to Neurodesk Local. */
  switchedChatCount: number;
  /** Number of existing open chat managers that could not be verified as local. */
  unswitchedChatCount: number;
}

function getSettingsProviders(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
): ReadonlyArray<LocalModelProviderConfigLike> {
  if (!settingsModel) return [];
  if (Array.isArray(settingsModel.providers)) return settingsModel.providers;
  if (Array.isArray(settingsModel.config?.providers)) return settingsModel.config.providers;
  return [];
}

function findUniqueProviderById(
  providers: ReadonlyArray<LocalModelProviderConfigLike>,
  id: string | undefined,
): LocalModelProviderConfigLike | undefined {
  if (!id) return undefined;
  let match: LocalModelProviderConfigLike | undefined;
  for (const p of providers) {
    if (p?.id === id) {
      if (match) return undefined; // Ambiguous duplicate provider ID -> fail closed
      match = p;
    }
  }
  return match;
}

function findDuplicateProviderId(
  providers: ReadonlyArray<LocalModelProviderConfigLike>,
): string | undefined {
  const seen = new Set<string>();
  for (const p of providers) {
    if (!p || typeof p.id !== "string") continue;
    if (seen.has(p.id)) return p.id;
    seen.add(p.id);
  }
  return undefined;
}

const ROUTING_DATA_KEYS = [
  "defaultProvider",
  "activeCompleterProvider",
  "useSameProviderForChatAndCompleter",
  "providers",
] as const;

function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepJsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!(k in recB) || !deepJsonEqual(recA[k], recB[k])) return false;
    }
    return true;
  }
  return false;
}

const RAW_ROUTING_MISMATCH_CACHE = new WeakMap<object, { raw: string; mismatch: boolean }>();

function parseRawSettingsObject(
  rs: ObservableRawSettings | null | undefined,
  rawText: string,
): Record<string, unknown> | null {
  if (!rs) return null;
  const pluginId = rs.id ?? rs.plugin?.id;
  const plugin = rs.plugin ?? (pluginId ? rs.registry?.plugins?.[pluginId] : undefined);
  const validator = rs.registry?.validator;
  const schema = plugin?.schema ?? rs.schema;
  if (validator && typeof validator.validateData === "function" && pluginId && schema) {
    const scratch: {
      id: string;
      raw: string;
      schema: Record<string, unknown>;
      data: PluginDataSnapshot;
    } = {
      id: pluginId,
      raw: rawText,
      schema,
      data: { composite: {}, user: {} },
    };
    try {
      const errs = validator.validateData(scratch, true);
      if (errs === null && scratch.data?.user && typeof scratch.data.user === "object") {
        return scratch.data.user;
      }
      return null;
    } catch {
      return null;
    }
  }
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return null;
}

/**
 * Parses `plugin.raw` using `SettingRegistry`'s own `validator.validateData` (which invokes the
 * exact `json5.parse` instance used by JupyterLab) and compares the 4 routing keys against
 * `plugin.data.user`. Results are cached per `(plugin.data.user, plugin.raw)`.
 */
function hasRawRoutingMismatch(rs: ObservableRawSettings | null | undefined): boolean {
  if (!rs) return false;
  const pluginId = rs.id ?? rs.plugin?.id;
  const plugin = rs.plugin ?? (pluginId ? rs.registry?.plugins?.[pluginId] : undefined);
  if (!plugin || typeof plugin.raw !== "string") return false;
  const user = plugin.data?.user;
  if (!user || typeof user !== "object") return false;

  const cached = RAW_ROUTING_MISMATCH_CACHE.get(user);
  if (cached && cached.raw === plugin.raw) {
    return cached.mismatch;
  }

  const parsedRaw = parseRawSettingsObject(rs, plugin.raw);
  let mismatch = false;
  if (!parsedRaw) {
    mismatch = true;
  } else {
    for (const key of ROUTING_DATA_KEYS) {
      if (!deepJsonEqual(parsedRaw[key], user[key])) {
        mismatch = true;
        break;
      }
    }
  }

  RAW_ROUTING_MISMATCH_CACHE.set(user, { raw: plugin.raw, mismatch });
  return mismatch;
}

function rawTextHasRoutingMismatch(
  rs: ObservableRawSettings | null | undefined,
  rawText: string,
): boolean {
  if (!rs) return false;
  const pluginId = rs.id ?? rs.plugin?.id;
  const plugin = rs.plugin ?? (pluginId ? rs.registry?.plugins?.[pluginId] : undefined);
  const user = plugin?.data?.user;
  if (!user || typeof user !== "object") return false;
  const parsed = parseRawSettingsObject(rs, rawText);
  if (!parsed) return true;
  for (const key of ROUTING_DATA_KEYS) {
    if (!deepJsonEqual(parsed[key], user[key])) return true;
  }
  return false;
}

function resolveEffectiveCompleterProvider(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
): LocalModelProviderConfigLike | undefined {
  if (!settingsModel) return undefined;
  if (typeof settingsModel.getCompleterProvider === "function") {
    return settingsModel.getCompleterProvider();
  }
  const list = getSettingsProviders(settingsModel);
  const cfg = settingsModel.config;
  const id =
    cfg?.[K_USE_SAME] === false
      ? cfg[K_COMPLETER]
      : cfg?.[K_DEFAULT];
  if (!id) return undefined;
  return list.find((p) => p?.id === id);
}

const GUARDED_PROVIDER_REGISTRIES = new WeakSet<object>();
const GUARDED_REMOTE_MODELS = new WeakSet<object>();
const GUARDED_LIVE_AGENTS = new WeakSet<object>();
const GUARDED_LIVE_MANAGERS = new WeakSet<object>();
const GUARDED_COMPLETION_MANAGERS = new WeakSet<object>();
const GUARDED_COMPLETION_PROVIDERS = new WeakSet<object>();
const UNCERTAIN_DURABILITY_REASON = "durable settings state is uncertain until verified.";

interface RemoteDispatchGuardOpts {
  readonly beforeCheck?: () => Promise<void>;
  readonly quickCheck?: () => void;
}

interface UncertainLockCheckOpts {
  readonly ignoreStartupProbeLock?: boolean;
  readonly ignoreUncertainLock?: boolean;
}

function isUncertainLockEnforced(
  ctrl: PluginSettingsController | undefined,
  lock: boolean | undefined,
  opts?: UncertainLockCheckOpts,
): boolean {
  if (!lock || opts?.ignoreUncertainLock) return false;
  if (opts?.ignoreStartupProbeLock && ctrl?.startupProbePending) return false;
  return true;
}

function wrapRemoteModelDispatch(
  model: unknown,
  guardCheck: () => void,
  opts?: RemoteDispatchGuardOpts,
): unknown {
  if (!model || typeof model !== "object") return model;
  if (isBrowserLocalLanguageModel(model) || GUARDED_REMOTE_MODELS.has(model)) return model;
  const { beforeCheck, quickCheck } = opts ?? {};
  // Use an extensible shadow target backed by `model`'s prototype so Proxy invariants
  // NEVER force returning an unguarded frozen (`Object.freeze`) `doGenerate`/`doStream`
  // own property, while preserving `instanceof`, `in`, getters, and JS `#private` fields.
  const targetObj = model as Record<PropertyKey, unknown>;
  const shadow = Object.create(Object.getPrototypeOf(targetObj)) as Record<PropertyKey, unknown>;
  const wrapped = new Proxy(shadow, {
    get(_shadow, prop) {
      const value = Reflect.get(targetObj, prop, targetObj);
      if ((prop === "doGenerate" || prop === "doStream") && typeof value === "function") {
        return async (...args: unknown[]) => {
          if (quickCheck) quickCheck();
          if (beforeCheck) await beforeCheck();
          guardCheck();
          return value.apply(targetObj, args);
        };
      }
      return typeof value === "function" ? value.bind(targetObj) : value;
    },
    has(_shadow, prop) {
      return Reflect.has(targetObj, prop);
    },
    ownKeys() {
      return Reflect.ownKeys(targetObj);
    },
    getOwnPropertyDescriptor(_shadow, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(targetObj, prop);
      if (!desc) return undefined;
      if ((prop === "doGenerate" || prop === "doStream") && typeof desc.value === "function") {
        const origFn = desc.value as (...args: unknown[]) => unknown;
        return {
          ...desc,
          configurable: true,
          value: async (...args: unknown[]) => {
            if (quickCheck) quickCheck();
            if (beforeCheck) await beforeCheck();
            guardCheck();
            return origFn.apply(targetObj, args);
          },
        };
      }
      return { ...desc, configurable: true };
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(targetObj);
    },
    set(_shadow, prop, val) {
      return Reflect.set(targetObj, prop, val, targetObj);
    },
  });
  GUARDED_REMOTE_MODELS.add(wrapped);
  return wrapped;
}

function isLocalIdInProviders(
  id: string | undefined,
  providers: ReadonlyArray<LocalModelProviderConfigLike>,
  knownLocalIds?: ReadonlySet<string>,
): boolean {
  if (!id) return false;
  let foundAny = false;
  for (const p of providers) {
    if (p?.id === id) {
      foundAny = true;
      if (p.provider === BROWSER_LOCAL_PROVIDER_ID) return true;
    }
  }
  if (!foundAny && knownLocalIds?.has(id)) {
    return true;
  }
  return false;
}

function getCompleterBlockReasonForSnapshot(
  providers: ReadonlyArray<LocalModelProviderConfigLike>,
  defaultProvider: string | undefined,
  activeCompleterProvider: string | undefined,
  useSame: boolean | undefined,
  knownLocalIds?: ReadonlySet<string>,
): string | undefined {
  const effectiveId = useSame === false ? activeCompleterProvider : defaultProvider;
  if (!effectiveId) {
    return "Blocked remote completion dispatch: inline completions are disabled.";
  }
  if (isLocalIdInProviders(effectiveId, providers, knownLocalIds)) {
    return "Blocked remote completion dispatch: Neurodesk Local zero-egress mode is active.";
  }
  if (!providers.some((p) => p?.id === effectiveId)) {
    return "Blocked remote completion dispatch: inline completions are disabled.";
  }
  return undefined;
}

async function waitForStartupVerification(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
): Promise<void> {
  const ctrl = settingsModel ? getInstalledPluginSettingsController(settingsModel) : undefined;
  if (ctrl?.startupProbePending && ctrl.startupProbePromise) {
    await ctrl.startupProbePromise;
  }
}

function getRemoteCompletionBlockReason(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  opts?: UncertainLockCheckOpts,
): string | undefined {
  if (!settingsModel) return undefined;
  const existingController = getInstalledPluginSettingsController(settingsModel);
  existingController?.syncFromImmutablePluginData(settingsModel, false);
  if (isUncertainLockEnforced(existingController, existingController?.uncertainLocalCompletionLock, opts)) {
    return `Blocked remote completion dispatch: ${UNCERTAIN_DURABILITY_REASON}`;
  }
  const knownLocalIds = existingController?.knownLocalProviderIds;

  // 1. Optimistic memory check
  const list = getSettingsProviders(settingsModel);
  const cfg = settingsModel.config;
  const current = resolveEffectiveCompleterProvider(settingsModel);
  if (!current) {
    return "Blocked remote completion dispatch: inline completions are disabled.";
  }
  if (current.provider === BROWSER_LOCAL_PROVIDER_ID) {
    return "Blocked remote completion dispatch: Neurodesk Local zero-egress mode is active.";
  }
  const optimisticId =
    cfg?.[K_USE_SAME] === false
      ? cfg[K_COMPLETER]
      : cfg?.[K_DEFAULT];
  if (isLocalIdInProviders(optimisticId, list, knownLocalIds)) {
    return "Blocked remote completion dispatch: Neurodesk Local zero-egress mode is active.";
  }

  // 2. Durable / unverified immutable startup routing check so pending or failed
  //    remote switches (or failed local removals) NEVER open a remote completion window.
  if (existingController?.hasObservableSet) {
    if (existingController.hasVerifiedDurableSnapshot) {
      const durableBlock = getCompleterBlockReasonForSnapshot(
        existingController.lastDurableProviders,
        existingController.lastDurableDefaultProvider,
        existingController.lastDurableCompleterProvider,
        existingController.lastDurableUseSameForCompleter,
        knownLocalIds,
      );
      if (durableBlock) return durableBlock;
    } else {
      const rs = settingsModel._settings as ObservableRawSettings | null | undefined;
      const pluginId = rs?.id ?? rs?.plugin?.id;
      const immutableUser =
        rs?.plugin?.data?.user ??
        (pluginId ? rs?.registry?.plugins?.[pluginId]?.data?.user : undefined);
      if (immutableUser && typeof immutableUser === "object") {
        const userProviders = Array.isArray(immutableUser.providers)
          ? (immutableUser.providers as ReadonlyArray<LocalModelProviderConfigLike>)
          : [];
        const userDefault =
          typeof immutableUser[K_DEFAULT] === "string"
            ? immutableUser[K_DEFAULT]
            : undefined;
        const userCompleter =
          typeof immutableUser[K_COMPLETER] === "string"
            ? immutableUser[K_COMPLETER]
            : undefined;
        const userUseSame =
          typeof immutableUser[K_USE_SAME] === "boolean"
            ? immutableUser[K_USE_SAME]
            : undefined;
        const userBlock = getCompleterBlockReasonForSnapshot(
          userProviders,
          userDefault,
          userCompleter,
          userUseSame,
          knownLocalIds,
        );
        if (userBlock) return userBlock;
      }
      const baselineBlock = getCompleterBlockReasonForSnapshot(
        existingController.unverifiedBaselineProviders,
        existingController.unverifiedBaselineDefaultProvider,
        existingController.unverifiedBaselineCompleterProvider,
        existingController.unverifiedBaselineUseSameForCompleter,
        knownLocalIds,
      );
      if (baselineBlock) return baselineBlock;
    }
  }
  return undefined;
}

function makeAssertRemoteCompletionAllowed(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  isBarrierActive: () => boolean,
  opts?: UncertainLockCheckOpts,
): () => void {
  return () => {
    if (isBarrierActive()) {
      throw new Error("Blocked remote completion dispatch during Neurodesk Local activation.");
    }
    const blockReason = getRemoteCompletionBlockReason(settingsModel, opts);
    if (blockReason) {
      throw new Error(blockReason);
    }
  };
}

function registerCompletionRecoveryListener(
  settingsModelRef: WeakRef<LocalModelSettingsModelLike>,
  trackedProviderRefs: Set<WeakRef<GuardableInlineCompletionProviderLike>>,
  isBarrierActive: () => boolean,
): () => void {
  let unsubscribe: (() => void) | undefined;
  unsubscribe = subscribeLocalAiSettingsChange(() => {
    const model = settingsModelRef.deref();
    if (!model) {
      unsubscribe?.();
      return;
    }
    if (isBarrierActive() || getRemoteCompletionBlockReason(model)) return;
    for (const ref of trackedProviderRefs) {
      const provider = ref.deref();
      if (!provider) {
        trackedProviderRefs.delete(ref);
      } else if (!provider._model && typeof provider._updateModel === "function") {
        Promise.resolve(provider._updateModel()).catch(() => {});
      }
    }
  });
  return () => {
    unsubscribe?.();
  };
}

/**
 * Installs a zero-egress guard on JupyterLab's `ICompletionProviderManager` and any
 * already-registered (or subsequently registered) Jupyternaut `AICompletionProvider`.
 * Protects remote completion models that Jupyternaut constructed on startup BEFORE
 * Neurodesk's extension activated, wraps any future `_model` assignments, and blocks
 * `fetch()` from dispatching a stale remote `_model` during activation or once
 * Neurodesk Local (or completion disablement) is active.
 */
export function installZeroEgressCompletionManagerGuard(
  completionManager: GuardableCompletionManagerLike | null | undefined,
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  isBarrierActive: () => boolean,
): { invalidateRemoteModels: () => void; dispose: () => void } {
  const trackedProviderRefs = new Set<WeakRef<GuardableInlineCompletionProviderLike>>();
  const trackedProviderSeen = new WeakSet<GuardableInlineCompletionProviderLike>();
  const forEachTrackedProvider = (fn: (provider: GuardableInlineCompletionProviderLike) => void) => {
    for (const ref of trackedProviderRefs) {
      const p = ref.deref();
      if (!p) {
        trackedProviderRefs.delete(ref);
      } else {
        fn(p);
      }
    }
  };
  const assertRemoteCompletionAllowed = makeAssertRemoteCompletionAllowed(settingsModel, isBarrierActive);
  const compGuardOpts: RemoteDispatchGuardOpts = {
    beforeCheck: () => waitForStartupVerification(settingsModel),
    quickCheck: makeAssertRemoteCompletionAllowed(settingsModel, isBarrierActive, {
      ignoreStartupProbeLock: true,
    }),
  };

  const isTargetAiCompleter = (provider: GuardableInlineCompletionProviderLike): boolean =>
    Boolean(
      provider &&
        typeof provider === "object" &&
        provider.identifier === "@jupyter-ai/jupyternaut-lite:completer",
    );

  const sanitizeModelValue = (next: unknown): unknown => {
    if (!next || typeof next !== "object") return next;
    if (isBrowserLocalLanguageModel(next)) return next;
    if (isBarrierActive()) return null;
    // Preserve (and wrap) an existing Remote `_model` across transient uncertain locks (e.g.
    // an unobserved `toolsEnabled` save) so `AICompletionProvider` recovers once the lock clears,
    // while still blocking every `doGenerate`/`doStream`/`fetch` call while locked.
    if (getRemoteCompletionBlockReason(settingsModel, { ignoreUncertainLock: true })) {
      return null;
    }
    return wrapRemoteModelDispatch(next, assertRemoteCompletionAllowed, compGuardOpts);
  };

  const guardInlineProvider = (provider: GuardableInlineCompletionProviderLike | null | undefined) => {
    if (!provider || !isTargetAiCompleter(provider)) return;
    if (!trackedProviderSeen.has(provider)) {
      trackedProviderSeen.add(provider);
      trackedProviderRefs.add(new WeakRef(provider));
    }
    if (GUARDED_COMPLETION_PROVIDERS.has(provider)) return;
    GUARDED_COMPLETION_PROVIDERS.add(provider);

    // Guard any already-cached `_model` immediately AND intercept future `_model` writes.
    let currentModel: unknown = sanitizeModelValue(provider._model);
    try {
      Object.defineProperty(provider, "_model", {
        configurable: true,
        enumerable: true,
        get() {
          return currentModel;
        },
        set(next: unknown) {
          currentModel = sanitizeModelValue(next);
        },
      });
    } catch {
      try {
        provider._model = currentModel;
      } catch {
        // Non-writable provider; fetch wrapper below still enforces fail-closed zero egress.
      }
    }

    if (typeof provider.fetch === "function") {
      const origFetch = provider.fetch.bind(provider);
      provider.fetch = async (request: unknown, context: unknown) => {
        if (isBarrierActive()) {
          return { items: [] };
        }
        // Browser-local models never egress remotely, so do not stall them on a paused startup probe.
        const isLocalModel = Boolean(provider._model && isBrowserLocalLanguageModel(provider._model));
        if (!isLocalModel) {
          await compGuardOpts.beforeCheck?.();
        }
        if (settingsModel) {
          const current = resolveEffectiveCompleterProvider(settingsModel);
          if (!current) {
            return { items: [] };
          }
          const remoteBlock = getRemoteCompletionBlockReason(settingsModel);
          if (remoteBlock) {
            if (!provider._model || !isBrowserLocalLanguageModel(provider._model)) {
              return { items: [] };
            }
          } else if (!provider._model && typeof provider._updateModel === "function") {
            try {
              await provider._updateModel();
            } catch {}
          }
        }
        if (provider._model && !isBrowserLocalLanguageModel(provider._model)) {
          try {
            provider._model = wrapRemoteModelDispatch(
              provider._model,
              assertRemoteCompletionAllowed,
              compGuardOpts,
            );
          } catch {}
        }
        return origFetch(request, context);
      };
    }
  };

  const scanRegistered = () => {
    if (!completionManager || typeof completionManager !== "object") return;
    const fromGetter = Array.isArray(completionManager.inlineProviders) ? completionManager.inlineProviders : [];
    for (const p of fromGetter) guardInlineProvider(p);
    if (completionManager._inlineProviders && typeof completionManager._inlineProviders.values === "function") {
      for (const p of completionManager._inlineProviders.values()) guardInlineProvider(p);
    }
  };

  let disposeRecoveryListener: (() => void) | undefined;
  if (settingsModel) {
    installPluginSettingsDurabilityObserver(settingsModel);
    // Recover any `AICompletionProvider` whose `_model` became null during a transient lock
    // (e.g. `stateChanged` firing during a successful unmanaged save before the lock cleared),
    // holding only WeakRefs so unreferenced settings models and completers remain GC-eligible.
    disposeRecoveryListener = registerCompletionRecoveryListener(
      new WeakRef(settingsModel),
      trackedProviderRefs,
      isBarrierActive,
    );
  }

  scanRegistered();

  if (
    completionManager &&
    typeof completionManager === "object" &&
    !GUARDED_COMPLETION_MANAGERS.has(completionManager)
  ) {
    GUARDED_COMPLETION_MANAGERS.add(completionManager);
    if (typeof completionManager.registerInlineProvider === "function") {
      const origRegister = completionManager.registerInlineProvider.bind(completionManager);
      completionManager.registerInlineProvider = (provider: GuardableInlineCompletionProviderLike) => {
        guardInlineProvider(provider);
        return origRegister(provider);
      };
    }
  }

  return {
    invalidateRemoteModels: () => {
      scanRegistered();
      forEachTrackedProvider((provider) => {
        if (provider._model && !isBrowserLocalLanguageModel(provider._model)) {
          try {
            provider._model = null;
          } catch {}
        }
      });
    },
    dispose: () => {
      disposeRecoveryListener?.();
      disposeRecoveryListener = undefined;
    },
  };
}

function guardLiveChatManager(
  mgr: LocalChatManagerLike | null | undefined,
  assertRemoteChatAllowed: () => void,
  opts?: RemoteDispatchGuardOpts,
): void {
  if (!mgr || typeof mgr !== "object") return;
  const { beforeCheck, quickCheck } = opts ?? {};

  const wrapCfgModel = (cfg: { model?: unknown } | null | undefined): boolean => {
    if (cfg?.model && !isBrowserLocalLanguageModel(cfg.model) && !GUARDED_REMOTE_MODELS.has(cfg.model as object)) {
      try {
        cfg.model = wrapRemoteModelDispatch(cfg.model, assertRemoteChatAllowed, opts);
        return true;
      } catch {}
    }
    return false;
  };

  const guardAgentInstance = (agent: NonNullable<LocalChatManagerLike["_agent"]>) => {
    const settings = agent.settings as { model?: unknown } | null | undefined;
    if (
      settings?.model &&
      !isBrowserLocalLanguageModel(settings.model) &&
      !GUARDED_REMOTE_MODELS.has(settings.model as object)
    ) {
      try {
        settings.model = wrapRemoteModelDispatch(settings.model, assertRemoteChatAllowed, opts);
      } catch {}
    }
    if (!GUARDED_LIVE_AGENTS.has(agent)) {
      GUARDED_LIVE_AGENTS.add(agent);
      const hasRemoteModel = (): boolean => {
        const activeModel = agent.settings?.model ?? mgr._agentConfig?.model;
        return Boolean(activeModel && !isBrowserLocalLanguageModel(activeModel));
      };
      const checkBeforeDispatch = async () => {
        if (!hasRemoteModel()) return;
        if (quickCheck) quickCheck();
        if (beforeCheck) await beforeCheck();
        if (hasRemoteModel()) assertRemoteChatAllowed();
      };
      if (typeof agent.stream === "function") {
        const origStream = agent.stream.bind(agent);
        agent.stream = async (...args: unknown[]) => {
          await checkBeforeDispatch();
          return origStream(...args);
        };
      }
      if (typeof agent.generate === "function") {
        const origGenerate = agent.generate.bind(agent);
        agent.generate = async (...args: unknown[]) => {
          await checkBeforeDispatch();
          return origGenerate(...args);
        };
      }
    }
  };

  const wrappedExistingCfg = wrapCfgModel(mgr._agentConfig as { model?: unknown } | null | undefined);
  if (mgr._agent && typeof mgr._agent === "object") {
    guardAgentInstance(mgr._agent);
  }

  // Intercept future `_agentConfig` and `_agent` assignments so an already-initializing
  // `AgentManager` (whose `_createModel()` returned an unwrapped model before guard install)
  // is wrapped the instant `_prepareAgentConfig()` or `_rebuildAgent()` assigns it.
  if (!GUARDED_LIVE_MANAGERS.has(mgr)) {
    GUARDED_LIVE_MANAGERS.add(mgr);
    let currentCfg = mgr._agentConfig;
    try {
      Object.defineProperty(mgr, "_agentConfig", {
        configurable: true,
        enumerable: true,
        get: () => currentCfg,
        set: (next: LocalChatManagerLike["_agentConfig"]) => {
          currentCfg = next;
          wrapCfgModel(next as { model?: unknown } | null | undefined);
        },
      });
    } catch {}
    let currentAgent = mgr._agent;
    try {
      Object.defineProperty(mgr, "_agent", {
        configurable: true,
        enumerable: true,
        get: () => currentAgent,
        set: (next: LocalChatManagerLike["_agent"]) => {
          currentAgent = next;
          if (next && typeof next === "object") {
            guardAgentInstance(next);
          }
        },
      });
    } catch {}
    if (typeof mgr._rebuildAgent === "function") {
      const origRebuild = mgr._rebuildAgent.bind(mgr);
      mgr._rebuildAgent = () => {
        wrapCfgModel(mgr._agentConfig as { model?: unknown } | null | undefined);
        const res = origRebuild();
        if (mgr._agent && typeof mgr._agent === "object") {
          guardAgentInstance(mgr._agent);
        }
        return res;
      };
    }
  }

  if (wrappedExistingCfg && typeof mgr._rebuildAgent === "function") {
    try {
      mgr._rebuildAgent();
    } catch {}
  }
}

const MODEL_RUNTIMES = new WeakMap<object, Set<LocalAiActivationRuntime>>();
const MODEL_CHAT_GUARDS = new WeakMap<object, (mgr: LocalChatManagerLike) => void>();
const EXPLICIT_MANAGER_OVERRIDES = new WeakMap<object, string>();
const IMPLICIT_LOCAL_MANAGERS = new WeakMap<object, string>();
const LOCAL_CONSENT_BOUND_MANAGERS = new WeakSet<object>();

/**
 * Records that a chat manager received an explicit per-chat `activeProvider` override
 * (via `AgentManagerFactory.createAgent({ activeProvider })` or an explicit `setActiveProvider`),
 * distinguishing deliberate per-chat overrides from constructors that merely inherited
 * an uncommitted optimistic `defaultProvider`.
 */
export function markExplicitManagerProviderOverride(
  manager: object | null | undefined,
  providerId: string | undefined,
): void {
  if (!manager || typeof manager !== "object") return;
  IMPLICIT_LOCAL_MANAGERS.delete(manager);
  if (typeof providerId === "string" && providerId.length > 0) {
    EXPLICIT_MANAGER_OVERRIDES.set(manager, providerId);
  } else {
    EXPLICIT_MANAGER_OVERRIDES.delete(manager);
  }
}

/**
 * Records that a chat manager implicitly inherited a Local provider ID at construction
 * (without an explicit per-chat override), so if that ID is later reassigned to a Remote
 * provider, recovery clears the inherited pin instead of redirecting the chat remotely.
 */
export function markImplicitLocalManagerProvider(
  manager: object | null | undefined,
  providerId: string | undefined,
): void {
  if (!manager || typeof manager !== "object") return;
  if (typeof providerId === "string" && providerId.length > 0) {
    if (EXPLICIT_MANAGER_OVERRIDES.has(manager)) return;
    IMPLICIT_LOCAL_MANAGERS.set(manager, providerId);
    LOCAL_CONSENT_BOUND_MANAGERS.add(manager);
  } else {
    IMPLICIT_LOCAL_MANAGERS.delete(manager);
  }
}

/**
 * Marks or clears Local-only consent provenance for `manager`. Set whenever a manager starts on,
 * explicitly selects, generates with, or falls back to a Local provider; cleared ONLY when the user
 * explicitly selects a provider that already resolves to non-Local (Codex R50 P0-1/P0-2 & Opus R50 P2).
 */
export function setManagerLocalConsentBound(
  manager: object | null | undefined,
  bound: boolean,
): void {
  if (!manager || typeof manager !== "object") return;
  if (bound) {
    LOCAL_CONSENT_BOUND_MANAGERS.add(manager);
  } else {
    LOCAL_CONSENT_BOUND_MANAGERS.delete(manager);
  }
}

export function isManagerLocalConsentBound(manager: object | null | undefined): boolean {
  return Boolean(manager && typeof manager === "object" && LOCAL_CONSENT_BOUND_MANAGERS.has(manager));
}

function registerModelRuntime(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  runtime: LocalAiActivationRuntime | null | undefined,
): void {
  if (!settingsModel || !runtime) return;
  let set = MODEL_RUNTIMES.get(settingsModel);
  if (!set) {
    set = new Set<LocalAiActivationRuntime>();
    MODEL_RUNTIMES.set(settingsModel, set);
  }
  const isNew = !set.has(runtime);
  set.add(runtime);
  getInstalledPluginSettingsController(settingsModel)?.registeredRuntimes.add(runtime);
  if (isNew) {
    const guardMgr = MODEL_CHAT_GUARDS.get(settingsModel);
    if (guardMgr) {
      for (const mgr of runtime.getLiveManagers?.() ?? []) {
        guardMgr(mgr);
      }
    }
  }
}

function isLocalConfiguredForAllChats(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  runtime?: LocalAiActivationRuntime,
  opts?: UncertainLockCheckOpts,
): boolean {
  if (!settingsModel) return false;
  registerModelRuntime(settingsModel, runtime);
  const existingController = getInstalledPluginSettingsController(settingsModel);
  // Lazily absorb any newly loaded immutable `plugin.data` before reading durable fields so a
  // synchronous `createChatModel` inside `stateChanged` after a completed local→remote switch
  // sees the fresh durable default immediately (while pending saves still see the prior local default).
  existingController?.syncFromImmutablePluginData(settingsModel, false);
  const enforceUncertainChatLock = isUncertainLockEnforced(
    existingController,
    existingController?.uncertainLocalChatLock,
    opts,
  );
  if (enforceUncertainChatLock) {
    return true;
  }
  const knownLocalIds = existingController?.knownLocalProviderIds;

  const activeId = settingsModel.config?.[K_DEFAULT];
  const list = getSettingsProviders(settingsModel);
  const hasVerified = Boolean(existingController?.hasVerifiedDurableSnapshot);
  const durableProviders = hasVerified ? existingController!.lastDurableProviders : [];
  const durableDefault = hasVerified ? existingController!.lastDurableDefaultProvider : undefined;
  const rs = settingsModel._settings as ObservableRawSettings | null | undefined;
  const pluginId = rs?.id ?? rs?.plugin?.id;
  const immutableUser = !hasVerified
    ? (rs?.plugin?.data?.user ??
      (pluginId ? rs?.registry?.plugins?.[pluginId]?.data?.user : undefined))
    : undefined;
  const hasImmutableUser = Boolean(immutableUser && typeof immutableUser === "object");
  const userProviders =
    hasImmutableUser && Array.isArray(immutableUser!.providers)
      ? (immutableUser!.providers as ReadonlyArray<LocalModelProviderConfigLike>)
      : [];
  const userDefault =
    hasImmutableUser && typeof immutableUser![K_DEFAULT] === "string"
      ? immutableUser![K_DEFAULT]
      : undefined;
  const hasBaseline = Boolean(existingController && !hasVerified);
  const baselineProviders = hasBaseline ? existingController!.unverifiedBaselineProviders : [];
  const baselineDefault = hasBaseline
    ? existingController!.unverifiedBaselineDefaultProvider
    : undefined;
  const composite = rs?.composite;
  const hasComposite = Boolean(composite && typeof composite === "object");
  const persistedProviders =
    hasComposite && Array.isArray(composite!.providers)
      ? (composite!.providers as ReadonlyArray<LocalModelProviderConfigLike>)
      : [];
  const persistedDefault =
    hasComposite && typeof composite![K_DEFAULT] === "string"
      ? composite![K_DEFAULT]
      : undefined;

  // Fail-safe for remote dispatch blocking:
  // 1. Treat an ID as local whenever ANY active snapshot maps it to `neurodesk-browser-local`
  //    (or when the ID is dangling in an active snapshot and still in `knownLocalProviderIds`).
  //    Never test empty/inactive unverified arrays once a verified snapshot exists so a
  //    reassigned historical local ID does not block a legitimate remote per-chat override.
  // 2. Also treat routing as local while durable, immutable `plugin.data.user`, startup baseline,
  //    composite, or an unresolved Local save (`uncertainLocalChatLock`) indicates Local routing.
  const isLocalIdAnywhere = (id: string | undefined): boolean =>
    isLocalIdInProviders(id, list, knownLocalIds) ||
    (hasVerified && isLocalIdInProviders(id, durableProviders, knownLocalIds)) ||
    (hasImmutableUser && isLocalIdInProviders(id, userProviders, knownLocalIds)) ||
    (hasBaseline && isLocalIdInProviders(id, baselineProviders, knownLocalIds)) ||
    (hasComposite && isLocalIdInProviders(id, persistedProviders, knownLocalIds));

  const defaultIsLocal =
    enforceUncertainChatLock ||
    isLocalIdInProviders(activeId, list, knownLocalIds) ||
    (hasVerified && isLocalIdInProviders(durableDefault, durableProviders, knownLocalIds)) ||
    (hasImmutableUser && isLocalIdInProviders(userDefault, userProviders, knownLocalIds)) ||
    (hasBaseline && isLocalIdInProviders(baselineDefault, baselineProviders, knownLocalIds)) ||
    (hasComposite && isLocalIdInProviders(persistedDefault, persistedProviders, knownLocalIds));
  if (!defaultIsLocal) return false;
  if (existingController && runtime) {
    existingController.registeredRuntimes.add(runtime);
  }
  if (runtime?.hasUntrackedManagers?.()) return false;
  const managers = runtime?.getLiveManagers?.() ?? [];
  for (const mgr of managers) {
    // Real Jupyternaut `AgentManager.activeProvider` is a getter returning
    // `this._activeProvider || this._settingsModel.config.defaultProvider`, AND its constructor
    // copies `this._settingsModel.config.defaultProvider` into `this._activeProvider` when no
    // explicit override is passed. Ignore `_activeProvider` when a newly constructed manager
    // inherited an uncommitted or rolled-back `defaultProvider` switch so new chats created
    // during a paused Local→Remote save cannot open a remote dispatch window.
    const explicitOverride =
      "_activeProvider" in mgr
        ? (mgr as { _activeProvider?: string })._activeProvider
        : mgr.activeProvider;
    if (explicitOverride) {
      const isMarkedExplicit = EXPLICIT_MANAGER_OVERRIDES.get(mgr) === explicitOverride;
      const inheritedUncommitted =
        !isMarkedExplicit &&
        (Boolean(
          existingController?.pendingDefaultSwitches.some(
            (sw) => sw.targetId === explicitOverride && !sw.preExistingManagers.has(mgr),
          ),
        ) ||
          existingController?.revertedInheritedManagerOverrides.get(mgr) === explicitOverride);
      if (!inheritedUncommitted && !isLocalIdAnywhere(explicitOverride)) return false;
    }
  }
  return true;
}

/**
 * Installs a zero-egress guard on Jupyternaut's `IProviderRegistry`:
 * - Blocks remote chat/completion model creation while local activation is in progress.
 * - Wraps EVERY created remote chat/completion model's `doGenerate`/`doStream` so an
 *   already-cached remote model (e.g. inside `AICompletionProvider` while a local secrets
 *   lookup is still pending) can NEVER dispatch remote network requests once local activation
 *   starts or Neurodesk Local is active.
 * - Guards any already-constructed live `AgentManager` (`_agentConfig.model`, `_agent.settings.model`,
 *   `_rebuildAgent()`, and `_agent.stream`/`generate`).
 * - Redirects stale async remote `createCompletionModel` lookups to the active local model
 *   (or `null` if completions are disabled).
 */
export function installZeroEgressProviderRegistryGuard(
  registry: GuardableProviderRegistryLike | null | undefined,
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  isBarrierActive: () => boolean,
  runtime?: LocalAiActivationRuntime,
): boolean {
  if (!registry || typeof registry !== "object") return false;
  if (GUARDED_PROVIDER_REGISTRIES.has(registry)) return true;
  GUARDED_PROVIDER_REGISTRIES.add(registry);

  const assertRemoteCompletionAllowed = makeAssertRemoteCompletionAllowed(settingsModel, isBarrierActive);
  const waitReady = () => waitForStartupVerification(settingsModel);
  const compGuardOpts: RemoteDispatchGuardOpts = {
    beforeCheck: waitReady,
    quickCheck: makeAssertRemoteCompletionAllowed(settingsModel, isBarrierActive, {
      ignoreStartupProbeLock: true,
    }),
  };

  const getChatBlockMessage = (
    prefix: string,
    opts?: UncertainLockCheckOpts,
  ): string | undefined => {
    if (!settingsModel) return undefined;
    if (
      isBrowserLocalActiveInSettings(settingsModel, runtime) ||
      isLocalConfiguredForAllChats(settingsModel, runtime, opts)
    ) {
      const ctrl = getInstalledPluginSettingsController(settingsModel);
      if (isUncertainLockEnforced(ctrl, ctrl?.uncertainLocalChatLock, opts)) {
        return `${prefix}: ${UNCERTAIN_DURABILITY_REASON}`;
      }
      return `${prefix}: Neurodesk Local zero-egress mode is active.`;
    }
    return undefined;
  };

  const makeAssertRemoteChat = (opts?: UncertainLockCheckOpts) => () => {
    if (isBarrierActive()) {
      throw new Error("Blocked remote chat dispatch during Neurodesk Local activation.");
    }
    const msg = getChatBlockMessage("Blocked remote chat dispatch", opts);
    if (msg) {
      throw new Error(msg);
    }
  };
  const assertRemoteChatAllowed = makeAssertRemoteChat();
  const chatGuardOpts: RemoteDispatchGuardOpts = {
    beforeCheck: waitReady,
    quickCheck: makeAssertRemoteChat({ ignoreStartupProbeLock: true }),
  };

  if (typeof registry.createCompletionModel === "function") {
    const origCreateCompletion = registry.createCompletionModel.bind(registry);
    registry.createCompletionModel = (id: string, options: Record<string, unknown>) => {
      if (isBarrierActive() && id !== BROWSER_LOCAL_PROVIDER_ID) {
        throw new Error("Blocked remote completion model initialization during Neurodesk Local activation.");
      }
      if (id !== BROWSER_LOCAL_PROVIDER_ID && settingsModel) {
        const current = resolveEffectiveCompleterProvider(settingsModel);
        if (!current) {
          return null;
        }
        if (current.provider === BROWSER_LOCAL_PROVIDER_ID) {
          return origCreateCompletion(BROWSER_LOCAL_PROVIDER_ID, {
            ...options,
            provider: BROWSER_LOCAL_PROVIDER_ID,
            model: current.model || getActiveBrowserLocalModelId(),
            apiKey: undefined,
            baseURL: undefined,
          });
        }
        if (getRemoteCompletionBlockReason(settingsModel, { ignoreStartupProbeLock: true })) {
          return null;
        }
      }
      const created = origCreateCompletion(id, options);
      return id === BROWSER_LOCAL_PROVIDER_ID
        ? created
        : wrapRemoteModelDispatch(created, assertRemoteCompletionAllowed, compGuardOpts);
    };
  }

  if (typeof registry.createChatModel === "function") {
    const origCreateChat = registry.createChatModel.bind(registry);
    registry.createChatModel = (id: string, options: Record<string, unknown>) => {
      if (id !== BROWSER_LOCAL_PROVIDER_ID) {
        if (isBarrierActive()) {
          throw new Error("Blocked remote chat model initialization during Neurodesk Local activation.");
        }
        const msg = getChatBlockMessage("Blocked stale remote chat model initialization", {
          ignoreStartupProbeLock: true,
        });
        if (msg) {
          throw new Error(msg);
        }
      }
      const created = origCreateChat(id, options);
      return id === BROWSER_LOCAL_PROVIDER_ID
        ? created
        : wrapRemoteModelDispatch(created, assertRemoteChatAllowed, chatGuardOpts);
    };
  }

  const guardMgrFn = (mgr: LocalChatManagerLike) =>
    guardLiveChatManager(mgr, assertRemoteChatAllowed, chatGuardOpts);
  if (settingsModel) {
    MODEL_CHAT_GUARDS.set(settingsModel, guardMgrFn);
  }
  // Wrap any already-constructed (or still-initializing) chat managers created before guard install.
  for (const mgr of runtime?.getLiveManagers?.() ?? []) {
    guardMgrFn(mgr);
  }

  // Observe settings durability from startup so even fresh sessions that never clicked Activate
  // detect paused/failed remote routing switches immediately.
  registerModelRuntime(settingsModel, runtime);
  installPluginSettingsDurabilityObserver(settingsModel);

  return true;
}

interface PluginDataSnapshot {
  composite?: Record<string, unknown>;
  user?: Record<string, unknown>;
}

interface ObservableRawSettings {
  id?: string;
  composite?: Record<string, unknown>;
  schema?: Record<string, unknown>;
  plugin?: { id?: string; raw?: string; data?: PluginDataSnapshot; schema?: Record<string, unknown> } | null;
  registry?: {
    load?: (pluginId: string, forceTransform?: boolean) => Promise<unknown>;
    reload?: (pluginId: string) => Promise<unknown>;
    set?: (pluginId: string, key: string, value: unknown) => Promise<void>;
    remove?: (pluginId: string, key: string) => Promise<void>;
    upload?: (pluginId: string, raw: string) => Promise<void>;
    _load?: (data: { id?: string; raw?: string; data?: PluginDataSnapshot; schema?: Record<string, unknown> }) => Promise<void>;
    _validate?: (plugin: unknown) => Promise<void>;
    _validateData?: (plugin: { id?: string; raw?: string }) => void;
    _transform?: (phase: string, plugin: unknown) => Promise<unknown>;
    connector?: {
      fetch?: (pluginId: string) => Promise<unknown>;
      save?: (pluginId: string, raw: string) => Promise<void>;
    };
    validator?: { validateData?: (plugin: Record<string, unknown>, populate?: boolean) => unknown[] | null };
    plugins?: Record<string, { raw?: string; data?: PluginDataSnapshot; schema?: Record<string, unknown> }>;
    _saveQueue?: Map<string, Promise<unknown>>;
    pluginChanged?: { connect?: (slot: (sender: unknown, pluginId: string) => void) => boolean };
  } | null;
  set?: (key: string, value: unknown) => Promise<void>;
  remove?: (key: string) => Promise<void>;
}

interface ObservedSettingsWrites {
  readonly hasObservableSet: boolean;
  readonly saveFailures: ReadonlyArray<{ key: string; message: string }>;
  quiesceAndCheckpoint: () => Promise<void>;
  drainQueuedWrites: () => Promise<void>;
  hasPendingWrites: () => boolean;
  isSyncedWithDurable: () => boolean;
  setBlockNonLocalDefaultForPrefix: (prefix: string | undefined) => void;
  rollback: () => Promise<void>;
  finish: () => void;
}

interface ObservedWriteSession {
  readonly dependentKeys: ReadonlySet<string>;
  readonly saveFailures: Array<{ key: string; message: string }>;
  blockNonLocalDefaultForPrefix?: string;
}

type FieldPatch =
  | { readonly kind: "set"; readonly value: unknown }
  | { readonly kind: "delete" }
  | { readonly kind: "merge"; readonly nested: Map<string, FieldPatch> };

interface ProviderDelta {
  readonly added: LocalModelProviderConfigLike[];
  readonly removedIds: Set<string>;
  readonly modifiedFields: Map<string, Map<string, FieldPatch>>;
  readonly reorderedIds?: string[];
}

interface ModelDuplicateRepairChain {
  readonly sourceArrayRef: unknown;
  readonly hadVerifiedDurable: boolean;
  readonly durableEpoch: number;
  readonly baseSnapshot: LocalModelProviderConfigLike[];
  rootSucceeded: boolean;
}

type PendingDirectOp =
  | {
      readonly kind: "direct-providers";
      readonly submittedProviders: LocalModelProviderConfigLike[];
      effectiveBaselineProviders?: LocalModelProviderConfigLike[];
      executedAgainstDuplicate: boolean;
      status: "pending" | "succeeded" | "failed";
    }
  | {
      readonly kind: "upload" | "remove-providers";
      status: "pending" | "succeeded" | "failed";
    };

interface PluginSettingsController {
  readonly hasObservableSet: boolean;
  readonly activeSessions: Set<ObservedWriteSession>;
  readonly pendingWrites: number;
  readonly pendingRoutingWrites: number;
  defaultProviderWriteSeq: number;
  completerProviderWriteSeq: number;
  readonly unmanagedPendingSaves: Set<Promise<unknown>>;
  readonly knownLocalProviderIds: Set<string>;
  readonly registeredRuntimes: Set<LocalAiActivationRuntime>;
  readonly pendingDefaultSwitches: Array<{
    readonly targetId: string;
    readonly preExistingManagers: WeakSet<object>;
    readonly ownerWriteId?: number;
  }>;
  readonly revertedInheritedManagerOverrides: WeakMap<object, string>;
  readonly syncedWithDurable: boolean;
  readonly durabilityUncertain: boolean;
  readonly hasVerifiedDurableSnapshot: boolean;
  readonly dirtyAfterFailure: boolean;
  readonly rawContaminated: boolean;
  readonly uncertainLocalChatLock: boolean;
  readonly uncertainLocalCompletionLock: boolean;
  readonly startupProbePending: boolean;
  readonly startupProbePromise: Promise<void> | undefined;
  latestSettingsModel: LocalModelSettingsModelLike;
  latestRawSettings: ObservableRawSettings | null | undefined;
  readonly lastDurableProviders: LocalModelProviderConfigLike[];
  readonly unverifiedBaselineProviders: LocalModelProviderConfigLike[];
  readonly unverifiedBaselineDefaultProvider: string | undefined;
  readonly unverifiedBaselineCompleterProvider: string | undefined;
  readonly unverifiedBaselineUseSameForCompleter: boolean | undefined;
  readonly lastDurableDefaultProvider: string | undefined;
  readonly lastDurableCompleterProvider: string | undefined;
  readonly lastDurableUseSameForCompleter: boolean | undefined;
  syncFromImmutablePluginData: (model: LocalModelSettingsModelLike, force?: boolean) => boolean;
  enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
  hasPendingWrites: () => boolean;
  hasPendingRegistrySave: () => boolean;
  watchUnmanagedPendingSave: () => void;
  quiesceAndCheckpoint: (settingsModel: LocalModelSettingsModelLike) => Promise<void>;
  drainQueuedWrites: () => Promise<void>;
  rollback: (settingsModel: LocalModelSettingsModelLike) => Promise<void>;
}

const ROUTING_SETTINGS_KEYS = new Set([
  "providers",
  "defaultProvider",
  "activeCompleterProvider",
  "useSameProviderForChatAndCompleter",
  "__upload__",
]);

const REGISTRY_CONTROLLERS = new WeakMap<object, Map<string, PluginSettingsController>>();
const RAW_SETTINGS_CONTROLLERS = new WeakMap<object, PluginSettingsController>();
const OBSERVED_SETTINGS_MODELS = new WeakSet<object>();
const WATCHED_SAVE_QUEUE_PROMISES = new WeakSet<Promise<unknown>>();
const WRAPPED_REMOVE_PROVIDER_MODELS = new WeakSet<object>();

function cloneJsonValue<T>(v: T): T {
  try {
    return structuredClone(v);
  } catch {
    return v;
  }
}

function cloneProviderEntry(p: LocalModelProviderConfigLike): LocalModelProviderConfigLike {
  try {
    return structuredClone(p);
  } catch {
    return { ...p };
  }
}

function stableJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function applyJsonSchemaDefaults(value: unknown, schema: Record<string, unknown> | undefined): unknown {
  if (!schema || typeof schema !== "object") return value;
  if (Array.isArray(value)) {
    const itemSchema = schema.items;
    if (itemSchema && typeof itemSchema === "object" && !Array.isArray(itemSchema)) {
      return value.map((item) => applyJsonSchemaDefaults(item, itemSchema as Record<string, unknown>));
    }
    return value;
  }
  if (isPlainRecord(value)) {
    const props = schema.properties;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      const out: Record<string, unknown> = { ...value };
      for (const [k, propSchema] of Object.entries(props as Record<string, unknown>)) {
        if (!propSchema || typeof propSchema !== "object") continue;
        const ps = propSchema as Record<string, unknown>;
        if (out[k] === undefined) {
          if ("default" in ps && ps.default !== undefined) {
            out[k] = cloneJsonValue(ps.default);
          }
        } else {
          out[k] = applyJsonSchemaDefaults(out[k], ps);
        }
      }
      return out;
    }
  }
  return value;
}

function getInstalledPluginSettingsController(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
): PluginSettingsController | undefined {
  if (!settingsModel) return undefined;
  const rawSettings = settingsModel._settings as ObservableRawSettings | null | undefined;
  const pluginId = rawSettings?.id ?? rawSettings?.plugin?.id;
  const registry = rawSettings?.registry ?? null;
  if (pluginId && registry) {
    const found = REGISTRY_CONTROLLERS.get(registry)?.get(pluginId);
    if (found) return found;
  }
  if (rawSettings) {
    return RAW_SETTINGS_CONTROLLERS.get(rawSettings);
  }
  return undefined;
}

export function isKnownLocalProviderId(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  id: string | undefined,
): boolean {
  return Boolean(id && settingsModel && getInstalledPluginSettingsController(settingsModel)?.knownLocalProviderIds.has(id));
}

function computeObjectPatch(
  prevObj: Record<string, unknown>,
  nextObj: Record<string, unknown>,
  skipKeys?: ReadonlySet<string>,
): Map<string, FieldPatch> {
  const keys = new Set([...Object.keys(prevObj), ...Object.keys(nextObj)]);
  const patches = new Map<string, FieldPatch>();
  for (const k of keys) {
    if (skipKeys?.has(k)) continue;
    const prevVal = prevObj[k];
    const nextVal = nextObj[k];
    const prevPresent = prevVal !== undefined;
    const nextPresent = nextVal !== undefined;
    if (prevPresent && nextPresent && isPlainRecord(prevVal) && isPlainRecord(nextVal)) {
      const nested = computeObjectPatch(prevVal, nextVal);
      if (nested.size > 0) {
        patches.set(k, { kind: "merge", nested });
      }
    } else if (!prevPresent && nextPresent && isPlainRecord(nextVal)) {
      // Adding a new nested plain object (including `{}`) emits a merge patch so a
      // concurrent upload introducing sibling keys (e.g. `{ A: "rotated", B: "keep" }`) is preserved.
      patches.set(k, { kind: "merge", nested: plainObjectToFieldPatchMap(nextVal) });
    } else if (prevPresent !== nextPresent || (nextPresent && !stableJsonEqual(prevVal, nextVal))) {
      patches.set(
        k,
        nextPresent ? { kind: "set", value: cloneJsonValue(nextVal) } : { kind: "delete" },
      );
    }
  }
  return patches;
}

function applyObjectPatch(
  target: Record<string, unknown>,
  patches: ReadonlyMap<string, FieldPatch>,
): void {
  for (const [k, patch] of patches.entries()) {
    if (patch.kind === "delete") {
      delete target[k];
    } else if (patch.kind === "set") {
      target[k] = cloneJsonValue(patch.value);
    } else {
      const existing = target[k];
      const nestedTarget = isPlainRecord(existing) ? existing : {};
      target[k] = nestedTarget;
      applyObjectPatch(nestedTarget, patch.nested);
    }
  }
}

const SKIP_PROVIDER_ID_KEY = new Set(["id"]);

function computeProviderDelta(
  prev: ReadonlyArray<LocalModelProviderConfigLike>,
  next: ReadonlyArray<LocalModelProviderConfigLike>,
): ProviderDelta {
  const prevById = new Map<string, LocalModelProviderConfigLike>();
  const prevIds: string[] = [];
  for (const p of prev) {
    if (p && typeof p.id === "string") {
      prevById.set(p.id, p);
      prevIds.push(p.id);
    }
  }
  const nextById = new Map<string, LocalModelProviderConfigLike>();
  const nextIds: string[] = [];
  const added: LocalModelProviderConfigLike[] = [];
  const addedIds: string[] = [];
  const modifiedFields = new Map<string, Map<string, FieldPatch>>();

  for (const nextEntry of next) {
    const id = nextEntry && typeof nextEntry.id === "string" ? nextEntry.id : undefined;
    if (id === undefined) {
      added.push(cloneProviderEntry(nextEntry));
      continue;
    }
    nextById.set(id, nextEntry);
    nextIds.push(id);
    const prevEntry = prevById.get(id);
    if (!prevEntry) {
      added.push(cloneProviderEntry(nextEntry));
      addedIds.push(id);
      continue;
    }
    const patches = computeObjectPatch(
      prevEntry as Record<string, unknown>,
      nextEntry as Record<string, unknown>,
      SKIP_PROVIDER_ID_KEY,
    );
    if (patches.size > 0) {
      modifiedFields.set(id, patches);
    }
  }

  const removedIds = new Set<string>();
  for (const id of prevById.keys()) {
    if (!nextById.has(id)) {
      removedIds.add(id);
    }
  }

  const prevCommonIds = prevIds.filter((id) => nextById.has(id));
  const expectedDefaultOrder = [...prevCommonIds, ...addedIds];
  const orderChanged =
    nextIds.length === expectedDefaultOrder.length &&
    nextIds.some((id, idx) => id !== expectedDefaultOrder[idx]);

  return {
    added,
    removedIds,
    modifiedFields,
    reorderedIds: orderChanged ? nextIds : undefined,
  };
}

function applyProviderDelta(
  base: ReadonlyArray<LocalModelProviderConfigLike>,
  delta: ProviderDelta,
): LocalModelProviderConfigLike[] {
  const out = base
    .filter((p) => !(p && typeof p.id === "string" && delta.removedIds.has(p.id)))
    .map(cloneProviderEntry);

  for (const [id, patches] of delta.modifiedFields.entries()) {
    const target = out.find((p) => p?.id === id);
    if (!target) continue;
    applyObjectPatch(target as Record<string, unknown>, patches);
  }

  for (const entry of delta.added) {
    const cloned = cloneProviderEntry(entry);
    if (cloned && typeof cloned.id === "string" && out.some((p) => p?.id === cloned.id)) {
      throw new Error(`Refused to persist duplicate Jupyternaut provider ID "${cloned.id}".`);
    }
    out.push(cloned);
  }

  if (delta.reorderedIds && delta.reorderedIds.length > 0) {
    const byId = new Map<string, LocalModelProviderConfigLike>();
    const extras: LocalModelProviderConfigLike[] = [];
    for (const p of out) {
      if (p && typeof p.id === "string" && !byId.has(p.id)) {
        byId.set(p.id, p);
      } else {
        extras.push(p);
      }
    }
    const reordered: LocalModelProviderConfigLike[] = [];
    for (const id of delta.reorderedIds) {
      const match = byId.get(id);
      if (match) {
        reordered.push(match);
        byId.delete(id);
      }
    }
    for (const remaining of byId.values()) {
      reordered.push(remaining);
    }
    for (const extra of extras) {
      reordered.push(extra);
    }
    return reordered;
  }

  return out;
}

function cloneFieldPatchMap(
  patches: ReadonlyMap<string, FieldPatch>,
): Map<string, FieldPatch> {
  const out = new Map<string, FieldPatch>();
  for (const [k, v] of patches.entries()) {
    out.set(
      k,
      v.kind === "merge"
        ? { kind: "merge", nested: cloneFieldPatchMap(v.nested) }
        : v.kind === "set"
          ? { kind: "set", value: cloneJsonValue(v.value) }
          : { kind: "delete" },
    );
  }
  return out;
}

function stripFailedPlainObject(
  targetObj: Record<string, unknown>,
  failedObj: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(targetObj)) {
    if (!(k in failedObj)) {
      out[k] = cloneJsonValue(val);
      continue;
    }
    const failedVal = failedObj[k];
    if (stableJsonEqual(val, failedVal)) {
      continue;
    }
    if (isPlainRecord(val) && isPlainRecord(failedVal)) {
      const nested = stripFailedPlainObject(val, failedVal);
      if (Object.keys(nested).length > 0) {
        out[k] = nested;
      }
      continue;
    }
    out[k] = cloneJsonValue(val);
  }
  return out;
}

function plainObjectToFieldPatchMap(
  obj: Record<string, unknown>,
): Map<string, FieldPatch> {
  const out = new Map<string, FieldPatch>();
  for (const [k, val] of Object.entries(obj)) {
    if (isPlainRecord(val)) {
      out.set(k, { kind: "merge", nested: plainObjectToFieldPatchMap(val) });
    } else {
      out.set(k, { kind: "set", value: cloneJsonValue(val) });
    }
  }
  return out;
}

function stripFailedPatchMapFromPlainObject(
  targetObj: Record<string, unknown>,
  failedMap: ReadonlyMap<string, FieldPatch>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(targetObj)) {
    const failedPatch = failedMap.get(k);
    if (!failedPatch) {
      out[k] = cloneJsonValue(val);
      continue;
    }
    if (failedPatch.kind === "set" && stableJsonEqual(val, failedPatch.value)) {
      continue;
    }
    if (failedPatch.kind === "set" && isPlainRecord(val) && isPlainRecord(failedPatch.value)) {
      const nested = stripFailedPlainObject(val, failedPatch.value);
      if (Object.keys(nested).length > 0) {
        out[k] = nested;
      }
      continue;
    }
    if (failedPatch.kind === "merge" && isPlainRecord(val)) {
      const nested = stripFailedPatchMapFromPlainObject(val, failedPatch.nested);
      if (Object.keys(nested).length > 0) {
        out[k] = nested;
      }
      continue;
    }
    out[k] = cloneJsonValue(val);
  }
  return out;
}

function stripFailedObjectPatch(
  target: Map<string, FieldPatch>,
  failed: ReadonlyMap<string, FieldPatch>,
): void {
  for (const [k, patch] of [...target.entries()]) {
    const failedPatch = failed.get(k);
    if (!failedPatch) continue;
    if (patch.kind === "delete" && failedPatch.kind === "delete") {
      target.delete(k);
    } else if (patch.kind === "set" && failedPatch.kind === "set") {
      if (stableJsonEqual(patch.value, failedPatch.value)) {
        target.delete(k);
      } else if (isPlainRecord(patch.value) && isPlainRecord(failedPatch.value)) {
        const stripped = stripFailedPlainObject(patch.value, failedPatch.value);
        if (Object.keys(stripped).length === 0) {
          target.delete(k);
        } else {
          target.set(k, { kind: "merge", nested: plainObjectToFieldPatchMap(stripped) });
        }
      }
    } else if (patch.kind === "merge" && failedPatch.kind === "merge") {
      stripFailedObjectPatch(patch.nested, failedPatch.nested);
      if (patch.nested.size === 0) {
        target.delete(k);
      }
    } else if (
      patch.kind === "merge" &&
      failedPatch.kind === "set" &&
      isPlainRecord(failedPatch.value)
    ) {
      stripFailedObjectPatch(patch.nested, plainObjectToFieldPatchMap(failedPatch.value));
      if (patch.nested.size === 0) {
        target.delete(k);
      }
    } else if (
      patch.kind === "set" &&
      isPlainRecord(patch.value) &&
      failedPatch.kind === "merge"
    ) {
      const stripped = stripFailedPatchMapFromPlainObject(patch.value, failedPatch.nested);
      if (Object.keys(stripped).length === 0) {
        target.delete(k);
      } else {
        target.set(k, { kind: "merge", nested: plainObjectToFieldPatchMap(stripped) });
      }
    }
  }
}

function stripPredecessorProviderDelta(
  delta: ProviderDelta,
  predDelta: ProviderDelta,
  mode: "failed" | "superseded",
): ProviderDelta {
  const predAddedById = new Map<string, LocalModelProviderConfigLike>();
  for (const entry of predDelta.added) {
    if (entry && typeof entry.id === "string") {
      predAddedById.set(entry.id, entry);
    }
  }
  const modifiedFields = new Map<string, Map<string, FieldPatch>>();
  for (const [id, patchMap] of delta.modifiedFields.entries()) {
    const nextMap = cloneFieldPatchMap(patchMap);
    const predMap = predDelta.modifiedFields.get(id);
    if (predMap) {
      stripFailedObjectPatch(nextMap, predMap);
    }
    if (nextMap.size > 0) {
      modifiedFields.set(id, nextMap);
    }
  }

  const added: LocalModelProviderConfigLike[] = [];
  for (const entry of delta.added) {
    if (entry && typeof entry.id === "string" && predAddedById.has(entry.id)) {
      const predEntry = predAddedById.get(entry.id)!;
      if (mode === "failed") {
        if (stableJsonEqual(entry, predEntry)) {
          // Pure unchanged carry-forward of a failed addition: drop it so unrelated edits succeed.
          continue;
        }
        throw new Error(
          `Aborted Jupyternaut provider addition for "${entry.id}" after an earlier concurrent addition with the same ID failed.`,
        );
      }
      // Succeeded pre-upload addition superseded by a later upload: convert any post-addition
      // differences into a field patch so renames preserve the upload's rotated credentials.
      const patch = computeObjectPatch(
        predEntry as Record<string, unknown>,
        entry as Record<string, unknown>,
        SKIP_PROVIDER_ID_KEY,
      );
      if (patch.size > 0) {
        const existing = modifiedFields.get(entry.id);
        if (existing) {
          for (const [k, v] of patch.entries()) existing.set(k, v);
        } else {
          modifiedFields.set(entry.id, patch);
        }
      }
      continue;
    }
    if (predDelta.added.some((f) => stableJsonEqual(entry, f))) {
      continue;
    }
    added.push(entry);
  }
  const removedIds = new Set<string>();
  for (const id of delta.removedIds) {
    if (!predDelta.removedIds.has(id)) {
      removedIds.add(id);
    }
  }
  const reorderedIds =
    delta.reorderedIds &&
    predDelta.reorderedIds &&
    stableJsonEqual(delta.reorderedIds, predDelta.reorderedIds)
      ? undefined
      : delta.reorderedIds;
  return { added, removedIds, modifiedFields, reorderedIds };
}

function restoreProvidersInPlace(
  arr: LocalModelProviderConfigLike[],
  durable: ReadonlyArray<LocalModelProviderConfigLike>,
): void {
  const existingCounts = new Map<string, number>();
  const existingById = new Map<string, LocalModelProviderConfigLike>();
  for (const item of arr) {
    if (item && typeof item.id === "string") {
      existingCounts.set(item.id, (existingCounts.get(item.id) ?? 0) + 1);
      existingById.set(item.id, item);
    }
  }
  const durableCounts = new Map<string, number>();
  for (const entry of durable) {
    if (entry && typeof entry.id === "string") {
      durableCounts.set(entry.id, (durableCounts.get(entry.id) ?? 0) + 1);
    }
  }
  const rebuilt = durable.map((entry) => {
    const cloned = cloneProviderEntry(entry);
    const id = typeof entry?.id === "string" ? entry.id : undefined;
    // Only reuse an existing object in-place when its ID is strictly unique in both arrays;
    // duplicate IDs must restore as independent clones so they never alias each other.
    const existing =
      id !== undefined && existingCounts.get(id) === 1 && durableCounts.get(id) === 1
        ? existingById.get(id)
        : undefined;
    if (existing) {
      for (const k of Object.keys(existing)) {
        if (!(k in cloned)) delete existing[k];
      }
      Object.assign(existing, cloned);
      return existing;
    }
    return cloned;
  });
  arr.splice(0, arr.length, ...rebuilt);
}

function guardRemoveProviderOnModel(settingsModel: LocalModelSettingsModelLike): void {
  const m = settingsModel as {
    _config?: {
      providers?: LocalModelProviderConfigLike[];
      defaultProvider?: string;
      activeCompleterProvider?: string | undefined;
    };
    _settings?: ObservableRawSettings | null;
    _loadFromSettings?: () => void;
    removeProvider?: (id: string) => Promise<void>;
  };
  if (WRAPPED_REMOVE_PROVIDER_MODELS.has(settingsModel)) {
    return;
  }
  WRAPPED_REMOVE_PROVIDER_MODELS.add(settingsModel);
  if (typeof m._loadFromSettings === "function") {
    const origLoadFromSettings = m._loadFromSettings.bind(settingsModel);
    m._loadFromSettings = () => {
      origLoadFromSettings();
      const comp = m._settings?.composite;
      const cfg = m._config;
      if (
        comp &&
        cfg &&
        !(typeof comp[K_COMPLETER] === "string" && comp[K_COMPLETER].length > 0) &&
        typeof cfg[K_COMPLETER] === "string" &&
        cfg[K_COMPLETER].length > 0
      ) {
        cfg[K_COMPLETER] = undefined;
      }
    };
  }
  if (typeof m.removeProvider !== "function") {
    return;
  }
  const origRemoveProvider = m.removeProvider.bind(settingsModel);
  m.removeProvider = async (id: string): Promise<void> => {
    const cfgAtStart = m._config;
    const rs = m._settings;
    if (!cfgAtStart || !Array.isArray(cfgAtStart.providers) || !rs || typeof rs.set !== "function") {
      return origRemoveProvider(id);
    }
    const index = cfgAtStart.providers.findIndex((p) => p?.id === id);
    if (index === -1) return;
    const controller = getInstalledPluginSettingsController(settingsModel);
    if (cfgAtStart.providers[index]?.provider === BROWSER_LOCAL_PROVIDER_ID) {
      controller?.knownLocalProviderIds.add(id);
    }
    const defaultSeqAtStart = controller?.defaultProviderWriteSeq ?? 0;
    const completerSeqAtStart = controller?.completerProviderWriteSeq ?? 0;
    cfgAtStart.providers.splice(index, 1);
    try {
      await rs.set("providers", cfgAtStart.providers);
    } catch {
      // Providers write was rejected (e.g. stale duplicate repair or storage failure):
      // abort ONLY this removal's dependent routing follow-ups while leaving independent
      // user-initiated routing writes untouched.
      return;
    }
    // Re-read live `_config` after every `await` because upstream `_loadFromSettings()`
    // replaces `this._config = { ...this._config, ...composite }` on every settings change.
    // Skip dependent fallback writes whenever an independent routing write was issued after
    // `removeProvider` started (so e.g. `removeProvider(local1)` + `setActiveProvider(local2)`
    // never overwrites `local2` with `remote` after the `providers` reload resets `_config`).
    const liveAfterProviders = m._config ?? cfgAtStart;
    const liveProviders = Array.isArray(liveAfterProviders.providers)
      ? liveAfterProviders.providers
      : [];
    const defaultUnchangedSinceStart =
      !controller || controller.defaultProviderWriteSeq === defaultSeqAtStart;
    if (
      defaultUnchangedSinceStart &&
      liveAfterProviders[K_DEFAULT] === id &&
      !liveProviders.some((p) => p?.id === id)
    ) {
      liveAfterProviders[K_DEFAULT] =
        liveProviders.length > 0 ? (liveProviders[0].id ?? "") : "";
      try {
        await rs.set("defaultProvider", liveAfterProviders[K_DEFAULT]);
      } catch {}
    }
    const liveAfterDefault = m._config ?? liveAfterProviders;
    const liveProvidersAfterDefault = Array.isArray(liveAfterDefault.providers)
      ? liveAfterDefault.providers
      : [];
    const completerUnchangedSinceStart =
      !controller || controller.completerProviderWriteSeq === completerSeqAtStart;
    if (
      completerUnchangedSinceStart &&
      liveAfterDefault[K_COMPLETER] === id &&
      !liveProvidersAfterDefault.some((p) => p?.id === id)
    ) {
      liveAfterDefault[K_COMPLETER] = undefined;
      try {
        if (typeof rs.remove === "function") {
          await rs.remove("activeCompleterProvider");
        } else {
          await rs.set("activeCompleterProvider", undefined);
        }
      } catch {}
    }
  };
}

/**
 * Installs a single idempotent, persistent FIFO write controller per `(SettingRegistry, pluginId)`
 * (or per lightweight mock `_settings` object):
 * - Never double-wraps `registry.set` (eliminating nested-observer deadlocks on concurrent calls).
 * - Serializes `set`, `remove`, `upload`, and `reload` for the target plugin BEFORE `SettingRegistry`
 *   captures its `plugins[id].raw` snapshot, reverting `raw` synchronously on failure and rebasing
 *   concurrent provider edits onto durable state so rejected mutations never resurrect.
 * - Quiesces pre-existing `registry._saveQueue` writes AND writes accepted during checkpoint reload,
 *   aborting if recovery from a known failed write fails, and drains all accepted writes synchronously
 *   before final zero-egress verification and barrier release.
 */
function ensurePluginSettingsController(
  settingsModel: LocalModelSettingsModelLike,
): PluginSettingsController {
  guardRemoveProviderOnModel(settingsModel);
  const rawSettings = settingsModel._settings as ObservableRawSettings | null | undefined;
  const pluginId = rawSettings?.id ?? rawSettings?.plugin?.id;
  const registry = rawSettings?.registry ?? null;
  const wrapRegistry = Boolean(pluginId && registry && typeof registry.set === "function");
  const canReload = Boolean(pluginId && registry && typeof registry.reload === "function");
  const wrapRaw = !wrapRegistry && Boolean(rawSettings && typeof rawSettings.set === "function");

  const syncModelRuntimesInto = (ctrl: PluginSettingsController): void => {
    const rts = MODEL_RUNTIMES.get(settingsModel);
    if (rts) {
      for (const rt of rts) ctrl.registeredRuntimes.add(rt);
    }
  };

  if (wrapRegistry && registry && pluginId) {
    let byPlugin = REGISTRY_CONTROLLERS.get(registry);
    if (!byPlugin) {
      byPlugin = new Map<string, PluginSettingsController>();
      REGISTRY_CONTROLLERS.set(registry, byPlugin);
    }
    const existing = byPlugin.get(pluginId);
    if (existing) {
      existing.latestSettingsModel = settingsModel;
      existing.latestRawSettings = rawSettings;
      syncModelRuntimesInto(existing);
      return existing;
    }
  } else if (wrapRaw && rawSettings) {
    const existing = RAW_SETTINGS_CONTROLLERS.get(rawSettings);
    if (existing) {
      existing.latestSettingsModel = settingsModel;
      existing.latestRawSettings = rawSettings;
      syncModelRuntimesInto(existing);
      return existing;
    }
  }

  const readPluginData = (
    rs: ObservableRawSettings | null | undefined,
  ): PluginDataSnapshot | undefined => {
    if (rs?.plugin?.data && typeof rs.plugin.data === "object") return rs.plugin.data;
    if (pluginId && registry?.plugins?.[pluginId]?.data && typeof registry.plugins[pluginId].data === "object") {
      return registry.plugins[pluginId].data;
    }
    return undefined;
  };

  const readProvidersSchema = (
    rs: ObservableRawSettings | null | undefined,
  ): Record<string, unknown> | undefined => {
    const rootSchema =
      rs?.schema ??
      rs?.plugin?.schema ??
      (pluginId ? registry?.plugins?.[pluginId]?.schema : undefined);
    const props = rootSchema?.properties;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      const ps = (props as Record<string, unknown>).providers;
      if (ps && typeof ps === "object" && !Array.isArray(ps)) {
        return ps as Record<string, unknown>;
      }
    }
    return undefined;
  };

  const composeProvidersWithSchemaDefaults = (
    providers: ReadonlyArray<LocalModelProviderConfigLike>,
    rs: ObservableRawSettings | null | undefined,
  ): LocalModelProviderConfigLike[] => {
    const cloned = providers.map(cloneProviderEntry);
    const providersSchema = readProvidersSchema(rs);
    if (!providersSchema) return cloned;
    const composed = applyJsonSchemaDefaults(cloned, providersSchema);
    return Array.isArray(composed) ? (composed as LocalModelProviderConfigLike[]) : cloned;
  };

  const initialMemoryProviders = getSettingsProviders(settingsModel).map(cloneProviderEntry);
  const initialPluginData = canReload ? readPluginData(rawSettings) : undefined;
  const initialRawMismatch = hasRawRoutingMismatch(rawSettings);
  const initialKnownLocalIds = new Set<string>();
  const recordKnownLocalIds = (
    list: ReadonlyArray<LocalModelProviderConfigLike> | undefined,
  ): void => {
    if (!Array.isArray(list)) return;
    for (const p of list) {
      if (p && typeof p.id === "string" && p.provider === BROWSER_LOCAL_PROVIDER_ID) {
        initialKnownLocalIds.add(p.id);
      }
    }
  };
  recordKnownLocalIds(initialMemoryProviders);
  if (Array.isArray(initialPluginData?.user?.providers)) {
    recordKnownLocalIds(
      initialPluginData.user.providers as ReadonlyArray<LocalModelProviderConfigLike>,
    );
  }
  if (Array.isArray(rawSettings?.composite?.providers)) {
    recordKnownLocalIds(
      rawSettings.composite.providers as ReadonlyArray<LocalModelProviderConfigLike>,
    );
  }
  const origReload =
    canReload && registry && typeof registry.reload === "function"
      ? registry.reload.bind(registry)
      : undefined;
  let activeManagedLoadDepth = 0;
  let activeManagedSaveDepth = 0;
  let managedSaveConsumed = false;
  let managedWriteStartExtEpoch = 0;
  let hasWrappedValidateData = false;
  let nextSaveIsManagedToken = false;
  let externalSaveActivityEpoch = 0;
  let activeExternalSaveDepth = 0;
  const activeExternalSaves = new Set<Promise<unknown>>();
  const MAX_RECOVERY_FEEDBACK_CHAIN = 4;
  const RECOVERY_BACKOFF_MS = [0, 0, 0, 0, 60, 300, 1500, 5000] as const;
  const RECOVERY_BACKOFF_QUIET_MS = 500;
  const nowMs = (): number =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  let externalSaveRecoveryScheduled = false;
  let pendingExternalSaveRecovery = false;
  let lastAttemptedRecoveryExtEpoch = -1;
  let syncFeedbackEmits = 0;
  let recoveryBackoffLevel = 0;
  let lastRecoveryEmitAt = 0;
  let lastExternalSaveStartAt = 0;
  let recoveryBackoffTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveryBackoffWake: (() => void) | undefined;
  let inRecoveryReloadDepth = 0;
  let inSyncPluginChangedEmitDepth = 0;
  let recoveryAwaitNotification = false;
  let pendingUnwrappedReloadExtEpoch: number | undefined;
  let pendingUnownedSwitchCleanupExtEpoch: number | undefined;
  let unownedSwitchCleanupTimer: ReturnType<typeof setTimeout> | undefined;
  let nextWriteId = 0;
  const pendingWriteIds = new Set<number>();
  let lastManagedReloadExtEpoch = 0;
  let lastManagedReloadSaveEpoch = 0;
  let lastManagedAttemptExtEpoch = -1;
  let activeManagedRunToken = 0;
  let activeManagedCommittedToken = 0;
  let nextManagedRunToken = 0;
  let currentManagedAttemptMaxSeq = 0;
  let drainingUnmanagedSaves = false;
  let storageSaveCommitEpoch = 0;
  let storageFetchSeq = 0;
  let lastCommittedFetchSeq = 0;
  let lastStorageLoadSeq = 0;
  let latestProbeFetchSeq = 0;
  let latestManagedLoadFetchSeq = 0;
  let lastFailedReloadSeq = 0;
  let lastCleanVerificationSeq = 0;
  let lastManagedReloadAttemptSeq = 0;
  let startupProbeFetchSeq = 0;
  let managedLoadSuperseded = false;
  let storagePluginReplaceEpoch = 0;
  let unmanagedSettlementEpoch = 0;
  let startedManagedOpEpoch = 0;
  let unmanagedSawRoutingSave = false;
  let lastVerifiedStorageData: PluginDataSnapshot | undefined;
  let lastVerifiedStorageRaw: string | undefined;
  let origConnectorFetchBound: ((targetPlugin: string) => Promise<unknown>) | undefined;
  const verifiedStoragePluginData = new WeakMap<PluginDataSnapshot, number>();
  const forceTransformResultData = new WeakSet<PluginDataSnapshot>();
  const forceTransformProvidersBaseline = new WeakMap<object, LocalModelProviderConfigLike[]>();
  let hasWrappedInternalLoad = false;
  let hasConnectedPluginChanged = false;
  const runManagedReload = async (targetPluginId: string): Promise<unknown> => {
    if (!origReload) return undefined;
    activeManagedLoadDepth += 1;
    let attemptFetchSeq = 0;
    let reloadFailed = false;
    lastManagedReloadAttemptSeq = 0;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        managedLoadSuperseded = false;
        recoveryAwaitNotification = false;
        const attemptSaveCommitEpoch = storageSaveCommitEpoch;
        const attemptExtEpoch = externalSaveActivityEpoch;
        lastManagedAttemptExtEpoch = attemptExtEpoch;
        attemptFetchSeq = ++storageFetchSeq;
        currentManagedAttemptMaxSeq = attemptFetchSeq;
        lastManagedReloadAttemptSeq = attemptFetchSeq;
        latestManagedLoadFetchSeq = Math.max(latestManagedLoadFetchSeq, attemptFetchSeq);
        const runToken = ++nextManagedRunToken;
        activeManagedRunToken = runToken;
        let res: unknown;
        try {
          res = await origReload(targetPluginId);
        } finally {
          attemptFetchSeq = Math.max(attemptFetchSeq, currentManagedAttemptMaxSeq);
          lastManagedReloadAttemptSeq = attemptFetchSeq;
          if (activeManagedRunToken === runToken) {
            activeManagedRunToken = 0;
          }
        }
        // Retry with a fresh fetch if a newer verification probe or concurrent/pluginChanged
        // external save superseded this attempt so stale Remote can never overwrite durable Local.
        if (
          !managedLoadSuperseded &&
          storageSaveCommitEpoch === attemptSaveCommitEpoch &&
          externalSaveActivityEpoch === attemptExtEpoch &&
          activeExternalSaveDepth === 0 &&
          lastStorageLoadSeq >= latestProbeFetchSeq
        ) {
          lastManagedReloadExtEpoch = attemptExtEpoch;
          lastManagedReloadSaveEpoch = attemptSaveCommitEpoch;
          return res;
        }
        // Fail closed while the retry fetch is in flight so remote dispatch cannot slip through.
        setRoutingLocks(true);
        disposeIfPossible(res);
        const supersededByExternalSave =
          externalSaveActivityEpoch !== attemptExtEpoch || activeExternalSaveDepth > 0;
        if (
          inRecoveryReloadDepth > 0 &&
          (syncFeedbackEmits >= MAX_RECOVERY_FEEDBACK_CHAIN ||
            (supersededByExternalSave &&
              RECOVERY_BACKOFF_MS[Math.min(recoveryBackoffLevel, RECOVERY_BACKOFF_MS.length - 1)] > 0))
        ) {
          if (supersededByExternalSave && syncFeedbackEmits < MAX_RECOVERY_FEEDBACK_CHAIN) {
            pendingExternalSaveRecovery = true;
          }
          break;
        }
      }
      throw new Error(
        `Durable reload for ${targetPluginId} was repeatedly superseded by newer storage reads.`,
      );
    } catch (err) {
      reloadFailed = true;
      const failedSeq = Math.max(attemptFetchSeq, currentManagedAttemptMaxSeq);
      lastManagedReloadAttemptSeq = failedSeq;
      if (failedSeq > 0) {
        lastFailedReloadSeq = Math.max(lastFailedReloadSeq, failedSeq);
      }
      if (shouldMarkReloadFailureDirty(failedSeq)) {
        markFailureDirty(true);
        notifyDurabilityStatusIfChanged();
      }
      throw err;
    } finally {
      activeManagedLoadDepth = Math.max(0, activeManagedLoadDepth - 1);
      drainPendingExternalRecovery(reloadFailed);
    }
  };
  const canStartupProbe = Boolean(
    wrapRegistry &&
      canReload &&
      pluginId &&
      initialPluginData &&
      registry?.connector &&
      typeof registry.connector.fetch === "function",
  );
  const initialUncertain = initialRawMismatch || canStartupProbe;
  let writeEpoch = 0;
  let providersDurableEpoch = 0;
  let pendingModelProvidersWrites = 0;
  const pendingDirectOps: PendingDirectOp[] = [];
  let startupProbeResolve: (() => void) | undefined;
  let lastSeenPluginData: PluginDataSnapshot | undefined = initialPluginData;
  let lastSeenModelCompositeProviders: unknown = initialPluginData?.composite?.providers;
  let lastDurableRaw: string | undefined;
  let lastModelMemoryProviders: LocalModelProviderConfigLike[] = initialMemoryProviders;
  let modelDuplicateChain: ModelDuplicateRepairChain | undefined;
  const lastDurableModelsById = new Map<string, string | undefined>();
  const trackedObjectsById = new Map<string, Set<LocalModelProviderConfigLike>>();
  const activeSessions = new Set<ObservedWriteSession>();
  const registeredRuntimes = new Set<LocalAiActivationRuntime>();
  let queue: Promise<void> = Promise.resolve();
  let pendingWrites = 0;
  let pendingRoutingWrites = 0;
  let syncedWithDurable = !canReload && !initialRawMismatch;
  let durabilityUncertain = initialUncertain;
  let hasVerifiedDurableSnapshot = !canReload && !initialRawMismatch;
  let dirtyAfterFailure = initialRawMismatch;
  let rawContaminated = initialRawMismatch;
  let uncertainLocalChatLock = initialUncertain;
  let uncertainLocalCompletionLock = initialUncertain;
  let startupProbePending = false;
  let startupProbePromise: Promise<void> | undefined;
  let latestSettingsModel = settingsModel;
  let latestRawSettings = rawSettings;
  let lastDurableProviders: LocalModelProviderConfigLike[] = [];
  let unverifiedBaselineProviders: LocalModelProviderConfigLike[] = canReload
    ? initialMemoryProviders.map(cloneProviderEntry)
    : [];
  let unverifiedBaselineDefaultProvider: string | undefined = canReload
    ? (typeof initialPluginData?.user?.[K_DEFAULT] === "string"
        ? initialPluginData.user[K_DEFAULT]
        : settingsModel.config?.[K_DEFAULT])
    : undefined;
  let unverifiedBaselineCompleterProvider: string | undefined = canReload
    ? (typeof initialPluginData?.user?.[K_COMPLETER] === "string"
        ? initialPluginData.user[K_COMPLETER]
        : settingsModel.config?.[K_COMPLETER])
    : undefined;
  let unverifiedBaselineUseSameForCompleter: boolean | undefined = canReload
    ? (typeof initialPluginData?.user?.[K_USE_SAME] === "boolean"
        ? initialPluginData.user[K_USE_SAME]
        : settingsModel.config?.[K_USE_SAME])
    : undefined;
  let lastDurableDefaultProvider: string | undefined;
  let lastDurableCompleterProvider: string | undefined;
  let lastDurableUseSameForCompleter: boolean | undefined;
  const hasPendingRegistrySave = (): boolean => Boolean(pluginId && registry?._saveQueue?.get(pluginId));
  let watchUnmanagedPendingSave = (): void => {};
  const controller: PluginSettingsController = {
    hasObservableSet: wrapRegistry || wrapRaw,
    activeSessions,
    get pendingWrites() { return pendingWrites; },
    get pendingRoutingWrites() { return pendingRoutingWrites; },
    defaultProviderWriteSeq: 0,
    completerProviderWriteSeq: 0,
    unmanagedPendingSaves: new Set<Promise<unknown>>(),
    knownLocalProviderIds: initialKnownLocalIds,
    registeredRuntimes,
    pendingDefaultSwitches: [],
    revertedInheritedManagerOverrides: new WeakMap<object, string>(),
    get syncedWithDurable() { return syncedWithDurable; },
    get durabilityUncertain() { return durabilityUncertain; },
    get hasVerifiedDurableSnapshot() { return hasVerifiedDurableSnapshot; },
    get dirtyAfterFailure() { return dirtyAfterFailure; },
    get rawContaminated() { return rawContaminated; },
    get uncertainLocalChatLock() { return uncertainLocalChatLock; },
    get uncertainLocalCompletionLock() { return uncertainLocalCompletionLock; },
    get startupProbePending() { return startupProbePending; },
    get startupProbePromise() { return startupProbePromise; },
    get latestSettingsModel() { return latestSettingsModel; },
    set latestSettingsModel(v) { latestSettingsModel = v; },
    get latestRawSettings() { return latestRawSettings; },
    set latestRawSettings(v) { latestRawSettings = v; },
    get lastDurableProviders() { return lastDurableProviders; },
    get unverifiedBaselineProviders() { return unverifiedBaselineProviders; },
    get unverifiedBaselineDefaultProvider() { return unverifiedBaselineDefaultProvider; },
    get unverifiedBaselineCompleterProvider() { return unverifiedBaselineCompleterProvider; },
    get unverifiedBaselineUseSameForCompleter() { return unverifiedBaselineUseSameForCompleter; },
    get lastDurableDefaultProvider() { return lastDurableDefaultProvider; },
    get lastDurableCompleterProvider() { return lastDurableCompleterProvider; },
    get lastDurableUseSameForCompleter() { return lastDurableUseSameForCompleter; },
    syncFromImmutablePluginData: () => false,
    enqueue<T>(fn: () => Promise<T>): Promise<T> {
      const next = queue.catch(() => {}).then(fn);
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    hasPendingRegistrySave,
    hasPendingWrites: () =>
      pendingWrites > 0 ||
      controller.unmanagedPendingSaves.size > 0 ||
      hasPendingRegistrySave(),
    watchUnmanagedPendingSave: () => watchUnmanagedPendingSave(),
    quiesceAndCheckpoint: async () => {},
    drainQueuedWrites: async () => {},
    rollback: async () => {},
  };
  syncModelRuntimesInto(controller);
  const unmanagedSaves = controller.unmanagedPendingSaves;
  const knownLocalIds = controller.knownLocalProviderIds;
  const pendingSwitches = controller.pendingDefaultSwitches;
  const getModel = () => latestSettingsModel;
  const hasVerified = () => hasVerifiedDurableSnapshot;

  const snapshotLiveManagers = (
    excludeTargetId?: string,
    excludeImplicitLocalTargetId?: string,
  ): WeakSet<object> => {
    const pre = new WeakSet<object>();
    for (const rt of registeredRuntimes) {
      for (const mgr of rt.getLiveManagers?.() ?? []) {
        if (
          excludeTargetId !== undefined &&
          "_activeProvider" in mgr &&
          (mgr as { _activeProvider?: string })._activeProvider === excludeTargetId
        ) {
          continue;
        }
        if (
          excludeImplicitLocalTargetId !== undefined &&
          IMPLICIT_LOCAL_MANAGERS.get(mgr) === excludeImplicitLocalTargetId
        ) {
          continue;
        }
        pre.add(mgr);
      }
    }
    return pre;
  };

  const clearSingleInheritedManager = (mgr: object, targetId: string): void => {
    if (EXPLICIT_MANAGER_OVERRIDES.get(mgr) === targetId) return;
    const m = mgr as { _activeProvider?: string };
    if ("_activeProvider" in m && m._activeProvider === targetId) {
      let cleared = false;
      try {
        m._activeProvider = "";
        cleared = m._activeProvider === "";
      } catch {
        cleared = false;
      }
      if (cleared) {
        IMPLICIT_LOCAL_MANAGERS.delete(mgr);
        const emitChanged = () => {
          const apChanged = (m as { _activeProviderChanged?: { emit?: (v: string) => void } })
            ._activeProviderChanged;
          if (typeof apChanged?.emit === "function") {
            try {
              apChanged.emit((m as { activeProvider?: string }).activeProvider ?? "");
            } catch {}
          }
        };
        const initFn = (m as { initializeAgent?: () => Promise<unknown> }).initializeAgent;
        if (typeof initFn === "function") {
          try {
            void Promise.resolve(initFn.call(m)).then(emitChanged, () => {});
          } catch {}
        } else {
          emitChanged();
        }
      } else {
        controller.revertedInheritedManagerOverrides.set(mgr, targetId);
      }
    }
  };

  const isExclusivelyLocalId = (
    id: string | undefined,
    providers: ReadonlyArray<LocalModelProviderConfigLike>,
  ): boolean => {
    if (!id) return false;
    const ms = providers.filter((p) => p?.id === id);
    return ms.length > 0 && ms.every((p) => p.provider === BROWSER_LOCAL_PROVIDER_ID);
  };

  const reconcileReassignedImplicitLocalManagers = (
    activeProviders: ReadonlyArray<LocalModelProviderConfigLike> | undefined,
    durableDefault: string | undefined,
  ): void => {
    if (!Array.isArray(activeProviders)) return;
    const defaultIsExclusivelyLocal = isExclusivelyLocalId(durableDefault, activeProviders);
    for (const rt of registeredRuntimes) {
      for (const mgr of rt.getLiveManagers?.() ?? []) {
        const implicitLocalId = IMPLICIT_LOCAL_MANAGERS.get(mgr);
        if (!implicitLocalId || EXPLICIT_MANAGER_OVERRIDES.get(mgr) === implicitLocalId) continue;
        const matches = activeProviders.filter((p) => p?.id === implicitLocalId);
        // Never clear `_activeProvider` when the Local ID is deleted (`matches.length === 0`):
        // keeping the dangling Local pin fails closed (0 remote calls) even if the default later
        // changes from another Local provider to Remote (Codex R48 P0-1, R49 P0-3 & Opus R48 P1-1).
        if (matches.length > 0 && !matches.every((p) => p.provider === BROWSER_LOCAL_PROVIDER_ID)) {
          if (defaultIsExclusivelyLocal) {
            clearSingleInheritedManager(mgr, implicitLocalId);
          } else {
            controller.revertedInheritedManagerOverrides.set(mgr, implicitLocalId);
          }
        }
      }
    }
  };

  const clearInheritedManagersForTarget = (
    targetId: string,
    preExistingManagers: WeakSet<object>,
    ownerWriteId?: number,
    restoredDefault?: string,
  ): void => {
    const restoredProviders = hasVerified() ? lastDurableProviders : unverifiedBaselineProviders;
    const restoredIsExclusivelyLocal = isExclusivelyLocalId(restoredDefault, restoredProviders);
    for (const rt of registeredRuntimes) {
      for (const mgr of rt.getLiveManagers?.() ?? []) {
        if (preExistingManagers.has(mgr)) continue;
        if (EXPLICIT_MANAGER_OVERRIDES.get(mgr) === targetId) continue;
        if (
          pendingSwitches.some(
            (other) =>
              other.targetId === targetId &&
              other.ownerWriteId !== undefined &&
              other.ownerWriteId !== ownerWriteId &&
              pendingWriteIds.has(other.ownerWriteId) &&
              !other.preExistingManagers.has(mgr),
          )
        ) {
          continue;
        }
        if (IMPLICIT_LOCAL_MANAGERS.get(mgr) === targetId && !restoredIsExclusivelyLocal) {
          controller.revertedInheritedManagerOverrides.set(mgr, targetId);
          continue;
        }
        clearSingleInheritedManager(mgr, targetId);
      }
    }
  };

  const reconcileOptimisticDefaultSwitches = (
    restoredDefault: string | undefined,
    clearAllExceptTarget = true,
    completedWriteId?: number,
  ): void => {
    if (pendingSwitches.length === 0) return;
    for (let i = pendingSwitches.length - 1; i >= 0; i--) {
      const sw = pendingSwitches[i];
      if (
        sw.ownerWriteId !== undefined &&
        sw.ownerWriteId !== completedWriteId &&
        pendingWriteIds.has(sw.ownerWriteId)
      ) {
        continue;
      }
      if (sw.targetId === restoredDefault) {
        if (
          clearAllExceptTarget &&
          (sw.ownerWriteId !== undefined || pendingUnownedSwitchCleanupExtEpoch === undefined)
        ) {
          pendingSwitches.splice(i, 1);
        }
        continue;
      }
      clearInheritedManagersForTarget(
        sw.targetId,
        sw.preExistingManagers,
        sw.ownerWriteId,
        restoredDefault,
      );
      pendingSwitches.splice(i, 1);
    }
  };

  // Capture any pre-install default already sitting in memory whose provenance is unverified
  // (e.g. a pre-install `load(id, true)` after a failed or still-pending save) so managers that
  // inherited an uncommitted Remote default are cleared once durable Local is reloaded.
  const initialDefault = settingsModel.config?.[K_DEFAULT];
  if (
    canReload &&
    typeof initialDefault === "string" &&
    initialDefault.length > 0 &&
    (canStartupProbe ||
      (unverifiedBaselineDefaultProvider !== undefined &&
        initialDefault !== unverifiedBaselineDefaultProvider) ||
      ((hasPendingRegistrySave() || initialRawMismatch) &&
        knownLocalIds.size > 0 &&
        !isLocalIdInProviders(
          initialDefault,
          initialMemoryProviders,
          knownLocalIds,
        )))
  ) {
    pendingSwitches.push({
      targetId: initialDefault,
      preExistingManagers: snapshotLiveManagers(initialDefault),
    });
  }

  const setRoutingLocks = (locked: boolean): void => {
    uncertainLocalChatLock = locked;
    uncertainLocalCompletionLock = locked;
  };
  const hasNoPendingSaves = (): boolean =>
    activeExternalSaveDepth === 0 &&
    unmanagedSaves.size === 0 &&
    !hasPendingRegistrySave();
  const shouldMarkReloadFailureDirty = (seq: number): boolean =>
    seq === 0 || lastCleanVerificationSeq <= seq;
  const isReloadCleanForPromotion = (): boolean =>
    hasNoPendingSaves() &&
    externalSaveActivityEpoch === lastManagedReloadExtEpoch &&
    storageSaveCommitEpoch === lastManagedReloadSaveEpoch;
  const trackStaleDefaultDuringRecovery = (
    extraTargetId?: unknown,
    extraProviders?: ReadonlyArray<LocalModelProviderConfigLike>,
  ): void => {
    const checkProviderListLocal = (
      id: string,
      list: ReadonlyArray<LocalModelProviderConfigLike> | undefined,
    ): boolean | undefined => {
      if (!Array.isArray(list)) return undefined;
      const matches = list.filter((p) => p?.id === id);
      if (matches.length === 0) return undefined;
      return matches.every((p) => p.provider === BROWSER_LOCAL_PROVIDER_ID);
    };
    // Classify each target authoritatively from its active/incoming provider list first so a
    // Local provider ID reassigned to a Remote provider in an incoming payload is NEVER skipped.
    const isTargetLocal = (id: string): boolean => {
      const incoming = checkProviderListLocal(id, extraProviders);
      if (incoming !== undefined) return incoming;
      const cur = checkProviderListLocal(id, getSettingsProviders(getModel()));
      if (cur !== undefined) return cur;
      const dur = checkProviderListLocal(id, lastDurableProviders);
      if (dur !== undefined) return dur;
      const base = checkProviderListLocal(id, unverifiedBaselineProviders);
      if (base !== undefined) return base;
      return knownLocalIds.has(id);
    };
    const targets: string[] = [];
    const curDefault = getModel().config?.[K_DEFAULT];
    if (typeof curDefault === "string" && curDefault.length > 0 && !isTargetLocal(curDefault)) {
      targets.push(curDefault);
    }
    if (
      typeof extraTargetId === "string" &&
      extraTargetId.length > 0 &&
      !targets.includes(extraTargetId) &&
      !isTargetLocal(extraTargetId)
    ) {
      targets.push(extraTargetId);
    }
    for (const targetId of targets) {
      if (pendingSwitches.some((sw) => sw.targetId === targetId)) continue;
      pendingSwitches.push({
        targetId,
        preExistingManagers: snapshotLiveManagers(undefined, targetId),
      });
    }
  };
  const promoteReloadIfClean = (
    model: LocalModelSettingsModelLike,
    verify: boolean,
    checkRaw = false,
  ): boolean => {
    if ((!checkRaw || !hasRawRoutingMismatch(getLatestRawSettings())) && isReloadCleanForPromotion()) {
      markSyncedClean();
      captureDurableSnapshot(model, undefined, verify);
      if (
        hasNoPendingSaves() &&
        !hasRawRoutingMismatch(getLatestRawSettings()) &&
        latestProbeFetchSeq <= lastCommittedFetchSeq
      ) {
        reconcileOptimisticDefaultSwitches(lastDurableDefaultProvider, false);
        scheduleUnownedSwitchCleanup(externalSaveActivityEpoch);
      }
      return true;
    }
    markFailureDirty(true);
    return false;
  };
  const recordRecoveryEmit = (): void => {
    if (!recoveryAwaitNotification) {
      recoveryAwaitNotification = true;
      syncFeedbackEmits += 1;
      recoveryBackoffLevel += 1;
      lastRecoveryEmitAt = nowMs();
    }
  };
  const scheduleUnownedSwitchCleanup = (extEpoch: number): void => {
    pendingUnownedSwitchCleanupExtEpoch = extEpoch;
    if (unownedSwitchCleanupTimer !== undefined) {
      clearTimeout(unownedSwitchCleanupTimer);
    }
    unownedSwitchCleanupTimer = setTimeout(() => {
      unownedSwitchCleanupTimer = undefined;
      const expectedExt = pendingUnownedSwitchCleanupExtEpoch;
      if (expectedExt === undefined) return;
      if (pendingWrites > 0 || activeManagedLoadDepth > 0 || !hasNoPendingSaves()) {
        return;
      }
      pendingUnownedSwitchCleanupExtEpoch = undefined;
      if (
        syncedWithDurable &&
        externalSaveActivityEpoch === expectedExt &&
        !hasRawRoutingMismatch(latestRawSettings) &&
        latestProbeFetchSeq <= lastCommittedFetchSeq
      ) {
        reconcileOptimisticDefaultSwitches(lastDurableDefaultProvider, true);
      }
    }, 0);
  };
  let pendingRecoveryFromSyncOnly = false;
  const drainPendingExternalRecovery = (deferMacrotask = false): void => {
    if (syncedWithDurable) {
      pendingExternalSaveRecovery = false;
      pendingRecoveryFromSyncOnly = false;
      return;
    }
    if (
      !pendingExternalSaveRecovery ||
      pendingWrites > 0 ||
      activeManagedLoadDepth > 0 ||
      (deferMacrotask && externalSaveActivityEpoch === lastAttemptedRecoveryExtEpoch)
    ) {
      return;
    }
    const syncOnly = pendingRecoveryFromSyncOnly;
    pendingRecoveryFromSyncOnly = false;
    scheduleExternalSaveRecovery(deferMacrotask, syncOnly);
  };
  const tryNonEmittingReadOnlyVerify = async (): Promise<boolean> => {
    if (!pluginId || typeof origConnectorFetchBound !== "function") return false;
    const attemptExt = externalSaveActivityEpoch;
    const attemptSave = storageSaveCommitEpoch;
    const attemptUnm = unmanagedSettlementEpoch;
    const probeSeq = ++storageFetchSeq;
    try {
      const fetched = await origConnectorFetchBound(pluginId);
      const fetchedRaw = (fetched as { raw?: unknown } | null | undefined)?.raw;
      const curRs = getLatestRawSettings();
      const curRaw = readRawText();
      const curData = readPluginData(curRs);
      const parsedFetched =
        typeof fetchedRaw === "string" ? parseRawSettingsObject(curRs, fetchedRaw) : undefined;
      const parsedCurRaw =
        typeof curRaw === "string" ? parseRawSettingsObject(curRs, curRaw) : undefined;
      const curUser =
        curData?.user && typeof curData.user === "object" ? curData.user : undefined;
      const fetchedDef =
        typeof parsedFetched?.[K_DEFAULT] === "string" ? parsedFetched[K_DEFAULT] : "";
      const modelDef = getModel().config?.[K_DEFAULT] ?? "";
      if (
        parsedFetched !== undefined &&
        parsedCurRaw !== undefined &&
        curUser !== undefined &&
        typeof fetchedRaw === "string" &&
        typeof curRaw === "string" &&
        (fetchedRaw === curRaw || deepJsonEqual(parsedFetched, parsedCurRaw)) &&
        deepJsonEqual(parsedFetched, curUser) &&
        fetchedDef === modelDef &&
        curData &&
        !forceTransformResultData.has(curData) &&
        !rawTextHasRoutingMismatch(curRs, fetchedRaw) &&
        !hasRawRoutingMismatch(curRs) &&
        hasNoPendingSaves() &&
        !unmanagedSawRoutingSave &&
        unmanagedSettlementEpoch === attemptUnm &&
        externalSaveActivityEpoch === attemptExt &&
        storageSaveCommitEpoch === attemptSave &&
        probeSeq >= latestProbeFetchSeq &&
        probeSeq > lastCommittedFetchSeq
      ) {
        verifiedStoragePluginData.set(curData, externalSaveActivityEpoch);
        lastVerifiedStorageData = curData;
        lastVerifiedStorageRaw = curRaw;
        lastCommittedFetchSeq = Math.max(lastCommittedFetchSeq, probeSeq);
        lastCleanVerificationSeq = Math.max(lastCleanVerificationSeq, probeSeq);
        markSyncedClean({ clearLocks: true });
        syncFromImmutablePluginData(getModel(), true, curData);
        notifyDurabilityStatusIfChanged();
        return true;
      }
    } catch {
      // Caller decides whether to fall through to managed reload or remain fail-closed.
    }
    return false;
  };
  const scheduleExternalSaveRecovery = (
    deferMacrotask = false,
    fromSyncFeedback = false,
  ): void => {
    if (!canReload || !pluginId || !origReload) return;
    if (
      fromSyncFeedback &&
      syncFeedbackEmits >= MAX_RECOVERY_FEEDBACK_CHAIN &&
      typeof origConnectorFetchBound !== "function"
    ) {
      return;
    }
    if (pendingWrites > 0 || activeManagedLoadDepth > 0) {
      if (!pendingExternalSaveRecovery) {
        pendingRecoveryFromSyncOnly = fromSyncFeedback;
      } else if (!fromSyncFeedback) {
        pendingRecoveryFromSyncOnly = false;
      }
      pendingExternalSaveRecovery = true;
      return;
    }
    if (externalSaveRecoveryScheduled) {
      // If a genuine independent save arrives after a full quiet window while a long backoff
      // timer (e.g. 5000 ms) is sleeping, wake it immediately so liveness isn't stalled (Opus R49 P3-1).
      if (
        !fromSyncFeedback &&
        recoveryBackoffWake &&
        lastRecoveryEmitAt > 0 &&
        lastExternalSaveStartAt - lastRecoveryEmitAt >= RECOVERY_BACKOFF_QUIET_MS
      ) {
        recoveryBackoffLevel = 0;
        if (recoveryBackoffTimer !== undefined) {
          clearTimeout(recoveryBackoffTimer);
          recoveryBackoffTimer = undefined;
        }
        const wake = recoveryBackoffWake;
        recoveryBackoffWake = undefined;
        wake();
      }
      return;
    }
    pendingExternalSaveRecovery = false;
    pendingRecoveryFromSyncOnly = false;
    externalSaveRecoveryScheduled = true;
    const quietAnchor = lastExternalSaveStartAt > 0 ? lastExternalSaveStartAt : nowMs();
    if (lastRecoveryEmitAt > 0 && quietAnchor - lastRecoveryEmitAt >= RECOVERY_BACKOFF_QUIET_MS) {
      recoveryBackoffLevel = 0;
    }
    const backoffMs =
      fromSyncFeedback && syncFeedbackEmits >= MAX_RECOVERY_FEEDBACK_CHAIN
        ? 0
        : RECOVERY_BACKOFF_MS[Math.min(recoveryBackoffLevel, RECOVERY_BACKOFF_MS.length - 1)];
    const delayMs = backoffMs > 0 ? backoffMs : deferMacrotask ? 0 : -1;
    void (async () => {
      try {
        if (delayMs >= 0) {
          await new Promise<void>((resolve) => {
            recoveryBackoffWake = resolve;
            recoveryBackoffTimer = setTimeout(() => {
              recoveryBackoffTimer = undefined;
              if (recoveryBackoffWake === resolve) recoveryBackoffWake = undefined;
              resolve();
            }, delayMs);
          });
        }
        while (activeExternalSaves.size > 0 || unmanagedSaves.size > 0) {
          await Promise.allSettled([...activeExternalSaves, ...unmanagedSaves]);
        }
      } finally {
        if (recoveryBackoffTimer !== undefined) {
          clearTimeout(recoveryBackoffTimer);
          recoveryBackoffTimer = undefined;
        }
        recoveryBackoffWake = undefined;
        externalSaveRecoveryScheduled = false;
      }
      if (syncedWithDurable) return;
      if (!hasNoPendingSaves()) {
        pendingExternalSaveRecovery = true;
        pendingRecoveryFromSyncOnly = false;
        return;
      }
      await controller.enqueue(async () => {
        if (syncedWithDurable) return;
        if (!hasNoPendingSaves()) {
          pendingExternalSaveRecovery = true;
          pendingRecoveryFromSyncOnly = false;
          return;
        }
        lastAttemptedRecoveryExtEpoch = externalSaveActivityEpoch;
        // Non-emitting read-only verification shortcut for truly unchanged external saves
        // (breaks delayed `pluginChanged -> connector.save(unchangedRaw)` recovery loops — Codex R38 P2).
        // Permitted even after reaching the emitting cap so unchanged echoes still unlock Remote (Codex R47 P1-2).
        if (await tryNonEmittingReadOnlyVerify()) return;
        if (fromSyncFeedback && syncFeedbackEmits >= MAX_RECOVERY_FEEDBACK_CHAIN) {
          notifyDurabilityStatusIfChanged();
          return;
        }
        const epochBefore = writeEpoch;
        recoveryAwaitNotification = false;
        inRecoveryReloadDepth += 1;
        let reloadThrew = false;
        try {
          const reloaded = await runManagedReload(pluginId);
          disposeIfPossible(reloaded);
          promoteReloadIfClean(getModel(), writeEpoch === epochBefore, true);
          await Promise.resolve();
        } catch {
          reloadThrew = true;
          markFailureDirty(true);
        } finally {
          inRecoveryReloadDepth = Math.max(0, inRecoveryReloadDepth - 1);
          recoveryAwaitNotification = false;
        }
        // If recovery exhausted attempts (or stopped at the sync feedback cap) due to read-only
        // supersession (e.g. a concurrent pre-bound reload) with NO newer external save, run a
        // bounded non-emitting verification so already-synchronized settings still unlock (Codex R50 P1).
        if (
          reloadThrew &&
          !syncedWithDurable &&
          hasNoPendingSaves() &&
          externalSaveActivityEpoch === lastManagedAttemptExtEpoch
        ) {
          if (!(await tryNonEmittingReadOnlyVerify())) {
            await new Promise<void>((r) => setTimeout(r, 0));
            if (
              !syncedWithDurable &&
              hasNoPendingSaves() &&
              externalSaveActivityEpoch === lastManagedAttemptExtEpoch
            ) {
              await tryNonEmittingReadOnlyVerify();
            }
          }
        }
        notifyDurabilityStatusIfChanged();
      });
    })();
  };
  const getLatestRawSettings = (): ObservableRawSettings | null | undefined =>
    (getModel()._settings as ObservableRawSettings | null | undefined) ??
    latestRawSettings;
  const disposeIfPossible = (x: unknown): void => {
    if (x && typeof (x as { dispose?: unknown }).dispose === "function") {
      (x as { dispose: () => void }).dispose();
    }
  };

  const isDurabilityUncertainNow = (): boolean =>
    pendingRoutingWrites > 0 ||
    activeExternalSaveDepth > 0 ||
    unmanagedSaves.size > 0 ||
    durabilityUncertain ||
    dirtyAfterFailure ||
    rawContaminated ||
    (pendingWrites === 0 && hasPendingRegistrySave());

  const isLocalActiveNow = (): boolean =>
    !isDurabilityUncertainNow() &&
    isSettingsModelConfiguredForBrowserLocal(getModel());

  let lastPublishedUncertain = isDurabilityUncertainNow();
  let lastPublishedLocalActive = isLocalActiveNow();
  const notifyDurabilityStatusIfChanged = (): boolean => {
    const nextUncertain = isDurabilityUncertainNow();
    const nextLocalActive = isLocalActiveNow();
    if (nextUncertain !== lastPublishedUncertain || nextLocalActive !== lastPublishedLocalActive) {
      lastPublishedUncertain = nextUncertain;
      lastPublishedLocalActive = nextLocalActive;
      emitLocalAiSettingsChange();
      return true;
    }
    return false;
  };

  const drainUnmanagedSaves = async (): Promise<{ rejected: boolean; hadRoutingMismatch: boolean }> => {
    let unmanagedRejected = false;
    let hadRoutingMismatch = unmanagedSawRoutingSave || knownLocalIds.size > 0;
    const seen = new Set<Promise<unknown>>();
    drainingUnmanagedSaves = true;
    try {
      while (true) {
        const pendingReg = pluginId ? registry?._saveQueue?.get(pluginId) : undefined;
        if (pendingReg && !seen.has(pendingReg)) {
          unmanagedSaves.add(pendingReg);
        }
        if (unmanagedSaves.size === 0) break;
        if (hasRawRoutingMismatch(latestRawSettings)) {
          hadRoutingMismatch = true;
        }
        const snapshot = [...unmanagedSaves];
        for (const p of snapshot) {
          seen.add(p);
          if (hasRawRoutingMismatch(latestRawSettings) || unmanagedSawRoutingSave) {
            hadRoutingMismatch = true;
          }
          try {
            await p;
          } catch {
            unmanagedRejected = true;
          }
          unmanagedSettlementEpoch += 1;
          unmanagedSaves.delete(p);
        }
        // Allow SettingRegistry's `.finally` cleanup and `pluginChanged` slots to settle.
        await Promise.resolve();
      }
    } finally {
      drainingUnmanagedSaves = false;
    }
    if (hasRawRoutingMismatch(latestRawSettings) || unmanagedSawRoutingSave) {
      hadRoutingMismatch = true;
    }
    unmanagedSawRoutingSave = false;
    return { rejected: unmanagedRejected, hadRoutingMismatch };
  };

  const readRawText = (): string | undefined => {
    const rs = latestRawSettings;
    if (typeof rs?.plugin?.raw === "string") return rs.plugin.raw;
    if (pluginId && typeof registry?.plugins?.[pluginId]?.raw === "string") {
      return registry.plugins[pluginId].raw;
    }
    return undefined;
  };

  const writeRawText = (raw: string): void => {
    const rs = latestRawSettings;
    if (rs?.plugin && typeof rs.plugin === "object") {
      rs.plugin.raw = raw;
    }
    if (pluginId && registry?.plugins?.[pluginId]) {
      registry.plugins[pluginId].raw = raw;
    }
  };

  const populateUniqueDurableModels = (
    list: ReadonlyArray<LocalModelProviderConfigLike>,
  ): void => {
    lastDurableModelsById.clear();
    const counts = new Map<string, number>();
    for (const p of list) {
      if (p && typeof p.id === "string") {
        counts.set(p.id, (counts.get(p.id) ?? 0) + 1);
      }
    }
    for (const p of list) {
      if (p && typeof p.id === "string" && counts.get(p.id) === 1) {
        lastDurableModelsById.set(p.id, p.model);
      }
    }
  };

  const trackProviderList = (
    list: ReadonlyArray<LocalModelProviderConfigLike> | undefined,
  ): void => {
    if (!Array.isArray(list)) return;
    for (const p of list) {
      if (!p || typeof p.id !== "string") continue;
      let bucket = trackedObjectsById.get(p.id);
      if (!bucket) {
        bucket = new Set<LocalModelProviderConfigLike>();
        trackedObjectsById.set(p.id, bucket);
      }
      bucket.add(p);
    }
  };

  const recordDependentFailure = (key: string, message: string): void => {
    for (const session of activeSessions) {
      if (session.dependentKeys.has(key)) {
        session.saveFailures.push({ key, message });
      }
    }
  };

  const clearStartupProbe = (
    chain?: Promise<unknown>,
    onlyIfSupersededBySeq?: number,
  ): void => {
    if (
      onlyIfSupersededBySeq !== undefined &&
      startupProbeFetchSeq > onlyIfSupersededBySeq
    ) {
      return;
    }
    startupProbeFetchSeq = 0;
    const prevResolve = startupProbeResolve;
    startupProbePending = false;
    startupProbePromise = undefined;
    startupProbeResolve = undefined;
    if (prevResolve) {
      if (chain) {
        chain.then(prevResolve, prevResolve);
      } else {
        prevResolve();
      }
    }
  };

  const markSyncedClean = (opts?: { clearLocks?: boolean }): void => {
    durabilityUncertain = false;
    dirtyAfterFailure = false;
    rawContaminated = false;
    syncedWithDurable = true;
    if (hasNoPendingSaves()) {
      unmanagedSawRoutingSave = false;
    }
    if (opts?.clearLocks) {
      setRoutingLocks(false);
    }
    clearStartupProbe(undefined, lastCommittedFetchSeq);
  };

  const markFailureDirty = (lockRouting: boolean): void => {
    rawContaminated = true;
    dirtyAfterFailure = true;
    durabilityUncertain = true;
    syncedWithDurable = false;
    if (lockRouting) {
      setRoutingLocks(true);
    }
  };

  const applyRoutingSnapshotToTarget = (
    target: Record<string, unknown> | null | undefined,
    snap: {
      providers: ReadonlyArray<LocalModelProviderConfigLike>;
      def: string | undefined;
      comp: string | undefined;
      useSame: boolean | undefined;
    },
    opts: { restoreProviders: boolean; createIfMissing?: boolean; skipProvidersRef?: unknown },
  ): void => {
    if (!target || typeof target !== "object") return;
    if (opts.restoreProviders) {
      if (Array.isArray(target.providers)) {
        if (target.providers !== opts.skipProvidersRef) {
          restoreProvidersInPlace(target.providers as LocalModelProviderConfigLike[], snap.providers);
        }
        forceTransformProvidersBaseline.delete(target.providers);
      } else if (opts.createIfMissing) {
        target.providers = snap.providers.map(cloneProviderEntry);
      }
    }
    if (snap.def !== undefined) target[K_DEFAULT] = snap.def;
    if ("activeCompleterProvider" in target || snap.comp !== undefined) {
      target[K_COMPLETER] = snap.comp;
    }
    if (snap.useSame !== undefined) target[K_USE_SAME] = snap.useSame;
  };

  const restoreUnverifiedMemoryBaseline = (
    model: LocalModelSettingsModelLike,
    restoreProviders: boolean,
  ): void => {
    const baseline = unverifiedBaselineProviders;
    const composite = (model._settings as ObservableRawSettings | null | undefined)?.composite;
    const internalCfg = (model as { _config?: Record<string, unknown> })._config;
    const snap = {
      providers: baseline,
      def: unverifiedBaselineDefaultProvider,
      comp: unverifiedBaselineCompleterProvider,
      useSame: unverifiedBaselineUseSameForCompleter,
    };
    applyRoutingSnapshotToTarget(composite, snap, { restoreProviders });
    applyRoutingSnapshotToTarget(internalCfg, snap, {
      restoreProviders,
      skipProvidersRef: composite?.providers,
    });
    if (restoreProviders) {
      lastModelMemoryProviders = baseline.map(cloneProviderEntry);
      modelDuplicateChain = undefined;
    }
    reconcileOptimisticDefaultSwitches(unverifiedBaselineDefaultProvider, false);
  };

  const reconcileKnownLocalIds = (
    list: ReadonlyArray<LocalModelProviderConfigLike>,
  ): void => {
    const presentIds = new Set<string>();
    const localIds = new Set<string>();
    for (const p of list) {
      if (!p || typeof p.id !== "string") continue;
      presentIds.add(p.id);
      if (p.provider === BROWSER_LOCAL_PROVIDER_ID) {
        localIds.add(p.id);
        knownLocalIds.add(p.id);
      }
    }
    for (const id of presentIds) {
      if (!localIds.has(id)) {
        knownLocalIds.delete(id);
      }
    }
  };

  /**
   * Derives durable checkpoints from immutable persisted `plugin.data.user` whenever
   * `SettingRegistry._load()` loads a verified storage-backed payload (never promoting an
   * uncommitted `registry.load(id, true)` force-transform of mutable `raw`!), and composes
   * schema defaults into `lastModelMemoryProviders` when `_config.providers` swaps.
   */
  const syncFromImmutablePluginData = (
    model: LocalModelSettingsModelLike,
    force = false,
    overrideData?: PluginDataSnapshot,
    clearMatchingSwitches = false,
  ): boolean => {
    const rs = (model._settings as ObservableRawSettings | null | undefined) ?? latestRawSettings;
    const currentData = overrideData ?? readPluginData(rs);
    if (!currentData) return false;

    const dataIsNew = currentData !== lastSeenPluginData;
    const isStorageBacked =
      !forceTransformResultData.has(currentData) &&
      (!hasWrappedInternalLoad ||
        force ||
        verifiedStoragePluginData.get(currentData) === externalSaveActivityEpoch);
    const hasImmutableUser = Boolean(currentData.user && typeof currentData.user === "object");
    const durableSource = hasImmutableUser ? currentData.user! : currentData.composite;
    const sourceProviders = Array.isArray(durableSource?.providers)
      ? (durableSource.providers as ReadonlyArray<LocalModelProviderConfigLike>)
      : [];

    if ((force && isStorageBacked) || (dataIsNew && isStorageBacked)) {
      const hadVerifiedBefore = hasVerified();
      const prevDurableProviders = lastDurableProviders;
      lastSeenPluginData = currentData;
      hasVerifiedDurableSnapshot = true;
      // Only clear uncertain local locks when NO unmanaged save is still outstanding and
      // `plugin.raw` has no remaining routing mismatch (prevents an older pre-install reload
      // from releasing an in-flight unmanaged Local save's locks prematurely).
      const rawMatchesVerified = Boolean(
        overrideData &&
          lastVerifiedStorageData === overrideData &&
          readRawText() === lastVerifiedStorageRaw,
      );
      if (
        activeManagedLoadDepth === 0 &&
        hasNoPendingSaves() &&
        (rawMatchesVerified || !hasRawRoutingMismatch(rs)) &&
        latestProbeFetchSeq <= lastCommittedFetchSeq
      ) {
        setRoutingLocks(false);
        clearStartupProbe(undefined, lastCommittedFetchSeq);
      }
      // Release initial unverified provider copies/credentials once a verified checkpoint exists.
      unverifiedBaselineProviders = [];
      unverifiedBaselineDefaultProvider = undefined;
      unverifiedBaselineCompleterProvider = undefined;
      unverifiedBaselineUseSameForCompleter = undefined;
      const raw = readRawText();
      if (typeof raw === "string") {
        lastDurableRaw = raw;
      }
      const nextDurableProviders = sourceProviders.map(cloneProviderEntry);
      reconcileKnownLocalIds(nextDurableProviders);
      if (!hadVerifiedBefore || !deepJsonEqual(prevDurableProviders, nextDurableProviders)) {
        providersDurableEpoch += 1;
      }
      lastDurableProviders = nextDurableProviders;
      lastDurableDefaultProvider =
        typeof durableSource?.[K_DEFAULT] === "string" ? durableSource[K_DEFAULT] : "";
      reconcileReassignedImplicitLocalManagers(nextDurableProviders, lastDurableDefaultProvider);
      lastDurableCompleterProvider =
        typeof durableSource?.[K_COMPLETER] === "string"
          ? durableSource[K_COMPLETER]
          : undefined;
      // Jupyternaut `_loadFromSettings` spreads `composite` onto previous `_config`, so removing
      // `activeCompleterProvider` leaves the stale previous value behind; clear it when absent.
      const compositeCompleter = currentData.composite?.[K_COMPLETER];
      const modelCfg = (model as { _config?: Record<string, unknown> })._config;
      if (
        lastDurableCompleterProvider === undefined &&
        (typeof compositeCompleter !== "string" || compositeCompleter.length === 0) &&
        modelCfg &&
        typeof modelCfg[K_COMPLETER] === "string" &&
        modelCfg[K_COMPLETER].length > 0
      ) {
        modelCfg[K_COMPLETER] = undefined;
        const sc = (model as { stateChanged?: { emit?: (v: void) => void } }).stateChanged;
        if (typeof sc?.emit === "function") {
          try {
            sc.emit(undefined);
          } catch {}
        }
      }
      lastDurableUseSameForCompleter =
        typeof durableSource?.[K_USE_SAME] === "boolean"
          ? durableSource[K_USE_SAME]
          : typeof currentData.composite?.[K_USE_SAME] === "boolean"
            ? currentData.composite[K_USE_SAME]
            : undefined;

      // Clear any managers that inherited an uncommitted optimistic Remote default once
      // durable storage is confirmed on a different provider (e.g. Local reload after failed upload).
      if (
        activeManagedLoadDepth === 0 &&
        hasNoPendingSaves() &&
        (rawMatchesVerified || !hasRawRoutingMismatch(rs)) &&
        latestProbeFetchSeq <= lastCommittedFetchSeq
      ) {
        reconcileOptimisticDefaultSwitches(
          lastDurableDefaultProvider,
          clearMatchingSwitches || Boolean(overrideData && lastVerifiedStorageData === overrideData),
        );
      }

      populateUniqueDurableModels(lastDurableProviders);
      trackedObjectsById.clear();
      const compositeProviders = Array.isArray(rs?.composite?.providers)
        ? (rs.composite.providers as ReadonlyArray<LocalModelProviderConfigLike>)
        : undefined;
      trackProviderList(getSettingsProviders(model));
      if (compositeProviders) {
        trackProviderList(compositeProviders);
      }
    }

    const currentCompositeProviders = currentData.composite?.providers;
    const internalCfg = (model as { _config?: { providers?: unknown } })._config;
    const modelIsOnCurrentComposite =
      !internalCfg ||
      currentCompositeProviders === undefined ||
      internalCfg.providers === currentCompositeProviders;
    const compositeIsNewForMemory =
      currentCompositeProviders !== undefined &&
      currentCompositeProviders !== lastSeenModelCompositeProviders;

    if (force || (isStorageBacked && modelIsOnCurrentComposite && compositeIsNewForMemory)) {
      lastSeenModelCompositeProviders = currentCompositeProviders;
      lastModelMemoryProviders = composeProvidersWithSchemaDefaults(sourceProviders, rs);
      modelDuplicateChain = undefined;
      return true;
    }

    return dataIsNew && isStorageBacked;
  };
  controller.syncFromImmutablePluginData = syncFromImmutablePluginData;

  const captureDurableSnapshotFromMutable = (
    model: LocalModelSettingsModelLike,
    updatedKey?: string,
  ): void => {
    const rs = (model._settings as ObservableRawSettings | null | undefined) ?? latestRawSettings;
    const hadVerifiedBefore = hasVerified();
    hasVerifiedDurableSnapshot = true;
    setRoutingLocks(false);
    unverifiedBaselineProviders = [];
    unverifiedBaselineDefaultProvider = undefined;
    unverifiedBaselineCompleterProvider = undefined;
    unverifiedBaselineUseSameForCompleter = undefined;
    const raw = readRawText();
    if (typeof raw === "string") {
      lastDurableRaw = raw;
    }
    const captureAll = !updatedKey || updatedKey === "__upload__";
    if (captureAll || updatedKey === "providers" || wrapRegistry) {
      const compositeProviders = Array.isArray(rs?.composite?.providers)
        ? (rs.composite.providers as ReadonlyArray<LocalModelProviderConfigLike>)
        : undefined;
      const modelProviders = getSettingsProviders(model);
      const sourceProviders = compositeProviders ?? modelProviders;
      const prevDurableProviders = lastDurableProviders;
      const nextDurableProviders = sourceProviders.map(cloneProviderEntry);
      reconcileKnownLocalIds(nextDurableProviders);
      if (!hadVerifiedBefore || !deepJsonEqual(prevDurableProviders, nextDurableProviders)) {
        providersDurableEpoch += 1;
      }
      lastDurableProviders = nextDurableProviders;
      lastModelMemoryProviders = composeProvidersWithSchemaDefaults(sourceProviders, rs);
      populateUniqueDurableModels(lastDurableProviders);
      // Prune historical provider object references on every full/providers durable snapshot
      // so old provider configurations/credentials are never retained indefinitely.
      trackedObjectsById.clear();
      trackProviderList(modelProviders);
      if (compositeProviders) {
        trackProviderList(compositeProviders);
      }
    }
    if (captureAll || updatedKey === "defaultProvider" || wrapRegistry) {
      lastDurableDefaultProvider =
        typeof rs?.composite?.[K_DEFAULT] === "string"
          ? rs.composite[K_DEFAULT]
          : model.config?.[K_DEFAULT];
    }
    if (captureAll || updatedKey === "providers" || updatedKey === "defaultProvider" || wrapRegistry) {
      reconcileReassignedImplicitLocalManagers(lastDurableProviders, lastDurableDefaultProvider);
    }
    if (captureAll || updatedKey === "activeCompleterProvider" || wrapRegistry) {
      lastDurableCompleterProvider =
        typeof rs?.composite?.[K_COMPLETER] === "string"
          ? rs.composite[K_COMPLETER]
          : model.config?.[K_COMPLETER];
    }
    if (captureAll || updatedKey === "useSameProviderForChatAndCompleter" || wrapRegistry) {
      lastDurableUseSameForCompleter =
        typeof rs?.composite?.[K_USE_SAME] === "boolean"
          ? rs.composite[K_USE_SAME]
          : model.config?.[K_USE_SAME];
    }
  };

  const captureDurableSnapshot = (
    model: LocalModelSettingsModelLike,
    updatedKey?: string,
    forceImmutable = false,
  ): void => {
    const rs = (model._settings as ObservableRawSettings | null | undefined) ?? latestRawSettings;
    if (readPluginData(rs)) {
      syncFromImmutablePluginData(model, forceImmutable);
      return;
    }
    captureDurableSnapshotFromMutable(model, updatedKey);
  };

  const restoreMemoryFromDurableCheckpoint = (model: LocalModelSettingsModelLike): void => {
    const rs = model._settings as ObservableRawSettings | null | undefined;
    const composedDurableProviders = composeProvidersWithSchemaDefaults(
      lastDurableProviders,
      rs,
    );
    const composite = rs?.composite;
    const internalCfg = (model as { _config?: Record<string, unknown> })._config;
    const mutableCfg =
      internalCfg && typeof internalCfg === "object"
        ? internalCfg
        : (model.config as Record<string, unknown> | undefined);
    const durableSnap = {
      providers: composedDurableProviders,
      def: lastDurableDefaultProvider,
      comp: lastDurableCompleterProvider,
      useSame: lastDurableUseSameForCompleter,
    };
    applyRoutingSnapshotToTarget(composite, durableSnap, {
      restoreProviders: true,
      createIfMissing: true,
    });
    applyRoutingSnapshotToTarget(mutableCfg, durableSnap, {
      restoreProviders: true,
      skipProvidersRef: composite?.providers,
    });

    for (const [id, objs] of trackedObjectsById.entries()) {
      if (!lastDurableModelsById.has(id)) continue;
      const prevModel = lastDurableModelsById.get(id);
      for (const obj of objs) {
        try {
          obj.model = prevModel;
        } catch {}
      }
    }

    reconcileOptimisticDefaultSwitches(lastDurableDefaultProvider, false);

    const loadFromSettings = (model as { _loadFromSettings?: () => void })._loadFromSettings;
    if (typeof loadFromSettings === "function") {
      try {
        loadFromSettings.call(model);
      } catch {}
    }

    lastModelMemoryProviders = composedDurableProviders.map(cloneProviderEntry);
    modelDuplicateChain = undefined;
  };

  /**
   * Read-only durable storage verification (zero mutations to `registry.plugins` or `settingsModel`).
   * Used both at startup (when an already-loaded plugin's provenance is unknown, e.g. after a
   * pre-install failed `load(id, true)`) and after a rejected or force-transformed unmanaged save.
   * Evaluates chat and completion locks independently against durable storage.
   */
  const runReadOnlyDurableVerificationProbe = (opts: {
    allowPromoteClean: boolean;
    isStartup?: boolean;
  }): void => {
    if (
      !pluginId ||
      typeof origConnectorFetchBound !== "function" ||
      pendingWrites > 0 ||
      !hasNoPendingSaves() ||
      unmanagedSawRoutingSave
    ) {
      return;
    }
    const probeWriteEpoch = writeEpoch;
    const probeSaveCommitEpoch = storageSaveCommitEpoch;
    const probeExtEpoch = externalSaveActivityEpoch;
    const probeUnmEpoch = unmanagedSettlementEpoch;
    const myFetchSeq = ++storageFetchSeq;
    latestProbeFetchSeq = myFetchSeq;
    let resolveWaiter: (() => void) | undefined;
    let waiterPromise: Promise<void> | undefined;
    if (opts.isStartup) {
      const prevResolve = startupProbeResolve;
      waiterPromise = new Promise<void>((res) => {
        resolveWaiter = res;
      });
      if (prevResolve) {
        waiterPromise.then(prevResolve, prevResolve);
      }
      startupProbeFetchSeq = myFetchSeq;
      startupProbePending = !hasRawRoutingMismatch(latestRawSettings);
      startupProbePromise = waiterPromise;
      startupProbeResolve = resolveWaiter;
    }
    const isProbeContextStillValid = (): boolean =>
      myFetchSeq > lastCommittedFetchSeq &&
      writeEpoch === probeWriteEpoch &&
      storageSaveCommitEpoch === probeSaveCommitEpoch &&
      externalSaveActivityEpoch === probeExtEpoch &&
      unmanagedSettlementEpoch === probeUnmEpoch &&
      pendingWrites === 0 &&
      hasNoPendingSaves() &&
      !unmanagedSawRoutingSave;
    const failProbeClosed = (): void => {
      if (!isProbeContextStillValid()) return;
      if (myFetchSeq === latestProbeFetchSeq) {
        lastFailedReloadSeq = Math.max(lastFailedReloadSeq, myFetchSeq);
        markFailureDirty(true);
      } else {
        setRoutingLocks(true);
      }
      notifyDurabilityStatusIfChanged();
    };
    origConnectorFetchBound(pluginId)
      .then(
        (fetched) => {
          if (!isProbeContextStillValid()) {
            return;
          }
          const fetchedRaw = (fetched as { raw?: unknown } | null | undefined)?.raw;
          if (typeof fetchedRaw !== "string") {
            failProbeClosed();
            return;
          }
          const curRs =
            getLatestRawSettings();
          const parsed = parseRawSettingsObject(curRs, fetchedRaw);
          if (!parsed) {
            failProbeClosed();
            return;
          }
          const isLatestProbe = myFetchSeq === latestProbeFetchSeq;
          if (isLatestProbe) {
            lastCommittedFetchSeq = Math.max(lastCommittedFetchSeq, myFetchSeq);
          }
          const durProviders = Array.isArray(parsed.providers)
            ? (parsed.providers as ReadonlyArray<LocalModelProviderConfigLike>)
            : [];
          for (const p of durProviders) {
            if (p && typeof p.id === "string" && p.provider === BROWSER_LOCAL_PROVIDER_ID) {
              knownLocalIds.add(p.id);
            }
          }
          const durDef = typeof parsed[K_DEFAULT] === "string" ? parsed[K_DEFAULT] : "";
          const durComp =
            typeof parsed[K_COMPLETER] === "string"
              ? parsed[K_COMPLETER]
              : undefined;
          const durUseSame = parsed[K_USE_SAME] !== false;
          const durChatIsLocal = isLocalIdInProviders(
            durDef,
            durProviders,
            knownLocalIds,
          );
          const durCompBlocked = Boolean(
            getCompleterBlockReasonForSnapshot(
              durProviders,
              durDef,
              durComp,
              durUseSame,
              knownLocalIds,
            ),
          );
          const curRaw = readRawText();
          const parsedCurRaw = typeof curRaw === "string" ? parseRawSettingsObject(curRs, curRaw) : undefined;
          const curData = readPluginData(curRs);
          const curUser =
            curData?.user && typeof curData.user === "object" ? curData.user : undefined;
          const routingMatchesUser = !rawTextHasRoutingMismatch(curRs, fetchedRaw);
          const routingMatchesRaw = !hasRawRoutingMismatch(curRs);
          const fullRawMatches =
            fetchedRaw === curRaw || (parsedCurRaw !== undefined && deepJsonEqual(parsed, parsedCurRaw));
          const fullUserMatches = curUser !== undefined && deepJsonEqual(parsed, curUser);
          // Never allow an older or superseded probe to promote clean or release routing locks
          // while a newer probe or managed reload is pending or after a newer read failed;
          // however, durable Local evidence ALWAYS acquires fail-closed routing locks.
          const canReleaseRoutingLocks =
            isLatestProbe &&
            myFetchSeq >= latestManagedLoadFetchSeq &&
            myFetchSeq > lastFailedReloadSeq;

          if (
            canReleaseRoutingLocks &&
            opts.allowPromoteClean &&
            routingMatchesUser &&
            routingMatchesRaw &&
            fullRawMatches &&
            fullUserMatches
          ) {
            if (curData) {
              forceTransformResultData.delete(curData);
              verifiedStoragePluginData.set(curData, externalSaveActivityEpoch);
              lastVerifiedStorageData = curData;
              lastVerifiedStorageRaw = curRaw ?? fetchedRaw;
            }
            lastCleanVerificationSeq = Math.max(lastCleanVerificationSeq, myFetchSeq);
            markSyncedClean({ clearLocks: true });
            syncFromImmutablePluginData(getModel(), true, curData);
            notifyDurabilityStatusIfChanged();
            return;
          }

          if (!routingMatchesUser || !routingMatchesRaw || !fullRawMatches || !fullUserMatches) {
            markFailureDirty(false);
          }
          if (routingMatchesRaw) {
            if (canReleaseRoutingLocks) {
              uncertainLocalChatLock = durChatIsLocal;
              uncertainLocalCompletionLock = durCompBlocked;
            } else {
              if (durChatIsLocal) uncertainLocalChatLock = true;
              if (durCompBlocked) uncertainLocalCompletionLock = true;
            }
          } else {
            setRoutingLocks(true);
          }
          if (canReleaseRoutingLocks && routingMatchesUser && routingMatchesRaw) {
            reconcileOptimisticDefaultSwitches(durDef, true);
          }
          notifyDurabilityStatusIfChanged();
        },
        () => {
          failProbeClosed();
        },
      )
      .finally(() => {
        if (opts.isStartup && waiterPromise && startupProbePromise === waiterPromise) {
          startupProbePending = false;
          startupProbePromise = undefined;
          startupProbeResolve = undefined;
          resolveWaiter?.();
        }
      });
  };

  watchUnmanagedPendingSave = (): void => {
    if (!pluginId || !registry?._saveQueue || pendingWrites > 0) return;
    const pendingReg = registry._saveQueue.get(pluginId);
    if (!pendingReg || WATCHED_SAVE_QUEUE_PROMISES.has(pendingReg)) return;
    clearStartupProbe();
    WATCHED_SAVE_QUEUE_PROMISES.add(pendingReg);
    unmanagedSaves.add(pendingReg);
    const pluginDataBeforeSettle = readPluginData(latestRawSettings);
    const rawBeforeSettle = readRawText();
    const hadRawMismatchAtWatch = hasRawRoutingMismatch(latestRawSettings);
    const replaceEpochAtWatch = storagePluginReplaceEpoch;
    const extEpochAtWatch = externalSaveActivityEpoch;
    // Treat EVERY unobserved pending save as potentially routing-sensitive (an earlier upload
    // in the same chain could have introduced and committed Local even when memory currently
    // shows only Remote). Lock fail-closed until settlement or durable verification proves safe.
    setRoutingLocks(true);
    notifyDurabilityStatusIfChanged();
    pendingReg.then(
      () => {
        unmanagedSettlementEpoch += 1;
        queueMicrotask(() => {
          unmanagedSaves.delete(pendingReg);
          watchUnmanagedPendingSave();
          const rs =
            getLatestRawSettings();
          const currentData = readPluginData(rs);
          const hadStorageReplace = storagePluginReplaceEpoch > replaceEpochAtWatch;
          const matchesVerifiedStorage =
            hadStorageReplace &&
            Boolean(lastVerifiedStorageData) &&
            readRawText() === lastVerifiedStorageRaw;
          const sameDataAlreadyLoaded =
            Boolean(currentData) &&
            currentData === pluginDataBeforeSettle &&
            !forceTransformResultData.has(currentData!);
          const sameRawAlreadyLoaded =
            !hadRawMismatchAtWatch &&
            Boolean(pluginDataBeforeSettle) &&
            !forceTransformResultData.has(pluginDataBeforeSettle!) &&
            typeof rawBeforeSettle === "string" &&
            readRawText() === rawBeforeSettle;
          const newDataVerified =
            Boolean(currentData) &&
            currentData !== pluginDataBeforeSettle &&
            (!hasWrappedInternalLoad ||
              verifiedStoragePluginData.get(currentData!) === externalSaveActivityEpoch);
          // Reconcile verified post-save state when a pre-existing unmanaged save succeeds cleanly:
          // covers normal reloads, guards installed inside `pluginChanged` after `_load` already ran
          // (`sameDataAlreadyLoaded`), `pluginChanged` listeners calling `load(id, true)` right after
          // `_load` (`matchesVerifiedStorage`), AND combined guard-install + `load(id, true)` inside
          // `pluginChanged` (`sameRawAlreadyLoaded`). Falls back to read-only storage probe otherwise.
          if (
            pendingWrites === 0 &&
            hasNoPendingSaves()
          ) {
            if (
              externalSaveActivityEpoch === extEpochAtWatch &&
              (matchesVerifiedStorage ||
                (!hasRawRoutingMismatch(rs) && (newDataVerified || sameDataAlreadyLoaded)) ||
                sameRawAlreadyLoaded)
            ) {
              unmanagedSawRoutingSave = false;
              let overrideData: PluginDataSnapshot | undefined;
              if (matchesVerifiedStorage) {
                overrideData = lastVerifiedStorageData;
              } else if (sameRawAlreadyLoaded && currentData !== pluginDataBeforeSettle) {
                verifiedStoragePluginData.set(pluginDataBeforeSettle!, externalSaveActivityEpoch);
                lastVerifiedStorageData = pluginDataBeforeSettle;
                lastVerifiedStorageRaw = rawBeforeSettle;
                overrideData = pluginDataBeforeSettle;
                if (currentData) forceTransformResultData.delete(currentData);
              }
              lastCommittedFetchSeq = Math.max(lastCommittedFetchSeq, storageFetchSeq);
              markSyncedClean({ clearLocks: true });
              syncFromImmutablePluginData(getModel(), true, overrideData, true);
              if (overrideData && currentData) {
                lastSeenPluginData = currentData;
              }
            } else {
              if (externalSaveActivityEpoch === extEpochAtWatch) {
                unmanagedSawRoutingSave = false;
              }
              runReadOnlyDurableVerificationProbe({ allowPromoteClean: true });
            }
          }
          notifyDurabilityStatusIfChanged();
        });
      },
      () => {
        unmanagedSettlementEpoch += 1;
        unmanagedSaves.delete(pendingReg);
        watchUnmanagedPendingSave();
        const rs = getLatestRawSettings();
        const sawRouting = unmanagedSawRoutingSave || hasRawRoutingMismatch(rs);
        markFailureDirty(true);
        // When no visible routing mismatch exists (e.g. rejected `toolsEnabled` vs hidden
        // `Local -> Remote + toolsEnabled` chain), run a read-only storage probe that evaluates
        // durable chat and completion routing independently with zero mutations.
        if (!sawRouting) {
          runReadOnlyDurableVerificationProbe({ allowPromoteClean: false });
        }
        notifyDurabilityStatusIfChanged();
      },
    );
  };

  if (!canReload && !initialRawMismatch) {
    captureDurableSnapshot(settingsModel, undefined, true);
  }

  // Keep memory baseline and durable snapshot synced from immutable `plugin.data.user` whenever
  // SettingRegistry reloads the plugin (from `_save`, `reload`, or external refreshes).
  // Deliberately do NOT clear durability failure flags here (since `registry.load(id, true)` can
  // emit `pluginChanged` from in-memory `raw` without fetching from storage); only a serialized
  // `registry.reload(id)` or a successful `_save` clears durability uncertainty.
  if (wrapRegistry && pluginId && typeof registry?.pluginChanged?.connect === "function") {
    try {
      const pluginChangedSignal = registry.pluginChanged as { emit?: (id: string) => void };
      if (typeof pluginChangedSignal.emit === "function") {
        const origEmit = pluginChangedSignal.emit.bind(pluginChangedSignal);
        pluginChangedSignal.emit = (emittedId: string) => {
          if (emittedId !== pluginId) return origEmit(emittedId);
          inSyncPluginChangedEmitDepth += 1;
          try {
            return origEmit(emittedId);
          } finally {
            inSyncPluginChangedEmitDepth = Math.max(0, inSyncPluginChangedEmitDepth - 1);
          }
        };
      }
      registry.pluginChanged.connect((_sender: unknown, changedId: string) => {
        if (changedId !== pluginId) return;
        if (inRecoveryReloadDepth > 0) {
          recordRecoveryEmit();
        }
        if (isDurabilityUncertainNow()) {
          trackStaleDefaultDuringRecovery();
        }
        syncFromImmutablePluginData(getModel(), false);
        if (pendingUnwrappedReloadExtEpoch !== undefined && activeManagedLoadDepth === 0) {
          const ext = pendingUnwrappedReloadExtEpoch;
          pendingUnwrappedReloadExtEpoch = undefined;
          // Defer matching Remote switch disposal by one macrotask after writes settle so
          // microtask/awaited-write listeners complete first (timer/network/IDB gaps fall outside).
          scheduleUnownedSwitchCleanup(ext);
        }
        notifyDurabilityStatusIfChanged();
      });
      hasConnectedPluginChanged = true;
    } catch {}
  }

  const runSerializedWrite = (
    key: string,
    value: unknown,
    invoke: (effectiveValue: unknown) => Promise<void>,
  ): Promise<void> => {
    // If SettingRegistry does not yet have `pluginId` in `registry.plugins`, its `set`/`upload`
    // calls `this.load(plugin).then(() => this.set(...))` re-entrantly; pass through until loaded.
    if (wrapRegistry && pluginId && registry?.plugins && !(pluginId in registry.plugins)) {
      return invoke(value);
    }
    syncFeedbackEmits = 0;
    recoveryBackoffLevel = 0;

    // Capture any pre-existing unmanaged `_saveQueue` promise BEFORE incrementing `pendingWrites`
    // so readiness stays fail-closed and this write drains it before preflight reload or save.
    watchUnmanagedPendingSave();

    // Sync from any newly loaded immutable `plugin.data.user` BEFORE computing deltas so edits
    // triggered inside `stateChanged` listeners (which fire before our `pluginChanged` slot) use
    // the exact post-load durable baseline.
    syncFromImmutablePluginData(getModel(), false);

    let failedSessionAtCall: ObservedWriteSession | undefined;
    for (const session of activeSessions) {
      if (session.saveFailures.length > 0 && session.dependentKeys.has(key)) {
        failedSessionAtCall = session;
        break;
      }
    }
    const isProvidersWrite = key === "providers" && Array.isArray(value);
    const isRoutingWrite = ROUTING_SETTINGS_KEYS.has(key);
    const isDirectReplacement = key === "__upload__" || (key === "providers" && value === undefined);

    let isModelInPlaceWrite = false;
    let submittedValue = value;
    let submittedProvidersAtCall: LocalModelProviderConfigLike[] | undefined;
    let modelIntendedDelta: ProviderDelta | undefined;
    let duplicateIdAtCall: string | undefined;
    let modelSubmittedAgainstDuplicate = false;
    let myModelDuplicateChainRoot: ModelDuplicateRepairChain | undefined;
    let inheritedModelDuplicateChain: ModelDuplicateRepairChain | undefined;

    // Direct-path (`direct-providers`, `__upload__`, `remove("providers")`) tracking:
    // capture ONLY genuinely pending predecessors at call time and resolve the exact baseline
    // at execution time once every predecessor has settled to `"succeeded"` or `"failed"`.
    let myDirectOp: PendingDirectOp | undefined;
    let directPendingPredecessors: PendingDirectOp[] = [];
    let directDurableSnapshotAtCall: LocalModelProviderConfigLike[] = [];
    let directHadVerifiedDurableAtCall = hasVerified();
    let directDurableEpochAtCall = providersDurableEpoch;

    if (isDirectReplacement) {
      myDirectOp = {
        kind: key === "__upload__" ? "upload" : "remove-providers",
        status: "pending",
      };
      pendingDirectOps.push(myDirectOp);
    }

    if (isProvidersWrite) {
      const submittedProviders = (value as LocalModelProviderConfigLike[]).map(cloneProviderEntry);
      submittedProvidersAtCall = submittedProviders;
      const modelRef = getModel() as {
        _config?: { providers?: unknown };
        _settings?: { composite?: { providers?: unknown } };
      };
      isModelInPlaceWrite =
        value === modelRef._config?.providers ||
        value === modelRef._settings?.composite?.providers;
      duplicateIdAtCall = findDuplicateProviderId(submittedProviders);
      if (duplicateIdAtCall === undefined) {
        if (isModelInPlaceWrite) {
          const ftBase = forceTransformProvidersBaseline.get(value as object);
          const baseAtCall = ftBase ?? lastModelMemoryProviders;
          if (findDuplicateProviderId(baseAtCall) === undefined) {
            modelIntendedDelta = computeProviderDelta(baseAtCall, submittedProviders);
            if (
              modelDuplicateChain &&
              modelDuplicateChain.sourceArrayRef === value
            ) {
              inheritedModelDuplicateChain = modelDuplicateChain;
            }
          } else {
            modelSubmittedAgainstDuplicate = true;
            myModelDuplicateChainRoot = {
              sourceArrayRef: value,
              hadVerifiedDurable: hasVerified(),
              durableEpoch: providersDurableEpoch,
              baseSnapshot: baseAtCall.map(cloneProviderEntry),
              rootSucceeded: false,
            };
            modelDuplicateChain = myModelDuplicateChainRoot;
          }
          if (ftBase) {
            forceTransformProvidersBaseline.set(value as object, submittedProviders);
          } else {
            lastModelMemoryProviders = submittedProviders;
          }
        } else {
          directPendingPredecessors = pendingDirectOps.filter(
            (op) => op.status === "pending",
          );
          directDurableSnapshotAtCall = (
            hasVerified()
              ? lastDurableProviders
              : lastModelMemoryProviders
          ).map(cloneProviderEntry);
          directHadVerifiedDurableAtCall = hasVerified();
          directDurableEpochAtCall = providersDurableEpoch;
          myDirectOp = {
            kind: "direct-providers",
            submittedProviders,
            executedAgainstDuplicate: false,
            status: "pending",
          };
          pendingDirectOps.push(myDirectOp);
        }
      }
      submittedValue = submittedProviders;
    }

    const myWriteId = ++nextWriteId;
    pendingWriteIds.add(myWriteId);
    pendingWrites += 1;
    clearStartupProbe();
    if (isRoutingWrite) pendingRoutingWrites += 1;
    if (key === "defaultProvider" || key === "__upload__") {
      controller.defaultProviderWriteSeq += 1;
    }
    if (key === "activeCompleterProvider" || key === "__upload__") {
      controller.completerProviderWriteSeq += 1;
    }
    if (isProvidersWrite && isModelInPlaceWrite) pendingModelProvidersWrites += 1;
    writeEpoch += 1;

    let pendingDefaultSwitch:
      | {
          readonly targetId: string;
          readonly preExistingManagers: WeakSet<object>;
          readonly ownerWriteId?: number;
        }
      | undefined;
    let defaultSwitchSucceeded = false;
    let preservePendingDefaultSwitchForRecovery = false;
    let revertedInheritedManagers = false;
    let storageSaveOrReloadFailed = false;
    // Track optimistic `defaultProvider` inheritance ONLY when in-memory `config.defaultProvider`
    // actually holds `value` (e.g. `AISettingsModel.setActiveProvider(value)`). Direct
    // `registry.set(id, "defaultProvider", value)` leaves memory untouched, so any new manager
    // constructed with `activeProvider: value` during it is an explicit per-chat override.
    if (
      key === "defaultProvider" &&
      typeof value === "string" &&
      value.length > 0 &&
      getModel().config?.[K_DEFAULT] === value
    ) {
      pendingDefaultSwitch = {
        targetId: value,
        preExistingManagers: snapshotLiveManagers(),
        ownerWriteId: myWriteId,
      };
      pendingSwitches.push(pendingDefaultSwitch);
    }
    const revertInheritedDefaultManagers = () => {
      if (!pendingDefaultSwitch || defaultSwitchSucceeded || revertedInheritedManagers) return;
      revertedInheritedManagers = true;
      const restoredDefault = hasVerified()
        ? lastDurableDefaultProvider
        : unverifiedBaselineDefaultProvider;
      if (restoredDefault === pendingDefaultSwitch.targetId) return;
      clearInheritedManagersForTarget(
        pendingDefaultSwitch.targetId,
        pendingDefaultSwitch.preExistingManagers,
        myWriteId,
        restoredDefault,
      );
    };
    const restoreMemoryOnFailure = (restoreProvidersIfUnverified: boolean): void => {
      if (hasVerified()) {
        restoreMemoryFromDurableCheckpoint(getModel());
      } else {
        restoreUnverifiedMemoryBaseline(
          getModel(),
          restoreProvidersIfUnverified && pendingModelProvidersWrites === 1,
        );
      }
      revertInheritedDefaultManagers();
    };

    // Reserve FIFO queue slot BEFORE notifying listeners so a synchronous write triggered inside
    // a durability subscriber always queues AFTER this write instead of inverting FIFO order.
    const queued = controller.enqueue(async () => {
      try {
        // Drain any pre-existing unmanaged SettingRegistry save BEFORE running preflight reload
        // or writing so a managed non-routing write can never race or overwrite an unmanaged save.
        if (unmanagedSaves.size > 0) {
          const { rejected: unmanagedRejected, hadRoutingMismatch } = await drainUnmanagedSaves();
          if (unmanagedRejected) markFailureDirty(hadRoutingMismatch);
          syncFromImmutablePluginData(getModel(), false);
          notifyDurabilityStatusIfChanged();
        }
        startedManagedOpEpoch += 1;

        if (duplicateIdAtCall !== undefined) {
          restoreMemoryOnFailure(isModelInPlaceWrite);
          const dupMsg = `Refused to persist duplicate Jupyternaut provider ID "${duplicateIdAtCall}".`;
          recordDependentFailure(key, dupMsg);
          throw new Error(dupMsg);
        }
        if (failedSessionAtCall && activeSessions.has(failedSessionAtCall)) {
          if (key === "providers" || key === "defaultProvider" || key === "activeCompleterProvider") {
            restoreMemoryOnFailure(isProvidersWrite && isModelInPlaceWrite);
          }
          throw new Error(
            `Aborted subsequent Jupyternaut setting write "${key}" after earlier save failure on "${failedSessionAtCall.saveFailures[0].key}".`,
          );
        }
        // Guard against persisting a dangling default/completer provider ID whose creation failed.
        if (
          (key === "defaultProvider" || key === "activeCompleterProvider") &&
          typeof submittedValue === "string" &&
          submittedValue.length > 0 &&
          hasVerified() &&
          !lastDurableProviders.some((p) => p?.id === submittedValue)
        ) {
          for (const session of activeSessions) {
            if (session.saveFailures.some((f) => f.key === "providers")) {
              restoreMemoryOnFailure(false);
              throw new Error(
                `Aborted dangling "${key}" write for unpersisted provider "${submittedValue}" after providers save failure.`,
              );
            }
          }
        }

        const abortManagedWrite = (msg: string): never => {
          restoreMemoryOnFailure(isProvidersWrite && isModelInPlaceWrite);
          recordDependentFailure(key, msg);
          notifyDurabilityStatusIfChanged();
          throw new Error(msg);
        };

        // Refuse to run a managed merge/save against stale in-memory raw settings while an
        // external storage save is still in flight (prevents overwriting persisted Local — Codex P1).
        if (activeExternalSaveDepth > 0) {
          storageSaveOrReloadFailed = true;
          markFailureDirty(true);
          abortManagedWrite(`Aborted Jupyternaut setting write "${key}" while an external storage save is in flight.`);
        }

        // If `plugins[id].raw` is contaminated or has not been synced with durable storage yet,
        // refuse to merge/save against it until durable reload succeeds.
        if (
          (rawContaminated || (canReload && !syncedWithDurable)) &&
          key !== "__upload__"
        ) {
          if (canReload && pluginId && origReload) {
            const epochBeforeReload = writeEpoch;
            try {
              const reloaded = await runManagedReload(pluginId);
              disposeIfPossible(reloaded);
              if (!promoteReloadIfClean(getModel(), writeEpoch === epochBeforeReload)) {
                throw new Error("External save overlapped preflight durable reload.");
              }
              notifyDurabilityStatusIfChanged();
            } catch (err) {
              storageSaveOrReloadFailed = true;
              rawContaminated = true;
              durabilityUncertain = true;
              abortManagedWrite(
                `Aborted Jupyternaut setting write "${key}" because durable settings could not be recovered after an earlier save failure: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          } else {
            durabilityUncertain = true;
            abortManagedWrite(
              `Aborted Jupyternaut setting write "${key}" while raw settings remain contaminated after an earlier save failure.`,
            );
          }
        }

        // Guard against Jupyternaut `addProvider`'s implicit first-provider `defaultProvider` write
        // selecting a provider that was concurrently converted to a remote provider before return.
        if (
          key === "defaultProvider" &&
          typeof submittedValue === "string" &&
          submittedValue.length > 0 &&
          hasVerified()
        ) {
          for (const session of activeSessions) {
            const prefix = session.blockNonLocalDefaultForPrefix;
            if (prefix && submittedValue.startsWith(prefix)) {
              const durableTarget = findUniqueProviderById(
                lastDurableProviders,
                submittedValue,
              );
              if (!durableTarget || durableTarget.provider !== BROWSER_LOCAL_PROVIDER_ID) {
                restoreMemoryOnFailure(false);
                throw new Error(
                  `Aborted implicit defaultProvider selection because "${submittedValue}" is no longer a Neurodesk Local provider.`,
                );
              }
            }
          }
        }

        let effectiveValue = submittedValue;
        if (isProvidersWrite && submittedProvidersAtCall) {
          const durableDuplicateId = findDuplicateProviderId(lastDurableProviders);
          if (isModelInPlaceWrite) {
            if (inheritedModelDuplicateChain && !inheritedModelDuplicateChain.rootSucceeded) {
              restoreMemoryOnFailure(true);
              const staleChainMsg =
                "Aborted dependent Jupyternaut providers write built on a rejected duplicate-repair baseline.";
              recordDependentFailure(key, staleChainMsg);
              throw new Error(staleChainMsg);
            }
            if (durableDuplicateId !== undefined || modelSubmittedAgainstDuplicate) {
              const root = myModelDuplicateChainRoot;
              const matchesCurrentDuplicateBaseline =
                modelSubmittedAgainstDuplicate &&
                Boolean(root) &&
                durableDuplicateId !== undefined &&
                (root!.hadVerifiedDurable
                  ? providersDurableEpoch === root!.durableEpoch
                  : deepJsonEqual(lastDurableProviders, root!.baseSnapshot) ||
                    deepJsonEqual(
                      composeProvidersWithSchemaDefaults(
                        lastDurableProviders,
                        latestRawSettings,
                      ),
                      root!.baseSnapshot,
                    ));
              if (!matchesCurrentDuplicateBaseline) {
                restoreMemoryOnFailure(true);
                const conflictMsg =
                  durableDuplicateId !== undefined
                    ? `Aborted stale Jupyternaut providers write against duplicate durable provider ID "${durableDuplicateId}".`
                    : "Aborted stale Jupyternaut duplicate-repair providers write after durable state changed.";
                recordDependentFailure(key, conflictMsg);
                throw new Error(conflictMsg);
              }
            } else if (modelIntendedDelta) {
              try {
                effectiveValue = applyProviderDelta(
                  lastDurableProviders,
                  modelIntendedDelta,
                );
              } catch (err) {
                restoreMemoryOnFailure(true);
                const msg = err instanceof Error ? err.message : String(err);
                recordDependentFailure(key, msg);
                throw err;
              }
            }
          } else {
            // Direct `providers` write: resolve baseline symmetrically from settled predecessors:
            // - Failed duplicate repairs block all dependent direct writes queued behind them.
            // - Succeeded `direct-providers` / `remove-providers` advance the baseline;
            //   succeeded `upload` preserves `directDurableSnapshotAtCall` so caller-unchanged
            //   fields never overwrite rotated credentials.
            // - Any failed `direct-providers` predecessor's attempted patch is stripped from the
            //   computed delta regardless of whether it occurred before or after an `upload`,
            //   preventing both rejected-key resurrection AND obsolete-credential overwrites.
            if (myDirectOp && myDirectOp.kind === "direct-providers") {
              myDirectOp.executedAgainstDuplicate = durableDuplicateId !== undefined;
            }
            let lastSucceededIdx = -1;
            let lastSucceededUploadIdx = -1;
            for (let i = directPendingPredecessors.length - 1; i >= 0; i--) {
              if (directPendingPredecessors[i].status === "succeeded") {
                if (lastSucceededIdx === -1) lastSucceededIdx = i;
                if (lastSucceededUploadIdx === -1 && directPendingPredecessors[i].kind === "upload") {
                  lastSucceededUploadIdx = i;
                }
                if (lastSucceededIdx !== -1 && lastSucceededUploadIdx !== -1) break;
              }
            }
            const lastSucceededOp =
              lastSucceededIdx >= 0 ? directPendingPredecessors[lastSucceededIdx] : undefined;

            const hasFailedDuplicateRepair = directPendingPredecessors.some(
              (op) =>
                op.kind === "direct-providers" &&
                op.status === "failed" &&
                op.executedAgainstDuplicate,
            );
            if (hasFailedDuplicateRepair && lastSucceededOp?.kind !== "direct-providers") {
              if (hasVerified()) {
                restoreMemoryFromDurableCheckpoint(getModel());
              }
              const staleDupMsg =
                "Aborted dependent Jupyternaut providers write built on a rejected duplicate-repair baseline.";
              recordDependentFailure(key, staleDupMsg);
              throw new Error(staleDupMsg);
            }

            let succeededBase: LocalModelProviderConfigLike[];
            if (lastSucceededOp?.kind === "direct-providers") {
              succeededBase =
                lastSucceededOp.effectiveBaselineProviders ?? lastSucceededOp.submittedProviders;
            } else if (lastSucceededOp?.kind === "remove-providers") {
              succeededBase = [];
            } else {
              succeededBase = directDurableSnapshotAtCall;
            }

            const succeededBaseHasDuplicates = findDuplicateProviderId(succeededBase) !== undefined;
            if (durableDuplicateId !== undefined || succeededBaseHasDuplicates) {
              const matchesCurrentDuplicateBaseline =
                succeededBaseHasDuplicates &&
                durableDuplicateId !== undefined &&
                !hasFailedDuplicateRepair &&
                (directHadVerifiedDurableAtCall
                  ? providersDurableEpoch === directDurableEpochAtCall
                  : deepJsonEqual(lastDurableProviders, directDurableSnapshotAtCall) ||
                    deepJsonEqual(
                      composeProvidersWithSchemaDefaults(
                        lastDurableProviders,
                        latestRawSettings,
                      ),
                      directDurableSnapshotAtCall,
                    ));
              if (!matchesCurrentDuplicateBaseline) {
                if (hasVerified()) {
                  restoreMemoryFromDurableCheckpoint(getModel());
                }
                const conflictMsg =
                  durableDuplicateId !== undefined
                    ? `Aborted stale Jupyternaut providers write against duplicate durable provider ID "${durableDuplicateId}".`
                    : "Aborted stale Jupyternaut duplicate-repair providers write after durable state changed.";
                recordDependentFailure(key, conflictMsg);
                throw new Error(conflictMsg);
              }
            } else {
              try {
                let directDelta = computeProviderDelta(succeededBase, submittedProvidersAtCall);
                for (let i = 0; i < directPendingPredecessors.length; i++) {
                  const pred = directPendingPredecessors[i];
                  const isFailedDirect =
                    pred.kind === "direct-providers" && pred.status === "failed";
                  const isSupersededPreUploadDirect =
                    pred.kind === "direct-providers" &&
                    pred.status === "succeeded" &&
                    lastSucceededUploadIdx >= 0 &&
                    i < lastSucceededUploadIdx;
                  if (!isFailedDirect && !isSupersededPreUploadDirect) continue;
                  let predBase = directDurableSnapshotAtCall;
                  for (let j = i - 1; j >= 0; j--) {
                    const earlier = directPendingPredecessors[j];
                    if (earlier.status !== "succeeded") continue;
                    if (earlier.kind === "direct-providers") {
                      predBase =
                        earlier.effectiveBaselineProviders ?? earlier.submittedProviders;
                      break;
                    }
                    if (earlier.kind === "remove-providers") {
                      predBase = [];
                      break;
                    }
                    if (earlier.kind === "upload") {
                      predBase = directDurableSnapshotAtCall;
                      break;
                    }
                  }
                  if (findDuplicateProviderId(predBase) === undefined) {
                    const supersededDelta = computeProviderDelta(predBase, pred.submittedProviders);
                    directDelta = stripPredecessorProviderDelta(
                      directDelta,
                      supersededDelta,
                      isFailedDirect ? "failed" : "superseded",
                    );
                  }
                }
                effectiveValue = applyProviderDelta(
                  lastDurableProviders,
                  directDelta,
                );
                if (myDirectOp && myDirectOp.kind === "direct-providers") {
                  try {
                    myDirectOp.effectiveBaselineProviders = applyProviderDelta(
                      succeededBase,
                      directDelta,
                    );
                  } catch {
                    myDirectOp.effectiveBaselineProviders = submittedProvidersAtCall;
                  }
                }
              } catch (err) {
                if (hasVerified()) {
                  restoreMemoryFromDurableCheckpoint(getModel());
                }
                const msg = err instanceof Error ? err.message : String(err);
                recordDependentFailure(key, msg);
                throw err;
              }
            }
          }
        }

        // `SettingRegistry._save` commits `connector.save()` BEFORE `connector.fetch()`, so an
        // in-flight or failed Local routing / completer-disabling save may ALREADY be committed
        // to durable storage while memory still shows Remote. Acquire conservative local dispatch
        // locks BEFORE `invoke` so remote dispatch is blocked throughout `connector.fetch()` and
        // stays blocked on failure until a verified storage reload confirms durable routing.
        const acquireInFlightLocalLocks = (): void => {
          const idMayBeLocal = (id: unknown): boolean => {
            if (typeof id !== "string" || id.length === 0) return false;
            return (
              isLocalIdInProviders(
                id,
                getSettingsProviders(getModel()),
                knownLocalIds,
              ) ||
              isLocalIdInProviders(
                id,
                lastDurableProviders,
                knownLocalIds,
              ) ||
              isLocalIdInProviders(
                id,
                unverifiedBaselineProviders,
                knownLocalIds,
              )
            );
          };
          const isMissingOrLocalCompleterTarget = (id: unknown): boolean => {
            if (typeof id !== "string" || id.length === 0 || idMayBeLocal(id)) return true;
            if (!getSettingsProviders(getModel()).some((p) => p?.id === id)) {
              return true;
            }
            if (
              hasVerified() &&
              !lastDurableProviders.some((p) => p?.id === id)
            ) {
              return true;
            }
            return false;
          };
          const anyUseSameTrue =
            getModel().config?.[K_USE_SAME] !== false ||
            (hasVerified()
              ? lastDurableUseSameForCompleter !== false
              : unverifiedBaselineUseSameForCompleter !== false);
          if (key === "__upload__") {
            setRoutingLocks(true);
            return;
          }
          if (key === "defaultProvider") {
            if (idMayBeLocal(effectiveValue)) {
              uncertainLocalChatLock = true;
              uncertainLocalCompletionLock = true;
            } else if (anyUseSameTrue && isMissingOrLocalCompleterTarget(effectiveValue)) {
              uncertainLocalCompletionLock = true;
            }
            return;
          }
          if (key === "activeCompleterProvider") {
            if (isMissingOrLocalCompleterTarget(effectiveValue)) {
              uncertainLocalCompletionLock = true;
            }
            return;
          }
          if (key === "useSameProviderForChatAndCompleter") {
            if (effectiveValue === false) {
              const completerCandidates: Array<string | undefined> = [
                getModel().config?.[K_COMPLETER],
                hasVerified()
                  ? lastDurableCompleterProvider
                  : unverifiedBaselineCompleterProvider,
              ];
              if (completerCandidates.some((cid) => isMissingOrLocalCompleterTarget(cid))) {
                uncertainLocalCompletionLock = true;
              }
            } else {
              const defaultCandidates: Array<string | undefined> = [
                getModel().config?.[K_DEFAULT],
                hasVerified()
                  ? lastDurableDefaultProvider
                  : unverifiedBaselineDefaultProvider,
              ];
              if (defaultCandidates.some((did) => isMissingOrLocalCompleterTarget(did))) {
                uncertainLocalCompletionLock = true;
              }
            }
            return;
          }
          if (key === "providers") {
            if (!Array.isArray(effectiveValue)) {
              uncertainLocalCompletionLock = true;
              return;
            }
            const effList = effectiveValue as ReadonlyArray<LocalModelProviderConfigLike>;
            const candidateDefaults = [
              getModel().config?.[K_DEFAULT],
              lastDurableDefaultProvider,
              unverifiedBaselineDefaultProvider,
            ];
            const candidateCompleters = [
              getModel().config?.[K_COMPLETER],
              lastDurableCompleterProvider,
              unverifiedBaselineCompleterProvider,
            ];
            if (
              candidateDefaults.some((id) =>
                isLocalIdInProviders(id, effList, knownLocalIds),
              )
            ) {
              uncertainLocalChatLock = true;
              uncertainLocalCompletionLock = true;
            }
            if (
              candidateCompleters.some((id) =>
                isLocalIdInProviders(id, effList, knownLocalIds),
              )
            ) {
              uncertainLocalCompletionLock = true;
            }
            const anyUseSameFalse =
              getModel().config?.[K_USE_SAME] === false ||
              lastDurableUseSameForCompleter === false ||
              unverifiedBaselineUseSameForCompleter === false;
            if (
              (anyUseSameFalse &&
                candidateCompleters.some(
                  (id) => typeof id === "string" && id.length > 0 && !effList.some((p) => p?.id === id),
                )) ||
              (anyUseSameTrue &&
                candidateDefaults.some(
                  (id) => typeof id === "string" && id.length > 0 && !effList.some((p) => p?.id === id),
                ))
            ) {
              uncertainLocalCompletionLock = true;
            }
          }
        };

        try {
          acquireInFlightLocalLocks();
          const extEpochBeforeInvoke = externalSaveActivityEpoch;
          const hadActiveExternalSaveBefore = activeExternalSaveDepth > 0;
          managedWriteStartExtEpoch = extEpochBeforeInvoke;
          managedLoadSuperseded = false;
          activeManagedLoadDepth += 1;
          activeManagedSaveDepth += 1;
          managedSaveConsumed = false;
          nextSaveIsManagedToken = false;
          const saveRunToken = ++nextManagedRunToken;
          activeManagedRunToken = saveRunToken;
          try {
            await invoke(effectiveValue);
          } finally {
            if (activeManagedRunToken === saveRunToken) {
              activeManagedRunToken = 0;
            }
            nextSaveIsManagedToken = false;
            managedSaveConsumed = false;
            activeManagedSaveDepth = Math.max(0, activeManagedSaveDepth - 1);
            activeManagedLoadDepth = Math.max(0, activeManagedLoadDepth - 1);
          }
          const sawExternalOrSuperseded =
            hadActiveExternalSaveBefore ||
            externalSaveActivityEpoch !== extEpochBeforeInvoke ||
            activeExternalSaveDepth > 0 ||
            managedLoadSuperseded;
          if (sawExternalOrSuperseded) {
            storageSaveOrReloadFailed = true;
            preservePendingDefaultSwitchForRecovery = true;
            pendingExternalSaveRecovery = true;
            pendingRecoveryFromSyncOnly = false;
            markFailureDirty(true);
            recordDependentFailure(
              key,
              `Concurrent external save or superseded reload overlapped Jupyternaut setting write "${key}".`,
            );
            notifyDurabilityStatusIfChanged();
          } else {
            defaultSwitchSucceeded = true;
            if (myDirectOp) myDirectOp.status = "succeeded";
            if (myModelDuplicateChainRoot) myModelDuplicateChainRoot.rootSucceeded = true;
            if (key === "__upload__") rawContaminated = false;
            if (wrapRegistry) markSyncedClean();
            captureDurableSnapshot(getModel(), key, !hasWrappedInternalLoad);
            if (hasNoPendingSaves() && !hasRawRoutingMismatch(getLatestRawSettings())) {
              setRoutingLocks(false);
              reconcileOptimisticDefaultSwitches(lastDurableDefaultProvider, true, myWriteId);
            }
          }
        } catch (err) {
          storageSaveOrReloadFailed = true;
          syncedWithDurable = false;
          dirtyAfterFailure = true;
          durabilityUncertain = true;
          if (myDirectOp) {
            myDirectOp.status = "failed";
          }
          if (hasVerified() && typeof lastDurableRaw === "string") {
            try {
              writeRawText(lastDurableRaw);
            } catch {
              rawContaminated = true;
            }
          } else if (typeof readRawText() === "string") {
            rawContaminated = true;
          }
          restoreMemoryOnFailure(isProvidersWrite && isModelInPlaceWrite);
          const msg = err instanceof Error ? err.message : String(err);
          recordDependentFailure(key, msg);
          notifyDurabilityStatusIfChanged();
          throw err;
        }
      } finally {
        if (pendingDefaultSwitch && !preservePendingDefaultSwitchForRecovery) {
          revertInheritedDefaultManagers();
          const swIdx = pendingSwitches.indexOf(pendingDefaultSwitch);
          if (swIdx !== -1) {
            pendingSwitches.splice(swIdx, 1);
          }
        }
        pendingWriteIds.delete(myWriteId);
        if (myModelDuplicateChainRoot && !myModelDuplicateChainRoot.rootSucceeded) {
          if (modelDuplicateChain === myModelDuplicateChainRoot) {
            modelDuplicateChain = undefined;
          }
        }
        if (myDirectOp && myDirectOp.status === "pending") {
          myDirectOp.status = "failed";
          if (
            myDirectOp.kind === "direct-providers" &&
            !myDirectOp.executedAgainstDuplicate &&
            (findDuplicateProviderId(lastDurableProviders) !== undefined ||
              findDuplicateProviderId(directDurableSnapshotAtCall) !== undefined)
          ) {
            myDirectOp.executedAgainstDuplicate = true;
          }
        }
        if (
          pendingDirectOps.length > 0 &&
          pendingDirectOps.every((op) => op.status !== "pending")
        ) {
          pendingDirectOps.length = 0;
        }
        pendingWrites = Math.max(0, pendingWrites - 1);
        if (isRoutingWrite) {
          pendingRoutingWrites = Math.max(0, pendingRoutingWrites - 1);
        }
        if (isProvidersWrite && isModelInPlaceWrite) {
          pendingModelProvidersWrites = Math.max(
            0,
            pendingModelProvidersWrites - 1,
          );
          if (pendingModelProvidersWrites === 0) {
            modelDuplicateChain = undefined;
          }
        }
        if (
          canStartupProbe &&
          !hasVerified() &&
          !storageSaveOrReloadFailed &&
          pendingWrites === 0 &&
          hasNoPendingSaves() &&
          !unmanagedSawRoutingSave &&
          !startupProbePending
        ) {
          runReadOnlyDurableVerificationProbe({ allowPromoteClean: true, isStartup: true });
        }
        if (
          pendingWrites === 0 &&
          activeManagedLoadDepth === 0 &&
          pendingUnownedSwitchCleanupExtEpoch !== undefined
        ) {
          scheduleUnownedSwitchCleanup(pendingUnownedSwitchCleanupExtEpoch);
        }
        drainPendingExternalRecovery();
        notifyDurabilityStatusIfChanged();
      }
    });
    notifyDurabilityStatusIfChanged();
    return queued;
  };

  if (wrapRegistry && registry && pluginId) {
    const origSet = registry.set!;
    registry.set = (targetPlugin: string, key: string, value: unknown) => {
      if (targetPlugin !== pluginId) {
        return origSet.call(registry, targetPlugin, key, value);
      }
      return runSerializedWrite(key, value, (eff) => origSet.call(registry, targetPlugin, key, eff));
    };
    if (typeof registry.remove === "function") {
      const origRemove = registry.remove;
      registry.remove = (targetPlugin: string, key: string) => {
        if (targetPlugin !== pluginId) {
          return origRemove.call(registry, targetPlugin, key);
        }
        return runSerializedWrite(key, undefined, () => origRemove.call(registry, targetPlugin, key));
      };
    }
    if (typeof registry.upload === "function") {
      const origUpload = registry.upload;
      registry.upload = (targetPlugin: string, raw: string) => {
        if (targetPlugin !== pluginId) {
          return origUpload.call(registry, targetPlugin, raw);
        }
        return runSerializedWrite("__upload__", raw, (eff) =>
          origUpload.call(registry, targetPlugin, eff as string),
        );
      };
    }
    const trustedLoadMeta = new WeakMap<
      object,
      {
        readonly isManaged: boolean;
        readonly managedRunToken: number;
        readonly fetchSeq: number;
        readonly saveCommitEpoch: number;
        readonly extEpoch: number;
        readonly settleEpoch: number;
        readonly managedOpEpoch: number;
      }
    >();
    const forceTransformPayloads = new WeakSet<object>();
    const forceTransformMeta = new WeakMap<
      object,
      { readonly startEpoch: number; readonly preExistingManagers: WeakSet<object> }
    >();
    let internalLoadChain: Promise<void> = Promise.resolve();
    const runSerializedInternalLoad = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = internalLoadChain.catch(() => {}).then(fn);
      internalLoadChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };
    let hasWrappedConnectorFetch = false;
    if (typeof registry.load === "function") {
      const origLoad = registry.load.bind(registry);
      registry.load = async (targetPlugin: string, forceTransform?: boolean) => {
        if (
          targetPlugin === pluginId &&
          forceTransform === true &&
          Boolean(registry.plugins?.[pluginId])
        ) {
          // Wait only for any actively executing internal `_load` microtask (never blocking on
          // paused `connector.save()` / `connector.fetch()` on `queue`).
          await internalLoadChain.catch(() => {});
          const existingPlugin = registry.plugins?.[pluginId];
          if (existingPlugin && typeof existingPlugin === "object") {
            forceTransformMeta.set(existingPlugin as object, {
              startEpoch: storagePluginReplaceEpoch,
              preExistingManagers: snapshotLiveManagers(),
            });
          }
          return origLoad(targetPlugin, forceTransform);
        }
        return origLoad(targetPlugin, forceTransform);
      };
    }
    let inRegistryValidateSync = false;
    if (typeof registry._validate === "function") {
      const origValidate = registry._validate.bind(registry);
      registry._validate = (plugin: unknown) => {
        inRegistryValidateSync = true;
        try {
          return origValidate(plugin);
        } finally {
          inRegistryValidateSync = false;
        }
      };
    }
    if (typeof registry._validateData === "function") {
      hasWrappedValidateData = true;
      const origValidateData = registry._validateData.bind(registry);
      registry._validateData = (plugin: { id?: string; raw?: string }) => {
        const res = origValidateData(plugin);
        if (!inRegistryValidateSync && plugin?.id === pluginId && activeManagedSaveDepth > 0) {
          nextSaveIsManagedToken = true;
          queueMicrotask(() => {
            nextSaveIsManagedToken = false;
          });
        }
        return res;
      };
    }
    if (registry.connector && typeof registry.connector.save === "function") {
      const origConnectorSave = registry.connector.save.bind(registry.connector);
      registry.connector.save = async (targetPlugin: string, raw: string) => {
        const matchesManagedSave =
          targetPlugin === pluginId &&
          activeManagedSaveDepth > 0 &&
          !managedSaveConsumed &&
          (hasWrappedValidateData
            ? nextSaveIsManagedToken
            : readRawText() === undefined || raw === readRawText());
        if (matchesManagedSave) {
          nextSaveIsManagedToken = false;
          managedSaveConsumed = true;
          if (activeExternalSaveDepth > 0 || externalSaveActivityEpoch !== managedWriteStartExtEpoch) {
            throw new Error(
              `Aborted Jupyternaut setting write for ${pluginId} because an external storage save overlapped.`,
            );
          }
        }
        const isExternalSave = targetPlugin === pluginId && !matchesManagedSave;
        const externalSaveNeedsLock = (): boolean =>
          rawTextHasRoutingMismatch(latestRawSettings, raw) ||
          pendingWrites > 0 ||
          activeManagedLoadDepth > 0;
        let saveP: Promise<void> | undefined;
        let saveSucceeded = false;
        let startedSyncOnStack = false;
        if (isExternalSave) {
          pendingUnwrappedReloadExtEpoch = undefined;
          pendingUnownedSwitchCleanupExtEpoch = undefined;
          lastExternalSaveStartAt = nowMs();
          startedSyncOnStack = inRecoveryReloadDepth > 0 && inSyncPluginChangedEmitDepth > 0;
          if (!startedSyncOnStack) {
            syncFeedbackEmits = 0;
          }
          externalSaveActivityEpoch += 1;
          activeExternalSaveDepth += 1;
          if (externalSaveNeedsLock()) {
            if (unmanagedSaves.size > 0 || (pendingWrites === 0 && hasPendingRegistrySave())) {
              unmanagedSawRoutingSave = true;
            }
            setRoutingLocks(true);
            durabilityUncertain = true;
            trackStaleDefaultDuringRecovery();
            notifyDurabilityStatusIfChanged();
          }
        }
        let res: void;
        try {
          saveP = Promise.resolve(origConnectorSave(targetPlugin, raw));
          if (isExternalSave) {
            activeExternalSaves.add(saveP);
          }
          res = await saveP;
          saveSucceeded = true;
        } finally {
          if (isExternalSave) {
            if (saveP) activeExternalSaves.delete(saveP);
            activeExternalSaveDepth = Math.max(0, activeExternalSaveDepth - 1);
            // Advance epochs on EVERY settlement (including rejection, since a connector may
            // persist to durable storage before rejecting — Codex R37 P0-4).
            externalSaveActivityEpoch += 1;
            storageSaveCommitEpoch += 1;
            storageFetchSeq += 1;
            lastCommittedFetchSeq = Math.max(lastCommittedFetchSeq, storageFetchSeq);
            syncedWithDurable = false;
            durabilityUncertain = true;
            if (!saveSucceeded || externalSaveNeedsLock()) {
              setRoutingLocks(true);
              trackStaleDefaultDuringRecovery();
            }
            notifyDurabilityStatusIfChanged();
            scheduleExternalSaveRecovery(false, startedSyncOnStack);
          }
        }
        if (targetPlugin === pluginId && !isExternalSave) {
          storageSaveCommitEpoch += 1;
          storageFetchSeq += 1;
          lastCommittedFetchSeq = Math.max(lastCommittedFetchSeq, storageFetchSeq);
        }
        return res;
      };
    }
    if (registry.connector && typeof registry.connector.fetch === "function") {
      hasWrappedConnectorFetch = true;
      const origConnectorFetch = registry.connector.fetch.bind(registry.connector);
      origConnectorFetchBound = origConnectorFetch;
      registry.connector.fetch = async (targetPlugin: string) => {
        if (targetPlugin !== pluginId) {
          return origConnectorFetch(targetPlugin);
        }
        const isManaged = activeManagedRunToken !== 0;
        const initiatedTrusted =
          isManaged ||
          unmanagedSaves.size > 0 ||
          hasPendingRegistrySave();
        const fetchSeq = ++storageFetchSeq;
        if (isManaged) {
          currentManagedAttemptMaxSeq = Math.max(currentManagedAttemptMaxSeq, fetchSeq);
        }
        const fetchMeta = {
          isManaged,
          managedRunToken: isManaged ? activeManagedRunToken : 0,
          fetchSeq,
          saveCommitEpoch: storageSaveCommitEpoch,
          extEpoch: externalSaveActivityEpoch,
          settleEpoch: unmanagedSettlementEpoch,
          managedOpEpoch: startedManagedOpEpoch,
        };
        const fetched = await origConnectorFetch(targetPlugin);
        if (initiatedTrusted && fetched && typeof fetched === "object") {
          trustedLoadMeta.set(fetched as object, fetchMeta);
        }
        return fetched;
      };
    }
    if (typeof registry._transform === "function") {
      const origTransform = registry._transform.bind(registry);
      registry._transform = async (phase: string, plugin: unknown) => {
        const isForceInput =
          phase === "fetch" &&
          Boolean(
            plugin &&
              typeof plugin === "object" &&
              (plugin as { id?: unknown }).id === pluginId &&
              plugin === registry.plugins?.[pluginId],
          );
        const ftMetaAtStart = isForceInput
          ? (forceTransformMeta.get(plugin as object) ?? {
              startEpoch: storagePluginReplaceEpoch,
              preExistingManagers: snapshotLiveManagers(),
            })
          : undefined;
        const fetchMeta =
          phase === "fetch" &&
          !isForceInput &&
          plugin &&
          typeof plugin === "object" &&
          (plugin as { id?: unknown }).id === pluginId
            ? trustedLoadMeta.get(plugin as object)
            : undefined;
        const transformed = await origTransform(phase, plugin);
        if (isForceInput && ftMetaAtStart && transformed && typeof transformed === "object") {
          forceTransformPayloads.add(transformed as object);
          forceTransformMeta.set(transformed as object, ftMetaAtStart);
        } else if (fetchMeta && transformed && typeof transformed === "object") {
          trustedLoadMeta.set(transformed as object, fetchMeta);
        }
        return transformed;
      };
    }
    if (typeof registry._load === "function") {
      hasWrappedInternalLoad = true;
      const origInternalLoad = registry._load.bind(registry);
      const commitStorageBackedLoad = (
        payload: {
          id?: string;
          raw?: string;
          data?: PluginDataSnapshot;
          schema?: Record<string, unknown>;
        },
        shouldCommit?: () => boolean,
        commitFetchSeq?: number,
        postValidateCheck?: () => boolean,
        managedCommitToken?: number,
      ): Promise<boolean> =>
        runSerializedInternalLoad(async () => {
          // Re-check epoch/active guards INSIDE the serialized internal-load chain so a stale
          // replacement or concurrent pre-install reload can never overwrite a newer Local commit
          // or a newer durable verification probe.
          if (shouldCommit && !shouldCommit()) return false;
          const saveCommitEpochAtStart = storageSaveCommitEpoch;
          const effectiveSeq = commitFetchSeq ?? ++storageFetchSeq;
          const prevCommittedSeq = lastCommittedFetchSeq;
          const prevStorageLoadSeq = lastStorageLoadSeq;
          const nextCommittedSeq = Math.max(prevCommittedSeq, effectiveSeq);
          const nextStorageLoadSeq = Math.max(prevStorageLoadSeq, effectiveSeq);
          lastCommittedFetchSeq = nextCommittedSeq;
          lastStorageLoadSeq = nextStorageLoadSeq;
          try {
            await origInternalLoad(payload);
          } catch (err) {
            if (
              lastCommittedFetchSeq === nextCommittedSeq &&
              storageSaveCommitEpoch === saveCommitEpochAtStart
            ) {
              lastCommittedFetchSeq = prevCommittedSeq;
            }
            if (
              lastStorageLoadSeq === nextStorageLoadSeq &&
              storageSaveCommitEpoch === saveCommitEpochAtStart
            ) {
              lastStorageLoadSeq = prevStorageLoadSeq;
            }
            throw err;
          }
          // If a concurrent durable save committed OR managed ownership expired while
          // `origInternalLoad` / `_validate` was awaiting, this payload is stale: never mark
          // it verified and force a fresh retry / fail-closed state.
          if (
            storageSaveCommitEpoch !== saveCommitEpochAtStart ||
            (postValidateCheck && !postValidateCheck())
          ) {
            if (lastStorageLoadSeq === nextStorageLoadSeq) {
              lastStorageLoadSeq = prevStorageLoadSeq;
            }
            markFailureDirty(true);
            const staleData = payload.data ?? registry.plugins?.[pluginId]?.data;
            const staleProviders = Array.isArray(staleData?.composite?.providers)
              ? (staleData.composite.providers as ReadonlyArray<LocalModelProviderConfigLike>)
              : Array.isArray(staleData?.user?.providers)
                ? (staleData.user.providers as ReadonlyArray<LocalModelProviderConfigLike>)
                : undefined;
            trackStaleDefaultDuringRecovery(
              staleData?.composite?.[K_DEFAULT] ?? staleData?.user?.[K_DEFAULT],
              staleProviders,
            );
            notifyDurabilityStatusIfChanged();
            return false;
          }
          if (managedCommitToken) {
            activeManagedCommittedToken = managedCommitToken;
          }
          storagePluginReplaceEpoch += 1;
          const currentPlugin = registry.plugins?.[pluginId];
          const loadedData = payload.data ?? currentPlugin?.data;
          if (inRecoveryReloadDepth > 0) {
            recordRecoveryEmit();
          }
          // Snapshot live managers BEFORE `pluginChanged` / `stateChanged` fires even on successful
          // validation so an implicit manager created in `stateChanged` is tracked if an external
          // save supersedes this load before `pluginChanged` completes (Codex R39 P0-2).
          const loadedDefault =
            loadedData?.composite?.[K_DEFAULT] ?? loadedData?.user?.[K_DEFAULT];
          const loadedProviders = Array.isArray(loadedData?.composite?.providers)
            ? (loadedData.composite.providers as ReadonlyArray<LocalModelProviderConfigLike>)
            : Array.isArray(loadedData?.user?.providers)
              ? (loadedData.user.providers as ReadonlyArray<LocalModelProviderConfigLike>)
              : undefined;
          if (typeof loadedDefault === "string" && loadedDefault.length > 0) {
            trackStaleDefaultDuringRecovery(loadedDefault, loadedProviders);
          }
          if (
            loadedData &&
            typeof loadedData === "object" &&
            !forceTransformResultData.has(loadedData) &&
            (!payload.data || loadedData === payload.data || currentPlugin?.raw === payload.raw)
          ) {
            verifiedStoragePluginData.set(loadedData, externalSaveActivityEpoch);
            lastVerifiedStorageData = loadedData;
            lastVerifiedStorageRaw = currentPlugin?.raw ?? payload.raw;
          }
          return true;
        });
      registry._load = async (data: {
        id?: string;
        raw?: string;
        data?: PluginDataSnapshot;
        schema?: Record<string, unknown>;
      }) => {
        const isTargetPlugin = data?.id === pluginId;
        const isForceTransformOfExisting =
          isTargetPlugin &&
          (data === registry.plugins?.[pluginId] ||
            Boolean(data && typeof data === "object" && forceTransformPayloads.has(data as object)));
        if (isForceTransformOfExisting && data && typeof data === "object") {
          forceTransformPayloads.delete(data as object);
        }
        const fetchMeta =
          data && typeof data === "object" ? trustedLoadMeta.get(data as object) : undefined;
        if (fetchMeta && data && typeof data === "object") {
          trustedLoadMeta.delete(data as object);
        }
        const isTrustedPayload = Boolean(
          fetchMeta &&
            (!fetchMeta.isManaged ||
              (fetchMeta.managedRunToken !== 0 &&
                fetchMeta.managedRunToken === activeManagedRunToken)),
        );
        const pluginAlreadyLoaded = Boolean(registry.plugins?.[pluginId]);
        const shouldIntercept = hasWrappedConnectorFetch
          ? isTargetPlugin &&
            pluginAlreadyLoaded &&
            !isForceTransformOfExisting &&
            !isTrustedPayload
          : isTargetPlugin &&
            pluginAlreadyLoaded &&
            !isForceTransformOfExisting &&
            activeManagedLoadDepth === 0 &&
            hasNoPendingSaves();
        const hasUnmanagedSaveInFlight =
          drainingUnmanagedSaves ||
          unmanagedSaves.size > 0 ||
          (pendingWrites === 0 && hasPendingRegistrySave());
        const saveCommitEpochStart = storageSaveCommitEpoch;
        const loadEpochStart = unmanagedSettlementEpoch;
        const managedOpEpochStart = startedManagedOpEpoch;
        const runFreshLoad = async (unserialized: boolean) => {
          if (!unserialized) {
            activeManagedLoadDepth += 1;
          }
          let lastAttemptFetchSeq = 0;
          let loadFailed = false;
          try {
            const fetchFn =
              origConnectorFetchBound ?? registry.connector?.fetch?.bind(registry.connector);
            if (typeof fetchFn === "function") {
              const maxAttempts = unserialized ? 1 : 4;
              for (let attempt = 0; attempt < maxAttempts; attempt++) {
                const attemptSaveCommitEpoch = storageSaveCommitEpoch;
                const attemptExtEpoch = externalSaveActivityEpoch;
                const freshFetchSeq = ++storageFetchSeq;
                lastAttemptFetchSeq = freshFetchSeq;
                if (!unserialized) {
                  latestManagedLoadFetchSeq = Math.max(latestManagedLoadFetchSeq, freshFetchSeq);
                }
                const fresh = await fetchFn(pluginId);
                if (fresh === undefined) {
                  throw new Error(`Could not fetch fresh settings for ${pluginId}.`);
                }
                const transformed =
                  typeof registry._transform === "function"
                    ? await registry._transform("fetch", fresh)
                    : fresh;
                if (transformed && typeof transformed === "object") {
                  trustedLoadMeta.delete(transformed as object);
                }
                if (unserialized) {
                  const stillValid = () =>
                    freshFetchSeq >= latestProbeFetchSeq &&
                    freshFetchSeq > lastCommittedFetchSeq &&
                    storageSaveCommitEpoch === saveCommitEpochStart &&
                    unmanagedSettlementEpoch === loadEpochStart &&
                    startedManagedOpEpoch === managedOpEpochStart &&
                    activeManagedLoadDepth === 0;
                  if (!stillValid()) {
                    return;
                  }
                  await commitStorageBackedLoad(
                    transformed as {
                      id?: string;
                      raw?: string;
                      data?: PluginDataSnapshot;
                      schema?: Record<string, unknown>;
                    },
                    stillValid,
                    freshFetchSeq,
                  );
                  return;
                }
                const stillNewestRead = () =>
                  storageSaveCommitEpoch === attemptSaveCommitEpoch &&
                  externalSaveActivityEpoch === attemptExtEpoch &&
                  activeExternalSaveDepth === 0 &&
                  freshFetchSeq >= latestProbeFetchSeq &&
                  freshFetchSeq > lastCommittedFetchSeq;
                if (!stillNewestRead()) {
                  setRoutingLocks(true);
                  continue;
                }
                const committed = await commitStorageBackedLoad(
                  transformed as {
                    id?: string;
                    raw?: string;
                    data?: PluginDataSnapshot;
                    schema?: Record<string, unknown>;
                  },
                  stillNewestRead,
                  freshFetchSeq,
                  () =>
                    externalSaveActivityEpoch === attemptExtEpoch &&
                    activeExternalSaveDepth === 0,
                );
                if (!committed) {
                  setRoutingLocks(true);
                  continue;
                }
                if (
                  !hasRawRoutingMismatch(latestRawSettings) &&
                  storageSaveCommitEpoch === attemptSaveCommitEpoch &&
                  externalSaveActivityEpoch === attemptExtEpoch &&
                  activeExternalSaveDepth === 0 &&
                  latestProbeFetchSeq <= lastCommittedFetchSeq
                ) {
                  markSyncedClean({ clearLocks: true });
                  if (hasConnectedPluginChanged) {
                    pendingUnwrappedReloadExtEpoch = attemptExtEpoch;
                  } else {
                    reconcileOptimisticDefaultSwitches(lastDurableDefaultProvider, true);
                    notifyDurabilityStatusIfChanged();
                  }
                }
                return;
              }
              throw new Error(
                `Durable replacement reload for ${pluginId} was repeatedly superseded by newer storage reads.`,
              );
            } else if (origReload) {
              await origReload(pluginId);
            } else {
              await commitStorageBackedLoad(data);
            }
          } catch (err) {
            pendingUnwrappedReloadExtEpoch = undefined;
            loadFailed = true;
            if (!unserialized) {
              if (lastAttemptFetchSeq > 0) {
                lastFailedReloadSeq = Math.max(lastFailedReloadSeq, lastAttemptFetchSeq);
              }
              if (shouldMarkReloadFailureDirty(lastAttemptFetchSeq)) {
                markFailureDirty(true);
                notifyDurabilityStatusIfChanged();
              }
            }
            throw err;
          } finally {
            if (!unserialized) {
              activeManagedLoadDepth = Math.max(0, activeManagedLoadDepth - 1);
              drainPendingExternalRecovery(loadFailed);
            }
          }
        };
        if (shouldIntercept) {
          if (hasUnmanagedSaveInFlight) {
            return runFreshLoad(true);
          }
          return controller.enqueue(() => runFreshLoad(false));
        }
        if (isTargetPlugin && !isForceTransformOfExisting) {
          const isManagedPayload = Boolean(fetchMeta?.isManaged);
          const guardCommit = fetchMeta
            ? isManagedPayload
              ? () =>
                  fetchMeta.managedRunToken !== 0 &&
                  fetchMeta.managedRunToken === activeManagedRunToken &&
                  activeManagedCommittedToken !== fetchMeta.managedRunToken &&
                  fetchMeta.saveCommitEpoch === storageSaveCommitEpoch &&
                  fetchMeta.extEpoch === externalSaveActivityEpoch &&
                  activeExternalSaveDepth === 0 &&
                  fetchMeta.fetchSeq >= latestProbeFetchSeq &&
                  fetchMeta.fetchSeq > lastCommittedFetchSeq
              : () =>
                  fetchMeta.fetchSeq >= latestProbeFetchSeq &&
                  fetchMeta.fetchSeq > lastCommittedFetchSeq &&
                  storageSaveCommitEpoch === fetchMeta.saveCommitEpoch &&
                  fetchMeta.extEpoch === externalSaveActivityEpoch &&
                  activeExternalSaveDepth === 0 &&
                  unmanagedSettlementEpoch === fetchMeta.settleEpoch &&
                  startedManagedOpEpoch === fetchMeta.managedOpEpoch &&
                  activeManagedLoadDepth === 0
            : undefined;
          const postValidateManaged =
            isManagedPayload && fetchMeta
              ? () =>
                  fetchMeta.managedRunToken !== 0 &&
                  fetchMeta.managedRunToken === activeManagedRunToken &&
                  activeManagedCommittedToken !== fetchMeta.managedRunToken &&
                  fetchMeta.extEpoch === externalSaveActivityEpoch &&
                  activeExternalSaveDepth === 0
              : undefined;
          return commitStorageBackedLoad(
            data,
            guardCommit,
            fetchMeta?.fetchSeq,
            postValidateManaged,
            isManagedPayload ? fetchMeta?.managedRunToken : undefined,
          ).then((committed) => {
            if (!committed && isManagedPayload && fetchMeta) {
              if (fetchMeta.managedRunToken === activeManagedRunToken) {
                managedLoadSuperseded = true;
                markFailureDirty(true);
                trackStaleDefaultDuringRecovery(
                  data.data?.composite?.[K_DEFAULT] ??
                    registry.plugins?.[pluginId]?.data?.composite?.[K_DEFAULT],
                );
                notifyDurabilityStatusIfChanged();
              } else {
                return controller.enqueue(() => runFreshLoad(false));
              }
            }
          });
        }
        if (isForceTransformOfExisting) {
          const ftMeta =
            data && typeof data === "object" ? forceTransformMeta.get(data as object) : undefined;
          return runSerializedInternalLoad(async () => {
            // Only discard when a storage-backed load actually replaced `registry.plugins[pluginId]`
            // (never leaving the live `plugins[pluginId].data` blank after `origLoad` cleared it).
            if (
              data !== registry.plugins?.[pluginId] &&
              (!ftMeta || ftMeta.startEpoch !== storagePluginReplaceEpoch)
            ) {
              return;
            }
            await origInternalLoad(data);
            const ftData = data.data ?? registry.plugins?.[pluginId]?.data;
            if (ftData && typeof ftData === "object") {
              forceTransformResultData.add(ftData);
              const ftProviders = ftData.composite?.providers;
              if (Array.isArray(ftProviders)) {
                forceTransformProvidersBaseline.set(
                  ftProviders,
                  (ftProviders as LocalModelProviderConfigLike[]).map(cloneProviderEntry),
                );
              }
              // Record optimistic `defaultProvider` BEFORE `origLoad` emits `pluginChanged` /
              // `stateChanged` so managers constructed inside `stateChanged` are immediately guarded.
              const ftDefault = ftData.composite?.[K_DEFAULT];
              const durableRef = hasVerified()
                ? lastDurableDefaultProvider
                : unverifiedBaselineDefaultProvider;
              if (
                typeof ftDefault === "string" &&
                ftDefault.length > 0 &&
                ftDefault !== durableRef
              ) {
                pendingSwitches.push({
                  targetId: ftDefault,
                  preExistingManagers: ftMeta?.preExistingManagers ?? snapshotLiveManagers(),
                });
              }
            }
            // Retry startup verification once `load(id, true)` repopulates `data.user` so a clean
            // force-transform in flight during guard installation never leaves locks stuck.
            if (
              canStartupProbe &&
              !hasVerified() &&
              pendingWrites === 0 &&
              hasNoPendingSaves() &&
              !unmanagedSawRoutingSave
            ) {
              runReadOnlyDurableVerificationProbe({ allowPromoteClean: true, isStartup: true });
            }
          });
        }
        return origInternalLoad(data);
      };
    }
    if (origReload) {
      // Serialize target-plugin reloads through the controller's FIFO queue so an older paused
      // reload can never fetch a stale snapshot and overwrite a newer activation or remote switch.
      registry.reload = (targetPlugin: string) => {
        if (targetPlugin !== pluginId) {
          return origReload(targetPlugin);
        }
        syncFeedbackEmits = 0;
        recoveryBackoffLevel = 0;
        watchUnmanagedPendingSave();
        pendingWrites += 1;
        pendingRoutingWrites += 1;
        writeEpoch += 1;
        const queued = controller.enqueue(async () => {
          let reloadThrew = false;
          try {
            if (unmanagedSaves.size > 0) {
              const { rejected: unmanagedRejected, hadRoutingMismatch } =
                await drainUnmanagedSaves();
              if (unmanagedRejected) markFailureDirty(hadRoutingMismatch);
            }
            startedManagedOpEpoch += 1;
            const epochBeforeReload = writeEpoch;
            const res = await runManagedReload(targetPlugin);
            promoteReloadIfClean(
              getModel(),
              writeEpoch === epochBeforeReload,
              true,
            );
            return res;
          } catch (err) {
            reloadThrew = true;
            if (!syncedWithDurable || shouldMarkReloadFailureDirty(lastManagedReloadAttemptSeq)) {
              durabilityUncertain = true;
              notifyDurabilityStatusIfChanged();
            }
            throw err;
          } finally {
            pendingWrites = Math.max(0, pendingWrites - 1);
            pendingRoutingWrites = Math.max(0, pendingRoutingWrites - 1);
            drainPendingExternalRecovery(reloadThrew);
            notifyDurabilityStatusIfChanged();
          }
        });
        clearStartupProbe(queued);
        notifyDurabilityStatusIfChanged();
        return queued;
      };
    }
    REGISTRY_CONTROLLERS.get(registry)!.set(pluginId, controller);
  } else if (wrapRaw && rawSettings) {
    const origSet = rawSettings.set!;
    rawSettings.set = (key: string, value: unknown) =>
      runSerializedWrite(key, value, (eff) => origSet.call(rawSettings, key, eff));
    if (typeof rawSettings.remove === "function") {
      const origRemove = rawSettings.remove;
      rawSettings.remove = (key: string) =>
        runSerializedWrite(key, undefined, () => origRemove.call(rawSettings, key));
    }
    RAW_SETTINGS_CONTROLLERS.set(rawSettings, controller);
  }

  watchUnmanagedPendingSave();
  if (
    canStartupProbe &&
    unmanagedSaves.size === 0 &&
    !hasPendingRegistrySave()
  ) {
    runReadOnlyDurableVerificationProbe({ allowPromoteClean: true, isStartup: true });
  }

  controller.quiesceAndCheckpoint = async (model: LocalModelSettingsModelLike): Promise<void> => {
    latestSettingsModel = model;
    latestRawSettings = model._settings as ObservableRawSettings | null | undefined;
    // Loop until every real write accepted before or during checkpoint reload AND any pre-existing
    // SettingRegistry._saveQueue entry have settled (keyed on `writeEpoch` + `hasPendingWrites`
    // so two concurrent `quiesceAndCheckpoint` calls never ping-pong each other).
    while (true) {
      let epochAtTurnEnd = 0;
      await controller.enqueue(async () => {
        const { rejected: preExistingRejected, hadRoutingMismatch } = await drainUnmanagedSaves();
        if (preExistingRejected) markFailureDirty(hadRoutingMismatch);
        startedManagedOpEpoch += 1;
        const recoveryMandatory =
          preExistingRejected ||
          dirtyAfterFailure ||
          rawContaminated ||
          (canReload && !syncedWithDurable);
        if (recoveryMandatory) {
          if (canReload && pluginId && origReload) {
            const epochBeforeReload = writeEpoch;
            try {
              const reloaded = await runManagedReload(pluginId);
              disposeIfPossible(reloaded);
              promoteReloadIfClean(model, writeEpoch === epochBeforeReload);
              notifyDurabilityStatusIfChanged();
            } catch (err) {
              // Never promote unverified or dirty `raw` into a durable checkpoint when durable
              // reload fails, unless a newer verification probe already verified clean state.
              if (!syncedWithDurable || shouldMarkReloadFailureDirty(lastManagedReloadAttemptSeq)) {
                rawContaminated = true;
                durabilityUncertain = true;
                notifyDurabilityStatusIfChanged();
              }
              throw new Error(
                `Failed to reload durable Jupyternaut settings after an earlier save failure: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          } else if (
            dirtyAfterFailure &&
            !rawContaminated &&
            hasVerified()
          ) {
            // Lightweight mock without `registry.reload`: restore composite & config from our last
            // durable checkpoint before taking any new mutations.
            if (typeof lastDurableRaw === "string") {
              try {
                writeRawText(lastDurableRaw);
              } catch {}
            }
            restoreMemoryFromDurableCheckpoint(model);
            dirtyAfterFailure = false;
            durabilityUncertain = false;
            syncedWithDurable = true;
            notifyDurabilityStatusIfChanged();
          } else if (preExistingRejected || rawContaminated) {
            notifyDurabilityStatusIfChanged();
            throw new Error(
              "Cannot recover durable Jupyternaut settings after an earlier rejected save (SettingRegistry.reload unavailable).",
            );
          }
        } else if (!hasVerified()) {
          captureDurableSnapshot(model, undefined, true);
        } else {
          // Already synced: only absorb a brand-new immutable `plugin.data`, never re-read
          // mutable `composite` (which may hold queued, unpersisted in-memory edits).
          syncFromImmutablePluginData(model, false);
        }
        epochAtTurnEnd = writeEpoch;
      });
      if (
        writeEpoch === epochAtTurnEnd &&
        !controller.hasPendingWrites()
      ) {
        break;
      }
    }
  };

  controller.drainQueuedWrites = async (): Promise<void> => {
    while (true) {
      const q = queue;
      const pendingReg = pluginId ? registry?._saveQueue?.get(pluginId) : undefined;
      await q.catch(() => {});
      if (pendingReg) {
        await pendingReg.catch(() => {});
      }
      const nextPendingReg = pluginId ? registry?._saveQueue?.get(pluginId) : undefined;
      if (
        queue === q &&
        pendingWrites === 0 &&
        unmanagedSaves.size === 0 &&
        (!nextPendingReg || nextPendingReg === pendingReg)
      ) {
        break;
      }
    }
  };

  controller.rollback = async (model: LocalModelSettingsModelLike): Promise<void> => {
    latestSettingsModel = model;
    latestRawSettings = model._settings as ObservableRawSettings | null | undefined;
    await controller.enqueue(async () => {
      if (hasVerified() && typeof lastDurableRaw === "string") {
        try {
          writeRawText(lastDurableRaw);
        } catch {}
      }
      if (canReload && pluginId && origReload) {
        const epochBeforeReload = writeEpoch;
        try {
          const reloaded = await runManagedReload(pluginId);
          disposeIfPossible(reloaded);
          promoteReloadIfClean(model, writeEpoch === epochBeforeReload);
          notifyDurabilityStatusIfChanged();
          return;
        } catch {
          // Fall through to full durable-checkpoint restoration if reload also fails.
        }
      }

      if (hasVerified()) {
        restoreMemoryFromDurableCheckpoint(model);
        if (!rawContaminated && !canReload) markSyncedClean();
        notifyDurabilityStatusIfChanged();
      }
    });
  };

  return controller;
}

/**
 * Installs the persistent durability controller on `settingsModel`'s underlying `SettingRegistry`
 * as soon as `_settings` is available (immediately if already loaded, or on the next `stateChanged`
 * emission after async `_initSettings()` completes), so fresh sessions that never ran local
 * activation or model sync still fail closed during paused or failed direct routing writes.
 */
export function installPluginSettingsDurabilityObserver(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
): void {
  if (!settingsModel || typeof settingsModel !== "object") return;
  const tryInstall = (): boolean => {
    const rs = settingsModel._settings as ObservableRawSettings | null | undefined;
    if (!rs || typeof rs !== "object") return false;
    const pluginId = rs.id ?? rs.plugin?.id;
    const registry = rs.registry ?? null;
    const observable =
      Boolean(pluginId && registry && typeof registry.set === "function") ||
      typeof rs.set === "function";
    if (!observable) return true;
    const controller = ensurePluginSettingsController(settingsModel);
    controller.watchUnmanagedPendingSave();
    return true;
  };
  if (tryInstall()) return;
  if (OBSERVED_SETTINGS_MODELS.has(settingsModel)) return;
  OBSERVED_SETTINGS_MODELS.add(settingsModel);
  const stateChanged = (
    settingsModel as {
      stateChanged?: {
        connect?: (slot: () => void) => unknown;
        disconnect?: (slot: () => void) => unknown;
      };
    }
  ).stateChanged;
  if (typeof stateChanged?.connect === "function") {
    const slot = () => {
      if (tryInstall()) {
        try {
          stateChanged.disconnect?.(slot);
        } catch {}
      }
    };
    try {
      stateChanged.connect(slot);
    } catch {}
  }
}

function beginObservedSettingsWrites(
  settingsModel: LocalModelSettingsModelLike,
  dependentKeys: ReadonlySet<string>,
): ObservedSettingsWrites {
  const controller = ensurePluginSettingsController(settingsModel);
  const session: ObservedWriteSession = {
    dependentKeys,
    saveFailures: [],
  };
  controller.activeSessions.add(session);

  return {
    hasObservableSet: controller.hasObservableSet,
    saveFailures: session.saveFailures,
    quiesceAndCheckpoint: () => controller.quiesceAndCheckpoint(settingsModel),
    drainQueuedWrites: () => controller.drainQueuedWrites(),
    hasPendingWrites: () => controller.hasPendingWrites(),
    isSyncedWithDurable: () =>
      controller.syncedWithDurable && !controller.dirtyAfterFailure && !controller.rawContaminated,
    setBlockNonLocalDefaultForPrefix: (prefix: string | undefined) => {
      session.blockNonLocalDefaultForPrefix = prefix;
    },
    rollback: () => controller.rollback(settingsModel),
    finish: () => {
      controller.activeSessions.delete(session);
    },
  };
}

const SYNC_DEPENDENT_SETTINGS_KEYS = new Set(["providers"]);
const ACTIVATION_DEPENDENT_SETTINGS_KEYS = new Set([
  "providers",
  "defaultProvider",
  "activeCompleterProvider",
]);

/**
 * Syncs an active browser-local model switch into Jupyternaut's `IAISettingsModel`
 * so configured `neurodesk-local` chat providers immediately rebuild with the new model.
 * Passes the full spread provider object `{ ...p, model: nextModelId }` because
 * Jupyternaut 0.22.0's `updateProvider` deletes any omitted key where `updates[k] === undefined`.
 */
export async function syncActiveLocalModelToSettings(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  nextModelId: string,
): Promise<number> {
  if (!settingsModel || typeof settingsModel.updateProvider !== "function") return 0;

  const observed = beginObservedSettingsWrites(settingsModel, SYNC_DEPENDENT_SETTINGS_KEYS);
  let updated = 0;
  try {
    await observed.quiesceAndCheckpoint();
    const list = getSettingsProviders(settingsModel);
    const targetIds = list
      .filter(
        (p): p is LocalModelProviderConfigLike & { id: string } =>
          Boolean(p?.provider === BROWSER_LOCAL_PROVIDER_ID && p.id && p.model !== nextModelId),
      )
      .map((p) => p.id);
    if (targetIds.length === 0) return 0;

    for (const id of targetIds) {
      if (observed.hasPendingWrites()) {
        await observed.quiesceAndCheckpoint();
      }
      const current = getSettingsProviders(settingsModel).find((p) => p?.id === id);
      if (!current || current.provider !== BROWSER_LOCAL_PROVIDER_ID || current.model === nextModelId) {
        continue;
      }
      await settingsModel.updateProvider(id, { ...current, model: nextModelId });
      if (observed.saveFailures.length > 0) break;
      updated += 1;
    }
    if (observed.saveFailures.length > 0) {
      await observed.rollback();
      const first = observed.saveFailures[0];
      throw new Error(
        `Failed to persist Jupyternaut setting "${first.key}" to durable storage: ${first.message}`,
      );
    }
    return updated;
  } finally {
    observed.finish();
  }
}

export interface BrowserLocalModelSyncCoordinator {
  /** Queue a model-selection sync (invoked by `subscribeActiveBrowserLocalModel`). */
  onModelSelected: (nextModelId: string) => void;
  /** Supersede any queued model syncs (called synchronously when activation takes over). */
  supersede: () => void;
  /** Chain an async operation (e.g. one-click activation) behind queued model syncs. */
  chainTask: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Wait for all currently queued work to settle. */
  whenIdle: () => Promise<void>;
}

/**
 * Serializes active browser-local model switches into Jupyternaut settings, converges live local
 * chat managers, and safely rolls back the local preference ONLY when the failed sync is still
 * the latest request (preventing an older failed sync from clobbering a newer model selection).
 */
export function createBrowserLocalModelSyncCoordinator(opts: {
  settingsModel: LocalModelSettingsModelLike | null | undefined;
  collectLiveManagers: () => readonly LocalChatManagerLike[];
  syncSettings?: (
    settingsModel: LocalModelSettingsModelLike | null | undefined,
    nextModelId: string,
  ) => Promise<number>;
  onSettled?: () => void;
}): BrowserLocalModelSyncCoordinator {
  const runSync = opts.syncSettings ?? syncActiveLocalModelToSettings;
  let modelSyncSeq = 0;
  let modelSyncChain: Promise<void> = Promise.resolve();
  let suppressNextModelSync = false;

  const onModelSelected = (nextModelId: string) => {
    if (!opts.settingsModel) return;
    if (suppressNextModelSync) {
      suppressNextModelSync = false;
      return;
    }
    const seq = ++modelSyncSeq;
    modelSyncChain = modelSyncChain
      .catch(() => {})
      .then(async () => {
        if (seq !== modelSyncSeq) return;
        try {
          const updated = await runSync(opts.settingsModel, nextModelId);
          if (seq !== modelSyncSeq) return;
          if (updated > 0) {
            for (const mgr of opts.collectLiveManagers()) {
              if (seq !== modelSyncSeq) return;
              const cfgModel = mgr._agentConfig?.model as { modelId?: unknown } | undefined;
              if (cfgModel && isBrowserLocalLanguageModel(cfgModel) && cfgModel.modelId !== nextModelId) {
                try {
                  await mgr.initializeAgent?.();
                } catch {}
              }
            }
          }
        } catch {
          if (seq !== modelSyncSeq) return;
          const durableModel = getActiveBrowserLocalModelFromSettings(opts.settingsModel);
          if (
            durableModel &&
            durableModel !== nextModelId &&
            (BROWSER_LOCAL_MODELS as readonly string[]).includes(durableModel)
          ) {
            suppressNextModelSync = true;
            try {
              setActiveBrowserLocalModelId(durableModel);
            } finally {
              suppressNextModelSync = false;
            }
          }
        } finally {
          opts.onSettled?.();
        }
      })
      .catch(() => {});
  };

  return {
    onModelSelected,
    supersede: () => {
      ++modelSyncSeq;
    },
    chainTask: <T>(fn: () => Promise<T>): Promise<T> => {
      const task = modelSyncChain.catch(() => {}).then(fn);
      modelSyncChain = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },
    whenIdle: () => modelSyncChain,
  };
}

function isSettingsModelConfiguredForBrowserLocal(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
): boolean {
  if (!settingsModel) return false;
  const activeId = settingsModel.config?.[K_DEFAULT];
  if (!activeId) return false;
  const list = getSettingsProviders(settingsModel);
  const isLocalId = (id: string | undefined, providers: ReadonlyArray<LocalModelProviderConfigLike>): boolean => {
    const match = findUniqueProviderById(providers, id);
    return Boolean(match && match.provider === BROWSER_LOCAL_PROVIDER_ID);
  };

  if (!isLocalId(activeId, list)) return false;
  if (settingsModel.config?.[K_USE_SAME] === false) {
    const compId = settingsModel.config[K_COMPLETER];
    if (compId && !isLocalId(compId, list)) {
      return false;
    }
  }

  // If this is a real AISettingsModel with `_settings` property, require settings to be loaded
  // and persisted (guards against uninitialized `_settings === null` and swallowed `_saveSetting` errors).
  if ("_settings" in settingsModel) {
    const rawSettings = settingsModel._settings;
    if (!rawSettings || !rawSettings.composite || typeof rawSettings.composite !== "object") {
      return false;
    }
    if (hasRawRoutingMismatch(rawSettings as ObservableRawSettings)) {
      return false;
    }
    const composite = rawSettings.composite;
    if (!Array.isArray(composite.providers)) return false;
    const persistedProviders = composite.providers as ReadonlyArray<LocalModelProviderConfigLike>;
    const persistedDefault = typeof composite[K_DEFAULT] === "string" ? composite[K_DEFAULT] : "";
    if (!isLocalId(persistedDefault, persistedProviders)) return false;
    const persistedSame = composite[K_USE_SAME] !== false;
    if (!persistedSame) {
      const persistedComp =
        typeof composite[K_COMPLETER] === "string" ? composite[K_COMPLETER] : "";
      if (persistedComp && !isLocalId(persistedComp, persistedProviders)) return false;
    }
  }
  return true;
}

/**
 * Returns true ONLY when:
 * 1. In-memory AND persisted (`_settings.composite`, when present) `defaultProvider` point to
 *    a `neurodesk-browser-local` provider,
 * 2. Inline completions are NOT routed to a separate remote provider, AND
 * 3. Every live open chat manager (when `runtime` is provided) also resolves to a
 *    `neurodesk-browser-local` provider.
 */
export function isBrowserLocalActiveInSettings(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  runtime?: LocalAiActivationRuntime,
): boolean {
  if (!settingsModel) return false;
  registerModelRuntime(settingsModel, runtime);
  // Ensure the durability controller is installed (and watches any pre-existing `_saveQueue`
  // promise) so fresh sessions fail closed during paused or failed direct routing switches.
  installPluginSettingsDurabilityObserver(settingsModel);

  // Fail closed whenever the write controller reports pending routing writes, an unmanaged
  // registry save in flight, or uncertain/dirty durable state (e.g. a concurrent write succeeded
  // on save while post-save fetch is paused or failed). Managed non-routing writes (such as
  // `toolsEnabled`) keep `pendingRoutingWrites === 0` so Offline Readiness never flickers false.
  const existingController = getInstalledPluginSettingsController(settingsModel);
  if (
    existingController &&
    (existingController.pendingRoutingWrites > 0 ||
      existingController.unmanagedPendingSaves.size > 0 ||
      (existingController.pendingWrites === 0 && existingController.hasPendingRegistrySave()) ||
      existingController.durabilityUncertain ||
      existingController.dirtyAfterFailure ||
      existingController.rawContaminated)
  ) {
    return false;
  }

  if (!isSettingsModelConfiguredForBrowserLocal(settingsModel)) return false;
  const activeId = settingsModel.config![K_DEFAULT]!;
  const list = getSettingsProviders(settingsModel);

  if (runtime?.hasUntrackedManagers?.()) return false;
  const managers = runtime?.getLiveManagers?.() ?? [];
  for (const mgr of managers) {
    const effectiveId = mgr.activeProvider || activeId;
    const effectiveProvider = findUniqueProviderById(list, effectiveId);
    if (!effectiveProvider || effectiveProvider.provider !== BROWSER_LOCAL_PROVIDER_ID) return false;
    const expectedModel = typeof effectiveProvider.model === "string" && effectiveProvider.model.length > 0
      ? effectiveProvider.model
      : undefined;
    const matchesModel = (m: unknown): boolean => {
      if (!isBrowserLocalLanguageModel(m)) return false;
      const mid = (m as { modelId?: unknown }).modelId;
      if (expectedModel && typeof mid === "string" && mid.length > 0 && mid !== expectedModel) {
        return false;
      }
      return true;
    };
    if (mgr._agentConfig && mgr._agentConfig.model !== undefined && !matchesModel(mgr._agentConfig.model)) {
      return false;
    }
    if (mgr._agent?.settings && mgr._agent.settings.model !== undefined && !matchesModel(mgr._agent.settings.model)) {
      return false;
    }
  }
  return true;
}

/**
 * Returns the verified active Neurodesk Local model ID from Jupyternaut's settings when
 * zero-egress local chat is active, or `null` otherwise.
 */
export function getActiveBrowserLocalModelFromSettings(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  runtime?: LocalAiActivationRuntime,
): string | null {
  if (!settingsModel || !isBrowserLocalActiveInSettings(settingsModel, runtime)) return null;
  const activeId = settingsModel.config?.[K_DEFAULT];
  const list = getSettingsProviders(settingsModel);
  const entry = findUniqueProviderById(list, activeId);
  if (!entry || entry.provider !== BROWSER_LOCAL_PROVIDER_ID) return null;
  return typeof entry.model === "string" && entry.model.length > 0 ? entry.model : null;
}

/**
 * Synchronously acquires the zero-egress activation barrier, clears any remote inline
 * completion models, halts active streaming on every live chat manager, and guards every
 * live `ToolLoopAgent` instance (`_agentConfig.model`, `_agent.settings.model`,
 * `_rebuildAgent()`, and `_agent.stream`/`generate`).
 *
 * Call this synchronously when accepting a queued activation request (BEFORE awaiting any
 * prior `modelSyncChain` work) and invoke the returned release function in `finally`.
 */
export function beginZeroEgressActivationBarrier(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  runtime?: LocalAiActivationRuntime,
): { release: () => void; assertChatAllowed: () => void } {
  let barrierActive = true;
  const assertChatAllowed = () => {
    if (barrierActive || runtime?.isActivationBarrierActive?.()) {
      throw new Error("Blocked remote chat dispatch during Neurodesk Local activation.");
    }
    if (
      settingsModel &&
      (isBrowserLocalActiveInSettings(settingsModel, runtime) ||
        isLocalConfiguredForAllChats(settingsModel, runtime))
    ) {
      throw new Error("Blocked remote chat dispatch: Neurodesk Local zero-egress mode is active.");
    }
  };

  runtime?.setActivationBarrier?.(true);
  try {
    runtime?.invalidateRemoteCompletionModels?.();
    for (const mgr of runtime?.getLiveManagers?.() ?? []) {
      try {
        mgr.stopStreaming?.("Switched to Neurodesk Local (zero egress)");
      } catch {}
      guardLiveChatManager(mgr, assertChatAllowed);
    }
  } catch (err) {
    barrierActive = false;
    runtime?.setActivationBarrier?.(false);
    throw err;
  }

  let released = false;
  return {
    assertChatAllowed,
    release: () => {
      if (released) return;
      released = true;
      barrierActive = false;
      runtime?.setActivationBarrier?.(false);
    },
  };
}

/**
 * One-click Zero-Egress Local AI activation in Jupyternaut's `IAISettingsModel`:
 * - Enters an activation barrier so remote chat/completion dispatch cannot slip through mid-switch.
 * - Creates or updates a `neurodesk-browser-local` provider (passing full `{ ...existing, model }`
 *   to preserve all keys under Jupyternaut 0.22.0's destructive `updateProvider`) and sets it active.
 * - Switches decoupled remote inline completions (`activeCompleterProvider`) to Neurodesk Local.
 * - Verifies BOTH in-memory AND persisted (`_settings.composite`) settings actually took effect
 *   (catching Jupyternaut's swallowed `_saveSetting` storage exceptions).
 * - Switches and verifies EVERY existing open chat `AgentManager` to Neurodesk Local.
 * - Never mutates or removes any remote provider entries.
 */
export async function activateBrowserLocalInSettings(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  modelId: string,
  runtime?: LocalAiActivationRuntime,
): Promise<ActivateBrowserLocalResult> {
  const clean = modelId.trim();
  if (!(BROWSER_LOCAL_MODELS as readonly string[]).includes(clean)) {
    throw new Error(`Unsupported local AI model: ${modelId}`);
  }
  if (!settingsModel) {
    throw new Error("Jupyternaut AI settings model is unavailable.");
  }
  if (typeof settingsModel.setActiveProvider !== "function") {
    throw new Error("Jupyternaut AI settings model does not support setActiveProvider.");
  }
  if ("_settings" in settingsModel && (!settingsModel._settings || !settingsModel._settings.composite)) {
    throw new Error(
      "Jupyternaut settings have not finished initializing — wait a moment and try activating Neurodesk Local again.",
    );
  }

  const barrierHandle = beginZeroEgressActivationBarrier(settingsModel, runtime);
  const assertActivationChatAllowed = barrierHandle.assertChatAllowed;

  const observed = beginObservedSettingsWrites(settingsModel, ACTIVATION_DEPENDENT_SETTINGS_KEYS);

  try {
    await observed.quiesceAndCheckpoint();
    const list = getSettingsProviders(settingsModel);
    const localProviders = list.filter(
      (p): p is LocalModelProviderConfigLike & { id: string } =>
        Boolean(p && p.provider === BROWSER_LOCAL_PROVIDER_ID && typeof p.id === "string" && p.id.length > 0),
    );

    let action: ActivateBrowserLocalResult["action"];
    let providerId: string;
    let updatedCount = 0;

    if (localProviders.length > 0) {
      const activeDefault = settingsModel.config?.[K_DEFAULT];
      const chosenId = (localProviders.find((p) => p.id === activeDefault) ?? localProviders[0]).id;
      if (list.filter((p) => p?.id === chosenId).length > 1) {
        throw new Error(
          `Aborted Neurodesk Local activation because provider ID "${chosenId}" is duplicated in Jupyternaut settings.`,
        );
      }
      const localProviderIds = localProviders.map((p) => p.id);
      if (typeof settingsModel.updateProvider === "function") {
        let persistedChosen = false;
        for (const id of localProviderIds) {
          if (observed.hasPendingWrites()) {
            await observed.quiesceAndCheckpoint();
          }
          const current = getSettingsProviders(settingsModel).find((p) => p?.id === id);
          if (!current || current.provider !== BROWSER_LOCAL_PROVIDER_ID) continue;
          if (current.model !== clean) {
            await settingsModel.updateProvider(id, { ...current, model: clean });
            if (observed.saveFailures.length > 0) break;
            updatedCount += 1;
            if (id === chosenId) persistedChosen = true;
          }
        }
        // When `_settings.set` is observable, re-persist the target local provider even if its
        // in-memory `model` already matches `clean` (e.g. after an earlier failed in-place mutation).
        if (observed.saveFailures.length === 0 && observed.hasObservableSet && !persistedChosen) {
          if (observed.hasPendingWrites()) {
            await observed.quiesceAndCheckpoint();
          }
          const currentChosen = findUniqueProviderById(getSettingsProviders(settingsModel), chosenId);
          if (!currentChosen || currentChosen.provider !== BROWSER_LOCAL_PROVIDER_ID) {
            throw new Error(
              `Aborted Neurodesk Local activation because provider "${chosenId}" is no longer a Neurodesk Local provider.`,
            );
          }
          await settingsModel.updateProvider(chosenId, { ...currentChosen, model: clean });
        }
      }
      if (observed.saveFailures.length === 0) {
        if (observed.hasPendingWrites()) {
          await observed.quiesceAndCheckpoint();
        }
        const verifiedChosen = findUniqueProviderById(getSettingsProviders(settingsModel), chosenId);
        if (!verifiedChosen || verifiedChosen.provider !== BROWSER_LOCAL_PROVIDER_ID) {
          throw new Error(
            `Aborted Neurodesk Local activation because provider "${chosenId}" is no longer a Neurodesk Local provider.`,
          );
        }
        await settingsModel.setActiveProvider(chosenId);
      }
      action = "activated-existing";
      providerId = chosenId;
    } else {
      if (typeof settingsModel.addProvider !== "function") {
        throw new Error("Jupyternaut AI settings model does not support addProvider.");
      }
      observed.setBlockNonLocalDefaultForPrefix(`${BROWSER_LOCAL_PROVIDER_ID}-`);
      let createdId: string;
      try {
        createdId = await settingsModel.addProvider({
          name: BROWSER_LOCAL_PROVIDER_NAME,
          provider: BROWSER_LOCAL_PROVIDER_ID,
          model: clean,
        });
      } finally {
        observed.setBlockNonLocalDefaultForPrefix(undefined);
      }
      if (!createdId) {
        throw new Error("Jupyternaut addProvider did not return a provider ID.");
      }
      if (observed.saveFailures.length === 0) {
        if (observed.hasPendingWrites()) {
          await observed.quiesceAndCheckpoint();
        }
        const verifiedCreated = findUniqueProviderById(getSettingsProviders(settingsModel), createdId);
        if (!verifiedCreated || verifiedCreated.provider !== BROWSER_LOCAL_PROVIDER_ID) {
          throw new Error(
            `Aborted Neurodesk Local activation because created provider "${createdId}" is no longer a Neurodesk Local provider.`,
          );
        }
        await settingsModel.setActiveProvider(createdId);
      }
      action = "created-and-activated";
      providerId = createdId;
    }

    let completerSwitched = false;
    let completerRemainsRemote = false;
    if (observed.saveFailures.length === 0 && settingsModel.config?.[K_USE_SAME] === false) {
      if (observed.hasPendingWrites()) {
        await observed.quiesceAndCheckpoint();
      }
      const compId = settingsModel.config[K_COMPLETER];
      const latestList = getSettingsProviders(settingsModel);
      const compEntry = compId ? findUniqueProviderById(latestList, compId) : undefined;
      const compIsLocal =
        !compId ||
        Boolean(compEntry && compEntry.provider === BROWSER_LOCAL_PROVIDER_ID);
      if (!compIsLocal) {
        const verifiedTarget = findUniqueProviderById(latestList, providerId);
        if (!verifiedTarget || verifiedTarget.provider !== BROWSER_LOCAL_PROVIDER_ID) {
          throw new Error(
            `Aborted Neurodesk Local activation because provider "${providerId}" is no longer a Neurodesk Local provider.`,
          );
        }
        if (typeof settingsModel.setActiveCompleterProvider === "function") {
          await settingsModel.setActiveCompleterProvider(providerId);
          completerSwitched = true;
        } else {
          completerRemainsRemote = true;
        }
      }
    }

    if (observed.saveFailures.length > 0) {
      await observed.rollback();
      const first = observed.saveFailures[0];
      throw new Error(
        `Failed to persist Jupyternaut setting "${first.key}" to durable storage: ${first.message}`,
      );
    }
    while (true) {
      await observed.drainQueuedWrites();
      if (observed.saveFailures.length > 0) {
        await observed.rollback();
        const first = observed.saveFailures[0];
        throw new Error(
          `Failed to persist Jupyternaut setting "${first.key}" to durable storage: ${first.message}`,
        );
      }
      if (!observed.isSyncedWithDurable()) {
        await observed.quiesceAndCheckpoint();
        continue;
      }
      if (!observed.hasPendingWrites()) break;
    }
    const postList = getSettingsProviders(settingsModel);
    const postLocal = findUniqueProviderById(postList, providerId);
    if (
      !postLocal ||
      postLocal.provider !== BROWSER_LOCAL_PROVIDER_ID ||
      postLocal.model !== clean ||
      settingsModel.config?.[K_DEFAULT] !== providerId
    ) {
      throw new Error(
        "Failed to persist Neurodesk Local as active Jupyternaut default provider (settings reverted or storage failed).",
      );
    }
    if (completerSwitched && settingsModel.config?.[K_COMPLETER] !== providerId) {
      throw new Error(
        "Failed to persist Neurodesk Local as active Jupyternaut inline completion provider.",
      );
    }
    if ("_settings" in settingsModel) {
      const composite = settingsModel._settings?.composite;
      if (!composite || typeof composite !== "object") {
        throw new Error(
          "Jupyternaut settings storage is unavailable — could not verify Neurodesk Local persistence.",
        );
      }
      const persistedProviders = Array.isArray(composite.providers)
        ? (composite.providers as ReadonlyArray<LocalModelProviderConfigLike>)
        : [];
      const persistedLocal = findUniqueProviderById(persistedProviders, providerId);
      if (
        !persistedLocal ||
        persistedLocal.provider !== BROWSER_LOCAL_PROVIDER_ID ||
        persistedLocal.model !== clean ||
        composite[K_DEFAULT] !== providerId
      ) {
        throw new Error(
          "Jupyternaut settings storage did not persist Neurodesk Local as the active default provider.",
        );
      }
      if (completerSwitched && composite[K_COMPLETER] !== providerId) {
        throw new Error(
          "Jupyternaut settings storage did not persist Neurodesk Local as the active completion provider.",
        );
      }
    }

    const isLocalModelMatchingRequested = (model: unknown): boolean => {
      if (!isBrowserLocalLanguageModel(model)) return false;
      const modelIdProp = (model as { modelId?: unknown }).modelId;
      if (typeof modelIdProp === "string" && modelIdProp.length > 0 && modelIdProp !== clean) {
        return false;
      }
      return true;
    };

    const isManagerVerifiedLocal = (mgr: LocalChatManagerLike): boolean => {
      if (mgr.activeProvider !== providerId) return false;
      if (
        mgr._agentConfig &&
        mgr._agentConfig.model !== undefined &&
        !isLocalModelMatchingRequested(mgr._agentConfig.model)
      ) {
        return false;
      }
      if (
        mgr._agent?.settings &&
        mgr._agent.settings.model !== undefined &&
        !isLocalModelMatchingRequested(mgr._agent.settings.model)
      ) {
        return false;
      }
      return true;
    };

    // Switch and converge across all live open chat managers (re-collecting each pass so managers
    // created while awaiting earlier switches are also switched and verified before returning).
    for (let pass = 0; pass < 3; pass++) {
      const managers = runtime?.getLiveManagers?.() ?? [];
      let pending = false;
      for (const mgr of managers) {
        try {
          mgr.stopStreaming?.("Switched to Neurodesk Local (zero egress)");
        } catch {}
        guardLiveChatManager(mgr, assertActivationChatAllowed);
        if (isManagerVerifiedLocal(mgr)) continue;
        pending = true;
        if (mgr.activeProvider !== providerId && typeof mgr.setActiveProvider === "function") {
          try {
            await mgr.setActiveProvider(providerId);
          } catch {
            // Verified on re-collect pass below
          }
        } else if (typeof mgr.initializeAgent === "function") {
          try {
            await mgr.initializeAgent();
          } catch {
            // Verified on re-collect pass below
          }
        }
      }
      if (!pending) break;
    }

    const finalManagers = runtime?.getLiveManagers?.() ?? [];
    let switchedChatCount = 0;
    let unswitchedChatCount = 0;
    for (const mgr of finalManagers) {
      if (isManagerVerifiedLocal(mgr)) {
        switchedChatCount += 1;
      } else {
        unswitchedChatCount += 1;
      }
    }
    if (runtime?.hasUntrackedManagers?.()) {
      unswitchedChatCount += 1;
    }

    // Drain any accepted writes queued during manager convergence, reject on any late save
    // failure, reconcile durable state if out-of-sync (e.g. save succeeded but post-save fetch
    // failed), AND recheck queue quiescence synchronously before final verification.
    while (true) {
      await observed.drainQueuedWrites();
      if (observed.saveFailures.length > 0) {
        await observed.quiesceAndCheckpoint().catch(() => {});
        const first = observed.saveFailures[0];
        throw new Error(
          `Failed to verify durable Jupyternaut settings after late save failure on "${first.key}": ${first.message}`,
        );
      }
      if (!observed.isSyncedWithDurable()) {
        await observed.quiesceAndCheckpoint();
        continue;
      }
      if (!observed.hasPendingWrites()) break;
    }

    // Re-validate BOTH in-memory AND persisted settings immediately before returning so a
    // concurrent switch back to a remote provider, a different model, duplicate provider IDs,
    // or missing persisted providers during manager convergence can never report success.
    const postProviders = getSettingsProviders(settingsModel);
    const isExactRequestedLocalProvider = (
      id: string | undefined,
      providers: ReadonlyArray<LocalModelProviderConfigLike>,
    ): boolean => {
      if (!id || id !== providerId) return false;
      const match = findUniqueProviderById(providers, id);
      return Boolean(match && match.provider === BROWSER_LOCAL_PROVIDER_ID && match.model === clean);
    };

    const postDefaultId = settingsModel.config?.[K_DEFAULT];
    if (!isExactRequestedLocalProvider(postDefaultId, postProviders)) {
      throw new Error(
        `Jupyternaut default provider/model changed away from Neurodesk Local (${clean}) during activation.`,
      );
    }

    const postCompleter = resolveEffectiveCompleterProvider(settingsModel);
    let postCompleterRemainsRemote = Boolean(
      postCompleter && postCompleter.provider !== BROWSER_LOCAL_PROVIDER_ID,
    );
    if (
      completerSwitched &&
      settingsModel.config?.[K_USE_SAME] === false &&
      !isExactRequestedLocalProvider(settingsModel.config[K_COMPLETER], postProviders)
    ) {
      if (postCompleterRemainsRemote) {
        throw new Error(
          "Jupyternaut inline completion provider changed back to a remote provider during Neurodesk Local activation.",
        );
      }
      throw new Error(
        `Jupyternaut inline completion provider/model changed away from Neurodesk Local (${clean}) during activation.`,
      );
    }

    if ("_settings" in settingsModel) {
      const postComposite = settingsModel._settings?.composite;
      if (!postComposite || typeof postComposite !== "object") {
        throw new Error(
          "Jupyternaut settings storage became unavailable during Neurodesk Local activation.",
        );
      }
      if (!Array.isArray(postComposite.providers)) {
        throw new Error(
          "Persisted Jupyternaut providers list became unavailable during Neurodesk Local activation.",
        );
      }
      const postPersistedProviders = postComposite.providers as ReadonlyArray<LocalModelProviderConfigLike>;
      const postPersistedDefault =
        typeof postComposite[K_DEFAULT] === "string" ? postComposite[K_DEFAULT] : "";
      if (!isExactRequestedLocalProvider(postPersistedDefault, postPersistedProviders)) {
        throw new Error(
          `Persisted Jupyternaut default provider/model changed away from Neurodesk Local (${clean}) during activation.`,
        );
      }
      const postPersistedSame = postComposite[K_USE_SAME] !== false;
      if (!postPersistedSame) {
        const postPersistedComp =
          typeof postComposite[K_COMPLETER] === "string"
            ? postComposite[K_COMPLETER]
            : "";
        if (postPersistedComp) {
          const persistedCompEntry = findUniqueProviderById(postPersistedProviders, postPersistedComp);
          if (!persistedCompEntry || persistedCompEntry.provider !== BROWSER_LOCAL_PROVIDER_ID) {
            postCompleterRemainsRemote = true;
          } else if (completerSwitched && !isExactRequestedLocalProvider(postPersistedComp, postPersistedProviders)) {
            throw new Error(
              `Persisted Jupyternaut inline completion provider/model changed away from Neurodesk Local (${clean}) during activation.`,
            );
          }
        } else if (completerSwitched) {
          throw new Error(
            "Persisted Jupyternaut inline completion provider was cleared during Neurodesk Local activation.",
          );
        }
      }
    }

    if (postCompleterRemainsRemote && typeof settingsModel.setActiveCompleterProvider === "function") {
      throw new Error(
        "Jupyternaut inline completion provider changed back to a remote provider during Neurodesk Local activation.",
      );
    }

    const finalCompleterRemainsRemote = completerRemainsRemote || postCompleterRemainsRemote;
    const finalCompleterSwitched = completerSwitched && !finalCompleterRemainsRemote;

    if (
      !finalCompleterRemainsRemote &&
      unswitchedChatCount === 0 &&
      !isBrowserLocalActiveInSettings(settingsModel, runtime)
    ) {
      throw new Error(
        "Zero-egress post-check failed: Jupyternaut settings or chat managers changed during activation.",
      );
    }

    runtime?.invalidateRemoteCompletionModels?.();

    return {
      action,
      providerId,
      modelId: clean,
      updatedCount,
      completerSwitched: finalCompleterSwitched,
      completerRemainsRemote: finalCompleterRemainsRemote,
      switchedChatCount,
      unswitchedChatCount,
    };
  } finally {
    observed.finish();
    barrierHandle.release();
  }
}

export type LocalAiChatActivator = (modelId: string) => Promise<ActivateBrowserLocalResult>;

let registeredLocalAiActivator: LocalAiChatActivator | null = null;
let registeredLocalAiActiveChecker: (() => boolean) | null = null;
let registeredLocalAiActiveModelGetter: (() => string | null) | null = null;
const localAiSettingsChangeListeners = new Set<() => void>();

/** Subscribes to Jupyternaut local-AI settings synchronization & activation state changes. */
export function subscribeLocalAiSettingsChange(listener: () => void): () => void {
  localAiSettingsChangeListeners.add(listener);
  return () => {
    localAiSettingsChangeListeners.delete(listener);
  };
}

/** Notifies UI observers (e.g. Offline Readiness dialog) that Jupyternaut local AI settings settled. */
export function emitLocalAiSettingsChange(): void {
  for (const listener of [...localAiSettingsChangeListeners]) {
    try {
      listener();
    } catch {
      // Never let a UI observer interrupt settings synchronization
    }
  }
}

/** Registers the live Jupyternaut `IAISettingsModel` activator (called from `ai-tools.ts`). */
export function registerLocalAiSettingsActivator(
  activator: LocalAiChatActivator | null,
  isActiveChecker?: (() => boolean) | null,
  activeModelGetter?: (() => string | null) | null,
): void {
  registeredLocalAiActivator = activator;
  registeredLocalAiActiveChecker = isActiveChecker ?? null;
  registeredLocalAiActiveModelGetter = activeModelGetter ?? null;
}

/** Returns true when a live Jupyternaut settings model is registered for 1-click Local AI activation. */
export function hasLocalAiSettingsActivator(): boolean {
  return registeredLocalAiActivator !== null;
}

/** Returns true if Jupyternaut's active chat provider is currently Neurodesk Local. */
export function isLocalAiChatActive(): boolean {
  try {
    return registeredLocalAiActiveChecker ? registeredLocalAiActiveChecker() : false;
  } catch {
    return false;
  }
}

/** Returns the verified active Neurodesk Local model ID in Jupyternaut AI Chat, or `null` if inactive. */
export function getActiveLocalAiChatModelId(): string | null {
  try {
    return registeredLocalAiActiveModelGetter ? registeredLocalAiActiveModelGetter() : null;
  } catch {
    return null;
  }
}

/**
 * Activates Neurodesk Local with `modelId` as the active Jupyternaut AI chat provider in one click,
 * updating the selected local model preference only after durable settings persistence succeeds
 * and only if no newer model selection or activation superseded it while in flight.
 */
export async function activateBrowserLocalChatModel(
  modelId: string = getActiveBrowserLocalModelId(),
): Promise<ActivateBrowserLocalResult> {
  const clean = modelId.trim();
  if (!(BROWSER_LOCAL_MODELS as readonly string[]).includes(clean)) {
    throw new Error(`Unsupported local AI model: ${modelId}`);
  }
  if (!registeredLocalAiActivator) {
    throw new Error("Jupyternaut AI chat settings are not loaded in this session.");
  }
  const startEpoch = activeBrowserLocalModelEpoch;
  const activationSeq = ++activeLocalActivationSeq;
  const res = await registeredLocalAiActivator(clean);
  if (activeBrowserLocalModelEpoch === startEpoch && activationSeq === activeLocalActivationSeq) {
    setActiveBrowserLocalModelId(res.modelId);
  }
  return res;
}
