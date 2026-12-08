import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { voltageScaleToUv } from "../../jupyter/src/eeg-dsp.ts";
import { BUNDLED_WEBAPPS } from "../../jupyter/src/webapps-data.ts";
import { localPairingsForWebapp, WEBAPP_LOCAL_PAIRINGS } from "../../jupyter/src/webapps-local.ts";
import { buildBidsProvenanceBundle, provenanceMatchesContext } from "../../jupyter/src/provenance.ts";
import { buildEegAnalysisNotebook } from "../../jupyter/src/eeg-notebook.ts";
import {
  buildQcReportHtmlFromTsv,
  escapeSpreadsheetTsvField,
  escapeTsvField,
  unescapeSpreadsheetTsvField,
} from "../../jupyter/src/qc-report.ts";
import { formatPatch, MAX_RAW_DIFF_BYTES, runGit } from "../../src/git/cli.ts";
import { hashGitBlobBytes, hashGitBlobStream, StreamingSha1 } from "../../src/git/sha1.ts";
import { diffNotebookBlobs, MAX_NOTEBOOK_DIFF_BYTES, MAX_RENDERED_CELLS } from "../../src/git/notebook-diff.ts";
import { buildSanitizedDiagnosticsReport, sanitizeMirrorOrigin } from "../../src/diagnostics.ts";
import { downloadBidsSubset, planBidsSubset } from "../../src/jupyter/bids-subset.ts";
import { convertDicomInWorkspace, MAX_DICOM_INPUT_BYTES } from "../../src/jupyter/dicom.ts";
import {
  commitDicomBidsImport,
  mergeParticipantsTsv,
  planDicomBidsImport,
  prepareDatasetDescription,
  scanDicomBidsSource,
} from "../../src/jupyter/dicom-bids.ts";
import { rasVoxelToNativeIjk } from "../../src/niivue/analysis.ts";
import { findToolDescriptor, TOOL_DESCRIPTORS } from "../../src/tools/registry.ts";
import { Workspace } from "../../src/app/files.ts";
import { buildArgv, resolveOutputs } from "../../src/container/descriptor.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";

test("Wave I: NiiVue IJK mapping, Webapp pairings, 3 new arm64 descriptors, BIDS provenance, and notebook cell diff", async () => {
  // ---------------------------------------------------------------------------
  // 11. Wave I: Two-way NiiVue IJK mapping, Webapp local pairings, new descriptors,
  //     BIDS Derivatives Provenance, and Notebook cell-by-cell Git diff
  // ---------------------------------------------------------------------------
  {
    // 11a. rasVoxelToNativeIjk handles flipped-X orientation matching NiiVue's img2RASstart/step
    const flippedVol = {
      id: "v1",
      hdr: { dims: [3, 10, 12, 8] },
      dimsRAS: [3, 10, 12, 8],
      // X axis reversed: native i = 9 - rx; Y normal: j = ry; Z normal: k = rz
      img2RASstart: [9, 0, 0],
      img2RASstep: [-1, 10, 120],
    };
    assert.deepEqual(rasVoxelToNativeIjk(flippedVol, [2, 5, 3]), [7, 5, 3]);
    assert.deepEqual(rasVoxelToNativeIjk(flippedVol, [0, 0, 0]), [9, 0, 0]);
    assert.deepEqual(rasVoxelToNativeIjk(flippedVol, [9, 11, 7]), [0, 11, 7]);
    assert.equal(rasVoxelToNativeIjk({ id: "bad", hdr: { dims: [3, 0, 4, 4] } }, [0, 0, 0]), undefined);

    // 11b. Every WEBAPP_LOCAL_PAIRINGS entry resolves to a real webapp ID & real Boutiques descriptor
    const webappIds = new Set(BUNDLED_WEBAPPS.map((w) => w.id));
    const descriptorIds = new Set(TOOL_DESCRIPTORS.map((d) => d.id));
    assert.ok(TOOL_DESCRIPTORS.length >= 12, `Expected >= 12 descriptors, got ${TOOL_DESCRIPTORS.length}`);
    const pairingEntries = Object.entries(WEBAPP_LOCAL_PAIRINGS);
    assert.ok(pairingEntries.length >= 6, `Expected >= 6 webapp local pairings, got ${pairingEntries.length}`);
    for (const [webappId, pairings] of pairingEntries) {
      assert.ok(webappIds.has(webappId), `Pairing references unknown webappId: ${webappId}`);
      assert.ok(pairings.length >= 1);
      assert.deepEqual(localPairingsForWebapp(webappId), pairings);
      for (const p of pairings) {
        assert.ok(descriptorIds.has(p.descriptorId), `Pairing references unknown descriptorId: ${p.descriptorId}`);
      }
    }
    assert.deepEqual(localPairingsForWebapp("constructor"), [], "Inherited Object.prototype properties must not leak");
    assert.deepEqual(localPairingsForWebapp("toString"), [], "Inherited Object.prototype properties must not leak");

    // 11c. New Wave I3 arm64 Boutiques descriptors (fsl-fslmaths, ants-apply-transforms, pydeface)
    const fslmaths = findToolDescriptor("fsl-fslmaths");
    const antsApply = findToolDescriptor("ants-apply-transforms");
    const pydeface = findToolDescriptor("pydeface");
    assert.ok(fslmaths && antsApply && pydeface, "Wave I3 descriptors must be registered");

    assert.deepEqual(
      buildArgv(fslmaths, { input: "t1.nii.gz", threshold: 0.5, binarize: true, output: "out.nii.gz" }),
      ["fslmaths", "t1.nii.gz", "-thr", "0.5", "-bin", "out.nii.gz"],
    );
    assert.throws(
      () => buildArgv(fslmaths, { input: "../etc/passwd", threshold: 0.5, output: "out.nii.gz" }),
      /escapes|invalid|path|relative/i,
    );
    assert.deepEqual(
      resolveOutputs(fslmaths, { input: "t1.nii.gz", threshold: 0.5, binarize: true, output: "out.nii.gz" }).map((o) => o.path),
      ["out.nii.gz"],
    );

    assert.deepEqual(
      buildArgv(antsApply, {
        dim: 3,
        input: "mov.nii.gz",
        reference: "ref.nii.gz",
        transform1: "reg0GenericAffine.mat",
        interpolation: "Linear",
        output: "warped.nii.gz",
      }),
      [
        "antsApplyTransforms", "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz",
        "-o", "warped.nii.gz", "-t", "reg0GenericAffine.mat", "-n", "Linear",
      ],
    );
    assert.throws(
      () => buildArgv(antsApply, {
        dim: 3, input: "mov.nii.gz", reference: "ref.nii.gz", transform1: "x.mat",
        interpolation: "BogusInterp", output: "warped.nii.gz",
      }),
      /must be one of/i,
    );

    assert.deepEqual(
      buildArgv(pydeface, { input: "t1.nii.gz", output: "t1_defaced.nii.gz", force: true }),
      ["pydeface", "t1.nii.gz", "--outfile", "t1_defaced.nii.gz", "--force"],
    );
    assert.deepEqual(
      resolveOutputs(pydeface, { input: "t1.nii.gz", output: "t1_defaced.nii.gz", force: true }).map((o) => o.path),
      ["t1_defaced.nii.gz"],
    );

    // 11d. BIDS Derivatives Provenance bundle builder (pinned + unpinned draft + optional QC files)
    const draft = {
      schemaVersion: 1 as const,
      name: "Smooth & Stats",
      steps: [
        { stepId: "step-1", descriptorId: "niimath", values: { input: "t1.nii.gz", operations: "-s 2", output: "s.nii.gz" }, bindings: {} },
      ],
    };
    const pinnedBundle = buildBidsProvenanceBundle(
      {
        runId: "run-abc",
        name: "Smooth & Stats",
        startedAt: "2026-12-06T00:00:00.000Z",
        finishedAt: "2026-12-06T00:00:05.000Z",
        appVersion: "1.0.0",
        cvmfs: {
          initialized: true,
          mode: "online",
          repository: "neurodesk.ardc.edu.au",
          revision: 1234,
          rootCatalog: "abcdef123456",
          mirror: "https://cvmfs-brisbane.neurodesk.org",
          laggingMirrors: [],
        },
        pipelineDraft: draft,
        steps: [
          {
            stepId: "step-1",
            descriptorId: "fsl-fslstats",
            toolName: "fsl fslstats",
            image: "fsl",
            argv: ["fslstats", "s.nii.gz", "-M"],
            build: "fsl_6.0.7.24_20260101",
            source: "cvmfs",
            viaWasm: false,
            exitCode: 0,
            outputs: [],
            startedAt: "2026-12-06T00:00:01.000Z",
            finishedAt: "2026-12-06T00:00:04.000Z",
          },
        ],
      },
      { ratingsTsv: "path\trating\ns.nii.gz\tpass\n", reportHtml: "<html><body>QC</body></html>" },
    );
    assert.equal(pinnedBundle.pinned, true);
    assert.equal(pinnedBundle.folderSlug, "neurodesk-smooth-stats");
    const descJson = JSON.parse(pinnedBundle.files["dataset_description.json"]) as {
      BIDSVersion: string;
      DatasetType: string;
      GeneratedBy: { Name: string; Container?: { Type: string; Tag: string } }[];
    };
    assert.equal(descJson.BIDSVersion, "1.10.0");
    assert.equal(descJson.DatasetType, "derivative");
    assert.ok(descJson.GeneratedBy.some((g) => g.Container?.Tag === "fsl_6.0.7.24_20260101"));
    assert.ok(pinnedBundle.files[".neurodesk-pipeline.json"]);
    assert.ok(pinnedBundle.files["neurodesk_run_manifest.json"]);
    assert.ok(pinnedBundle.files[".bidsignore"].includes("neurodesk_run_manifest.json"));
    assert.ok(pinnedBundle.files["qc_ratings.tsv"]?.includes("pass"));
    assert.ok(pinnedBundle.files["qc_report.html"]?.includes("QC"));

    const unpinnedBundle = buildBidsProvenanceBundle({
      runId: "draft-1",
      name: "Unrun Draft",
      startedAt: "2026-12-06T00:00:00.000Z",
      finishedAt: "2026-12-06T00:00:00.000Z",
      appVersion: "1.0.0",
      cvmfs: { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
      pipelineDraft: draft,
      steps: [],
    });
    assert.equal(unpinnedBundle.pinned, false);

    // 11e. Notebook cell-by-cell Git diff (added, removed, modified, outputs-only, invalid JSON, >5MB cap)
    const enc = new TextEncoder();
    const nbOld = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        { id: "c1", cell_type: "markdown", metadata: {}, source: ["# Title\n"] },
        { id: "c2", cell_type: "code", metadata: {}, execution_count: 1, source: ["x = 1\n", "print(x)\n"], outputs: [{ output_type: "stream", text: ["1\n"] }] },
        { id: "c3", cell_type: "code", metadata: {}, execution_count: 2, source: ["old_cell()\n"], outputs: [] },
        { id: "c4", cell_type: "code", metadata: {}, execution_count: 3, source: ["same_code()\n"], outputs: [{ output_type: "stream", text: ["old\n"] }] },
      ],
    });
    const nbNew = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        { id: "c1", cell_type: "markdown", metadata: {}, source: ["# Title\n"] },
        { id: "c2", cell_type: "code", metadata: {}, execution_count: 1, source: ["x = 42\n", "print(x)\n"], outputs: [{ output_type: "stream", text: ["42\n"] }] },
        { id: "c4", cell_type: "code", metadata: {}, execution_count: 4, source: ["same_code()\n"], outputs: [{ output_type: "stream", text: ["new\n"] }] },
        { id: "c5", cell_type: "code", metadata: {}, execution_count: null, source: ["brand_new()\n"], outputs: [] },
      ],
    });
    const diffRes = diffNotebookBlobs(enc.encode(nbOld), enc.encode(nbNew));
    assert.equal(diffRes.ok, true);
    if (diffRes.ok) {
      assert.equal(diffRes.summary.added, 1);
      assert.equal(diffRes.summary.removed, 1);
      assert.equal(diffRes.summary.modified, 1);
      assert.equal(diffRes.summary.outputsOnly, 1);
      assert.equal(diffRes.summary.unchanged, 1);
      const c2Diff = diffRes.cells.find((c) => c.cellId === "c2");
      assert.equal(c2Diff?.status, "modified");
      assert.equal(c2Diff?.outputsChanged, true);
      assert.ok(c2Diff?.lines.some((l) => l === "-x = 1"));
      assert.ok(c2Diff?.lines.some((l) => l === "+x = 42"));
      const c4Diff = diffRes.cells.find((c) => c.cellId === "c4");
      assert.equal(c4Diff?.status, "modified");
      assert.equal(c4Diff?.lines.length, 0);
      assert.equal(c4Diff?.outputsChanged, true);
    }

    // Invalid JSON falls back cleanly with ok: false
    const badJson = diffNotebookBlobs(enc.encode("{not-json"), enc.encode(nbNew));
    assert.equal(badJson.ok, false);
    if (!badJson.ok) {
      assert.match(badJson.reason, /json|notebook|parse/i);
    }

    // Oversized notebook (> 5 MB) falls back cleanly without parsing
    const huge = new Uint8Array(MAX_NOTEBOOK_DIFF_BYTES + 16);
    const hugeDiff = diffNotebookBlobs(huge, enc.encode(nbNew));
    assert.equal(hugeDiff.ok, false);
    if (!hugeDiff.ok) {
      assert.match(hugeDiff.reason, /limit|exceed|MB/i);
    }

    // Many small changed cells (> MAX_RENDERED_CELLS) cap rendered cards while preserving summary
    const manyCells = Array.from({ length: MAX_RENDERED_CELLS + 25 }, (_, i) => ({
      id: `m-${i}`,
      cell_type: "code",
      metadata: {},
      execution_count: null,
      source: [`val = ${i}\n`],
      outputs: [],
    }));
    const manyDiff = diffNotebookBlobs(
      undefined,
      enc.encode(JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: manyCells })),
    );
    assert.equal(manyDiff.ok, true);
    if (manyDiff.ok) {
      assert.equal(manyDiff.summary.added, MAX_RENDERED_CELLS + 25);
      assert.equal(manyDiff.cells.length, MAX_RENDERED_CELLS);
      assert.equal(manyDiff.truncated, true);
    }

    // Huge single cell (> 64 KiB) short-circuits diffLines and reports truncation
    const bigCellNb = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ id: "big", cell_type: "code", metadata: {}, execution_count: null, source: ["x = 1\n".repeat(15000)], outputs: [] }],
    });
    const bigDiff = diffNotebookBlobs(undefined, enc.encode(bigCellNb));
    assert.equal(bigDiff.ok, true);
    if (bigDiff.ok) {
      assert.equal(bigDiff.truncated, true);
      assert.equal(bigDiff.cells[0]?.truncated, true);
    }

    // 11f. Atomic collision-free memory bundle export & memory-only sidecar isolation
    const wsAtom = new Workspace(new LocalMemoryFs());
    const b1 = wsAtom.commitUniqueMemoryBundleDir("derivatives", "neurodesk-demo", new Map([["a.json", enc.encode("1")]]));
    const b2 = wsAtom.commitUniqueMemoryBundleDir("derivatives", "neurodesk-demo", new Map([["a.json", enc.encode("2")]]));
    assert.notEqual(b1.dirPath, b2.dirPath, "Back-to-back bundle exports must allocate distinct directories");
    assert.equal(new TextDecoder().decode(await wsAtom.read(`${b1.dirPath}/a.json`)), "1");
    assert.equal(new TextDecoder().decode(await wsAtom.read(`${b2.dirPath}/a.json`)), "2");
    wsAtom.folders.set("derivatives", {} as never);
    assert.throws(
      () => wsAtom.commitUniqueMemoryBundleDir("derivatives", "neurodesk-demo", new Map([["a.json", enc.encode("3")]])),
      /mounted host folder/i,
    );
    wsAtom.folders.set(".neurodesk-niivue", {} as never);
    assert.throws(
      () => wsAtom.writeMemoryOnlyFile(".neurodesk-niivue/test.json", enc.encode("{}")),
      /mounted host folder/i,
    );
    assert.throws(
      () => wsAtom.removeMemoryOnlyFile(".neurodesk-niivue/test.json"),
      /mounted host folder/i,
    );

    // 11g. Batch provenance context matching (dataset switch, glob/deriv/skipExisting/mode change)
    const batchSnap = {
      runId: "batch-a",
      name: "Smooth & Stats",
      startedAt: "2026-12-06T00:00:00.000Z",
      finishedAt: "2026-12-06T00:00:05.000Z",
      appVersion: "1.0.0",
      cvmfs: { initialized: false, mode: "not-initialized" as const, repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
      pipelineDraft: draft,
      runMode: "batch" as const,
      batchConfig: { root: "dsA", glob: "sub-*/anat/*_T1w.nii.gz", derivativesRoot: "derivatives/smooth", skipExisting: true },
      steps: [],
      batchOutcomes: [{ itemId: "sub-01", inputPath: "dsA/sub-01/anat/sub-01_T1w.nii.gz", status: "done" as const, outputs: [] }],
    };
    assert.equal(
      provenanceMatchesContext(batchSnap, {
        draft,
        runMode: "batch",
        batchConfig: { root: "dsA", glob: "sub-*/anat/*_T1w.nii.gz", derivativesRoot: "derivatives/smooth", skipExisting: true },
      }),
      true,
      "Identical draft + batch config must match",
    );
    assert.equal(
      provenanceMatchesContext(batchSnap, {
        draft,
        runMode: "batch",
        batchConfig: { root: "dsB", glob: "sub-*/anat/*_T1w.nii.gz", derivativesRoot: "derivatives/smooth", skipExisting: true },
      }),
      false,
      "Switching batch dataset from dsA to dsB MUST invalidate previous batch provenance",
    );
    assert.equal(
      provenanceMatchesContext(batchSnap, { draft, runMode: "single" }),
      false,
      "Switching from batch mode to single mode MUST invalidate batch provenance",
    );
    assert.equal(
      provenanceMatchesContext(batchSnap, {
        draft,
        runMode: "batch",
        batchConfig: { root: "dsA", glob: "sub-*/anat/*_T2w.nii.gz", derivativesRoot: "derivatives/smooth", skipExisting: true },
      }),
      false,
      "Changing batch glob MUST invalidate previous batch provenance",
    );

    // 11h. Bounded raw git diff: >512 KiB working-tree read & <512 KiB 50k-line full rewrite stay sub-second
    const bigRawA = new Uint8Array(MAX_RAW_DIFF_BYTES + 128).fill(65);
    const bigRawB = new Uint8Array(MAX_RAW_DIFF_BYTES + 128).fill(66);
    const bigRawPatch = formatPatch("huge.ipynb", bigRawA, bigRawB);
    assert.match(bigRawPatch, /raw diff skipped/i);
    assert.match(bigRawPatch, /512 KiB/);

    // 50,000-line full rewrite under 512 KiB must hit edit-distance/timeout budget quickly (< 1s)
    const lines50kA = enc.encode("a\n".repeat(50_000));
    const lines50kB = enc.encode("b\n".repeat(50_000));
    assert.ok(lines50kA.byteLength < MAX_RAW_DIFF_BYTES && lines50kB.byteLength < MAX_RAW_DIFF_BYTES);
    const t0 = performance.now();
    const rewritePatch = formatPatch("rewrite.csv", lines50kA, lines50kB);
    const elapsedMs = performance.now() - t0;
    assert.match(rewritePatch, /edit-distance budget/i);
    assert.ok(elapsedMs < 1000, `50k-line raw diff took too long: ${elapsedMs.toFixed(1)} ms`);

    // Real working-tree `git diff` (both single-file AND general plain `git diff`) uses bounded
    // stat/readRange (never full read()) on >512 KiB files AND reports empty diff for clean >512 KiB files.
    const wsGit = new Workspace(new LocalMemoryFs());
    let fullReadCalledOnBig = false;
    const origRead = wsGit.read.bind(wsGit);
    wsGit.read = async (p: string) => {
      if (p === "huge.ipynb" || p === "clean_big.ipynb") fullReadCalledOnBig = true;
      return origRead(p);
    };
    let gitDiffOut = "";
    const gitOpts = { workspace: wsGit, cwd: "/data", stdout: (t: string) => { gitDiffOut += t; }, stderr: () => {} };
    assert.equal(await runGit(["init"], gitOpts), 0);
    await wsGit.write("huge.ipynb", enc.encode('{"cells":[]}\n'));
    const cleanBigBytes = new Uint8Array(MAX_RAW_DIFF_BYTES + 4096).fill(121);
    await wsGit.write("clean_big.ipynb", cleanBigBytes);
    assert.equal(await runGit(["add", "huge.ipynb", "clean_big.ipynb"], gitOpts), 0);
    assert.equal(await runGit(["commit", "-m", "init"], gitOpts), 0);

    // Clean committed >512 KiB file must emit empty diff on working, single-file, and cached diff!
    fullReadCalledOnBig = false;
    gitDiffOut = "";
    assert.equal(await runGit(["diff", "--", "clean_big.ipynb"], gitOpts), 0);
    assert.equal(gitDiffOut, "", "Clean >512 KiB file must not emit a working diff header");
    assert.equal(fullReadCalledOnBig, false, "Clean >512 KiB working diff must not call full read()");
    gitDiffOut = "";
    assert.equal(await runGit(["diff", "--cached", "--", "clean_big.ipynb"], gitOpts), 0);
    assert.equal(gitDiffOut, "", "Clean >512 KiB file must not emit a cached diff header");

    // Modified >512 KiB file: BOTH single-file AND plain `git diff` skip without full read()!
    await wsGit.write("huge.ipynb", new Uint8Array(MAX_RAW_DIFF_BYTES + 4096).fill(120));
    gitDiffOut = "";
    fullReadCalledOnBig = false;
    assert.equal(await runGit(["diff", "--", "huge.ipynb"], gitOpts), 0);
    assert.equal(fullReadCalledOnBig, false, "Single-file working-tree git diff must use bounded readRange, not full read()");
    assert.match(gitDiffOut, /raw diff skipped/i);
    assert.match(gitDiffOut, /512 KiB/);

    gitDiffOut = "";
    fullReadCalledOnBig = false;
    assert.equal(await runGit(["diff"], gitOpts), 0);
    assert.equal(fullReadCalledOnBig, false, "Plain working-tree git diff must NOT call full read() on >512 KiB files");
    assert.match(gitDiffOut, /huge\.ipynb/);
    assert.match(gitDiffOut, /raw diff skipped/i);
    assert.ok(!gitDiffOut.includes("clean_big.ipynb"), "Clean >512 KiB file must not appear in plain git diff");

    // File replaced by directory must report deletion in both working and cached diff
    await wsGit.write("report.ipynb", enc.encode('{"cells":[]}\n'));
    assert.equal(await runGit(["add", "report.ipynb"], gitOpts), 0);
    assert.equal(await runGit(["commit", "-m", "add report"], gitOpts), 0);
    await wsGit.remove("report.ipynb");
    await wsGit.mkdir("report.ipynb");
    await wsGit.write("report.ipynb/notes.txt", enc.encode("nested\n"));
    gitDiffOut = "";
    assert.equal(await runGit(["diff", "--", "report.ipynb"], gitOpts), 0);
    assert.match(gitDiffOut, /diff --git a\/report\.ipynb b\/report\.ipynb/, "File replaced by dir must report deletion in working diff");
    assert.match(gitDiffOut, /\+\+\+ \/dev\/null/);
    assert.equal(await runGit(["rm", "--cached", "report.ipynb"], gitOpts), 0);
    assert.equal(await runGit(["add", "report.ipynb/notes.txt"], gitOpts), 0);
    gitDiffOut = "";
    assert.equal(await runGit(["diff", "--cached"], gitOpts), 0);
    assert.match(gitDiffOut, /diff --git a\/report\.ipynb b\/report\.ipynb/, "Staged file-to-dir replacement must report deletion of parent blob");
    assert.match(gitDiffOut, /diff --git a\/report\.ipynb\/notes\.txt b\/report\.ipynb\/notes\.txt/);

    // 11i. Whole-notebook time budget: 60 adversarial 3,200-line rewritten cells finish in < 1.5s
    const advOldCells = Array.from({ length: 60 }, (_, i) => ({
      id: `adv-${i}`,
      cell_type: "code",
      metadata: {},
      execution_count: null,
      source: [`a${i}\n`.repeat(3200)],
      outputs: [],
    }));
    const advNewCells = Array.from({ length: 60 }, (_, i) => ({
      id: `adv-${i}`,
      cell_type: "code",
      metadata: {},
      execution_count: null,
      source: [`b${i}\n`.repeat(3200)],
      outputs: [],
    }));
    const nbAdvOld = enc.encode(JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: advOldCells }));
    const nbAdvNew = enc.encode(JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: advNewCells }));
    const tNb0 = performance.now();
    const advRes = diffNotebookBlobs(nbAdvOld, nbAdvNew);
    const nbElapsedMs = performance.now() - tNb0;
    assert.equal(advRes.ok, true);
    if (advRes.ok) {
      assert.equal(advRes.summary.modified, 60);
      assert.equal(advRes.truncated, true);
    }
    assert.ok(nbElapsedMs < 1500, `60-cell adversarial notebook diff took too long: ${nbElapsedMs.toFixed(1)} ms`);
  }
});

test("Wave J: Streaming SHA-1 Git diff, shared diagnostics parity, BIDS-subset downloader, guided DICOM->BIDS importer, and QC/EEG/ROI loops", async () => {
  // --- 12. Wave J unit tests (Streaming SHA-1 Git diff, Shared Diagnostics, BIDS-Subset, DICOM->BIDS, QC/EEG/ROI loops) ---
  {
    const enc = new TextEncoder();

    // 12a. FIPS-180-4 StreamingSha1 vectors + Git blob streaming hash + zero-readBlob working-tree diff
    const hEmpty = new StreamingSha1().digestHex();
    assert.equal(hEmpty, "da39a3ee5e6b4b0d3255bfef95601890afd80709");

    const hAbc = new StreamingSha1();
    hAbc.update(enc.encode("abc"));
    assert.equal(hAbc.digestHex(), "a9993e364706816aba3e25717850c26c9cd0d89d");

    const hMillion = new StreamingSha1();
    const blockA = new Uint8Array(100_000).fill(97); // 'a'
    for (let i = 0; i < 10; i++) hMillion.update(blockA);
    assert.equal(hMillion.digestHex(), "34aa973cd4c4daa4f61eeb2bdbad27316534016f");

    const sampleBlob = new Uint8Array(700_000);
    for (let i = 0; i < sampleBlob.length; i++) sampleBlob[i] = (i * 31) & 0xff;
    const directOid = hashGitBlobBytes(sampleBlob);
    const streamedOid = await hashGitBlobStream(
      sampleBlob.byteLength,
      async (offset, length) => sampleBlob.subarray(offset, offset + length),
      { chunkBytes: 131_072 },
    );
    assert.equal(streamedOid, directOid, "Streamed Git blob SHA-1 must exactly match one-shot Git blob SHA-1");

    // Same-size modified oversized file must be detected by streaming SHA-1 without full read()!
    const wsJ4 = new Workspace(new LocalMemoryFs());
    let fullReadHit = false;
    const origJ4Read = wsJ4.read.bind(wsJ4);
    wsJ4.read = async (p: string) => {
      if (p === "same_size_big.bin") fullReadHit = true;
      return origJ4Read(p);
    };
    let j4Out = "";
    const j4Opts = { workspace: wsJ4, cwd: "/data", stdout: (t: string) => { j4Out += t; }, stderr: () => {} };
    assert.equal(await runGit(["init"], j4Opts), 0);
    const bigA = new Uint8Array(MAX_RAW_DIFF_BYTES + 8192).fill(65);
    await wsJ4.write("same_size_big.bin", bigA);
    assert.equal(await runGit(["add", "same_size_big.bin"], j4Opts), 0);
    assert.equal(await runGit(["commit", "-m", "bigA"], j4Opts), 0);
    // Flip one byte at the very end while keeping exact byte length identical
    const bigB = new Uint8Array(bigA);
    bigB[bigB.length - 1] = 66;
    await wsJ4.write("same_size_big.bin", bigB);
    fullReadHit = false;
    j4Out = "";
    assert.equal(await runGit(["diff"], j4Opts), 0);
    assert.equal(fullReadHit, false, "Same-size >512 KiB working-tree diff must hash via readRange, not full read()");
    assert.match(j4Out, /same_size_big\.bin/);
    assert.match(j4Out, /raw diff skipped/i);

    // 12b. Shared observational System Diagnostics key parity & origin sanitization across all 3 views
    assert.equal(
      sanitizeMirrorOrigin("https://alice:s3cr3t@mirror.example.org:8443/cvmfs/neurodesk?token=abc#frag"),
      "https://mirror.example.org:8443",
    );
    assert.equal(sanitizeMirrorOrigin("file:///etc/passwd"), null);
    const diagReports = (["jupyter", "containers", "vscode"] as const).map((view) =>
      buildSanitizedDiagnosticsReport({
        view,
        appVersion: "1.0.0",
        crossOriginIsolated: true,
        sharedArrayBuffer: true,
        hardwareConcurrency: 4,
        webgpu: { status: "unavailable" },
        cvmfs: {
          initialized: true,
          mode: "online",
          repository: "neurodesk.ardc.edu.au",
          revision: 42,
          rootCatalog: "abc123",
          mirror: "https://user:pw@stratum1.example.org/cvmfs/secret?k=1",
          laggingMirrors: [{ mirror: "https://u:p@lag.example.org/x?y=2", revision: 40 }],
        },
        storage: {
          opfsState: "disabled",
          persistEnabled: false,
          opfsFiles: 0,
          opfsBytes: 0,
          cvmfsObjects: 10,
          cvmfsBytes: 4096,
          cvmfsBudgetPreset: "auto",
          archiveRangeEntries: 0,
          mlCacheEntries: 1,
          mlCacheBytes: 1024,
          mlCacheUnknownSizeEntries: 0,
          assetCacheEntries: 12,
          assetCacheBytes: 24576,
        },
      }),
    );
    const baseKeys = Object.keys(diagReports[0]).sort().join(",");
    for (const rep of diagReports) {
      assert.equal(Object.keys(rep).sort().join(","), baseKeys, "All 3 views must share identical diagnostics keys");
      assert.equal(rep.cvmfs.mirror, "https://stratum1.example.org");
      assert.equal(rep.cvmfs.laggingMirrors[0].mirror, "https://lag.example.org");
      assert.equal(rep.caches.assetCacheEntries, 12);
      assert.equal(rep.caches.assetCacheBytes, 24576);
    }

    // 12c. BIDS-Subset Planner & Host Batch Downloader
    const listingItems = [
      { relPath: "dataset_description.json", remoteKey: "dataset_description.json", size: 40 },
      { relPath: "participants.tsv", remoteKey: "participants.tsv", size: 25 },
      { relPath: "task-rest_bold.json", remoteKey: "task-rest_bold.json", size: 30 },
      { relPath: "sub-01/sub-01_scans.tsv", remoteKey: "sub-01/sub-01_scans.tsv", size: 20 },
      { relPath: "sub-01/anat/sub-01_T1w.nii.gz", remoteKey: "sub-01/anat/sub-01_T1w.nii.gz", size: 100, subject: "sub-01", modality: "anat" },
      { relPath: "sub-01/anat/sub-01_T1w.json", remoteKey: "sub-01/anat/sub-01_T1w.json", size: 35, subject: "sub-01", modality: "anat" },
      { relPath: "sub-01/func/sub-01_task-rest_bold.nii.gz", remoteKey: "sub-01/func/sub-01_task-rest_bold.nii.gz", size: 120, subject: "sub-01", modality: "func" },
      { relPath: "sub-01/func/sub-01_task-rest_events.tsv", remoteKey: "sub-01/func/sub-01_task-rest_events.tsv", size: 18, subject: "sub-01", modality: "func" },
      { relPath: "sub-02/anat/sub-02_T1w.nii.gz", remoteKey: "sub-02/anat/sub-02_T1w.nii.gz", size: 100, subject: "sub-02", modality: "anat" },
      { relPath: "derivatives/fmriprep/sub-01_desc-preproc_bold.nii.gz", remoteKey: "derivatives/fmriprep/sub-01_desc-preproc_bold.nii.gz", size: 500 },
    ];
    const truncPlan = planBidsSubset(listingItems, true, { subjects: ["sub-01"] });
    assert.equal(truncPlan.truncatedBlocked, true, "Truncated listing must block subset download");

    const funcPlan = planBidsSubset(listingItems, false, { subjects: ["sub-01"], modalities: ["func"] });
    const plannedPaths = funcPlan.items.map((i) => i.relPath);
    assert.ok(plannedPaths.includes("dataset_description.json"));
    assert.ok(plannedPaths.includes("participants.tsv"));
    assert.ok(plannedPaths.includes("task-rest_bold.json"), "Inherited root task-rest_bold.json must be included");
    assert.ok(plannedPaths.includes("sub-01/sub-01_scans.tsv"), "Subject scans.tsv must be included");
    assert.ok(plannedPaths.includes("sub-01/func/sub-01_task-rest_bold.nii.gz"));
    assert.ok(plannedPaths.includes("sub-01/func/sub-01_task-rest_events.tsv"));
    assert.ok(!plannedPaths.some((p) => p.startsWith("derivatives/")), "derivatives/ excluded by default");
    assert.ok(!plannedPaths.some((p) => p.startsWith("sub-02/")), "Unmatched sub-02 excluded");

    const wsBids = new Workspace(new LocalMemoryFs());
    await wsBids.write("ds000001/participants.tsv", new Uint8Array(25).fill(80)); // exact size -> skip!
    const mockFetcher: typeof fetch = async (input) => {
      const u = String(input);
      if (u.endsWith("sub-01_scans.tsv")) {
        return new Response("forbidden", { status: 403 });
      }
      const body = new Uint8Array(u.endsWith(".nii.gz") ? 120 : 30).fill(66);
      return new Response(body, { status: 200, headers: { "content-length": String(body.byteLength) } });
    };
    await assert.rejects(
      downloadBidsSubset(wsBids, {
        source: "openneuro",
        datasetId: "ds000001",
        destRoot: "ds000001",
        files: funcPlan.items,
        truncated: true,
      }, { fetcher: mockFetcher }),
      /truncated/i,
    );
    const dlRes = await downloadBidsSubset(wsBids, {
      source: "openneuro",
      datasetId: "ds000001",
      destRoot: "ds000001",
      files: funcPlan.items,
      truncated: false,
      budgetBytes: 1024 * 1024,
    }, { fetcher: mockFetcher });
    assert.ok(dlRes.skipped.includes("ds000001/participants.tsv"), "Exact-size existing file must be skipped");
    assert.equal(dlRes.failed.length, 1, "Single HTTP 403 must be isolated without aborting remaining files");
    assert.equal(dlRes.failed[0].relPath, "sub-01/sub-01_scans.tsv");
    assert.ok(dlRes.downloaded.includes("ds000001/sub-01/func/sub-01_task-rest_bold.nii.gz"));

    // Sol #1 regression: monotonic shared receive budget across concurrent workers & failed files + Opus #2/#3 key traversal isolation
    const wsBudget = new Workspace(new LocalMemoryFs());
    const budgetRes = await downloadBidsSubset(
      wsBudget,
      {
        source: "openneuro",
        datasetId: "ds000001",
        destRoot: "ds000001",
        truncated: false,
        budgetBytes: 1024,
        concurrency: 3,
        files: [
          { relPath: "a.bin", remoteKey: "a.bin", size: 512 },
          { relPath: "b.bin", remoteKey: "b.bin", size: 512 },
          { relPath: "c.bin", remoteKey: "c.bin", size: 512 },
          { relPath: "d.bin", remoteKey: "d.bin", size: 512 },
        ],
      },
      {
        fetcher: async () =>
          new Response(
            new ReadableStream({
              start(ctl) {
                ctl.enqueue(new Uint8Array(512).fill(7));
                ctl.close();
              },
            }),
            { status: 200 },
          ),
      },
    );
    assert.equal(budgetRes.budgetExceeded, true, "Shared 1024-byte budget must stop a 4x512 batch");
    assert.ok(budgetRes.downloaded.length <= 2, `At most 2 x 512B files fit in 1024B budget, got ${budgetRes.downloaded.length}`);

    const wsTrav = new Workspace(new LocalMemoryFs());
    const travRes = await downloadBidsSubset(
      wsTrav,
      {
        source: "openneuro",
        datasetId: "ds000001",
        destRoot: "ds000001",
        truncated: false,
        files: [
          { relPath: "evil.txt", remoteKey: "../../other-bucket/secret.txt", size: 10 },
          { relPath: "ok.txt", remoteKey: "ok.txt", size: 4 },
        ],
      },
      {
        fetcher: async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
      },
    );
    assert.equal(travRes.failed.length, 1, "Traversal remoteKey must fail inside per-file isolation");
    assert.match(travRes.failed[0].error, /Invalid S3 object key/i);
    assert.deepEqual(travRes.downloaded, ["ds000001/ok.txt"]);

    // Sol #2 regression: bounded DICOM read must reject >512 MiB BEFORE calling workspace.read()
    const wsBigDcm = new Workspace(new LocalMemoryFs());
    let dcmFullReadCalled = false;
    wsBigDcm.stat = async () => ({ type: "file", size: MAX_DICOM_INPUT_BYTES + 1024, mtimeMs: 0 });
    wsBigDcm.read = async () => {
      dcmFullReadCalled = true;
      return new Uint8Array(0);
    };
    await assert.rejects(convertDicomInWorkspace(wsBigDcm, "huge.dcm"), /exceeds maximum size/i);
    assert.equal(dcmFullReadCalled, false, "convertDicomInWorkspace must never call full workspace.read() past cap");

    // 12d. Guided DICOM -> BIDS planner, BOM+CRLF participants.tsv merge, truncation, and atomic commit
    const wsDicom = new Workspace(new LocalMemoryFs());
    await wsDicom.write("raw/001_t1.nii.gz", enc.encode("T1W-BYTES"));
    await wsDicom.write("raw/001_t1.json", enc.encode(JSON.stringify({ SeriesNumber: 1, SeriesDescription: "MPRAGE_T1w" })));
    await wsDicom.write("raw/002_bold_a.nii.gz", enc.encode("BOLD-A"));
    await wsDicom.write("raw/002_bold_a.json", enc.encode(JSON.stringify({ SeriesNumber: 2, SeriesDescription: "ep2d_bold_rest" })));
    await wsDicom.write("raw/003_bold_b.nii.gz", enc.encode("BOLD-B"));
    await wsDicom.write("raw/003_bold_b.json", enc.encode(JSON.stringify({ SeriesNumber: 3, SeriesDescription: "ep2d_bold_rest" })));
    await wsDicom.write("raw/004_scout.nii.gz", enc.encode("SCOUT"));
    await wsDicom.write("raw/004_scout.json", enc.encode(JSON.stringify({ SeriesNumber: 4, ImageType: ["DERIVED", "LOCALIZER"], SeriesDescription: "AAHead_Scout" })));

    const scanRes = await scanDicomBidsSource(wsDicom, "raw");
    assert.equal(scanRes.truncated, false);
    const scanned = scanRes.series;
    assert.equal(scanned.length, 4);
    const scoutSeries = scanned.find((s) => s.niftiPath.endsWith("004_scout.nii.gz"))!;
    assert.equal(scoutSeries.derivedOrScout, true, "DERIVED/LOCALIZER must default-exclude");

    // Truncated scan must block commit (Sol #6 / Opus #8)
    const truncScan = await scanDicomBidsSource(wsDicom, "raw", 2);
    assert.equal(truncScan.truncated, true, "Exceeding maxFiles must report truncated=true");
    await assert.rejects(
      commitDicomBidsImport(
        wsDicom,
        {
          sourceDir: "raw",
          datasetDir: "study_trunc",
          subject: "sub-01",
          series: truncScan.series.map((s) => ({
            id: s.id,
            include: true,
            datatype: s.suggestedDatatype,
            suffix: s.suggestedSuffix,
            task: "rest",
          })),
        },
        { maxScanFiles: 2 },
      ),
      /scan limit/i,
    );

    // Missing task on bold & non-integer run must fail validation
    const badBoldPlan = planDicomBidsImport(scanned, {
      sourceDir: "raw",
      datasetDir: "study1",
      subject: "sub-01",
      series: scanned.map((s) => ({
        id: s.id,
        include: !s.derivedOrScout,
        datatype: s.suggestedDatatype,
        suffix: s.suggestedSuffix,
        task: undefined,
        run: s.suggestedDatatype === "anat" ? "abc" : undefined,
      })),
    });
    assert.equal(badBoldPlan.valid, false);
    assert.ok(badBoldPlan.errors.some((e) => /requires a task/i.test(e.message)));
    assert.ok(badBoldPlan.errors.some((e) => /must be an integer/i.test(e.message)));

    // Repeated bold series without explicit run auto-assigns run-01 / run-02
    const goodConfig = {
      sourceDir: "raw",
      datasetDir: "study1",
      datasetName: "Unit Study",
      subject: "sub-01",
      session: "01",
      series: scanned.map((s) => ({
        id: s.id,
        include: !s.derivedOrScout,
        datatype: s.suggestedDatatype,
        suffix: s.suggestedSuffix,
        task: s.suggestedDatatype === "func" ? "rest" : undefined,
      })),
    };
    // Pre-seed BOM + CRLF participants.tsv to verify commitDicomBidsImport preserves BOM end-to-end (Sol #7)
    await wsDicom.write("study1/participants.tsv", enc.encode("\uFEFFparticipant_id\tage\r\nsub-00\t31\r\n"));
    const commitRes = await commitDicomBidsImport(wsDicom, goodConfig);
    assert.equal(commitRes.subjectId, "sub-01");
    assert.equal(commitRes.sessionId, "ses-01");
    assert.equal(commitRes.createdDatasetDescription, true);
    assert.ok(commitRes.writtenFiles.includes("study1/sub-01/ses-01/anat/sub-01_ses-01_T1w.nii.gz"));
    assert.ok(commitRes.writtenFiles.includes("study1/sub-01/ses-01/func/sub-01_ses-01_task-rest_run-01_bold.nii.gz"));
    assert.ok(commitRes.writtenFiles.includes("study1/sub-01/ses-01/func/sub-01_ses-01_task-rest_run-02_bold.nii.gz"));
    const committedPartBytes = wsDicom.memory.readFile("/study1/participants.tsv");
    assert.equal(committedPartBytes[0], 0xef, "Committed participants.tsv must preserve UTF-8 BOM byte 0");
    assert.equal(committedPartBytes[1], 0xbb, "Committed participants.tsv must preserve UTF-8 BOM byte 1");
    assert.equal(committedPartBytes[2], 0xbf, "Committed participants.tsv must preserve UTF-8 BOM byte 2");
    const committedPartText = new TextDecoder("utf-8", { ignoreBOM: true }).decode(committedPartBytes);
    assert.equal(committedPartText, "\uFEFFparticipant_id\tage\r\nsub-00\t31\r\nsub-01\tn/a\r\n");

    const boldJson = JSON.parse(wsDicom.memory.readText("/study1/sub-01/ses-01/func/sub-01_ses-01_task-rest_run-01_bold.json"));
    assert.equal(boldJson.TaskName, "rest", "Committed bold JSON sidecar must inject TaskName");
    const srcBoldJson = JSON.parse(wsDicom.memory.readText("/raw/002_bold_a.json"));
    assert.equal(srcBoldJson.TaskName, undefined, "Source sidecar must not be mutated");

    // BOM + CRLF + extra columns participants.tsv merge
    const bomTsv = "\uFEFFparticipant_id\tage\tsex\r\nsub-01\t29\tF\r\n";
    const merged = mergeParticipantsTsv(bomTsv, "sub-02");
    assert.equal(merged.changed, true);
    assert.equal(merged.content, "\uFEFFparticipant_id\tage\tsex\r\nsub-01\t29\tF\r\nsub-02\tn/a\tn/a\r\n");
    assert.equal(mergeParticipantsTsv(merged.content, "sub-02").changed, false);
    assert.throws(() => mergeParticipantsTsv("id\tage\n1\t20\n", "sub-01"), /participant_id/);
    assert.throws(() => prepareDatasetDescription("{bad json", "X"), /invalid JSON/i);

    // 12e. Bijective spreadsheet-safe QC TSV round-trip (Sol #4 / Opus #1), CSP-hardened QC report, provenance qcRoot, and EEG notebook (Sol #2/#3/#4/#5)
    assert.equal(escapeSpreadsheetTsvField("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
    assert.equal(escapeSpreadsheetTsvField("'=literal"), "''=literal");
    assert.equal(unescapeSpreadsheetTsvField("''=literal"), "'=literal");
    assert.equal(unescapeSpreadsheetTsvField(escapeSpreadsheetTsvField("'=literal")), "'=literal");
    assert.equal(unescapeSpreadsheetTsvField(escapeSpreadsheetTsvField("'normal")), "'normal");
    assert.equal(escapeSpreadsheetTsvField("+1+2"), "'+1+2");
    assert.equal(unescapeSpreadsheetTsvField(escapeSpreadsheetTsvField("- mild motion")), "- mild motion");
    assert.equal(unescapeSpreadsheetTsvField(escapeSpreadsheetTsvField("=SUM(A1:A2)")), "=SUM(A1:A2)");
    assert.equal(escapeTsvField("@eaDir/scan.nii.gz"), "@eaDir/scan.nii.gz", "Join-key paths must not get spreadsheet prefix");
    const safeQcHtml = buildQcReportHtmlFromTsv(
      "study1",
      `file\tsubject\trating\tnote\tdims\tvoxel_mm\ttsv_format\nstudy1/sub-01_T1w.nii.gz\tsub-01\tfail\t${escapeSpreadsheetTsvField("- mild <script>alert(1)</script>")}\t8x8x8\t2x2x2\tspreadsheet-v1\n`,
    );
    assert.match(safeQcHtml, /Content-Security-Policy/);
    assert.ok(!safeQcHtml.includes("<script>alert(1)</script>"), "HTML report must escape raw script tags");
    assert.ok(safeQcHtml.includes("- mild &lt;script&gt;alert(1)&lt;/script&gt;"), "HTML report must unescape spreadsheet quote cleanly");
    assert.ok(!safeQcHtml.includes("'- mild"), "HTML report must not show spurious leading quote");
    // Legacy TSV (no tsv_format marker) must preserve literal leading apostrophe verbatim (Sol R3 #3)
    const legacyQcHtml = buildQcReportHtmlFromTsv(
      "study1",
      "file\tsubject\trating\tnote\tdims\tvoxel_mm\nstudy1/sub-01_T1w.nii.gz\tsub-01\twarn\t'=literal\t8x8x8\t2x2x2\n",
    );
    assert.ok(legacyQcHtml.includes("&#39;=literal"), "Legacy TSV without tsv_format must not strip leading apostrophe");

    const provWithQc = buildBidsProvenanceBundle(
      {
        runId: "r-qc",
        name: "qc_pipe",
        startedAt: "2026-12-07T00:00:00Z",
        finishedAt: "2026-12-07T00:01:00Z",
        appVersion: "1.0.0",
        cvmfs: { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
        pipelineDraft: { schemaVersion: 1, name: "qc_pipe", steps: [] },
        steps: [],
      },
      { qcRoot: "study1", ratingsTsv: "file\trating\n", reportHtml: safeQcHtml },
    );
    const provManifest = JSON.parse(provWithQc.files["neurodesk_run_manifest.json"]);
    assert.equal(provManifest.qcRoot, "study1");
    assert.ok("qc_ratings.tsv" in provWithQc.files);
    assert.ok("qc_report.html" in provWithQc.files);

    const adversarialCh = '"); import os; os.system("echo pwned") #';
    const eegNb = buildEegAnalysisNotebook({
      recordingPath: 'bids/sub-01/eeg/sub-01_eeg.vhdr',
      format: "BrainVision",
      montage: "bipolar",
      startSec: 2,
      windowSec: 5,
      highPassHz: 1,
      lowPassHz: 40,
      notchHz: 50,
      demean: true,
      channels: ["Fp1-F7", adversarialCh],
      derivations: [
        { label: "Fp1-F7", kind: "bipolar", primary: "Fp1", secondary: "F7" },
        { label: adversarialCh, kind: "raw", primary: adversarialCh },
      ],
      psdChannel: "Fp1-F7",
    });
    const nbJson = JSON.stringify(eegNb);
    const cell1Src = ((eegNb.cells[1] as { source: string[] }).source).join("");
    assert.ok(cell1Src.includes("CFG = json.loads("), "EEG notebook must load config strictly via json.loads");
    assert.ok(!cell1Src.includes('import os; os.system("echo pwned")'), "Unescaped adversarial payload must never appear verbatim in Python code");
    assert.ok(!cell1Src.includes("np.fromfile("), "BrainVision reader must use bounded seek/read, never full np.fromfile()");
    assert.ok(cell1Src.includes("voltage_scale_to_uv("), "Both EDF/BDF and BrainVision readers must convert voltage units to uV");
    // Verify generated Python voltage_scale_to_uv() matches TypeScript voltageScaleToUv() across all aliases (Sol R4)
    const fnMatch = /def voltage_scale_to_uv\(unit\):[\s\S]*?\n\ndef /.exec(cell1Src);
    assert.ok(fnMatch, "Generated notebook must define voltage_scale_to_uv(unit)");
    const pyUnits = ["", "V", "volt", "volts", "mV", "millivolt", "millivolts", "uV", "µV", "μV", "microvolt", "microvolts", "nV", "nanovolt", "nanovolts", "degC"];
    const pyOut = execFileSync(
      "python3",
      [
        "-c",
        `${fnMatch[0].replace(/\n\ndef $/, "")}\nimport json, sys\nprint(json.dumps([voltage_scale_to_uv(u) for u in json.loads(sys.argv[1])]))`,
        JSON.stringify(pyUnits),
      ],
      { encoding: "utf-8" },
    );
    const pyScales = JSON.parse(pyOut) as number[];
    pyUnits.forEach((u, idx) => {
      const expected = voltageScaleToUv(u) ?? 1;
      assert.equal(pyScales[idx], expected, `voltage_scale_to_uv(${JSON.stringify(u)}) must equal ${expected}`);
    });
    assert.ok(cell1Src.includes("kind == 'bipolar'") && cell1Src.includes("x - sec_arr"), "EEG notebook must apply bipolar derivation before filtering/PSD");
    assert.ok(cell1Src.includes("len(present) < 2") && cell1Src.includes("len(aligned) >= 2"), "EEG notebook CAR must require >= 2 aligned pool channels");
    assert.ok(nbJson.includes("scipy"));

    // Sol #2 regression: off-page PSD derivation beyond the 16-channel cap MUST be preserved
    const manyDerivs = Array.from({ length: 20 }, (_, i) => ({
      label: `Ch${i + 1}`,
      kind: "raw" as const,
      primary: `Ch${i + 1}`,
    }));
    const offPageNb = buildEegAnalysisNotebook({
      recordingPath: "sub-01_eeg.edf",
      format: "EDF",
      montage: "raw",
      startSec: 0,
      windowSec: 5,
      highPassHz: 0,
      lowPassHz: 0,
      notchHz: 0,
      demean: true,
      channels: manyDerivs.map((d) => d.label),
      derivations: manyDerivs,
      psdChannel: "Ch19",
    });
    const offPageSrc = ((offPageNb.cells[1] as { source: string[] }).source).join("");
    assert.ok(offPageSrc.includes("Ch19"), "Selected off-page PSD derivation must survive the 16-channel cap");
  }
});
