import { SLICE_TYPE, type Niivue } from "@niivue/niivue";
import { isMeshFile } from "./formats.ts";
import { baseName, isRemoteUrl, normalizeWorkspacePath, type LayerResolver } from "./layer-source.ts";
import {
  bgSpatialScaleMm,
  isCoord3,
  recordVolumeMetadata,
  showBanner,
  type NiivueDomRefs,
  type NiivueViewState,
} from "./view-context.ts";
import { resolveSliceType, type NiivueLayerSpec, type NiivueOpenSpec } from "./view-types.ts";

export interface NiivueInitDeps {
  nv: Pick<
    Niivue,
    | "volumes"
    | "meshes"
    | "scene"
    | "attachToCanvas"
    | "setSliceType"
    | "loadVolumes"
    | "loadMeshes"
    | "frac2vox"
    | "frac2mm"
    | "resizeListener"
  >;
  spec: NiivueOpenSpec;
  dom: Pick<NiivueDomRefs, "canvas" | "sliceSelect" | "bannerEl" | "footer">;
  state: NiivueViewState;
  layerResolver: Pick<LayerResolver, "resolveLayersBatch" | "revokeUrl">;
  syncLayerControls: () => void;
  syncMeshControls?: () => void;
  syncRegQcControls?: () => void;
  setRegQcMode?: (mode: import("./view-types.ts").RegQcMode) => void;
  detectDwiSidecarsForBackground: () => Promise<void>;
  detectMotionSidecarForBackground: () => Promise<void>;
  emitStateChange: () => void;
}

export async function runNiivueInit(deps: NiivueInitDeps): Promise<void> {
  const { nv, spec, dom, state, layerResolver } = deps;
  try {
    const volumesSpec: NiivueLayerSpec[] = [];
    const meshesSpec: NiivueLayerSpec[] = [...(spec.meshes ?? [])];
    for (const item of spec.volumes ?? []) {
      const name = item.name ?? baseName(item.path ?? item.url ?? "");
      if (isMeshFile(name)) meshesSpec.push(item);
      else volumesSpec.push(item);
    }

    const onlyMeshes = volumesSpec.length === 0 && meshesSpec.length > 0;
    state.currentSliceType = resolveSliceType(spec.sliceType, onlyMeshes);
    if (dom.sliceSelect) {
      const nameMap: Record<number, string> = {
        [SLICE_TYPE.AXIAL]: "axial",
        [SLICE_TYPE.CORONAL]: "coronal",
        [SLICE_TYPE.SAGITTAL]: "sagittal",
        [SLICE_TYPE.MULTIPLANAR]: "multiplanar",
        [SLICE_TYPE.RENDER]: "render",
      };
      dom.sliceSelect.value = nameMap[state.currentSliceType] ?? "multiplanar";
    }

    await nv.attachToCanvas(dom.canvas);
    if (state.disposed) return;
    nv.setSliceType(state.currentSliceType);

    if (volumesSpec.length > 0) {
      const resolved = await layerResolver.resolveLayersBatch(volumesSpec);
      try {
        if (state.disposed) return;
        await nv.loadVolumes(
          resolved.map((r, idx) => ({
            url: r.url,
            name: r.name,
            colormap: volumesSpec[idx].colormap ?? (idx === 0 ? "gray" : "hot"),
            opacity: volumesSpec[idx].opacity ?? (idx === 0 ? 1 : 0.65),
            ...(r.urlImgData ? { urlImgData: r.urlImgData } : {}),
            ...(volumesSpec[idx].cal_min !== undefined ? { cal_min: volumesSpec[idx].cal_min } : {}),
            ...(volumesSpec[idx].cal_max !== undefined ? { cal_max: volumesSpec[idx].cal_max } : {}),
          })),
        );
        for (let idx = 0; idx < resolved.length; idx++) {
          const vol = nv.volumes[idx];
          if (vol && volumesSpec[idx].path && !isRemoteUrl(volumesSpec[idx].path!)) {
            state.volumeWorkspacePaths.set(vol.id, normalizeWorkspacePath(volumesSpec[idx].path!));
          }
          recordVolumeMetadata(
            state,
            vol as unknown as { id: string; name?: string; hdr?: { scl_slope?: number; scl_inter?: number } },
            resolved[idx],
          );
        }
        state.selectedLayer = volumesSpec.length - 1;
      } finally {
        for (const r of resolved) {
          if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
        }
      }
    }

    if (meshesSpec.length > 0 && !state.disposed) {
      const resolved = await layerResolver.resolveLayersBatch(meshesSpec);
      try {
        if (state.disposed) return;
        await nv.loadMeshes(
          resolved.map((r, idx) => ({
            url: r.url,
            name: r.name,
            ...(meshesSpec[idx].opacity !== undefined ? { opacity: meshesSpec[idx].opacity } : {}),
          })),
        );
        for (let idx = 0; idx < resolved.length; idx++) {
          const m = nv.meshes[idx];
          if (m && meshesSpec[idx].path && !isRemoteUrl(meshesSpec[idx].path!)) {
            state.meshWorkspacePaths.set(m.id, normalizeWorkspacePath(meshesSpec[idx].path!));
          }
        }
      } finally {
        for (const r of resolved) {
          if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
        }
      }
    }

    if (state.disposed) return;
    state.ready = true;
    if (nv.volumes.length > 0 && isCoord3(nv.scene.crosshairPos)) {
      const f3: [number, number, number] = [
        nv.scene.crosshairPos[0],
        nv.scene.crosshairPos[1],
        nv.scene.crosshairPos[2],
      ];
      if (!state.currentCrosshairVox) {
        const vox = nv.frac2vox(f3, 0);
        if (isCoord3(vox)) {
          state.currentCrosshairVox = [Math.round(vox[0]), Math.round(vox[1]), Math.round(vox[2])];
        }
      }
      if (!state.currentCrosshairMM) {
        const rawMM = nv.frac2mm(f3, 0, true);
        if (isCoord3(rawMM)) {
          const scale = bgSpatialScaleMm(nv);
          state.currentCrosshairMM = [rawMM[0] * scale, rawMM[1] * scale, rawMM[2] * scale];
        }
      }
    }
    deps.syncLayerControls();
    deps.syncMeshControls?.();
    deps.syncRegQcControls?.();
    if (
      spec.regQcMode &&
      spec.regQcMode !== "blend" &&
      nv.volumes.length >= 2 &&
      deps.setRegQcMode
    ) {
      deps.setRegQcMode(spec.regQcMode);
    }
    void deps.detectDwiSidecarsForBackground();
    void deps.detectMotionSidecarForBackground();
    if (dom.bannerEl && !dom.bannerEl.classList.contains("nv-banner-error")) dom.bannerEl.hidden = true;
    if (!state.currentCrosshair) {
      const parts: string[] = [];
      if (nv.volumes.length) parts.push(`${nv.volumes.length} volume${nv.volumes.length === 1 ? "" : "s"}`);
      if (nv.meshes.length) parts.push(`${nv.meshes.length} mesh${nv.meshes.length === 1 ? "" : "es"}`);
      dom.footer.textContent = parts.length ? `Ready (${parts.join(", ")})` : "Ready";
    }
    nv.resizeListener();
    deps.emitStateChange();
  } catch (err) {
    if (state.disposed) return;
    state.errorText = err instanceof Error ? err.message : String(err);
    showBanner(dom, state, `NiiVue could not open this file: ${state.errorText}`, true);
    dom.footer.textContent = "Failed to load";
  }
}
