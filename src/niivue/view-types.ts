import { SLICE_TYPE } from "@niivue/niivue";
import type {
  GlobalFmriQcResult,
  PowerFdResult,
  RobustWindowRange,
  RoiStats,
  VoxelTimeSeries,
} from "./analysis.ts";
import type { AtlasLookupResult, FiberColorMode, MeshShaderName, NiivueSceneBookmark } from "./atlas.ts";
import type { BrainMaskSaveResult } from "./brain-mask.ts";
import type { ClusterTableResult, ClusterTailMode } from "./clusters.ts";
import type { DwiInspectionResult } from "./dwi.ts";

export type RegQcMode = "blend" | "wipe" | "checkerboard" | "blink";
export type ClipPlaneTuple = [number, number, number];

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
  regQcMode?: RegQcMode;
  showToolbar?: boolean;
  compact?: boolean;
}

export interface NiivueState {
  ready: boolean;
  error?: string;
  volumes: number;
  meshes: number;
  activeLayer: number;
  activeMesh?: number;
  meshShader?: MeshShaderName;
  meshOpacity?: number;
  fiberRadius?: number;
  fiberColor?: string;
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
  crosshairSynced: boolean;
  drawingEnabled: boolean;
  penValue: number;
  frame4D: number;
  totalFrames4D: number;
  cinePlaying?: boolean;
  cineFps?: number;
  coordinateSpace?: "MNI" | "World (mm)";
  atlasPath?: string;
  atlasHit?: AtlasLookupResult;
  atlasMismatch?: string;
  dwiInspection?: DwiInspectionResult;
  motionQc?: PowerFdResult;
  fmriQc?: GlobalFmriQcResult;
  clusters?: ClusterTableResult;
  regQcMode?: RegQcMode;
  regQcWipe?: number;
  regQcTiles?: number;
  clipPlane?: ClipPlaneTuple;
}

export interface ClusterMaskSaveResult {
  niftiPath: string;
  tsvPath: string;
  labeledClusters: number;
  totalClusters: number;
  truncated: boolean;
  exceedsCohortLabelCap: boolean;
  geometryPreservedFromRawHeader: boolean;
  tsvSaved: boolean;
  addedAsOverlay: boolean;
  warnings: string[];
}

export interface VolumeMathRunResult {
  path: string;
  bytes: number;
  op: import("./volume-math.ts").VolumeMathOp;
  datatype: "int16" | "float32";
  nonzeroVoxels: number;
  nonzeroVolumeMl: number;
  min: number;
  max: number;
  addedAsOverlay: boolean;
}

export interface NiivueController {
  element: HTMLElement;
  resize: () => void;
  dispose: () => void;
  state: () => NiivueState;
  subscribeState: (listener: (state: NiivueState) => void) => () => void;
  setSliceType: (kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render") => void;
  setColormap: (colormap: string) => void;
  setOpacity: (opacity: number) => void;
  setActiveLayer: (index: number) => void;
  setWindowRange: (calMin: number, calMax: number) => void;
  autoWindowRange: () => RobustWindowRange | undefined;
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
  saveDrawingToWorkspace: (targetPath?: string, opts?: { silent?: boolean }) => Promise<string>;
  exportDrawingBytes: () => Promise<{ bytes: Uint8Array; gzipped: boolean }>;
  addOverlay: (layer: NiivueLayerSpec) => Promise<void>;
  addMeshOverlay: (layer: NiivueLayerSpec) => Promise<void>;
  addMeshLayerOverlay?: (layer: NiivueLayerSpec, meshIndex?: number) => Promise<void>;
  setMeshOpacity: (opacity: number, meshIndex?: number) => void;
  setMeshShader: (shader: MeshShaderName, meshIndex?: number) => void;
  setFiberRadius: (radius: number, meshIndex?: number) => void;
  setFiberColor: (mode: FiberColorMode, meshIndex?: number) => void;
  setRegQcMode: (mode: RegQcMode, opts?: { wipeFraction?: number; checkerTiles?: number }) => void;
  getRegQcMetrics?: () => import("./regqc-metrics.ts").RegistrationQcMetrics | undefined;
  saveRegQcReportPng?: () => Promise<{ path: string; bytes: number; metrics?: import("./regqc-metrics.ts").RegistrationQcMetrics }>;
  getVolumeHistogram?: () => import("./analysis.ts").VolumeHistogramResult | undefined;
  setClipPlane: (clipPlane: ClipPlaneTuple | undefined) => void;
  computeBrainMask: (opts?: { addAsOverlay?: boolean }) => Promise<BrainMaskSaveResult>;
  computeAtlasVolumetry?: () => import("./volumetry.ts").AtlasVolumetryResult | undefined;
  saveAtlasVolumetryTsv?: () => Promise<{ path: string; bytes: number; result: import("./volumetry.ts").AtlasVolumetryResult }>;
  runVolumeMath?: (opts?: {
    op?: import("./volume-math.ts").VolumeMathOp;
    minThreshold?: number;
    maxThreshold?: number;
    radius?: number;
    addAsOverlay?: boolean;
  }) => Promise<VolumeMathRunResult>;
  saveScreenshot: (filename?: string) => void;
}

export const COLORMAPS = [
  "gray", "hot", "cool", "winter", "warm", "plasma", "viridis", "red", "green", "blue", "redyell",
];

export function resolveSliceType(kind: NiivueOpenSpec["sliceType"], hasOnlyMeshes: boolean): number {
  if (typeof kind === "number") return kind;
  switch (kind) {
    case "axial": return SLICE_TYPE.AXIAL;
    case "coronal": return SLICE_TYPE.CORONAL;
    case "sagittal": return SLICE_TYPE.SAGITTAL;
    case "render": return SLICE_TYPE.RENDER;
    case "multiplanar": return SLICE_TYPE.MULTIPLANAR;
    default: return hasOnlyMeshes ? SLICE_TYPE.RENDER : SLICE_TYPE.MULTIPLANAR;
  }
}
