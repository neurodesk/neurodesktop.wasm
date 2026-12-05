import type { Workspace } from "../app/files.ts";

export interface DicomConvertResult {
  outputDir: string;
  files: string[];
  firstVolume?: string;
  log: string;
}

function normalize(raw: string): string {
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") throw new Error(`Invalid path: ${raw}`);
    parts.push(part);
  }
  return parts.join("/");
}

async function ensureDirs(workspace: Workspace, wsPath: string): Promise<void> {
  const parts = wsPath.split("/").slice(0, -1);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!(await workspace.exists(cur))) await workspace.mkdir(cur);
  }
}

async function collectWorkspaceFiles(
  workspace: Workspace,
  wsPath: string,
  relPrefix: string,
  out: File[],
): Promise<void> {
  for (const entry of await workspace.list(wsPath)) {
    if (entry.name.startsWith(".")) continue;
    const inner = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.dir) {
      await collectWorkspaceFiles(workspace, entry.path, inner, out);
    } else if (!entry.symlink) {
      const bytes = await workspace.read(entry.path);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      out.push(Object.assign(new File([copy], entry.name), { _webkitRelativePath: inner }));
    }
  }
}

async function runDcm2niix(
  workspace: Workspace,
  inputFiles: File[],
  outputDir: string,
): Promise<DicomConvertResult> {
  if (!inputFiles.length) throw new Error("No DICOM files selected.");
  const { convert } = await import("@niivue/dcm2niix");
  const logs: string[] = [];
  const result = await convert(inputFiles, {
    args: ["-z", "y", "-b", "y"],
    onLog: (text) => { logs.push(text); },
  });
  if (result.exitCode !== 0 && result.files.length === 0) {
    throw new Error(logs.join("\n").trim() || `dcm2niix exited with status ${result.exitCode}`);
  }
  const cleanOut = normalize(outputDir);
  if (cleanOut && !(await workspace.exists(cleanOut))) {
    await ensureDirs(workspace, cleanOut);
    await workspace.mkdir(cleanOut);
  }
  const written: string[] = [];
  for (const file of result.files) {
    const rel = normalize(file.relativePath || file.name);
    if (!rel) continue;
    const dest = cleanOut ? `${cleanOut}/${rel}` : rel;
    await ensureDirs(workspace, dest);
    await workspace.write(dest, new Uint8Array(await file.arrayBuffer()));
    written.push(dest);
  }
  const firstVolume = written.find((p) => /\.nii(\.gz)?$/i.test(p));
  return {
    outputDir: cleanOut,
    files: written,
    firstVolume,
    log: logs.join("\n").trim(),
  };
}

/**
 * Converts a DICOM file or folder inside `/data` into BIDS-ready `.nii.gz` + `.json`
 * via `@niivue/dcm2niix` WebAssembly (no Linux VM required).
 */
export async function convertDicomInWorkspace(
  workspace: Workspace,
  sourcePath: string,
  outputDir?: string,
): Promise<DicomConvertResult> {
  const cleanSrc = normalize(sourcePath);
  if (!cleanSrc) throw new Error("Select a DICOM file or folder inside /data.");
  const st = await workspace.stat(cleanSrc);
  const files: File[] = [];
  if (st.type === "dir" || workspace.folders.has(cleanSrc)) {
    const base = cleanSrc.split("/").pop() || "dicom";
    await collectWorkspaceFiles(workspace, cleanSrc, base, files);
  } else {
    const bytes = await workspace.read(cleanSrc);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    files.push(new File([copy], cleanSrc.split("/").pop() || "scan.dcm"));
  }
  let defaultOut: string;
  if (outputDir) {
    defaultOut = outputDir;
  } else {
    const slash = cleanSrc.lastIndexOf("/");
    const parentDir = slash >= 0 ? cleanSrc.slice(0, slash) : "";
    const leaf = slash >= 0 ? cleanSrc.slice(slash + 1) : cleanSrc;
    const baseName = `${leaf.replace(/\.[^/.]+$/, "")}_nifti`;
    defaultOut = await workspace.unique(parentDir, baseName);
  }
  return runDcm2niix(workspace, files, defaultOut);
}

/**
 * Prompts the browser file picker (or accepts a `File[]` list) and converts local
 * DICOM files directly into `/data/<outputDir>` via `@niivue/dcm2niix` WebAssembly.
 */
export async function pickAndConvertLocalDicoms(
  workspace: Workspace,
  folderMode = true,
): Promise<DicomConvertResult | undefined> {
  const files = await new Promise<File[]>((resolve) => {
    let settled = false;
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (folderMode) {
      input.setAttribute("webkitdirectory", "");
    }
    input.style.display = "none";
    let focusTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (list: File[]) => {
      if (settled) return;
      settled = true;
      if (focusTimer) clearTimeout(focusTimer);
      window.removeEventListener("focus", onFocus);
      input.remove();
      resolve(list);
    };
    const onFocus = () => {
      // Fallback for browsers that do not emit the HTMLInputElement `cancel` event.
      focusTimer = setTimeout(() => finish(Array.from(input.files ?? [])), 500);
    };
    input.addEventListener("change", () => finish(Array.from(input.files ?? [])));
    input.addEventListener("cancel", () => finish([]));
    window.addEventListener("focus", onFocus);
    document.body.append(input);
    input.click();
  });
  if (!files.length) return undefined;
  const firstRel = (files[0] as File & { webkitRelativePath?: string }).webkitRelativePath ?? "";
  const rawFolder = firstRel.includes("/") ? firstRel.split("/")[0] : "dicom";
  const safeFolder = rawFolder.replace(/[^A-Za-z0-9._-]/g, "_") || "dicom";
  const outDir = await workspace.unique("", `${safeFolder}_nifti`);
  return runDcm2niix(workspace, files, outDir);
}
