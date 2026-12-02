/**
 * The mask recipe editor: sections (an input image, a method, its steps), how they combine, and
 * the steps after combining. Everything it offers, with its wording, ranges and defaults, comes
 * from QSMxT's mask schema (`qsmxt_engine::schema::mask_schema`, sent by `qsmxt mask preview`),
 * and the recipe is kept in the configuration's own form, so QSMxT reads it as it is.
 */
import type { Upto } from "./server.ts";

export interface MaskOp {
  op: string;
  [param: string]: unknown;
}

export interface MaskSection {
  input: string;
  generator: MaskOp;
  refinements: MaskOp[];
}

export interface MaskRecipe {
  sections: MaskSection[];
  combine: "or" | "and";
  refinements: MaskOp[];
}

export interface MaskParam {
  key: string;
  label: string;
  help: string;
  type: "float" | "int" | "bool" | "enum" | string;
  options?: { value: unknown; label: string; name: string; help: string }[];
  optional: boolean;
  units?: string;
  min?: number;
  max?: number;
  exclusive_min?: boolean;
  exclusive_max?: boolean;
  default: unknown;
  only_with?: string;
}

export interface MaskStep {
  kind: string;
  op: string;
  label: string;
  name: string;
  help: string;
  starts_section: boolean;
  needs_magnitude: boolean;
  deep_learning: boolean;
  default: MaskOp;
  params: MaskParam[];
}

export interface MaskSchema {
  inputs: { value: string; label: string; help: string }[];
  steps: MaskStep[];
  presets: (MaskRecipe & { value: string; name: string; help: string })[];
}

/** The step type of an op (`threshold-otsu`, `erode`). */
export function kindOf(op: MaskOp): string {
  return op.op === "threshold" ? `threshold-${String(op.method)}` : op.op;
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function iconButton(text: string, title: string, run: () => void, className = "mask-icon"): HTMLButtonElement {
  const b = el("button", className, text);
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.addEventListener("click", (event) => {
    event.stopPropagation();
    run();
  });
  return b;
}

export interface RecipeEditorHost {
  /** The recipe changed (a parameter is being dragged when `live`). */
  changed(recipe: MaskRecipe): void;
  /** Show this much of the recipe. */
  show(upto: Upto): void;
}

/** Where a step is: in section `section` (its method is step 0), or after combining (`-1`). */
interface StepAt {
  section: number;
  index: number;
}

export class RecipeEditor {
  readonly element = el("div", "mask-recipe");
  recipe: MaskRecipe;
  upto: Upto = "recipe";

  constructor(private readonly schema: MaskSchema, recipe: MaskRecipe, private readonly host: RecipeEditorHost) {
    this.recipe = clone(recipe);
    this.render();
  }

  step(kind: string): MaskStep | undefined {
    return this.schema.steps.find((s) => s.kind === kind);
  }

  set(recipe: MaskRecipe): void {
    this.recipe = clone(recipe);
    this.upto = "recipe";
    this.render();
    this.host.changed(this.recipe);
    this.host.show(this.upto);
  }

  /** The op a step position names. */
  private opAt(at: StepAt): MaskOp {
    if (at.section < 0) return this.recipe.refinements[at.index];
    const s = this.recipe.sections[at.section];
    return at.index === 0 ? s.generator : s.refinements[at.index - 1];
  }

  private setOp(at: StepAt, op: MaskOp): void {
    if (at.section < 0) this.recipe.refinements[at.index] = op;
    else if (at.index === 0) this.recipe.sections[at.section].generator = op;
    else this.recipe.sections[at.section].refinements[at.index - 1] = op;
  }

  private commit(): void {
    this.render();
    this.host.changed(this.recipe);
  }

  /** The threshold parameter of section `index`'s method, set from the histogram. */
  setThreshold(index: number, value: number, asPercentile: boolean): void {
    const section = this.recipe.sections[index];
    if (!section) return;
    const g = section.generator;
    if (g.op !== "threshold") return;
    if (asPercentile && g.method === "percentile") g.value = +value.toFixed(1);
    else {
      g.method = "fixed";
      g.value = +value.toPrecision(4);
    }
    this.commit();
  }

  render(): void {
    const r = this.recipe;
    const parts: HTMLElement[] = [];
    r.sections.forEach((section, i) => parts.push(this.sectionBox(section, i)));
    const add = el("div", "mask-row");
    add.append(iconButton("+ Section", "Add a section: another mask, combined with the others", () => {
      r.sections.push({ input: "magnitude", generator: clone(this.step("threshold-otsu")!.default), refinements: [] });
      this.commit();
    }, "mask-add"));
    if (r.sections.length > 1) {
      const combine = el("select");
      combine.title = "How the sections are combined: OR keeps a voxel any section keeps, AND only one every section keeps";
      for (const [value, label] of [["or", "Combined with OR (union)"], ["and", "Combined with AND (intersection)"]]) {
        const o = el("option", "", label);
        o.value = value;
        combine.append(o);
      }
      combine.value = r.combine;
      combine.addEventListener("change", () => {
        r.combine = combine.value as "or" | "and";
        this.commit();
      });
      add.prepend(combine);
    }
    parts.push(add);
    const after = el("div", "mask-section");
    const head = el("div", "mask-section-head");
    head.append(el("strong", "", "After combining"));
    after.append(head, this.stepList(r.refinements, -1));
    parts.push(after);
    this.element.replaceChildren(...parts);
  }

  private sectionBox(section: MaskSection, i: number): HTMLElement {
    const box = el("div", "mask-section");
    const head = el("div", "mask-section-head");
    head.append(el("strong", "", `Section ${i + 1}`));
    const input = el("select");
    input.title = "The image this section's method reads";
    for (const option of this.schema.inputs) {
      const o = el("option", "", option.label);
      o.value = option.value;
      o.title = option.help;
      input.append(o);
    }
    input.value = section.input;
    input.addEventListener("change", () => {
      section.input = input.value;
      this.commit();
    });
    head.append(input);
    if (this.recipe.sections.length > 1) {
      head.append(iconButton("×", "Remove this section", () => {
        this.recipe.sections.splice(i, 1);
        if (this.upto !== "recipe") this.upto = "recipe";
        this.commit();
        this.host.show(this.upto);
      }));
    }
    box.append(head, this.stepList([section.generator, ...section.refinements], i));
    return box;
  }

  private stepList(ops: MaskOp[], section: number): HTMLElement {
    const list = el("ol", "mask-steps");
    ops.forEach((op, index) => list.append(this.stepRow(op, { section, index }, ops.length)));
    const add = el("select", "mask-add-step");
    add.title = "Add a step";
    const first = el("option", "", "+ Add a step…");
    first.value = "";
    add.append(first);
    for (const step of this.schema.steps.filter((s) => !s.starts_section)) {
      const o = el("option", "", step.name);
      o.value = step.kind;
      o.title = step.help;
      add.append(o);
    }
    add.addEventListener("change", () => {
      const step = this.step(add.value);
      if (!step) return;
      const op = clone(step.default);
      if (section < 0) this.recipe.refinements.push(op);
      else this.recipe.sections[section].refinements.push(op);
      this.commit();
    });
    const item = el("li", "mask-step-add");
    item.append(add);
    list.append(item);
    return list;
  }

  private shownHere(at: StepAt): boolean {
    const u = this.upto;
    return u !== "recipe" && u.section.index === at.section && u.section.ops === at.index + 1;
  }

  private stepRow(op: MaskOp, at: StepAt, count: number): HTMLElement {
    const step = this.step(kindOf(op));
    const row = el("li", "mask-step");
    if (this.shownHere(at)) row.classList.add("shown");
    const head = el("div", "mask-step-head");
    const isMethod = at.section >= 0 && at.index === 0;
    if (isMethod) {
      const method = el("select", "mask-method");
      method.title = "The method that makes this section's mask";
      for (const s of this.schema.steps.filter((x) => x.starts_section)) {
        const o = el("option", "", s.name + (s.deep_learning ? " (deep learning)" : ""));
        o.value = s.kind;
        o.title = s.help;
        method.append(o);
      }
      method.value = kindOf(op);
      method.addEventListener("change", () => {
        this.setOp(at, clone(this.step(method.value)!.default));
        this.commit();
      });
      head.append(method);
    } else {
      const name = el("span", "mask-step-name", step?.name ?? op.op);
      name.title = step?.help ?? "";
      head.append(name);
    }
    const tools = el("span", "mask-step-tools");
    if (at.section >= 0) {
      tools.append(iconButton(this.shownHere(at) ? "◉" : "○", this.shownHere(at)
        ? "Showing the mask up to this step: click to show the whole recipe"
        : "Show the mask up to this step", () => {
        this.upto = this.shownHere(at) ? "recipe" : { section: { index: at.section, ops: at.index + 1 } };
        this.render();
        this.host.show(this.upto);
      }));
    }
    if (!isMethod) {
      const first = at.section >= 0 ? 1 : 0;
      const list = at.section < 0 ? this.recipe.refinements : this.recipe.sections[at.section].refinements;
      const k = at.index - first;
      tools.append(
        iconButton("↑", "Move up", () => { [list[k - 1], list[k]] = [list[k], list[k - 1]]; this.commit(); }),
        iconButton("↓", "Move down", () => { [list[k + 1], list[k]] = [list[k], list[k + 1]]; this.commit(); }),
        iconButton("×", "Remove this step", () => { list.splice(k, 1); this.commit(); }),
      );
      (tools.children[tools.children.length - 3] as HTMLButtonElement).disabled = at.index === first;
      (tools.children[tools.children.length - 2] as HTMLButtonElement).disabled = at.index === count - 1;
    }
    head.append(tools);
    row.append(head);
    const params = step?.params.filter((p) => !p.only_with || op[p.only_with] !== null) ?? [];
    if (params.length) {
      const grid = el("div", "mask-params");
      for (const param of params) grid.append(...this.paramControl(op, param, at));
      row.append(grid);
    }
    return row;
  }

  private paramControl(op: MaskOp, param: MaskParam, at: StepAt): HTMLElement[] {
    const label = el("label", "", param.label + (param.units ? ` (${param.units})` : ""));
    label.title = param.help;
    const set = (value: unknown, rerender: boolean) => {
      op[param.key] = value;
      this.setOp(at, op);
      if (rerender) this.render();
      this.host.changed(this.recipe);
    };
    if (param.type === "bool") {
      const box = el("input");
      box.type = "checkbox";
      box.checked = Boolean(op[param.key]);
      box.addEventListener("change", () => set(box.checked, false));
      return [label, box];
    }
    if (param.type === "enum") {
      const select = el("select");
      param.options?.forEach((o, i) => {
        const option = el("option", "", o.name);
        option.value = String(i);
        option.title = o.help;
        select.append(option);
      });
      select.value = String(Math.max(0, param.options?.findIndex((o) => JSON.stringify(o.value) === JSON.stringify(op[param.key])) ?? 0));
      select.addEventListener("change", () => set(param.options?.[Number(select.value)].value ?? null, true));
      return [label, select];
    }
    const int = param.type === "int";
    const value = op[param.key] ?? param.default;
    const number = el("input", "mask-number");
    number.type = "number";
    number.step = int ? "1" : "any";
    if (param.min !== undefined) number.min = String(param.min);
    if (param.max !== undefined) number.max = String(param.max);
    number.value = value === null || value === undefined ? "" : String(value);
    const parse = (text: string) => (int ? Math.round(Number(text)) : Number(text));
    number.addEventListener("change", () => {
      if (number.value === "" && param.optional) return set(null, false);
      if (!Number.isFinite(Number(number.value))) return;
      set(parse(number.value), false);
      if (slider) slider.value = number.value;
    });
    let slider: HTMLInputElement | undefined;
    const bounded = param.min !== undefined && param.max !== undefined;
    // Small counts (iterations, radii) and bounded values get a slider, for quick tuning.
    const sliderRange: [number, number] | undefined = bounded ? [param.min!, param.max!]
      : int && /iterations|radius/.test(param.key) ? [1, 8] : undefined;
    if (sliderRange) {
      slider = el("input", "mask-slider");
      slider.type = "range";
      slider.min = String(sliderRange[0]);
      slider.max = String(sliderRange[1]);
      slider.step = int ? "1" : String((sliderRange[1] - sliderRange[0]) / 200);
      slider.value = number.value || String(param.default ?? sliderRange[0]);
      slider.dataset.param = param.key;
      slider.addEventListener("input", () => {
        number.value = slider!.value;
        set(parse(slider!.value), false);
      });
      const wrap = el("span", "mask-param-value");
      wrap.append(slider, number);
      return [label, wrap];
    }
    return [label, number];
  }
}
