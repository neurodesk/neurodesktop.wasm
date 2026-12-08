import type {
  BridgeBidsInspection,
  BridgeBidsListingItem,
  BridgeBidsSubsetDownloadRequest,
  BridgeBidsSubsetDownloadResult,
  BridgeBidsSubsetFilter,
  BridgeBidsSubsetPlan,
  BridgeBidsSubsetProgress,
  BridgeConnectorProgress,
  BridgeDicomBidsCommitResult,
  BridgeDicomBidsImportConfig,
  BridgeDicomBidsPlan,
  BridgeDicomBidsScanResult,
  BridgeDicomResult,
  BridgeOpenNeuroDataset,
  BridgeOpenNeuroListing,
  BridgePublicS3Listing,
  BridgeScannedDicomSeries,
  BridgeZenodoListing,
  BridgeZenodoRecord,
} from "../../jupyter/src/bridge.ts";
import type { Workspace } from "../app/files.ts";

export interface ConnectorsBridgeContext {
  workspace: Workspace;
  trackBusyPath: (path: string) => () => void;
}

export async function convertDicomInWorkspace(
  ctx: ConnectorsBridgeContext,
  path: string,
  outputDir?: string,
): Promise<BridgeDicomResult> {
  const { convertDicomInWorkspace: run } = await import("./dicom.ts");
  const releaseIn = ctx.trackBusyPath(path);
  const releaseOut = outputDir ? ctx.trackBusyPath(outputDir) : () => {};
  try {
    return await run(ctx.workspace, path, outputDir);
  } finally {
    releaseOut();
    releaseIn();
  }
}

export async function convertPickedLocalDicoms(
  ctx: ConnectorsBridgeContext,
  files: File[],
): Promise<BridgeDicomResult | undefined> {
  const { convertPickedLocalDicoms: run } = await import("./dicom.ts");
  return run(ctx.workspace, files);
}

export async function scanDicomBidsSource(
  ctx: ConnectorsBridgeContext,
  sourceDir: string,
): Promise<BridgeDicomBidsScanResult> {
  const { scanDicomBidsSource: scan } = await import("./dicom-bids.ts");
  return scan(ctx.workspace, sourceDir);
}

export async function planDicomBidsImport(
  ctx: ConnectorsBridgeContext,
  scanned: BridgeScannedDicomSeries[],
  config: BridgeDicomBidsImportConfig,
  options: { truncated?: boolean } = {},
): Promise<BridgeDicomBidsPlan> {
  const { planDicomBidsImport: plan } = await import("./dicom-bids.ts");
  const existing = new Set<string>();
  const cleanDataset = config.datasetDir.replace(/^\/+|\/+$/g, "");
  if (cleanDataset) {
    const st = ctx.workspace.memory.stat(`/${cleanDataset}`);
    if (st?.type === "dir") {
      const walk = (memDir: string, relPrefix: string) => {
        for (const entry of ctx.workspace.memory.readdir(memDir)) {
          if (entry.name === "." || entry.name === "..") continue;
          const childMem = `${memDir}/${entry.name}`;
          const childRel = `${relPrefix}/${entry.name}`;
          if (entry.type === "dir") walk(childMem, childRel);
          else if (entry.type === "file") existing.add(childRel);
        }
      };
      walk(`/${cleanDataset}`, cleanDataset);
    }
  }
  return plan(scanned, config, existing, new Set(ctx.workspace.folders.keys()), {
    truncated: options.truncated,
  });
}

export async function commitDicomBidsImport(
  ctx: ConnectorsBridgeContext,
  config: BridgeDicomBidsImportConfig,
): Promise<BridgeDicomBidsCommitResult> {
  const { commitDicomBidsImport: commit } = await import("./dicom-bids.ts");
  const releaseDest = ctx.trackBusyPath(config.datasetDir);
  try {
    return await commit(ctx.workspace, config);
  } finally {
    releaseDest();
  }
}

export async function searchOpenNeuro(query: string): Promise<BridgeOpenNeuroDataset[]> {
  const { searchOpenNeuro: run } = await import("./openneuro.ts");
  return run(query);
}

export async function listOpenNeuroDataset(id: string, prefix?: string): Promise<BridgeOpenNeuroListing> {
  const { listOpenNeuroDataset: run } = await import("./openneuro.ts");
  return run(id, undefined, prefix);
}

export async function downloadOpenNeuroFile(
  ctx: ConnectorsBridgeContext,
  id: string,
  relPath: string,
  s3Key?: string,
  onProgress?: (progress: BridgeConnectorProgress) => void,
  registerCancel?: (cancel: () => void) => void,
): Promise<string> {
  const { downloadOpenNeuroFile: run } = await import("./openneuro.ts");
  const controller = new AbortController();
  registerCancel?.(() => controller.abort());
  const releaseBusy = ctx.trackBusyPath(`${id}/${relPath}`);
  try {
    return await run(ctx.workspace, id, relPath, s3Key, {
      signal: controller.signal,
      onProgress,
    });
  } finally {
    releaseBusy();
  }
}

export async function listPublicS3(bucketUrl: string, prefix = ""): Promise<BridgePublicS3Listing> {
  const { listPublicS3Bucket } = await import("./connectors.ts");
  return listPublicS3Bucket(bucketUrl, prefix);
}

export async function downloadPublicS3File(
  ctx: ConnectorsBridgeContext,
  bucketUrl: string,
  key: string,
  destPath?: string,
  onProgress?: (progress: BridgeConnectorProgress) => void,
  registerCancel?: (cancel: () => void) => void,
): Promise<string> {
  const { downloadPublicS3File: run, resolvePublicS3DestPath } = await import("./connectors.ts");
  const controller = new AbortController();
  registerCancel?.(() => controller.abort());
  const busyTarget = resolvePublicS3DestPath(bucketUrl, key, destPath);
  const releaseBusy = ctx.trackBusyPath(busyTarget);
  try {
    return await run(ctx.workspace, bucketUrl, key, destPath, {
      signal: controller.signal,
      onProgress,
    });
  } finally {
    releaseBusy();
  }
}

export async function planBidsSubset(
  items: BridgeBidsListingItem[],
  truncated: boolean,
  filter: BridgeBidsSubsetFilter = {},
): Promise<BridgeBidsSubsetPlan> {
  const { planBidsSubset: run } = await import("./bids-subset.ts");
  return run(items, truncated, filter);
}

export async function downloadBidsSubset(
  ctx: ConnectorsBridgeContext,
  request: BridgeBidsSubsetDownloadRequest,
  onProgress?: (progress: BridgeBidsSubsetProgress) => void,
  registerCancel?: (cancel: () => void) => void,
): Promise<BridgeBidsSubsetDownloadResult> {
  const { downloadBidsSubset: run } = await import("./bids-subset.ts");
  const controller = new AbortController();
  registerCancel?.(() => controller.abort());
  const releaseBusy = ctx.trackBusyPath(request.destRoot);
  try {
    return await run(ctx.workspace, request, {
      signal: controller.signal,
      onProgress,
    });
  } finally {
    releaseBusy();
  }
}

export async function searchZenodo(query: string): Promise<BridgeZenodoRecord[]> {
  const { searchZenodoRecords } = await import("./connectors.ts");
  return searchZenodoRecords(query);
}

export async function listZenodoRecord(recordId: string): Promise<BridgeZenodoListing> {
  const { listZenodoRecordFiles } = await import("./connectors.ts");
  return listZenodoRecordFiles(recordId);
}

export async function downloadZenodoFile(
  ctx: ConnectorsBridgeContext,
  recordId: string,
  filename: string,
  downloadUrl: string,
  onProgress?: (progress: BridgeConnectorProgress) => void,
  registerCancel?: (cancel: () => void) => void,
): Promise<string> {
  const { downloadZenodoFile: run } = await import("./connectors.ts");
  const controller = new AbortController();
  registerCancel?.(() => controller.abort());
  const releaseBusy = ctx.trackBusyPath(`zenodo-${recordId}/${filename}`);
  try {
    return await run(ctx.workspace, recordId, filename, downloadUrl, {
      signal: controller.signal,
      onProgress,
    });
  } finally {
    releaseBusy();
  }
}

export async function inspectLocalBids(
  ctx: ConnectorsBridgeContext,
  dirPath: string,
): Promise<BridgeBidsInspection> {
  const { inspectLocalBids: run } = await import("./bids-check.ts");
  return run(ctx.workspace, dirPath);
}
