/**
 * Pure TypeScript FFT, Welch PSD, and STFT Spectrogram kernels for the Neurodesk EEG Viewer.
 * Zero DOM dependencies so every algorithm can be verified directly against SciPy in Node tests.
 */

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

/** In-place iterative radix-2 Cooley-Tukey FFT. `re.length` MUST be a power of 2. */
export function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let tmp = re[i];
      re[i] = re[j];
      re[j] = tmp;
      tmp = im[i];
      im[i] = im[j];
      im[j] = tmp;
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
      let fMin = Number.POSITIVE_INFINITY;
      let fMax = Number.NEGATIVE_INFINITY;
      for (let k = 0; k < nperseg; k++) {
        const v = run[off + k];
        mean += v;
        if (v < fMin) fMin = v;
        if (v > fMax) fMax = v;
      }
      mean /= nperseg;
      const frameTol = 1e-12 * Math.max(1, Math.abs(fMin), Math.abs(fMax));
      if (fMax - fMin <= frameTol) {
        // Constant frame has exact zero AC energy; skip FFT to avoid ~1e-32 subtraction residue.
        segmentCount++;
        continue;
      }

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
    const centerSec =
      nCols === 1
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

export const EEG_CANONICAL_BANDS = [
  { name: "delta", loHz: 0.5, hiHz: 4 },
  { name: "theta", loHz: 4, hiHz: 8 },
  { name: "alpha", loHz: 8, hiHz: 13 },
  { name: "beta", loHz: 13, hiHz: 30 },
  { name: "gamma", loHz: 30, hiHz: 45 },
] as const;

export type EegBandName = (typeof EEG_CANONICAL_BANDS)[number]["name"];

export interface EegBandPowerSummary {
  totalPowerUv2: number;
  peakAlphaHz: number | null;
  bands: Record<
    EegBandName,
    {
      loHz: number;
      hiHz: number;
      powerUv2: number;
      relativePct: number;
    }
  >;
}

/**
 * Integrates one-sided Welch PSD (µV²/Hz) over `[loHz, hiHz]` using exact piecewise-linear
 * trapezoidal integration across FFT bin segments.
 */
export function integratePsdBand(
  freqs: ArrayLike<number>,
  psd: ArrayLike<number>,
  loHz: number,
  hiHz: number,
): number {
  const n = Math.min(freqs.length, psd.length);
  if (n < 2 || !(hiHz > loHz)) return 0;
  let power = 0;
  for (let k = 0; k < n - 1; k++) {
    const f0 = freqs[k];
    const f1 = freqs[k + 1];
    if (!(f1 > f0)) continue;
    const a = Math.max(f0, loHz);
    const b = Math.min(f1, hiHz);
    if (!(b > a)) continue;
    const p0 = psd[k];
    const p1 = psd[k + 1];
    if (!Number.isFinite(p0) || !Number.isFinite(p1)) continue;
    const span = f1 - f0;
    const pa = p0 + ((a - f0) / span) * (p1 - p0);
    const pb = p0 + ((b - f0) / span) * (p1 - p0);
    power += 0.5 * (pa + pb) * (b - a);
  }
  return power;
}

/**
 * Computes canonical EEG band powers (µV² and relative %) plus Peak Alpha Frequency (8–13 Hz)
 * directly from a `WelchPsdResult`.
 */
export function computeEegBandPowerFromPsd(result: WelchPsdResult): EegBandPowerSummary {
  const rawPowers: Record<EegBandName, number> = {
    delta: 0,
    theta: 0,
    alpha: 0,
    beta: 0,
    gamma: 0,
  };
  let totalPowerUv2 = 0;
  for (const band of EEG_CANONICAL_BANDS) {
    const p = integratePsdBand(result.freqs, result.psd, band.loHz, band.hiHz);
    rawPowers[band.name] = p;
    totalPowerUv2 += p;
  }

  // Require positive alpha power and a genuine interior local spectral peak within 8–13 Hz
  // with two measured finite neighbors (k in 1..nBins-2, p >= prev && p >= next && strictly > at least one)
  // so all-zero signals, pure 1/f monotonic decay, and rising Nyquist-edge spectra return `null`.
  let peakAlphaHz: number | null = null;
  let peakAlphaVal = 0;
  if (rawPowers.alpha > 0) {
    const nBins = result.freqs.length;
    for (let k = 1; k < nBins - 1; k++) {
      const f = result.freqs[k];
      if (f < 8 || f > 13) continue;
      const p = result.psd[k];
      const prev = result.psd[k - 1];
      const next = result.psd[k + 1];
      if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(prev) || !Number.isFinite(next)) continue;
      const isLocalPeak = p >= prev && p >= next && (p > prev || p > next);
      if (isLocalPeak && p > peakAlphaVal) {
        peakAlphaVal = p;
        peakAlphaHz = f;
      }
    }
  }

  const bands = {} as EegBandPowerSummary["bands"];
  for (const band of EEG_CANONICAL_BANDS) {
    const p = rawPowers[band.name];
    bands[band.name] = {
      loHz: band.loHz,
      hiHz: band.hiHz,
      powerUv2: p,
      relativePct: totalPowerUv2 > 0 ? (p / totalPowerUv2) * 100 : 0,
    };
  }
  return {
    totalPowerUv2,
    peakAlphaHz,
    bands,
  };
}
