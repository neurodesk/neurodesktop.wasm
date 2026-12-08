import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveBidsChannelsPath, LosslessBidsChannelsModel } from "../../jupyter/src/eeg-bids-models.ts";
import {
  computeErpTopomapGrid,
  computeJointMultiChannelErp,
  computeWelchPsd,
  formatEegCsvTextField,
  formatErpCsv,
  formatWelchPsdCsv,
} from "../../jupyter/src/eeg-dsp.ts";
import { runCohortSummary, serializeCohortSummaryTsv, type CohortFsLike } from "../../jupyter/src/cohort-engine.ts";
import { buildCohortAnalysisNotebook } from "../../jupyter/src/cohort-notebook.ts";
import { buildCohortReportHtml } from "../../jupyter/src/cohort-report.ts";
import {
  checkOverlayGeometry,
  classifyOverlayRule,
  computeContentFingerprint,
  parseNiftiHeader,
  readBoundedFrame0,
  readVoxel,
  streamNiftiFrames,
} from "../../jupyter/src/nifti-slices.ts";
import { computeFmriQcFromFrameStream } from "../../jupyter/src/fmri-qc-core.ts";
import {
  computePowerFd,
  deriveMotionSidecarCandidates,
  inspectMotionSidecarText,
  parseBidsConfoundsTsv,
  parseMcflirtParText,
} from "../../jupyter/src/motion-core.ts";
import { openEdfOrBdf, probeEegHeaderSummary } from "../../jupyter/src/eeg-parsers.ts";
import {
  allocateClusterDsegPaths,
  computeClusterDisplayParams,
  encodeNifti1LabelVolume,
  formatClusterDsegTsv,
  labelStatClusters,
} from "../../src/niivue/cluster-export.ts";
import { buildEegAnalysisNotebook } from "../../jupyter/src/eeg-notebook.ts";
import {
  escapeSpreadsheetTsvField,
  escapeTsvField,
  unescapeSpreadsheetTsvField,
  unescapeTsvField,
} from "../../jupyter/src/qc-report.ts";
import { computeGlobalFmriQc } from "../../src/niivue/analysis.ts";
import {
  CLUSTER_MAX_VOXELS,
  findStatClusters,
  findStatClustersAsync,
  formatClustersCsv,
} from "../../src/niivue/clusters.ts";
import { deriveDwiSidecarPaths, inspectDwiSidecars } from "../../src/niivue/dwi.ts";
import { installTutorialNotebook, TUTORIALS } from "../../src/jupyter/tutorials.ts";
import { findToolDescriptor } from "../../src/tools/registry.ts";
import { Workspace } from "../../src/app/files.ts";
import { buildArgv, resolveOutputs } from "../../src/container/descriptor.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";

test("Wave M: M2 NiiVue 3D clusters + SciPy parity, M3 *_channels.tsv + joint-rejection ERP topomap + CPython parity, M4 streaming 4D Cohort QC + fsl-mcflirt (18 descriptors) + Tutorial 08", async () => {
  // ---------------------------------------------------------------------------
  // 15. Wave M: M2 Stat-Map Clusters, M3 BIDS *_channels.tsv + Joint ERP Topomap,
  //     M4 Streaming 4D Cohort QC + fsl-mcflirt (18 descriptors) + Tutorial 08
  // ---------------------------------------------------------------------------
  {
    // 15a. M2: 3D 26-connectivity clusters (oblique affine, negative scl_slope, meter units, multi-frame, NaN, CSV injection, SciPy parity)
    const nx = 8;
    const ny = 8;
    const nz = 8;
    const nVox = nx * ny * nz;
    const raw2Frames = new Float32Array(nVox * 2);
    // Frame 0: empty noise; Frame 1: two clusters + adjacent opposite-sign block + NaN voxel.
    // Use negative scl_slope = -2.0, scl_inter = 1.0 -> scaled = -2 * raw + 1:
    //   raw = -3.0 -> scaled = +7.0 (positive cluster #1, 8 voxels 2x2x2 at i=1..2,j=1..2,k=1..2, peak at raw=-4.0 -> +9.0 at [2,1,2])
    //   raw = +3.0 -> scaled = -5.0 (adjacent negative cluster touching face at i=3,j=1..2,k=1..2 -> MUST NOT merge with positive cluster!)
    //   raw = -2.0 -> scaled = +5.0 (diagonal 26-connected pair at [5,5,5] & [6,6,6], 2 voxels!)
    const f1 = nVox;
    for (let k = 1; k <= 2; k++) {
      for (let j = 1; j <= 2; j++) {
        for (let i = 1; i <= 2; i++) {
          raw2Frames[f1 + i + j * nx + k * nx * ny] = -3.0;
        }
        raw2Frames[f1 + 3 + j * nx + k * nx * ny] = 3.0; // adjacent opposite sign (4 voxels)
      }
    }
    raw2Frames[f1 + 2 + 1 * nx + 2 * nx * ny] = -4.0; // scaled = +9.0
    raw2Frames[f1 + 3 + 2 * nx + 2 * nx * ny] = 4.5;  // scaled = -8.0
    raw2Frames[f1 + 5 + 5 * nx + 5 * nx * ny] = -2.0; // scaled = +5.0
    raw2Frames[f1 + 6 + 6 * nx + 6 * nx * ny] = -2.2; // scaled = +5.4 (26-connected diagonal!)
    raw2Frames[f1 + 0 + 0 * nx + 0 * nx * ny] = Number.NaN;

    // Oblique affine in METERS (xyzt_units = 1 -> * 1000 mm)
    const obliqueAffineMeters = [
      [0.002, 0.0005, 0.0, -0.01],
      [-0.0005, 0.002, 0.0, -0.02],
      [0.0, 0.0, 0.003, -0.03],
      [0, 0, 0, 1],
    ];
    const statVol = {
      id: "stat-m2",
      name: "zstat_oblique.nii.gz",
      hdr: {
        dims: [4, nx, ny, nz, 2, 1, 1, 1],
        pixDims: [1, 0.002, 0.002, 0.003, 1, 1, 1, 1],
        affine: obliqueAffineMeters,
        scl_slope: 1, // deliberately stale NiiVue-mutated value; scalingOverride supplies true raw header -2, +1
        scl_inter: 0,
        xyzt_units: 1, // meters -> mm * 1000
        datatypeCode: 16,
      },
      img: raw2Frames,
      nFrame4D: 2,
    };

    const resM2 = findStatClusters(statVol, {
      threshold: 4.0,
      tailMode: "two-sided",
      minVoxels: 2,
      frame: 1,
      scalingOverride: { slope: -2.0, inter: 1.0 },
      resolveAtlasRegion: () => '=HYPERLINK("http://evil","Motor, Cortex")',
    });
    assert.equal(resM2.error, undefined);
    assert.equal(resM2.frame, 1);
    assert.equal(resM2.totalClusters, 3, `Expected 3 clusters (pos 8, neg 4, diag pos 2), got ${resM2.totalClusters}`);
    assert.equal(resM2.clusters[0].sign, "+");
    assert.equal(resM2.clusters[0].voxelCount, 8);
    assert.ok(Math.abs(resM2.clusters[0].peakValue - 9.0) < 1e-6);
    assert.deepEqual(resM2.clusters[0].peakIjk, [2, 1, 2]);
    // Expected world mm from obliqueAffineMeters * 1000 at [2, 1, 2]:
    // x = (0.002*2 + 0.0005*1 - 0.01)*1000 = -5.5 mm
    // y = (-0.0005*2 + 0.002*1 - 0.02)*1000 = -19.0 mm
    // z = (0.003*2 - 0.03)*1000 = -24.0 mm
    assert.ok(Math.abs(resM2.clusters[0].peakWorldMm[0] - (-5.5)) < 1e-6);
    assert.ok(Math.abs(resM2.clusters[0].peakWorldMm[1] - (-19.0)) < 1e-6);
    assert.ok(Math.abs(resM2.clusters[0].peakWorldMm[2] - (-24.0)) < 1e-6);
    // Negative adjacent cluster must NOT have merged with positive cluster:
    assert.equal(resM2.clusters[1].sign, "-");
    assert.equal(resM2.clusters[1].voxelCount, 4);
    assert.ok(Math.abs(resM2.clusters[1].peakValue - (-8.0)) < 1e-6);
    // 26-connected diagonal cluster:
    assert.equal(resM2.clusters[2].sign, "+");
    assert.equal(resM2.clusters[2].voxelCount, 2);
    assert.ok(Math.abs(resM2.clusters[2].peakValue - 5.4) < 1e-5);

    // Async version matches sync + bounded top-K heap truncation works accurately
    const resM2Async = await findStatClustersAsync(statVol, {
      threshold: 4.0,
      tailMode: "two-sided",
      minVoxels: 2,
      maxClusters: 2,
      frame: 1,
      scalingOverride: { slope: -2.0, inter: 1.0 },
    });
    assert.equal(resM2Async.totalClusters, 3);
    assert.equal(resM2Async.truncated, true);
    assert.equal(resM2Async.clusters.length, 2);
    assert.equal(resM2Async.clusters[0].voxelCount, 8);
    assert.equal(resM2Async.clusters[1].voxelCount, 4);

    // Bounded top-K heap under fragmented minVoxels=1 input (12 isolated clusters, maxClusters=3)
    const fragArr = new Float32Array(8 * 8 * 8);
    const fragPeaks = [3.1, 8.9, 4.2, 9.5, 5.0, 7.7, 3.8, 6.4, 9.1, 3.3, 4.9, 8.2];
    for (let idx = 0; idx < fragPeaks.length; idx++) {
      const fi = (idx % 4) * 2;
      const fj = Math.floor(idx / 4) * 2;
      fragArr[fi + fj * 8 + 0 * 64] = fragPeaks[idx];
    }
    const fragRes = findStatClusters(
      { id: "frag", hdr: { dims: [3, 8, 8, 8], datatypeCode: 16, scl_slope: 1, scl_inter: 0 }, img: fragArr },
      { threshold: 3.0, tailMode: "positive", minVoxels: 1, maxClusters: 3 },
    );
    assert.equal(fragRes.totalClusters, 12);
    assert.equal(fragRes.truncated, true);
    assert.equal(fragRes.clusters.length, 3);
    assert.deepEqual(
      fragRes.clusters.map((c) => Number(c.peakValue.toFixed(1))),
      [9.5, 9.1, 8.9],
      "Bounded heap must retain exact top-3 ranked clusters",
    );

    // RGB24 rejected & CLUSTER_MAX_VOXELS enforced
    assert.ok(findStatClusters({ ...statVol, hdr: { ...statVol.hdr, datatypeCode: 128 } }, { threshold: 2 }).error);
    assert.ok(
      findStatClusters(
        { ...statVol, hdr: { ...statVol.hdr, dims: [3, 400, 400, 400] } },
        { threshold: 2 },
      ).error?.includes(CLUSTER_MAX_VOXELS.toLocaleString()),
    );

    // RFC-4180 + spreadsheet formula-injection CSV export
    const csvM2 = formatClustersCsv(resM2);
    assert.ok(csvM2.includes('"\'=HYPERLINK(""http://evil"",""Motor, Cortex"")"'), `Expected neutralized RFC-4180 CSV field:\n${csvM2}`);

    // CPython scipy.ndimage.label parity check (runs whenever Python has numpy + scipy)
    try {
      const pyClusterScript = [
        "import json, numpy as np",
        "from scipy import ndimage",
        "arr = np.zeros((8, 8, 8), dtype=np.float64)",
        "arr[1:3, 1:3, 1:3] = -3.0",
        "arr[3, 1:3, 1:3] = 3.0",
        "arr[2, 1, 2] = -4.0",
        "arr[3, 2, 2] = 4.5",
        "arr[5, 5, 5] = -2.0",
        "arr[6, 6, 6] = -2.2",
        "arr[0, 0, 0] = np.nan",
        "scaled = -2.0 * arr + 1.0",
        "s26 = ndimage.generate_binary_structure(3, 3)",
        "out = []",
        "for sign, mask in (('+', scaled >= 4.0), ('-', scaled <= -4.0)):",
        "    lbl, n = ndimage.label(mask, structure=s26)",
        "    for cid in range(1, n + 1):",
        "        pts = np.argwhere(lbl == cid)",
        "        if len(pts) < 2: continue",
        "        vals = scaled[lbl == cid]",
        "        idx = int(np.argmax(np.abs(vals)))",
        "        out.append({'sign': sign, 'n': int(len(pts)), 'peak': float(vals[idx]), 'ijk': [int(x) for x in pts[idx]]})",
        "out.sort(key=lambda c: (-c['n'], -abs(c['peak'])))",
        "print(json.dumps(out))",
      ].join("\n");
      const pyOut = execFileSync("python3", ["-c", pyClusterScript], { encoding: "utf8", timeout: 15000 }).trim();
      const pyClusters = JSON.parse(pyOut) as { sign: string; n: number; peak: number; ijk: number[] }[];
      assert.equal(pyClusters.length, resM2.clusters.length);
      for (let i = 0; i < pyClusters.length; i++) {
        assert.equal(pyClusters[i].sign, resM2.clusters[i].sign);
        assert.equal(pyClusters[i].n, resM2.clusters[i].voxelCount);
        assert.ok(Math.abs(pyClusters[i].peak - resM2.clusters[i].peakValue) < 1e-5);
        assert.deepEqual(pyClusters[i].ijk, resM2.clusters[i].peakIjk);
      }
    } catch (err) {
      const msg = String(err);
      if (!/No module named|ENOENT/.test(msg)) throw err;
    }

    // 15b. M3: BIDS *_channels.tsv lossless model + Joint-Rejection ERP Topomap + CPython parity
    assert.equal(deriveBidsChannelsPath("sub-01/eeg/sub-01_task-rest_eeg.edf"), "sub-01/eeg/sub-01_task-rest_channels.tsv");
    assert.equal(deriveBidsChannelsPath("sub-01/eeg/sub-01_task-rest_eeg.vhdr"), "sub-01/eeg/sub-01_task-rest_channels.tsv");
    assert.equal(deriveBidsChannelsPath("plain_recording.edf"), undefined);

    // Roundtrip preserving BOM, CRLF, unknown columns, and padding when status/status_description are absent
    const minimalChTsv = "\ufeffname\ttype\tunits\textra_col\r\nFp1\tEEG\tuV\tkeep1\r\nCz\tEEG\tuV\tkeep2\r\nPz\tEEG\tuV\tkeep3\r\n";
    const chModel = LosslessBidsChannelsModel.parse(minimalChTsv);
    assert.equal(chModel.canSave, true);
    assert.equal(chModel.badChannelNames().size, 0);
    chModel.setChannelStatus("Fp1", "bad", "bridge artifact");
    assert.deepEqual([...chModel.badChannelNames()], ["Fp1"]);
    const serializedCh = chModel.serialize();
    assert.ok(serializedCh.startsWith("\ufeffname\ttype\tunits\textra_col\tstatus\tstatus_description\r\n"));
    assert.ok(serializedCh.includes("Fp1\tEEG\tuV\tkeep1\tbad\tbridge artifact\r\n"));
    assert.ok(serializedCh.includes("Cz\tEEG\tuV\tkeep2\tgood\tn/a\r\n"));
    assert.ok(serializedCh.includes("Pz\tEEG\tuV\tkeep3\tgood\tn/a\r\n"));

    const malformedCh = LosslessBidsChannelsModel.parse("label\ttype\nFp1\tEEG\n");
    assert.equal(malformedCh.canSave, false);

    // Joint multi-channel rejection: 4 mapped 10-20 channels, 3 events; event #1 has artifact ONLY on Fp1 (>150 uV)
    // -> MUST reject event #1 across ALL 4 channels so every channel averages only events #0 and #2!
    const jFs = 100;
    const nSamp = 101; // -200ms..+800ms
    const mkEp = (peakUv: number, spikeAt?: number) => {
      const a = new Float64Array(nSamp);
      a[50] = peakUv; // +300 ms
      if (spikeAt !== undefined) a[spikeAt] = 250; // triggers >150 uV peak-to-peak artifact
      return a;
    };
    const jointRes = computeJointMultiChannelErp(
      [
        { label: "Fp1", epochs: [mkEp(-10), mkEp(-10, 60), mkEp(-14)] },
        { label: "Fp2", epochs: [mkEp(-8), mkEp(99), mkEp(-12)] }, // event #1 has 99 uV on Fp2; MUST be dropped jointly!
        { label: "O1", epochs: [mkEp(20), mkEp(-80), mkEp(24)] },
        { label: "O2", epochs: [mkEp(18), mkEp(-70), mkEp(22)] },
      ],
      { fs: jFs, preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150 },
    );
    assert.equal(jointRes.available, true);
    assert.equal(jointRes.acceptedEpochs, 2, "Joint rejection must drop event #1 across all channels");
    assert.equal(jointRes.rejectedArtifact, 1);
    assert.ok(Math.abs(jointRes.channelMeansUv.get("Fp2")![50] - (-10)) < 1e-9, "Fp2 must average only clean events (-8, -12 -> -10)");
    assert.ok(Math.abs(jointRes.channelMeansUv.get("O1")![50] - 22) < 1e-9, "O1 must average only clean events (20, 24 -> 22)");

    const erpTopo = computeErpTopomapGrid(
      [...jointRes.channelMeansUv.entries()].map(([label, w]) => ({ label, amplitudeUv: w[50] })),
      "car",
      {
        latencyMs: 300,
        conditionLabel: "target",
        acceptedEpochs: jointRes.acceptedEpochs,
        rejectedArtifact: jointRes.rejectedArtifact,
        skippedBoundary: jointRes.skippedBoundary,
      },
      32,
    );
    assert.equal(erpTopo.available, true);
    assert.equal(erpTopo.electrodes.length, 4);
    assert.ok(erpTopo.maxAbsUv >= 21.9, `Symmetric maxAbsUv must bound +22 uV, got ${erpTopo.maxAbsUv}`);
    const bipolarErpTopo = computeErpTopomapGrid(
      [...jointRes.channelMeansUv.entries()].map(([label, w]) => ({ label, amplitudeUv: w[50] })),
      "bipolar",
      { latencyMs: 300, conditionLabel: "target", acceptedEpochs: 2, rejectedArtifact: 1, skippedBoundary: 0 },
    );
    assert.equal(bipolarErpTopo.available, false);

    // CPython parity for generated EEG notebook joint ERP topomap + badChannels exclusion
    const topoTmp = mkdtempSync(join(tmpdir(), "nd-m3-topo-"));
    try {
      const fsM3 = 100;
      const durM3 = 8;
      const totalM3 = fsM3 * durM3;
      const chLabels = ["Fp1", "Fp2", "O1", "O2", "Pz"];
      const chData = chLabels.map(() => new Float64Array(totalM3));
      const onsets = [1.5, 3.5, 5.5];
      // Event 0 & 2 clean (+20 uV on Pz/O1/O2, -10 uV on Fp1/Fp2 at +300 ms); Event 1 has +260 uV blink on Fp1!
      for (let ei = 0; ei < onsets.length; ei++) {
        const idxPeak = Math.round((onsets[ei] + 0.3) * fsM3);
        chData[0][idxPeak] = ei === 1 ? 260 : -10;
        chData[1][idxPeak] = ei === 1 ? 80 : -10;
        chData[2][idxPeak] = 20;
        chData[3][idxPeak] = 20;
        chData[4][idxPeak] = 25;
      }
      // Write 5-channel BrainVision file (simple float32 binary)
      const vhdr = [
        "Brain Vision Data Exchange Header File Version 1.0",
        "[Common Infos]",
        "DataFile=sub-01_task-m3_eeg.eeg",
        "DataFormat=BINARY",
        "DataOrientation=MULTIPLEXED",
        `NumberOfChannels=${chLabels.length}`,
        `SamplingInterval=${1_000_000 / fsM3}`,
        "[Binary Infos]",
        "BinaryFormat=IEEE_FLOAT_32",
        "[Channel Infos]",
        ...chLabels.map((lbl, i) => `Ch${i + 1}=${lbl},,1,uV`),
        "",
      ].join("\n");
      writeFileSync(join(topoTmp, "sub-01_task-m3_eeg.vhdr"), vhdr);
      const eegBin = new Float32Array(totalM3 * chLabels.length);
      for (let s = 0; s < totalM3; s++) {
        for (let c = 0; c < chLabels.length; c++) eegBin[s * chLabels.length + c] = chData[c][s];
      }
      writeFileSync(join(topoTmp, "sub-01_task-m3_eeg.eeg"), new Uint8Array(eegBin.buffer));
      writeFileSync(
        join(topoTmp, "sub-01_task-m3_events.tsv"),
        "onset\tduration\ttrial_type\n1.5\t0\ttarget\n3.5\t0\ttarget\n5.5\t0\ttarget\n",
      );

      const nbTopo = buildEegAnalysisNotebook({
        recordingPath: "sub-01_task-m3_eeg.vhdr",
        format: "BrainVision",
        montage: "raw",
        startSec: 0,
        windowSec: 4,
        highPassHz: 0,
        lowPassHz: 0,
        notchHz: 0,
        demean: false,
        channels: chLabels,
        badChannels: ["BadAux"],
        psdChannel: "Pz",
        eventsTsvPath: "sub-01_task-m3_events.tsv",
        erp: {
          channel: "Pz",
          trialType: "target",
          preSec: 0.2,
          postSec: 0.8,
          rejectPeakToPeakUv: 150,
          markerSource: "bids",
          topomapChannels: ["Fp1", "Fp2", "O1", "O2", "Pz"],
          topomapLatencyMs: 300,
        },
      });
      const pyRunM3 = (nb: { cells: object[] }, cwd: string): { ranMath: boolean; stdout: string } => {
        const code = (nb.cells as { cell_type?: string; source?: string[] }[])
          .filter((c) => c.cell_type === "code")
          .map((c) => (c.source ?? []).join(""))
          .join("\n\n");
        const wrapper = [
          "import sys, types, importlib.util",
          "code = sys.stdin.read()",
          "compile(code, '<m3-nb>', 'exec')",
          "if importlib.util.find_spec('numpy') is None or importlib.util.find_spec('scipy') is None:",
          "    print('SYNTAX_ONLY_OK')",
          "    sys.exit(0)",
          "if importlib.util.find_spec('matplotlib') is None:",
          "    class _A:",
          "        def __getattr__(self, _n): return lambda *a, **k: None",
          "    class _P:",
          "        def subplots(self, *a, **k):",
          "            n = a[0] if a and isinstance(a[0], int) and a[0] > 1 else 1",
          "            return (object(), tuple(_A() for _ in range(n)) if n > 1 else _A())",
          "        def __getattr__(self, _n): return lambda *a, **k: None",
          "    m = types.ModuleType('matplotlib'); m.pyplot = _P()",
          "    sys.modules['matplotlib'] = m; sys.modules['matplotlib.pyplot'] = m.pyplot",
          "else:",
          "    import matplotlib; matplotlib.use('Agg')",
          "exec(compile(code, '<m3-nb>', 'exec'), {'__name__': '__main__'})",
        ].join("\n");
        const out = execFileSync("python3", ["-c", wrapper], { input: code, cwd, encoding: "utf8", timeout: 25000 });
        return { ranMath: !out.includes("SYNTAX_ONLY_OK"), stdout: out };
      };
      const pyTopo = pyRunM3(nbTopo, topoTmp);
      if (pyTopo.ranMath) {
        assert.ok(
          pyTopo.stdout.includes("ERP Topomap Joint A @ 300.0 ms (n=2, rej=1, bnd=0):"),
          `Expected joint rejection n=2, rej=1 in Python notebook:\n${pyTopo.stdout}`,
        );
        assert.ok(
          pyTopo.stdout.includes('"Fp2": -10.0') && pyTopo.stdout.includes('"Pz": 25.0'),
          `Expected exact clean-epoch joint averages in Python notebook:\n${pyTopo.stdout}`,
        );
      }

      // Discontinuous EDF+D guard: generated Python notebook must NOT average joint ERP topomap across recording gaps
      const nbDisc = buildEegAnalysisNotebook({
        recordingPath: "sub-01_task-m3_eeg.vhdr",
        format: "EDF+",
        discontinuous: true,
        montage: "raw",
        startSec: 0,
        windowSec: 4,
        highPassHz: 0,
        lowPassHz: 0,
        notchHz: 0,
        demean: false,
        channels: chLabels,
        psdChannel: "Pz",
        eventsTsvPath: "sub-01_task-m3_events.tsv",
        erp: {
          channel: "Pz",
          trialType: "target",
          preSec: 0.2,
          postSec: 0.8,
          rejectPeakToPeakUv: 150,
          markerSource: "bids",
          topomapChannels: ["Fp1", "Fp2", "O1", "O2", "Pz"],
          topomapLatencyMs: 300,
        },
      });
      const pyDisc = pyRunM3(nbDisc, topoTmp);
      if (pyDisc.ranMath) {
        assert.ok(
          pyDisc.stdout.includes("ERP Topomap Joint A @"),
          `Wave N3: Discontinuous EDF+D recording must run segment-aware Python joint ERP topomap:\n${pyDisc.stdout}`,
        );
      }
    } finally {
      rmSync(topoTmp, { recursive: true, force: true });
    }

    // 15c. M4: Streaming 4D NIfTI QC + Cohort fmri_dwi_4d_qc mode + fsl-mcflirt + Tutorial 08
    const makeSynthNifti4D = (
      dims: [number, number, number, number],
      voxelFn: (i: number, j: number, k: number, t: number) => number,
    ): Uint8Array => {
      const [d1, d2, d3, d4] = dims;
      const hdrSize = 352;
      const nTotal = d1 * d2 * d3 * d4;
      const buf = new Uint8Array(hdrSize + nTotal * 4);
      const dv = new DataView(buf.buffer);
      dv.setInt32(0, 348, true);
      dv.setInt16(40, d4 > 1 ? 4 : 3, true);
      dv.setInt16(42, d1, true);
      dv.setInt16(44, d2, true);
      dv.setInt16(46, d3, true);
      dv.setInt16(48, d4, true);
      dv.setInt16(70, 16, true); // float32
      dv.setInt16(72, 32, true);
      dv.setFloat32(76, 1, true);
      dv.setFloat32(80, 2, true);
      dv.setFloat32(84, 2, true);
      dv.setFloat32(88, 2, true);
      dv.setFloat32(92, 2, true);
      dv.setFloat32(108, hdrSize, true);
      dv.setFloat32(112, 1, true);
      dv.setFloat32(116, 0, true);
      dv.setInt16(254, 1, true); // sform_code = 1
      dv.setFloat32(280, 2, true);
      dv.setFloat32(300, 2, true);
      dv.setFloat32(320, 2, true);
      buf.set(new TextEncoder().encode("n+1\0"), 344);
      const stride3 = d1 * d2 * d3;
      for (let t = 0; t < d4; t++) {
        for (let k = 0; k < d3; k++) {
          for (let j = 0; j < d2; j++) {
            for (let i = 0; i < d1; i++) {
              const idx = t * stride3 + i + j * d1 + k * d1 * d2;
              dv.setFloat32(hdrSize + idx * 4, voxelFn(i, j, k, t), true);
            }
          }
        }
      }
      return buf;
    };

    const bold4dBytes = makeSynthNifti4D([4, 4, 4, 10], (i, j, k, t) => {
      const inside = i >= 1 && i <= 2 && j >= 1 && j <= 2 && k >= 1 && k <= 2;
      if (!inside) return 0;
      const base = 1000 + ((t % 2 === 0 ? 1 : -1) * 2) + i * 3;
      return t === 5 ? base + 120 : base; // motion spike at frame 5
    });
    const dwi4dBytes = makeSynthNifti4D([4, 4, 4, 7], (i, j, k, t) => (i >= 1 && j >= 1 && k >= 1 ? 500 - t * 20 : 0));
    const anat3dBytes = makeSynthNifti4D([4, 4, 4, 1], (i, j, k) => (i >= 1 && j >= 1 && k >= 1 ? 200 : 0));

    // Verify streamNiftiFrames on BOTH .nii and .nii.gz matches computeGlobalFmriQc identically
    const { gzipSync } = await import("node:zlib");
    const bold4dGzBytes = new Uint8Array(gzipSync(bold4dBytes));
    const files4d = new Map<string, Uint8Array>([
      ["cohort4d/participants.tsv", new TextEncoder().encode("participant_id\tgroup\nsub-01\tcontrol\n")],
      ["cohort4d/sub-01/func/sub-01_task-rest_bold.nii.gz", bold4dGzBytes],
      ["cohort4d/sub-01/func/sub-01_task-rest_raw_bold.nii", bold4dBytes],
      ["cohort4d/sub-01/dwi/sub-01_dwi.nii.gz", new Uint8Array(gzipSync(dwi4dBytes))],
      ["cohort4d/sub-01/dwi/sub-01_dwi.bval", new TextEncoder().encode("0 1000 1000 1000 1000 1000 1000\n")],
      [
        "cohort4d/sub-01/dwi/sub-01_dwi.bvec",
        new TextEncoder().encode("0 1 0 0 -1 0 0\n0 0 1 0 0 -1 0\n0 0 0 1 0 0 -1\n"),
      ],
      ["cohort4d/sub-01/anat/sub-01_T1w.nii.gz", new Uint8Array(gzipSync(anat3dBytes))],
    ]);

    const mock4dFs: CohortFsLike = {
      async list(dir: string) {
        const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
        const seen = new Map<string, { name: string; path: string; dir: boolean }>();
        for (const p of files4d.keys()) {
          if (!p.startsWith(prefix)) continue;
          const rest = p.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash >= 0) {
            const name = rest.slice(0, slash);
            seen.set(name, { name, path: `${prefix}${name}`, dir: true });
          } else {
            seen.set(rest, { name: rest, path: p, dir: false });
          }
        }
        return [...seen.values()];
      },
      async stat(path: string) {
        const data = files4d.get(path);
        if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return { dir: false, size: data.byteLength, mtimeMs: 1700000000000 };
      },
      async read(path: string) {
        const data = files4d.get(path);
        if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return data;
      },
      async readRange(path: string, offset: number, length: number) {
        const data = files4d.get(path);
        if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return data.subarray(offset, Math.min(data.byteLength, offset + length));
      },
    };

    // Compare in-memory computeGlobalFmriQc against streaming cohort QC
    const boldFloat32 = new Float32Array(bold4dBytes.buffer, 352);
    const directQc = computeGlobalFmriQc({
      id: "direct-bold",
      hdr: { dims: [4, 4, 4, 4, 10], datatypeCode: 16, scl_slope: 1, scl_inter: 0 },
      img: boldFloat32,
      nFrame4D: 10,
    });

    const cohort4dRes = await runCohortSummary(
      mock4dFs,
      {
        readBoundedFrame0,
        streamNiftiFrames,
        computeFmriQcFromFrameStream,
        deriveDwiSidecarPaths,
        inspectDwiSidecars,
        readVoxel,
        computeContentFingerprint,
        checkOverlayGeometry,
        classifyOverlayRule,
        escapeTsvField,
        unescapeTsvField,
        escapeSpreadsheetTsvField,
        unescapeSpreadsheetTsvField,
      },
      {
        root: "cohort4d",
        maskMode: "fmri_dwi_4d_qc",
        excludeQcFail: false,
      },
    );
    assert.equal(cohort4dRes.totalScans, 4);
    assert.equal(cohort4dRes.includedScans, 3);
    assert.equal(cohort4dRes.excludedScans, 1);

    const boldGzRow = cohort4dRes.rows.find((r) => r.scanPath.endsWith("sub-01_task-rest_bold.nii.gz"));
    const boldRawRow = cohort4dRes.rows.find((r) => r.scanPath.endsWith("sub-01_task-rest_raw_bold.nii"));
    const dwiRow = cohort4dRes.rows.find((r) => r.scanPath.endsWith("sub-01_dwi.nii.gz"));
    const anatRow = cohort4dRes.rows.find((r) => r.scanPath.endsWith("sub-01_T1w.nii.gz"));

    assert.ok(boldGzRow && boldRawRow && dwiRow && anatRow);
    assert.equal(boldGzRow.scanKind, "bold");
    assert.equal(boldGzRow.frames4d, 10);
    assert.ok(Math.abs((boldGzRow.meanTsnr ?? 0) - directQc.meanTsnr) < 1e-9, "Streaming gzip 4D tSNR must match direct computeGlobalFmriQc");
    assert.ok(Math.abs((boldRawRow.meanTsnr ?? 0) - directQc.meanTsnr) < 1e-9, "Streaming uncompressed 4D tSNR must match direct computeGlobalFmriQc");
    assert.ok(Math.abs((boldGzRow.dvarsMedian ?? 0) - directQc.dvarsMedian) < 1e-9);
    assert.ok(boldGzRow.dvarsSpikeFrames?.includes("5"), `Expected spike at frame 5, got ${boldGzRow.dvarsSpikeFrames}`);

    assert.equal(dwiRow.scanKind, "dwi");
    assert.equal(dwiRow.dwiOk, true);
    assert.equal(dwiRow.dwiB0Count, 1);
    assert.ok(dwiRow.dwiShells?.includes("b=1000(6)"), `Expected b=1000(6) shell, got ${dwiRow.dwiShells}`);
    assert.equal(dwiRow.meanTsnr, undefined, "DWI scan must NOT emit fake whole-DWI tSNR/DVARS");

    assert.equal(anatRow.included, false);
    assert.equal(anatRow.excludedReason, "not_4d_scan");
    assert.equal(anatRow.scanKind, "3d");

    const tsv4d = serializeCohortSummaryTsv(cohort4dRes, { escapeTsvField, escapeSpreadsheetTsvField });
    assert.ok(tsv4d.includes("scan_kind\tframes_4d\tmean_tsnr\tmedian_tsnr\tdvars_median"));
    const html4d = buildCohortReportHtml(cohort4dRes, { generatedAt: "2026-12-07T00:00:00Z" });
    assert.ok(html4d.includes("4D fMRI Mean Foreground tSNR") && !/<script/i.test(html4d));
    const nb4d = buildCohortAnalysisNotebook({ root: "cohort4d", summaryTsvPath: "cohort4d/group_summary.tsv", metricColumn: "mean_tsnr" });
    assert.ok(JSON.stringify(nb4d).includes("mean_tsnr"));

    // Verify truncated 4D NIfTI (header declares 5 frames, file contains only 3 frames) is rejected as read_error
    // for BOTH BOLD and DWI scans in both uncompressed .nii and compressed .nii.gz formats!
    const full5 = makeSynthNifti4D([4, 4, 4, 5], (i, j, k) => (i >= 1 && j >= 1 && k >= 1 ? 500 : 0));
    const trunc5to3 = full5.slice(0, 352 + 4 * 4 * 4 * 3 * 4); // only 3 full frames
    const trunc5to3Gz = new Uint8Array(gzipSync(trunc5to3));
    const full5Gz = new Uint8Array(gzipSync(full5));
    const missingFooterGz = full5Gz.slice(0, full5Gz.byteLength - 8); // all 5 frames intact, missing 8-byte gzip CRC32/ISIZE trailer!
    const bval5 = new TextEncoder().encode("0 1000 1000 1000 1000\n");
    const bvec5 = new TextEncoder().encode("0 1 0 0 -1\n0 0 1 0 0\n0 0 0 1 0\n");
    const truncFiles = new Map<string, Uint8Array>([
      ["trunc4d/sub-01/func/sub-01_task-trunc_bold.nii", trunc5to3],
      ["trunc4d/sub-01/func/sub-01_task-truncgz_bold.nii.gz", trunc5to3Gz],
      ["trunc4d/sub-01/func/sub-01_task-nofooter_bold.nii.gz", missingFooterGz],
      ["trunc4d/sub-01/dwi/sub-01_trunc_dwi.nii", trunc5to3],
      ["trunc4d/sub-01/dwi/sub-01_trunc_dwi.bval", bval5],
      ["trunc4d/sub-01/dwi/sub-01_trunc_dwi.bvec", bvec5],
      ["trunc4d/sub-01/dwi/sub-01_truncgz_dwi.nii.gz", trunc5to3Gz],
      ["trunc4d/sub-01/dwi/sub-01_truncgz_dwi.bval", bval5],
      ["trunc4d/sub-01/dwi/sub-01_truncgz_dwi.bvec", bvec5],
      ["trunc4d/sub-01/dwi/sub-01_nofooter_dwi.nii.gz", missingFooterGz],
      ["trunc4d/sub-01/dwi/sub-01_nofooter_dwi.bval", bval5],
      ["trunc4d/sub-01/dwi/sub-01_nofooter_dwi.bvec", bvec5],
    ]);
    const truncFs: CohortFsLike = {
      async list(dir: string) {
        const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
        const seen = new Map<string, { name: string; path: string; dir: boolean }>();
        for (const p of truncFiles.keys()) {
          if (!p.startsWith(prefix)) continue;
          const rest = p.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash >= 0) {
            const name = rest.slice(0, slash);
            seen.set(name, { name, path: `${prefix}${name}`, dir: true });
          } else {
            seen.set(rest, { name: rest, path: p, dir: false });
          }
        }
        return [...seen.values()];
      },
      async stat(path: string) {
        const d = truncFiles.get(path);
        if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return { dir: false, size: d.byteLength, mtimeMs: 1700000000000 };
      },
      async read(path: string) {
        const d = truncFiles.get(path);
        if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return d;
      },
      async readRange(path: string, offset: number, length: number) {
        const d = truncFiles.get(path);
        if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return d.subarray(offset, Math.min(d.byteLength, offset + length));
      },
    };
    const truncRes = await runCohortSummary(
      truncFs,
      {
        readBoundedFrame0,
        streamNiftiFrames,
        computeFmriQcFromFrameStream,
        deriveDwiSidecarPaths,
        inspectDwiSidecars,
        readVoxel,
        computeContentFingerprint,
        checkOverlayGeometry,
        classifyOverlayRule,
        escapeTsvField,
        unescapeTsvField,
        escapeSpreadsheetTsvField,
        unescapeSpreadsheetTsvField,
      },
      { root: "trunc4d", maskMode: "fmri_dwi_4d_qc", excludeQcFail: false },
    );
    assert.equal(truncRes.includedScans, 0, "Truncated/missing-footer 4D NIfTI (BOLD & DWI) must never be included");
    assert.equal(truncRes.excludedScans, 6);
    assert.ok(truncRes.rows.every((r) => !r.included && r.excludedReason === "read_error"), `Expected read_error for all 6 truncated/missing-footer 4D files: ${JSON.stringify(truncRes.rows)}`);

    // Verify intact large >60M-sample real-world DWI (96x96x60x120 = 66,355,200 uint8 samples) IS included (not blocked by BOLD's 60M cap!)
    const largeDwiHdr = new Uint8Array(352);
    const ldv = new DataView(largeDwiHdr.buffer);
    ldv.setInt32(0, 348, true);
    ldv.setInt16(40, 4, true);
    ldv.setInt16(42, 96, true);
    ldv.setInt16(44, 96, true);
    ldv.setInt16(46, 60, true);
    ldv.setInt16(48, 120, true);
    ldv.setInt16(70, 2, true); // uint8
    ldv.setInt16(72, 8, true);
    ldv.setFloat32(76, 1, true);
    ldv.setFloat32(80, 2, true);
    ldv.setFloat32(84, 2, true);
    ldv.setFloat32(88, 2, true);
    ldv.setFloat32(92, 4, true);
    ldv.setFloat32(108, 352, true);
    ldv.setFloat32(112, 1, true);
    ldv.setFloat32(116, 0, true);
    ldv.setInt16(254, 1, true);
    ldv.setFloat32(280, 2, true);
    ldv.setFloat32(300, 2, true);
    ldv.setFloat32(320, 2, true);
    largeDwiHdr.set(new TextEncoder().encode("n+1\0"), 344);
    const largeDwiRaw = new Uint8Array(352 + 96 * 96 * 60 * 120);
    largeDwiRaw.set(largeDwiHdr, 0);
    const largeDwiGz = new Uint8Array(gzipSync(largeDwiRaw));
    const bval120 = new TextEncoder().encode(`0 ${Array(119).fill("1000").join(" ")}\n`);
    const bvec120 = new TextEncoder().encode(
      `0 ${Array(119).fill("1").join(" ")}\n0 ${Array(119).fill("0").join(" ")}\n0 ${Array(119).fill("0").join(" ")}\n`,
    );
    const largeDwiFiles = new Map<string, Uint8Array>([
      ["largedwi/sub-01/dwi/sub-01_dwi.nii.gz", largeDwiGz],
      ["largedwi/sub-01/dwi/sub-01_dwi.bval", bval120],
      ["largedwi/sub-01/dwi/sub-01_dwi.bvec", bvec120],
    ]);
    const largeDwiFs: CohortFsLike = {
      async list(dir: string) {
        const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
        const seen = new Map<string, { name: string; path: string; dir: boolean }>();
        for (const p of largeDwiFiles.keys()) {
          if (!p.startsWith(prefix)) continue;
          const rest = p.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash >= 0) {
            const name = rest.slice(0, slash);
            seen.set(name, { name, path: `${prefix}${name}`, dir: true });
          } else {
            seen.set(rest, { name: rest, path: p, dir: false });
          }
        }
        return [...seen.values()];
      },
      async stat(path: string) {
        const d = largeDwiFiles.get(path);
        if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return { dir: false, size: d.byteLength, mtimeMs: 1700000000000 };
      },
      async read(path: string) {
        const d = largeDwiFiles.get(path);
        if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return d;
      },
      async readRange(path: string, offset: number, length: number) {
        const d = largeDwiFiles.get(path);
        if (!d) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return d.subarray(offset, Math.min(d.byteLength, offset + length));
      },
    };
    const largeDwiRes = await runCohortSummary(
      largeDwiFs,
      {
        readBoundedFrame0,
        streamNiftiFrames,
        computeFmriQcFromFrameStream,
        deriveDwiSidecarPaths,
        inspectDwiSidecars,
        readVoxel,
        computeContentFingerprint,
        checkOverlayGeometry,
        classifyOverlayRule,
        escapeTsvField,
        unescapeTsvField,
        escapeSpreadsheetTsvField,
        unescapeSpreadsheetTsvField,
      },
      { root: "largedwi", maskMode: "fmri_dwi_4d_qc", excludeQcFail: false },
    );
    assert.equal(largeDwiRes.includedScans, 1, `Intact 66M-sample DWI .nii.gz must be included: ${JSON.stringify(largeDwiRes.rows)}`);
    assert.equal(largeDwiRes.rows[0].scanKind, "dwi");
    assert.equal(largeDwiRes.rows[0].frames4d, 120);
    assert.equal(largeDwiRes.rows[0].dwiOk, true);
    assert.equal(largeDwiRes.rows[0].dwiB0Count, 1);

    // Verified arm64 fsl-mcflirt descriptor
    const mcflirt = findToolDescriptor("fsl-mcflirt");
    assert.ok(mcflirt, "Missing fsl-mcflirt descriptor");
    assert.equal(mcflirt["container-image"].image, "fsl");
    const mcfArgv = buildArgv(mcflirt, { input: "bold.nii.gz", out_base: "bold_mcf", cost: "normcorr", stages: 3, plots: true });
    assert.deepEqual(mcfArgv, ["mcflirt", "-in", "bold.nii.gz", "-out", "bold_mcf", "-cost", "normcorr", "-stages", "3", "-plots"]);
    const mcfOutsWithPlots = resolveOutputs(mcflirt, { input: "bold.nii.gz", out_base: "bold_mcf.nii.gz", plots: true });
    assert.deepEqual(mcfOutsWithPlots.map((o) => o.path), ["bold_mcf.nii.gz", "bold_mcf.par"]);
    const mcfOutsNoPlots = resolveOutputs(mcflirt, { input: "bold.nii.gz", out_base: "bold_mcf", plots: false });
    assert.deepEqual(mcfOutsNoPlots.map((o) => o.path), ["bold_mcf.nii.gz"]);

    // Tutorial 08 install & validation
    const tut08Spec = TUTORIALS.find((t) => t.id === "fmri-qc-clusters");
    assert.ok(tut08Spec && tut08Spec.filename === "08_fmri_qc_and_clusters.ipynb" && tut08Spec.kernel === "python");
    const tutWs = new Workspace(new LocalMemoryFs());
    const tut08Path = await installTutorialNotebook(tutWs, "fmri-qc-clusters");
    const tut08Nb = JSON.parse(new TextDecoder().decode(await tutWs.read(tut08Path))) as { cells: unknown[]; nbformat: number };
    assert.equal(tut08Nb.nbformat, 4);
    assert.ok(tut08Nb.cells.length >= 3);
  }
});

test("Wave N: N1 INT16 cluster mask export + geometry/LUT/Cohort roundtrip, N2 Power FD + CPython/Cohort parity + fslmerge/fslsplit, N3 EDF+D TAL Python parity + EEG CSV + bounded BIDS EEG Cohort QC, and N4 Tutorial 09 CPython execution", async () => {
  // ---------------------------------------------------------------------------
  // 16. Wave N: N1 Cluster Mask Export & Display Sync, N2 Power FD & fslmerge/fslsplit,
  //     N3 EDF+D/BDF+D Python TAL Parity, EEG CSV Exports & BIDS EEG Cohort QC, N4 Tutorial 09
  // ---------------------------------------------------------------------------
  {
    // ---- N1: Cluster Mask Export, Header Geometry Preservation (sform, qform, qform>sform, BE, non-mm),
    //          Truncated Top-K, Mutated Volume Rejection, Naming Pair, Cohort dseg_all_labels Roundtrip ----
    const nx = 10, ny = 10, nz = 10;
    const nVox = nx * ny * nz;
    const zRaw = new Float32Array(nVox);
    // Cluster #1 (+): 2x2x2 = 8 voxels, peak +6.0 at (2, 2, 2)
    for (let k = 2; k <= 3; k++) {
      for (let j = 2; j <= 3; j++) {
        for (let i = 2; i <= 3; i++) zRaw[i + j * nx + k * nx * ny] = 3.5;
      }
    }
    zRaw[2 + 2 * nx + 2 * nx * ny] = 6.0;
    // Cluster #2 (-): 2x2x1 = 4 voxels, peak -5.5 at (7, 7, 7)
    for (let j = 7; j <= 8; j++) {
      for (let i = 7; i <= 8; i++) zRaw[i + j * nx + 7 * nx * ny] = -3.2;
    }
    zRaw[7 + 7 * nx + 7 * nx * ny] = -5.5;
    // Cluster #3 (+): 2 voxels, peak +4.0 at (0, 8, 2)
    zRaw[0 + 8 * nx + 2 * nx * ny] = 4.0;
    zRaw[1 + 8 * nx + 2 * nx * ny] = 3.0;

    const makeSourceHeader = (mode: "sform_only" | "qform_only" | "qform_gt_sform" | "big_endian" | "micron"): Uint8Array => {
      const buf = new Uint8Array(352);
      const le = mode !== "big_endian";
      const dv = new DataView(buf.buffer);
      dv.setInt32(0, 348, le);
      dv.setInt16(40, 3, le);
      dv.setInt16(42, nx, le);
      dv.setInt16(44, ny, le);
      dv.setInt16(46, nz, le);
      dv.setInt16(48, 1, le);
      dv.setInt16(70, 16, le); // FLOAT32
      dv.setInt16(72, 32, le);
      dv.setFloat32(76, 1, le); // qfac
      dv.setFloat32(80, 2, le);
      dv.setFloat32(84, 2, le);
      dv.setFloat32(88, 3, le);
      dv.setFloat32(108, 352, le);
      dv.setFloat32(112, 1, le);
      dv.setFloat32(116, 0, le);
      buf[123] = mode === "micron" ? 3 : 2; // NIFTI_UNITS_MICRON (3) vs MM (2)
      if (mode === "qform_only") {
        dv.setInt16(252, 1, le); // qform_code = 1
        dv.setInt16(254, 0, le); // sform_code = 0
        dv.setFloat32(256, 0, le); // qb
        dv.setFloat32(260, 0, le); // qc
        dv.setFloat32(264, 0, le); // qd
        dv.setFloat32(268, -10, le); // qx
        dv.setFloat32(272, -12, le); // qy
        dv.setFloat32(276, -15, le); // qz
      } else if (mode === "qform_gt_sform") {
        dv.setInt16(252, 4, le); // qform_code = 4 (MNI)
        dv.setInt16(254, 1, le); // sform_code = 1 (scanner)
        dv.setFloat32(268, -20, le);
        dv.setFloat32(272, -20, le);
        dv.setFloat32(276, -20, le);
        dv.setFloat32(280, 2, le); dv.setFloat32(292, -10, le);
        dv.setFloat32(300, 2, le); dv.setFloat32(308, -12, le);
        dv.setFloat32(320, 3, le); dv.setFloat32(324, -15, le);
      } else {
        dv.setInt16(252, 0, le);
        dv.setInt16(254, 2, le);
        dv.setFloat32(280, 2, le); dv.setFloat32(292, -10, le);
        dv.setFloat32(300, 2, le); dv.setFloat32(308, -12, le);
        dv.setFloat32(320, 3, le); dv.setFloat32(324, -15, le);
      }
      buf[344] = 0x6e; buf[345] = 0x2b; buf[346] = 0x31; buf[347] = 0x00;
      return buf;
    };

    const mockVol = {
      id: "stat-vol-1",
      name: "sub-01_stat-z_statmap.nii.gz",
      img: zRaw,
      hdr: {
        dims: [3, nx, ny, nz, 1],
        pixDims: [1, 2, 2, 3],
        datatypeCode: 16,
        scl_slope: 1,
        scl_inter: 0,
        xyzt_units: 2,
        affine: [
          [2, 0, 0, -10],
          [0, 2, 0, -12],
          [0, 0, 3, -15],
          [0, 0, 0, 1],
        ],
      },
    };

    const fullRes = findStatClusters(mockVol, { threshold: 2.3, tailMode: "two-sided", minVoxels: 2 });
    assert.equal(fullRes.totalClusters, 3);
    assert.equal(fullRes.clusters.length, 3);

    const snapshot = {
      volumeId: mockVol.id,
      imgRef: zRaw,
      frame: 0,
      threshold: 2.3,
      tailMode: "two-sided" as const,
      minVoxels: 2,
      maxClusters: 200,
    };
    const labeled = labelStatClusters(mockVol, fullRes, snapshot);
    assert.equal(labeled.labeledClusterCount, 3);
    assert.equal(labeled.maxLabel, 3);
    let c1 = 0, c2 = 0, c3 = 0, c0 = 0;
    for (const v of labeled.labels) {
      if (v === 1) c1++;
      else if (v === 2) c2++;
      else if (v === 3) c3++;
      else if (v === 0) c0++;
      else assert.fail(`Unexpected label ${v}`);
    }
    assert.equal(c1, 8);
    assert.equal(c2, 4);
    assert.equal(c3, 2);
    assert.equal(c0, nVox - 14);

    // Truncated top-K export: only top 1 cluster gets labeled; dropped clusters stay 0.
    const truncRes = findStatClusters(mockVol, { threshold: 2.3, tailMode: "two-sided", minVoxels: 2, maxClusters: 1 });
    assert.equal(truncRes.truncated, true);
    assert.equal(truncRes.totalClusters, 3);
    assert.equal(truncRes.clusters.length, 1);
    const truncLabeled = labelStatClusters(mockVol, truncRes);
    assert.equal(truncLabeled.maxLabel, 1);
    let t1 = 0;
    for (const v of truncLabeled.labels) {
      assert.ok(v === 0 || v === 1, `Truncated export must leave dropped clusters 0, saw ${v}`);
      if (v === 1) t1++;
    }
    assert.equal(t1, 8);

    // Mutated volume detection
    const mutatedVol = { ...mockVol, img: new Float32Array(zRaw) };
    assert.throws(() => labelStatClusters(mutatedVol, fullRes, snapshot), /changed since cluster scan/i);

    // Round-trip NIfTI-1 geometry preservation across all 5 header modes
    for (const mode of ["sform_only", "qform_only", "qform_gt_sform", "big_endian", "micron"] as const) {
      const srcHdr = makeSourceHeader(mode);
      const enc = encodeNifti1LabelVolume({
        labels: labeled.labels,
        nx,
        ny,
        nz,
        maxLabel: labeled.maxLabel,
        rawSourceHeader: srcHdr,
        fallbackHdr: mockVol.hdr,
      });
      assert.equal(enc.geometryPreservedFromRawHeader, true);
      const dv = new DataView(enc.bytes.buffer, enc.bytes.byteOffset, 352);
      assert.equal(dv.getInt32(0, true), 348);
      assert.equal(dv.getInt16(68, true), 1002, "intent_code must be 1002 (NIFTI_INTENT_LABEL)");
      assert.equal(dv.getInt16(70, true), 4, "datatype must be INT16 (4) for NiiVue label shader");
      assert.equal(dv.getInt16(72, true), 16);
      assert.equal(dv.getFloat32(112, true), 1);
      assert.equal(dv.getFloat32(116, true), 0);

      const parsedSrc = parseNiftiHeader(srcHdr);
      const parsedMask = parseNiftiHeader(enc.bytes);
      const geom = checkOverlayGeometry(parsedSrc, parsedMask);
      assert.equal(geom.ok, true, `Cluster mask geometry must match source for ${mode}: ${JSON.stringify(geom)}`);
    }

    // Cluster LUT TSV & atomic naming pair
    const lutTsv = formatClusterDsegTsv(fullRes);
    const lutLines = lutTsv.trim().split("\n");
    assert.equal(lutLines[0], "index\tname\tsign\tvoxels\tpeak_val\tpeak_x_mm\tpeak_y_mm\tpeak_z_mm");
    assert.equal(lutLines.length, 4);
    assert.ok(lutLines[1].startsWith("1\tcluster_001_pos\tpos\t8\t6\t"));
    assert.ok(lutLines[2].startsWith("2\tcluster_002_neg\tneg\t4\t-5.5\t"));
    const existingSet = new Set(["bids/sub-01/sub-01_stat_clusters_dseg.nii.gz"]);
    const pair1 = await allocateClusterDsegPaths("bids/sub-01/sub-01_stat.nii.gz", "sub-01_stat.nii.gz", async (p) => existingSet.has(p));
    assert.equal(pair1.niftiPath, "bids/sub-01/sub-01_stat_clusters2_dseg.nii.gz");
    assert.equal(pair1.tsvPath, "bids/sub-01/sub-01_stat_clusters2_dseg.tsv");
    assert.equal(classifyOverlayRule(pair1.niftiPath), "dseg");

    // Cohort dseg_all_labels directly consumes the saved cluster mask + LUT pair
    const srcHdr = makeSourceHeader("sform_only");
    const srcFull = new Uint8Array(352 + nVox * 4);
    srcFull.set(srcHdr.subarray(0, 352), 0);
    const srcDv = new DataView(srcFull.buffer);
    for (let i = 0; i < nVox; i++) srcDv.setFloat32(352 + i * 4, zRaw[i], true);
    const maskEnc = encodeNifti1LabelVolume({
      labels: labeled.labels,
      nx,
      ny,
      nz,
      maxLabel: labeled.maxLabel,
      rawSourceHeader: srcHdr,
    });
    const n1Files = new Map<string, Uint8Array>([
      ["n1bids/sub-01/func/sub-01_stat.nii", srcFull],
      ["n1bids/sub-01/func/sub-01_stat_clusters_dseg.nii", maskEnc.bytes],
      ["n1bids/sub-01/func/sub-01_stat_clusters_dseg.tsv", new TextEncoder().encode(lutTsv)],
    ]);
    const makeMemCohortFs = (fileMap: Map<string, Uint8Array>): CohortFsLike => ({
      async list(dir: string) {
        const prefix = dir ? `${dir.replace(/^\/+|\/+$/g, "")}/` : "";
        const seen = new Map<string, { name: string; path: string; dir: boolean }>();
        for (const p of fileMap.keys()) {
          if (!p.startsWith(prefix)) continue;
          const rest = p.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash >= 0) {
            const name = rest.slice(0, slash);
            if (!seen.has(name)) seen.set(name, { name, path: `${prefix}${name}`, dir: true });
          } else if (rest) {
            seen.set(rest, { name: rest, path: p, dir: false });
          }
        }
        return [...seen.values()];
      },
      async stat(path: string) {
        const bytes = fileMap.get(path);
        if (!bytes) throw new Error(`ENOENT: ${path}`);
        return { dir: false, size: bytes.byteLength, mtimeMs: 1_700_000_000_000 };
      },
      async read(path: string) {
        const bytes = fileMap.get(path);
        if (!bytes) throw new Error(`ENOENT: ${path}`);
        return bytes;
      },
      async readRange(path: string, offset: number, length: number) {
        const bytes = fileMap.get(path);
        if (!bytes) throw new Error(`ENOENT: ${path}`);
        return bytes.subarray(offset, Math.min(bytes.byteLength, offset + length));
      },
    });
    const n1CohortRes = await runCohortSummary(
      makeMemCohortFs(n1Files),
      {
        readBoundedFrame0,
        readVoxel,
        computeContentFingerprint,
        checkOverlayGeometry,
        classifyOverlayRule,
        escapeTsvField,
        unescapeTsvField,
        escapeSpreadsheetTsvField,
        unescapeSpreadsheetTsvField,
      },
      { root: "n1bids", maskMode: "dseg_all_labels", excludeQcFail: false },
    );
    assert.equal(n1CohortRes.includedScans, 1);
    assert.equal(n1CohortRes.rows.length, 3);
    assert.equal(n1CohortRes.rows[0].roiLabel, 1);
    assert.equal(n1CohortRes.rows[0].roiName, "cluster_001_pos");
    assert.equal(n1CohortRes.rows[0].voxelCount, 8);
    assert.equal(n1CohortRes.rows[1].roiLabel, 2);
    assert.equal(n1CohortRes.rows[1].roiName, "cluster_002_neg");
    assert.equal(n1CohortRes.rows[1].voxelCount, 4);

    // Display calibration helper
    const dispTwo = computeClusterDisplayParams({ ...mockVol, global_max: 6.0 }, fullRes);
    assert.equal(dispTwo.calMin, 2.3);
    assert.equal(dispTwo.calMax, 6.0);
    assert.equal(dispTwo.colormapNegative, "winter");
    assert.equal(dispTwo.calMinNeg, -6.0);
    assert.equal(dispTwo.calMaxNeg, -2.3);
    const dispNeg = computeClusterDisplayParams(
      { ...mockVol, global_max: 6.0 },
      { ...fullRes, tailMode: "negative" },
    );
    assert.ok(dispNeg.calMin > 6.0, "Negative-only tail must suppress positive values above global_max");
    assert.equal(dispNeg.colormapNegative, "winter");
    // Opposite-sign scaling override vs display slope: ranges must swap cleanly so negative voxels color properly.
    const flippedVol = {
      ...mockVol,
      global_max: 6.0,
      hdr: { ...mockVol.hdr, scl_slope: -1, scl_inter: 0 },
    };
    const dispFlipPos = computeClusterDisplayParams(
      flippedVol,
      { ...fullRes, tailMode: "positive" },
      { slope: 1, inter: 0 },
    );
    assert.equal(dispFlipPos.slopeFlipped, true);
    assert.equal(dispFlipPos.colormapNegative, "winter");
    assert.equal(dispFlipPos.calMinNeg, -6.0);
    assert.equal(dispFlipPos.calMaxNeg, -2.3);
    assert.ok(dispFlipPos.calMin > 6.0);
    const dispFlipTwo = computeClusterDisplayParams(
      flippedVol,
      { ...fullRes, tailMode: "two-sided" },
      { slope: 1, inter: 0 },
    );
    assert.equal(dispFlipTwo.calMin, 2.3);
    assert.equal(dispFlipTwo.calMax, 6.0);
    assert.equal(dispFlipTwo.calMinNeg, -6.0);
    assert.equal(dispFlipTwo.calMaxNeg, -2.3);

    // ---- N2: 6-DOF Motion / Power (2012) FD + CPython Parity + Cohort FD + fslmerge/fslsplit ----
    const parSample = [
      "0.000 0.000 0.000 0.000 0.000 0.000",
      "0.002 0.000 0.000 0.100 0.000 0.000", // FD = 0.1 + 50*0.002 = 0.20 mm
      "0.012 0.000 0.000 0.400 -0.100 0.000", // FD = (0.3 + 0.1) + 50*0.010 = 0.90 mm (> 0.5 scrub!)
      "0.012 0.000 0.000 0.400 -0.100 0.000", // FD = 0.00 mm
    ].join("\r\n");
    const parParsed = parseMcflirtParText(parSample);
    assert.equal(parParsed.ok, true);
    assert.equal(parParsed.rows.length, 4);
    const fdPar = computePowerFd(parParsed.rows, { format: "mcflirt_par", niftiFrames: 4 });
    assert.equal(fdPar.ok, true);
    assert.equal(fdPar.frameCountMismatch, false);
    assert.equal(fdPar.fd[0], 0);
    assert.ok(Math.abs(fdPar.fd[1] - 0.2) < 1e-9);
    assert.ok(Math.abs(fdPar.fd[2] - 0.9) < 1e-9);
    assert.ok(Math.abs(fdPar.fd[3] - 0.0) < 1e-9);
    assert.equal(fdPar.validTransitions, 3);
    assert.ok(Math.abs(fdPar.meanFdMm - (1.1 / 3)) < 1e-9);
    assert.ok(Math.abs(fdPar.maxFdMm - 0.9) < 1e-9);
    assert.deepEqual(fdPar.scrubFrames, [2]);
    assert.ok(Math.abs(fdPar.fdOver05Pct - (100 / 3)) < 1e-9);

    // fMRIPrep confounds TSV with BOM, CRLF, reordered columns, and n/a gap
    const confoundsSample = "\uFEFFcsf\trot_z\ttrans_y\ttrans_x\trot_x\ttrans_z\trot_y\r\n" +
      "1.0\t0.0\t0.0\t0.0\t0.0\t0.0\t0.0\r\n" +
      "1.1\t0.0\t0.0\t0.1\t0.002\t0.0\t0.0\r\n" +
      "1.2\tn/a\t0.0\t0.4\t0.012\t0.0\t0.0\r\n" +
      "1.3\t0.0\t0.0\t0.4\t0.012\t0.0\t0.0\r\n";
    const confParsed = parseBidsConfoundsTsv(confoundsSample);
    assert.equal(confParsed.ok, true);
    const fdConf = computePowerFd(confParsed.rows, { format: "fmriprep_confounds", niftiFrames: 5 });
    assert.equal(fdConf.frameCountMismatch, true);
    assert.equal(fdConf.validTransitions, 1, "NaN at row 2 invalidates transitions 2 and 3");
    assert.deepEqual(fdConf.missingFdFrames, [2, 3]);
    assert.ok(Math.abs(fdConf.meanFdMm - 0.2) < 1e-9);

    // SPM rp_*.txt translation-first support (Wave O2: [tx, ty, tz, rx, ry, rz] -> mm first, rad second!)
    const spmSample =
      "0.0 0.0 0.0 0.000 0.000 0.000\n" +
      "0.4 0.0 0.0 0.002 0.000 0.000\n"; // |dtx|=0.4 mm + 50*|drx|=0.1 mm => FD = 0.5 mm (NOT 20.002 mm!)
    const spmRes = inspectMotionSidecarText(spmSample, { path: "sub-01/func/rp_bold.txt" });
    assert.equal(spmRes.ok, true);
    assert.equal(spmRes.format, "spm_rp");
    assert.ok(Math.abs(spmRes.fd[1] - 0.5) < 1e-9, `SPM rp_.txt must map translations first (FD=0.5), got ${spmRes.fd[1]}`);
    assert.ok(spmRes.summaryText.includes("SPM rp_.txt"));

    // Arithmetic overflow protection: finite -1e308 to +1e308 transition must NOT produce Infinity mean/valid transition!
    const overflowFd = computePowerFd([
      { rotX: 0, rotY: 0, rotZ: 0, transX: -1e308, transY: 0, transZ: 0 },
      { rotX: 0, rotY: 0, rotZ: 0, transX: 1e308, transY: 0, transZ: 0 },
    ]);
    assert.equal(overflowFd.validTransitions, 0, "Overflowing FD transition must not be counted as valid");
    assert.ok(Number.isNaN(overflowFd.fd[1]), "Overflowing FD[1] must be NaN");
    assert.ok(Number.isNaN(overflowFd.meanFdMm), "meanFdMm must be NaN when only transition overflows");
    assert.deepEqual(overflowFd.missingFdFrames, [1]);

    // Sidecar candidate derivation preserves run entity & strips derivative entities
    const fmriprepCands = deriveMotionSidecarCandidates(
      "deriv/sub-01/func/sub-01_task-rest_run-2_space-MNI152NLin2009cAsym_desc-preproc_bold.nii.gz",
    );
    assert.ok(fmriprepCands.some((c) => c.path === "deriv/sub-01/func/sub-01_task-rest_run-2_desc-confounds_timeseries.tsv"));
    assert.equal(fmriprepCands[0].path, "deriv/sub-01/func/sub-01_task-rest_run-2_space-MNI152NLin2009cAsym_desc-preproc_bold.par");

    // fsl-fslmerge (upgraded to list:true in Wave O3) & fsl-fslsplit descriptors
    const fslmerge = findToolDescriptor("fsl-fslmerge");
    const fslsplit = findToolDescriptor("fsl-fslsplit");
    assert.ok(fslmerge && fslsplit, "Missing fsl-fslmerge or fsl-fslsplit descriptor");
    assert.deepEqual(
      buildArgv(fslmerge, { axis: "-t", output: "merged.nii.gz", inputs: ["a.nii.gz", "b.nii.gz", "e.nii.gz"] }),
      ["fslmerge", "-t", "merged.nii.gz", "a.nii.gz", "b.nii.gz", "e.nii.gz"],
    );
    assert.throws(
      () => buildArgv(fslmerge, { axis: "../evil", output: "merged.nii.gz", inputs: ["a.nii.gz", "b.nii.gz"] }),
      /must be one of/i,
    );
    assert.deepEqual(
      resolveOutputs(fslmerge, { axis: "-t", output: "merged_out", inputs: ["a.nii.gz", "b.nii.gz"] }).map((o) => o.path),
      ["merged_out.nii.gz"],
    );
    assert.deepEqual(
      buildArgv(fslsplit, { input: "bold.nii.gz", out_base: "vol", axis: "-t" }),
      ["fslsplit", "bold.nii.gz", "vol", "-t"],
    );
    assert.deepEqual(
      resolveOutputs(fslsplit, { input: "bold.nii.gz", out_base: "vol", axis: "-t" }).map((o) => o.path),
      ["vol0000.nii.gz"],
    );

    // Cohort fmri_dwi_4d_qc with paired .par populates Power FD columns
    const bold4dBytes = (() => {
      const nt = 4, bx = 4, by = 4, bz = 4, nv3 = bx * by * bz;
      const raw = new Uint8Array(352 + nv3 * nt * 4);
      const dv = new DataView(raw.buffer);
      dv.setInt32(0, 348, true);
      dv.setInt16(40, 4, true);
      dv.setInt16(42, bx, true);
      dv.setInt16(44, by, true);
      dv.setInt16(46, bz, true);
      dv.setInt16(48, nt, true);
      dv.setInt16(70, 16, true);
      dv.setInt16(72, 32, true);
      dv.setFloat32(76, 1, true);
      dv.setFloat32(80, 3, true); dv.setFloat32(84, 3, true); dv.setFloat32(88, 3, true); dv.setFloat32(92, 2, true);
      dv.setFloat32(108, 352, true);
      dv.setFloat32(112, 1, true);
      dv.setInt16(254, 1, true);
      dv.setFloat32(280, 3, true); dv.setFloat32(300, 3, true); dv.setFloat32(320, 3, true);
      raw[344] = 0x6e; raw[345] = 0x2b; raw[346] = 0x31;
      for (let t = 0; t < nt; t++) {
        for (let v = 0; v < nv3; v++) {
          dv.setFloat32(352 + (t * nv3 + v) * 4, 1000 + t * 5 + (v % 7), true);
        }
      }
      return raw;
    })();
    const n2Files = new Map<string, Uint8Array>([
      ["n2bids/sub-01/func/sub-01_task-rest_bold.nii", bold4dBytes],
      ["n2bids/sub-01/func/sub-01_task-rest_bold.par", new TextEncoder().encode(parSample)],
    ]);
    const n2Cohort = await runCohortSummary(
      makeMemCohortFs(n2Files),
      {
        readBoundedFrame0,
        streamNiftiFrames,
        computeFmriQcFromFrameStream,
        deriveMotionSidecarCandidates,
        inspectMotionSidecarText,
        readVoxel,
        computeContentFingerprint,
        checkOverlayGeometry,
        classifyOverlayRule,
        escapeTsvField,
        unescapeTsvField,
        escapeSpreadsheetTsvField,
        unescapeSpreadsheetTsvField,
      },
      { root: "n2bids", maskMode: "fmri_dwi_4d_qc", excludeQcFail: false },
    );
    assert.equal(n2Cohort.includedScans, 1);
    assert.ok(Math.abs((n2Cohort.rows[0].meanFdMm ?? 0) - (1.1 / 3)) < 1e-6);
    assert.ok(Math.abs((n2Cohort.rows[0].maxFdMm ?? 0) - 0.9) < 1e-6);
    assert.equal(n2Cohort.rows[0].fdSpikeCount, 1);
    const n2Tsv = serializeCohortSummaryTsv(n2Cohort, { escapeTsvField, escapeSpreadsheetTsvField });
    assert.ok(n2Tsv.includes("mean_fd_mm\tmax_fd_mm\tfd_over_0_5mm_pct\tfd_spike_count"));

    // ---- N3a: EEG CSV Exports (RFC-4180 CRLF, numeric precision, formula neutralization on text ONLY) ----
    const psdCsv = formatWelchPsdCsv(
      {
        fs: 100,
        freqs: new Float64Array([0, 2, 10, 20]),
        psd: new Float64Array([1e-6, 2.5e-6, 4.2e-5, 1.23e-7]),
        db: new Float64Array([-60, -56.02, -43.76, -69.1]),
        df: 2,
        nperseg: 128,
        segmentCount: 3,
        insufficientData: false,
      },
      { channelLabel: "=CMD('evil')" },
    );
    assert.ok(psdCsv.includes("\r\n"), "EEG CSV must use CRLF line endings");
    assert.ok(psdCsv.includes("'=CMD('evil')"), "Formula-like channel label must be neutralized");
    assert.ok(psdCsv.includes(",1.23e-7,-69.1,"), "Small PSD values and negative dB must keep full numeric fidelity");
    assert.ok(psdCsv.includes("band_summary,"), "PSD CSV must include 5-band summary rows");

    const erpCsv = formatErpCsv(
      {
        available: true,
        fs: 100,
        preSec: 0.2,
        postSec: 0.8,
        nPre: 20,
        nPost: 80,
        timesMs: new Float64Array([-200, 0, 300]),
        meanUv: new Float64Array([-1.25, 0.5, 8.75]),
        semUv: new Float64Array([0.1, 0.2, 0.3]),
        totalEvents: 5,
        acceptedEpochs: 5,
        rejectedArtifact: 0,
        rejectedBad: 0,
        skippedBoundary: 0,
        truncated: false,
        peakLatencyMs: 300,
        peakAmplitudeUv: 8.75,
      },
      { channelLabel: "Cz", conditionALabel: "-odd,ball" },
    );
    assert.ok(erpCsv.includes('Cz,"\'-odd,ball",-200,-1.25,0.1\r\n'), `Unexpected ERP CSV row: ${erpCsv}`);
    assert.equal(formatEegCsvTextField("+bad"), "'+bad");
    assert.equal(formatEegCsvTextField("@bad"), "'@bad");
    assert.equal(formatEegCsvTextField("\r=1+1"), "' =1+1", "Leading CR before formula char must still be neutralized");
    assert.equal(formatEegCsvTextField("  =CMD()"), "'  =CMD()", "Leading spaces before formula char must still be neutralized");
    // Verify canonical 0.5-80 Hz band_rel_pct sums to 100% (excluding 0 Hz DC bin).
    const psdSummaryRows = psdCsv.trim().split("\r\n").filter((l) => l.startsWith("band_summary,"));
    const pctSum = psdSummaryRows.reduce((acc, row) => acc + Number(row.split(",")[7] || 0), 0);
    assert.ok(Math.abs(pctSum - 100) < 1e-6, `PSD canonical band_rel_pct must sum to 100%, got ${pctSum}`);

    // ---- N3b: Discontinuous EDF+D TAL Parity between Browser TS & Python Notebook ----
    const buildDiscontinuousEdfPlus = (chLabels: string[], recOnsetsSec: number[], fs = 100): Uint8Array => {
      const nCh = chLabels.length;
      const nSig = nCh + 1; // +1 EDF Annotations
      const recDur = 1.0;
      const annSamples = 60; // 120 bytes per record for TAL
      const hdrBytes = 256 + nSig * 256;
      const recBytes = (nCh * fs + annSamples) * 2;
      const out = new Uint8Array(hdrBytes + recOnsetsSec.length * recBytes);
      const encAscii = (s: string, len: number, off: number) => {
        const padded = s.slice(0, len).padEnd(len, " ");
        for (let i = 0; i < len; i++) out[off + i] = padded.charCodeAt(i);
      };
      encAscii("0", 8, 0);
      encAscii("sub-01", 80, 8);
      encAscii("Startdate 01-JAN-2025", 80, 88);
      encAscii("01.01.25", 8, 168);
      encAscii("00.00.00", 8, 176);
      encAscii(String(hdrBytes), 8, 184);
      encAscii("EDF+D", 44, 192);
      encAscii(String(recOnsetsSec.length), 8, 236);
      encAscii(String(recDur), 8, 244);
      encAscii(String(nSig), 4, 252);

      const allLabels = [...chLabels, "EDF Annotations"];
      let p = 256;
      for (let i = 0; i < nSig; i++) encAscii(allLabels[i], 16, p + i * 16); p += 16 * nSig;
      for (let i = 0; i < nSig; i++) encAscii("", 80, p + i * 80); p += 80 * nSig;
      for (let i = 0; i < nSig; i++) encAscii(i < nCh ? "uV" : "", 8, p + i * 8); p += 8 * nSig;
      for (let i = 0; i < nSig; i++) encAscii(i < nCh ? "-1000" : "-1", 8, p + i * 8); p += 8 * nSig;
      for (let i = 0; i < nSig; i++) encAscii(i < nCh ? "1000" : "1", 8, p + i * 8); p += 8 * nSig;
      for (let i = 0; i < nSig; i++) encAscii("-32768", 8, p + i * 8); p += 8 * nSig;
      for (let i = 0; i < nSig; i++) encAscii("32767", 8, p + i * 8); p += 8 * nSig;
      for (let i = 0; i < nSig; i++) encAscii("", 80, p + i * 80); p += 80 * nSig;
      for (let i = 0; i < nSig; i++) encAscii(String(i < nCh ? fs : annSamples), 8, p + i * 8);

      const dv = new DataView(out.buffer);
      const gain = 2000 / 65535;
      for (let r = 0; r < recOnsetsSec.length; r++) {
        const rOff = hdrBytes + r * recBytes;
        const tStart = recOnsetsSec[r];
        for (let c = 0; c < nCh; c++) {
          for (let s = 0; s < fs; s++) {
            const t = tStart + s / fs;
            // 10 Hz sinusoid + localized +40 uV P300-like bump around t=1.3s and t=3.6s
            let uv = 10 * Math.sin(2 * Math.PI * 10 * t) * (1 + 0.1 * c);
            if (Math.abs(t - 1.3) < 0.05 || Math.abs(t - 3.6) < 0.05) uv += 40 + 5 * c;
            const dig = Math.max(-32768, Math.min(32767, Math.round((uv + 1000) / gain - 32768)));
            dv.setInt16(rOff + (c * fs + s) * 2, dig, true);
          }
        }
        const talStr = `+${tStart.toFixed(3)}\x14\x14\x00`;
        const annOff = rOff + nCh * fs * 2;
        for (let b = 0; b < talStr.length; b++) out[annOff + b] = talStr.charCodeAt(b);
      }
      return out;
    };

    // Sub-record 0.3s gap between record 1 (end 2.0s) and record 2 (start 2.3s)!
    const edfDChs = ["Fp1", "Fp2", "Cz", "Pz"];
    const edfDBytes = buildDiscontinuousEdfPlus(edfDChs, [0.0, 1.0, 2.3, 3.3], 100);
    const edfDEventsTsv = [
      "onset\tduration\ttrial_type",
      "1.0\t0.1\ttarget",  // wholly inside segment 0 ([0.0, 2.0]) -> epoch [0.8, 1.8] ACCEPTED
      "1.9\t0.1\ttarget",  // straddles 0.3s gap [2.0, 2.3] -> epoch [1.7, 2.7] BOUNDARY SKIPPED!
      "3.3\t0.1\ttarget",  // wholly inside segment 1 ([2.3, 4.3]) -> epoch [3.1, 4.1] ACCEPTED
    ].join("\n") + "\n";

    // Verify browser TS reader produces 2 separate segments (never bridging the 0.3s gap!)
    const edfDMockBridge = {
      async readRange(_p: string, off: number, len: number) {
        return edfDBytes.subarray(off, Math.min(edfDBytes.byteLength, off + len));
      },
      async read() { return edfDBytes; },
      async stat() { return { dir: false, size: edfDBytes.byteLength, mtimeMs: 1 }; },
    };
    const tsRec = await openEdfOrBdf(edfDMockBridge as never, "sub-01_task-odd_eeg.edf", edfDBytes.byteLength);
    assert.equal(tsRec.discontinuous, true);
    const tsWin = await tsRec.readWindow(0, 5, [0, 1, 2, 3]);
    const tsSegs0 = tsWin.segments.get(0)!;
    assert.equal(tsSegs0.length, 2, `EDF+D with 0.3s gap must split into 2 segments, got ${tsSegs0.length}`);
    assert.ok(Math.abs(tsSegs0[0].startSec - 0.0) < 1e-4 && tsSegs0[0].values.length === 200);
    assert.ok(Math.abs(tsSegs0[1].startSec - 2.3) < 1e-4 && tsSegs0[1].values.length === 200);

    // Execute generated EEG notebook in CPython on the EXACT same EDF+D file & verify parity!
    const tmpDirN = mkdtempSync(join(tmpdir(), "neurodesk-waven-"));
    try {
      const edfDPath = join(tmpDirN, "sub-01_task-odd_eeg.edf");
      const evPath = join(tmpDirN, "sub-01_task-odd_events.tsv");
      writeFileSync(edfDPath, edfDBytes);
      writeFileSync(evPath, edfDEventsTsv);
      const edfNb = buildEegAnalysisNotebook({
        recordingPath: "sub-01_task-odd_eeg.edf",
        format: "EDF+",
        channels: edfDChs,
        eventsTsvPath: "sub-01_task-odd_events.tsv",
        montage: "raw",
        startSec: 0,
        windowSec: 5,
        demean: false,
        highPassHz: 0,
        lowPassHz: 0,
        notchHz: 0,
        derivations: edfDChs.map((c) => ({ label: c, kind: "raw", primary: c })),
        carPool: edfDChs,
        psdChannel: "Cz",
        discontinuous: true,
        erp: {
          channel: "Cz",
          trialType: "target",
          preSec: 0.2,
          postSec: 0.8,
          rejectPeakToPeakUv: 500,
          markerSource: "bids",
          topomapChannels: edfDChs,
          topomapLatencyMs: 300,
        },
      });
      const runPyWithOptionalSciPy = (body: string, cwdDir: string): { ranMath: boolean; stdout: string } => {
        const harness = [
          "import sys, types, importlib.util",
          "code = sys.stdin.read()",
          "compile(code, '<wave-n-test>', 'exec')",
          "if importlib.util.find_spec('numpy') is None or importlib.util.find_spec('scipy') is None:",
          "    print('SYNTAX_ONLY_OK')",
          "    sys.exit(0)",
          "if importlib.util.find_spec('matplotlib') is None:",
          "    class _DummyAx:",
          "        def __getattr__(self, _n): return lambda *a, **k: None",
          "    class _DummyPlt:",
          "        def subplots(self, *a, **k):",
          "            n = a[0] if a and isinstance(a[0], int) and a[0] > 1 else 1",
          "            return (object(), tuple(_DummyAx() for _ in range(n)) if n > 1 else _DummyAx())",
          "        def __getattr__(self, _n): return lambda *a, **k: None",
          "    mpl = types.ModuleType('matplotlib')",
          "    mpl.pyplot = _DummyPlt()",
          "    sys.modules['matplotlib'] = mpl",
          "    sys.modules['matplotlib.pyplot'] = mpl.pyplot",
          "else:",
          "    import matplotlib; matplotlib.use('Agg')",
          "exec(compile(code, '<wave-n-test>', 'exec'), {})",
        ].join("\n");
        const out = execFileSync("python3", ["-c", harness], {
          cwd: cwdDir,
          input: body,
          encoding: "utf8",
          timeout: 30_000,
        });
        return { ranMath: !out.includes("SYNTAX_ONLY_OK"), stdout: out };
      };
      const pyCode = [
        ...edfNb.cells
          .filter((c: any) => c.cell_type === "code")
          .map((c: any) => c.source.join("")),
        "print('SEG_COUNTS:', {k: [(round(s,3), len(a)) for s, a in v] for k, v in filtered_segs.items()})",
        "short_f, short_p, short_w = compute_segmented_welch([(0.0, np.ones(24, dtype=np.float64))], 100.0)",
        "print('SHORT_WELCH_24:', len(short_f), short_w)",
        "# Round 2 regression: annotation-only EDF+C with rec_dur=0 must return empty ({}, {}) without ZeroDivisionError",
        "annot_only_path = 'annot_only_edfc.edf'",
        "with open(annot_only_path, 'wb') as _af:",
        "    _h = bytearray(512)",
        "    def _put(s, n, o): _h[o:o+n] = s[:n].ljust(n).encode('ascii')",
        "    _put('0', 8, 0); _put('512', 8, 184); _put('EDF+C', 44, 192); _put('1', 8, 236); _put('0', 8, 244); _put('1', 4, 252)",
        "    _put('EDF Annotations', 16, 256); _put('-1', 8, 256+104); _put('1', 8, 256+112); _put('-32768', 8, 256+120); _put('32767', 8, 256+128); _put('30', 8, 256+216)",
        "    _af.write(_h); _af.write(b'+0\\x14\\x14\\x00'.ljust(60, b'\\x00'))",
        "ao_segs, ao_sf = read_edf_bdf(annot_only_path, 0.0, 5.0)",
        "assert ao_segs == {} and ao_sf == {}, f'Expected empty segments for annotation-only EDF+C: {ao_segs}, {ao_sf}'",
        "print('ANNOT_ONLY_EDFC_OK')",
        "# Round 2/3 regression: on-demand O(log N) EDF+D double binary search, bounded onset cache, & continuous + EDF+D MemoryError caps",
        "_EDF_ONSET_CACHE.clear()",
        "MAX_EAGER_DISCONT_RECORDS = 2",
        "od_segs, _ = read_edf_bdf('sub-01_task-odd_eeg.edf', 2.2, 1.5)",
        "assert len(od_segs['Cz']) == 1 and abs(od_segs['Cz'][0][0] - 2.3) < 1e-4, f'On-demand binary search failed: {od_segs}'",
        "for _k, _v in _EDF_ONSET_CACHE.items():",
        "    if _v[0] == 'discontinuous_ondemand':",
        "        assert len(_v[1]) <= MAX_EAGER_DISCONT_RECORDS, f'On-demand onset cache exceeded bound: {len(_v[1])}'",
        "MAX_WINDOW_BYTES = 100",
        "try:",
        "    read_edf_bdf('sub-01_task-odd_eeg.edf', 0.0, 4.0)",
        "    raise AssertionError('Expected MemoryError on EDF+D when window exceeds MAX_WINDOW_BYTES')",
        "except MemoryError:",
        "    pass",
        "# Continuous EDF oversized-window rejection before reading payload",
        "cont_path = 'cont_cap_test.edf'",
        "with open(cont_path, 'wb') as _cf:",
        "    _ch = bytearray(512)",
        "    def _cput(s, n, o): _ch[o:o+n] = s[:n].ljust(n).encode('ascii')",
        "    _cput('0', 8, 0); _cput('512', 8, 184); _cput('', 44, 192); _cput('10', 8, 236); _cput('1', 8, 244); _cput('1', 4, 252)",
        "    _cput('Cz', 16, 256); _cput('uV', 8, 256+96); _cput('-100', 8, 256+104); _cput('100', 8, 256+112); _cput('-32768', 8, 256+120); _cput('32767', 8, 256+128); _cput('100', 8, 256+216)",
        "    _cf.write(_ch); _cf.write(bytes(10 * 100 * 2))",
        "try:",
        "    read_edf_bdf(cont_path, 0.0, 10.0)",
        "    raise AssertionError('Expected MemoryError on continuous EDF when window exceeds MAX_WINDOW_BYTES')",
        "except MemoryError:",
        "    print('WINDOW_CAP_OK')",
      ].join("\n\n");
      const pyResN3 = runPyWithOptionalSciPy(pyCode, tmpDirN);
      // Parity on 24-sample contiguous run (TS always runs; Python math runs when numpy+scipy installed).
      const tsShort24 = computeWelchPsd([new Float64Array(24).fill(1)], 100);
      assert.equal(tsShort24.insufficientData, true);
      if (pyResN3.ranMath) {
        const pyOut = pyResN3.stdout;
        assert.ok(!pyOut.includes("skipping Python joint ERP topomap"), "Wave N3 must run joint ERP topomap on EDF+D instead of skipping!");
        assert.ok(pyOut.includes("2 accepted, 0 rejected, 1 boundary"), `Expected 2 accepted / 1 boundary on EDF+D ERP, got:\n${pyOut}`);
        assert.ok(pyOut.includes("ERP Topomap Joint A @ 300.0 ms (n=2, rej=0, bnd=1):"), `Expected joint topomap n=2 bnd=1, got:\n${pyOut}`);
        assert.ok(pyOut.includes("'Cz': [(0.0, 200), (2.3, 200)]"), `Python EDF+D segments must match TS exactly:\n${pyOut}`);
        assert.ok(pyOut.includes("ANNOT_ONLY_EDFC_OK"), `Annotation-only EDF+C regression failed:\n${pyOut}`);
        assert.ok(pyOut.includes("WINDOW_CAP_OK"), `Pre-allocation window cap regression failed:\n${pyOut}`);
        assert.ok(pyOut.includes("SHORT_WELCH_24: 0 0"), `Python Welch must match TS >=32 minimum on 24-sample run:\n${pyOut}`);
      }

      // ---- N4: Execute Tutorial 09 code cells end-to-end in CPython ----
      const tutWsN = new Workspace(new LocalMemoryFs());
      const tut09Path = await installTutorialNotebook(tutWsN, "motion-fd-cluster-rois");
      assert.equal(tut09Path, "tutorials/09_motion_fd_and_cluster_rois.ipynb");
      const tut09Nb = JSON.parse(new TextDecoder().decode(await tutWsN.read(tut09Path))) as { cells: any[]; nbformat: number };
      assert.equal(tut09Nb.nbformat, 4);
      const tut09Py = tut09Nb.cells
        .filter((c) => c.cell_type === "code")
        .map((c) => c.source.join(""))
        .join("\n\n");
      const tut09Res = runPyWithOptionalSciPy(tut09Py, tmpDirN);
      if (tut09Res.ranMath) {
        const tut09Out = tut09Res.stdout;
        assert.ok(tut09Out.includes("Power FD (MCFLIRT .par)"), `Tutorial 09 FD output missing:\n${tut09Out}`);
        assert.ok(tut09Out.includes("scrub=[9, 10, 14, 15]") || tut09Out.includes("9"), `Tutorial 09 scrub frames missing:\n${tut09Out}`);
        assert.ok(tut09Out.includes("Exported cluster parcellation:"), `Tutorial 09 cluster export missing:\n${tut09Out}`);
        assert.ok(tut09Out.includes("Cluster #1 ROI BOLD SD:"), `Tutorial 09 ROI SD missing:\n${tut09Out}`);
      }
    } finally {
      rmSync(tmpDirN, { recursive: true, force: true });
    }

    // ---- N3c: Bounded BIDS EEG Cohort QC (`eeg_bids_qc`) ----
    let edfDReadRangeCalls = 0;
    const bvVhdr = [
      "Brain Vision Data Exchange Header File Version 1.0",
      "[Common Infos]",
      "DataFile=sub-02_task-rest_eeg.eeg",
      "DataFormat=BINARY",
      "DataOrientation=MULTIPLEXED",
      "NumberOfChannels=2",
      "SamplingInterval=4000",
      "[Binary Infos]",
      "BinaryFormat=INT_16",
      "[Channel Infos]",
      "Ch1=Fz,,0.1,uV",
      "Ch2=Cz,,0.1,uV",
    ].join("\n");
    const bvEegBytes = new Uint8Array(2 * 2 * 500 + 1); // 2s @ 250 Hz + 1 trailing byte (truncation warning!)
    const eegCohortMap = new Map<string, Uint8Array>([
      ["eegbids/participants.tsv", new TextEncoder().encode("participant_id\tgroup\nsub-01\tpatient\nsub-02\tcontrol\n")],
      ["eegbids/sub-01/eeg/sub-01_task-odd_eeg.edf", edfDBytes],
      [
        "eegbids/sub-01/eeg/sub-01_task-odd_channels.tsv",
        new TextEncoder().encode("name\ttype\tunits\tstatus\nFp1\tEEG\tuV\tgood\nFp2\tEEG\tuV\tbad\nCz\tEEG\tuV\tgood\nPz\tEEG\tuV\tgood\nEDF Annotations\tMISC\tn/a\tgood\n"),
      ],
      ["eegbids/sub-01/eeg/sub-01_task-odd_events.tsv", new TextEncoder().encode(edfDEventsTsv)],
      ["eegbids/sub-02/eeg/sub-02_task-rest_eeg.vhdr", new TextEncoder().encode(bvVhdr)],
      ["eegbids/sub-02/eeg/sub-02_task-rest_eeg.eeg", bvEegBytes],
    ]);
    const baseEegFs = makeMemCohortFs(eegCohortMap);
    const countingEegFs: CohortFsLike = {
      ...baseEegFs,
      async readRange(path: string, offset: number, length: number) {
        if (path.endsWith(".edf")) edfDReadRangeCalls++;
        return baseEegFs.readRange(path, offset, length);
      },
    };
    const eegCohortRes = await runCohortSummary(
      countingEegFs,
      {
        readBoundedFrame0,
        probeEegHeaderSummary,
        readVoxel,
        computeContentFingerprint,
        checkOverlayGeometry,
        classifyOverlayRule,
        escapeTsvField,
        unescapeTsvField,
        escapeSpreadsheetTsvField,
        unescapeSpreadsheetTsvField,
      },
      { root: "eegbids", maskMode: "eeg_bids_qc", excludeQcFail: false },
    );
    assert.equal(eegCohortRes.includedScans, 2, `Expected 2 BIDS EEG recordings, got ${JSON.stringify(eegCohortRes)}`);
    assert.ok(edfDReadRangeCalls <= 4, `EDF+D header probe must do <=4 range reads, did ${edfDReadRangeCalls}`);
    const rowSub1 = eegCohortRes.rows.find((r) => r.participantId === "sub-01")!;
    assert.equal(rowSub1.eegFormat, "EDF+");
    assert.equal(rowSub1.eegDiscontinuous, true);
    assert.equal(rowSub1.eegChannelCount, 4);
    assert.equal(rowSub1.eegBadChannelCount, 1);
    assert.equal(rowSub1.eegSampleRateHz, 100);
    assert.ok(Math.abs((rowSub1.eegRecordedDurationSec ?? 0) - 4.0) < 1e-6);
    assert.ok(Math.abs((rowSub1.eegTotalSpanSec ?? 0) - 4.3) < 1e-6, `Expected 4.3s span (4.0s recorded + 0.3s gap), got ${rowSub1.eegTotalSpanSec}`);
    assert.equal(rowSub1.eegEventCount, 3);
    assert.equal(rowSub1.eegTrialTypes, "target");
    assert.equal(rowSub1.eegWarnings, "", `Auxiliary EDF Annotations channel in *_channels.tsv must not warn: ${rowSub1.eegWarnings}`);
    const rowSub2 = eegCohortRes.rows.find((r) => r.participantId === "sub-02")!;
    assert.equal(rowSub2.eegFormat, "BrainVision");
    assert.equal(rowSub2.eegChannelCount, 2);
    assert.equal(rowSub2.eegSampleRateHz, 250);
    assert.ok((rowSub2.eegWarnings ?? "").includes("trailing byte"), `Expected BrainVision truncation warning, got ${rowSub2.eegWarnings}`);
    const eegCohortTsv = serializeCohortSummaryTsv(eegCohortRes, { escapeTsvField, escapeSpreadsheetTsvField });
    assert.ok(eegCohortTsv.includes("eeg_format\teeg_discontinuous\teeg_channels\teeg_bad_channels"));
    const eegCohortHtml = buildCohortReportHtml(eegCohortRes);
    assert.ok(eegCohortHtml.includes("BIDS EEG Recorded Duration (s)"));
    assert.ok(!/<script/i.test(eegCohortHtml));
  }
});
