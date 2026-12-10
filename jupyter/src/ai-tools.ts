// Consumes `@jupyter-ai/agent-lite` as a non-bundled shared singleton (see `jupyter/package.json`)
// so Lumino matches the live `IToolRegistry`/`ISkillRegistry` tokens by object identity; build-time
// `REQUIRED_FEDERATED` verification in `scripts/build-jupyter.mjs` ensures the provider is bundled.
import { ISkillRegistry, IToolRegistry } from "@jupyter-ai/agent-lite";
import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { createNeurodeskAiTools, NEURODESK_AI_SKILL } from "./ai-tools-core.ts";
import { getBridge } from "./bridge.ts";

export const neurodeskAiToolsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:ai-tools",
  description: "Registers Neurodesk neuroimaging tools and skills with Jupyter AI Lite (Jupyternaut).",
  autoStart: true,
  optional: [IToolRegistry, ISkillRegistry],
  activate: (
    app: JupyterFrontEnd,
    toolRegistry: IToolRegistry | null,
    skillRegistry: ISkillRegistry | null,
  ) => {
    if (toolRegistry) {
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
