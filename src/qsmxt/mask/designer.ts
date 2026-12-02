/**
 * The mask designer: a panel that builds a run's mask recipe and shows its effect as it changes.
 * QSMxT computes everything (`qsmxt mask preview`, kept running: the mask from the run's echoes
 * as `qsmxt run` reads and corrects them, its statistics, the histogram, the command); the panel
 * edits the recipe, shows the mask over the image in NiiVue, compares two masks, lets the mask be
 * touched up by hand, and hands the result to the pipeline as the exact `qsmxt run` command.
 */
import { toast } from "../../app/ui.ts";
import type { View } from "../../app/viewers.ts";
import { quote } from "../guide.ts";
import type { TuiMessage } from "../tuilink.ts";
import type { Vfs } from "../vfs.ts";
import { CoverageChart, HistogramChart, short } from "./charts.ts";
import { clone, RecipeEditor } from "./recipe.ts";
import { MaskServer, Superseded, type Histogram, type Preview, type Ready, type Spawn } from "./server.ts";
import { MaskViewer, withVoxels, type CompareView } from "./viewer.ts";
import "./mask.css";

export interface MaskDesignerHost {
  vfs: Vfs;
  spawn: Spawn;
  /** Runs `line` in a job tab of its own (jobs.ts). */
  command(line: string): Promise<number | undefined>;
  openFile(path: string): void;
  /** Hands the running TUI a message (tuilink.ts); false when no TUI is running. */
  sendTui?(message: TuiMessage): boolean;
  /** Whether the TUI is running now. */
  tuiRunning?(): boolean;
}

/** The TUI message that sets a run command's mask (`--mask`, `--mask-combine`, `--mask-refine` as
 * `set_mask`) and its other settings (`flags`) on the running TUI's form. */
export function tuiMessageFor(bidsDir: string, args: string[]): TuiMessage {
  const rest = args.slice(args[0] === "qsmxt" ? 3 : 2);
  const sections: string[] = [];
  const refine: string[] = [];
  let combine: "or" | "and" | undefined;
  const flags: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    const values: string[] = [];
    while (i + 1 < rest.length && !rest[i + 1].startsWith("--")) values.push(rest[++i]);
    if (word === "--mask") sections.push(...values);
    else if (word === "--mask-refine") refine.push(...values);
    else if (word === "--mask-combine") combine = values[0] as "or" | "and";
    else flags.push(word, ...values);
  }
  const message: TuiMessage = { set: { bids_dir: bidsDir }, tab: "reconstruction" };
  if (flags.length) message.flags = flags;
  if (sections.length || refine.length || combine) {
    message.set_mask = { ...(sections.length ? { sections } : {}), ...(combine ? { combine } : {}), ...(refine.length ? { refine } : {}) };
  }
  return message;
}

/** What to design a mask for. */
export interface MaskTarget {
  bidsDir: string;
  /** A run key (`sub-1_MEGRE`); the first run when absent or unknown. */
  run?: string;
  /** A configuration to start from (a run's `pipeline_config.toml`). */
  config?: string;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function action(label: string, title: string, run: () => void, className = ""): HTMLButtonElement {
  const b = el("button", className, label);
  b.type = "button";
  b.title = title;
  b.addEventListener("click", run);
  return b;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let sessions = 0;

export class MaskDesigner implements View {
  readonly element = el("div", "mask-designer");
  get niivue() { return this.viewer.nv; }
  private readonly server: MaskServer;
  private readonly dir: string;
  private readonly viewer = new MaskViewer();
  private readonly histogram: HistogramChart;
  private readonly coverage: CoverageChart;
  private readonly status = el("div", "mask-status", "Starting qsmxt mask preview…");
  private readonly stats = el("div", "mask-stats");
  private readonly side = el("div", "mask-side");
  private readonly recipeBox = el("div", "mask-recipe-box");
  private readonly useBox = el("div", "mask-use");
  private readonly runSelect = el("select");
  private readonly correction = el("input");
  private editor: RecipeEditor | undefined;
  private ready: Ready | undefined;
  private last: Preview | undefined;
  private lastHistogram: Histogram | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private run: string | undefined;
  private imageShown = false;
  private pinnedLabel = "";
  private pinnedStats: Preview["stats"] | undefined;
  /** The mask edited by hand is used instead of the recipe (`--use-custom-masks`). */
  private useEdited = false;
  private readonly title: (text: string) => void;

  constructor(private readonly host: MaskDesignerHost, readonly target: MaskTarget, title: (text: string) => void = () => {}) {
    this.title = title;
    this.dir = `/tmp/qsmxt-mask/${++sessions}`;
    host.vfs.mkdirp(this.dir);
    this.histogram = new HistogramChart((value, done) => this.dragThreshold(value, done));
    this.coverage = new CoverageChart((z) => this.viewer.goToSlice(z));
    this.viewer.onSlice = (z) => this.coverage.mark(z);
    this.layout();
    const args = [target.bidsDir, "--work-dir", `${this.dir}/work`, ...(target.config ? ["--config", target.config] : [])];
    this.server = new MaskServer(host.spawn, args);
    this.server.ready.then((ready) => this.start(ready), (error) => this.fail(error));
  }

  private get maskPath(): string {
    return `${this.dir}/mask.nii`;
  }

  private get imagePath(): string {
    return `${this.dir}/image.nii`;
  }

  shown(): void {
    this.viewer.shown();
    this.histogram.draw();
    this.coverage.draw();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.server.close();
    this.viewer.dispose();
    try {
      this.host.vfs.remove(this.dir);
    } catch {}
  }

  private layout(): void {
    const head = el("div", "mask-head");
    const dataset = el("div", "mask-dataset");
    dataset.append(el("strong", "", this.target.bidsDir.replace(/^\/data\//, "")));
    this.runSelect.title = "The run whose mask is designed";
    this.runSelect.addEventListener("change", () => {
      this.run = this.runSelect.value;
      this.imageShown = false;
      this.schedule(0);
    });
    dataset.append(this.runSelect);
    const correction = el("label", "mask-check");
    this.correction.type = "checkbox";
    this.correction.checked = true;
    this.correction.addEventListener("change", () => this.schedule(0));
    correction.title = "Correct the magnitude for receive-coil inhomogeneity before masking, as qsmxt run does by default";
    correction.append(this.correction, " Magnitude correction");
    const preset = el("select", "mask-preset");
    preset.title = "Start from a QSMxT mask preset";
    preset.addEventListener("change", () => {
      const chosen = this.ready?.schema.presets.find((p) => p.value === preset.value);
      preset.value = "";
      if (chosen) this.editor?.set({ sections: chosen.sections, combine: chosen.combine, refinements: chosen.refinements });
    });
    head.append(dataset, preset, correction);
    this.recipeBox.append(el("p", "muted", "Loading the mask schema from QSMxT…"));
    this.side.append(head, this.recipeBox, this.useBox);

    const tools = el("div", "mask-tools");
    const mode = el("select");
    mode.title = "Show the mask filled, or only its outline";
    for (const [value, label] of [["fill", "Filled"], ["outline", "Outline"]]) {
      const o = el("option", "", label);
      o.value = value;
      mode.append(o);
    }
    mode.addEventListener("change", () => {
      this.viewer.outline = mode.value === "outline";
      this.viewer.setCompare(this.viewer.compare);
    });
    const opacity = el("input", "mask-opacity");
    opacity.type = "range";
    opacity.min = "0";
    opacity.max = "1";
    opacity.step = "0.05";
    opacity.value = String(this.viewer.opacity);
    opacity.title = "Mask opacity";
    opacity.addEventListener("input", () => this.viewer.setOpacity(Number(opacity.value)));
    const compare = el("select", "mask-compare");
    compare.title = "Compare with the pinned mask";
    for (const [value, label] of [["current", "This mask"], ["pinned", "Pinned mask"], ["both", "Both (red: this only, cyan: pinned only, yellow: both)"], ["flicker", "Flicker between them"]]) {
      const o = el("option", "", label);
      o.value = value;
      compare.append(o);
    }
    compare.disabled = true;
    compare.addEventListener("change", () => this.viewer.setCompare(compare.value as CompareView));
    const pin = action("Pin for comparison", "Keep this mask to compare the next ones with", () => {
      const current = this.viewer.currentMask;
      if (!current || !this.last) return;
      if (this.viewer.hasPinned) {
        this.viewer.pin(undefined);
        this.pinnedStats = undefined;
        pin.textContent = "Pin for comparison";
        compare.disabled = true;
        compare.value = "current";
      } else {
        this.viewer.pin(current.data);
        this.pinnedStats = this.last.stats;
        this.pinnedLabel = this.recipeText(this.last);
        pin.textContent = "Unpin";
        compare.disabled = false;
        compare.value = "both";
        this.viewer.setCompare("both");
      }
      this.showStats();
    }, "mask-pin");
    tools.append(el("span", "muted", "Mask"), mode, opacity, pin, compare, this.editTools());

    const charts = el("div", "mask-charts");
    charts.append(this.histogram.element, this.coverage.element);
    const main = el("div", "mask-main");
    main.append(tools, this.viewer.element, this.status, this.stats, charts);
    this.element.append(this.side, main);
  }

  private editTools(): HTMLElement {
    const box = el("span", "mask-edit");
    const paint = action("Paint", "Paint mask voxels by hand (draw on a slice)", () => void this.viewer.startEditing(1));
    const erase = action("Erase", "Erase mask voxels by hand", () => void this.viewer.startEditing(0));
    const undo = action("Undo", "Undo the last stroke", () => this.viewer.undoEdit());
    const save = action("Save edits", "Save the edited mask for qsmxt run --use-custom-masks", () => void this.saveEdits());
    const cancel = action("Cancel", "Drop the edits", () => this.viewer.stopEditing());
    box.append(paint, erase, undo, save, cancel);
    return box;
  }

  private fail(error: unknown): void {
    this.status.className = "mask-status failed";
    this.status.textContent = `qsmxt mask preview: ${errorText(error)}`;
    this.recipeBox.replaceChildren(el("p", "run-error", errorText(error)));
  }

  private start(ready: Ready): void {
    this.ready = ready;
    this.run = ready.runs.includes(this.target.run ?? "") ? this.target.run : ready.run;
    this.runSelect.replaceChildren(...ready.runs.map((run) => {
      const o = el("option", "", run);
      o.value = run;
      return o;
    }));
    this.runSelect.value = this.run!;
    this.runSelect.hidden = ready.runs.length < 2;
    this.correction.checked = ready.masking.inhomogeneity_correction;
    this.correction.disabled = !ready.masking.inhomogeneity_correction;
    const preset = this.side.querySelector<HTMLSelectElement>(".mask-preset")!;
    preset.replaceChildren(el("option", "", "Start from a preset…"), ...ready.schema.presets.map((p) => {
      const o = el("option", "", p.name);
      o.value = p.value;
      o.title = p.help;
      return o;
    }));
    (preset.firstChild as HTMLOptionElement).value = "";
    const { sections, combine, refinements } = ready.masking;
    this.editor = new RecipeEditor(ready.schema, { sections, combine, refinements }, {
      // A new recipe is previewed in place of the mask edited by hand (still kept, to use again).
      changed: () => { this.useEdited = false; this.schedule(); },
      show: () => this.schedule(0),
    });
    this.recipeBox.replaceChildren(this.editor.element);
    this.schedule(0);
  }

  /** Previews after `delay` ms of quiet (the server drops stale requests in any case). */
  private schedule(delay = 120): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.preview(), delay);
  }

  private flags(): string[] {
    const flags: string[] = [];
    if (this.ready?.masking.inhomogeneity_correction && !this.correction.checked) flags.push("--no-inhomogeneity-correction");
    return flags;
  }

  private async preview(): Promise<void> {
    if (!this.editor) return;
    this.status.className = "mask-status busy";
    this.status.textContent = this.last ? "Updating the mask…" : "Reading the run's echoes and building the mask (the first preview takes longest)…";
    let result: Preview;
    try {
      result = await this.server.preview({
        run: this.run, flags: this.flags(), masking: this.editor.recipe, upto: this.editor.upto,
        mask: this.maskPath, image: this.imageShown ? undefined : this.imagePath,
      });
    } catch (error) {
      if (error instanceof Superseded) return;
      this.status.className = "mask-status failed";
      this.status.textContent = errorText(error);
      return;
    }
    this.last = result;
    const vfs = this.host.vfs;
    const mask = vfs.readFile(this.maskPath).slice();
    if (result.image_changed && vfs.exists(this.imagePath)) {
      await this.viewer.setImage(vfs.readFile(this.imagePath).slice(), mask);
      this.imageShown = true;
    } else this.viewer.setMask(mask);
    // The mask edited by hand replaces the recipe's in the run, so it is what is shown.
    const edited = this.useEdited && vfs.exists(result.custom_mask);
    if (edited) this.viewer.setMask(vfs.readFile(result.custom_mask).slice());
    if (result.histogram) this.lastHistogram = result.histogram;
    const inputLabel = this.ready?.schema.inputs.find((i) => i.value === result.input)?.label ?? result.input;
    this.histogram.set(result.histogram ?? undefined, result.threshold, inputLabel);
    this.coverage.set(result.stats.slices, result.stats.slice_voxels);
    const shown = this.editor.upto === "recipe" ? "the whole recipe" : `section ${this.editor.upto.section.index + 1}, up to step ${this.editor.upto.section.ops}`;
    this.status.className = "mask-status";
    this.status.textContent = `${result.run} · ${inputLabel} · showing ${edited ? "the mask edited by hand" : shown} · ${result.seconds.toFixed(2)} s`;
    this.title(`Mask · ${result.run}`);
    this.showStats();
    this.showUse();
  }

  private recipeText(p: Preview): string {
    const m = p.command.match(/--mask(?:-preset)? .*$/);
    return m ? m[0] : "QSMxT's default mask";
  }

  private showStats(): void {
    const p = this.last;
    if (!p) return;
    const s = p.stats;
    const items: [string, string, string][] = [
      ["Volume", `${s.volume_ml.toFixed(1)} mL`, `${s.voxels.toLocaleString()} voxels at ${p.voxel_size_mm.map((v) => +v.toFixed(2)).join(" × ")} mm`],
      ["Field of view", `${(100 * s.fraction).toFixed(1)} %`, "The fraction of the image in the mask"],
      ["Pieces", String(s.islands), s.islands > 1 ? `The largest holds ${(100 * s.largest_island / Math.max(1, s.voxels)).toFixed(1)} % of the mask: add Largest component to keep only it` : "One connected piece"],
      ["Holes", String(s.holes), s.holes ? `${s.hole_voxels.toLocaleString()} voxels enclosed by the mask: Fill holes or Fill all holes closes them` : "No enclosed holes"],
    ];
    if (p.scanner_masked_removed) items.push(["No phase", p.scanner_masked_removed.toLocaleString(), "Voxels left out where the scanner wrote no phase"]);
    const pinned = this.pinnedStats;
    const current = this.viewer.currentMask?.data;
    if (pinned && current) {
      const b = this.viewer.pinnedMask;
      let both = 0;
      if (b) for (let i = 0; i < current.length; i++) if (current[i] && b[i]) both++;
      const dice = (2 * both) / Math.max(1, s.voxels + pinned.voxels);
      items.push(["vs pinned", `Dice ${dice.toFixed(3)}`,
        `Only in this mask: ${(s.voxels - both).toLocaleString()} voxels; only in the pinned one: ${(pinned.voxels - both).toLocaleString()}. Pinned: ${this.pinnedLabel}`]);
      this.coverage.set(s.slices, s.slice_voxels, pinned.slices);
    }
    this.stats.replaceChildren(...items.map(([label, value, help]) => {
      const item = el("span", "mask-stat");
      item.title = help;
      item.append(el("span", "muted", label), el("strong", "", value));
      return item;
    }));
  }

  /** The threshold line dragged on the histogram, for the section shown. */
  private dragThreshold(value: number, done: boolean): void {
    const editor = this.editor;
    if (!editor) return;
    const index = editor.upto === "recipe" ? 0 : editor.upto.section.index;
    const section = editor.recipe.sections[index];
    if (!section || section.generator.op !== "threshold" || section.generator.method === "sti-gui") {
      if (done) toast("Section " + (index + 1) + "'s method is not a single threshold: choose a fixed or percentile threshold to set it here.", "info");
      return;
    }
    const percentiles = this.lastHistogram?.percentiles;
    if (section.generator.method === "percentile" && percentiles) {
      let i = percentiles.findIndex((v) => v >= value);
      if (i < 0) i = percentiles.length - 1;
      editor.setThreshold(index, i / 10, true);
    } else editor.setThreshold(index, value, false);
  }

  private async saveEdits(): Promise<void> {
    const drawn = await this.viewer.finishEditing();
    const current = this.viewer.currentMask;
    if (!drawn || !current || !this.last) return toast("Paint or erase first, then save.", "info");
    const path = this.last.custom_mask;
    this.host.vfs.mkdirp(path.split("/").slice(0, -1).join("/"));
    const file = withVoxels(current.file, drawn);
    this.host.vfs.writeFile(path, file);
    this.viewer.setMask(file);
    this.useEdited = true;
    toast(`Saved the edited mask to ${path}: qsmxt run uses it with --use-custom-masks ${this.last.custom_mask_tool}`, "info");
    this.schedule(0);
  }

  /** The run command's words: QSMxT's, with the mask edited by hand when it is used. */
  private words(p: Preview): string[] {
    return this.useEdited ? [...p.args, "--use-custom-masks", p.custom_mask_tool] : [...p.args];
  }

  /** "Use this mask": the command, and ways to run it or keep it. */
  private showUse(): void {
    const p = this.last;
    if (!p) return;
    const line = this.words(p).map(quote).join(" ");
    const box = this.useBox;
    const command = el("code", "mask-command", line);
    command.title = "The qsmxt run command that makes this mask (with QSMxT's defaults for everything else)";
    const copy = action("Copy", "Copy the command", () => {
      void navigator.clipboard?.writeText(line).then(() => toast("Command copied", "info"), () => toast("Could not copy"));
    });
    const run = action("Run QSMxT with this mask", "Run this command in the terminal", () => void this.host.command(line), "primary");
    const fast = action("Preview QSM (fast · RTS)", "A quick reconstruction of this run with this mask (RTS), in a scratch folder", () => void this.previewQsm(p));
    const tui = action("Use in the TUI", "Set this mask (and the run's other settings) on the running TUI's form", () => {
      if (!this.host.sendTui?.(tuiMessageFor(this.target.bidsDir, p.args))) toast("The TUI is not running: open it first (the Terminal's TUI button).", "info");
    });
    tui.hidden = !this.host.tuiRunning?.();
    const config = action("Save as config", "Write the configuration with this mask as a TOML file for qsmxt run --config", () => void this.saveConfig());
    const edited = el("label", "mask-check");
    const box2 = el("input");
    box2.type = "checkbox";
    box2.checked = this.useEdited;
    box2.disabled = !this.host.vfs.exists(p.custom_mask);
    box2.addEventListener("change", () => {
      this.useEdited = box2.checked;
      this.schedule(0);
    });
    edited.title = `Use the mask edited by hand (${p.custom_mask}) instead of the recipe`;
    edited.append(box2, " Use the mask edited by hand");
    const actions = el("div", "mask-use-actions");
    actions.append(run, fast, tui, config, copy);
    box.replaceChildren(el("h3", "", "Use this mask"), command, actions, edited);
  }

  private async previewQsm(p: Preview): Promise<void> {
    const out = `/tmp/qsmxt-mask-qsm`;
    const words = this.words(p);
    words.splice(3, 0, out);
    if (!words.includes("--qsm-algorithm")) words.push("--qsm-algorithm", "rts");
    words.push("--include", p.run);
    await this.host.command(words.map(quote).join(" "));
  }

  private async saveConfig(): Promise<void> {
    if (!this.editor || !this.last) return;
    const path = `${this.target.bidsDir}/derivatives/qsmxt-mask/pipeline_config.toml`;
    try {
      await this.server.preview({
        run: this.run, masking: clone(this.editor.recipe), upto: this.editor.upto, config: path, mask: this.maskPath,
        flags: [...this.flags(), ...(this.useEdited ? ["--use-custom-masks", this.last.custom_mask_tool] : [])],
      });
      this.host.openFile(path);
      toast(`Saved. Run it with: qsmxt run ${quote(this.target.bidsDir)} --config ${quote(path)}`, "info");
    } catch (error) {
      if (!(error instanceof Superseded)) toast(`Could not save the configuration: ${errorText(error)}`);
    }
  }
}

