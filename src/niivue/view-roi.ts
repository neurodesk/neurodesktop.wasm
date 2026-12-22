import type { Niivue } from "@niivue/niivue";
import {
  computeDrawnRoiStats,
  computeMultiLabelRoiStats,
  type NiiVueVolumeLike,
  type RoiStats,
} from "./analysis.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { renderRoiStatsPanel } from "./panels.ts";
import {
  backgroundFrame4D,
  computeHasDrawing,
  showBanner,
  type NiivueDomRefs,
  type NiivueViewState,
} from "./view-context.ts";
import { createDrawingSaver } from "./view-drawing.ts";
import type { NiivueOpenSpec } from "./view-types.ts";

export interface RoiSectionDeps {
  nv: Niivue;
  io: NiivueHostIO;
  spec: NiivueOpenSpec;
  dom: Pick<NiivueDomRefs, "roiStatsEl" | "drawSelect" | "undoBtn" | "saveRoiBtn" | "bannerEl">;
  state: NiivueViewState;
  emitStateChange: () => void;
}

export function createRoiSection(deps: RoiSectionDeps) {
  const { nv, io, spec, dom, state } = deps;

  function getRoiStats(label?: number): RoiStats | undefined {
    if (state.disposed || !state.ready || !nv.volumes.length) return undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const targetLabel = label !== undefined ? label : state.currentPenValue > 0 ? state.currentPenValue : 0;
    return computeDrawnRoiStats(bg, nv.drawBitmap, targetLabel, backgroundFrame4D(nv), state.volumeScaling.get(bg.id));
  }

  function getMultiLabelRoiStats(): RoiStats[] {
    if (state.disposed || !state.ready || !nv.volumes.length) return [];
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    return computeMultiLabelRoiStats(bg, nv.drawBitmap, backgroundFrame4D(nv), state.volumeScaling.get(bg.id));
  }

  function refreshRoiStatsPanel(): void {
    if (!state.showRoiStats || state.disposed || !state.ready) return;
    const bg = nv.volumes[0];
    renderRoiStatsPanel(dom.roiStatsEl, {
      allRows: getMultiLabelRoiStats(),
      currentPenValue: state.currentPenValue,
      bgFrame: backgroundFrame4D(nv),
      layerTag: nv.volumes.length > 1 && bg?.name ? ` · ${bg.name}` : "",
      scalingUnverified: Boolean(bg && state.volumeScalingUnverified.has(bg.id)),
    });
  }

  function setDrawing(enabled: boolean, penValue = state.currentPenValue): void {
    state.drawingEnabled = enabled;
    state.currentPenValue = penValue;
    if (dom.drawSelect) dom.drawSelect.value = enabled ? String(penValue) : "off";
    if (dom.undoBtn) dom.undoBtn.hidden = !enabled;
    if (dom.saveRoiBtn) dom.saveRoiBtn.hidden = !enabled;
    if (!state.disposed && state.ready) {
      nv.setDrawingEnabled(enabled);
      if (enabled) nv.setPenValue(penValue, true);
    }
    refreshRoiStatsPanel();
  }

  function undoDrawing(): void {
    if (!state.disposed && state.ready && state.drawingEnabled) {
      nv.drawUndo();
      state.hasDrawing = computeHasDrawing(nv);
      state.drawingRevision += 1;
      refreshRoiStatsPanel();
      deps.emitStateChange();
    }
  }

  function drawRoiVoxel(rx: number, ry: number, rz: number, penValue = state.currentPenValue): void {
    if (state.disposed || !state.ready || !nv.volumes.length) return;
    if (!state.drawingEnabled) setDrawing(true, penValue);
    if (!nv.drawBitmap) nv.createEmptyDrawing();
    nv.drawPt(Math.round(rx), Math.round(ry), Math.round(rz), penValue);
    nv.refreshDrawing(true);
    state.hasDrawing = penValue > 0 ? true : computeHasDrawing(nv);
    state.drawingRevision += 1;
    refreshRoiStatsPanel();
    deps.emitStateChange();
  }

  function handleDrawingChanged(): void {
    if (state.disposed) return;
    state.hasDrawing = computeHasDrawing(nv);
    state.drawingRevision += 1;
    refreshRoiStatsPanel();
    deps.emitStateChange();
  }

  const drawingSaver = createDrawingSaver({
    nv,
    io,
    spec,
    volumeWorkspacePaths: state.volumeWorkspacePaths,
    isDisposed: () => state.disposed,
    isReady: () => state.ready,
    onSavedRoi: (roi) => {
      state.lastSavedRoi = roi;
      deps.emitStateChange();
    },
    showBanner: (msg, isError, autoHideMs) => showBanner(dom, state, msg, isError, autoHideMs),
  });

  return {
    getRoiStats,
    getMultiLabelRoiStats,
    refreshRoiStatsPanel,
    setDrawing,
    undoDrawing,
    drawRoiVoxel,
    handleDrawingChanged,
    saveDrawingToWorkspace: (targetPath?: string, opts?: { silent?: boolean }) =>
      drawingSaver.saveDrawingToWorkspace(targetPath, opts),
    exportDrawingBytes: () => drawingSaver.exportDrawingBytes(),
  };
}
