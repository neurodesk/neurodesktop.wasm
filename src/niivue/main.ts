import { createNiivueViewer, type NiivueController, type NiivueOpenSpec, type NiivueState } from "./view.ts";
import "./style.css";

interface BridgeLike {
  read(path: string): Promise<Uint8Array>;
  list(path: string): Promise<{ name: string; path: string; dir: boolean }[]>;
}

function findBridge(): BridgeLike | undefined {
  let win: Window | null = window;
  for (let depth = 0; depth < 6 && win; depth++) {
    try {
      const candidate = (win as unknown as { __neurodesk?: BridgeLike }).__neurodesk;
      if (candidate && typeof candidate.read === "function") return candidate;
      if (win === win.parent) break;
      win = win.parent;
    } catch {
      break;
    }
  }
  return undefined;
}

const root = document.getElementById("app") ?? document.body;
let controller: NiivueController | undefined;

function open(spec: NiivueOpenSpec): void {
  controller?.dispose();
  controller = undefined;
  const bridge = findBridge();
  controller = createNiivueViewer(root, spec, {
    readFile: async (path: string) => {
      if (!bridge) throw new Error("Neurodesk workspace bridge is not available.");
      return bridge.read(path);
    },
    listFiles: bridge ? (dir: string) => bridge.list(dir) : undefined,
  });
}

function dispose(): void {
  controller?.dispose();
  controller = undefined;
}

function state(): NiivueState {
  return controller?.state() ?? {
    ready: false,
    volumes: 0,
    meshes: 0,
    colormap: "gray",
    sliceType: 3,
    crosshair: "",
  };
}

declare global {
  interface Window {
    ndViewer?: {
      open: (spec: NiivueOpenSpec) => void;
      dispose: () => void;
      state: () => NiivueState;
      resize: () => void;
      setSliceType: (kind: "axial" | "coronal" | "sagittal" | "multiplanar" | "render") => void;
      setColormap: (colormap: string) => void;
      setOpacity: (opacity: number) => void;
      saveScreenshot: (filename?: string) => void;
    };
  }
}

window.ndViewer = {
  open,
  dispose,
  state,
  resize: () => controller?.resize(),
  setSliceType: (kind) => controller?.setSliceType(kind),
  setColormap: (cmap) => controller?.setColormap(cmap),
  setOpacity: (op) => controller?.setOpacity(op),
  saveScreenshot: (fn) => controller?.saveScreenshot(fn),
};

window.addEventListener("pagehide", dispose);

// Support direct `?path=...` initial loading when embedded by file viewers.
const params = new URLSearchParams(location.search);
const initialPath = params.get("path");
if (initialPath) {
  open({
    volumes: [{ path: initialPath }],
    showToolbar: params.get("toolbar") !== "0",
    compact: params.get("compact") === "1",
  });
}
