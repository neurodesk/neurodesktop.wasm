import type { Niivue } from "@niivue/niivue";
import {
  computeGlobalFmriQcAsync,
  sampleVoxelTimeSeries,
  type GlobalFmriQcResult,
  type IntensityScaling,
  type NiiVueVolumeLike,
  type PowerFdResult,
  type VoxelTimeSeries,
} from "./analysis.ts";
import type { DwiInspectionResult } from "./dwi.ts";
import type { NiivueHostIO } from "./host-io.ts";
import {
  buildMotionScrubExport,
  renderDwiBadgePanel,
  renderFmriQcPanel,
  renderMotionQcPanel,
  renderTimeSeriesPlotPanel,
  type RenderedDvarsKey,
  type RenderedMotionKey,
} from "./panels.ts";
import {
  inspectWorkspaceDwiSidecars,
  inspectWorkspaceMotionSidecars,
} from "./view-sidecars.ts";

export interface QcSectionHost {
  nv: Niivue;
  io: NiivueHostIO;
  volumeScaling: Map<string, IntensityScaling>;
  volumeScalingUnverified: Set<string>;
  volumeWorkspacePaths: Map<string, string>;
  isDisposed: () => boolean;
  isReady: () => boolean;
  isPlot4DVisible: () => boolean;
  getCrosshairVox: () => [number, number, number] | undefined;
  backgroundFrame4D: () => number;
  updateAnalysisVisibility: () => void;
  showBanner: (msg: string, isError?: boolean, autoHideMs?: number) => void;
  emitStateChange: () => void;
}

export interface QcSectionController {
  tsWrap: HTMLDivElement;
  dwiBadgeEl: HTMLDivElement;
  getDwiInspection: () => DwiInspectionResult | undefined;
  getMotionQc: () => PowerFdResult | undefined;
  getFmriQc: (bgId: string | undefined) => GlobalFmriQcResult | undefined;
  getTimeSeries: (voxRAS?: [number, number, number]) => VoxelTimeSeries | undefined;
  computeFmriQc: () => Promise<GlobalFmriQcResult | undefined>;
  resetFmriQcUi: () => void;
  resetSidecars: () => void;
  detectDwiSidecarsForBackground: () => Promise<void>;
  detectMotionSidecarForBackground: () => Promise<void>;
  refreshTimeSeriesPanel: () => void;
}

/**
 * Self-contained 4D Time-Series, fMRI QC (tSNR/DVARS), Power FD Motion Scrubbing,
 * and DWI Shell Badge controller extracted from `view.ts`.
 */
export function createQcSection(host: QcSectionHost): QcSectionController {
  const { nv, io, volumeScaling, volumeScalingUnverified, volumeWorkspacePaths } = host;

  const tsWrap = document.createElement("div");
  tsWrap.className = "nv-ts-wrap";
  tsWrap.hidden = true;
  const tsHeaderRow = document.createElement("div");
  tsHeaderRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;";
  const tsHeader = document.createElement("div");
  tsHeader.className = "nv-ts-header";
  const fmriQcBtn = document.createElement("button");
  fmriQcBtn.type = "button";
  fmriQcBtn.className = "nv-btn";
  fmriQcBtn.textContent = "Compute fMRI QC (tSNR/DVARS)";
  fmriQcBtn.title = "Compute global 4D foreground tSNR and DVARS spike trace on demand";
  fmriQcBtn.setAttribute("data-testid", "nv-fmri-qc-btn");
  tsHeaderRow.append(tsHeader, fmriQcBtn);
  const tsPlotHost = document.createElement("div");
  const tsQcHost = document.createElement("div");
  tsQcHost.className = "nv-ts-qc";
  tsQcHost.setAttribute("data-testid", "nv-fmri-qc-host");
  tsQcHost.hidden = true;
  const tsMotionHost = document.createElement("div");
  tsMotionHost.className = "nv-ts-qc";
  tsMotionHost.setAttribute("data-testid", "nv-motion-fd-host");
  tsMotionHost.hidden = true;
  tsWrap.append(tsHeaderRow, tsPlotHost, tsQcHost, tsMotionHost);

  const dwiBadgeEl = document.createElement("div");
  dwiBadgeEl.className = "nv-roi-stats";
  dwiBadgeEl.setAttribute("data-testid", "nv-dwi-badge");
  dwiBadgeEl.hidden = true;

  const fmriQcCache = new Map<string, GlobalFmriQcResult>();
  let fmriQcGen = 0;
  let fmriQcComputing = false;
  let renderedDvarsKey: RenderedDvarsKey | undefined;
  let dwiInspection: DwiInspectionResult | undefined;
  let dwiDetectGen = 0;
  let motionQc: PowerFdResult | undefined;
  let motionDetectGen = 0;
  let savingScrubTsv = false;
  let renderedMotionKey: RenderedMotionKey | undefined;

  function getTimeSeries(voxRAS?: [number, number, number]): VoxelTimeSeries | undefined {
    if (host.isDisposed() || !host.isReady() || !nv.volumes.length) return undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const dims = bg.dimsRAS ?? bg.hdr?.dims;
    const fallbackVox: [number, number, number] = [
      Math.floor((dims?.[1] ?? 1) / 2),
      Math.floor((dims?.[2] ?? 1) / 2),
      Math.floor((dims?.[3] ?? 1) / 2),
    ];
    return sampleVoxelTimeSeries(bg, voxRAS ?? host.getCrosshairVox() ?? fallbackVox, volumeScaling.get(bg.id));
  }

  function resetFmriQcUi(): void {
    fmriQcGen++;
    fmriQcCache.clear();
    fmriQcComputing = false;
    renderedDvarsKey = undefined;
    fmriQcBtn.disabled = false;
    fmriQcBtn.textContent = "Compute fMRI QC (tSNR/DVARS)";
    tsQcHost.replaceChildren();
    tsQcHost.hidden = true;
  }

  function resetSidecars(): void {
    dwiDetectGen++;
    motionDetectGen++;
    dwiInspection = undefined;
    motionQc = undefined;
    renderedMotionKey = undefined;
    tsMotionHost.replaceChildren();
    tsMotionHost.hidden = true;
  }

  function renderFmriQcSection(bgId: string, bgFrame: number): void {
    renderedDvarsKey = renderFmriQcPanel(tsQcHost, {
      bgId,
      bgFrame,
      qc: fmriQcCache.get(bgId),
      computing: fmriQcComputing,
      renderedKey: renderedDvarsKey,
    });
  }

  async function computeFmriQc(): Promise<GlobalFmriQcResult | undefined> {
    if (host.isDisposed() || !host.isReady() || !nv.volumes.length) return undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const cached = fmriQcCache.get(bg.id);
    if (cached) {
      renderFmriQcSection(bg.id, host.backgroundFrame4D());
      return cached;
    }
    const gen = ++fmriQcGen;
    fmriQcComputing = true;
    fmriQcBtn.disabled = true;
    fmriQcBtn.textContent = "Computing QC…";
    renderFmriQcSection(bg.id, host.backgroundFrame4D());
    try {
      const result = await computeGlobalFmriQcAsync(bg, {
        scalingOverride: volumeScaling.get(bg.id),
        shouldCancel: () => host.isDisposed() || gen !== fmriQcGen,
      });
      if (host.isDisposed() || gen !== fmriQcGen || result.cancelled) return undefined;
      fmriQcCache.set(bg.id, result);
      renderFmriQcSection(bg.id, host.backgroundFrame4D());
      host.emitStateChange();
      return result;
    } finally {
      if (gen === fmriQcGen) {
        fmriQcComputing = false;
        fmriQcBtn.disabled = false;
        fmriQcBtn.textContent = fmriQcCache.has(bg.id) ? "Recompute fMRI QC" : "Compute fMRI QC (tSNR/DVARS)";
      }
    }
  }

  fmriQcBtn.addEventListener("click", () => {
    const bgId = nv.volumes[0]?.id;
    if (bgId) fmriQcCache.delete(bgId);
    void computeFmriQc();
  });

  function renderDwiBadge(): void {
    renderDwiBadgePanel(dwiBadgeEl, dwiInspection);
    host.updateAnalysisVisibility();
  }

  async function detectDwiSidecarsForBackground(): Promise<void> {
    const gen = ++dwiDetectGen;
    dwiInspection = undefined;
    renderDwiBadge();
    if (host.isDisposed() || !host.isReady() || !nv.volumes.length) return;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const bgId = bg.id;
    const bgPath = volumeWorkspacePaths.get(bgId);
    if (!bgPath) return;
    const bgFrames = Math.max(1, bg.nFrame4D ?? bg.hdr?.dims?.[4] ?? 1);
    const isStale = () => host.isDisposed() || gen !== dwiDetectGen || nv.volumes[0]?.id !== bgId;
    const res = await inspectWorkspaceDwiSidecars({
      io,
      bgPath,
      bgFrames,
      isStale,
    });
    if (!res || isStale()) return;
    dwiInspection = res;
    renderDwiBadge();
    host.emitStateChange();
  }

  function renderMotionQcSection(bgId: string, bgFrame: number): void {
    renderedMotionKey = renderMotionQcPanel(tsMotionHost, {
      bgId,
      bgFrame,
      motionQc,
      renderedKey: renderedMotionKey,
      canWriteFile: Boolean(io.writeFile),
      savingScrubTsv,
      bgPath: volumeWorkspacePaths.get(bgId),
      onSaveScrub: (qcSnap, bgPathSnap, saveScrubBtn) => {
        if (savingScrubTsv || host.isDisposed() || !io.writeFile) return;
        savingScrubTsv = true;
        saveScrubBtn.disabled = true;
        void (async () => {
          try {
            const { dir, desired, exported } = buildMotionScrubExport(qcSnap, bgPathSnap);
            const dest = io.uniquePath ? await io.uniquePath(dir, desired) : (dir ? `${dir}/${desired}` : desired);
            await io.writeFile!(dest, new TextEncoder().encode(exported.tsv));
            const missNote = exported.missingFlaggedCount > 0 ? ` (incl. ${exported.missingFlaggedCount} missing-FD)` : "";
            host.showBanner(
              `Saved scrub confounds to /data/${dest} (${exported.outlierFrames.length} outlier column(s)${missNote})`,
              false,
              4000,
            );
          } catch (err) {
            host.showBanner(`Scrub TSV export failed: ${err instanceof Error ? err.message : String(err)}`, true, 4500);
          } finally {
            savingScrubTsv = false;
            if (!host.isDisposed()) {
              const liveBtn = tsMotionHost?.querySelector<HTMLButtonElement>('[data-testid="nv-motion-save-scrub"]');
              if (liveBtn) liveBtn.disabled = Boolean(motionQc?.frameCountMismatch);
              else saveScrubBtn.disabled = qcSnap.frameCountMismatch;
            }
          }
        })();
      },
    });
  }

  async function detectMotionSidecarForBackground(): Promise<void> {
    const gen = ++motionDetectGen;
    motionQc = undefined;
    renderedMotionKey = undefined;
    tsMotionHost.replaceChildren();
    tsMotionHost.hidden = true;
    if (host.isDisposed() || !host.isReady() || !nv.volumes.length) return;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike;
    const bgId = bg.id;
    const bgFrames = Math.max(1, bg.nFrame4D ?? bg.hdr?.dims?.[4] ?? 1);
    const bgPath = volumeWorkspacePaths.get(bgId);
    if (!bgPath) return;
    const isStale = () => host.isDisposed() || gen !== motionDetectGen || nv.volumes[0]?.id !== bgId;
    const res = await inspectWorkspaceMotionSidecars({
      io,
      bgPath,
      bgFrames,
      isStale,
    });
    if (!res || isStale()) return;
    motionQc = res;
    if (host.isPlot4DVisible()) {
      renderMotionQcSection(bgId, host.backgroundFrame4D());
    }
    host.emitStateChange();
  }

  function refreshTimeSeriesPanel(): void {
    if (!host.isPlot4DVisible() || host.isDisposed() || !host.isReady()) return;
    const series = getTimeSeries();
    tsPlotHost.replaceChildren();
    if (!series || series.frames <= 1) {
      tsHeader.textContent = "4D Signal: open a 4D volume to plot voxel time-series";
      tsQcHost.hidden = true;
      tsMotionHost.hidden = true;
      return;
    }
    const bgFrame = host.backgroundFrame4D();
    const bg = nv.volumes[0];
    renderTimeSeriesPlotPanel(tsHeader, tsPlotHost, {
      series,
      bgFrame,
      bgNamePrefix: nv.volumes.length > 1 && bg?.name ? `${bg.name} · ` : "",
      scalingUnverified: Boolean(bg && volumeScalingUnverified.has(bg.id)),
    });
    if (bg) {
      fmriQcBtn.textContent = fmriQcCache.has(bg.id) ? "Recompute fMRI QC" : "Compute fMRI QC (tSNR/DVARS)";
      renderFmriQcSection(bg.id, bgFrame);
      renderMotionQcSection(bg.id, bgFrame);
    }
  }

  return {
    tsWrap,
    dwiBadgeEl,
    getDwiInspection: () => dwiInspection,
    getMotionQc: () => motionQc,
    getFmriQc: (bgId) => (bgId ? fmriQcCache.get(bgId) : undefined),
    getTimeSeries,
    computeFmriQc,
    resetFmriQcUi,
    resetSidecars,
    detectDwiSidecarsForBackground,
    detectMotionSidecarForBackground,
    refreshTimeSeriesPanel,
  };
}
