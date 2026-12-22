import type { GlobalFmriQcResult } from "../../jupyter/src/fmri-qc-core.ts";
import type { PowerFdResult } from "../../jupyter/src/motion-core.ts";
import type { VoxelTimeSeries } from "./analysis-geometry.ts";

/**
 * Renders a compact, accessible SVG signal plot for a 4D voxel time-series (zero `innerHTML`).
 */
export function renderTimeSeriesSvg(series: VoxelTimeSeries, currentFrame: number): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const width = 460;
  const height = 110;
  const padL = 46;
  const padR = 12;
  const padT = 12;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("class", "nv-ts-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Signal across ${series.frames} frames at voxel ${series.vox.join(",")}`);

  const bg = document.createElementNS(ns, "rect");
  bg.setAttribute("x", String(padL));
  bg.setAttribute("y", String(padT));
  bg.setAttribute("width", String(plotW));
  bg.setAttribute("height", String(plotH));
  bg.setAttribute("fill", "#111318");
  bg.setAttribute("stroke", "#2c313b");
  svg.append(bg);

  const min = series.min;
  const max = series.max;
  const span = max > min ? max - min : 1;
  const denomX = Math.max(1, series.frames - 1);
  const xFor = (i: number) => padL + (i / denomX) * plotW;
  const yFor = (v: number) => padT + plotH - ((v - min) / span) * plotH;

  const points: string[] = [];
  for (let i = 0; i < series.values.length; i++) {
    const v = series.values[i];
    if (!Number.isFinite(v)) continue;
    points.push(`${xFor(i).toFixed(1)},${yFor(v).toFixed(1)}`);
  }

  if (points.length >= 2) {
    const line = document.createElementNS(ns, "polyline");
    line.setAttribute("fill", "none");
    line.setAttribute("stroke", "#5aa9ff");
    line.setAttribute("stroke-width", "1.7");
    line.setAttribute("points", points.join(" "));
    svg.append(line);
  }

  const clamped = Math.max(0, Math.min(currentFrame, series.values.length - 1));
  const curVal = series.values[clamped];
  if (Number.isFinite(curVal)) {
    const cx = xFor(clamped);
    const cy = yFor(curVal);
    const vline = document.createElementNS(ns, "line");
    vline.setAttribute("x1", cx.toFixed(1));
    vline.setAttribute("x2", cx.toFixed(1));
    vline.setAttribute("y1", String(padT));
    vline.setAttribute("y2", String(padT + plotH));
    vline.setAttribute("stroke", "#ff6b6b");
    vline.setAttribute("stroke-dasharray", "2,2");
    svg.append(vline);

    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", cx.toFixed(1));
    dot.setAttribute("cy", cy.toFixed(1));
    dot.setAttribute("r", "3.2");
    dot.setAttribute("fill", "#ff6b6b");
    svg.append(dot);
  }

  const addText = (x: number, y: number, text: string, anchor: "start" | "middle" | "end" = "start") => {
    const el = document.createElementNS(ns, "text");
    el.setAttribute("x", String(x));
    el.setAttribute("y", String(y));
    el.setAttribute("text-anchor", anchor);
    el.setAttribute("fill", "#9aa1ad");
    el.setAttribute("font-size", "9");
    el.setAttribute("font-family", "ui-monospace, SFMono-Regular, Menlo, monospace");
    el.textContent = text;
    svg.append(el);
  };

  addText(padL - 4, padT + 7, max.toPrecision(4), "end");
  addText(padL - 4, padT + plotH, min.toPrecision(4), "end");
  addText(padL, height - 6, series.trSec !== undefined ? "0 s" : "0", "start");
  const endLabel =
    series.trSec !== undefined
      ? `${((series.frames - 1) * series.trSec).toFixed(1)} s (${series.frames} frames)`
      : `Frame ${series.frames - 1}`;
  addText(padL + plotW, height - 6, endLabel, "end");
  addText(padL + 4, padT + 9, "Signal", "start");

  return svg;
}

/**
 * Renders a compact inline SVG DVARS trace with spike threshold line and current-frame cursor.
 */
export function renderDvarsSvg(
  qc: GlobalFmriQcResult,
  currentFrame: number,
  width = 360,
  height = 84,
): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("class", "nv-ts-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `DVARS across ${qc.dvars.length} frame transitions`);

  const padL = 44;
  const padR = 10;
  const padT = 8;
  const padB = 18;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);

  const yMin = 0;
  let maxData = 0;
  let hasFinite = false;
  for (let i = 0; i < qc.dvars.length; i++) {
    const v = qc.dvars[i];
    if (Number.isFinite(v)) {
      if (!hasFinite || v > maxData) maxData = v;
      hasFinite = true;
    }
  }
  if (!hasFinite) maxData = 1;
  const maxRef = Number.isFinite(qc.spikeThreshold) ? Math.max(maxData, qc.spikeThreshold) : maxData;
  const yMax = maxRef > 0 ? maxRef * 1.08 : 1;

  const n = Math.max(1, qc.frames - 1);
  const xForFrame = (frame: number) =>
    n <= 1 ? padL : padL + ((Math.max(1, Math.min(qc.frames - 1, frame)) - 1) / Math.max(1, n - 1)) * plotW;
  const yForVal = (val: number) => padT + (1 - Math.max(0, Math.min(1, (val - yMin) / (yMax - yMin)))) * plotH;

  const axis = document.createElementNS(ns, "path");
  axis.setAttribute("d", `M${padL},${padT} V${padT + plotH} H${padL + plotW}`);
  axis.setAttribute("stroke", "#475569");
  axis.setAttribute("fill", "none");
  axis.setAttribute("stroke-width", "1");
  svg.append(axis);

  if (Number.isFinite(qc.spikeThreshold)) {
    const ty = yForVal(qc.spikeThreshold);
    const threshLine = document.createElementNS(ns, "line");
    threshLine.setAttribute("x1", String(padL));
    threshLine.setAttribute("x2", String(padL + plotW));
    threshLine.setAttribute("y1", ty.toFixed(1));
    threshLine.setAttribute("y2", ty.toFixed(1));
    threshLine.setAttribute("stroke", "#f97316");
    threshLine.setAttribute("stroke-dasharray", "3 2");
    threshLine.setAttribute("stroke-width", "1");
    svg.append(threshLine);
  }

  let seg = "";
  for (let i = 0; i < qc.dvars.length; i++) {
    const v = qc.dvars[i];
    if (!Number.isFinite(v)) continue;
    const x = xForFrame(i + 1).toFixed(1);
    const y = yForVal(v).toFixed(1);
    seg += seg ? ` L${x},${y}` : `M${x},${y}`;
  }
  if (seg) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", seg);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "#34d399");
    path.setAttribute("stroke-width", "1.4");
    svg.append(path);
  }

  for (const frame of qc.spikeFrames) {
    const v = qc.dvars[frame - 1];
    if (!Number.isFinite(v)) continue;
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", xForFrame(frame).toFixed(1));
    dot.setAttribute("cy", yForVal(v).toFixed(1));
    dot.setAttribute("r", "2.6");
    dot.setAttribute("fill", "#ef4444");
    svg.append(dot);
  }

  const cursor = document.createElementNS(ns, "line");
  cursor.setAttribute("data-dvars-cursor", "1");
  cursor.setAttribute("y1", String(padT));
  cursor.setAttribute("y2", String(padT + plotH));
  cursor.setAttribute("stroke", "#facc15");
  cursor.setAttribute("stroke-width", "1.2");
  if (currentFrame >= 1 && currentFrame < qc.frames) {
    const cx = xForFrame(currentFrame).toFixed(1);
    cursor.setAttribute("x1", cx);
    cursor.setAttribute("x2", cx);
  } else {
    cursor.setAttribute("x1", String(padL));
    cursor.setAttribute("x2", String(padL));
    cursor.setAttribute("display", "none");
  }
  svg.append(cursor);

  const label = (txt: string, x: number, y: number, anchor: "start" | "end") => {
    const t = document.createElementNS(ns, "text");
    t.textContent = txt;
    t.setAttribute("x", String(x));
    t.setAttribute("y", String(y));
    t.setAttribute("fill", "#94a3b8");
    t.setAttribute("font-size", "9");
    t.setAttribute("text-anchor", anchor);
    svg.append(t);
  };
  label(yMax.toPrecision(3), padL - 4, padT + 7, "end");
  label("0", padL - 4, padT + plotH, "end");
  label(`DVARS (t=1..${Math.max(1, qc.frames - 1)})`, padL + plotW, height - 4, "end");

  return svg;
}

/** Updates only the frame cursor line inside an already-rendered DVARS SVG (O(1), zero DOM rebuild). */
export function updateDvarsSvgCursor(
  svg: SVGSVGElement,
  frames: number,
  currentFrame: number,
  width = 360,
): void {
  const cursor = svg.querySelector("line[data-dvars-cursor]");
  if (!cursor) return;
  if (currentFrame < 1 || currentFrame >= frames) {
    cursor.setAttribute("display", "none");
    return;
  }
  const padL = 44;
  const padR = 10;
  const plotW = Math.max(10, width - padL - padR);
  const n = Math.max(1, frames - 1);
  const cx = n <= 1 ? padL : padL + ((Math.max(1, Math.min(frames - 1, currentFrame)) - 1) / Math.max(1, n - 1)) * plotW;
  cursor.removeAttribute("display");
  cursor.setAttribute("x1", cx.toFixed(1));
  cursor.setAttribute("x2", cx.toFixed(1));
}

/** Renders a Power (2012) Framewise Displacement (FD) trace aligned to frame indices `0..frames-1`. */
export function renderPowerFdSvg(
  qc: PowerFdResult,
  currentFrame: number,
  width = 360,
  height = 88,
): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", String(height));
  svg.setAttribute("data-testid", "nv-motion-fd-svg");
  svg.style.display = "block";
  svg.style.background = "#0f1116";
  svg.style.borderRadius = "4px";
  svg.style.marginTop = "4px";

  const padL = 44;
  const padR = 10;
  const padT = 8;
  const padB = 18;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);

  let maxData = 0;
  for (let i = 0; i < qc.fd.length; i++) {
    const v = qc.fd[i];
    if (Number.isFinite(v) && v > maxData) maxData = v;
  }
  const yMax = Math.max(maxData, qc.scrubThresholdMm * 1.2, 0.6) * 1.08;
  const n = Math.max(1, qc.frames);
  const xForFrame = (frame: number) =>
    n <= 1 ? padL : padL + (Math.max(0, Math.min(n - 1, frame)) / Math.max(1, n - 1)) * plotW;
  const yForVal = (val: number) => padT + (1 - Math.max(0, Math.min(1, val / yMax))) * plotH;

  const axis = document.createElementNS(ns, "path");
  axis.setAttribute("d", `M${padL},${padT} V${padT + plotH} H${padL + plotW}`);
  axis.setAttribute("stroke", "#475569");
  axis.setAttribute("fill", "none");
  axis.setAttribute("stroke-width", "1");
  svg.append(axis);

  const ty = yForVal(qc.scrubThresholdMm);
  const threshLine = document.createElementNS(ns, "line");
  threshLine.setAttribute("x1", String(padL));
  threshLine.setAttribute("x2", String(padL + plotW));
  threshLine.setAttribute("y1", ty.toFixed(1));
  threshLine.setAttribute("y2", ty.toFixed(1));
  threshLine.setAttribute("stroke", "#f97316");
  threshLine.setAttribute("stroke-dasharray", "3 2");
  threshLine.setAttribute("stroke-width", "1");
  svg.append(threshLine);

  let d = "";
  let inRun = false;
  for (let t = 0; t < qc.fd.length; t++) {
    const v = qc.fd[t];
    if (!Number.isFinite(v)) {
      inRun = false;
      continue;
    }
    const x = xForFrame(t).toFixed(1);
    const y = yForVal(v).toFixed(1);
    d += inRun ? ` L${x},${y}` : ` M${x},${y}`;
    inRun = true;
  }
  if (d) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d.trim());
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "#60a5fa");
    path.setAttribute("stroke-width", "1.4");
    svg.append(path);
  }

  for (const frame of qc.scrubFrames) {
    const v = qc.fd[frame];
    if (!Number.isFinite(v)) continue;
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", xForFrame(frame).toFixed(1));
    dot.setAttribute("cy", yForVal(v).toFixed(1));
    dot.setAttribute("r", "2.6");
    dot.setAttribute("fill", "#ef4444");
    svg.append(dot);
  }

  const cursor = document.createElementNS(ns, "line");
  cursor.setAttribute("data-fd-cursor", "1");
  cursor.setAttribute("y1", String(padT));
  cursor.setAttribute("y2", String(padT + plotH));
  cursor.setAttribute("stroke", "#facc15");
  cursor.setAttribute("stroke-width", "1.2");
  if (currentFrame >= 0 && currentFrame < qc.frames) {
    const cx = xForFrame(currentFrame).toFixed(1);
    cursor.setAttribute("x1", cx);
    cursor.setAttribute("x2", cx);
  } else {
    cursor.setAttribute("x1", String(padL));
    cursor.setAttribute("x2", String(padL));
    cursor.setAttribute("display", "none");
  }
  svg.append(cursor);

  const label = (txt: string, x: number, y: number, anchor: "start" | "end") => {
    const t = document.createElementNS(ns, "text");
    t.textContent = txt;
    t.setAttribute("x", String(x));
    t.setAttribute("y", String(y));
    t.setAttribute("fill", "#94a3b8");
    t.setAttribute("font-size", "9");
    t.setAttribute("text-anchor", anchor);
    svg.append(t);
  };
  label(`${yMax.toFixed(2)}`, padL - 4, padT + 7, "end");
  label("0 mm", padL - 4, padT + plotH, "end");
  label(`Power FD (mm, t=0..${Math.max(0, qc.frames - 1)}, thresh=${qc.scrubThresholdMm})`, padL + plotW, height - 4, "end");

  return svg;
}

/** Updates only the frame cursor line inside an already-rendered Power FD SVG (O(1), zero DOM rebuild). */
export function updatePowerFdSvgCursor(
  svg: SVGSVGElement,
  frames: number,
  currentFrame: number,
  width = 360,
): void {
  const cursor = svg.querySelector("line[data-fd-cursor]");
  if (!cursor) return;
  if (currentFrame < 0 || currentFrame >= frames) {
    cursor.setAttribute("display", "none");
    return;
  }
  const padL = 44;
  const padR = 10;
  const plotW = Math.max(10, width - padL - padR);
  const n = Math.max(1, frames);
  const cx = n <= 1 ? padL : padL + (Math.max(0, Math.min(n - 1, currentFrame)) / Math.max(1, n - 1)) * plotW;
  cursor.removeAttribute("display");
  cursor.setAttribute("x1", cx.toFixed(1));
  cursor.setAttribute("x2", cx.toFixed(1));
}
