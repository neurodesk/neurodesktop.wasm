/**
 * Zero-VM browser BIDS Cohort & ROI Summary engine (Wave K1).
 *
 * Joins:
 *  - discovered NIfTI scans under `/data/<root>` (excluding symlinks & hidden internal dirs),
 *  - `<root>/participants.tsv` demographics by exact `participant_id`,
 *  - committed `<root>/qc_ratings.tsv` (NEVER localStorage drafts) by canonical scan path,
 *    reusing QC Gallery's spreadsheet-v1 decoding and staleness/fingerprint semantics.
 *
 * Applies configured QC exclusions BEFORE reading voxel payloads, enforces strict geometry
 * equality (`checkOverlayGeometry`) for paired masks (never silently resampling), computes
 * population SD (`ddof=0`) and numpy-linear median/IQR, and exports spreadsheet-safe TSV
 * where numeric columns stay raw finite numbers (or `n/a`) and text columns are bijectively
 * escaped with `tsv_format = spreadsheet-v1`.
 */

import type { MotionSidecarCandidate } from "./motion-core.ts";
import type { ParsedNiftiHeader } from "./nifti-slices.ts";
import { runEegCohort, summarizeBidsEventsTsv } from "./cohort-eeg.ts";
import {
  headerVoxelVolumeMm3,
  numpyLinearQuantile,
  pairMaskForScan,
  parseCommittedQcTsv,
  parseLabelLut,
  parseParticipantsTsv,
  serializeCohortSummaryTsv,
} from "./cohort-parsers.ts";
import {
  extractBidsStem,
  extractSession,
  extractSubject,
  isCapError,
  isMaskOrSegPath,
  isNiftiPath,
  LABEL_INT_TOLERANCE,
  MAX_ALL_LABELS_PER_SCAN,
  MAX_COHORT_4D_FILE_BYTES,
  MAX_COHORT_DWI_SIDECAR_BYTES,
  MAX_COHORT_EEG_SIDECAR_BYTES,
  MAX_COHORT_FILE_BYTES,
  MAX_COHORT_MOTION_SIDECAR_BYTES,
  MAX_COHORT_SCAN_FILES,
  MAX_COHORT_TOTAL_ROWS,
  MAX_QUANTILE_VOXELS,
  normalizeRel,
  yieldTick,
  type CohortFsEntry,
  type CohortFsLike,
  type CohortFsStat,
  type CohortMaskMode,
  type CohortOptions,
  type CohortQcStatus,
  type CohortRow,
  type CohortRuntimeDeps,
  type CohortSummaryResult,
  type ParsedQcRow,
} from "./cohort-types.ts";

export {
  headerVoxelVolumeMm3,
  LABEL_INT_TOLERANCE,
  MAX_ALL_LABELS_PER_SCAN,
  MAX_COHORT_4D_FILE_BYTES,
  MAX_COHORT_DWI_SIDECAR_BYTES,
  MAX_COHORT_EEG_SIDECAR_BYTES,
  MAX_COHORT_FILE_BYTES,
  MAX_COHORT_MOTION_SIDECAR_BYTES,
  MAX_COHORT_SCAN_FILES,
  MAX_COHORT_TOTAL_ROWS,
  MAX_QUANTILE_VOXELS,
  numpyLinearQuantile,
  parseCommittedQcTsv,
  parseLabelLut,
  parseParticipantsTsv,
  serializeCohortSummaryTsv,
  summarizeBidsEventsTsv,
  type CohortFsEntry,
  type CohortFsLike,
  type CohortFsStat,
  type CohortMaskMode,
  type CohortOptions,
  type CohortQcStatus,
  type CohortRow,
  type CohortRuntimeDeps,
  type CohortSummaryResult,
};

/**
 * Runs a zero-VM BIDS Cohort & ROI Summary scan over `/data/<root>`.
 */
export async function runCohortSummary(
  fs: CohortFsLike,
  deps: CohortRuntimeDeps,
  opts: CohortOptions,
): Promise<CohortSummaryResult> {
  const root = normalizeRel(opts.root);
  const maskMode: CohortMaskMode = opts.maskMode ?? "nonzero_voxels";
  const roiLabel = Number.isInteger(opts.roiLabel) && (opts.roiLabel ?? 0) > 0 ? opts.roiLabel! : 0;
  const excludeQcFail = opts.excludeQcFail ?? true;
  const excludeQcWarn = opts.excludeQcWarn ?? false;
  const excludeQcStale = opts.excludeQcStale ?? false;
  const excludeQcUnrated = opts.excludeQcUnrated ?? false;
  const suffixFilter = (opts.suffixFilter ?? "").trim().toLowerCase();
  const isCancelled = opts.isCancelled ?? (() => false);
  const warnings: string[] = [];

  if (opts.hasUnsavedQcDrafts) {
    warnings.push(
      "Unsaved QC Gallery draft ratings exist in this browser; only committed qc_ratings.tsv is used here. Export/Save qc_ratings.tsv in QC Gallery first to include recent ratings.",
    );
  }

  if (maskMode === "eeg_bids_qc") {
    return runEegCohort(fs, deps, {
      root,
      roiLabel,
      suffixFilter,
      excludeQcFail,
      excludeQcWarn,
      excludeQcStale,
      excludeQcUnrated,
      isCancelled,
      onProgress: opts.onProgress,
      warnings,
    });
  }

  // 1. Discover NIfTI files under root (bounded, no symlinks, no hidden internal dirs).
  const allNiftis: string[] = [];
  let truncated = false;
  const walk = async (dir: string): Promise<void> => {
    if (isCancelled() || truncated) return;
    let items: CohortFsEntry[];
    try {
      items = await fs.list(dir);
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (isCancelled()) return;
      if (item.symlink || item.name.startsWith(".")) continue;
      if (item.dir) {
        await walk(normalizeRel(item.path));
      } else if (isNiftiPath(item.name)) {
        if (allNiftis.length >= MAX_COHORT_SCAN_FILES) {
          truncated = true;
          return;
        }
        allNiftis.push(normalizeRel(item.path));
      }
    }
  };
  await walk(root);
  if (isCancelled()) {
    return {
      root,
      maskMode,
      roiLabel,
      rows: [],
      participantsColumns: [],
      includedCount: 0,
      excludedCount: 0,
      totalScans: 0,
      includedScans: 0,
      excludedScans: 0,
      truncated,
      cancelled: true,
      warnings,
    };
  }

  if (truncated) {
    warnings.push(`Scan capped at ${MAX_COHORT_SCAN_FILES} NIfTI files under /data/${root || "."}.`);
  }

  // 2. Load participants.tsv and committed qc_ratings.tsv if present under root.
  const joinRoot = (name: string) => (root ? `${root}/${name}` : name);
  let participantsColumns: string[] = [];
  let participantsById = new Map<string, Record<string, string>>();
  try {
    const pSt = await fs.stat(joinRoot("participants.tsv"));
    if (!pSt.dir && !pSt.symlink && pSt.size <= 8 * 1024 * 1024) {
      const pBytes = await fs.read(joinRoot("participants.tsv"));
      const parsed = parseParticipantsTsv(new TextDecoder().decode(pBytes));
      participantsColumns = parsed.columns;
      participantsById = parsed.byId;
      warnings.push(...parsed.warnings);
    }
  } catch {
    // Optional in non-BIDS folders
  }

  let qcByPath = new Map<string, ParsedQcRow>();
  try {
    const qSt = await fs.stat(joinRoot("qc_ratings.tsv"));
    if (!qSt.dir && !qSt.symlink && qSt.size <= 8 * 1024 * 1024) {
      const qBytes = await fs.read(joinRoot("qc_ratings.tsv"));
      const parsed = parseCommittedQcTsv(new TextDecoder().decode(qBytes), deps);
      qcByPath = parsed.byPath;
      warnings.push(...parsed.warnings);
    }
  } catch {
    // Optional when no QC ratings have been committed yet
  }

  const maskPaths = allNiftis.filter((p) => isMaskOrSegPath(p));
  const dsegPaths = maskPaths.filter((p) => deps.classifyOverlayRule(p) === "dseg");
  const scanPaths = allNiftis.filter((p) => {
    if (isMaskOrSegPath(p)) return false;
    if (suffixFilter) {
      const stem = extractBidsStem(p).toLowerCase();
      if (!stem.endsWith(`_${suffixFilter}`) && stem !== suffixFilter) return false;
    }
    return true;
  });

  const rows: CohortRow[] = [];
  let cancelled = isCancelled();
  let includedScans = 0;
  let excludedScans = 0;
  let rowCapWarned = false;
  const lutCache = new Map<string, Map<number, string> | null>();

  const loadLutForMask = async (maskPath: string): Promise<Map<number, string>> => {
    const stemNoExt = maskPath.replace(/\.nii(?:\.gz)?$/i, "");
    const candidates = [
      `${stemNoExt}.tsv`,
      `${stemNoExt}.lut`,
      `${stemNoExt}.txt`,
      joinRoot("dseg.tsv"),
    ];
    for (const cand of candidates) {
      if (lutCache.has(cand)) {
        const hit = lutCache.get(cand);
        if (hit) return hit;
        continue;
      }
      try {
        const lst = await fs.stat(cand);
        if (!lst.dir && !lst.symlink && lst.size <= 2 * 1024 * 1024) {
          const bytes = await fs.read(cand);
          const parsed = parseLabelLut(new TextDecoder().decode(bytes));
          if (parsed.size > 0) {
            lutCache.set(cand, parsed);
            return parsed;
          }
        }
      } catch {}
      lutCache.set(cand, null);
    }
    return new Map();
  };

  for (let idx = 0; idx < scanPaths.length; idx++) {
    if (isCancelled()) {
      cancelled = true;
      break;
    }
    if (rows.length >= MAX_COHORT_TOTAL_ROWS) {
      truncated = true;
      if (!rowCapWarned) {
        rowCapWarned = true;
        warnings.push(`Cohort output capped at ${MAX_COHORT_TOTAL_ROWS.toLocaleString()} rows.`);
      }
      break;
    }
    const scanPath = scanPaths[idx];
    opts.onProgress?.(idx, scanPaths.length, scanPath);

    const participantId = extractSubject(scanPath);
    const sessionId = extractSession(scanPath);
    const demo = participantId ? (participantsById.get(participantId) ?? {}) : {};

    // Look up committed QC by full /data-relative path or root-relative path.
    const rootRel = root && scanPath.startsWith(`${root}/`) ? scanPath.slice(root.length + 1) : scanPath;
    const qc = qcByPath.get(scanPath) ?? qcByPath.get(rootRel);
    const qcRating: CohortRow["qcRating"] = qc?.rating ?? "unrated";
    const qcNote = qc?.note ?? "";

    const makeRow = (patch: Partial<CohortRow>): CohortRow => ({
      participantId,
      sessionId,
      scanPath,
      maskPath: "",
      qcRating,
      qcStatus: qcRating,
      qcNote,
      included: false,
      excludedReason: "",
      voxelCount: 0,
      finiteCount: 0,
      volumeMm3: Number.NaN,
      mean: Number.NaN,
      std: Number.NaN,
      median: Number.NaN,
      q25: Number.NaN,
      q75: Number.NaN,
      iqr: Number.NaN,
      min: Number.NaN,
      max: Number.NaN,
      participants: demo,
      ...patch,
    });

    const pushExcluded = (patch: Partial<CohortRow>) => {
      excludedScans++;
      rows.push(makeRow(patch));
    };

    let st: CohortFsStat;
    try {
      st = await fs.stat(scanPath);
    } catch {
      pushExcluded({ excludedReason: "read_error" });
      continue;
    }
    if (st.symlink || st.dir) {
      pushExcluded({ excludedReason: "read_error" });
      continue;
    }

    // Preliminary staleness check (size/mtime, matching QC Gallery's 1000 ms tolerance) before loading image bytes.
    let qcStatus: CohortQcStatus = qcRating;
    if (qc && qcRating !== "unrated") {
      if (qc.ratedSize !== undefined && qc.ratedSize !== st.size) {
        qcStatus = "stale";
      } else if (
        qc.ratedFingerprint === undefined &&
        qc.ratedMtimeMs !== undefined &&
        Math.abs(qc.ratedMtimeMs - st.mtimeMs) > 1000
      ) {
        qcStatus = "stale";
      }
    }

    const usesPairedMask = maskMode === "paired_mask" || maskMode === "dseg_all_labels";

    // Resolve paired mask early so overlay-path staleness can also be checked BEFORE loading voxels!
    // In `dseg_all_labels` mode, rank ONLY `_dseg` candidates so a sibling `_mask` never shadows a valid `_dseg`.
    let pairedMask: string | undefined;
    let nonDsegFallbackMask: string | undefined;
    if (usesPairedMask) {
      const candidates = maskMode === "dseg_all_labels" ? dsegPaths : maskPaths;
      const pair = pairMaskForScan(scanPath, candidates);
      if (pair.status === "ambiguous") {
        warnings.push(`Ambiguous mask pairing for "${scanPath}": ${pair.candidates.join(", ")}`);
        pushExcluded({ qcStatus, excludedReason: "mask_ambiguous" });
        continue;
      }
      if (pair.status === "matched") {
        pairedMask = pair.path;
      } else if (maskMode === "dseg_all_labels") {
        const anyPair = pairMaskForScan(scanPath, maskPaths);
        if (anyPair.status === "matched") {
          nonDsegFallbackMask = anyPair.path;
        }
      }
    }

    // Match QC Gallery staleness rule (qc-gallery.ts _isStale) ONLY when cohort is actually
    // evaluating a paired overlay mask (`paired_mask` or `dseg_all_labels`):
    // - A fingerprinted rating compares BOTH overlay paths including empty values (so adding a paired
    //   mask to a previously overlay-free fingerprinted rating marks it stale before loading voxels).
    // - Any rating with a recorded overlay_path that differs from the current paired mask is also stale.
    // - In maskless modes (`nonzero_voxels`, `all_voxels`), no mask is used so a sibling QC overlay_path
    //   must NOT falsely mark an unchanged scan stale.
    if (usesPairedMask && qc && qcRating !== "unrated") {
      const curOvPath = pairedMask ?? "";
      const curOvRel = curOvPath && root && curOvPath.startsWith(`${root}/`)
        ? curOvPath.slice(root.length + 1)
        : curOvPath;
      const ratedOvPath = qc.ratedOverlayPath ?? "";
      const overlayMatches =
        ratedOvPath === curOvPath || (Boolean(curOvRel) && ratedOvPath === curOvRel);
      if (qc.ratedFingerprint) {
        if (!overlayMatches) qcStatus = "stale";
      } else if (ratedOvPath && curOvPath && !overlayMatches) {
        qcStatus = "stale";
      }
    }

    // Apply configured exclusions BEFORE loading voxel payloads!
    if (excludeQcFail && qcRating === "fail") {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_fail" });
      continue;
    }
    if (excludeQcWarn && qcRating === "warn") {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_warn" });
      continue;
    }
    if (excludeQcUnrated && qcRating === "unrated") {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_unrated" });
      continue;
    }
    if (excludeQcStale && qcStatus === "stale") {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_stale" });
      continue;
    }
    const fileLimit = maskMode === "fmri_dwi_4d_qc" ? MAX_COHORT_4D_FILE_BYTES : MAX_COHORT_FILE_BYTES;
    if (st.size > fileLimit) {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "file_too_large" });
      continue;
    }
    if (maskMode === "dseg_all_labels" && !pairedMask) {
      if (nonDsegFallbackMask) {
        pushExcluded({ qcStatus, maskPath: nonDsegFallbackMask, excludedReason: "not_dseg_mask" });
      } else {
        pushExcluded({ qcStatus, excludedReason: "mask_missing" });
      }
      continue;
    }
    if (usesPairedMask && !pairedMask) {
      pushExcluded({ qcStatus, excludedReason: "mask_missing" });
      continue;
    }

    // Load scan frame 0 bounded.
    let scanData: { header: ParsedNiftiHeader; headerBytes: Uint8Array; frameBytes: Uint8Array };
    try {
      scanData = await deps.readBoundedFrame0(fs, scanPath, st.size, isCancelled);
    } catch (err) {
      if (isCancelled() || (err instanceof Error && err.message === "Cancelled")) {
        cancelled = true;
        break;
      }
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "read_error" });
      continue;
    }

    // Verify content fingerprint staleness if QC recorded a fingerprint.
    if (qc?.ratedFingerprint && qcRating !== "unrated") {
      const fp = await deps.computeContentFingerprint(st.size, scanData.headerBytes, scanData.frameBytes);
      if (fp !== qc.ratedFingerprint) {
        qcStatus = "stale";
        if (excludeQcStale) {
          pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_stale" });
          continue;
        }
      }
    }

    // Load paired mask frame 0 and enforce strict geometry check (never resample).
    let maskData: { header: ParsedNiftiHeader; headerBytes: Uint8Array; frameBytes: Uint8Array } | undefined;
    let maskRule: "mask" | "dseg" | "probseg" = "mask";
    let maskSize = 0;
    if (pairedMask) {
      try {
        const mst = await fs.stat(pairedMask);
        if (mst.symlink || mst.dir || mst.size > MAX_COHORT_FILE_BYTES) {
          pushExcluded({ qcStatus, maskPath: pairedMask, excludedReason: "read_error" });
          continue;
        }
        maskSize = mst.size;
        maskData = await deps.readBoundedFrame0(fs, pairedMask, maskSize, isCancelled);
        maskRule = deps.classifyOverlayRule(pairedMask);
      } catch (err) {
        if (isCancelled() || (err instanceof Error && err.message === "Cancelled")) {
          cancelled = true;
          break;
        }
        pushExcluded({ qcStatus, maskPath: pairedMask, excludedReason: "read_error" });
        continue;
      }

      const geom = deps.checkOverlayGeometry(scanData.header, maskData.header);
      if (!geom.ok) {
        pushExcluded({ qcStatus, maskPath: pairedMask, excludedReason: "geometry_mismatch" });
        continue;
      }

      // Check overlay fingerprint staleness if QC recorded one for this overlay.
      if (qc?.ratedOverlayPath && qc.ratedOverlayFingerprint) {
        const maskRel = root && pairedMask.startsWith(`${root}/`) ? pairedMask.slice(root.length + 1) : pairedMask;
        if (qc.ratedOverlayPath === pairedMask || qc.ratedOverlayPath === maskRel) {
          const ovFp = await deps.computeContentFingerprint(maskSize, maskData.headerBytes, maskData.frameBytes);
          if (ovFp !== qc.ratedOverlayFingerprint) {
            qcStatus = "stale";
            if (excludeQcStale) {
              pushExcluded({ qcStatus, maskPath: pairedMask, excludedReason: "qc_stale" });
              continue;
            }
          }
        }
      }
    }

    // Aggregate voxels across frame 0.
    const hdr = scanData.header;
    const totalVox = hdr.nx * hdr.ny * hdr.nz;
    const scanDv = new DataView(
      scanData.frameBytes.buffer,
      scanData.frameBytes.byteOffset,
      scanData.frameBytes.byteLength,
    );
    const maskDv = maskData
      ? new DataView(maskData.frameBytes.buffer, maskData.frameBytes.byteOffset, maskData.frameBytes.byteLength)
      : undefined;
    const voxVol = headerVoxelVolumeMm3(hdr);

    if (maskMode === "fmri_dwi_4d_qc") {
      if (hdr.nt < 3) {
        pushExcluded({
          qcStatus,
          scanKind: "3d",
          frames4d: hdr.nt,
          excludedReason: "not_4d_scan",
        });
        await yieldTick();
        continue;
      }

      // Detect DWI by `_dwi` suffix OR presence of sibling `.bval` sidecar.
      const isDwiSuffix = /_dwi\.nii(?:\.gz)?$/i.test(scanPath);
      const sidecarPaths = deps.deriveDwiSidecarPaths?.(scanPath);
      let bvalText: string | undefined;
      let bvalBytes: number | undefined;
      let bvecText: string | undefined;
      let bvecBytes: number | undefined;
      let bvalOversized = false;

      if (sidecarPaths) {
        try {
          const bvSt = await fs.stat(sidecarPaths.bvalPath);
          if (!bvSt.dir && !bvSt.symlink) {
            bvalBytes = bvSt.size;
            if (bvSt.size <= MAX_COHORT_DWI_SIDECAR_BYTES) {
              const rawBv = await fs.read(sidecarPaths.bvalPath);
              bvalText = new TextDecoder("utf-8").decode(rawBv);
            } else {
              bvalOversized = true;
            }
          }
        } catch {}
      }

      if (isDwiSuffix || bvalText !== undefined || bvalOversized) {
        // Validate full 4D DWI payload integrity (uncompressed length & gzip stream) before including.
        if (deps.streamNiftiFrames) {
          try {
            const verifyRes = await deps.streamNiftiFrames(
              fs,
              scanPath,
              st.size,
              { validateOnly: true, isCancelled },
              () => {},
            );
            if (isCancelled()) {
              cancelled = true;
              break;
            }
            if (verifyRes.framesRead !== hdr.nt) {
              warnings.push(`4D DWI truncated "${scanPath}": expected ${hdr.nt} frames, read ${verifyRes.framesRead}.`);
              pushExcluded({
                qcStatus,
                scanKind: "dwi",
                frames4d: hdr.nt,
                excludedReason: "read_error",
              });
              await yieldTick();
              continue;
            }
          } catch (err) {
            if (isCancelled() || (err instanceof Error && err.message === "Cancelled")) {
              cancelled = true;
              break;
            }
            const msg = err instanceof Error ? err.message : String(err);
            warnings.push(`4D DWI payload verification failed for "${scanPath}": ${msg}`);
            pushExcluded({
              qcStatus,
              scanKind: "dwi",
              frames4d: hdr.nt,
              excludedReason: isCapError(err, msg) ? "file_too_large" : "read_error",
            });
            await yieldTick();
            continue;
          }
        }

        if (sidecarPaths && bvalText !== undefined) {
          try {
            const bvcSt = await fs.stat(sidecarPaths.bvecPath);
            if (!bvcSt.dir && !bvcSt.symlink) {
              bvecBytes = bvcSt.size;
              if (bvcSt.size <= MAX_COHORT_DWI_SIDECAR_BYTES) {
                const rawBvc = await fs.read(sidecarPaths.bvecPath);
                bvecText = new TextDecoder("utf-8").decode(rawBvc);
              } else {
                bvecText = "";
              }
            }
          } catch {}
        }

        let dwiShells = "";
        let dwiB0Count: number | undefined;
        let dwiOk = false;
        let dwiWarnings = "";
        if (bvalOversized) {
          dwiWarnings = `.bval exceeds ${MAX_COHORT_DWI_SIDECAR_BYTES} byte cap`;
        } else if (bvalText === undefined) {
          dwiWarnings = "Missing sibling .bval sidecar (BIDS inheritance not checked)";
        } else if (deps.inspectDwiSidecars) {
          const dwi = deps.inspectDwiSidecars({
            bvalText,
            bvecText,
            bvalBytes,
            bvecBytes,
            niftiFrames: hdr.nt,
          });
          dwiOk = dwi.ok;
          dwiB0Count = dwi.b0Count;
          dwiShells = dwi.shells.map((s) => (s.isB0 ? `b=0(${s.count})` : `b=${s.nominalB}(${s.count})`)).join("; ");
          dwiWarnings = [...dwi.errors, ...dwi.warnings].join("; ");
        } else {
          dwiWarnings = "DWI inspector unavailable";
        }

        includedScans++;
        rows.push(makeRow({
          qcStatus,
          included: true,
          excludedReason: "",
          voxelCount: totalVox,
          finiteCount: totalVox,
          volumeMm3: totalVox * voxVol,
          scanKind: "dwi",
          frames4d: hdr.nt,
          dwiShells,
          dwiB0Count,
          dwiOk,
          dwiWarnings,
        }));
        await yieldTick();
        continue;
      }

      // 4D BOLD / non-DWI scan: stream two passes for global tSNR + DVARS without loading 4D into RAM.
      if (!deps.streamNiftiFrames || !deps.computeFmriQcFromFrameStream) {
        pushExcluded({ qcStatus, frames4d: hdr.nt, excludedReason: "read_error" });
        await yieldTick();
        continue;
      }

      const initialSize = st.size;
      const initialMtime = st.mtimeMs;
      let passNum = 0;
      let mutatedMidRun = false;
      try {
        const qc4d = await deps.computeFmriQcFromFrameStream({
          volumeId: scanPath,
          nVox3D: totalVox,
          frames: hdr.nt,
          shouldCancel: isCancelled,
          streamPass: async (onFrame) => {
            passNum++;
            if (passNum > 1) {
              const curSt = await fs.stat(scanPath);
              if (curSt.size !== initialSize || curSt.mtimeMs !== initialMtime) {
                mutatedMidRun = true;
                throw new Error("File changed between streaming passes");
              }
            }
            const res = await deps.streamNiftiFrames!(
              fs,
              scanPath,
              initialSize,
              { isCancelled },
              (frameIdx, scaled) => onFrame(frameIdx, scaled),
            );
            return res.framesRead;
          },
        });
        if (qc4d.cancelled || isCancelled()) {
          cancelled = true;
          break;
        }
        if (qc4d.error) {
          warnings.push(`4D QC skipped "${scanPath}": ${qc4d.error}`);
          pushExcluded({
            qcStatus,
            scanKind: /_bold\.nii(?:\.gz)?$/i.test(scanPath) ? "bold" : "other_4d",
            frames4d: hdr.nt,
            excludedReason: /\bexceed(?:s|ing)?\b/i.test(qc4d.error) ? "file_too_large" : "fmri_qc_error",
          });
          await yieldTick();
          continue;
        }
        // Wave N2: optional paired 6-DOF motion sidecar (.par or *_desc-confounds_timeseries.tsv) for Power FD.
        let meanFdMm: number | undefined;
        let maxFdMm: number | undefined;
        let fdOver05Pct: number | undefined;
        let fdSpikeCount: number | undefined;
        let motionWarnings = "";
        if (deps.deriveMotionSidecarCandidates && deps.inspectMotionSidecarText) {
          const candidates = deps.deriveMotionSidecarCandidates(scanPath);
          const matched: { cand: MotionSidecarCandidate; size: number }[] = [];
          for (const cand of candidates) {
            try {
              const mst = await fs.stat(cand.path);
              if (!mst.dir && !mst.symlink) {
                matched.push({ cand, size: mst.size });
              }
            } catch {}
          }
          if (matched.length > 0) {
            const win = matched[0];
            if (win.size > MAX_COHORT_MOTION_SIDECAR_BYTES) {
              motionWarnings = `Motion sidecar "${win.cand.path}" exceeds ${MAX_COHORT_MOTION_SIDECAR_BYTES} byte cap`;
            } else {
              try {
                const mBytes = await fs.read(win.cand.path);
                const fdRes = deps.inspectMotionSidecarText(new TextDecoder("utf-8").decode(mBytes), {
                  path: win.cand.path,
                  format: win.cand.format,
                  byteLength: mBytes.byteLength,
                  niftiFrames: qc4d.frames,
                });
                const mWarns = [...fdRes.errors, ...fdRes.warnings];
                if (matched.length > 1) {
                  mWarns.push(`multiple motion sidecars matched; used ${win.cand.path}`);
                }
                motionWarnings = mWarns.join("; ");
                if (fdRes.ok) {
                  meanFdMm = fdRes.meanFdMm;
                  maxFdMm = fdRes.maxFdMm;
                  fdOver05Pct = fdRes.fdOver05Pct;
                  fdSpikeCount = fdRes.fdOver05Count;
                }
              } catch (mErr) {
                motionWarnings = `Motion read error: ${mErr instanceof Error ? mErr.message : String(mErr)}`;
              }
            }
          }
        }
        includedScans++;
        rows.push(makeRow({
          qcStatus,
          included: true,
          excludedReason: "",
          voxelCount: qc4d.foregroundVoxels,
          finiteCount: qc4d.validTsnrVoxels,
          volumeMm3: qc4d.foregroundVoxels * voxVol,
          scanKind: /_bold\.nii(?:\.gz)?$/i.test(scanPath) ? "bold" : "other_4d",
          frames4d: qc4d.frames,
          meanTsnr: qc4d.meanTsnr,
          medianTsnr: qc4d.medianTsnr,
          dvarsMedian: qc4d.dvarsMedian,
          dvarsIqr: qc4d.dvarsIqr,
          dvarsSpikeCount: qc4d.spikeFrames.length,
          dvarsSpikeFrames: qc4d.spikeFrames.join(","),
          meanFdMm,
          maxFdMm,
          fdOver05Pct,
          fdSpikeCount,
          motionWarnings,
        }));
      } catch (err) {
        if (isCancelled() || (err instanceof Error && err.message === "Cancelled")) {
          cancelled = true;
          break;
        }
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`4D QC failed for "${scanPath}": ${msg}`);
        pushExcluded({
          qcStatus,
          scanKind: /_bold\.nii(?:\.gz)?$/i.test(scanPath) ? "bold" : "other_4d",
          frames4d: hdr.nt,
          excludedReason: mutatedMidRun
            ? "file_changed_during_qc"
            : isCapError(err, msg)
              ? "file_too_large"
              : "read_error",
        });
      }
      await yieldTick();
      continue;
    }

    if (maskMode === "dseg_all_labels" && maskData && maskDv && pairedMask) {
      const lut = await loadLutForMask(pairedMask);
      interface LabelAcc {
        voxelCount: number;
        finiteCount: number;
        mean: number;
        m2: number;
        min: number;
        max: number;
        finiteVals: number[];
      }
      const byLabel = new Map<number, LabelAcc>();
      let totalFiniteStored = 0;
      let quantileCapped = false;
      let labelCapHit = false;
      let nonIntCount = 0;

      for (let v = 0; v < totalVox; v++) {
        const mRaw = deps.readVoxel(
          maskDv,
          v * maskData.header.bytesPerVoxel,
          maskData.header.datatype,
          maskData.header.littleEndian,
        );
        const mVal = Number.isFinite(mRaw) ? mRaw * maskData.header.slope + maskData.header.inter : Number.NaN;
        if (!Number.isFinite(mVal) || mVal <= 0) continue;
        const rounded = Math.round(mVal);
        if (rounded <= 0 || Math.abs(mVal - rounded) > LABEL_INT_TOLERANCE) {
          nonIntCount++;
          continue;
        }
        let acc = byLabel.get(rounded);
        if (!acc) {
          if (byLabel.size >= MAX_ALL_LABELS_PER_SCAN) {
            labelCapHit = true;
            continue;
          }
          acc = {
            voxelCount: 0,
            finiteCount: 0,
            mean: 0,
            m2: 0,
            min: Number.POSITIVE_INFINITY,
            max: Number.NEGATIVE_INFINITY,
            finiteVals: [],
          };
          byLabel.set(rounded, acc);
        }
        acc.voxelCount++;
        const sRaw = deps.readVoxel(scanDv, v * hdr.bytesPerVoxel, hdr.datatype, hdr.littleEndian);
        const sVal = Number.isFinite(sRaw) ? sRaw * hdr.slope + hdr.inter : Number.NaN;
        if (!Number.isFinite(sVal)) continue;
        acc.finiteCount++;
        const delta = sVal - acc.mean;
        acc.mean += delta / acc.finiteCount;
        acc.m2 += delta * (sVal - acc.mean);
        if (sVal < acc.min) acc.min = sVal;
        if (sVal > acc.max) acc.max = sVal;
        if (totalFiniteStored < MAX_QUANTILE_VOXELS) {
          acc.finiteVals.push(sVal);
          totalFiniteStored++;
        } else {
          quantileCapped = true;
        }
      }

      if (nonIntCount > 0) {
        warnings.push(`Ignored ${nonIntCount.toLocaleString()} non-integer voxel(s) in _dseg mask "${pairedMask}".`);
      }
      if (labelCapHit) {
        warnings.push(`Label count for "${scanPath}" capped at first ${MAX_ALL_LABELS_PER_SCAN} distinct positive labels.`);
      }
      if (quantileCapped) {
        warnings.push(`Quantiles for "${scanPath}" capped at ${MAX_QUANTILE_VOXELS.toLocaleString()} shared finite voxels across labels.`);
      }

      const validLabels = [...byLabel.entries()]
        .filter(([, acc]) => acc.voxelCount > 0 && acc.finiteCount > 0)
        .sort((a, b) => a[0] - b[0]);

      if (validLabels.length === 0) {
        pushExcluded({
          qcStatus,
          maskPath: pairedMask,
          excludedReason: "empty_roi",
        });
        await yieldTick();
        continue;
      }

      includedScans++;
      for (const [labelId, acc] of validLabels) {
        if (rows.length >= MAX_COHORT_TOTAL_ROWS) {
          truncated = true;
          if (!rowCapWarned) {
            rowCapWarned = true;
            warnings.push(`Cohort output capped at ${MAX_COHORT_TOTAL_ROWS.toLocaleString()} rows.`);
          }
          break;
        }
        const sorted = new Float64Array(acc.finiteVals);
        sorted.sort();
        const q25 = sorted.length > 0 ? numpyLinearQuantile(sorted, 0.25) : Number.NaN;
        const median = sorted.length > 0 ? numpyLinearQuantile(sorted, 0.5) : Number.NaN;
        const q75 = sorted.length > 0 ? numpyLinearQuantile(sorted, 0.75) : Number.NaN;
        rows.push(makeRow({
          qcStatus,
          maskPath: pairedMask,
          roiLabel: labelId,
          roiName: lut.get(labelId) ?? "",
          included: true,
          excludedReason: "",
          voxelCount: acc.voxelCount,
          finiteCount: acc.finiteCount,
          volumeMm3: acc.voxelCount * voxVol,
          mean: acc.mean,
          std: Math.sqrt(acc.m2 / acc.finiteCount),
          median,
          q25,
          q75,
          iqr: q75 - q25,
          min: acc.min,
          max: acc.max,
        }));
      }

      await yieldTick();
      continue;
    }

    let voxelCount = 0;
    let finiteCount = 0;
    let mean = 0;
    let m2 = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    const finiteVals: number[] = [];
    let quantileCapped = false;

    for (let v = 0; v < totalVox; v++) {
      if (maskData && maskDv) {
        const mRaw = deps.readVoxel(
          maskDv,
          v * maskData.header.bytesPerVoxel,
          maskData.header.datatype,
          maskData.header.littleEndian,
        );
        const mVal = Number.isFinite(mRaw) ? mRaw * maskData.header.slope + maskData.header.inter : Number.NaN;
        if (!Number.isFinite(mVal)) continue;
        if (maskRule === "probseg") {
          if (mVal < 0.5) continue;
        } else if (maskRule === "dseg") {
          const rounded = Math.round(mVal);
          if (roiLabel > 0 ? rounded !== roiLabel : rounded <= 0) continue;
        } else {
          if (mVal <= 0) continue;
        }
      }

      const sRaw = deps.readVoxel(scanDv, v * hdr.bytesPerVoxel, hdr.datatype, hdr.littleEndian);
      const sVal = Number.isFinite(sRaw) ? sRaw * hdr.slope + hdr.inter : Number.NaN;
      if (!maskData && maskMode === "nonzero_voxels") {
        if (!Number.isFinite(sVal) || sVal === 0) continue;
      }

      voxelCount++;
      if (!Number.isFinite(sVal)) continue;
      finiteCount++;
      const delta = sVal - mean;
      mean += delta / finiteCount;
      m2 += delta * (sVal - mean);
      if (sVal < min) min = sVal;
      if (sVal > max) max = sVal;
      if (finiteVals.length < MAX_QUANTILE_VOXELS) {
        finiteVals.push(sVal);
      } else {
        quantileCapped = true;
      }
    }

    if (voxelCount === 0 || finiteCount === 0) {
      pushExcluded({
        qcStatus,
        maskPath: pairedMask ?? "",
        voxelCount,
        finiteCount,
        excludedReason: "empty_roi",
      });
      await yieldTick();
      continue;
    }

    if (quantileCapped) {
      warnings.push(`Quantiles for "${scanPath}" capped at first ${MAX_QUANTILE_VOXELS.toLocaleString()} finite voxels.`);
    }

    const sorted = new Float64Array(finiteVals);
    sorted.sort();
    const q25 = numpyLinearQuantile(sorted, 0.25);
    const median = numpyLinearQuantile(sorted, 0.5);
    const q75 = numpyLinearQuantile(sorted, 0.75);

    let singleRoiName: string | undefined;
    if (pairedMask && maskRule === "dseg" && roiLabel > 0) {
      const lut = await loadLutForMask(pairedMask);
      singleRoiName = lut.get(roiLabel) ?? "";
    }

    includedScans++;
    rows.push(makeRow({
      qcStatus,
      maskPath: pairedMask ?? "",
      ...(roiLabel > 0 ? { roiLabel, roiName: singleRoiName ?? "" } : {}),
      included: true,
      excludedReason: "",
      voxelCount,
      finiteCount,
      volumeMm3: voxelCount * voxVol,
      mean,
      std: Math.sqrt(m2 / finiteCount),
      median,
      q25,
      q75,
      iqr: q75 - q25,
      min,
      max,
    }));

    await yieldTick();
  }

  if (isCancelled()) cancelled = true;
  opts.onProgress?.(scanPaths.length, scanPaths.length, "");

  const includedCount = rows.filter((r) => r.included).length;
  return {
    root,
    maskMode,
    roiLabel,
    rows,
    participantsColumns,
    includedCount,
    excludedCount: rows.length - includedCount,
    totalScans: scanPaths.length,
    includedScans,
    excludedScans,
    truncated,
    cancelled,
    warnings,
  };
}
