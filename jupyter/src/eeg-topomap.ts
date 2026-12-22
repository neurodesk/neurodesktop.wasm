/**
 * 2D 10-20 scalp topomap coordinates, linear band-power integration, and IDW scalp grid interpolation.
 */

import type { EegMontageMode } from "./eeg-filters.ts";
import { parseElectrodeLabel } from "./eeg-montage.ts";
import type { WelchPsdResult } from "./eeg-spectral.ts";

// ---------------------------------------------------------------------------
// 2D 10-20 Scalp Topomap (Wave G — linear band-power integration before dB)
// ---------------------------------------------------------------------------

/**
 * Canonical 2D azimuthal equidistant scalp coordinates (`x` = L→R, `y` = P→A,
 * unit head circle radius 1, nose at `(0, +1)`). Explicitly excludes mastoids/earlobes.
 */
export const ELECTRODE_2D_COORDS: Readonly<Record<string, [number, number]>> = {
  FP1: [-0.309, 0.905],
  FP2: [0.309, 0.905],
  AF3: [-0.33, 0.72],
  AF4: [0.33, 0.72],
  F7: [-0.768, 0.558],
  F3: [-0.415, 0.48],
  FZ: [0.0, 0.48],
  F4: [0.415, 0.48],
  F8: [0.768, 0.558],
  FC5: [-0.67, 0.25],
  FC1: [-0.24, 0.24],
  FC2: [0.24, 0.24],
  FC6: [0.67, 0.25],
  T7: [-0.95, 0.0],
  C3: [-0.48, 0.0],
  CZ: [0.0, 0.0],
  C4: [0.48, 0.0],
  T8: [0.95, 0.0],
  CP5: [-0.67, -0.25],
  CP1: [-0.24, -0.24],
  CP2: [0.24, -0.24],
  CP6: [0.67, -0.25],
  P7: [-0.768, -0.558],
  P3: [-0.415, -0.48],
  PZ: [0.0, -0.48],
  P4: [0.415, -0.48],
  P8: [0.768, -0.558],
  PO3: [-0.33, -0.72],
  PO4: [0.33, -0.72],
  O1: [-0.309, -0.905],
  OZ: [0.0, -0.95],
  O2: [0.309, -0.905],
};

export interface TopomapBandSpec {
  id: string;
  label: string;
  loHz: number;
  hiHz: number;
}

export const TOPOMAP_BANDS: readonly TopomapBandSpec[] = [
  { id: "delta", label: "Delta (0.5–4 Hz)", loHz: 0.5, hiHz: 4 },
  { id: "theta", label: "Theta (4–8 Hz)", loHz: 4, hiHz: 8 },
  { id: "alpha", label: "Alpha (8–13 Hz)", loHz: 8, hiHz: 13 },
  { id: "beta", label: "Beta (13–30 Hz)", loHz: 13, hiHz: 30 },
  { id: "gamma", label: "Gamma (30–45 Hz)", loHz: 30, hiHz: 45 },
];

/**
 * Integrates **linear** Welch PSD density (µV²/Hz) across `[loHz, hiHz]` using
 * the trapezoidal rule, returning `{ linearUv2, dbUv2 }`. Returns `undefined`
 * if the band lies above Nyquist or the PSD has insufficient data.
 */
export function integrateBandPowerLinear(
  psd: WelchPsdResult,
  loHz: number,
  hiHz: number,
): { linearUv2: number; dbUv2: number } | undefined {
  if (psd.insufficientData || psd.freqs.length < 2 || !(psd.fs > 0)) return undefined;
  const nyquist = psd.fs / 2;
  // Disable any band that extends past Nyquist rather than silently integrating a truncated sub-band.
  if (loHz >= nyquist || hiHz > nyquist + 1e-9 || hiHz <= loHz) return undefined;
  const effHi = Math.min(hiHz, nyquist);

  // Collect (f, p) points inside [loHz, effHi] with linear interpolation at boundaries if needed.
  const ptsF: number[] = [];
  const ptsP: number[] = [];
  const sampleAt = (f: number): number => {
    const idx = f / psd.df;
    const i0 = Math.max(0, Math.min(psd.psd.length - 1, Math.floor(idx)));
    const i1 = Math.min(psd.psd.length - 1, i0 + 1);
    const frac = Math.max(0, Math.min(1, idx - i0));
    return psd.psd[i0] * (1 - frac) + psd.psd[i1] * frac;
  };

  ptsF.push(loHz);
  ptsP.push(sampleAt(loHz));
  for (let i = 0; i < psd.freqs.length; i++) {
    const f = psd.freqs[i];
    if (f > loHz + 1e-9 && f < effHi - 1e-9) {
      ptsF.push(f);
      ptsP.push(psd.psd[i]);
    }
  }
  ptsF.push(effHi);
  ptsP.push(sampleAt(effHi));

  let linearUv2 = 0;
  for (let i = 1; i < ptsF.length; i++) {
    linearUv2 += 0.5 * (ptsP[i - 1] + ptsP[i]) * (ptsF[i] - ptsF[i - 1]);
  }
  if (!Number.isFinite(linearUv2) || linearUv2 < 0) return undefined;
  return {
    linearUv2,
    dbUv2: 10 * Math.log10(Math.max(linearUv2, 1e-24)),
  };
}

export interface TopomapElectrodePoint {
  canonical: string;
  label: string;
  x: number;
  y: number;
  linearUv2: number;
  dbUv2: number;
}

export interface TopomapGridResult {
  available: boolean;
  reason?: string;
  sparseWarning?: string;
  gridSize: number;
  /** Row-major `gridSize × gridSize` interpolated dB (µV²) values (`NaN` outside head circle). */
  valuesDb: Float64Array;
  minDb: number;
  maxDb: number;
  electrodes: TopomapElectrodePoint[];
  montage: EegMontageMode;
  band: TopomapBandSpec;
}

/**
 * Computes a 2D 10–20 scalp topography grid of integrated linear band power
 * (displayed in dB µV²). Explicitly disabled for bipolar/adjacent montages,
 * bands above Nyquist, or fewer than 4 spatially distributed mapped electrodes.
 */
export function computeTopomapGrid(
  channelSamples: readonly { label: string; psd: WelchPsdResult }[],
  montage: EegMontageMode,
  band: TopomapBandSpec,
  gridSize = 48,
): TopomapGridResult {
  const unavailable = (reason: string): TopomapGridResult => ({
    available: false,
    reason,
    gridSize,
    valuesDb: new Float64Array(0),
    minDb: 0,
    maxDb: 0,
    electrodes: [],
    montage,
    band,
  });

  if (montage === "bipolar" || montage === "adjacent") {
    return unavailable("Scalp topomap is disabled for bipolar/adjacent difference montages (switch to Raw or CAR).");
  }

  const byCanonical = new Map<string, TopomapElectrodePoint>();
  for (const ch of channelSamples) {
    const parsed = parseElectrodeLabel(ch.label);
    if (!parsed || parsed.alreadyBipolar) continue;
    const coord = ELECTRODE_2D_COORDS[parsed.canonical];
    if (!coord) continue;
    if (byCanonical.has(parsed.canonical)) continue;
    const power = integrateBandPowerLinear(ch.psd, band.loHz, band.hiHz);
    if (!power) continue;
    byCanonical.set(parsed.canonical, {
      canonical: parsed.canonical,
      label: parsed.display,
      x: coord[0],
      y: coord[1],
      linearUv2: power.linearUv2,
      dbUv2: power.dbUv2,
    });
  }

  const electrodes = [...byCanonical.values()];
  if (electrodes.length < 4) {
    return unavailable(
      `Need at least 4 distinct mapped 10–20 scalp electrodes in the current window (found ${electrodes.length}; check band vs Nyquist).`,
    );
  }

  // Verify non-degenerate spatial spread.
  let maxDistSq = 0;
  for (let i = 0; i < electrodes.length; i++) {
    for (let j = i + 1; j < electrodes.length; j++) {
      const dx = electrodes[i].x - electrodes[j].x;
      const dy = electrodes[i].y - electrodes[j].y;
      const d2 = dx * dx + dy * dy;
      if (d2 > maxDistSq) maxDistSq = d2;
    }
  }
  if (Math.sqrt(maxDistSq) < 0.35) {
    return unavailable("Mapped electrodes lack sufficient spatial spread for 2D scalp interpolation.");
  }

  const valuesDb = new Float64Array(gridSize * gridSize);
  valuesDb.fill(Number.NaN);
  let minDb = Infinity;
  let maxDb = -Infinity;
  const eps2 = 0.04; // smooth regularization kernel

  for (let row = 0; row < gridSize; row++) {
    // row 0 = anterior (+1), row gridSize-1 = posterior (-1)
    const y = 1 - (2 * (row + 0.5)) / gridSize;
    for (let col = 0; col < gridSize; col++) {
      // col 0 = left (-1), col gridSize-1 = right (+1)
      const x = -1 + (2 * (col + 0.5)) / gridSize;
      if (x * x + y * y > 1.0) continue;

      let wSum = 0;
      let valSum = 0;
      for (const el of electrodes) {
        const dx = x - el.x;
        const dy = y - el.y;
        const w = 1 / (dx * dx + dy * dy + eps2);
        wSum += w;
        valSum += w * el.dbUv2;
      }
      const v = wSum > 0 ? valSum / wSum : Number.NaN;
      valuesDb[row * gridSize + col] = v;
      if (Number.isFinite(v)) {
        if (v < minDb) minDb = v;
        if (v > maxDb) maxDb = v;
      }
    }
  }

  if (!Number.isFinite(minDb) || !Number.isFinite(maxDb)) {
    minDb = 0;
    maxDb = 1;
  } else if (Math.abs(maxDb - minDb) < 1e-6) {
    minDb -= 1;
    maxDb += 1;
  }

  return {
    available: true,
    sparseWarning: electrodes.length < 8
      ? `Sparse montage (${electrodes.length} electrodes): interpolated regions are approximate.`
      : undefined,
    gridSize,
    valuesDb,
    minDb,
    maxDb,
    electrodes,
    montage,
    band,
  };
}
