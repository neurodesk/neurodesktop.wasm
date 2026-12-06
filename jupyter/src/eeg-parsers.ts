import type { NeurodeskBridge } from "./bridge";

export interface EegChannelInfo {
  /** Index within the signal-only channel array (0..N-1). */
  index: number;
  /** Original index in the file (used internally for byte offsets). */
  rawIndex: number;
  label: string;
  unit: string;
  sampleRate: number;
  /** True for EEG-compatible channels eligible for Common Average Reference (CAR). */
  isEegEligible: boolean;
}

export interface EegMarker {
  onsetSec: number;
  durationSec?: number;
  label: string;
}

export interface EegSegment {
  startSec: number;
  sampleRate: number;
  values: Float64Array;
}

export interface EegWindowData {
  startSec: number;
  windowSec: number;
  /** Keyed by signal channel index (`EegChannelInfo.index`). */
  segments: Map<number, EegSegment[]>;
  /** Any annotations/status markers discovered inside this window. */
  windowMarkers: EegMarker[];
}

export interface EegRecording {
  readonly format: "EDF" | "EDF+" | "BDF" | "BDF+" | "BrainVision";
  readonly path: string;
  readonly fileSize: number;
  readonly channels: readonly EegChannelInfo[];
  readonly durationSec: number;
  readonly discontinuous: boolean;
  readonly markers: readonly EegMarker[];
  readonly warnings: readonly string[];
  readWindow(
    startSec: number,
    windowSec: number,
    channelIndices: number[],
  ): Promise<EegWindowData>;
}

const NON_EEG_RE = /\b(eog|emg|ecg|ekg|resp|stim|trig|status|annot|misc|aux|acc|gyro|temp|pulse|spo2)\b/i;

function isEegChannel(label: string, unit: string): boolean {
  if (NON_EEG_RE.test(label)) return false;
  const u = unit.trim().toLowerCase();
  return u === "" || u === "uv" || u === "µv" || u === "μv" || u === "mv" || u === "v";
}

function ascii(bytes: Uint8Array, start: number, len: number): string {
  let out = "";
  const end = Math.min(bytes.length, start + len);
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out.trim();
}

function decodeTextWithCodepage(bytes: Uint8Array, codepage?: string): string {
  const cp = (codepage ?? "").trim().toLowerCase();
  if (cp === "utf-8" || cp === "utf8") {
    return new TextDecoder("utf-8").decode(bytes);
  }
  // BrainVision defaults to ANSI / Windows-1252 / Latin-1 (where 0xB5 is 'µ').
  try {
    return new TextDecoder("windows-1252").decode(bytes);
  } catch {
    return new TextDecoder("latin1").decode(bytes);
  }
}

/** Parses EDF+ / BDF+ TAL (Time-stamped Annotations List) bytes inside a single data record. */
function parseTalBlock(bytes: Uint8Array): { recordOnset?: number; markers: EegMarker[] } {
  const markers: EegMarker[] = [];
  let recordOnset: number | undefined;
  let pos = 0;

  while (pos < bytes.length) {
    // Skip leading NUL padding
    while (pos < bytes.length && bytes[pos] === 0) pos++;
    if (pos >= bytes.length) break;

    // A TAL ends with 0x14 0x00 (or end of buffer)
    let end = pos;
    while (end < bytes.length) {
      if (bytes[end] === 0x00) break;
      end++;
    }
    const talBytes = bytes.subarray(pos, end);
    pos = end + 1;

    // Split TAL on 0x14 (DC4)
    const parts: string[] = [];
    let pStart = 0;
    for (let i = 0; i <= talBytes.length; i++) {
      if (i === talBytes.length || talBytes[i] === 0x14) {
        parts.push(new TextDecoder("utf-8").decode(talBytes.subarray(pStart, i)));
        pStart = i + 1;
      }
    }
    if (!parts.length) continue;

    // First field: "+onset" or "+onset\x15duration"
    const timePart = parts[0];
    const [onsetStr, durStr] = timePart.split("\x15");
    const onset = Number(onsetStr);
    if (!Number.isFinite(onset)) continue;
    const duration = durStr !== undefined && durStr !== "" ? Number(durStr) : undefined;

    const labels = parts.slice(1).filter((s) => s.length > 0);
    if (recordOnset === undefined && labels.length === 0) {
      recordOnset = onset;
    } else {
      if (recordOnset === undefined) recordOnset = onset;
      for (const label of labels) {
        markers.push({
          onsetSec: onset,
          durationSec: duration !== undefined && Number.isFinite(duration) ? duration : undefined,
          label,
        });
      }
    }
  }

  return { recordOnset, markers };
}

interface EdfSignalMeta {
  rawIndex: number;
  label: string;
  unit: string;
  physMin: number;
  physMax: number;
  digMin: number;
  digMax: number;
  samplesPerRecord: number;
  byteOffsetInRecord: number;
  kind: "signal" | "annotations" | "status";
}

export async function openEdfOrBdf(bridge: NeurodeskBridge, path: string, fileSize: number): Promise<EegRecording> {
  if (fileSize < 256) {
    throw new Error("File is too small to be an EDF/BDF recording (<256 bytes).");
  }
  const fixed = await bridge.readRange(path, 0, 256);
  if (fixed.byteLength < 256) throw new Error("Could not read 256-byte EDF/BDF header.");

  const isBdf = fixed[0] === 0xff && ascii(fixed, 1, 7) === "BIOSEMI";
  const isEdf = ascii(fixed, 0, 8) === "0";
  if (!isBdf && !isEdf) {
    throw new Error("Unrecognized EDF/BDF header signature.");
  }

  const bytesPerSample = isBdf ? 3 : 2;
  const reserved = ascii(fixed, 192, 44);
  const isPlus = reserved.startsWith(isBdf ? "BDF+" : "EDF+");
  const discontinuous = reserved.startsWith("EDF+D") || reserved.startsWith("BDF+D");
  const headerBytes = Number(ascii(fixed, 184, 8));
  const declaredRecords = Number(ascii(fixed, 236, 8));
  const recordDuration = Number(ascii(fixed, 244, 8));
  const numSignals = Number(ascii(fixed, 252, 4));

  if (!Number.isInteger(numSignals) || numSignals <= 0 || numSignals > 2048) {
    throw new Error(`Invalid EDF/BDF signal count (${numSignals}).`);
  }
  const expectedHeaderBytes = 256 + numSignals * 256;
  if (!Number.isInteger(headerBytes) || headerBytes < expectedHeaderBytes || headerBytes > fileSize) {
    throw new Error(`Invalid EDF/BDF header length (${headerBytes}).`);
  }
  if (!Number.isFinite(recordDuration) || recordDuration < 0) {
    throw new Error(`Invalid EDF/BDF data record duration (${recordDuration}).`);
  }

  const sigHeader = await bridge.readRange(path, 256, numSignals * 256);
  if (sigHeader.byteLength < numSignals * 256) {
    throw new Error("Truncated EDF/BDF per-signal header.");
  }

  const warnings: string[] = [];
  const signals: EdfSignalMeta[] = [];
  let recordBytes = 0;

  const readField = (fieldOffset: number, fieldLen: number, idx: number) =>
    ascii(sigHeader, fieldOffset + idx * fieldLen, fieldLen);

  // Per EDF/BDF spec, each field array is contiguous across all `numSignals`:
  // label(16), transducer(80), physDim(8), physMin(8), physMax(8), digMin(8), digMax(8), prefilter(80), nSamples(8), reserved(32)
  const offLabel = 0;
  const offPhysDim = 96 * numSignals;
  const offPhysMin = 104 * numSignals;
  const offPhysMax = 112 * numSignals;
  const offDigMin = 120 * numSignals;
  const offDigMax = 128 * numSignals;
  const offSamples = 216 * numSignals;

  for (let i = 0; i < numSignals; i++) {
    const label = readField(offLabel, 16, i) || `Ch${i + 1}`;
    const unit = readField(offPhysDim, 8, i);
    const physMin = Number(readField(offPhysMin, 8, i));
    const physMax = Number(readField(offPhysMax, 8, i));
    const digMin = Number(readField(offDigMin, 8, i));
    const digMax = Number(readField(offDigMax, 8, i));
    const samplesPerRecord = Number(readField(offSamples, 8, i));
    if (!Number.isInteger(samplesPerRecord) || samplesPerRecord <= 0) {
      throw new Error(`Invalid samples-per-record (${samplesPerRecord}) for channel "${label}".`);
    }
    const lowerLabel = label.toLowerCase();
    let kind: EdfSignalMeta["kind"] = "signal";
    if (lowerLabel === "edf annotations" || lowerLabel === "bdf annotations") {
      kind = "annotations";
    } else if (isBdf && lowerLabel === "status") {
      kind = "status";
    }
    signals.push({
      rawIndex: i,
      label,
      unit,
      physMin: Number.isFinite(physMin) ? physMin : -1,
      physMax: Number.isFinite(physMax) ? physMax : 1,
      digMin: Number.isFinite(digMin) ? digMin : -32768,
      digMax: Number.isFinite(digMax) ? digMax : 32767,
      samplesPerRecord,
      byteOffsetInRecord: recordBytes,
      kind,
    });
    recordBytes += samplesPerRecord * bytesPerSample;
  }

  if (recordBytes <= 0) {
    throw new Error("EDF/BDF record byte width is zero.");
  }

  const availableRecords = Math.floor((fileSize - headerBytes) / recordBytes);
  let numRecords: number;
  if (!Number.isInteger(declaredRecords) || declaredRecords < 0) {
    numRecords = availableRecords;
    warnings.push(`Inferred ${numRecords} data record(s) from file size (header declared ${declaredRecords}).`);
  } else if (declaredRecords > availableRecords) {
    numRecords = availableRecords;
    warnings.push(`File is truncated: using ${availableRecords} of ${declaredRecords} declared records.`);
  } else {
    numRecords = declaredRecords;
  }

  const effRecDur = recordDuration > 0 ? recordDuration : 1;
  const signalMetaList = signals.filter((s) => s.kind === "signal");
  const annotChannels = signals.filter((s) => s.kind === "annotations");
  const statusChannels = signals.filter((s) => s.kind === "status");

  const channels: EegChannelInfo[] = signalMetaList.map((s, idx) => ({
    index: idx,
    rawIndex: s.rawIndex,
    label: s.label,
    unit: s.unit || "µV",
    sampleRate: s.samplesPerRecord / effRecDur,
    isEegEligible: isEegChannel(s.label, s.unit),
  }));

  // Index record onset timestamps for discontinuous EDF+D/BDF+D:
  // - <= 4096 records: eager linear index (also collects global markers).
  // - > 4096 records: exact on-demand O(log N) binary search over TAL record onsets.
  let recordOnsets: Float64Array | undefined;
  const onsetCache = new Map<number, number>();
  const globalMarkers: EegMarker[] = [];

  const readRecordOnset = async (r: number): Promise<number> => {
    const cached = onsetCache.get(r);
    if (cached !== undefined) return cached;
    if (annotChannels.length === 0) return r * effRecDur;
    const ann = annotChannels[0];
    const annLen = ann.samplesPerRecord * bytesPerSample;
    const off = headerBytes + r * recordBytes + ann.byteOffsetInRecord;
    const buf = await bridge.readRange(path, off, annLen);
    const parsed = parseTalBlock(buf);
    const onset = parsed.recordOnset ?? r * effRecDur;
    onsetCache.set(r, onset);
    return onset;
  };

  let baseOnsetSec = 0;
  let durationSec = numRecords * effRecDur;
  if (discontinuous && annotChannels.length > 0 && numRecords > 0) {
    if (numRecords <= 4096) {
      recordOnsets = new Float64Array(numRecords);
      for (let r = 0; r < numRecords; r++) {
        let onset = r * effRecDur;
        for (let ai = 0; ai < annotChannels.length; ai++) {
          const ann = annotChannels[ai];
          const annLen = ann.samplesPerRecord * bytesPerSample;
          const off = headerBytes + r * recordBytes + ann.byteOffsetInRecord;
          const buf = await bridge.readRange(path, off, annLen);
          const parsed = parseTalBlock(buf);
          if (ai === 0 && parsed.recordOnset !== undefined) {
            onset = parsed.recordOnset;
          }
          for (const m of parsed.markers) globalMarkers.push(m);
        }
        recordOnsets[r] = onset;
        onsetCache.set(r, onset);
      }
      baseOnsetSec = recordOnsets[0];
      durationSec = recordOnsets[numRecords - 1] + effRecDur;
    } else {
      baseOnsetSec = await readRecordOnset(0);
      const lastOnset = await readRecordOnset(numRecords - 1);
      durationSec = lastOnset + effRecDur;
    }
  } else if (isPlus && annotChannels.length > 0 && numRecords > 0) {
    // EDF+C/BDF+C records are contiguous starting from record 0's subsecond onset (e.g. +0.5 s).
    baseOnsetSec = await readRecordOnset(0);
    durationSec = baseOnsetSec + numRecords * effRecDur;
  }

  const format: EegRecording["format"] = isBdf
    ? (isPlus ? "BDF+" : "BDF")
    : (isPlus ? "EDF+" : "EDF");

  return {
    format,
    path,
    fileSize,
    channels,
    durationSec,
    discontinuous,
    markers: globalMarkers,
    warnings,

    async readWindow(startSec, windowSec, channelIndices): Promise<EegWindowData> {
      const segments = new Map<number, EegSegment[]>();
      const windowMarkers: EegMarker[] = [];
      for (const ci of channelIndices) segments.set(ci, []);
      if (numRecords === 0 || windowSec <= 0) {
        return { startSec, windowSec, segments, windowMarkers };
      }

      const endSec = startSec + windowSec;
      const recIndices: number[] = [];
      if (recordOnsets) {
        for (let r = 0; r < numRecords; r++) {
          const rStart = recordOnsets[r];
          const rEnd = rStart + effRecDur;
          if (rEnd > startSec && rStart < endSec) recIndices.push(r);
        }
      } else if (discontinuous && annotChannels.length > 0) {
        // Exact O(log N) binary search for first EDF+D record with onset + effRecDur > startSec.
        let lo = 0;
        let hi = numRecords;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          const onset = await readRecordOnset(mid);
          if (onset + effRecDur <= startSec) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }
        for (let r = lo; r < numRecords; r++) {
          const rStart = await readRecordOnset(r);
          if (rStart >= endSec) break;
          if (rStart + effRecDur > startSec) {
            recIndices.push(r);
            if ((r - recIndices[0] + 1) * recordBytes > 32 * 1024 * 1024) {
              throw new Error("Requested time window exceeds 32 MiB; select a shorter time window.");
            }
          }
        }
      } else {
        const firstRec = Math.max(0, Math.floor((startSec - baseOnsetSec) / effRecDur));
        const lastRec = Math.min(numRecords - 1, Math.floor((endSec - baseOnsetSec - 1e-9) / effRecDur));
        for (let r = firstRec; r <= lastRec; r++) {
          const rStart = baseOnsetSec + r * effRecDur;
          if (rStart + effRecDur > startSec && rStart < endSec) recIndices.push(r);
        }
      }

      if (!recIndices.length) return { startSec, windowSec, segments, windowMarkers };

      // Read contiguous range of records in one bounded readRange call (capped at 32 MiB per window).
      const minRec = recIndices[0];
      const maxRec = recIndices[recIndices.length - 1];
      const spanRecords = maxRec - minRec + 1;
      const totalBytes = spanRecords * recordBytes;
      if (totalBytes > 32 * 1024 * 1024) {
        throw new Error("Requested time window exceeds 32 MiB; select a shorter time window.");
      }

      // Seed BDF Status previous trigger codes from the final sample of record minRec - 1 so
      // pulses held across a window or record boundary never re-trigger duplicate markers.
      const prevStatusCode = new Map<number, number>();
      if (statusChannels.length > 0 && minRec > 0) {
        const prevStart = recordOnsets
          ? recordOnsets[minRec - 1]
          : (discontinuous && annotChannels.length > 0 ? await readRecordOnset(minRec - 1) : baseOnsetSec + (minRec - 1) * effRecDur);
        const curStart = recordOnsets
          ? recordOnsets[minRec]
          : (discontinuous && annotChannels.length > 0 ? await readRecordOnset(minRec) : baseOnsetSec + minRec * effRecDur);
        if (Math.abs(curStart - (prevStart + effRecDur)) <= 1e-3) {
          for (const stCh of statusChannels) {
            const lastSampleOff =
              headerBytes + (minRec - 1) * recordBytes + stCh.byteOffsetInRecord + (stCh.samplesPerRecord - 1) * 3;
            const prevBytes = await bridge.readRange(path, lastSampleOff, 2);
            if (prevBytes.byteLength >= 2) {
              prevStatusCode.set(stCh.rawIndex, prevBytes[0] | (prevBytes[1] << 8));
            }
          }
        }
      }

      const raw = await bridge.readRange(path, headerBytes + minRec * recordBytes, totalBytes);
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

      const decodeChannelSample = (sig: EdfSignalMeta, bytePos: number): number => {
        let dig: number;
        if (isBdf) {
          const b0 = raw[bytePos];
          const b1 = raw[bytePos + 1];
          const b2 = raw[bytePos + 2];
          // Exact 24-bit signed little-endian two's complement sign extension.
          dig = ((b0 | (b1 << 8) | (b2 << 16)) << 8) >> 8;
        } else {
          dig = dv.getInt16(bytePos, true);
        }
        const digSpan = sig.digMax - sig.digMin;
        if (digSpan === 0) return sig.physMin;
        return ((dig - sig.digMin) / digSpan) * (sig.physMax - sig.physMin) + sig.physMin;
      };

      let prevRecEnd: number | undefined;
      for (const r of recIndices) {
        const recRelByte = (r - minRec) * recordBytes;
        if (recRelByte + recordBytes > raw.byteLength) break;

        let recStart = recordOnsets ? recordOnsets[r] : (onsetCache.get(r) ?? (baseOnsetSec + r * effRecDur));
        // Extract EDF+/BDF+ annotations from this record if present and not already indexed globally.
        if (annotChannels.length > 0 && !recordOnsets) {
          for (let ai = 0; ai < annotChannels.length; ai++) {
            const ann = annotChannels[ai];
            const aOff = recRelByte + ann.byteOffsetInRecord;
            const aLen = ann.samplesPerRecord * bytesPerSample;
            const parsed = parseTalBlock(raw.subarray(aOff, aOff + aLen));
            if (ai === 0 && parsed.recordOnset !== undefined) {
              recStart = parsed.recordOnset;
              onsetCache.set(r, recStart);
            }
            for (const m of parsed.markers) windowMarkers.push(m);
          }
        }
        // Reset BDF Status carry-over across discontinuous gaps.
        if (prevRecEnd !== undefined && Math.abs(recStart - prevRecEnd) > 1e-3) {
          prevStatusCode.clear();
        }
        // Extract rising-edge trigger codes from BDF Status channel (carrying prevCode across records).
        for (const stCh of statusChannels) {
          const sOff = recRelByte + stCh.byteOffsetInRecord;
          let prevCode = prevStatusCode.get(stCh.rawIndex) ?? 0;
          for (let s = 0; s < stCh.samplesPerRecord; s++) {
            const p = sOff + s * 3;
            const code = raw[p] | (raw[p + 1] << 8);
            if (code !== 0 && code !== prevCode) {
              windowMarkers.push({
                onsetSec: recStart + (s / stCh.samplesPerRecord) * effRecDur,
                label: `S${code}`,
              });
            }
            prevCode = code;
          }
          prevStatusCode.set(stCh.rawIndex, prevCode);
        }
        prevRecEnd = recStart + effRecDur;

        for (const ci of channelIndices) {
          const sig = signalMetaList[ci];
          if (!sig) continue;
          const sr = sig.samplesPerRecord / effRecDur;
          const vals = new Float64Array(sig.samplesPerRecord);
          const chBase = recRelByte + sig.byteOffsetInRecord;
          for (let s = 0; s < sig.samplesPerRecord; s++) {
            vals[s] = decodeChannelSample(sig, chBase + s * bytesPerSample);
          }
          const segList = segments.get(ci)!;
          const prev = segList[segList.length - 1];
          // Merge only truly contiguous records (within 0.1 ms float rounding); preserve short EDF+D gaps!
          const expectedPrevEnd = prev ? prev.startSec + prev.values.length / prev.sampleRate : NaN;
          if (prev && Math.abs(recStart - expectedPrevEnd) <= 1e-4) {
            const merged = new Float64Array(prev.values.length + vals.length);
            merged.set(prev.values, 0);
            merged.set(vals, prev.values.length);
            prev.values = merged;
          } else {
            segList.push({ startSec: recStart, sampleRate: sr, values: vals });
          }
        }
      }

      return { startSec, windowSec, segments, windowMarkers };
    },
  };
}

function resolveCompanionPath(vhdrPath: string, rawRef: string): string {
  const cleaned = rawRef.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) throw new Error("BrainVision header references an empty companion path.");
  if (/^[a-z]+:\/\//i.test(cleaned) || cleaned.startsWith("/") || cleaned.startsWith("\\") || /^[A-Za-z]:/.test(cleaned)) {
    throw new Error(`Unsafe external/absolute BrainVision companion path: "${cleaned}"`);
  }
  const segments = cleaned.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) {
    throw new Error(`Path traversal rejected in BrainVision companion path: "${cleaned}"`);
  }
  const slash = vhdrPath.lastIndexOf("/");
  const dir = slash >= 0 ? vhdrPath.slice(0, slash) : "";
  return dir ? `${dir}/${segments.join("/")}` : segments.join("/");
}

function parseIniSections(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;
    const secMatch = /^\[(.+)\]$/.exec(line);
    if (secMatch) {
      current = secMatch[1].trim().toLowerCase();
      if (!sections.has(current)) sections.set(current, new Map());
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0 && current) {
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      sections.get(current)!.set(key, val);
    }
  }
  return sections;
}

export async function openBrainVision(bridge: NeurodeskBridge, vhdrPath: string): Promise<EegRecording> {
  const rawVhdr = await bridge.read(vhdrPath);
  const preText = decodeTextWithCodepage(rawVhdr);
  const preSections = parseIniSections(preText);
  const codepage = preSections.get("common infos")?.get("Codepage");
  const text = codepage ? decodeTextWithCodepage(rawVhdr, codepage) : preText;
  const sections = parseIniSections(text);

  const common = sections.get("common infos");
  if (!common) throw new Error("Invalid BrainVision .vhdr file: missing [Common Infos] section.");

  const dataFormat = (common.get("DataFormat") ?? "BINARY").toUpperCase();
  if (dataFormat !== "BINARY") {
    throw new Error(`BrainVision DataFormat=${dataFormat} is not supported (only BINARY is supported).`);
  }
  const orientation = (common.get("DataOrientation") ?? "MULTIPLEXED").toUpperCase();
  if (orientation !== "MULTIPLEXED" && orientation !== "VECTORIZED") {
    throw new Error(`Unsupported BrainVision DataOrientation="${orientation}".`);
  }

  const numChannels = Number(common.get("NumberOfChannels"));
  const samplingIntervalUs = Number(common.get("SamplingInterval"));
  if (!Number.isInteger(numChannels) || numChannels <= 0 || numChannels > 2048) {
    throw new Error(`Invalid BrainVision NumberOfChannels (${numChannels}).`);
  }
  if (!Number.isFinite(samplingIntervalUs) || samplingIntervalUs <= 0) {
    throw new Error(`Invalid BrainVision SamplingInterval (${samplingIntervalUs}).`);
  }
  const sampleRate = 1_000_000 / samplingIntervalUs;

  const binarySec = sections.get("binary infos");
  const binaryFormat = (binarySec?.get("BinaryFormat") ?? "INT_16").toUpperCase();
  let bytesPerSample: number;
  if (binaryFormat === "INT_16") bytesPerSample = 2;
  else if (binaryFormat === "INT_32" || binaryFormat === "IEEE_FLOAT_32") bytesPerSample = 4;
  else throw new Error(`Unsupported BrainVision BinaryFormat="${binaryFormat}".`);

  const dataFileRef = common.get("DataFile");
  if (!dataFileRef) throw new Error("BrainVision .vhdr is missing DataFile= entry.");
  const dataPath = resolveCompanionPath(vhdrPath, dataFileRef);
  let dataStat;
  try {
    dataStat = await bridge.stat(dataPath);
  } catch {
    throw new Error(`BrainVision signal file not found: "${dataPath}" (referenced by DataFile=${dataFileRef}).`);
  }
  if (dataStat.dir) throw new Error(`BrainVision DataFile "${dataPath}" is a directory.`);

  const chSection = sections.get("channel infos");
  const resolutions: number[] = [];
  const channels: EegChannelInfo[] = [];
  for (let i = 1; i <= numChannels; i++) {
    const raw = chSection?.get(`Ch${i}`) ?? `Ch${i},,1,µV`;
    const parts = raw.split(",");
    const label = parts[0]?.trim() || `Ch${i}`;
    const resStr = parts[2]?.trim();
    const resNum = resStr ? Number(resStr) : 1;
    const resolution = Number.isFinite(resNum) && resNum !== 0 ? resNum : 1;
    const unit = parts[3]?.trim() || "µV";
    resolutions.push(resolution);
    channels.push({
      index: i - 1,
      rawIndex: i - 1,
      label,
      unit,
      sampleRate,
      isEegEligible: isEegChannel(label, unit),
    });
  }

  const totalSamplesPerChannel = Math.floor(dataStat.size / (numChannels * bytesPerSample));
  const durationSec = totalSamplesPerChannel / sampleRate;

  const warnings: string[] = [];
  const markers: EegMarker[] = [];
  const markerFileRef = common.get("MarkerFile");
  if (markerFileRef) {
    try {
      const markerPath = resolveCompanionPath(vhdrPath, markerFileRef);
      const rawVmrk = await bridge.read(markerPath);
      const vmrkText = decodeTextWithCodepage(rawVmrk, codepage);
      const vmrkSections = parseIniSections(vmrkText);
      const mkSec = vmrkSections.get("marker infos");
      if (mkSec) {
        for (const [k, v] of mkSec.entries()) {
          if (!/^Mk\d+$/i.test(k)) continue;
          const parts = v.split(",");
          const type = parts[0]?.trim() ?? "";
          const desc = parts[1]?.trim() ?? "";
          const pos1Based = Number(parts[2]);
          const durSamples = Number(parts[3] ?? "0");
          if (!Number.isFinite(pos1Based) || pos1Based < 1) continue;
          markers.push({
            onsetSec: (pos1Based - 1) / sampleRate,
            durationSec: Number.isFinite(durSamples) && durSamples > 0 ? durSamples / sampleRate : undefined,
            label: desc || type || k,
          });
        }
      }
    } catch (err) {
      warnings.push(`Optional marker file (${markerFileRef}) could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const readSample = (dv: DataView, byteOff: number): number => {
    if (binaryFormat === "INT_16") return dv.getInt16(byteOff, true);
    if (binaryFormat === "INT_32") return dv.getInt32(byteOff, true);
    return dv.getFloat32(byteOff, true);
  };

  return {
    format: "BrainVision",
    path: vhdrPath,
    fileSize: dataStat.size,
    channels,
    durationSec,
    discontinuous: false,
    markers,
    warnings,

    async readWindow(startSec, windowSec, channelIndices): Promise<EegWindowData> {
      const segments = new Map<number, EegSegment[]>();
      for (const ci of channelIndices) segments.set(ci, []);
      if (totalSamplesPerChannel === 0 || windowSec <= 0) {
        return { startSec, windowSec, segments, windowMarkers: [] };
      }

      const firstSample = Math.max(0, Math.floor(startSec * sampleRate));
      const endSample = Math.min(totalSamplesPerChannel, Math.ceil((startSec + windowSec) * sampleRate));
      const count = Math.max(0, endSample - firstSample);
      if (count === 0) return { startSec, windowSec, segments, windowMarkers: [] };

      const segStartSec = firstSample / sampleRate;

      if (orientation === "MULTIPLEXED") {
        const frameBytes = numChannels * bytesPerSample;
        const totalBytes = count * frameBytes;
        if (totalBytes > 32 * 1024 * 1024) {
          throw new Error("Requested time window exceeds 32 MiB; select a shorter time window.");
        }
        const raw = await bridge.readRange(dataPath, firstSample * frameBytes, totalBytes);
        const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const actualFrames = Math.floor(raw.byteLength / frameBytes);

        for (const ci of channelIndices) {
          if (ci < 0 || ci >= numChannels) continue;
          const res = resolutions[ci];
          const vals = new Float64Array(actualFrames);
          for (let s = 0; s < actualFrames; s++) {
            vals[s] = readSample(dv, s * frameBytes + ci * bytesPerSample) * res;
          }
          segments.get(ci)!.push({ startSec: segStartSec, sampleRate, values: vals });
        }
      } else {
        // VECTORIZED: each channel's samples are stored contiguously across the full recording.
        const chStrideBytes = totalSamplesPerChannel * bytesPerSample;
        const sliceBytes = count * bytesPerSample;
        if (sliceBytes * channelIndices.length > 32 * 1024 * 1024) {
          throw new Error("Requested time window exceeds 32 MiB; select a shorter time window.");
        }
        for (const ci of channelIndices) {
          if (ci < 0 || ci >= numChannels) continue;
          const res = resolutions[ci];
          const byteOffset = ci * chStrideBytes + firstSample * bytesPerSample;
          const raw = await bridge.readRange(dataPath, byteOffset, sliceBytes);
          const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
          const actual = Math.floor(raw.byteLength / bytesPerSample);
          const vals = new Float64Array(actual);
          for (let s = 0; s < actual; s++) {
            vals[s] = readSample(dv, s * bytesPerSample) * res;
          }
          segments.get(ci)!.push({ startSec: segStartSec, sampleRate, values: vals });
        }
      }

      return { startSec, windowSec, segments, windowMarkers: [] };
    },
  };
}

export async function openEegRecording(bridge: NeurodeskBridge, path: string): Promise<EegRecording> {
  const lower = path.toLowerCase();
  if (lower.endsWith(".vhdr")) {
    return openBrainVision(bridge, path);
  }
  const st = await bridge.stat(path);
  return openEdfOrBdf(bridge, path, st.size);
}
