/**
 * Interactive Voxel Intensity Histogram & Percentile Auto-Windowing panel (`nv-hist-panel`)
 * for NiiVue: renders a compact 64-bin intensity histogram with live `[cal_min, cal_max]`
 * window markers plus 1-click 2–98%, 1–99%, and Full Range buttons.
 */
import type { Niivue } from "@niivue/niivue";
import {
  computeVolumeHistogram,
  type NiiVueVolumeLike,
  type VolumeHistogramResult,
} from "./analysis.ts";
import { activeVolumeIndex, type NiivueViewState } from "./view-context.ts";

export interface HistogramSectionDeps {
  nv: Pick<Niivue, "volumes" | "getFrame4D">;
  state: NiivueViewState;
  setWindowRange: (calMin: number, calMax: number) => void;
}

export function createHistogramSection(deps: HistogramSectionDeps) {
  const { nv, state } = deps;

  const panel = document.createElement("div");
  panel.className = "nv-toolbar nv-hist-panel";
  panel.dataset.testid = "nv-hist-panel";
  panel.hidden = true;
  panel.style.display = "none";

  const canvas = document.createElement("canvas");
  canvas.width = 220;
  canvas.height = 44;
  canvas.dataset.testid = "nv-hist-canvas";
  canvas.style.cssText =
    "width:220px;height:44px;border:1px solid #2b2f3a;border-radius:3px;background:#101218;cursor:crosshair;flex-shrink:0;";

  const statsEl = document.createElement("span");
  statsEl.dataset.testid = "nv-hist-stats";
  statsEl.style.cssText = "font-size:11px;color:#b8c0cc;white-space:nowrap;";

  const makePresetBtn = (label: string, testId: string, onClick: () => void): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "nv-btn";
    b.textContent = label;
    b.dataset.testid = testId;
    b.addEventListener("click", onClick);
    return b;
  };

  let lastHist: VolumeHistogramResult | undefined;

  const applyPreset = (kind: "p2-98" | "p1-99" | "full"): VolumeHistogramResult | undefined => {
    const h = refresh();
    if (!h) return undefined;
    const ensureSpan = (lo: number, hi: number): [number, number] =>
      hi > lo ? [lo, hi] : [lo, lo + Math.max(1e-6, Math.abs(lo) * 1e-5)];
    if (kind === "p2-98") {
      const [a, b] = ensureSpan(h.p2, h.p98);
      deps.setWindowRange(a, b);
    } else if (kind === "p1-99") {
      const [a, b] = ensureSpan(h.p1, h.p99);
      deps.setWindowRange(a, b);
    } else {
      const [a, b] = ensureSpan(h.min, h.max);
      deps.setWindowRange(a, b);
    }
    draw(h);
    return h;
  };

  const btn2_98 = makePresetBtn("2–98%", "nv-hist-p2-98", () => applyPreset("p2-98"));
  const btn1_99 = makePresetBtn("1–99%", "nv-hist-p1-99", () => applyPreset("p1-99"));
  const btnFull = makePresetBtn("Full", "nv-hist-full", () => applyPreset("full"));

  panel.append(canvas, btn2_98, btn1_99, btnFull, statsEl);

  function draw(h: VolumeHistogramResult): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#101218";
    ctx.fillRect(0, 0, W, H);

    const n = h.bins.length;
    const barW = W / Math.max(1, n);
    const maxLog = Math.log1p(Math.max(1, h.maxBinCount));
    ctx.fillStyle = "#4b8bf5";
    for (let i = 0; i < n; i++) {
      const norm = maxLog > 0 ? Math.log1p(h.bins[i]) / maxLog : 0;
      const barH = Math.max(0, Math.round(norm * (H - 4)));
      if (barH > 0) {
        ctx.fillRect(i * barW, H - barH, Math.max(1, barW - 0.5), barH);
      }
    }

    const idx = activeVolumeIndex(nv, state.selectedLayer);
    const vol = idx >= 0 ? nv.volumes[idx] : undefined;
    const span = h.max - h.min;
    if (vol && span > 0) {
      const toX = (v: number) => Math.max(0, Math.min(W, ((v - h.min) / span) * W));
      const calMin = typeof vol.cal_min === "number" && Number.isFinite(vol.cal_min) ? vol.cal_min : h.min;
      const calMax = typeof vol.cal_max === "number" && Number.isFinite(vol.cal_max) ? vol.cal_max : h.max;
      const x0 = toX(calMin);
      const x1 = toX(calMax);
      ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
      ctx.fillRect(Math.min(x0, x1), 0, Math.abs(x1 - x0), H);
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x0, 0);
      ctx.lineTo(x0, H);
      ctx.moveTo(x1, 0);
      ctx.lineTo(x1, H);
      ctx.stroke();
    }
  }

  function refresh(): VolumeHistogramResult | undefined {
    const idx = activeVolumeIndex(nv, state.selectedLayer);
    if (idx < 0 || !nv.volumes.length) {
      lastHist = undefined;
      statsEl.textContent = "";
      return undefined;
    }
    const vol = nv.volumes[idx] as unknown as NiiVueVolumeLike;
    const frame = Math.max(0, Math.min(nv.getFrame4D(vol.id) || 0, Math.max(1, vol.nFrame4D ?? 1) - 1));
    const h = computeVolumeHistogram(vol, frame, state.volumeScaling.get(vol.id), 64);
    lastHist = h;
    if (!h) {
      statsEl.textContent = "Histogram unavailable for this layer";
      return undefined;
    }
    draw(h);
    statsEl.textContent = `Range [${h.min.toPrecision(3)}, ${h.max.toPrecision(3)}] · μ=${h.mean.toPrecision(3)} σ=${h.std.toPrecision(3)}${h.excludedZeros ? " (non-zero)" : ""}`;
    return h;
  }

  // Click on histogram canvas adjusts nearest window bound (cal_min or cal_max).
  canvas.addEventListener("click", (ev) => {
    if (!lastHist) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const clickedVal = lastHist.min + frac * (lastHist.max - lastHist.min);
    const idx = activeVolumeIndex(nv, state.selectedLayer);
    if (idx < 0) return;
    const vol = nv.volumes[idx];
    const curMin = typeof vol.cal_min === "number" && Number.isFinite(vol.cal_min) ? vol.cal_min : lastHist.min;
    const curMax = typeof vol.cal_max === "number" && Number.isFinite(vol.cal_max) ? vol.cal_max : lastHist.max;
    const distMin = Math.abs(clickedVal - curMin);
    const distMax = Math.abs(clickedVal - curMax);
    if (distMin <= distMax && clickedVal < curMax) {
      deps.setWindowRange(clickedVal, curMax);
    } else if (clickedVal > curMin) {
      deps.setWindowRange(curMin, clickedVal);
    }
    draw(lastHist);
  });

  return {
    element: panel,
    isVisible: () => !panel.hidden,
    setVisible: (visible: boolean) => {
      panel.hidden = !visible;
      panel.style.display = visible ? "flex" : "none";
      if (visible) refresh();
    },
    refresh,
    applyPreset,
    getLastHistogram: () => lastHist,
  };
}
