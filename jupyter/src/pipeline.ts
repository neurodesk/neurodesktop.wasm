import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, ICommandPalette, InputDialog, MainAreaWidget, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { ILauncher } from "@jupyterlab/launcher";
import { Widget } from "@lumino/widgets";
import {
  errorMessage,
  getBridge,
  type BridgeResolvedOutput,
  type BridgeToolDescriptor,
  type BridgeToolInput,
  type BridgeToolValue,
} from "./bridge.ts";
import {
  encodePipelineFragment,
  MAX_PIPELINE_STEPS,
  parseAndValidatePipelineDraft,
  serializePipelineDraft,
} from "./pipeline-schema.ts";
import {
  compileBidsBatchPlan,
  discoverBidsBatchItems,
  type CompiledBatchPlan,
} from "./pipeline-batch.ts";
import type {
  ProvenanceBatchConfig,
  ProvenanceRunSnapshot,
} from "./provenance.ts";
import { CMD_OPEN_PIPELINE_BUILDER, CMD_OPEN_QC_GALLERY } from "./command-ids.ts";
import {
  compilePipelineSteps,
  PIPELINE_TEMPLATES as TEMPLATES,
  shellQuote,
  type CompiledStep,
  type PipelineStep,
} from "./pipeline-compile.ts";
import { buildPipelineNotebook, exportPipelineProvenance } from "./pipeline-export.ts";
import {
  computePipelineResumePlan,
  executeSinglePipeline,
  renderPipelineBatchPanel,
  type BatchItemStatus,
  type PipelineRunnerContext,
} from "./pipeline-runner.ts";
import { renderPipelineStepInput } from "./pipeline-step-ui.ts";

export { CMD_OPEN_PIPELINE_BUILDER };

const BTN_CSS =
  "padding:4px 9px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:12px;";
const PRIMARY_CSS =
  "padding:4px 11px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:12px;";
const FIELD_CSS =
  "width:100%;box-sizing:border-box;padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

export class PipelineBuilderWidget extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _descriptors: BridgeToolDescriptor[];
  private readonly _byId: Map<string, BridgeToolDescriptor>;
  private readonly _nameInput: HTMLInputElement;
  private readonly _importBannerEl: HTMLDivElement;
  private readonly _templateSelect: HTMLSelectElement;
  private readonly _addToolSelect: HTMLSelectElement;
  private readonly _stepsEl: HTMLDivElement;
  private readonly _batchSection: HTMLDivElement;
  private readonly _batchToggle: HTMLInputElement;
  private readonly _batchBody: HTMLDivElement;
  private readonly _batchRootSelect: HTMLSelectElement;
  private readonly _batchGlobInput: HTMLInputElement;
  private readonly _batchDerivInput: HTMLInputElement;
  private readonly _batchSkipExisting: HTMLInputElement;
  private readonly _batchSummaryEl: HTMLDivElement;
  private readonly _batchTableEl: HTMLDivElement;
  private readonly _batchQcBtn: HTMLButtonElement;
  private readonly _previewEl: HTMLPreElement;
  private readonly _logEl: HTMLPreElement;
  private readonly _runBtn: HTMLButtonElement;
  private readonly _resumeBtn: HTMLButtonElement;
  private readonly _cancelBtn: HTMLButtonElement;
  private readonly _exportBtn: HTMLButtonElement;
  private readonly _includeQcCheckbox: HTMLInputElement;
  private _lastRunProvenance?: ProvenanceRunSnapshot;

  private _steps: PipelineStep[] = [];
  private _stepCounter = 10;
  private _workspaceItems: { path: string; dir: boolean; size?: number; mounted?: boolean }[] = [];
  private _batchMode = false;
  private _batchStatusByItem = new Map<string, BatchItemStatus>();
  private _lastBatchDerivRoot = "";
  private _running = false;
  private _cancelCurrent: (() => void) | undefined;
  private _abortRequested = false;

  constructor(app: JupyterFrontEnd, initialDraft?: { rawJson: string; sourceLabel: string }) {
    super();
    this._app = app;
    this._descriptors = getBridge().toolDescriptors();
    this._byId = new Map(this._descriptors.map((d) => [d.id ?? d.name, d]));

    this.addClass("nd-pipeline-builder");
    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow-y:auto;padding:14px 18px;box-sizing:border-box;gap:12px;font-family:var(--jp-ui-font-family);font-size:12px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

    const header = document.createElement("div");
    header.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;";
    const title = document.createElement("h2");
    title.style.cssText = "margin:0;font-size:16px;";
    title.textContent = "Neurodesk Visual Pipeline Builder";

    const nameRow = document.createElement("label");
    nameRow.style.cssText = "display:inline-flex;align-items:center;gap:6px;font-size:12px;";
    nameRow.textContent = "Pipeline name:";
    this._nameInput = document.createElement("input");
    this._nameInput.type = "text";
    this._nameInput.value = "neurodesk_pipeline";
    this._nameInput.style.cssText = `${FIELD_CSS}width:180px;`;
    nameRow.append(this._nameInput);
    header.append(title, nameRow);

    const toolbar = document.createElement("div");
    toolbar.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:6px;";

    this._templateSelect = document.createElement("select");
    this._templateSelect.setAttribute("aria-label", "Pipeline template");
    this._templateSelect.style.cssText = `${FIELD_CSS}width:auto;min-width:220px;`;
    for (const tpl of TEMPLATES) {
      const opt = document.createElement("option");
      opt.value = tpl.id;
      opt.textContent = tpl.label;
      this._templateSelect.append(opt);
    }

    const loadTplBtn = document.createElement("button");
    loadTplBtn.type = "button";
    loadTplBtn.textContent = "Load Template";
    loadTplBtn.style.cssText = BTN_CSS;
    loadTplBtn.addEventListener("click", () => this._loadTemplate(this._templateSelect.value));

    this._addToolSelect = document.createElement("select");
    this._addToolSelect.setAttribute("aria-label", "Add tool step");
    this._addToolSelect.style.cssText = `${FIELD_CSS}width:auto;min-width:160px;`;
    for (const d of this._descriptors) {
      const opt = document.createElement("option");
      opt.value = d.id ?? d.name;
      opt.textContent = d.name;
      this._addToolSelect.append(opt);
    }

    const addStepBtn = document.createElement("button");
    addStepBtn.type = "button";
    addStepBtn.textContent = "+ Add Step";
    addStepBtn.style.cssText = BTN_CSS;
    addStepBtn.addEventListener("click", () => this._addStep(this._addToolSelect.value));

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.textContent = "Refresh /data";
    refreshBtn.style.cssText = BTN_CSS;
    refreshBtn.addEventListener("click", () => void this._refreshWorkspaceFiles());

    const importJsonBtn = document.createElement("button");
    importJsonBtn.type = "button";
    importJsonBtn.textContent = "Import JSON…";
    importJsonBtn.title = "Import a validated .neurodesk-pipeline.json editable draft from /data";
    importJsonBtn.style.cssText = BTN_CSS;
    importJsonBtn.addEventListener("click", () => void this._importJsonPrompt());

    toolbar.append(this._templateSelect, loadTplBtn, this._addToolSelect, addStepBtn, refreshBtn, importJsonBtn);

    this._importBannerEl = document.createElement("div");
    this._importBannerEl.className = "nd-pipeline-import-banner";
    this._importBannerEl.hidden = true;
    this._importBannerEl.style.cssText =
      "max-width:780px;padding:8px 10px;border:1px solid #f5c46b;border-radius:5px;background:rgba(245,196,107,0.12);color:#f5c46b;font-size:12px;line-height:1.4;";

    this._stepsEl = document.createElement("div");
    this._stepsEl.style.cssText = "display:flex;flex-direction:column;gap:10px;max-width:780px;";

    // --- BIDS Batch Mode panel ---
    this._batchSection = document.createElement("div");
    this._batchSection.className = "nd-pipeline-batch";
    this._batchSection.style.cssText =
      "max-width:780px;border:1px solid var(--jp-border-color2);border-radius:6px;padding:10px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:8px;";

    const batchHead = document.createElement("div");
    batchHead.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;";
    const batchToggleLabel = document.createElement("label");
    batchToggleLabel.style.cssText = "display:inline-flex;align-items:center;gap:6px;font-weight:600;cursor:pointer;";
    this._batchToggle = document.createElement("input");
    this._batchToggle.type = "checkbox";
    this._batchToggle.setAttribute("aria-label", "Enable BIDS Batch Mode");
    this._batchToggle.addEventListener("change", () => {
      if (this._running) {
        this._batchToggle.checked = this._batchMode;
        return;
      }
      this._batchMode = this._batchToggle.checked;
      this._batchStatusByItem.clear();
      this._render();
    });
    batchToggleLabel.append(this._batchToggle, document.createTextNode("BIDS Batch Mode (multi-subject sequential runner)"));

    this._batchQcBtn = document.createElement("button");
    this._batchQcBtn.type = "button";
    this._batchQcBtn.textContent = "Open Outputs in QC Gallery";
    this._batchQcBtn.style.cssText = BTN_CSS;
    this._batchQcBtn.hidden = true;
    this._batchQcBtn.addEventListener("click", () => {
      const targetRoot = this._lastBatchDerivRoot || this._effectiveBatchDerivRoot();
      void this._app.commands.execute(CMD_OPEN_QC_GALLERY, { root: targetRoot });
    });
    batchHead.append(batchToggleLabel, this._batchQcBtn);

    this._batchBody = document.createElement("div");
    this._batchBody.style.cssText = "display:none;flex-direction:column;gap:8px;";

    const batchGrid = document.createElement("div");
    batchGrid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px;";

    const rootBox = document.createElement("label");
    rootBox.style.cssText = "display:flex;flex-direction:column;gap:3px;font-size:11px;font-weight:600;";
    rootBox.textContent = "BIDS Dataset Root (/data)";
    this._batchRootSelect = document.createElement("select");
    this._batchRootSelect.setAttribute("aria-label", "BIDS dataset root");
    this._batchRootSelect.style.cssText = FIELD_CSS;
    this._batchRootSelect.addEventListener("change", () => {
      this._batchStatusByItem.clear();
      this._render();
    });
    rootBox.append(this._batchRootSelect);

    const globBox = document.createElement("label");
    globBox.style.cssText = "display:flex;flex-direction:column;gap:3px;font-size:11px;font-weight:600;";
    globBox.textContent = "Input File Pattern (glob)";
    this._batchGlobInput = document.createElement("input");
    this._batchGlobInput.type = "text";
    this._batchGlobInput.value = "sub-*/anat/*_T1w.nii.gz";
    this._batchGlobInput.placeholder = "sub-*/anat/*_T1w.nii.gz";
    this._batchGlobInput.setAttribute("aria-label", "BIDS batch input glob");
    this._batchGlobInput.style.cssText = FIELD_CSS;
    this._batchGlobInput.addEventListener("input", () => {
      this._batchStatusByItem.clear();
      this._render();
    });
    globBox.append(this._batchGlobInput);

    const derivBox = document.createElement("label");
    derivBox.style.cssText = "display:flex;flex-direction:column;gap:3px;font-size:11px;font-weight:600;";
    derivBox.textContent = "Derivatives Output Dir (/data)";
    this._batchDerivInput = document.createElement("input");
    this._batchDerivInput.type = "text";
    this._batchDerivInput.value = "derivatives/neurodesk_pipeline";
    this._batchDerivInput.placeholder = "derivatives/my_pipeline";
    this._batchDerivInput.setAttribute("aria-label", "Derivatives output directory");
    this._batchDerivInput.style.cssText = FIELD_CSS;
    this._batchDerivInput.addEventListener("input", () => {
      this._batchStatusByItem.clear();
      this._render();
    });
    derivBox.append(this._batchDerivInput);

    batchGrid.append(rootBox, globBox, derivBox);

    const batchOptsRow = document.createElement("div");
    batchOptsRow.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;";
    const skipLabel = document.createElement("label");
    skipLabel.style.cssText = "display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;";
    this._batchSkipExisting = document.createElement("input");
    this._batchSkipExisting.type = "checkbox";
    this._batchSkipExisting.checked = true;
    this._batchSkipExisting.addEventListener("change", () => this._render());
    skipLabel.append(this._batchSkipExisting, document.createTextNode("Skip items whose non-empty outputs already exist"));

    const rescanBtn = document.createElement("button");
    rescanBtn.type = "button";
    rescanBtn.textContent = "Rescan Matches";
    rescanBtn.style.cssText = BTN_CSS;
    rescanBtn.addEventListener("click", () => void this._refreshWorkspaceFiles());
    batchOptsRow.append(skipLabel, rescanBtn);

    this._batchSummaryEl = document.createElement("div");
    this._batchSummaryEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";

    this._batchTableEl = document.createElement("div");
    this._batchTableEl.style.cssText =
      "max-height:180px;overflow-y:auto;border:1px solid var(--jp-border-color2);border-radius:4px;font-family:var(--jp-code-font-family);font-size:11px;";

    this._batchBody.append(batchGrid, batchOptsRow, this._batchSummaryEl, this._batchTableEl);
    this._batchSection.append(batchHead, this._batchBody);

    const previewWrap = document.createElement("div");
    previewWrap.style.cssText = "max-width:780px;";
    const previewHead = document.createElement("div");
    previewHead.style.cssText = "font-size:11px;font-weight:600;color:var(--jp-ui-font-color2);margin-bottom:4px;";
    previewHead.textContent = "Validated Pipeline Commands";
    this._previewEl = document.createElement("pre");
    this._previewEl.style.cssText =
      "margin:0;padding:8px 10px;border:1px solid var(--jp-border-color2);border-radius:4px;background:var(--jp-layout-color0);font-family:var(--jp-code-font-family);font-size:11px;overflow-x:auto;white-space:pre-wrap;";
    previewWrap.append(previewHead, this._previewEl);

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;max-width:780px;";

    this._runBtn = document.createElement("button");
    this._runBtn.type = "button";
    this._runBtn.textContent = "Run Pipeline";
    this._runBtn.style.cssText = PRIMARY_CSS;
    this._runBtn.addEventListener("click", () => void this._runPipeline());

    this._resumeBtn = document.createElement("button");
    this._resumeBtn.type = "button";
    this._resumeBtn.textContent = "Resume from Failed Step";
    this._resumeBtn.title = "Keep completed earlier steps (after verifying their /data outputs exist) and resume from the first failed or cancelled step";
    this._resumeBtn.setAttribute("data-testid", "nd-pipeline-resume-btn");
    this._resumeBtn.style.cssText = BTN_CSS;
    this._resumeBtn.hidden = true;
    this._resumeBtn.addEventListener("click", () => void this._resumePipeline());

    this._cancelBtn = document.createElement("button");
    this._cancelBtn.type = "button";
    this._cancelBtn.textContent = "Cancel";
    this._cancelBtn.style.cssText = BTN_CSS;
    this._cancelBtn.hidden = true;
    this._cancelBtn.addEventListener("click", () => {
      this._abortRequested = true;
      this._cancelCurrent?.();
    });

    this._exportBtn = document.createElement("button");
    this._exportBtn.type = "button";
    this._exportBtn.textContent = "Export Pinned .ipynb";
    this._exportBtn.style.cssText = BTN_CSS;
    this._exportBtn.addEventListener("click", () => void this._exportNotebook());

    const exportJsonBtn = document.createElement("button");
    exportJsonBtn.type = "button";
    exportJsonBtn.textContent = "Export .neurodesk-pipeline.json";
    exportJsonBtn.title = "Save this pipeline as an editable versioned JSON draft in /data";
    exportJsonBtn.style.cssText = BTN_CSS;
    exportJsonBtn.addEventListener("click", () => void this._exportJson());

    const exportProvenanceBtn = document.createElement("button");
    exportProvenanceBtn.type = "button";
    exportProvenanceBtn.textContent = "Export BIDS Provenance";
    exportProvenanceBtn.title = "Export a BIDS Derivatives provenance folder (dataset_description.json, manifest, pipeline) into /data/derivatives/";
    exportProvenanceBtn.style.cssText = BTN_CSS;
    exportProvenanceBtn.addEventListener("click", () => void this._exportProvenance());

    const shareLinkBtn = document.createElement("button");
    shareLinkBtn.type = "button";
    shareLinkBtn.textContent = "Copy Share Link";
    shareLinkBtn.title = "Generate a shareable jupyter.html#pipeline= link carrying this editable draft";
    shareLinkBtn.style.cssText = BTN_CSS;
    shareLinkBtn.addEventListener("click", () => void this._copyShareLink());

    const includeQcLabel = document.createElement("label");
    includeQcLabel.style.cssText =
      "display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--jp-ui-font-color2);cursor:pointer;";
    includeQcLabel.title =
      "Attach committed qc_ratings.tsv and regenerated CSP-hardened qc_report.html when found in the matching dataset/derivatives root";
    this._includeQcCheckbox = document.createElement("input");
    this._includeQcCheckbox.type = "checkbox";
    this._includeQcCheckbox.checked = true;
    this._includeQcCheckbox.setAttribute("data-testid", "nd-provenance-include-qc");
    includeQcLabel.append(this._includeQcCheckbox, document.createTextNode("Include committed QC"));

    actions.append(
      this._runBtn,
      this._resumeBtn,
      this._cancelBtn,
      this._exportBtn,
      exportJsonBtn,
      exportProvenanceBtn,
      shareLinkBtn,
      includeQcLabel,
    );

    this._logEl = document.createElement("pre");
    this._logEl.style.cssText =
      "margin:0;max-width:780px;min-height:90px;max-height:240px;overflow:auto;padding:8px 10px;border:1px solid var(--jp-border-color2);border-radius:4px;background:var(--jp-layout-color0);font-family:var(--jp-code-font-family);font-size:11px;white-space:pre-wrap;";
    this._logEl.textContent = "Ready. Configure inputs or load a template, then Run Pipeline or Export.";

    this.node.append(header, toolbar, this._importBannerEl, this._batchSection, this._stepsEl, previewWrap, actions, this._logEl);

    if (initialDraft) {
      try {
        this._importRawJson(initialDraft.rawJson, initialDraft.sourceLabel);
      } catch (err) {
        this._loadTemplate(TEMPLATES[0].id);
        this._importBannerEl.hidden = false;
        this._importBannerEl.textContent = `Could not import pipeline from ${initialDraft.sourceLabel}: ${errorMessage(err)}`;
      }
    } else {
      this._loadTemplate(TEMPLATES[0].id);
    }
    void this._refreshWorkspaceFiles();
  }

  private _importRawJson(rawJson: string, sourceLabel: string): void {
    const draft = parseAndValidatePipelineDraft(rawJson, this._byId);
    this._nameInput.value = draft.name;
    this._lastRunProvenance = undefined;
    this._steps = draft.steps.map((s) => ({
      stepId: s.stepId,
      descriptorId: s.descriptorId,
      values: { ...s.values },
      bindings: { ...s.bindings },
      status: "idle",
    }));
    this._importBannerEl.hidden = false;
    this._importBannerEl.textContent =
      `Imported editable pipeline draft "${draft.name}" (${draft.steps.length} step(s)) from ${sourceLabel}. Review the resolved commands and output paths below before clicking Run Pipeline.`;
    this._render();
    this._appendLog(`\nImported draft "${draft.name}" from ${sourceLabel} (not auto-run).\n`);
  }

  private async _importJsonPrompt(): Promise<void> {
    if (this._running) return;
    await this._refreshWorkspaceFiles();
    const jsonFiles = this._workspaceItems
      .filter((item) => !item.dir && /\.neurodesk-pipeline\.json$|\.json$/i.test(item.path))
      .map((item) => item.path);
    const reply = await InputDialog.getText({
      title: "Import .neurodesk-pipeline.json",
      label: jsonFiles.length
        ? `Path in /data (found: ${jsonFiles.slice(0, 4).join(", ")})`
        : "Path to .neurodesk-pipeline.json inside /data",
      text: jsonFiles[0] ?? "",
      placeholder: "my_pipeline.neurodesk-pipeline.json",
    });
    if (!reply.button.accept || !reply.value?.trim()) return;
    const rel = reply.value.trim().replace(/^\/+/, "");
    try {
      const bytes = await getBridge().read(rel);
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      this._importRawJson(raw, `/data/${rel}`);
    } catch (err) {
      void showErrorMessage("Import Pipeline JSON Failed", errorMessage(err));
    }
  }

  private async _exportJson(): Promise<void> {
    const rawName = (this._nameInput.value.trim() || "neurodesk_pipeline").replace(/[^A-Za-z0-9._-]+/g, "_");
    const baseName = rawName.endsWith(".neurodesk-pipeline.json")
      ? rawName
      : `${rawName.replace(/\.json$/i, "")}.neurodesk-pipeline.json`;
    try {
      const json = serializePipelineDraft(this._nameInput.value, this._steps);
      const bridge = getBridge();
      const filename = await bridge.unique("", baseName);
      await bridge.write(filename, new TextEncoder().encode(json + "\n"));
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      this._appendLog(`\nExported editable pipeline draft: /data/${filename}\n`);
    } catch (err) {
      void showErrorMessage("Export Pipeline JSON Failed", errorMessage(err));
    }
  }

  private async _copyShareLink(): Promise<void> {
    try {
      const json = serializePipelineDraft(this._nameInput.value, this._steps);
      const fragment = encodePipelineFragment(json);
      const url = getBridge().shareUrl({ pipelineFragment: fragment });
      try {
        await navigator.clipboard.writeText(url);
        this._appendLog(`\nCopied shareable pipeline link (${url.length} chars) to clipboard.\n`);
      } catch {
        await showDialog({
          title: "Shareable Pipeline Link",
          body: url,
          buttons: [Dialog.okButton()],
        });
      }
    } catch (err) {
      void showErrorMessage("Share Pipeline Link Failed", errorMessage(err));
    }
  }

  private _loadTemplate(templateId: string): void {
    const tpl = TEMPLATES.find((t) => t.id === templateId) ?? TEMPLATES[0];
    this._lastRunProvenance = undefined;
    this._steps = tpl.build();
    this._render();
  }

  private _addStep(descriptorId: string): void {
    if (this._steps.length >= MAX_PIPELINE_STEPS) {
      void showErrorMessage(
        "Pipeline Step Limit",
        `A pipeline can have at most ${MAX_PIPELINE_STEPS} steps.`,
      );
      return;
    }
    const desc = this._byId.get(descriptorId);
    if (!desc) return;
    this._lastRunProvenance = undefined;
    const values: Record<string, string | number | boolean | undefined> = {};
    for (const inp of desc.inputs) {
      if (inp["default-value"] !== undefined) values[inp.id] = inp["default-value"];
    }
    this._steps.push({
      stepId: `step-${++this._stepCounter}`,
      descriptorId: desc.id ?? desc.name,
      values,
      bindings: {},
      status: "idle",
    });
    this._render();
  }

  private async _refreshWorkspaceFiles(): Promise<void> {
    const bridge = getBridge();
    const items: { path: string; dir: boolean; size?: number; mounted?: boolean }[] = [];
    const walk = async (dir: string, depth: number) => {
      let entries;
      try {
        entries = await bridge.list(dir);
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        items.push({ path: e.path, dir: e.dir, size: e.size, mounted: e.mounted });
        if (e.dir && depth < 5) await walk(e.path, depth + 1);
      }
    };
    await walk("", 0);
    this._workspaceItems = items;
    this._syncBatchRootOptions();
    this._render();
  }

  private _syncBatchRootOptions(): void {
    const prev = this._batchRootSelect.value;
    const topDirs = this._workspaceItems
      .filter((it) => it.dir && !it.path.includes("/") && it.path !== "derivatives")
      .map((it) => it.path)
      .sort((a, b) => a.localeCompare(b));
    this._batchRootSelect.replaceChildren();
    this._batchRootSelect.append(new Option("/data (workspace root)", ""));
    for (const dir of topDirs) {
      this._batchRootSelect.append(new Option(`/data/${dir}`, dir));
    }
    if (prev === "" || topDirs.includes(prev)) {
      this._batchRootSelect.value = prev;
    } else if (topDirs.length) {
      this._batchRootSelect.value = topDirs[0];
    }
  }

  private _effectiveBatchDerivRoot(): string {
    const raw = this._batchDerivInput.value.trim();
    if (raw) return raw.replace(/^\/+|\/+$/g, "");
    const cleanName = (this._nameInput.value.trim() || "neurodesk_pipeline").replace(/[^A-Za-z0-9._-]+/g, "_");
    return `derivatives/${cleanName}`;
  }

  private _compileBatch(liveMountedRoots?: Set<string>): CompiledBatchPlan {
    const bridge = getBridge();
    const rootDir = this._batchRootSelect.value;
    const pattern = this._batchGlobInput.value.trim() || "sub-*/anat/*_T1w.nii.gz";
    const files = this._workspaceItems
      .filter((it) => !it.dir)
      .map((it) => ({ path: it.path, size: it.size }));
    const items = discoverBidsBatchItems(files, rootDir, pattern);
    const mountedRoots = liveMountedRoots ?? new Set(
      this._workspaceItems.filter((it) => it.mounted && !it.path.includes("/")).map((it) => it.path),
    );
    const existingFiles = new Set(files.map((f) => f.path));
    return compileBidsBatchPlan({
      steps: this._steps.map((s) => ({
        stepId: s.stepId,
        descriptorId: s.descriptorId,
        values: s.values,
        bindings: s.bindings,
      })),
      descriptorsById: this._byId,
      items,
      rootDir,
      pattern,
      derivativesRoot: this._effectiveBatchDerivRoot(),
      mountedRoots,
      existingFiles,
      buildToolArgv: (id, vals) => bridge.buildToolArgv(id, vals),
      resolveToolOutputs: (id, vals) => bridge.resolveToolOutputs(id, vals),
    });
  }

  private _renderBatchPanel(plan: CompiledBatchPlan | undefined): void {
    renderPipelineBatchPanel(
      {
        batchToggle: this._batchToggle,
        batchBody: this._batchBody,
        batchRootSelect: this._batchRootSelect,
        batchGlobInput: this._batchGlobInput,
        batchDerivInput: this._batchDerivInput,
        batchSkipExisting: this._batchSkipExisting,
        batchSummaryEl: this._batchSummaryEl,
        batchTableEl: this._batchTableEl,
        batchQcBtn: this._batchQcBtn,
        runBtn: this._runBtn,
      },
      {
        batchMode: this._batchMode,
        running: this._running,
        lastBatchDerivRoot: this._lastBatchDerivRoot,
        batchStatusByItem: this._batchStatusByItem,
      },
      plan,
    );
  }

  private _compile(): { compiled: CompiledStep[]; globalErrors: string[] } {
    return compilePipelineSteps(this._steps, this._byId, this._descriptors[0], getBridge());
  }

  private _render(): void {
    const { compiled, globalErrors } = this._compile();
    this._stepsEl.replaceChildren();

    const upstreamPool: { stepIdx: number; stepId: string; stepName: string; output: BridgeResolvedOutput }[] = [];

    for (let i = 0; i < compiled.length; i++) {
      const item = compiled[i];
      const { step, descriptor } = item;

      const card = document.createElement("div");
      card.dataset.stepId = step.stepId;
      card.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:6px;padding:10px 12px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:8px;";

      const head = document.createElement("div");
      head.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;";
      const title = document.createElement("div");
      title.style.cssText = "font-weight:600;font-size:13px;";
      const badge = step.status !== "idle" ? ` [${step.status}]` : "";
      title.textContent = `Step ${i + 1}: ${descriptor.name} (${descriptor["container-image"].image})${badge}`;

      const moveBtns = document.createElement("div");
      moveBtns.style.cssText = "display:flex;gap:4px;";
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.textContent = "Remove";
      removeBtn.style.cssText = BTN_CSS;
      removeBtn.disabled = this._running;
      removeBtn.addEventListener("click", () => {
        this._steps.splice(i, 1);
        for (let j = i; j < this._steps.length; j++) {
          this._steps[j].status = "idle";
          this._steps[j].lastProvenanceRecord = undefined;
        }
        this._lastRunProvenance = undefined;
        this._render();
      });
      moveBtns.append(removeBtn);
      head.append(title, moveBtns);
      card.append(head);

      const grid = document.createElement("div");
      grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:8px;";

      for (const inp of descriptor.inputs) {
        grid.append(this._renderStepInput(i, step, inp, upstreamPool));
      }
      card.append(grid);

      if (item.outputs.length) {
        const outEl = document.createElement("div");
        outEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
        outEl.textContent = `Declared outputs: ${item.outputs.map((o) => o.kind === "stdout" ? `${o.name} (stdout)` : o.path).join(", ")}`;
        card.append(outEl);
      }

      if (item.errors.length) {
        const errEl = document.createElement("div");
        errEl.style.cssText = "font-size:11px;color:#ff6b6b;";
        errEl.textContent = item.errors.join(" · ");
        card.append(errEl);
      }

      this._stepsEl.append(card);

      for (const out of item.outputs) {
        if (out.kind !== "stdout" && out.path) {
          upstreamPool.push({
            stepIdx: i,
            stepId: step.stepId,
            stepName: descriptor.name,
            output: out,
          });
        }
      }
    }

    const existingPaths = new Set(this._workspaceItems.map((item) => item.path.replace(/^\/+|\/+$/g, "")));
    const collisions: string[] = [];
    const previewLines: string[] = [];
    for (let i = 0; i < compiled.length; i++) {
      const c = compiled[i];
      if (c.argv.length) {
        previewLines.push(`# Step ${i + 1}: ${c.descriptor.name} (${c.descriptor["container-image"].image})`);
        previewLines.push(c.argv.map(shellQuote).join(" "));
      } else {
        previewLines.push(`# Step ${i + 1}: ${c.descriptor.name} — incomplete`);
      }
      for (const out of c.outputs) {
        if (out.kind === "stdout" || !out.path) continue;
        const cleanOut = out.path.replace(/^\/+|\/+$/g, "");
        if (existingPaths.has(cleanOut)) {
          collisions.push(`Step ${i + 1} will overwrite existing /data/${cleanOut}`);
        }
      }
    }
    if (this._batchMode) {
      const plan = this._compileBatch();
      this._renderBatchPanel(plan);
      const batchPreview: string[] = [
        `# BIDS Batch Plan: ${plan.items.length} matched file(s) → /data/${plan.derivativesRoot}`,
      ];
      for (const itemPlan of plan.items.slice(0, 6)) {
        batchPreview.push(`\n## ${itemPlan.item.relPath} (${itemPlan.item.subject}${itemPlan.item.session ? ` / ${itemPlan.item.session}` : ""})`);
        itemPlan.steps.forEach((s, idx) => {
          batchPreview.push(`  # Step ${idx + 1}: ${s.descriptorName}`);
          batchPreview.push(`  ${s.argv.length ? s.argv.map(shellQuote).join(" ") : "(invalid step)"}`);
        });
      }
      if (plan.items.length > 6) {
        batchPreview.push(`\n… and ${plan.items.length - 6} more matched file(s).`);
      }
      if (plan.warnings.length) {
        batchPreview.push("", ...plan.warnings.map((w) => `WARNING: ${w}`));
      }
      if (plan.errors.length) {
        batchPreview.push("", ...plan.errors.map((e) => `ERROR: ${e}`));
      }
      this._previewEl.textContent = batchPreview.join("\n");
    } else {
      this._renderBatchPanel(undefined);
      if (collisions.length) {
        previewLines.push("", ...collisions.map((msg) => `WARNING (existing file): ${msg}`));
      }
      if (globalErrors.length) {
        previewLines.push("", ...globalErrors.map((e) => `ERROR: ${e}`));
      }
      this._previewEl.textContent = previewLines.join("\n");
    }

    const resumePlan = !this._batchMode ? computePipelineResumePlan(compiled) : undefined;
    const showResume = Boolean(!this._running && resumePlan?.canResume);
    this._resumeBtn.hidden = !showResume;
    this._resumeBtn.disabled = this._running || !showResume;
    if (resumePlan?.canResume) {
      this._resumeBtn.textContent = `Resume from Step ${resumePlan.startIndex + 1}`;
    }
  }

  private _renderStepInput(
    stepIdx: number,
    step: PipelineStep,
    inp: BridgeToolInput,
    upstreamPool: { stepIdx: number; stepId: string; stepName: string; output: BridgeResolvedOutput }[],
  ): HTMLDivElement {
    return renderPipelineStepInput({
      step,
      inp,
      upstreamPool,
      workspaceItems: this._workspaceItems,
      disabled: this._running,
      btnCss: BTN_CSS,
      fieldCss: FIELD_CSS,
      onChange: () => {
        if (step.status === "done") {
          for (let j = stepIdx; j < this._steps.length; j++) {
            this._steps[j].status = "idle";
            this._steps[j].lastProvenanceRecord = undefined;
          }
          this._lastRunProvenance = undefined;
        }
        this._render();
      },
    });
  }

  private _appendLog(chunk: string): void {
    const next = (this._logEl.textContent ?? "") + chunk;
    this._logEl.textContent = next.length > 65536 ? next.slice(-65536) : next;
    this._logEl.scrollTop = this._logEl.scrollHeight;
  }

  private _runnerCtx(): PipelineRunnerContext {
    return {
      app: this._app,
      descriptors: this._descriptors,
      getSteps: () => this._steps,
      getName: () => this._nameInput.value,
      isBatchMode: () => this._batchMode,
      isRunning: () => this._running,
      setRunning: (v) => {
        this._running = v;
      },
      isAbortRequested: () => this._abortRequested,
      setAbortRequested: (v) => {
        this._abortRequested = v;
      },
      setCancelCurrent: (cancel) => {
        this._cancelCurrent = cancel;
      },
      setLastBatchDerivRoot: (root) => {
        this._lastBatchDerivRoot = root;
      },
      setLastRunProvenance: (snap) => {
        this._lastRunProvenance = snap;
      },
      getLastRunProvenance: () => this._lastRunProvenance,
      batchStatusByItem: this._batchStatusByItem,
      batchRootSelect: this._batchRootSelect,
      batchGlobInput: this._batchGlobInput,
      batchSkipExisting: this._batchSkipExisting,
      logEl: this._logEl,
      runBtn: this._runBtn,
      resumeBtn: this._resumeBtn,
      cancelBtn: this._cancelBtn,
      exportBtn: this._exportBtn,
      compileSingle: () => this._compile(),
      compileBatch: (liveMountedRoots) => this._compileBatch(liveMountedRoots),
      appendLog: (chunk) => this._appendLog(chunk),
      render: () => this._render(),
      refreshWorkspaceFiles: () => this._refreshWorkspaceFiles(),
    };
  }

  private async _runPipeline(): Promise<void> {
    await executeSinglePipeline(this._runnerCtx());
  }

  private async _resumePipeline(): Promise<void> {
    await executeSinglePipeline(this._runnerCtx(), { resumeFromFailed: true });
  }

  private _currentBatchConfig(): ProvenanceBatchConfig {
    return {
      root: this._batchRootSelect.value,
      glob: this._batchGlobInput.value.trim(),
      derivativesRoot: this._effectiveBatchDerivRoot(),
      skipExisting: this._batchSkipExisting.checked,
    };
  }

  private async _exportProvenance(): Promise<void> {
    if (this._running) return;
    try {
      const res = await exportPipelineProvenance({
        bridge: getBridge(),
        pipelineName: this._nameInput.value,
        steps: this._steps,
        descriptors: this._descriptors,
        byId: this._byId,
        batchMode: this._batchMode,
        batchConfig: this._batchMode ? this._currentBatchConfig() : undefined,
        lastRunProvenance: this._lastRunProvenance,
        includeQc: this._includeQcCheckbox.checked,
      });
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      this._appendLog(
        `\nExported BIDS Derivatives provenance bundle (${res.fileCount} files, ${res.pinned ? "pinned" : "unpinned draft"}${res.qcRoot !== undefined ? `, +QC from /data/${res.qcRoot || ""}` : ""}): /data/${res.dirPath}${res.qcNote}\n`,
      );
    } catch (err) {
      void showErrorMessage("Export BIDS Provenance Failed", errorMessage(err));
    }
  }

  private async _exportNotebook(): Promise<void> {
    const { compiled, globalErrors } = this._compile();
    const allErrors = [...globalErrors, ...compiled.flatMap((c, i) => c.errors.map((e) => `Step ${i + 1}: ${e}`))];
    if (allErrors.length) {
      void showErrorMessage("Cannot Export Pipeline Notebook", allErrors.join("\n"));
      return;
    }

    const bridge = getBridge();
    const { baseName, notebook } = buildPipelineNotebook({
      pipelineName: this._nameInput.value,
      compiled,
      knownBuild: (image) => bridge.knownBuild(image),
    });

    try {
      const filename = await bridge.unique("", baseName);
      await bridge.write(filename, new TextEncoder().encode(JSON.stringify(notebook, null, 2)));
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._app.commands.execute("docmanager:open", { path: filename });
      this._appendLog(`\nExported reproducible pinned notebook: /data/${filename}\n`);
    } catch (err) {
      void showErrorMessage("Export Notebook Failed", errorMessage(err));
    }
  }
}
