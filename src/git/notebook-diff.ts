import { diffLines } from "diff";

export const MAX_NOTEBOOK_DIFF_BYTES = 5 * 1024 * 1024;
export const MAX_RENDERED_CELLS = 150;
const MAX_LCS_CELLS = 400;
const MAX_LINES_PER_CELL = 250;
const MAX_TOTAL_DIFF_LINES = 2000;
const MAX_CELL_SOURCE_CHARS = 64 * 1024;
const MAX_DIFF_EDIT_LENGTH = 1000;
const MAX_DIFF_TIMEOUT_MS = 250;
const MAX_NOTEBOOK_DIFF_MS = 600;

export interface NotebookCellDiff {
  status: "added" | "removed" | "modified" | "unchanged";
  cellType: string;
  cellId?: string;
  oldIndex?: number;
  newIndex?: number;
  lines: string[];
  truncated?: boolean;
  outputsChanged: boolean;
  metadataChanged: boolean;
}

export interface NotebookDiffSummary {
  added: number;
  removed: number;
  modified: number;
  outputsOnly: number;
  unchanged: number;
}

export type NotebookDiffResult =
  | { ok: true; cells: NotebookCellDiff[]; summary: NotebookDiffSummary; truncated?: boolean }
  | { ok: false; reason: string };

interface ParsedCell {
  index: number;
  id?: string;
  cellType: string;
  source: string;
  outputsSig: string;
  metadataSig: string;
}

function normalizeSource(raw: unknown): string {
  if (typeof raw === "string") return raw.replace(/\r\n/g, "\n");
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part === "string" ? part : ""))
      .join("")
      .replace(/\r\n/g, "\n");
  }
  return "";
}

function stableJson(value: unknown): string {
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseNotebookBytes(bytes: Uint8Array | undefined): { ok: true; cells: ParsedCell[] } | { ok: false; reason: string } {
  if (!bytes || bytes.byteLength === 0) {
    return { ok: true, cells: [] };
  }
  if (bytes.byteLength > MAX_NOTEBOOK_DIFF_BYTES) {
    return { ok: false, reason: `Notebook exceeds ${(MAX_NOTEBOOK_DIFF_BYTES / (1024 * 1024)).toFixed(0)} MB cell-diff limit.` };
  }
  let doc: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: "Notebook is not valid UTF-8 JSON." };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !Array.isArray((doc as Record<string, unknown>).cells)) {
    return { ok: false, reason: "File does not match nbformat JSON (missing cells array)." };
  }
  const rawCells = (doc as { cells: unknown[] }).cells;
  const cells: ParsedCell[] = [];
  for (let i = 0; i < rawCells.length; i++) {
    const c = rawCells[i];
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      return { ok: false, reason: `Malformed cell at index ${i}.` };
    }
    const obj = c as Record<string, unknown>;
    const cellType = typeof obj.cell_type === "string" ? obj.cell_type : "unknown";
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : undefined;
    cells.push({
      index: i,
      id,
      cellType,
      source: normalizeSource(obj.source),
      outputsSig: stableJson(obj.outputs),
      metadataSig: stableJson(obj.metadata),
    });
  }
  return { ok: true, cells };
}

function buildSourceDiffLines(
  oldSrc: string,
  newSrc: string,
  budget: number,
  deadline: number,
): { lines: string[]; truncated: boolean } {
  if (budget <= 0) {
    return { lines: [], truncated: oldSrc.length > 0 || newSrc.length > 0 };
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return {
      lines: [" (notebook diff time budget reached — switch to Raw JSON for full view)"],
      truncated: true,
    };
  }
  if (oldSrc.length + newSrc.length > MAX_CELL_SOURCE_CHARS) {
    return {
      lines: [" (cell source exceeds 64 KiB diff budget — switch to Raw JSON for full view)"],
      truncated: true,
    };
  }
  const out: string[] = [];
  let truncated = false;
  const parts = diffLines(oldSrc, newSrc, {
    maxEditLength: MAX_DIFF_EDIT_LENGTH,
    timeout: Math.min(MAX_DIFF_TIMEOUT_MS, remainingMs),
  });
  if (!parts) {
    return {
      lines: [" (cell diff exceeded edit budget — switch to Raw JSON for full view)"],
      truncated: true,
    };
  }
  for (const part of parts) {
    const prefix = part.added ? "+" : part.removed ? "-" : " ";
    const rawLines = part.value.split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
    for (const line of rawLines) {
      if (out.length >= budget) {
        truncated = true;
        return { lines: out, truncated };
      }
      out.push(`${prefix}${line}`);
    }
  }
  return { lines: out, truncated };
}

/**
 * Computes a human-readable cell-by-cell diff between two `.ipynb` blobs,
 * ignoring noisy execution counts and collapsing output changes into a badge.
 */
export function diffNotebookBlobs(
  oldBytes: Uint8Array | undefined,
  newBytes: Uint8Array | undefined,
): NotebookDiffResult {
  const oldParsed = parseNotebookBytes(oldBytes);
  if (!oldParsed.ok) return oldParsed;
  const newParsed = parseNotebookBytes(newBytes);
  if (!newParsed.ok) return newParsed;

  const oldCells = oldParsed.cells;
  const newCells = newParsed.cells;

  // Match cells with unique nbformat cell `id`s first.
  const oldIdCounts = new Map<string, number>();
  const newIdCounts = new Map<string, number>();
  for (const c of oldCells) if (c.id) oldIdCounts.set(c.id, (oldIdCounts.get(c.id) ?? 0) + 1);
  for (const c of newCells) if (c.id) newIdCounts.set(c.id, (newIdCounts.get(c.id) ?? 0) + 1);

  const newByUniqueId = new Map<string, number>();
  for (const c of newCells) {
    if (c.id && oldIdCounts.get(c.id) === 1 && newIdCounts.get(c.id) === 1) {
      newByUniqueId.set(c.id, c.index);
    }
  }

  // Pair cells via unique ID or bounded LCS on (cellType, source)
  type Pair = { oldCell?: ParsedCell; newCell?: ParsedCell };
  const pairs: Pair[] = [];
  const matchedOld = new Set<number>();
  const matchedNew = new Set<number>();

  // Record ordered anchor pairs from unique IDs
  const anchors: Array<{ oi: number; ni: number }> = [];
  for (const oc of oldCells) {
    if (oc.id && newByUniqueId.has(oc.id)) {
      const ni = newByUniqueId.get(oc.id)!;
      // Preserve monotonic anchor order so reordered IDs don't corrupt segment slicing
      if (anchors.length === 0 || ni > anchors[anchors.length - 1].ni) {
        anchors.push({ oi: oc.index, ni });
        matchedOld.add(oc.index);
        matchedNew.add(ni);
      }
    }
  }

  const alignSegment = (oStart: number, oEnd: number, nStart: number, nEnd: number) => {
    const segOld = oldCells.slice(oStart, oEnd).filter((c) => !matchedOld.has(c.index));
    const segNew = newCells.slice(nStart, nEnd).filter((c) => !matchedNew.has(c.index));
    const m = segOld.length;
    const n = segNew.length;
    if (m === 0) {
      for (const nc of segNew) pairs.push({ newCell: nc });
      return;
    }
    if (n === 0) {
      for (const oc of segOld) pairs.push({ oldCell: oc });
      return;
    }
    if (m > MAX_LCS_CELLS || n > MAX_LCS_CELLS) {
      const maxLen = Math.max(m, n);
      for (let k = 0; k < maxLen; k++) {
        pairs.push({ oldCell: segOld[k], newCell: segNew[k] });
      }
      return;
    }

    // LCS on exact (cellType, source) match
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (segOld[i].cellType === segNew[j].cellType && segOld[i].source === segNew[j].source) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && segOld[i].cellType === segNew[j].cellType && segOld[i].source === segNew[j].source) {
        pairs.push({ oldCell: segOld[i], newCell: segNew[j] });
        i++;
        j++;
      } else {
        // Collect consecutive unmatched runs before next exact LCS hit and pair same-type cells in-place
        const oldRun: ParsedCell[] = [];
        const newRun: ParsedCell[] = [];
        while (
          (i < m || j < n)
          && !(i < m && j < n && segOld[i].cellType === segNew[j].cellType && segOld[i].source === segNew[j].source)
        ) {
          if (i < m && (j >= n || dp[i + 1][j] >= dp[i][j + 1])) {
            oldRun.push(segOld[i++]);
          } else if (j < n) {
            newRun.push(segNew[j++]);
          }
        }
        const runPairs = Math.min(oldRun.length, newRun.length);
        for (let k = 0; k < runPairs; k++) {
          if (oldRun[k].cellType === newRun[k].cellType) {
            pairs.push({ oldCell: oldRun[k], newCell: newRun[k] });
          } else {
            pairs.push({ oldCell: oldRun[k] });
            pairs.push({ newCell: newRun[k] });
          }
        }
        for (let k = runPairs; k < oldRun.length; k++) pairs.push({ oldCell: oldRun[k] });
        for (let k = runPairs; k < newRun.length; k++) pairs.push({ newCell: newRun[k] });
      }
    }
  };

  let prevO = 0;
  let prevN = 0;
  for (const anchor of anchors) {
    alignSegment(prevO, anchor.oi, prevN, anchor.ni);
    pairs.push({ oldCell: oldCells[anchor.oi], newCell: newCells[anchor.ni] });
    prevO = anchor.oi + 1;
    prevN = anchor.ni + 1;
  }
  alignSegment(prevO, oldCells.length, prevN, newCells.length);

  const cells: NotebookCellDiff[] = [];
  const summary: NotebookDiffSummary = { added: 0, removed: 0, modified: 0, outputsOnly: 0, unchanged: 0 };
  let totalLines = 0;
  let globalTruncated = false;
  const deadline = Date.now() + MAX_NOTEBOOK_DIFF_MS;

  for (const { oldCell, newCell } of pairs) {
    const remaining = Math.max(0, MAX_TOTAL_DIFF_LINES - totalLines);
    const cellBudget = Math.min(MAX_LINES_PER_CELL, remaining);
    const atCellCap = cells.length >= MAX_RENDERED_CELLS;

    if (!oldCell && newCell) {
      summary.added++;
      if (atCellCap) {
        globalTruncated = true;
        continue;
      }
      const { lines, truncated } = buildSourceDiffLines("", newCell.source, cellBudget, deadline);
      totalLines += lines.length;
      if (truncated) globalTruncated = true;
      cells.push({
        status: "added",
        cellType: newCell.cellType,
        cellId: newCell.id,
        newIndex: newCell.index,
        lines,
        truncated: truncated || undefined,
        outputsChanged: Boolean(newCell.outputsSig && newCell.outputsSig !== "[]"),
        metadataChanged: false,
      });
    } else if (oldCell && !newCell) {
      summary.removed++;
      if (atCellCap) {
        globalTruncated = true;
        continue;
      }
      const { lines, truncated } = buildSourceDiffLines(oldCell.source, "", cellBudget, deadline);
      totalLines += lines.length;
      if (truncated) globalTruncated = true;
      cells.push({
        status: "removed",
        cellType: oldCell.cellType,
        cellId: oldCell.id,
        oldIndex: oldCell.index,
        lines,
        truncated: truncated || undefined,
        outputsChanged: Boolean(oldCell.outputsSig && oldCell.outputsSig !== "[]"),
        metadataChanged: false,
      });
    } else if (oldCell && newCell) {
      const sourceChanged = oldCell.source !== newCell.source || oldCell.cellType !== newCell.cellType;
      const outputsChanged = oldCell.outputsSig !== newCell.outputsSig;
      const metadataChanged = oldCell.metadataSig !== newCell.metadataSig;
      if (!sourceChanged && !outputsChanged && !metadataChanged) {
        summary.unchanged++;
        continue;
      }
      if (!sourceChanged) {
        summary.outputsOnly++;
        if (atCellCap) {
          globalTruncated = true;
          continue;
        }
        cells.push({
          status: "modified",
          cellType: newCell.cellType,
          cellId: newCell.id ?? oldCell.id,
          oldIndex: oldCell.index,
          newIndex: newCell.index,
          lines: [],
          outputsChanged,
          metadataChanged,
        });
      } else {
        summary.modified++;
        if (atCellCap) {
          globalTruncated = true;
          continue;
        }
        const { lines, truncated } = buildSourceDiffLines(oldCell.source, newCell.source, cellBudget, deadline);
        totalLines += lines.length;
        if (truncated) globalTruncated = true;
        cells.push({
          status: "modified",
          cellType: newCell.cellType,
          cellId: newCell.id ?? oldCell.id,
          oldIndex: oldCell.index,
          newIndex: newCell.index,
          lines,
          truncated: truncated || undefined,
          outputsChanged,
          metadataChanged,
        });
      }
    }
  }

  return { ok: true, cells, summary, truncated: globalTruncated || undefined };
}
