/**
 * Parameter-field DOM renderer for individual Boutiques inputs inside the
 * Neurodesk Visual Pipeline Builder.
 */

import type { BridgeResolvedOutput, BridgeToolInput } from "./bridge.ts";
import type { PipelineStep } from "./pipeline-compile.ts";

export interface PipelineUpstreamOutputRef {
  stepIdx: number;
  stepId: string;
  stepName: string;
  output: BridgeResolvedOutput;
}

export interface PipelineWorkspaceItem {
  path: string;
  dir: boolean;
  size?: number;
  mounted?: boolean;
}

export function renderPipelineStepInput(opts: {
  step: PipelineStep;
  inp: BridgeToolInput;
  upstreamPool: readonly PipelineUpstreamOutputRef[];
  workspaceItems: readonly PipelineWorkspaceItem[];
  disabled: boolean;
  btnCss: string;
  fieldCss: string;
  onChange: () => void;
}): HTMLDivElement {
  const { step, inp, upstreamPool, workspaceItems, disabled, btnCss, fieldCss, onChange } = opts;

  const box = document.createElement("div");
  box.style.cssText = "display:flex;flex-direction:column;gap:3px;";
  const label = document.createElement("label");
  label.style.cssText = "font-size:11px;font-weight:600;";
  label.textContent = inp.optional ? `${inp.name} (optional)` : inp.name;
  box.append(label);

  if (inp.type === "Flag") {
    const wrap = document.createElement("label");
    wrap.style.cssText = "display:inline-flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(step.values[inp.id]);
    cb.disabled = disabled;
    cb.addEventListener("change", () => {
      step.values[inp.id] = cb.checked;
      onChange();
    });
    wrap.append(cb, document.createTextNode(inp["command-line-flag"] || inp.name));
    box.append(wrap);
    return box;
  }

  if (inp.type === "File" && inp.list) {
    const currentList: string[] = Array.isArray(step.values[inp.id])
      ? [...(step.values[inp.id] as readonly string[])]
      : [];
    step.values[inp.id] = currentList;
    const compatFiles = workspaceItems.filter((item) => {
      if (!inp.accept?.length) return true;
      return !item.dir && inp.accept.some((ext) => item.path.toLowerCase().endsWith(ext.toLowerCase()));
    });
    const compatUpstream = upstreamPool.filter((u) => {
      if (!inp.accept?.length) return true;
      return inp.accept.some((ext) => u.output.path.toLowerCase().endsWith(ext.toLowerCase()));
    });
    const addRow = document.createElement("div");
    addRow.style.cssText = "display:flex;gap:4px;";
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", `${step.stepId} ${inp.name}`);
    sel.style.cssText = `${fieldCss}flex:1;`;
    sel.disabled = disabled;
    sel.append(new Option("— Add file or step output —", ""));
    if (compatUpstream.length) {
      const og = document.createElement("optgroup");
      og.label = "From earlier step";
      for (const u of compatUpstream) {
        og.append(new Option(`Step ${u.stepIdx + 1} (${u.stepName}): ${u.output.name}`, `bind:${u.stepId}:${u.output.id}`));
      }
      sel.append(og);
    }
    if (compatFiles.length) {
      const og = document.createElement("optgroup");
      og.label = "Workspace /data";
      for (const f of compatFiles) {
        og.append(new Option(f.path, `file:${f.path}`));
      }
      sel.append(og);
    }
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.textContent = "+";
    addBtn.disabled = disabled;
    addBtn.style.cssText = btnCss;
    addBtn.addEventListener("click", () => {
      if (!sel.value) return;
      const nextIdx = currentList.length;
      if (sel.value.startsWith("bind:")) {
        const [, fromStepId, outputId] = sel.value.split(":");
        currentList.push("");
        step.bindings[`${inp.id}[${nextIdx}]`] = { fromStepId, outputId };
      } else {
        currentList.push(sel.value.slice(5));
      }
      step.values[inp.id] = [...currentList];
      onChange();
    });
    addRow.append(sel, addBtn);
    box.append(addRow);
    for (let idx = 0; idx < currentList.length; idx++) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;gap:4px;font-size:11px;margin-top:2px;";
      const slotBind = step.bindings[`${inp.id}[${idx}]`];
      const sp = document.createElement("span");
      sp.style.cssText = "flex:1;font-family:var(--jp-code-font-family);word-break:break-all;";
      sp.textContent = slotBind
        ? `${idx + 1}. ← ${slotBind.fromStepId}.${slotBind.outputId}`
        : `${idx + 1}. ${currentList[idx]}`;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.textContent = "×";
      rm.disabled = disabled;
      rm.style.cssText = "padding:0 4px;cursor:pointer;font-size:11px;";
      rm.addEventListener("click", () => {
        currentList.splice(idx, 1);
        // Re-index any slot bindings for this list input after removal.
        const oldLen = currentList.length + 1;
        for (let j = idx; j < oldLen - 1; j++) {
          const nextB = step.bindings[`${inp.id}[${j + 1}]`];
          if (nextB) step.bindings[`${inp.id}[${j}]`] = nextB;
          else delete step.bindings[`${inp.id}[${j}]`];
        }
        delete step.bindings[`${inp.id}[${oldLen - 1}]`];
        step.values[inp.id] = [...currentList];
        onChange();
      });
      row.append(sp, rm);
      box.append(row);
    }
    return box;
  }

  if (inp.type === "File") {
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", `${step.stepId} ${inp.name}`);
    sel.style.cssText = fieldCss;
    sel.disabled = disabled;

    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = inp.optional ? "— None (optional) —" : "— Choose input —";
    sel.append(blank);

    const compatUpstream = upstreamPool.filter((u) => {
      if (!inp.accept?.length) return true;
      return inp.accept.some((ext) => u.output.path.toLowerCase().endsWith(ext.toLowerCase()));
    });
    if (compatUpstream.length) {
      const grp = document.createElement("optgroup");
      grp.label = "Upstream step outputs";
      for (const u of compatUpstream) {
        const opt = document.createElement("option");
        opt.value = `step:${u.stepId}:${u.output.id}`;
        opt.textContent = `Step ${u.stepIdx + 1} (${u.stepName}) → ${u.output.path}`;
        grp.append(opt);
      }
      sel.append(grp);
    }

    const compatFiles = workspaceItems.filter((item) => {
      if (!inp.accept?.length) return true;
      return !item.dir && inp.accept.some((ext) => item.path.toLowerCase().endsWith(ext.toLowerCase()));
    });
    if (compatFiles.length) {
      const grp = document.createElement("optgroup");
      grp.label = "/data files";
      for (const f of compatFiles) {
        const opt = document.createElement("option");
        opt.value = `file:${f.path}`;
        opt.textContent = f.dir ? `${f.path}/` : f.path;
        grp.append(opt);
      }
      sel.append(grp);
    }

    const binding = step.bindings[inp.id];
    if (binding) {
      const want = `step:${binding.fromStepId}:${binding.outputId}`;
      sel.value = want;
    } else if (typeof step.values[inp.id] === "string" && step.values[inp.id]) {
      const want = `file:${String(step.values[inp.id])}`;
      if ([...sel.options].some((o) => o.value === want)) sel.value = want;
    }

    const textInput = document.createElement("input");
    textInput.type = "text";
    textInput.placeholder = "or /data relative path…";
    textInput.style.cssText = fieldCss;
    textInput.disabled = disabled;
    textInput.value = binding ? "" : String(step.values[inp.id] ?? "");

    sel.addEventListener("change", () => {
      const v = sel.value;
      if (v.startsWith("step:")) {
        const [, fromStepId, outputId] = v.split(":");
        step.bindings[inp.id] = { fromStepId, outputId };
        delete step.values[inp.id];
      } else if (v.startsWith("file:")) {
        delete step.bindings[inp.id];
        step.values[inp.id] = v.slice(5);
      } else {
        delete step.bindings[inp.id];
        delete step.values[inp.id];
      }
      onChange();
    });

    textInput.addEventListener("change", () => {
      const trimmed = textInput.value.trim();
      delete step.bindings[inp.id];
      step.values[inp.id] = trimmed || undefined;
      onChange();
    });

    box.append(sel, textInput);
    return box;
  }

  if (inp["value-choices"]?.length) {
    const sel = document.createElement("select");
    sel.style.cssText = fieldCss;
    sel.disabled = disabled;
    if (inp.optional) sel.append(new Option("(default)", ""));
    for (const ch of inp["value-choices"]) {
      const opt = new Option(String(ch), String(ch));
      if (String(step.values[inp.id] ?? "") === String(ch)) opt.selected = true;
      sel.append(opt);
    }
    sel.addEventListener("change", () => {
      step.values[inp.id] = sel.value || undefined;
      onChange();
    });
    box.append(sel);
    return box;
  }

  const input = document.createElement("input");
  input.type = inp.type === "Number" ? "number" : "text";
  if (inp.type === "Number") input.step = "any";
  input.style.cssText = fieldCss;
  input.disabled = disabled;
  input.value = step.values[inp.id] !== undefined ? String(step.values[inp.id]) : "";
  input.addEventListener("change", () => {
    const raw = input.value.trim();
    step.values[inp.id] = raw === "" ? undefined : inp.type === "Number" ? Number(raw) : raw;
    onChange();
  });
  box.append(input);
  return box;
}
