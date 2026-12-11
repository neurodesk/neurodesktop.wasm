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
  syncRegQcControls?: () => void;
  resetRegQc?: () => void;
  getClipPlane?: () => [number, number, number] | undefined;
  setClipPlane?: (clipPlane: [number, number, number] | undefined) => void;
  applyMeshBookmarkSettings?: (idx: number, bm: NonNullable<NiivueSceneBookmark["meshes"]>[number]) => void;
  addMeshLayerOverlay?: (layer: import("./view-types.ts").NiivueLayerSpec, meshIndex?: number) => Promise<void>;
  detectDwiSidecarsForBackground: () => Promise<void>;
  detectMotionSidecarForBackground: () => Promise<void>;
  setSliceType: (kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render") => void;
  setFrame4D: (frame: number) => void;
  applyWorldMM: (mm: [number, number, number]) => [number, number, number] | undefined;
  emitStateChange: () => void;
}

const abortedMediaUrlsByNv = new WeakMap<object, Set<string>>();
const guardedMediaMaps = new WeakSet<Map<unknown, string>>();

function getAbortedMediaUrls(nv: object): Set<string> {
  let set = abortedMediaUrlsByNv.get(nv);
  if (!set) {
    set = new Set<string>();
    abortedMediaUrlsByNv.set(nv, set);
  }
  return set;
}

function installAbortedMediaUrlGuard(nv: object): void {
  const mediaMap = (nv as { mediaUrlMap?: unknown }).mediaUrlMap;
  if (!(mediaMap instanceof Map) || guardedMediaMaps.has(mediaMap)) return;
  const aborted = getAbortedMediaUrls(nv);
  const origSet = mediaMap.set.bind(mediaMap);
  mediaMap.set = (key: unknown, value: string) => {
    if (aborted.has(value)) {
      return mediaMap;
    }
    return origSet(key, value);
  };
  guardedMediaMaps.add(mediaMap);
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
      meshLayerWorkspacePaths: state.meshLayerWorkspacePaths,
      meshShaderNames: state.meshShaderNames,
      validColormaps: COLORMAPS,
      sliceType: sliceMap[state.currentSliceType] ?? "multiplanar",
      crosshairMM: state.currentCrosshairMM,
      clipPlane: deps.getClipPlane?.(),
      totalFrames4D: state.totalFrames4D,
      currentFrame4D: state.currentFrame4D,
      loadedAtlas: state.loadedAtlas,
    });
  }

  async function saveSceneBookmark(targetPath?: string): Promise<string> {
    if (state.disposed || !state.ready) throw new Error("Viewer is not ready.");
    if (!io.writeFile) throw new Error("Workspace is read-only; cannot save scene bookmark.");
    // Restore original overlay opacity/voxels if Blink/Wipe/Checkerboard was active so bookmarks record true layer opacities.
    deps.resetRegQc?.();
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

    const sliceMap: Record<number, NiivueSceneBookmark["sliceType"]> = {
      [SLICE_TYPE.AXIAL]: "axial",
      [SLICE_TYPE.CORONAL]: "coronal",
      [SLICE_TYPE.SAGITTAL]: "sagittal",
      [SLICE_TYPE.MULTIPLANAR]: "multiplanar",
      [SLICE_TYPE.RENDER]: "render",
    };
    // Restore any active Registration QC overlay modification before snapshotting prior state.
    deps.resetRegQc?.();
    const prevSliceType = sliceMap[state.currentSliceType];
    const prevFrame4D = state.currentFrame4D;
    const prevClipPlane = deps.getClipPlane?.();
    const prevCrosshairMM = state.currentCrosshairMM
      ? ([...state.currentCrosshairMM] as [number, number, number])
      : undefined;
    const prevRawVolumes = [...nv.volumes];
    const prevRawMeshes = [...nv.meshes];
    const prevMediaEntries =
      (nv as unknown as { mediaUrlMap?: unknown }).mediaUrlMap instanceof Map
        ? new Map((nv as unknown as { mediaUrlMap: Map<unknown, string> }).mediaUrlMap)
        : undefined;
    const prevVolWs = new Map(state.volumeWorkspacePaths);
    const prevVolXform = new Map(state.volumeXformCode);
    const prevVolRawHdr = new Map(state.volumeRawHeader);
    const prevMeshWs = new Map(state.meshWorkspacePaths);
    const prevMeshLayerWs = new Map<object, string>(state.meshLayerWorkspacePaths ?? []);
    const prevMeshShaders = new Map(state.meshShaderNames);

    let prevBookmark: NiivueSceneBookmark | undefined;
    try {
      const candidate = exportSceneBookmark();
      const allMeshLayersIncluded = nv.meshes.every((m, idx) => {
        const liveLayers = (m as unknown as { layers?: unknown[] }).layers;
        const liveCount = Array.isArray(liveLayers) ? liveLayers.length : 0;
        const savedCount = candidate.meshes?.[idx]?.layers?.length ?? 0;
        return savedCount === liveCount;
      });
      if (
        candidate.volumes.length === nv.volumes.length &&
        (candidate.meshes?.length ?? 0) === nv.meshes.length &&
        allMeshLayersIncluded
      ) {
        prevBookmark = candidate;
      }
    } catch {
      // Current scene has non-workspace layers or is empty; fallback rollback restores captured in-memory objects.
      prevBookmark = undefined;
    }
    const incomingUrls = [
      ...resolvedVols.map((r) => r.url),
      ...resolvedMeshes.map((r) => r.url),
    ];
    const abortedUrls = getAbortedMediaUrls(nv);
    for (const url of incomingUrls) abortedUrls.delete(url);
    installAbortedMediaUrlGuard(nv);

    const prevSelectedLayer = state.selectedLayer;
    const prevSelectedMesh = state.selectedMesh;

    const pruneMediaUrlMap = () => {
      const mediaMap = (nv as unknown as { mediaUrlMap?: unknown }).mediaUrlMap;
      if (!(mediaMap instanceof Map)) return;
      const live = new Set<unknown>([...nv.volumes, ...nv.meshes]);
      for (const key of [...mediaMap.keys()]) {
        if (!live.has(key)) mediaMap.delete(key);
      }
    };

    const restoreCapturedInMemoryScene = () => {
      nv.volumes.splice(0, nv.volumes.length, ...prevRawVolumes);
      nv.meshes.splice(0, nv.meshes.length, ...prevRawMeshes);
      const nvInternal = nv as unknown as {
        back?: unknown;
        overlays?: unknown[];
        mediaUrlMap?: Map<unknown, string>;
      };
      nvInternal.back = prevRawVolumes[0] ?? null;
      nvInternal.overlays = prevRawVolumes.slice(1);
      if (nvInternal.mediaUrlMap instanceof Map && prevMediaEntries) {
        nvInternal.mediaUrlMap.clear();
        for (const [k, v] of prevMediaEntries) nvInternal.mediaUrlMap.set(k, v);
      }
      pruneMediaUrlMap();
      state.volumeWorkspacePaths.clear();
      for (const [k, v] of prevVolWs) state.volumeWorkspacePaths.set(k, v);
      state.volumeXformCode.clear();
      for (const [k, v] of prevVolXform) state.volumeXformCode.set(k, v);
      state.volumeRawHeader.clear();
      for (const [k, v] of prevVolRawHdr) state.volumeRawHeader.set(k, v);
      state.meshWorkspacePaths.clear();
      for (const [k, v] of prevMeshWs) state.meshWorkspacePaths.set(k, v);
      if (state.meshLayerWorkspacePaths) {
        state.meshLayerWorkspacePaths.clear();
        for (const [k, v] of prevMeshLayerWs) state.meshLayerWorkspacePaths.set(k, v);
      }
      state.meshShaderNames.clear();
      for (const [k, v] of prevMeshShaders) state.meshShaderNames.set(k, v);
      try {
        nv.updateGLVolume();
      } catch {
        // Best-effort WebGL refresh during rollback
      }
    };

    const restorePriorViewState = () => {
      state.selectedLayer = Math.max(0, Math.min(prevSelectedLayer, nv.volumes.length - 1));
      state.selectedMesh = Math.max(0, Math.min(prevSelectedMesh, nv.meshes.length - 1));
      if (prevSliceType) deps.setSliceType(prevSliceType);
      if (prevFrame4D > 0 || state.currentFrame4D !== prevFrame4D) {
        deps.setFrame4D(prevFrame4D);
      }
      if (prevCrosshairMM) deps.applyWorldMM(prevCrosshairMM);
      deps.setClipPlane?.(prevClipPlane);
    };

    const applyResolvedScene = async (
      targetBookmark: NiivueSceneBookmark,
      vols: Awaited<ReturnType<typeof layerResolver.resolveLayersBatch>>,
      meshes: Awaited<ReturnType<typeof layerResolver.resolveLayersBatch>>,
    ) => {
      if (state.disposed || !state.ready) return;
      if (vols.length || nv.volumes.length) {
        await nv.loadVolumes(
          vols.map((r, idx) => ({
            url: r.url,
            name: r.name,
            colormap: targetBookmark.volumes[idx].colormap ?? (idx === 0 ? "gray" : "hot"),
            opacity: targetBookmark.volumes[idx].opacity ?? (idx === 0 ? 1 : 0.65),
            ...(targetBookmark.volumes[idx].cal_min !== undefined ? { cal_min: targetBookmark.volumes[idx].cal_min } : {}),
            ...(targetBookmark.volumes[idx].cal_max !== undefined ? { cal_max: targetBookmark.volumes[idx].cal_max } : {}),
            ...(targetBookmark.volumes[idx].colormapNegative ? { colormapNegative: targetBookmark.volumes[idx].colormapNegative } : {}),
          })),
        );
      }
      if (state.disposed || !state.ready) return;
      state.volumeWorkspacePaths.clear();
      state.volumeXformCode.clear();
      state.volumeRawHeader.clear();
      let hasNegOverride = false;
      for (let idx = 0; idx < vols.length; idx++) {
        const vol = nv.volumes[idx];
        if (vol) {
          state.volumeWorkspacePaths.set(vol.id, targetBookmark.volumes[idx].path);
          recordVolumeMetadata(
            state,
            vol as unknown as { id: string; name?: string; hdr?: { scl_slope?: number; scl_inter?: number } },
            vols[idx],
          );
          // Pinned NiiVue's loadVolumes forwards colormapNegative but drops cal_minNeg/cal_maxNeg;
          // apply them explicitly on the loaded volume and refresh GL once.
          const layerSpec = targetBookmark.volumes[idx];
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
      state.meshLayerWorkspacePaths?.clear();
      state.meshShaderNames.clear();
      if (meshes.length) {
        if (state.disposed || !state.ready) return;
        await nv.loadMeshes(
          meshes.map((r, idx) => ({
            url: r.url,
            name: r.name,
            ...(targetBookmark.meshes![idx].opacity !== undefined ? { opacity: targetBookmark.meshes![idx].opacity } : {}),
          })),
        );
        if (state.disposed || !state.ready) return;
        for (let idx = 0; idx < meshes.length; idx++) {
          const m = nv.meshes[idx];
          if (m) {
            state.meshWorkspacePaths.set(m.id, targetBookmark.meshes![idx].path);
            deps.applyMeshBookmarkSettings?.(idx, targetBookmark.meshes![idx]);
            const savedLayers = targetBookmark.meshes![idx].layers;
            if (savedLayers && savedLayers.length > 0 && deps.addMeshLayerOverlay) {
              for (const lSpec of savedLayers) {
                await deps.addMeshLayerOverlay(lSpec, idx);
              }
            }
          }
        }
      } else if (nv.meshes.length) {
        if (state.disposed || !state.ready) return;
        await nv.loadMeshes([]);
      }
    };

    deps.stopCinePlayback();
    try {
      await applyResolvedScene(bookmark, resolvedVols, resolvedMeshes);
    } catch (loadErr) {
      // Mark incoming URLs as aborted so late sibling decodes still running inside NiiVue's
      // `Promise.all` cannot repopulate `mediaUrlMap` after the rollback paths prune it.
      for (const url of incomingUrls) abortedUrls.add(url);
      // If decoding a volume or mesh failed mid-transition, restore the prior scene
      // (reloading workspace layers when possible, or restoring captured in-memory objects
      // for non-workspace scenes) plus view state, and always re-sync UI controls.
      if (!state.disposed && state.ready) {
        let restored = false;
        if (prevBookmark) {
          let rbVols: Awaited<ReturnType<typeof layerResolver.resolveLayersBatch>> = [];
          let rbMeshes: Awaited<ReturnType<typeof layerResolver.resolveLayersBatch>> = [];
          try {
            rbVols = prevBookmark.volumes.length ? await layerResolver.resolveLayersBatch(prevBookmark.volumes) : [];
            rbMeshes = prevBookmark.meshes?.length ? await layerResolver.resolveLayersBatch(prevBookmark.meshes) : [];
            for (const r of rbVols) abortedUrls.delete(r.url);
            for (const r of rbMeshes) abortedUrls.delete(r.url);
            await applyResolvedScene(prevBookmark, rbVols, rbMeshes);
            pruneMediaUrlMap();
            restored = true;
          } catch {
            // Also block any late sibling decodes from the failed rollback batch before restoring captured objects.
            for (const r of rbVols) abortedUrls.add(r.url);
            for (const r of rbMeshes) abortedUrls.add(r.url);
            restored = false;
          } finally {
            for (const r of rbVols) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
            for (const r of rbMeshes) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
          }
        }
        if (!restored && prevRawVolumes.length === 0 && prevRawMeshes.length === 0) {
          // Viewer started empty: clear any partially loaded incoming volumes/meshes cleanly.
          try {
            if (nv.volumes.length) await nv.loadVolumes([]);
          } catch {
            // Fall through to in-memory splice cleanup below
          }
          try {
            if (nv.meshes.length) await nv.loadMeshes([]);
          } catch {
            // Fall through to in-memory splice cleanup below
          }
          restoreCapturedInMemoryScene();
          restored = true;
        } else if (!restored) {
          restoreCapturedInMemoryScene();
          restored = true;
        }
        if (restored && (prevRawVolumes.length > 0 || prevRawMeshes.length > 0)) {
          restorePriorViewState();
        } else {
          state.selectedLayer = Math.max(0, nv.volumes.length - 1);
          state.selectedMesh = Math.max(0, nv.meshes.length - 1);
        }
        deps.syncLayerControls();
        deps.syncMeshControls?.();
        deps.syncRegQcControls?.();
        deps.emitStateChange();
      }
      throw loadErr;
    } finally {
      for (const r of resolvedVols) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
      for (const r of resolvedMeshes) if (r.blobUrl) layerResolver.revokeUrl(r.blobUrl);
    }

    if (state.disposed || !state.ready) return bookmark;

    deps.resetFmriQcUi();
    deps.resetClustersUi();
    deps.resetSidecars();
    deps.resetRegQc?.();
    state.selectedLayer = Math.max(0, nv.volumes.length - 1);
    state.selectedMesh = Math.max(0, nv.meshes.length - 1);
    deps.syncLayerControls();
    deps.syncMeshControls?.();
    deps.syncRegQcControls?.();
    void deps.detectDwiSidecarsForBackground();
    void deps.detectMotionSidecarForBackground();
    if (bookmark.sliceType) deps.setSliceType(bookmark.sliceType);
    if (bookmark.frame4D !== undefined) deps.setFrame4D(bookmark.frame4D);
    if (bookmark.crosshairMM) deps.applyWorldMM(bookmark.crosshairMM);
    deps.setClipPlane?.(bookmark.clipPlane);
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
