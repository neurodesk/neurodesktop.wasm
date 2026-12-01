import { DiskCache, type EntryCursor } from "./cvmfs/cache.ts";
import { arm64Build, type ContainerPlan, type Cvmfs } from "./cvmfs/filesystem.ts";
import { formatBytes } from "./transfers.ts";

const number = new Intl.NumberFormat();

export function setupCacheManager(repository: string) {
  const dialog = document.querySelector<HTMLDialogElement>("#cache-manager")!;
  const element = <T extends HTMLElement>(id: string) => dialog.querySelector<T>("#cache-" + id)!;
  const build = element<HTMLSelectElement>("build");
  const status = element("status");
  const download = element<HTMLButtonElement>("download");
  const cancel = element<HTMLButtonElement>("cancel");
  const progress = element<HTMLProgressElement>("progress");
  const previous = element<HTMLButtonElement>("prev");
  const next = element<HTMLButtonElement>("next");
  let fs: Cvmfs | undefined;
  let unavailable = "Connecting to the signed repository…";
  let diskError = "";
  const storage = DiskCache.open(repository).catch(error => {
    diskError = `Browser storage is unavailable: ${String(error)}`;
    return undefined;
  });
  let buildsLoaded = false;
  let plan: ContainerPlan | undefined;
  let task: AbortController | undefined;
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

  async function listBuilds() {
    if (buildsLoaded || !dialog.open) return;
    if (!fs || !(await storage)) {
      build.replaceChildren(new Option(diskError || unavailable, ""));
      return;
    }
    try {
      const builds = (await fs.readdir("/containers"))
        .filter(entry => entry.type === "dir" && arm64Build.test(entry.name)).map(entry => entry.name).sort();
      if (buildsLoaded) return;
      build.replaceChildren(new Option("Choose a build…", ""), ...builds.map(name => new Option(name, name)));
      build.disabled = false;
      buildsLoaded = true;
    } catch (error) { status.textContent = String(error); }
  }

  async function run(inspect: boolean) {
    if (!fs || !build.value || task) return;
    const db = await storage;
    if (!db || task) return;
    const controller = new AbortController();
    task = controller;
    let complete = false;
    cancel.hidden = false;
    cancel.disabled = false;
    build.disabled = download.disabled = true;
    progress.hidden = false;
    progress.removeAttribute("value");
    try {
      if (inspect || !plan) {
        plan = undefined;
        status.textContent = "Reading the signed container catalogs…";
        plan = await fs.planContainer(build.value, controller.signal);
        const stored = new Set(await db.keys());
        let cached = 0;
        for (const key of plan.objects.keys()) if (stored.has(key)) cached++;
        controller.signal.throwIfAborted();
        element("description").textContent = `${number.format(plan.files)} files · ${formatBytes(plan.bytes)} uncompressed · revision ${fs.snapshot.revision}`;
        progress.max = plan.objects.size;
        progress.value = cached;
        complete = cached === plan.objects.size;
        status.textContent = `${number.format(cached)} of ${number.format(plan.objects.size)} objects saved in this browser.`;
      } else {
        const total = plan.objects.size;
        let last = -Infinity;
        await fs.downloadContainer(plan, controller.signal, done => {
          if (done < total && performance.now() - last < 180) return;
          last = performance.now();
          progress.max = total;
          progress.value = done;
          status.textContent = `${number.format(done)} of ${number.format(total)} objects saved.`;
        });
        complete = true;
      }
      if (complete) status.textContent = "Complete. This container is cached in this browser.";
    } catch (error) {
      status.textContent = controller.signal.aborted ? "Cancelled. Previously saved objects can be reused." : String(error);
    } finally {
      task = undefined;
      build.disabled = false;
      cancel.hidden = true;
      download.disabled = complete || !build.value;
      download.textContent = plan ? "Download container" : "Inspect container";
      if (!plan) progress.hidden = true;
    }
  }

  function selectView(entries: boolean) {
    element("containers").hidden = entries;
    element("entries").hidden = !entries;
    element("containers-tab").setAttribute("aria-pressed", String(!entries));
    element("entries-tab").setAttribute("aria-pressed", String(entries));
    if (entries) void showEntries(); else void listBuilds();
  }
  document.querySelector("#cache-open")!.addEventListener("click", () => {
    dialog.showModal();
    selectView(!element("entries").hidden);
  });
  element("close").addEventListener("click", () => dialog.close());
  element("entries-tab").addEventListener("click", () => selectView(true));
  element("containers-tab").addEventListener("click", () => selectView(false));
  build.addEventListener("change", () => {
    plan = undefined;
    status.textContent = "";
    element("description").textContent = "Download the full Apptainer container to this browser for later sessions.";
    progress.hidden = true;
    download.disabled = !build.value;
    if (build.value) void run(true);
  });
  cancel.addEventListener("click", () => {
    task?.abort();
    cancel.disabled = true;
    status.textContent = "Finishing requests already in flight…";
  });
  download.addEventListener("click", () => void run(!plan));
  previous.addEventListener("click", () => { if (pages.length > 1) pages.pop(); void showEntries(); });
  next.addEventListener("click", () => { if (lastKey) pages.push(lastKey); void showEntries(); });
  prefix.addEventListener("input", () => { pages.length = 1; void showEntries(); });
  element("refresh").addEventListener("click", () => { pages.length = 1; void showEntries(); });
  return {
    storage,
    connected(filesystem: Cvmfs) { fs = filesystem; void listBuilds(); },
    disconnected() { unavailable = "CVMFS unavailable"; void listBuilds(); },
  };
}
