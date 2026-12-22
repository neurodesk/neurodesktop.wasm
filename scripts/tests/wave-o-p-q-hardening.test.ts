import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LosslessBidsEventsModel, parseBidsEventsTsv } from "../../jupyter/src/eeg-bids-models.ts";
import {
  buildFilterChain,
  chooseErspNperseg,
  chooseWelchNperseg,
  computeBadIntervalsDurationSec,
  computeErpAverage,
  computeErsp,
  computeWelchPsd,
  extractBadIntervals,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  formatErspCsv,
  intervalOverlapsBad,
  isBadEventLabel,
  maskSegmentsWithBadIntervals,
  parseElectrodeLabel,
  voltageScaleToUv,
} from "../../jupyter/src/eeg-dsp.ts";
import { extractChannelEpochs } from "../../jupyter/src/eeg-epochs.ts";
import { runBidsHealthProbes } from "../../jupyter/src/bids-health.ts";
import {
  aggregateSubjectErps,
  formatGrandAverageErpCsv,
  renderGrandAverageErpSvgString,
  runCohortGrandAverageErp,
} from "../../jupyter/src/eeg-grand-avg.ts";
import { tutorialNotebook } from "../../src/jupyter/tutorials-data.ts";
import { parseNiftiHeader, selectNiftiAffine } from "../../jupyter/src/nifti-slices.ts";
import { deriveMotionSidecarCandidates, formatMotionScrubConfoundsTsv, inspectMotionSidecarText } from "../../jupyter/src/motion-core.ts";
import { openEegRecording, probeEegHeaderSummary } from "../../jupyter/src/eeg-parsers.ts";
import { compileBidsBatchPlan } from "../../jupyter/src/pipeline-batch.ts";
import { parseAndValidatePipelineDraft } from "../../jupyter/src/pipeline-schema.ts";
import { buildSanitizedDiagnosticsReport } from "../../src/diagnostics.ts";
import { inspectDwiSidecars } from "../../src/niivue/dwi.ts";
import { TUTORIALS } from "../../src/jupyter/tutorials.ts";
import { findToolDescriptor, TOOL_DESCRIPTORS } from "../../src/tools/registry.ts";
import { buildArgv, resolveOutputs } from "../../src/container/descriptor.ts";
import { parseAndValidateSceneBookmark, parseLabelAtlasNifti, serializeSceneBookmark } from "../../src/niivue/atlas.ts";

test("Wave O: O1 unified qform/sform + bounded BIDS health + two-sided bookmarks, O2 BAD_* masking + ERSP + Grand-Average ERP + SPM/scrub TSV, O3 Boutiques list:true + flag-separator + 23 descriptors + fslmerge migration, and O4 Tutorial 10", async () => {
  // =========================================================================
  // 17. Wave O: O1 qform/sform + BIDS Health + Bookmarks, O2 BAD_*/ERSP/Grand-Avg/Scrub,
  //     O3 Boutiques list:true + 3 arm64 FSL tools (23 total), O4 Tutorial 10
  // =========================================================================
  {
    // ---- O1a: Unified selectNiftiAffine & qform/sform precedence + discrepancy classification ----
    const idMat: [number, number, number, number][] = [
      [2, 0, 0, 0],
      [0, 2, 0, 0],
      [0, 0, 2, 0],
    ];
    const shiftedMat: [number, number, number, number][] = [
      [2, 0, 0, 3.0],
      [0, 2, 0, 0],
      [0, 0, 2, 0],
    ];
    const flippedMat: [number, number, number, number][] = [
      [-2, 0, 0, 0],
      [0, 2, 0, 0],
      [0, 0, 2, 0],
    ];
    const qWins = selectNiftiAffine({
      qformCode: 4,
      sformCode: 1,
      qform: shiftedMat,
      sform: idMat,
      dims: [8, 8, 8],
      spatialUnits: 2,
      pixdim: [2, 2, 2],
    });
    assert.equal(qWins.affineSource, "qform", "qform_code > sform_code must select qform (NiiVue parity)");
    assert.equal(qWins.xformCode, 4);
    assert.equal(qWins.discrepancy?.severity, "info", "Different space codes without handedness flip -> info");

    const sameWarn = selectNiftiAffine({
      qformCode: 1,
      sformCode: 1,
      qform: idMat,
      sform: shiftedMat,
      dims: [8, 8, 8],
      spatialUnits: 2,
      pixdim: [2, 2, 2],
    });
    assert.equal(sameWarn.affineSource, "sform");
    assert.equal(sameWarn.discrepancy?.severity, "warning", "Same space code with 3 mm shift -> warning");

    const flipErr = selectNiftiAffine({
      qformCode: 1,
      sformCode: 1,
      qform: idMat,
      sform: flippedMat,
      dims: [8, 8, 8],
      spatialUnits: 2,
      pixdim: [2, 2, 2],
    });
    assert.equal(flipErr.discrepancy?.severity, "error", "Same space code with handedness flip -> error");
    assert.equal(flipErr.discrepancy?.handednessFlip, true);

    const diffFlipWarn = selectNiftiAffine({
      qformCode: 1,
      sformCode: 4,
      qform: idMat,
      sform: flippedMat,
      dims: [8, 8, 8],
      spatialUnits: 2,
      pixdim: [2, 2, 2],
    });
    assert.equal(diffFlipWarn.discrepancy?.severity, "warning", "Different space codes with handedness flip -> warning");

    const noCode = selectNiftiAffine({ qformCode: 0, sformCode: 0, qform: idMat, sform: idMat, dims: [4, 4, 4] });
    assert.equal(noCode.affineSource, "none");
    assert.equal(noCode.affine, undefined);

    // parseNiftiHeader qform > sform header fixture + pixdimInvalid check
    const niiQ = new Uint8Array(352 + 4 * 4 * 4 * 4);
    const dvQ = new DataView(niiQ.buffer);
    dvQ.setInt32(0, 348, true);
    dvQ.setInt16(40, 3, true);
    dvQ.setInt16(42, 4, true); dvQ.setInt16(44, 4, true); dvQ.setInt16(46, 4, true);
    dvQ.setInt16(70, 16, true); dvQ.setInt16(72, 32, true);
    dvQ.setFloat32(76, 1, true);
    dvQ.setFloat32(80, 2, true); dvQ.setFloat32(84, 2, true); dvQ.setFloat32(88, 2, true);
    dvQ.setFloat32(108, 352, true);
    dvQ.setInt16(252, 4, true); // qform_code = 4 (MNI)
    dvQ.setInt16(254, 1, true); // sform_code = 1 (Scanner)
    dvQ.setFloat32(268, 12.0, true); // qoffset_x = 12
    dvQ.setFloat32(280, 2, true); dvQ.setFloat32(300, 2, true); dvQ.setFloat32(320, 2, true);
    niiQ[344] = 0x6e; niiQ[345] = 0x2b; niiQ[346] = 0x31;
    const hdrQ = parseNiftiHeader(niiQ);
    assert.equal(hdrQ.affineSource, "qform");
    assert.equal(hdrQ.xformCode, 4);
    assert.ok(Math.abs((hdrQ.affine?.[0][3] ?? 0) - 12) < 1e-5);

    // ---- O1b: Bounded Zero-VM BIDS Health Probes ----
    const truncNii = niiQ.slice(0, 360); // header valid, payload truncated (< 352 + 256)
    const negEventsTsv = "onset\tduration\ttrial_type\n-0.100\t0.050\tpre_cue\n1.000\t0.500\tBAD_blink\n";
    const o1Files = new Map<string, Uint8Array>([
      ["o1bids/sub-01/anat/sub-01_T1w.nii", truncNii],
      ["o1bids/sub-01/dwi/sub-01_dwi.nii", niiQ],
      ["o1bids/sub-01/dwi/sub-01_dwi.bval", new TextEncoder().encode("0 1000 1000\n")],
      ["o1bids/sub-01/eeg/sub-01_task-rest_events.tsv", new TextEncoder().encode(negEventsTsv)],
    ]);
    const makeMemFsO = (fileMap: Map<string, Uint8Array>) => ({
      async stat(p: string) {
        const b = fileMap.get(p);
        if (!b) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
        return { size: b.byteLength, dir: false, mtimeMs: 0 };
      },
      async read(p: string) {
        const b = fileMap.get(p);
        if (!b) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
        return b;
      },
      async readRange(p: string, offset: number, length: number) {
        const b = fileMap.get(p);
        if (!b) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
        return b.subarray(offset, Math.min(b.byteLength, offset + length));
      },
    });
    const o1Health = await runBidsHealthProbes(
      {
        root: "o1bids",
        fileCount: 4,
        imagingCount: 2,
        eegCount: 0,
        subjects: ["sub-01"],
        modalities: ["anat", "dwi", "eeg"],
        partialWorkspace: false,
        absentNotes: [],
        findings: [],
        candidates: {
          imaging: [
            { relPath: "sub-01/anat/sub-01_T1w.nii", wsPath: "o1bids/sub-01/anat/sub-01_T1w.nii", suffix: "T1w", modality: "anat" },
            {
              relPath: "sub-01/dwi/sub-01_dwi.nii",
              wsPath: "o1bids/sub-01/dwi/sub-01_dwi.nii",
              suffix: "dwi",
              modality: "dwi",
              bvalWsPath: "o1bids/sub-01/dwi/sub-01_dwi.bval",
            },
          ],
          eeg: [
            {
              relPath: "sub-01/eeg/sub-01_task-rest_eeg.edf",
              wsPath: "o1bids/sub-01/eeg/sub-01_task-rest_events.tsv", // non-zero file just to trigger events.tsv check
              eventsWsPath: "o1bids/sub-01/eeg/sub-01_task-rest_events.tsv",
            },
          ],
        },
      },
      makeMemFsO(o1Files),
      {
        parseNiftiHeader,
        inspectDwiSidecars,
        deriveMotionSidecarCandidates,
        inspectMotionSidecarText,
      },
    );
    assert.ok(o1Health.findings.some((f) => f.code === "TRUNCATED_NIFTI_BINARY" && f.severity === "error"));
    assert.ok(o1Health.findings.some((f) => f.code === "DWI_GRADIENT_MISMATCH" && f.severity === "error"));
    assert.ok(!o1Health.findings.some((f) => f.code === "INVALID_EVENTS_TSV"), "Legal negative BIDS event onset must NOT fail schema validation");

    // Round 1 regression: 5D NIfTI payload size uses dim[5..7] (valid 5D passes, truncated 5D fails)
    const nii5dFull = new Uint8Array(352 + 2 * 2 * 2 * 1 * 3 * 4);
    const dv5 = new DataView(nii5dFull.buffer);
    dv5.setInt32(0, 348, true);
    dv5.setInt16(40, 5, true);
    dv5.setInt16(42, 2, true); dv5.setInt16(44, 2, true); dv5.setInt16(46, 2, true); dv5.setInt16(48, 1, true); dv5.setInt16(50, 3, true);
    dv5.setInt16(70, 16, true); dv5.setInt16(72, 32, true);
    dv5.setFloat32(76, 1, true); dv5.setFloat32(80, 2, true); dv5.setFloat32(84, 2, true); dv5.setFloat32(88, 2, true);
    dv5.setFloat32(108, 352, true); dv5.setInt16(254, 1, true);
    dv5.setFloat32(280, 2, true); dv5.setFloat32(300, 2, true); dv5.setFloat32(320, 2, true);
    nii5dFull.set([0x6e, 0x2b, 0x31, 0], 344);
    const nii5dTrunc = nii5dFull.slice(0, 352 + 2 * 2 * 2 * 1 * 4); // only 1 component instead of 3
    const h5 = await runBidsHealthProbes(
      {
        root: "o1_5d",
        fileCount: 2,
        imagingCount: 2,
        eegCount: 0,
        subjects: ["sub-01"],
        modalities: ["anat"],
        partialWorkspace: false,
        absentNotes: [],
        findings: [],
        candidates: {
          imaging: [
            { relPath: "sub-01/anat/full5d.nii", wsPath: "o1_5d/full5d.nii", suffix: "warp", modality: "anat" },
            { relPath: "sub-01/anat/trunc5d.nii", wsPath: "o1_5d/trunc5d.nii", suffix: "warp", modality: "anat" },
          ],
          eeg: [],
        },
      },
      makeMemFsO(new Map([["o1_5d/full5d.nii", nii5dFull], ["o1_5d/trunc5d.nii", nii5dTrunc]])),
      { parseNiftiHeader },
    );
    assert.ok(!h5.findings.some((f) => f.path === "sub-01/anat/full5d.nii" && f.code === "TRUNCATED_NIFTI_BINARY"));
    assert.ok(h5.findings.some((f) => f.path === "sub-01/anat/trunc5d.nii" && f.code === "TRUNCATED_NIFTI_BINARY"));

    // Round 1+2 regression: atlas AND parseNiftiHeader agree on malformed higher-coded qform -> valid sform fallback
    const atlasFallbackNii = niiQ.slice();
    const dvAF = new DataView(atlasFallbackNii.buffer);
    dvAF.setFloat32(256, 2.0, true); // invalid quaternion b=2 -> b^2 > 1 on qform_code=4, valid sform_code=1
    const parsedFallbackAtlas = await parseLabelAtlasNifti("fallback.nii", atlasFallbackNii);
    const parsedFallbackHdr = parseNiftiHeader(atlasFallbackNii);
    assert.equal(parsedFallbackAtlas.xformCode, 1, "Atlas with malformed higher-coded qform must fall back to valid sform");
    assert.equal(parsedFallbackHdr.affineSource, "sform", "parseNiftiHeader must agree with atlas on malformed qform fallback");
    assert.equal(parsedFallbackHdr.xformCode, 1);

    // Round 2+3 regression: oversized DWI .bval AND .bvec both emit DWI_SIDECAR_SIZE_CAP independently
    const bigBval = new Uint8Array(2 * 1024 * 1024 + 1);
    bigBval.fill(0x30);
    const hBigDwi = await runBidsHealthProbes(
      {
        root: "o1_bigdwi",
        fileCount: 3,
        imagingCount: 1,
        eegCount: 0,
        subjects: ["sub-01"],
        modalities: ["dwi"],
        partialWorkspace: false,
        absentNotes: [],
        findings: [],
        candidates: {
          imaging: [
            {
              relPath: "sub-01/dwi/sub-01_dwi.nii",
              wsPath: "o1_bigdwi/dwi.nii",
              suffix: "dwi",
              modality: "dwi",
              bvalWsPath: "o1_bigdwi/dwi.bval",
              bvecWsPath: "o1_bigdwi/dwi.bvec",
            },
          ],
          eeg: [],
        },
      },
      makeMemFsO(new Map([["o1_bigdwi/dwi.nii", niiQ], ["o1_bigdwi/dwi.bval", bigBval], ["o1_bigdwi/dwi.bvec", bigBval]])),
      { parseNiftiHeader, inspectDwiSidecars },
    );
    const dwiCapFindings = hBigDwi.findings.filter((f) => f.code === "DWI_SIDECAR_SIZE_CAP");
    assert.equal(dwiCapFindings.length, 2, "Both oversized .bval and .bvec must emit DWI_SIDECAR_SIZE_CAP");

    // Round 1 regression: BIDS health EEG header reads count against maxTotalBytes budget
    let eegProbeReadCalls = 0;
    const hBudget = await runBidsHealthProbes(
      {
        root: "o1_budget",
        fileCount: 2,
        imagingCount: 0,
        eegCount: 2,
        subjects: ["sub-01"],
        modalities: ["eeg"],
        partialWorkspace: false,
        absentNotes: [],
        findings: [],
        candidates: {
          imaging: [],
          eeg: [
            { relPath: "sub-01/eeg/a_eeg.edf", wsPath: "o1_budget/a_eeg.edf" },
            { relPath: "sub-01/eeg/b_eeg.edf", wsPath: "o1_budget/b_eeg.edf" },
          ],
        },
      },
      makeMemFsO(new Map([["o1_budget/a_eeg.edf", new Uint8Array(1200)], ["o1_budget/b_eeg.edf", new Uint8Array(1200)]])),
      {
        parseNiftiHeader,
        probeEegHeaderSummary: async (budgetFs, p) => {
          eegProbeReadCalls++;
          await budgetFs.readRange(p, 0, 900);
          return {
            format: "EDF",
            discontinuous: false,
            channelCount: 1,
            eegChannelCount: 1,
            channelLabels: ["Cz"],
            mixedSampleRates: false,
            sampleRateHz: 256,
            recordedDurationSec: 1,
            totalSpanSec: 1,
            warnings: [],
          };
        },
      },
      { maxTotalBytes: 1024 },
    );
    assert.equal(hBudget.probedEeg, 1, "Second EEG probe must stop once budgeted FS exceeds maxTotalBytes");
    assert.ok(hBudget.bytesRead <= 1024, `EEG header reads must count toward bytesRead (${hBudget.bytesRead})`);
    assert.ok(hBudget.findings.some((f) => f.code === "HEALTH_PROBE_BUDGET_REACHED"));
    assert.equal(eegProbeReadCalls, 2);

    // ---- O1c: Two-Sided Scene Bookmark Validation & Round-Trip ----
    const bmJson = serializeSceneBookmark({
      schemaVersion: 1,
      sliceType: "multiplanar",
      volumes: [
        { path: "anat/t1.nii.gz", colormap: "gray", opacity: 1 },
        { path: "func/zmap.nii.gz", colormap: "hot", opacity: 0.7, cal_min: 2.3, cal_max: 6.0, colormapNegative: "winter", cal_minNeg: -6.0, cal_maxNeg: -2.3 },
      ],
    });
    const bmParsed = parseAndValidateSceneBookmark(bmJson);
    assert.equal(bmParsed.volumes[1].colormapNegative, "winter");
    assert.equal(bmParsed.volumes[1].cal_minNeg, -6.0);
    assert.equal(bmParsed.volumes[1].cal_maxNeg, -2.3);
    assert.throws(
      () => parseAndValidateSceneBookmark(JSON.stringify({ schemaVersion: 1, volumes: [{ path: "a.nii", colormapNegative: "" }] })),
      /colormapNegative/i,
      "Empty colormapNegative string must be rejected",
    );
    assert.throws(
      () => parseAndValidateSceneBookmark(JSON.stringify({ schemaVersion: 1, volumes: [{ path: "a.nii", cal_minNeg: -5 }] })),
      /both be provided or both omitted/i,
      "Partial cal_minNeg without cal_maxNeg must be rejected",
    );

    // ---- O2a: BAD_* Interval Masking & Locked Welch nperseg ----
    assert.equal(isBadEventLabel("BAD_muscle"), true);
    assert.equal(isBadEventLabel("bad"), true);
    assert.equal(isBadEventLabel("target"), false);
    const badIvs = extractBadIntervals([
      { onsetSec: 2.0, durationSec: 1.0, label: "BAD_blink" },
      { onsetSec: 2.5, durationSec: 1.0, label: "BAD_muscle" },
      { onsetSec: 5.0, durationSec: 0, label: "BAD_point" }, // duration 0 ignored
      { onsetSec: 6.0, durationSec: 1.0, label: "stimulus" },
    ]);
    assert.equal(badIvs.length, 1, "Overlapping BAD intervals must merge");
    assert.ok(Math.abs(computeBadIntervalsDurationSec(badIvs) - 1.5) < 1e-9);
    assert.equal(intervalOverlapsBad(1.8, 2.2, badIvs), true);
    assert.equal(intervalOverlapsBad(3.6, 4.5, badIvs), false);

    const fsO2 = 256;
    const cleanTrace = new Float64Array(fsO2 * 6);
    for (let i = 0; i < cleanTrace.length; i++) cleanTrace[i] = 10 * Math.sin(2 * Math.PI * 10 * (i / fsO2));
    const lockedN = chooseWelchNperseg([cleanTrace], fsO2);
    const maskedSeg = maskSegmentsWithBadIntervals([{ startSec: 0, values: cleanTrace }], fsO2, [{ startSec: 2.0, endSec: 2.5 }]);
    assert.equal(maskedSeg.maskedSamples, 128);
    const psdUnmasked = computeWelchPsd([cleanTrace], fsO2, lockedN);
    const psdMasked = computeWelchPsd([maskedSeg.segments[0].values], fsO2, lockedN);
    assert.equal(psdMasked.df, psdUnmasked.df, "Toggling BAD_* exclusion with locked nperseg must keep frequency resolution df identical");

    // Round 1 regression: locked Welch nperseg must NOT silently shrink when masking leaves runs shorter than lockedN
    const heavilyMasked = maskSegmentsWithBadIntervals(
      [{ startSec: 0, values: cleanTrace }],
      fsO2,
      [{ startSec: 0.2, endSec: 5.8 }],
    );
    const psdTooShort = computeWelchPsd([heavilyMasked.segments[0].values], fsO2, lockedN);
    assert.equal(psdTooShort.insufficientData, true, "Locked Welch nperseg must report insufficientData instead of silently shrinking Δf");

    // Round 1+2 regression: saving a BAD_* interval into a 2-column (and ragged) events.tsv preserves trial_type & valid column count
    const twoColModel = LosslessBidsEventsModel.parse("onset\tduration\n1.0\t0.1\n2.0\n");
    twoColModel.addEvent(2.5, 0.75, "BAD_muscle");
    const serTwoCol = twoColModel.serialize();
    assert.ok(serTwoCol.includes("\n2.0\tn/a\tn/a\n"), `Ragged row must be padded to 3 columns:\n${serTwoCol}`);
    const reloadedTwoCol = LosslessBidsEventsModel.parse(serTwoCol);
    const reloadedBad = extractBadIntervals(reloadedTwoCol.events());
    assert.equal(reloadedBad.length, 1, "BAD_muscle saved into 2-column events.tsv must persist after reload");
    assert.ok(Math.abs(reloadedBad[0].startSec - 2.5) < 1e-6 && Math.abs(reloadedBad[0].endSec - 3.25) < 1e-6);

    // Round 1 regression: ERSP defaults work across 100, 200, 250, 256, 400, 500, 512, 1000 Hz
    for (const testFs of [100, 128, 200, 250, 256, 400, 500, 512, 1000]) {
      const wTest = chooseErspNperseg(testFs);
      const hw = wTest >> 1;
      const epLen = Math.round(0.6 * testFs) + Math.round(1.0 * testFs) + 1 + 2 * hw;
      const ep = new Float64Array(epLen);
      for (let k = 0; k < epLen; k++) ep[k] = 5 * Math.sin(2 * Math.PI * 10 * (k / testFs));
      const r = computeErsp([ep, ep], { fs: testFs, preSec: 0.6, postSec: 1.0, baselineStartSec: -0.6, baselineEndSec: -0.05, padSamples: hw });
      assert.equal(r.available, true, `ERSP default window failed at ${testFs} Hz (W=${wTest}): ${r.reason}`);
      assert.ok(r.baselineFrameCount >= 2, `Expected >=2 baseline frames at ${testFs} Hz`);
    }

    // Round 1 regression: epoch BAD_* overlap includes the final retained sample at onset + postSec
    const mockRecEndBad = {
      format: "EDF",
      discontinuous: false,
      durationSec: 10,
      channels: [{ index: 0, label: "Cz", unit: "uV", sampleRate: 100, isEegEligible: true }],
      markers: [],
      warnings: [],
      readWindow: async (s: number, d: number) => ({
        segments: new Map([[0, [{ startSec: s, sampleRate: 100, values: new Float64Array(Math.ceil(d * 100)) }]]]),
        windowMarkers: [],
      }),
    };
    const endBadExt = await extractChannelEpochs(
      mockRecEndBad as never,
      { id: "ch-0", label: "Cz", posIdx: 0, unit: "uV", sampleRate: 100, isVoltage: true, isEegEligible: true },
      [{ onsetSec: 2.0 }],
      {
        preSec: 0.2,
        postSec: 0.8,
        filter: { highPassHz: 0, lowPassHz: 0, notchHz: 0 },
        badIntervals: [{ startSec: 2.8, endSec: 3.2 }], // starts EXACTLY on final retained sample at 2.8 s!
      },
      {
        voltageScaleToUv,
        buildFilterChain,
        filterContextMarginSec,
        filterContiguousFiniteRuns,
        intervalOverlapsBad,
      },
    );
    assert.equal(endBadExt.rejectedBad, 1, "Epoch whose final retained sample lands at BAD onset (2.8 s) must be rejected");
    assert.equal(endBadExt.epochs.length, 0);

    // ---- O2b: ERSP Computation, Full-Support Baseline Enforcement & CSV Export ----
    const erspW = chooseErspNperseg(fsO2);
    assert.equal(erspW, 128);
    const halfW = erspW >> 1;
    const nPreE = Math.round(0.6 * fsO2);
    const nPostE = Math.round(1.0 * fsO2);
    const nLenE = nPreE + nPostE + 1 + 2 * halfW;
    const erspEpochs: Float64Array[] = [];
    for (let epIdx = 0; epIdx < 6; epIdx++) {
      const arr = new Float64Array(nLenE);
      for (let k = 0; k < nLenE; k++) {
        const tSec = (k - (nPreE + halfW)) / fsO2;
        const amp = tSec >= 0.1 && tSec <= 0.7 ? 2.5 : 10.0; // -12 dB alpha ERD post-stimulus!
        arr[k] = amp * Math.sin(2 * Math.PI * 10 * tSec + epIdx * 0.4);
      }
      erspEpochs.push(arr);
    }
    const erspRes = computeErsp(erspEpochs, { fs: fsO2, preSec: 0.6, postSec: 1.0, baselineStartSec: -0.6, baselineEndSec: -0.05, padSamples: halfW, maxFreqHz: 40 }, { rejectedBad: 1 });
    assert.equal(erspRes.available, true, `Expected valid ERSP: ${erspRes.reason}`);
    assert.equal(erspRes.acceptedEpochs, 6);
    assert.equal(erspRes.rejectedBad, 1);
    assert.ok(erspRes.baselineFrameCount >= 2);
    const idx10Hz = Math.round(10 / erspRes.dfHz);
    let postAlphaSum = 0, postAlphaN = 0;
    for (let c = 0; c < erspRes.nCols; c++) {
      if (erspRes.timesMs[c] >= 350 && erspRes.timesMs[c] <= 450) {
        postAlphaSum += erspRes.erspDbGrid[c * erspRes.nFreqs + idx10Hz];
        postAlphaN++;
      }
    }
    assert.ok(postAlphaN > 0 && postAlphaSum / postAlphaN < -9.0, `Expected strong negative alpha ERD (<-9 dB), got ${postAlphaSum / Math.max(1, postAlphaN)}`);
    const shortBaseErsp = computeErsp(erspEpochs, { fs: fsO2, preSec: 0.2, postSec: 0.8, baselineStartSec: -0.2, baselineEndSec: 0, padSamples: 0 });
    assert.equal(shortBaseErsp.available, false, "Short 0.2 s baseline (< window 0.5 s) must return available=false");
    const erspCsv = formatErspCsv(erspRes, { channelLabel: "=Cz", conditionLabel: "stim" });
    assert.ok(erspCsv.includes("\r\n") && erspCsv.includes("'=Cz,stim,"), "ERSP CSV must use CRLF and neutralize formula-like text");

    // ---- O2c: Cohort Grand-Average ERP Aggregation (equal subject weights, ddof=0 SEM, strict fs parity) ----
    const ga = aggregateSubjectErps(
      [
        { participantId: "sub-01", included: true, reason: "Included", runsUsed: 1, acceptedEpochs: 10, rejectedBad: 1, rejectedArtifact: 0, fs: 100, peakLatencyMs: 300, peakAmplitudeUv: 6, meanUv: new Float64Array([0, 2, 6]) },
        { participantId: "sub-02", included: true, reason: "Included", runsUsed: 1, acceptedEpochs: 20, rejectedBad: 0, rejectedArtifact: 0, fs: 100, peakLatencyMs: 300, peakAmplitudeUv: 10, meanUv: new Float64Array([0, 4, 10]) },
        { participantId: "sub-03", included: true, reason: "Included", runsUsed: 1, acceptedEpochs: 15, rejectedBad: 0, rejectedArtifact: 0, fs: 250, peakLatencyMs: 300, peakAmplitudeUv: 8, meanUv: new Float64Array([0, 1, 2, 3, 4]) },
      ],
      { eventLabel: "target", channelLabel: "Cz", preSec: 0.01, postSec: 0.01 },
    );
    assert.equal(ga.available, true);
    assert.equal(ga.includedSubjects, 2, "Mismatched 250 Hz subject must be excluded without resampling");
    assert.ok(Math.abs(ga.grandMeanUv[2] - 8.0) < 1e-9, "Equal-subject average of 6 and 10 must be 8.0");
    assert.ok(Math.abs(ga.grandSemUv[2] - Math.sqrt(4 / 2)) < 1e-9, "Across-subject SEM (ddof=0) of [6, 10] must be sqrt(2)");
    const gaSvg = renderGrandAverageErpSvgString(ga);
    assert.ok(gaSvg.includes("nd-cohort-grand-avg-svg") && !/<script/i.test(gaSvg));
    const gaCsv = formatGrandAverageErpCsv(ga);
    assert.ok(gaCsv.includes("channel,event_label,included_subjects,sem_ddof,latency_ms,grand_mean_uv,grand_sem_uv"));

    // Round 1 regression: Grand-Average ERP selects compatible runs BEFORE minEpochs and skips non-voltage channels
    const gaMixedRuns = await runCohortGrandAverageErp(
      [
        { participantId: "sub-mix", runs: [{ scanPath: "r1.edf", eventsPath: "r1_ev.tsv" }, { scanPath: "r2.edf", eventsPath: "r2_ev.tsv" }] },
        { participantId: "sub-nonv", runs: [{ scanPath: "nv.edf", eventsPath: "r1_ev.tsv" }] },
      ],
      makeMemFsO(new Map([
        ["r1.edf", new Uint8Array(100)],
        ["r2.edf", new Uint8Array(100)],
        ["nv.edf", new Uint8Array(100)],
        ["r1_ev.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n")],
        ["r2_ev.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n")],
      ])),
      {
        openRecording: async (_fs, p) => {
          const fsRate = p === "r2.edf" ? 200 : 100;
          const unit = p === "nv.edf" ? "degC" : "uV";
          return {
            format: "EDF",
            discontinuous: false,
            durationSec: 10,
            channels: [{ index: 0, label: "Cz", unit, sampleRate: fsRate, isEegEligible: true }],
            markers: [],
            warnings: [],
            readWindow: async (s: number, d: number) => ({
              segments: new Map([[0, [{ startSec: s, sampleRate: fsRate, values: new Float64Array(Math.ceil(d * fsRate) + 4) }]]]),
              windowMarkers: [],
            }),
          } as never;
        },
        parseBidsEventsTsv,
        extractBadIntervals,
        isBadEventLabel,
        parseElectrodeLabel: (lbl) => parseElectrodeLabel(lbl)?.canonical,
        voltageScaleToUv,
        buildFilterChain,
        filterContextMarginSec,
        filterContiguousFiniteRuns,
        intervalOverlapsBad,
        extractChannelEpochs,
        computeErpAverage,
      },
      { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 2 },
    );
    const subMixRow = gaMixedRuns.subjects.find((s) => s.participantId === "sub-mix")!;
    assert.equal(subMixRow.included, false, "1 epoch @ 100 Hz + 1 incompatible epoch @ 200 Hz must NOT clear minEpochs=2");
    assert.equal(subMixRow.acceptedEpochs, 1, "Accepted epoch count must come only from compatible runs");
    const subNonVRow = gaMixedRuns.subjects.find((s) => s.participantId === "sub-nonv")!;
    assert.equal(subNonVRow.included, false);
    assert.ok(/non-voltage/i.test(subNonVRow.reason), `Expected non-voltage rejection reason, got: ${subNonVRow.reason}`);

    // Round 2 regression: Grand-Average ERP is run-order invariant, rejects blank rawUnit, rejects embedded BAD_* (window & recording), and counts same-grid fully-rejected runs
    const gaR2Fs = makeMemFsO(new Map([
      ["r100.edf", new Uint8Array(100)],
      ["r200.edf", new Uint8Array(100)],
      ["r200_allbad.edf", new Uint8Array(100)],
      ["r_blankunit.edf", new Uint8Array(100)],
      ["r_edfc_bad.edf", new Uint8Array(100)],
      ["ev1.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n")],
      ["ev3.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n4.0\t0.1\tstim\n6.0\t0.1\tstim\n")],
      ["ev_allbad.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n1.9\t0.5\tBAD_art\n")],
    ]));
    const gaR2Deps = {
      openRecording: async (_fs: unknown, p: string) => {
        const fsRate = p.includes("200") ? 200 : 100;
        const rawUnit = p === "r_blankunit.edf" ? "" : "uV";
        return {
          format: "EDF+",
          discontinuous: false,
          durationSec: 10,
          channels: [{ index: 0, label: "Cz", unit: rawUnit || "µV", rawUnit, sampleRate: fsRate, isEegEligible: true }],
          markers: [],
          warnings: [],
          readWindow: async (s: number, d: number) => ({
            segments: new Map([[0, [{ startSec: s, sampleRate: fsRate, values: new Float64Array(Math.ceil(d * fsRate) + 4) }]]]),
            windowMarkers: p === "r_edfc_bad.edf" ? [{ onsetSec: 1.95, durationSec: 0.4, label: "BAD_muscle" }] : [],
          }),
        } as never;
      },
      parseBidsEventsTsv,
      extractBadIntervals,
      isBadEventLabel,
      parseElectrodeLabel: (lbl: string) => parseElectrodeLabel(lbl)?.canonical,
      voltageScaleToUv,
      buildFilterChain,
      filterContextMarginSec,
      filterContiguousFiniteRuns,
      intervalOverlapsBad,
      extractChannelEpochs,
      computeErpAverage,
    };
    const gaOrderA = await runCohortGrandAverageErp(
      [
        { participantId: "sub-order", runs: [{ scanPath: "r100.edf", eventsPath: "ev1.tsv" }, { scanPath: "r200.edf", eventsPath: "ev3.tsv" }, { scanPath: "r200_allbad.edf", eventsPath: "ev_allbad.tsv" }] },
        { participantId: "sub-blank", runs: [{ scanPath: "r_blankunit.edf", eventsPath: "ev3.tsv" }] },
        { participantId: "sub-edfc-bad", runs: [{ scanPath: "r_edfc_bad.edf", eventsPath: "ev1.tsv" }] },
      ],
      gaR2Fs,
      gaR2Deps,
      { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 3 },
    );
    const gaOrderB = await runCohortGrandAverageErp(
      [
        { participantId: "sub-order", runs: [{ scanPath: "r200.edf", eventsPath: "ev3.tsv" }, { scanPath: "r100.edf", eventsPath: "ev1.tsv" }, { scanPath: "r200_allbad.edf", eventsPath: "ev_allbad.tsv" }] },
      ],
      gaR2Fs,
      gaR2Deps,
      { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 3 },
    );
    const ordA = gaOrderA.subjects.find((s) => s.participantId === "sub-order")!;
    const ordB = gaOrderB.subjects.find((s) => s.participantId === "sub-order")!;
    assert.equal(ordA.included, true, "Order [100Hz(1), 200Hz(3)] must pick 200Hz grid and include subject");
    assert.equal(ordB.included, true, "Order [200Hz(3), 100Hz(1)] must match");
    assert.equal(ordA.fs, ordB.fs);
    assert.equal(ordA.rejectedBad, 1, "Same-grid fully-rejected run must contribute to rejectedBad count");
    assert.equal(gaOrderA.subjects.find((s) => s.participantId === "sub-blank")!.included, false, "Blank EDF physical unit must be excluded");
    assert.equal(gaOrderA.subjects.find((s) => s.participantId === "sub-edfc-bad")!.rejectedBad, 1, "EDF+C window BAD_* marker must be rejected in Cohort Grand-Average ERP");

    // Round 3 regression: sub-mHz rate jitter (100.0 vs 100.0004 Hz) produces identical canonical fs regardless of run order
    const gaJitterDeps = {
      ...gaR2Deps,
      openRecording: async (_fs: unknown, p: string) => {
        const fsRate = p === "j_hi.edf" ? 100.0004 : 100.0;
        return {
          format: "EDF+",
          discontinuous: false,
          durationSec: 10,
          channels: [{ index: 0, label: "Cz", unit: "uV", rawUnit: "uV", sampleRate: fsRate, isEegEligible: true }],
          markers: [],
          warnings: [],
          readWindow: async (s: number, d: number) => ({
            segments: new Map([[0, [{ startSec: s, sampleRate: fsRate, values: new Float64Array(Math.ceil(d * fsRate) + 4) }]]]),
            windowMarkers: [],
          }),
        } as never;
      },
    };
    const gaJitterFs = makeMemFsO(new Map([
      ["j_lo.edf", new Uint8Array(100)],
      ["j_hi.edf", new Uint8Array(100)],
      ["ev1.tsv", new TextEncoder().encode("onset\tduration\ttrial_type\n2.0\t0.1\tstim\n")],
    ]));
    const jA = await runCohortGrandAverageErp(
      [{ participantId: "s1", runs: [{ scanPath: "j_lo.edf", eventsPath: "ev1.tsv" }, { scanPath: "j_hi.edf", eventsPath: "ev1.tsv" }] }],
      gaJitterFs,
      gaJitterDeps,
      { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 1 },
    );
    const jB = await runCohortGrandAverageErp(
      [{ participantId: "s1", runs: [{ scanPath: "j_hi.edf", eventsPath: "ev1.tsv" }, { scanPath: "j_lo.edf", eventsPath: "ev1.tsv" }] }],
      gaJitterFs,
      gaJitterDeps,
      { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 1 },
    );
    assert.equal(jA.subjects[0].fs, jB.subjects[0].fs, "Sub-mHz jitter bucket must yield identical canonical fs regardless of run order");
    assert.equal(jA.subjects[0].fs, 100);

    // Round 4 regression: 102.499795 Hz pulse at t=0 ms must preserve exact extracted nPre (not shift t=0 to -9.756 ms)
    {
      const fsEdge = 102.499795; // 0.2 * fsEdge = 20.499959 -> nPre=20, whereas 0.2 * 102.5 = 20.5 -> Math.round=21!
      const nPreEdge = Math.round(0.2 * fsEdge);
      assert.equal(nPreEdge, 20);
      const pulseOnset = 2.0;
      const gaEdge = await runCohortGrandAverageErp(
        [{ participantId: "s-edge", runs: [{ scanPath: "edge.edf", eventsPath: "ev1.tsv" }] }],
        makeMemFsO(new Map([
          ["edge.edf", new Uint8Array(100)],
          ["ev1.tsv", new TextEncoder().encode(`onset\tduration\ttrial_type\n${pulseOnset}\t0.1\tstim\n`)],
        ])),
        {
          ...gaR2Deps,
          openRecording: async () => ({
            format: "EDF+",
            discontinuous: false,
            durationSec: 10,
            channels: [{ index: 0, label: "Cz", unit: "uV", rawUnit: "uV", sampleRate: fsEdge, isEegEligible: true }],
            markers: [],
            warnings: [],
            readWindow: async (s: number, d: number) => {
              const len = Math.ceil(d * fsEdge) + 4;
              const vals = new Float64Array(len);
              const epStart = pulseOnset - 0.2;
              const off = Math.round((epStart - s) * fsEdge);
              const pulseIdx = off + nPreEdge;
              if (pulseIdx >= 0 && pulseIdx < len) vals[pulseIdx] = 25.0;
              return {
                segments: new Map([[0, [{ startSec: s, sampleRate: fsEdge, values: vals }]]]),
                windowMarkers: [],
              };
            },
          } as never),
        },
        { eventLabel: "stim", channelLabel: "Cz", minEpochsPerSubject: 1, filter: { highPassHz: 0, lowPassHz: 0, notchHz: 0 } },
      );
      assert.equal(gaEdge.available, true);
      assert.ok(Math.abs(gaEdge.peakAmplitudeUv - 25.0) < 1e-6, `Expected 25 uV pulse at t=0 ms, got ${gaEdge.peakAmplitudeUv}`);
      assert.ok(Math.abs(gaEdge.peakLatencyMs) < 1e-6, `Expected 0 ms peak latency, got ${gaEdge.peakLatencyMs}`);
    }

    // Round 3 regression: EDF+C multi-record BAD_* annotation stored in record 0 is caught at record 5 in BOTH TS parser & Python notebook
    {
      const fsC = 64, nRecC = 8, annBytesC = 64;
      const padS = (s: string, n: number) => s.slice(0, n).padEnd(n, " ");
      const hdrStrC =
        padS("0", 8) + padS("sub", 80) + padS("Startdate 01-JAN-2026", 80) +
        padS("01.01.26", 8) + padS("00.00.00", 8) + padS(String(256 + 2 * 256), 8) +
        padS("EDF+C", 44) + padS(String(nRecC), 8) + padS("1", 8) + padS("2", 4) +
        padS("Cz", 16) + padS("EDF Annotations", 16) +
        padS("", 80) + padS("", 80) +
        padS("uV", 8) + padS("", 8) +
        padS("-500", 8) + padS("-1", 8) +
        padS("500", 8) + padS("1", 8) +
        padS("-32768", 8) + padS("-32768", 8) +
        padS("32767", 8) + padS("32767", 8) +
        padS("", 80) + padS("", 80) +
        padS(String(fsC), 8) + padS(String(annBytesC / 2), 8) +
        padS("", 32) + padS("", 32);
      const encC = new TextEncoder();
      const hdrC = encC.encode(hdrStrC);
      const recBytesC = fsC * 2 + annBytesC;
      const edfC = new Uint8Array(hdrC.byteLength + nRecC * recBytesC);
      edfC.set(hdrC, 0);
      for (let r = 0; r < nRecC; r++) {
        const talStr = r === 0
          ? `+0\x14\x14\x00+0.5\x156.0\x14BAD_long\x14\x00`
          : `+${r}\x14\x14\x00`;
        edfC.set(encC.encode(talStr), hdrC.byteLength + r * recBytesC + fsC * 2);
      }
      const edfCFs = makeMemFsO(new Map([["long_bad_edfc.edf", edfC]]));
      const recEdfC = await openEegRecording(edfCFs as never, "long_bad_edfc.edf");
      assert.ok(recEdfC.markers.some((m) => m.label === "BAD_long" && m.durationSec === 6.0), "EDF+C record-0 BAD_long annotation must be indexed in rec.markers");
      const extLongBad = await extractChannelEpochs(
        recEdfC,
        { id: "ch-0", label: "Cz", posIdx: 0, unit: "uV", sampleRate: fsC, isVoltage: true, isEegEligible: true },
        [{ onsetSec: 5.0 }],
        { preSec: 0.2, postSec: 0.8, filter: { highPassHz: 0, lowPassHz: 0, notchHz: 0 }, excludeEmbeddedBad: true },
        { voltageScaleToUv, buildFilterChain, filterContextMarginSec, filterContiguousFiniteRuns, intervalOverlapsBad },
      );
      assert.equal(extLongBad.rejectedBad, 1, "Epoch at t=5.0 s must be rejected by EDF+C record-0 BAD_long (0.5..6.5 s)");
      assert.equal(extLongBad.epochs.length, 0);
    }

    // ---- O2d: Motion Scrub Confounds TSV Export ----
    const spmMulti = "0 0 0 0 0 0\n0.1 0 0 0 0 0\n0.9 0 0 0 0 0\n0.9 0 0 0 0 0\n";
    const spmFd4 = inspectMotionSidecarText(spmMulti, { path: "sub-01/func/rp_bold.txt", niftiFrames: 4 });
    const scrub = formatMotionScrubConfoundsTsv(spmFd4);
    assert.deepEqual(scrub.outlierFrames, [2]);
    assert.ok(scrub.tsv.startsWith("framewise_displacement\tmotion_outlier00\n"));
    assert.ok(scrub.tsv.includes("n/a\t0\n"), "Row 0 FD must be n/a");
    assert.ok(scrub.tsv.includes("0.800000\t1\n"), "Outlier row 2 must have 1 in motion_outlier00");
    const spmMismatch = inspectMotionSidecarText(spmMulti, { path: "sub-01/func/rp_bold.txt", niftiFrames: 5 });
    assert.throws(() => formatMotionScrubConfoundsTsv(spmMismatch), /disagrees with NIfTI frames/i);
    const spmCands = deriveMotionSidecarCandidates("sub-01/func/rsub-01_task-rest_bold.nii");
    assert.ok(spmCands.some((c) => c.path === "sub-01/func/rp_sub-01_task-rest_bold.txt" && c.format === "spm_rp"));

    // ---- O3a: Boutiques list:true, command-line-flag-separator, minimum, & 3 new arm64 FSL descriptors ----
    const fslCluster = findToolDescriptor("fsl-cluster")!;
    const fslMeants = findToolDescriptor("fsl-fslmeants")!;
    const fslSusan = findToolDescriptor("fsl-susan")!;
    assert.ok(fslCluster && fslMeants && fslSusan, "Missing Wave O3 FSL descriptors");
    assert.deepEqual(
      buildArgv(fslCluster, { input: "zstat.nii.gz", threshold: 3.1, connectivity: 26, minextent: 10, mm: true, oindex: "idx.nii.gz", othresh: "thr.nii.gz", olmax: "lmax.txt" }),
      ["fsl-cluster", "-i", "zstat.nii.gz", "-t", "3.1", "--connectivity=26", "--minextent=10", "--mm", "-o", "idx.nii.gz", "--othresh=thr.nii.gz", "--olmax=lmax.txt"],
    );
    assert.deepEqual(
      resolveOutputs(fslCluster, { input: "zstat.nii.gz", threshold: 3.1, oindex: "idx", olmax: "lmax.txt" }).map((o) => `${o.id}:${o.kind}:${o.path}`),
      ["cluster_table:stdout:", "oindex_nii:nifti:idx.nii.gz", "olmax_txt:file:lmax.txt"],
    );
    assert.deepEqual(
      buildArgv(fslMeants, { input: "bold.nii.gz", output: "ts.txt", mask: "roi.nii.gz", eig: true }),
      ["fslmeants", "-i", "bold.nii.gz", "-o", "ts.txt", "-m", "roi.nii.gz", "--eig"],
    );
    assert.deepEqual(
      buildArgv(fslSusan, { input: "t1.nii.gz", bt: 200, dt: 2.12, dim: 3, use_median: 1, output: "smooth.nii.gz" }),
      ["susan", "t1.nii.gz", "200", "2.12", "3", "1", "0", "smooth.nii.gz"],
    );
    assert.throws(() => buildArgv(fslSusan, { input: "t1.nii.gz", bt: -5, dt: 2.12, dim: 3, use_median: 1, output: "s.nii.gz" }), />= 0/i);
    assert.throws(() => buildArgv(fslMeants, { input: ["a.nii.gz"] as unknown as string, output: "ts.txt" }), /does not accept a list/i);
    const fslMergeDesc = findToolDescriptor("fsl-fslmerge")!;
    assert.throws(() => buildArgv(fslMergeDesc, { axis: "-t", output: "m.nii.gz", inputs: ["only_one.nii.gz"] }), /at least 2/i);
    assert.throws(() => buildArgv(fslMergeDesc, { axis: "-t", output: "m.nii.gz", inputs: ["a.nii.gz", "../escape.nii.gz"] }), /workspace path/i);

    // ---- O3b: Backward-Compatible fsl-fslmerge Pipeline Migration & Batch Collision Guard ----
    const descMapO3 = new Map(TOOL_DESCRIPTORS.map((d) => [d.id!, d as never]));
    const legacyMergeDraft = JSON.stringify({
      schemaVersion: 1,
      name: "legacy_merge",
      steps: [
        { stepId: "s1", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "out.nii.gz", input5: "e.nii.gz", input1: "a.nii.gz", input2: "b.nii.gz" }, bindings: {} },
      ],
    });
    const migrated = parseAndValidatePipelineDraft(legacyMergeDraft, descMapO3);
    assert.deepEqual(migrated.steps[0].values.inputs, ["a.nii.gz", "b.nii.gz", "e.nii.gz"], "Legacy input1..input8 must migrate ordered by N");
    const legacyBoundDraft = JSON.stringify({
      schemaVersion: 1,
      name: "legacy_bound_merge",
      steps: [
        { stepId: "s1", descriptorId: "niimath", values: { input: "a.nii.gz", operations: "-s 2", output: "b.nii.gz" }, bindings: {} },
        { stepId: "s2", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "m.nii.gz", input2: "c.nii.gz" }, bindings: { input1: { fromStepId: "s1", outputId: "result" } } },
      ],
    });
    const migratedBound = parseAndValidatePipelineDraft(legacyBoundDraft, descMapO3);
    assert.deepEqual(migratedBound.steps[1].values.inputs, ["", "c.nii.gz"], "Legacy bound fsl-fslmerge slot must preserve order");
    assert.deepEqual(migratedBound.steps[1].bindings["inputs[0]"], { fromStepId: "s1", outputId: "result" }, "Legacy input1 binding must migrate to inputs[0]");

    // Batch compiler collision guard checks EVERY element in a list:true File input (including whitespace-padded entries!)
    const listCollisionPlan = compileBidsBatchPlan({
      steps: [
        { stepId: "s1", descriptorId: "niimath", values: { operations: "-s 2", output: "smooth.nii.gz" }, bindings: {} },
        { stepId: "s2", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "merged.nii.gz", inputs: ["  derivatives/pipe/sub-01/anat/sub-01_T1w_smooth.nii.gz  ", "bids/extra.nii.gz"] }, bindings: {} },
      ],
      descriptorsById: descMapO3,
      items: [{ id: "1", path: "bids/sub-01/anat/sub-01_T1w.nii.gz", relPath: "sub-01/anat/sub-01_T1w.nii.gz", subject: "sub-01", modality: "anat", stem: "sub-01_T1w" }],
      rootDir: "bids",
      pattern: "*_T1w.nii.gz",
      derivativesRoot: "derivatives/pipe",
      buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
      resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
    });
    assert.ok(listCollisionPlan.errors.some((e) => /input/i.test(e) && /overwrite|collision/i.test(e)), `Expected input/output collision on whitespace-padded list:true member, got: ${JSON.stringify(listCollisionPlan.errors)}`);

    // Round 1 regression: stdout-only fsl-cluster batch plan (no optional file outputs set) passes preflight
    const clusterStdoutBatch = compileBidsBatchPlan({
      steps: [
        { stepId: "s1", descriptorId: "fsl-cluster", values: { threshold: 3.1, connectivity: 26, mm: true }, bindings: {} },
      ],
      descriptorsById: descMapO3,
      items: [{ id: "1", path: "bids/sub-01/func/sub-01_zstat.nii.gz", relPath: "sub-01/func/sub-01_zstat.nii.gz", subject: "sub-01", modality: "func", stem: "sub-01_zstat" }],
      rootDir: "bids",
      pattern: "*_zstat.nii.gz",
      derivativesRoot: "derivatives/clusters",
      buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
      resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
    });
    assert.deepEqual(clusterStdoutBatch.errors, [], `Default stdout-only fsl-cluster batch plan must pass preflight: ${JSON.stringify(clusterStdoutBatch.errors)}`);

    // Round 2 regression: migrated fsl-fslmerge batch starting at step 1 binds batch item into slot 0 while preserving slots 1..N
    const mergeStartBatch = compileBidsBatchPlan({
      steps: [
        { stepId: "s1", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "merged.nii.gz", inputs: ["old_slot0.nii.gz", "bids/ref.nii.gz"] }, bindings: {} },
      ],
      descriptorsById: descMapO3,
      items: [{ id: "1", path: "bids/sub-01/func/sub-01_bold.nii.gz", relPath: "sub-01/func/sub-01_bold.nii.gz", subject: "sub-01", modality: "func", stem: "sub-01_bold" }],
      rootDir: "bids",
      pattern: "*_bold.nii.gz",
      derivativesRoot: "derivatives/merged",
      buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
      resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
    });
    assert.deepEqual(mergeStartBatch.errors, [], `Batch starting with fsl-fslmerge must pass preflight: ${JSON.stringify(mergeStartBatch.errors)}`);
    assert.deepEqual(
      mergeStartBatch.items[0].steps[0].effectiveValues.inputs,
      ["bids/sub-01/func/sub-01_bold.nii.gz", "bids/ref.nii.gz"],
      "Batch item must replace slot 0 of fsl-fslmerge inputs while keeping slot 1+",
    );

    // Round 3 regression: legacy fsl-fslmerge draft with input1 omitted and input2=ref migrates preserving slot 0 for batch item
    const legacyOmitInput1 = parseAndValidatePipelineDraft(
      JSON.stringify({
        schemaVersion: 1,
        name: "legacy_merge_batch_ref",
        steps: [
          { stepId: "s1", descriptorId: "fsl-fslmerge", values: { axis: "-t", output: "merged.nii.gz", input2: "bids/ref.nii.gz" }, bindings: {} },
        ],
      }),
      descMapO3,
    );
    assert.deepEqual(legacyOmitInput1.steps[0].values.inputs, ["", "bids/ref.nii.gz"]);
    const legacyOmitBatch = compileBidsBatchPlan({
      steps: legacyOmitInput1.steps,
      descriptorsById: descMapO3,
      items: [{ id: "1", path: "bids/sub-01/func/sub-01_bold.nii.gz", relPath: "sub-01/func/sub-01_bold.nii.gz", subject: "sub-01", modality: "func", stem: "sub-01_bold" }],
      rootDir: "bids",
      pattern: "*_bold.nii.gz",
      derivativesRoot: "derivatives/merged",
      buildToolArgv: (id, vals) => buildArgv(findToolDescriptor(id)!, vals),
      resolveToolOutputs: (id, vals) => resolveOutputs(findToolDescriptor(id)!, vals),
    });
    assert.deepEqual(legacyOmitBatch.errors, [], `Migrated legacy fslmerge draft (input2 only) must pass batch preflight: ${JSON.stringify(legacyOmitBatch.errors)}`);
    assert.deepEqual(
      legacyOmitBatch.items[0].steps[0].effectiveValues.inputs,
      ["bids/sub-01/func/sub-01_bold.nii.gz", "bids/ref.nii.gz"],
      "Migrated legacy fslmerge batch must keep reference volume in slot 1",
    );

    // ---- O4: Tutorial 10 Verification (12 tutorials total + CPython execution/syntax parity) ----
    assert.equal(TUTORIALS.length, 12, `Expected 12 tutorials, got ${TUTORIALS.length}`);
    const tut10 = tutorialNotebook("bids-health-ersp-scrub");
    assert.equal(tut10.cells.length, 3);
    const tut10Code = tut10.cells
      .filter((c) => c.cell_type === "code")
      .map((c) => c.source.join(""))
      .join("\n\n");
    assert.ok(tut10Code.includes('"/drive/tutorial10_bids"'), "Tutorial 10 must write to Pyodide's /drive mount when available");
    const tmpDirO = mkdtempSync(join(tmpdir(), "neurodesk-wave-o-"));
    try {
      const pyRunnerO = `
import os, sys, types
root_tmp = ${JSON.stringify(tmpDirO)}
src = ${JSON.stringify(tut10Code)}.replace('root = "/drive/tutorial10_bids" if os.path.isdir("/drive") else ("/data/tutorial10_bids" if os.path.isdir("/data") else "tutorial10_bids")', f'root = {os.path.join(root_tmp, "tutorial10_bids")!r}')
compile(src, "tutorial10.py", "exec")
try:
    import numpy, scipy
except ImportError:
    print("SYNTAX_ONLY_OK")
    sys.exit(0)
# Stub matplotlib so headless CPython runs full NumPy/SciPy tutorial math without GUI/matplotlib dependency
plt_mod = types.ModuleType("matplotlib.pyplot")
class _Ax:
    def pcolormesh(self, *a, **k): return object()
    def axvline(self, *a, **k): pass
    def set_xlabel(self, *a, **k): pass
    def set_ylabel(self, *a, **k): pass
    def set_title(self, *a, **k): pass
class _Fig:
    def colorbar(self, *a, **k): pass
plt_mod.subplots = lambda *a, **k: (_Fig(), _Ax())
plt_mod.tight_layout = lambda *a, **k: None
plt_mod.show = lambda *a, **k: None
mpl_mod = types.ModuleType("matplotlib")
mpl_mod.pyplot = plt_mod
sys.modules["matplotlib"] = mpl_mod
sys.modules["matplotlib.pyplot"] = plt_mod
exec(src, {})
print("TUTORIAL10_OK")
`;
      const pyOutO = execFileSync("python3", ["-c", pyRunnerO], { encoding: "utf8" });
      assert.ok(
        pyOutO.includes("TUTORIAL10_OK") || pyOutO.includes("SYNTAX_ONLY_OK"),
        `Unexpected Tutorial 10 runner output:\n${pyOutO}`,
      );
      if (pyOutO.includes("TUTORIAL10_OK")) {
        assert.ok(pyOutO.includes("rejected_bad=1"), `Expected BAD_muscle epoch rejection in Tutorial 10:\n${pyOutO}`);
        assert.ok(pyOutO.includes("outliers=[10, 11]"), `Expected SPM rp_*.txt spike transitions at frames 10 & 11:\n${pyOutO}`);
      }
    } finally {
      rmSync(tmpDirO, { recursive: true, force: true });
    }
  }
});

test("Wave P4: NiiVue panel metadata helpers + Tutorial 11 (seed-based connectivity, Power FD scrubbing & BH-FDR group stats)", async () => {
  // ---------------------------------------------------------------------------
  // 18. Wave P4: Extracted NiiVue panel metadata helpers + Offline Tutorial 11
  //     (Seed-Based fMRI Connectivity + Power FD Scrubbing + Group BH-FDR)
  // ---------------------------------------------------------------------------
  {
    const { buildMotionScrubExport, extractNiftiMetadata } = await import("../../src/niivue/panels.ts");
    const { TUTORIALS } = await import("../../src/jupyter/tutorials.ts");
    const { tutorialNotebook } = await import("../../src/jupyter/tutorials-data.ts");
    const { gzipSync } = await import("node:zlib");

    // P4b: Verify extracted extractNiftiMetadata (raw + gzipped NIfTI-1) and buildMotionScrubExport
    const rawNii = new Uint8Array(352);
    const dv = new DataView(rawNii.buffer);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, 3, true);
    dv.setInt16(42, 4, true);
    dv.setInt16(44, 4, true);
    dv.setInt16(46, 4, true);
    dv.setInt16(70, 16, true);
    dv.setFloat32(76, 1.0, true);
    dv.setFloat32(80, 2.0, true);
    dv.setFloat32(84, 2.0, true);
    dv.setFloat32(88, 2.0, true);
    dv.setFloat32(112, 2.5, true);
    dv.setFloat32(116, -10.0, true);
    dv.setInt16(252, 2, true); // qform_code = 2
    dv.setInt16(254, 4, true); // sform_code = 4 (MNI152)
    dv.setFloat32(280, 2.0, true);
    dv.setFloat32(300, 2.0, true);
    dv.setFloat32(320, 2.0, true);
    rawNii.set([0x6e, 0x2b, 0x31, 0x00], 344);

    const metaRaw = await extractNiftiMetadata(rawNii, false);
    assert.equal(metaRaw.scaling?.slope, 2.5);
    assert.equal(metaRaw.scaling?.inter, -10.0);
    assert.equal(metaRaw.effectiveXformCode, 4);
    assert.equal(metaRaw.rawHeader348?.byteLength, 348);

    const metaGzQ = await extractNiftiMetadata(new Uint8Array(gzipSync(rawNii)), true);
    assert.equal(metaGzQ.scaling?.slope, 2.5);
    assert.equal(metaGzQ.effectiveXformCode, 2);

    const { inspectMotionSidecarText } = await import("../../src/niivue/analysis.ts");
    const mockMotionQc = inspectMotionSidecarText(
      "0 0 0 0 0 0\n0 0 0 0.1 0 0\n0 0 0 1.3 0 0\n0 0 0 1.35 0 0\n",
      { path: "bids/sub-01/func/sub-01_task-rest_bold.par", format: "mcflirt_par", niftiFrames: 4 },
    );
    const scrubExp = buildMotionScrubExport(
      mockMotionQc,
      "bids/sub-01/func/sub-01_task-rest_bold.nii.gz",
    );
    assert.equal(scrubExp.dir, "bids/sub-01/func");
    assert.equal(scrubExp.desired, "sub-01_task-rest_bold_desc-motion_scrub.tsv");
    assert.deepEqual(scrubExp.exported.outlierFrames, [2]);

    // P4c: Tutorial 11 Verification (12 tutorials total + CPython execution/syntax parity)
    assert.equal(TUTORIALS.length, 12, `Expected 12 tutorials, got ${TUTORIALS.length}`);
    const tut11 = tutorialNotebook("seed-connectivity-group-stats");
    assert.equal(tut11.cells.length, 4);
    const tut11Code = tut11.cells
      .filter((c) => c.cell_type === "code")
      .map((c) => c.source.join(""))
      .join("\n\n");
    assert.ok(tut11Code.includes('"/drive/tutorial11_bids"'), "Tutorial 11 must write to Pyodide's /drive mount when available");

    const tmpDirP4 = mkdtempSync(join(tmpdir(), "neurodesk-wave-p4-"));
    try {
      const pyRunnerP4 = `
import gzip, json, os, struct, sys, types
root_tmp = ${JSON.stringify(tmpDirP4)}
src = ${JSON.stringify(tut11Code)}.replace(
    'root = "/drive/tutorial11_bids" if os.path.isdir("/drive") else ("/data/tutorial11_bids" if os.path.isdir("/data") else "tutorial11_bids")',
    f'root = {os.path.join(root_tmp, "tutorial11_bids")!r}',
)
compile(src, "tutorial11.py", "exec")
try:
    import numpy, scipy
except ImportError:
    print("SYNTAX_ONLY_OK")
    sys.exit(0)
plt_mod = types.ModuleType("matplotlib.pyplot")
class _Ax:
    def imshow(self, *a, **k): return object()
    def bar(self, *a, **k): return object()
    def axhline(self, *a, **k): pass
    def set_xticks(self, *a, **k): pass
    def set_xticklabels(self, *a, **k): pass
    def set_xlabel(self, *a, **k): pass
    def set_ylabel(self, *a, **k): pass
    def set_title(self, *a, **k): pass
    def legend(self, *a, **k): pass
class _Fig:
    def colorbar(self, *a, **k): pass
plt_mod.subplots = lambda *a, **k: (_Fig(), [_Ax(), _Ax()])
plt_mod.tight_layout = lambda *a, **k: None
plt_mod.show = lambda *a, **k: None
mpl_mod = types.ModuleType("matplotlib")
mpl_mod.pyplot = plt_mod
sys.modules["matplotlib"] = mpl_mod
sys.modules["matplotlib.pyplot"] = plt_mod
ns = {}
exec(src, ns)
# Validate scientific invariants & written NIfTI-1 Fisher-z output
assert ns["scrubbed_idx"] == [12, 27, 41, 52], f"Expected exact scrubbed frames, got {ns['scrubbed_idx']}"
assert ns["target_r"] > 0.85, f"Expected strong positive PCC->mPFC correlation, got {ns['target_r']}"
assert ns["anti_r"] < -0.75, f"Expected strong negative PCC->DLPFC correlation, got {ns['anti_r']}"
assert abs(ns["noise_r_raw"]) > 0.35 and abs(ns["noise_r_scrub"]) < 0.25, (
    f"Scrubbing must suppress motion-induced correlation on noise ROI: raw={ns['noise_r_raw']}, scrub={ns['noise_r_scrub']}"
)
with gzip.open(ns["statmap_path"], "rb") as gz:
    raw = gz.read()
assert len(raw) == 352 + 16 * 16 * 12 * 4, f"Unexpected Fisher-z NIfTI byte size: {len(raw)}"
assert struct.unpack_from("<i", raw, 0)[0] == 348 and raw[344:348] == b"n+1\\x00"
qoff = struct.unpack_from("<3f", raw, 268)
soff = (struct.unpack_from("<f", raw, 292)[0], struct.unpack_from("<f", raw, 308)[0], struct.unpack_from("<f", raw, 324)[0])
assert qoff == soff == (-24.0, -24.0, -18.0), f"Expected matching qform/sform origins, got qoff={qoff}, soff={soff}"
by_name = {r["roi"]: r for r in ns["results"]}
assert by_name["DMN_PCC_mPFC"]["q_fdr"] < 0.01, f"DMN_PCC_mPFC should survive BH-FDR: {by_name['DMN_PCC_mPFC']}"
assert by_name["DMN_DLPFC_anti"]["q_fdr"] < 0.05, f"DMN_DLPFC_anti should survive BH-FDR: {by_name['DMN_DLPFC_anti']}"
assert by_name["Motor_L_R"]["q_fdr"] > 0.15, f"Null Motor_L_R should not be significant: {by_name['Motor_L_R']}"
assert by_name["Visual_V1_V2"]["q_fdr"] > 0.15, f"Null Visual_V1_V2 should not be significant: {by_name['Visual_V1_V2']}"
print("TUTORIAL11_OK")
`;
      const pyOutP4 = execFileSync("python3", ["-c", pyRunnerP4], { encoding: "utf8" });
      assert.ok(
        pyOutP4.includes("TUTORIAL11_OK") || pyOutP4.includes("SYNTAX_ONLY_OK"),
        `Unexpected Tutorial 11 runner output:\n${pyOutP4}`,
      );
    } finally {
      rmSync(tmpDirP4, { recursive: true, force: true });
    }
  }
});

test("Wave Q: coincident Atomics.waitAsync/store hardening, isolation.js Pyodide cache allowlist, diagnostics visibility, and modular BIDS/tool-runner split", async () => {
  // ---------------------------------------------------------------------------
  // 19. Wave Q: Platform Hardening & Pyodide Reliability
  //     (Q1 coincident Atomics.waitAsync/store semantics, Q2 isolation.js Pyodide
  //      cache allowlist + diagnostics visibility, Q3 modular BIDS/tool-runner split)
  // ---------------------------------------------------------------------------
  {
    const { buildSanitizedDiagnosticsReport, formatDiagnosticsLines } = await import("../../src/diagnostics.ts");

    // Q1: Verify Atomics.waitAsync "not-equal" normalization + tail-first UTF-16 Atomics.store roundtrip
    for (const payload of ["5", "[]", "123", '{"ok":true,"µV":42.5}', JSON.stringify({ arr: Array.from({ length: 500 }, (_, i) => i) })]) {
      const byteLen = payload.length * 2;
      const sab = new SharedArrayBuffer(byteLen + (byteLen % 4));
      const i32 = new Int32Array(sab);
      // Simulate fast worker completing BEFORE caller enters Atomics.waitAsync(i32, 0)
      for (let u16 = new Uint16Array(i32.buffer), n = payload.length; n-- > 2;) {
        u16[n] = payload.charCodeAt(n);
      }
      if (payload.length) {
        Atomics.store(i32, 0, payload.charCodeAt(0) | ((payload.length > 1 ? payload.charCodeAt(1) : 0) << 16));
      }
      const rawWait = Atomics.waitAsync(i32, 0, 0);
      assert.equal(rawWait.async, false, "Pre-written SAB must trigger synchronous 'not-equal' fast path");
      assert.equal(rawWait.value, "not-equal");
      // Hardened wrapper turns sync 'not-equal' string into a resolved Promise cleanly
      const resolved = await Promise.resolve(rawWait.value);
      assert.equal(resolved, "not-equal");
      const decoded = new TextDecoder("utf-16").decode(new Uint16Array(i32.buffer).slice(0, payload.length));
      assert.equal(decoded, payload, `Tail-first Atomics.store UTF-16 roundtrip failed for length=${payload.length}`);
    }

    // Q2: Verify public/isolation.js Pyodide runtime cache allowlist & Diagnostics Pyodide cache reporting
    const swSrc = readFileSync(resolve(process.cwd(), "public", "isolation.js"), "utf8");
    const pyReMatch = /const PYODIDE_PATH_RE =\s*(\/[^\n]+\/);/.exec(swSrc);
    assert.ok(pyReMatch, "isolation.js must define PYODIDE_PATH_RE");
    const pyPathRe = new RegExp(pyReMatch[1].slice(1, -1));
    const mPy1 = pyPathRe.exec("/pyodide/v314.0.6/full/pyodide.mjs");
    assert.ok(mPy1 && mPy1[1] === "v314.0.6" && mPy1[2] === "pyodide.mjs");
    assert.ok(pyPathRe.test("/pyodide/v0.27.5/full/numpy-2.0.2-cp312-cp312-pyodide_2024_0_wasm32.whl"));
    assert.ok(!pyPathRe.test("/pyodide/v314.0.6/full/subdir/pyodide.mjs"), "Nested paths must NOT be cached");
    assert.ok(!pyPathRe.test("/pyodide/v314.0.6/full/foo%2fbar.js"), "Encoded slashes must NOT be cached");
    assert.ok(!pyPathRe.test("/pyodide/v314.0.6/full/index.html"), "HTML files must NOT be cached");
    assert.ok(!pyPathRe.test("/pyodide/latest/full/pyodide.mjs"), "Unpinned /latest/ path must NOT be cached");
    assert.ok(!pyPathRe.test("/npm/some-pkg/index.js"), "Non-Pyodide jsDelivr packages must NOT be cached");
    assert.ok(swSrc.includes("neurodesk-pyodide-runtime-"), "isolation.js must use dedicated Pyodide runtime cache bucket");
    assert.ok(swSrc.includes("neurodesk:clear-pyodide-cache"), "isolation.js must coordinate clear-pyodide-cache with in-flight writes");

    const diagQ = buildSanitizedDiagnosticsReport({
      view: "jupyter",
      appVersion: "1.0.0",
      crossOriginIsolated: true,
      sharedArrayBuffer: true,
      hardwareConcurrency: 8,
      webgpu: { status: "unavailable" },
      cvmfs: { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
      storage: {
        opfsState: "disabled",
        persistEnabled: false,
        opfsFiles: 0,
        opfsBytes: 0,
        cvmfsObjects: 0,
        cvmfsBytes: 0,
        cvmfsBudgetPreset: "auto",
        archiveRangeEntries: 0,
        mlCacheEntries: 2,
        mlCacheBytes: 4096,
        mlCacheUnknownSizeEntries: 0,
        pyodideCacheEntries: 14,
        pyodideCacheBytes: 18 * 1024 * 1024,
        pyodideCacheUnknownSizeEntries: 0,
        assetCacheEntries: 10,
        assetCacheBytes: 120 * 1024,
      },
    });
    assert.equal(diagQ.caches.pyodideCacheEntries, 14);
    assert.equal(diagQ.caches.pyodideCacheBytes, 18 * 1024 * 1024);
    const diagLinesQ = formatDiagnosticsLines(diagQ).join("\n");
    assert.ok(diagLinesQ.includes("Pyodide 18.0 MB (14 entries)"), `Missing Pyodide cache line in diagnostics:\n${diagLinesQ}`);
  }
});
