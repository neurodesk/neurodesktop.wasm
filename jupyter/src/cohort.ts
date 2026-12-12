import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICommandPalette, showErrorMessage } from "@jupyterlab/apputils";
import { Widget } from "@lumino/widgets";
import { errorMessage, getBridge } from "./bridge.ts";
import { runBidsHealthProbes } from "./bids-health.ts";
import {
  runCohortSummary,
  serializeCohortSummaryTsv,
  type CohortMaskMode,
  type CohortRuntimeDeps,
  type CohortSummaryResult,
} from "./cohort-engine.ts";
import {
  buildCohortVolumetryNotebook,
  discoverAtlasCandidates,
  formatCohortVolumetryLongTsv,
  formatCohortVolumetryWideTsv,
  runBatchAtlasVolumetry,
  type CohortVolumetryResult,
} from "./cohort-volumetry.ts";
import { buildCohortAnalysisNotebook } from "./cohort-notebook.ts";
import { buildCohortReportHtml } from "./cohort-report.ts";
import { deriveDwiSidecarPaths, inspectDwiSidecars } from "./dwi-core.ts";
import { parseBidsEventsTsv } from "./eeg-bids-models.ts";
import {
  buildFilterChain,
  computeErpAverage,
  extractBadIntervals,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  intervalOverlapsBad,
  isBadEventLabel,
  parseElectrodeLabel,
  voltageScaleToUv,
} from "./eeg-dsp.ts";
import { extractChannelEpochs } from "./eeg-epochs.ts";
import {
  formatGrandAverageErpCsv,
  renderGrandAverageErpSvgString,
  runCohortGrandAverageErp,
  type GrandAverageErpResult,
  type GrandAverageSubjectInput,
} from "./eeg-grand-avg.ts";
import { openEegRecording, probeEegHeaderSummary } from "./eeg-parsers.ts";
import { computeFmriQcFromFrameStream } from "./fmri-qc-core.ts";
import { deriveMotionSidecarCandidates, inspectMotionSidecarText } from "./motion-core.ts";
import {
  checkOverlayGeometry,
  classifyOverlayRule,
  computeContentFingerprint,
  parseNiftiHeader,
  readBoundedFrame0,
  readVoxel,
  streamNiftiFrames,
} from "./nifti-slices.ts";
import { CMD_OPEN_COHORT_WORKBENCH } from "./command-ids.ts";
import { hasUnsavedQcDrafts } from "./qc-drafts.ts";
import {
  escapeSpreadsheetTsvField,
  escapeTsvField,
  unescapeSpreadsheetTsvField,
  unescapeTsvField,
} from "./qc-report.ts";

const COHORT_DEPS: CohortRuntimeDeps = {
  readBoundedFrame0,
  streamNiftiFrames,
  computeFmriQcFromFrameStream,
  deriveDwiSidecarPaths,
  inspectDwiSidecars,
  deriveMotionSidecarCandidates,
  inspectMotionSidecarText,
  probeEegHeaderSummary,
  readVoxel,
  computeContentFingerprint,
  checkOverlayGeometry,
  classifyOverlayRule,
  escapeTsvField,
  unescapeTsvField,
  escapeSpreadsheetTsvField,
  unescapeSpreadsheetTsvField,
};

export { CMD_OPEN_COHORT_WORKBENCH };

const BTN_CSS =
  "padding:4px 9px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:12px;";
const PRIMARY_CSS =
  "padding:4px 10px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:12px;font-weight:600;";
const INPUT_CSS =
  "padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

export class CohortWorkbenchWidget extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _rootSelect: HTMLSelectElement;
  private readonly _maskModeSelect: HTMLSelectElement;
  private readonly _suffixInput: HTMLInputElement;
  private readonly _labelInput: HTMLInputElement;
  private readonly _exclFailCb: HTMLInputElement;
  private readonly _exclWarnCb: HTMLInputElement;
  private readonly _exclStaleCb: HTMLInputElement;
  private readonly _exclUnratedCb: HTMLInputElement;
  private readonly _runBtn: HTMLButtonElement;
  private readonly _healthBtn: HTMLButtonElement;
  private readonly _cancelBtn: HTMLButtonElement;
  private readonly _exportTsvBtn: HTMLButtonElement;
  private readonly _exportHtmlBtn: HTMLButtonElement;
  private readonly _openNbBtn: HTMLButtonElement;
  private readonly _atlasInput: HTMLInputElement;
  private readonly _runVoluBtn: HTMLButtonElement;
  private readonly _exportVoluBtn: HTMLButtonElement;
  private readonly _openVoluNbBtn: HTMLButtonElement;
  private readonly _statusEl: HTMLDivElement;
  private readonly _healthBannerEl: HTMLDivElement;
  private readonly _warningsEl: HTMLDivElement;
  private readonly _grandAvgHost: HTMLDivElement;
  private readonly _tableHost: HTMLDivElement;

  private _runGen = 0;
  private _healthGen = 0;
  private _grandAvgGen = 0;
  private _voluGen = 0;
  private _voluAbort: AbortController | undefined;
  private _cancelRequested = false;
  private _running = false;
  private _lastResult: CohortSummaryResult | undefined;
  private _lastVolumetryResult: CohortVolumetryResult | undefined;
  private _lastVoluLongTsvPath: string | undefined;
  private _lastVoluWideTsvPath: string | undefined;
  private _lastGrandAvg: GrandAverageErpResult | undefined;
  private _lastExportedTsvPath: string | undefined;

  constructor(app: JupyterFrontEnd, initialRoot?: string) {
    super();
    this._app = app;
    this.id = "neurodesk-cohort-workbench";
    this.title.label = "BIDS Cohort Summary";
    this.title.closable = true;
    this.addClass("nd-cohort-widget");
    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow:hidden;font-family:var(--jp-ui-font-family);font-size:12px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

    const top = document.createElement("div");
    top.style.cssText =
      "padding:10px 12px;border-bottom:1px solid var(--jp-border-color2);display:flex;flex-direction:column;gap:8px;background:var(--jp-layout-color2);";

    const titleRow = document.createElement("div");
    titleRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;";
    const title = document.createElement("strong");
    title.style.fontSize = "14px";
    title.textContent = "BIDS Cohort & ROI Summary (Zero-VM)";
    const sub = document.createElement("span");
    sub.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    sub.textContent = "Joins participants.tsv + committed qc_ratings.tsv + NIfTI ROI metrics";
    titleRow.append(title, sub);
    top.append(titleRow);

    const row1 = document.createElement("div");
    row1.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:6px;";

    this._rootSelect = document.createElement("select");
    this._rootSelect.setAttribute("aria-label", "BIDS cohort root folder");
    this._rootSelect.setAttribute("data-testid", "nd-cohort-root");
    this._rootSelect.style.cssText = `${INPUT_CSS}min-width:170px;`;

    const refreshRootsBtn = document.createElement("button");
    refreshRootsBtn.type = "button";
    refreshRootsBtn.textContent = "↻";
    refreshRootsBtn.title = "Refresh /data folders";
    refreshRootsBtn.style.cssText = BTN_CSS;
    refreshRootsBtn.addEventListener("click", () => void this._refreshRoots());

    this._maskModeSelect = document.createElement("select");
    this._maskModeSelect.setAttribute("aria-label", "ROI mask mode");
    this._maskModeSelect.setAttribute("data-testid", "nd-cohort-mask-mode");
    this._maskModeSelect.style.cssText = INPUT_CSS;
    this._maskModeSelect.append(
      new Option("Non-zero voxels (whole brain)", "nonzero_voxels"),
      new Option("All finite voxels", "all_voxels"),
      new Option("Auto-paired *_mask / *_dseg / *_probseg", "paired_mask"),
      new Option("All *_dseg labels (parcellation)", "dseg_all_labels"),
      new Option("4D fMRI / DWI QC (tSNR, DVARS, Power FD, .bval/.bvec)", "fmri_dwi_4d_qc"),
      new Option("BIDS EEG Cohort QC (*_eeg.edf/bdf/vhdr + channels/events)", "eeg_bids_qc"),
    );
    this._maskModeSelect.addEventListener("change", () => {
      const disableLabel =
        this._maskModeSelect.value === "dseg_all_labels" ||
        this._maskModeSelect.value === "fmri_dwi_4d_qc" ||
        this._maskModeSelect.value === "eeg_bids_qc";
      this._labelInput.disabled = disableLabel;
      this._labelInput.title = disableLabel
        ? "Disabled in All-Labels, 4D fMRI/DWI QC, and BIDS EEG QC modes"
        : "Integer label ID for *_dseg masks (0 = all non-zero labels)";
      this._suffixInput.placeholder =
        this._maskModeSelect.value === "eeg_bids_qc"
          ? "Suffix filter (default: eeg, or ieeg)"
          : "Suffix filter (e.g. T1w)";
    });

    this._suffixInput = document.createElement("input");
    this._suffixInput.type = "text";
    this._suffixInput.placeholder = "Suffix filter (e.g. T1w)";
    this._suffixInput.setAttribute("aria-label", "BIDS suffix filter");
    this._suffixInput.style.cssText = `${INPUT_CSS}width:130px;`;

    this._labelInput = document.createElement("input");
    this._labelInput.type = "number";
    this._labelInput.min = "0";
    this._labelInput.step = "1";
    this._labelInput.value = "0";
    this._labelInput.title = "Integer label ID for *_dseg masks (0 = all non-zero labels)";
    this._labelInput.setAttribute("aria-label", "ROI label ID");
    this._labelInput.style.cssText = `${INPUT_CSS}width:68px;`;

    this._runBtn = document.createElement("button");
    this._runBtn.type = "button";
    this._runBtn.textContent = "Run Summary";
    this._runBtn.setAttribute("data-testid", "nd-cohort-run");
    this._runBtn.style.cssText = PRIMARY_CSS;
    this._runBtn.addEventListener("click", () => void this._runSummary());

    this._healthBtn = document.createElement("button");
    this._healthBtn.type = "button";
    this._healthBtn.textContent = "BIDS Health";
    this._healthBtn.title = "Run bounded zero-VM BIDS metadata, NIfTI/qform-sform, DWI, motion, and EEG header integrity check";
    this._healthBtn.setAttribute("data-testid", "nd-cohort-bids-health");
    this._healthBtn.style.cssText = BTN_CSS;
    this._healthBtn.addEventListener("click", () => void this._runBidsHealthCheck());

    this._cancelBtn = document.createElement("button");
    this._cancelBtn.type = "button";
    this._cancelBtn.textContent = "Cancel";
    this._cancelBtn.style.cssText = BTN_CSS;
    this._cancelBtn.hidden = true;
    this._cancelBtn.addEventListener("click", () => {
      this._cancelRequested = true;
      this._cancelBtn.hidden = true;
      this._statusEl.textContent = "Cancelling cohort summary…";
    });

    row1.append(
      document.createTextNode("Root:"),
      this._rootSelect,
      refreshRootsBtn,
      this._maskModeSelect,
      this._suffixInput,
      document.createTextNode("Label:"),
      this._labelInput,
      this._runBtn,
      this._healthBtn,
      this._cancelBtn,
    );
    top.append(row1);

    const row2 = document.createElement("div");
    row2.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:10px;font-size:11px;";

    const makeCb = (label: string, checked: boolean, testId: string) => {
      const wrap = document.createElement("label");
      wrap.style.cssText = "display:inline-flex;align-items:center;gap:4px;cursor:pointer;";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.dataset.testid = testId;
      wrap.append(cb, document.createTextNode(label));
      row2.append(wrap);
      return cb;
    };

    this._exclFailCb = makeCb("Exclude QC Fail", true, "nd-cohort-excl-fail");
    this._exclWarnCb = makeCb("Exclude QC Warn", false, "nd-cohort-excl-warn");
    this._exclStaleCb = makeCb("Exclude Stale QC", false, "nd-cohort-excl-stale");
    this._exclUnratedCb = makeCb("Exclude Unrated", false, "nd-cohort-excl-unrated");

    this._exportTsvBtn = document.createElement("button");
    this._exportTsvBtn.type = "button";
    this._exportTsvBtn.textContent = "Export group_summary.tsv";
    this._exportTsvBtn.setAttribute("data-testid", "nd-cohort-export-tsv");
    this._exportTsvBtn.style.cssText = BTN_CSS;
    this._exportTsvBtn.disabled = true;
    this._exportTsvBtn.addEventListener("click", () => void this._exportTsv());

    this._exportHtmlBtn = document.createElement("button");
    this._exportHtmlBtn.type = "button";
    this._exportHtmlBtn.textContent = "Export HTML Report";
    this._exportHtmlBtn.setAttribute("data-testid", "nd-cohort-export-html");
    this._exportHtmlBtn.title = "Export a script-free CSP-hardened cohort_report.html into /data";
    this._exportHtmlBtn.style.cssText = BTN_CSS;
    this._exportHtmlBtn.disabled = true;
    this._exportHtmlBtn.addEventListener("click", () => void this._exportHtml());

    this._openNbBtn = document.createElement("button");
    this._openNbBtn.type = "button";
    this._openNbBtn.textContent = "Open Group Notebook";
    this._openNbBtn.setAttribute("data-testid", "nd-cohort-open-nb");
    this._openNbBtn.style.cssText = BTN_CSS;
    this._openNbBtn.disabled = true;
    this._openNbBtn.addEventListener("click", () => void this._openGroupNotebook());

    row2.append(this._exportTsvBtn, this._exportHtmlBtn, this._openNbBtn);
    top.append(row2);

    const voluRow = document.createElement("div");
    voluRow.dataset.testid = "nd-cohort-volumetry-bar";
    voluRow.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding-top:4px;border-top:1px dashed var(--jp-border-color2);font-size:11px;";

    const atlasLabel = document.createElement("span");
    atlasLabel.style.fontWeight = "600";
    atlasLabel.textContent = "Batch Atlas Volumetry:";

    this._atlasInput = document.createElement("input");
    this._atlasInput.type = "text";
    this._atlasInput.placeholder = "Atlas .nii.gz path (e.g. atlas_dseg.nii.gz)";
    this._atlasInput.setAttribute("aria-label", "Atlas NIfTI path for batch cohort volumetry");
    this._atlasInput.dataset.testid = "nd-cohort-atlas-path";
    this._atlasInput.style.cssText = `${INPUT_CSS}min-width:210px;`;

    this._runVoluBtn = document.createElement("button");
    this._runVoluBtn.type = "button";
    this._runVoluBtn.textContent = "Run Batch Volumetry";
    this._runVoluBtn.dataset.testid = "cohort-run-volumetry";
    this._runVoluBtn.style.cssText = BTN_CSS;
    this._runVoluBtn.addEventListener("click", () => void this._runBatchVolumetry());

    this._exportVoluBtn = document.createElement("button");
    this._exportVoluBtn.type = "button";
    this._exportVoluBtn.textContent = "Export Volumetry TSV";
    this._exportVoluBtn.dataset.testid = "cohort-export-volumetry";
    this._exportVoluBtn.style.cssText = BTN_CSS;
    this._exportVoluBtn.disabled = true;
    this._exportVoluBtn.addEventListener("click", () => void this._exportVolumetryTsv());

    this._openVoluNbBtn = document.createElement("button");
    this._openVoluNbBtn.type = "button";
    this._openVoluNbBtn.textContent = "Volumetry Stats Notebook";
    this._openVoluNbBtn.dataset.testid = "cohort-volumetry-notebook";
    this._openVoluNbBtn.style.cssText = BTN_CSS;
    this._openVoluNbBtn.disabled = true;
    this._openVoluNbBtn.addEventListener("click", () => void this._openVolumetryNotebook());

    voluRow.append(atlasLabel, this._atlasInput, this._runVoluBtn, this._exportVoluBtn, this._openVoluNbBtn);
    top.append(voluRow);

    this._statusEl = document.createElement("div");
    this._statusEl.dataset.testid = "nd-cohort-status";
    this._statusEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    this._statusEl.textContent = "Select a BIDS folder in /data and click Run Summary.";
    top.append(this._statusEl);

    this._healthBannerEl = document.createElement("div");
    this._healthBannerEl.dataset.testid = "nd-cohort-health-banner";
    this._healthBannerEl.style.cssText =
      "display:none;padding:6px 8px;border-radius:4px;border:1px solid var(--jp-border-color1);background:var(--jp-layout-color0);font-size:11px;";
    top.append(this._healthBannerEl);

    this._warningsEl = document.createElement("div");
    this._warningsEl.style.cssText =
      "display:none;padding:6px 8px;border-radius:4px;border:1px solid var(--jp-warn-color1, #ed6c02);background:rgba(237, 108, 2, 0.12);font-size:11px;white-space:pre-line;";
    top.append(this._warningsEl);

    this._grandAvgHost = document.createElement("div");
    this._grandAvgHost.dataset.testid = "nd-cohort-grand-avg-host";
    this._grandAvgHost.style.cssText = "display:none;padding:8px 12px;border-bottom:1px solid var(--jp-border-color2);background:var(--jp-layout-color0);";

    this._tableHost = document.createElement("div");
    this._tableHost.style.cssText = "flex:1 1 auto;overflow:auto;padding:10px 12px;";
    this._tableHost.textContent = "No cohort summary computed yet.";

    this.node.append(top, this._grandAvgHost, this._tableHost);
    void this._refreshRoots(initialRoot);
  }

  public selectRoot(root: string): void {
    void this._refreshRoots(root);
  }

  override dispose(): void {
    this._runGen++;
    this._voluGen++;
    this._voluAbort?.abort();
    this._voluAbort = undefined;
    super.dispose();
  }

  private async _refreshRoots(preferRoot?: string): Promise<void> {
    const prev = preferRoot !== undefined ? preferRoot.replace(/^\/+|\/+$/g, "") : this._rootSelect.value;
    this._rootSelect.replaceChildren();
    this._rootSelect.append(new Option("/data (workspace root)", ""));
    try {
      const entries = await getBridge().list("");
      const dirs = entries
        .filter((e) => e.dir && !e.symlink && !e.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirs) {
        this._rootSelect.append(new Option(`/data/${d.name}`, d.name));
      }
      if (prev && dirs.some((d) => d.name === prev)) {
        this._rootSelect.value = prev;
      } else if (prev === "") {
        this._rootSelect.value = "";
      }
    } catch {}
  }

  private async _runSummary(): Promise<void> {
    const gen = ++this._runGen;
    this._cancelRequested = false;
    this._running = true;
    this._runBtn.disabled = true;
    this._cancelBtn.hidden = false;
    this._exportTsvBtn.disabled = true;
    this._exportHtmlBtn.disabled = true;
    this._openNbBtn.disabled = true;
    this._lastExportedTsvPath = undefined;
    this._warningsEl.style.display = "none";

    const root = this._rootSelect.value;
    const maskMode = this._maskModeSelect.value as CohortMaskMode;
    const roiLabel = Math.max(0, Math.floor(Number(this._labelInput.value) || 0));
    const suffixFilter = this._suffixInput.value.trim();

    this._statusEl.textContent = `Scanning /data/${root || "."}…`;
    try {
      const bridge = getBridge();
      const res = await runCohortSummary(bridge, COHORT_DEPS, {
        root,
        maskMode,
        roiLabel,
        suffixFilter,
        excludeQcFail: this._exclFailCb.checked,
        excludeQcWarn: this._exclWarnCb.checked,
        excludeQcStale: this._exclStaleCb.checked,
        excludeQcUnrated: this._exclUnratedCb.checked,
        hasUnsavedQcDrafts: hasUnsavedQcDrafts(root),
        isCancelled: () => this._cancelRequested || gen !== this._runGen || this.isDisposed,
        onProgress: (done, total, cur) => {
          if (gen !== this._runGen || this.isDisposed) return;
          this._statusEl.textContent = cur
            ? `Aggregating ${done + 1}/${total}: ${cur}`
            : `Completed ${done}/${total} scan(s).`;
        },
      });
      if (gen !== this._runGen || this.isDisposed) return;
      this._lastResult = res;
      this._renderResult(res);
      this._exportTsvBtn.disabled = res.rows.length === 0;
      this._exportHtmlBtn.disabled = res.rows.length === 0;
      this._openNbBtn.disabled = res.rows.length === 0;
      const rowNote = res.rows.length !== res.totalScans ? ` (${res.rows.length} ROI rows)` : "";
      this._statusEl.textContent =
        `Cohort summary: ${res.totalScans} scan(s) · ${res.includedScans} included · ${res.excludedScans} excluded${rowNote}` +
        (res.cancelled ? " (cancelled)" : "");
      this.node.dataset.cohortState = JSON.stringify({
        root: res.root,
        total: res.rows.length,
        totalScans: res.totalScans,
        included: res.includedCount,
        includedScans: res.includedScans,
        excluded: res.excludedCount,
        excludedScans: res.excludedScans,
        warnings: res.warnings.length,
        cancelled: res.cancelled,
      });
    } catch (err) {
      if (gen !== this._runGen || this.isDisposed) return;
      this._statusEl.textContent = `Cohort summary failed: ${errorMessage(err)}`;
      void showErrorMessage("Cohort Summary Error", errorMessage(err));
    } finally {
      if (gen === this._runGen && !this.isDisposed) {
        this._running = false;
        this._cancelRequested = false;
        this._runBtn.disabled = false;
        this._cancelBtn.hidden = true;
        if (this._lastResult && this._lastResult.rows.length > 0) {
          this._exportTsvBtn.disabled = false;
          this._exportHtmlBtn.disabled = false;
          this._openNbBtn.disabled = false;
        }
      }
    }
  }

  private _renderResult(res: CohortSummaryResult): void {
    if (res.warnings.length) {
      this._warningsEl.textContent = res.warnings.map((w) => `⚠ ${w}`).join("\n");
      this._warningsEl.style.display = "block";
    } else {
      this._warningsEl.style.display = "none";
    }

    this._tableHost.replaceChildren();
    if (!res.rows.length) {
      this._tableHost.textContent =
        res.maskMode === "eeg_bids_qc"
          ? `No BIDS EEG recordings (*_eeg.edf/bdf/vhdr) found under /data/${res.root || "."}.`
          : `No NIfTI scans found under /data/${res.root || "."}.`;
      return;
    }

    const includeRoiCols =
      res.maskMode === "dseg_all_labels" ||
      res.roiLabel > 0 ||
      res.rows.some((r) => r.roiLabel !== undefined);
    const is4dQc = res.maskMode === "fmri_dwi_4d_qc";
    const isEegQc = res.maskMode === "eeg_bids_qc";
    const table = document.createElement("table");
    table.style.cssText =
      "width:100%;border-collapse:collapse;font-size:11px;font-family:var(--jp-code-font-family);";
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    const cols = is4dQc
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
          ...res.participantsColumns,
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
            ...res.participantsColumns,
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
            ...res.participantsColumns,
            "Reason",
          ];
    for (const c of cols) {
      const th = document.createElement("th");
      th.textContent = c;
      th.style.cssText =
        "text-align:left;padding:5px 7px;border-bottom:1px solid var(--jp-border-color1);position:sticky;top:0;background:var(--jp-layout-color2);white-space:nowrap;";
      htr.append(th);
    }
    thead.append(htr);

    const tbody = document.createElement("tbody");
    const fmt = (v: number, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : "n/a");
    for (const r of res.rows) {
      const tr = document.createElement("tr");
      tr.style.cssText = r.included ? "" : "opacity:0.65;";
      const vals = is4dQc
        ? [
            r.participantId || "—",
            r.scanPath,
            r.scanKind || "—",
            r.frames4d !== undefined ? String(r.frames4d) : "n/a",
            r.qcStatus,
            r.included ? "yes" : "no",
            r.meanTsnr !== undefined ? fmt(r.meanTsnr, 2) : "n/a",
            r.dvarsMedian !== undefined ? fmt(r.dvarsMedian, 3) : "n/a",
            r.dvarsSpikeCount !== undefined
              ? (r.dvarsSpikeFrames ? `${r.dvarsSpikeCount} [${r.dvarsSpikeFrames}]` : String(r.dvarsSpikeCount))
              : "n/a",
            r.meanFdMm !== undefined ? fmt(r.meanFdMm, 3) : "n/a",
            r.fdOver05Pct !== undefined ? `${fmt(r.fdOver05Pct, 1)}%` : "n/a",
            r.dwiShells || "—",
            r.dwiOk !== undefined ? (r.dwiOk ? (r.dwiWarnings ? `ok (${r.dwiWarnings})` : "ok") : `err: ${r.dwiWarnings || "invalid"}`) : "—",
            ...res.participantsColumns.map((k) => r.participants[k] || "n/a"),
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
              r.eegSampleRateHz !== undefined ? fmt(r.eegSampleRateHz, 1) : "n/a",
              r.eegRecordedDurationSec !== undefined
                ? (r.eegDiscontinuous && r.eegTotalSpanSec !== undefined
                    ? `${fmt(r.eegRecordedDurationSec, 1)} / ${fmt(r.eegTotalSpanSec, 1)}`
                    : fmt(r.eegRecordedDurationSec, 1))
                : "n/a",
              r.eegEventCount !== undefined ? String(r.eegEventCount) : "n/a",
              r.eegBadSegments !== undefined
                ? `${r.eegBadSegments} (${fmt(r.eegBadSegmentSec ?? 0, 1)}s)`
                : "n/a",
              r.eegTrialTypes || "—",
              r.qcStatus,
              r.included ? "yes" : "no",
              ...res.participantsColumns.map((k) => r.participants[k] || "n/a"),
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
              fmt(r.volumeMm3, 1),
              fmt(r.mean, 4),
              fmt(r.std, 4),
              fmt(r.median, 4),
              fmt(r.iqr, 4),
              ...res.participantsColumns.map((k) => r.participants[k] || "n/a"),
              r.excludedReason || "",
            ];
      vals.forEach((v, colIdx) => {
        const td = document.createElement("td");
        td.style.cssText = "padding:4px 7px;border-bottom:1px solid var(--jp-border-color2);white-space:nowrap;";
        if (colIdx === 1 && v) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = v;
          btn.title = isEegQc ? `Open /data/${v} in EEG Viewer` : `Open /data/${v} in NiiVue`;
          btn.setAttribute("data-testid", "nd-cohort-open-scan");
          btn.style.cssText =
            "background:none;border:none;padding:0;color:var(--jp-brand-color1);text-decoration:underline;cursor:pointer;font:inherit;";
          btn.addEventListener("click", () => void this._openScanInViewer(v, res.root));
          td.append(btn);
        } else {
          td.textContent = v;
        }
        tr.append(td);
      });
      tbody.append(tr);
    }
    table.append(thead, tbody);
    this._tableHost.append(table);
    this._renderGrandAverageControls(res);
  }

  private async _runBidsHealthCheck(): Promise<void> {
    const root = this._rootSelect.value;
    const gen = ++this._healthGen;
    this._healthBtn.disabled = true;
    this._healthBannerEl.style.display = "block";
    this._healthBannerEl.textContent = `Running BIDS health & header integrity check on /data/${root || "."}…`;
    try {
      const bridge = getBridge();
      const report = await bridge.inspectLocalBids(root);
      if (gen !== this._healthGen || this.isDisposed) return;
      const health = await runBidsHealthProbes(
        report,
        bridge,
        {
          parseNiftiHeader,
          inspectDwiSidecars,
          deriveMotionSidecarCandidates,
          inspectMotionSidecarText,
          probeEegHeaderSummary,
        },
        { isCancelled: () => gen !== this._healthGen || this.isDisposed },
      );
      if (gen !== this._healthGen || this.isDisposed) return;
      this._healthBannerEl.replaceChildren();
      const color = health.errorCount > 0
        ? "var(--jp-error-color1, #d32f2f)"
        : health.warningCount > 0
          ? "var(--jp-warn-color1, #ed6c02)"
          : "var(--jp-success-color1, #2e7d32)";
      this._healthBannerEl.style.borderLeft = `3px solid ${color}`;
      const line = document.createElement("div");
      line.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;";
      const msg = document.createElement("span");
      msg.textContent =
        `BIDS Health (/data/${root || "."}): ${health.errorCount} error(s), ${health.warningCount} warning(s), ` +
        `${health.infoCount} info (${health.probedImaging} NIfTI, ${health.probedEeg} EEG probed).`;
      line.append(msg);
      const topIssues = health.findings.filter((f) => f.severity === "error" || f.severity === "warning").slice(0, 3);
      this._healthBannerEl.append(line);
      for (const issue of topIssues) {
        const sub = document.createElement("div");
        sub.style.cssText = "margin-top:3px;color:var(--jp-ui-font-color2);font-family:var(--jp-code-font-family);font-size:10px;";
        sub.textContent = `[${issue.severity.toUpperCase()} ${issue.code}] ${issue.path}: ${issue.message}`;
        this._healthBannerEl.append(sub);
      }
    } catch (err) {
      if (gen !== this._healthGen || this.isDisposed) return;
      this._healthBannerEl.textContent = `BIDS Health check failed: ${errorMessage(err)}`;
    } finally {
      if (gen === this._healthGen && !this.isDisposed) {
        this._healthBtn.disabled = false;
      }
    }
  }

  private _renderGrandAverageControls(res: CohortSummaryResult): void {
    ++this._grandAvgGen;
    this._grandAvgHost.replaceChildren();
    this._lastGrandAvg = undefined;
    if (res.maskMode !== "eeg_bids_qc") {
      this._grandAvgHost.style.display = "none";
      return;
    }
    const includedRows = res.rows.filter((r) => r.included);
    if (includedRows.length === 0) {
      this._grandAvgHost.style.display = "none";
      return;
    }
    this._grandAvgHost.style.display = "block";

    const trialTypes = new Set<string>();
    for (const r of includedRows) {
      if (r.eegTrialTypeList && r.eegTrialTypeList.length > 0) {
        for (const lbl of r.eegTrialTypeList) {
          if (lbl && !isBadEventLabel(lbl)) trialTypes.add(lbl);
        }
      } else if (r.eegTrialTypes) {
        for (const tok of r.eegTrialTypes.split(",")) {
          const clean = tok.replace(/\(\+\d+\)$/, "").trim();
          if (clean && !isBadEventLabel(clean)) trialTypes.add(clean);
        }
      }
    }

    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:11px;";
    const title = document.createElement("strong");
    title.textContent = "EEG Grand-Average ERP:";

    const chInput = document.createElement("input");
    chInput.type = "text";
    chInput.value = "Cz";
    chInput.placeholder = "Channel (e.g. Cz, Oz)";
    chInput.setAttribute("aria-label", "Grand-average ERP channel");
    chInput.setAttribute("data-testid", "nd-cohort-grand-avg-channel");
    chInput.style.cssText = `${INPUT_CSS}width:90px;`;

    const evSelect = document.createElement("select");
    evSelect.setAttribute("aria-label", "Grand-average ERP event label");
    evSelect.setAttribute("data-testid", "nd-cohort-grand-avg-event");
    evSelect.style.cssText = INPUT_CSS;
    for (const t of [...trialTypes].sort()) {
      evSelect.append(new Option(t, t));
    }
    if (evSelect.options.length === 0) {
      evSelect.append(new Option("All events", ""));
    }

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.textContent = "Compute Grand-Average ERP";
    runBtn.setAttribute("data-testid", "nd-cohort-grand-avg-run");
    runBtn.style.cssText = BTN_CSS;

    const csvBtn = document.createElement("button");
    csvBtn.type = "button";
    csvBtn.textContent = "Grand-Avg CSV";
    csvBtn.setAttribute("data-testid", "nd-cohort-grand-avg-csv");
    csvBtn.style.cssText = BTN_CSS;
    csvBtn.disabled = true;
    csvBtn.addEventListener("click", () => {
      if (!this._lastGrandAvg || !this._lastGrandAvg.available) return;
      const csv = formatGrandAverageErpCsv(this._lastGrandAvg);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `grand_average_erp_${this._lastGrandAvg.channelLabel.replace(/[^A-Za-z0-9._-]+/g, "_")}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    const outHost = document.createElement("div");
    outHost.style.cssText = "margin-top:8px;";

    runBtn.addEventListener("click", () => {
      const gen = ++this._grandAvgGen;
      const channelLabel = chInput.value.trim() || "Cz";
      const eventLabel = evSelect.value;
      runBtn.disabled = true;
      csvBtn.disabled = true;
      outHost.textContent = `Computing Grand-Average ERP for "${channelLabel}" / "${eventLabel || "all"}"…`;
      void (async () => {
        try {
          const bySub = new Map<string, GrandAverageSubjectInput>();
          for (const r of includedRows) {
            const pid = r.participantId || r.scanPath;
            let entry = bySub.get(pid);
            if (!entry) {
              entry = { participantId: pid, runs: [] };
              bySub.set(pid, entry);
            }
            entry.runs.push({ scanPath: r.scanPath, eventsPath: r.eegEventsPath });
          }
          const bridge = getBridge();
          const ga = await runCohortGrandAverageErp(
            [...bySub.values()],
            bridge,
            {
              openRecording: (fsLike, p) => openEegRecording(fsLike as never, p),
              parseBidsEventsTsv,
              extractBadIntervals,
              isBadEventLabel,
              parseElectrodeLabel: (lbl) => parseElectrodeLabel(lbl)?.canonical,
              extractChannelEpochs,
              computeErpAverage,
              voltageScaleToUv,
              buildFilterChain,
              filterContextMarginSec,
              filterContiguousFiniteRuns,
              intervalOverlapsBad,
            },
            {
              channelLabel,
              eventLabel,
              isCancelled: () => gen !== this._grandAvgGen || this.isDisposed,
              onProgress: (done, total, pid) => {
                if (gen === this._grandAvgGen) {
                  outHost.textContent = `Computing Grand-Average ERP (${done}/${total}: ${pid})…`;
                }
              },
            },
          );
          if (gen !== this._grandAvgGen || this.isDisposed) return;
          this._lastGrandAvg = ga;
          csvBtn.disabled = !ga.available;
          outHost.replaceChildren();
          if (!ga.available) {
            const errEl = document.createElement("div");
            errEl.style.color = "var(--jp-warn-color1, #ed6c02)";
            errEl.textContent = ga.reason ?? "Grand-average ERP unavailable.";
            outHost.append(errEl);
            return;
          }
          const svgWrap = document.createElement("div");
          svgWrap.innerHTML = renderGrandAverageErpSvgString(ga);
          const meta = document.createElement("div");
          meta.style.cssText = "margin-top:4px;font-size:11px;color:var(--jp-ui-font-color2);";
          meta.textContent =
            `Equal-subject average (SEM ddof=0): ${ga.includedSubjects}/${ga.totalSubjects} subjects, ` +
            `${ga.totalAcceptedEpochs} total epochs @ ${ga.fs} Hz · Peak ${ga.peakAmplitudeUv.toFixed(2)} µV @ ${ga.peakLatencyMs.toFixed(0)} ms.`;
          outHost.append(svgWrap, meta);
        } catch (err) {
          if (gen === this._grandAvgGen && !this.isDisposed) {
            outHost.textContent = `Grand-average ERP failed: ${errorMessage(err)}`;
          }
        } finally {
          if (gen === this._grandAvgGen && !this.isDisposed) {
            runBtn.disabled = false;
          }
        }
      })();
    });

    bar.append(title, chInput, evSelect, runBtn, csvBtn);
    this._grandAvgHost.append(bar, outHost);
  }

  private async _openScanInViewer(scanPath: string, cohortRoot: string): Promise<void> {
    const clean = scanPath.replace(/^\/+|\/+$/g, "");
    const cleanRoot = cohortRoot.replace(/^\/+|\/+$/g, "");
    if (
      !clean ||
      clean.includes("\0") ||
      clean.includes("\\") ||
      clean.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      return;
    }
    if (cleanRoot && clean !== cleanRoot && !clean.startsWith(`${cleanRoot}/`)) {
      return;
    }
    try {
      await this._app.commands.execute("docmanager:open", { path: clean });
    } catch (err) {
      void showErrorMessage("Open Scan Failed", errorMessage(err));
    }
  }

  private async _exportHtml(): Promise<string | undefined> {
    if (!this._lastResult || this._running) return undefined;
    try {
      const bridge = getBridge();
      const html = buildCohortReportHtml(this._lastResult);
      const outPath = this._lastResult.root
        ? `${this._lastResult.root}/cohort_report.html`
        : "cohort_report.html";
      await bridge.write(outPath, new TextEncoder().encode(html));
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      this._statusEl.textContent = `Exported script-free HTML report to /data/${outPath}.`;
      return outPath;
    } catch (err) {
      void showErrorMessage("Export HTML Report Failed", errorMessage(err));
      return undefined;
    }
  }

  private async _exportTsv(): Promise<string | undefined> {
    if (!this._lastResult || this._running) return undefined;
    try {
      const bridge = getBridge();
      const tsv = serializeCohortSummaryTsv(this._lastResult, COHORT_DEPS);
      const outPath = this._lastResult.root
        ? `${this._lastResult.root}/group_summary.tsv`
        : "group_summary.tsv";
      await bridge.write(outPath, new TextEncoder().encode(tsv));
      this._lastExportedTsvPath = outPath;
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      this._statusEl.textContent = `Exported spreadsheet-safe TSV to /data/${outPath} (${this._lastResult.rows.length} rows).`;
      return outPath;
    } catch (err) {
      void showErrorMessage("Export TSV Failed", errorMessage(err));
      return undefined;
    }
  }

  private async _openGroupNotebook(): Promise<void> {
    if (!this._lastResult || this._running) return;
    const tsvPath = this._lastExportedTsvPath ?? (await this._exportTsv());
    if (!tsvPath) return;
    try {
      const bridge = getBridge();
      const nb = buildCohortAnalysisNotebook({
        root: this._lastResult.root,
        summaryTsvPath: tsvPath,
        metricColumn:
          this._lastResult.maskMode === "fmri_dwi_4d_qc"
            ? "mean_tsnr"
            : this._lastResult.maskMode === "eeg_bids_qc"
              ? "eeg_recorded_duration_s"
              : "mean",
      });
      const nbPath = await bridge.unique(this._lastResult.root, "cohort_group_analysis.ipynb");
      await bridge.write(nbPath, new TextEncoder().encode(JSON.stringify(nb, null, 2)));
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._app.commands.execute("docmanager:open", { path: nbPath });
      this._statusEl.textContent = `Opened Pyodide group analysis notebook: /data/${nbPath}`;
    } catch (err) {
      void showErrorMessage("Create Group Notebook Failed", errorMessage(err));
    }
  }

  private async _commitMemoryText(relPath: string, text: string): Promise<string> {
    const bridge = getBridge();
    const bytes = new TextEncoder().encode(text);
    const mapper = bridge.memoryOutputPathFor ?? bridge.outputPathFor;
    const mapped = mapper ? mapper(relPath) : { path: relPath, redirected: false };
    const slash = mapped.path.lastIndexOf("/");
    const dir = slash >= 0 ? mapped.path.slice(0, slash) : "derivatives";
    const file = slash >= 0 ? mapped.path.slice(slash + 1) : mapped.path;
    const uniqueTarget = bridge.unique ? await bridge.unique(dir, file) : mapped.path;
    if (bridge.commitStagedMemoryFiles) {
      await bridge.commitStagedMemoryFiles(
        [{ path: uniqueTarget, bytes }],
        [{ path: uniqueTarget, existed: false }],
      );
      return uniqueTarget;
    }
    if (uniqueTarget.includes("/")) {
      const parts = uniqueTarget.split("/").slice(0, -1);
      let cur = "";
      for (const p of parts) {
        cur = cur ? `${cur}/${p}` : p;
        try {
          await bridge.mkdir(cur);
        } catch {}
      }
    }
    await bridge.write(uniqueTarget, bytes);
    return uniqueTarget;
  }

  private async _runBatchVolumetry(): Promise<void> {
    const bridge = getBridge();
    if (!bridge.runAtlasVolumetry) {
      void showErrorMessage("Batch Volumetry Unavailable", "Host bridge does not expose Zero-VM atlas volumetry.");
      return;
    }
    const root = this._rootSelect.value;
    let atlasPath = this._atlasInput.value.trim().replace(/^\/+/, "");
    if (!atlasPath) {
      const discovered = await discoverAtlasCandidates((dir) => bridge.list(dir), root);
      if (discovered.length === 1) {
        atlasPath = discovered[0];
        this._atlasInput.value = atlasPath;
      } else if (discovered.length > 1) {
        const preview = discovered.slice(0, 5).map((p) => `/data/${p}`).join(", ");
        this._statusEl.textContent = `Multiple shared atlases found (${discovered.length}): enter one explicitly.`;
        void showErrorMessage(
          "Multiple Atlases Found",
          `Found ${discovered.length} candidate shared atlas files (${preview}${discovered.length > 5 ? ", …" : ""}). Enter the intended atlas path explicitly before running batch volumetry.`,
        );
        return;
      }
    }
    if (!atlasPath) {
      void showErrorMessage(
        "Atlas Required",
        "Enter or place a shared label atlas (.nii / .nii.gz, e.g. atlases/my_atlas_dseg.nii.gz) under /data first.",
      );
      return;
    }

    this._voluAbort?.abort();
    const ac = new AbortController();
    this._voluAbort = ac;
    const gen = ++this._voluGen;
    this._runVoluBtn.disabled = true;
    this._exportVoluBtn.disabled = true;
    this._openVoluNbBtn.disabled = true;
    this._statusEl.textContent = `Running Zero-VM batch atlas volumetry with /data/${atlasPath}…`;

    try {
      const res = await runBatchAtlasVolumetry(
        {
          listDir: (dir) => bridge.list(dir),
          runAtlasVolumetry: (opts) => bridge.runAtlasVolumetry!(opts),
        },
        {
          root,
          atlasPath,
          suffixFilter: this._suffixInput.value.trim() || undefined,
          signal: ac.signal,
          onProgress: (done, total, cur) => {
            if (gen === this._voluGen && !this.isDisposed) {
              this._statusEl.textContent = `Batch atlas volumetry (${done}/${total}): ${cur}`;
            }
          },
        },
      );
      if (gen !== this._voluGen || this.isDisposed) return;
      this._lastVolumetryResult = res;
      this._lastVoluLongTsvPath = undefined;
      this._lastVoluWideTsvPath = undefined;
      this._exportVoluBtn.disabled = res.rows.length === 0;
      this._openVoluNbBtn.disabled = res.rows.length === 0;
      this._renderBatchVolumetryTable(res);
      this._statusEl.textContent =
        `Batch atlas volumetry complete: ${res.succeededSubjects}/${res.scannedSubjects} scan(s) succeeded, ` +
        `${res.groupSummary.length} ROI(s) summarized` +
        (res.failedSubjects > 0 ? ` (${res.failedSubjects} failed)` : "") +
        ".";
    } catch (err) {
      if (gen !== this._voluGen || this.isDisposed) return;
      if (err instanceof DOMException && err.name === "AbortError") {
        this._statusEl.textContent = "Batch atlas volumetry cancelled.";
        return;
      }
      this._statusEl.textContent = `Batch atlas volumetry failed: ${errorMessage(err)}`;
      void showErrorMessage("Batch Atlas Volumetry Failed", errorMessage(err));
    } finally {
      if (this._voluAbort === ac) this._voluAbort = undefined;
      if (!this.isDisposed && gen === this._voluGen) {
        this._runVoluBtn.disabled = false;
      }
    }
  }

  private _renderBatchVolumetryTable(res: CohortVolumetryResult): void {
    this._tableHost.replaceChildren();
    if (res.groupSummary.length === 0) {
      const empty = document.createElement("div");
      empty.textContent =
        res.failedSubjects > 0
          ? `All ${res.failedSubjects} scan(s) failed atlas volumetry. Check space/affine alignment or export TSV for per-scan errors.`
          : "No overlapping ROI labels found across scanned volumes.";
      this._tableHost.append(empty);
      return;
    }
    const table = document.createElement("table");
    table.dataset.testid = "cohort-volumetry-table";
    table.style.cssText = "width:100%;border-collapse:collapse;font-size:11px;";
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const col of ["ROI ID", "Label", "N", "Mean Vol (mm³)", "SD (mm³)", "Min–Max (mm³)", "Mean Intensity", "Outliers (|z|>2.5)"]) {
      const th = document.createElement("th");
      th.textContent = col;
      th.style.cssText = "text-align:left;padding:4px 7px;border-bottom:1px solid var(--jp-border-color1);";
      hr.append(th);
    }
    thead.append(hr);
    const tbody = document.createElement("tbody");
    for (const g of res.groupSummary) {
      const tr = document.createElement("tr");
      const countCell =
        g.scanCount !== g.subjectCount ? `${g.subjectCount} (${g.scanCount} scans)` : String(g.subjectCount);
      const cells = [
        String(g.labelId),
        g.labelName,
        countCell,
        g.meanVolumeMm3.toFixed(1),
        g.sdVolumeMm3.toFixed(1),
        `${g.minVolumeMm3.toFixed(1)} – ${g.maxVolumeMm3.toFixed(1)}`,
        Number.isFinite(g.meanIntensity) ? g.meanIntensity.toFixed(3) : "n/a",
        g.outlierSubjects.length > 0 ? g.outlierSubjects.join(", ") : "none",
      ];
      for (const c of cells) {
        const td = document.createElement("td");
        td.textContent = c;
        td.style.cssText = "padding:4px 7px;border-bottom:1px solid var(--jp-border-color2);white-space:nowrap;";
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    this._tableHost.append(table);
  }

  private async _exportVolumetryTsv(): Promise<{ longPath: string; widePath: string } | undefined> {
    if (!this._lastVolumetryResult) return undefined;
    try {
      const longTsv = formatCohortVolumetryLongTsv(this._lastVolumetryResult);
      const wideTsv = formatCohortVolumetryWideTsv(this._lastVolumetryResult);
      const longPath = await this._commitMemoryText("derivatives/cohort_volumetry.tsv", longTsv);
      const widePath = await this._commitMemoryText("derivatives/cohort_volumetry_wide.tsv", wideTsv);
      this._lastVoluLongTsvPath = longPath;
      this._lastVoluWideTsvPath = widePath;
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      this._statusEl.textContent = `Exported cohort volumetry TSVs to /data/${longPath} & /data/${widePath}.`;
      return { longPath, widePath };
    } catch (err) {
      void showErrorMessage("Export Volumetry TSV Failed", errorMessage(err));
      return undefined;
    }
  }

  private async _openVolumetryNotebook(): Promise<void> {
    if (!this._lastVolumetryResult) return;
    let longPath = this._lastVoluLongTsvPath;
    let widePath = this._lastVoluWideTsvPath;
    if (!longPath || !widePath) {
      const exported = await this._exportVolumetryTsv();
      if (!exported) return;
      longPath = exported.longPath;
      widePath = exported.widePath;
    }
    try {
      const nbJson = buildCohortVolumetryNotebook({
        longTsvPath: longPath,
        wideTsvPath: widePath,
        atlasPath: this._lastVolumetryResult.atlasPath,
        scannedSubjects: this._lastVolumetryResult.scannedSubjects,
        roiCount: this._lastVolumetryResult.groupSummary.length,
      });
      const nbPath = await this._commitMemoryText("derivatives/cohort_volumetry_stats.ipynb", nbJson);
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._app.commands.execute("docmanager:open", { path: nbPath });
      this._statusEl.textContent = `Opened Cohort Volumetry stats notebook: /data/${nbPath}`;
    } catch (err) {
      void showErrorMessage("Create Volumetry Notebook Failed", errorMessage(err));
    }
  }
}
