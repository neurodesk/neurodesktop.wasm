import type { ApplicationBuild, ApplicationCatalog } from "./applications.ts";
import type { ContainerDownloads, DownloadStatus } from "./container-downloads.ts";
import { formatBytes } from "./transfers.ts";

const number = new Intl.NumberFormat();
const DISMISSED_KEY = "neurodesktop:container-offers-dismissed";
const COMPLETE_NOTICE_MS = 8000;

interface Application {
  name: string;
  /** Newest first. */
  builds: ApplicationBuild[];
  search: string;
}

export function formatBuildDate(date: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(date);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : date;
}

function buildLabel(build: ApplicationBuild) {
  return `${build.name} ${build.version}`;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function readDismissed(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]") as string[]); }
  catch { return new Set(); }
}

function describe(status: DownloadStatus): string {
  switch (status.state) {
    case "planning": return "Reading the signed container catalogs…";
    case "downloading": return status.total
      ? `${number.format(status.done)} of ${number.format(status.total)} objects saved · ${Math.floor(status.done / status.total * 100)}%`
      : "Starting download…";
    case "cancelling": return "Cancelling after requests already in flight…";
    case "complete": return "All container objects are saved in this browser.";
    case "cancelled": return status.total
      ? `Paused at ${number.format(status.done)} of ${number.format(status.total)} objects. Saved objects are kept.`
      : "Cancelled.";
    case "error": return `Download failed: ${status.error}`;
    default: return status.total ? `${number.format(status.done)} of ${number.format(status.total)} objects already saved.` : "Files load on demand.";
  }
}

function planSummary(status: DownloadStatus) {
  return status.total ? `${number.format(status.files)} files · ${formatBytes(status.bytes)}` : "";
}

/** Applications dialog, top-bar entry point and non-modal container notices. */
export function setupApplicationLibrary(downloads: ContainerDownloads, openCache: () => void) {
  const $ = <T extends HTMLElement>(id: string) => document.querySelector<T>("#" + id)!;
  const opener = $<HTMLButtonElement>("apps-open");
  const dialog = $<HTMLDialogElement>("apps");
  const search = $<HTMLInputElement>("apps-search");
  const list = $<HTMLUListElement>("apps-list");
  const count = $("apps-count");
  const placeholder = $("apps-placeholder");
  const detail = $("apps-detail");
  const buildSelect = $<HTMLSelectElement>("apps-build");
  const shell = $<HTMLButtonElement>("apps-shell");
  const launchers = $<HTMLUListElement>("apps-launchers");
  const commandsStatus = $("apps-commands-status");
  const commands = $<HTMLUListElement>("apps-commands");
  const downloadStatus = $("apps-download-status");
  const downloadSummary = $("apps-download-summary");
  const progress = $<HTMLProgressElement>("apps-progress");
  const downloadButton = $<HTMLButtonElement>("apps-download");
  const cancelButton = $<HTMLButtonElement>("apps-cancel");
  const notices = $("notices");

  let catalog: ApplicationCatalog | undefined;
  let applications: Application[] = [];
  let builds = new Map<string, ApplicationBuild>();
  let selected: Application | undefined;
  let unavailable = "";
  const commandCache = new Map<string, Promise<string[]>>();
  const launching = new Set<string>();
  const offered = new Set<string>();
  const dismissed = readDismissed();

  const currentBuild = () => selected?.builds.find(build => build.id === buildSelect.value) ?? selected?.builds[0];
  const display = (id: string) => { const build = builds.get(id); return build ? buildLabel(build) : id; };

  // ---- Catalog list --------------------------------------------------------

  function renderList() {
    if (!catalog) {
      list.replaceChildren();
      count.textContent = unavailable || "Applications appear here shortly after the desktop starts.";
      search.disabled = true;
      return;
    }
    search.disabled = false;
    const terms = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = applications.filter(app => terms.every(term => app.search.includes(term)));
    count.textContent = terms.length
      ? `${number.format(matches.length)} of ${number.format(applications.length)} applications`
      : `${number.format(applications.length)} applications · ${number.format(builds.size)} builds`;
    if (!matches.length) count.textContent = applications.length ? "No applications match your search." : "No applications are published for this machine.";
    list.replaceChildren(...matches.map(app => {
      const latest = app.builds[0];
      const button = element("button", { type: "button", className: "app-item" },
        element("span", { className: "app-name" }, app.name),
        element("small", {}, `${latest.version} · ${formatBuildDate(latest.date)}${app.builds.length > 1 ? ` · ${app.builds.length} builds` : ""}`));
      button.dataset.app = app.name;
      if (app === selected) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => select(app, true));
      return element("li", {}, button);
    }));
  }

  function select(app: Application, focusDetail = false) {
    selected = app;
    for (const item of list.querySelectorAll<HTMLElement>(".app-item")) {
      if (item.dataset.app === app.name) item.setAttribute("aria-current", "true");
      else item.removeAttribute("aria-current");
    }
    $("apps-name").textContent = app.name;
    buildSelect.replaceChildren(...app.builds.map((build, index) =>
      new Option(`${build.version} · ${formatBuildDate(build.date)}${index === 0 ? " (latest)" : ""}`, build.id)));
    buildSelect.disabled = app.builds.length < 2;
    placeholder.hidden = true;
    detail.hidden = false;
    dialog.dataset.view = "detail";
    renderBuild();
    void downloads.inspect(buildSelect.value);
    if (focusDetail) $("apps-name").focus();
  }

  function renderBuild() {
    const build = currentBuild();
    if (!build) return;
    $("apps-build-id").textContent = build.id;
    shell.disabled = launching.has(build.id);
    shell.classList.toggle("primary", !build.launchers.length);
    launchers.replaceChildren(...build.launchers.map(launcher => {
      const button = element("button", { type: "button", className: "launch primary" }, `Open ${launcher.label}`);
      button.dataset.launcher = launcher.id;
      button.disabled = launching.has(build.id);
      button.addEventListener("click", () => launch(build, launcher.id, launcher.label));
      return element("li", {}, button);
    }));
    void renderCommands(build.id);
    renderDownload();
  }

  async function renderCommands(id: string) {
    let request = commandCache.get(id);
    if (!request) {
      request = catalog!.commands(id);
      commandCache.set(id, request);
      // Retry a failed lookup the next time this build is shown.
      request.catch(() => commandCache.delete(id));
    }
    commands.replaceChildren();
    commandsStatus.textContent = "Loading commands…";
    commands.setAttribute("aria-busy", "true");
    try {
      const names = await request;
      if (currentBuild()?.id !== id) return;
      commands.replaceChildren(...names.map(name => element("li", {}, element("code", {}, name))));
      commandsStatus.textContent = names.length
        ? `${number.format(names.length)} commands available in this build's shell.`
        : "This build does not list any commands.";
    } catch (error) {
      if (currentBuild()?.id === id) commandsStatus.textContent = `Commands unavailable: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      if (currentBuild()?.id === id) commands.removeAttribute("aria-busy");
    }
  }

  async function renderDownload() {
    const build = currentBuild();
    if (!build) return;
    const status = downloads.status(build.id);
    const busy = downloads.running(build.id);
    downloadStatus.textContent = describe(status);
    downloadSummary.textContent = planSummary(status);
    progress.hidden = status.state === "idle" || status.state === "error" && !status.total;
    if (status.total) { progress.max = status.total; progress.value = status.done; }
    else progress.removeAttribute("value");
    cancelButton.hidden = !busy;
    cancelButton.disabled = status.state === "cancelling";
    downloadButton.hidden = busy || status.state === "complete";
    downloadButton.textContent = status.state === "cancelled" ? "Resume download"
      : status.state === "error" ? "Retry download" : "Download container";
    detail.dataset.download = status.state;
    if (!busy && status.state !== "complete") {
      const reason = await downloads.blocked();
      if (currentBuild()?.id !== build.id) return;
      downloadButton.disabled = Boolean(reason);
      if (reason && status.state === "idle") downloadStatus.textContent = reason;
    }
  }

  // ---- Launch ----------------------------------------------------------------

  async function launch(build: ApplicationBuild, launcherId?: string, label?: string) {
    if (!catalog || launching.has(build.id)) return;
    launching.add(build.id);
    renderBuild();
    dialog.close();
    $("screen").focus();
    const what = label ? `${label} (${buildLabel(build)})` : `${buildLabel(build)} shell`;
    const notice = showNotice("launch", build.id, { title: `Opening ${what}…`, busy: true });
    try {
      await catalog.launch(build.id, launcherId);
      notice.remove();
    } catch (error) {
      showNotice("launch", build.id, {
        title: `Could not open ${what}`,
        body: error instanceof Error ? error.message : String(error),
        tone: "error",
        actions: [{ label: "Dismiss", action: "dismiss", run: n => n.remove() }],
      });
    } finally {
      launching.delete(build.id);
      if (currentBuild()?.id === build.id) renderBuild();
    }
  }

  // ---- Notices -------------------------------------------------------------

  interface NoticeAction { label: string; action: string; primary?: boolean; run: (notice: HTMLElement) => void }
  interface NoticeContent {
    title: string;
    body?: string;
    tone?: "error" | "success";
    busy?: boolean;
    progress?: DownloadStatus;
    actions?: NoticeAction[];
  }

  function showNotice(kind: string, build: string, content: NoticeContent) {
    let notice = Array.from(notices.children as HTMLCollectionOf<HTMLElement>)
      .find(node => node.dataset.kind === kind && node.dataset.build === build);
    const focused = notice?.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.action : undefined;
    if (!notice) {
      notice = element("div", { className: "notice" });
      notice.dataset.kind = kind;
      notice.dataset.build = build;
      notices.append(notice);
    }
    window.clearTimeout(Number(notice.dataset.timer));
    if (content.tone) notice.dataset.tone = content.tone; else delete notice.dataset.tone;
    notice.setAttribute("aria-busy", String(Boolean(content.busy)));
    const children: Node[] = [element("p", { className: "notice-title" }, content.title)];
    if (content.body) children.push(element("p", { className: "notice-body" }, content.body));
    if (content.progress) {
      const bar = element("progress", { className: "notice-progress" });
      bar.setAttribute("aria-label", `Downloading ${display(build)}`);
      if (content.progress.total) { bar.max = content.progress.total; bar.value = content.progress.done; }
      children.push(bar);
    }
    if (content.actions?.length) {
      children.push(element("div", { className: "notice-actions" }, ...content.actions.map(({ label, action, primary, run }) => {
        const button = element("button", { type: "button" }, label);
        button.dataset.action = action;
        if (primary) button.className = "primary";
        button.addEventListener("click", () => run(notice!));
        return button;
      })));
    }
    notice.replaceChildren(...children);
    if (focused) notice.querySelector<HTMLElement>(`[data-action="${focused}"]`)?.focus();
    return notice;
  }

  function findNotice(kind: string, build: string) {
    return notices.querySelector<HTMLElement>(`.notice[data-kind="${kind}"][data-build="${CSS.escape(build)}"]`);
  }

  function dismissOffer(build: string, remember: boolean) {
    findNotice("download", build)?.remove();
    if (!remember) return;
    dismissed.add(build);
    try { localStorage.setItem(DISMISSED_KEY, JSON.stringify(Array.from(dismissed).slice(-200))); } catch { /* private mode */ }
  }

  /** Render the background download notice for a build, if it is visible. */
  function renderDownloadNotice(status: DownloadStatus, create = false) {
    const { build } = status;
    const existing = findNotice("download", build);
    if (!existing && !create) return;
    if (existing?.dataset.hidden === "true" && status.state !== "error" && status.state !== "complete") return;
    const name = display(build);
    const hide: NoticeAction = { label: "Hide", action: "hide", run: n => { n.dataset.hidden = "true"; n.hidden = true; } };
    const dismiss: NoticeAction = { label: "Dismiss", action: "dismiss", run: n => n.remove() };
    let content: NoticeContent;
    switch (status.state) {
      case "planning":
      case "downloading":
      case "cancelling":
        content = { title: `Downloading ${name}`, body: describe(status), busy: true, progress: status, actions: [
          { label: "Cancel", action: "cancel", run: () => downloads.cancel(build) }, hide] };
        break;
      case "complete":
        content = { title: `${name} is saved in this browser`, body: planSummary(status), tone: "success", actions: [dismiss] };
        break;
      case "cancelled":
        content = { title: `Download of ${name} paused`, body: "Saved objects are kept. Resume here or from Applications.", actions: [
          { label: "Resume", action: "resume", primary: true, run: () => void downloads.start(build) }, dismiss] };
        break;
      case "error":
        content = { title: `Could not download ${name}`, body: status.error, tone: "error", actions: [
          { label: "Retry", action: "retry", primary: true, run: () => void downloads.start(build) }, dismiss] };
        break;
      default:
        return;
    }
    const notice = showNotice("download", build, content);
    notice.hidden = false;
    delete notice.dataset.hidden;
    if (status.state === "complete") {
      notice.dataset.timer = String(window.setTimeout(() => {
        if (!notice.matches(":hover, :focus-within")) notice.remove();
      }, COMPLETE_NOTICE_MS));
    }
  }

  function offer(build: string) {
    if (offered.has(build) || dismissed.has(build)) return;
    const status = downloads.status(build);
    if (downloads.running(build) || status.state === "complete") return;
    offered.add(build);
    showNotice("download", build, {
      title: `${display(build)} is loading on demand`,
      body: "Save the remaining files in this browser while you work.",
      actions: [
        { label: "Download rest", action: "download", primary: true, run: () => void downloads.start(build) },
        { label: "Not now", action: "dismiss", run: () => dismissOffer(build, true) },
      ],
    });
  }

  function updateOpener() {
    const active = downloads.active.length;
    opener.dataset.downloading = String(active > 0);
    $("apps-open-state").textContent = active ? ` (${active} download${active === 1 ? "" : "s"} running)` : "";
  }

  downloads.subscribe(status => {
    renderDownloadNotice(status, status.state === "planning");
    if (currentBuild()?.id === status.build) void renderDownload();
    updateOpener();
  });

  // ---- Dialog wiring -------------------------------------------------------

  opener.addEventListener("click", () => {
    renderList();
    if (selected) { renderBuild(); void downloads.inspect(buildSelect.value); }
    else { dialog.dataset.view = "list"; placeholder.hidden = false; detail.hidden = true; }
    dialog.showModal();
    if (!search.disabled && dialog.dataset.view === "list") search.focus();
  });
  $("apps-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => downloads.stopInspecting());
  $("apps-back").addEventListener("click", () => {
    dialog.dataset.view = "list";
    list.querySelector<HTMLElement>('[aria-current="true"]')?.focus();
  });
  $("apps-cache").addEventListener("click", () => { dialog.close(); openCache(); });
  dialog.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
  search.addEventListener("input", renderList);
  search.addEventListener("keydown", event => {
    if (event.key === "ArrowDown") { event.preventDefault(); list.querySelector<HTMLElement>(".app-item")?.focus(); }
    if (event.key === "Enter") {
      const first = list.querySelector<HTMLElement>(".app-item");
      if (first) { event.preventDefault(); first.click(); }
    }
  });
  list.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from(list.querySelectorAll<HTMLElement>(".app-item"));
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    event.preventDefault();
    if (event.key === "ArrowUp" && index === 0) search.focus();
    else items[Math.min(items.length - 1, index + (event.key === "ArrowDown" ? 1 : -1))].focus();
  });
  buildSelect.addEventListener("change", () => { renderBuild(); void downloads.inspect(buildSelect.value); });
  shell.addEventListener("click", () => { const build = currentBuild(); if (build) void launch(build); });
  downloadButton.addEventListener("click", () => {
    const build = currentBuild();
    if (!build) return;
    void downloads.start(build.id);
  });
  cancelButton.addEventListener("click", () => { const build = currentBuild(); if (build) downloads.cancel(build.id); });

  renderList();

  return {
    ready(next: ApplicationCatalog) {
      catalog = next;
      unavailable = "";
      builds = new Map(next.builds.map(build => [build.id, build]));
      const grouped = new Map<string, ApplicationBuild[]>();
      for (const build of next.builds) grouped.set(build.name, [...grouped.get(build.name) ?? [], build]);
      applications = Array.from(grouped, ([name, group]) => {
        group.sort((a, b) => b.date.localeCompare(a.date) || b.version.localeCompare(a.version, undefined, { numeric: true }));
        const search = [name, ...group.flatMap(build => [build.version, build.id, ...build.launchers.map(l => l.label)])].join(" ").toLowerCase();
        return { name, builds: group, search };
      }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
      const previous = selected?.name;
      selected = applications.find(app => app.name === previous);
      opener.dataset.ready = "true";
      if (dialog.open) {
        renderList();
        if (selected) select(selected);
        else if (!search.disabled && dialog.dataset.view !== "detail") search.focus();
      }
    },
    unavailable(reason: string) {
      unavailable = reason;
      if (dialog.open) renderList();
      if (selected && dialog.open) void renderDownload();
    },
    /** A cache-missed demand read inside a build's image: offer the rest, once. */
    containerLoading(build: string) { void downloads.blocked().then(reason => { if (!reason) offer(build); }); },
    refreshDownloads() { if (selected && dialog.open) void renderDownload(); },
  };
}
