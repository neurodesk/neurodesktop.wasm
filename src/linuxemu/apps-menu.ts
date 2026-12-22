// Native Workstation Applications Browser for linuxemu (x86_64).
// Implements the Astra 6.3 3-pane Neurodesktop Menu specification:
//   - Strictly x86_64 only (all arm64 containers hidden before indexing)
//   - Anchored above the 48px bottom bar with live category grouping, real CVMFS PNG icons,
//     multi-launcher split button, compact Container Source card, filterable commands & keyboard nav.

import type { ApplicationBuild, ApplicationCatalog, ApplicationLauncher } from "../applications.ts";
import { arm64Build } from "../cvmfs/filesystem.ts";
import { hasIndexedArchive, loadArchiveIndex } from "../archives/source.ts";
import { archiveHost, type Mirror } from "../archives/mirrors.ts";
import type { ContainerDownloads, DownloadStatus } from "../container-downloads.ts";
import { formatBytes } from "../transfers.ts";
import "./apps-menu.css";

function architectureOf(build: ApplicationBuild): "arm64" | "x86_64" {
  const declared = (build as { architecture?: string }).architecture;
  if (declared === "arm64" || declared === "x86_64") return declared;
  return arm64Build.test(build.id) ? "arm64" : "x86_64";
}

function formatBuildDate(date: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(date);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : date;
}

const numberFmt = new Intl.NumberFormat();
const DISMISSED_KEY = "neurodesktop:container-offers-dismissed";
const COMPLETE_NOTICE_MS = 8000;
const INITIAL_CMD_CAP = 24;

interface LinuxEmuApp {
  name: string;
  displayName: string;
  builds: ApplicationBuild[];
  categories: string[];
  hasGui: boolean;
  iconPath?: string;
  search: string;
}

type CategoryKey = "__all__" | "__gui__" | "__saved__" | string;

interface CategoryGroupDef {
  id: string;
  label: string;
  lead: string[];
}

const CATEGORY_GROUPS: CategoryGroupDef[] = [
  {
    id: "imaging",
    label: "Imaging",
    lead: [
      "structural imaging",
      "functional imaging",
      "diffusion imaging",
      "quantitative imaging",
      "electrophysiology",
      "molecular imaging",
      "optical imaging",
      "preclinical imaging",
      "rodent imaging",
      "fetal imaging",
      "arterial spin labelling",
      "cryo em",
      "digital pathology",
      "spectroscopy",
      "body",
      "spine",
      "hippocampus",
    ],
  },
  {
    id: "processing",
    label: "Processing",
    lead: ["image segmentation", "image registration", "image reconstruction", "phase processing", "shape analysis"],
  },
  {
    id: "analysis",
    label: "Analysis & Display",
    lead: ["visualization", "quality control", "machine learning", "statistics"],
  },
  {
    id: "workflows",
    label: "Data & Workflows",
    lead: ["bids apps", "data organisation", "workflows", "programming", "data management"],
  },
];

const DISPLAY_NAMES: Record<string, string> = {
  afni: "AFNI",
  aidamri: "AIDAmri",
  amide: "AMIDE",
  ants: "ANTs",
  bart: "BART",
  bidscoin: "BIDScoin",
  bidsvue: "BIDSvue",
  brainvisa: "BrainVISA",
  cat12: "CAT12",
  colmap: "COLMAP",
  conn: "CONN",
  dcm2niix: "dcm2niix",
  dsistudio: "DSI Studio",
  eeglab: "EEGLAB",
  fiji: "Fiji",
  fmriprep: "fMRIPrep",
  freesurfer: "FreeSurfer",
  fsl: "FSL",
  gimp: "GIMP",
  itksnap: "ITK-SNAP",
  matlab: "MATLAB",
  mne: "MNE",
  mricrogl: "MRIcroGL",
  mricron: "MRIcron",
  mriqc: "MRIQC",
  mrtrix3: "MRtrix3",
  niimath: "Niimath",
  qgis: "QGIS",
  qsiprep: "QSIPrep",
  rstudio: "RStudio",
  slicer: "3D Slicer",
  spm12: "SPM12",
  spm25: "SPM25",
  vscode: "VS Code",
};

// Known predominantly-white transparent logos that need the #414043 dark tile exception
const DARK_LOGO_APPS = new Set<string>(["mrtrix3", "slicer", "3dslicer"]);

function formatAppDisplayName(name: string): string {
  const known = DISPLAY_NAMES[name.toLowerCase()];
  if (known) return known;
  if (/[A-Z]/.test(name)) return name;
  return name;
}

const ACRONYMS: Record<string, string> = {
  bids: "BIDS",
  mri: "MRI",
  fmri: "fMRI",
  em: "EM",
  asl: "ASL",
  eeg: "EEG",
  meg: "MEG",
  pet: "PET",
  ct: "CT",
  dti: "DTI",
  qc: "QC",
  ml: "ML",
  ai: "AI",
};

function formatCategoryName(raw: string): string {
  return raw
    .trim()
    .split(/\s+/)
    .map(w => {
      const low = w.toLowerCase();
      if (ACRONYMS[low]) return ACRONYMS[low];
      return low.charAt(0).toUpperCase() + low.slice(1);
    })
    .join(" ");
}

function monogramFor(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9]/g, "");
  if (!cleaned) return "?";
  const caps = name.match(/[A-Z]/g);
  if (caps && caps.length >= 2) return (caps[0] + caps[1]).slice(0, 2);
  return cleaned.slice(0, 2).toUpperCase();
}

function svgEl(paths: string, viewBox = "0 0 20 20"): string {
  return `<svg aria-hidden="true" viewBox="${viewBox}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

const ICONS = {
  grid: `<svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2h5v5H2V2Zm7 0h5v5H9V2ZM2 9h5v5H2V9Zm7 0h5v5H9V9Z"/></svg>`,
  monitor: svgEl(`<rect x="2.5" y="3.5" width="15" height="10" rx="2"/><path d="M7 16.5h6M10 13.5v3"/>`),
  download: svgEl(`<path d="M10 3v9.5m0 0-3.5-3.5M10 12.5l3.5-3.5M3.5 16.5h13"/>`),
  search: svgEl(`<circle cx="9" cy="9" r="5.5"/><path d="m13.2 13.2 3.8 3.8"/>`),
  close: svgEl(`<path d="M5 5l10 10M15 5 5 15"/>`),
  cache: svgEl(`<ellipse cx="10" cy="5.5" rx="6.5" ry="2.5"/><path d="M3.5 5.5v9c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-9"/><path d="M3.5 10c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5"/>`),
  play: `<svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 3.2 12.8 8l-8.3 4.8V3.2Z"/></svg>`,
  terminal: svgEl(`<rect x="2.25" y="3.5" width="15.5" height="13" rx="2"/><path d="m5.5 8 2.8 2.2-2.8 2.2M10.5 12.4h4"/>`),
  chevronDown: svgEl(`<path d="m5.5 8 4.5 4.5L14.5 8"/>`),
  back: svgEl(`<path d="M12.5 4.5 7 10l5.5 5.5"/>`),
  savedCheck: svgEl(`<circle cx="10" cy="10" r="7.5"/><path d="m6.8 10.2 2.2 2.2 4.2-4.6"/>`),
  brain: svgEl(`<path d="M10 4.2a3.2 3.2 0 0 0-5.8 1.8A2.8 2.8 0 0 0 3.5 11a3 3 0 0 0 2.7 4.4c1.3 0 2.5-.6 3.8-1.4m0-9.8a3.2 3.2 0 0 1 5.8 1.8A2.8 2.8 0 0 1 16.5 11a3 3 0 0 1-2.7 4.4c-1.3 0-2.5-.6-3.8-1.4m0-9.8v11.2"/>`),
  pulse: svgEl(`<circle cx="10" cy="10" r="6.8"/><circle cx="10" cy="10" r="3.4"/><circle cx="10" cy="10" r="0.9" fill="currentColor"/>`),
  fibers: svgEl(`<path d="M3.5 15.5C6.5 13 8 7 16.5 4.5M3.5 11.5C7 10 10.5 10 16.5 8.5M3.5 7.5C8 8.5 11.5 13 16.5 15.5"/>`),
  gauge: svgEl(`<path d="M4 14.5a6.5 6.5 0 1 1 12 0"/><path d="M10 12.5 13.5 8"/><circle cx="10" cy="12.5" r="1.2"/>`),
  wave: svgEl(`<path d="M2.5 10h2.5l2-5 3 10 2.5-6.5L14 10h3.5"/>`),
  molecule: svgEl(`<circle cx="10" cy="10" r="2"/><circle cx="5" cy="6" r="1.5"/><circle cx="15.5" cy="6.5" r="1.5"/><circle cx="6" cy="15" r="1.5"/><circle cx="15" cy="14.5" r="1.5"/><path d="m8.4 8.7-2.2-1.8m5.4 1.9 2.5-1.4m-5.3 4.2-1.9 2.1m4.7-2.2 2.2 1.9"/>`),
  lens: svgEl(`<circle cx="10" cy="10" r="4.5"/><path d="M10 2.8v2.2M10 15v2.2M2.8 10H5M15 10h2.2M5 5l1.5 1.5M13.5 13.5 15 15M15 5l-1.5 1.5M6.5 13.5 5 15"/>`),
  flask: svgEl(`<path d="M8 3.5h4M8.8 3.5v4.4L4.8 15a1.2 1.2 0 0 0 1 1.8h8.4a1.2 1.2 0 0 0 1-1.8l-4-7.1V3.5M6.8 12.5h6.4"/>`),
  droplet: svgEl(`<path d="M10 3.2S5 9 5 12.5a5 5 0 0 0 10 0C15 9 10 3.2 10 3.2Z"/>`),
  crystal: svgEl(`<path d="M10 2.8v14.4M3.8 6.4l12.4 7.2M16.2 6.4 3.8 13.6"/>`),
  slide: svgEl(`<rect x="3" y="4" width="14" height="12" rx="1.8"/><path d="M3 10h14M10 4v12"/>`),
  spectrum: svgEl(`<path d="M3.5 15.5h13M5.5 15.5v-4M8.5 15.5v-9M11.5 15.5v-6.5M14.5 15.5v-3"/>`),
  heart: svgEl(`<path d="M10 16.2s-6-3.6-6-8a3.4 3.4 0 0 1 6-2.2A3.4 3.4 0 0 1 16 8.2c0 4.4-6 8-6 8Z"/>`),
  scan: svgEl(`<rect x="4" y="3.5" width="12" height="13" rx="2"/><path d="M7 7.5h6M7 10.5h6M7 13.5h4"/>`),
  layers: svgEl(`<path d="M10 3 2.8 7 10 11l7.2-4L10 3Z"/><path d="m2.8 10.5 7.2 4 7.2-4M2.8 14l7.2 4 7.2-4"/>`),
  eye: svgEl(`<path d="M2.2 10S5.2 4.8 10 4.8 17.8 10 17.8 10 14.8 15.2 10 15.2 2.2 10 2.2 10Z"/><circle cx="10" cy="10" r="2.2"/>`),
  spark: svgEl(`<path d="M10 2.8v3.4M10 13.8v3.4M2.8 10h3.4M13.8 10h3.4M5 5l2.3 2.3M12.7 12.7 15 15M15 5l-2.3 2.3M7.3 12.7 5 15"/>`),
  folder: svgEl(`<path d="M2.5 15.5V5a1.5 1.5 0 0 1 1.5-1.5h3.8l1.7 2H16A1.5 1.5 0 0 1 17.5 7v8.5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5Z"/>`),
  workflow: svgEl(`<rect x="2.5" y="3.5" width="5" height="4.5" rx="1"/><rect x="12.5" y="3.5" width="5" height="4.5" rx="1"/><rect x="7.5" y="12" width="5" height="4.5" rx="1"/><path d="M5 8v2h10V8M10 10v2"/>`),
  code: svgEl(`<path d="m7 6.5-3.5 3.5L7 13.5M13 6.5l3.5 3.5-3.5 3.5M11 4.5l-2 11"/>`),
  diamond: svgEl(`<path d="M10 3.2 16.8 10 10 16.8 3.2 10 10 3.2Z"/>`),
};

function categoryIcon(cat: string): string {
  const c = cat.toLowerCase();
  if (c.includes("electrophysiology")) return ICONS.wave;
  if (c.includes("spectroscopy")) return ICONS.spectrum;
  if (c.includes("functional")) return ICONS.pulse;
  if (c.includes("diffusion")) return ICONS.fibers;
  if (c.includes("quantitative")) return ICONS.gauge;
  if (c.includes("molecular")) return ICONS.molecule;
  if (c.includes("optical")) return ICONS.lens;
  if (c.includes("preclinical") || c.includes("rodent")) return ICONS.flask;
  if (c.includes("fetal")) return ICONS.heart;
  if (c.includes("arterial")) return ICONS.droplet;
  if (c.includes("cryo")) return ICONS.crystal;
  if (c.includes("pathology")) return ICONS.slide;
  if (c.includes("structural") || c.includes("hippocampus")) return ICONS.brain;
  if (c.includes("spine") || c.includes("body") || c.includes("imaging")) return ICONS.scan;
  if (c.includes("segmentation") || c.includes("registration") || c.includes("reconstruction") || c.includes("phase") || c.includes("shape")) return ICONS.layers;
  if (c.includes("visualization")) return ICONS.eye;
  if (c.includes("machine learning") || c.includes("statistics") || c.includes("quality")) return ICONS.spark;
  if (c.includes("data") || c.includes("bids")) return ICONS.folder;
  if (c.includes("workflow")) return ICONS.workflow;
  if (c.includes("programming")) return ICONS.code;
  return ICONS.diamond;
}

function readDismissed(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]") as string[]); }
  catch { return new Set(); }
}

function describeSource(status: DownloadStatus): string {
  if (status.state === "planning") return "Preparing archive source…";
  if (status.state === "downloading") return `Saving ${formatBytes(status.done)} of ${formatBytes(status.total)}`;
  if (status.state === "cancelled") return "Download paused";
  if (status.state === "error") return status.error;
  if (status.mode === "local") return "Saved locally";
  if (status.mode === "stream") return "Streaming archive";
  if (status.mode === "CVMFS") return "CVMFS on demand";
  return status.error || "Streaming archive (default)";
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

export function setupLinuxEmuApplicationLibrary(downloads: ContainerDownloads, openCache: () => void) {
  const opener = document.querySelector<HTMLButtonElement>("#apps-open")!;
  const openerState = document.querySelector<HTMLElement>("#apps-open-state")!;
  const dialog = document.querySelector<HTMLDialogElement>("#apps")!;
  const notices = document.querySelector<HTMLElement>("#notices")!;

  // Replace legacy dialog interior with the 3-pane Neurodesktop Workstation Menu
  dialog.dataset.view = "list";
  dialog.innerHTML = `
    <div class="nd-apps-header">
      <h2 id="apps-heading" class="nd-apps-title">${ICONS.grid}<span>Applications</span></h2>
      <div class="nd-apps-search-wrap">
        <span class="nd-apps-search-icon">${ICONS.search}</span>
        <label for="nd-apps-search" class="visually-hidden">Search applications</label>
        <input id="nd-apps-search" class="nd-apps-search" type="search" placeholder="Search applications, versions or tools" autocomplete="off" spellcheck="false" disabled>
        <button id="nd-apps-search-clear" class="nd-apps-search-clear" type="button" aria-label="Clear search" hidden>${ICONS.close}</button>
      </div>
      <button id="nd-apps-close" class="nd-apps-close" type="button" aria-label="Close applications">${ICONS.close}</button>
    </div>
    <div class="nd-apps-body">
      <aside class="nd-apps-cats" aria-label="Application categories">
        <div id="nd-apps-quick" class="nd-apps-quick" role="group" aria-label="Quick filters"></div>
        <div id="nd-apps-cat-scroll" class="nd-apps-cat-scroll"></div>
        <div class="nd-apps-cat-footer">
          <button id="nd-apps-cache" class="nd-apps-cache-btn" type="button">${ICONS.cache}<span>Manage cache</span></button>
        </div>
      </aside>
      <div class="nd-apps-list-pane">
        <div class="nd-apps-cat-select-wrap">
          <select id="nd-apps-cat-select" class="nd-apps-cat-select" aria-label="Filter by category"></select>
        </div>
        <p id="nd-apps-summary" class="nd-apps-summary" role="status">Loading applications…</p>
        <ul id="nd-apps-list" class="nd-apps-list" role="listbox" aria-label="Applications"></ul>
      </div>
      <section id="nd-apps-detail" class="nd-apps-detail" aria-live="polite"></section>
    </div>
  `;

  const search = dialog.querySelector<HTMLInputElement>("#nd-apps-search")!;
  const searchClear = dialog.querySelector<HTMLButtonElement>("#nd-apps-search-clear")!;
  const closeBtn = dialog.querySelector<HTMLButtonElement>("#nd-apps-close")!;
  const quickEl = dialog.querySelector<HTMLElement>("#nd-apps-quick")!;
  const catScrollEl = dialog.querySelector<HTMLElement>("#nd-apps-cat-scroll")!;
  const catSelect = dialog.querySelector<HTMLSelectElement>("#nd-apps-cat-select")!;
  const cacheBtn = dialog.querySelector<HTMLButtonElement>("#nd-apps-cache")!;
  const summaryEl = dialog.querySelector<HTMLElement>("#nd-apps-summary")!;
  const listEl = dialog.querySelector<HTMLUListElement>("#nd-apps-list")!;
  const detailEl = dialog.querySelector<HTMLElement>("#nd-apps-detail")!;

  let catalog: ApplicationCatalog | undefined;
  let applications: LinuxEmuApp[] = [];
  let buildsById = new Map<string, ApplicationBuild>();
  let allCategories: { id: string; label: string; group: string }[] = [];
  let activeCategory: CategoryKey = "__all__";
  let selectedApp: LinuxEmuApp | undefined;
  let selectedBuildId = "";
  let unavailableReason = "";
  let invokerEl: HTMLElement | null = null;
  let savedListScroll = 0;

  const commandCache = new Map<string, Promise<string[]>>();
  const launching = new Set<string>();
  const offered = new Set<string>();
  const dismissed = readDismissed();
  let cmdDebounce = 0;
  let cmdRequestSeq = 0;
  let currentCommands: string[] = [];
  let commandsLoadedBuildId = "";
  let commandsExpanded = false;
  let commandsFilterText = "";
  let sourceMoreOpen = false;
  let splitMenuOpen = false;
  let descExpanded = false;

  const touchInput = matchMedia("(pointer: coarse)");
  const resolvedIconUrls = new Map<string, string | null>();
  let iconObserver: IntersectionObserver | undefined;

  void loadArchiveIndex().then(() => { if (dialog.open && selectedApp) renderDetail(); }).catch(() => {});

  // ---- Anchored Positioning (Astra §1) ----
  function positionDialog() {
    const topbar = document.querySelector<HTMLElement>(".topbar");
    const tbRect = topbar?.getBoundingClientRect();
    const btnRect = opener.getBoundingClientRect();
    const menuW = Math.min(1080, window.innerWidth - 32);
    const left = Math.max(16, Math.min(btnRect.left, window.innerWidth - menuW - 16));
    const barH = tbRect ? Math.max(48, window.innerHeight - tbRect.top) : 48;
    dialog.style.setProperty("--nd-apps-left", `${Math.round(left)}px`);
    dialog.style.setProperty("--nd-apps-bottom", `${Math.round(barH + 12)}px`);
    dialog.style.setProperty("--nd-apps-bottom-flush", `${Math.round(barH)}px`);
  }

  function syncDescriptionOverflow() {
    if (descExpanded) return;
    const p = detailEl.querySelector<HTMLElement>(".nd-apps-desc");
    const toggle = detailEl.querySelector<HTMLButtonElement>(".nd-apps-desc-toggle");
    if (!p || !toggle) return;
    toggle.hidden = p.scrollHeight <= p.clientHeight + 1;
  }

  window.addEventListener("resize", () => {
    if (dialog.open) {
      positionDialog();
      syncDescriptionOverflow();
    }
  });

  // ---- Lazy CVMFS PNG Icon Loader ----
  function applyIconTile(tile: HTMLElement, path: string | undefined, appName: string, eager = false) {
    tile.innerHTML = "";
    delete tile.dataset.darkLogo;
    if (!path || !catalog?.iconUrl) {
      tile.dataset.state = "fallback";
      tile.textContent = monogramFor(appName);
      return;
    }
    const cached = resolvedIconUrls.get(path);
    if (cached !== undefined) {
      if (cached) {
        tile.dataset.state = "loaded";
        if (DARK_LOGO_APPS.has(appName.toLowerCase())) tile.dataset.darkLogo = "true";
        const img = document.createElement("img");
        img.src = cached;
        img.alt = "";
        img.decoding = "async";
        tile.append(img);
      } else {
        tile.dataset.state = "fallback";
        tile.textContent = monogramFor(appName);
      }
      return;
    }
    tile.dataset.state = "loading";
    tile.dataset.iconPath = path;
    tile.dataset.iconApp = appName;
    if (!eager && iconObserver) iconObserver.observe(tile);
    else void hydrateTile(tile);
  }

  async function hydrateTile(tile: HTMLElement) {
    const path = tile.dataset.iconPath;
    const appName = tile.dataset.iconApp ?? "";
    if (!path || !catalog?.iconUrl) return;
    delete tile.dataset.iconPath;
    let url: string | null = null;
    try {
      url = await catalog.iconUrl(path);
    } catch {
      url = null;
    }
    resolvedIconUrls.set(path, url);
    if (!tile.isConnected) return;
    applyIconTile(tile, path, appName, true);
  }

  function ensureIconObserver() {
    if (iconObserver) return;
    iconObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const target = entry.target as HTMLElement;
          iconObserver?.unobserve(target);
          void hydrateTile(target);
        }
      }
    }, { root: listEl, rootMargin: "140px 0px" });
  }

  // ---- Filtering & Grouping ----
  const isSavedApp = (app: LinuxEmuApp) => app.builds.some(b => downloads.status(b.id).saved);

  function searchMatches(): LinuxEmuApp[] {
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return applications;
    return applications.filter(app => terms.every(t => app.search.includes(t)));
  }

  function visibleApps(base = searchMatches()): LinuxEmuApp[] {
    if (activeCategory === "__all__") return base;
    if (activeCategory === "__gui__") return base.filter(a => a.hasGui);
    if (activeCategory === "__saved__") return base.filter(isSavedApp);
    return base.filter(a => a.categories.includes(activeCategory));
  }

  function currentBuild(): ApplicationBuild | undefined {
    if (!selectedApp) return undefined;
    return selectedApp.builds.find(b => b.id === selectedBuildId) ?? selectedApp.builds[0];
  }

  const displayBuild = (id: string) => {
    const b = buildsById.get(id);
    return b ? `${formatAppDisplayName(b.name)} ${b.version}` : id;
  };

  // ---- Notices (preserves download/streaming/launch toast behavior) ----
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
      notice = el("div", { className: "notice" });
      notice.dataset.kind = kind;
      notice.dataset.build = build;
      notices.append(notice);
    }
    window.clearTimeout(Number(notice.dataset.timer));
    if (content.tone) notice.dataset.tone = content.tone; else delete notice.dataset.tone;
    notice.setAttribute("aria-busy", String(Boolean(content.busy)));
    const children: Node[] = [el("p", { className: "notice-title" }, content.title)];
    if (content.body) children.push(el("p", { className: "notice-body" }, content.body));
    if (content.progress) {
      const bar = el("progress", { className: "notice-progress" });
      bar.setAttribute("aria-label", `Downloading ${displayBuild(build)}`);
      if (content.progress.total) { bar.max = content.progress.total; bar.value = content.progress.done; }
      children.push(bar);
    }
    if (content.actions?.length) {
      children.push(el("div", { className: "notice-actions" }, ...content.actions.map(({ label, action, primary, run }) => {
        const button = el("button", { type: "button" }, label);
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
    try { localStorage.setItem(DISMISSED_KEY, JSON.stringify(Array.from(dismissed).slice(-200))); } catch {}
  }

  function openSourceForBuild(buildId: string) {
    const app = applications.find(a => a.builds.some(b => b.id === buildId));
    if (!app) return;
    activeCategory = "__all__";
    search.value = "";
    searchClear.hidden = true;
    selectedApp = app;
    selectedBuildId = buildId;
    sourceMoreOpen = true;
    openMenu(opener);
  }

  function renderDownloadNotice(status: DownloadStatus, create = false) {
    const { build } = status;
    const existing = findNotice("download", build);
    if (!existing && !create) return;
    if (existing?.dataset.hidden === "true" && status.state !== "error" && status.state !== "complete") return;
    const name = displayBuild(build);
    const hide: NoticeAction = { label: "Hide", action: "hide", run: n => { n.dataset.hidden = "true"; n.hidden = true; } };
    const dismiss: NoticeAction = { label: "Dismiss", action: "dismiss", run: n => n.remove() };
    let content: NoticeContent;
    switch (status.state) {
      case "planning":
      case "downloading":
      case "cancelling":
        content = { title: name, body: describeSource(status), busy: true, progress: status, actions: [
          { label: "Cancel", action: "cancel", run: () => downloads.cancel(build) }, hide] };
        break;
      case "complete":
        content = { title: name, body: describeSource(status), tone: "success", actions: [dismiss] };
        break;
      case "cancelled":
        content = { title: `Download of ${name} paused`, body: "Open container source to continue.", actions: [
          { label: "Container source", action: "resume", primary: true, run: () => openSourceForBuild(build) }, dismiss] };
        break;
      case "error":
        content = { title: `Could not change source for ${name}`, body: status.error, tone: "error", actions: [
          { label: "Container source", action: "retry", primary: true, run: () => openSourceForBuild(build) }, dismiss] };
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

  function updateOpenerState() {
    const active = downloads.active.length;
    opener.dataset.downloading = String(active > 0);
    openerState.textContent = active ? ` (${active} download${active === 1 ? "" : "s"} running)` : "";
  }

  // ---- Pane A: Categories ----
  function renderCategories(baseMatches: LinuxEmuApp[]) {
    const guiCount = baseMatches.filter(a => a.hasGui).length;
    const savedCount = baseMatches.filter(isSavedApp).length;

    const makeCatBtn = (key: CategoryKey, label: string, iconHtml: string, cnt: number) => {
      const btn = el("button", { type: "button", className: "nd-apps-cat-btn" });
      btn.dataset.cat = key;
      if (activeCategory === key) btn.setAttribute("aria-current", "true");
      btn.innerHTML = `${iconHtml}<span class="nd-apps-cat-label"></span><span class="nd-apps-cat-count"></span>`;
      btn.querySelector(".nd-apps-cat-label")!.textContent = label;
      btn.querySelector(".nd-apps-cat-count")!.textContent = numberFmt.format(cnt);
      btn.addEventListener("click", () => {
        activeCategory = key;
        savedListScroll = 0;
        listEl.scrollTop = 0;
        renderAll(true);
      });
      return btn;
    };

    quickEl.replaceChildren(
      makeCatBtn("__all__", "All Applications", ICONS.grid, baseMatches.length),
      makeCatBtn("__gui__", "GUI Apps", ICONS.monitor, guiCount),
      makeCatBtn("__saved__", "Saved Locally", ICONS.download, savedCount),
    );

    // Count distinct matching apps per category
    const catCounts = new Map<string, number>();
    for (const app of baseMatches) {
      for (const c of app.categories) catCounts.set(c, (catCounts.get(c) ?? 0) + 1);
    }

    const groupNodes: HTMLElement[] = [];
    const selectOpts: (HTMLOptionElement | HTMLOptGroupElement)[] = [
      new Option(`All Applications (${baseMatches.length})`, "__all__"),
      new Option(`GUI Apps (${guiCount})`, "__gui__"),
      new Option(`Saved Locally (${savedCount})`, "__saved__"),
    ];

    const groupOrder = [...CATEGORY_GROUPS.map(g => ({ id: g.id, label: g.label })), { id: "other", label: "Other Tools" }];
    for (const grp of groupOrder) {
      const cats = allCategories.filter(c => c.group === grp.id && (catCounts.get(c.id) ?? 0) > 0);
      if (!cats.length) continue;
      const sec = el("div", { className: "nd-apps-cat-group" });
      sec.append(el("div", { className: "nd-apps-cat-group-label" }, grp.label));
      const og = el("optgroup");
      og.label = grp.label;
      for (const c of cats) {
        const cnt = catCounts.get(c.id) ?? 0;
        sec.append(makeCatBtn(c.id, c.label, categoryIcon(c.id), cnt));
        og.append(new Option(`${c.label} (${cnt})`, c.id));
      }
      groupNodes.push(sec);
      selectOpts.push(og);
    }
    catScrollEl.replaceChildren(...groupNodes);
    catSelect.replaceChildren(...selectOpts);
    catSelect.value = activeCategory;
  }

  // ---- Pane B: Applications List ----
  function renderList(apps: LinuxEmuApp[]) {
    ensureIconObserver();
    if (!catalog) {
      summaryEl.textContent = unavailableReason || "Loading applications…";
      if (unavailableReason) {
        listEl.replaceChildren(el("li", { className: "nd-apps-empty" }, el("p", {}, unavailableReason)));
      } else {
        const widths = [120, 150, 108, 138, 126];
        listEl.replaceChildren(...widths.map(w => {
          const li = el("li", { className: "nd-apps-skeleton" });
          const box = el("span", { className: "nd-apps-skeleton-box" });
          const line = el("span", { className: "nd-apps-skeleton-line" });
          line.style.width = `${w}px`;
          li.append(box, line);
          return li;
        }));
      }
      return;
    }

    const total = applications.length;
    const filtered = search.value.trim().length > 0 || activeCategory !== "__all__";
    summaryEl.textContent = filtered
      ? `${numberFmt.format(apps.length)} of ${numberFmt.format(total)} applications`
      : `${numberFmt.format(total)} applications`;

    if (!apps.length) {
      const wrap = el("li", { className: "nd-apps-empty" });
      if (activeCategory === "__saved__" && !search.value.trim()) {
        wrap.innerHTML = `${ICONS.download}<p>No applications saved locally</p>`;
        const btn = el("button", { type: "button", className: "nd-btn nd-btn--compact" }, "View all applications");
        btn.addEventListener("click", () => { activeCategory = "__all__"; renderAll(true); });
        wrap.append(btn);
      } else {
        wrap.innerHTML = `${ICONS.search}<p>No matching applications</p>`;
        const btn = el("button", { type: "button", className: "nd-btn nd-btn--compact" }, "Clear search");
        btn.addEventListener("click", () => {
          search.value = "";
          searchClear.hidden = true;
          activeCategory = "__all__";
          renderAll(true);
          if (!touchInput.matches) search.focus();
        });
        wrap.append(btn);
      }
      listEl.replaceChildren(wrap);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const app of apps) {
      const li = document.createElement("li");
      li.setAttribute("role", "presentation");
      const btn = el("button", { type: "button", className: "nd-apps-row" });
      btn.setAttribute("role", "option");
      btn.dataset.app = app.name;
      const isSel = app === selectedApp;
      btn.setAttribute("aria-selected", String(isSel));
      btn.tabIndex = isSel ? 0 : -1;

      const tile = el("span", { className: "nd-icon-tile nd-icon-tile--row" });
      applyIconTile(tile, app.iconPath, app.name);
      const nameSpan = el("span", { className: "nd-apps-row-name" }, app.displayName);
      const badges = el("span", { className: "nd-apps-row-badges" });
      if (isSavedApp(app)) {
        const sv = el("span", { className: "nd-apps-saved-ico", title: "Saved locally" });
        sv.setAttribute("aria-label", "Saved locally");
        sv.innerHTML = ICONS.savedCheck;
        badges.append(sv);
      }
      if (app.hasGui) {
        badges.append(el("span", { className: "nd-apps-gui-badge" }, "GUI"));
      }
      btn.append(tile, nameSpan, badges);

      btn.addEventListener("click", () => {
        const isMobile = window.innerWidth < 760;
        selectApp(app, { keepListFocus: !isMobile, openDetailMobile: isMobile });
      });
      btn.addEventListener("dblclick", () => {
        selectApp(app, { keepListFocus: false });
        void launchDefault();
      });
      li.append(btn);
      frag.append(li);
    }
    listEl.replaceChildren(frag);
  }

  // ---- Launch Action ----
  async function launchBuild(build: ApplicationBuild, launcher?: ApplicationLauncher) {
    if (!catalog || launching.has(build.id)) return;
    launching.add(build.id);
    renderDetail();
    closeMenu(false);
    document.querySelector<HTMLElement>("#screen")?.focus();
    const what = launcher ? `${launcher.label} (${formatAppDisplayName(build.name)} ${build.version})` : `${formatAppDisplayName(build.name)} ${build.version} shell`;
    const notice = showNotice("launch", build.id, { title: `Opening ${what}…`, busy: true });
    try {
      await catalog.launch(build.id, launcher?.id);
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
      if (dialog.open && currentBuild()?.id === build.id) renderDetail();
    }
  }

  async function launchDefault() {
    const b = currentBuild();
    if (!b) return;
    await launchBuild(b, b.launchers[0]);
  }

  // ---- Pane C: Selected Application Detail ----
  function selectApp(app: LinuxEmuApp | undefined, opts: { keepListFocus?: boolean; openDetailMobile?: boolean; buildId?: string } = {}) {
    const changed = selectedApp !== app;
    selectedApp = app;
    if (app) {
      if (opts.buildId && app.builds.some(b => b.id === opts.buildId)) {
        selectedBuildId = opts.buildId;
      } else if (changed || !app.builds.some(b => b.id === selectedBuildId)) {
        const savedPref = activeCategory === "__saved__" ? app.builds.find(b => downloads.status(b.id).saved) : undefined;
        selectedBuildId = (savedPref ?? app.builds[0]).id;
      }
    } else {
      selectedBuildId = "";
    }
    if (changed) {
      commandsExpanded = false;
      commandsFilterText = "";
      sourceMoreOpen = false;
      splitMenuOpen = false;
      descExpanded = false;
      currentCommands = [];
      commandsLoadedBuildId = "";
    }

    for (const row of listEl.querySelectorAll<HTMLButtonElement>(".nd-apps-row")) {
      const on = !!app && row.dataset.app === app.name;
      row.setAttribute("aria-selected", String(on));
      row.tabIndex = on ? 0 : -1;
    }

    if (opts.openDetailMobile && app) {
      savedListScroll = listEl.scrollTop;
      dialog.dataset.view = "detail";
    }
    renderDetail();
    if (app) scheduleCommandsLoad(selectedBuildId);
    if (opts.keepListFocus && app) {
      const btn = listEl.querySelector<HTMLButtonElement>(`.nd-apps-row[data-app="${CSS.escape(app.name)}"]`);
      btn?.scrollIntoView({ block: "nearest" });
    }
  }

  function scheduleCommandsLoad(buildId: string) {
    window.clearTimeout(cmdDebounce);
    cmdDebounce = window.setTimeout(() => void loadCommands(buildId), 55);
  }

  async function loadCommands(buildId: string) {
    if (!catalog || !buildId) return;
    const seq = ++cmdRequestSeq;
    let req = commandCache.get(buildId);
    if (!req) {
      req = catalog.commands(buildId);
      commandCache.set(buildId, req);
      req.catch(() => commandCache.delete(buildId));
    }
    const statusEl = detailEl.querySelector<HTMLElement>(".nd-cmds-status");
    const listNode = detailEl.querySelector<HTMLElement>(".nd-cmds-list");
    const headEl = detailEl.querySelector<HTMLElement>(".nd-cmds-head h4");
    if (statusEl) { statusEl.hidden = false; statusEl.textContent = "Loading commands…"; }
    if (listNode) listNode.replaceChildren();
    try {
      const rawNames = await req;
      if (seq !== cmdRequestSeq || currentBuild()?.id !== buildId) return;
      const cleanNames = rawNames.filter(n => !n.startsWith("."));
      const names = cleanNames.length ? cleanNames : rawNames;
      currentCommands = names;
      commandsLoadedBuildId = buildId;
      if (headEl) headEl.textContent = `Commands (${numberFmt.format(names.length)})`;
      renderCommandsChips();
    } catch (err) {
      if (seq !== cmdRequestSeq || currentBuild()?.id !== buildId) return;
      currentCommands = [];
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.textContent = `Commands unavailable: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  function renderCommandsChips() {
    const statusEl = detailEl.querySelector<HTMLElement>(".nd-cmds-status");
    const listNode = detailEl.querySelector<HTMLElement>(".nd-cmds-list");
    const moreBtn = detailEl.querySelector<HTMLButtonElement>(".nd-cmds-more");
    if (!listNode || !statusEl || !moreBtn) return;

    const q = commandsFilterText.trim().toLowerCase();
    const matched = q ? currentCommands.filter(c => c.toLowerCase().includes(q)) : currentCommands;
    if (!currentCommands.length) {
      statusEl.hidden = false;
      statusEl.textContent = "No exported shell commands listed for this build.";
      listNode.replaceChildren();
      moreBtn.hidden = true;
      return;
    }
    if (!matched.length) {
      statusEl.hidden = false;
      statusEl.textContent = "No commands match that filter.";
      listNode.replaceChildren();
      moreBtn.hidden = true;
      return;
    }
    statusEl.hidden = true;
    const capped = !q && !commandsExpanded && matched.length > INITIAL_CMD_CAP;
    const shown = capped ? matched.slice(0, INITIAL_CMD_CAP) : matched;
    listNode.replaceChildren(...shown.map(name => el("li", {}, name)));
    if (capped) {
      moreBtn.hidden = false;
      moreBtn.textContent = `Show all ${numberFmt.format(matched.length)} commands`;
    } else if (!q && commandsExpanded && matched.length > INITIAL_CMD_CAP) {
      moreBtn.hidden = false;
      moreBtn.textContent = "Show fewer commands";
    } else {
      moreBtn.hidden = true;
    }
  }

  function renderDetail() {
    const app = selectedApp;
    const build = currentBuild();
    if (!app || !build) {
      detailEl.innerHTML = `<div class="nd-apps-detail-empty"><p>${
        catalog ? "Select an application to view launchers, versions and commands." : (unavailableReason || "Loading Neurodesk catalog…")
      }</p></div>`;
      return;
    }

    const wrap = document.createDocumentFragment();

    // Mobile Back button
    const backBtn = el("button", { type: "button", className: "nd-apps-back" });
    backBtn.innerHTML = `${ICONS.back}<span>All applications</span>`;
    backBtn.addEventListener("click", () => {
      dialog.dataset.view = "list";
      listEl.scrollTop = savedListScroll;
      listEl.querySelector<HTMLButtonElement>('.nd-apps-row[aria-selected="true"]')?.focus();
    });
    wrap.append(backBtn);

    // Hero
    const hero = el("div", { className: "nd-apps-hero" });
    const heroTile = el("span", { className: "nd-icon-tile nd-icon-tile--hero" });
    applyIconTile(heroTile, app.iconPath, app.name, true);
    const heroMeta = el("div", { className: "nd-apps-hero-meta" });
    const h3 = el("h3", { className: "nd-apps-hero-name", tabIndex: -1 }, app.displayName);
    heroMeta.append(h3);
    if (app.categories.length) {
      const formatted = app.categories.map(formatCategoryName);
      const shown = formatted.slice(0, 2).join(" · ") + (formatted.length > 2 ? ` +${formatted.length - 2}` : "");
      heroMeta.append(el("p", { className: "nd-apps-hero-cats" }, shown));
    }
    hero.append(heroTile, heroMeta);
    wrap.append(hero);

    // Description (detect real CSS line-clamp overflow so Show more always matches rendered clamping)
    const descText = build.description || app.builds.find(b => b.description)?.description;
    if (descText) {
      const descWrap = el("div", { className: "nd-apps-desc-wrap" });
      const p = el("p", { className: `nd-apps-desc${descExpanded ? "" : " is-clamped"}` }, descText);
      const toggle = el("button", { type: "button", className: "nd-apps-text-btn nd-apps-desc-toggle", hidden: !descExpanded }, descExpanded ? "Show less" : "Show more");
      toggle.addEventListener("click", () => { descExpanded = !descExpanded; renderDetail(); });
      descWrap.append(p, toggle);
      wrap.append(descWrap);
    }

    // Launch Actions (Astra §2C)
    const actions = el("div", { className: "nd-apps-actions" });
    const busyLaunch = launching.has(build.id);
    if (build.launchers.length === 1) {
      const l0 = build.launchers[0];
      const launchBtn = el("button", { type: "button", className: "nd-btn nd-btn--primary", disabled: busyLaunch });
      launchBtn.dataset.primaryAction = "true";
      launchBtn.innerHTML = `${ICONS.play}<span></span>`;
      launchBtn.querySelector("span")!.textContent = `Launch ${l0.label}`;
      launchBtn.addEventListener("click", () => void launchBuild(build, l0));
      const shellBtn = el("button", { type: "button", className: "nd-btn", disabled: busyLaunch });
      shellBtn.innerHTML = `${ICONS.terminal}<span>Open shell</span>`;
      shellBtn.addEventListener("click", () => void launchBuild(build));
      actions.append(launchBtn, shellBtn);
    } else if (build.launchers.length > 1) {
      const l0 = build.launchers[0];
      const splitWrap = el("div", { className: "nd-split-wrap" });
      const mainBtn = el("button", { type: "button", className: "nd-btn nd-btn--primary nd-split-main", disabled: busyLaunch });
      mainBtn.dataset.primaryAction = "true";
      mainBtn.innerHTML = `${ICONS.play}<span></span>`;
      mainBtn.querySelector("span")!.textContent = `Launch ${l0.label}`;
      mainBtn.addEventListener("click", () => void launchBuild(build, l0));

      const chevBtn = el("button", { type: "button", className: "nd-btn nd-btn--primary nd-split-toggle", disabled: busyLaunch });
      chevBtn.setAttribute("aria-label", `More ${app.displayName} launchers`);
      chevBtn.setAttribute("aria-haspopup", "menu");
      chevBtn.setAttribute("aria-expanded", String(splitMenuOpen));
      chevBtn.innerHTML = ICONS.chevronDown;

      const menu = el("div", { className: "nd-split-menu", hidden: !splitMenuOpen });
      menu.setAttribute("role", "menu");
      for (const l of build.launchers) {
        const item = el("button", { type: "button", className: "nd-split-item" });
        item.setAttribute("role", "menuitem");
        const mTile = el("span", { className: "nd-icon-tile nd-icon-tile--menu" });
        applyIconTile(mTile, l.iconPath ?? app.iconPath, l.iconPath ? l.label : app.name, true);
        item.append(mTile, el("span", {}, l.label));
        item.addEventListener("click", () => {
          splitMenuOpen = false;
          void launchBuild(build, l);
        });
        menu.append(item);
      }

      chevBtn.addEventListener("click", ev => {
        ev.stopPropagation();
        splitMenuOpen = !splitMenuOpen;
        chevBtn.setAttribute("aria-expanded", String(splitMenuOpen));
        menu.hidden = !splitMenuOpen;
      });
      splitWrap.append(mainBtn, chevBtn, menu);

      const shellBtn = el("button", { type: "button", className: "nd-btn", disabled: busyLaunch });
      shellBtn.innerHTML = `${ICONS.terminal}<span>Open shell</span>`;
      shellBtn.addEventListener("click", () => void launchBuild(build));
      actions.append(splitWrap, shellBtn);
    } else {
      const shellBtn = el("button", { type: "button", className: "nd-btn nd-btn--primary", disabled: busyLaunch });
      shellBtn.dataset.primaryAction = "true";
      shellBtn.innerHTML = `${ICONS.terminal}<span>Open shell</span>`;
      shellBtn.addEventListener("click", () => void launchBuild(build));
      actions.append(shellBtn);
    }
    wrap.append(actions);

    // Build Selector
    const buildRow = el("div", { className: "nd-apps-build-row" });
    const buildLbl = el("label", { htmlFor: "nd-apps-build-select" }, "Build");
    const buildSel = el("select", { id: "nd-apps-build-select", className: "nd-apps-build-select" });
    buildSel.title = build.id;
    app.builds.forEach((b, idx) => {
      const savedTag = downloads.status(b.id).saved ? " · Saved" : "";
      const latestTag = idx === 0 ? " · Latest" : "";
      buildSel.add(new Option(`${b.version} · ${formatBuildDate(b.date)}${latestTag}${savedTag}`, b.id));
    });
    buildSel.value = build.id;
    buildSel.disabled = app.builds.length < 2;
    buildSel.addEventListener("change", () => {
      selectedBuildId = buildSel.value;
      splitMenuOpen = false;
      commandsExpanded = false;
      renderDetail();
      scheduleCommandsLoad(selectedBuildId);
    });
    buildRow.append(buildLbl, buildSel);
    wrap.append(buildRow);
    wrap.append(el("p", { className: "nd-apps-build-id" }, build.id));

    // Container Source Card
    const status = downloads.status(build.id);
    const busyDl = downloads.running(build.id);
    const indexed = hasIndexedArchive(build.id);
    const activeMirror: Mirror = (status.mode === "stream" && status.mirror) ? status.mirror : (indexed ? "Indexed" : "S3");
    let chosenMirror: Mirror = activeMirror;

    const card = el("div", { className: "nd-source-card" });
    card.dataset.download = status.state;
    card.dataset.source = status.mode;

    const cardHead = el("div", { className: "nd-source-head" });
    cardHead.append(el("h4", {}, "Container source"));
    const inlineCache = el("button", { type: "button", className: "nd-apps-text-btn nd-source-cache-inline" }, "Manage cache");
    inlineCache.addEventListener("click", () => { closeMenu(false); openCache(); });
    cardHead.append(inlineCache);
    card.append(cardHead);

    const statusRow = el("div", { className: "nd-source-status-row" });
    statusRow.append(
      el("span", { className: "nd-source-dot" }),
      el("span", { className: "nd-source-status-text" }, describeSource(status)),
    );
    if (status.total) {
      statusRow.append(el("span", { className: "nd-source-size" }, `${formatBytes(status.total)} compressed`));
    }
    card.append(statusRow);

    if (status.state === "downloading" || status.state === "planning") {
      const pWrap = el("div", { className: "nd-source-progress-wrap" });
      const bar = el("progress", { className: "nd-source-progress" });
      bar.setAttribute("aria-label", `Downloading ${build.id}`);
      if (status.total && status.state === "downloading") {
        bar.max = status.total;
        bar.value = status.done;
      }
      const meta = el("div", { className: "nd-source-progress-meta" });
      const pct = status.total && status.state === "downloading" ? `${Math.round((status.done / status.total) * 100)}%` : "Working…";
      meta.append(
        el("span", {}, status.total ? `${formatBytes(status.done)} / ${formatBytes(status.total)}` : "Connecting…"),
        el("span", {}, pct),
      );
      pWrap.append(bar, meta);
      card.append(pWrap);
    }

    const srcActions = el("div", { className: "nd-source-actions" });
    if (busyDl) {
      const cancelBtn = el("button", { type: "button", className: "nd-btn nd-btn--compact" }, "Cancel");
      cancelBtn.addEventListener("click", () => downloads.cancel(build.id));
      srcActions.append(cancelBtn);
    } else {
      if (status.mode !== "local") {
        const saveBtn = el("button", { type: "button", className: "nd-btn nd-btn--compact" }, status.saved ? "Use saved archive" : "Save full archive");
        saveBtn.addEventListener("click", () => void downloads.start(build.id, "save", chosenMirror));
        srcActions.append(saveBtn);
      }
      const moreVisible = sourceMoreOpen || status.state === "error";
      const moreToggle = el("button", { type: "button", className: "nd-btn nd-btn--compact nd-more-toggle" });
      moreToggle.innerHTML = `<span>${moreVisible ? "Less" : "More"}</span>${ICONS.chevronDown}`;
      moreToggle.setAttribute("aria-expanded", String(moreVisible));
      moreToggle.addEventListener("click", () => {
        sourceMoreOpen = !moreVisible;
        renderDetail();
      });
      srcActions.append(moreToggle);
    }
    card.append(srcActions);

    const moreVisible = sourceMoreOpen || status.state === "error";
    const moreBody = el("div", { className: "nd-source-more", hidden: !moreVisible });
    const moreBtns = el("div", { className: "nd-source-more-btns" });
    if (status.mode !== "stream" && status.mode !== "local" && !status.saved) {
      const streamBtn = el("button", { type: "button", className: "nd-btn nd-btn--compact", disabled: busyDl }, "Stream archive");
      streamBtn.addEventListener("click", () => void downloads.start(build.id, "stream", chosenMirror));
      moreBtns.append(streamBtn);
    }
    if (status.mode !== "CVMFS") {
      const cvmfsBtn = el("button", { type: "button", className: "nd-btn nd-btn--compact", disabled: busyDl }, "Use CVMFS");
      cvmfsBtn.addEventListener("click", () => void downloads.start(build.id, "cvmfs", chosenMirror));
      moreBtns.append(cvmfsBtn);
    }
    if (moreBtns.childElementCount > 0) moreBody.append(moreBtns);

    if (indexed) {
      const mRow = el("div", { className: "nd-source-mirror-row" });
      mRow.append(el("label", { htmlFor: "nd-source-mirror" }, "Archive mirror"));
      const mSel = el("select", { id: "nd-source-mirror", disabled: busyDl || status.mode === "local" || status.mode === "stream" });
      mSel.add(new Option("Static archive mirror", "Indexed"));
      mSel.add(new Option("S3", "S3"));
      mSel.value = chosenMirror;
      mSel.addEventListener("change", () => {
        chosenMirror = mSel.value as Mirror;
        downloads.prefer(build.id, chosenMirror);
      });
      mRow.append(mSel);
      moreBody.append(mRow);
    }

    if (status.mode !== "local" && status.mode !== "stream" && !status.saved) {
      const imp = el("div", { className: "nd-source-import" });
      const picker = el("input", { type: "file", accept: ".simg", className: "visually-hidden", disabled: busyDl });
      picker.setAttribute("aria-label", "Select a local .simg archive");
      picker.addEventListener("change", () => {
        const file = picker.files?.[0];
        picker.value = "";
        if (file) void downloads.start(build.id, "save", chosenMirror, file);
      });
      const pickBtn = el("button", { type: "button", className: "nd-btn nd-btn--compact", disabled: busyDl }, "Import local .simg…");
      pickBtn.addEventListener("click", () => picker.click());
      const link = el("a", {
        className: "nd-source-s3-link",
        href: archiveHost + encodeURIComponent(build.id) + ".simg",
        target: "_blank",
        rel: "noopener noreferrer",
      }, "Download from S3");
      imp.append(picker, pickBtn, link);
      moreBody.append(imp);
    }
    if (moreBody.childElementCount > 0) card.append(moreBody);
    wrap.append(card);

    // Commands Section
    const cmdSec = el("div", { className: "nd-cmds-section" });
    const cmdHead = el("div", { className: "nd-cmds-head" });
    cmdHead.append(el("h4", {}, currentCommands.length ? `Commands (${numberFmt.format(currentCommands.length)})` : "Commands"));
    const cmdFilter = el("input", {
      type: "search",
      className: "nd-cmds-filter",
      placeholder: "Filter…",
      value: commandsFilterText,
      autocomplete: "off",
      spellcheck: false,
    });
    cmdFilter.setAttribute("aria-label", "Filter commands");
    cmdFilter.addEventListener("input", () => {
      commandsFilterText = cmdFilter.value;
      renderCommandsChips();
    });
    cmdHead.append(cmdFilter);
    cmdSec.append(cmdHead);
    cmdSec.append(el("p", { className: "nd-cmds-status" }, "Loading commands…"));
    cmdSec.append(el("ul", { className: "nd-cmds-list" }));
    const moreCmdBtn = el("button", { type: "button", className: "nd-apps-text-btn nd-cmds-more", hidden: true });
    moreCmdBtn.addEventListener("click", () => {
      commandsExpanded = !commandsExpanded;
      renderCommandsChips();
    });
    cmdSec.append(moreCmdBtn);
    wrap.append(cmdSec);

    // Citation Disclosure
    const citationText = build.citation || app.builds.find(b => b.citation)?.citation;
    if (citationText) {
      const cit = el("details", { className: "nd-citation" });
      cit.append(el("summary", {}, "Citation"), el("p", {}, citationText));
      wrap.append(cit);
    }

    detailEl.replaceChildren(wrap);
    if (commandsLoadedBuildId === build.id) renderCommandsChips();
    requestAnimationFrame(syncDescriptionOverflow);
  }

  function renderAll(autoSelectFirst = false) {
    const base = searchMatches();
    renderCategories(base);
    const apps = visibleApps(base);

    // Preserve selection if still in visible list, otherwise pick first on desktop
    if (!apps.length) {
      selectedApp = undefined;
      selectedBuildId = "";
    } else if (autoSelectFirst || !selectedApp || !apps.includes(selectedApp)) {
      selectedApp = apps[0];
      const savedPref = activeCategory === "__saved__" ? selectedApp.builds.find(b => downloads.status(b.id).saved) : undefined;
      selectedBuildId = (savedPref ?? selectedApp.builds[0]).id;
      commandsExpanded = false;
      commandsFilterText = "";
      sourceMoreOpen = false;
      splitMenuOpen = false;
      descExpanded = false;
      currentCommands = [];
      commandsLoadedBuildId = "";
    }

    renderList(apps);
    renderDetail();
    if (selectedApp) scheduleCommandsLoad(selectedBuildId);
  }

  // ---- Open / Close & Keyboard Ergonomics (Astra §5) ----
  function openMenu(trigger: HTMLElement | null) {
    invokerEl = trigger;
    dialog.dataset.view = "list";
    positionDialog();
    renderAll(false);
    if (!dialog.open) dialog.showModal();
    opener.dataset.open = "true";
    if (!touchInput.matches && !search.disabled) {
      search.focus();
      search.select();
    }
  }

  function closeMenu(restoreFocus = true) {
    splitMenuOpen = false;
    opener.dataset.open = "false";
    if (dialog.open) dialog.close();
    if (restoreFocus && invokerEl?.isConnected) invokerEl.focus();
  }

  opener.addEventListener("click", () => {
    if (dialog.open) closeMenu(true);
    else openMenu(opener);
  });

  closeBtn.addEventListener("click", () => closeMenu(true));
  cacheBtn.addEventListener("click", () => { closeMenu(false); openCache(); });
  dialog.addEventListener("close", () => {
    opener.dataset.open = "false";
    splitMenuOpen = false;
  });
  dialog.addEventListener("click", ev => {
    if (ev.target === dialog) { closeMenu(true); return; }
    if (splitMenuOpen && !(ev.target as HTMLElement)?.closest(".nd-split-wrap")) {
      splitMenuOpen = false;
      const m = detailEl.querySelector<HTMLElement>(".nd-split-menu");
      const t = detailEl.querySelector<HTMLElement>(".nd-split-toggle");
      if (m) m.hidden = true;
      if (t) t.setAttribute("aria-expanded", "false");
    }
  });
  function closeSplitMenu(focusToggle = false) {
    splitMenuOpen = false;
    const m = detailEl.querySelector<HTMLElement>(".nd-split-menu");
    const t = detailEl.querySelector<HTMLElement>(".nd-split-toggle");
    if (m) m.hidden = true;
    if (t) {
      t.setAttribute("aria-expanded", "false");
      if (focusToggle) t.focus();
    }
  }

  dialog.addEventListener("cancel", ev => {
    if (splitMenuOpen) {
      ev.preventDefault();
      closeSplitMenu(true);
      return;
    }
    opener.dataset.open = "false";
  });
  dialog.addEventListener("keydown", ev => {
    if (ev.key === "Escape" && splitMenuOpen) {
      ev.preventDefault();
      ev.stopPropagation();
      closeSplitMenu(true);
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "f") {
      ev.preventDefault();
      search.focus();
      search.select();
    }
  });

  search.addEventListener("input", () => {
    searchClear.hidden = search.value.length === 0;
    listEl.scrollTop = 0;
    renderAll(false);
  });
  searchClear.addEventListener("click", () => {
    search.value = "";
    searchClear.hidden = true;
    renderAll(false);
    search.focus();
  });
  search.addEventListener("keydown", ev => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const first = listEl.querySelector<HTMLButtonElement>(".nd-apps-row");
      if (first) {
        first.focus();
        const app = applications.find(a => a.name === first.dataset.app);
        if (app && app !== selectedApp) selectApp(app, { keepListFocus: true });
      }
    } else if (ev.key === "Enter") {
      const first = listEl.querySelector<HTMLButtonElement>(".nd-apps-row");
      if (first) {
        ev.preventDefault();
        const app = applications.find(a => a.name === first.dataset.app);
        if (app) {
          selectApp(app, { keepListFocus: false, openDetailMobile: window.innerWidth < 760 });
          detailEl.querySelector<HTMLButtonElement>('[data-primary-action="true"]')?.focus();
        }
      }
    }
  });

  listEl.addEventListener("keydown", ev => {
    const rows = Array.from(listEl.querySelectorAll<HTMLButtonElement>(".nd-apps-row"));
    const idx = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      if (ev.key === "ArrowUp" && idx === 0) {
        search.focus();
        return;
      }
      const next = rows[Math.max(0, Math.min(rows.length - 1, idx + (ev.key === "ArrowDown" ? 1 : -1)))];
      const app = applications.find(a => a.name === next.dataset.app);
      if (app) {
        selectApp(app, { keepListFocus: true });
        next.focus();
      }
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      void launchDefault();
    }
  });

  catSelect.addEventListener("change", () => {
    activeCategory = catSelect.value;
    listEl.scrollTop = 0;
    renderAll(true);
  });

  // ---- Downloads subscription ----
  downloads.subscribe(status => {
    if (status.mode === "stream" && status.state === "complete" && !offered.has(status.build) && !dismissed.has(status.build)) {
      offered.add(status.build);
      showNotice("download", status.build, {
        title: `Streaming ${displayBuild(status.build)}`,
        body: "Only the needed archive ranges are fetched.",
        actions: [
          { label: "Save full archive", action: "download", primary: true, run: () => void downloads.start(status.build, "save", "S3") },
          { label: "Not now", action: "dismiss", run: () => dismissOffer(status.build, true) },
        ],
      });
    } else {
      renderDownloadNotice(status, status.state === "planning");
    }
    if (dialog.open) {
      if (status.state === "complete") renderAll(false);
      else if (currentBuild()?.id === status.build) renderDetail();
    }
    updateOpenerState();
  });

  // ---- Public API matching setupApplicationLibrary ----
  return {
    ready(next: ApplicationCatalog) {
      catalog = next;
      unavailableReason = "";
      // Strictly filter to x86_64 builds BEFORE lookup maps, grouping, search indexing or categories
      const x86Builds = next.builds.filter(b => architectureOf(b) === "x86_64");
      buildsById = new Map(x86Builds.map(b => [b.id, b]));

      const grouped = new Map<string, ApplicationBuild[]>();
      for (const b of x86Builds) {
        const list = grouped.get(b.name);
        if (list) list.push(b);
        else grouped.set(b.name, [b]);
      }

      const catSet = new Set<string>();
      applications = Array.from(grouped, ([name, group]) => {
        group.sort((a, b) => b.date.localeCompare(a.date) || b.version.localeCompare(a.version, undefined, { numeric: true }));
        const cats = Array.from(new Set(group.flatMap(b => (b.categories ?? []).map(c => c.toLowerCase().trim())).filter(Boolean)));
        for (const c of cats) catSet.add(c);
        const displayName = formatAppDisplayName(name);
        const iconPath = group.find(b => b.iconPath)?.iconPath;
        const hasGui = group.some(b => b.launchers.length > 0);
        const searchIndex = [
          name,
          displayName,
          ...cats,
          ...group.flatMap(b => [b.version, b.id, b.description ?? "", ...b.launchers.map(l => l.label)]),
        ].join(" ").toLowerCase();
        return { name, displayName, builds: group, categories: cats, hasGui, iconPath, search: searchIndex };
      }).sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base", numeric: true }));

      // Organize categories into Astra's 5 groups
      const assigned = new Set<string>();
      const catList: { id: string; label: string; group: string }[] = [];
      for (const grp of CATEGORY_GROUPS) {
        for (const lead of grp.lead) {
          if (catSet.has(lead) && !assigned.has(lead)) {
            assigned.add(lead);
            catList.push({ id: lead, label: formatCategoryName(lead), group: grp.id });
          }
        }
      }
      const remaining = Array.from(catSet).filter(c => !assigned.has(c)).sort((a, b) => a.localeCompare(b));
      for (const c of remaining) {
        catList.push({ id: c, label: formatCategoryName(c), group: "other" });
      }
      allCategories = catList;

      search.disabled = false;
      opener.dataset.ready = "true";
      const prevName = selectedApp?.name;
      selectedApp = applications.find(a => a.name === prevName) ?? applications[0];
      if (selectedApp && !selectedApp.builds.some(b => b.id === selectedBuildId)) {
        selectedBuildId = selectedApp.builds[0].id;
      }
      if (dialog.open) {
        renderAll(false);
        if (!touchInput.matches && dialog.dataset.view !== "detail") search.focus();
      }
    },
    preview(_nextBuilds: ApplicationBuild[]) {},
    setStatus(_text: string) {},
    unavailable(reason: string) {
      unavailableReason = reason;
      if (dialog.open) renderAll(false);
    },
    containerLoading(build: string) {
      void downloads.blocked().then(reason => {
        if (reason || offered.has(build) || dismissed.has(build)) return;
        const st = downloads.status(build);
        if (downloads.running(build) || st.state === "complete") return;
        offered.add(build);
        showNotice("download", build, {
          title: `${displayBuild(build)} is loading on demand`,
          body: "Use a compressed .simg archive to reduce individual file requests.",
          actions: [
            { label: "Switch source…", action: "source", primary: true, run: n => { n.remove(); openSourceForBuild(build); } },
            { label: "Not now", action: "dismiss", run: () => dismissOffer(build, true) },
          ],
        });
      });
    },
    refreshDownloads() {
      if (dialog.open && selectedApp) renderDetail();
    },
  };
}
