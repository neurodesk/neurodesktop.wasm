import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { LabIcon } from "@jupyterlab/ui-components";
import { Widget } from "@lumino/widgets";
import {
  errorMessage,
  getBridge,
  type BridgeBidsInspection,
  type BridgeOpenNeuroDataset,
  type BridgeOpenNeuroListing,
} from "./bridge";
import { CMD_OPEN_QC_GALLERY } from "./qc-gallery";

const BIDS_ICON = new LabIcon({
  name: "neurodesk:bids-icon",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>`,
});

const BTN_CSS =
  "padding:3px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
const INPUT_CSS =
  "padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

class NeurodeskBidsPanel extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _tabRemoteBtn: HTMLButtonElement;
  private readonly _tabLocalBtn: HTMLButtonElement;
  private readonly _remoteControls: HTMLDivElement;
  private readonly _localControls: HTMLDivElement;
  private readonly _searchInput: HTMLInputElement;
  private readonly _searchBtn: HTMLButtonElement;
  private readonly _localFolderSelect: HTMLSelectElement;
  private readonly _inspectBtn: HTMLButtonElement;
  private readonly _statusEl: HTMLDivElement;
  private readonly _resultsEl: HTMLDivElement;
  private readonly _filesWrap: HTMLDivElement;
  private readonly _localResultsEl: HTMLDivElement;
  private readonly _datasetHeader: HTMLElement;
  private readonly _subSelect: HTMLSelectElement;
  private readonly _modSelect: HTMLSelectElement;
  private readonly _fileFilter: HTMLInputElement;
  private readonly _fileListEl: HTMLDivElement;
  private _listing: BridgeOpenNeuroListing | undefined;
  private _mode: "remote" | "local" = "remote";
  private _loadedInitial = false;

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

    const headRow = document.createElement("div");
    headRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
    const title = document.createElement("strong");
    title.style.fontSize = "13px";
    title.textContent = "OpenNeuro & BIDS";

    const modeTabs = document.createElement("div");
    modeTabs.style.cssText = "display:flex;gap:4px;";
    this._tabRemoteBtn = document.createElement("button");
    this._tabRemoteBtn.type = "button";
    this._tabRemoteBtn.textContent = "OpenNeuro";
    this._tabRemoteBtn.addEventListener("click", () => this._setMode("remote"));

    this._tabLocalBtn = document.createElement("button");
    this._tabLocalBtn.type = "button";
    this._tabLocalBtn.textContent = "Local BIDS";
    this._tabLocalBtn.title = "Inspect BIDS metadata and sidecar inheritance in /data";
    this._tabLocalBtn.addEventListener("click", () => this._setMode("local"));
    modeTabs.append(this._tabRemoteBtn, this._tabLocalBtn);
    headRow.append(title, modeTabs);
    top.append(headRow);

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
    this._searchBtn.style.cssText =
      "padding:4px 8px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
    this._searchBtn.addEventListener("click", () => void this._search());

    this._remoteControls.append(this._searchInput, this._searchBtn);
    top.append(this._remoteControls);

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
    this._inspectBtn.style.cssText =
      "padding:4px 8px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
    this._inspectBtn.addEventListener("click", () => void this._inspectLocal());
    this._localControls.append(this._localFolderSelect, refreshFoldersBtn, this._inspectBtn);
    top.append(this._localControls);

    this._statusEl = document.createElement("div");
    this._statusEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    this._statusEl.textContent = "Browse public BIDS datasets and stream individual files directly to /data.";
    top.append(this._statusEl);

    const body = document.createElement("div");
    body.style.cssText = "flex:1 1 auto;overflow-y:auto;padding:8px 10px;display:flex;flex-direction:column;gap:8px;";

    this._resultsEl = document.createElement("div");
    this._resultsEl.style.cssText = "display:flex;flex-direction:column;gap:6px;";

    this._filesWrap = document.createElement("div");
    this._filesWrap.style.cssText = "display:none;flex-direction:column;gap:6px;";

    this._localResultsEl = document.createElement("div");
    this._localResultsEl.style.cssText = "display:none;flex-direction:column;gap:6px;";

    const backRow = document.createElement("div");
    backRow.style.cssText = "display:flex;align-items:center;gap:6px;";
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.textContent = "← Datasets";
    backBtn.style.cssText = BTN_CSS;
    backBtn.addEventListener("click", () => {
      this._listing = undefined;
      this._filesWrap.style.display = "none";
      this._resultsEl.style.display = "flex";
    });
    this._datasetHeader = document.createElement("strong");
    this._datasetHeader.style.cssText = "font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    backRow.append(backBtn, this._datasetHeader);

    const filters = document.createElement("div");
    filters.style.cssText = "display:flex;gap:4px;";
    this._subSelect = document.createElement("select");
    this._subSelect.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    this._subSelect.addEventListener("change", () => this._renderFiles());
    this._modSelect = document.createElement("select");
    this._modSelect.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
    this._modSelect.addEventListener("change", () => this._renderFiles());
    filters.append(this._subSelect, this._modSelect);

    this._fileFilter = document.createElement("input");
    this._fileFilter.type = "search";
    this._fileFilter.placeholder = "Filter paths (T1w, .nii.gz, participants…)";
    this._fileFilter.style.cssText = `${INPUT_CSS}width:100%;box-sizing:border-box;font-size:11px;`;
    this._fileFilter.addEventListener("input", () => this._renderFiles());

    this._fileListEl = document.createElement("div");
    this._fileListEl.style.cssText = "display:flex;flex-direction:column;gap:4px;";

    this._filesWrap.append(backRow, filters, this._fileFilter, this._fileListEl);
    body.append(this._resultsEl, this._filesWrap, this._localResultsEl);

    this.node.append(top, body);
    this._syncModeUi();
  }

  private _syncModeUi(): void {
    const activeCss =
      "padding:3px 7px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
    this._tabRemoteBtn.style.cssText = this._mode === "remote" ? activeCss : BTN_CSS;
    this._tabLocalBtn.style.cssText = this._mode === "local" ? activeCss : BTN_CSS;
    this._remoteControls.style.display = this._mode === "remote" ? "flex" : "none";
    this._localControls.style.display = this._mode === "local" ? "flex" : "none";
    this._localResultsEl.style.display = this._mode === "local" ? "flex" : "none";
    if (this._mode === "local") {
      this._resultsEl.style.display = "none";
      this._filesWrap.style.display = "none";
    } else if (this._listing) {
      this._resultsEl.style.display = "none";
      this._filesWrap.style.display = "flex";
    } else {
      this._resultsEl.style.display = "flex";
      this._filesWrap.style.display = "none";
    }
  }

  private _setMode(mode: "remote" | "local"): void {
    this._mode = mode;
    this._syncModeUi();
    if (mode === "local") {
      this._statusEl.textContent = "Inspect a local /data folder for BIDS sidecar inheritance and metadata issues.";
      void this._refreshLocalFolders();
    } else {
      this._statusEl.textContent = "Browse public BIDS datasets and stream individual files directly to /data.";
    }
  }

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

  private async _inspectLocal(): Promise<void> {
    const folder = this._localFolderSelect.value;
    this._inspectBtn.disabled = true;
    this._statusEl.textContent = `Inspecting /data${folder ? `/${folder}` : ""}…`;
    try {
      const report = await getBridge().inspectLocalBids(folder);
      this._renderLocalReport(report);
      const errors = report.findings.filter((f) => f.severity === "error").length;
      const warnings = report.findings.filter((f) => f.severity === "warning").length;
      this._statusEl.textContent = `Inspected ${report.fileCount} file(s): ${errors} error(s), ${warnings} warning(s).`;
    } catch (err) {
      this._statusEl.textContent = `Inspection failed: ${errorMessage(err)}`;
      this._localResultsEl.replaceChildren();
    } finally {
      this._inspectBtn.disabled = false;
    }
  }

  private _renderLocalReport(report: BridgeBidsInspection): void {
    this._localResultsEl.replaceChildren();

    const summary = document.createElement("div");
    summary.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";
    const heading = document.createElement("strong");
    heading.textContent = report.datasetName
      ? `${report.datasetName}${report.bidsVersion ? ` (BIDS ${report.bidsVersion})` : ""}`
      : `/data${report.root ? `/${report.root}` : ""}`;
    const counts = document.createElement("div");
    counts.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    counts.textContent = `${report.imagingCount} imaging file(s) · ${report.subjects.length} subject(s) · ${report.modalities.join(", ") || "no modality dirs"}`;

    const actionRow = document.createElement("div");
    actionRow.style.cssText = "display:flex;gap:6px;margin-top:4px;";
    const qcBtn = document.createElement("button");
    qcBtn.type = "button";
    qcBtn.textContent = "Open in QC Gallery";
    qcBtn.style.cssText = BTN_CSS;
    qcBtn.addEventListener("click", () => {
      void this._app.commands.execute(CMD_OPEN_QC_GALLERY, { root: report.root });
    });
    actionRow.append(qcBtn);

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

    if (!report.findings.length) {
      const clean = document.createElement("div");
      clean.style.cssText = "padding:6px 8px;border:1px solid var(--jp-border-color2);border-radius:4px;color:var(--jp-success-color1, #2e7d32);font-size:11px;";
      clean.textContent = "No BIDS metadata issues found in this local folder.";
      this._localResultsEl.append(clean);
      return;
    }

    const order: Record<string, number> = { error: 0, warning: 1, info: 2 };
    const sorted = [...report.findings].sort((a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3));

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

      const pathEl = document.createElement("div");
      pathEl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
      pathEl.textContent = item.path;

      const msgEl = document.createElement("div");
      msgEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.35;";
      msgEl.textContent = item.message;

      row.append(topLine, pathEl, msgEl);
      this._localResultsEl.append(row);
    }
  }

  protected override onAfterShow(): void {
    if (!this._loadedInitial) {
      this._loadedInitial = true;
      void this._search();
    }
  }

  private async _search(): Promise<void> {
    this._searchBtn.disabled = true;
    this._listing = undefined;
    this._filesWrap.style.display = "none";
    this._resultsEl.style.display = "flex";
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
      openBtn.addEventListener("click", () => void this._openDataset(ds.id));

      card.append(topRow, nameEl, openBtn);
      this._resultsEl.append(card);
    }
  }

  private async _openDataset(id: string): Promise<void> {
    this._statusEl.textContent = `Listing OpenNeuro S3 files for ${id}…`;
    try {
      const listing = await getBridge().listOpenNeuroDataset(id);
      this._listing = listing;
      this._datasetHeader.textContent = `${listing.id} (${listing.files.length}${listing.truncated ? "+" : ""} files)`;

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

      this._fileFilter.value = "";
      this._resultsEl.style.display = "none";
      this._filesWrap.style.display = "flex";
      this._statusEl.textContent = `Loaded ${listing.id} (${listing.subjects.length} subjects).`;
      this._renderFiles();
    } catch (err) {
      this._statusEl.textContent = `Could not list ${id}: ${errorMessage(err)}`;
    }
  }

  private _renderFiles(): void {
    this._fileListEl.replaceChildren();
    const listing = this._listing;
    if (!listing) return;
    const sub = this._subSelect.value;
    const mod = this._modSelect.value;
    const q = this._fileFilter.value.trim().toLowerCase();

    const filtered = listing.files.filter((f) => {
      if (sub && f.subject !== sub) return false;
      if (mod && f.modality !== mod) return false;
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

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.textContent = "Download";
      dlBtn.style.cssText = BTN_CSS;
      dlBtn.addEventListener("click", () => void this._download(listing.id, file.path, file.s3Key, file.size, false, dlBtn));
      btns.append(dlBtn);

      if (/\.nii(\.gz)?$/i.test(file.path)) {
        const viewBtn = document.createElement("button");
        viewBtn.type = "button";
        viewBtn.textContent = "View";
        viewBtn.title = "Download into /data and open in NiiVue";
        viewBtn.style.cssText =
          "padding:3px 7px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
        viewBtn.addEventListener("click", () => void this._download(listing.id, file.path, file.s3Key, file.size, true, viewBtn));
        btns.append(viewBtn);
      }

      footer.append(sizeEl, btns);
      row.append(pathEl, footer);
      this._fileListEl.append(row);
    }
  }

  private async _download(
    id: string,
    relPath: string,
    s3Key: string,
    size: number,
    openInNiivue: boolean,
    btn: HTMLButtonElement,
  ): Promise<void> {
    const bridge = getBridge();
    const dest = `${id}/${relPath}`;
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
        body: `${relPath} is ${formatBytes(size)}. Download it into /data?`,
        buttons: [Dialog.cancelButton(), Dialog.okButton({ label: "Download" })],
      });
      if (!confirm.button.accept) return;
    }

    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = "…";
    this._statusEl.textContent = `Downloading ${id}/${relPath}…`;
    try {
      const wsPath = await bridge.downloadOpenNeuroFile(id, relPath, s3Key);
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      this._statusEl.textContent = `Saved to /data/${wsPath}`;
      if (openInNiivue) {
        await this._app.commands.execute("docmanager:open", {
          path: wsPath,
          factory: "NiiVue",
        });
      }
    } catch (err) {
      this._statusEl.textContent = `Download failed: ${errorMessage(err)}`;
      void showErrorMessage("OpenNeuro Download Failed", errorMessage(err));
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }
}

export const neurodeskBidsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:bids-sidebar",
  description: "Adds an OpenNeuro & BIDS dataset explorer sidebar to JupyterLab.",
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const panel = new NeurodeskBidsPanel(app);
    app.shell.add(panel, "left", { rank: 370 });
  },
};
