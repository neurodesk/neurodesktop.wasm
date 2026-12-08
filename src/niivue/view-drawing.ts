import type { Niivue } from "@niivue/niivue";
import type { NiivueHostIO } from "./host-io.ts";
import { baseName, isRemoteUrl, normalizeWorkspacePath } from "./layer-source.ts";
import { gzipNiftiBytes } from "./view-sidecars.ts";
import type { NiivueOpenSpec } from "./view-types.ts";

export interface DrawingSaverHost {
  nv: Niivue;
  io: NiivueHostIO;
  spec: NiivueOpenSpec;
  volumeWorkspacePaths: Map<string, string>;
  isDisposed: () => boolean;
  isReady: () => boolean;
  onSavedRoi: (roi: { maskPath: string; backgroundPath: string }) => void;
  showBanner: (msg: string, isError?: boolean, autoHideMs?: number) => void;
}

export interface DrawingSaver {
  saveDrawingToWorkspace: (targetPath?: string, opts?: { silent?: boolean }) => Promise<string>;
  exportDrawingBytes: () => Promise<{ bytes: Uint8Array; gzipped: boolean }>;
}

/**
 * Serializes ROI drawing saves and byte exports so overlapping save/export calls
 * never race on NiiVue's drawing buffer or overwrite the wrong background path.
 */
export function createDrawingSaver(host: DrawingSaverHost): DrawingSaver {
  const { nv, io, spec, volumeWorkspacePaths } = host;
  let roiSaveQueue: Promise<unknown> = Promise.resolve();

  async function saveDrawingToWorkspaceInner(
    targetPath?: string,
    opts?: { silent?: boolean },
  ): Promise<string> {
    if (host.isDisposed() || !host.isReady()) throw new Error("Viewer is not ready.");
    if (!io.writeFile) throw new Error("Workspace write bridge is unavailable.");
    // Capture the active workspace background volume path BEFORE any async write so switching
    // volumes mid-save cannot associate the ROI mask with a different background scan.
    const capturedBgId = nv.volumes[0]?.id;
    const capturedBgPath = capturedBgId ? volumeWorkspacePaths.get(capturedBgId) : undefined;
    const raw = await nv.saveImage({ filename: "", isSaveDrawing: true, volumeByIndex: 0 });
    if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
      throw new Error("No ROI drawing data to save yet (paint a stroke first).");
    }
    const canGzip = typeof CompressionStream === "function";
    const baseSpec = spec.volumes?.[0]?.path ?? spec.volumes?.[0]?.name ?? "drawing.nii.gz";
    const wsBase = isRemoteUrl(baseSpec) ? baseName(baseSpec) : normalizeWorkspacePath(baseSpec);
    const slash = wsBase.lastIndexOf("/");
    const dir = slash >= 0 ? wsBase.slice(0, slash) : "";
    const fileOnly = slash >= 0 ? wsBase.slice(slash + 1) : wsBase;
    const stem = fileOnly.replace(/\.(nii(\.gz)?|mgh|mgz|nrrd|mha|mif(\.gz)?)$/i, "") || "drawing";

    let dest: string;
    if (targetPath) {
      const normalized = normalizeWorkspacePath(targetPath);
      dest = io.outputPathFor ? io.outputPathFor(normalized).path : normalized;
    } else {
      const ext = canGzip ? ".nii.gz" : ".nii";
      const desiredName = `${stem}_roi${ext}`;
      const rawDest = io.uniquePath ? await io.uniquePath(dir, desiredName) : (dir ? `${dir}/${desiredName}` : desiredName);
      dest = io.outputPathFor ? io.outputPathFor(rawDest).path : rawDest;
    }

    const wantGzip = dest.toLowerCase().endsWith(".gz");
    if (wantGzip && !canGzip) {
      throw new Error("This browser does not support gzip CompressionStream; save with a .nii extension instead.");
    }
    const payload = wantGzip ? await gzipNiftiBytes(raw) : raw;
    await io.writeFile(dest, payload);
    if (!opts?.silent) {
      if (capturedBgPath && !dest.startsWith(".neurodesk-niivue/")) {
        host.onSavedRoi({ maskPath: dest, backgroundPath: capturedBgPath });
      }
      host.showBanner(`Saved ROI mask to /data/${dest}`, false, 4000);
    }
    return dest;
  }

  function saveDrawingToWorkspace(
    targetPath?: string,
    opts?: { silent?: boolean },
  ): Promise<string> {
    const run = roiSaveQueue.then(
      () => saveDrawingToWorkspaceInner(targetPath, opts),
      () => saveDrawingToWorkspaceInner(targetPath, opts),
    );
    roiSaveQueue = run.catch(() => {});
    return run;
  }

  async function exportDrawingBytesInner(): Promise<{ bytes: Uint8Array; gzipped: boolean }> {
    if (host.isDisposed() || !host.isReady()) throw new Error("Viewer is not ready.");
    const raw = await nv.saveImage({ filename: "", isSaveDrawing: true, volumeByIndex: 0 });
    if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
      throw new Error("No ROI drawing data to export yet.");
    }
    const canGzip = typeof CompressionStream === "function";
    if (canGzip) {
      return { bytes: await gzipNiftiBytes(raw), gzipped: true };
    }
    return { bytes: raw, gzipped: false };
  }

  function exportDrawingBytes(): Promise<{ bytes: Uint8Array; gzipped: boolean }> {
    const run = roiSaveQueue.then(
      () => exportDrawingBytesInner(),
      () => exportDrawingBytesInner(),
    );
    roiSaveQueue = run.catch(() => {});
    return run;
  }

  return {
    saveDrawingToWorkspace,
    exportDrawingBytes,
  };
}
