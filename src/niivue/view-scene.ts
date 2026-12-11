import { SLICE_TYPE, type Niivue } from "@niivue/niivue";
import {
  parseAndValidateSceneBookmark,
  serializeSceneBookmark,
  type NiivueSceneBookmark,
} from "./atlas.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { normalizeWorkspacePath, type LayerResolver } from "./layer-source.ts";
import { buildSceneBookmarkSnapshot, resolveBookmarkSavePath } from "./view-bookmarks.ts";
import {
  computeHasDrawing,
  recordVolumeMetadata,
  showBanner,
  type NiivueDomRefs,
  type NiivueViewState,
} from "./view-context.ts";
import { loadWorkspaceLabelAtlas } from "./view-sidecars.ts";
import { COLORMAPS } from "./view-types.ts";

export interface SceneSectionDeps {
  nv: Pick<Niivue, "volumes" | "meshes" | "drawBitmap" | "loadVolumes" | "loadMeshes" | "updateGLVolume">;
  io: NiivueHostIO;
  dom: Pick<NiivueDomRefs, "bannerEl" | "footer" | "atlasBtn">;
  state: NiivueViewState;
  layerResolver: Pick<LayerResolver, "resolveLayersBatch" | "revokeUrl">;
  formatFooterReadout: (rawString?: string) => string;
  stopCinePlayback: () => void;
  resetFmriQcUi: () => void;
  resetClustersUi: () => void;
  resetSidecars: () => void;
  syncLayerControls: () => void;
  syncMeshControls?: () => void;
  applyMeshBookmarkSettings?: (idx: number, bm: NonNullable<NiivueSceneBookmark["meshes"]>[number]) => void;
  detectDwiSidecarsForBackground: () => Promise<void>;
  detectMotionSidecarForBackground: () => Promise<void>;
  setSliceType: (kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render") => void;
  setFrame4D: (frame: number) => void;
  applyWorldMM: (mm: [number, number, number]) => [number, number, number] | undefined;
  emitStateChange: () => void;
}

export function createSceneSection(deps: SceneSectionDeps) {
  const { nv, io, dom, state, layerResolver } = deps;

  async function loadLabelAtlas(atlasPath: string, lutPath?: string): Promise<{ path: string; lutEntries: number }> {
    const { cleanAtlas, parsed } = await loadWorkspaceLabelAtlas(io, atlasPath, lutPath);
    if (state.disposed) return { path: cleanAtlas, lutEntries: parsed.lut.size };
    state.loadedAtlas = parsed;
    if (dom.atlasBtn) {
      dom.atlasBtn.classList.add("nv-btn-active");
      dom.atlasBtn.title = `Loaded atlas: /data/${cleanAtlas} (${parsed.lut.size} LUT labels). Click to change or clear.`;
    }
    const formatted = deps.formatFooterReadout();
    state.currentCrosshair = formatted;
    dom.footer.textContent = formatted;
    if (state.lastAtlasMismatch) {
      showBanner(dom, state, `Atlas loaded, but lookup is disabled: ${state.lastAtlasMismatch}`, true, 6000);
    } else {
      showBanner(dom, state, `Loaded label atlas /data/${cleanAtlas} (${parsed.lut.size} named label(s)).`, false, 3500);
    }
    return { path: cleanAtlas, lutEntries: parsed.lut.size };
  }

  function clearLabelAtlas(): void {
    state.loadedAtlas = undefined;
    state.lastAtlasHit = undefined;
    state.lastAtlasMismatch = undefined;
    if (dom.atlasBtn) {
      dom.atlasBtn.classList.remove("nv-btn-active");
      dom.atlasBtn.title = "Load or clear a workspace label atlas (.nii/.nii.gz + optional .tsv/.lut)";
    }
    const formatted = deps.formatFooterReadout();
    state.currentCrosshair = formatted;
    dom.footer.textContent = formatted;
  }

  function exportSceneBookmark(): NiivueSceneBookmark {
    const sliceMap: Record<number, NiivueSceneBookmark["sliceType"]> = {
      [SLICE_TYPE.AXIAL]: "axial",
      [SLICE_TYPE.CORONAL]: "coronal",
      [SLICE_TYPE.SAGITTAL]: "sagittal",
      [SLICE_TYPE.MULTIPLANAR]: "multiplanar",
      [SLICE_TYPE.RENDER]: "render",
    };
    return buildSceneBookmarkSnapshot({
      volumes: nv.volumes as unknown as Parameters<typeof buildSceneBookmarkSnapshot>[0]["volumes"],
      meshes: nv.meshes as unknown as Parameters<typeof buildSceneBookmarkSnapshot>[0]["meshes"],
      volumeWorkspacePaths: state.volumeWorkspacePaths,
      meshWorkspacePaths: state.meshWorkspacePaths,
      meshShaderNames: state.meshShaderNames,
      validColormaps: COLORMAPS,
      sliceType: sliceMap[state.currentSliceType] ?? "multiplanar",
      crosshairMM: state.currentCrosshairMM,
      totalFrames4D: state.totalFrames4D,
      currentFrame4D: state.currentFrame4D,
      loadedAtlas: state.loadedAtlas,
    });
  }

  async function saveSceneBookmark(targetPath?: string): Promise<string> {
    if (state.disposed || !state.ready) throw new Error("Viewer is not ready.");
    if (!io.writeFile) throw new Error("Workspace is read-only; cannot save scene bookmark.");
    const bookmark = exportSceneBookmark();
    const json = serializeSceneBookmark(bookmark);
    const dest = await resolveBookmarkSavePath(io, bookmark, targetPath);
    await io.writeFile(dest, new TextEncoder().encode(json));
    showBanner(dom, state, `Saved scene bookmark to /data/${dest}`, false, 3500);
    return dest;
  }

  async function loadSceneBookmark(bookmarkPath: string): Promise<NiivueSceneBookmark> {
    if (state.disposed || !state.ready) throw new Error("Viewer is not ready.");
    const cleanPath = normalizeWorkspacePath(bookmarkPath);
    const rawBytes = await io.readFile(cleanPath);
    if (state.disposed || !state.ready) return parseAndValidateSceneBookmark(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes));
    const rawJson = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
    const bookmark = parseAndValidateSceneBookmark(rawJson);

    // Pre-resolve ALL referenced workspace files BEFORE replacing the current scene
    // so missing/corrupt files leave the existing view intact!
    const resolvedVols = await layerResolver.resolveLayersBatch(bookmark.volumes);
    let resolvedMeshes: Awaited<ReturnType<typeof layerResolver.resolveLayersBatch>> = [];
    if (state.disposed || !state.ready) {
      for (const r of resolvedVols) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
      return bookmark;
    }
    if (bookmark.meshes?.length) {
      try {
        resolvedMeshes = await layerResolver.resolveLayersBatch(bookmark.meshes);
      } catch (err) {
        for (const r of resolvedVols) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
        throw err;
      }
    }

    if (state.disposed || !state.ready) {
      for (const r of resolvedVols) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
      for (const r of resolvedMeshes) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
      return bookmark;
    }

    deps.stopCinePlayback();
    try {
      if (state.disposed || !state.ready) return bookmark;
      if (resolvedVols.length || nv.volumes.length) {
        await nv.loadVolumes(
          resolvedVols.map((r, idx) => ({
            url: r.url,
            name: r.name,
            colormap: bookmark.volumes[idx].colormap ?? (idx === 0 ? "gray" : "hot"),
            opacity: bookmark.volumes[idx].opacity ?? (idx === 0 ? 1 : 0.65),
            ...(bookmark.volumes[idx].cal_min !== undefined ? { cal_min: bookmark.volumes[idx].cal_min } : {}),
            ...(bookmark.volumes[idx].cal_max !== undefined ? { cal_max: bookmark.volumes[idx].cal_max } : {}),
            ...(bookmark.volumes[idx].colormapNegative ? { colormapNegative: bookmark.volumes[idx].colormapNegative } : {}),
          })),
        );
      }
      if (state.disposed || !state.ready) return bookmark;
      state.volumeWorkspacePaths.clear();
      state.volumeXformCode.clear();
      state.volumeRawHeader.clear();
      let hasNegOverride = false;
      for (let idx = 0; idx < resolvedVols.length; idx++) {
        const vol = nv.volumes[idx];
        if (vol) {
          state.volumeWorkspacePaths.set(vol.id, bookmark.volumes[idx].path);
          recordVolumeMetadata(
            state,
            vol as unknown as { id: string; name?: string; hdr?: { scl_slope?: number; scl_inter?: number } },
            resolvedVols[idx],
          );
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
      state.meshWorkspacePaths.clear();
      state.meshShaderNames.clear();
      if (resolvedMeshes.length) {
        if (state.disposed || !state.ready) return bookmark;
        await nv.loadMeshes(
          resolvedMeshes.map((r, idx) => ({
            url: r.url,
            name: r.name,
            ...(bookmark.meshes![idx].opacity !== undefined ? { opacity: bookmark.meshes![idx].opacity } : {}),
          })),
        );
        if (state.disposed || !state.ready) return bookmark;
        for (let idx = 0; idx < resolvedMeshes.length; idx++) {
          const m = nv.meshes[idx];
          if (m) {
            state.meshWorkspacePaths.set(m.id, bookmark.meshes![idx].path);
            deps.applyMeshBookmarkSettings?.(idx, bookmark.meshes![idx]);
          }
        }
      } else if (nv.meshes.length) {
        if (state.disposed || !state.ready) return bookmark;
        await nv.loadMeshes([]);
      }
    } finally {
      for (const r of resolvedVols) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
      for (const r of resolvedMeshes) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
    }

    if (state.disposed || !state.ready) return bookmark;

    deps.resetFmriQcUi();
    deps.resetClustersUi();
    deps.resetSidecars();
    state.selectedLayer = Math.max(0, nv.volumes.length - 1);
    state.selectedMesh = Math.max(0, nv.meshes.length - 1);
    deps.syncLayerControls();
    deps.syncMeshControls?.();
    void deps.detectDwiSidecarsForBackground();
    void deps.detectMotionSidecarForBackground();
    if (bookmark.sliceType) deps.setSliceType(bookmark.sliceType);
    if (bookmark.frame4D !== undefined) deps.setFrame4D(bookmark.frame4D);
    if (bookmark.crosshairMM) deps.applyWorldMM(bookmark.crosshairMM);
    if (bookmark.atlasPath) {
      await loadLabelAtlas(bookmark.atlasPath, bookmark.atlasLutPath).catch((err) => {
        if (!state.disposed) {
          showBanner(dom, state, `Scene loaded, but atlas failed: ${err instanceof Error ? err.message : err}`, true, 5000);
        }
      });
    } else {
      clearLabelAtlas();
    }
    if (state.disposed || !state.ready) return bookmark;
    showBanner(dom, state, `Restored scene bookmark /data/${cleanPath}`, false, 3500);
    state.hasDrawing = computeHasDrawing(nv);
    state.drawingRevision += 1;
    deps.emitStateChange();
    return bookmark;
  }

  return {
    loadLabelAtlas,
    clearLabelAtlas,
    exportSceneBookmark,
    saveSceneBookmark,
    loadSceneBookmark,
  };
}
