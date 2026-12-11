/**
 * Pure, zero-copy neuroimaging voxel sampling, 4D signal curves, fMRI QC, and drawn-ROI statistics
 * matching NiiVue 0.69's RAS <-> storage orientation and NIfTI-1 scaling/unit semantics.
 *
 * Re-export barrel preserving 100% backward compatibility with existing callers.
 */
export {
  FMRI_QC_FOREGROUND_RULE,
  FMRI_QC_MAX_SAMPLES,
  FMRI_QC_SPIKE_RULE,
  type GlobalFmriQcResult,
} from "../../jupyter/src/fmri-qc-core.ts";

export {
  isScalarVolume,
  parseRawNiftiScaling,
  rasVoxelToNativeIjk,
  scalingParams,
  spatialUnitToMm,
  temporalInfo,
  voxelVolumeMm3,
  type IntensityScaling,
  type NiiVueVolumeLike,
  type RoiStats,
  type TemporalInfo,
  type VoxelTimeSeries,
} from "./analysis-geometry.ts";

export {
  computeDrawnRoiStats,
  computeMultiLabelRoiStats,
  computeRobustWindowRange,
  computeVolumeHistogram,
  formatMultiLabelRoiCsv,
  sampleVoxelTimeSeries,
  type RobustWindowRange,
  type VolumeHistogramResult,
} from "./analysis-roi.ts";

export {
  computeGlobalFmriQc,
  computeGlobalFmriQcAsync,
  computeVoxelTsnr,
  type GlobalFmriQcOptions,
  type VoxelTsnrSummary,
} from "./analysis-fmri-qc.ts";

export {
  renderDvarsSvg,
  renderPowerFdSvg,
  renderTimeSeriesSvg,
  updateDvarsSvgCursor,
  updatePowerFdSvgCursor,
} from "./analysis-charts.ts";

export {
  computePowerFd,
  DEFAULT_FD_SCRUB_THRESHOLD_MM,
  deriveMotionSidecarCandidates,
  formatMotionScrubConfoundsTsv,
  inspectMotionSidecarText,
  MAX_MOTION_SIDECAR_BYTES,
  MAX_SCRUB_TSV_CELLS,
  parseBidsConfoundsTsv,
  parseMcflirtParText,
  parseMotionSidecarText,
  parseSpmRpText,
  POWER_FD_RADIUS_MM,
  STRICT_FD_THRESHOLD_MM,
  type Motion6DofRow,
  type MotionScrubTsvResult,
  type MotionSidecarCandidate,
  type MotionSidecarFormat,
  type ParsedMotionSidecar,
  type PowerFdResult,
} from "../../jupyter/src/motion-core.ts";
