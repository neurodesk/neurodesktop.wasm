import {
  BROWSER_LOCAL_MODEL_DTYPES,
  BROWSER_LOCAL_MODELS,
  BROWSER_LOCAL_PROVIDER_ID,
  emitLocalLlmStatus,
  getActiveBrowserLocalModelId,
  getLocalModelMemoryWarning,
  makeAbortError,
  markBrowserLocalLanguageModel,
  type BrowserLocalModelOptions,
  type LocalChatMessage,
  type LocalGenerateFn,
  type LocalGenerateRequest,
  type LocalGenerateResult,
  type LocalLlmStatus,
  type LocalLlmStatusListener,
  type ParsedLocalToolCall,
  type V4CallOptions,
  type V4FunctionTool,
  type V4PromptMessage,
  type V4ToolChoice,
} from "./ai-local-constants.ts";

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
  /** Checks whether `modelId`'s persistent weights are still present in CacheStorage before reusing an in-memory pipeline during `preload()`. */
  isModelPersistedInCache?: (modelId: string, device: "webgpu" | "wasm") => Promise<boolean>;
}

export interface TransformersLocalRunner extends LocalGenerateFn {
  preload: (
    modelId: string,
    signal?: AbortSignal,
  ) => Promise<{ modelId: string; device: "webgpu" | "wasm" }>;
  resetCache: () => Promise<void>;
}

async function isModelPersistedInBrowserCache(
  modelId: string,
  device: "webgpu" | "wasm",
): Promise<boolean> {
  if (typeof caches === "undefined") return true;
  try {
    const names = await caches.keys();
    if (!names.includes("transformers-cache")) return false;
    const cache = await caches.open("transformers-cache");
    const reqs = await cache.keys();
    const urlSet = new Set(reqs.map((r) => r.url));
    const base = `https://huggingface.co/${modelId}/resolve/main`;
    if (
      !urlSet.has(`${base}/config.json`) ||
      !urlSet.has(`${base}/tokenizer.json`) ||
      !urlSet.has(`${base}/tokenizer_config.json`) ||
      !urlSet.has(`${base}/generation_config.json`)
    ) {
      return false;
    }
    const dtypes = BROWSER_LOCAL_MODEL_DTYPES[modelId] ?? { webgpu: "q4f16", wasm: "q4" };
    return (
      urlSet.has(`${base}/onnx/model_${dtypes[device]}.onnx`) ||
      urlSet.has(`${base}/onnx/model_${dtypes.wasm}.onnx`)
    );
  } catch {
    return false;
  }
}

/**
 * Creates a serialized, abort-aware Transformers.js local generator runner:
 * - Serializes ONNX pipeline execution so concurrent prompts never race on the same session.
 * - Deduplicates concurrent loads per `modelId`, reports monotonic multi-file weight download
 *   progress via `onStatus` (and the module-level status bus), and disposes evicted pipelines.
 * - Connects `req.abortSignal` to Transformers.js `InterruptableStoppingCriteria` for true mid-stream cancellation.
 */
export function createTransformersLocalRunner(deps: TransformersRunnerDeps): TransformersLocalRunner {
  let cachedPipeline: CachedPipelineEntry | undefined;
  const loadingPipelines = new Map<
    string,
    { promise: Promise<CachedPipelineEntry>; activeWaiters: number; cancelled: boolean }
  >();
  let inferenceQueue: Promise<void> = Promise.resolve();

  const reportStatus = (status: LocalLlmStatus) => {
    deps.onStatus?.(status);
    emitLocalLlmStatus(status);
  };

  const reportIdleOrCachedReady = () => {
    if (cachedPipeline) {
      reportStatus({
        phase: "ready",
        modelId: cachedPipeline.key,
        device: cachedPipeline.device,
        progress: 100,
        memoryWarning: getLocalModelMemoryWarning(cachedPipeline.key),
      });
    } else {
      reportStatus({ phase: "idle" });
    }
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

  const ensureLocalPipeline = async (
    modelId: string,
    signal?: AbortSignal,
    verifyPersistedCache = false,
  ): Promise<CachedPipelineEntry> => {
    if (signal?.aborted) throw makeAbortError(signal);
    if (cachedPipeline && cachedPipeline.key === modelId) {
      if (!verifyPersistedCache) return cachedPipeline;
      const checkPersisted = deps.isModelPersistedInCache ?? isModelPersistedInBrowserCache;
      const persisted = await checkPersisted(modelId, cachedPipeline.device);
      if (signal?.aborted) throw makeAbortError(signal);
      if (persisted) return cachedPipeline;
      // Persistent CacheStorage weights were evicted/cleared (e.g. from this tab or host storage UI);
      // fall through to reload so Transformers.js repopulates persistent CacheStorage and replaces
      // the stale in-memory pipeline.
    }

    let entry = loadingPipelines.get(modelId);
    if (entry?.cancelled) {
      entry = undefined;
    }
    if (!entry) {
      const state = {
        promise: null as unknown as Promise<CachedPipelineEntry>,
        activeWaiters: 0,
        cancelled: false,
      };
      const isCancelled = () => state.cancelled || state.activeWaiters <= 0;
      state.promise = (async () => {
        try {
          const transformers = await deps.loadTransformers();
          if (isCancelled()) throw makeAbortError();
          const dtypes = BROWSER_LOCAL_MODEL_DTYPES[modelId] ?? { webgpu: "q4f16", wasm: "q4" };
          const tryWebGpu = await (deps.hasWebGpu ?? hasUsableWebGpu)();
          if (isCancelled()) throw makeAbortError();
          let next: CachedPipelineEntry | undefined;
          if (tryWebGpu) {
            reportStatus({ phase: "loading", modelId, device: "webgpu", progress: 0 });
            try {
              const progressCb = makeProgressCallback(modelId, "webgpu");
              const pipe = await transformers.pipeline("text-generation", modelId, {
                device: "webgpu",
                dtype: dtypes.webgpu,
                progress_callback: (ev: TransformersProgressEvent) => {
                  if (!isCancelled()) progressCb(ev);
                },
              });
              if (isCancelled()) {
                try {
                  await pipe.dispose?.();
                } catch {}
                throw makeAbortError();
              }
              next = { key: modelId, device: "webgpu", pipe, transformers };
            } catch (err) {
              if (err instanceof Error && err.name === "AbortError") throw err;
              // Fall back to WASM below
            }
          }
          if (!next) {
            if (isCancelled()) throw makeAbortError();
            reportStatus({ phase: "loading", modelId, device: "wasm", progress: 0 });
            const progressCb = makeProgressCallback(modelId, "wasm");
            const pipe = await transformers.pipeline("text-generation", modelId, {
              device: "wasm",
              dtype: dtypes.wasm,
              progress_callback: (ev: TransformersProgressEvent) => {
                if (!isCancelled()) progressCb(ev);
              },
            });
            if (isCancelled()) {
              try {
                await pipe.dispose?.();
              } catch {}
              throw makeAbortError();
            }
            next = { key: modelId, device: "wasm", pipe, transformers };
          }
          if (isCancelled()) {
            try {
              await next.pipe.dispose?.();
            } catch {}
            throw makeAbortError();
          }
          const prev = cachedPipeline;
          cachedPipeline = next;
          reportStatus({
            phase: "ready",
            modelId,
            device: next.device,
            progress: 100,
            memoryWarning: getLocalModelMemoryWarning(modelId),
          });
          if (prev && prev !== next) {
            try {
              await prev.pipe.dispose?.();
            } catch {
              // Best-effort GPU/WASM session cleanup
            }
          }
          return next;
        } catch (err) {
          if (state.cancelled) {
            // Status was already restored synchronously in onAbort; never clobber a newer turn.
            throw err;
          }
          if (err instanceof Error && err.name === "AbortError") {
            reportIdleOrCachedReady();
            throw err;
          }
          reportStatus({
            phase: "error",
            modelId,
            message: err instanceof Error ? err.message : String(err),
          });
          throw err;
        } finally {
          if (loadingPipelines.get(modelId) === state) {
            loadingPipelines.delete(modelId);
          }
        }
      })();
      // Prevent unhandled rejection if all waiters abort before the background load settles.
      state.promise.catch(() => {});
      entry = state;
      loadingPipelines.set(modelId, entry);
    }

    entry.activeWaiters += 1;
    let released = false;
    const releaseWaiter = () => {
      if (released) return;
      released = true;
      entry!.activeWaiters = Math.max(0, entry!.activeWaiters - 1);
    };

    if (!signal) {
      try {
        return await entry.promise;
      } finally {
        releaseWaiter();
      }
    }

    return await new Promise<CachedPipelineEntry>((resolve, reject) => {
      const onAbort = () => {
        releaseWaiter();
        if (entry!.activeWaiters === 0 && !entry!.cancelled) {
          entry!.cancelled = true;
          if (loadingPipelines.get(modelId) === entry) {
            loadingPipelines.delete(modelId);
          }
          reportIdleOrCachedReady();
        }
        reject(makeAbortError(signal));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      entry!.promise.then(
        (res) => {
          signal.removeEventListener("abort", onAbort);
          releaseWaiter();
          if (signal.aborted) {
            reject(makeAbortError(signal));
            return;
          }
          resolve(res);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          releaseWaiter();
          if (signal.aborted) {
            reject(makeAbortError(signal));
            return;
          }
          reject(err);
        },
      );
    });
  };

  const executeOnce = async (req: LocalGenerateRequest): Promise<LocalGenerateResult> => {
    if (req.abortSignal?.aborted) throw makeAbortError(req.abortSignal);
    const { pipe, device, transformers } = await ensureLocalPipeline(req.modelId, req.abortSignal);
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
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    let output: Array<{ generated_text?: unknown }>;
    let finalText = "";
    try {
      output = await pipe(req.messages, {
        max_new_tokens: maxNewTokens,
        do_sample: temperature > 0.05,
        ...(temperature > 0.05 ? { temperature } : {}),
        ...(streamer ? { streamer } : {}),
        ...(stoppingCriteria ? { stopping_criteria: [stoppingCriteria] } : {}),
      });
      const firstOut = output?.[0]?.generated_text;
      finalText = streamed;
      if (!finalText) {
        if (typeof firstOut === "string") {
          finalText = firstOut;
        } else if (Array.isArray(firstOut)) {
          const lastMsg = firstOut[firstOut.length - 1] as { content?: unknown } | undefined;
          finalText = typeof lastMsg?.content === "string" ? lastMsg.content : "";
        }
      }
    } finally {
      req.abortSignal?.removeEventListener("abort", onAbort);
      const elapsedSec = Math.max(
        0.001,
        ((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0) / 1000,
      );
      const outTokens = finalText ? approxTokens(finalText) : 0;
      const tokensPerSec = outTokens > 0 ? Math.round((outTokens / elapsedSec) * 10) / 10 : undefined;
      reportStatus({
        phase: "ready",
        modelId: req.modelId,
        device,
        progress: 100,
        ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
        memoryWarning: getLocalModelMemoryWarning(req.modelId),
      });
    }
    if (req.abortSignal?.aborted) throw makeAbortError(req.abortSignal);

    const text = finalText;
    if (text && !streamed && req.onToken) req.onToken(text);
    return { text, device };
  };

  const enqueueSerialized = <T>(
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> => {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError(signal));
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
        if (abortedEarly || signal?.aborted) {
          throw makeAbortError(signal);
        }
        return await task();
      } finally {
        releaseTurn();
      }
    })();
    if (!signal) return runPromise;
    return new Promise<T>((resolve, reject) => {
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

  const runner: TransformersLocalRunner = Object.assign(
    (req: LocalGenerateRequest): Promise<LocalGenerateResult> =>
      enqueueSerialized(req.abortSignal, () => executeOnce(req)),
    {
      preload: (modelId: string, signal?: AbortSignal) =>
        enqueueSerialized(signal, async () => {
          const entry = await ensureLocalPipeline(modelId, signal, true);
          if (signal?.aborted) throw makeAbortError(signal);
          return { modelId, device: entry.device };
        }),
      resetCache: () =>
        enqueueSerialized(undefined, async () => {
          const prev = cachedPipeline;
          cachedPipeline = undefined;
          if (prev) {
            try {
              await prev.pipe.dispose?.();
            } catch {
              // Best-effort GPU/WASM session cleanup
            }
          }
          reportStatus({ phase: "idle" });
        }),
    },
  );
  return runner;
}

let defaultRunner: TransformersLocalRunner | undefined;
let defaultRunnerBaseHref: string | undefined;

function getDefaultTransformersRunner(baseHref?: string): TransformersLocalRunner {
  if (!defaultRunner || defaultRunnerBaseHref !== baseHref) {
    defaultRunnerBaseHref = baseHref;
    defaultRunner = createTransformersLocalRunner({
      loadTransformers: () => loadSelfHostedTransformers(baseHref),
      hasWebGpu: hasUsableWebGpu,
    });
  }
  return defaultRunner;
}

async function runTransformersLocalGenerate(
  req: LocalGenerateRequest,
  baseHref?: string,
): Promise<LocalGenerateResult> {
  return getDefaultTransformersRunner(baseHref)(req);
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


/**
 * Pre-downloads, caches, and warms a Neurodesk Local ONNX model in the shared inference
 * pipeline cache so subsequent chat messages start generating immediately.
 * Honors `AbortSignal` both before and after asynchronous loading (disposing any orphaned
 * pipeline if cancelled and never emitting `ready`).
 */
export async function preloadBrowserLocalModel(
  modelId: string = BROWSER_LOCAL_MODELS[0],
  options: { baseHref?: string; signal?: AbortSignal; runner?: TransformersLocalRunner } = {},
): Promise<{ modelId: string; device: "webgpu" | "wasm" }> {
  const effectiveModelId = modelId.trim() || BROWSER_LOCAL_MODELS[0];
  if (options.signal?.aborted) throw makeAbortError(options.signal);
  const runner = options.runner ?? getDefaultTransformersRunner(options.baseHref);
  return runner.preload(effectiveModelId, options.signal);
}

/**
 * Releases any in-memory cached Transformers.js pipeline on the shared runner (serialized
 * behind active inference) after persistent CacheStorage has been cleared.
 */
export async function resetBrowserLocalModelCache(
  options: { baseHref?: string; runner?: TransformersLocalRunner } = {},
): Promise<void> {
  const runner =
    options.runner ??
    (options.baseHref === undefined || defaultRunnerBaseHref === options.baseHref ? defaultRunner : undefined);
  if (!runner) return;
  await runner.resetCache();
}

/**
 * Creates a Vercel AI SDK v4 (`specificationVersion: "v4"`) LanguageModel backed
 * by Neurodesk's self-hosted Transformers.js / ONNX Runtime Web (WebGPU with WASM fallback),
 * with Qwen2.5/Hermes `<tool_call>` tool-calling support validated against declared tools.
 */
export function createBrowserLocalLanguageModel(
  modelId: string = getActiveBrowserLocalModelId(),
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
  markBrowserLocalLanguageModel(model);
  return model;
}
