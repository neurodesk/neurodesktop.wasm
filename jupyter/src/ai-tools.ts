// Consumes `@jupyter-ai/agent-lite` and `@jupyter-ai/jupyternaut-lite` as non-bundled
// shared singletons (see `jupyter/package.json`) so Lumino matches the live
// `IToolRegistry`/`ISkillRegistry`/`IAgentSettings`/`IProviderRegistry` tokens by
// object identity; build-time `REQUIRED_FEDERATED` verification in
// `scripts/build-jupyter.mjs` ensures both providers are bundled.
import { IAgentSettings, ISkillRegistry, IToolRegistry } from "@jupyter-ai/agent-lite";
import {
  IAgentManagerFactory,
  IAISettingsModel,
  IPersonaRegistry,
  IProviderRegistry,
} from "@jupyter-ai/jupyternaut-lite";
import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICompletionProviderManager } from "@jupyterlab/completer";
import { Widget } from "@lumino/widgets";
import {
  isWrappedAgentTool,
  wrapDiscoverCommandsTool,
  wrapExecuteCommandTool,
} from "./ai-command-policy.ts";
import {
  activateBrowserLocalInSettings,
  beginZeroEgressActivationBarrier,
  BROWSER_LOCAL_MODEL_INFO,
  BROWSER_LOCAL_MODELS,
  BROWSER_LOCAL_PROVIDER_ID,
  BROWSER_LOCAL_PROVIDER_NAME,
  emitLocalAiSettingsChange,
  formatLocalLlmStatusLabel,
  getActiveBrowserLocalModelId,
  getActiveBrowserLocalModelFromSettings,
  installZeroEgressCompletionManagerGuard,
  installZeroEgressProviderRegistryGuard,
  isBrowserLocalActiveInSettings,
  isBrowserLocalLanguageModel,
  markBrowserLocalLanguageModel,
  registerLocalAiSettingsActivator,
  setActiveBrowserLocalModelId,
  subscribeActiveBrowserLocalModel,
  subscribeLocalLlmStatus,
  subscribeLocalPrivacyQuotaCleared,
  subscribeLocalPrivacyQuotaWarning,
  syncActiveLocalModelToSettings,
  ZERO_EGRESS_LOCAL_TOOL_NAMES,
  type BrowserLocalModelOptions,
  type GuardableCompletionManagerLike,
  type GuardableProviderRegistryLike,
  type LocalAiActivationRuntime,
  type LocalChatManagerLike,
  type LocalModelSettingsModelLike,
  type V4CallOptions,
} from "./ai-local-constants.ts";
import {
  installZeroEgressFactoryGuard,
  installZeroEgressPersonaRegistryGuard,
  type GuardableAgentManagerFactory,
  type GuardablePersonaRegistry,
} from "./ai-local-guards.ts";
import { LocalChatPrivacyStore } from "./ai-local-privacy.ts";
import {
  NEURODESK_AI_SKILL,
  NEURODESK_AI_TOOL_SPECS,
  type AiToolDefinition,
  type AiToolExecuteOptions,
} from "./ai-tool-specs.ts";
import { getBridge } from "./bridge.ts";

/**
 * Creates a lightweight, synchronously branded Vercel AI SDK v4 LanguageModel proxy
 * that dynamically loads `ai-local-model.ts` (Transformers.js runtime + `<tool_call>` parser)
 * on first `doGenerate`/`doStream` invocation to keep the eager JupyterLab startup chunk small.
 */
function createLazyBrowserLocalLanguageModel(
  modelId: string = BROWSER_LOCAL_MODELS[0],
  options: BrowserLocalModelOptions = {},
) {
  const effectiveModelId = modelId.trim() || BROWSER_LOCAL_MODELS[0];
  let realModelPromise:
    | Promise<{
        doGenerate: (callOptions: V4CallOptions) => Promise<unknown>;
        doStream: (callOptions: V4CallOptions) => Promise<unknown>;
      }>
    | undefined;

  const ensureModel = () => {
    if (!realModelPromise) {
      realModelPromise = import("./ai-local-model.ts")
        .then(({ createBrowserLocalLanguageModel }) =>
          createBrowserLocalLanguageModel(effectiveModelId, options),
        )
        .catch((err) => {
          realModelPromise = undefined;
          throw err;
        });
    }
    return realModelPromise;
  };

  const proxy = {
    specificationVersion: "v4" as const,
    provider: BROWSER_LOCAL_PROVIDER_ID,
    modelId: effectiveModelId,
    supportedUrls: {} as Record<string, RegExp[]>,
    async doGenerate(callOptions: V4CallOptions) {
      const real = await ensureModel();
      return real.doGenerate(callOptions);
    },
    async doStream(callOptions: V4CallOptions) {
      const real = await ensureModel();
      return real.doStream(callOptions);
    },
  };
  markBrowserLocalLanguageModel(proxy);
  return proxy;
}

export const neurodeskAiToolsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:ai-tools",
  description: "Registers Neurodesk neuroimaging tools, command guardrails, zero-egress local LLM provider, and skills with Jupyter AI Lite (Jupyternaut).",
  autoStart: true,
  optional: [
    IToolRegistry,
    ISkillRegistry,
    IAgentSettings,
    IProviderRegistry,
    IAgentManagerFactory,
    IPersonaRegistry,
    IAISettingsModel,
    ICompletionProviderManager,
  ],
  activate: (
    app: JupyterFrontEnd,
    toolRegistry: IToolRegistry | null,
    skillRegistry: ISkillRegistry | null,
    agentSettings: IAgentSettings | null,
    providerRegistry: IProviderRegistry | null,
    agentManagerFactory: IAgentManagerFactory | null,
    personaRegistry: IPersonaRegistry | null,
    aiSettingsModel: IAISettingsModel | null,
    completionManager: ICompletionProviderManager | null,
  ) => {
    if (toolRegistry) {
      let settingsReady = false;
      if (agentSettings) {
        void agentSettings.ready
          .then(() => {
            settingsReady = true;
          })
          .catch(() => {});
      }

      // Synchronous, fail-closed reader for execute_command: never awaits settings readiness
      // mid-call (which would open a TOCTOU gap vs Jupyternaut's synchronous approval check),
      // and wrapExecuteCommandTool additionally verifies the per-toolCallId approval proof.
      const getCommandsRequiringApprovalSync = (): readonly string[] => {
        if (!agentSettings || !settingsReady) return [];
        const list = agentSettings.config.commandsRequiringApproval;
        return Array.isArray(list) ? list : [];
      };

      const getCommandsRequiringApprovalAsync = async (): Promise<readonly string[]> => {
        if (!agentSettings) return [];
        await agentSettings.ready;
        settingsReady = true;
        const list = agentSettings.config.commandsRequiringApproval;
        return Array.isArray(list) ? list : [];
      };

      const guardGenericCommandTools = () => {
        const execTool = toolRegistry.get("execute_command");
        if (execTool && !isWrappedAgentTool(execTool)) {
          toolRegistry.add("execute_command", wrapExecuteCommandTool(execTool, getCommandsRequiringApprovalSync));
        }
        const discoverTool = toolRegistry.get("discover_commands");
        if (discoverTool && !isWrappedAgentTool(discoverTool)) {
          toolRegistry.add("discover_commands", wrapDiscoverCommandsTool(discoverTool, getCommandsRequiringApprovalAsync));
        }
      };

      guardGenericCommandTools();
      toolRegistry.toolsChanged.connect(guardGenericCommandTools);

      // Lazily load `ai-tools-core.ts` on first tool invocation while registering exact schemas,
      // descriptions, and approval flags synchronously at startup for immediate `verifyLocalTool` identity.
      let loadedHandlersPromise: Promise<Map<string, AiToolDefinition<any>>> | undefined;
      const loadHandlers = () => {
        if (!loadedHandlersPromise) {
          loadedHandlersPromise = import("./ai-tools-core.ts")
            .then(({ createNeurodeskAiTools }) => {
              const list = createNeurodeskAiTools({
                getBridge,
                executeCommand: (id, args) => app.commands.execute(id, args),
                hasCommand: (id) => app.commands.hasCommand(id),
              });
              return new Map(list.map((entry) => [entry.name, entry.tool]));
            })
            .catch((err) => {
              loadedHandlersPromise = undefined;
              throw err;
            });
        }
        return loadedHandlersPromise;
      };

      for (const spec of NEURODESK_AI_TOOL_SPECS) {
        const tool: AiToolDefinition<any> = {
          metadata: spec.metadata,
          description: spec.description,
          inputSchema: spec.inputSchema,
          ...(spec.needsApproval ? { needsApproval: true } : {}),
          execute: async (args: Record<string, unknown>, options?: AiToolExecuteOptions) => {
            const handlers = await loadHandlers();
            const impl = handlers.get(spec.name);
            if (!impl) {
              return { success: false, error: `Tool handler not found: ${spec.name}` };
            }
            return impl.execute(args, options);
          },
        };
        toolRegistry.add(spec.name, tool);
      }
    }
    if (skillRegistry) {
      skillRegistry.registerSkill(NEURODESK_AI_SKILL);
    }
    if (providerRegistry && !providerRegistry.getProviderInfo(BROWSER_LOCAL_PROVIDER_ID)) {
      const privacyStore = new LocalChatPrivacyStore();
      // Non-blocking background compaction of accumulated `:r:*` revocation shards under Web Lock.
      void privacyStore.compactRevocationShards().catch(() => {});

      const factoryGuard = installZeroEgressFactoryGuard(
        agentManagerFactory as unknown as GuardableAgentManagerFactory | null,
        {
          getLocalTool: (name) => toolRegistry?.get(name) ?? undefined,
          allowedToolNames: ZERO_EGRESS_LOCAL_TOOL_NAMES,
        },
      );
      installZeroEgressPersonaRegistryGuard(
        personaRegistry as unknown as GuardablePersonaRegistry | null,
        privacyStore,
      );
      let mcpConnected = false;
      if (agentManagerFactory) {
        agentManagerFactory.mcpConnectionChanged.connect((_sender, connected) => {
          mcpConnected = Boolean(connected);
        });
      }
      const hasUnguardedMcpRisk = (): boolean => {
        if (!agentManagerFactory || !factoryGuard.attached || factoryGuard.hasUnguardedManager()) return true;
        const internal = agentManagerFactory as unknown as {
          _mcpClients?: unknown[];
          _mcpManager?: { getMCPServers?: () => Array<{ type?: string; enabled?: boolean }> };
          _agentManagers?: Array<{
            _agentConfig?: {
              model?: unknown;
              providerInfo?: { id?: string } | null;
              tools?: Record<string, unknown>;
            } | null;
            _mcpTools?: Record<string, unknown>;
          }>;
        };
        if (Array.isArray(internal._agentManagers)) {
          for (const mgr of internal._agentManagers) {
            const cfg = mgr?._agentConfig;
            if (!cfg) continue;
            const claimsLocal = cfg.providerInfo?.id === BROWSER_LOCAL_PROVIDER_ID;
            const isLocalModel = isBrowserLocalLanguageModel(cfg.model);
            if (!claimsLocal && !isLocalModel) continue;
            if (cfg.model !== undefined && claimsLocal !== isLocalModel) {
              return true;
            }
            const tools = cfg.tools ?? {};
            for (const [name, impl] of Object.entries(tools)) {
              if (!ZERO_EGRESS_LOCAL_TOOL_NAMES.has(name) || impl !== toolRegistry?.get(name)) {
                return true;
              }
            }
          }
        }
        if (!toolRegistry && (mcpConnected || (Array.isArray(internal._mcpClients) && internal._mcpClients.length > 0))) {
          return true;
        }
        const servers = internal._mcpManager?.getMCPServers?.();
        if (!toolRegistry && Array.isArray(servers) && servers.some((s) => s?.type === "http" && s.enabled !== false)) {
          return true;
        }
        return false;
      };

      providerRegistry.registerProvider({
        id: BROWSER_LOCAL_PROVIDER_ID,
        name: BROWSER_LOCAL_PROVIDER_NAME,
        apiKeyRequirement: "none",
        defaultModels: [...BROWSER_LOCAL_MODELS],
        modelInfo: { ...BROWSER_LOCAL_MODEL_INFO },
        supportsBaseURL: false,
        supportsHeaders: false,
        supportsToolCalling: true,
        description:
          "In-browser ONNX LLM via WebGPU/WASM (self-hosted Transformers.js). Prompts and clinical data never leave your browser; weights cache locally, network/MCP tools are blocked for zero egress, and local tool calls obey the same approval policy.",
        factory: (options) =>
          createLazyBrowserLocalLanguageModel(options.model || getActiveBrowserLocalModelId(), {
            allowedLocalToolNames: () => ZERO_EGRESS_LOCAL_TOOL_NAMES,
            verifyLocalTool: (tool) => {
              const local = toolRegistry?.get(tool.name) as
                | { description?: unknown; inputSchema?: { jsonSchema?: unknown } }
                | null
                | undefined;
              if (!local) return false;
              if (typeof local.description === "string" && tool.description !== local.description) {
                return false;
              }
              const localSchema = local.inputSchema?.jsonSchema;
              if (localSchema && tool.inputSchema) {
                try {
                  if (JSON.stringify(localSchema) !== JSON.stringify(tool.inputSchema)) {
                    const stripMeta = (obj: unknown) => {
                      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
                      const copy = { ...(obj as Record<string, unknown>) };
                      delete copy.$schema;
                      return copy;
                    };
                    if (JSON.stringify(stripMeta(localSchema)) !== JSON.stringify(stripMeta(tool.inputSchema))) {
                      return false;
                    }
                  }
                } catch {
                  return false;
                }
              }
              return true;
            },
            getBlockedRemoteToolNames: async () =>
              hasUnguardedMcpRisk() ? ZERO_EGRESS_LOCAL_TOOL_NAMES : new Set<string>(),
          }) as ReturnType<IProviderRegistry["createChatModel"]> & object,
      });

      const collectLiveManagers = (): LocalChatManagerLike[] => {
        const seen = new Set<LocalChatManagerLike>();
        const factory = agentManagerFactory as unknown as GuardableAgentManagerFactory | null;
        if (Array.isArray(factory?._agentManagers)) {
          for (const m of factory._agentManagers) {
            if (m && typeof m === "object") seen.add(m as LocalChatManagerLike);
          }
        }
        const personas = (personaRegistry as unknown as GuardablePersonaRegistry | null)?._personas;
        if (personas && typeof personas.values === "function") {
          for (const p of personas.values()) {
            const mgr = p?.agentManager ?? p?._agent;
            if (mgr && typeof mgr === "object") seen.add(mgr as LocalChatManagerLike);
          }
        }
        return [...seen];
      };

      // Keep Jupyternaut's configured Neurodesk Local provider(s) synced via `IAISettingsModel`
      // whenever the user switches active local models from the Offline Readiness dialog.
      // `IAISettingsModel.updateProvider` emits `stateChanged`, which causes Jupyternaut's
      // `AgentManagerFactory` to reinitialize active chats with the newly selected local model.
      let modelSyncSeq = 0;
      let modelSyncChain: Promise<void> = Promise.resolve();
      let suppressNextModelSync = false;
      subscribeActiveBrowserLocalModel((nextModelId) => {
        if (!aiSettingsModel) return;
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
              const updated = await syncActiveLocalModelToSettings(
                aiSettingsModel as unknown as LocalModelSettingsModelLike,
                nextModelId,
              );
              if (updated > 0) {
                for (const mgr of collectLiveManagers()) {
                  const cfgModel = mgr._agentConfig?.model as { modelId?: unknown } | undefined;
                  if (cfgModel && isBrowserLocalLanguageModel(cfgModel) && cfgModel.modelId !== nextModelId) {
                    try {
                      await mgr.initializeAgent?.();
                    } catch {}
                  }
                }
              }
            } catch {
              // Durable persistence failed and `syncActiveLocalModelToSettings` rolled back
              // the shared provider object; roll back the local preference too without looping.
              const durableModel = getActiveBrowserLocalModelFromSettings(
                aiSettingsModel as unknown as LocalModelSettingsModelLike,
              );
              if (durableModel && durableModel !== nextModelId) {
                suppressNextModelSync = true;
                setActiveBrowserLocalModelId(durableModel);
              }
            } finally {
              emitLocalAiSettingsChange();
            }
          })
          .catch(() => {});
      });

      if (aiSettingsModel) {
        (aiSettingsModel as unknown as { stateChanged?: { connect?: (fn: () => void) => void } }).stateChanged?.connect?.(() => {
          emitLocalAiSettingsChange();
        });
        let localActivationBarrierDepth = 0;

        const completionGuard = installZeroEgressCompletionManagerGuard(
          completionManager as unknown as GuardableCompletionManagerLike | null,
          aiSettingsModel as unknown as LocalModelSettingsModelLike,
          () => localActivationBarrierDepth > 0,
        );

        const activationRuntime: LocalAiActivationRuntime = {
          getLiveManagers: collectLiveManagers,
          hasUntrackedManagers: () => Boolean(factoryGuard?.hasUnguardedManager()),
          setActivationBarrier: (active) => {
            localActivationBarrierDepth = Math.max(0, localActivationBarrierDepth + (active ? 1 : -1));
          },
          isActivationBarrierActive: () => localActivationBarrierDepth > 0,
          invalidateRemoteCompletionModels: () => {
            completionGuard.invalidateRemoteModels();
          },
        };

        installZeroEgressProviderRegistryGuard(
          providerRegistry as unknown as GuardableProviderRegistryLike,
          aiSettingsModel as unknown as LocalModelSettingsModelLike,
          () => localActivationBarrierDepth > 0,
          activationRuntime,
        );

        registerLocalAiSettingsActivator(
          (targetModelId) => {
            // Supersede any queued subscriber model syncs AND synchronously acquire the zero-egress
            // barrier + halt/guard every live chat agent & completion provider BEFORE waiting on
            // `modelSyncChain`, so remote dispatch is impossible across the entire queue wait.
            ++modelSyncSeq;
            const queuedBarrier = beginZeroEgressActivationBarrier(
              aiSettingsModel as unknown as LocalModelSettingsModelLike,
              activationRuntime,
            );
            const task = modelSyncChain
              .catch(() => {})
              .then(() =>
                activateBrowserLocalInSettings(
                  aiSettingsModel as unknown as LocalModelSettingsModelLike,
                  targetModelId,
                  activationRuntime,
                ),
              )
              .finally(() => {
                queuedBarrier.release();
                emitLocalAiSettingsChange();
              });
            modelSyncChain = task.then(
              () => undefined,
              () => undefined,
            );
            return task;
          },
          () =>
            isBrowserLocalActiveInSettings(
              aiSettingsModel as unknown as LocalModelSettingsModelLike,
              activationRuntime,
            ),
          () =>
            getActiveBrowserLocalModelFromSettings(
              aiSettingsModel as unknown as LocalModelSettingsModelLike,
              activationRuntime,
            ),
        );
      }

      const statusBadge = new Widget();
      statusBadge.id = "neurodesk-local-ai-status";
      statusBadge.node.dataset.testid = "nd-local-ai-status";
      statusBadge.node.style.cssText =
        "display:none;align-items:center;gap:6px;padding:2px 8px;margin:2px 6px;border-radius:999px;font-size:11px;font-weight:500;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);border:1px solid var(--jp-border-color2);white-space:nowrap;";
      let activeQuotaWarning: string | undefined;
      let lastBaseLabel = "";
      let lastBaseTitle = "";
      const renderStatusBadge = () => {
        if (!lastBaseLabel && !activeQuotaWarning) {
          statusBadge.node.style.display = "none";
          statusBadge.node.textContent = "";
          statusBadge.node.title = "";
          delete statusBadge.node.dataset.quotaWarning;
          statusBadge.node.style.borderColor = "#2d333b";
          return;
        }
        statusBadge.node.style.display = "inline-flex";
        if (activeQuotaWarning) {
          statusBadge.node.dataset.quotaWarning = "1";
          statusBadge.node.style.borderColor = "#d97706";
          statusBadge.node.textContent = lastBaseLabel
            ? `${lastBaseLabel} · Storage quota full`
            : "Local AI: storage quota full";
          statusBadge.node.title = lastBaseTitle
            ? `${lastBaseTitle} — ${activeQuotaWarning}`
            : activeQuotaWarning;
        } else {
          delete statusBadge.node.dataset.quotaWarning;
          statusBadge.node.style.borderColor = "#2d333b";
          statusBadge.node.textContent = lastBaseLabel;
          statusBadge.node.title = lastBaseTitle;
        }
      };

      const unsubscribe = subscribeLocalLlmStatus((status) => {
        lastBaseLabel = formatLocalLlmStatusLabel(status);
        statusBadge.node.dataset.phase = status.phase;
        if (status.device) statusBadge.node.dataset.device = status.device;
        if (typeof status.progress === "number") {
          statusBadge.node.dataset.progress = String(status.progress);
        } else {
          delete statusBadge.node.dataset.progress;
        }
        lastBaseTitle = status.file ? `${lastBaseLabel} (${status.file})` : lastBaseLabel;
        renderStatusBadge();
      });
      const unsubQuota = subscribeLocalPrivacyQuotaWarning((msg) => {
        activeQuotaWarning = msg;
        renderStatusBadge();
      });
      const unsubQuotaCleared = subscribeLocalPrivacyQuotaCleared(() => {
        if (activeQuotaWarning !== undefined) {
          activeQuotaWarning = undefined;
          renderStatusBadge();
        }
      });
      statusBadge.disposed.connect(() => {
        unsubscribe();
        unsubQuota();
        unsubQuotaCleared();
      });
      app.shell.add(statusBadge, "top", { rank: 950 });
    }
  },
};
