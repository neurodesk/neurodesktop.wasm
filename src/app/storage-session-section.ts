import type { OpfsPersistence } from "../storage/opfs.ts";
import { formatSize, type Workspace } from "./files.ts";
import { ask } from "./ui.ts";

export interface StorageSessionSectionDeps {
  workspace: Workspace;
  opfs: OpfsPersistence;
  refreshWorkspace: () => Promise<void>;
  refreshStoragePopover: (force?: boolean) => Promise<void>;
  setStorageNote: (text: string) => void;
  errorText: (error: unknown) => string;
}

/**
 * Wires the Containers view Storage popover Session & Workshop Share controls:
 * - `#storage-export-session`
 * - `#storage-import-session` / `#storage-import-session-input`
 * - `#storage-share-workshop`
 */
export function wireStorageSessionSection(deps: StorageSessionSectionDeps): void {
  const { workspace, opfs, refreshWorkspace, refreshStoragePopover, setStorageNote, errorText } = deps;
  const exportSessionBtn = document.querySelector<HTMLButtonElement>("#storage-export-session");
  const importSessionBtn = document.querySelector<HTMLButtonElement>("#storage-import-session");
  const shareWorkshopBtn = document.querySelector<HTMLButtonElement>("#storage-share-workshop");
  const importSessionInput = document.querySelector<HTMLInputElement>("#storage-import-session-input");

  exportSessionBtn?.addEventListener("click", () => {
    exportSessionBtn.disabled = true;
    void (async () => {
      const [{ exportSessionBundleZip }, { triggerZipDownload }] = await Promise.all([
        import("../session-bundle.ts"),
        import("./session-dialog.ts"),
      ]);
      const { zipBytes, manifest, filename, skippedCount, truncated } = await exportSessionBundleZip(workspace, {
        sourceView: "containers",
      });
      triggerZipDownload(zipBytes, filename);
      const pins = [...new Set(manifest.pinnedContainers.map((p) => p.container))];
      const skipNote = skippedCount > 0 || truncated ? ` · ${skippedCount} skipped` : "";
      setStorageNote(
        `Exported ${manifest.files.length} artifact(s) into ${filename} (${formatSize(zipBytes.byteLength)})${skipNote}${pins.length ? ` · pins: ${pins.join(", ")}` : ""}.`,
      );
    })()
      .catch((err) => setStorageNote(`Session export failed: ${errorText(err)}`))
      .finally(() => {
        exportSessionBtn.disabled = false;
      });
  });

  importSessionBtn?.addEventListener("click", () => {
    if (opfs.isReadOnly()) {
      setStorageNote("Tab is read-only — reload to take the /data write lock before importing a session.");
      return;
    }
    importSessionInput?.click();
  });

  shareWorkshopBtn?.addEventListener("click", () => {
    void import("../storage/workshop-link-dialog.ts")
      .then(({ openWorkshopLinkDialog }) =>
        openWorkshopLinkDialog({
          defaultView: "containers",
          onExportSession: async () => {
            const [{ exportSessionBundleZip }, { triggerZipDownload }] = await Promise.all([
              import("../session-bundle.ts"),
              import("./session-dialog.ts"),
            ]);
            const { zipBytes, manifest, filename } = await exportSessionBundleZip(workspace, {
              sourceView: "containers",
            });
            triggerZipDownload(zipBytes, filename);
            return `Exported ${manifest.files.length} file(s) → ${filename} (${formatSize(zipBytes.byteLength)})`;
          },
        }),
      )
      .catch((err) => setStorageNote(`Workshop link builder failed: ${errorText(err)}`));
  });

  importSessionInput?.addEventListener("change", () => {
    const file = importSessionInput.files?.[0];
    importSessionInput.value = "";
    if (!file) return;
    if (importSessionBtn) importSessionBtn.disabled = true;
    void (async () => {
      const [{ MAX_SESSION_ZIP_BYTES, previewSessionBundleImport, importSessionBundleZip }, { askSessionConflictAction }] =
        await Promise.all([import("../session-bundle.ts"), import("./session-dialog.ts")]);
      if (file.size > MAX_SESSION_ZIP_BYTES) {
        throw new Error(
          `Session archive is ${formatSize(file.size)} (limit ${formatSize(MAX_SESSION_ZIP_BYTES)}).`,
        );
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { preview } = await previewSessionBundleImport(workspace, bytes);
      if (preview.entries.length === 0) {
        setStorageNote("Session bundle contained no importable artifacts.");
        return;
      }
      const conflictText =
        preview.conflicts.length > 0
          ? ` ${preview.conflicts.length} existing file(s) conflict (${preview.conflicts.slice(0, 4).join(", ")}${preview.conflicts.length > 4 ? "…" : ""}).`
          : "";
      const blockedText =
        preview.blocked.length > 0
          ? ` ${preview.blocked.length} path(s) targeting mounted local folders or directories will be skipped.`
          : "";
      let policy: "skip" | "overwrite" = "skip";
      if (preview.conflicts.length > 0) {
        const choice = await askSessionConflictAction(
          `Import ${preview.entries.length} session file(s) (${formatSize(preview.totalBytes)})?${conflictText}${blockedText}`,
        );
        if (choice === "cancel") {
          setStorageNote("Session import cancelled.");
          return;
        }
        policy = choice;
      } else {
        const ok = await ask(
          `Import ${preview.entries.length} session file(s) (${formatSize(preview.totalBytes)}) into /data?${blockedText}`,
          { confirm: "Import Session", cancel: "Cancel" },
        );
        if (!ok) {
          setStorageNote("Session import cancelled.");
          return;
        }
      }
      const res = await importSessionBundleZip(workspace, bytes, {
        conflictPolicy: policy,
        expectedPreview: preview,
        canWrite: () => !opfs.isReadOnly(),
      });
      await refreshWorkspace();
      await refreshStoragePopover();
      const pins = [...new Set(res.pinnedContainers.map((p) => p.container))];
      setStorageNote(
        `Imported ${res.written.length} file(s) (${res.skipped.length} skipped, ${res.blocked.length} blocked)${pins.length ? ` · pins: ${pins.join(", ")}` : ""}.`,
      );
    })()
      .catch((err) => setStorageNote(`Session import failed: ${errorText(err)}`))
      .finally(() => {
        if (importSessionBtn) importSessionBtn.disabled = false;
      });
  });
}
