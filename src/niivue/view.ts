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
  listFiles?: (dir: string) => Promise<{ name: string; path: string; dir: boolean }[]>;
}

export interface NiivueState {
  ready: boolean;
  error?: string;
  volumes: number;
  meshes: number;
  colormap: string;
  sliceType: number;
  crosshair: string;
}

export interface NiivueController {
  element: HTMLElement;
  resize: () => void;
  dispose: () => void;
  state: () => NiivueState;
  setSliceType: (kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render") => void;
  setColormap: (colormap: string) => void;
  setOpacity: (opacity: number) => void;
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
 * Mounts an interactive NiiVue viewer inside `container`.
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
  let cmapSelect: HTMLSelectElement | undefined;
  let opacityInput: HTMLInputElement | undefined;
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
  let currentColormap = spec.volumes?.[0]?.colormap ?? "gray";
  let currentSliceType = SLICE_TYPE.MULTIPLANAR;
  let currentCrosshair = "";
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

  function showBanner(msg: string, isError = false): void {
    if (!bannerEl) return;
    bannerEl.textContent = msg;
    bannerEl.className = isError ? "nv-banner nv-banner-error" : "nv-banner";
    bannerEl.hidden = false;
  }

  function revokeUrl(url: string): void {
    if (activeUrls.delete(url)) URL.revokeObjectURL(url);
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

  function activeVolumeIndex(): number {
    return nv.volumes.length > 0 ? nv.volumes.length - 1 : -1;
  }

  function setSliceType(kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render"): void {
    const code = resolveSliceType(kind, false);
    currentSliceType = code;
    if (sliceSelect) sliceSelect.value = kind;
    if (!disposed && ready) nv.setSliceType(code);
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
    }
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
        currentColormap = cmap;
        if (cmapSelect) cmapSelect.value = cmap;
        if (opacityInput) opacityInput.value = String(opacity);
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
  cmapSelect?.addEventListener("change", () => setColormap(cmapSelect!.value));
  opacityInput?.addEventListener("input", () => setOpacity(Number(opacityInput!.value)));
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
          const lastIdx = volumesSpec.length - 1;
          currentColormap = volumesSpec[lastIdx].colormap ?? (lastIdx === 0 ? "gray" : "hot");
          if (cmapSelect) cmapSelect.value = currentColormap;
          if (opacityInput) opacityInput.value = String(volumesSpec[lastIdx].opacity ?? (lastIdx === 0 ? 1 : 0.65));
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
      colormap: currentColormap,
      sliceType: currentSliceType,
      crosshair: currentCrosshair || footer.textContent || "",
    }),
    setSliceType,
    setColormap,
    setOpacity,
    addOverlay,
    saveScreenshot,
  };
}
