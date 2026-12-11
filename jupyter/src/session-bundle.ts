import type { NeurodeskBridge } from "./bridge.ts";
import {
  MAX_SESSION_ENTRIES,
  MAX_SESSION_ENTRY_BYTES,
  MAX_SESSION_UNCOMPRESSED_BYTES,
  MAX_SESSION_ZIP_BYTES,
  crc32,
  decodeZip,
  encodeZip,
  sanitizeSessionEntryPath,
  sha256Hex,
  type ZipEntryDecoded,
  type ZipEntryInput,
} from "./zip-codec.ts";

export {
  MAX_SESSION_ENTRIES,
  MAX_SESSION_ENTRY_BYTES,
  MAX_SESSION_UNCOMPRESSED_BYTES,
  MAX_SESSION_ZIP_BYTES,
  crc32,
  decodeZip,
  encodeZip,
  sanitizeSessionEntryPath,
  sha256Hex,
  type ZipEntryDecoded,
  type ZipEntryInput,
};

export const SESSION_BUNDLE_SCHEMA_VERSION = 1;
export const SESSION_MANIFEST_FILENAME = "neurodesk-session.json";

export type SessionFileCategory = "notebook" | "pipeline" | "bookmark" | "qc" | "bids-meta";

export interface SessionPinnedContainer {
  container: string;
  source: string;
}

export interface SessionManifestFile {
  path: string;
  category: SessionFileCategory;
  sizeBytes: number;
  sha256: string;
}

export interface SessionBundleManifest {
  schemaVersion: 1;
  createdAt: string;
  sourceView: "jupyter" | "containers" | "vscode" | "desktop";
  pinnedContainers: SessionPinnedContainer[];
  files: SessionManifestFile[];
}

export interface SessionFilePrecondition {
  existed: boolean;
  type?: string;
  size?: number;
  mtimeMs?: number;
  version?: number;
  ino?: string;
}

function normalizeIno(ino: number | bigint | string | undefined): string | undefined {
  if (typeof ino === "bigint") return ino.toString();
  if (typeof ino === "number" && Number.isFinite(ino)) return String(ino);
  if (typeof ino === "string" && ino.length > 0) return ino;
  return undefined;
}

export type SessionCappedReadResult =
  | { status: "ok"; bytes: Uint8Array }
  | { status: "mounted"; mountRoot: string }
  | { status: "too-large"; size: number }
  | { status: "missing" };

export interface SessionBundleWorkspaceLike {
  find(pattern: RegExp): Promise<string[]>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
  stat(
    path: string,
  ): Promise<
    | { type: string; size?: number; mtime?: number; mtimeMs?: number; version?: number; ino?: number | bigint | string }
    | undefined
  >;
  mountedRootFor?: (path: string) => string | undefined;
  /** Optional synchronous/atomic mount-excluding capped read for export. */
  readMemoryFileCapped?: (
    path: string,
    maxBytes: number,
  ) => SessionCappedReadResult | Promise<SessionCappedReadResult>;
  /** Optional atomic memory-only batch commit with synchronous preconditions (never touches mounted host folders). */
  commitStagedMemoryFiles?: (
    files: ReadonlyMap<string, Uint8Array>,
    preconditions?: ReadonlyMap<string, SessionFilePrecondition>,
  ) => string[] | Promise<string[]>;
}

export interface SessionPreviewEntry {
  path: string;
  category: SessionFileCategory;
  sizeBytes: number;
  status: "create" | "overwrite" | "blocked";
  reason?: string;
  /** Destination snapshot captured at preview time for TOCTOU revalidation on commit. */
  destSnapshot: {
    existed: boolean;
    type?: string;
    size?: number;
    mtime?: number;
    version?: number;
    ino?: string;
  };
}

export interface SessionBundlePreview {
  manifest: SessionBundleManifest;
  entries: SessionPreviewEntry[];
  conflicts: string[];
  blocked: string[];
  pinnedContainers: SessionPinnedContainer[];
  totalBytes: number;
}

export interface SessionBundleImportResult {
  written: string[];
  renamed: Array<{ from: string; to: string }>;
  skipped: string[];
  blocked: string[];
  pinnedContainers: SessionPinnedContainer[];
  manifest: SessionBundleManifest;
}

export type SessionImportConflictPolicy = "skip" | "overwrite" | "rename";

// ---------------------------------------------------------------------------
// Artifact classification & pinned container extraction
// ---------------------------------------------------------------------------

/** Classifies whether a `/data` file belongs in a portable reproducible session bundle. */
export function classifySessionArtifact(path: string): SessionFileCategory | undefined {
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  if (segments.some((seg) => seg.startsWith("."))) return undefined;
  const base = segments[segments.length - 1] ?? "";
  if (lower.endsWith(".ipynb")) return "notebook";
  if (lower.endsWith(".neurodesk-pipeline.json")) return "pipeline";
  if (lower.endsWith(".niivue.json")) return "bookmark";
  if (
    base === "qc_ratings.tsv" ||
    base === "qc_report.html" ||
    base === "cohort_report.html" ||
    base.endsWith("_qc.json") ||
    base.endsWith("_dseg.tsv")
  ) {
    return "qc";
  }
  if (
    base === "dataset_description.json" ||
    base === "participants.tsv" ||
    base === "participants.json"
  ) {
    return "bids-meta";
  }
  return undefined;
}

/** Extracts container/build pins from `.ipynb` (`metadata.neurodesk`) or `.neurodesk-pipeline.json`. */
export function extractPinnedContainers(path: string, bytes: Uint8Array): SessionPinnedContainer[] {
  const pins: SessionPinnedContainer[] = [];
  const lower = path.toLowerCase();
  if (!lower.endsWith(".ipynb") && !lower.endsWith(".neurodesk-pipeline.json")) return pins;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return pins;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return pins;
  const obj = parsed as Record<string, unknown>;
  if (lower.endsWith(".ipynb")) {
    const meta = obj.metadata as Record<string, unknown> | undefined;
    const nd = meta?.neurodesk as Record<string, unknown> | undefined;
    const candidate =
      (typeof nd?.build === "string" && nd.build.trim()) ||
      (typeof nd?.container === "string" && nd.container.trim()) ||
      (typeof nd?.tool === "string" && nd.tool.trim()) ||
      undefined;
    if (candidate) pins.push({ container: candidate, source: path });
  } else if (lower.endsWith(".neurodesk-pipeline.json")) {
    const steps = Array.isArray(obj.steps) ? obj.steps : Array.isArray(obj.nodes) ? obj.nodes : [];
    for (const step of steps) {
      if (!step || typeof step !== "object") continue;
      const s = step as Record<string, unknown>;
      const c =
        (typeof s.build === "string" && s.build.trim()) ||
        (typeof s.container === "string" && s.container.trim()) ||
        (typeof s.tool === "string" && s.tool.trim()) ||
        (typeof s.toolId === "string" && s.toolId.trim()) ||
        undefined;
      if (c) pins.push({ container: c, source: path });
    }
  }
  return pins;
}

// ---------------------------------------------------------------------------
// High-level Session Bundle Export / Preview / Import
// ---------------------------------------------------------------------------

/** Collects reproducible session artifacts from writable `/data` and packs `.neurodesk-session.zip`. */
export async function exportSessionBundleZip(
  workspace: SessionBundleWorkspaceLike,
  options: {
    sourceView: "jupyter" | "containers" | "vscode" | "desktop";
    includePaths?: readonly string[];
  },
): Promise<{
  zipBytes: Uint8Array;
  manifest: SessionBundleManifest;
  filename: string;
  skippedCount: number;
  truncated: boolean;
}> {
  const allPaths = options.includePaths
    ? [...options.includePaths]
    : (await workspace.find(/./)).sort();

  const entries: ZipEntryInput[] = [];
  const manifestFiles: SessionManifestFile[] = [];
  const pinMap = new Map<string, SessionPinnedContainer>();
  // Reserve 512 KiB of the uncompressed cap for the manifest JSON itself.
  const maxPayloadBytes = MAX_SESSION_UNCOMPRESSED_BYTES - 512 * 1024;
  let totalBytes = 0;
  let skippedCount = 0;
  let truncated = false;

  for (const rawPath of allPaths) {
    let clean: string;
    try {
      clean = sanitizeSessionEntryPath(rawPath);
    } catch {
      continue;
    }
    const category = classifySessionArtifact(clean);
    if (!category) continue;
    // Never include files from mounted host folders in portable session bundles.
    if (workspace.mountedRootFor?.(clean)) {
      skippedCount++;
      continue;
    }
    if (entries.length >= MAX_SESSION_ENTRIES - 1) {
      truncated = true;
      break;
    }

    const remainingBudget = maxPayloadBytes - totalBytes;
    const entryCap = Math.min(MAX_SESSION_ENTRY_BYTES, remainingBudget);
    let bytes: Uint8Array;
    if (workspace.readMemoryFileCapped) {
      // Atomic mount-excluding capped read eliminates TOCTOU between stat() and read().
      const readRes = await workspace.readMemoryFileCapped(clean, entryCap);
      if (readRes.status === "missing") continue;
      if (readRes.status === "mounted") {
        skippedCount++;
        continue;
      }
      if (readRes.status === "too-large") {
        if (readRes.size <= MAX_SESSION_ENTRY_BYTES && readRes.size > remainingBudget) {
          truncated = true;
        }
        skippedCount++;
        continue;
      }
      bytes = readRes.bytes;
    } else {
      // Fallback for custom workspace adapters: check stat BEFORE reading bytes into memory.
      const st = await workspace.stat(clean).catch(() => undefined);
      if (!st || st.type === "dir" || st.type === "symlink") continue;
      if (typeof st.size === "number" && st.size > MAX_SESSION_ENTRY_BYTES) {
        skippedCount++;
        continue;
      }
      if (typeof st.size === "number" && st.size > remainingBudget) {
        truncated = true;
        skippedCount++;
        continue;
      }
      try {
        bytes = await workspace.read(clean);
      } catch {
        continue;
      }
      if (bytes.byteLength > MAX_SESSION_ENTRY_BYTES) {
        skippedCount++;
        continue;
      }
      if (bytes.byteLength > remainingBudget) {
        truncated = true;
        skippedCount++;
        continue;
      }
    }
    totalBytes += bytes.byteLength;

    const hash = await sha256Hex(bytes);
    entries.push({ path: clean, bytes });
    manifestFiles.push({
      path: clean,
      category,
      sizeBytes: bytes.byteLength,
      sha256: hash,
    });
    for (const pin of extractPinnedContainers(clean, bytes)) {
      pinMap.set(`${pin.container}\0${pin.source}`, pin);
    }
  }

  const manifest: SessionBundleManifest = {
    schemaVersion: SESSION_BUNDLE_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    sourceView: options.sourceView,
    pinnedContainers: [...pinMap.values()],
    files: manifestFiles,
  };

  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n");
  if (totalBytes + manifestBytes.byteLength > MAX_SESSION_UNCOMPRESSED_BYTES) {
    throw new Error("Session bundle exceeds the 64 MiB uncompressed safety limit.");
  }
  const zipBytes = await encodeZip([
    { path: SESSION_MANIFEST_FILENAME, bytes: manifestBytes },
    ...entries,
  ]);
  if (zipBytes.byteLength > MAX_SESSION_ZIP_BYTES) {
    throw new Error("Encoded session bundle exceeds the 64 MiB ZIP size limit.");
  }

  const stamp = manifest.createdAt.slice(0, 10);
  return {
    zipBytes,
    manifest,
    filename: `neurodesk-session-${stamp}.neurodesk-session.zip`,
    skippedCount,
    truncated,
  };
}

function parseManifest(bytes: Uint8Array): SessionBundleManifest {
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Session manifest must be a JSON object.");
  }
  if (parsed.schemaVersion !== SESSION_BUNDLE_SCHEMA_VERSION) {
    throw new Error(`Unsupported session bundle schemaVersion "${String(parsed.schemaVersion)}".`);
  }
  if (!Array.isArray(parsed.files)) {
    throw new Error("Session manifest is missing required files array.");
  }
  const seenLower = new Set<string>();
  const files: SessionManifestFile[] = [];
  for (let i = 0; i < parsed.files.length; i++) {
    const raw = parsed.files[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Manifest files[${i}] must be an object.`);
    }
    const f = raw as Record<string, unknown>;
    const clean = sanitizeSessionEntryPath(f.path as string);
    const lowerKey = clean.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`Manifest contains duplicate path "${clean}".`);
    }
    seenLower.add(lowerKey);
    const expectedCategory = classifySessionArtifact(clean);
    if (!expectedCategory || f.category !== expectedCategory) {
      throw new Error(`Manifest files[${i}] ("${clean}") has invalid category "${String(f.category)}".`);
    }
    if (
      typeof f.sizeBytes !== "number" ||
      !Number.isInteger(f.sizeBytes) ||
      f.sizeBytes < 0 ||
      f.sizeBytes > MAX_SESSION_ENTRY_BYTES
    ) {
      throw new Error(`Manifest files[${i}] ("${clean}") has invalid sizeBytes.`);
    }
    if (typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(f.sha256)) {
      throw new Error(`Manifest files[${i}] ("${clean}") is missing a valid 64-hex sha256 digest.`);
    }
    files.push({
      path: clean,
      category: expectedCategory,
      sizeBytes: f.sizeBytes,
      sha256: f.sha256.toLowerCase(),
    });
  }
  const pinnedContainers = Array.isArray(parsed.pinnedContainers)
    ? (parsed.pinnedContainers as SessionPinnedContainer[]).filter(
        (p) => p && typeof p.container === "string" && typeof p.source === "string",
      )
    : [];
  const sv = parsed.sourceView;
  const sourceView: SessionBundleManifest["sourceView"] =
    sv === "jupyter" || sv === "containers" || sv === "vscode" || sv === "desktop" ? sv : "containers";
  return {
    schemaVersion: 1,
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
    sourceView,
    pinnedContainers,
    files,
  };
}

/** Validates a `.neurodesk-session.zip` archive (requiring strict manifest bijection + SHA-256 + sizes) and previews creates, overwrites, and blocked mounts. */
export async function previewSessionBundleImport(
  workspace: SessionBundleWorkspaceLike,
  zipBytes: Uint8Array,
): Promise<{ preview: SessionBundlePreview; decodedEntries: ZipEntryDecoded[] }> {
  const decoded = await decodeZip(zipBytes);
  let manifest: SessionBundleManifest | undefined;
  const dataEntries: ZipEntryDecoded[] = [];
  const pinMap = new Map<string, SessionPinnedContainer>();

  for (const entry of decoded) {
    if (entry.path === SESSION_MANIFEST_FILENAME) {
      manifest = parseManifest(entry.bytes);
      continue;
    }
    const category = classifySessionArtifact(entry.path);
    if (!category) {
      throw new Error(
        `Archive contains unsupported or hidden file "${entry.path}". Only reproducible session artifacts (.ipynb, .neurodesk-pipeline.json, .niivue.json, QC/BIDS metadata) are allowed.`,
      );
    }
    dataEntries.push(entry);
    for (const pin of extractPinnedContainers(entry.path, entry.bytes)) {
      pinMap.set(`${pin.container}\0${pin.source}`, pin);
    }
  }

  if (!manifest) {
    throw new Error(`Session bundle is missing required "${SESSION_MANIFEST_FILENAME}" manifest.`);
  }

  // Enforce strict 1-to-1 bijection + exact size + SHA-256 digest for EVERY archive entry.
  const byPath = new Map(dataEntries.map((e) => [e.path, e]));
  const manifestPaths = new Set<string>();
  for (const mf of manifest.files) {
    manifestPaths.add(mf.path);
    const found = byPath.get(mf.path);
    if (!found) {
      throw new Error(`Manifest lists "${mf.path}", but it is missing from the ZIP archive.`);
    }
    if (found.bytes.byteLength !== mf.sizeBytes) {
      throw new Error(`Size mismatch for "${mf.path}" (manifest=${mf.sizeBytes}, actual=${found.bytes.byteLength}).`);
    }
    const actual = await sha256Hex(found.bytes);
    if (actual !== mf.sha256) {
      throw new Error(`SHA-256 digest mismatch for "${mf.path}" in session bundle.`);
    }
  }
  for (const entry of dataEntries) {
    if (!manifestPaths.has(entry.path)) {
      throw new Error(`Archive contains unlisted file "${entry.path}" not declared in ${SESSION_MANIFEST_FILENAME}.`);
    }
  }
  for (const pin of manifest.pinnedContainers) {
    pinMap.set(`${pin.container}\0${pin.source}`, pin);
  }

  const previewEntries: SessionPreviewEntry[] = [];
  const conflicts: string[] = [];
  const blocked: string[] = [];
  let totalBytes = 0;

  for (const entry of dataEntries) {
    const category = classifySessionArtifact(entry.path)!;
    totalBytes += entry.bytes.byteLength;
    const mountedRoot = workspace.mountedRootFor?.(entry.path);
    if (mountedRoot) {
      blocked.push(entry.path);
      previewEntries.push({
        path: entry.path,
        category,
        sizeBytes: entry.bytes.byteLength,
        status: "blocked",
        reason: `Targets mounted local folder /data/${mountedRoot}`,
        destSnapshot: { existed: false },
      });
      continue;
    }
    const existing = await workspace.stat(entry.path).catch(() => undefined);
    if (existing) {
      const mtime = existing.mtime ?? existing.mtimeMs;
      const snapshot = {
        existed: true,
        type: existing.type,
        size: existing.size,
        mtime,
        version: existing.version,
        ino: normalizeIno(existing.ino),
      };
      if (existing.type === "dir") {
        blocked.push(entry.path);
        previewEntries.push({
          path: entry.path,
          category,
          sizeBytes: entry.bytes.byteLength,
          status: "blocked",
          reason: `Destination /data/${entry.path} is an existing directory`,
          destSnapshot: snapshot,
        });
        continue;
      }
      conflicts.push(entry.path);
      previewEntries.push({
        path: entry.path,
        category,
        sizeBytes: entry.bytes.byteLength,
        status: "overwrite",
        destSnapshot: snapshot,
      });
    } else {
      previewEntries.push({
        path: entry.path,
        category,
        sizeBytes: entry.bytes.byteLength,
        status: "create",
        destSnapshot: { existed: false },
      });
    }
  }

  return {
    preview: {
      manifest,
      entries: previewEntries,
      conflicts,
      blocked,
      pinnedContainers: [...pinMap.values()],
      totalBytes,
    },
    decodedEntries: dataEntries,
  };
}

async function allocateNonConflictingPath(
  workspace: SessionBundleWorkspaceLike,
  origPath: string,
  reservedLower: ReadonlySet<string>,
): Promise<string> {
  const slash = origPath.lastIndexOf("/");
  const dir = slash >= 0 ? origPath.slice(0, slash) : "";
  const file = slash >= 0 ? origPath.slice(slash + 1) : origPath;
  const dot = file.indexOf(".");
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : "";
  for (let n = 1; n <= 999; n++) {
    const candidate = `${dir ? `${dir}/` : ""}${stem}-imported-${n}${ext}`;
    if (
      !reservedLower.has(candidate.toLowerCase()) &&
      !workspace.mountedRootFor?.(candidate) &&
      !(await workspace.stat(candidate).catch(() => undefined))
    ) {
      return candidate;
    }
  }
  throw new Error(`Could not allocate non-conflicting path for "${origPath}".`);
}

function assertPreviewStillValid(
  expected: SessionBundlePreview,
  live: SessionBundlePreview,
): void {
  const liveByPath = new Map(live.entries.map((e) => [e.path, e]));
  if (expected.entries.length !== live.entries.length) {
    throw new Error("Session archive contents changed since preview; please retry import.");
  }
  for (const exp of expected.entries) {
    const cur = liveByPath.get(exp.path);
    if (!cur) {
      throw new Error(`Session entry "${exp.path}" missing on commit; please retry import.`);
    }
    if (exp.status !== cur.status) {
      throw new Error(
        `Workspace state changed for "/data/${exp.path}" since preview (${exp.status} -> ${cur.status}); aborting import before writing.`,
      );
    }
    if (
      exp.destSnapshot.existed !== cur.destSnapshot.existed ||
      exp.destSnapshot.type !== cur.destSnapshot.type ||
      exp.destSnapshot.size !== cur.destSnapshot.size ||
      exp.destSnapshot.mtime !== cur.destSnapshot.mtime ||
      exp.destSnapshot.version !== cur.destSnapshot.version ||
      exp.destSnapshot.ino !== cur.destSnapshot.ino
    ) {
      throw new Error(
        `Destination "/data/${exp.path}" was modified after preview; aborting import before writing.`,
      );
    }
  }
}

/** Imports validated session bundle artifacts into `/data` with TOCTOU revalidation and atomic memory commit when available. */
export async function importSessionBundleZip(
  workspace: SessionBundleWorkspaceLike,
  zipBytes: Uint8Array,
  options: {
    conflictPolicy?: SessionImportConflictPolicy;
    expectedPreview?: SessionBundlePreview;
    /** Optional synchronous write-authority check re-evaluated immediately before commit (e.g. OPFS write lock). */
    canWrite?: () => boolean;
  } = {},
): Promise<SessionBundleImportResult> {
  if (options.canWrite && !options.canWrite()) {
    throw new Error("Tab is read-only — reload to take the /data write lock before importing a session.");
  }
  const policy: SessionImportConflictPolicy = options.conflictPolicy ?? "skip";
  const { preview, decodedEntries } = await previewSessionBundleImport(workspace, zipBytes);
  if (options.expectedPreview) {
    assertPreviewStillValid(options.expectedPreview, preview);
  }
  const byPath = new Map(decodedEntries.map((e) => [e.path, e]));
  const expectedByPath = options.expectedPreview
    ? new Map(options.expectedPreview.entries.map((e) => [e.path, e]))
    : undefined;

  // Reserve all incoming non-skipped target paths first so `rename` never collides with another entry in the same bundle.
  const reservedLower = new Set<string>(
    preview.entries.filter((e) => e.status !== "blocked").map((e) => e.path.toLowerCase()),
  );

  const staged = new Map<string, Uint8Array>();
  const preconditions = new Map<string, SessionFilePrecondition>();
  const renamed: Array<{ from: string; to: string }> = [];
  const skipped: string[] = [];
  const blocked: string[] = [];

  for (const item of preview.entries) {
    if (item.status === "blocked") {
      blocked.push(item.path);
      continue;
    }
    const entry = byPath.get(item.path);
    if (!entry) continue;
    if (item.status === "overwrite") {
      if (policy === "skip") {
        skipped.push(item.path);
        continue;
      }
      if (policy === "rename") {
        const dest = await allocateNonConflictingPath(workspace, item.path, reservedLower);
        reservedLower.add(dest.toLowerCase());
        staged.set(dest, entry.bytes);
        preconditions.set(dest, { existed: false });
        renamed.push({ from: item.path, to: dest });
        continue;
      }
    }
    const snap = expectedByPath?.get(item.path)?.destSnapshot ?? item.destSnapshot;
    staged.set(item.path, entry.bytes);
    preconditions.set(item.path, {
      existed: snap.existed,
      type: snap.type,
      size: snap.size,
      mtimeMs: snap.mtime,
      version: snap.version,
      ino: snap.ino,
    });
  }

  // Preflight every staged destination against mounted roots and ancestor/target type collisions BEFORE any write.
  for (const dest of staged.keys()) {
    const mountedRoot = workspace.mountedRootFor?.(dest);
    if (mountedRoot) {
      throw new Error(`Refusing to import "/data/${dest}" into mounted host folder "/data/${mountedRoot}".`);
    }
    const segs = dest.split("/");
    for (let i = 1; i < segs.length; i++) {
      const ancestor = segs.slice(0, i).join("/");
      if (staged.has(ancestor)) {
        throw new Error(`ENOTDIR: bundle path "${dest}" conflicts with file "${ancestor}".`);
      }
      const st = await workspace.stat(ancestor).catch(() => undefined);
      if (st && st.type !== "dir") {
        throw new Error(`ENOTDIR: ancestor "/data/${ancestor}" is not a directory.`);
      }
    }
    const existing = await workspace.stat(dest).catch(() => undefined);
    if (existing && existing.type === "dir") {
      throw new Error(`EISDIR: destination "/data/${dest}" is an existing directory.`);
    }
  }

  if (options.canWrite && !options.canWrite()) {
    throw new Error("Tab became read-only — reload to take the /data write lock before importing a session.");
  }

  let written: string[];
  if (workspace.commitStagedMemoryFiles) {
    written = await workspace.commitStagedMemoryFiles(staged, preconditions);
  } else {
    written = [];
    for (const [dest, bytes] of staged) {
      if (options.canWrite && !options.canWrite()) {
        throw new Error("Tab became read-only — reload to take the /data write lock before importing a session.");
      }
      const mountedRoot = workspace.mountedRootFor?.(dest);
      if (mountedRoot) {
        throw new Error(`Refusing to import "/data/${dest}" into mounted host folder "/data/${mountedRoot}".`);
      }
      await workspace.write(dest, bytes);
      written.push(dest);
    }
  }

  return {
    written,
    renamed,
    skipped,
    blocked,
    pinnedContainers: preview.pinnedContainers,
    manifest: preview.manifest,
  };
}

/** Adapts `NeurodeskBridge` into `SessionBundleWorkspaceLike` with LIVE host-mount checks & atomic commit. */
export function createBridgeSessionWorkspace(bridge: NeurodeskBridge): SessionBundleWorkspaceLike {
  const liveMountedRootFor = (path: string): string | undefined => {
    const root = path.replace(/^\/+/, "").split("/")[0] ?? "";
    if (!root) return undefined;
    const mounts = bridge.listLocalMounts?.() ?? [];
    return mounts.some((m) => m.name === root) ? root : undefined;
  };

  const LOCAL_ARTIFACT_LIMIT = 2000;
  const MOUNTED_ARTIFACT_LIMIT = 2000;

  const walkLocal = async (
    dir: string,
    pattern: RegExp,
    out: string[],
    mountedRoots: Set<string>,
    depth: number,
  ): Promise<void> => {
    if (depth > 8 || out.length >= LOCAL_ARTIFACT_LIMIT) return;
    const entries = await bridge.list(dir).catch(() => []);
    for (const entry of entries) {
      if (out.length >= LOCAL_ARTIFACT_LIMIT) return;
      if (entry.symlink) continue;
      if (entry.dir && entry.name.startsWith(".")) continue;
      if (entry.mounted || liveMountedRootFor(entry.path)) {
        if (entry.dir && !entry.name.startsWith(".")) mountedRoots.add(entry.path);
        continue;
      }
      if (entry.dir) {
        await walkLocal(entry.path, pattern, out, mountedRoots, depth + 1);
      } else if (pattern.test(entry.path) && classifySessionArtifact(entry.path)) {
        out.push(entry.path);
      }
    }
  };

  const walkMountedArtifacts = async (
    dir: string,
    pattern: RegExp,
    out: string[],
    depth: number,
  ): Promise<void> => {
    // Match `Workspace.find` depth limit (`depth < 3` => top-level mount dir at depth 1, up to depth 3)
    // and only collect session artifacts so huge raw-imaging mounts never crowd out local workspace files.
    if (depth > 3 || out.length >= MOUNTED_ARTIFACT_LIMIT) return;
    const entries = await bridge.list(dir).catch(() => []);
    for (const entry of entries) {
      if (out.length >= MOUNTED_ARTIFACT_LIMIT) return;
      if (entry.symlink) continue;
      if (entry.dir) {
        if (entry.name.startsWith(".")) continue;
        if (depth < 3) {
          await walkMountedArtifacts(entry.path, pattern, out, depth + 1);
        }
      } else if (pattern.test(entry.path) && classifySessionArtifact(entry.path)) {
        out.push(entry.path);
      }
    }
  };

  return {
    async find(pattern) {
      const localOut: string[] = [];
      const mountedRoots = new Set<string>();
      // Seed mounted roots upfront so local file caps can never hide mounted roots from skip accounting.
      for (const m of bridge.listLocalMounts?.() ?? []) {
        if (m.name && !m.name.startsWith(".")) mountedRoots.add(m.name);
      }
      await walkLocal("", pattern, localOut, mountedRoots, 0);
      const mountedOut: string[] = [];
      for (const root of mountedRoots) {
        if (mountedOut.length >= MOUNTED_ARTIFACT_LIMIT) break;
        await walkMountedArtifacts(root, pattern, mountedOut, 1);
      }
      return [...localOut, ...mountedOut];
    },
    read: (path) => bridge.read(path),
    write: (path, data) => {
      const mountedRoot = liveMountedRootFor(path);
      if (mountedRoot) {
        return Promise.reject(
          new Error(`Refusing to write session file into mounted host folder "/data/${mountedRoot}".`),
        );
      }
      return bridge.write(path, data);
    },
    async stat(path) {
      const st = await bridge.stat(path);
      if (!st) return undefined;
      return {
        type: st.symlink ? "symlink" : st.dir ? "dir" : "file",
        size: st.size,
        mtime: st.mtimeMs,
        mtimeMs: st.mtimeMs,
        version: st.version,
        ino: st.ino,
      };
    },
    mountedRootFor: liveMountedRootFor,
    ...(typeof bridge.readMemoryFileCapped === "function"
      ? {
          readMemoryFileCapped: (path: string, maxBytes: number) =>
            bridge.readMemoryFileCapped!(path, maxBytes),
        }
      : {}),
    ...(typeof bridge.commitStagedMemoryFiles === "function"
      ? {
          commitStagedMemoryFiles: (
            files: ReadonlyMap<string, Uint8Array>,
            preconditions?: ReadonlyMap<string, SessionFilePrecondition>,
          ) => {
            const fileArr = [...files.entries()].map(([path, bytes]) => ({ path, bytes }));
            const preArr = preconditions
              ? [...preconditions.entries()].map(([path, pre]) => ({ path, ...pre }))
              : undefined;
            return bridge.commitStagedMemoryFiles!(fileArr, preArr);
          },
        }
      : {}),
  };
}
