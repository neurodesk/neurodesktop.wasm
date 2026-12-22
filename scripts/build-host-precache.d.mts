export interface BuiltHostPrecacheManifest {
  schemaVersion: 1;
  version: string;
  totalBytes: number;
  files: Array<{ path: string; bytes: number; sha256: string }>;
}

export function buildHostPrecacheManifest(distDir: string): BuiltHostPrecacheManifest;
