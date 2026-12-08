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
 * Determines the power-of-2 Welch `nperseg` from contiguous finite runs BEFORE optional
 * `BAD_*` masking so toggling bad-segment exclusion never silently shifts frequency resolution `df`.
 */
export function chooseWelchNperseg(
  segments: readonly Float64Array[],
  fs: number,
  requestedNperseg?: number,
): number {
  if (!(fs > 0)) return 0;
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
      if (i - start > maxRunLen) maxRunLen = i - start;
    }
  }
  if (maxRunLen < 32) return 0;
  const defaultTarget = Math.min(2048, Math.max(64, 1 << Math.round(Math.log2(Math.max(64, fs * 2)))));
  const target = requestedNperseg && requestedNperseg >= 32 ? requestedNperseg : defaultTarget;
  let nperseg = 1;
  while ((nperseg << 1) <= Math.min(target, maxRunLen)) nperseg <<= 1;
  return nperseg;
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
  // When `requestedNperseg` is provided (e.g. locked pre-masking nperseg), keep nperseg fixed so Δf
  // never shifts silently after BAD_* masking; report insufficientData if no clean run fits it.
  const defaultTarget = Math.min(2048, Math.max(64, 1 << Math.round(Math.log2(Math.max(64, fs * 2)))));
  let nperseg = 1;
  if (requestedNperseg && requestedNperseg >= 32) {
    while ((nperseg << 1) <= requestedNperseg) nperseg <<= 1;
    if (maxRunLen < nperseg) {
      return {
        freqs: new Float64Array(0),
        psd: new Float64Array(0),
        db: new Float64Array(0),
        df: 0,
        nperseg: 0,
        segmentCount: 0,
        fs,
        insufficientData: true,
        reason: `No contiguous clean segment is long enough for locked Welch nperseg=${nperseg} (longest clean run: ${maxRunLen} samples).`,
      };
    }
  } else {
    while ((nperseg << 1) <= Math.min(defaultTarget, maxRunLen)) nperseg <<= 1;
  }
  if (nperseg < 32) {
    return {
      freqs: new Float64Array(0),
      psd: new Float64Array(0),
      db: new Float64Array(0),
      df: 0,
      nperseg: 0,
      segmentCount: 0,
      fs,
      insufficientData: true,
      reason: "No contiguous clean segment is long enough for Welch PSD.",
    };
  }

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

export function deriveBidsChannelsPath(recordingPath: string): string | undefined {
  const m = /^(.+)_eeg\.(?:edf|bdf|vhdr|set|fif)$/i.exec(recordingPath.trim());
  if (!m) return undefined;
  return `${m[1]}_channels.tsv`;
}

export const MAX_BIDS_CHANNELS_BYTES = 2 * 1024 * 1024;
export const MAX_BIDS_CHANNELS_ROWS = 10_000;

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

// ---------------------------------------------------------------------------
// STFT Spectrogram (Wave G — gap-aware, Welch-consistent density scaling)
// ---------------------------------------------------------------------------

export interface StftSpectrogramResult {
  timesSec: Float64Array;
  freqsHz: Float64Array;
  /** Row-major `(col * nFreqs + freqIdx)` in dB (10 * log10(µV²/Hz)); `NaN` for gap/non-finite columns. */
  dbGrid: Float64Array;
  validCols: Uint8Array;
  nCols: number;
  nFreqs: number;
  nperseg: number;
  minDb: number;
  maxDb: number;
  fs: number;
  insufficientData: boolean;
  reason?: string;
}

export interface StftSegmentInput {
  startSec: number;
  values: Float64Array;
}

/**
 * Computes a gap-aware one-sided STFT spectrogram in dB (`10 * log10(µV²/Hz)`)
 * using a periodic Hann window and the exact same `1 / (fs * sum(w²))` density
 * normalization as `computeWelchPsd`. Frames never span segment gaps and any
 * frame containing a non-finite sample is blanked (`NaN`).
 */
export function computeStftSpectrogram(
  segments: readonly StftSegmentInput[],
  fs: number,
  winStartSec: number,
  winEndSec: number,
  options: { nperseg?: number; maxCols?: number; maxFreqHz?: number } = {},
): StftSpectrogramResult {
  const empty = (reason: string): StftSpectrogramResult => ({
    timesSec: new Float64Array(0),
    freqsHz: new Float64Array(0),
    dbGrid: new Float64Array(0),
    validCols: new Uint8Array(0),
    nCols: 0,
    nFreqs: 0,
    nperseg: 0,
    minDb: -40,
    maxDb: 20,
    fs,
    insufficientData: true,
    reason,
  });

  if (!(fs > 0) || !(winEndSec > winStartSec)) {
    return empty("Invalid sample rate or time window.");
  }

  let maxSegLen = 0;
  for (const s of segments) {
    if (s.values.length > maxSegLen) maxSegLen = s.values.length;
  }
  if (maxSegLen < 32) {
    return empty("Need at least 32 contiguous samples in the visible window for STFT.");
  }

  // Choose power-of-2 window (~1s, clamped to [32, 512] and <= maxSegLen).
  const defaultTarget = Math.min(512, Math.max(32, 1 << Math.round(Math.log2(Math.max(32, fs)))));
  const target = options.nperseg && options.nperseg >= 32 ? Math.min(512, options.nperseg) : defaultTarget;
  let nperseg = 32;
  while ((nperseg << 1) <= Math.min(target, maxSegLen)) nperseg <<= 1;

  const maxCols = Math.max(16, Math.min(200, options.maxCols ?? 140));
  const winDurSec = winEndSec - winStartSec;
  const frameDurSec = nperseg / fs;
  if (winDurSec < frameDurSec * 0.99) {
    return empty("Visible window is shorter than one STFT frame.");
  }

  const naturalCols = Math.max(1, Math.floor(((winDurSec - frameDurSec) * fs) / Math.max(1, nperseg >> 2)) + 1);
  const nCols = Math.min(maxCols, naturalCols);
  const maxFreq = Math.min(options.maxFreqHz ?? 80, fs / 2);
  const fullBins = (nperseg >> 1) + 1;
  const df = fs / nperseg;
  let nFreqs = 0;
  for (let k = 0; k < fullBins; k++) {
    if (k * df <= maxFreq + 1e-9) nFreqs = k + 1;
  }
  if (nFreqs < 2) return empty("Frequency axis has fewer than 2 bins.");

  const win = new Float64Array(nperseg);
  let winPower = 0;
  for (let k = 0; k < nperseg; k++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * k) / nperseg));
    win[k] = w;
    winPower += w * w;
  }
  const scale = 1 / (fs * winPower);

  const freqsHz = new Float64Array(nFreqs);
  for (let k = 0; k < nFreqs; k++) freqsHz[k] = k * df;

  const timesSec = new Float64Array(nCols);
  const dbGrid = new Float64Array(nCols * nFreqs);
  dbGrid.fill(Number.NaN);
  const validCols = new Uint8Array(nCols);

  const re = new Float64Array(nperseg);
  const im = new Float64Array(nperseg);
  const halfFrameSec = frameDurSec / 2;
  let validCount = 0;
  let minDb = Infinity;
  let maxDb = -Infinity;

  for (let c = 0; c < nCols; c++) {
    const centerSec = nCols === 1
      ? winStartSec + winDurSec / 2
      : winStartSec + halfFrameSec + (c / (nCols - 1)) * Math.max(0, winDurSec - frameDurSec);
    timesSec[c] = centerSec;
    const frameStartSec = centerSec - halfFrameSec;

    // Locate a single contiguous segment that completely covers `[frameStartSec, frameStartSec + frameDurSec]`.
    let matchedSeg: StftSegmentInput | undefined;
    let startIdx = 0;
    for (const seg of segments) {
      const idx = Math.round((frameStartSec - seg.startSec) * fs);
      if (idx >= 0 && idx + nperseg <= seg.values.length) {
        matchedSeg = seg;
        startIdx = idx;
        break;
      }
    }
    if (!matchedSeg) continue;

    let mean = 0;
    let allFinite = true;
    for (let k = 0; k < nperseg; k++) {
      const v = matchedSeg.values[startIdx + k];
      if (!Number.isFinite(v)) {
        allFinite = false;
        break;
      }
      mean += v;
    }
    if (!allFinite) continue;
    mean /= nperseg;

    for (let k = 0; k < nperseg; k++) {
      re[k] = (matchedSeg.values[startIdx + k] - mean) * win[k];
      im[k] = 0;
    }
    fftRadix2(re, im);

    validCols[c] = 1;
    validCount++;
    const base = c * nFreqs;
    for (let k = 0; k < nFreqs; k++) {
      const isInterior = k > 0 && k < fullBins - 1;
      const psdVal = (re[k] * re[k] + im[k] * im[k]) * scale * (isInterior ? 2 : 1);
      const dbVal = 10 * Math.log10(Math.max(psdVal, 1e-24));
      dbGrid[base + k] = dbVal;
      if (k > 0) {
        if (dbVal < minDb) minDb = dbVal;
        if (dbVal > maxDb) maxDb = dbVal;
      }
    }
  }

  if (validCount === 0) {
    return empty("No complete finite STFT frame fits inside contiguous segments.");
  }
  if (!Number.isFinite(minDb) || !Number.isFinite(maxDb)) {
    minDb = -40;
    maxDb = 20;
  }

  return {
    timesSec,
    freqsHz,
    dbGrid,
    validCols,
    nCols,
    nFreqs,
    nperseg,
    minDb,
    maxDb,
    fs,
    insufficientData: false,
  };
}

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

// ---------------------------------------------------------------------------
// Lossless BIDS *_events.tsv Editor Model (Wave G)
// ---------------------------------------------------------------------------

export interface LosslessBidsEventRow {
  id: number;
  /** Original raw line preserved verbatim when untouched. */
  rawLine?: string;
  /** Parsed columns (maintained for edited/added rows). */
  cols: string[];
  onsetSec?: number;
  durationSec: number;
  label: string;
  editable: boolean;
  dirty: boolean;
}

function sanitizeTsvCell(text: string): string {
  return text.replace(/[\t\r\n]+/g, " ").trim() || "n/a";
}

/**
 * Lossless BIDS `*_events.tsv` document model that preserves exact raw headers,
 * column order, unknown columns, untouched rows (including `n/a` rows), BOM,
 * and CRLF/LF line endings. Refuses saving when truncated or malformed.
 */
export class LosslessBidsEventsModel {
  readonly headers: string[];
  readonly lineEnding: "\r\n" | "\n";
  readonly hasBom: boolean;
  readonly hadTrailingNewline: boolean;
  readonly onsetIdx: number;
  readonly durationIdx: number;
  labelIdx: number;
  readonly readOnlyReason?: string;

  private _rows: LosslessBidsEventRow[] = [];
  private _nextId = 1;
  private _dirty = false;

  private constructor(init: {
    headers: string[];
    lineEnding: "\r\n" | "\n";
    hasBom: boolean;
    hadTrailingNewline: boolean;
    onsetIdx: number;
    durationIdx: number;
    labelIdx: number;
    readOnlyReason?: string;
    rows: LosslessBidsEventRow[];
    nextId: number;
  }) {
    this.headers = init.headers;
    this.lineEnding = init.lineEnding;
    this.hasBom = init.hasBom;
    this.hadTrailingNewline = init.hadTrailingNewline;
    this.onsetIdx = init.onsetIdx;
    this.durationIdx = init.durationIdx;
    this.labelIdx = init.labelIdx;
    this.readOnlyReason = init.readOnlyReason;
    this._rows = init.rows;
    this._nextId = init.nextId;
  }

  static createEmpty(): LosslessBidsEventsModel {
    return new LosslessBidsEventsModel({
      headers: ["onset", "duration", "trial_type"],
      lineEnding: "\n",
      hasBom: false,
      hadTrailingNewline: true,
      onsetIdx: 0,
      durationIdx: 1,
      labelIdx: 2,
      rows: [],
      nextId: 1,
    });
  }

  static parse(rawText: string, options: { byteTruncated?: boolean } = {}): LosslessBidsEventsModel {
    const hasBom = rawText.charCodeAt(0) === 0xfeff;
    const text = hasBom ? rawText.slice(1) : rawText;
    const lineEnding: "\r\n" | "\n" = text.includes("\r\n") ? "\r\n" : "\n";
    const hadTrailingNewline = text.endsWith("\n");
    const rawLines = text.split(/\r?\n/);
    if (hadTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    if (rawLines.length === 0 || !rawLines[0].trim()) {
      return new LosslessBidsEventsModel({
        headers: ["onset", "duration", "trial_type"],
        lineEnding,
        hasBom,
        hadTrailingNewline: true,
        onsetIdx: 0,
        durationIdx: 1,
        labelIdx: 2,
        readOnlyReason: "Malformed events.tsv: empty file or missing header row.",
        rows: [],
        nextId: 1,
      });
    }

    const headers = rawLines[0].split("\t");
    const lower = headers.map((h) => h.trim().toLowerCase());
    const onsetIdx = lower.indexOf("onset");
    const durationIdx = lower.indexOf("duration");
    const labelIdx =
      lower.indexOf("trial_type") >= 0
        ? lower.indexOf("trial_type")
        : lower.indexOf("value") >= 0
          ? lower.indexOf("value")
          : lower.indexOf("event_type") >= 0
            ? lower.indexOf("event_type")
            : lower.indexOf("description");

    let readOnlyReason: string | undefined;
    if (options.byteTruncated) {
      readOnlyReason = `Events file exceeds ${MAX_BIDS_EVENTS_BYTES / (1024 * 1024)} MiB; opened read-only to prevent truncation on save.`;
    } else if (onsetIdx < 0) {
      readOnlyReason = "Malformed events.tsv: missing required 'onset' column.";
    }

    const rows: LosslessBidsEventRow[] = [];
    let nextId = 1;
    for (let i = 1; i < rawLines.length; i++) {
      const rawLine = rawLines[i];
      if (!rawLine) {
        rows.push({
          id: nextId++,
          rawLine,
          cols: [],
          durationSec: 0,
          label: "",
          editable: false,
          dirty: false,
        });
        continue;
      }
      if (rows.length >= MAX_BIDS_EVENTS_ROWS) {
        readOnlyReason ??= `Events file exceeds ${MAX_BIDS_EVENTS_ROWS.toLocaleString()} rows; opened read-only to prevent truncation on save.`;
        break;
      }
      const cols = rawLine.split("\t");
      const onsetRaw = onsetIdx >= 0 ? (cols[onsetIdx] ?? "").trim() : "";
      const onsetNum = onsetRaw && onsetRaw.toLowerCase() !== "n/a" ? Number(onsetRaw) : Number.NaN;
      const onsetSec = Number.isFinite(onsetNum) ? onsetNum : undefined;

      let durationSec = 0;
      if (durationIdx >= 0) {
        const durRaw = (cols[durationIdx] ?? "").trim();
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

      rows.push({
        id: nextId++,
        rawLine,
        cols,
        onsetSec,
        durationSec,
        label,
        editable: onsetSec !== undefined,
        dirty: false,
      });
    }

    return new LosslessBidsEventsModel({
      headers,
      lineEnding,
      hasBom,
      hadTrailingNewline,
      onsetIdx,
      durationIdx,
      labelIdx,
      readOnlyReason,
      rows,
      nextId,
    });
  }

  get canSave(): boolean {
    return !this.readOnlyReason;
  }

  get dirty(): boolean {
    return this._dirty;
  }

  markSaved(): void {
    this._dirty = false;
  }

  /** Returns all numeric-onset events sorted by onset for timeline display/editing. */
  events(): (ParsedBidsEvent & { id: number })[] {
    const out: (ParsedBidsEvent & { id: number })[] = [];
    for (const r of this._rows) {
      if (r.onsetSec === undefined) continue;
      out.push({
        id: r.id,
        onsetSec: r.onsetSec,
        durationSec: r.durationSec,
        label: r.label,
        source: "bids",
      });
    }
    out.sort((a, b) => a.onsetSec - b.onsetSec || a.id - b.id);
    return out;
  }

  private _ensureLabelColumn(): void {
    if (this.labelIdx >= 0) return;
    this.labelIdx = this.headers.length;
    this.headers.push("trial_type");
    for (const r of this._rows) {
      if (r.rawLine === "" && r.cols.length === 0) continue;
      const wasRagged = r.cols.length < this.labelIdx;
      while (r.cols.length < this.labelIdx) r.cols.push("n/a");
      r.cols.push("n/a");
      if (r.rawLine !== undefined) {
        r.rawLine = wasRagged ? r.cols.join("\t") : `${r.rawLine}\tn/a`;
      }
    }
  }

  addEvent(onsetSec: number, durationSec: number, label: string): number {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    if (!Number.isFinite(onsetSec) || onsetSec < 0) throw new Error("Event onset must be a finite non-negative number.");
    const safeDur = Number.isFinite(durationSec) && durationSec >= 0 ? durationSec : 0;
    const safeLabel = sanitizeTsvCell(label);
    if (this.labelIdx < 0 && safeLabel && safeLabel !== "n/a") {
      this._ensureLabelColumn();
    }

    const cols = new Array<string>(this.headers.length).fill("n/a");
    cols[this.onsetIdx] = Number(onsetSec.toFixed(4)).toString();
    if (this.durationIdx >= 0) cols[this.durationIdx] = Number(safeDur.toFixed(4)).toString();
    if (this.labelIdx >= 0) cols[this.labelIdx] = safeLabel;

    const id = this._nextId++;
    this._rows.push({
      id,
      cols,
      onsetSec,
      durationSec: safeDur,
      label: safeLabel,
      editable: true,
      dirty: true,
    });
    this._dirty = true;
    return id;
  }

  updateEvent(id: number, patch: { onsetSec?: number; durationSec?: number; label?: string }): boolean {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const row = this._rows.find((r) => r.id === id);
    if (!row || !row.editable) return false;

    if (patch.label !== undefined) {
      const lblPre = sanitizeTsvCell(patch.label);
      if (this.labelIdx < 0 && lblPre && lblPre !== "n/a") {
        this._ensureLabelColumn();
      }
    }

    const nextCols = row.cols.slice();
    while (nextCols.length < this.headers.length) nextCols.push("n/a");

    if (patch.onsetSec !== undefined) {
      if (!Number.isFinite(patch.onsetSec) || patch.onsetSec < 0) {
        throw new Error("Event onset must be a finite non-negative number.");
      }
      row.onsetSec = patch.onsetSec;
      nextCols[this.onsetIdx] = Number(patch.onsetSec.toFixed(4)).toString();
    }
    if (patch.durationSec !== undefined) {
      const d = Number.isFinite(patch.durationSec) && patch.durationSec >= 0 ? patch.durationSec : 0;
      row.durationSec = d;
      if (this.durationIdx >= 0) nextCols[this.durationIdx] = Number(d.toFixed(4)).toString();
    }
    if (patch.label !== undefined) {
      const lbl = sanitizeTsvCell(patch.label);
      row.label = lbl;
      if (this.labelIdx >= 0) nextCols[this.labelIdx] = lbl;
    }

    row.cols = nextCols;
    row.rawLine = undefined; // force serialization from updated cols while preserving untouched columns
    row.dirty = true;
    this._dirty = true;
    return true;
  }

  deleteEvent(id: number): boolean {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const idx = this._rows.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    this._rows.splice(idx, 1);
    this._dirty = true;
    return true;
  }

  serialize(): string {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const lines: string[] = [this.headers.join("\t")];
    for (const r of this._rows) {
      if (!r.dirty && r.rawLine !== undefined) {
        lines.push(r.rawLine);
      } else {
        lines.push(r.cols.join("\t"));
      }
    }
    const body = lines.join(this.lineEnding) + (this.hadTrailingNewline ? this.lineEnding : "");
    return this.hasBom ? `\ufeff${body}` : body;
  }
}

// ---------------------------------------------------------------------------
// Lossless BIDS *_channels.tsv Bad-Channel Editor Model (Wave M3)
// ---------------------------------------------------------------------------

export interface LosslessBidsChannelRow {
  id: number;
  rawLine?: string;
  cols: string[];
  name: string;
  status: "good" | "bad";
  description: string;
  dirty: boolean;
}

/**
 * Lossless BIDS `*_channels.tsv` model that preserves BOM, CRLF/LF line endings,
 * header order, unknown columns, and untouched rows verbatim. When adding `status`
 * or `status_description` columns to a TSV that omitted them, pads every non-empty
 * row with `"n/a"` so column counts remain valid.
 */
export class LosslessBidsChannelsModel {
  readonly headers: string[];
  readonly lineEnding: "\r\n" | "\n";
  readonly hasBom: boolean;
  readonly hadTrailingNewline: boolean;
  readonly nameIdx: number;
  private _statusIdx: number;
  private _descIdx: number;
  readonly readOnlyReason?: string;

  private _rows: LosslessBidsChannelRow[] = [];
  private _nextId = 1;
  private _dirty = false;

  private constructor(init: {
    headers: string[];
    lineEnding: "\r\n" | "\n";
    hasBom: boolean;
    hadTrailingNewline: boolean;
    nameIdx: number;
    statusIdx: number;
    descIdx: number;
    readOnlyReason?: string;
    rows: LosslessBidsChannelRow[];
    nextId: number;
  }) {
    this.headers = init.headers;
    this.lineEnding = init.lineEnding;
    this.hasBom = init.hasBom;
    this.hadTrailingNewline = init.hadTrailingNewline;
    this.nameIdx = init.nameIdx;
    this._statusIdx = init.statusIdx;
    this._descIdx = init.descIdx;
    this.readOnlyReason = init.readOnlyReason;
    this._rows = init.rows;
    this._nextId = init.nextId;
  }

  static createFromChannels(
    channels: readonly { label: string; unit?: string; isEegEligible?: boolean }[],
  ): LosslessBidsChannelsModel {
    const headers = ["name", "type", "units", "status", "status_description"];
    const rows: LosslessBidsChannelRow[] = [];
    let nextId = 1;
    const seen = new Set<string>();
    for (const ch of channels) {
      const name = ch.label.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const type = ch.isEegEligible === false ? "MISC" : "EEG";
      const units = ch.unit?.trim() ? sanitizeTsvCell(ch.unit) : "n/a";
      rows.push({
        id: nextId++,
        cols: [sanitizeTsvCell(name), type, units, "good", "n/a"],
        name,
        status: "good",
        description: "",
        dirty: true,
      });
    }
    return new LosslessBidsChannelsModel({
      headers,
      lineEnding: "\n",
      hasBom: false,
      hadTrailingNewline: true,
      nameIdx: 0,
      statusIdx: 3,
      descIdx: 4,
      rows,
      nextId,
    });
  }

  static parse(rawText: string, options: { byteTruncated?: boolean } = {}): LosslessBidsChannelsModel {
    const hasBom = rawText.charCodeAt(0) === 0xfeff;
    const text = hasBom ? rawText.slice(1) : rawText;
    const lineEnding: "\r\n" | "\n" = text.includes("\r\n") ? "\r\n" : "\n";
    const hadTrailingNewline = text.endsWith("\n");
    const rawLines = text.split(/\r?\n/);
    if (hadTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    if (rawLines.length === 0 || !rawLines[0].trim()) {
      return new LosslessBidsChannelsModel({
        headers: ["name", "type", "units", "status", "status_description"],
        lineEnding,
        hasBom,
        hadTrailingNewline: true,
        nameIdx: 0,
        statusIdx: 3,
        descIdx: 4,
        readOnlyReason: "Malformed channels.tsv: empty file or missing header row.",
        rows: [],
        nextId: 1,
      });
    }

    const headers = rawLines[0].split("\t");
    const lower = headers.map((h) => h.trim().toLowerCase());
    const nameIdx = lower.indexOf("name");
    const statusIdx = lower.indexOf("status");
    const descIdx = lower.indexOf("status_description");

    let readOnlyReason: string | undefined;
    if (options.byteTruncated) {
      readOnlyReason = `Channels file exceeds ${MAX_BIDS_CHANNELS_BYTES / (1024 * 1024)} MiB; opened read-only to prevent truncation on save.`;
    } else if (nameIdx < 0) {
      readOnlyReason = "Malformed channels.tsv: missing required 'name' column.";
    }

    const rows: LosslessBidsChannelRow[] = [];
    let nextId = 1;
    for (let i = 1; i < rawLines.length; i++) {
      const rawLine = rawLines[i];
      if (!rawLine) {
        rows.push({
          id: nextId++,
          rawLine,
          cols: [],
          name: "",
          status: "good",
          description: "",
          dirty: false,
        });
        continue;
      }
      if (rows.length >= MAX_BIDS_CHANNELS_ROWS) {
        readOnlyReason ??= `Channels file exceeds ${MAX_BIDS_CHANNELS_ROWS.toLocaleString()} rows; opened read-only to prevent truncation on save.`;
        break;
      }
      const cols = rawLine.split("\t");
      const name = nameIdx >= 0 ? (cols[nameIdx] ?? "").trim() : "";
      const rawStatus = statusIdx >= 0 ? (cols[statusIdx] ?? "").trim().toLowerCase() : "good";
      const status: "good" | "bad" = rawStatus === "bad" ? "bad" : "good";
      const rawDesc = descIdx >= 0 ? (cols[descIdx] ?? "").trim() : "";
      const description = rawDesc && rawDesc.toLowerCase() !== "n/a" ? rawDesc : "";
      rows.push({
        id: nextId++,
        rawLine,
        cols,
        name,
        status,
        description,
        dirty: false,
      });
    }

    return new LosslessBidsChannelsModel({
      headers,
      lineEnding,
      hasBom,
      hadTrailingNewline,
      nameIdx,
      statusIdx,
      descIdx,
      readOnlyReason,
      rows,
      nextId,
    });
  }

  get canSave(): boolean {
    return !this.readOnlyReason;
  }

  get dirty(): boolean {
    return this._dirty;
  }

  get statusIdx(): number {
    return this._statusIdx;
  }

  get descIdx(): number {
    return this._descIdx;
  }

  markSaved(): void {
    this._dirty = false;
  }

  /** Returns the set of exact trimmed channel names marked `bad`. */
  badChannelNames(): Set<string> {
    const out = new Set<string>();
    for (const r of this._rows) {
      if (r.name && r.status === "bad") out.add(r.name);
    }
    return out;
  }

  getStatus(name: string): { status: "good" | "bad"; description: string } {
    const key = name.trim();
    for (let i = this._rows.length - 1; i >= 0; i--) {
      if (this._rows[i].name === key) {
        return { status: this._rows[i].status, description: this._rows[i].description };
      }
    }
    return { status: "good", description: "" };
  }

  private _ensureColumn(colName: string, defaultVal: string): number {
    const existing = this.headers.findIndex((h) => h.trim().toLowerCase() === colName.toLowerCase());
    if (existing >= 0) return existing;
    const newIdx = this.headers.length;
    this.headers.push(colName);
    for (const r of this._rows) {
      if (!r.name && r.cols.length === 0) continue;
      while (r.cols.length < newIdx) r.cols.push("n/a");
      r.cols.push(defaultVal);
      r.rawLine = undefined;
      r.dirty = true;
    }
    return newIdx;
  }

  setChannelStatus(
    name: string,
    status: "good" | "bad",
    description?: string,
    fallbackMeta?: { unit?: string; isEegEligible?: boolean },
  ): boolean {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const key = name.trim();
    if (!key) return false;

    if (this._statusIdx < 0) {
      this._statusIdx = this._ensureColumn("status", "good");
    }
    const cleanDesc = description !== undefined ? description.replace(/[\t\r\n]+/g, " ").trim() : undefined;
    if (cleanDesc && this._descIdx < 0) {
      this._descIdx = this._ensureColumn("status_description", "n/a");
    }

    let matched = false;
    for (const r of this._rows) {
      if (r.name !== key) continue;
      matched = true;
      const nextCols = r.cols.slice();
      while (nextCols.length < this.headers.length) nextCols.push("n/a");
      nextCols[this._statusIdx] = status;
      if (cleanDesc !== undefined && this._descIdx >= 0) {
        nextCols[this._descIdx] = cleanDesc || "n/a";
        r.description = cleanDesc;
      } else if (status === "good" && description === undefined && this._descIdx >= 0) {
        nextCols[this._descIdx] = "n/a";
        r.description = "";
      }
      r.status = status;
      r.cols = nextCols;
      r.rawLine = undefined;
      r.dirty = true;
    }

    if (!matched) {
      const cols = new Array<string>(this.headers.length).fill("n/a");
      cols[this.nameIdx] = sanitizeTsvCell(key);
      cols[this._statusIdx] = status;
      if (this._descIdx >= 0) cols[this._descIdx] = cleanDesc || "n/a";
      const typeIdx = this.headers.findIndex((h) => h.trim().toLowerCase() === "type");
      if (typeIdx >= 0) cols[typeIdx] = fallbackMeta?.isEegEligible === false ? "MISC" : "EEG";
      const unitIdx = this.headers.findIndex((h) => h.trim().toLowerCase() === "units");
      if (unitIdx >= 0 && fallbackMeta?.unit) cols[unitIdx] = sanitizeTsvCell(fallbackMeta.unit);
      this._rows.push({
        id: this._nextId++,
        cols,
        name: key,
        status,
        description: cleanDesc ?? "",
        dirty: true,
      });
    }

    this._dirty = true;
    return true;
  }

  serialize(): string {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const lines: string[] = [this.headers.join("\t")];
    for (const r of this._rows) {
      if (!r.dirty && r.rawLine !== undefined) {
        lines.push(r.rawLine);
      } else if (r.cols.length === 0 && r.rawLine !== undefined) {
        lines.push(r.rawLine);
      } else {
        const padded = r.cols.slice();
        while (padded.length < this.headers.length) padded.push("n/a");
        lines.push(padded.join("\t"));
      }
    }
    const body = lines.join(this.lineEnding) + (this.hadTrailingNewline ? this.lineEnding : "");
    return this.hasBom ? `\ufeff${body}` : body;
  }
}

// ---------------------------------------------------------------------------
// Event-Locked ERP Averaging (Wave K2b)
// ---------------------------------------------------------------------------

export const MAX_ERP_EPOCHS = 200;

export interface ErpOptions {
  fs: number;
  /** Pre-stimulus duration in seconds (default 0.2 s = 200 ms). */
  preSec?: number;
  /** Post-stimulus duration in seconds (default 0.8 s = 800 ms). */
  postSec?: number;
  /** Baseline start relative to onset in seconds (default -preSec). */
  baselineStartSec?: number;
  /** Baseline end relative to onset in seconds (default 0). */
  baselineEndSec?: number;
  /** Peak-to-peak rejection threshold in µV (`<= 0` disables rejection, default 150). */
  rejectPeakToPeakUv?: number;
}

export interface ErpResult {
  available: boolean;
  reason?: string;
  fs: number;
  preSec: number;
  postSec: number;
  nPre: number;
  nPost: number;
  timesMs: Float64Array;
  meanUv: Float64Array;
  semUv: Float64Array;
  totalEvents: number;
  acceptedEpochs: number;
  rejectedArtifact: number;
  rejectedBad: number;
  skippedBoundary: number;
  truncated: boolean;
  peakLatencyMs: number;
  peakAmplitudeUv: number;
}

/**
 * Computes an event-locked ERP average from pre-extracted, scaled, montage-derived,
 * filtered single-channel epochs of identical length `round(preSec*fs) + round(postSec*fs) + 1`.
 *
 * Processing per epoch:
 * 1. Reject any epoch whose length mismatches or that contains non-finite samples (counted in `skippedBoundary`).
 * 2. Compute baseline mean over `[baselineStartSec, baselineEndSec)` and subtract it.
 * 3. If `rejectPeakToPeakUv > 0` and `(max - min) > rejectPeakToPeakUv`, reject as artifact.
 * 4. Accumulate running sum and sum-of-squares (O(nSamples) memory regardless of epoch count).
 * 5. Compute mean waveform, SEM (`sqrt(var_pop / N)`), and post-stimulus (`t >= 0`) max-abs peak.
 */
export function computeErpAverage(
  epochs: readonly Float64Array[],
  opts: ErpOptions,
  counts: { totalEvents?: number; skippedBoundary?: number; rejectedBad?: number; truncated?: boolean } = {},
): ErpResult {
  const fs = opts.fs;
  const preSec = Number.isFinite(opts.preSec) && (opts.preSec ?? 0) >= 0 ? (opts.preSec ?? 0.2) : 0.2;
  const postSec = Number.isFinite(opts.postSec) && (opts.postSec ?? 0) > 0 ? (opts.postSec ?? 0.8) : 0.8;
  const rejectUv = Number.isFinite(opts.rejectPeakToPeakUv) ? Math.max(0, opts.rejectPeakToPeakUv ?? 150) : 150;
  const nPre = Math.max(0, Math.round(preSec * (fs > 0 ? fs : 0)));
  const nPost = Math.max(0, Math.round(postSec * (fs > 0 ? fs : 0)));
  const nSamples = fs > 0 ? nPre + nPost + 1 : 0;

  let skippedBoundary = Math.max(0, counts.skippedBoundary ?? 0);
  const rejectedBad = Math.max(0, counts.rejectedBad ?? 0);
  const truncated = Boolean(counts.truncated);
  const totalEvents = Math.max(
    epochs.length + skippedBoundary + rejectedBad,
    counts.totalEvents ?? epochs.length + skippedBoundary + rejectedBad,
  );

  const emptyResult = (reason: string, rejectedArtifact = 0): ErpResult => ({
    available: false,
    reason,
    fs,
    preSec,
    postSec,
    nPre,
    nPost,
    timesMs: new Float64Array(0),
    meanUv: new Float64Array(0),
    semUv: new Float64Array(0),
    totalEvents,
    acceptedEpochs: 0,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
    peakLatencyMs: 0,
    peakAmplitudeUv: 0,
  });

  if (!(fs > 0) || nSamples < 3) {
    return emptyResult("Invalid sample rate or epoch window for ERP averaging.");
  }

  const baseStartSec = opts.baselineStartSec !== undefined && Number.isFinite(opts.baselineStartSec)
    ? opts.baselineStartSec
    : -preSec;
  const baseEndSec = opts.baselineEndSec !== undefined && Number.isFinite(opts.baselineEndSec)
    ? opts.baselineEndSec
    : 0;
  const b0 = Math.max(0, Math.min(nSamples, nPre + Math.round(baseStartSec * fs)));
  const b1 = Math.max(b0, Math.min(nSamples, nPre + Math.round(baseEndSec * fs)));

  const sum = new Float64Array(nSamples);
  const sumSq = new Float64Array(nSamples);
  const scratch = new Float64Array(nSamples);

  let acceptedEpochs = 0;
  let rejectedArtifact = 0;

  for (const ep of epochs) {
    if (!ep || ep.length !== nSamples) {
      skippedBoundary++;
      continue;
    }
    let allFinite = true;
    for (let k = 0; k < nSamples; k++) {
      if (!Number.isFinite(ep[k])) {
        allFinite = false;
        break;
      }
    }
    if (!allFinite) {
      skippedBoundary++;
      continue;
    }

    let baseMean = 0;
    if (b1 > b0) {
      for (let k = b0; k < b1; k++) baseMean += ep[k];
      baseMean /= b1 - b0;
    }

    let mn = Infinity;
    let mx = -Infinity;
    for (let k = 0; k < nSamples; k++) {
      const v = ep[k] - baseMean;
      scratch[k] = v;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }

    if (rejectUv > 0 && mx - mn > rejectUv) {
      rejectedArtifact++;
      continue;
    }

    for (let k = 0; k < nSamples; k++) {
      const v = scratch[k];
      sum[k] += v;
      sumSq[k] += v * v;
    }
    acceptedEpochs++;
  }

  if (acceptedEpochs === 0) {
    const badPart = rejectedBad > 0 ? `, ${rejectedBad} BAD-segment` : "";
    const detail = totalEvents === 0
      ? "No matching events found for ERP averaging."
      : `0/${totalEvents} epochs accepted (${rejectedArtifact} rejected > ${rejectUv} µV${badPart}, ${skippedBoundary} out-of-bounds/discontinuous).`;
    return emptyResult(detail, rejectedArtifact);
  }

  const timesMs = new Float64Array(nSamples);
  const meanUv = new Float64Array(nSamples);
  const semUv = new Float64Array(nSamples);

  let peakIdx = nPre;
  let peakAbs = -1;
  for (let k = 0; k < nSamples; k++) {
    const tMs = ((k - nPre) / fs) * 1000;
    timesMs[k] = tMs;
    const m = sum[k] / acceptedEpochs;
    meanUv[k] = m;
    const varPop = Math.max(0, sumSq[k] / acceptedEpochs - m * m);
    semUv[k] = acceptedEpochs > 1 ? Math.sqrt(varPop / acceptedEpochs) : 0;
    if (k >= nPre) {
      const absV = Math.abs(m);
      if (absV > peakAbs) {
        peakAbs = absV;
        peakIdx = k;
      }
    }
  }

  return {
    available: true,
    fs,
    preSec,
    postSec,
    nPre,
    nPost,
    timesMs,
    meanUv,
    semUv,
    totalEvents,
    acceptedEpochs,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
    peakLatencyMs: timesMs[peakIdx] ?? 0,
    peakAmplitudeUv: meanUv[peakIdx] ?? 0,
  };
}

export interface ErpDifferenceResult {
  available: boolean;
  reason?: string;
  fs: number;
  nPre: number;
  timesMs: Float64Array;
  meanUv: Float64Array;
  /** Independent combined standard error `sqrt(semA^2 + semB^2)`. */
  semUv: Float64Array;
  peakLatencyMs: number;
  peakAmplitudeUv: number;
}

/**
 * Computes the multi-condition ERP difference wave (`A − B`) with independent combined
 * standard error `sqrt(semA^2 + semB^2)` and post-stimulus (`t >= 0`) max-abs peak.
 */
export function computeErpDifference(
  erpA: ErpResult,
  erpB: ErpResult,
): ErpDifferenceResult {
  const empty = (reason: string): ErpDifferenceResult => ({
    available: false,
    reason,
    fs: erpA.fs,
    nPre: erpA.nPre,
    timesMs: new Float64Array(0),
    meanUv: new Float64Array(0),
    semUv: new Float64Array(0),
    peakLatencyMs: 0,
    peakAmplitudeUv: 0,
  });

  if (!erpA.available || erpA.acceptedEpochs <= 0) {
    return empty("Condition A has 0 accepted epochs.");
  }
  if (!erpB.available || erpB.acceptedEpochs <= 0) {
    return empty("Condition B has 0 accepted epochs.");
  }
  const n = erpA.meanUv.length;
  if (
    n < 3 ||
    erpB.meanUv.length !== n ||
    erpA.nPre !== erpB.nPre ||
    Math.abs(erpA.fs - erpB.fs) > 1e-6 ||
    Math.abs(erpA.preSec - erpB.preSec) > 1e-6 ||
    Math.abs(erpA.postSec - erpB.postSec) > 1e-6
  ) {
    return empty("Condition A and Condition B ERP grids do not match.");
  }

  const timesMs = new Float64Array(erpA.timesMs);
  const meanUv = new Float64Array(n);
  const semUv = new Float64Array(n);

  let peakIdx = erpA.nPre;
  let peakAbs = -1;
  for (let k = 0; k < n; k++) {
    const d = erpA.meanUv[k] - erpB.meanUv[k];
    meanUv[k] = d;
    semUv[k] = Math.hypot(erpA.semUv[k] ?? 0, erpB.semUv[k] ?? 0);
    if (k >= erpA.nPre) {
      const absV = Math.abs(d);
      if (absV > peakAbs) {
        peakAbs = absV;
        peakIdx = k;
      }
    }
  }

  return {
    available: true,
    fs: erpA.fs,
    nPre: erpA.nPre,
    timesMs,
    meanUv,
    semUv,
    peakLatencyMs: timesMs[peakIdx] ?? 0,
    peakAmplitudeUv: meanUv[peakIdx] ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Joint Multi-Channel ERP Averaging & Signed ERP Scalp Topomap (Wave M3)
// ---------------------------------------------------------------------------

export interface JointMultiChannelErpResult {
  available: boolean;
  reason?: string;
  fs: number;
  preSec: number;
  postSec: number;
  nPre: number;
  nPost: number;
  timesMs: Float64Array;
  totalEvents: number;
  acceptedEpochs: number;
  rejectedArtifact: number;
  rejectedBad: number;
  skippedBoundary: number;
  truncated: boolean;
  /** Map from channel label -> averaged ERP waveform (µV) over the exact same jointly accepted epochs. */
  channelMeansUv: Map<string, Float64Array>;
}

/**
 * Computes multi-channel ERP averages using strict JOINT epoch rejection:
 * an event is dropped across ALL electrodes if ANY included electrode has a boundary/non-finite
 * sample or exceeds `rejectPeakToPeakUv` after per-channel baseline subtraction.
 * This guarantees every electrode in a scalp topomap averages the exact same set of trials.
 */
export function computeJointMultiChannelErp(
  channelEpochs: readonly { label: string; epochs: readonly (Float64Array | undefined)[] }[],
  opts: ErpOptions,
  counts: { totalEvents?: number; skippedBoundary?: number; rejectedBad?: number; truncated?: boolean } = {},
): JointMultiChannelErpResult {
  const fs = opts.fs;
  const preSec = Number.isFinite(opts.preSec) && (opts.preSec ?? 0) >= 0 ? (opts.preSec ?? 0.2) : 0.2;
  const postSec = Number.isFinite(opts.postSec) && (opts.postSec ?? 0) > 0 ? (opts.postSec ?? 0.8) : 0.8;
  const rejectUv = Number.isFinite(opts.rejectPeakToPeakUv) ? Math.max(0, opts.rejectPeakToPeakUv ?? 150) : 150;
  const nPre = Math.max(0, Math.round(preSec * (fs > 0 ? fs : 0)));
  const nPost = Math.max(0, Math.round(postSec * (fs > 0 ? fs : 0)));
  const nSamples = fs > 0 ? nPre + nPost + 1 : 0;

  const eventCount = channelEpochs.length > 0 ? channelEpochs[0].epochs.length : 0;
  let skippedBoundary = Math.max(0, counts.skippedBoundary ?? 0);
  const rejectedBad = Math.max(0, counts.rejectedBad ?? 0);
  const truncated = Boolean(counts.truncated);
  const totalEvents = Math.max(
    eventCount + skippedBoundary + rejectedBad,
    counts.totalEvents ?? eventCount + skippedBoundary + rejectedBad,
  );

  const empty = (reason: string, rejectedArtifact = 0): JointMultiChannelErpResult => ({
    available: false,
    reason,
    fs,
    preSec,
    postSec,
    nPre,
    nPost,
    timesMs: new Float64Array(0),
    totalEvents,
    acceptedEpochs: 0,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
    channelMeansUv: new Map(),
  });

  if (channelEpochs.length === 0 || !(fs > 0) || nSamples < 3) {
    return empty("No eligible channels or invalid sample rate for ERP scalp topomap.");
  }

  const baseStartSec = opts.baselineStartSec !== undefined && Number.isFinite(opts.baselineStartSec)
    ? opts.baselineStartSec
    : -preSec;
  const baseEndSec = opts.baselineEndSec !== undefined && Number.isFinite(opts.baselineEndSec)
    ? opts.baselineEndSec
    : 0;
  const b0 = Math.max(0, Math.min(nSamples, nPre + Math.round(baseStartSec * fs)));
  const b1 = Math.max(b0, Math.min(nSamples, nPre + Math.round(baseEndSec * fs)));

  const nCh = channelEpochs.length;
  const sums = Array.from({ length: nCh }, () => new Float64Array(nSamples));
  const scratch = Array.from({ length: nCh }, () => new Float64Array(nSamples));

  let acceptedEpochs = 0;
  let rejectedArtifact = 0;

  for (let e = 0; e < eventCount; e++) {
    let boundaryBad = false;
    let artifactBad = false;

    for (let c = 0; c < nCh; c++) {
      const ep = channelEpochs[c].epochs[e];
      if (!ep || ep.length !== nSamples) {
        boundaryBad = true;
        break;
      }
      let allFinite = true;
      for (let k = 0; k < nSamples; k++) {
        if (!Number.isFinite(ep[k])) {
          allFinite = false;
          break;
        }
      }
      if (!allFinite) {
        boundaryBad = true;
        break;
      }

      let baseMean = 0;
      if (b1 > b0) {
        for (let k = b0; k < b1; k++) baseMean += ep[k];
        baseMean /= b1 - b0;
      }
      let mn = Infinity;
      let mx = -Infinity;
      const dst = scratch[c];
      for (let k = 0; k < nSamples; k++) {
        const v = ep[k] - baseMean;
        dst[k] = v;
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      if (rejectUv > 0 && mx - mn > rejectUv) {
        artifactBad = true;
      }
    }

    if (boundaryBad) {
      skippedBoundary++;
      continue;
    }
    if (artifactBad) {
      rejectedArtifact++;
      continue;
    }
    for (let c = 0; c < nCh; c++) {
      const dst = sums[c];
      const src = scratch[c];
      for (let k = 0; k < nSamples; k++) dst[k] += src[k];
    }
    acceptedEpochs++;
  }

  if (acceptedEpochs === 0) {
    return empty(
      totalEvents === 0
        ? "No matching events found for ERP topomap."
        : `0/${totalEvents} epochs accepted jointly across ${nCh} channels (${rejectedArtifact} rejected > ${rejectUv} µV, ${skippedBoundary} boundary).`,
      rejectedArtifact,
    );
  }

  const timesMs = new Float64Array(nSamples);
  for (let k = 0; k < nSamples; k++) {
    timesMs[k] = ((k - nPre) / fs) * 1000;
  }
  const channelMeansUv = new Map<string, Float64Array>();
  for (let c = 0; c < nCh; c++) {
    const mean = new Float64Array(nSamples);
    const s = sums[c];
    for (let k = 0; k < nSamples; k++) mean[k] = s[k] / acceptedEpochs;
    channelMeansUv.set(channelEpochs[c].label, mean);
  }

  return {
    available: true,
    fs,
    preSec,
    postSec,
    nPre,
    nPost,
    timesMs,
    totalEvents,
    acceptedEpochs,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
    channelMeansUv,
  };
}

export interface ErpTopomapElectrodePoint {
  canonical: string;
  label: string;
  x: number;
  y: number;
  amplitudeUv: number;
}

export interface ErpTopomapGridResult {
  available: boolean;
  reason?: string;
  sparseWarning?: string;
  gridSize: number;
  /** Row-major `gridSize × gridSize` interpolated signed µV values (`NaN` outside head circle). */
  valuesUv: Float64Array;
  /** Symmetric diverging color scale bound `[-maxAbsUv, +maxAbsUv]`. */
  maxAbsUv: number;
  latencyMs: number;
  conditionLabel: string;
  acceptedEpochs: number;
  rejectedArtifact: number;
  skippedBoundary: number;
  electrodes: ErpTopomapElectrodePoint[];
  montage: EegMontageMode;
}

/**
 * Computes a signed 2D 10–20 ERP scalp topography grid (µV) with a symmetric
 * `[-maxAbsUv, +maxAbsUv]` diverging scale. Explicitly disabled for bipolar/adjacent
 * montages or fewer than 4 spatially distributed mapped electrodes.
 */
export function computeErpTopomapGrid(
  channelSamples: readonly { label: string; amplitudeUv: number }[],
  montage: EegMontageMode,
  meta: {
    latencyMs: number;
    conditionLabel: string;
    acceptedEpochs: number;
    rejectedArtifact: number;
    skippedBoundary: number;
  },
  gridSize = 48,
): ErpTopomapGridResult {
  const unavailable = (reason: string): ErpTopomapGridResult => ({
    available: false,
    reason,
    gridSize,
    valuesUv: new Float64Array(0),
    maxAbsUv: 1,
    latencyMs: meta.latencyMs,
    conditionLabel: meta.conditionLabel,
    acceptedEpochs: meta.acceptedEpochs,
    rejectedArtifact: meta.rejectedArtifact,
    skippedBoundary: meta.skippedBoundary,
    electrodes: [],
    montage,
  });

  if (montage === "bipolar" || montage === "adjacent") {
    return unavailable("ERP scalp topomap is disabled for bipolar/adjacent difference montages (switch to Raw or CAR).");
  }

  const byCanonical = new Map<string, ErpTopomapElectrodePoint>();
  for (const ch of channelSamples) {
    if (!Number.isFinite(ch.amplitudeUv)) continue;
    const parsed = parseElectrodeLabel(ch.label);
    if (!parsed || parsed.alreadyBipolar) continue;
    const coord = ELECTRODE_2D_COORDS[parsed.canonical];
    if (!coord || byCanonical.has(parsed.canonical)) continue;
    byCanonical.set(parsed.canonical, {
      canonical: parsed.canonical,
      label: parsed.display,
      x: coord[0],
      y: coord[1],
      amplitudeUv: ch.amplitudeUv,
    });
  }

  const electrodes = [...byCanonical.values()];
  if (electrodes.length < 4) {
    return unavailable(
      `Need at least 4 good mapped 10–20 scalp electrodes for ERP topomap (found ${electrodes.length}).`,
    );
  }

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

  const valuesUv = new Float64Array(gridSize * gridSize);
  valuesUv.fill(Number.NaN);
  let maxAbsUv = 0;
  for (const el of electrodes) {
    const a = Math.abs(el.amplitudeUv);
    if (a > maxAbsUv) maxAbsUv = a;
  }
  const eps2 = 0.04;

  for (let row = 0; row < gridSize; row++) {
    const y = 1 - (2 * (row + 0.5)) / gridSize;
    for (let col = 0; col < gridSize; col++) {
      const x = -1 + (2 * (col + 0.5)) / gridSize;
      if (x * x + y * y > 1.0) continue;
      let wSum = 0;
      let valSum = 0;
      for (const el of electrodes) {
        const dx = x - el.x;
        const dy = y - el.y;
        const w = 1 / (dx * dx + dy * dy + eps2);
        wSum += w;
        valSum += w * el.amplitudeUv;
      }
      const v = wSum > 0 ? valSum / wSum : Number.NaN;
      valuesUv[row * gridSize + col] = v;
      if (Number.isFinite(v) && Math.abs(v) > maxAbsUv) {
        maxAbsUv = Math.abs(v);
      }
    }
  }

  if (!Number.isFinite(maxAbsUv) || maxAbsUv < 1e-3) {
    maxAbsUv = 1;
  }

  return {
    available: true,
    sparseWarning: electrodes.length < 8
      ? `Sparse montage (${electrodes.length} electrodes): interpolated scalp regions are approximate.`
      : undefined,
    gridSize,
    valuesUv,
    maxAbsUv,
    latencyMs: meta.latencyMs,
    conditionLabel: meta.conditionLabel,
    acceptedEpochs: meta.acceptedEpochs,
    rejectedArtifact: meta.rejectedArtifact,
    skippedBoundary: meta.skippedBoundary,
    electrodes,
    montage,
  };
}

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

// ---------------------------------------------------------------------------
// BIDS/MNE BAD_* Artifact Interval Masking (Wave O2)
// ---------------------------------------------------------------------------

export interface BadTimeInterval {
  startSec: number;
  endSec: number;
}

/**
 * Matches BIDS/MNE bad-segment annotations (`BAD`, `BAD_artifact`, `BAD_muscle`, etc., case-insensitive).
 */
export function isBadEventLabel(label: string): boolean {
  return /^bad/i.test(label.trim());
}

/**
 * Extracts and unions half-open `[onset, onset + duration)` bad intervals from events whose
 * label matches `isBadEventLabel` and whose duration is strictly positive (`durationSec > 0`).
 * Optionally clips to `[clipBounds.startSec, clipBounds.endSec]` and merges adjacent/overlapping
 * intervals within `1e-4 s`.
 */
export function extractBadIntervals(
  events: readonly Pick<ParsedBidsEvent, "onsetSec" | "durationSec" | "label">[],
  clipBounds?: { startSec: number; endSec: number },
): BadTimeInterval[] {
  const raw: BadTimeInterval[] = [];
  for (const ev of events) {
    if (!isBadEventLabel(ev.label)) continue;
    if (!Number.isFinite(ev.onsetSec) || !Number.isFinite(ev.durationSec) || ev.durationSec <= 0) continue;
    let s = ev.onsetSec;
    let e = ev.onsetSec + ev.durationSec;
    if (clipBounds) {
      s = Math.max(s, clipBounds.startSec);
      e = Math.min(e, clipBounds.endSec);
    }
    if (e > s) raw.push({ startSec: s, endSec: e });
  }
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const merged: BadTimeInterval[] = [{ ...raw[0] }];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    if (raw[i].startSec <= prev.endSec + 1e-4) {
      if (raw[i].endSec > prev.endSec) prev.endSec = raw[i].endSec;
    } else {
      merged.push({ ...raw[i] });
    }
  }
  return merged;
}

/** Total union duration (seconds) of merged `BadTimeInterval`s. */
export function computeBadIntervalsDurationSec(intervals: readonly BadTimeInterval[]): number {
  let total = 0;
  for (const iv of intervals) {
    if (Number.isFinite(iv.startSec) && Number.isFinite(iv.endSec) && iv.endSec > iv.startSec) {
      total += iv.endSec - iv.startSec;
    }
  }
  return total;
}

/**
 * MNE-aligned post-filter masking: clones contiguous filtered segments and sets any sample
 * whose timestamp `startSec + idx / fs` falls inside any half-open `[b.startSec, b.endSec)`
 * bad interval to `NaN`, preserving EDF+D gaps and sample indices.
 */
export function maskSegmentsWithBadIntervals(
  segments: readonly StftSegmentInput[],
  fs: number,
  badIntervals: readonly BadTimeInterval[],
): { segments: StftSegmentInput[]; maskedSamples: number } {
  if (!(fs > 0) || badIntervals.length === 0 || segments.length === 0) {
    return { segments: segments.map((s) => ({ startSec: s.startSec, values: s.values.slice() })), maskedSamples: 0 };
  }
  let maskedSamples = 0;
  const out: StftSegmentInput[] = segments.map((seg) => {
    const vals = seg.values.slice();
    const n = vals.length;
    if (n === 0) return { startSec: seg.startSec, values: vals };
    const segEnd = seg.startSec + n / fs;
    for (const bad of badIntervals) {
      if (bad.endSec <= seg.startSec || bad.startSec >= segEnd) continue;
      const i0 = Math.max(0, Math.floor((bad.startSec - seg.startSec) * fs - 1e-9));
      const i1 = Math.min(n, Math.ceil((bad.endSec - seg.startSec) * fs + 1e-9));
      for (let i = i0; i < i1; i++) {
        const t = seg.startSec + i / fs;
        if (t >= bad.startSec - 1e-9 && t < bad.endSec - 1e-12) {
          if (Number.isFinite(vals[i])) maskedSamples++;
          vals[i] = Number.NaN;
        }
      }
    }
    return { startSec: seg.startSec, values: vals };
  });
  return { segments: out, maskedSamples };
}

/** Returns true iff half-open epoch span `[startSec, endSec)` overlaps any `BAD_*` interval. */
export function intervalOverlapsBad(
  startSec: number,
  endSec: number,
  badIntervals: readonly BadTimeInterval[],
): boolean {
  if (!(endSec > startSec) || badIntervals.length === 0) return false;
  for (const b of badIntervals) {
    if (b.startSec < endSec - 1e-9 && b.endSec > startSec + 1e-9) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Event-Related Spectral Perturbation — ERSP (Wave O2)
// ---------------------------------------------------------------------------

export interface ErspOptions {
  fs: number;
  /** Displayed pre-stimulus duration in seconds (default 0.6 s). */
  preSec?: number;
  /** Displayed post-stimulus duration in seconds (default 1.0 s). */
  postSec?: number;
  /** Baseline start relative to onset in seconds (default -preSec). */
  baselineStartSec?: number;
  /** Baseline end relative to onset in seconds (default -0.05). */
  baselineEndSec?: number;
  /** Optional symmetric extra padding samples already prepended/appended to each epoch (`halfWin`). */
  padSamples?: number;
  /** Peak-to-peak rejection threshold in µV (`<= 0` disables, default 150). */
  rejectPeakToPeakUv?: number;
  /** Optional explicit power-of-2 window length (`nperseg`). */
  nperseg?: number;
  /** Maximum frequency in Hz (default 45 Hz, clamped to Nyquist). */
  maxFreqHz?: number;
  /** Maximum time columns (default 160, clamped to [16, 200]). */
  maxCols?: number;
}

export interface ErspResult {
  available: boolean;
  reason?: string;
  fs: number;
  preSec: number;
  postSec: number;
  baselineStartSec: number;
  baselineEndSec: number;
  nperseg: number;
  hopSamples: number;
  windowSec: number;
  dfHz: number;
  minReliableFreqHz: number;
  /** Center latencies in milliseconds (`length = nCols`). */
  timesMs: Float64Array;
  /** Frequencies in Hz (`length = nFreqs`). */
  freqsHz: Float64Array;
  /** Row-major `[col * nFreqs + freqIdx]` total-power ERSP in dB (`10 * log10(P_mean / B_mean)`), `NaN` when baseline <= 1e-24. */
  erspDbGrid: Float64Array;
  nCols: number;
  nFreqs: number;
  baselineFrameCount: number;
  minDb: number;
  maxDb: number;
  totalEvents: number;
  acceptedEpochs: number;
  rejectedArtifact: number;
  rejectedBad: number;
  skippedBoundary: number;
  truncated: boolean;
}

/**
 * Chooses a power-of-2 ERSP Hann window (<= 0.5 s, clamped to `[16, 512]`) that is
 * guaranteed to fit at least 2 full-support baseline frames inside `baselineSpanSec`
 * across all standard EEG sampling rates (64, 100, 128, 200, 250, 256, 400, 500, 512, 1000+ Hz).
 */
export function chooseErspNperseg(
  fs: number,
  requestedNperseg?: number,
  baselineSpanSec = 0.55,
): number {
  if (!(fs > 0)) return 64;
  if (requestedNperseg && requestedNperseg >= 16) {
    const clamped = Math.max(16, Math.min(512, requestedNperseg));
    let w = 16;
    while ((w << 1) <= clamped) w <<= 1;
    return w;
  }
  const hopEst = Math.max(1, Math.round(0.02 * fs));
  const baseLimit = baselineSpanSec > 0
    ? Math.floor(baselineSpanSec * fs) - 2 * hopEst
    : Math.floor(0.5 * fs);
  const maxTarget = Math.min(512, Math.floor(0.5 * fs), baseLimit > 0 ? baseLimit : Math.floor(0.5 * fs));
  const clamped = Math.max(16, maxTarget);
  let w = 16;
  while ((w << 1) <= clamped) w <<= 1;
  return w;
}

/**
 * Computes baseline-normalized Total-Power Event-Related Spectral Perturbation (ERSP, dB):
 *   1. Validates finite epochs & peak-to-peak threshold over the full passed epoch array.
 *   2. Computes periodic-Hann STFT density (`detrend='constant'`, `scaling='density'`) matching
 *      `scipy.signal.spectrogram(ep, fs=fs, window='hann', nperseg=W, noverlap=W-hop, detrend='constant', scaling='density', mode='psd')`.
 *   3. Averages linear power across accepted epochs.
 *   4. Computes baseline power `B(f)` strictly over frames whose FULL window support lies inside
 *      `[baselineStartSec, baselineEndSec]` (requiring >= 2 baseline frames; zero post-stimulus leakage).
 *   5. Outputs `10 * log10(P_mean(t, f) / B(f))` with `NaN` wherever `B(f) <= 1e-24` or non-finite.
 */
export function computeErsp(
  epochs: readonly Float64Array[],
  opts: ErspOptions,
  counts: { totalEvents?: number; skippedBoundary?: number; rejectedBad?: number; truncated?: boolean } = {},
): ErspResult {
  const fs = opts.fs;
  const preSec = Number.isFinite(opts.preSec) && (opts.preSec ?? 0) > 0 ? opts.preSec! : 0.6;
  const postSec = Number.isFinite(opts.postSec) && (opts.postSec ?? 0) > 0 ? opts.postSec! : 1.0;
  const baseStartSec = opts.baselineStartSec !== undefined && Number.isFinite(opts.baselineStartSec)
    ? opts.baselineStartSec
    : -preSec;
  const baseEndSec = opts.baselineEndSec !== undefined && Number.isFinite(opts.baselineEndSec)
    ? opts.baselineEndSec
    : Math.min(0, -0.05);
  const rejectUv = Number.isFinite(opts.rejectPeakToPeakUv) ? Math.max(0, opts.rejectPeakToPeakUv ?? 150) : 150;
  const nperseg = chooseErspNperseg(fs, opts.nperseg, Math.max(0, baseEndSec - baseStartSec));
  const padSamples = Math.max(0, Math.floor(opts.padSamples ?? 0));
  const nPre = fs > 0 ? Math.max(0, Math.round(preSec * fs)) : 0;
  const nPost = fs > 0 ? Math.max(0, Math.round(postSec * fs)) : 0;
  const nPreTotal = nPre + padSamples;
  const expectedLen = fs > 0 ? nPre + nPost + 1 + 2 * padSamples : 0;
  const windowSec = fs > 0 ? nperseg / fs : 0;
  const dfHz = fs > 0 ? fs / nperseg : 0;
  const minReliableFreqHz = windowSec > 0 ? 2 / windowSec : 0;

  let skippedBoundary = Math.max(0, counts.skippedBoundary ?? 0);
  const rejectedBad = Math.max(0, counts.rejectedBad ?? 0);
  const truncated = Boolean(counts.truncated);
  const totalEvents = Math.max(
    epochs.length + skippedBoundary + rejectedBad,
    counts.totalEvents ?? epochs.length + skippedBoundary + rejectedBad,
  );

  const empty = (reason: string, rejectedArtifact = 0, hopSamples = 1): ErspResult => ({
    available: false,
    reason,
    fs,
    preSec,
    postSec,
    baselineStartSec: baseStartSec,
    baselineEndSec: baseEndSec,
    nperseg,
    hopSamples,
    windowSec,
    dfHz,
    minReliableFreqHz,
    timesMs: new Float64Array(0),
    freqsHz: new Float64Array(0),
    erspDbGrid: new Float64Array(0),
    nCols: 0,
    nFreqs: 0,
    baselineFrameCount: 0,
    minDb: -6,
    maxDb: 6,
    totalEvents,
    acceptedEpochs: 0,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
  });

  if (!(fs > 0) || expectedLen < nperseg) {
    return empty(`Epoch length (${expectedLen} samples) is shorter than ERSP window (${nperseg} samples = ${windowSec.toFixed(2)} s).`);
  }

  const maxCols = Math.max(16, Math.min(200, opts.maxCols ?? 160));
  const targetHop = Math.max(1, Math.round(0.02 * fs));
  const availSpan = expectedLen - nperseg;
  let hop = targetHop;
  if (Math.floor(availSpan / hop) + 1 > maxCols) {
    hop = Math.max(1, Math.ceil(availSpan / Math.max(1, maxCols - 1)));
  }

  const allOffsets: number[] = [];
  const allStartsSec: number[] = [];
  const allCentersSec: number[] = [];
  const allEndsSec: number[] = [];
  for (let off = 0; off + nperseg <= expectedLen; off += hop) {
    allOffsets.push(off);
    allStartsSec.push((off - nPreTotal) / fs);
    allCentersSec.push((off + nperseg / 2 - nPreTotal) / fs);
    allEndsSec.push((off + nperseg - nPreTotal) / fs);
  }

  const baselineIdx: number[] = [];
  const displayIdx: number[] = [];
  for (let i = 0; i < allOffsets.length; i++) {
    if (allStartsSec[i] >= baseStartSec - 1e-9 && allEndsSec[i] <= baseEndSec + 1e-9) {
      baselineIdx.push(i);
    }
    if (allCentersSec[i] >= -preSec - 1e-9 && allCentersSec[i] <= postSec + 1e-9) {
      displayIdx.push(i);
    }
  }

  if (baselineIdx.length < 2) {
    const neededSec = (nperseg + hop) / fs;
    return empty(
      `Need at least 2 full-support baseline frames inside [${(baseStartSec * 1000).toFixed(0)}, ${(baseEndSec * 1000).toFixed(0)}] ms ` +
      `(window ${(windowSec * 1000).toFixed(0)} ms; require >= ${(neededSec * 1000).toFixed(0)} ms baseline span).`,
      0,
      hop,
    );
  }
  if (displayIdx.length < 2) {
    return empty("Fewer than 2 ERSP time frames fall inside the requested display window.", 0, hop);
  }

  const maxFreq = Math.min(opts.maxFreqHz ?? 45, fs / 2);
  const fullBins = (nperseg >> 1) + 1;
  let nFreqs = 0;
  for (let k = 0; k < fullBins; k++) {
    if (k * dfHz <= maxFreq + 1e-9) nFreqs = k + 1;
  }
  if (nFreqs < 2) {
    return empty("ERSP frequency axis has fewer than 2 bins.", 0, hop);
  }

  // Periodic Hann window matching scipy.signal.get_window("hann", nperseg, fftbins=True)
  const win = new Float64Array(nperseg);
  let winPower = 0;
  for (let k = 0; k < nperseg; k++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * k) / nperseg));
    win[k] = w;
    winPower += w * w;
  }
  const scale = 1 / (fs * winPower);

  const neededSet = new Set<number>([...displayIdx, ...baselineIdx]);
  const neededList = [...neededSet].sort((a, b) => a - b);
  const slotByAllIdx = new Map<number, number>();
  neededList.forEach((allIdx, slot) => slotByAllIdx.set(allIdx, slot));

  const powerSum = new Float64Array(neededList.length * nFreqs);
  const re = new Float64Array(nperseg);
  const im = new Float64Array(nperseg);
  let acceptedEpochs = 0;
  let rejectedArtifact = 0;

  for (const ep of epochs) {
    if (!ep || ep.length !== expectedLen) {
      skippedBoundary++;
      continue;
    }
    let mn = Infinity;
    let mx = -Infinity;
    let allFinite = true;
    for (let k = 0; k < expectedLen; k++) {
      const v = ep[k];
      if (!Number.isFinite(v)) {
        allFinite = false;
        break;
      }
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    if (!allFinite) {
      skippedBoundary++;
      continue;
    }
    if (rejectUv > 0 && mx - mn > rejectUv) {
      rejectedArtifact++;
      continue;
    }

    for (let slot = 0; slot < neededList.length; slot++) {
      const off = allOffsets[neededList[slot]];
      let mean = 0;
      for (let k = 0; k < nperseg; k++) mean += ep[off + k];
      mean /= nperseg;
      for (let k = 0; k < nperseg; k++) {
        re[k] = (ep[off + k] - mean) * win[k];
        im[k] = 0;
      }
      fftRadix2(re, im);
      const base = slot * nFreqs;
      for (let k = 0; k < nFreqs; k++) {
        const mag2 = re[k] * re[k] + im[k] * im[k];
        const twoSided = k === 0 || k === (nperseg >> 1) ? 1 : 2;
        powerSum[base + k] += mag2 * scale * twoSided;
      }
    }
    acceptedEpochs++;
  }

  if (acceptedEpochs === 0) {
    const badPart = rejectedBad > 0 ? `, ${rejectedBad} BAD-segment` : "";
    return empty(
      totalEvents === 0
        ? "No matching events found for ERSP."
        : `0/${totalEvents} epochs accepted (${rejectedArtifact} rejected > ${rejectUv} µV${badPart}, ${skippedBoundary} out-of-bounds/discontinuous).`,
      rejectedArtifact,
      hop,
    );
  }

  const baselinePower = new Float64Array(nFreqs);
  for (const bIdx of baselineIdx) {
    const slot = slotByAllIdx.get(bIdx)!;
    const base = slot * nFreqs;
    for (let k = 0; k < nFreqs; k++) {
      baselinePower[k] += powerSum[base + k] / acceptedEpochs;
    }
  }
  for (let k = 0; k < nFreqs; k++) {
    baselinePower[k] /= baselineIdx.length;
  }

  const nCols = displayIdx.length;
  const timesMs = new Float64Array(nCols);
  const freqsHz = new Float64Array(nFreqs);
  for (let k = 0; k < nFreqs; k++) freqsHz[k] = k * dfHz;

  const erspDbGrid = new Float64Array(nCols * nFreqs);
  let minDb = Infinity;
  let maxDb = -Infinity;

  for (let c = 0; c < nCols; c++) {
    const allIdx = displayIdx[c];
    timesMs[c] = allCentersSec[allIdx] * 1000;
    const slot = slotByAllIdx.get(allIdx)!;
    const srcBase = slot * nFreqs;
    const dstBase = c * nFreqs;
    for (let k = 0; k < nFreqs; k++) {
      const bPow = baselinePower[k];
      if (!Number.isFinite(bPow) || bPow <= 1e-24) {
        erspDbGrid[dstBase + k] = Number.NaN;
        continue;
      }
      const pMean = powerSum[srcBase + k] / acceptedEpochs;
      const db = 10 * Math.log10(Math.max(pMean, 1e-30) / bPow);
      erspDbGrid[dstBase + k] = db;
      if (Number.isFinite(db)) {
        if (db < minDb) minDb = db;
        if (db > maxDb) maxDb = db;
      }
    }
  }

  if (!Number.isFinite(minDb) || !Number.isFinite(maxDb)) {
    minDb = -6;
    maxDb = 6;
  }

  return {
    available: true,
    fs,
    preSec,
    postSec,
    baselineStartSec: baseStartSec,
    baselineEndSec: baseEndSec,
    nperseg,
    hopSamples: hop,
    windowSec,
    dfHz,
    minReliableFreqHz,
    timesMs,
    freqsHz,
    erspDbGrid,
    nCols,
    nFreqs,
    baselineFrameCount: baselineIdx.length,
    minDb,
    maxDb,
    totalEvents,
    acceptedEpochs,
    rejectedArtifact,
    rejectedBad,
    skippedBoundary,
    truncated,
  };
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
