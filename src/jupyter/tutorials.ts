import type { Workspace } from "../app/files.ts";

export interface TutorialSpec {
  id: string;
  filename: string;
  title: string;
  description: string;
  kernel: "neurodesk-python" | "python";
}

export const TUTORIALS: TutorialSpec[] = [
  {
    id: "niivue-niimath",
    filename: "01_niivue_and_niimath.ipynb",
    title: "NiiVue + niimath (WASM) Quickstart",
    description: "Download MNI152, smooth it with WebAssembly niimath, and display a 2-layer interactive overlay inline.",
    kernel: "neurodesk-python",
  },
  {
    id: "modules-git",
    filename: "02_modules_and_git_workflow.ipynb",
    title: "Neurodesk Modules & Git Versioning",
    description: "Load cross-container tools with `import module` / `%%bash` + version scripts and results with `git`.",
    kernel: "neurodesk-python",
  },
  {
    id: "openneuro-bids",
    filename: "03_openneuro_bids_exploration.ipynb",
    title: "OpenNeuro & BIDS with DataLad",
    description: "Install an OpenNeuro BIDS dataset (`ds000001`), inspect participants.tsv, fetch an anatomical scan, and view it in NiiVue.",
    kernel: "neurodesk-python",
  },
  {
    id: "pipeline-qc",
    filename: "04_pipeline_and_qc_workflow.ipynb",
    title: "Visual Pipeline & QC Gallery Workflow",
    description: "Generate a deterministic synthetic brain + aligned mask, smooth with niimath, inspect in QC Gallery with contour overlays, and export a shareable .neurodesk-pipeline.json draft.",
    kernel: "neurodesk-python",
  },
  {
    id: "eeg-bids",
    filename: "05_eeg_bids_analysis.ipynb",
    title: "EEG DSP, Welch PSD & BIDS Events (Pyodide)",
    description: "Create a synthetic 10–20 BIDS EDF+ recording with 10 Hz alpha + 60 Hz line noise and *_events.tsv, verify Butterworth filtfilt & Welch PSD integrated power in SciPy, and inspect in the EEG Viewer.",
    kernel: "python",
  },
  {
    id: "browser-ml-lmlite",
    filename: "06_browser_ml_lmlite.ipynb",
    title: "In-Browser ONNX & ML with lmLite (Pyodide)",
    description: "Run a local ONNX Runtime Web model on a synthetic 3D brain volume via lmLite (threaded WASM/WebGPU), save the output NIfTI straight to /data, and view inline with NiiVue.",
    kernel: "python",
  },
  {
    id: "bids-cohort-qc-group",
    filename: "07_bids_cohort_qc_group.ipynb",
    title: "BIDS Cohort QC & Group ROI Summary (Pyodide)",
    description: "Build a deterministic offline 3-subject BIDS dataset with participants.tsv, aligned masks, and committed qc_ratings.tsv, then aggregate ROI stats and run group comparisons in SciPy.",
    kernel: "python",
  },
  {
    id: "fmri-qc-clusters",
    filename: "08_fmri_qc_and_clusters.ipynb",
    title: "4D fMRI QC (tSNR/DVARS) & Stat-Map Cluster Peaks (Pyodide)",
    description: "Create a synthetic 4D BOLD fMRI run with a motion spike + a 3D z-statistic activation map, compute foreground tSNR/DVARS and 26-connected SciPy cluster peaks offline, and open both in NiiVue or Cohort 4D QC.",
    kernel: "python",
  },
  {
    id: "motion-fd-cluster-rois",
    filename: "09_motion_fd_and_cluster_rois.ipynb",
    title: "6-DOF Head Motion (Power FD) & Cluster ROI Masks (Pyodide)",
    description: "Generate a synthetic 4D BOLD + MCFLIRT .par motion file + 3D z-stat map, compute Power (2012) Framewise Displacement scrubbing and INT16 cluster-mask ROI time-series offline with zero VM boot.",
    kernel: "python",
  },
  {
    id: "bids-health-ersp-scrub",
    filename: "10_bids_validation_and_ersp_qc.ipynb",
    title: "BIDS Health, EEG BAD_* / ERSP & SPM Motion Scrubbing (Pyodide)",
    description: "Build a deterministic offline BIDS dataset with synthetic EDF+ alpha-ERD + BAD_muscle annotations and 4D BOLD + SPM rp_*.txt motion spikes, verify BAD_* exclusion & ERSP dB spectrograms in SciPy, and export BIDS motion_outlier00 scrub confounds.",
    kernel: "python",
  },
  {
    id: "seed-connectivity-group-stats",
    filename: "11_seed_connectivity_and_group_stats.ipynb",
    title: "Seed-Based fMRI Connectivity & Group FDR Statistics (Pyodide)",
    description: "Generate a synthetic 4D resting-state BOLD volume + MCFLIRT .par motion spikes, compute Power-FD scrubbed seed Pearson r / Fisher-z stat-map NIfTI, and run 10-subject Welch t, Mann-Whitney U, Hedges' g & Benjamini-Hochberg FDR in Pyodide (zero VM boot or external data downloads).",
    kernel: "python",
  },
  {
    id: "ai-assisted-neuroimaging",
    filename: "12_ai_assisted_neuroimaging.ipynb",
    title: "AI-Assisted Neuroimaging with Jupyternaut (Zero-Egress Local / Ollama / Cloud)",
    description: "Build a deterministic offline BIDS dataset (NIfTI + JSON sidecar + EDF + channels/events TSV) and a validated .neurodesk-pipeline.json draft ready for Jupyternaut's 11 Neurodesk AI tools and zero-egress WebGPU/WASM local LLM.",
    kernel: "python",
  },
];

/**
 * Picks a writable in-memory tutorials directory under `/data` that NEVER collides
 * with any mounted host folder (even if both `tutorials` and `neurodesk_tutorials`
 * are mounted).
 */
export function resolveMemoryTutorialsDir(workspace: Workspace): string {
  const isMountedOrBlocked = (name: string): boolean => {
    if (workspace.folders.has(name) || workspace.mountedRootFor(name) !== undefined) return true;
    // Also skip if a regular file (not directory) occupies this top-level name in memory.
    const st = workspace.memory.stat(`/${name}`);
    return Boolean(st && st.type !== "dir");
  };
  if (!isMountedOrBlocked("tutorials")) return "tutorials";
  if (!isMountedOrBlocked("neurodesk_tutorials")) return "neurodesk_tutorials";
  for (let i = 2; i <= 100; i++) {
    const candidate = `neurodesk_tutorials_${i}`;
    if (!isMountedOrBlocked(candidate)) return candidate;
  }
  throw new Error("Could not find an unmounted memory directory for Neurodesk tutorials.");
}

/**
 * Writes the selected tutorial notebook into a non-mounted memory directory under
 * `/data` (default `/data/tutorials/<filename>`).
 * Preloads the notebook generator BEFORE checking existence and commits via
 * `commitStagedMemoryFiles` with `{ existed: false }` preconditions so it NEVER
 * writes into a mounted host folder or overwrites a concurrently created notebook.
 */
export async function installTutorialNotebook(workspace: Workspace, id: string): Promise<string> {
  const spec = TUTORIALS.find((t) => t.id === id);
  if (!spec) throw new Error(`Unknown tutorial: ${id}`);
  const { tutorialNotebook } = await import("./tutorials-data.ts");
  const nb = tutorialNotebook(spec.id);
  const bytes = new TextEncoder().encode(JSON.stringify(nb, null, 2));

  // Synchronous check + atomic memory-only commit with absent-file precondition.
  const dir = resolveMemoryTutorialsDir(workspace);
  const dest = `${dir}/${spec.filename}`;
  if (workspace.memory.stat(`/${dest}`)) {
    return dest;
  }
  workspace.commitStagedMemoryFiles(
    new Map([[dest, bytes]]),
    new Map([[dest, { existed: false }]]),
  );
  return dest;
}
