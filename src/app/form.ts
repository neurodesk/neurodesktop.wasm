import { buildArgv, descriptorId, type Descriptor, type Input, type Values } from "../container/descriptor.ts";
import { TOOL_DESCRIPTORS_BY_IMAGE } from "../tools/registry.ts";

/** Descriptors grouped by the Neurodesk container image they run in. */
export const toolForms = TOOL_DESCRIPTORS_BY_IMAGE;

function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

export interface ToolForm {
  readonly descriptor: Descriptor;
  element: HTMLElement;
  /** Refreshes the file choices from the workspace. */
  setFiles(files: string[]): void;
  /** The argv for the current values; throws if they are incomplete. */
  argv(): string[];
}

/** A form for `descriptor` whose fields come from its inputs. */
export function toolForm(descriptor: Descriptor, onChange: () => void): ToolForm {
  const scope = descriptorId(descriptor);
  const values: Values = {};
  const fileSelects = new Map<string, HTMLSelectElement>();
  const fileListRefreshers = new Map<string, (choices: string[]) => void>();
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
    const fieldDomId = `input-${scope}-${input.id}`;
    const wrapper = document.createElement("div");
    wrapper.className = "field";
    const label = document.createElement("label");
    label.textContent = input.name + (input.optional ? " (optional)" : "");
    label.htmlFor = fieldDomId;
    wrapper.append(label);
    if (input.description) {
      const hint = document.createElement("small");
      hint.textContent = input.description;
      wrapper.append(hint);
    }
    if (input.type === "File" && input.list) {
      const listVal: string[] = [];
      values[input.id] = listVal;
      const pickerRow = document.createElement("div");
      pickerRow.style.cssText = "display:flex;gap:6px;align-items:center;";
      const select = document.createElement("select");
      select.id = fieldDomId;
      select.style.flex = "1";
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.textContent = "+ Add";
      const listEl = document.createElement("div");
      listEl.style.cssText = "display:flex;flex-direction:column;gap:4px;margin-top:4px;";

      const renderList = () => {
        listEl.replaceChildren();
        for (let i = 0; i < listVal.length; i++) {
          const itemRow = document.createElement("div");
          itemRow.style.cssText = "display:flex;align-items:center;gap:6px;font-size:12px;";
          const nameSpan = document.createElement("span");
          nameSpan.style.cssText = "flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
          nameSpan.textContent = `${i + 1}. ${listVal[i]}`;
          const upBtn = document.createElement("button");
          upBtn.type = "button";
          upBtn.textContent = "↑";
          upBtn.disabled = i === 0;
          upBtn.addEventListener("click", () => {
            if (i <= 0) return;
            [listVal[i - 1], listVal[i]] = [listVal[i], listVal[i - 1]];
            renderList();
            update();
          });
          const downBtn = document.createElement("button");
          downBtn.type = "button";
          downBtn.textContent = "↓";
          downBtn.disabled = i === listVal.length - 1;
          downBtn.addEventListener("click", () => {
            if (i >= listVal.length - 1) return;
            [listVal[i], listVal[i + 1]] = [listVal[i + 1], listVal[i]];
            renderList();
            update();
          });
          const rmBtn = document.createElement("button");
          rmBtn.type = "button";
          rmBtn.textContent = "×";
          rmBtn.addEventListener("click", () => {
            listVal.splice(i, 1);
            renderList();
            update();
          });
          itemRow.append(nameSpan, upBtn, downBtn, rmBtn);
          listEl.append(itemRow);
        }
      };

      addBtn.addEventListener("click", () => {
        if (!select.value) return;
        listVal.push(select.value);
        renderList();
        update();
      });

      fileListRefreshers.set(input.id, (choices) => {
        const prev = select.value;
        const placeholder = choices.length ? "Choose file to add…" : "Add matching files to the workspace";
        select.replaceChildren(new Option(placeholder, ""), ...choices.map((f) => new Option(f, f)));
        select.value = choices.includes(prev) ? prev : (choices[0] ?? "");
        renderList();
      });

      pickerRow.append(select, addBtn);
      wrapper.append(pickerRow, listEl);
    } else if (input.type === "File" || input["value-choices"]) {
      const select = document.createElement("select");
      select.id = fieldDomId;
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
      box.id = fieldDomId;
      box.checked = input["default-value"] === true;
      values[input.id] = box.checked;
      box.addEventListener("change", () => { values[input.id] = box.checked; update(); });
      wrapper.append(box);
    } else {
      const text = document.createElement("input");
      text.id = fieldDomId;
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
    descriptor,
    element,
    setFiles(files) {
      const accepted = (input: Input) => files.filter((file) => !input.accept || input.accept.some((suffix) => file.endsWith(suffix)));
      for (const [id, refresh] of fileListRefreshers) {
        const input = descriptor.inputs.find((candidate) => candidate.id === id)!;
        refresh(accepted(input));
      }
      for (const [id, select] of fileSelects) {
        const input = descriptor.inputs.find((candidate) => candidate.id === id)!;
        const choices = accepted(input);
        const current = String(values[id] ?? "");
        const placeholder = input.optional
          ? "None (optional)"
          : (choices.length ? "Choose a file…" : "Add a matching file to the workspace");
        select.replaceChildren(new Option(placeholder, ""), ...choices.map((file) => new Option(file, file)));
        // Never auto-select a file for optional File inputs (e.g. masks), so they stay unset unless chosen.
        if (choices.includes(current)) {
          select.value = current;
        } else if (!input.optional && choices.length > 0) {
          select.value = choices[0];
        } else {
          select.value = "";
        }
        values[id] = select.value;
      }
      update();
    },
    argv: () => buildArgv(descriptor, values),
  };
}
