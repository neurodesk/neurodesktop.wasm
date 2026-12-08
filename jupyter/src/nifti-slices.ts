/**
 * Public NIfTI-1/2 header, affine, bounded streaming, and orthogonal mosaic API.
 * Modularized into leaf modules with zero import cycles:
 * - `./nifti-types.ts`
 * - `./nifti-header.ts`
 * - `./nifti-stream.ts`
 * - `./nifti-mosaic.ts`
 */
export type {
  NiftiAffineDiscrepancy,
  NiftiMosaicResult,
  NiftiRangeReader,
  NiftiSliceEdges,
  NiftiSlicePlane,
  OverlayRule,
  PairComparisonResult,
  ParsedNiftiHeader,
  SelectedNiftiAffine,
} from "./nifti-types.ts";

export {
  checkOverlayGeometry,
  classifyOverlayRule,
  parseNifti1Header,
  parseNiftiHeader,
  readVoxel,
  selectNiftiAffine,
  sniffNiftiHeaderFormat,
} from "./nifti-header.ts";

export {
  computeContentFingerprint,
  readBoundedFrame0,
  STREAM_4D_MAX_SAMPLES,
  streamNiftiFrames,
} from "./nifti-stream.ts";

export {
  renderNiftiMosaicFromWorkspace,
  renderPairComparisonFromWorkspace,
} from "./nifti-mosaic.ts";
