export const DRIVE_NAME = "Neurodesk";

export interface WorkspaceEntry {
  name: string;
  path: string;
  dir: boolean;
  symlink?: boolean;
  size: number;
  mtimeMs: number;
  mounted?: boolean;
  readOnly?: boolean;
}

export interface WorkspaceStat {
  dir: boolean;
  symlink?: boolean;
  size: number;
  mtimeMs: number;
  version?: number;
  ino?: string;
  readOnly?: boolean;
}

export interface BridgeMemoryFilePrecondition {
  path: string;
  existed: boolean;
  type?: string;
  size?: number;
  mtimeMs?: number;
  version?: number;
  ino?: string;
}

export type BridgeCappedMemoryReadResult =
  | { status: "ok"; bytes: Uint8Array }
  | { status: "mounted"; mountRoot: string }
  | { status: "too-large"; size: number }
  | { status: "missing" };

export interface BridgeLocalMount {
  name: string;
  label: string;
  kind: "fsa" | "file-list";
  access: "read" | "readwrite";
  canUpgrade: boolean;
  hasGitAnnex?: boolean;
  skippedEntries?: number;
  mountId: number;
  savedId?: string;
}

export interface BridgeLocalFolderEntry {
  state: "mounted" | "needs-permission" | "unavailable";
  savedId?: string;
  name: string;
  label: string;
  kind: "fsa" | "file-list";
  access: "read" | "readwrite";
  canUpgrade: boolean;
  hasGitAnnex?: boolean;
  skippedEntries?: number;
  mountId?: number;
  reason?: string;
}

export interface BridgeLocalMountEvent {
  type: "attach" | "detach" | "update" | "unavailable" | "notice" | "restore" | "forget";
  name: string;
  mount?: BridgeLocalMount;
  savedId?: string;
  reason?: string;
}

export interface BridgeCopyToWorkspacePlan {
  sourcePath: string;
  destRoot: string;
  mountName?: string;
  mountId?: number;
  items: Array<{ sourcePath: string; destPath: string; size: number }>;
  totalBytes: number;
  skippedCount: number;
  budgetBytes: number;
  exceedsBudget: boolean;
}

export interface BridgeCopyToWorkspaceResult {
  destRoot: string;
  copiedFiles: string[];
  totalBytes: number;
}

export interface BridgeWriteBackPlan {
  sourcePath: string;
  mountName: string;
  mountId: number;
  targetDir: string;
  items: Array<{ sourcePath: string; targetRelPath: string; size: number; existsOnHost: boolean }>;
  totalBytes: number;
  overwriteCount: number;
  skippedSymlinks: number;
}

export interface BridgeWriteBackResult {
  written: string[];
  skipped: string[];
  failed: Array<{ path: string; error: string }>;
}

export interface CatalogTool {
  tool: string;
  latestBuild: string;
  latestVersion: string;
  builds: { id: string; version: string; date: string }[];
  description?: string;
  categories: string[];
}

export interface ExportWorkspaceResult {
  files: number;
  bytes: number;
  skippedMounted: string[];
}

export type BridgeCacheBudgetPreset = "auto" | "1g" | "4g" | "unlimited";
export type BridgeOpfsState = "disabled" | "writing" | "readonly" | "error";
export type BridgeContainerSourceMode = "cvmfs" | "auto";

export interface BridgeCvmfsDiagnostics {
  initialized: boolean;
  mode: "not-initialized" | "online" | "cached-lagging" | "offline";
  repository: string;
  revision?: number;
  rootCatalog?: string;
  mirror?: string;
  laggingMirrors: { mirror: string; revision: number }[];
}

export interface BridgeOfflineReadinessCheck {
  id: "app-shell" | "pyodide" | "tutorials" | "containers" | "local-ai";
  label: string;
  status: "ready" | "partial" | "missing";
  detail: string;
  bytes?: number;
}

export interface BridgeOfflineReadinessReport {
  generatedAt: string;
  online: boolean;
  overall: "ready" | "partial" | "missing";
  tutorialsInstalled: number;
  tutorialsTotal: number;
  savedContainers: number;
  savedContainerBytes: number;
  cvmfsObjects: number;
  storagePersisted?: boolean;
  localAiModelsCached?: string[];
  localAiRuntimeCached?: boolean;
  hostShellComplete?: boolean;
  checks: BridgeOfflineReadinessCheck[];
}

export interface BridgePrepareOfflineResult {
  installedPaths: string[];
  skippedCount: number;
  storagePersisted?: boolean;
  report: BridgeOfflineReadinessReport;
}

export interface BridgeDiagnostics {
  appVersion: string;
  crossOriginIsolated: boolean;
  sharedArrayBuffer: boolean;
  hardwareConcurrency?: number;
  opfsState: BridgeOpfsState;
  persistEnabled: boolean;
  storagePersisted?: boolean;
  cvmfs: BridgeCvmfsDiagnostics;
  storage: BridgeStorageSummary;
  report?: Record<string, unknown>;
  formattedLines?: string[];
}

export interface BridgeStorageSummary {
  opfsSupported: boolean;
  persistEnabled: boolean;
  opfsState: BridgeOpfsState;
  storagePersisted?: boolean;
  opfsFiles: number;
  opfsBytes: number;
  usageBytes?: number;
  quotaBytes?: number;
  cvmfsObjects: number;
  cvmfsBytes: number;
  cvmfsBudgetPreset: BridgeCacheBudgetPreset;
  cvmfsBudgetBytes?: number;
  archiveRangeEntries: number;
  mlCacheEntries: number;
  mlCacheBytes: number;
  mlCacheUnknownSizeEntries: number;
  mlCacheError?: string;
  pyodideCacheEntries?: number;
  pyodideCacheBytes?: number;
  pyodideCacheUnknownSizeEntries?: number;
  pyodideCacheError?: string;
  assetCacheEntries?: number;
  assetCacheBytes?: number;
  writerLockAvailable?: boolean;
  containerSource: BridgeContainerSourceMode;
  lastError?: string;
}

export interface BridgeWorkspaceUsageEntry {
  path: string;
  isDir: boolean;
  bytes: number;
  fileCount: number;
  mtimeMs: number;
  deletable: boolean;
  reason?: string;
}

export interface BridgeWorkspaceUsageSummary {
  totalBytes: number;
  totalFiles: number;
  truncated: boolean;
  entries: BridgeWorkspaceUsageEntry[];
  mountedFolders: string[];
}

export interface BridgePruneResult {
  evictedCount: number;
  evictedBytes: number;
  summary: BridgeStorageSummary;
}

export interface BridgeBudgetResult {
  summary: BridgeStorageSummary;
  pruneNote: string;
}

export interface BridgeSavedArchive {
  build: string;
  complete: boolean;
  enabled: boolean;
  bytesOnDisk: number;
  expectedBytes: number;
  etag: string;
  url: string;
  corrupt: boolean;
  phase?: "complete" | "corrupt" | "unverified" | "partial-resumable" | "partial-restart";
  error?: string;
}

export interface BridgeArchiveSaveProgress {
  build: string;
  done: number;
  total: number;
  state: "starting" | "downloading" | "verifying" | "complete" | "cancelled" | "error";
  error?: string;
}

export type BridgeRemoveArchiveResult =
  | { ok: true }
  | { ok: false; reason: "in-use" | "locks-unavailable" | "not-found" | "invalid-build"; error: string };

export interface BridgePendingPipeline {
  rawJson: string;
  sourceLabel: string;
}

export interface BridgeDicomResult {
  outputDir: string;
  files: string[];
  firstVolume?: string;
  log: string;
  exitCode?: number;
  partialWarning?: string;
}

export type BridgeBidsDatatype = "anat" | "func" | "dwi" | "fmap";

export interface BridgeScannedDicomSeries {
  id: string;
  niftiPath: string;
  extension: ".nii.gz" | ".nii";
  jsonPath?: string;
  bvalPath?: string;
  bvecPath?: string;
  sizeBytes: number;
  previewLabel: string;
  seriesNumber?: number;
  derivedOrScout: boolean;
  suggestedDatatype: BridgeBidsDatatype;
  suggestedSuffix: string;
  suggestedTask?: string;
  suggestedDir?: string;
  suggestedEcho?: string;
  suggestedPart?: string;
  sidecarError?: string;
}

export interface BridgeDicomBidsScanResult {
  series: BridgeScannedDicomSeries[];
  truncated: boolean;
  scannedFileCount: number;
}

export interface BridgeDicomBidsSeriesOverride {
  id: string;
  include: boolean;
  datatype: BridgeBidsDatatype;
  suffix: string;
  task?: string;
  acq?: string;
  ce?: string;
  rec?: string;
  dir?: string;
  run?: string;
  echo?: string;
  part?: string;
}

export interface BridgeDicomBidsImportConfig {
  sourceDir: string;
  datasetDir: string;
  datasetName?: string;
  subject: string;
  session?: string;
  series: BridgeDicomBidsSeriesOverride[];
}

export interface BridgeDicomBidsPlan {
  valid: boolean;
  datasetDir: string;
  subjectId: string;
  sessionId?: string;
  plannedFiles: {
    seriesId: string;
    sourcePath: string;
    targetPath: string;
    kind: "nifti" | "json" | "bval" | "bvec";
    injectTaskName?: string;
  }[];
  errors: { severity: "error" | "warning"; seriesId?: string; message: string }[];
  warnings: { severity: "error" | "warning"; seriesId?: string; message: string }[];
  includedSeriesCount: number;
  skippedSeriesCount: number;
}

export interface BridgeDicomBidsCommitResult {
  datasetDir: string;
  subjectId: string;
  sessionId?: string;
  writtenFiles: string[];
  createdDatasetDescription: boolean;
  updatedParticipantsTsv: boolean;
}

export interface BridgeOpenNeuroDataset {
  id: string;
  name: string;
  modalities: string[];
  subjects?: number;
}

export interface BridgeOpenNeuroFile {
  path: string;
  s3Key: string;
  size: number;
  subject?: string;
  modality?: string;
}

export interface BridgeOpenNeuroListing {
  id: string;
  prefix?: string;
  files: BridgeOpenNeuroFile[];
  subjects: string[];
  modalities: string[];
  truncated: boolean;
}

export interface BridgeConnectorProgress {
  loaded: number;
  total: number;
}

export interface BridgePublicS3Preset {
  label: string;
  bucketUrl: string;
  prefix: string;
}

export interface BridgePublicS3File {
  key: string;
  relPath: string;
  size: number;
  lastModified?: string;
}

export interface BridgePublicS3Listing {
  bucketUrl: string;
  bucketName: string;
  prefix: string;
  files: BridgePublicS3File[];
  truncated: boolean;
}

export interface BridgeZenodoRecord {
  id: string;
  title: string;
  doi?: string;
  description: string;
  fileCount: number;
  totalBytes: number;
}

export interface BridgeZenodoFile {
  key: string;
  size: number;
  checksum?: string;
  downloadUrl: string;
}

export interface BridgeZenodoListing {
  id: string;
  title: string;
  doi?: string;
  files: BridgeZenodoFile[];
}

export interface BridgeBidsListingItem {
  relPath: string;
  remoteKey: string;
  size: number;
  subject?: string;
  modality?: string;
}

export interface BridgeBidsSubsetFilter {
  subjects?: string[];
  modalities?: string[];
  suffixes?: string[];
  pathQuery?: string;
  includeDerivatives?: boolean;
  maxBudgetBytes?: number;
  maxFiles?: number;
}

export interface BridgeBidsSubsetPlanItem extends BridgeBidsListingItem {
  reason: "matched" | "root-metadata" | "inherited-sidecar" | "companion";
}

export interface BridgeBidsSubsetPlan {
  items: BridgeBidsSubsetPlanItem[];
  matchedCount: number;
  companionCount: number;
  totalBytes: number;
  budgetBytes: number;
  maxFiles: number;
  truncatedBlocked: boolean;
  blockReason?: string;
  exceedsBudget: boolean;
  exceedsMaxFiles: boolean;
  subjects: string[];
  modalities: string[];
  suffixes: string[];
}

export interface BridgeBidsSubsetProgress {
  completedFiles: number;
  totalFiles: number;
  downloadedFiles: number;
  skippedFiles: number;
  failedFiles: number;
  receivedBytes: number;
  budgetBytes: number;
  currentFile?: string;
}

export interface BridgeBidsSubsetDownloadRequest {
  source: "openneuro" | "s3";
  datasetId?: string;
  bucketUrl?: string;
  destRoot: string;
  files: BridgeBidsListingItem[];
  truncated: boolean;
  budgetBytes?: number;
  concurrency?: number;
}

export interface BridgeBidsSubsetDownloadResult {
  destRoot: string;
  downloaded: string[];
  skipped: string[];
  failed: { relPath: string; error: string }[];
  cancelled: boolean;
  budgetExceeded: boolean;
  receivedBytes: number;
}

export interface BridgeNotebookCellDiff {
  status: "added" | "removed" | "modified" | "unchanged";
  cellType: string;
  cellId?: string;
  oldIndex?: number;
  newIndex?: number;
  lines: string[];
  truncated?: boolean;
  outputsChanged: boolean;
  metadataChanged: boolean;
}

export interface BridgeNotebookDiffSummary {
  added: number;
  removed: number;
  modified: number;
  outputsOnly: number;
  unchanged: number;
}

export type BridgeNotebookDiffResult =
  | { ok: true; cells: BridgeNotebookCellDiff[]; summary: BridgeNotebookDiffSummary; truncated?: boolean }
  | { ok: false; reason: string };

export type BridgeToolValue = string | number | boolean | readonly string[] | undefined;

export interface BridgeToolInput {
  id: string;
  name: string;
  description?: string;
  type: "File" | "String" | "Number" | "Flag";
  "value-key": string;
  "command-line-flag"?: string;
  /** Boutiques 0.5 separator between command-line-flag and value (e.g. `"="` for `--othresh=path`). */
  "command-line-flag-separator"?: string;
  optional?: boolean;
  list?: boolean;
  "min-list-entries"?: number;
  "max-list-entries"?: number;
  minimum?: number;
  maximum?: number;
  integer?: boolean;
  "default-value"?: string | number | boolean;
  "value-choices"?: (string | number)[];
  accept?: string[];
  output?: boolean;
}

export interface BridgeToolOutputSpec {
  id: string;
  name: string;
  "path-template": string;
  when?: { input: string; equals?: string | number | boolean; truthy?: boolean };
  kind?: "nifti" | "file" | "dir" | "stdout";
}

export interface BridgeResolvedOutput {
  id: string;
  name: string;
  path: string;
  kind: "nifti" | "file" | "dir" | "stdout";
}

export interface BridgeToolDescriptor {
  id?: string;
  name: string;
  description: string;
  "tool-version": string;
  "schema-version": "0.5";
  "command-line": string;
  "container-image": { type: "neurodesk"; image: string };
  inputs: BridgeToolInput[];
  "output-files": BridgeToolOutputSpec[];
  custom?: { neurodesk?: { presets?: Record<string, { label: string; value: string }[]> } };
}

export interface BridgeToolRunResult {
  exitCode: number;
  argv: string[];
  outputs: string[];
  resolvedOutputs: BridgeResolvedOutput[];
  viaWasm: boolean;
  build?: string;
  source?: string;
  aborted?: boolean;
}

export interface BridgeTutorial {
  id: string;
  filename: string;
  title: string;
  description: string;
  kernel: "neurodesk-python" | "python";
}

export interface BridgeCompleteReply {
  matches: string[];
  cursorStart: number;
  cursorEnd: number;
}

export interface BridgeInspectReply {
  found: boolean;
  data: Record<string, string>;
}

export interface BridgeInputRequest {
  requestId: string;
  prompt: string;
  password: boolean;
}

export interface BridgeExecuteOptions {
  allowStdin?: boolean;
  onInputRequest?: (request: BridgeInputRequest) => void;
}

export interface BridgeCrosshairSyncMessage {
  sourceId: string;
  seq: number;
  mm: [number, number, number];
}

export type BidsIssueSeverity = "error" | "warning" | "info";

export interface BridgeBidsFinding {
  severity: BidsIssueSeverity;
  code: string;
  path: string;
  message: string;
  inheritedFrom?: string;
  /** Validated workspace-relative path under /data for one-click Open/Inspect actions. */
  openPath?: string;
}

export interface BridgeBidsImagingCandidate {
  relPath: string;
  wsPath: string;
  suffix: string;
  modality: string;
  bvalWsPath?: string;
  bvecWsPath?: string;
}

export interface BridgeBidsEegCandidate {
  relPath: string;
  wsPath: string;
  channelsWsPath?: string;
  eventsWsPath?: string;
}

export interface BridgeBidsInspection {
  root: string;
  datasetName?: string;
  bidsVersion?: string;
  fileCount: number;
  imagingCount: number;
  eegCount?: number;
  subjects: string[];
  modalities: string[];
  partialWorkspace: boolean;
  absentNotes: string[];
  findings: BridgeBidsFinding[];
  /** Bounded candidate lists for lazy extension-side header/sidecar integrity probes (Wave O1). */
  candidates?: {
    imaging: BridgeBidsImagingCandidate[];
    eeg: BridgeBidsEegCandidate[];
    truncated?: boolean;
  };
}

export type BridgeKernelMessage =
  | { type: "stream"; name: "stdout" | "stderr"; text: string }
  | { type: "display" | "result"; data: Record<string, string> }
  | { type: "error"; ename: string; evalue: string; traceback: string[] };

export interface BridgeKernelHandle {
  readonly build: string;
  readonly python: string;
  readonly ipython: boolean;
  isDead(): boolean;
  execute(
    code: string,
    onMessage: (msg: BridgeKernelMessage) => void,
    options?: BridgeExecuteOptions,
  ): Promise<"ok" | "error" | "aborted">;
  sendInputReply(requestId: string, value: string, options?: { cancelled?: boolean; eof?: boolean }): boolean;
  complete(code: string, cursorPos: number): Promise<BridgeCompleteReply>;
  inspect(code: string, cursorPos: number, detailLevel?: number): Promise<BridgeInspectReply>;
  interrupt(): void;
  shutdown(): void;
}

export interface BridgeTerminalHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export type BridgeNiimathQuickOpId = "smooth2mm" | "otsuMask" | "inm1000";

export interface BridgeNiimathQuickOpResult {
  op: BridgeNiimathQuickOpId;
  inputPath: string;
  outputPath: string;
  bytes: number;
  colormap: string;
  opacity: number;
}

/** Broader neuroimaging & electrophysiology extensions shown with a "GUI…" button in BIDS reports. */
export const GUI_IMAGING_EXT_RE =
  /\.(nii(\.gz)?|mgz|mgh|nrrd|mha|mhd|mif(\.gz)?|gii|trk|tck|vtk|dcm|edf|bdf|vhdr|set|fif)$/i;

/** Volumetric/surface imaging extensions that prefer MRI viewers (FSLeyes/ITK-SNAP/MRview) by default. */
export const VOLUMETRIC_GUI_EXT_RE =
  /\.(nii(\.gz)?|mgz|mgh|nrrd|mha|mhd|mif(\.gz)?|gii|trk|tck|vtk)$/i;

export interface BridgeGuiApp {
  build: string;
  tool: string;
  label: string;
  exec: string;
}

export interface BridgeGuiFileBinding {
  wsPath: string;
  guestPath: string;
  mountRoot?: string;
  mountId?: number;
  memoryIno?: number | bigint;
  fileSize?: number;
  fileMtimeMs?: number;
}

export interface BridgeOpenGuiAppResult {
  started: boolean;
  app: BridgeGuiApp;
  guestPath: string;
}

export interface NeurodeskBridge {
  list(path: string): Promise<WorkspaceEntry[]>;
  stat(path: string): Promise<WorkspaceStat>;
  read(path: string): Promise<Uint8Array>;
  readRange(path: string, offset: number, length: number): Promise<Uint8Array>;
  readMemoryFileCapped?(path: string, maxBytes: number): Promise<BridgeCappedMemoryReadResult>;
  commitStagedMemoryFiles?(
    files: Array<{ path: string; bytes: Uint8Array }>,
    preconditions?: BridgeMemoryFilePrecondition[],
  ): Promise<string[]>;
  blob(path: string): Promise<Blob>;
  isReadOnly(path: string): boolean;
  outputPathFor(wantedPath: string): { path: string; redirected: boolean; mountName?: string };
  memoryOutputPathFor?(wantedPath: string): { path: string; redirected: boolean; mountName?: string };
  commitStagedMemoryFiles?(
    files: Array<{ path: string; bytes: Uint8Array }>,
    preconditions?: Array<{ path: string; existed: boolean }>,
  ): Promise<string[]>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  writeIfAbsent?(path: string, bytes: Uint8Array): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unique(dir: string, name: string): Promise<string>;
  writeMemoryBundleDir(
    parentDir: string,
    folderSlug: string,
    files: Record<string, string>,
  ): Promise<{ dirPath: string; fileCount: number }>;
  writeNiivueSidecar(relPath: string, bytes: Uint8Array): Promise<void>;
  removeNiivueSidecar(relPath: string): Promise<void>;
  selectedContainer(): string;
  selectContainer(id: string): void;
  knownBuild(requested?: string): string | undefined;
  resolveBuild(requested?: string): Promise<string>;
  catalog(): Promise<CatalogTool[]>;
  runtimeStatus(): string;
  diagnostics(): Promise<BridgeDiagnostics>;
  offlineReadiness?(): Promise<BridgeOfflineReadinessReport>;
  prepareOfflineWorkspace?(): Promise<BridgePrepareOfflineResult>;
  cacheJupyterShell?(
    onProgress?: (done: number, total: number) => void,
  ): Promise<{
    version: string;
    cachedFiles: number;
    totalBytes: number;
    report: BridgeOfflineReadinessReport;
  }>;
  clearJupyterShellCache?(): Promise<{
    cleared: boolean;
    report: BridgeOfflineReadinessReport;
  }>;
  cacheHostAppShells?(
    onProgress?: (done: number, total: number) => void,
  ): Promise<{
    version: string;
    cacheName: string;
    cachedFiles: number;
    totalBytes: number;
    report: BridgeOfflineReadinessReport;
  }>;
  clearHostAppShellsCache?(): Promise<{
    cleared: boolean;
    report: BridgeOfflineReadinessReport;
  }>;
  cacheLocalAiRuntime?(
    onProgress?: (done: number, total: number, fileName?: string) => void,
  ): Promise<{
    version: string;
    cacheName: string;
    cachedFiles: number;
    totalBytes: number;
    report: BridgeOfflineReadinessReport;
  }>;
  clearLocalAiRuntimeCache?(): Promise<{
    cleared: boolean;
    report: BridgeOfflineReadinessReport;
  }>;
  runBrainMask?(
    inputPath: string,
    outputPath?: string,
  ): Promise<{
    maskPath: string;
    threshold: number;
    brainVoxels: number;
    holesFilled: number;
    brainVolumeMl: number;
    bytes: number;
    geometryPreservedFromRawHeader: boolean;
  }>;
  runAtlasVolumetry?(options: {
    volumePath: string;
    labelPath: string;
    lutPath?: string;
    frame?: number;
  }): Promise<{
    volumePath: string;
    labelPath: string;
    lutPath?: string;
    result: {
      volumeDims: [number, number, number];
      labelDims: [number, number, number];
      voxelVolumeMm3: number;
      gridMatched: boolean;
      usedWorldAffine: boolean;
      totalLabeledVoxels: number;
      totalLabeledVolumeMl: number;
      labelCount: number;
      truncated: boolean;
      rows: Array<{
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
      }>;
    };
    tsv: string;
  }>;
  runVolumeMath?(options: {
    op: string;
    inputPath: string;
    secondPath?: string;
    outputPath?: string;
    radius?: number;
    minThreshold?: number;
    maxThreshold?: number;
    maskNonZero?: boolean;
    frame?: number;
    signal?: AbortSignal;
  }): Promise<{
    outputPath: string;
    op: string;
    dims: [number, number, number];
    voxelVolumeMm3: number;
    nonzeroVoxels: number;
    nonzeroVolumeMl: number;
    min: number;
    max: number;
    mean: number;
    std: number;
    datatype: "int16" | "float32";
    bytes: number;
    geometryPreservedFromRawHeader: boolean;
  }>;
  git(argv: string[], cwd?: string, onOutput?: (text: string) => void, env?: Record<string, string>): Promise<number>;
  gitNotebookDiff(filepath: string, mode: "staged" | "working" | "untracked", cwd?: string): Promise<BridgeNotebookDiffResult>;
  loadSampleVolume(): Promise<string>;
  exportWorkspace(): Promise<ExportWorkspaceResult>;
  storageInfo(): Promise<BridgeStorageSummary>;
  probeOpfsLockStatus(): Promise<{ opfsState: BridgeStorageSummary["opfsState"]; writerLockAvailable: boolean }>;
  workspaceUsage(): Promise<BridgeWorkspaceUsageSummary>;
  deleteWorkspaceEntry(
    path: string,
    expectedBytes: number,
    expectedMtimeMs: number,
  ): Promise<{ deleted: boolean; path: string; freedBytes: number }>;
  setPersistData(enabled: boolean): Promise<BridgeStorageSummary>;
  flushPersistData(): Promise<void>;
  clearOpfsData(): Promise<BridgeStorageSummary>;
  clearCvmfsCache(): Promise<BridgeStorageSummary>;
  clearArchiveRanges(): Promise<BridgeStorageSummary>;
  clearMlCache(): Promise<BridgeStorageSummary>;
  clearLocalAiCache?(): Promise<BridgeStorageSummary>;
  clearPyodideCache(): Promise<BridgeStorageSummary>;
  setCvmfsBudget(preset: BridgeCacheBudgetPreset): Promise<BridgeBudgetResult>;
  setContainerSource(mode: BridgeContainerSourceMode): Promise<BridgeStorageSummary>;
  pruneCvmfsCache(): Promise<BridgePruneResult>;
  listSavedArchives(): Promise<BridgeSavedArchive[]>;
  saveArchive(
    build: string,
    onProgress?: (event: BridgeArchiveSaveProgress) => void,
  ): Promise<{ build: string; size: number }>;
  cancelArchiveSave(build: string): boolean;
  removeArchive(build: string): Promise<BridgeRemoveArchiveResult>;
  canDeleteArchives(): boolean;
  peekPendingPipeline(): BridgePendingPipeline | undefined;
  consumePendingPipeline(): BridgePendingPipeline | undefined;
  setActiveFile?(path: string | undefined): void;
  convertDicomInWorkspace(path: string, outputDir?: string): Promise<BridgeDicomResult>;
  pickAndConvertDicoms(folderMode?: boolean): Promise<BridgeDicomResult | undefined>;
  scanDicomBidsSource(sourceDir: string): Promise<BridgeDicomBidsScanResult>;
  planDicomBidsImport(
    scanned: BridgeScannedDicomSeries[],
    config: BridgeDicomBidsImportConfig,
    options?: { truncated?: boolean },
  ): Promise<BridgeDicomBidsPlan>;
  commitDicomBidsImport(config: BridgeDicomBidsImportConfig): Promise<BridgeDicomBidsCommitResult>;
  listeningPorts(): Promise<number[]>;
  guestPortUrl(port: number, path?: string): Promise<string>;
  searchOpenNeuro(query: string): Promise<BridgeOpenNeuroDataset[]>;
  listOpenNeuroDataset(id: string, prefix?: string): Promise<BridgeOpenNeuroListing>;
  downloadOpenNeuroFile(
    id: string,
    relPath: string,
    s3Key?: string,
    onProgress?: (progress: BridgeConnectorProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<string>;
  publicS3Presets(): BridgePublicS3Preset[];
  listPublicS3(bucketUrl: string, prefix?: string): Promise<BridgePublicS3Listing>;
  downloadPublicS3File(
    bucketUrl: string,
    key: string,
    destPath?: string,
    onProgress?: (progress: BridgeConnectorProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<string>;
  planBidsSubset(
    items: BridgeBidsListingItem[],
    truncated: boolean,
    filter?: BridgeBidsSubsetFilter,
  ): Promise<BridgeBidsSubsetPlan>;
  downloadBidsSubset(
    request: BridgeBidsSubsetDownloadRequest,
    onProgress?: (progress: BridgeBidsSubsetProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<BridgeBidsSubsetDownloadResult>;
  searchZenodo(query: string): Promise<BridgeZenodoRecord[]>;
  listZenodoRecord(recordId: string): Promise<BridgeZenodoListing>;
  downloadZenodoFile(
    recordId: string,
    filename: string,
    downloadUrl: string,
    onProgress?: (progress: BridgeConnectorProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<string>;
  inspectLocalBids(dirPath: string): Promise<BridgeBidsInspection>;
  subscribeCrosshair(listener: (msg: BridgeCrosshairSyncMessage) => void): () => void;
  broadcastCrosshair(msg: BridgeCrosshairSyncMessage): void;
  /** Lazily loads the Boutiques tool descriptor registry chunk on first use and returns all descriptors. */
  loadToolDescriptors(): Promise<BridgeToolDescriptor[]>;
  toolDescriptors(): BridgeToolDescriptor[];
  buildToolArgv(
    idOrName: string,
    values: Record<string, BridgeToolValue>,
  ): string[];
  resolveToolOutputs(
    idOrName: string,
    values: Record<string, BridgeToolValue>,
  ): BridgeResolvedOutput[];
  runToolDescriptor(
    idOrName: string,
    values: Record<string, BridgeToolValue>,
    onOutput?: (text: string) => void,
    registerCancel?: (cancel: () => void) => void,
    options?: { stageOutputs?: boolean },
  ): Promise<BridgeToolRunResult>;
  tutorials(): BridgeTutorial[];
  installTutorial(id: string): Promise<string>;
  shareUrl(params: {
    container?: string;
    notebook?: string;
    data?: string;
    repo?: string;
    pipeline?: string;
    pipelineFragment?: string;
  }): string;
  startKernel(build: string, cwd: string): Promise<BridgeKernelHandle>;
  startTerminal(
    cols: number,
    rows: number,
    cwd: string,
    onData: (text: string) => void,
    onExit: (code: number | null) => void,
    isCancelled?: () => boolean,
  ): Promise<BridgeTerminalHandle>;
  onMountChange(listener: (folderName: string) => void): () => void;
  onMountEvent(listener: (event: BridgeLocalMountEvent) => void): () => void;
  localMountCapability(): "fsa" | "file-list" | "none";
  listLocalMounts(): BridgeLocalMount[];
  listLocalFolders(): BridgeLocalFolderEntry[];
  restoreLocalFolders(): Promise<BridgeLocalFolderEntry[]>;
  mountLocalFolder(access?: "read" | "readwrite"): Promise<BridgeLocalMount | undefined>;
  reconnectLocalFolder(savedId: string): Promise<BridgeLocalMount>;
  forgetLocalFolder(savedId: string): Promise<void>;
  allowLocalMountWrites(name: string): Promise<BridgeLocalMount>;
  unmountLocalFolder(name: string): Promise<void>;
  planCopyFromMount(sourcePath: string, destDir?: string): Promise<BridgeCopyToWorkspacePlan>;
  commitCopyFromMount(plan: BridgeCopyToWorkspacePlan): Promise<BridgeCopyToWorkspaceResult>;
  planExportToMount(sourcePath: string, mountName: string, targetSubdir?: string): Promise<BridgeWriteBackPlan>;
  commitExportToMount(plan: BridgeWriteBackPlan, conflictPolicy?: "skip" | "overwrite"): Promise<BridgeWriteBackResult>;
  runNiimathQuickOp(srcPath: string, op: BridgeNiimathQuickOpId): Promise<BridgeNiimathQuickOpResult>;
  displayAvailable(): boolean;
  openDisplay(): Promise<{ state: string; imageMiB: number }>;
  listGuiApps(build?: string): Promise<BridgeGuiApp[]>;
  prepareGuiFile(wsPath: string): Promise<BridgeGuiFileBinding>;
  openInGuiApp(
    wsPath: string,
    app?: Pick<BridgeGuiApp, "build" | "exec" | "label" | "tool">,
    binding?: BridgeGuiFileBinding,
  ): Promise<BridgeOpenGuiAppResult>;
  launchGuiApp(build: string, exec: string, args?: string[]): Promise<{ started: boolean }>;
  stopDisplay(): Promise<void>;
  restartDisplay(): Promise<void>;
}

/**
 * Returns the parent shell's Neurodesk bridge.
 */
export function getBridge(): NeurodeskBridge {
  const parent = window.parent as (Window & { __neurodesk?: NeurodeskBridge }) | null;
  const bridge = parent?.__neurodesk;
  if (!bridge) {
    throw new Error("Neurodesk host bridge is unavailable. Open JupyterLite through jupyter.html.");
  }
  return bridge;
}

/**
 * Extracts an error message safely across iframe realms (where `instanceof Error` is false).
 */
export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/**
 * Extracts a POSIX-style error code if present across iframe realms.
 */
export function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}
