import type { KernelHandle } from "unkernel/web";
import type { ApplicationBuild, ApplicationCatalog } from "./applications.ts";
import { setupApplicationLibrary } from "./application-library.ts";
import { ContainerDownloads } from "./container-downloads.ts";
import type { CvmfsActivity } from "./cvmfs/activity.ts";
import {
  DiskCache,
  getCvmfsBudgetPreset,
  resolveBudgetBytes,
  setCvmfsBudgetPreset,
  type CacheBudgetPreset,
  type EntryCursor,
} from "./cvmfs/cache.ts";
import type { Cvmfs } from "./cvmfs/filesystem.ts";
import { formatBytes } from "./transfers.ts";

const number = new Intl.NumberFormat();

export function setupCacheManager(repository: string, activity?: CvmfsActivity) {
  const dialog = document.querySelector<HTMLDialogElement>("#cache-manager")!;
  const element = <T extends HTMLElement>(id: string) => dialog.querySelector<T>("#cache-" + id)!;
  const previous = element<HTMLButtonElement>("prev");
  const next = element<HTMLButtonElement>("next");
  const budgetSelect = element<HTMLSelectElement>("budget");
  const pruneButton = element<HTMLButtonElement>("prune");
  const clearButton = element<HTMLButtonElement>("clear");
  const totalLabel = element("total");
  const noteLabel = element("note");

  let diskError = "";
  const storage = DiskCache.open(repository).catch(error => {
    diskError = `Browser storage is unavailable: ${String(error)}`;
    return undefined;
  });
  const downloads = new ContainerDownloads({ activity });
  const prefix = element<HTMLInputElement>("filter");
  const pages: (EntryCursor | undefined)[] = [undefined];
  let lastKey: EntryCursor | undefined;
  let pageRequest = 0;
  let mutating = false;

  function setNote(text: string) {
    noteLabel.textContent = text;
    noteLabel.hidden = !text;
  }

  function setMutating(busy: boolean) {
    mutating = busy;
    budgetSelect.disabled = busy;
    pruneButton.disabled = busy;
    clearButton.disabled = busy;
  }

  async function showEntries() {
    const request = ++pageRequest;
    const db = await storage;
    const countLabel = element("count");
    try {
      if (!db) throw new Error(diskError);
      const preset = getCvmfsBudgetPreset();
      budgetSelect.value = preset;
      const [{ count, rows }, repoStats, budgetBytes] = await Promise.all([
        db.page(prefix.value, pages.at(-1)),
        db.stats(),
        resolveBudgetBytes(preset),
      ]);
      if (request !== pageRequest) return;
      const budgetText = budgetBytes !== undefined ? formatBytes(budgetBytes) : "unlimited";
      totalLabel.textContent = `Repository CVMFS cache: ${number.format(repoStats.count)} objects · ${formatBytes(repoStats.bytes)} (budget: ${budgetText}; saved .simg archives are managed separately in Applications)`;
      const entries = rows.slice(0, 100);
      const last = entries.at(-1);
      lastKey = last && [last.path, last.key];
      previous.disabled = pages.length === 1;
      next.disabled = rows.length <= 100;
      const start = (pages.length - 1) * 100;
      countLabel.textContent = count
        ? `${number.format(start + 1)}–${number.format(start + entries.length)} of ${number.format(count)} matching objects`
        : prefix.value ? "No matching objects." : "No cached objects yet.";
      if (db.writeError) countLabel.textContent += " · " + db.writeError;
      element("list").replaceChildren(...entries.map(entry => {
        const li = document.createElement("li");
        const detail = document.createElement("small");
        detail.textContent = `${formatBytes(entry.bytes)} · ${entry.key}`;
        li.append(entry.path, detail);
        return li;
      }));
      element("list").scrollTop = 0;
    } catch (error) {
      if (request === pageRequest) countLabel.textContent = String(error);
    }
  }

  async function runMutation(action: (db: DiskCache) => Promise<string>) {
    if (mutating) return;
    setMutating(true);
    setNote("");
    try {
      const db = await storage;
      if (!db) throw new Error(diskError || "CVMFS disk cache is unavailable.");
      const msg = await action(db);
      pages.length = 1;
      setNote(msg);
      await showEntries();
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error));
    } finally {
      setMutating(false);
    }
  }

  budgetSelect.addEventListener("change", () => {
    const preset = budgetSelect.value as CacheBudgetPreset;
    void runMutation(async (db) => {
      setCvmfsBudgetPreset(preset);
      if (preset === "unlimited") return "Saved budget: unlimited.";
      try {
        const res = await db.pruneToBudget(0);
        return res.evictedCount > 0
          ? `Budget saved. Pruned ${number.format(res.evictedCount)} object(s) (${formatBytes(res.evictedBytes)}).`
          : "Budget saved. Cache is within budget.";
      } catch (err) {
        return `Budget saved, but immediate prune failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }).finally(() => {
      budgetSelect.value = getCvmfsBudgetPreset();
    });
  });

  pruneButton.addEventListener("click", () => {
    void runMutation(async (db) => {
      const res = await db.pruneToBudget(0);
      return res.evictedCount > 0
        ? `Pruned ${number.format(res.evictedCount)} object(s) (${formatBytes(res.evictedBytes)}).`
        : "CVMFS cache is already within budget.";
    });
  });

  clearButton.addEventListener("click", () => {
    if (!window.confirm("Clear all cached CVMFS objects in IndexedDB? Saved .simg archives in Applications are unaffected.")) {
      return;
    }
    void runMutation(async (db) => {
      await db.clear();
      return "Cleared CVMFS object cache.";
    });
  });

  // Downloads change what is stored, so refresh an open object listing unless mutating.
  downloads.subscribe(status => {
    if (dialog.open && !mutating && (status.state === "complete" || status.state === "cancelled")) void showEntries();
  });
  const library = setupApplicationLibrary(downloads, openCache);
  function openCache() {
    if (!dialog.open) dialog.showModal();
    setNote("");
    pages.length = 1;
    void showEntries();
  }
  document.querySelector("#cache-open")!.addEventListener("click", openCache);
  element("close").addEventListener("click", () => dialog.close());
  previous.addEventListener("click", () => { if (pages.length > 1) pages.pop(); void showEntries(); });
  next.addEventListener("click", () => { if (lastKey) pages.push(lastKey); void showEntries(); });
  prefix.addEventListener("input", () => { pages.length = 1; void showEntries(); });
  element("refresh").addEventListener("click", () => { pages.length = 1; setNote(""); void showEntries(); });
  return {
    storage,
    resolveImage: (build: string) => downloads.resolve(build),
    resolveContainerRoot: (build: string, fallback: string) => downloads.resolveContainerRoot(build, fallback),
    async connected(vm: KernelHandle, filesystem: Cvmfs) { await downloads.connect(vm, filesystem); library.refreshDownloads(); },
    disconnected() {
      downloads.disconnect();
      library.unavailable("CVMFS is unavailable, so Neurodesk applications cannot be listed in this session.");
    },
    vmStopped() {
      return downloads.vmStopped();
    },
    /** Live boot/CVMFS catalog loading status displayed in Applications while the catalog loads. */
    loadingStatus(text: string) { library.setStatus(text); },
    /** Populates browsable Applications immediately from the verified prebuilt menu bundle. */
    previewCatalog(builds: ApplicationBuild[]) { library.preview(builds); },
    /** The guest application catalog is ready; launching never waits for storage. */
    desktopReady(catalog: ApplicationCatalog) { library.ready(catalog); },
    /** First cache-missed guest read inside a build's Apptainer image. */
    containerLoading(build: string) { library.containerLoading(build); },
  };
}
