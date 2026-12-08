/**
 * Pure DOM panel renderers and NIfTI header metadata helpers extracted from
 * `src/niivue/view.ts` (ROI stats bar, fMRI QC DVARS section, 3D cluster table,
 * DWI shell badge, Power FD motion QC section, 4D voxel time-series header/SVG,
 * and streaming gzip/NIfTI-1 header metadata extraction).
 */

import {
  computeVoxelTsnr,
  formatMotionScrubConfoundsTsv,
  formatMultiLabelRoiCsv,
  parseRawNiftiScaling,
  renderDvarsSvg,
  renderPowerFdSvg,
  renderTimeSeriesSvg,
  updateDvarsSvgCursor,
  updatePowerFdSvgCursor,
  type GlobalFmriQcResult,
  type IntensityScaling,
  type PowerFdResult,
  type RoiStats,
  type VoxelTimeSeries,
} from "./analysis.ts";
import { parseRawNiftiEffectiveXformCode } from "./atlas.ts";
import type { ClusterTableResult } from "./clusters.ts";
import type { DwiInspectionResult } from "./dwi.ts";

export interface RenderedDvarsKey {
  bgId: string;
  qc: GlobalFmriQcResult;
  svg: SVGSVGElement;
}

export interface RenderedMotionKey {
  bgId: string;
  qc: PowerFdResult;
  svg: SVGSVGElement;
}

export function renderRoiStatsPanel(
  roiStatsEl: HTMLElement,
  opts: {
    allRows: RoiStats[];
    currentPenValue: number;
    bgFrame: number;
    layerTag: string;
    scalingUnverified: boolean;
  },
): void {
  const { allRows, currentPenValue, bgFrame, layerTag, scalingUnverified } = opts;
  roiStatsEl.replaceChildren();
  if (!allRows.length) {
    const lbl = currentPenValue > 0 ? `label ${currentPenValue}` : "any label";
    roiStatsEl.textContent = `ROI (${lbl}${layerTag}, frame ${bgFrame}): no drawn voxels yet`;
    return;
  }

  if (allRows.length === 1) {
    const stats = allRows[0];
    const items = [
      `ROI Label ${stats.label}${layerTag} (frame ${stats.frame})`,
      `voxels: ${stats.voxelCount.toLocaleString()}`,
      `vol: ${stats.volumeMm3.toFixed(2)} mm³`,
    ];
    if (stats.finiteCount > 0) {
      items.push(
        `mean: ${stats.mean.toPrecision(4)}`,
        `SD: ${stats.std.toPrecision(4)}`,
        `range: [${stats.min.toPrecision(4)}, ${stats.max.toPrecision(4)}]`,
      );
      if (stats.finiteCount < stats.voxelCount) {
        items.push(`finite: ${stats.finiteCount}/${stats.voxelCount}`);
      }
      if (scalingUnverified) {
        items.push("scaling unverified");
      }
    } else {
      items.push("no finite intensity values");
    }
    for (const text of items) {
      const span = document.createElement("span");
      span.textContent = text;
      roiStatsEl.append(span);
    }
  } else {
    const wrap = document.createElement("div");
    wrap.style.cssText = "display:flex;flex-direction:column;gap:3px;width:100%;";
    for (const r of allRows) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;font-family:ui-monospace,Menlo,monospace;font-size:11px;";
      row.textContent =
        `Label ${r.label}: ${r.voxelCount} vox (${r.volumeMm3.toFixed(1)} mm³) · ` +
        (r.finiteCount > 0
          ? `mean ${r.mean.toPrecision(4)} ± ${r.std.toPrecision(4)} [${r.min.toPrecision(4)}, ${r.max.toPrecision(4)}]`
          : "no finite values");
      wrap.append(row);
    }
    roiStatsEl.append(wrap);
  }

  const csvBtn = document.createElement("button");
  csvBtn.type = "button";
  csvBtn.className = "nv-btn";
  csvBtn.textContent = "CSV";
  csvBtn.title = "Export drawn ROI table as CSV";
  csvBtn.setAttribute("data-testid", "nv-roi-csv");
  csvBtn.addEventListener("click", () => {
    const csv = formatMultiLabelRoiCsv(allRows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "roi_stats.csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  roiStatsEl.append(csvBtn);
}

export function renderFmriQcPanel(
  tsQcHost: HTMLElement,
  opts: {
    bgId: string;
    bgFrame: number;
    qc: GlobalFmriQcResult | undefined;
    computing: boolean;
    renderedKey: RenderedDvarsKey | undefined;
  },
): RenderedDvarsKey | undefined {
  const { bgId, bgFrame, qc, computing, renderedKey } = opts;
  if (!qc) {
    tsQcHost.replaceChildren();
    tsQcHost.hidden = !computing;
    if (computing) {
      const msg = document.createElement("div");
      msg.className = "nv-ts-header";
      msg.textContent = "Computing global 4D fMRI QC (tSNR & DVARS)…";
      tsQcHost.append(msg);
    }
    return undefined;
  }
  tsQcHost.hidden = false;
  if (qc.error) {
    tsQcHost.replaceChildren();
    const summary = document.createElement("div");
    summary.className = "nv-ts-header";
    summary.textContent = `fMRI QC: ${qc.error}`;
    tsQcHost.append(summary);
    return undefined;
  }
  // Fast hot path: reuse the cached DVARS SVG and move ONLY the cursor line on frame/crosshair updates.
  if (renderedKey && renderedKey.bgId === bgId && renderedKey.qc === qc && tsQcHost.contains(renderedKey.svg)) {
    updateDvarsSvgCursor(renderedKey.svg, qc.frames, bgFrame);
    return renderedKey;
  }
  tsQcHost.replaceChildren();
  const summary = document.createElement("div");
  summary.className = "nv-ts-header";
  const meanStr = Number.isFinite(qc.meanTsnr) ? qc.meanTsnr.toFixed(1) : "n/a";
  const medStr = Number.isFinite(qc.medianTsnr) ? qc.medianTsnr.toFixed(1) : "n/a";
  const dvMedStr = Number.isFinite(qc.dvarsMedian) ? qc.dvarsMedian.toPrecision(3) : "n/a";
  const spikesStr = qc.spikeFrames.length
    ? `${qc.spikeFrames.length} spike(s) [f=${qc.spikeFrames.slice(0, 6).join(",")}${qc.spikeFrames.length > 6 ? "…" : ""}]`
    : "0 spikes";
  summary.textContent = `fMRI QC · Mean tSNR: ${meanStr} (med ${medStr}) · FG: ${qc.foregroundVoxels.toLocaleString()} vox · DVARS med: ${dvMedStr} · ${spikesStr}`;
  const svg = renderDvarsSvg(qc, bgFrame);
  tsQcHost.append(summary, svg);
  return { bgId, qc, svg };
}

export function renderClustersTablePanel(
  clustersSummaryEl: HTMLElement,
  clustersTableHost: HTMLElement,
  opts: {
    res: ClusterTableResult | undefined;
    computing: boolean;
    onUpdateButtons: (res: ClusterTableResult | undefined) => void;
    onSelectClusterPeak: (rank: number, peakWorldMm: [number, number, number]) => void;
  },
): void {
  const { res, computing, onUpdateButtons, onSelectClusterPeak } = opts;
  clustersTableHost.replaceChildren();
  if (!res) {
    onUpdateButtons(undefined);
    clustersSummaryEl.textContent = computing
      ? "Finding 26-connected 3D clusters…"
      : "Set threshold and click Find Clusters (active layer).";
    return;
  }
  if (res.error) {
    onUpdateButtons(undefined);
    clustersSummaryEl.textContent = `Clusters error: ${res.error}`;
    return;
  }
  const tailStr =
    res.tailMode === "two-sided"
      ? `|v| ≥ ${res.threshold}`
      : res.tailMode === "positive"
        ? `v ≥ ${res.threshold}`
        : `v ≤ -${res.threshold}`;
  const truncNote = res.truncated ? ` (showing top ${res.clusters.length} of ${res.totalClusters})` : "";
  clustersSummaryEl.textContent =
    `${res.volumeName} (f=${res.frame}) · ${tailStr}, k ≥ ${res.minVoxels} · ` +
    `${res.totalClusters} cluster(s)${truncNote} · ${res.totalSupraThresholdVoxels.toLocaleString()} supra-thresh vox`;
  onUpdateButtons(res);
  if (res.clusters.length === 0) {
    const empty = document.createElement("div");
    empty.className = "nv-ts-header";
    empty.textContent = "No clusters met the threshold and minimum voxel extent.";
    clustersTableHost.append(empty);
    return;
  }

  const table = document.createElement("table");
  table.setAttribute("data-testid", "nv-clusters-table");
  table.style.cssText = "width:100%;border-collapse:collapse;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;";
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  for (const label of ["#", "Sign", "Voxels", "Vol mm³", "Peak", "Mean", "Peak (mm)", "Atlas"]) {
    const th = document.createElement("th");
    th.textContent = label;
    th.style.cssText = "text-align:left;padding:3px 6px;border-bottom:1px solid #333a4a;color:#9aa3b2;position:sticky;top:0;background:#14171f;";
    hr.append(th);
  }
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (const c of res.clusters) {
    const tr = document.createElement("tr");
    tr.setAttribute("data-cluster-rank", String(c.rank));
    tr.style.cssText = "cursor:pointer;border-bottom:1px solid rgba(255,255,255,0.06);";
    tr.title = `Jump crosshair to peak (${c.peakWorldMm.map((v) => v.toFixed(1)).join(", ")}) mm · native ijk=[${c.peakIjk.join(", ")}]`;
    const cells = [
      String(c.rank),
      c.sign,
      String(c.voxelCount),
      c.volumeMm3.toFixed(1),
      c.peakValue.toFixed(3),
      c.meanValue.toFixed(3),
      `${c.peakWorldMm[0].toFixed(1)}, ${c.peakWorldMm[1].toFixed(1)}, ${c.peakWorldMm[2].toFixed(1)}`,
      c.atlasRegion ?? "—",
    ];
    cells.forEach((text, idx) => {
      const td = document.createElement("td");
      td.textContent = text;
      td.style.cssText = "padding:3px 6px;white-space:nowrap;";
      if (idx === 1) {
        td.style.color = c.sign === "+" ? "#fb923c" : "#60a5fa";
        td.style.fontWeight = "600";
      }
      tr.append(td);
    });
    tr.addEventListener("click", () => {
      onSelectClusterPeak(c.rank, c.peakWorldMm);
    });
    tbody.append(tr);
  }
  table.append(tbody);
  clustersTableHost.append(table);
}

export function renderDwiBadgePanel(
  dwiBadgeEl: HTMLElement,
  dwiInspection: DwiInspectionResult | undefined,
): void {
  dwiBadgeEl.replaceChildren();
  if (!dwiInspection) return;
  const label = document.createElement("span");
  label.textContent = dwiInspection.summaryText;
  if (!dwiInspection.ok) {
    label.style.color = "#f87171";
  } else if (dwiInspection.warnings.length > 0) {
    label.style.color = "#fbbf24";
  }
  const details = [
    ...dwiInspection.shells.map((s) =>
      s.isB0
        ? `b=0 shell: ${s.count} vol(s) (range ${s.minB.toFixed(0)}..${s.maxB.toFixed(0)})`
        : `b=${s.nominalB} shell: ${s.count} vol(s) (mean ${s.meanB.toFixed(1)}, range ${s.minB.toFixed(0)}..${s.maxB.toFixed(0)})`,
    ),
    ...(dwiInspection.bvecLayout ? [`.bvec layout: ${dwiInspection.bvecLayout}`] : []),
    ...dwiInspection.warnings.map((w) => `Warning: ${w}`),
    ...dwiInspection.errors.map((e) => `Error: ${e}`),
  ];
  dwiBadgeEl.title = details.join("\n");
  dwiBadgeEl.append(label);
}

export function renderMotionQcPanel(
  tsMotionHost: HTMLElement,
  opts: {
    bgId: string;
    bgFrame: number;
    motionQc: PowerFdResult | undefined;
    renderedKey: RenderedMotionKey | undefined;
    canWriteFile: boolean;
    savingScrubTsv: boolean;
    bgPath: string | undefined;
    onSaveScrub: (qcSnap: PowerFdResult, bgPathSnap: string | undefined, btn: HTMLButtonElement) => void;
  },
): RenderedMotionKey | undefined {
  const { bgId, bgFrame, motionQc, renderedKey, canWriteFile, savingScrubTsv, bgPath, onSaveScrub } = opts;
  if (!motionQc) {
    tsMotionHost.replaceChildren();
    tsMotionHost.hidden = true;
    return undefined;
  }
  tsMotionHost.hidden = false;
  if (!motionQc.ok || motionQc.frames === 0) {
    tsMotionHost.replaceChildren();
    const summary = document.createElement("div");
    summary.className = "nv-ts-header";
    summary.style.color = "#f87171";
    summary.textContent = motionQc.summaryText;
    if (motionQc.errors.length > 0) summary.title = motionQc.errors.join("\n");
    tsMotionHost.append(summary);
    return undefined;
  }
  if (
    renderedKey &&
    renderedKey.bgId === bgId &&
    renderedKey.qc === motionQc &&
    tsMotionHost.contains(renderedKey.svg)
  ) {
    updatePowerFdSvgCursor(renderedKey.svg, motionQc.frames, bgFrame);
    return renderedKey;
  }
  tsMotionHost.replaceChildren();
  const headerRow = document.createElement("div");
  headerRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;";
  const summary = document.createElement("div");
  summary.className = "nv-ts-header";
  summary.setAttribute("data-testid", "nv-motion-fd-summary");
  summary.textContent = motionQc.summaryText;
  if (motionQc.warnings.length > 0) {
    summary.style.color = "#fbbf24";
    summary.title = [
      ...(motionQc.sourcePath ? [`Source: /data/${motionQc.sourcePath}`] : []),
      ...motionQc.warnings.map((w) => `Warning: ${w}`),
    ].join("\n");
  } else if (motionQc.sourcePath) {
    summary.title = `Source: /data/${motionQc.sourcePath}`;
  }
  headerRow.append(summary);

  if (canWriteFile) {
    const saveScrubBtn = document.createElement("button");
    saveScrubBtn.type = "button";
    saveScrubBtn.className = "nv-btn";
    saveScrubBtn.setAttribute("data-testid", "nv-motion-save-scrub");
    saveScrubBtn.textContent = "Save Scrub TSV";
    saveScrubBtn.disabled = motionQc.frameCountMismatch || savingScrubTsv;
    saveScrubBtn.title = motionQc.frameCountMismatch
      ? "Disabled: motion row count disagrees with NIfTI frame count"
      : `Save BIDS scrub confounds TSV (FD > ${motionQc.scrubThresholdMm} mm + non-finite FD frames flagged as motion_outlierXX)`;
    const qcSnap = motionQc;
    const bgPathSnap = bgPath;
    saveScrubBtn.addEventListener("click", () => {
      onSaveScrub(qcSnap, bgPathSnap, saveScrubBtn);
    });
    headerRow.append(saveScrubBtn);
  }

  const svg = renderPowerFdSvg(motionQc, bgFrame);
  tsMotionHost.append(headerRow, svg);
  return { bgId, qc: motionQc, svg };
}

export function buildMotionScrubExport(
  qcSnap: PowerFdResult,
  bgPathSnap: string | undefined,
): { dir: string; desired: string; exported: ReturnType<typeof formatMotionScrubConfoundsTsv> } {
  const exported = formatMotionScrubConfoundsTsv(qcSnap);
  const base = bgPathSnap || qcSnap.sourcePath || "bold";
  const slash = base.lastIndexOf("/");
  const dir = slash >= 0 ? base.slice(0, slash) : "";
  const stem = (slash >= 0 ? base.slice(slash + 1) : base)
    .replace(/(\.nii(\.gz)?|_desc-confounds_(timeseries|regressors)\.tsv|\.par|\.txt)$/i, "") || "bold";
  // Distinct filename so deriveMotionSidecarCandidates NEVER rediscovers it as an input!
  const desired = `${stem}_desc-motion_scrub.tsv`;
  return { dir, desired, exported };
}

export function renderTimeSeriesPlotPanel(
  tsHeader: HTMLElement,
  tsPlotHost: HTMLElement,
  opts: {
    series: VoxelTimeSeries;
    bgFrame: number;
    bgNamePrefix: string;
    scalingUnverified: boolean;
  },
): void {
  const { series, bgFrame, bgNamePrefix, scalingUnverified } = opts;
  const curVal = series.values[Math.max(0, Math.min(bgFrame, series.values.length - 1))];
  const valStr = Number.isFinite(curVal) ? curVal.toPrecision(5) : "NaN";
  const timeStr = series.trSec !== undefined ? ` (${(bgFrame * series.trSec).toFixed(2)} s)` : "";
  const tsnr = computeVoxelTsnr(series);
  const tsnrStr = Number.isFinite(tsnr.tsnr) ? ` · tSNR: ${tsnr.tsnr.toFixed(1)}` : " · tSNR: n/a";
  const unverifiedNote = scalingUnverified ? " · scaling unverified" : "";
  tsHeader.textContent = `${bgNamePrefix}Voxel [${series.vox.join(", ")}] · Frame ${bgFrame}/${series.frames - 1}${timeStr} · Signal: ${valStr}${tsnrStr}${unverifiedNote}`;
  tsPlotHost.append(renderTimeSeriesSvg(series, bgFrame));
}

export async function readGzipHeaderBytes(
  source: ReadableStream<Uint8Array<ArrayBuffer>>,
): Promise<Uint8Array | undefined> {
  if (typeof DecompressionStream === "undefined") return undefined;
  const reader = source.pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < 540) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // Ignore trailing truncation/abort errors once we have >= 348 uncompressed header bytes.
  } finally {
    try { await reader.cancel(); } catch {}
  }
  if (total < 348) return undefined;
  const head = new Uint8Array(Math.min(total, 540));
  let offset = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, head.byteLength - offset);
    head.set(c.subarray(0, take), offset);
    offset += take;
    if (offset >= head.byteLength) break;
  }
  return head;
}

function isBlobLike(input: Uint8Array | Blob): input is Blob {
  return (
    !ArrayBuffer.isView(input) &&
    typeof (input as Blob).slice === "function" &&
    typeof (input as Blob).arrayBuffer === "function"
  );
}

export async function extractNiftiMetadata(
  input: Uint8Array | Blob,
  useQFormNotSForm: boolean,
): Promise<{ scaling?: IntensityScaling; effectiveXformCode?: number; rawHeader348?: Uint8Array }> {
  try {
    let head: Uint8Array | undefined;
    if (isBlobLike(input)) {
      const magic = new Uint8Array(await input.slice(0, Math.min(2, input.size)).arrayBuffer());
      if (magic.byteLength >= 2 && magic[0] === 0x1f && magic[1] === 0x8b) {
        head = await readGzipHeaderBytes(input.stream() as unknown as ReadableStream<Uint8Array<ArrayBuffer>>);
      } else {
        head = new Uint8Array(await input.slice(0, Math.min(input.size, 540)).arrayBuffer());
      }
    } else if (input.byteLength >= 2 && input[0] === 0x1f && input[1] === 0x8b) {
      // Stream 16 KiB slices through DecompressionStream until 540 uncompressed header bytes
      // are produced — handles arbitrarily large RFC 1952 gzip headers with no fixed size cap
      // and without copying or decompressing the full volume.
      let pos = 0;
      const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull(controller) {
          if (pos >= input.byteLength) {
            controller.close();
            return;
          }
          const end = Math.min(pos + 16384, input.byteLength);
          const slice = new Uint8Array(end - pos);
          slice.set(input.subarray(pos, end));
          pos = end;
          controller.enqueue(slice);
        },
      });
      head = await readGzipHeaderBytes(source);
    } else {
      head = input.subarray(0, Math.min(input.byteLength, 540));
    }
    if (!head) return {};
    // Copy 348-byte NIfTI-1 header into an independent ArrayBuffer so the full volume buffer can be GC'd.
    let rawHeader348: Uint8Array | undefined;
    if (head.byteLength >= 348) {
      const dv = new DataView(head.buffer, head.byteOffset, 4);
      if (dv.getInt32(0, true) === 348 || dv.getInt32(0, false) === 348) {
        rawHeader348 = head.slice(0, 348);
      }
    }
    return {
      scaling: parseRawNiftiScaling(head),
      effectiveXformCode: parseRawNiftiEffectiveXformCode(head, useQFormNotSForm),
      rawHeader348,
    };
  } catch {
    return {};
  }
}
