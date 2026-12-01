import type { Fs, FsAttr, FsFile, KernelHandle } from "unkernel/web";

type Directory = FileSystemDirectoryHandle & {
  values(): AsyncIterable<FileSystemFileHandle | Directory>;
};
type Picker = (options: { mode: "readwrite" }) => Promise<Directory>;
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

export function sharedFolder(root: Directory): Fs {
  async function directory(path: string) {
    let dir = root;
    for (const part of path.split("/").filter(Boolean)) {
      dir = await browserIO(() => dir.getDirectoryHandle(part)) as Directory;
    }
    return dir;
  }
  async function parent(path: string) {
    const slash = path.lastIndexOf("/");
    return { dir: await directory(path.slice(0, slash)), name: path.slice(slash + 1) };
  }
  async function lookup(path: string): Promise<Directory | FileSystemFileHandle> {
    if (path === "/") return root;
    const { dir, name } = await parent(path);
    try { return await dir.getFileHandle(name); }
    catch (cause) {
      if (!(cause instanceof DOMException) || cause.name !== "TypeMismatchError") return browserIO(() => Promise.reject(cause));
      return browserIO(() => dir.getDirectoryHandle(name)) as Promise<Directory>;
    }
  }
  async function attributes(handle: Directory | FileSystemFileHandle): Promise<FsAttr> {
    if (handle.kind === "directory") return { type: "dir", mode: 0o755 };
    const file = await browserIO(() => handle.getFile());
    return { type: "file", mode: 0o644, size: file.size, mtimeMs: file.lastModified, version: 0 };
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
    return {
      getattr: () => attributes(handle),
      async read(offset, length) {
        await pending;
        return browserIO(async () => new Uint8Array(await (await handle.getFile()).slice(offset, offset + length).arrayBuffer()));
      },
      write: writable ? (offset, data) => mutate(async () => {
        await edit(handle, async writer => {
          await writer.seek(offset);
          await writer.write(new Uint8Array(data));
        });
        return data.byteLength;
      }) : undefined,
      setattr: attr => attr.size !== undefined && writable
        ? mutate(() => edit(handle, writer => writer.truncate(attr.size!))) : undefined,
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
      const handle = await lookup(path);
      if (handle.kind !== "file") throw error("EISDIR");
      if (flags.truncate) await mutate(() => edit(handle, w => w.truncate(0)));
      return openFile(handle, flags.write);
    },
    create: path => mutate(async () => {
      const { dir, name } = await parent(path);
      try { await dir.getFileHandle(name); throw error("EEXIST"); }
      catch (cause) { if (!(cause instanceof DOMException) || cause.name !== "NotFoundError") throw cause; }
      return openFile(await dir.getFileHandle(name, { create: true }), true);
    }),
    mkdir: path => mutate(async () => {
      try { await lookup(path); throw error("EEXIST"); }
      catch (cause) { if ((cause as { code?: string }).code !== "ENOENT") throw cause; }
      const { dir, name } = await parent(path);
      await dir.getDirectoryHandle(name, { create: true });
    }),
    remove: (path, isDir) => mutate(async () => {
      if (((await lookup(path)).kind === "directory") !== isDir) throw error(isDir ? "ENOTDIR" : "EISDIR");
      const { dir, name } = await parent(path);
      await dir.removeEntry(name);
    }),
    rename: (from, to) => mutate(async () => {
      const handle = await lookup(from) as FileSystemHandle & { move?: (dir: Directory, name: string) => Promise<void> };
      if (!handle.move) throw error("EOPNOTSUPP");
      const { dir, name } = await parent(to);
      await handle.move(dir, name);
    }),
    async setattr(path, attr) {
      if (attr.size === undefined) return;
      const handle = await lookup(path);
      if (handle.kind !== "file") throw error("EISDIR");
      await mutate(() => edit(handle, w => w.truncate(attr.size!)));
    },
  };
}

export function enableFolderSharing(vm: KernelHandle, log: (message: string) => void) {
  const picker = (window as Window & { showDirectoryPicker?: Picker }).showDirectoryPicker;
  if (!picker) return;
  const button = document.querySelector<HTMLButtonElement>("#share")!;
  const path = "/mnt/host";
  button.hidden = false;
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const folder = await picker.call(window, { mode: "readwrite" });
      await vm.mount(path, sharedFolder(folder));
      button.querySelector("span")!.textContent = `${folder.name} at ${path}`;
      return;
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) {
        button.querySelector("span")!.textContent = "Retry folder sharing";
        log(`\nFolder sharing failed: ${cause}\n`);
      }
    }
    button.disabled = false;
  });
}
