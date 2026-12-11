import { formatSize, type Workspace } from "./files.ts";
import { ask, type ConfirmOptions } from "./ui.ts";
import { localFolderActions } from "../storage/local-folder-actions.ts";
import type { LocalMountsLike } from "../storage/local-mount-types.ts";

export interface LocalFoldersPanelOptions {
  host: HTMLElement;
  workspace: Workspace;
  localMounts: LocalMountsLike;
  refreshExplorer: () => Promise<void>;
  expandFolder: (name: string) => void;
  notify: (message: string, kind?: "info" | "error") => void;
  confirm?: (message: string, options?: ConfirmOptions) => Promise<boolean>;
  promptText?: (message: string, defaultValue?: string, confirmLabel?: string) => Promise<string | undefined>;
  /** Prefix for `data-testid` attributes (defaults to `"containers"`). */
  testIdPrefix?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** In-page text prompt dialog so export path entry works without blocking `window.prompt()`. */
function defaultPromptText(message: string, defaultValue = "", confirmLabel = "Continue"): Promise<string | undefined> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "ask";
    dialog.dataset.testid = "containers-local-folder-prompt-dialog";
    const text = document.createElement("p");
    text.textContent = message;
    const input = document.createElement("input");
    input.type = "text";
    input.value = defaultValue;
    input.placeholder = "e.g. derivatives/study or results.nii.gz";
    input.dataset.testid = "containers-local-folder-prompt-input";
    input.style.cssText = "width:100%;box-sizing:border-box;margin:6px 0 10px;padding:6px 8px;";
    const buttons = document.createElement("div");
    buttons.className = "ask-buttons";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "primary";
    ok.dataset.testid = "containers-local-folder-prompt-ok";
    ok.textContent = confirmLabel;
    buttons.append(cancel, ok);
    dialog.append(text, input, buttons);
    document.body.append(dialog);
    const finish = (value: string | undefined) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    ok.addEventListener("click", () => finish(input.value.trim() || undefined));
    cancel.addEventListener("click", () => finish(undefined));
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        finish(input.value.trim() || undefined);
      }
    });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(undefined);
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) finish(undefined);
    });
    dialog.showModal();
    input.focus();
    input.select();
  });
}

/**
 * Renders mounted and remembered local host folders inline inside `containers.html`'s
 * explorer sidebar with full transfer & lifecycle parity: Copy to /data, Export to Folder,
 * Reconnect, Allow Writes, Unmount, and Forget.
 */
export function mountLocalFoldersPanel(options: LocalFoldersPanelOptions): {
  render: () => void;
  dispose: () => void;
} {
  const {
    host,
    workspace,
    localMounts,
    refreshExplorer,
    expandFolder,
    notify,
    confirm = ask,
    promptText = defaultPromptText,
    testIdPrefix = "containers",
  } = options;

  const render = () => {
    const entries = localMounts.entries();
    host.replaceChildren();
    if (!entries.length) {
      host.hidden = true;
      return;
    }
    host.hidden = false;

    const head = document.createElement("div");
    head.className = "local-folders-head";
    head.textContent = "Local folders";
    host.append(head);

    const list = document.createElement("div");
    list.className = "local-folders-list";

    for (const entry of entries) {
      const avail = localFolderActions(entry);
      const card = document.createElement("div");
      card.className = `local-folder-card${entry.state !== "mounted" ? " remembered" : ""}`;
      card.dataset.testid =
        entry.state === "mounted"
          ? `${testIdPrefix}-local-folder-${entry.name}`
          : `${testIdPrefix}-remembered-folder-${entry.name}`;

      const top = document.createElement("div");
      top.className = "local-folder-top";
      const title = document.createElement("code");
      title.textContent = entry.state === "mounted" ? `/data/${entry.name}` : entry.label;
      const badge = document.createElement("span");
      badge.className = "local-folder-badge";
      badge.dataset.testid = `${testIdPrefix}-local-folder-badge-${entry.name}`;
      badge.textContent = avail.badgeText;
      top.append(title, badge);
      card.append(top);

      if (entry.reason && entry.state !== "mounted") {
        const note = document.createElement("div");
        note.className = "local-folder-note muted";
        note.textContent = entry.reason;
        card.append(note);
      }

      const actions = document.createElement("div");
      actions.className = "local-folder-actions";

      if (avail.canCopyToWorkspace) {
        const clickedMountId = entry.mountId;
        const clickedName = entry.name;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.testid = `${testIdPrefix}-local-folder-copy-${entry.name}`;
        btn.textContent = "Copy to /data…";
        btn.title = "Copy files from this local mount into the in-memory /data workspace";
        btn.addEventListener("click", () => {
          void (async () => {
            try {
              const assertSameMount = () => {
                const current = localMounts.get(clickedName);
                if (!current || (clickedMountId !== undefined && current.mountId !== clickedMountId)) {
                  throw new Error(`Local folder "${clickedName}" changed or was unmounted; please retry.`);
                }
              };
              assertSameMount();
              const { planCopyToWorkspace, commitCopyToWorkspace } = await import("../storage/mount-transfer.ts");
              assertSameMount();
              const plan = await planCopyToWorkspace(workspace, clickedName, { localMounts });
              if (clickedMountId !== undefined && plan.mountId !== clickedMountId) {
                throw new Error(`Local folder "${clickedName}" changed or was unmounted; please retry.`);
              }
              if (plan.items.length === 0) {
                notify(`/data/${clickedName} contains no files to copy.`, "info");
                return;
              }
              if (plan.exceedsBudget) {
                notify(
                  `${plan.items.length} file(s) (${formatSize(plan.totalBytes)}) exceed the ${formatSize(plan.budgetBytes)} workspace RAM budget. Browse directly in read-only mode or copy a smaller subfolder.`,
                );
                return;
              }
              const accepted = await confirm(
                `Copy ${plan.items.length} file(s) (${formatSize(plan.totalBytes)}) from /data/${clickedName} into /data/${plan.destRoot}?`,
                { confirm: "Copy to /data", cancel: "Cancel" },
              );
              if (!accepted) return;
              assertSameMount();
              const res = await commitCopyToWorkspace(workspace, plan, { localMounts });
              expandFolder(res.destRoot.split("/")[0]);
              await refreshExplorer();
              notify(`Copied ${res.copiedFiles.length} file(s) (${formatSize(res.totalBytes)}) to /data/${res.destRoot}.`, "info");
            } catch (err) {
              notify(`Copy failed: ${errorText(err)}`);
            }
          })();
        });
        actions.append(btn);
      }

      if (avail.canExportToFolder) {
        const clickedMountId = entry.mountId;
        const clickedName = entry.name;
        const clickedLabel = entry.label;
        const clickedAccess = entry.access;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.testid = `${testIdPrefix}-local-folder-export-${entry.name}`;
        btn.textContent = "Export /data → Folder…";
        btn.title = "Explicitly export in-memory /data outputs to this local host folder (never deletes host files)";
        btn.addEventListener("click", () => {
          void (async () => {
            try {
              const assertSameMount = () => {
                const current = localMounts.get(clickedName);
                if (!current || (clickedMountId !== undefined && current.mountId !== clickedMountId)) {
                  throw new Error(`Local folder "${clickedName}" changed or was unmounted; please retry.`);
                }
              };
              assertSameMount();
              const defaultSrc = `derivatives/${clickedName}`;
              const hasDeriv = workspace.memory.exists(`/${defaultSrc}`);
              const firstMem = workspace.memory.list("/").find((name) => !workspace.folders.has(name) && !name.startsWith("."));
              const initial = hasDeriv ? defaultSrc : (firstMem ?? "");
              const srcPath = await promptText(
                `Workspace file or folder in /data to export into local folder "${clickedLabel}":`,
                initial,
                "Preview Export…",
              );
              if (!srcPath) return;
              assertSameMount();
              const { planWriteBack, commitWriteBack } = await import("../storage/mount-transfer.ts");
              assertSameMount();
              const plan = await planWriteBack(workspace, localMounts, srcPath, clickedName, "neurodesk_exports");
              if (clickedMountId !== undefined && plan.mountId !== clickedMountId) {
                throw new Error(`Local folder "${clickedName}" changed or was unmounted; please retry.`);
              }
              if (plan.items.length === 0) {
                notify("No exportable files found at that path.", "info");
                return;
              }
              const conflictPolicy = plan.overwriteCount > 0 ? "overwrite" : "skip";
              const overwriteNote =
                plan.overwriteCount > 0 ? ` (${plan.overwriteCount} existing file(s) will be overwritten)` : "";
              const accepted = await confirm(
                `Export ${plan.items.length} file(s) (${formatSize(plan.totalBytes)}) to ${clickedLabel}/${plan.targetDir || ""}${overwriteNote}? Your mount stays ${clickedAccess === "read" ? "Read-Only" : "Read-Write"}, and existing host files are never deleted.`,
                { confirm: "Export to Disk", cancel: "Cancel" },
              );
              if (!accepted) return;
              assertSameMount();
              const res = await commitWriteBack(workspace, localMounts, plan, { conflictPolicy });
              await refreshExplorer();
              notify(
                `Exported ${res.written.length} file(s) to ${clickedLabel} (${res.skipped.length} skipped, ${res.failed.length} failed).`,
                res.failed.length > 0 ? "error" : "info",
              );
            } catch (err) {
              notify(`Export failed: ${errorText(err)}`);
            }
          })();
        });
        actions.append(btn);
      }

      if (avail.canReconnect && entry.savedId) {
        const savedId = entry.savedId;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.testid = `${testIdPrefix}-local-folder-reconnect-${entry.name}`;
        btn.textContent = "Reconnect";
        btn.title = "Grant read-only access to mount this remembered folder at /data";
        btn.addEventListener("click", () => {
          void (async () => {
            try {
              const mounted = await localMounts.reconnect(savedId);
              expandFolder(mounted.name);
              await refreshExplorer();
              notify(`Reconnected /data/${mounted.name} (read-only).`, "info");
            } catch (err) {
              notify(`Reconnect failed: ${errorText(err)}`);
            }
          })();
        });
        actions.append(btn);
      }

      if (avail.canAllowWrites) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.testid = `${testIdPrefix}-local-folder-upgrade-${entry.name}`;
        btn.textContent = "Allow Writes";
        btn.title = "Upgrade this read-only mount to read-write";
        btn.addEventListener("click", () => {
          void (async () => {
            try {
              await localMounts.allowWrites(entry.name);
              await refreshExplorer();
              notify(`Enabled write access for /data/${entry.name}.`, "info");
            } catch (err) {
              notify(`Write upgrade failed: ${errorText(err)}`);
            }
          })();
        });
        actions.append(btn);
      }

      if (avail.canUnmount) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.testid = `${testIdPrefix}-local-folder-unmount-${entry.name}`;
        btn.textContent = "Unmount";
        btn.title = "Detach this local folder for the current session";
        btn.addEventListener("click", () => {
          void (async () => {
            try {
              await localMounts.unmount(entry.name);
              await refreshExplorer();
              notify(`Unmounted /data/${entry.name}.`, "info");
            } catch (err) {
              notify(`Unmount failed: ${errorText(err)}`);
            }
          })();
        });
        actions.append(btn);
      }

      if (avail.canForget && entry.savedId) {
        const savedId = entry.savedId;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.testid = `${testIdPrefix}-local-folder-forget-${entry.name}`;
        btn.textContent = "Forget";
        btn.title = "Remove this remembered folder from browser storage (never touches host files)";
        btn.addEventListener("click", () => {
          void (async () => {
            try {
              await localMounts.forget(savedId);
              await refreshExplorer();
              notify(`Forgot "${entry.label}" (host files untouched).`, "info");
            } catch (err) {
              notify(`Forget failed: ${errorText(err)}`);
            }
          })();
        });
        actions.append(btn);
      }

      card.append(actions);
      list.append(card);
    }

    host.append(list);
  };

  let refreshScheduled = false;
  const scheduleExplorerRefresh = () => {
    if (refreshScheduled) return;
    refreshScheduled = true;
    queueMicrotask(() => {
      refreshScheduled = false;
      void refreshExplorer().catch(() => {});
    });
  };

  const unsubscribe = localMounts.onChange((ev) => {
    render();
    if (ev.type === "attach" || ev.type === "detach" || ev.type === "restore" || ev.type === "forget") {
      scheduleExplorerRefresh();
    }
    if (ev.type === "unavailable" && ev.reason) {
      notify(ev.reason);
    } else if (ev.type === "notice" && ev.reason) {
      notify(ev.reason, "info");
    }
  });

  render();

  return {
    render,
    dispose: () => unsubscribe(),
  };
}
