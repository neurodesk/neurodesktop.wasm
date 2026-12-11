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

interface V4PromptMessage {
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

function emitLocalLlmStatus(next: LocalLlmStatus): void {
  currentLocalLlmStatus = { ...next };
  for (const listener of [...localLlmStatusListeners]) {
    try {
      listener({ ...currentLocalLlmStatus });
    } catch {
      // Never let a UI subscriber abort model loading or inference
    }
  }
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

function unwrapToolOutput(output: unknown): unknown {
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const obj = output as { type?: unknown; value?: unknown };
    if (
      (obj.type === "json" || obj.type === "text" || obj.type === "error-json" || obj.type === "error-text") &&
      "value" in obj
    ) {
      return obj.value;
    }
  }
  return output;
}

/** Converts Vercel AI SDK v4 prompt messages into flat chat messages for Transformers.js. */
export function extractPromptMessages(prompt: readonly V4PromptMessage[]): LocalChatMessage[] {
  const out: LocalChatMessage[] = [];
  for (const msg of prompt) {
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      const parts: string[] = [];
      for (const p of msg.content) {
        if (!p || typeof p !== "object") continue;
        if (typeof p.text === "string" && p.text) {
          parts.push(p.text);
        } else if (p.type === "tool-call" && typeof p.toolName === "string" && p.toolName) {
          let parsedArgs: unknown = p.input ?? {};
          if (typeof parsedArgs === "string") {
            try {
              parsedArgs = JSON.parse(parsedArgs);
            } catch {
              // Keep raw string if unparseable
            }
          }
          parts.push(`<tool_call>${JSON.stringify({ name: p.toolName, arguments: parsedArgs })}</tool_call>`);
        } else if (p.type === "tool-result" && p.output !== undefined) {
          const val = unwrapToolOutput(p.output);
          if (typeof p.toolName === "string" && p.toolName) {
            parts.push(`<tool_response>${JSON.stringify({ name: p.toolName, result: val })}</tool_response>`);
          } else {
            parts.push(typeof val === "string" ? val : JSON.stringify(val));
          }
        }
      }
      text = parts.join("\n");
    }
    if (!text.trim()) continue;
    if (msg.role === "system" || msg.role === "user" || msg.role === "assistant") {
      out.push({ role: msg.role, content: text });
    } else {
      out.push({ role: "user", content: text });
    }
  }
  return out;
}

function summarizeToolSchema(schema: Record<string, unknown> | undefined): string {
  if (!schema || typeof schema !== "object") return "{}";
  const props = schema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return "{}";
  const reqSet = new Set(Array.isArray(schema.required) ? (schema.required as unknown[]).filter((x): x is string => typeof x === "string") : []);
  const entries: string[] = [];
  for (const [key, rawDef] of Object.entries(props as Record<string, unknown>).slice(0, 12)) {
    const def = rawDef && typeof rawDef === "object" ? (rawDef as { type?: unknown }) : undefined;
    const t = typeof def?.type === "string" ? def.type : "any";
    entries.push(`${key}${reqSet.has(key) ? "*" : ""}:${t}`);
  }
  return `{${entries.join(", ")}}`;
}

/** ASCII-only lowercase preserving exact UTF-16 code-unit length for all Unicode inputs (e.g. `İ`). */
function toAsciiLower(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : raw[i];
  }
  return out;
}

/** Filters `callOptions.tools` down to active browser-local function tools honoring `toolChoice`, allowlist, MCP exclusion, and provenance verification. */
export function resolveActiveLocalTools(
  tools: readonly V4FunctionTool[] | undefined,
  toolChoice?: V4ToolChoice,
  allowedLocalToolNames?: ReadonlySet<string>,
  blockedRemoteToolNames?: ReadonlySet<string>,
  verifyLocalTool?: (tool: V4FunctionTool) => boolean,
): V4FunctionTool[] {
  if (!tools || tools.length === 0 || toolChoice?.type === "none") return [];
  const fnTools = tools.filter(
    (t): t is V4FunctionTool =>
      Boolean(
        t &&
          t.type === "function" &&
          typeof t.name === "string" &&
          t.name.trim() &&
          (!allowedLocalToolNames || allowedLocalToolNames.has(t.name)) &&
          (!blockedRemoteToolNames || !blockedRemoteToolNames.has(t.name)) &&
          (!verifyLocalTool || verifyLocalTool(t)),
      ),
  );
  if (toolChoice?.type === "tool") {
    return fnTools.filter((t) => t.name === toolChoice.toolName);
  }
  return fnTools;
}

/** Builds a compact Qwen2.5/Hermes `<tool_call>` instruction block suitable for 4K–8K browser-local models. */
export function buildLocalToolsSystemPrompt(
  tools: readonly V4FunctionTool[],
  toolChoice?: V4ToolChoice,
): string {
  if (tools.length === 0) return "";
  const lines = [
    "You have access to Neurodesk tools. When a tool is needed, respond with one or more blocks in this exact format:",
    '<tool_call>{"name": "<tool_name>", "arguments": {<valid_json_arguments>}}</tool_call>',
    "Rules: call ONLY tools listed below; arguments MUST be a valid JSON object; do not invent tool results.",
  ];
  if (toolChoice?.type === "required" || toolChoice?.type === "tool") {
    lines.push("You MUST call a listed tool in this turn.");
  }
  lines.push("Available tools (* = required parameter):");
  for (const tool of tools.slice(0, 24)) {
    const desc = (tool.description ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
    const params = summarizeToolSchema(tool.inputSchema);
    lines.push(`- ${tool.name}${params !== "{}" ? ` ${params}` : ""}${desc ? `: ${desc}` : ""}`);
  }
  return lines.join("\n");
}

/** Injects tool definitions into the system prompt without mutating the input array. */
export function injectLocalToolsPrompt(
  messages: readonly LocalChatMessage[],
  tools: readonly V4FunctionTool[],
  toolChoice?: V4ToolChoice,
): LocalChatMessage[] {
  const block = buildLocalToolsSystemPrompt(tools, toolChoice);
  if (!block) return [...messages];
  const copy = messages.map((m) => ({ ...m }));
  const sysIdx = copy.findIndex((m) => m.role === "system");
  if (sysIdx >= 0) {
    copy[sysIdx] = {
      role: "system",
      content: `${copy[sysIdx].content}\n\n${block}`,
    };
  } else {
    copy.unshift({ role: "system", content: block });
  }
  return copy;
}

let localToolCallSeq = 0;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

/**
 * Finds the exclusive end index of a balanced JSON object starting at `startIdx` (`raw[startIdx] === "{"`).
 * Respects JSON string literals and backslash escapes so `}` or `</tool_call>` inside strings
 * never terminate parsing prematurely. Returns -1 if unbalanced.
 */
function findJsonObjectEnd(raw: string, startIdx: number): number {
  if (raw[startIdx] !== "{") return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

const TOOL_CALL_CLOSE_TAG = "</tool_call>";

/**
 * Extracts and strictly validates `<tool_call>{"name": "...", "arguments": {...}}</tool_call>`
 * blocks emitted by Qwen2.5/Hermes-style local models.
 * Uses a JSON-aware scanner so:
 * - `</tool_call>` literals inside JSON string arguments never truncate the call early;
 * - malformed or incomplete `<tool_call>` prefixes recover at the next opener without swallowing valid calls;
 * - unknown tool names, malformed JSON, or non-object arguments are left untouched as visible text.
 */
export function parseLocalToolCalls(
  rawText: string,
  allowedTools: readonly V4FunctionTool[],
  options: { preserveLeadingWhitespace?: boolean } = {},
): { text: string; toolCalls: ParsedLocalToolCall[] } {
  if (!rawText || allowedTools.length === 0) {
    return { text: rawText, toolCalls: [] };
  }
  const allowedNames = new Set(allowedTools.map((t) => t.name));
  const toolCalls: ParsedLocalToolCall[] = [];
  const lower = toAsciiLower(rawText);

  let outText = "";
  let lastCopied = 0;
  let searchPos = 0;

  while (searchPos < rawText.length) {
    const openIdx = lower.indexOf(TOOL_CALL_OPEN_TAG, searchPos);
    if (openIdx < 0) break;

    let cursor = openIdx + TOOL_CALL_OPEN_TAG.length;
    while (cursor < rawText.length && /\s/.test(rawText[cursor])) cursor++;

    let hasFence = false;
    if (rawText.startsWith("```", cursor)) {
      hasFence = true;
      cursor += 3;
      if (lower.startsWith("json", cursor)) cursor += 4;
      while (cursor < rawText.length && /\s/.test(rawText[cursor])) cursor++;
    }

    const jsonEnd = cursor < rawText.length && rawText[cursor] === "{" ? findJsonObjectEnd(rawText, cursor) : -1;
    if (jsonEnd < 0) {
      // Malformed/incomplete opener: advance past just this opener so later valid blocks recover.
      searchPos = openIdx + TOOL_CALL_OPEN_TAG.length;
      continue;
    }

    let afterJson = jsonEnd;
    while (afterJson < rawText.length && /\s/.test(rawText[afterJson])) afterJson++;
    if (hasFence) {
      if (!rawText.startsWith("```", afterJson)) {
        searchPos = openIdx + TOOL_CALL_OPEN_TAG.length;
        continue;
      }
      afterJson += 3;
      while (afterJson < rawText.length && /\s/.test(rawText[afterJson])) afterJson++;
    }

    if (!lower.startsWith(TOOL_CALL_CLOSE_TAG, afterJson)) {
      searchPos = openIdx + TOOL_CALL_OPEN_TAG.length;
      continue;
    }
    const blockEnd = afterJson + TOOL_CALL_CLOSE_TAG.length;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText.slice(cursor, jsonEnd));
    } catch {
      searchPos = openIdx + TOOL_CALL_OPEN_TAG.length;
      continue;
    }
    if (!isPlainRecord(parsed)) {
      searchPos = openIdx + TOOL_CALL_OPEN_TAG.length;
      continue;
    }
    const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
    if (!name || !allowedNames.has(name)) {
      searchPos = blockEnd;
      continue;
    }

    let argsRaw: unknown = "arguments" in parsed ? parsed.arguments : "input" in parsed ? parsed.input : {};
    if (typeof argsRaw === "string") {
      try {
        argsRaw = JSON.parse(argsRaw);
      } catch {
        searchPos = blockEnd;
        continue;
      }
    }
    if (argsRaw === undefined) argsRaw = {};
    if (!isPlainRecord(argsRaw)) {
      searchPos = blockEnd;
      continue;
    }

    outText += rawText.slice(lastCopied, openIdx);
    lastCopied = blockEnd;
    searchPos = blockEnd;
    localToolCallSeq += 1;
    toolCalls.push({
      toolCallId: `local-call-${localToolCallSeq}-${Date.now().toString(36)}`,
      toolName: name,
      arguments: argsRaw,
    });
  }

  if (toolCalls.length === 0) {
    return { text: rawText, toolCalls: [] };
  }
  outText += rawText.slice(lastCopied);
  const finalText = options.preserveLeadingWhitespace ? outText.trimEnd() : outText.trim();
  return { text: finalText, toolCalls };
}

const TOOL_CALL_OPEN_TAG = "<tool_call>";

/** Returns how many trailing characters of `buf` form a prefix of `<tool_call>` (ASCII case-insensitive, length-preserving). */
function trailingToolTagPrefixLength(buf: string): number {
  const lower = toAsciiLower(buf);
  const maxCheck = Math.min(lower.length, TOOL_CALL_OPEN_TAG.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (lower.endsWith(TOOL_CALL_OPEN_TAG.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/** Resolves the self-hosted `vendor/transformers/` URLs relative to JupyterLab's URL. */
export function resolveTransformersVendorUrls(baseHref?: string): {
  moduleUrl: string;
  wasmDir: string;
} {
  const href = baseHref ?? (typeof location !== "undefined" ? location.href : "http://localhost/jupyter/lab/index.html");
  const parsed = new URL(href);
  const idx = parsed.pathname.indexOf("/jupyter/");
  const jupyterRoot = idx >= 0 ? `${parsed.origin}${parsed.pathname.slice(0, idx)}/jupyter/` : new URL("../", parsed).href;
  const wasmDir = new URL("vendor/transformers/", jupyterRoot).href;
  const moduleUrl = new URL("transformers.min.js", wasmDir).href;
  return { moduleUrl, wasmDir };
}

function approxTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("Local LLM generation aborted.");
  err.name = "AbortError";
  return err;
}

function isLoopbackHost(): boolean {
  if (typeof location === "undefined") return false;
  return location.hostname === "127.0.0.1" || location.hostname === "localhost";
}

export interface InterruptableStoppingCriteriaLike {
  interrupted?: boolean;
  interrupt(): void;
  reset?(): void;
}

export interface TransformersProgressEvent {
  status?: string;
  file?: string;
  progress?: number;
  loaded?: number;
  total?: number;
}

export interface TransformersPipelineLike {
  (
    messages: LocalChatMessage[],
    opts?: Record<string, unknown>,
  ): Promise<Array<{ generated_text?: unknown }>>;
  tokenizer?: unknown;
  dispose?: () => Promise<void> | void;
}

export interface TransformersModuleLike {
  env: {
    allowLocalModels: boolean;
    useBrowserCache: boolean;
    backends?: {
      onnx?: {
        wasm?: {
          wasmPaths?: string;
        };
      };
    };
  };
  pipeline: (
    task: string,
    model: string,
    opts?: Record<string, unknown>,
  ) => Promise<TransformersPipelineLike>;
  TextStreamer?: new (
    tokenizer: unknown,
    opts?: { skip_prompt?: boolean; skip_special_tokens?: boolean; callback_function?: (text: string) => void },
  ) => unknown;
  InterruptableStoppingCriteria?: new () => InterruptableStoppingCriteriaLike;
}

interface CachedPipelineEntry {
  key: string;
  device: "webgpu" | "wasm";
  pipe: TransformersPipelineLike;
  transformers: TransformersModuleLike;
}

let cachedTransformersPromise: Promise<TransformersModuleLike> | undefined;

async function loadSelfHostedTransformers(baseHref?: string): Promise<TransformersModuleLike> {
  if (!cachedTransformersPromise) {
    const { moduleUrl, wasmDir } = resolveTransformersVendorUrls(baseHref);
    // Use dynamic import via Function so Vite/Webpack/Rspack never try to statically bundle
    // the self-hosted runtime vendor script into the JupyterLab extension.
    const dynamicImport = new Function("u", "return import(u)") as (u: string) => Promise<TransformersModuleLike>;
    cachedTransformersPromise = dynamicImport(moduleUrl)
      .then((mod) => {
        mod.env.allowLocalModels = false;
        mod.env.useBrowserCache = true;
        if (mod.env.backends?.onnx?.wasm) {
          mod.env.backends.onnx.wasm.wasmPaths = wasmDir;
        }
        return mod;
      })
      .catch((err) => {
        cachedTransformersPromise = undefined;
        throw err;
      });
  }
  return cachedTransformersPromise;
}

async function hasUsableWebGpu(): Promise<boolean> {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) return false;
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter?: () => Promise<unknown> } }).gpu;
    if (!gpu?.requestAdapter) return false;
    return Boolean(await gpu.requestAdapter());
  } catch {
    return false;
  }
}

export interface TransformersRunnerDeps {
  loadTransformers: () => Promise<TransformersModuleLike>;
  hasWebGpu?: () => Promise<boolean>;
  onStatus?: LocalLlmStatusListener;
}

/**
 * Creates a serialized, abort-aware Transformers.js local generator runner:
 * - Serializes ONNX pipeline execution so concurrent prompts never race on the same session.
 * - Deduplicates concurrent loads per `modelId`, reports monotonic multi-file weight download
 *   progress via `onStatus` (and the module-level status bus), and disposes evicted pipelines.
 * - Connects `req.abortSignal` to Transformers.js `InterruptableStoppingCriteria` for true mid-stream cancellation.
 */
export function createTransformersLocalRunner(deps: TransformersRunnerDeps): LocalGenerateFn {
  let cachedPipeline: CachedPipelineEntry | undefined;
  const loadingPipelines = new Map<string, Promise<CachedPipelineEntry>>();
  let inferenceQueue: Promise<void> = Promise.resolve();

  const reportStatus = (status: LocalLlmStatus) => {
    deps.onStatus?.(status);
    emitLocalLlmStatus(status);
  };

  const isWeightAsset = (file: string): boolean =>
    /\.(onnx|onnx_data|bin|safetensors|wasm)$/i.test(file);

  const makeProgressCallback = (modelId: string, device: "webgpu" | "wasm") => {
    const files = new Map<string, { loaded: number; total: number; isWeight: boolean }>();
    let bestWeightPct = 0;
    let lastEmitAt = 0;

    return (ev: TransformersProgressEvent) => {
      if (!ev || typeof ev !== "object") return;
      const rawFile = typeof ev.file === "string" && ev.file ? ev.file : "";
      const key = rawFile || "__model__";
      const prev = files.get(key) ?? {
        loaded: 0,
        total: 0,
        isWeight: rawFile ? isWeightAsset(rawFile) : true,
      };
      if (typeof ev.total === "number" && Number.isFinite(ev.total) && ev.total > 0) {
        prev.total = Math.max(prev.total, ev.total);
      }
      if (typeof ev.loaded === "number" && Number.isFinite(ev.loaded) && ev.loaded >= 0) {
        prev.loaded = Math.max(prev.loaded, ev.loaded);
      } else if (ev.status === "done" && prev.total > 0) {
        prev.loaded = prev.total;
      }
      files.set(key, prev);

      let weightLoaded = 0;
      let weightTotal = 0;
      let hasWeight = false;
      for (const entry of files.values()) {
        if (!entry.isWeight) continue;
        hasWeight = true;
        weightLoaded += Math.min(entry.loaded, entry.total > 0 ? entry.total : entry.loaded);
        weightTotal += entry.total;
      }

      // Never report 100% while still in phase="loading" (small files like config.json
      // finish before multi-hundred-MB .onnx weights announce their Content-Length),
      // and keep weight progress strictly monotonic within a load attempt.
      let pct = bestWeightPct;
      if (hasWeight && weightTotal > 0) {
        const rawPct = Math.max(0, Math.min(99, Math.round((weightLoaded / weightTotal) * 100)));
        bestWeightPct = Math.max(bestWeightPct, rawPct);
        pct = bestWeightPct;
      } else if (hasWeight && typeof ev.progress === "number" && Number.isFinite(ev.progress)) {
        const rawPct = Math.max(0, Math.min(99, Math.round(ev.progress)));
        bestWeightPct = Math.max(bestWeightPct, rawPct);
        pct = bestWeightPct;
      }

      const now = Date.now();
      const forceEmit = ev.status === "initiate" || ev.status === "done" || ev.status === "ready";
      if (!forceEmit && now - lastEmitAt < 80) return;
      lastEmitAt = now;

      reportStatus({
        phase: "loading",
        modelId,
        device,
        progress: pct,
        file: rawFile || undefined,
        loadedBytes: weightLoaded > 0 ? weightLoaded : undefined,
        totalBytes: weightTotal > 0 ? weightTotal : undefined,
      });
    };
  };

  const ensureLocalPipeline = async (modelId: string): Promise<CachedPipelineEntry> => {
    if (cachedPipeline && cachedPipeline.key === modelId) return cachedPipeline;
    const inflight = loadingPipelines.get(modelId);
    if (inflight) return inflight;

    const loadPromise = (async () => {
      try {
        const transformers = await deps.loadTransformers();
        const dtypes = BROWSER_LOCAL_MODEL_DTYPES[modelId] ?? { webgpu: "q4f16", wasm: "q4" };
        const tryWebGpu = await (deps.hasWebGpu ?? hasUsableWebGpu)();
        let next: CachedPipelineEntry | undefined;
        if (tryWebGpu) {
          reportStatus({ phase: "loading", modelId, device: "webgpu", progress: 0 });
          try {
            const pipe = await transformers.pipeline("text-generation", modelId, {
              device: "webgpu",
              dtype: dtypes.webgpu,
              progress_callback: makeProgressCallback(modelId, "webgpu"),
            });
            next = { key: modelId, device: "webgpu", pipe, transformers };
          } catch {
            // Fall back to WASM below
          }
        }
        if (!next) {
          reportStatus({ phase: "loading", modelId, device: "wasm", progress: 0 });
          const pipe = await transformers.pipeline("text-generation", modelId, {
            device: "wasm",
            dtype: dtypes.wasm,
            progress_callback: makeProgressCallback(modelId, "wasm"),
          });
          next = { key: modelId, device: "wasm", pipe, transformers };
        }
        const prev = cachedPipeline;
        cachedPipeline = next;
        reportStatus({ phase: "ready", modelId, device: next.device, progress: 100 });
        if (prev && prev !== next) {
          try {
            await prev.pipe.dispose?.();
          } catch {
            // Best-effort GPU/WASM session cleanup
          }
        }
        return next;
      } catch (err) {
        reportStatus({
          phase: "error",
          modelId,
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    })();

    loadingPipelines.set(modelId, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (loadingPipelines.get(modelId) === loadPromise) {
        loadingPipelines.delete(modelId);
      }
    }
  };

  const executeOnce = async (req: LocalGenerateRequest): Promise<LocalGenerateResult> => {
    if (req.abortSignal?.aborted) throw makeAbortError(req.abortSignal);
    const { pipe, device, transformers } = await ensureLocalPipeline(req.modelId);
    if (req.abortSignal?.aborted) throw makeAbortError(req.abortSignal);

    reportStatus({ phase: "generating", modelId: req.modelId, device, progress: 100 });

    const stoppingCriteria = transformers.InterruptableStoppingCriteria
      ? new transformers.InterruptableStoppingCriteria()
      : undefined;
    const onAbort = () => {
      stoppingCriteria?.interrupt();
    };
    if (req.abortSignal) {
      if (req.abortSignal.aborted) {
        onAbort();
        throw makeAbortError(req.abortSignal);
      }
      req.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    let streamed = "";
    const streamer =
      req.onToken && transformers.TextStreamer && pipe.tokenizer
        ? new transformers.TextStreamer(pipe.tokenizer, {
            skip_prompt: true,
            skip_special_tokens: true,
            callback_function: (delta: string) => {
              if (req.abortSignal?.aborted) {
                stoppingCriteria?.interrupt();
                return;
              }
              if (delta) {
                streamed += delta;
                req.onToken?.(delta);
              }
            },
          })
        : undefined;

    const maxNewTokens = Math.max(16, Math.min(2048, req.maxOutputTokens ?? 512));
    const temperature = req.temperature ?? 0.4;
    let output: Array<{ generated_text?: unknown }>;
    try {
      output = await pipe(req.messages, {
        max_new_tokens: maxNewTokens,
        do_sample: temperature > 0.05,
        ...(temperature > 0.05 ? { temperature } : {}),
        ...(streamer ? { streamer } : {}),
        ...(stoppingCriteria ? { stopping_criteria: [stoppingCriteria] } : {}),
      });
    } finally {
      req.abortSignal?.removeEventListener("abort", onAbort);
      reportStatus({ phase: "ready", modelId: req.modelId, device, progress: 100 });
    }
    if (req.abortSignal?.aborted) throw makeAbortError(req.abortSignal);

    const first = output?.[0]?.generated_text;
    let text = streamed;
    if (!text) {
      if (typeof first === "string") {
        text = first;
      } else if (Array.isArray(first)) {
        const lastMsg = first[first.length - 1] as { content?: unknown } | undefined;
        text = typeof lastMsg?.content === "string" ? lastMsg.content : "";
      }
      if (text && req.onToken) req.onToken(text);
    }
    return { text, device };
  };

  return (req: LocalGenerateRequest): Promise<LocalGenerateResult> => {
    if (req.abortSignal?.aborted) {
      return Promise.reject(makeAbortError(req.abortSignal));
    }
    let abortedEarly = false;
    const prevTurn = inferenceQueue;
    let releaseTurn!: () => void;
    inferenceQueue = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const runPromise = (async () => {
      try {
        await prevTurn;
        if (abortedEarly || req.abortSignal?.aborted) {
          throw makeAbortError(req.abortSignal);
        }
        return await executeOnce(req);
      } finally {
        releaseTurn();
      }
    })();
    if (!req.abortSignal) return runPromise;
    return new Promise<LocalGenerateResult>((resolve, reject) => {
      const signal = req.abortSignal!;
      const onAbort = () => {
        abortedEarly = true;
        reject(makeAbortError(signal));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      runPromise.then(
        (res) => {
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  };
}

let defaultRunner: LocalGenerateFn | undefined;
let defaultRunnerBaseHref: string | undefined;

async function runTransformersLocalGenerate(
  req: LocalGenerateRequest,
  baseHref?: string,
): Promise<LocalGenerateResult> {
  if (!defaultRunner || defaultRunnerBaseHref !== baseHref) {
    defaultRunnerBaseHref = baseHref;
    defaultRunner = createTransformersLocalRunner({
      loadTransformers: () => loadSelfHostedTransformers(baseHref),
      hasWebGpu: hasUsableWebGpu,
    });
  }
  return defaultRunner(req);
}

function resolveRuntimeGenerator(options: BrowserLocalModelOptions): LocalGenerateFn {
  if (options.generate) return options.generate;
  return async (req) => {
    // Allow loopback-only E2E tests (`127.0.0.1` / `localhost`) to inject a deterministic zero-network
    // responder so Playwright can verify the full Jupyternaut provider registry + tool-calling + streaming UI.
    if (isLoopbackHost()) {
      const hook = (globalThis as { __neurodeskLocalLlmGenerate?: LocalGenerateFn }).__neurodeskLocalLlmGenerate;
      if (typeof hook === "function") {
        emitLocalLlmStatus({ phase: "generating", modelId: req.modelId, device: "mock", progress: 100 });
        try {
          const out = await hook(req);
          emitLocalLlmStatus({
            phase: "ready",
            modelId: req.modelId,
            device: out.device ?? "mock",
            progress: 100,
          });
          return out;
        } catch (err) {
          emitLocalLlmStatus({
            phase: "error",
            modelId: req.modelId,
            message: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      }
    }
    return await runTransformersLocalGenerate(req, options.baseHref);
  };
}

const browserLocalLanguageModels = new WeakSet<object>();

/** Returns true ONLY for language-model instances constructed by `createBrowserLocalLanguageModel`. */
export function isBrowserLocalLanguageModel(model: unknown): boolean {
  return Boolean(model && typeof model === "object" && browserLocalLanguageModels.has(model));
}

/**
 * Creates a Vercel AI SDK v4 (`specificationVersion: "v4"`) LanguageModel backed
 * by Neurodesk's self-hosted Transformers.js / ONNX Runtime Web (WebGPU with WASM fallback),
 * with Qwen2.5/Hermes `<tool_call>` tool-calling support validated against declared tools.
 */
export function createBrowserLocalLanguageModel(
  modelId: string = BROWSER_LOCAL_MODELS[0],
  options: BrowserLocalModelOptions = {},
) {
  const effectiveModelId = modelId.trim() || BROWSER_LOCAL_MODELS[0];
  const generate = resolveRuntimeGenerator(options);

  const buildUsage = (messages: LocalChatMessage[], text: string) => {
    const inputTotal = messages.reduce((sum, m) => sum + approxTokens(m.content), 0);
    const outputTotal = approxTokens(text);
    return {
      inputTokens: {
        total: inputTotal,
        noCache: inputTotal,
        cacheRead: 0,
        cacheWrite: 0,
      },
      outputTokens: {
        total: outputTotal,
        text: outputTotal,
        reasoning: 0,
      },
    };
  };

  const resolveSafeToolsForTurn = async (callOptions: V4CallOptions): Promise<V4FunctionTool[]> => {
    const allowedLocal = options.allowedLocalToolNames?.();
    let blockedRemote: ReadonlySet<string> | undefined;
    if (options.getBlockedRemoteToolNames) {
      try {
        blockedRemote = await options.getBlockedRemoteToolNames();
      } catch {
        // Fail closed: if we cannot inspect active remote MCP tools, expose zero tools for this turn.
        return [];
      }
    }
    return resolveActiveLocalTools(
      callOptions.tools,
      callOptions.toolChoice,
      allowedLocal,
      blockedRemote,
      options.verifyLocalTool,
    );
  };

  const model = {
    specificationVersion: "v4" as const,
    provider: BROWSER_LOCAL_PROVIDER_ID,
    modelId: effectiveModelId,
    supportedUrls: {} as Record<string, RegExp[]>,

    async doGenerate(callOptions: V4CallOptions) {
      if (callOptions.abortSignal?.aborted) {
        throw makeAbortError(callOptions.abortSignal);
      }
      const activeTools = await resolveSafeToolsForTurn(callOptions);
      const baseMessages = extractPromptMessages(callOptions.prompt);
      const messages = injectLocalToolsPrompt(baseMessages, activeTools, callOptions.toolChoice);
      const res = await generate({
        modelId: effectiveModelId,
        messages,
        maxOutputTokens: callOptions.maxOutputTokens,
        temperature: callOptions.temperature,
        abortSignal: callOptions.abortSignal,
      });
      if (callOptions.abortSignal?.aborted) {
        throw makeAbortError(callOptions.abortSignal);
      }
      const parsed = parseLocalToolCalls(res.text, activeTools);
      const content: Array<
        | { type: "text"; text: string }
        | { type: "tool-call"; toolCallId: string; toolName: string; input: string }
      > = [];
      if (parsed.text || parsed.toolCalls.length === 0) {
        content.push({ type: "text", text: parsed.text });
      }
      for (const tc of parsed.toolCalls) {
        content.push({
          type: "tool-call",
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          input: JSON.stringify(tc.arguments),
        });
      }
      const hasCalls = parsed.toolCalls.length > 0;
      return {
        content,
        finishReason: hasCalls
          ? { unified: "tool-calls" as const, raw: "tool_calls" }
          : { unified: "stop" as const, raw: "stop" },
        usage: buildUsage(messages, res.text),
        request: { body: { model: effectiveModelId, messages } },
        response: {
          id: `local-${Date.now()}`,
          timestamp: new Date(),
          modelId: effectiveModelId,
        },
        warnings: [] as unknown[],
      };
    },

    async doStream(callOptions: V4CallOptions) {
      if (callOptions.abortSignal?.aborted) {
        throw makeAbortError(callOptions.abortSignal);
      }
      const activeTools = await resolveSafeToolsForTurn(callOptions);
      const baseMessages = extractPromptMessages(callOptions.prompt);
      const messages = injectLocalToolsPrompt(baseMessages, activeTools, callOptions.toolChoice);
      let cancelled = false;
      const streamAbort = new AbortController();
      const forwardAbort = () => {
        if (!streamAbort.signal.aborted) {
          streamAbort.abort(makeAbortError(callOptions.abortSignal));
        }
      };
      if (callOptions.abortSignal) {
        callOptions.abortSignal.addEventListener("abort", forwardAbort, { once: true });
      }
      const stream = new ReadableStream({
        async start(controller) {
          let startedText = false;
          let emittedText = "";
          let rawAccumulated = "";
          let pendingText = "";
          let sawToolCallTag = false;

          const enqueueText = (chunk: string) => {
            if (!chunk || cancelled || streamAbort.signal.aborted) return;
            if (!startedText) {
              controller.enqueue({ type: "text-start", id: "0" });
              startedText = true;
            }
            emittedText += chunk;
            controller.enqueue({ type: "text-delta", id: "0", delta: chunk });
          };

          const emitDelta = (delta: string) => {
            if (cancelled || streamAbort.signal.aborted || !delta) return;
            rawAccumulated += delta;
            if (activeTools.length === 0) {
              enqueueText(delta);
              return;
            }
            if (sawToolCallTag) return;
            pendingText += delta;
            const lowerPending = toAsciiLower(pendingText);
            const openIdx = lowerPending.indexOf(TOOL_CALL_OPEN_TAG);
            if (openIdx >= 0) {
              const before = pendingText.slice(0, openIdx);
              if (before) enqueueText(before);
              pendingText = "";
              sawToolCallTag = true;
              return;
            }
            const holdLen = trailingToolTagPrefixLength(pendingText);
            const flushable = pendingText.slice(0, pendingText.length - holdLen);
            if (flushable) {
              enqueueText(flushable);
              pendingText = pendingText.slice(flushable.length);
            }
          };

          try {
            controller.enqueue({ type: "stream-start", warnings: [] });
            const res = await generate({
              modelId: effectiveModelId,
              messages,
              maxOutputTokens: callOptions.maxOutputTokens,
              temperature: callOptions.temperature,
              abortSignal: streamAbort.signal,
              onToken: emitDelta,
            });
            if (cancelled || streamAbort.signal.aborted) {
              if (!cancelled) {
                controller.error(makeAbortError(streamAbort.signal));
              }
              return;
            }
            const fullRaw = rawAccumulated || res.text || "";
            const parsed = parseLocalToolCalls(fullRaw, activeTools, {
              preserveLeadingWhitespace: emittedText.length > 0,
            });

            if (parsed.toolCalls.length === 0) {
              if (pendingText) {
                enqueueText(pendingText);
                pendingText = "";
              }
              if (fullRaw.length > emittedText.length && fullRaw.startsWith(emittedText)) {
                enqueueText(fullRaw.slice(emittedText.length));
              } else if (!emittedText && fullRaw) {
                enqueueText(fullRaw);
              }
              if (!startedText) {
                controller.enqueue({ type: "text-start", id: "0" });
                startedText = true;
              }
              controller.enqueue({ type: "text-end", id: "0" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: buildUsage(messages, fullRaw),
              });
              controller.close();
              return;
            }

            // Flush any clean text after valid `<tool_call>` blocks without duplicating already-emitted text.
            if (parsed.text.startsWith(emittedText) && parsed.text.length > emittedText.length) {
              enqueueText(parsed.text.slice(emittedText.length));
            } else if (!emittedText && parsed.text) {
              enqueueText(parsed.text);
            }
            if (startedText) {
              controller.enqueue({ type: "text-end", id: "0" });
            }
            for (const tc of parsed.toolCalls) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: tc.toolCallId,
                toolName: tc.toolName,
                input: JSON.stringify(tc.arguments),
              });
            }
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: buildUsage(messages, fullRaw),
            });
            controller.close();
          } catch (err) {
            if (!cancelled) {
              controller.error(err);
            }
          } finally {
            callOptions.abortSignal?.removeEventListener("abort", forwardAbort);
          }
        },
        cancel() {
          cancelled = true;
          callOptions.abortSignal?.removeEventListener("abort", forwardAbort);
          if (!streamAbort.signal.aborted) {
            streamAbort.abort(makeAbortError());
          }
        },
      });

      return {
        stream,
        request: { body: { model: effectiveModelId, messages } },
        response: { headers: {} as Record<string, string> },
      };
    },
  };
  browserLocalLanguageModels.add(model);
  return model;
}

/** Structural contract for Jupyternaut `AgentManager` used by the zero-egress runtime guard. */
export interface GuardableAgentManager {
  activeProvider?: string;
  selectedAgentTools?: Record<string, unknown>;
  _history?: unknown[];
  _settingsModel?: {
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
  touchedLocal: boolean;
  generationStarted: boolean;
  generationBlocked: boolean;
  usedProxy: boolean;
  readonly onGenerationStart?: () => void;
  readonly onGenerationEnd?: () => void;
}

interface ManagerPrivacyBridge {
  markLocalTainted: () => void;
  runWithTrustedRemoteHistory: <T>(fn: () => Promise<T>) => Promise<T>;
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
  if (typeof message === "string") return message === body;
  if (Array.isArray(message)) {
    return message.some(
      (part) => part && typeof part === "object" && (part as { text?: unknown }).text === body,
    );
  }
  if (message && typeof message === "object") {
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
  private readonly revokedKey: string;
  private remoteWriteSeq = 0;
  private hasOwnLocalShardWrites = false;
  private hasOwnRevokedWrites = false;
  private ownRevokedDirty = false;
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
    this.revokedKey = `${LOCAL_CHAT_REVOKED_PREFIX}${this.writerId}`;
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
    return (
      this.ownRevokedIds.length > 0 &&
      (this.ownRevokedDirty || !this.hasOwnRevokedWrites || !this.lastShardRaws.has(this.revokedKey))
    );
  }

  private persistRevokedShard(revokedIds: readonly string[] = this.ownRevokedIds): { ok: boolean; quotaError: boolean } {
    if (!this.storage || revokedIds.length === 0) return { ok: true, quotaError: false };
    const payload: PersistedRevokedShard = {
      updatedAt: nextPrivacyTimestamp(),
      revokedRemoteIds: [...revokedIds],
    };
    try {
      this.storage.setItem(this.revokedKey, JSON.stringify(payload));
      this.hasOwnRevokedWrites = true;
      if (revokedIds === this.ownRevokedIds) {
        this.ownRevokedDirty = false;
      }
      return { ok: true, quotaError: false };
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
      if (!k || k === this.revokedKey || k === this.localShardKey) continue;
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

  private persistRevokedShardWithQuotaRetry(): boolean {
    if (!this.storage || this.ownRevokedIds.length === 0) return true;
    let freedAny = false;
    let lastWasQuotaError = false;
    const maxEvictRounds = 5;
    for (let attempt = 0; attempt <= maxEvictRounds; attempt++) {
      const res = this.persistRevokedShard();
      if (res.ok) {
        if (freedAny) this.refreshFromDisk();
        return true;
      }
      lastWasQuotaError = res.quotaError;
      if (!res.quotaError || attempt === maxEvictRounds) break;
      // Non-recursive: evict only pure-remote shards (requiring zero quota) to free space for `:r:`.
      const freed = this.pruneExcessShards(undefined, undefined, 1 << attempt, true);
      if (freed > 0) freedAny = true;
      else break;
    }
    // Zero-quota fail-closed fallback (ONLY when the final failure was a quota error — never on SecurityError!):
    // remove pure-remote shards or clear remote grants from local-bearing records, then retry `:r:` once!
    if (lastWasQuotaError) {
      const removedGrants = this.removeRemoteShardsContaining(new Set(this.ownRevokedIds));
      if (removedGrants > 0) {
        freedAny = true;
        if (this.persistRevokedShard().ok) {
          this.refreshFromDisk();
          return true;
        }
      }
    }
    if (freedAny) this.refreshFromDisk();
    return false;
  }

  private pruneExcessShards(
    protectedRemoteKey?: string,
    protectedRemoteIds?: readonly string[],
    forceEvictCount = 0,
    onlyZeroRevocationVictims = false,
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
      if (!k || k === this.revokedKey) continue;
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

    // Fast path for quota recovery when freeing space FOR `:r:` (pure-remote victims only, no recursion,
    // never deleting mixed or local-only shards that carry localChatKeys/localMessageIds/revokedRemoteIds).
    if (onlyZeroRevocationVictims) {
      const count = Math.min(pureRemoteCandidates.length, Math.max(0, forceEvictCount));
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

    // Select budget victims (oldest remote excess + oldest local excess), plus ONLY pure-remote
    // candidates when `forceEvictCount > 0` under quota pressure (so quota recovery never deletes
    // mixed or local-only shards carrying `localChatKeys`/`localMessageIds`/`revokedRemoteIds`).
    const victimSet = new Set<{ key: string; raw: string; state: PersistedLocalChatShard }>();
    for (let i = 0; i < Math.min(remoteBudgetExcess, otherRemoteShards.length); i++) {
      victimSet.add(otherRemoteShards[i]);
    }
    for (let i = 0; i < Math.min(localBudgetExcess, otherLocalOnlyShards.length); i++) {
      victimSet.add(otherLocalOnlyShards[i]);
    }
    const targetCount = Math.max(
      victimSet.size,
      Math.min(victimSet.size + pureRemoteCandidates.length, Math.max(0, forceEvictCount)),
    );
    for (const c of pureRemoteCandidates) {
      if (victimSet.size >= targetCount) break;
      victimSet.add(c);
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
    // promotion on one shard never stalls deleting other pure-remote shards or future grants!
    if (candidatePromotions.length > 0) {
      const nextRevoked = [...this.ownRevokedIds, ...candidatePromotions];
      if (this.persistRevokedShard(nextRevoked).ok) {
        for (const id of candidatePromotions) addUnique(this.ownRevokedIds, id);
        this.ownRevokedDirty = false;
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

    // Under quota pressure (`forceEvictCount > 0`), if protected/colliding oldest victims prevented
    // reaching `forceEvictCount`, fall back to removing later pure-remote shards so quota recovery
    // never stalls behind a single protected shard and never deletes local-bearing shards!
    if (forceEvictCount > 0 && removedCount < forceEvictCount) {
      for (const c of pureRemoteCandidates) {
        if (removedCount >= forceEvictCount) break;
        if (victimSet.has(c)) continue;
        try {
          if (storage.getItem(c.key) !== c.raw) continue;
          storage.removeItem(c.key);
          removedCount += 1;
        } catch {
          // Ignore removal errors.
        }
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
      const maxEvictRounds = 4;
      for (let attempt = 0; attempt <= maxEvictRounds; attempt++) {
        try {
          this.storage.setItem(this.localShardKey, serialized);
          this.hasOwnLocalShardWrites = true;
          wrote = true;
          break;
        } catch (err) {
          if (!isQuotaExceededError(err) || attempt === maxEvictRounds) break;
          const freed = this.pruneExcessShards(undefined, undefined, 1 << attempt);
          if (freed > 0) freedAny = true;
          else break;
        }
      }
      if (!wrote) {
        if (freedAny) this.refreshFromDisk();
        return;
      }
    }
    this.pruneExcessShards();
    this.refreshFromDisk();
  }

  private persistWriteOnceRemoteShard(brandNewRemoteIds: readonly string[]): void {
    if (!this.storage || brandNewRemoteIds.length === 0) return;
    if (this.needsRevokedPersist() && !this.persistRevokedShardWithQuotaRetry()) {
      return;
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
        (ownChanged || !this.hasOwnLocalShardWrites || !this.lastShardRaws.has(this.localShardKey));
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
      if (this.needsRevokedPersist() && this.probeStorageMode() === "sharded") {
        this.persistRevokedShardWithQuotaRetry();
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

interface AgentBuildSnapshot {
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

/**
 * Installs runtime zero-egress enforcement, per-stream approval-implementation binding,
 * bidirectional model-identity verification, non-aborting local-history isolation, and
 * cross-provider turn abort protection on a Jupyternaut `AgentManager`:
 * 1. Filters `_buildRuntimeTools` for `Neurodesk Local` so `this._agent.tools` contains ONLY
 *    allowlisted local `IToolRegistry` implementations verified by exact object identity.
 * 2. Verifies BOTH directions of model/provider agreement (`isBrowserLocalLanguageModel(model)`
 *    vs `providerInfo.id === BROWSER_LOCAL_PROVIDER_ID`) so async provider-switch races never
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
  if (!manager || typeof manager !== "object") return false;
  if (guardedAgentManagers.has(manager)) return true;
  if (typeof manager._buildRuntimeTools !== "function" || typeof manager._rebuildAgent !== "function") {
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

  let turnDepth = 0;
  let activeTurnStartedLocal = false;
  let activeTurnAbortedForProviderSwitch = false;
  let localHistoryTainted = false;
  let trustedRemoteHistoryDepth = 0;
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
    const providerClaimsLocal = providerId === BROWSER_LOCAL_PROVIDER_ID;
    const isBrandedLocal = model !== undefined ? isBrowserLocalLanguageModel(model) : false;
    // Reject mismatches in BOTH directions (remote model labeled local OR local model labeled remote).
    const modelProviderMismatch = model !== undefined && providerClaimsLocal !== isBrandedLocal;
    const isLocalModel =
      model !== undefined ? isBrandedLocal && providerClaimsLocal : providerClaimsLocal;
    return {
      providerId,
      model,
      isLocalModel,
      modelProviderMismatch,
      tools: { ...(manager._agentConfig?.tools ?? {}) },
    };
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
    activeTurnAbortedForProviderSwitch = false;
  };

  const abortLocalTurnForProviderChange = (): void => {
    activeTurnAbortedForProviderSwitch = true;
    localHistoryTainted = true;
    if (typeof manager.stopStreaming === "function") {
      manager.stopStreaming("Switched provider while a Neurodesk Local zero-egress turn was in progress.");
    }
  };

  // Directly filters `_history` WITHOUT calling `setHistory()` (which calls `stopStreaming()`
  // and would abort an active remote controller!), keeping post-switch remote messages intact.
  const stripLocalHistoryInPlace = (): void => {
    if (!localHistoryTainted || !Array.isArray(manager._history)) return;
    manager._history = manager._history.filter(
      (m) => m && typeof m === "object" && remoteOriginMessages.has(m) && !localOriginMessages.has(m),
    );
  };

  const tagHistoryEntries = (asLocal: boolean): void => {
    if (!Array.isArray(manager._history)) return;
    for (const msg of manager._history) {
      if (!msg || typeof msg !== "object") continue;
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
  if (agentEventEmitter && typeof agentEventEmitter.emit === "function") {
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
      if (event?.type === "message_start" && typeof data?.messageId === "string" && data.messageId) {
        recordEventOrigin(`msg:${data.messageId}`, originIsLocal);
      } else if (
        (event?.type === "tool_call_start" || event?.type === "tool_call_complete") &&
        typeof data?.callId === "string" &&
        data.callId
      ) {
        recordEventOrigin(`tool:${data.callId}`, originIsLocal);
      }
      return origEmit.call(this, event);
    };
  }

  managerPrivacyBridges.set(manager, {
    markLocalTainted: () => {
      localHistoryTainted = true;
      tagHistoryEntries(true);
    },
    runWithTrustedRemoteHistory: async <T>(fn: () => Promise<T>): Promise<T> => {
      trustedRemoteHistoryDepth += 1;
      try {
        return await fn();
      } finally {
        trustedRemoteHistoryDepth -= 1;
      }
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
    if (!agent || typeof agent.stream !== "function") return;
    const origStream = agent.stream;
    // Freeze the provider, model identity, and executable tool map for THIS built agent instance
    // so approvals emitted by its streams always bind to the emitting implementation.
    const agentSnapshot = captureCurrentSnapshot();

    agent.stream = async function guardedStream(
      this: typeof agent,
      args: { messages?: unknown[]; [key: string]: unknown },
    ) {
      // Never stream through a mismatched model/provider pairing in either direction.
      if (agentSnapshot.modelProviderMismatch) {
        throw makeAbortError();
      }
      if (turnDepth > 0 && !activeTurnStartedLocal && agentSnapshot.isLocalModel) {
        activeTurnStartedLocal = true;
      }
      if (agentSnapshot.isLocalModel) {
        localHistoryTainted = true;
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

      let callArgs = args;
      if (args && Array.isArray(args.messages)) {
        let messages = args.messages;

        // Strip any local-origin messages from remote streams without calling setHistory/stopStreaming.
        if (localHistoryTainted && !agentSnapshot.isLocalModel) {
          const filtered = messages.filter(
            (m) => !(m && typeof m === "object" && localOriginMessages.has(m)),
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
          Array.isArray((lastMsg as { content?: unknown }).content)
        ) {
          const lastContent = (lastMsg as { content: unknown[] }).content;
          const approvalToToolCallId = new Map<string, string>();
          for (const msg of messages) {
            if (!msg || typeof msg !== "object") continue;
            const m = msg as { role?: string; content?: unknown };
            if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
            for (const part of m.content) {
              if (!part || typeof part !== "object") continue;
              const p = part as { type?: string; approvalId?: string; toolCallId?: string };
              if (
                p.type === "tool-approval-request" &&
                typeof p.approvalId === "string" &&
                typeof p.toolCallId === "string"
              ) {
                approvalToToolCallId.set(p.approvalId, p.toolCallId);
              }
            }
          }

          const lastMsgToolResultIds = new Set<string>();
          for (const part of lastContent) {
            if (!part || typeof part !== "object") continue;
            const p = part as { type?: string; toolCallId?: string };
            if (p.type === "tool-result" && typeof p.toolCallId === "string") {
              lastMsgToolResultIds.add(p.toolCallId);
            }
          }

          let contentChanged = false;
          const nextLastContent = lastContent.map((part) => {
            if (!part || typeof part !== "object") return part;
            const p = part as { type?: string; approvalId?: string; approved?: boolean };
            if (p.type === "tool-approval-response" && p.approved === true) {
              const aid = typeof p.approvalId === "string" ? p.approvalId : undefined;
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
      if (streamResult && typeof streamResult === "object" && "stream" in streamResult) {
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
                  if (part && typeof part === "object") {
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
                      if (typeof toolName === "string") {
                        const binding: ApprovalBinding = {
                          toolCallId,
                          toolName,
                          toolImpl: agentSnapshot.tools[toolName],
                          providerId: agentSnapshot.providerId,
                          isLocalModel: agentSnapshot.isLocalModel,
                        };
                        if (typeof approvalId === "string") {
                          approvalIdBindings.set(approvalId, binding);
                        }
                        if (typeof toolCallId === "string") {
                          toolCallBindings.set(toolCallId, binding);
                        }
                      }
                    } else if (
                      (p.type === "tool-result" || p.type === "tool-error" || p.type === "tool-output-denied") &&
                      typeof p.toolCallId === "string"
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
          return new Proxy(streamResult as object, {
            get(target, prop) {
              if (prop === "stream") return interceptedIterable;
              const val = Reflect.get(target, prop, target);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        }
      }
      return streamResult;
    };
  };

  if (typeof origSetHistory === "function") {
    manager.setHistory = function guardedSetHistory(this: GuardableAgentManager, messages: unknown[]) {
      if (trustedRemoteHistoryDepth > 0) {
        const res = origSetHistory.call(this, messages);
        // Tag the ACTUAL stored (post-sanitize/cloned) entries in `this._history`!
        if (Array.isArray(this._history)) {
          for (const m of this._history) {
            if (m && typeof m === "object") remoteOriginMessages.add(m);
          }
        }
        return res;
      }
      if (localHistoryTainted && !isCurrentAgentStrictlyLocal()) {
        const remoteOnly = messages.filter(
          (m) => m && typeof m === "object" && remoteOriginMessages.has(m) && !localOriginMessages.has(m),
        );
        const res = origSetHistory.call(this, remoteOnly);
        if (Array.isArray(this._history)) {
          for (const m of this._history) {
            if (m && typeof m === "object") remoteOriginMessages.add(m);
          }
        }
        return res;
      }
      const isLocal = isCurrentAgentStrictlyLocal();
      const res = origSetHistory.call(this, messages);
      if (isLocal) {
        localHistoryTainted = true;
        if (Array.isArray(this._history)) {
          for (const m of this._history) {
            if (m && typeof m === "object" && !remoteOriginMessages.has(m)) {
              localOriginMessages.add(m);
            }
          }
        }
      }
      return res;
    };
  }

  if (typeof origSetActiveProvider === "function") {
    manager.setActiveProvider = function guardedSetActiveProvider(
      this: GuardableAgentManager,
      provider: string,
    ) {
      const prevProvider = this.activeProvider;
      if (turnDepth > 0 && activeTurnStartedLocal && provider !== prevProvider) {
        abortLocalTurnForProviderChange();
      }
      return origSetActiveProvider.call(this, provider);
    };
  }

  if (typeof origTextResponse === "function") {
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
          ? liveProviderCfg?.provider === BROWSER_LOCAL_PROVIDER_ID
          : snap.isLocalModel;
      if (localHistoryTainted && (!snap.isLocalModel || !liveIsLocal)) {
        return "";
      }

      // Intercept ONLY this textResponse()'s own synchronous `_createModel()` call without touching
      // concurrent `initializeAgent()` / `_prepareAgentConfig()` rebuilds on the same manager!
      const savedCreateModel = this._createModel;
      let textPromise: Promise<string>;
      if (typeof savedCreateModel === "function") {
        let consumed = false;
        this._createModel = function oneShotTextResponseCreateModel(this: GuardableAgentManager) {
          this._createModel = savedCreateModel;
          consumed = true;
          return savedCreateModel.call(this).then((model) => {
            if (localHistoryTainted && !isBrowserLocalLanguageModel(model)) {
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

  if (typeof origGenerateResponse === "function") {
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
      if (turn?.startedLocal && (!entrySnap.isLocalModel || entrySnap.modelProviderMismatch)) {
        turn.generationBlocked = true;
        turn.touchedLocal = true;
        localHistoryTainted = true;
        const reason = "Switched provider before a Neurodesk Local zero-egress prompt started.";
        this._agentEvent?.emit?.({ type: "error", data: { error: new Error(reason) } });
        return;
      }

      if (turn) {
        turn.generationStarted = true;
        if (entrySnap.isLocalModel || entrySnap.providerId === BROWSER_LOCAL_PROVIDER_ID) {
          turn.touchedLocal = true;
        }
        turn.onGenerationStart?.();
        activeGenerateTurns.push(turn);
      }

      turnDepth += 1;
      let startedAsLocal = false;
      if (turnDepth === 1) {
        startedAsLocal = entrySnap.isLocalModel || entrySnap.providerId === BROWSER_LOCAL_PROVIDER_ID;
        activeTurnStartedLocal = entrySnap.isLocalModel;
        activeTurnAbortedForProviderSwitch = false;
        if (startedAsLocal) {
          localHistoryTainted = true;
          tagHistoryEntries(true);
        } else if (localHistoryTainted) {
          // Strip local-origin history directly BEFORE origGenerateResponse creates `_controller`
          // (never via `setHistory`, which aborts streaming), while keeping post-switch remote history.
          stripLocalHistoryInPlace();
        }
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

  if (typeof origStopStreaming === "function") {
    manager.stopStreaming = function guardedStopStreaming(this: GuardableAgentManager, reason?: string) {
      pendingBindings.clear();
      return origStopStreaming.call(this, reason);
    };
  }

  manager._buildRuntimeTools = function guardedBuildRuntimeTools(this: GuardableAgentManager, options) {
    if (options?.providerInfo?.id === BROWSER_LOCAL_PROVIDER_ID) {
      const safeTools: Record<string, unknown> = {};
      if (options.includeProviderTools !== false) {
        const source =
          this.selectedAgentTools && typeof this.selectedAgentTools === "object"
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
    origRebuildAgent.call(this);
    wrapAgentStreamForApprovalBinding();

    const snap = captureCurrentSnapshot();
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

    if (pendingBindings.size > 0 && typeof this.rejectToolCall === "function") {
      for (const [toolCallId, binding] of [...pendingBindings.entries()]) {
        if (!matchesSnapshot(binding, snap)) {
          pendingBindings.delete(toolCallId);
          this.rejectToolCall(toolCallId, "Tool implementation or provider changed while approval was pending.");
        }
      }
    }
  };

  if (typeof origApproveToolCall === "function") {
    manager.approveToolCall = function guardedApproveToolCall(
      this: GuardableAgentManager,
      toolCallId: string,
      reason?: string,
    ) {
      const binding = pendingBindings.get(toolCallId);
      if (binding && !matchesCurrentImplementation(binding)) {
        pendingBindings.delete(toolCallId);
        this.rejectToolCall?.(toolCallId, "Tool implementation or provider changed while approval was pending.");
        return;
      }
      return origApproveToolCall.call(this, toolCallId, reason);
    };
  }

  if (typeof origHandleApprovalRequest === "function") {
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
        (typeof approvalId === "string" ? approvalIdBindings.get(approvalId) : undefined) ??
        (typeof toolCallId === "string" ? toolCallBindings.get(toolCallId) : undefined);
      if (!binding && typeof toolName === "string") {
        const snap = captureCurrentSnapshot();
        binding = {
          toolCallId,
          toolName,
          toolImpl: snap.tools[toolName],
          providerId: snap.providerId,
          isLocalModel: snap.isLocalModel,
        };
      }
      if (binding && typeof approvalId === "string" && !approvalIdBindings.has(approvalId)) {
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
        if (result.approvalResponse && Array.isArray(result.approvalResponse.content)) {
          result.approvalResponse.content.push(denied);
        } else {
          result.approvalResponse = { role: "tool", content: [denied] };
        }
        return;
      }

      if (binding && typeof toolCallId === "string") {
        pendingBindings.set(toolCallId, binding);
      }
      try {
        await origHandleApprovalRequest.call(this, part, result);
        if (activeTurnAbortedForProviderSwitch) {
          result.aborted = true;
        }
        if (binding && !matchesCurrentImplementation(binding) && Array.isArray(result?.approvalResponse?.content)) {
          for (const entry of result.approvalResponse.content) {
            if (entry && entry.type === "tool-approval-response" && entry.approvalId === approvalId) {
              entry.approved = false;
            }
          }
        }
      } finally {
        if (typeof toolCallId === "string") {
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
  if (!persona || typeof persona !== "object") return false;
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
    if (configId === BROWSER_LOCAL_PROVIDER_ID) return true;
    const cfg = persona._settingsModel?.getProvider?.(configId);
    return cfg?.provider === BROWSER_LOCAL_PROVIDER_ID;
  };
  const isKnownRemoteProviderConfigId = (configId: string | undefined): boolean => {
    if (!configId || configId === BROWSER_LOCAL_PROVIDER_ID) return false;
    const cfg = persona._settingsModel?.getProvider?.(configId);
    return Boolean(cfg && cfg.provider && cfg.provider !== BROWSER_LOCAL_PROVIDER_ID);
  };

  const isAgentStrictlyLocal = (mgr: GuardableAgentManager | undefined): boolean =>
    Boolean(
      mgr &&
        (mgr._agentConfig?.providerInfo?.id === BROWSER_LOCAL_PROVIDER_ID ||
          (mgr._agentConfig?.model !== undefined && isBrowserLocalLanguageModel(mgr._agentConfig.model))),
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
      if (typeof origMgrGenerate === "function") {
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
            const reason = "Switched provider before a Neurodesk Local zero-egress prompt started.";
            this._agentEvent?.emit?.({ type: "error", data: { error: new Error(reason) } });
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
      if (m.metadata?.model?.id && isLocalProviderConfigId(m.metadata.model.id) && typeof m.id === "string") {
        explicitLocalIds.push(m.id);
      }
      if (typeof m.id === "string" && inFlightRemotePromptIds.has(m.id)) {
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
    if (typeof chatMsgId !== "string" || !chatMsgId) return;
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
    new Proxy(self, {
      get(target, prop) {
        if (prop === "_model" || prop === "model") {
          const m = Reflect.get(target, prop, target) as GuardableChatModel | undefined;
          if (!m || typeof m.sendMessage !== "function") return m;
          return new Proxy(m, {
            get(mTarget, mProp) {
              if (mProp === "sendMessage") {
                return async (...args: unknown[]) => {
                  const chatMsgId = await mTarget.sendMessage!(...args);
                  if (typeof chatMsgId === "string" && chatMsgId) {
                    onCaptured?.(chatMsgId);
                    recordAttributedBotMessage(chatMsgId, originIsLocal, allowRemoteMark);
                  }
                  return chatMsgId;
                };
              }
              const mv = Reflect.get(mTarget, mProp, mTarget);
              return typeof mv === "function" ? mv.bind(mTarget) : mv;
            },
            set(mTarget, mProp, value) {
              return Reflect.set(mTarget, mProp, value, mTarget);
            },
          });
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
      set(target, prop, value) {
        return Reflect.set(target, prop, value, target);
      },
    });

  const hasEventMessageAttribution = typeof persona._handleMessageStart === "function";
  if (typeof persona._handleMessageStart === "function") {
    const origHandleMessageStart = persona._handleMessageStart;
    persona._handleMessageStart = async function guardedHandleMessageStart(
      this: GuardablePersona,
      event: { type?: string; data?: { messageId?: string } },
    ) {
      const eventMsgId = typeof event?.data?.messageId === "string" ? event.data.messageId : undefined;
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
  if (typeof persona._handleToolCallStart === "function") {
    const origHandleToolCallStart = persona._handleToolCallStart;
    persona._handleToolCallStart = async function guardedHandleToolCallStart(
      this: GuardablePersona,
      event: { type?: string; data?: { callId?: string } },
    ) {
      const callId = typeof event?.data?.callId === "string" ? event.data.callId : undefined;
      const originIsLocal = resolveEventOriginIsLocal(callId ? `tool:${callId}` : undefined);
      const proxied = createSendMessageProxyPersona(this, originIsLocal, false);
      return await origHandleToolCallStart.call(proxied, event);
    };
  }
  if (typeof persona._handleToolCallComplete === "function") {
    const origHandleToolCallComplete = persona._handleToolCallComplete;
    persona._handleToolCallComplete = async function guardedHandleToolCallComplete(
      this: GuardablePersona,
      event: { type?: string; data?: { callId?: string } },
    ) {
      const callId = typeof event?.data?.callId === "string" ? event.data.callId : undefined;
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
    new Proxy(mgr, {
      get(target, prop) {
        if (prop === "generateResponse" && typeof target.generateResponse === "function") {
          return (message: unknown) => runTurnGenerateResponse(target, turn, message);
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
      set(target, prop, value) {
        return Reflect.set(target, prop, value, target);
      },
    });

  const createPersonaTurnProxy = (self: GuardablePersona, turn: LocalTurnGuardContext): GuardablePersona =>
    new Proxy(self, {
      get(target, prop) {
        if (prop === "_agent" || prop === "agentManager") {
          const mgr = Reflect.get(target, prop, target) as GuardableAgentManager | undefined;
          return mgr ? createAgentTurnProxy(mgr, turn) : mgr;
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
      set(target, prop, value) {
        return Reflect.set(target, prop, value, target);
      },
    });

  const origRespond = persona._respond;
  if (typeof origRespond === "function") {
    persona._respond = async function guardedPersonaRespond(
      this: GuardablePersona,
      messageId: string,
      body: string,
      attachments?: unknown[],
      provider?: string,
    ) {
      const chatKey = getChatKey();
      const mgr = getAgent();
      attachImplicitResolver(mgr);
      // Match Jupyternaut `_respond()` (`persona.js:119-123`): `setActiveProvider(provider)` is ONLY
      // called when `provider` resolves AND differs from `this._agent.activeProvider`. If the cached
      // agent is already local and `setActiveProvider` will be skipped, the turn still runs locally!
      const hasValidExplicitProvider = Boolean(provider && this._settingsModel?.getProvider?.(provider));
      const willSwitchProvider = Boolean(hasValidExplicitProvider && mgr?.activeProvider !== provider);
      const effectiveProviderId = hasValidExplicitProvider ? provider : mgr?.activeProvider;
      const startAgentLocal = isAgentStrictlyLocal(mgr);
      const isLocal =
        isLocalProviderConfigId(effectiveProviderId) || (!willSwitchProvider && startAgentLocal);
      const isConfirmedRemote =
        !isLocal &&
        (isKnownRemoteProviderConfigId(effectiveProviderId) ||
          (!this._settingsModel?.getProvider &&
            Boolean(mgr?._agentConfig?.providerInfo?.id) &&
            mgr?._agentConfig?.providerInfo?.id !== BROWSER_LOCAL_PROVIDER_ID &&
            !startAgentLocal));

      if (messageId) {
        knownPromptIds.add(messageId);
      }

      // Register local turns immediately; hold remote prompt IDs in-memory (`inFlightRemotePromptIds`)
      // and persist them to `store` ONLY in `finally` after confirming the turn never touched a local model!
      if (isLocal) {
        store.markLocalChat(chatKey, messageId ? [messageId] : []);
        if (mgr) managerPrivacyBridges.get(mgr)?.markLocalTainted();
      } else if (isConfirmedRemote && messageId) {
        inFlightRemotePromptIds.add(messageId);
      }

      syncReopenedLocalTaint();
      const beforeIds = new Set(
        (getModel()?.messages ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string"),
      );

      let preGenBotIds = new Set<string>();
      const turnBotReplies: GuardableChatMessage[] = [];
      const captureTurnBotReplies = (baselineIds: ReadonlySet<string>) => {
        for (const m of getModel()?.messages ?? []) {
          if (typeof m.id !== "string" || !m.id) continue;
          if (m.sender?.bot !== true) continue;
          if (baselineIds.has(m.id) || claimedBotIds.has(m.id) || knownPromptIds.has(m.id)) continue;
          claimedBotIds.add(m.id);
          turnBotReplies.push(m);
        }
      };

      const turn: LocalTurnGuardContext = {
        body,
        startedLocal: isLocal,
        touchedLocal: isLocal,
        generationStarted: false,
        generationBlocked: false,
        usedProxy: false,
        onGenerationStart: () => {
          preGenBotIds = new Set(
            (getModel()?.messages ?? [])
              .filter((m) => m.sender?.bot === true && typeof m.id === "string")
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
        await origRespond.call(turnProxy, messageId, body, attachments, provider);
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
            if (typeof m.id === "string") allLocalIds.push(m.id);
          }
          store.markLocalChat(chatKey, allLocalIds);
        } else if (isConfirmedRemote) {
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
  if (typeof origRebuildHistory === "function") {
    persona._rebuildHistory = async function guardedRebuildHistory(
      this: GuardablePersona,
      messages?: readonly GuardableChatMessage[],
    ) {
      const snap = syncReopenedLocalTaint();
      const source = messages ?? getModel()?.messages ?? [];
      const mgr = getAgent();
      const isLocal = isLocalProviderConfigId(mgr?.activeProvider) || isAgentStrictlyLocal(mgr);
      if (isLocal) {
        const chatKey = getChatKey();
        store.markLocalChat(chatKey);
        if (mgr) managerPrivacyBridges.get(mgr)?.markLocalTainted();
        return await origRebuildHistory.call(this, source);
      }
      const chatKey = getChatKey();
      // Single zero-copy O(1) snapshot for the entire history filter pass (never per-message storage reads).
      const remoteOnly = source.filter((m) => !snap.isMessageLocalOnly(chatKey, m, isLocalProviderConfigId));
      const bridge = mgr ? managerPrivacyBridges.get(mgr) : undefined;
      if (bridge) {
        return await bridge.runWithTrustedRemoteHistory(() => origRebuildHistory.call(this, remoteOnly));
      }
      return await origRebuildHistory.call(this, remoteOnly);
    };
  }

  return true;
}

/** Connects persistent local-chat history isolation to `IPersonaRegistry` for all existing & future chats. */
export function installZeroEgressPersonaRegistryGuard(
  registry: GuardablePersonaRegistry | null | undefined,
  store: LocalChatPrivacyStore = new LocalChatPrivacyStore(),
): boolean {
  if (!registry || typeof registry !== "object") return false;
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
  if (!factory || typeof factory !== "object" || typeof factory.createAgent !== "function") {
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
    const manager = origCreateAgent.apply(this, args);
    if (!installZeroEgressAgentManagerGuard(manager, deps)) {
      unguardedManagerSeen = true;
    }
    return manager;
  };

  if (Array.isArray(factory._agentManagers)) {
    for (const manager of factory._agentManagers) {
      const ok = installZeroEgressAgentManagerGuard(manager, deps);
      if (!ok) {
        unguardedManagerSeen = true;
        continue;
      }
      if (manager._agentConfig?.providerInfo?.id === BROWSER_LOCAL_PROVIDER_ID) {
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
