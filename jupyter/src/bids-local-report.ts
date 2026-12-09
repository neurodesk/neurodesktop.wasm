import type { BidsIssueSeverity, BridgeBidsFinding, BridgeBidsInspection } from "./bridge.ts";
import type { BidsHealthSummary } from "./bids-health.ts";
import { ACTIVE_TAB_CSS, BTN_CSS } from "./bids-ui.ts";

export interface LocalReportRenderOptions {
  container: HTMLDivElement;
  report: BridgeBidsInspection;
  health?: BidsHealthSummary;
  severityFilter: "all" | BidsIssueSeverity;
  displayAvailable: boolean;
  onSelectSeverity: (next: "all" | BidsIssueSeverity) => void;
  onOpenQcGallery: (root: string) => void;
  onOpenCohort: (root: string) => void;
  onOpenPath: (wsPath: string) => void;
  onOpenInGuiApp: (wsPath: string) => void;
}

/**
 * Renders the local BIDS inspection summary, severity filters, finding cards,
 * and "Open in GUI…" launch actions inside `container`.
 */
export function renderLocalBidsReport(options: LocalReportRenderOptions): void {
  const {
    container,
    report,
    health,
    severityFilter,
    displayAvailable,
    onSelectSeverity,
    onOpenQcGallery,
    onOpenCohort,
    onOpenPath,
    onOpenInGuiApp,
  } = options;

  container.replaceChildren();
  const allFindings: BridgeBidsFinding[] = health ? health.findings : report.findings;

  const summary = document.createElement("div");
  summary.style.cssText =
    "border:1px solid var(--jp-border-color2);border-radius:6px;padding:8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";
  const heading = document.createElement("strong");
  heading.textContent = report.datasetName
    ? `${report.datasetName}${report.bidsVersion ? ` (BIDS ${report.bidsVersion})` : ""}`
    : `/data${report.root ? `/${report.root}` : ""}`;
  const counts = document.createElement("div");
  counts.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
  const eegPart = report.eegCount ? ` · ${report.eegCount} EEG file(s)` : "";
  const probePart = health ? ` · probed ${health.probedImaging} NIfTI / ${health.probedEeg} EEG` : "";
  counts.textContent = `${report.imagingCount} imaging file(s)${eegPart} · ${report.subjects.length} subject(s) · ${report.modalities.join(", ") || "no modality dirs"}${probePart}`;

  const actionRow = document.createElement("div");
  actionRow.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;";
  const qcBtn = document.createElement("button");
  qcBtn.type = "button";
  qcBtn.textContent = "Open in QC Gallery";
  qcBtn.style.cssText = BTN_CSS;
  qcBtn.addEventListener("click", () => onOpenQcGallery(report.root));

  const cohortBtn = document.createElement("button");
  cohortBtn.type = "button";
  cohortBtn.textContent = "Open in Cohort Summary";
  cohortBtn.setAttribute("data-testid", "nd-bids-open-cohort");
  cohortBtn.style.cssText = BTN_CSS;
  cohortBtn.addEventListener("click", () => onOpenCohort(report.root));

  actionRow.append(qcBtn, cohortBtn);

  const firstImagingCandidate = report.candidates?.imaging?.[0]?.wsPath;
  if (displayAvailable && firstImagingCandidate) {
    const guiBtn = document.createElement("button");
    guiBtn.type = "button";
    guiBtn.textContent = "Open in GUI App…";
    guiBtn.setAttribute("data-testid", "nd-bids-open-gui");
    guiBtn.title = `Open /data/${firstImagingCandidate} in a Neurodesk X11 GUI app`;
    guiBtn.style.cssText = BTN_CSS;
    guiBtn.addEventListener("click", () => onOpenInGuiApp(firstImagingCandidate));
    actionRow.append(guiBtn);
  }

  summary.append(heading, counts, actionRow);

  if (report.partialWorkspace && report.absentNotes.length > 0) {
    const noteBox = document.createElement("div");
    noteBox.style.cssText =
      "margin-top:4px;padding:5px 7px;border-radius:4px;background:var(--jp-layout-color2);font-size:11px;color:var(--jp-ui-font-color2);";
    const noteTitle = document.createElement("strong");
    noteTitle.textContent = "Absent from this local workspace:";
    noteBox.append(noteTitle);
    for (const note of report.absentNotes) {
      const line = document.createElement("div");
      line.textContent = `• ${note}`;
      noteBox.append(line);
    }
    summary.append(noteBox);
  }
  container.append(summary);

  if (!allFindings.length) {
    const clean = document.createElement("div");
    clean.setAttribute("data-testid", "nd-bids-health-clean");
    clean.style.cssText =
      "padding:6px 8px;border:1px solid var(--jp-border-color2);border-radius:4px;color:var(--jp-success-color1, #2e7d32);font-size:11px;";
    clean.textContent = "No BIDS metadata or header integrity issues found in this local folder.";
    container.append(clean);
    return;
  }

  const errCount = allFindings.filter((f) => f.severity === "error").length;
  const warnCount = allFindings.filter((f) => f.severity === "warning").length;
  const infoCount = allFindings.filter((f) => f.severity === "info").length;

  const filterBar = document.createElement("div");
  filterBar.setAttribute("data-testid", "nd-bids-severity-filters");
  filterBar.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;";
  const chips: { key: "all" | BidsIssueSeverity; label: string }[] = [
    { key: "all", label: `All (${allFindings.length})` },
    { key: "error", label: `Errors (${errCount})` },
    { key: "warning", label: `Warnings (${warnCount})` },
    { key: "info", label: `Info (${infoCount})` },
  ];
  for (const chip of chips) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = chip.label;
    btn.setAttribute("data-severity", chip.key);
    btn.style.cssText = severityFilter === chip.key ? ACTIVE_TAB_CSS : BTN_CSS;
    btn.addEventListener("click", () => onSelectSeverity(chip.key));
    filterBar.append(btn);
  }
  container.append(filterBar);

  const order: Record<string, number> = { error: 0, warning: 1, info: 2 };
  const filtered = allFindings.filter((f) => severityFilter === "all" || f.severity === severityFilter);
  const sorted = [...filtered].sort((a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3));

  if (!sorted.length) {
    const none = document.createElement("div");
    none.style.cssText = "padding:6px 8px;font-size:11px;color:var(--jp-ui-font-color2);";
    none.textContent = `No ${severityFilter} findings.`;
    container.append(none);
    return;
  }

  for (const item of sorted.slice(0, 150)) {
    const row = document.createElement("div");
    const borderColor =
      item.severity === "error"
        ? "var(--jp-error-color1, #d32f2f)"
        : item.severity === "warning"
          ? "var(--jp-warn-color1, #ed6c02)"
          : "var(--jp-border-color2)";
    row.style.cssText =
      `border:1px solid var(--jp-border-color2);border-left:3px solid ${borderColor};border-radius:4px;padding:6px 7px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:3px;`;

    const topLine = document.createElement("div");
    topLine.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:10px;";
    const badge = document.createElement("strong");
    badge.style.textTransform = "uppercase";
    badge.textContent = `${item.severity} · ${item.code}`;
    topLine.append(badge);

    if (item.openPath) {
      const btnGroup = document.createElement("div");
      btnGroup.style.cssText = "display:inline-flex;gap:4px;";
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.textContent = "Open";
      openBtn.title = `Open /data/${item.openPath}`;
      openBtn.style.cssText =
        "padding:1px 6px;border:1px solid var(--jp-border-color1);border-radius:3px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:10px;";
      const target = item.openPath;
      openBtn.addEventListener("click", () => onOpenPath(target));
      btnGroup.append(openBtn);

      if (displayAvailable && /\.(nii|nii\.gz|mgh|mgz|gii|trk|tck|dcm|edf|bdf|vhdr|set|fif)$/i.test(target)) {
        const guiBtn = document.createElement("button");
        guiBtn.type = "button";
        guiBtn.textContent = "GUI…";
        guiBtn.title = `Open /data/${target} in a Neurodesk X11 GUI app`;
        guiBtn.style.cssText =
          "padding:1px 6px;border:1px solid var(--jp-border-color1);border-radius:3px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:10px;";
        guiBtn.addEventListener("click", () => onOpenInGuiApp(target));
        btnGroup.append(guiBtn);
      }
      topLine.append(btnGroup);
    }

    const pathEl = document.createElement("div");
    pathEl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
    pathEl.textContent = item.path;

    const msgEl = document.createElement("div");
    msgEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.35;";
    msgEl.textContent = item.message;

    row.append(topLine, pathEl, msgEl);
    container.append(row);
  }

  if (sorted.length > 150) {
    const more = document.createElement("div");
    more.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);padding:4px 2px;";
    more.textContent = `Showing first 150 of ${sorted.length} matching findings.`;
    container.append(more);
  }
}
