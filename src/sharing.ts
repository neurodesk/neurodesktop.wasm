import type { Fs, FsAttr, FsFile, KernelHandle, Mount } from "unkernel/web";

export type SharedDirectory = FileSystemDirectoryHandle & {
  values(): AsyncIterable<FileSystemFileHandle | SharedDirectory>;
  queryPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
  requestPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
};

export type DirectoryPickerFn = (options?: { mode?: "read" | "readwrite" }) => Promise<SharedDirectory>;

export type DesktopShareState =
  | { mounted: false }
  | { mounted: true; name: string; access: "read" | "readwrite"; path: string };

const error = (code: string) => Object.assign(new Error(code), { code });

async function browserIO<T>(action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (cause) {
    if (!(cause instanceof DOMException)) throw cause;
    const codes: Record<string, string> = {
      NotFoundError: "ENOENT", NotAllowedError: "EACCES", NoModificationAllowedError: "EACCES",
      InvalidModificationError: "ENOTEMPTY", QuotaExceededError: "ENOSPC", NotSupportedError: "EOPNOTSUPP",
    };
    throw error(codes[cause.name] ?? "EIO");
  }
}

export function sharedFolder(root: SharedDirectory, options: { readOnly?: boolean } = {}): Fs {
  const readOnly = options.readOnly === true;

  async function directory(path: string) {
    let dir = root;
    for (const part of path.split("/").filter(Boolean)) {
      dir = await browserIO(() => dir.getDirectoryHandle(part)) as SharedDirectory;
    }
    return dir;
  }
  async function parent(path: string) {
    const slash = path.lastIndexOf("/");
    return { dir: await directory(path.slice(0, slash)), name: path.slice(slash + 1) };
  }
  async function lookup(path: string): Promise<SharedDirectory | FileSystemFileHandle> {
    if (path === "/") return root;
    const { dir, name } = await parent(path);
    try { return await dir.getFileHandle(name); }
    catch (cause) {
      if (!(cause instanceof DOMException) || cause.name !== "TypeMismatchError") return browserIO(() => Promise.reject(cause));
      return browserIO(() => dir.getDirectoryHandle(name)) as Promise<SharedDirectory>;
    }
  }
  async function attributes(handle: SharedDirectory | FileSystemFileHandle): Promise<FsAttr> {
    if (handle.kind === "directory") return { type: "dir", mode: readOnly ? 0o555 : 0o755 };
    const file = await browserIO(() => handle.getFile());
    return { type: "file", mode: readOnly ? 0o444 : 0o644, size: file.size, mtimeMs: file.lastModified, version: 0 };
  }
  // A browser writable publishes its changes on close. Serialize commits so
  // two guest file descriptors cannot overwrite each other's partial writes.
  let pending = Promise.resolve();
  function mutate<T>(action: () => Promise<T>) {
    const result = pending.then(() => browserIO(action));
    pending = result.then(() => {}, () => {});
    return result;
  }
  async function edit(handle: FileSystemFileHandle, action: (writer: FileSystemWritableFileStream) => Promise<void>) {
    const writer = await handle.createWritable({ keepExistingData: true });
    try { await action(writer); await writer.close(); }
    catch (cause) { await writer.abort().catch(() => {}); throw cause; }
  }
  function openFile(handle: FileSystemFileHandle, writable: boolean): FsFile {
    const allowWrite = writable && !readOnly;
    return {
      getattr: () => attributes(handle),
      async read(offset, length) {
        await pending;
        return browserIO(async () => new Uint8Array(await (await handle.getFile()).slice(offset, offset + length).arrayBuffer()));
      },
      write: allowWrite ? (offset, data) => mutate(async () => {
        await edit(handle, async writer => {
          await writer.seek(offset);
          await writer.write(new Uint8Array(data));
        });
        return data.byteLength;
      }) : undefined,
      setattr: attr => attr.size !== undefined && allowWrite
        ? mutate(() => edit(handle, writer => writer.truncate(attr.size!)))
        : (attr.size !== undefined && readOnly ? Promise.reject(error("EROFS")) : undefined),
    };
  }
  return {
    getattr: async path => attributes(await lookup(path)),
    async readdir(path) {
      const entries = [];
      for await (const handle of (await directory(path)).values()) {
        entries.push({ name: handle.name, type: handle.kind === "directory" ? "dir" as const : "file" as const });
      }
      return entries;
    },
    async open(path, flags) {
      if (readOnly && (flags.write || flags.truncate || flags.append)) {
        throw error("EROFS");
      }
      const handle = await lookup(path);
      if (handle.kind !== "file") throw error("EISDIR");
      if (flags.truncate) await mutate(() => edit(handle, w => w.truncate(0)));
      return openFile(handle, flags.write);
    },
    create: path => {
      if (readOnly) return Promise.reject(error("EROFS"));
      return mutate(async () => {
        const { dir, name } = await parent(path);
        try { await dir.getFileHandle(name); throw error("EEXIST"); }
        catch (cause) { if (!(cause instanceof DOMException) || cause.name !== "NotFoundError") throw cause; }
        return openFile(await dir.getFileHandle(name, { create: true }), true);
      });
    },
    mkdir: path => {
      if (readOnly) return Promise.reject(error("EROFS"));
      return mutate(async () => {
        try { await lookup(path); throw error("EEXIST"); }
        catch (cause) { if ((cause as { code?: string }).code !== "ENOENT") throw cause; }
        const { dir, name } = await parent(path);
        await dir.getDirectoryHandle(name, { create: true });
      });
    },
    remove: (path, isDir) => {
      if (readOnly) return Promise.reject(error("EROFS"));
      return mutate(async () => {
        if (((await lookup(path)).kind === "directory") !== isDir) throw error(isDir ? "ENOTDIR" : "EISDIR");
        const { dir, name } = await parent(path);
        await dir.removeEntry(name);
      });
    },
    rename: (from, to) => {
      if (readOnly) return Promise.reject(error("EROFS"));
      return mutate(async () => {
        const handle = await lookup(from) as FileSystemHandle & { move?: (dir: SharedDirectory, name: string) => Promise<void> };
        if (!handle.move) throw error("EOPNOTSUPP");
        const { dir, name } = await parent(to);
        await handle.move(dir, name);
      });
    },
    async setattr(path, attr) {
      if (attr.size === undefined) return;
      if (readOnly) throw error("EROFS");
      const handle = await lookup(path);
      if (handle.kind !== "file") throw error("EISDIR");
      await mutate(() => edit(handle, w => w.truncate(attr.size!)));
    },
  };
}

export interface DesktopMountHost {
  mount(path: string, fs: Fs, options?: { readOnly?: boolean; timeout?: number }): Promise<Mount>;
}

/**
 * Manages safe host folder sharing at `/mnt/host` in Full Desktop (`index.html`):
 * mounts read-only by default, upgrades to read-write only on explicit user gesture,
 * and supports clean unmount + re-picking with rollback if read-write remount fails.
 */
export class DesktopFolderShareController {
  private readonly vm: DesktopMountHost;
  private readonly picker: DirectoryPickerFn;
  readonly path: string;
  private active: { folder: SharedDirectory; mount: Mount; access: "read" | "readwrite" } | undefined;
  private busy = false;

  constructor(vm: DesktopMountHost, picker: DirectoryPickerFn, path = "/mnt/host") {
    this.vm = vm;
    this.picker = picker;
    this.path = path;
  }

  get state(): DesktopShareState {
    if (!this.active) return { mounted: false };
    return {
      mounted: true,
      name: this.active.folder.name,
      access: this.active.access,
      path: this.path,
    };
  }

  get isBusy(): boolean {
    return this.busy;
  }

  async mountReadOnly(): Promise<DesktopShareState> {
    if (this.busy) throw new Error("A folder sharing operation is already in progress.");
    if (this.active) throw new Error("Unmount the current shared folder before picking another.");
    this.busy = true;
    try {
      const folder = await this.picker({ mode: "read" });
      const mount = await this.vm.mount(this.path, sharedFolder(folder, { readOnly: true }), { readOnly: true });
      this.active = { folder, mount, access: "read" };
      return this.state;
    } finally {
      this.busy = false;
    }
  }

  async allowWrites(): Promise<DesktopShareState> {
    if (this.busy) throw new Error("A folder sharing operation is already in progress.");
    if (!this.active) throw new Error("No shared folder is currently mounted.");
    if (this.active.access === "readwrite") return this.state;
    this.busy = true;
    const current = this.active;
    try {
      // Request write permission first inside the user click gesture BEFORE detaching the RO mount.
      let permission: PermissionState;
      if (typeof current.folder.requestPermission === "function") {
        permission = await current.folder.requestPermission({ mode: "readwrite" });
      } else if (typeof current.folder.queryPermission === "function") {
        permission = await current.folder.queryPermission({ mode: "readwrite" });
      } else {
        throw new Error("This browser does not support upgrading folder permissions to read-write.");
      }
      if (permission !== "granted") {
        throw new Error(`Write permission was ${permission}; keeping ${this.path} read-only.`);
      }

      try {
        await current.mount.unmount();
      } catch (cause) {
        const msg = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`Could not switch ${this.path} to read-write while busy (${msg}); close apps using ${this.path} and retry.`);
      }

      try {
        const rwMount = await this.vm.mount(this.path, sharedFolder(current.folder, { readOnly: false }));
        this.active = { folder: current.folder, mount: rwMount, access: "readwrite" };
        return this.state;
      } catch (remountError) {
        // Attempt best-effort rollback to read-only so the user's folder isn't silently lost.
        try {
          const roMount = await this.vm.mount(this.path, sharedFolder(current.folder, { readOnly: true }), { readOnly: true });
          this.active = { folder: current.folder, mount: roMount, access: "read" };
        } catch {
          this.active = undefined;
        }
        throw remountError;
      }
    } finally {
      this.busy = false;
    }
  }

  async unmount(): Promise<DesktopShareState> {
    if (this.busy) throw new Error("A folder sharing operation is already in progress.");
    if (!this.active) return { mounted: false };
    this.busy = true;
    const current = this.active;
    try {
      await current.mount.unmount();
      this.active = undefined;
      return this.state;
    } catch (cause) {
      if (!current.mount.mounted) {
        this.active = undefined;
        return this.state;
      }
      throw cause;
    } finally {
      this.busy = false;
    }
  }
}

export function enableFolderSharing(vm: KernelHandle, log: (message: string) => void, signal?: AbortSignal) {
  const picker = (window as Window & { showDirectoryPicker?: DirectoryPickerFn }).showDirectoryPicker;
  if (!picker) return;
  const container = document.querySelector<HTMLElement>("#share-controls");
  const button = document.querySelector<HTMLButtonElement>("#share")!;
  const upgradeBtn = document.querySelector<HTMLButtonElement>("#share-upgrade");
  const unmountBtn = document.querySelector<HTMLButtonElement>("#share-unmount");
  const label = button.querySelector("span")!;
  const controller = new DesktopFolderShareController(vm, (opts) => picker.call(window, opts), "/mnt/host");

  if (container) container.hidden = false;
  button.hidden = false;

  const syncUi = (retryLabel?: string) => {
    const st = controller.state;
    const disabled = controller.isBusy || Boolean(signal?.aborted);
    if (!st.mounted) {
      label.textContent = retryLabel ?? "Share folder";
      button.title = "Share a host folder read-only at /mnt/host";
      button.disabled = disabled;
      if (upgradeBtn) upgradeBtn.hidden = true;
      if (unmountBtn) unmountBtn.hidden = true;
      return;
    }
    const modeTag = st.access === "readwrite" ? "RW" : "RO";
    label.textContent = `${st.name} at ${st.path} (${modeTag})`;
    button.title =
      st.access === "readwrite"
        ? `${st.name} mounted read-write at ${st.path}`
        : `${st.name} mounted read-only at ${st.path}`;
    button.disabled = true;
    if (upgradeBtn) {
      upgradeBtn.hidden = st.access !== "read";
      upgradeBtn.disabled = disabled;
    }
    if (unmountBtn) {
      unmountBtn.hidden = false;
      unmountBtn.disabled = disabled;
    }
  };

  syncUi();

  button.addEventListener("click", () => {
    if (controller.isBusy || controller.state.mounted || signal?.aborted) return;
    void (async () => {
      button.disabled = true;
      try {
        await controller.mountReadOnly();
        syncUi();
      } catch (cause) {
        if (!(cause instanceof DOMException && cause.name === "AbortError")) {
          log(`\nFolder sharing failed: ${cause}\n`);
          syncUi("Retry folder sharing");
          return;
        }
        syncUi();
      }
    })();
  }, { signal });

  upgradeBtn?.addEventListener("click", () => {
    if (controller.isBusy || !controller.state.mounted || signal?.aborted) return;
    void (async () => {
      upgradeBtn.disabled = true;
      if (unmountBtn) unmountBtn.disabled = true;
      try {
        await controller.allowWrites();
      } catch (cause) {
        if (!(cause instanceof DOMException && cause.name === "AbortError")) {
          log(`\nEnable folder writes failed: ${cause}\n`);
        }
      } finally {
        syncUi();
      }
    })();
  }, { signal });

  unmountBtn?.addEventListener("click", () => {
    if (controller.isBusy || !controller.state.mounted || signal?.aborted) return;
    void (async () => {
      unmountBtn.disabled = true;
      if (upgradeBtn) upgradeBtn.disabled = true;
      try {
        await controller.unmount();
      } catch (cause) {
        log(`\nUnmount shared folder failed: ${cause}\n`);
      } finally {
        syncUi();
      }
    })();
  }, { signal });

  signal?.addEventListener("abort", () => syncUi(), { once: true });
}
