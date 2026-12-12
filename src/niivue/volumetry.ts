/**
 * Zero-VM, pure-TS Multi-Label Atlas & Parcellation Volumetry engine for NiiVue
 * and Jupyternaut (`neurodesk_atlas_volumetry`).
 *
 * Computes exact per-label voxel count, physical volume (mm³ and mL), Welford mean
 * and population SD, exact median, min, and max across all non-zero labels in a
 * multi-label atlas or segmentation mask, with strict coordinate-space validation
 * and BIDS-style `*_volumetry.tsv` export.
 */
import {
  isScalarVolume,
  scalingParams,
  spatialUnitToMm,
  type IntensityScaling,
  type NiiVueVolumeLike,
} from "./analysis.ts";
import {
  parseLabelAtlasNifti,
  parseLabelLutText,
  xformCodeName,
  type LoadedLabelAtlas,
  type Mat4,
} from "./atlas.ts";
import {
  computeAffineVoxelVolumeMm3,
  decodeNifti1Volume,
  gunzipNiftiIfNeeded,
  MAX_NIFTI1_VOXELS,
} from "./nifti1-io.ts";

export const MAX_VOLUMETRY_LABELS = 2048;
const MAX_EXACT_MEDIAN_VOXELS = 12_000_000;

export interface AtlasVolumetryRow {
  labelId: number;
  name: string;
  voxelCount: number;
  finiteCount: number;
  volumeMm3: number;
  volumeMl: number;
  mean: number;
  std: number;
  median: number;
  min: number;
  max: number;
}

export interface AtlasVolumetryResult {
  volumeDims: [number, number, number];
  labelDims: [number, number, number];
  voxelVolumeMm3: number;
  gridMatched: boolean;
  usedWorldAffine: boolean;
  totalLabeledVoxels: number;
  totalLabeledVolumeMl: number;
  labelCount: number;
  truncated: boolean;
  rows: AtlasVolumetryRow[];
}

function affinesMatch(a: Mat4, b: Mat4, tolMm = 1e-3): boolean {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      const av = a[r * 4 + c];
      const bv = b[r * 4 + c];
      if (!Number.isFinite(av) || !Number.isFinite(bv) || Math.abs(av - bv) > tolMm) {
        return false;
      }
    }
  }
  return true;
}

function extractBgAffineMm(
  vol: NiiVueVolumeLike,
  explicitAffineMm?: Mat4,
): Mat4 | undefined {
  if (explicitAffineMm) return explicitAffineMm;
  const a = vol.hdr?.affine;
  if (!a || a.length < 3) return undefined;
  const unitScale = spatialUnitToMm((vol.hdr?.xyzt_units ?? 2) & 0x07);
  const m: Mat4 = [
    Number(a[0][0]) * unitScale, Number(a[0][1]) * unitScale, Number(a[0][2]) * unitScale, Number(a[0][3]) * unitScale,
    Number(a[1][0]) * unitScale, Number(a[1][1]) * unitScale, Number(a[1][2]) * unitScale, Number(a[1][3]) * unitScale,
    Number(a[2][0]) * unitScale, Number(a[2][1]) * unitScale, Number(a[2][2]) * unitScale, Number(a[2][3]) * unitScale,
    0, 0, 0, 1,
  ];
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(m[i])) return undefined;
  }
  return m;
}

interface LabelAcc {
  voxelCount: number;
  finiteCount: number;
  mean: number;
  m2: number;
  min: number;
  max: number;
}

/**
 * Computes multi-label volumetry over a scalar 3D/4D volume and a label atlas/parcellation.
 * Uses direct 1:1 indexing when dimensions & affines match, or nearest-neighbor world-space
 * resampling across compatible stereotaxic spaces (MNI-152 / Talairach). Fails closed on
 * mismatched coordinate spaces or incompatible grids.
 */
export function computeMultiLabelVolumetry(options: {
  vol: NiiVueVolumeLike;
  atlas: Pick<LoadedLabelAtlas, "dims" | "xformCode" | "affineMm" | "invAffineMm" | "labels" | "lut">;
  frame?: number;
  scalingOverride?: IntensityScaling;
  bgXformCode?: number;
  bgAffineMm?: Mat4;
}): AtlasVolumetryResult {
  const { vol, atlas } = options;
  if (!vol || !vol.img || !vol.hdr?.dims) {
    throw new Error("Target volume has no voxel data.");
  }
  if (!isScalarVolume(vol)) {
    throw new Error("Multi-label volumetry requires a scalar 3D/4D volume.");
  }
  const nx = Math.floor(vol.hdr.dims[1] ?? 0);
  const ny = Math.floor(vol.hdr.dims[2] ?? 0);
  const nz = Math.floor(vol.hdr.dims[3] ?? 0);
  if (nx <= 0 || ny <= 0 || nz <= 0) {
    throw new Error("Target volume has invalid 3D dimensions.");
  }
  const nVox = nx * ny * nz;
  if (nVox > MAX_NIFTI1_VOXELS) {
    throw new Error(`Volume has ${nVox.toLocaleString()} voxels (limit ${MAX_NIFTI1_VOXELS.toLocaleString()}).`);
  }

  const loadedFrames = Math.max(1, Math.floor(vol.img.length / nVox));
  const frame = Math.max(0, Math.min(loadedFrames - 1, Math.trunc(options.frame ?? 0)));
  const frameOffset = frame * nVox;
  if (frameOffset + nVox > vol.img.length) {
    throw new Error("Target volume voxel buffer is shorter than declared header dimensions.");
  }

  const [anx, any, anz] = atlas.dims;
  if (anx <= 0 || any <= 0 || anz <= 0 || atlas.labels.length < anx * any * anz) {
    throw new Error("Label atlas has invalid dimensions or truncated voxel data.");
  }

  const dimsEqual = nx === anx && ny === any && nz === anz;
  const bgAffineMm = extractBgAffineMm(vol, options.bgAffineMm);
  const bgCode = options.bgXformCode ?? 0;
  const atCode = atlas.xformCode ?? 0;

  let gridMatched = false;
  let usedWorldAffine = false;

  if (bgCode === 0 && atCode === 0) {
    if (!dimsEqual) {
      throw new Error(
        `Cannot align unreferenced volumes with differing dimensions (volume ${nx}×${ny}×${nz}, label ${anx}×${any}×${anz}).`,
      );
    }
    gridMatched = true;
  } else {
    if (bgCode < 1 || bgCode > 5 || atCode < 1 || atCode > 5) {
      throw new Error(`Unsupported or missing NIfTI transform code (volume=${bgCode}, atlas=${atCode}).`);
    }
    if (bgCode !== atCode) {
      throw new Error(
        `Coordinate space mismatch: volume is ${xformCodeName(bgCode)} (code ${bgCode}), label/atlas is ${xformCodeName(atCode)} (code ${atCode}).`,
      );
    }
    if (dimsEqual && bgAffineMm && affinesMatch(bgAffineMm, atlas.affineMm)) {
      gridMatched = true;
    } else if (bgCode === 3 || bgCode === 4) {
      if (!bgAffineMm) {
        throw new Error(`Cannot resample ${xformCodeName(bgCode)} atlas: target volume affine is unavailable.`);
      }
      usedWorldAffine = true;
    } else {
      throw new Error(
        `${xformCodeName(bgCode)} space mismatch: volume (${nx}×${ny}×${nz}) and label/atlas (${anx}×${any}×${anz}) must share identical voxel dimensions and affine.`,
      );
    }
  }

  const { slope, inter } = scalingParams(vol, options.scalingOverride);
  const img = vol.img;
  const unitScale = spatialUnitToMm((vol.hdr.xyzt_units ?? 2) & 0x07);
  const dx = Math.abs(vol.hdr.pixDims?.[1] || 1) * unitScale;
  const dy = Math.abs(vol.hdr.pixDims?.[2] || 1) * unitScale;
  const dz = Math.abs(vol.hdr.pixDims?.[3] || 1) * unitScale;
  const voxelVolumeMm3 =
    bgCode > 0 && bgAffineMm
      ? computeAffineVoxelVolumeMm3(bgAffineMm, [dx, dy, dz])
      : dx * dy * dz;

  // Compose bg-voxel -> atlas-voxel 3x4 matrix when resampling across world mm space.
  let v2a00 = 0, v2a01 = 0, v2a02 = 0, v2a03 = 0;
  let v2a10 = 0, v2a11 = 0, v2a12 = 0, v2a13 = 0;
  let v2a20 = 0, v2a21 = 0, v2a22 = 0, v2a23 = 0;
  if (usedWorldAffine && bgAffineMm) {
    const inv = atlas.invAffineMm;
    const b = bgAffineMm;
    v2a00 = inv[0] * b[0] + inv[1] * b[4] + inv[2] * b[8];
    v2a01 = inv[0] * b[1] + inv[1] * b[5] + inv[2] * b[9];
    v2a02 = inv[0] * b[2] + inv[1] * b[6] + inv[2] * b[10];
    v2a03 = inv[0] * b[3] + inv[1] * b[7] + inv[2] * b[11] + inv[3];

    v2a10 = inv[4] * b[0] + inv[5] * b[4] + inv[6] * b[8];
    v2a11 = inv[4] * b[1] + inv[5] * b[5] + inv[6] * b[9];
    v2a12 = inv[4] * b[2] + inv[5] * b[6] + inv[6] * b[10];
    v2a13 = inv[4] * b[3] + inv[5] * b[7] + inv[6] * b[11] + inv[7];

    v2a20 = inv[8] * b[0] + inv[9] * b[4] + inv[10] * b[8];
    v2a21 = inv[8] * b[1] + inv[9] * b[5] + inv[10] * b[9];
    v2a22 = inv[8] * b[2] + inv[9] * b[6] + inv[10] * b[10];
    v2a23 = inv[8] * b[3] + inv[9] * b[7] + inv[10] * b[11] + inv[11];
  }

  const accMap = new Map<number, LabelAcc>();
  let truncated = false;
  let totalLabeledVoxels = 0;
  let totalFiniteLabeled = 0;

  const visitVoxel = (idx: number, labelId: number): void => {
    if (labelId === 0) return;
    let acc = accMap.get(labelId);
    if (!acc) {
      if (accMap.size >= MAX_VOLUMETRY_LABELS) {
        truncated = true;
        return;
      }
      acc = {
        voxelCount: 0,
        finiteCount: 0,
        mean: 0,
        m2: 0,
        min: Number.POSITIVE_INFINITY,
        max: Number.NEGATIVE_INFINITY,
      };
      accMap.set(labelId, acc);
    }
    acc.voxelCount += 1;
    totalLabeledVoxels += 1;
    const raw = img[frameOffset + idx];
    const v = raw * slope + inter;
    if (!Number.isFinite(v)) return;
    acc.finiteCount += 1;
    totalFiniteLabeled += 1;
    const delta = v - acc.mean;
    acc.mean += delta / acc.finiteCount;
    acc.m2 += delta * (v - acc.mean);
    if (v < acc.min) acc.min = v;
    if (v > acc.max) acc.max = v;
  };

  if (gridMatched) {
    const labels = atlas.labels;
    for (let i = 0; i < nVox; i++) {
      visitVoxel(i, labels[i]);
    }
  } else {
    const labels = atlas.labels;
    let idx = 0;
    for (let k = 0; k < nz; k++) {
      const kx0 = v2a02 * k + v2a03;
      const ky0 = v2a12 * k + v2a13;
      const kz0 = v2a22 * k + v2a23;
      for (let j = 0; j < ny; j++) {
        const jx0 = v2a01 * j + kx0;
        const jy0 = v2a11 * j + ky0;
        const jz0 = v2a21 * j + kz0;
        for (let i = 0; i < nx; i++, idx++) {
          const ai = Math.round(v2a00 * i + jx0);
          if (ai < 0 || ai >= anx) continue;
          const aj = Math.round(v2a10 * i + jy0);
          if (aj < 0 || aj >= any) continue;
          const ak = Math.round(v2a20 * i + jz0);
          if (ak < 0 || ak >= anz) continue;
          visitVoxel(idx, labels[ai + anx * (aj + any * ak)]);
        }
      }
    }
  }

  // Pass 2: compute exact per-label medians when total finite labeled voxels fit comfortably in RAM.
  const medians = new Map<number, number>();
  if (totalFiniteLabeled > 0 && totalFiniteLabeled <= MAX_EXACT_MEDIAN_VOXELS) {
    const buffers = new Map<number, Float64Array>();
    const cursors = new Map<number, number>();
    for (const [labelId, acc] of accMap) {
      if (acc.finiteCount > 0) {
        buffers.set(labelId, new Float64Array(acc.finiteCount));
        cursors.set(labelId, 0);
      }
    }
    const pushMedianSample = (idx: number, labelId: number): void => {
      if (labelId === 0) return;
      const buf = buffers.get(labelId);
      if (!buf) return;
      const v = img[frameOffset + idx] * slope + inter;
      if (!Number.isFinite(v)) return;
      const pos = cursors.get(labelId)!;
      if (pos < buf.length) {
        buf[pos] = v;
        cursors.set(labelId, pos + 1);
      }
    };
    if (gridMatched) {
      const labels = atlas.labels;
      for (let i = 0; i < nVox; i++) {
        pushMedianSample(i, labels[i]);
      }
    } else {
      const labels = atlas.labels;
      let idx = 0;
      for (let k = 0; k < nz; k++) {
        const kx0 = v2a02 * k + v2a03;
        const ky0 = v2a12 * k + v2a13;
        const kz0 = v2a22 * k + v2a23;
        for (let j = 0; j < ny; j++) {
          const jx0 = v2a01 * j + kx0;
          const jy0 = v2a11 * j + ky0;
          const jz0 = v2a21 * j + kz0;
          for (let i = 0; i < nx; i++, idx++) {
            const ai = Math.round(v2a00 * i + jx0);
            if (ai < 0 || ai >= anx) continue;
            const aj = Math.round(v2a10 * i + jy0);
            if (aj < 0 || aj >= any) continue;
            const ak = Math.round(v2a20 * i + jz0);
            if (ak < 0 || ak >= anz) continue;
            pushMedianSample(idx, labels[ai + anx * (aj + any * ak)]);
          }
        }
      }
    }
    for (const [labelId, buf] of buffers) {
      buf.sort();
      const n = buf.length;
      const mid = n >> 1;
      medians.set(labelId, (n & 1) === 1 ? buf[mid] : 0.5 * (buf[mid - 1] + buf[mid]));
    }
  }

  const sortedIds = [...accMap.keys()].sort((a, b) => a - b);
  const rows: AtlasVolumetryRow[] = sortedIds.map((labelId) => {
    const acc = accMap.get(labelId)!;
    const volumeMm3 = acc.voxelCount * voxelVolumeMm3;
    const hasFinite = acc.finiteCount > 0;
    return {
      labelId,
      name: atlas.lut.get(labelId) ?? `Label ${labelId}`,
      voxelCount: acc.voxelCount,
      finiteCount: acc.finiteCount,
      volumeMm3,
      volumeMl: volumeMm3 / 1000,
      mean: hasFinite ? acc.mean : Number.NaN,
      std: hasFinite ? Math.sqrt(acc.m2 / acc.finiteCount) : Number.NaN,
      median: hasFinite ? (medians.get(labelId) ?? Number.NaN) : Number.NaN,
      min: hasFinite ? acc.min : Number.NaN,
      max: hasFinite ? acc.max : Number.NaN,
    };
  });

  return {
    volumeDims: [nx, ny, nz],
    labelDims: [anx, any, anz],
    voxelVolumeMm3,
    gridMatched,
    usedWorldAffine,
    totalLabeledVoxels,
    totalLabeledVolumeMl: (totalLabeledVoxels * voxelVolumeMm3) / 1000,
    labelCount: rows.length,
    truncated,
    rows,
  };
}

/**
 * Headless multi-label atlas volumetry directly from raw `.nii`/`.nii.gz` byte buffers
 * (used by Jupyternaut `neurodesk_atlas_volumetry` without requiring an open NiiVue canvas).
 */
export async function computeVolumetryFromNiftiBytes(
  volumeBytes: Uint8Array,
  labelBytes: Uint8Array,
  options: {
    labelPath?: string;
    lutText?: string;
    frame?: number;
  } = {},
): Promise<AtlasVolumetryResult> {
  const unpackedVol = await gunzipNiftiIfNeeded(volumeBytes);
  const decodedVol = decodeNifti1Volume(unpackedVol, { frame: options.frame ?? 0 });

  // Try parsing label volume via `parseLabelAtlasNifti` first (handles qform/sform world affines);
  // fall back to direct unreferenced NIfTI-1 decode when the label mask has no coded affine (xformCode === 0).
  let atlasLike: Pick<LoadedLabelAtlas, "dims" | "xformCode" | "affineMm" | "invAffineMm" | "labels" | "lut">;
  try {
    atlasLike = await parseLabelAtlasNifti(
      options.labelPath ?? "labels.nii.gz",
      labelBytes,
      options.lutText,
    );
  } catch (atlasErr) {
    const unpackedLabel = await gunzipNiftiIfNeeded(labelBytes);
    const decodedLabel = decodeNifti1Volume(unpackedLabel, { frame: 0 });
    if (decodedLabel.xformCode !== 0) {
      throw atlasErr;
    }
    const { slope, inter } = scalingParams(decodedLabel.vol);
    const nVox = decodedLabel.vol.img.length;
    const labels = new Int32Array(nVox);
    for (let i = 0; i < nVox; i++) {
      const v = decodedLabel.vol.img[i] * slope + inter;
      labels[i] = Number.isFinite(v) ? Math.round(v) : 0;
    }
    const identity: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    atlasLike = {
      dims: decodedLabel.dims,
      xformCode: 0,
      affineMm: identity,
      invAffineMm: identity,
      labels,
      lut: options.lutText ? parseLabelLutText(options.lutText) : new Map(),
    };
  }

  return computeMultiLabelVolumetry({
    vol: decodedVol.vol,
    atlas: atlasLike,
    frame: 0,
    bgXformCode: decodedVol.xformCode,
    bgAffineMm: decodedVol.affineMm,
  });
}

/** Formats multi-label volumetry rows into a BIDS-style tab-separated table (`*_volumetry.tsv`). */
export function formatVolumetryTsv(result: AtlasVolumetryResult): string {
  const fmt = (n: number): string => (Number.isFinite(n) ? Number(n.toPrecision(8)).toString() : "n/a");
  const lines = [
    ["label_id", "label_name", "voxel_count", "volume_mm3", "volume_ml", "mean", "std", "median", "min", "max"].join("\t"),
  ];
  for (const row of result.rows) {
    const safeName = row.name.replace(/[\t\r\n]+/g, " ").trim() || `Label ${row.labelId}`;
    lines.push(
      [
        String(row.labelId),
        safeName,
        String(row.voxelCount),
        fmt(row.volumeMm3),
        fmt(row.volumeMl),
        fmt(row.mean),
        fmt(row.std),
        fmt(row.median),
        fmt(row.min),
        fmt(row.max),
      ].join("\t"),
    );
  }
  return `${lines.join("\n")}\n`;
}
