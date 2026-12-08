import { localFolderActions } from "../storage/local-folder-actions.ts";
import type { LocalMounts } from "../storage/local-mounts.ts";

export interface LocalFoldersPanelOptions {
  host: HTMLElement;
  localMounts: LocalMounts;
  refreshExplorer: () => Promise<void>;
  expandFolder: (name: string) => void;
  notify: (message: string, kind?: "info" | "error") => void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Renders mounted and remembered local host folders inline inside `containers.html`'s
 * explorer sidebar with parity controls: Reconnect, Allow Writes, Unmount, and Forget.
 */
export function mountLocalFoldersPanel(options: LocalFoldersPanelOptions): {
  render: () => void;
  dispose: () => void;
} {
  const { host, localMounts, refreshExplorer, expandFolder, notify } = options;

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
          ? `containers-local-folder-${entry.name}`
          : `containers-remembered-folder-${entry.name}`;

      const top = document.createElement("div");
      top.className = "local-folder-top";
      const title = document.createElement("code");
      title.textContent = entry.state === "mounted" ? `/data/${entry.name}` : entry.label;
      const badge = document.createElement("span");
      badge.className = "local-folder-badge";
      badge.dataset.testid = `containers-local-folder-badge-${entry.name}`;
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

      if (avail.canReconnect && entry.savedId) {
        const savedId = entry.savedId;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.testid = `containers-local-folder-reconnect-${entry.name}`;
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
        btn.dataset.testid = `containers-local-folder-upgrade-${entry.name}`;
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
        btn.dataset.testid = `containers-local-folder-unmount-${entry.name}`;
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
        btn.dataset.testid = `containers-local-folder-forget-${entry.name}`;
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

  const unsubscribe = localMounts.onChange((ev) => {
    render();
    if (ev.type === "unavailable" && ev.reason) {
      notify(ev.reason);
    }
  });

  render();

  return {
    render,
    dispose: () => unsubscribe(),
  };
}
