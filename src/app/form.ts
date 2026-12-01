import { buildArgv, type Descriptor, type Input, type Values } from "../container/descriptor.ts";

const descriptors = import.meta.glob<Descriptor>("../tools/*.json", { eager: true, import: "default" });

/** Descriptors by the Neurodesk tool they describe. */
export const toolForms = new Map(Object.values(descriptors).map((descriptor) => [descriptor["container-image"].image, descriptor]));

function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

export interface ToolForm {
  element: HTMLElement;
  /** Refreshes the file choices from the workspace. */
  setFiles(files: string[]): void;
  /** The argv for the current values; throws if they are incomplete. */
  argv(): string[];
}

/** A form for `descriptor` whose fields come from its inputs. */
export function toolForm(descriptor: Descriptor, onChange: () => void): ToolForm {
  const values: Values = {};
  const fileSelects = new Map<string, HTMLSelectElement>();
  const element = document.createElement("div");
  element.className = "tool-form";
  const description = document.createElement("p");
  description.className = "muted";
  description.textContent = descriptor.description;
  const command = document.createElement("code");
  command.className = "command";

  const update = () => {
    try {
      command.textContent = buildArgv(descriptor, values).map(quote).join(" ");
      command.classList.remove("invalid");
    } catch (error) {
      command.textContent = error instanceof Error ? error.message : String(error);
      command.classList.add("invalid");
    }
    onChange();
  };

  const field = (input: Input) => {
    const wrapper = document.createElement("div");
    wrapper.className = "field";
    const label = document.createElement("label");
    label.textContent = input.name + (input.optional ? " (optional)" : "");
    label.htmlFor = `input-${input.id}`;
    wrapper.append(label);
    if (input.description) {
      const hint = document.createElement("small");
      hint.textContent = input.description;
      wrapper.append(hint);
    }
    if (input.type === "File" || input["value-choices"]) {
      const select = document.createElement("select");
      select.id = `input-${input.id}`;
      if (input.type === "File") {
        fileSelects.set(input.id, select);
      } else {
        for (const choice of [...(input.optional ? [""] : []), ...input["value-choices"]!]) {
          select.add(new Option(choice === "" ? "default" : String(choice), String(choice)));
        }
        select.value = String(input["default-value"] ?? "");
      }
      values[input.id] = select.value;
      select.addEventListener("change", () => { values[input.id] = select.value; update(); });
      wrapper.append(select);
    } else if (input.type === "Flag") {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.id = `input-${input.id}`;
      box.checked = input["default-value"] === true;
      values[input.id] = box.checked;
      box.addEventListener("change", () => { values[input.id] = box.checked; update(); });
      wrapper.append(box);
    } else {
      const text = document.createElement("input");
      text.id = `input-${input.id}`;
      text.type = input.type === "Number" ? "number" : "text";
      text.spellcheck = false;
      text.value = String(input["default-value"] ?? "");
      values[input.id] = text.value;
      text.addEventListener("input", () => { values[input.id] = text.value; update(); });
      wrapper.append(text);
      const presets = descriptor.custom?.neurodesk?.presets?.[input.id];
      if (presets) {
        const chips = document.createElement("div");
        chips.className = "chips";
        for (const preset of presets) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.textContent = preset.label;
          chip.title = preset.value;
          chip.addEventListener("click", () => {
            text.value = preset.value;
            values[input.id] = preset.value;
            update();
          });
          chips.append(chip);
        }
        wrapper.append(chips);
      }
    }
    return wrapper;
  };

  element.append(description, ...descriptor.inputs.map(field), command);
  update();

  return {
    element,
    setFiles(files) {
      const accepted = (input: Input) => files.filter((file) => !input.accept || input.accept.some((suffix) => file.endsWith(suffix)));
      for (const [id, select] of fileSelects) {
        const input = descriptor.inputs.find((candidate) => candidate.id === id)!;
        const choices = accepted(input);
        const current = String(values[id] ?? "");
        select.replaceChildren(new Option(choices.length ? "Choose a file…" : "Add a matching file to the workspace", ""),
          ...choices.map((file) => new Option(file, file)));
        select.value = choices.includes(current) ? current : choices[0] ?? "";
        values[id] = select.value;
      }
      update();
    },
    argv: () => buildArgv(descriptor, values),
  };
}
