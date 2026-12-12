import type { JupyterFrontEnd } from "@jupyterlab/application";
import { showErrorMessage } from "@jupyterlab/apputils";
import {
  errorMessage,
  getBridge,
  type BridgeToolDescriptor,
} from "./bridge.ts";
import {
  type BatchOutputTarget,
  type CompiledBatchPlan,
} from "./pipeline-batch.ts";
import {
  computePipelineResumePlan,
  type CompiledStep,
  type PipelineResumePlan,
  type PipelineStep,
} from "./pipeline-compile.ts";
export { computePipelineResumePlan, type PipelineResumePlan };
import {
  parseAndValidatePipelineDraft,
  serializePipelineDraft,
} from "./pipeline-schema.ts";
import type {
  ProvenanceBatchConfig,
  ProvenanceBatchOutcome,
  ProvenanceRunSnapshot,
  ProvenanceStepRecord,
} from "./provenance.ts";

export type BatchItemStatus = {
  state: "pending" | "running" | "skipped" | "done" | "failed" | "cancelled";
  detail?: string;
};

export interface PipelineBatchPanelElements {
  batchToggle: HTMLInputElement;
  batchBody: HTMLDivElement;
  batchRootSelect: HTMLSelectElement;
  batchGlobInput: HTMLInputElement;
  batchDerivInput: HTMLInputElement;
  batchSkipExisting: HTMLInputElement;
  batchSummaryEl: HTMLDivElement;
  batchTableEl: HTMLDivElement;
  batchQcBtn: HTMLButtonElement;
  runBtn: HTMLButtonElement;
}

export interface PipelineRunnerContext {
  app: JupyterFrontEnd;
  descriptors: readonly BridgeToolDescriptor[];
  getSteps: () => PipelineStep[];
  getName: () => string;
  isBatchMode: () => boolean;
  isRunning: () => boolean;
  setRunning: (v: boolean) => void;
  isAbortRequested: () => boolean;
  setAbortRequested: (v: boolean) => void;
  setCancelCurrent: (cancel: (() => void) | undefined) => void;
  setLastBatchDerivRoot: (root: string) => void;
  setLastRunProvenance: (snap: ProvenanceRunSnapshot) => void;
  getLastRunProvenance?: () => ProvenanceRunSnapshot | undefined;
  batchStatusByItem: Map<string, BatchItemStatus>;
  batchRootSelect: HTMLSelectElement;
  batchGlobInput: HTMLInputElement;
  batchSkipExisting: HTMLInputElement;
  logEl: HTMLPreElement;
  runBtn: HTMLButtonElement;
  resumeBtn?: HTMLButtonElement;
  cancelBtn: HTMLButtonElement;
  exportBtn: HTMLButtonElement;
  compileSingle: () => { compiled: CompiledStep[]; globalErrors: string[] };
  compileBatch: (liveMountedRoots?: Set<string>) => CompiledBatchPlan;
  appendLog: (chunk: string) => void;
  render: () => void;
  refreshWorkspaceFiles: () => Promise<void>;
}

export function renderPipelineBatchPanel(
  els: PipelineBatchPanelElements,
  state: {
    batchMode: boolean;
    running: boolean;
    lastBatchDerivRoot: string;
    batchStatusByItem: ReadonlyMap<string, BatchItemStatus>;
  },
  plan: CompiledBatchPlan | undefined,
): void {
  els.batchToggle.checked = state.batchMode;
  els.batchToggle.disabled = state.running;
  els.batchBody.style.display = state.batchMode ? "flex" : "none";
  els.batchRootSelect.disabled = state.running;
  els.batchGlobInput.disabled = state.running;
  els.batchDerivInput.disabled = state.running;
  els.batchSkipExisting.disabled = state.running;
  els.runBtn.textContent = state.batchMode ? "Run BIDS Batch" : "Run Pipeline";

  if (!state.batchMode || !plan) {
    els.batchQcBtn.hidden = !state.lastBatchDerivRoot;
    return;
  }

  const doneCount = [...state.batchStatusByItem.values()].filter(
    (s) => s.state === "done" || s.state === "skipped",
  ).length;
  const failCount = [...state.batchStatusByItem.values()].filter((s) => s.state === "failed").length;
  els.batchQcBtn.hidden = !(state.lastBatchDerivRoot || doneCount > 0);

  const statusBits = [`${plan.items.length} matched file(s)`];
  if (doneCount) statusBits.push(`${doneCount} complete/skipped`);
  if (failCount) statusBits.push(`${failCount} failed`);
  if (plan.errors.length) statusBits.push(`${plan.errors.length} plan error(s)`);
  els.batchSummaryEl.textContent = statusBits.join(" · ");

  els.batchTableEl.replaceChildren();
  if (!plan.items.length) {
    const empty = document.createElement("div");
    empty.style.cssText = "padding:6px 8px;color:var(--jp-ui-font-color2);";
    empty.textContent = `No files matched "${plan.pattern}" under /data${plan.rootDir ? `/${plan.rootDir}` : ""}.`;
    els.batchTableEl.append(empty);
    return;
  }

  for (const itemPlan of plan.items) {
    const st = state.batchStatusByItem.get(itemPlan.item.id) ?? { state: "pending" as const };
    const row = document.createElement("div");
    row.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-bottom:1px solid var(--jp-border-color3, var(--jp-border-color2));";
    const left = document.createElement("span");
    left.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    left.title = `${itemPlan.item.path} → ${itemPlan.allOutputPaths.join(", ")}`;
    left.textContent = itemPlan.item.relPath;

    const right = document.createElement("span");
    const color =
      st.state === "done"
        ? "#2e7d32"
        : st.state === "skipped"
          ? "#5c6bc0"
          : st.state === "failed"
            ? "#c62828"
            : st.state === "running"
              ? "var(--jp-brand-color1)"
              : "var(--jp-ui-font-color2)";
    right.style.cssText = `flex-shrink:0;font-weight:600;color:${color};`;
    right.textContent = st.detail ? `${st.state} (${st.detail})` : st.state;
    row.append(left, right);
    els.batchTableEl.append(row);
  }
}

async function dirHasNonEmptyFile(dirPath: string, depth = 0): Promise<boolean> {
  if (depth > 8) return false;
  const bridge = getBridge();
  let entries;
  try {
    entries = await bridge.list(dirPath);
  } catch {
    return false;
  }
  for (const e of entries) {
    if (e.symlink) continue;
    if (e.dir) {
      if (await dirHasNonEmptyFile(e.path, depth + 1)) return true;
    } else if ((e.size ?? 0) > 0) {
      return true;
    }
  }
  return false;
}

async function allNonEmptyOutputsExist(outputs: BatchOutputTarget[]): Promise<boolean> {
  if (!outputs.length) return false;
  const bridge = getBridge();
  for (const out of outputs) {
    try {
      const st = await bridge.stat(out.path);
      if (st.symlink) return false;
      if (out.kind === "dir") {
        if (!st.dir) return false;
        if (!(await dirHasNonEmptyFile(out.path))) return false;
      } else {
        if (st.dir || st.size <= 0) return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function boundedDiagnostics(
  bridge: ReturnType<typeof getBridge>,
  timeoutMs = 2000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      bridge.diagnostics().catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function executeSinglePipeline(
  ctx: PipelineRunnerContext,
  opts?: { resumeFromFailed?: boolean },
): Promise<void> {
  if (ctx.isRunning()) return;
  if (ctx.isBatchMode()) {
    await executeBatchPipeline(ctx);
    return;
  }
  const { compiled, globalErrors } = ctx.compileSingle();
  const allErrors = [...globalErrors, ...compiled.flatMap((c, i) => c.errors.map((e) => `Step ${i + 1}: ${e}`))];
  if (allErrors.length) {
    void showErrorMessage("Pipeline Validation Error", allErrors.join("\n"));
    return;
  }

  const descById = new Map<string, BridgeToolDescriptor>(ctx.descriptors.map((d) => [d.id ?? d.name, d]));
  let frozenDraft: ReturnType<typeof parseAndValidatePipelineDraft>;
  try {
    frozenDraft = parseAndValidatePipelineDraft(
      serializePipelineDraft(ctx.getName(), ctx.getSteps()),
      descById,
    );
  } catch (err) {
    void showErrorMessage("Pipeline Validation Error", errorMessage(err));
    return;
  }

  let startIndex = 0;
  const runSteps: ProvenanceStepRecord[] = [];
  const producedNiftis: string[] = [];
  const bridge = getBridge();
  let runStartedAt = new Date().toISOString();
  let startedExecution = false;

  // Reserve the run lock BEFORE any UI update or async preflight and enter `try` immediately
  // so no throw (including in `ctx.render()` or provenance finalization) can leave the lock held.
  ctx.setRunning(true);
  try {
    ctx.setAbortRequested(false);
    ctx.runBtn.disabled = true;
    if (ctx.resumeBtn) ctx.resumeBtn.disabled = true;
    ctx.exportBtn.disabled = true;
    ctx.render();

    if (opts?.resumeFromFailed) {
      const plan = computePipelineResumePlan(compiled);
      if (!plan.canResume) {
        void showErrorMessage("Cannot Resume Pipeline", "No failed or cancelled step after a completed step to resume from.");
        return;
      }
      let outputsOk = true;
      if (plan.requiredPriorOutputs.length > 0) {
        try {
          outputsOk = await allNonEmptyOutputsExist(plan.requiredPriorOutputs);
        } catch {
          outputsOk = false;
        }
      }
      if (!outputsOk) {
        void showErrorMessage(
          "Cannot Resume Pipeline",
          "One or more outputs from earlier completed steps are missing from /data. Re-run the full pipeline from Step 1.",
        );
        return;
      }
      startIndex = plan.startIndex;
      // Preserve genuine execution-time provenance records for prior completed steps (preferring
      // the step's own recorded snapshot, then lastRunProvenance). Only if neither exists, mark
      // a reconstructed record honestly without fabricating execution timestamps.
      const prevSteps = ctx.getLastRunProvenance?.()?.steps ?? [];
      const prevById = new Map(prevSteps.map((s) => [s.stepId, s]));
      for (let i = 0; i < startIndex; i++) {
        const item = compiled[i];
        const priorRec = item.step.lastProvenanceRecord ?? prevById.get(item.step.stepId);
        if (priorRec) {
          runSteps.push(priorRec);
        } else {
          const declaredOuts = item.outputs
            .filter((o) => o.kind !== "stdout" && o.path)
            .map((o) => o.path!.replace(/^\/+|\/+$/g, ""));
          runSteps.push({
            stepId: item.step.stepId,
            descriptorId: item.step.descriptorId,
            toolName: item.descriptor.name,
            image: item.descriptor["container-image"].image,
            argv: [...item.argv],
            build: item.step.lastBuild,
            source: item.step.lastSource,
            viaWasm: item.step.lastViaWasm,
            exitCode: 0,
            outputs: declaredOuts,
            startedAt: "",
            finishedAt: "",
            reconstructed: true,
          });
        }
        for (const out of item.outputs) {
          if (out.kind === "nifti" && out.path) producedNiftis.push(out.path.replace(/^\/+|\/+$/g, ""));
        }
      }
    }

    startedExecution = true;
    ctx.cancelBtn.hidden = false;
    for (let i = startIndex; i < compiled.length; i++) {
      compiled[i].step.status = "idle";
      compiled[i].step.lastProvenanceRecord = undefined;
    }
    if (startIndex > 0) {
      ctx.appendLog(`\n--- Resuming pipeline from Step ${startIndex + 1}/${compiled.length} (keeping ${startIndex} completed step(s)) ---\n`);
    } else {
      ctx.logEl.textContent = `Running ${compiled.length}-step pipeline…\n`;
    }
    ctx.render();

    runStartedAt = new Date().toISOString();

    for (let i = startIndex; i < compiled.length; i++) {
      if (ctx.isAbortRequested()) {
        compiled[i].step.status = "cancelled";
        break;
      }
      const item = compiled[i];
      item.step.status = "running";
      ctx.render();
      const stepT0 = performance.now();
      ctx.appendLog(`\n=== Step ${i + 1}/${compiled.length}: ${item.descriptor.name} ===\n`);

      const stepStartedAt = new Date().toISOString();
      const res = await bridge.runToolDescriptor(
        item.step.descriptorId,
        item.effectiveValues,
        (chunk) => ctx.appendLog(chunk),
        (cancel) => ctx.setCancelCurrent(cancel),
      );
      const stepFinishedAt = new Date().toISOString();
      const elapsedSec = ((performance.now() - stepT0) / 1000).toFixed(1);
      item.step.lastBuild = res.build;
      item.step.lastViaWasm = res.viaWasm;
      item.step.lastSource = res.source;
      const stepRecord: ProvenanceStepRecord = {
        stepId: item.step.stepId,
        descriptorId: item.step.descriptorId,
        toolName: item.descriptor.name,
        image: item.descriptor["container-image"].image,
        argv: [...res.argv],
        build: res.build,
        source: res.source,
        viaWasm: res.viaWasm,
        exitCode: res.exitCode,
        outputs: [...res.outputs],
        startedAt: stepStartedAt,
        finishedAt: stepFinishedAt,
      };
      runSteps.push(stepRecord);

      if (res.aborted || ctx.isAbortRequested()) {
        item.step.status = "cancelled";
        ctx.appendLog(`\nStep ${i + 1} cancelled (${elapsedSec}s).\n`);
        break;
      }
      if (res.exitCode !== 0) {
        item.step.status = "error";
        ctx.appendLog(`\nStep ${i + 1} failed with exit code ${res.exitCode} (${elapsedSec}s). Click "Resume from Failed Step" after fixing inputs.\n`);
        break;
      }

      const producedSet = new Set(res.outputs);
      const missingOutputs: string[] = [];
      for (const out of item.outputs) {
        if (out.kind === "stdout" || !out.path) continue;
        const cleanOut = out.path.replace(/^\/+|\/+$/g, "");
        if (producedSet.has(cleanOut)) {
          if (out.kind === "nifti") producedNiftis.push(cleanOut);
        } else {
          missingOutputs.push(cleanOut);
        }
      }
      if (missingOutputs.length) {
        item.step.status = "error";
        ctx.appendLog(`\nStep ${i + 1} exited 0 (${elapsedSec}s) but did not produce expected output(s): ${missingOutputs.join(", ")}\n`);
        break;
      }

      item.step.status = "done";
      item.step.lastProvenanceRecord = stepRecord;
      ctx.appendLog(`\nStep ${i + 1} completed in ${elapsedSec}s (${res.viaWasm ? "WebAssembly" : (res.build ?? item.descriptor["container-image"].image)}).\n`);
    }

    await ctx.app.commands.execute("filebrowser:refresh").catch(() => {});
    await ctx.refreshWorkspaceFiles();

    const lastNifti = producedNiftis.at(-1);
    if (lastNifti && compiled.every((c) => c.step.status === "done")) {
      ctx.appendLog(`\nPipeline finished. Opening ${lastNifti} in NiiVue…\n`);
      await ctx.app.commands.execute("docmanager:open", { path: lastNifti, factory: "NiiVue" });
    }
  } catch (err) {
    const isAbort = ctx.isAbortRequested() || (err instanceof DOMException && err.name === "AbortError");
    for (const c of compiled) {
      if (c.step.status === "running") c.step.status = isAbort ? "cancelled" : "error";
    }
    if (isAbort) {
      ctx.appendLog("\nPipeline cancelled.\n");
    } else {
      ctx.appendLog(`\nPipeline error: ${errorMessage(err)}\n`);
      void showErrorMessage("Pipeline Error", errorMessage(err));
    }
  } finally {
    if (startedExecution) {
      try {
        const diag = await boundedDiagnostics(bridge);
        ctx.setLastRunProvenance({
          runId: `run-${Date.now().toString(36)}`,
          name: frozenDraft.name,
          startedAt: runStartedAt,
          finishedAt: new Date().toISOString(),
          appVersion: diag?.appVersion ?? "1.0.0",
          cvmfs: diag?.cvmfs ?? { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
          pipelineDraft: frozenDraft,
          runMode: "single",
          steps: runSteps,
        });
      } catch (provErr) {
        try {
          ctx.appendLog(`\n[provenance warning] Failed to record run provenance: ${errorMessage(provErr)}\n`);
        } catch {
          // Never allow provenance finalization failures to skip releasing the run lock.
        }
      }
    }
    ctx.setRunning(false);
    ctx.setCancelCurrent(undefined);
    ctx.cancelBtn.hidden = true;
    ctx.runBtn.disabled = false;
    if (ctx.resumeBtn) ctx.resumeBtn.disabled = false;
    ctx.exportBtn.disabled = false;
    try {
      ctx.render();
    } catch {
      // Lock and buttons are already restored even if UI render throws.
    }
  }
}

export async function executeBatchPipeline(ctx: PipelineRunnerContext): Promise<void> {
  if (ctx.isRunning()) return;
  ctx.setRunning(true);
  ctx.runBtn.disabled = true;
  ctx.exportBtn.disabled = true;
  const bridge = getBridge();
  let plan: CompiledBatchPlan;
  let batchFrozenDraft: ReturnType<typeof parseAndValidatePipelineDraft>;
  let skipExisting: boolean;
  let frozenBatchConfig: ProvenanceBatchConfig;
  try {
    const liveRootEntries = await bridge.list("").catch(() => []);
    const liveMountedRoots = new Set(
      liveRootEntries.filter((e) => e.mounted && !e.path.includes("/")).map((e) => e.name),
    );
    plan = ctx.compileBatch(liveMountedRoots);
    if (plan.errors.length) {
      void showErrorMessage("BIDS Batch Plan Error", plan.errors.join("\n"));
      ctx.setRunning(false);
      ctx.runBtn.disabled = false;
      ctx.exportBtn.disabled = false;
      return;
    }
    skipExisting = ctx.batchSkipExisting.checked;
    frozenBatchConfig = {
      root: ctx.batchRootSelect.value,
      glob: ctx.batchGlobInput.value.trim(),
      derivativesRoot: plan.derivativesRoot,
      skipExisting,
    };
    const batchDescById = new Map<string, BridgeToolDescriptor>(ctx.descriptors.map((d) => [d.id ?? d.name, d]));
    batchFrozenDraft = parseAndValidatePipelineDraft(
      serializePipelineDraft(ctx.getName(), ctx.getSteps()),
      batchDescById,
    );
  } catch (err) {
    void showErrorMessage("BIDS Batch Plan Error", errorMessage(err));
    ctx.setRunning(false);
    ctx.runBtn.disabled = false;
    ctx.exportBtn.disabled = false;
    return;
  }

  ctx.setAbortRequested(false);
  ctx.cancelBtn.hidden = false;
  ctx.setLastBatchDerivRoot(plan.derivativesRoot);
  const batchDescById = new Map<string, BridgeToolDescriptor>(ctx.descriptors.map((d) => [d.id ?? d.name, d]));
  ctx.batchStatusByItem.clear();
  for (const itemPlan of plan.items) {
    ctx.batchStatusByItem.set(itemPlan.item.id, { state: "pending" });
  }
  ctx.logEl.textContent =
    `Running BIDS batch: ${plan.items.length} file(s) × ${plan.items[0]?.steps.length ?? 0} step(s) → /data/${plan.derivativesRoot}\n`;
  ctx.render();

  let completed = 0;
  let skipped = 0;
  let failed = 0;
  let systemicAbort = false;

  const isSystemicError = (err: unknown): boolean => {
    const msg = errorMessage(err);
    return /stopped|out of memory|oom|wasm|aborted|kernel|crashed|dead|mounted host folder/i.test(msg);
  };

  const batchStartedAt = new Date().toISOString();
  const batchStepRecords: ProvenanceStepRecord[] = [];
  const batchOutcomes: ProvenanceBatchOutcome[] = [];

  try {
    for (let itemIdx = 0; itemIdx < plan.items.length; itemIdx++) {
      const itemPlan = plan.items[itemIdx];
      if (ctx.isAbortRequested() || systemicAbort) {
        ctx.batchStatusByItem.set(itemPlan.item.id, { state: "cancelled" });
        batchOutcomes.push({ itemId: itemPlan.item.id, inputPath: itemPlan.item.path, status: "cancelled", outputs: [] });
        continue;
      }

      if (skipExisting && await allNonEmptyOutputsExist(itemPlan.allOutputs)) {
        skipped++;
        ctx.batchStatusByItem.set(itemPlan.item.id, { state: "skipped", detail: "outputs exist" });
        batchOutcomes.push({ itemId: itemPlan.item.id, inputPath: itemPlan.item.path, status: "skipped", outputs: [...itemPlan.allOutputPaths] });
        ctx.appendLog(`\n[${itemIdx + 1}/${plan.items.length}] SKIP ${itemPlan.item.relPath} (all outputs exist and non-empty)\n`);
        ctx.render();
        continue;
      }

      ctx.batchStatusByItem.set(itemPlan.item.id, { state: "running", detail: `step 1/${itemPlan.steps.length}` });
      ctx.appendLog(`\n[${itemIdx + 1}/${plan.items.length}] === ${itemPlan.item.relPath} ===\n`);
      ctx.render();

      let itemFailed = false;
      const createdOutputsForItem: string[] = [];

      for (let sIdx = 0; sIdx < itemPlan.steps.length; sIdx++) {
        if (ctx.isAbortRequested()) {
          itemFailed = true;
          ctx.batchStatusByItem.set(itemPlan.item.id, { state: "cancelled" });
          break;
        }
        const step = itemPlan.steps[sIdx];
        ctx.batchStatusByItem.set(itemPlan.item.id, {
          state: "running",
          detail: `step ${sIdx + 1}/${itemPlan.steps.length}`,
        });
        ctx.render();

        try {
          const stepStartedAt = new Date().toISOString();
          const res = await bridge.runToolDescriptor(
            step.descriptorId,
            step.effectiveValues,
            (chunk) => ctx.appendLog(chunk),
            (cancel) => ctx.setCancelCurrent(cancel),
            { stageOutputs: true },
          );
          const stepFinishedAt = new Date().toISOString();
          const desc = batchDescById.get(step.descriptorId);
          batchStepRecords.push({
            stepId: `${itemPlan.item.id}:${step.stepId}`,
            descriptorId: step.descriptorId,
            toolName: step.descriptorName,
            image: desc?.["container-image"].image ?? step.descriptorId,
            argv: [...res.argv],
            build: res.build,
            source: res.source,
            viaWasm: res.viaWasm,
            exitCode: res.exitCode,
            outputs: [...res.outputs],
            startedAt: stepStartedAt,
            finishedAt: stepFinishedAt,
          });

          if (res.aborted || ctx.isAbortRequested()) {
            itemFailed = true;
            ctx.batchStatusByItem.set(itemPlan.item.id, { state: "cancelled" });
            break;
          }

          if (res.exitCode !== 0) {
            itemFailed = true;
            failed++;
            ctx.batchStatusByItem.set(itemPlan.item.id, {
              state: "failed",
              detail: `step ${sIdx + 1} exit ${res.exitCode}`,
            });
            ctx.appendLog(`\nStep ${sIdx + 1} (${step.descriptorName}) failed (exit ${res.exitCode}); skipping remaining steps for ${itemPlan.item.relPath}.\n`);
            break;
          }

          const producedSet = new Set(res.outputs);
          const missingOutputs: string[] = [];
          for (const out of step.outputs) {
            if (out.kind === "stdout" || !out.path) continue;
            const cleanOut = out.path.replace(/^\/+|\/+$/g, "");
            if (!producedSet.has(cleanOut)) {
              missingOutputs.push(cleanOut);
            } else {
              createdOutputsForItem.push(cleanOut);
            }
          }
          if (missingOutputs.length) {
            itemFailed = true;
            failed++;
            ctx.batchStatusByItem.set(itemPlan.item.id, {
              state: "failed",
              detail: `missing output`,
            });
            ctx.appendLog(`\nStep ${sIdx + 1} missing expected output(s): ${missingOutputs.join(", ")}\n`);
            break;
          }
        } catch (err) {
          if (ctx.isAbortRequested() || (err instanceof DOMException && err.name === "AbortError")) {
            itemFailed = true;
            ctx.batchStatusByItem.set(itemPlan.item.id, { state: "cancelled" });
            break;
          }
          if (isSystemicError(err)) {
            systemicAbort = true;
            itemFailed = true;
            failed++;
            ctx.batchStatusByItem.set(itemPlan.item.id, { state: "failed", detail: "runtime error" });
            ctx.appendLog(`\nFatal runtime error — halting batch: ${errorMessage(err)}\n`);
            break;
          }
          itemFailed = true;
          failed++;
          ctx.batchStatusByItem.set(itemPlan.item.id, { state: "failed", detail: `step ${sIdx + 1} error` });
          ctx.appendLog(`\nStep ${sIdx + 1} error for ${itemPlan.item.relPath}: ${errorMessage(err)}\n`);
          break;
        }
      }

      if (!itemFailed) {
        completed++;
        ctx.batchStatusByItem.set(itemPlan.item.id, {
          state: "done",
          detail: `${createdOutputsForItem.length} file(s)`,
        });
        batchOutcomes.push({
          itemId: itemPlan.item.id,
          inputPath: itemPlan.item.path,
          status: "done",
          outputs: [...createdOutputsForItem],
        });
      } else {
        const st = ctx.batchStatusByItem.get(itemPlan.item.id);
        batchOutcomes.push({
          itemId: itemPlan.item.id,
          inputPath: itemPlan.item.path,
          status: st?.state === "cancelled" ? "cancelled" : "failed",
          outputs: [...createdOutputsForItem],
          error: st?.detail,
        });
      }
      ctx.render();
    }

    ctx.appendLog(
      `\nBatch finished: ${completed} completed, ${skipped} skipped, ${failed} failed. Outputs in /data/${plan.derivativesRoot}\n`,
    );
    await ctx.app.commands.execute("filebrowser:refresh").catch(() => {});
    await ctx.refreshWorkspaceFiles();
  } finally {
    try {
      const diag = await boundedDiagnostics(bridge);
      ctx.setLastRunProvenance({
        runId: `batch-${Date.now().toString(36)}`,
        name: batchFrozenDraft.name,
        startedAt: batchStartedAt,
        finishedAt: new Date().toISOString(),
        appVersion: diag?.appVersion ?? "1.0.0",
        cvmfs: diag?.cvmfs ?? { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
        pipelineDraft: batchFrozenDraft,
        runMode: "batch",
        batchConfig: frozenBatchConfig,
        steps: batchStepRecords,
        batchOutcomes,
      });
    } catch (provErr) {
      try {
        ctx.appendLog(`\n[provenance warning] Failed to record batch provenance: ${errorMessage(provErr)}\n`);
      } catch {
        // Never allow provenance finalization failures to skip releasing the run lock.
      }
    }
    ctx.setRunning(false);
    ctx.setCancelCurrent(undefined);
    ctx.cancelBtn.hidden = true;
    ctx.runBtn.disabled = false;
    if (ctx.resumeBtn) ctx.resumeBtn.disabled = false;
    ctx.exportBtn.disabled = false;
    try {
      ctx.render();
    } catch {
      // Lock and buttons are already restored even if UI render throws.
    }
  }
}
