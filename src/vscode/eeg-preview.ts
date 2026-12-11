/**
 * Lightweight, zero-dependency EEG/Electrophysiology parser and interactive
 * multi-channel canvas trace renderer for VS Code (`neurodesk.eeg` editor pane).
 *
 * Supports:
 * - Full signal preview for EDF / EDF+ (`*.edf`), BDF / BDF+ (`*.bdf`), and
 *   BrainVision (`*.vhdr` + companion `.eeg` / `.vmrk`).
 * - Format metadata preview + JupyterLite handoff for FIF (`*.fif`) and EEGLAB (`*.set`).
 */

export interface EegChannelSummary {
  label: string;
  unit: string;
  sampleRateHz: number;
  samples: Float32Array;
}

export interface EegMarkerSummary {
  onsetSec: number;
  label: string;
}

export interface ParsedEegPreview {
  format: "EDF" | "BDF" | "BrainVision" | "FIF" | "EEGLAB";
  filename: string;
  subject?: string;
  recording?: string;
  startDate?: string;
  sampleRateHz: number;
  durationSec: number;
  totalChannels: number;
  channels: EegChannelSummary[];
  markers: EegMarkerSummary[];
  notes: string[];
}

const MAX_PREVIEW_CHANNELS = 32;
const MAX_PREVIEW_SAMPLES_PER_CH = 120_000;

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  const end = Math.min(bytes.byteLength, start + len);
  let out = "";
  for (let i = start; i < end; i++) {
    const c = bytes[i];
    out += c >= 32 && c < 127 ? String.fromCharCode(c) : " ";
  }
  return out.trim();
}

function parseNumber(raw: string, fallback: number): number {
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

export function parseEdfBdfPreview(bytes: Uint8Array, filename: string): ParsedEegPreview {
  if (bytes.byteLength < 256) {
    throw new Error(`Invalid EDF/BDF file (${bytes.byteLength} bytes < 256-byte header).`);
  }
  const isBdf = bytes[0] === 0xff && readAscii(bytes, 1, 7).startsWith("BIOSEMI");
  const format: "EDF" | "BDF" = isBdf ? "BDF" : "EDF";
  const subject = readAscii(bytes, 8, 80) || undefined;
  const recording = readAscii(bytes, 88, 80) || undefined;
  const startDate = `${readAscii(bytes, 168, 8)} ${readAscii(bytes, 176, 8)}`.trim() || undefined;
  const headerBytes = Math.trunc(parseNumber(readAscii(bytes, 184, 8), 0));
  const reservedField = readAscii(bytes, 192, 44);
  const isDiscontinuous = /^(EDF|BDF)\+D(?:\b|$)/i.test(reservedField);
  let numRecords = Math.trunc(parseNumber(readAscii(bytes, 236, 8), -1));
  const recordDurationSec = parseNumber(readAscii(bytes, 244, 8), 1);
  const numSignals = Math.trunc(parseNumber(readAscii(bytes, 252, 4), 0));

  if (numSignals <= 0 || numSignals > 4096) {
    throw new Error(`Invalid ${format} signal count: ${numSignals}.`);
  }
  const expectedHeaderBytes = 256 + numSignals * 256;
  if (headerBytes < expectedHeaderBytes || bytes.byteLength < expectedHeaderBytes) {
    throw new Error(`Truncated ${format} header (expected at least ${expectedHeaderBytes} bytes).`);
  }

  const labels: string[] = [];
  const units: string[] = [];
  const physMin: number[] = [];
  const physMax: number[] = [];
  const digMin: number[] = [];
  const digMax: number[] = [];
  const samplesPerRec: number[] = [];

  for (let i = 0; i < numSignals; i++) labels.push(readAscii(bytes, 256 + i * 16, 16) || `Ch${i + 1}`);
  for (let i = 0; i < numSignals; i++) units.push(readAscii(bytes, 256 + numSignals * 96 + i * 8, 8) || "uV");
  for (let i = 0; i < numSignals; i++) physMin.push(parseNumber(readAscii(bytes, 256 + numSignals * 104 + i * 8, 8), -1000));
  for (let i = 0; i < numSignals; i++) physMax.push(parseNumber(readAscii(bytes, 256 + numSignals * 112 + i * 8, 8), 1000));
  for (let i = 0; i < numSignals; i++) digMin.push(parseNumber(readAscii(bytes, 256 + numSignals * 120 + i * 8, 8), -32768));
  for (let i = 0; i < numSignals; i++) digMax.push(parseNumber(readAscii(bytes, 256 + numSignals * 128 + i * 8, 8), 32767));
  for (let i = 0; i < numSignals; i++) samplesPerRec.push(Math.max(0, Math.trunc(parseNumber(readAscii(bytes, 256 + numSignals * 216 + i * 8, 8), 0))));

  const bytesPerSample = isBdf ? 3 : 2;
  const recordByteLength = samplesPerRec.reduce((sum, n) => sum + n * bytesPerSample, 0);
  const availDataBytes = Math.max(0, bytes.byteLength - headerBytes);
  const maxRecordsFromBytes = recordByteLength > 0 ? Math.floor(availDataBytes / recordByteLength) : 0;
  if (numRecords < 0 || numRecords > maxRecordsFromBytes) {
    numRecords = maxRecordsFromBytes;
  }

  const safeRecordDur = recordDurationSec > 0 ? recordDurationSec : 1;
  const durationSec = numRecords * safeRecordDur;

  const signalIndices: number[] = [];
  for (let i = 0; i < numSignals; i++) {
    if (/^(EDF|BDF)\s+Annotations$/i.test(labels[i])) continue;
    if (samplesPerRec[i] <= 0) continue;
    signalIndices.push(i);
  }

  // Discontinuous EDF+D / BDF+D recordings carry non-contiguous TAL record onsets:
  // never flatten gaps onto a uniform timeline; direct users to the full JupyterLite EEG Viewer.
  if (isDiscontinuous) {
    const primaryRate = signalIndices.length > 0 ? samplesPerRec[signalIndices[0]] / safeRecordDur : 0;
    return {
      format,
      filename,
      subject,
      recording,
      startDate,
      sampleRateHz: primaryRate,
      durationSec,
      totalChannels: signalIndices.length,
      channels: [],
      markers: [],
      notes: [
        `Discontinuous ${format}+D recording detected (${numRecords} data records).`,
        "Open in JupyterLite EEG Viewer for full gap-aware TAL timeline and annotation rendering.",
      ],
    };
  }

  const plottedIndices = signalIndices.slice(0, MAX_PREVIEW_CHANNELS);
  const notes: string[] = [];
  if (signalIndices.length > plottedIndices.length) {
    notes.push(`Showing first ${plottedIndices.length} of ${signalIndices.length} signal channels.`);
  }

  // Compute byte offsets of each signal inside a data record
  const sigByteOffsetInRec: number[] = [];
  let running = 0;
  for (let i = 0; i < numSignals; i++) {
    sigByteOffsetInRec.push(running);
    running += samplesPerRec[i] * bytesPerSample;
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const channels: EegChannelSummary[] = [];

  for (const sigIdx of plottedIndices) {
    const spr = samplesPerRec[sigIdx];
    const totalSamples = numRecords * spr;
    const decimate = Math.max(1, Math.ceil(totalSamples / MAX_PREVIEW_SAMPLES_PER_CH));
    const outLen = Math.ceil(totalSamples / decimate);
    const out = new Float32Array(outLen);
    const dSpan = digMax[sigIdx] - digMin[sigIdx];
    const scale = dSpan !== 0 ? (physMax[sigIdx] - physMin[sigIdx]) / dSpan : 1;
    const dMin = digMin[sigIdx];
    const pMin = physMin[sigIdx];
    const sigOff = sigByteOffsetInRec[sigIdx];

    let outPos = 0;
    let sampleCursor = 0;
    for (let r = 0; r < numRecords; r++) {
      const recBase = headerBytes + r * recordByteLength + sigOff;
      for (let s = 0; s < spr; s++, sampleCursor++) {
        if (sampleCursor % decimate !== 0) continue;
        const pos = recBase + s * bytesPerSample;
        if (pos + bytesPerSample > bytes.byteLength) break;
        let rawVal: number;
        if (isBdf) {
          let u24 = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16);
          if (u24 & 0x800000) u24 |= ~0xffffff;
          rawVal = u24;
        } else {
          rawVal = dv.getInt16(pos, true);
        }
        if (outPos < outLen) {
          out[outPos++] = (rawVal - dMin) * scale + pMin;
        }
      }
    }
    const rawRate = spr / safeRecordDur;
    channels.push({
      label: labels[sigIdx],
      unit: units[sigIdx],
      sampleRateHz: rawRate / decimate,
      samples: out.subarray(0, outPos),
    });
  }

  const primaryRate = plottedIndices.length > 0 ? samplesPerRec[plottedIndices[0]] / safeRecordDur : 0;
  return {
    format,
    filename,
    subject,
    recording,
    startDate,
    sampleRateHz: primaryRate,
    durationSec,
    totalChannels: signalIndices.length,
    channels,
    markers: [],
    notes,
  };
}

export async function parseBrainVisionPreview(
  vhdrBytes: Uint8Array,
  filename: string,
  readSibling?: (siblingName: string) => Promise<Uint8Array | undefined>,
): Promise<ParsedEegPreview> {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(vhdrBytes);
  const lines = text.split(/\r?\n/);
  let section = "";
  let dataFile = "";
  let markerFile = "";
  let numChannels = 0;
  let samplingIntervalUs = 0;
  let binaryFormat = "INT_16";
  let dataOrientation = "MULTIPLEXED";
  const chLabels: string[] = [];
  const chUnits: string[] = [];
  const chResolutions: number[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (section === "Common Infos") {
      if (key === "DataFile") dataFile = val;
      else if (key === "MarkerFile") markerFile = val;
      else if (key === "NumberOfChannels") numChannels = Math.max(0, Math.trunc(Number(val) || 0));
      else if (key === "SamplingInterval") samplingIntervalUs = Number(val) || 0;
      else if (key === "DataOrientation") dataOrientation = val.toUpperCase();
    } else if (section === "Binary Infos") {
      if (key === "BinaryFormat") binaryFormat = val.toUpperCase();
    } else if (section === "Channel Infos" && /^Ch\d+$/i.test(key)) {
      const parts = val.split(",");
      chLabels.push((parts[0] ?? key).trim() || key);
      chResolutions.push(parseNumber(parts[2] ?? "1", 1) || 1);
      chUnits.push((parts[3] ?? "uV").trim() || "uV");
    }
  }

  const sampleRateHz = samplingIntervalUs > 0 ? 1_000_000 / samplingIntervalUs : 0;
  const totalChannels = Math.max(numChannels, chLabels.length);
  const notes: string[] = [];
  const channels: EegChannelSummary[] = [];
  const markers: EegMarkerSummary[] = [];
  let durationSec = 0;

  if (markerFile && readSibling && sampleRateHz > 0) {
    const vmrkBytes = await readSibling(markerFile).catch(() => undefined);
    if (vmrkBytes) {
      const vmrkText = new TextDecoder("utf-8", { fatal: false }).decode(vmrkBytes);
      for (const rawLine of vmrkText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!/^Mk\d+=/i.test(line)) continue;
        const rhs = line.slice(line.indexOf("=") + 1);
        const parts = rhs.split(",");
        const desc = (parts[1] || parts[0] || "Marker").trim();
        const pos = Math.trunc(Number(parts[2] ?? "0") || 0);
        if (pos > 0) {
          markers.push({ onsetSec: (pos - 1) / sampleRateHz, label: desc });
        }
      }
    }
  }

  if (dataFile && readSibling && totalChannels > 0 && sampleRateHz > 0) {
    const eegBytes = await readSibling(dataFile).catch(() => undefined);
    if (!eegBytes) {
      notes.push(`Companion data file "${dataFile}" not found alongside ${filename}.`);
    } else if (dataOrientation !== "MULTIPLEXED") {
      notes.push(`DataOrientation "${dataOrientation}" preview is available in the full JupyterLite EEG Viewer.`);
    } else if (
      binaryFormat !== "INT_16" &&
      binaryFormat !== "UINT_16" &&
      binaryFormat !== "INT_32" &&
      binaryFormat !== "UINT_32" &&
      binaryFormat !== "IEEE_FLOAT_32"
    ) {
      notes.push(
        `Unsupported BrainVision BinaryFormat "${binaryFormat}" — open in JupyterLite EEG Viewer or inspect with MNE-Python.`,
      );
    } else {
      const bps =
        binaryFormat === "IEEE_FLOAT_32" || binaryFormat === "INT_32" || binaryFormat === "UINT_32" ? 4 : 2;
      const frameBytes = totalChannels * bps;
      const totalFrames = frameBytes > 0 ? Math.floor(eegBytes.byteLength / frameBytes) : 0;
      durationSec = totalFrames / sampleRateHz;
      const plotted = Math.min(totalChannels, MAX_PREVIEW_CHANNELS);
      if (totalChannels > plotted) {
        notes.push(`Showing first ${plotted} of ${totalChannels} channels.`);
      }
      const decimate = Math.max(1, Math.ceil(totalFrames / MAX_PREVIEW_SAMPLES_PER_CH));
      const outLen = Math.ceil(totalFrames / decimate);
      const dv = new DataView(eegBytes.buffer, eegBytes.byteOffset, eegBytes.byteLength);
      for (let c = 0; c < plotted; c++) {
        const out = new Float32Array(outLen);
        const res = chResolutions[c] ?? 1;
        let p = 0;
        for (let f = 0; f < totalFrames; f += decimate) {
          const off = f * frameBytes + c * bps;
          if (off + bps > eegBytes.byteLength) break;
          let raw: number;
          if (binaryFormat === "IEEE_FLOAT_32") raw = dv.getFloat32(off, true);
          else if (binaryFormat === "INT_32") raw = dv.getInt32(off, true);
          else if (binaryFormat === "UINT_32") raw = dv.getUint32(off, true);
          else if (binaryFormat === "UINT_16") raw = dv.getUint16(off, true);
          else raw = dv.getInt16(off, true);
          out[p++] = raw * res;
        }
        channels.push({
          label: chLabels[c] ?? `Ch${c + 1}`,
          unit: chUnits[c] ?? "uV",
          sampleRateHz: sampleRateHz / decimate,
          samples: out.subarray(0, p),
        });
      }
    }
  }

  return {
    format: "BrainVision",
    filename,
    sampleRateHz,
    durationSec,
    totalChannels,
    channels,
    markers,
    notes,
  };
}

export async function parseEegPreviewFile(
  filename: string,
  bytes: Uint8Array,
  readSibling?: (siblingName: string) => Promise<Uint8Array | undefined>,
): Promise<ParsedEegPreview> {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".edf") || lower.endsWith(".bdf")) {
    return parseEdfBdfPreview(bytes, filename);
  }
  if (lower.endsWith(".vhdr")) {
    return parseBrainVisionPreview(bytes, filename, readSibling);
  }
  if (lower.endsWith(".fif")) {
    return {
      format: "FIF",
      filename,
      sampleRateHz: 0,
      durationSec: 0,
      totalChannels: 0,
      channels: [],
      markers: [],
      notes: [
        `Neuromag/MNE FIF file (${(bytes.byteLength / 1024).toFixed(1)} KiB).`,
        "Open in JupyterLite EEG Viewer or inspect with MNE-Python for full MEG/EEG waveform and sensor layout rendering.",
      ],
    };
  }
  return {
    format: "EEGLAB",
    filename,
    sampleRateHz: 0,
    durationSec: 0,
    totalChannels: 0,
    channels: [],
    markers: [],
    notes: [
      `EEGLAB .set file (${(bytes.byteLength / 1024).toFixed(1)} KiB).`,
      "Open in JupyterLite EEG Viewer for interactive waveform, spectral PSD, and ICA/ERP analysis.",
    ],
  };
}

/**
 * Mounts an interactive scrollable & zoomable multi-channel EEG trace preview
 * inside `container` and returns a clean `dispose()` callback.
 */
export function mountEegPreviewWidget(
  container: HTMLElement,
  parsed: ParsedEegPreview,
  opts?: {
    onOpenInJupyter?: () => void;
  },
): { dispose: () => void } {
  const root = document.createElement("div");
  root.className = "nd-vscode-eeg-root";
  root.setAttribute("data-testid", "vscode-eeg-root");
  root.style.cssText =
    "display:flex;flex-direction:column;width:100%;height:100%;background:#141518;color:#e6edf3;font:12px/1.4 system-ui,-apple-system,sans-serif;overflow:hidden;";

  const toolbar = document.createElement("div");
  toolbar.style.cssText =
    "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 10px;background:#1c1e24;border-bottom:1px solid #2b2f3a;flex-shrink:0;";

  const summary = document.createElement("span");
  summary.setAttribute("data-testid", "vscode-eeg-summary");
  summary.style.cssText = "font-weight:600;color:#fff;";
  const srText = parsed.sampleRateHz > 0 ? `${parsed.sampleRateHz.toFixed(1)} Hz` : "metadata only";
  const durText = parsed.durationSec > 0 ? `${parsed.durationSec.toFixed(1)} s` : "—";
  summary.textContent = `${parsed.format} · ${parsed.filename} · ${parsed.totalChannels} ch · ${srText} · ${durText}`;
  toolbar.append(summary);

  let windowSec = Math.min(10, Math.max(1, parsed.durationSec || 10));
  let offsetSec = 0;
  let uvPerDiv = 100;

  const btnCss =
    "padding:3px 8px;border:1px solid #394050;border-radius:4px;background:#272b36;color:#e6edf3;font-size:12px;cursor:pointer;";

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.textContent = "◀ Prev";
  prevBtn.style.cssText = btnCss;

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.textContent = "Next ▶";
  nextBtn.style.cssText = btnCss;

  const winSelect = document.createElement("select");
  winSelect.setAttribute("aria-label", "EEG time window");
  winSelect.style.cssText = btnCss;
  for (const sec of [2, 5, 10, 20, 30]) {
    const opt = document.createElement("option");
    opt.value = String(sec);
    opt.textContent = `${sec} s window`;
    if (sec === Math.round(windowSec)) opt.selected = true;
    winSelect.append(opt);
  }

  const gainSelect = document.createElement("select");
  gainSelect.setAttribute("aria-label", "EEG amplitude scale");
  gainSelect.style.cssText = btnCss;
  for (const g of [20, 50, 100, 250, 500]) {
    const opt = document.createElement("option");
    opt.value = String(g);
    opt.textContent = `±${g} µV`;
    if (g === uvPerDiv) opt.selected = true;
    gainSelect.append(opt);
  }

  const timeLabel = document.createElement("span");
  timeLabel.style.cssText = "color:#9aa7bd;font-variant-numeric:tabular-nums;";

  if (parsed.channels.length > 0) {
    toolbar.append(prevBtn, nextBtn, winSelect, gainSelect, timeLabel);
  }

  if (opts?.onOpenInJupyter) {
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.textContent = "Open Full EEG Viewer (JupyterLite)";
    openBtn.style.cssText =
      "margin-left:auto;padding:3px 9px;border:1px solid #3b82f6;border-radius:4px;background:#1d4ed8;color:#fff;font-size:12px;cursor:pointer;";
    openBtn.addEventListener("click", () => opts.onOpenInJupyter?.());
    toolbar.append(openBtn);
  }

  root.append(toolbar);

  if (parsed.notes.length > 0) {
    const noteBar = document.createElement("div");
    noteBar.style.cssText =
      "padding:6px 10px;background:#202531;border-bottom:1px solid #2b2f3a;color:#c9d1d9;font-size:11px;flex-shrink:0;";
    noteBar.textContent = parsed.notes.join(" · ");
    root.append(noteBar);
  }

  const canvasWrap = document.createElement("div");
  canvasWrap.style.cssText = "position:relative;flex:1 1 auto;min-height:160px;overflow:hidden;";
  const canvas = document.createElement("canvas");
  canvas.setAttribute("data-testid", "vscode-eeg-canvas");
  canvas.style.cssText = "width:100%;height:100%;display:block;";
  canvasWrap.append(canvas);
  root.append(canvasWrap);

  const scrubberWrap = document.createElement("div");
  scrubberWrap.style.cssText =
    "display:flex;align-items:center;gap:8px;padding:4px 10px;background:#1c1e24;border-top:1px solid #2b2f3a;flex-shrink:0;";
  const scrubber = document.createElement("input");
  scrubber.type = "range";
  scrubber.min = "0";
  scrubber.step = "0.1";
  scrubber.value = "0";
  scrubber.setAttribute("aria-label", "EEG timeline scrubber");
  scrubber.style.cssText = "flex:1 1 auto;";
  if (parsed.channels.length > 0 && parsed.durationSec > 0) {
    scrubberWrap.append(scrubber);
    root.append(scrubberWrap);
  }

  const clampOffset = () => {
    const maxOff = Math.max(0, parsed.durationSec - windowSec);
    offsetSec = Math.max(0, Math.min(maxOff, offsetSec));
    scrubber.max = String(maxOff);
    scrubber.value = String(offsetSec);
  };

  const draw = () => {
    const rect = canvasWrap.getBoundingClientRect();
    const width = Math.max(320, Math.floor(rect.width || 640));
    const height = Math.max(180, Math.floor(rect.height || 360));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#141518";
    ctx.fillRect(0, 0, width, height);

    if (parsed.channels.length === 0) {
      ctx.fillStyle = "#9aa7bd";
      ctx.font = "13px system-ui, sans-serif";
      ctx.fillText(
        `${parsed.format} metadata preview — click "Open Full EEG Viewer (JupyterLite)" for complete signal inspection.`,
        16,
        36,
      );
      return;
    }

    clampOffset();
    const endSec = Math.min(parsed.durationSec, offsetSec + windowSec);
    timeLabel.textContent = `${offsetSec.toFixed(1)}s – ${endSec.toFixed(1)}s / ${parsed.durationSec.toFixed(1)}s`;

    const leftPad = 72;
    const rightPad = 14;
    const topPad = 12;
    const bottomPad = 24;
    const plotW = Math.max(40, width - leftPad - rightPad);
    const plotH = Math.max(40, height - topPad - bottomPad);
    const nCh = parsed.channels.length;
    const rowH = plotH / nCh;

    // Vertical time grid
    const gridSteps = Math.max(2, Math.min(10, Math.round(windowSec)));
    ctx.strokeStyle = "#242834";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#8b949e";
    ctx.font = "10px monospace";
    for (let g = 0; g <= gridSteps; g++) {
      const frac = g / gridSteps;
      const x = leftPad + frac * plotW;
      ctx.beginPath();
      ctx.moveTo(x, topPad);
      ctx.lineTo(x, topPad + plotH);
      ctx.stroke();
      const t = offsetSec + frac * windowSec;
      ctx.fillText(`${t.toFixed(1)}s`, Math.min(width - 34, x - 10), height - 7);
    }

    // Event markers
    for (const mk of parsed.markers) {
      if (mk.onsetSec < offsetSec || mk.onsetSec > offsetSec + windowSec) continue;
      const x = leftPad + ((mk.onsetSec - offsetSec) / windowSec) * plotW;
      ctx.strokeStyle = "rgba(245, 196, 107, 0.7)";
      ctx.beginPath();
      ctx.moveTo(x, topPad);
      ctx.lineTo(x, topPad + plotH);
      ctx.stroke();
      ctx.fillStyle = "#f5c46b";
      ctx.fillText(mk.label.slice(0, 12), x + 3, topPad + 10);
    }

    // Channel waveforms
    for (let c = 0; c < nCh; c++) {
      const ch = parsed.channels[c];
      const yMid = topPad + (c + 0.5) * rowH;

      // Baseline + label
      ctx.strokeStyle = "#1e222c";
      ctx.beginPath();
      ctx.moveTo(leftPad, yMid);
      ctx.lineTo(leftPad + plotW, yMid);
      ctx.stroke();

      ctx.fillStyle = "#c9d1d9";
      ctx.font = "11px monospace";
      ctx.fillText(ch.label.slice(0, 9), 8, yMid + 4);

      if (ch.samples.length === 0 || ch.sampleRateHz <= 0) continue;
      const startIdx = Math.max(0, Math.floor(offsetSec * ch.sampleRateHz));
      const endIdx = Math.min(ch.samples.length - 1, Math.ceil((offsetSec + windowSec) * ch.sampleRateHz));
      if (endIdx <= startIdx) continue;

      // Compute local mean to remove DC offset for clean trace readability
      let mean = 0;
      let count = 0;
      const meanStride = Math.max(1, Math.floor((endIdx - startIdx) / 256));
      for (let i = startIdx; i <= endIdx; i += meanStride) {
        mean += ch.samples[i];
        count++;
      }
      if (count > 0) mean /= count;

      const pxScale = (rowH * 0.42) / Math.max(1e-6, uvPerDiv);
      const stride = Math.max(1, Math.floor((endIdx - startIdx) / (plotW * 2)));

      ctx.strokeStyle = c % 2 === 0 ? "#58a6ff" : "#7ee787";
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      let started = false;
      for (let i = startIdx; i <= endIdx; i += stride) {
        const t = i / ch.sampleRateHz;
        const x = leftPad + ((t - offsetSec) / windowSec) * plotW;
        const val = ch.samples[i] - mean;
        const dy = Math.max(-rowH * 0.48, Math.min(rowH * 0.48, -val * pxScale));
        const y = yMid + dy;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }
  };

  prevBtn.addEventListener("click", () => {
    offsetSec -= windowSec * 0.8;
    draw();
  });
  nextBtn.addEventListener("click", () => {
    offsetSec += windowSec * 0.8;
    draw();
  });
  winSelect.addEventListener("change", () => {
    windowSec = Math.max(1, Number(winSelect.value) || 10);
    draw();
  });
  gainSelect.addEventListener("change", () => {
    uvPerDiv = Math.max(1, Number(gainSelect.value) || 100);
    draw();
  });
  scrubber.addEventListener("input", () => {
    offsetSec = Number(scrubber.value) || 0;
    draw();
  });

  container.replaceChildren(root);
  draw();

  const ro = new ResizeObserver(() => draw());
  ro.observe(canvasWrap);

  return {
    dispose: () => {
      ro.disconnect();
      root.remove();
    },
  };
}
