/**
 * RFC-4180 spreadsheet-safe CSV exporters for EEG Welch PSD, ERP, and ERSP results.
 */

import type { ErpDifferenceResult, ErpResult } from "./eeg-erp.ts";
import type { ErspResult } from "./eeg-ersp.ts";
import type { WelchPsdResult } from "./eeg-spectral.ts";
import { integrateBandPowerLinear } from "./eeg-topomap.ts";

// ---------------------------------------------------------------------------
// RFC-4180 Spreadsheet-Safe EEG CSV Exporters (Wave N3)
// ---------------------------------------------------------------------------

/**
 * Serializes an untrusted text field for RFC-4180 CSV with spreadsheet formula-injection
 * neutralization (`=`, `+`, `-`, `@`, `\t`, `\r`) applied ONLY to text columns (never numbers!).
 */
export function formatEegCsvTextField(raw: string): string {
  // Replace control line breaks, then inspect the first non-whitespace significant character
  // so strings like "\r=1+1" or "  =CMD()" are still neutralized for spreadsheet importers that trim leading spaces.
  let safe = raw.replace(/\r\n/g, " ").replace(/[\r\n]/g, " ");
  if (/^[=+\-@\t]|^[\s\x00-\x1f]+[=+\-@]/.test(safe)) {
    safe = `'${safe}`;
  }
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatCsvNum(n: number | undefined): string {
  return n !== undefined && Number.isFinite(n) ? String(n) : "";
}

function classifyCanonicalEegBand(freqHz: number): string {
  if (!Number.isFinite(freqHz)) return "";
  if (freqHz >= 0.5 && freqHz < 4) return "delta";
  if (freqHz >= 4 && freqHz < 8) return "theta";
  if (freqHz >= 8 && freqHz < 13) return "alpha";
  if (freqHz >= 13 && freqHz < 30) return "beta";
  if (freqHz >= 30 && freqHz <= 80) return "gamma";
  return "other";
}

const CSV_BAND_DEFS = [
  { id: "delta", lo: 0.5, hi: 4 },
  { id: "theta", lo: 4, hi: 8 },
  { id: "alpha", lo: 8, hi: 13 },
  { id: "beta", lo: 13, hi: 30 },
  { id: "gamma", lo: 30, hi: 80 },
] as const;

/**
 * Formats a Welch PSD spectrum + 5-band summary (`delta/theta/alpha/beta/gamma`) as
 * rectangular RFC-4180 CRLF CSV with shortest round-trip numeric values (never rounding
 * small `µV²/Hz` densities with `toFixed`) and formula-neutralized text fields.
 */
export function formatWelchPsdCsv(
  psd: WelchPsdResult,
  meta: { channelLabel: string },
): string {
  const chField = formatEegCsvTextField(meta.channelLabel || "EEG");
  const lines = [
    "row_type,channel,freq_hz,psd_uv2_hz,psd_db,band,band_power_uv2,band_rel_pct",
  ];
  const n = Math.min(psd.freqs.length, psd.psd.length, psd.db.length);
  const bandPower = new Map<string, number>();
  for (const b of CSV_BAND_DEFS) bandPower.set(b.id, 0);

  for (let i = 0; i < n; i++) {
    const f = psd.freqs[i];
    const p = psd.psd[i];
    const db = psd.db[i];
    const band = classifyCanonicalEegBand(f);
    if (Number.isFinite(p) && Number.isFinite(psd.df) && psd.df > 0) {
      const w = p * psd.df;
      for (const b of CSV_BAND_DEFS) {
        const inBand = b.id === "gamma" ? (f >= b.lo && f <= b.hi) : (f >= b.lo && f < b.hi);
        if (inBand) bandPower.set(b.id, (bandPower.get(b.id) ?? 0) + w);
      }
    }
    lines.push(
      [
        "bin",
        chField,
        formatCsvNum(f),
        formatCsvNum(p),
        formatCsvNum(db),
        band,
        "",
        "",
      ].join(","),
    );
  }

  // Relative band power uses the canonical 0.5-80 Hz total across the 5 bands so they sum to 100%.
  let canonicalBandTotal = 0;
  for (const b of CSV_BAND_DEFS) {
    canonicalBandTotal += bandPower.get(b.id) ?? 0;
  }

  for (const b of CSV_BAND_DEFS) {
    const bp = bandPower.get(b.id) ?? 0;
    const rel = canonicalBandTotal > 0 ? (bp / canonicalBandTotal) * 100 : Number.NaN;
    lines.push(
      [
        "band_summary",
        chField,
        "",
        "",
        "",
        b.id,
        formatCsvNum(bp),
        formatCsvNum(rel),
      ].join(","),
    );
  }

  return `${lines.join("\r\n")}\r\n`;
}

/**
 * Formats an event-locked ERP average (Condition A, plus optional Condition B and `A - B` difference)
 * as rectangular RFC-4180 CRLF CSV. Negative latencies and amplitudes stay raw numbers; text labels
 * (`channel`, `condition_a`, `condition_b`) are neutralized against spreadsheet formula injection.
 */
export function formatErpCsv(
  erpA: ErpResult,
  meta: {
    channelLabel: string;
    conditionALabel?: string;
    erpB?: ErpResult;
    conditionBLabel?: string;
    diff?: ErpDifferenceResult;
  },
): string {
  const chField = formatEegCsvTextField(meta.channelLabel || "EEG");
  const condAField = formatEegCsvTextField(meta.conditionALabel || "All events");
  const hasB = Boolean(meta.erpB && meta.erpB.available && meta.erpB.timesMs.length === erpA.timesMs.length);
  const condBField = hasB ? formatEegCsvTextField(meta.conditionBLabel || "Condition B") : "";
  const hasDiff = Boolean(hasB && meta.diff && meta.diff.available && meta.diff.meanUv.length === erpA.timesMs.length);

  const lines = [
    hasB
      ? "channel,condition_a,condition_b,latency_ms,mean_a_uv,sem_a_uv,mean_b_uv,sem_b_uv,diff_a_minus_b_uv,diff_sem_uv"
      : "channel,condition_a,latency_ms,mean_a_uv,sem_a_uv",
  ];

  const n = erpA.timesMs.length;
  for (let i = 0; i < n; i++) {
    const lat = formatCsvNum(erpA.timesMs[i]);
    const meanA = formatCsvNum(erpA.meanUv[i]);
    const semA = formatCsvNum(erpA.semUv[i]);
    if (hasB) {
      const meanB = formatCsvNum(meta.erpB!.meanUv[i]);
      const semB = formatCsvNum(meta.erpB!.semUv[i]);
      const diffMean = hasDiff ? formatCsvNum(meta.diff!.meanUv[i]) : "";
      const diffSem = hasDiff ? formatCsvNum(meta.diff!.semUv[i]) : "";
      lines.push([chField, condAField, condBField, lat, meanA, semA, meanB, semB, diffMean, diffSem].join(","));
    } else {
      lines.push([chField, condAField, lat, meanA, semA].join(","));
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * Formats an Event-Related Spectral Perturbation (ERSP) time-frequency grid as rectangular
 * RFC-4180 CRLF CSV (`channel,condition,time_ms,freq_hz,ersp_db,accepted_epochs,rejected_bad`).
 */
export function formatErspCsv(
  ersp: ErspResult,
  meta: { channelLabel: string; conditionLabel?: string },
): string {
  const chField = formatEegCsvTextField(meta.channelLabel || "EEG");
  const condField = formatEegCsvTextField(meta.conditionLabel || "All events");
  const lines = ["channel,condition,time_ms,freq_hz,ersp_db,accepted_epochs,rejected_bad"];
  for (let c = 0; c < ersp.nCols; c++) {
    const tStr = formatCsvNum(ersp.timesMs[c]);
    const base = c * ersp.nFreqs;
    for (let k = 0; k < ersp.nFreqs; k++) {
      const fStr = formatCsvNum(ersp.freqsHz[k]);
      const dbVal = ersp.erspDbGrid[base + k];
      const dbStr = Number.isFinite(dbVal) ? formatCsvNum(dbVal) : "";
      lines.push([chField, condField, tStr, fStr, dbStr, String(ersp.acceptedEpochs), String(ersp.rejectedBad)].join(","));
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}
