import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SLICE_TYPE } from "@niivue/niivue";
import type { NiivueHostIO } from "../../src/niivue/host-io.ts";
import { createNiivueViewState } from "../../src/niivue/view-context.ts";
import { createCrosshairSection } from "../../src/niivue/view-crosshair.ts";
import { runNiivueInit } from "../../src/niivue/view-init.ts";
import { createLayerControls } from "../../src/niivue/view-layers.ts";
import { createSceneSection } from "../../src/niivue/view-scene.ts";
import { installMiniDom, MiniElement } from "./helpers/mini-dom.ts";

function makeFakeNv() {
  const volumes: Array<{
    id: string;
    name: string;
    colormap?: string;
    opacity?: number;
    cal_min?: number;
    cal_max?: number;
    colormapNegative?: string;
    cal_minNeg?: number;
    cal_maxNeg?: number;
    nFrame4D?: number;
    dimsRAS?: number[];
    hdr?: { xyzt_units?: number; dims?: number[]; scl_slope?: number; scl_inter?: number };
  }> = [];
  const meshes: Array<{ id: string; name: string }> = [];
  const calls: string[] = [];

  const nv = {
    volumes,
    meshes,
    opts: { useQFormNotSForm: false },
    scene: { crosshairPos: [0.5, 0.5, 0.5] as [number, number, number] },
    drawBitmap: null as Uint8Array | null,
    getFrame4D: () => 0,
    setSliceType(code: number) {
      calls.push(`setSliceType:${code}`);
    },
    setColormap(id: string, cmap: string) {
      calls.push(`setColormap:${id}:${cmap}`);
    },
    setOpacity(idx: number, op: number) {
      calls.push(`setOpacity:${idx}:${op}`);
      if (volumes[idx]) volumes[idx].opacity = op;
    },
    updateGLVolume() {
      calls.push("updateGLVolume");
    },
    drawScene() {
      calls.push("drawScene");
    },
    resizeListener() {
      calls.push("resizeListener");
    },
    saveScene(out: string) {
      calls.push(`saveScene:${out}`);
    },
    async attachToCanvas() {
      calls.push("attachToCanvas");
    },
    async loadVolumes(specs: Array<{ url: string; name: string; colormap?: string; opacity?: number; cal_min?: number; cal_max?: number }>) {
      calls.push(`loadVolumes:${specs.length}`);
      volumes.length = 0;
      specs.forEach((s, i) => {
        volumes.push({
          id: `v${i}`,
          name: s.name,
          colormap: s.colormap,
          opacity: s.opacity,
          cal_min: s.cal_min,
          cal_max: s.cal_max,
          dimsRAS: [3, 10, 10, 10],
          hdr: { xyzt_units: 2, dims: [3, 10, 10, 10] },
        });
      });
    },
    async loadMeshes(specs: Array<{ url: string; name: string }>) {
      calls.push(`loadMeshes:${specs.length}`);
      meshes.length = 0;
      specs.forEach((s, i) => meshes.push({ id: `m${i}`, name: s.name }));
    },
    async addVolumeFromUrl(spec: { name: string; colormap?: string; opacity?: number }) {
      calls.push(`addVolumeFromUrl:${spec.name}`);
      volumes.push({
        id: `v${volumes.length}`,
        name: spec.name,
        colormap: spec.colormap,
        opacity: spec.opacity,
      });
    },
    mm2frac(mm: [number, number, number]) {
      return [mm[0] / 100, mm[1] / 100, mm[2] / 100];
    },
    frac2vox(f: [number, number, number]) {
      return [f[0] * 10, f[1] * 10, f[2] * 10];
    },
    frac2mm(f: [number, number, number]) {
      return [f[0] * 100, f[1] * 100, f[2] * 100];
    },
    vox2frac(v: [number, number, number]) {
      return [v[0] / 10, v[1] / 10, v[2] / 10];
    },
    calls,
  };
  return nv;
}

describe("Wave Z Track 3B — NiiVue extracted seams (crosshair, layers, scene, init)", () => {
  it("view-crosshair clamps out-of-bounds world coordinates to voxel centers and suppresses sync during cine playback", () => {
    const dom = installMiniDom();
    try {
      const nv = makeFakeNv();
      nv.volumes.push({ id: "v0", name: "t1.nii.gz", dimsRAS: [3, 10, 10, 10], hdr: { xyzt_units: 2, dims: [3, 10, 10, 10] } });
      const state = createNiivueViewState("gray");
      state.ready = true;
      const footer = new MiniElement("div") as unknown as HTMLDivElement;
      const linkBtn = new MiniElement("button") as unknown as HTMLButtonElement;
      const emittedSync: Array<[number, number, number]> = [];
      let cinePlaying = false;
      let stateEmits = 0;

      const syncBus = {
        subscribeCrosshair: () => () => {},
        broadcastCrosshair: (_sourceId: string, mm: [number, number, number]) => emittedSync.push(mm),
      };

      const section = createCrosshairSection({
        nv: nv as never,
        io: { syncBus } as unknown as Pick<NiivueHostIO, "syncBus">,
        dom: { footer, linkBtn },
        state,
        currentCoordSpace: () => "MNI",
        isCinePlaying: () => cinePlaying,
        refreshTimeSeriesPanel: () => {},
        emitStateChange: () => {
          stateEmits++;
        },
      });

      const res = section.applyWorldMMWithBounds([150, -20, 50]);
      assert.ok(res);
      assert.equal(res!.clamped, true);
      // Clamped to center of last voxel (9.5 / 10 = 0.95) and first voxel (0.5 / 10 = 0.05).
      assert.deepEqual(nv.scene.crosshairPos, [0.95, 0.05, 0.5]);
      assert.ok(footer.textContent.includes("MNI:"));

      section.setCrosshairSync(true);
      assert.equal(linkBtn.getAttribute("aria-pressed"), "true");

      // While cine is playing, handleLocationChange must not spam syncBus or emitStateChange.
      cinePlaying = true;
      section.handleLocationChange({ mm: [20, 30, 40], vox: [2, 3, 4], string: "val=1" });
      assert.equal(emittedSync.length, 0);
      assert.equal(stateEmits, 0);

      cinePlaying = false;
      section.handleLocationChange({ mm: [20, 30, 40], vox: [2, 3, 4], string: "val=2" });
      assert.equal(emittedSync.length, 1);
      assert.equal(stateEmits, 1);
      section.syncController.dispose();
    } finally {
      dom.restore();
    }
  });

  it("view-layers clamps opacity, validates window range, and revokes blobUrl even when addVolumeFromUrl throws", async () => {
    const dom = installMiniDom();
    try {
      const nv = makeFakeNv();
      nv.volumes.push({ id: "v0", name: "t1.nii.gz", colormap: "gray", opacity: 1, cal_min: 0, cal_max: 100 });
      const state = createNiivueViewState("gray");
      state.ready = true;
      const revoked: string[] = [];

      const visBtn = new MiniElement("button") as unknown as HTMLButtonElement;
      const opacityInput = new MiniElement("input") as unknown as HTMLInputElement;
      const minInput = new MiniElement("input") as unknown as HTMLInputElement;
      const maxInput = new MiniElement("input") as unknown as HTMLInputElement;
      const layerSelect = new MiniElement("select") as unknown as HTMLSelectElement;
      const bannerEl = new MiniElement("div") as unknown as HTMLDivElement;

      const controls = createLayerControls({
        nv: nv as never,
        spec: { volumes: [{ path: "t1.nii.gz" }] },
        io: {},
        dom: { bannerEl, visBtn, opacityInput, minInput, maxInput, layerSelect },
        state,
        layerResolver: {
          resolveLayer: async () => ({ url: "blob:overlay-1", blobUrl: "blob:overlay-1", name: "stat.nii.gz" }),
          revokeUrl: (u) => revoked.push(u),
        },
        getLastClustersVolumeId: () => undefined,
        resetClustersUi: () => {},
        updateAnalysisVisibility: () => {},
        refreshRoiStatsPanel: () => {},
        refreshTimeSeriesPanel: () => {},
        emitStateChange: () => {},
      });

      controls.syncLayerControls();
      assert.equal(layerSelect.hidden, true);
      assert.equal(visBtn.hidden, true);

      controls.setOpacity(1.5);
      assert.equal(opacityInput.value, "1");
      controls.setOpacity(-0.2);
      assert.equal(opacityInput.value, "0");
      assert.equal(visBtn.textContent, "Show");

      // Invalid window ranges (min >= max or NaN) are ignored.
      controls.setWindowRange(50, 50);
      assert.equal(nv.volumes[0]!.cal_min, 0);
      controls.setWindowRange(10, 90);
      assert.equal(nv.volumes[0]!.cal_min, 10);
      assert.equal(nv.volumes[0]!.cal_max, 90);

      // Force addVolumeFromUrl failure -> blobUrl MUST still be revoked in finally.
      nv.addVolumeFromUrl = async () => {
        throw new Error("corrupt nifti");
      };
      await assert.rejects(() => controls.addOverlay({ path: "stat.nii.gz" }), /corrupt nifti/);
      assert.deepEqual(revoked, ["blob:overlay-1"]);

      // Disposal during resolveLayer must bail before calling addVolumeFromUrl while still revoking blobUrl.
      revoked.length = 0;
      let calledAfterDispose = false;
      nv.addVolumeFromUrl = async () => {
        calledAfterDispose = true;
      };
      const disposingControls = createLayerControls({
        nv: nv as never,
        spec: { volumes: [{ path: "t1.nii.gz" }] },
        io: {},
        dom: { bannerEl, visBtn, opacityInput, minInput, maxInput, layerSelect },
        state,
        layerResolver: {
          resolveLayer: async () => {
            state.disposed = true;
            return { url: "blob:disposed-1", blobUrl: "blob:disposed-1", name: "late.nii.gz" };
          },
          revokeUrl: (u) => revoked.push(u),
        },
        getLastClustersVolumeId: () => undefined,
        resetClustersUi: () => {},
        updateAnalysisVisibility: () => {},
        refreshRoiStatsPanel: () => {},
        refreshTimeSeriesPanel: () => {},
        emitStateChange: () => {},
      });
      await disposingControls.addOverlay({ path: "late.nii.gz" });
      assert.equal(calledAfterDispose, false, "must not call addVolumeFromUrl after viewer disposal");
      assert.deepEqual(revoked, ["blob:disposed-1"]);
    } finally {
      dom.restore();
    }
  });

  it("view-scene preserves existing scene and revokes volume blobs if mesh pre-resolution fails, and applies negative thresholds on success", async () => {
    const dom = installMiniDom();
    try {
      const nv = makeFakeNv();
      nv.volumes.push({ id: "orig", name: "orig.nii.gz" });
      const state = createNiivueViewState("gray");
      state.ready = true;
      const revoked: string[] = [];
      let failMeshes = true;

      const bookmarkJson = JSON.stringify({
        schemaVersion: 1,
        sliceType: "axial",
        volumes: [
          {
            path: "stat.nii.gz",
            colormap: "hot",
            colormapNegative: "winter",
            cal_min: 2,
            cal_max: 8,
            cal_minNeg: -8,
            cal_maxNeg: -2,
          },
        ],
        meshes: [{ path: "lh.pial" }],
      });

      const scene = createSceneSection({
        nv: nv as never,
        io: {
          readFile: async () => new TextEncoder().encode(bookmarkJson),
        } as unknown as NiivueHostIO,
        dom: {
          bannerEl: new MiniElement("div") as unknown as HTMLDivElement,
          footer: new MiniElement("div") as unknown as HTMLDivElement,
        },
        state,
        layerResolver: {
          resolveLayersBatch: async (layers) => {
            if (layers[0]?.path === "lh.pial" && failMeshes) {
              throw new Error("missing mesh");
            }
            return layers.map((l, i) => ({
              url: `blob:${l.path}:${i}`,
              blobUrl: `blob:${l.path}:${i}`,
              name: l.path ?? "layer",
            }));
          },
          revokeUrl: (u) => revoked.push(u),
        },
        formatFooterReadout: () => "Ready",
        stopCinePlayback: () => {},
        resetFmriQcUi: () => {},
        resetClustersUi: () => {},
        resetSidecars: () => {},
        syncLayerControls: () => {},
        detectDwiSidecarsForBackground: async () => {},
        detectMotionSidecarForBackground: async () => {},
        setSliceType: () => {},
        setFrame4D: () => {},
        applyWorldMM: () => undefined,
        emitStateChange: () => {},
      });

      // Failure during mesh pre-resolution leaves existing scene intact and revokes pre-resolved volume blob.
      await assert.rejects(() => scene.loadSceneBookmark("scene.niivue.json"), /missing mesh/);
      assert.equal(nv.volumes[0]!.id, "orig");
      assert.deepEqual(revoked, ["blob:stat.nii.gz:0"]);

      // Success loads volume + mesh, applies negative thresholds, calls updateGLVolume, and revokes all blobs.
      failMeshes = false;
      revoked.length = 0;
      await scene.loadSceneBookmark("scene.niivue.json");
      assert.equal(nv.volumes[0]!.colormapNegative, "winter");
      assert.equal(nv.volumes[0]!.cal_minNeg, -8);
      assert.equal(nv.volumes[0]!.cal_maxNeg, -2);
      assert.ok(nv.calls.includes("updateGLVolume"));
      assert.deepEqual(revoked, ["blob:stat.nii.gz:0", "blob:lh.pial:0"]);
    } finally {
      dom.restore();
    }
  });

  it("view-init routes mesh files in spec.volumes to loadMeshes with RENDER sliceType and revokes blob URLs", async () => {
    const dom = installMiniDom();
    try {
      const nv = makeFakeNv();
      const state = createNiivueViewState("gray");
      const revoked: string[] = [];
      const footer = new MiniElement("div") as unknown as HTMLDivElement;
      const bannerEl = new MiniElement("div") as unknown as HTMLDivElement;
      const sliceSelect = new MiniElement("select") as unknown as HTMLSelectElement;
      const canvas = new MiniElement("canvas") as unknown as HTMLCanvasElement;

      await runNiivueInit({
        nv: nv as never,
        spec: { volumes: [{ path: "cortex.gii" }] },
        dom: { canvas, sliceSelect, bannerEl, footer },
        state,
        layerResolver: {
          resolveLayersBatch: async (layers) =>
            layers.map((l) => ({ url: `blob:${l.path}`, blobUrl: `blob:${l.path}`, name: l.path ?? "mesh" })),
          revokeUrl: (u) => revoked.push(u),
        },
        syncLayerControls: () => {},
        detectDwiSidecarsForBackground: async () => {},
        detectMotionSidecarForBackground: async () => {},
        emitStateChange: () => {},
      });

      assert.equal(state.ready, true);
      assert.equal(state.currentSliceType, SLICE_TYPE.RENDER);
      assert.equal(sliceSelect.value, "render");
      assert.equal(nv.meshes.length, 1);
      assert.equal(nv.volumes.length, 0);
      assert.deepEqual(revoked, ["blob:cortex.gii"]);
      assert.equal(footer.textContent, "Ready (1 mesh)");
    } finally {
      dom.restore();
    }
  });
});
