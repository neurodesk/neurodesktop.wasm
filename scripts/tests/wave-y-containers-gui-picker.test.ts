import assert from "node:assert/strict";
import test from "node:test";
import { Workspace, type MountableFs } from "../../src/app/files.ts";
import { discoverGuiApps, orderGuiAppCandidates, type AppInfo } from "../../src/app/gui-apps.ts";
import { captureGuiFileBinding } from "../../src/app/gui-file-prebind.ts";
import { isValidArchiveBuildId } from "../../src/build-id.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import type { LocalMountsLike } from "../../src/storage/local-mount-types.ts";

test("src/build-id validates dated arm64 build IDs without pulling CVMFS", () => {
  assert.equal(isValidArchiveBuildId("fsl_arm64_6.0.7.24_20250101"), true);
  assert.equal(isValidArchiveBuildId("niimath_1.0.20250101_arm64_20250101"), true);
  assert.equal(isValidArchiveBuildId("../evil_arm64_1.0_20250101"), false);
  assert.equal(isValidArchiveBuildId("fsl_6.0.7.24"), false);
});

test("discoverGuiApps joins catalog builds, scopes by build/tool, and preserves duplicate labels", () => {
  const apps: Record<string, AppInfo> = {
    fsl_arm64: {
      apps: {
        "FSLeyes GUI-fsl_arm64 6.0.7.24": { exec: "fsleyes", version: "20250201" },
        "Viewer GUI-fsl_arm64 6.0.7.24": { exec: "fslview", version: "20250201" },
        "FSLeyes GUI-fsl_arm64 6.0.7.10": { exec: "fsleyes", version: "20240101" },
      },
    },
    itksnap_arm64: {
      apps: {
        "Viewer GUI-itksnap_arm64 4.2.0": { exec: "itksnap", version: "20250115" },
      },
    },
  };
  const tools = new Map([
    [
      "fsl",
      [
        { id: "fsl_arm64_6.0.7.24_20250201", tool: "fsl" },
        { id: "fsl_arm64_6.0.7.10_20240101", tool: "fsl" },
      ],
    ],
    ["itksnap", [{ id: "itksnap_arm64_4.2.0_20250115", tool: "itksnap" }]],
  ]);

  const all = discoverGuiApps(apps, tools);
  assert.deepEqual(
    all.map((c) => `${c.label}@${c.build}`),
    [
      "FSLeyes@fsl_arm64_6.0.7.24_20250201",
      "Viewer@fsl_arm64_6.0.7.24_20250201",
      "Viewer@itksnap_arm64_4.2.0_20250115",
    ],
  );

  const older = discoverGuiApps(apps, tools, "fsl_arm64_6.0.7.10_20240101");
  assert.deepEqual(
    older.map((c) => `${c.label}@${c.build}`),
    ["FSLeyes@fsl_arm64_6.0.7.10_20240101"],
  );

  const byTool = discoverGuiApps(apps, tools, "itksnap");
  assert.deepEqual(
    byTool.map((c) => `${c.label}:${c.exec}`),
    ["Viewer:itksnap"],
  );
});

test("orderGuiAppCandidates ranks preferred imaging app first, then selected build, keeping duplicate labels", () => {
  const candidates = [
    { label: "Viewer", exec: "sigviewer", tool: "sigviewer", build: "sigviewer_arm64_0.6.4_20261024" },
    { label: "Viewer", exec: "itksnap", tool: "itksnap", build: "itksnap_arm64_4.2.0_20250115" },
    { label: "Alpha", exec: "alpha", tool: "alpha", build: "alpha_arm64_1.0_20250101" },
    { label: "FSLeyes", exec: "fsleyes", tool: "fsl", build: "fsl_arm64_6.0.7.24_20250201" },
  ];

  const orderedNifti = orderGuiAppCandidates(candidates, "sub-01/T1w.nii.gz", "sigviewer_arm64_0.6.4_20261024");
  assert.equal(orderedNifti[0]!.exec, "fsleyes");
  assert.equal(orderedNifti[1]!.build, "sigviewer_arm64_0.6.4_20261024");
  assert.equal(orderedNifti.length, 4);

  const orderedText = orderGuiAppCandidates(candidates, "notes.txt", "sigviewer_arm64_0.6.4_20261024");
  assert.equal(orderedText[0]!.build, "sigviewer_arm64_0.6.4_20261024");
  assert.equal(orderedText[1]!.label, "Alpha");
});

test("captureGuiFileBinding validates memory & mounted files and rejects mount swap during stat", async () => {
  const workspace = new Workspace(new LocalMemoryFs());
  workspace.memory.writeFile("/brain.nii.gz", new Uint8Array([1, 2, 3, 4]));
  workspace.memory.mkdirp("/subdir");
  workspace.memory.symlink("/link.nii.gz", "/brain.nii.gz");

  const memBinding = await captureGuiFileBinding(workspace, "brain.nii.gz");
  assert.equal(memBinding.wsPath, "brain.nii.gz");
  assert.equal(memBinding.guestPath, "/data/brain.nii.gz");
  assert.equal(memBinding.fileSize, 4);
  assert.notEqual(memBinding.memoryIno, undefined);

  await assert.rejects(() => captureGuiFileBinding(workspace, ""), /empty/i);
  await assert.rejects(() => captureGuiFileBinding(workspace, "/brain.nii.gz"), /relative/i);
  await assert.rejects(() => captureGuiFileBinding(workspace, "../brain.nii.gz"), /Invalid workspace path/);
  await assert.rejects(() => captureGuiFileBinding(workspace, "subdir"), /Cannot open directory/);
  await assert.rejects(() => captureGuiFileBinding(workspace, "link.nii.gz"), /non-regular/);
  await assert.rejects(() => captureGuiFileBinding(workspace, "missing.nii.gz"), /was not found/);

  // Mounted file whose mountId changes while workspace.stat() awaits must be rejected.
  let currentMountId = 7;
  let releaseStat!: () => void;
  const statGate = new Promise<void>((resolve) => {
    releaseStat = resolve;
  });
  const fakeMountedFs = {
    async getattr() {
      await statGate;
      return { type: "file", size: 9, mtimeMs: 1234 };
    },
  } as unknown as MountableFs;
  workspace.folders.set("hostdir", fakeMountedFs);
  const fakeMounts = {
    get: (name: string) => (name === "hostdir" ? { name: "hostdir", mountId: currentMountId } : undefined),
  } as unknown as LocalMountsLike;

  const pending = captureGuiFileBinding(workspace, "hostdir/scan.nii.gz", fakeMounts);
  currentMountId = 8;
  releaseStat();
  await assert.rejects(pending, /changed or was unmounted/);
});
