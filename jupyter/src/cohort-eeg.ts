/**
 * Bounded BIDS EEG Cohort QC engine (header-only probes + *_channels.tsv / *_events.tsv sidecars).
 */

import type { EegHeaderSummary } from "./eeg-parsers.ts";
import { parseCommittedQcTsv, parseParticipantsTsv } from "./cohort-parsers.ts";
import {
  extractSession,
  extractSubject,
  isCapError,
  MAX_COHORT_EEG_SIDECAR_BYTES,
  MAX_COHORT_SCAN_FILES,
  normalizeRel,
  yieldTick,
  type CohortFsEntry,
  type CohortFsLike,
  type CohortFsStat,
  type CohortQcStatus,
  type CohortRow,
  type CohortRuntimeDeps,
  type CohortSummaryResult,
  type ParsedQcRow,
} from "./cohort-types.ts";

export function isBidsEegRecordingPath(path: string): boolean {
  return /_(?:i?eeg)\.(?:edf|bdf|vhdr)$/i.test(path);
}

export function extractEegStem(path: string): string {
  const leaf = path.slice(path.lastIndexOf("/") + 1);
  return leaf.replace(/\.(?:edf|bdf|vhdr)$/i, "");
}

function summarizeBidsChannelsTsv(
  text: string,
  headerLabels: readonly string[],
  auxiliaryLabels: readonly string[] = [],
): { badCount: number; warnings: string[] } {
  const warnings: string[] = [];
  const cleaned = text.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    warnings.push("*_channels.tsv has no channel rows");
    return { badCount: 0, warnings };
  }
  const cols = lines[0].split("\t").map((c) => c.trim().toLowerCase());
  const nameIdx = cols.indexOf("name");
  const statusIdx = cols.indexOf("status");
  if (nameIdx < 0) {
    warnings.push("*_channels.tsv missing required 'name' column");
    return { badCount: 0, warnings };
  }
  const sidecarNames = new Set<string>();
  let badCount = 0;
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split("\t");
    const name = (parts[nameIdx] ?? "").trim();
    if (!name) continue;
    sidecarNames.add(name);
    if (statusIdx >= 0 && (parts[statusIdx] ?? "").trim().toLowerCase() === "bad") {
      badCount++;
    }
  }
  const headerSet = new Set(headerLabels);
  const allowedSidecarSet = new Set([...headerLabels, ...auxiliaryLabels]);
  let missingInSidecar = 0;
  for (const h of headerSet) {
    if (!sidecarNames.has(h)) missingInSidecar++;
  }
  let extraInSidecar = 0;
  for (const s of sidecarNames) {
    if (!allowedSidecarSet.has(s)) extraInSidecar++;
  }
  if (missingInSidecar > 0) warnings.push(`${missingInSidecar} header ch missing from *_channels.tsv`);
  if (extraInSidecar > 0) warnings.push(`${extraInSidecar} extra ch in *_channels.tsv`);
  return { badCount, warnings };
}

export function summarizeBidsEventsTsv(
  text: string,
  totalSpanSec: number,
  discontinuous = false,
): {
  eventCount: number;
  trialTypes: string;
  trialTypeList: string[];
  badSegments: number;
  badSegmentSec: number;
  warnings: string[];
} {
  const warnings: string[] = [];
  const cleaned = text.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return { eventCount: 0, trialTypes: "", trialTypeList: [], badSegments: 0, badSegmentSec: 0, warnings };
  }
  const cols = lines[0].split("\t").map((c) => c.trim().toLowerCase());
  const onsetIdx = cols.indexOf("onset");
  if (onsetIdx < 0) {
    warnings.push("*_events.tsv missing required 'onset' column");
    return { eventCount: 0, trialTypes: "", trialTypeList: [], badSegments: 0, badSegmentSec: 0, warnings };
  }
  const durIdx = cols.indexOf("duration");
  const labelIdx =
    cols.indexOf("trial_type") >= 0
      ? cols.indexOf("trial_type")
      : cols.indexOf("value") >= 0
        ? cols.indexOf("value")
        : cols.indexOf("event_type") >= 0
          ? cols.indexOf("event_type")
          : cols.indexOf("description");

  let eventCount = 0;
  let naOnsets = 0;
  let outOfRange = 0;
  const types = new Set<string>();
  const badRaw: { s: number; e: number }[] = [];
  const hasSpan = Number.isFinite(totalSpanSec) && totalSpanSec > 0;
  const maxOnsetAllowed = hasSpan ? totalSpanSec + 1e-3 : Number.POSITIVE_INFINITY;

  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split("\t");
    const rawOnset = (parts[onsetIdx] ?? "").trim();
    if (!rawOnset || rawOnset.toLowerCase() === "n/a") {
      naOnsets++;
      continue;
    }
    const onset = Number(rawOnset);
    if (!Number.isFinite(onset)) {
      naOnsets++;
      continue;
    }
    eventCount++;
    if (onset < -1e-3 || onset > maxOnsetAllowed) {
      outOfRange++;
    }
    const lbl = labelIdx >= 0 ? (parts[labelIdx] ?? "").trim() : "";
    const isBad = Boolean(lbl && /^bad/i.test(lbl));
    if (isBad) {
      const rawDur = durIdx >= 0 ? (parts[durIdx] ?? "").trim() : "";
      const dur = rawDur && rawDur.toLowerCase() !== "n/a" ? Number(rawDur) : 0;
      if (Number.isFinite(dur) && dur > 0) {
        const s = Math.max(0, onset);
        const e = hasSpan ? Math.min(totalSpanSec, onset + dur) : onset + dur;
        if (e > s) badRaw.push({ s, e });
      }
    } else if (lbl && lbl.toLowerCase() !== "n/a") {
      types.add(lbl);
    }
  }

  // Merge overlapping/adjacent BAD_* intervals into their exact union duration.
  badRaw.sort((a, b) => a.s - b.s || a.e - b.e);
  const badMerged: { s: number; e: number }[] = [];
  for (const iv of badRaw) {
    const prev = badMerged[badMerged.length - 1];
    if (prev && iv.s <= prev.e + 1e-4) {
      if (iv.e > prev.e) prev.e = iv.e;
    } else {
      badMerged.push({ ...iv });
    }
  }
  let badSegmentSec = 0;
  for (const iv of badMerged) badSegmentSec += iv.e - iv.s;

  if (discontinuous && badMerged.length > 0) {
    warnings.push("BAD_* union seconds are computed in recording span time (EDF+D gaps not subtracted)");
  }
  if (naOnsets > 0) warnings.push(`${naOnsets} n/a event onset(s)`);
  if (outOfRange > 0) warnings.push(`${outOfRange} event(s) outside recording span`);
  const sortedTypes = [...types].sort();
  const trialTypes =
    sortedTypes.length <= 12
      ? sortedTypes.join(", ")
      : `${sortedTypes.slice(0, 12).join(", ")} (+${sortedTypes.length - 12})`;
  return {
    eventCount,
    trialTypes,
    trialTypeList: sortedTypes,
    badSegments: badMerged.length,
    badSegmentSec,
    warnings,
  };
}

export async function runEegCohort(
  fs: CohortFsLike,
  deps: CohortRuntimeDeps,
  opts: {
    root: string;
    roiLabel: number;
    suffixFilter: string;
    excludeQcFail: boolean;
    excludeQcWarn: boolean;
    excludeQcStale: boolean;
    excludeQcUnrated: boolean;
    isCancelled: () => boolean;
    onProgress?: (done: number, total: number, currentPath: string) => void;
    warnings: string[];
  },
): Promise<CohortSummaryResult> {
  const {
    root,
    roiLabel,
    suffixFilter,
    excludeQcFail,
    excludeQcWarn,
    excludeQcStale,
    excludeQcUnrated,
    isCancelled,
    warnings,
  } = opts;
  const effSuffix = suffixFilter || "eeg";

  const eegFiles: string[] = [];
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
      } else if (isBidsEegRecordingPath(item.name)) {
        if (eegFiles.length >= MAX_COHORT_SCAN_FILES) {
          truncated = true;
          return;
        }
        eegFiles.push(normalizeRel(item.path));
      }
    }
  };
  await walk(root);
  if (isCancelled()) {
    return {
      root,
      maskMode: "eeg_bids_qc",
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
    warnings.push(`EEG scan capped at ${MAX_COHORT_SCAN_FILES} recordings under /data/${root || "."}.`);
  }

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
  } catch {}

  let qcByPath = new Map<string, ParsedQcRow>();
  try {
    const qSt = await fs.stat(joinRoot("qc_ratings.tsv"));
    if (!qSt.dir && !qSt.symlink && qSt.size <= 8 * 1024 * 1024) {
      const qBytes = await fs.read(joinRoot("qc_ratings.tsv"));
      const parsed = parseCommittedQcTsv(new TextDecoder().decode(qBytes), deps);
      qcByPath = parsed.byPath;
      warnings.push(...parsed.warnings);
    }
  } catch {}

  const scanPaths = eegFiles.filter((p) => {
    const stem = extractEegStem(p).toLowerCase();
    return stem.endsWith(`_${effSuffix}`) || stem === effSuffix;
  });

  const rows: CohortRow[] = [];
  let cancelled = isCancelled();
  let includedScans = 0;
  let excludedScans = 0;

  for (let idx = 0; idx < scanPaths.length; idx++) {
    if (isCancelled()) {
      cancelled = true;
      break;
    }
    const scanPath = scanPaths[idx];
    opts.onProgress?.(idx, scanPaths.length, scanPath);

    const participantId = extractSubject(scanPath);
    const sessionId = extractSession(scanPath);
    const demo = participantId ? (participantsById.get(participantId) ?? {}) : {};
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
      rows.push(makeRow({ included: false, ...patch }));
    };

    if (qcRating === "fail" && excludeQcFail) {
      pushExcluded({ qcStatus: "fail", excludedReason: "qc_fail" });
      await yieldTick();
      continue;
    }
    if (qcRating === "warn" && excludeQcWarn) {
      pushExcluded({ qcStatus: "warn", excludedReason: "qc_warn" });
      await yieldTick();
      continue;
    }
    if (qcRating === "unrated" && excludeQcUnrated) {
      pushExcluded({ qcStatus: "unrated", excludedReason: "qc_unrated" });
      await yieldTick();
      continue;
    }

    let st: CohortFsStat;
    try {
      st = await fs.stat(scanPath);
      if (st.dir || st.symlink) {
        pushExcluded({ excludedReason: "not_regular_file" });
        continue;
      }
    } catch {
      pushExcluded({ excludedReason: "stat_failed" });
      continue;
    }

    // Stale check via size/mtimeMs (NIfTI fingerprint does not apply to EEG files).
    let qcStatus: CohortQcStatus = qcRating;
    if (qc && qc.rating !== "unrated") {
      if (
        (qc.ratedSize !== undefined && qc.ratedSize !== st.size) ||
        (qc.ratedMtimeMs !== undefined && Math.abs(qc.ratedMtimeMs - st.mtimeMs) > 2000)
      ) {
        qcStatus = "stale";
      }
    }
    if (qcStatus === "stale" && excludeQcStale) {
      pushExcluded({ qcStatus: "stale", excludedReason: "qc_stale" });
      await yieldTick();
      continue;
    }

    if (!deps.probeEegHeaderSummary) {
      pushExcluded({ qcStatus, excludedReason: "read_error", eegWarnings: "EEG header probe unavailable" });
      await yieldTick();
      continue;
    }

    let summary: EegHeaderSummary;
    try {
      summary = await deps.probeEegHeaderSummary(fs, scanPath, st.size);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`EEG header probe failed for "${scanPath}": ${msg}`);
      pushExcluded({
        qcStatus,
        excludedReason: isCapError(err, msg) ? "file_too_large" : "read_error",
        eegWarnings: msg,
      });
      await yieldTick();
      continue;
    }

    const rowWarnings: string[] = [...summary.warnings];
    if (summary.mixedSampleRates) rowWarnings.push("mixed channel sample rates");

    const stemMatch = /^(.+)_(?:i?eeg)\.(?:edf|bdf|vhdr)$/i.exec(scanPath);
    const channelsPath = stemMatch ? `${stemMatch[1]}_channels.tsv` : undefined;
    const eventsPath = stemMatch ? `${stemMatch[1]}_events.tsv` : undefined;

    let eegBadChannelCount: number | undefined;
    if (channelsPath) {
      try {
        const chSt = await fs.stat(channelsPath);
        if (!chSt.dir && !chSt.symlink) {
          if (chSt.size > MAX_COHORT_EEG_SIDECAR_BYTES) {
            rowWarnings.push(`*_channels.tsv exceeds ${MAX_COHORT_EEG_SIDECAR_BYTES} byte cap`);
          } else {
            const chBytes = await fs.read(channelsPath);
            const chRes = summarizeBidsChannelsTsv(
              new TextDecoder("utf-8").decode(chBytes),
              summary.channelLabels,
              summary.auxiliaryLabels ?? [],
            );
            eegBadChannelCount = chRes.badCount;
            rowWarnings.push(...chRes.warnings);
          }
        }
      } catch {
        // Optional BIDS sidecar
      }
    }

    let eegEventCount: number | undefined;
    let eegBadSegments: number | undefined;
    let eegBadSegmentSec: number | undefined;
    let eegTrialTypes = "";
    let eegTrialTypeList: string[] | undefined;
    let resolvedEventsPath: string | undefined;
    if (eventsPath) {
      try {
        const evSt = await fs.stat(eventsPath);
        if (!evSt.dir && !evSt.symlink) {
          if (evSt.size > MAX_COHORT_EEG_SIDECAR_BYTES) {
            rowWarnings.push(`*_events.tsv exceeds ${MAX_COHORT_EEG_SIDECAR_BYTES} byte cap`);
          } else {
            const evBytes = await fs.read(eventsPath);
            const evRes = summarizeBidsEventsTsv(
              new TextDecoder("utf-8").decode(evBytes),
              summary.totalSpanSec,
              summary.discontinuous,
            );
            resolvedEventsPath = eventsPath;
            eegEventCount = evRes.eventCount;
            eegBadSegments = evRes.badSegments;
            eegBadSegmentSec = evRes.badSegmentSec;
            eegTrialTypes = evRes.trialTypes;
            eegTrialTypeList = evRes.trialTypeList;
            rowWarnings.push(...evRes.warnings);
          }
        }
      } catch {
        // Optional BIDS sidecar
      }
    }

    includedScans++;
    rows.push(makeRow({
      qcStatus,
      included: true,
      excludedReason: "",
      eegFormat: summary.format,
      eegDiscontinuous: summary.discontinuous,
      eegChannelCount: summary.channelCount,
      eegBadChannelCount,
      eegSampleRateHz: summary.sampleRateHz,
      eegRecordedDurationSec: summary.recordedDurationSec,
      eegTotalSpanSec: summary.totalSpanSec,
      eegEventCount,
      eegBadSegments,
      eegBadSegmentSec,
      eegTrialTypes,
      eegTrialTypeList,
      eegEventsPath: resolvedEventsPath,
      eegWarnings: rowWarnings.join("; "),
    }));
    await yieldTick();
  }

  if (isCancelled()) cancelled = true;
  opts.onProgress?.(scanPaths.length, scanPaths.length, "");
  const includedCount = rows.filter((r) => r.included).length;
  return {
    root,
    maskMode: "eeg_bids_qc",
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
