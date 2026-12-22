/**
 * Shared leaf regex and validator for Neurodesk's dated arm64 container builds.
 * Kept dependency-free so lightweight UI panels can validate build IDs without
 * pulling CVMFS or archive storage implementations into initial entry chunks.
 */
export const arm64Build =
  /^[a-z0-9][a-z0-9_.+-]*_(?:arm64_[a-z0-9][a-z0-9.+-]*|[a-z0-9][a-z0-9.+-]*_arm64)_\d{8}$/i;

/** Validates that a build ID matches Neurodesk's dated arm64 container build convention. */
export function isValidArchiveBuildId(build: string): boolean {
  return arm64Build.test(build);
}
