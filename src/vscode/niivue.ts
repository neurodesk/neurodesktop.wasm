import { createInstance, type IEditorGroup } from "@codingame/monaco-vscode-api";
import type { IDisposable } from "@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle";
import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  registerEditor, registerEditorPane, RegisteredEditorPriority, SimpleEditorInput, SimpleEditorPane, type EditorInput,
} from "@codingame/monaco-vscode-workbench-service-override";
import * as vscode from "vscode";
import type { Workspace } from "../app/files.ts";
import { isMeshFile } from "../niivue/formats.ts";
import type { NiivueHostIO } from "../niivue/host-io.ts";
import type { CrosshairSyncBus, CrosshairSyncMessage } from "../niivue/sync.ts";
import type { NiivueOpenSpec } from "../niivue/view-types.ts";
import { memoryOutputPathFor, outputPathFor } from "../storage/mount-paths.ts";
import type { OpfsPersistence } from "../storage/opfs.ts";
import type { WorkspaceProvider } from "./files.ts";

export const NIIVUE_EDITOR_ID = "neurodesk.niivue";

/** Every neuroimaging file type NiiVue opens in VS Code: volumes, meshes, and `.niivue.json` scene bookmarks. */
export const NIIVUE_EDITOR_PATTERNS: readonly string[] = [
  "nii", "nii.gz", "mgz", "mgh", "nrrd", "nhdr", "mha", "mhd", "head", "mif", "mif.gz",
  "gii", "obj", "stl", "vtk", "mz3", "ply", "pial", "white", "inflated", "sphere", "smoothwm", "trk", "tck", "trx",
  "niivue.json",
].map((extension) => `*.${extension}`);

export interface VsCodeNiivueDeps {
  workspace: Workspace;
  files: WorkspaceProvider;
  opfs?: OpfsPersistence;
}

interface NiivueFrameWindow {
  ndViewer?: {
    open: (spec: NiivueOpenSpec, customIo?: NiivueHostIO) => void;
    dispose: () => void;
    resize: () => void;
    subscribeState: (listener: (st: { ready: boolean }) => void) => () => void;
    loadSceneBookmark: (bookmarkPath: string) => Promise<unknown>;
  };
}

let activeDeps: VsCodeNiivueDeps | undefined;
const crosshairListeners = new Set<(msg: CrosshairSyncMessage) => void>();

const vsCodeCrosshairBus: CrosshairSyncBus = {
  subscribeCrosshair(listener) {
    crosshairListeners.add(listener);
    return () => crosshairListeners.delete(listener);
  },
  broadcastCrosshair(msg) {
    if (!msg || typeof msg.sourceId !== "string" || !Array.isArray(msg.mm) || msg.mm.length < 3) return;
    const payload: CrosshairSyncMessage = {
      sourceId: msg.sourceId,
      seq: Number(msg.seq) || 0,
      mm: [Number(msg.mm[0]), Number(msg.mm[1]), Number(msg.mm[2])],
    };
    if (payload.mm.some((v) => !Number.isFinite(v))) return;
    for (const listener of [...crosshairListeners]) {
      try {
        listener(payload);
      } catch {}
    }
  },
};

function stripDataPrefix(rawPath: string): string | undefined {
  const clean = rawPath.replace(/^\/+/, "");
  if (clean === "data") return "";
  if (clean.startsWith("data/")) return clean.slice("data/".length);
  return undefined;
}

function createWorkspaceHostIo(deps: VsCodeNiivueDeps): NiivueHostIO {
  const { workspace, files, opfs } = deps;
  // Paths entering NiivueHostIO are already workspace-relative (URI `/data/` prefix is stripped
  // once at `stripDataPrefix`), so only trim leading slashes and preserve legitimate `data/` folders.
  const normalize = (p: string) => p.replace(/^\/+/, "");

  return {
    readFile: (path) => workspace.read(normalize(path)),
    statFile: async (path) => {
      const st = await workspace.stat(normalize(path));
      return { size: st?.size ?? 0 };
    },
    outputPathFor: (wanted) => outputPathFor(workspace, normalize(wanted)),
    memoryOutputPathFor: (wanted) => memoryOutputPathFor(workspace, normalize(wanted)),
    commitMemoryFile: async (path, bytes) => {
      if (opfs?.isReadOnly()) {
        throw new Error("This tab is read-only — reload to acquire the /data OPFS write lock before saving.");
      }
      const mapped = memoryOutputPathFor(workspace, normalize(path));
      if (mapped.redirected) {
        throw new Error(`Refusing to write into mounted host folder "${mapped.mountName ?? path.split("/")[0]}".`);
      }
      workspace.commitStagedMemoryFiles(
        new Map([[mapped.path, bytes]]),
        new Map([[mapped.path, { existed: false }]]),
      );
      files.touched();
    },
    writeFile: async (path, bytes) => {
      if (opfs?.isReadOnly()) {
        throw new Error("This tab is read-only — reload to acquire the /data OPFS write lock before saving.");
      }
      const clean = outputPathFor(workspace, normalize(path)).path;
      const parts = clean.split("/").slice(0, -1);
      let cur = "";
      for (const part of parts) {
        cur = cur ? `${cur}/${part}` : part;
        if (!(await workspace.exists(cur))) {
          await workspace.mkdir(cur);
        }
      }
      await workspace.write(clean, bytes);
      files.touched();
    },
    uniquePath: (dir, name) => {
      const cleanDir = normalize(dir);
      const wanted = cleanDir ? `${cleanDir}/${name}` : name;
      const mapped = outputPathFor(workspace, wanted);
      if (mapped.redirected) {
        const slash = mapped.path.lastIndexOf("/");
        const nextDir = slash > 0 ? mapped.path.slice(0, slash) : "";
        const nextName = slash >= 0 ? mapped.path.slice(slash + 1) : mapped.path;
        return workspace.unique(nextDir, nextName);
      }
      return workspace.unique(cleanDir, name);
    },
    listFiles: async (dir) => {
      const cleanDir = normalize(dir);
      const entries = await workspace.list(cleanDir);
      return entries.map((e) => ({
        name: e.name,
        path: cleanDir ? `${cleanDir}/${e.name}` : e.name,
        dir: e.dir,
      }));
    },
    syncBus: vsCodeCrosshairBus,
  };
}

class NiivueInput extends SimpleEditorInput {
  constructor(resource: URI) {
    super(resource);
    this.setName(resource.path.split("/").pop() ?? resource.path);
    this.setDescription(resource.path);
  }

  get typeId(): string {
    return NIIVUE_EDITOR_ID;
  }
}

/**
 * Full NiiVue v5 interactive viewer inside a VS Code editor tab (same-origin `niivue.html`
 * iframe with direct `/data` workspace IO, histogram, quantitative RegQC, surface overlays,
 * `.niivue.json` bookmarks, and synchronized crosshairs across split tabs).
 */
class NiivuePane extends SimpleEditorPane {
  private _renderSeq = 0;
  private _activeDisposable: IDisposable | undefined;
  private _disposed = false;

  constructor(group: IEditorGroup) {
    super(NIIVUE_EDITOR_ID, group);
  }

  override clearInput(): void {
    this._renderSeq++;
    const active = this._activeDisposable;
    this._activeDisposable = undefined;
    active?.dispose();
    super.clearInput();
  }

  override dispose(): void {
    this._disposed = true;
    this._renderSeq++;
    const active = this._activeDisposable;
    this._activeDisposable = undefined;
    active?.dispose();
    super.dispose();
  }

  initialize(): HTMLElement {
    const element = document.createElement("div");
    element.className = "nd-vscode-niivue-pane";
    element.setAttribute("data-testid", "vscode-niivue-pane");
    element.style.cssText = "width:100%;height:100%;background:#141518;display:flex;flex-direction:column;overflow:hidden;";
    return element;
  }

  async renderInput(
    input: EditorInput,
    _options?: unknown,
    _context?: unknown,
    token?: { isCancellationRequested?: boolean },
  ): Promise<IDisposable> {
    const seq = ++this._renderSeq;
    const isStale = () => this._disposed || seq !== this._renderSeq || Boolean(token?.isCancellationRequested);
    const staleResult = (): IDisposable => this._activeDisposable ?? { dispose: () => {} };

    const resource = input.resource!;
    const name = resource.path.split("/").pop() ?? "volume.nii.gz";
    const relPath = stripDataPrefix(resource.path);
    const deps = activeDeps;

    let io: NiivueHostIO;
    let openPath: string;
    if (deps && relPath !== undefined) {
      io = createWorkspaceHostIo(deps);
      openPath = relPath;
    } else {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.from(resource));
      if (isStale()) return staleResult();
      openPath = name;
      io = {
        readFile: async (p) => {
          if (p === name || p.endsWith(`/${name}`)) return bytes;
          throw new Error(`File not accessible outside /data: ${p}`);
        },
        statFile: async () => ({ size: bytes.byteLength }),
        syncBus: vsCodeCrosshairBus,
      };
    }

    if (isStale()) return staleResult();

    const isBookmark = /\.niivue\.json$/i.test(name);
    const isMesh = !isBookmark && isMeshFile(name);

    const iframe = document.createElement("iframe");
    iframe.src = new URL("./niivue.html", location.href).href;
    iframe.title = `NiiVue — ${name}`;
    iframe.setAttribute("data-testid", "vscode-niivue-iframe");
    iframe.style.cssText = "border:0;width:100%;height:100%;flex:1 1 auto;display:block;background:#141518;";

    let disposed = false;
    let unsubReady: (() => void) | undefined;
    const openInFrame = () => {
      if (disposed) return;
      const win = iframe.contentWindow as NiivueFrameWindow | null;
      const viewer = win?.ndViewer;
      if (!viewer) return;
      if (isBookmark) {
        let bookmarkTriggered = false;
        viewer.open({ showToolbar: true }, io);
        unsubReady = viewer.subscribeState((st) => {
          if (disposed || bookmarkTriggered || !st.ready) return;
          bookmarkTriggered = true;
          unsubReady?.();
          unsubReady = undefined;
          void viewer.loadSceneBookmark(openPath).catch((err) => {
            if (disposed) return;
            void vscode.window.showErrorMessage(
              `Could not open NiiVue scene bookmark ${name}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        });
      } else if (isMesh) {
        viewer.open({ meshes: [{ path: openPath }], sliceType: "render", showToolbar: true }, io);
      } else {
        viewer.open({ volumes: [{ path: openPath }], sliceType: "multiplanar", showToolbar: true }, io);
      }
    };

    iframe.addEventListener("load", openInFrame, { once: true });
    this.container.replaceChildren(iframe);

    const resized = new ResizeObserver(() => {
      if (disposed) return;
      try {
        (iframe.contentWindow as NiivueFrameWindow | null)?.ndViewer?.resize();
      } catch {}
    });
    resized.observe(this.container);

    const disp: IDisposable = {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (seq === this._renderSeq) this._renderSeq++;
        if (this._activeDisposable === disp) this._activeDisposable = undefined;
        unsubReady?.();
        unsubReady = undefined;
        resized.disconnect();
        try {
          (iframe.contentWindow as NiivueFrameWindow | null)?.ndViewer?.dispose();
        } catch {}
        iframe.remove();
      },
    };
    this._activeDisposable = disp;
    return disp;
  }
}

export function registerNiivueEditor(deps: VsCodeNiivueDeps): void {
  activeDeps = deps;
  registerEditorPane(NIIVUE_EDITOR_ID, "NiiVue", NiivuePane, [NiivueInput]);
  for (const pattern of NIIVUE_EDITOR_PATTERNS) {
    registerEditor(pattern, {
      id: NIIVUE_EDITOR_ID,
      label: "NiiVue",
      priority: { editor: RegisteredEditorPriority.default, diff: RegisteredEditorPriority.option, merge: RegisteredEditorPriority.option },
    }, { singlePerResource: true }, {
      createEditorInput: async ({ resource }) => ({ editor: await createInstance(NiivueInput, resource) }),
    });
  }
}
