import {
  DRIVE_NAME,
  errorMessage,
  type BridgeToolDescriptor,
  type CatalogTool,
  type NeurodeskBridge,
} from "./bridge.ts";
import {
  CMD_COMPARE_IN_NIIVUE,
  CMD_PIN_NOTEBOOK_CONTAINER,
} from "./command-ids.ts";
import {
  clampInt,
  EEG_SUPPORTED_EXTENSIONS,
  filterNeurodeskTools,
  isEegSupportedPath,
  isNiiVueSupportedPath,
  isNiiVueVolumePath,
  makeAiJsonSchema,
  NIIVUE_SUPPORTED_EXTENSIONS,
  NIIVUE_VOLUME_EXTENSIONS,
  sanitizeWorkspaceRelPath,
  walkWorkspaceEntries,
  WORKBENCH_COMMANDS,
  type AiToolDefinition,
  type NeurodeskAiToolDeps,
} from "./ai-tools-shared.ts";

export function createWorkspaceCoreAiTools(
  deps: NeurodeskAiToolDeps,
): Array<{ name: string; tool: AiToolDefinition<any> }> {
  const { getBridge: resolveBridge, executeCommand, hasCommand } = deps;
  void (undefined as unknown as BridgeToolDescriptor | NeurodeskBridge);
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
      name: "neurodesk_open_in_eeg",
      tool: {
        metadata: { title: "Open Recording in EEG Viewer" },
        description:
          "Open an EEG recording under `/data` (`.edf`, `.bdf`, `.vhdr`, `.fif`, `.set`) directly in Neurodesk's embedded EEG Viewer.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "EEG file path relative to `/data` (e.g. `sub-01/eeg/sub-01_task-rest_eeg.edf`).",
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
            if (!isEegSupportedPath(relPath)) {
              return {
                success: false,
                error: `Unsupported file type for EEG Viewer: ${relPath}. Expected one of: ${EEG_SUPPORTED_EXTENSIONS.join(", ")}.`,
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
              factory: "Neurodesk EEG Viewer",
            });
            return { success: true, opened: `/data/${relPath}`, viewer: "Neurodesk EEG Viewer" };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_compare_volumes",
      tool: {
        metadata: { title: "Compare Volumes in NiiVue Registration QC" },
        description:
          "Open two neuroimaging volumes under `/data` together in NiiVue Registration QC (`wipe`, `checkerboard`, `blink`, or `blend`) for visual alignment inspection.",
        inputSchema: makeAiJsonSchema<{
          basePath: string;
          overlayPath: string;
          mode?: "wipe" | "checkerboard" | "blink" | "blend";
          colormap?: string;
        }>({
          type: "object",
          properties: {
            basePath: {
              type: "string",
              description: "Background/reference volume path relative to `/data` (e.g. `mni152.nii.gz`).",
            },
            overlayPath: {
              type: "string",
              description: "Overlay/moving volume path relative to `/data` (e.g. `derivatives/sub-01/T1w_reg.nii.gz`).",
            },
            mode: {
              type: "string",
              enum: ["wipe", "checkerboard", "blink", "blend"],
              description: "Initial Registration QC comparison mode (default: `wipe`).",
            },
            colormap: {
              type: "string",
              description: "Optional colormap for the overlay volume (default: `hot`).",
            },
          },
          required: ["basePath", "overlayPath"],
        }),
        execute: async (args) => {
          try {
            const baseRel = sanitizeWorkspaceRelPath(args?.basePath);
            const overlayRel = sanitizeWorkspaceRelPath(args?.overlayPath);
            if (!baseRel || !overlayRel) {
              return { success: false, error: "Both basePath and overlayPath must be valid file paths relative to /data." };
            }
            if (!isNiiVueVolumePath(baseRel) || !isNiiVueVolumePath(overlayRel)) {
              return {
                success: false,
                error: `Both paths must be neuroimaging volumes (${NIIVUE_VOLUME_EXTENSIONS.join(", ")}).`,
              };
            }
            const bridge = resolveBridge();
            const [baseStat, overlayStat] = await Promise.all([
              bridge.stat(baseRel).catch(() => undefined),
              bridge.stat(overlayRel).catch(() => undefined),
            ]);
            if (!baseStat || baseStat.dir) {
              return { success: false, error: `Base volume not found in /data: ${baseRel}` };
            }
            if (!overlayStat || overlayStat.dir) {
              return { success: false, error: `Overlay volume not found in /data: ${overlayRel}` };
            }
            const rawMode = typeof args?.mode === "string" ? args.mode.trim() : "wipe";
            const mode: "wipe" | "checkerboard" | "blink" | "blend" =
              rawMode === "wipe" || rawMode === "checkerboard" || rawMode === "blink" || rawMode === "blend"
                ? rawMode
                : "wipe";
            const colormap = typeof args?.colormap === "string" && args.colormap.trim() ? args.colormap.trim() : "hot";
            if (hasCommand && !hasCommand(CMD_COMPARE_IN_NIIVUE)) {
              return { success: false, error: `Command ${CMD_COMPARE_IN_NIIVUE} is not registered.` };
            }
            await executeCommand(CMD_COMPARE_IN_NIIVUE, {
              basePath: baseRel,
              overlayPath: overlayRel,
              mode,
              colormap,
            });
            return {
              success: true,
              base: `/data/${baseRel}`,
              overlay: `/data/${overlayRel}`,
              mode,
              colormap,
              viewer: "NiiVue Registration QC",
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_run_brain_mask",
      tool: {
        metadata: { title: "Zero-VM 3D Brain Mask" },
        needsApproval: true,
        description:
          "Compute an instant Zero-VM 3D brain mask (Otsu + 3D largest connected component + interior hole fill) for a `.nii`/`.nii.gz` volume under `/data`, save `*_brainmask.nii.gz` to in-memory `/data` (when `outputPath` is omitted, mounted inputs automatically redirect to `derivatives/<mount>/<subpath>/`; explicit mounted host destinations are refused), and optionally open base + mask in NiiVue. Requires user approval.",
        inputSchema: makeAiJsonSchema<{
          path: string;
          outputPath?: string;
          openInNiivue?: boolean;
        }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Input `.nii` or `.nii.gz` volume path relative to `/data`.",
            },
            outputPath: {
              type: "string",
              description: "Optional non-mounted in-memory `.nii`/`.nii.gz` path relative to `/data` (when omitted, defaults to `<stem>_brainmask.nii.gz`, automatically redirected to `derivatives/<mount>/<subpath>/` if the input is mounted).",
            },
            openInNiivue: {
              type: "boolean",
              description: "When true (default), open the input volume and generated brain mask together in NiiVue.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.nii(\.gz)?$/i.test(relPath)) {
              return { success: false, error: "Input `path` must be a `.nii` or `.nii.gz` file relative to /data." };
            }
            const bridge = resolveBridge();
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `Volume not found in /data: ${relPath}` };
            }
            let outRel: string | undefined;
            if (args?.outputPath !== undefined && args.outputPath !== "") {
              const cleanOut = sanitizeWorkspaceRelPath(args.outputPath);
              if (!cleanOut || !/\.nii(\.gz)?$/i.test(cleanOut)) {
                return { success: false, error: "Optional `outputPath` must be a `.nii` or `.nii.gz` file relative to /data." };
              }
              if (bridge.isReadOnly(cleanOut)) {
                const redirect = bridge.outputPathFor(cleanOut);
                return {
                  success: false,
                  error: `Destination /data/${cleanOut} is inside a read-only mounted folder. Use /data/${redirect.path} instead.`,
                  suggestedOutputPath: redirect.path,
                };
              }
              outRel = cleanOut;
            }
            if (typeof bridge.runBrainMask !== "function") {
              return { success: false, error: "Host bridge does not expose Zero-VM brain mask extraction." };
            }
            const res = await bridge.runBrainMask(relPath, outRel);
            let openedInNiivue = false;
            if (args?.openInNiivue !== false && (!hasCommand || hasCommand(CMD_COMPARE_IN_NIIVUE))) {
              try {
                await executeCommand(CMD_COMPARE_IN_NIIVUE, {
                  basePath: relPath,
                  overlayPath: res.maskPath,
                  mode: "blend",
                  colormap: "red",
                });
                openedInNiivue = true;
              } catch {
                openedInNiivue = false;
              }
            }
            return {
              success: true,
              inputPath: `/data/${relPath}`,
              maskPath: `/data/${res.maskPath}`,
              threshold: Number(res.threshold.toPrecision(4)),
              brainVoxels: res.brainVoxels,
              holesFilled: res.holesFilled,
              brainVolumeMl: Number(res.brainVolumeMl.toFixed(2)),
              bytes: res.bytes,
              geometryPreservedFromRawHeader: res.geometryPreservedFromRawHeader,
              openedInNiivue,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_offline_status",
      tool: {
        metadata: { title: "Inspect Offline Workshop Readiness" },
        description:
          "Inspect Neurodesk's 5 browser-local offline/air-gapped caching layers (App Shell & Service Worker, Pyodide Runtime, Offline Tutorials 1–12, OPFS Containers & CVMFS, and Browser-Local AI Weights).",
        inputSchema: makeAiJsonSchema<Record<string, never>>({
          type: "object",
          properties: {},
        }),
        execute: async () => {
          try {
            const bridge = resolveBridge();
            if (typeof bridge.offlineReadiness !== "function") {
              return { success: false, error: "Host bridge does not expose offline readiness inspection." };
            }
            const report = await bridge.offlineReadiness();
            return {
              success: true,
              overall: report.overall,
              online: report.online,
              storagePersisted: report.storagePersisted,
              tutorialsInstalled: report.tutorialsInstalled,
              tutorialsTotal: report.tutorialsTotal,
              savedContainers: report.savedContainers,
              savedContainerBytes: report.savedContainerBytes,
              cvmfsObjects: report.cvmfsObjects,
              localAiModelsCached: report.localAiModelsCached ?? [],
              checks: report.checks,
            };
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
