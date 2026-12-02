/**
 * What the files at /data are: DICOM folders, BIDS datasets, QSMxT results and the roles of
 * NIfTI files. The page only recognises them; what they hold and what QSMxT can do with them
 * comes from QSMxT itself (`qsmxt validate --json`, `qsmxt dicom-convert --dry-run --json`), run
 * in the background, out of sight of the terminal.
 */
import type { DirNode, FileNode, Vfs } from "./vfs.ts";

/** `qsmxt validate --json`. */
export interface ValidateReport {
  bids_dir: string;
  qsm_ready: boolean;
  subjects: string[];
  sessions: string[];
  runs: {
    key: string;
    echoes: number;
    echo_times_s: number[];
    dims: number[];
    voxel_size_mm: number[] | null;
    field_strength_t: number;
    magnitude: boolean;
    capabilities: Record<string, { ok: boolean; how?: string; reason?: string } | undefined>;
    pipelines: { id: string; name: string; ok: boolean; reason?: string }[];
  }[];
  problems: string[];
}

/** `qsmxt dicom-convert --dry-run --json`. */
export interface DicomReport {
  series: {
    acquisition: string;
    description: string;
    type: string;
    echoes: number;
    echo_times_ms: number[];
    field_strength_t: number | null;
    manufacturer: string;
    subjects: number;
    images: number;
    bids_name: string | null;
  }[];
  warnings: string[];
  notes?: string[];
}

export type Found =
  | { kind: "bids"; path: string; status: "checking" | "done" | "failed"; report?: ValidateReport; error?: string; changed: number }
  | { kind: "dicom"; path: string; status: "checking" | "done" | "failed"; report?: DicomReport; error?: string; changed: number; files: number }
  | { kind: "results"; path: string; changed: number };

export interface QuietResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `qsmxt` with `args` out of sight. */
export type Quiet = (args: string[]) => Promise<QuietResult>;

function isDicom(node: FileNode): boolean {
  const d = node.data;
  return node.size > 132 && d[128] === 0x44 && d[129] === 0x49 && d[130] === 0x43 && d[131] === 0x4d;
}

interface Summary {
  files: number;
  bytes: number;
  newest: number;
  dicom: number;
}

/** Everything under `dir`, except a BIDS dataset's derivatives (QSMxT's own output). */
function summarise(dir: DirNode, skipDerivatives: boolean): Summary {
  const out: Summary = { files: 0, bytes: 0, newest: dir.mtime, dicom: 0 };
  for (const [name, node] of dir.children) {
    if (node.kind === "file") {
      out.files++;
      out.bytes += node.size;
      out.newest = Math.max(out.newest, node.mtime);
      if (isDicom(node)) out.dicom++;
    } else if (!(skipDerivatives && name === "derivatives")) {
      const inner = summarise(node, false);
      out.files += inner.files;
      out.bytes += inner.bytes;
      out.newest = Math.max(out.newest, inner.newest);
      out.dicom += inner.dicom;
    }
  }
  return out;
}

/** Plain words for a DICOM folder's main acquisition: "5-echo GRE at 3 T". */
export function dicomSummary(report: DicomReport | undefined): string | undefined {
  if (!report?.series.length) return undefined;
  const gre = report.series.filter((s) => /phase|magnitude/i.test(s.type)).sort((a, b) => b.echoes - a.echoes)[0];
  const main = gre ?? report.series[0];
  const field = main.field_strength_t ? ` at ${+main.field_strength_t.toFixed(1)} T` : "";
  const what = gre ? `${main.echoes > 1 ? `${main.echoes}-echo ` : "single-echo "}GRE` : main.type.toLowerCase();
  return `${what}${field}`;
}

/** Plain words for a BIDS dataset: "1 subject · 5-echo GRE at 3 T". */
export function bidsSummary(report: ValidateReport | undefined): string | undefined {
  if (!report?.runs.length) return undefined;
  const run = report.runs[0];
  const n = report.subjects.length;
  const runs = report.runs.length > n ? ` · ${report.runs.length} runs` : "";
  return `${n} subject${n === 1 ? "" : "s"}${runs} · ${run.echoes}-echo GRE at ${+run.field_strength_t.toFixed(1)} T`;
}

/** A NIfTI file's role, from its name and its sidecar: "phase", "mask", "χ map"… */
export function niftiRole(vfs: Vfs, path: string): string | undefined {
  const name = path.split("/").pop()!.replace(/\.nii(\.gz)?$/i, "");
  let role: string | undefined;
  if (/Chimap|_chi\b|^chi|qsm$/i.test(name)) role = "χ map";
  else if (/mask/i.test(name)) role = "mask";
  else if (/R2starmap/i.test(name)) role = "R2* map";
  else if (/T2starmap/i.test(name)) role = "T2* map";
  else if (/R2primemap/i.test(name)) role = "R2′ map";
  else if (/R2map/i.test(name)) role = "R2 map";
  else if (/swi/i.test(name)) role = "SWI";
  else if (/dseg|aseg|seg$/i.test(name)) role = "segmentation";
  else if (/fieldmap|field|ppm|B0|tissue|localfield/i.test(name)) role = "field";
  else if (/part-phase|_ph(ase)?\b|phase/i.test(name)) role = "phase";
  else if (/part-mag|_mag\b|magnitude/i.test(name)) role = "magnitude";
  const sidecar = vfs.lookup(path.replace(/\.nii(\.gz)?$/i, ".json"));
  let echo = "";
  if (sidecar?.kind === "file" && sidecar.size < 1 << 20) {
    try {
      const json = JSON.parse(new TextDecoder().decode(sidecar.data.subarray(0, sidecar.size))) as Record<string, unknown>;
      const type = Array.isArray(json.ImageType) ? json.ImageType.map(String) : [];
      if (!role && type.some((t) => t === "P" || t === "PHASE")) role = "phase";
      if (!role && type.some((t) => t === "M" || t === "MAGNITUDE")) role = "magnitude";
      if (typeof json.EchoTime === "number" && (role === "phase" || role === "magnitude")) echo = ` · TE ${+(json.EchoTime * 1000).toFixed(1)} ms`;
    } catch {}
  }
  return role ? role + echo : undefined;
}

/**
 * Watches /data and keeps what each folder was recognised as. QSMxT is asked about a folder once
 * its files have stopped changing for a moment, one folder at a time.
 */
export class Recogniser {
  readonly found = new Map<string, Found>();
  private signatures = new Map<string, string>();
  private queue: string[] = [];
  private working = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listeners: (() => void)[] = [];

  constructor(private readonly vfs: Vfs, private readonly quiet: Quiet) {
    vfs.onChange((path) => { if (path.startsWith("/data")) this.soon(); });
  }

  onUpdate(listener: () => void): void {
    this.listeners.push(listener);
  }

  private updated(): void {
    for (const listener of this.listeners) listener();
  }

  soon(delay = 800): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.scan(), delay);
  }

  /** Looks at /data again, and asks QSMxT about what is new or changed. */
  scan(): void {
    const root = this.vfs.lookup("/data");
    if (root?.kind !== "dir") return;
    const seen = new Set<string>();
    const visit = (dir: DirNode, path: string, parentDicom: boolean) => {
      for (const [name, node] of dir.children) {
        if (node.kind !== "dir") continue;
        const child = `${path}/${name}`;
        const description = node.children.get("dataset_description.json");
        if (/\/derivatives\/qsmxt$/.test(child)) {
          seen.add(child);
          const s = summarise(node, false);
          this.found.set(child, { kind: "results", path: child, changed: s.newest });
          continue;
        }
        if (description?.kind === "file" && !child.includes("/derivatives/")) {
          seen.add(child);
          this.track(child, "bids", summarise(node, true));
          visit(node, child, false);
          continue;
        }
        if (!parentDicom) {
          const s = summarise(node, true);
          if (s.dicom > 0) {
            seen.add(child);
            this.track(child, "dicom", s);
            continue;
          }
        }
        visit(node, child, parentDicom);
      }
    };
    visit(root, "/data", false);
    for (const path of [...this.found.keys()]) if (!seen.has(path)) {
      this.found.delete(path);
      this.signatures.delete(path);
    }
    this.updated();
    void this.work();
  }

  private track(path: string, kind: "bids" | "dicom", s: Summary): void {
    const signature = `${kind}:${s.files}:${s.bytes}:${s.newest}`;
    const before = this.found.get(path);
    if (this.signatures.get(path) === signature && before?.kind === kind) return;
    this.signatures.set(path, signature);
    this.found.set(path, kind === "bids"
      ? { kind, path, status: "checking", changed: s.newest }
      : { kind, path, status: "checking", changed: s.newest, files: s.dicom });
    if (!this.queue.includes(path)) this.queue.push(path);
  }

  /** Asks QSMxT again about `path` (after a run changed it, say). */
  recheck(path: string): void {
    this.signatures.delete(path);
    this.soon(100);
  }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (let path = this.queue.shift(); path; path = this.queue.shift()) {
        const found = this.found.get(path);
        if (!found || found.kind === "results") continue;
        const signature = this.signatures.get(path);
        const result = found.kind === "bids"
          ? await this.quiet(["validate", path, "--json"])
          : await this.quiet(["dicom-convert", path, `${path}-bids`, "--dry-run", "--json"]);
        // Changed again while QSMxT looked: it is queued again.
        if (this.signatures.get(path) !== signature || this.found.get(path) !== found) continue;
        try {
          const report = JSON.parse(result.stdout);
          if (found.kind === "bids") {
            const r = report as ValidateReport;
            this.found.set(path, { ...found, status: r.qsm_ready ? "done" : "failed", report: r, error: r.qsm_ready ? undefined : r.problems[0] });
          } else {
            const r = report as DicomReport;
            this.found.set(path, { ...found, status: r.series.length ? "done" : "failed", report: r, error: r.series.length ? undefined : r.warnings[0] });
          }
        } catch {
          const why = result.stderr.trim().split("\n").pop() || `qsmxt exited with ${result.code}`;
          this.found.set(path, { ...found, status: "failed", error: why.replace(/\x1b\[[0-9;]*m/g, "") });
        }
        this.updated();
      }
    } finally {
      this.working = false;
    }
  }
}
