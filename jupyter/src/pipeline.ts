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
} from "./bridge";
import {
  encodePipelineFragment,
  MAX_PIPELINE_STEPS,
  parseAndValidatePipelineDraft,
  serializePipelineDraft,
} from "./pipeline-schema";
import {
  compileBidsBatchPlan,
  discoverBidsBatchItems,
  type BatchOutputTarget,
  type CompiledBatchPlan,
} from "./pipeline-batch";
import {
  exportBidsProvenanceToWorkspace,
  provenanceMatchesContext,
  type ProvenanceBatchConfig,
  type ProvenanceBatchOutcome,
  type ProvenanceRunSnapshot,
  type ProvenanceStepRecord,
} from "./provenance";
import { CMD_OPEN_PIPELINE_BUILDER, CMD_OPEN_QC_GALLERY } from "./command-ids";
import { hasUnsavedQcDrafts } from "./qc-drafts";
import { buildQcReportHtmlFromTsv, unescapeTsvField } from "./qc-report";

export { CMD_OPEN_PIPELINE_BUILDER };

const BTN_CSS =
  "padding:4px 9px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:12px;";
const PRIMARY_CSS =
  "padding:4px 11px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:12px;";
const FIELD_CSS =
  "width:100%;box-sizing:border-box;padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

interface StepBinding {
  fromStepId: string;
  outputId: string;
}

interface PipelineStep {
  stepId: string;
  descriptorId: string;
  values: Record<string, BridgeToolValue>;
  bindings: Record<string, StepBinding>;
  status: "idle" | "running" | "done" | "error" | "cancelled";
  lastBuild?: string;
  lastViaWasm?: boolean;
  lastSource?: string;
}

interface PipelineTemplate {
  id: string;
  label: string;
  description: string;
  build: () => PipelineStep[];
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\"'\"'")}'`;
}

function makeCellId(prefix: string, idx: number): string {
  return `${prefix}-${idx}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeTemplateStep(
  stepId: string,
  descriptorId: string,
  values: Record<string, string | number | boolean | undefined>,
  bindings: Record<string, StepBinding> = {},
): PipelineStep {
  return { stepId, descriptorId, values, bindings, status: "idle" };
}

const TEMPLATES: PipelineTemplate[] = [
  {
    id: "niimath-fslstats",
    label: "Smooth & Measure (niimath → fslstats)",
    description: "Smooth a NIfTI volume in WebAssembly, then compute intensity & volume summary stats in FSL.",
    build: () => [
      makeTemplateStep("step-1", "niimath", { operations: "-s 2", output: "pipe_smooth.nii.gz" }),
      makeTemplateStep(
        "step-2",
        "fsl-fslstats",
        { min_max: true, mean: true, std: true, volume: true },
        { input: { fromStepId: "step-1", outputId: "result" } },
      ),
    ],
  },
  {
    id: "bet-fast",
    label: "Structural Prep (FSL BET → FSL FAST)",
    description: "Extract brain with BET, then segment CSF/GM/WM tissues with FAST.",
    build: () => [
      makeTemplateStep("step-1", "fsl-bet", { output: "pipe_brain.nii.gz", fraction: 0.5, mask: true }),
      makeTemplateStep(
        "step-2",
        "fsl-fast",
        { out_prefix: "pipe_fast", image_type: 1, classes: 3, bias_corrected: true },
        { input: { fromStepId: "step-1", outputId: "brain" } },
      ),
    ],
  },
  {
    id: "n4-flirt",
    label: "Bias-Correct & Register (ANTs N4 → FSL FLIRT)",
    description: "Correct intensity non-uniformity with N4BiasFieldCorrection, then affine-register with FLIRT.",
    build: () => [
      makeTemplateStep("step-1", "ants-n4", { output: "pipe_n4.nii.gz", shrink: 4 }),
      makeTemplateStep(
        "step-2",
        "fsl-flirt",
        { output: "pipe_flirt.nii.gz", dof: 12, cost: "corratio", interp: "trilinear" },
        { input: { fromStepId: "step-1", outputId: "corrected" } },
      ),
    ],
  },
  {
    id: "reorient-synthstrip",
    label: "Reorient & Skull-Strip (fslreorient2std → SynthStrip)",
    description: "Reorient structural MRI to standard MNI orientation, then skull-strip with SynthStrip (arm64 CVMFS).",
    build: () => [
      makeTemplateStep("step-1", "fsl-fslreorient2std", { output: "pipe_reoriented.nii.gz" }),
      makeTemplateStep(
        "step-2",
        "synthstrip",
        { output: "pipe_synthstrip_brain.nii.gz", mask: "pipe_synthstrip_mask.nii.gz", border: 1, no_csf: false },
        { input: { fromStepId: "step-1", outputId: "reoriented" } },
      ),
    ],
  },
  {
    id: "aladin-stats",
    label: "NiftyReg Register & Stats (reg_aladin → fslstats)",
    description: "Register floating to reference with NiftyReg reg_aladin, then measure resampled stats.",
    build: () => [
      makeTemplateStep("step-1", "niftyreg-aladin", { output: "pipe_aladin.nii.gz", affine: "pipe_aladin.txt", rigid_only: false }),
      makeTemplateStep(
        "step-2",
        "fsl-fslstats",
        { min_max: true, mean: true, std: true, volume: true },
        { input: { fromStepId: "step-1", outputId: "resampled" } },
      ),
    ],
  },
  {
    id: "dwi-denoise-dtifit",
    label: "DWI Denoise & Tensor Fit (dwidenoise2 → fsl dtifit)",
    description: "MP-PCA denoise 4D DWI with dwidenoise2, then fit diffusion tensors (FA/MD/V1/L1) with FSL dtifit.",
    build: () => [
      makeTemplateStep("step-1", "dwidenoise2", { output: "pipe_dwi_denoised.nii.gz", extent: 5 }),
      makeTemplateStep(
        "step-2",
        "fsl-dtifit",
        { out_prefix: "pipe_dti", wls: false },
        { dwi: { fromStepId: "step-1", outputId: "denoised" } },
      ),
    ],
  },
  {
    id: "fmri-mcflirt-stats",
    label: "fMRI Motion Correction & Stats (fsl mcflirt → fslstats)",
    description: "Realign 4D BOLD fMRI with 6-DOF MCFLIRT (writing .par motion plots), then summarize intensity stats with fslstats.",
    build: () => [
      makeTemplateStep("step-1", "fsl-mcflirt", {
        out_base: "pipe_bold_mcf",
        cost: "normcorr",
        stages: 3,
        plots: true,
      }),
      makeTemplateStep(
        "step-2",
        "fsl-fslstats",
        { min_max: true, mean: true, std: true, volume: true },
        { input: { fromStepId: "step-1", outputId: "realigned" } },
      ),
    ],
  },
];

interface CompiledStep {
  step: PipelineStep;
  descriptor: BridgeToolDescriptor;
  effectiveValues: Record<string, BridgeToolValue>;
  argv: string[];
  outputs: BridgeResolvedOutput[];
  errors: string[];
}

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
  private readonly _cancelBtn: HTMLButtonElement;
  private readonly _exportBtn: HTMLButtonElement;
  private readonly _includeQcCheckbox: HTMLInputElement;
  private _lastRunProvenance?: ProvenanceRunSnapshot;

  private _steps: PipelineStep[] = [];
  private _stepCounter = 10;
  private _workspaceItems: { path: string; dir: boolean; size?: number; mounted?: boolean }[] = [];
  private _batchMode = false;
  private _batchStatusByItem = new Map<string, { state: "pending" | "running" | "skipped" | "done" | "failed" | "cancelled"; detail?: string }>();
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
    this._nameInput.addEventListener("input", () => {
      this._lastRunProvenance = undefined;
    });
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
    this._batchToggle.checked = this._batchMode;
    this._batchToggle.disabled = this._running;
    this._batchBody.style.display = this._batchMode ? "flex" : "none";
    this._batchRootSelect.disabled = this._running;
    this._batchGlobInput.disabled = this._running;
    this._batchDerivInput.disabled = this._running;
    this._batchSkipExisting.disabled = this._running;
    this._runBtn.textContent = this._batchMode ? "Run BIDS Batch" : "Run Pipeline";

    if (!this._batchMode || !plan) {
      this._batchQcBtn.hidden = !this._lastBatchDerivRoot;
      return;
    }

    const doneCount = [...this._batchStatusByItem.values()].filter((s) => s.state === "done" || s.state === "skipped").length;
    const failCount = [...this._batchStatusByItem.values()].filter((s) => s.state === "failed").length;
    this._batchQcBtn.hidden = !(this._lastBatchDerivRoot || doneCount > 0);

    const statusBits = [`${plan.items.length} matched file(s)`];
    if (doneCount) statusBits.push(`${doneCount} complete/skipped`);
    if (failCount) statusBits.push(`${failCount} failed`);
    if (plan.errors.length) statusBits.push(`${plan.errors.length} plan error(s)`);
    this._batchSummaryEl.textContent = statusBits.join(" · ");

    this._batchTableEl.replaceChildren();
    if (!plan.items.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "padding:6px 8px;color:var(--jp-ui-font-color2);";
      empty.textContent = `No files matched "${plan.pattern}" under /data${plan.rootDir ? `/${plan.rootDir}` : ""}.`;
      this._batchTableEl.append(empty);
      return;
    }

    for (const itemPlan of plan.items) {
      const st = this._batchStatusByItem.get(itemPlan.item.id) ?? { state: "pending" as const };
      const row = document.createElement("div");
      row.style.cssText =
        "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-bottom:1px solid var(--jp-border-color3, var(--jp-border-color2));";
      const left = document.createElement("span");
      left.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      left.title = `${itemPlan.item.path} → ${itemPlan.allOutputPaths.join(", ")}`;
      left.textContent = itemPlan.item.relPath;

      const right = document.createElement("span");
      const color =
        st.state === "done"
          ? "#2e7d32"
          : st.state === "skipped"
            ? "#5c6bc0"
            : st.state === "failed"
              ? "#c62828"
              : st.state === "running"
                ? "var(--jp-brand-color1)"
                : "var(--jp-ui-font-color2)";
      right.style.cssText = `flex-shrink:0;font-weight:600;color:${color};`;
      right.textContent = st.detail ? `${st.state} (${st.detail})` : st.state;
      row.append(left, right);
      this._batchTableEl.append(row);
    }
  }

  private _compile(): { compiled: CompiledStep[]; globalErrors: string[] } {
    const bridge = getBridge();
    const compiled: CompiledStep[] = [];
    const globalErrors: string[] = [];
    const upstreamOutputs = new Map<string, BridgeResolvedOutput[]>();
    const claimedOutputPaths = new Map<string, string>();

    for (let i = 0; i < this._steps.length; i++) {
      const step = this._steps[i];
      const descriptor = this._byId.get(step.descriptorId);
      const errors: string[] = [];
      if (!descriptor) {
        compiled.push({
          step,
          descriptor: this._descriptors[0],
          effectiveValues: {},
          argv: [],
          outputs: [],
          errors: [`Unknown descriptor "${step.descriptorId}"`],
        });
        continue;
      }

      const effectiveValues: Record<string, BridgeToolValue> = { ...step.values };
      for (const inp of descriptor.inputs) {
        if (inp.list) {
          const baseList = Array.isArray(step.values[inp.id])
            ? [...(step.values[inp.id] as readonly string[])]
            : [];
          // Resolve indexed list bindings `"<inp.id>[<idx>]"` in exact slot order.
          let maxSlot = baseList.length - 1;
          for (const key of Object.keys(step.bindings)) {
            const m = new RegExp(`^${inp.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\[(\\d+)\\]$`).exec(key);
            if (m) maxSlot = Math.max(maxSlot, Number(m[1]));
          }
          if (maxSlot >= 0) {
            const resolvedList: string[] = [];
            for (let slot = 0; slot <= maxSlot; slot++) {
              const slotBinding = step.bindings[`${inp.id}[${slot}]`];
              if (slotBinding) {
                const priorList = upstreamOutputs.get(slotBinding.fromStepId);
                const target = priorList?.find((o) => o.id === slotBinding.outputId && o.kind !== "stdout" && o.path);
                if (!target) {
                  errors.push(`Input "${inp.name}[${slot + 1}]" references unavailable output (${slotBinding.fromStepId}.${slotBinding.outputId}).`);
                } else {
                  resolvedList.push(target.path);
                }
              } else {
                const rawItem = (baseList[slot] ?? "").trim();
                if (rawItem) resolvedList.push(rawItem);
              }
            }
            effectiveValues[inp.id] = resolvedList;
          }
          continue;
        }
        const binding = step.bindings[inp.id];
        if (!binding) continue;
        const priorList = upstreamOutputs.get(binding.fromStepId);
        const target = priorList?.find((o) => o.id === binding.outputId && o.kind !== "stdout" && o.path);
        if (!target) {
          errors.push(`Input "${inp.name}" references unavailable output (${binding.fromStepId}.${binding.outputId}).`);
          effectiveValues[inp.id] = undefined;
        } else {
          effectiveValues[inp.id] = target.path;
        }
      }

      let argv: string[] = [];
      try {
        argv = bridge.buildToolArgv(step.descriptorId, effectiveValues);
      } catch (err) {
        errors.push(errorMessage(err));
      }

      let outputs: BridgeResolvedOutput[] = [];
      try {
        outputs = bridge.resolveToolOutputs(step.descriptorId, effectiveValues);
      } catch {}

      for (const out of outputs) {
        if (out.kind === "stdout" || !out.path) continue;
        const prev = claimedOutputPaths.get(out.path);
        if (prev) {
          globalErrors.push(`Output path collision: "${out.path}" is declared by both ${prev} and Step ${i + 1}.`);
        } else {
          claimedOutputPaths.set(out.path, `Step ${i + 1} (${descriptor.name})`);
        }
      }

      upstreamOutputs.set(step.stepId, outputs);
      compiled.push({ step, descriptor, effectiveValues, argv, outputs, errors });
    }

    if (this._steps.length === 0) {
      globalErrors.push("Add at least one step to the pipeline.");
    }
    return { compiled, globalErrors };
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
        this._render();
      });
      moveBtns.append(removeBtn);
      head.append(title, moveBtns);
      card.append(head);

      const grid = document.createElement("div");
      grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:8px;";

      for (const inp of descriptor.inputs) {
        grid.append(this._renderStepInput(step, inp, upstreamPool));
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
  }

  private _renderStepInput(
    step: PipelineStep,
    inp: BridgeToolInput,
    upstreamPool: { stepIdx: number; stepId: string; stepName: string; output: BridgeResolvedOutput }[],
  ): HTMLDivElement {
    const box = document.createElement("div");
    box.style.cssText = "display:flex;flex-direction:column;gap:3px;";
    const label = document.createElement("label");
    label.style.cssText = "font-size:11px;font-weight:600;";
    label.textContent = inp.optional ? `${inp.name} (optional)` : inp.name;
    box.append(label);

    if (inp.type === "Flag") {
      const wrap = document.createElement("label");
      wrap.style.cssText = "display:inline-flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = Boolean(step.values[inp.id]);
      cb.disabled = this._running;
      cb.addEventListener("change", () => {
        step.values[inp.id] = cb.checked;
        this._render();
      });
      wrap.append(cb, document.createTextNode(inp["command-line-flag"] || inp.name));
      box.append(wrap);
      return box;
    }

    if (inp.type === "File" && inp.list) {
      const currentList: string[] = Array.isArray(step.values[inp.id])
        ? [...(step.values[inp.id] as readonly string[])]
        : [];
      step.values[inp.id] = currentList;
      const compatFiles = this._workspaceItems.filter((item) => {
        if (!inp.accept?.length) return true;
        return !item.dir && inp.accept.some((ext) => item.path.toLowerCase().endsWith(ext.toLowerCase()));
      });
      const compatUpstream = upstreamPool.filter((u) => {
        if (!inp.accept?.length) return true;
        return inp.accept.some((ext) => u.output.path.toLowerCase().endsWith(ext.toLowerCase()));
      });
      const addRow = document.createElement("div");
      addRow.style.cssText = "display:flex;gap:4px;";
      const sel = document.createElement("select");
      sel.setAttribute("aria-label", `${step.stepId} ${inp.name}`);
      sel.style.cssText = `${FIELD_CSS}flex:1;`;
      sel.disabled = this._running;
      sel.append(new Option("— Add file or step output —", ""));
      if (compatUpstream.length) {
        const og = document.createElement("optgroup");
        og.label = "From earlier step";
        for (const u of compatUpstream) {
          og.append(new Option(`Step ${u.stepIdx + 1} (${u.stepName}): ${u.output.name}`, `bind:${u.stepId}:${u.output.id}`));
        }
        sel.append(og);
      }
      if (compatFiles.length) {
        const og = document.createElement("optgroup");
        og.label = "Workspace /data";
        for (const f of compatFiles) {
          og.append(new Option(f.path, `file:${f.path}`));
        }
        sel.append(og);
      }
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.textContent = "+";
      addBtn.disabled = this._running;
      addBtn.style.cssText = BTN_CSS;
      addBtn.addEventListener("click", () => {
        if (!sel.value) return;
        const nextIdx = currentList.length;
        if (sel.value.startsWith("bind:")) {
          const [, fromStepId, outputId] = sel.value.split(":");
          currentList.push("");
          step.bindings[`${inp.id}[${nextIdx}]`] = { fromStepId, outputId };
        } else {
          currentList.push(sel.value.slice(5));
        }
        step.values[inp.id] = [...currentList];
        this._render();
      });
      addRow.append(sel, addBtn);
      box.append(addRow);
      for (let idx = 0; idx < currentList.length; idx++) {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:4px;font-size:11px;margin-top:2px;";
        const slotBind = step.bindings[`${inp.id}[${idx}]`];
        const sp = document.createElement("span");
        sp.style.cssText = "flex:1;font-family:var(--jp-code-font-family);word-break:break-all;";
        sp.textContent = slotBind
          ? `${idx + 1}. ← ${slotBind.fromStepId}.${slotBind.outputId}`
          : `${idx + 1}. ${currentList[idx]}`;
        const rm = document.createElement("button");
        rm.type = "button";
        rm.textContent = "×";
        rm.disabled = this._running;
        rm.style.cssText = "padding:0 4px;cursor:pointer;font-size:11px;";
        rm.addEventListener("click", () => {
          currentList.splice(idx, 1);
          // Re-index any slot bindings for this list input after removal.
          const oldLen = currentList.length + 1;
          for (let j = idx; j < oldLen - 1; j++) {
            const nextB = step.bindings[`${inp.id}[${j + 1}]`];
            if (nextB) step.bindings[`${inp.id}[${j}]`] = nextB;
            else delete step.bindings[`${inp.id}[${j}]`];
          }
          delete step.bindings[`${inp.id}[${oldLen - 1}]`];
          step.values[inp.id] = [...currentList];
          this._render();
        });
        row.append(sp, rm);
        box.append(row);
      }
      return box;
    }

    if (inp.type === "File") {
      const sel = document.createElement("select");
      sel.setAttribute("aria-label", `${step.stepId} ${inp.name}`);
      sel.style.cssText = FIELD_CSS;
      sel.disabled = this._running;

      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = inp.optional ? "— None (optional) —" : "— Choose input —";
      sel.append(blank);

      const compatUpstream = upstreamPool.filter((u) => {
        if (!inp.accept?.length) return true;
        return inp.accept.some((ext) => u.output.path.toLowerCase().endsWith(ext.toLowerCase()));
      });
      if (compatUpstream.length) {
        const grp = document.createElement("optgroup");
        grp.label = "Upstream step outputs";
        for (const u of compatUpstream) {
          const opt = document.createElement("option");
          opt.value = `step:${u.stepId}:${u.output.id}`;
          opt.textContent = `Step ${u.stepIdx + 1} (${u.stepName}) → ${u.output.path}`;
          grp.append(opt);
        }
        sel.append(grp);
      }

      const compatFiles = this._workspaceItems.filter((item) => {
        if (!inp.accept?.length) return true;
        return !item.dir && inp.accept.some((ext) => item.path.toLowerCase().endsWith(ext.toLowerCase()));
      });
      if (compatFiles.length) {
        const grp = document.createElement("optgroup");
        grp.label = "/data files";
        for (const f of compatFiles) {
          const opt = document.createElement("option");
          opt.value = `file:${f.path}`;
          opt.textContent = f.dir ? `${f.path}/` : f.path;
          grp.append(opt);
        }
        sel.append(grp);
      }

      const binding = step.bindings[inp.id];
      if (binding) {
        const want = `step:${binding.fromStepId}:${binding.outputId}`;
        sel.value = want;
      } else if (typeof step.values[inp.id] === "string" && step.values[inp.id]) {
        const want = `file:${String(step.values[inp.id])}`;
        if ([...sel.options].some((o) => o.value === want)) sel.value = want;
      }

      const textInput = document.createElement("input");
      textInput.type = "text";
      textInput.placeholder = "or /data relative path…";
      textInput.style.cssText = FIELD_CSS;
      textInput.disabled = this._running;
      textInput.value = binding ? "" : String(step.values[inp.id] ?? "");

      sel.addEventListener("change", () => {
        const v = sel.value;
        if (v.startsWith("step:")) {
          const [, fromStepId, outputId] = v.split(":");
          step.bindings[inp.id] = { fromStepId, outputId };
          delete step.values[inp.id];
        } else if (v.startsWith("file:")) {
          delete step.bindings[inp.id];
          step.values[inp.id] = v.slice(5);
        } else {
          delete step.bindings[inp.id];
          delete step.values[inp.id];
        }
        this._render();
      });

      textInput.addEventListener("change", () => {
        const trimmed = textInput.value.trim();
        delete step.bindings[inp.id];
        step.values[inp.id] = trimmed || undefined;
        this._render();
      });

      box.append(sel, textInput);
      return box;
    }

    if (inp["value-choices"]?.length) {
      const sel = document.createElement("select");
      sel.style.cssText = FIELD_CSS;
      sel.disabled = this._running;
      if (inp.optional) sel.append(new Option("(default)", ""));
      for (const ch of inp["value-choices"]) {
        const opt = new Option(String(ch), String(ch));
        if (String(step.values[inp.id] ?? "") === String(ch)) opt.selected = true;
        sel.append(opt);
      }
      sel.addEventListener("change", () => {
        step.values[inp.id] = sel.value || undefined;
        this._render();
      });
      box.append(sel);
      return box;
    }

    const input = document.createElement("input");
    input.type = inp.type === "Number" ? "number" : "text";
    if (inp.type === "Number") input.step = "any";
    input.style.cssText = FIELD_CSS;
    input.disabled = this._running;
    input.value = step.values[inp.id] !== undefined ? String(step.values[inp.id]) : "";
    input.addEventListener("change", () => {
      const raw = input.value.trim();
      step.values[inp.id] = raw === "" ? undefined : inp.type === "Number" ? Number(raw) : raw;
      this._render();
    });
    box.append(input);
    return box;
  }

  private _appendLog(chunk: string): void {
    const next = (this._logEl.textContent ?? "") + chunk;
    this._logEl.textContent = next.length > 65536 ? next.slice(-65536) : next;
    this._logEl.scrollTop = this._logEl.scrollHeight;
  }

  private async _runPipeline(): Promise<void> {
    if (this._running) return;
    if (this._batchMode) {
      await this._runBatchPipeline();
      return;
    }
    const { compiled, globalErrors } = this._compile();
    const allErrors = [...globalErrors, ...compiled.flatMap((c, i) => c.errors.map((e) => `Step ${i + 1}: ${e}`))];
    if (allErrors.length) {
      void showErrorMessage("Pipeline Validation Error", allErrors.join("\n"));
      return;
    }

    const descById = new Map<string, BridgeToolDescriptor>(this._descriptors.map((d) => [d.id ?? d.name, d]));
    let frozenDraft: ReturnType<typeof parseAndValidatePipelineDraft>;
    try {
      frozenDraft = parseAndValidatePipelineDraft(
        serializePipelineDraft(this._nameInput.value, this._steps),
        descById,
      );
    } catch (err) {
      void showErrorMessage("Pipeline Validation Error", errorMessage(err));
      return;
    }

    this._running = true;
    this._abortRequested = false;
    this._runBtn.disabled = true;
    this._exportBtn.disabled = true;
    this._cancelBtn.hidden = false;
    for (const c of compiled) c.step.status = "idle";
    this._logEl.textContent = `Running ${compiled.length}-step pipeline…\n`;
    this._render();

    const bridge = getBridge();
    const producedNiftis: string[] = [];
    const runStartedAt = new Date().toISOString();
    const runSteps: ProvenanceStepRecord[] = [];

    try {
      for (let i = 0; i < compiled.length; i++) {
        if (this._abortRequested) {
          compiled[i].step.status = "cancelled";
          break;
        }
        const item = compiled[i];
        item.step.status = "running";
        this._render();
        this._appendLog(`\n=== Step ${i + 1}/${compiled.length}: ${item.descriptor.name} ===\n`);

        const stepStartedAt = new Date().toISOString();
        const res = await bridge.runToolDescriptor(
          item.step.descriptorId,
          item.effectiveValues,
          (chunk) => this._appendLog(chunk),
          (cancel) => { this._cancelCurrent = cancel; },
        );
        const stepFinishedAt = new Date().toISOString();
        item.step.lastBuild = res.build;
        item.step.lastViaWasm = res.viaWasm;
        item.step.lastSource = res.source;
        runSteps.push({
          stepId: item.step.stepId,
          descriptorId: item.step.descriptorId,
          toolName: item.descriptor.name,
          image: item.descriptor["container-image"].image,
          argv: [...res.argv],
          build: res.build,
          source: res.source,
          viaWasm: res.viaWasm,
          exitCode: res.exitCode,
          outputs: [...res.outputs],
          startedAt: stepStartedAt,
          finishedAt: stepFinishedAt,
        });

        if (res.aborted || this._abortRequested) {
          item.step.status = "cancelled";
          this._appendLog(`\nStep ${i + 1} cancelled.\n`);
          break;
        }
        if (res.exitCode !== 0) {
          item.step.status = "error";
          this._appendLog(`\nStep ${i + 1} failed with exit code ${res.exitCode}.\n`);
          break;
        }

        // Verify every declared non-stdout output was freshly produced/updated by this step
        // (reported by the host runner's pre/post workspace diff, rejecting stale pre-existing files
        // and empty pre-created directories).
        const producedSet = new Set(res.outputs);
        const missingOutputs: string[] = [];
        for (const out of item.outputs) {
          if (out.kind === "stdout" || !out.path) continue;
          const cleanOut = out.path.replace(/^\/+|\/+$/g, "");
          if (producedSet.has(cleanOut)) {
            if (out.kind === "nifti") producedNiftis.push(cleanOut);
          } else {
            missingOutputs.push(cleanOut);
          }
        }
        if (missingOutputs.length) {
          item.step.status = "error";
          this._appendLog(`\nStep ${i + 1} exited 0 but did not produce expected output(s): ${missingOutputs.join(", ")}\n`);
          break;
        }

        item.step.status = "done";
        this._appendLog(`\nStep ${i + 1} completed (${res.viaWasm ? "WebAssembly" : (res.build ?? item.descriptor["container-image"].image)}).\n`);
      }

      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._refreshWorkspaceFiles();

      const lastNifti = producedNiftis.at(-1);
      if (lastNifti && compiled.every((c) => c.step.status === "done")) {
        this._appendLog(`\nPipeline finished. Opening ${lastNifti} in NiiVue…\n`);
        await this._app.commands.execute("docmanager:open", { path: lastNifti, factory: "NiiVue" });
      }
    } catch (err) {
      const isAbort = this._abortRequested || (err instanceof DOMException && err.name === "AbortError");
      for (const c of compiled) {
        if (c.step.status === "running") c.step.status = isAbort ? "cancelled" : "error";
      }
      if (isAbort) {
        this._appendLog("\nPipeline cancelled.\n");
      } else {
        this._appendLog(`\nPipeline error: ${errorMessage(err)}\n`);
        void showErrorMessage("Pipeline Error", errorMessage(err));
      }
    } finally {
      const diag = await bridge.diagnostics().catch(() => undefined);
      this._lastRunProvenance = {
        runId: `run-${Date.now().toString(36)}`,
        name: frozenDraft.name,
        startedAt: runStartedAt,
        finishedAt: new Date().toISOString(),
        appVersion: diag?.appVersion ?? "1.0.0",
        cvmfs: diag?.cvmfs ?? { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
        pipelineDraft: frozenDraft,
        runMode: "single",
        steps: runSteps,
      };
      this._running = false;
      this._cancelCurrent = undefined;
      this._cancelBtn.hidden = true;
      this._runBtn.disabled = false;
      this._exportBtn.disabled = false;
      this._render();
    }
  }

  private async _dirHasNonEmptyFile(dirPath: string, depth = 0): Promise<boolean> {
    if (depth > 8) return false;
    const bridge = getBridge();
    let entries;
    try {
      entries = await bridge.list(dirPath);
    } catch {
      return false;
    }
    for (const e of entries) {
      if (e.symlink) continue;
      if (e.dir) {
        if (await this._dirHasNonEmptyFile(e.path, depth + 1)) return true;
      } else if ((e.size ?? 0) > 0) {
        return true;
      }
    }
    return false;
  }

  private async _allNonEmptyOutputsExist(outputs: BatchOutputTarget[]): Promise<boolean> {
    if (!outputs.length) return false;
    const bridge = getBridge();
    for (const out of outputs) {
      try {
        const st = await bridge.stat(out.path);
        if (st.symlink) return false;
        if (out.kind === "dir") {
          if (!st.dir) return false;
          if (!(await this._dirHasNonEmptyFile(out.path))) return false;
        } else {
          if (st.dir || st.size <= 0) return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  private _currentBatchConfig(): ProvenanceBatchConfig {
    return {
      root: this._batchRootSelect.value,
      glob: this._batchGlobInput.value.trim(),
      derivativesRoot: this._effectiveBatchDerivRoot(),
      skipExisting: this._batchSkipExisting.checked,
    };
  }

  private async _runBatchPipeline(): Promise<void> {
    if (this._running) return;
    // Lock immediately before awaiting bridge.list("") so double-clicking Run cannot launch two concurrent batches.
    this._running = true;
    this._runBtn.disabled = true;
    this._exportBtn.disabled = true;
    const bridge = getBridge();
    let plan: CompiledBatchPlan;
    let batchFrozenDraft: ReturnType<typeof parseAndValidatePipelineDraft>;
    let skipExisting: boolean;
    let frozenBatchConfig: ProvenanceBatchConfig;
    try {
      // Refresh live root mounts right before freezing the batch plan so any folder mounted
      // since the last file scan is immediately caught by plan validation.
      const liveRootEntries = await bridge.list("").catch(() => []);
      const liveMountedRoots = new Set(
        liveRootEntries.filter((e) => e.mounted && !e.path.includes("/")).map((e) => e.name),
      );
      plan = this._compileBatch(liveMountedRoots);
      if (plan.errors.length) {
        void showErrorMessage("BIDS Batch Plan Error", plan.errors.join("\n"));
        this._running = false;
        this._runBtn.disabled = false;
        this._exportBtn.disabled = false;
        return;
      }
      skipExisting = this._batchSkipExisting.checked;
      frozenBatchConfig = {
        root: this._batchRootSelect.value,
        glob: this._batchGlobInput.value.trim(),
        derivativesRoot: plan.derivativesRoot,
        skipExisting,
      };
      const batchDescById = new Map<string, BridgeToolDescriptor>(this._descriptors.map((d) => [d.id ?? d.name, d]));
      batchFrozenDraft = parseAndValidatePipelineDraft(
        serializePipelineDraft(this._nameInput.value, this._steps),
        batchDescById,
      );
    } catch (err) {
      void showErrorMessage("BIDS Batch Plan Error", errorMessage(err));
      this._running = false;
      this._runBtn.disabled = false;
      this._exportBtn.disabled = false;
      return;
    }

    this._abortRequested = false;
    this._cancelBtn.hidden = false;
    this._lastBatchDerivRoot = plan.derivativesRoot;
    const batchDescById = new Map<string, BridgeToolDescriptor>(this._descriptors.map((d) => [d.id ?? d.name, d]));
    this._batchStatusByItem.clear();
    for (const itemPlan of plan.items) {
      this._batchStatusByItem.set(itemPlan.item.id, { state: "pending" });
    }
    this._logEl.textContent =
      `Running BIDS batch: ${plan.items.length} file(s) × ${plan.items[0]?.steps.length ?? 0} step(s) → /data/${plan.derivativesRoot}\n`;
    this._render();

    let completed = 0;
    let skipped = 0;
    let failed = 0;
    let systemicAbort = false;

    const isSystemicError = (err: unknown): boolean => {
      const msg = errorMessage(err);
      return /stopped|out of memory|oom|wasm|aborted|kernel|crashed|dead|mounted host folder/i.test(msg);
    };

    const batchStartedAt = new Date().toISOString();
    const batchStepRecords: ProvenanceStepRecord[] = [];
    const batchOutcomes: ProvenanceBatchOutcome[] = [];

    try {
      for (let itemIdx = 0; itemIdx < plan.items.length; itemIdx++) {
        const itemPlan = plan.items[itemIdx];
        if (this._abortRequested || systemicAbort) {
          this._batchStatusByItem.set(itemPlan.item.id, { state: "cancelled" });
          batchOutcomes.push({ itemId: itemPlan.item.id, inputPath: itemPlan.item.path, status: "cancelled", outputs: [] });
          continue;
        }

        if (skipExisting && await this._allNonEmptyOutputsExist(itemPlan.allOutputs)) {
          skipped++;
          this._batchStatusByItem.set(itemPlan.item.id, { state: "skipped", detail: "outputs exist" });
          batchOutcomes.push({ itemId: itemPlan.item.id, inputPath: itemPlan.item.path, status: "skipped", outputs: [...itemPlan.allOutputPaths] });
          this._appendLog(`\n[${itemIdx + 1}/${plan.items.length}] SKIP ${itemPlan.item.relPath} (all outputs exist and non-empty)\n`);
          this._render();
          continue;
        }

        this._batchStatusByItem.set(itemPlan.item.id, { state: "running", detail: `step 1/${itemPlan.steps.length}` });
        this._appendLog(`\n[${itemIdx + 1}/${plan.items.length}] === ${itemPlan.item.relPath} ===\n`);
        this._render();

        let itemFailed = false;
        const createdOutputsForItem: string[] = [];

        for (let sIdx = 0; sIdx < itemPlan.steps.length; sIdx++) {
          if (this._abortRequested) {
            itemFailed = true;
            this._batchStatusByItem.set(itemPlan.item.id, { state: "cancelled" });
            break;
          }
          const step = itemPlan.steps[sIdx];
          this._batchStatusByItem.set(itemPlan.item.id, {
            state: "running",
            detail: `step ${sIdx + 1}/${itemPlan.steps.length}`,
          });
          this._render();

          try {
            // Execute with private per-step output staging so outputs are only published
            // atomically to `/data/derivatives/...` after full success; failure, cancellation,
            // missing outputs, or concurrent workspace/guest writes leave final paths untouched.
            const stepStartedAt = new Date().toISOString();
            const res = await bridge.runToolDescriptor(
              step.descriptorId,
              step.effectiveValues,
              (chunk) => this._appendLog(chunk),
              (cancel) => { this._cancelCurrent = cancel; },
              { stageOutputs: true },
            );
            const stepFinishedAt = new Date().toISOString();
            const desc = batchDescById.get(step.descriptorId);
            batchStepRecords.push({
              stepId: `${itemPlan.item.id}:${step.stepId}`,
              descriptorId: step.descriptorId,
              toolName: step.descriptorName,
              image: desc?.["container-image"].image ?? step.descriptorId,
              argv: [...res.argv],
              build: res.build,
              source: res.source,
              viaWasm: res.viaWasm,
              exitCode: res.exitCode,
              outputs: [...res.outputs],
              startedAt: stepStartedAt,
              finishedAt: stepFinishedAt,
            });

            if (res.aborted || this._abortRequested) {
              itemFailed = true;
              this._batchStatusByItem.set(itemPlan.item.id, { state: "cancelled" });
              break;
            }

            if (res.exitCode !== 0) {
              itemFailed = true;
              failed++;
              this._batchStatusByItem.set(itemPlan.item.id, {
                state: "failed",
                detail: `step ${sIdx + 1} exit ${res.exitCode}`,
              });
              this._appendLog(`\nStep ${sIdx + 1} (${step.descriptorName}) failed (exit ${res.exitCode}); skipping remaining steps for ${itemPlan.item.relPath}.\n`);
              break;
            }

            const producedSet = new Set(res.outputs);
            const missingOutputs: string[] = [];
            for (const out of step.outputs) {
              if (out.kind === "stdout" || !out.path) continue;
              const cleanOut = out.path.replace(/^\/+|\/+$/g, "");
              if (!producedSet.has(cleanOut)) {
                missingOutputs.push(cleanOut);
              } else {
                createdOutputsForItem.push(cleanOut);
              }
            }
            if (missingOutputs.length) {
              itemFailed = true;
              failed++;
              this._batchStatusByItem.set(itemPlan.item.id, {
                state: "failed",
                detail: `missing output`,
              });
              this._appendLog(`\nStep ${sIdx + 1} missing expected output(s): ${missingOutputs.join(", ")}\n`);
              break;
            }
          } catch (err) {
            if (this._abortRequested || (err instanceof DOMException && err.name === "AbortError")) {
              itemFailed = true;
              this._batchStatusByItem.set(itemPlan.item.id, { state: "cancelled" });
              break;
            }
            if (isSystemicError(err)) {
              systemicAbort = true;
              itemFailed = true;
              failed++;
              this._batchStatusByItem.set(itemPlan.item.id, { state: "failed", detail: "runtime error" });
              this._appendLog(`\nFatal runtime error — halting batch: ${errorMessage(err)}\n`);
              break;
            }
            itemFailed = true;
            failed++;
            this._batchStatusByItem.set(itemPlan.item.id, { state: "failed", detail: `step ${sIdx + 1} error` });
            this._appendLog(`\nStep ${sIdx + 1} error for ${itemPlan.item.relPath}: ${errorMessage(err)}\n`);
            break;
          }
        }

        if (!itemFailed) {
          completed++;
          this._batchStatusByItem.set(itemPlan.item.id, {
            state: "done",
            detail: `${createdOutputsForItem.length} file(s)`,
          });
          batchOutcomes.push({
            itemId: itemPlan.item.id,
            inputPath: itemPlan.item.path,
            status: "done",
            outputs: [...createdOutputsForItem],
          });
        } else {
          const st = this._batchStatusByItem.get(itemPlan.item.id);
          batchOutcomes.push({
            itemId: itemPlan.item.id,
            inputPath: itemPlan.item.path,
            status: st?.state === "cancelled" ? "cancelled" : "failed",
            outputs: [...createdOutputsForItem],
            error: st?.detail,
          });
        }
        this._render();
      }

      this._appendLog(
        `\nBatch finished: ${completed} completed, ${skipped} skipped, ${failed} failed. Outputs in /data/${plan.derivativesRoot}\n`,
      );
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._refreshWorkspaceFiles();
    } finally {
      const diag = await bridge.diagnostics().catch(() => undefined);
      this._lastRunProvenance = {
        runId: `batch-${Date.now().toString(36)}`,
        name: batchFrozenDraft.name,
        startedAt: batchStartedAt,
        finishedAt: new Date().toISOString(),
        appVersion: diag?.appVersion ?? "1.0.0",
        cvmfs: diag?.cvmfs ?? { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
        pipelineDraft: batchFrozenDraft,
        runMode: "batch",
        batchConfig: frozenBatchConfig,
        steps: batchStepRecords,
        batchOutcomes,
      };
      this._running = false;
      this._cancelCurrent = undefined;
      this._cancelBtn.hidden = true;
      this._runBtn.disabled = false;
      this._exportBtn.disabled = false;
      this._render();
    }
  }

  private async _exportProvenance(): Promise<void> {
    if (this._running) return;
    try {
      const bridge = getBridge();
      const descById = new Map<string, BridgeToolDescriptor>(this._descriptors.map((d) => [d.id ?? d.name, d]));
      const currentDraft = parseAndValidatePipelineDraft(
        serializePipelineDraft(this._nameInput.value, this._steps),
        descById,
      );
      const currentContext = {
        draft: currentDraft,
        runMode: this._batchMode ? ("batch" as const) : ("single" as const),
        batchConfig: this._batchMode ? this._currentBatchConfig() : undefined,
      };
      let snapshot = this._lastRunProvenance;
      if (snapshot && !provenanceMatchesContext(snapshot, currentContext)) {
        snapshot = undefined;
      }
      if (!snapshot) {
        const diag = await bridge.diagnostics().catch(() => undefined);
        const nowIso = new Date().toISOString();
        snapshot = {
          runId: `draft-${Date.now().toString(36)}`,
          name: currentDraft.name,
          startedAt: nowIso,
          finishedAt: nowIso,
          appVersion: diag?.appVersion ?? "1.0.0",
          cvmfs: diag?.cvmfs ?? { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
          pipelineDraft: currentDraft,
          runMode: currentContext.runMode,
          batchConfig: currentContext.batchConfig,
          steps: [],
        };
      }
      let qcExtras: { qcRoot: string; ratingsTsv: string; reportHtml: string } | undefined;
      let qcNote = "";
      if (this._includeQcCheckbox.checked) {
        const candidateRoots: string[] = [];
        let singleRunPaths: Set<string> | undefined;
        if (currentContext.runMode === "batch" && currentContext.batchConfig) {
          const dRoot = currentContext.batchConfig.derivativesRoot.trim().replace(/^\/+|\/+$/g, "");
          const rRoot = currentContext.batchConfig.root.trim().replace(/^\/+|\/+$/g, "");
          if (dRoot) candidateRoots.push(dRoot);
          if (rRoot && !candidateRoots.includes(rRoot)) candidateRoots.push(rRoot);
        } else {
          // Single-run mode: resolve dataset root strictly from actual File inputs (never outputs
          // or unrelated string fields), require all inputs to agree unambiguously, AND require
          // positive evidence inside qc_ratings.tsv (at least one row matching an input or output
          // of this pipeline) before auto-attaching QC.
          const resolvedInputRoots = new Set<string>();
          singleRunPaths = new Set<string>();
          for (const step of this._steps) {
            const desc = this._byId.get(step.descriptorId);
            if (!desc) continue;
            for (const inp of desc.inputs) {
              if (inp.type !== "File" || inp.output) continue;
              if (step.bindings[inp.id]) continue;
              const rawVal = step.values[inp.id];
              if (typeof rawVal !== "string" || !rawVal.trim()) continue;
              const clean = rawVal.trim().replace(/^\/+/, "");
              const segs = clean.split("/").filter(Boolean);
              if (segs.length === 0) continue;
              singleRunPaths.add(clean);
              const subIdx = segs.findIndex((s) => /^sub-[A-Za-z0-9]+$/.test(s));
              if (subIdx >= 0) {
                resolvedInputRoots.add(segs.slice(0, subIdx).join("/"));
              } else {
                resolvedInputRoots.add(segs.slice(0, -1).join("/"));
              }
            }
          }
          for (const rec of snapshot.steps) {
            for (const out of rec.outputs) {
              const clean = out.trim().replace(/^\/+/, "");
              if (clean) singleRunPaths.add(clean);
            }
          }
          if (resolvedInputRoots.size === 1) {
            candidateRoots.push([...resolvedInputRoots][0]);
          } else if (resolvedInputRoots.size > 1) {
            qcNote = " (skipped QC auto-attach: single-run inputs span multiple folders)";
          }
        }

        const tsvMatchesSingleRun = (tsvText: string, expectedPaths: ReadonlySet<string>): boolean => {
          const lines = tsvText.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0);
          if (lines.length < 2) return false;
          const headers = lines[0].split("\t").map((h) => h.trim());
          const fileIdx = headers.indexOf("file");
          if (fileIdx < 0) return false;
          for (let i = 1; i < lines.length; i++) {
            const rawCell = unescapeTsvField(lines[i].split("\t")[fileIdx] ?? "").trim().replace(/^\/+/, "");
            if (rawCell && expectedPaths.has(rawCell)) return true;
          }
          return false;
        };

        for (const root of candidateRoots) {
          const tsvPath = root ? `${root}/qc_ratings.tsv` : "qc_ratings.tsv";
          try {
            const bytes = await bridge.read(tsvPath);
            const ratingsTsv = new TextDecoder("utf-8").decode(bytes);
            if (ratingsTsv.trim().length > 0) {
              if (singleRunPaths && !tsvMatchesSingleRun(ratingsTsv, singleRunPaths)) {
                qcNote = ` (skipped /data/${tsvPath}: no rows match this run's input/output files)`;
                continue;
              }
              qcExtras = {
                qcRoot: root,
                ratingsTsv,
                reportHtml: buildQcReportHtmlFromTsv(root, ratingsTsv),
              };
              if (hasUnsavedQcDrafts(root)) {
                qcNote = ` (warning: unsaved QC drafts in /data/${root || ""} were NOT included — export qc_ratings.tsv first)`;
              }
              break;
            }
          } catch {}
        }
      }

      const res = await exportBidsProvenanceToWorkspace(bridge, snapshot, qcExtras);
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      this._appendLog(
        `\nExported BIDS Derivatives provenance bundle (${res.fileCount} files, ${res.pinned ? "pinned" : "unpinned draft"}${qcExtras ? `, +QC from /data/${qcExtras.qcRoot || ""}` : ""}): /data/${res.dirPath}${qcNote}\n`,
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
    const rawName = (this._nameInput.value.trim() || "neurodesk_pipeline").replace(/[^A-Za-z0-9._-]+/g, "_");
    const baseName = rawName.endsWith(".ipynb") ? rawName : `${rawName}.ipynb`;

    // Resolve concrete dated build IDs from previous runs or an already-loaded CVMFS catalog
    // (without forcing a VM boot if the catalog is not yet loaded).
    // Exported notebooks replay via `module.load(...)`, so every step must have a concrete
    // dated build ID for `pinned: true` (WASM-only steps without a resolved build emit aliases).
    const resolvedBuilds = compiled.map((c) =>
      c.step.lastBuild ?? bridge.knownBuild(c.descriptor["container-image"].image),
    );
    const allPinned = resolvedBuilds.every((b) => Boolean(b));

    // Primary container pin: prefer the first container-backed step (or first step's image).
    const primaryIdx = Math.max(0, compiled.findIndex((c) => !c.step.lastViaWasm));
    const primaryStep = compiled[primaryIdx];
    const primaryBuild = resolvedBuilds[primaryIdx];
    const primaryPin: Record<string, string> = {
      tool: primaryStep.descriptor["container-image"].image,
    };
    if (primaryBuild) primaryPin.build = primaryBuild;

    const cells: object[] = [
      {
        id: makeCellId("md", 0),
        cell_type: "markdown",
        metadata: {},
        source: [
          `# ${rawName.replace(/\.ipynb$/, "")}\n\n`,
          `Generated by **Neurodesk Visual Pipeline Builder** (${compiled.length} steps, working directory \`/data\`).\n\n`,
          ...(allPinned
            ? []
            : ["> **Note:** One or more steps were exported before running or loading the CVMFS catalog, so they reference tool aliases rather than immutable dated build IDs. Run the pipeline once or load the CVMFS catalog before exporting to pin exact build IDs.\n\n"]),
          ...compiled.map((c, idx) => {
            const pinned = resolvedBuilds[idx];
            const backend = c.step.lastViaWasm
              ? `${c.descriptor["container-image"].image} *(WebAssembly)*`
              : pinned
                ? pinned
                : `${c.descriptor["container-image"].image} *(alias)*`;
            return `${idx + 1}. **${c.descriptor.name}** (\`${backend}\`) — \`${c.argv.map(shellQuote).join(" ")}\`\n`;
          }),
        ],
      },
    ];

    const niftiOutputs: string[] = [];
    for (let i = 0; i < compiled.length; i++) {
      const c = compiled[i];
      const target = resolvedBuilds[i] || c.descriptor["container-image"].image;
      cells.push({
        id: makeCellId("code", i + 1),
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: [
          `# Step ${i + 1}: ${c.descriptor.name}\n`,
          "import os, subprocess\n",
          "import module\n",
          "os.chdir('/data')\n",
          `module.load(${JSON.stringify(target)})\n`,
          `subprocess.run(${JSON.stringify(c.argv)}, cwd='/data', check=True)\n`,
        ],
      });
      for (const out of c.outputs) {
        if (out.kind === "nifti" && out.path) niftiOutputs.push(out.path);
      }
    }

    if (niftiOutputs.length) {
      const last = niftiOutputs[niftiOutputs.length - 1];
      cells.push({
        id: makeCellId("code", compiled.length + 1),
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: [
          "from ipyniivue import NiiVue\n",
          "nv = NiiVue(height=420)\n",
          `nv.load_volumes([{"path": ${JSON.stringify(`/data/${last}`)}}])\n`,
          "nv\n",
        ],
      });
    }

    const notebook = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: {
          name: "neurodesk-python",
          display_name: "Neurodesk Container (Python)",
          language: "python",
        },
        language_info: { name: "python" },
        neurodesk: primaryPin,
        neurodesk_pipeline: {
          version: 1,
          cwd: "/data",
          pinned: allPinned,
          steps: compiled.map((c, idx) => ({
            step: idx + 1,
            descriptorId: c.step.descriptorId,
            name: c.descriptor.name,
            image: c.descriptor["container-image"].image,
            build: resolvedBuilds[idx] ?? null,
            viaWasm: Boolean(c.step.lastViaWasm),
            argv: c.argv,
            outputs: c.outputs,
          })),
        },
      },
      cells,
    };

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
