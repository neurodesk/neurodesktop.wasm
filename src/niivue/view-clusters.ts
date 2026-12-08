import type { Niivue } from "@niivue/niivue";
import type { IntensityScaling, NiiVueVolumeLike } from "./analysis.ts";
import {
  checkAtlasSpaceCompatibility,
  lookupAtlasLabelAtWorldMm,
  type BackgroundSpaceLike,
  type LoadedLabelAtlas,
} from "./atlas.ts";
import { computeClusterDisplayParams } from "./cluster-export.ts";
import {
  findStatClustersAsync,
  formatClustersCsv,
  type ClusterScanSnapshot,
  type ClusterTableResult,
  type ClusterTailMode,
} from "./clusters.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { renderClustersTablePanel } from "./panels.ts";
import { saveClusterMaskArtifacts } from "./view-bookmarks.ts";
import type { ClusterMaskSaveResult, NiivueLayerSpec } from "./view-types.ts";

export interface ClustersSectionHost {
  nv: Niivue;
  io: NiivueHostIO;
  volumeScaling: Map<string, IntensityScaling>;
  volumeXformCode: Map<string, number>;
  volumeRawHeader: Map<string, Uint8Array>;
  volumeWorkspacePaths: Map<string, string>;
  isDisposed: () => boolean;
  isReady: () => boolean;
  getSelectedLayer: () => number;
  getLoadedAtlas: () => LoadedLabelAtlas | undefined;
  useQFormNotSForm: () => boolean;
  isVisible: () => boolean;
  applyWorldMMWithBounds: (mm: [number, number, number]) => { applied: [number, number, number]; clamped: boolean } | undefined;
  emitLocalMM: (mm: [number, number, number]) => void;
  showBanner: (msg: string, isError?: boolean, autoHideMs?: number) => void;
  syncLayerControls: () => void;
  emitStateChange: () => void;
  addOverlay: (layer: NiivueLayerSpec, opts?: { preserveSelectedLayer?: boolean }) => Promise<void>;
}

export interface ClustersSectionController {
  element: HTMLDivElement;
  getLastClusters: () => ClusterTableResult | undefined;
  reset: () => void;
  renderTable: (res?: ClusterTableResult) => void;
  computeClusters: (opts: {
    threshold: number;
    tailMode?: ClusterTailMode;
    minVoxels?: number;
    maxClusters?: number;
    layerIndex?: number;
    frame?: number;
  }) => Promise<ClusterTableResult | undefined>;
  applyClusterThresholdToDisplay: () => boolean;
  saveClusterMask: (opts?: { addAsOverlay?: boolean }) => Promise<ClusterMaskSaveResult>;
}

/**
 * Self-contained Cluster Explorer panel controller extracted from `view.ts`.
 * Owns the cluster table DOM, generation-guarded async scanning, display thresholding,
 * CSV download, and ranked INT16 NIfTI-1 + BIDS LUT mask export.
 */
export function createClustersSection(host: ClustersSectionHost): ClustersSectionController {
  const {
    nv,
    io,
    volumeScaling,
    volumeXformCode,
    volumeRawHeader,
    volumeWorkspacePaths,
  } = host;

  const clustersWrap = document.createElement("div");
  clustersWrap.className = "nv-ts-wrap";
  clustersWrap.setAttribute("data-testid", "nv-clusters-panel");
  clustersWrap.hidden = true;

  const clustersCtrlRow = document.createElement("div");
  clustersCtrlRow.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;";

  const clustersThreshLabel = document.createElement("label");
  clustersThreshLabel.textContent = "Thresh ";
  const clustersThreshInput = document.createElement("input");
  clustersThreshInput.type = "number";
  clustersThreshInput.step = "any";
  clustersThreshInput.min = "0.0001";
  clustersThreshInput.value = "2.3";
  clustersThreshInput.className = "nv-win-input";
  clustersThreshInput.style.width = "62px";
  clustersThreshInput.setAttribute("aria-label", "Cluster threshold");
  clustersThreshInput.setAttribute("data-testid", "nv-clusters-thresh");
  clustersThreshLabel.append(clustersThreshInput);

  const clustersTailSelect = document.createElement("select");
  clustersTailSelect.className = "nv-select";
  clustersTailSelect.setAttribute("aria-label", "Cluster tail mode");
  clustersTailSelect.setAttribute("data-testid", "nv-clusters-tail");
  clustersTailSelect.append(
    new Option("Two-sided (±)", "two-sided"),
    new Option("Positive (+)", "positive"),
    new Option("Negative (−)", "negative"),
  );

  const clustersMinLabel = document.createElement("label");
  clustersMinLabel.textContent = "Min vox ";
  const clustersMinInput = document.createElement("input");
  clustersMinInput.type = "number";
  clustersMinInput.min = "1";
  clustersMinInput.step = "1";
  clustersMinInput.value = "5";
  clustersMinInput.className = "nv-win-input";
  clustersMinInput.style.width = "54px";
  clustersMinInput.setAttribute("aria-label", "Minimum cluster extent in voxels");
  clustersMinInput.setAttribute("data-testid", "nv-clusters-min-vox");
  clustersMinLabel.append(clustersMinInput);

  const clustersRunBtn = document.createElement("button");
  clustersRunBtn.type = "button";
  clustersRunBtn.className = "nv-btn";
  clustersRunBtn.textContent = "Find Clusters";
  clustersRunBtn.setAttribute("data-testid", "nv-clusters-run");

  const clustersCsvBtn = document.createElement("button");
  clustersCsvBtn.type = "button";
  clustersCsvBtn.className = "nv-btn";
  clustersCsvBtn.textContent = "CSV";
  clustersCsvBtn.title = "Download cluster peak table as RFC-4180 CSV";
  clustersCsvBtn.setAttribute("data-testid", "nv-clusters-csv");
  clustersCsvBtn.disabled = true;

  const clustersApplyBtn = document.createElement("button");
  clustersApplyBtn.type = "button";
  clustersApplyBtn.className = "nv-btn";
  clustersApplyBtn.textContent = "Apply to Display";
  clustersApplyBtn.title =
    "Sync active cluster threshold and tail colormap to the scanned layer (below-threshold transparency applies on overlays)";
  clustersApplyBtn.setAttribute("data-testid", "nv-clusters-apply");
  clustersApplyBtn.disabled = true;

  const clustersSaveMaskBtn = document.createElement("button");
  clustersSaveMaskBtn.type = "button";
  clustersSaveMaskBtn.className = "nv-btn";
  clustersSaveMaskBtn.textContent = "Save Mask";
  clustersSaveMaskBtn.title =
    "Save ranked 1..K INT16 NIfTI-1 cluster parcellation (*_clusters_dseg.nii.gz) + BIDS LUT (*_clusters_dseg.tsv) to /data";
  clustersSaveMaskBtn.setAttribute("data-testid", "nv-clusters-save-mask");
  clustersSaveMaskBtn.disabled = true;

  const clustersOverlayLabel = document.createElement("label");
  clustersOverlayLabel.style.cssText = "display:inline-flex;align-items:center;gap:3px;cursor:pointer;color:#b9c2d3;";
  clustersOverlayLabel.title = "Load the saved cluster mask as a label overlay after saving";
  const clustersOverlayChk = document.createElement("input");
  clustersOverlayChk.type = "checkbox";
  clustersOverlayChk.checked = true;
  clustersOverlayChk.setAttribute("data-testid", "nv-clusters-add-overlay");
  clustersOverlayLabel.append(clustersOverlayChk, "Overlay");

  const clustersSummaryEl = document.createElement("span");
  clustersSummaryEl.className = "nv-ts-header";
  clustersSummaryEl.setAttribute("data-testid", "nv-clusters-summary");
  clustersSummaryEl.textContent = "Set threshold and click Find Clusters (active layer).";

  clustersCtrlRow.append(
    clustersThreshLabel,
    clustersTailSelect,
    clustersMinLabel,
    clustersRunBtn,
    clustersApplyBtn,
    clustersSaveMaskBtn,
    clustersOverlayLabel,
    clustersCsvBtn,
    clustersSummaryEl,
  );
  const clustersTableHost = document.createElement("div");
  clustersTableHost.style.cssText = "max-height:180px;overflow:auto;margin-top:6px;";
  clustersWrap.append(clustersCtrlRow, clustersTableHost);

  let lastClusters: ClusterTableResult | undefined;
  let lastClusterSnapshot: ClusterScanSnapshot | undefined;
  let clustersGen = 0;
  let clustersComputing = false;
  let clustersSaving = false;

  function updateClusterActionButtons(res: ClusterTableResult | undefined): void {
    const hasClusters = Boolean(res && !res.error && res.clusters.length > 0);
    clustersCsvBtn.disabled = !hasClusters;
    clustersApplyBtn.disabled = !hasClusters;
    clustersSaveMaskBtn.disabled = !hasClusters || !io.writeFile || clustersSaving;
  }

  function reset(): void {
    clustersGen++;
    clustersComputing = false;
    lastClusters = undefined;
    lastClusterSnapshot = undefined;
    clustersRunBtn.disabled = false;
    clustersRunBtn.textContent = "Find Clusters";
    updateClusterActionButtons(undefined);
    clustersSummaryEl.textContent = "Set threshold and click Find Clusters (active layer).";
    clustersTableHost.replaceChildren();
  }

  function renderTable(res: ClusterTableResult | undefined = lastClusters): void {
    renderClustersTablePanel(clustersSummaryEl, clustersTableHost, {
      res,
      computing: clustersComputing,
      onUpdateButtons: updateClusterActionButtons,
      onSelectClusterPeak: (rank, peakWorldMm) => {
        const resApply = host.applyWorldMMWithBounds(peakWorldMm);
        if (resApply) {
          host.emitLocalMM(resApply.applied);
          if (resApply.clamped) {
            host.showBanner(
              `Cluster #${rank} peak (${peakWorldMm.map((v) => v.toFixed(1)).join(", ")} mm) lies outside background FOV; crosshair clamped to (${resApply.applied.map((v) => v.toFixed(1)).join(", ")} mm).`,
              false,
              4000,
            );
          }
        }
      },
    });
  }

  async function computeClusters(opts: {
    threshold: number;
    tailMode?: ClusterTailMode;
    minVoxels?: number;
    maxClusters?: number;
    layerIndex?: number;
    frame?: number;
  }): Promise<ClusterTableResult | undefined> {
    if (host.isDisposed() || !host.isReady() || !nv.volumes.length) return undefined;
    const layerIdx = Math.max(0, Math.min(opts.layerIndex ?? host.getSelectedLayer(), nv.volumes.length - 1));
    const vol = nv.volumes[layerIdx] as unknown as (NiiVueVolumeLike & { id: string; name?: string }) | undefined;
    if (!vol) return undefined;

    const volFrame =
      opts.frame ??
      (() => {
        try {
          const f = nv.getFrame4D(vol.id);
          return Number.isFinite(f) ? Math.max(0, Math.floor(f)) : 0;
        } catch {
          return 0;
        }
      })();

    const gen = ++clustersGen;
    clustersComputing = true;
    clustersRunBtn.disabled = true;
    clustersRunBtn.textContent = "Scanning…";
    if (host.isVisible()) renderTable(undefined);

    let resolveAtlasRegion: ((worldMm: [number, number, number]) => string | undefined) | undefined;
    const loadedAtlas = host.getLoadedAtlas();
    if (loadedAtlas) {
      const xform = volumeXformCode.get(vol.id);
      const volWithSpace: BackgroundSpaceLike = xform !== undefined ? { ...vol, effectiveXformCode: xform } : vol;
      const compat = checkAtlasSpaceCompatibility(volWithSpace, loadedAtlas, host.useQFormNotSForm());
      if (compat.ok) {
        const atlasSnap = loadedAtlas;
        resolveAtlasRegion = (mm) => {
          const hit = lookupAtlasLabelAtWorldMm(atlasSnap, mm);
          return hit ? `${hit.name} (#${hit.labelId})` : undefined;
        };
      }
    }

    const scanScaling = volumeScaling.get(vol.id);
    const scanImgRef = vol.img;
    try {
      const result = await findStatClustersAsync(vol, {
        threshold: opts.threshold,
        tailMode: opts.tailMode,
        minVoxels: opts.minVoxels,
        maxClusters: opts.maxClusters,
        frame: volFrame,
        scalingOverride: scanScaling,
        resolveAtlasRegion,
        shouldCancel: () => host.isDisposed() || gen !== clustersGen,
      });
      if (host.isDisposed() || gen !== clustersGen || result.cancelled) return undefined;
      lastClusters = result;
      lastClusterSnapshot = scanImgRef
        ? {
            volumeId: vol.id,
            imgRef: scanImgRef,
            frame: result.frame,
            threshold: result.threshold,
            tailMode: result.tailMode,
            minVoxels: result.minVoxels,
            maxClusters: Math.max(1, opts.maxClusters ?? 200),
            scalingOverride: scanScaling,
          }
        : undefined;
      renderTable(result);
      host.emitStateChange();
      return result;
    } finally {
      if (gen === clustersGen) {
        clustersComputing = false;
        clustersRunBtn.disabled = false;
        clustersRunBtn.textContent = "Find Clusters";
      }
    }
  }

  function applyClusterThresholdToDisplay(): boolean {
    if (host.isDisposed() || !host.isReady() || !lastClusters || lastClusters.error || !lastClusters.clusters.length) {
      return false;
    }
    const volIdx = nv.volumes.findIndex((v) => v.id === lastClusters!.volumeId);
    if (volIdx < 0) {
      host.showBanner("Scanned cluster layer is no longer loaded; re-run Find Clusters.", true, 4000);
      return false;
    }
    const vol = nv.volumes[volIdx] as unknown as NiiVueVolumeLike & {
      id: string;
      colormap?: string;
      colormapNegative?: string;
      cal_min?: number;
      cal_max?: number;
      cal_minNeg?: number;
      cal_maxNeg?: number;
      global_max?: number;
    };
    const params = computeClusterDisplayParams(vol, lastClusters, lastClusterSnapshot?.scalingOverride);
    vol.cal_min = params.calMin;
    vol.cal_max = params.calMax;
    vol.colormapNegative = params.colormapNegative;
    vol.cal_minNeg = params.calMinNeg;
    vol.cal_maxNeg = params.calMaxNeg;
    if (volIdx > 0 && (vol.colormap === "gray" || !vol.colormap) && lastClusters.tailMode !== "negative") {
      vol.colormap = "hot";
    }
    nv.updateGLVolume();
    host.syncLayerControls();
    host.emitStateChange();

    const notes: string[] = [];
    if (volIdx === 0) {
      notes.push("below-threshold transparency applies to overlay layers (layer > 0)");
    }
    const curFrame = Math.max(0, Math.floor(nv.getFrame4D(vol.id) || 0));
    if (curFrame !== lastClusters.frame) {
      notes.push(`clusters were scanned on frame ${lastClusters.frame} (viewing frame ${curFrame})`);
    }
    const noteSuffix = notes.length ? ` (${notes.join("; ")})` : "";
    host.showBanner(
      `Applied ${lastClusters.tailMode} threshold (${lastClusters.threshold}) to ${lastClusters.volumeName}${noteSuffix}.`,
      false,
      4500,
    );
    return true;
  }

  async function saveClusterMask(opts?: { addAsOverlay?: boolean }): Promise<ClusterMaskSaveResult> {
    if (host.isDisposed() || !host.isReady()) throw new Error("Viewer is not ready.");
    if (!io.writeFile) throw new Error("Workspace writeFile bridge is not available.");
    if (clustersSaving) {
      throw new Error("Cluster mask save is already in progress.");
    }
    const clusterSnap = lastClusters;
    const scanSnap = lastClusterSnapshot;
    if (!clusterSnap || clusterSnap.error || !clusterSnap.clusters.length) {
      throw new Error("Run Find Clusters first to produce non-empty clusters.");
    }
    const volIdx = nv.volumes.findIndex((v) => v.id === clusterSnap.volumeId);
    if (volIdx < 0) {
      throw new Error("Scanned cluster layer is no longer loaded; re-run Find Clusters.");
    }
    const vol = nv.volumes[volIdx] as unknown as NiiVueVolumeLike & {
      id: string;
      name?: string;
      hdr?: NiiVueVolumeLike["hdr"] & { qform_code?: number; sform_code?: number };
    };

    clustersSaving = true;
    clustersSaveMaskBtn.disabled = true;
    clustersSaveMaskBtn.textContent = "Saving…";
    try {
      const saved = await saveClusterMaskArtifacts({
        io,
        vol,
        clusterSnap,
        scanSnap,
        rawSourceHeader: volumeRawHeader.get(vol.id),
        srcWsPath: volumeWorkspacePaths.get(vol.id),
      });

      const wantOverlay = opts?.addAsOverlay ?? clustersOverlayChk.checked;
      let addedAsOverlay = false;
      if (wantOverlay && saved.tsvSaved && !host.isDisposed()) {
        await host.addOverlay(
          {
            path: saved.niftiPath,
            colormap: "roi_i256",
            opacity: 0.7,
            cal_min: 0,
            cal_max: Math.max(1, saved.maxLabel),
          },
          { preserveSelectedLayer: true },
        );
        addedAsOverlay = true;
      }

      const warnSuffix = saved.warnings.length ? ` · ${saved.warnings.join("; ")}` : "";
      host.showBanner(
        `Saved cluster mask /data/${saved.niftiPath} (${saved.labeledClusters} label${saved.labeledClusters === 1 ? "" : "s"})${saved.tsvSaved ? ` + ${saved.tsvPath}` : ""}${warnSuffix}`,
        !saved.tsvSaved,
        6000,
      );

      return {
        niftiPath: saved.niftiPath,
        tsvPath: saved.tsvPath,
        labeledClusters: saved.labeledClusters,
        totalClusters: saved.totalClusters,
        truncated: saved.truncated,
        exceedsCohortLabelCap: saved.exceedsCohortLabelCap,
        geometryPreservedFromRawHeader: saved.geometryPreservedFromRawHeader,
        tsvSaved: saved.tsvSaved,
        addedAsOverlay,
        warnings: saved.warnings,
      };
    } finally {
      clustersSaving = false;
      clustersSaveMaskBtn.textContent = "Save Mask";
      updateClusterActionButtons(lastClusters);
    }
  }

  clustersRunBtn.addEventListener("click", () => {
    const threshold = Number(clustersThreshInput.value);
    const minVoxels = Math.max(1, Math.floor(Number(clustersMinInput.value) || 1));
    const tailMode = (clustersTailSelect.value as ClusterTailMode) || "two-sided";
    void computeClusters({ threshold, tailMode, minVoxels });
  });

  clustersApplyBtn.addEventListener("click", () => {
    applyClusterThresholdToDisplay();
  });

  clustersSaveMaskBtn.addEventListener("click", () => {
    void saveClusterMask({ addAsOverlay: clustersOverlayChk.checked }).catch((err) => {
      host.showBanner(`Save cluster mask failed: ${err instanceof Error ? err.message : err}`, true, 5000);
    });
  });

  clustersCsvBtn.addEventListener("click", () => {
    if (!lastClusters || !lastClusters.clusters.length) return;
    const csv = formatClustersCsv(lastClusters);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "clusters.csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  return {
    element: clustersWrap,
    getLastClusters: () => lastClusters,
    reset,
    renderTable,
    computeClusters,
    applyClusterThresholdToDisplay,
    saveClusterMask,
  };
}
