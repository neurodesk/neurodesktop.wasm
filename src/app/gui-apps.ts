import { parseArgv } from "../container/x-env.ts";

export { parseArgv };

export interface AppMenuEntry {
  exec?: string;
  version?: string;
}

export interface AppInfo {
  description?: string;
  categories?: string[];
  citation?: string;
  apps?: Record<string, AppMenuEntry>;
}

export interface GuiAppEntry {
  label: string;
  exec: string;
}

export interface DiscoveredGuiApp extends GuiAppEntry {
  build: string;
  tool: string;
}

export interface GuiBuildLike {
  id: string;
  tool: string;
}

/**
 * Extracts the graphical apps listed in Neurocommand's `apps.json` for a
 * specific `tool` and `build` (e.g. `fsl_arm64_6.0.7.24_20250101`).
 */
export function guiApps(
  apps: Record<string, AppInfo>,
  tool: string,
  build: string,
): GuiAppEntry[] {
  const found: GuiAppEntry[] = [];
  for (const [name, entry] of Object.entries(apps[`${tool}_arm64`]?.apps ?? {})) {
    if (!entry.exec) continue;
    // Example key: "fsleyesGUI-fsl_arm64 6.0.7.24" with the build date in `entry.version`.
    const match = /^(.*)-[^ ]*_arm64 (\S+)$/.exec(name);
    if (!match) continue;
    const [, rawLabel, version] = match;
    if (
      build !== `${tool}_arm64_${version}_${entry.version}` &&
      build !== `${tool}_${version}_arm64_${entry.version}`
    ) {
      continue;
    }
    const label = rawLabel.replace(/\s*GUI$/, "").trim() || entry.exec;
    found.push({ label, exec: entry.exec });
  }
  return found;
}

/**
 * Joins Neurocommand `apps.json` metadata against available arm64 builds from CVMFS.
 * Retains distinct builds even when labels match, and distinguishes a specific build
 * or tool query from a full-catalog query (newest build per tool).
 */
export function discoverGuiApps(
  apps: Record<string, AppInfo>,
  tools: Map<string, readonly GuiBuildLike[]>,
  requestedBuild?: string,
): DiscoveredGuiApp[] {
  const found: DiscoveredGuiApp[] = [];
  const target = requestedBuild?.trim();
  if (target) {
    let matchedBuild: GuiBuildLike | undefined;
    const byTool = tools.get(target);
    if (byTool && byTool.length > 0) {
      matchedBuild = byTool[0];
    } else {
      for (const builds of tools.values()) {
        const exact = builds.find((b) => b.id === target);
        if (exact) {
          matchedBuild = exact;
          break;
        }
      }
    }
    if (!matchedBuild) return [];
    for (const entry of guiApps(apps, matchedBuild.tool, matchedBuild.id)) {
      found.push({ build: matchedBuild.id, tool: matchedBuild.tool, label: entry.label, exec: entry.exec });
    }
    return found;
  }

  for (const [tool, builds] of tools) {
    const newest = builds[0];
    if (!newest) continue;
    for (const entry of guiApps(apps, tool, newest.id)) {
      found.push({ build: newest.id, tool, label: entry.label, exec: entry.exec });
    }
  }
  found.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) || a.build.localeCompare(b.build));
  return found;
}

/**
 * Converts a workspace-relative path (e.g. `sub-01/T1w.nii.gz`) into an absolute
 * guest `/data/...` path, rejecting traversal or NUL bytes.
 * Intended to be passed as a single argv element to `runtime.launch()` (no shell interpolation).
 */
export function guestPathFor(relPath: string): string {
  const clean = relPath.replace(/^\/+|\/+$/g, "");
  if (!clean) return "/data";
  const segs = clean.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || s.includes("\0"))) {
    throw new Error(`Invalid workspace path "${relPath}".`);
  }
  return `/data/${segs.join("/")}`;
}

const IMAGE_GUI_PREFERENCE = [/fsleyes/i, /itk-?snap/i, /mrview/i, /freeview/i, /mricrogl/i, /slicer/i];

/** Picks the best matching GUI app for a file path from the available GUI apps list. */
export function defaultGuiAppForFile<T extends GuiAppEntry>(apps: readonly T[], filePath: string): T | undefined {
  if (!apps.length) return undefined;
  const lower = filePath.toLowerCase();
  if (/\.(nii(\.gz)?|mgz|mgh|nrrd|mha|mhd|mif(\.gz)?|gii|trk|tck|vtk)$/.test(lower)) {
    for (const pattern of IMAGE_GUI_PREFERENCE) {
      const hit = apps.find((a) => pattern.test(a.label) || pattern.test(a.exec));
      if (hit) return hit;
    }
  }
  return apps[0];
}

/**
 * Orders GUI app candidates for a file: preferred app (from `defaultGuiAppForFile`) first,
 * followed by apps belonging to `preferredBuild` (if any), then alphabetical by label & build.
 * Distinct candidates with matching labels across different builds are all preserved.
 */
export function orderGuiAppCandidates<T extends GuiAppEntry & { build?: string }>(
  candidates: readonly T[],
  filePath: string,
  preferredBuild?: string,
): T[] {
  if (candidates.length <= 1) return [...candidates];
  const sorted = [...candidates].sort((a, b) => {
    const aSel = preferredBuild && a.build === preferredBuild ? 0 : 1;
    const bSel = preferredBuild && b.build === preferredBuild ? 0 : 1;
    if (aSel !== bSel) return aSel - bSel;
    return (
      a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) ||
      (a.build ?? "").localeCompare(b.build ?? "") ||
      a.exec.localeCompare(b.exec)
    );
  });
  const preferred = defaultGuiAppForFile(sorted, filePath);
  if (!preferred) return sorted;
  return [preferred, ...sorted.filter((c) => c !== preferred)];
}
