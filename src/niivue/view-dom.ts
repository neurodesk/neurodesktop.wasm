import type { NiivueHostIO } from "./host-io.ts";
import type { NiivueDomRefs } from "./view-context.ts";
import { buildNiivueToolbar } from "./view-toolbar.ts";
import { COLORMAPS, type NiivueOpenSpec } from "./view-types.ts";

/**
 * Builds and mounts the DOM skeleton for a NiiVue viewer instance (optional toolbar,
 * WebGL canvas stage, status banner, analysis panel host, and footer readout).
 */
export function buildNiivueDom(
  container: HTMLElement,
  spec: NiivueOpenSpec,
  io: NiivueHostIO,
): NiivueDomRefs {
  const root = document.createElement("div");
  root.className = `nv-root${spec.compact ? " nv-compact" : ""}`;

  const refs: Partial<NiivueDomRefs> = { root };

  if (spec.showToolbar !== false) {
    const tb = buildNiivueToolbar({
      colormaps: COLORMAPS,
      hasListFiles: Boolean(io.listFiles),
      hasWriteFile: Boolean(io.writeFile),
      hasSyncBus: Boolean(io.syncBus),
      hasQuickOp: Boolean(io.runNiimathQuickOp),
    });
    refs.sliceSelect = tb.sliceSelect;
    refs.layerSelect = tb.layerSelect;
    refs.visBtn = tb.visBtn;
    refs.cmapSelect = tb.cmapSelect;
    refs.opacityInput = tb.opacityInput;
    refs.minInput = tb.minInput;
    refs.maxInput = tb.maxInput;
    refs.autoWinBtn = tb.autoWinBtn;
    refs.histBtn = tb.histBtn;
    refs.quickOpSelect = tb.quickOpSelect;
    refs.frameWrap = tb.frameWrap;
    refs.frameInput = tb.frameInput;
    refs.frameLabel = tb.frameLabel;
    refs.cineBtn = tb.cineBtn;
    refs.cineFpsSelect = tb.cineFpsSelect;
    refs.drawSelect = tb.drawSelect;
    refs.undoBtn = tb.undoBtn;
    refs.saveRoiBtn = tb.saveRoiBtn;
    refs.roiStatsBtn = tb.roiStatsBtn;
    refs.plot4dBtn = tb.plot4dBtn;
    refs.clustersBtn = tb.clustersBtn;
    refs.linkBtn = tb.linkBtn;
    refs.atlasBtn = tb.atlasBtn;
    refs.saveSceneBtn = tb.saveSceneBtn;
    refs.loadSceneBtn = tb.loadSceneBtn;
    refs.overlayBtn = tb.overlayBtn;
    refs.overlayMenu = tb.overlayMenu;
    refs.shotBtn = tb.shotBtn;
    root.append(tb.bar);
  }

  const stage = document.createElement("div");
  stage.className = "nv-stage";
  const canvas = document.createElement("canvas");
  canvas.className = "nv-canvas";
  stage.append(canvas);

  const bannerEl = document.createElement("div");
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

  root.append(analysisPanel);

  const footer = document.createElement("div");
  footer.className = "nv-footer";
  footer.textContent = "Loading…";
  root.append(footer);

  container.replaceChildren(root);

  return {
    ...refs,
    root,
    stage,
    canvas,
    bannerEl,
    analysisPanel,
    roiStatsEl,
    footer,
  };
}
