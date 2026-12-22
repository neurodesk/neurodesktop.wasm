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
  BridgePublicS3Preset,
  BridgeScannedDicomSeries,
  BridgeZenodoListing,
  BridgeZenodoRecord,
} from "../../jupyter/src/bridge.ts";
import type { ConnectorsBridgeContext } from "./connectors-bridge.ts";
import { pickLocalDicomFiles } from "./dicom-picker.ts";
import { CURATED_S3_PRESETS } from "./s3-presets.ts";

const loadConnectorsBridge = () => import("./connectors-bridge.ts");

/**
 * DICOM, BIDS, OpenNeuro, Public S3, and Zenodo connector slice of `NeurodeskBridge`.
 * Hoists a single dynamic loader for `./connectors-bridge.ts` while keeping
 * `pickLocalDicomFiles()` synchronous on user activation.
 */
export function createJupyterConnectorsSlice(ctx: ConnectorsBridgeContext) {
  return {
    async convertDicomInWorkspace(path: string, outputDir?: string): Promise<BridgeDicomResult> {
      return (await loadConnectorsBridge()).convertDicomInWorkspace(ctx, path, outputDir);
    },

    async pickAndConvertDicoms(folderMode = true): Promise<BridgeDicomResult | undefined> {
      // Open file picker synchronously inside user activation before lazy-importing dcm2niix converter.
      const files = await pickLocalDicomFiles(folderMode);
      if (!files.length) return undefined;
      return (await loadConnectorsBridge()).convertPickedLocalDicoms(ctx, files);
    },

    async scanDicomBidsSource(sourceDir: string): Promise<BridgeDicomBidsScanResult> {
      return (await loadConnectorsBridge()).scanDicomBidsSource(ctx, sourceDir);
    },

    async planDicomBidsImport(
      scanned: BridgeScannedDicomSeries[],
      config: BridgeDicomBidsImportConfig,
      options: { truncated?: boolean } = {},
    ): Promise<BridgeDicomBidsPlan> {
      return (await loadConnectorsBridge()).planDicomBidsImport(ctx, scanned, config, options);
    },

    async commitDicomBidsImport(config: BridgeDicomBidsImportConfig): Promise<BridgeDicomBidsCommitResult> {
      return (await loadConnectorsBridge()).commitDicomBidsImport(ctx, config);
    },

    async searchOpenNeuro(query: string): Promise<BridgeOpenNeuroDataset[]> {
      return (await loadConnectorsBridge()).searchOpenNeuro(query);
    },

    async listOpenNeuroDataset(id: string, prefix?: string): Promise<BridgeOpenNeuroListing> {
      return (await loadConnectorsBridge()).listOpenNeuroDataset(id, prefix);
    },

    async downloadOpenNeuroFile(
      id: string,
      relPath: string,
      s3Key?: string,
      onProgress?: (progress: BridgeConnectorProgress) => void,
      registerCancel?: (cancel: () => void) => void,
    ): Promise<string> {
      return (await loadConnectorsBridge()).downloadOpenNeuroFile(ctx, id, relPath, s3Key, onProgress, registerCancel);
    },

    publicS3Presets(): BridgePublicS3Preset[] {
      return CURATED_S3_PRESETS.map((p) => ({ ...p }));
    },

    async listPublicS3(bucketUrl: string, prefix = ""): Promise<BridgePublicS3Listing> {
      return (await loadConnectorsBridge()).listPublicS3(bucketUrl, prefix);
    },

    async downloadPublicS3File(
      bucketUrl: string,
      key: string,
      destPath?: string,
      onProgress?: (progress: BridgeConnectorProgress) => void,
      registerCancel?: (cancel: () => void) => void,
    ): Promise<string> {
      return (await loadConnectorsBridge()).downloadPublicS3File(
        ctx,
        bucketUrl,
        key,
        destPath,
        onProgress,
        registerCancel,
      );
    },

    async planBidsSubset(
      items: BridgeBidsListingItem[],
      truncated: boolean,
      filter: BridgeBidsSubsetFilter = {},
    ): Promise<BridgeBidsSubsetPlan> {
      return (await loadConnectorsBridge()).planBidsSubset(items, truncated, filter);
    },

    async downloadBidsSubset(
      request: BridgeBidsSubsetDownloadRequest,
      onProgress?: (progress: BridgeBidsSubsetProgress) => void,
      registerCancel?: (cancel: () => void) => void,
    ): Promise<BridgeBidsSubsetDownloadResult> {
      return (await loadConnectorsBridge()).downloadBidsSubset(ctx, request, onProgress, registerCancel);
    },

    async searchZenodo(query: string): Promise<BridgeZenodoRecord[]> {
      return (await loadConnectorsBridge()).searchZenodo(query);
    },

    async listZenodoRecord(recordId: string): Promise<BridgeZenodoListing> {
      return (await loadConnectorsBridge()).listZenodoRecord(recordId);
    },

    async downloadZenodoFile(
      recordId: string,
      filename: string,
      downloadUrl: string,
      onProgress?: (progress: BridgeConnectorProgress) => void,
      registerCancel?: (cancel: () => void) => void,
    ): Promise<string> {
      return (await loadConnectorsBridge()).downloadZenodoFile(
        ctx,
        recordId,
        filename,
        downloadUrl,
        onProgress,
        registerCancel,
      );
    },

    async inspectLocalBids(dirPath: string): Promise<BridgeBidsInspection> {
      return (await loadConnectorsBridge()).inspectLocalBids(ctx, dirPath);
    },
  };
}
