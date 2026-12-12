/**
 * Registration QC bar (`nv-regqc-bar`), 3D clip-plane controls, and Zero-VM Brain Mask
 * fast path for NiiVue:
 * - Per-overlay render-only comparison modes when >= 2 volumes are loaded:
 *     - Blend (default)
 *     - Wipe (render-only WebGL2 horizontal curtain split along X on the selected overlay —
 *       NEVER mutates `vol.img` and preserves other overlays such as reference atlases)
 *     - Checkerboard (render-only WebGL2 3D tile grid: 4x4, 8x8, or 16x16 on the selected overlay)
 *     - Blink (periodic opacity toggle on the selected overlay)
 * - 3D Clip-Plane toggle + depth/azimuth/elevation sliders, synchronized bidirectionally with
 *   NiiVue's native 3D drag/hotkeys (`scene.clipPlaneDepthAziElevs` / `onClipPlaneChange`,
 *   canonicalizing arbitrary spherical elevation/azimuth drags) and persisted in `.niivue.json`.
 * - Zero-VM Brain Mask button (Otsu + 3D LCC + interior hole fill -> saves & overlays mask
 *   only if the originating background volume is still active through decode completion).
 */
import type { Niivue } from "@niivue/niivue";
import { scalingParams, spatialUnitToMm, type NiiVueVolumeLike } from "./analysis.ts";
import { invert4x4Affine, type LoadedLabelAtlas, type Mat4 } from "./atlas.ts";
import { saveBrainMaskArtifact, type BrainMaskSaveResult } from "./brain-mask.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { computeRegistrationQcMetrics, type RegistrationQcMetrics } from "./regqc-metrics.ts";
import { showBanner, type NiivueDomRefs, type NiivueViewState } from "./view-context.ts";
import type { ClipPlaneTuple, NiivueLayerSpec, RegQcMode } from "./view-types.ts";
import {
  computeMultiLabelVolumetry,
  formatVolumetryTsv,
  type AtlasVolumetryResult,
} from "./volumetry.ts";

export type { ClipPlaneTuple, RegQcMode };

export const DISABLED_CLIP_PLANE: ClipPlaneTuple = [2, 0, 0];

/**
 * Validates and canonicalizes an active 3D clip plane tuple `[depth, azimuth, elevation]`:
 * - Rejects disabled/out-of-range depths (`depth < -1.5 || depth > 1.5`, e.g. NiiVue's `[2, 0, 0]`).
 * - Folds arbitrary finite elevations (which NiiVue's native drag can push past ±90°) back into
 *   `[-90, 90]` with the equivalent 180° azimuth reflection, and wraps azimuth into `[0, 360)`.
 */
export function normalizeClipPlane(raw: unknown): ClipPlaneTuple | undefined {
  if (!Array.isArray(raw) || raw.length !== 3) return undefined;
  const [depth, rawAzi, rawElev] = raw;
  if (
    typeof depth !== "number" || !Number.isFinite(depth) || depth < -1.5 || depth > 1.5 ||
    typeof rawAzi !== "number" || !Number.isFinite(rawAzi) ||
    typeof rawElev !== "number" || !Number.isFinite(rawElev)
  ) {
    return undefined;
  }
  // Fold arbitrary finite elevation into [-90, 90] preserving exact 3D unit normal direction.
  let elev = ((rawElev % 360) + 360) % 360; // [0, 360)
  let azi = rawAzi;
  if (elev > 90 && elev <= 270) {
    elev = 180 - elev; // [-90, 90)
    azi += 180;
  } else if (elev > 270) {
    elev -= 360; // (-90, 0)
  }
  azi = ((azi % 360) + 360) % 360;
  // Normalize -0 to 0 for clean JSON serialization
  const cleanDepth = Object.is(depth, -0) ? 0 : depth;
  const cleanAzi = Object.is(azi, -0) ? 0 : azi;
  const cleanElev = Object.is(elev, -0) ? 0 : elev;
  return [cleanDepth, cleanAzi, cleanElev];
}

export interface ScissorRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Pure geometry helper computing the RGBA texture rectangles to mask on slice `z`
 * for render-only Wipe or 3D Checkerboard Registration QC.
 * Works purely in rendered RGBA8 texture space, so underlying voxel arrays (`vol.img`),
 * `scl_inter`, signed display ranges, and concurrent cluster/ROI analyses are never touched.
 */
export function computeRegQcHiddenRects(
  mode: "wipe" | "checkerboard",
  nx: number,
  ny: number,
  nz: number,
  z: number,
  opts: { wipeFraction?: number; checkerTiles?: number } = {},
): ScissorRect[] {
  if (nx <= 0 || ny <= 0 || nz <= 0 || z < 0 || z >= nz) return [];
  if (mode === "wipe") {
    const frac = Math.max(0, Math.min(1, Number.isFinite(opts.wipeFraction) ? opts.wipeFraction! : 0.5));
    const splitX = Math.round(nx * frac);
    return splitX > 0 ? [{ x: 0, y: 0, w: splitX, h: ny }] : [];
  }
  const k = Math.max(2, Math.min(32, Math.trunc(opts.checkerTiles ?? 8)));
  const cellZ = Math.max(1, nz / k);
  const cz = Math.floor(z / cellZ);
  const rects: ScissorRect[] = [];
  for (let cy = 0; cy < k; cy++) {
    const y0 = Math.floor((cy * ny) / k);
    const y1 = Math.floor(((cy + 1) * ny) / k);
    const h = y1 - y0;
    if (h <= 0) continue;
    for (let cx = 0; cx < k; cx++) {
      if (((cx + cy + cz) & 1) === 0) continue;
      const x0 = Math.floor((cx * nx) / k);
      const x1 = Math.floor(((cx + 1) * nx) / k);
      const w = x1 - x0;
      if (w > 0) rects.push({ x: x0, y: y0, w, h });
    }
  }
  return rects;
}

/**
 * Snapshots NiiVue's current `overlayTexture` (`RGBA8` 3D texture, containing layers `1..layer-1`)
 * into a temporary 3D texture so masking `layer >= 2` can restore underlying overlays verbatim
 * inside the hidden scissor rects.
 */
function snapshotOverlayTexture3D(
  gl: WebGL2RenderingContext,
  srcTex: WebGLTexture,
  nx: number,
  ny: number,
  nz: number,
): WebGLTexture | null {
  if (
    typeof gl.texImage3D !== "function" ||
    typeof gl.copyTexSubImage3D !== "function" ||
    typeof gl.framebufferTextureLayer !== "function"
  ) {
    return null;
  }
  const copyTex = gl.createTexture();
  const readFb = gl.createFramebuffer();
  if (!copyTex || !readFb) {
    if (copyTex) gl.deleteTexture(copyTex);
    if (readFb) gl.deleteFramebuffer(readFb);
    return null;
  }
  const prevReadFb = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const prevTex3D = gl.getParameter(gl.TEXTURE_BINDING_3D) as WebGLTexture | null;
  try {
    gl.bindTexture(gl.TEXTURE_3D, copyTex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, nx, ny, nz, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFb);
    for (let z = 0; z < nz; z++) {
      gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, srcTex, 0, z);
      gl.copyTexSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z, 0, 0, nx, ny);
    }
    return copyTex;
  } catch {
    gl.deleteTexture(copyTex);
    return null;
  } finally {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevReadFb);
    gl.bindTexture(gl.TEXTURE_3D, prevTex3D);
    gl.deleteFramebuffer(readFb);
  }
}

/**
 * Applies a per-overlay render-only mask directly onto NiiVue's WebGL2 `overlayTexture`:
 * - When `savedUnderlayTex` is null (`layer === 1`), clears hidden scissor rects to `(0,0,0,0)`.
 * - When `savedUnderlayTex` is provided (`layer >= 2`), blits `savedUnderlayTex` back into the
 *   hidden scissor rects so underlying overlays (e.g. a reference atlas) remain 100% visible!
 * Always saves & restores all WebGL state (`FRAMEBUFFER`, `SCISSOR_TEST`, `SCISSOR_BOX`,
 * `VIEWPORT`, `COLOR_CLEAR_VALUE`).
 */
export function applyRenderOnlyOverlayTextureMask(
  nv: unknown,
  mode: "wipe" | "checkerboard",
  opts: { wipeFraction: number; checkerTiles: number },
  savedUnderlayTex: WebGLTexture | null = null,
): boolean {
  const internal = nv as {
    gl?: WebGL2RenderingContext;
    overlayTexture?: WebGLTexture | null;
    back?: { dims?: ArrayLike<number> } | null;
  };
  const gl = internal.gl;
  const tex = internal.overlayTexture;
  const dims = internal.back?.dims;
  if (!gl || typeof gl.framebufferTextureLayer !== "function" || !tex || !dims) {
    return false;
  }
  const nx = Math.floor(dims[1] ?? 0);
  const ny = Math.floor(dims[2] ?? 0);
  const nz = Math.floor(dims[3] ?? 0);
  if (nx <= 0 || ny <= 0 || nz <= 0) return false;

  const drawFb = gl.createFramebuffer();
  if (!drawFb) return false;
  const wantsBlit = savedUnderlayTex !== null;
  if (wantsBlit && typeof gl.blitFramebuffer !== "function") {
    gl.deleteFramebuffer(drawFb);
    return false;
  }
  const readFb = wantsBlit ? gl.createFramebuffer() : null;
  if (wantsBlit && !readFb) {
    gl.deleteFramebuffer(drawFb);
    return false;
  }
  const useBlit = Boolean(wantsBlit && readFb && savedUnderlayTex);

  const prevDrawFb = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING ?? gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const prevReadFb = useBlit
    ? (gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null)
    : null;
  const prevScissorEnabled = gl.isEnabled(gl.SCISSOR_TEST);
  const prevScissorBox = gl.getParameter(gl.SCISSOR_BOX) as Int32Array | null;
  const prevViewport = gl.getParameter(gl.VIEWPORT) as Int32Array | null;
  const prevClear = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array | null;

  try {
    if (useBlit && readFb && savedUnderlayTex) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFb);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFb);
      gl.enable(gl.SCISSOR_TEST);
      for (let z = 0; z < nz; z++) {
        const rects = computeRegQcHiddenRects(mode, nx, ny, nz, z, opts);
        if (rects.length === 0) continue;
        gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, savedUnderlayTex, 0, z);
        gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, z);
        for (const r of rects) {
          gl.scissor(r.x, r.y, r.w, r.h);
          gl.blitFramebuffer(
            r.x, r.y, r.x + r.w, r.y + r.h,
            r.x, r.y, r.x + r.w, r.y + r.h,
            gl.COLOR_BUFFER_BIT,
            gl.NEAREST,
          );
        }
      }
      return true;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, drawFb);
    gl.viewport(0, 0, nx, ny);
    gl.enable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    for (let z = 0; z < nz; z++) {
      const rects = computeRegQcHiddenRects(mode, nx, ny, nz, z, opts);
      if (rects.length === 0) continue;
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, z);
      for (const r of rects) {
        gl.scissor(r.x, r.y, r.w, r.h);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    if (useBlit) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevReadFb);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDrawFb);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevDrawFb);
    }
    if (prevClear && prevClear.length >= 4) {
      gl.clearColor(prevClear[0], prevClear[1], prevClear[2], prevClear[3]);
    }
    if (prevScissorBox && prevScissorBox.length >= 4) {
      gl.scissor(prevScissorBox[0], prevScissorBox[1], prevScissorBox[2], prevScissorBox[3]);
    }
    if (!prevScissorEnabled) {
      gl.disable(gl.SCISSOR_TEST);
    }
    if (prevViewport && prevViewport.length >= 4) {
      gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
    }
    if (readFb) gl.deleteFramebuffer(readFb);
    gl.deleteFramebuffer(drawFb);
  }
}

function parseFiniteInput(raw: string, fallback: number): number {
  if (raw.trim() === "") return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

export interface RegQcSectionDeps {
  nv: Pick<Niivue, "volumes" | "setOpacity" | "updateGLVolume" | "setClipPlane"> &
    Partial<Pick<Niivue, "refreshLayers" | "drawScene" | "getFrame4D">> & {
      scene?: { clipPlaneDepthAziElevs?: number[][] };
      onClipPlaneChange?: (clipPlane: number[]) => void;
    };
  io: NiivueHostIO;
  dom: Pick<NiivueDomRefs, "bannerEl" | "canvas">;
  state: NiivueViewState;
  addOverlay: (
    layer: NiivueLayerSpec,
    opts?: { preserveSelectedLayer?: boolean; expectedBackgroundId?: string },
  ) => Promise<boolean>;
  emitStateChange: () => void;
}

export function createRegQcSection(deps: RegQcSectionDeps) {
  const { nv, io, dom, state } = deps;

  let mode: RegQcMode = "blend";
  let wipeFraction = 0.5;
  let checkerTiles = 8;
  let blinkTimer: number | undefined;
  let blinkVisible = true;
  let blinkTarget: { volumeId: string; origOpacity: number } | undefined;
  let clipPlane: ClipPlaneTuple | undefined;
  let settingClipPlaneInternally = false;

  function targetOverlayIndex(): number {
    if (nv.volumes.length < 2) return -1;
    if (state.selectedLayer >= 1 && state.selectedLayer < nv.volumes.length) {
      return state.selectedLayer;
    }
    return 1;
  }

  // Wrap `refreshLayers(overlayItem, layer)` so Wipe/Checkerboard masks ONLY the active
  // comparison overlay while preserving any underlying/overlying reference overlays (e.g. atlases)
  // AND never mutating `vol.img`.
  const origRefreshLayers = typeof nv.refreshLayers === "function" ? nv.refreshLayers : undefined;
  if (origRefreshLayers) {
    nv.refreshLayers = function wrappedRefreshLayers(
      this: typeof nv,
      overlayItem: Parameters<NonNullable<Niivue["refreshLayers"]>>[0],
      layer: number,
    ) {
      const activeMode = mode;
      const shouldMask =
        !state.disposed &&
        state.ready &&
        (activeMode === "wipe" || activeMode === "checkerboard") &&
        layer >= 1 &&
        nv.volumes.length >= 2 &&
        overlayItem === nv.volumes[targetOverlayIndex()];

      if (!shouldMask) {
        return origRefreshLayers.call(this, overlayItem, layer);
      }

      const internal = nv as unknown as {
        gl?: WebGL2RenderingContext;
        overlayTexture?: WebGLTexture | null;
        back?: { dims?: ArrayLike<number> } | null;
      };
      let savedUnderlay: WebGLTexture | null = null;
      if (layer >= 2 && internal.gl && internal.overlayTexture && internal.back?.dims) {
        const nx = Math.floor(internal.back.dims[1] ?? 0);
        const ny = Math.floor(internal.back.dims[2] ?? 0);
        const nz = Math.floor(internal.back.dims[3] ?? 0);
        if (nx > 0 && ny > 0 && nz > 0) {
          savedUnderlay = snapshotOverlayTexture3D(internal.gl, internal.overlayTexture, nx, ny, nz);
        }
      }
      try {
        const res = origRefreshLayers.call(this, overlayItem, layer);
        // For layer >= 2, only apply the mask if we captured the underlay snapshot;
        // otherwise leave the composited blend intact rather than erasing underlying overlays.
        if (layer === 1 || savedUnderlay) {
          applyRenderOnlyOverlayTextureMask(nv, activeMode, { wipeFraction, checkerTiles }, savedUnderlay);
        }
        return res;
      } finally {
        if (savedUnderlay && internal.gl) {
          internal.gl.deleteTexture(savedUnderlay);
        }
      }
    };
  }

  // Sync native NiiVue 3D clip-plane drag / hotkeys back into our controls, state subscribers & bookmarks.
  const prevOnClipPlaneChange = nv.onClipPlaneChange;
  const readRendererClipPlane = (): ClipPlaneTuple | undefined => {
    const raw = nv.scene?.clipPlaneDepthAziElevs?.[0];
    if (raw) return normalizeClipPlane(raw);
    return clipPlane ? ([...clipPlane] as ClipPlaneTuple) : undefined;
  };

  nv.onClipPlaneChange = (cp: number[]) => {
    prevOnClipPlaneChange?.(cp);
    if (state.disposed) return;
    const live = readRendererClipPlane();
    clipPlane = live;
    syncUi();
    if (!settingClipPlaneInternally) {
      deps.emitStateChange();
    }
  };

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
  modeSelect.title = "Render-only comparison mode on the selected overlay (never alters voxel data)";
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

  const metricsPill = document.createElement("span");
  metricsPill.dataset.testid = "nv-regqc-metrics";
  metricsPill.style.cssText =
    "font-size:11px;padding:1px 6px;border-radius:999px;background:#232836;color:#cbd5e1;border:1px solid #384152;white-space:nowrap;";
  metricsPill.hidden = true;

  const exportQcBtn = document.createElement("button");
  exportQcBtn.type = "button";
  exportQcBtn.className = "nv-btn";
  exportQcBtn.textContent = "Save QC PNG";
  exportQcBtn.title = "Save Registration QC canvas + NMI/Dice metrics report card PNG into /data/qc/";
  exportQcBtn.dataset.testid = "nv-regqc-export";
  exportQcBtn.hidden = true;

  compareWrap.append(modeLabel, modeSelect, wipeWrap, checkerSelect, metricsPill, exportQcBtn);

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

  const volumetryBtn = document.createElement("button");
  volumetryBtn.type = "button";
  volumetryBtn.className = "nv-btn";
  volumetryBtn.textContent = "Atlas Volumetry";
  volumetryBtn.title = "Compute per-label volumetry table (mm³, mL, mean, std, median) from loaded atlas or label overlay";
  volumetryBtn.dataset.testid = "nv-volumetry";
  volumetryBtn.hidden = true;

  const volumetryExportBtn = document.createElement("button");
  volumetryExportBtn.type = "button";
  volumetryExportBtn.className = "nv-btn";
  volumetryExportBtn.textContent = "Save Volumetry TSV";
  volumetryExportBtn.title = "Save per-label atlas volumetry table (*_volumetry.tsv) into non-mounted /data";
  volumetryExportBtn.dataset.testid = "nv-volumetry-export";
  volumetryExportBtn.hidden = true;

  bar.append(compareWrap, clipWrap, maskBtn, volumetryBtn, volumetryExportBtn);

  const volumetryPanel = document.createElement("div");
  volumetryPanel.className = "nv-volumetry-panel";
  volumetryPanel.dataset.testid = "nv-volumetry-panel";
  volumetryPanel.hidden = true;
  volumetryPanel.style.cssText =
    "max-height:160px;overflow:auto;padding:6px 10px;border-top:1px solid #2b2f3a;background:#13161e;font-size:11px;color:#cbd5e1;";

  function stopBlink(restoreOpacity = true): void {
    if (blinkTimer !== undefined) {
      window.clearInterval(blinkTimer);
      blinkTimer = undefined;
    }
    blinkVisible = true;
    const target = blinkTarget;
    blinkTarget = undefined;
    if (restoreOpacity && target && !state.disposed && state.ready) {
      const liveIdx = nv.volumes.findIndex((v) => v.id === target.volumeId);
      if (liveIdx >= 0) {
        try {
          nv.setOpacity(liveIdx, target.origOpacity);
        } catch {
          // Best-effort opacity restore
        }
      }
    }
  }

  function applyComparison(): void {
    if (state.disposed || !state.ready) return;
    stopBlink(true);
    const idx = targetOverlayIndex();
    if (idx < 1 || mode === "blend") {
      try {
        nv.updateGLVolume();
      } catch {
        // Ignore if GL context is unavailable
      }
      syncUi();
      return;
    }

    if (mode === "blink") {
      const vol = nv.volumes[idx] as unknown as { id: string; opacity?: number } | undefined;
      if (!vol) {
        mode = "blend";
        syncUi();
        return;
      }
      const origOpacity = typeof vol.opacity === "number" && Number.isFinite(vol.opacity) ? vol.opacity : 0.65;
      blinkTarget = { volumeId: vol.id, origOpacity };
      try {
        nv.updateGLVolume();
        nv.setOpacity(idx, origOpacity);
      } catch {}
      blinkVisible = true;
      blinkTimer = window.setInterval(() => {
        if (state.disposed || !state.ready || mode !== "blink" || !blinkTarget) {
          stopBlink(true);
          return;
        }
        const liveIdx = nv.volumes.findIndex((v) => v.id === blinkTarget!.volumeId);
        if (liveIdx < 1) {
          stopBlink(false);
          mode = "blend";
          syncUi();
          return;
        }
        blinkVisible = !blinkVisible;
        try {
          nv.setOpacity(liveIdx, blinkVisible ? blinkTarget.origOpacity : 0);
        } catch {}
      }, 650);
      syncUi();
      return;
    }

    // Wipe / Checkerboard: trigger updateGLVolume(), which invokes our per-overlay refreshLayers wrapper.
    try {
      nv.updateGLVolume();
    } catch {
      // Ignore if GL context is unavailable
    }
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
      settingClipPlaneInternally = true;
      try {
        nv.setClipPlane(valid ? [...valid] : [...DISABLED_CLIP_PLANE]);
      } catch {
        // Ignore if 3D context is not active yet
      } finally {
        settingClipPlaneInternally = false;
      }
    }
    syncUi();
    deps.emitStateChange();
  }

  let lastMetricsKey = "";
  let lastMetrics: RegistrationQcMetrics | undefined;

  function computeMetrics(): RegistrationQcMetrics | undefined {
    if (nv.volumes.length < 2) {
      lastMetricsKey = "";
      lastMetrics = undefined;
      return undefined;
    }
    const base = nv.volumes[0] as unknown as NiiVueVolumeLike & { id: string; matRAS?: ArrayLike<number> };
    const ovIdx = targetOverlayIndex();
    const overlay = nv.volumes[ovIdx] as unknown as NiiVueVolumeLike & { id: string; matRAS?: ArrayLike<number> };
    if (!base || !overlay) return undefined;
    const baseFrame = Math.max(0, nv.getFrame4D?.(base.id) ?? state.currentFrame4D);
    const ovFrame = Math.max(0, nv.getFrame4D?.(overlay.id) ?? 0);
    const key = `${base.id}@${baseFrame}|${overlay.id}@${ovFrame}`;
    if (key === lastMetricsKey) return lastMetrics;
    lastMetricsKey = key;
    lastMetrics = computeRegistrationQcMetrics(base, overlay, {
      baseScaling: state.volumeScaling.get(base.id),
      overlayScaling: state.volumeScaling.get(overlay.id),
      baseFrame4D: baseFrame,
      overlayFrame4D: ovFrame,
    });
    return lastMetrics;
  }

  async function saveRegQcReportPng(): Promise<{ path: string; bytes: number; metrics?: RegistrationQcMetrics }> {
    if (state.disposed || !state.ready) throw new Error("Viewer is not ready.");
    if (nv.volumes.length < 2) throw new Error("Load at least 2 volumes to export a Registration QC report card.");
    if (!io.writeFile) throw new Error("Workspace writeFile bridge is not available.");
    const metrics = computeMetrics();
    const baseName = (nv.volumes[0]?.name || "base").replace(/\.nii(\.gz)?$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
    const ovIdx = targetOverlayIndex();
    const ovName = (nv.volumes[ovIdx]?.name || "overlay").replace(/\.nii(\.gz)?$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "_");

    try {
      nv.drawScene?.();
    } catch {}
    const srcCanvas = dom.canvas;
    const w = Math.max(320, srcCanvas.width || 640);
    const h = Math.max(200, srcCanvas.height || 400);
    const headerH = 44;
    const outCanvas = document.createElement("canvas");
    outCanvas.width = w;
    outCanvas.height = h + headerH;
    const ctx = outCanvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas context unavailable for QC report export.");
    ctx.fillStyle = "#14161c";
    ctx.fillRect(0, 0, w, h + headerH);
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "600 13px system-ui, -apple-system, sans-serif";
    const metricText = metrics
      ? `NMI: ${metrics.nmi.toFixed(3)}   Dice: ${metrics.dice.toFixed(3)}   Jaccard: ${metrics.jaccard.toFixed(3)}`
      : "Metrics: n/a";
    ctx.fillText(`Registration QC (${mode}) · ${baseName} vs ${ovName}`, 12, 18);
    ctx.fillStyle = "#94a3b8";
    ctx.font = "12px system-ui, -apple-system, sans-serif";
    ctx.fillText(metricText, 12, 35);
    try {
      ctx.drawImage(srcCanvas, 0, headerH, w, h);
    } catch {
      // Fallback if WebGL canvas was tainted or lost
    }
    const blob = await new Promise<Blob | null>((resolve) => outCanvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("Failed to encode Registration QC PNG.");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const desired = `${baseName}_vs_${ovName}_regqc.png`;
    const rawDest = io.uniquePath ? await io.uniquePath("qc", desired) : `qc/${desired}`;
    const destPath = io.outputPathFor ? io.outputPathFor(rawDest).path : rawDest;
    await io.writeFile(destPath, bytes);
    if (!state.disposed) {
      showBanner(
        dom,
        state,
        `Saved Registration QC report card to /data/${destPath}${metrics ? ` (NMI ${metrics.nmi.toFixed(2)} · Dice ${metrics.dice.toFixed(2)})` : ""}.`,
        false,
        4000,
      );
    }
    return { path: destPath, bytes: bytes.byteLength, metrics };
  }

  function syncUi(): void {
    const hasVolumes = nv.volumes.length > 0;
    const hasOverlay = nv.volumes.length >= 2;
    if (!hasOverlay && mode !== "blend") {
      stopBlink(false);
      mode = "blend";
    }
    bar.hidden = !hasVolumes;
    compareWrap.hidden = !hasOverlay;
    modeSelect.value = mode;
    wipeWrap.hidden = !hasOverlay || mode !== "wipe";
    wipeSlider.value = String(wipeFraction);
    checkerSelect.hidden = !hasOverlay || mode !== "checkerboard";
    checkerSelect.value = String(checkerTiles);

    const metrics = hasOverlay ? computeMetrics() : undefined;
    if (metrics) {
      metricsPill.hidden = false;
      metricsPill.textContent = `NMI ${metrics.nmi.toFixed(2)} · Dice ${metrics.dice.toFixed(2)}`;
      metricsPill.title = `Normalized Mutual Information: ${metrics.nmi.toFixed(4)} · Dice: ${metrics.dice.toFixed(4)} · Jaccard: ${metrics.jaccard.toFixed(4)} (${metrics.gridMatched ? "matched grid" : metrics.usedWorldAffine ? "world affine resampled" : "overlapping box"})`;
    } else {
      metricsPill.hidden = true;
      metricsPill.textContent = "";
    }
    exportQcBtn.hidden = !hasOverlay || !io.writeFile;

    const activeClip = readRendererClipPlane();
    const clipOn = Boolean(activeClip);
    clipBtn.classList.toggle("nv-btn-active", clipOn);
    clipBtn.setAttribute("aria-pressed", String(clipOn));
    clipControls.hidden = !clipOn;
    if (activeClip) {
      depthCtl.inp.value = String(activeClip[0]);
      aziCtl.inp.value = String(activeClip[1]);
      elevCtl.inp.value = String(activeClip[2]);
    }
    maskBtn.disabled = !hasVolumes || !io.writeFile;
    const hasLabelSource = Boolean(state.loadedAtlas || hasOverlay);
    volumetryBtn.hidden = !hasVolumes || !hasLabelSource;
    volumetryExportBtn.hidden = !hasVolumes || !hasLabelSource || (!io.commitMemoryFile && !io.writeFile);
  }

  let lastVolumetry: AtlasVolumetryResult | undefined;

  function buildOverlayAtlasFallback(): Pick<LoadedLabelAtlas, "dims" | "xformCode" | "affineMm" | "invAffineMm" | "labels" | "lut"> | undefined {
    const ovIdx = targetOverlayIndex();
    if (ovIdx < 1) return undefined;
    const ov = nv.volumes[ovIdx] as unknown as NiiVueVolumeLike & { id: string };
    if (!ov?.img || !ov.hdr?.dims) return undefined;
    const nx = Math.floor(ov.hdr.dims[1] ?? 0);
    const ny = Math.floor(ov.hdr.dims[2] ?? 0);
    const nz = Math.floor(ov.hdr.dims[3] ?? 0);
    const nVox = nx * ny * nz;
    if (nx <= 0 || ny <= 0 || nz <= 0 || ov.img.length < nVox) return undefined;
    const { slope, inter } = scalingParams(ov, state.volumeScaling.get(ov.id));
    const labels = new Int32Array(nVox);
    for (let i = 0; i < nVox; i++) {
      const v = ov.img[i] * slope + inter;
      labels[i] = Number.isFinite(v) ? Math.round(v) : 0;
    }
    const unitScale = spatialUnitToMm((ov.hdr.xyzt_units ?? 2) & 0x07);
    const a = ov.hdr.affine;
    const affineMm: Mat4 =
      a && a.length >= 3
        ? [
            Number(a[0][0]) * unitScale, Number(a[0][1]) * unitScale, Number(a[0][2]) * unitScale, Number(a[0][3]) * unitScale,
            Number(a[1][0]) * unitScale, Number(a[1][1]) * unitScale, Number(a[1][2]) * unitScale, Number(a[1][3]) * unitScale,
            Number(a[2][0]) * unitScale, Number(a[2][1]) * unitScale, Number(a[2][2]) * unitScale, Number(a[2][3]) * unitScale,
            0, 0, 0, 1,
          ]
        : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const invAffineMm: Mat4 = invert4x4Affine(affineMm) ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const xformCode = state.volumeXformCode.get(ov.id) ?? 0;
    return { dims: [nx, ny, nz], xformCode, affineMm, invAffineMm, labels, lut: new Map() };
  }

  function renderVolumetryPanel(res: AtlasVolumetryResult): void {
    const header = document.createElement("div");
    header.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;font-weight:600;";
    header.textContent = `Atlas Volumetry: ${res.labelCount} label(s) · ${res.totalLabeledVoxels.toLocaleString()} vox (${res.totalLabeledVolumeMl.toFixed(2)} mL)${res.truncated ? " [truncated]" : ""}`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "nv-btn";
    closeBtn.textContent = "Hide";
    closeBtn.addEventListener("click", () => {
      volumetryPanel.hidden = true;
    });
    header.append(closeBtn);

    const table = document.createElement("table");
    table.style.cssText = "width:100%;border-collapse:collapse;font-size:11px;";
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const h of ["ID", "Label", "Voxels", "Vol (mm³)", "Vol (mL)", "Mean", "SD", "Median"]) {
      const th = document.createElement("th");
      th.textContent = h;
      th.style.cssText = "text-align:left;padding:2px 6px;border-bottom:1px solid #2b2f3a;color:#94a3b8;";
      hr.append(th);
    }
    thead.append(hr);
    const tbody = document.createElement("tbody");
    for (const row of res.rows.slice(0, 64)) {
      const tr = document.createElement("tr");
      const cells = [
        String(row.labelId),
        row.name,
        row.voxelCount.toLocaleString(),
        row.volumeMm3.toFixed(1),
        row.volumeMl.toFixed(3),
        Number.isFinite(row.mean) ? row.mean.toPrecision(4) : "n/a",
        Number.isFinite(row.std) ? row.std.toPrecision(4) : "n/a",
        Number.isFinite(row.median) ? row.median.toPrecision(4) : "n/a",
      ];
      for (const txt of cells) {
        const td = document.createElement("td");
        td.textContent = txt;
        td.style.cssText = "padding:2px 6px;border-bottom:1px solid #1e222e;";
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    volumetryPanel.replaceChildren(header, table);
    volumetryPanel.hidden = false;
  }

  function computeAtlasVolumetry(): AtlasVolumetryResult | undefined {
    if (state.disposed || !state.ready || !nv.volumes.length) return undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike & { id: string };
    const atlas = state.loadedAtlas ?? buildOverlayAtlasFallback();
    if (!atlas) throw new Error("Load a label atlas or label overlay volume first.");
    const bgFrame = Math.max(0, nv.getFrame4D?.(bg.id) ?? 0);
    const res = computeMultiLabelVolumetry({
      vol: bg,
      atlas,
      frame: bgFrame,
      scalingOverride: state.volumeScaling.get(bg.id),
      bgXformCode: state.volumeXformCode.get(bg.id) ?? 0,
    });
    lastVolumetry = res;
    renderVolumetryPanel(res);
    return res;
  }

  async function saveAtlasVolumetryTsv(): Promise<{ path: string; bytes: number; result: AtlasVolumetryResult }> {
    const writer = io.commitMemoryFile ?? io.writeFile;
    if (!writer) throw new Error("Workspace writeFile bridge is not available.");
    const bg = nv.volumes[0] as unknown as { id: string; name?: string } | undefined;
    if (!bg) throw new Error("Load a 3D neuroimaging volume first.");
    const srcWsPath = state.volumeWorkspacePaths.get(bg.id);
    // Capture mount redirection BEFORE any await; redirect BOTH RO and RW mounts when committing to memory.
    const mapOut = io.commitMemoryFile ? (io.memoryOutputPathFor ?? io.outputPathFor) : io.outputPathFor;
    const redirectedInfo = srcWsPath && mapOut ? mapOut(srcWsPath) : undefined;
    const res = computeAtlasVolumetry();
    if (!res) throw new Error("Volumetry could not be computed.");
    const tsv = formatVolumetryTsv(res);
    const bytes = new TextEncoder().encode(tsv);

    const baseRaw = redirectedInfo ? redirectedInfo.path : (srcWsPath ?? bg.name ?? "volume");
    const slash = baseRaw.lastIndexOf("/");
    const rawDir = slash >= 0 ? baseRaw.slice(0, slash) : "derivatives";
    const mappedDir = !redirectedInfo?.redirected && mapOut && rawDir ? mapOut(rawDir) : undefined;
    const dir = mappedDir?.redirected ? mappedDir.path : rawDir;
    const baseName = slash >= 0 ? baseRaw.slice(slash + 1) : baseRaw;
    const stem = baseName.replace(/\.(nii(\.gz)?|mgz|mgh|mif(\.gz)?|nrrd|mha)$/i, "") || "volume";
    const desired = `${stem}_volumetry.tsv`;
    const rawDest = io.uniquePath ? await io.uniquePath(dir, desired) : (dir ? `${dir}/${desired}` : desired);
    const destPath = !redirectedInfo?.redirected && !mappedDir?.redirected && mapOut ? mapOut(rawDest).path : rawDest;
    await writer(destPath, bytes);
    if (!state.disposed) {
      showBanner(
        dom,
        state,
        `Saved atlas volumetry (${res.labelCount} label(s)) to /data/${destPath}.`,
        false,
        4500,
      );
    }
    return { path: destPath, bytes: bytes.byteLength, result: res };
  }

  async function runBrainMask(opts?: { addAsOverlay?: boolean }): Promise<BrainMaskSaveResult> {
    if (state.disposed || !state.ready) throw new Error("Viewer is not ready.");
    if (!nv.volumes.length) throw new Error("Load a 3D neuroimaging volume first.");
    const vol = nv.volumes[0] as unknown as NiiVueVolumeLike & {
      id: string;
      name?: string;
      hdr?: NiiVueVolumeLike["hdr"] & { qform_code?: number; sform_code?: number };
    };
    const sourceBgId = vol.id;
    const bgFrame = Math.max(0, nv.getFrame4D?.(vol.id) ?? 0);
    const saved = await saveBrainMaskArtifact({
      io,
      vol,
      rawSourceHeader: state.volumeRawHeader.get(vol.id),
      srcWsPath: state.volumeWorkspacePaths.get(vol.id),
      scalingOverride: state.volumeScaling.get(vol.id),
      frame: bgFrame,
    });
    let addedAsOverlay = false;
    // Pass `expectedBackgroundId` into `addOverlay` so the source scene is rechecked
    // both before and immediately after async file resolution & NiiVue decode!
    if (opts?.addAsOverlay !== false && !state.disposed && state.ready) {
      addedAsOverlay = await deps.addOverlay(
        {
          path: saved.maskPath,
          colormap: "green",
          opacity: 0.45,
        },
        { expectedBackgroundId: sourceBgId },
      );
    }
    if (!state.disposed) {
      const staleNote =
        opts?.addAsOverlay !== false && !addedAsOverlay
          ? " (scene changed during save; not overlaid)"
          : "";
      showBanner(
        dom,
        state,
        `Brain mask saved to /data/${saved.maskPath} (${saved.brainVoxels.toLocaleString()} vox · ${saved.brainVolumeMl.toFixed(1)} mL · ${saved.holesFilled} hole vox filled · zero-VM)${staleNote}.`,
        false,
        4500,
      );
      deps.emitStateChange();
    }
    return { ...saved, addedAsOverlay };
  }

  modeSelect.addEventListener("change", () => {
    setComparisonMode(modeSelect.value as RegQcMode);
  });
  wipeSlider.addEventListener("input", () => {
    wipeFraction = parseFiniteInput(wipeSlider.value, 0.5);
    if (mode === "wipe") {
      applyComparison();
      deps.emitStateChange();
    }
  });
  checkerSelect.addEventListener("change", () => {
    checkerTiles = Math.trunc(parseFiniteInput(checkerSelect.value, 8));
    if (mode === "checkerboard") {
      applyComparison();
      deps.emitStateChange();
    }
  });
  clipBtn.addEventListener("click", () => {
    if (readRendererClipPlane()) {
      setClipPlaneState(undefined);
    } else {
      setClipPlaneState([
        parseFiniteInput(depthCtl.inp.value, 0),
        parseFiniteInput(aziCtl.inp.value, 270),
        parseFiniteInput(elevCtl.inp.value, 0),
      ]);
    }
  });
  const onClipSliderInput = () => {
    if (!readRendererClipPlane()) return;
    setClipPlaneState([
      parseFiniteInput(depthCtl.inp.value, 0),
      parseFiniteInput(aziCtl.inp.value, 270),
      parseFiniteInput(elevCtl.inp.value, 0),
    ]);
  };
  depthCtl.inp.addEventListener("input", onClipSliderInput);
  aziCtl.inp.addEventListener("input", onClipSliderInput);
  elevCtl.inp.addEventListener("input", onClipSliderInput);

  exportQcBtn.addEventListener("click", () => {
    exportQcBtn.disabled = true;
    void saveRegQcReportPng()
      .catch((err) => {
        showBanner(dom, state, `QC PNG export failed: ${err instanceof Error ? err.message : String(err)}`, true, 5000);
      })
      .finally(() => {
        exportQcBtn.disabled = false;
      });
  });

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

  volumetryBtn.addEventListener("click", () => {
    try {
      computeAtlasVolumetry();
    } catch (err) {
      showBanner(dom, state, `Atlas volumetry failed: ${err instanceof Error ? err.message : String(err)}`, true, 5000);
    }
  });

  volumetryExportBtn.addEventListener("click", () => {
    volumetryExportBtn.disabled = true;
    void saveAtlasVolumetryTsv()
      .catch((err) => {
        showBanner(dom, state, `Volumetry TSV export failed: ${err instanceof Error ? err.message : String(err)}`, true, 5000);
      })
      .finally(() => {
        volumetryExportBtn.disabled = false;
      });
  });

  return {
    element: bar,
    volumetryElement: volumetryPanel,
    getMode: () => mode,
    getWipeFraction: () => wipeFraction,
    getCheckerTiles: () => checkerTiles,
    getClipPlane: (): ClipPlaneTuple | undefined => readRendererClipPlane(),
    getMetrics: () => computeMetrics(),
    getLastVolumetry: () => lastVolumetry,
    setComparisonMode,
    setRegQcMode: (nextMode: RegQcMode) => setComparisonMode(nextMode),
    setClipPlane: setClipPlaneState,
    saveRegQcReportPng,
    runBrainMask,
    computeAtlasVolumetry,
    saveAtlasVolumetryTsv,
    syncControls: syncUi,
    resetForSceneChange: () => {
      const wasMasked = mode === "wipe" || mode === "checkerboard";
      stopBlink(true);
      mode = "blend";
      lastVolumetry = undefined;
      volumetryPanel.hidden = true;
      if (wasMasked && !state.disposed && state.ready) {
        try {
          nv.updateGLVolume();
        } catch {}
      }
      syncUi();
    },
    dispose: () => {
      stopBlink(false);
      mode = "blend";
      if (origRefreshLayers) nv.refreshLayers = origRefreshLayers;
      nv.onClipPlaneChange = prevOnClipPlaneChange;
    },
  };
}
