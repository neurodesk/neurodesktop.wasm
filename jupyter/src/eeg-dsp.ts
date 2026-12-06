/**
 * Pure TypeScript DSP, montage derivation, Welch PSD, and BIDS events.tsv utilities
 * for the Neurodesk EEG Viewer. Zero DOM dependencies so every algorithm can be
 * verified directly against SciPy in Node unit tests.
 */

export interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export interface EegFilterConfig {
  highPassHz: number; // 0 = off
  lowPassHz: number;  // 0 = off
  notchHz: number;    // 0 = off (50 or 60)
  notchQ?: number;    // default 30
}

export interface EegChannelDescriptor {
  index: number;
  label: string;
  unit: string;
  sampleRate: number;
  isEegEligible: boolean;
}

export type EegMontageMode = "raw" | "car" | "bipolar" | "adjacent";

export interface ChannelDerivation {
  id: string;
  label: string;
  posIdx: number;
  negIdx?: number;
  unit: string;
  sampleRate: number;
  isVoltage: boolean;
  isEegEligible: boolean;
}

export interface WelchPsdResult {
  freqs: Float64Array;
  psd: Float64Array; // µV²/Hz (linear)
  db: Float64Array;  // 10 * log10(psd)
  df: number;
  nperseg: number;
  segmentCount: number;
  fs: number;
  insufficientData: boolean;
  reason?: string;
}

export interface ParsedBidsEvent {
  onsetSec: number;
  durationSec: number;
  label: string;
  source: "bids";
}

/**
 * Returns the multiplier converting a physical voltage unit string to microvolts (µV),
 * or `undefined` for non-voltage channels (e.g. Status, triggers, temperature).
 */
export function voltageScaleToUv(unit: string): number | undefined {
  const norm = unit.trim().toLowerCase().replace(/μ/g, "µ");
  if (!norm || norm === "uv" || norm === "µv" || norm === "microvolt" || norm === "microvolts") return 1;
  if (norm === "mv" || norm === "millivolt" || norm === "millivolts") return 1000;
  if (norm === "v" || norm === "volt" || norm === "volts") return 1_000_000;
  if (norm === "nv" || norm === "nanovolt" || norm === "nanovolts") return 0.001;
  return undefined;
}

/** 2nd-order Butterworth high-pass biquad matching `scipy.signal.butter(2, fc / (fs / 2), 'high')`. */
export function butterworthHighPass2(fc: number, fs: number): BiquadCoeffs | undefined {
  if (!(fc > 0) || !(fs > 0) || fc >= 0.45 * fs) return undefined;
  const K = Math.tan((Math.PI * fc) / fs);
  const k2 = K * K;
  const norm = 1 / (1 + Math.SQRT2 * K + k2);
  return {
    b0: norm,
    b1: -2 * norm,
    b2: norm,
    a1: 2 * (k2 - 1) * norm,
    a2: (1 - Math.SQRT2 * K + k2) * norm,
  };
}

/** 2nd-order Butterworth low-pass biquad matching `scipy.signal.butter(2, fc / (fs / 2), 'low')`. */
export function butterworthLowPass2(fc: number, fs: number): BiquadCoeffs | undefined {
  if (!(fc > 0) || !(fs > 0) || fc >= 0.4 * fs) return undefined;
  const K = Math.tan((Math.PI * fc) / fs);
  const k2 = K * K;
  const norm = 1 / (1 + Math.SQRT2 * K + k2);
  return {
    b0: k2 * norm,
    b1: 2 * k2 * norm,
    b2: k2 * norm,
    a1: 2 * (k2 - 1) * norm,
    a2: (1 - Math.SQRT2 * K + k2) * norm,
  };
}

/** 2nd-order IIR notch filter matching `scipy.signal.iirnotch(f0, Q, fs)` to machine precision. */
export function iirNotch2(f0: number, fs: number, q = 30): BiquadCoeffs | undefined {
  if (!(f0 > 0) || !(fs > 0) || !(q > 0) || f0 >= 0.45 * fs) return undefined;
  const w0 = (2 * Math.PI * f0) / fs;
  const bw = w0 / q;
  // Exact -3 dB Orfanidis design matching scipy.signal.iirnotch (gb = 1/sqrt(2) -> beta = tan(bw/2)).
  const beta = Math.tan(bw / 2);
  const gain = 1 / (1 + beta);
  const b1 = -2 * gain * Math.cos(w0);
  return {
    b0: gain,
    b1,
    b2: gain,
    a1: b1,
    a2: 2 * gain - 1,
  };
}

/** Exact steady-state Direct Form II Transposed initial conditions matching `scipy.signal.lfilter_zi`. */
export function biquadSteadyStateZi(c: BiquadCoeffs): [number, number] {
  const denom = 1 + c.a1 + c.a2;
  if (Math.abs(denom) < 1e-15) return [0, 0];
  const z0 = (c.b1 + c.b2 - (c.a1 + c.a2) * c.b0) / denom;
  const z1 = c.b2 - c.a2 * (c.b0 + z0);
  return [z0, z1];
}

/**
 * Zero-phase forward-backward filtering (`scipy.signal.filtfilt`) of a single contiguous
 * finite signal segment using odd-reflection padding and exact steady-state `zi` initialization.
 */
export function filtfiltBiquad(input: Float64Array, c: BiquadCoeffs): Float64Array {
  const n = input.length;
  if (n < 4) return input.slice();
  const padlen = Math.min(9, n - 1);
  const extLen = n + 2 * padlen;
  const ext = new Float64Array(extLen);

  // Odd reflection at both boundaries: 2*x[0] - x[k], 2*x[n-1] - x[n-1-k]
  const x0 = input[0];
  const xEnd = input[n - 1];
  for (let k = 0; k < padlen; k++) {
    ext[k] = 2 * x0 - input[padlen - k];
  }
  ext.set(input, padlen);
  for (let k = 0; k < padlen; k++) {
    ext[padlen + n + k] = 2 * xEnd - input[n - 2 - k];
  }

  const [zi0, zi1] = biquadSteadyStateZi(c);
  const { b0, b1, b2, a1, a2 } = c;

  // Forward pass
  const fwd = new Float64Array(extLen);
  let s0 = zi0 * ext[0];
  let s1 = zi1 * ext[0];
  for (let i = 0; i < extLen; i++) {
    const x = ext[i];
    const y = b0 * x + s0;
    s0 = b1 * x - a1 * y + s1;
    s1 = b2 * x - a2 * y;
    fwd[i] = y;
  }

  // Backward pass
  const bwd = new Float64Array(extLen);
  s0 = zi0 * fwd[extLen - 1];
  s1 = zi1 * fwd[extLen - 1];
  for (let i = extLen - 1; i >= 0; i--) {
    const x = fwd[i];
    const y = b0 * x + s0;
    s0 = b1 * x - a1 * y + s1;
    s1 = b2 * x - a2 * y;
    bwd[i] = y;
  }

  return bwd.subarray(padlen, padlen + n).slice();
}

/** Builds the ordered chain of active biquads for a given channel sample rate `fs`. */
export function buildFilterChain(config: EegFilterConfig, fs: number): BiquadCoeffs[] {
  const chain: BiquadCoeffs[] = [];
  const hp = butterworthHighPass2(config.highPassHz, fs);
  if (hp) chain.push(hp);
  const lp = butterworthLowPass2(config.lowPassHz, fs);
  if (lp) chain.push(lp);
  const notch = iirNotch2(config.notchHz, fs, config.notchQ ?? 30);
  if (notch) chain.push(notch);
  return chain;
}

/** Recommended read-margin in seconds on each side of the viewport so `filtfilt` is scroll-invariant. */
export function filterContextMarginSec(config: EegFilterConfig): number {
  const hasAny = config.highPassHz > 0 || config.lowPassHz > 0 || config.notchHz > 0;
  if (!hasAny) return 0;
  const hpMargin = config.highPassHz > 0 ? 3 / config.highPassHz : 1.0;
  return Math.min(10, Math.max(1.5, hpMargin));
}

/**
 * Applies a biquad chain zero-phase to each contiguous finite run of `values`,
 * preserving non-finite samples (`NaN` / `±Infinity`) in place without poisoning neighbors.
 */
export function filterContiguousFiniteRuns(values: Float64Array, chain: BiquadCoeffs[]): Float64Array {
  if (chain.length === 0 || values.length === 0) return values.slice();
  const out = new Float64Array(values.length);
  let i = 0;
  while (i < values.length) {
    if (!Number.isFinite(values[i])) {
      out[i] = values[i];
      i++;
      continue;
    }
    const start = i;
    while (i < values.length && Number.isFinite(values[i])) i++;
    let run: Float64Array = values.subarray(start, i);
    if (run.length >= 4) {
      for (const bq of chain) {
        run = filtfiltBiquad(run, bq);
      }
    }
    out.set(run, start);
  }
  return out;
}

/** In-place iterative radix-2 Cooley-Tukey FFT. `re.length` MUST be a power of 2. */
export function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextRe;
      }
    }
  }
}

/**
 * Computes one-sided Welch power spectral density (µV²/Hz and dB) across one or more
 * disjoint signal segments, never spanning gaps or non-finite samples.
 * Matches `scipy.signal.welch(x, fs=fs, window='hann', nperseg=nperseg, noverlap=nperseg//2,
 * detrend='constant', scaling='density', return_onesided=True)`.
 */
export function computeWelchPsd(
  segments: Float64Array[],
  fs: number,
  requestedNperseg?: number,
): WelchPsdResult {
  if (!(fs > 0)) {
    return {
      freqs: new Float64Array(0),
      psd: new Float64Array(0),
      db: new Float64Array(0),
      df: 0,
      nperseg: 0,
      segmentCount: 0,
      fs,
      insufficientData: true,
      reason: "Invalid sample rate.",
    };
  }

  // Split every segment into contiguous finite runs.
  const runs: Float64Array[] = [];
  let maxRunLen = 0;
  for (const seg of segments) {
    let i = 0;
    while (i < seg.length) {
      if (!Number.isFinite(seg[i])) {
        i++;
        continue;
      }
      const start = i;
      while (i < seg.length && Number.isFinite(seg[i])) i++;
      const sub = seg.subarray(start, i);
      if (sub.length > 0) {
        runs.push(sub);
        if (sub.length > maxRunLen) maxRunLen = sub.length;
      }
    }
  }

  if (maxRunLen < 32) {
    return {
      freqs: new Float64Array(0),
      psd: new Float64Array(0),
      db: new Float64Array(0),
      df: 0,
      nperseg: 0,
      segmentCount: 0,
      fs,
      insufficientData: true,
      reason: "Need at least 32 contiguous finite samples in the visible window for Welch PSD.",
    };
  }

  // Pick a power-of-2 segment length (default ~2 s of data for ~0.5 Hz resolution, clamped to [64, 2048]).
  const defaultTarget = Math.min(2048, Math.max(64, 1 << Math.round(Math.log2(Math.max(64, fs * 2)))));
  const target = requestedNperseg && requestedNperseg >= 32 ? requestedNperseg : defaultTarget;
  let nperseg = 1;
  while ((nperseg << 1) <= Math.min(target, maxRunLen)) nperseg <<= 1;

  // Periodic Hann window matching scipy.signal.get_window("hann", nperseg, fftbins=True)
  const win = new Float64Array(nperseg);
  let winPower = 0;
  for (let k = 0; k < nperseg; k++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * k) / nperseg));
    win[k] = w;
    winPower += w * w;
  }

  const nBins = (nperseg >> 1) + 1;
  const acc = new Float64Array(nBins);
  const re = new Float64Array(nperseg);
  const im = new Float64Array(nperseg);
  const hop = Math.max(1, nperseg >> 1);
  let segmentCount = 0;

  for (const run of runs) {
    if (run.length < nperseg) continue;
    for (let off = 0; off + nperseg <= run.length; off += hop) {
      let mean = 0;
      for (let k = 0; k < nperseg; k++) mean += run[off + k];
      mean /= nperseg;

      for (let k = 0; k < nperseg; k++) {
        re[k] = (run[off + k] - mean) * win[k];
        im[k] = 0;
      }
      fftRadix2(re, im);

      for (let k = 0; k < nBins; k++) {
        acc[k] += re[k] * re[k] + im[k] * im[k];
      }
      segmentCount++;
    }
  }

  if (segmentCount === 0) {
    return {
      freqs: new Float64Array(0),
      psd: new Float64Array(0),
      db: new Float64Array(0),
      df: 0,
      nperseg,
      segmentCount: 0,
      fs,
      insufficientData: true,
      reason: "No contiguous segment long enough for PSD.",
    };
  }

  const freqs = new Float64Array(nBins);
  const psd = new Float64Array(nBins);
  const db = new Float64Array(nBins);
  const scale = 1 / (fs * winPower * segmentCount);
  const df = fs / nperseg;

  for (let k = 0; k < nBins; k++) {
    freqs[k] = k * df;
    const isInterior = k > 0 && k < nBins - 1;
    const p = acc[k] * scale * (isInterior ? 2 : 1);
    psd[k] = p;
    db[k] = 10 * Math.log10(Math.max(p, 1e-24));
  }

  return {
    freqs,
    psd,
    db,
    df,
    nperseg,
    segmentCount,
    fs,
    insufficientData: false,
  };
}

// ---------------------------------------------------------------------------
// 10-20 Bipolar Double-Banana Montage Derivation
// ---------------------------------------------------------------------------

const ALIAS_TO_CANONICAL: Record<string, string> = {
  T3: "T7",
  T4: "T8",
  T5: "P7",
  T6: "P8",
};

const DOUBLE_BANANA_PAIRS: [string, string][] = [
  // Left temporal
  ["FP1", "F7"], ["F7", "T7"], ["T7", "P7"], ["P7", "O1"],
  // Left parasagittal
  ["FP1", "F3"], ["F3", "C3"], ["C3", "P3"], ["P3", "O1"],
  // Right parasagittal
  ["FP2", "F4"], ["F4", "C4"], ["C4", "P4"], ["P4", "O2"],
  // Right temporal
  ["FP2", "F8"], ["F8", "T8"], ["T8", "P8"], ["P8", "O2"],
  // Midline
  ["FZ", "CZ"], ["CZ", "PZ"],
];

const KNOWN_ELECTRODES = new Set([
  "FP1", "FP2", "F7", "F3", "FZ", "F4", "F8",
  "T7", "C3", "CZ", "C4", "T8",
  "P7", "P3", "PZ", "P4", "P8",
  "O1", "O2", "OZ", "T3", "T4", "T5", "T6",
  "AF3", "AF4", "FC1", "FC2", "FC5", "FC6", "CP1", "CP2", "CP5", "CP6", "PO3", "PO4",
]);

interface ParsedElectrodeLabel {
  canonical: string;
  display: string;
  ref: string;
  alreadyBipolar: boolean;
}

export function parseElectrodeLabel(rawLabel: string): ParsedElectrodeLabel | undefined {
  let s = rawLabel.trim();
  s = s.replace(/^(?:EEG|MEG)\s+/i, "").trim();
  if (!s) return undefined;

  let ref = "";
  let alreadyBipolar = false;
  const dashIdx = s.indexOf("-");
  if (dashIdx > 0) {
    const left = s.slice(0, dashIdx).trim();
    const right = s.slice(dashIdx + 1).trim();
    const rightUpper = right.toUpperCase();
    if (/^(?:REF|LE|AR|AVG|CAR|A1|A2|M1|M2|G2|GND|COMMON|CZREF)$/i.test(rightUpper)) {
      s = left;
      ref = rightUpper;
    } else if (KNOWN_ELECTRODES.has(left.toUpperCase()) && KNOWN_ELECTRODES.has(rightUpper)) {
      alreadyBipolar = true;
      s = left;
    } else {
      return undefined;
    }
  }

  const upper = s.toUpperCase().replace(/\s+/g, "");
  const canonical = ALIAS_TO_CANONICAL[upper] ?? upper;
  if (!KNOWN_ELECTRODES.has(canonical)) return undefined;
  return { canonical, display: s, ref, alreadyBipolar };
}

export interface BipolarBuildResult {
  derivations: ChannelDerivation[];
  unavailableReason?: string;
}

export function buildDoubleBananaDerivations(channels: readonly EegChannelDescriptor[]): BipolarBuildResult {
  const byCanonical = new Map<string, { ch: EegChannelDescriptor; parsed: ParsedElectrodeLabel }[]>();
  let bipolarCount = 0;

  for (const ch of channels) {
    if (!ch.isEegEligible || voltageScaleToUv(ch.unit) === undefined) continue;
    const parsed = parseElectrodeLabel(ch.label);
    if (!parsed) continue;
    if (parsed.alreadyBipolar) {
      bipolarCount++;
      continue;
    }
    const list = byCanonical.get(parsed.canonical) ?? [];
    list.push({ ch, parsed });
    byCanonical.set(parsed.canonical, list);
  }

  if (bipolarCount >= 2 && byCanonical.size < 4) {
    return {
      derivations: [],
      unavailableReason: "Recording already appears to be stored in a bipolar montage.",
    };
  }

  const derivations: ChannelDerivation[] = [];
  for (const [posKey, negKey] of DOUBLE_BANANA_PAIRS) {
    const posList = byCanonical.get(posKey);
    const negList = byCanonical.get(negKey);
    // Skip missing or ambiguous duplicate electrodes.
    if (!posList || posList.length !== 1 || !negList || negList.length !== 1) continue;
    const pos = posList[0];
    const neg = negList[0];
    // Require compatible references, sample rates, and voltage units.
    if (pos.parsed.ref !== neg.parsed.ref) continue;
    if (Math.abs(pos.ch.sampleRate - neg.ch.sampleRate) >= 1e-3) continue;
    if (voltageScaleToUv(pos.ch.unit) === undefined || voltageScaleToUv(neg.ch.unit) === undefined) continue;
    derivations.push({
      id: `bipolar:${pos.ch.index}-${neg.ch.index}`,
      label: `${pos.parsed.display}-${neg.parsed.display}`,
      posIdx: pos.ch.index,
      negIdx: neg.ch.index,
      unit: "µV",
      sampleRate: pos.ch.sampleRate,
      isVoltage: true,
      isEegEligible: true,
    });
  }

  if (derivations.length === 0) {
    return {
      derivations: [],
      unavailableReason: "Fewer than 1 compatible 10–20 double-banana pair found (use Adjacent diff if desired).",
    };
  }
  return { derivations };
}

export function buildChannelDerivations(
  channels: readonly EegChannelDescriptor[],
  mode: EegMontageMode,
): { derivations: ChannelDerivation[]; unavailableReason?: string } {
  if (mode === "bipolar") {
    return buildDoubleBananaDerivations(channels);
  }
  if (mode === "adjacent") {
    const eegVoltage = channels.filter((c) => c.isEegEligible && voltageScaleToUv(c.unit) !== undefined);
    const derivations: ChannelDerivation[] = [];
    for (let i = 0; i + 1 < eegVoltage.length; i++) {
      const a = eegVoltage[i];
      const b = eegVoltage[i + 1];
      if (Math.abs(a.sampleRate - b.sampleRate) >= 1e-3) continue;
      derivations.push({
        id: `adj:${a.index}-${b.index}`,
        label: `${a.label}-${b.label}`,
        posIdx: a.index,
        negIdx: b.index,
        unit: "µV",
        sampleRate: a.sampleRate,
        isVoltage: true,
        isEegEligible: true,
      });
    }
    if (!derivations.length) {
      return { derivations: [], unavailableReason: "Need at least 2 sample-rate-aligned voltage EEG channels." };
    }
    return { derivations };
  }

  // Raw and CAR share 1-to-1 channel rows.
  return {
    derivations: channels.map((ch) => ({
      id: `${mode}:${ch.index}`,
      label: ch.label,
      posIdx: ch.index,
      unit: voltageScaleToUv(ch.unit) !== undefined ? "µV" : ch.unit,
      sampleRate: ch.sampleRate,
      isVoltage: voltageScaleToUv(ch.unit) !== undefined,
      isEegEligible: ch.isEegEligible,
    })),
  };
}

// ---------------------------------------------------------------------------
// BIDS *_events.tsv Matching & Parsing
// ---------------------------------------------------------------------------

/**
 * Derives the exact BIDS entity-matched events sidecar path by replacing `_eeg.<ext>`
 * with `_events.tsv`. Returns `undefined` for non-BIDS filenames so unrelated runs are
 * never mis-annotated.
 */
export function deriveBidsEventsPath(recordingPath: string): string | undefined {
  const m = /^(.+)_eeg\.(?:edf|bdf|vhdr|set|fif)$/i.exec(recordingPath.trim());
  if (!m) return undefined;
  return `${m[1]}_events.tsv`;
}

export const MAX_BIDS_EVENTS_BYTES = 2 * 1024 * 1024;
export const MAX_BIDS_EVENTS_ROWS = 50_000;

export function parseBidsEventsTsv(text: string): { events: ParsedBidsEvent[]; truncated: boolean } {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = cleaned.split(/\r?\n/);
  if (lines.length < 2) return { events: [], truncated: false };

  const header = lines[0].split("\t").map((col) => col.trim().toLowerCase());
  const onsetIdx = header.indexOf("onset");
  const durIdx = header.indexOf("duration");
  if (onsetIdx < 0) return { events: [], truncated: false };

  const labelIdx =
    header.indexOf("trial_type") >= 0
      ? header.indexOf("trial_type")
      : header.indexOf("value") >= 0
        ? header.indexOf("value")
        : header.indexOf("event_type") >= 0
          ? header.indexOf("event_type")
          : header.indexOf("description");

  const events: ParsedBidsEvent[] = [];
  let truncated = false;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    if (events.length >= MAX_BIDS_EVENTS_ROWS) {
      truncated = true;
      break;
    }
    const cols = line.split("\t");
    const onsetRaw = (cols[onsetIdx] ?? "").trim();
    if (!onsetRaw || onsetRaw.toLowerCase() === "n/a") continue;
    const onsetSec = Number(onsetRaw);
    if (!Number.isFinite(onsetSec)) continue;

    let durationSec = 0;
    if (durIdx >= 0) {
      const durRaw = (cols[durIdx] ?? "").trim();
      if (durRaw && durRaw.toLowerCase() !== "n/a") {
        const parsedDur = Number(durRaw);
        if (Number.isFinite(parsedDur) && parsedDur > 0) durationSec = parsedDur;
      }
    }

    let label = "event";
    if (labelIdx >= 0) {
      const rawLbl = (cols[labelIdx] ?? "").trim();
      if (rawLbl && rawLbl.toLowerCase() !== "n/a") label = rawLbl;
    }
    events.push({ onsetSec, durationSec, label, source: "bids" });
  }

  events.sort((a, b) => a.onsetSec - b.onsetSec);
  return { events, truncated };
}
