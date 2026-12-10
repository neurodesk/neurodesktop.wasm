import type { JupyterFrontEnd } from "@jupyterlab/application";
import { showErrorMessage } from "@jupyterlab/apputils";
import { errorMessage, getBridge } from "./bridge.ts";
import { reconcileDraftStorage, type OverlayDisplayMode, type QcEntry } from "./qc-entries.ts";
import { drawMosaicCanvas } from "./qc-mosaic-canvas.ts";
import {
  escapeHtml,
  escapeSpreadsheetTsvField,
  escapeTsvField,
  QC_TSV_SPREADSHEET_FORMAT,
} from "./qc-report.ts";

const MAX_REPORT_IMAGES = 60;
const MAX_REPORT_PNG_BYTES = 6 * 1024 * 1024;

export interface QcExportContext {
  app: JupyterFrontEnd;
  isDisposed: () => boolean;
  isScanning: () => boolean;
  getScanGen: () => number;
  getRoot: () => string;
  getTsvPath: () => string;
  setTsvPath: (path: string) => void;
  getLastLoadedTsvMtime: () => number | undefined;
  setLastLoadedTsvMtime: (mtime: number) => void;
  getDraftKey: () => string;
  getEntries: () => readonly QcEntry[];
  getVisibleEntries: () => QcEntry[];
  getOverlayMode: () => OverlayDisplayMode;
  reconcileInMemoryDrafts: (exportedDraftTokens: Map<string, string | undefined>, mtime: number) => void;
  setStatus: (text: string) => void;
  exportHtmlBtn: HTMLButtonElement;
  exportTsvBtn: HTMLButtonElement;
}

export async function exportQcHtmlReport(ctx: QcExportContext): Promise<void> {
  if (ctx.isScanning()) return;
  const bridge = getBridge();
  const allEntries = ctx.getEntries();
  const visible = ctx.getVisibleEntries();
  const isFiltered = visible.length !== allEntries.length;
  const targetEntries = visible;
  const root = ctx.getRoot();
  const rawReportPath = root ? `${root}/qc_report.html` : "qc_report.html";
  const mappedReport = bridge.outputPathFor
    ? bridge.outputPathFor(rawReportPath)
    : { path: rawReportPath, redirected: false };
  const reportPath = mappedReport.path;

  const counts = { pass: 0, warn: 0, fail: 0, unrated: 0 };
  for (const e of targetEntries) counts[e.rating]++;

  let embeddedCount = 0;
  let embeddedBytes = 0;
  let capped = false;
  const cardHtml: string[] = [];

  for (const e of targetEntries) {
    let imgTag = `<div class="thumb-placeholder">No thumbnail rendered</div>`;
    if (e.mosaic && embeddedCount < MAX_REPORT_IMAGES && embeddedBytes < MAX_REPORT_PNG_BYTES) {
      const c = document.createElement("canvas");
      drawMosaicCanvas(c, e.mosaic, ctx.getOverlayMode());
      const dataUrl = c.toDataURL("image/png");
      if (embeddedBytes + dataUrl.length <= MAX_REPORT_PNG_BYTES) {
        embeddedBytes += dataUrl.length;
        embeddedCount++;
        imgTag = `<img src="${dataUrl}" alt="${escapeHtml(e.path)}" />`;
      } else {
        capped = true;
        imgTag = `<div class="thumb-placeholder">Thumbnail omitted (report byte cap reached)</div>`;
      }
    } else if (e.mosaic) {
      capped = true;
      imgTag = `<div class="thumb-placeholder">Thumbnail omitted (max ${MAX_REPORT_IMAGES} embedded PNGs)</div>`;
    }

    const dims = e.mosaic
      ? `${e.mosaic.dims.join("×")} · ${e.mosaic.voxelMm.map((v) => v.toFixed(2)).join("×")} mm`
      : `${(e.size / 1024).toFixed(1)} KB`;
    cardHtml.push(
      `<article class="card rating-${escapeHtml(e.rating)}">` +
        `<div class="card-head"><span class="path">${escapeHtml(e.path)}</span><span class="badge badge-${escapeHtml(e.rating)}">${escapeHtml(e.rating.toUpperCase())}</span></div>` +
        `<div class="thumb">${imgTag}</div>` +
        `<div class="meta">${escapeHtml(e.subject || "—")} · ${escapeHtml(dims)}</div>` +
        (e.note ? `<div class="note">${escapeHtml(e.note)}</div>` : "") +
      `</article>`,
    );
  }

  const scopeLabel = isFiltered
    ? `Filtered view (${targetEntries.length} of ${allEntries.length} total volumes)`
    : `All scanned volumes (${targetEntries.length} total)`;
  const capNote = capped
    ? `<p class="cap-note">Embedded PNG thumbnails were bounded to ${embeddedCount} image(s) (${(embeddedBytes / (1024 * 1024)).toFixed(2)} MB) to keep the standalone report fast to open.</p>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Neurodesk QC Report — ${escapeHtml(root || "/data")}</title>
<style>
  body { margin: 0; padding: 20px; font-family: system-ui, -apple-system, sans-serif; background: #111318; color: #e6e8ec; }
  header { margin-bottom: 18px; border-bottom: 1px solid #2c313b; padding-bottom: 12px; }
  h1 { margin: 0 0 6px; font-size: 20px; }
  .summary { font-size: 13px; color: #b4bcc8; }
  .cap-note { font-size: 12px; color: #f5c46b; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(310px, 1fr)); gap: 12px; }
  .card { background: #181c24; border: 1px solid #2c313b; border-radius: 6px; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  .path { font-family: ui-monospace, Menlo, monospace; font-size: 11px; word-break: break-all; }
  .badge { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 3px; flex-shrink: 0; }
  .badge-pass { background: #1c4a35; color: #4cc38a; }
  .badge-warn { background: #4a3a18; color: #f5c46b; }
  .badge-fail { background: #4a1e22; color: #ff6b6b; }
  .badge-unrated { background: #262b35; color: #9aa1ad; }
  .thumb img { width: 100%; height: auto; display: block; border-radius: 4px; }
  .thumb-placeholder { padding: 20px; text-align: center; font-size: 11px; color: #8a92a0; background: #111318; border-radius: 4px; }
  .meta { font-size: 11px; color: #9aa1ad; }
  .note { font-size: 12px; color: #e6e8ec; background: #111318; padding: 5px 7px; border-radius: 4px; }
</style>
</head>
<body>
<header>
  <h1>Neurodesk QC Report — ${escapeHtml(root ? `/data/${root}` : "/data")}</h1>
  <div class="summary">${escapeHtml(scopeLabel)} · Pass: ${counts.pass} · Warn: ${counts.warn} · Fail: ${counts.fail} · Unrated: ${counts.unrated} · Generated: ${escapeHtml(new Date().toISOString())}</div>
  ${capNote}
</header>
<section class="grid">
${cardHtml.join("\n")}
</section>
</body>
</html>
`;

  ctx.exportHtmlBtn.disabled = true;
  try {
    if (mappedReport.redirected) {
      const slash = reportPath.lastIndexOf("/");
      if (slash > 0) await bridge.mkdir(reportPath.slice(0, slash));
    }
    await bridge.write(reportPath, new TextEncoder().encode(html));
    ctx.setStatus(
      `Exported self-contained HTML QC report (${targetEntries.length} volume(s), ${embeddedCount} embedded PNG(s)) to /data/${reportPath}${mappedReport.redirected ? " (read-only mount redirected)" : ""}.`,
    );
    await ctx.app.commands.execute("filebrowser:refresh").catch(() => {});
  } catch (err) {
    void showErrorMessage("Export HTML Report Failed", errorMessage(err));
  } finally {
    if (!ctx.isDisposed()) ctx.exportHtmlBtn.disabled = false;
  }
}

export async function copyQcWarnFailPaths(entries: readonly QcEntry[], setStatus: (text: string) => void): Promise<void> {
  const flagged = entries.filter((e) => e.rating === "warn" || e.rating === "fail");
  if (!flagged.length) {
    setStatus("No volumes are currently rated Warn or Fail.");
    return;
  }
  const text = flagged.map((e) => `/data/${e.path}`).join("\n");
  try {
    await navigator.clipboard.writeText(text);
    setStatus(`Copied ${flagged.length} Warn/Fail volume path(s) to clipboard.`);
  } catch {
    setStatus(`Warn/Fail paths (${flagged.length}): ${flagged.map((e) => e.path).join(", ")}`);
  }
}

export async function exportQcTsv(ctx: QcExportContext): Promise<void> {
  if (ctx.isScanning()) return;
  const bridge = getBridge();
  const scanGen = ctx.getScanGen();
  const tsvPath = ctx.getTsvPath();
  const draftKey = ctx.getDraftKey();
  const expectedMtime = ctx.getLastLoadedTsvMtime();
  const entries = ctx.getEntries().map((e) => ({ ...e }));
  const exportedDraftTokens = new Map(entries.map((e) => [e.path, e.draftEditToken]));

  ctx.exportTsvBtn.disabled = true;
  try {
    const mappedWrite = bridge.outputPathFor ? bridge.outputPathFor(tsvPath) : { path: tsvPath, redirected: false };
    const writePath = mappedWrite.path;
    try {
      const st = await bridge.stat(writePath);
      if (scanGen !== ctx.getScanGen() || ctx.isDisposed()) return;
      if (entries.length === 0) {
        const ok = window.confirm(`No volumes are loaded. Overwrite existing ${writePath} with an empty table?`);
        if (!ok) return;
      } else if (expectedMtime === undefined) {
        const ok = window.confirm(`${writePath} was created outside this QC session. Overwrite it?`);
        if (!ok) return;
      } else if (st.mtimeMs !== expectedMtime) {
        const ok = window.confirm(`${writePath} was modified outside this QC session. Overwrite it?`);
        if (!ok) return;
      }
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const msg = errorMessage(err);
      if (!(code === "ENOENT" || /ENOENT|not found|no such file/i.test(msg))) {
        throw err;
      }
    }

    if (scanGen !== ctx.getScanGen() || ctx.isDisposed()) return;

    // Append overlay & format-marker columns at the END so legacy positional readers remain backwards-compatible.
    const header =
      "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint\ttsv_format";
    const rows = entries.map((e) => {
      const dims = e.mosaic ? e.mosaic.dims.join("x") : "";
      const vox = e.mosaic ? e.mosaic.voxelMm.map((v) => v.toFixed(3)).join("x") : "";
      return [
        escapeTsvField(e.path),
        escapeSpreadsheetTsvField(e.subject),
        e.rating,
        escapeSpreadsheetTsvField(e.note),
        dims,
        vox,
        String(e.ratedSize ?? e.size),
        String(Math.round(e.ratedMtimeMs ?? e.mtimeMs)),
        e.updatedAt ?? "",
        e.ratedFingerprint ?? e.mosaic?.fingerprint ?? "",
        escapeTsvField(e.ratedOverlayPath ?? e.mosaic?.overlayPath ?? ""),
        e.ratedOverlayFingerprint ?? e.mosaic?.overlayFingerprint ?? "",
        QC_TSV_SPREADSHEET_FORMAT,
      ].join("\t");
    });

    const slash = writePath.lastIndexOf("/");
    if (slash > 0) await bridge.mkdir(writePath.slice(0, slash));
    await bridge.write(writePath, new TextEncoder().encode([header, ...rows].join("\n") + "\n"));
    const st = await bridge.stat(writePath);
    reconcileDraftStorage(draftKey, exportedDraftTokens, st.mtimeMs);
    if (scanGen === ctx.getScanGen() && !ctx.isDisposed()) {
      ctx.setTsvPath(writePath);
      ctx.setLastLoadedTsvMtime(st.mtimeMs);
      ctx.reconcileInMemoryDrafts(exportedDraftTokens, st.mtimeMs);
      ctx.setStatus(`Saved ${rows.length} QC rating(s) to /data/${writePath}.`);
    }
    await ctx.app.commands.execute("filebrowser:refresh").catch(() => {});
  } catch (err) {
    void showErrorMessage("Export QC TSV Failed", errorMessage(err));
  } finally {
    if (!ctx.isScanning() && !ctx.isDisposed()) {
      ctx.exportTsvBtn.disabled = false;
    }
  }
}
