import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { ContainerDownloads } from "../../src/container-downloads.ts";
import { bootstrapFromUrl } from "../../src/jupyter/bootstrap.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { buildStatefulViewUrl, sanitizeRelativeWorkspacePath } from "../../src/views.ts";

describe("Wave AA Track 2 — Stateful View Switching URL builder", () => {
  it("preserves active container across Containers, JupyterLite, and VS Code, but leaves Desktop URL clean", () => {
    const base = "https://neurodesk.github.io/neurodesktop.wasm/";
    assert.equal(
      buildStatefulViewUrl("jupyter", `${base}jupyter.html`, { container: "niimath" }),
      `${base}jupyter.html?container=niimath`,
    );
    assert.equal(
      buildStatefulViewUrl("containers", `${base}containers.html`, { container: "fsl_6.0" }),
      `${base}containers.html?container=fsl_6.0`,
    );
    assert.equal(
      buildStatefulViewUrl("vscode", `${base}vscode.html`, { container: "sigviewer" }),
      `${base}vscode.html?container=sigviewer`,
    );
    assert.equal(
      buildStatefulViewUrl("desktop", `${base}index.html`, { container: "niimath", file: "demo.ipynb" }),
      `${base}index.html`,
    );
  });

  it("maps workspace files to ?open= across JupyterLite, Containers, and VS Code, rejecting path traversal", () => {
    const base = "https://neurodesk.github.io/neurodesktop.wasm/";
    assert.equal(
      buildStatefulViewUrl("jupyter", `${base}jupyter.html`, {
        container: "niimath",
        file: "/data/tutorials/01_intro.ipynb",
      }),
      `${base}jupyter.html?container=niimath&open=tutorials%2F01_intro.ipynb`,
    );
    assert.equal(
      buildStatefulViewUrl("vscode", `${base}vscode.html`, {
        container: "niimath",
        file: "/data/sub-01/script.py",
      }),
      `${base}vscode.html?container=niimath&open=sub-01%2Fscript.py`,
    );
    assert.equal(
      buildStatefulViewUrl("jupyter", `${base}jupyter.html`, {
        container: "niimath",
        file: "sub-01/T1w.nii.gz",
      }),
      `${base}jupyter.html?container=niimath&open=sub-01%2FT1w.nii.gz`,
    );
    assert.equal(sanitizeRelativeWorkspacePath("../etc/passwd"), undefined);
    assert.equal(sanitizeRelativeWorkspacePath("foo\\bar"), undefined);
    // Relative data/ prefix is preserved (only leading /data/ is stripped), and legitimate .. substrings / spaces survive.
    assert.equal(sanitizeRelativeWorkspacePath("data/notes.txt"), "data/notes.txt");
    assert.equal(sanitizeRelativeWorkspacePath("/data/data/notes.txt"), "data/notes.txt");
    assert.equal(sanitizeRelativeWorkspacePath("scan..v2.nii.gz"), "scan..v2.nii.gz");
    assert.equal(sanitizeRelativeWorkspacePath("scan.txt "), "scan.txt ");
    assert.equal(
      buildStatefulViewUrl("vscode", `${base}vscode.html`, {
        container: "niimath",
        file: "data/notes.txt",
      }),
      `${base}vscode.html?container=niimath&open=data%2Fnotes.txt`,
    );
    // Path traversal & invalid container IDs are stripped cleanly.
    assert.equal(
      buildStatefulViewUrl("vscode", `${base}vscode.html`, {
        container: "bad container; rm -rf /",
        file: "../etc/passwd",
      }),
      `${base}vscode.html`,
    );
  });

  it("bootstrapFromUrl opens existing workspace files via ?open= without remote fetch and ignores missing/traversal paths", async () => {
    const workspace = new Workspace(new LocalMemoryFs());
    await workspace.write("tutorials/demo.ipynb", new TextEncoder().encode("{}"));
    const ok = await bootstrapFromUrl("?container=niimath&open=tutorials/demo.ipynb", workspace, () => {});
    assert.equal(ok.container, "niimath");
    assert.equal(ok.openPath, "tutorials/demo.ipynb");
    assert.deepEqual(ok.warnings, []);

    const missing = await bootstrapFromUrl("?open=does-not-exist.ipynb", workspace, () => {});
    assert.equal(missing.openPath, undefined);
    assert.deepEqual(missing.warnings, []);

    const traversal = await bootstrapFromUrl("?open=../secret.txt", workspace, () => {});
    assert.equal(traversal.openPath, undefined);
    assert.deepEqual(traversal.warnings, []);
  });

  it("ContainerDownloads mirrors sibling progress, clears on cancel, and expires stale remote saves", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const build = "niimath_arm64_1.0_20250101";
    const dl = new ContainerDownloads({ staleTimeoutMs: 80 });
    const sender = new BroadcastChannel("neurodesk-archive-progress-v1");
    try {
      sender.postMessage({
        v: 1,
        sender: "other-tab-1",
        opId: "op-1",
        event: { build, state: "downloading", done: 10, total: 100 },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(dl.status(build).state, "downloading");
      assert.equal(dl.status(build).remote, true);
      assert.equal(dl.status(build).done, 10);

      // Explicit sibling cancellation returns to idle immediately.
      sender.postMessage({
        v: 1,
        sender: "other-tab-1",
        opId: "op-1",
        event: { build, state: "cancelled", done: 10, total: 100 },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(dl.status(build).state, "idle");
      assert.equal(dl.status(build).remote, false);

      // Abandoned sibling progress (e.g. crashed tab) expires automatically via stale sweep.
      sender.postMessage({
        v: 1,
        sender: "other-tab-2",
        opId: "op-2",
        event: { build, state: "downloading", done: 50, total: 100 },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(dl.status(build).state, "downloading");
      assert.equal(dl.status(build).remote, true);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(dl.status(build).state, "idle");
      assert.equal(dl.status(build).remote, false);
    } finally {
      dl.dispose();
      sender.close();
    }
  });
});
