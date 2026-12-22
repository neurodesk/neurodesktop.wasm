import type { JupyterFrontEnd } from "@jupyterlab/application";
import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { errorMessage, getBridge, type BridgeLocalFolderEntry } from "./bridge.ts";

const SECTION_CSS =
  "border:1px solid var(--jp-border-color2);border-radius:5px;padding:6px 8px;background:var(--jp-layout-color0);font-size:11px;";
const BTN_CSS =
  "padding:3px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}

export function createLocalMountsSection(app: JupyterFrontEnd): {
  element: HTMLDetailsElement;
  dispose: () => void;
} {
  const details = document.createElement("details");
  details.dataset.testid = "nd-local-mounts-section";
  details.style.cssText = SECTION_CSS;

  const summary = document.createElement("summary");
  summary.style.cssText = "cursor:pointer;font-weight:600;";
  summary.textContent = "Local Folders (Read-Only / Sync)";

  const body = document.createElement("div");
  body.style.cssText = "display:flex;flex-direction:column;gap:6px;padding-top:6px;";

  const hint = document.createElement("div");
  hint.style.cssText = "color:var(--jp-ui-font-color2);font-size:10px;line-height:1.35;";

  const actions = document.createElement("div");
  actions.style.cssText = "display:flex;flex-wrap:wrap;gap:5px;";

  const mountRoBtn = document.createElement("button");
  mountRoBtn.type = "button";
  mountRoBtn.dataset.testid = "nd-local-mount-ro";
  mountRoBtn.textContent = "Mount Local Folder (Read-Only)…";
  mountRoBtn.style.cssText = BTN_CSS;

  const statusEl = document.createElement("div");
  statusEl.dataset.testid = "nd-local-mounts-status";
  statusEl.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);min-height:13px;";

  const listEl = document.createElement("div");
  listEl.dataset.testid = "nd-local-mounts-list";
  listEl.style.cssText = "display:flex;flex-direction:column;gap:5px;";

  const bridge = getBridge();
  const cap = bridge.localMountCapability();
  if (cap === "fsa") {
    hint.textContent = "Mount a local BIDS folder directly into /data with zero copy into OPFS. Default is read-only; copy subsets or export outputs explicitly.";
  } else if (cap === "file-list") {
    hint.textContent = "This browser mounts local folders as read-only snapshots (files stay on disk — nothing is uploaded).";
  } else {
    hint.textContent = "Local folder mounting is unavailable in this browser.";
    mountRoBtn.disabled = true;
  }

  const renderList = (entries: BridgeLocalFolderEntry[]) => {
    listEl.replaceChildren();
    const mounted = entries.filter((e) => e.state === "mounted");
    const remembered = entries.filter((e) => e.state !== "mounted");

    if (!mounted.length && !remembered.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "color:var(--jp-ui-font-color2);";
      empty.textContent = "No local folders mounted.";
      listEl.append(empty);
      return;
    }

    for (const m of mounted) {
      const card = document.createElement("div");
      card.dataset.testid = `nd-local-mount-card-${m.name}`;
      card.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:4px;padding:5px 6px;display:flex;flex-direction:column;gap:4px;background:var(--jp-layout-color1);";

      const top = document.createElement("div");
      top.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
      const nameEl = document.createElement("strong");
      nameEl.textContent = `/data/${m.name}`;
      const badge = document.createElement("span");
      badge.dataset.testid = `nd-local-mount-badge-${m.name}`;
      badge.style.cssText =
        "font-size:10px;padding:1px 5px;border-radius:3px;border:1px solid var(--jp-border-color1);color:var(--jp-ui-font-color2);";
      badge.textContent =
        m.kind === "file-list" ? "Snapshot (RO)" : m.access === "readwrite" ? "Read-Write" : "Read-Only";
      top.append(nameEl, badge);
      card.append(top);

      if (m.hasGitAnnex) {
        const warn = document.createElement("div");
        warn.style.cssText = "font-size:10px;color:#b45309;";
        warn.textContent = "git-annex / DataLad detected: symlinked payloads are not exposed by browser folder APIs.";
        card.append(warn);
      }

      const rowBtns = document.createElement("div");
      rowBtns.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;";

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.dataset.testid = `nd-local-mount-copy-${m.name}`;
      copyBtn.textContent = "Copy to /data…";
      copyBtn.style.cssText = BTN_CSS;
      copyBtn.addEventListener("click", async () => {
        try {
          statusEl.textContent = `Planning copy from /data/${m.name}…`;
          const plan = await bridge.planCopyFromMount(m.name);
          if (plan.items.length === 0) {
            statusEl.textContent = `/data/${m.name} contains no files to copy.`;
            return;
          }
          if (plan.exceedsBudget) {
            await showErrorMessage(
              "Selection Exceeds Workspace RAM Budget",
              `${plan.items.length} file(s) totaling ${formatBytes(plan.totalBytes)} exceed the ${formatBytes(plan.budgetBytes)} in-memory budget. Browse directly in read-only mode or copy a smaller subfolder.`,
            );
            statusEl.textContent = "";
            return;
          }
          const confirm = await showDialog({
            title: `Copy /data/${m.name} to Workspace`,
            body: `Copy ${plan.items.length} file(s) (${formatBytes(plan.totalBytes)}) into /data/${plan.destRoot}?`,
            buttons: [Dialog.cancelButton(), Dialog.okButton({ label: "Copy to /data" })],
          });
          if (!confirm.button.accept) {
            statusEl.textContent = "";
            return;
          }
          const res = await bridge.commitCopyFromMount(plan);
          statusEl.textContent = `Copied ${res.copiedFiles.length} file(s) (${formatBytes(res.totalBytes)}) to /data/${res.destRoot}.`;
          await app.commands.execute("filebrowser:refresh").catch(() => {});
        } catch (err) {
          statusEl.textContent = `Copy failed: ${errorMessage(err)}`;
        }
      });
      rowBtns.append(copyBtn);

      if (m.kind === "fsa") {
        const exportBtn = document.createElement("button");
        exportBtn.type = "button";
        exportBtn.dataset.testid = `nd-local-mount-export-${m.name}`;
        exportBtn.textContent = "Export /data → Folder…";
        exportBtn.style.cssText = BTN_CSS;
        exportBtn.addEventListener("click", async () => {
          try {
            const defaultSrc = `derivatives/${m.name}`;
            const hasDeriv = await bridge.stat(defaultSrc).then(() => true, () => false);
            const srcPath = window.prompt(
              `Workspace file or folder in /data to export into local folder "${m.label}":`,
              hasDeriv ? defaultSrc : "",
            );
            if (!srcPath || !srcPath.trim()) return;
            const plan = await bridge.planExportToMount(srcPath.trim(), m.name, "neurodesk_exports");
            if (plan.items.length === 0) {
              statusEl.textContent = "No exportable files found at that path.";
              return;
            }
            const conflictPolicy = plan.overwriteCount > 0 ? "overwrite" : "skip";
            const confirm = await showDialog({
              title: `Export to Local Folder "${m.label}"`,
              body: `Write ${plan.items.length} file(s) (${formatBytes(plan.totalBytes)}) to ${m.label}/${plan.targetDir || ""}${
                plan.overwriteCount > 0 ? ` (${plan.overwriteCount} already-existing file(s) will be overwritten)` : ""
              }? Your folder mount stays ${m.access === "read" ? "Read-Only" : "Read-Write"}, files appearing after this preview will not be overwritten, and existing host files are never deleted.`,
              buttons: [Dialog.cancelButton(), Dialog.okButton({ label: "Export to Disk" })],
            });
            if (!confirm.button.accept) return;
            const res = await bridge.commitExportToMount(plan, conflictPolicy);
            statusEl.textContent = `Exported ${res.written.length} file(s) to ${m.label} (${res.skipped.length} skipped, ${res.failed.length} failed).`;
          } catch (err) {
            statusEl.textContent = `Export failed: ${errorMessage(err)}`;
          }
        });
        rowBtns.append(exportBtn);
      }

      if (m.canUpgrade) {
        const upgradeBtn = document.createElement("button");
        upgradeBtn.type = "button";
        upgradeBtn.dataset.testid = `nd-local-mount-upgrade-${m.name}`;
        upgradeBtn.textContent = "Allow Writes";
        upgradeBtn.style.cssText = BTN_CSS;
        upgradeBtn.addEventListener("click", async () => {
          try {
            await bridge.allowLocalMountWrites(m.name);
            statusEl.textContent = `Enabled write access for /data/${m.name}.`;
          } catch (err) {
            statusEl.textContent = `Write upgrade failed: ${errorMessage(err)}`;
          }
        });
        rowBtns.append(upgradeBtn);
      }

      const unmountBtn = document.createElement("button");
      unmountBtn.type = "button";
      unmountBtn.dataset.testid = `nd-local-mount-unmount-${m.name}`;
      unmountBtn.textContent = "Unmount";
      unmountBtn.style.cssText = BTN_CSS;
      unmountBtn.addEventListener("click", async () => {
        try {
          await bridge.unmountLocalFolder(m.name);
          statusEl.textContent = `Unmounted /data/${m.name}.`;
          await app.commands.execute("filebrowser:refresh").catch(() => {});
        } catch (err) {
          statusEl.textContent = `Unmount failed: ${errorMessage(err)}`;
        }
      });
      rowBtns.append(unmountBtn);

      if (m.savedId) {
        const savedId = m.savedId;
        const forgetBtn = document.createElement("button");
        forgetBtn.type = "button";
        forgetBtn.dataset.testid = `nd-local-mount-forget-${m.name}`;
        forgetBtn.textContent = "Forget";
        forgetBtn.title = "Unmount and remove this remembered folder from browser storage (never touches host files)";
        forgetBtn.style.cssText = BTN_CSS;
        forgetBtn.addEventListener("click", async () => {
          try {
            await bridge.forgetLocalFolder(savedId);
            statusEl.textContent = `Forgot remembered folder "${m.label}" (host files untouched).`;
            await app.commands.execute("filebrowser:refresh").catch(() => {});
          } catch (err) {
            statusEl.textContent = `Forget failed: ${errorMessage(err)}`;
          }
        });
        rowBtns.append(forgetBtn);
      }

      card.append(rowBtns);
      listEl.append(card);
    }

    if (remembered.length) {
      const heading = document.createElement("div");
      heading.style.cssText = "font-size:10px;font-weight:600;color:var(--jp-ui-font-color2);margin-top:4px;";
      heading.textContent = "Remembered Folders (Re-authorize Read-Only)";
      listEl.append(heading);

      for (const rem of remembered) {
        if (!rem.savedId) continue;
        const savedId = rem.savedId;
        const card = document.createElement("div");
        card.dataset.testid = `nd-remembered-folder-card-${rem.name}`;
        card.dataset.savedId = savedId;
        card.style.cssText =
          "border:1px dashed var(--jp-border-color2);border-radius:4px;padding:5px 6px;display:flex;flex-direction:column;gap:4px;background:var(--jp-layout-color1);";

        const top = document.createElement("div");
        top.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
        const nameEl = document.createElement("strong");
        nameEl.textContent = rem.label;
        const badge = document.createElement("span");
        badge.dataset.testid = `nd-remembered-folder-badge-${rem.name}`;
        badge.style.cssText =
          "font-size:10px;padding:1px 5px;border-radius:3px;border:1px solid var(--jp-border-color1);color:#b45309;";
        badge.textContent = rem.state === "unavailable" ? "Unavailable" : "Needs Permission";
        top.append(nameEl, badge);
        card.append(top);

        if (rem.reason) {
          const note = document.createElement("div");
          note.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
          note.textContent = rem.reason;
          card.append(note);
        }

        const rowBtns = document.createElement("div");
        rowBtns.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;";

        const reconnectBtn = document.createElement("button");
        reconnectBtn.type = "button";
        reconnectBtn.dataset.testid = `nd-remembered-folder-reconnect-${rem.name}`;
        reconnectBtn.textContent = "Reconnect (Read-Only)";
        reconnectBtn.style.cssText = BTN_CSS;
        reconnectBtn.addEventListener("click", async () => {
          try {
            const mountedFolder = await bridge.reconnectLocalFolder(savedId);
            statusEl.textContent = `Reconnected /data/${mountedFolder.name} (read-only).`;
            await app.commands.execute("filebrowser:refresh").catch(() => {});
          } catch (err) {
            statusEl.textContent = `Reconnect failed: ${errorMessage(err)}`;
          }
        });

        const forgetBtn = document.createElement("button");
        forgetBtn.type = "button";
        forgetBtn.dataset.testid = `nd-remembered-folder-forget-${rem.name}`;
        forgetBtn.textContent = "Forget";
        forgetBtn.title = "Remove this remembered folder from browser storage (never touches host files)";
        forgetBtn.style.cssText = BTN_CSS;
        forgetBtn.addEventListener("click", async () => {
          try {
            await bridge.forgetLocalFolder(savedId);
            statusEl.textContent = `Forgot remembered folder "${rem.label}" (host files untouched).`;
          } catch (err) {
            statusEl.textContent = `Forget failed: ${errorMessage(err)}`;
          }
        });

        rowBtns.append(reconnectBtn, forgetBtn);
        card.append(rowBtns);
        listEl.append(card);
      }
    }
  };

  mountRoBtn.addEventListener("click", async () => {
    try {
      const mounted = await bridge.mountLocalFolder("read");
      if (mounted) {
        statusEl.textContent = `Mounted /data/${mounted.name} (${mounted.kind === "file-list" ? "read-only snapshot" : "read-only"}).`;
        await app.commands.execute("filebrowser:refresh").catch(() => {});
      }
    } catch (err) {
      statusEl.textContent = `Mount failed: ${errorMessage(err)}`;
    }
  });

  const unsubscribe = bridge.onMountEvent((ev) => {
    renderList(bridge.listLocalFolders());
    if ((ev.type === "unavailable" || ev.type === "notice") && ev.reason) {
      statusEl.textContent = ev.reason;
    }
  });

  actions.append(mountRoBtn);
  body.append(hint, actions, statusEl, listEl);
  details.append(summary, body);
  renderList(bridge.listLocalFolders());

  return {
    element: details,
    dispose: () => {
      unsubscribe();
    },
  };
}
