/**
 * Registration QC bar (`nv-regqc-bar`), 3D clip-plane controls, and Zero-VM Brain Mask
 * fast path for NiiVue:
 * - Overlay comparison modes when >= 2 volumes are loaded:
 *     - Blend (default, restores original overlay voxels & opacity)
 *     - Wipe (non-destructive horizontal curtain split slider along X)
 *     - Checkerboard (non-destructive 3D tile grid: 4x4, 8x8, or 16x16)
 *     - Blink (periodic opacity toggle on the active overlay)
 * - 3D Clip-Plane toggle + depth/azimuth/elevation sliders (persisted in `.niivue.json`)
 * - Zero-VM Brain Mask button (Otsu + 3D LCC + interior hole fill -> overlays mask)
 */
import type { Niivue } from "@niivue/niivue";
import type { NiiVueVolumeLike } from "./analysis.ts";
import { saveBrainMaskArtifact, type BrainMaskSaveResult } from "./brain-mask.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { showBanner, type NiivueDomRefs, type NiivueViewState } from "./view-context.ts";
import type { ClipPlaneTuple, NiivueLayerSpec, RegQcMode } from "./view-types.ts";

export type { ClipPlaneTuple, RegQcMode };

export const DISABLED_CLIP_PLANE: ClipPlaneTuple = [2, 0, 0];

/** Validates an active 3D clip plane tuple `[depth, azimuth, elevation]`. */
export function normalizeClipPlane(raw: unknown): ClipPlaneTuple | undefined {
  if (!Array.isArray(raw) || raw.length !== 3) return undefined;
  const [depth, azimuth, elevation] = raw;
  if (
    typeof depth !== "number" || !Number.isFinite(depth) || depth < -1.5 || depth > 1.5 ||
    typeof azimuth !== "number" || !Number.isFinite(azimuth) || azimuth < -360 || azimuth > 360 ||
    typeof elevation !== "number" || !Number.isFinite(elevation) || elevation < -90 || elevation > 90
  ) {
    return undefined;
  }
  return [depth, azimuth, elevation];
}

/**
 * Non-destructively writes a horizontal wipe (curtain) mask of `src` into `dst`:
 * voxels with `x < round(nx * fraction)` are zeroed; voxels with `x >= splitX` copy `src`.
 */
export function applyWipeMaskToBuffer(
  src: ArrayLike<number>,
  dst: { [index: number]: number; length: number },
  nx: number,
  ny: number,
  nz: number,
  fraction: number,
): void {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0.5));
  const splitX = Math.round(nx * clamped);
  const nVox3D = nx * ny * nz;
  const frames = Math.max(1, Math.floor(Math.min(src.length, dst.length) / nVox3D));
  const strideZ = nx * ny;
  for (let f = 0; f < frames; f++) {
    const fOff = f * nVox3D;
    for (let z = 0; z < nz; z++) {
      const zOff = fOff + z * strideZ;
      for (let y = 0; y < ny; y++) {
        const rowOff = zOff + y * nx;
        for (let x = 0; x < nx; x++) {
          dst[rowOff + x] = x < splitX ? 0 : src[rowOff + x];
        }
      }
    }
  }
}

/**
 * Non-destructively writes a 3D checkerboard mask of `src` into `dst` with `tiles` cells per axis:
 * even parity tiles copy `src`; odd parity tiles are zeroed to reveal the underlying reference volume.
 */
export function applyCheckerboardMaskToBuffer(
  src: ArrayLike<number>,
  dst: { [index: number]: number; length: number },
  nx: number,
  ny: number,
  nz: number,
  tiles: number,
): void {
  const k = Math.max(2, Math.min(32, Math.trunc(tiles)));
  const cellX = Math.max(1, nx / k);
  const cellY = Math.max(1, ny / k);
  const cellZ = Math.max(1, nz / k);
  const nVox3D = nx * ny * nz;
  const frames = Math.max(1, Math.floor(Math.min(src.length, dst.length) / nVox3D));
  const strideZ = nx * ny;
  for (let f = 0; f < frames; f++) {
    const fOff = f * nVox3D;
    for (let z = 0; z < nz; z++) {
      const zOff = fOff + z * strideZ;
      const cz = Math.floor(z / cellZ);
      for (let y = 0; y < ny; y++) {
        const rowOff = zOff + y * nx;
        const cy = Math.floor(y / cellY);
        for (let x = 0; x < nx; x++) {
          const cx = Math.floor(x / cellX);
          dst[rowOff + x] = ((cx + cy + cz) & 1) === 0 ? src[rowOff + x] : 0;
        }
      }
    }
  }
}

interface OverlayBackup {
  volumeId: string;
  volRef: NiiVueVolumeLike & { id: string; opacity?: number };
  origImg: Float32Array | Float64Array | Int16Array | Uint8Array | Uint16Array | Int32Array | Uint32Array | Int8Array;
  origOpacity: number;
}

export interface RegQcSectionDeps {
  nv: Pick<Niivue, "volumes" | "setOpacity" | "updateGLVolume" | "setClipPlane">;
  io: NiivueHostIO;
  dom: Pick<NiivueDomRefs, "bannerEl">;
  state: NiivueViewState;
  addOverlay: (layer: NiivueLayerSpec, opts?: { preserveSelectedLayer?: boolean }) => Promise<void>;
  emitStateChange: () => void;
}

export function createRegQcSection(deps: RegQcSectionDeps) {
  const { nv, io, dom, state } = deps;

  let mode: RegQcMode = "blend";
  let wipeFraction = 0.5;
  let checkerTiles = 8;
  let blinkTimer: number | undefined;
  let blinkVisible = true;
  let backup: OverlayBackup | undefined;
  let clipPlane: ClipPlaneTuple | undefined;

  const bar = document.createElement("div");
  bar.className = "nv-toolbar nv-regqc-bar";
  bar.dataset.testid = "nv-regqc-bar";
  bar.hidden = true;

  const compareWrap = document.createElement("span");
  compareWrap.className = "nv-regqc-group";
  compareWrap.dataset.testid = "nv-regqc-compare";
  compareWrap.hidden = true;

  const modeLabel = document.createElement("span");
  modeLabel.className = "nv-mesh-label";
  modeLabel.textContent = "Reg QC";

  const modeSelect = document.createElement("select");
  modeSelect.className = "nv-select";
  modeSelect.setAttribute("aria-label", "Registration QC comparison mode");
  modeSelect.title = "Non-destructive overlay comparison mode (requires >= 2 volumes)";
  modeSelect.dataset.testid = "nv-regqc-mode";
  for (const [val, text] of [
    ["blend", "Blend"],
    ["wipe", "Wipe Curtain"],
    ["checkerboard", "Checkerboard"],
    ["blink", "Blink"],
  ] as const) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = text;
    modeSelect.append(opt);
  }

  const wipeWrap = document.createElement("label");
  wipeWrap.className = "nv-opacity";
  wipeWrap.dataset.testid = "nv-regqc-wipe-wrap";
  wipeWrap.hidden = true;
  wipeWrap.textContent = "Split";
  const wipeSlider = document.createElement("input");
  wipeSlider.type = "range";
  wipeSlider.min = "0";
  wipeSlider.max = "1";
  wipeSlider.step = "0.02";
  wipeSlider.value = "0.5";
  wipeSlider.dataset.testid = "nv-regqc-wipe";
  wipeWrap.append(wipeSlider);

  const checkerSelect = document.createElement("select");
  checkerSelect.className = "nv-select";
  checkerSelect.setAttribute("aria-label", "Checkerboard grid density");
  checkerSelect.dataset.testid = "nv-regqc-tiles";
  checkerSelect.hidden = true;
  for (const tiles of [4, 8, 16] as const) {
    const opt = document.createElement("option");
    opt.value = String(tiles);
    opt.textContent = `${tiles}×${tiles}`;
    if (tiles === 8) opt.selected = true;
    checkerSelect.append(opt);
  }

  compareWrap.append(modeLabel, modeSelect, wipeWrap, checkerSelect);

  const clipWrap = document.createElement("span");
  clipWrap.className = "nv-regqc-group";
  clipWrap.dataset.testid = "nv-clip-group";

  const clipBtn = document.createElement("button");
  clipBtn.type = "button";
  clipBtn.className = "nv-btn";
  clipBtn.textContent = "3D Clip";
  clipBtn.title = "Toggle interactive 3D clip plane (persisted in scene bookmarks)";
  clipBtn.setAttribute("aria-pressed", "false");
  clipBtn.dataset.testid = "nv-clip-toggle";

  const clipControls = document.createElement("span");
  clipControls.className = "nv-regqc-group";
  clipControls.dataset.testid = "nv-clip-controls";
  clipControls.hidden = true;

  const makeSlider = (
    labelText: string,
    min: string,
    max: string,
    step: string,
    initial: string,
    testId: string,
  ) => {
    const wrap = document.createElement("label");
    wrap.className = "nv-opacity";
    wrap.textContent = labelText;
    const inp = document.createElement("input");
    inp.type = "range";
    inp.min = min;
    inp.max = max;
    inp.step = step;
    inp.value = initial;
    inp.dataset.testid = testId;
    wrap.append(inp);
    return { wrap, inp };
  };

  const depthCtl = makeSlider("Depth", "-1", "1", "0.05", "0", "nv-clip-depth");
  const aziCtl = makeSlider("Azi", "0", "360", "5", "270", "nv-clip-azimuth");
  const elevCtl = makeSlider("Elev", "-90", "90", "5", "0", "nv-clip-elevation");
  clipControls.append(depthCtl.wrap, aziCtl.wrap, elevCtl.wrap);
  clipWrap.append(clipBtn, clipControls);

  const maskBtn = document.createElement("button");
  maskBtn.type = "button";
  maskBtn.className = "nv-btn";
  maskBtn.textContent = "Brain Mask (Zero-VM)";
  maskBtn.title = "Compute deterministic 3D brain mask in the browser (Otsu + largest component + hole fill) without starting a VM";
  maskBtn.dataset.testid = "nv-brain-mask";

  bar.append(compareWrap, clipWrap, maskBtn);

  function stopBlinkTimer(): void {
    if (blinkTimer !== undefined) {
      window.clearInterval(blinkTimer);
      blinkTimer = undefined;
    }
    blinkVisible = true;
  }

  function restoreOverlayBackup(refreshGl = true): void {
    stopBlinkTimer();
    if (!backup) return;
    const target = backup;
    backup = undefined;
    try {
      const img = target.volRef.img as { set?: (arr: ArrayLike<number>) => void } | undefined;
      if (img?.set && target.origImg.length === target.volRef.img?.length) {
        img.set(target.origImg);
      }
      const liveIdx = nv.volumes.findIndex((v) => v.id === target.volumeId);
      if (liveIdx >= 0) {
        nv.setOpacity(liveIdx, target.origOpacity);
      }
      if (refreshGl && !state.disposed && state.ready) {
        nv.updateGLVolume();
      }
    } catch {
      // Best-effort non-destructive restore
    }
  }

  function targetOverlayIndex(): number {
    if (nv.volumes.length < 2) return -1;
    if (state.selectedLayer >= 1 && state.selectedLayer < nv.volumes.length) {
      return state.selectedLayer;
    }
    return 1;
  }

  function ensureOverlayBackup(overlayIdx: number): OverlayBackup | undefined {
    const rawVol = nv.volumes[overlayIdx] as unknown as (NiiVueVolumeLike & { id: string; opacity?: number }) | undefined;
    if (!rawVol || !rawVol.img) return undefined;
    if (backup && backup.volumeId === rawVol.id && backup.volRef === rawVol) {
      return backup;
    }
    restoreOverlayBackup(false);
    const sliceFn = (rawVol.img as { slice?: () => OverlayBackup["origImg"] }).slice;
    if (typeof sliceFn !== "function") return undefined;
    const origImg = sliceFn.call(rawVol.img);
    backup = {
      volumeId: rawVol.id,
      volRef: rawVol,
      origImg,
      origOpacity: typeof rawVol.opacity === "number" && Number.isFinite(rawVol.opacity) ? rawVol.opacity : 0.65,
    };
    return backup;
  }

  function applyComparison(): void {
    if (state.disposed || !state.ready) return;
    const idx = targetOverlayIndex();
    if (idx < 1 || mode === "blend") {
      restoreOverlayBackup(true);
      syncUi();
      return;
    }

    const bk = ensureOverlayBackup(idx);
    if (!bk || !bk.volRef.img || !bk.volRef.hdr?.dims) {
      mode = "blend";
      syncUi();
      return;
    }

    stopBlinkTimer();

    if (mode === "blink") {
      // Restore full unmasked pixels first, then alternate opacity
      const img = bk.volRef.img as { set?: (arr: ArrayLike<number>) => void };
      if (img.set) img.set(bk.origImg);
      nv.setOpacity(idx, bk.origOpacity);
      nv.updateGLVolume();
      blinkVisible = true;
      blinkTimer = window.setInterval(() => {
        if (state.disposed || !state.ready || mode !== "blink") {
          stopBlinkTimer();
          return;
        }
        const liveIdx = nv.volumes.findIndex((v) => v.id === bk.volumeId);
        if (liveIdx < 1) {
          restoreOverlayBackup(true);
          mode = "blend";
          syncUi();
          return;
        }
        blinkVisible = !blinkVisible;
        nv.setOpacity(liveIdx, blinkVisible ? bk.origOpacity : 0);
      }, 650);
      syncUi();
      return;
    }

    const nx = Math.floor(bk.volRef.hdr.dims[1] ?? 0);
    const ny = Math.floor(bk.volRef.hdr.dims[2] ?? 0);
    const nz = Math.floor(bk.volRef.hdr.dims[3] ?? 0);
    if (nx <= 0 || ny <= 0 || nz <= 0) {
      restoreOverlayBackup(true);
      mode = "blend";
      syncUi();
      return;
    }

    const dst = bk.volRef.img as unknown as { [index: number]: number; length: number };
    if (mode === "wipe") {
      applyWipeMaskToBuffer(bk.origImg, dst, nx, ny, nz, wipeFraction);
    } else if (mode === "checkerboard") {
      applyCheckerboardMaskToBuffer(bk.origImg, dst, nx, ny, nz, checkerTiles);
    }
    nv.setOpacity(idx, Math.max(bk.origOpacity, 0.85));
    nv.updateGLVolume();
    syncUi();
  }

  function setComparisonMode(nextMode: RegQcMode, opts?: { wipeFraction?: number; checkerTiles?: number }): void {
    if (opts?.wipeFraction !== undefined && Number.isFinite(opts.wipeFraction)) {
      wipeFraction = Math.max(0, Math.min(1, opts.wipeFraction));
    }
    if (opts?.checkerTiles !== undefined && Number.isFinite(opts.checkerTiles)) {
      checkerTiles = Math.max(2, Math.min(32, Math.trunc(opts.checkerTiles)));
    }
    mode = nv.volumes.length >= 2 ? nextMode : "blend";
    applyComparison();
    deps.emitStateChange();
  }

  function setClipPlaneState(next: ClipPlaneTuple | undefined): void {
    const valid = next ? normalizeClipPlane(next) : undefined;
    clipPlane = valid;
    if (!state.disposed && state.ready) {
      try {
        nv.setClipPlane(valid ? [...valid] : [...DISABLED_CLIP_PLANE]);
      } catch {
        // Ignore if 3D context is not active yet
      }
    }
    syncUi();
    deps.emitStateChange();
  }

  function syncUi(): void {
    const hasVolumes = nv.volumes.length > 0;
    const hasOverlay = nv.volumes.length >= 2;
    if (!hasOverlay && mode !== "blend") {
      restoreOverlayBackup(false);
      mode = "blend";
    }
    bar.hidden = !hasVolumes;
    compareWrap.hidden = !hasOverlay;
    modeSelect.value = mode;
    wipeWrap.hidden = !hasOverlay || mode !== "wipe";
    wipeSlider.value = String(wipeFraction);
    checkerSelect.hidden = !hasOverlay || mode !== "checkerboard";
    checkerSelect.value = String(checkerTiles);

    const clipOn = Boolean(clipPlane);
    clipBtn.classList.toggle("nv-btn-active", clipOn);
    clipBtn.setAttribute("aria-pressed", String(clipOn));
    clipControls.hidden = !clipOn;
    if (clipPlane) {
      depthCtl.inp.value = String(clipPlane[0]);
      aziCtl.inp.value = String(clipPlane[1]);
      elevCtl.inp.value = String(clipPlane[2]);
    }
    maskBtn.disabled = !hasVolumes || !io.writeFile;
  }

  async function runBrainMask(opts?: { addAsOverlay?: boolean }): Promise<BrainMaskSaveResult> {
    if (state.disposed || !state.ready) throw new Error("Viewer is not ready.");
    if (!nv.volumes.length) throw new Error("Load a 3D neuroimaging volume first.");
    // Ensure non-destructive restore before reading volume voxels
    const prevMode = mode;
    if (prevMode !== "blend") {
      restoreOverlayBackup(false);
    }
    const vol = nv.volumes[0] as unknown as NiiVueVolumeLike & {
      id: string;
      name?: string;
      hdr?: NiiVueVolumeLike["hdr"] & { qform_code?: number; sform_code?: number };
    };
    const saved = await saveBrainMaskArtifact({
      io,
      vol,
      rawSourceHeader: state.volumeRawHeader.get(vol.id),
      srcWsPath: state.volumeWorkspacePaths.get(vol.id),
      scalingOverride: state.volumeScaling.get(vol.id),
      frame: state.currentFrame4D,
    });
    let addedAsOverlay = false;
    if (opts?.addAsOverlay !== false && !state.disposed && state.ready) {
      await deps.addOverlay({
        path: saved.maskPath,
        colormap: "green",
        opacity: 0.45,
      });
      addedAsOverlay = true;
    } else if (prevMode !== "blend") {
      applyComparison();
    }
    showBanner(
      dom,
      state,
      `Brain mask saved to /data/${saved.maskPath} (${saved.brainVoxels.toLocaleString()} vox · ${saved.brainVolumeMl.toFixed(1)} mL · ${saved.holesFilled} hole vox filled · zero-VM).`,
      false,
      4500,
    );
    deps.emitStateChange();
    return { ...saved, addedAsOverlay };
  }

  modeSelect.addEventListener("change", () => {
    setComparisonMode(modeSelect.value as RegQcMode);
  });
  wipeSlider.addEventListener("input", () => {
    wipeFraction = Number(wipeSlider.value);
    if (mode === "wipe") {
      applyComparison();
      deps.emitStateChange();
    }
  });
  checkerSelect.addEventListener("change", () => {
    checkerTiles = Number(checkerSelect.value);
    if (mode === "checkerboard") {
      applyComparison();
      deps.emitStateChange();
    }
  });
  clipBtn.addEventListener("click", () => {
    if (clipPlane) {
      setClipPlaneState(undefined);
    } else {
      setClipPlaneState([
        Number(depthCtl.inp.value) || 0,
        Number(aziCtl.inp.value) || 270,
        Number(elevCtl.inp.value) || 0,
      ]);
    }
  });
  const onClipSliderInput = () => {
    if (!clipPlane) return;
    setClipPlaneState([
      Number(depthCtl.inp.value),
      Number(aziCtl.inp.value),
      Number(elevCtl.inp.value),
    ]);
  };
  depthCtl.inp.addEventListener("input", onClipSliderInput);
  aziCtl.inp.addEventListener("input", onClipSliderInput);
  elevCtl.inp.addEventListener("input", onClipSliderInput);

  maskBtn.addEventListener("click", () => {
    maskBtn.disabled = true;
    void runBrainMask({ addAsOverlay: true })
      .catch((err) => {
        showBanner(dom, state, `Brain mask failed: ${err instanceof Error ? err.message : String(err)}`, true, 5000);
      })
      .finally(() => {
        syncUi();
      });
  });

  return {
    element: bar,
    getMode: () => mode,
    getWipeFraction: () => wipeFraction,
    getCheckerTiles: () => checkerTiles,
    getClipPlane: (): ClipPlaneTuple | undefined => (clipPlane ? [...clipPlane] as ClipPlaneTuple : undefined),
    setComparisonMode,
    setClipPlane: setClipPlaneState,
    runBrainMask,
    restoreOverlayBackup,
    syncControls: syncUi,
    resetForSceneChange: () => {
      restoreOverlayBackup(false);
      mode = "blend";
      syncUi();
    },
    dispose: () => {
      restoreOverlayBackup(false);
      mode = "blend";
    },
  };
}
