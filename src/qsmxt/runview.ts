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

/** Outputs shown as one row: one file, or one per echo. */
interface OutputGroup {
  key: string;
  label: string;
  outputs: Output[];
}

/** The echo a file is of (`_echo-3_`), if any. */
function echoOf(path: string): number | undefined {
  const m = path.split("/").pop()!.match(/_echo-(\d+)/);
  return m ? Number(m[1]) : undefined;
}

/**
 * A step's outputs as rows: the files of one label that differ only by echo become one row; other
 * files sharing a label are told apart (by units, then by the file's `desc-`), so no label shows
 * twice.
 */
function groupOutputs(outputs: Output[]): OutputGroup[] {
  const byLabel = new Map<string, Output[]>();
  for (const o of outputs) byLabel.set(o.label, [...(byLabel.get(o.label) ?? []), o]);
  const groups: OutputGroup[] = [];
  for (const [label, list] of byLabel) {
    const echoes = list.map((o) => echoOf(o.path));
    if (list.length === 1 || echoes.every((e) => e !== undefined)) {
      list.sort((a, b) => (echoOf(a.path) ?? 0) - (echoOf(b.path) ?? 0));
      groups.push({ key: `${list[0].step}:${label}`, label, outputs: list });
      continue;
    }
    const units = new Set(list.map((o) => o.units ?? ""));
    for (const o of list) {
      const desc = o.path.split("/").pop()!.match(/_desc-([A-Za-z0-9]+)/)?.[1];
      const tell = units.size === list.length && o.units ? o.units : desc ?? o.path.split("/").pop()!.replace(/\.nii(\.gz)?$/, "");
      groups.push({ key: `${o.step}:${o.path}`, label: `${label} (${tell})`, outputs: [o] });
    }
  }
  return groups;
}

/** The panel of one run: summary card, live viewer, steps and outputs. */
export class RunView implements View {
  readonly element = el("div", "run-view");
  readonly state: RunState;
  private readonly viewer = layeredView();
  private readonly summary = el("div", "run-summary");
  /** The steps as a timeline, each with the outputs it made under it. */
  private readonly timeline = el("ol", "run-timeline");
  private readonly followBox = el("input");
  /** The echo picked in each group of per-echo outputs (by group key). */
  private readonly echoes = new Map<string, number>();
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
    const head = el("div", "run-side-head");
    const follow = el("label", "run-follow");
    follow.title = "Show each output as the run writes it";
    this.followBox.type = "checkbox";
    this.followBox.checked = true;
    this.followBox.addEventListener("change", () => { this.following = this.followBox.checked; });
    follow.append(this.followBox, el("span", "switch"), el("span", "", "Follow the run"));
    head.append(el("h3", "", "Steps and outputs"), follow);
    side.append(head, this.timeline);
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
    this.renderSteps();
  }

  /** The mask control's setting on the mask drawn over the image. */
  private applyMask(): void {
    const nv = this.viewer.niivue;
    if (this.maskLayer === undefined || !nv || !nv.volumes[this.maskLayer]) return;
    nv.setOpacity(this.maskLayer, this.maskControl.opacity);
    nv.updateGLVolume();
  }

  /** Stops following: the user picked an output. */
  private pick(output: Output): void {
    this.following = false;
    this.followBox.checked = false;
    this.show(output);
  }

  /** The steps, each with the outputs it made (per-echo ones as one row with echo chips). */
  private renderSteps(): void {
    const s = this.state;
    const shown = new Set([this.base?.path, this.mask?.path].filter(Boolean));
    const used = new Set<Output>();
    const items = s.steps.map((step) => {
      const outputs = s.outputs.filter((o) => o.step === step.step && o.run === step.run);
      outputs.forEach((o) => used.add(o));
      return this.stepItem(step, outputs, shown);
    });
    const rest = s.outputs.filter((o) => !used.has(o));
    if (rest.length) items.push(this.stepItem(undefined, rest, shown));
    this.timeline.replaceChildren(...items);
  }

  private stepItem(step: Step | undefined, outputs: Output[], shown: Set<string | undefined>): HTMLElement {
    const state = !step ? "done" : step.seconds === undefined ? "running" : step.cached ? "cached" : "done";
    const item = el("li", `run-step ${state}`);
    const head = el("div", "run-step-head");
    const mark = el("span", state === "running" ? "run-spinner" : "run-dot");
    const label = el("span", "run-step-label", step?.label ?? "Other outputs");
    const time = el("span", "run-step-time", !step ? "" : step.cached ? "cached" : step.seconds === undefined ? "" : seconds(step.seconds));
    head.append(mark, label, time);
    if (step && this.state.runs.length > 1) head.title = step.run;
    item.append(head);
    if (outputs.length) {
      const list = el("ul", "run-step-outputs");
      list.append(...groupOutputs(outputs).map((g) => this.outputRow(g, shown)));
      item.append(list);
    }
    return item;
  }

  /** One output (or one per-echo group) as a row: icon, name, echo chips, badges, actions. */
  private outputRow(group: OutputGroup, shown: Set<string | undefined>): HTMLElement {
    const { outputs, label, key } = group;
    const echoes = outputs.map((o) => echoOf(o.path));
    const isEchoGroup = outputs.length > 1 && echoes.every((e) => e !== undefined);
    const picked = isEchoGroup ? (this.echoes.get(key) ?? echoes[0]!) : undefined;
    const current = outputs.find((o) => shown.has(o.path));
    const main = isEchoGroup ? outputs[echoes.indexOf(picked!)] ?? outputs[0] : outputs[0];
    const final = main.kind === "chi" && main.published;
    const row = el("li", `run-output${current ? " current" : ""}${final ? " final" : ""}`);
    row.dataset.kind = main.kind;
    row.dataset.label = label;
    const open = el("button", "run-output-main");
    open.type = "button";
    open.title = main.path;
    const icon = el("span", "run-output-icon");
    icon.innerHTML = main.kind === "mask"
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor" stroke="none" opacity=".45"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M4 12h16M12 4v16" opacity=".5"/></svg>';
    open.append(icon, el("span", "run-output-label", isEchoGroup ? `${label} · ${outputs.length} echoes` : label));
    if (final) open.append(el("span", "run-badge accent", "χ map"));
    else if (main.published) open.append(el("span", "run-badge", "result"));
    open.addEventListener("click", () => (NIFTI.test(main.path) ? this.pick(main) : this.host.openFile(main.path)));
    row.append(open);
    const tools = el("span", "run-output-tools");
    if (isEchoGroup) {
      const chips = el("span", "run-echoes");
      outputs.forEach((o, i) => {
        const chip = el("button", `run-echo${shown.has(o.path) ? " current" : ""}`, String(echoes[i]));
        chip.type = "button";
        chip.title = `Echo ${echoes[i]}`;
        chip.addEventListener("click", () => {
          this.echoes.set(key, echoes[i]!);
          this.pick(o);
        });
        chips.append(chip);
      });
      row.append(chips);
    }
    if (main.kind === "mask" && NIFTI.test(main.path) && this.host.tuneMask) {
      const tune = el("button", "run-tune", "Tune");
      tune.type = "button";
      tune.title = "Load this run's settings into the TUI's Masking section and preview its mask beside it";
      tune.addEventListener("click", () => this.host.tuneMask?.(this.state, main.run));
      tools.append(tune);
    }
    const tab = el("button", "run-open");
    tab.type = "button";
    tab.title = `Open ${main.path.split("/").pop()} in a tab of its own`;
    tab.setAttribute("aria-label", tab.title);
    tab.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-8 8"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>';
    tab.addEventListener("click", () => this.host.openFile(main.path));
    tools.append(tab);
    row.append(tools);
    return row;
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
        const body = el("div", "markdown");
        body.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false }));
        methods.append(el("summary", "", "Methods (written by QSMxT to methods.md)"), body);
        this.summary.append(methods);
      } catch {}
    }
    // The run lands on its χ map, at the top of the tab.
    if (chi) {
      this.following = true;
      this.followBox.checked = true;
      this.show(chi);
    }
    this.element.scrollTop = 0;
    this.captionText.textContent = f.ok ? `Finished: ${this.captionText.textContent}` : this.captionText.textContent;
  }
}
