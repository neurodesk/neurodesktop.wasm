import type { GlobalFmriQcResult, PowerFdResult, RobustWindowRange, RoiStats, VolumeHistogramResult, VoxelTimeSeries } from "./analysis.ts";
import type { NiivueSceneBookmark } from "./atlas.ts";
import type { ClusterTableResult, ClusterTailMode } from "./clusters.ts";
import type { DwiInspectionResult } from "./dwi.ts";
import type { NiivueHostIO } from "./host-io.ts";
import type { RegistrationQcMetrics } from "./regqc-metrics.ts";
import type { CrosshairSyncBus } from "./sync.ts";
import { createNiivueViewer, type ClusterMaskSaveResult, type NiivueController, type NiivueLayerSpec, type NiivueOpenSpec, type NiivueState } from "./view.ts";
import "./style.css";

interface BridgeLike extends Partial<CrosshairSyncBus> {
  read(path: string): Promise<Uint8Array>;
  blob?(path: string): Promise<Blob>;
  stat?(path: string): Promise<{ size: number }>;
  write?(path: string, bytes: Uint8Array): Promise<void>;
  commitStagedMemoryFiles?(
    files: Array<{ path: string; bytes: Uint8Array }>,
    preconditions?: Array<{ path: string; existed: boolean }>,
  ): Promise<string[]>;
  mkdir?(path: string): Promise<void>;
  unique?(dir: string, name: string): Promise<string>;
  outputPathFor?(wantedPath: string): { path: string; redirected: boolean; mountName?: string };
  memoryOutputPathFor?(wantedPath: string): { path: string; redirected: boolean; mountName?: string };
  list(path: string): Promise<{ name: string; path: string; dir: boolean }[]>;
  runNiimathQuickOp?(
    srcPath: string,
    op: "smooth2mm" | "otsuMask" | "inm1000",
  ): Promise<{ op: string; inputPath: string; outputPath: string; bytes: number; colormap: string; opacity: number }>;
}

function findBridge(): BridgeLike | undefined {
  let win: Window | null = window;
  for (let depth = 0; depth < 6 && win; depth++) {
    try {
      const candidate = (win as unknown as { __neurodesk?: BridgeLike }).__neurodesk;
      if (candidate && typeof candidate.read === "function") return candidate;
      if (win === win.parent) break;
      win = win.parent;
    } catch {
      break;
    }
  }
  return undefined;
}

const root = document.getElementById("app") ?? document.body;
let controller: NiivueController | undefined;
let unsubscribeControllerState: (() => void) | undefined;
const stateListeners = new Set<(state: NiivueState) => void>();

function open(spec: NiivueOpenSpec, customIo?: NiivueHostIO): void {
  unsubscribeControllerState?.();
  unsubscribeControllerState = undefined;
  controller?.dispose();
  controller = undefined;
  const bridge = findBridge();
  const io: NiivueHostIO = customIo ?? {
    readFile: async (path: string) => {
      if (!bridge) throw new Error("Neurodesk workspace bridge is not available.");
      return bridge.read(path);
    },
    readBlob: bridge?.blob ? (path: string) => bridge.blob!(path) : undefined,
    statFile: bridge?.stat ? (path: string) => bridge.stat!(path) : undefined,
    writeFile: bridge?.write
      ? async (path: string, bytes: Uint8Array) => {
          const target = bridge.outputPathFor ? bridge.outputPathFor(path).path : path;
          if (bridge.mkdir && target.includes("/")) {
            const parts = target.split("/").slice(0, -1);
            let cur = "";
            for (const part of parts) {
              if (!part) continue;
              cur = cur ? `${cur}/${part}` : part;
              try {
                await bridge.mkdir(cur);
              } catch {
                // Directory already exists or read-only parent handled by write below
              }
            }
          }
          await bridge.write!(target, bytes);
        }
      : undefined,
    commitMemoryFile: bridge?.commitStagedMemoryFiles
      ? async (path: string, bytes: Uint8Array) => {
          const mapper = bridge.memoryOutputPathFor ?? bridge.outputPathFor;
          const mapped = mapper ? mapper(path) : { path, redirected: false };
          if (mapped.redirected) {
            throw new Error(`Refusing to write into mounted host folder "${mapped.mountName ?? path.split("/")[0]}".`);
          }
          await bridge.commitStagedMemoryFiles!(
            [{ path: mapped.path, bytes }],
            [{ path: mapped.path, existed: false }],
          );
        }
      : undefined,
    outputPathFor: bridge?.outputPathFor ? (wanted: string) => bridge.outputPathFor!(wanted) : undefined,
    memoryOutputPathFor: bridge?.memoryOutputPathFor
      ? (wanted: string) => bridge.memoryOutputPathFor!(wanted)
      : undefined,
    uniquePath: bridge?.unique
      ? (dir: string, name: string) => {
          const mapped = bridge.outputPathFor ? bridge.outputPathFor(dir ? `${dir}/${name}` : name) : { path: dir ? `${dir}/${name}` : name, redirected: false };
          if (mapped.redirected) {
            const slash = mapped.path.lastIndexOf("/");
            const nextDir = slash > 0 ? mapped.path.slice(0, slash) : "";
            const nextName = slash >= 0 ? mapped.path.slice(slash + 1) : mapped.path;
            return bridge.unique!(nextDir, nextName);
          }
          return bridge.unique!(dir, name);
        }
      : undefined,
    listFiles: bridge ? (dir: string) => bridge.list(dir) : undefined,
    runNiimathQuickOp: bridge?.runNiimathQuickOp
      ? (srcPath, op) => bridge.runNiimathQuickOp!(srcPath, op)
      : undefined,
    syncBus:
      bridge?.subscribeCrosshair && bridge?.broadcastCrosshair
        ? {
            subscribeCrosshair: (l) => bridge.subscribeCrosshair!(l),
            broadcastCrosshair: (m) => bridge.broadcastCrosshair!(m),
          }
        : undefined,
  };
  controller = createNiivueViewer(root, spec, io);
  unsubscribeControllerState = controller.subscribeState((snap) => {
    for (const listener of [...stateListeners]) {
      try {
        listener(snap);
      } catch {}
    }
  });
}

function dispose(): void {
  unsubscribeControllerState?.();
  unsubscribeControllerState = undefined;
  controller?.dispose();
  controller = undefined;
  stateListeners.clear();
}

function subscribeState(listener: (state: NiivueState) => void): () => void {
  stateListeners.add(listener);
  if (controller) {
    const snap = controller.state();
    if (snap.ready) {
      try {
        listener(snap);
      } catch {}
    }
  }
  return () => {
    stateListeners.delete(listener);
  };
}

function state(): NiivueState {
  return controller?.state() ?? {
    ready: false,
    volumes: 0,
    meshes: 0,
    activeLayer: -1,
    colormap: "gray",
    sliceType: 3,
    crosshair: "",
    hasDrawing: false,
    drawingRevision: 0,
    crosshairSynced: false,
    drawingEnabled: false,
    penValue: 1,
    frame4D: 0,
    totalFrames4D: 1,
  };
}

declare global {
  interface Window {
    ndViewer?: {
      open: (spec: NiivueOpenSpec, customIo?: NiivueHostIO) => void;
      dispose: () => void;
      state: () => NiivueState;
      subscribeState: (listener: (state: NiivueState) => void) => () => void;
      resize: () => void;
      setSliceType: (kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render") => void;
      setColormap: (colormap: string) => void;
      setOpacity: (opacity: number) => void;
      setActiveLayer: (index: number) => void;
      setWindowRange: (calMin: number, calMax: number) => void;
      autoWindowRange: () => RobustWindowRange | undefined;
      getVolumeHistogram: () => VolumeHistogramResult | undefined;
      getRegQcMetrics: () => RegistrationQcMetrics | undefined;
      saveRegQcReportPng: () => Promise<{ path: string; bytes: number; metrics?: RegistrationQcMetrics }>;
      computeAtlasVolumetry: () => import("./volumetry.ts").AtlasVolumetryResult | undefined;
      saveAtlasVolumetryTsv: () => Promise<{ path: string; bytes: number; result: import("./volumetry.ts").AtlasVolumetryResult }>;
      addMeshLayerOverlay: (layer: NiivueLayerSpec, meshIndex?: number) => Promise<void>;
      setFrame4D: (frame: number) => void;
      setCinePlayback: (playing: boolean, fps?: number) => void;
      setDrawing: (enabled: boolean, penValue?: number) => void;
      undoDrawing: () => void;
      drawRoiVoxel: (rx: number, ry: number, rz: number, penValue?: number) => void;
      getRoiStats: (label?: number) => RoiStats | undefined;
      getMultiLabelRoiStats: () => RoiStats[];
      runQuickOp: (op: "smooth2mm" | "otsuMask" | "inm1000") => Promise<{ outputPath: string; bytes: number }>;
      getTimeSeries: (voxRAS?: [number, number, number]) => VoxelTimeSeries | undefined;
      computeFmriQc: () => Promise<GlobalFmriQcResult | undefined>;
      computeClusters: (opts: {
        threshold: number;
        tailMode?: ClusterTailMode;
        minVoxels?: number;
        maxClusters?: number;
        layerIndex?: number;
        frame?: number;
      }) => Promise<ClusterTableResult | undefined>;
      applyClusterThresholdToDisplay: () => boolean;
      saveClusterMask: (opts?: { addAsOverlay?: boolean }) => Promise<ClusterMaskSaveResult>;
      getDwiInspection: () => DwiInspectionResult | undefined;
      getMotionQc: () => PowerFdResult | undefined;
      setCrosshairSync: (enabled: boolean) => void;
      setCrosshairMM: (mm: [number, number, number]) => void;
      setVoxel: (voxRAS: [number, number, number]) => void;
      loadLabelAtlas: (atlasPath: string, lutPath?: string) => Promise<{ path: string; lutEntries: number }>;
      clearLabelAtlas: () => void;
      exportSceneBookmark: () => NiivueSceneBookmark;
      saveSceneBookmark: (targetPath?: string) => Promise<string>;
      loadSceneBookmark: (bookmarkPath: string) => Promise<NiivueSceneBookmark>;
      addOverlay: (layer: NiivueLayerSpec) => Promise<void>;
      saveDrawingToWorkspace: (targetPath?: string, opts?: { silent?: boolean }) => Promise<string>;
      exportDrawingBytes: () => Promise<{ bytes: Uint8Array; gzipped: boolean }>;
      runVolumeMath: (opts?: Parameters<NonNullable<NiivueController["runVolumeMath"]>>[0]) => Promise<import("./view-volume-math.ts").VolumeMathRunResult>;
      saveScreenshot: (filename?: string) => void;
    };
  }
}

window.ndViewer = {
  open,
  dispose,
  state,
  subscribeState,
  resize: () => controller?.resize(),
  setSliceType: (kind) => controller?.setSliceType(kind),
  setColormap: (cmap) => controller?.setColormap(cmap),
  setOpacity: (op) => controller?.setOpacity(op),
  setActiveLayer: (idx) => controller?.setActiveLayer(idx),
  setWindowRange: (min, max) => controller?.setWindowRange(min, max),
  autoWindowRange: () => controller?.autoWindowRange(),
  getVolumeHistogram: () => controller?.getVolumeHistogram?.(),
  getRegQcMetrics: () => controller?.getRegQcMetrics?.(),
  saveRegQcReportPng: () => {
    if (!controller?.saveRegQcReportPng) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.saveRegQcReportPng();
  },
  computeAtlasVolumetry: () => controller?.computeAtlasVolumetry?.(),
  saveAtlasVolumetryTsv: () => {
    if (!controller?.saveAtlasVolumetryTsv) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.saveAtlasVolumetryTsv();
  },
  addMeshLayerOverlay: (layer, meshIndex) => {
    if (!controller?.addMeshLayerOverlay) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.addMeshLayerOverlay(layer, meshIndex);
  },
  setFrame4D: (frame) => controller?.setFrame4D(frame),
  setCinePlayback: (playing, fps) => controller?.setCinePlayback(playing, fps),
  setDrawing: (enabled, pen) => controller?.setDrawing(enabled, pen),
  undoDrawing: () => controller?.undoDrawing(),
  drawRoiVoxel: (rx, ry, rz, pen) => controller?.drawRoiVoxel(rx, ry, rz, pen),
  getRoiStats: (label) => controller?.getRoiStats(label),
  getMultiLabelRoiStats: () => controller?.getMultiLabelRoiStats() ?? [],
  runQuickOp: (op) => {
    if (!controller) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.runQuickOp(op);
  },
  getTimeSeries: (vox) => controller?.getTimeSeries(vox),
  computeFmriQc: () => {
    if (!controller) return Promise.resolve(undefined);
    return controller.computeFmriQc();
  },
  computeClusters: (opts) => {
    if (!controller) return Promise.resolve(undefined);
    return controller.computeClusters(opts);
  },
  applyClusterThresholdToDisplay: () => controller?.applyClusterThresholdToDisplay() ?? false,
  saveClusterMask: (opts) => {
    if (!controller) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.saveClusterMask(opts);
  },
  getDwiInspection: () => controller?.getDwiInspection(),
  getMotionQc: () => controller?.getMotionQc(),
  setCrosshairSync: (enabled) => controller?.setCrosshairSync(enabled),
  setCrosshairMM: (mm) => controller?.setCrosshairMM(mm),
  setVoxel: (vox) => controller?.setVoxel(vox),
  loadLabelAtlas: (atlasPath, lutPath) => {
    if (!controller) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.loadLabelAtlas(atlasPath, lutPath);
  },
  clearLabelAtlas: () => controller?.clearLabelAtlas(),
  exportSceneBookmark: () => {
    if (!controller) throw new Error("Viewer is not initialized.");
    return controller.exportSceneBookmark();
  },
  saveSceneBookmark: (targetPath) => {
    if (!controller) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.saveSceneBookmark(targetPath);
  },
  loadSceneBookmark: (bookmarkPath) => {
    if (!controller) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.loadSceneBookmark(bookmarkPath);
  },
  addOverlay: (layer) => {
    if (!controller) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.addOverlay(layer);
  },
  saveDrawingToWorkspace: (path, opts) => {
    if (!controller) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.saveDrawingToWorkspace(path, opts);
  },
  exportDrawingBytes: () => {
    if (!controller) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.exportDrawingBytes();
  },
  runVolumeMath: (opts?: Parameters<NonNullable<NiivueController["runVolumeMath"]>>[0]) => {
    if (!controller?.runVolumeMath) return Promise.reject(new Error("Viewer is not initialized."));
    return controller.runVolumeMath(opts);
  },
  saveScreenshot: (fn) => controller?.saveScreenshot(fn),
};

window.addEventListener("pagehide", dispose);

// Support direct `?path=...` initial loading when embedded by file viewers.
const params = new URLSearchParams(location.search);
const initialPath = params.get("path");
if (initialPath) {
  open({
    volumes: [{ path: initialPath }],
    showToolbar: params.get("toolbar") !== "0",
    compact: params.get("compact") === "1",
  });
}
