// Consumes `@jupyter-ai/agent-lite` and `@jupyter-ai/jupyternaut-lite` as non-bundled
// shared singletons (see `jupyter/package.json`) so Lumino matches the live
// `IToolRegistry`/`ISkillRegistry`/`IAgentSettings`/`IProviderRegistry` tokens by
// object identity; build-time `REQUIRED_FEDERATED` verification in
// `scripts/build-jupyter.mjs` ensures both providers are bundled.
import { IAgentSettings, ISkillRegistry, IToolRegistry } from "@jupyter-ai/agent-lite";
import { IProviderRegistry } from "@jupyter-ai/jupyternaut-lite";
import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Widget } from "@lumino/widgets";
import {
  BROWSER_LOCAL_MODEL_INFO,
  BROWSER_LOCAL_MODELS,
  BROWSER_LOCAL_PROVIDER_ID,
  BROWSER_LOCAL_PROVIDER_NAME,
  createBrowserLocalLanguageModel,
  formatLocalLlmStatusLabel,
  subscribeLocalLlmStatus,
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
  optional: [IToolRegistry, ISkillRegistry, IAgentSettings, IProviderRegistry],
  activate: (
    app: JupyterFrontEnd,
    toolRegistry: IToolRegistry | null,
    skillRegistry: ISkillRegistry | null,
    agentSettings: IAgentSettings | null,
    providerRegistry: IProviderRegistry | null,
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
          "In-browser ONNX LLM via WebGPU/WASM (self-hosted Transformers.js). Prompts and clinical data never leave your browser; weights cache locally, remote HTTP MCP tools are excluded for zero egress, and local tool calls obey the same approval policy.",
        factory: (options) =>
          createBrowserLocalLanguageModel(options.model || BROWSER_LOCAL_MODELS[0], {
            // Restrict local-model tool calling strictly to browser-local IToolRegistry tools,
            // excluding any configured remote HTTP MCP server tools to preserve zero egress.
            allowedLocalToolNames: () => new Set(Object.keys(toolRegistry?.tools ?? {})),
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
