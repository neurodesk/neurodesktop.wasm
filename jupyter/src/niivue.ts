import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICommandPalette, MainAreaWidget, ToolbarButton } from "@jupyterlab/apputils";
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
import { DRIVE_NAME, getBridge } from "./bridge.ts";
import { CMD_COMPARE_IN_NIIVUE, CMD_OPEN_IN_WEBAPP, CMD_OPEN_TOOL_FORMS } from "./command-ids.ts";

export const NIIVUE_MIME = "application/vnd.neurodesk.niivue+json";
const FACTORY_NAME = "NiiVue";
const MODEL_NAME = "neurodesk-niivue-model";
const OPEN_CMD = "neurodesk:open-in-niivue";
const VIEWER_ID_RE = /^[a-z0-9]{8,32}$/;
const SIDECAR_DIR = ".neurodesk-niivue";
const SYNC_DEBOUNCE_MS = 250;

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
  regQcMode?: "blend" | "wipe" | "checkerboard" | "blink";
  showToolbar?: boolean;
  compact?: boolean;
  height?: number;
}

export interface NiivueViewerState {
  ready: boolean;
  error?: string;
  volumes: number;
  meshes: number;
  activeLayer: number;
  colormap: string;
  sliceType: number;
  crosshair: string;
  crosshairMM?: [number, number, number];
  crosshairVox?: [number, number, number];
  crosshairIjk?: [number, number, number];
  calMin?: number;
  calMax?: number;
  hasDrawing: boolean;
  drawingRevision: number;
  backgroundPath?: string;
  lastSavedRoi?: { maskPath: string; backgroundPath: string };
  frame4D: number;
  totalFrames4D: number;
}

interface ViewerWindow extends Window {
  ndViewer?: {
    open: (spec: NiivueOpenSpec) => void;
    dispose: () => void;
    resize: () => void;
    state: () => NiivueViewerState;
    subscribeState: (listener: (state: NiivueViewerState) => void) => () => void;
    exportDrawingBytes: () => Promise<{ bytes: Uint8Array; gzipped: boolean }>;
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
  private _onReady?: (win: ViewerWindow) => void;

  constructor(spec?: NiivueOpenSpec, height?: number, onReady?: (win: ViewerWindow) => void) {
    super();
    this._onReady = onReady;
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
      if (this.isDisposed) return;
      if (this._pendingSpec) {
        this._openInFrame(this._pendingSpec);
      }
      const win = this._iframe.contentWindow as ViewerWindow | null;
      if (win && this._onReady) {
        try {
          this._onReady(win);
        } catch {}
      }
    });
    this._iframe = iframe;
    this.node.appendChild(iframe);
    if (spec) this.openSpec(spec);
  }

  viewerWindow(): ViewerWindow | null {
    return this._iframe.contentWindow as ViewerWindow | null;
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
    let lastRoi: { maskPath: string; backgroundPath: string } | undefined;
    let unsubscribeRoi: (() => void) | undefined;

    const measureRoiBtn = new ToolbarButton({
      label: "Measure ROI (fslstats)",
      tooltip: "Save an ROI mask first, then open FSL fslstats prefilled with this scan and saved ROI mask",
      enabled: false,
      onClick: () => {
        if (!lastRoi || lastRoi.maskPath.startsWith(".neurodesk-niivue/")) return;
        void this._commands.execute(CMD_OPEN_TOOL_FORMS, {
          tool: "fsl-fslstats",
          inputs: {
            input: lastRoi.backgroundPath,
            mask: lastRoi.maskPath,
          },
        });
      },
    });

    const content = new NiivueFrameWidget(undefined, undefined, (win) => {
      unsubscribeRoi?.();
      unsubscribeRoi = win.ndViewer?.subscribeState((st) => {
        const roi = st.lastSavedRoi;
        if (roi && roi.backgroundPath && roi.maskPath && !roi.maskPath.startsWith(".neurodesk-niivue/")) {
          lastRoi = roi;
          measureRoiBtn.enabled = true;
          measureRoiBtn.node.title = `Measure /data/${roi.backgroundPath} inside /data/${roi.maskPath} with fslstats`;
        } else {
          lastRoi = undefined;
          measureRoiBtn.enabled = false;
        }
      });
    });
    const widget = new DocumentWidget({ content, context });
    widget.disposed.connect(() => {
      unsubscribeRoi?.();
      unsubscribeRoi = undefined;
    });
    widget.toolbar.addItem("measure-roi-fslstats", measureRoiBtn);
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
      lastRoi = undefined;
      measureRoiBtn.enabled = false;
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

    commands.addCommand(CMD_COMPARE_IN_NIIVUE, {
      label: "Compare Volumes in NiiVue Registration QC",
      caption: "Open two neuroimaging volumes in NiiVue Registration QC mode",
      execute: (args) => {
        const basePath = typeof args.basePath === "string" ? stripDrivePrefix(args.basePath).replace(/^\/+/, "") : "";
        const overlayPath = typeof args.overlayPath === "string" ? stripDrivePrefix(args.overlayPath).replace(/^\/+/, "") : "";
        if (!basePath || !overlayPath) return;
        const rawMode = typeof args.mode === "string" ? args.mode : "wipe";
        const regQcMode: "blend" | "wipe" | "checkerboard" | "blink" =
          rawMode === "wipe" || rawMode === "checkerboard" || rawMode === "blink" || rawMode === "blend"
            ? rawMode
            : "wipe";
        const colormap = typeof args.colormap === "string" && args.colormap.trim() ? args.colormap.trim() : "hot";
        const content = new NiivueFrameWidget({
          volumes: [
            { path: basePath, colormap: "gray", opacity: 1 },
            { path: overlayPath, colormap, opacity: 0.7 },
          ],
          regQcMode,
          showToolbar: true,
        });
        const widget = new MainAreaWidget({ content });
        const baseName = basePath.split("/").pop() || basePath;
        const overlayName = overlayPath.split("/").pop() || overlayPath;
        widget.title.label = `RegQC: ${baseName} vs ${overlayName}`;
        widget.title.closable = true;
        app.shell.add(widget, "main");
        app.shell.activateById(widget.id);
      },
    });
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
 *
 * When a valid `viewerId` is present, publishes coalesced viewer state snapshots (and any drawn
 * ROI mask) to `.neurodesk-niivue/<viewerId>.json` so subsequent Python cells (Pyodide or
 * Container kernel) can read `nv.get_crosshair()`, `nv.get_window()`, `nv.get_frame()`, and
 * `nv.get_roi_data()`. Automatic workspace writes are gated on `model.trusted === true` (or an
 * explicit click on "Sync to Python") because `niivueMimeFactory` is marked `safe: true`.
 */
class NiivueMimeWidget extends Widget implements IRenderMime.IRenderer {
  private _frame: NiivueFrameWidget | undefined;
  private _unsubscribeState: (() => void) | undefined;
  private _syncTimer: ReturnType<typeof setTimeout> | undefined;
  private _syncQueue: Promise<void> = Promise.resolve();
  private _pendingState: NiivueViewerState | undefined;
  private _renderGen = 0;
  private _syncAllowed = false;
  private _gitignoreWritten = false;
  private _lastSyncedDrawingRev = -1;
  private _lastRoiPath: string | undefined;
  private _roiSeq = 0;
  private readonly _rendererNonce = Math.random().toString(36).slice(2, 8) || "r0";
  private _statusEl: HTMLSpanElement | undefined;

  constructor() {
    super();
    this.addClass("nd-niivue-mime");
    this.node.style.width = "100%";
  }

  private _cleanupBridge(): void {
    this._renderGen += 1;
    if (this._syncTimer !== undefined) {
      clearTimeout(this._syncTimer);
      this._syncTimer = undefined;
    }
    this._unsubscribeState?.();
    this._unsubscribeState = undefined;
    this._pendingState = undefined;
    this._syncAllowed = false;
    this._gitignoreWritten = false;
    this._lastSyncedDrawingRev = -1;
    this._lastRoiPath = undefined;
    this._roiSeq = 0;
    this._statusEl = undefined;
  }

  private _setStatus(text: string): void {
    if (this._statusEl && !this.isDisposed) {
      this._statusEl.textContent = text;
    }
  }

  private _scheduleSync(viewerId: string, state: NiivueViewerState, immediate: boolean): void {
    if (this.isDisposed || !this._syncAllowed || !state.ready) return;
    this._pendingState = state;
    if (this._syncTimer !== undefined) {
      clearTimeout(this._syncTimer);
      this._syncTimer = undefined;
    }
    const gen = this._renderGen;
    const run = () => {
      if (this.isDisposed || gen !== this._renderGen) return;
      const snap = this._pendingState;
      if (!snap) return;
      this._pendingState = undefined;
      this._syncQueue = this._syncQueue
        .then(() => this._flushSnapshot(viewerId, snap, gen))
        .catch(() => {});
    };
    if (immediate) {
      run();
    } else {
      this._syncTimer = setTimeout(() => {
        this._syncTimer = undefined;
        run();
      }, SYNC_DEBOUNCE_MS);
    }
  }

  private async _flushSnapshot(
    viewerId: string,
    state: NiivueViewerState,
    gen: number,
  ): Promise<void> {
    if (this.isDisposed || gen !== this._renderGen || !state.ready) return;
    const bridge = getBridge();
    if (!bridge) return;

    const enc = new TextEncoder();
    if (!this._gitignoreWritten) {
      try {
        await bridge.writeNiivueSidecar(`${SIDECAR_DIR}/.gitignore`, enc.encode("*\n"));
        if (this.isDisposed || gen !== this._renderGen) return;
        this._gitignoreWritten = true;
      } catch {
        if (!this.isDisposed && gen === this._renderGen) {
          this._setStatus(`Python sync unavailable (${viewerId})`);
        }
        return;
      }
    }

    if (this.isDisposed || gen !== this._renderGen) return;

    const prevRoiPath = this._lastRoiPath;
    let nextRoiPath = prevRoiPath;
    let newlyWrittenRoiPath: string | undefined;
    let nextSeq = this._roiSeq;
    let nextSyncedDrawingRev = this._lastSyncedDrawingRev;

    if (state.hasDrawing) {
      if (state.drawingRevision !== this._lastSyncedDrawingRev) {
        const win = this._frame?.viewerWindow();
        if (win?.ndViewer) {
          try {
            const exported = await win.ndViewer.exportDrawingBytes();
            if (this.isDisposed || gen !== this._renderGen) return;
            nextSeq = this._roiSeq + 1;
            const ext = exported.gzipped ? ".nii.gz" : ".nii";
            const candidatePath = `${SIDECAR_DIR}/${viewerId}.${this._rendererNonce}.roi.${nextSeq}${ext}`;
            await bridge.writeNiivueSidecar(candidatePath, exported.bytes);
            if (this.isDisposed || gen !== this._renderGen) {
              void bridge.removeNiivueSidecar(candidatePath).catch(() => {});
              return;
            }
            newlyWrittenRoiPath = candidatePath;
            nextRoiPath = candidatePath;
            nextSyncedDrawingRev = state.drawingRevision;
          } catch {
            // Keep prior committed roiPath if drawing export fails mid-stroke.
          }
        }
      }
    } else {
      nextRoiPath = undefined;
      nextSyncedDrawingRev = state.drawingRevision;
    }

    if (this.isDisposed || gen !== this._renderGen) {
      if (newlyWrittenRoiPath) {
        void bridge.removeNiivueSidecar(newlyWrittenRoiPath).catch(() => {});
      }
      return;
    }

    const payload = {
      version: 1,
      viewerId,
      updatedAt: new Date().toISOString(),
      ready: state.ready,
      volumes: state.volumes,
      meshes: state.meshes,
      activeLayer: state.activeLayer,
      colormap: state.colormap,
      sliceType: state.sliceType,
      crosshairMM: state.crosshairMM ?? null,
      crosshairVox: state.crosshairVox ?? null,
      crosshairIjk: state.crosshairIjk ?? null,
      calMin: state.calMin ?? null,
      calMax: state.calMax ?? null,
      frame4D: state.frame4D,
      totalFrames4D: state.totalFrames4D,
      hasDrawing: state.hasDrawing,
      roiPath: nextRoiPath ?? null,
      backgroundPath: state.backgroundPath ?? null,
    };

    try {
      await bridge.writeNiivueSidecar(
        `${SIDECAR_DIR}/${viewerId}.json`,
        enc.encode(`${JSON.stringify(payload, null, 2)}\n`),
      );
      if (this.isDisposed || gen !== this._renderGen) {
        return;
      }
      // Publish-before-delete: commit bookkeeping and delete predecessor ONLY after JSON succeeds!
      this._roiSeq = nextSeq;
      this._lastRoiPath = nextRoiPath;
      this._lastSyncedDrawingRev = nextSyncedDrawingRev;
      if (prevRoiPath && prevRoiPath !== nextRoiPath) {
        void bridge.removeNiivueSidecar(prevRoiPath).catch(() => {});
      }
      const roiTag = nextRoiPath ? " + ROI" : "";
      this._setStatus(`Synced to Python (${viewerId}${roiTag})`);
    } catch {
      // JSON publish failed: clean up the unreferenced new ROI so the old snapshot stays intact.
      if (newlyWrittenRoiPath) {
        void bridge.removeNiivueSidecar(newlyWrittenRoiPath).catch(() => {});
      }
      if (!this.isDisposed && gen === this._renderGen) {
        this._setStatus(`Python sync failed (${viewerId})`);
      }
    }
  }

  async renderModel(model: IRenderMime.IMimeModel): Promise<void> {
    this._cleanupBridge();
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
    const rawViewerId = typeof obj.viewerId === "string" ? obj.viewerId.trim() : "";
    const viewerId = VIEWER_ID_RE.test(rawViewerId) ? rawViewerId : undefined;
    const sliceType =
      typeof obj.sliceType === "number" ||
      obj.sliceType === "axial" ||
      obj.sliceType === "coronal" ||
      obj.sliceType === "sagittal" ||
      obj.sliceType === "multiplanar" ||
      obj.sliceType === "render"
        ? obj.sliceType
        : undefined;

    const gen = this._renderGen;
    this._syncAllowed = Boolean(viewerId && model.trusted);
    let sawFirstReady = false;

    const frame = new NiivueFrameWidget(
      {
        volumes: sanitizeLayers(obj.volumes),
        meshes: sanitizeLayers(obj.meshes),
        sliceType,
        showToolbar: obj.showToolbar !== false,
        compact: true,
      },
      height,
      (win) => {
        if (this.isDisposed || gen !== this._renderGen || !viewerId || !win.ndViewer) return;
        this._unsubscribeState?.();
        this._unsubscribeState = win.ndViewer.subscribeState((state) => {
          if (this.isDisposed || gen !== this._renderGen || !state.ready) return;
          const isFirst = !sawFirstReady;
          sawFirstReady = true;
          this._scheduleSync(viewerId, state, isFirst);
        });
      },
    );
    this._frame = frame;

    if (viewerId) {
      const bar = document.createElement("div");
      bar.className = "nd-niivue-bridge-bar";
      bar.style.display = "flex";
      bar.style.alignItems = "center";
      bar.style.justifyContent = "space-between";
      bar.style.gap = "8px";
      bar.style.padding = "4px 8px";
      bar.style.fontSize = "11px";
      bar.style.background = "#181a20";
      bar.style.color = "#b8c0cc";
      bar.style.borderTop = "1px solid #2b2f3a";

      const status = document.createElement("span");
      status.textContent = this._syncAllowed
        ? `Python bridge ready (${viewerId})`
        : `Untrusted output — click Sync to Python to share viewer state (${viewerId})`;
      this._statusEl = status;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Sync to Python";
      btn.dataset.ndNiivueSync = viewerId;
      btn.style.fontSize = "11px";
      btn.style.padding = "2px 8px";
      btn.style.borderRadius = "4px";
      btn.style.border = "1px solid #3c4252";
      btn.style.background = "#232734";
      btn.style.color = "#e6ebf5";
      btn.style.cursor = "pointer";
      btn.addEventListener("click", () => {
        if (this.isDisposed || gen !== this._renderGen) return;
        this._syncAllowed = true;
        const win = this._frame?.viewerWindow();
        const st = win?.ndViewer?.state();
        if (st?.ready) {
          this._setStatus(`Syncing (${viewerId})…`);
          this._scheduleSync(viewerId, st, true);
        } else {
          this._setStatus(`Waiting for viewer (${viewerId})…`);
        }
      });

      bar.append(status, btn);
      this.node.replaceChildren(frame.node, bar);
    } else {
      this.node.replaceChildren(frame.node);
    }
  }

  override dispose(): void {
    if (this.isDisposed) return;
    this._cleanupBridge();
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
