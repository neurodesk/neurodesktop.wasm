/**
 * 10-20 electrode label normalization and Raw / CAR / Bipolar Double-Banana / Adjacent montages.
 */

import {
  voltageScaleToUv,
  type ChannelDerivation,
  type EegChannelDescriptor,
  type EegMontageMode,
} from "./eeg-filters.ts";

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
