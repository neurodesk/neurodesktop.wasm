/**
 * Interactive Zero-VM 3D Volume & Mask Math panel for NiiVue (`nv-math` / `nv-math-panel`):
 * - Exposes all 10 pure-TS NIfTI-1 math operations (`threshold`, `binarize`, `erode`, `dilate`,
 *   `intersect`, `union`, `subtract`, `apply-mask`, `zscore`, `minmax`) directly in NiiVue.
 * - Supports cancellation (`AbortController`), stale-run protection (`runSeq`), atomic writes
 *   into non-mounted `/data/derivatives/`, and automatic preview overlay loading (checked against
 *   `expectedBackgroundId` so scene changes never attach stale overlays).
 */
import type { Niivue } from "@niivue/niivue";
import { scalingParams, type NiiVueVolumeLike } from "./analysis.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { encodeNifti1Float32Volume, gunzipNiftiIfNeeded } from "./nifti1-io.ts";
import { backgroundFrame4D, showBanner, type NiivueDomRefs, type NiivueViewState } from "./view-context.ts";
import type { NiivueLayerSpec, VolumeMathRunResult } from "./view-types.ts";
export type { VolumeMathRunResult };
import {
  computeVolumeMathNiftiBytes,
  DUAL_VOLUME_MATH_OPS,
  type VolumeMathOp,
  type VolumeMathResult,
} from "./volume-math.ts";

export interface VolumeMathSectionDeps {
  nv: Pick<Niivue, "volumes"> & Partial<Pick<Niivue, "getFrame4D" | "resizeListener">>;
  io: NiivueHostIO;
  dom: Pick<NiivueDomRefs, "bannerEl">;
  state: NiivueViewState;
  targetOverlayIndex: () => number;
  addOverlay: (
    layer: NiivueLayerSpec,
    opts?: { preserveSelectedLayer?: boolean; expectedBackgroundId?: string; shouldAbort?: () => boolean },
  ) => Promise<boolean>;
  emitStateChange: () => void;
}

const OP_LABELS: ReadonlyArray<{ op: VolumeMathOp; label: string }> = [
  { op: "threshold", label: "Threshold (keep [min, max])" },
  { op: "binarize", label: "Binarize (mask [min, max])" },
  { op: "dilate", label: "Dilate Mask (3D sphere)" },
  { op: "erode", label: "Erode Mask (3D sphere)" },
  { op: "zscore", label: "Z-score Normalize" },
  { op: "minmax", label: "Min-Max [0, 1] Normalize" },
  { op: "apply-mask", label: "Apply Overlay Mask (dual)" },
  { op: "intersect", label: "Intersect Masks (dual)" },
  { op: "union", label: "Union Masks (dual)" },
  { op: "subtract", label: "Subtract Overlay (dual)" },
];

function parseOptionalNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) throw new Error(`Expected a finite numeric value, got "${trimmed}".`);
  return n;
}

export function createVolumeMathSection(deps: VolumeMathSectionDeps) {
  const { nv, io, dom, state } = deps;

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "nv-btn";
  toggleBtn.textContent = "Volume Math";
  toggleBtn.title = "Zero-VM 3D Volume & Mask Math (threshold, binarize, morphology, dual-volume algebra, z-score)";
  toggleBtn.setAttribute("aria-pressed", "false");
  toggleBtn.dataset.testid = "nv-math";
  toggleBtn.hidden = true;

  const panel = document.createElement("div");
  panel.className = "nv-math-panel";
  panel.dataset.testid = "nv-math-panel";
  panel.hidden = true;
  panel.style.cssText =
    "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 10px;border-top:1px solid #2b2f3a;background:#13161e;font-size:11px;color:#cbd5e1;";

  const opLabel = document.createElement("label");
  opLabel.style.cssText = "display:inline-flex;align-items:center;gap:4px;";
  opLabel.textContent = "Op";
  const opSelect = document.createElement("select");
  opSelect.className = "nv-select";
  opSelect.setAttribute("aria-label", "3D Volume Math operation");
  opSelect.dataset.testid = "nv-math-op";
  for (const item of OP_LABELS) {
    const opt = document.createElement("option");
    opt.value = item.op;
    opt.textContent = item.label;
    opSelect.append(opt);
  }
  opLabel.append(opSelect);

  const makeNumInput = (labelText: string, testId: string, placeholder: string, defaultVal = "") => {
    const wrap = document.createElement("label");
    wrap.style.cssText = "display:inline-flex;align-items:center;gap:3px;";
    wrap.textContent = labelText;
    const inp = document.createElement("input");
    inp.type = "number";
    inp.step = "any";
    inp.placeholder = placeholder;
    inp.value = defaultVal;
    inp.dataset.testid = testId;
    inp.style.cssText =
      "width:64px;padding:2px 4px;border:1px solid #384152;border-radius:3px;background:#1c212c;color:#e2e8f0;font-size:11px;";
    wrap.append(inp);
    return { wrap, inp };
  };

  const minCtl = makeNumInput("Min", "nv-math-min", "e.g. 50", "50");
  const maxCtl = makeNumInput("Max", "nv-math-max", "optional", "");
  const radiusCtl = makeNumInput("Radius", "nv-math-radius", "1-5", "1");
  radiusCtl.inp.min = "1";
  radiusCtl.inp.max = "5";
  radiusCtl.inp.step = "1";
  radiusCtl.inp.style.width = "46px";

  const runBtn = document.createElement("button");
  runBtn.type = "button";
  runBtn.className = "nv-btn";
  runBtn.textContent = "Run & Preview Overlay";
  runBtn.dataset.testid = "nv-math-run";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "nv-btn";
  cancelBtn.textContent = "Cancel";
  cancelBtn.dataset.testid = "nv-math-cancel";
  cancelBtn.hidden = true;

  const statusEl = document.createElement("span");
  statusEl.dataset.testid = "nv-math-result";
  statusEl.style.cssText = "color:#94a3b8;font-size:11px;";

  panel.append(opLabel, minCtl.wrap, maxCtl.wrap, radiusCtl.wrap, runBtn, cancelBtn, statusEl);

  let activeAbort: AbortController | undefined;
  let runSeq = 0;
  let addingOwnOverlayDepth = 0;
  let activeOverlayBgId: string | undefined;

  function updateInputVisibility(): void {
    const op = opSelect.value as VolumeMathOp;
    const isThresholdOp = op === "threshold" || op === "binarize";
    const isMorphOp = op === "erode" || op === "dilate";
    const isDualOp = DUAL_VOLUME_MATH_OPS.has(op);
    minCtl.wrap.hidden = !isThresholdOp;
    maxCtl.wrap.hidden = !isThresholdOp;
    radiusCtl.wrap.hidden = !isMorphOp;
    const hasOverlay = nv.volumes.length >= 2;
    const running = Boolean(activeAbort);
    runBtn.disabled = running || !nv.volumes.length || (!io.commitMemoryFile && !io.writeFile) || (isDualOp && !hasOverlay);
    if (isDualOp && !hasOverlay && !running) {
      statusEl.textContent = "Load an overlay volume first for dual-volume operations.";
    } else if (!running && statusEl.textContent === "Load an overlay volume first for dual-volume operations.") {
      statusEl.textContent = "";
    }
    cancelBtn.hidden = !running;
  }

  async function isValidRawNifti1(raw: Uint8Array): Promise<boolean> {
    try {
      const unpacked = await gunzipNiftiIfNeeded(raw);
      if (unpacked.byteLength < 348) return false;
      const view = new DataView(unpacked.buffer, unpacked.byteOffset, unpacked.byteLength);
      const sizeofLe = view.getInt32(0, true);
      const sizeofBe = view.getInt32(0, false);
      if (sizeofLe !== 348 && sizeofBe !== 348) return false;
      const magic = String.fromCharCode(unpacked[344], unpacked[345], unpacked[346]);
      return magic === "n+1" || magic === "ni1";
    } catch {
      return false;
    }
  }

  /**
   * Returns NIfTI-1 bytes and the effective frame index for `computeVolumeMathNiftiBytes`.
   * Raw workspace bytes are used ONLY for genuine NIfTI-1 (`.nii`/`.nii.gz`) files with no
   * viewer scaling override; non-NIfTI-1 formats (`.mgz`, `.mgh`, `.mif`, `.nrrd`, `.mha`,
   * NIfTI-2) and scaling-overridden volumes fall back to encoding the selected 3D frame from
   * `vol.img` (which is always single-frame, so `effectiveFrame` is `0`).
   */
  async function readVolumeNiftiInput(
    vol: NiiVueVolumeLike & { id: string; name?: string },
    frame: number,
  ): Promise<{ bytes: Uint8Array; frame: number }> {
    const wsPath = state.volumeWorkspacePaths.get(vol.id);
    if (
      wsPath &&
      io.readFile &&
      /\.nii(?:\.gz)?$/i.test(wsPath) &&
      !state.volumeScaling.has(vol.id)
    ) {
      const raw = await io.readFile(wsPath);
      if (raw && raw.byteLength >= 348 && (await isValidRawNifti1(raw))) {
        return { bytes: raw, frame };
      }
    }
    const nx = Math.floor(vol.hdr?.dims?.[1] ?? 0);
    const ny = Math.floor(vol.hdr?.dims?.[2] ?? 0);
    const nz = Math.floor(vol.hdr?.dims?.[3] ?? 0);
    const nVox = nx * ny * nz;
    if (nx <= 0 || ny <= 0 || nz <= 0 || !vol.img || vol.img.length < nVox) {
      throw new Error(`Volume "${vol.name ?? vol.id}" has invalid 3D dimensions.`);
    }
    const offset = frame > 0 && vol.img.length >= (frame + 1) * nVox ? frame * nVox : 0;
    const { slope, inter } = scalingParams(vol, state.volumeScaling.get(vol.id));
    const data = new Float32Array(nVox);
    for (let i = 0; i < nVox; i++) {
      data[i] = vol.img[offset + i] * slope + inter;
    }
    const encoded = encodeNifti1Float32Volume({
      data,
      nx,
      ny,
      nz,
      rawSourceHeader: state.volumeRawHeader.get(vol.id),
      fallbackHdr: vol.hdr,
      descrip: `Neurodesk volume-math input`,
    }).bytes;
    return { bytes: encoded, frame: 0 };
  }

  async function runVolumeMath(opts?: {
    op?: VolumeMathOp;
    minThreshold?: number;
    maxThreshold?: number;
    radius?: number;
    addAsOverlay?: boolean;
  }): Promise<VolumeMathRunResult> {
    if (state.disposed || !state.ready) throw new Error("Viewer is not ready.");
    if (!nv.volumes.length) throw new Error("Load a 3D neuroimaging volume first.");
    const writer = io.commitMemoryFile ?? io.writeFile;
    if (!writer) throw new Error("Workspace writeFile bridge is not available.");

    const op = opts?.op ?? (opSelect.value as VolumeMathOp);
    const isDual = DUAL_VOLUME_MATH_OPS.has(op);
    if (isDual && nv.volumes.length < 2) {
      throw new Error(`Operation "${op}" requires an overlay volume.`);
    }

    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike & { id: string; name?: string };
    const sourceBgId = bg.id;
    const bgFrame = backgroundFrame4D(nv);
    const ovIdx = deps.targetOverlayIndex();
    const ov = isDual && ovIdx >= 1 ? (nv.volumes[ovIdx] as unknown as NiiVueVolumeLike & { id: string; name?: string }) : undefined;

    // Capture mount redirection BEFORE any await (redirect BOTH RO and RW mounts when committing to memory).
    const srcWsPath = state.volumeWorkspacePaths.get(bg.id);
    const mapOut = io.commitMemoryFile ? (io.memoryOutputPathFor ?? io.outputPathFor) : io.outputPathFor;
    const redirectedInfo = srcWsPath && mapOut ? mapOut(srcWsPath) : undefined;

    // Cancel any prior in-flight math run
    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;
    const seq = ++runSeq;
    updateInputVisibility();
    statusEl.textContent = `Running ${op} (Zero-VM)…`;

    try {
      const minThreshold = opts?.minThreshold !== undefined
        ? opts.minThreshold
        : (op === "threshold" || op === "binarize" ? parseOptionalNumber(minCtl.inp.value) : undefined);
      const maxThreshold = opts?.maxThreshold !== undefined
        ? opts.maxThreshold
        : (op === "threshold" || op === "binarize" ? parseOptionalNumber(maxCtl.inp.value) : undefined);
      const radius = opts?.radius !== undefined
        ? opts.radius
        : (op === "erode" || op === "dilate" ? Math.max(1, Math.min(5, Math.trunc(Number(radiusCtl.inp.value) || 1))) : undefined);

      const primary = await readVolumeNiftiInput(bg, bgFrame);
      if (controller.signal.aborted || state.disposed || seq !== runSeq) {
        throw new DOMException("Volume math cancelled.", "AbortError");
      }
      const secondary = ov ? await readVolumeNiftiInput(ov, 0) : undefined;
      if (controller.signal.aborted || state.disposed || seq !== runSeq) {
        throw new DOMException("Volume math cancelled.", "AbortError");
      }

      const computed: VolumeMathResult = await computeVolumeMathNiftiBytes({
        op,
        primaryBytes: primary.bytes,
        secondaryBytes: secondary?.bytes,
        minThreshold,
        maxThreshold,
        radius,
        frame: primary.frame,
        gzip: true,
        signal: controller.signal,
      });

      if (controller.signal.aborted || state.disposed || seq !== runSeq) {
        throw new DOMException("Volume math cancelled.", "AbortError");
      }

      const baseRaw = redirectedInfo ? redirectedInfo.path : (srcWsPath ?? bg.name ?? "volume");
      const slash = baseRaw.lastIndexOf("/");
      const rawDir = slash >= 0 ? baseRaw.slice(0, slash) : "derivatives";
      const mappedDir = !redirectedInfo?.redirected && mapOut && rawDir ? mapOut(rawDir) : undefined;
      const dir = mappedDir?.redirected ? mappedDir.path : (rawDir || "derivatives");
      const baseName = slash >= 0 ? baseRaw.slice(slash + 1) : baseRaw;
      const stem = baseName.replace(/\.(nii(\.gz)?|mgz|mgh|mif(\.gz)?|nrrd|mha)$/i, "") || "volume";
      const ext = computed.gzipped ? ".nii.gz" : ".nii";
      const desired = `${stem}_${op}${ext}`;
      const rawDest = io.uniquePath ? await io.uniquePath(dir, desired) : (dir ? `${dir}/${desired}` : desired);
      const destPath = !redirectedInfo?.redirected && !mappedDir?.redirected && mapOut ? mapOut(rawDest).path : rawDest;

      if (
        controller.signal.aborted ||
        state.disposed ||
        seq !== runSeq ||
        nv.volumes[0]?.id !== sourceBgId
      ) {
        throw new DOMException("Volume math cancelled.", "AbortError");
      }
      await writer(destPath, computed.bytes);

      let addedAsOverlay = false;
      if (
        opts?.addAsOverlay !== false &&
        !state.disposed &&
        state.ready &&
        seq === runSeq &&
        !controller.signal.aborted &&
        nv.volumes[0]?.id === sourceBgId
      ) {
        addingOwnOverlayDepth += 1;
        activeOverlayBgId = sourceBgId;
        try {
          addedAsOverlay = await deps.addOverlay(
            {
              path: destPath,
              colormap: computed.datatype === "int16" ? "green" : "warm",
              opacity: 0.5,
            },
            {
              expectedBackgroundId: sourceBgId,
              shouldAbort: () => state.disposed || seq !== runSeq || controller.signal.aborted,
            },
          );
        } finally {
          addingOwnOverlayDepth = Math.max(0, addingOwnOverlayDepth - 1);
          if (addingOwnOverlayDepth === 0) activeOverlayBgId = undefined;
        }
      }

      if (!state.disposed && seq === runSeq) {
        const summary = `${op} → /data/${destPath} (${computed.nonzeroVoxels.toLocaleString()} vox · ${computed.nonzeroVolumeMl.toFixed(2)} mL · ${computed.datatype})`;
        statusEl.textContent = summary;
        showBanner(dom, state, `Volume math saved: ${summary}`, false, 4500);
        deps.emitStateChange();
      }

      return {
        path: destPath,
        bytes: computed.bytes.byteLength,
        op,
        datatype: computed.datatype,
        nonzeroVoxels: computed.nonzeroVoxels,
        nonzeroVolumeMl: computed.nonzeroVolumeMl,
        min: computed.min,
        max: computed.max,
        addedAsOverlay,
      };
    } finally {
      if (activeAbort === controller) {
        activeAbort = undefined;
      }
      if (!state.disposed) {
        updateInputVisibility();
      }
    }
  }

  toggleBtn.addEventListener("click", () => {
    const nextVisible = Boolean(panel.hidden);
    panel.hidden = !nextVisible;
    toggleBtn.classList.toggle("nv-btn-active", nextVisible);
    toggleBtn.setAttribute("aria-pressed", String(nextVisible));
    updateInputVisibility();
    if (!state.disposed && state.ready) {
      try {
        nv.resizeListener?.();
      } catch {}
    }
  });

  opSelect.addEventListener("change", () => updateInputVisibility());

  runBtn.addEventListener("click", () => {
    void runVolumeMath({ addAsOverlay: true }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof DOMException && err.name === "AbortError") {
        statusEl.textContent = "Cancelled.";
        return;
      }
      statusEl.textContent = `Error: ${msg}`;
      showBanner(dom, state, `Volume math failed: ${msg}`, true, 5000);
    });
  });

  cancelBtn.addEventListener("click", () => {
    activeAbort?.abort();
  });

  function syncControls(): void {
    const hasVolumes = nv.volumes.length > 0;
    const canWrite = Boolean(io.commitMemoryFile || io.writeFile);
    toggleBtn.hidden = !hasVolumes || !canWrite;
    if (!hasVolumes) {
      panel.hidden = true;
      toggleBtn.classList.remove("nv-btn-active");
      toggleBtn.setAttribute("aria-pressed", "false");
    }
    updateInputVisibility();
  }

  function reset(): void {
    // Only suppress reset while attaching our own overlay to the STILL-ACTIVE background;
    // a genuine background scene change MUST always cancel and invalidate any in-flight run.
    if (addingOwnOverlayDepth > 0 && activeOverlayBgId && nv.volumes[0]?.id === activeOverlayBgId) {
      return;
    }
    activeAbort?.abort();
    activeAbort = undefined;
    runSeq++;
    statusEl.textContent = "";
    updateInputVisibility();
  }

  function dispose(): void {
    activeAbort?.abort();
    activeAbort = undefined;
    runSeq++;
  }

  return {
    toggleBtn,
    element: panel,
    runVolumeMath,
    syncControls,
    reset,
    dispose,
  };
}
