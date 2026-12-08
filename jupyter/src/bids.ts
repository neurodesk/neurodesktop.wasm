import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { LabIcon } from "@jupyterlab/ui-components";
import { Widget } from "@lumino/widgets";
import {
  errorMessage,
  getBridge,
  type BidsIssueSeverity,
  type BridgeBidsFinding,
  type BridgeBidsInspection,
  type BridgeBidsListingItem,
  type BridgeBidsSubsetPlan,
  type BridgeConnectorProgress,
  type BridgeOpenNeuroDataset,
  type BridgeOpenNeuroListing,
  type BridgePublicS3Listing,
  type BridgeZenodoListing,
  type BridgeZenodoRecord,
} from "./bridge.ts";
import { runBidsHealthProbes, type BidsHealthSummary } from "./bids-health.ts";
import { CMD_OPEN_QC_GALLERY } from "./command-ids.ts";
import { inspectDwiSidecars } from "./dwi-core.ts";
import { probeEegHeaderSummary } from "./eeg-parsers.ts";
import { deriveMotionSidecarCandidates, inspectMotionSidecarText } from "./motion-core.ts";
import { parseNiftiHeader } from "./nifti-slices.ts";

const BIDS_ICON = new LabIcon({
  name: "neurodesk:bids-icon",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>`,
});

const BTN_CSS =
  "padding:3px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
const ACTIVE_TAB_CSS =
  "padding:3px 7px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
const PRIMARY_CSS =
  "padding:4px 8px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
const INPUT_CSS =
  "padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

type ExplorerMode = "openneuro" | "s3" | "zenodo" | "local";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export class NeurodeskBidsPanel extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _tabOpenNeuroBtn: HTMLButtonElement;
  private readonly _tabS3Btn: HTMLButtonElement;
  private readonly _tabZenodoBtn: HTMLButtonElement;
  private readonly _tabLocalBtn: HTMLButtonElement;

  private readonly _remoteControls: HTMLDivElement;
  private readonly _s3Controls: HTMLDivElement;
  private readonly _zenodoControls: HTMLDivElement;
  private readonly _localControls: HTMLDivElement;

  private readonly _searchInput: HTMLInputElement;
  private readonly _searchBtn: HTMLButtonElement;

  private readonly _s3PresetSelect: HTMLSelectElement;
  private readonly _s3UrlInput: HTMLInputElement;
  private readonly _s3PrefixInput: HTMLInputElement;
  private readonly _s3ListBtn: HTMLButtonElement;

  private readonly _zenodoQueryInput: HTMLInputElement;
  private readonly _zenodoSearchBtn: HTMLButtonElement;

  private readonly _localFolderSelect: HTMLSelectElement;
  private readonly _inspectBtn: HTMLButtonElement;

  private readonly _statusRow: HTMLDivElement;
  private readonly _statusEl: HTMLDivElement;
  private readonly _cancelDlBtn: HTMLButtonElement;

  private readonly _resultsEl: HTMLDivElement;
  private readonly _filesWrap: HTMLDivElement;
  private readonly _s3ResultsEl: HTMLDivElement;
  private readonly _zenodoResultsEl: HTMLDivElement;
  private readonly _localResultsEl: HTMLDivElement;

  private readonly _datasetHeader: HTMLElement;
  private readonly _openNeuroPrefixInput: HTMLInputElement;
  private readonly _openNeuroPrefixBtn: HTMLButtonElement;
  private readonly _subSelect: HTMLSelectElement;
  private readonly _modSelect: HTMLSelectElement;
  private readonly _suffixSelect: HTMLSelectElement;
  private readonly _fileFilter: HTMLInputElement;
  private readonly _subsetBox: HTMLDivElement;
  private readonly _subsetSummaryEl: HTMLDivElement;
  private readonly _subsetWarnEl: HTMLDivElement;
  private readonly _subsetDlBtn: HTMLButtonElement;
  private readonly _subsetPostBar: HTMLDivElement;
  private readonly _fileListEl: HTMLDivElement;

  private _listing: BridgeOpenNeuroListing | undefined;
  private _openNeuroDatasetId = "";
  private _openNeuroLoadSeq = 0;
  private _openNeuroPlan: BridgeBidsSubsetPlan | undefined;
  private _openNeuroPlanSeq = 0;
  private _s3Listing: BridgePublicS3Listing | undefined;
  private _s3SubFilter = "";
  private _s3ModFilter = "";
  private _s3SuffixFilter = "";
  private _s3PlanSeq = 0;
  private _zenodoListing: BridgeZenodoListing | undefined;
  private _zenodoRecords: BridgeZenodoRecord[] = [];
  private _activeCancel: (() => void) | undefined;
  private _mode: ExplorerMode = "openneuro";
  private _loadedInitial = false;
  private _localInspectSeq = 0;
  private _localSeverityFilter: "all" | BidsIssueSeverity = "all";
  private _lastLocalReport: BridgeBidsInspection | undefined;
  private _lastLocalHealth: BidsHealthSummary | undefined;

  constructor(app: JupyterFrontEnd) {
    super();
    this._app = app;
    this.id = "neurodesk-bids-panel";
    this.title.icon = BIDS_ICON;
    this.title.caption = "OpenNeuro & BIDS Explorer";
    this.addClass("nd-bids-panel");

    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow:hidden;font-family:var(--jp-ui-font-family);font-size:12px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

    const top = document.createElement("div");
    top.style.cssText = "padding:8px 10px;border-bottom:1px solid var(--jp-border-color2);display:flex;flex-direction:column;gap:6px;";

    const title = document.createElement("strong");
    title.style.fontSize = "13px";
    title.textContent = "Data & BIDS Explorer";

    const modeTabs = document.createElement("div");
    modeTabs.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;";

    this._tabOpenNeuroBtn = document.createElement("button");
    this._tabOpenNeuroBtn.type = "button";
    this._tabOpenNeuroBtn.textContent = "OpenNeuro";
    this._tabOpenNeuroBtn.addEventListener("click", () => this._setMode("openneuro"));

    this._tabS3Btn = document.createElement("button");
    this._tabS3Btn.type = "button";
    this._tabS3Btn.textContent = "Public S3";
    this._tabS3Btn.title = "Browse and stream files from public CORS-enabled HTTPS S3 buckets";
    this._tabS3Btn.addEventListener("click", () => this._setMode("s3"));

    this._tabZenodoBtn = document.createElement("button");
    this._tabZenodoBtn.type = "button";
    this._tabZenodoBtn.textContent = "Zenodo";
    this._tabZenodoBtn.title = "Search public Zenodo records and download files into /data";
    this._tabZenodoBtn.addEventListener("click", () => this._setMode("zenodo"));

    this._tabLocalBtn = document.createElement("button");
    this._tabLocalBtn.type = "button";
    this._tabLocalBtn.textContent = "Local BIDS";
    this._tabLocalBtn.title = "Inspect BIDS metadata and sidecar inheritance in /data";
    this._tabLocalBtn.addEventListener("click", () => this._setMode("local"));

    modeTabs.append(this._tabOpenNeuroBtn, this._tabS3Btn, this._tabZenodoBtn, this._tabLocalBtn);
    top.append(title, modeTabs);

    // --- OpenNeuro controls ---
    this._remoteControls = document.createElement("div");
    this._remoteControls.style.cssText = "display:flex;gap:5px;";
    this._searchInput = document.createElement("input");
    this._searchInput.type = "search";
    this._searchInput.placeholder = "Dataset ID (ds000001) or keyword…";
    this._searchInput.style.cssText = `${INPUT_CSS}flex:1;min-width:0;`;
    this._searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void this._search();
    });

    this._searchBtn = document.createElement("button");
    this._searchBtn.type = "button";
    this._searchBtn.textContent = "Search";
    this._searchBtn.style.cssText = PRIMARY_CSS;
    this._searchBtn.addEventListener("click", () => void this._search());
    this._remoteControls.append(this._searchInput, this._searchBtn);
    top.append(this._remoteControls);

    // --- Public S3 controls ---
    this._s3Controls = document.createElement("div");
    this._s3Controls.style.cssText = "display:none;flex-direction:column;gap:5px;";
    this._s3PresetSelect = document.createElement("select");
    this._s3PresetSelect.style.cssText = `${INPUT_CSS}width:100%;font-size:11px;`;
    this._s3PresetSelect.setAttribute("aria-label", "Public S3 bucket preset");
    this._s3PresetSelect.append(new Option("Choose a curated public S3 preset…", ""));
    try {
      for (const preset of getBridge().publicS3Presets()) {
        this._s3PresetSelect.append(new Option(preset.label, JSON.stringify(preset)));
      }
    } catch {}
    this._s3PresetSelect.addEventListener("change", () => {
      if (!this._s3PresetSelect.value) return;
      try {
        const parsed = JSON.parse(this._s3PresetSelect.value) as { bucketUrl: string; prefix: string };
        this._s3UrlInput.value = parsed.bucketUrl;
        this._s3PrefixInput.value = parsed.prefix;
      } catch {}
    });

    this._s3UrlInput = document.createElement("input");
    this._s3UrlInput.type = "text";
    this._s3UrlInput.placeholder = "https://bucket.s3.amazonaws.com or s3://bucket";
    this._s3UrlInput.setAttribute("aria-label", "Public S3 bucket URL");
    this._s3UrlInput.style.cssText = `${INPUT_CSS}width:100%;box-sizing:border-box;font-size:11px;`;

    const s3Row = document.createElement("div");
    s3Row.style.cssText = "display:flex;gap:5px;";
    this._s3PrefixInput = document.createElement("input");
    this._s3PrefixInput.type = "text";
    this._s3PrefixInput.placeholder = "Optional prefix (e.g. ds000001/)";
    this._s3PrefixInput.setAttribute("aria-label", "Public S3 prefix");
    this._s3PrefixInput.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    this._s3PrefixInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void this._listS3();
    });
    this._s3ListBtn = document.createElement("button");
    this._s3ListBtn.type = "button";
    this._s3ListBtn.textContent = "List S3";
    this._s3ListBtn.style.cssText = PRIMARY_CSS;
    this._s3ListBtn.addEventListener("click", () => void this._listS3());
    s3Row.append(this._s3PrefixInput, this._s3ListBtn);
    this._s3Controls.append(this._s3PresetSelect, this._s3UrlInput, s3Row);
    top.append(this._s3Controls);

    // --- Zenodo controls ---
    this._zenodoControls = document.createElement("div");
    this._zenodoControls.style.cssText = "display:none;gap:5px;";
    this._zenodoQueryInput = document.createElement("input");
    this._zenodoQueryInput.type = "search";
    this._zenodoQueryInput.placeholder = "Zenodo keyword or record ID…";
    this._zenodoQueryInput.setAttribute("aria-label", "Zenodo search query");
    this._zenodoQueryInput.style.cssText = `${INPUT_CSS}flex:1;min-width:0;`;
    this._zenodoQueryInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void this._searchZenodo();
    });
    this._zenodoSearchBtn = document.createElement("button");
    this._zenodoSearchBtn.type = "button";
    this._zenodoSearchBtn.textContent = "Search";
    this._zenodoSearchBtn.style.cssText = PRIMARY_CSS;
    this._zenodoSearchBtn.addEventListener("click", () => void this._searchZenodo());
    this._zenodoControls.append(this._zenodoQueryInput, this._zenodoSearchBtn);
    top.append(this._zenodoControls);

    // --- Local BIDS controls ---
    this._localControls = document.createElement("div");
    this._localControls.style.cssText = "display:none;gap:5px;align-items:center;";
    this._localFolderSelect = document.createElement("select");
    this._localFolderSelect.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    this._localFolderSelect.setAttribute("aria-label", "Local BIDS folder in /data");
    const refreshFoldersBtn = document.createElement("button");
    refreshFoldersBtn.type = "button";
    refreshFoldersBtn.textContent = "↻";
    refreshFoldersBtn.title = "Refresh folders in /data";
    refreshFoldersBtn.style.cssText = BTN_CSS;
    refreshFoldersBtn.addEventListener("click", () => void this._refreshLocalFolders());

    this._inspectBtn = document.createElement("button");
    this._inspectBtn.type = "button";
    this._inspectBtn.textContent = "Inspect";
    this._inspectBtn.style.cssText = PRIMARY_CSS;
    this._inspectBtn.addEventListener("click", () => void this._inspectLocal());
    this._localControls.append(this._localFolderSelect, refreshFoldersBtn, this._inspectBtn);
    top.append(this._localControls);

    this._statusRow = document.createElement("div");
    this._statusRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
    this._statusEl = document.createElement("div");
    this._statusEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);flex:1;min-width:0;";
    this._statusEl.textContent = "Browse public datasets and stream files directly to /data.";
    this._cancelDlBtn = document.createElement("button");
    this._cancelDlBtn.type = "button";
    this._cancelDlBtn.textContent = "Cancel";
    this._cancelDlBtn.style.cssText = BTN_CSS;
    this._cancelDlBtn.hidden = true;
    this._cancelDlBtn.addEventListener("click", () => {
      this._activeCancel?.();
    });
    this._statusRow.append(this._statusEl, this._cancelDlBtn);
    top.append(this._statusRow);

    const body = document.createElement("div");
    body.style.cssText = "flex:1 1 auto;overflow-y:auto;padding:8px 10px;display:flex;flex-direction:column;gap:8px;";

    this._resultsEl = document.createElement("div");
    this._resultsEl.style.cssText = "display:flex;flex-direction:column;gap:6px;";

    this._filesWrap = document.createElement("div");
    this._filesWrap.style.cssText = "display:none;flex-direction:column;gap:6px;";

    this._s3ResultsEl = document.createElement("div");
    this._s3ResultsEl.style.cssText = "display:none;flex-direction:column;gap:6px;";

    this._zenodoResultsEl = document.createElement("div");
    this._zenodoResultsEl.style.cssText = "display:none;flex-direction:column;gap:6px;";

    this._localResultsEl = document.createElement("div");
    this._localResultsEl.style.cssText = "display:none;flex-direction:column;gap:6px;";

    const backRow = document.createElement("div");
    backRow.style.cssText = "display:flex;align-items:center;gap:6px;";
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.textContent = "← Datasets";
    backBtn.style.cssText = BTN_CSS;
    backBtn.addEventListener("click", () => {
      this._openNeuroLoadSeq++;
      this._openNeuroDatasetId = "";
      this._openNeuroPrefixInput.value = "";
      this._listing = undefined;
      this._filesWrap.style.display = "none";
      this._resultsEl.style.display = "flex";
    });
    this._datasetHeader = document.createElement("strong");
    this._datasetHeader.style.cssText = "font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    backRow.append(backBtn, this._datasetHeader);

    const prefixRow = document.createElement("div");
    prefixRow.style.cssText = "display:flex;gap:4px;";
    this._openNeuroPrefixInput = document.createElement("input");
    this._openNeuroPrefixInput.type = "text";
    this._openNeuroPrefixInput.placeholder = "Optional S3 prefix (e.g. sub-01 or sub-01/ses-01)";
    this._openNeuroPrefixInput.setAttribute("aria-label", "OpenNeuro S3 prefix");
    this._openNeuroPrefixInput.setAttribute("data-testid", "nd-openneuro-prefix-input");
    this._openNeuroPrefixInput.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    this._openNeuroPrefixInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && this._openNeuroDatasetId) {
        void this._openDataset(this._openNeuroDatasetId, this._openNeuroPrefixInput.value);
      }
    });
    this._openNeuroPrefixBtn = document.createElement("button");
    this._openNeuroPrefixBtn.type = "button";
    this._openNeuroPrefixBtn.textContent = "Load Prefix";
    this._openNeuroPrefixBtn.setAttribute("data-testid", "nd-openneuro-prefix-btn");
    this._openNeuroPrefixBtn.style.cssText = BTN_CSS;
    this._openNeuroPrefixBtn.addEventListener("click", () => {
      if (this._openNeuroDatasetId) {
        void this._openDataset(this._openNeuroDatasetId, this._openNeuroPrefixInput.value);
      }
    });
    prefixRow.append(this._openNeuroPrefixInput, this._openNeuroPrefixBtn);

    const filters = document.createElement("div");
    filters.style.cssText = "display:flex;gap:4px;";
    this._subSelect = document.createElement("select");
    this._subSelect.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    this._subSelect.setAttribute("aria-label", "Filter subject");
    this._subSelect.addEventListener("change", () => {
      this._renderFiles();
      void this._refreshOpenNeuroSubsetPlan();
    });
    this._modSelect = document.createElement("select");
    this._modSelect.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    this._modSelect.setAttribute("aria-label", "Filter modality");
    this._modSelect.addEventListener("change", () => {
      this._renderFiles();
      void this._refreshOpenNeuroSubsetPlan();
    });
    this._suffixSelect = document.createElement("select");
    this._suffixSelect.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    this._suffixSelect.setAttribute("aria-label", "Filter BIDS suffix");
    this._suffixSelect.addEventListener("change", () => {
      this._renderFiles();
      void this._refreshOpenNeuroSubsetPlan();
    });
    filters.append(this._subSelect, this._modSelect, this._suffixSelect);

    this._fileFilter = document.createElement("input");
    this._fileFilter.type = "search";
    this._fileFilter.placeholder = "Filter paths (T1w, .nii.gz, participants…)";
    this._fileFilter.style.cssText = `${INPUT_CSS}width:100%;box-sizing:border-box;font-size:11px;`;
    this._fileFilter.addEventListener("input", () => {
      this._renderFiles();
      void this._refreshOpenNeuroSubsetPlan();
    });

    this._subsetBox = document.createElement("div");
    this._subsetBox.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:6px 8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";
    const subsetRow = document.createElement("div");
    subsetRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
    this._subsetSummaryEl = document.createElement("div");
    this._subsetSummaryEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);flex:1;min-width:0;";
    this._subsetSummaryEl.textContent = "Planning BIDS subset…";
    this._subsetDlBtn = document.createElement("button");
    this._subsetDlBtn.type = "button";
    this._subsetDlBtn.textContent = "Download Subset";
    this._subsetDlBtn.setAttribute("data-testid", "nd-bids-subset-download");
    this._subsetDlBtn.style.cssText = PRIMARY_CSS;
    this._subsetDlBtn.disabled = true;
    this._subsetDlBtn.addEventListener("click", () => void this._downloadOpenNeuroSubset());
    subsetRow.append(this._subsetSummaryEl, this._subsetDlBtn);

    this._subsetWarnEl = document.createElement("div");
    this._subsetWarnEl.style.cssText =
      "font-size:10px;color:var(--jp-warn-color1, #ed6c02);line-height:1.35;display:none;";

    this._subsetPostBar = document.createElement("div");
    this._subsetPostBar.style.cssText = "display:none;flex-wrap:wrap;gap:5px;padding-top:2px;";

    this._subsetBox.append(subsetRow, this._subsetWarnEl, this._subsetPostBar);

    this._fileListEl = document.createElement("div");
    this._fileListEl.style.cssText = "display:flex;flex-direction:column;gap:4px;";

    this._filesWrap.append(backRow, prefixRow, filters, this._fileFilter, this._subsetBox, this._fileListEl);
    body.append(this._resultsEl, this._filesWrap, this._s3ResultsEl, this._zenodoResultsEl, this._localResultsEl);

    this.node.append(top, body);
    this._syncModeUi();
  }

  private _syncModeUi(): void {
    this._tabOpenNeuroBtn.style.cssText = this._mode === "openneuro" ? ACTIVE_TAB_CSS : BTN_CSS;
    this._tabS3Btn.style.cssText = this._mode === "s3" ? ACTIVE_TAB_CSS : BTN_CSS;
    this._tabZenodoBtn.style.cssText = this._mode === "zenodo" ? ACTIVE_TAB_CSS : BTN_CSS;
    this._tabLocalBtn.style.cssText = this._mode === "local" ? ACTIVE_TAB_CSS : BTN_CSS;

    this._remoteControls.style.display = this._mode === "openneuro" ? "flex" : "none";
    this._s3Controls.style.display = this._mode === "s3" ? "flex" : "none";
    this._zenodoControls.style.display = this._mode === "zenodo" ? "flex" : "none";
    this._localControls.style.display = this._mode === "local" ? "flex" : "none";

    this._resultsEl.style.display = this._mode === "openneuro" && !this._listing ? "flex" : "none";
    this._filesWrap.style.display = this._mode === "openneuro" && this._listing ? "flex" : "none";
    this._s3ResultsEl.style.display = this._mode === "s3" ? "flex" : "none";
    this._zenodoResultsEl.style.display = this._mode === "zenodo" ? "flex" : "none";
    this._localResultsEl.style.display = this._mode === "local" ? "flex" : "none";
  }

  private _setMode(mode: ExplorerMode): void {
    this._mode = mode;
    this._syncModeUi();
    if (mode === "local") {
      this._statusEl.textContent = "Inspect a local /data folder for BIDS sidecar inheritance and metadata issues.";
      void this._refreshLocalFolders();
    } else if (mode === "s3") {
      this._statusEl.textContent = "Browse public CORS-enabled HTTPS S3 buckets (anonymous read-only).";
    } else if (mode === "zenodo") {
      this._statusEl.textContent = "Search public Zenodo records or enter a numeric record ID.";
    } else {
      this._statusEl.textContent = "Browse public OpenNeuro BIDS datasets and stream files directly to /data.";
    }
  }

  private async _runDownload(
    dest: string,
    size: number,
    openInNiivue: boolean,
    btn: HTMLButtonElement,
    doDownload: (
      onProgress: (p: BridgeConnectorProgress) => void,
      registerCancel: (cancel: () => void) => void,
    ) => Promise<string>,
  ): Promise<void> {
    const bridge = getBridge();
    let alreadyExists = false;
    try {
      await bridge.stat(dest);
      alreadyExists = true;
    } catch {}

    if (alreadyExists) {
      if (openInNiivue) {
        await this._app.commands.execute("docmanager:open", { path: dest, factory: "NiiVue" });
        this._statusEl.textContent = `Opened existing /data/${dest}`;
        return;
      }
      const confirm = await showDialog({
        title: "Overwrite Existing File?",
        body: `/data/${dest} already exists. Re-download and replace it?`,
        buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Overwrite" })],
      });
      if (!confirm.button.accept) return;
    }

    if (size > 100 * 1024 * 1024) {
      const confirm = await showDialog({
        title: "Large File Download",
        body: `${dest} is ${formatBytes(size)}. Download it into /data?`,
        buttons: [Dialog.cancelButton(), Dialog.okButton({ label: "Download" })],
      });
      if (!confirm.button.accept) return;
    }

    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = "…";
    this._cancelDlBtn.hidden = false;
    this._statusEl.textContent = `Downloading ${dest}…`;
    try {
      const wsPath = await doDownload(
        (p) => {
          this._statusEl.textContent = p.total > 0
            ? `Downloading ${dest}: ${formatBytes(p.loaded)} / ${formatBytes(p.total)}`
            : `Downloading ${dest}: ${formatBytes(p.loaded)}`;
        },
        (cancel) => {
          this._activeCancel = cancel;
        },
      );
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      this._statusEl.textContent = `Saved to /data/${wsPath}`;
      if (openInNiivue) {
        await this._app.commands.execute("docmanager:open", { path: wsPath, factory: "NiiVue" });
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        this._statusEl.textContent = `Cancelled download of ${dest}.`;
      } else {
        this._statusEl.textContent = `Download failed: ${errorMessage(err)}`;
        void showErrorMessage("Download Failed", errorMessage(err));
      }
    } finally {
      this._activeCancel = undefined;
      this._cancelDlBtn.hidden = true;
      btn.disabled = false;
      btn.textContent = prev;
    }
  }

  private _renderPostSubsetActions(container: HTMLElement, destRoot: string): void {
    container.replaceChildren();
    container.style.display = "flex";

    const inspectBtn = document.createElement("button");
    inspectBtn.type = "button";
    inspectBtn.textContent = "Inspect BIDS";
    inspectBtn.style.cssText = BTN_CSS;
    inspectBtn.addEventListener("click", () => {
      void (async () => {
        this._setMode("local");
        await this._refreshLocalFolders();
        this._localFolderSelect.value = destRoot;
        await this._inspectLocal();
      })();
    });

    const qcBtn = document.createElement("button");
    qcBtn.type = "button";
    qcBtn.textContent = "Open in QC Gallery";
    qcBtn.style.cssText = BTN_CSS;
    qcBtn.addEventListener("click", () => {
      void this._app.commands.execute(CMD_OPEN_QC_GALLERY, { root: destRoot });
    });

    const cohortBtn = document.createElement("button");
    cohortBtn.type = "button";
    cohortBtn.textContent = "Open in Cohort Summary";
    cohortBtn.setAttribute("data-testid", "nd-bids-open-cohort");
    cohortBtn.style.cssText = BTN_CSS;
    cohortBtn.addEventListener("click", () => {
      void this._app.commands.execute("neurodesk:open-cohort-workbench", { root: destRoot });
    });

    container.append(inspectBtn, qcBtn, cohortBtn);
  }

  private async _runSubsetDownload(
    plan: BridgeBidsSubsetPlan,
    source: "openneuro" | "s3",
    target: { datasetId?: string; bucketUrl?: string; destRoot: string },
    btn: HTMLButtonElement,
    postBar: HTMLElement,
  ): Promise<void> {
    if (plan.truncatedBlocked || plan.items.length === 0) return;
    if (plan.exceedsBudget) {
      void showErrorMessage(
        "BIDS Subset Exceeds Size Budget",
        `Selected subset is ${formatBytes(plan.totalBytes)}, exceeding the ${formatBytes(plan.budgetBytes)} batch budget. Narrow the subject, modality, or suffix filter.`,
      );
      return;
    }
    if (plan.exceedsMaxFiles) {
      void showErrorMessage(
        "Too Many Files Selected",
        `Selected subset has ${plan.items.length} files (max ${plan.maxFiles}). Narrow the filter first.`,
      );
      return;
    }
    if (plan.totalBytes > 50 * 1024 * 1024 || plan.items.length > 25) {
      const confirm = await showDialog({
        title: "Download BIDS Subset?",
        body: `Download ${plan.items.length} file(s) (${plan.matchedCount} matched + ${plan.companionCount} BIDS sidecars/companions, ${formatBytes(plan.totalBytes)}) into /data/${target.destRoot}?`,
        buttons: [Dialog.cancelButton(), Dialog.okButton({ label: "Download Subset" })],
      });
      if (!confirm.button.accept) return;
    }

    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Downloading…";
    postBar.style.display = "none";
    this._cancelDlBtn.hidden = false;
    this._statusEl.textContent = `Downloading BIDS subset (${plan.items.length} file(s))…`;

    try {
      const result = await getBridge().downloadBidsSubset(
        {
          source,
          datasetId: target.datasetId,
          bucketUrl: target.bucketUrl,
          destRoot: target.destRoot,
          files: plan.items.map((item) => ({
            relPath: item.relPath,
            remoteKey: item.remoteKey,
            size: item.size,
            subject: item.subject,
            modality: item.modality,
          })),
          truncated: plan.truncatedBlocked,
          budgetBytes: plan.budgetBytes,
        },
        (prog) => {
          this._statusEl.textContent =
            `Subset ${prog.completedFiles}/${prog.totalFiles} · ${formatBytes(prog.receivedBytes)} / ${formatBytes(prog.budgetBytes)}` +
            (prog.currentFile ? ` (${prog.currentFile})` : "");
        },
        (cancel) => {
          this._activeCancel = cancel;
        },
      );
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      const parts = [
        `${result.downloaded.length} downloaded`,
        result.skipped.length ? `${result.skipped.length} skipped (existing)` : "",
        result.failed.length ? `${result.failed.length} failed` : "",
      ].filter(Boolean);
      const suffix = result.cancelled
        ? " (cancelled — completed files kept)"
        : result.budgetExceeded
          ? " (stopped at size budget)"
          : "";
      this._statusEl.textContent = `BIDS subset → /data/${result.destRoot}: ${parts.join(", ")}${suffix}.`;
      if (result.downloaded.length > 0 || result.skipped.length > 0) {
        this._renderPostSubsetActions(postBar, result.destRoot);
      }
      if (result.failed.length > 0 && !result.cancelled) {
        const preview = result.failed.slice(0, 5).map((f) => `• ${f.relPath}: ${f.error}`).join("\n");
        void showErrorMessage(
          `BIDS Subset Completed With ${result.failed.length} Error(s)`,
          preview + (result.failed.length > 5 ? `\n…and ${result.failed.length - 5} more.` : ""),
        );
      }
    } catch (err) {
      this._statusEl.textContent = `BIDS subset failed: ${errorMessage(err)}`;
      void showErrorMessage("BIDS Subset Download Failed", errorMessage(err));
    } finally {
      this._activeCancel = undefined;
      this._cancelDlBtn.hidden = true;
      btn.disabled = false;
      btn.textContent = prev;
    }
  }

  private async _refreshOpenNeuroSubsetPlan(): Promise<void> {
    const listing = this._listing;
    if (!listing) return;
    const seq = ++this._openNeuroPlanSeq;
    const items: BridgeBidsListingItem[] = listing.files.map((f) => ({
      relPath: f.path,
      remoteKey: f.s3Key,
      size: f.size,
      subject: f.subject,
      modality: f.modality,
    }));
    const plan = await getBridge().planBidsSubset(items, listing.truncated, {
      subjects: this._subSelect.value ? [this._subSelect.value] : [],
      modalities: this._modSelect.value ? [this._modSelect.value] : [],
      suffixes: this._suffixSelect.value ? [this._suffixSelect.value] : [],
      pathQuery: this._fileFilter.value.trim(),
    });
    if (seq !== this._openNeuroPlanSeq) return;
    this._openNeuroPlan = plan;

    if (this._suffixSelect.options.length <= 1 && plan.suffixes.length > 0) {
      const prev = this._suffixSelect.value;
      this._suffixSelect.replaceChildren();
      this._suffixSelect.append(new Option(`All suffixes (${plan.suffixes.length})`, ""));
      for (const s of plan.suffixes) this._suffixSelect.append(new Option(s, s));
      if (plan.suffixes.includes(prev)) this._suffixSelect.value = prev;
    }

    this._subsetSummaryEl.textContent =
      `${plan.items.length} file(s) (${plan.matchedCount} matched + ${plan.companionCount} BIDS sidecars) · ${formatBytes(plan.totalBytes)}`;

    if (plan.truncatedBlocked) {
      this._subsetWarnEl.textContent = plan.blockReason ?? "Listing truncated — narrow prefix first.";
      this._subsetWarnEl.style.display = "block";
      this._subsetDlBtn.disabled = true;
    } else if (plan.exceedsBudget) {
      this._subsetWarnEl.textContent = `Exceeds ${formatBytes(plan.budgetBytes)} batch budget — narrow subjects, modality, or suffix.`;
      this._subsetWarnEl.style.display = "block";
      this._subsetDlBtn.disabled = true;
    } else if (plan.exceedsMaxFiles) {
      this._subsetWarnEl.textContent = `Exceeds ${plan.maxFiles} file limit — narrow your filter.`;
      this._subsetWarnEl.style.display = "block";
      this._subsetDlBtn.disabled = true;
    } else {
      this._subsetWarnEl.style.display = "none";
      this._subsetDlBtn.disabled = plan.items.length === 0;
    }
  }

  private async _downloadOpenNeuroSubset(): Promise<void> {
    const listing = this._listing;
    const plan = this._openNeuroPlan;
    if (!listing || !plan) return;
    await this._runSubsetDownload(
      plan,
      "openneuro",
      { datasetId: listing.id, destRoot: listing.id },
      this._subsetDlBtn,
      this._subsetPostBar,
    );
  }

  // --- Public S3 ---

  private async _listS3(): Promise<void> {
    const bucketUrl = this._s3UrlInput.value.trim();
    const prefix = this._s3PrefixInput.value.trim();
    this._s3ListBtn.disabled = true;
    this._statusEl.textContent = `Listing S3 objects…`;
    try {
      const listing = await getBridge().listPublicS3(bucketUrl, prefix);
      this._s3Listing = listing;
      this._s3SubFilter = "";
      this._s3ModFilter = "";
      this._s3SuffixFilter = "";
      this._renderS3Listing();
      this._statusEl.textContent =
        `Listed ${listing.files.length}${listing.truncated ? "+" : ""} object(s) in ${listing.bucketName}.`;
    } catch (err) {
      this._s3Listing = undefined;
      this._s3ResultsEl.replaceChildren();
      this._statusEl.textContent = `S3 listing failed: ${errorMessage(err)}`;
    } finally {
      this._s3ListBtn.disabled = false;
    }
  }

  private _renderS3Listing(): void {
    this._s3ResultsEl.replaceChildren();
    const listing = this._s3Listing;
    if (!listing || !listing.files.length) {
      const empty = document.createElement("div");
      empty.style.color = "var(--jp-ui-font-color2)";
      empty.textContent = "No objects matched that S3 bucket/prefix.";
      this._s3ResultsEl.append(empty);
      return;
    }

    const s3Items: BridgeBidsListingItem[] = listing.files.map((f) => ({
      relPath: f.relPath,
      remoteKey: f.key,
      size: f.size,
    }));

    const subsetCard = document.createElement("div");
    subsetCard.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:6px 8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:5px;";
    const s3FilterRow = document.createElement("div");
    s3FilterRow.style.cssText = "display:flex;gap:4px;";
    const s3SubSel = document.createElement("select");
    s3SubSel.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    s3SubSel.setAttribute("aria-label", "S3 BIDS subject filter");
    const s3ModSel = document.createElement("select");
    s3ModSel.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    s3ModSel.setAttribute("aria-label", "S3 BIDS modality filter");
    const s3SufSel = document.createElement("select");
    s3SufSel.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    s3SufSel.setAttribute("aria-label", "S3 BIDS suffix filter");
    s3FilterRow.append(s3SubSel, s3ModSel, s3SufSel);

    const s3ActionRow = document.createElement("div");
    s3ActionRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
    const s3Summary = document.createElement("div");
    s3Summary.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);flex:1;min-width:0;";
    s3Summary.textContent = "Planning S3 BIDS subset…";
    const s3DlBtn = document.createElement("button");
    s3DlBtn.type = "button";
    s3DlBtn.textContent = "Download Subset";
    s3DlBtn.setAttribute("data-testid", "nd-s3-subset-download");
    s3DlBtn.style.cssText = PRIMARY_CSS;
    s3DlBtn.disabled = true;
    s3ActionRow.append(s3Summary, s3DlBtn);

    const s3Warn = document.createElement("div");
    s3Warn.style.cssText = "font-size:10px;color:var(--jp-warn-color1, #ed6c02);line-height:1.35;display:none;";
    const s3PostBar = document.createElement("div");
    s3PostBar.style.cssText = "display:none;flex-wrap:wrap;gap:5px;";

    subsetCard.append(s3FilterRow, s3ActionRow, s3Warn, s3PostBar);
    this._s3ResultsEl.append(subsetCard);

    let activeS3Plan: BridgeBidsSubsetPlan | undefined;
    const refreshS3Plan = async () => {
      const seq = ++this._s3PlanSeq;
      const plan = await getBridge().planBidsSubset(s3Items, listing.truncated, {
        subjects: this._s3SubFilter ? [this._s3SubFilter] : [],
        modalities: this._s3ModFilter ? [this._s3ModFilter] : [],
        suffixes: this._s3SuffixFilter ? [this._s3SuffixFilter] : [],
      });
      if (seq !== this._s3PlanSeq) return;
      activeS3Plan = plan;

      if (s3SubSel.options.length === 0) {
        s3SubSel.append(new Option(`All subjects (${plan.subjects.length})`, ""));
        for (const s of plan.subjects) s3SubSel.append(new Option(s, s));
        s3SubSel.value = this._s3SubFilter;
      }
      if (s3ModSel.options.length === 0) {
        s3ModSel.append(new Option(`All modalities (${plan.modalities.length})`, ""));
        for (const m of plan.modalities) s3ModSel.append(new Option(m, m));
        s3ModSel.value = this._s3ModFilter;
      }
      if (s3SufSel.options.length === 0) {
        s3SufSel.append(new Option(`All suffixes (${plan.suffixes.length})`, ""));
        for (const sf of plan.suffixes) s3SufSel.append(new Option(sf, sf));
        s3SufSel.value = this._s3SuffixFilter;
      }

      s3Summary.textContent =
        `${plan.items.length} file(s) (${plan.matchedCount} matched + ${plan.companionCount} sidecars) · ${formatBytes(plan.totalBytes)}`;
      if (plan.truncatedBlocked) {
        s3Warn.textContent = plan.blockReason ?? "Listing truncated — narrow the S3 prefix first.";
        s3Warn.style.display = "block";
        s3DlBtn.disabled = true;
      } else if (plan.exceedsBudget) {
        s3Warn.textContent = `Exceeds ${formatBytes(plan.budgetBytes)} batch budget — narrow your filter.`;
        s3Warn.style.display = "block";
        s3DlBtn.disabled = true;
      } else if (plan.exceedsMaxFiles) {
        s3Warn.textContent = `Exceeds ${plan.maxFiles} file limit — narrow your filter.`;
        s3Warn.style.display = "block";
        s3DlBtn.disabled = true;
      } else {
        s3Warn.style.display = "none";
        s3DlBtn.disabled = plan.items.length === 0;
      }
    };

    s3SubSel.addEventListener("change", () => {
      this._s3SubFilter = s3SubSel.value;
      void refreshS3Plan();
    });
    s3ModSel.addEventListener("change", () => {
      this._s3ModFilter = s3ModSel.value;
      void refreshS3Plan();
    });
    s3SufSel.addEventListener("change", () => {
      this._s3SuffixFilter = s3SufSel.value;
      void refreshS3Plan();
    });
    s3DlBtn.addEventListener("click", () => {
      if (!activeS3Plan) return;
      void this._runSubsetDownload(
        activeS3Plan,
        "s3",
        { bucketUrl: listing.bucketUrl, destRoot: `s3-${listing.bucketName}` },
        s3DlBtn,
        s3PostBar,
      );
    });
    void refreshS3Plan();
    for (const file of listing.files.slice(0, 150)) {
      const row = document.createElement("div");
      row.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:4px;padding:5px 7px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";
      const pathEl = document.createElement("div");
      pathEl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
      pathEl.textContent = file.relPath;
      const footer = document.createElement("div");
      footer.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
      const sizeEl = document.createElement("span");
      sizeEl.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
      sizeEl.textContent = formatBytes(file.size);
      const btns = document.createElement("div");
      btns.style.cssText = "display:flex;gap:4px;";
      const dest = `s3-${listing.bucketName}/${file.relPath}`;

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.textContent = "Download";
      dlBtn.style.cssText = BTN_CSS;
      dlBtn.addEventListener("click", () => {
        void this._runDownload(dest, file.size, false, dlBtn, (onProg, regCancel) =>
          getBridge().downloadPublicS3File(listing.bucketUrl, file.key, dest, onProg, regCancel));
      });
      btns.append(dlBtn);

      if (/\.nii(\.gz)?$/i.test(file.relPath)) {
        const viewBtn = document.createElement("button");
        viewBtn.type = "button";
        viewBtn.textContent = "View";
        viewBtn.style.cssText = ACTIVE_TAB_CSS;
        viewBtn.addEventListener("click", () => {
          void this._runDownload(dest, file.size, true, viewBtn, (onProg, regCancel) =>
            getBridge().downloadPublicS3File(listing.bucketUrl, file.key, dest, onProg, regCancel));
        });
        btns.append(viewBtn);
      }

      footer.append(sizeEl, btns);
      row.append(pathEl, footer);
      this._s3ResultsEl.append(row);
    }
  }

  // --- Zenodo ---

  private async _searchZenodo(): Promise<void> {
    this._zenodoSearchBtn.disabled = true;
    this._zenodoListing = undefined;
    const q = this._zenodoQueryInput.value.trim();
    this._statusEl.textContent = q ? `Searching Zenodo for "${q}"…` : "Searching Zenodo neuroimaging records…";
    try {
      this._zenodoRecords = await getBridge().searchZenodo(q);
      this._renderZenodoRecords();
      this._statusEl.textContent = `${this._zenodoRecords.length} Zenodo record(s) found.`;
    } catch (err) {
      this._zenodoResultsEl.replaceChildren();
      this._statusEl.textContent = `Zenodo search failed: ${errorMessage(err)}`;
    } finally {
      this._zenodoSearchBtn.disabled = false;
    }
  }

  private _renderZenodoRecords(): void {
    this._zenodoResultsEl.replaceChildren();
    if (!this._zenodoRecords.length) {
      const empty = document.createElement("div");
      empty.style.color = "var(--jp-ui-font-color2)";
      empty.textContent = "No matching public Zenodo records found.";
      this._zenodoResultsEl.append(empty);
      return;
    }
    for (const rec of this._zenodoRecords) {
      const card = document.createElement("div");
      card.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:6px;padding:8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";
      const topRow = document.createElement("div");
      topRow.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
      const idEl = document.createElement("strong");
      idEl.textContent = `zenodo:${rec.id}`;
      const meta = document.createElement("span");
      meta.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
      meta.textContent = `${rec.fileCount} file(s) · ${formatBytes(rec.totalBytes)}`;
      topRow.append(idEl, meta);

      const titleEl = document.createElement("div");
      titleEl.style.cssText = "font-size:11px;font-weight:600;line-height:1.35;";
      titleEl.textContent = rec.title;

      const descEl = document.createElement("div");
      descEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.3;";
      descEl.textContent = rec.description;

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.textContent = "Browse Files";
      openBtn.style.cssText = `${BTN_CSS}align-self:flex-start;margin-top:2px;`;
      openBtn.addEventListener("click", () => void this._openZenodoRecord(rec.id));

      card.append(topRow, titleEl, descEl, openBtn);
      this._zenodoResultsEl.append(card);
    }
  }

  private async _openZenodoRecord(recordId: string): Promise<void> {
    this._statusEl.textContent = `Loading Zenodo record ${recordId}…`;
    try {
      const listing = await getBridge().listZenodoRecord(recordId);
      this._zenodoListing = listing;
      this._renderZenodoFiles();
      this._statusEl.textContent = `Loaded zenodo:${listing.id} (${listing.files.length} file(s)).`;
    } catch (err) {
      this._statusEl.textContent = `Could not load Zenodo record ${recordId}: ${errorMessage(err)}`;
    }
  }

  private _renderZenodoFiles(): void {
    this._zenodoResultsEl.replaceChildren();
    const listing = this._zenodoListing;
    if (!listing) return;

    const backRow = document.createElement("div");
    backRow.style.cssText = "display:flex;align-items:center;gap:6px;";
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.textContent = "← Records";
    backBtn.style.cssText = BTN_CSS;
    backBtn.addEventListener("click", () => {
      this._zenodoListing = undefined;
      this._renderZenodoRecords();
    });
    const head = document.createElement("strong");
    head.style.cssText = "font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    head.textContent = `zenodo:${listing.id} · ${listing.title}`;
    backRow.append(backBtn, head);
    this._zenodoResultsEl.append(backRow);

    if (!listing.files.length) {
      const empty = document.createElement("div");
      empty.style.color = "var(--jp-ui-font-color2)";
      empty.textContent = "This Zenodo record has no publicly downloadable files.";
      this._zenodoResultsEl.append(empty);
      return;
    }

    for (const file of listing.files.slice(0, 150)) {
      const row = document.createElement("div");
      row.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:4px;padding:5px 7px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";
      const nameEl = document.createElement("div");
      nameEl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
      nameEl.textContent = file.key;
      const footer = document.createElement("div");
      footer.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
      const sizeEl = document.createElement("span");
      sizeEl.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
      sizeEl.textContent = formatBytes(file.size);
      const btns = document.createElement("div");
      btns.style.cssText = "display:flex;gap:4px;";
      const dest = `zenodo-${listing.id}/${file.key}`;

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.textContent = "Download";
      dlBtn.style.cssText = BTN_CSS;
      dlBtn.addEventListener("click", () => {
        void this._runDownload(dest, file.size, false, dlBtn, (onProg, regCancel) =>
          getBridge().downloadZenodoFile(listing.id, file.key, file.downloadUrl, onProg, regCancel));
      });
      btns.append(dlBtn);

      if (/\.nii(\.gz)?$/i.test(file.key)) {
        const viewBtn = document.createElement("button");
        viewBtn.type = "button";
        viewBtn.textContent = "View";
        viewBtn.style.cssText = ACTIVE_TAB_CSS;
        viewBtn.addEventListener("click", () => {
          void this._runDownload(dest, file.size, true, viewBtn, (onProg, regCancel) =>
            getBridge().downloadZenodoFile(listing.id, file.key, file.downloadUrl, onProg, regCancel));
        });
        btns.append(viewBtn);
      }

      footer.append(sizeEl, btns);
      row.append(nameEl, footer);
      this._zenodoResultsEl.append(row);
    }
  }

  // --- Local BIDS ---

  private async _refreshLocalFolders(): Promise<void> {
    const prev = this._localFolderSelect.value;
    try {
      const entries = await getBridge().list("");
      const dirs = entries.filter((e) => e.dir && e.name !== ".git").sort((a, b) => a.name.localeCompare(b.name));
      this._localFolderSelect.replaceChildren();
      const rootOpt = document.createElement("option");
      rootOpt.value = "";
      rootOpt.textContent = "/data (workspace root)";
      this._localFolderSelect.append(rootOpt);
      for (const dir of dirs) {
        const opt = document.createElement("option");
        opt.value = dir.path;
        opt.textContent = `/data/${dir.path}`;
        this._localFolderSelect.append(opt);
      }
      if (dirs.some((d) => d.path === prev) || prev === "") {
        this._localFolderSelect.value = prev;
      } else if (dirs.length > 0) {
        this._localFolderSelect.value = dirs[0].path;
      }
    } catch (err) {
      this._statusEl.textContent = `Could not list /data folders: ${errorMessage(err)}`;
    }
  }

  private async _openFindingPath(wsPath: string): Promise<void> {
    const clean = wsPath.replace(/^\/+/, "");
    if (!clean) return;
    try {
      if (/\.nii(\.gz)?$/i.test(clean)) {
        await this._app.commands.execute("docmanager:open", { path: clean, factory: "NiiVue" });
      } else if (/\.(edf|bdf|vhdr)$/i.test(clean)) {
        await this._app.commands.execute("docmanager:open", { path: clean, factory: "Neurodesk EEG Viewer" });
      } else {
        await this._app.commands.execute("docmanager:open", { path: clean });
      }
    } catch (err) {
      void showErrorMessage("Could not open file", errorMessage(err));
    }
  }

  private async _inspectLocal(): Promise<void> {
    const folder = this._localFolderSelect.value;
    const seq = ++this._localInspectSeq;
    this._inspectBtn.disabled = true;
    this._localSeverityFilter = "all";
    this._statusEl.textContent = `Inspecting /data${folder ? `/${folder}` : ""}…`;
    try {
      const bridge = getBridge();
      const report = await bridge.inspectLocalBids(folder);
      if (seq !== this._localInspectSeq) return;
      this._lastLocalReport = report;
      this._lastLocalHealth = undefined;
      this._renderLocalReport(report);

      const totalCandidates = (report.candidates?.imaging.length ?? 0) + (report.candidates?.eeg.length ?? 0);
      if (totalCandidates > 0) {
        this._statusEl.textContent = `Probing ${totalCandidates} NIfTI/DWI/Motion/EEG header(s)…`;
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
          {
            isCancelled: () => seq !== this._localInspectSeq || this.isDisposed,
            onProgress: (done, total) => {
              if (seq === this._localInspectSeq && (done === total || done % 8 === 0)) {
                this._statusEl.textContent = `Probing headers ${done}/${total}…`;
              }
            },
          },
        );
        if (seq !== this._localInspectSeq) return;
        this._lastLocalHealth = health;
        this._renderLocalReport(report, health);
        this._statusEl.textContent =
          `Inspected ${report.fileCount} file(s) (${health.probedImaging} NIfTI, ${health.probedEeg} EEG probed): ` +
          `${health.errorCount} error(s), ${health.warningCount} warning(s).`;
      } else {
        const errors = report.findings.filter((f) => f.severity === "error").length;
        const warnings = report.findings.filter((f) => f.severity === "warning").length;
        this._statusEl.textContent = `Inspected ${report.fileCount} file(s): ${errors} error(s), ${warnings} warning(s).`;
      }
    } catch (err) {
      if (seq !== this._localInspectSeq) return;
      this._statusEl.textContent = `Inspection failed: ${errorMessage(err)}`;
      this._localResultsEl.replaceChildren();
    } finally {
      if (seq === this._localInspectSeq) {
        this._inspectBtn.disabled = false;
      }
    }
  }

  private _renderLocalReport(report: BridgeBidsInspection, health?: BidsHealthSummary): void {
    this._localResultsEl.replaceChildren();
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
    qcBtn.addEventListener("click", () => {
      void this._app.commands.execute(CMD_OPEN_QC_GALLERY, { root: report.root });
    });
    const cohortBtn = document.createElement("button");
    cohortBtn.type = "button";
    cohortBtn.textContent = "Open in Cohort Summary";
    cohortBtn.setAttribute("data-testid", "nd-bids-open-cohort");
    cohortBtn.style.cssText = BTN_CSS;
    cohortBtn.addEventListener("click", () => {
      void this._app.commands.execute("neurodesk:open-cohort-workbench", { root: report.root });
    });
    actionRow.append(qcBtn, cohortBtn);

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
    this._localResultsEl.append(summary);

    if (!allFindings.length) {
      const clean = document.createElement("div");
      clean.setAttribute("data-testid", "nd-bids-health-clean");
      clean.style.cssText = "padding:6px 8px;border:1px solid var(--jp-border-color2);border-radius:4px;color:var(--jp-success-color1, #2e7d32);font-size:11px;";
      clean.textContent = "No BIDS metadata or header integrity issues found in this local folder.";
      this._localResultsEl.append(clean);
      return;
    }

    const errCount = allFindings.filter((f) => f.severity === "error").length;
    const warnCount = allFindings.filter((f) => f.severity === "warning").length;
    const infoCount = allFindings.filter((f) => f.severity === "info").length;

    // Severity filter chips (applied BEFORE the 150-row display cap).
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
      btn.style.cssText = this._localSeverityFilter === chip.key ? ACTIVE_TAB_CSS : BTN_CSS;
      btn.addEventListener("click", () => {
        this._localSeverityFilter = chip.key;
        if (this._lastLocalReport) {
          this._renderLocalReport(this._lastLocalReport, this._lastLocalHealth);
        }
      });
      filterBar.append(btn);
    }
    this._localResultsEl.append(filterBar);

    const order: Record<string, number> = { error: 0, warning: 1, info: 2 };
    const filtered = allFindings.filter(
      (f) => this._localSeverityFilter === "all" || f.severity === this._localSeverityFilter,
    );
    const sorted = [...filtered].sort((a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3));

    if (!sorted.length) {
      const none = document.createElement("div");
      none.style.cssText = "padding:6px 8px;font-size:11px;color:var(--jp-ui-font-color2);";
      none.textContent = `No ${this._localSeverityFilter} findings.`;
      this._localResultsEl.append(none);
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
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.textContent = "Open";
        openBtn.title = `Open /data/${item.openPath}`;
        openBtn.style.cssText = "padding:1px 6px;border:1px solid var(--jp-border-color1);border-radius:3px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:10px;";
        const target = item.openPath;
        openBtn.addEventListener("click", () => { void this._openFindingPath(target); });
        topLine.append(openBtn);
      }

      const pathEl = document.createElement("div");
      pathEl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
      pathEl.textContent = item.path;

      const msgEl = document.createElement("div");
      msgEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.35;";
      msgEl.textContent = item.message;

      row.append(topLine, pathEl, msgEl);
      this._localResultsEl.append(row);
    }

    if (sorted.length > 150) {
      const more = document.createElement("div");
      more.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);padding:4px 2px;";
      more.textContent = `Showing first 150 of ${sorted.length} matching findings.`;
      this._localResultsEl.append(more);
    }
  }

  protected override onAfterShow(): void {
    if (!this._loadedInitial) {
      this._loadedInitial = true;
      void this._search();
    }
  }

  // --- OpenNeuro ---

  private async _search(): Promise<void> {
    this._searchBtn.disabled = true;
    this._listing = undefined;
    this._syncModeUi();
    const q = this._searchInput.value.trim();
    this._statusEl.textContent = q ? `Searching OpenNeuro for "${q}"…` : "Featured OpenNeuro BIDS datasets";
    try {
      const datasets = await getBridge().searchOpenNeuro(q);
      this._renderDatasets(datasets);
      this._statusEl.textContent = `${datasets.length} dataset(s). Click one to inspect BIDS files.`;
    } catch (err) {
      this._statusEl.textContent = `Search failed: ${errorMessage(err)}`;
    } finally {
      this._searchBtn.disabled = false;
    }
  }

  private _renderDatasets(datasets: BridgeOpenNeuroDataset[]): void {
    this._resultsEl.replaceChildren();
    if (!datasets.length) {
      const empty = document.createElement("div");
      empty.style.color = "var(--jp-ui-font-color2)";
      empty.textContent = "No matching datasets. Try a dataset ID such as ds000001.";
      this._resultsEl.append(empty);
      return;
    }
    for (const ds of datasets) {
      const card = document.createElement("div");
      card.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:6px;padding:8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";

      const topRow = document.createElement("div");
      topRow.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
      const idEl = document.createElement("strong");
      idEl.textContent = ds.id;
      const meta = document.createElement("span");
      meta.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
      const parts: string[] = [];
      if (ds.modalities.length) parts.push(ds.modalities.join(", "));
      if (ds.subjects !== undefined) parts.push(`${ds.subjects} subj`);
      meta.textContent = parts.join(" · ");
      topRow.append(idEl, meta);

      const nameEl = document.createElement("div");
      nameEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.35;";
      nameEl.textContent = ds.name;

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.textContent = "Browse Files";
      openBtn.style.cssText = `${BTN_CSS}align-self:flex-start;margin-top:2px;`;
      openBtn.addEventListener("click", () => {
        this._openNeuroPrefixInput.value = "";
        void this._openDataset(ds.id, "");
      });

      card.append(topRow, nameEl, openBtn);
      this._resultsEl.append(card);
    }
  }

  private async _openDataset(id: string, rawPrefix = ""): Promise<void> {
    const seq = ++this._openNeuroLoadSeq;
    const trimmedPrefix = rawPrefix.trim();
    this._openNeuroDatasetId = id;
    this._openNeuroPrefixBtn.disabled = true;
    this._statusEl.textContent = trimmedPrefix
      ? `Listing OpenNeuro S3 files for ${id}/${trimmedPrefix}…`
      : `Listing OpenNeuro S3 files for ${id}…`;
    try {
      const listing = await getBridge().listOpenNeuroDataset(id, trimmedPrefix);
      if (seq !== this._openNeuroLoadSeq) return;
      this._listing = listing;
      this._openNeuroPrefixInput.value = listing.prefix ?? trimmedPrefix;
      const prefixLabel = listing.prefix ? `/${listing.prefix}` : "";
      this._datasetHeader.textContent = `${listing.id}${prefixLabel} (${listing.files.length}${listing.truncated ? "+" : ""} files)`;

      this._subSelect.replaceChildren();
      const allSub = document.createElement("option");
      allSub.value = "";
      allSub.textContent = `All subjects (${listing.subjects.length})`;
      this._subSelect.append(allSub);
      for (const s of listing.subjects) {
        const opt = document.createElement("option");
        opt.value = s;
        opt.textContent = s;
        this._subSelect.append(opt);
      }

      this._modSelect.replaceChildren();
      const allMod = document.createElement("option");
      allMod.value = "";
      allMod.textContent = `All modalities (${listing.modalities.length})`;
      this._modSelect.append(allMod);
      for (const m of listing.modalities) {
        const opt = document.createElement("option");
        opt.value = m;
        opt.textContent = m;
        this._modSelect.append(opt);
      }

      this._suffixSelect.replaceChildren();
      this._suffixSelect.append(new Option("All suffixes", ""));

      this._fileFilter.value = "";
      this._subsetPostBar.style.display = "none";
      this._openNeuroPlan = undefined;
      this._syncModeUi();
      this._statusEl.textContent = listing.truncated
        ? `Loaded ${listing.id}${prefixLabel} (truncated at ${listing.files.length} files — enter a subject/path prefix above to narrow).`
        : `Loaded ${listing.id}${prefixLabel} (${listing.subjects.length} subjects).`;
      this._renderFiles();
      void this._refreshOpenNeuroSubsetPlan();
    } catch (err) {
      if (seq !== this._openNeuroLoadSeq) return;
      this._statusEl.textContent = `Could not list ${id}: ${errorMessage(err)}`;
    } finally {
      if (seq === this._openNeuroLoadSeq) {
        this._openNeuroPrefixBtn.disabled = false;
      }
    }
  }

  private _renderFiles(): void {
    this._fileListEl.replaceChildren();
    const listing = this._listing;
    if (!listing) return;
    const sub = this._subSelect.value;
    const mod = this._modSelect.value;
    const suf = this._suffixSelect.value;
    const q = this._fileFilter.value.trim().toLowerCase();

    const filtered = listing.files.filter((f) => {
      if (sub && f.subject !== sub) return false;
      if (mod && f.modality !== mod) return false;
      if (suf && !new RegExp(`_${suf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`, "i").test(f.path)) return false;
      if (q && !f.path.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      const none = document.createElement("div");
      none.style.color = "var(--jp-ui-font-color2)";
      none.textContent = "No files match the current filters.";
      this._fileListEl.append(none);
      return;
    }

    for (const file of filtered.slice(0, 150)) {
      const row = document.createElement("div");
      row.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:4px;padding:5px 7px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";

      const pathEl = document.createElement("div");
      pathEl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
      pathEl.textContent = file.path;

      const footer = document.createElement("div");
      footer.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
      const sizeEl = document.createElement("span");
      sizeEl.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
      sizeEl.textContent = formatBytes(file.size);

      const btns = document.createElement("div");
      btns.style.cssText = "display:flex;gap:4px;";
      const dest = `${listing.id}/${file.path}`;

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.textContent = "Download";
      dlBtn.style.cssText = BTN_CSS;
      dlBtn.addEventListener("click", () => {
        void this._runDownload(dest, file.size, false, dlBtn, (onProg, regCancel) =>
          getBridge().downloadOpenNeuroFile(listing.id, file.path, file.s3Key, onProg, regCancel));
      });
      btns.append(dlBtn);

      if (/\.nii(\.gz)?$/i.test(file.path)) {
        const viewBtn = document.createElement("button");
        viewBtn.type = "button";
        viewBtn.textContent = "View";
        viewBtn.title = "Download into /data and open in NiiVue";
        viewBtn.style.cssText = ACTIVE_TAB_CSS;
        viewBtn.addEventListener("click", () => {
          void this._runDownload(dest, file.size, true, viewBtn, (onProg, regCancel) =>
            getBridge().downloadOpenNeuroFile(listing.id, file.path, file.s3Key, onProg, regCancel));
        });
        btns.append(viewBtn);
      }

      footer.append(sizeEl, btns);
      row.append(pathEl, footer);
      this._fileListEl.append(row);
    }
  }
}
