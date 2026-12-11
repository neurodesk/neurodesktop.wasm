import type { NiiVueVolumeLike } from "./analysis.ts";
import {
  FIBER_COLOR_MODES,
  MESH_SHADERS,
  SCENE_BOOKMARK_SCHEMA_VERSION,
  type FiberColorMode,
  type LoadedLabelAtlas,
  type MeshShaderName,
  type NiivueSceneBookmark,
  type SceneBookmarkMesh,
} from "./atlas.ts";
import {
  allocateClusterDsegPaths,
  encodeNifti1LabelVolume,
  formatClusterDsegTsv,
  labelStatClusters,
} from "./cluster-export.ts";
import type { ClusterScanSnapshot, ClusterTableResult } from "./clusters.ts";
import { normalizeWorkspacePath } from "./layer-source.ts";
import { gzipNiftiBytes, workspacePathExists } from "./view-sidecars.ts";
import type { NiivueHostIO } from "./host-io.ts";

export interface BookmarkVolumeLike {
  id: string;
  name?: string;
  colormap: string;
  opacity?: number;
  cal_min?: number;
  cal_max?: number;
  colormapNegative?: unknown;
  cal_minNeg?: unknown;
  cal_maxNeg?: unknown;
}

export interface BookmarkMeshLayerLike {
  colormap?: string;
  opacity?: number;
  cal_min?: number;
  cal_max?: number;
}

export interface BookmarkMeshLike {
  id: string;
  opacity?: number;
  fiberRadius?: number;
  fiberColor?: string;
  layers?: readonly BookmarkMeshLayerLike[];
}

/** Builds a workspace-only `.niivue.json` scene bookmark object from current viewer layers. */
export function buildSceneBookmarkSnapshot(options: {
  volumes: readonly BookmarkVolumeLike[];
  meshes: readonly BookmarkMeshLike[];
  volumeWorkspacePaths: ReadonlyMap<string, string>;
  meshWorkspacePaths: ReadonlyMap<string, string>;
  meshLayerWorkspacePaths?: ReadonlyMap<string, readonly string[]>;
  meshShaderNames?: ReadonlyMap<string, MeshShaderName>;
  validColormaps: readonly string[];
  sliceType: NiivueSceneBookmark["sliceType"];
  crosshairMM?: readonly [number, number, number];
  clipPlane?: readonly [number, number, number];
  totalFrames4D: number;
  currentFrame4D: number;
  loadedAtlas?: LoadedLabelAtlas;
}): NiivueSceneBookmark {
  const volumes = options.volumes.map((v) => {
    const wsPath = options.volumeWorkspacePaths.get(v.id);
    if (!wsPath) {
      throw new Error(
        `Volume "${v.name}" is not a workspace file in /data and cannot be saved in a workspace-only .niivue.json scene bookmark.`,
      );
    }
    const layer: NiivueSceneBookmark["volumes"][number] = {
      path: wsPath,
      colormap: options.validColormaps.includes(v.colormap) ? v.colormap : "gray",
      opacity: typeof v.opacity === "number" && Number.isFinite(v.opacity) ? Math.max(0, Math.min(1, v.opacity)) : 1,
    };
    if (
      typeof v.cal_min === "number" &&
      typeof v.cal_max === "number" &&
      Number.isFinite(v.cal_min) &&
      Number.isFinite(v.cal_max) &&
      v.cal_min < v.cal_max
    ) {
      layer.cal_min = v.cal_min;
      layer.cal_max = v.cal_max;
    }
    if (
      typeof v.colormapNegative === "string" &&
      v.colormapNegative &&
      options.validColormaps.includes(v.colormapNegative)
    ) {
      layer.colormapNegative = v.colormapNegative;
    }
    if (
      typeof v.cal_minNeg === "number" &&
      typeof v.cal_maxNeg === "number" &&
      Number.isFinite(v.cal_minNeg) &&
      Number.isFinite(v.cal_maxNeg)
    ) {
      layer.cal_minNeg = v.cal_minNeg;
      layer.cal_maxNeg = v.cal_maxNeg;
    }
    return layer;
  });

  const meshes: SceneBookmarkMesh[] = options.meshes
    .map((m): SceneBookmarkMesh | undefined => {
      const wsPath = options.meshWorkspacePaths.get(m.id);
      if (!wsPath) return undefined;
      const entry: SceneBookmarkMesh = {
        path: wsPath,
        opacity: typeof m.opacity === "number" && Number.isFinite(m.opacity) ? Math.max(0, Math.min(1, m.opacity)) : 1,
      };
      const shader = options.meshShaderNames?.get(m.id);
      if (shader && (MESH_SHADERS as readonly string[]).includes(shader)) {
        entry.shader = shader;
      }
      if (typeof m.fiberRadius === "number" && Number.isFinite(m.fiberRadius) && m.fiberRadius >= 0 && m.fiberRadius <= 10) {
        entry.fiberRadius = m.fiberRadius;
      }
      if (typeof m.fiberColor === "string") {
        const norm = m.fiberColor === "DPV" ? "DPV0" : m.fiberColor;
        if ((FIBER_COLOR_MODES as readonly string[]).includes(norm)) {
          entry.fiberColor = norm as FiberColorMode;
        }
      }
      const layerPaths = options.meshLayerWorkspacePaths?.get(m.id);
      if (layerPaths && layerPaths.length > 0) {
        const savedLayers: NonNullable<SceneBookmarkMesh["layers"]> = [];
        for (let lIdx = 0; lIdx < layerPaths.length; lIdx++) {
          const lPath = layerPaths[lIdx];
          if (!lPath) continue;
          const liveLayer = m.layers?.[lIdx];
          const item: NonNullable<SceneBookmarkMesh["layers"]>[number] = { path: lPath };
          if (liveLayer?.colormap && options.validColormaps.includes(liveLayer.colormap)) {
            item.colormap = liveLayer.colormap;
          }
          if (typeof liveLayer?.opacity === "number" && Number.isFinite(liveLayer.opacity)) {
            item.opacity = Math.max(0, Math.min(1, liveLayer.opacity));
          }
          if (
            typeof liveLayer?.cal_min === "number" &&
            typeof liveLayer?.cal_max === "number" &&
            Number.isFinite(liveLayer.cal_min) &&
            Number.isFinite(liveLayer.cal_max) &&
            liveLayer.cal_min < liveLayer.cal_max
          ) {
            item.cal_min = liveLayer.cal_min;
            item.cal_max = liveLayer.cal_max;
          }
          savedLayers.push(item);
        }
        if (savedLayers.length > 0) entry.layers = savedLayers;
      }
      return entry;
    })
    .filter((m): m is SceneBookmarkMesh => Boolean(m));

  if (!volumes.length && !meshes.length) throw new Error("No volumes or meshes loaded to bookmark.");

  return {
    schemaVersion: SCENE_BOOKMARK_SCHEMA_VERSION,
    sliceType: options.sliceType,
    crosshairMM: options.crosshairMM ? ([...options.crosshairMM] as [number, number, number]) : undefined,
    clipPlane: options.clipPlane ? ([...options.clipPlane] as [number, number, number]) : undefined,
    frame4D: options.totalFrames4D > 1 ? options.currentFrame4D : undefined,
    volumes,
    meshes: meshes.length ? meshes : undefined,
    atlasPath: options.loadedAtlas?.path,
    atlasLutPath: options.loadedAtlas?.lutPath,
  };
}

/** Resolves a writable destination path for saving a `.niivue.json` bookmark (respecting RO mount redirection). */
export async function resolveBookmarkSavePath(
  io: NiivueHostIO,
  bookmark: NiivueSceneBookmark,
  targetPath?: string,
): Promise<string> {
  if (targetPath) {
    const normalized = normalizeWorkspacePath(targetPath);
    return io.outputPathFor ? io.outputPathFor(normalized).path : normalized;
  }
  const basePath = bookmark.volumes[0]?.path ?? bookmark.meshes?.[0]?.path ?? "scene";
  const slash = basePath.lastIndexOf("/");
  const dir = slash >= 0 ? basePath.slice(0, slash) : "";
  const stem =
    (slash >= 0 ? basePath.slice(slash + 1) : basePath).replace(
      /\.(nii(\.gz)?|gii|mz3|trk|tck|trx|pial|white|inflated|stl|obj|vtk|ply)$/i,
      "",
    ) || "scene";
  const desired = `${stem}.niivue.json`;
  const rawDest = io.uniquePath ? await io.uniquePath(dir, desired) : (dir ? `${dir}/${desired}` : desired);
  return io.outputPathFor ? io.outputPathFor(rawDest).path : rawDest;
}

/** Encodes and writes a ranked INT16 cluster mask (`*_clusters_dseg.nii.gz`) + BIDS LUT (`*_clusters_dseg.tsv`). */
export async function saveClusterMaskArtifacts(options: {
  io: NiivueHostIO;
  vol: NiiVueVolumeLike & {
    id: string;
    name?: string;
    hdr?: NiiVueVolumeLike["hdr"] & { qform_code?: number; sform_code?: number };
  };
  clusterSnap: ClusterTableResult;
  scanSnap: ClusterScanSnapshot | undefined;
  rawSourceHeader: Uint8Array | undefined;
  srcWsPath: string | undefined;
}): Promise<{
  niftiPath: string;
  tsvPath: string;
  maxLabel: number;
  labeledClusters: number;
  totalClusters: number;
  truncated: boolean;
  exceedsCohortLabelCap: boolean;
  geometryPreservedFromRawHeader: boolean;
  tsvSaved: boolean;
  warnings: string[];
}> {
  const { io, vol, clusterSnap, scanSnap, rawSourceHeader, srcWsPath } = options;
  if (!io.writeFile) throw new Error("Workspace writeFile bridge is not available.");

  const masked = labelStatClusters(vol, clusterSnap, scanSnap);
  const encoded = encodeNifti1LabelVolume({
    labels: masked.labels,
    nx: masked.nx,
    ny: masked.ny,
    nz: masked.nz,
    maxLabel: masked.maxLabel,
    rawSourceHeader,
    fallbackHdr: vol.hdr,
  });

  const canGzip = typeof CompressionStream === "function";
  const niftiOutBytes = canGzip ? await gzipNiftiBytes(encoded.bytes) : encoded.bytes;
  const ext: ".nii.gz" | ".nii" = canGzip ? ".nii.gz" : ".nii";
  const outputBasePath = srcWsPath && io.outputPathFor ? io.outputPathFor(srcWsPath).path : srcWsPath;
  const { niftiPath, tsvPath } = await allocateClusterDsegPaths(
    outputBasePath,
    vol.name ?? clusterSnap.volumeName ?? "statmap",
    (p) => workspacePathExists(io, p),
    ext,
  );

  await io.writeFile(niftiPath, niftiOutBytes);
  let tsvSaved = false;
  const warnings: string[] = [];
  if (encoded.warning) warnings.push(encoded.warning);
  if (masked.truncated) {
    warnings.push(`saved top ${masked.labeledClusterCount} of ${masked.totalClusters} clusters`);
  }
  if (masked.exceedsCohortLabelCap) {
    warnings.push(`Cohort dseg_all_labels caps per-scan labels at 256 (exported ${masked.labeledClusterCount})`);
  }

  const tsvText = formatClusterDsegTsv(clusterSnap);
  try {
    await io.writeFile(tsvPath, new TextEncoder().encode(tsvText));
    tsvSaved = true;
  } catch (tsvErr) {
    warnings.push(`mask saved, but LUT write failed (${tsvErr instanceof Error ? tsvErr.message : tsvErr})`);
  }

  return {
    niftiPath,
    tsvPath,
    maxLabel: masked.maxLabel,
    labeledClusters: masked.labeledClusterCount,
    totalClusters: masked.totalClusters,
    truncated: masked.truncated,
    exceedsCohortLabelCap: masked.exceedsCohortLabelCap,
    geometryPreservedFromRawHeader: encoded.geometryPreservedFromRawHeader,
    tsvSaved,
    warnings,
  };
}
