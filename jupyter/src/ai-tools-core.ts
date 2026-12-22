export {
  BLOCKED_META_COMMANDS,
  EEG_SUPPORTED_EXTENSIONS,
  HEADLESS_INSPECTION_COMMANDS,
  NEURODESK_AI_SKILL,
  NIIVUE_SUPPORTED_EXTENSIONS,
  NIIVUE_VOLUME_EXTENSIONS,
  SAFE_AUTO_APPROVE_COMMANDS,
  WORKBENCH_COMMANDS,
  evaluateAgentCommandPolicy,
  extractNiftiTrSec,
  filterNeurodeskTools,
  hasVerifiedToolCallApproval,
  isEegSupportedPath,
  isNiiVueSupportedPath,
  isNiiVueVolumePath,
  isWrappedAgentTool,
  makeAiJsonSchema,
  sanitizeWorkspaceRelPath,
  walkWorkspaceEntries,
  wrapDiscoverCommandsTool,
  wrapExecuteCommandTool,
  type AgentCommandPolicyOptions,
  type AgentCommandPolicyResult,
  type AiJsonSchema,
  type AiSkillDefinitionInput,
  type AiToolDefinition,
  type AiToolExecuteOptions,
  type GenericAiToolLike,
  type NeurodeskAiToolDeps,
  type WorkspaceWalkResult,
} from "./ai-tools-shared.ts";
import type { AiToolDefinition, NeurodeskAiToolDeps } from "./ai-tools-shared.ts";
import { createImagingQuantAiTools } from "./ai-tools-imaging.ts";
import { createInspectAndPipelineAiTools } from "./ai-tools-inspect.ts";
import { createWorkspaceCoreAiTools } from "./ai-tools-workspace.ts";

export function createNeurodeskAiTools(
  deps: NeurodeskAiToolDeps,
): Array<{ name: string; tool: AiToolDefinition<any> }> {
  return [
    ...createWorkspaceCoreAiTools(deps),
    ...createInspectAndPipelineAiTools(deps),
    ...createImagingQuantAiTools(deps),
  ];
}
