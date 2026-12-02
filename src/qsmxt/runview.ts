/**
 * A QSMxT run as it happens, from `qsmxt run`'s events (`qsmxt_io::events`, sent to the page
 * through the `qsmxt.event` host import): the steps with their times, each output as it is
 * written, shown in a NiiVue viewer that follows the run, and at the end a summary with the
 * methods text QSMxT wrote.
 */
import { MaskControl } from "./maskcontrol.ts";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type { View } from "../app/viewers.ts";
import type { Vfs } from "./vfs.ts";
import { layeredView, layerStyle, type Layer } from "./volumes.ts";

export interface RunEvent {
  event: string;
  time: number;
  [field: string]: unknown;
}

export interface Output {
  run: string;
  step: string | null;
  path: string;
  kind: string;
  label: string;
  units: string | null;
  published: boolean;
}

interface Step {
  run: string;
  step: string;
  label: string;
  started: number;
  seconds?: number;
  cached?: boolean;
}

export interface RunState {
  bidsDir: string;
  outputDir: string;
  runs: string[];
  steps: Step[];
  outputs: Output[];
  warnings: string[];
  finished?: { ok: boolean; error?: string; methods?: string; seconds: number };
}

/** Outputs a viewer shows as the run goes. */
const SHOWN = new Set(["magnitude", "mask", "field", "chi", "phase", "relaxometry", "swi"]);

export interface RunViewHost {
  vfs: Vfs;
  /** Opens a file: text in the editor, or (`"view"`) rendered. */
  openFile(path: string, mode?: "view"): void;
  download(dir: string): void;
  /** The run's state changed (for the banner). */
  changed(state: RunState): void;
  /** Edits the run's mask in the TUI (its configuration loaded) with the Mask preview on the run. */
  tuneMask?(state: RunState, run: string): void;
}

const NIFTI = /\.nii(\.gz)?$/i;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

export function seconds(s: number): string {
  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

/** The χ map among a run's outputs: the published one, else the last. */
export function chiMap(state: RunState): Output | undefined {
  const chis = state.outputs.filter((o) => o.kind === "chi" && NIFTI.test(o.path));
  return chis.filter((o) => o.published).pop() ?? chis.pop();
}

/** The panel of one run: summary card, live viewer, steps and outputs. */
export class RunView implements View {
  readonly element = el("div", "run-view");
  readonly state: RunState;
  private readonly viewer = layeredView();
  private readonly summary = el("div", "run-summary");
  private readonly stepsList = el("ol", "run-steps");
  private readonly outputsList = el("ul", "run-outputs");
  private readonly caption = el("div", "run-caption");
  private readonly captionText = el("span", "run-caption-text");
  /** The mask over the image: shown or not, and how strongly; kept while outputs change. */
  private readonly maskControl = new MaskControl("qsmxt-run-mask", { visible: true, opacity: 0.35 }, () => this.applyMask());
  /** The mask's layer in the viewer, when one is drawn over an image. */
  private maskLayer: number | undefined;
  private following = true;
  private base: Output | undefined;
  private mask: Output | undefined;

  constructor(private readonly host: RunViewHost, start: RunEvent) {
    this.state = {
      bidsDir: String(start.bids_dir ?? ""), outputDir: String(start.output_dir ?? ""),
      runs: (start.runs as string[]) ?? [], steps: [], outputs: [], warnings: [],
    };
    const side = el("div", "run-side");
    const follow = el("label", "run-follow");
    const box = el("input");
    box.type = "checkbox";
    box.checked = true;
    box.addEventListener("change", () => { this.following = box.checked; });
    follow.append(box, " Follow the run");
    side.append(el("h3", "", "Steps"), this.stepsList, el("h3", "", "Outputs"), follow, this.outputsList);
    const main = el("div", "run-main");
    this.maskControl.element.hidden = true;
    this.caption.append(this.captionText, this.maskControl.element);
    main.append(this.caption, this.viewer.element);
    const body = el("div", "run-body");
    body.append(main, side);
    this.summary.hidden = true;
    this.element.append(this.summary, body);
    this.captionText.textContent = `Running QSM on ${this.state.runs.join(", ")}: the viewer shows each output as it is written.`;
  }

  get niivue(): View["niivue"] {
    return this.viewer.niivue;
  }

  shown(): void {
    this.viewer.shown?.();
  }

  dispose(): void {
    this.viewer.dispose?.();
  }

  handle(event: RunEvent): void {
    const s = this.state;
    switch (event.event) {
      case "step_started":
        s.steps.push({ run: String(event.run), step: String(event.step), label: String(event.what ?? event.step), started: event.time });
        break;
      case "step_cached":
        s.steps.push({ run: String(event.run), step: String(event.step), label: String(event.step), started: event.time, cached: true, seconds: 0 });
        break;
      case "step_finished": {
        const step = [...s.steps].reverse().find((x) => x.run === event.run && x.step === event.step && x.seconds === undefined);
        if (step) {
          step.seconds = Number(event.seconds ?? event.time - step.started);
          step.label = String(event.label ?? step.label);
        }
        break;
      }
      case "output": {
        const output = event as unknown as Output;
        s.outputs.push(output);
        this.addOutput(output);
        if (this.following && NIFTI.test(output.path) && SHOWN.has(output.kind)) this.show(output);
        break;
      }
      case "warning":
      case "error":
        s.warnings.push(String(event.message));
        break;
      case "run_finished":
        s.finished = { ok: Boolean(event.ok), error: event.error ? String(event.error) : undefined, methods: event.methods ? String(event.methods) : undefined, seconds: event.time };
        this.finish();
        break;
    }
    this.renderSteps();
    this.host.changed(s);
  }

  /** Shows `output` in the viewer: a mask over the image below it, anything else on its own. */
  show(output: Output): void {
    if (output.kind === "mask") this.mask = output;
    else {
      this.base = output;
      if (output.kind === "chi" || output.kind === "field") this.mask = undefined;
    }
    const layers: Layer[] = [];
    const read = (o: Output, overlay: boolean): Layer | undefined => {
      try {
        const bytes = this.host.vfs.readFile(o.path);
        return { name: o.path.split("/").pop()!, bytes: bytes.slice(), ...layerStyle(o.kind, overlay) };
      } catch {
        return undefined;
      }
    };
    const base = this.base && read(this.base, false);
    if (base) layers.push(base);
    const mask = this.mask && read(this.mask, !!base);
    if (mask && base) mask.opacity = this.maskControl.opacity;
    if (mask) layers.push(mask);
    if (!layers.length) return;
    this.maskLayer = mask && base ? layers.length - 1 : undefined;
    this.maskControl.element.hidden = this.maskLayer === undefined;
    this.viewer.set(layers);
    const what = [this.base?.label, this.mask && this.base ? `${this.mask.label} (red)` : this.mask?.label].filter(Boolean).join(" with ");
    this.captionText.textContent = `${what}${this.base?.units ? ` · ${this.base.units}` : ""} · ${this.base?.run ?? this.mask?.run ?? ""}`;
  }

  /** The mask control's setting on the mask drawn over the image. */
  private applyMask(): void {
    const nv = this.viewer.niivue;
    if (this.maskLayer === undefined || !nv || !nv.volumes[this.maskLayer]) return;
    nv.setOpacity(this.maskLayer, this.maskControl.opacity);
    nv.updateGLVolume();
  }

  private addOutput(output: Output): void {
    const item = el("li", output.published ? "published" : "");
    const link = el("button", "link", output.label);
    link.type = "button";
    link.title = output.path;
    link.addEventListener("click", () => {
      if (NIFTI.test(output.path)) {
        this.following = false;
        (this.element.querySelector(".run-follow input") as HTMLInputElement).checked = false;
        this.show(output);
      } else this.host.openFile(output.path);
    });
    const open = el("button", "link muted", "open");
    open.type = "button";
    open.title = `Open ${output.path} in a tab`;
    open.addEventListener("click", () => this.host.openFile(output.path));
    item.append(link, " ", open);
    if (output.kind === "mask" && NIFTI.test(output.path) && this.host.tuneMask) {
      const tune = el("button", "link muted", "tune this mask…");
      tune.type = "button";
      tune.title = "Load this run's settings into the TUI's Masking section and preview its mask beside it";
      tune.addEventListener("click", () => this.host.tuneMask?.(this.state, output.run));
      item.append(" ", tune);
    }
    this.outputsList.append(item);
  }

  private renderSteps(): void {
    this.stepsList.replaceChildren(...this.state.steps.map((step) => {
      const item = el("li", step.seconds === undefined ? "running" : step.cached ? "cached" : "done");
      const label = el("span", "", step.label);
      const time = el("span", "time", step.cached ? "cached" : step.seconds === undefined ? "…" : seconds(step.seconds));
      item.append(label, time);
      if (this.state.runs.length > 1) item.title = step.run;
      return item;
    }));
  }

  private finish(): void {
    const s = this.state;
    const f = s.finished!;
    this.summary.hidden = false;
    const head = el("div", `run-summary-head ${f.ok ? "ok" : "failed"}`);
    head.append(el("strong", "", f.ok ? `Done in ${seconds(f.seconds)}` : "QSM failed"));
    const actions = el("span", "run-summary-actions");
    const chi = chiMap(s);
    const add = (label: string, run: () => void) => {
      const b = el("button", "", label);
      b.type = "button";
      b.addEventListener("click", run);
      actions.append(b);
    };
    if (chi) add("View χ map", () => this.show(chi));
    if (f.methods) add("Methods text", () => this.host.openFile(f.methods!, "view"));
    if (s.outputDir) add("Download results", () => this.host.download(s.outputDir));
    head.append(actions);
    this.summary.replaceChildren(head);
    if (!f.ok && f.error) this.summary.append(el("p", "run-error", f.error));
    const ran = s.steps.filter((x) => !x.cached && x.seconds !== undefined);
    if (ran.length) {
      const table = el("table", "run-timings");
      const slowest = Math.max(...ran.map((x) => x.seconds!));
      for (const step of ran) {
        const row = table.insertRow();
        row.insertCell().textContent = step.label;
        const bar = row.insertCell();
        const fill = el("span", "bar");
        fill.style.width = `${Math.max(2, (100 * step.seconds!) / slowest)}%`;
        bar.append(fill);
        row.insertCell().textContent = seconds(step.seconds!);
      }
      const details = el("details", "run-timings-box");
      details.append(el("summary", "", `${ran.length} steps${s.steps.length > ran.length ? ` (${s.steps.length - ran.length} cached)` : ""}`), table);
      this.summary.append(details);
    }
    if (f.methods) {
      try {
        const text = new TextDecoder().decode(this.host.vfs.readFile(f.methods));
        const methods = el("details", "run-methods");
        methods.open = true;
        const body = el("div", "markdown");
        body.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false }));
        methods.append(el("summary", "", "Methods (written by QSMxT to methods.md)"), body);
        this.summary.append(methods);
      } catch {}
    }
    if (chi && this.following) this.show(chi);
    this.captionText.textContent = f.ok ? `Finished: ${this.captionText.textContent}` : this.captionText.textContent;
  }
}
