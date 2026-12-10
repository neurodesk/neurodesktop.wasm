import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildStatefulViewUrl } from "../../src/views.ts";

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

  it("maps .ipynb files to ?notebook= for JupyterLite and ?open= for Containers/VS Code, rejecting path traversal", () => {
    const base = "https://neurodesk.github.io/neurodesktop.wasm/";
    assert.equal(
      buildStatefulViewUrl("jupyter", `${base}jupyter.html`, {
        container: "niimath",
        file: "/data/tutorials/01_intro.ipynb",
      }),
      `${base}jupyter.html?container=niimath&notebook=tutorials%2F01_intro.ipynb`,
    );
    assert.equal(
      buildStatefulViewUrl("vscode", `${base}vscode.html`, {
        container: "niimath",
        file: "/data/sub-01/script.py",
      }),
      `${base}vscode.html?container=niimath&open=sub-01%2Fscript.py`,
    );
    // Non-notebook files should not become ?notebook= on JupyterLite.
    assert.equal(
      buildStatefulViewUrl("jupyter", `${base}jupyter.html`, {
        container: "niimath",
        file: "sub-01/T1w.nii.gz",
      }),
      `${base}jupyter.html?container=niimath`,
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
});
