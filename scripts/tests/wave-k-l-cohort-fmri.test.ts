import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseBidsEventsTsv } from "../../jupyter/src/eeg-bids-models.ts";
import { computeErpAverage, computeErpDifference } from "../../jupyter/src/eeg-dsp.ts";
import {
  parseLabelLut,
  runCohortSummary,
  serializeCohortSummaryTsv,
  type CohortFsLike,
} from "../../jupyter/src/cohort-engine.ts";
import { buildCohortAnalysisNotebook } from "../../jupyter/src/cohort-notebook.ts";
import { buildCohortReportHtml } from "../../jupyter/src/cohort-report.ts";
import {
  checkOverlayGeometry,
  classifyOverlayRule,
  computeContentFingerprint,
  readBoundedFrame0,
  readVoxel,
} from "../../jupyter/src/nifti-slices.ts";
import { compileBidsBatchPlan } from "../../jupyter/src/pipeline-batch.ts";
import { buildEegAnalysisNotebook } from "../../jupyter/src/eeg-notebook.ts";
import {
  escapeSpreadsheetTsvField,
  escapeTsvField,
  unescapeSpreadsheetTsvField,
  unescapeTsvField,
} from "../../jupyter/src/qc-report.ts";
import {
  computeGlobalFmriQc,
  computeGlobalFmriQcAsync,
  computeMultiLabelRoiStats,
  computeRobustWindowRange,
  computeVoxelTsnr,
  formatMultiLabelRoiCsv,
} from "../../src/niivue/analysis.ts";
import {
  deriveDwiSidecarPaths,
  inspectDwiSidecars,
  MAX_DWI_SIDECAR_BYTES,
  parseBvalText,
  parseBvecText,
} from "../../src/niivue/dwi.ts";
import { listOpenNeuroDataset, normalizeOpenNeuroPrefix } from "../../src/jupyter/openneuro.ts";
import { commitUniqueMemoryOutput, validateNiimathQuickOpInput } from "../../src/jupyter/niimath-ops.ts";
import { deleteWorkspaceEntrySafe, inspectWorkspaceUsage } from "../../src/storage/workspace-usage.ts";
import { installTutorialNotebook, TUTORIALS } from "../../src/jupyter/tutorials.ts";
import { findToolDescriptor, TOOL_DESCRIPTORS } from "../../src/tools/registry.ts";
import type { BridgeToolDescriptor } from "../../jupyter/src/bridge.ts";
import { Workspace } from "../../src/app/files.ts";
import { buildArgv, resolveOutputs } from "../../src/container/descriptor.ts";
import { resolvePublicS3DestPath } from "../../src/jupyter/connectors.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";

test("Wave K: Storage breakdown/safe delete, OpenNeuro prefix narrowing, EEG ERP + CPython parity, NiiVue multi-label ROI/Auto-Window/WASM niimath, BIDS Cohort Summary + CPython parity, 15 arm64 descriptors, and Tutorial 07", async () => {
  // ---------------------------------------------------------------------------
  // 13. Wave K: K4 Storage/Delete, K2a OpenNeuro Prefix, K2b ERP + CPython parity,
  //     K2c NiiVue Multi-Label ROI / Auto-Window / WASM niimath validation,
  //     K1 BIDS Cohort Summary + CPython parity, K3 Verified arm64 Descriptors & Tutorial 07
  // ---------------------------------------------------------------------------
  {
    const { Workspace } = await import("../../src/app/files.ts");
    const { LocalMemoryFs } = await import("../../src/storage/memory-fs.ts");

    // 13a. Wave K4: inspectWorkspaceUsage & deleteWorkspaceEntrySafe
    const mem = new LocalMemoryFs();
    const ws = new Workspace(mem);
    await ws.write("study/scan.nii", new Uint8Array(1024));
    await ws.write("notes.txt", new TextEncoder().encode("hello"));
    await ws.write("locked_repo/.git/index.lock", new Uint8Array(4));
    await ws.write("locked_repo/data.bin", new Uint8Array(64));
    await ws.write("projects/study/.git/index.lock", new Uint8Array(4));
    await ws.write("projects/study/notes.md", new Uint8Array(32));
    await ws.write(".neurodesk-niivue/sidecar.json", new Uint8Array(16));
    mem.symlink("/link_to_scan", "/study/scan.nii");
    // Simulate a mounted host folder
    await ws.write("host_mount/inside.txt", new Uint8Array(32));
    ws.folders.set("host_mount", {} as never);

    const usage = inspectWorkspaceUsage(ws, { busyPaths: new Set(["notes.txt"]) });
    assert.deepEqual(usage.mountedFolders, ["host_mount"], "Mounted folder must be listed separately");
    assert.ok(!usage.entries.some((e) => e.path === "host_mount"), "Mounted folder must never appear as deletable memory entry");
    assert.ok(!usage.entries.some((e) => e.path === "link_to_scan"), "Symlinks must never be counted/deletable");
    const studyEntry = usage.entries.find((e) => e.path === "study");
    assert.ok(studyEntry && studyEntry.bytes === 1024 && studyEntry.deletable, "Regular folder must be counted and deletable");
    assert.equal(usage.entries.find((e) => e.path === "notes.txt")?.deletable, false, "Busy path must not be deletable");
    assert.equal(usage.entries.find((e) => e.path === "locked_repo")?.deletable, false, "Active .git/index.lock must block deletion");
    assert.equal(usage.entries.find((e) => e.path === "projects")?.deletable, false, "Nested subtree .git/index.lock must block deleting parent");
    assert.equal(usage.entries.find((e) => e.path === ".neurodesk-niivue")?.deletable, false, "Protected internal dir must block deletion");

    await assert.rejects(
      () => deleteWorkspaceEntrySafe(ws, { path: "host_mount", expectedBytes: 32, expectedMtimeMs: 0 }),
      /mounted host folder/i,
    );
    await assert.rejects(
      () => deleteWorkspaceEntrySafe(ws, { path: "host_mount/inside.txt", expectedBytes: 32, expectedMtimeMs: 0 }),
      /mounted host folder/i,
    );
    await assert.rejects(
      () => deleteWorkspaceEntrySafe(ws, { path: "study", expectedBytes: 1024, expectedMtimeMs: studyEntry!.mtimeMs, isReadonlyTab: true }),
      /write lock/i,
    );
    await assert.rejects(
      () => deleteWorkspaceEntrySafe(ws, { path: "study", expectedBytes: 999, expectedMtimeMs: studyEntry!.mtimeMs }),
      /changed since/i,
    );
    await assert.rejects(
      () => deleteWorkspaceEntrySafe(ws, { path: "link_to_scan", expectedBytes: 0, expectedMtimeMs: 0 }),
      /symlink/i,
    );
    await assert.rejects(
      () => deleteWorkspaceEntrySafe(ws, { path: "locked_repo", expectedBytes: 68, expectedMtimeMs: 0 }),
      /Git index lock/i,
    );
    const projEntry = usage.entries.find((e) => e.path === "projects")!;
    await assert.rejects(
      () => deleteWorkspaceEntrySafe(ws, { path: "projects", expectedBytes: projEntry.bytes, expectedMtimeMs: projEntry.mtimeMs }),
      /nested Git index lock/i,
    );
    const delRes = await deleteWorkspaceEntrySafe(ws, {
      path: "study",
      expectedBytes: studyEntry!.bytes,
      expectedMtimeMs: studyEntry!.mtimeMs,
    });
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.freedBytes, 1024);
    assert.equal(await ws.exists("study"), false);

    // 13b. Wave K2a: OpenNeuro prefix narrowing + ancestor inheritance + boundary safety
    assert.equal(normalizeOpenNeuroPrefix("sub-01"), "sub-01/");
    assert.equal(normalizeOpenNeuroPrefix("sub-01/ses-01/"), "sub-01/ses-01/");
    assert.equal(normalizeOpenNeuroPrefix("  "), "");
    assert.throws(() => normalizeOpenNeuroPrefix("../etc"), /Invalid OpenNeuro prefix/);
    assert.throws(() => normalizeOpenNeuroPrefix("/sub-01"), /Invalid OpenNeuro prefix/);
    assert.throws(() => normalizeOpenNeuroPrefix("sub-01\\anat"), /Invalid OpenNeuro prefix/);

    const origFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(urlStr);
      const u = new URL(urlStr);
      const pref = u.searchParams.get("prefix") ?? "";
      const delim = u.searchParams.get("delimiter") ?? "";
      const makeXml = (keys: string[], isTrunc = false) =>
        `<ListBucketResult><IsTruncated>${isTrunc}</IsTruncated>` +
        keys.map((k) => `<Contents><Key>${k}</Key><Size>123</Size></Contents>`).join("") +
        `</ListBucketResult>`;
      if (pref === "ds000001/" && delim === "/") {
        return new Response(makeXml(["ds000001/dataset_description.json", "ds000001/participants.tsv"]));
      }
      if (pref === "ds000001/sub-01/" && delim === "/") {
        return new Response(makeXml(["ds000001/sub-01/sub-01_sessions.tsv"]));
      }
      if (pref === "ds000001/sub-01/ses-01/" && !delim) {
        return new Response(makeXml(["ds000001/sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz"]));
      }
      return new Response(makeXml([]));
    }) as typeof fetch;
    try {
      const narrowed = await listOpenNeuroDataset("ds000001", 50, "sub-01/ses-01");
      assert.equal(narrowed.prefix, "sub-01/ses-01/");
      assert.equal(narrowed.truncated, false);
      const paths = narrowed.files.map((f) => f.path);
      assert.ok(paths.includes("dataset_description.json"), "Root BIDS metadata must be preserved via delimiter=/");
      assert.ok(paths.includes("participants.tsv"), "Root participants.tsv must be preserved");
      assert.ok(paths.includes("sub-01/sub-01_sessions.tsv"), "Subject-level ancestor TSV must be preserved");
      assert.ok(paths.includes("sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz"), "Target subtree scan must be present");
      assert.ok(requestedUrls.some((r) => r.includes("prefix=ds000001%2F") && r.includes("delimiter=%2F")));
      assert.ok(requestedUrls.some((r) => r.includes("prefix=ds000001%2Fsub-01%2Fses-01%2F") && !r.includes("delimiter=")));
    } finally {
      globalThis.fetch = origFetch;
    }

    // 13c. Wave K2b: computeErpAverage + CPython execution parity of EEG ERP notebook
    const erpFs = 100;
    const nPre = 20; // 200 ms
    const nPost = 80; // 800 ms
    const nSamp = nPre + nPost + 1;
    const makeCleanEpoch = (dcOffset: number, peakUv: number) => {
      const arr = new Float64Array(nSamp).fill(dcOffset);
      arr[nPre + 30] = dcOffset + peakUv; // exact 300 ms peak
      return arr;
    };
    const artifactEp = new Float64Array(nSamp).fill(0);
    artifactEp[nPre + 10] = 220; // > 150 uV peak-to-peak
    const nanEp = new Float64Array(nSamp).fill(0);
    nanEp[5] = Number.NaN;
    const erpRes = computeErpAverage(
      [makeCleanEpoch(10, 40), makeCleanEpoch(-5, 44), makeCleanEpoch(0, 36), artifactEp, nanEp],
      { fs: erpFs, preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150 },
      { totalEvents: 6, skippedBoundary: 1 },
    );
    assert.equal(erpRes.available, true);
    assert.equal(erpRes.acceptedEpochs, 3);
    assert.equal(erpRes.rejectedArtifact, 1);
    assert.equal(erpRes.skippedBoundary, 2); // 1 passed + 1 NaN epoch
    assert.ok(Math.abs(erpRes.peakLatencyMs - 300) < 1e-6, `Expected 300 ms peak, got ${erpRes.peakLatencyMs}`);
    assert.ok(Math.abs(erpRes.peakAmplitudeUv - 40) < 1e-6, `Expected 40 uV peak, got ${erpRes.peakAmplitudeUv}`);

    const zeroErp = computeErpAverage([artifactEp], { fs: erpFs, rejectPeakToPeakUv: 100 });
    assert.equal(zeroErp.available, false);
    assert.equal(zeroErp.acceptedEpochs, 0);
    assert.equal(zeroErp.rejectedArtifact, 1);

    const runGeneratedPython = (cellsCode: string): { ranMath: boolean; stdout: string } => {
      const pyWrapper = [
        "import sys, types, importlib.util",
        "code = sys.stdin.read()",
        "compile(code, '<generated-notebook>', 'exec')",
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
        "exec(compile(code, '<generated-notebook>', 'exec'), {})",
      ].join("\n");
      const stdout = execFileSync("python3", ["-c", pyWrapper], {
        input: cellsCode,
        encoding: "utf-8",
      });
      return { ranMath: !stdout.includes("SYNTAX_ONLY_OK"), stdout };
    };

    // CPython execution parity for EEG notebook ERP cell (on a real temp BrainVision + events.tsv)
    const pyTmp = mkdtempSync(join(tmpdir(), "nd-wavek-"));
    try {
      const sf = 100;
      const totalPts = 10 * sf; // 10 seconds
      const samples = new Float32Array(totalPts);
      // 3 clean events at 1.0s, 3.0s, 5.0s (+30 uV peak at +300 ms) + 1 artifact at 7.0s (+250 uV)
      for (const t0 of [1.0, 3.0, 5.0]) {
        const idx = Math.round((t0 + 0.3) * sf);
        samples[idx] = 30.0;
      }
      samples[Math.round((7.0 + 0.2) * sf)] = 250.0;
      writeFileSync(join(pyTmp, "sub-01_eeg.eeg"), Buffer.from(samples.buffer));
      writeFileSync(
        join(pyTmp, "sub-01_eeg.vhdr"),
        [
          "Brain Vision Data Exchange Header File Version 1.0",
          "[Common Infos]",
          "DataFile=sub-01_eeg.eeg",
          "DataFormat=BINARY",
          "DataOrientation=MULTIPLEXED",
          "NumberOfChannels=1",
          "SamplingInterval=10000",
          "[Binary Infos]",
          "BinaryFormat=IEEE_FLOAT_32",
          "[Channel Infos]",
          "Ch1=Cz,,1,uV",
        ].join("\n"),
      );
      writeFileSync(
        join(pyTmp, "sub-01_events.tsv"),
        "onset\tduration\ttrial_type\n1.0\t0\tstim\n3.0\t0\tstim\n5.0\t0\tstim\n7.0\t0\tstim\n0.05\t0\tstim\n",
      );
      const erpNb = buildEegAnalysisNotebook({
        recordingPath: "sub-01_eeg.vhdr",
        format: "BrainVision",
        montage: "raw",
        startSec: 0,
        windowSec: 6,
        highPassHz: 0,
        lowPassHz: 0,
        notchHz: 0,
        demean: false,
        channels: ["Cz"],
        derivations: [{ label: "Cz", kind: "raw", primary: "Cz" }],
        psdChannel: "Cz",
        eventsTsvPath: "sub-01_events.tsv",
        erp: { channel: "Cz", trialType: "stim", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150 },
      });
      assert.equal(erpNb.cells.length, 4, "EEG notebook with events must include ERP Cell 3");
      const pyScript = [
        ((erpNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
        ((erpNb.cells[2] as { source: string[] }).source).join(""),
        ((erpNb.cells[3] as { source: string[] }).source).join(""),
      ].join("\n\n");
      const erpRun = runGeneratedPython(pyScript);
      if (erpRun.ranMath) {
        assert.ok(
          erpRun.stdout.includes("3 accepted, 1 rejected, 1 boundary") &&
            erpRun.stdout.includes("peak=30.00") &&
            erpRun.stdout.includes("300.0 ms"),
          `Unexpected CPython EEG ERP notebook output:\n${erpRun.stdout}`,
        );
      }

      // Round 1 parity regression: file-only markers & BIDS `value` column + onset sorting
      writeFileSync(
        join(pyTmp, "sub-02_events.tsv"),
        "onset\tduration\tVALUE\n5.0\t0\tS1\n1.0\t0\tS1\n3.0\t0\tS1\n",
      );
      const valErpNb = buildEegAnalysisNotebook({
        recordingPath: "sub-01_eeg.vhdr",
        format: "BrainVision",
        montage: "raw",
        startSec: 0,
        windowSec: 6,
        highPassHz: 0,
        lowPassHz: 0,
        notchHz: 0,
        demean: false,
        channels: ["Cz"],
        derivations: [{ label: "Cz", kind: "raw", primary: "Cz" }],
        psdChannel: "Cz",
        eventsTsvPath: "sub-02_events.tsv",
        erp: { channel: "Cz", trialType: "S1", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150, markerSource: "bids" },
      });
      const valErpRun = runGeneratedPython([
        ((valErpNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
        ((valErpNb.cells[2] as { source: string[] }).source).join(""),
        ((valErpNb.cells[3] as { source: string[] }).source).join(""),
      ].join("\n\n"));
      if (valErpRun.ranMath) {
        assert.ok(valErpRun.stdout.includes("3 accepted, 0 rejected, 0 boundary"), `VALUE column ERP failed:\n${valErpRun.stdout}`);
      }

      // Round 2 parity regression: single-column label selection (trial_type=n/a must NOT fall through to value)
      // and nonfinite onset rejection matching viewer parseBidsEventsTsv().
      writeFileSync(
        join(pyTmp, "sub-03_events.tsv"),
        "onset\tduration\ttrial_type\tvalue\n1.0\t0\tn/a\ttarget\n3.0\t0\ttarget\tother\nnan\t0\ttarget\ttarget\ninf\t0\ttarget\ttarget\n",
      );
      const singleColNb = buildEegAnalysisNotebook({
        recordingPath: "sub-01_eeg.vhdr",
        format: "BrainVision",
        montage: "raw",
        startSec: 0,
        windowSec: 6,
        highPassHz: 0,
        lowPassHz: 0,
        notchHz: 0,
        demean: false,
        channels: ["Cz"],
        derivations: [{ label: "Cz", kind: "raw", primary: "Cz" }],
        psdChannel: "Cz",
        eventsTsvPath: "sub-03_events.tsv",
        erp: { channel: "Cz", trialType: "target", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 150, markerSource: "bids" },
      });
      const singleColRun = runGeneratedPython([
        ((singleColNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
        ((singleColNb.cells[2] as { source: string[] }).source).join(""),
        ((singleColNb.cells[3] as { source: string[] }).source).join(""),
      ].join("\n\n"));
      if (singleColRun.ranMath) {
        assert.ok(
          singleColRun.stdout.includes("1 accepted, 0 rejected, 0 boundary"),
          `Single-column trial_type=n/a & nonfinite onset regression failed:\n${singleColRun.stdout}`,
        );
      }

      const fileOnlyErpNb = buildEegAnalysisNotebook({
        recordingPath: "sub-01_eeg.vhdr",
        format: "BrainVision",
        montage: "raw",
        startSec: 0,
        windowSec: 6,
        highPassHz: 0,
        lowPassHz: 0,
        notchHz: 0,
        demean: false,
        channels: ["Cz"],
        derivations: [{ label: "Cz", kind: "raw", primary: "Cz" }],
        psdChannel: "Cz",
        erp: {
          channel: "Cz",
          trialType: "Stim",
          preSec: 0.2,
          postSec: 0.8,
          rejectPeakToPeakUv: 150,
          markerSource: "file",
          fileEvents: [{ onsetSec: 5.0, label: "Stim" }, { onsetSec: 1.0, label: "Stim" }],
        },
      });
      assert.equal(fileOnlyErpNb.cells.length, 4, "File-marker-only EEG notebook must still include ERP Cell 3");
      const fileErpRun = runGeneratedPython([
        ((fileOnlyErpNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
        ((fileOnlyErpNb.cells[2] as { source: string[] }).source).join(""),
        ((fileOnlyErpNb.cells[3] as { source: string[] }).source).join(""),
      ].join("\n\n"));
      if (fileErpRun.ranMath) {
        assert.ok(fileErpRun.stdout.includes("2 accepted, 0 rejected, 0 boundary"), `File-marker ERP failed:\n${fileErpRun.stdout}`);
      }

      // 13d. Wave K2c: Multi-Label ROI stats, Robust 2%-98% Auto-Window, WASM niimath validation
      const roiVol = {
        id: "v1",
        hdr: { dims: [3, 4, 4, 4, 1], pixDims: [1, 2, 2, 2, 1], xyzt_units: 2, datatypeCode: 16 },
        img: new Float32Array(64).map((_, i) => i * 10),
      };
      const drawBm = new Uint8Array(64);
      drawBm[1] = 1; // val 10
      drawBm[3] = 1; // val 30 -> mean 20, ddof=0 std 10
      drawBm[5] = 2; // val 50
      const multiRoi = computeMultiLabelRoiStats(roiVol, drawBm, 0);
      assert.equal(multiRoi.length, 2);
      assert.equal(multiRoi[0].label, 1);
      assert.equal(multiRoi[0].volumeMm3, 16);
      assert.ok(Math.abs(multiRoi[0].mean - 20) < 1e-6);
      assert.ok(Math.abs(multiRoi[0].std - 10) < 1e-6);
      const csvText = formatMultiLabelRoiCsv(multiRoi);
      assert.ok(csvText.startsWith("label,frame,voxel_count,") && csvText.includes("\n1,0,2,2,16,20,10,10,30\n"));

      // 80% zeros + 20% foreground [100..199] -> zeros excluded
      const bgZeroImg = new Float32Array(1000);
      for (let i = 0; i < 200; i++) bgZeroImg[800 + i] = 100 + i;
      const autoWin = computeRobustWindowRange(
        { id: "w1", hdr: { dims: [3, 10, 10, 10, 1], datatypeCode: 16 }, img: bgZeroImg },
        0,
      );
      assert.ok(autoWin && autoWin.excludedZeros === true);
      assert.ok(autoWin.calMin >= 100 && autoWin.calMin <= 110, `Unexpected autoWin.calMin: ${autoWin.calMin}`);
      assert.ok(autoWin.calMax >= 290 && autoWin.calMax <= 300, `Unexpected autoWin.calMax: ${autoWin.calMax}`);

      const constWin = computeRobustWindowRange(
        { id: "w2", hdr: { dims: [3, 4, 4, 4, 1], datatypeCode: 16 }, img: new Float32Array(64).fill(1e4) },
        0,
      );
      assert.ok(constWin && Number.isFinite(constWin.calMin) && Math.fround(constWin.calMax) > Math.fround(constWin.calMin));

      // WASM niimath input validation & synchronous atomic unique output commit (Sol #2)
      assert.throws(() => validateNiimathQuickOpInput(ws, "host_mount/a.nii.gz"), /mounted host folder/i);
      assert.throws(() => validateNiimathQuickOpInput(ws, "notes.txt"), /only support \.nii/i);
      assert.throws(() => validateNiimathQuickOpInput(ws, "a.nii.gz", { isReadonlyTab: true }), /write lock/i);
      const outA = commitUniqueMemoryOutput(ws, "", "brain_smooth2mm", ".nii.gz", new Uint8Array([1, 2, 3]));
      const outB = commitUniqueMemoryOutput(ws, "", "brain_smooth2mm", ".nii.gz", new Uint8Array([4, 5, 6]));
      assert.equal(outA, "brain_smooth2mm.nii.gz");
      assert.equal(outB, "brain_smooth2mm_1.nii.gz");
      assert.deepEqual([...await ws.read(outA)], [1, 2, 3], "First atomic quick-op output must never be overwritten");
      assert.deepEqual([...await ws.read(outB)], [4, 5, 6], "Second atomic quick-op output must preserve its own bytes");

      // 13e. Wave K1: BIDS Cohort Summary + CPython Group Analysis Notebook Parity
      const makeSimpleNifti = (vals: Float32Array, dims: [number, number, number], affineDiag = 2): Uint8Array => {
        const buf = new Uint8Array(352 + vals.byteLength);
        const dv = new DataView(buf.buffer);
        dv.setInt32(0, 348, true);
        dv.setInt16(40, 3, true);
        dv.setInt16(42, dims[0], true);
        dv.setInt16(44, dims[1], true);
        dv.setInt16(46, dims[2], true);
        dv.setInt16(48, 1, true);
        dv.setInt16(70, 16, true); // FLOAT32
        dv.setInt16(72, 32, true);
        dv.setFloat32(76, 1, true);
        dv.setFloat32(80, affineDiag, true);
        dv.setFloat32(84, affineDiag, true);
        dv.setFloat32(88, affineDiag, true);
        dv.setFloat32(108, 352, true);
        dv.setFloat32(112, 1, true);
        dv.setFloat32(116, 0, true);
        buf[123] = 2; // mm
        dv.setInt16(254, 1, true); // sform_code = 1
        dv.setFloat32(280, affineDiag, true);
        dv.setFloat32(300, affineDiag, true);
        dv.setFloat32(320, affineDiag, true);
        buf.set([110, 43, 49, 0], 344); // "n+1\0"
        new Uint8Array(buf.buffer, 352).set(new Uint8Array(vals.buffer, vals.byteOffset, vals.byteLength));
        return buf;
      };

      const cohortMem = new LocalMemoryFs();
      const cohortWs = new Workspace(cohortMem);
      // sub-01: negative values [-4, -2, 0, 2] inside mask -> mean = -1, std(ddof=0) = sqrt(5) ≈ 2.236068
      const sub01Scan = makeSimpleNifti(new Float32Array([-4, -2, 0, 2, 0, 0, 0, 0]), [2, 2, 2], 2);
      const sub01Mask = makeSimpleNifti(new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]), [2, 2, 2], 2);
      const sub02Scan = makeSimpleNifti(new Float32Array([10, 10, 10, 10, 0, 0, 0, 0]), [2, 2, 2], 2);
      const sub02Mask = makeSimpleNifti(new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]), [2, 2, 2], 2);
      const sub03Scan = makeSimpleNifti(new Float32Array([20, 20, 20, 20, 0, 0, 0, 0]), [2, 2, 2], 2);
      const sub03BadMask = makeSimpleNifti(new Float32Array([1, 1, 1, 1, 1, 1, 1, 1]), [2, 2, 2], 3); // affine mismatch!
      const sub04Scan = makeSimpleNifti(new Float32Array([5, 7, 9, 11, 0, 0, 0, 0]), [2, 2, 2], 2);
      const sub04Mask = makeSimpleNifti(new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]), [2, 2, 2], 2);

      await cohortWs.write("study/sub-01/anat/sub-01_T1w.nii", sub01Scan);
      await cohortWs.write("study/sub-01/anat/sub-01_T1w_mask.nii", sub01Mask);
      await cohortWs.write("study/sub-02/anat/sub-02_T1w.nii", sub02Scan);
      await cohortWs.write("study/sub-02/anat/sub-02_T1w_mask.nii", sub02Mask);
      await cohortWs.write("study/sub-03/anat/sub-03_T1w.nii", sub03Scan);
      await cohortWs.write("study/sub-03/anat/sub-03_T1w_mask.nii", sub03BadMask);
      await cohortWs.write("study/sub-04/anat/sub-04_T1w.nii", sub04Scan);
      await cohortWs.write("study/sub-04/anat/sub-04_T1w_mask.nii", sub04Mask);
      await cohortWs.write(
        "study/participants.tsv",
        new TextEncoder().encode("participant_id\tgroup\tage\tnote\tlit1\tlit2\nsub-01\tctrl\t25\t=CMD()\t''x\t' =x\nsub-02\tctrl\t30\tok\tok\tok\nsub-03\tpat\t28\tok\tok\tok\nsub-04\tpat\t32\t+evil\tok\tok\n"),
      );
      // Use QC Gallery's EXACT real header columns (`size_bytes`, `mtime_ms`, `fingerprint`, `overlay_path`, `overlay_fingerprint`, `tsv_format`)!
      await cohortWs.write(
        "study/qc_ratings.tsv",
        new TextEncoder().encode(
          [
            "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint\ttsv_format",
            `study/sub-01/anat/sub-01_T1w.nii\tsub-01\tpass\tclean\t2x2x2\t2x2x2\t${sub01Scan.byteLength}\t0\t2026-01-01\t\tstudy/sub-01/anat/sub-01_T1w_mask.nii\t\tspreadsheet-v1`,
            `study/sub-02/anat/sub-02_T1w.nii\tsub-02\tfail\tmotion\t2x2x2\t2x2x2\t${sub02Scan.byteLength}\t0\t2026-01-01\t\t\t\tspreadsheet-v1`,
            `study/sub-03/anat/sub-03_T1w.nii\tsub-03\tpass\tok\t2x2x2\t2x2x2\t${sub03Scan.byteLength}\t0\t2026-01-01\t\t\t\tspreadsheet-v1`,
            `study/sub-04/anat/sub-04_T1w.nii\tsub-04\tpass\t'=HYPERLINK()\t2x2x2\t2x2x2\t99999\t0\t2026-01-01\t\t\t\tspreadsheet-v1`,
          ].join("\n") + "\n",
        ),
      );

      const readRangeCalls: string[] = [];
      const cohortFs: CohortFsLike = {
        async list(p) {
          return (await cohortWs.list(p)).map((e) => ({ name: e.name, path: e.path, dir: e.dir }));
        },
        async stat(p) {
          const st = await cohortWs.stat(p);
          return { dir: st.type === "dir", size: st.size ?? 0, mtimeMs: st.mtimeMs ?? 0 };
        },
        async read(p) {
          return cohortWs.read(p);
        },
        async readRange(p, offset, length) {
          readRangeCalls.push(p);
          const all = await cohortWs.read(p);
          return all.subarray(offset, offset + length);
        },
      };

      const cohortDeps = {
        readBoundedFrame0,
        readVoxel,
        computeContentFingerprint,
        checkOverlayGeometry,
        classifyOverlayRule,
        escapeTsvField,
        unescapeTsvField,
        escapeSpreadsheetTsvField,
        unescapeSpreadsheetTsvField,
      };
      const cohortRes = await runCohortSummary(cohortFs, cohortDeps, {
        root: "study",
        maskMode: "paired_mask",
        excludeQcFail: true,
        hasUnsavedQcDrafts: true,
      });
      assert.equal(cohortRes.rows.length, 4);
      assert.ok(cohortRes.warnings.some((w) => w.includes("Unsaved QC Gallery draft")));
      assert.ok(!readRangeCalls.some((p) => p.includes("sub-02")), "QC-failed sub-02 must be excluded BEFORE loading voxels");
      const r1 = cohortRes.rows.find((r) => r.participantId === "sub-01")!;
      const r2 = cohortRes.rows.find((r) => r.participantId === "sub-02")!;
      const r3 = cohortRes.rows.find((r) => r.participantId === "sub-03")!;
      const r4 = cohortRes.rows.find((r) => r.participantId === "sub-04")!;
      assert.equal(r1.included, true);
      assert.equal(r1.volumeMm3, 32); // 4 voxels * 2^3 mm^3
      assert.ok(Math.abs(r1.mean - -1) < 1e-6);
      assert.ok(Math.abs(r1.std - Math.sqrt(5)) < 1e-5);
      assert.equal(r2.included, false);
      assert.equal(r2.excludedReason, "qc_fail");
      assert.equal(r3.included, false);
      assert.equal(r3.excludedReason, "geometry_mismatch");
      assert.equal(r4.qcStatus, "stale", "Size mismatch must flag sub-04 QC as stale");
      assert.equal(r4.included, true, "Stale QC stays included unless excludeQcStale is checked");

      const groupTsv = serializeCohortSummaryTsv(cohortRes, cohortDeps);
      assert.ok(groupTsv.includes("\t-1\t"), "Negative numeric mean must stay raw numeric -1, NEVER quoted '-1");
      assert.ok(groupTsv.includes("\t'=CMD()"), "Adversarial formula text cell must be spreadsheet-escaped");
      assert.ok(groupTsv.includes("\t'+evil"), "Adversarial + text cell must be spreadsheet-escaped");

      // Execute generated Cohort Analysis Notebook in CPython to verify end-to-end parity!
      writeFileSync(join(pyTmp, "group_summary.tsv"), groupTsv, "utf-8");
      const cohortNb = buildCohortAnalysisNotebook({
        root: "study",
        summaryTsvPath: "group_summary.tsv",
        metricColumn: "mean",
      });
      const cohortPy = [
        ((cohortNb.cells[1] as { source: string[] }).source).join("").replaceAll('/data/', `${pyTmp}/`),
        ((cohortNb.cells[2] as { source: string[] }).source).join(""),
        "assert len(included) == 2 and included[0]['p_note'] == '=CMD()' and included[1]['p_note'] == '+evil'",
        "assert included[0]['p_lit1'] == \"''x\" and included[0]['p_lit2'] == \"' =x\", f'Bad spreadsheet roundtrip: {included[0]}'",
        "assert included[0]['scan_path'] == 'study/sub-01/anat/sub-01_T1w.nii'",
        "assert abs(included[0]['mean'] - (-1.0)) < 1e-6",
        "print('COHORT_PARITY_OK')",
      ].join("\n\n");
      const cohortRun = runGeneratedPython(cohortPy);
      if (cohortRun.ranMath) {
        assert.ok(
          cohortRun.stdout.includes("Total scans: 4 | Included: 2 | Excluded: 2") &&
            cohortRun.stdout.includes("COHORT_PARITY_OK"),
          `Unexpected CPython Cohort notebook output:\n${cohortRun.stdout}`,
        );
      }

      // Round 1 Cohort regressions: strict mask stem boundary (run-1 vs run-10, T1w vs T2w),
      // ambiguous mask rejection, changed overlay_path staleness, and formula-like path escaping!
      const edgeMem = new LocalMemoryFs();
      const edgeWs = new Workspace(edgeMem);
      const makeFloat64Nii = (vals: Float64Array) => {
        const buf = new Uint8Array(352 + vals.byteLength);
        const dv = new DataView(buf.buffer);
        dv.setInt32(0, 348, true);
        dv.setInt16(40, 3, true);
        dv.setInt16(42, 2, true);
        dv.setInt16(44, 2, true);
        dv.setInt16(46, 2, true);
        dv.setInt16(48, 1, true);
        dv.setInt16(70, 64, true); // FLOAT64
        dv.setInt16(72, 64, true);
        dv.setFloat32(76, 1, true);
        dv.setFloat32(80, 1, true);
        dv.setFloat32(84, 1, true);
        dv.setFloat32(88, 1, true);
        dv.setFloat32(108, 352, true);
        dv.setFloat32(112, 1, true);
        dv.setFloat32(116, 0, true);
        buf[123] = 2;
        dv.setInt16(254, 1, true);
        dv.setFloat32(280, 1, true);
        dv.setFloat32(300, 1, true);
        dv.setFloat32(320, 1, true);
        buf.set([110, 43, 49, 0], 344);
        new Uint8Array(buf.buffer, 352).set(new Uint8Array(vals.buffer, vals.byteOffset, vals.byteLength));
        return buf;
      };
      // Huge float64 values > float32 max (1e40) would overflow to Infinity in Float32Array!
      const f64Scan = makeFloat64Nii(new Float64Array([1e40, 2e40, 3e40, 4e40, 0, 0, 0, 0]));
      await edgeWs.write("=formula_root/sub-01/anat/sub-01_run-1_T1w.nii", sub01Scan);
      await edgeWs.write("=formula_root/sub-01/anat/sub-01_run-10_T1w_mask.nii", sub01Mask); // must NOT match run-1!
      await edgeWs.write("=formula_root/sub-01/anat/sub-01_T2w_mask.nii", sub01Mask); // must NOT match T1w!
      await edgeWs.write("=formula_root/sub-05/anat/sub-05_T1w.nii", sub01Scan);
      await edgeWs.write("=formula_root/sub-05/anat/sub-05_run-2_desc-brain_mask.nii", sub01Mask); // extra acquisition entity run-2 must NOT match!
      await edgeWs.write("=formula_root/sub-07/anat/sub-07_T1w.nii", sub01Scan);
      await edgeWs.write("=formula_root/sub-07/anat/sub-07_T2w_desc-brain_mask.nii", sub01Mask); // T2w derivative mask must NOT match T1w!
      await edgeWs.write("=formula_root/sub-06/anat/sub-06_T1w.nii", sub01Scan);
      await edgeWs.write("=formula_root/sub-06/anat/sub-06_T1w_mask.nii", sub01Mask);
      await edgeWs.write("=formula_root/sub-02/anat/sub-02_T1w.nii", sub01Scan);
      await edgeWs.write("=formula_root/sub-02/anat/sub-02_T1w_desc-a_mask.nii", sub01Mask);
      await edgeWs.write("=formula_root/sub-02/anat/sub-02_T1w_desc-b_mask.nii", sub01Mask); // ambiguous tie!
      await edgeWs.write("=formula_root/sub-03/anat/sub-03_T1w.nii", sub01Scan);
      await edgeWs.write("=formula_root/sub-03/anat/sub-03_T1w_mask.nii", sub01Mask);
      await edgeWs.write("=formula_root/sub-04/anat/sub-04_T1w.nii", f64Scan);
      await edgeWs.write(
        "=formula_root/qc_ratings.tsv",
        new TextEncoder().encode(
          [
            "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint\ttsv_format",
            `=formula_root/sub-03/anat/sub-03_T1w.nii\tsub-03\tpass\tok\t2x2x2\t2x2x2\t${sub01Scan.byteLength}\t0\t2026-01-01\t\t=formula_root/sub-03/anat/old_other_mask.nii\t\tspreadsheet-v1`,
            `=formula_root/sub-06/anat/sub-06_T1w.nii\tsub-06\tpass\tok\t2x2x2\t2x2x2\t${sub01Scan.byteLength}\t0\t2026-01-01\tsha256:deadbeef0000\t\t\tspreadsheet-v1`,
          ].join("\n") + "\n",
        ),
      );
      const edgeReadRanges: string[] = [];
      const edgeFs: CohortFsLike = {
        async list(p) { return (await edgeWs.list(p)).map((e) => ({ name: e.name, path: e.path, dir: e.dir })); },
        async stat(p) { const st = await edgeWs.stat(p); return { dir: st.type === "dir", size: st.size ?? 0, mtimeMs: st.mtimeMs ?? 0 }; },
        async read(p) { return edgeWs.read(p); },
        async readRange(p, offset, length) { edgeReadRanges.push(p); return (await edgeWs.read(p)).subarray(offset, offset + length); },
      };
      const edgePaired = await runCohortSummary(edgeFs, cohortDeps, {
        root: "=formula_root",
        maskMode: "paired_mask",
        excludeQcStale: true,
      });
      assert.equal(edgePaired.rows.find((r) => r.participantId === "sub-01")?.excludedReason, "mask_missing", "run-10 & T2w masks must not pair with run-1 T1w");
      assert.equal(edgePaired.rows.find((r) => r.participantId === "sub-05")?.excludedReason, "mask_missing", "run-2 derivative mask must not pair with run-less sub-05_T1w");
      assert.equal(edgePaired.rows.find((r) => r.participantId === "sub-07")?.excludedReason, "mask_missing", "T2w_desc-brain_mask must not pair with T1w");
      assert.equal(edgePaired.rows.find((r) => r.participantId === "sub-02")?.excludedReason, "mask_ambiguous", "Tied masks must surface mask_ambiguous");
      const e3 = edgePaired.rows.find((r) => r.participantId === "sub-03")!;
      assert.equal(e3.qcStatus, "stale", "Changed overlay_path must flag rating stale");
      assert.equal(e3.excludedReason, "qc_stale", "Exclude stale must exclude changed overlay_path");
      const e6 = edgePaired.rows.find((r) => r.participantId === "sub-06")!;
      assert.equal(e6.qcStatus, "stale", "Fingerprinted rating with blank overlay_path must become stale when paired with a mask");
      assert.equal(e6.excludedReason, "qc_stale");
      assert.ok(!edgeReadRanges.some((p) => p.includes("sub-06")), "Stale blank-overlay sub-06 must be excluded BEFORE loading voxels");
      const edgeTsv = serializeCohortSummaryTsv(edgePaired, cohortDeps);
      assert.ok(edgeTsv.includes("\t'=formula_root/sub-01/anat/sub-01_run-1_T1w.nii\t"), "Formula-like scan_path must be spreadsheet-escaped");

      // Opus R3 blocking regression: fingerprinted rating with sibling overlay_path MUST stay `pass` (NOT stale)
      // in maskless `nonzero_voxels` mode even when `excludeQcStale: true`!
      const sub03Fp = await computeContentFingerprint(
        sub01Scan.byteLength,
        sub01Scan.subarray(0, 348),
        sub01Scan.subarray(352),
      );
      await edgeWs.write(
        "=formula_root/qc_ratings.tsv",
        new TextEncoder().encode(
          [
            "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint\ttsv_format",
            `=formula_root/sub-03/anat/sub-03_T1w.nii\tsub-03\tpass\tok\t2x2x2\t2x2x2\t${sub01Scan.byteLength}\t0\t2026-01-01\t${sub03Fp}\t=formula_root/sub-03/anat/sub-03_T1w_mask.nii\t\tspreadsheet-v1`,
          ].join("\n") + "\n",
        ),
      );
      const masklessRes = await runCohortSummary(edgeFs, cohortDeps, {
        root: "=formula_root",
        maskMode: "nonzero_voxels",
        excludeQcStale: true,
      });
      const m3 = masklessRes.rows.find((r) => r.participantId === "sub-03")!;
      assert.equal(m3.qcStatus, "pass", "Unchanged fingerprinted scan with sibling overlay_path must stay pass in nonzero_voxels mode");
      assert.equal(m3.included, true, "Unchanged scan must remain included in nonzero_voxels mode with excludeQcStale: true");

      // Sol R3 #2 regression: cancelling inside fs.list must return cancelled: true AND skip participants.tsv/qc_ratings.tsv I/O!
      let cancelNow = false;
      const cancelIoCalls: string[] = [];
      const cancelFs: CohortFsLike = {
        async list(p) {
          cancelNow = true;
          return edgeFs.list(p);
        },
        async stat(p) {
          cancelIoCalls.push(`stat:${p}`);
          return edgeFs.stat(p);
        },
        async read(p) {
          cancelIoCalls.push(`read:${p}`);
          return edgeFs.read(p);
        },
        async readRange(p, offset, length) {
          cancelIoCalls.push(`range:${p}`);
          return edgeFs.readRange(p, offset, length);
        },
      };
      const cancelledWalk = await runCohortSummary(cancelFs, cohortDeps, {
        root: "=formula_root",
        isCancelled: () => cancelNow,
      });
      assert.equal(cancelledWalk.cancelled, true, "Cancellation during fs.list must report cancelled: true");
      assert.deepEqual(cancelIoCalls, [], "Cancellation during fs.list must not stat/read metadata TSVs or scans");

      // Path-style S3 shared destination resolution check (Sol R2 #4 + Opus R3 nit)
      assert.equal(
        resolvePublicS3DestPath("https://s3.amazonaws.com/openneuro.org", "ds000001/a.nii"),
        "s3-openneuro.org/ds000001/a.nii",
      );

      // Verify Float64Array preserves >float32-max quantiles cleanly
      const edgeF64 = await runCohortSummary(edgeFs, cohortDeps, { root: "=formula_root", maskMode: "nonzero_voxels" });
      const e4 = edgeF64.rows.find((r) => r.participantId === "sub-04")!;
      assert.ok(Number.isFinite(e4.median) && Math.abs(e4.median - 2.5e40) / 2.5e40 < 1e-12, `Float64 median overflowed: ${e4.median}`);
      assert.ok(Number.isFinite(e4.iqr) && Math.abs(e4.iqr - 1.5e40) / 1.5e40 < 1e-12, `Float64 IQR overflowed: ${e4.iqr}`);
    } finally {
      rmSync(pyTmp, { recursive: true, force: true });
    }

    // 13f. Wave K3: Verified arm64 Boutiques Descriptors (>= 15, now 17 in Wave L) & Tutorial 07
    assert.ok(TOOL_DESCRIPTORS.length >= 15, `Expected >= 15 Boutiques descriptors, got ${TOOL_DESCRIPTORS.length}`);
    for (const id of ["synthstrip", "fsl-fslreorient2std", "dwidenoise2"]) {
      const d = findToolDescriptor(id);
      assert.ok(d, `Missing new arm64 descriptor "${id}"`);
    }
    const ssArgv = buildArgv(findToolDescriptor("synthstrip")!, {
      input: "t1.nii.gz",
      output: "ss_brain.nii.gz",
      mask: "ss_mask.nii.gz",
      border: 2,
      no_csf: true,
    });
    assert.deepEqual(ssArgv, ["mri_synthstrip", "-i", "t1.nii.gz", "-o", "ss_brain.nii.gz", "-m", "ss_mask.nii.gz", "-b", "2", "--no-csf"]);
    assert.equal(resolveOutputs(findToolDescriptor("synthstrip")!, { input: "t1.nii.gz", output: "ss_brain.nii.gz", mask: "ss_mask.nii.gz" }).length, 2);

    const reoArgv = buildArgv(findToolDescriptor("fsl-fslreorient2std")!, {
      input: "t1.nii.gz",
      output: "reo.nii.gz",
      matrix: "reo.mat",
    });
    assert.deepEqual(reoArgv, ["fslreorient2std", "-m", "reo.mat", "t1.nii.gz", "reo.nii.gz"]);

    const dwiArgv = buildArgv(findToolDescriptor("dwidenoise2")!, {
      input: "dwi.nii.gz",
      output: "dwi_dn.nii.gz",
      extent: 5,
      noise: "noise.nii.gz",
    });
    assert.deepEqual(dwiArgv, ["dwidenoise2", "-extent", "5", "-noise", "noise.nii.gz", "dwi.nii.gz", "dwi_dn.nii.gz"]);
    assert.throws(
      () => buildArgv(findToolDescriptor("synthstrip")!, { input: "../etc/passwd", output: "out.nii.gz" }),
      /relative workspace path/i,
    );

    // Tutorial 07
    assert.equal(TUTORIALS.length, 12, `Expected 12 built-in tutorials, got ${TUTORIALS.length}`);
    const tutPath = await installTutorialNotebook(ws, "bids-cohort-qc-group");
    assert.equal(tutPath, "tutorials/07_bids_cohort_qc_group.ipynb");
    const tutJson = JSON.parse(new TextDecoder().decode(await ws.read(tutPath))) as { nbformat: number; cells: unknown[] };
    assert.equal(tutJson.nbformat, 4);
    assert.ok(tutJson.cells.length >= 3);
  }
});

test("Wave L: 4D fMRI QC (tSNR/DVARS), DWI shell inspector, 17 arm64 descriptors + batch sidecar guard, Cohort v2 all-labels + CSP HTML report + CPython parity, and multi-condition ERP A/B/A-B + CPython parity", async () => {
  // ---------------------------------------------------------------------------
  // 14. Wave L: 4D fMRI QC (tSNR/DVARS), DWI Shell Inspector, fsl-dtifit/fslroi
  //     + Batch Sidecar Guard, Cohort v2 All-Labels + CSP HTML Report, Multi-Condition ERP
  // ---------------------------------------------------------------------------
  {
    // 14a. 4D fMRI QC: Voxel tSNR, global foreground tSNR, DVARS spike detection, cancellation & edge cases
    const nx = 2, ny = 2, nz = 2, nVox = 8, nFrames = 10;
    const img4d = new Float32Array(nVox * nFrames);
    // Voxel 0: foreground varying (100 +/- 2), Voxel 1: foreground varying (100 +/- 4)
    // Voxel 2: foreground constant (100, std=0 -> excluded from meanTsnr, never Infinity!)
    // Voxel 3..7: zero background
    // Frame 6 gets a +50 motion spike across all foreground voxels!
    for (let t = 0; t < nFrames; t++) {
      const spike = t === 6 ? 50 : 0;
      const alt = t % 2 === 0 ? 1 : -1;
      img4d[t * nVox + 0] = 100 + 2 * alt + spike;
      img4d[t * nVox + 1] = 100 + 4 * alt + spike;
      img4d[t * nVox + 2] = 100; // purely constant foreground voxel
      // Voxels 3..7 stay 0
    }
    const vol4d = {
      id: "fmri-test-1",
      hdr: { dims: [4, nx, ny, nz, nFrames, 1, 1, 1], scl_slope: 1, scl_inter: 0, datatypeCode: 16 },
      nFrame4D: nFrames,
      img: img4d,
    };
    const voxTsnrConst = computeVoxelTsnr({ values: [100, 100, 100, 100] });
    assert.ok(Number.isNaN(voxTsnrConst.tsnr), "Constant voxel must yield NaN tSNR");
    const voxTsnrShort = computeVoxelTsnr({ values: [10, 20] });
    assert.ok(Number.isNaN(voxTsnrShort.tsnr), "< 3 finite frames must yield NaN tSNR");
    const voxTsnrKnown = computeVoxelTsnr({ values: [100, 102, 100, 98] }); // mean=100, var_pop=2, std=sqrt(2)
    assert.ok(Math.abs(voxTsnrKnown.tsnr - 100 / Math.SQRT2) < 1e-9, `Unexpected voxel tSNR: ${voxTsnrKnown.tsnr}`);

    const qcSync = computeGlobalFmriQc(vol4d);
    const qcAsync = await computeGlobalFmriQcAsync(vol4d, { yieldEveryFrames: 3 });
    assert.equal(qcSync.error, undefined);
    assert.equal(qcSync.foregroundVoxels, 3, "3 foreground voxels (v0, v1, v2)");
    assert.equal(qcSync.constantForegroundVoxels, 1, "1 constant foreground voxel");
    assert.equal(qcSync.validTsnrVoxels, 2, "2 non-constant foreground voxels");
    assert.ok(Number.isFinite(qcSync.meanTsnr) && qcSync.meanTsnr > 0, "meanTsnr must be finite and positive");
    assert.equal(qcSync.dvars.length, nFrames - 1);
    assert.ok(qcSync.spikeFrames.includes(6), `Expected frame 6 DVARS spike, got ${JSON.stringify(qcSync.spikeFrames)}`);
    assert.ok(Math.abs(qcSync.meanTsnr - qcAsync.meanTsnr) < 1e-12, "Sync and async global fMRI QC must match");
    assert.deepEqual(qcSync.spikeFrames, qcAsync.spikeFrames);

    // Respects loadedFrames < hdr.dims[4] and maxSamples cap and cancellation
    const truncVol = { ...vol4d, hdr: { ...vol4d.hdr, dims: [4, nx, ny, nz, 50, 1, 1, 1] }, nFrame4D: 50 };
    const qcTrunc = computeGlobalFmriQc(truncVol);
    assert.equal(qcTrunc.frames, nFrames, "Must clamp frames to loaded img.length / nVox3D");
    const qcCapped = computeGlobalFmriQc(vol4d, { maxSamples: 10 });
    assert.ok(qcCapped.error && /cap/i.test(qcCapped.error), "Must enforce maxSamples cap");
    const qcCancelled = await computeGlobalFmriQcAsync(vol4d, { shouldCancel: () => true });
    assert.equal(qcCancelled.cancelled, true, "Must honor cancellation");
    const qcZero = computeGlobalFmriQc({ ...vol4d, img: new Float32Array(nVox * nFrames) });
    assert.ok(qcZero.error, "Empty/all-zero foreground must report clean error");

    // Sol R1 #1 regression: 200,001 positive voxels with one 1e9 outlier must preserve exact p98 (101 -> threshold 10.1), NOT distort via histogram bin width!
    {
      const nOutVox = 200_001;
      const nOutFrames = 3;
      const outImg = new Float32Array(nOutVox * nOutFrames);
      for (let t = 0; t < nOutFrames; t++) {
        const base = t * nOutVox;
        const jitter = t === 0 ? -1 : (t === 1 ? 0 : 1);
        for (let v = 0; v < nOutVox - 1; v++) outImg[base + v] = 101 + jitter;
        outImg[base + nOutVox - 1] = 1e9 + jitter * 1e6;
      }
      const outQc = computeGlobalFmriQc({
        id: "fmri-outlier-200k",
        hdr: { dims: [4, nOutVox, 1, 1, nOutFrames, 1, 1, 1], scl_slope: 1, scl_inter: 0, datatypeCode: 16 },
        nFrame4D: nOutFrames,
        img: outImg,
      });
      assert.equal(outQc.error, undefined);
      assert.ok(Math.abs(outQc.foregroundThreshold - 10.1) < 1e-6, `Expected exact threshold 10.1, got ${outQc.foregroundThreshold}`);
      assert.equal(outQc.foregroundVoxels, nOutVox, `Expected all ${nOutVox} voxels in foreground, got ${outQc.foregroundVoxels}`);
    }

    // 14b. Zero-VM DWI .bval / .bvec Shell Inspector
    assert.deepEqual(deriveDwiSidecarPaths("sub-01/dwi/sub-01_dwi.nii.gz"), {
      stem: "sub-01/dwi/sub-01_dwi",
      bvalPath: "sub-01/dwi/sub-01_dwi.bval",
      bvecPath: "sub-01/dwi/sub-01_dwi.bvec",
    });
    const dwi3Shell = inspectDwiSidecars({
      bvalText: "0 5 990 1005 1015 2980 3010\r\n",
      bvecText: [
        "0 0 1 0 0 0.70710678 0",
        "0 0 0 1 0 0.70710678 1",
        "0 0 0 0 1 0          0",
      ].join("\r\n"),
      niftiFrames: 7,
    });
    assert.equal(dwi3Shell.ok, true);
    assert.equal(dwi3Shell.b0Count, 2);
    assert.equal(dwi3Shell.dwCount, 5);
    assert.equal(dwi3Shell.shells.length, 3);
    assert.equal(dwi3Shell.shells[0].nominalB, 0);
    assert.equal(dwi3Shell.shells[1].nominalB, 1003);
    assert.equal(dwi3Shell.shells[1].count, 3);
    assert.equal(dwi3Shell.shells[2].nominalB, 2995);
    assert.equal(dwi3Shell.shells[2].count, 2);
    assert.equal(dwi3Shell.bvecLayout, "3xN");
    assert.equal(dwi3Shell.zeroVectorVolumes.length, 0, "Zero vectors on b=0/b=5 must NOT warn");
    assert.equal(dwi3Shell.warnings.length, 0);

    // Non-chaining clustering proof: [1000, 1040, 1080] MUST split into 2 shells!
    const noChain = inspectDwiSidecars({ bvalText: "0 1000 1040 1080" });
    assert.equal(noChain.shells.length, 3, `Non-chaining clustering must split 1000/1040 vs 1080, got ${JSON.stringify(noChain.shells)}`);
    assert.deepEqual(noChain.shells[1].volumeIndices, [1, 2]);
    assert.deepEqual(noChain.shells[2].volumeIndices, [3]);

    // Transposed Nx3 and 3x3 resolution
    const nx3 = parseBvecText("0 0 0\n1 0 0\n0 1 0\n0 0 1\n0 1 0\n");
    assert.equal(nx3.layout, "Nx3");
    assert.equal(nx3.vectors.length, 5);
    const b3x3 = parseBvecText("1 0 0\n0 1 0\n0 0 1\n");
    assert.equal(b3x3.layout, "3xN", "3x3 must explicitly resolve as standard BIDS 3xN");

    // Error & warning cases
    const badDwi = inspectDwiSidecars({
      bvalText: "0 1000 2000 3000",
      bvecText: "0 0 2 NaN\n0 0 0 0\n0 0 0 1\n",
      niftiFrames: 5,
    });
    assert.equal(badDwi.ok, false);
    assert.ok(badDwi.errors.some((e) => /mismatch/i.test(e)), "Must catch NIfTI 4D frame count mismatch");
    assert.deepEqual(badDwi.nonFiniteVectorVolumes, [3]);
    assert.deepEqual(badDwi.zeroVectorVolumes, [1]);
    assert.deepEqual(badDwi.nonUnitVectorVolumes, [2]);
    assert.ok(parseBvalText("-10 1000").errors.length > 0, "Must reject negative b-values");
    assert.ok(parseBvalText("0 1000", { byteLength: MAX_DWI_SIDECAR_BYTES + 1 }).errors.length > 0, "Must enforce 2 MiB byte cap");
    // Sol R1 #4 + Opus R1 #2 regression: large .bval files under 2 MiB must NOT throw RangeError (stack overflow)
    const bigZeros = "0 ".repeat(400_000);
    const bigZeroRes = inspectDwiSidecars({ bvalText: bigZeros, bvalBytes: bigZeros.length });
    assert.equal(bigZeroRes.ok, true);
    assert.equal(bigZeroRes.b0Count, 400_000);
    const bigBad = "x ".repeat(300_000);
    const bigBadRes = inspectDwiSidecars({ bvalText: bigBad, bvalBytes: bigBad.length });
    assert.equal(bigBadRes.ok, false);
    assert.ok(bigBadRes.errors.length <= 18, `Errors must be bounded, got ${bigBadRes.errors.length}`);

    // 14c. Verified arm64 Boutiques Descriptors (23 total) + Batch Per-Subject Sidecar Guard
    assert.equal(TOOL_DESCRIPTORS.length, 23, `Expected 23 Boutiques descriptors, got ${TOOL_DESCRIPTORS.length}`);
    const dtifitDesc = findToolDescriptor("fsl-dtifit")!;
    const fslroiDesc = findToolDescriptor("fsl-fslroi")!;
    assert.ok(dtifitDesc && fslroiDesc, "Missing fsl-dtifit or fsl-fslroi descriptor");
    assert.deepEqual(
      buildArgv(dtifitDesc, {
        dwi: "dwi.nii.gz",
        out_prefix: "dti_out",
        mask: "dwi_mask.nii.gz",
        bvecs: "dwi.bvec",
        bvals: "dwi.bval",
        wls: true,
      }),
      ["dtifit", "-k", "dwi.nii.gz", "-o", "dti_out", "-m", "dwi_mask.nii.gz", "-r", "dwi.bvec", "-b", "dwi.bval", "--wls"],
    );
    assert.equal(
      resolveOutputs(dtifitDesc, { dwi: "dwi.nii.gz", out_prefix: "dti_out", mask: "dwi_mask.nii.gz", bvecs: "dwi.bvec", bvals: "dwi.bval" }).length,
      4,
      "dtifit must declare 4 outputs (FA, MD, V1, L1)",
    );
    assert.deepEqual(
      buildArgv(fslroiDesc, { input: "bold.nii.gz", output: "b0.nii.gz", tmin: 0, tsize: 1 }),
      ["fslroi", "bold.nii.gz", "b0.nii.gz", "0", "1"],
    );
    assert.throws(
      () => buildArgv(fslroiDesc, { input: "../evil.nii.gz", output: "b0.nii.gz", tmin: 0, tsize: 1 }),
      /relative workspace path/i,
    );

    // Batch per-subject sidecar pairing & refusal (Opus blocker #1 regression)
    const descMap = new Map<string, BridgeToolDescriptor>(
      TOOL_DESCRIPTORS.map((d) => [d.id!, d as unknown as BridgeToolDescriptor]),
    );
    const batchSteps: import("../../jupyter/src/pipeline-schema.ts").DraftPipelineStep[] = [
      { stepId: "step-1", descriptorId: "dwidenoise2", values: { output: "dwi_dn.nii.gz", extent: 5 }, bindings: {} },
      {
        stepId: "step-2",
        descriptorId: "fsl-dtifit",
        values: { out_prefix: "dti_fit", bvals: "bids/sub-01/dwi/sub-01_dwi.bval", bvecs: "bids/sub-01/dwi/sub-01_dwi.bvec", mask: "bids/sub-01/dwi/sub-01_dwi_mask.nii.gz" },
        bindings: { dwi: { fromStepId: "step-1", outputId: "denoised" } },
      },
    ];
    const dwiItems: import("../../jupyter/src/pipeline-batch.ts").BidsBatchItem[] = [
      { id: "sub-01_dwi", path: "bids/sub-01/dwi/sub-01_dwi.nii.gz", relPath: "sub-01/dwi/sub-01_dwi.nii.gz", subject: "sub-01", modality: "dwi", stem: "sub-01_dwi", size: 1000 },
      { id: "sub-02_dwi", path: "bids/sub-02/dwi/sub-02_dwi.nii.gz", relPath: "sub-02/dwi/sub-02_dwi.nii.gz", subject: "sub-02", modality: "dwi", stem: "sub-02_dwi", size: 1000 },
    ];
    const completeExisting = new Set([
      "bids/sub-01/dwi/sub-01_dwi.bval",
      "bids/sub-01/dwi/sub-01_dwi.bvec",
      "bids/sub-01/dwi/sub-01_dwi_mask.nii.gz",
      "bids/sub-02/dwi/sub-02_dwi.bval",
      "bids/sub-02/dwi/sub-02_dwi.bvec",
      "bids/sub-02/dwi/sub-02_dwi_mask.nii.gz",
    ]);
    const goodBatch = compileBidsBatchPlan({
      steps: batchSteps,
      descriptorsById: descMap,
      items: dwiItems,
      rootDir: "bids",
      pattern: "*_dwi.nii.gz",
      derivativesRoot: "derivatives/dti",
      existingFiles: completeExisting,
      buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
      resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
    });
    assert.deepEqual(goodBatch.errors, [], `Complete per-subject DWI batch must compile cleanly: ${goodBatch.errors.join("; ")}`);
    assert.ok(goodBatch.items[1].steps[1].argv.includes("bids/sub-02/dwi/sub-02_dwi.bvec"), "sub-02 MUST use sub-02_dwi.bvec");
    assert.ok(goodBatch.items[1].steps[1].argv.includes("bids/sub-02/dwi/sub-02_dwi.bval"), "sub-02 MUST use sub-02_dwi.bval");
    assert.ok(goodBatch.items[1].steps[1].argv.includes("bids/sub-02/dwi/sub-02_dwi_mask.nii.gz"), "sub-02 MUST use sub-02_dwi_mask.nii.gz");

    const missingSub02Bvec = new Set([...completeExisting].filter((p) => !p.includes("sub-02_dwi.bvec")));
    const badBatch = compileBidsBatchPlan({
      steps: batchSteps,
      descriptorsById: descMap,
      items: dwiItems,
      rootDir: "bids",
      pattern: "*_dwi.nii.gz",
      derivativesRoot: "derivatives/dti",
      existingFiles: missingSub02Bvec,
      buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
      resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
    });
    assert.ok(
      badBatch.errors.some((e) => /sub-02/.test(e) && /bvecs/.test(e)),
      `Batch missing sub-02 .bvec MUST refuse compilation instead of reusing sub-01's gradients: ${JSON.stringify(badBatch.errors)}`,
    );
    // Opus R1 #7 regression: BIDS subject-level `sub-02_desc-brain_mask.nii.gz` resolves cleanly, and single-subject explicit value is preserved
    const subDescMaskExisting = new Set([
      "bids/sub-01/dwi/sub-01_dwi.bval",
      "bids/sub-01/dwi/sub-01_dwi.bvec",
      "bids/sub-01/dwi/sub-01_desc-brain_mask.nii.gz",
      "bids/sub-02/dwi/sub-02_dwi.bval",
      "bids/sub-02/dwi/sub-02_dwi.bvec",
      "bids/sub-02/dwi/sub-02_desc-brain_mask.nii.gz",
    ]);
    const descMaskBatch = compileBidsBatchPlan({
      steps: batchSteps,
      descriptorsById: descMap,
      items: dwiItems,
      rootDir: "bids",
      pattern: "*_dwi.nii.gz",
      derivativesRoot: "derivatives/dti",
      existingFiles: subDescMaskExisting,
      buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
      resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
    });
    assert.deepEqual(descMaskBatch.errors, [], `Subject-level desc-brain_mask should pair cleanly: ${descMaskBatch.errors.join("; ")}`);
    assert.ok(descMaskBatch.items[1].steps[1].argv.includes("bids/sub-02/dwi/sub-02_desc-brain_mask.nii.gz"));
    const singleSubBatch = compileBidsBatchPlan({
      steps: [
        { stepId: "step-1", descriptorId: "dwidenoise2", values: { output: "dwi_dn.nii.gz", extent: 5 }, bindings: {} },
        {
          stepId: "step-2",
          descriptorId: "fsl-dtifit",
          values: { out_prefix: "dti_fit", bvals: "custom.bval", bvecs: "custom.bvec", mask: "custom_mask.nii.gz" },
          bindings: { dwi: { fromStepId: "step-1", outputId: "denoised" } },
        },
      ],
      descriptorsById: descMap,
      items: [dwiItems[0]],
      rootDir: "bids",
      pattern: "*_dwi.nii.gz",
      derivativesRoot: "derivatives/dti",
      existingFiles: completeExisting,
      buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
      resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
    });
    assert.ok(singleSubBatch.items[0].steps[1].argv.includes("custom_mask.nii.gz"), "Single-subject batch must preserve explicit user-selected mask");

    // 14d. Cohort v2: All-Labels Parcellation (sparse {1, 7, 2035} + LUT + CPython parity) & CSP HTML Report
    const lutBids = parseLabelLut("index\tname\n1\tHippocampus_L\n7\tAmygdala_L\n2035\tInsula_R\n0\tBackground\n");
    assert.equal(lutBids.get(1), "Hippocampus_L");
    assert.equal(lutBids.get(7), "Amygdala_L");
    assert.equal(lutBids.get(2035), "Insula_R");
    assert.equal(lutBids.has(0), false);
    const lutFs = parseLabelLut("# FreeSurfer ColorLUT\n17 Left-Hippocampus 220 216 20 0\n53 Right-Hippocampus 220 216 20 0\n");
    assert.equal(lutFs.get(17), "Left-Hippocampus");
    assert.equal(lutFs.get(53), "Right-Hippocampus");

    const makeF32Nii = (vals: Float32Array) => {
      const buf = new Uint8Array(352 + vals.byteLength);
      const dv = new DataView(buf.buffer);
      dv.setInt32(0, 348, true);
      dv.setInt16(40, 3, true);
      dv.setInt16(42, 2, true);
      dv.setInt16(44, 2, true);
      dv.setInt16(46, 2, true);
      dv.setInt16(48, 1, true);
      dv.setInt16(70, 16, true); // float32
      dv.setInt16(72, 32, true);
      dv.setFloat32(76, 1, true);
      dv.setFloat32(80, 2, true);
      dv.setFloat32(84, 2, true);
      dv.setFloat32(88, 2, true);
      dv.setFloat32(108, 352, true);
      dv.setFloat32(112, 1, true);
      dv.setFloat32(116, 0, true);
      buf[123] = 2;
      dv.setInt16(254, 1, true);
      dv.setFloat32(280, 2, true);
      dv.setFloat32(300, 2, true);
      dv.setFloat32(320, 2, true);
      buf.set([110, 43, 49, 0], 344);
      new Uint8Array(buf.buffer, 352).set(new Uint8Array(vals.buffer, vals.byteOffset, vals.byteLength));
      return buf;
    };
    const lWs = new Workspace(new LocalMemoryFs());
    await lWs.write("parc/participants.tsv", new TextEncoder().encode("participant_id\tgroup\nsub-01\tcontrol\nsub-02\tpatient\n"));
    await lWs.write("parc/dseg.tsv", new TextEncoder().encode("index\tname\n1\tHippocampus\n7\tAmygdala\n2035\t<script>Insula</script>\n"));
    // 8 voxels: labels [1, 1, 7, 7, 2035, 2035, 2.5 (fractional -> ignored!), 0]
    const dsegVol = makeF32Nii(new Float32Array([1, 1, 7, 7, 2035, 2035, 2.5, 0]));
    const scan1 = makeF32Nii(new Float32Array([10, 20, 100, 120, 300, 320, 999, 5]));
    const scan2 = makeF32Nii(new Float32Array([30, 40, 140, 160, 340, 360, 999, 5]));
    await lWs.write("parc/sub-01/anat/sub-01_T1w.nii", scan1);
    // Sol R1 #2 regression: having BOTH a binary _mask AND a _dseg in the same folder MUST pair _dseg in dseg_all_labels mode!
    await lWs.write("parc/sub-01/anat/sub-01_T1w_mask.nii", makeF32Nii(new Float32Array([1, 1, 1, 1, 1, 1, 0, 0])));
    await lWs.write("parc/sub-01/anat/sub-01_T1w_dseg.nii", dsegVol);
    await lWs.write("parc/sub-02/anat/sub-02_T1w.nii", scan2);
    await lWs.write("parc/sub-02/anat/sub-02_T1w_dseg.nii", dsegVol);
    // sub-03 has only a binary _mask -> must be excluded with not_dseg_mask!
    await lWs.write("parc/sub-03/anat/sub-03_T1w.nii", scan1);
    await lWs.write("parc/sub-03/anat/sub-03_T1w_mask.nii", makeF32Nii(new Float32Array([1, 1, 0, 0, 0, 0, 0, 0])));
    const lFs: CohortFsLike = {
      async list(p) { return (await lWs.list(p)).map((e) => ({ name: e.name, path: e.path, dir: e.dir })); },
      async stat(p) { const st = await lWs.stat(p); return { dir: st.type === "dir", size: st.size ?? 0, mtimeMs: st.mtimeMs ?? 0 }; },
      async read(p) { return lWs.read(p); },
      async readRange(p, offset, length) { return (await lWs.read(p)).subarray(offset, offset + length); },
    };
    const lCohortDeps = {
      readBoundedFrame0,
      readVoxel,
      computeContentFingerprint,
      checkOverlayGeometry,
      classifyOverlayRule,
      escapeTsvField,
      unescapeTsvField,
      escapeSpreadsheetTsvField,
      unescapeSpreadsheetTsvField,
    };
    const parcRes = await runCohortSummary(lFs, lCohortDeps, { root: "parc", maskMode: "dseg_all_labels" });
    assert.equal(parcRes.totalScans, 3, "3 total scans");
    assert.equal(parcRes.includedScans, 2, "2 included scans");
    assert.equal(parcRes.excludedScans, 1, "1 excluded scan (non-dseg mask)");
    assert.equal(parcRes.rows.length, 7, "2 scans * 3 sparse labels + 1 excluded row = 7 rows");
    assert.equal(parcRes.rows.find((r) => r.participantId === "sub-03")?.excludedReason, "not_dseg_mask");
    assert.ok(parcRes.warnings.some((w) => /non-integer/i.test(w)), "Fractional 2.5 voxel in _dseg must emit warning");
    const sub1L2035 = parcRes.rows.find((r) => r.participantId === "sub-01" && r.roiLabel === 2035)!;
    assert.equal(sub1L2035.roiName, "<script>Insula</script>");
    assert.equal(sub1L2035.mean, 310);
    assert.equal(sub1L2035.std, 10);
    assert.equal(sub1L2035.volumeMm3, 16);

    // Script-free CSP HTML report adversarial escaping test
    const htmlRep = buildCohortReportHtml(parcRes, { maxTableRows: 5 });
    assert.ok(htmlRep.includes("default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"), "Missing strict CSP meta");
    assert.ok(!/<script/i.test(htmlRep), "HTML report must NEVER contain <script> tags");
    assert.ok(!/\son[a-z]+\s*=/i.test(htmlRep), "HTML report must NEVER contain inline event handlers");
    assert.ok(htmlRep.includes("&lt;script&gt;Insula&lt;/script&gt;"), "Adversarial ROI name must be HTML-escaped");
    assert.ok(htmlRep.includes("Showing first 5 of 7 rows"), "Bounded table truncation notice missing");

    // Multi-label Cohort notebook CPython parity
    const runNotebookPython = (nb: { cells: object[] }, cwd?: string): { ranMath: boolean; stdout: string } => {
      const code = (nb.cells as { cell_type?: string; source?: string[] }[])
        .filter((c) => c.cell_type === "code")
        .map((c) => (c.source ?? []).join(""))
        .join("\n\n");
      const pyWrapper = [
        "import sys, types, importlib.util",
        "code = sys.stdin.read()",
        "compile(code, '<generated-notebook>', 'exec')",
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
        "exec(compile(code, '<generated-notebook>', 'exec'), {})",
      ].join("\n");
      const stdout = execFileSync("python3", ["-c", pyWrapper], { input: code, encoding: "utf-8", cwd });
      return { ranMath: !stdout.includes("SYNTAX_ONLY_OK"), stdout };
    };
    const parcTsv = serializeCohortSummaryTsv(parcRes, lCohortDeps);
    assert.ok(parcTsv.includes("\troi_label\troi_name\t"), "Multi-label TSV must include roi_label and roi_name columns");
    const parcTmp = mkdtempSync(join(tmpdir(), "neurodesk-parc-"));
    try {
      writeFileSync(join(parcTmp, "group_summary.tsv"), parcTsv, "utf8");
      const parcNb = buildCohortAnalysisNotebook({ root: "parc", summaryTsvPath: "group_summary.tsv" });
      const pyRes = runNotebookPython(parcNb, parcTmp);
      if (pyRes.ranMath) {
        const pyOut = pyRes.stdout;
        assert.ok(pyOut.includes("Total scans: 3 | Rows: 7 | Included rows: 6 | Excluded rows: 1"), `Unexpected multi-label counts:\n${pyOut}`);
        assert.ok(pyOut.includes("Multi-label parcellation detected (3 ROI labels)"), `Notebook must group by ROI label:\n${pyOut}`);
        assert.ok(pyOut.includes("ROI 1 (Hippocampus) (n=2): mean=25.0000"), `Unexpected ROI 1 stats:\n${pyOut}`);
        assert.ok(pyOut.includes("ROI 2035 (<script>Insula</script>) (n=2): mean=330.0000"), `Unexpected ROI 2035 stats:\n${pyOut}`);
      }
    } finally {
      rmSync(parcTmp, { recursive: true, force: true });
    }

    // 14e. Wave L4: Multi-Condition ERP (A vs B + A − B) + Independent 200-Cap + CPython Parity
    const erpFs = 256;
    const erpPre = 0.2;
    const erpPost = 0.8;
    const erpNPre = Math.round(erpPre * erpFs);
    const erpNSamp = erpNPre + Math.round(erpPost * erpFs) + 1;
    const makeEpoch = (peakUv: number, noiseUv = 0) => {
      const ep = new Float64Array(erpNSamp);
      const pIdx = erpNPre + Math.round(0.3 * erpFs); // +300 ms
      for (let k = 0; k < erpNSamp; k++) {
        const dt = (k - pIdx) / (0.04 * erpFs);
        ep[k] = peakUv * Math.exp(-0.5 * dt * dt) + noiseUv;
      }
      return ep;
    };
    const erpA = computeErpAverage([makeEpoch(42), makeEpoch(38)], { fs: erpFs, preSec: erpPre, postSec: erpPost, rejectPeakToPeakUv: 200 });
    const erpB = computeErpAverage([makeEpoch(12), makeEpoch(8)], { fs: erpFs, preSec: erpPre, postSec: erpPost, rejectPeakToPeakUv: 200 });
    const erpDiff = computeErpDifference(erpA, erpB);
    assert.equal(erpDiff.available, true);
    assert.ok(Math.abs(erpDiff.peakAmplitudeUv - 30) < 0.2, `Expected A-B peak ~30 uV, got ${erpDiff.peakAmplitudeUv}`);
    assert.ok(Math.abs(erpDiff.peakLatencyMs - 300) < 5, `Expected A-B latency ~300 ms, got ${erpDiff.peakLatencyMs}`);
    const pIdx = erpNPre + Math.round(0.3 * erpFs);
    assert.ok(
      Math.abs(erpDiff.semUv[pIdx] - Math.hypot(erpA.semUv[pIdx], erpB.semUv[pIdx])) < 1e-12,
      "Difference SEM must equal hypot(semA, semB)",
    );
    const emptyErp = computeErpAverage([], { fs: erpFs, preSec: erpPre, postSec: erpPost });
    assert.equal(computeErpDifference(erpA, emptyErp).available, false, "0-epoch condition B must yield unavailable diff");

    // Full CPython parity on 2-condition synthetic EDF+ with 250 target + 50 standard events (verifying independent 200-cap!)
    const erpTmp = mkdtempSync(join(tmpdir(), "neurodesk-erp-ab-"));
    try {
      const durSec = 40;
      const nTot = erpFs * durSec;
      const chData = new Float64Array(nTot);
      const evLines = ["onset\tduration\ttrial_type"];
      // 250 target events (spaced tightly at 1.002 + i*0.14s so first 200 are capped independently of standard!)
      // Actually use non-overlapping spaced events in a 30s EDF for exact peak verification + separate cap check:
      const targetOnsets = [2.002, 5.002, 8.002, 11.002]; // fractional onsets to test js_round parity!
      const stdOnsets = [3.502, 6.502, 9.502, 12.502];
      const injectGaussian = (onsetSec: number, ampUv: number) => {
        const center = Math.round((onsetSec + 0.3) * erpFs);
        const sigma = 0.03 * erpFs;
        for (let k = Math.max(0, center - 40); k < Math.min(nTot, center + 40); k++) {
          const d = (k - center) / sigma;
          chData[k] += ampUv * Math.exp(-0.5 * d * d);
        }
      };
      for (const t0 of targetOnsets) {
        injectGaussian(t0, 45.0);
        evLines.push(`${t0}\t0.1\ttarget`);
      }
      for (const t0 of stdOnsets) {
        injectGaussian(t0, 15.0);
        evLines.push(`${t0}\t0.1\tstandard`);
      }
      const makeSimpleEdf = (sampleRate: number, durS: number, label: string, samples: Float64Array): Uint8Array => {
        const padAscii = (s: string, n: number) => s.slice(0, n).padEnd(n, " ");
        const hdrBytes = 256 + 256;
        const hdrText =
          padAscii("0", 8) +
          padAscii("sub-01", 80) +
          padAscii("Startdate 01-JAN-2026 neurodesk", 80) +
          padAscii("01.01.26", 8) +
          padAscii("00.00.00", 8) +
          padAscii(String(hdrBytes), 8) +
          padAscii("EDF+C", 44) +
          padAscii(String(durS), 8) +
          padAscii("1", 8) +
          padAscii("1", 4) +
          padAscii(label, 16) +
          padAscii("AgAgCl", 80) +
          padAscii("uV", 8) +
          padAscii("-1000", 8) +
          padAscii("1000", 8) +
          padAscii("-32768", 8) +
          padAscii("32767", 8) +
          padAscii("None", 80) +
          padAscii(String(sampleRate), 8) +
          padAscii("", 32);
        const out = new Uint8Array(hdrBytes + samples.length * 2);
        out.set(new TextEncoder().encode(hdrText), 0);
        const dv = new DataView(out.buffer);
        for (let i = 0; i < samples.length; i++) {
          const dig = Math.max(-32768, Math.min(32767, Math.round((samples[i] / 1000) * 32767)));
          dv.setInt16(hdrBytes + i * 2, dig, true);
        }
        return out;
      };
      const edfBytes = makeSimpleEdf(erpFs, durSec, "Pz", chData);
      const edfPath = join(erpTmp, "sub-01_task-odd_eeg.edf");
      const evPath = join(erpTmp, "sub-01_task-odd_events.tsv");
      writeFileSync(edfPath, edfBytes);
      writeFileSync(evPath, evLines.join("\n") + "\n", "utf8");

      const nbAB = buildEegAnalysisNotebook({
        recordingPath: "sub-01_task-odd_eeg.edf",
        format: "edf",
        montage: "raw",
        startSec: 0,
        windowSec: 10,
        highPassHz: 0,
        lowPassHz: 0,
        notchHz: 0,
        demean: false,
        channels: ["Pz"],
        psdChannel: "Pz",
        eventsTsvPath: "sub-01_task-odd_events.tsv",
        erp: {
          channel: "Pz",
          trialType: "target",
          trialTypeB: "standard",
          preSec: 0.2,
          postSec: 0.8,
          rejectPeakToPeakUv: 200,
          markerSource: "bids",
        },
      });
      const pyResAB = runNotebookPython(nbAB, erpTmp);
      if (pyResAB.ranMath) {
        const pyOut = pyResAB.stdout;
        assert.ok(pyOut.includes("ERP A (Pz, trial=target): 4 accepted"), `Missing ERP A output:\n${pyOut}`);
        assert.ok(pyOut.includes("ERP B (Pz, trial=standard): 4 accepted"), `Missing ERP B output:\n${pyOut}`);
        const diffMatch = /ERP Diff \(target - standard\): peak=([+-]?\d+\.\d+) µV at ([+-]?\d+\.\d+) ms/.exec(pyOut);
        assert.ok(diffMatch, `Missing ERP Diff output:\n${pyOut}`);
        assert.ok(Math.abs(Number(diffMatch[1]) - 30.0) < 0.8, `Expected Python ERP Diff peak ~30.0 uV, got ${diffMatch[1]}`);
        assert.ok(Math.abs(Number(diffMatch[2]) - 300.0) < 6.0, `Expected Python ERP Diff latency ~300 ms, got ${diffMatch[2]}`);
      }

      // Independent 200-epoch cap check: 250 target + 50 standard -> target capped at 200, standard keeps all 50!
      const capLines = ["onset\tduration\ttrial_type"];
      for (let i = 0; i < 250; i++) capLines.push(`${(1.0 + i * 0.1).toFixed(3)}\t0.05\ttarget`);
      for (let i = 0; i < 50; i++) capLines.push(`${(1.05 + i * 0.1).toFixed(3)}\t0.05\tstandard`);
      const capEvPath = join(erpTmp, "sub-01_task-cap_events.tsv");
      writeFileSync(capEvPath, capLines.join("\n") + "\n", "utf8");
      const nbCap = buildEegAnalysisNotebook({
        recordingPath: "sub-01_task-odd_eeg.edf",
        format: "edf",
        montage: "raw",
        startSec: 0,
        windowSec: 10,
        highPassHz: 0,
        lowPassHz: 0,
        notchHz: 0,
        demean: false,
        channels: ["Pz"],
        psdChannel: "Pz",
        eventsTsvPath: "sub-01_task-cap_events.tsv",
        erp: {
          channel: "Pz",
          trialType: "target",
          trialTypeB: "standard",
          preSec: 0.2,
          postSec: 0.8,
          rejectPeakToPeakUv: 500,
          markerSource: "bids",
        },
      });
      const pyResCap = runNotebookPython(nbCap, erpTmp);
      if (pyResCap.ranMath) {
        const pyCapOut = pyResCap.stdout;
        assert.ok(pyCapOut.includes("ERP A (Pz, trial=target): 200 accepted"), `Target must be capped at 200:\n${pyCapOut}`);
        assert.ok(pyCapOut.includes("ERP B (Pz, trial=standard): 50 accepted"), `Standard must keep all 50 independently:\n${pyCapOut}`);
      }

      // Sol R1 #5 regression: BrainVision off-grid event at 100 Hz (ep_start=1.504s, pad=1.5s -> r0=0.004s,
      // viewer floors read start to sample 0 (0.0s) and selects epoch start sample 150, NOT 151!).
      const bvFs = 100;
      const bvPts = bvFs * 6;
      const bvData = new Float32Array(bvPts);
      // Impulse at sample 150 + 20 (onset=1.704s -> ep_start=1.504s -> sample 150 -> t=+0.0s is sample 170, +200ms is sample 190)
      bvData[190] = 50.0; // exact sample 190 -> latency +200.0 ms when epoch starts at sample 150 (NOT +190.0 ms!)
      writeFileSync(join(erpTmp, "offgrid.eeg"), new Uint8Array(bvData.buffer));
      writeFileSync(
        join(erpTmp, "offgrid.vhdr"),
        [
          "Brain Vision Data Exchange Header File Version 1.0",
          "[Common Infos]",
          "DataFile=offgrid.eeg",
          "DataFormat=BINARY",
          "DataOrientation=MULTIPLEXED",
          "NumberOfChannels=1",
          "SamplingInterval=10000",
          "[Binary Infos]",
          "BinaryFormat=IEEE_FLOAT_32",
          "[Channel Infos]",
          "Ch1=Pz,,1,uV",
        ].join("\n") + "\n",
        "utf8",
      );
      writeFileSync(join(erpTmp, "offgrid_events.tsv"), "onset\tduration\ttrial_type\n1.704\t0.0\tstim\n", "utf8");
      const nbBv = buildEegAnalysisNotebook({
        recordingPath: "offgrid.vhdr",
        format: "BrainVision",
        montage: "raw",
        startSec: 0,
        windowSec: 5,
        highPassHz: 0,
        lowPassHz: 40, // triggers padSec = 1.5 -> r0 = 0.004s
        notchHz: 0,
        demean: false,
        channels: ["Pz"],
        psdChannel: "Pz",
        eventsTsvPath: "offgrid_events.tsv",
        erp: { channel: "Pz", trialType: "stim", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 200, markerSource: "bids" },
      });
      const pyBv = runNotebookPython(nbBv, erpTmp);
      if (pyBv.ranMath) {
        assert.ok(
          pyBv.stdout.includes("at 200.0 ms"),
          `BrainVision off-grid ERP must align to sample 150 (peak at 200.0 ms, not 190.0 ms):\n${pyBv.stdout}`,
        );
      }

      // Sol R2 #1 regression: continuous 100 Hz EDF (1s records), event at 2.335s, pre=0.2s (ep_start=2.135s),
      // pad=1.5s (r0=0.635s). Viewer filters whole records starting at 0.0s and computes round((2.335-0.2)*100) = 213.
      // Impulse at sample 213 + 20 + 20 = 253 -> latency +200.0 ms when epoch starts at 213 (NOT +190.0 ms!).
      const edfOffFs = 100;
      const edfOffDur = 6;
      const edfOffData = new Float64Array(edfOffFs * edfOffDur);
      edfOffData[253] = 60.0;
      writeFileSync(join(erpTmp, "offgrid_edf.edf"), makeSimpleEdf(edfOffFs, edfOffDur, "Pz", edfOffData));
      writeFileSync(join(erpTmp, "offgrid_edf_events.tsv"), "onset\tduration\ttrial_type\n2.335\t0.0\tstim\n", "utf8");
      const nbEdfOff = buildEegAnalysisNotebook({
        recordingPath: "offgrid_edf.edf",
        format: "EDF+",
        montage: "raw",
        startSec: 0,
        windowSec: 5,
        highPassHz: 0,
        lowPassHz: 40, // triggers padSec = 1.5 -> r0 = 0.635s
        notchHz: 0,
        demean: false,
        channels: ["Pz"],
        psdChannel: "Pz",
        eventsTsvPath: "offgrid_edf_events.tsv",
        erp: { channel: "Pz", trialType: "stim", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 200, markerSource: "bids" },
      });
      const pyEdfOff = runNotebookPython(nbEdfOff, erpTmp);
      if (pyEdfOff.ranMath) {
        assert.ok(
          pyEdfOff.stdout.includes("at 200.0 ms"),
          `EDF off-grid ERP must filter whole records from record origin (sample 213 -> peak at 200.0 ms, not 190.0 ms):\n${pyEdfOff.stdout}`,
        );
      }

      // Sol R3 regression: (a) 0.1s EDF records at start_sec=1.0s select record 10 (not record 9 via //),
      // and (b) 100 Hz padded ERP window ending at 5.99s must NOT pull in record 6 (6.0..7.0s).
      const makeRecDurEdf = (sampleRate: number, nRecords: number, recDurSec: number, label: string, samples: Float64Array): Uint8Array => {
        const padAscii = (s: string, n: number) => s.slice(0, n).padEnd(n, " ");
        const hdrBytes = 512;
        const nSampPerRec = Math.round(sampleRate * recDurSec);
        const hdrText =
          padAscii("0", 8) + padAscii("sub-01", 80) + padAscii("Startdate 01-JAN-2026 neurodesk", 80) +
          padAscii("01.01.26", 8) + padAscii("00.00.00", 8) + padAscii(String(hdrBytes), 8) + padAscii("EDF+C", 44) +
          padAscii(String(nRecords), 8) + padAscii(String(recDurSec), 8) + padAscii("1", 4) +
          padAscii(label, 16) + padAscii("AgAgCl", 80) + padAscii("uV", 8) + padAscii("-1000", 8) + padAscii("1000", 8) +
          padAscii("-32768", 8) + padAscii("32767", 8) + padAscii("None", 80) + padAscii(String(nSampPerRec), 8) + padAscii("", 32);
        const out = new Uint8Array(hdrBytes + samples.length * 2);
        out.set(new TextEncoder().encode(hdrText), 0);
        const dv = new DataView(out.buffer);
        for (let i = 0; i < samples.length; i++) {
          dv.setInt16(hdrBytes + i * 2, Math.max(-32768, Math.min(32767, Math.round((samples[i] / 1000) * 32767))), true);
        }
        return out;
      };
      const bndFs = 100;
      const bndData = new Float64Array(bndFs * 7); // 70 records of 0.1s (total 7.0s)
      // Put a huge 900 uV spike in record 9 (0.9..1.0s) and in records 60..69 (6.0..7.0s).
      // Event at t0=2.70s with pre=0.2s, post=0.8s, pad=1.5s -> r0 = 2.70 - 0.2 - 1.5 = 1.0s (record 10),
      // and another test with t0=3.69s -> r_end = 3.69 + 0.8 + 1.5 = 5.99s (ends inside record 59, MUST NOT read record 60!).
      for (let k = 90; k < 100; k++) bndData[k] = 900.0;
      for (let k = 600; k < 700; k++) bndData[k] = 900.0;
      writeFileSync(join(erpTmp, "rec_bnd.edf"), makeRecDurEdf(bndFs, 70, 0.1, "Pz", bndData));
      const nbRecBnd = buildEegAnalysisNotebook({
        recordingPath: "rec_bnd.edf",
        format: "EDF+",
        montage: "raw",
        startSec: 1.0,
        windowSec: 2.0,
        highPassHz: 0,
        lowPassHz: 40, // padSec = 1.5
        notchHz: 0,
        demean: false,
        channels: ["Pz"],
        psdChannel: "Pz",
        erp: { channel: "Pz", trialType: "stim", preSec: 0.2, postSec: 0.8, rejectPeakToPeakUv: 200, markerSource: "file", fileEvents: [{ onsetSec: 2.7, label: "stim" }, { onsetSec: 3.69, label: "stim" }] },
      });
      const pyBnd = runNotebookPython(
        {
          cells: [
            nbRecBnd.cells[1],
            {
              cell_type: "code",
              source: [
                "_orig_read_window_raw = read_window_raw\n",
                "_erp_reads = []\n",
                "def read_window_raw(s0, dur, trim_edf=True, needed_override=None):\n",
                "    segs, sf = _orig_read_window_raw(s0, dur, trim_edf=trim_edf, needed_override=needed_override)\n",
                "    if not trim_edf and segs.get('Pz'):\n",
                "        seg_st, arr = segs['Pz'][0]\n",
                "        _erp_reads.append((s0, dur, seg_st, len(arr), float(np.max(np.abs(arr)))))\n",
                "    return segs, sf\n",
              ],
            },
            nbRecBnd.cells[3],
            {
              cell_type: "code",
              source: [
                "assert len(_erp_reads) == 2, f'Expected 2 ERP reads, got {_erp_reads}'\n",
                "# Event 1 (2.70s): r0=1.0s -> must start at record 10 (1.0s) without leaking record 9 (900 uV)\n",
                "assert abs(_erp_reads[0][2] - 1.0) < 1e-9 and _erp_reads[0][4] < 1.0, f'Record 9 leaked: {_erp_reads[0]}'\n",
                "# Event 2 (3.69s): r_end=5.99s -> must NOT read past 5.99s into record 60 (900 uV)\n",
                "assert abs((_erp_reads[1][0] + _erp_reads[1][1]) - 5.99) < 1e-9 and _erp_reads[1][4] < 1.0, f'Record 60 leaked: {_erp_reads[1]}'\n",
                "print('EDF_REC_BOUNDARY_PARITY_OK')\n",
              ],
            },
          ],
        },
        erpTmp,
      );
      if (pyBnd.ranMath) {
        assert.ok(pyBnd.stdout.includes("EDF_REC_BOUNDARY_PARITY_OK"), `EDF record boundary check failed:\n${pyBnd.stdout}`);
        assert.ok(pyBnd.stdout.includes("2 accepted, 0 rejected, 0 boundary"), `Both boundary ERP epochs should be accepted:\n${pyBnd.stdout}`);
      }
    } finally {
      rmSync(erpTmp, { recursive: true, force: true });
    }
  }
});
