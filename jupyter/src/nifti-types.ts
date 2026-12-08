export const MAX_FRAME0_BYTES = 128 * 1024 * 1024;
export const MAX_EXTENSION_BYTES = 16 * 1024 * 1024;
export const GZIP_CHUNK_BYTES = 256 * 1024;

export interface NiftiSliceEdges {
  left: string;
  right: string;
  top: string;
  bottom: string;
}

export type OverlayRule = "mask" | "probseg" | "dseg";

export interface NiftiSlicePlane {
  label: string;
  width: number;
  height: number;
  aspectW: number;
  aspectH: number;
  rgba: Uint8ClampedArray;
  edges?: NiftiSliceEdges;
  /** Optional integer label/mask values aligned pixel-for-pixel with `rgba` (0 = background). */
  overlayLabels?: Int32Array;
}

export interface NiftiMosaicResult {
  version: 1 | 2;
  dims: [number, number, number];
  frames: number;
  voxelMm: [number, number, number];
  spatialUnits: number;
  oriented: boolean;
  affine?: [number, number, number, number][];
  windowMin: number;
  windowMax: number;
  fingerprint: string;
  overlayPath?: string;
  overlayFingerprint?: string;
  overlayRule?: OverlayRule;
  overlayError?: string;
  planes: [NiftiSlicePlane, NiftiSlicePlane, NiftiSlicePlane];
}

export interface NiftiAffineDiscrepancy {
  severity: "error" | "warning" | "info";
  maxCornerDisplacementMm: number;
  sameSpaceCode: boolean;
  handednessFlip: boolean;
  axisOrderDiffers: boolean;
  message: string;
}

export interface SelectedNiftiAffine {
  affine?: [number, number, number, number][];
  rasMap?: [{ axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }];
  affineSource: "sform" | "qform" | "none";
  xformCode: number;
  discrepancy?: NiftiAffineDiscrepancy;
}

export interface ParsedNiftiHeader {
  version: 1 | 2;
  headerSize: 348 | 540;
  littleEndian: boolean;
  nx: number;
  ny: number;
  nz: number;
  nt: number;
  /** Number of active NIfTI dimensions (`dim[0]`, 2..7). */
  ndim?: number;
  /** Product of all active dimensions `dim[1..ndim]` (includes `dim[5..7]` for 5D–7D images). */
  totalVoxels?: bigint;
  datatype: number;
  bitpix: number;
  bytesPerVoxel: number;
  voxOffset: number;
  pixdim: [number, number, number];
  spatialUnits: number;
  slope: number;
  inter: number;
  qformCode: number;
  sformCode: number;
  affineSource: "sform" | "qform" | "none";
  xformCode: number;
  qformSformDiscrepancy?: NiftiAffineDiscrepancy;
  /** True when any spatial pixdim[1..3] was non-finite or <= 0 in the raw header. */
  pixdimInvalid?: boolean;
  /** True when qform is active and raw pixdim[0] (qfac) is not -1, 0, or 1. */
  qfacInvalid?: boolean;
  /** Full 3×4 voxel-to-world affine matrix (mm/units), or undefined if qform_code == 0 and sform_code == 0. */
  affine?: [number, number, number, number][];
  /** Mapping from canonical RAS axis [R, A, S] -> { axis: 0|1|2, sign: 1|-1 }, or undefined if unoriented. */
  rasMap?: [{ axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }, { axis: number; sign: 1 | -1 }];
}

export interface NiftiRangeReader {
  readRange(path: string, offset: number, length: number): Promise<Uint8Array>;
}

export interface PairComparisonResult {
  pathA: string;
  pathB: string;
  mosaicA: NiftiMosaicResult;
  mosaicB: NiftiMosaicResult;
  geometryMatched: boolean;
  mismatchReason?: string;
  /** Signed scaled-voxel `B - A` planes rendered on a symmetric blue-black-red scale (undefined when geometry mismatches). */
  diffPlanes?: [NiftiSlicePlane, NiftiSlicePlane, NiftiSlicePlane];
  diffScaleMax?: number;
  maxAbsDiff?: number;
  meanAbsDiff?: number;
}
