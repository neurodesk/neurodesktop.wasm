/**
 * Pure generator for a self-contained, script-free, CSP-hardened `cohort_report.html`
 * matching the security guarantees of `qc_report.html`:
 *
 * - Strict CSP: `default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`
 * - Zero `<script>` tags, zero inline event handlers (`on*=`), zero data-derived `href`/`src`.
 * - Single shared HTML/SVG entity escaper (`& < > " '`) applied to EVERY dynamic string.
 * - Inline SVG group/ROI summary bar chart with strictly finite coordinates.
 * - Scan-level QC summary cards matching `CohortSummaryResult` (`totalScans`, `includedScans`, `excludedScans`).
 * - Bounded table rows with explicit truncation notice.
 */

import type { CohortSummaryResult } from "./cohort-engine.ts";

export const DEFAULT_COHORT_REPORT_MAX_ROWS = 500;

export function escapeCohortHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtNum(v: number, digits = 3): string {
  return Number.isFinite(v) ? v.toFixed(digits) : "n/a";
}

interface ChartBar {
  label: string;
  mean: number;
  std: number;
  n: number;
}

function buildSummaryBars(result: CohortSummaryResult): { title: string; bars: ChartBar[] } {
  if (result.maskMode === "fmri_dwi_4d_qc") {
    const boldRows = result.rows.filter((r) => r.included && r.meanTsnr !== undefined && Number.isFinite(r.meanTsnr));
    const bars: ChartBar[] = boldRows.slice(0, 16).map((r) => ({
      label: r.participantId || r.scanPath.split("/").pop() || "scan",
      mean: r.meanTsnr!,
      std: 0,
      n: 1,
    }));
    return { title: "4D fMRI Mean Foreground tSNR", bars };
  }
  if (result.maskMode === "eeg_bids_qc") {
    const eegRows = result.rows.filter(
      (r) => r.included && r.eegRecordedDurationSec !== undefined && Number.isFinite(r.eegRecordedDurationSec),
    );
    const bars: ChartBar[] = eegRows.slice(0, 16).map((r) => ({
      label: r.participantId || r.scanPath.split("/").pop() || "eeg",
      mean: r.eegRecordedDurationSec!,
      std: 0,
      n: 1,
    }));
    return { title: "BIDS EEG Recorded Duration (s)", bars };
  }
  const included = result.rows.filter((r) => r.included && Number.isFinite(r.mean));
  if (included.length === 0) return { title: "Group / ROI Summary", bars: [] };

  const uniqueRois = new Set(included.map((r) => r.roiLabel).filter((v): v is number => v !== undefined));

  // If multi-label parcellation, summarize mean across scans per ROI label (up to 16 bars).
  if (uniqueRois.size > 1) {
    const groups = new Map<string, number[]>();
    for (const r of included) {
      const key = r.roiName ? `${r.roiLabel} (${r.roiName})` : `Label ${r.roiLabel ?? "n/a"}`;
      const arr = groups.get(key) ?? [];
      arr.push(r.mean);
      groups.set(key, arr);
    }
    const bars: ChartBar[] = [];
    for (const [label, vals] of [...groups.entries()].slice(0, 16)) {
      const m = vals.reduce((a, b) => a + b, 0) / vals.length;
      const v = vals.reduce((a, b) => a + (b - m) * (b - m), 0) / vals.length;
      bars.push({ label, mean: m, std: Math.sqrt(v), n: vals.length });
    }
    return { title: "Mean Intensity by Parcellation ROI (± SD)", bars };
  }

  // Otherwise auto-detect a low-cardinality participants column (2..8 distinct groups).
  let groupCol = "";
  for (const col of result.participantsColumns) {
    const vals = new Set(
      included
        .map((r) => (r.participants[col] ?? "").trim())
        .filter((v) => v.length > 0 && v.toLowerCase() !== "n/a"),
    );
    if (vals.size >= 2 && vals.size <= 8) {
      groupCol = col;
      break;
    }
  }

  if (groupCol) {
    const groups = new Map<string, number[]>();
    for (const r of included) {
      const g = (r.participants[groupCol] ?? "").trim() || "missing";
      const arr = groups.get(g) ?? [];
      arr.push(r.mean);
      groups.set(g, arr);
    }
    const bars: ChartBar[] = [];
    for (const label of [...groups.keys()].sort()) {
      const vals = groups.get(label)!;
      const m = vals.reduce((a, b) => a + b, 0) / vals.length;
      const v = vals.reduce((a, b) => a + (b - m) * (b - m), 0) / vals.length;
      bars.push({ label, mean: m, std: Math.sqrt(v), n: vals.length });
    }
    return { title: `Mean Intensity by ${groupCol} (± SD)`, bars };
  }

  // Fallback: per-scan bars (up to 16).
  const bars: ChartBar[] = included.slice(0, 16).map((r) => ({
    label: r.participantId || r.scanPath.split("/").pop() || "scan",
    mean: r.mean,
    std: Number.isFinite(r.std) ? r.std : 0,
    n: 1,
  }));
  return { title: "Included Scans Mean Intensity (± SD)", bars };
}

function buildInlineSvgChart(title: string, bars: ChartBar[]): string {
  const finiteBars = bars.filter((b) => Number.isFinite(b.mean));
  if (finiteBars.length === 0) return "";

  const width = 760;
  const height = 220;
  const padL = 56;
  const padR = 20;
  const padT = 26;
  const padB = 56;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  let lo = 0;
  let hi = 0;
  for (const b of finiteBars) {
    const sd = Number.isFinite(b.std) ? b.std : 0;
    if (b.mean - sd < lo) lo = b.mean - sd;
    if (b.mean + sd > hi) hi = b.mean + sd;
  }
  if (hi <= lo) hi = lo + 1;
  const span = hi - lo;
  lo -= span * 0.04;
  hi += span * 0.08;

  const yMap = (v: number): number => {
    const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
    return padT + (1 - t) * plotH;
  };
  const zeroY = yMap(0);
  const slotW = plotW / finiteBars.length;
  const barW = Math.max(10, Math.min(44, slotW * 0.6));

  const parts: string[] = [
    `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="${escapeCohortHtml(title)}" style="max-width:${width}px;height:auto;display:block;background:#0f172a;border:1px solid #1e293b;border-radius:6px;">`,
    `<text x="${padL}" y="17" fill="#e2e8f0" font-size="12" font-weight="600">${escapeCohortHtml(title)}</text>`,
    `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#475569" stroke-width="1"/>`,
    `<line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${padL + plotW}" y2="${zeroY.toFixed(1)}" stroke="#64748b" stroke-width="1"/>`,
    `<text x="${padL - 6}" y="${padT + 8}" fill="#94a3b8" font-size="10" text-anchor="end">${escapeCohortHtml(hi.toPrecision(3))}</text>`,
    `<text x="${padL - 6}" y="${padT + plotH}" fill="#94a3b8" font-size="10" text-anchor="end">${escapeCohortHtml(lo.toPrecision(3))}</text>`,
  ];

  for (let i = 0; i < finiteBars.length; i++) {
    const b = finiteBars[i];
    const cx = padL + slotW * (i + 0.5);
    const x = cx - barW / 2;
    const valY = yMap(b.mean);
    const rectY = Math.min(zeroY, valY);
    const rectH = Math.max(1, Math.abs(valY - zeroY));
    parts.push(
      `<rect x="${x.toFixed(1)}" y="${rectY.toFixed(1)}" width="${barW.toFixed(1)}" height="${rectH.toFixed(1)}" fill="#3b82f6" rx="2"/>`,
    );
    if (Number.isFinite(b.std) && b.std > 0) {
      const yTop = yMap(b.mean + b.std);
      const yBot = yMap(b.mean - b.std);
      parts.push(
        `<line x1="${cx.toFixed(1)}" y1="${yTop.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yBot.toFixed(1)}" stroke="#e2e8f0" stroke-width="1.2"/>`,
        `<line x1="${(cx - 4).toFixed(1)}" y1="${yTop.toFixed(1)}" x2="${(cx + 4).toFixed(1)}" y2="${yTop.toFixed(1)}" stroke="#e2e8f0" stroke-width="1.2"/>`,
        `<line x1="${(cx - 4).toFixed(1)}" y1="${yBot.toFixed(1)}" x2="${(cx + 4).toFixed(1)}" y2="${yBot.toFixed(1)}" stroke="#e2e8f0" stroke-width="1.2"/>`,
      );
    }
    const shortLbl = b.label.length > 16 ? `${b.label.slice(0, 15)}…` : b.label;
    parts.push(
      `<text x="${cx.toFixed(1)}" y="${(padT + plotH + 14).toFixed(1)}" fill="#cbd5e1" font-size="10" text-anchor="middle">${escapeCohortHtml(shortLbl)}</text>`,
      `<text x="${cx.toFixed(1)}" y="${(padT + plotH + 27).toFixed(1)}" fill="#94a3b8" font-size="9" text-anchor="middle">n=${b.n}</text>`,
    );
  }

  parts.push("</svg>");
  return parts.join("");
}

export function buildCohortReportHtml(
  result: CohortSummaryResult,
  opts: { maxTableRows?: number; generatedAt?: string } = {},
): string {
  const maxRows = Math.max(1, Math.floor(opts.maxTableRows ?? DEFAULT_COHORT_REPORT_MAX_ROWS));
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const rootLabel = result.root ? `/data/${result.root}` : "/data";
  const includeRoiCols =
    result.maskMode === "dseg_all_labels" ||
    result.roiLabel > 0 ||
    result.rows.some((r) => r.roiLabel !== undefined);

  const exclReasons = new Map<string, number>();
  for (const r of result.rows) {
    if (!r.included) {
      const k = r.excludedReason || "excluded";
      exclReasons.set(k, (exclReasons.get(k) ?? 0) + 1);
    }
  }

  const { title: chartTitle, bars } = buildSummaryBars(result);
  const chartSvg = buildInlineSvgChart(chartTitle, bars);

  const displayRows = result.rows.slice(0, maxRows);
  const truncatedTable = result.rows.length > maxRows;

  const is4dQc = result.maskMode === "fmri_dwi_4d_qc";
  const isEegQc = result.maskMode === "eeg_bids_qc";
  const headers = is4dQc
    ? [
        "Participant",
        "Scan",
        "Kind",
        "Frames",
        "QC",
        "Included",
        "Mean tSNR",
        "DVARS Med",
        "Spikes",
        "Mean FD (mm)",
        "FD>0.5%",
        "DWI Shells",
        "DWI Status",
        ...result.participantsColumns,
        "Reason",
      ]
    : isEegQc
      ? [
          "Participant",
          "Recording",
          "Format",
          "Ch (Bad)",
          "Fs (Hz)",
          "Dur / Span (s)",
          "Events",
          "BAD Segs (s)",
          "Trial Types",
          "QC",
          "Included",
          ...result.participantsColumns,
          "Warnings / Reason",
        ]
      : [
          "Participant",
          "Scan",
          ...(includeRoiCols ? ["ROI Label", "ROI Name"] : []),
          "QC",
          "Included",
          "Vol (mm³)",
          "Mean",
          "SD (ddof=0)",
          "Median",
          "IQR",
          ...result.participantsColumns,
          "Reason",
        ];

  const theadHtml = `<tr>${headers.map((h) => `<th>${escapeCohortHtml(h)}</th>`).join("")}</tr>`;
  const tbodyHtml = displayRows
    .map((r) => {
      const cells = is4dQc
        ? [
            r.participantId || "—",
            r.scanPath,
            r.scanKind || "—",
            r.frames4d !== undefined ? String(r.frames4d) : "n/a",
            r.qcStatus,
            r.included ? "yes" : "no",
            r.meanTsnr !== undefined ? fmtNum(r.meanTsnr, 2) : "n/a",
            r.dvarsMedian !== undefined ? fmtNum(r.dvarsMedian, 3) : "n/a",
            r.dvarsSpikeCount !== undefined
              ? (r.dvarsSpikeFrames ? `${r.dvarsSpikeCount} [${r.dvarsSpikeFrames}]` : String(r.dvarsSpikeCount))
              : "n/a",
            r.meanFdMm !== undefined ? fmtNum(r.meanFdMm, 3) : "n/a",
            r.fdOver05Pct !== undefined ? `${fmtNum(r.fdOver05Pct, 1)}%` : "n/a",
            r.dwiShells || "—",
            r.dwiOk !== undefined ? (r.dwiOk ? (r.dwiWarnings ? `ok (${r.dwiWarnings})` : "ok") : `err: ${r.dwiWarnings || "invalid"}`) : "—",
            ...result.participantsColumns.map((c) => r.participants[c] || "n/a"),
            r.excludedReason || r.motionWarnings || "",
          ]
        : isEegQc
          ? [
              r.participantId || "—",
              r.scanPath,
              r.eegFormat ? (r.eegDiscontinuous ? `${r.eegFormat} (D)` : r.eegFormat) : "—",
              r.eegChannelCount !== undefined
                ? (r.eegBadChannelCount !== undefined ? `${r.eegChannelCount} (${r.eegBadChannelCount})` : String(r.eegChannelCount))
                : "n/a",
              r.eegSampleRateHz !== undefined ? fmtNum(r.eegSampleRateHz, 1) : "n/a",
              r.eegRecordedDurationSec !== undefined
                ? (r.eegDiscontinuous && r.eegTotalSpanSec !== undefined
                    ? `${fmtNum(r.eegRecordedDurationSec, 1)} / ${fmtNum(r.eegTotalSpanSec, 1)}`
                    : fmtNum(r.eegRecordedDurationSec, 1))
                : "n/a",
              r.eegEventCount !== undefined ? String(r.eegEventCount) : "n/a",
              r.eegBadSegments !== undefined
                ? `${r.eegBadSegments} (${fmtNum(r.eegBadSegmentSec ?? 0, 1)}s)`
                : "n/a",
              r.eegTrialTypes || "—",
              r.qcStatus,
              r.included ? "yes" : "no",
              ...result.participantsColumns.map((c) => r.participants[c] || "n/a"),
              r.excludedReason || r.eegWarnings || "",
            ]
          : [
              r.participantId || "—",
              r.scanPath,
              ...(includeRoiCols
                ? [r.roiLabel !== undefined ? String(r.roiLabel) : "n/a", r.roiName || ""]
                : []),
              r.qcStatus,
              r.included ? "yes" : "no",
              fmtNum(r.volumeMm3, 1),
              fmtNum(r.mean, 4),
              fmtNum(r.std, 4),
              fmtNum(r.median, 4),
              fmtNum(r.iqr, 4),
              ...result.participantsColumns.map((c) => r.participants[c] || "n/a"),
              r.excludedReason || "",
            ];
      return `<tr class="${r.included ? "inc" : "exc"}">${cells.map((c) => `<td>${escapeCohortHtml(c)}</td>`).join("")}</tr>`;
    })
    .join("\n");

  const warningsHtml = result.warnings.length
    ? `<section class="warn"><h2>Warnings</h2><ul>${result.warnings.map((w) => `<li>${escapeCohortHtml(w)}</li>`).join("")}</ul></section>`
    : "";

  const exclHtml = exclReasons.size
    ? `<section class="card"><h2>Exclusion Breakdown</h2><p>${[...exclReasons.entries()]
        .map(([k, n]) => `<code>${escapeCohortHtml(k)}</code>: ${n}`)
        .join(" · ")}</p></section>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Neurodesk BIDS Cohort Report — ${escapeCohortHtml(rootLabel)}</title>
<style>
  body { margin: 0; padding: 20px; background: #0b1120; color: #e2e8f0; font: 13px/1.5 system-ui, -apple-system, sans-serif; }
  h1 { margin: 0 0 4px; font-size: 20px; }
  h2 { margin: 0 0 8px; font-size: 14px; color: #cbd5e1; }
  .meta { color: #94a3b8; font-size: 12px; margin-bottom: 16px; }
  .cards { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 16px; }
  .kpi { background: #111827; border: 1px solid #1e293b; border-radius: 6px; padding: 10px 14px; min-width: 120px; }
  .kpi .lbl { color: #94a3b8; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi .val { font-size: 20px; font-weight: 700; margin-top: 2px; }
  .card { background: #111827; border: 1px solid #1e293b; border-radius: 6px; padding: 12px; margin-bottom: 16px; }
  .warn { background: #3b1d08; border: 1px solid #b45309; border-radius: 6px; padding: 10px 14px; margin-bottom: 16px; color: #fde68a; }
  .warn ul { margin: 4px 0 0; padding-left: 18px; }
  .table-wrap { overflow-x: auto; border: 1px solid #1e293b; border-radius: 6px; }
  table { width: 100%; border-collapse: collapse; font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #1e293b; white-space: nowrap; }
  th { background: #111827; color: #cbd5e1; }
  tr.exc { opacity: 0.65; }
  code { background: #1e293b; padding: 1px 4px; border-radius: 3px; }
</style>
</head>
<body>
  <h1>Neurodesk BIDS Cohort Summary Report</h1>
  <div class="meta">Root: <code>${escapeCohortHtml(rootLabel)}</code> · Mode: <code>${escapeCohortHtml(result.maskMode)}</code> · Generated: ${escapeCohortHtml(generatedAt)}</div>
  <section class="cards">
    <div class="kpi"><div class="lbl">Total Scans</div><div class="val">${result.totalScans}</div></div>
    <div class="kpi"><div class="lbl">Included Scans</div><div class="val">${result.includedScans}</div></div>
    <div class="kpi"><div class="lbl">Excluded Scans</div><div class="val">${result.excludedScans}</div></div>
    <div class="kpi"><div class="lbl">Summary Rows</div><div class="val">${result.rows.length}</div></div>
  </section>
  ${warningsHtml}
  ${exclHtml}
  ${chartSvg ? `<section class="card">${chartSvg}</section>` : ""}
  <section class="table-wrap">
    <table>
      <thead>${theadHtml}</thead>
      <tbody>${tbodyHtml}</tbody>
    </table>
  </section>
  ${truncatedTable ? `<p class="meta">Showing first ${maxRows.toLocaleString()} of ${result.rows.length.toLocaleString()} rows. Export <code>group_summary.tsv</code> for the complete dataset.</p>` : ""}
</body>
</html>
`;
}
