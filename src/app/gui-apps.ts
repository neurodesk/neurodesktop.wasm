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

/** Picks the best matching GUI app for a file path from the active build's GUI apps list. */
export function defaultGuiAppForFile(apps: readonly GuiAppEntry[], filePath: string): GuiAppEntry | undefined {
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
