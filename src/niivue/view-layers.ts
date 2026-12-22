import type { Niivue } from "@niivue/niivue";
import {
  computeRobustWindowRange,
  type NiiVueVolumeLike,
  type RobustWindowRange,
} from "./analysis.ts";
import type { NiivueHostIO } from "./host-io.ts";
import {
  baseName,
  isRemoteUrl,
  normalizeWorkspacePath,
  type LayerResolver,
} from "./layer-source.ts";
import {
  activeVolumeIndex,
  recordVolumeMetadata,
  showBanner,
  type NiivueDomRefs,
  type NiivueViewState,
} from "./view-context.ts";
import {
  COLORMAPS,
  resolveSliceType,
  type NiivueLayerSpec,
  type NiivueOpenSpec,
} from "./view-types.ts";

export interface LayerControlsDeps {
  nv: Pick<
    Niivue,
    | "volumes"
    | "getFrame4D"
    | "setSliceType"
    | "setColormap"
    | "setOpacity"
    | "updateGLVolume"
    | "addVolumeFromUrl"
    | "saveScene"
  >;
  spec: NiivueOpenSpec;
  io: Pick<NiivueHostIO, "runNiimathQuickOp">;
  dom: Pick<
    NiivueDomRefs,
    | "bannerEl"
    | "sliceSelect"
    | "layerSelect"
    | "visBtn"
    | "cmapSelect"
    | "opacityInput"
    | "minInput"
    | "maxInput"
    | "frameWrap"
    | "frameInput"
    | "frameLabel"
    | "plot4dBtn"
  >;
  state: NiivueViewState;
  layerResolver: Pick<LayerResolver, "resolveLayer" | "revokeUrl">;
  getLastClustersVolumeId: () => string | undefined;
  resetClustersUi: () => void;
  updateAnalysisVisibility: () => void;
  refreshRoiStatsPanel: () => void;
  refreshTimeSeriesPanel: () => void;
  shouldPreserveSelectedLayer?: () => boolean;
  onOverlayAttached?: (opts?: { skipMathReset?: boolean; selectedLayerChanged?: boolean }) => void;
  emitStateChange: () => void;
}

export function createLayerControls(deps: LayerControlsDeps) {
  const { nv, spec, io, dom, state, layerResolver } = deps;

  function syncLayerControls(): void {
    const count = nv.volumes.length;
    if (dom.layerSelect) {
      dom.layerSelect.replaceChildren();
      for (let i = 0; i < count; i++) {
        const vol = nv.volumes[i];
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = `${i + 1}: ${vol.name || `Layer ${i + 1}`}`;
        dom.layerSelect.append(opt);
      }
      dom.layerSelect.hidden = count <= 1;
      if (count > 0) {
        state.selectedLayer = Math.max(0, Math.min(state.selectedLayer, count - 1));
        dom.layerSelect.value = String(state.selectedLayer);
      }
    }
    const lastClusterVolId = deps.getLastClustersVolumeId();
    if (lastClusterVolId && (count === 0 || !nv.volumes.some((v) => v.id === lastClusterVolId))) {
      deps.resetClustersUi();
    }
    const idx = activeVolumeIndex(nv, state.selectedLayer);
    if (idx < 0) return;
    const vol = nv.volumes[idx];
    state.currentColormap = vol.colormap || state.currentColormap;
    if (dom.cmapSelect) {
      dom.cmapSelect.value = COLORMAPS.includes(state.currentColormap) ? state.currentColormap : "gray";
    }
    const op = typeof vol.opacity === "number" ? vol.opacity : 1;
    if (dom.opacityInput) dom.opacityInput.value = String(op);
    if (dom.visBtn) {
      dom.visBtn.hidden = count <= 1;
      dom.visBtn.textContent = op > 0 ? "Hide" : "Show";
    }
    if (dom.minInput && typeof vol.cal_min === "number" && Number.isFinite(vol.cal_min)) {
      dom.minInput.value = String(Number(vol.cal_min.toPrecision(4)));
    }
    if (dom.maxInput && typeof vol.cal_max === "number" && Number.isFinite(vol.cal_max)) {
      dom.maxInput.value = String(Number(vol.cal_max.toPrecision(4)));
    }
    const frames = Math.max(1, (vol as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
    state.totalFrames4D = frames;
    state.currentFrame4D = Math.max(0, Math.min(nv.getFrame4D(vol.id) || 0, frames - 1));
    if (dom.frameWrap && dom.frameInput && dom.frameLabel) {
      dom.frameWrap.hidden = frames <= 1;
      dom.frameInput.max = String(frames - 1);
      dom.frameInput.value = String(state.currentFrame4D);
      dom.frameLabel.textContent = `4D ${state.currentFrame4D + 1}/${frames}`;
    }
    if (dom.plot4dBtn) {
      const bgFrames = Math.max(1, (nv.volumes[0] as unknown as { nFrame4D?: number })?.nFrame4D ?? 1);
      dom.plot4dBtn.hidden = bgFrames <= 1;
      if (bgFrames <= 1 && state.showPlot4D) {
        state.showPlot4D = false;
        deps.updateAnalysisVisibility();
      }
    }
    deps.refreshRoiStatsPanel();
    deps.refreshTimeSeriesPanel();
  }

  function setSliceType(kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render"): void {
    const code = resolveSliceType(kind, false);
    state.currentSliceType = code;
    if (dom.sliceSelect) dom.sliceSelect.value = kind;
    if (!state.disposed && state.ready) {
      nv.setSliceType(code);
      deps.emitStateChange();
    }
  }

  function setActiveLayer(index: number): void {
    if (!nv.volumes.length) return;
    const nextLayer = Math.max(0, Math.min(Math.floor(index), nv.volumes.length - 1));
    if (nextLayer !== state.selectedLayer) {
      state.selectedLayer = nextLayer;
    }
    syncLayerControls();
    deps.emitStateChange();
  }

  function setColormap(colormap: string): void {
    state.currentColormap = colormap;
    if (dom.cmapSelect) dom.cmapSelect.value = colormap;
    const idx = activeVolumeIndex(nv, state.selectedLayer);
    if (!state.disposed && state.ready && idx >= 0) {
      nv.setColormap(nv.volumes[idx].id, colormap);
      deps.emitStateChange();
    }
  }

  function setOpacity(opacity: number): void {
    const clamped = Math.max(0, Math.min(1, opacity));
    if (dom.opacityInput) dom.opacityInput.value = String(clamped);
    const idx = activeVolumeIndex(nv, state.selectedLayer);
    if (!state.disposed && state.ready && idx >= 0) {
      nv.setOpacity(idx, clamped);
      if (clamped > 0) state.savedOpacity.set(nv.volumes[idx].id, clamped);
      if (dom.visBtn) dom.visBtn.textContent = clamped > 0 ? "Hide" : "Show";
      deps.emitStateChange();
    }
  }

  function setWindowRange(calMin: number, calMax: number): void {
    const idx = activeVolumeIndex(nv, state.selectedLayer);
    if (state.disposed || !state.ready || idx < 0) return;
    if (!Number.isFinite(calMin) || !Number.isFinite(calMax) || calMin >= calMax) return;
    nv.volumes[idx].cal_min = calMin;
    nv.volumes[idx].cal_max = calMax;
    if (dom.minInput) dom.minInput.value = String(Number(calMin.toPrecision(4)));
    if (dom.maxInput) dom.maxInput.value = String(Number(calMax.toPrecision(4)));
    nv.updateGLVolume();
    deps.emitStateChange();
  }

  function autoWindowRange(): RobustWindowRange | undefined {
    if (state.disposed || !state.ready || !nv.volumes.length) return undefined;
    const idx = activeVolumeIndex(nv, state.selectedLayer);
    if (idx < 0) return undefined;
    const vol = nv.volumes[idx] as unknown as NiiVueVolumeLike;
    const frame = Math.max(0, Math.min(nv.getFrame4D(vol.id) || 0, Math.max(1, vol.nFrame4D ?? 1) - 1));
    const range = computeRobustWindowRange(vol, frame, state.volumeScaling.get(vol.id));
    if (!range) return undefined;
    setWindowRange(range.calMin, range.calMax);
    showBanner(
      dom,
      state,
      `Auto window (2–98%): [${range.calMin.toPrecision(4)}, ${range.calMax.toPrecision(4)}]${range.excludedZeros ? " (bg zeros excluded)" : ""}`,
      false,
      3000,
    );
    return range;
  }

  async function addOverlay(
    layer: NiivueLayerSpec,
    opts?: {
      preserveSelectedLayer?: boolean;
      expectedBackgroundId?: string;
      shouldAbort?: () => boolean;
      skipMathReset?: boolean;
    },
  ): Promise<boolean> {
    if (state.disposed || !state.ready || opts?.shouldAbort?.()) return false;
    if (opts?.expectedBackgroundId && nv.volumes[0]?.id !== opts.expectedBackgroundId) {
      return false;
    }
    const resolved = await layerResolver.resolveLayer(layer);
    try {
      if (state.disposed || !state.ready || opts?.shouldAbort?.()) return false;
      if (opts?.expectedBackgroundId && nv.volumes[0]?.id !== opts.expectedBackgroundId) {
        return false;
      }
      const cmap = layer.colormap ?? "hot";
      const opacity = layer.opacity ?? 0.65;
      const beforeCount = nv.volumes.length;
      const returned = await nv.addVolumeFromUrl({
        url: resolved.url,
        name: resolved.name,
        colormap: cmap,
        opacity,
        ...(resolved.urlImgData ? { urlImgData: resolved.urlImgData } : {}),
        ...(layer.cal_min !== undefined ? { cal_min: layer.cal_min } : {}),
        ...(layer.cal_max !== undefined ? { cal_max: layer.cal_max } : {}),
      });
      // Prefer the exact NVImage returned by NiiVue so cleanup still removes the added
      // overlay even if the scene shrank or reset during decode.
      const added =
        (returned && typeof returned === "object" ? returned : undefined) ??
        (nv.volumes.length > beforeCount ? nv.volumes[nv.volumes.length - 1] : undefined);
      if (
        state.disposed ||
        opts?.shouldAbort?.() ||
        (opts?.expectedBackgroundId && nv.volumes[0]?.id !== opts.expectedBackgroundId)
      ) {
        // Scene changed, viewer disposed, or initiating run was cancelled/superseded during decode:
        // remove the stale overlay immediately before touching layer selection or metadata.
        if (added && nv.volumes.includes(added)) {
          try {
            (nv as unknown as { removeVolume?: (v: unknown) => void }).removeVolume?.(added);
          } catch {}
        }
        return false;
      }
      const addedIdx = added ? nv.volumes.indexOf(added) : nv.volumes.length - 1;
      const preserveSelected = Boolean(opts?.preserveSelectedLayer || deps.shouldPreserveSelectedLayer?.());
      const selectedLayerChanged = !preserveSelected && addedIdx >= 0;
      if (selectedLayerChanged) {
        state.selectedLayer = addedIdx;
      }
      if (added && layer.path && !isRemoteUrl(layer.path)) {
        state.volumeWorkspacePaths.set(added.id, normalizeWorkspacePath(layer.path));
      }
      recordVolumeMetadata(
        state,
        added as unknown as { id: string; name?: string; hdr?: { scl_slope?: number; scl_inter?: number } },
        resolved,
      );
      deps.onOverlayAttached?.({ skipMathReset: opts?.skipMathReset, selectedLayerChanged });
      syncLayerControls();
      nv.updateGLVolume();
      deps.emitStateChange();
      return true;
    } finally {
      if (resolved.blobUrl) layerResolver.revokeUrl(resolved.blobUrl);
    }
  }

  async function runQuickOp(op: "smooth2mm" | "otsuMask" | "inm1000"): Promise<{ outputPath: string; bytes: number }> {
    if (state.disposed || !state.ready || !nv.volumes.length) throw new Error("Viewer is not ready.");
    if (!io.runNiimathQuickOp) throw new Error("WASM niimath quick ops are unavailable in this context.");
    const bgId = nv.volumes[0]?.id;
    const bgPath = bgId ? state.volumeWorkspacePaths.get(bgId) : undefined;
    if (!bgPath) {
      throw new Error("WASM quick ops require a local /data workspace NIfTI volume (not a remote URL).");
    }
    showBanner(dom, state, `Running zero-VM WASM niimath (${op}) on /data/${bgPath}…`);
    const res = await io.runNiimathQuickOp(bgPath, op);
    if (state.disposed) return { outputPath: res.outputPath, bytes: res.bytes };
    await addOverlay({
      path: res.outputPath,
      colormap: res.colormap,
      opacity: res.opacity,
    });
    showBanner(
      dom,
      state,
      `WASM niimath wrote /data/${res.outputPath} (${(res.bytes / 1024).toFixed(1)} KiB) and loaded overlay.`,
      false,
      5000,
    );
    return { outputPath: res.outputPath, bytes: res.bytes };
  }

  function saveScreenshot(filename?: string): void {
    if (state.disposed || !state.ready) return;
    const base =
      spec.volumes?.[0]?.name ??
      spec.meshes?.[0]?.name ??
      baseName(spec.volumes?.[0]?.path ?? spec.meshes?.[0]?.path ?? "niivue");
    const out = filename ?? `${base.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "") || "niivue"}.png`;
    nv.saveScene(out);
  }

  return {
    syncLayerControls,
    setSliceType,
    setActiveLayer,
    setColormap,
    setOpacity,
    setWindowRange,
    autoWindowRange,
    addOverlay,
    runQuickOp,
    saveScreenshot,
  };
}
