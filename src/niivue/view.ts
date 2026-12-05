import { Niivue, SLICE_TYPE } from "@niivue/niivue";
import { isMeshFile, isVolumeFile } from "./formats.ts";

export interface NiivueLayerSpec {
  path?: string;
  url?: string;
  name?: string;
  colormap?: string;
  opacity?: number;
  cal_min?: number;
  cal_max?: number;
}

export interface NiivueOpenSpec {
  volumes?: NiivueLayerSpec[];
  meshes?: NiivueLayerSpec[];
  sliceType?: "axial" | "coronal" | "sagittal" | "multiplanar" | "render" | number;
  showToolbar?: boolean;
  compact?: boolean;
}

export interface NiivueHostIO {
  readFile: (path: string) => Promise<Uint8Array>;
  writeFile?: (path: string, bytes: Uint8Array) => Promise<void>;
  uniquePath?: (dir: string, name: string) => Promise<string>;
  listFiles?: (dir: string) => Promise<{ name: string; path: string; dir: boolean }[]>;
}

export interface NiivueState {
  ready: boolean;
  error?: string;
  volumes: number;
  meshes: number;
  activeLayer: number;
  colormap: string;
  sliceType: number;
  crosshair: string;
  drawingEnabled: boolean;
  penValue: number;
  frame4D: number;
  totalFrames4D: number;
}

export interface NiivueController {
  element: HTMLElement;
  resize: () => void;
  dispose: () => void;
  state: () => NiivueState;
  setSliceType: (kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render") => void;
  setColormap: (colormap: string) => void;
  setOpacity: (opacity: number) => void;
  setActiveLayer: (index: number) => void;
  setWindowRange: (calMin: number, calMax: number) => void;
  setFrame4D: (frame: number) => void;
  setDrawing: (enabled: boolean, penValue?: number) => void;
  undoDrawing: () => void;
  saveDrawingToWorkspace: (targetPath?: string) => Promise<string>;
  addOverlay: (layer: NiivueLayerSpec) => Promise<void>;
  saveScreenshot: (filename?: string) => void;
}

const COLORMAPS = [
  "gray", "hot", "cool", "winter", "warm", "plasma", "viridis", "red", "green", "blue", "redyell",
];

const LARGE_FILE_WARN_BYTES = 500 * 1024 * 1024;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

function resolveSliceType(kind: NiivueOpenSpec["sliceType"], hasOnlyMeshes: boolean): number {
  if (typeof kind === "number") return kind;
  switch (kind) {
    case "axial": return SLICE_TYPE.AXIAL;
    case "coronal": return SLICE_TYPE.CORONAL;
    case "sagittal": return SLICE_TYPE.SAGITTAL;
    case "render": return SLICE_TYPE.RENDER;
    case "multiplanar": return SLICE_TYPE.MULTIPLANAR;
    default: return hasOnlyMeshes ? SLICE_TYPE.RENDER : SLICE_TYPE.MULTIPLANAR;
  }
}

export function normalizeWorkspacePath(raw: string): string {
  let clean = raw.trim();
  if (clean.startsWith("Neurodesk:")) clean = clean.slice("Neurodesk:".length);
  if (clean.startsWith("/data/")) clean = clean.slice("/data/".length);
  else if (clean === "/data") clean = "";
  else if (clean.startsWith("/drive/")) clean = clean.slice("/drive/".length);
  else if (clean === "/drive") clean = "";
  else if (clean.startsWith("/")) {
    throw new Error(`Path "${raw}" is outside /data. Move or save the file in /data to open it in NiiVue.`);
  }
  const parts: string[] = [];
  for (const part of clean.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) throw new Error(`Path escapes workspace: ${raw}`);
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

function validateRemoteUrl(raw: string): string {
  const parsed = new URL(raw, location.href);
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.href;
}

function baseName(pathOrUrl: string): string {
  const clean = pathOrUrl.split("?")[0].split("#")[0];
  return clean.split("/").filter(Boolean).pop() ?? "volume.nii.gz";
}

function isRemoteUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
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
  const root = document.createElement("div");
  root.className = `nv-root${spec.compact ? " nv-compact" : ""}`;

  const showToolbar = spec.showToolbar !== false;
  let sliceSelect: HTMLSelectElement | undefined;
  let layerSelect: HTMLSelectElement | undefined;
  let visBtn: HTMLButtonElement | undefined;
  let cmapSelect: HTMLSelectElement | undefined;
  let opacityInput: HTMLInputElement | undefined;
  let minInput: HTMLInputElement | undefined;
  let maxInput: HTMLInputElement | undefined;
  let frameWrap: HTMLLabelElement | undefined;
  let frameInput: HTMLInputElement | undefined;
  let frameLabel: HTMLSpanElement | undefined;
  let drawSelect: HTMLSelectElement | undefined;
  let undoBtn: HTMLButtonElement | undefined;
  let saveRoiBtn: HTMLButtonElement | undefined;
  let overlayBtn: HTMLButtonElement | undefined;
  let overlayMenu: HTMLDivElement | undefined;
  let shotBtn: HTMLButtonElement | undefined;
  let bannerEl: HTMLDivElement | undefined;

  if (showToolbar) {
    const bar = document.createElement("div");
    bar.className = "nv-toolbar";

    sliceSelect = document.createElement("select");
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

    layerSelect = document.createElement("select");
    layerSelect.className = "nv-select nv-layer-select";
    layerSelect.title = "Active volume layer";
    layerSelect.setAttribute("aria-label", "Active layer");
    layerSelect.hidden = true;
    bar.append(layerSelect);

    visBtn = document.createElement("button");
    visBtn.type = "button";
    visBtn.className = "nv-btn";
    visBtn.textContent = "Hide";
    visBtn.title = "Toggle active layer visibility";
    visBtn.hidden = true;
    bar.append(visBtn);

    cmapSelect = document.createElement("select");
    cmapSelect.className = "nv-select";
    cmapSelect.title = "Colormap";
    cmapSelect.setAttribute("aria-label", "Colormap");
    for (const cmap of COLORMAPS) {
      const opt = document.createElement("option");
      opt.value = cmap;
      opt.textContent = cmap;
      cmapSelect.append(opt);
    }
    bar.append(cmapSelect);

    const opWrap = document.createElement("label");
    opWrap.className = "nv-opacity";
    opWrap.textContent = "Opacity";
    opacityInput = document.createElement("input");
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
    minInput = document.createElement("input");
    minInput.type = "number";
    minInput.className = "nv-num";
    minInput.placeholder = "min";
    minInput.step = "any";
    minInput.setAttribute("aria-label", "Window min");
    maxInput = document.createElement("input");
    maxInput.type = "number";
    maxInput.className = "nv-num";
    maxInput.placeholder = "max";
    maxInput.step = "any";
    maxInput.setAttribute("aria-label", "Window max");
    winWrap.append("Min", minInput, "Max", maxInput);
    bar.append(winWrap);

    frameWrap = document.createElement("label");
    frameWrap.className = "nv-opacity";
    frameWrap.hidden = true;
    frameLabel = document.createElement("span");
    frameLabel.textContent = "4D 0/0";
    frameInput = document.createElement("input");
    frameInput.type = "range";
    frameInput.min = "0";
    frameInput.max = "0";
    frameInput.step = "1";
    frameInput.value = "0";
    frameInput.setAttribute("aria-label", "4D Frame");
    frameWrap.append(frameLabel, frameInput);
    bar.append(frameWrap);

    if (io.listFiles) {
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

    drawSelect = document.createElement("select");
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

    undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "nv-btn";
    undoBtn.textContent = "Undo";
    undoBtn.title = "Undo last ROI stroke";
    undoBtn.hidden = true;
    bar.append(undoBtn);

    if (io.writeFile) {
      saveRoiBtn = document.createElement("button");
      saveRoiBtn.type = "button";
      saveRoiBtn.className = "nv-btn nv-btn-accent";
      saveRoiBtn.textContent = "Save ROI";
      saveRoiBtn.title = "Save drawn ROI mask to /data";
      saveRoiBtn.hidden = true;
      bar.append(saveRoiBtn);
    }

    shotBtn = document.createElement("button");
    shotBtn.type = "button";
    shotBtn.className = "nv-btn";
    shotBtn.textContent = "PNG";
    shotBtn.title = "Download PNG screenshot";
    bar.append(shotBtn);

    root.append(bar);
  }

  const stage = document.createElement("div");
  stage.className = "nv-stage";
  const canvas = document.createElement("canvas");
  canvas.className = "nv-canvas";
  stage.append(canvas);

  bannerEl = document.createElement("div");
  bannerEl.className = "nv-banner";
  bannerEl.hidden = true;
  stage.append(bannerEl);

  root.append(stage);

  const footer = document.createElement("div");
  footer.className = "nv-footer";
  footer.textContent = "Loading…";
  root.append(footer);

  container.replaceChildren(root);

  let disposed = false;
  let ready = false;
  let errorText: string | undefined;
  let selectedLayer = 0;
  let currentColormap = spec.volumes?.[0]?.colormap ?? "gray";
  let currentSliceType = SLICE_TYPE.MULTIPLANAR;
  let currentCrosshair = "";
  let drawingEnabled = false;
  let currentPenValue = 1;
  let currentFrame4D = 0;
  let totalFrames4D = 1;
  const savedOpacity = new Map<string, number>();
  const activeUrls = new Set<string>();

  const nv = new Niivue({
    backColor: [0.08, 0.09, 0.11, 1],
    show3Dcrosshair: true,
    dragAndDropEnabled: false,
  });
  nv.onLocationChange = (data: unknown) => {
    if (disposed) return;
    const loc = data as { string?: string } | undefined;
    const text = loc?.string?.trim() ?? "";
    if (text) {
      currentCrosshair = text;
      footer.textContent = text;
    }
  };

  function showBanner(msg: string, isError = false, autoHideMs = 0): void {
    if (!bannerEl) return;
    bannerEl.textContent = msg;
    bannerEl.className = isError ? "nv-banner nv-banner-error" : "nv-banner";
    bannerEl.hidden = false;
    if (autoHideMs > 0) {
      setTimeout(() => {
        if (!disposed && bannerEl && bannerEl.textContent === msg) bannerEl.hidden = true;
      }, autoHideMs);
    }
  }

  function revokeUrl(url: string): void {
    if (activeUrls.delete(url)) URL.revokeObjectURL(url);
  }

  function activeVolumeIndex(): number {
    if (!nv.volumes.length) return -1;
    return Math.max(0, Math.min(selectedLayer, nv.volumes.length - 1));
  }

  function syncLayerControls(): void {
    const count = nv.volumes.length;
    if (layerSelect) {
      layerSelect.replaceChildren();
      for (let i = 0; i < count; i++) {
        const vol = nv.volumes[i];
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = `${i + 1}: ${vol.name || `Layer ${i + 1}`}`;
        layerSelect.append(opt);
      }
      layerSelect.hidden = count <= 1;
      if (count > 0) {
        selectedLayer = Math.max(0, Math.min(selectedLayer, count - 1));
        layerSelect.value = String(selectedLayer);
      }
    }
    const idx = activeVolumeIndex();
    if (idx < 0) return;
    const vol = nv.volumes[idx];
    currentColormap = vol.colormap || currentColormap;
    if (cmapSelect) cmapSelect.value = COLORMAPS.includes(currentColormap) ? currentColormap : "gray";
    const op = typeof vol.opacity === "number" ? vol.opacity : 1;
    if (opacityInput) opacityInput.value = String(op);
    if (visBtn) {
      visBtn.hidden = count <= 1;
      visBtn.textContent = op > 0 ? "Hide" : "Show";
    }
    if (minInput && typeof vol.cal_min === "number" && Number.isFinite(vol.cal_min)) {
      minInput.value = String(Number(vol.cal_min.toPrecision(4)));
    }
    if (maxInput && typeof vol.cal_max === "number" && Number.isFinite(vol.cal_max)) {
      maxInput.value = String(Number(vol.cal_max.toPrecision(4)));
    }
    const frames = Math.max(1, (vol as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
    totalFrames4D = frames;
    currentFrame4D = Math.max(0, Math.min(nv.getFrame4D(vol.id) || 0, frames - 1));
    if (frameWrap && frameInput && frameLabel) {
      frameWrap.hidden = frames <= 1;
      frameInput.max = String(frames - 1);
      frameInput.value = String(currentFrame4D);
      frameLabel.textContent = `4D ${currentFrame4D + 1}/${frames}`;
    }
  }

  async function resolveLayerUrl(layer: NiivueLayerSpec): Promise<{ url: string; name: string; blobUrl?: string }> {
    const raw = layer.path ?? layer.url ?? "";
    if (!raw) throw new Error("Missing layer path or URL");
    if (layer.url && !layer.path && isRemoteUrl(layer.url)) {
      const url = validateRemoteUrl(layer.url);
      return { url, name: layer.name ?? baseName(url) };
    }
    if (isRemoteUrl(raw)) {
      const url = validateRemoteUrl(raw);
      return { url, name: layer.name ?? baseName(url) };
    }
    const wsPath = normalizeWorkspacePath(raw);
    const bytes = await io.readFile(wsPath);
    if (bytes.byteLength > LARGE_FILE_WARN_BYTES) {
      showBanner(`Large file (${Math.round(bytes.byteLength / (1024 * 1024))} MB) — loading in browser memory…`);
    }
    const part: BlobPart = bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
    const blobUrl = URL.createObjectURL(new Blob([part]));
    activeUrls.add(blobUrl);
    return { url: blobUrl, name: layer.name ?? baseName(wsPath), blobUrl };
  }

  async function resolveLayersBatch(layers: NiivueLayerSpec[]) {
    const settled = await Promise.allSettled(layers.map((layer) => resolveLayerUrl(layer)));
    const firstRejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstRejected) {
      for (const item of settled) {
        if (item.status === "fulfilled" && item.value.blobUrl) revokeUrl(item.value.blobUrl);
      }
      throw firstRejected.reason;
    }
    return settled.map((r) => (r as PromiseFulfilledResult<{ url: string; name: string; blobUrl?: string }>).value);
  }

  function setSliceType(kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render"): void {
    const code = resolveSliceType(kind, false);
    currentSliceType = code;
    if (sliceSelect) sliceSelect.value = kind;
    if (!disposed && ready) nv.setSliceType(code);
  }

  function setActiveLayer(index: number): void {
    if (!nv.volumes.length) return;
    selectedLayer = Math.max(0, Math.min(Math.floor(index), nv.volumes.length - 1));
    syncLayerControls();
  }

  function setColormap(colormap: string): void {
    currentColormap = colormap;
    if (cmapSelect) cmapSelect.value = colormap;
    const idx = activeVolumeIndex();
    if (!disposed && ready && idx >= 0) {
      nv.setColormap(nv.volumes[idx].id, colormap);
    }
  }

  function setOpacity(opacity: number): void {
    const clamped = Math.max(0, Math.min(1, opacity));
    if (opacityInput) opacityInput.value = String(clamped);
    const idx = activeVolumeIndex();
    if (!disposed && ready && idx >= 0) {
      nv.setOpacity(idx, clamped);
      if (clamped > 0) savedOpacity.set(nv.volumes[idx].id, clamped);
      if (visBtn) visBtn.textContent = clamped > 0 ? "Hide" : "Show";
    }
  }

  function setWindowRange(calMin: number, calMax: number): void {
    const idx = activeVolumeIndex();
    if (disposed || !ready || idx < 0) return;
    if (!Number.isFinite(calMin) || !Number.isFinite(calMax) || calMin >= calMax) return;
    nv.volumes[idx].cal_min = calMin;
    nv.volumes[idx].cal_max = calMax;
    nv.updateGLVolume();
  }

  function setFrame4D(frame: number): void {
    const idx = activeVolumeIndex();
    if (disposed || !ready || idx < 0) return;
    const vol = nv.volumes[idx];
    const frames = Math.max(1, (vol as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
    const clamped = Math.max(0, Math.min(Math.floor(frame), frames - 1));
    currentFrame4D = clamped;
    nv.setFrame4D(vol.id, clamped);
    if (frameInput) frameInput.value = String(clamped);
    if (frameLabel) frameLabel.textContent = `4D ${clamped + 1}/${frames}`;
  }

  function setDrawing(enabled: boolean, penValue = currentPenValue): void {
    drawingEnabled = enabled;
    currentPenValue = penValue;
    if (drawSelect) drawSelect.value = enabled ? String(penValue) : "off";
    if (undoBtn) undoBtn.hidden = !enabled;
    if (saveRoiBtn) saveRoiBtn.hidden = !enabled;
    if (!disposed && ready) {
      nv.setDrawingEnabled(enabled);
      if (enabled) nv.setPenValue(penValue, true);
    }
  }

  function undoDrawing(): void {
    if (!disposed && ready && drawingEnabled) {
      nv.drawUndo();
    }
  }

  async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
    if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return bytes;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  let roiSaveQueue: Promise<unknown> = Promise.resolve();

  async function saveDrawingToWorkspaceInner(targetPath?: string): Promise<string> {
    if (disposed || !ready) throw new Error("Viewer is not ready.");
    if (!io.writeFile) throw new Error("Workspace write bridge is unavailable.");
    const raw = await nv.saveImage({ filename: "", isSaveDrawing: true, volumeByIndex: 0 });
    if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
      throw new Error("No ROI drawing data to save yet (paint a stroke first).");
    }
    const canGzip = typeof CompressionStream === "function";
    const baseSpec = spec.volumes?.[0]?.path ?? spec.volumes?.[0]?.name ?? "drawing.nii.gz";
    const wsBase = isRemoteUrl(baseSpec) ? baseName(baseSpec) : normalizeWorkspacePath(baseSpec);
    const slash = wsBase.lastIndexOf("/");
    const dir = slash >= 0 ? wsBase.slice(0, slash) : "";
    const fileOnly = slash >= 0 ? wsBase.slice(slash + 1) : wsBase;
    const stem = fileOnly.replace(/\.(nii(\.gz)?|mgh|mgz|nrrd|mha|mif(\.gz)?)$/i, "") || "drawing";

    let dest: string;
    if (targetPath) {
      dest = normalizeWorkspacePath(targetPath);
    } else {
      const ext = canGzip ? ".nii.gz" : ".nii";
      const desiredName = `${stem}_roi${ext}`;
      dest = io.uniquePath ? await io.uniquePath(dir, desiredName) : (dir ? `${dir}/${desiredName}` : desiredName);
    }

    const wantGzip = dest.toLowerCase().endsWith(".gz");
    if (wantGzip && !canGzip) {
      throw new Error("This browser does not support gzip CompressionStream; save with a .nii extension instead.");
    }
    const payload = wantGzip ? await gzipBytes(raw) : raw;
    await io.writeFile(dest, payload);
    showBanner(`Saved ROI mask to /data/${dest}`, false, 4000);
    return dest;
  }

  function saveDrawingToWorkspace(targetPath?: string): Promise<string> {
    const run = roiSaveQueue.then(
      () => saveDrawingToWorkspaceInner(targetPath),
      () => saveDrawingToWorkspaceInner(targetPath),
    );
    roiSaveQueue = run.catch(() => {});
    return run;
  }

  async function addOverlay(layer: NiivueLayerSpec): Promise<void> {
    if (disposed || !ready) return;
    const resolved = await resolveLayerUrl(layer);
    try {
      const cmap = layer.colormap ?? "hot";
      const opacity = layer.opacity ?? 0.65;
      await nv.addVolumeFromUrl({
        url: resolved.url,
        name: resolved.name,
        colormap: cmap,
        opacity,
        ...(layer.cal_min !== undefined ? { cal_min: layer.cal_min } : {}),
        ...(layer.cal_max !== undefined ? { cal_max: layer.cal_max } : {}),
      });
      if (!disposed) {
        selectedLayer = nv.volumes.length - 1;
        syncLayerControls();
        nv.updateGLVolume();
      }
    } finally {
      if (resolved.blobUrl) revokeUrl(resolved.blobUrl);
    }
  }

  function saveScreenshot(filename?: string): void {
    if (disposed || !ready) return;
    const base = spec.volumes?.[0]?.name ?? spec.meshes?.[0]?.name ?? baseName(spec.volumes?.[0]?.path ?? spec.meshes?.[0]?.path ?? "niivue");
    const out = filename ?? `${base.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "") || "niivue"}.png`;
    nv.saveScene(out);
  }

  sliceSelect?.addEventListener("change", () => {
    setSliceType(sliceSelect!.value as "axial" | "coronal" | "sagittal" | "multiplanar" | "render");
  });
  layerSelect?.addEventListener("change", () => setActiveLayer(Number(layerSelect!.value)));
  visBtn?.addEventListener("click", () => {
    const idx = activeVolumeIndex();
    if (idx < 0) return;
    const vol = nv.volumes[idx];
    const current = typeof vol.opacity === "number" ? vol.opacity : 1;
    if (current > 0) {
      savedOpacity.set(vol.id, current);
      setOpacity(0);
    } else {
      setOpacity(savedOpacity.get(vol.id) ?? 1);
    }
  });
  cmapSelect?.addEventListener("change", () => setColormap(cmapSelect!.value));
  opacityInput?.addEventListener("input", () => setOpacity(Number(opacityInput!.value)));
  const applyWindow = () => {
    if (!minInput || !maxInput) return;
    setWindowRange(Number(minInput.value), Number(maxInput.value));
  };
  minInput?.addEventListener("change", applyWindow);
  maxInput?.addEventListener("change", applyWindow);
  frameInput?.addEventListener("input", () => setFrame4D(Number(frameInput!.value)));
  drawSelect?.addEventListener("change", () => {
    const val = drawSelect!.value;
    if (val === "off") setDrawing(false);
    else setDrawing(true, Number(val));
  });
  undoBtn?.addEventListener("click", () => undoDrawing());
  saveRoiBtn?.addEventListener("click", () => {
    if (saveRoiBtn) saveRoiBtn.disabled = true;
    void saveDrawingToWorkspace()
      .catch((err) => {
        showBanner(`Could not save ROI: ${err instanceof Error ? err.message : err}`, true, 5000);
      })
      .finally(() => {
        if (saveRoiBtn) saveRoiBtn.disabled = false;
      });
  });
  shotBtn?.addEventListener("click", () => saveScreenshot());

  async function collectVolumes(dir: string, out: string[], depth = 0): Promise<void> {
    if (!io.listFiles || depth > 3 || out.length >= 60) return;
    const entries = await io.listFiles(dir);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.dir) {
        await collectVolumes(entry.path, out, depth + 1);
      } else if (isVolumeFile(entry.name)) {
        out.push(entry.path);
      }
      if (out.length >= 60) break;
    }
  }

  const closeOverlayMenu = (event: MouseEvent) => {
    if (overlayMenu && !overlayMenu.hidden && !overlayMenu.contains(event.target as Node) && event.target !== overlayBtn) {
      overlayMenu.hidden = true;
    }
  };
  document.addEventListener("click", closeOverlayMenu);

  overlayBtn?.addEventListener("click", async () => {
    if (!overlayMenu) return;
    if (!overlayMenu.hidden) {
      overlayMenu.hidden = true;
      return;
    }
    overlayMenu.replaceChildren();
    const loading = document.createElement("div");
    loading.className = "nv-overlay-empty";
    loading.textContent = "Scanning /data…";
    overlayMenu.append(loading);
    overlayMenu.hidden = false;
    try {
      const files: string[] = [];
      await collectVolumes("", files);
      if (disposed) return;
      overlayMenu.replaceChildren();
      if (!files.length) {
        const empty = document.createElement("div");
        empty.className = "nv-overlay-empty";
        empty.textContent = "No volume files found in /data";
        overlayMenu.append(empty);
        return;
      }
      for (const path of files) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "nv-overlay-item";
        item.textContent = `/data/${path}`;
        item.addEventListener("click", () => {
          overlayMenu!.hidden = true;
          void addOverlay({ path, colormap: "hot", opacity: 0.65 }).catch((err) => {
            showBanner(`Could not load overlay ${path}: ${err instanceof Error ? err.message : err}`, true);
          });
        });
        overlayMenu.append(item);
      }
    } catch (err) {
      if (disposed) return;
      overlayMenu.replaceChildren();
      const empty = document.createElement("div");
      empty.className = "nv-overlay-empty";
      empty.textContent = `Could not list files: ${err instanceof Error ? err.message : err}`;
      overlayMenu.append(empty);
    }
  });

  const resizeObserver = new ResizeObserver(() => {
    if (!disposed && ready) {
      try { nv.resizeListener(); } catch {}
    }
  });
  resizeObserver.observe(stage);

  // Kick off async initialization.
  void (async () => {
    try {
      const volumesSpec: NiivueLayerSpec[] = [];
      const meshesSpec: NiivueLayerSpec[] = [...(spec.meshes ?? [])];
      for (const item of spec.volumes ?? []) {
        const name = item.name ?? baseName(item.path ?? item.url ?? "");
        if (isMeshFile(name)) meshesSpec.push(item);
        else volumesSpec.push(item);
      }

      const onlyMeshes = volumesSpec.length === 0 && meshesSpec.length > 0;
      currentSliceType = resolveSliceType(spec.sliceType, onlyMeshes);
      if (sliceSelect) {
        const nameMap: Record<number, string> = {
          [SLICE_TYPE.AXIAL]: "axial",
          [SLICE_TYPE.CORONAL]: "coronal",
          [SLICE_TYPE.SAGITTAL]: "sagittal",
          [SLICE_TYPE.MULTIPLANAR]: "multiplanar",
          [SLICE_TYPE.RENDER]: "render",
        };
        sliceSelect.value = nameMap[currentSliceType] ?? "multiplanar";
      }

      await nv.attachToCanvas(canvas);
      if (disposed) return;
      nv.setSliceType(currentSliceType);

      if (volumesSpec.length > 0) {
        const resolved = await resolveLayersBatch(volumesSpec);
        try {
          if (disposed) return;
          await nv.loadVolumes(resolved.map((r, idx) => ({
            url: r.url,
            name: r.name,
            colormap: volumesSpec[idx].colormap ?? (idx === 0 ? "gray" : "hot"),
            opacity: volumesSpec[idx].opacity ?? (idx === 0 ? 1 : 0.65),
            ...(volumesSpec[idx].cal_min !== undefined ? { cal_min: volumesSpec[idx].cal_min } : {}),
            ...(volumesSpec[idx].cal_max !== undefined ? { cal_max: volumesSpec[idx].cal_max } : {}),
          })));
          selectedLayer = volumesSpec.length - 1;
        } finally {
          for (const r of resolved) {
            if (r.blobUrl) revokeUrl(r.blobUrl);
          }
        }
      }

      if (meshesSpec.length > 0 && !disposed) {
        const resolved = await resolveLayersBatch(meshesSpec);
        try {
          if (disposed) return;
          await nv.loadMeshes(resolved.map((r, idx) => ({
            url: r.url,
            name: r.name,
            ...(meshesSpec[idx].opacity !== undefined ? { opacity: meshesSpec[idx].opacity } : {}),
          })));
        } finally {
          for (const r of resolved) {
            if (r.blobUrl) revokeUrl(r.blobUrl);
          }
        }
      }

      if (disposed) return;
      ready = true;
      syncLayerControls();
      if (bannerEl && !bannerEl.classList.contains("nv-banner-error")) bannerEl.hidden = true;
      if (!currentCrosshair) {
        const parts: string[] = [];
        if (nv.volumes.length) parts.push(`${nv.volumes.length} volume${nv.volumes.length === 1 ? "" : "s"}`);
        if (nv.meshes.length) parts.push(`${nv.meshes.length} mesh${nv.meshes.length === 1 ? "" : "es"}`);
        footer.textContent = parts.length ? `Ready (${parts.join(", ")})` : "Ready";
      }
      nv.resizeListener();
    } catch (err) {
      if (disposed) return;
      errorText = err instanceof Error ? err.message : String(err);
      showBanner(`NiiVue could not open this file: ${errorText}`, true);
      footer.textContent = "Failed to load";
    }
  })();

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    ready = false;
    resizeObserver.disconnect();
    document.removeEventListener("click", closeOverlayMenu);
    for (const url of activeUrls) URL.revokeObjectURL(url);
    activeUrls.clear();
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
    canvas.remove();
    root.remove();
  }

  return {
    element: root,
    resize: () => {
      if (!disposed && ready) {
        try { nv.resizeListener(); } catch {}
      }
    },
    dispose,
    state: () => ({
      ready,
      error: errorText,
      volumes: nv.volumes.length,
      meshes: nv.meshes.length,
      activeLayer: activeVolumeIndex(),
      colormap: currentColormap,
      sliceType: currentSliceType,
      crosshair: currentCrosshair || footer.textContent || "",
      drawingEnabled,
      penValue: currentPenValue,
      frame4D: currentFrame4D,
      totalFrames4D,
    }),
    setSliceType,
    setColormap,
    setOpacity,
    setActiveLayer,
    setWindowRange,
    setFrame4D,
    setDrawing,
    undoDrawing,
    saveDrawingToWorkspace,
    addOverlay,
    saveScreenshot,
  };
}
