import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import type { NeurodeskBridge } from "./bridge.ts";
import {
  exportSessionBundleZip,
  importSessionBundleZip,
  MAX_SESSION_ZIP_BYTES,
  previewSessionBundleImport,
  type SessionBundleWorkspaceLike,
  type SessionImportConflictPolicy,
} from "./session-bundle.ts";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function triggerZipDownload(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

/** Adapts `NeurodeskBridge` into `SessionBundleWorkspaceLike` with LIVE host-mount checks. */
export function createBridgeSessionWorkspace(bridge: NeurodeskBridge): SessionBundleWorkspaceLike {
  const liveMountedRootFor = (path: string): string | undefined => {
    const root = path.replace(/^\/+/, "").split("/")[0] ?? "";
    if (!root) return undefined;
    const mounts = bridge.listLocalMounts?.() ?? [];
    return mounts.some((m) => m.name === root) ? root : undefined;
  };

  const walk = async (dir: string, pattern: RegExp, out: string[], depth: number): Promise<void> => {
    if (depth > 8 || out.length >= 2000) return;
    const entries = await bridge.list(dir).catch(() => []);
    for (const entry of entries) {
      if (entry.symlink) continue;
      if (entry.mounted || liveMountedRootFor(entry.path)) continue;
      if (entry.dir) {
        if (entry.name.startsWith(".")) continue;
        await walk(entry.path, pattern, out, depth + 1);
      } else if (pattern.test(entry.path)) {
        out.push(entry.path);
      }
    }
  };

  return {
    async find(pattern) {
      const out: string[] = [];
      await walk("", pattern, out, 0);
      return out;
    },
    read: (path) => bridge.read(path),
    write: (path, data) => {
      const mountedRoot = liveMountedRootFor(path);
      if (mountedRoot) {
        return Promise.reject(
          new Error(`Refusing to write session file into mounted host folder "/data/${mountedRoot}".`),
        );
      }
      return bridge.write(path, data);
    },
    async stat(path) {
      const st = await bridge.stat(path);
      if (!st) return undefined;
      return {
        type: st.symlink ? "symlink" : st.dir ? "dir" : "file",
        size: st.size,
        mtime: st.mtimeMs,
      };
    },
    mountedRootFor: liveMountedRootFor,
  };
}

export async function runExportSessionBundleDialog(bridge: NeurodeskBridge): Promise<void> {
  try {
    const ws = createBridgeSessionWorkspace(bridge);
    const { zipBytes, manifest, filename, skippedCount, truncated } = await exportSessionBundleZip(ws, {
      sourceView: "jupyter",
    });
    triggerZipDownload(zipBytes, filename);
    const pins = manifest.pinnedContainers.map((p) => p.container);
    const notes: string[] = [
      `Exported ${manifest.files.length} reproducible artifact(s) into ${filename} (${(zipBytes.byteLength / 1024).toFixed(1)} KiB).`,
    ];
    if (pins.length) notes.push(`Pinned containers: ${[...new Set(pins)].join(", ")}`);
    if (skippedCount > 0 || truncated) {
      notes.push(
        `Note: ${skippedCount} item(s) were skipped (mounted folders or size limits)${truncated ? "; bundle reached item/size cap" : ""}.`,
      );
    }
    await showDialog({
      title: "Session Bundle Exported",
      body: notes.join("\n"),
      buttons: [Dialog.okButton()],
    });
  } catch (err) {
    await showErrorMessage("Session Bundle Export Failed", errorMessage(err));
  }
}

function pickSessionZipFile(): Promise<File | undefined> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,.neurodesk-session.zip,application/zip";
    input.style.display = "none";
    document.body.append(input);
    let done = false;
    const finish = (file: File | undefined) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => finish(input.files?.[0]));
    input.addEventListener("cancel", () => finish(undefined));
    input.click();
  });
}

export async function runImportSessionBundleDialog(
  bridge: NeurodeskBridge,
  refreshFileBrowser: () => Promise<void>,
): Promise<void> {
  try {
    const file = await pickSessionZipFile();
    if (!file) return;
    if (file.size > MAX_SESSION_ZIP_BYTES) {
      throw new Error(
        `Session archive is ${(file.size / (1024 * 1024)).toFixed(1)} MiB (limit ${MAX_SESSION_ZIP_BYTES / (1024 * 1024)} MiB).`,
      );
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const ws = createBridgeSessionWorkspace(bridge);
    const { preview } = await previewSessionBundleImport(ws, bytes);
    if (preview.entries.length === 0) {
      await showDialog({
        title: "Empty Session Bundle",
        body: "No importable session artifacts were found in this archive.",
        buttons: [Dialog.okButton()],
      });
      return;
    }

    const lines = [
      `Bundle contains ${preview.entries.length} file(s) (${(preview.totalBytes / 1024).toFixed(1)} KiB).`,
    ];
    if (preview.conflicts.length > 0) {
      lines.push(
        `Existing conflicts (${preview.conflicts.length}): ${preview.conflicts.slice(0, 6).join(", ")}${preview.conflicts.length > 6 ? "…" : ""}`,
      );
    }
    if (preview.blocked.length > 0) {
      lines.push(`Blocked (mounted host folders / directories, skipped): ${preview.blocked.join(", ")}`);
    }
    if (preview.pinnedContainers.length > 0) {
      const uniquePins = [...new Set(preview.pinnedContainers.map((p) => p.container))];
      lines.push(`Pinned containers: ${uniquePins.join(", ")}`);
    }

    let policy: SessionImportConflictPolicy = "skip";
    if (preview.conflicts.length > 0) {
      const reply = await showDialog({
        title: "Import Session Bundle — Conflicts Detected",
        body: lines.join("\n"),
        buttons: [
          Dialog.cancelButton({ label: "Cancel" }),
          Dialog.okButton({ label: "Skip Conflicts" }),
          Dialog.warnButton({ label: "Overwrite Existing" }),
        ],
      });
      if (!reply.button.accept) return;
      policy = reply.button.label === "Overwrite Existing" ? "overwrite" : "skip";
    } else {
      const reply = await showDialog({
        title: "Import Session Bundle",
        body: lines.join("\n"),
        buttons: [
          Dialog.cancelButton({ label: "Cancel" }),
          Dialog.okButton({ label: "Import" }),
        ],
      });
      if (!reply.button.accept) return;
    }

    const res = await importSessionBundleZip(ws, bytes, {
      conflictPolicy: policy,
      expectedPreview: preview,
    });
    await refreshFileBrowser().catch(() => {});
    await showDialog({
      title: "Session Bundle Imported",
      body: `Imported ${res.written.length} file(s) into /data (${res.skipped.length} skipped, ${res.blocked.length} blocked).`,
      buttons: [Dialog.okButton()],
    });
  } catch (err) {
    await showErrorMessage("Session Bundle Import Failed", errorMessage(err));
  }
}
