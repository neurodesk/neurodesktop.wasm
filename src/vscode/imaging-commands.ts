import * as vscode from "vscode";
import type { Workspace } from "../app/files.ts";
import type { OpfsPersistence } from "../storage/opfs.ts";
import type { WorkspaceProvider } from "./files.ts";

export interface VsCodeImagingCommandDeps {
  workspace: Workspace;
  opfs: OpfsPersistence;
  files: WorkspaceProvider;
  errorText: (error: unknown) => string;
}

/**
 * Bounded BFS listing of `.nii` / `.nii.gz` files under `/data` (excluding hidden paths,
 * `node_modules`, and `.git`).
 */
export async function listWorkspaceNiftiFiles(
  workspace: VsCodeImagingCommandDeps["workspace"],
): Promise<string[]> {
  const found: string[] = [];
  const queue: string[] = [""];
  const visited = new Set<string>();
  while (queue.length > 0 && found.length < 150) {
    const dir = queue.shift()!;
    if (visited.has(dir)) continue;
    visited.add(dir);
    let entries;
    try {
      entries = await workspace.list(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.dir) {
        if (e.name !== "node_modules" && e.name !== ".git") queue.push(rel);
      } else if (/\.nii(\.gz)?$/i.test(e.name)) {
        found.push(rel);
      }
    }
  }
  return found.sort();
}

export async function runVsCodeAtlasVolumetry(deps: VsCodeImagingCommandDeps): Promise<void> {
  const { workspace, opfs, files, errorText } = deps;
  try {
    if (opfs.isReadOnly()) {
      void vscode.window.showWarningMessage(
        "This tab is read-only — reload to acquire the /data OPFS write lock before saving volumetry TSV.",
      );
      return;
    }
    const niftis = await listWorkspaceNiftiFiles(workspace);
    if (niftis.length < 2) {
      void vscode.window.showWarningMessage(
        "Need at least 2 NIfTI (.nii / .nii.gz) files in /data (a scalar volume and a label atlas).",
      );
      return;
    }
    const volumePath = await vscode.window.showQuickPick(niftis, {
      title: "Atlas Volumetry (1/2): Select Scalar Volume",
      placeHolder: "Choose primary scalar NIfTI volume under /data",
    });
    if (!volumePath) return;
    const labelPath = await vscode.window.showQuickPick(
      niftis.filter((p) => p !== volumePath),
      {
        title: "Atlas Volumetry (2/2): Select Label Atlas / Segmentation",
        placeHolder: "Choose integer label atlas NIfTI under /data",
      },
    );
    if (!labelPath) return;

    const { memoryOutputPathFor } = await import("../storage/mount-paths.ts");
    const redirected = memoryOutputPathFor(workspace, volumePath);
    const { computeVolumetryFromNiftiBytes, formatVolumetryTsv } = await import("../niivue/volumetry.ts");
    const [volBytes, lblBytes] = await Promise.all([workspace.read(volumePath), workspace.read(labelPath)]);
    if (!volBytes || !lblBytes) {
      throw new Error("Could not read selected NIfTI files from /data.");
    }
    const result = await computeVolumetryFromNiftiBytes(volBytes, lblBytes);
    const tsvBytes = new TextEncoder().encode(formatVolumetryTsv(result));

    const base = redirected.path;
    const slash = base.lastIndexOf("/");
    const dir = slash >= 0 ? base.slice(0, slash) : "derivatives";
    const stem = (slash >= 0 ? base.slice(slash + 1) : base).replace(/\.nii(\.gz)?$/i, "") || "volume";
    const destPath = await workspace.unique(dir || "derivatives", `${stem}_volumetry.tsv`);
    if (opfs.isReadOnly()) {
      throw new Error(
        "This tab became read-only while computing volumetry — reload to acquire the /data OPFS write lock before saving.",
      );
    }
    if (workspace.mountedRootFor?.(destPath) || workspace.isReadOnly(destPath)) {
      throw new Error(`Refusing to write volumetry TSV into mounted folder: /data/${destPath}`);
    }
    workspace.commitStagedMemoryFiles(
      new Map([[destPath, tsvBytes]]),
      new Map([[destPath, { existed: false }]]),
    );
    files.touched();
    void vscode.window.showInformationMessage(
      `Atlas volumetry complete: ${result.labelCount} label(s), ${result.totalLabeledVolumeMl.toFixed(2)} mL → /data/${destPath}.`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Atlas volumetry failed: ${errorText(error)}`);
  }
}

export async function runVsCodeVolumeMath(deps: VsCodeImagingCommandDeps): Promise<void> {
  const { workspace, opfs, files, errorText } = deps;
  try {
    if (opfs.isReadOnly()) {
      void vscode.window.showWarningMessage(
        "This tab is read-only — reload to acquire the /data OPFS write lock before saving volume math output.",
      );
      return;
    }
    const niftis = await listWorkspaceNiftiFiles(workspace);
    if (niftis.length === 0) {
      void vscode.window.showWarningMessage("No NIfTI (.nii / .nii.gz) files found in /data.");
      return;
    }
    const { computeVolumeMathNiftiBytes, DUAL_VOLUME_MATH_OPS, VOLUME_MATH_OPS } = await import(
      "../niivue/volume-math.ts"
    );
    const op = (await vscode.window.showQuickPick([...VOLUME_MATH_OPS], {
      title: "Zero-VM 3D Volume / Mask Math: Select Operation",
      placeHolder: "Choose volume math operation",
    })) as (typeof VOLUME_MATH_OPS)[number] | undefined;
    if (!op) return;

    const inputPath = await vscode.window.showQuickPick(niftis, {
      title: `Volume Math (${op}): Select Primary Input Volume`,
      placeHolder: "Choose primary .nii / .nii.gz under /data",
    });
    if (!inputPath) return;

    let secondPath: string | undefined;
    if (DUAL_VOLUME_MATH_OPS.has(op)) {
      secondPath = await vscode.window.showQuickPick(
        niftis.filter((p) => p !== inputPath),
        {
          title: `Volume Math (${op}): Select Secondary Mask/Volume`,
          placeHolder: "Choose secondary .nii / .nii.gz under /data",
        },
      );
      if (!secondPath) return;
    }

    let minThreshold: number | undefined;
    let maxThreshold: number | undefined;
    let radius: number | undefined;
    if (op === "threshold" || op === "binarize") {
      const rawMin = await vscode.window.showInputBox({
        title: `Volume Math (${op}): Minimum Threshold`,
        prompt: "Enter lower intensity bound (leave blank for unbounded lower)",
        value: "50",
      });
      if (rawMin === undefined) return;
      if (rawMin.trim()) minThreshold = Number(rawMin.trim());
      const rawMax = await vscode.window.showInputBox({
        title: `Volume Math (${op}): Maximum Threshold (Optional)`,
        prompt: "Enter upper intensity bound (leave blank for unbounded upper)",
        value: "",
      });
      if (rawMax === undefined) return;
      if (rawMax.trim()) maxThreshold = Number(rawMax.trim());
    } else if (op === "erode" || op === "dilate") {
      const rawR = await vscode.window.showInputBox({
        title: `Volume Math (${op}): Spherical Radius (1–5 voxels)`,
        value: "1",
      });
      if (rawR === undefined) return;
      radius = Math.max(1, Math.min(5, Math.trunc(Number(rawR.trim()) || 1)));
    }

    const { memoryOutputPathFor } = await import("../storage/mount-paths.ts");
    const redirected = memoryOutputPathFor(workspace, inputPath);
    const [primaryBytes, secondaryBytes] = await Promise.all([
      workspace.read(inputPath),
      secondPath ? workspace.read(secondPath) : Promise.resolve(undefined),
    ]);
    if (!primaryBytes || (secondPath && !secondaryBytes)) {
      throw new Error("Could not read input NIfTI file(s) from /data.");
    }
    const computed = await computeVolumeMathNiftiBytes({
      op,
      primaryBytes,
      secondaryBytes,
      minThreshold,
      maxThreshold,
      radius,
      gzip: true,
    });
    const base = redirected.path;
    const slash = base.lastIndexOf("/");
    const dir = slash >= 0 ? base.slice(0, slash) : "derivatives";
    const stem = (slash >= 0 ? base.slice(slash + 1) : base).replace(/\.nii(\.gz)?$/i, "") || "volume";
    const ext = computed.gzipped ? ".nii.gz" : ".nii";
    const destPath = await workspace.unique(dir || "derivatives", `${stem}_${op}${ext}`);
    if (opfs.isReadOnly()) {
      throw new Error(
        "This tab became read-only while computing volume math — reload to acquire the /data OPFS write lock before saving.",
      );
    }
    if (workspace.mountedRootFor?.(destPath) || workspace.isReadOnly(destPath)) {
      throw new Error(`Refusing to write volume math output into mounted folder: /data/${destPath}`);
    }
    workspace.commitStagedMemoryFiles(
      new Map([[destPath, computed.bytes]]),
      new Map([[destPath, { existed: false }]]),
    );
    files.touched();
    void vscode.window.showInformationMessage(
      `Volume math (${op}) saved to /data/${destPath} (${computed.nonzeroVoxels.toLocaleString()} vox · ${computed.datatype}).`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Volume math failed: ${errorText(error)}`);
  }
}
