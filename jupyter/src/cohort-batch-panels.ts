/**
 * Zero-VM Batch Cohort Panels for the BIDS Cohort Workbench:
 *   1. Batch MRI Atlas Volumetry (mean ± SD mm³, min–max, leave-one-out |z|>2.5 outliers, TSV + Notebook)
 *   2. Batch EEG Spectral / Bandpower (Delta/Theta/Alpha/Beta/Gamma rel% & µV², Peak Alpha Hz, TSV + Notebook)
 */
import type { JupyterFrontEnd } from "@jupyterlab/application";
import { showErrorMessage } from "@jupyterlab/apputils";
import { errorMessage, getBridge } from "./bridge.ts";
import {
  buildCohortEegNotebook,
  exportCohortTsvPair,
  formatCohortEegLongTsv,
  formatCohortEegWideTsv,
  runBatchEegBandpower,
  type CohortEegBandpowerResult,
} from "./cohort-eeg-spectral.ts";
import {
  buildCohortVolumetryNotebook,
  discoverAtlasCandidates,
  formatCohortVolumetryLongTsv,
  formatCohortVolumetryWideTsv,
  runBatchAtlasVolumetry,
  type CohortVolumetryResult,
} from "./cohort-volumetry.ts";

const BTN_CSS =
  "padding:4px 9px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:12px;";
const INPUT_CSS =
  "padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

export interface CohortBatchPanelsHost {
  app: JupyterFrontEnd;
  getRoot: () => string;
  getSuffixFilter: () => string;
  setStatus: (text: string) => void;
  tableHost: HTMLDivElement;
  isDisposed: () => boolean;
  /** Called synchronously when a batch panel claims ownership so Run Summary cancels cleanly. */
  onBatchStart?: () => void;
}

export interface CohortBatchPanelsController {
  volumetryBar: HTMLDivElement;
  eegBar: HTMLDivElement;
  cancelActive: () => void;
  dispose: () => void;
}

async function commitMemoryText(
  relPath: string,
  text: string,
  isStale?: () => boolean,
): Promise<string | undefined> {
  if (isStale?.()) return undefined;
  const bridge = getBridge();
  const bytes = new TextEncoder().encode(text);
  const mapper = bridge.memoryOutputPathFor ?? bridge.outputPathFor;
  const mapped = mapper ? mapper(relPath) : { path: relPath, redirected: false };
  const slash = mapped.path.lastIndexOf("/");
  const dir = slash >= 0 ? mapped.path.slice(0, slash) : "derivatives";
  const file = slash >= 0 ? mapped.path.slice(slash + 1) : mapped.path;
  const uniqueTarget = bridge.unique ? await bridge.unique(dir, file) : mapped.path;
  if (isStale?.()) return undefined;
  if (bridge.commitStagedMemoryFiles) {
    await bridge.commitStagedMemoryFiles(
      [{ path: uniqueTarget, bytes }],
      [{ path: uniqueTarget, existed: false }],
    );
    return uniqueTarget;
  }
  if (uniqueTarget.includes("/")) {
    const parts = uniqueTarget.split("/").slice(0, -1);
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      try {
        await bridge.mkdir(cur);
      } catch {}
      if (isStale?.()) return undefined;
    }
  }
  await bridge.write(uniqueTarget, bytes);
  return uniqueTarget;
}

export function createCohortBatchPanels(host: CohortBatchPanelsHost): CohortBatchPanelsController {
  let voluGen = 0;
  let voluAbort: AbortController | undefined;
  let lastVolumetryResult: CohortVolumetryResult | undefined;
  const voluExportPaths = new WeakMap<CohortVolumetryResult, { longPath: string; widePath: string }>();

  let eegGen = 0;
  let eegAbort: AbortController | undefined;
  let lastEegResult: CohortEegBandpowerResult | undefined;
  const eegExportPaths = new WeakMap<CohortEegBandpowerResult, { longPath: string; widePath: string }>();

  // --- Batch MRI Atlas Volumetry Bar ---
  const volumetryBar = document.createElement("div");
  volumetryBar.dataset.testid = "nd-cohort-volumetry-bar";
  volumetryBar.style.cssText =
    "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding-top:4px;border-top:1px dashed var(--jp-border-color2);font-size:11px;";

  const atlasLabel = document.createElement("span");
  atlasLabel.style.fontWeight = "600";
  atlasLabel.textContent = "Batch Atlas Volumetry:";

  const atlasInput = document.createElement("input");
  atlasInput.type = "text";
  atlasInput.placeholder = "Atlas .nii.gz path (e.g. atlas_dseg.nii.gz)";
  atlasInput.setAttribute("aria-label", "Atlas NIfTI path for batch cohort volumetry");
  atlasInput.dataset.testid = "nd-cohort-atlas-path";
  atlasInput.style.cssText = `${INPUT_CSS}min-width:210px;`;

  const runVoluBtn = document.createElement("button");
  runVoluBtn.type = "button";
  runVoluBtn.textContent = "Run Batch Volumetry";
  runVoluBtn.dataset.testid = "cohort-run-volumetry";
  runVoluBtn.style.cssText = BTN_CSS;

  const exportVoluBtn = document.createElement("button");
  exportVoluBtn.type = "button";
  exportVoluBtn.textContent = "Export Volumetry TSV";
  exportVoluBtn.dataset.testid = "cohort-export-volumetry";
  exportVoluBtn.style.cssText = BTN_CSS;
  exportVoluBtn.disabled = true;

  const openVoluNbBtn = document.createElement("button");
  openVoluNbBtn.type = "button";
  openVoluNbBtn.textContent = "Volumetry Stats Notebook";
  openVoluNbBtn.dataset.testid = "cohort-volumetry-notebook";
  openVoluNbBtn.style.cssText = BTN_CSS;
  openVoluNbBtn.disabled = true;

  volumetryBar.append(atlasLabel, atlasInput, runVoluBtn, exportVoluBtn, openVoluNbBtn);

  function renderBatchVolumetryTable(res: CohortVolumetryResult): void {
    host.tableHost.replaceChildren();
    if (res.groupSummary.length === 0) {
      const empty = document.createElement("div");
      empty.textContent =
        res.failedScans > 0
          ? `All ${res.failedScans} scan(s) failed atlas volumetry. Check space/affine alignment or export TSV for per-scan errors.`
          : "No overlapping ROI labels found across scanned volumes.";
      host.tableHost.append(empty);
      return;
    }
    const table = document.createElement("table");
    table.dataset.testid = "cohort-volumetry-table";
    table.style.cssText = "width:100%;border-collapse:collapse;font-size:11px;";
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const col of [
      "ROI ID",
      "Label",
      "N",
      "Mean Vol (mm³)",
      "SD (mm³)",
      "Min–Max (mm³)",
      "Mean Intensity",
      "Outliers (|z|>2.5)",
    ]) {
      const th = document.createElement("th");
      th.textContent = col;
      th.style.cssText = "text-align:left;padding:4px 7px;border-bottom:1px solid var(--jp-border-color1);";
      hr.append(th);
    }
    thead.append(hr);
    const tbody = document.createElement("tbody");
    for (const g of res.groupSummary) {
      const tr = document.createElement("tr");
      const countCell =
        g.scanCount !== g.subjectCount ? `${g.subjectCount} (${g.scanCount} scans)` : String(g.subjectCount);
      const cells = [
        String(g.labelId),
        g.labelName,
        countCell,
        g.meanVolumeMm3.toFixed(1),
        g.sdVolumeMm3.toFixed(1),
        `${g.minVolumeMm3.toFixed(1)} – ${g.maxVolumeMm3.toFixed(1)}`,
        Number.isFinite(g.meanIntensity) ? g.meanIntensity.toFixed(3) : "n/a",
        g.outlierSubjects.length > 0 ? g.outlierSubjects.join(", ") : "none",
      ];
      for (const c of cells) {
        const td = document.createElement("td");
        td.textContent = c;
        td.style.cssText = "padding:4px 7px;border-bottom:1px solid var(--jp-border-color2);white-space:nowrap;";
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    host.tableHost.append(table);
  }

  async function runBatchVolumetry(): Promise<void> {
    if (voluAbort) {
      voluAbort.abort();
      return;
    }
    const bridge = getBridge();
    if (!bridge.runAtlasVolumetry) {
      void showErrorMessage("Batch Volumetry Unavailable", "Host bridge does not expose Zero-VM atlas volumetry.");
      return;
    }

    // Claim shared operation ownership SYNCHRONOUSLY before any await (including atlas discovery)
    // so a second click cancels cleanly and a delayed discovery can never cancel a newer EEG/Summary run.
    host.onBatchStart?.();
    eegGen++;
    eegAbort?.abort();
    eegAbort = undefined;
    runEegBtn.textContent = "Run Batch EEG Bandpower";
    runEegBtn.disabled = false;
    const ac = new AbortController();
    voluAbort = ac;
    const gen = ++voluGen;
    runVoluBtn.textContent = "Cancel Batch Volumetry";
    exportVoluBtn.disabled = true;
    openVoluNbBtn.disabled = true;

    const root = host.getRoot();
    try {
      let atlasPath = atlasInput.value.trim().replace(/^\/+/, "");
      if (!atlasPath) {
        host.setStatus(`Discovering shared atlas under /data/${root || ""}…`);
        const discovered = await discoverAtlasCandidates((dir) => bridge.list(dir), root);
        if (ac.signal.aborted || gen !== voluGen || host.isDisposed()) {
          if (gen === voluGen && !host.isDisposed()) {
            host.setStatus("Batch atlas volumetry cancelled.");
          }
          return;
        }
        if (discovered.length === 1) {
          atlasPath = discovered[0];
          atlasInput.value = atlasPath;
        } else if (discovered.length > 1) {
          const preview = discovered.slice(0, 5).map((p) => `/data/${p}`).join(", ");
          host.setStatus(`Multiple shared atlases found (${discovered.length}): enter one explicitly.`);
          void showErrorMessage(
            "Multiple Atlases Found",
            `Found ${discovered.length} candidate shared atlas files (${preview}${discovered.length > 5 ? ", …" : ""}). Enter the intended atlas path explicitly before running batch volumetry.`,
          );
          return;
        }
      }
      if (!atlasPath) {
        void showErrorMessage(
          "Atlas Required",
          "Enter or place a shared label atlas (.nii / .nii.gz, e.g. atlases/my_atlas_dseg.nii.gz) under /data first.",
        );
        return;
      }

      host.setStatus(`Running Zero-VM batch atlas volumetry with /data/${atlasPath}…`);
      const res = await runBatchAtlasVolumetry(
        {
          listDir: (dir) => bridge.list(dir),
          runAtlasVolumetry: (opts) => bridge.runAtlasVolumetry!(opts),
        },
        {
          root,
          atlasPath,
          suffixFilter: host.getSuffixFilter() || undefined,
          signal: ac.signal,
          onProgress: (done, total, cur) => {
            if (gen === voluGen && !host.isDisposed()) {
              host.setStatus(`Batch atlas volumetry (${done}/${total}): ${cur}`);
            }
          },
        },
      );
      if (gen !== voluGen || host.isDisposed()) return;
      lastVolumetryResult = res;
      exportVoluBtn.disabled = res.rows.length === 0;
      openVoluNbBtn.disabled = res.rows.length === 0;
      renderBatchVolumetryTable(res);
      const scanNote =
        res.scannedScans !== res.scannedSubjects ? ` (${res.succeededScans}/${res.scannedScans} scans)` : "";
      host.setStatus(
        `Batch atlas volumetry complete: ${res.succeededSubjects}/${res.scannedSubjects} subject(s)${scanNote} succeeded, ` +
          `${res.groupSummary.length} ROI(s) summarized` +
          (res.failedSubjects > 0 ? ` (${res.failedSubjects} failed)` : "") +
          ".",
      );
    } catch (err) {
      if (gen !== voluGen || host.isDisposed()) return;
      if (err instanceof DOMException && err.name === "AbortError") {
        host.setStatus("Batch atlas volumetry cancelled.");
        return;
      }
      host.setStatus(`Batch atlas volumetry failed: ${errorMessage(err)}`);
      void showErrorMessage("Batch Atlas Volumetry Failed", errorMessage(err));
    } finally {
      if (voluAbort === ac) voluAbort = undefined;
      if (!host.isDisposed() && gen === voluGen) {
        runVoluBtn.textContent = "Run Batch Volumetry";
        runVoluBtn.disabled = false;
      }
    }
  }

  async function exportVolumetryTsv(
    targetResult: CohortVolumetryResult | undefined = lastVolumetryResult,
    expectedGen: number = voluGen,
  ): Promise<{ longPath: string; widePath: string } | undefined> {
    if (!targetResult) return undefined;
    const isStale = () => host.isDisposed() || targetResult !== lastVolumetryResult || expectedGen !== voluGen;
    try {
      const longTsv = formatCohortVolumetryLongTsv(targetResult);
      const wideTsv = formatCohortVolumetryWideTsv(targetResult);
      return await exportCohortTsvPair({
        longRelPath: "derivatives/cohort_volumetry.tsv",
        longTsv,
        wideRelPath: "derivatives/cohort_volumetry_wide.tsv",
        wideTsv,
        commitText: (relPath, text) => commitMemoryText(relPath, text, isStale),
        refreshFileBrowser: async () => {
          await host.app.commands.execute("filebrowser:refresh");
        },
        isStale,
        onExported: (paths) => {
          voluExportPaths.set(targetResult, paths);
        },
        onStatus: ({ longPath, widePath }) => {
          host.setStatus(`Exported cohort volumetry TSVs to /data/${longPath} & /data/${widePath}.`);
        },
      });
    } catch (err) {
      if (!isStale()) {
        void showErrorMessage("Export Volumetry TSV Failed", errorMessage(err));
      }
      return undefined;
    }
  }

  async function openVolumetryNotebook(): Promise<void> {
    const res = lastVolumetryResult;
    const runGen = voluGen;
    if (!res) return;
    const isStale = () => host.isDisposed() || res !== lastVolumetryResult || runGen !== voluGen;
    let paths = voluExportPaths.get(res);
    if (!paths) {
      paths = await exportVolumetryTsv(res, runGen);
      if (!paths || isStale()) return;
    }
    try {
      const nbJson = buildCohortVolumetryNotebook({
        longTsvPath: paths.longPath,
        wideTsvPath: paths.widePath,
        atlasPath: res.atlasPath,
        scannedSubjects: res.scannedSubjects,
        roiCount: res.groupSummary.length,
      });
      const nbPath = await commitMemoryText("derivatives/cohort_volumetry_stats.ipynb", nbJson, isStale);
      if (!nbPath || isStale()) return;
      await host.app.commands.execute("filebrowser:refresh").catch(() => {});
      if (isStale()) return;
      await host.app.commands.execute("docmanager:open", { path: nbPath });
      if (isStale()) return;
      host.setStatus(`Opened Cohort Volumetry stats notebook: /data/${nbPath}`);
    } catch (err) {
      if (!isStale()) {
        void showErrorMessage("Create Volumetry Notebook Failed", errorMessage(err));
      }
    }
  }

  runVoluBtn.addEventListener("click", () => void runBatchVolumetry());
  exportVoluBtn.addEventListener("click", () => void exportVolumetryTsv());
  openVoluNbBtn.addEventListener("click", () => void openVolumetryNotebook());

  // --- Batch EEG Spectral / Bandpower Bar ---
  const eegBar = document.createElement("div");
  eegBar.dataset.testid = "nd-cohort-eeg-bar";
  eegBar.style.cssText =
    "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding-top:4px;border-top:1px dashed var(--jp-border-color2);font-size:11px;";

  const eegLabel = document.createElement("span");
  eegLabel.style.fontWeight = "600";
  eegLabel.textContent = "Batch EEG Bandpower:";

  const eegChannelsInput = document.createElement("input");
  eegChannelsInput.type = "text";
  eegChannelsInput.placeholder = "Channels (optional, e.g. O1,O2,Cz)";
  eegChannelsInput.setAttribute("aria-label", "Optional comma-separated EEG channels for batch bandpower");
  eegChannelsInput.dataset.testid = "nd-cohort-eeg-channels";
  eegChannelsInput.style.cssText = `${INPUT_CSS}min-width:170px;`;

  const eegSuffixInput = document.createElement("input");
  eegSuffixInput.type = "text";
  eegSuffixInput.placeholder = "EEG filter (optional, e.g. rest)";
  eegSuffixInput.setAttribute("aria-label", "Optional EEG filename filter for batch bandpower");
  eegSuffixInput.dataset.testid = "nd-cohort-eeg-suffix";
  eegSuffixInput.style.cssText = `${INPUT_CSS}width:145px;`;

  const runEegBtn = document.createElement("button");
  runEegBtn.type = "button";
  runEegBtn.textContent = "Run Batch EEG Bandpower";
  runEegBtn.dataset.testid = "cohort-run-eeg";
  runEegBtn.style.cssText = BTN_CSS;

  const exportEegBtn = document.createElement("button");
  exportEegBtn.type = "button";
  exportEegBtn.textContent = "Export EEG Bandpower TSV";
  exportEegBtn.dataset.testid = "cohort-export-eeg";
  exportEegBtn.style.cssText = BTN_CSS;
  exportEegBtn.disabled = true;

  const openEegNbBtn = document.createElement("button");
  openEegNbBtn.type = "button";
  openEegNbBtn.textContent = "EEG Stats Notebook";
  openEegNbBtn.dataset.testid = "cohort-eeg-notebook";
  openEegNbBtn.style.cssText = BTN_CSS;
  openEegNbBtn.disabled = true;

  eegBar.append(eegLabel, eegChannelsInput, eegSuffixInput, runEegBtn, exportEegBtn, openEegNbBtn);

  function renderBatchEegWarnings(warnings: readonly string[]): HTMLElement | null {
    if (!warnings || warnings.length === 0) return null;
    const box = document.createElement("div");
    box.dataset.testid = "cohort-eeg-warnings";
    box.style.cssText =
      "margin-top:8px;padding:6px 8px;border-radius:4px;border:1px solid #d97706;background:rgba(217,119,6,0.10);color:var(--jp-ui-font-color1);font-size:11px;line-height:1.4;";
    const title = document.createElement("div");
    title.style.cssText = "font-weight:600;margin-bottom:4px;";
    title.textContent = `Warnings (${warnings.length}):`;
    box.append(title);
    const list = document.createElement("ul");
    list.style.cssText = "margin:0;padding-left:16px;";
    const shown = warnings.slice(0, 8);
    for (const w of shown) {
      const li = document.createElement("li");
      li.textContent = w;
      list.append(li);
    }
    box.append(list);
    if (warnings.length > shown.length) {
      const remaining = warnings.slice(shown.length);
      const details = document.createElement("details");
      details.dataset.testid = "cohort-eeg-warnings-more";
      details.style.cssText = "margin-top:4px;";
      const summary = document.createElement("summary");
      summary.style.cssText = "cursor:pointer;font-weight:500;";
      summary.textContent = `Show all ${warnings.length} warnings (+${remaining.length} more)`;
      const moreList = document.createElement("ul");
      moreList.style.cssText = "margin:4px 0 0;padding-left:16px;";
      for (const w of remaining) {
        const li = document.createElement("li");
        li.textContent = w;
        moreList.append(li);
      }
      details.append(summary, moreList);
      box.append(details);
    }
    return box;
  }

  function renderBatchEegTable(res: CohortEegBandpowerResult): void {
    host.tableHost.replaceChildren();
    const warnBox = renderBatchEegWarnings(res.warnings);
    if (res.groupSummary.length === 0) {
      const empty = document.createElement("div");
      empty.textContent =
        res.failedRecordings > 0
          ? `All ${res.failedRecordings} EEG recording(s) failed spectral analysis. Check channel names or export TSV for per-scan errors.`
          : "No eligible EEG recordings (.edf/.bdf/.vhdr) found under the selected cohort root.";
      host.tableHost.append(empty);
      if (warnBox) host.tableHost.append(warnBox);
      return;
    }
    const table = document.createElement("table");
    table.dataset.testid = "cohort-eeg-table";
    table.style.cssText = "width:100%;border-collapse:collapse;font-size:11px;";
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const col of [
      "Band / Metric",
      "Range",
      "N",
      "Mean Rel %",
      "SD Rel %",
      "Min–Max",
      "Mean Power (µV²)",
      "Outliers (|z|>2.5)",
    ]) {
      const th = document.createElement("th");
      th.textContent = col;
      th.style.cssText = "text-align:left;padding:4px 7px;border-bottom:1px solid var(--jp-border-color1);";
      hr.append(th);
    }
    thead.append(hr);
    const tbody = document.createElement("tbody");
    for (const g of res.groupSummary) {
      const tr = document.createElement("tr");
      const countCell =
        g.scanCount !== g.subjectCount ? `${g.subjectCount} (${g.scanCount} scans)` : String(g.subjectCount);
      const sdRelCell = Number.isFinite(g.sdRelPct) ? `${g.sdRelPct.toFixed(2)}%` : "n/a";
      const powerCell = Number.isFinite(g.meanPowerUv2)
        ? `${g.meanPowerUv2.toFixed(2)}${Number.isFinite(g.sdPowerUv2) ? ` ± ${g.sdPowerUv2.toFixed(2)}` : ""}${g.verifiedPowerSubjectCount !== g.subjectCount ? ` (n=${g.verifiedPowerSubjectCount})` : ""}`
        : "n/a";
      const cells = [
        g.band[0].toUpperCase() + g.band.slice(1),
        `${g.loHz}–${g.hiHz} Hz`,
        countCell,
        `${g.meanRelPct.toFixed(2)}%`,
        sdRelCell,
        `${g.minRelPct.toFixed(1)}% – ${g.maxRelPct.toFixed(1)}%`,
        powerCell,
        g.outlierSubjects.length > 0 ? g.outlierSubjects.join(", ") : "none",
      ];
      for (const c of cells) {
        const td = document.createElement("td");
        td.textContent = c;
        td.style.cssText = "padding:4px 7px;border-bottom:1px solid var(--jp-border-color2);white-space:nowrap;";
        tr.append(td);
      }
      tbody.append(tr);
    }
    if (res.peakAlphaSummary.subjectCount > 0) {
      const paf = res.peakAlphaSummary;
      const tr = document.createElement("tr");
      const countCell =
        paf.scanCount !== paf.subjectCount ? `${paf.subjectCount} (${paf.scanCount} scans)` : String(paf.subjectCount);
      const cells = [
        "Peak Alpha Freq",
        "8–13 Hz",
        countCell,
        `${paf.meanHz.toFixed(2)} Hz`,
        Number.isFinite(paf.sdHz) ? `${paf.sdHz.toFixed(2)} Hz` : "n/a",
        `${paf.minHz.toFixed(2)} – ${paf.maxHz.toFixed(2)} Hz`,
        "—",
        paf.outlierSubjects.length > 0 ? paf.outlierSubjects.join(", ") : "none",
      ];
      for (const c of cells) {
        const td = document.createElement("td");
        td.textContent = c;
        td.style.cssText = "padding:4px 7px;border-bottom:1px solid var(--jp-border-color2);white-space:nowrap;";
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    host.tableHost.append(table);
    if (warnBox) host.tableHost.append(warnBox);
  }

  async function runBatchEeg(): Promise<void> {
    if (eegAbort) {
      eegAbort.abort();
      return;
    }
    const bridge = getBridge();
    const root = host.getRoot();
    const rawChannels = eegChannelsInput.value
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    host.onBatchStart?.();
    voluGen++;
    voluAbort?.abort();
    voluAbort = undefined;
    runVoluBtn.textContent = "Run Batch Volumetry";
    runVoluBtn.disabled = false;
    const ac = new AbortController();
    eegAbort = ac;
    const gen = ++eegGen;
    runEegBtn.textContent = "Cancel Batch EEG";
    exportEegBtn.disabled = true;
    openEegNbBtn.disabled = true;
    host.setStatus(`Running Zero-VM batch EEG Welch bandpower under /data/${root || ""}…`);

    try {
      const res = await runBatchEegBandpower(
        {
          listDir: (dir) => bridge.list(dir),
          fs: bridge,
        },
        {
          root,
          suffixFilter: eegSuffixInput.value.trim() || undefined,
          channels: rawChannels.length > 0 ? rawChannels : undefined,
          signal: ac.signal,
          onProgress: (done, total, cur) => {
            if (gen === eegGen && !host.isDisposed()) {
              host.setStatus(`Batch EEG bandpower (${done}/${total}): ${cur}`);
            }
          },
        },
      );
      if (gen !== eegGen || host.isDisposed()) return;
      lastEegResult = res;
      exportEegBtn.disabled = res.rows.length === 0;
      openEegNbBtn.disabled = res.rows.length === 0;
      renderBatchEegTable(res);
      host.setStatus(
        `Batch EEG bandpower complete: ${res.succeededRecordings}/${res.scannedRecordings} recording(s) succeeded, ` +
          `${res.groupSummary.length} canonical band(s) summarized` +
          (res.failedRecordings > 0 ? ` (${res.failedRecordings} failed)` : "") +
          (res.warnings.length > 0 ? ` · ${res.warnings.length} warning(s)` : "") +
          ".",
      );
    } catch (err) {
      if (gen !== eegGen || host.isDisposed()) return;
      if (err instanceof DOMException && err.name === "AbortError") {
        host.setStatus("Batch EEG bandpower cancelled.");
        return;
      }
      host.setStatus(`Batch EEG bandpower failed: ${errorMessage(err)}`);
      void showErrorMessage("Batch EEG Bandpower Failed", errorMessage(err));
    } finally {
      if (eegAbort === ac) eegAbort = undefined;
      if (!host.isDisposed() && gen === eegGen) {
        runEegBtn.textContent = "Run Batch EEG Bandpower";
        runEegBtn.disabled = false;
      }
    }
  }

  async function exportEegTsv(
    targetResult: CohortEegBandpowerResult | undefined = lastEegResult,
    expectedGen: number = eegGen,
  ): Promise<{ longPath: string; widePath: string } | undefined> {
    if (!targetResult) return undefined;
    const isStale = () => host.isDisposed() || targetResult !== lastEegResult || expectedGen !== eegGen;
    try {
      const longTsv = formatCohortEegLongTsv(targetResult);
      const wideTsv = formatCohortEegWideTsv(targetResult);
      return await exportCohortTsvPair({
        longRelPath: "derivatives/cohort_eeg_bandpower.tsv",
        longTsv,
        wideRelPath: "derivatives/cohort_eeg_bandpower_wide.tsv",
        wideTsv,
        commitText: (relPath, text) => commitMemoryText(relPath, text, isStale),
        refreshFileBrowser: async () => {
          await host.app.commands.execute("filebrowser:refresh");
        },
        isStale,
        onExported: (paths) => {
          eegExportPaths.set(targetResult, paths);
        },
        onStatus: ({ longPath, widePath }) => {
          host.setStatus(`Exported cohort EEG bandpower TSVs to /data/${longPath} & /data/${widePath}.`);
        },
      });
    } catch (err) {
      if (!isStale()) {
        void showErrorMessage("Export EEG Bandpower TSV Failed", errorMessage(err));
      }
      return undefined;
    }
  }

  async function openEegNotebook(): Promise<void> {
    const res = lastEegResult;
    const runGen = eegGen;
    if (!res) return;
    const isStale = () => host.isDisposed() || res !== lastEegResult || runGen !== eegGen;
    let paths = eegExportPaths.get(res);
    if (!paths) {
      paths = await exportEegTsv(res, runGen);
      if (!paths || isStale()) return;
    }
    try {
      const nbJson = buildCohortEegNotebook({
        longTsvPath: paths.longPath,
        wideTsvPath: paths.widePath,
        root: res.root,
        scannedRecordings: res.scannedRecordings,
        succeededRecordings: res.succeededRecordings,
      });
      const nbPath = await commitMemoryText("derivatives/cohort_eeg_bandpower_stats.ipynb", nbJson, isStale);
      if (!nbPath || isStale()) return;
      await host.app.commands.execute("filebrowser:refresh").catch(() => {});
      if (isStale()) return;
      await host.app.commands.execute("docmanager:open", { path: nbPath });
      if (isStale()) return;
      host.setStatus(`Opened Cohort EEG Bandpower stats notebook: /data/${nbPath}`);
    } catch (err) {
      if (!isStale()) {
        void showErrorMessage("Create EEG Bandpower Notebook Failed", errorMessage(err));
      }
    }
  }

  runEegBtn.addEventListener("click", () => void runBatchEeg());
  exportEegBtn.addEventListener("click", () => void exportEegTsv());
  openEegNbBtn.addEventListener("click", () => void openEegNotebook());

  const cancelActive = () => {
    voluGen++;
    voluAbort?.abort();
    voluAbort = undefined;
    eegGen++;
    eegAbort?.abort();
    eegAbort = undefined;
    runVoluBtn.textContent = "Run Batch Volumetry";
    runVoluBtn.disabled = false;
    runEegBtn.textContent = "Run Batch EEG Bandpower";
    runEegBtn.disabled = false;
  };

  return {
    volumetryBar,
    eegBar,
    cancelActive,
    dispose: cancelActive,
  };
}
