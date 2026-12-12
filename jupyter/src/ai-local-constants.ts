export const BROWSER_LOCAL_PROVIDER_ID = "neurodesk-browser-local";
export const BROWSER_LOCAL_PROVIDER_NAME = "Neurodesk Local (WebGPU/WASM — Zero Egress)";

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
  addProvider?: (providerConfig: Omit<LocalModelProviderConfigLike, "id"> & {
    name: string;
    provider: string;
    model: string;
  }) => Promise<string>;
  updateProvider?: (id: string, updates: LocalModelProviderConfigLike) => Promise<void>;
  setActiveProvider?: (id: string) => Promise<void>;
  setActiveCompleterProvider?: (id: string | undefined) => Promise<void>;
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
}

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
  const list = Array.isArray(settingsModel.providers)
    ? settingsModel.providers
    : Array.isArray(settingsModel.config?.providers)
      ? settingsModel.config.providers
      : [];
  let updated = 0;
  for (const p of list) {
    if (p?.provider === BROWSER_LOCAL_PROVIDER_ID && p.id && p.model !== nextModelId) {
      await settingsModel.updateProvider(p.id, { ...p, model: nextModelId });
      updated += 1;
    }
  }
  return updated;
}

/**
 * Returns true ONLY when Jupyternaut's active `defaultProvider` points to a
 * `neurodesk-browser-local` provider AND inline completions are NOT routed to a
 * separate remote provider (i.e. true zero egress across chat and completer).
 */
export function isBrowserLocalActiveInSettings(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
): boolean {
  if (!settingsModel) return false;
  const activeId = settingsModel.config?.defaultProvider;
  if (!activeId) return false;
  const list = Array.isArray(settingsModel.providers)
    ? settingsModel.providers
    : Array.isArray(settingsModel.config?.providers)
      ? settingsModel.config.providers
      : [];
  const chatIsLocal = list.some((p) => p?.id === activeId && p?.provider === BROWSER_LOCAL_PROVIDER_ID);
  if (!chatIsLocal) return false;
  if (settingsModel.config?.useSameProviderForChatAndCompleter === false) {
    const compId = settingsModel.config.activeCompleterProvider;
    if (compId && !list.some((p) => p?.id === compId && p?.provider === BROWSER_LOCAL_PROVIDER_ID)) {
      return false;
    }
  }
  return true;
}

/**
 * One-click Zero-Egress Local AI activation in Jupyternaut's `IAISettingsModel`:
 * - If a `neurodesk-browser-local` provider already exists, updates its model via full
 *   object spread `{ ...existing, model }` (preserving all fields under Jupyternaut 0.22.0's
 *   destructive `updateProvider`) and activates it via `setActiveProvider(existing.id)`.
 * - If none exists, creates one with `addProvider` and activates the returned ID via
 *   `setActiveProvider`.
 * - If inline completions are decoupled (`useSameProviderForChatAndCompleter === false`)
 *   and currently point to a remote provider, also switches `activeCompleterProvider`
 *   to Neurodesk Local so notebook code cannot leak to a remote completer.
 * - Never mutates or removes any remote provider entries.
 */
export async function activateBrowserLocalInSettings(
  settingsModel: LocalModelSettingsModelLike | null | undefined,
  modelId: string,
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
  const list = Array.isArray(settingsModel.providers)
    ? settingsModel.providers
    : Array.isArray(settingsModel.config?.providers)
      ? settingsModel.config.providers
      : [];
  const localProviders = list.filter(
    (p): p is LocalModelProviderConfigLike & { id: string } =>
      Boolean(p && p.provider === BROWSER_LOCAL_PROVIDER_ID && typeof p.id === "string" && p.id.length > 0),
  );

  let action: ActivateBrowserLocalResult["action"];
  let providerId: string;
  let updatedCount = 0;

  if (localProviders.length > 0) {
    const activeDefault = settingsModel.config?.defaultProvider;
    const chosen = localProviders.find((p) => p.id === activeDefault) ?? localProviders[0];
    if (typeof settingsModel.updateProvider === "function") {
      for (const p of localProviders) {
        if (p.model !== clean) {
          await settingsModel.updateProvider(p.id, { ...p, model: clean });
          updatedCount += 1;
        }
      }
    }
    await settingsModel.setActiveProvider(chosen.id);
    action = "activated-existing";
    providerId = chosen.id;
  } else {
    if (typeof settingsModel.addProvider !== "function") {
      throw new Error("Jupyternaut AI settings model does not support addProvider.");
    }
    const createdId = await settingsModel.addProvider({
      name: BROWSER_LOCAL_PROVIDER_NAME,
      provider: BROWSER_LOCAL_PROVIDER_ID,
      model: clean,
    });
    if (!createdId) {
      throw new Error("Jupyternaut addProvider did not return a provider ID.");
    }
    await settingsModel.setActiveProvider(createdId);
    action = "created-and-activated";
    providerId = createdId;
  }

  let completerSwitched = false;
  let completerRemainsRemote = false;
  if (settingsModel.config?.useSameProviderForChatAndCompleter === false) {
    const compId = settingsModel.config.activeCompleterProvider;
    const latestList = Array.isArray(settingsModel.providers)
      ? settingsModel.providers
      : Array.isArray(settingsModel.config?.providers)
        ? settingsModel.config.providers
        : [];
    const compIsLocal =
      !compId ||
      compId === providerId ||
      latestList.some((p) => p?.id === compId && p?.provider === BROWSER_LOCAL_PROVIDER_ID);
    if (!compIsLocal) {
      if (typeof settingsModel.setActiveCompleterProvider === "function") {
        await settingsModel.setActiveCompleterProvider(providerId);
        completerSwitched = true;
      } else {
        completerRemainsRemote = true;
      }
    }
  }

  return {
    action,
    providerId,
    modelId: clean,
    updatedCount,
    completerSwitched,
    completerRemainsRemote,
  };
}

export type LocalAiChatActivator = (modelId: string) => Promise<ActivateBrowserLocalResult>;

let registeredLocalAiActivator: LocalAiChatActivator | null = null;
let registeredLocalAiActiveChecker: (() => boolean) | null = null;

/** Registers the live Jupyternaut `IAISettingsModel` activator (called from `ai-tools.ts`). */
export function registerLocalAiSettingsActivator(
  activator: LocalAiChatActivator | null,
  isActiveChecker?: (() => boolean) | null,
): void {
  registeredLocalAiActivator = activator;
  registeredLocalAiActiveChecker = isActiveChecker ?? null;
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

/**
 * Sets the active browser-local model ID and activates Neurodesk Local as the active
 * Jupyternaut AI chat provider in one click.
 */
export async function activateBrowserLocalChatModel(
  modelId: string = getActiveBrowserLocalModelId(),
): Promise<ActivateBrowserLocalResult> {
  const clean = setActiveBrowserLocalModelId(modelId);
  if (!registeredLocalAiActivator) {
    throw new Error("Jupyternaut AI chat settings are not loaded in this session.");
  }
  return registeredLocalAiActivator(clean);
}
