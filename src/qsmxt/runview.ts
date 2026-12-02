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
import { Probe } from "./probe.ts";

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

export interface Step {
  run: string;
  step: string;
  label: string;
  started: number;
  seconds?: number;
  cached?: boolean;
  /** It never finished: its run failed or stopped. */
  failed?: boolean;
  /** What it is doing, while it runs ("Rescaling phase to radians"). */
  what?: string;
}

/** Where one run of several stands. */
export type RunStatus = "queued" | "running" | "done" | "failed";

/** Where `run` stands in `state`: from its `run_done`, else from its steps. */
export function runStatus(state: RunState, run: string): RunStatus {
  const done = state.done?.[run];
  if (done) return done.ok ? "done" : "failed";
  const steps = state.steps.filter((s) => s.run === run);
  if (!steps.length) return state.finished ? "failed" : "queued";
  if (steps.some((s) => s.failed)) return "failed";
  if (state.finished || state.saved) return "done";
  return "running";
}

export interface RunState {
  bidsDir: string;
  outputDir: string;
  runs: string[];
  steps: Step[];
  outputs: Output[];
  warnings: string[];
  finished?: { ok: boolean; error?: string; methods?: string; seconds: number };
  /** Read back from a derivatives folder (results.ts) rather than followed as a run. */
  saved?: boolean;
  /** Each run's end (`run_done`), by run. */
  done?: Record<string, { ok: boolean; error?: string }>;
  /** Each run's estimated peak memory (`run_started`), and what it took, by run. */
  memory?: Record<string, number>;
  peaks?: Record<string, number>;
}

/** Outputs a viewer shows as the run goes. */
const SHOWN = new Set(["magnitude", "mask", "field", "chi", "phase", "relaxometry", "swi"]);

export interface RunViewHost {
  vfs: Vfs;
  /** Opens a file: text in the editor, or (`"view"`) rendered. */
  openFile(path: string, mode?: "view"): void;
  download(dir: string): void;
  /** Downloads one run's outputs and records (of several). */
  downloadRun?(state: RunState, run: string): void;
  /** The run's state changed (for the banner). */
  changed(state: RunState): void;
  /** Edits the run's mask in the TUI (its configuration loaded) with the Mask preview on the run. */
  tuneMask?(state: RunState, run: string): void;
  /** Opens the TUI on a Reconstruction section (by its name in the TUI's sidebar). */
  tuiSection?(section: string): void;
  /** A short note for the user. */
  note?(text: string): void;
  /** Compares outputs side by side, starting from `current` (compare.ts). */
  compare?(current: Output | undefined): void;
}

/**
 * What an output is, for the details strip under the timeline while it is selected: a sentence,
 * and the TUI section whose settings shape it. Masks a later step makes from the brain mask say
 * so; the brain mask itself is the Masking step's, which its Tune button edits.
 */
function explain(o: Output): [string, string | undefined] | undefined {
  const by: Record<string, Record<string, [string, string | undefined]>> = {
    mask: {
      mask: ["The brain mask, made by the Masking settings (Tune edits them, with a live preview).", "Masking"],
      unwrap: ["The brain mask, less the voxels whose phase could not be fitted reliably.", "Field map"],
      bgremove: ["The brain mask, eroded by background-field removal.", "Background"],
      invert: ["Where χ is computed: background-field removal's mask.", "Background"],
      reference: ["Where χ is computed: background-field removal's mask.", "Background"],
    },
    phase: { scale_phase: ["Each echo's phase, scaled to radians.", undefined] },
    magnitude: {
      scale_phase: ["Each echo's magnitude, as acquired.", undefined],
      inhomog: ["Each echo's magnitude, corrected for receive-coil inhomogeneity (used for masking).", "Masking"],
      magnitude: ["The echoes' magnitudes combined (root sum of squares).", "Magnitude"],
      unwrap: ["The magnitude the field map was fitted with.", "Field map"],
    },
    field: {
      unwrap: [o.units === "Hz" ? "The total field (Hz): every echo's phase combined, unwrapped." : "The total field in ppm of the main field.", "Field map"],
      bgremove: ["The local field: the total field less the background field from outside the brain mask.", "Background"],
    },
    chi: {
      invert: ["Susceptibility from dipole inversion, before referencing.", "Inversion"],
      reference: ["The susceptibility (χ) map, referenced: QSMxT's main result.", "Reference"],
    },
  };
  return by[o.kind]?.[o.step ?? ""];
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
export function chiMap(state: RunState, run?: string): Output | undefined {
  const chis = state.outputs.filter((o) => o.kind === "chi" && NIFTI.test(o.path) && (!run || o.run === run));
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
  /** The value under the crosshair and the ROI's statistics. */
  private readonly probe: Probe | undefined;
  private following = true;
  private base: Output | undefined;
  private mask: Output | undefined;

  /** The run (subject, session, acquisition) shown, when there are several. */
  private selected: string | undefined;
  private readonly picker = el("div", "run-picker");
  /** The timeline's rows as last made, by step, with what they showed. */
  private rows = new Map<string, { sig: string; item: HTMLElement }>();
  private pickerStatuses = "";
  /** Under the timeline: what the selected output is (nothing when it has nothing to say). */
  private readonly details = el("div", "run-details");
  /** The output picked last (or shown by the run), which the details strip explains. */
  private selectedOutput: Output | undefined;

  /** A run as it happens (its `run_started` event), or results read back from disk (results.ts). */
  constructor(private readonly host: RunViewHost, start: RunEvent | RunState) {
    this.state = "event" in start ? {
      bidsDir: String(start.bids_dir ?? ""), outputDir: String(start.output_dir ?? ""),
      runs: (start.runs as string[]) ?? [], steps: [], outputs: [], warnings: [],
      memory: (start.memory_bytes as Record<string, number> | undefined) ?? undefined,
    } : start;
    this.selected = this.state.runs[0];
    this.element.tabIndex = -1;
    // [ and ]: the previous and next subject (run), while this view is in front and the keys are
    // not typing somewhere (a row clicked is rebuilt, so focus may be back on the page itself).
    this.onKey = (event: KeyboardEvent) => {
      if (event.key !== "[" && event.key !== "]") return;
      const active = document.activeElement;
      const here = active === document.body || active === null || this.element.contains(active);
      if (!here || !this.element.isConnected || !this.element.offsetParent) return;
      if ((event.target as HTMLElement).closest?.("input, select, textarea, .xterm")) return;
      event.preventDefault();
      this.step(event.key === "]" ? 1 : -1);
    };
    document.addEventListener("keydown", this.onKey);
    const side = el("div", "run-side");
    const head = el("div", "run-side-head");
    const follow = el("label", "run-follow");
    follow.title = "Show each output as the run writes it";
    this.followBox.type = "checkbox";
    this.followBox.checked = true;
    this.followBox.addEventListener("change", () => { this.following = this.followBox.checked; });
    follow.append(this.followBox, el("span", "switch"), el("span", "", "Follow the run"));
    head.append(el("h3", "", "Steps and outputs"), follow);
    if (this.state.saved) follow.hidden = true;
    this.picker.hidden = true;
    this.details.hidden = true;
    side.append(head, this.picker, this.timeline, this.details);
    const main = el("div", "run-main");
    this.maskControl.element.hidden = true;
    this.caption.append(this.captionText, this.maskControl.element);
    if (this.viewer.niivue) {
      this.probe = new Probe(this.viewer.niivue, {
        units: () => this.base?.units ?? undefined,
        quantity: () => (this.base?.kind === "chi" ? "χ" : undefined),
        maskLayer: () => this.maskLayer,
        showMask: () => {
          const run = this.base?.run;
          const mask = this.state.outputs.filter((o) => o.kind === "mask" && o.run === run && NIFTI.test(o.path)).pop();
          if (!this.base || !mask) return false;
          this.show(mask);
          return true;
        },
      });
      this.caption.append(this.probe.element);
    }
    main.append(this.caption, this.viewer.element);
    const body = el("div", "run-body");
    body.append(main, side);
    this.summary.hidden = true;
    this.element.append(this.summary, body);
    this.captionText.textContent = this.state.saved ? "" : `Running QSM on ${this.state.runs.join(", ")}: the viewer shows each output as it is written.`;
    this.renderPicker();
    if (this.state.saved) {
      this.renderSteps();
      this.finish();
    }
  }

  /** The subject (run) picker, when there are several: previous, a list (with a filter when long), next. */
  private renderPicker(): void {
    const runs = this.state.runs;
    this.picker.hidden = runs.length < 2;
    if (runs.length < 2) return;
    const prev = el("button", "run-picker-step", "‹");
    prev.type = "button";
    prev.title = "Previous ( [ )";
    prev.addEventListener("click", () => this.step(-1));
    const next = el("button", "run-picker-step", "›");
    next.type = "button";
    next.title = "Next ( ] )";
    next.addEventListener("click", () => this.step(1));
    const select = el("select", "run-picker-select");
    select.title = "The subject, session and acquisition shown";
    const fill = (filter = "") => {
      const mark: Record<RunStatus, string> = { done: "✓", running: "●", queued: "○", failed: "✗" };
      select.replaceChildren(...runs.filter((r) => r.toLowerCase().includes(filter.toLowerCase()) || r === this.selected).map((r) => {
        const status = runStatus(this.state, r);
        const o = el("option", "", `${this.state.saved && status === "done" ? "" : `${mark[status]} `}${r.replace(/_/g, " · ")}`);
        o.title = status;
        o.value = r;
        return o;
      }));
      select.value = this.selected ?? "";
    };
    fill();
    select.addEventListener("change", () => this.select(select.value));
    const row = el("div", "run-picker-row");
    row.append(prev, select, next);
    const children: HTMLElement[] = [row];
    if (runs.length > 8) {
      const filter = el("input", "run-picker-filter");
      filter.type = "search";
      filter.placeholder = `Filter ${runs.length} runs`;
      filter.addEventListener("input", () => fill(filter.value));
      children.push(filter);
    }
    this.picker.replaceChildren(...children);
  }

  private step(delta: number): void {
    const runs = this.state.runs;
    if (runs.length < 2) return;
    const i = Math.max(0, runs.indexOf(this.selected ?? runs[0]));
    this.select(runs[(i + delta + runs.length) % runs.length]);
  }

  /**
   * Shows run `run`, with the same kind of output as before (the same step and name, and echo),
   * and the same mask over it, so runs can be flicked through to compare.
   */
  private select(run: string): void {
    if (run === this.selected) return;
    const same = (o: Output | undefined) => o && this.state.outputs.find((x) => x.run === run && x.step === o.step && x.label === o.label
      && echoOf(x.path) === echoOf(o.path) && x.units === o.units);
    const base = same(this.base);
    const mask = same(this.mask);
    this.selected = run;
    const select = this.picker.querySelector<HTMLSelectElement>(".run-picker-select");
    if (select) select.value = run;
    this.following = false;
    this.followBox.checked = false;
    const picked = this.selectedOutput;
    this.base = base;
    this.mask = mask;
    const shown = base ?? mask ?? chiMap(this.state, run) ?? [...this.state.outputs].reverse().find((o) => o.run === run && NIFTI.test(o.path) && SHOWN.has(o.kind));
    if (shown) this.show(shown);
    else {
      // Nothing of this run yet: the viewer shows nothing rather than another run's image.
      this.base = this.mask = this.selectedOutput = undefined;
      this.maskLayer = undefined;
      this.maskControl.element.hidden = true;
      this.viewer.set([]);
      this.captionText.textContent = `${run.replace(/_/g, " · ")}: ${runStatus(this.state, run) === "queued" ? "waiting to start" : "no outputs"}.`;
    }
    if (this.state.finished) this.renderSummary();
    // The mask over it too (showing a χ map alone clears it), and the same output's details.
    if (base && mask) this.show(mask);
    const again = same(picked);
    if (again && again !== this.selectedOutput) {
      this.selectedOutput = again;
      this.renderSteps();
    }
    if (!shown) this.renderSteps();
  }

  get niivue(): View["niivue"] {
    return this.viewer.niivue;
  }

  /** The output shown (or picked last). */
  get current(): Output | undefined {
    return this.base ?? this.selectedOutput;
  }

  shown(): void {
    this.viewer.shown?.();
  }

  private readonly onKey: (event: KeyboardEvent) => void;

  dispose(): void {
    document.removeEventListener("keydown", this.onKey);
    this.probe?.dispose();
    this.viewer.dispose?.();
  }

  handle(event: RunEvent): void {
    const s = this.state;
    switch (event.event) {
      case "step_started":
        // Its name (the stage's, as the run record has it), and what it is doing, for a status line.
        s.steps.push({ run: String(event.run), step: String(event.step), label: String(event.label ?? event.what ?? event.step), what: event.what ? String(event.what) : undefined, started: event.time });
        break;
      case "step_cached":
        s.steps.push({ run: String(event.run), step: String(event.step), label: String(event.label ?? event.step), started: event.time, cached: true, seconds: 0 });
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
      case "run_memory":
        (s.peaks ??= {})[String(event.run)] = Number(event.peak_bytes);
        if (s.finished) this.renderSummary();
        break;
      case "run_done":
        (s.done ??= {})[String(event.run)] = { ok: Boolean(event.ok), error: event.error ? String(event.error) : undefined };
        for (const step of s.steps) if (step.run === event.run && step.seconds === undefined) Object.assign(step, { failed: !event.ok, seconds: 0 });
        this.renderPicker();
        break;
      case "run_finished":
        s.finished = { ok: Boolean(event.ok), error: event.error ? String(event.error) : undefined, methods: event.methods ? String(event.methods) : undefined, seconds: event.time };
        // A step still under way did not finish: its run failed or was stopped.
        for (const step of s.steps) if (step.seconds === undefined) Object.assign(step, { failed: true, seconds: 0 });
        this.finish();
        break;
    }
    // The picker's marks follow each run's state (queued → running → done).
    const statuses = s.runs.map((r) => runStatus(s, r)).join();
    if (statuses !== this.pickerStatuses) {
      this.pickerStatuses = statuses;
      this.renderPicker();
    }
    this.renderSteps();
    this.host.changed(s);
  }

  /** Shows `output` in the viewer: a mask over the image below it, anything else on its own. */
  show(output: Output): void {
    if (output.run !== this.selected && this.state.runs.length > 1) {
      // Another run's output (following a run of several): its run is the one shown now.
      if (this.base?.run !== output.run) this.base = undefined;
      if (this.mask?.run !== output.run) this.mask = undefined;
      this.selected = output.run;
      const select = this.picker.querySelector<HTMLSelectElement>(".run-picker-select");
      if (select) select.value = output.run;
    }
    this.selectedOutput = output;
    if (output.kind === "mask") this.mask = output;
    else {
      this.base = output;
      if (output.kind === "chi" || output.kind === "field") this.mask = undefined;
    }
    const layers: Layer[] = [];
    const read = (o: Output, overlay: boolean): Layer | undefined => {
      try {
        const bytes = this.host.vfs.readFile(o.path);
        return { name: o.path.split("/").pop()!, bytes, ...layerStyle(o.kind, overlay) };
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

  /** What a process that ran every run of this view took (a run not split into processes). */
  recordPeak(bytes: number): void {
    const s = this.state;
    for (const run of s.runs) (s.peaks ??= {})[run] = Math.max(s.peaks[run] ?? 0, bytes);
    if (s.finished) this.renderSummary();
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
    const only = s.runs.length > 1 ? this.selected : undefined;
    // Outputs by step, once (not a scan of every output per step).
    const byStep = new Map<string, Output[]>();
    for (const o of s.outputs) {
      const key = `${o.run}|${o.step}`;
      byStep.set(key, [...(byStep.get(key) ?? []), o]);
    }
    const kept = new Map<string, { sig: string; item: HTMLElement }>();
    // A step's row is made again only when what it shows changed (its state, time, outputs, the
    // output shown, an echo picked); otherwise the row already on the page is kept.
    const item = (key: string, step: Step | undefined, outputs: Output[]) => {
      const sig = JSON.stringify([step?.label, step?.seconds, step?.failed, step?.cached, outputs.map((o) => o.path),
        outputs.filter((o) => shown.has(o.path)).map((o) => o.path), outputs.map((o) => this.echoes.get(`${o.step}:${o.label}`)),
        this.selectedOutput && outputs.includes(this.selectedOutput)]);
      const old = this.rows.get(key);
      const made = old?.sig === sig ? old : { sig, item: this.stepItem(step, outputs, shown) };
      kept.set(key, made);
      return made.item;
    };
    const items = s.steps.filter((step) => !only || step.run === only).map((step, i) => {
      const outputs = byStep.get(`${step.run}|${step.step}`) ?? [];
      outputs.forEach((o) => used.add(o));
      return item(`${step.run}|${step.step}|${i}`, step, outputs);
    });
    const rest = s.outputs.filter((o) => !used.has(o) && (!only || o.run === only));
    if (rest.length) items.push(item(`rest|${only ?? ""}`, undefined, rest));
    this.rows = kept;
    if (only && !items.length) {
      const status = runStatus(s, only);
      const waiting = el("li", "run-step queued");
      const head = el("div", "run-step-head");
      head.append(el("span", "run-dot"), el("span", "run-step-label", status === "failed" ? "This run did not start" : "Waiting to start: the runs go one after another"));
      waiting.append(head);
      items.push(waiting);
    }
    this.timeline.replaceChildren(...items);
    this.renderDetails();
  }

  private renderDetails(): void {
    const o = this.selectedOutput;
    const about = o && explain(o);
    this.details.hidden = !about;
    if (!o || !about) return this.details.replaceChildren();
    const [what, section] = about;
    const text = el("p", "", what);
    if (section && this.host.tuiSection) {
      const go = el("button", "run-hint-link", section);
      go.type = "button";
      go.title = `Open the TUI on its ${section} section`;
      go.addEventListener("click", () => this.host.tuiSection?.(section));
      text.append(" Set in ", go, ".");
    }
    this.details.replaceChildren(el("strong", "", o.label), text);
  }

  private stepItem(step: Step | undefined, outputs: Output[], shown: Set<string | undefined>): HTMLElement {
    const state = !step ? "done" : step.failed ? "failed" : step.seconds === undefined ? "running" : step.cached ? "cached" : "done";
    const item = el("li", `run-step ${state}`);
    const head = el("div", "run-step-head");
    const mark = el("span", state === "running" ? "run-spinner" : "run-dot");
    const label = el("span", "run-step-label", step?.label ?? "Other outputs");
    const time = el("span", "run-step-time", !step ? "" : step.failed ? "did not finish" : step.cached ? "cached" : step.seconds === undefined ? "" : seconds(step.seconds));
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
    // Tune: only the Masking step's own mask, which its settings make.
    if (main.kind === "mask" && main.step === "mask" && NIFTI.test(main.path) && this.host.tuneMask) {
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
    this.renderSummary();
    const chi = chiMap(s, s.runs.length > 1 ? this.selected : undefined);
    // The run lands on its χ map (the run shown's), at the top of the tab.
    if (chi) {
      this.following = true;
      this.followBox.checked = true;
      this.show(chiMap(s, this.selected) ?? chi);
      if (s.saved) {
        this.following = false;
        this.followBox.checked = false;
      }
    }
    this.element.scrollTop = 0;
    if (!s.saved) this.captionText.textContent = s.finished!.ok ? `Finished: ${this.captionText.textContent}` : this.captionText.textContent;
  }

  /** The card above: how it went, downloads, the run shown's timings, warnings and methods. */
  private renderSummary(): void {
    const s = this.state;
    const f = s.finished!;
    this.summary.hidden = false;
    const statuses = s.runs.map((r) => runStatus(s, r));
    const failed = statuses.filter((x) => x === "failed").length;
    const done = statuses.filter((x) => x === "done").length;
    const head = el("div", `run-summary-head ${failed ? (done ? "partial" : "failed") : "ok"}`);
    const name = s.outputDir.replace(/^\/data\//, "");
    const verdict = s.saved ? `Results · ${name}${s.runs.length > 1 ? ` · ${s.runs.length} runs` : ""}`
      : s.runs.length > 1 ? `${done} of ${s.runs.length} runs done${failed ? ` · ${failed} failed` : ""} · ${seconds(f.seconds)}`
        : f.ok ? `Done in ${seconds(f.seconds)}` : "QSM failed";
    head.append(el("strong", "", verdict));
    // The run shown's memory: estimated, and what it took (quietly).
    const run = this.selected ?? s.runs[0];
    const est = run ? s.memory?.[run] : undefined;
    const peak = run ? s.peaks?.[run] : undefined;
    if (est || peak) head.append(el("span", "run-memory", [est ? `est. ${(est / 1e9).toFixed(1)} GB` : "", peak ? `took ${(peak / 1e9).toFixed(1)} GB` : ""].filter(Boolean).join(" · ")));
    const actions = el("span", "run-summary-actions");
    const chi = chiMap(s, s.runs.length > 1 ? this.selected : undefined);
    const add = (label: string, run: () => void) => {
      const b = el("button", "", label);
      b.type = "button";
      b.addEventListener("click", run);
      actions.append(b);
    };
    if (chi) add("View χ map", () => { const c = chiMap(s, this.selected) ?? chi; this.show(c); });
    if (this.host.compare) add("Compare…", () => this.host.compare?.(this.current));
    if (s.outputDir) add(s.runs.length > 1 ? "Download all" : "Download results", () => this.host.download(s.outputDir));
    if (s.runs.length > 1 && this.host.downloadRun) add("Download this run", () => this.host.downloadRun?.(s, this.selected ?? s.runs[0]));
    head.append(actions);
    this.summary.replaceChildren(head);
    // Why each failed run failed (or the run as a whole, without per-run events).
    const errors = s.runs.map((r) => [r, s.done?.[r]?.error] as const).filter(([, e]) => e);
    for (const [r, e] of errors) this.summary.append(el("p", "run-error", `${r.replace(/_/g, " · ")}: ${e}`));
    if (!errors.length && !f.ok && f.error) this.summary.append(el("p", "run-error", f.error));
    if (s.warnings.length) {
      const box = el("details", "run-warnings");
      box.append(el("summary", "", `${s.warnings.length} warning${s.warnings.length === 1 ? "" : "s"}`), ...s.warnings.map((w) => el("p", "", w)));
      this.summary.append(box);
    }
    // The timings of the run shown (of several), with its total.
    const one = s.runs.length > 1 ? this.selected : undefined;
    const ran = s.steps.filter((x) => !x.cached && x.seconds !== undefined && !x.failed && (!one || x.run === one));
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
      const total = ran.reduce((n, x) => n + x.seconds!, 0);
      const cached = s.steps.filter((x) => x.cached && (!one || x.run === one)).length;
      details.append(el("summary", "", `${one ? `${one.replace(/_/g, " · ")}: ` : ""}${ran.length} step${ran.length === 1 ? "" : "s"}, ${seconds(total)}${cached ? ` (${cached} cached)` : ""}`), table);
      this.summary.append(details);
    }
    if (f.methods) {
      try {
        const text = new TextDecoder().decode(this.host.vfs.readFile(f.methods));
        const methods = el("details", "run-methods");
        const body = el("div", "markdown");
        body.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false }));
        const summary = el("summary", "", "Methods (written by QSMxT to methods.md)");
        const copy = el("button", "run-copy", "Copy");
        copy.type = "button";
        copy.title = "Copy the methods text (Markdown, with its references)";
        copy.addEventListener("click", (event) => {
          event.preventDefault();
          void navigator.clipboard?.writeText(text).then(() => this.host.note?.("Methods text copied"), () => this.host.note?.("Could not copy"));
        });
        summary.append(" ", copy);
        methods.append(summary, body);
        this.summary.append(methods);
      } catch {}
    }
  }
}
