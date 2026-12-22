import { SLICE_TYPE, type Niivue } from "@niivue/niivue";
import {
  spatialUnitToMm,
  type IntensityScaling,
  type NiiVueVolumeLike,
} from "./analysis.ts";
import type { AtlasLookupResult, LoadedLabelAtlas, MeshShaderName } from "./atlas.ts";
import { isNiftiHeaderFilename } from "./layer-source.ts";
import type { NiivueState } from "./view-types.ts";

export interface NiivueDomRefs {
  root: HTMLDivElement;
  stage: HTMLDivElement;
  canvas: HTMLCanvasElement;
  bannerEl: HTMLDivElement;
  analysisPanel: HTMLDivElement;
  roiStatsEl: HTMLDivElement;
  footer: HTMLDivElement;
  sliceSelect?: HTMLSelectElement;
  layerSelect?: HTMLSelectElement;
  visBtn?: HTMLButtonElement;
  cmapSelect?: HTMLSelectElement;
  opacityInput?: HTMLInputElement;
  minInput?: HTMLInputElement;
  maxInput?: HTMLInputElement;
  autoWinBtn?: HTMLButtonElement;
  histBtn?: HTMLButtonElement;
  quickOpSelect?: HTMLSelectElement;
  frameWrap?: HTMLLabelElement;
  frameInput?: HTMLInputElement;
  frameLabel?: HTMLSpanElement;
  cineBtn?: HTMLButtonElement;
  cineFpsSelect?: HTMLSelectElement;
  drawSelect?: HTMLSelectElement;
  undoBtn?: HTMLButtonElement;
  saveRoiBtn?: HTMLButtonElement;
  roiStatsBtn?: HTMLButtonElement;
  plot4dBtn?: HTMLButtonElement;
  clustersBtn?: HTMLButtonElement;
  linkBtn?: HTMLButtonElement;
  atlasBtn?: HTMLButtonElement;
  saveSceneBtn?: HTMLButtonElement;
  loadSceneBtn?: HTMLButtonElement;
  overlayBtn?: HTMLButtonElement;
  overlayMenu?: HTMLDivElement;
  shotBtn?: HTMLButtonElement;
}

export interface NiivueViewState {
  disposed: boolean;
  ready: boolean;
  errorText: string | undefined;
  selectedLayer: number;
  selectedMesh: number;
  currentColormap: string;
  currentSliceType: number;
  currentCrosshair: string;
  currentCrosshairMM: [number, number, number] | undefined;
  currentCrosshairVox: [number, number, number] | undefined;
  drawingEnabled: boolean;
  currentPenValue: number;
  hasDrawing: boolean;
  drawingRevision: number;
  lastSavedRoi: { maskPath: string; backgroundPath: string } | undefined;
  currentFrame4D: number;
  totalFrames4D: number;
  loadedAtlas: LoadedLabelAtlas | undefined;
  lastAtlasHit: AtlasLookupResult | undefined;
  lastAtlasMismatch: string | undefined;
  showRoiStats: boolean;
  showPlot4D: boolean;
  showClusters: boolean;
  readonly volumeWorkspacePaths: Map<string, string>;
  readonly meshWorkspacePaths: Map<string, string>;
  readonly meshLayerWorkspacePaths: WeakMap<object, string>;
  readonly meshShaderNames: Map<string, MeshShaderName>;
  readonly stateListeners: Set<(state: NiivueState) => void>;
  readonly savedOpacity: Map<string, number>;
  readonly volumeScaling: Map<string, IntensityScaling>;
  readonly volumeScalingUnverified: Set<string>;
  readonly volumeXformCode: Map<string, number>;
  readonly volumeRawHeader: Map<string, Uint8Array>;
}

export function createNiivueViewState(initialColormap = "gray"): NiivueViewState {
  return {
    disposed: false,
    ready: false,
    errorText: undefined,
    selectedLayer: 0,
    selectedMesh: 0,
    currentColormap: initialColormap,
    currentSliceType: SLICE_TYPE.MULTIPLANAR,
    currentCrosshair: "",
    currentCrosshairMM: undefined,
    currentCrosshairVox: undefined,
    drawingEnabled: false,
    currentPenValue: 1,
    hasDrawing: false,
    drawingRevision: 0,
    lastSavedRoi: undefined,
    currentFrame4D: 0,
    totalFrames4D: 1,
    loadedAtlas: undefined,
    lastAtlasHit: undefined,
    lastAtlasMismatch: undefined,
    showRoiStats: false,
    showPlot4D: false,
    showClusters: false,
    volumeWorkspacePaths: new Map<string, string>(),
    meshWorkspacePaths: new Map<string, string>(),
    meshLayerWorkspacePaths: new WeakMap<object, string>(),
    meshShaderNames: new Map<string, MeshShaderName>(),
    stateListeners: new Set<(state: NiivueState) => void>(),
    savedOpacity: new Map<string, number>(),
    volumeScaling: new Map<string, IntensityScaling>(),
    volumeScalingUnverified: new Set<string>(),
    volumeXformCode: new Map<string, number>(),
    volumeRawHeader: new Map<string, Uint8Array>(),
  };
}

export function isCoord3(val: unknown): val is ArrayLike<number> {
  return (
    val !== null &&
    typeof val === "object" &&
    typeof (val as ArrayLike<number>).length === "number" &&
    (val as ArrayLike<number>).length >= 3 &&
    Number.isFinite((val as ArrayLike<number>)[0]) &&
    Number.isFinite((val as ArrayLike<number>)[1]) &&
    Number.isFinite((val as ArrayLike<number>)[2])
  );
}

export function useQFormNotSForm(nv: Pick<Niivue, "opts">): boolean {
  return Boolean((nv.opts as { useQFormNotSForm?: boolean } | undefined)?.useQFormNotSForm);
}

export function activeVolumeIndex(nv: Pick<Niivue, "volumes">, selectedLayer: number): number {
  if (!nv.volumes.length) return -1;
  return Math.max(0, Math.min(selectedLayer, nv.volumes.length - 1));
}

export function bgSpatialScaleMm(nv: Pick<Niivue, "volumes">): number {
  const bg = nv.volumes[0] as unknown as NiiVueVolumeLike | undefined;
  return bg ? spatialUnitToMm(bg.hdr?.xyzt_units) : 1;
}

export function backgroundFrame4D(nv: Pick<Niivue, "volumes"> & Partial<Pick<Niivue, "getFrame4D">>): number {
  const bg = nv.volumes[0];
  if (!bg) return 0;
  const frames = Math.max(1, (bg as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
  return Math.max(0, Math.min(nv.getFrame4D?.(bg.id) || 0, frames - 1));
}

export function computeHasDrawing(nv: Pick<Niivue, "drawBitmap">): boolean {
  const bm = nv.drawBitmap;
  if (!bm) return false;
  for (let i = 0; i < bm.length; i++) {
    if (bm[i] !== 0) return true;
  }
  return false;
}

export function showBanner(
  dom: Pick<NiivueDomRefs, "bannerEl">,
  state: Pick<NiivueViewState, "disposed">,
  msg: string,
  isError = false,
  autoHideMs = 0,
): void {
  const bannerEl = dom.bannerEl;
  if (!bannerEl) return;
  bannerEl.textContent = msg;
  bannerEl.className = isError ? "nv-banner nv-banner-error" : "nv-banner";
  bannerEl.hidden = false;
  if (autoHideMs > 0) {
    const timer = setTimeout(() => {
      if (!state.disposed && bannerEl && bannerEl.textContent === msg) bannerEl.hidden = true;
    }, autoHideMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  }
}

export function recordVolumeMetadata(
  state: Pick<NiivueViewState, "volumeRawHeader" | "volumeXformCode" | "volumeScaling" | "volumeScalingUnverified">,
  vol: { id: string; name?: string; hdr?: { scl_slope?: number; scl_inter?: number } } | undefined,
  meta: { scaling?: IntensityScaling; effectiveXformCode?: number; rawHeader348?: Uint8Array },
): void {
  if (!vol) return;
  if (meta.rawHeader348 && meta.rawHeader348.byteLength >= 348) {
    state.volumeRawHeader.set(vol.id, meta.rawHeader348);
  } else {
    state.volumeRawHeader.delete(vol.id);
  }
  if (typeof meta.effectiveXformCode === "number") {
    state.volumeXformCode.set(vol.id, meta.effectiveXformCode);
  } else {
    state.volumeXformCode.delete(vol.id);
  }
  if (meta.scaling) {
    state.volumeScaling.set(vol.id, meta.scaling);
    state.volumeScalingUnverified.delete(vol.id);
    return;
  }
  const hdr = vol.hdr;
  if (
    isNiftiHeaderFilename(vol.name ?? "") &&
    hdr &&
    hdr.scl_slope === 1 &&
    typeof hdr.scl_inter === "number" &&
    Number.isFinite(hdr.scl_inter) &&
    hdr.scl_inter !== 0
  ) {
    state.volumeScalingUnverified.add(vol.id);
  }
}
