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
