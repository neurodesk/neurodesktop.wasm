import type { KernelHandle } from "unkernel/web";
import type { ApplicationCatalog } from "./applications.ts";
import { setupApplicationLibrary } from "./application-library.ts";
import { ContainerDownloads } from "./container-downloads.ts";
import type { CvmfsActivity } from "./cvmfs/activity.ts";
import { DiskCache, type EntryCursor } from "./cvmfs/cache.ts";
import type { Cvmfs } from "./cvmfs/filesystem.ts";
import { formatBytes } from "./transfers.ts";

const number = new Intl.NumberFormat();

export function setupCacheManager(repository: string, activity?: CvmfsActivity) {
  const dialog = document.querySelector<HTMLDialogElement>("#cache-manager")!;
  const element = <T extends HTMLElement>(id: string) => dialog.querySelector<T>("#cache-" + id)!;
  const previous = element<HTMLButtonElement>("prev");
  const next = element<HTMLButtonElement>("next");
  let diskError = "";
  const storage = DiskCache.open(repository).catch(error => {
    diskError = `Browser storage is unavailable: ${String(error)}`;
    return undefined;
  });
  const downloads = new ContainerDownloads(activity);
  const prefix = element<HTMLInputElement>("filter");
  const pages: (EntryCursor | undefined)[] = [undefined];
  let lastKey: EntryCursor | undefined;
  let pageRequest = 0;

  async function showEntries() {
    const request = ++pageRequest;
    const db = await storage;
    const countLabel = element("count");
    try {
      if (!db) throw new Error(diskError);
      const { count, rows } = await db.page(prefix.value, pages.at(-1));
      if (request !== pageRequest) return;
      const entries = rows.slice(0, 100);
      const last = entries.at(-1);
      lastKey = last && [last.path, last.key];
      previous.disabled = pages.length === 1;
      next.disabled = rows.length <= 100;
      const start = (pages.length - 1) * 100;
      countLabel.textContent = count ? `${number.format(start + 1)}–${number.format(start + entries.length)} of ${number.format(count)} cached objects` : prefix.value ? "No matching objects." : "No cached objects yet.";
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

  // Downloads change what is stored, so refresh an open object listing.
  downloads.subscribe(status => {
    if (dialog.open && (status.state === "complete" || status.state === "cancelled")) void showEntries();
  });
  const library = setupApplicationLibrary(downloads, openCache);
  function openCache() {
    if (!dialog.open) dialog.showModal();
    void showEntries();
  }
  document.querySelector("#cache-open")!.addEventListener("click", openCache);
  element("close").addEventListener("click", () => dialog.close());
  previous.addEventListener("click", () => { if (pages.length > 1) pages.pop(); void showEntries(); });
  next.addEventListener("click", () => { if (lastKey) pages.push(lastKey); void showEntries(); });
  prefix.addEventListener("input", () => { pages.length = 1; void showEntries(); });
  element("refresh").addEventListener("click", () => { pages.length = 1; void showEntries(); });
  return {
    storage,
    resolveImage: (build: string) => downloads.resolve(build),
    resolveContainerRoot: (build: string, fallback: string) => downloads.resolveContainerRoot(build, fallback),
    async connected(vm: KernelHandle, filesystem: Cvmfs) { await downloads.connect(vm, filesystem); library.refreshDownloads(); },
    disconnected() {
      downloads.disconnect();
      library.unavailable("CVMFS is unavailable, so Neurodesk applications cannot be listed in this session.");
    },
    /** The guest application catalog is ready; launching never waits for storage. */
    desktopReady(catalog: ApplicationCatalog) { library.ready(catalog); },
    /** First cache-missed guest read inside a build's Apptainer image. */
    containerLoading(build: string) { library.containerLoading(build); },
  };
}
