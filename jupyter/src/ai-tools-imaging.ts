import { DRIVE_NAME, errorMessage } from "./bridge.ts";
import {
  clampInt,
  isEegSupportedPath,
  makeAiJsonSchema,
  sanitizeWorkspaceRelPath,
  type AiToolDefinition,
  type NeurodeskAiToolDeps,
} from "./ai-tools-shared.ts";

export function createImagingQuantAiTools(
  deps: NeurodeskAiToolDeps,
): Array<{ name: string; tool: AiToolDefinition<any> }> {
  const { getBridge: resolveBridge, executeCommand, hasCommand } = deps;
  return [
    {
      name: "neurodesk_atlas_volumetry",
      tool: {
        metadata: { title: "Zero-VM Multi-Label Atlas Volumetry" },
        description:
          "Compute Zero-VM per-label volumetry (voxel count, volume in mm³ and mL, mean, std, median, min, max) over a scalar `.nii`/`.nii.gz` volume and a label atlas or multi-label segmentation mask under `/data` (auto-discovers sibling BIDS `*_dseg.tsv`/`.lut` labels).",
        inputSchema: makeAiJsonSchema<{
          volumePath: string;
          labelPath: string;
          lutPath?: string;
          frame?: number;
          maxRows?: number;
        }>({
          type: "object",
          properties: {
            volumePath: {
              type: "string",
              description: "Scalar `.nii` or `.nii.gz` volume path relative to `/data`.",
            },
            labelPath: {
              type: "string",
              description: "Multi-label atlas or segmentation mask `.nii`/`.nii.gz` path relative to `/data`.",
            },
            lutPath: {
              type: "string",
              description: "Optional BIDS `*_dseg.tsv` or FreeSurfer `.lut`/`.txt` label lookup table path relative to `/data`.",
            },
            frame: {
              type: "integer",
              minimum: 0,
              description: "Optional 0-based 4D volume frame index (default: 0).",
            },
            maxRows: {
              type: "integer",
              minimum: 1,
              maximum: 200,
              description: "Maximum label rows returned in the summary (default: 50, max: 200).",
            },
          },
          required: ["volumePath", "labelPath"],
        }),
        execute: async (args) => {
          try {
            const volRel = sanitizeWorkspaceRelPath(args?.volumePath);
            const labelRel = sanitizeWorkspaceRelPath(args?.labelPath);
            if (!volRel || !labelRel) {
              return { success: false, error: "Both volumePath and labelPath must be valid paths relative to /data." };
            }
            if (!/\.nii(\.gz)?$/i.test(volRel) || !/\.nii(\.gz)?$/i.test(labelRel)) {
              return { success: false, error: "Both volumePath and labelPath must be .nii or .nii.gz files." };
            }
            let lutRel: string | undefined;
            if (typeof args?.lutPath === "string" && args.lutPath.trim()) {
              const cleanLut = sanitizeWorkspaceRelPath(args.lutPath);
              if (!cleanLut) {
                return { success: false, error: "Invalid lutPath: must be relative to /data without '..'." };
              }
              lutRel = cleanLut;
            }
            const bridge = resolveBridge();
            if (!bridge.runAtlasVolumetry) {
              return { success: false, error: "Host bridge does not expose Zero-VM atlas volumetry." };
            }
            const maxRows = clampInt(args?.maxRows, 50, 1, 200);
            const frame = typeof args?.frame === "number" && Number.isFinite(args.frame)
              ? Math.max(0, Math.trunc(args.frame))
              : undefined;
            const out = await bridge.runAtlasVolumetry({
              volumePath: volRel,
              labelPath: labelRel,
              lutPath: lutRel,
              frame,
            });
            return {
              success: true,
              volumePath: `/data/${out.volumePath}`,
              labelPath: `/data/${out.labelPath}`,
              ...(out.lutPath ? { lutPath: `/data/${out.lutPath}` } : {}),
              volumeDims: out.result.volumeDims,
              labelDims: out.result.labelDims,
              voxelVolumeMm3: Number(out.result.voxelVolumeMm3.toFixed(4)),
              gridMatched: out.result.gridMatched,
              usedWorldAffine: out.result.usedWorldAffine,
              totalLabeledVoxels: out.result.totalLabeledVoxels,
              totalLabeledVolumeMl: Number(out.result.totalLabeledVolumeMl.toFixed(4)),
              labelCount: out.result.labelCount,
              rowsTruncated: out.result.truncated || out.result.rows.length > maxRows,
              rows: out.result.rows.slice(0, maxRows),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_volume_math",
      tool: {
        metadata: { title: "Zero-VM 3D Volume & Mask Math" },
        needsApproval: true,
        description:
          "Execute Zero-VM 3D volume/mask algebra (`threshold`, `binarize`, `erode`, `dilate`, `intersect`, `union`, `subtract`, `apply-mask`, `zscore`, `minmax`) on `.nii`/`.nii.gz` files under `/data`, saving a geometry-preserving NIfTI-1 output atomically into non-mounted in-memory `/data` (mounted inputs auto-redirect to `derivatives/<mount>/<subpath>/`; explicit mounted destinations are refused). Requires user approval.",
        inputSchema: makeAiJsonSchema<{
          op: string;
          inputPath: string;
          secondPath?: string;
          outputPath?: string;
          radius?: number;
          minThreshold?: number;
          maxThreshold?: number;
          maskNonZero?: boolean;
          openInNiivue?: boolean;
        }>({
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: [
                "threshold",
                "binarize",
                "erode",
                "dilate",
                "intersect",
                "union",
                "subtract",
                "apply-mask",
                "zscore",
                "minmax",
              ],
              description: "3D volume/mask operation to run.",
            },
            inputPath: {
              type: "string",
              description: "Primary input `.nii` or `.nii.gz` path relative to `/data`.",
            },
            secondPath: {
              type: "string",
              description: "Secondary mask/volume `.nii` or `.nii.gz` path (required for `intersect`, `union`, `subtract`, `apply-mask`).",
            },
            outputPath: {
              type: "string",
              description: "Optional non-mounted in-memory `.nii`/`.nii.gz` destination path relative to `/data`.",
            },
            radius: {
              type: "integer",
              minimum: 1,
              maximum: 5,
              description: "Spherical morphological radius in voxels for `erode`/`dilate` (default: 1, max: 5).",
            },
            minThreshold: {
              type: "number",
              description: "Lower intensity bound for `threshold` or `binarize`.",
            },
            maxThreshold: {
              type: "number",
              description: "Upper intensity bound for `threshold` or `binarize`.",
            },
            maskNonZero: {
              type: "boolean",
              description: "For `zscore`, compute mean/std only over non-zero voxels (default: true).",
            },
            openInNiivue: {
              type: "boolean",
              description: "When true (default), open the resulting volume in NiiVue.",
            },
          },
          required: ["op", "inputPath"],
        }),
        execute: async (args, options) => {
          try {
            if (options?.abortSignal?.aborted) {
              return { success: false, cancelled: true, error: "Volume math operation aborted." };
            }
            const op = typeof args?.op === "string" ? args.op.trim() : "";
            const inRel = sanitizeWorkspaceRelPath(args?.inputPath);
            if (!inRel || !/\.nii(\.gz)?$/i.test(inRel)) {
              return { success: false, error: "inputPath must be a valid .nii or .nii.gz path relative to /data." };
            }
            let secondRel: string | undefined;
            if (typeof args?.secondPath === "string" && args.secondPath.trim()) {
              const clean = sanitizeWorkspaceRelPath(args.secondPath);
              if (!clean || !/\.nii(\.gz)?$/i.test(clean)) {
                return { success: false, error: "secondPath must be a valid .nii or .nii.gz path relative to /data." };
              }
              secondRel = clean;
            }
            let outRel: string | undefined;
            if (typeof args?.outputPath === "string" && args.outputPath.trim()) {
              const clean = sanitizeWorkspaceRelPath(args.outputPath);
              if (!clean || !/\.nii(\.gz)?$/i.test(clean)) {
                return { success: false, error: "outputPath must be a valid .nii or .nii.gz path relative to /data." };
              }
              outRel = clean;
            }
            if (args?.minThreshold !== undefined && (typeof args.minThreshold !== "number" || !Number.isFinite(args.minThreshold))) {
              return { success: false, error: "minThreshold must be a finite number." };
            }
            if (args?.maxThreshold !== undefined && (typeof args.maxThreshold !== "number" || !Number.isFinite(args.maxThreshold))) {
              return { success: false, error: "maxThreshold must be a finite number." };
            }
            if (args?.radius !== undefined && (typeof args.radius !== "number" || !Number.isFinite(args.radius))) {
              return { success: false, error: "radius must be a finite integer between 1 and 5." };
            }
            const bridge = resolveBridge();
            if (!bridge.runVolumeMath) {
              return { success: false, error: "Host bridge does not expose Zero-VM volume math." };
            }
            const res = await bridge.runVolumeMath({
              op,
              inputPath: inRel,
              secondPath: secondRel,
              outputPath: outRel,
              radius: typeof args?.radius === "number" ? clampInt(args.radius, 1, 1, 5) : undefined,
              minThreshold: typeof args?.minThreshold === "number" ? args.minThreshold : undefined,
              maxThreshold: typeof args?.maxThreshold === "number" ? args.maxThreshold : undefined,
              maskNonZero: typeof args?.maskNonZero === "boolean" ? args.maskNonZero : undefined,
              signal: options?.abortSignal,
            });
            let openedInNiivue = false;
            if (
              !options?.abortSignal?.aborted &&
              args?.openInNiivue !== false &&
              (!hasCommand || hasCommand("docmanager:open"))
            ) {
              try {
                await executeCommand("docmanager:open", { path: res.outputPath, factory: "NiiVue" });
                openedInNiivue = true;
              } catch {
                // Non-fatal if NiiVue cannot be opened in headless tests
              }
            }
            return {
              success: true,
              op: res.op,
              inputPath: `/data/${inRel}`,
              ...(secondRel ? { secondPath: `/data/${secondRel}` } : {}),
              outputPath: `/data/${res.outputPath}`,
              dims: res.dims,
              datatype: res.datatype,
              nonzeroVoxels: res.nonzeroVoxels,
              nonzeroVolumeMl: Number(res.nonzeroVolumeMl.toFixed(4)),
              min: res.min,
              max: res.max,
              mean: res.mean,
              std: res.std,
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
      name: "neurodesk_fmri_qc",
      tool: {
        metadata: { title: "Zero-VM 4D fMRI QC (tSNR & DVARS)" },
        description:
          "Run Zero-VM streaming 4D fMRI quality control on a `.nii`/`.nii.gz` BOLD series under `/data`, returning foreground tSNR (mean/median), frame-to-frame DVARS median & IQR, and outlier spike frames.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to a 4D `.nii` or `.nii.gz` BOLD volume relative to `/data`.",
            },
          },
          required: ["path"],
        }),
        execute: async (args, options) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.nii(\.gz)?$/i.test(relPath)) {
              return { success: false, error: "Provide a valid 4D .nii or .nii.gz path relative to /data." };
            }
            const bridge = resolveBridge();
            const st = await bridge.stat(relPath).catch(() => undefined);
            if (!st || st.dir) {
              return { success: false, error: `Volume not found in /data: ${relPath}` };
            }
            const [{ computeFmriQcFromFrameStream }, { streamNiftiFrames }] = await Promise.all([
              import("./fmri-qc-core.ts"),
              import("./nifti-stream.ts"),
            ]);
            const isCancelled = () => Boolean(options?.abortSignal?.aborted);
            const probe = await streamNiftiFrames(
              bridge,
              relPath,
              st.size,
              { validateOnly: true, isCancelled },
              () => {},
            );
            const hdr = probe.header;
            if (hdr.nt < 3) {
              return {
                success: false,
                error: `4D fMRI QC requires at least 3 time frames (found ${hdr.nt} in ${relPath}).`,
              };
            }
            const nVox3D = hdr.nx * hdr.ny * hdr.nz;
            const qc = await computeFmriQcFromFrameStream({
              volumeId: relPath,
              nVox3D,
              frames: hdr.nt,
              shouldCancel: isCancelled,
              streamPass: async (onFrame) => {
                const passRes = await streamNiftiFrames(
                  bridge,
                  relPath,
                  st.size,
                  { isCancelled },
                  (t, scaled) => onFrame(t, scaled),
                );
                return passRes.framesRead;
              },
            });
            if (qc.cancelled) {
              return { success: false, cancelled: true, error: "fMRI QC aborted." };
            }
            if (qc.error) {
              return { success: false, error: qc.error };
            }
            return {
              success: true,
              path: `/data/${relPath}`,
              dims: [hdr.nx, hdr.ny, hdr.nz, hdr.nt],
              frames: qc.frames,
              foregroundRule: qc.foregroundRule,
              foregroundThreshold: qc.foregroundThreshold,
              foregroundVoxels: qc.foregroundVoxels,
              validTsnrVoxels: qc.validTsnrVoxels,
              meanTsnr: qc.meanTsnr,
              medianTsnr: qc.medianTsnr,
              dvarsMedian: qc.dvarsMedian,
              dvarsIqr: qc.dvarsIqr,
              spikeRule: qc.spikeRule,
              spikeThreshold: qc.spikeThreshold,
              spikeCount: qc.spikeFrames.length,
              spikeFrames: qc.spikeFrames.slice(0, 50),
              spikeFramesTruncated: qc.spikeFrames.length > 50,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_dwi_inspect",
      tool: {
        metadata: { title: "Zero-VM DWI Shell & Gradient Inspection" },
        description:
          "Inspect a diffusion MRI volume (`.nii`/`.nii.gz`) or `.bval` sidecar under `/data` together with its paired `.bval`/`.bvec` files, auditing b-value shell clusters, b=0 count, 4D frame alignment, and gradient unit-norm integrity.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to a DWI `.nii`, `.nii.gz`, or `.bval` file relative to `/data`.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath) {
              return { success: false, error: "Provide a valid DWI .nii, .nii.gz, or .bval path relative to /data." };
            }
            const lower = relPath.toLowerCase();
            const isNifti = lower.endsWith(".nii") || lower.endsWith(".nii.gz");
            const isBval = lower.endsWith(".bval");
            if (!isNifti && !isBval) {
              return {
                success: false,
                error: `Expected a DWI .nii, .nii.gz, or .bval path (got ${relPath}).`,
              };
            }
            const bridge = resolveBridge();
            const { deriveDwiSidecarPaths, inspectDwiSidecars, MAX_DWI_SIDECAR_BYTES } = await import("./dwi-core.ts");
            const bvalPath = isNifti ? deriveDwiSidecarPaths(relPath)?.bvalPath : relPath;
            const bvecPath = isNifti
              ? deriveDwiSidecarPaths(relPath)?.bvecPath
              : `${relPath.slice(0, -".bval".length)}.bvec`;
            if (!bvalPath) {
              return { success: false, error: `Could not derive .bval sidecar path for ${relPath}.` };
            }

            let niftiFrames: number | undefined;
            if (isNifti) {
              const st = await bridge.stat(relPath).catch(() => undefined);
              if (!st || st.dir) {
                return { success: false, error: `DWI volume not found in /data: ${relPath}` };
              }
              const { parseNiftiHeader } = await import("./nifti-slices.ts");
              const head = await bridge.readRange(relPath, 0, Math.min(544, st.size));
              const isGzip = head.byteLength >= 2 && head[0] === 0x1f && head[1] === 0x8b;
              let hdrBytes = head;
              if (isGzip && typeof DecompressionStream === "function") {
                const ds = new DecompressionStream("gzip");
                const writer = ds.writable.getWriter();
                const reader = ds.readable.getReader();
                const copy = new Uint8Array(Math.min(st.size, 8192));
                const chunk = await bridge.readRange(relPath, 0, copy.byteLength);
                copy.set(chunk.subarray(0, copy.byteLength));
                void writer.write(copy.subarray(0, chunk.byteLength)).then(() => writer.close()).catch(() => {});
                const parts: Uint8Array[] = [];
                let got = 0;
                try {
                  while (got < 544) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (value) {
                      parts.push(value);
                      got += value.byteLength;
                    }
                  }
                } catch {
                  // Ignore trailing truncated gzip bytes after header probe
                } finally {
                  await reader.cancel().catch(() => {});
                  reader.releaseLock();
                }
                const merged = new Uint8Array(got);
                let off = 0;
                for (const p of parts) {
                  merged.set(p, off);
                  off += p.byteLength;
                }
                hdrBytes = merged;
              }
              if (hdrBytes.byteLength < 348) {
                return {
                  success: false,
                  error: `Invalid or truncated NIfTI header in /data/${relPath} (got ${hdrBytes.byteLength} uncompressed bytes, expected >= 348).`,
                };
              }
              let parsedHdr: ReturnType<typeof parseNiftiHeader>;
              try {
                parsedHdr = parseNiftiHeader(hdrBytes);
              } catch (err) {
                return {
                  success: false,
                  error: `Unreadable NIfTI header in /data/${relPath}: ${errorMessage(err)}`,
                };
              }
              if (!isGzip) {
                const totalVox =
                  parsedHdr.totalVoxels ??
                  BigInt(parsedHdr.nx) * BigInt(parsedHdr.ny) * BigInt(parsedHdr.nz) * BigInt(parsedHdr.nt);
                const expectedMinBytes = BigInt(parsedHdr.voxOffset) + totalVox * BigInt(parsedHdr.bytesPerVoxel);
                if (BigInt(st.size) < expectedMinBytes) {
                  return {
                    success: false,
                    error: `Truncated DWI NIfTI payload in /data/${relPath} (file size ${st.size} bytes < expected ${expectedMinBytes.toString()} bytes).`,
                  };
                }
              }
              niftiFrames = parsedHdr.nt;
            }

            const bvalStat = await bridge.stat(bvalPath).catch(() => undefined);
            if (!bvalStat || bvalStat.dir) {
              return { success: false, error: `Missing DWI .bval sidecar in /data: ${bvalPath}` };
            }
            if (bvalStat.size > MAX_DWI_SIDECAR_BYTES) {
              return { success: false, error: `.bval file exceeds ${MAX_DWI_SIDECAR_BYTES} byte limit.` };
            }
            const bvalBytes = await bridge.read(bvalPath);
            const bvalText = new TextDecoder("utf-8").decode(bvalBytes);

            let bvecText: string | undefined;
            let bvecBytesLen: number | undefined;
            let resolvedBvecPath: string | undefined;
            if (bvecPath) {
              const bvecStat = await bridge.stat(bvecPath).catch(() => undefined);
              if (bvecStat && !bvecStat.dir) {
                if (bvecStat.size > MAX_DWI_SIDECAR_BYTES) {
                  return { success: false, error: `.bvec file exceeds ${MAX_DWI_SIDECAR_BYTES} byte limit.` };
                }
                const bvecRaw = await bridge.read(bvecPath);
                bvecText = new TextDecoder("utf-8").decode(bvecRaw);
                bvecBytesLen = bvecRaw.byteLength;
                resolvedBvecPath = bvecPath;
              }
            }

            const result = inspectDwiSidecars({
              bvalText,
              bvecText,
              bvalBytes: bvalBytes.byteLength,
              bvecBytes: bvecBytesLen,
              niftiFrames,
            });
            return {
              success: true,
              path: `/data/${relPath}`,
              bvalPath: `/data/${bvalPath}`,
              ...(resolvedBvecPath ? { bvecPath: `/data/${resolvedBvecPath}` } : {}),
              ...result,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_eeg_bandpower",
      tool: {
        metadata: { title: "Zero-VM EEG Welch Band Power" },
        description:
          "Compute Zero-VM Welch PSD canonical EEG band power (Delta 0.5–4 Hz, Theta 4–8 Hz, Alpha 8–13 Hz, Beta 13–30 Hz, Gamma 30–45 Hz) and Peak Alpha Frequency across EEG channels of an `.edf`, `.bdf`, or BrainVision `.vhdr` file under `/data`.",
        inputSchema: makeAiJsonSchema<{
          path: string;
          startSec?: number;
          durationSec?: number;
          channels?: string[];
        }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to an `.edf`, `.bdf`, or `.vhdr` recording relative to `/data`.",
            },
            startSec: {
              type: "number",
              minimum: 0,
              description: "Window start offset in seconds (default: 0).",
            },
            durationSec: {
              type: "number",
              minimum: 1,
              maximum: 60,
              description: "Window duration in seconds (default: 10, clamped to [1, 60]).",
            },
            channels: {
              type: "array",
              items: { type: "string" },
              description: "Optional list of channel labels to analyze (defaults to first 8 EEG-eligible channels, max 16).",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.(edf|bdf|vhdr)$/i.test(relPath)) {
              return { success: false, error: "Provide a valid .edf, .bdf, or .vhdr path relative to /data." };
            }
            const bridge = resolveBridge();
            const [{ openEegRecording }, { computeEegBandPowerFromPsd, computeWelchPsd }] = await Promise.all([
              import("./eeg-parsers.ts"),
              import("./eeg-spectral.ts"),
            ]);
            const rec = await openEegRecording(bridge, relPath);
            if (rec.channels.length === 0) {
              return { success: false, error: `No signal channels found in ${relPath}.` };
            }

            let selectedChannels = rec.channels.filter((ch) => ch.isEegEligible);
            if (selectedChannels.length === 0) selectedChannels = [...rec.channels];
            if (Array.isArray(args?.channels) && args.channels.length > 0) {
              const wanted = new Set(
                (args.channels as unknown[])
                  .filter((c: unknown): c is string => typeof c === "string" && c.trim().length > 0)
                  .map((c: string) => c.trim().toLowerCase()),
              );
              selectedChannels = rec.channels.filter((ch) => wanted.has(ch.label.toLowerCase()));
              if (selectedChannels.length === 0) {
                return {
                  success: false,
                  error: `None of the requested channels matched ${relPath}. Available: ${rec.channels.slice(0, 16).map((c) => c.label).join(", ")}`,
                };
              }
              selectedChannels = selectedChannels.slice(0, 16);
            } else {
              selectedChannels = selectedChannels.slice(0, 8);
            }

            const startSec =
              typeof args?.startSec === "number" && Number.isFinite(args.startSec) && args.startSec >= 0
                ? Math.min(args.startSec, Math.max(0, rec.durationSec - 1))
                : 0;
            const rawDur =
              typeof args?.durationSec === "number" && Number.isFinite(args.durationSec)
                ? Math.max(1, Math.min(60, args.durationSec))
                : 10;
            const durationSec = Math.min(rawDur, Math.max(1, rec.durationSec - startSec));

            const resolveVoltageScaleToUv = (
              rawUnit: string | undefined,
            ): { scale: number; isVoltage: boolean; assumedUv: boolean; powerUnit: string } => {
              const u = (rawUnit ?? "").trim().toLowerCase().replace(/\s+/g, "");
              if (u === "") {
                return { scale: 1, isVoltage: true, assumedUv: true, powerUnit: "uV^2" };
              }
              if (u === "uv" || u === "µv" || u === "μv" || u === "microvolt" || u === "microvolts") {
                return { scale: 1, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
              }
              if (u === "mv" || u === "millivolt" || u === "millivolts") {
                return { scale: 1e3, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
              }
              if (u === "v" || u === "volt" || u === "volts") {
                return { scale: 1e6, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
              }
              if (u === "nv" || u === "nanovolt" || u === "nanovolts") {
                return { scale: 1e-3, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
              }
              return { scale: 1, isVoltage: false, assumedUv: false, powerUnit: `(${rawUnit ?? "native"})^2` };
            };

            const win = await rec.readWindow(
              startSec,
              durationSec,
              selectedChannels.map((c) => c.index),
            );
            const channelResults = selectedChannels.map((ch) => {
              const segs = win.segments.get(ch.index) ?? [];
              const declaredUnit = ch.rawUnit !== undefined ? ch.rawUnit : ch.unit;
              const unitInfo = resolveVoltageScaleToUv(declaredUnit);
              const scaledSegs =
                unitInfo.scale === 1
                  ? segs.map((s) => s.values)
                  : segs.map((s) => {
                      const out = new Float64Array(s.values.length);
                      for (let i = 0; i < s.values.length; i++) {
                        out[i] = s.values[i] * unitInfo.scale;
                      }
                      return out;
                    });
              const psd = computeWelchPsd(scaledSegs, ch.sampleRate);
              if (psd.insufficientData) {
                return {
                  label: ch.label,
                  sampleRateHz: ch.sampleRate,
                  unit: ch.unit,
                  insufficientData: true,
                  reason: psd.reason,
                };
              }
              const bp = computeEegBandPowerFromPsd(psd);
              if (!unitInfo.isVoltage) {
                return {
                  label: ch.label,
                  sampleRateHz: ch.sampleRate,
                  unit: ch.unit,
                  unitNormalizedToUv: false,
                  powerUnit: unitInfo.powerUnit,
                  nperseg: psd.nperseg,
                  dfHz: psd.df,
                  segmentCount: psd.segmentCount,
                  totalPowerNative: Number(bp.totalPowerUv2.toFixed(4)),
                  peakAlphaHz: bp.peakAlphaHz !== null ? Number(bp.peakAlphaHz.toFixed(3)) : null,
                  bands: {
                    delta: { powerNative: Number(bp.bands.delta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.delta.relativePct.toFixed(2)) },
                    theta: { powerNative: Number(bp.bands.theta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.theta.relativePct.toFixed(2)) },
                    alpha: { powerNative: Number(bp.bands.alpha.powerUv2.toFixed(4)), relativePct: Number(bp.bands.alpha.relativePct.toFixed(2)) },
                    beta: { powerNative: Number(bp.bands.beta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.beta.relativePct.toFixed(2)) },
                    gamma: { powerNative: Number(bp.bands.gamma.powerUv2.toFixed(4)), relativePct: Number(bp.bands.gamma.relativePct.toFixed(2)) },
                  },
                };
              }
              return {
                label: ch.label,
                sampleRateHz: ch.sampleRate,
                unit: ch.unit,
                unitNormalizedToUv: !unitInfo.assumedUv,
                ...(unitInfo.assumedUv ? { unitAssumedUv: true } : {}),
                powerUnit: unitInfo.powerUnit,
                nperseg: psd.nperseg,
                dfHz: psd.df,
                segmentCount: psd.segmentCount,
                totalPowerUv2: Number(bp.totalPowerUv2.toFixed(4)),
                peakAlphaHz: bp.peakAlphaHz !== null ? Number(bp.peakAlphaHz.toFixed(3)) : null,
                bands: {
                  delta: { powerUv2: Number(bp.bands.delta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.delta.relativePct.toFixed(2)) },
                  theta: { powerUv2: Number(bp.bands.theta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.theta.relativePct.toFixed(2)) },
                  alpha: { powerUv2: Number(bp.bands.alpha.powerUv2.toFixed(4)), relativePct: Number(bp.bands.alpha.relativePct.toFixed(2)) },
                  beta: { powerUv2: Number(bp.bands.beta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.beta.relativePct.toFixed(2)) },
                  gamma: { powerUv2: Number(bp.bands.gamma.powerUv2.toFixed(4)), relativePct: Number(bp.bands.gamma.relativePct.toFixed(2)) },
                },
              };
            });

            return {
              success: true,
              path: `/data/${relPath}`,
              format: rec.format,
              recordingDurationSec: rec.durationSec,
              windowStartSec: startSec,
              windowDurationSec: durationSec,
              analyzedChannels: channelResults.length,
              totalChannels: rec.channels.length,
              channels: channelResults,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_cohort_volumetry",
      tool: {
        metadata: { title: "Zero-VM BIDS Cohort Atlas Volumetry" },
        description:
          "Run Zero-VM multi-subject BIDS batch atlas volumetry across NIfTI scans under `/data` using a shared label atlas, returning equal-weight per-subject group ROI statistics (mean ± SD volume mm³, min/max, and leave-one-out |z|>2.5 outlier flags).",
        inputSchema: makeAiJsonSchema<{
          root?: string;
          atlasPath: string;
          lutPath?: string;
          suffixFilter?: string;
          maxScans?: number;
        }>({
          type: "object",
          properties: {
            root: {
              type: "string",
              description: "Cohort directory relative to `/data` (default: workspace root).",
            },
            atlasPath: {
              type: "string",
              description: "Path to the shared multi-label atlas `.nii` or `.nii.gz` file relative to `/data`.",
            },
            lutPath: {
              type: "string",
              description: "Optional path to a label LUT `.txt`/`.tsv`/`.json` file relative to `/data`.",
            },
            suffixFilter: {
              type: "string",
              description: "Optional BIDS suffix filter (e.g. `T1w`).",
            },
            maxScans: {
              type: "number",
              minimum: 1,
              maximum: 200,
              description: "Optional maximum number of scans to analyze (default: 50, max: 200).",
            },
          },
          required: ["atlasPath"],
        }),
        execute: async (args, options) => {
          try {
            const root = sanitizeWorkspaceRelPath(args?.root, { allowRoot: true });
            if (root === null) {
              return { success: false, error: "Invalid cohort root path under /data." };
            }
            const atlasPath = sanitizeWorkspaceRelPath(args?.atlasPath);
            if (!atlasPath || !/\.nii(\.gz)?$/i.test(atlasPath)) {
              return { success: false, error: "Provide a valid shared atlas .nii or .nii.gz path relative to /data." };
            }
            let lutPath: string | undefined;
            if (args?.lutPath !== undefined && args?.lutPath !== null && String(args.lutPath).trim() !== "") {
              const cleanLut = sanitizeWorkspaceRelPath(args.lutPath);
              if (!cleanLut) {
                return { success: false, error: "Invalid LUT path relative to /data." };
              }
              lutPath = cleanLut;
            }
            const bridge = resolveBridge();
            if (!bridge.runAtlasVolumetry) {
              return { success: false, error: "Host bridge does not expose Zero-VM atlas volumetry." };
            }
            const maxScans =
              typeof args?.maxScans === "number" && Number.isFinite(args.maxScans)
                ? Math.max(1, Math.min(200, Math.trunc(args.maxScans)))
                : 50;
            const { runBatchAtlasVolumetry } = await import("./cohort-volumetry.ts");
            const res = await runBatchAtlasVolumetry(
              {
                listDir: (dir) => bridge.list(dir),
                runAtlasVolumetry: (opts) => bridge.runAtlasVolumetry!(opts),
              },
              {
                root,
                atlasPath,
                lutPath,
                suffixFilter: typeof args?.suffixFilter === "string" ? args.suffixFilter : undefined,
                maxScans,
                signal: options?.abortSignal,
              },
            );
            return {
              success: true,
              root: `/data/${res.root}`,
              atlasPath: `/data/${res.atlasPath}`,
              ...(res.lutPath ? { lutPath: `/data/${res.lutPath}` } : {}),
              scannedSubjects: res.scannedSubjects,
              succeededSubjects: res.succeededSubjects,
              failedSubjects: res.failedSubjects,
              scannedScans: res.scannedScans,
              succeededScans: res.succeededScans,
              failedScans: res.failedScans,
              truncated: res.truncated,
              groupSummary: res.groupSummary.slice(0, 64).map((g) => ({
                labelId: g.labelId,
                labelName: g.labelName,
                subjectCount: g.subjectCount,
                scanCount: g.scanCount,
                meanVolumeMm3: Number(g.meanVolumeMm3.toFixed(3)),
                sdVolumeMm3: Number(g.sdVolumeMm3.toFixed(3)),
                minVolumeMm3: Number(g.minVolumeMm3.toFixed(3)),
                maxVolumeMm3: Number(g.maxVolumeMm3.toFixed(3)),
                meanIntensity: Number.isFinite(g.meanIntensity) ? Number(g.meanIntensity.toFixed(4)) : null,
                outlierSubjects: g.outlierSubjects,
              })),
              groupSummaryTruncated: res.groupSummary.length > 64,
              warnings: res.warnings.slice(0, 20),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_cohort_eeg_bandpower",
      tool: {
        metadata: { title: "Zero-VM BIDS Cohort EEG Bandpower" },
        description:
          "Run Zero-VM multi-subject BIDS EEG Welch PSD canonical bandpower (Delta/Theta/Alpha/Beta/Gamma) and Peak Alpha Frequency across `.edf`, `.bdf`, or `.vhdr` recordings under `/data`, returning equal-weight per-subject group statistics and leave-one-out |z|>2.5 outlier flags.",
        inputSchema: makeAiJsonSchema<{
          root?: string;
          suffixFilter?: string;
          channels?: string[];
          startSec?: number;
          durationSec?: number;
          maxScans?: number;
        }>({
          type: "object",
          properties: {
            root: {
              type: "string",
              description: "Cohort directory relative to `/data` (default: workspace root).",
            },
            suffixFilter: {
              type: "string",
              description: "Optional filename/BIDS suffix filter (e.g. `eeg` or `rest`).",
            },
            channels: {
              type: "array",
              items: { type: "string" },
              description: "Optional list of EEG channel labels to analyze (defaults to first 16 EEG-eligible channels).",
            },
            startSec: {
              type: "number",
              minimum: 0,
              description: "Window start offset in seconds (default: 0).",
            },
            durationSec: {
              type: "number",
              minimum: 1,
              maximum: 60,
              description: "Window duration in seconds (default: 10, clamped to [1, 60]).",
            },
            maxScans: {
              type: "number",
              minimum: 1,
              maximum: 200,
              description: "Optional maximum number of EEG recordings to analyze (default: 50, max: 200).",
            },
          },
        }),
        execute: async (args, options) => {
          try {
            const root = sanitizeWorkspaceRelPath(args?.root, { allowRoot: true });
            if (root === null) {
              return { success: false, error: "Invalid cohort root path under /data." };
            }
            const bridge = resolveBridge();
            const maxScans =
              typeof args?.maxScans === "number" && Number.isFinite(args.maxScans)
                ? Math.max(1, Math.min(200, Math.trunc(args.maxScans)))
                : 50;
            const channels = Array.isArray(args?.channels)
              ? (args.channels as unknown[]).filter((c): c is string => typeof c === "string" && c.trim().length > 0)
              : undefined;
            const { runBatchEegBandpower } = await import("./cohort-eeg-spectral.ts");
            const res = await runBatchEegBandpower(
              {
                listDir: (dir) => bridge.list(dir),
                fs: bridge,
              },
              {
                root,
                suffixFilter: typeof args?.suffixFilter === "string" ? args.suffixFilter : undefined,
                channels: channels && channels.length > 0 ? channels : undefined,
                startSec: typeof args?.startSec === "number" ? args.startSec : undefined,
                durationSec: typeof args?.durationSec === "number" ? args.durationSec : undefined,
                maxScans,
                signal: options?.abortSignal,
              },
            );
            return {
              success: true,
              root: `/data/${res.root}`,
              windowStartSec: res.windowStartSec,
              windowDurationSec: res.windowDurationSec,
              scannedRecordings: res.scannedRecordings,
              succeededRecordings: res.succeededRecordings,
              failedRecordings: res.failedRecordings,
              truncated: res.truncated,
              groupSummary: res.groupSummary.map((g) => ({
                band: g.band,
                loHz: g.loHz,
                hiHz: g.hiHz,
                subjectCount: g.subjectCount,
                scanCount: g.scanCount,
                verifiedPowerSubjectCount: g.verifiedPowerSubjectCount,
                verifiedPowerScanCount: g.verifiedPowerScanCount,
                meanRelPct: Number(g.meanRelPct.toFixed(2)),
                sdRelPct: Number.isFinite(g.sdRelPct) ? Number(g.sdRelPct.toFixed(2)) : null,
                minRelPct: Number(g.minRelPct.toFixed(2)),
                maxRelPct: Number(g.maxRelPct.toFixed(2)),
                meanPowerUv2: Number.isFinite(g.meanPowerUv2) ? Number(g.meanPowerUv2.toFixed(4)) : null,
                sdPowerUv2: Number.isFinite(g.sdPowerUv2) ? Number(g.sdPowerUv2.toFixed(4)) : null,
                outlierSubjects: g.outlierSubjects,
              })),
              peakAlphaSummary: {
                subjectCount: res.peakAlphaSummary.subjectCount,
                scanCount: res.peakAlphaSummary.scanCount,
                meanHz: Number.isFinite(res.peakAlphaSummary.meanHz)
                  ? Number(res.peakAlphaSummary.meanHz.toFixed(3))
                  : null,
                sdHz: Number.isFinite(res.peakAlphaSummary.sdHz)
                  ? Number(res.peakAlphaSummary.sdHz.toFixed(3))
                  : null,
                minHz: Number.isFinite(res.peakAlphaSummary.minHz)
                  ? Number(res.peakAlphaSummary.minHz.toFixed(3))
                  : null,
                maxHz: Number.isFinite(res.peakAlphaSummary.maxHz)
                  ? Number(res.peakAlphaSummary.maxHz.toFixed(3))
                  : null,
                outlierSubjects: res.peakAlphaSummary.outlierSubjects,
              },
              warnings: res.warnings.slice(0, 20),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
  ];
}
