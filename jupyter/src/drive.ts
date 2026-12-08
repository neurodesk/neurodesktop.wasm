import {
  ContentProviderRegistry,
  IDefaultDrive,
  ServerConnection,
  type Contents,
  type ServiceManagerPlugin,
} from "@jupyterlab/services";
import { Signal, type ISignal } from "@lumino/signaling";
import {
  DRIVE_NAME,
  errorCode,
  errorMessage,
  getBridge,
  type NeurodeskBridge,
  type WorkspaceEntry,
} from "./bridge.ts";

const EMPTY_NOTEBOOK = {
  cells: [],
  metadata: {},
  nbformat: 4,
  nbformat_minor: 5,
};

const LIST_CACHE_MS = 1000;
const encoder = new TextEncoder();
const lossyUtf8 = new TextDecoder("utf-8");

interface ChunkUpload {
  nextChunk: number;
  parts: Uint8Array[];
}

function cleanPath(path: string): string {
  const parts: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) throw new Error(`Invalid path: ${path}`);
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/");
}

function splitPath(path: string): { dir: string; name: string } {
  const clean = cleanPath(path);
  const slash = clean.lastIndexOf("/");
  if (slash < 0) return { dir: "", name: clean };
  return { dir: clean.slice(0, slash), name: clean.slice(slash + 1) };
}

function notFoundError(path: string): ServerConnection.ResponseError {
  const response = new Response(null, { status: 404, statusText: "Not Found" });
  return new ServerConnection.ResponseError(response, `Path ${path} does not exist.`);
}

function isNotFound(error: unknown): boolean {
  if (errorCode(error) === "ENOENT") return true;
  return /\bENOENT\b|not found|does not exist/i.test(errorMessage(error));
}

function guessMime(name: string, isNotebook: boolean): string {
  if (isNotebook) return "application/x-ipynb+json";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : "";
  switch (ext) {
    case ".py": return "text/x-python";
    case ".js":
    case ".mjs": return "text/javascript";
    case ".ts": return "text/typescript";
    case ".json": return "application/json";
    case ".md":
    case ".markdown": return "text/markdown";
    case ".html":
    case ".htm": return "text/html";
    case ".css": return "text/css";
    case ".csv": return "text/csv";
    case ".tsv": return "text/tab-separated-values";
    case ".txt":
    case ".sh":
    case ".yml":
    case ".yaml": return "text/plain";
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".svg": return "image/svg+xml";
    case ".pdf": return "application/pdf";
    case ".gz": return "application/gzip";
    default: return "application/octet-stream";
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function isoTime(mtimeMs: number): string {
  return new Date(Number.isFinite(mtimeMs) ? mtimeMs : 0).toISOString();
}

/**
 * Default JupyterLite contents drive backed by Neurodesk's shared `/data` workspace.
 */
export class NeurodeskDrive implements Contents.IDrive {
  readonly name = DRIVE_NAME;
  readonly serverSettings: ServerConnection.ISettings = ServerConnection.makeSettings();
  readonly contentProviderRegistry = new ContentProviderRegistry();

  private readonly _bridge: NeurodeskBridge;
  private readonly _fileChanged = new Signal<Contents.IDrive, Contents.IChangedArgs>(this);
  private readonly _chunks = new Map<string, ChunkUpload>();
  private readonly _listCache = new Map<string, { at: number; entries: WorkspaceEntry[] }>();
  private readonly _mountedRoots = new Set<string>();
  private readonly _reserved = new Set<string>();
  private readonly _blobUrls: Array<{ path: string; url: string }> = [];
  private _unsubscribeMount: (() => void) | undefined;
  private _isDisposed = false;

  constructor(bridge: NeurodeskBridge) {
    this._bridge = bridge;
    const onEvent = bridge.onMountEvent
      ? bridge.onMountEvent((ev) => {
          if (ev.type === "attach") {
            this._mountedRoots.add(ev.name);
            this._invalidate();
            void this.get(ev.name, { content: false }).then((model) => {
              this._fileChanged.emit({ type: "new", oldValue: null, newValue: model });
            }).catch(() => {});
          } else if (ev.type === "detach") {
            this._mountedRoots.delete(ev.name);
            this._invalidate();
            this._revokeBlobsForPrefix(ev.name);
            this._fileChanged.emit({
              type: "delete",
              oldValue: this._metadataModel(ev.name, true, 0, Date.now(), false, true),
              newValue: null,
            });
          } else {
            this._invalidate();
          }
        })
      : bridge.onMountChange((folderName) => {
          this._mountedRoots.add(folderName);
          this._invalidate();
          void this.get(folderName, { content: false }).then((model) => {
            this._fileChanged.emit({ type: "new", oldValue: null, newValue: model });
          }).catch(() => {});
        });
    this._unsubscribeMount = onEvent;
  }

  private _revokeBlobs(): void {
    for (const entry of this._blobUrls) URL.revokeObjectURL(entry.url);
    this._blobUrls.length = 0;
  }

  private _revokeBlobsForPrefix(mountName: string): void {
    const prefix = `${mountName}/`;
    for (let i = this._blobUrls.length - 1; i >= 0; i--) {
      const entry = this._blobUrls[i];
      if (entry.path === mountName || entry.path.startsWith(prefix)) {
        URL.revokeObjectURL(entry.url);
        this._blobUrls.splice(i, 1);
      }
    }
  }

  get isDisposed(): boolean {
    return this._isDisposed;
  }

  get fileChanged(): ISignal<Contents.IDrive, Contents.IChangedArgs> {
    return this._fileChanged;
  }

  dispose(): void {
    if (this._isDisposed) return;
    this._isDisposed = true;
    this._unsubscribeMount?.();
    this._unsubscribeMount = undefined;
    this._chunks.clear();
    this._listCache.clear();
    this._reserved.clear();
    this._revokeBlobs();
    Signal.clearData(this);
  }

  private _invalidate(): void {
    this._listCache.clear();
  }

  private async _listCached(dir: string): Promise<WorkspaceEntry[]> {
    const clean = cleanPath(dir);
    const top = clean.split("/")[0];
    // Only cache listings inside mounted local folders (where FolderFs calls getFile() per entry);
    // in-memory /data listings are instant and should reflect terminal/container writes immediately.
    const cacheable = Boolean(top && this._mountedRoots.has(top));
    if (cacheable) {
      const cached = this._listCache.get(clean);
      const now = performance.now();
      if (cached && now - cached.at < LIST_CACHE_MS) return cached.entries;
      const entries = await this._bridge.list(clean);
      this._listCache.set(clean, { at: now, entries });
      return entries;
    }
    const entries = await this._bridge.list(clean);
    if (!clean) {
      for (const entry of entries) {
        if (entry.mounted) this._mountedRoots.add(entry.name);
      }
    }
    return entries;
  }

  /**
   * Picks a unique path not yet on disk AND not reserved by an in-flight
   * concurrent `newUntitled()` or `copy()` call.
   */
  private async _reserveUnique(dir: string, baseName: string): Promise<string> {
    const dot = baseName.indexOf(".");
    const [stem, ext] = dot > 0 ? [baseName.slice(0, dot), baseName.slice(dot)] : [baseName, ""];
    for (let i = 0; ; i++) {
      const candidateName = i ? `${stem}-${i}${ext}` : baseName;
      const candidate = await this._bridge.unique(dir, candidateName);
      if (!this._reserved.has(candidate)) {
        this._reserved.add(candidate);
        return candidate;
      }
    }
  }

  private _metadataModel(
    path: string,
    dir: boolean,
    size: number,
    mtimeMs: number,
    symlink = false,
    readOnly = false,
  ): Contents.IModel {
    const clean = cleanPath(path);
    const { name } = splitPath(clean);
    const isNotebook = !dir && !symlink && /\.ipynb$/i.test(name);
    const ts = isoTime(mtimeMs);
    return {
      name,
      path: clean,
      last_modified: ts,
      created: ts,
      content: null,
      format: null,
      mimetype: dir ? "" : guessMime(name, isNotebook),
      size: dir ? 0 : size,
      writable: !symlink && !readOnly,
      type: dir ? "directory" : isNotebook ? "notebook" : "file",
    };
  }

  async get(localPath: string, options?: Contents.IFetchOptions): Promise<Contents.IModel> {
    const clean = cleanPath(localPath);
    let stat;
    try {
      stat = await this._bridge.stat(clean);
    } catch (error) {
      if (isNotFound(error)) throw notFoundError(clean);
      throw new Error(errorMessage(error));
    }

    const wantContent = Boolean(options?.content);
    const readOnly = Boolean(stat.readOnly);
    if (stat.dir) {
      const model = this._metadataModel(clean, true, 0, stat.mtimeMs, false, readOnly);
      if (!wantContent) return model;
      const entries = await this._listCached(clean);
      return {
        ...model,
        format: "json",
        content: entries.map((entry) =>
          this._metadataModel(
            entry.path,
            entry.dir,
            entry.size,
            entry.mtimeMs,
            Boolean(entry.symlink),
            Boolean(entry.readOnly),
          ),
        ),
      };
    }

    if (stat.symlink && wantContent) {
      throw new Error(`Cannot open symlink in browser file viewer: ${clean}`);
    }

    const { name } = splitPath(clean);
    const isNotebook = !stat.symlink && (options?.type === "notebook" || (options?.type === undefined && /\.ipynb$/i.test(name)));
    const ts = isoTime(stat.mtimeMs);
    const writable = !stat.symlink && !readOnly;

    if (!wantContent) {
      return {
        name,
        path: clean,
        last_modified: ts,
        created: ts,
        content: null,
        format: null,
        mimetype: guessMime(name, isNotebook),
        size: stat.size,
        writable,
        type: isNotebook ? "notebook" : "file",
      };
    }

    const MAX_DRIVE_CONTENT_BYTES = 256 * 1024 * 1024;
    if (stat.size > MAX_DRIVE_CONTENT_BYTES) {
      throw new Error(
        `File "${clean}" (${(stat.size / (1024 * 1024)).toFixed(1)} MiB) exceeds the 256 MiB JupyterLite Contents API buffer limit. Open it directly in NiiVue / QC Gallery / EEG Viewer (which stream bounded ranges), access /data/${clean} from a Neurodesk Container kernel, or copy a subset into /data.`,
      );
    }

    const bytes = new Uint8Array(await this._bridge.read(clean));
    const size = bytes.byteLength;

    if (isNotebook && options?.format !== "text" && options?.format !== "base64") {
      const text = lossyUtf8.decode(bytes).trim();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : EMPTY_NOTEBOOK;
      } catch (error) {
        if (options?.type === "notebook") {
          throw new Error(`Invalid notebook JSON in ${clean}: ${errorMessage(error)}`);
        }
        parsed = undefined;
      }
      if (parsed !== undefined) {
        return {
          name,
          path: clean,
          last_modified: ts,
          created: ts,
          content: parsed,
          format: "json",
          mimetype: "application/x-ipynb+json",
          size,
          writable,
          type: "notebook",
        };
      }
    }

    if (options?.format === "text") {
      return {
        name,
        path: clean,
        last_modified: ts,
        created: ts,
        content: lossyUtf8.decode(bytes),
        format: "text",
        mimetype: guessMime(name, false),
        size,
        writable,
        type: "file",
      };
    }

    // Default to base64 when format is unspecified (e.g. Pyodide DriveFS open/mknod)
    // so arbitrary binary files and newly-created 0-byte files round-trip bit-exactly
    // instead of being coerced through lossy UTF-8 text encoding on close().
    return {
      name,
      path: clean,
      last_modified: ts,
      created: ts,
      content: bytesToBase64(bytes),
      format: "base64",
      mimetype: guessMime(name, false),
      size,
      writable,
      type: "file",
    };
  }

  async save(
    localPath: string,
    options: Partial<Contents.IModel> & Contents.IContentProvisionOptions = {},
  ): Promise<Contents.IModel> {
    const clean = cleanPath(localPath);
    if (!clean) throw new Error("Cannot overwrite workspace root.");

    if (options.type === "directory") {
      await this._bridge.mkdir(clean);
      this._invalidate();
      const model = await this.get(clean, { content: false });
      this._fileChanged.emit({ type: "save", oldValue: null, newValue: model });
      return model;
    }

    // Handle chunked uploads (>1 MB files in JupyterLab, e.g. NIfTI volumes)
    // with sequence validation; chunk 1 cleanly resets any abandoned prior upload.
    const chunk = options.chunk;
    if (chunk !== undefined) {
      if (chunk === 1) {
        this._chunks.delete(clean);
        const partBytes = this._encodeContent(options);
        this._chunks.set(clean, { nextChunk: 2, parts: [partBytes] });
        return this._metadataModel(clean, false, partBytes.byteLength, Date.now());
      }
      const upload = this._chunks.get(clean);
      if (!upload) {
        throw new Error(`Unexpected upload chunk ${chunk} for ${clean} with no active upload.`);
      }
      if (chunk === -1) {
        this._chunks.delete(clean);
        const partBytes = this._encodeContent(options);
        upload.parts.push(partBytes);
        const assembled = concatBytes(upload.parts);
        await this._bridge.write(clean, assembled);
        this._invalidate();
        const model = await this.get(clean, { content: false });
        this._fileChanged.emit({ type: "save", oldValue: null, newValue: model });
        return model;
      }
      if (!Number.isInteger(chunk) || chunk !== upload.nextChunk) {
        this._chunks.delete(clean);
        throw new Error(`Out-of-order upload chunk ${chunk} for ${clean} (expected ${upload.nextChunk}).`);
      }
      let partBytes: Uint8Array;
      try {
        partBytes = this._encodeContent(options);
      } catch (error) {
        this._chunks.delete(clean);
        throw error;
      }
      upload.parts.push(partBytes);
      upload.nextChunk++;
      const total = upload.parts.reduce((sum, b) => sum + b.byteLength, 0);
      return this._metadataModel(clean, false, total, Date.now());
    }

    this._chunks.delete(clean);
    const bytes = this._encodeContent(options);
    await this._bridge.write(clean, bytes);
    this._invalidate();
    const model = await this.get(clean, { content: false });
    this._fileChanged.emit({ type: "save", oldValue: null, newValue: model });
    return model;
  }

  private _encodeContent(options: Partial<Contents.IModel>): Uint8Array {
    const { content, format, type } = options;
    if (content === undefined || content === null) {
      return type === "notebook"
        ? encoder.encode(`${JSON.stringify(EMPTY_NOTEBOOK, null, 1)}\n`)
        : new Uint8Array(0);
    }
    if (format === "base64") {
      return base64ToBytes(String(content));
    }
    if (format === "json" || (type === "notebook" && typeof content === "object")) {
      const text = typeof content === "string" ? content : `${JSON.stringify(content, null, 1)}\n`;
      return encoder.encode(text);
    }
    if (typeof content === "string") {
      return encoder.encode(content);
    }
    return encoder.encode(`${JSON.stringify(content, null, 1)}\n`);
  }

  async newUntitled(options: Contents.ICreateOptions = {}): Promise<Contents.IModel> {
    const dir = cleanPath(options.path ?? "");
    const type = options.type ?? "file";
    let baseName: string;
    if (type === "directory") {
      baseName = "Untitled Folder";
    } else if (type === "notebook") {
      baseName = "Untitled.ipynb";
    } else {
      const ext = options.ext !== undefined ? options.ext : ".txt";
      const normalizedExt = ext && !ext.startsWith(".") ? `.${ext}` : ext;
      baseName = `untitled${normalizedExt}`;
    }

    const path = await this._reserveUnique(dir, baseName);
    try {
      if (type === "directory") {
        await this._bridge.mkdir(path);
      } else if (type === "notebook") {
        await this._bridge.write(path, encoder.encode(`${JSON.stringify(EMPTY_NOTEBOOK, null, 1)}\n`));
      } else {
        await this._bridge.write(path, new Uint8Array(0));
      }
      this._invalidate();
      const model = await this.get(path, { content: false });
      this._fileChanged.emit({ type: "new", oldValue: null, newValue: model });
      return model;
    } finally {
      this._reserved.delete(path);
    }
  }

  async rename(oldLocalPath: string, newLocalPath: string): Promise<Contents.IModel> {
    const from = cleanPath(oldLocalPath);
    const to = cleanPath(newLocalPath);
    const oldModel = await this.get(from, { content: false });
    try {
      await this._bridge.rename(from, to);
    } catch (error) {
      throw new Error(errorMessage(error));
    }
    this._chunks.delete(from);
    this._invalidate();
    const newModel = await this.get(to, { content: false });
    this._fileChanged.emit({ type: "rename", oldValue: oldModel, newValue: newModel });
    return newModel;
  }

  async delete(localPath: string): Promise<void> {
    const clean = cleanPath(localPath);
    const oldModel = await this.get(clean, { content: false }).catch(() => null);
    try {
      await this._bridge.remove(clean);
    } catch (error) {
      if (isNotFound(error)) throw notFoundError(clean);
      throw new Error(errorMessage(error));
    }
    this._chunks.delete(clean);
    this._invalidate();
    this._fileChanged.emit({ type: "delete", oldValue: oldModel, newValue: null });
  }

  async copy(localPath: string, toLocalDir: string): Promise<Contents.IModel> {
    const from = cleanPath(localPath);
    const destDir = cleanPath(toLocalDir);
    if (!from) throw new Error("Cannot copy workspace root.");
    const fromLower = from.toLowerCase();
    const destLower = destDir.toLowerCase();
    if (destLower === fromLower || destLower.startsWith(`${fromLower}/`)) {
      throw new Error(`Cannot copy folder "${from}" into itself.`);
    }
    const { name } = splitPath(from);
    const target = await this._reserveUnique(destDir, name);
    let created = false;
    try {
      await this._copyRecursive(from, target, () => { created = true; });
      this._invalidate();
      const model = await this.get(target, { content: false });
      this._fileChanged.emit({ type: "new", oldValue: null, newValue: model });
      return model;
    } catch (error) {
      if (created) {
        await this._bridge.remove(target).catch(() => {});
        this._invalidate();
      }
      throw error;
    } finally {
      this._reserved.delete(target);
    }
  }

  private async _copyRecursive(from: string, to: string, onRootCreated?: () => void): Promise<void> {
    const stat = await this._bridge.stat(from);
    if (stat.symlink) {
      throw new Error(`Cannot copy symlink: ${from}`);
    }
    if (!stat.dir) {
      const bytes = new Uint8Array(await this._bridge.read(from));
      await this._bridge.write(to, bytes);
      onRootCreated?.();
      return;
    }
    // Snapshot directory entries before creating destination directory.
    const entries = await this._bridge.list(from);
    await this._bridge.mkdir(to);
    onRootCreated?.();
    for (const entry of entries) {
      await this._copyRecursive(entry.path, `${to}/${entry.name}`);
    }
  }

  async getDownloadUrl(localPath: string): Promise<string> {
    const clean = cleanPath(localPath);
    const blob = this._bridge.blob
      ? await this._bridge.blob(clean)
      : new Blob([new Uint8Array(await this._bridge.read(clean)).buffer as ArrayBuffer]);
    const url = URL.createObjectURL(blob);
    this._blobUrls.push({ path: clean, url });
    if (this._blobUrls.length > 20) {
      const oldest = this._blobUrls.shift();
      if (oldest) URL.revokeObjectURL(oldest.url);
    }
    return url;
  }

  async createCheckpoint(localPath: string): Promise<Contents.ICheckpointModel> {
    const model = await this.get(localPath, { content: false }).catch(() => null);
    return {
      id: "checkpoint",
      last_modified: model?.last_modified ?? new Date().toISOString(),
    };
  }

  async listCheckpoints(_localPath: string): Promise<Contents.ICheckpointModel[]> {
    return [];
  }

  async restoreCheckpoint(_localPath: string, _checkpointID: string): Promise<void> {
    throw new Error("Checkpoints are not supported on the /data workspace.");
  }

  async deleteCheckpoint(_localPath: string, _checkpointID: string): Promise<void> {}
}

export const drivePlugin: ServiceManagerPlugin<Contents.IDrive> = {
  id: "@neurodesk/jupyterlite-extension:default-drive",
  description: "Provides the Neurodesk /data workspace as JupyterLite's default contents drive.",
  autoStart: true,
  provides: IDefaultDrive,
  activate: () => new NeurodeskDrive(getBridge()),
};
