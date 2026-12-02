/**
 * A QSMxT derivatives folder (`…/derivatives/qsmxt`) read back from disk as the run view's state
 * (runview.ts), so a dataset's results can be looked at as a run's are, after a reload too. Each run
 * QSMxT finished left `workflow/<sub>/…/.pipeline_state.json` (each step's outputs, in order) and
 * `<prefix>_runrecord.json` (the steps' names); the outputs' names and kinds follow from their
 * BIDS file names, as `qsmxt run` names them in its events.
 */
import type { Output, RunState } from "./runview.ts";
import type { Vfs } from "./vfs.ts";

interface PipelineState {
  run_key?: string;
  status?: string;
  completed_steps?: Record<string, { outputs?: string[] }>;
}

interface RunRecord {
  steps?: { id: string; label: string; state: string }[];
}

/** What an output file is, from its name: its kind, name and units (`qsmxt run`'s wording). */
export function describe(path: string, step: string): { kind: string; label: string; units: string | null } {
  const name = path.split("/").pop()!.replace(/\.nii(\.gz)?$/i, "");
  const is = (re: RegExp) => re.test(name);
  if (is(/_desc-unreferenced_Chimap$/)) return { kind: "chi", label: "Unreferenced susceptibility", units: "ppm" };
  if (is(/_Chimap$/)) return { kind: "chi", label: "Susceptibility", units: "ppm" };
  if (is(/_desc-qsm_mask$/)) return { kind: "mask", label: "Susceptibility support", units: null };
  if (is(/_desc-field_mask$/)) return { kind: "mask", label: "Field mask", units: null };
  if (is(/_bgmask$/)) return { kind: "mask", label: "Local field mask", units: null };
  if (is(/_mask$/)) return { kind: "mask", label: step === "mask" ? "Brain mask" : "Mask", units: null };
  if (is(/_desc-totalppm_fieldmap$/)) return { kind: "field", label: "Total field", units: "ppm" };
  if (is(/_fieldmap$/)) return { kind: "field", label: "Total field", units: "Hz" };
  if (is(/_localfield$/)) return { kind: "field", label: "Local field", units: "ppm" };
  if (is(/_desc-total_magnitude$/)) return { kind: "magnitude", label: "Field map magnitude", units: null };
  if (is(/_T2starw$/)) return { kind: "magnitude", label: "Combined magnitude", units: null };
  if (is(/_part-phase/)) return { kind: "phase", label: "Phase", units: "rad" };
  if (is(/_part-mag/)) return { kind: "magnitude", label: step === "inhomog" ? "Inhomogeneity-corrected magnitude" : "Magnitude", units: null };
  if (is(/_R2starmap$/)) return { kind: "relaxometry", label: "R2* map", units: "Hz" };
  if (is(/_T2starmap$/)) return { kind: "relaxometry", label: "T2* map", units: "s" };
  if (is(/_swi$/i)) return { kind: "swi", label: "SWI", units: null };
  if (is(/_dseg$/)) return { kind: "segmentation", label: "Segmentation", units: null };
  const suffix = name.split("_").pop() ?? name;
  return { kind: "other", label: suffix.replace(/^desc-/, ""), units: null };
}

function json<T>(vfs: Vfs, path: string): T | undefined {
  try {
    return JSON.parse(new TextDecoder().decode(vfs.readFile(path))) as T;
  } catch {
    return undefined;
  }
}

/** The runs QSMxT finished in `deriv`, as one run view's state; undefined when there are none. */
export function resultsFromDisk(vfs: Vfs, deriv: string): RunState | undefined {
  const states = [...vfs.walk(`${deriv}/workflow`)].map(([path]) => path).filter((p) => p.endsWith("/.pipeline_state.json")).sort();
  const state: RunState = { bidsDir: deriv.replace(/\/derivatives\/qsmxt$/, ""), outputDir: deriv, runs: [], steps: [], outputs: [], warnings: [] };
  for (const file of states) {
    const ps = json<PipelineState>(vfs, file);
    if (!ps?.completed_steps || !ps.run_key) continue;
    const dir = file.slice(0, file.lastIndexOf("/"));
    const recordName = vfs.list(dir).map(([name]) => name).find((name) => name.endsWith("_runrecord.json"));
    const recordPath = recordName ? `${dir}/${recordName}` : undefined;
    const record = recordPath ? json<RunRecord>(vfs, recordPath) : undefined;
    const run = ps.run_key;
    state.runs.push(run);
    const order = record?.steps?.filter((s) => s.state !== "skipped") ?? Object.keys(ps.completed_steps).map((id) => ({ id, label: id, state: "computed" }));
    for (const step of order) {
      const done = ps.completed_steps[step.id];
      const seconds = json<{ duration_secs?: number }>(vfs, `${dir}/${step.id}/provenance.json`)?.duration_secs;
      state.steps.push({ run, step: step.id, label: step.label, started: 0, seconds: seconds ?? 0, cached: !done && step.state !== "computed" });
      for (const path of done?.outputs ?? []) {
        if (!vfs.exists(path)) continue;
        const what = describe(path, step.id);
        const output: Output = { run, step: step.id, path, ...what, published: !path.includes("/workflow/") };
        state.outputs.push(output);
      }
    }
  }
  if (!state.runs.length) return undefined;
  const methods = `${deriv}/methods.md`;
  state.finished = { ok: true, seconds: state.steps.reduce((n, s) => n + (s.seconds ?? 0), 0), methods: vfs.exists(methods) ? methods : undefined };
  return state;
}
