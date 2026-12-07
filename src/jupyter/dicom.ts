import type { Workspace } from "../app/files.ts";

export const MAX_DICOM_INPUT_BYTES = 512 * 1024 * 1024;
const MAX_DICOM_LOG_CHARS = 32_768;

export interface DicomConvertResult {
  outputDir: string;
  files: string[];
  firstVolume?: string;
  log: string;
  exitCode?: number;
  partialWarning?: string;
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

async function readWorkspaceFileBounded(
  workspace: Workspace,
  wsPath: string,
  budget: { totalBytes: number },
  knownSize?: number,
): Promise<Uint8Array> {
  const remaining = MAX_DICOM_INPUT_BYTES - budget.totalBytes;
  if (remaining <= 0 || (knownSize !== undefined && knownSize > remaining)) {
    throw new Error(
      `DICOM input exceeds maximum size (${Math.round(MAX_DICOM_INPUT_BYTES / (1024 * 1024))} MiB). Convert one session or subject at a time.`,
    );
  }
  const st = knownSize === undefined ? await workspace.stat(wsPath) : undefined;
  if (st?.size !== undefined && st.size > remaining) {
    throw new Error(
      `DICOM input exceeds maximum size (${Math.round(MAX_DICOM_INPUT_BYTES / (1024 * 1024))} MiB). Convert one session or subject at a time.`,
    );
  }
  // Read at most `remaining + 1` bytes so a mounted file that grows after stat() cannot exhaust memory.
  const bytes = await workspace.readRange(wsPath, 0, remaining + 1);
  if (bytes.byteLength > remaining) {
    throw new Error(
      `DICOM input exceeds maximum size (${Math.round(MAX_DICOM_INPUT_BYTES / (1024 * 1024))} MiB). Convert one session or subject at a time.`,
    );
  }
  budget.totalBytes += bytes.byteLength;
  return bytes;
}

async function collectWorkspaceFiles(
  workspace: Workspace,
  wsPath: string,
  relPrefix: string,
  out: File[],
  budget: { totalBytes: number },
): Promise<void> {
  for (const entry of await workspace.list(wsPath)) {
    if (entry.name.startsWith(".")) continue;
    const inner = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.dir) {
      await collectWorkspaceFiles(workspace, entry.path, inner, out, budget);
    } else if (!entry.symlink) {
      const bytes = await readWorkspaceFileBounded(workspace, entry.path, budget, entry.size);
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
  options: { requireCleanExit?: boolean } = {},
): Promise<DicomConvertResult> {
  if (!inputFiles.length) throw new Error("No DICOM files selected.");
  let totalInputBytes = 0;
  for (const f of inputFiles) {
    totalInputBytes += f.size;
    if (totalInputBytes > MAX_DICOM_INPUT_BYTES) {
      throw new Error(
        `DICOM input exceeds maximum size (${Math.round(MAX_DICOM_INPUT_BYTES / (1024 * 1024))} MiB). Convert one session or subject at a time.`,
      );
    }
  }
  const { convert } = await import("@niivue/dcm2niix");
  let logText = "";
  const result = await convert(inputFiles, {
    args: ["-z", "y", "-b", "y", "-ba", "y"],
    onLog: (text) => {
      if (logText.length < MAX_DICOM_LOG_CHARS) {
        logText += (logText ? "\n" : "") + text;
        if (logText.length > MAX_DICOM_LOG_CHARS) {
          logText = `${logText.slice(0, MAX_DICOM_LOG_CHARS)}\n…[log truncated]`;
        }
      }
    },
  });
  const trimmedLog = logText.trim();
  if (result.exitCode !== 0 && (result.files.length === 0 || options.requireCleanExit)) {
    throw new Error(trimmedLog || `dcm2niix exited with status ${result.exitCode}`);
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
  const partialWarning =
    result.exitCode !== 0 && written.length > 0
      ? `dcm2niix exited with status ${result.exitCode} after producing ${written.length} file(s); review outputs carefully before committing.`
      : undefined;
  return {
    outputDir: cleanOut,
    files: written,
    firstVolume,
    log: trimmedLog,
    exitCode: result.exitCode,
    partialWarning,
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
  const budget = { totalBytes: 0 };
  if (st.type === "dir" || workspace.folders.has(cleanSrc)) {
    const base = cleanSrc.split("/").pop() || "dicom";
    await collectWorkspaceFiles(workspace, cleanSrc, base, files, budget);
  } else {
    const bytes = await readWorkspaceFileBounded(workspace, cleanSrc, budget, st.size);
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
