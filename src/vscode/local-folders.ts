import * as vscode from "vscode";
import { formatSize, type Workspace } from "../app/files.ts";
import { localFolderActions } from "../storage/local-folder-actions.ts";
import type { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import type { WorkspaceProvider } from "./files.ts";

/**
 * Extracts a strict `/data/...` relative path from a VS Code `file:` URI,
 * rejecting foreign schemes, `/data2/...` prefix lookalikes, traversal, and NUL.
 */
export function workspaceRelPathFromUri(uri: vscode.Uri): string {
  if (uri.scheme !== "file") {
    throw new Error(`Unsupported URI scheme "${uri.scheme}:"; only files under /data are supported.`);
  }
  const raw = uri.path;
  if (raw.includes("\0")) {
    throw new Error(`Invalid path "${raw}".`);
  }
  if (!raw.startsWith("/data/")) {
    throw new Error(`Path "${raw}" is outside /data.`);
  }
  const rel = raw.slice("/data/".length).replace(/\/+$/g, "");
  if (!rel) throw new Error("Expected a file or folder inside /data.");
  const segs = rel.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) {
    throw new Error(`Invalid workspace path "${raw}".`);
  }
  return rel;
}

export interface VsCodeLocalFoldersOptions {
  workspace: Workspace;
  localMounts: LazyLocalMounts;
  files: WorkspaceProvider;
  errorText: (error: unknown) => string;
}

/**
 * Registers local folder mount, manage, Copy-to-Workspace, and Export-to-Local-Folder
 * commands in `vscode.html`, keeping `mount-transfer.ts` and `local-mounts.ts` strictly lazy.
 */
export function registerVsCodeLocalFolders(options: VsCodeLocalFoldersOptions): void {
  const { workspace, localMounts, files, errorText } = options;

  // Keep VS Code Explorer synchronized on mount/unmount/cross-tab broadcast changes.
  localMounts.onChange((event) => {
    if (event.type === "notice" && event.reason) {
      void vscode.window.showWarningMessage(event.reason);
      return;
    }
    if (event.name) {
      files.changed(event.name);
    }
    files.touched();
  });

  interface BoundMountSelection {
    alias: string;
    mountId: number;
  }

  const runCopyToWorkspace = async (uriOrPreset?: vscode.Uri | BoundMountSelection): Promise<void> => {
    if (!localMounts.loaded) {
      await localMounts.restore().catch(() => {});
    }
    const mounted = localMounts.list();
    if (!mounted.length) {
      if (uriOrPreset && !(uriOrPreset instanceof vscode.Uri)) {
        throw new Error(`Local folder "${uriOrPreset.alias}" is no longer mounted; please re-select it.`);
      }
      void vscode.window.showInformationMessage("Mount a local folder first to copy files into /data.");
      return;
    }

    let sourcePath: string;
    let initialMountName: string;
    let initialMountId: number;

    if (uriOrPreset instanceof vscode.Uri) {
      const rel = workspaceRelPathFromUri(uriOrPreset);
      const rootSeg = rel.split("/")[0] ?? "";
      const mount = localMounts.get(rootSeg);
      if (!mount) {
        void vscode.window.showWarningMessage(
          `"/data/${rel}" is already in the in-memory workspace (not inside a mounted local folder).`,
        );
        return;
      }
      sourcePath = rel;
      initialMountName = mount.name;
      initialMountId = mount.mountId;
    } else if (uriOrPreset) {
      const alias = uriOrPreset.alias.replace(/^\/+|\/+$/g, "");
      const mount = localMounts.get(alias);
      if (!mount || mount.mountId !== uriOrPreset.mountId) {
        throw new Error(`Local folder "${alias}" changed or was unmounted; please re-select it.`);
      }
      sourcePath = alias;
      initialMountName = mount.name;
      initialMountId = mount.mountId;
    } else {
      const picked = await vscode.window.showQuickPick(
        mounted.map((m) => ({
          label: `$(folder) /data/${m.name}`,
          description: m.access === "readwrite" ? "Read-Write" : "Read-Only",
          detail: "Copy this mounted folder into the in-memory /data workspace",
          mount: m,
        })),
        { title: "Copy Local Folder to /data Workspace" },
      );
      if (!picked) return;
      const current = localMounts.get(picked.mount.name);
      if (!current || current.mountId !== picked.mount.mountId) {
        throw new Error(`Local folder "${picked.mount.name}" changed or was unmounted; please retry.`);
      }
      sourcePath = current.name;
      initialMountName = current.name;
      initialMountId = current.mountId;
    }

    const { planCopyToWorkspace, commitCopyToWorkspace } = await import("../storage/mount-transfer.ts");
    const plan = await planCopyToWorkspace(workspace, sourcePath, { localMounts });
    if (plan.mountName !== initialMountName || plan.mountId !== initialMountId) {
      throw new Error(`Local folder "${initialMountName}" changed while planning copy; please retry.`);
    }
    if (plan.items.length === 0) {
      void vscode.window.showInformationMessage(
        `No files found to copy from /data/${plan.sourcePath}${plan.skippedCount ? ` (${plan.skippedCount} skipped)` : ""}.`,
      );
      return;
    }
    if (plan.exceedsBudget) {
      void vscode.window.showErrorMessage(
        `Selection (${formatSize(plan.totalBytes)}) exceeds the workspace RAM budget (${formatSize(plan.budgetBytes)}). Select a smaller subfolder or browse read-only.`,
      );
      return;
    }

    const skipNote = plan.skippedCount > 0 ? ` (${plan.skippedCount} special/symlink entries skipped)` : "";
    const confirm = await vscode.window.showInformationMessage(
      `Copy ${plan.items.length} file(s) (${formatSize(plan.totalBytes)}) from /data/${plan.sourcePath} into /data/${plan.destRoot}?${skipNote}`,
      { modal: true },
      "Copy to /data",
    );
    if (confirm !== "Copy to /data") return;

    const currentAfterConfirm = localMounts.get(initialMountName);
    if (!currentAfterConfirm || currentAfterConfirm.mountId !== initialMountId) {
      throw new Error(`Local folder "${initialMountName}" changed before copy started; please retry.`);
    }

    const abort = new AbortController();
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Copying to /data/${plan.destRoot}…`,
        cancellable: true,
      },
      async (progress, token) => {
        const cancelSub = token.onCancellationRequested(() => abort.abort());
        let lastPct = 0;
        try {
          return await commitCopyToWorkspace(workspace, plan, {
            localMounts,
            signal: abort.signal,
            onProgress: (done, total, currentFile) => {
              const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 100;
              const inc = Math.max(0, pct - lastPct);
              lastPct = pct;
              progress.report({ increment: inc, message: `${formatSize(done)} / ${formatSize(total)} · ${currentFile}` });
            },
          });
        } finally {
          cancelSub.dispose();
        }
      },
    );

    files.touched();
    void vscode.window.showInformationMessage(
      `Copied ${res.copiedFiles.length} file(s) (${formatSize(res.totalBytes)}) into /data/${res.destRoot}.`,
    );
  };

  const runExportToLocalFolder = async (
    uriOrPath?: vscode.Uri | string,
    presetMount?: BoundMountSelection,
  ): Promise<void> => {
    if (!localMounts.loaded) {
      await localMounts.restore().catch(() => {});
    }
    const fsaMounts = localMounts.list().filter((m) => m.kind === "fsa");
    if (presetMount) {
      const bound = fsaMounts.find((m) => m.name === presetMount.alias && m.mountId === presetMount.mountId);
      if (!bound) {
        throw new Error(`Local folder "${presetMount.alias}" changed or was unmounted; please re-select it.`);
      }
    } else if (!fsaMounts.length) {
      void vscode.window.showInformationMessage(
        "Mount a local folder (File System Access API) first to export files from /data.",
      );
      return;
    }

    let sourcePath: string;
    if (uriOrPath instanceof vscode.Uri) {
      const rel = workspaceRelPathFromUri(uriOrPath);
      const rootSeg = rel.split("/")[0] ?? "";
      if (workspace.folders.has(rootSeg)) {
        void vscode.window.showWarningMessage(
          `"/data/${rel}" is already inside mounted local folder "${rootSeg}". Select an in-memory /data file or folder to export.`,
        );
        return;
      }
      sourcePath = rel;
    } else if (typeof uriOrPath === "string" && uriOrPath.trim()) {
      sourcePath = uriOrPath.replace(/^\/+|\/+$/g, "");
    } else {
      const memEntries = workspace.memory
        .list("/")
        .filter((name) => !name.startsWith(".") && !workspace.folders.has(name));
      if (!memEntries.length) {
        void vscode.window.showInformationMessage("No in-memory files or folders in /data to export.");
        return;
      }
      const pickedSrc = await vscode.window.showQuickPick(
        memEntries.map((name) => {
          const st = workspace.memory.stat(`/${name}`);
          return {
            label: `${st?.type === "dir" ? "$(folder)" : "$(file)"} /data/${name}`,
            description: st?.type === "dir" ? "Folder" : formatSize(st?.size ?? 0),
            path: name,
          };
        }),
        { title: "Export /data File or Folder to Local Folder" },
      );
      if (!pickedSrc) return;
      sourcePath = pickedSrc.path;
    }

    let targetMount: ReturnType<typeof localMounts.list>[number] | undefined;
    if (presetMount) {
      const freshFsa = localMounts.list().filter((m) => m.kind === "fsa");
      targetMount = freshFsa.find((m) => m.name === presetMount.alias && m.mountId === presetMount.mountId);
      if (!targetMount) {
        throw new Error(`Local folder "${presetMount.alias}" changed or was unmounted; please re-select it.`);
      }
    } else {
      const freshFsa = localMounts.list().filter((m) => m.kind === "fsa");
      if (!freshFsa.length) {
        void vscode.window.showInformationMessage(
          "Mount a local folder (File System Access API) first to export files from /data.",
        );
        return;
      }
      if (freshFsa.length === 1) {
        targetMount = freshFsa[0];
      } else {
        const pickedMount = await vscode.window.showQuickPick(
          freshFsa.map((m) => ({
            label: `$(folder) /data/${m.name}`,
            description: m.access === "readwrite" ? "Read-Write" : "Read-Only (one-shot write permission)",
            mount: m,
          })),
          { title: `Choose Destination Local Folder for /data/${sourcePath}` },
        );
        if (!pickedMount) return;
        const current = localMounts.get(pickedMount.mount.name);
        if (!current || current.mountId !== pickedMount.mount.mountId || current.kind !== "fsa") {
          throw new Error(`Local folder "${pickedMount.mount.name}" changed or was unmounted; please retry.`);
        }
        targetMount = current;
      }
    }

    // Bind alias AND mountId BEFORE planning and confirmation.
    const boundMountName = targetMount.name;
    const boundMountId = targetMount.mountId;

    const { planWriteBack, commitWriteBack } = await import("../storage/mount-transfer.ts");
    const plan = await planWriteBack(workspace, localMounts, sourcePath, boundMountName);
    if (plan.mountName !== boundMountName || plan.mountId !== boundMountId) {
      throw new Error(`Local folder "${boundMountName}" changed while planning export; please retry.`);
    }
    if (plan.items.length === 0) {
      void vscode.window.showInformationMessage(`No files found under /data/${plan.sourcePath} to export.`);
      return;
    }

    const skipNote = plan.skippedSymlinks > 0 ? ` (${plan.skippedSymlinks} symlink(s) skipped)` : "";
    let conflictPolicy: "skip" | "overwrite" = "skip";
    if (plan.overwriteCount > 0) {
      const choice = await vscode.window.showWarningMessage(
        `Export ${plan.items.length} file(s) (${formatSize(plan.totalBytes)}) from /data/${plan.sourcePath} to local folder "${plan.mountName}"? ${plan.overwriteCount} existing host file(s) conflict.${skipNote} Host files are never deleted.`,
        { modal: true },
        "Skip Existing",
        `Overwrite ${plan.overwriteCount} Listed`,
      );
      if (!choice) return;
      conflictPolicy = choice.startsWith("Overwrite") ? "overwrite" : "skip";
    } else {
      const choice = await vscode.window.showInformationMessage(
        `Export ${plan.items.length} file(s) (${formatSize(plan.totalBytes)}) from /data/${plan.sourcePath} to local folder "${plan.mountName}"?${skipNote} Existing host files are never deleted.`,
        { modal: true },
        "Export",
      );
      if (choice !== "Export") return;
    }

    const currentAfterConfirm = localMounts.get(boundMountName);
    if (!currentAfterConfirm || currentAfterConfirm.mountId !== boundMountId) {
      throw new Error(`Local folder "${boundMountName}" changed before export started; please retry.`);
    }

    const abort = new AbortController();
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Exporting to "${plan.mountName}"…`,
        cancellable: true,
      },
      async (progress, token) => {
        const cancelSub = token.onCancellationRequested(() => abort.abort());
        let lastPct = 0;
        try {
          return await commitWriteBack(workspace, localMounts, plan, {
            conflictPolicy,
            signal: abort.signal,
            onProgress: (done, total, currentFile) => {
              const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 100;
              const inc = Math.max(0, pct - lastPct);
              lastPct = pct;
              progress.report({ increment: inc, message: `${formatSize(done)} / ${formatSize(total)} · ${currentFile}` });
            },
          });
        } finally {
          cancelSub.dispose();
        }
      },
    );

    files.changed(boundMountName);
    files.touched();

    const parts = [`${res.written.length} written`];
    if (res.skipped.length) parts.push(`${res.skipped.length} skipped`);
    if (res.failed.length) parts.push(`${res.failed.length} failed`);
    if (abort.signal.aborted) parts.push("cancelled (already written files remain on disk)");
    const summary = `Export to "${plan.mountName}": ${parts.join(", ")}.`;
    if (res.failed.length) {
      void vscode.window.showWarningMessage(`${summary} First error: ${res.failed[0].path}: ${res.failed[0].error}`);
    } else {
      void vscode.window.showInformationMessage(summary);
    }
  };

  vscode.commands.registerCommand("neurodesk.mountFolder", async () => {
    if (localMounts.capability === "none") {
      void vscode.window.showErrorMessage("This browser cannot share local folders.");
      return;
    }
    try {
      const modePick = localMounts.capability === "fsa"
        ? await vscode.window.showQuickPick(
            [
              { label: "$(lock) Mount Read-Only (Recommended)", detail: "Browse multi-GB datasets safely with zero copies into browser storage", access: "read" as const },
              { label: "$(edit) Mount Read-Write", detail: "Allow tools and editors to modify files in the selected host folder", access: "readwrite" as const },
            ],
            { title: "Mount Local Folder into /data" },
          )
        : { access: "read" as const };
      if (!modePick) return;
      const mounted = await localMounts.mount(modePick.access);
      if (!mounted) return;
      files.changed(mounted.name);
      void vscode.window.showInformationMessage(
        `Mounted at /data/${mounted.name} (${mounted.access === "read" ? "read-only" : "read-write"}).`,
      );
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        void vscode.window.showErrorMessage(`Mount failed: ${errorText(error)}`);
      }
    }
  });

  vscode.commands.registerCommand("neurodesk.manageLocalFolders", async () => {
    if (!localMounts.loaded) {
      await localMounts.restore().catch(() => {});
    }
    const entries = localMounts.entries();
    type FolderPick = vscode.QuickPickItem & {
      action: "mount" | "reconnect" | "upgrade" | "copy" | "export" | "unmount" | "forget";
      name?: string;
      mountId?: number;
      savedId?: string;
      labelText?: string;
    };
    const items: FolderPick[] = [];
    for (const entry of entries) {
      const avail = localFolderActions(entry);
      const title = entry.state === "mounted" ? `/data/${entry.name}` : entry.label;
      if (avail.canReconnect && entry.savedId) {
        items.push({
          label: `$(plug) Reconnect ${title} (Read-Only)`,
          description: avail.badgeText,
          detail: entry.reason ?? "Re-authorize read-only access without copying files",
          action: "reconnect",
          savedId: entry.savedId,
          labelText: entry.label,
        });
      }
      if (entry.state === "mounted" && entry.name) {
        const activeMount = localMounts.get(entry.name);
        const boundMountId = activeMount?.mountId;
        if (boundMountId !== undefined) {
          items.push({
            label: `$(copy) Copy ${title} to /data Workspace…`,
            description: avail.badgeText,
            detail: "Copy files from this mounted folder into the in-memory /data workspace",
            action: "copy",
            name: entry.name,
            mountId: boundMountId,
            labelText: entry.label,
          });
          if (entry.kind === "fsa") {
            items.push({
              label: `$(export) Export /data Files into ${title}…`,
              description: avail.badgeText,
              detail: "Explicitly write in-memory /data outputs into this host folder (never deletes host files)",
              action: "export",
              name: entry.name,
              mountId: boundMountId,
              labelText: entry.label,
            });
          }
        }
      }
      if (avail.canAllowWrites) {
        items.push({
          label: `$(edit) Allow Writes on ${title}`,
          description: avail.badgeText,
          detail: "Upgrade this read-only mount to read-write",
          action: "upgrade",
          name: entry.name,
          labelText: entry.label,
        });
      }
      if (avail.canUnmount) {
        items.push({
          label: `$(debug-disconnect) Unmount ${title}`,
          description: avail.badgeText,
          detail: "Detach from /data for this session (host files untouched)",
          action: "unmount",
          name: entry.name,
          labelText: entry.label,
        });
      }
      if (avail.canForget && entry.savedId) {
        items.push({
          label: `$(trash) Forget ${title}`,
          description: avail.badgeText,
          detail: "Remove remembered handle from browser storage (never touches host files)",
          action: "forget",
          savedId: entry.savedId,
          name: entry.name,
          labelText: entry.label,
        });
      }
    }
    items.push({
      label: "$(folder-library) Mount a new local folder…",
      detail: "Select a folder from your computer to mount at /data/<folder>",
      action: "mount",
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: "Neurodesk Local Folders",
      placeHolder: entries.length ? "Choose an action for a local folder" : "No mounted or remembered local folders yet",
    });
    if (!picked) return;
    try {
      if (picked.action === "mount") {
        await vscode.commands.executeCommand("neurodesk.mountFolder");
      } else if (picked.action === "copy" && picked.name && picked.mountId !== undefined) {
        await runCopyToWorkspace({ alias: picked.name, mountId: picked.mountId });
      } else if (picked.action === "export" && picked.name && picked.mountId !== undefined) {
        await runExportToLocalFolder(undefined, { alias: picked.name, mountId: picked.mountId });
      } else if (picked.action === "reconnect" && picked.savedId) {
        const mounted = await localMounts.reconnect(picked.savedId);
        files.changed(mounted.name);
        void vscode.window.showInformationMessage(`Reconnected /data/${mounted.name} (read-only).`);
      } else if (picked.action === "upgrade" && picked.name) {
        await localMounts.allowWrites(picked.name);
        files.changed(picked.name);
        void vscode.window.showInformationMessage(`Enabled write access for /data/${picked.name}.`);
      } else if (picked.action === "unmount" && picked.name) {
        await localMounts.unmount(picked.name);
        files.changed(picked.name);
        void vscode.window.showInformationMessage(`Unmounted /data/${picked.name}.`);
      } else if (picked.action === "forget" && picked.savedId) {
        await localMounts.forget(picked.savedId);
        if (picked.name) files.changed(picked.name);
        void vscode.window.showInformationMessage(`Forgot "${picked.labelText ?? picked.savedId}" (host files untouched).`);
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        void vscode.window.showErrorMessage(`Local folder action failed: ${errorText(error)}`);
      }
    }
  });

  vscode.commands.registerCommand("neurodesk.copyLocalToWorkspace", async (uri?: vscode.Uri) => {
    try {
      await runCopyToWorkspace(uri);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        void vscode.window.showErrorMessage(`Copy to /data failed: ${errorText(error)}`);
      }
    }
  });

  vscode.commands.registerCommand("neurodesk.exportToLocalFolder", async (uri?: vscode.Uri) => {
    try {
      await runExportToLocalFolder(uri);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        void vscode.window.showErrorMessage(`Export to local folder failed: ${errorText(error)}`);
      }
    }
  });
}
