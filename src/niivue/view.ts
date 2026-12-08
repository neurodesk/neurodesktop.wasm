import { Niivue, SLICE_TYPE } from "@niivue/niivue";
import {
  computeDrawnRoiStats,
  computeGlobalFmriQcAsync,
  computeMultiLabelRoiStats,
  computeRobustWindowRange,
  computeVoxelTsnr,
  deriveMotionSidecarCandidates,
  formatMotionScrubConfoundsTsv,
  formatMultiLabelRoiCsv,
  inspectMotionSidecarText,
  MAX_MOTION_SIDECAR_BYTES,
  parseRawNiftiScaling,
  rasVoxelToNativeIjk,
  renderDvarsSvg,
  renderPowerFdSvg,
  renderTimeSeriesSvg,
  sampleVoxelTimeSeries,
  spatialUnitToMm,
  updateDvarsSvgCursor,
  updatePowerFdSvgCursor,
  type GlobalFmriQcResult,
  type IntensityScaling,
  type NiiVueVolumeLike,
  type PowerFdResult,
  type RobustWindowRange,
  type RoiStats,
  type VoxelTimeSeries,
} from "./analysis.ts";
import {
  findStatClustersAsync,
  formatClustersCsv,
  type ClusterScanSnapshot,
  type ClusterTableResult,
  type ClusterTailMode,
} from "./clusters.ts";
import {
  allocateClusterDsegPaths,
  computeClusterDisplayParams,
  encodeNifti1LabelVolume,
  formatClusterDsegTsv,
  labelStatClusters,
} from "./cluster-export.ts";
import {
  deriveDwiSidecarPaths,
  inspectDwiSidecars,
  MAX_DWI_SIDECAR_BYTES,
  type DwiInspectionResult,
} from "./dwi.ts";
import {
  checkAtlasSpaceCompatibility,
  coordinateSpaceLabel,
  lookupAtlasLabelAtWorldMm,
  parseAndValidateSceneBookmark,
  parseLabelAtlasNifti,
  parseRawNiftiEffectiveXformCode,
  SCENE_BOOKMARK_SCHEMA_VERSION,
  serializeSceneBookmark,
  type AtlasLookupResult,
  type BackgroundSpaceLike,
  type LoadedLabelAtlas,
  type NiivueSceneBookmark,
} from "./atlas.ts";
import { isMeshFile, isVolumeFile } from "./formats.ts";
import { CrosshairSyncController, type CrosshairSyncBus } from "./sync.ts";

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
}

export interface NiivueHostIO {
  readFile: (path: string) => Promise<Uint8Array>;
  statFile?: (path: string) => Promise<{ size: number }>;
  writeFile?: (path: string, bytes: Uint8Array) => Promise<void>;
  uniquePath?: (dir: string, name: string) => Promise<string>;
  listFiles?: (dir: string) => Promise<{ name: string; path: string; dir: boolean }[]>;
  runNiimathQuickOp?: (
    srcPath: string,
    op: "smooth2mm" | "otsuMask" | "inm1000",
  ) => Promise<{ op: string; inputPath: string; outputPath: string; bytes: number; colormap: string; opacity: number }>;
  syncBus?: CrosshairSyncBus;
}

export interface NiivueState {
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
  saveScreenshot: (filename?: string) => void;
}

const COLORMAPS = [
  "gray", "hot", "cool", "winter", "warm", "plasma", "viridis", "red", "green", "blue", "redyell",
];

const LARGE_FILE_WARN_BYTES = 500 * 1024 * 1024;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

function resolveSliceType(kind: NiivueOpenSpec["sliceType"], hasOnlyMeshes: boolean): number {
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

export function normalizeWorkspacePath(raw: string): string {
  let clean = raw.trim();
  if (clean.startsWith("Neurodesk:")) clean = clean.slice("Neurodesk:".length);
  if (clean.startsWith("/data/")) clean = clean.slice("/data/".length);
  else if (clean === "/data") clean = "";
  else if (clean.startsWith("/drive/")) clean = clean.slice("/drive/".length);
  else if (clean === "/drive") clean = "";
  else if (clean.startsWith("/")) {
    throw new Error(`Path "${raw}" is outside /data. Move or save the file in /data to open it in NiiVue.`);
  }
  const parts: string[] = [];
  for (const part of clean.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) throw new Error(`Path escapes workspace: ${raw}`);
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

function validateRemoteUrl(raw: string): string {
  const parsed = new URL(raw, location.href);
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.href;
}

function baseName(pathOrUrl: string): string {
  const clean = pathOrUrl.split("?")[0].split("#")[0];
  return clean.split("/").filter(Boolean).pop() ?? "volume.nii.gz";
}

function isRemoteUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

/**
 * Mounts an interactive NiiVue viewer inside `container` with layer management,
 * window/level range controls, 4D frame scrubbing, and ROI drawing saved back to `/data`.
 */
export function createNiivueViewer(
  container: HTMLElement,
  spec: NiivueOpenSpec,
  io: NiivueHostIO,
): NiivueController {
  const root = document.createElement("div");
  root.className = `nv-root${spec.compact ? " nv-compact" : ""}`;

  const showToolbar = spec.showToolbar !== false;
  let sliceSelect: HTMLSelectElement | undefined;
  let layerSelect: HTMLSelectElement | undefined;
  let visBtn: HTMLButtonElement | undefined;
  let cmapSelect: HTMLSelectElement | undefined;
  let opacityInput: HTMLInputElement | undefined;
  let minInput: HTMLInputElement | undefined;
  let maxInput: HTMLInputElement | undefined;
  let autoWinBtn: HTMLButtonElement | undefined;
  let quickOpSelect: HTMLSelectElement | undefined;
  let frameWrap: HTMLLabelElement | undefined;
  let frameInput: HTMLInputElement | undefined;
  let frameLabel: HTMLSpanElement | undefined;
  let cineBtn: HTMLButtonElement | undefined;
  let cineFpsSelect: HTMLSelectElement | undefined;
  let drawSelect: HTMLSelectElement | undefined;
  let undoBtn: HTMLButtonElement | undefined;
  let saveRoiBtn: HTMLButtonElement | undefined;
  let roiStatsBtn: HTMLButtonElement | undefined;
  let plot4dBtn: HTMLButtonElement | undefined;
  let clustersBtn: HTMLButtonElement | undefined;
  let linkBtn: HTMLButtonElement | undefined;
  let atlasBtn: HTMLButtonElement | undefined;
  let saveSceneBtn: HTMLButtonElement | undefined;
  let loadSceneBtn: HTMLButtonElement | undefined;
  let overlayBtn: HTMLButtonElement | undefined;
  let overlayMenu: HTMLDivElement | undefined;
  let shotBtn: HTMLButtonElement | undefined;
  let bannerEl: HTMLDivElement | undefined;

  if (showToolbar) {
    const bar = document.createElement("div");
    bar.className = "nv-toolbar";

    sliceSelect = document.createElement("select");
    sliceSelect.className = "nv-select";
    sliceSelect.title = "View mode";
    sliceSelect.setAttribute("aria-label", "View mode");
    for (const [val, label] of [
      ["multiplanar", "Multiplanar"],
      ["axial", "Axial"],
      ["coronal", "Coronal"],
      ["sagittal", "Sagittal"],
      ["render", "3D Render"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      sliceSelect.append(opt);
    }
    bar.append(sliceSelect);

    layerSelect = document.createElement("select");
    layerSelect.className = "nv-select nv-layer-select";
    layerSelect.title = "Active volume layer";
    layerSelect.setAttribute("aria-label", "Active layer");
    layerSelect.hidden = true;
    bar.append(layerSelect);

    visBtn = document.createElement("button");
    visBtn.type = "button";
    visBtn.className = "nv-btn";
    visBtn.textContent = "Hide";
    visBtn.title = "Toggle active layer visibility";
    visBtn.hidden = true;
    bar.append(visBtn);

    cmapSelect = document.createElement("select");
    cmapSelect.className = "nv-select";
    cmapSelect.title = "Colormap";
    cmapSelect.setAttribute("aria-label", "Colormap");
    for (const cmap of COLORMAPS) {
      const opt = document.createElement("option");
      opt.value = cmap;
      opt.textContent = cmap;
      cmapSelect.append(opt);
    }
    bar.append(cmapSelect);

    const opWrap = document.createElement("label");
    opWrap.className = "nv-opacity";
    opWrap.textContent = "Opacity";
    opacityInput = document.createElement("input");
    opacityInput.type = "range";
    opacityInput.min = "0";
    opacityInput.max = "1";
    opacityInput.step = "0.05";
    opacityInput.value = "1";
    opacityInput.title = "Active layer opacity";
    opWrap.append(opacityInput);
    bar.append(opWrap);

    const winWrap = document.createElement("span");
    winWrap.className = "nv-window";
    winWrap.title = "Intensity window (cal_min / cal_max)";
    minInput = document.createElement("input");
    minInput.type = "number";
    minInput.className = "nv-num";
    minInput.placeholder = "min";
    minInput.step = "any";
    minInput.setAttribute("aria-label", "Window min");
    maxInput = document.createElement("input");
    maxInput.type = "number";
    maxInput.className = "nv-num";
    maxInput.placeholder = "max";
    maxInput.step = "any";
    maxInput.setAttribute("aria-label", "Window max");
    autoWinBtn = document.createElement("button");
    autoWinBtn.type = "button";
    autoWinBtn.className = "nv-btn";
    autoWinBtn.textContent = "Auto 2–98%";
    autoWinBtn.title = "Set robust 2nd–98th percentile intensity window (excluding >30% zero background)";
    autoWinBtn.setAttribute("data-testid", "nv-auto-window");
    winWrap.append("Min", minInput, "Max", maxInput, autoWinBtn);
    bar.append(winWrap);

    frameWrap = document.createElement("label");
    frameWrap.className = "nv-opacity";
    frameWrap.hidden = true;
    frameLabel = document.createElement("span");
    frameLabel.textContent = "4D 0/0";
    frameInput = document.createElement("input");
    frameInput.type = "range";
    frameInput.min = "0";
    frameInput.max = "0";
    frameInput.step = "1";
    frameInput.value = "0";
    frameInput.setAttribute("aria-label", "4D Frame");

    cineBtn = document.createElement("button");
    cineBtn.type = "button";
    cineBtn.className = "nv-btn";
    cineBtn.textContent = "Play";
    cineBtn.title = "Play/pause 4D cine loop";
    cineBtn.setAttribute("aria-label", "4D Cine Playback");
    cineBtn.setAttribute("aria-pressed", "false");

    cineFpsSelect = document.createElement("select");
    cineFpsSelect.className = "nv-select";
    cineFpsSelect.title = "4D cine frames per second";
    cineFpsSelect.setAttribute("aria-label", "4D Cine FPS");
    for (const fps of [1, 2, 5, 10]) {
      const opt = new Option(`${fps} fps`, String(fps));
      if (fps === 2) opt.selected = true;
      cineFpsSelect.append(opt);
    }
    frameWrap.append(frameLabel, frameInput, cineBtn, cineFpsSelect);
    bar.append(frameWrap);

    if (io.listFiles) {
      const ovWrap = document.createElement("div");
      ovWrap.className = "nv-overlay-wrap";
      overlayBtn = document.createElement("button");
      overlayBtn.type = "button";
      overlayBtn.className = "nv-btn";
      overlayBtn.textContent = "+ Overlay";
      overlayMenu = document.createElement("div");
      overlayMenu.className = "nv-overlay-menu";
      overlayMenu.hidden = true;
      ovWrap.append(overlayBtn, overlayMenu);
      bar.append(ovWrap);
    }

    drawSelect = document.createElement("select");
    drawSelect.className = "nv-select";
    drawSelect.title = "ROI drawing pen";
    drawSelect.setAttribute("aria-label", "ROI Draw");
    for (const [val, label] of [
      ["off", "Draw: Off"],
      ["1", "Draw: Red (1)"],
      ["2", "Draw: Green (2)"],
      ["3", "Draw: Blue (3)"],
      ["0", "Draw: Erase"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      drawSelect.append(opt);
    }
    bar.append(drawSelect);

    undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "nv-btn";
    undoBtn.textContent = "Undo";
    undoBtn.title = "Undo last ROI stroke";
    undoBtn.hidden = true;
    bar.append(undoBtn);

    if (io.writeFile) {
      saveRoiBtn = document.createElement("button");
      saveRoiBtn.type = "button";
      saveRoiBtn.className = "nv-btn nv-btn-accent";
      saveRoiBtn.textContent = "Save ROI";
      saveRoiBtn.title = "Save drawn ROI mask to /data";
      saveRoiBtn.hidden = true;
      bar.append(saveRoiBtn);
    }

    roiStatsBtn = document.createElement("button");
    roiStatsBtn.type = "button";
    roiStatsBtn.className = "nv-btn";
    roiStatsBtn.textContent = "ROI Stats";
    roiStatsBtn.title = "Show drawn ROI voxel count, physical volume (mm³), and intensity statistics";
    roiStatsBtn.setAttribute("aria-pressed", "false");
    bar.append(roiStatsBtn);

    plot4dBtn = document.createElement("button");
    plot4dBtn.type = "button";
    plot4dBtn.className = "nv-btn";
    plot4dBtn.textContent = "4D Plot";
    plot4dBtn.title = "Plot voxel signal across 4D frames";
    plot4dBtn.setAttribute("aria-pressed", "false");
    plot4dBtn.hidden = true;
    bar.append(plot4dBtn);

    clustersBtn = document.createElement("button");
    clustersBtn.type = "button";
    clustersBtn.className = "nv-btn";
    clustersBtn.textContent = "Clusters";
    clustersBtn.title = "Threshold active scalar layer and list 3D 26-connected cluster peaks";
    clustersBtn.setAttribute("aria-pressed", "false");
    clustersBtn.setAttribute("data-testid", "nv-clusters-btn");
    bar.append(clustersBtn);

    if (io.syncBus) {
      linkBtn = document.createElement("button");
      linkBtn.type = "button";
      linkBtn.className = "nv-btn";
      linkBtn.textContent = "Link";
      linkBtn.title = "Synchronize crosshairs in world-space mm with other linked NiiVue tabs in this session";
      linkBtn.setAttribute("aria-label", "Sync crosshairs");
      linkBtn.setAttribute("aria-pressed", "false");
      bar.append(linkBtn);
    }

    if (io.listFiles) {
      atlasBtn = document.createElement("button");
      atlasBtn.type = "button";
      atlasBtn.className = "nv-btn";
      atlasBtn.textContent = "Atlas";
      atlasBtn.title = "Load or clear a workspace label atlas (.nii/.nii.gz + optional .tsv/.lut)";
      bar.append(atlasBtn);
    }

    if (io.writeFile) {
      saveSceneBtn = document.createElement("button");
      saveSceneBtn.type = "button";
      saveSceneBtn.className = "nv-btn";
      saveSceneBtn.textContent = "Save Scene";
      saveSceneBtn.title = "Save current layers, windowing, and crosshair to a workspace .niivue.json bookmark";
      bar.append(saveSceneBtn);
    }

    if (io.listFiles) {
      loadSceneBtn = document.createElement("button");
      loadSceneBtn.type = "button";
      loadSceneBtn.className = "nv-btn";
      loadSceneBtn.textContent = "Load Scene";
      loadSceneBtn.title = "Restore a workspace .niivue.json scene bookmark";
      bar.append(loadSceneBtn);
    }

    if (io.runNiimathQuickOp) {
      quickOpSelect = document.createElement("select");
      quickOpSelect.className = "nv-select";
      quickOpSelect.title = "Zero-VM WASM niimath quick op on current workspace volume";
      quickOpSelect.setAttribute("aria-label", "WASM Quick Op");
      quickOpSelect.setAttribute("data-testid", "nv-quick-op");
      quickOpSelect.append(
        new Option("WASM Op…", ""),
        new Option("Smooth 2mm", "smooth2mm"),
        new Option("Otsu Mask", "otsuMask"),
        new Option("Intensity Norm (1000)", "inm1000"),
      );
      bar.append(quickOpSelect);
    }

    shotBtn = document.createElement("button");
    shotBtn.type = "button";
    shotBtn.className = "nv-btn";
    shotBtn.textContent = "PNG";
    shotBtn.title = "Download PNG screenshot";
    bar.append(shotBtn);

    root.append(bar);
  }

  const stage = document.createElement("div");
  stage.className = "nv-stage";
  const canvas = document.createElement("canvas");
  canvas.className = "nv-canvas";
  stage.append(canvas);

  bannerEl = document.createElement("div");
  bannerEl.className = "nv-banner";
  bannerEl.hidden = true;
  stage.append(bannerEl);

  root.append(stage);

  const analysisPanel = document.createElement("div");
  analysisPanel.className = "nv-analysis-panel";
  analysisPanel.hidden = true;

  const roiStatsEl = document.createElement("div");
  roiStatsEl.className = "nv-roi-stats";
  roiStatsEl.hidden = true;

  const tsWrap = document.createElement("div");
  tsWrap.className = "nv-ts-wrap";
  tsWrap.hidden = true;
  const tsHeaderRow = document.createElement("div");
  tsHeaderRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;";
  const tsHeader = document.createElement("div");
  tsHeader.className = "nv-ts-header";
  const fmriQcBtn = document.createElement("button");
  fmriQcBtn.type = "button";
  fmriQcBtn.className = "nv-btn";
  fmriQcBtn.textContent = "Compute fMRI QC (tSNR/DVARS)";
  fmriQcBtn.title = "Compute global 4D foreground tSNR and DVARS spike trace on demand";
  fmriQcBtn.setAttribute("data-testid", "nv-fmri-qc-btn");
  tsHeaderRow.append(tsHeader, fmriQcBtn);
  const tsPlotHost = document.createElement("div");
  const tsQcHost = document.createElement("div");
  tsQcHost.className = "nv-ts-qc";
  tsQcHost.setAttribute("data-testid", "nv-fmri-qc-host");
  tsQcHost.hidden = true;
  const tsMotionHost = document.createElement("div");
  tsMotionHost.className = "nv-ts-qc";
  tsMotionHost.setAttribute("data-testid", "nv-motion-fd-host");
  tsMotionHost.hidden = true;
  tsWrap.append(tsHeaderRow, tsPlotHost, tsQcHost, tsMotionHost);

  const dwiBadgeEl = document.createElement("div");
  dwiBadgeEl.className = "nv-roi-stats";
  dwiBadgeEl.setAttribute("data-testid", "nv-dwi-badge");
  dwiBadgeEl.hidden = true;

  const clustersWrap = document.createElement("div");
  clustersWrap.className = "nv-ts-wrap";
  clustersWrap.setAttribute("data-testid", "nv-clusters-panel");
  clustersWrap.hidden = true;
  const clustersCtrlRow = document.createElement("div");
  clustersCtrlRow.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;";
  const clustersThreshLabel = document.createElement("label");
  clustersThreshLabel.textContent = "Thresh ";
  const clustersThreshInput = document.createElement("input");
  clustersThreshInput.type = "number";
  clustersThreshInput.step = "any";
  clustersThreshInput.min = "0.0001";
  clustersThreshInput.value = "2.3";
  clustersThreshInput.className = "nv-win-input";
  clustersThreshInput.style.width = "62px";
  clustersThreshInput.setAttribute("aria-label", "Cluster threshold");
  clustersThreshInput.setAttribute("data-testid", "nv-clusters-thresh");
  clustersThreshLabel.append(clustersThreshInput);

  const clustersTailSelect = document.createElement("select");
  clustersTailSelect.className = "nv-select";
  clustersTailSelect.setAttribute("aria-label", "Cluster tail mode");
  clustersTailSelect.setAttribute("data-testid", "nv-clusters-tail");
  clustersTailSelect.append(
    new Option("Two-sided (±)", "two-sided"),
    new Option("Positive (+)", "positive"),
    new Option("Negative (−)", "negative"),
  );

  const clustersMinLabel = document.createElement("label");
  clustersMinLabel.textContent = "Min vox ";
  const clustersMinInput = document.createElement("input");
  clustersMinInput.type = "number";
  clustersMinInput.min = "1";
  clustersMinInput.step = "1";
  clustersMinInput.value = "5";
  clustersMinInput.className = "nv-win-input";
  clustersMinInput.style.width = "54px";
  clustersMinInput.setAttribute("aria-label", "Minimum cluster extent in voxels");
  clustersMinInput.setAttribute("data-testid", "nv-clusters-min-vox");
  clustersMinLabel.append(clustersMinInput);

  const clustersRunBtn = document.createElement("button");
  clustersRunBtn.type = "button";
  clustersRunBtn.className = "nv-btn";
  clustersRunBtn.textContent = "Find Clusters";
  clustersRunBtn.setAttribute("data-testid", "nv-clusters-run");

  const clustersCsvBtn = document.createElement("button");
  clustersCsvBtn.type = "button";
  clustersCsvBtn.className = "nv-btn";
  clustersCsvBtn.textContent = "CSV";
  clustersCsvBtn.title = "Download cluster peak table as RFC-4180 CSV";
  clustersCsvBtn.setAttribute("data-testid", "nv-clusters-csv");
  clustersCsvBtn.disabled = true;

  const clustersApplyBtn = document.createElement("button");
  clustersApplyBtn.type = "button";
  clustersApplyBtn.className = "nv-btn";
  clustersApplyBtn.textContent = "Apply to Display";
  clustersApplyBtn.title = "Sync active cluster threshold and tail colormap to the scanned layer (below-threshold transparency applies on overlays)";
  clustersApplyBtn.setAttribute("data-testid", "nv-clusters-apply");
  clustersApplyBtn.disabled = true;

  const clustersSaveMaskBtn = document.createElement("button");
  clustersSaveMaskBtn.type = "button";
  clustersSaveMaskBtn.className = "nv-btn";
  clustersSaveMaskBtn.textContent = "Save Mask";
  clustersSaveMaskBtn.title = "Save ranked 1..K INT16 NIfTI-1 cluster parcellation (*_clusters_dseg.nii.gz) + BIDS LUT (*_clusters_dseg.tsv) to /data";
  clustersSaveMaskBtn.setAttribute("data-testid", "nv-clusters-save-mask");
  clustersSaveMaskBtn.disabled = true;

  const clustersOverlayLabel = document.createElement("label");
  clustersOverlayLabel.style.cssText = "display:inline-flex;align-items:center;gap:3px;cursor:pointer;color:#b9c2d3;";
  clustersOverlayLabel.title = "Load the saved cluster mask as a label overlay after saving";
  const clustersOverlayChk = document.createElement("input");
  clustersOverlayChk.type = "checkbox";
  clustersOverlayChk.checked = true;
  clustersOverlayChk.setAttribute("data-testid", "nv-clusters-add-overlay");
  clustersOverlayLabel.append(clustersOverlayChk, "Overlay");

  const clustersSummaryEl = document.createElement("span");
  clustersSummaryEl.className = "nv-ts-header";
  clustersSummaryEl.setAttribute("data-testid", "nv-clusters-summary");
  clustersSummaryEl.textContent = "Set threshold and click Find Clusters (active layer).";

  clustersCtrlRow.append(
    clustersThreshLabel,
    clustersTailSelect,
    clustersMinLabel,
    clustersRunBtn,
    clustersApplyBtn,
    clustersSaveMaskBtn,
    clustersOverlayLabel,
    clustersCsvBtn,
    clustersSummaryEl,
  );
  const clustersTableHost = document.createElement("div");
  clustersTableHost.style.cssText = "max-height:180px;overflow:auto;margin-top:6px;";
  clustersWrap.append(clustersCtrlRow, clustersTableHost);

  analysisPanel.append(dwiBadgeEl, roiStatsEl, tsWrap, clustersWrap);
  root.append(analysisPanel);

  const footer = document.createElement("div");
  footer.className = "nv-footer";
  footer.textContent = "Loading…";
  root.append(footer);

  container.replaceChildren(root);

  let disposed = false;
  let ready = false;
  let errorText: string | undefined;
  let selectedLayer = 0;
  let currentColormap = spec.volumes?.[0]?.colormap ?? "gray";
  let currentSliceType = SLICE_TYPE.MULTIPLANAR;
  let currentCrosshair = "";
  let currentCrosshairMM: [number, number, number] | undefined;
  let currentCrosshairVox: [number, number, number] | undefined;
  let drawingEnabled = false;
  let currentPenValue = 1;
  let hasDrawing = false;
  let drawingRevision = 0;
  let lastSavedRoi: { maskPath: string; backgroundPath: string } | undefined;
  let currentFrame4D = 0;
  let totalFrames4D = 1;
  let cinePlaying = false;
  let cineFps = 2;
  let cineTimer: ReturnType<typeof setTimeout> | undefined;
  let loadedAtlas: LoadedLabelAtlas | undefined;
  let lastAtlasHit: AtlasLookupResult | undefined;
  let lastAtlasMismatch: string | undefined;
  const volumeWorkspacePaths = new Map<string, string>();
  const meshWorkspacePaths = new Map<string, string>();
  const stateListeners = new Set<(state: NiivueState) => void>();
  let showRoiStats = false;
  let showPlot4D = false;
  let showClusters = false;
  let lastClusters: ClusterTableResult | undefined;
  let lastClusterSnapshot: ClusterScanSnapshot | undefined;
  let clustersGen = 0;
  let clustersComputing = false;
  let clustersSaving = false;
  let dwiInspection: DwiInspectionResult | undefined;
  let dwiDetectGen = 0;
  let motionQc: PowerFdResult | undefined;
  let motionDetectGen = 0;
  let savingScrubTsv = false;
  let renderedMotionKey: { bgId: string; qc: PowerFdResult; svg: SVGSVGElement } | undefined;
  const fmriQcCache = new Map<string, GlobalFmriQcResult>();
  let fmriQcGen = 0;
  let fmriQcComputing = false;
  let renderedDvarsKey: { bgId: string; qc: GlobalFmriQcResult; svg: SVGSVGElement } | undefined;
  const savedOpacity = new Map<string, number>();
  const activeUrls = new Set<string>();

  const nv = new Niivue({
    backColor: [0.08, 0.09, 0.11, 1],
    show3Dcrosshair: true,
    dragAndDropEnabled: false,
  });

  function updateAnalysisVisibility(): void {
    roiStatsEl.hidden = !showRoiStats;
    tsWrap.hidden = !showPlot4D;
    clustersWrap.hidden = !showClusters;
    dwiBadgeEl.hidden = !dwiInspection;
    analysisPanel.hidden = !showRoiStats && !showPlot4D && !showClusters && !dwiInspection;
    if (roiStatsBtn) {
      roiStatsBtn.classList.toggle("nv-btn-active", showRoiStats);
      roiStatsBtn.setAttribute("aria-pressed", String(showRoiStats));
    }
    if (plot4dBtn) {
      plot4dBtn.classList.toggle("nv-btn-active", showPlot4D);
      plot4dBtn.setAttribute("aria-pressed", String(showPlot4D));
    }
    if (clustersBtn) {
      clustersBtn.classList.toggle("nv-btn-active", showClusters);
      clustersBtn.setAttribute("aria-pressed", String(showClusters));
    }
    if (!disposed && ready) {
      try { nv.resizeListener(); } catch {}
    }
  }

  const volumeScaling = new Map<string, IntensityScaling>();
  const volumeScalingUnverified = new Set<string>();
  const volumeXformCode = new Map<string, number>();
  const volumeRawHeader = new Map<string, Uint8Array>();

  function isCoord3(val: unknown): val is ArrayLike<number> {
    return (
      val !== null &&
      typeof val === "object" &&
      typeof (val as ArrayLike<number>).length === "number" &&
      (val as ArrayLike<number>).length >= 3 &&
      Number.isFinite((val as ArrayLike<number>)[0]) &&
      Number.isFinite((val as ArrayLike<number>)[1]) &&
      Number.isFinite((val as ArrayLike<number>)[2])
    );
  }

  function bgSpatialScaleMm(): number {
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike | undefined;
    return bg ? spatialUnitToMm(bg.hdr?.xyzt_units) : 1;
  }

  function backgroundFrame4D(): number {
    const bg = nv.volumes[0];
    if (!bg) return 0;
    const frames = Math.max(1, (bg as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
    return Math.max(0, Math.min(nv.getFrame4D(bg.id) || 0, frames - 1));
  }

  function getRoiStats(label?: number): RoiStats | undefined {
    if (disposed || !ready || !nv.volumes.length) return undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const targetLabel = label !== undefined ? label : (currentPenValue > 0 ? currentPenValue : 0);
    return computeDrawnRoiStats(bg, nv.drawBitmap, targetLabel, backgroundFrame4D(), volumeScaling.get(bg.id));
  }

  function getMultiLabelRoiStats(): RoiStats[] {
    if (disposed || !ready || !nv.volumes.length) return [];
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    return computeMultiLabelRoiStats(bg, nv.drawBitmap, backgroundFrame4D(), volumeScaling.get(bg.id));
  }

  function autoWindowRange(): RobustWindowRange | undefined {
    if (disposed || !ready || !nv.volumes.length) return undefined;
    const idx = activeVolumeIndex();
    if (idx < 0) return undefined;
    const vol = nv.volumes[idx] as unknown as NiiVueVolumeLike;
    const frame = Math.max(0, Math.min(nv.getFrame4D(vol.id) || 0, Math.max(1, vol.nFrame4D ?? 1) - 1));
    const range = computeRobustWindowRange(vol, frame, volumeScaling.get(vol.id));
    if (!range) return undefined;
    setWindowRange(range.calMin, range.calMax);
    showBanner(
      `Auto window (2–98%): [${range.calMin.toPrecision(4)}, ${range.calMax.toPrecision(4)}]${range.excludedZeros ? " (bg zeros excluded)" : ""}`,
      false,
      3000,
    );
    return range;
  }

  async function runQuickOp(op: "smooth2mm" | "otsuMask" | "inm1000"): Promise<{ outputPath: string; bytes: number }> {
    if (disposed || !ready || !nv.volumes.length) throw new Error("Viewer is not ready.");
    if (!io.runNiimathQuickOp) throw new Error("WASM niimath quick ops are unavailable in this context.");
    const bgId = nv.volumes[0]?.id;
    const bgPath = bgId ? volumeWorkspacePaths.get(bgId) : undefined;
    if (!bgPath) {
      throw new Error("WASM quick ops require a local /data workspace NIfTI volume (not a remote URL).");
    }
    showBanner(`Running zero-VM WASM niimath (${op}) on /data/${bgPath}…`);
    const res = await io.runNiimathQuickOp(bgPath, op);
    if (disposed) return { outputPath: res.outputPath, bytes: res.bytes };
    await addOverlay({
      path: res.outputPath,
      colormap: res.colormap,
      opacity: res.opacity,
    });
    showBanner(`WASM niimath wrote /data/${res.outputPath} (${(res.bytes / 1024).toFixed(1)} KiB) and loaded overlay.`, false, 5000);
    return { outputPath: res.outputPath, bytes: res.bytes };
  }

  function refreshRoiStatsPanel(): void {
    if (!showRoiStats || disposed || !ready) return;
    const allRows = getMultiLabelRoiStats();
    const bg = nv.volumes[0];
    const bgFrame = backgroundFrame4D();
    const layerTag = nv.volumes.length > 1 && bg?.name ? ` · ${bg.name}` : "";
    roiStatsEl.replaceChildren();
    if (!allRows.length) {
      const lbl = currentPenValue > 0 ? `label ${currentPenValue}` : "any label";
      roiStatsEl.textContent = `ROI (${lbl}${layerTag}, frame ${bgFrame}): no drawn voxels yet`;
      return;
    }

    if (allRows.length === 1) {
      const stats = allRows[0];
      const items = [
        `ROI Label ${stats.label}${layerTag} (frame ${stats.frame})`,
        `voxels: ${stats.voxelCount.toLocaleString()}`,
        `vol: ${stats.volumeMm3.toFixed(2)} mm³`,
      ];
      if (stats.finiteCount > 0) {
        items.push(
          `mean: ${stats.mean.toPrecision(4)}`,
          `SD: ${stats.std.toPrecision(4)}`,
          `range: [${stats.min.toPrecision(4)}, ${stats.max.toPrecision(4)}]`,
        );
        if (stats.finiteCount < stats.voxelCount) {
          items.push(`finite: ${stats.finiteCount}/${stats.voxelCount}`);
        }
        if (bg && volumeScalingUnverified.has(bg.id)) {
          items.push("scaling unverified");
        }
      } else {
        items.push("no finite intensity values");
      }
      for (const text of items) {
        const span = document.createElement("span");
        span.textContent = text;
        roiStatsEl.append(span);
      }
    } else {
      const wrap = document.createElement("div");
      wrap.style.cssText = "display:flex;flex-direction:column;gap:3px;width:100%;";
      for (const r of allRows) {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;font-family:ui-monospace,Menlo,monospace;font-size:11px;";
        row.textContent =
          `Label ${r.label}: ${r.voxelCount} vox (${r.volumeMm3.toFixed(1)} mm³) · ` +
          (r.finiteCount > 0
            ? `mean ${r.mean.toPrecision(4)} ± ${r.std.toPrecision(4)} [${r.min.toPrecision(4)}, ${r.max.toPrecision(4)}]`
            : "no finite values");
        wrap.append(row);
      }
      roiStatsEl.append(wrap);
    }

    const csvBtn = document.createElement("button");
    csvBtn.type = "button";
    csvBtn.className = "nv-btn";
    csvBtn.textContent = "CSV";
    csvBtn.title = "Export drawn ROI table as CSV";
    csvBtn.setAttribute("data-testid", "nv-roi-csv");
    csvBtn.addEventListener("click", () => {
      const csv = formatMultiLabelRoiCsv(allRows);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "roi_stats.csv";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    roiStatsEl.append(csvBtn);
  }

  function getTimeSeries(voxRAS?: [number, number, number]): VoxelTimeSeries | undefined {
    if (disposed || !ready || !nv.volumes.length) return undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const dims = bg.dimsRAS ?? bg.hdr?.dims;
    const fallbackVox: [number, number, number] = [
      Math.floor((dims?.[1] ?? 1) / 2),
      Math.floor((dims?.[2] ?? 1) / 2),
      Math.floor((dims?.[3] ?? 1) / 2),
    ];
    return sampleVoxelTimeSeries(bg, voxRAS ?? currentCrosshairVox ?? fallbackVox, volumeScaling.get(bg.id));
  }

  function resetFmriQcUi(): void {
    fmriQcGen++;
    fmriQcCache.clear();
    fmriQcComputing = false;
    renderedDvarsKey = undefined;
    fmriQcBtn.disabled = false;
    fmriQcBtn.textContent = "Compute fMRI QC (tSNR/DVARS)";
    tsQcHost.replaceChildren();
    tsQcHost.hidden = true;
  }

  function renderFmriQcSection(bgId: string, bgFrame: number): void {
    const qc = fmriQcCache.get(bgId);
    if (!qc) {
      renderedDvarsKey = undefined;
      tsQcHost.replaceChildren();
      tsQcHost.hidden = !fmriQcComputing;
      if (fmriQcComputing) {
        const msg = document.createElement("div");
        msg.className = "nv-ts-header";
        msg.textContent = "Computing global 4D fMRI QC (tSNR & DVARS)…";
        tsQcHost.append(msg);
      }
      return;
    }
    tsQcHost.hidden = false;
    if (qc.error) {
      renderedDvarsKey = undefined;
      tsQcHost.replaceChildren();
      const summary = document.createElement("div");
      summary.className = "nv-ts-header";
      summary.textContent = `fMRI QC: ${qc.error}`;
      tsQcHost.append(summary);
      return;
    }
    // Fast hot path: reuse the cached DVARS SVG and move ONLY the cursor line on frame/crosshair updates.
    if (renderedDvarsKey && renderedDvarsKey.bgId === bgId && renderedDvarsKey.qc === qc && tsQcHost.contains(renderedDvarsKey.svg)) {
      updateDvarsSvgCursor(renderedDvarsKey.svg, qc.frames, bgFrame);
      return;
    }
    tsQcHost.replaceChildren();
    const summary = document.createElement("div");
    summary.className = "nv-ts-header";
    const meanStr = Number.isFinite(qc.meanTsnr) ? qc.meanTsnr.toFixed(1) : "n/a";
    const medStr = Number.isFinite(qc.medianTsnr) ? qc.medianTsnr.toFixed(1) : "n/a";
    const dvMedStr = Number.isFinite(qc.dvarsMedian) ? qc.dvarsMedian.toPrecision(3) : "n/a";
    const spikesStr = qc.spikeFrames.length
      ? `${qc.spikeFrames.length} spike(s) [f=${qc.spikeFrames.slice(0, 6).join(",")}${qc.spikeFrames.length > 6 ? "…" : ""}]`
      : "0 spikes";
    summary.textContent = `fMRI QC · Mean tSNR: ${meanStr} (med ${medStr}) · FG: ${qc.foregroundVoxels.toLocaleString()} vox · DVARS med: ${dvMedStr} · ${spikesStr}`;
    const svg = renderDvarsSvg(qc, bgFrame);
    renderedDvarsKey = { bgId, qc, svg };
    tsQcHost.append(summary, svg);
  }

  async function computeFmriQc(): Promise<GlobalFmriQcResult | undefined> {
    if (disposed || !ready || !nv.volumes.length) return undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const cached = fmriQcCache.get(bg.id);
    if (cached) {
      renderFmriQcSection(bg.id, backgroundFrame4D());
      return cached;
    }
    const gen = ++fmriQcGen;
    fmriQcComputing = true;
    fmriQcBtn.disabled = true;
    fmriQcBtn.textContent = "Computing QC…";
    renderFmriQcSection(bg.id, backgroundFrame4D());
    try {
      const result = await computeGlobalFmriQcAsync(bg, {
        scalingOverride: volumeScaling.get(bg.id),
        shouldCancel: () => disposed || gen !== fmriQcGen,
      });
      if (disposed || gen !== fmriQcGen || result.cancelled) return undefined;
      fmriQcCache.set(bg.id, result);
      renderFmriQcSection(bg.id, backgroundFrame4D());
      emitStateChange();
      return result;
    } finally {
      if (gen === fmriQcGen) {
        fmriQcComputing = false;
        fmriQcBtn.disabled = false;
        fmriQcBtn.textContent = fmriQcCache.has(bg.id) ? "Recompute fMRI QC" : "Compute fMRI QC (tSNR/DVARS)";
      }
    }
  }

  fmriQcBtn.addEventListener("click", () => {
    const bgId = nv.volumes[0]?.id;
    if (bgId) fmriQcCache.delete(bgId);
    void computeFmriQc();
  });

  function updateClusterActionButtons(res: ClusterTableResult | undefined): void {
    const hasClusters = Boolean(res && !res.error && res.clusters.length > 0);
    clustersCsvBtn.disabled = !hasClusters;
    clustersApplyBtn.disabled = !hasClusters;
    clustersSaveMaskBtn.disabled = !hasClusters || !io.writeFile || clustersSaving;
  }

  function resetClustersUi(): void {
    clustersGen++;
    clustersComputing = false;
    lastClusters = undefined;
    lastClusterSnapshot = undefined;
    clustersRunBtn.disabled = false;
    clustersRunBtn.textContent = "Find Clusters";
    updateClusterActionButtons(undefined);
    clustersSummaryEl.textContent = "Set threshold and click Find Clusters (active layer).";
    clustersTableHost.replaceChildren();
  }

  function renderClustersTable(res: ClusterTableResult | undefined): void {
    clustersTableHost.replaceChildren();
    if (!res) {
      updateClusterActionButtons(undefined);
      clustersSummaryEl.textContent = clustersComputing
        ? "Finding 26-connected 3D clusters…"
        : "Set threshold and click Find Clusters (active layer).";
      return;
    }
    if (res.error) {
      updateClusterActionButtons(undefined);
      clustersSummaryEl.textContent = `Clusters error: ${res.error}`;
      return;
    }
    const tailStr =
      res.tailMode === "two-sided"
        ? `|v| ≥ ${res.threshold}`
        : res.tailMode === "positive"
          ? `v ≥ ${res.threshold}`
          : `v ≤ -${res.threshold}`;
    const truncNote = res.truncated ? ` (showing top ${res.clusters.length} of ${res.totalClusters})` : "";
    clustersSummaryEl.textContent =
      `${res.volumeName} (f=${res.frame}) · ${tailStr}, k ≥ ${res.minVoxels} · ` +
      `${res.totalClusters} cluster(s)${truncNote} · ${res.totalSupraThresholdVoxels.toLocaleString()} supra-thresh vox`;
    updateClusterActionButtons(res);
    if (res.clusters.length === 0) {
      const empty = document.createElement("div");
      empty.className = "nv-ts-header";
      empty.textContent = "No clusters met the threshold and minimum voxel extent.";
      clustersTableHost.append(empty);
      return;
    }

    const table = document.createElement("table");
    table.setAttribute("data-testid", "nv-clusters-table");
    table.style.cssText = "width:100%;border-collapse:collapse;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;";
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const label of ["#", "Sign", "Voxels", "Vol mm³", "Peak", "Mean", "Peak (mm)", "Atlas"]) {
      const th = document.createElement("th");
      th.textContent = label;
      th.style.cssText = "text-align:left;padding:3px 6px;border-bottom:1px solid #333a4a;color:#9aa3b2;position:sticky;top:0;background:#14171f;";
      hr.append(th);
    }
    thead.append(hr);
    table.append(thead);

    const tbody = document.createElement("tbody");
    for (const c of res.clusters) {
      const tr = document.createElement("tr");
      tr.setAttribute("data-cluster-rank", String(c.rank));
      tr.style.cssText = "cursor:pointer;border-bottom:1px solid rgba(255,255,255,0.06);";
      tr.title = `Jump crosshair to peak (${c.peakWorldMm.map((v) => v.toFixed(1)).join(", ")}) mm · native ijk=[${c.peakIjk.join(", ")}]`;
      const cells = [
        String(c.rank),
        c.sign,
        String(c.voxelCount),
        c.volumeMm3.toFixed(1),
        c.peakValue.toFixed(3),
        c.meanValue.toFixed(3),
        `${c.peakWorldMm[0].toFixed(1)}, ${c.peakWorldMm[1].toFixed(1)}, ${c.peakWorldMm[2].toFixed(1)}`,
        c.atlasRegion ?? "—",
      ];
      cells.forEach((text, idx) => {
        const td = document.createElement("td");
        td.textContent = text;
        td.style.cssText = "padding:3px 6px;white-space:nowrap;";
        if (idx === 1) {
          td.style.color = c.sign === "+" ? "#fb923c" : "#60a5fa";
          td.style.fontWeight = "600";
        }
        tr.append(td);
      });
      tr.addEventListener("click", () => {
        const resApply = applyWorldMMWithBounds(c.peakWorldMm);
        if (resApply) {
          syncController.emitLocalMM(resApply.applied);
          if (resApply.clamped) {
            showBanner(
              `Cluster #${c.rank} peak (${c.peakWorldMm.map((v) => v.toFixed(1)).join(", ")} mm) lies outside background FOV; crosshair clamped to (${resApply.applied.map((v) => v.toFixed(1)).join(", ")} mm).`,
              false,
              4000,
            );
          }
        }
      });
      tbody.append(tr);
    }
    table.append(tbody);
    clustersTableHost.append(table);
  }

  async function computeClusters(opts: {
    threshold: number;
    tailMode?: ClusterTailMode;
    minVoxels?: number;
    maxClusters?: number;
    layerIndex?: number;
    frame?: number;
  }): Promise<ClusterTableResult | undefined> {
    if (disposed || !ready || !nv.volumes.length) return undefined;
    const layerIdx = Math.max(0, Math.min(opts.layerIndex ?? selectedLayer, nv.volumes.length - 1));
    const vol = nv.volumes[layerIdx] as unknown as (NiiVueVolumeLike & { id: string; name?: string }) | undefined;
    if (!vol) return undefined;

    const volFrame = opts.frame ?? (() => {
      try {
        const f = nv.getFrame4D(vol.id);
        return Number.isFinite(f) ? Math.max(0, Math.floor(f)) : 0;
      } catch {
        return 0;
      }
    })();

    const gen = ++clustersGen;
    clustersComputing = true;
    clustersRunBtn.disabled = true;
    clustersRunBtn.textContent = "Scanning…";
    if (showClusters) renderClustersTable(undefined);

    let resolveAtlasRegion: ((worldMm: [number, number, number]) => string | undefined) | undefined;
    if (loadedAtlas) {
      const xform = volumeXformCode.get(vol.id);
      const volWithSpace: BackgroundSpaceLike = xform !== undefined ? { ...vol, effectiveXformCode: xform } : vol;
      const compat = checkAtlasSpaceCompatibility(volWithSpace, loadedAtlas, useQFormNotSForm());
      if (compat.ok) {
        const atlasSnap = loadedAtlas;
        resolveAtlasRegion = (mm) => {
          const hit = lookupAtlasLabelAtWorldMm(atlasSnap, mm);
          return hit ? `${hit.name} (#${hit.labelId})` : undefined;
        };
      }
    }

    const scanScaling = volumeScaling.get(vol.id);
    const scanImgRef = vol.img;
    try {
      const result = await findStatClustersAsync(vol, {
        threshold: opts.threshold,
        tailMode: opts.tailMode,
        minVoxels: opts.minVoxels,
        maxClusters: opts.maxClusters,
        frame: volFrame,
        scalingOverride: scanScaling,
        resolveAtlasRegion,
        shouldCancel: () => disposed || gen !== clustersGen,
      });
      if (disposed || gen !== clustersGen || result.cancelled) return undefined;
      lastClusters = result;
      lastClusterSnapshot = scanImgRef
        ? {
            volumeId: vol.id,
            imgRef: scanImgRef,
            frame: result.frame,
            threshold: result.threshold,
            tailMode: result.tailMode,
            minVoxels: result.minVoxels,
            maxClusters: Math.max(1, opts.maxClusters ?? 200),
            scalingOverride: scanScaling,
          }
        : undefined;
      renderClustersTable(result);
      emitStateChange();
      return result;
    } finally {
      if (gen === clustersGen) {
        clustersComputing = false;
        clustersRunBtn.disabled = false;
        clustersRunBtn.textContent = "Find Clusters";
      }
    }
  }

  function applyClusterThresholdToDisplay(): boolean {
    if (disposed || !ready || !lastClusters || lastClusters.error || !lastClusters.clusters.length) {
      return false;
    }
    const volIdx = nv.volumes.findIndex((v) => v.id === lastClusters!.volumeId);
    if (volIdx < 0) {
      showBanner("Scanned cluster layer is no longer loaded; re-run Find Clusters.", true, 4000);
      return false;
    }
    const vol = nv.volumes[volIdx] as unknown as NiiVueVolumeLike & {
      id: string;
      colormap?: string;
      colormapNegative?: string;
      cal_min?: number;
      cal_max?: number;
      cal_minNeg?: number;
      cal_maxNeg?: number;
      global_max?: number;
    };
    const params = computeClusterDisplayParams(vol, lastClusters, lastClusterSnapshot?.scalingOverride);
    vol.cal_min = params.calMin;
    vol.cal_max = params.calMax;
    vol.colormapNegative = params.colormapNegative;
    vol.cal_minNeg = params.calMinNeg;
    vol.cal_maxNeg = params.calMaxNeg;
    if (volIdx > 0 && (vol.colormap === "gray" || !vol.colormap) && lastClusters.tailMode !== "negative") {
      vol.colormap = "hot";
    }
    nv.updateGLVolume();
    syncLayerControls();
    emitStateChange();

    const notes: string[] = [];
    if (volIdx === 0) {
      notes.push("below-threshold transparency applies to overlay layers (layer > 0)");
    }
    const curFrame = Math.max(0, Math.floor(nv.getFrame4D(vol.id) || 0));
    if (curFrame !== lastClusters.frame) {
      notes.push(`clusters were scanned on frame ${lastClusters.frame} (viewing frame ${curFrame})`);
    }
    const noteSuffix = notes.length ? ` (${notes.join("; ")})` : "";
    showBanner(
      `Applied ${lastClusters.tailMode} threshold (${lastClusters.threshold}) to ${lastClusters.volumeName}${noteSuffix}.`,
      false,
      4500,
    );
    return true;
  }

  async function workspacePathExists(path: string): Promise<boolean> {
    if (io.statFile) {
      try {
        await io.statFile(path);
        return true;
      } catch {
        return false;
      }
    }
    if (io.listFiles) {
      const slash = path.lastIndexOf("/");
      const dir = slash >= 0 ? path.slice(0, slash) : "";
      const name = slash >= 0 ? path.slice(slash + 1) : path;
      try {
        const entries = await io.listFiles(dir);
        return entries.some((e) => e.name === name);
      } catch {
        return false;
      }
    }
    return false;
  }

  async function saveClusterMask(opts?: { addAsOverlay?: boolean }): Promise<ClusterMaskSaveResult> {
    if (disposed || !ready) throw new Error("Viewer is not ready.");
    if (!io.writeFile) throw new Error("Workspace writeFile bridge is not available.");
    if (clustersSaving) {
      throw new Error("Cluster mask save is already in progress.");
    }
    // Capture cluster scan result and snapshot once before any await so concurrent scans
    // cannot pair a mask from scan A with a LUT from scan B.
    const clusterSnap = lastClusters;
    const scanSnap = lastClusterSnapshot;
    if (!clusterSnap || clusterSnap.error || !clusterSnap.clusters.length) {
      throw new Error("Run Find Clusters first to produce non-empty clusters.");
    }
    const volIdx = nv.volumes.findIndex((v) => v.id === clusterSnap.volumeId);
    if (volIdx < 0) {
      throw new Error("Scanned cluster layer is no longer loaded; re-run Find Clusters.");
    }
    const vol = nv.volumes[volIdx] as unknown as NiiVueVolumeLike & {
      id: string;
      name?: string;
      hdr?: NiiVueVolumeLike["hdr"] & { qform_code?: number; sform_code?: number };
    };

    clustersSaving = true;
    clustersSaveMaskBtn.disabled = true;
    clustersSaveMaskBtn.textContent = "Saving…";
    try {
      const masked = labelStatClusters(vol, clusterSnap, scanSnap);
      const encoded = encodeNifti1LabelVolume({
        labels: masked.labels,
        nx: masked.nx,
        ny: masked.ny,
        nz: masked.nz,
        maxLabel: masked.maxLabel,
        rawSourceHeader: volumeRawHeader.get(vol.id),
        fallbackHdr: vol.hdr,
      });

      const canGzip = typeof CompressionStream === "function";
      const niftiOutBytes = canGzip ? await gzipBytes(encoded.bytes) : encoded.bytes;
      const ext: ".nii.gz" | ".nii" = canGzip ? ".nii.gz" : ".nii";
      const srcWsPath = volumeWorkspacePaths.get(vol.id);
      const { niftiPath, tsvPath } = await allocateClusterDsegPaths(
        srcWsPath,
        vol.name ?? clusterSnap.volumeName ?? "statmap",
        workspacePathExists,
        ext,
      );

      await io.writeFile(niftiPath, niftiOutBytes);
      let tsvSaved = false;
      const warnings: string[] = [];
      if (encoded.warning) warnings.push(encoded.warning);
      if (masked.truncated) {
        warnings.push(`saved top ${masked.labeledClusterCount} of ${masked.totalClusters} clusters`);
      }
      if (masked.exceedsCohortLabelCap) {
        warnings.push(`Cohort dseg_all_labels caps per-scan labels at 256 (exported ${masked.labeledClusterCount})`);
      }

      const tsvText = formatClusterDsegTsv(clusterSnap);
      try {
        await io.writeFile(tsvPath, new TextEncoder().encode(tsvText));
        tsvSaved = true;
      } catch (tsvErr) {
        warnings.push(`mask saved, but LUT write failed (${tsvErr instanceof Error ? tsvErr.message : tsvErr})`);
      }

      const wantOverlay = opts?.addAsOverlay ?? clustersOverlayChk.checked;
      let addedAsOverlay = false;
      if (wantOverlay && tsvSaved && !disposed) {
        await addOverlay(
          {
            path: niftiPath,
            colormap: "roi_i256",
            opacity: 0.7,
            cal_min: 0,
            cal_max: Math.max(1, masked.maxLabel),
          },
          { preserveSelectedLayer: true },
        );
        addedAsOverlay = true;
      }

      const warnSuffix = warnings.length ? ` · ${warnings.join("; ")}` : "";
      showBanner(
        `Saved cluster mask /data/${niftiPath} (${masked.labeledClusterCount} label${masked.labeledClusterCount === 1 ? "" : "s"})${tsvSaved ? ` + ${tsvPath}` : ""}${warnSuffix}`,
        !tsvSaved,
        6000,
      );

      return {
        niftiPath,
        tsvPath,
        labeledClusters: masked.labeledClusterCount,
        totalClusters: masked.totalClusters,
        truncated: masked.truncated,
        exceedsCohortLabelCap: masked.exceedsCohortLabelCap,
        geometryPreservedFromRawHeader: encoded.geometryPreservedFromRawHeader,
        tsvSaved,
        addedAsOverlay,
        warnings,
      };
    } finally {
      clustersSaving = false;
      clustersSaveMaskBtn.textContent = "Save Mask";
      updateClusterActionButtons(lastClusters);
    }
  }

  clustersBtn?.addEventListener("click", () => {
    showClusters = !showClusters;
    updateAnalysisVisibility();
    if (showClusters && lastClusters) {
      renderClustersTable(lastClusters);
    }
  });

  clustersRunBtn.addEventListener("click", () => {
    const threshold = Number(clustersThreshInput.value);
    const minVoxels = Math.max(1, Math.floor(Number(clustersMinInput.value) || 1));
    const tailMode = (clustersTailSelect.value as ClusterTailMode) || "two-sided";
    void computeClusters({ threshold, tailMode, minVoxels });
  });

  clustersApplyBtn.addEventListener("click", () => {
    applyClusterThresholdToDisplay();
  });

  clustersSaveMaskBtn.addEventListener("click", () => {
    void saveClusterMask({ addAsOverlay: clustersOverlayChk.checked }).catch((err) => {
      showBanner(`Save cluster mask failed: ${err instanceof Error ? err.message : err}`, true, 5000);
    });
  });

  clustersCsvBtn.addEventListener("click", () => {
    if (!lastClusters || !lastClusters.clusters.length) return;
    const csv = formatClustersCsv(lastClusters);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "clusters.csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  function renderDwiBadge(): void {
    dwiBadgeEl.replaceChildren();
    if (!dwiInspection) {
      updateAnalysisVisibility();
      return;
    }
    const label = document.createElement("span");
    label.textContent = dwiInspection.summaryText;
    if (!dwiInspection.ok) {
      label.style.color = "#f87171";
    } else if (dwiInspection.warnings.length > 0) {
      label.style.color = "#fbbf24";
    }
    const details = [
      ...dwiInspection.shells.map((s) =>
        s.isB0
          ? `b=0 shell: ${s.count} vol(s) (range ${s.minB.toFixed(0)}..${s.maxB.toFixed(0)})`
          : `b=${s.nominalB} shell: ${s.count} vol(s) (mean ${s.meanB.toFixed(1)}, range ${s.minB.toFixed(0)}..${s.maxB.toFixed(0)})`,
      ),
      ...(dwiInspection.bvecLayout ? [`.bvec layout: ${dwiInspection.bvecLayout}`] : []),
      ...dwiInspection.warnings.map((w) => `Warning: ${w}`),
      ...dwiInspection.errors.map((e) => `Error: ${e}`),
    ];
    dwiBadgeEl.title = details.join("\n");
    dwiBadgeEl.append(label);
    updateAnalysisVisibility();
  }

  async function detectDwiSidecarsForBackground(): Promise<void> {
    const gen = ++dwiDetectGen;
    dwiInspection = undefined;
    renderDwiBadge();
    if (disposed || !ready || !nv.volumes.length) return;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const bgId = bg.id;
    const bgPath = volumeWorkspacePaths.get(bgId);
    if (!bgPath) return;
    const sidecars = deriveDwiSidecarPaths(bgPath);
    if (!sidecars) return;

    const isStale = () => disposed || gen !== dwiDetectGen || nv.volumes[0]?.id !== bgId;

    // Pre-check sidecar byte sizes when statFile is available so > 2 MiB files are rejected before reading.
    let bvalSize: number | undefined;
    if (io.statFile) {
      try {
        const st = await io.statFile(sidecars.bvalPath);
        if (isStale()) return;
        bvalSize = st.size;
      } catch {
        return;
      }
    }

    let bvalText = "";
    let bvalByteLen = bvalSize ?? 0;
    if (bvalSize !== undefined && bvalSize > MAX_DWI_SIDECAR_BYTES) {
      bvalByteLen = bvalSize;
    } else {
      let bvalBytes: Uint8Array;
      try {
        bvalBytes = await io.readFile(sidecars.bvalPath);
      } catch {
        return; // No .bval sidecar — normal for structural or fMRI volumes.
      }
      if (isStale()) return;
      bvalByteLen = bvalBytes.byteLength;
      if (bvalByteLen <= MAX_DWI_SIDECAR_BYTES) {
        bvalText = new TextDecoder("utf-8").decode(bvalBytes);
      }
    }

    let bvecText: string | undefined;
    let bvecByteLen: number | undefined;
    let bvecStatFailed = false;
    if (io.statFile) {
      try {
        const vst = await io.statFile(sidecars.bvecPath);
        if (isStale()) return;
        bvecByteLen = vst.size;
        if (vst.size > MAX_DWI_SIDECAR_BYTES) {
          bvecText = "";
        }
      } catch {
        bvecStatFailed = true;
      }
    }
    if (!bvecStatFailed && bvecText === undefined) {
      try {
        const bvecBytes = await io.readFile(sidecars.bvecPath);
        if (isStale()) return;
        bvecByteLen = bvecBytes.byteLength;
        bvecText = bvecByteLen <= MAX_DWI_SIDECAR_BYTES ? new TextDecoder("utf-8").decode(bvecBytes) : "";
      } catch {
        bvecText = undefined;
        bvecByteLen = undefined;
      }
    }
    if (isStale()) return;

    const bgFrames = Math.max(1, bg.nFrame4D ?? bg.hdr?.dims?.[4] ?? 1);
    dwiInspection = inspectDwiSidecars({
      bvalText,
      bvecText,
      bvalBytes: bvalByteLen,
      bvecBytes: bvecByteLen,
      niftiFrames: bgFrames,
    });
    renderDwiBadge();
    emitStateChange();
  }

  function renderMotionQcSection(bgId: string, bgFrame: number): void {
    if (!motionQc) {
      renderedMotionKey = undefined;
      tsMotionHost.replaceChildren();
      tsMotionHost.hidden = true;
      return;
    }
    tsMotionHost.hidden = false;
    if (!motionQc.ok || motionQc.frames === 0) {
      renderedMotionKey = undefined;
      tsMotionHost.replaceChildren();
      const summary = document.createElement("div");
      summary.className = "nv-ts-header";
      summary.style.color = "#f87171";
      summary.textContent = motionQc.summaryText;
      if (motionQc.errors.length > 0) summary.title = motionQc.errors.join("\n");
      tsMotionHost.append(summary);
      return;
    }
    if (
      renderedMotionKey &&
      renderedMotionKey.bgId === bgId &&
      renderedMotionKey.qc === motionQc &&
      tsMotionHost.contains(renderedMotionKey.svg)
    ) {
      updatePowerFdSvgCursor(renderedMotionKey.svg, motionQc.frames, bgFrame);
      return;
    }
    tsMotionHost.replaceChildren();
    const headerRow = document.createElement("div");
    headerRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;";
    const summary = document.createElement("div");
    summary.className = "nv-ts-header";
    summary.setAttribute("data-testid", "nv-motion-fd-summary");
    summary.textContent = motionQc.summaryText;
    if (motionQc.warnings.length > 0) {
      summary.style.color = "#fbbf24";
      summary.title = [
        ...(motionQc.sourcePath ? [`Source: /data/${motionQc.sourcePath}`] : []),
        ...motionQc.warnings.map((w) => `Warning: ${w}`),
      ].join("\n");
    } else if (motionQc.sourcePath) {
      summary.title = `Source: /data/${motionQc.sourcePath}`;
    }
    headerRow.append(summary);

    if (io.writeFile) {
      const saveScrubBtn = document.createElement("button");
      saveScrubBtn.type = "button";
      saveScrubBtn.className = "nv-btn";
      saveScrubBtn.setAttribute("data-testid", "nv-motion-save-scrub");
      saveScrubBtn.textContent = "Save Scrub TSV";
      saveScrubBtn.disabled = motionQc.frameCountMismatch || savingScrubTsv;
      saveScrubBtn.title = motionQc.frameCountMismatch
        ? "Disabled: motion row count disagrees with NIfTI frame count"
        : `Save BIDS scrub confounds TSV (FD > ${motionQc.scrubThresholdMm} mm + non-finite FD frames flagged as motion_outlierXX)`;
      const qcSnap = motionQc;
      const bgPathSnap = volumeWorkspacePaths.get(bgId);
      saveScrubBtn.addEventListener("click", () => {
        if (savingScrubTsv || disposed || !io.writeFile) return;
        savingScrubTsv = true;
        saveScrubBtn.disabled = true;
        void (async () => {
          try {
            const exported = formatMotionScrubConfoundsTsv(qcSnap);
            const base = bgPathSnap || qcSnap.sourcePath || "bold";
            const slash = base.lastIndexOf("/");
            const dir = slash >= 0 ? base.slice(0, slash) : "";
            const stem = (slash >= 0 ? base.slice(slash + 1) : base)
              .replace(/(\.nii(\.gz)?|_desc-confounds_(timeseries|regressors)\.tsv|\.par|\.txt)$/i, "") || "bold";
            // Distinct filename so deriveMotionSidecarCandidates NEVER rediscovers it as an input!
            const desired = `${stem}_desc-motion_scrub.tsv`;
            const dest = io.uniquePath ? await io.uniquePath(dir, desired) : (dir ? `${dir}/${desired}` : desired);
            await io.writeFile!(dest, new TextEncoder().encode(exported.tsv));
            const missNote = exported.missingFlaggedCount > 0 ? ` (incl. ${exported.missingFlaggedCount} missing-FD)` : "";
            showBanner(
              `Saved scrub confounds to /data/${dest} (${exported.outlierFrames.length} outlier column(s)${missNote})`,
              false,
              4000,
            );
          } catch (err) {
            showBanner(`Scrub TSV export failed: ${err instanceof Error ? err.message : String(err)}`, true, 4500);
          } finally {
            savingScrubTsv = false;
            if (!disposed) {
              const liveBtn = tsMotionHost?.querySelector<HTMLButtonElement>('[data-testid="nv-motion-save-scrub"]');
              if (liveBtn) liveBtn.disabled = Boolean(motionQc?.frameCountMismatch);
              else saveScrubBtn.disabled = qcSnap.frameCountMismatch;
            }
          }
        })();
      });
      headerRow.append(saveScrubBtn);
    }

    const svg = renderPowerFdSvg(motionQc, bgFrame);
    renderedMotionKey = { bgId, qc: motionQc, svg };
    tsMotionHost.append(headerRow, svg);
  }

  async function detectMotionSidecarForBackground(): Promise<void> {
    const gen = ++motionDetectGen;
    motionQc = undefined;
    renderedMotionKey = undefined;
    tsMotionHost.replaceChildren();
    tsMotionHost.hidden = true;
    if (disposed || !ready || !nv.volumes.length) return;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const bgId = bg.id;
    const bgFrames = Math.max(1, bg.nFrame4D ?? bg.hdr?.dims?.[4] ?? 1);
    if (bgFrames <= 1) return;
    const bgPath = volumeWorkspacePaths.get(bgId);
    if (!bgPath) return;
    const candidates = deriveMotionSidecarCandidates(bgPath);
    if (!candidates.length) return;

    const isStale = () => disposed || gen !== motionDetectGen || nv.volumes[0]?.id !== bgId;

    // Discover matching candidates in priority order; keep track if multiple exist to warn user.
    const found: { candidate: (typeof candidates)[number]; size?: number; bytes?: Uint8Array }[] = [];
    for (const candidate of candidates) {
      if (isStale()) return;
      if (io.statFile) {
        try {
          const st = await io.statFile(candidate.path);
          if (isStale()) return;
          found.push({ candidate, size: st.size });
        } catch {
          // Candidate does not exist.
        }
      } else {
        try {
          const bytes = await io.readFile(candidate.path);
          if (isStale()) return;
          found.push({ candidate, size: bytes.byteLength, bytes });
          // Without statFile, stop at first readable candidate to avoid reading extra files.
          break;
        } catch {
          // Candidate does not exist.
        }
      }
    }
    if (!found.length || isStale()) return;

    const winner = found[0];
    let text = "";
    let byteLength = winner.size ?? 0;
    if (winner.size !== undefined && winner.size > MAX_MOTION_SIDECAR_BYTES) {
      byteLength = winner.size;
    } else if (winner.bytes) {
      byteLength = winner.bytes.byteLength;
      if (byteLength <= MAX_MOTION_SIDECAR_BYTES) {
        text = new TextDecoder("utf-8").decode(winner.bytes);
      }
    } else {
      try {
        const bytes = await io.readFile(winner.candidate.path);
        if (isStale()) return;
        byteLength = bytes.byteLength;
        if (byteLength <= MAX_MOTION_SIDECAR_BYTES) {
          text = new TextDecoder("utf-8").decode(bytes);
        }
      } catch {
        return;
      }
    }
    if (isStale()) return;

    const res = inspectMotionSidecarText(text, {
      path: winner.candidate.path,
      format: winner.candidate.format,
      byteLength,
      niftiFrames: bgFrames,
    });
    if (found.length > 1) {
      const others = found.slice(1).map((f) => f.candidate.path).join(", ");
      res.warnings.push(`Multiple motion sidecars matched; using ${winner.candidate.path} (ignored: ${others}).`);
    }
    motionQc = res;
    if (showPlot4D) {
      renderMotionQcSection(bgId, backgroundFrame4D());
    }
    emitStateChange();
  }

  function refreshTimeSeriesPanel(): void {
    if (!showPlot4D || disposed || !ready) return;
    const series = getTimeSeries();
    tsPlotHost.replaceChildren();
    if (!series || series.frames <= 1) {
      tsHeader.textContent = "4D Signal: open a 4D volume to plot voxel time-series";
      tsQcHost.hidden = true;
      tsMotionHost.hidden = true;
      return;
    }
    const bgFrame = backgroundFrame4D();
    const bg = nv.volumes[0];
    const bgName = nv.volumes.length > 1 && bg?.name ? `${bg.name} · ` : "";
    const curVal = series.values[Math.max(0, Math.min(bgFrame, series.values.length - 1))];
    const valStr = Number.isFinite(curVal) ? curVal.toPrecision(5) : "NaN";
    const timeStr = series.trSec !== undefined ? ` (${(bgFrame * series.trSec).toFixed(2)} s)` : "";
    const tsnr = computeVoxelTsnr(series);
    const tsnrStr = Number.isFinite(tsnr.tsnr) ? ` · tSNR: ${tsnr.tsnr.toFixed(1)}` : " · tSNR: n/a";
    const unverifiedNote = bg && volumeScalingUnverified.has(bg.id) ? " · scaling unverified" : "";
    tsHeader.textContent = `${bgName}Voxel [${series.vox.join(", ")}] · Frame ${bgFrame}/${series.frames - 1}${timeStr} · Signal: ${valStr}${tsnrStr}${unverifiedNote}`;
    tsPlotHost.append(renderTimeSeriesSvg(series, bgFrame));
    if (bg) {
      fmriQcBtn.textContent = fmriQcCache.has(bg.id) ? "Recompute fMRI QC" : "Compute fMRI QC (tSNR/DVARS)";
      renderFmriQcSection(bg.id, bgFrame);
      renderMotionQcSection(bg.id, bgFrame);
    }
  }

  function applyWorldMMWithBounds(
    mm: [number, number, number],
  ): { applied: [number, number, number]; clamped: boolean } | undefined {
    if (disposed || !ready) return undefined;
    const scale = bgSpatialScaleMm();
    const volUnits: [number, number, number] = [mm[0] / scale, mm[1] / scale, mm[2] / scale];
    const frac = nv.mm2frac(volUnits, 0, true);
    if (!isCoord3(frac)) return undefined;
    const clamped =
      frac[0] < -1e-4 || frac[0] > 1 + 1e-4 ||
      frac[1] < -1e-4 || frac[1] > 1 + 1e-4 ||
      frac[2] < -1e-4 || frac[2] > 1 + 1e-4;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike | undefined;
    const dims = bg?.dimsRAS ?? bg?.hdr?.dims;
    const clampFracAxis = (rawF: number, axisIdx: number): number => {
      const dim = Math.floor(dims?.[axisIdx + 1] ?? 0);
      if (dim >= 1) {
        if (rawF < 0 || rawF >= 1) {
          const v = Math.max(0, Math.min(dim - 1, Math.round(rawF * dim - 0.5)));
          return (v + 0.5) / dim;
        }
        return rawF;
      }
      return Math.max(0, Math.min(1, rawF));
    };
    const f3: [number, number, number] = [
      clampFracAxis(frac[0], 0),
      clampFracAxis(frac[1], 1),
      clampFracAxis(frac[2], 2),
    ];
    nv.scene.crosshairPos = f3;
    if (nv.volumes.length > 0) {
      const vox = nv.frac2vox(f3, 0);
      if (isCoord3(vox)) {
        const clampVox = (v: number, axisIdx: number): number => {
          const dim = Math.floor(dims?.[axisIdx + 1] ?? 0);
          const r = Math.round(v);
          return dim >= 1 ? Math.max(0, Math.min(dim - 1, r)) : Math.max(0, r);
        };
        currentCrosshairVox = [clampVox(vox[0], 0), clampVox(vox[1], 1), clampVox(vox[2], 2)];
      }
    }
    const actualUnits = nv.frac2mm(f3, 0, true);
    const actualMM: [number, number, number] = isCoord3(actualUnits)
      ? [actualUnits[0] * scale, actualUnits[1] * scale, actualUnits[2] * scale]
      : [mm[0], mm[1], mm[2]];
    currentCrosshairMM = actualMM;
    const formatted = formatFooterReadout();
    currentCrosshair = formatted;
    footer.textContent = formatted;
    nv.drawScene();
    refreshTimeSeriesPanel();
    return { applied: actualMM, clamped };
  }

  function applyWorldMM(mm: [number, number, number]): [number, number, number] | undefined {
    return applyWorldMMWithBounds(mm)?.applied;
  }

  const syncController = new CrosshairSyncController(io.syncBus, (mm) => {
    try {
      applyWorldMM(mm);
    } catch {}
  });

  function setCrosshairSync(enabled: boolean): void {
    syncController.setEnabled(enabled);
    if (linkBtn) {
      const active = syncController.isEnabled();
      linkBtn.classList.toggle("nv-btn-active", active);
      linkBtn.setAttribute("aria-pressed", String(active));
    }
  }

  function computeHasDrawing(): boolean {
    const bm = nv.drawBitmap;
    if (!bm) return false;
    for (let i = 0; i < bm.length; i++) {
      if (bm[i] !== 0) return true;
    }
    return false;
  }

  function snapshotState(): NiivueState {
    const idx = activeVolumeIndex();
    const activeVol = idx >= 0 ? nv.volumes[idx] : undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike | undefined;
    const calMin = typeof activeVol?.cal_min === "number" && Number.isFinite(activeVol.cal_min)
      ? activeVol.cal_min
      : undefined;
    const calMax = typeof activeVol?.cal_max === "number" && Number.isFinite(activeVol.cal_max)
      ? activeVol.cal_max
      : undefined;
    const crosshairIjk = bg && currentCrosshairVox
      ? rasVoxelToNativeIjk(bg, currentCrosshairVox)
      : undefined;
    const bgId = nv.volumes[0]?.id;
    return {
      ready,
      error: errorText,
      volumes: nv.volumes.length,
      meshes: nv.meshes.length,
      activeLayer: idx,
      colormap: currentColormap,
      sliceType: currentSliceType,
      crosshair: currentCrosshair || footer.textContent || "",
      crosshairMM: currentCrosshairMM ? [...currentCrosshairMM] as [number, number, number] : undefined,
      crosshairVox: currentCrosshairVox ? [...currentCrosshairVox] as [number, number, number] : undefined,
      crosshairIjk,
      calMin,
      calMax,
      hasDrawing,
      drawingRevision,
      backgroundPath: bgId ? volumeWorkspacePaths.get(bgId) : undefined,
      lastSavedRoi: lastSavedRoi ? { ...lastSavedRoi } : undefined,
      crosshairSynced: syncController.isEnabled(),
      drawingEnabled,
      penValue: currentPenValue,
      frame4D: currentFrame4D,
      totalFrames4D,
      cinePlaying,
      cineFps,
      coordinateSpace: currentCoordSpace(),
      atlasPath: loadedAtlas?.path,
      atlasHit: lastAtlasHit,
      atlasMismatch: lastAtlasMismatch,
      dwiInspection,
      motionQc,
      fmriQc: bgId ? fmriQcCache.get(bgId) : undefined,
      clusters: lastClusters,
    };
  }

  function emitStateChange(): void {
    if (disposed || stateListeners.size === 0) return;
    const snap = snapshotState();
    for (const listener of [...stateListeners]) {
      try {
        listener(snap);
      } catch {}
    }
  }

  function subscribeState(listener: (state: NiivueState) => void): () => void {
    stateListeners.add(listener);
    if (!disposed && ready) {
      try {
        listener(snapshotState());
      } catch {}
    }
    return () => {
      stateListeners.delete(listener);
    };
  }

  function setCrosshairMM(mm: [number, number, number]): void {
    const applied = applyWorldMM(mm);
    if (applied) {
      syncController.emitLocalMM(applied);
      emitStateChange();
    }
  }

  function setVoxel(voxRAS: [number, number, number]): void {
    if (disposed || !ready || !nv.volumes.length) return;
    const clamped: [number, number, number] = [
      Math.round(voxRAS[0]),
      Math.round(voxRAS[1]),
      Math.round(voxRAS[2]),
    ];
    currentCrosshairVox = clamped;
    try {
      const frac = nv.vox2frac(clamped, 0);
      if (isCoord3(frac)) {
        const f3: [number, number, number] = [frac[0], frac[1], frac[2]];
        nv.scene.crosshairPos = f3;
        const rawMM = nv.frac2mm(f3, 0, true);
        if (isCoord3(rawMM)) {
          const scale = bgSpatialScaleMm();
          currentCrosshairMM = [rawMM[0] * scale, rawMM[1] * scale, rawMM[2] * scale];
          syncController.emitLocalMM(currentCrosshairMM);
        }
        nv.drawScene();
      }
    } catch {}
    refreshTimeSeriesPanel();
    emitStateChange();
  }

  function drawRoiVoxel(rx: number, ry: number, rz: number, penValue = currentPenValue): void {
    if (disposed || !ready || !nv.volumes.length) return;
    if (!drawingEnabled) setDrawing(true, penValue);
    if (!nv.drawBitmap) nv.createEmptyDrawing();
    nv.drawPt(Math.round(rx), Math.round(ry), Math.round(rz), penValue);
    nv.refreshDrawing(true);
    hasDrawing = penValue > 0 ? true : computeHasDrawing();
    drawingRevision += 1;
    refreshRoiStatsPanel();
    emitStateChange();
  }

  nv.onDrawingChanged = () => {
    if (disposed) return;
    hasDrawing = computeHasDrawing();
    drawingRevision += 1;
    refreshRoiStatsPanel();
    emitStateChange();
  };

  function useQFormNotSForm(): boolean {
    return Boolean((nv.opts as { useQFormNotSForm?: boolean } | undefined)?.useQFormNotSForm);
  }

  function currentCoordSpace(): "MNI" | "World (mm)" {
    const bg = nv.volumes[0] as unknown as (BackgroundSpaceLike & { id?: string }) | undefined;
    const xform = bg?.id ? volumeXformCode.get(bg.id) : undefined;
    return coordinateSpaceLabel(bg?.hdr, useQFormNotSForm(), xform);
  }

  function formatFooterReadout(rawString?: string): string {
    const parts: string[] = [];
    if (currentCrosshairMM) {
      const sp = currentCoordSpace();
      parts.push(`${sp}: (${currentCrosshairMM.map((v) => v.toFixed(1)).join(", ")})`);
    }
    if (rawString) parts.push(rawString);
    if (loadedAtlas && currentCrosshairMM) {
      const bg = nv.volumes[0] as unknown as (BackgroundSpaceLike & { id?: string }) | undefined;
      const xform = bg?.id ? volumeXformCode.get(bg.id) : undefined;
      const bgWithSpace: BackgroundSpaceLike | undefined = bg
        ? (xform !== undefined ? { ...bg, effectiveXformCode: xform } : bg)
        : undefined;
      const compat = checkAtlasSpaceCompatibility(bgWithSpace, loadedAtlas, useQFormNotSForm());
      if (!compat.ok) {
        lastAtlasHit = undefined;
        lastAtlasMismatch = compat.reason ?? "Incompatible coordinate space";
        parts.push(`Atlas disabled (${lastAtlasMismatch})`);
      } else {
        lastAtlasMismatch = undefined;
        lastAtlasHit = lookupAtlasLabelAtWorldMm(loadedAtlas, currentCrosshairMM);
        if (lastAtlasHit) {
          parts.push(`Atlas: ${lastAtlasHit.name} (#${lastAtlasHit.labelId})`);
        }
      }
    } else {
      lastAtlasHit = undefined;
      lastAtlasMismatch = undefined;
    }
    return parts.join(" · ") || "Ready";
  }

  nv.onLocationChange = (data: unknown) => {
    if (disposed) return;
    const loc = data as {
      string?: string;
      mm?: ArrayLike<number>;
      vox?: ArrayLike<number>;
    } | undefined;
    const text = loc?.string?.trim() ?? "";
    if (isCoord3(loc?.vox)) {
      currentCrosshairVox = [Math.round(loc.vox[0]), Math.round(loc.vox[1]), Math.round(loc.vox[2])];
    }
    if (isCoord3(loc?.mm)) {
      const scale = bgSpatialScaleMm();
      currentCrosshairMM = [loc.mm[0] * scale, loc.mm[1] * scale, loc.mm[2] * scale];
      if (!cinePlaying) {
        syncController.emitLocalMM(currentCrosshairMM);
      }
    }
    const formatted = formatFooterReadout(text);
    currentCrosshair = formatted;
    footer.textContent = formatted;
    if (!cinePlaying) {
      refreshTimeSeriesPanel();
      emitStateChange();
    }
  };

  function showBanner(msg: string, isError = false, autoHideMs = 0): void {
    if (!bannerEl) return;
    bannerEl.textContent = msg;
    bannerEl.className = isError ? "nv-banner nv-banner-error" : "nv-banner";
    bannerEl.hidden = false;
    if (autoHideMs > 0) {
      setTimeout(() => {
        if (!disposed && bannerEl && bannerEl.textContent === msg) bannerEl.hidden = true;
      }, autoHideMs);
    }
  }

  function revokeUrl(url: string): void {
    if (activeUrls.delete(url)) URL.revokeObjectURL(url);
  }

  function activeVolumeIndex(): number {
    if (!nv.volumes.length) return -1;
    return Math.max(0, Math.min(selectedLayer, nv.volumes.length - 1));
  }

  function syncLayerControls(): void {
    const count = nv.volumes.length;
    if (layerSelect) {
      layerSelect.replaceChildren();
      for (let i = 0; i < count; i++) {
        const vol = nv.volumes[i];
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = `${i + 1}: ${vol.name || `Layer ${i + 1}`}`;
        layerSelect.append(opt);
      }
      layerSelect.hidden = count <= 1;
      if (count > 0) {
        selectedLayer = Math.max(0, Math.min(selectedLayer, count - 1));
        layerSelect.value = String(selectedLayer);
      }
    }
    if (lastClusters && (count === 0 || !nv.volumes.some((v) => v.id === lastClusters!.volumeId))) {
      resetClustersUi();
    }
    const idx = activeVolumeIndex();
    if (idx < 0) return;
    const vol = nv.volumes[idx];
    currentColormap = vol.colormap || currentColormap;
    if (cmapSelect) cmapSelect.value = COLORMAPS.includes(currentColormap) ? currentColormap : "gray";
    const op = typeof vol.opacity === "number" ? vol.opacity : 1;
    if (opacityInput) opacityInput.value = String(op);
    if (visBtn) {
      visBtn.hidden = count <= 1;
      visBtn.textContent = op > 0 ? "Hide" : "Show";
    }
    if (minInput && typeof vol.cal_min === "number" && Number.isFinite(vol.cal_min)) {
      minInput.value = String(Number(vol.cal_min.toPrecision(4)));
    }
    if (maxInput && typeof vol.cal_max === "number" && Number.isFinite(vol.cal_max)) {
      maxInput.value = String(Number(vol.cal_max.toPrecision(4)));
    }
    const frames = Math.max(1, (vol as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
    totalFrames4D = frames;
    currentFrame4D = Math.max(0, Math.min(nv.getFrame4D(vol.id) || 0, frames - 1));
    if (frameWrap && frameInput && frameLabel) {
      frameWrap.hidden = frames <= 1;
      frameInput.max = String(frames - 1);
      frameInput.value = String(currentFrame4D);
      frameLabel.textContent = `4D ${currentFrame4D + 1}/${frames}`;
    }
    if (plot4dBtn) {
      const bgFrames = Math.max(1, (nv.volumes[0] as unknown as { nFrame4D?: number })?.nFrame4D ?? 1);
      plot4dBtn.hidden = bgFrames <= 1;
      if (bgFrames <= 1 && showPlot4D) {
        showPlot4D = false;
        updateAnalysisVisibility();
      }
    }
    refreshRoiStatsPanel();
    refreshTimeSeriesPanel();
  }

  function isNiftiFilename(name: string): boolean {
    return /\.nii(\.gz)?$/i.test(name);
  }

  function isNiftiHeaderFilename(name: string): boolean {
    return /\.(nii(\.gz)?|hdr)$/i.test(name);
  }

  async function resolvePairedRemoteUrl(url: string): Promise<string | undefined> {
    let baseCompanion: string;
    let gzCompanion: string;
    try {
      const parsed = new URL(url);
      if (/\.hdr$/i.test(parsed.pathname)) {
        const isUpper = parsed.pathname.endsWith(".HDR");
        const stem = parsed.pathname.slice(0, -4);
        parsed.pathname = `${stem}${isUpper ? ".IMG" : ".img"}`;
        baseCompanion = parsed.href;
        parsed.pathname = `${stem}${isUpper ? ".IMG.gz" : ".img.gz"}`;
        gzCompanion = parsed.href;
      } else if (/\.head$/i.test(parsed.pathname)) {
        const isUpper = parsed.pathname.endsWith(".HEAD");
        const stem = parsed.pathname.slice(0, -5);
        parsed.pathname = `${stem}${isUpper ? ".BRIK" : ".brik"}`;
        baseCompanion = parsed.href;
        parsed.pathname = `${stem}${isUpper ? ".BRIK.gz" : ".brik.gz"}`;
        gzCompanion = parsed.href;
      } else {
        return undefined;
      }
    } catch {
      return undefined;
    }

    // Probe uncompressed companion; if 404, return the `.gz` companion with `.gz` inserted
    // on the pathname BEFORE `?query`/`#hash` (NiiVue's built-in fallback appends `.gz` after
    // the query/fragment and only recognizes uppercase IMG/BRIK).
    try {
      const headRes = await fetch(baseCompanion, { method: "HEAD" });
      if (headRes.status === 404) return gzCompanion;
      if (!headRes.ok) {
        // Servers that disallow HEAD (405/501) or presigned GET-only URLs (403)
        // still answer GET; inspect status headers and abort immediately.
        const ctrl = new AbortController();
        try {
          const getRes = await fetch(baseCompanion, { signal: ctrl.signal });
          if (getRes.status === 404) return gzCompanion;
        } finally {
          ctrl.abort();
        }
      }
    } catch {}
    return baseCompanion;
  }

  function recordVolumeMetadata(
    vol: { id: string; name?: string; hdr?: { scl_slope?: number; scl_inter?: number } } | undefined,
    meta: { scaling?: IntensityScaling; effectiveXformCode?: number; rawHeader348?: Uint8Array },
  ): void {
    if (!vol) return;
    if (meta.rawHeader348 && meta.rawHeader348.byteLength >= 348) {
      volumeRawHeader.set(vol.id, meta.rawHeader348);
    } else {
      volumeRawHeader.delete(vol.id);
    }
    if (typeof meta.effectiveXformCode === "number") {
      volumeXformCode.set(vol.id, meta.effectiveXformCode);
    } else {
      volumeXformCode.delete(vol.id);
    }
    if (meta.scaling) {
      volumeScaling.set(vol.id, meta.scaling);
      volumeScalingUnverified.delete(vol.id);
      return;
    }
    const hdr = vol.hdr;
    if (
      isNiftiHeaderFilename(vol.name ?? "") &&
      hdr &&
      hdr.scl_slope === 1 &&
      typeof hdr.scl_inter === "number" &&
      Number.isFinite(hdr.scl_inter) &&
      hdr.scl_inter !== 0
    ) {
      volumeScalingUnverified.add(vol.id);
    }
  }

  async function readGzipHeaderBytes(
    source: ReadableStream<Uint8Array<ArrayBuffer>>,
  ): Promise<Uint8Array | undefined> {
    if (typeof DecompressionStream === "undefined") return undefined;
    const reader = source.pipeThrough(new DecompressionStream("gzip")).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < 540) {
        const { value, done } = await reader.read();
        if (done || !value) break;
        chunks.push(value);
        total += value.byteLength;
      }
    } catch {
      // Ignore trailing truncation/abort errors once we have >= 348 uncompressed header bytes.
    } finally {
      try { await reader.cancel(); } catch {}
    }
    if (total < 348) return undefined;
    const head = new Uint8Array(Math.min(total, 540));
    let offset = 0;
    for (const c of chunks) {
      const take = Math.min(c.byteLength, head.byteLength - offset);
      head.set(c.subarray(0, take), offset);
      offset += take;
      if (offset >= head.byteLength) break;
    }
    return head;
  }

  async function extractNiftiMetadata(
    bytes: Uint8Array,
  ): Promise<{ scaling?: IntensityScaling; effectiveXformCode?: number; rawHeader348?: Uint8Array }> {
    try {
      let head: Uint8Array | undefined;
      if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
        // Stream 16 KiB slices through DecompressionStream until 540 uncompressed header bytes
        // are produced — handles arbitrarily large RFC 1952 gzip headers with no fixed size cap
        // and without copying or decompressing the full volume.
        let pos = 0;
        const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
          pull(controller) {
            if (pos >= bytes.byteLength) {
              controller.close();
              return;
            }
            const end = Math.min(pos + 16384, bytes.byteLength);
            const slice = new Uint8Array(end - pos);
            slice.set(bytes.subarray(pos, end));
            pos = end;
            controller.enqueue(slice);
          },
        });
        head = await readGzipHeaderBytes(source);
      } else {
        head = bytes.subarray(0, Math.min(bytes.byteLength, 540));
      }
      if (!head) return {};
      // Copy 348-byte NIfTI-1 header into an independent ArrayBuffer so the full volume buffer can be GC'd.
      let rawHeader348: Uint8Array | undefined;
      if (head.byteLength >= 348) {
        const dv = new DataView(head.buffer, head.byteOffset, 4);
        if (dv.getInt32(0, true) === 348 || dv.getInt32(0, false) === 348) {
          rawHeader348 = head.slice(0, 348);
        }
      }
      return {
        scaling: parseRawNiftiScaling(head),
        effectiveXformCode: parseRawNiftiEffectiveXformCode(head, useQFormNotSForm()),
        rawHeader348,
      };
    } catch {
      return {};
    }
  }

  async function resolveRemoteUrl(
    rawUrl: string,
    explicitName?: string,
  ): Promise<{ url: string; name: string; blobUrl?: string; urlImgData?: string; scaling?: IntensityScaling; effectiveXformCode?: number; rawHeader348?: Uint8Array }> {
    const url = validateRemoteUrl(rawUrl);
    const name = explicitName ?? baseName(url);
    const lower = name.toLowerCase();
    const urlImgData = await resolvePairedRemoteUrl(url);
    // Preserve the original remote URL for paired formats (AFNI .HEAD/.BRIK, Analyze/NIfTI .hdr/.img,
    // .mhd/.raw, .nhdr/.raw) and non-NIfTI formats/meshes, passing explicit `urlImgData` so lowercase
    // .hdr/.head pairs resolve their companion files on the remote server cleanly.
    if (lower.endsWith(".hdr")) {
      let meta: { scaling?: IntensityScaling; effectiveXformCode?: number } = {};
      try {
        const res = await fetch(url);
        if (res.ok) meta = await extractNiftiMetadata(new Uint8Array(await res.arrayBuffer()));
      } catch {}
      return { url, name, urlImgData, ...meta };
    }
    if (!isNiftiFilename(name)) {
      return { url, name, urlImgData };
    }
    // Single-file remote .nii / .nii.gz: download once into bytes, extract exact raw NIfTI scaling
    // and effective xform code BEFORE NiiVue mutates header fields, and hand NiiVue an object URL.
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} loading ${name}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > LARGE_FILE_WARN_BYTES) {
      showBanner(`Large file (${Math.round(bytes.byteLength / (1024 * 1024))} MB) — loading in browser memory…`);
    }
    const meta = await extractNiftiMetadata(bytes);
    const blobUrl = URL.createObjectURL(new Blob([bytes]));
    activeUrls.add(blobUrl);
    return { url: blobUrl, name, blobUrl, ...meta };
  }

  async function resolveLayerUrl(
    layer: NiivueLayerSpec,
  ): Promise<{ url: string; name: string; blobUrl?: string; urlImgData?: string; scaling?: IntensityScaling; effectiveXformCode?: number; rawHeader348?: Uint8Array }> {
    const raw = layer.path ?? layer.url ?? "";
    if (!raw) throw new Error("Missing layer path or URL");
    if (layer.url && !layer.path && isRemoteUrl(layer.url)) {
      return resolveRemoteUrl(layer.url, layer.name);
    }
    if (isRemoteUrl(raw)) {
      return resolveRemoteUrl(raw, layer.name);
    }
    const wsPath = normalizeWorkspacePath(raw);
    const bytes = await io.readFile(wsPath);
    if (bytes.byteLength > LARGE_FILE_WARN_BYTES) {
      showBanner(`Large file (${Math.round(bytes.byteLength / (1024 * 1024))} MB) — loading in browser memory…`);
    }
    const meta = await extractNiftiMetadata(bytes);
    const part: BlobPart = bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
    const blobUrl = URL.createObjectURL(new Blob([part]));
    activeUrls.add(blobUrl);
    return { url: blobUrl, name: layer.name ?? baseName(wsPath), blobUrl, ...meta };
  }

  async function resolveLayersBatch(layers: NiivueLayerSpec[]) {
    const settled = await Promise.allSettled(layers.map((layer) => resolveLayerUrl(layer)));
    const firstRejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstRejected) {
      for (const item of settled) {
        if (item.status === "fulfilled" && item.value.blobUrl) revokeUrl(item.value.blobUrl);
      }
      throw firstRejected.reason;
    }
    return settled.map(
      (r) =>
        (
          r as PromiseFulfilledResult<{
            url: string;
            name: string;
            blobUrl?: string;
            urlImgData?: string;
            scaling?: IntensityScaling;
            effectiveXformCode?: number;
            rawHeader348?: Uint8Array;
          }>
        ).value,
    );
  }

  function setSliceType(kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render"): void {
    const code = resolveSliceType(kind, false);
    currentSliceType = code;
    if (sliceSelect) sliceSelect.value = kind;
    if (!disposed && ready) {
      nv.setSliceType(code);
      emitStateChange();
    }
  }

  function setActiveLayer(index: number): void {
    if (!nv.volumes.length) return;
    const nextLayer = Math.max(0, Math.min(Math.floor(index), nv.volumes.length - 1));
    if (nextLayer !== selectedLayer) {
      selectedLayer = nextLayer;
    }
    syncLayerControls();
    emitStateChange();
  }

  function setColormap(colormap: string): void {
    currentColormap = colormap;
    if (cmapSelect) cmapSelect.value = colormap;
    const idx = activeVolumeIndex();
    if (!disposed && ready && idx >= 0) {
      nv.setColormap(nv.volumes[idx].id, colormap);
      emitStateChange();
    }
  }

  function setOpacity(opacity: number): void {
    const clamped = Math.max(0, Math.min(1, opacity));
    if (opacityInput) opacityInput.value = String(clamped);
    const idx = activeVolumeIndex();
    if (!disposed && ready && idx >= 0) {
      nv.setOpacity(idx, clamped);
      if (clamped > 0) savedOpacity.set(nv.volumes[idx].id, clamped);
      if (visBtn) visBtn.textContent = clamped > 0 ? "Hide" : "Show";
      emitStateChange();
    }
  }

  function setWindowRange(calMin: number, calMax: number): void {
    const idx = activeVolumeIndex();
    if (disposed || !ready || idx < 0) return;
    if (!Number.isFinite(calMin) || !Number.isFinite(calMax) || calMin >= calMax) return;
    nv.volumes[idx].cal_min = calMin;
    nv.volumes[idx].cal_max = calMax;
    if (minInput) minInput.value = String(Number(calMin.toPrecision(4)));
    if (maxInput) maxInput.value = String(Number(calMax.toPrecision(4)));
    nv.updateGLVolume();
    emitStateChange();
  }

  function stopCinePlayback(): void {
    cinePlaying = false;
    if (cineTimer !== undefined) {
      clearTimeout(cineTimer);
      cineTimer = undefined;
    }
    if (cineBtn) {
      cineBtn.textContent = "Play";
      cineBtn.classList.remove("nv-btn-active");
      cineBtn.setAttribute("aria-pressed", "false");
    }
  }

  function scheduleNextCineTick(): void {
    if (!cinePlaying || disposed || !ready) return;
    const delayMs = Math.max(50, Math.round(1000 / Math.max(1, cineFps)));
    cineTimer = setTimeout(() => {
      cineTimer = undefined;
      if (!cinePlaying || disposed || !ready) return;
      const idx = activeVolumeIndex();
      if (idx < 0) {
        stopCinePlayback();
        return;
      }
      const vol = nv.volumes[idx];
      const frames = Math.max(1, (vol as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
      if (frames <= 1) {
        stopCinePlayback();
        return;
      }
      const nextFrame = (currentFrame4D + 1) % frames;
      setFrame4D(nextFrame);
      scheduleNextCineTick();
    }, delayMs);
  }

  function setCinePlayback(playing: boolean, fps?: number): void {
    if (fps !== undefined && Number.isFinite(fps) && fps >= 1 && fps <= 30) {
      cineFps = Math.round(fps);
      if (cineFpsSelect) cineFpsSelect.value = String(cineFps);
    }
    if (!playing) {
      stopCinePlayback();
      // Refresh suspended panels once playback pauses.
      refreshRoiStatsPanel();
      refreshTimeSeriesPanel();
      emitStateChange();
      return;
    }
    const idx = activeVolumeIndex();
    if (disposed || !ready || idx < 0) return;
    const frames = Math.max(1, (nv.volumes[idx] as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
    if (frames <= 1) return;
    stopCinePlayback();
    cinePlaying = true;
    if (cineBtn) {
      cineBtn.textContent = "Pause";
      cineBtn.classList.add("nv-btn-active");
      cineBtn.setAttribute("aria-pressed", "true");
    }
    scheduleNextCineTick();
  }

  const onVisibilityChange = () => {
    if (document.hidden && cinePlaying) stopCinePlayback();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  function setFrame4D(frame: number): void {
    const idx = activeVolumeIndex();
    if (disposed || !ready || idx < 0) return;
    const vol = nv.volumes[idx];
    const frames = Math.max(1, (vol as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
    const clamped = Math.max(0, Math.min(Math.floor(frame), frames - 1));
    currentFrame4D = clamped;
    nv.setFrame4D(vol.id, clamped);
    if (frameInput) frameInput.value = String(clamped);
    if (frameLabel) frameLabel.textContent = `4D ${clamped + 1}/${frames}`;
    if (!cinePlaying) {
      refreshRoiStatsPanel();
      refreshTimeSeriesPanel();
      emitStateChange();
    }
  }

  async function loadLabelAtlas(atlasPath: string, lutPath?: string): Promise<{ path: string; lutEntries: number }> {
    const cleanAtlas = normalizeWorkspacePath(atlasPath);
    const bytes = await io.readFile(cleanAtlas);
    let cleanLut: string | undefined;
    let lutText: string | undefined;
    if (lutPath) {
      cleanLut = normalizeWorkspacePath(lutPath);
      lutText = new TextDecoder("utf-8").decode(await io.readFile(cleanLut));
    } else {
      // Auto-discover sibling .tsv/.txt/.lut next to the atlas if present.
      const stem = cleanAtlas.replace(/\.nii(\.gz)?$/i, "");
      for (const ext of [".tsv", "_dseg.tsv", ".lut", ".txt"]) {
        const candidate = ext.startsWith("_")
          ? `${stem.replace(/_(?:dseg|labels?|atlas)$/i, "")}${ext}`
          : `${stem}${ext}`;
        try {
          lutText = new TextDecoder("utf-8").decode(await io.readFile(candidate));
          cleanLut = candidate;
          break;
        } catch {}
      }
    }
    const parsed = await parseLabelAtlasNifti(cleanAtlas, bytes, lutText, cleanLut);
    if (disposed) return { path: cleanAtlas, lutEntries: parsed.lut.size };
    loadedAtlas = parsed;
    if (atlasBtn) {
      atlasBtn.classList.add("nv-btn-active");
      atlasBtn.title = `Loaded atlas: /data/${cleanAtlas} (${parsed.lut.size} LUT labels). Click to change or clear.`;
    }
    const formatted = formatFooterReadout();
    currentCrosshair = formatted;
    footer.textContent = formatted;
    if (lastAtlasMismatch) {
      showBanner(`Atlas loaded, but lookup is disabled: ${lastAtlasMismatch}`, true, 6000);
    } else {
      showBanner(`Loaded label atlas /data/${cleanAtlas} (${parsed.lut.size} named label(s)).`, false, 3500);
    }
    return { path: cleanAtlas, lutEntries: parsed.lut.size };
  }

  function clearLabelAtlas(): void {
    loadedAtlas = undefined;
    lastAtlasHit = undefined;
    lastAtlasMismatch = undefined;
    if (atlasBtn) {
      atlasBtn.classList.remove("nv-btn-active");
      atlasBtn.title = "Load or clear a workspace label atlas (.nii/.nii.gz + optional .tsv/.lut)";
    }
    const formatted = formatFooterReadout();
    currentCrosshair = formatted;
    footer.textContent = formatted;
  }

  function exportSceneBookmark(): NiivueSceneBookmark {
    const sliceMap: Record<number, NiivueSceneBookmark["sliceType"]> = {
      [SLICE_TYPE.AXIAL]: "axial",
      [SLICE_TYPE.CORONAL]: "coronal",
      [SLICE_TYPE.SAGITTAL]: "sagittal",
      [SLICE_TYPE.MULTIPLANAR]: "multiplanar",
      [SLICE_TYPE.RENDER]: "render",
    };
    const volumes = nv.volumes.map((v) => {
      const wsPath = volumeWorkspacePaths.get(v.id);
      if (!wsPath) {
        throw new Error(`Volume "${v.name}" is not a workspace file in /data and cannot be saved in a workspace-only .niivue.json scene bookmark.`);
      }
      const layer: NiivueSceneBookmark["volumes"][number] = {
        path: wsPath,
        colormap: COLORMAPS.includes(v.colormap) ? v.colormap : "gray",
        opacity: typeof v.opacity === "number" && Number.isFinite(v.opacity) ? Math.max(0, Math.min(1, v.opacity)) : 1,
      };
      if (
        typeof v.cal_min === "number"
        && typeof v.cal_max === "number"
        && Number.isFinite(v.cal_min)
        && Number.isFinite(v.cal_max)
        && v.cal_min < v.cal_max
      ) {
        layer.cal_min = v.cal_min;
        layer.cal_max = v.cal_max;
      }
      const negVol = v as unknown as { colormapNegative?: unknown; cal_minNeg?: unknown; cal_maxNeg?: unknown };
      if (typeof negVol.colormapNegative === "string" && negVol.colormapNegative && COLORMAPS.includes(negVol.colormapNegative)) {
        layer.colormapNegative = negVol.colormapNegative;
      }
      if (
        typeof negVol.cal_minNeg === "number"
        && typeof negVol.cal_maxNeg === "number"
        && Number.isFinite(negVol.cal_minNeg)
        && Number.isFinite(negVol.cal_maxNeg)
      ) {
        layer.cal_minNeg = negVol.cal_minNeg;
        layer.cal_maxNeg = negVol.cal_maxNeg;
      }
      return layer;
    });
    if (!volumes.length) throw new Error("No volumes loaded to bookmark.");
    const meshes = nv.meshes
      .map((m) => {
        const wsPath = meshWorkspacePaths.get(m.id);
        return wsPath ? { path: wsPath, opacity: typeof m.opacity === "number" ? m.opacity : 1 } : undefined;
      })
      .filter((m): m is { path: string; opacity: number } => Boolean(m));

    return {
      schemaVersion: SCENE_BOOKMARK_SCHEMA_VERSION,
      sliceType: sliceMap[currentSliceType] ?? "multiplanar",
      crosshairMM: currentCrosshairMM ? [...currentCrosshairMM] as [number, number, number] : undefined,
      frame4D: totalFrames4D > 1 ? currentFrame4D : undefined,
      volumes,
      meshes: meshes.length ? meshes : undefined,
      atlasPath: loadedAtlas?.path,
      atlasLutPath: loadedAtlas?.lutPath,
    };
  }

  async function saveSceneBookmark(targetPath?: string): Promise<string> {
    if (disposed || !ready) throw new Error("Viewer is not ready.");
    if (!io.writeFile) throw new Error("Workspace is read-only; cannot save scene bookmark.");
    const bookmark = exportSceneBookmark();
    const json = serializeSceneBookmark(bookmark);
    let dest: string;
    if (targetPath) {
      dest = normalizeWorkspacePath(targetPath);
    } else {
      const baseVol = bookmark.volumes[0].path;
      const slash = baseVol.lastIndexOf("/");
      const dir = slash >= 0 ? baseVol.slice(0, slash) : "";
      const stem = (slash >= 0 ? baseVol.slice(slash + 1) : baseVol).replace(/\.nii(\.gz)?$/i, "") || "scene";
      const desired = `${stem}.niivue.json`;
      dest = io.uniquePath ? await io.uniquePath(dir, desired) : (dir ? `${dir}/${desired}` : desired);
    }
    await io.writeFile(dest, new TextEncoder().encode(json));
    showBanner(`Saved scene bookmark to /data/${dest}`, false, 3500);
    return dest;
  }

  async function loadSceneBookmark(bookmarkPath: string): Promise<NiivueSceneBookmark> {
    if (disposed || !ready) throw new Error("Viewer is not ready.");
    const cleanPath = normalizeWorkspacePath(bookmarkPath);
    const rawBytes = await io.readFile(cleanPath);
    const rawJson = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    const bookmark = parseAndValidateSceneBookmark(rawJson);

    // Pre-resolve ALL referenced workspace files BEFORE replacing the current scene
    // so missing/corrupt files leave the existing view intact!
    const resolvedVols = await resolveLayersBatch(bookmark.volumes);
    let resolvedMeshes: Awaited<ReturnType<typeof resolveLayersBatch>> = [];
    if (bookmark.meshes?.length) {
      try {
        resolvedMeshes = await resolveLayersBatch(bookmark.meshes);
      } catch (err) {
        for (const r of resolvedVols) if (r.blobUrl) revokeUrl(r.blobUrl);
        throw err;
      }
    }

    stopCinePlayback();
    try {
      await nv.loadVolumes(resolvedVols.map((r, idx) => ({
        url: r.url,
        name: r.name,
        colormap: bookmark.volumes[idx].colormap ?? (idx === 0 ? "gray" : "hot"),
        opacity: bookmark.volumes[idx].opacity ?? (idx === 0 ? 1 : 0.65),
        ...(bookmark.volumes[idx].cal_min !== undefined ? { cal_min: bookmark.volumes[idx].cal_min } : {}),
        ...(bookmark.volumes[idx].cal_max !== undefined ? { cal_max: bookmark.volumes[idx].cal_max } : {}),
        ...(bookmark.volumes[idx].colormapNegative ? { colormapNegative: bookmark.volumes[idx].colormapNegative } : {}),
      })));
      volumeWorkspacePaths.clear();
      volumeXformCode.clear();
      volumeRawHeader.clear();
      let hasNegOverride = false;
      for (let idx = 0; idx < resolvedVols.length; idx++) {
        const vol = nv.volumes[idx];
        if (vol) {
          volumeWorkspacePaths.set(vol.id, bookmark.volumes[idx].path);
          recordVolumeMetadata(vol as unknown as { id: string; name?: string; hdr?: { scl_slope?: number; scl_inter?: number } }, resolvedVols[idx]);
          // Pinned NiiVue's loadVolumes forwards colormapNegative but drops cal_minNeg/cal_maxNeg;
          // apply them explicitly on the loaded volume and refresh GL once.
          const layerSpec = bookmark.volumes[idx];
          const negVol = vol as unknown as { colormapNegative?: string; cal_minNeg?: number; cal_maxNeg?: number };
          if (layerSpec.colormapNegative) {
            negVol.colormapNegative = layerSpec.colormapNegative;
            hasNegOverride = true;
          }
          if (layerSpec.cal_minNeg !== undefined && layerSpec.cal_maxNeg !== undefined) {
            negVol.cal_minNeg = layerSpec.cal_minNeg;
            negVol.cal_maxNeg = layerSpec.cal_maxNeg;
            hasNegOverride = true;
          }
        }
      }
      if (hasNegOverride) {
        nv.updateGLVolume();
      }
      meshWorkspacePaths.clear();
      if (resolvedMeshes.length) {
        await nv.loadMeshes(resolvedMeshes.map((r, idx) => ({
          url: r.url,
          name: r.name,
          ...(bookmark.meshes![idx].opacity !== undefined ? { opacity: bookmark.meshes![idx].opacity } : {}),
        })));
        for (let idx = 0; idx < resolvedMeshes.length; idx++) {
          const m = nv.meshes[idx];
          if (m) meshWorkspacePaths.set(m.id, bookmark.meshes![idx].path);
        }
      } else if (nv.meshes.length) {
        await nv.loadMeshes([]);
      }
    } finally {
      for (const r of resolvedVols) if (r.blobUrl) revokeUrl(r.blobUrl);
      for (const r of resolvedMeshes) if (r.blobUrl) revokeUrl(r.blobUrl);
    }

    resetFmriQcUi();
    resetClustersUi();
    dwiDetectGen++;
    motionDetectGen++;
    motionQc = undefined;
    renderedMotionKey = undefined;
    selectedLayer = Math.max(0, nv.volumes.length - 1);
    syncLayerControls();
    void detectDwiSidecarsForBackground();
    void detectMotionSidecarForBackground();
    if (bookmark.sliceType) setSliceType(bookmark.sliceType);
    if (bookmark.frame4D !== undefined) setFrame4D(bookmark.frame4D);
    if (bookmark.crosshairMM) applyWorldMM(bookmark.crosshairMM);
    if (bookmark.atlasPath) {
      await loadLabelAtlas(bookmark.atlasPath, bookmark.atlasLutPath).catch((err) => {
        showBanner(`Scene loaded, but atlas failed: ${err instanceof Error ? err.message : err}`, true, 5000);
      });
    } else {
      clearLabelAtlas();
    }
    showBanner(`Restored scene bookmark /data/${cleanPath}`, false, 3500);
    hasDrawing = computeHasDrawing();
    drawingRevision += 1;
    emitStateChange();
    return bookmark;
  }

  function setDrawing(enabled: boolean, penValue = currentPenValue): void {
    drawingEnabled = enabled;
    currentPenValue = penValue;
    if (drawSelect) drawSelect.value = enabled ? String(penValue) : "off";
    if (undoBtn) undoBtn.hidden = !enabled;
    if (saveRoiBtn) saveRoiBtn.hidden = !enabled;
    if (!disposed && ready) {
      nv.setDrawingEnabled(enabled);
      if (enabled) nv.setPenValue(penValue, true);
    }
    refreshRoiStatsPanel();
  }

  function undoDrawing(): void {
    if (!disposed && ready && drawingEnabled) {
      nv.drawUndo();
      hasDrawing = computeHasDrawing();
      drawingRevision += 1;
      refreshRoiStatsPanel();
      emitStateChange();
    }
  }

  async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
    if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return bytes;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  let roiSaveQueue: Promise<unknown> = Promise.resolve();

  async function saveDrawingToWorkspaceInner(
    targetPath?: string,
    opts?: { silent?: boolean },
  ): Promise<string> {
    if (disposed || !ready) throw new Error("Viewer is not ready.");
    if (!io.writeFile) throw new Error("Workspace write bridge is unavailable.");
    // Capture the active workspace background volume path BEFORE any async write so switching
    // volumes mid-save cannot associate the ROI mask with a different background scan.
    const capturedBgId = nv.volumes[0]?.id;
    const capturedBgPath = capturedBgId ? volumeWorkspacePaths.get(capturedBgId) : undefined;
    const raw = await nv.saveImage({ filename: "", isSaveDrawing: true, volumeByIndex: 0 });
    if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
      throw new Error("No ROI drawing data to save yet (paint a stroke first).");
    }
    const canGzip = typeof CompressionStream === "function";
    const baseSpec = spec.volumes?.[0]?.path ?? spec.volumes?.[0]?.name ?? "drawing.nii.gz";
    const wsBase = isRemoteUrl(baseSpec) ? baseName(baseSpec) : normalizeWorkspacePath(baseSpec);
    const slash = wsBase.lastIndexOf("/");
    const dir = slash >= 0 ? wsBase.slice(0, slash) : "";
    const fileOnly = slash >= 0 ? wsBase.slice(slash + 1) : wsBase;
    const stem = fileOnly.replace(/\.(nii(\.gz)?|mgh|mgz|nrrd|mha|mif(\.gz)?)$/i, "") || "drawing";

    let dest: string;
    if (targetPath) {
      dest = normalizeWorkspacePath(targetPath);
    } else {
      const ext = canGzip ? ".nii.gz" : ".nii";
      const desiredName = `${stem}_roi${ext}`;
      dest = io.uniquePath ? await io.uniquePath(dir, desiredName) : (dir ? `${dir}/${desiredName}` : desiredName);
    }

    const wantGzip = dest.toLowerCase().endsWith(".gz");
    if (wantGzip && !canGzip) {
      throw new Error("This browser does not support gzip CompressionStream; save with a .nii extension instead.");
    }
    const payload = wantGzip ? await gzipBytes(raw) : raw;
    await io.writeFile(dest, payload);
    if (!opts?.silent) {
      if (capturedBgPath && !dest.startsWith(".neurodesk-niivue/")) {
        lastSavedRoi = { maskPath: dest, backgroundPath: capturedBgPath };
        emitStateChange();
      }
      showBanner(`Saved ROI mask to /data/${dest}`, false, 4000);
    }
    return dest;
  }

  function saveDrawingToWorkspace(
    targetPath?: string,
    opts?: { silent?: boolean },
  ): Promise<string> {
    const run = roiSaveQueue.then(
      () => saveDrawingToWorkspaceInner(targetPath, opts),
      () => saveDrawingToWorkspaceInner(targetPath, opts),
    );
    roiSaveQueue = run.catch(() => {});
    return run;
  }

  async function exportDrawingBytesInner(): Promise<{ bytes: Uint8Array; gzipped: boolean }> {
    if (disposed || !ready) throw new Error("Viewer is not ready.");
    const raw = await nv.saveImage({ filename: "", isSaveDrawing: true, volumeByIndex: 0 });
    if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
      throw new Error("No ROI drawing data to export yet.");
    }
    const canGzip = typeof CompressionStream === "function";
    if (canGzip) {
      return { bytes: await gzipBytes(raw), gzipped: true };
    }
    return { bytes: raw, gzipped: false };
  }

  function exportDrawingBytes(): Promise<{ bytes: Uint8Array; gzipped: boolean }> {
    const run = roiSaveQueue.then(
      () => exportDrawingBytesInner(),
      () => exportDrawingBytesInner(),
    );
    roiSaveQueue = run.catch(() => {});
    return run;
  }

  async function addOverlay(layer: NiivueLayerSpec, opts?: { preserveSelectedLayer?: boolean }): Promise<void> {
    if (disposed || !ready) return;
    const resolved = await resolveLayerUrl(layer);
    try {
      const cmap = layer.colormap ?? "hot";
      const opacity = layer.opacity ?? 0.65;
      await nv.addVolumeFromUrl({
        url: resolved.url,
        name: resolved.name,
        colormap: cmap,
        opacity,
        ...(resolved.urlImgData ? { urlImgData: resolved.urlImgData } : {}),
        ...(layer.cal_min !== undefined ? { cal_min: layer.cal_min } : {}),
        ...(layer.cal_max !== undefined ? { cal_max: layer.cal_max } : {}),
      });
      if (!disposed) {
        const addedIdx = nv.volumes.length - 1;
        if (!opts?.preserveSelectedLayer) {
          selectedLayer = addedIdx;
        }
        const added = nv.volumes[addedIdx];
        if (added && layer.path && !isRemoteUrl(layer.path)) {
          volumeWorkspacePaths.set(added.id, normalizeWorkspacePath(layer.path));
        }
        recordVolumeMetadata(added as unknown as { id: string; name?: string; hdr?: { scl_slope?: number; scl_inter?: number } }, resolved);
        syncLayerControls();
        nv.updateGLVolume();
        emitStateChange();
      }
    } finally {
      if (resolved.blobUrl) revokeUrl(resolved.blobUrl);
    }
  }

  function saveScreenshot(filename?: string): void {
    if (disposed || !ready) return;
    const base = spec.volumes?.[0]?.name ?? spec.meshes?.[0]?.name ?? baseName(spec.volumes?.[0]?.path ?? spec.meshes?.[0]?.path ?? "niivue");
    const out = filename ?? `${base.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "") || "niivue"}.png`;
    nv.saveScene(out);
  }

  sliceSelect?.addEventListener("change", () => {
    setSliceType(sliceSelect!.value as "axial" | "coronal" | "sagittal" | "multiplanar" | "render");
  });
  layerSelect?.addEventListener("change", () => setActiveLayer(Number(layerSelect!.value)));
  visBtn?.addEventListener("click", () => {
    const idx = activeVolumeIndex();
    if (idx < 0) return;
    const vol = nv.volumes[idx];
    const current = typeof vol.opacity === "number" ? vol.opacity : 1;
    if (current > 0) {
      savedOpacity.set(vol.id, current);
      setOpacity(0);
    } else {
      setOpacity(savedOpacity.get(vol.id) ?? 1);
    }
  });
  cmapSelect?.addEventListener("change", () => setColormap(cmapSelect!.value));
  opacityInput?.addEventListener("input", () => setOpacity(Number(opacityInput!.value)));
  const applyWindow = () => {
    if (!minInput || !maxInput) return;
    setWindowRange(Number(minInput.value), Number(maxInput.value));
  };
  minInput?.addEventListener("change", applyWindow);
  autoWinBtn?.addEventListener("click", () => {
    autoWindowRange();
  });
  quickOpSelect?.addEventListener("change", () => {
    const op = quickOpSelect!.value as "smooth2mm" | "otsuMask" | "inm1000" | "";
    quickOpSelect!.value = "";
    if (!op) return;
    quickOpSelect!.disabled = true;
    void runQuickOp(op)
      .catch((err) => {
        showBanner(err instanceof Error ? err.message : String(err), true, 6000);
      })
      .finally(() => {
        if (!disposed && quickOpSelect) quickOpSelect.disabled = false;
      });
  });
  maxInput?.addEventListener("change", applyWindow);
  frameInput?.addEventListener("input", () => {
    if (cinePlaying) stopCinePlayback();
    setFrame4D(Number(frameInput!.value));
  });
  cineBtn?.addEventListener("click", () => {
    setCinePlayback(!cinePlaying, Number(cineFpsSelect?.value ?? cineFps));
  });
  cineFpsSelect?.addEventListener("change", () => {
    cineFps = Math.max(1, Number(cineFpsSelect!.value) || 2);
  });
  atlasBtn?.addEventListener("click", () => {
    if (!io.listFiles) return;
    if (loadedAtlas) {
      const clear = window.confirm(`Label atlas "/data/${loadedAtlas.path}" is loaded. Click OK to clear it, or Cancel to keep it.`);
      if (clear) clearLabelAtlas();
      return;
    }
    void (async () => {
      const files = await io.listFiles!("").catch(() => []);
      const niftis = files.filter((f) => !f.dir && /\.nii(\.gz)?$/i.test(f.name)).map((f) => f.path);
      const picked = window.prompt(
        niftis.length
          ? `Workspace path to label atlas NIfTI (.nii / .nii.gz).\nFound: ${niftis.slice(0, 6).join(", ")}`
          : "Workspace path to label atlas NIfTI (.nii / .nii.gz):",
        niftis[0] ?? "",
      );
      if (!picked?.trim()) return;
      await loadLabelAtlas(picked.trim());
    })().catch((err) => {
      showBanner(`Could not load atlas: ${err instanceof Error ? err.message : err}`, true, 5000);
    });
  });
  saveSceneBtn?.addEventListener("click", () => {
    void saveSceneBookmark().catch((err) => {
      showBanner(`Could not save scene: ${err instanceof Error ? err.message : err}`, true, 5000);
    });
  });
  loadSceneBtn?.addEventListener("click", () => {
    if (!io.listFiles) return;
    void (async () => {
      const files = await io.listFiles!("").catch(() => []);
      const scenes = files.filter((f) => !f.dir && /\.niivue\.json$/i.test(f.name)).map((f) => f.path);
      const picked = window.prompt(
        scenes.length
          ? `Workspace path to .niivue.json scene bookmark.\nFound: ${scenes.slice(0, 6).join(", ")}`
          : "Workspace path to .niivue.json scene bookmark:",
        scenes[0] ?? "",
      );
      if (!picked?.trim()) return;
      await loadSceneBookmark(picked.trim());
    })().catch((err) => {
      showBanner(`Could not load scene: ${err instanceof Error ? err.message : err}`, true, 5000);
    });
  });
  drawSelect?.addEventListener("change", () => {
    const val = drawSelect!.value;
    if (val === "off") setDrawing(false);
    else setDrawing(true, Number(val));
  });
  undoBtn?.addEventListener("click", () => undoDrawing());
  saveRoiBtn?.addEventListener("click", () => {
    if (saveRoiBtn) saveRoiBtn.disabled = true;
    void saveDrawingToWorkspace()
      .catch((err) => {
        showBanner(`Could not save ROI: ${err instanceof Error ? err.message : err}`, true, 5000);
      })
      .finally(() => {
        if (saveRoiBtn) saveRoiBtn.disabled = false;
      });
  });
  roiStatsBtn?.addEventListener("click", () => {
    showRoiStats = !showRoiStats;
    updateAnalysisVisibility();
    refreshRoiStatsPanel();
  });
  plot4dBtn?.addEventListener("click", () => {
    showPlot4D = !showPlot4D;
    updateAnalysisVisibility();
    refreshTimeSeriesPanel();
  });
  linkBtn?.addEventListener("click", () => {
    setCrosshairSync(!syncController.isEnabled());
  });
  shotBtn?.addEventListener("click", () => saveScreenshot());

  async function collectVolumes(dir: string, out: string[], depth = 0): Promise<void> {
    if (!io.listFiles || depth > 3 || out.length >= 60) return;
    const entries = await io.listFiles(dir);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.dir) {
        await collectVolumes(entry.path, out, depth + 1);
      } else if (isVolumeFile(entry.name)) {
        out.push(entry.path);
      }
      if (out.length >= 60) break;
    }
  }

  const closeOverlayMenu = (event: MouseEvent) => {
    if (overlayMenu && !overlayMenu.hidden && !overlayMenu.contains(event.target as Node) && event.target !== overlayBtn) {
      overlayMenu.hidden = true;
    }
  };
  document.addEventListener("click", closeOverlayMenu);

  overlayBtn?.addEventListener("click", async () => {
    if (!overlayMenu) return;
    if (!overlayMenu.hidden) {
      overlayMenu.hidden = true;
      return;
    }
    overlayMenu.replaceChildren();
    const loading = document.createElement("div");
    loading.className = "nv-overlay-empty";
    loading.textContent = "Scanning /data…";
    overlayMenu.append(loading);
    overlayMenu.hidden = false;
    try {
      const files: string[] = [];
      await collectVolumes("", files);
      if (disposed) return;
      overlayMenu.replaceChildren();
      if (!files.length) {
        const empty = document.createElement("div");
        empty.className = "nv-overlay-empty";
        empty.textContent = "No volume files found in /data";
        overlayMenu.append(empty);
        return;
      }
      for (const path of files) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "nv-overlay-item";
        item.textContent = `/data/${path}`;
        item.addEventListener("click", () => {
          overlayMenu!.hidden = true;
          void addOverlay({ path, colormap: "hot", opacity: 0.65 }).catch((err) => {
            showBanner(`Could not load overlay ${path}: ${err instanceof Error ? err.message : err}`, true);
          });
        });
        overlayMenu.append(item);
      }
    } catch (err) {
      if (disposed) return;
      overlayMenu.replaceChildren();
      const empty = document.createElement("div");
      empty.className = "nv-overlay-empty";
      empty.textContent = `Could not list files: ${err instanceof Error ? err.message : err}`;
      overlayMenu.append(empty);
    }
  });

  const resizeObserver = new ResizeObserver(() => {
    if (!disposed && ready) {
      try { nv.resizeListener(); } catch {}
    }
  });
  resizeObserver.observe(stage);

  // Kick off async initialization.
  void (async () => {
    try {
      const volumesSpec: NiivueLayerSpec[] = [];
      const meshesSpec: NiivueLayerSpec[] = [...(spec.meshes ?? [])];
      for (const item of spec.volumes ?? []) {
        const name = item.name ?? baseName(item.path ?? item.url ?? "");
        if (isMeshFile(name)) meshesSpec.push(item);
        else volumesSpec.push(item);
      }

      const onlyMeshes = volumesSpec.length === 0 && meshesSpec.length > 0;
      currentSliceType = resolveSliceType(spec.sliceType, onlyMeshes);
      if (sliceSelect) {
        const nameMap: Record<number, string> = {
          [SLICE_TYPE.AXIAL]: "axial",
          [SLICE_TYPE.CORONAL]: "coronal",
          [SLICE_TYPE.SAGITTAL]: "sagittal",
          [SLICE_TYPE.MULTIPLANAR]: "multiplanar",
          [SLICE_TYPE.RENDER]: "render",
        };
        sliceSelect.value = nameMap[currentSliceType] ?? "multiplanar";
      }

      await nv.attachToCanvas(canvas);
      if (disposed) return;
      nv.setSliceType(currentSliceType);

      if (volumesSpec.length > 0) {
        const resolved = await resolveLayersBatch(volumesSpec);
        try {
          if (disposed) return;
          await nv.loadVolumes(resolved.map((r, idx) => ({
            url: r.url,
            name: r.name,
            colormap: volumesSpec[idx].colormap ?? (idx === 0 ? "gray" : "hot"),
            opacity: volumesSpec[idx].opacity ?? (idx === 0 ? 1 : 0.65),
            ...(r.urlImgData ? { urlImgData: r.urlImgData } : {}),
            ...(volumesSpec[idx].cal_min !== undefined ? { cal_min: volumesSpec[idx].cal_min } : {}),
            ...(volumesSpec[idx].cal_max !== undefined ? { cal_max: volumesSpec[idx].cal_max } : {}),
          })));
          for (let idx = 0; idx < resolved.length; idx++) {
            const vol = nv.volumes[idx];
            if (vol && volumesSpec[idx].path && !isRemoteUrl(volumesSpec[idx].path!)) {
              volumeWorkspacePaths.set(vol.id, normalizeWorkspacePath(volumesSpec[idx].path!));
            }
            recordVolumeMetadata(vol as unknown as { id: string; name?: string; hdr?: { scl_slope?: number; scl_inter?: number } }, resolved[idx]);
          }
          selectedLayer = volumesSpec.length - 1;
        } finally {
          for (const r of resolved) {
            if (r.blobUrl) revokeUrl(r.blobUrl);
          }
        }
      }

      if (meshesSpec.length > 0 && !disposed) {
        const resolved = await resolveLayersBatch(meshesSpec);
        try {
          if (disposed) return;
          await nv.loadMeshes(resolved.map((r, idx) => ({
            url: r.url,
            name: r.name,
            ...(meshesSpec[idx].opacity !== undefined ? { opacity: meshesSpec[idx].opacity } : {}),
          })));
          for (let idx = 0; idx < resolved.length; idx++) {
            const m = nv.meshes[idx];
            if (m && meshesSpec[idx].path && !isRemoteUrl(meshesSpec[idx].path!)) {
              meshWorkspacePaths.set(m.id, normalizeWorkspacePath(meshesSpec[idx].path!));
            }
          }
        } finally {
          for (const r of resolved) {
            if (r.blobUrl) revokeUrl(r.blobUrl);
          }
        }
      }

      if (disposed) return;
      ready = true;
      if (nv.volumes.length > 0 && isCoord3(nv.scene.crosshairPos)) {
        const f3: [number, number, number] = [
          nv.scene.crosshairPos[0],
          nv.scene.crosshairPos[1],
          nv.scene.crosshairPos[2],
        ];
        if (!currentCrosshairVox) {
          const vox = nv.frac2vox(f3, 0);
          if (isCoord3(vox)) {
            currentCrosshairVox = [Math.round(vox[0]), Math.round(vox[1]), Math.round(vox[2])];
          }
        }
        if (!currentCrosshairMM) {
          const rawMM = nv.frac2mm(f3, 0, true);
          if (isCoord3(rawMM)) {
            const scale = bgSpatialScaleMm();
            currentCrosshairMM = [rawMM[0] * scale, rawMM[1] * scale, rawMM[2] * scale];
          }
        }
      }
      syncLayerControls();
      void detectDwiSidecarsForBackground();
      void detectMotionSidecarForBackground();
      if (bannerEl && !bannerEl.classList.contains("nv-banner-error")) bannerEl.hidden = true;
      if (!currentCrosshair) {
        const parts: string[] = [];
        if (nv.volumes.length) parts.push(`${nv.volumes.length} volume${nv.volumes.length === 1 ? "" : "s"}`);
        if (nv.meshes.length) parts.push(`${nv.meshes.length} mesh${nv.meshes.length === 1 ? "" : "es"}`);
        footer.textContent = parts.length ? `Ready (${parts.join(", ")})` : "Ready";
      }
      nv.resizeListener();
      emitStateChange();
    } catch (err) {
      if (disposed) return;
      errorText = err instanceof Error ? err.message : String(err);
      showBanner(`NiiVue could not open this file: ${errorText}`, true);
      footer.textContent = "Failed to load";
    }
  })();

  function dispose(): void {
    if (disposed) return;
    resetFmriQcUi();
    resetClustersUi();
    dwiDetectGen++;
    motionDetectGen++;
    motionQc = undefined;
    renderedMotionKey = undefined;
    stopCinePlayback();
    disposed = true;
    ready = false;
    stateListeners.clear();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    syncController.dispose();
    resizeObserver.disconnect();
    document.removeEventListener("click", closeOverlayMenu);
    for (const url of activeUrls) URL.revokeObjectURL(url);
    activeUrls.clear();
    try {
      (nv as unknown as { cleanup?: () => void }).cleanup?.();
    } catch {}
    try {
      const gl = (nv as unknown as { gl?: WebGL2RenderingContext | WebGLRenderingContext }).gl;
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {}
    try {
      (nv as unknown as { closeDrawing?: () => void }).closeDrawing?.();
    } catch {}
    canvas.remove();
    root.remove();
  }

  return {
    element: root,
    resize: () => {
      if (!disposed && ready) {
        try { nv.resizeListener(); } catch {}
      }
    },
    dispose,
    state: snapshotState,
    subscribeState,
    setSliceType,
    setColormap,
    setOpacity,
    setActiveLayer,
    setWindowRange,
    autoWindowRange,
    setFrame4D,
    setCinePlayback,
    setDrawing,
    undoDrawing,
    drawRoiVoxel,
    getRoiStats,
    getMultiLabelRoiStats,
    runQuickOp,
    getTimeSeries,
    computeFmriQc,
    computeClusters,
    applyClusterThresholdToDisplay,
    saveClusterMask,
    getDwiInspection: () => dwiInspection,
    getMotionQc: () => motionQc,
    setCrosshairSync,
    setCrosshairMM,
    setVoxel,
    loadLabelAtlas,
    clearLabelAtlas,
    exportSceneBookmark,
    saveSceneBookmark,
    loadSceneBookmark,
    saveDrawingToWorkspace,
    exportDrawingBytes,
    addOverlay,
    saveScreenshot,
  };
}
