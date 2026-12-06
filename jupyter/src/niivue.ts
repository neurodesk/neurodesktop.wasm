import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICommandPalette, ToolbarButton } from "@jupyterlab/apputils";
import {
  ABCWidgetFactory,
  DocumentModel,
  DocumentWidget,
  type DocumentRegistry,
} from "@jupyterlab/docregistry";
import { IFileBrowserFactory } from "@jupyterlab/filebrowser";
import { IRenderMimeRegistry } from "@jupyterlab/rendermime";
import type { IRenderMime } from "@jupyterlab/rendermime-interfaces";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME } from "./bridge";
import { CMD_OPEN_IN_WEBAPP } from "./webapps";

export const NIIVUE_MIME = "application/vnd.neurodesk.niivue+json";
const FACTORY_NAME = "NiiVue";
const MODEL_NAME = "neurodesk-niivue-model";
const OPEN_CMD = "neurodesk:open-in-niivue";

export interface NiivueLayerSpec {
  path?: string;
  url?: string;
  name?: string;
  colormap?: string;
  opacity?: number;
  cal_min?: number;
  cal_max?: number;
}

export interface NiivueOpenSpec {
  volumes?: NiivueLayerSpec[];
  meshes?: NiivueLayerSpec[];
  sliceType?: "axial" | "coronal" | "sagittal" | "multiplanar" | "render" | number;
  showToolbar?: boolean;
  compact?: boolean;
  height?: number;
}

interface ViewerWindow extends Window {
  ndViewer?: {
    open: (spec: NiivueOpenSpec) => void;
    dispose: () => void;
    resize: () => void;
  };
}

function viewerPageUrl(): string {
  return new URL("../../niivue.html", location.href).href;
}

function stripDrivePrefix(path: string): string {
  const prefix = `${DRIVE_NAME}:`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * Metadata-only document model factory (`fileFormat: null`) so JupyterLab does NOT
 * eagerly fetch or base64-encode multi-hundred-MB neuroimaging files when opening NiiVue.
 */
class NiivueModelFactory implements DocumentRegistry.IModelFactory<DocumentRegistry.IModel> {
  private _isDisposed = false;

  get name(): string {
    return MODEL_NAME;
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
 * Widget hosting the same-origin `niivue.html` iframe inside JupyterLab.
 */
class NiivueFrameWidget extends Widget {
  private readonly _iframe: HTMLIFrameElement;
  private _loaded = false;
  private _pendingSpec: NiivueOpenSpec | undefined;

  constructor(spec?: NiivueOpenSpec, height?: number) {
    super();
    this.addClass("jp-IFrame");
    this.addClass("nd-niivue-widget");
    this.node.style.display = "flex";
    this.node.style.flexDirection = "column";
    this.node.style.background = "#141518";
    if (height) {
      this.node.style.height = `${Math.max(240, Math.min(900, height))}px`;
      this.node.style.width = "100%";
    } else {
      this.node.style.width = "100%";
      this.node.style.height = "100%";
    }

    const iframe = document.createElement("iframe");
    iframe.style.border = "0";
    iframe.style.width = "100%";
    iframe.style.height = "100%";
    iframe.style.flex = "1 1 auto";
    iframe.src = viewerPageUrl();
    iframe.addEventListener("load", () => {
      this._loaded = true;
      if (this._pendingSpec && !this.isDisposed) {
        this._openInFrame(this._pendingSpec);
      }
    });
    this._iframe = iframe;
    this.node.appendChild(iframe);
    if (spec) this.openSpec(spec);
  }

  openSpec(spec: NiivueOpenSpec): void {
    this._pendingSpec = spec;
    if (this._loaded) {
      this._openInFrame(spec);
    }
  }

  private _openInFrame(spec: NiivueOpenSpec): void {
    try {
      const win = this._iframe.contentWindow as ViewerWindow | null;
      win?.ndViewer?.open(spec);
    } catch {}
  }

  override onResize(): void {
    try {
      const win = this._iframe.contentWindow as ViewerWindow | null;
      win?.ndViewer?.resize();
    } catch {}
  }

  override dispose(): void {
    if (this.isDisposed) return;
    this._pendingSpec = undefined;
    try {
      const win = this._iframe.contentWindow as ViewerWindow | null;
      win?.ndViewer?.dispose();
    } catch {}
    super.dispose();
  }
}

class NiivueDocumentFactory extends ABCWidgetFactory<DocumentWidget<NiivueFrameWidget>> {
  private readonly _commands: JupyterFrontEnd["commands"];

  constructor(
    options: DocumentRegistry.IWidgetFactoryOptions<DocumentWidget<NiivueFrameWidget>>,
    commands: JupyterFrontEnd["commands"],
  ) {
    super(options);
    this._commands = commands;
  }

  protected createNewWidget(context: DocumentRegistry.IContext<DocumentRegistry.IModel>): DocumentWidget<NiivueFrameWidget> {
    const content = new NiivueFrameWidget();
    const widget = new DocumentWidget({ content, context });
    widget.toolbar.addItem(
      "open-in-webapp",
      new ToolbarButton({
        label: "Open in Webapp ↗",
        tooltip: "Prepare this scan and open a compatible Neurodesk Webapp on webapps.neurodesk.org",
        onClick: () => {
          void this._commands.execute(CMD_OPEN_IN_WEBAPP, {
            path: stripDrivePrefix(context.path),
            isDir: false,
          });
        },
      }),
    );
    const load = () => {
      const wsPath = stripDrivePrefix(context.path);
      content.openSpec({ volumes: [{ path: wsPath }], showToolbar: true });
    };
    void context.ready.then(load);
    context.pathChanged.connect(load);
    return widget;
  }
}

const FILE_TYPES: Partial<DocumentRegistry.IFileType>[] = [
  { name: "nifti-gz", displayName: "NIfTI (gzipped)", extensions: [".nii.gz"], mimeTypes: ["application/octet-stream"], fileFormat: "base64" },
  { name: "nifti", displayName: "NIfTI Volume", extensions: [".nii"], mimeTypes: ["application/octet-stream"], fileFormat: "base64" },
  { name: "mif-gz", displayName: "MRtrix Image (gzipped)", extensions: [".mif.gz"], mimeTypes: ["application/octet-stream"], fileFormat: "base64" },
  { name: "mif", displayName: "MRtrix Image", extensions: [".mif"], mimeTypes: ["application/octet-stream"], fileFormat: "base64" },
  { name: "mgz", displayName: "FreeSurfer Volume", extensions: [".mgz", ".mgh"], mimeTypes: ["application/octet-stream"], fileFormat: "base64" },
  { name: "nrrd", displayName: "NRRD Volume", extensions: [".nrrd", ".mha"], mimeTypes: ["application/octet-stream"], fileFormat: "base64" },
  { name: "gifti", displayName: "GIfTI Surface", extensions: [".gii"], mimeTypes: ["application/octet-stream"], fileFormat: "base64" },
  { name: "tractography", displayName: "Tractography", extensions: [".trk", ".tck", ".trx"], mimeTypes: ["application/octet-stream"], fileFormat: "base64" },
  { name: "mesh3d", displayName: "3D Surface Mesh", extensions: [".mz3", ".vtk", ".stl", ".ply", ".obj"], mimeTypes: ["application/octet-stream"], fileFormat: "base64" },
  {
    name: "freesurfer-surface",
    displayName: "FreeSurfer Surface",
    extensions: [".pial", ".white", ".inflated", ".sphere", ".smoothwm"],
    pattern: "^.*\\.(pial|white|inflated|sphere|smoothwm)$",
    mimeTypes: ["application/octet-stream"],
    fileFormat: "base64",
  },
];

const FILE_TYPE_NAMES = FILE_TYPES.map((ft) => ft.name!);

/**
 * Registers NiiVue as the default document viewer for neuroimaging volumes and meshes.
 */
export const niivueViewerPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:niivue-viewer",
  description: "Registers NiiVue as the default viewer for neuroimaging volumes, surfaces, and tracts.",
  autoStart: true,
  optional: [IFileBrowserFactory, ICommandPalette],
  activate: (
    app: JupyterFrontEnd,
    browserFactory: IFileBrowserFactory | null,
    palette: ICommandPalette | null,
  ) => {
    const { docRegistry, commands, contextMenu } = app;
    docRegistry.addModelFactory(new NiivueModelFactory());

    for (const ft of FILE_TYPES) {
      docRegistry.addFileType(ft);
    }

    const factory = new NiivueDocumentFactory(
      {
        name: FACTORY_NAME,
        label: "NiiVue",
        modelName: MODEL_NAME,
        fileTypes: FILE_TYPE_NAMES,
        defaultFor: FILE_TYPE_NAMES,
        readOnly: true,
      },
      commands,
    );
    docRegistry.addWidgetFactory(factory);

    commands.addCommand(OPEN_CMD, {
      label: "Open in NiiVue",
      caption: "Open selected neuroimaging file in NiiVue",
      execute: (args) => {
        let path = typeof args.path === "string" ? args.path : "";
        if (!path && browserFactory?.tracker.currentWidget) {
          const item = browserFactory.tracker.currentWidget.selectedItems().next().value;
          if (item && item.type !== "directory") path = item.path;
        }
        if (!path) return;
        return commands.execute("docmanager:open", { path, factory: FACTORY_NAME });
      },
    });

    contextMenu.addItem({
      command: OPEN_CMD,
      selector: '.jp-DirListing-item[data-isdir="false"]',
      rank: 10,
    });

    palette?.addItem({ command: OPEN_CMD, category: "Neurodesk" });
  },
};

function sanitizeLayers(value: unknown): NiivueLayerSpec[] {
  if (!Array.isArray(value)) return [];
  const out: NiivueLayerSpec[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const layer: NiivueLayerSpec = {};
    if (typeof raw.path === "string" && raw.path.trim()) layer.path = raw.path;
    if (typeof raw.url === "string" && raw.url.trim()) layer.url = raw.url;
    if (typeof raw.name === "string" && raw.name.trim()) layer.name = raw.name;
    if (typeof raw.colormap === "string" && raw.colormap.trim()) layer.colormap = raw.colormap;
    if (typeof raw.opacity === "number" && Number.isFinite(raw.opacity)) layer.opacity = raw.opacity;
    if (typeof raw.cal_min === "number" && Number.isFinite(raw.cal_min)) layer.cal_min = raw.cal_min;
    if (typeof raw.cal_max === "number" && Number.isFinite(raw.cal_max)) layer.cal_max = raw.cal_max;
    if (layer.path || layer.url) out.push(layer);
  }
  return out;
}

/**
 * Inline MIME renderer for `application/vnd.neurodesk.niivue+json` (ipyniivue outputs).
 */
class NiivueMimeWidget extends Widget implements IRenderMime.IRenderer {
  private _frame: NiivueFrameWidget | undefined;

  constructor() {
    super();
    this.addClass("nd-niivue-mime");
    this.node.style.width = "100%";
  }

  async renderModel(model: IRenderMime.IMimeModel): Promise<void> {
    this._frame?.dispose();
    this._frame = undefined;

    const raw = model.data[NIIVUE_MIME];
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        this.node.textContent = "Invalid NiiVue output specification.";
        return;
      }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.node.textContent = "Empty or malformed NiiVue output.";
      return;
    }

    const obj = parsed as Record<string, unknown>;
    const height = typeof obj.height === "number" && Number.isFinite(obj.height) ? obj.height : 460;
    const sliceType =
      typeof obj.sliceType === "number" ||
      obj.sliceType === "axial" ||
      obj.sliceType === "coronal" ||
      obj.sliceType === "sagittal" ||
      obj.sliceType === "multiplanar" ||
      obj.sliceType === "render"
        ? obj.sliceType
        : undefined;

    const frame = new NiivueFrameWidget(
      {
        volumes: sanitizeLayers(obj.volumes),
        meshes: sanitizeLayers(obj.meshes),
        sliceType,
        showToolbar: obj.showToolbar !== false,
        compact: true,
      },
      height,
    );
    this._frame = frame;
    this.node.replaceChildren(frame.node);
  }

  override dispose(): void {
    if (this.isDisposed) return;
    this._frame?.dispose();
    this._frame = undefined;
    super.dispose();
  }
}

export const niivueMimeFactory: IRenderMime.IRendererFactory = {
  safe: true,
  mimeTypes: [NIIVUE_MIME],
  defaultRank: 0,
  createRenderer: () => new NiivueMimeWidget(),
};

/**
 * Registers the inline NiiVue MIME renderer on JupyterLab's rendermime registry.
 */
export const niivueMimePlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:niivue-mime",
  description: "Renders inline ipyniivue outputs in Neurodesk notebooks.",
  autoStart: true,
  requires: [IRenderMimeRegistry],
  activate: (_app: JupyterFrontEnd, rendermime: IRenderMimeRegistry) => {
    rendermime.addFactory(niivueMimeFactory, 0);
  },
};
