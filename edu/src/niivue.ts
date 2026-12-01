import type { MemoryFs } from "unkernel/web";
import { addStyles } from "./ui.ts";

/** What prelude.py's NiiVue stand-in sends (application/vnd.neurodesk.niivue+json). */
export interface ViewerSpec {
  volumes: { path?: string; url?: string; colormap?: string; opacity?: number }[];
}

export const NIIVUE_MIME = "application/vnd.neurodesk.niivue+json";

const pending = new Map<string, ViewerSpec>();
let counter = 0;
let observer: MutationObserver | undefined;
let workspaceFs: MemoryFs | undefined;

function message(text: string): HTMLElement {
  const element = document.createElement("div");
  element.className = "nd-niivue-message";
  element.textContent = text;
  return element;
}

async function mount(element: HTMLElement, spec: ViewerSpec): Promise<void> {
  const { Niivue } = await import("@niivue/niivue");
  const urls: string[] = [];
  const volumes = spec.volumes.map((volume) => {
    const path = volume.path ?? volume.url ?? "";
    const name = path.split("/").pop() ?? "volume.nii.gz";
    let url = path;
    if (!/^[a-z]+:\/\//i.test(path)) {
      if (!path.startsWith("/data/")) throw new Error(`${path} is outside /data`);
      const bytes = workspaceFs!.readFile(path.slice("/data".length));
      url = URL.createObjectURL(new Blob([bytes.slice()]));
      urls.push(url);
    }
    return { url, name, colormap: volume.colormap ?? "gray", opacity: volume.opacity ?? 1 };
  });
  const canvas = document.createElement("canvas");
  element.replaceChildren(canvas);
  const nv = new Niivue({ backColor: [0, 0, 0, 1], show3Dcrosshair: true, dragAndDropEnabled: false });
  await nv.attachToCanvas(canvas);
  nv.setSliceType(nv.sliceTypeMultiplanar);
  try {
    await nv.loadVolumes(volumes);
  } finally {
    for (const url of urls) URL.revokeObjectURL(url);
  }
}

function scan(): void {
  for (const element of document.querySelectorAll<HTMLElement>(".nd-niivue")) {
    const id = [...element.classList].find((name) => /^nd-niivue-\d+$/.test(name));
    const spec = id ? pending.get(id) : undefined;
    if (!id || !spec || element.dataset.ndMounted) continue;
    element.dataset.ndMounted = "1";
    mount(element, spec).catch((error) => {
      element.replaceChildren(message(`The viewer could not open these files: ${error instanceof Error ? error.message : error}`));
    });
  }
}

/**
 * Turns a NiiVue stand-in output into HTML the notebook output area can show:
 * a placeholder that is replaced by a viewer once it is on the page.
 */
export function niivueOutput(spec: ViewerSpec, workspace: MemoryFs): Record<string, string> {
  addStyles();
  workspaceFs = workspace;
  const id = `nd-niivue-${++counter}`;
  pending.set(id, spec);
  observer ??= new MutationObserver(() => scan());
  observer.observe(document.body, { childList: true, subtree: true });
  setTimeout(scan, 0);
  const names = spec.volumes.map((volume) => (volume.path ?? "").split("/").pop()).join(", ");
  return {
    "text/html": `<div class="nd-niivue ${id}"><div class="nd-niivue-message">Opening ${names.replace(/[<>&"]/g, "")} in NiiVue…</div></div>`,
    "text/plain": `NiiVue viewer: ${names}`,
  };
}
