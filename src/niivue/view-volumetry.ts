/**
 * NiiVue Atlas Volumetry toolbar controls & collapsible results table
 * (extracted from `view-regqc.ts`).
 */
import type { Niivue } from "@niivue/niivue";
import { scalingParams, spatialUnitToMm, type NiiVueVolumeLike } from "./analysis.ts";
import { invert4x4Affine, type LoadedLabelAtlas, type Mat4 } from "./atlas.ts";
import type { NiivueHostIO } from "./host-io.ts";
import { backgroundFrame4D, showBanner, type NiivueDomRefs, type NiivueViewState } from "./view-context.ts";
import {
  computeMultiLabelVolumetry,
  formatVolumetryTsv,
  type AtlasVolumetryResult,
} from "./volumetry.ts";

export interface VolumetrySectionDeps {
  nv: Pick<Niivue, "volumes"> & Partial<Pick<Niivue, "getFrame4D">>;
  io: NiivueHostIO;
  dom: Pick<NiivueDomRefs, "bannerEl">;
  state: NiivueViewState;
  targetOverlayIndex: () => number;
}

export function createVolumetrySection(deps: VolumetrySectionDeps) {
  const { nv, io, dom, state } = deps;

  const volumetryBtn = document.createElement("button");
  volumetryBtn.type = "button";
  volumetryBtn.className = "nv-btn";
  volumetryBtn.textContent = "Atlas Volumetry";
  volumetryBtn.title = "Compute per-label volumetry table (mm³, mL, mean, std, median) from loaded atlas or label overlay";
  volumetryBtn.dataset.testid = "nv-volumetry";
  volumetryBtn.hidden = true;

  const volumetryExportBtn = document.createElement("button");
  volumetryExportBtn.type = "button";
  volumetryExportBtn.className = "nv-btn";
  volumetryExportBtn.textContent = "Save Volumetry TSV";
  volumetryExportBtn.title = "Save per-label atlas volumetry table (*_volumetry.tsv) into non-mounted /data";
  volumetryExportBtn.dataset.testid = "nv-volumetry-export";
  volumetryExportBtn.hidden = true;

  const volumetryPanel = document.createElement("div");
  volumetryPanel.className = "nv-volumetry-panel";
  volumetryPanel.dataset.testid = "nv-volumetry-panel";
  volumetryPanel.hidden = true;
  volumetryPanel.style.cssText =
    "max-height:160px;overflow:auto;padding:6px 10px;border-top:1px solid #2b2f3a;background:#13161e;font-size:11px;color:#cbd5e1;";

  let lastVolumetry: AtlasVolumetryResult | undefined;

  function buildOverlayAtlasFallback(): Pick<LoadedLabelAtlas, "dims" | "xformCode" | "affineMm" | "invAffineMm" | "labels" | "lut"> | undefined {
    const ovIdx = deps.targetOverlayIndex();
    if (ovIdx < 1) return undefined;
    const ov = nv.volumes[ovIdx] as unknown as NiiVueVolumeLike & { id: string };
    if (!ov?.img || !ov.hdr?.dims) return undefined;
    const nx = Math.floor(ov.hdr.dims[1] ?? 0);
    const ny = Math.floor(ov.hdr.dims[2] ?? 0);
    const nz = Math.floor(ov.hdr.dims[3] ?? 0);
    const nVox = nx * ny * nz;
    if (nx <= 0 || ny <= 0 || nz <= 0 || ov.img.length < nVox) return undefined;
    const { slope, inter } = scalingParams(ov, state.volumeScaling.get(ov.id));
    const labels = new Int32Array(nVox);
    for (let i = 0; i < nVox; i++) {
      const v = ov.img[i] * slope + inter;
      labels[i] = Number.isFinite(v) ? Math.round(v) : 0;
    }
    const unitScale = spatialUnitToMm((ov.hdr.xyzt_units ?? 2) & 0x07);
    const a = ov.hdr.affine;
    const affineMm: Mat4 =
      a && a.length >= 3
        ? [
            Number(a[0][0]) * unitScale, Number(a[0][1]) * unitScale, Number(a[0][2]) * unitScale, Number(a[0][3]) * unitScale,
            Number(a[1][0]) * unitScale, Number(a[1][1]) * unitScale, Number(a[1][2]) * unitScale, Number(a[1][3]) * unitScale,
            Number(a[2][0]) * unitScale, Number(a[2][1]) * unitScale, Number(a[2][2]) * unitScale, Number(a[2][3]) * unitScale,
            0, 0, 0, 1,
          ]
        : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const invAffineMm: Mat4 = invert4x4Affine(affineMm) ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const xformCode = state.volumeXformCode.get(ov.id) ?? 0;
    return { dims: [nx, ny, nz], xformCode, affineMm, invAffineMm, labels, lut: new Map() };
  }

  function renderVolumetryPanel(res: AtlasVolumetryResult): void {
    const header = document.createElement("div");
    header.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;font-weight:600;";
    header.textContent = `Atlas Volumetry: ${res.labelCount} label(s) · ${res.totalLabeledVoxels.toLocaleString()} vox (${res.totalLabeledVolumeMl.toFixed(2)} mL)${res.truncated ? " [truncated]" : ""}`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "nv-btn";
    closeBtn.textContent = "Hide";
    closeBtn.addEventListener("click", () => {
      volumetryPanel.hidden = true;
    });
    header.append(closeBtn);

    const table = document.createElement("table");
    table.style.cssText = "width:100%;border-collapse:collapse;font-size:11px;";
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const h of ["ID", "Label", "Voxels", "Vol (mm³)", "Vol (mL)", "Mean", "SD", "Median"]) {
      const th = document.createElement("th");
      th.textContent = h;
      th.style.cssText = "text-align:left;padding:2px 6px;border-bottom:1px solid #2b2f3a;color:#94a3b8;";
      hr.append(th);
    }
    thead.append(hr);
    const tbody = document.createElement("tbody");
    for (const row of res.rows.slice(0, 64)) {
      const tr = document.createElement("tr");
      const cells = [
        String(row.labelId),
        row.name,
        row.voxelCount.toLocaleString(),
        row.volumeMm3.toFixed(1),
        row.volumeMl.toFixed(3),
        Number.isFinite(row.mean) ? row.mean.toPrecision(4) : "n/a",
        Number.isFinite(row.std) ? row.std.toPrecision(4) : "n/a",
        Number.isFinite(row.median) ? row.median.toPrecision(4) : "n/a",
      ];
      for (const txt of cells) {
        const td = document.createElement("td");
        td.textContent = txt;
        td.style.cssText = "padding:2px 6px;border-bottom:1px solid #1e222e;";
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    volumetryPanel.replaceChildren(header, table);
    volumetryPanel.hidden = false;
  }

  function computeAtlasVolumetry(): AtlasVolumetryResult | undefined {
    if (state.disposed || !state.ready || !nv.volumes.length) return undefined;
    const bg = nv.volumes[0] as unknown as NiiVueVolumeLike & { id: string };
    const atlas = state.loadedAtlas ?? buildOverlayAtlasFallback();
    if (!atlas) throw new Error("Load a label atlas or label overlay volume first.");
    const bgFrame = backgroundFrame4D(nv);
    const res = computeMultiLabelVolumetry({
      vol: bg,
      atlas,
      frame: bgFrame,
      scalingOverride: state.volumeScaling.get(bg.id),
      bgXformCode: state.volumeXformCode.get(bg.id) ?? 0,
    });
    lastVolumetry = res;
    renderVolumetryPanel(res);
    return res;
  }

  async function saveAtlasVolumetryTsv(): Promise<{ path: string; bytes: number; result: AtlasVolumetryResult }> {
    const writer = io.commitMemoryFile ?? io.writeFile;
    if (!writer) throw new Error("Workspace writeFile bridge is not available.");
    const bg = nv.volumes[0] as unknown as { id: string; name?: string } | undefined;
    if (!bg) throw new Error("Load a 3D neuroimaging volume first.");
    const srcWsPath = state.volumeWorkspacePaths.get(bg.id);
    // Capture mount redirection BEFORE any await; redirect BOTH RO and RW mounts when committing to memory.
    const mapOut = io.commitMemoryFile ? (io.memoryOutputPathFor ?? io.outputPathFor) : io.outputPathFor;
    const redirectedInfo = srcWsPath && mapOut ? mapOut(srcWsPath) : undefined;
    const res = computeAtlasVolumetry();
    if (!res) throw new Error("Volumetry could not be computed.");
    const tsv = formatVolumetryTsv(res);
    const bytes = new TextEncoder().encode(tsv);

    const baseRaw = redirectedInfo ? redirectedInfo.path : (srcWsPath ?? bg.name ?? "volume");
    const slash = baseRaw.lastIndexOf("/");
    const rawDir = slash >= 0 ? baseRaw.slice(0, slash) : "derivatives";
    const mappedDir = !redirectedInfo?.redirected && mapOut && rawDir ? mapOut(rawDir) : undefined;
    const dir = mappedDir?.redirected ? mappedDir.path : rawDir;
    const baseName = slash >= 0 ? baseRaw.slice(slash + 1) : baseRaw;
    const stem = baseName.replace(/\.(nii(\.gz)?|mgz|mgh|mif(\.gz)?|nrrd|mha)$/i, "") || "volume";
    const desired = `${stem}_volumetry.tsv`;
    const rawDest = io.uniquePath ? await io.uniquePath(dir, desired) : (dir ? `${dir}/${desired}` : desired);
    const destPath = !redirectedInfo?.redirected && !mappedDir?.redirected && mapOut ? mapOut(rawDest).path : rawDest;
    await writer(destPath, bytes);
    if (!state.disposed) {
      showBanner(
        dom,
        state,
        `Saved atlas volumetry (${res.labelCount} label(s)) to /data/${destPath}.`,
        false,
        4500,
      );
    }
    return { path: destPath, bytes: bytes.byteLength, result: res };
  }

  volumetryBtn.addEventListener("click", () => {
    try {
      computeAtlasVolumetry();
    } catch (err) {
      showBanner(dom, state, `Atlas volumetry failed: ${err instanceof Error ? err.message : String(err)}`, true, 5000);
    }
  });

  volumetryExportBtn.addEventListener("click", () => {
    volumetryExportBtn.disabled = true;
    void saveAtlasVolumetryTsv()
      .catch((err) => {
        showBanner(dom, state, `Volumetry TSV export failed: ${err instanceof Error ? err.message : String(err)}`, true, 5000);
      })
      .finally(() => {
        volumetryExportBtn.disabled = false;
      });
  });

  function syncControls(): void {
    const hasVolumes = nv.volumes.length > 0;
    const hasOverlay = nv.volumes.length >= 2;
    const hasLabelSource = Boolean(state.loadedAtlas || hasOverlay);
    volumetryBtn.hidden = !hasVolumes || !hasLabelSource;
    volumetryExportBtn.hidden = !hasVolumes || !hasLabelSource || (!io.commitMemoryFile && !io.writeFile);
  }

  function reset(): void {
    lastVolumetry = undefined;
    volumetryPanel.hidden = true;
  }

  return {
    volumetryBtn,
    volumetryExportBtn,
    element: volumetryPanel,
    getLastVolumetry: () => lastVolumetry,
    computeAtlasVolumetry,
    saveAtlasVolumetryTsv,
    syncControls,
    reset,
  };
}
