import type { Fs } from "unkernel";
import type { MountableFs, Workspace } from "../app/files.ts";
import { FolderFs } from "../container/folder.ts";
import { FileListFs } from "./file-list-fs.ts";

export type MountAccess = "read" | "readwrite";
export type MountKind = "fsa" | "file-list";

export interface LocalMountInfo {
  /** Top-level mount name under `/data/<name>`. */
  name: string;
  /** Original host folder display name. */
  label: string;
  kind: MountKind;
  access: MountAccess;
  /** True when `allowWrites(name)` can request readwrite permission via FSAA. */
  canUpgrade: boolean;
  /** True when `.git/annex` was detected (DataLad/git-annex symlinks are invisible to FSAA). */
  hasGitAnnex?: boolean;
  /** Number of entries skipped during FileList indexing (e.g. invalid paths). */
  skippedEntries?: number;
  /** Unique mount generation ID to invalidate stale scans/object URLs. */
  mountId: number;
}

export interface LocalMountEvent {
  type: "attach" | "detach" | "update" | "unavailable";
  name: string;
  mount?: LocalMountInfo;
  reason?: string;
}

export type PickedFolder =
  | { kind: "fsa"; name: string; handle: FileSystemDirectoryHandle }
  | { kind: "file-list"; name: string; files: readonly File[] };

export interface FolderPicker {
  readonly capability: "fsa" | "file-list" | "none";
  pick(access: MountAccess): Promise<PickedFolder | undefined>;
}

export interface MountableRuntime {
  mountFolder(name: string, fs: Fs, options?: { readOnly?: boolean }): Promise<{ unmount(): Promise<void> }>;
  unmountFolder(name: string): Promise<void>;
}

export interface LocalMountsHost {
  workspace: Workspace;
  isReservedName?: (name: string) => boolean;
}

interface InternalMountRecord {
  info: LocalMountInfo;
  fs: MountableFs;
  folderFs?: FolderFs;
  createdPlaceholder: boolean;
  attachedRuntime?: MountableRuntime;
}

const DEFAULT_RESERVED_NAMES = new Set([".", "..", ".neurodesk-niivue", "derivatives", "imported"]);

export function isDefaultReservedMountName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    !name ||
    DEFAULT_RESERVED_NAMES.has(lower) ||
    lower.startsWith(".neurodesk-stage-") ||
    lower.startsWith(".neurodesk-")
  );
}

/**
 * Produces a safe, sanitized base name BEFORE collision suffixing.
 * Critically replaces reserved prefixes (such as `.neurodesk-stage-*`) with `"folder"`
 * so suffixing can never loop infinitely on a reserved prefix.
 */
export function sanitizeMountBaseName(
  rawName: string,
  isReserved?: (name: string) => boolean,
): string {
  const trimmed = (rawName || "").trim();
  let safe = trimmed.replace(/[^\w.+-]/g, "_").replace(/^\.+/, (dots) => (dots.length === trimmed.length ? "" : dots));
  if (!safe || safe === "." || safe === ".." || isDefaultReservedMountName(safe) || isReserved?.(safe)) {
    safe = "folder";
  }
  return safe;
}

/**
 * Computes a writable output path for save-beside-input operations (QC ratings,
 * EEG events/channels, NiiVue ROI/cluster/bookmarks). When `wantedPath` falls inside
 * a read-only mounted folder `<mount>/<rel>`, redirects to `derivatives/<mount>/<rel>`
 * inside `/data` (in-memory/OPFS workspace) so read-only host data is never mutated.
 */
export function outputPathFor(workspace: Workspace, wantedPath: string): { path: string; redirected: boolean; mountName?: string } {
  const clean = wantedPath.replace(/^\/+|\/+$/g, "");
  if (!clean) return { path: clean, redirected: false };
  const segs = clean.split("/");
  const top = segs[0];
  if (!workspace.folders.has(top) || !workspace.isReadOnly(clean)) {
    return { path: clean, redirected: false };
  }
  const rest = segs.slice(1).join("/");
  // Defensive guard: never redirect into another mounted host folder even if a caller
  // bypassed LocalMounts and registered a mount at "derivatives".
  let prefix = "derivatives";
  if (workspace.folders.has(prefix)) {
    prefix = "neurodesk_derivatives";
    let suffix = 1;
    while (workspace.folders.has(prefix)) {
      prefix = `neurodesk_derivatives_${suffix++}`;
    }
  }
  const redirectedPath = rest ? `${prefix}/${top}/${rest}` : `${prefix}/${top}`;
  return { path: redirectedPath, redirected: true, mountName: top };
}

type PermissionCapableHandle = FileSystemDirectoryHandle & {
  queryPermission?: (desc?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
  requestPermission?: (desc?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
};

async function detectGitAnnex(fs: MountableFs): Promise<boolean> {
  try {
    const st = await fs.getattr("/.git/annex");
    return st.type === "dir";
  } catch {
    return false;
  }
}

/**
 * Browser folder picker supporting native File System Access API (`showDirectoryPicker`)
 * with automatic `<input type="file" webkitdirectory>` fallback for Firefox/Safari.
 */
export function createBrowserFolderPicker(): FolderPicker {
  const getShowPicker = () =>
    (globalThis as unknown as {
      showDirectoryPicker?: (options?: { mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker;

  const hasDomInput = typeof document !== "undefined" && typeof document.createElement === "function";

  return {
    get capability(): "fsa" | "file-list" | "none" {
      if (typeof getShowPicker() === "function") return "fsa";
      if (hasDomInput) return "file-list";
      return "none";
    },
    async pick(access: MountAccess): Promise<PickedFolder | undefined> {
      const showPicker = getShowPicker();
      if (typeof showPicker === "function") {
        try {
          const handle = await showPicker.call(globalThis, { mode: access });
          return { kind: "fsa", name: handle.name || "folder", handle };
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return undefined;
          throw error;
        }
      }
      if (!hasDomInput) return undefined;
      return await new Promise<PickedFolder | undefined>((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = true;
        input.setAttribute("webkitdirectory", "");
        input.setAttribute("directory", "");
        input.style.display = "none";
        let settled = false;
        const finish = (result: PickedFolder | undefined) => {
          if (settled) return;
          settled = true;
          input.remove();
          resolve(result);
        };
        input.addEventListener("change", () => {
          const files = input.files ? Array.from(input.files) : [];
          if (!files.length) {
            finish(undefined);
            return;
          }
          const firstRel = ((files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || "").split("/")[0];
          finish({ kind: "file-list", name: firstRel || "local_folder", files });
        });
        input.addEventListener("cancel", () => finish(undefined));
        document.body.append(input);
        input.click();
      });
    },
  };
}

/**
 * Shared local folder mount lifecycle manager for JupyterLite, Containers, and VS Code.
 * Enforces read-only by default, synchronous collision-free alias reservation, OPFS exclusion
 * ordering, explicit write-permission upgrades, and clean unmount + guest VM replay.
 */
export class LocalMounts {
  private readonly host: LocalMountsHost;
  private readonly picker: FolderPicker;
  private readonly records = new Map<string, InternalMountRecord>();
  private readonly reservedNames = new Set<string>();
  private readonly listeners = new Set<(event: LocalMountEvent, all: LocalMountInfo[]) => void>();
  private readonly aliasQueues = new Map<string, Promise<unknown>>();
  private runtime: MountableRuntime | undefined;
  private nextMountId = 1;

  constructor(host: LocalMountsHost, picker?: FolderPicker) {
    this.host = host;
    this.picker = picker ?? createBrowserFolderPicker();
  }

  get capability(): "fsa" | "file-list" | "none" {
    return this.picker.capability;
  }

  list(): LocalMountInfo[] {
    return Array.from(this.records.values(), (r) => ({ ...r.info }));
  }

  get(name: string): LocalMountInfo | undefined {
    const rec = this.records.get(name);
    return rec ? { ...rec.info } : undefined;
  }

  getHandle(name: string): FileSystemDirectoryHandle | undefined {
    return this.records.get(name)?.folderFs?.rootHandle;
  }

  onChange(listener: (event: LocalMountEvent, all: LocalMountInfo[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: LocalMountEvent): void {
    const snapshot = this.list();
    for (const listener of this.listeners) {
      try {
        listener(event, snapshot);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private serializeAlias<T>(alias: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.aliasQueues.get(alias) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    // Attach a rejection handler on the internal queue tail so a failed alias op
    // never triggers an unhandledrejection even when the caller handles `run`.
    const tail = run.then(
      () => {},
      () => {},
    ).finally(() => {
      if (this.aliasQueues.get(alias) === tail) this.aliasQueues.delete(alias);
    });
    this.aliasQueues.set(alias, tail);
    return run;
  }

  /** Synchronously allocates and reserves a unique top-level `/data/<name>` alias. */
  private reserveUniqueAlias(rawName: string): string {
    const base = sanitizeMountBaseName(rawName, this.host.isReservedName);
    const takenLower = new Set<string>();
    for (const k of this.host.workspace.folders.keys()) takenLower.add(k.toLowerCase());
    for (const k of this.reservedNames) takenLower.add(k.toLowerCase());
    for (const k of this.records.keys()) takenLower.add(k.toLowerCase());
    // Also check existing top-level memory entries (including case-equivalent names).
    try {
      for (const entry of this.host.workspace.memory.readdir("/")) {
        if (entry.name !== "." && entry.name !== "..") {
          takenLower.add(entry.name.toLowerCase());
        }
      }
    } catch {}

    let candidate = base;
    for (let suffix = 1; ; suffix++) {
      const low = candidate.toLowerCase();
      if (
        !takenLower.has(low) &&
        !this.host.workspace.folders.has(candidate) &&
        !this.host.workspace.memory.exists(`/${candidate}`) &&
        !isDefaultReservedMountName(candidate) &&
        !this.host.isReservedName?.(candidate)
      ) {
        this.reservedNames.add(candidate);
        return candidate;
      }
      candidate = `${base}_${suffix}`;
    }
  }

  async mount(access: MountAccess = "read"): Promise<LocalMountInfo | undefined> {
    if (this.picker.capability === "none") {
      throw new Error("This browser does not support local folder selection.");
    }
    const picked = await this.picker.pick(access);
    if (!picked) return undefined;
    if (picked.kind === "fsa") {
      return await this.mountHandle(picked.handle, access);
    }
    return await this.mountFileList(picked.files, picked.name);
  }

  async mountHandle(handle: FileSystemDirectoryHandle, access: MountAccess = "read"): Promise<LocalMountInfo> {
    const label = handle.name || "folder";
    const folderFs = new FolderFs(handle, { readOnly: access === "read" });
    // Probe .git/annex BEFORE reserving the alias so alias reservation, memory check,
    // placeholder creation, and workspace registration happen in one synchronous turn
    // with zero async gap where a workspace folder could appear and be shadowed.
    const hasGitAnnex = await detectGitAnnex(folderFs);
    const alias = this.reserveUniqueAlias(label);
    return await this.attachPicked(alias, {
      label,
      kind: "fsa",
      access,
      canUpgrade: access === "read",
      hasGitAnnex,
      fs: folderFs,
      folderFs,
    });
  }

  async mountFileList(files: readonly File[], fallbackName = "local_folder"): Promise<LocalMountInfo> {
    const fs = new FileListFs(files, fallbackName);
    const label = fs.rootName || fallbackName;
    const hasGitAnnex = await detectGitAnnex(fs);
    const alias = this.reserveUniqueAlias(label);
    return await this.attachPicked(alias, {
      label,
      kind: "file-list",
      access: "read",
      canUpgrade: false,
      hasGitAnnex,
      skippedEntries: fs.skippedCount,
      fs,
    });
  }

  private async attachPicked(
    alias: string,
    spec: {
      label: string;
      kind: MountKind;
      access: MountAccess;
      canUpgrade: boolean;
      hasGitAnnex: boolean;
      skippedEntries?: number;
      fs: MountableFs;
      folderFs?: FolderFs;
    },
  ): Promise<LocalMountInfo> {
    const { workspace } = this.host;
    let createdPlaceholder = false;
    let attachedRuntime: MountableRuntime | undefined;
    // Register exclusion, placeholder, and mount record synchronously BEFORE any await
    // so no concurrent workspace write can appear at `/<alias>` and get shadowed.
    if (workspace.memory.exists(`/${alias}`)) {
      this.reservedNames.delete(alias);
      throw new Error(`Workspace path "/data/${alias}" already exists; cannot mount over it.`);
    }
    workspace.folders.set(alias, spec.fs);
    let info: LocalMountInfo;
    let record: InternalMountRecord;
    try {
      workspace.memory.mkdirp(`/${alias}`);
      createdPlaceholder = true;
      info = {
        name: alias,
        label: spec.label,
        kind: spec.kind,
        access: spec.access,
        canUpgrade: spec.canUpgrade,
        hasGitAnnex: spec.hasGitAnnex || undefined,
        skippedEntries: spec.skippedEntries || undefined,
        mountId: this.nextMountId++,
      };
      record = {
        info,
        fs: spec.fs,
        folderFs: spec.folderFs,
        createdPlaceholder,
        attachedRuntime,
      };
      this.records.set(alias, record);
      this.reservedNames.delete(alias);
    } catch (error) {
      if (createdPlaceholder) {
        try {
          workspace.memory.rm(`/${alias}`, { recursive: true, force: true });
        } catch {}
      }
      workspace.folders.delete(alias);
      this.reservedNames.delete(alias);
      throw error;
    }

    return await this.serializeAlias(alias, async () => {
      try {
        if (this.runtime && record.attachedRuntime !== this.runtime) {
          const rt = this.runtime;
          await rt.mountFolder(alias, spec.fs, { readOnly: spec.access === "read" });
          attachedRuntime = rt;
          record.attachedRuntime = rt;
        }
        this.emit({ type: "attach", name: alias, mount: { ...info } });
        return { ...info };
      } catch (error) {
        this.records.delete(alias);
        if (attachedRuntime) {
          await attachedRuntime.unmountFolder(alias).catch(() => {});
        }
        if (createdPlaceholder) {
          try {
            workspace.memory.rm(`/${alias}`, { recursive: true, force: true });
          } catch {}
        }
        workspace.folders.delete(alias);
        throw error;
      }
    });
  }

  /**
   * Explicitly upgrades a read-only FSAA mount to `readwrite` from a user gesture.
   * Requests browser `readwrite` permission, unlocks `FolderFs`, and remounts in the guest VM if attached.
   */
  async allowWrites(name: string): Promise<LocalMountInfo> {
    return await this.serializeAlias(name, async () => {
      const rec = this.records.get(name);
      if (!rec) throw new Error(`Local folder "${name}" is not mounted.`);
      if (rec.info.kind !== "fsa" || !rec.folderFs) {
        throw new Error(`Local folder "${name}" is a read-only browser snapshot and cannot be upgraded to read-write.`);
      }
      if (rec.info.access === "readwrite") return { ...rec.info };
      const handle = rec.folderFs.rootHandle as PermissionCapableHandle;
      if (typeof handle.queryPermission === "function") {
        const cur = await handle.queryPermission({ mode: "readwrite" }).catch(() => "prompt" as PermissionState);
        if (cur !== "granted") {
          if (typeof handle.requestPermission !== "function") {
            throw new Error(`Browser does not support upgrading write permission for "${name}".`);
          }
          const granted = await handle.requestPermission({ mode: "readwrite" });
          if (granted !== "granted") {
            throw new Error(`Write permission was not granted for "${name}".`);
          }
        }
      }
      if (rec.attachedRuntime) {
        await rec.attachedRuntime.unmountFolder(name);
        rec.folderFs.setReadOnly(false);
        try {
          await rec.attachedRuntime.mountFolder(name, rec.fs, { readOnly: false });
        } catch (err) {
          rec.folderFs.setReadOnly(true);
          await rec.attachedRuntime.mountFolder(name, rec.fs, { readOnly: true }).catch(() => {});
          throw err;
        }
      } else {
        rec.folderFs.setReadOnly(false);
      }
      rec.info = { ...rec.info, access: "readwrite", canUpgrade: false };
      this.emit({ type: "update", name, mount: { ...rec.info } });
      return { ...rec.info };
    });
  }

  /**
   * Requests browser `readwrite` permission on the underlying FSAA directory handle for an
   * explicit one-shot export WITHOUT unlocking `FolderFs` or remounting the guest VM read-write.
   * Verifies `expectedMountId` when supplied so replacing a mount while a confirmation dialog is
   * open can never write to a different host folder.
   */
  async requestExportHandle(name: string, expectedMountId?: number): Promise<FileSystemDirectoryHandle> {
    return await this.serializeAlias(name, async () => {
      const rec = this.records.get(name);
      if (!rec) throw new Error(`Local folder "${name}" is not mounted.`);
      if (expectedMountId !== undefined && rec.info.mountId !== expectedMountId) {
        throw new Error(`Local folder "${name}" was replaced after planning; please retry the export.`);
      }
      if (rec.info.kind !== "fsa" || !rec.folderFs) {
        throw new Error(`Local folder "${name}" is a read-only browser snapshot and cannot receive exported files.`);
      }
      const handle = rec.folderFs.rootHandle as PermissionCapableHandle;
      if (typeof handle.queryPermission === "function") {
        const cur = await handle.queryPermission({ mode: "readwrite" }).catch(() => "prompt" as PermissionState);
        if (cur !== "granted") {
          if (typeof handle.requestPermission !== "function") {
            throw new Error(`Browser does not support requesting write permission for "${name}".`);
          }
          const granted = await handle.requestPermission({ mode: "readwrite" });
          if (granted !== "granted") {
            throw new Error(`Write permission was not granted for "${name}".`);
          }
        }
      }
      return rec.folderFs.rootHandle;
    });
  }

  /**
   * Verifies read permission on an FSAA mount; emits `unavailable` if permission was revoked.
   */
  async checkAccess(name: string): Promise<boolean> {
    const rec = this.records.get(name);
    if (!rec) return false;
    if (rec.folderFs) {
      const handle = rec.folderFs.rootHandle as PermissionCapableHandle;
      if (typeof handle.queryPermission === "function") {
        const state = await handle.queryPermission({ mode: rec.info.access }).catch(() => "denied" as PermissionState);
        if (state !== "granted") {
          this.emit({
            type: "unavailable",
            name,
            mount: { ...rec.info },
            reason: `Permission for "${name}" is ${state}; re-authorize or remount the folder.`,
          });
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Cleanly unmounts a local folder. Unmounts from the guest VM first; if the guest
   * reports `EBUSY`, ownership is retained and an actionable error is thrown.
   */
  async unmount(name: string): Promise<void> {
    await this.serializeAlias(name, async () => {
      const rec = this.records.get(name);
      if (!rec) return;
      if (rec.attachedRuntime) {
        await rec.attachedRuntime.unmountFolder(name);
        rec.attachedRuntime = undefined;
      }
      // Remove owned empty placeholder BEFORE deleting the OPFS exclusion from `workspace.folders`.
      if (rec.createdPlaceholder) {
        try {
          this.host.workspace.memory.rm(`/${name}`, { recursive: true, force: true });
        } catch {}
      }
      this.host.workspace.folders.delete(name);
      this.records.delete(name);
      this.emit({ type: "detach", name, mount: { ...rec.info } });
    });
  }

  /**
   * Attaches (or detaches when `undefined`) a ContainerRuntime, replaying all currently
   * mounted local folders into the guest VM at `/data/<name>`. Per-mount failures are isolated
   * (emitting `unavailable`) so one stale/revoked host folder never aborts VM startup.
   */
  async attachRuntime(rt: MountableRuntime | undefined): Promise<void> {
    this.runtime = rt;
    if (!rt) {
      for (const rec of this.records.values()) {
        rec.attachedRuntime = undefined;
      }
      return;
    }
    for (const alias of Array.from(this.records.keys())) {
      await this.serializeAlias(alias, async () => {
        const latest = this.records.get(alias);
        if (!latest || this.runtime !== rt) return;
        if (latest.attachedRuntime === rt) return;
        try {
          await rt.mountFolder(alias, latest.fs, { readOnly: latest.info.access === "read" });
          latest.attachedRuntime = rt;
        } catch (err) {
          this.emit({
            type: "unavailable",
            name: alias,
            mount: { ...latest.info },
            reason: `Could not attach "/data/${alias}" to container VM (${err instanceof Error ? err.message : String(err)}).`,
          });
        }
      });
    }
  }
}
