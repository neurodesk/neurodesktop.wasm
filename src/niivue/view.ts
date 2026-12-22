import { Niivue } from "@niivue/niivue";
import type { NiivueHostIO } from "./host-io.ts";
import { createLayerResolver, normalizeWorkspacePath } from "./layer-source.ts";
import { createCineController } from "./view-cine.ts";
import { createClustersSection } from "./view-clusters.ts";
import {
  activeVolumeIndex,
  backgroundFrame4D,
  createNiivueViewState,
  showBanner,
  useQFormNotSForm,
} from "./view-context.ts";
import { createCrosshairSection } from "./view-crosshair.ts";
import { buildNiivueDom } from "./view-dom.ts";
import { createHistogramSection } from "./view-histogram.ts";
import { runNiivueInit } from "./view-init.ts";
import { createLayerControls } from "./view-layers.ts";
import { createMeshSection } from "./view-mesh.ts";
import { createQcSection } from "./view-qc.ts";
import { createRegQcSection } from "./view-regqc.ts";
import { createRoiSection } from "./view-roi.ts";
import { createSceneSection } from "./view-scene.ts";
import { createStateTracker } from "./view-state.ts";
import { wireNiivueToolbarEvents } from "./view-toolbar-events.ts";
import type {
  ClusterMaskSaveResult,
  NiivueController,
  NiivueLayerSpec,
  NiivueOpenSpec,
  NiivueState,
  RegQcMode,
} from "./view-types.ts";

export { normalizeWorkspacePath };
export type {
  ClusterMaskSaveResult,
  NiivueController,
  NiivueHostIO,
  NiivueLayerSpec,
  NiivueOpenSpec,
  NiivueState,
};

/**
 * Production wiring between `createLayerControls` and `createRegQcSection` for overlay
 * attachments:
 * - Preserves `state.selectedLayer` whenever a Registration QC comparison mode is active.
 * - Invalidates in-flight Volume Math on any unrelated overlay attachment without disturbing
 *   active Registration QC modes, and syncs RegQC controls (e.g. revealing comparison UI when
 *   a cluster mask becomes the first overlay).
 * - Preserves an active Registration QC mode when Volume Math's own delayed preview attaches
 *   (`skipMathReset: true`).
 */
export function createOverlaySyncHooks(deps: {
  getRegQc: () => {
    getMode: () => RegQcMode;
    resetForSceneChange: () => void;
    resetVolumeMath: () => void;
    resetVolumetry: () => void;
    syncControls: () => void;
  };
  addOverlayRaw: (
    layer: NiivueLayerSpec,
    opts?: {
      preserveSelectedLayer?: boolean;
      expectedBackgroundId?: string;
      shouldAbort?: () => boolean;
      skipMathReset?: boolean;
    },
  ) => Promise<boolean>;
  onAfterSync?: () => void;
}) {
  return {
    shouldPreserveSelectedLayer: () => deps.getRegQc().getMode() !== "blend",
    onOverlayAttached: (opts?: { skipMathReset?: boolean; selectedLayerChanged?: boolean }) => {
      if (!opts?.skipMathReset) {
        deps.getRegQc().resetVolumeMath();
      }
      if (opts?.selectedLayerChanged) {
        deps.getRegQc().resetVolumetry();
      }
      deps.getRegQc().syncControls();
    },
    addOverlayAndSync: async (
      layer: NiivueLayerSpec,
      opts?: {
        preserveSelectedLayer?: boolean;
        expectedBackgroundId?: string;
        shouldAbort?: () => boolean;
        skipMathReset?: boolean;
      },
    ): Promise<boolean> => {
      if (!opts?.skipMathReset) {
        deps.getRegQc().resetForSceneChange();
      }
      const added = await deps.addOverlayRaw(layer, opts);
      deps.getRegQc().syncControls();
      deps.onAfterSync?.();
      return added;
    },
  };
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
  const dom = buildNiivueDom(container, spec, io);
  const state = createNiivueViewState(spec.volumes?.[0]?.colormap ?? "gray");

  const nv = new Niivue({
    backColor: [0.08, 0.09, 0.11, 1],
    show3Dcrosshair: true,
    dragAndDropEnabled: false,
  });

  const layerResolver = createLayerResolver(io, {
    useQFormNotSForm: () => useQFormNotSForm(nv),
    onWarn: (msg) => showBanner(dom, state, msg),
  });

  // Forward-declared bridges so extracted sections stay acyclic while referencing peer actions.
  const emitStateChange = () => stateTracker.emitStateChange();

  function updateAnalysisVisibility(): void {
    const hasDwi = Boolean(qcSection.getDwiInspection());
    dom.roiStatsEl.hidden = !state.showRoiStats;
    qcSection.tsWrap.hidden = !state.showPlot4D;
    clustersSection.element.hidden = !state.showClusters;
    qcSection.dwiBadgeEl.hidden = !hasDwi;
    dom.analysisPanel.hidden = !state.showRoiStats && !state.showPlot4D && !state.showClusters && !hasDwi;
    if (dom.roiStatsBtn) {
      dom.roiStatsBtn.classList.toggle("nv-btn-active", state.showRoiStats);
      dom.roiStatsBtn.setAttribute("aria-pressed", String(state.showRoiStats));
    }
    if (dom.plot4dBtn) {
      dom.plot4dBtn.classList.toggle("nv-btn-active", state.showPlot4D);
      dom.plot4dBtn.setAttribute("aria-pressed", String(state.showPlot4D));
    }
    if (dom.clustersBtn) {
      dom.clustersBtn.classList.toggle("nv-btn-active", state.showClusters);
      dom.clustersBtn.setAttribute("aria-pressed", String(state.showClusters));
    }
    if (!state.disposed && state.ready) {
      try {
        nv.resizeListener();
      } catch {}
    }
  }

  const qcSection = createQcSection({
    nv,
    io,
    volumeScaling: state.volumeScaling,
    volumeScalingUnverified: state.volumeScalingUnverified,
    volumeWorkspacePaths: state.volumeWorkspacePaths,
    isDisposed: () => state.disposed,
    isReady: () => state.ready,
    isPlot4DVisible: () => state.showPlot4D,
    getCrosshairVox: () => state.currentCrosshairVox,
    backgroundFrame4D: () => backgroundFrame4D(nv),
    updateAnalysisVisibility,
    showBanner: (msg, isError, autoHideMs) => showBanner(dom, state, msg, isError, autoHideMs),
    emitStateChange,
  });

  const clustersSection = createClustersSection({
    nv,
    io,
    volumeScaling: state.volumeScaling,
    volumeXformCode: state.volumeXformCode,
    volumeRawHeader: state.volumeRawHeader,
    volumeWorkspacePaths: state.volumeWorkspacePaths,
    isDisposed: () => state.disposed,
    isReady: () => state.ready,
    getSelectedLayer: () => state.selectedLayer,
    getLoadedAtlas: () => state.loadedAtlas,
    useQFormNotSForm: () => useQFormNotSForm(nv),
    isVisible: () => state.showClusters,
    applyWorldMMWithBounds: (mm) => crosshairSection.applyWorldMMWithBounds(mm),
    emitLocalMM: (mm) => crosshairSection.syncController.emitLocalMM(mm),
    showBanner: (msg, isError, autoHideMs) => showBanner(dom, state, msg, isError, autoHideMs),
    syncLayerControls: () => layerControls.syncLayerControls(),
    emitStateChange,
    addOverlay: async (layer, opts) => {
      await layerControls.addOverlay(layer, opts);
    },
  });

  dom.analysisPanel.append(qcSection.dwiBadgeEl, dom.roiStatsEl, qcSection.tsWrap, clustersSection.element);

  const roiSection = createRoiSection({
    nv,
    io,
    spec,
    dom,
    state,
    emitStateChange,
  });

  const cineController = createCineController({
    nv,
    cineBtn: dom.cineBtn,
    cineFpsSelect: dom.cineFpsSelect,
    frameInput: dom.frameInput,
    frameLabel: dom.frameLabel,
    isDisposed: () => state.disposed,
    isReady: () => state.ready,
    activeVolumeIndex: () => activeVolumeIndex(nv, state.selectedLayer),
    getCurrentFrame4D: () => state.currentFrame4D,
    setCurrentFrame4D: (frame) => {
      state.currentFrame4D = frame;
    },
    refreshRoiStatsPanel: () => roiSection.refreshRoiStatsPanel(),
    refreshTimeSeriesPanel: () => qcSection.refreshTimeSeriesPanel(),
    refreshRegQc: () => regQcSection.syncControls(),
    refreshHistogram: () => {
      if (histogramSection.isVisible()) histogramSection.refresh();
    },
    emitStateChange,
  });

  const stateTracker = createStateTracker({
    nv,
    dom,
    state,
    isCrosshairSynced: () => crosshairSection.syncController.isEnabled(),
    isCinePlaying: () => cineController.isPlaying(),
    getCineFps: () => cineController.getFps(),
    getDwiInspection: () => qcSection.getDwiInspection(),
    getMotionQc: () => qcSection.getMotionQc(),
    getFmriQc: (bgId) => qcSection.getFmriQc(bgId),
    getLastClusters: () => clustersSection.getLastClusters(),
    getRegQcMode: () => regQcSection.getMode(),
    getRegQcWipe: () => regQcSection.getWipeFraction(),
    getRegQcTiles: () => regQcSection.getCheckerTiles(),
    getClipPlane: () => regQcSection.getClipPlane(),
  });

  const crosshairSection = createCrosshairSection({
    nv,
    io,
    dom,
    state,
    currentCoordSpace: () => stateTracker.currentCoordSpace(),
    isCinePlaying: () => cineController.isPlaying(),
    refreshTimeSeriesPanel: () => qcSection.refreshTimeSeriesPanel(),
    emitStateChange,
  });

  const overlaySyncHooks = createOverlaySyncHooks({
    getRegQc: () => regQcSection,
    addOverlayRaw: (layer, opts) => layerControls.addOverlay(layer, opts),
    onAfterSync: () => {
      if (histogramSection.isVisible()) histogramSection.refresh();
    },
  });

  const layerControls = createLayerControls({
    nv,
    spec,
    io,
    dom,
    state,
    layerResolver,
    getLastClustersVolumeId: () => clustersSection.getLastClusters()?.volumeId,
    resetClustersUi: () => clustersSection.reset(),
    updateAnalysisVisibility,
    refreshRoiStatsPanel: () => roiSection.refreshRoiStatsPanel(),
    refreshTimeSeriesPanel: () => qcSection.refreshTimeSeriesPanel(),
    shouldPreserveSelectedLayer: overlaySyncHooks.shouldPreserveSelectedLayer,
    onOverlayAttached: overlaySyncHooks.onOverlayAttached,
    emitStateChange,
  });

  const addOverlayAndSync = overlaySyncHooks.addOverlayAndSync;

  const meshSection = createMeshSection({
    nv,
    io,
    state,
    layerResolver,
    emitStateChange,
  });

  const histogramSection = createHistogramSection({
    nv,
    state,
    setWindowRange: (calMin, calMax) => layerControls.setWindowRange(calMin, calMax),
  });

  const regQcSection = createRegQcSection({
    nv,
    io,
    dom,
    state,
    addOverlay: addOverlayAndSync,
    emitStateChange,
  });

  if (dom.histBtn) {
    dom.histBtn.addEventListener("click", () => {
      const next = !histogramSection.isVisible();
      histogramSection.setVisible(next);
      dom.histBtn!.classList.toggle("nv-btn-active", next);
      dom.histBtn!.setAttribute("aria-pressed", String(next));
      if (!state.disposed && state.ready) {
        try {
          nv.resizeListener();
        } catch {}
      }
    });
  }

  if (spec.showToolbar !== false) {
    dom.stage.before(meshSection.element, regQcSection.element);
    // Keep histogram, volumetry, and math panels AFTER `dom.stage` so the main NiiVue WebGL `<canvas>` remains the first `<canvas>` in DOM order.
    dom.stage.after(histogramSection.element, regQcSection.volumetryElement, regQcSection.mathElement);
  }

  const sceneSection = createSceneSection({
    nv,
    io,
    dom,
    state,
    layerResolver,
    formatFooterReadout: (raw) => crosshairSection.formatFooterReadout(raw),
    stopCinePlayback: () => cineController.stop(),
    resetFmriQcUi: () => qcSection.resetFmriQcUi(),
    resetClustersUi: () => clustersSection.reset(),
    resetSidecars: () => qcSection.resetSidecars(),
    syncLayerControls: () => layerControls.syncLayerControls(),
    syncMeshControls: () => meshSection.syncMeshControls(),
    syncRegQcControls: () => regQcSection.syncControls(),
    resetRegQc: () => regQcSection.resetForSceneChange(),
    getClipPlane: () => regQcSection.getClipPlane(),
    setClipPlane: (cp) => regQcSection.setClipPlane(cp),
    applyMeshBookmarkSettings: (idx, bm) => meshSection.applyMeshBookmarkSettings(idx, bm),
    addMeshLayerOverlay: (layer, idx) => meshSection.addMeshLayerOverlay(layer, idx),
    detectDwiSidecarsForBackground: () => qcSection.detectDwiSidecarsForBackground(),
    detectMotionSidecarForBackground: () => qcSection.detectMotionSidecarForBackground(),
    setSliceType: (kind) => layerControls.setSliceType(kind),
    setFrame4D: (frame) => cineController.setFrame4D(frame),
    applyWorldMM: (mm) => crosshairSection.applyWorldMM(mm),
    emitStateChange,
  });

  nv.onDrawingChanged = () => roiSection.handleDrawingChanged();
  nv.onLocationChange = (data: unknown) => crosshairSection.handleLocationChange(data);
  nv.onFrameChange = (vol, frame) => {
    cineController.handleNativeFrameChange(vol as unknown as { id?: string; nFrame4D?: number }, frame);
  };

  const toolbarEvents = wireNiivueToolbarEvents({
    nv,
    io,
    dom,
    state,
    setSliceType: (kind) => layerControls.setSliceType(kind),
    setActiveLayer: (idx) => {
      regQcSection.resetForSceneChange();
      layerControls.setActiveLayer(idx);
      if (histogramSection.isVisible()) histogramSection.refresh();
    },
    setColormap: (cmap) => layerControls.setColormap(cmap),
    setOpacity: (op) => {
      if (regQcSection.getMode() !== "blend") regQcSection.resetForSceneChange();
      layerControls.setOpacity(op);
    },
    setWindowRange: (lo, hi) => {
      layerControls.setWindowRange(lo, hi);
      if (histogramSection.isVisible()) histogramSection.refresh();
    },
    autoWindowRange: () => {
      layerControls.autoWindowRange();
      if (histogramSection.isVisible()) histogramSection.refresh();
    },
    runQuickOp: (op) => {
      regQcSection.resetForSceneChange();
      return layerControls.runQuickOp(op);
    },
    isCinePlaying: () => cineController.isPlaying(),
    getCineFps: () => cineController.getFps(),
    setCineFps: (fps) => cineController.setFps(fps),
    stopCinePlayback: () => cineController.stop(),
    setCinePlayback: (playing, fps) => cineController.setCinePlayback(playing, fps),
    setFrame4D: (frame) => cineController.setFrame4D(frame),
    loadLabelAtlas: (p, lut) => sceneSection.loadLabelAtlas(p, lut),
    clearLabelAtlas: () => sceneSection.clearLabelAtlas(),
    saveSceneBookmark: () => sceneSection.saveSceneBookmark(),
    loadSceneBookmark: (p) => sceneSection.loadSceneBookmark(p),
    setDrawing: (en, pen) => roiSection.setDrawing(en, pen),
    undoDrawing: () => roiSection.undoDrawing(),
    saveDrawingToWorkspace: () => roiSection.saveDrawingToWorkspace(),
    updateAnalysisVisibility,
    refreshRoiStatsPanel: () => roiSection.refreshRoiStatsPanel(),
    refreshTimeSeriesPanel: () => qcSection.refreshTimeSeriesPanel(),
    hasClusters: () => Boolean(clustersSection.getLastClusters()),
    renderClustersTable: () => clustersSection.renderTable(),
    isCrosshairSynced: () => crosshairSection.syncController.isEnabled(),
    setCrosshairSync: (en) => crosshairSection.setCrosshairSync(en),
    addOverlay: async (layer) => {
      await addOverlayAndSync(layer);
    },
    addMeshOverlay: (layer) => meshSection.addMeshOverlay(layer),
    saveScreenshot: () => layerControls.saveScreenshot(),
  });

  void runNiivueInit({
    nv,
    spec,
    dom,
    state,
    layerResolver,
    syncLayerControls: () => layerControls.syncLayerControls(),
    syncMeshControls: () => meshSection.syncMeshControls(),
    syncRegQcControls: () => regQcSection.syncControls(),
    setRegQcMode: (mode) => regQcSection.setRegQcMode(mode),
    detectDwiSidecarsForBackground: () => qcSection.detectDwiSidecarsForBackground(),
    detectMotionSidecarForBackground: () => qcSection.detectMotionSidecarForBackground(),
    emitStateChange,
  });

  function dispose(): void {
    if (state.disposed) return;
    regQcSection.dispose();
    qcSection.resetFmriQcUi();
    clustersSection.reset();
    qcSection.resetSidecars();
    cineController.dispose();
    state.disposed = true;
    state.ready = false;
    state.stateListeners.clear();
    crosshairSection.syncController.dispose();
    toolbarEvents.dispose();
    layerResolver.dispose();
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
    dom.canvas.remove();
    dom.root.remove();
  }

  return {
    element: dom.root,
    resize: () => {
      if (!state.disposed && state.ready) {
        try {
          nv.resizeListener();
        } catch {}
      }
    },
    dispose,
    state: stateTracker.snapshotState,
    subscribeState: stateTracker.subscribeState,
    setSliceType: layerControls.setSliceType,
    setColormap: layerControls.setColormap,
    setOpacity: (op) => {
      if (regQcSection.getMode() !== "blend") regQcSection.resetForSceneChange();
      layerControls.setOpacity(op);
    },
    setActiveLayer: (idx) => {
      regQcSection.resetForSceneChange();
      layerControls.setActiveLayer(idx);
    },
    setWindowRange: (calMin, calMax) => {
      layerControls.setWindowRange(calMin, calMax);
      if (histogramSection.isVisible()) histogramSection.refresh();
    },
    autoWindowRange: () => {
      const r = layerControls.autoWindowRange();
      if (histogramSection.isVisible()) histogramSection.refresh();
      return r;
    },
    setFrame4D: (frame) => cineController.setFrame4D(frame),
    setCinePlayback: (playing, fps) => cineController.setCinePlayback(playing, fps),
    setDrawing: roiSection.setDrawing,
    undoDrawing: roiSection.undoDrawing,
    drawRoiVoxel: roiSection.drawRoiVoxel,
    getRoiStats: roiSection.getRoiStats,
    getMultiLabelRoiStats: roiSection.getMultiLabelRoiStats,
    runQuickOp: (op) => {
      regQcSection.resetForSceneChange();
      return layerControls.runQuickOp(op);
    },
    getTimeSeries: (voxRAS) => qcSection.getTimeSeries(voxRAS),
    computeFmriQc: () => qcSection.computeFmriQc(),
    computeClusters: (opts) => clustersSection.computeClusters(opts),
    applyClusterThresholdToDisplay: () => clustersSection.applyClusterThresholdToDisplay(),
    saveClusterMask: (opts) => clustersSection.saveClusterMask(opts),
    getDwiInspection: () => qcSection.getDwiInspection(),
    getMotionQc: () => qcSection.getMotionQc(),
    setCrosshairSync: crosshairSection.setCrosshairSync,
    setCrosshairMM: crosshairSection.setCrosshairMM,
    setVoxel: crosshairSection.setVoxel,
    loadLabelAtlas: sceneSection.loadLabelAtlas,
    clearLabelAtlas: sceneSection.clearLabelAtlas,
    exportSceneBookmark: sceneSection.exportSceneBookmark,
    saveSceneBookmark: sceneSection.saveSceneBookmark,
    loadSceneBookmark: sceneSection.loadSceneBookmark,
    saveDrawingToWorkspace: roiSection.saveDrawingToWorkspace,
    exportDrawingBytes: roiSection.exportDrawingBytes,
    addOverlay: async (layer) => {
      await addOverlayAndSync(layer);
    },
    addMeshOverlay: meshSection.addMeshOverlay,
    addMeshLayerOverlay: meshSection.addMeshLayerOverlay,
    setMeshOpacity: meshSection.setMeshOpacity,
    setMeshShader: meshSection.setMeshShader,
    setFiberRadius: meshSection.setFiberRadius,
    setFiberColor: meshSection.setFiberColor,
    setRegQcMode: regQcSection.setComparisonMode,
    getRegQcMetrics: regQcSection.getMetrics,
    saveRegQcReportPng: regQcSection.saveRegQcReportPng,
    getVolumeHistogram: histogramSection.refresh,
    setClipPlane: regQcSection.setClipPlane,
    computeBrainMask: regQcSection.runBrainMask,
    computeAtlasVolumetry: regQcSection.computeAtlasVolumetry,
    saveAtlasVolumetryTsv: regQcSection.saveAtlasVolumetryTsv,
    runVolumeMath: regQcSection.runVolumeMath,
    saveScreenshot: layerControls.saveScreenshot,
  } satisfies NiivueController;
}
