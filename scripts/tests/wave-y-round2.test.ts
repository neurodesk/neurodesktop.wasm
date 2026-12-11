import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { GuiOpenController } from "../../src/app/gui-open.ts";
import type { Build, ContainerRuntime, LaunchOptions } from "../../src/container/runtime.ts";
import { JupyterRuntimeSession } from "../../src/jupyter/runtime-session.ts";
import { LocalMounts } from "../../src/storage/local-mounts.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { MemoryMountHandleStore } from "../../src/storage/mount-handles.ts";
import type { MountableRuntime } from "../../src/storage/local-mount-types.ts";
import { extractStaticRelativeImports, resolveRelativeAsset } from "../bundle-static-imports.mjs";

function fakeDirHandle(name: string): FileSystemDirectoryHandle {
  const handle = {
    kind: "directory",
    name,
    async queryPermission() {
      return "granted" as PermissionState;
    },
    async requestPermission() {
      return "granted" as PermissionState;
    },
    async isSameEntry(other: unknown) {
      return other === handle;
    },
    async *entries() {},
    async *values() {},
  };
  return handle as unknown as FileSystemDirectoryHandle;
}

test("Wave Y Round 2: extractStaticRelativeImports matches Vite minified imports/re-exports and skips dynamic import()", () => {
  const minified = [
    `import{a as e,b as t}from"./opfs-B3iISFR-.js";`,
    `import*as r from"./views-CUmEpOYU.js";`,
    `import n,{c as s}from"./files-CNqYkKDi.js";`,
    `import"./modulepreload-polyfill-P2Xu9kJm.js";`,
    `export{d as x}from"./gui-apps-ChjNK-Hp.js";`,
    `export*from"./build-id-tAObjrO-.js";`,
    `export*as ns from"../shared/leaf-12345678.js";`,
    `const lazy=()=>import("./runtime-boot-DEADBEEF.js");`,
  ].join("");

  const found = extractStaticRelativeImports(minified);
  assert.deepEqual(found, [
    "./opfs-B3iISFR-.js",
    "./views-CUmEpOYU.js",
    "./files-CNqYkKDi.js",
    "./modulepreload-polyfill-P2Xu9kJm.js",
    "./gui-apps-ChjNK-Hp.js",
    "./build-id-tAObjrO-.js",
    "../shared/leaf-12345678.js",
  ]);
  assert.equal(resolveRelativeAsset("./assets/containers-12345678.js", "./opfs-B3iISFR-.js"), "./assets/opfs-B3iISFR-.js");
  assert.equal(resolveRelativeAsset("./assets/containers-12345678.js", "../shared/leaf-12345678.js"), "./shared/leaf-12345678.js");

  // If dist/ is already built, verify the real built containers shell yields >=2 static imports
  // and the deferred containers-boot chunk yields >=8 static imports.
  const assetsDir = resolve(process.cwd(), "dist", "assets");
  if (existsSync(assetsDir)) {
    const entry = readdirSync(assetsDir).find((f) => /^containers-[A-Za-z0-9_-]{8}\.js$/.test(f));
    if (entry) {
      const realImports = extractStaticRelativeImports(readFileSync(resolve(assetsDir, entry), "utf8"));
      assert.ok(realImports.length >= 2, `Expected >=2 static imports in built ${entry}, got ${realImports.length}: ${realImports}`);
    }
    const bootChunk = readdirSync(assetsDir).find((f) => /^containers-boot-[A-Za-z0-9_-]{8}\.js$/.test(f));
    if (bootChunk) {
      const bootImports = extractStaticRelativeImports(readFileSync(resolve(assetsDir, bootChunk), "utf8"));
      assert.ok(bootImports.length >= 8, `Expected >=8 static imports in built ${bootChunk}, got ${bootImports.length}: ${bootImports}`);
    }
  }
});

test("Wave Y Round 2: LocalMounts.attachRuntime ignores in-flight mountFolder after detach/stop", async () => {
  const workspace = new Workspace(new LocalMemoryFs());
  const store = new MemoryMountHandleStore();
  const mounts = new LocalMounts({ workspace, handleStore: store });

  let enterMount!: () => void;
  const mountEntered = new Promise<void>((r) => {
    enterMount = r;
  });
  let releaseMount!: () => void;
  const mountGate = new Promise<void>((r) => {
    releaseMount = r;
  });

  let stopped = false;
  let unmountCalls = 0;
  const fakeRuntime: MountableRuntime = {
    async mountFolder() {
      enterMount();
      await mountGate;
      return { unmount: async () => {} };
    },
    async unmountFolder() {
      unmountCalls++;
      if (stopped) throw new Error("Container runtime has stopped");
    },
  };

  try {
    const mounted = await mounts.mountHandle(fakeDirHandle("study"), "read", { persist: false });
    const attachP = mounts.attachRuntime(fakeRuntime);
    await mountEntered;

    // Detach and mark runtime stopped while mountFolder() is still in flight.
    stopped = true;
    await mounts.attachRuntime(undefined);
    releaseMount();
    await attachP;

    // Allow Writes must succeed locally without calling unmountFolder on the detached stopped runtime.
    const prevUnmounts = unmountCalls;
    const upgraded = await mounts.allowWrites(mounted.name);
    assert.equal(upgraded.access, "readwrite");
    assert.equal(unmountCalls, prevUnmounts, "allowWrites must not touch the detached/stopped runtime");
  } finally {
    mounts.dispose();
  }
});

test("Wave Y Round 2: JupyterRuntimeSession stopCount blocks delayed ensureRuntime after Stop VM", async () => {
  const workspace = new Workspace(new LocalMemoryFs());
  const store = new MemoryMountHandleStore();
  const localMounts = new LocalMounts({ workspace, handleStore: store });
  const session = new JupyterRuntimeSession({
    workspace,
    localMounts,
    displayWanted: false,
    initialContainer: "fsl",
    initialDisplaySize: () => ({ width: 800, height: 600 }),
    onTraffic: () => {},
    onStatus: () => {},
    onStopVmVisible: () => {},
    onCatalogLoaded: (_tools, prev) => prev,
    onDisposeDisplayHost: () => {},
    errorText: (e) => String(e),
  });

  try {
    const beforeStop = session.stopCount;
    await session.stopRuntime();
    assert.equal(session.stopCount, beforeStop + 1);
    await assert.rejects(
      () => session.ensureRuntime(beforeStop),
      /Container runtime was stopped during session startup/,
    );
    assert.equal(session.currentRuntime, undefined);
  } finally {
    localMounts.dispose();
  }
});

test("Wave Y Round 2: GuiOpenController production path enforces displayEpoch and passes launch guards & chosen build", async () => {
  const workspace = new Workspace(new LocalMemoryFs());
  const store = new MemoryMountHandleStore();
  const localMounts = new LocalMounts({ workspace, handleStore: store });
  workspace.memory.writeFile("/brain.nii.gz", new Uint8Array([1, 2, 3, 4]));

  const catalogue = new Map<string, Build[]>([
    ["fsl", [{ id: "fsl_arm64_6.0.7_20260101", tool: "fsl", version: "6.0.7", date: "20260101" }]],
    ["itksnap", [{ id: "itksnap_arm64_4.2.0_20260101", tool: "itksnap", version: "4.2.0", date: "20260101" }]],
  ]);
  const apps = {
    fsl_arm64: { apps: { "FSLeyes GUI-fsl_arm64 6.0.7": { exec: "fsleyes", version: "20260101" } } },
    itksnap_arm64: { apps: { "ITK-SNAP GUI-itksnap_arm64 4.2.0": { exec: "itksnap", version: "20260101" } } },
  };

  let displayEpoch = 3;
  const fakeRuntime = {
    hasDisplay: true,
    get displayEpoch() {
      return displayEpoch;
    },
  } as unknown as ContainerRuntime;

  const launches: Array<{
    build: string;
    label: string;
    exec: string;
    args: string[];
    launchOptions?: LaunchOptions;
    expectedEpoch?: number;
  }> = [];
  const notifications: string[] = [];

  try {
    // 1. Happy path: user picks ITK-SNAP even though fsl is selected -> chosen build + guards + epoch forwarded.
    const ctrl = new GuiOpenController({
      workspace,
      localMounts,
      getRuntime: () => fakeRuntime,
      getCatalogue: () => catalogue,
      getApps: () => apps,
      getSelectedTool: () => "fsl",
      getSelectedBuild: () => "fsl_arm64_6.0.7_20260101",
      refreshSoon: () => {},
      launchApp: async (build, label, exec, args, launchOptions, expectedEpoch) => {
        launches.push({ build, label, exec, args, launchOptions, expectedEpoch });
      },
      pickCandidate: async (opts) => opts.options.find((o) => o.label === "ITK-SNAP")?.value,
      notify: (msg) => notifications.push(msg),
    });

    await ctrl.openFileInGuiApp("brain.nii.gz");
    assert.equal(launches.length, 1);
    assert.equal(launches[0]!.build, "itksnap_arm64_4.2.0_20260101");
    assert.equal(launches[0]!.exec, "itksnap");
    assert.deepEqual(launches[0]!.args, ["/data/brain.nii.gz"]);
    assert.equal(launches[0]!.expectedEpoch, 3);
    assert.equal(typeof launches[0]!.launchOptions?.beforeSpawn, "function");
    assert.equal(typeof launches[0]!.launchOptions?.assertReady, "function");
    assert.equal(typeof launches[0]!.launchOptions?.afterSpawn, "function");

    // 2. Display stopped/restarted while picker dialog is open -> must abort without launching!
    const ctrl2 = new GuiOpenController({
      workspace,
      localMounts,
      getRuntime: () => fakeRuntime,
      getCatalogue: () => catalogue,
      getApps: () => apps,
      getSelectedTool: () => "fsl",
      getSelectedBuild: () => "fsl_arm64_6.0.7_20260101",
      refreshSoon: () => {},
      launchApp: async (build, label, exec, args, launchOptions, expectedEpoch) => {
        launches.push({ build, label, exec, args, launchOptions, expectedEpoch });
      },
      pickCandidate: async (opts) => {
        displayEpoch++;
        return opts.options[0]?.value;
      },
      notify: (msg) => notifications.push(msg),
    });

    await ctrl2.openFileInGuiApp("brain.nii.gz");
    assert.equal(launches.length, 1, "Launch must not proceed after displayEpoch changed mid-picker");
    assert.ok(notifications.some((m) => /Display was stopped or restarted during app selection/i.test(m)));
  } finally {
    localMounts.dispose();
  }
});
