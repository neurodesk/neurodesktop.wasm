/**
 * Stateless 2D canvas renderers for the Neurodesk EEG Viewer:
 *  - Multichannel EEG traces (decimated min/max envelope + direct polyline,
 *    BAD_* artifact shading, file/BIDS event markers, bad-channel styling)
 *  - Welch PSD with canonical δ/θ/α/β/γ band shading
 *  - STFT spectrogram heatmap + Inferno colorbar
 *  - Band-power scalp topomap + Inferno colorbar
 *  - Event-locked ERP waveform (A, optional B, A-B difference) + side scalp topomap
 *  - Event-related spectral perturbation (ERSP) heatmap + diverging colorbar
 */

import {
  intervalOverlapsBad,
  isBadEventLabel,
  type BadTimeInterval,
  type ChannelDerivation,
  type ErpDifferenceResult,
  type ErpResult,
  type ErpTopomapGridResult,
  type ErspResult,
  type StftSpectrogramResult,
  type TopomapGridResult,
  type WelchPsdResult,
} from "./eeg-dsp.ts";
import type { EegSegment } from "./eeg-parsers.ts";

export interface DisplayMarker {
  onsetSec: number;
  durationSec: number;
  label: string;
  source: "file" | "bids";
}

export const FREQ_BANDS: { name: string; lo: number; hi: number; color: string }[] = [
  { name: "δ", lo: 0.5, hi: 4, color: "rgba(90, 169, 255, 0.14)" },
  { name: "θ", lo: 4, hi: 8, color: "rgba(76, 195, 138, 0.14)" },
  { name: "α", lo: 8, hi: 13, color: "rgba(245, 196, 107, 0.18)" },
  { name: "β", lo: 13, hi: 30, color: "rgba(186, 128, 255, 0.14)" },
  { name: "γ", lo: 30, hi: 80, color: "rgba(255, 107, 107, 0.12)" },
];

/** Perceptually smooth Inferno-like RGB ramp for STFT & Topomap rendering (t in [0, 1]). */
export function heatColorRgb(t: number): [number, number, number] {
  const c = Math.max(0, Math.min(1, t));
  if (c < 0.25) {
    const u = c / 0.25;
    return [Math.round(16 + u * 72), Math.round(12 + u * 16), Math.round(48 + u * 86)];
  }
  if (c < 0.5) {
    const u = (c - 0.25) / 0.25;
    return [Math.round(88 + u * 102), Math.round(28 + u * 28), Math.round(134 - u * 30)];
  }
  if (c < 0.75) {
    const u = (c - 0.5) / 0.25;
    return [Math.round(190 + u * 55), Math.round(56 + u * 88), Math.round(104 - u * 72)];
  }
  const u = (c - 0.75) / 0.25;
  return [Math.round(245 + u * 10), Math.round(144 + u * 104), Math.round(32 + u * 138)];
}

/** Symmetric diverging blue (-1) -> neutral white (0) -> red (+1) RGB ramp for signed ERP scalp topomaps and ERSP. */
export function divergingColorRgb(u: number): [number, number, number] {
  const c = Math.max(-1, Math.min(1, u));
  if (c < 0) {
    const t = -c;
    return [
      Math.round(242 - t * (242 - 37)),
      Math.round(245 - t * (245 - 99)),
      Math.round(250 - t * (250 - 235)),
    ];
  }
  const t = c;
  return [
    Math.round(242 - t * (242 - 220)),
    Math.round(245 - t * (245 - 38)),
    Math.round(250 - t * (250 - 38)),
  ];
}

function setupCanvas(
  canvas: HTMLCanvasElement,
  minH: number,
): { ctx: CanvasRenderingContext2D; cssW: number; cssH: number } | undefined {
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(200, Math.floor(rect.width));
  const cssH = Math.max(minH, Math.floor(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(cssW * dpr);
  canvas.height = Math.floor(cssH * dpr);

  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#111318";
  ctx.fillRect(0, 0, cssW, cssH);
  return { ctx, cssW, cssH };
}

export function renderErspCanvas(
  canvas: HTMLCanvasElement,
  ersp: ErspResult | undefined,
): void {
  const surface = setupCanvas(canvas, 100);
  if (!surface) return;
  const { ctx, cssW, cssH } = surface;

  if (!ersp || !ersp.available || ersp.nCols < 2 || ersp.nFreqs < 2) {
    ctx.fillStyle = "#9aa1ad";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(ersp?.reason ?? "No ERSP available.", cssW / 2, cssH / 2);
    return;
  }

  const padLeft = 48;
  const padRight = 56;
  const padTop = 10;
  const padBottom = 22;
  const plotW = Math.max(40, cssW - padLeft - padRight);
  const plotH = Math.max(40, cssH - padTop - padBottom);
  const absMax = Math.max(3, Math.min(18, Math.max(Math.abs(ersp.minDb), Math.abs(ersp.maxDb))));
  const colW = plotW / ersp.nCols;
  const binH = plotH / ersp.nFreqs;

  for (let c = 0; c < ersp.nCols; c++) {
    const x = padLeft + c * colW;
    const base = c * ersp.nFreqs;
    for (let f = 0; f < ersp.nFreqs; f++) {
      const db = ersp.erspDbGrid[base + f];
      if (!Number.isFinite(db)) continue;
      const [r, g, b] = divergingColorRgb(db / absMax);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      const y = padTop + plotH - (f + 1) * binH;
      ctx.fillRect(x, y, Math.ceil(colW) + 0.5, Math.ceil(binH) + 0.5);
    }
  }

  // Stimulus t=0 vertical line
  const tMin = ersp.timesMs[0];
  const tMax = ersp.timesMs[ersp.nCols - 1];
  const tSpan = Math.max(1e-6, tMax - tMin);
  const x0 = padLeft + ((0 - tMin) / tSpan) * plotW;
  if (x0 >= padLeft && x0 <= padLeft + plotW) {
    ctx.strokeStyle = "#f59e0b";
    ctx.lineWidth = 1.2;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x0, padTop);
    ctx.lineTo(x0, padTop + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Min reliable frequency (2 / windowSec) dashed line
  const fMax = ersp.freqsHz[ersp.nFreqs - 1] || 1;
  if (ersp.minReliableFreqHz > 0 && ersp.minReliableFreqHz < fMax) {
    const yRel = padTop + plotH * (1 - ersp.minReliableFreqHz / fMax);
    ctx.strokeStyle = "rgba(255,255,255,0.45)";
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(padLeft, yRel);
    ctx.lineTo(padLeft + plotW, yRel);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.strokeStyle = "#2c313b";
  ctx.strokeRect(padLeft, padTop, plotW, plotH);

  // Axes labels
  ctx.fillStyle = "#9aa1ad";
  ctx.font = "9px ui-monospace, Menlo, monospace";
  ctx.textAlign = "right";
  ctx.fillText(`${fMax.toFixed(0)} Hz`, padLeft - 4, padTop + 8);
  ctx.fillText(`${(fMax * 0.5).toFixed(0)} Hz`, padLeft - 4, padTop + plotH * 0.5 + 3);
  ctx.fillText("0 Hz", padLeft - 4, padTop + plotH);

  ctx.textAlign = "left";
  ctx.fillText(`${tMin.toFixed(0)}ms`, padLeft, padTop + plotH + 14);
  ctx.textAlign = "center";
  if (x0 >= padLeft + 24 && x0 <= padLeft + plotW - 24) {
    ctx.fillStyle = "#f59e0b";
    ctx.fillText("0ms", x0, padTop + plotH + 14);
  }
  ctx.fillStyle = "#9aa1ad";
  ctx.textAlign = "right";
  ctx.fillText(`+${tMax.toFixed(0)}ms`, padLeft + plotW, padTop + plotH + 14);

  // Diverging colorbar (+absMax / 0 / -absMax dB)
  const barX = padLeft + plotW + 10;
  const barW = 10;
  for (let py = 0; py < plotH; py++) {
    const u = 1 - (2 * py) / Math.max(1, plotH - 1);
    const [r, g, b] = divergingColorRgb(u);
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.fillRect(barX, padTop + py, barW, 1.5);
  }
  ctx.fillStyle = "#cfd5e0";
  ctx.textAlign = "left";
  ctx.fillText(`+${absMax.toFixed(0)}dB`, barX + barW + 4, padTop + 8);
  ctx.fillText("0", barX + barW + 4, padTop + plotH * 0.5 + 3);
  ctx.fillText(`-${absMax.toFixed(0)}dB`, barX + barW + 4, padTop + plotH);
}

export interface ErpCanvasParams {
  erpA: ErpResult | undefined;
  erpB: ErpResult | undefined;
  erpDiff: ErpDifferenceResult | undefined;
  trialTypeA: string;
  trialTypeB: string;
  topoEnabled: boolean;
  topoLatencyMs: number;
  erpTopomap: ErpTopomapGridResult | undefined;
}

export function renderErpCanvas(
  canvas: HTMLCanvasElement,
  params: ErpCanvasParams,
): void {
  const surface = setupCanvas(canvas, 100);
  if (!surface) return;
  const { ctx, cssW, cssH } = surface;

  const { erpA, erpB, erpDiff } = params;
  const primary = erpA?.available ? erpA : (erpB?.available ? erpB : undefined);
  if (!primary || primary.timesMs.length < 3) {
    ctx.fillStyle = "#9aa1ad";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(erpA?.reason ?? erpB?.reason ?? "No event-locked ERP available.", cssW / 2, cssH / 2);
    return;
  }

  const padLeft = 52;
  const showSideTopo = params.topoEnabled && cssW >= 340;
  const topoPanelW = showSideTopo ? Math.max(150, Math.floor(cssW * 0.34)) : 0;
  const padRight = showSideTopo ? topoPanelW + 14 : 16;
  const padTop = 12;
  const padBottom = 22;
  const plotW = Math.max(40, cssW - padLeft - padRight);
  const plotH = Math.max(40, cssH - padTop - padBottom);

  const tMin = primary.timesMs[0];
  const tMax = primary.timesMs[primary.timesMs.length - 1];
  const tSpan = Math.max(1, tMax - tMin);

  let yMin = 0;
  let yMax = 0;
  const extendY = (meanUv: Float64Array, semUv: Float64Array) => {
    for (let i = 0; i < meanUv.length; i++) {
      const lo = meanUv[i] - semUv[i];
      const hi = meanUv[i] + semUv[i];
      if (lo < yMin) yMin = lo;
      if (hi > yMax) yMax = hi;
    }
  };
  if (erpA?.available) extendY(erpA.meanUv, erpA.semUv);
  if (erpB?.available) extendY(erpB.meanUv, erpB.semUv);
  if (erpDiff?.available) extendY(erpDiff.meanUv, erpDiff.semUv);
  const maxAbs = Math.max(1, Math.abs(yMin), Math.abs(yMax)) * 1.15;
  const mapX = (ms: number) => padLeft + ((ms - tMin) / tSpan) * plotW;
  const mapY = (uv: number) => padTop + plotH * 0.5 - (uv / maxAbs) * (plotH * 0.5);

  // Baseline region shading [-pre, 0]
  const xZero = mapX(0);
  ctx.fillStyle = "rgba(90, 169, 255, 0.08)";
  ctx.fillRect(padLeft, padTop, Math.max(0, xZero - padLeft), plotH);

  // Zero axes
  ctx.strokeStyle = "#2b3140";
  ctx.lineWidth = 1;
  const yZero = mapY(0);
  ctx.beginPath();
  ctx.moveTo(padLeft, yZero);
  ctx.lineTo(padLeft + plotW, yZero);
  ctx.stroke();

  ctx.strokeStyle = "#f5c46b";
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(xZero, padTop);
  ctx.lineTo(xZero, padTop + plotH);
  ctx.stroke();
  ctx.setLineDash([]);

  const drawBandAndLine = (
    timesMs: Float64Array,
    meanUv: Float64Array,
    semUv: Float64Array,
    fillColor: string,
    strokeColor: string,
    peakMs: number,
    peakUv: number,
    peakColor: string,
    dashed = false,
  ) => {
    if (fillColor) {
      ctx.fillStyle = fillColor;
      ctx.beginPath();
      for (let i = 0; i < timesMs.length; i++) {
        const x = mapX(timesMs[i]);
        const y = mapY(meanUv[i] + semUv[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      for (let i = timesMs.length - 1; i >= 0; i--) {
        ctx.lineTo(mapX(timesMs[i]), mapY(meanUv[i] - semUv[i]));
      }
      ctx.closePath();
      ctx.fill();
    }

    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = dashed ? 1.4 : 1.6;
    ctx.setLineDash(dashed ? [5, 3] : []);
    ctx.beginPath();
    for (let i = 0; i < timesMs.length; i++) {
      const x = mapX(timesMs[i]);
      const y = mapY(meanUv[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = peakColor;
    ctx.beginPath();
    ctx.arc(mapX(peakMs), mapY(peakUv), 3.2, 0, Math.PI * 2);
    ctx.fill();
  };

  if (erpA?.available) {
    drawBandAndLine(
      erpA.timesMs,
      erpA.meanUv,
      erpA.semUv,
      "rgba(90, 169, 255, 0.22)",
      "#5aa9ff",
      erpA.peakLatencyMs,
      erpA.peakAmplitudeUv,
      "#ff8f5a",
    );
  }
  if (erpB?.available) {
    drawBandAndLine(
      erpB.timesMs,
      erpB.meanUv,
      erpB.semUv,
      "rgba(52, 211, 153, 0.18)",
      "#34d399",
      erpB.peakLatencyMs,
      erpB.peakAmplitudeUv,
      "#34d399",
    );
  }
  if (erpDiff?.available) {
    drawBandAndLine(
      erpDiff.timesMs,
      erpDiff.meanUv,
      erpDiff.semUv,
      "",
      "#c084fc",
      erpDiff.peakLatencyMs,
      erpDiff.peakAmplitudeUv,
      "#c084fc",
      true,
    );
  }

  // Compact legend when comparing two conditions
  if (erpB) {
    const items: [string, string][] = [
      [`A: ${params.trialTypeA}`, "#5aa9ff"],
      [`B: ${params.trialTypeB}`, "#34d399"],
      ...(erpDiff?.available ? [["A−B", "#c084fc"] as [string, string]] : []),
    ];
    ctx.font = "9px ui-monospace, Menlo, monospace";
    ctx.textAlign = "right";
    let ly = padTop + 10;
    for (const [text, color] of items) {
      ctx.fillStyle = color;
      ctx.fillText(text, padLeft + plotW - 4, ly);
      ly += 11;
    }
  }

  // Axis ticks
  ctx.fillStyle = "#8a92a0";
  ctx.font = "9px ui-monospace, Menlo, monospace";
  ctx.textAlign = "right";
  ctx.fillText(`+${maxAbs.toFixed(0)}µV`, padLeft - 4, padTop + 8);
  ctx.fillText("0", padLeft - 4, yZero + 3);
  ctx.fillText(`-${maxAbs.toFixed(0)}µV`, padLeft - 4, padTop + plotH);

  ctx.textAlign = "center";
  for (const ms of [-200, 0, 200, 400, 600, 800]) {
    if (ms < tMin - 1 || ms > tMax + 1) continue;
    ctx.fillText(`${ms}ms`, mapX(ms), padTop + plotH + 14);
  }

  if (showSideTopo) {
    // Draw vertical latency cursor on ERP waveform
    const xLat = mapX(params.topoLatencyMs);
    if (xLat >= padLeft && xLat <= padLeft + plotW) {
      ctx.strokeStyle = "#f43f5e";
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 2]);
      ctx.beginPath();
      ctx.moveTo(xLat, padTop);
      ctx.lineTo(xLat, padTop + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const panelX = cssW - topoPanelW;
    ctx.strokeStyle = "#262b35";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(panelX, 4);
    ctx.lineTo(panelX, cssH - 4);
    ctx.stroke();

    const topo = params.erpTopomap;
    if (!topo || !topo.available) {
      ctx.fillStyle = "#9aa1ad";
      ctx.font = "10px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(
        (topo?.reason ?? "ERP Topomap unavailable").slice(0, 42),
        panelX + topoPanelW * 0.5,
        cssH * 0.5,
      );
    } else {
      const radius = Math.max(28, Math.min(cssH * 0.36, (topoPanelW - 42) * 0.44));
      const cx = panelX + (topoPanelW - 34) * 0.5;
      const cy = cssH * 0.52;
      const cell = (2 * radius) / topo.gridSize;
      for (let r = 0; r < topo.gridSize; r++) {
        for (let c = 0; c < topo.gridSize; c++) {
          const v = topo.valuesUv[r * topo.gridSize + c];
          if (!Number.isFinite(v)) continue;
          const [red, grn, blu] = divergingColorRgb(v / topo.maxAbsUv);
          ctx.fillStyle = `rgb(${red},${grn},${blu})`;
          ctx.fillRect(cx - radius + c * cell, cy - radius + r * cell, Math.ceil(cell) + 0.5, Math.ceil(cell) + 0.5);
        }
      }
      ctx.strokeStyle = "#cfd5e0";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
      // Nose
      ctx.beginPath();
      ctx.moveTo(cx - radius * 0.14, cy - radius * 0.99);
      ctx.lineTo(cx, cy - radius * 1.13);
      ctx.lineTo(cx + radius * 0.14, cy - radius * 0.99);
      ctx.stroke();
      // Electrodes
      ctx.font = "8px ui-monospace, Menlo, monospace";
      ctx.textAlign = "center";
      for (const el of topo.electrodes) {
        const ex = cx + el.x * radius;
        const ey = cy - el.y * radius;
        ctx.fillStyle = "#111318";
        ctx.beginPath();
        ctx.arc(ex, ey, 2.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#0f172a";
        ctx.fillText(el.label, ex, ey - 3.5);
      }
      // Symmetric diverging colorbar (+max / 0 / -max µV)
      const barX = panelX + topoPanelW - 28;
      const barTop = cy - radius;
      const barH = radius * 2;
      const barW = 7;
      for (let py = 0; py < barH; py++) {
        const u = 1 - (2 * py) / Math.max(1, barH - 1);
        const [r, g, b] = divergingColorRgb(u);
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(barX, barTop + py, barW, 1.5);
      }
      ctx.fillStyle = "#cfd5e0";
      ctx.font = "8px ui-monospace, Menlo, monospace";
      ctx.textAlign = "left";
      ctx.fillText(`+${topo.maxAbsUv.toFixed(1)}`, barX + barW + 2, barTop + 6);
      ctx.fillText("0", barX + barW + 2, cy + 3);
      ctx.fillText(`-${topo.maxAbsUv.toFixed(1)}`, barX + barW + 2, barTop + barH);

      ctx.textAlign = "center";
      ctx.fillStyle = "#9aa1ad";
      ctx.fillText(
        `${topo.conditionLabel} @ ${Math.round(topo.latencyMs)}ms (n=${topo.acceptedEpochs}, ±µV)`,
        panelX + topoPanelW * 0.5,
        cssH - 6,
      );
    }
  }
}

export function renderStftCanvas(
  canvas: HTMLCanvasElement,
  stft: StftSpectrogramResult | undefined,
  startSec: number,
  windowSec: number,
): void {
  const surface = setupCanvas(canvas, 100);
  if (!surface) return;
  const { ctx, cssW, cssH } = surface;

  if (!stft || stft.insufficientData || stft.nCols < 1 || stft.nFreqs < 2) {
    ctx.fillStyle = "#9aa1ad";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(stft?.reason ?? "No STFT spectrogram available.", cssW / 2, cssH / 2);
    return;
  }

  const padLeft = 48;
  const padRight = 54;
  const padTop = 10;
  const padBottom = 22;
  const plotW = Math.max(40, cssW - padLeft - padRight);
  const plotH = Math.max(40, cssH - padTop - padBottom);
  const span = Math.max(6, stft.maxDb - stft.minDb);
  const colW = plotW / stft.nCols;
  const binH = plotH / stft.nFreqs;

  for (let c = 0; c < stft.nCols; c++) {
    if (!stft.validCols[c]) continue;
    const x = padLeft + c * colW;
    const base = c * stft.nFreqs;
    for (let f = 0; f < stft.nFreqs; f++) {
      const db = stft.dbGrid[base + f];
      if (!Number.isFinite(db)) continue;
      const t = (db - stft.minDb) / span;
      const [r, g, b] = heatColorRgb(t);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      const y = padTop + plotH - (f + 1) * binH;
      ctx.fillRect(x, y, Math.ceil(colW) + 0.5, Math.ceil(binH) + 0.5);
    }
  }

  // Frequency & time axes
  ctx.fillStyle = "#8a92a0";
  ctx.font = "9px ui-monospace, Menlo, monospace";
  const maxF = stft.freqsHz[stft.nFreqs - 1] ?? 0;
  for (let k = 0; k <= 4; k++) {
    const f = (k / 4) * maxF;
    const y = padTop + plotH - (k / 4) * plotH;
    ctx.textAlign = "right";
    ctx.fillText(`${f.toFixed(0)}Hz`, padLeft - 5, y + 3);
  }
  for (let k = 0; k <= 4; k++) {
    const tSec = startSec + (k / 4) * windowSec;
    const x = padLeft + (k / 4) * plotW;
    ctx.textAlign = "center";
    ctx.fillText(`${tSec.toFixed(1)}s`, x, padTop + plotH + 14);
  }

  // Colorbar
  const barX = padLeft + plotW + 10;
  const barW = 10;
  for (let py = 0; py < plotH; py++) {
    const t = 1 - py / Math.max(1, plotH - 1);
    const [r, g, b] = heatColorRgb(t);
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.fillRect(barX, padTop + py, barW, 1.5);
  }
  ctx.fillStyle = "#cfd5e0";
  ctx.textAlign = "left";
  ctx.fillText(`${stft.maxDb.toFixed(0)}`, barX + barW + 4, padTop + 8);
  ctx.fillText(`${stft.minDb.toFixed(0)}`, barX + barW + 4, padTop + plotH);
}

export function renderBandTopomapCanvas(
  canvas: HTMLCanvasElement,
  topo: TopomapGridResult | undefined,
): void {
  const surface = setupCanvas(canvas, 110);
  if (!surface) return;
  const { ctx, cssW, cssH } = surface;

  if (!topo || !topo.available) {
    ctx.fillStyle = "#9aa1ad";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(topo?.reason ?? "Topomap unavailable.", cssW / 2, cssH / 2);
    return;
  }

  const radius = Math.max(36, Math.min(cssH * 0.41, cssW * 0.34));
  const cx = cssW * 0.44;
  const cy = cssH * 0.54;
  const span = Math.max(1e-6, topo.maxDb - topo.minDb);
  const cell = (2 * radius) / topo.gridSize;

  // Interpolated scalp grid inside unit circle
  for (let r = 0; r < topo.gridSize; r++) {
    for (let c = 0; c < topo.gridSize; c++) {
      const v = topo.valuesDb[r * topo.gridSize + c];
      if (!Number.isFinite(v)) continue;
      const [red, grn, blu] = heatColorRgb((v - topo.minDb) / span);
      ctx.fillStyle = `rgb(${red},${grn},${blu})`;
      ctx.fillRect(cx - radius + c * cell, cy - radius + r * cell, Math.ceil(cell) + 0.5, Math.ceil(cell) + 0.5);
    }
  }

  // Head outline, nose (anterior), L/R ears
  ctx.strokeStyle = "#cfd5e0";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(cx - radius * 0.14, cy - radius * 0.99);
  ctx.lineTo(cx, cy - radius * 1.15);
  ctx.lineTo(cx + radius * 0.14, cy - radius * 0.99);
  ctx.stroke();

  ctx.fillStyle = "#cfd5e0";
  ctx.font = "10px system-ui, sans-serif";
  ctx.textAlign = "right";
  ctx.fillText("L", cx - radius - 8, cy + 4);
  ctx.textAlign = "left";
  ctx.fillText("R", cx + radius + 8, cy + 4);

  // Electrode markers
  ctx.font = "9px ui-monospace, Menlo, monospace";
  ctx.textAlign = "center";
  for (const el of topo.electrodes) {
    const ex = cx + el.x * radius;
    const ey = cy - el.y * radius;
    ctx.fillStyle = "#111318";
    ctx.beginPath();
    ctx.arc(ex, ey, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = "#ffffff";
    ctx.fillText(el.canonical, ex, ey - 5);
  }

  // Colorbar on right
  const barX = cx + radius + 34;
  const barTop = cy - radius * 0.8;
  const barH = radius * 1.6;
  const barW = 10;
  for (let py = 0; py < barH; py++) {
    const t = 1 - py / Math.max(1, barH - 1);
    const [r, g, b] = heatColorRgb(t);
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.fillRect(barX, barTop + py, barW, 1.5);
  }
  ctx.fillStyle = "#cfd5e0";
  ctx.textAlign = "left";
  ctx.fillText(`${topo.maxDb.toFixed(1)} dB`, barX + barW + 5, barTop + 8);
  ctx.fillText(`${topo.minDb.toFixed(1)} dB`, barX + barW + 5, barTop + barH);
  ctx.fillStyle = "#8a92a0";
  ctx.fillText("µV² (linear→dB)", barX, barTop + barH + 14);
}

export function renderWelchPsdCanvas(
  canvas: HTMLCanvasElement,
  psd: WelchPsdResult | undefined,
): void {
  const surface = setupCanvas(canvas, 100);
  if (!surface) return;
  const { ctx, cssW, cssH } = surface;

  if (!psd || psd.insufficientData || psd.freqs.length < 2) {
    ctx.fillStyle = "#9aa1ad";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(psd?.reason ?? "No PSD available for current selection.", cssW / 2, cssH / 2);
    return;
  }

  const padLeft = 48;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 22;
  const plotW = Math.max(40, cssW - padLeft - padRight);
  const plotH = Math.max(40, cssH - padTop - padBottom);
  const maxFreq = Math.min(80, psd.fs / 2);

  // Draw frequency band backgrounds clipped to [0, maxFreq]
  for (const band of FREQ_BANDS) {
    if (band.lo >= maxFreq) continue;
    const hi = Math.min(band.hi, maxFreq);
    const x0 = padLeft + (band.lo / maxFreq) * plotW;
    const x1 = padLeft + (hi / maxFreq) * plotW;
    ctx.fillStyle = band.color;
    ctx.fillRect(x0, padTop, Math.max(1, x1 - x0), plotH);
    ctx.fillStyle = "#cfd5e0";
    ctx.font = "10px system-ui, sans-serif";
    ctx.textAlign = "center";
    if (x1 - x0 >= 14) ctx.fillText(band.name, (x0 + x1) / 2, padTop + 10);
  }

  // Y range in dB
  let minDb = Infinity;
  let maxDb = -Infinity;
  for (let i = 1; i < psd.freqs.length; i++) {
    if (psd.freqs[i] > maxFreq) break;
    const v = psd.db[i];
    if (v < minDb) minDb = v;
    if (v > maxDb) maxDb = v;
  }
  if (!Number.isFinite(minDb) || !Number.isFinite(maxDb)) {
    minDb = -40;
    maxDb = 40;
  }
  const yMax = Math.ceil(maxDb / 10) * 10 + 5;
  const yMin = Math.max(yMax - 80, Math.floor(minDb / 10) * 10 - 5);
  const ySpan = Math.max(10, yMax - yMin);

  // Axes & grid
  ctx.strokeStyle = "#222631";
  ctx.lineWidth = 1;
  ctx.fillStyle = "#8a92a0";
  ctx.font = "9px ui-monospace, Menlo, monospace";
  for (let f = 0; f <= maxFreq; f += 10) {
    const x = padLeft + (f / maxFreq) * plotW;
    ctx.beginPath();
    ctx.moveTo(x, padTop);
    ctx.lineTo(x, padTop + plotH);
    ctx.stroke();
    ctx.textAlign = "center";
    ctx.fillText(`${f}Hz`, x, padTop + plotH + 14);
  }
  for (let k = 0; k <= 4; k++) {
    const val = yMin + (k / 4) * ySpan;
    const y = padTop + plotH - (k / 4) * plotH;
    ctx.beginPath();
    ctx.moveTo(padLeft, y);
    ctx.lineTo(padLeft + plotW, y);
    ctx.stroke();
    ctx.textAlign = "right";
    ctx.fillText(`${val.toFixed(0)}`, padLeft - 5, y + 3);
  }

  // Spectrum curve
  ctx.strokeStyle = "#5aa9ff";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  let started = false;
  for (let i = 0; i < psd.freqs.length; i++) {
    const f = psd.freqs[i];
    if (f > maxFreq) break;
    const x = padLeft + (f / maxFreq) * plotW;
    const clampedDb = Math.max(yMin, Math.min(yMax, psd.db[i]));
    const y = padTop + plotH - ((clampedDb - yMin) / ySpan) * plotH;
    if (!started) {
      ctx.moveTo(x, y);
      started = true;
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();
}

export interface EegTracesCanvasParams {
  startSec: number;
  windowSec: number;
  uvPerDiv: number;
  excludeBadSegments: boolean;
  allBadIntervals: BadTimeInterval[];
  markers: DisplayMarker[];
  visibleDerivations: ChannelDerivation[];
  segmentsByDerivation: Map<string, EegSegment[]>;
  isDerivationBad: (deriv: ChannelDerivation) => boolean;
}

export function renderEegTracesCanvas(
  canvas: HTMLCanvasElement,
  params: EegTracesCanvasParams,
): void {
  const surface = setupCanvas(canvas, 160);
  if (!surface) return;
  const { ctx, cssW, cssH } = surface;

  const padLeft = 82;
  const padRight = 14;
  const padTop = 22;
  const padBottom = 24;
  const plotW = Math.max(40, cssW - padLeft - padRight);
  const plotH = Math.max(40, cssH - padTop - padBottom);

  // Time grid
  ctx.strokeStyle = "#222631";
  ctx.lineWidth = 1;
  const ticks = 10;
  ctx.fillStyle = "#8a92a0";
  ctx.font = "10px ui-monospace, Menlo, monospace";
  ctx.textAlign = "center";
  for (let i = 0; i <= ticks; i++) {
    const frac = i / ticks;
    const x = padLeft + frac * plotW;
    ctx.beginPath();
    ctx.moveTo(x, padTop);
    ctx.lineTo(x, padTop + plotH);
    ctx.stroke();
    const t = params.startSec + frac * params.windowSec;
    ctx.fillText(`${t.toFixed(1)}s`, x, padTop + plotH + 15);
  }

  // BAD_* artifact segment shading (includes BIDS events + recording & viewport-local file annotations).
  const allBadIntervals = params.allBadIntervals;
  for (const bad of allBadIntervals) {
    const startFrac = (bad.startSec - params.startSec) / params.windowSec;
    const endFrac = (bad.endSec - params.startSec) / params.windowSec;
    if (endFrac < 0 || startFrac > 1) continue;
    const cStart = Math.max(0, startFrac);
    const cEnd = Math.min(1, endFrac);
    const xStart = padLeft + cStart * plotW;
    const w = Math.max(2, (cEnd - cStart) * plotW);
    ctx.fillStyle = params.excludeBadSegments ? "rgba(239, 68, 68, 0.22)" : "rgba(239, 68, 68, 0.09)";
    ctx.fillRect(xStart, padTop, w, plotH);
    ctx.strokeStyle = "rgba(248, 113, 113, 0.85)";
    ctx.beginPath();
    ctx.moveTo(xStart, padTop);
    ctx.lineTo(xStart, padTop + plotH);
    ctx.stroke();
    ctx.fillStyle = "#fca5a5";
    ctx.textAlign = "left";
    ctx.fillText(params.excludeBadSegments ? "BAD (excl)" : "BAD", xStart + 3, padTop + 26);
  }

  // Event markers (point & interval markers, distinguishing File vs BIDS color)
  for (const mk of params.markers) {
    if (
      isBadEventLabel(mk.label)
      && mk.durationSec > 0
      && intervalOverlapsBad(mk.onsetSec, mk.onsetSec + mk.durationSec, allBadIntervals)
    ) {
      continue;
    }
    const startFrac = (mk.onsetSec - params.startSec) / params.windowSec;
    const endFrac = (mk.onsetSec + Math.max(0, mk.durationSec) - params.startSec) / params.windowSec;
    if (endFrac < 0 || startFrac > 1) continue;
    const clampedStart = Math.max(0, startFrac);
    const clampedEnd = Math.min(1, endFrac);
    const xStart = padLeft + clampedStart * plotW;
    const isBids = mk.source === "bids";

    if (mk.durationSec > 0 && clampedEnd > clampedStart) {
      const w = Math.max(2, (clampedEnd - clampedStart) * plotW);
      ctx.fillStyle = isBids ? "rgba(0, 212, 255, 0.12)" : "rgba(245, 196, 107, 0.12)";
      ctx.fillRect(xStart, padTop, w, plotH);
    }
    if (startFrac >= 0 && startFrac <= 1) {
      ctx.strokeStyle = isBids ? "rgba(0, 212, 255, 0.8)" : "rgba(245, 196, 107, 0.75)";
      ctx.beginPath();
      ctx.moveTo(xStart, padTop);
      ctx.lineTo(xStart, padTop + plotH);
      ctx.stroke();
    }
    ctx.fillStyle = isBids ? "#00d4ff" : "#f5c46b";
    ctx.textAlign = "left";
    ctx.fillText(mk.label.slice(0, 18), xStart + 3, isBids ? padTop + 18 : padTop + 10);
  }

  const visible = params.visibleDerivations;
  const n = visible.length;
  if (!n) return;
  const rowH = plotH / n;
  const pxPerUv = (rowH * 0.45) / params.uvPerDiv;

  for (let row = 0; row < n; row++) {
    const deriv = visible[row];
    const midY = padTop + (row + 0.5) * rowH;

    ctx.strokeStyle = "#1c202a";
    ctx.beginPath();
    ctx.moveTo(padLeft, midY);
    ctx.lineTo(padLeft + plotW, midY);
    ctx.stroke();

    const isBadDeriv = params.isDerivationBad(deriv);
    ctx.fillStyle = isBadDeriv ? "#f87171" : "#cfd5e0";
    ctx.font = "11px ui-monospace, Menlo, monospace";
    ctx.textAlign = "right";
    const displayLbl = isBadDeriv ? `${deriv.label.slice(0, 7)}[BAD]` : deriv.label.slice(0, 12);
    ctx.fillText(displayLbl, padLeft - 8, midY + 4);

    const segs = params.segmentsByDerivation.get(deriv.id) ?? [];
    ctx.strokeStyle = isBadDeriv ? "rgba(248, 113, 113, 0.55)" : "#5aa9ff";
    ctx.lineWidth = 1.1;

    for (const seg of segs) {
      if (!seg.values.length) continue;
      const samplesPerPixel = (params.windowSec * seg.sampleRate) / plotW;
      ctx.beginPath();
      let penDown = false;

      if (samplesPerPixel <= 2) {
        for (let i = 0; i < seg.values.length; i++) {
          const v = seg.values[i];
          if (!Number.isFinite(v)) {
            penDown = false;
            continue;
          }
          const t = seg.startSec + i / seg.sampleRate;
          if (t < params.startSec || t > params.startSec + params.windowSec) continue;
          const x = padLeft + ((t - params.startSec) / params.windowSec) * plotW;
          const y = midY - v * pxPerUv;
          if (!penDown) {
            ctx.moveTo(x, y);
            penDown = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
      } else {
        const cols = Math.floor(plotW);
        for (let col = 0; col < cols; col++) {
          const t0 = params.startSec + (col / cols) * params.windowSec;
          const t1 = params.startSec + ((col + 1) / cols) * params.windowSec;
          const i0 = Math.max(0, Math.floor((t0 - seg.startSec) * seg.sampleRate));
          const i1 = Math.min(seg.values.length, Math.ceil((t1 - seg.startSec) * seg.sampleRate));
          if (i1 <= i0) {
            penDown = false;
            continue;
          }
          let mn = Infinity;
          let mx = -Infinity;
          for (let i = i0; i < i1; i++) {
            const v = seg.values[i];
            if (!Number.isFinite(v)) continue;
            if (v < mn) mn = v;
            if (v > mx) mx = v;
          }
          if (!Number.isFinite(mn)) {
            penDown = false;
            continue;
          }
          const x = padLeft + col + 0.5;
          const yTop = midY - mx * pxPerUv;
          const yBot = midY - mn * pxPerUv;
          if (!penDown) {
            ctx.moveTo(x, yTop);
            penDown = true;
          } else {
            ctx.lineTo(x, yTop);
          }
          if (yBot !== yTop) ctx.lineTo(x, yBot);
        }
      }
      ctx.stroke();
    }
  }
}
