// Consumes `@jupyter-ai/agent-lite` as a non-bundled shared singleton (see `jupyter/package.json`)
// so Lumino matches the live `IToolRegistry`/`ISkillRegistry`/`IAgentSettings` tokens by object
// identity; build-time `REQUIRED_FEDERATED` verification in `scripts/build-jupyter.mjs` ensures
// the provider is bundled.
import { IAgentSettings, ISkillRegistry, IToolRegistry } from "@jupyter-ai/agent-lite";
import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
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
  description: "Registers Neurodesk neuroimaging tools, command guardrails, and skills with Jupyter AI Lite (Jupyternaut).",
  autoStart: true,
  optional: [IToolRegistry, ISkillRegistry, IAgentSettings],
  activate: (
    app: JupyterFrontEnd,
    toolRegistry: IToolRegistry | null,
    skillRegistry: ISkillRegistry | null,
    agentSettings: IAgentSettings | null,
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
  },
};
