export interface NiivueToolbarElements {
  bar: HTMLDivElement;
  sliceSelect: HTMLSelectElement;
  layerSelect: HTMLSelectElement;
  visBtn: HTMLButtonElement;
  cmapSelect: HTMLSelectElement;
  opacityInput: HTMLInputElement;
  minInput: HTMLInputElement;
  maxInput: HTMLInputElement;
  autoWinBtn: HTMLButtonElement;
  histBtn: HTMLButtonElement;
  quickOpSelect?: HTMLSelectElement;
  frameWrap: HTMLLabelElement;
  frameInput: HTMLInputElement;
  frameLabel: HTMLSpanElement;
  cineBtn: HTMLButtonElement;
  cineFpsSelect: HTMLSelectElement;
  drawSelect: HTMLSelectElement;
  undoBtn: HTMLButtonElement;
  saveRoiBtn?: HTMLButtonElement;
  roiStatsBtn: HTMLButtonElement;
  plot4dBtn: HTMLButtonElement;
  clustersBtn: HTMLButtonElement;
  linkBtn?: HTMLButtonElement;
  atlasBtn?: HTMLButtonElement;
  saveSceneBtn?: HTMLButtonElement;
  loadSceneBtn?: HTMLButtonElement;
  overlayBtn?: HTMLButtonElement;
  overlayMenu?: HTMLDivElement;
  shotBtn: HTMLButtonElement;
}

export interface NiivueToolbarOptions {
  colormaps: readonly string[];
  hasListFiles: boolean;
  hasWriteFile: boolean;
  hasSyncBus: boolean;
  hasQuickOp: boolean;
}

/** Builds the NiiVue toolbar DOM and returns typed handles to every control. */
export function buildNiivueToolbar(options: NiivueToolbarOptions): NiivueToolbarElements {
  const bar = document.createElement("div");
  bar.className = "nv-toolbar";

  const sliceSelect = document.createElement("select");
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

  const layerSelect = document.createElement("select");
  layerSelect.className = "nv-select nv-layer-select";
  layerSelect.title = "Active volume layer";
  layerSelect.setAttribute("aria-label", "Active layer");
  layerSelect.hidden = true;
  bar.append(layerSelect);

  const visBtn = document.createElement("button");
  visBtn.type = "button";
  visBtn.className = "nv-btn";
  visBtn.textContent = "Hide";
  visBtn.title = "Toggle active layer visibility";
  visBtn.hidden = true;
  bar.append(visBtn);

  const cmapSelect = document.createElement("select");
  cmapSelect.className = "nv-select";
  cmapSelect.title = "Colormap";
  cmapSelect.setAttribute("aria-label", "Colormap");
  for (const cmap of options.colormaps) {
    const opt = document.createElement("option");
    opt.value = cmap;
    opt.textContent = cmap;
    cmapSelect.append(opt);
  }
  bar.append(cmapSelect);

  const opWrap = document.createElement("label");
  opWrap.className = "nv-opacity";
  opWrap.textContent = "Opacity";
  const opacityInput = document.createElement("input");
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
  const minInput = document.createElement("input");
  minInput.type = "number";
  minInput.className = "nv-num";
  minInput.placeholder = "min";
  minInput.step = "any";
  minInput.setAttribute("aria-label", "Window min");
  const maxInput = document.createElement("input");
  maxInput.type = "number";
  maxInput.className = "nv-num";
  maxInput.placeholder = "max";
  maxInput.step = "any";
  maxInput.setAttribute("aria-label", "Window max");
  const autoWinBtn = document.createElement("button");
  autoWinBtn.type = "button";
  autoWinBtn.className = "nv-btn";
  autoWinBtn.textContent = "Auto 2–98%";
  autoWinBtn.title = "Set robust 2nd–98th percentile intensity window (excluding >30% zero background)";
  autoWinBtn.setAttribute("data-testid", "nv-auto-window");
  const histBtn = document.createElement("button");
  histBtn.type = "button";
  histBtn.className = "nv-btn";
  histBtn.textContent = "Hist";
  histBtn.title = "Toggle interactive voxel intensity histogram & percentile auto-windowing (2–98% / 1–99% / Full)";
  histBtn.setAttribute("aria-pressed", "false");
  histBtn.setAttribute("data-testid", "nv-hist-toggle");
  winWrap.append("Min", minInput, "Max", maxInput, autoWinBtn, histBtn);
  bar.append(winWrap);

  const frameWrap = document.createElement("label");
  frameWrap.className = "nv-opacity";
  frameWrap.hidden = true;
  const frameLabel = document.createElement("span");
  frameLabel.textContent = "4D 0/0";
  const frameInput = document.createElement("input");
  frameInput.type = "range";
  frameInput.min = "0";
  frameInput.max = "0";
  frameInput.step = "1";
  frameInput.value = "0";
  frameInput.setAttribute("aria-label", "4D Frame");

  const cineBtn = document.createElement("button");
  cineBtn.type = "button";
  cineBtn.className = "nv-btn";
  cineBtn.textContent = "Play";
  cineBtn.title = "Play/pause 4D cine loop";
  cineBtn.setAttribute("aria-label", "4D Cine Playback");
  cineBtn.setAttribute("aria-pressed", "false");

  const cineFpsSelect = document.createElement("select");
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

  let overlayBtn: HTMLButtonElement | undefined;
  let overlayMenu: HTMLDivElement | undefined;
  if (options.hasListFiles) {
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

  const drawSelect = document.createElement("select");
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

  const undoBtn = document.createElement("button");
  undoBtn.type = "button";
  undoBtn.className = "nv-btn";
  undoBtn.textContent = "Undo";
  undoBtn.title = "Undo last ROI stroke";
  undoBtn.hidden = true;
  bar.append(undoBtn);

  let saveRoiBtn: HTMLButtonElement | undefined;
  if (options.hasWriteFile) {
    saveRoiBtn = document.createElement("button");
    saveRoiBtn.type = "button";
    saveRoiBtn.className = "nv-btn nv-btn-accent";
    saveRoiBtn.textContent = "Save ROI";
    saveRoiBtn.title = "Save drawn ROI mask to /data";
    saveRoiBtn.hidden = true;
    bar.append(saveRoiBtn);
  }

  const roiStatsBtn = document.createElement("button");
  roiStatsBtn.type = "button";
  roiStatsBtn.className = "nv-btn";
  roiStatsBtn.textContent = "ROI Stats";
  roiStatsBtn.title = "Show drawn ROI voxel count, physical volume (mm³), and intensity statistics";
  roiStatsBtn.setAttribute("aria-pressed", "false");
  bar.append(roiStatsBtn);

  const plot4dBtn = document.createElement("button");
  plot4dBtn.type = "button";
  plot4dBtn.className = "nv-btn";
  plot4dBtn.textContent = "4D Plot";
  plot4dBtn.title = "Plot voxel signal across 4D frames";
  plot4dBtn.setAttribute("aria-pressed", "false");
  plot4dBtn.hidden = true;
  bar.append(plot4dBtn);

  const clustersBtn = document.createElement("button");
  clustersBtn.type = "button";
  clustersBtn.className = "nv-btn";
  clustersBtn.textContent = "Clusters";
  clustersBtn.title = "Threshold active scalar layer and list 3D 26-connected cluster peaks";
  clustersBtn.setAttribute("aria-pressed", "false");
  clustersBtn.setAttribute("data-testid", "nv-clusters-btn");
  bar.append(clustersBtn);

  let linkBtn: HTMLButtonElement | undefined;
  if (options.hasSyncBus) {
    linkBtn = document.createElement("button");
    linkBtn.type = "button";
    linkBtn.className = "nv-btn";
    linkBtn.textContent = "Link";
    linkBtn.title = "Synchronize crosshairs in world-space mm with other linked NiiVue tabs in this session";
    linkBtn.setAttribute("aria-label", "Sync crosshairs");
    linkBtn.setAttribute("aria-pressed", "false");
    bar.append(linkBtn);
  }

  let atlasBtn: HTMLButtonElement | undefined;
  if (options.hasListFiles) {
    atlasBtn = document.createElement("button");
    atlasBtn.type = "button";
    atlasBtn.className = "nv-btn";
    atlasBtn.textContent = "Atlas";
    atlasBtn.title = "Load or clear a workspace label atlas (.nii/.nii.gz + optional .tsv/.lut)";
    bar.append(atlasBtn);
  }

  let saveSceneBtn: HTMLButtonElement | undefined;
  if (options.hasWriteFile) {
    saveSceneBtn = document.createElement("button");
    saveSceneBtn.type = "button";
    saveSceneBtn.className = "nv-btn";
    saveSceneBtn.textContent = "Save Scene";
    saveSceneBtn.title = "Save current layers, windowing, and crosshair to a workspace .niivue.json bookmark";
    bar.append(saveSceneBtn);
  }

  let loadSceneBtn: HTMLButtonElement | undefined;
  if (options.hasListFiles) {
    loadSceneBtn = document.createElement("button");
    loadSceneBtn.type = "button";
    loadSceneBtn.className = "nv-btn";
    loadSceneBtn.textContent = "Load Scene";
    loadSceneBtn.title = "Restore a workspace .niivue.json scene bookmark";
    bar.append(loadSceneBtn);
  }

  let quickOpSelect: HTMLSelectElement | undefined;
  if (options.hasQuickOp) {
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

  const shotBtn = document.createElement("button");
  shotBtn.type = "button";
  shotBtn.className = "nv-btn";
  shotBtn.textContent = "PNG";
  shotBtn.title = "Download PNG screenshot";
  bar.append(shotBtn);

  return {
    bar,
    sliceSelect,
    layerSelect,
    visBtn,
    cmapSelect,
    opacityInput,
    minInput,
    maxInput,
    autoWinBtn,
    histBtn,
    quickOpSelect,
    frameWrap,
    frameInput,
    frameLabel,
    cineBtn,
    cineFpsSelect,
    drawSelect,
    undoBtn,
    saveRoiBtn,
    roiStatsBtn,
    plot4dBtn,
    clustersBtn,
    linkBtn,
    atlasBtn,
    saveSceneBtn,
    loadSceneBtn,
    overlayBtn,
    overlayMenu,
    shotBtn,
  };
}
