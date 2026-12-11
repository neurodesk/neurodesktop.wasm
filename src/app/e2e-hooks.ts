import type { WorkerKernel } from "unkernel/web";
import type { XServer, XWindow } from "../container/xserver.ts";
import type { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import type { Workspace } from "./files.ts";
import type { DisplayView } from "./display-tab.ts";
import type { GuiAppCandidate } from "./gui-open.ts";

export interface ContainersE2EHost {
  workspace: Workspace;
  localMounts: LazyLocalMounts;
  refreshExplorer: () => Promise<void>;
  openDisplayWith: (vm: WorkerKernel, x: XServer) => Promise<DisplayView>;
  setMockGuiApps: (apps: GuiAppCandidate[] | undefined, onLaunch?: (app: GuiAppCandidate, args: string[]) => void) => void;
}

export interface FakeHostFolderApi {
  files: Record<string, string>;
  readHostFile(relPath: string): string | undefined;
}

function makeFakeFsaHandle(name: string, initialFiles: Record<string, string>) {
  const tree = new Map<string, Uint8Array>();
  const mtimes = new Map<string, number>();
  let clock = 1_700_000_000_000;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  for (const [k, v] of Object.entries(initialFiles)) {
    const clean = k.replace(/^\/+|\/+$/g, "");
    tree.set(clean, enc.encode(v));
    mtimes.set(clean, ++clock);
  }

  const makeDir = (prefix: string): FileSystemDirectoryHandle => {
    const dirHandle = {
      kind: "directory" as const,
      name: prefix ? prefix.split("/").pop()! : name,
      async queryPermission() {
        return "granted" as PermissionState;
      },
      async requestPermission() {
        return "granted" as PermissionState;
      },
      async isSameEntry(other: unknown) {
        return other === dirHandle;
      },
      async *values(): AsyncIterableIterator<FileSystemHandle> {
        const seenDirs = new Set<string>();
        const lead = prefix ? `${prefix}/` : "";
        for (const [fullPath, bytes] of tree) {
          if (!fullPath.startsWith(lead)) continue;
          const rest = fullPath.slice(lead.length);
          const slash = rest.indexOf("/");
          if (slash >= 0) {
            const sub = rest.slice(0, slash);
            if (!seenDirs.has(sub)) {
              seenDirs.add(sub);
              yield makeDir(lead + sub);
            }
          } else {
            yield makeFile(fullPath, bytes);
          }
        }
      },
      async *entries(): AsyncIterableIterator<[string, FileSystemHandle]> {
        for await (const h of dirHandle.values()) {
          yield [h.name, h];
        }
      },
      async getDirectoryHandle(sub: string, opts?: { create?: boolean }) {
        const nextPrefix = prefix ? `${prefix}/${sub}` : sub;
        const hasChild = [...tree.keys()].some((k) => k.startsWith(`${nextPrefix}/`));
        if (!hasChild && !opts?.create) {
          throw new DOMException("Not found", "NotFoundError");
        }
        return makeDir(nextPrefix);
      },
      async getFileHandle(fname: string, opts?: { create?: boolean }) {
        const fullPath = prefix ? `${prefix}/${fname}` : fname;
        if (!tree.has(fullPath)) {
          if (!opts?.create) throw new DOMException("Not found", "NotFoundError");
          tree.set(fullPath, new Uint8Array(0));
        }
        return makeFile(fullPath, tree.get(fullPath)!);
      },
    };
    return dirHandle as unknown as FileSystemDirectoryHandle;
  };

  const makeFile = (fullPath: string, initialBytes: Uint8Array): FileSystemFileHandle => {
    const leaf = fullPath.split("/").pop()!;
    return {
      kind: "file" as const,
      name: leaf,
      async getFile() {
        const cur = tree.get(fullPath) ?? initialBytes;
        const mtime = mtimes.get(fullPath) ?? clock;
        return new File([cur.slice()], leaf, { lastModified: mtime });
      },
      async createWritable() {
        const chunks: Uint8Array[] = [];
        return {
          async write(data: BufferSource | Blob | string) {
            if (typeof data === "string") chunks.push(enc.encode(data));
            else if (data instanceof Blob) chunks.push(new Uint8Array(await data.arrayBuffer()));
            else if (ArrayBuffer.isView(data)) {
              chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
            } else {
              chunks.push(new Uint8Array(data).slice());
            }
          },
          async close() {
            const total = chunks.reduce((s, c) => s + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              merged.set(c, off);
              off += c.byteLength;
            }
            tree.set(fullPath, merged);
            mtimes.set(fullPath, ++clock);
          },
          async abort() {},
        };
      },
    } as unknown as FileSystemFileHandle;
  };

  return {
    handle: makeDir(""),
    readHostFile: (relPath: string): string | undefined => {
      const clean = relPath.replace(/^\/+|\/+$/g, "");
      const b = tree.get(clean);
      return b ? dec.decode(b) : undefined;
    },
    listHostFiles: () => [...tree.keys()].sort(),
  };
}

/**
 * Installs loopback-only hermetic E2E hooks on `window.__neurodeskContainersE2E`
 * when `containers.html` is loaded on `localhost`/`127.0.0.1` with `?e2e=1`.
 */
export function installContainersE2EHooks(host: ContainersE2EHost): void {
  const hostFolders = new Map<string, ReturnType<typeof makeFakeFsaHandle>>();
  const guiLaunches: Array<{ label: string; exec: string; args: string[]; build?: string; tool?: string }> = [];

  let mockDisplayState: {
    running: boolean;
    state: "idle" | "starting" | "running" | "stopped";
    stopCount: number;
    restartCount: number;
    pastedTexts: string[];
    displaySizes: Array<{ width: number; height: number }>;
    windows: XWindow[];
    imageMiB: number;
  } | undefined;

  const api = {
    localMountsLoaded: () => host.localMounts.loaded,
    async mountFakeLocalFolder(name: string, files: Record<string, string>) {
      const fake = makeFakeFsaHandle(name, files);
      const mgr = await host.localMounts.ensureLoaded();
      const mounted = await mgr.mountHandle(fake.handle, "read", { persist: false });
      hostFolders.set(mounted.name, fake);
      await host.refreshExplorer();
      return mounted;
    },
    async removeWorkspacePath(path: string, refresh = true) {
      await host.workspace.remove(path);
      if (refresh) await host.refreshExplorer();
    },
    symlinkMemoryPath(linkPath: string, target: string) {
      const clean = linkPath.replace(/^\/+/, "");
      host.workspace.memory.symlink(`/${clean}`, target);
    },
    readFakeHostFile(mountName: string, relPath: string): string | undefined {
      return hostFolders.get(mountName)?.readHostFile(relPath);
    },
    listFakeHostFiles(mountName: string): string[] {
      return hostFolders.get(mountName)?.listHostFiles() ?? [];
    },
    async writeWorkspaceFile(path: string, text: string) {
      await host.workspace.write(path, new TextEncoder().encode(text));
      await host.refreshExplorer();
    },
    async writeWorkspaceBytes(path: string, bytes: number[]) {
      await host.workspace.write(path, new Uint8Array(bytes));
      await host.refreshExplorer();
    },
    async readWorkspaceText(path: string): Promise<string> {
      return new TextDecoder().decode(await host.workspace.read(path));
    },
    async listWorkspace(path = "") {
      return await host.workspace.list(path);
    },
    async openMockDisplayTab() {
      const state = {
        running: true,
        state: "running" as "idle" | "starting" | "running" | "stopped",
        stopCount: 0,
        restartCount: 0,
        pastedTexts: [] as string[],
        displaySizes: [] as Array<{ width: number; height: number }>,
        windows: [{ id: "0x100001", title: "FSLeyes" }] as XWindow[],
        imageMiB: 42,
      };
      mockDisplayState = state;

      let currentMode = { width: 800, height: 600 };
      const fakeVm = {
        display: {
          get mode() {
            return currentMode;
          },
        },
        frameSeq: 1,
        frame: (buf: Uint8ClampedArray) => {
          buf.fill(40);
          return true;
        },
        requestFrame: () => {},
        updateDisplaySize: (sz: { width: number; height: number }) => {
          state.displaySizes.push({ ...sz });
          currentMode = { ...sz };
        },
        evdev: {
          moveTo: () => {},
          tabletButton: () => {},
          tabletWheel: () => {},
          key: () => {},
        },
      } as unknown as WorkerKernel;

      const fakeX = {
        get running() {
          return state.running;
        },
        get state() {
          return state.state;
        },
        imageMiB: () => (state.running ? state.imageMiB : 0),
        resized: async () => {},
        windows: async () => (state.running ? state.windows : []),
        stop: async () => {
          state.stopCount++;
          state.running = false;
          state.state = "idle";
        },
        restart: async () => {
          state.restartCount++;
          state.running = true;
          state.state = "running";
        },
        pasteText: async (text: string) => {
          state.pastedTexts.push(text);
        },
      } as unknown as XServer;

      await host.openDisplayWith(fakeVm, fakeX);
      return true;
    },
    getMockDisplayState() {
      return mockDisplayState
        ? {
            ...mockDisplayState,
            pastedTexts: [...mockDisplayState.pastedTexts],
            displaySizes: [...mockDisplayState.displaySizes],
          }
        : undefined;
    },
    seedMockGuiApps(apps: GuiAppCandidate[]) {
      guiLaunches.length = 0;
      host.setMockGuiApps(apps, (app, args) => {
        guiLaunches.push({
          label: app.label,
          exec: app.exec,
          args: [...args],
          ...(app.build ? { build: app.build } : {}),
          ...(app.tool ? { tool: app.tool } : {}),
        });
      });
    },
    getGuiLaunches() {
      return [...guiLaunches];
    },
  };

  (window as unknown as { __neurodeskContainersE2E?: typeof api }).__neurodeskContainersE2E = api;
}
