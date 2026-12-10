import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { ContainerDownloads, type DownloadStatus } from "../../src/container-downloads.ts";
import { bootstrapFromUrl } from "../../src/jupyter/bootstrap.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { buildStatefulViewUrl, sanitizeRelativeWorkspacePath } from "../../src/views.ts";

function waitForStatus(
  dl: ContainerDownloads,
  build: string,
  pred: (status: DownloadStatus) => boolean,
  timeoutMs = 1500,
): Promise<DownloadStatus> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for status on ${build} (last=${JSON.stringify(dl.status(build))})`,
        ),
      );
    }, timeoutMs);
    const unsub = dl.subscribe((status) => {
      if (status.build === build && pred(status)) {
        clearTimeout(timer);
        unsub();
        resolve(status);
      }
    });
  });
}

function flushBroadcastChannel(
  sender: BroadcastChannel,
  channelName: string,
  timeoutMs = 1500,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const token = `flush-${Math.random().toString(36).slice(2)}`;
    const rx = new BroadcastChannel(channelName);
    const timer = setTimeout(() => {
      rx.close();
      reject(new Error(`Timed out after ${timeoutMs}ms flushing BroadcastChannel ${channelName}`));
    }, timeoutMs);
    rx.onmessage = (ev) => {
      if ((ev.data as { _flush?: string } | undefined)?._flush === token) {
        clearTimeout(timer);
        rx.close();
        resolve();
      }
    };
    sender.postMessage({ _flush: token });
  });
}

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

  it("ContainerDownloads mirrors sibling progress and clears immediately on explicit cancel", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const build = "niimath_arm64_1.0_20250101";
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    // Keep the exclusive lock held throughout so neither time-based expiry nor lock
    // reconciliation can clear the remote save; only the explicit `cancelled` broadcast can.
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        locks: {
          query: async () => ({
            held: [{ name: `neurodesk-archive:${build}`, mode: "exclusive" }],
            pending: [],
          }),
        },
      },
    });
    const dl = new ContainerDownloads({ staleTimeoutMs: 60_000 });
    const sender = new BroadcastChannel("neurodesk-archive-progress-v1");
    try {
      const gotDownloading = waitForStatus(
        dl,
        build,
        (s) => s.state === "downloading" && s.remote === true && s.done === 10,
      );
      sender.postMessage({
        v: 1,
        sender: "other-tab-1",
        opId: "op-1",
        event: { build, state: "downloading", done: 10, total: 100 },
      });
      await gotDownloading;
      assert.equal(dl.status(build).state, "downloading");
      assert.equal(dl.status(build).remote, true);
      assert.equal(dl.status(build).done, 10);

      // Explicit sibling cancellation returns to idle immediately even while lock query reports held.
      const gotCancelled = waitForStatus(
        dl,
        build,
        (s) => s.state === "idle" && s.remote === false,
      );
      sender.postMessage({
        v: 1,
        sender: "other-tab-1",
        opId: "op-1",
        event: { build, state: "cancelled", done: 10, total: 100 },
      });
      await gotCancelled;
      assert.equal(dl.status(build).state, "idle");
      assert.equal(dl.status(build).remote, false);
    } finally {
      dl.dispose();
      sender.close();
      if (origNav) {
        Object.defineProperty(globalThis, "navigator", origNav);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it("ContainerDownloads expires abandoned sibling progress via stale sweep", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const build = "niimath_arm64_1.1_20250101";
    const dl = new ContainerDownloads({ staleTimeoutMs: 80 });
    const sender = new BroadcastChannel("neurodesk-archive-progress-v1");
    try {
      // Subscribe to BOTH transitions before posting so load pauses cannot miss downloading.
      const gotDownloading = waitForStatus(
        dl,
        build,
        (s) => s.state === "downloading" && s.remote === true && s.done === 50,
      );
      const gotExpired = waitForStatus(
        dl,
        build,
        (s) => s.state === "idle" && s.remote === false,
      );
      sender.postMessage({
        v: 1,
        sender: "other-tab-2",
        opId: "op-2",
        event: { build, state: "downloading", done: 50, total: 100 },
      });
      await Promise.all([gotDownloading, gotExpired]);
      assert.equal(dl.status(build).state, "idle");
      assert.equal(dl.status(build).remote, false);
    } finally {
      dl.dispose();
      sender.close();
    }
  });

  it("ContainerDownloads ignores competing tab errors, honors exclusive Web Locks past stale timeout, and clears remote on explicit complete", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const build = "niimath_arm64_2.0_20250601";
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        locks: {
          query: async () => ({
            // Keep exclusive lock held throughout so the sweep can NEVER evict this save;
            // only the explicit `complete` broadcast can clear remote: true.
            held: [{ name: `neurodesk-archive:${build}`, mode: "exclusive" }],
            pending: [],
          }),
        },
      },
    });
    const dl = new ContainerDownloads({ staleTimeoutMs: 60 });
    const sender = new BroadcastChannel("neurodesk-archive-progress-v1");
    try {
      const gotDownloading = waitForStatus(
        dl,
        build,
        (s) => s.remote === true && s.state === "downloading" && s.done === 25,
      );
      sender.postMessage({
        v: 1,
        sender: "owner-tab",
        opId: "op-owner",
        event: { build, state: "downloading", done: 25, total: 100 },
      });
      await gotDownloading;

      // A competing tab's lock-contention error must NOT clear the active owner's status.
      sender.postMessage({
        v: 1,
        sender: "competitor-tab",
        opId: "op-comp",
        event: { build, state: "error", done: 0, total: 0, error: "busy" },
      });
      await flushBroadcastChannel(sender, "neurodesk-archive-progress-v1");
      assert.equal(dl.status(build).remote, true);
      assert.equal(dl.status(build).state, "downloading");
      assert.equal(dl.status(build).done, 25);

      // While the exclusive lock is still held, silence past staleTimeoutMs does NOT evict the live save.
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(dl.status(build).remote, true);
      assert.equal(dl.status(build).state, "downloading");

      // Owner's explicit complete clears remote even while lock query still reports held and OPFS is absent.
      const gotComplete = waitForStatus(
        dl,
        build,
        (s) => s.remote === false && s.state === "idle",
      );
      sender.postMessage({
        v: 1,
        sender: "owner-tab",
        opId: "op-owner",
        event: { build, state: "complete", done: 100, total: 100 },
      });
      await gotComplete;
      assert.equal(dl.status(build).remote, false);
      assert.equal(dl.status(build).state, "idle");
    } finally {
      dl.dispose();
      sender.close();
      if (origNav) {
        Object.defineProperty(globalThis, "navigator", origNav);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it("ArchiveLibrary read-only getters do not silently evict expired sibling saves without notifying Desktop", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const buildA = "niimath_arm64_3.0_20250701";
    const buildB = "fsl_arm64_6.0.7_20250701";
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const origDateNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    // Simulate browser without navigator.locks.query().
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    // 1200ms stale timeout -> 400ms sweep interval, leaving huge headroom before the first sweep tick.
    const dl = new ContainerDownloads({ staleTimeoutMs: 1200 });
    const sender = new BroadcastChannel("neurodesk-archive-progress-v1");
    try {
      const gotDownloading = waitForStatus(
        dl,
        buildA,
        (s) => s.remote === true && s.state === "downloading",
      );
      sender.postMessage({
        v: 1,
        sender: "tab-a",
        opId: "op-a",
        event: { build: buildA, state: "downloading", done: 10, total: 100 },
      });
      await gotDownloading;
      assert.equal(dl.status(buildA).remote, true);

      // Advance logical clock past staleTimeoutMs BEFORE the 400ms sweep fires, then call read-only getters.
      fakeNow += 2000;
      assert.equal(dl.status(buildA).remote, true, "sweep must not have fired before getter check");
      const internal = (dl as unknown as {
        remoteObserver: {
          remoteProgress: (b: string) => unknown;
          isSavingRemotely: (b: string) => boolean;
        };
      }).remoteObserver;
      const gotCleared = waitForStatus(
        dl,
        buildA,
        (s) => s.remote === false && s.state === "idle",
        2000,
      );
      assert.equal(internal.remoteProgress(buildB), undefined);
      assert.equal(internal.isSavingRemotely(buildA), false);
      // Getters must remain strictly read-only (no synchronous silent eviction).
      assert.equal(dl.status(buildA).remote, true);

      // The sweep timer must still be running and notify Desktop to clear buildA's remote flag.
      await gotCleared;
      assert.equal(dl.status(buildA).remote, false);
      assert.equal(dl.status(buildA).state, "idle");
    } finally {
      Date.now = origDateNow;
      dl.dispose();
      sender.close();
      if (origNav) {
        Object.defineProperty(globalThis, "navigator", origNav);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });
});
