import type { KernelHandle } from "unkernel/web";
import { arm64Build, type Cvmfs } from "./cvmfs/filesystem.ts";
import { launchDesktopEntry } from "./desktop-session.ts";

export interface ApplicationLauncher {
  label: string;
  id: string;
  exec?: string;
  iconPath?: string;
}

export interface ApplicationBuild {
  id: string;
  name: string;
  version: string;
  date: string;
  architecture: "arm64" | "x86_64";
  categories?: string[];
  description?: string;
  citation?: string;
  iconPath?: string;
  launchers: ApplicationLauncher[];
}

export interface ApplicationCatalog {
  builds: ApplicationBuild[];
  commands(build: string): Promise<string[]>;
  launch(build: string, launcherId?: string): Promise<void>;
  iconUrl?(path: string): Promise<string | null>;
}

const installed = "/home/user/.local/share/neurodesk-arm64";

async function publishedCommands(fs: Cvmfs, build: string) {
  // commands.txt is Neurocommand's public list of transparent wrappers.
  // Older builds may only publish the raw inventory.
  for (const name of ["commands.txt", "commands_raw.txt"]) {
    const path = `/containers/${build}/${name}`;
    try {
      const attr = await fs.getattr(path);
      const file = await fs.open(path, { read: true, write: false, append: false, truncate: false });
      const text = new TextDecoder().decode(await file.read(0, attr.size ?? 0));
      return Array.from(new Set(text.split(/\r?\n/).map(line => line.trim()).filter(Boolean))).sort();
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  }
  return [];
}

export async function createApplicationCatalog(vm: KernelHandle, fs: Cvmfs): Promise<ApplicationCatalog> {
  const manifest = await vm.exec("/bin/cat", [installed + "/applications.json"], { user: "user" });
  if (manifest.exitCode !== 0) throw new Error(manifest.stderr || "The guest application list is unavailable.");
  const builds: ApplicationBuild[] = JSON.parse(manifest.stdout);
  // Older guest images published only native builds and omitted architecture.
  for (const build of builds) build.architecture ??= arm64Build.test(build.id) ? "arm64" : "x86_64";
  const byId = new Map(builds.map(build => [build.id, build]));
  function resolve(id: string) {
    const build = byId.get(id);
    if (!build || build.architecture !== "arm64" || !arm64Build.test(id)) throw new Error("Unknown arm64 build.");
    return build;
  }
  return {
    builds,
    commands(id) { return publishedCommands(fs, resolve(id).id); },
    async launch(id, launcherId) {
      const build = resolve(id);
      let entry = `${installed}/shells/${id}.desktop`;
      if (launcherId !== undefined) {
        if (launcherId.includes("/") || !build.launchers.some(row => row.id === launcherId)) {
          throw new Error("Unknown application launcher for this build.");
        }
        entry = `${installed}/applications/${launcherId}`;
      }
      await launchDesktopEntry(vm, entry);
    },
  };
}

const X86_BUILD_RE = /^([A-Za-z0-9][A-Za-z0-9_.+-]*)_([A-Za-z0-9.+-]+)_(\d{8})$/;

interface NeurodeskAppMeta {
  apps?: Record<string, { version?: string; exec?: string }>;
  categories?: string[];
  description?: string;
  citation?: string;
}

const LAUNCHER_LABELS: Record<string, string> = {
  fsleyes: "FSLeyes",
  freeview: "Freeview",
  suma: "SUMA",
  spm12: "SPM12",
  spm25: "SPM25",
  itksnap: "ITK-SNAP",
  "3dslicer": "3D Slicer",
  vscode: "VS Code",
  repl: "REPL",
  eeglab: "EEGLAB",
  conn: "CONN",
  cat12: "CAT12",
  gimp: "GIMP",
  dsistudio: "DSI Studio",
  brainstorm: "Brainstorm",
  brainvisa: "BrainVISA",
  anatomist: "Anatomist",
  blender: "Blender",
  brkraw: "BrkRaw",
  brainnetviewer: "BrainNet Viewer",
  libreoffice: "LibreOffice",
  libreofficewriter: "LibreOffice Writer",
  libreofficecalc: "LibreOffice Calc",
  libreofficeimpress: "LibreOffice Impress",
  libreofficedraw: "LibreOffice Draw",
  libreofficebase: "LibreOffice Base",
  libreofficemath: "LibreOffice Math",
  pmv: "PMV",
  vision: "Vision",
  adt: "ADT",
  mrview: "MRView",
  fsl: "FSL",
  afni: "AFNI",
  amide: "AMIDE",
  colmap: "COLMAP",
  fiji: "Fiji",
  napari: "Napari",
  qgis: "QGIS",
  rstudio: "RStudio",
  pymol: "PyMOL",
  meshlab: "MeshLab",
  paraview: "ParaView",
  darktable: "Darktable",
  inkscape: "Inkscape",
  octave: "Octave",
  jupyter: "Jupyter",
  xnat: "XNAT",
  mricrogl: "MRIcroGL",
  mricron: "MRIcron",
  surfice: "Surf Ice",
  mango: "Mango",
};

function formatLauncherLabel(prefix: string, appName: string): string {
  let raw = prefix.trim();
  const suffix = `-${appName}`;
  if (raw.toLowerCase().endsWith(suffix.toLowerCase())) {
    raw = raw.slice(0, -suffix.length);
  }
  raw = raw.replace(/\s*GUI$/i, "").trim();
  if (!raw) raw = appName;
  const known = LAUNCHER_LABELS[raw.toLowerCase()];
  if (known) return known;
  // Preserve mixed-case names like Cellpose, BIDSvue, WhiteRabbit, VoxTell, nnInteractive
  if (/[A-Z]/.test(raw) && /[a-z]/.test(raw)) return raw;
  return raw.replace(/(^|[\s_-]+)([a-z])/g, (_, sep: string, ch: string) => `${sep ? " " : ""}${ch.toUpperCase()}`);
}

/** Builds an x86_64-only application catalog enriched with live CVMFS Neurocommand metadata & icons for linuxemu. */
export async function createLinuxEmuApplicationCatalog(
  fs: Cvmfs,
  mountPath: string,
  launchContainer: (buildId: string, containerRoot: string, launcher?: ApplicationLauncher) => Promise<void>,
): Promise<ApplicationCatalog> {
  const [entries, appsMeta, iconFiles] = await Promise.all([
    fs.readdir("/containers"),
    (async (): Promise<Record<string, NeurodeskAppMeta>> => {
      try {
        const attr = await fs.getattr("/neurocommand/neurodesk/apps.json");
        const file = await fs.open("/neurocommand/neurodesk/apps.json", { read: true, write: false, append: false, truncate: false });
        const text = new TextDecoder().decode(await file.read(0, attr.size ?? 0));
        return JSON.parse(text) as Record<string, NeurodeskAppMeta>;
      } catch {
        return {};
      }
    })(),
    (async (): Promise<Map<string, string>> => {
      try {
        const list = await fs.readdir("/neurocommand/neurodesk/icons");
        return new Map(list.filter(e => e.type === "file").map(e => [e.name.toLowerCase(), `/neurocommand/neurodesk/icons/${e.name}`]));
      } catch {
        return new Map();
      }
    })(),
  ]);

  const metaByLower = new Map<string, NeurodeskAppMeta>();
  for (const [k, v] of Object.entries(appsMeta)) {
    if (!k.endsWith("_arm64")) metaByLower.set(k.toLowerCase(), v);
  }

  // Index GUI launchers from apps.json keyed by lowercase `${appName}_${version}_${date}`
  const launchersByBuild = new Map<string, ApplicationLauncher[]>();
  for (const [appKey, meta] of metaByLower) {
    if (!meta.apps) continue;
    for (const [entryName, entry] of Object.entries(meta.apps)) {
      const exec = entry.exec?.trim();
      if (!exec || !entry.version) continue;
      const spaceIdx = entryName.lastIndexOf(" ");
      if (spaceIdx <= 0) continue;
      const prefix = entryName.slice(0, spaceIdx).trim();
      const ver = entryName.slice(spaceIdx + 1).trim();
      const bkey = `${appKey}_${ver}_${entry.version}`.toLowerCase();
      const iconPath = iconFiles.get(`${prefix.toLowerCase()}.png`) ?? iconFiles.get(`${appKey}.png`);
      const list = launchersByBuild.get(bkey) ?? [];
      if (!list.some(l => l.exec === exec && l.id === prefix)) {
        list.push({
          id: prefix,
          label: formatLauncherLabel(prefix, appKey),
          exec,
          iconPath,
        });
        launchersByBuild.set(bkey, list);
      }
    }
  }

  const builds: ApplicationBuild[] = [];
  for (const e of entries) {
    if (e.type !== "dir") continue;
    // Strictly hide all arm64 containers in linuxemu (x86_64 only)
    if (arm64Build.test(e.name)) continue;
    const m = X86_BUILD_RE.exec(e.name);
    if (!m) continue;
    const name = m[1];
    const version = m[2];
    const date = m[3];
    const lower = name.toLowerCase();
    const meta = metaByLower.get(lower);
    const iconPath = iconFiles.get(`${lower}.png`);
    const buildLaunchers = launchersByBuild.get(e.name.toLowerCase()) ?? [];
    builds.push({
      id: e.name,
      name,
      version,
      date,
      architecture: "x86_64",
      categories: meta?.categories?.filter(Boolean) ?? [],
      description: meta?.description?.trim() || undefined,
      citation: meta?.citation?.trim() || undefined,
      iconPath,
      launchers: buildLaunchers,
    });
  }
  builds.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
  const byId = new Map(builds.map((b) => [b.id, b]));
  const iconCache = new Map<string, Promise<string | null>>();

  return {
    builds,
    commands(id) {
      const b = byId.get(id);
      if (!b) throw new Error("Unknown build.");
      return publishedCommands(fs, b.id);
    },
    iconUrl(path: string) {
      let pending = iconCache.get(path);
      if (!pending) {
        pending = (async () => {
          try {
            const attr = await fs.getattr(path);
            const size = attr.size ?? 0;
            if (size <= 0 || size > 2_000_000) return null;
            const file = await fs.open(path, { read: true, write: false, append: false, truncate: false });
            const raw = await file.read(0, size);
            const copy = new Uint8Array(raw.byteLength);
            copy.set(raw);
            return URL.createObjectURL(new Blob([copy], { type: "image/png" }));
          } catch {
            return null;
          }
        })();
        iconCache.set(path, pending);
      }
      return pending;
    },
    async launch(id, launcherId) {
      const b = byId.get(id);
      if (!b || b.architecture !== "x86_64") throw new Error("Unknown x86_64 build.");
      const launcher = launcherId ? b.launchers.find(l => l.id === launcherId) : undefined;
      if (launcherId && !launcher) throw new Error("Unknown application launcher for this build.");
      await launchContainer(b.id, `${mountPath}/containers/${b.id}/${b.id}.simg`, launcher);
    },
  };
}

// Native launchers open a build entry before Apptainer starts. Foreign menu
// entries open theirs to show the HTML dialog.
// Listing the menu or checking a file's attributes never opens a dialog.
export function availabilityFiles(builds: ApplicationBuild[], notify: (id: string) => void, prepareNative: (id: string) => Promise<string>): import("unkernel/web").Fs {
  const byId = new Map(builds.map(build => [build.id, build]));
  function resolve(path: string) {
    const id = path.slice(1);
    const build = byId.get(id);
    if (!build) throw Object.assign(new Error("Unknown build"), { code: "ENOENT" });
    return build;
  }
  return {
    getattr: async path => {
      if (path === "/") return { type: "dir", mode: 0o555 };
      resolve(path);
      return { type: "file", mode: 0o444, size: 1 };
    },
    readdir: async () => [...byId.keys()].map(name => ({ name, type: "file" })),
    open: async path => {
      const build = resolve(path);
      if (build.architecture === "arm64") await prepareNative(build.id);
      else notify(build.id);
      return { read: async (offset, length) => offset === 0 && length > 0 ? Uint8Array.of(10) : new Uint8Array() };
    },
  };
}
