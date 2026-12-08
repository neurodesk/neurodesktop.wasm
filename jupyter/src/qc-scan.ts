import type { NeurodeskBridge } from "./bridge.ts";
import {
  findMatchingOverlay,
  inferSubject,
  type DraftRecord,
  type QcEntry,
  type QcRating,
} from "./qc-entries.ts";
import {
  QC_TSV_SPREADSHEET_FORMAT,
  unescapeSpreadsheetTsvField,
  unescapeTsvField,
} from "./qc-report.ts";

/** Parses an existing `qc_ratings.tsv` file from `/data` into a path-keyed map. */
export async function loadExistingQcRatings(
  bridge: NeurodeskBridge,
  tsvPath: string,
): Promise<{ ratings: Map<string, Partial<QcEntry>>; mtimeMs?: number }> {
  const out = new Map<string, Partial<QcEntry>>();
  let mtimeMs: number | undefined;
  try {
    const st = await bridge.stat(tsvPath);
    mtimeMs = st.mtimeMs;
    const text = new TextDecoder().decode(await bridge.read(tsvPath));
    const lines = text.split(/\r?\n/).filter(Boolean);
    const headerCols = (lines[0] ?? "").split("\t").map((c) => c.trim());
    const fpIdx = headerCols.indexOf("fingerprint");
    const ovPathIdx = headerCols.indexOf("overlay_path");
    const ovFpIdx = headerCols.indexOf("overlay_fingerprint");
    const fmtIdx = headerCols.indexOf("tsv_format");
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split("\t");
      const path = unescapeTsvField(cols[0] ?? "").trim();
      if (!path) continue;
      const rating = (cols[2]?.trim() as QcRating) || "unrated";
      const safeRating: QcRating = rating === "pass" || rating === "warn" || rating === "fail" ? rating : "unrated";
      const isSpreadsheet = fmtIdx >= 0 && (cols[fmtIdx] ?? "").trim() === QC_TSV_SPREADSHEET_FORMAT;
      const note = isSpreadsheet ? unescapeSpreadsheetTsvField(cols[3] ?? "") : unescapeTsvField(cols[3] ?? "");
      const ratedSize = cols[6] ? Number(cols[6]) : undefined;
      const ratedMtimeMs = cols[7] ? Number(cols[7]) : undefined;
      const updatedAt = cols[8]?.trim() || undefined;
      const ratedFingerprint = fpIdx >= 0 ? (cols[fpIdx]?.trim() || undefined) : undefined;
      const ratedOverlayPath = ovPathIdx >= 0 ? (unescapeTsvField(cols[ovPathIdx] ?? "").trim() || undefined) : undefined;
      const ratedOverlayFingerprint = ovFpIdx >= 0 ? (cols[ovFpIdx]?.trim() || undefined) : undefined;
      out.set(path, {
        rating: safeRating,
        note,
        ratedFingerprint,
        ratedOverlayPath,
        ratedOverlayFingerprint,
        ratedSize: Number.isFinite(ratedSize) ? ratedSize : undefined,
        ratedMtimeMs: Number.isFinite(ratedMtimeMs) ? ratedMtimeMs : undefined,
        updatedAt,
      });
    }
  } catch {
    mtimeMs = undefined;
  }
  return { ratings: out, mtimeMs };
}

/** Recursively scans workspace NIfTI files under `root`, merging TSV ratings, local drafts, and sibling masks. */
export async function scanWorkspaceQcEntries(options: {
  bridge: NeurodeskBridge;
  root: string;
  saved: Map<string, Partial<QcEntry>>;
  mtimeMs: number | undefined;
  drafts: Map<string, DraftRecord>;
  isCancelled: () => boolean;
}): Promise<QcEntry[]> {
  const { bridge, root, saved, mtimeMs, drafts, isCancelled } = options;
  const found: QcEntry[] = [];

  const walk = async (dir: string, depth: number) => {
    if (isCancelled()) return;
    let list;
    try {
      list = await bridge.list(dir);
    } catch {
      return;
    }
    for (const item of list) {
      if (isCancelled()) return;
      if (item.name.startsWith(".")) continue;
      if (item.dir) {
        if (depth < 5) await walk(item.path, depth + 1);
      } else if (/\.nii(\.gz)?$/i.test(item.name)) {
        const fromTsv = saved.get(item.path);
        const fromDraft = drafts.get(item.path);
        const tsvTime = Math.max(
          mtimeMs ?? 0,
          fromTsv?.updatedAt ? Date.parse(fromTsv.updatedAt) || 0 : 0,
        );
        const draftTime = typeof fromDraft?.draftEditedAt === "number"
          ? fromDraft.draftEditedAt
          : fromDraft?.updatedAt
            ? Date.parse(fromDraft.updatedAt) || 0
            : 0;
        const matchesBaseTsv =
          fromDraft?.baseTsvMtime !== undefined &&
          mtimeMs !== undefined &&
          fromDraft.baseTsvMtime === mtimeMs;
        const useDraft = Boolean(fromDraft && (draftTime > tsvTime || matchesBaseTsv));
        const prev = useDraft ? fromDraft : fromTsv;
        found.push({
          path: item.path,
          subject: inferSubject(item.path),
          size: item.size,
          mtimeMs: item.mtimeMs,
          rating: prev?.rating ?? "unrated",
          note: prev?.note ?? "",
          ratedFingerprint: prev?.ratedFingerprint,
          ratedOverlayPath: prev?.ratedOverlayPath,
          ratedOverlayFingerprint: prev?.ratedOverlayFingerprint,
          ratedSize: prev?.ratedSize,
          ratedMtimeMs: prev?.ratedMtimeMs,
          updatedAt: prev?.updatedAt,
          draftEditedAt: useDraft ? draftTime : undefined,
          draftEditToken: useDraft ? fromDraft?.editToken : undefined,
          draftBaseTsvMtime: useDraft ? fromDraft?.baseTsvMtime : undefined,
        });
      }
    }
  };

  await walk(root, 0);
  if (isCancelled()) return [];

  found.sort((a, b) => a.path.localeCompare(b.path));
  for (const entry of found) {
    entry.selectedOverlayPath =
      entry.ratedOverlayPath && found.some((f) => f.path === entry.ratedOverlayPath)
        ? entry.ratedOverlayPath
        : findMatchingOverlay(entry.path, found);
  }
  return found;
}

/** Returns true when a rated QC entry's underlying volume or overlay changed since rating. */
export function isQcEntryStale(entry: QcEntry): boolean {
  if (entry.rating === "unrated") return false;
  if (entry.ratedFingerprint && entry.mosaic?.fingerprint) {
    if (entry.ratedFingerprint !== entry.mosaic.fingerprint) return true;
    const curOvPath = entry.mosaic.overlayPath ?? "";
    const ratedOvPath = entry.ratedOverlayPath ?? "";
    if (ratedOvPath !== curOvPath) return true;
    if (ratedOvPath && entry.ratedOverlayFingerprint && entry.mosaic.overlayFingerprint) {
      if (entry.ratedOverlayFingerprint !== entry.mosaic.overlayFingerprint) return true;
    }
    return false;
  }
  if (entry.ratedSize !== undefined && entry.ratedSize !== entry.size) return true;
  if (entry.ratedMtimeMs !== undefined && Math.abs(entry.ratedMtimeMs - entry.mtimeMs) > 1000) return true;
  return false;
}
