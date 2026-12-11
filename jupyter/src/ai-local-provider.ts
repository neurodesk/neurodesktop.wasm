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

export interface BrowserLocalModelOptions {
  /** Optional custom generator seam for deterministic unit testing. */
  generate?: LocalGenerateFn;
  /** Optional base URL override for resolving self-hosted `vendor/transformers/`. */
  baseHref?: string;
}

interface V4PromptPart {
  type?: string;
  text?: string;
  toolName?: string;
  output?: unknown;
}

interface V4PromptMessage {
  role: string;
  content: string | readonly V4PromptPart[];
}

export interface V4CallOptions {
  prompt: readonly V4PromptMessage[];
  maxOutputTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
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
        } else if (p.type === "tool-result" && p.output !== undefined) {
          parts.push(typeof p.output === "string" ? p.output : JSON.stringify(p.output));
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

/** Resolves the self-hosted `vendor/transformers/` URLs relative to JupyterLab's URL. */
export function resolveTransformersVendorUrls(baseHref?: string): {
  moduleUrl: string;
  wasmDir: string;
} {
  const href = baseHref ?? (typeof location !== "undefined" ? location.href : "http://localhost/jupyter/lab/index.html");
  // Inside JupyterLab (`.../jupyter/lab/index.html` or `.../jupyter/index.html`), vendor sits at `.../jupyter/vendor/transformers/`.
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
}

/**
 * Creates a serialized, abort-aware Transformers.js local generator runner:
 * - Serializes ONNX pipeline execution so concurrent prompts never race on the same session.
 * - Deduplicates concurrent loads per `modelId` and disposes evicted pipelines after use.
 * - Connects `req.abortSignal` to Transformers.js `InterruptableStoppingCriteria` for true mid-stream cancellation.
 */
export function createTransformersLocalRunner(deps: TransformersRunnerDeps): LocalGenerateFn {
  let cachedPipeline: CachedPipelineEntry | undefined;
  const loadingPipelines = new Map<string, Promise<CachedPipelineEntry>>();
  let inferenceQueue: Promise<void> = Promise.resolve();

  const ensureLocalPipeline = async (modelId: string): Promise<CachedPipelineEntry> => {
    if (cachedPipeline && cachedPipeline.key === modelId) return cachedPipeline;
    const inflight = loadingPipelines.get(modelId);
    if (inflight) return inflight;

    const loadPromise = (async () => {
      const transformers = await deps.loadTransformers();
      const dtypes = BROWSER_LOCAL_MODEL_DTYPES[modelId] ?? { webgpu: "q4f16", wasm: "q4" };
      const tryWebGpu = await (deps.hasWebGpu ?? hasUsableWebGpu)();
      let next: CachedPipelineEntry | undefined;
      if (tryWebGpu) {
        try {
          const pipe = await transformers.pipeline("text-generation", modelId, {
            device: "webgpu",
            dtype: dtypes.webgpu,
          });
          next = { key: modelId, device: "webgpu", pipe, transformers };
        } catch {
          // Fall back to WASM below
        }
      }
      if (!next) {
        const pipe = await transformers.pipeline("text-generation", modelId, {
          device: "wasm",
          dtype: dtypes.wasm,
        });
        next = { key: modelId, device: "wasm", pipe, transformers };
      }
      const prev = cachedPipeline;
      cachedPipeline = next;
      if (prev && prev !== next) {
        try {
          await prev.pipe.dispose?.();
        } catch {
          // Best-effort GPU/WASM session cleanup
        }
      }
      return next;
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
    // responder so Playwright can verify the full Jupyternaut provider registry + streaming UI.
    if (isLoopbackHost()) {
      const hook = (globalThis as { __neurodeskLocalLlmGenerate?: LocalGenerateFn }).__neurodeskLocalLlmGenerate;
      if (typeof hook === "function") {
        return await hook(req);
      }
    }
    return await runTransformersLocalGenerate(req, options.baseHref);
  };
}

/**
 * Creates a Vercel AI SDK v4 (`specificationVersion: "v4"`) LanguageModel backed
 * by Neurodesk's self-hosted Transformers.js / ONNX Runtime Web (WebGPU with WASM fallback).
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

  return {
    specificationVersion: "v4" as const,
    provider: BROWSER_LOCAL_PROVIDER_ID,
    modelId: effectiveModelId,
    supportedUrls: {} as Record<string, RegExp[]>,

    async doGenerate(callOptions: V4CallOptions) {
      if (callOptions.abortSignal?.aborted) {
        throw makeAbortError(callOptions.abortSignal);
      }
      const messages = extractPromptMessages(callOptions.prompt);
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
      return {
        content: [{ type: "text" as const, text: res.text }],
        finishReason: { unified: "stop" as const, raw: "stop" },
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
      const messages = extractPromptMessages(callOptions.prompt);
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
          let accumulated = "";
          const emitDelta = (delta: string) => {
            if (cancelled || streamAbort.signal.aborted || !delta) return;
            if (!startedText) {
              controller.enqueue({ type: "text-start", id: "0" });
              startedText = true;
            }
            accumulated += delta;
            controller.enqueue({ type: "text-delta", id: "0", delta });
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
            if (!accumulated && res.text) {
              emitDelta(res.text);
            }
            if (!startedText) {
              controller.enqueue({ type: "text-start", id: "0" });
              startedText = true;
            }
            controller.enqueue({ type: "text-end", id: "0" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: buildUsage(messages, accumulated || res.text),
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
}
