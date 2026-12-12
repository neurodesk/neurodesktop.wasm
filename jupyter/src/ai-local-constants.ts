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
  "neurodesk_volume_math",
  "neurodesk_fmri_qc",
  "neurodesk_dwi_inspect",
  "neurodesk_eeg_bandpower",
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
    case "ready":
      return `Local AI${dev ? ` (${dev})` : ""}: ${shortModel} ready`;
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
