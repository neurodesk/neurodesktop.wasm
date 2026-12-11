import { NVMesh, type Niivue } from "@niivue/niivue";
import {
  FIBER_COLOR_MODES,
  MESH_SHADERS,
  type FiberColorMode,
  type MeshShaderName,
  type SceneBookmarkMesh,
} from "./atlas.ts";
import { isSurfaceOverlayFile, isTractFile } from "./formats.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { isRemoteUrl, normalizeWorkspacePath, type LayerResolver } from "./layer-source.ts";
import type { NiivueViewState } from "./view-context.ts";
import { COLORMAPS, type NiivueLayerSpec } from "./view-types.ts";

export interface MeshLayerLike {
  name?: string;
  colormap?: string;
  opacity?: number;
  cal_min?: number;
  cal_max?: number;
}

export interface MeshLike {
  id: string;
  name?: string;
  opacity?: number;
  meshShaderIndex?: number;
  fiberRadius?: number;
  fiberColor?: string;
  offsetPt0?: unknown;
  layers?: MeshLayerLike[];
}

export interface MeshSectionDeps {
  nv: Pick<Niivue, "meshes" | "setMeshProperty" | "setMeshShader" | "addMeshFromUrl" | "updateGLVolume"> &
    Partial<Pick<Niivue, "setMeshLayerProperty" | "gl">>;
  io?: Pick<NiivueHostIO, "listFiles">;
  state: NiivueViewState;
  layerResolver: Pick<LayerResolver, "resolveLayer" | "revokeUrl">;
  emitStateChange: () => void;
}

export function isTractMesh(mesh: MeshLike | undefined, wsPath?: string): boolean {
  if (!mesh) return false;
  if (wsPath && isTractFile(wsPath)) return true;
  if (mesh.name && isTractFile(mesh.name)) return true;
  const offsets = mesh.offsetPt0 as { length?: unknown } | null | undefined;
  if (offsets && typeof offsets.length === "number" && offsets.length > 0) return true;
  return false;
}

/**
 * Interactive Surface/Mesh & Tractography control bar (`nv-mesh-bar`):
 * auto-hidden when no meshes are loaded, exposes mesh selector, mesh opacity,
 * shader switcher (Phong/Matte/Toon/Outline/Rim), and tractography fiber
 * radius + fiber color mode (Global/Local/Fixed/DPV0).
 */
export function createMeshSection(deps: MeshSectionDeps) {
  const { nv, state, layerResolver } = deps;

  const bar = document.createElement("div");
  bar.className = "nv-toolbar nv-mesh-bar";
  bar.dataset.testid = "nv-mesh-bar";
  bar.hidden = true;

  const label = document.createElement("span");
  label.className = "nv-mesh-label";
  label.textContent = "Surface/Tract";
  bar.append(label);

  const meshSelect = document.createElement("select");
  meshSelect.className = "nv-select";
  meshSelect.title = "Active surface or tract mesh";
  meshSelect.setAttribute("aria-label", "Active mesh");
  meshSelect.dataset.testid = "nv-mesh-select";
  meshSelect.hidden = true;
  bar.append(meshSelect);

  const shaderSelect = document.createElement("select");
  shaderSelect.className = "nv-select";
  shaderSelect.title = "Surface shader";
  shaderSelect.setAttribute("aria-label", "Mesh shader");
  shaderSelect.dataset.testid = "nv-mesh-shader";
  for (const sh of MESH_SHADERS) {
    const opt = document.createElement("option");
    opt.value = sh;
    opt.textContent = sh;
    shaderSelect.append(opt);
  }
  bar.append(shaderSelect);

  const opWrap = document.createElement("label");
  opWrap.className = "nv-opacity";
  opWrap.textContent = "Mesh Opacity";
  const opacityInput = document.createElement("input");
  opacityInput.type = "range";
  opacityInput.min = "0";
  opacityInput.max = "1";
  opacityInput.step = "0.05";
  opacityInput.value = "1";
  opacityInput.title = "Active mesh opacity";
  opacityInput.dataset.testid = "nv-mesh-opacity";
  opWrap.append(opacityInput);
  bar.append(opWrap);

  const tractWrap = document.createElement("span");
  tractWrap.className = "nv-tract-controls";
  tractWrap.dataset.testid = "nv-tract-controls";
  tractWrap.hidden = true;

  const radWrap = document.createElement("label");
  radWrap.className = "nv-opacity";
  radWrap.textContent = "Fiber Radius";
  const radiusInput = document.createElement("input");
  radiusInput.type = "range";
  radiusInput.min = "0";
  radiusInput.max = "2";
  radiusInput.step = "0.1";
  radiusInput.value = "0";
  radiusInput.title = "Tractography streamline fiber radius";
  radiusInput.dataset.testid = "nv-fiber-radius";
  radWrap.append(radiusInput);

  const colorSelect = document.createElement("select");
  colorSelect.className = "nv-select";
  colorSelect.title = "Tractography fiber color mode";
  colorSelect.setAttribute("aria-label", "Fiber color mode");
  colorSelect.dataset.testid = "nv-fiber-color";
  for (const [val, text] of [
    ["Global", "Color: Global"],
    ["Local", "Color: Local"],
    ["Fixed", "Color: Fixed"],
    ["DPV0", "Color: DPV"],
  ] as const) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = text;
    colorSelect.append(opt);
  }
  tractWrap.append(radWrap, colorSelect);
  bar.append(tractWrap);

  // Surface scalar overlay controls (FreeSurfer .curv/.sulc/.thickness/.annot & GIFTI .func.gii/.shape.gii)
  const surfOverlayWrap = document.createElement("span");
  surfOverlayWrap.className = "nv-tract-controls";
  surfOverlayWrap.dataset.testid = "nv-surface-overlay-controls";
  surfOverlayWrap.hidden = true;

  const addLayerBtn = document.createElement("button");
  addLayerBtn.type = "button";
  addLayerBtn.className = "nv-btn";
  addLayerBtn.textContent = "+ Surface Overlay";
  addLayerBtn.title = "Attach a FreeSurfer (.curv, .sulc, .thickness, .annot) or GIFTI (.func.gii, .shape.gii) overlay to the active surface mesh";
  addLayerBtn.dataset.testid = "nv-surface-overlay-add";

  const layerCmapSelect = document.createElement("select");
  layerCmapSelect.className = "nv-select";
  layerCmapSelect.setAttribute("aria-label", "Surface overlay colormap");
  layerCmapSelect.dataset.testid = "nv-surface-overlay-cmap";
  layerCmapSelect.hidden = true;
  for (const cmap of COLORMAPS) {
    layerCmapSelect.append(new Option(cmap, cmap));
  }

  const layerOpInput = document.createElement("input");
  layerOpInput.type = "range";
  layerOpInput.min = "0";
  layerOpInput.max = "1";
  layerOpInput.step = "0.05";
  layerOpInput.value = "0.8";
  layerOpInput.title = "Surface overlay opacity";
  layerOpInput.dataset.testid = "nv-surface-overlay-opacity";
  layerOpInput.hidden = true;

  const layerCountEl = document.createElement("span");
  layerCountEl.style.cssText = "font-size:11px;color:#94a3b8;";
  layerCountEl.dataset.testid = "nv-surface-overlay-count";

  surfOverlayWrap.append(addLayerBtn, layerCmapSelect, layerOpInput, layerCountEl);
  bar.append(surfOverlayWrap);

  function activeMeshIndex(): number {
    if (!nv.meshes.length) return -1;
    return Math.max(0, Math.min(state.selectedMesh, nv.meshes.length - 1));
  }

  function syncMeshControls(): void {
    const count = nv.meshes.length;
    bar.hidden = count === 0;
    if (count === 0) return;

    state.selectedMesh = Math.max(0, Math.min(state.selectedMesh, count - 1));
    meshSelect.replaceChildren();
    for (let i = 0; i < count; i++) {
      const m = nv.meshes[i] as unknown as MeshLike;
      const opt = document.createElement("option");
      opt.value = String(i);
      opt.textContent = `${i + 1}: ${m.name || `Mesh ${i + 1}`}`;
      meshSelect.append(opt);
    }
    meshSelect.hidden = count <= 1;
    meshSelect.value = String(state.selectedMesh);

    const mesh = nv.meshes[state.selectedMesh] as unknown as MeshLike;
    const op = typeof mesh.opacity === "number" && Number.isFinite(mesh.opacity) ? mesh.opacity : 1;
    opacityInput.value = String(op);

    const shader = state.meshShaderNames.get(mesh.id) ?? "Phong";
    shaderSelect.value = (MESH_SHADERS as readonly string[]).includes(shader) ? shader : "Phong";

    const wsPath = state.meshWorkspacePaths.get(mesh.id);
    const tract = isTractMesh(mesh, wsPath);
    tractWrap.hidden = !tract;
    surfOverlayWrap.hidden = tract;
    if (!tract) {
      const layers = mesh.layers ?? [];
      const hasLayers = layers.length > 0;
      layerCmapSelect.hidden = !hasLayers;
      layerOpInput.hidden = !hasLayers;
      layerCountEl.textContent = hasLayers ? `${layers.length} overlay${layers.length === 1 ? "" : "s"}` : "";
      if (hasLayers) {
        const last = layers[layers.length - 1];
        if (last?.colormap && COLORMAPS.includes(last.colormap)) {
          layerCmapSelect.value = last.colormap;
        }
        if (typeof last?.opacity === "number" && Number.isFinite(last.opacity)) {
          layerOpInput.value = String(last.opacity);
        }
      }
      addLayerBtn.hidden = !deps.io?.listFiles;
    }
    if (tract) {
      const rad =
        typeof mesh.fiberRadius === "number" && Number.isFinite(mesh.fiberRadius)
          ? Math.max(0, Math.min(10, mesh.fiberRadius))
          : 0;
      radiusInput.max = String(Math.max(2, Math.ceil(rad)));
      radiusInput.value = String(rad);
      const rawColor = mesh.fiberColor === "DPV" ? "DPV0" : (mesh.fiberColor ?? "Global");
      colorSelect.value = (FIBER_COLOR_MODES as readonly string[]).includes(rawColor) ? rawColor : "Global";
    }
  }

  function resolveMeshIndex(meshIndex?: number): number {
    if (!nv.meshes.length) return -1;
    if (meshIndex === undefined) return activeMeshIndex();
    if (!Number.isFinite(meshIndex)) return -1;
    return Math.max(0, Math.min(Math.trunc(meshIndex), nv.meshes.length - 1));
  }

  function setActiveMesh(index: number): void {
    if (!nv.meshes.length || !Number.isFinite(index)) return;
    state.selectedMesh = Math.max(0, Math.min(Math.trunc(index), nv.meshes.length - 1));
    syncMeshControls();
    deps.emitStateChange();
  }

  function setMeshOpacity(opacity: number, meshIndex?: number): void {
    const idx = resolveMeshIndex(meshIndex);
    if (state.disposed || !state.ready || idx < 0 || !Number.isFinite(opacity)) return;
    const clamped = Math.max(0, Math.min(1, opacity));
    nv.setMeshProperty(idx, "opacity", clamped);
    if (idx === activeMeshIndex()) opacityInput.value = String(clamped);
    deps.emitStateChange();
  }

  function setMeshShader(shader: MeshShaderName, meshIndex?: number): void {
    const idx = resolveMeshIndex(meshIndex);
    if (state.disposed || !state.ready || idx < 0) return;
    if (!(MESH_SHADERS as readonly string[]).includes(shader)) return;
    const mesh = nv.meshes[idx] as unknown as MeshLike;
    nv.setMeshShader(idx, shader);
    state.meshShaderNames.set(mesh.id, shader);
    if (idx === activeMeshIndex()) shaderSelect.value = shader;
    deps.emitStateChange();
  }

  function setFiberRadius(radius: number, meshIndex?: number): void {
    const idx = resolveMeshIndex(meshIndex);
    if (state.disposed || !state.ready || idx < 0 || !Number.isFinite(radius)) return;
    const clamped = Math.max(0, Math.min(10, radius));
    nv.setMeshProperty(idx, "fiberRadius", clamped);
    if (idx === activeMeshIndex()) {
      radiusInput.max = String(Math.max(2, Math.ceil(clamped)));
      radiusInput.value = String(clamped);
    }
    deps.emitStateChange();
  }

  function setFiberColor(mode: FiberColorMode, meshIndex?: number): void {
    const idx = resolveMeshIndex(meshIndex);
    if (state.disposed || !state.ready || idx < 0) return;
    const normalized = (mode as string) === "DPV" ? "DPV0" : mode;
    if (!(FIBER_COLOR_MODES as readonly string[]).includes(normalized)) return;
    nv.setMeshProperty(idx, "fiberColor", normalized);
    if (idx === activeMeshIndex()) colorSelect.value = normalized;
    deps.emitStateChange();
  }

  function applyMeshBookmarkSettings(idx: number, bm: SceneBookmarkMesh): void {
    const mesh = nv.meshes[idx] as unknown as MeshLike | undefined;
    if (!mesh) return;
    if (typeof bm.opacity === "number" && Number.isFinite(bm.opacity)) {
      nv.setMeshProperty(idx, "opacity", Math.max(0, Math.min(1, bm.opacity)));
    }
    if (bm.shader && (MESH_SHADERS as readonly string[]).includes(bm.shader)) {
      nv.setMeshShader(idx, bm.shader);
      state.meshShaderNames.set(mesh.id, bm.shader);
    }
    if (typeof bm.fiberRadius === "number" && Number.isFinite(bm.fiberRadius)) {
      nv.setMeshProperty(idx, "fiberRadius", Math.max(0, Math.min(10, bm.fiberRadius)));
    }
    if (bm.fiberColor) {
      const normalized = (bm.fiberColor as string) === "DPV" ? "DPV0" : bm.fiberColor;
      if ((FIBER_COLOR_MODES as readonly string[]).includes(normalized)) {
        nv.setMeshProperty(idx, "fiberColor", normalized);
      }
    }
  }

  async function addMeshOverlay(layer: NiivueLayerSpec): Promise<void> {
    if (state.disposed || !state.ready) return;
    const resolved = await layerResolver.resolveLayer(layer);
    try {
      if (state.disposed || !state.ready) return;
      await nv.addMeshFromUrl({
        url: resolved.url,
        name: resolved.name,
        ...(layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
      });
      if (!state.disposed) {
        const addedIdx = nv.meshes.length - 1;
        state.selectedMesh = addedIdx;
        const added = nv.meshes[addedIdx] as unknown as MeshLike | undefined;
        if (added && layer.path && !isRemoteUrl(layer.path)) {
          state.meshWorkspacePaths.set(added.id, normalizeWorkspacePath(layer.path));
        }
        syncMeshControls();
        nv.updateGLVolume();
        deps.emitStateChange();
      }
    } finally {
      if (resolved.blobUrl) layerResolver.revokeUrl(resolved.blobUrl);
    }
  }

  async function addMeshLayerOverlay(layer: NiivueLayerSpec, meshIndex?: number): Promise<void> {
    const idx = resolveMeshIndex(meshIndex);
    if (state.disposed || !state.ready || idx < 0) return;
    const mesh = nv.meshes[idx] as unknown as NVMesh;
    const resolved = await layerResolver.resolveLayer(layer);
    try {
      if (state.disposed || !state.ready || nv.meshes[idx] !== (mesh as unknown)) return;
      const prevLayerCount = Array.isArray(mesh.layers) ? mesh.layers.length : 0;
      await NVMesh.loadLayer(
        {
          url: resolved.url,
          name: resolved.name,
          colormap: layer.colormap ?? "hot",
          opacity: layer.opacity ?? 0.85,
          ...(layer.cal_min !== undefined ? { cal_min: layer.cal_min } : {}),
          ...(layer.cal_max !== undefined ? { cal_max: layer.cal_max } : {}),
        } as unknown as Parameters<typeof NVMesh.loadLayer>[0],
        mesh,
      );
      if (state.disposed || nv.meshes[idx] !== (mesh as unknown)) return;
      if (!Array.isArray(mesh.layers) || mesh.layers.length <= prevLayerCount) {
        throw new Error(`Surface overlay "${resolved.name}" could not be applied to mesh "${mesh.name ?? mesh.id}".`);
      }
      if (nv.gl && typeof mesh.updateMesh === "function") {
        mesh.updateMesh(nv.gl);
      }
      if (layer.path && !isRemoteUrl(layer.path)) {
        const list = state.meshLayerWorkspacePaths.get(mesh.id) ?? [];
        list.push(normalizeWorkspacePath(layer.path));
        state.meshLayerWorkspacePaths.set(mesh.id, list);
      }
      syncMeshControls();
      nv.updateGLVolume();
      deps.emitStateChange();
    } finally {
      if (resolved.blobUrl) layerResolver.revokeUrl(resolved.blobUrl);
    }
  }

  addLayerBtn.addEventListener("click", () => {
    if (!deps.io?.listFiles) return;
    void (async () => {
      const entries = await deps.io!.listFiles!("");
      const files = entries.filter((f) => !f.dir && isSurfaceOverlayFile(f.path)).map((f) => f.path);
      if (!files.length) return;
      const choice = typeof window !== "undefined" && typeof window.prompt === "function"
        ? window.prompt(`Choose a surface overlay file in /data:\n${files.slice(0, 15).join("\n")}`, files[0])
        : files[0];
      if (!choice || !choice.trim()) return;
      await addMeshLayerOverlay({ path: choice.trim(), colormap: "hot", opacity: 0.85 });
    })().catch(() => {});
  });

  layerCmapSelect.addEventListener("change", () => {
    const idx = activeMeshIndex();
    if (idx < 0) return;
    const mesh = nv.meshes[idx] as unknown as MeshLike;
    const lastIdx = (mesh.layers?.length ?? 0) - 1;
    if (lastIdx < 0) return;
    void nv.setMeshLayerProperty?.(mesh.id, lastIdx, "colormap", layerCmapSelect.value as unknown as number);
    nv.updateGLVolume();
    deps.emitStateChange();
  });

  layerOpInput.addEventListener("input", () => {
    const idx = activeMeshIndex();
    if (idx < 0) return;
    const mesh = nv.meshes[idx] as unknown as MeshLike;
    const lastIdx = (mesh.layers?.length ?? 0) - 1;
    if (lastIdx < 0) return;
    void nv.setMeshLayerProperty?.(mesh.id, lastIdx, "opacity", Math.max(0, Math.min(1, Number(layerOpInput.value))));
    nv.updateGLVolume();
    deps.emitStateChange();
  });

  meshSelect.addEventListener("change", () => setActiveMesh(Number(meshSelect.value)));
  opacityInput.addEventListener("input", () => setMeshOpacity(Number(opacityInput.value)));
  shaderSelect.addEventListener("change", () => setMeshShader(shaderSelect.value as MeshShaderName));
  radiusInput.addEventListener("input", () => setFiberRadius(Number(radiusInput.value)));
  colorSelect.addEventListener("change", () => setFiberColor(colorSelect.value as FiberColorMode));

  return {
    element: bar,
    syncMeshControls,
    setActiveMesh,
    setMeshOpacity,
    setMeshShader,
    setFiberRadius,
    setFiberColor,
    applyMeshBookmarkSettings,
    addMeshOverlay,
    addMeshLayerOverlay,
  };
}
