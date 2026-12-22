import type { Niivue } from "@niivue/niivue";
import { isMeshFile, isTractFile } from "./formats.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { activeVolumeIndex, showBanner, type NiivueDomRefs, type NiivueViewState } from "./view-context.ts";
import { collectWorkspaceVolumes } from "./view-sidecars.ts";
import type { NiivueLayerSpec } from "./view-types.ts";

export interface ToolbarEventsDeps {
  nv: Pick<Niivue, "volumes" | "resizeListener">;
  io: NiivueHostIO;
  dom: NiivueDomRefs;
  state: NiivueViewState;
  setSliceType: (kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render") => void;
  setActiveLayer: (index: number) => void;
  setColormap: (colormap: string) => void;
  setOpacity: (opacity: number) => void;
  setWindowRange: (calMin: number, calMax: number) => void;
  autoWindowRange: () => unknown;
  runQuickOp: (op: "smooth2mm" | "otsuMask" | "inm1000") => Promise<unknown>;
  isCinePlaying: () => boolean;
  getCineFps: () => number;
  setCineFps: (fps: number) => void;
  stopCinePlayback: () => void;
  setCinePlayback: (playing: boolean, fps?: number) => void;
  setFrame4D: (frame: number) => void;
  loadLabelAtlas: (atlasPath: string, lutPath?: string) => Promise<unknown>;
  clearLabelAtlas: () => void;
  saveSceneBookmark: () => Promise<unknown>;
  loadSceneBookmark: (path: string) => Promise<unknown>;
  setDrawing: (enabled: boolean, penValue?: number) => void;
  undoDrawing: () => void;
  saveDrawingToWorkspace: () => Promise<unknown>;
  updateAnalysisVisibility: () => void;
  refreshRoiStatsPanel: () => void;
  refreshTimeSeriesPanel: () => void;
  hasClusters: () => boolean;
  renderClustersTable: () => void;
  isCrosshairSynced: () => boolean;
  setCrosshairSync: (enabled: boolean) => void;
  addOverlay: (layer: NiivueLayerSpec) => Promise<void>;
  addMeshOverlay: (layer: NiivueLayerSpec) => Promise<void>;
  saveScreenshot: () => void;
}

export function wireNiivueToolbarEvents(deps: ToolbarEventsDeps): { dispose: () => void } {
  const { nv, io, dom, state } = deps;

  dom.clustersBtn?.addEventListener("click", () => {
    state.showClusters = !state.showClusters;
    deps.updateAnalysisVisibility();
    if (state.showClusters && deps.hasClusters()) {
      deps.renderClustersTable();
    }
  });

  dom.sliceSelect?.addEventListener("change", () => {
    deps.setSliceType(dom.sliceSelect!.value as "axial" | "coronal" | "sagittal" | "multiplanar" | "render");
  });
  dom.layerSelect?.addEventListener("change", () => deps.setActiveLayer(Number(dom.layerSelect!.value)));
  dom.visBtn?.addEventListener("click", () => {
    const idx = activeVolumeIndex(nv, state.selectedLayer);
    if (idx < 0) return;
    const vol = nv.volumes[idx];
    const current = typeof vol.opacity === "number" ? vol.opacity : 1;
    if (current > 0) {
      state.savedOpacity.set(vol.id, current);
      deps.setOpacity(0);
    } else {
      deps.setOpacity(state.savedOpacity.get(vol.id) ?? 1);
    }
  });
  dom.cmapSelect?.addEventListener("change", () => deps.setColormap(dom.cmapSelect!.value));
  dom.opacityInput?.addEventListener("input", () => deps.setOpacity(Number(dom.opacityInput!.value)));
  const applyWindow = () => {
    if (!dom.minInput || !dom.maxInput) return;
    deps.setWindowRange(Number(dom.minInput.value), Number(dom.maxInput.value));
  };
  dom.minInput?.addEventListener("change", applyWindow);
  dom.maxInput?.addEventListener("change", applyWindow);
  dom.autoWinBtn?.addEventListener("click", () => {
    deps.autoWindowRange();
  });
  dom.quickOpSelect?.addEventListener("change", () => {
    const op = dom.quickOpSelect!.value as "smooth2mm" | "otsuMask" | "inm1000" | "";
    dom.quickOpSelect!.value = "";
    if (!op) return;
    dom.quickOpSelect!.disabled = true;
    void deps
      .runQuickOp(op)
      .catch((err) => {
        showBanner(dom, state, err instanceof Error ? err.message : String(err), true, 6000);
      })
      .finally(() => {
        if (!state.disposed && dom.quickOpSelect) dom.quickOpSelect.disabled = false;
      });
  });
  dom.frameInput?.addEventListener("input", () => {
    if (deps.isCinePlaying()) deps.stopCinePlayback();
    deps.setFrame4D(Number(dom.frameInput!.value));
  });
  dom.cineBtn?.addEventListener("click", () => {
    deps.setCinePlayback(!deps.isCinePlaying(), Number(dom.cineFpsSelect?.value ?? deps.getCineFps()));
  });
  dom.cineFpsSelect?.addEventListener("change", () => {
    deps.setCineFps(Number(dom.cineFpsSelect!.value));
  });
  dom.atlasBtn?.addEventListener("click", () => {
    if (!io.listFiles) return;
    if (state.loadedAtlas) {
      const clear = window.confirm(
        `Label atlas "/data/${state.loadedAtlas.path}" is loaded. Click OK to clear it, or Cancel to keep it.`,
      );
      if (clear) deps.clearLabelAtlas();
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
      await deps.loadLabelAtlas(picked.trim());
    })().catch((err) => {
      showBanner(dom, state, `Could not load atlas: ${err instanceof Error ? err.message : err}`, true, 5000);
    });
  });
  dom.saveSceneBtn?.addEventListener("click", () => {
    void deps.saveSceneBookmark().catch((err) => {
      showBanner(dom, state, `Could not save scene: ${err instanceof Error ? err.message : err}`, true, 5000);
    });
  });
  dom.loadSceneBtn?.addEventListener("click", () => {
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
      await deps.loadSceneBookmark(picked.trim());
    })().catch((err) => {
      showBanner(dom, state, `Could not load scene: ${err instanceof Error ? err.message : err}`, true, 5000);
    });
  });
  dom.drawSelect?.addEventListener("change", () => {
    const val = dom.drawSelect!.value;
    if (val === "off") deps.setDrawing(false);
    else deps.setDrawing(true, Number(val));
  });
  dom.undoBtn?.addEventListener("click", () => deps.undoDrawing());
  dom.saveRoiBtn?.addEventListener("click", () => {
    if (dom.saveRoiBtn) dom.saveRoiBtn.disabled = true;
    void deps
      .saveDrawingToWorkspace()
      .catch((err) => {
        showBanner(dom, state, `Could not save ROI: ${err instanceof Error ? err.message : err}`, true, 5000);
      })
      .finally(() => {
        if (dom.saveRoiBtn) dom.saveRoiBtn.disabled = false;
      });
  });
  dom.roiStatsBtn?.addEventListener("click", () => {
    state.showRoiStats = !state.showRoiStats;
    deps.updateAnalysisVisibility();
    deps.refreshRoiStatsPanel();
  });
  dom.plot4dBtn?.addEventListener("click", () => {
    state.showPlot4D = !state.showPlot4D;
    deps.updateAnalysisVisibility();
    deps.refreshTimeSeriesPanel();
  });
  dom.linkBtn?.addEventListener("click", () => {
    deps.setCrosshairSync(!deps.isCrosshairSynced());
  });
  dom.shotBtn?.addEventListener("click", () => deps.saveScreenshot());

  const closeOverlayMenu = (event: MouseEvent) => {
    if (
      dom.overlayMenu &&
      !dom.overlayMenu.hidden &&
      !dom.overlayMenu.contains(event.target as Node) &&
      event.target !== dom.overlayBtn
    ) {
      dom.overlayMenu.hidden = true;
    }
  };
  document.addEventListener("click", closeOverlayMenu);

  dom.overlayBtn?.addEventListener("click", async () => {
    if (!dom.overlayMenu) return;
    if (!dom.overlayMenu.hidden) {
      dom.overlayMenu.hidden = true;
      return;
    }
    dom.overlayMenu.replaceChildren();
    const loading = document.createElement("div");
    loading.className = "nv-overlay-empty";
    loading.textContent = "Scanning /data…";
    dom.overlayMenu.append(loading);
    dom.overlayMenu.hidden = false;
    try {
      const files: string[] = [];
      await collectWorkspaceVolumes(io, "", files, 0);
      if (state.disposed) return;
      dom.overlayMenu.replaceChildren();
      if (!files.length) {
        const empty = document.createElement("div");
        empty.className = "nv-overlay-empty";
        empty.textContent = "No volume files found in /data";
        dom.overlayMenu.append(empty);
        return;
      }
      for (const path of files) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "nv-overlay-item";
        const isMesh = isMeshFile(path);
        const tag = isTractFile(path) ? " [tract]" : isMesh ? " [mesh]" : "";
        item.textContent = `/data/${path}${tag}`;
        item.addEventListener("click", () => {
          dom.overlayMenu!.hidden = true;
          const op = isMesh
            ? deps.addMeshOverlay({ path, opacity: 0.85 })
            : deps.addOverlay({ path, colormap: "hot", opacity: 0.65 });
          void op.catch((err) => {
            showBanner(dom, state, `Could not load overlay ${path}: ${err instanceof Error ? err.message : err}`, true);
          });
        });
        dom.overlayMenu.append(item);
      }
    } catch (err) {
      if (state.disposed) return;
      dom.overlayMenu.replaceChildren();
      const empty = document.createElement("div");
      empty.className = "nv-overlay-empty";
      empty.textContent = `Could not list files: ${err instanceof Error ? err.message : err}`;
      dom.overlayMenu.append(empty);
    }
  });

  const resizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          if (!state.disposed && state.ready) {
            try {
              nv.resizeListener();
            } catch {}
          }
        })
      : undefined;
  resizeObserver?.observe(dom.stage);

  return {
    dispose() {
      resizeObserver?.disconnect();
      document.removeEventListener("click", closeOverlayMenu);
    },
  };
}
