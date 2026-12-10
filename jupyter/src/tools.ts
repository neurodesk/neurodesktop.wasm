import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { LabIcon } from "@jupyterlab/ui-components";
import { Widget } from "@lumino/widgets";
import {
  errorMessage,
  getBridge,
  type BridgeArchiveSaveProgress,
  type BridgeCacheBudgetPreset,
  type BridgeContainerSourceMode,
  type BridgeSavedArchive,
  type BridgeStorageSummary,
  type BridgeWorkspaceUsageSummary,
  type CatalogTool,
} from "./bridge.ts";
import {
  CMD_OPEN_COHORT_WORKBENCH,
  CMD_OPEN_DICOM_BIDS,
  CMD_OPEN_GUEST_PORT,
  CMD_OPEN_IN_GUI_APP,
  CMD_OPEN_PIPELINE_BUILDER,
  CMD_OPEN_QC_GALLERY,
  CMD_OPEN_TOOL_FORMS,
  CMD_PIN_NOTEBOOK_CONTAINER,
} from "./command-ids.ts";
import { createDiagnosticsSection } from "./diagnostics.ts";
import { createLocalMountsSection } from "./local-mounts-ui.ts";

const NEURODESK_ICON = new LabIcon({
  name: "neurodesk:tools-icon",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12h8M12 8v8"/></svg>`,
});

const BTN_CSS =
  "padding:4px 8px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

class NeurodeskToolsPanel extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _statusEl: HTMLDivElement;
  private readonly _filterInput: HTMLInputElement;
  private readonly _catSelect: HTMLSelectElement;
  private readonly _loadBtn: HTMLButtonElement;
  private readonly _listEl: HTMLDivElement;
  private readonly _persistCb: HTMLInputElement;
  private readonly _storageDetailsEl: HTMLDetailsElement;
  private readonly _readonlyBannerEl: HTMLDivElement;
  private readonly _readonlyTextEl: HTMLSpanElement;
  private readonly _reloadLockBtn: HTMLButtonElement;
  private readonly _budgetSelect: HTMLSelectElement;
  private readonly _sourceSelect: HTMLSelectElement;
  private readonly _storageStatsEl: HTMLDivElement;
  private readonly _workspaceUsageEl: HTMLDivElement;
  private readonly _savedArchivesEl: HTMLDivElement;
  private _savedArchives: BridgeSavedArchive[] = [];
  private _activeArchiveSaves = new Map<string, BridgeArchiveSaveProgress>();
  private readonly _portsEl: HTMLDivElement;
  private _disposeLocalMounts: (() => void) | undefined;
  private _tools: CatalogTool[] = [];
  private _loading = false;
  private _pollTimer: ReturnType<typeof setInterval> | undefined;
  private _readonlyPollTimer: ReturnType<typeof setInterval> | undefined;
  private _lockProbeInFlight = false;
  private _lockHintChannel: BroadcastChannel | undefined;

  constructor(app: JupyterFrontEnd) {
    super();
    this._app = app;
    this.id = "neurodesk-tools-panel";
    this.title.icon = NEURODESK_ICON;
    this.title.caption = "Neurodesk Tools & Modules";
    this.addClass("nd-tools-panel");

    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow:hidden;font-family:var(--jp-ui-font-family);font-size:12px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

    const header = document.createElement("div");
    header.style.cssText = "padding:10px;border-bottom:1px solid var(--jp-border-color2);display:flex;flex-direction:column;gap:8px;";

    const titleRow = document.createElement("div");
    titleRow.style.cssText = "font-weight:600;font-size:13px;";
    titleRow.textContent = "Neurodesk Tools & Modules";
    header.append(titleRow);

    this._statusEl = document.createElement("div");
    this._statusEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    this._statusEl.textContent = "Catalog not loaded yet (VM stays idle until requested).";
    header.append(this._statusEl);

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;flex-wrap:wrap;gap:5px;";

    this._loadBtn = document.createElement("button");
    this._loadBtn.type = "button";
    this._loadBtn.textContent = "Load Catalog";
    this._loadBtn.style.cssText =
      "padding:4px 8px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
    this._loadBtn.addEventListener("click", () => void this._loadCatalog());
    actions.append(this._loadBtn);

    const addAction = (label: string, title: string, cmd: string) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      btn.title = title;
      btn.style.cssText = BTN_CSS;
      btn.addEventListener("click", () => void this._app.commands.execute(cmd));
      actions.append(btn);
    };

    addAction("Tool Forms", "Run niimath, FSL, ANTs, NiftyReg, or dcm2niix via interactive forms", CMD_OPEN_TOOL_FORMS);
    addAction("Pipeline Builder", "Chain Neurodesk tools visually and export a pinned .ipynb", CMD_OPEN_PIPELINE_BUILDER);
    addAction("QC Gallery", "Inspect orthogonal NIfTI mid-slices across /data and rate Pass/Warn/Fail", CMD_OPEN_QC_GALLERY);
    addAction("Cohort Summary", "Aggregate BIDS participants.tsv, QC ratings, and NIfTI ROI stats (zero-VM)", CMD_OPEN_COHORT_WORKBENCH);
    addAction("Pin Container", "Pin a Neurodesk container in the active notebook's metadata.neurodesk", CMD_PIN_NOTEBOOK_CONTAINER);
    addAction("Sample MNI152", "Download MNI152 sample brain volume and open in NiiVue", "neurodesk:load-sample-mni152");
    addAction("DICOM → BIDS", "Guided DICOM/NIfTI to BIDS dataset importer", CMD_OPEN_DICOM_BIDS);
    addAction("DICOM → NIfTI", "Convert local DICOM folder to NIfTI via WebAssembly", "neurodesk:convert-dicom-local");
    addAction("Tutorials", "Open built-in interactive Neurodesk tutorial notebooks", "neurodesk:open-tutorial");
    addAction("Share Link", "Create a shareable session URL (?container=&notebook=&data=&repo=)", "neurodesk:share-session");
    addAction("Export /data", "Download all in-memory /data files as .tar.gz", "neurodesk:export-workspace");

    header.append(actions);

    // Collapsible Storage & CVMFS Cache Manager
    const storageDetails = document.createElement("details");
    this._storageDetailsEl = storageDetails;
    storageDetails.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:5px;padding:6px 8px;background:var(--jp-layout-color0);font-size:11px;";
    const storageSummary = document.createElement("summary");
    storageSummary.style.cssText = "cursor:pointer;font-weight:600;";
    storageSummary.textContent = "Storage & CVMFS Cache";
    storageDetails.addEventListener("toggle", () => {
      if (storageDetails.open) void this._refreshStorage();
    });

    const storageBody = document.createElement("div");
    storageBody.style.cssText = "display:flex;flex-direction:column;gap:6px;padding-top:6px;";

    const persistLabel = document.createElement("label");
    persistLabel.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer;";
    this._persistCb = document.createElement("input");
    this._persistCb.type = "checkbox";
    this._persistCb.addEventListener("change", () => void this._togglePersist());
    persistLabel.append(this._persistCb, document.createTextNode("Persist /data across views & reloads (OPFS)"));

    this._readonlyBannerEl = document.createElement("div");
    this._readonlyBannerEl.hidden = true;
    this._readonlyBannerEl.dataset.testid = "opfs-readonly-banner";
    this._readonlyBannerEl.style.cssText =
      "display:none;align-items:center;justify-content:space-between;gap:6px;padding:4px 6px;border-radius:4px;background:rgba(245,196,107,0.14);border:1px solid rgba(245,196,107,0.4);color:var(--jp-ui-font-color1);";
    this._readonlyTextEl = document.createElement("span");
    this._readonlyTextEl.textContent = "Not saving in this tab (another tab holds /data lock).";
    this._reloadLockBtn = document.createElement("button");
    this._reloadLockBtn.type = "button";
    this._reloadLockBtn.textContent = "Reload";
    this._reloadLockBtn.style.cssText = BTN_CSS;
    this._reloadLockBtn.addEventListener("click", () => {
      try {
        window.parent.location.reload();
      } catch {
        window.location.reload();
      }
    });
    this._readonlyBannerEl.append(this._readonlyTextEl, this._reloadLockBtn);

    const budgetRow = document.createElement("label");
    budgetRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
    const budgetLabel = document.createElement("span");
    budgetLabel.textContent = "CVMFS cache budget:";
    this._budgetSelect = document.createElement("select");
    this._budgetSelect.id = "nd-cvmfs-budget";
    this._budgetSelect.style.cssText =
      "padding:2px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);font-size:11px;";
    for (const [val, text] of [
      ["auto", "Auto (50% quota, ≥1 GiB)"],
      ["1g", "1 GiB"],
      ["4g", "4 GiB"],
      ["unlimited", "Unlimited"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      this._budgetSelect.append(opt);
    }
    this._budgetSelect.addEventListener("change", () => void this._changeBudget());
    budgetRow.append(budgetLabel, this._budgetSelect);

    const sourceRow = document.createElement("label");
    sourceRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
    const sourceLabel = document.createElement("span");
    sourceLabel.textContent = "Container source:";
    this._sourceSelect = document.createElement("select");
    this._sourceSelect.id = "nd-container-source";
    this._sourceSelect.title = "Applies to newly prepared unsaved container builds (locally saved .simg images are always preferred)";
    this._sourceSelect.style.cssText =
      "padding:2px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);font-size:11px;";
    for (const [val, text] of [
      ["cvmfs", "CVMFS (default; saved .simg used first)"],
      ["auto", "Stream .simg → CVMFS (new builds)"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      this._sourceSelect.append(opt);
    }
    this._sourceSelect.addEventListener("change", () => void this._changeSource());
    sourceRow.append(sourceLabel, this._sourceSelect);

    this._storageStatsEl = document.createElement("div");
    this._storageStatsEl.style.cssText = "color:var(--jp-ui-font-color2);line-height:1.4;white-space:pre-line;";
    this._storageStatsEl.textContent = "Click Refresh to inspect storage.";

    const storageBtns = document.createElement("div");
    storageBtns.style.cssText = "display:flex;flex-wrap:wrap;gap:5px;";

    const refreshStBtn = document.createElement("button");
    refreshStBtn.type = "button";
    refreshStBtn.textContent = "Refresh";
    refreshStBtn.style.cssText = BTN_CSS;
    refreshStBtn.addEventListener("click", () => void this._refreshStorage());

    const pruneCvmfsBtn = document.createElement("button");
    pruneCvmfsBtn.type = "button";
    pruneCvmfsBtn.textContent = "Prune now";
    pruneCvmfsBtn.style.cssText = BTN_CSS;
    pruneCvmfsBtn.addEventListener("click", () => void this._pruneCvmfs());

    const clearCvmfsBtn = document.createElement("button");
    clearCvmfsBtn.type = "button";
    clearCvmfsBtn.textContent = "Clear CVMFS Cache";
    clearCvmfsBtn.style.cssText = BTN_CSS;
    clearCvmfsBtn.addEventListener("click", () => void this._clearCvmfs());

    const clearRangesBtn = document.createElement("button");
    clearRangesBtn.type = "button";
    clearRangesBtn.textContent = "Clear Archive Ranges";
    clearRangesBtn.style.cssText = BTN_CSS;
    clearRangesBtn.addEventListener("click", () => void this._clearArchiveRanges());

    const clearMlBtn = document.createElement("button");
    clearMlBtn.type = "button";
    clearMlBtn.textContent = "Clear ML Cache";
    clearMlBtn.style.cssText = BTN_CSS;
    clearMlBtn.addEventListener("click", () => void this._clearMlCache());

    const clearPyodideBtn = document.createElement("button");
    clearPyodideBtn.type = "button";
    clearPyodideBtn.textContent = "Clear Pyodide Cache";
    clearPyodideBtn.style.cssText = BTN_CSS;
    clearPyodideBtn.addEventListener("click", () => void this._clearPyodideCache());

    const clearOpfsBtn = document.createElement("button");
    clearOpfsBtn.type = "button";
    clearOpfsBtn.textContent = "Clear OPFS Data";
    clearOpfsBtn.style.cssText = BTN_CSS;
    clearOpfsBtn.addEventListener("click", () => void this._clearOpfs());

    storageBtns.append(refreshStBtn, pruneCvmfsBtn, clearCvmfsBtn, clearRangesBtn, clearMlBtn, clearPyodideBtn, clearOpfsBtn);

    const usageHead = document.createElement("div");
    usageHead.style.cssText =
      "display:flex;justify-content:space-between;align-items:baseline;border-top:1px solid var(--jp-border-color2);padding-top:6px;margin-top:4px;";
    const usageTitle = document.createElement("strong");
    usageTitle.textContent = "/data Space Breakdown";
    const usageSub = document.createElement("span");
    usageSub.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
    usageSub.textContent = "In-memory only";
    usageHead.append(usageTitle, usageSub);

    this._workspaceUsageEl = document.createElement("div");
    this._workspaceUsageEl.dataset.testid = "nd-workspace-usage";
    this._workspaceUsageEl.style.cssText = "display:flex;flex-direction:column;gap:4px;max-height:150px;overflow-y:auto;";
    this._workspaceUsageEl.textContent = "Click Refresh to inspect /data.";

    const savedHead = document.createElement("div");
    savedHead.style.cssText =
      "display:flex;justify-content:space-between;align-items:baseline;border-top:1px solid var(--jp-border-color2);padding-top:6px;margin-top:4px;";
    const savedTitle = document.createElement("strong");
    savedTitle.textContent = "Saved Container Images";
    const savedSub = document.createElement("span");
    savedSub.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
    savedSub.textContent = "Used on next prepare";
    savedHead.append(savedTitle, savedSub);

    this._savedArchivesEl = document.createElement("div");
    this._savedArchivesEl.id = "nd-saved-archives";
    this._savedArchivesEl.style.cssText = "display:flex;flex-direction:column;gap:4px;max-height:160px;overflow-y:auto;";
    this._savedArchivesEl.textContent = "No locally saved .simg images.";

    storageBody.append(
      persistLabel,
      this._readonlyBannerEl,
      budgetRow,
      sourceRow,
      this._storageStatsEl,
      storageBtns,
      usageHead,
      this._workspaceUsageEl,
      savedHead,
      this._savedArchivesEl,
    );
    storageDetails.append(storageSummary, storageBody);
    header.append(storageDetails);

    const localMountsSection = createLocalMountsSection(this._app);
    this._disposeLocalMounts = localMountsSection.dispose;
    header.append(localMountsSection.element);

    // Collapsible Guest Web Servers / Port Forwarding section
    const portsDetails = document.createElement("details");
    portsDetails.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:5px;padding:6px 8px;background:var(--jp-layout-color0);font-size:11px;";
    const portsSummary = document.createElement("summary");
    portsSummary.style.cssText = "cursor:pointer;font-weight:600;";
    portsSummary.textContent = "Guest Web Servers (Ports)";
    portsDetails.addEventListener("toggle", () => {
      if (portsDetails.open) void this._refreshPorts();
    });

    const portsBody = document.createElement("div");
    portsBody.style.cssText = "display:flex;flex-direction:column;gap:5px;padding-top:6px;";
    const portsActions = document.createElement("div");
    portsActions.style.cssText = "display:flex;gap:5px;";
    const scanBtn = document.createElement("button");
    scanBtn.type = "button";
    scanBtn.textContent = "Scan Ports";
    scanBtn.style.cssText = BTN_CSS;
    scanBtn.addEventListener("click", () => void this._refreshPorts());
    const openCustomBtn = document.createElement("button");
    openCustomBtn.type = "button";
    openCustomBtn.textContent = "Open Port…";
    openCustomBtn.style.cssText = BTN_CSS;
    openCustomBtn.addEventListener("click", () => void this._app.commands.execute(CMD_OPEN_GUEST_PORT));
    portsActions.append(scanBtn, openCustomBtn);

    this._portsEl = document.createElement("div");
    this._portsEl.style.cssText = "display:flex;flex-direction:column;gap:4px;color:var(--jp-ui-font-color2);";
    this._portsEl.textContent = "No listening servers detected.";

    portsBody.append(portsActions, this._portsEl);
    portsDetails.append(portsSummary, portsBody);
    header.append(portsDetails);
    header.append(createDiagnosticsSection());

    const filterRow = document.createElement("div");
    filterRow.style.cssText = "display:flex;gap:6px;";
    this._filterInput = document.createElement("input");
    this._filterInput.type = "search";
    this._filterInput.placeholder = "Filter tools (fsl, niimath, ants…)";
    this._filterInput.style.cssText =
      "flex:1;min-width:0;padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-input-active-background, var(--jp-layout-color0));color:var(--jp-ui-font-color1);font-size:12px;";
    this._filterInput.addEventListener("input", () => this._renderList());

    this._catSelect = document.createElement("select");
    this._catSelect.style.cssText =
      "max-width:110px;padding:4px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:11px;";
    const allCat = document.createElement("option");
    allCat.value = "";
    allCat.textContent = "All categories";
    this._catSelect.append(allCat);
    this._catSelect.addEventListener("change", () => this._renderList());

    filterRow.append(this._filterInput, this._catSelect);
    header.append(filterRow);

    this._listEl = document.createElement("div");
    this._listEl.style.cssText = "flex:1 1 auto;overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:8px;";

    this.node.append(header, this._listEl);
  }

  protected override onAfterShow(): void {
    void this._refreshStorage();
    void this._refreshPorts();
    if (!this._pollTimer) {
      this._pollTimer = setInterval(() => {
        if (this.isVisible) void this._refreshPorts();
      }, 6000);
    }
  }

  protected override onBeforeHide(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = undefined;
    }
    this._stopReadonlyMonitor();
  }

  override dispose(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = undefined;
    }
    this._stopReadonlyMonitor();
    this._disposeLocalMounts?.();
    this._disposeLocalMounts = undefined;
    super.dispose();
  }

  private _startReadonlyMonitor(): void {
    if (!this._readonlyPollTimer) {
      this._readonlyPollTimer = setInterval(() => {
        if (this.isVisible) void this._pollReadonlyLockStatus();
      }, 2500);
    }
    if (!this._lockHintChannel && typeof BroadcastChannel !== "undefined") {
      try {
        this._lockHintChannel = new BroadcastChannel("neurodesk-opfs-lock-hint-v1");
        this._lockHintChannel.onmessage = (ev: MessageEvent) => {
          const data = ev.data as { type?: string } | null;
          if (data?.type === "writer-released") {
            void this._pollReadonlyLockStatus();
          }
        };
      } catch {}
    }
  }

  private async _pollReadonlyLockStatus(): Promise<void> {
    if (this._lockProbeInFlight || this.isDisposed) return;
    this._lockProbeInFlight = true;
    try {
      const status = await getBridge().probeOpfsLockStatus();
      if (this.isDisposed) return;
      this._updateReadonlyBanner(status.opfsState === "readonly", status.writerLockAvailable);
    } catch {
    } finally {
      this._lockProbeInFlight = false;
    }
  }

  private _updateReadonlyBanner(isReadonly: boolean, writerLockAvailable: boolean): void {
    this._readonlyBannerEl.hidden = !isReadonly;
    this._readonlyBannerEl.style.display = isReadonly ? "flex" : "none";
    if (isReadonly) {
      this._storageDetailsEl.open = true;
      this._startReadonlyMonitor();
      if (writerLockAvailable) {
        this._readonlyTextEl.textContent = "Writer tab released /data lock — reload to take write lock.";
        this._reloadLockBtn.textContent = "Reload & Take Lock";
      } else {
        this._readonlyTextEl.textContent = "Not saving in this tab (another tab holds /data lock).";
        this._reloadLockBtn.textContent = "Reload";
      }
    } else {
      this._stopReadonlyMonitor();
    }
  }

  private _stopReadonlyMonitor(): void {
    if (this._readonlyPollTimer) {
      clearInterval(this._readonlyPollTimer);
      this._readonlyPollTimer = undefined;
    }
    if (this._lockHintChannel) {
      try { this._lockHintChannel.close(); } catch {}
      this._lockHintChannel = undefined;
    }
  }

  private _renderStorage(info: BridgeStorageSummary, note?: string): void {
    this._persistCb.checked = info.persistEnabled;
    this._persistCb.disabled = !info.opfsSupported;
    this._updateReadonlyBanner(info.opfsState === "readonly", Boolean(info.writerLockAvailable));
    this._budgetSelect.value = info.cvmfsBudgetPreset;
    this._sourceSelect.value = info.containerSource;
    const durability = info.storagePersisted === undefined
      ? ""
      : info.storagePersisted
        ? " (durable)"
        : " (best-effort)";
    const stateTag = info.opfsState === "writing"
      ? " · saving"
      : info.opfsState === "readonly"
        ? " · not saving in this tab"
        : info.opfsState === "error"
          ? " · error"
          : "";
    const budgetText = info.cvmfsBudgetBytes !== undefined
      ? `budget: ${formatBytes(info.cvmfsBudgetBytes)}`
      : "budget: unlimited";
    const mlSizeText = info.mlCacheError
      ? `unavailable (${info.mlCacheError})`
      : info.mlCacheEntries === 0
        ? "0 cached file(s)"
        : info.mlCacheUnknownSizeEntries > 0
          ? `${info.mlCacheEntries} file(s) · ~${formatBytes(info.mlCacheBytes)} (+${info.mlCacheUnknownSizeEntries} unknown size)`
          : `${info.mlCacheEntries} file(s) · ${formatBytes(info.mlCacheBytes)}`;
    const pyEntries = info.pyodideCacheEntries ?? 0;
    const pyBytes = info.pyodideCacheBytes ?? 0;
    const pyUnknown = info.pyodideCacheUnknownSizeEntries ?? 0;
    const pySizeText = info.pyodideCacheError
      ? `unavailable (${info.pyodideCacheError})`
      : pyEntries === 0
        ? "not cached yet (loads on first Python run)"
        : pyUnknown > 0
          ? `${pyEntries} file(s) · ~${formatBytes(pyBytes)} (+${pyUnknown} unknown size)`
          : `${pyEntries} file(s) · ${formatBytes(pyBytes)}`;
    const lines = [
      `OPFS /data: ${info.opfsFiles} file(s) · ${formatBytes(info.opfsBytes)}${stateTag}${durability}`,
      `CVMFS cache: ${info.cvmfsObjects} object(s) · ${formatBytes(info.cvmfsBytes)} (${budgetText})`,
      `Archive ranges: ${info.archiveRangeEntries} cached block(s)`,
      `Pyodide runtime: ${pySizeText}`,
      `ML models (lmLite): ${mlSizeText}`,
    ];
    if (info.usageBytes !== undefined && info.quotaBytes !== undefined) {
      lines.push(`Browser quota: ${formatBytes(info.usageBytes)} / ${formatBytes(info.quotaBytes)}`);
    }
    if (note) {
      lines.push(note);
    }
    if (info.lastError) {
      lines.push(`Warning: ${info.lastError}`);
    }
    this._storageStatsEl.textContent = lines.join("\n");
  }

  private _renderWorkspaceUsage(usage: BridgeWorkspaceUsageSummary): void {
    this._workspaceUsageEl.replaceChildren();
    if (!usage.entries.length && !usage.mountedFolders.length) {
      const empty = document.createElement("div");
      empty.style.color = "var(--jp-ui-font-color2)";
      empty.textContent = "No files in /data yet.";
      this._workspaceUsageEl.append(empty);
      return;
    }
    const header = document.createElement("div");
    header.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
    header.textContent =
      `In-memory /data: ${usage.totalFiles} file(s) · ${formatBytes(usage.totalBytes)}${usage.truncated ? " (truncated scan)" : ""}`;
    this._workspaceUsageEl.append(header);

    for (const entry of usage.entries.slice(0, 12)) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;";
      const left = document.createElement("span");
      left.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0;";
      left.title = entry.reason ? `${entry.path} — ${entry.reason}` : entry.path;
      left.textContent = `${entry.isDir ? "📁" : "📄"} ${entry.path} (${formatBytes(entry.bytes)})`;

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.textContent = "Delete";
      delBtn.style.cssText = BTN_CSS;
      delBtn.disabled = !entry.deletable;
      if (entry.reason) delBtn.title = entry.reason;
      delBtn.addEventListener("click", () => {
        void (async () => {
          const confirm = await showDialog({
            title: "Delete from /data?",
            body: `Permanently delete /data/${entry.path} (${formatBytes(entry.bytes)}, ${entry.fileCount} file(s))?`,
            buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Delete" })],
          });
          if (!confirm.button.accept) return;
          try {
            const res = await getBridge().deleteWorkspaceEntry(entry.path, entry.bytes, entry.mtimeMs);
            await this._app.commands.execute("filebrowser:refresh").catch(() => {});
            await this._refreshStorage(`Deleted /data/${res.path} (${formatBytes(res.freedBytes)}).`);
          } catch (err) {
            void showErrorMessage("Delete Failed", errorMessage(err));
            await this._refreshStorage();
          }
        })();
      });
      row.append(left, delBtn);
      this._workspaceUsageEl.append(row);
    }

    for (const mount of usage.mountedFolders) {
      const row = document.createElement("div");
      row.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
      row.textContent = `🔗 /data/${mount} (mounted host folder — never deleted here)`;
      this._workspaceUsageEl.append(row);
    }
  }

  private _renderSavedArchives(): void {
    this._savedArchivesEl.replaceChildren();
    if (!this._savedArchives.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "color:var(--jp-ui-font-color2);";
      empty.textContent = "No locally saved .simg images.";
      this._savedArchivesEl.append(empty);
      return;
    }
    const canDelete = getBridge().canDeleteArchives();
    for (const entry of this._savedArchives) {
      const row = document.createElement("div");
      row.style.cssText =
        "display:flex;align-items:center;justify-content:space-between;gap:6px;padding:3px 4px;border:1px solid var(--jp-border-color2);border-radius:4px;";

      const info = document.createElement("div");
      info.style.cssText = "min-width:0;overflow-wrap:anywhere;";
      const name = document.createElement("code");
      name.textContent = entry.build;
      const meta = document.createElement("span");
      meta.style.cssText = "display:block;font-size:10px;color:var(--jp-ui-font-color2);";
      const activeProg = this._activeArchiveSaves.get(entry.build);
      if (activeProg && (activeProg.state === "starting" || activeProg.state === "downloading" || activeProg.state === "verifying")) {
        const pct = activeProg.total > 0 ? ` (${Math.min(100, Math.round((activeProg.done / activeProg.total) * 100))}%)` : "";
        meta.textContent =
          activeProg.state === "verifying"
            ? "verifying…"
            : activeProg.total > 0
              ? `saving ${formatBytes(activeProg.done)} / ${formatBytes(activeProg.total)}${pct}`
              : "starting…";
      } else if (entry.corrupt) {
        meta.textContent = `corrupt (${formatBytes(entry.bytesOnDisk)})${entry.error ? ` · ${entry.error}` : ""}`;
      } else if (entry.complete) {
        meta.textContent = `saved locally · ${formatBytes(entry.bytesOnDisk)}`;
      } else if (entry.phase === "unverified") {
        meta.textContent = `downloaded · verification pending (${formatBytes(entry.bytesOnDisk)})`;
      } else {
        meta.textContent = `partial · ${formatBytes(entry.bytesOnDisk)}${entry.expectedBytes > 0 ? ` / ${formatBytes(entry.expectedBytes)}` : ""}`;
      }
      info.append(name, meta);

      const btns = document.createElement("div");
      btns.style.cssText = "display:flex;gap:4px;flex-shrink:0;";
      const isSaving = this._activeArchiveSaves.has(entry.build);
      if (!entry.complete && !entry.corrupt) {
        const resumeBtn = document.createElement("button");
        resumeBtn.type = "button";
        resumeBtn.style.cssText = BTN_CSS;
        const verifying = activeProg?.state === "verifying";
        resumeBtn.disabled = verifying;
        resumeBtn.textContent = verifying ? "Verifying…" : isSaving ? "Cancel" : entry.phase === "unverified" ? "Verify" : "Resume";
        resumeBtn.addEventListener("click", () => {
          if (this._activeArchiveSaves.has(entry.build)) {
            getBridge().cancelArchiveSave(entry.build);
          } else {
            void this._saveArchiveBuild(entry.build);
          }
        });
        btns.append(resumeBtn);
      }

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.style.cssText = BTN_CSS;
      delBtn.textContent = "Delete";
      delBtn.disabled = !canDelete || isSaving;
      if (!canDelete) delBtn.title = "Deletion requires Web Locks support.";
      delBtn.addEventListener("click", () => void this._removeArchiveBuild(entry.build));
      btns.append(delBtn);

      row.append(info, btns);
      this._savedArchivesEl.append(row);
    }
  }

  private async _saveArchiveBuild(build: string): Promise<void> {
    if (this._activeArchiveSaves.has(build)) {
      getBridge().cancelArchiveSave(build);
      return;
    }
    this._activeArchiveSaves.set(build, { build, done: 0, total: 0, state: "starting" });
    this._renderList();
    this._renderSavedArchives();
    try {
      const res = await getBridge().saveArchive(build, (ev) => {
        this._activeArchiveSaves.set(build, ev);
        this._renderList();
        this._renderSavedArchives();
      });
      this._activeArchiveSaves.delete(build);
      await this._refreshStorage(`Saved ${res.build} locally (${formatBytes(res.size)}). Used on next prepare.`);
    } catch (err) {
      this._activeArchiveSaves.delete(build);
      const msg = errorMessage(err);
      if (/abort|cancel/i.test(msg)) {
        const saved = await getBridge().listSavedArchives().catch(() => []);
        const entry = saved.find((s) => s.build === build);
        const note =
          entry?.phase === "unverified"
            ? `Cancelled verifying ${build}. Download is complete — verification resumes without re-downloading.`
            : entry?.phase === "partial-resumable"
              ? `Cancelled saving ${build}. Partial download can be resumed.`
              : `Cancelled saving ${build}.`;
        await this._refreshStorage(note);
      } else {
        void showErrorMessage("Save Archive Error", msg);
        await this._refreshStorage();
      }
    } finally {
      this._renderList();
      this._renderSavedArchives();
    }
  }

  private async _removeArchiveBuild(build: string): Promise<void> {
    const res = await showDialog({
      title: `Delete saved image ${build}?`,
      body: "This removes the locally saved .simg container image from browser OPFS. Your /data files are unaffected.",
      buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Delete Image" })],
    });
    if (!res.button.accept) return;
    try {
      const removed = await getBridge().removeArchive(build);
      if (!removed.ok) {
        void showErrorMessage("Cannot Delete Saved Image", removed.error);
      }
      await this._refreshStorage(removed.ok ? `Deleted saved image ${build}.` : removed.error);
      this._renderList();
    } catch (err) {
      void showErrorMessage("Delete Archive Error", errorMessage(err));
    }
  }

  private async _refreshStorage(note?: string): Promise<void> {
    try {
      const [info, saved, usage] = await Promise.all([
        getBridge().storageInfo(),
        getBridge().listSavedArchives().catch(() => [] as BridgeSavedArchive[]),
        getBridge().workspaceUsage().catch(() => undefined),
      ]);
      this._savedArchives = saved;
      this._renderStorage(info, note);
      if (usage) this._renderWorkspaceUsage(usage);
      this._renderSavedArchives();
    } catch (err) {
      this._storageStatsEl.textContent = errorMessage(err);
    }
  }

  private async _togglePersist(): Promise<void> {
    this._persistCb.disabled = true;
    try {
      const info = await getBridge().setPersistData(this._persistCb.checked);
      this._renderStorage(info);
    } catch (err) {
      void showErrorMessage("Persistence Error", errorMessage(err));
      await this._refreshStorage();
    } finally {
      this._persistCb.disabled = false;
    }
  }

  private async _changeBudget(): Promise<void> {
    const preset = this._budgetSelect.value as BridgeCacheBudgetPreset;
    this._budgetSelect.disabled = true;
    try {
      const res = await getBridge().setCvmfsBudget(preset);
      this._renderStorage(res.summary, res.pruneNote);
    } catch (err) {
      void showErrorMessage("CVMFS Budget Error", errorMessage(err));
      await this._refreshStorage();
    } finally {
      this._budgetSelect.disabled = false;
    }
  }

  private async _changeSource(): Promise<void> {
    const mode = this._sourceSelect.value as BridgeContainerSourceMode;
    this._sourceSelect.disabled = true;
    try {
      const info = await getBridge().setContainerSource(mode);
      this._renderStorage(
        info,
        mode === "auto"
          ? "Container source: stream .simg → CVMFS (applies to newly prepared builds)."
          : "Container source: signed CVMFS (applies to newly prepared builds).",
      );
    } catch (err) {
      void showErrorMessage("Container Source Error", errorMessage(err));
      await this._refreshStorage();
    } finally {
      this._sourceSelect.disabled = false;
    }
  }

  private async _clearArchiveRanges(): Promise<void> {
    try {
      const info = await getBridge().clearArchiveRanges();
      this._renderStorage(info, "Cleared cached .simg archive ranges.");
    } catch (err) {
      void showErrorMessage("Clear Archive Ranges Failed", errorMessage(err));
    }
  }

  private async _clearMlCache(): Promise<void> {
    try {
      const info = await getBridge().clearMlCache();
      this._renderStorage(info, "Cleared cached lmLite / Transformers.js models. Restart any running Pyodide kernel to free in-memory models.");
    } catch (err) {
      void showErrorMessage("Clear ML Cache Failed", errorMessage(err));
    }
  }

  private async _clearPyodideCache(): Promise<void> {
    try {
      const info = await getBridge().clearPyodideCache();
      this._renderStorage(info, "Cleared cached Pyodide runtime files. Next Python (Pyodide) start will re-download from CDN.");
    } catch (err) {
      void showErrorMessage("Clear Pyodide Cache Failed", errorMessage(err));
    }
  }

  private async _pruneCvmfs(): Promise<void> {
    try {
      const res = await getBridge().pruneCvmfsCache();
      const note = res.evictedCount > 0
        ? `Pruned ${res.evictedCount} object(s) (${formatBytes(res.evictedBytes)}).`
        : "CVMFS cache is already within budget.";
      this._renderStorage(res.summary, note);
    } catch (err) {
      void showErrorMessage("Prune CVMFS Cache Failed", errorMessage(err));
    }
  }

  private async _clearCvmfs(): Promise<void> {
    const confirm = await showDialog({
      title: "Clear CVMFS Disk Cache?",
      body: "Cached Neurodesk container objects will be deleted and re-downloaded on next use. Your /data files are unaffected.",
      buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Clear Cache" })],
    });
    if (!confirm.button.accept) return;
    try {
      const info = await getBridge().clearCvmfsCache();
      this._renderStorage(info);
    } catch (err) {
      void showErrorMessage("Clear CVMFS Cache Failed", errorMessage(err));
    }
  }

  private async _clearOpfs(): Promise<void> {
    const confirm = await showDialog({
      title: "Clear Persisted OPFS Data?",
      body: "Delete all persisted /data files from browser OPFS storage? Currently open in-memory files stay until reload.",
      buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Clear OPFS" })],
    });
    if (!confirm.button.accept) return;
    try {
      const info = await getBridge().clearOpfsData();
      this._renderStorage(info);
    } catch (err) {
      void showErrorMessage("Clear OPFS Failed", errorMessage(err));
    }
  }

  private async _refreshPorts(): Promise<void> {
    try {
      const ports = await getBridge().listeningPorts();
      this._portsEl.replaceChildren();
      if (!ports.length) {
        this._portsEl.textContent = "No listening servers detected.";
        return;
      }
      for (const port of ports) {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
        const label = document.createElement("span");
        label.style.fontFamily = "var(--jp-code-font-family)";
        label.textContent = `localhost:${port}`;
        const btns = document.createElement("div");
        btns.style.cssText = "display:flex;gap:4px;";
        const tabBtn = document.createElement("button");
        tabBtn.type = "button";
        tabBtn.textContent = "Tab";
        tabBtn.title = `Open localhost:${port} inside JupyterLab`;
        tabBtn.style.cssText = BTN_CSS;
        tabBtn.addEventListener("click", () => void this._app.commands.execute(CMD_OPEN_GUEST_PORT, { port }));

        const winBtn = document.createElement("button");
        winBtn.type = "button";
        winBtn.textContent = "Window";
        winBtn.title = `Open localhost:${port} in a new browser tab`;
        winBtn.style.cssText = BTN_CSS;
        winBtn.addEventListener("click", () => void this._app.commands.execute(CMD_OPEN_GUEST_PORT, { port, external: true }));

        btns.append(tabBtn, winBtn);
        row.append(label, btns);
        this._portsEl.append(row);
      }
    } catch {}
  }

  private async _loadCatalog(): Promise<void> {
    if (this._loading) return;
    this._loading = true;
    this._loadBtn.disabled = true;
    this._statusEl.textContent = "Booting CVMFS and loading Neurodesk tool catalog…";
    try {
      const tools = await getBridge().catalog();
      this._tools = tools;
      const cats = new Set<string>();
      for (const t of tools) {
        for (const c of t.categories) cats.add(c);
      }
      this._catSelect.replaceChildren();
      const allOpt = document.createElement("option");
      allOpt.value = "";
      allOpt.textContent = "All categories";
      this._catSelect.append(allOpt);
      for (const c of [...cats].sort((a, b) => a.localeCompare(b))) {
        const opt = document.createElement("option");
        opt.value = c;
        opt.textContent = c;
        this._catSelect.append(opt);
      }
      this._statusEl.textContent = `${tools.length} arm64 Neurodesk tools available · ${getBridge().runtimeStatus()}`;
      this._loadBtn.textContent = "Refresh Catalog";
      this._renderList();
    } catch (err) {
      this._statusEl.textContent = `Could not load catalog: ${errorMessage(err)}`;
    } finally {
      this._loading = false;
      this._loadBtn.disabled = false;
    }
  }

  private _renderList(): void {
    this._listEl.replaceChildren();
    if (!this._tools.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "color:var(--jp-ui-font-color2);padding:8px 2px;";
      empty.textContent = 'Click "Load Catalog" above to browse Neurodesk containers and modules from CVMFS.';
      this._listEl.append(empty);
      return;
    }
    const q = this._filterInput.value.trim().toLowerCase();
    const cat = this._catSelect.value;
    const filtered = this._tools.filter((t) => {
      if (cat && !t.categories.includes(cat)) return false;
      if (!q) return true;
      return t.tool.toLowerCase().includes(q)
        || (t.description ?? "").toLowerCase().includes(q)
        || t.categories.some((c) => c.toLowerCase().includes(q));
    });

    if (!filtered.length) {
      const none = document.createElement("div");
      none.style.cssText = "color:var(--jp-ui-font-color2);padding:8px 2px;";
      none.textContent = "No matching tools.";
      this._listEl.append(none);
      return;
    }

    for (const item of filtered.slice(0, 120)) {
      const card = document.createElement("div");
      card.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:6px;padding:8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";

      const head = document.createElement("div");
      head.style.cssText = "display:flex;justify-content:space-between;align-items:baseline;gap:6px;";
      const nameEl = document.createElement("strong");
      nameEl.textContent = item.tool;
      const verEl = document.createElement("span");
      verEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
      verEl.textContent = item.latestVersion;
      head.append(nameEl, verEl);
      card.append(head);

      if (item.description) {
        const desc = document.createElement("div");
        desc.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.35;";
        desc.textContent = item.description.length > 140 ? `${item.description.slice(0, 137)}…` : item.description;
        card.append(desc);
      }

      const btnRow = document.createElement("div");
      btnRow.style.cssText = "display:flex;gap:6px;margin-top:4px;";

      const nbBtn = document.createElement("button");
      nbBtn.type = "button";
      nbBtn.textContent = "Notebook";
      nbBtn.title = `Select ${item.tool} (${item.latestVersion}) and open a new Neurodesk Container notebook`;
      nbBtn.style.cssText =
        "padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
      nbBtn.addEventListener("click", async () => {
        try {
          getBridge().selectContainer(item.latestBuild);
          await this._app.commands.execute("notebook:create-new", {
            cwd: "",
            kernelName: "neurodesk-python",
          });
        } catch (err) {
          void showErrorMessage("Could not create notebook", errorMessage(err));
        }
      });

      const termBtn = document.createElement("button");
      termBtn.type = "button";
      termBtn.textContent = `ml ${item.tool}`;
      termBtn.title = `Open Modules shell terminal and load ${item.tool}`;
      termBtn.style.cssText =
        "padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
      termBtn.addEventListener("click", async () => {
        try {
          const widget = await this._app.commands.execute("terminal:create-new", {});
          const session = (widget as { content?: { session?: { send?: (msg: { type: string; content: string[] }) => void } } } | null)?.content?.session;
          session?.send?.({ type: "stdin", content: [`ml ${item.tool}/${item.latestVersion}\n`] });
        } catch (err) {
          void showErrorMessage("Could not open terminal", errorMessage(err));
        }
      });

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      const existingSaved = this._savedArchives.find((s) => s.build === item.latestBuild);
      const savingProg = this._activeArchiveSaves.get(item.latestBuild);
      if (savingProg && (savingProg.state === "starting" || savingProg.state === "downloading" || savingProg.state === "verifying")) {
        const pct = savingProg.total > 0 ? ` ${Math.min(100, Math.round((savingProg.done / savingProg.total) * 100))}%` : "";
        saveBtn.textContent = `Cancel (${savingProg.state === "verifying" ? "verifying" : pct || "…"})`;
      } else if (existingSaved?.complete) {
        saveBtn.textContent = "Saved locally";
        saveBtn.disabled = true;
      } else {
        saveBtn.textContent = existingSaved && !existingSaved.corrupt ? "Resume save" : "Save locally";
      }
      saveBtn.title = `Save ${item.latestBuild}.simg locally in browser OPFS (used automatically on next container prepare)`;
      saveBtn.style.cssText =
        "padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
      saveBtn.addEventListener("click", () => void this._saveArchiveBuild(item.latestBuild));

      btnRow.append(nbBtn, termBtn, saveBtn);
      let displayOk = false;
      try {
        displayOk = getBridge().displayAvailable();
      } catch {}
      if (displayOk) {
        const guiBtn = document.createElement("button");
        guiBtn.type = "button";
        guiBtn.textContent = "GUI ▸";
        guiBtn.title = `Launch a graphical desktop app from ${item.tool} (${item.latestVersion}) on the X11 Display overlay`;
        guiBtn.style.cssText =
          "padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
        guiBtn.addEventListener("click", () => {
          void this._app.commands.execute(CMD_OPEN_IN_GUI_APP, { build: item.latestBuild });
        });
        btnRow.append(guiBtn);
      }
      card.append(btnRow);
      this._listEl.append(card);
    }
  }
}

export const neurodeskToolsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:tools-sidebar",
  description: "Adds a Neurodesk Tools & Modules explorer sidebar to JupyterLab.",
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const panel = new NeurodeskToolsPanel(app);
    app.shell.add(panel, "left", { rank: 350 });
  },
};
