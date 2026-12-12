import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, ICommandPalette, InputDialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { IDefaultFileBrowser } from "@jupyterlab/filebrowser";
import { ILauncher } from "@jupyterlab/launcher";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge.ts";
import {
  BRAIN_ICON,
  DICOM_ICON,
  EXPORT_ICON,
  GIT_ICON,
  SHARE_ICON,
  TUTORIALS_ICON,
} from "./icons.ts";

const CMD_GIT_CLONE = "neurodesk:git-clone";
const CMD_SAMPLE_MNI = "neurodesk:load-sample-mni152";
const CMD_EXPORT = "neurodesk:export-workspace";
const CMD_DICOM_LOCAL = "neurodesk:convert-dicom-local";
const CMD_DICOM_WORKSPACE = "neurodesk:convert-dicom-workspace";
const CMD_OPEN_TUTORIAL = "neurodesk:open-tutorial";
const CMD_SHARE_SESSION = "neurodesk:share-session";
const CMD_EXPORT_SESSION_BUNDLE = "neurodesk:export-session-bundle";
const CMD_IMPORT_SESSION_BUNDLE = "neurodesk:import-session-bundle";
const CMD_SHARE_WORKSHOP_LINK = "neurodesk:share-workshop-link";
const CMD_OFFLINE_READINESS = "neurodesk:offline-readiness";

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
    this._pipeline = addField("Pipeline JSON URL (optional)", "https://raw.githubusercontent.com/…/workflow.neurodesk-pipeline.json");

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

export const neurodeskCommandsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:commands",
  description: "Adds Neurodesk Git clone, sample neuroimaging volume, DICOM conversion, tutorials, sharing, and workspace export commands.",
  autoStart: true,
  optional: [ICommandPalette, ILauncher, IDefaultFileBrowser],
  activate: (
    app: JupyterFrontEnd,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
    fileBrowser: IDefaultFileBrowser | null,
  ) => {
    const { commands } = app;

    commands.addCommand(CMD_GIT_CLONE, {
      label: "Git: Clone Repository…",
      caption: "Clone a Git repository into /data",
      icon: GIT_ICON,
      execute: async (args) => {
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
      },
    });

    commands.addCommand(CMD_SAMPLE_MNI, {
      label: "Load Sample Brain Volume (MNI152)",
      caption: "Download MNI152 NIfTI sample into /data and open it in NiiVue",
      icon: BRAIN_ICON,
      execute: async () => {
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
      },
    });

    commands.addCommand(CMD_EXPORT, {
      label: "Export Workspace (/data) as .tar.gz",
      caption: "Download all in-memory /data files as a tar.gz archive",
      icon: EXPORT_ICON,
      execute: async () => {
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
      },
    });

    commands.addCommand(CMD_DICOM_LOCAL, {
      label: "DICOM → NIfTI (Pick Local Folder)…",
      caption: "Convert a local DICOM folder to BIDS NIfTI (.nii.gz + .json) using WebAssembly dcm2niix",
      icon: DICOM_ICON,
      execute: async () => {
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
      },
    });

    commands.addCommand(CMD_DICOM_WORKSPACE, {
      label: "Convert DICOM to NIfTI (WASM)",
      caption: "Convert selected DICOM file or folder in /data via WebAssembly dcm2niix",
      icon: DICOM_ICON,
      execute: async (args) => {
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
      },
    });

    commands.addCommand(CMD_OPEN_TUTORIAL, {
      label: "Neurodesk Tutorials…",
      caption: "Open a built-in interactive neuroimaging tutorial notebook",
      icon: TUTORIALS_ICON,
      execute: async (args) => {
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
      },
    });

    commands.addCommand(CMD_SHARE_SESSION, {
      label: "Share Session Link…",
      caption: "Generate a shareable jupyter.html URL with container, notebook, data, or Git repo parameters",
      icon: SHARE_ICON,
      execute: async () => {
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
      },
    });

    commands.addCommand(CMD_EXPORT_SESSION_BUNDLE, {
      label: "Export Session Bundle (.neurodesk-session.zip)",
      caption: "Download reproducible notebooks, pipelines, NiiVue scene bookmarks, and QC reports as a portable ZIP",
      icon: EXPORT_ICON,
      execute: async () => {
        const { runExportSessionBundleDialog } = await import("./session-bundle-ui.ts");
        await runExportSessionBundleDialog(getBridge());
      },
    });

    commands.addCommand(CMD_IMPORT_SESSION_BUNDLE, {
      label: "Import Session Bundle (.neurodesk-session.zip)…",
      caption: "Validate and import a portable .neurodesk-session.zip bundle into /data with conflict preview",
      icon: EXPORT_ICON,
      execute: async () => {
        const { runImportSessionBundleDialog } = await import("./session-bundle-ui.ts");
        await runImportSessionBundleDialog(getBridge(), () =>
          commands.execute("filebrowser:refresh").then(() => undefined, () => undefined),
        );
      },
    });

    commands.addCommand(CMD_SHARE_WORKSHOP_LINK, {
      label: "Share Workshop Link (?bundle=…)…",
      caption: "Export a .neurodesk-session.zip and build a validated ?bundle= share link for Zenodo, OSF, OpenNeuro, or GitHub",
      icon: SHARE_ICON,
      execute: async () => {
        const { runShareWorkshopLinkDialog } = await import("./session-bundle-ui.ts");
        await runShareWorkshopLinkDialog(getBridge());
      },
    });

    commands.addCommand(CMD_OFFLINE_READINESS, {
      label: "Offline / Air-Gapped Workshop Readiness…",
      caption: "Inspect browser-local offline caches (App Shell, Pyodide, Tutorials, .simg/CVMFS, Local AI) and prepare workshop tutorials",
      icon: TUTORIALS_ICON,
      execute: async () => {
        const { runOfflineReadinessDialog } = await import("./offline-ui.ts");
        await runOfflineReadinessDialog(getBridge(), () =>
          commands.execute("filebrowser:refresh").then(() => undefined, () => undefined),
        );
      },
    });

    app.contextMenu.addItem({
      command: CMD_DICOM_WORKSPACE,
      selector: ".jp-DirListing-item",
      rank: 25,
    });

    for (const command of [
      CMD_GIT_CLONE,
      CMD_SAMPLE_MNI,
      CMD_DICOM_LOCAL,
      CMD_DICOM_WORKSPACE,
      CMD_OPEN_TUTORIAL,
      CMD_SHARE_SESSION,
      CMD_EXPORT_SESSION_BUNDLE,
      CMD_IMPORT_SESSION_BUNDLE,
      CMD_SHARE_WORKSHOP_LINK,
      CMD_OFFLINE_READINESS,
      CMD_EXPORT,
    ]) {
      palette?.addItem({ command, category: "Neurodesk" });
    }

    if (launcher) {
      launcher.add({ command: CMD_SAMPLE_MNI, category: "Neurodesk", rank: 1 });
      launcher.add({ command: CMD_OPEN_TUTORIAL, category: "Neurodesk", rank: 2 });
      launcher.add({ command: CMD_GIT_CLONE, category: "Neurodesk", rank: 4 });
      launcher.add({ command: CMD_DICOM_LOCAL, category: "Neurodesk", rank: 5 });
    }

    type PathChangedSignal = {
      connect: (fn: (_sender: unknown, newPath: string) => void) => void;
      disconnect?: (fn: (_sender: unknown, newPath: string) => void) => void;
    };
    type DocContextLike = {
      path?: string;
      pathChanged?: PathChangedSignal;
    };
    let trackedContext: DocContextLike | undefined;
    const onPathChanged = (_sender: unknown, newPath: string) => {
      const clean = typeof newPath === "string" && newPath.trim() ? stripDrivePrefix(newPath) : undefined;
      getBridge().setActiveFile?.(clean || undefined);
    };
    const reportActiveWidget = (widget: Widget | null | undefined) => {
      if (trackedContext?.pathChanged?.disconnect) {
        trackedContext.pathChanged.disconnect(onPathChanged);
      }
      const ctx = (widget as { context?: DocContextLike } | null | undefined)?.context;
      trackedContext = ctx;
      if (ctx?.pathChanged) {
        ctx.pathChanged.connect(onPathChanged);
      }
      const ctxPath = ctx?.path;
      const clean = typeof ctxPath === "string" && ctxPath.trim() ? stripDrivePrefix(ctxPath) : undefined;
      getBridge().setActiveFile?.(clean || undefined);
    };
    const shellWithSignal = app.shell as {
      currentWidget?: Widget | null;
      currentChanged?: { connect: (fn: (_sender: unknown, args: { newValue?: Widget | null }) => void) => void };
    };
    reportActiveWidget(shellWithSignal.currentWidget);
    shellWithSignal.currentChanged?.connect((_sender, args) => {
      reportActiveWidget(args?.newValue);
    });
  },
};
