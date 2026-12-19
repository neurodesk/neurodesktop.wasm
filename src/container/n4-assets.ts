import type { PinnedWasmAsset } from "./ants-assets.ts";

/**
 * Pinned `@neurodesk/n4` ANTs `N4BiasFieldCorrection` WebAssembly assets from `neurodesk/webapps`.
 * Fetched lazily inside `n4.worker.ts`, verified by exact byte length and SHA-256
 * before execution, and cached in the browser Cache API.
 */
export const N4_WASM_SOURCE_COMMIT = "adf3d2cba4e7ae673a196aa2f622f0be5905a21a";
export const N4_WASM_CACHE_NAME = "neurodesk-n4-wasm-v1";

export const N4_WASM_ASSETS: Readonly<{
  module: PinnedWasmAsset;
  wasm: PinnedWasmAsset;
}> = Object.freeze({
  module: Object.freeze({
    url: `https://raw.githubusercontent.com/neurodesk/webapps/${N4_WASM_SOURCE_COMMIT}/packages/n4/wasm/n4-bias.mjs`,
    bytes: 122532,
    sha256: "c813dd7fbf2236ed787ed79d86ebda3627238f9ba921e72ed2bd1331ec99eef5",
  }),
  wasm: Object.freeze({
    url: `https://raw.githubusercontent.com/neurodesk/webapps/${N4_WASM_SOURCE_COMMIT}/packages/n4/wasm/n4-bias.wasm`,
    bytes: 8469491,
    sha256: "5d3f49229ca209abc0632ecc6fbf987bc2f876bccb316637badeecab7b99c2d6",
  }),
});

export interface N4WorkerRequest {
  id: number;
  inputExt: ".nii" | ".nii.gz";
  input: Uint8Array;
  maskExt?: ".nii" | ".nii.gz";
  mask?: Uint8Array;
  weightExt?: ".nii" | ".nii.gz";
  weight?: Uint8Array;
  outputExt: ".nii" | ".nii.gz";
  biasExt?: ".nii" | ".nii.gz";
  /** Extra validated CLI flags (e.g. `-s`, `4`, `-c`, `[50x50,1e-6]`, `-b`, `[180]`). */
  extraArgs: string[];
}

export interface N4WorkerReply {
  id: number;
  exitCode?: number;
  unavailable?: string;
  error?: string;
  log: [stream: "stdout" | "stderr", text: string][];
  output?: Uint8Array;
  bias?: Uint8Array;
}
