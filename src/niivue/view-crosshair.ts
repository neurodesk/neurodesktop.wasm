import type { Niivue } from "@niivue/niivue";
import type { NiiVueVolumeLike } from "./analysis.ts";
import {
  checkAtlasSpaceCompatibility,
  lookupAtlasLabelAtWorldMm,
  type BackgroundSpaceLike,
} from "./atlas.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { CrosshairSyncController } from "./sync.ts";
import {
  bgSpatialScaleMm,
  isCoord3,
  useQFormNotSForm,
  type NiivueDomRefs,
  type NiivueViewState,
} from "./view-context.ts";

export interface CrosshairSectionDeps {
  nv: Pick<Niivue, "volumes" | "scene" | "opts" | "mm2frac" | "frac2vox" | "frac2mm" | "vox2frac" | "drawScene">;
  io: Pick<NiivueHostIO, "syncBus">;
  dom: Pick<NiivueDomRefs, "footer" | "linkBtn">;
  state: NiivueViewState;
  currentCoordSpace: () => "MNI" | "World (mm)";
  isCinePlaying: () => boolean;
  refreshTimeSeriesPanel: () => void;
  emitStateChange: () => void;
}

export function createCrosshairSection(deps: CrosshairSectionDeps) {
  const { nv, io, dom, state } = deps;

  function formatFooterReadout(rawString?: string): string {
    const parts: string[] = [];
    if (state.currentCrosshairMM) {
      const sp = deps.currentCoordSpace();
      parts.push(`${sp}: (${state.currentCrosshairMM.map((v) => v.toFixed(1)).join(", ")})`);
    }
    if (rawString) parts.push(rawString);
    if (state.loadedAtlas && state.currentCrosshairMM) {
      const bg = nv.volumes[0] as unknown as (BackgroundSpaceLike & { id?: string }) | undefined;
      const xform = bg?.id ? state.volumeXformCode.get(bg.id) : undefined;
      const bgWithSpace: BackgroundSpaceLike | undefined = bg
        ? xform !== undefined
          ? { ...bg, effectiveXformCode: xform }
          : bg
        : undefined;
      const compat = checkAtlasSpaceCompatibility(bgWithSpace, state.loadedAtlas, useQFormNotSForm(nv));
      if (!compat.ok) {
        state.lastAtlasHit = undefined;
        state.lastAtlasMismatch = compat.reason ?? "Incompatible coordinate space";
        parts.push(`Atlas disabled (${state.lastAtlasMismatch})`);
      } else {
        state.lastAtlasMismatch = undefined;
        state.lastAtlasHit = lookupAtlasLabelAtWorldMm(state.loadedAtlas, state.currentCrosshairMM);
        if (state.lastAtlasHit) {
          parts.push(`Atlas: ${state.lastAtlasHit.name} (#${state.lastAtlasHit.labelId})`);
        }
      }
    } else {
      state.lastAtlasHit = undefined;
      state.lastAtlasMismatch = undefined;
    }
    return parts.join(" · ") || "Ready";
  }

  function applyWorldMMWithBounds(
    mm: [number, number, number],
  ): { applied: [number, number, number]; clamped: boolean } | undefined {
    if (state.disposed || !state.ready) return undefined;
    const scale = bgSpatialScaleMm(nv);
    const volUnits: [number, number, number] = [mm[0] / scale, mm[1] / scale, mm[2] / scale];
    const frac = nv.mm2frac(volUnits, 0, true);
    if (!isCoord3(frac)) return undefined;
    const clamped =
      frac[0] < -1e-4 ||
      frac[0] > 1 + 1e-4 ||
      frac[1] < -1e-4 ||
      frac[1] > 1 + 1e-4 ||
      frac[2] < -1e-4 ||
      frac[2] > 1 + 1e-4;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike | undefined;
    const dims = bg?.dimsRAS ?? bg?.hdr?.dims;
    const clampFracAxis = (rawF: number, axisIdx: number): number => {
      const dim = Math.floor(dims?.[axisIdx + 1] ?? 0);
      if (dim >= 1) {
        if (rawF < 0 || rawF >= 1) {
          const v = Math.max(0, Math.min(dim - 1, Math.round(rawF * dim - 0.5)));
          return (v + 0.5) / dim;
        }
        return rawF;
      }
      return Math.max(0, Math.min(1, rawF));
    };
    const f3: [number, number, number] = [
      clampFracAxis(frac[0], 0),
      clampFracAxis(frac[1], 1),
      clampFracAxis(frac[2], 2),
    ];
    nv.scene.crosshairPos = f3;
    if (nv.volumes.length > 0) {
      const vox = nv.frac2vox(f3, 0);
      if (isCoord3(vox)) {
        const clampVox = (v: number, axisIdx: number): number => {
          const dim = Math.floor(dims?.[axisIdx + 1] ?? 0);
          const r = Math.round(v);
          return dim >= 1 ? Math.max(0, Math.min(dim - 1, r)) : Math.max(0, r);
        };
        state.currentCrosshairVox = [clampVox(vox[0], 0), clampVox(vox[1], 1), clampVox(vox[2], 2)];
      }
    }
    const actualUnits = nv.frac2mm(f3, 0, true);
    const actualMM: [number, number, number] = isCoord3(actualUnits)
      ? [actualUnits[0] * scale, actualUnits[1] * scale, actualUnits[2] * scale]
      : [mm[0], mm[1], mm[2]];
    state.currentCrosshairMM = actualMM;
    const formatted = formatFooterReadout();
    state.currentCrosshair = formatted;
    dom.footer.textContent = formatted;
    nv.drawScene();
    deps.refreshTimeSeriesPanel();
    return { applied: actualMM, clamped };
  }

  function applyWorldMM(mm: [number, number, number]): [number, number, number] | undefined {
    return applyWorldMMWithBounds(mm)?.applied;
  }

  const syncController = new CrosshairSyncController(io.syncBus, (mm) => {
    try {
      applyWorldMM(mm);
    } catch {}
  });

  function setCrosshairSync(enabled: boolean): void {
    syncController.setEnabled(enabled);
    if (dom.linkBtn) {
      const active = syncController.isEnabled();
      dom.linkBtn.classList.toggle("nv-btn-active", active);
      dom.linkBtn.setAttribute("aria-pressed", String(active));
    }
  }

  function setCrosshairMM(mm: [number, number, number]): void {
    const applied = applyWorldMM(mm);
    if (applied) {
      syncController.emitLocalMM(applied);
      deps.emitStateChange();
    }
  }

  function setVoxel(voxRAS: [number, number, number]): void {
    if (state.disposed || !state.ready || !nv.volumes.length) return;
    const clamped: [number, number, number] = [
      Math.round(voxRAS[0]),
      Math.round(voxRAS[1]),
      Math.round(voxRAS[2]),
    ];
    state.currentCrosshairVox = clamped;
    try {
      const frac = nv.vox2frac(clamped, 0);
      if (isCoord3(frac)) {
        const f3: [number, number, number] = [frac[0], frac[1], frac[2]];
        nv.scene.crosshairPos = f3;
        const rawMM = nv.frac2mm(f3, 0, true);
        if (isCoord3(rawMM)) {
          const scale = bgSpatialScaleMm(nv);
          state.currentCrosshairMM = [rawMM[0] * scale, rawMM[1] * scale, rawMM[2] * scale];
          syncController.emitLocalMM(state.currentCrosshairMM);
        }
        nv.drawScene();
      }
    } catch {}
    deps.refreshTimeSeriesPanel();
    deps.emitStateChange();
  }

  function handleLocationChange(data: unknown): void {
    if (state.disposed) return;
    const loc = data as
      | {
          string?: string;
          mm?: ArrayLike<number>;
          vox?: ArrayLike<number>;
        }
      | undefined;
    const text = loc?.string?.trim() ?? "";
    if (isCoord3(loc?.vox)) {
      state.currentCrosshairVox = [Math.round(loc.vox[0]), Math.round(loc.vox[1]), Math.round(loc.vox[2])];
    }
    if (isCoord3(loc?.mm)) {
      const scale = bgSpatialScaleMm(nv);
      state.currentCrosshairMM = [loc.mm[0] * scale, loc.mm[1] * scale, loc.mm[2] * scale];
      if (!deps.isCinePlaying()) {
        syncController.emitLocalMM(state.currentCrosshairMM);
      }
    }
    const formatted = formatFooterReadout(text);
    state.currentCrosshair = formatted;
    dom.footer.textContent = formatted;
    if (!deps.isCinePlaying()) {
      deps.refreshTimeSeriesPanel();
      deps.emitStateChange();
    }
  }

  return {
    formatFooterReadout,
    applyWorldMMWithBounds,
    applyWorldMM,
    setCrosshairMM,
    setVoxel,
    setCrosshairSync,
    syncController,
    handleLocationChange,
  };
}
