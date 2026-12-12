import type { Workspace } from "../app/files.ts";

const DEFAULT_RESERVED_NAMES = new Set([".", "..", ".neurodesk-niivue", "derivatives", "imported"]);

export function isDefaultReservedMountName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    !name ||
    DEFAULT_RESERVED_NAMES.has(lower) ||
    lower.startsWith(".neurodesk-stage-") ||
    lower.startsWith(".neurodesk-")
  );
}

/**
 * Produces a safe, sanitized base name BEFORE collision suffixing.
 * Critically replaces reserved prefixes (such as `.neurodesk-stage-*`) with `"folder"`
 * so suffixing can never loop infinitely on a reserved prefix.
 */
export function sanitizeMountBaseName(
  rawName: string,
  isReserved?: (name: string) => boolean,
): string {
  const trimmed = (rawName || "").trim();
  let safe = trimmed.replace(/[^\w.+-]/g, "_").replace(/^\.+/, (dots) => (dots.length === trimmed.length ? "" : dots));
  if (!safe || safe === "." || safe === ".." || isDefaultReservedMountName(safe) || isReserved?.(safe)) {
    safe = "folder";
  }
  return safe;
}

/**
 * Resolves a non-mounted in-memory derivatives root folder (`derivatives`, falling back to
 * `neurodesk_derivatives`, `neurodesk_derivatives_1`, … if a mount was registered there).
 */
export function resolveMemoryDerivativesRoot(workspace: Pick<Workspace, "folders">): string {
  let prefix = "derivatives";
  if (workspace.folders.has(prefix)) {
    prefix = "neurodesk_derivatives";
    let suffix = 1;
    while (workspace.folders.has(prefix)) {
      prefix = `neurodesk_derivatives_${suffix++}`;
    }
  }
  return prefix;
}

/**
 * Computes a writable output path for save-beside-input operations (QC ratings,
 * EEG events/channels, NiiVue ROI/cluster/bookmarks). When `wantedPath` falls inside
 * a read-only mounted folder `<mount>/<rel>`, redirects to `derivatives/<mount>/<rel>`
 * inside `/data` (in-memory/OPFS workspace) so read-only host data is never mutated.
 */
export function outputPathFor(
  workspace: Workspace,
  wantedPath: string,
): { path: string; redirected: boolean; mountName?: string } {
  const clean = wantedPath.replace(/^\/+|\/+$/g, "");
  if (!clean) return { path: clean, redirected: false };
  const segs = clean.split("/");
  const top = segs[0];
  if (!workspace.folders.has(top) || !workspace.isReadOnly(clean)) {
    return { path: clean, redirected: false };
  }
  const rest = segs.slice(1).join("/");
  const prefix = resolveMemoryDerivativesRoot(workspace);
  const redirectedPath = rest ? `${prefix}/${top}/${rest}` : `${prefix}/${top}`;
  return { path: redirectedPath, redirected: true, mountName: top };
}
