/**
 * Compare: two or more outputs side by side (a χ map from two runs, two algorithms' maps, a map
 * and its field), with linked crosshairs and, when they are the same kind of image, the same
 * window/level (a contrast change in one is made in all). Each pane shows the value under the
 * crosshair, and one ROI control gives each pane's statistics over the same region.
 */
import { NiivueView } from "../app/niivueview.ts";
import type { View } from "../app/viewers.ts";
import { Probe, RoiControl } from "./probe.ts";
import type { Output } from "./runview.ts";
import type { Vfs } from "./vfs.ts";
import { layerStyle } from "./volumes.ts";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

/** An output to offer, with where it is from (the run or results view's name). */
export interface Candidate {
  output: Output;
  source: string;
}

/** At most this many panes: each is a WebGL context, and a browser keeps about 16. */
export const MAX_PANES = 6;

/** A short name for a pane: what it is, of which run, from where. */
function title(c: Candidate): string {
  const echo = c.output.path.match(/_echo-(\d+)_/)?.[1];
  return `${c.output.label}${echo ? ` (echo ${echo})` : ""} · ${c.output.run.replace(/_/g, " · ")}`;
}

/**
 * Asks which outputs to compare (checkboxes, grouped by where they are from); `picked` are ticked
 * to begin with. Resolves with two or more, or undefined when cancelled.
 */
export function chooseOutputs(candidates: Candidate[], picked: Set<string>): Promise<Candidate[] | undefined> {
  return new Promise((resolve) => {
    const dialog = el("dialog", "ask compare-choose");
    dialog.append(el("p", "", `Compare which outputs? Pick 2 to ${MAX_PANES}.`));
    const list = el("div", "compare-list");
    const boxes: [HTMLInputElement, Candidate][] = [];
    const bySource = new Map<string, Candidate[]>();
    for (const c of candidates) bySource.set(c.source, [...(bySource.get(c.source) ?? []), c]);
    for (const [source, items] of bySource) {
      const group = el("fieldset", "compare-group");
      group.append(el("legend", "", source));
      for (const c of items) {
        const label = el("label", "compare-item");
        const box = el("input");
        box.type = "checkbox";
        box.checked = picked.has(c.output.path);
        label.title = c.output.path;
        label.append(box, el("span", "", title(c)));
        group.append(label);
        boxes.push([box, c]);
      }
      list.append(group);
    }
    const buttons = el("div", "ask-buttons");
    const cancel = el("button", "", "Cancel");
    cancel.type = "button";
    const ok = el("button", "primary", "Compare");
    ok.type = "button";
    const count = el("span", "compare-count");
    const update = () => {
      const n = boxes.filter(([b]) => b.checked).length;
      ok.disabled = n < 2 || n > MAX_PANES;
      count.textContent = n > MAX_PANES ? `${n} picked: at most ${MAX_PANES}` : `${n} picked`;
    };
    for (const [b] of boxes) b.addEventListener("change", update);
    buttons.append(count, cancel, ok);
    dialog.append(list, buttons);
    document.body.append(dialog);
    const finish = (answer: Candidate[] | undefined) => {
      dialog.close();
      dialog.remove();
      resolve(answer);
    };
    ok.addEventListener("click", () => finish(boxes.filter(([b]) => b.checked).map(([, c]) => c)));
    cancel.addEventListener("click", () => finish(undefined));
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(undefined); });
    dialog.addEventListener("click", (event) => { if (event.target === dialog) finish(undefined); });
    update();
    dialog.showModal();
    ok.focus();
  });
}

/** The outputs to tick first: the one shown, and the same output of every other run and view. */
export function preselect(candidates: Candidate[], current: Output | undefined): Set<string> {
  if (!current) return new Set();
  const same = candidates.filter((c) => c.output.kind === current.kind && c.output.label === current.label);
  return new Set([current.path, ...same.map((c) => c.output.path)].slice(0, MAX_PANES));
}

export class CompareView implements View {
  readonly element = el("div", "compare-view");
  private readonly panes: { view: NiivueView; probe: Probe }[] = [];
  private readonly control = new RoiControl("qsmxt-compare-roi");

  constructor(vfs: Vfs, picked: Candidate[]) {
    const bar = el("div", "compare-bar");
    // One window/level for all when they are the same kind of image (in the same units).
    const sameKind = picked.every((c) => c.output.kind === picked[0].output.kind && c.output.units === picked[0].output.units);
    bar.append(
      el("span", "compare-note", sameKind ? "Crosshairs and window/level are linked." : "Crosshairs are linked (different kinds of image: each keeps its window/level)."),
      this.control.element,
    );
    const grid = el("div", "compare-grid");
    grid.style.setProperty("--compare-columns", String(picked.length <= 3 ? picked.length : Math.ceil(picked.length / 2)));
    for (const c of picked) {
      const pane = el("figure", "compare-pane");
      const caption = el("figcaption", "compare-caption");
      caption.append(el("strong", "", title(c)), el("span", "compare-source", c.source));
      caption.title = c.output.path;
      const view = new NiivueView("view-niivue compare-niivue", { isColorbar: false });
      const probe = new Probe(view.nv, {
        units: () => c.output.units ?? undefined,
        quantity: () => (c.output.kind === "chi" ? "χ" : undefined),
        maskLayer: () => undefined,
      }, this.control);
      pane.append(caption, view.element, probe.element);
      grid.append(pane);
      this.panes.push({ view, probe });
      let bytes: Uint8Array | undefined;
      try {
        bytes = vfs.readFile(c.output.path);
      } catch {
        caption.append(el("span", "run-error", " · no longer on disk"));
      }
      if (bytes) void view.load([{ name: c.output.path.split("/").pop()!, bytes, ...layerStyle(c.output.kind, false) }]);
    }
    this.element.append(bar, grid);
    // Linked once every pane has its image: the same window/level to start with, then each
    // pane passes on crosshair moves (and contrast changes) to the others.
    void Promise.all(this.panes.map((p) => p.view.whenReady(() => {}))).then(() => {
      const nvs = this.panes.map((p) => p.view.nv);
      const first = nvs[0]?.volumes[0];
      if (sameKind && first) {
        for (const nv of nvs.slice(1)) {
          const v = nv.volumes[0];
          if (!v) continue;
          v.cal_min = first.cal_min;
          v.cal_max = first.cal_max;
          nv.updateGLVolume();
        }
      }
      for (const nv of nvs) {
        nv.broadcastTo(nvs.filter((other) => other !== nv), { "2d": true, "3d": true, ...(sameKind ? { cal_min: true, cal_max: true } : {}) });
      }
    });
  }

  shown(): void {
    for (const p of this.panes) p.view.shown();
  }

  get niivue(): View["niivue"] {
    return this.panes[0]?.view.nv;
  }

  dispose(): void {
    for (const p of this.panes) {
      p.probe.dispose();
      p.view.dispose();
    }
  }
}
