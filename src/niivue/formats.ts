/**
 * Neuroimaging volume and mesh formats supported by NiiVue.
 * Kept dependency-free so callers can test file names without pulling in @niivue/niivue.
 */

export const VOLUME_EXTENSIONS = [
  "nii", "nii.gz", "mgz", "mgh", "nrrd", "mha", "mif", "mif.gz",
] as const;

export const MESH_EXTENSIONS = [
  "gii", "obj", "stl", "vtk", "mz3", "ply",
  "pial", "white", "inflated", "sphere", "smoothwm",
  "trk", "tck", "trx",
] as const;

export const SURFACE_OVERLAY_EXTENSIONS = [
  "curv", "sulc", "thickness", "annot", "func.gii", "shape.gii", "label.gii", "mz3", "dscalar.nii",
] as const;

export const NIIVUE_VOLUME_RE = /\.(nii(\.gz)?|mgz|mgh|nrrd|nhdr|mha|mhd|head|mif(\.gz)?)$/i;
export const NIIVUE_MESH_RE = /\.(gii|obj|stl|vtk|mz3|ply|pial|white|inflated|sphere|smoothwm|trk|tck|trx)$/i;
export const NIIVUE_TRACT_RE = /\.(trk|tck|trx)$/i;
export const NIIVUE_SURFACE_OVERLAY_RE = /\.(curv|sulc|thickness|annot|func\.gii|shape\.gii|label\.gii|mz3|dscalar\.nii)$/i;
export const NIIVUE_RE = new RegExp(`${NIIVUE_VOLUME_RE.source}|${NIIVUE_MESH_RE.source}`, "i");

export function isSurfaceOverlayFile(name: string): boolean {
  return NIIVUE_SURFACE_OVERLAY_RE.test(name);
}

export function isMeshFile(name: string): boolean {
  return NIIVUE_MESH_RE.test(name);
}

export function isTractFile(name: string): boolean {
  return NIIVUE_TRACT_RE.test(name);
}

export function isVolumeFile(name: string): boolean {
  return NIIVUE_VOLUME_RE.test(name);
}

export function isNiivueFile(name: string): boolean {
  return NIIVUE_RE.test(name);
}
