/**
 * NiiVue views of the page's NIfTI files that change after they open: a run's latest output, or
 * one volume over another ("Overlay on…").
 */
import { Niivue } from "@niivue/niivue";
import type { View } from "../app/viewers.ts";

export interface Layer {
  name: string;
  bytes: Uint8Array;
  colormap?: string;
  opacity?: number;
  cal_min?: number;
  cal_max?: number;
}

/** How a layer of this kind of output shows best. */
export function layerStyle(kind: string | undefined, overlay: boolean): Partial<Layer> {
  if (kind === "mask" || kind === "segmentation") return overlay ? { colormap: "red", opacity: 0.35 } : { colormap: "gray" };
  if (kind === "chi") return { colormap: "gray", cal_min: -0.1, cal_max: 0.1, opacity: overlay ? 0.7 : 1 };
  if (overlay) return { colormap: "warm", opacity: 0.6 };
  return { colormap: "gray" };
}

export interface LayeredView extends View {
  /** Shows these layers, the first at the bottom. */
  set(layers: Layer[]): void;
}

export function layeredView(initial: Layer[] = []): LayeredView {
  const element = document.createElement("div");
  element.className = "view-niivue";
  const canvas = document.createElement("canvas");
  element.append(canvas);
  const nv = new Niivue({ backColor: [0.08, 0.09, 0.11, 1], show3Dcrosshair: true, dragAndDropEnabled: false, isColorbar: false });
  let attached: Promise<void> | undefined;
  let urls: string[] = [];
  let pending = initial;
  let loading = Promise.resolve();
  const load = () => {
    const layers = pending;
    loading = loading.then(async () => {
      if (!attached) return;
      await attached;
      const next = layers.map((layer) => URL.createObjectURL(new Blob([layer.bytes.slice()])));
      await nv.loadVolumes(layers.map((layer, i) => ({
        url: next[i], name: layer.name, colormap: layer.colormap ?? "gray", opacity: layer.opacity ?? 1,
        ...(layer.cal_min !== undefined ? { cal_min: layer.cal_min, cal_max: layer.cal_max } : {}),
      })));
      for (const url of urls) URL.revokeObjectURL(url);
      urls = next;
    }).catch((error) => console.warn("NiiVue could not show the layers", error));
  };
  return {
    element,
    niivue: nv,
    shown: () => {
      if (attached) {
        nv.resizeListener();
        return;
      }
      attached = nv.attachToCanvas(canvas).then(() => { nv.setSliceType(nv.sliceTypeMultiplanar); });
      load();
    },
    set: (layers) => {
      pending = layers;
      load();
    },
    dispose: () => {
      for (const url of urls) URL.revokeObjectURL(url);
    },
  };
}
