/**
 * Lightweight shared check for uncommitted localStorage QC Gallery draft edits.
 * Kept in a zero-dependency leaf so Pipeline Builder and Cohort Workbench can
 * inspect draft state without eagerly pulling in the full QC Gallery module.
 */
export function hasUnsavedQcDrafts(root: string): boolean {
  const clean = root.trim().replace(/^\/+|\/+$/g, "");
  const tsvPath = clean ? `${clean}/qc_ratings.tsv` : "qc_ratings.tsv";
  try {
    const raw = localStorage.getItem(`neurodesk.qc.draft:${tsvPath}`);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed === "object" && Object.keys(parsed).length > 0);
  } catch {
    return false;
  }
}
