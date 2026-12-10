import {
  DRIVE_NAME,
  errorMessage,
  type BridgeToolDescriptor,
  type CatalogTool,
  type NeurodeskBridge,
  type WorkspaceEntry,
} from "./bridge.ts";
import {
  CMD_OPEN_COHORT_WORKBENCH,
  CMD_OPEN_DICOM_BIDS,
  CMD_OPEN_PIPELINE_BUILDER,
  CMD_OPEN_QC_GALLERY,
  CMD_OPEN_TOOL_FORMS,
  CMD_OPEN_WEBAPPS_CATALOG,
  CMD_PIN_NOTEBOOK_CONTAINER,
} from "./command-ids.ts";

const VERCEL_AI_SCHEMA_SYMBOL = Symbol.for("vercel.ai.schema");

export interface AiJsonSchema<T = Record<string, unknown>> {
  readonly [VERCEL_AI_SCHEMA_SYMBOL]: true;
  readonly _type?: T;
  readonly jsonSchema: Record<string, unknown>;
  readonly validate: undefined;
}

export interface AiToolDefinition<TArgs = Record<string, unknown>> {
  metadata?: Record<string, unknown>;
  description: string;
  inputSchema: AiJsonSchema<TArgs>;
  needsApproval?: boolean;
  execute: (args: TArgs) => Promise<unknown>;
}

/**
 * Neuroimaging volume, surface, and tractography extensions registered by NiiVue
 * (`jupyter/src/niivue.ts`). Checked by `neurodesk_open_in_niivue` so unsupported
 * files like `.txt` return a structured error instead of opening a broken viewer.
 */
export const NIIVUE_SUPPORTED_EXTENSIONS: readonly string[] = [
  ".nii.gz",
  ".nii",
  ".mif.gz",
  ".mif",
  ".mgz",
  ".mgh",
  ".nrrd",
  ".mha",
  ".gii",
  ".trk",
  ".tck",
  ".trx",
  ".mz3",
  ".vtk",
  ".stl",
  ".ply",
  ".obj",
  ".pial",
  ".white",
  ".inflated",
  ".sphere",
  ".smoothwm",
];

export function isNiiVueSupportedPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return NIIVUE_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface AiSkillDefinitionInput {
  name: string;
  description: string;
  instructions: string;
  resources: string[];
}

export function makeAiJsonSchema<T = Record<string, unknown>>(
  jsonSchema: Record<string, unknown>,
): AiJsonSchema<T> {
  return {
    [VERCEL_AI_SCHEMA_SYMBOL]: true,
    _type: undefined,
    jsonSchema,
    validate: undefined,
  };
}

/**
 * Validates and normalizes a workspace-relative path under `/data`.
 * Accepts `Neurodesk:foo/bar`, `/data/foo/bar`, or `foo/bar`; rejects traversal
 * (`..`), NUL bytes, backslashes, and non-`/data` absolute paths.
 */
export function sanitizeWorkspaceRelPath(
  raw: unknown,
  options: { allowRoot?: boolean } = {},
): string | null {
  const allowRoot = options.allowRoot === true;
  if (raw === undefined || raw === null) {
    return allowRoot ? "" : null;
  }
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return allowRoot ? "" : null;
  if (value.includes("\0") || value.includes("\\")) return null;

  const drivePrefix = `${DRIVE_NAME}:`.toLowerCase();
  if (value.toLowerCase().startsWith(drivePrefix)) {
    value = value.slice(drivePrefix.length);
  }
  if (value === "/data" || value === "/data/") {
    return allowRoot ? "" : null;
  }
  if (value.startsWith("/data/")) {
    value = value.slice("/data/".length);
  } else if (value.startsWith("/")) {
    return null;
  }

  value = value.replace(/\/+$/g, "");
  if (!value || value === ".") {
    return allowRoot ? "" : null;
  }

  const parts = value.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    clean.push(part);
  }
  if (clean.length === 0) {
    return allowRoot ? "" : null;
  }
  return clean.join("/");
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

export interface WorkspaceWalkResult {
  entries: Array<{
    path: string;
    dir: boolean;
    size: number;
    mounted: boolean;
    readOnly: boolean;
  }>;
  truncated: boolean;
}

export async function walkWorkspaceEntries(
  listFn: (dir: string) => Promise<WorkspaceEntry[]>,
  rootPath: string,
  maxDepth: number,
  maxEntries: number,
): Promise<WorkspaceWalkResult> {
  const entries: WorkspaceWalkResult["entries"] = [];
  let truncated = false;

  const visit = async (dir: string, depth: number): Promise<void> => {
    const items = await listFn(dir);
    for (const item of items) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      entries.push({
        path: item.path,
        dir: item.dir,
        size: item.size,
        mounted: Boolean(item.mounted),
        readOnly: Boolean(item.readOnly),
      });
      if (item.dir && depth < maxDepth) {
        await visit(item.path, depth + 1);
        if (truncated) return;
      }
    }
  };

  await visit(rootPath, 1);
  return { entries, truncated };
}

export function filterNeurodeskTools(
  descriptors: BridgeToolDescriptor[],
  catalog: CatalogTool[] | undefined,
  query: string,
  limit: number,
): {
  boutiquesTools: Array<{
    id: string;
    name: string;
    description: string;
    containerImage: string;
    inputCount: number;
  }>;
  catalogContainers?: Array<{
    tool: string;
    latestBuild: string;
    latestVersion: string;
    description?: string;
    categories: string[];
  }>;
} {
  const q = query.trim().toLowerCase();
  const matchesQuery = (fields: Array<string | undefined>): boolean =>
    !q || fields.some((f) => typeof f === "string" && f.toLowerCase().includes(q));

  const boutiquesTools = descriptors
    .filter((d) =>
      matchesQuery([
        d.id,
        d.name,
        d.description,
        d["container-image"]?.image,
      ]),
    )
    .slice(0, limit)
    .map((d) => ({
      id: d.id ?? d.name,
      name: d.name,
      description: d.description,
      containerImage: d["container-image"]?.image ?? "",
      inputCount: d.inputs.length,
    }));

  if (!catalog) {
    return { boutiquesTools };
  }

  const catalogContainers = catalog
    .filter((c) => matchesQuery([c.tool, c.latestBuild, c.description, ...c.categories]))
    .slice(0, limit)
    .map((c) => ({
      tool: c.tool,
      latestBuild: c.latestBuild,
      latestVersion: c.latestVersion,
      description: c.description,
      categories: c.categories,
    }));

  return { boutiquesTools, catalogContainers };
}

export const WORKBENCH_COMMANDS: Record<string, { command: string; label: string }> = {
  "qc-gallery": { command: CMD_OPEN_QC_GALLERY, label: "QC Slice Mosaic Gallery" },
  "pipeline-builder": { command: CMD_OPEN_PIPELINE_BUILDER, label: "Visual Pipeline Builder" },
  "tool-forms": { command: CMD_OPEN_TOOL_FORMS, label: "Boutiques Tool Runner" },
  "dicom-bids": { command: CMD_OPEN_DICOM_BIDS, label: "DICOM to BIDS Importer" },
  "cohort-workbench": { command: CMD_OPEN_COHORT_WORKBENCH, label: "BIDS Cohort Summary" },
  webapps: { command: CMD_OPEN_WEBAPPS_CATALOG, label: "Neurodesk Webapps" },
};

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

export const NEURODESK_AI_SKILL: AiSkillDefinitionInput = {
  name: "neurodesk-neuroimaging",
  description:
    "How to work with Neurodesk in the browser: /data workspace, read-only local BIDS folders, arm64 neuroimaging containers, NiiVue 3D visualization, and reproducible notebook container pinning.",
  resources: [],
  instructions: [
    "You are assisting a researcher inside Neurodesk JupyterLite running entirely in the browser.",
    "",
    "Workspace & storage rules:",
    "- All shared files live under `/data` (JupyterLab's default workspace drive; use relative paths like `sub-01/anat/T1w.nii.gz`).",
    "- Local host folders mounted under `/data/<mount-name>` are read-only by default. NEVER attempt to write into a read-only mount; write derived outputs to `derivatives/<mount-name>/...` instead.",
    "- Use `neurodesk_workspace_summary` first to see `/data` files, active local mounts, selected container, and OPFS persistence status.",
    "",
    "Kernels & neuroimaging containers:",
    "- Use `Python (Pyodide)` for lightweight pure-Python / NumPy / SciPy / nibabel / lmLite analysis.",
    "- Use `Neurodesk Container (Python)` to run real Linux arm64 neuroimaging CLIs (such as `fslmaths`, `bet`, `flirt`, `niimath`, `dcm2niix`, `antsRegistrationSyNQuick.sh`, `mri_synthstrip`) via `!command` or `subprocess.run(...)`.",
    "- Use `neurodesk_search_containers` and `neurodesk_get_tool_descriptor` to look up exact Boutiques parameters and container names before writing code.",
    "- Use `neurodesk_pin_container` to pin a container tool/build into a `.ipynb` notebook's `metadata.neurodesk` for reproducibility.",
    "",
    "Visualization & BIDS QC:",
    "- Use `neurodesk_inspect_bids` to inspect BIDS datasets under `/data`.",
    "- Use `neurodesk_open_in_niivue` to open `.nii`/`.nii.gz` volumes or meshes directly in the embedded NiiVue 3D viewer, or generate `ipyniivue` cells inside notebooks.",
    "- Use `neurodesk_open_tool` to open the QC Slice Mosaic Gallery, Visual Pipeline Builder, Boutiques Tool Runner, DICOM->BIDS Importer, BIDS Cohort Summary, or Neurodesk Webapps.",
  ].join("\n"),
};

export interface NeurodeskAiToolDeps {
  getBridge: () => NeurodeskBridge;
  executeCommand: (id: string, args?: Record<string, string | number | boolean | null>) => Promise<unknown>;
  hasCommand?: (id: string) => boolean;
}

export function createNeurodeskAiTools(
  deps: NeurodeskAiToolDeps,
): Array<{ name: string; tool: AiToolDefinition<any> }> {
  const { getBridge: resolveBridge, executeCommand, hasCommand } = deps;

  return [
    {
      name: "neurodesk_workspace_summary",
      tool: {
        metadata: { title: "Neurodesk Workspace Summary" },
        description:
          "Inspect the Neurodesk `/data` workspace: bounded file listing, mounted local folders (with read-only/readwrite mode and derivatives redirect paths), selected container, and OPFS persistence status.",
        inputSchema: makeAiJsonSchema<{
          path?: string;
          maxDepth?: number;
          maxEntries?: number;
        }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Optional subdirectory relative to `/data` (default: workspace root).",
            },
            maxDepth: {
              type: "integer",
              minimum: 1,
              maximum: 4,
              description: "Maximum directory recursion depth (default: 2, max: 4).",
            },
            maxEntries: {
              type: "integer",
              minimum: 1,
              maximum: 200,
              description: "Maximum entries to return (default: 80, max: 200).",
            },
          },
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path, { allowRoot: true });
            if (relPath === null) {
              return { success: false, error: "Invalid path: must be relative to /data without '..'." };
            }
            const bridge = resolveBridge();
            const maxDepth = clampInt(args?.maxDepth, 2, 1, 4);
            const maxEntries = clampInt(args?.maxEntries, 80, 1, 200);
            const walk = await walkWorkspaceEntries(
              (dir) => bridge.list(dir),
              relPath,
              maxDepth,
              maxEntries,
            );
            const mounts = bridge.listLocalMounts().map((m) => ({
              name: m.name,
              label: m.label,
              access: m.access,
              kind: m.kind,
              outputRedirectPrefix: m.access === "read" ? `derivatives/${m.name}/` : undefined,
            }));
            const storage = await bridge.storageInfo().catch(() => undefined);
            return {
              success: true,
              root: relPath ? `/data/${relPath}` : "/data",
              selectedContainer: bridge.selectedContainer(),
              opfsPersistEnabled: storage?.persistEnabled ?? false,
              opfsState: storage?.opfsState ?? "disabled",
              mounts,
              entries: walk.entries,
              truncated: walk.truncated,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_inspect_bids",
      tool: {
        metadata: { title: "Inspect BIDS Dataset" },
        description:
          "Inspect a BIDS dataset directory under `/data` (including read-only mounted local BIDS folders) and return subjects, modalities, dataset metadata, and BIDS health findings.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "BIDS root directory path relative to `/data` (e.g. `my-bids` or `/data/my-bids`).",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            if (typeof args?.path !== "string" || !args.path.trim()) {
              return {
                success: false,
                error: "Provide a BIDS directory `path` under `/data` (use `/data` or `.` explicitly to inspect the workspace root).",
              };
            }
            const relPath = sanitizeWorkspaceRelPath(args.path, { allowRoot: true });
            if (relPath === null) {
              return { success: false, error: "Invalid BIDS path: must be under /data without '..'." };
            }
            const bridge = resolveBridge();
            const report = await bridge.inspectLocalBids(relPath);
            return {
              success: true,
              path: relPath ? `/data/${relPath}` : "/data",
              readOnly: relPath ? bridge.isReadOnly(relPath) : false,
              datasetName: report.datasetName,
              bidsVersion: report.bidsVersion,
              fileCount: report.fileCount,
              imagingCount: report.imagingCount,
              eegCount: report.eegCount ?? 0,
              subjectCount: report.subjects.length,
              subjects: report.subjects.slice(0, 30),
              subjectsTruncated: report.subjects.length > 30,
              modalities: report.modalities,
              partialWorkspace: report.partialWorkspace,
              findings: report.findings.slice(0, 25),
              findingsTruncated: report.findings.length > 25,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_search_containers",
      tool: {
        metadata: { title: "Search Neurodesk Containers & Tools" },
        description:
          "Search Neurodesk's curated Boutiques neuroimaging tool descriptors (FSL, ANTs, niimath, dcm2niix, SynthStrip, etc.) and optionally the live CVMFS arm64 container catalog.",
        inputSchema: makeAiJsonSchema<{
          query?: string;
          includeCatalog?: boolean;
          limit?: number;
        }>({
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Optional search substring (e.g. `bet`, `flirt`, `niimath`, `ants`, `dcm2niix`). Leave empty to list curated tools.",
            },
            includeCatalog: {
              type: "boolean",
              description: "When true, also query the live CVMFS arm64 container catalog (may take a few seconds on first call).",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 40,
              description: "Maximum matching items per list (default: 15, max: 40).",
            },
          },
        }),
        execute: async (args) => {
          try {
            const bridge = resolveBridge();
            const query = typeof args?.query === "string" ? args.query : "";
            const limit = clampInt(args?.limit, 15, 1, 40);
            const descriptors = await bridge.loadToolDescriptors();
            let catalog: CatalogTool[] | undefined;
            let catalogError: string | undefined;
            if (args?.includeCatalog === true) {
              try {
                catalog = await bridge.catalog();
              } catch (err) {
                catalogError = errorMessage(err);
              }
            }
            const filtered = filterNeurodeskTools(descriptors, catalog, query, limit);
            return {
              success: true,
              query,
              selectedContainer: bridge.selectedContainer(),
              ...filtered,
              ...(catalogError ? { catalogError } : {}),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_get_tool_descriptor",
      tool: {
        metadata: { title: "Get Boutiques Tool Descriptor" },
        description:
          "Fetch the full CLI template, container image, and input parameter schema for a Neurodesk Boutiques tool descriptor by ID or name.",
        inputSchema: makeAiJsonSchema<{ id: string }>({
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "Boutiques tool descriptor ID or name (e.g. `fsl-bet`, `fsl-flirt`, `niimath`, `dcm2niix`).",
            },
          },
          required: ["id"],
        }),
        execute: async (args) => {
          try {
            const id = typeof args?.id === "string" ? args.id.trim() : "";
            if (!id) {
              return { success: false, error: "Provide a non-empty Boutiques tool descriptor `id`." };
            }
            const descriptors = await resolveBridge().loadToolDescriptors();
            const needle = id.toLowerCase();
            const match = descriptors.find(
              (d) => (d.id ?? "").toLowerCase() === needle || d.name.toLowerCase() === needle,
            );
            if (!match) {
              return {
                success: false,
                error: `Unknown Boutiques descriptor "${id}". Call neurodesk_search_containers to list available descriptors.`,
              };
            }
            return {
              success: true,
              id: match.id ?? match.name,
              name: match.name,
              toolVersion: match["tool-version"],
              description: match.description,
              containerImage: match["container-image"]?.image ?? "",
              commandLine: match["command-line"],
              inputs: match.inputs.map((inp) => ({
                id: inp.id,
                name: inp.name,
                type: inp.type,
                valueKey: inp["value-key"],
                flag: inp["command-line-flag"],
                ...(inp["command-line-flag-separator"] !== undefined
                  ? { flagSeparator: inp["command-line-flag-separator"] }
                  : {}),
                optional: Boolean(inp.optional),
                ...(inp.list ? { list: true } : {}),
                ...(inp["min-list-entries"] !== undefined ? { minListEntries: inp["min-list-entries"] } : {}),
                ...(inp["max-list-entries"] !== undefined ? { maxListEntries: inp["max-list-entries"] } : {}),
                ...(inp.minimum !== undefined ? { minimum: inp.minimum } : {}),
                ...(inp.maximum !== undefined ? { maximum: inp.maximum } : {}),
                ...(inp.integer ? { integer: true } : {}),
                ...(inp["default-value"] !== undefined ? { defaultValue: inp["default-value"] } : {}),
                ...(inp["value-choices"] !== undefined ? { choices: inp["value-choices"] } : {}),
                ...(inp.accept !== undefined ? { accept: inp.accept } : {}),
                ...(inp.output ? { output: true } : {}),
                description: inp.description,
              })),
              outputFiles: match["output-files"].map((out) => ({
                id: out.id,
                name: out.name,
                pathTemplate: out["path-template"],
                ...(out.kind ? { kind: out.kind } : {}),
                ...(out.when ? { when: out.when } : {}),
              })),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_open_in_niivue",
      tool: {
        metadata: { title: "Open Volume in NiiVue" },
        description:
          "Open a neuroimaging volume or mesh file under `/data` (e.g. `.nii`, `.nii.gz`, `.mz3`, `.gii`) directly in Neurodesk's embedded NiiVue 3D viewer.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "File path relative to `/data` (e.g. `mni152.nii.gz` or `derivatives/sub-01/brain.nii.gz`).",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath) {
              return { success: false, error: "Invalid file path: must be a file relative to /data." };
            }
            if (!isNiiVueSupportedPath(relPath)) {
              return {
                success: false,
                error: `Unsupported file type for NiiVue: ${relPath}. Expected a neuroimaging volume, surface, or tractography file (e.g. .nii, .nii.gz, .mgz, .gii, .mz3).`,
              };
            }
            const bridge = resolveBridge();
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `File not found in /data: ${relPath}` };
            }
            if (hasCommand && !hasCommand("docmanager:open")) {
              return { success: false, error: "Command docmanager:open is not registered." };
            }
            await executeCommand("docmanager:open", {
              path: relPath,
              factory: "NiiVue",
            });
            return { success: true, opened: `/data/${relPath}`, viewer: "NiiVue" };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_open_tool",
      tool: {
        metadata: { title: "Open Neurodesk Workbench" },
        description:
          "Open one of Neurodesk's built-in browser neuroimaging workbenches in JupyterLab (`qc-gallery`, `pipeline-builder`, `tool-forms`, `dicom-bids`, `cohort-workbench`, `webapps`).",
        inputSchema: makeAiJsonSchema<{ tool: string }>({
          type: "object",
          properties: {
            tool: {
              type: "string",
              enum: Object.keys(WORKBENCH_COMMANDS),
              description: "Which Neurodesk workbench to open.",
            },
          },
          required: ["tool"],
        }),
        execute: async (args) => {
          try {
            const key = typeof args?.tool === "string" ? args.tool.trim() : "";
            const entry = Object.prototype.hasOwnProperty.call(WORKBENCH_COMMANDS, key)
              ? WORKBENCH_COMMANDS[key]
              : undefined;
            if (!entry) {
              return {
                success: false,
                error: `Unknown tool "${key}". Allowed values: ${Object.keys(WORKBENCH_COMMANDS).join(", ")}.`,
              };
            }
            if (hasCommand && !hasCommand(entry.command)) {
              return { success: false, error: `Command ${entry.command} is not registered.` };
            }
            await executeCommand(entry.command);
            return { success: true, tool: key, label: entry.label };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_pin_container",
      tool: {
        metadata: { title: "Pin Container to Notebook" },
        needsApproval: true,
        description:
          "Pin a Neurodesk arm64 container tool, version, or exact build ID into a `.ipynb` notebook's `metadata.neurodesk` (or clear an existing pin) for reproducible execution. Requires user approval because it saves notebook changes to `/data` (or a read-write host mount).",
        inputSchema: makeAiJsonSchema<{
          path: string;
          tool?: string;
          version?: string;
          build?: string;
          clear?: boolean;
        }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to the `.ipynb` notebook relative to `/data`.",
            },
            tool: {
              type: "string",
              description: "Container tool name (e.g. `fsl`, `niimath`, `ants`).",
            },
            version: {
              type: "string",
              description: "Optional container version (e.g. `6.0.7.16`).",
            },
            build: {
              type: "string",
              description: "Optional exact arm64 build ID (e.g. `fsl_arm64_6.0.7.16_20250101`).",
            },
            clear: {
              type: "boolean",
              description: "When true, remove the existing container pin from the notebook.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !relPath.toLowerCase().endsWith(".ipynb")) {
              return { success: false, error: "Notebook `path` must be a `.ipynb` file relative to /data." };
            }
            const bridge = resolveBridge();
            if (bridge.isReadOnly(relPath)) {
              const redirect = bridge.outputPathFor(relPath);
              return {
                success: false,
                error: `Cannot pin metadata in read-only mounted path "${relPath}". Copy it to "${redirect.path}" first.`,
              };
            }
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `Notebook not found in /data: ${relPath}` };
            }
            const clear = args?.clear === true;
            const tool = typeof args?.tool === "string" ? args.tool.trim() : "";
            const version = typeof args?.version === "string" ? args.version.trim() : "";
            const build = typeof args?.build === "string" ? args.build.trim() : "";
            if (!clear && !tool && !build) {
              return {
                success: false,
                error: "Specify at least `tool` or `build` (or set `clear: true`).",
              };
            }
            if (hasCommand && !hasCommand(CMD_PIN_NOTEBOOK_CONTAINER)) {
              return { success: false, error: `Command ${CMD_PIN_NOTEBOOK_CONTAINER} is not registered.` };
            }
            const result = await executeCommand(
              CMD_PIN_NOTEBOOK_CONTAINER,
              clear
                ? { path: relPath, clear: true }
                : {
                    path: relPath,
                    ...(tool ? { tool } : {}),
                    ...(version ? { version } : {}),
                    ...(build ? { build } : {}),
                  },
            );
            return {
              success: true,
              path: `/data/${relPath}`,
              cleared: clear,
              result: result ?? null,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
  ];
}
