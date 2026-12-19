/**
 * Pinned `@neurodesk/registration` ANTs WebAssembly assets from `neurodesk/webapps`.
 * Fetched lazily inside `ants.worker.ts`, verified by exact byte length and SHA-256
 * before execution, and cached in the browser Cache API.
 */
export interface PinnedWasmAsset {
  url: string;
  bytes: number;
  sha256: string;
}

export const ANTS_WASM_SOURCE_COMMIT = "adf3d2cba4e7ae673a196aa2f622f0be5905a21a";
export const ANTS_WASM_CACHE_NAME = "neurodesk-ants-wasm-v1";

export const ANTS_WASM_ASSETS: Readonly<{
  module: PinnedWasmAsset;
  wasm: PinnedWasmAsset;
}> = Object.freeze({
  module: Object.freeze({
    url: `https://raw.githubusercontent.com/neurodesk/webapps/${ANTS_WASM_SOURCE_COMMIT}/packages/registration/wasm/syncro-registration.mjs`,
    bytes: 123237,
    sha256: "f01f472abc11d7a06c69f0c73c4124745abbac1b83e525e2028695435aba1447",
  }),
  wasm: Object.freeze({
    url: `https://raw.githubusercontent.com/neurodesk/webapps/${ANTS_WASM_SOURCE_COMMIT}/packages/registration/wasm/syncro-registration.wasm`,
    bytes: 11560305,
    sha256: "59dc1d93aa6095753889cce8b7ed2dd4a496134051890d41becd1d841508a223",
  }),
});

export interface AntsWorkerTransformInput {
  ext: ".mat" | ".txt" | ".nii" | ".nii.gz";
  invert: boolean;
  data: Uint8Array;
}

export interface AntsWorkerRequest {
  id: number;
  fixedExt: ".nii" | ".nii.gz";
  fixed: Uint8Array;
  movingExt: ".nii" | ".nii.gz";
  moving: Uint8Array;
  outputExt: ".nii" | ".nii.gz";
  interpolation: "linear" | "nearest";
  fill: number;
  transforms: AntsWorkerTransformInput[];
}

export interface AntsWorkerReply {
  id: number;
  exitCode?: number;
  /** Non-empty when the WASM kernel itself could not be fetched, verified, or initialized. */
  unavailable?: string;
  /** Non-empty on unexpected runtime error during execution. */
  error?: string;
  log: [stream: "stdout" | "stderr", text: string][];
  output?: Uint8Array;
}
