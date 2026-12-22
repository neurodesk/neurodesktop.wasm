/**
 * Zero-phase Butterworth / IIR notch filtering and voltage unit conversion for EEG traces.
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
