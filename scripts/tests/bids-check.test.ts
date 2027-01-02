import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { inspectLocalBids } from "../../src/jupyter/bids-check.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";

const enc = (s: string) => new TextEncoder().encode(s);

async function seedFiles(ws: Workspace, entries: Record<string, string | Uint8Array>): Promise<void> {
  for (const [rel, val] of Object.entries(entries)) {
    const parts = rel.split("/").slice(0, -1);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!(await ws.exists(cur))) await ws.mkdir(cur);
    }
    await ws.write(rel, typeof val === "string" ? enc(val) : val);
  }
}

describe("src/jupyter/bids-check — inspectLocalBids", () => {
  it("applies BIDS sidecar inheritance (most-specific wins), skips derivatives/, and flags partial downloads without false errors", async () => {
    const ws = new Workspace(new LocalMemoryFs());
    await seedFiles(ws, {
      "ds/dataset_description.json": JSON.stringify({ Name: "Inheritance Demo", BIDSVersion: "1.9.0" }),
      "ds/participants.tsv": "participant_id\tage\nsub-01\t25\nsub-02\t30\n",
      // Root-level inherited sidecar provides TaskName and RepetitionTime
      "ds/task-rest_bold.json": JSON.stringify({ TaskName: "rest", RepetitionTime: 2.0 }),
      // Subject-level sidecar overrides RepetitionTime while inheriting TaskName
      "ds/sub-01/func/sub-01_task-rest_bold.json": JSON.stringify({ RepetitionTime: 1.5 }),
      "ds/sub-01/func/sub-01_task-rest_bold.nii.gz": new Uint8Array([1, 2, 3]),
      // derivatives/ must be ignored by top-level BIDS walk
      "ds/derivatives/fmriprep/sub-99/func/bad.json": "{not valid json",
    });

    const report = await inspectLocalBids(ws, "ds");
    assert.equal(report.datasetName, "Inheritance Demo");
    assert.equal(report.bidsVersion, "1.9.0");
    assert.deepEqual(report.subjects, ["sub-01"]);
    assert.deepEqual(report.modalities, ["func"]);
    // sub-02 is listed in participants.tsv but absent locally -> partialWorkspace=true, not an error
    assert.equal(report.partialWorkspace, true);

    const codes = report.findings.map((f) => f.code);
    assert.ok(codes.includes("INHERITED_SIDECAR"), `Expected INHERITED_SIDECAR in ${codes.join(", ")}`);
    assert.ok(!codes.includes("MISSING_REPETITION_TIME"), "Inherited/overridden TR should satisfy func check");
    assert.ok(!codes.includes("MISSING_TASK_NAME"), "Inherited TaskName should satisfy func check");
    assert.ok(!codes.includes("INVALID_JSON"), "Malformed JSON inside derivatives/ must be skipped");
    assert.equal(report.findings.filter((f) => f.severity === "error").length, 0);
  });

  it("reports AMBIGUOUS_SIDECAR, MISSING_REPETITION_TIME, SUBJECT_PREFIX_MISMATCH, and SUBJECT_NOT_IN_PARTICIPANTS", async () => {
    const ws = new Workspace(new LocalMemoryFs());
    await seedFiles(ws, {
      "ds/dataset_description.json": JSON.stringify({ Name: "Error Demo", BIDSVersion: "1.9.0" }),
      "ds/participants.tsv": "participant_id\nsub-01\n",
      // Two applicable root sidecars at the same directory level for sub-01 rest -> AMBIGUOUS_SIDECAR
      "ds/sub-01_bold.json": JSON.stringify({ TaskName: "rest", RepetitionTime: 2.0 }),
      "ds/task-rest_bold.json": JSON.stringify({ TaskName: "rest", RepetitionTime: 2.0 }),
      "ds/sub-01/func/sub-01_task-rest_bold.nii.gz": new Uint8Array([1]),
      // sub-02 is missing from participants.tsv, has wrong filename prefix, and has invalid TR=0
      "ds/sub-02/func/wrongprefix_task-motor_bold.nii.gz": new Uint8Array([1]),
      "ds/sub-02/func/wrongprefix_task-motor_bold.json": JSON.stringify({ RepetitionTime: 0 }),
    });

    const report = await inspectLocalBids(ws, "ds");
    const codes = new Set(report.findings.map((f) => f.code));
    assert.ok(codes.has("AMBIGUOUS_SIDECAR"), "Two matching sidecars at same level must emit AMBIGUOUS_SIDECAR");
    assert.ok(codes.has("SUBJECT_NOT_IN_PARTICIPANTS"), "Unlisted local subject must warn");
    assert.ok(codes.has("SUBJECT_PREFIX_MISMATCH"), "File not starting with sub-02_ must warn");
    assert.ok(codes.has("MISSING_REPETITION_TIME"), "Non-positive TR=0 must warn");
    assert.ok(codes.has("MISSING_TASK_NAME"), "Missing TaskName on bold must warn");
  });

  it("rejects non-directory targets and reports malformed JSON / missing participant_id column", async () => {
    const ws = new Workspace(new LocalMemoryFs());
    await seedFiles(ws, {
      "single.nii.gz": new Uint8Array([1, 2]),
      "bad/dataset_description.json": "[1, 2, 3]",
      "bad/participants.tsv": "id\tage\nsub-01\t20\n",
    });

    await assert.rejects(() => inspectLocalBids(ws, "single.nii.gz"), /not a directory/);

    const report = await inspectLocalBids(ws, "bad");
    const codes = new Set(report.findings.map((f) => f.code));
    assert.ok(codes.has("INVALID_JSON_OBJECT"), "Top-level JSON array must emit INVALID_JSON_OBJECT");
    assert.ok(codes.has("MISSING_PARTICIPANT_ID_COL"), "participants.tsv without participant_id must error");
  });
});
