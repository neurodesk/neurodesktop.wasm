import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICommandPalette, MainAreaWidget, showErrorMessage } from "@jupyterlab/apputils";
import {
  ABCWidgetFactory,
  DocumentModel,
  DocumentWidget,
  type DocumentRegistry,
} from "@jupyterlab/docregistry";
import { IFileBrowserFactory } from "@jupyterlab/filebrowser";
import { ILauncher } from "@jupyterlab/launcher";
import { LabIcon } from "@jupyterlab/ui-components";
import { Panel, Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge.ts";
import {
  CMD_OPEN_COHORT_WORKBENCH,
  CMD_OPEN_DICOM_BIDS,
  CMD_OPEN_DISPLAY,
  CMD_OPEN_IN_GUI_APP,
  CMD_OPEN_IN_WEBAPP,
  CMD_OPEN_PIPELINE_BUILDER,
  CMD_OPEN_QC_GALLERY,
  CMD_OPEN_TOOL_FORMS,
  CMD_OPEN_WEBAPPS_CATALOG,
} from "./command-ids.ts";

const EEG_FACTORY_NAME = "Neurodesk EEG Viewer";
const EEG_MODEL_NAME = "neurodesk-eeg-model";

const BIDS_ICON = new LabIcon({
  name: "neurodesk:bids-icon",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>`,
});

const GIT_ICON = new LabIcon({
  name: "neurodesk:git-icon",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M6 8.5v7M18 8.5c0 4.5-6 3.5-12 6"/></svg>`,
});

const WEBAPPS_ICON = new LabIcon({
  name: "neurodesk:webapps",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a14.5 14.5 0 0 0 0 18M12 3a14.5 14.5 0 0 1 0 18"/></svg>`,
});

function stripDrivePrefix(path: string): string {
  const prefix = `${DRIVE_NAME}:`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function makePlaceholderWidget(label: string, onRetry?: () => void, errorText?: string): Widget {
  const w = new Widget();
  w.node.style.cssText =
    "display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;height:100%;padding:16px;text-align:center;color:var(--jp-ui-font-color2);font-family:var(--jp-ui-font-family);font-size:12px;";
  const msg = document.createElement("div");
  msg.textContent = errorText ?? label;
  if (errorText) msg.style.color = "var(--jp-error-color1, #f87171)";
  w.node.append(msg);
  if (onRetry) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Retry";
    btn.style.cssText =
      "padding:4px 10px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
    btn.addEventListener("click", onRetry);
    w.node.append(btn);
  }
  return w;
}

/**
 * Lightweight sidebar shell that registers its tab immediately on JupyterLab
 * startup and dynamically imports its full widget implementation only when
 * first shown (or activated).
 */
class LazySidebarPanel extends Panel {
  private readonly _loadingLabel: string;
  private readonly _loader: () => Promise<Widget>;
  private _state: "idle" | "loading" | "loaded" | "error" = "idle";
  private _placeholder: Widget | undefined;
  private _child: Widget | undefined;

  constructor(options: {
    id: string;
    icon: LabIcon;
    caption: string;
    loadingLabel: string;
    loader: () => Promise<Widget>;
  }) {
    super();
    this.id = options.id;
    this.title.icon = options.icon;
    this.title.caption = options.caption;
    this.addClass("nd-lazy-sidebar-host");
    this.node.style.cssText = "display:flex;flex-direction:column;height:100%;overflow:hidden;";
    this._loadingLabel = options.loadingLabel;
    this._loader = options.loader;
  }

  protected override onAfterShow(msg: Parameters<Widget["processMessage"]>[0]): void {
    super.onAfterShow(msg);
    if (this._state === "idle") {
      void this._hydrate();
    }
  }

  protected override onActivateRequest(msg: Parameters<Widget["processMessage"]>[0]): void {
    super.onActivateRequest(msg);
    if (this._state === "idle") {
      void this._hydrate();
    }
  }

  private _setPlaceholder(w: Widget | undefined): void {
    if (this._placeholder) {
      this._placeholder.dispose();
      this._placeholder = undefined;
    }
    if (w) {
      this._placeholder = w;
      w.node.style.flex = "1";
      w.node.style.minHeight = "0";
      this.addWidget(w);
    }
  }

  private async _hydrate(): Promise<void> {
    if (this._state === "loading" || this._state === "loaded" || this.isDisposed) return;
    this._state = "loading";
    this._setPlaceholder(makePlaceholderWidget(this._loadingLabel));
    try {
      const child = await this._loader();
      if (this.isDisposed) {
        child.dispose();
        return;
      }
      // Keep the outer panel's DOM id unique so JupyterLab's sidebar tab stays bound to this panel.
      child.id = `${this.id}-inner`;
      child.node.style.flex = "1";
      child.node.style.minHeight = "0";
      this._setPlaceholder(undefined);
      this._child = child;
      this._state = "loaded";
      this.addWidget(child);
      if (this.isVisible) {
        child.processMessage(Widget.Msg.AfterShow);
      }
    } catch (err) {
      if (this.isDisposed) return;
      this._state = "error";
      this._setPlaceholder(
        makePlaceholderWidget(
          this._loadingLabel,
          () => {
            this._state = "idle";
            void this._hydrate();
          },
          `Failed to load panel: ${errorMessage(err)}`,
        ),
      );
    }
  }

  override dispose(): void {
    this._child?.dispose();
    this._child = undefined;
    this._placeholder?.dispose();
    this._placeholder = undefined;
    super.dispose();
  }
}

class EegModelFactory implements DocumentRegistry.IModelFactory<DocumentRegistry.IModel> {
  private _isDisposed = false;
  get name(): string {
    return EEG_MODEL_NAME;
  }
  get contentType(): "file" {
    return "file";
  }
  get fileFormat(): null {
    return null;
  }
  get isDisposed(): boolean {
    return this._isDisposed;
  }
  createNew(_options?: DocumentRegistry.IModelOptions): DocumentRegistry.IModel {
    return new DocumentModel();
  }
  preferredLanguage(): string {
    return "";
  }
  dispose(): void {
    this._isDisposed = true;
  }
}

/**
 * Synchronous DocumentWidget content host for EEG recordings that dynamically
 * imports the full EEG DSP + Canvas viewer chunk in place.
 */
class LazyEegHostWidget extends Panel {
  private readonly _context: DocumentRegistry.Context;
  private readonly _commands: JupyterFrontEnd["commands"];
  private _placeholder: Widget | undefined;
  private _viewer: Widget | undefined;
  private _loadSeq = 0;

  constructor(context: DocumentRegistry.Context, commands: JupyterFrontEnd["commands"]) {
    super();
    this._context = context;
    this._commands = commands;
    this.addClass("nd-lazy-eeg-host");
    this.node.style.cssText = "display:flex;flex-direction:column;height:100%;overflow:hidden;";
    this._context.pathChanged.connect(this._onPathChanged, this);
    void this._hydrate();
  }

  private _onPathChanged(): void {
    if (this.isDisposed) return;
    if (this._viewer) {
      this._viewer.dispose();
      this._viewer = undefined;
    }
    void this._hydrate();
  }

  private _setPlaceholder(w: Widget | undefined): void {
    if (this._placeholder) {
      this._placeholder.dispose();
      this._placeholder = undefined;
    }
    if (w) {
      this._placeholder = w;
      w.node.style.flex = "1";
      w.node.style.minHeight = "0";
      this.addWidget(w);
    }
  }

  private async _hydrate(): Promise<void> {
    if (this.isDisposed) return;
    const seq = ++this._loadSeq;
    const targetPath = stripDrivePrefix(this._context.path);
    this._setPlaceholder(makePlaceholderWidget("Loading EEG viewer…"));
    try {
      const mod = await import(/* webpackChunkName: "nd-eeg" */ "./eeg.ts");
      if (this.isDisposed || seq !== this._loadSeq) return;
      const latestPath = stripDrivePrefix(this._context.path) || targetPath;
      const viewer = new mod.EegViewerWidget(latestPath, this._commands);
      viewer.node.style.flex = "1";
      viewer.node.style.minHeight = "0";
      this._setPlaceholder(undefined);
      this._viewer = viewer;
      this.addWidget(viewer);
      if (this.isVisible) {
        viewer.processMessage(Widget.Msg.AfterShow);
      }
    } catch (err) {
      if (this.isDisposed || seq !== this._loadSeq) return;
      this._setPlaceholder(
        makePlaceholderWidget(
          "Loading EEG viewer…",
          () => void this._hydrate(),
          `Failed to load EEG viewer: ${errorMessage(err)}`,
        ),
      );
    }
  }

  override dispose(): void {
    this._context.pathChanged.disconnect(this._onPathChanged, this);
    this._viewer?.dispose();
    this._viewer = undefined;
    this._placeholder?.dispose();
    this._placeholder = undefined;
    super.dispose();
  }
}

class LazyEegWidgetFactory extends ABCWidgetFactory<DocumentWidget<LazyEegHostWidget>> {
  private readonly _commands: JupyterFrontEnd["commands"];

  constructor(
    options: DocumentRegistry.IWidgetFactoryOptions<DocumentWidget<LazyEegHostWidget>>,
    commands: JupyterFrontEnd["commands"],
  ) {
    super(options);
    this._commands = commands;
  }

  protected createNewWidget(context: DocumentRegistry.Context): DocumentWidget<LazyEegHostWidget> {
    const content = new LazyEegHostWidget(context, this._commands);
    return new DocumentWidget({ content, context });
  }
}

export const neurodeskEegPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:eeg-viewer",
  description:
    "Registers bounded-range EDF/EDF+/BDF/BDF+/BrainVision EEG trace viewer with zero-phase DSP, Bipolar montage, Welch PSD, and BIDS events.",
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const registry = app.docRegistry;
    registry.addModelFactory(new EegModelFactory());

    registry.addFileType({
      name: "neurodesk-edf",
      displayName: "EEG Recording (EDF/BDF)",
      extensions: [".edf", ".EDF", ".bdf", ".BDF"],
      mimeTypes: ["application/octet-stream"],
      fileFormat: "base64",
    });

    registry.addFileType({
      name: "neurodesk-brainvision",
      displayName: "BrainVision EEG Header (.vhdr)",
      extensions: [".vhdr", ".VHDR"],
      mimeTypes: ["text/plain"],
      fileFormat: "text",
    });

    const factory = new LazyEegWidgetFactory(
      {
        name: EEG_FACTORY_NAME,
        modelName: EEG_MODEL_NAME,
        fileTypes: ["neurodesk-edf", "neurodesk-brainvision"],
        defaultFor: ["neurodesk-edf", "neurodesk-brainvision"],
        readOnly: true,
      },
      app.commands,
    );
    registry.addWidgetFactory(factory);
  },
};

export const neurodeskBidsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:bids-sidebar",
  description: "Adds an OpenNeuro, Public S3, Zenodo, and Local BIDS explorer sidebar to JupyterLab.",
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const panel = new LazySidebarPanel({
      id: "neurodesk-bids-panel",
      icon: BIDS_ICON,
      caption: "OpenNeuro & BIDS Explorer",
      loadingLabel: "Loading BIDS Explorer…",
      loader: async () => {
        const mod = await import(/* webpackChunkName: "nd-bids" */ "./bids.ts");
        return new mod.NeurodeskBidsPanel(app);
      },
    });
    app.shell.add(panel, "left", { rank: 370 });
  },
};

export const neurodeskGitPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:git-sidebar",
  description: "Adds a visual Git sidebar backed by Neurodesk's browser Git engine.",
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const panel = new LazySidebarPanel({
      id: "neurodesk-git-panel",
      icon: GIT_ICON,
      caption: "Neurodesk Git",
      loadingLabel: "Loading Git panel…",
      loader: async () => {
        const mod = await import(/* webpackChunkName: "nd-git" */ "./git-panel.ts");
        return new mod.NeurodeskGitPanel(app);
      },
    });
    app.shell.add(panel, "left", { rank: 360 });
  },
};

export const neurodeskWebappsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:webapps",
  description:
    "Adds the Neurodesk Webapps catalog sidebar (webapps.neurodesk.org) and popup-safe Open in Neurodesk Webapp handoff dialog.",
  autoStart: true,
  optional: [IFileBrowserFactory, ICommandPalette, ILauncher],
  activate: (
    app: JupyterFrontEnd,
    browserFactory: IFileBrowserFactory | null,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
  ) => {
    const { commands, shell, contextMenu } = app;
    const panel = new LazySidebarPanel({
      id: "neurodesk-webapps-panel",
      icon: WEBAPPS_ICON,
      caption: "Neurodesk Webapps (webapps.neurodesk.org)",
      loadingLabel: "Loading Neurodesk Webapps…",
      loader: async () => {
        const mod = await import(/* webpackChunkName: "nd-webapps" */ "./webapps.ts");
        return mod.createWebappsPanel(app);
      },
    });
    shell.add(panel, "left", { rank: 650 });

    commands.addCommand(CMD_OPEN_WEBAPPS_CATALOG, {
      label: "Neurodesk Webapps",
      caption: "Browse browser-native neuroimaging webapps from webapps.neurodesk.org",
      icon: WEBAPPS_ICON,
      execute: () => {
        shell.activateById(panel.id);
      },
    });

    commands.addCommand(CMD_OPEN_IN_WEBAPP, {
      label: "Open in Neurodesk Webapp…",
      caption: "Prepare a local file or folder and open a compatible tool on webapps.neurodesk.org",
      icon: WEBAPPS_ICON,
      execute: async (args) => {
        try {
          const mod = await import(/* webpackChunkName: "nd-webapps" */ "./webapps.ts");
          await mod.executeOpenInWebapp(app, browserFactory, args, panel.id);
        } catch (err) {
          void showErrorMessage("Open in Neurodesk Webapp Failed", errorMessage(err));
        }
      },
    });

    contextMenu.addItem({
      command: CMD_OPEN_IN_WEBAPP,
      selector: ".jp-DirListing-item",
      rank: 12,
    });

    palette?.addItem({ command: CMD_OPEN_WEBAPPS_CATALOG, category: "Neurodesk" });
    palette?.addItem({ command: CMD_OPEN_IN_WEBAPP, category: "Neurodesk" });

    launcher?.add({
      command: CMD_OPEN_WEBAPPS_CATALOG,
      category: "Neurodesk",
      rank: 6,
    });
  },
};

export const neurodeskFormsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:tool-forms",
  description: "Adds interactive Boutiques neuroimaging tool forms (niimath, FSL, ANTs, NiftyReg, PyDeface, dcm2niix).",
  autoStart: true,
  optional: [ICommandPalette, ILauncher],
  activate: (
    app: JupyterFrontEnd,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
  ) => {
    app.commands.addCommand(CMD_OPEN_TOOL_FORMS, {
      label: "Tool Runner (Boutiques Forms)",
      caption: "Run neuroimaging tools via interactive Boutiques forms",
      execute: async (args) => {
        try {
          const tool = typeof args.tool === "string" ? args.tool : undefined;
          const input = typeof args.input === "string" ? args.input : undefined;
          let inputs: Record<string, string> | undefined;
          if (args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)) {
            inputs = {};
            for (const [k, v] of Object.entries(args.inputs as Record<string, unknown>)) {
              if (typeof v === "string") inputs[k] = v;
            }
          }
          const [mod] = await Promise.all([
            import(/* webpackChunkName: "nd-forms" */ "./forms.ts"),
            getBridge().loadToolDescriptors(),
          ]);
          const content = new mod.ToolFormsWidget(app, tool, input, inputs);
          const widget = new MainAreaWidget({ content });
          widget.id = `neurodesk-tool-forms-${Date.now()}`;
          widget.title.label = "Tool Runner";
          widget.title.closable = true;
          app.shell.add(widget, "main");
          app.shell.activateById(widget.id);
        } catch (err) {
          void showErrorMessage("Tool Runner Failed to Load", errorMessage(err));
        }
      },
    });

    palette?.addItem({ command: CMD_OPEN_TOOL_FORMS, category: "Neurodesk" });
    launcher?.add({ command: CMD_OPEN_TOOL_FORMS, category: "Neurodesk", rank: 3 });
  },
};

export const neurodeskPipelinePlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:pipeline-builder",
  description: "Visual multi-step Boutiques pipeline builder exporting container-pinned notebooks.",
  autoStart: true,
  optional: [ICommandPalette, ILauncher],
  activate: (
    app: JupyterFrontEnd,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
  ) => {
    app.commands.addCommand(CMD_OPEN_PIPELINE_BUILDER, {
      label: "Visual Pipeline Builder",
      caption: "Chain Neurodesk tools, import/export .neurodesk-pipeline.json drafts, and export container-pinned notebooks",
      execute: async (args) => {
        try {
          const explicitDraft = typeof args?.draftJson === "string"
            ? {
                rawJson: args.draftJson,
                sourceLabel: typeof args?.sourceLabel === "string" ? args.sourceLabel : "shared link",
              }
            : undefined;
          const [mod] = await Promise.all([
            import(/* webpackChunkName: "nd-pipeline" */ "./pipeline.ts"),
            getBridge().loadToolDescriptors(),
          ]);
          const draftToOpen = explicitDraft ?? getBridge().peekPendingPipeline();
          const content = new mod.PipelineBuilderWidget(app, draftToOpen);
          if (!explicitDraft && draftToOpen) {
            getBridge().consumePendingPipeline();
          }
          const widget = new MainAreaWidget({ content });
          widget.id = `neurodesk-pipeline-${Date.now()}`;
          widget.title.label = "Pipeline Builder";
          widget.title.closable = true;
          app.shell.add(widget, "main");
          app.shell.activateById(widget.id);
        } catch (err) {
          void showErrorMessage("Pipeline Builder Failed to Load", errorMessage(err));
        }
      },
    });

    palette?.addItem({ command: CMD_OPEN_PIPELINE_BUILDER, category: "Neurodesk" });
    launcher?.add({ command: CMD_OPEN_PIPELINE_BUILDER, category: "Neurodesk", rank: 4 });

    // One-shot handoff for `#pipeline=` or `?pipeline=` drafts loaded by jupyter.html bootstrap.
    // The draft and URL stay intact until PipelineBuilderWidget finishes loading so transient
    // chunk/registry import failures remain recoverable on retry or page reload.
    void app.restored.then(() => {
      try {
        if (getBridge().peekPendingPipeline()) {
          void app.commands.execute(CMD_OPEN_PIPELINE_BUILDER);
        }
      } catch {}
    });
  },
};

export const neurodeskQcGalleryPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:qc-gallery",
  description: "Multi-subject NIfTI-1/2 QC slice mosaic gallery with affine-checked mask overlays, keyboard rating shortcuts, and TSV export.",
  autoStart: true,
  optional: [ICommandPalette, ILauncher],
  activate: (
    app: JupyterFrontEnd,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
  ) => {
    app.commands.addCommand(CMD_OPEN_QC_GALLERY, {
      label: "QC Slice Mosaic Gallery",
      caption: "Inspect orthogonal NIfTI-1/2 mid-slices across /data, overlay masks, and export QC ratings TSV",
      execute: async (args) => {
        try {
          const root = typeof args.root === "string" ? args.root : "";
          const mod = await import(/* webpackChunkName: "nd-qc-gallery" */ "./qc-gallery.ts");
          const content = new mod.QcGalleryWidget(app, root);
          const widget = new MainAreaWidget({ content });
          widget.id = `neurodesk-qc-gallery-${Date.now()}`;
          widget.title.label = root ? `QC Gallery (${root})` : "QC Gallery";
          widget.title.closable = true;
          app.shell.add(widget, "main");
          app.shell.activateById(widget.id);
        } catch (err) {
          void showErrorMessage("QC Gallery Failed to Load", errorMessage(err));
        }
      },
    });

    palette?.addItem({ command: CMD_OPEN_QC_GALLERY, category: "Neurodesk" });
    launcher?.add({ command: CMD_OPEN_QC_GALLERY, category: "Neurodesk", rank: 5 });
  },
};

export const neurodeskCohortPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:cohort",
  autoStart: true,
  optional: [ICommandPalette],
  activate(app: JupyterFrontEnd, palette: ICommandPalette | null) {
    let widget: (Widget & { selectRoot(root: string): void }) | undefined;
    let opening: Promise<Widget & { selectRoot(root: string): void }> | undefined;
    let pendingRoot: string | undefined;

    app.commands.addCommand(CMD_OPEN_COHORT_WORKBENCH, {
      label: "Neurodesk: BIDS Cohort & ROI Summary",
      caption: "Aggregate BIDS participants.tsv, committed QC ratings, and NIfTI ROI metrics without booting the VM",
      execute: async (args?: { root?: string }) => {
        const root = typeof args?.root === "string" ? args.root : undefined;
        try {
          if (widget && !widget.isDisposed) {
            if (root !== undefined) widget.selectRoot(root);
            app.shell.activateById(widget.id);
            return;
          }
          if (root !== undefined) pendingRoot = root;
          if (!opening) {
            opening = (async () => {
              const mod = await import(/* webpackChunkName: "nd-cohort" */ "./cohort.ts");
              const initialRoot = pendingRoot;
              pendingRoot = undefined;
              const created = new mod.CohortWorkbenchWidget(app, initialRoot);
              app.shell.add(created, "main");
              widget = created;
              return created;
            })().finally(() => {
              opening = undefined;
            });
          }
          const resolved = await opening;
          if (!resolved.isDisposed) {
            if (pendingRoot !== undefined) {
              const nextRoot = pendingRoot;
              pendingRoot = undefined;
              resolved.selectRoot(nextRoot);
            }
            app.shell.activateById(resolved.id);
          }
        } catch (err) {
          void showErrorMessage("BIDS Cohort Summary Failed to Load", errorMessage(err));
        }
      },
    });

    palette?.addItem({
      command: CMD_OPEN_COHORT_WORKBENCH,
      category: "Neurodesk",
    });
  },
};

export const neurodeskDicomBidsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:dicom-bids",
  description: "Adds the Guided DICOM → BIDS Importer widget and File Browser action.",
  autoStart: true,
  optional: [IFileBrowserFactory],
  activate: (app: JupyterFrontEnd, browserFactory: IFileBrowserFactory | null) => {
    let widget: MainAreaWidget<Widget & { refreshFolders(dir?: string): Promise<void> }> | undefined;
    let opening: Promise<MainAreaWidget<Widget & { refreshFolders(dir?: string): Promise<void> }>> | undefined;
    let pendingSourceDir: string | undefined;

    app.commands.addCommand(CMD_OPEN_DICOM_BIDS, {
      label: "Guided DICOM → BIDS Importer",
      execute: async (args) => {
        const sourceDir = typeof args?.sourceDir === "string" ? args.sourceDir : undefined;
        try {
          if (widget && !widget.isDisposed) {
            if (sourceDir) await widget.content.refreshFolders(sourceDir);
            app.shell.activateById(widget.id);
            return;
          }
          if (sourceDir) pendingSourceDir = sourceDir;
          if (!opening) {
            opening = (async () => {
              const mod = await import(/* webpackChunkName: "nd-dicom-bids" */ "./dicom-bids.ts");
              const initialDir = pendingSourceDir;
              pendingSourceDir = undefined;
              const content = new mod.DicomBidsImporterWidget(app, initialDir);
              const created = new MainAreaWidget({ content });
              created.id = "neurodesk-dicom-bids-main";
              created.title.label = "DICOM → BIDS";
              created.title.closable = true;
              app.shell.add(created, "main");
              widget = created;
              return created;
            })().finally(() => {
              opening = undefined;
            });
          }
          const resolved = await opening;
          if (!resolved.isDisposed) {
            if (pendingSourceDir) {
              const nextDir = pendingSourceDir;
              pendingSourceDir = undefined;
              await resolved.content.refreshFolders(nextDir);
            }
            app.shell.activateById(resolved.id);
          }
        } catch (err) {
          void showErrorMessage("DICOM → BIDS Importer Failed to Load", errorMessage(err));
        }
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

const DISPLAY_ICON = new LabIcon({
  name: "neurodesk:display-icon",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>`,
});

function singleSelectedNeurodeskFile(browserFactory: IFileBrowserFactory | null): string | undefined {
  const widget = browserFactory?.tracker.currentWidget;
  if (!widget) return undefined;
  const iter = widget.selectedItems();
  const first = iter.next();
  if (!first || first.done || first.value.type === "directory") return undefined;
  const second = iter.next();
  if (second && !second.done) return undefined;
  const rawPath = first.value.path;
  if (!rawPath) return undefined;
  // Accept Neurodesk drive paths or default workspace-relative paths; reject foreign drives.
  if (rawPath.startsWith("Neurodesk:")) return rawPath;
  const driveMatch = /^([A-Za-z][A-Za-z0-9_-]*):/.exec(rawPath);
  if (driveMatch) return undefined;
  return rawPath;
}

export const neurodeskDisplayPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:display",
  description: "Adds lazy on-demand X11 GUI Display launcher, File Browser action, and commands via the parent shell overlay.",
  autoStart: true,
  optional: [ILauncher, ICommandPalette, IFileBrowserFactory],
  activate: (
    app: JupyterFrontEnd,
    launcher: ILauncher | null,
    palette: ICommandPalette | null,
    browserFactory: IFileBrowserFactory | null,
  ) => {
    const isDisplayAvailable = (): boolean => {
      try {
        return getBridge().displayAvailable();
      } catch {
        return false;
      }
    };

    app.commands.addCommand(CMD_OPEN_DISPLAY, {
      label: "GUI Display (X11)",
      caption: "Open the on-demand X11 Display overlay for graphical container apps (FSLeyes, ITK-SNAP, etc.)",
      icon: DISPLAY_ICON,
      isEnabled: isDisplayAvailable,
      execute: async () => {
        try {
          await getBridge().openDisplay();
        } catch (err) {
          void showErrorMessage("GUI Display Unavailable", errorMessage(err));
        }
      },
    });

    app.commands.addCommand(CMD_OPEN_IN_GUI_APP, {
      label: "Open in GUI App…",
      caption: "Open the selected /data file or container in a Neurodesk X11 GUI app (FSLeyes, ITK-SNAP, etc.)",
      icon: DISPLAY_ICON,
      isVisible: (args) => {
        if (!isDisplayAvailable()) return false;
        if (typeof args?.path === "string" || typeof args?.build === "string") return true;
        return Boolean(singleSelectedNeurodeskFile(browserFactory));
      },
      isEnabled: isDisplayAvailable,
      execute: async (args) => {
        const build = typeof args?.build === "string" ? args.build : undefined;
        const filePath =
          typeof args?.path === "string"
            ? args.path
            : build
              ? undefined
              : singleSelectedNeurodeskFile(browserFactory);
        try {
          const mod = await import(/* webpackChunkName: "nd-gui-apps" */ "./gui-apps.ts");
          await mod.executeOpenInGuiApp({ filePath, build });
        } catch (err) {
          void showErrorMessage("GUI App Launcher Failed to Load", errorMessage(err));
        }
      },
    });

    palette?.addItem({ command: CMD_OPEN_DISPLAY, category: "Neurodesk" });
    palette?.addItem({ command: CMD_OPEN_IN_GUI_APP, category: "Neurodesk" });
    launcher?.add({
      command: CMD_OPEN_DISPLAY,
      category: "Neurodesk",
      rank: 20,
    });
    if (browserFactory) {
      app.contextMenu.addItem({
        command: CMD_OPEN_IN_GUI_APP,
        selector: ".jp-DirListing-item[data-isdir='false']",
        rank: 13,
      });
    }
  },
};
