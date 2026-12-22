import type { ApplicationBuild, ApplicationCatalog } from "./applications.ts";
import { activeArch, isLinuxEmu } from "./engine.ts";
import { setupLinuxEmuApplicationLibrary } from "./linuxemu/apps-menu.ts";
import { arm64Build } from "./cvmfs/filesystem.ts";
import { hasIndexedArchive, loadArchiveIndex } from "./archives/source.ts";
import { archiveHost, type Mirror } from "./archives/mirrors.ts";
import type { ContainerDownloads, DownloadStatus } from "./container-downloads.ts";
import { formatBytes } from "./transfers.ts";

const number = new Intl.NumberFormat();
const DISMISSED_KEY = "neurodesktop:container-offers-dismissed";
const COMPLETE_NOTICE_MS = 8000;

interface Application {
  name: string;
  /** Native arm64 builds newest first, then x86_64 builds newest first. */
  builds: ApplicationBuild[];
  search: string;
}

type Architecture = "arm64" | "x86_64";

/** Inventory architecture. Builds without one are classified by their name and are never treated as runnable unless they are arm64 builds. */
export function architectureOf(build: ApplicationBuild): Architecture {
  const declared = (build as { architecture?: string }).architecture;
  if (declared === "arm64" || declared === "x86_64") return declared;
  return arm64Build.test(build.id) ? "arm64" : "x86_64";
}
const runsHere = (build: ApplicationBuild) => architectureOf(build) === activeArch();

export function formatBuildDate(date: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(date);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : date;
}

function buildLabel(build: ApplicationBuild) {
  return `${build.name} ${build.version}`;
}

function architectureTag(text: string, arch: Architecture) {
  const tag = element("span", { className: "arch" }, text);
  tag.dataset.arch = arch;
  return tag;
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
  if (status.state === "planning") return "Preparing the archive source…";
  if (status.state === "downloading") return `Saving ${formatBytes(status.done)} of ${formatBytes(status.total)}`;
  if (status.state === "cancelled") return "Transfer stopped.";
  if (status.state === "error") return status.error;
  if (status.mode === "local") return "Using the saved archive.";
  if (status.mode === "stream") return "Streaming the compressed archive on demand.";
  return status.error || (status.mode === "auto" ? "The next launch streams compressed archive ranges. CVMFS is the fallback." : "Using CVMFS on demand.");
}

/** Applications dialog, top-bar entry point and non-modal container notices. */
export function setupApplicationLibrary(downloads: ContainerDownloads, openCache: () => void) {
  if (isLinuxEmu()) return setupLinuxEmuApplicationLibrary(downloads, openCache);
  const $ = <T extends HTMLElement>(id: string) => document.querySelector<T>("#" + id)!;
  const opener = $<HTMLButtonElement>("apps-open");
  const dialog = $<HTMLDialogElement>("apps");
  const search = $<HTMLInputElement>("apps-search");
  const filter = $<HTMLSelectElement>("apps-filter");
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
  const nativePanel = $("apps-native");
  const foreignPanel = $("apps-foreign");
  const foreignNative = $<HTMLButtonElement>("apps-foreign-native");
  const x86 = $<HTMLDialogElement>("apps-x86");
  const x86Native = $<HTMLButtonElement>("apps-x86-native");
  let x86Return: (() => void) | undefined;

  let catalog: ApplicationCatalog | undefined;
  let applications: Application[] = [];
  let builds = new Map<string, ApplicationBuild>();
  let selected: Application | undefined;
  let loading = "";
  let unavailable = "";
  const commandCache = new Map<string, Promise<string[]>>();
  const launching = new Set<string>();
  const offered = new Set<string>();
  const dismissed = readDismissed();

  const currentBuild = () => selected?.builds.find(build => build.id === buildSelect.value) ?? selected?.builds[0];
  const display = (id: string) => { const build = builds.get(id); return build ? buildLabel(build) : id; };

  // ---- Catalog list --------------------------------------------------------

  function formatSummary(matchesCount: number, foreignOnly: number, hasFilter: boolean): string {
    let base: string;
    if (!matchesCount) {
      base = applications.length ? "No applications match your search." : "No applications are published for this machine.";
    } else if (hasFilter) {
      base = `${number.format(matchesCount)} of ${number.format(applications.length)} applications`;
    } else {
      base = `${number.format(applications.length)} applications · ${number.format(builds.size)} builds`
        + (foreignOnly ? ` · ${number.format(foreignOnly)} x86_64 only` : "");
    }
    if (!catalog) {
      const note = unavailable || loading || "Preparing desktop…";
      return `${base} · ${note}`;
    }
    return base;
  }

  let lastMatchesCount = 0;
  let lastForeignOnly = 0;
  let lastHasFilter = false;

  function updateSummaryOnly() {
    if (!catalog && applications.length === 0) {
      count.textContent = unavailable || loading || "Applications appear here shortly after the desktop starts.";
      return;
    }
    count.textContent = formatSummary(lastMatchesCount, lastForeignOnly, lastHasFilter);
  }

  function renderList() {
    if (!catalog && applications.length === 0) {
      list.replaceChildren();
      count.textContent = unavailable || loading || "Applications appear here shortly after the desktop starts.";
      search.disabled = filter.disabled = true;
      return;
    }
    search.disabled = filter.disabled = false;
    const terms = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = applications.filter(app => {
      if (!terms.every(term => app.search.includes(term))) return false;
      if (filter.value === "saved") return app.builds.some(build => downloads.status(build.id).saved);
      if (filter.value === "native") return runsHere(app.builds[0]);
      if (filter.value === "foreign") return !runsHere(app.builds[0]);
      return true;
    });
    const foreignArch = activeArch() === "x86_64" ? "arm64" : "x86_64";
    const nativeArch = activeArch();
    const nativeOpt = filter.querySelector<HTMLOptionElement>('option[value="native"]');
    if (nativeOpt) nativeOpt.textContent = `Runs here (${nativeArch})`;
    const foreignOpt = filter.querySelector<HTMLOptionElement>('option[value="foreign"]');
    if (foreignOpt) foreignOpt.textContent = `${foreignArch} only`;
    const foreignOnly = applications.filter(app => !runsHere(app.builds[0])).length;
    lastMatchesCount = matches.length;
    lastForeignOnly = foreignOnly;
    lastHasFilter = Boolean(terms.length || filter.value);
    count.textContent = formatSummary(lastMatchesCount, lastForeignOnly, lastHasFilter);
    list.replaceChildren(...matches.map(app => {
      const latest = app.builds[0];
      const native = runsHere(latest);
      const mixed = native && !runsHere(app.builds.at(-1)!);
      const tags = element("span", { className: "app-arches" },
        native ? architectureTag(nativeArch, "arm64") : architectureTag(`${foreignArch} only`, "x86_64"));
      if (mixed) tags.append(" ", architectureTag(`+ ${foreignArch}`, "x86_64"));
      const button = element("button", { type: "button", className: "app-item" },
        element("span", { className: "app-name" }, app.name),
        element("small", {}, `${latest.version} · ${formatBuildDate(latest.date)}${app.builds.length > 1 ? ` · ${app.builds.length} builds` : ""}`),
        tags);
      button.dataset.app = app.name;
      button.dataset.arch = native ? (mixed ? "mixed" : "native") : "x86_64";
      if (app === selected) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => {
        select(app, native, filter.value === "saved" ? app.builds.find(build => downloads.status(build.id).saved)?.id : undefined);
        if (!native) showUnavailable(latest, button);
      });
      return element("li", {}, button);
    }));
  }

  function select(app: Application, focusDetail = false, buildId?: string) {
    selected = app;
    for (const item of list.querySelectorAll<HTMLElement>(".app-item")) {
      if (item.dataset.app === app.name) item.setAttribute("aria-current", "true");
      else item.removeAttribute("aria-current");
    }
    $("apps-name").textContent = app.name;
    const nativeArch = activeArch();
    const foreignArch: Architecture = nativeArch === "x86_64" ? "arm64" : "x86_64";
    const option = (build: ApplicationBuild, latest: boolean) => {
      const arch = architectureOf(build);
      const item = new Option(`${build.version} · ${formatBuildDate(build.date)} · ${runsHere(build) ? arch : `${arch}, not in this engine`}${latest ? " (latest)" : ""}`, build.id);
      item.dataset.arch = arch;
      return item;
    };
    const native = app.builds.filter(runsHere), foreign = app.builds.filter(build => !runsHere(build));
    if (native.length && foreign.length) {
      const group = (label: string, list: ApplicationBuild[]) => {
        const node = element("optgroup");
        node.label = label;
        node.append(...list.map((build, index) => option(build, index === 0)));
        return node;
      };
      buildSelect.replaceChildren(
        group(`${nativeArch} · opens here`, native),
        group(`${foreignArch} · ${foreignArch === "x86_64" ? "switch to linuxemu or Neurodesk Play" : "switch to ARM64 (unkernel)"}`, foreign),
      );
    } else buildSelect.replaceChildren(...app.builds.map((build, index) => option(build, index === 0)));
    if (buildId) buildSelect.value = buildId;
    buildSelect.disabled = app.builds.length < 2;
    placeholder.hidden = true;
    detail.hidden = false;
    dialog.dataset.view = "detail";
    renderBuild();

    if (focusDetail) $("apps-name").focus();
  }

  function renderBuild() {
    const build = currentBuild();
    if (!build) return;
    $("apps-build-id").textContent = build.id;
    const arch = architectureOf(build);
    const isNative = runsHere(build);
    const nativeArch = activeArch();
    const archTag = $("apps-build-arch");
    archTag.dataset.arch = isNative ? "arm64" : "x86_64";
    archTag.textContent = isNative ? `${arch} · opens here` : `${arch} · not available in ${nativeArch} engine`;
    detail.dataset.arch = isNative ? "arm64" : "x86_64";
    nativePanel.hidden = !isNative;
    foreignPanel.hidden = isNative;
    const shellHint = document.querySelector<HTMLElement>(".apps-open-row .muted");
    if (shellHint) {
      shellHint.textContent = nativeArch === "x86_64"
        ? "x86_64 container shell in linuxemu"
        : "Apptainer shell in LXTerminal";
    }
    if (!isNative) {
      const msg = foreignPanel.querySelector<HTMLParagraphElement>("p");
      if (msg) {
        msg.innerHTML = nativeArch === "x86_64"
          ? `<strong>arm64 build.</strong> Switch Runtime Engine to ARM64 (unkernel) in the Neurodesk menu to run this build.`
          : `<strong>x86_64 build.</strong> Switch Runtime Engine to x86_64 WebGPU (linuxemu) in the Neurodesk menu, or use Neurodesk Play / a local installation.`;
      }
      // Never look up commands, archive sources or launchers for a build this VM cannot run.
      const alternative = selected?.builds.find(runsHere);
      foreignNative.hidden = !alternative;
      if (alternative) { foreignNative.textContent = `Use ${nativeArch} build ${alternative.version}`; foreignNative.dataset.build = alternative.id; }
      return;
    }
    const launchBlocked = !catalog || launching.has(build.id);
    const waitTitle = !catalog ? (unavailable || loading || "Waiting for desktop & CVMFS to finish connecting…") : "";
    shell.disabled = launchBlocked;
    shell.title = waitTitle;
    shell.classList.toggle("primary", !build.launchers.length);
    launchers.replaceChildren(...build.launchers.map(launcher => {
      const button = element("button", { type: "button", className: "launch primary" }, `Open ${launcher.label}`);
      button.dataset.launcher = launcher.id;
      button.disabled = launchBlocked;
      button.title = waitTitle;
      button.addEventListener("click", () => launch(build, launcher.id, launcher.label));
      return element("li", {}, button);
    }));
    void renderCommands(build.id);
    renderDownload();
  }

  async function renderCommands(id: string) {
    if (!runsHere(builds.get(id) ?? currentBuild()!)) return;
    if (!catalog) {
      commands.replaceChildren();
      commandsStatus.textContent = unavailable || loading || "Commands load once CVMFS finishes connecting.";
      commands.removeAttribute("aria-busy");
      return;
    }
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

  const mirror = $<HTMLSelectElement>("apps-mirror");
  let mirrorBuild = "";
  void loadArchiveIndex().then(() => { mirrorBuild = ""; renderDownload(); }).catch(() => {});
  const filePicker = $<HTMLInputElement>("apps-archive-file");
  const streamButton = $<HTMLButtonElement>("apps-stream");
  const cvmfsButton = $<HTMLButtonElement>("apps-cvmfs");

  function renderDownload() {
    const build = currentBuild();
    if (!build || !runsHere(build)) return;
    const status = downloads.status(build.id);
    const busy = downloads.running(build.id);
    const busyOrRemote = busy || Boolean(status.remote);
    if (mirrorBuild !== build.id) {
      mirror.querySelector('option[value="Indexed"]')?.remove();
      const indexed = hasIndexedArchive(build.id);
      if (indexed) { mirror.add(new Option("Static archive mirror", "Indexed"), 0); mirror.value = "Indexed"; }
      else mirror.value = "S3";
      // S3 is the only direct mirror, so the choice only appears beside a static index.
      mirror.hidden = !indexed;
      for (const label of mirror.labels) label.hidden = !indexed;
      mirrorBuild = build.id;
    }
    if (status.mode === "stream" && status.mirror) mirror.value = status.mirror;
    downloadStatus.textContent = status.remote && (status.state === "planning" || status.state === "downloading")
      ? (status.total ? `Saving in another tab (${formatBytes(status.done)} of ${formatBytes(status.total)})…` : "Saving in another tab…")
      : describe(status);
    downloadSummary.textContent = status.total ? `${formatBytes(status.total)} compressed` : "";
    detail.dataset.download = status.state;
    detail.dataset.source = status.mode;
    mirror.disabled = !catalog || busyOrRemote || (status.mode === "local" || status.mode === "stream");
    filePicker.disabled = !catalog || busyOrRemote || (status.mode === "local" || status.mode === "stream");
    $<HTMLAnchorElement>("apps-mirror-link").href = archiveHost + encodeURIComponent(build.id) + ".simg";
    streamButton.hidden = (status.mode === "local" || status.mode === "stream") || status.saved;
    downloadButton.hidden = status.mode === "local";
    downloadButton.textContent = status.saved ? "Use saved archive" : "Save full archive";
    cvmfsButton.hidden = status.mode === "CVMFS";
    streamButton.disabled = cvmfsButton.disabled = downloadButton.disabled = !catalog || busyOrRemote;
    cancelButton.hidden = !busy;
    progress.hidden = status.state !== "downloading";
    if (status.total) { progress.max = status.total; progress.value = status.done; }
    $("apps-import").hidden = (status.mode === "local" || status.mode === "stream") || status.saved;
    if (status.state === "error" && !status.saved) ($<HTMLDetailsElement>("apps-import")).open = true;
  }

  function sourceSettings(build: string) {
    const item = applications.find(app => app.builds.some(version => version.id === build));
    if (!item || !runsHere(builds.get(build)!)) return;
    if (!dialog.open) dialog.showModal();
    select(item, false, build);
    $("apps-source-heading").focus();
  }

  // ---- Launch ----------------------------------------------------------------

  async function launch(build: ApplicationBuild, launcherId?: string, label?: string) {
    if (!runsHere(build)) { showUnavailable(build, document.activeElement as HTMLElement | null); return; }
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

  // ---- x86_64 builds -------------------------------------------------------

  function showUnavailable(build: ApplicationBuild, trigger: HTMLElement | null) {
    const arch = architectureOf(build);
    const nativeArch = activeArch();
    const x86Badge = x86.querySelector<HTMLElement>(".arch");
    if (x86Badge) { x86Badge.textContent = arch; x86Badge.dataset.arch = "x86_64"; }
    $("apps-x86-heading").textContent = `Requires ${arch} runtime engine`;
    $("apps-x86-build").textContent = `${buildLabel(build)} · ${formatBuildDate(build.date)} · ${arch} · ${build.id}`;
    $("apps-x86-message").textContent = nativeArch === "x86_64"
      ? "This is an arm64 build. Switch Runtime Engine to ARM64 (unkernel) in the Neurodesk menu to run it."
      : "This is an x86_64 build. Switch Runtime Engine to x86_64 WebGPU (linuxemu) in the Neurodesk menu to run it in the browser, or use Neurodesk Play / a local installation.";
    const alternative = applications.find(app => app.name === build.name)?.builds.find(runsHere);
    x86Native.hidden = !alternative;
    if (alternative) { x86Native.textContent = `Use ${nativeArch} build ${alternative.version}`; x86Native.dataset.build = alternative.id; }
    x86Return = () => {
      if (trigger?.isConnected && trigger.checkVisibility()) trigger.focus();
      else $("apps-name").focus();
    };
    if (!x86.open) x86.showModal();
    $("apps-x86-back").focus();
  }

  function useNative(id: string | undefined) {
    if (!id || !selected?.builds.some(build => build.id === id)) return;
    buildSelect.value = id;
    renderBuild();
    dialog.dataset.view = "detail";
    buildSelect.focus();
  }

  function showList() {
    dialog.dataset.view = "list";
    (list.querySelector<HTMLElement>('[aria-current="true"]') ?? search).focus();
  }

  x86.addEventListener("close", () => { const after = x86Return; x86Return = undefined; after?.(); });
  x86.addEventListener("click", event => { if (event.target === x86) x86.close(); });
  $("apps-x86-back").addEventListener("click", () => { x86Return = showList; x86.close(); });
  x86Native.addEventListener("click", () => { const id = x86Native.dataset.build; x86Return = () => useNative(id); x86.close(); });
  foreignNative.addEventListener("click", () => useNative(foreignNative.dataset.build));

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
    delete notice.dataset.offer;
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
    if (status.state === "idle") {
      if (existing && existing.dataset.offer !== "1") existing.remove();
      return;
    }
    if (
      existing?.dataset.hidden === "true" &&
      !create &&
      status.state !== "error" &&
      status.state !== "complete"
    ) {
      return;
    }
    const name = display(build);
    const hide: NoticeAction = { label: "Hide", action: "hide", run: n => { n.dataset.hidden = "true"; n.hidden = true; } };
    const dismiss: NoticeAction = { label: "Dismiss", action: "dismiss", run: n => n.remove() };
    let content: NoticeContent;
    switch (status.state) {
      case "planning":
      case "downloading":
      case "cancelling":
        if (status.remote && existing?.dataset.offer === "1") {
          // Sibling progress temporarily replaces an active offer; allow the offer to re-appear
          // if the sibling save cancels without completing.
          offered.delete(build);
        }
        content = status.remote
          ? {
              title: name,
              body: status.total
                ? `Saving in another tab (${formatBytes(status.done)} of ${formatBytes(status.total)})…`
                : "Saving in another tab…",
              busy: true,
              progress: status,
              actions: [hide],
            }
          : {
              title: name,
              body: describe(status),
              busy: true,
              progress: status,
              actions: [{ label: "Cancel", action: "cancel", run: () => downloads.cancel(build) }, hide],
            };
        break;
      case "complete":
        content = { title: name, body: describe(status), tone: "success", actions: [dismiss] };
        break;
      case "cancelled":
        content = { title: `Download of ${name} paused`, body: "Open container source to continue.", actions: [
          { label: "Container source", action: "resume", primary: true, run: () => sourceSettings(build) }, dismiss] };
        break;
      case "error":
        content = { title: `Could not change source for ${name}`, body: status.error, tone: "error", actions: [
          { label: "Container source", action: "retry", primary: true, run: () => sourceSettings(build) }, dismiss] };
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
    const notice = showNotice("download", build, {
      title: `${display(build)} is loading on demand`,
      body: "Use a compressed .simg archive to reduce individual file requests.",
      actions: [
        { label: "Switch source…", action: "source", primary: true, run: n => { n.remove(); sourceSettings(build); } },
        { label: "Not now", action: "dismiss", run: () => dismissOffer(build, true) },
      ],
    });
    notice.hidden = false;
    delete notice.dataset.hidden;
    notice.dataset.offer = "1";
  }

  function updateOpener() {
    const active = downloads.active.length;
    opener.dataset.downloading = String(active > 0);
    $("apps-open-state").textContent = active ? ` (${active} download${active === 1 ? "" : "s"} running)` : "";
  }

  downloads.subscribe(status => {
    if (status.mode === "stream" && status.state === "complete" && !offered.has(status.build) && !dismissed.has(status.build)) {
      offered.add(status.build);
      const notice = showNotice("download", status.build, {
        title: `Streaming ${display(status.build)}`, body: "Only the needed archive ranges are fetched.",
        actions: [
          { label: "Save full archive", action: "download", primary: true, run: () => void downloads.start(status.build, "save", "S3") },
          { label: "Not now", action: "dismiss", run: () => dismissOffer(status.build, true) },
        ],
      });
      notice.hidden = false;
      delete notice.dataset.hidden;
      notice.dataset.offer = "1";
    } else renderDownloadNotice(status, !status.remote && status.state === "planning");
    if (dialog.open && filter.value === "saved" && (status.state === "complete" || status.saved)) renderList();
    if (currentBuild()?.id === status.build) void renderDownload();
    updateOpener();
  });

  // ---- Dialog wiring -------------------------------------------------------

  document.addEventListener("neurodesk-unavailable", event => {
    const build = builds.get((event as CustomEvent<string>).detail);
    const app = build && applications.find(item => item.name === build.name);
    if (!build || runsHere(build) || !app) return;
    search.value = filter.value = "";
    renderList();
    select(app, false, build.id);
    if (!dialog.open) dialog.showModal();
    showUnavailable(build, buildSelect);
  });

  const touchInput = matchMedia("(pointer: coarse)");
  opener.addEventListener("click", () => {
    renderList();
    if (selected) { renderBuild();  }
    else { dialog.dataset.view = "list"; placeholder.hidden = false; detail.hidden = true; }
    dialog.showModal();
    if (!touchInput.matches && !search.disabled && dialog.dataset.view === "list") search.focus();
  });
  $("apps-close").addEventListener("click", () => dialog.close());
  $("apps-back").addEventListener("click", showList);
  $("apps-cache").addEventListener("click", () => { dialog.close(); openCache(); });
  dialog.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
  search.addEventListener("input", renderList);
  filter.addEventListener("change", renderList);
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
  buildSelect.addEventListener("change", () => {
    renderBuild();
    const build = currentBuild();
    if (build && !runsHere(build)) showUnavailable(build, buildSelect);
  });
  shell.addEventListener("click", () => { const build = currentBuild(); if (build) void launch(build); });
  mirror.addEventListener("change", () => { const b = currentBuild(); if (b) downloads.prefer(b.id, mirror.value as Mirror); renderDownload(); });
  streamButton.addEventListener("click", () => { const b = currentBuild(); if (b) void downloads.start(b.id, "stream", mirror.value as Mirror); });
  cvmfsButton.addEventListener("click", () => { const b = currentBuild(); if (b) void downloads.start(b.id, "cvmfs", mirror.value as Mirror); });
  filePicker.addEventListener("change", () => {
    const b = currentBuild(), file = filePicker.files?.[0];
    filePicker.value = "";
    if (b && file) void downloads.start(b.id, "save", mirror.value as Mirror, file);
  });
  downloadButton.addEventListener("click", () => {
    const build = currentBuild();
    if (!build) return;
    void downloads.start(build.id, "save", mirror.value as Mirror);
  });
  cancelButton.addEventListener("click", () => { const build = currentBuild(); if (build) downloads.cancel(build.id); });

  function populateBuilds(nextBuilds: ApplicationBuild[]) {
    builds = new Map(nextBuilds.map(build => [build.id, build]));
    const grouped = new Map<string, ApplicationBuild[]>();
    for (const build of nextBuilds) grouped.set(build.name, [...grouped.get(build.name) ?? [], build]);
    applications = Array.from(grouped, ([name, group]) => {
      // Prefer native arm64 builds: the first build is the default selection.
      group.sort((a, b) => Number(runsHere(b)) - Number(runsHere(a))
        || b.date.localeCompare(a.date) || b.version.localeCompare(a.version, undefined, { numeric: true }));
      const arches = new Set(group.map(architectureOf));
      const searchText = [name, ...group.flatMap(build => [build.version, build.id, ...(build.categories ?? []),
        ...build.launchers.map(l => l.label)]),
        ...(arches.has("arm64") ? ["arm64", "aarch64"] : []), ...(arches.has("x86_64") ? ["x86_64", "x86", "amd64", "x64"] : [])].join(" ").toLowerCase();
      return { name, builds: group, search: searchText };
    }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
    const previous = selected?.name;
    selected = applications.find(app => app.name === previous);
  }

  renderList();

  return {
    /** Populates a browsable preview catalog from the prebuilt menu bundle while CVMFS boots. */
    preview(nextBuilds: ApplicationBuild[]) {
      if (catalog || nextBuilds.length === 0) return;
      const prevBuildId = buildSelect.value;
      populateBuilds(nextBuilds);
      opener.dataset.preview = "true";
      renderList();
      if (selected && dialog.open) {
        select(selected, false, selected.builds.some(b => b.id === prevBuildId) ? prevBuildId : undefined);
      }
    },
    ready(next: ApplicationCatalog) {
      catalog = next;
      loading = "";
      unavailable = "";
      const prevBuildId = buildSelect.value;
      const wasInDetail = dialog.dataset.view === "detail";
      populateBuilds(next.builds);
      delete opener.dataset.preview;
      opener.dataset.ready = "true";
      renderList();
      if (!selected) {
        // Clear stale preview details when the previously selected preview app was removed/renamed.
        dialog.dataset.view = "list";
        placeholder.hidden = false;
        detail.hidden = true;
        if (dialog.open && !touchInput.matches && !search.disabled) search.focus();
      } else {
        // Always refresh build options even when closed so reopening never shows a removed preview build.
        const nextBuildId = selected.builds.some(b => b.id === prevBuildId) ? prevBuildId : undefined;
        select(selected, false, nextBuildId);
        if (!wasInDetail) dialog.dataset.view = "list";
      }
    },
    setStatus(text: string) {
      loading = text;
      if (!catalog) {
        updateSummaryOnly();
        if (selected && dialog.open && dialog.dataset.view === "detail") renderBuild();
      }
    },
    unavailable(reason: string) {
      unavailable = reason;
      if (dialog.open || applications.length > 0) renderList();
      if (selected && dialog.open) renderBuild();
    },
    /** A cache-missed demand read inside a build's image: offer the rest, once. */
    containerLoading(build: string) { void downloads.blocked().then(reason => { if (!reason) offer(build); }); },
    refreshDownloads() { if (selected && dialog.open) void renderDownload(); },
  };
}
