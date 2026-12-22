import type { NiftiMosaicResult } from "./nifti-slices.ts";

export type QcRating = "unrated" | "pass" | "warn" | "fail";
export type OverlayDisplayMode = "off" | "tint" | "contour" | "both";

export interface QcEntry {
  path: string;
  subject: string;
  size: number;
  mtimeMs: number;
  rating: QcRating;
  note: string;
  ratedFingerprint?: string;
  ratedOverlayPath?: string;
  ratedOverlayFingerprint?: string;
  ratedSize?: number;
  ratedMtimeMs?: number;
  updatedAt?: string;
  draftEditedAt?: number;
  draftEditToken?: string;
  draftBaseTsvMtime?: number;
  selectedOverlayPath?: string;
  mosaic?: NiftiMosaicResult;
  error?: string;
}

export interface DraftRecord {
  rating: QcRating;
  note: string;
  ratedFingerprint?: string;
  ratedOverlayPath?: string;
  ratedOverlayFingerprint?: string;
  ratedSize?: number;
  ratedMtimeMs?: number;
  updatedAt?: string;
  draftEditedAt: number;
  editToken?: string;
  baseTsvMtime?: number;
}

export interface BidsEntityMeta {
  sub: string;
  ses: string;
  task: string;
  run: string;
  suffix: string;
}

export function reconcileDraftStorage(
  draftKey: string,
  exportedTokens: Map<string, string | undefined>,
  committedTsvMtime: number,
): void {
  try {
    const raw = localStorage.getItem(draftKey);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, DraftRecord>;
    if (!parsed || typeof parsed !== "object") return;
    const remaining: Record<string, DraftRecord> = {};
    for (const [path, rec] of Object.entries(parsed)) {
      if (!rec || typeof rec !== "object") continue;
      if (exportedTokens.has(path) && rec.editToken === exportedTokens.get(path)) {
        continue;
      }
      remaining[path] = { ...rec, baseTsvMtime: committedTsvMtime };
    }
    if (Object.keys(remaining).length > 0) {
      localStorage.setItem(draftKey, JSON.stringify(remaining));
    } else {
      localStorage.removeItem(draftKey);
    }
  } catch {}
}

/** Extracts canonical BIDS entities & suffix preserving leading zeros (e.g. `sub-01`, `ses-02`, `run-01`). */
export function parseBidsEntityMeta(path: string): BidsEntityMeta {
  const filename = path.split("/").pop() ?? path;
  const stem = filename.replace(/\.nii(\.gz)?$/i, "");
  const parts = stem.split("_");
  let sub = "";
  let ses = "";
  let task = "";
  let run = "";
  for (const part of parts) {
    if (!sub && /^sub-[A-Za-z0-9]+$/.test(part)) sub = part;
    else if (!ses && /^ses-[A-Za-z0-9]+$/.test(part)) ses = part;
    else if (!task && /^task-[A-Za-z0-9]+$/.test(part)) task = part;
    else if (!run && /^run-[A-Za-z0-9]+$/.test(part)) run = part;
  }
  if (!sub) {
    const dirSub = path.split("/").find((seg) => /^sub-[A-Za-z0-9]+$/.test(seg));
    if (dirSub) sub = dirSub;
  }
  if (!ses) {
    const dirSes = path.split("/").find((seg) => /^ses-[A-Za-z0-9]+$/.test(seg));
    if (dirSes) ses = dirSes;
  }
  const last = parts[parts.length - 1] ?? "";
  const suffix = last && !last.includes("-") ? last : "";
  return { sub, ses, task, run, suffix };
}

export function inferSubject(path: string): string {
  const m = /(?:^|\/)(sub-[A-Za-z0-9]+)/.exec(path);
  return m ? m[1] : "";
}

export function isMaskLikeFilename(path: string): boolean {
  const lower = path.toLowerCase();
  return /_(?:mask|probseg|dseg|brainmask)\.nii(?:\.gz)?$/.test(lower);
}

/** Extracts BIDS key-value entities (`sub-`, `ses-`, `run-`, `acq-`, `task-`, `space-`) for safe sibling matching. */
export function extractBidsEntities(path: string): Map<string, string> {
  const file = path.split("/").pop() ?? path;
  const stem = file.replace(/\.nii(\.gz)?$/i, "");
  const out = new Map<string, string>();
  for (const part of stem.split("_")) {
    const dash = part.indexOf("-");
    if (dash > 0) {
      const key = part.slice(0, dash).toLowerCase();
      const val = part.slice(dash + 1);
      if (key !== "desc" && key !== "label") out.set(key, val);
    }
  }
  return out;
}

/**
 * Finds an unambiguous matching mask/derivative for `entryPath` in the same directory.
 * Never auto-picks if multiple candidates match equally.
 */
export function findMatchingOverlay(entryPath: string, allEntries: readonly Pick<QcEntry, "path">[]): string | undefined {
  if (isMaskLikeFilename(entryPath)) return undefined;
  const dir = entryPath.includes("/") ? entryPath.slice(0, entryPath.lastIndexOf("/")) : "";
  const baseFile = entryPath.split("/").pop() ?? entryPath;
  const baseStem = baseFile.replace(/\.nii(\.gz)?$/i, "");
  const baseEntities = extractBidsEntities(entryPath);

  const candidates = allEntries.filter((e) => {
    if (e.path === entryPath) return false;
    const eDir = e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : "";
    if (eDir !== dir) return false;
    return isMaskLikeFilename(e.path);
  });
  if (!candidates.length) return undefined;

  // 1. Direct stem prefix match (`foo.nii.gz` -> `foo_mask.nii.gz` or `foo_brain_mask.nii.gz`)
  const prefixMatches = candidates.filter((c) => {
    const cf = (c.path.split("/").pop() ?? c.path).replace(/\.nii(\.gz)?$/i, "");
    return cf.startsWith(`${baseStem}_`);
  });
  if (prefixMatches.length === 1) return prefixMatches[0].path;
  if (prefixMatches.length > 1) return undefined;

  // 2. Shared BIDS entities (every non-desc entity on base must match candidate, and vice versa)
  if (baseEntities.size > 0) {
    const entityMatches = candidates.filter((c) => {
      const ce = extractBidsEntities(c.path);
      if (ce.size === 0) return false;
      for (const [k, v] of baseEntities) {
        if (ce.get(k) !== v) return false;
      }
      for (const [k, v] of ce) {
        if (baseEntities.get(k) !== v) return false;
      }
      return true;
    });
    if (entityMatches.length === 1) return entityMatches[0].path;
  }
  return undefined;
}

export function ratingColor(rating: QcRating): string {
  if (rating === "pass") return "#4cc38a";
  if (rating === "warn") return "#f5c46b";
  if (rating === "fail") return "#ff6b6b";
  return "var(--jp-ui-font-color2)";
}
