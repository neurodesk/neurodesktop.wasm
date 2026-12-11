// Consumes `@jupyter-ai/agent-lite` and `@jupyter-ai/jupyternaut-lite` as non-bundled
// shared singletons (see `jupyter/package.json`) so Lumino matches the live
// `IToolRegistry`/`ISkillRegistry`/`IAgentSettings`/`IProviderRegistry` tokens by
// object identity; build-time `REQUIRED_FEDERATED` verification in
// `scripts/build-jupyter.mjs` ensures both providers are bundled.
import { IAgentSettings, ISkillRegistry, IToolRegistry } from "@jupyter-ai/agent-lite";
import { IAgentManagerFactory, IPersonaRegistry, IProviderRegistry } from "@jupyter-ai/jupyternaut-lite";
import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Widget } from "@lumino/widgets";
import {
  BROWSER_LOCAL_MODEL_INFO,
  BROWSER_LOCAL_MODELS,
  BROWSER_LOCAL_PROVIDER_ID,
  BROWSER_LOCAL_PROVIDER_NAME,
  createBrowserLocalLanguageModel,
  formatLocalLlmStatusLabel,
  installZeroEgressFactoryGuard,
  installZeroEgressPersonaRegistryGuard,
  isBrowserLocalLanguageModel,
  subscribeLocalLlmStatus,
  ZERO_EGRESS_LOCAL_TOOL_NAMES,
  type GuardableAgentManagerFactory,
  type GuardablePersonaRegistry,
} from "./ai-local-provider.ts";
import {
  createNeurodeskAiTools,
  isWrappedAgentTool,
  NEURODESK_AI_SKILL,
  wrapDiscoverCommandsTool,
  wrapExecuteCommandTool,
} from "./ai-tools-core.ts";
import { getBridge } from "./bridge.ts";

export const neurodeskAiToolsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:ai-tools",
  description: "Registers Neurodesk neuroimaging tools, command guardrails, zero-egress local LLM provider, and skills with Jupyter AI Lite (Jupyternaut).",
  autoStart: true,
  optional: [IToolRegistry, ISkillRegistry, IAgentSettings, IProviderRegistry, IAgentManagerFactory, IPersonaRegistry],
  activate: (
    app: JupyterFrontEnd,
    toolRegistry: IToolRegistry | null,
    skillRegistry: ISkillRegistry | null,
    agentSettings: IAgentSettings | null,
    providerRegistry: IProviderRegistry | null,
    agentManagerFactory: IAgentManagerFactory | null,
    personaRegistry: IPersonaRegistry | null,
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

      const tools = createNeurodeskAiTools({
        getBridge,
        executeCommand: (id, args) => app.commands.execute(id, args),
        hasCommand: (id) => app.commands.hasCommand(id),
      });
      for (const { name, tool } of tools) {
        toolRegistry.add(name, tool);
      }
    }
    if (skillRegistry) {
      skillRegistry.registerSkill(NEURODESK_AI_SKILL);
    }
    if (providerRegistry && !providerRegistry.getProviderInfo(BROWSER_LOCAL_PROVIDER_ID)) {
      const factoryGuard = installZeroEgressFactoryGuard(
        agentManagerFactory as unknown as GuardableAgentManagerFactory | null,
        {
          getLocalTool: (name) => toolRegistry?.get(name) ?? undefined,
          allowedToolNames: ZERO_EGRESS_LOCAL_TOOL_NAMES,
        },
      );
      installZeroEgressPersonaRegistryGuard(
        personaRegistry as unknown as GuardablePersonaRegistry | null,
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
        // Defense-in-depth: check EVERY manager whose model OR providerInfo touches Neurodesk Local
        // (catching mismatches in BOTH directions and any non-local tool in the executable map).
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
        // If any HTTP MCP server is active/configured and we somehow lack toolRegistry identity, fail closed.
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
          createBrowserLocalLanguageModel(options.model || BROWSER_LOCAL_MODELS[0], {
            // 1. Explicit audited zero-egress allowlist (excludes browser_fetch & arbitrary remote tools).
            allowedLocalToolNames: () => ZERO_EGRESS_LOCAL_TOOL_NAMES,
            // 2. Provenance verification against local IToolRegistry description & schema.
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
            // 3. Defense-in-depth fail-closed guard complementing the runtime AgentManager filter:
            //    if the factory guard could not attach or any Neurodesk Local manager contains a
            //    tool that does not match local IToolRegistry identity, expose zero tools.
            getBlockedRemoteToolNames: async () =>
              hasUnguardedMcpRisk() ? ZERO_EGRESS_LOCAL_TOOL_NAMES : new Set<string>(),
          }) as ReturnType<IProviderRegistry["createChatModel"]> & object,
      });

      const statusBadge = new Widget();
      statusBadge.id = "neurodesk-local-ai-status";
      statusBadge.node.dataset.testid = "nd-local-ai-status";
      statusBadge.node.style.cssText =
        "display:none;align-items:center;gap:6px;padding:2px 8px;margin:2px 6px;border-radius:999px;font-size:11px;font-weight:500;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);border:1px solid var(--jp-border-color2);white-space:nowrap;";
      const unsubscribe = subscribeLocalLlmStatus((status) => {
        const label = formatLocalLlmStatusLabel(status);
        statusBadge.node.dataset.phase = status.phase;
        if (status.device) statusBadge.node.dataset.device = status.device;
        if (typeof status.progress === "number") {
          statusBadge.node.dataset.progress = String(status.progress);
        } else {
          delete statusBadge.node.dataset.progress;
        }
        if (!label) {
          statusBadge.node.style.display = "none";
          statusBadge.node.textContent = "";
          return;
        }
        statusBadge.node.style.display = "inline-flex";
        statusBadge.node.textContent = label;
        statusBadge.node.title = status.file ? `${label} (${status.file})` : label;
      });
      statusBadge.disposed.connect(() => unsubscribe());
      app.shell.add(statusBadge, "top", { rank: 950 });
    }
  },
};
