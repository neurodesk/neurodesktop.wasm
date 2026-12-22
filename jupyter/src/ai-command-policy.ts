/**
 * Default-deny command execution policy and per-toolCallId approval verification
 * for Jupyternaut AI agent command tools.
 */

import {
  CMD_OPEN_COHORT_WORKBENCH,
  CMD_OPEN_DICOM_BIDS,
  CMD_OPEN_PIPELINE_BUILDER,
  CMD_OPEN_QC_GALLERY,
  CMD_OPEN_TOOL_FORMS,
  CMD_OPEN_WEBAPPS_CATALOG,
} from "./command-ids.ts";

/**
 * Meta-command dispatchers that can invoke arbitrary nested command IDs and
 * therefore bypass per-command approval checks. Always blocked for AI agents,
 * even if manually added to `commandsRequiringApproval`.
 */
export const BLOCKED_META_COMMANDS: ReadonlySet<string> = new Set([
  "apputils:run-first-enabled",
  "apputils:run-all-enabled",
]);

/**
 * Read-only inspection commands that support a headless no-kernel path when
 * `args.createWidget` is omitted or `false`, but open a document widget (which
 * can start a kernel for `.ipynb` files) when `args.createWidget` is truthy.
 */
export const HEADLESS_INSPECTION_COMMANDS: ReadonlySet<string> = new Set([
  "jupyterlab-ai-commands:get-file-info",
  "jupyterlab-ai-commands:get-notebook-info",
  "jupyterlab-ai-commands:get-notebook-content",
  "jupyterlab-ai-commands:get-cell-info",
]);

/**
 * Tight, explicitly audited allowlist of strictly read-only, no-kernel, and
 * UI-navigation JupyterLab commands that the AI agent may invoke via
 * `execute_command` without requiring approval. Every document-opening,
 * mutating, file-writing, cell-editing, saving, deleting, kernel-lifecycle,
 * or code-executing command MUST be explicitly gated in
 * `commandsRequiringApproval` (and carry a verified per-toolCallId approval
 * proof at execution time), or it is denied by default.
 */
export const SAFE_AUTO_APPROVE_COMMANDS: ReadonlySet<string> = new Set([
  "jupyterlab-ai-commands:list-directory",
  "jupyterlab-ai-commands:get-file-info",
  "jupyterlab-ai-commands:get-notebook-info",
  "jupyterlab-ai-commands:get-notebook-content",
  "jupyterlab-ai-commands:get-cell-info",
  "jupyterlab-ai-commands:list-kernels",
  "jupyterlab-ai-commands:list-kernelspecs",
  "jupyterlab-ai-commands:navigate-to-directory",
  "filebrowser:refresh",
  CMD_OPEN_QC_GALLERY,
  CMD_OPEN_PIPELINE_BUILDER,
  CMD_OPEN_TOOL_FORMS,
  CMD_OPEN_DICOM_BIDS,
  CMD_OPEN_COHORT_WORKBENCH,
  CMD_OPEN_WEBAPPS_CATALOG,
]);

export type AgentCommandPolicyResult =
  | { allowed: true }
  | { allowed: false; reason: string };

function deepValueEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > 20 || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepValueEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!deepValueEqual(objA[key], objB[key], depth + 1)) return false;
  }
  return true;
}

/**
 * Verifies that Vercel AI SDK / Jupyternaut recorded an unambiguous, unconsumed
 * user approval bound to THIS exact `toolCallId`, `toolName`, and `input`:
 * - Exactly ONE `tool-call` with `toolCallId` exists in `messages` (rejects
 *   provider-reused duplicate `toolCallId`s) and its `toolName` + `input` deep-equal
 *   the call being executed.
 * - Exactly ONE `tool-approval-request` exists for `toolCallId`.
 * - No `tool-result` has already been recorded for `toolCallId`.
 * - Exactly ONE `tool-approval-response` for that `approvalId` appears in the
 *   trailing `tool` message, with `approved === true`.
 */
export function hasVerifiedToolCallApproval(
  options: unknown,
  expectedToolName: string,
  expectedInput: unknown,
): boolean {
  if (!options || typeof options !== "object") return false;
  const { toolCallId, messages } = options as { toolCallId?: unknown; messages?: unknown };
  if (typeof toolCallId !== "string" || !toolCallId || !Array.isArray(messages) || messages.length === 0) {
    return false;
  }
  const last = messages[messages.length - 1];
  if (!last || typeof last !== "object") return false;
  const lastMsg = last as { role?: unknown; content?: unknown };
  if (lastMsg.role !== "tool" || !Array.isArray(lastMsg.content)) return false;

  let matchedToolCall: { toolName?: unknown; input?: unknown } | null = null;
  let toolCallCount = 0;
  let matchedApprovalId: string | null = null;
  let approvalRequestCount = 0;

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const { role, content } = msg as { role?: unknown; content?: unknown };
    if (!Array.isArray(content)) continue;

    if (role === "assistant") {
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const p = part as {
          type?: unknown;
          toolCallId?: unknown;
          toolName?: unknown;
          input?: unknown;
          approvalId?: unknown;
        };
        if (p.type === "tool-call" && p.toolCallId === toolCallId) {
          toolCallCount++;
          matchedToolCall = p;
        } else if (
          p.type === "tool-approval-request" &&
          p.toolCallId === toolCallId &&
          typeof p.approvalId === "string" &&
          p.approvalId
        ) {
          approvalRequestCount++;
          matchedApprovalId = p.approvalId;
        }
      }
    } else if (role === "tool") {
      for (const part of content) {
        if (
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "tool-result" &&
          (part as { toolCallId?: unknown }).toolCallId === toolCallId
        ) {
          return false;
        }
      }
    }
  }

  if (toolCallCount !== 1 || !matchedToolCall) return false;
  if (matchedToolCall.toolName !== expectedToolName) return false;
  if (!deepValueEqual(matchedToolCall.input, expectedInput)) return false;
  if (approvalRequestCount !== 1 || !matchedApprovalId) return false;

  let approvalResponseCount = 0;
  let allApproved = true;
  for (const part of lastMsg.content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "tool-approval-response" &&
      (part as { approvalId?: unknown }).approvalId === matchedApprovalId
    ) {
      approvalResponseCount++;
      if ((part as { approved?: unknown }).approved !== true) {
        allApproved = false;
      }
    }
  }
  return approvalResponseCount === 1 && allApproved;
}

export interface AgentCommandPolicyOptions {
  /**
   * When true (execution time), any non-allowlisted command MUST ALSO carry
   * a verified per-`toolCallId` user approval bound to `toolName` and `callInput`.
   */
  requireApprovalProof?: boolean;
  callOptions?: unknown;
  toolName?: string;
  callInput?: unknown;
}

function requestsWidgetCreation(callInput: unknown): boolean {
  if (!callInput || typeof callInput !== "object") return false;
  const args = (callInput as { args?: unknown }).args;
  if (!args || typeof args !== "object") return false;
  return Boolean((args as { createWidget?: unknown }).createWidget);
}

/**
 * Default-deny policy for Jupyternaut's generic `execute_command` tool:
 * - Meta-command dispatchers are unconditionally blocked.
 * - Audited strictly read-only / no-kernel commands in `SAFE_AUTO_APPROVE_COMMANDS`
 *   are allowed (with `HEADLESS_INSPECTION_COMMANDS` constrained to `createWidget`
 *   omitted/falsy so they never open a notebook widget or start a kernel).
 * - Any other command is allowed ONLY when listed in `commandsRequiringApproval`
 *   and (at execution time) paired with a verified user approval bound to the
 *   unique `toolCallId`, `toolName`, and exact `input`.
 */
export function evaluateAgentCommandPolicy(
  commandId: unknown,
  commandsRequiringApproval: readonly string[],
  policyOptions: AgentCommandPolicyOptions = {},
): AgentCommandPolicyResult {
  if (typeof commandId !== "string" || !commandId || commandId !== commandId.trim()) {
    return { allowed: false, reason: "Invalid commandId: expected a non-empty trimmed string." };
  }
  const id = commandId;
  if (BLOCKED_META_COMMANDS.has(id)) {
    return {
      allowed: false,
      reason: `Command '${id}' is a meta-command dispatcher and is blocked for AI execution.`,
    };
  }
  if (SAFE_AUTO_APPROVE_COMMANDS.has(id)) {
    if (HEADLESS_INSPECTION_COMMANDS.has(id) && requestsWidgetCreation(policyOptions.callInput)) {
      if (!commandsRequiringApproval.includes(id)) {
        return {
          allowed: false,
          reason: `Command '${id}' with createWidget enabled can open a notebook widget and start a kernel; omit createWidget (or set createWidget: false) for headless read-only inspection.`,
        };
      }
      if (
        policyOptions.requireApprovalProof &&
        !hasVerifiedToolCallApproval(
          policyOptions.callOptions,
          policyOptions.toolName ?? "execute_command",
          policyOptions.callInput,
        )
      ) {
        return {
          allowed: false,
          reason: `Command '${id}' with createWidget enabled requires verified user approval for this tool call before execution.`,
        };
      }
    }
    return { allowed: true };
  }
  if (!commandsRequiringApproval.includes(id)) {
    return {
      allowed: false,
      reason: `Command '${id}' is blocked because it is neither in the safe AI command allowlist nor gated by commandsRequiringApproval.`,
    };
  }
  if (
    policyOptions.requireApprovalProof &&
    !hasVerifiedToolCallApproval(
      policyOptions.callOptions,
      policyOptions.toolName ?? "execute_command",
      policyOptions.callInput,
    )
  ) {
    return {
      allowed: false,
      reason: `Command '${id}' requires verified user approval for this tool call before execution.`,
    };
  }
  return { allowed: true };
}

export interface GenericAiToolLike {
  metadata?: Record<string, unknown>;
  description?: unknown;
  inputSchema: unknown;
  execute?: (input: any, options?: any) => any;
}

const NEURODESK_WRAPPED_TOOL = Symbol("neurodesk.aiToolWrapped");

export function isWrappedAgentTool(tool: unknown): boolean {
  return Boolean(tool && typeof tool === "object" && (tool as Record<symbol, unknown>)[NEURODESK_WRAPPED_TOOL]);
}

/**
 * Wraps `@jupyter-ai/agent-lite`'s `execute_command` tool with our default-deny
 * command policy and per-toolCallId approval verification so unlisted commands,
 * meta-dispatchers, duplicate toolCallIds, and settings-load races cannot bypass
 * user approval.
 */
export function wrapExecuteCommandTool<T extends GenericAiToolLike>(
  original: T,
  getCommandsRequiringApprovalSync: () => readonly string[],
): T {
  const origExecute = original.execute;
  if (!origExecute) return original;
  const wrapped: T = {
    ...original,
    [NEURODESK_WRAPPED_TOOL]: true,
    execute: async (input: { commandId?: unknown; args?: unknown }, options?: unknown) => {
      const gated = getCommandsRequiringApprovalSync();
      const policy = evaluateAgentCommandPolicy(input?.commandId, gated, {
        requireApprovalProof: true,
        callOptions: options,
        toolName: "execute_command",
        callInput: input,
      });
      if (!policy.allowed) {
        return { success: false, error: policy.reason };
      }
      return origExecute.call(original, input, options);
    },
  };
  return wrapped;
}

/**
 * Wraps `@jupyter-ai/agent-lite`'s `discover_commands` tool so blocked
 * meta-dispatchers and non-allowlisted/ungated commands are filtered out of
 * discovery results.
 */
export function wrapDiscoverCommandsTool<T extends GenericAiToolLike>(
  original: T,
  getCommandsRequiringApproval: () => Promise<readonly string[]>,
): T {
  const origExecute = original.execute;
  if (!origExecute) return original;
  const wrapped: T = {
    ...original,
    [NEURODESK_WRAPPED_TOOL]: true,
    execute: async (input: unknown, options?: unknown) => {
      const res = await origExecute.call(original, input, options);
      if (!res || typeof res !== "object" || !Array.isArray((res as { commands?: unknown }).commands)) {
        return res;
      }
      const gated = await getCommandsRequiringApproval();
      const filtered = (res as { commands: Array<{ id?: unknown }> }).commands.filter(
        (cmd) => evaluateAgentCommandPolicy(cmd?.id, gated).allowed,
      );
      return {
        ...res,
        commandCount: filtered.length,
        commands: filtered,
      };
    },
  };
  return wrapped;
}
