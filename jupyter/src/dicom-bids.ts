import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { MainAreaWidget, showErrorMessage } from "@jupyterlab/apputils";
import { IFileBrowserFactory } from "@jupyterlab/filebrowser";
import { Widget } from "@lumino/widgets";
import {
  errorMessage,
  getBridge,
  type BridgeBidsDatatype,
  type BridgeDicomBidsImportConfig,
  type BridgeDicomBidsPlan,
  type BridgeDicomBidsSeriesOverride,
  type BridgeScannedDicomSeries,
} from "./bridge";
import { CMD_OPEN_QC_GALLERY } from "./qc-gallery";

export const CMD_OPEN_DICOM_BIDS = "neurodesk:open-dicom-bids";

const SUFFIXES_BY_DATATYPE: Record<BridgeBidsDatatype, readonly string[]> = {
  anat: ["T1w", "T2w", "FLAIR", "PDw", "T2starw", "inplaneT1", "inplaneT2", "UNIT1"],
  func: ["bold", "sbref", "cbv"],
  dwi: ["dwi", "sbref"],
  fmap: ["epi", "phasediff", "magnitude1", "magnitude2", "fieldmap"],
};

const BTN_CSS =
  "padding:4px 9px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:12px;";
const PRIMARY_CSS =
  "padding:5px 11px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:12px;font-weight:600;";
const INPUT_CSS =
  "padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

class DicomBidsImporterWidget extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _sourceSelect: HTMLSelectElement;
  private readonly _scanBtn: HTMLButtonElement;
  private readonly _convertWsBtn: HTMLButtonElement;
  private readonly _convertLocalBtn: HTMLButtonElement;
  private readonly _datasetInput: HTMLInputElement;
  private readonly _datasetNameInput: HTMLInputElement;
  private readonly _subjectInput: HTMLInputElement;
  private readonly _sessionInput: HTMLInputElement;
  private readonly _statusEl: HTMLDivElement;
  private readonly _seriesBody: HTMLDivElement;
  private readonly _issuesEl: HTMLDivElement;
  private readonly _previewEl: HTMLPreElement;
  private readonly _commitBtn: HTMLButtonElement;
  private readonly _handoffRow: HTMLDivElement;

  private _scanned: BridgeScannedDicomSeries[] = [];
  private _scanTruncated = false;
  private _overrides = new Map<string, BridgeDicomBidsSeriesOverride>();
  private _lastPlan: BridgeDicomBidsPlan | undefined;
  private _planSeq = 0;

  constructor(app: JupyterFrontEnd, initialSourceDir?: string) {
    super();
    this._app = app;
    this.id = "neurodesk-dicom-bids-importer";
    this.addClass("nd-dicom-bids-importer");
    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow:auto;padding:14px 16px;gap:12px;box-sizing:border-box;font-family:var(--jp-ui-font-family);font-size:12px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

    const header = document.createElement("div");
    header.style.cssText = "display:flex;flex-direction:column;gap:4px;";
    const title = document.createElement("h2");
    title.style.cssText = "margin:0;font-size:16px;";
    title.textContent = "Guided DICOM → BIDS Importer";
    const sub = document.createElement("div");
    sub.style.cssText = "color:var(--jp-ui-font-color2);font-size:12px;";
    sub.textContent =
      "Convert DICOMs via WebAssembly dcm2niix (-ba y anonymization) or scan an existing NIfTI+JSON folder, map BIDS entities, and commit atomically into /data.";
    header.append(title, sub);

    // Step 1: Source Selection / Conversion
    const step1 = document.createElement("div");
    step1.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:10px 12px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:8px;";
    const step1Head = document.createElement("strong");
    step1Head.textContent = "1. Source Folder (DICOM or Converted NIfTI+JSON)";
    const srcRow = document.createElement("div");
    srcRow.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;align-items:center;";

    this._sourceSelect = document.createElement("select");
    this._sourceSelect.setAttribute("aria-label", "Source folder in /data");
    this._sourceSelect.setAttribute("data-testid", "nd-dicom-bids-source");
    this._sourceSelect.style.cssText = `${INPUT_CSS}flex:1;min-width:180px;`;

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.textContent = "↻";
    refreshBtn.title = "Refresh /data folders";
    refreshBtn.style.cssText = BTN_CSS;
    refreshBtn.addEventListener("click", () => void this.refreshFolders());

    this._scanBtn = document.createElement("button");
    this._scanBtn.type = "button";
    this._scanBtn.textContent = "Scan NIfTI Folder";
    this._scanBtn.setAttribute("data-testid", "nd-dicom-bids-scan");
    this._scanBtn.style.cssText = PRIMARY_CSS;
    this._scanBtn.addEventListener("click", () => void this.scanSelectedSource());

    this._convertWsBtn = document.createElement("button");
    this._convertWsBtn.type = "button";
    this._convertWsBtn.textContent = "Convert /data DICOMs";
    this._convertWsBtn.style.cssText = BTN_CSS;
    this._convertWsBtn.addEventListener("click", () => void this._convertWorkspaceDicoms());

    this._convertLocalBtn = document.createElement("button");
    this._convertLocalBtn.type = "button";
    this._convertLocalBtn.textContent = "Pick Local DICOM Folder…";
    this._convertLocalBtn.style.cssText = BTN_CSS;
    this._convertLocalBtn.addEventListener("click", () => void this._convertLocalDicoms());

    srcRow.append(this._sourceSelect, refreshBtn, this._scanBtn, this._convertWsBtn, this._convertLocalBtn);
    step1.append(step1Head, srcRow);

    // Step 2: Dataset & Subject Metadata
    const step2 = document.createElement("div");
    step2.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:10px 12px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:8px;";
    const step2Head = document.createElement("strong");
    step2Head.textContent = "2. BIDS Target Dataset & Subject";
    const metaGrid = document.createElement("div");
    metaGrid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;";

    const mkField = (label: string, input: HTMLInputElement) => {
      const wrap = document.createElement("label");
      wrap.style.cssText = "display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--jp-ui-font-color2);";
      wrap.append(document.createTextNode(label), input);
      return wrap;
    };

    this._datasetInput = document.createElement("input");
    this._datasetInput.type = "text";
    this._datasetInput.value = "bids-dataset";
    this._datasetInput.placeholder = "bids-study";
    this._datasetInput.setAttribute("data-testid", "nd-dicom-bids-dataset");
    this._datasetInput.style.cssText = INPUT_CSS;

    this._datasetNameInput = document.createElement("input");
    this._datasetNameInput.type = "text";
    this._datasetNameInput.value = "Neurodesk BIDS Study";
    this._datasetNameInput.placeholder = "Study Name";
    this._datasetNameInput.style.cssText = INPUT_CSS;

    this._subjectInput = document.createElement("input");
    this._subjectInput.type = "text";
    this._subjectInput.value = "01";
    this._subjectInput.placeholder = "01 (or sub-01)";
    this._subjectInput.setAttribute("data-testid", "nd-dicom-bids-subject");
    this._subjectInput.style.cssText = INPUT_CSS;

    this._sessionInput = document.createElement("input");
    this._sessionInput.type = "text";
    this._sessionInput.value = "";
    this._sessionInput.placeholder = "Optional (e.g. 01)";
    this._sessionInput.setAttribute("data-testid", "nd-dicom-bids-session");
    this._sessionInput.style.cssText = INPUT_CSS;

    for (const inp of [this._datasetInput, this._datasetNameInput, this._subjectInput, this._sessionInput]) {
      inp.addEventListener("input", () => void this._replan());
    }

    metaGrid.append(
      mkField("Destination /data folder", this._datasetInput),
      mkField("Dataset Name (new datasets)", this._datasetNameInput),
      mkField("Subject ID (sub-<label>)", this._subjectInput),
      mkField("Session ID (optional ses-<label>)", this._sessionInput),
    );
    step2.append(step2Head, metaGrid);

    this._statusEl = document.createElement("div");
    this._statusEl.style.cssText = "font-size:12px;color:var(--jp-ui-font-color2);";
    this._statusEl.textContent = "Select a folder and click Scan NIfTI Folder (or convert DICOMs) to plan BIDS layout.";

    // Step 3: Series Table
    const step3 = document.createElement("div");
    step3.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:10px 12px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:8px;";
    const step3Head = document.createElement("strong");
    step3Head.textContent = "3. Series Entity Mapping (PHI descriptions stay preview-only)";
    this._seriesBody = document.createElement("div");
    this._seriesBody.style.cssText = "display:flex;flex-direction:column;gap:6px;";
    step3.append(step3Head, this._seriesBody);

    // Step 4: Validation, Target Preview & Atomic Commit
    const step4 = document.createElement("div");
    step4.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:10px 12px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:8px;";
    const step4Head = document.createElement("strong");
    step4Head.textContent = "4. Validation & Target BIDS Tree Preview";

    this._issuesEl = document.createElement("div");
    this._issuesEl.style.cssText = "display:flex;flex-direction:column;gap:4px;";

    this._previewEl = document.createElement("pre");
    this._previewEl.style.cssText =
      "margin:0;padding:8px;border:1px solid var(--jp-border-color2);border-radius:4px;background:var(--jp-layout-color1);font-family:var(--jp-code-font-family);font-size:11px;max-height:200px;overflow:auto;";
    this._previewEl.textContent = "(no planned files yet)";

    const commitRow = document.createElement("div");
    commitRow.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:8px;";
    this._commitBtn = document.createElement("button");
    this._commitBtn.type = "button";
    this._commitBtn.textContent = "Commit to BIDS Dataset";
    this._commitBtn.setAttribute("data-testid", "nd-dicom-bids-commit");
    this._commitBtn.style.cssText = PRIMARY_CSS;
    this._commitBtn.disabled = true;
    this._commitBtn.addEventListener("click", () => void this._commit());

    this._handoffRow = document.createElement("div");
    this._handoffRow.style.cssText = "display:none;flex-wrap:wrap;gap:6px;";

    commitRow.append(this._commitBtn, this._handoffRow);
    step4.append(step4Head, this._issuesEl, this._previewEl, commitRow);

    this.node.append(header, step1, step2, this._statusEl, step3, step4);
    void this.refreshFolders(initialSourceDir);
  }

  public async refreshFolders(selectPath?: string): Promise<void> {
    const prev = selectPath ?? this._sourceSelect.value;
    try {
      const entries = await getBridge().list("");
      const dirs = entries
        .filter((e) => e.dir && e.name !== ".git" && e.name !== ".neurodesk-niivue")
        .sort((a, b) => a.name.localeCompare(b.name));
      this._sourceSelect.replaceChildren();
      if (dirs.length === 0) {
        this._sourceSelect.append(new Option("(no folders in /data yet)", ""));
      } else {
        for (const d of dirs) {
          this._sourceSelect.append(new Option(`/data/${d.path}`, d.path));
        }
        if (prev && dirs.some((d) => d.path === prev)) {
          this._sourceSelect.value = prev;
        }
      }
      if (selectPath && dirs.some((d) => d.path === selectPath)) {
        await this.scanSelectedSource();
      }
    } catch (err) {
      this._statusEl.textContent = `Could not list /data folders: ${errorMessage(err)}`;
    }
  }

  private async _convertLocalDicoms(): Promise<void> {
    this._convertLocalBtn.disabled = true;
    this._statusEl.textContent = "Converting selected local DICOM folder via WASM dcm2niix (-ba y)…";
    try {
      const res = await getBridge().pickAndConvertDicoms(true);
      if (!res) {
        this._statusEl.textContent = "DICOM selection cancelled.";
        return;
      }
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this.refreshFolders(res.outputDir);
      if (res.partialWarning) {
        this._statusEl.textContent = res.partialWarning;
      }
    } catch (err) {
      this._statusEl.textContent = `DICOM conversion failed: ${errorMessage(err)}`;
      void showErrorMessage("DICOM Conversion Failed", errorMessage(err));
    } finally {
      this._convertLocalBtn.disabled = false;
    }
  }

  private async _convertWorkspaceDicoms(): Promise<void> {
    const src = this._sourceSelect.value;
    if (!src) return;
    this._convertWsBtn.disabled = true;
    this._statusEl.textContent = `Converting /data/${src} via WASM dcm2niix (-ba y)…`;
    try {
      const res = await getBridge().convertDicomInWorkspace(src);
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this.refreshFolders(res.outputDir);
      if (res.partialWarning) {
        this._statusEl.textContent = res.partialWarning;
      }
    } catch (err) {
      this._statusEl.textContent = `DICOM conversion failed: ${errorMessage(err)}`;
      void showErrorMessage("DICOM Conversion Failed", errorMessage(err));
    } finally {
      this._convertWsBtn.disabled = false;
    }
  }

  public async scanSelectedSource(): Promise<void> {
    const src = this._sourceSelect.value;
    if (!src) {
      this._statusEl.textContent = "Select a folder in /data first.";
      return;
    }
    this._scanBtn.disabled = true;
    this._handoffRow.style.display = "none";
    this._statusEl.textContent = `Scanning /data/${src} for NIfTI volumes & JSON sidecars…`;
    try {
      const scanRes = await getBridge().scanDicomBidsSource(src);
      const scanned = scanRes.series;
      this._scanned = scanned;
      this._scanTruncated = scanRes.truncated;
      this._overrides.clear();
      for (const s of scanned) {
        this._overrides.set(s.id, {
          id: s.id,
          include: !s.derivedOrScout,
          datatype: s.suggestedDatatype,
          suffix: s.suggestedSuffix,
          task: s.suggestedTask,
          dir: s.suggestedDir,
          echo: s.suggestedEcho,
          part: s.suggestedPart,
        });
      }
      this._renderSeriesList();
      await this._replan();
      this._statusEl.textContent = scanRes.truncated
        ? `Scan truncated after ${scanRes.scannedFileCount} files in /data/${src}. Split into a smaller folder before committing.`
        : scanned.length
          ? `Scanned ${scanned.length} NIfTI series in /data/${src}. Review entity mappings and click Commit to BIDS Dataset.`
          : `No .nii/.nii.gz files found in /data/${src}. Click "Convert /data DICOMs" if this folder contains raw DICOM files.`;
    } catch (err) {
      this._scanned = [];
      this._scanTruncated = false;
      this._seriesBody.replaceChildren();
      this._statusEl.textContent = `Scan failed: ${errorMessage(err)}`;
    } finally {
      this._scanBtn.disabled = false;
    }
  }

  private _renderSeriesList(): void {
    this._seriesBody.replaceChildren();
    if (!this._scanned.length) {
      const empty = document.createElement("div");
      empty.style.color = "var(--jp-ui-font-color2)";
      empty.textContent = "No NIfTI series loaded yet.";
      this._seriesBody.append(empty);
      return;
    }

    for (const s of this._scanned) {
      const ov = this._overrides.get(s.id)!;
      const card = document.createElement("div");
      card.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:5px;padding:7px 9px;background:var(--jp-layout-color1);display:flex;flex-direction:column;gap:6px;";

      const top = document.createElement("div");
      top.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;";

      const incLabel = document.createElement("label");
      incLabel.style.cssText = "display:flex;align-items:center;gap:6px;font-weight:600;cursor:pointer;";
      const incCb = document.createElement("input");
      incCb.type = "checkbox";
      incCb.checked = ov.include;
      incCb.addEventListener("change", () => {
        ov.include = incCb.checked;
        void this._replan();
      });
      incLabel.append(incCb, document.createTextNode(s.previewLabel));

      const meta = document.createElement("span");
      meta.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
      const badges = [
        formatBytes(s.sizeBytes),
        s.jsonPath ? "JSON" : "no JSON",
        s.bvalPath && s.bvecPath ? "bval+bvec" : "",
        s.derivedOrScout ? "derived/scout (excluded by default)" : "",
      ].filter(Boolean);
      meta.textContent = badges.join(" · ");
      top.append(incLabel, meta);

      const controls = document.createElement("div");
      controls.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;align-items:center;";

      const dtSel = document.createElement("select");
      dtSel.style.cssText = `${INPUT_CSS}font-size:11px;`;
      dtSel.setAttribute("aria-label", `Datatype for ${s.previewLabel}`);
      for (const dt of ["anat", "func", "dwi", "fmap"] as const) {
        dtSel.append(new Option(dt, dt));
      }
      dtSel.value = ov.datatype;

      const sufSel = document.createElement("select");
      sufSel.style.cssText = `${INPUT_CSS}font-size:11px;`;
      sufSel.setAttribute("aria-label", `Suffix for ${s.previewLabel}`);
      const populateSuffixes = (dt: BridgeBidsDatatype, chosen?: string) => {
        sufSel.replaceChildren();
        const opts = SUFFIXES_BY_DATATYPE[dt];
        for (const opt of opts) sufSel.append(new Option(opt, opt));
        sufSel.value = chosen && opts.includes(chosen) ? chosen : opts[0];
        ov.suffix = sufSel.value;
      };
      populateSuffixes(ov.datatype, ov.suffix);

      dtSel.addEventListener("change", () => {
        ov.datatype = dtSel.value as BridgeBidsDatatype;
        populateSuffixes(ov.datatype);
        void this._replan();
      });
      sufSel.addEventListener("change", () => {
        ov.suffix = sufSel.value;
        void this._replan();
      });

      const mkMini = (placeholder: string, val: string | undefined, onInput: (v: string) => void) => {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.placeholder = placeholder;
        inp.value = val ?? "";
        inp.style.cssText = `${INPUT_CSS}width:74px;font-size:11px;`;
        inp.addEventListener("input", () => {
          onInput(inp.value.trim());
          void this._replan();
        });
        return inp;
      };

      const taskInp = mkMini("task", ov.task, (v) => { ov.task = v || undefined; });
      const dirInp = mkMini("dir (AP/PA)", ov.dir, (v) => { ov.dir = v || undefined; });
      const acqInp = mkMini("acq", ov.acq, (v) => { ov.acq = v || undefined; });
      const runInp = mkMini("run (auto)", ov.run, (v) => { ov.run = v || undefined; });
      const echoInp = mkMini("echo", ov.echo, (v) => { ov.echo = v || undefined; });

      controls.append(dtSel, sufSel, taskInp, dirInp, acqInp, runInp, echoInp);
      card.append(top, controls);
      this._seriesBody.append(card);
    }
  }

  private _currentConfig(): BridgeDicomBidsImportConfig {
    return {
      sourceDir: this._sourceSelect.value,
      datasetDir: this._datasetInput.value.trim(),
      datasetName: this._datasetNameInput.value.trim(),
      subject: this._subjectInput.value.trim(),
      session: this._sessionInput.value.trim() || undefined,
      series: this._scanned.map((s) => this._overrides.get(s.id)!),
    };
  }

  private async _replan(): Promise<void> {
    const seq = ++this._planSeq;
    if (!this._scanned.length) {
      this._lastPlan = undefined;
      this._commitBtn.disabled = true;
      this._issuesEl.replaceChildren();
      this._previewEl.textContent = "(scan a folder to preview target BIDS layout)";
      return;
    }
    try {
      const plan = await getBridge().planDicomBidsImport(this._scanned, this._currentConfig(), {
        truncated: this._scanTruncated,
      });
      if (seq !== this._planSeq) return;
      this._lastPlan = plan;
      this._renderPlan(plan);
    } catch (err) {
      if (seq !== this._planSeq) return;
      this._lastPlan = undefined;
      this._commitBtn.disabled = true;
      this._issuesEl.replaceChildren();
      const errDiv = document.createElement("div");
      errDiv.style.color = "var(--jp-error-color1, #d32f2f)";
      errDiv.textContent = errorMessage(err);
      this._issuesEl.append(errDiv);
    }
  }

  private _renderPlan(plan: BridgeDicomBidsPlan): void {
    this._issuesEl.replaceChildren();
    for (const issue of [...plan.errors, ...plan.warnings]) {
      const row = document.createElement("div");
      row.style.cssText =
        issue.severity === "error"
          ? "color:var(--jp-error-color1, #d32f2f);font-size:11px;"
          : "color:var(--jp-warn-color1, #ed6c02);font-size:11px;";
      row.textContent = `${issue.severity === "error" ? "✗" : "⚠"} ${issue.message}`;
      this._issuesEl.append(row);
    }

    const lines = [
      `${plan.datasetDir}/dataset_description.json (create if missing)`,
      `${plan.datasetDir}/participants.tsv (merge ${plan.subjectId || "sub-?"})`,
      ...plan.plannedFiles.map((f) => `${f.targetPath}${f.injectTaskName ? `  [+TaskName="${f.injectTaskName}"]` : ""}`),
    ];
    this._previewEl.textContent = lines.join("\n");
    this._commitBtn.disabled = !plan.valid;
  }

  private async _commit(): Promise<void> {
    if (!this._lastPlan?.valid) return;
    this._commitBtn.disabled = true;
    this._statusEl.textContent = "Committing BIDS dataset atomically…";
    try {
      const result = await getBridge().commitDicomBidsImport(this._currentConfig());
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      this._statusEl.textContent =
        `Committed ${result.writtenFiles.length} file(s) for ${result.subjectId} into /data/${result.datasetDir}.`;

      this._handoffRow.replaceChildren();
      this._handoffRow.style.display = "flex";

      const inspectBtn = document.createElement("button");
      inspectBtn.type = "button";
      inspectBtn.textContent = "Inspect BIDS";
      inspectBtn.style.cssText = BTN_CSS;
      inspectBtn.addEventListener("click", () => {
        void (async () => {
          try {
            const report = await getBridge().inspectLocalBids(result.datasetDir);
            const errs = report.findings.filter((f) => f.severity === "error").length;
            const warns = report.findings.filter((f) => f.severity === "warning").length;
            this._statusEl.textContent =
              `Local BIDS check on /data/${result.datasetDir}: ${report.imagingCount} imaging file(s), ${errs} error(s), ${warns} warning(s).`;
          } catch (err) {
            this._statusEl.textContent = `Local BIDS inspection failed: ${errorMessage(err)}`;
          }
        })();
      });

      const qcBtn = document.createElement("button");
      qcBtn.type = "button";
      qcBtn.textContent = "Open in QC Gallery";
      qcBtn.style.cssText = BTN_CSS;
      qcBtn.addEventListener("click", () => {
        void this._app.commands.execute(CMD_OPEN_QC_GALLERY, { root: result.datasetDir });
      });

      this._handoffRow.append(inspectBtn, qcBtn);
      await this._replan();
    } catch (err) {
      this._statusEl.textContent = `BIDS commit failed: ${errorMessage(err)}`;
      void showErrorMessage("BIDS Commit Failed", errorMessage(err));
      this._commitBtn.disabled = false;
    }
  }
}

export const neurodeskDicomBidsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:dicom-bids",
  description: "Adds the Guided DICOM → BIDS Importer widget and File Browser action.",
  autoStart: true,
  optional: [IFileBrowserFactory],
  activate: (app: JupyterFrontEnd, browserFactory: IFileBrowserFactory | null) => {
    let widget: MainAreaWidget<DicomBidsImporterWidget> | undefined;

    app.commands.addCommand(CMD_OPEN_DICOM_BIDS, {
      label: "Guided DICOM → BIDS Importer",
      execute: async (args) => {
        const sourceDir = typeof args?.sourceDir === "string" ? args.sourceDir : undefined;
        if (!widget || widget.isDisposed) {
          const content = new DicomBidsImporterWidget(app, sourceDir);
          widget = new MainAreaWidget({ content });
          widget.id = "neurodesk-dicom-bids-main";
          widget.title.label = "DICOM → BIDS";
          widget.title.closable = true;
          app.shell.add(widget, "main");
        } else if (sourceDir) {
          await widget.content.refreshFolders(sourceDir);
        }
        app.shell.activateById(widget.id);
      },
    });

    if (browserFactory) {
      app.commands.addCommand("neurodesk:import-folder-to-bids", {
        label: "Import Folder into BIDS…",
        isVisible: () => {
          const tracker = browserFactory.tracker;
          const item = tracker.currentWidget?.selectedItems().next();
          return Boolean(item && !item.done && item.value.type === "directory");
        },
        execute: async () => {
          const item = browserFactory.tracker.currentWidget?.selectedItems().next();
          const path = item && !item.done ? item.value.path : undefined;
          await app.commands.execute(CMD_OPEN_DICOM_BIDS, { sourceDir: path });
        },
      });
      app.contextMenu.addItem({
        command: "neurodesk:import-folder-to-bids",
        selector: ".jp-DirListing-item[data-isdir='true']",
        rank: 65,
      });
    }
  },
};
