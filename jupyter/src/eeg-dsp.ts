/**
 * Pure TypeScript DSP, montage derivation, Welch PSD, ERP, ERSP, Topomap, BAD_* masking,
 * and CSV export barrel for the Neurodesk EEG Viewer. Zero DOM dependencies so every
 * algorithm can be verified directly against SciPy in Node unit tests.
 */

export type { ParsedBidsEvent } from "./eeg-bids-models.ts";
export {
  chooseWelchNperseg,
  computeStftSpectrogram,
  computeWelchPsd,
  fftRadix2,
  type StftSegmentInput,
  type StftSpectrogramResult,
  type WelchPsdResult,
} from "./eeg-spectral.ts";
export {
  biquadSteadyStateZi,
  buildFilterChain,
  butterworthHighPass2,
  butterworthLowPass2,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  filtfiltBiquad,
  iirNotch2,
  voltageScaleToUv,
  type BiquadCoeffs,
  type ChannelDerivation,
  type EegChannelDescriptor,
  type EegFilterConfig,
  type EegMontageMode,
} from "./eeg-filters.ts";
export {
  buildChannelDerivations,
  buildDoubleBananaDerivations,
  parseElectrodeLabel,
  type BipolarBuildResult,
} from "./eeg-montage.ts";
export {
  computeTopomapGrid,
  ELECTRODE_2D_COORDS,
  integrateBandPowerLinear,
  TOPOMAP_BANDS,
  type TopomapBandSpec,
  type TopomapElectrodePoint,
  type TopomapGridResult,
} from "./eeg-topomap.ts";
export {
  computeBadIntervalsDurationSec,
  extractBadIntervals,
  intervalOverlapsBad,
  isBadEventLabel,
  maskSegmentsWithBadIntervals,
  type BadTimeInterval,
} from "./eeg-bad-intervals.ts";
export {
  computeErpAverage,
  computeErpDifference,
  computeErpTopomapGrid,
  computeJointMultiChannelErp,
  MAX_ERP_EPOCHS,
  type ErpDifferenceResult,
  type ErpOptions,
  type ErpResult,
  type ErpTopomapElectrodePoint,
  type ErpTopomapGridResult,
  type JointMultiChannelErpResult,
} from "./eeg-erp.ts";
export {
  chooseErspNperseg,
  computeErsp,
  type ErspOptions,
  type ErspResult,
} from "./eeg-ersp.ts";
export {
  formatEegCsvTextField,
  formatErpCsv,
  formatErspCsv,
  formatWelchPsdCsv,
} from "./eeg-csv.ts";
