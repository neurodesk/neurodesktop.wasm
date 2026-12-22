import {
  errorMessage,
  type BridgeToolDescriptor,
  type BridgeToolValue,
} from "./bridge.ts";
import {
  extractNiftiTrSec,
  isEegSupportedPath,
  makeAiJsonSchema,
  sanitizeWorkspaceRelPath,
  summarizeBidsSidecar,
  validateBoutiquesPaths,
  type AiToolDefinition,
  type NeurodeskAiToolDeps,
} from "./ai-tools-shared.ts";

export function createInspectAndPipelineAiTools(
  deps: NeurodeskAiToolDeps,
): Array<{ name: string; tool: AiToolDefinition<any> }> {
  const { getBridge: resolveBridge } = deps;
  return [
    {
      name: "neurodesk_inspect_nifti_header",
      tool: {
        metadata: { title: "Inspect NIfTI Header & BIDS Sidecars" },
        description:
          "Read a `.nii` or `.nii.gz` volume header under `/data` (zero VM boot) and return dimensions, voxel spacing, datatype, TR, qform/sform affine & coordinate space, plus sibling BIDS `.json` sidecar and DWI `.bval`/`.bvec` shell summary if present.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to a `.nii` or `.nii.gz` file relative to `/data`.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.nii(\.gz)?$/i.test(relPath)) {
              return { success: false, error: "Path must point to a `.nii` or `.nii.gz` file relative to `/data`." };
            }
            const bridge = resolveBridge();
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `File not found in /data: ${relPath}` };
            }

            const readHead = async (): Promise<Uint8Array> => {
              const rawChunk =
                typeof bridge.readRange === "function"
                  ? await bridge.readRange(relPath, 0, Math.min(stat.size, 32 * 1024))
                  : await bridge.read(relPath);
              const isGzip = rawChunk.byteLength >= 2 && rawChunk[0] === 0x1f && rawChunk[1] === 0x8b;
              if (!isGzip) return rawChunk.subarray(0, Math.min(rawChunk.byteLength, 2048));
              if (typeof DecompressionStream === "undefined") {
                throw new Error("DecompressionStream('gzip') is unavailable in this environment.");
              }
              const copy = new Uint8Array(rawChunk.byteLength);
              copy.set(rawChunk);
              const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
              const reader = stream.getReader();
              const chunks: Uint8Array[] = [];
              let total = 0;
              try {
                while (total < 1024) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (!value) continue;
                  chunks.push(value);
                  total += value.byteLength;
                }
              } catch (err) {
                // Reading a truncated prefix of a huge .nii.gz triggers EOF/CRC error after header bytes are already decoded.
                if (total < 540) throw err;
              } finally {
                await reader.cancel().catch(() => {});
                reader.releaseLock();
              }
              const out = new Uint8Array(Math.min(total, 2048));
              let off = 0;
              for (const c of chunks) {
                const take = Math.min(c.byteLength, out.byteLength - off);
                if (take <= 0) break;
                out.set(c.subarray(0, take), off);
                off += take;
              }
              return out;
            };

            const headBytes = await readHead();
            const [{ parseNiftiHeader }, dwiMod] = await Promise.all([
              import("./nifti-header.ts"),
              import("./dwi-core.ts"),
            ]);
            const hdr = parseNiftiHeader(headBytes);
            const trSec = extractNiftiTrSec(headBytes, hdr.version, hdr.littleEndian, hdr.nt);

            const xformSpace =
              hdr.xformCode === 4
                ? "MNI-152"
                : hdr.xformCode === 3
                  ? "Talairach"
                  : hdr.xformCode === 2
                    ? "Aligned"
                    : hdr.xformCode === 1
                      ? "Scanner/Native"
                      : hdr.xformCode === 5
                        ? "Template"
                        : "Unknown";

            // Optional sibling BIDS JSON sidecar (<= 256 KiB on disk, bounded summary returned to LLM)
            let bidsSidecar: Record<string, unknown> | undefined;
            let bidsSidecarTruncated = false;
            const jsonPath = relPath.replace(/\.nii(\.gz)?$/i, ".json");
            const jsonStat = await bridge.stat(jsonPath).catch(() => undefined);
            if (jsonStat && !jsonStat.dir && jsonStat.size > 0 && jsonStat.size <= 256 * 1024) {
              try {
                const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bridge.read(jsonPath)));
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  const summarized = summarizeBidsSidecar(parsed as Record<string, unknown>);
                  bidsSidecar = summarized.sidecar;
                  bidsSidecarTruncated = summarized.truncated;
                }
              } catch {
                // Ignore invalid optional sidecar
              }
            }

            // Optional sibling DWI .bval / .bvec inspection
            let dwiSummary: Record<string, unknown> | undefined;
            const dwiPaths = dwiMod.deriveDwiSidecarPaths(relPath);
            if (dwiPaths) {
              const [bvalStat, bvecStat] = await Promise.all([
                bridge.stat(dwiPaths.bvalPath).catch(() => undefined),
                bridge.stat(dwiPaths.bvecPath).catch(() => undefined),
              ]);
              if (
                bvalStat &&
                !bvalStat.dir &&
                bvalStat.size <= dwiMod.MAX_DWI_SIDECAR_BYTES
              ) {
                try {
                  const bvalText = new TextDecoder("utf-8").decode(await bridge.read(dwiPaths.bvalPath));
                  const bvecText =
                    bvecStat && !bvecStat.dir && bvecStat.size <= dwiMod.MAX_DWI_SIDECAR_BYTES
                      ? new TextDecoder("utf-8").decode(await bridge.read(dwiPaths.bvecPath))
                      : undefined;
                  const dwi = dwiMod.inspectDwiSidecars({
                    bvalText,
                    bvecText,
                    niftiFrames: hdr.nt,
                  });
                  dwiSummary = {
                    bvalPath: `/data/${dwiPaths.bvalPath}`,
                    ...(bvecText ? { bvecPath: `/data/${dwiPaths.bvecPath}` } : {}),
                    volumeCount: dwi.volumeCount,
                    b0Count: dwi.b0Count,
                    shells: dwi.shells,
                    warnings: dwi.warnings.slice(0, 10),
                  };
                } catch {
                  // Ignore malformed optional DWI sidecar
                }
              }
            }

            return {
              success: true,
              path: `/data/${relPath}`,
              fileSizeBytes: stat.size,
              version: hdr.version,
              dims: [hdr.nx, hdr.ny, hdr.nz, hdr.nt],
              pixdim: hdr.pixdim,
              datatype: hdr.datatype,
              ...(trSec !== undefined ? { tr: trSec } : {}),
              qformCode: hdr.qformCode,
              sformCode: hdr.sformCode,
              affineSource: hdr.affineSource,
              xformCode: hdr.xformCode,
              coordinateSpace: xformSpace,
              affine: hdr.affine,
              ...(hdr.qformSformDiscrepancy ? { affineDiscrepancy: hdr.qformSformDiscrepancy } : {}),
              ...(bidsSidecar ? { bidsSidecar } : {}),
              ...(bidsSidecarTruncated ? { bidsSidecarTruncated: true } : {}),
              ...(dwiSummary ? { dwi: dwiSummary } : {}),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_inspect_eeg_header",
      tool: {
        metadata: { title: "Inspect EEG Header & BIDS Sidecars" },
        description:
          "Read an `.edf`, `.bdf`, or BrainVision `.vhdr` EEG header under `/data` (zero VM boot, O(1) bounded header probe) and return channel count, channel labels, sample rate, duration, plus sibling BIDS `*_channels.tsv`, `*_events.tsv`, and `.json` sidecar summaries if present.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to an `.edf`, `.bdf`, or `.vhdr` file relative to `/data`.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.(edf|bdf|vhdr)$/i.test(relPath)) {
              return { success: false, error: "Path must point to an `.edf`, `.bdf`, or `.vhdr` file relative to `/data`." };
            }
            const bridge = resolveBridge();
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `EEG file not found in /data: ${relPath}` };
            }

            const [{ probeEegHeaderSummary }, bidsModels] = await Promise.all([
              import("./eeg-parsers.ts"),
              import("./eeg-bids-models.ts"),
            ]);
            const probeFs = {
              stat: async (p: string) => {
                const s = await bridge.stat(p);
                if (!s) throw new Error(`File not found: ${p}`);
                return s;
              },
              read: (p: string) => bridge.read(p),
              readRange: (p: string, off: number, len: number) =>
                typeof bridge.readRange === "function"
                  ? bridge.readRange(p, off, len)
                  : bridge.read(p).then((b) => b.subarray(off, off + len)),
            };
            const summary = await probeEegHeaderSummary(probeFs, relPath, stat.size);

            // Optional sibling BIDS *_channels.tsv
            let bidsChannels: { path: string; rowCount: number; badChannels: string[] } | undefined;
            const chPath = bidsModels.deriveBidsChannelsPath(relPath);
            if (chPath) {
              const chStat = await bridge.stat(chPath).catch(() => undefined);
              if (chStat && !chStat.dir && chStat.size > 0 && chStat.size <= bidsModels.MAX_BIDS_CHANNELS_BYTES) {
                try {
                  const text = new TextDecoder("utf-8").decode(await bridge.read(chPath));
                  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
                  if (lines.length >= 2) {
                    const hdrs = lines[0].split("\t").map((h) => h.trim().toLowerCase());
                    const nameIdx = hdrs.indexOf("name");
                    const statusIdx = hdrs.indexOf("status");
                    const badChannels: string[] = [];
                    for (let i = 1; i < lines.length; i++) {
                      const cols = lines[i].split("\t");
                      if (statusIdx >= 0 && (cols[statusIdx] ?? "").trim().toLowerCase() === "bad") {
                        badChannels.push((nameIdx >= 0 ? cols[nameIdx] : `ch${i}`)?.trim() || `ch${i}`);
                      }
                    }
                    bidsChannels = {
                      path: `/data/${chPath}`,
                      rowCount: lines.length - 1,
                      badChannels: badChannels.slice(0, 64),
                    };
                  }
                } catch {
                  // Ignore malformed optional sidecar
                }
              }
            }

            // Optional sibling BIDS *_events.tsv
            let bidsEvents: { path: string; eventCount: number; trialTypes: string[]; truncated: boolean } | undefined;
            const evPath = bidsModels.deriveBidsEventsPath(relPath);
            if (evPath) {
              const evStat = await bridge.stat(evPath).catch(() => undefined);
              if (evStat && !evStat.dir && evStat.size > 0 && evStat.size <= bidsModels.MAX_BIDS_EVENTS_BYTES) {
                try {
                  const text = new TextDecoder("utf-8").decode(await bridge.read(evPath));
                  const parsed = bidsModels.parseBidsEventsTsv(text);
                  const types = [...new Set(parsed.events.map((e) => e.label).filter(Boolean))].slice(0, 32);
                  bidsEvents = {
                    path: `/data/${evPath}`,
                    eventCount: parsed.events.length,
                    trialTypes: types,
                    truncated: parsed.truncated,
                  };
                } catch {
                  // Ignore malformed optional sidecar
                }
              }
            }

            // Optional sibling BIDS .json sidecar
            let bidsSidecar: Record<string, unknown> | undefined;
            let bidsSidecarTruncated = false;
            const jsonPath = relPath.replace(/\.(edf|bdf|vhdr)$/i, ".json");
            const jsonStat = await bridge.stat(jsonPath).catch(() => undefined);
            if (jsonStat && !jsonStat.dir && jsonStat.size > 0 && jsonStat.size <= 256 * 1024) {
              try {
                const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bridge.read(jsonPath)));
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  const summarized = summarizeBidsSidecar(parsed as Record<string, unknown>);
                  bidsSidecar = summarized.sidecar;
                  bidsSidecarTruncated = summarized.truncated;
                }
              } catch {
                // Ignore malformed optional sidecar
              }
            }

            return {
              success: true,
              path: `/data/${relPath}`,
              fileSizeBytes: stat.size,
              format: summary.format,
              discontinuous: summary.discontinuous,
              channelCount: summary.channelCount,
              eegChannelCount: summary.eegChannelCount,
              channelLabels: summary.channelLabels.slice(0, 64),
              channelsTruncated: summary.channelLabels.length > 64,
              sampleRateHz: summary.sampleRateHz,
              mixedSampleRates: summary.mixedSampleRates,
              recordedDurationSec: summary.recordedDurationSec,
              totalSpanSec: summary.totalSpanSec,
              warnings: summary.warnings,
              ...(bidsChannels ? { bidsChannels } : {}),
              ...(bidsEvents ? { bidsEvents } : {}),
              ...(bidsSidecar ? { bidsSidecar } : {}),
              ...(bidsSidecarTruncated ? { bidsSidecarTruncated: true } : {}),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_create_pipeline",
      tool: {
        metadata: { title: "Create Validated Neurodesk Pipeline" },
        needsApproval: true,
        description:
          "Validate a multi-step neuroimaging pipeline against Neurodesk Boutiques descriptors and write a `.neurodesk-pipeline.json` file into `/data` (never writes to read-only mounts). Requires user approval.",
        inputSchema: makeAiJsonSchema<{
          name: string;
          outputPath?: string;
          steps: Array<{
            stepId?: string;
            descriptorId: string;
            values?: Record<string, BridgeToolValue>;
            bindings?: Record<string, { fromStepId: string; outputId: string }>;
          }>;
        }>({
          type: "object",
          properties: {
            name: {
              type: "string",
              description: "Human-readable pipeline name (e.g. `t1_smooth_bet`).",
            },
            outputPath: {
              type: "string",
              description: "Optional destination path under `/data` ending in `.neurodesk-pipeline.json`.",
            },
            steps: {
              type: "array",
              minItems: 1,
              maxItems: 32,
              description: "Ordered list of Boutiques pipeline steps with descriptorId, input values, and optional step output bindings.",
              items: {
                type: "object",
                properties: {
                  stepId: { type: "string" },
                  descriptorId: { type: "string" },
                  values: { type: "object" },
                  bindings: { type: "object" },
                },
                required: ["descriptorId"],
              },
            },
          },
          required: ["name", "steps"],
        }),
        execute: async (args) => {
          try {
            const rawName = typeof args?.name === "string" ? args.name.trim() : "";
            if (!rawName) {
              return { success: false, error: "Provide a non-empty pipeline `name`." };
            }
            if (!Array.isArray(args?.steps) || args.steps.length === 0) {
              return { success: false, error: "Provide at least one pipeline step in `steps`." };
            }
            const cleanBase = rawName.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "neurodesk_pipeline";
            const rawDest =
              typeof args?.outputPath === "string" && args.outputPath.trim()
                ? args.outputPath.trim()
                : `${cleanBase}.neurodesk-pipeline.json`;
            const destPath = sanitizeWorkspaceRelPath(rawDest);
            if (!destPath || !destPath.toLowerCase().endsWith(".neurodesk-pipeline.json")) {
              return {
                success: false,
                error: "Pipeline `outputPath` must be relative to `/data` and end in `.neurodesk-pipeline.json`.",
              };
            }
            const bridge = resolveBridge();
            if (bridge.isReadOnly(destPath)) {
              const redirect = bridge.outputPathFor(destPath);
              return {
                success: false,
                error: `Cannot write pipeline inside read-only mount "${destPath}". Use "${redirect.path}" instead.`,
              };
            }

            const [descriptors, schemaMod, compileMod] = await Promise.all([
              bridge.loadToolDescriptors(),
              import("./pipeline-schema.ts"),
              import("./pipeline-compile.ts"),
            ]);
            const byId = new Map<string, BridgeToolDescriptor>();
            for (const d of descriptors) {
              byId.set(d.id ?? d.name, d);
              if (d.name && !byId.has(d.name)) byId.set(d.name, d);
            }

            const normalizedSteps = args.steps.map(
              (
                s: {
                  stepId?: string;
                  descriptorId: string;
                  values?: Record<string, BridgeToolValue>;
                  bindings?: Record<string, { fromStepId: string; outputId: string }>;
                },
                idx: number,
              ) => {
                const desc = byId.get(String(s?.descriptorId ?? "").trim());
                const canonicalDescId = desc ? (desc.id ?? desc.name) : String(s?.descriptorId ?? "");
                return {
                  stepId: typeof s?.stepId === "string" && s.stepId.trim() ? s.stepId.trim() : `step_${idx + 1}`,
                  descriptorId: canonicalDescId,
                  values: s?.values && typeof s.values === "object" && !Array.isArray(s.values) ? s.values : {},
                  bindings: s?.bindings && typeof s.bindings === "object" && !Array.isArray(s.bindings) ? s.bindings : {},
                };
              },
            );

            const draftRaw = JSON.stringify({
              schemaVersion: schemaMod.PIPELINE_SCHEMA_VERSION,
              name: cleanBase,
              steps: normalizedSteps,
            });
            const validated = schemaMod.parseAndValidatePipelineDraft(draftRaw, byId);

            // Compile the full pipeline with upstream binding resolution so EVERY step (bound or
            // unbound) undergoes argv validation, output-collision checks, and effective-value path
            // & read-only mount validation before the file is written.
            const fallbackDesc = descriptors[0];
            if (!fallbackDesc) {
              return { success: false, error: "No Boutiques tool descriptors are available." };
            }
            const { compiled, globalErrors } = compileMod.compilePipelineSteps(
              validated.steps.map((s) => ({ ...s, status: "idle" as const })),
              byId,
              fallbackDesc,
              {
                buildToolArgv: (id, vals) => bridge.buildToolArgv(id, vals),
                resolveToolOutputs: (id, vals) => bridge.resolveToolOutputs(id, vals),
              },
            );
            if (globalErrors.length > 0) {
              return { success: false, error: globalErrors.join(" ") };
            }
            for (const cs of compiled) {
              if (cs.errors.length > 0) {
                return {
                  success: false,
                  error: `Step "${cs.step.stepId}" (${cs.step.descriptorId}) failed validation: ${cs.errors.join("; ")}`,
                };
              }
              const pathErr = validateBoutiquesPaths(cs.descriptor, cs.effectiveValues, bridge, {
                stepPrefix: `Step "${cs.step.stepId}"`,
              });
              if (pathErr) {
                return { success: false, error: pathErr };
              }
              for (const out of cs.outputs) {
                if (out.kind === "stdout" || !out.path || out.path.includes("[")) continue;
                const clean = sanitizeWorkspaceRelPath(out.path);
                if (!clean) {
                  return {
                    success: false,
                    error: `Step "${cs.step.stepId}" resolved output "${out.path}" escapes /data.`,
                  };
                }
                if (bridge.isReadOnly(clean)) {
                  const redir = bridge.outputPathFor(clean);
                  return {
                    success: false,
                    error: `Step "${cs.step.stepId}" resolved output "${clean}" targets read-only mount. Redirect to "${redir.path}".`,
                  };
                }
              }
            }

            const canonicalJson = schemaMod.serializePipelineDraft(validated.name, validated.steps) + "\n";
            await bridge.write(destPath, new TextEncoder().encode(canonicalJson));
            return {
              success: true,
              path: `/data/${destPath}`,
              name: validated.name,
              stepCount: validated.steps.length,
              steps: validated.steps.map((s) => ({ stepId: s.stepId, descriptorId: s.descriptorId })),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_run_boutiques_tool",
      tool: {
        metadata: { title: "Run Boutiques Neuroimaging Tool" },
        needsApproval: true,
        description:
          "Validate inputs against a Neurodesk Boutiques tool descriptor and run the neuroimaging CLI (using zero-VM WebAssembly fast paths when available, or the arm64 container runtime). Requires user approval.",
        inputSchema: makeAiJsonSchema<{
          descriptorId: string;
          values: Record<string, BridgeToolValue>;
        }>({
          type: "object",
          properties: {
            descriptorId: {
              type: "string",
              description: "Boutiques descriptor ID or name (e.g. `niimath`, `fsl-bet`, `fsl-flirt`, `dcm2niix`).",
            },
            values: {
              type: "object",
              description: "Input parameter values keyed by Boutiques input `id`.",
            },
          },
          required: ["descriptorId", "values"],
        }),
        execute: async (args, options) => {
          try {
            if (options?.abortSignal?.aborted) {
              return { success: false, cancelled: true, error: "Tool run aborted before launch." };
            }
            const rawId = typeof args?.descriptorId === "string" ? args.descriptorId.trim() : "";
            if (!rawId) {
              return { success: false, error: "Provide a non-empty Boutiques `descriptorId`." };
            }
            if (!args?.values || typeof args.values !== "object" || Array.isArray(args.values)) {
              return { success: false, error: "Provide a `values` object mapping Boutiques input IDs to values." };
            }
            const bridge = resolveBridge();
            const descriptors = await bridge.loadToolDescriptors();
            const needle = rawId.toLowerCase();
            const descriptor = descriptors.find(
              (d) => (d.id ?? "").toLowerCase() === needle || d.name.toLowerCase() === needle,
            );
            if (!descriptor) {
              return {
                success: false,
                error: `Unknown Boutiques descriptor "${rawId}". Call neurodesk_search_containers to list available descriptors.`,
              };
            }

            // Validate File inputs, all output inputs (File + String), and implicit destinations.
            const pathErr = validateBoutiquesPaths(descriptor, args.values, bridge);
            if (pathErr) {
              return { success: false, error: pathErr };
            }

            const canonicalId = descriptor.id ?? descriptor.name;
            bridge.buildToolArgv(canonicalId, args.values);

            const resolvedOutputs = bridge.resolveToolOutputs(canonicalId, args.values);
            for (const out of resolvedOutputs) {
              if (out.kind === "stdout") continue;
              const clean = sanitizeWorkspaceRelPath(out.path);
              if (!clean) {
                return {
                  success: false,
                  error: `Resolved output "${out.path}" escapes /data.`,
                };
              }
              if (bridge.isReadOnly(clean)) {
                const redir = bridge.outputPathFor(clean);
                return {
                  success: false,
                  error: `Resolved output "${clean}" targets read-only mount. Redirect output to "${redir.path}".`,
                };
              }
            }

            if (options?.abortSignal?.aborted) {
              return { success: false, cancelled: true, error: "Tool run aborted before launch." };
            }

            let outputLog = "";
            let cancelRun: (() => void) | undefined;
            const onAbort = () => {
              cancelRun?.();
            };
            options?.abortSignal?.addEventListener("abort", onAbort, { once: true });
            try {
              const res = await bridge.runToolDescriptor(
                canonicalId,
                args.values,
                (chunk) => {
                  outputLog = (outputLog + chunk).slice(-4000);
                },
                (cancel) => {
                  cancelRun = cancel;
                  if (options?.abortSignal?.aborted) cancel();
                },
              );
              if (options?.abortSignal?.aborted) {
                return {
                  success: false,
                  cancelled: true,
                  descriptorId: canonicalId,
                  exitCode: res.exitCode,
                  outputTail: outputLog.slice(-2000),
                  error: "Tool run cancelled.",
                };
              }
              return {
                success: res.exitCode === 0,
                descriptorId: canonicalId,
                exitCode: res.exitCode,
                argv: res.argv,
                viaWasm: Boolean(res.viaWasm),
                ...(res.build ? { build: res.build } : {}),
                outputs: res.outputs,
                outputTail: outputLog.slice(-2000),
              };
            } finally {
              options?.abortSignal?.removeEventListener("abort", onAbort);
            }
          } catch (error) {
            if (options?.abortSignal?.aborted) {
              return { success: false, cancelled: true, error: "Tool run cancelled." };
            }
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
  ];
}
