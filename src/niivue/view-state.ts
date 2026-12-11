import type { Niivue } from "@niivue/niivue";
import { rasVoxelToNativeIjk, type NiiVueVolumeLike } from "./analysis.ts";
import { coordinateSpaceLabel, type BackgroundSpaceLike } from "./atlas.ts";
import {
  activeVolumeIndex,
  useQFormNotSForm,
  type NiivueDomRefs,
  type NiivueViewState,
} from "./view-context.ts";
import type { NiivueState } from "./view-types.ts";

export interface StateTrackerDeps {
  nv: Pick<Niivue, "volumes" | "meshes" | "opts">;
  dom: Pick<NiivueDomRefs, "footer">;
  state: NiivueViewState;
  isCrosshairSynced: () => boolean;
  isCinePlaying: () => boolean;
  getCineFps: () => number;
  getDwiInspection: () => NiivueState["dwiInspection"];
  getMotionQc: () => NiivueState["motionQc"];
  getFmriQc: (bgId: string | undefined) => NiivueState["fmriQc"];
  getLastClusters: () => NiivueState["clusters"];
  getRegQcMode?: () => NiivueState["regQcMode"];
  getRegQcWipe?: () => number;
  getRegQcTiles?: () => number;
  getClipPlane?: () => NiivueState["clipPlane"];
}

export function createStateTracker(deps: StateTrackerDeps) {
  const { nv, dom, state } = deps;

  function currentCoordSpace(): "MNI" | "World (mm)" {
    const bg = nv.volumes[0] as unknown as (BackgroundSpaceLike & { id?: string }) | undefined;
    const xform = bg?.id ? state.volumeXformCode.get(bg.id) : undefined;
    return coordinateSpaceLabel(bg?.hdr, useQFormNotSForm(nv), xform);
  }

  function snapshotState(): NiivueState {
    const idx = activeVolumeIndex(nv, state.selectedLayer);
    const activeVol = idx >= 0 ? nv.volumes[idx] : undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike | undefined;
    const calMin =
      typeof activeVol?.cal_min === "number" && Number.isFinite(activeVol.cal_min)
        ? activeVol.cal_min
        : undefined;
    const calMax =
      typeof activeVol?.cal_max === "number" && Number.isFinite(activeVol.cal_max)
        ? activeVol.cal_max
        : undefined;
    const crosshairIjk =
      bg && state.currentCrosshairVox
        ? rasVoxelToNativeIjk(bg, state.currentCrosshairVox)
        : undefined;
    const bgId = nv.volumes[0]?.id;
    const meshIdx = nv.meshes.length > 0 ? Math.max(0, Math.min(state.selectedMesh, nv.meshes.length - 1)) : -1;
    const activeMeshObj = meshIdx >= 0 ? (nv.meshes[meshIdx] as unknown as { id: string; opacity?: number; fiberRadius?: number; fiberColor?: string }) : undefined;
    return {
      ready: state.ready,
      error: state.errorText,
      volumes: nv.volumes.length,
      meshes: nv.meshes.length,
      activeLayer: idx,
      activeMesh: meshIdx >= 0 ? meshIdx : undefined,
      meshShader: activeMeshObj ? (state.meshShaderNames.get(activeMeshObj.id) ?? "Phong") : undefined,
      meshOpacity: activeMeshObj && typeof activeMeshObj.opacity === "number" ? activeMeshObj.opacity : undefined,
      fiberRadius: activeMeshObj && typeof activeMeshObj.fiberRadius === "number" ? activeMeshObj.fiberRadius : undefined,
      fiberColor: activeMeshObj && typeof activeMeshObj.fiberColor === "string" ? activeMeshObj.fiberColor : undefined,
      colormap: state.currentColormap,
      sliceType: state.currentSliceType,
      crosshair: state.currentCrosshair || dom.footer.textContent || "",
      crosshairMM: state.currentCrosshairMM
        ? ([...state.currentCrosshairMM] as [number, number, number])
        : undefined,
      crosshairVox: state.currentCrosshairVox
        ? ([...state.currentCrosshairVox] as [number, number, number])
        : undefined,
      crosshairIjk,
      calMin,
      calMax,
      hasDrawing: state.hasDrawing,
      drawingRevision: state.drawingRevision,
      backgroundPath: bgId ? state.volumeWorkspacePaths.get(bgId) : undefined,
      lastSavedRoi: state.lastSavedRoi ? { ...state.lastSavedRoi } : undefined,
      crosshairSynced: deps.isCrosshairSynced(),
      drawingEnabled: state.drawingEnabled,
      penValue: state.currentPenValue,
      frame4D: state.currentFrame4D,
      totalFrames4D: state.totalFrames4D,
      cinePlaying: deps.isCinePlaying(),
      cineFps: deps.getCineFps(),
      coordinateSpace: currentCoordSpace(),
      atlasPath: state.loadedAtlas?.path,
      atlasHit: state.lastAtlasHit,
      atlasMismatch: state.lastAtlasMismatch,
      dwiInspection: deps.getDwiInspection(),
      motionQc: deps.getMotionQc(),
      fmriQc: deps.getFmriQc(bgId),
      clusters: deps.getLastClusters(),
      regQcMode: deps.getRegQcMode?.(),
      regQcWipe: deps.getRegQcWipe?.(),
      regQcTiles: deps.getRegQcTiles?.(),
      clipPlane: deps.getClipPlane?.(),
    };
  }

  function emitStateChange(): void {
    if (state.disposed || state.stateListeners.size === 0) return;
    const snap = snapshotState();
    for (const listener of [...state.stateListeners]) {
      try {
        listener(snap);
      } catch {}
    }
  }

  function subscribeState(listener: (state: NiivueState) => void): () => void {
    state.stateListeners.add(listener);
    if (!state.disposed && state.ready) {
      try {
        listener(snapshotState());
      } catch {}
    }
    return () => {
      state.stateListeners.delete(listener);
    };
  }

  return {
    currentCoordSpace,
    snapshotState,
    emitStateChange,
    subscribeState,
  };
}
