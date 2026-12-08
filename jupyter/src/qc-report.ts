/**
 * Pure, dependency-free QC TSV escaping and CSP-hardened HTML report builder.
 */

export const QC_TSV_SPREADSHEET_FORMAT = "spreadsheet-v1";

export type QcRatingValue = "unrated" | "pass" | "warn" | "fail";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeTsvField(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

/**
 * Bijectively escapes a TSV field so spreadsheet formula triggers (`=`, `+`, `-`, `@`)
 * are neutralized with a leading `'`, while preserving literal leading apostrophes before
 * those characters by adding one extra `'` (e.g. `'=literal` -> `''=literal`).
 * Every string round-trips losslessly through `unescapeSpreadsheetTsvField`.
 */
export function escapeSpreadsheetTsvField(text: string): string {
  const escaped = escapeTsvField(text);
  return /^'*[=+\-@]/.test(escaped) ? `'${escaped}` : escaped;
}

export function unescapeTsvField(text: string): string {
  return text.replace(/\\([\\trn])/g, (_m, ch: string) => {
    if (ch === "t") return "\t";
    if (ch === "r") return "\r";
    if (ch === "n") return "\n";
    return "\\";
  });
}

/**
 * Bijective inverse of `escapeSpreadsheetTsvField`: strips exactly one leading `'`
 * whenever the cell matches `/^'+[=+\-@]/`, then unescapes TSV control sequences.
 */
export function unescapeSpreadsheetTsvField(text: string): string {
  const unprefixed = /^'+[=+\-@]/.test(text) ? text.slice(1) : text;
  return unescapeTsvField(unprefixed);
}

/**
 * Pure CSP-hardened HTML report builder regenerated from a committed `qc_ratings.tsv`.
 * Never reads arbitrary HTML files or uncommitted localStorage drafts.
 */
export function buildQcReportHtmlFromTsv(root: string, tsvText: string): string {
  const cleanRoot = root.trim().replace(/^\/+|\/+$/g, "");
  const lines = tsvText.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0);
  const rows: { file: string; subject: string; rating: QcRatingValue; note: string; dims: string; voxel: string }[] = [];
  const counts = { pass: 0, warn: 0, fail: 0, unrated: 0 };

  if (lines.length > 1) {
    const headers = lines[0].split("\t");
    const idx = (name: string) => headers.indexOf(name);
    const iFile = idx("file");
    const iSub = idx("subject");
    const iRating = idx("rating");
    const iNote = idx("note");
    const iDims = idx("dims");
    const iVox = idx("voxel_mm");
    const iFmt = idx("tsv_format");

    for (let r = 1; r < lines.length; r++) {
      const cols = lines[r].split("\t");
      const file = iFile >= 0 ? unescapeTsvField(cols[iFile] ?? "") : "";
      if (!file) continue;
      const isSpreadsheet = iFmt >= 0 && (cols[iFmt] ?? "").trim() === QC_TSV_SPREADSHEET_FORMAT;
      const decodeText = isSpreadsheet ? unescapeSpreadsheetTsvField : unescapeTsvField;
      const rawRating = (iRating >= 0 ? (cols[iRating] ?? "").trim().toLowerCase() : "unrated") as QcRatingValue;
      const rating: QcRatingValue =
        rawRating === "pass" || rawRating === "warn" || rawRating === "fail" ? rawRating : "unrated";
      counts[rating]++;
      rows.push({
        file,
        subject: iSub >= 0 ? decodeText(cols[iSub] ?? "") : "",
        rating,
        note: iNote >= 0 ? decodeText(cols[iNote] ?? "") : "",
        dims: iDims >= 0 ? (cols[iDims] ?? "") : "",
        voxel: iVox >= 0 ? (cols[iVox] ?? "") : "",
      });
    }
  }

  const cardHtml = rows.map(
    (row) =>
      `<article class="card rating-${escapeHtml(row.rating)}">` +
        `<div class="card-head"><span class="path">${escapeHtml(row.file)}</span><span class="badge badge-${escapeHtml(row.rating)}">${escapeHtml(row.rating.toUpperCase())}</span></div>` +
        `<div class="meta">${escapeHtml(row.subject || "—")}${row.dims ? ` · ${escapeHtml(row.dims)}` : ""}${row.voxel ? ` · ${escapeHtml(row.voxel)} mm` : ""}</div>` +
        (row.note ? `<div class="note">${escapeHtml(row.note)}</div>` : "") +
      `</article>`,
  );

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Neurodesk QC Report — ${escapeHtml(cleanRoot || "/data")}</title>
<style>
  body { margin: 0; padding: 20px; font-family: system-ui, -apple-system, sans-serif; background: #111318; color: #e6e8ec; }
  header { margin-bottom: 18px; border-bottom: 1px solid #2c313b; padding-bottom: 12px; }
  h1 { margin: 0 0 6px; font-size: 20px; }
  .summary { font-size: 13px; color: #b4bcc8; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(310px, 1fr)); gap: 12px; }
  .card { background: #181c24; border: 1px solid #2c313b; border-radius: 6px; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  .path { font-family: ui-monospace, Menlo, monospace; font-size: 11px; word-break: break-all; }
  .badge { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 3px; flex-shrink: 0; }
  .badge-pass { background: #1c4a35; color: #4cc38a; }
  .badge-warn { background: #4a3a18; color: #f5c46b; }
  .badge-fail { background: #4a1e22; color: #ff6b6b; }
  .badge-unrated { background: #262b35; color: #9aa1ad; }
  .meta { font-size: 11px; color: #9aa1ad; }
  .note { font-size: 12px; color: #e6e8ec; background: #111318; padding: 5px 7px; border-radius: 4px; }
</style>
</head>
<body>
<header>
  <h1>Neurodesk QC Report — ${escapeHtml(cleanRoot ? `/data/${cleanRoot}` : "/data")}</h1>
  <div class="summary">Committed QC ratings (${rows.length} volume(s)) · Pass: ${counts.pass} · Warn: ${counts.warn} · Fail: ${counts.fail} · Unrated: ${counts.unrated} · Generated: ${escapeHtml(new Date().toISOString())}</div>
</header>
<section class="grid">
${cardHtml.join("\n")}
</section>
</body>
</html>
`;
}
