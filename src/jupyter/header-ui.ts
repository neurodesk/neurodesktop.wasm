import { formatSize, type Workspace } from "../app/files.ts";
import type { Build } from "../container/runtime.ts";
import type { TrafficStats } from "../container/traffic.ts";
import type { LocalMountInfo, LocalMountsLike } from "../storage/local-mount-types.ts";
import { isOpfsSupported, type OpfsPersistence } from "../storage/opfs.ts";
import { DEFAULT_CONTAINER } from "./runtime-session.ts";

const LOAD_CATALOG_VALUE = "__load_catalog__";

export interface JupyterHeaderElements {
  containerSelect: HTMLSelectElement;
  mountButton: HTMLButtonElement;
  exportButton: HTMLButtonElement;
  persistCheckbox: HTMLInputElement;
  workspaceNoteEl: HTMLElement;
  trafficEl: HTMLElement;
  runtimeEl: HTMLElement;
  stopVmButton: HTMLButtonElement;
}

export interface JupyterHeaderHost {
  elements: JupyterHeaderElements;
  workspace: Workspace;
  opfs: OpfsPersistence;
  localMounts: LocalMountsLike;
  getSelectedContainer: () => string;
  setSelectedContainer: (id: string) => void;
  hasCatalog: () => boolean;
  ensureRuntime: () => Promise<unknown>;
  stopRuntime: () => Promise<void>;
  mountLocalFolder: () => Promise<LocalMountInfo | undefined>;
  setPersistData: (enabled: boolean) => Promise<unknown>;
  focusFrame: () => void;
  errorText: (error: unknown) => string;
}

export interface JupyterHeaderController {
  syncPersistUi: () => void;
  setRuntimeStatus: (text: string, state?: "" | "ready" | "failed") => void;
  reportTraffic: (stats: TrafficStats) => void;
  renderInitialSelect: (selectedContainer: string) => void;
  populateCatalogSelect: (tools: Map<string, Build[]>, previous: string) => string;
  selectOptionIfPresent: (id: string) => boolean;
}

/**
 * Wires `jupyter.html`'s top header bar (container picker, mount folder, export zip,
 * OPFS persist toggle, CVMFS traffic badge, runtime status, and Stop VM button).
 */
export function mountJupyterHeader(host: JupyterHeaderHost): JupyterHeaderController {
  const {
    containerSelect,
    mountButton,
    exportButton,
    persistCheckbox,
    workspaceNoteEl,
    trafficEl,
    runtimeEl,
    stopVmButton,
  } = host.elements;

  function setRuntimeStatus(text: string, state: "" | "ready" | "failed" = ""): void {
    runtimeEl.textContent = text;
    runtimeEl.className = state;
  }

  function syncPersistUi(): void {
    const st = host.opfs.state();
    persistCheckbox.checked = st === "writing";
    if (st === "writing") {
      workspaceNoteEl.textContent = "/data · persisting to browser OPFS";
    } else if (st === "readonly") {
      workspaceNoteEl.textContent = "/data · read-only (not saving in this tab)";
    } else if (st === "error") {
      workspaceNoteEl.textContent = "/data · OPFS error (not saving)";
    } else {
      workspaceNoteEl.textContent = "/data · session-only unless persisted";
    }
  }

  function reportTraffic(stats: TrafficStats): void {
    if (!stats.requests && !stats.bytes) return;
    trafficEl.hidden = false;
    trafficEl.textContent = `CVMFS: ${stats.requests.toLocaleString()} obj · ${formatSize(stats.bytes)}`;
  }

  function renderInitialSelect(selectedContainer: string): void {
    containerSelect.replaceChildren();
    const def = document.createElement("option");
    def.value = selectedContainer;
    def.textContent = `${selectedContainer} (default)`;
    const load = document.createElement("option");
    load.value = LOAD_CATALOG_VALUE;
    load.textContent = "Load all CVMFS containers…";
    containerSelect.append(def, load);
    containerSelect.value = selectedContainer;
  }

  function populateCatalogSelect(tools: Map<string, Build[]>, previous: string): string {
    let selected = previous;
    containerSelect.replaceChildren();
    let matched = false;
    let prefixOption: HTMLOptionElement | undefined;
    let prefixLen = -1;
    const parsedTool =
      /^([A-Za-z0-9][A-Za-z0-9_.+-]*)_(?:arm64_[A-Za-z0-9.+-]+|[A-Za-z0-9.+-]+_arm64)_\d{8}$/.exec(
        previous,
      )?.[1];
    for (const [tool, builds] of tools) {
      const newest = builds[0];
      if (!newest) continue;
      const option = document.createElement("option");
      option.value = newest.id;
      option.textContent = `${tool} (${newest.version})`;
      const exactBuild = builds.find((b) => b.id === previous);
      if (previous === tool || previous === newest.id) {
        option.selected = true;
        selected = newest.id;
        matched = true;
      }
      containerSelect.append(option);
      if (exactBuild && exactBuild.id !== newest.id) {
        const pinnedOpt = document.createElement("option");
        pinnedOpt.value = exactBuild.id;
        pinnedOpt.textContent = `${tool} (${exactBuild.version} · ${exactBuild.date})`;
        pinnedOpt.selected = true;
        containerSelect.append(pinnedOpt);
        selected = exactBuild.id;
        matched = true;
      }
      if (!matched) {
        if (parsedTool && tool === parsedTool) {
          prefixOption = option;
          prefixLen = Number.POSITIVE_INFINITY;
        } else if (previous.startsWith(`${tool}_`) && tool.length > prefixLen) {
          prefixOption = option;
          prefixLen = tool.length;
        }
      }
    }
    if (!matched && prefixOption) {
      prefixOption.selected = true;
      selected = prefixOption.value;
      matched = true;
    }
    if (!matched && containerSelect.options.length > 0) {
      const fallback = tools.get(DEFAULT_CONTAINER)?.[0]?.id ?? containerSelect.options[0].value;
      containerSelect.value = fallback;
      selected = fallback;
    }
    return selected;
  }

  function selectOptionIfPresent(id: string): boolean {
    for (const opt of containerSelect.options) {
      if (opt.value === id) {
        containerSelect.value = id;
        return true;
      }
    }
    return false;
  }

  renderInitialSelect(host.getSelectedContainer());

  containerSelect.addEventListener("change", () => {
    if (containerSelect.value === LOAD_CATALOG_VALUE) {
      containerSelect.disabled = true;
      void host
        .ensureRuntime()
        .catch(() => {})
        .finally(() => {
          containerSelect.disabled = false;
          if (!host.hasCatalog()) renderInitialSelect(host.getSelectedContainer());
          host.focusFrame();
        });
      return;
    }
    host.setSelectedContainer(containerSelect.value);
    host.focusFrame();
  });

  if (host.localMounts.capability === "none") {
    mountButton.disabled = true;
    mountButton.title = "Mounting local folders is unavailable in this browser";
  } else if (host.localMounts.capability === "file-list") {
    mountButton.title = "Mount a local BIDS folder (read-only snapshot; nothing is uploaded)";
  } else {
    mountButton.title = "Mount a local BIDS folder into /data (read-only by default; zero-copy browse)";
  }

  mountButton.addEventListener("click", async () => {
    try {
      const mounted = await host.mountLocalFolder();
      if (mounted) {
        const modeLabel = mounted.kind === "file-list" ? "read-only snapshot" : "read-only";
        const annexNote = mounted.hasGitAnnex
          ? " (git-annex detected: symlinked payloads unavailable via browser API)"
          : "";
        setRuntimeStatus(`Mounted /data/${mounted.name} (${modeLabel})${annexNote}`, "ready");
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        setRuntimeStatus(`Mount failed: ${host.errorText(error)}`, "failed");
      }
    } finally {
      host.focusFrame();
    }
  });

  exportButton.addEventListener("click", () => {
    exportButton.disabled = true;
    void import("./export.ts")
      .then(({ exportWorkspaceArchive }) => exportWorkspaceArchive(host.workspace))
      .catch((error) => setRuntimeStatus(`Export failed: ${host.errorText(error)}`, "failed"))
      .finally(() => {
        exportButton.disabled = false;
        host.focusFrame();
      });
  });

  // Keep the header toggle disabled until initOnStartup() finishes restoring/locking.
  persistCheckbox.disabled = true;
  if (!isOpfsSupported()) {
    persistCheckbox.title = "Origin Private File System (OPFS) is unavailable in this browser";
  } else {
    persistCheckbox.addEventListener("change", () => {
      const want = persistCheckbox.checked;
      persistCheckbox.disabled = true;
      void host
        .setPersistData(want)
        .catch((error) => {
          setRuntimeStatus(`Persistence toggle failed: ${host.errorText(error)}`, "failed");
          syncPersistUi();
        })
        .finally(() => {
          persistCheckbox.disabled = false;
          host.focusFrame();
        });
    });
  }

  stopVmButton.addEventListener("click", () => {
    void host.stopRuntime().finally(host.focusFrame);
  });

  return {
    syncPersistUi,
    setRuntimeStatus,
    reportTraffic,
    renderInitialSelect,
    populateCatalogSelect,
    selectOptionIfPresent,
  };
}
