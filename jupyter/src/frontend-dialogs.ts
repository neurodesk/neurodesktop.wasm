import type { JupyterFrontEnd } from "@jupyterlab/application";
import { Dialog, InputDialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import type { IDefaultFileBrowser } from "@jupyterlab/filebrowser";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge.ts";

function stripDrivePrefix(raw: string): string {
  const prefix = `${DRIVE_NAME}:`;
  return (raw.startsWith(prefix) ? raw.slice(prefix.length) : raw).replace(/^\/+|\/+$/g, "");
}

class ShareSessionBody extends Widget {
  private readonly _container: HTMLInputElement;
  private readonly _notebook: HTMLInputElement;
  private readonly _data: HTMLInputElement;
  private readonly _repo: HTMLInputElement;
  private readonly _pipeline: HTMLInputElement;
  private readonly _preview: HTMLInputElement;

  constructor() {
    super();
    this.node.style.cssText = "display:flex;flex-direction:column;gap:8px;min-width:420px;font-size:12px;";

    const inputCss =
      "width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

    const addField = (labelText: string, placeholder: string, initial = ""): HTMLInputElement => {
      const wrap = document.createElement("label");
      wrap.style.cssText = "display:flex;flex-direction:column;gap:3px;";
      const span = document.createElement("span");
      span.style.fontWeight = "600";
      span.textContent = labelText;
      const input = document.createElement("input");
      input.type = "text";
      input.placeholder = placeholder;
      input.value = initial;
      input.style.cssText = inputCss;
      input.addEventListener("input", () => this._update());
      wrap.append(span, input);
      this.node.append(wrap);
      return input;
    };

    this._container = addField("Container (optional)", "fsl, niimath, ants…", getBridge().selectedContainer());
    this._notebook = addField("Notebook URL (optional)", "https://raw.githubusercontent.com/…/demo.ipynb");
    this._data = addField("Data file URL (optional)", "https://niivue.github.io/niivue-demo-images/mni152.nii.gz");
    this._repo = addField("Git Repository URL (optional)", "https://github.com/org/repo.git");
    this._pipeline = addField(
      "Pipeline JSON URL (optional)",
      "https://raw.githubusercontent.com/…/workflow.neurodesk-pipeline.json",
    );

    const previewLabel = document.createElement("div");
    previewLabel.style.cssText = "font-weight:600;margin-top:4px;";
    previewLabel.textContent = "Shareable URL";
    this._preview = document.createElement("input");
    this._preview.type = "text";
    this._preview.readOnly = true;
    this._preview.style.cssText = `${inputCss}font-family:var(--jp-code-font-family);font-size:11px;`;
    this._preview.addEventListener("focus", () => this._preview.select());

    this.node.append(previewLabel, this._preview);
    this._update();
  }

  private _update(): void {
    this._preview.value = this.getValue();
  }

  getValue(): string {
    return getBridge().shareUrl({
      container: this._container.value,
      notebook: this._notebook.value,
      data: this._data.value,
      repo: this._repo.value,
      pipeline: this._pipeline.value,
    });
  }
}

export async function runGitCloneDialog(
  commands: JupyterFrontEnd["commands"],
  args: Record<string, unknown>,
): Promise<void> {
  let url = typeof args.url === "string" ? args.url.trim() : "";
  if (!url) {
    const reply = await InputDialog.getText({
      title: "Clone Git Repository into /data",
      label: "Repository HTTPS URL (e.g. https://github.com/org/repo.git)",
      placeholder: "https://github.com/...",
    });
    if (!reply.button.accept || !reply.value?.trim()) return;
    url = reply.value.trim();
  }
  let log = "";
  const code = await getBridge().git(["clone", url], "", (chunk) => {
    log += chunk;
  });
  await commands.execute("filebrowser:refresh").catch(() => {});
  if (code !== 0) {
    await showErrorMessage("Git Clone Failed", log.trim() || `git clone exited with code ${code}`);
    return;
  }
  await showDialog({
    title: "Repository Cloned",
    body: log.trim() || `Cloned ${url} into /data.`,
    buttons: [Dialog.okButton()],
  });
}

export async function runLoadSampleMni(commands: JupyterFrontEnd["commands"]): Promise<void> {
  try {
    const wsPath = await getBridge().loadSampleVolume();
    await commands.execute("filebrowser:refresh").catch(() => {});
    await commands.execute("docmanager:open", {
      path: wsPath,
      factory: "NiiVue",
    });
  } catch (err) {
    await showErrorMessage("Could not load sample volume", errorMessage(err));
  }
}

export async function runExportWorkspace(): Promise<void> {
  try {
    const result = await getBridge().exportWorkspace();
    if (result.skippedMounted.length) {
      await showDialog({
        title: "Workspace Exported",
        body: `Exported ${result.files} file(s). Skipped mounted local folder(s): ${result.skippedMounted.join(", ")}.`,
        buttons: [Dialog.okButton()],
      });
    }
  } catch (err) {
    await showErrorMessage("Export Failed", errorMessage(err));
  }
}

export async function runDicomLocalConvert(commands: JupyterFrontEnd["commands"]): Promise<void> {
  try {
    const result = await getBridge().pickAndConvertDicoms(true);
    if (!result) return;
    await commands.execute("filebrowser:refresh").catch(() => {});
    if (result.firstVolume) {
      await commands.execute("docmanager:open", {
        path: result.firstVolume,
        factory: "NiiVue",
      });
    } else {
      await showDialog({
        title: "DICOM Conversion Complete",
        body: result.files.length
          ? `Wrote ${result.files.length} file(s) to /data/${result.outputDir}.`
          : result.log || "dcm2niix finished without writing NIfTI files.",
        buttons: [Dialog.okButton()],
      });
    }
  } catch (err) {
    await showErrorMessage("DICOM Conversion Failed", errorMessage(err));
  }
}

export async function runDicomWorkspaceConvert(
  commands: JupyterFrontEnd["commands"],
  fileBrowser: IDefaultFileBrowser | null,
  args: Record<string, unknown>,
): Promise<void> {
  let target = typeof args.path === "string" ? stripDrivePrefix(args.path) : "";
  if (!target && fileBrowser) {
    const selected = fileBrowser.selectedItems().next();
    if (!selected.done && selected.value) {
      target = stripDrivePrefix(selected.value.path);
    }
  }
  if (!target) {
    const reply = await InputDialog.getText({
      title: "Convert DICOM in /data to NIfTI",
      label: "Path to DICOM folder or file inside /data",
      placeholder: "my_dicoms",
    });
    if (!reply.button.accept || !reply.value?.trim()) return;
    target = stripDrivePrefix(reply.value.trim());
  }
  try {
    const result = await getBridge().convertDicomInWorkspace(target);
    await commands.execute("filebrowser:refresh").catch(() => {});
    if (result.firstVolume) {
      await commands.execute("docmanager:open", {
        path: result.firstVolume,
        factory: "NiiVue",
      });
    } else {
      await showDialog({
        title: "DICOM Conversion Complete",
        body: result.files.length
          ? `Wrote ${result.files.length} file(s) to /data/${result.outputDir}.`
          : result.log || "dcm2niix finished without writing NIfTI files.",
        buttons: [Dialog.okButton()],
      });
    }
  } catch (err) {
    await showErrorMessage("DICOM Conversion Failed", errorMessage(err));
  }
}

export async function runOpenTutorialDialog(
  commands: JupyterFrontEnd["commands"],
  args: Record<string, unknown>,
): Promise<void> {
  const list = getBridge().tutorials();
  let id = typeof args.id === "string" ? args.id.trim() : "";
  if (!id) {
    const labels = list.map((t) => `${t.title} — ${t.description}`);
    const reply = await InputDialog.getItem({
      title: "Open Neurodesk Tutorial Notebook",
      label: "Select a tutorial to install into /data/tutorials/:",
      items: labels,
    });
    if (!reply.button.accept || !reply.value) return;
    const idx = labels.indexOf(reply.value);
    if (idx < 0) return;
    id = list[idx].id;
  }
  try {
    const wsPath = await getBridge().installTutorial(id);
    await commands.execute("filebrowser:refresh").catch(() => {});
    await commands.execute("docmanager:open", { path: wsPath });
  } catch (err) {
    await showErrorMessage("Could Not Open Tutorial", errorMessage(err));
  }
}

export async function runShareSessionDialog(): Promise<void> {
  const body = new ShareSessionBody();
  const result = await showDialog({
    title: "Share Neurodesk Session Link",
    body,
    buttons: [
      Dialog.cancelButton({ label: "Close" }),
      Dialog.okButton({ label: "Copy Link" }),
    ],
  });
  if (result.button.accept) {
    const url = body.getValue();
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      await showDialog({
        title: "Session Link",
        body: url,
        buttons: [Dialog.okButton()],
      });
    }
  }
}
