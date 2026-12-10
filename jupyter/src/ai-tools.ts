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
      // Fail-closed: if agentSettings is unavailable, treat the approval list as empty so only
      // audited safe commands in SAFE_AUTO_APPROVE_COMMANDS can run through execute_command.
      const getCommandsRequiringApproval = async (): Promise<readonly string[]> => {
        if (!agentSettings) return [];
        await agentSettings.ready;
        const list = agentSettings.config.commandsRequiringApproval;
        return Array.isArray(list) ? list : [];
      };

      const guardGenericCommandTools = () => {
        const execTool = toolRegistry.get("execute_command");
        if (execTool && !isWrappedAgentTool(execTool)) {
          toolRegistry.add("execute_command", wrapExecuteCommandTool(execTool, getCommandsRequiringApproval));
        }
        const discoverTool = toolRegistry.get("discover_commands");
        if (discoverTool && !isWrappedAgentTool(discoverTool)) {
          toolRegistry.add("discover_commands", wrapDiscoverCommandsTool(discoverTool, getCommandsRequiringApproval));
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
