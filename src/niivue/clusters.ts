/**
 * Pure, zero-VM 3D 26-connectivity statistical map thresholding and cluster peak table.
 *
 * Conventions:
 * - Operates in the selected volume's native NIfTI storage grid `(i, j, k)` using
 *   `linearIdx = i + j * nx + k * nx * ny` with explicit axis boundary checks.
 * - Applies `scalingParams(vol, scalingOverride)` (`slope * raw + inter`) BEFORE
 *   sign partitioning so negative `scl_slope` correctly flips positive/negative tails.
 * - Partitions positive (`val >= threshold`) and negative (`val <= -threshold`)
 *   voxels into separate connected-component passes so opposite-sign neighbors never merge.
 * - Retains only the top `maxClusters` ranked clusters in a bounded binary heap
 *   (`O(maxClusters)` memory even on pathological high-fragmentation inputs) while
 *   tracking exact `totalClusters`.
 * - Maps peak and center-of-mass native voxel indices directly through the volume's
 *   own `hdr.affine` scaled by `spatialUnitToMm(hdr.xyzt_units)` (never via RAS indices).
 * - Ranks clusters deterministically: `voxelCount desc`, `|peakValue| desc`, `peakLinearIdx asc`.
 */
import {
  isScalarVolume,
  scalingParams,
  spatialUnitToMm,
  voxelVolumeMm3,
  type IntensityScaling,
  type NiiVueVolumeLike,
} from "./analysis.ts";

export const CLUSTER_MAX_VOXELS = 32_000_000;
export const CLUSTER_DEFAULT_MAX_CLUSTERS = 200;
export const CLUSTER_MAX_CLUSTERS_CAP = 2000;

export type ClusterTailMode = "positive" | "negative" | "two-sided";

export interface StatCluster {
  rank: number;
  sign: "+" | "-";
  voxelCount: number;
  volumeMm3: number;
  peakValue: number;
  meanValue: number;
  peakIjk: [number, number, number];
  peakLinearIdx: number;
  peakWorldMm: [number, number, number];
  comWorldMm: [number, number, number];
  atlasRegion?: string;
}

export interface ClusterTableResult {
  volumeId: string;
  volumeName: string;
  frame: number;
  threshold: number;
  tailMode: ClusterTailMode;
  minVoxels: number;
  voxelVolumeMm3: number;
  totalSupraThresholdVoxels: number;
  totalClusters: number;
  truncated: boolean;
  clusters: StatCluster[];
  error?: string;
  cancelled?: boolean;
}

export interface FindStatClustersOptions {
  threshold: number;
  tailMode?: ClusterTailMode;
  minVoxels?: number;
  maxClusters?: number;
  frame?: number;
  scalingOverride?: IntensityScaling;
  resolveAtlasRegion?: (worldMm: [number, number, number]) => string | undefined;
  shouldCancel?: () => boolean;
}

export interface ClusterScanSnapshot {
  volumeId: string;
  imgRef: ArrayLike<number>;
  frame: number;
  threshold: number;
  tailMode: ClusterTailMode;
  minVoxels: number;
  maxClusters: number;
  scalingOverride?: IntensityScaling;
}

/**
 * Shared supra-threshold voxel test used by both `findStatClusters*` and
 * `labelStatClusters` so cluster table membership and exported label masks
 * can never diverge. Returns the scaled finite voxel value when supra-threshold,
 * or `undefined` otherwise.
 */
export function testSupraThresholdVoxel(
  raw: number,
  slope: number,
  inter: number,
  threshold: number,
  isPositive: boolean,
): number | undefined {
  if (!Number.isFinite(raw)) return undefined;
  const val = slope * raw + inter;
  if (!Number.isFinite(val)) return undefined;
  if (isPositive ? val < threshold : val > -threshold) return undefined;
  return val;
}

interface PreparedClusterScan {
  nx: number;
  ny: number;
  nz: number;
  nVox3D: number;
  frame: number;
  frameOffset: number;
  img: ArrayLike<number>;
  slope: number;
  inter: number;
  threshold: number;
  tailMode: ClusterTailMode;
  minVoxels: number;
  maxClusters: number;
  voxVolMm3: number;
}

function nativeIjkToWorldMm(
  vol: NiiVueVolumeLike,
  i: number,
  j: number,
  k: number,
): [number, number, number] {
  const hdr = vol.hdr;
  const scale = spatialUnitToMm(hdr?.xyzt_units);
  const a = hdr?.affine;
  if (
    Array.isArray(a) &&
    a.length >= 3 &&
    a[0]?.length >= 4 &&
    a[1]?.length >= 4 &&
    a[2]?.length >= 4
  ) {
    const x = (a[0][0] * i + a[0][1] * j + a[0][2] * k + a[0][3]) * scale;
    const y = (a[1][0] * i + a[1][1] * j + a[1][2] * k + a[1][3]) * scale;
    const z = (a[2][0] * i + a[2][1] * j + a[2][2] * k + a[2][3]) * scale;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return [x, y, z];
    }
  }
  const pix = hdr?.pixDims;
  const px = Math.abs(pix?.[1] ?? 1) || 1;
  const py = Math.abs(pix?.[2] ?? 1) || 1;
  const pz = Math.abs(pix?.[3] ?? 1) || 1;
  return [i * px * scale, j * py * scale, k * pz * scale];
}

function emptyClusterResult(
  vol: NiiVueVolumeLike | undefined,
  opts: FindStatClustersOptions,
  extra: Partial<ClusterTableResult>,
): ClusterTableResult {
  return {
    volumeId: vol?.id ?? "",
    volumeName: vol?.name ?? "volume",
    frame: Math.max(0, Math.floor(opts.frame ?? 0)),
    threshold: opts.threshold,
    tailMode: opts.tailMode ?? "two-sided",
    minVoxels: Math.max(1, Math.floor(opts.minVoxels ?? 1)),
    voxelVolumeMm3: vol ? voxelVolumeMm3(vol) : 0,
    totalSupraThresholdVoxels: 0,
    totalClusters: 0,
    truncated: false,
    clusters: [],
    ...extra,
  };
}

function validateAndPrepare(
  vol: NiiVueVolumeLike,
  opts: FindStatClustersOptions,
): { error: ClusterTableResult } | PreparedClusterScan {
  if (!vol || !vol.img || !vol.hdr?.dims) {
    return { error: emptyClusterResult(vol, opts, { error: "Selected volume has no voxel data." }) };
  }
  if (!isScalarVolume(vol)) {
    return {
      error: emptyClusterResult(vol, opts, {
        error: "Cluster thresholding requires a scalar volume (RGB/RGBA unsupported).",
      }),
    };
  }
  const threshold = opts.threshold;
  if (!Number.isFinite(threshold) || !(threshold > 0)) {
    return { error: emptyClusterResult(vol, opts, { error: "Threshold must be a finite number greater than 0." }) };
  }
  const nx = Math.floor(vol.hdr.dims[1] ?? 0);
  const ny = Math.floor(vol.hdr.dims[2] ?? 0);
  const nz = Math.floor(vol.hdr.dims[3] ?? 0);
  if (nx <= 0 || ny <= 0 || nz <= 0) {
    return { error: emptyClusterResult(vol, opts, { error: "Volume has invalid 3D dimensions." }) };
  }
  const nVox3D = nx * ny * nz;
  if (nVox3D > CLUSTER_MAX_VOXELS) {
    return {
      error: emptyClusterResult(vol, opts, {
        error: `Volume exceeds 3D cluster voxel cap (${nVox3D.toLocaleString()} > ${CLUSTER_MAX_VOXELS.toLocaleString()}).`,
      }),
    };
  }
  const loadedFrames = Math.floor(vol.img.length / nVox3D);
  if (loadedFrames <= 0) {
    return { error: emptyClusterResult(vol, opts, { error: "Volume voxel buffer is shorter than one 3D frame." }) };
  }
  const requestedFrame = Math.max(0, Math.floor(opts.frame ?? 0));
  const frame = Math.min(requestedFrame, loadedFrames - 1);
  const frameOffset = frame * nVox3D;
  const { slope, inter } = scalingParams(vol, opts.scalingOverride);
  const tailMode: ClusterTailMode = opts.tailMode ?? "two-sided";
  const minVoxels = Math.max(1, Math.floor(opts.minVoxels ?? 1));
  const maxClusters = Math.max(
    1,
    Math.min(CLUSTER_MAX_CLUSTERS_CAP, Math.floor(opts.maxClusters ?? CLUSTER_DEFAULT_MAX_CLUSTERS)),
  );
  return {
    nx,
    ny,
    nz,
    nVox3D,
    frame,
    frameOffset,
    img: vol.img,
    slope,
    inter,
    threshold,
    tailMode,
    minVoxels,
    maxClusters,
    voxVolMm3: voxelVolumeMm3(vol),
  };
}

/** Deterministic ranking: smaller return value means higher rank (comes earlier in table). */
function compareClusters(a: StatCluster, b: StatCluster): number {
  if (b.voxelCount !== a.voxelCount) return b.voxelCount - a.voxelCount;
  const absDiff = Math.abs(b.peakValue) - Math.abs(a.peakValue);
  if (absDiff !== 0) return absDiff;
  return a.peakLinearIdx - b.peakLinearIdx;
}

/**
 * Bounded top-K binary heap keeping the K best-ranked clusters (root = worst of the K kept)
 * so worst-case cluster count never allocates unbounded objects.
 */
class BoundedTopClusters {
  private readonly _cap: number;
  private readonly _heap: StatCluster[] = [];
  totalClusters = 0;

  constructor(cap: number) {
    this._cap = Math.max(1, cap);
  }

  /** Returns true if `a` is strictly worse than `b` (so `a` belongs nearer the root to be evicted first). */
  private _isWorse(a: StatCluster, b: StatCluster): boolean {
    return compareClusters(a, b) > 0;
  }

  push(c: StatCluster): void {
    this.totalClusters++;
    if (this._heap.length < this._cap) {
      this._heap.push(c);
      this._siftUp(this._heap.length - 1);
    } else if (compareClusters(c, this._heap[0]) < 0) {
      this._heap[0] = c;
      this._siftDown(0);
    }
  }

  toSortedArray(): StatCluster[] {
    return this._heap.slice().sort(compareClusters);
  }

  private _siftUp(idx: number): void {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (!this._isWorse(this._heap[i], this._heap[parent])) break;
      const tmp = this._heap[parent];
      this._heap[parent] = this._heap[i];
      this._heap[i] = tmp;
      i = parent;
    }
  }

  private _siftDown(idx: number): void {
    const n = this._heap.length;
    let i = idx;
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      let worst = i;
      if (left < n && this._isWorse(this._heap[left], this._heap[worst])) worst = left;
      if (right < n && this._isWorse(this._heap[right], this._heap[worst])) worst = right;
      if (worst === i) break;
      const tmp = this._heap[i];
      this._heap[i] = this._heap[worst];
      this._heap[worst] = tmp;
      i = worst;
    }
  }
}

function buildPasses(tailMode: ClusterTailMode): { sign: "+" | "-"; bit: number }[] {
  const passes: { sign: "+" | "-"; bit: number }[] = [];
  if (tailMode === "positive" || tailMode === "two-sided") passes.push({ sign: "+", bit: 1 });
  if (tailMode === "negative" || tailMode === "two-sided") passes.push({ sign: "-", bit: 2 });
  return passes;
}

function finalizeClusterTable(
  vol: NiiVueVolumeLike,
  prep: PreparedClusterScan,
  top: BoundedTopClusters,
  totalSupraThresholdVoxels: number,
  resolveAtlasRegion?: (worldMm: [number, number, number]) => string | undefined,
): ClusterTableResult {
  const kept = top.toSortedArray();
  for (let idx = 0; idx < kept.length; idx++) {
    kept[idx].rank = idx + 1;
    if (resolveAtlasRegion) {
      kept[idx].atlasRegion = resolveAtlasRegion(kept[idx].peakWorldMm);
    }
  }
  return {
    volumeId: vol.id,
    volumeName: vol.name ?? "volume",
    frame: prep.frame,
    threshold: prep.threshold,
    tailMode: prep.tailMode,
    minVoxels: prep.minVoxels,
    voxelVolumeMm3: prep.voxVolMm3,
    totalSupraThresholdVoxels,
    totalClusters: top.totalClusters,
    truncated: top.totalClusters > prep.maxClusters,
    clusters: kept,
  };
}

function makeClusterRecord(
  vol: NiiVueVolumeLike,
  voxVolMm3: number,
  sign: "+" | "-",
  count: number,
  sumVal: number,
  sumI: number,
  sumJ: number,
  sumK: number,
  peakVal: number,
  peakIdx: number,
  peakI: number,
  peakJ: number,
  peakK: number,
): StatCluster {
  return {
    rank: 0,
    sign,
    voxelCount: count,
    volumeMm3: count * voxVolMm3,
    peakValue: peakVal,
    meanValue: sumVal / count,
    peakIjk: [peakI, peakJ, peakK],
    peakLinearIdx: peakIdx,
    peakWorldMm: nativeIjkToWorldMm(vol, peakI, peakJ, peakK),
    comWorldMm: nativeIjkToWorldMm(vol, sumI / count, sumJ / count, sumK / count),
  };
}

/**
 * Shared generator core driving both synchronous `findStatClusters` and chunked
 * non-blocking `findStatClustersAsync`. Yields control periodically during BOTH
 * outer scanning AND inner connected-component BFS traversal so huge single clusters
 * cannot freeze the browser UI or ignore cancellation.
 */
function* scanClustersGen(
  vol: NiiVueVolumeLike,
  prep: PreparedClusterScan,
  resolveAtlasRegion?: (worldMm: [number, number, number]) => string | undefined,
  yieldEveryOps = 0,
): Generator<void, ClusterTableResult, boolean | undefined> {
  const { nx, ny, nz, nVox3D, frameOffset, img, slope, inter, threshold, tailMode, minVoxels, maxClusters, voxVolMm3 } =
    prep;
  const strideZ = nx * ny;
  const visited = new Uint8Array(nVox3D);
  const queue = new Int32Array(nVox3D);
  const top = new BoundedTopClusters(maxClusters);
  let totalSupra = 0;
  let ops = 0;

  for (const pass of buildPasses(tailMode)) {
    const isPos = pass.sign === "+";
    const bit = pass.bit;
    for (let k = 0; k < nz; k++) {
      const kOff = k * strideZ;
      for (let j = 0; j < ny; j++) {
        const kjOff = kOff + j * nx;
        for (let i = 0; i < nx; i++) {
          if (yieldEveryOps > 0 && ++ops >= yieldEveryOps) {
            ops = 0;
            if (yield) {
              return emptyClusterResult(vol, { threshold, tailMode, minVoxels, frame: prep.frame }, { cancelled: true });
            }
          }
          const seedIdx = kjOff + i;
          if ((visited[seedIdx] & bit) !== 0) continue;
          const seedVal = testSupraThresholdVoxel(img[frameOffset + seedIdx], slope, inter, threshold, isPos);
          if (seedVal === undefined) continue;

          visited[seedIdx] |= bit;
          let qHead = 0;
          let qTail = 0;
          queue[qTail++] = seedIdx;

          let count = 0;
          let sumVal = 0;
          let sumI = 0;
          let sumJ = 0;
          let sumK = 0;
          let peakVal = seedVal;
          let peakAbs = Math.abs(seedVal);
          let peakIdx = seedIdx;
          let peakI = i;
          let peakJ = j;
          let peakK = k;

          while (qHead < qTail) {
            if (yieldEveryOps > 0 && ++ops >= yieldEveryOps) {
              ops = 0;
              if (yield) {
                return emptyClusterResult(
                  vol,
                  { threshold, tailMode, minVoxels, frame: prep.frame },
                  { cancelled: true },
                );
              }
            }
            const cur = queue[qHead++];
            const ck = Math.floor(cur / strideZ);
            const rem = cur - ck * strideZ;
            const cj = Math.floor(rem / nx);
            const ci = rem - cj * nx;
            const curVal = slope * img[frameOffset + cur] + inter;

            count++;
            totalSupra++;
            sumVal += curVal;
            sumI += ci;
            sumJ += cj;
            sumK += ck;

            const curAbs = Math.abs(curVal);
            if (curAbs > peakAbs || (curAbs === peakAbs && cur < peakIdx)) {
              peakAbs = curAbs;
              peakVal = curVal;
              peakIdx = cur;
              peakI = ci;
              peakJ = cj;
              peakK = ck;
            }

            const kMin = ck > 0 ? ck - 1 : 0;
            const kMax = ck + 1 < nz ? ck + 1 : nz - 1;
            const jMin = cj > 0 ? cj - 1 : 0;
            const jMax = cj + 1 < ny ? cj + 1 : ny - 1;
            const iMin = ci > 0 ? ci - 1 : 0;
            const iMax = ci + 1 < nx ? ci + 1 : nx - 1;

            for (let nk = kMin; nk <= kMax; nk++) {
              const nkOff = nk * strideZ;
              for (let nj = jMin; nj <= jMax; nj++) {
                const nkjOff = nkOff + nj * nx;
                for (let ni = iMin; ni <= iMax; ni++) {
                  const nIdx = nkjOff + ni;
                  if ((visited[nIdx] & bit) !== 0) continue;
                  if (testSupraThresholdVoxel(img[frameOffset + nIdx], slope, inter, threshold, isPos) === undefined) continue;
                  visited[nIdx] |= bit;
                  queue[qTail++] = nIdx;
                }
              }
            }
          }

          if (count >= minVoxels) {
            top.push(
              makeClusterRecord(
                vol,
                voxVolMm3,
                pass.sign,
                count,
                sumVal,
                sumI,
                sumJ,
                sumK,
                peakVal,
                peakIdx,
                peakI,
                peakJ,
                peakK,
              ),
            );
          }
        }
      }
    }
  }

  return finalizeClusterTable(vol, prep, top, totalSupra, resolveAtlasRegion);
}

/**
 * Synchronous 26-connectivity 3D cluster finder matching `scipy.ndimage.label`
 * with `generate_binary_structure(3, 3)` run independently on positive and negative masks.
 */
export function findStatClusters(
  vol: NiiVueVolumeLike,
  opts: FindStatClustersOptions,
): ClusterTableResult {
  const prep = validateAndPrepare(vol, opts);
  if ("error" in prep) return prep.error;
  const gen = scanClustersGen(vol, prep, opts.resolveAtlasRegion, 0);
  const step = gen.next();
  return step.done ? step.value : emptyClusterResult(vol, opts, { error: "Unexpected incomplete cluster scan." });
}

/**
 * Chunked asynchronous 26-connectivity 3D cluster finder that yields to the
 * event loop periodically (including inside large single-cluster BFS traversals)
 * and supports cancellation on layer change, bookmark reload, or viewer dispose.
 */
export async function findStatClustersAsync(
  vol: NiiVueVolumeLike,
  opts: FindStatClustersOptions,
): Promise<ClusterTableResult> {
  const prep = validateAndPrepare(vol, opts);
  if ("error" in prep) return prep.error;

  const YIELD_EVERY_OPS = 65_536;
  const gen = scanClustersGen(vol, prep, opts.resolveAtlasRegion, YIELD_EVERY_OPS);
  let step = gen.next();
  while (!step.done) {
    await new Promise<void>((r) => setTimeout(r, 0));
    step = gen.next(Boolean(opts.shouldCancel?.()));
  }
  return step.value;
}

/**
 * RFC-4180 CSV field serializer with spreadsheet formula-injection neutralization
 * for untrusted text fields (such as external atlas LUT region labels).
 */
export function formatCsvTextField(raw: string): string {
  let safe = raw.replace(/\r\n/g, " ").replace(/[\r\n]/g, " ");
  if (/^[=+\-@\t]|^[\s\x00-\x1f]+[=+\-@]/.test(safe)) {
    safe = `'${safe}`;
  }
  if (/[",\t\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/** Formats a ClusterTableResult as RFC-4180 spreadsheet-safe CSV. */
export function formatClustersCsv(result: ClusterTableResult): string {
  const header = [
    "rank",
    "sign",
    "voxels",
    "volume_mm3",
    "peak_val",
    "mean_val",
    "peak_x_mm",
    "peak_y_mm",
    "peak_z_mm",
    "peak_i",
    "peak_j",
    "peak_k",
    "com_x_mm",
    "com_y_mm",
    "com_z_mm",
    "atlas_region",
  ].join(",");

  const fmt = (n: number, digits = 4): string => (Number.isFinite(n) ? n.toFixed(digits) : "");
  const lines = [header];
  for (const c of result.clusters) {
    lines.push(
      [
        String(c.rank),
        c.sign === "+" ? "pos" : "neg",
        String(c.voxelCount),
        fmt(c.volumeMm3, 2),
        fmt(c.peakValue, 5),
        fmt(c.meanValue, 5),
        fmt(c.peakWorldMm[0], 2),
        fmt(c.peakWorldMm[1], 2),
        fmt(c.peakWorldMm[2], 2),
        String(c.peakIjk[0]),
        String(c.peakIjk[1]),
        String(c.peakIjk[2]),
        fmt(c.comWorldMm[0], 2),
        fmt(c.comWorldMm[1], 2),
        fmt(c.comWorldMm[2], 2),
        formatCsvTextField(c.atlasRegion ?? ""),
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}
