/**
 * Hand-maintained mapping between real `webapps.neurodesk.org` catalog IDs and
 * local arm64 Boutiques tool descriptors in `src/tools/registry.ts`.
 * Kept separate from generated `webapps-data.ts`.
 */
export interface LocalToolPairing {
  descriptorId: string;
  label: string;
  /** True only when the descriptor has a single unambiguous primary file/folder input. */
  prefillInput: boolean;
}

export const WEBAPP_LOCAL_PAIRINGS: Readonly<Record<string, readonly LocalToolPairing[]>> = {
  niimath: [
    { descriptorId: "niimath", label: "Run niimath (WASM) locally…", prefillInput: true },
  ],
  dcm2niix: [
    { descriptorId: "dcm2niix", label: "Run dcm2niix (WASM) locally…", prefillInput: true },
  ],
  n4: [
    { descriptorId: "ants-n4", label: "Run ANTs N4 locally…", prefillInput: true },
  ],
  ants: [
    { descriptorId: "ants-syn", label: "Run ANTs SyN locally…", prefillInput: false },
    { descriptorId: "ants-apply-transforms", label: "Run antsApplyTransforms locally…", prefillInput: false },
  ],
  "brain-extraction": [
    { descriptorId: "fsl-bet", label: "Run FSL BET locally…", prefillInput: true },
  ],
  deface: [
    { descriptorId: "pydeface", label: "Run PyDeface locally…", prefillInput: true },
  ],
};

export function localPairingsForWebapp(appId: string): readonly LocalToolPairing[] {
  return Object.prototype.hasOwnProperty.call(WEBAPP_LOCAL_PAIRINGS, appId)
    ? WEBAPP_LOCAL_PAIRINGS[appId]
    : [];
}

/**
 * Returns local Neurodesk tool forms suitable for directly processing a workspace
 * file or directory without downloading it to a separate browser origin.
 */
export function localToolsForWorkspacePath(path: string, isDir: boolean): readonly LocalToolPairing[] {
  const lower = path.toLowerCase();
  if (isDir || lower.endsWith(".dcm") || lower.endsWith(".ima") || lower.endsWith(".dicom")) {
    return WEBAPP_LOCAL_PAIRINGS.dcm2niix;
  }
  if (lower.endsWith(".nii") || lower.endsWith(".nii.gz")) {
    return [
      ...WEBAPP_LOCAL_PAIRINGS.niimath,
      ...WEBAPP_LOCAL_PAIRINGS["brain-extraction"],
      ...WEBAPP_LOCAL_PAIRINGS.n4,
      ...WEBAPP_LOCAL_PAIRINGS.deface,
    ];
  }
  return [];
}
