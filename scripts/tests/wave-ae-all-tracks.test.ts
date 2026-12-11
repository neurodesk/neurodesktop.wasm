import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync, gunzipSync } from "node:zlib";

import {
  BROWSER_LOCAL_MODEL_DTYPES,
  BROWSER_LOCAL_MODELS,
  ZERO_EGRESS_LOCAL_TOOL_NAMES,
  subscribeLocalPrivacyQuotaCleared,
  subscribeLocalPrivacyQuotaWarning,
} from "../../jupyter/src/ai-local-constants.ts";
import { LocalChatPrivacyStore } from "../../jupyter/src/ai-local-privacy.ts";
import { NEURODESK_AI_TOOL_SPECS } from "../../jupyter/src/ai-tool-specs.ts";
import { createNeurodeskAiTools } from "../../jupyter/src/ai-tools-core.ts";
import { computePipelineResumePlan, type CompiledStep } from "../../jupyter/src/pipeline-compile.ts";
import { Workspace } from "../../src/app/files.ts";
import { DirMtimeCache } from "../../src/jupyter/dir-mtimes.ts";
import { runBrainMask } from "../../src/jupyter/storage-bridge.ts";
import { computeVolumeHistogram } from "../../src/niivue/analysis.ts";
import { parseAndValidateSceneBookmark } from "../../src/niivue/atlas.ts";
import { computeBrainMaskNiftiBytes } from "../../src/niivue/brain-mask.ts";
import { isSurfaceOverlayFile } from "../../src/niivue/formats.ts";
import { computeRegistrationQcMetrics } from "../../src/niivue/regqc-metrics.ts";
import { buildSceneBookmarkSnapshot } from "../../src/niivue/view-bookmarks.ts";
import { COLORMAPS } from "../../src/niivue/view-types.ts";
import { exportSessionBundleZip } from "../../src/session-bundle.ts";
import {
  fetchHostedSessionBundle,
  rewriteHostedBundleUrl,
  validateHostedBundleUrl,
} from "../../src/storage/hosted-bundle.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import {
  LOCAL_AI_OFFLINE_MODEL_DTYPES,
  LOCAL_AI_OFFLINE_MODELS,
  clearLocalAiModelCache,
  detectCachedLocalAiModels,
  inspectOfflineReadiness,
} from "../../src/storage/offline-readiness.ts";
import {
  parseBrainVisionPreview,
  parseEdfBdfPreview,
} from "../../src/vscode/eeg-preview.ts";

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  public quotaChars: number | undefined;
  public onGetItem?: (key: string) => void;

  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    this.onGetItem?.(key);
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    if (this.quotaChars !== undefined) {
      let used = 0;
      for (const [k, v] of this.map.entries()) {
        if (k !== key) used += k.length + v.length;
      }
      if (used + key.length + value.length > this.quotaChars) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
    }
    this.map.set(key, value);
  }
  keys(): string[] {
    return [...this.map.keys()];
  }
}

function makeSyntheticNifti1(nx = 16, ny = 16, nz = 16, shiftX = 0): Uint8Array {
  const hdr = new Uint8Array(352);
  const dv = new DataView(hdr.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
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
  hdr[123] = 2;
  dv.setInt16(252, 1, true);
  dv.setInt16(254, 1, true);
  // srow_x, srow_y, srow_z
  dv.setFloat32(280, 2, true);
  dv.setFloat32(292, -16, true);
  dv.setFloat32(300, 2, true);
  dv.setFloat32(308, -16, true);
  dv.setFloat32(320, 2, true);
  dv.setFloat32(324, -16, true);
  hdr[344] = 0x6e; // n
  hdr[345] = 0x2b; // +
  hdr[346] = 0x31; // 1
  hdr[347] = 0x00;

  const vox = new Float32Array(nx * ny * nz);
  const cx = nx / 2 + shiftX;
  const cy = ny / 2;
  const cz = nz / 2;
  let i = 0;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++, i++) {
        const dx = x - cx;
        const dy = y - cy;
        const dz = z - cz;
        const r2 = dx * dx + dy * dy + dz * dz;
        if (r2 <= 25) {
          vox[i] = r2 <= 4 ? 10 : 120 + (x + y + z);
        } else {
          vox[i] = 0;
        }
      }
    }
  }
  const out = new Uint8Array(352 + vox.byteLength);
  out.set(hdr, 0);
  out.set(new Uint8Array(vox.buffer), 352);
  return out;
}

function makeSyntheticEdf(numRecords = 2, samplesPerRec = 100): Uint8Array {
  const numSignals = 3; // 2 EEG + 1 EDF Annotations
  const headerBytes = 256 + numSignals * 256;
  const pad = (s: string, len: number) => s.slice(0, len).padEnd(len, " ");
  let hdr = "";
  hdr += pad("0", 8);
  hdr += pad("sub-01", 80);
  hdr += pad("Startdate 01-JAN-2026", 80);
  hdr += pad("01.01.26", 8);
  hdr += pad("12.00.00", 8);
  hdr += pad(String(headerBytes), 8);
  hdr += pad("EDF+C", 44);
  hdr += pad(String(numRecords), 8);
  hdr += pad("1", 8); // 1 sec per record
  hdr += pad(String(numSignals), 4);

  const labels = ["Fp1", "Fp2", "EDF Annotations"];
  const transducers = ["AgAgCl", "AgAgCl", ""];
  const units = ["uV", "uV", ""];
  const pMin = ["-500", "-500", "-1"];
  const pMax = ["500", "500", "1"];
  const dMin = ["-32768", "-32768", "-32768"];
  const dMax = ["32767", "32767", "32767"];
  const prefilt = ["HP:0.1Hz", "HP:0.1Hz", ""];
  const spr = [String(samplesPerRec), String(samplesPerRec), "10"];
  const res = ["", "", ""];

  for (const x of labels) hdr += pad(x, 16);
  for (const x of transducers) hdr += pad(x, 80);
  for (const x of units) hdr += pad(x, 8);
  for (const x of pMin) hdr += pad(x, 8);
  for (const x of pMax) hdr += pad(x, 8);
  for (const x of dMin) hdr += pad(x, 8);
  for (const x of dMax) hdr += pad(x, 8);
  for (const x of prefilt) hdr += pad(x, 80);
  for (const x of spr) hdr += pad(x, 8);
  for (const x of res) hdr += pad(x, 32);

  assert.equal(hdr.length, headerBytes);
  const recSamples = samplesPerRec + samplesPerRec + 10;
  const totalBytes = headerBytes + numRecords * recSamples * 2;
  const buf = new Uint8Array(totalBytes);
  for (let i = 0; i < hdr.length; i++) buf[i] = hdr.charCodeAt(i);

  const dv = new DataView(buf.buffer);
  let off = headerBytes;
  for (let r = 0; r < numRecords; r++) {
    // Fp1: 10 Hz sine wave with +100 uV amplitude
    for (let s = 0; s < samplesPerRec; s++) {
      const t = r + s / samplesPerRec;
      const uV = 100 * Math.sin(2 * Math.PI * 10 * t);
      const dig = Math.round(((uV + 500) / 1000) * 65535 - 32768);
      dv.setInt16(off, dig, true);
      off += 2;
    }
    // Fp2: constant +50 uV
    const dig50 = Math.round(((50 + 500) / 1000) * 65535 - 32768);
    for (let s = 0; s < samplesPerRec; s++) {
      dv.setInt16(off, dig50, true);
      off += 2;
    }
    // EDF Annotations dummy bytes
    off += 20;
  }
  return buf;
}

// ============================================================================
// Track 1: Eager-Bundle Spec Parity, :r: Shard Compaction & Quota Warning
// ============================================================================

test("Wave AE Track 1: ai-tool-specs, ai-tools-core, and ZERO_EGRESS_LOCAL_TOOL_NAMES stay in exact 15-tool parity", () => {
  const coreTools = createNeurodeskAiTools({
    getBridge: () => ({}) as never,
    executeCommand: async () => ({}),
  });
  const specNames = NEURODESK_AI_TOOL_SPECS.map((s) => s.name).sort();
  const coreNames = coreTools.map((t) => t.name).sort();
  const allowNames = [...ZERO_EGRESS_LOCAL_TOOL_NAMES].sort();

  assert.equal(specNames.length, 15);
  assert.deepEqual(coreNames, specNames);
  assert.deepEqual(allowNames, ["discover_commands", "execute_command", ...specNames].sort());

  const coreByName = new Map(coreTools.map((t) => [t.name, t.tool]));
  for (const spec of NEURODESK_AI_TOOL_SPECS) {
    const core = coreByName.get(spec.name)!;
    assert.equal(Boolean(spec.needsApproval), Boolean(core.needsApproval), `needsApproval mismatch for ${spec.name}`);
    assert.ok(spec.inputSchema.jsonSchema, `missing jsonSchema for ${spec.name}`);
  }
  assert.equal(coreByName.get("neurodesk_run_brain_mask")!.needsApproval, true);
  assert.equal(coreByName.get("neurodesk_pin_container")!.needsApproval, true);
});

test("Wave AE Track 1: compactRevocationShards compacts >16 write-once :r:w-* shards safely and preserves concurrent & legacy revocations", async () => {
  const storage = new MemoryStorage();
  const origNav = (globalThis as { navigator?: unknown }).navigator;

  // Seed 20 write-once revocation shards + 1 legacy mutable shard + one remote grant shard
  const remoteIds = [...Array.from({ length: 20 }, (_, i) => `msg-${i}`), "msg-legacy", "msg-concurrent"];
  storage.setItem(
    "neurodesk.localAiHistory.v1:s:r-other-1",
    JSON.stringify({ updatedAt: Date.now(), remoteMessageIds: remoteIds }),
  );
  for (let i = 0; i < 20; i++) {
    storage.setItem(
      `neurodesk.localAiHistory.v1:r:w-tab${i}-1`,
      JSON.stringify({ updatedAt: Date.now() + i, revokedRemoteIds: [`msg-${i}`] }),
    );
  }
  storage.setItem(
    "neurodesk.localAiHistory.v1:r:legacy-writer",
    JSON.stringify({ updatedAt: Date.now(), revokedRemoteIds: ["msg-legacy"] }),
  );

  // Case A: lock busy -> does not compact
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request: async (_name: string, _opts: unknown, cb: (lock: unknown) => Promise<unknown>) => cb(null),
      },
    },
  });
  try {
    const store = new LocalChatPrivacyStore(storage);
    const resBusy = await store.compactRevocationShards({ minShardCount: 16 });
    assert.equal(resBusy.compacted, 0);
    assert.equal(resBusy.skippedReason, "lock-busy");
    assert.equal(storage.keys().filter((k) => k.includes(":r:w-")).length, 20);

    // Case B: lock granted + concurrent writer revokes msg-concurrent on a fresh write-once key -> zero loss!
    const peerStore = new LocalChatPrivacyStore(storage);
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        locks: {
          request: async (_name: string, _opts: unknown, cb: (lock: unknown) => Promise<unknown>) => {
            peerStore.markLocalChat("chat-1", ["msg-concurrent"]);
            return cb({ name: _name });
          },
        },
      },
    });
    const resOk = await store.compactRevocationShards({ minShardCount: 16 });
    assert.equal(resOk.compacted >= 20, true);
    assert.equal(storage.keys().filter((k) => k.includes(":r:w-")).length, 1);
    // Legacy mutable shard was merged without being deleted
    assert.ok(storage.getItem("neurodesk.localAiHistory.v1:r:legacy-writer"));

    const fresh = new LocalChatPrivacyStore(storage);
    for (const id of remoteIds) {
      assert.equal(
        fresh.isMessageLocalOnly("chat-1", { id, sender: { bot: false } }, () => false),
        true,
        `revocation for ${id} must survive compaction`,
      );
    }

    // Case C: corrupt :r: shard present -> aborts without deleting any shard
    for (let i = 0; i < 18; i++) {
      storage.setItem(
        `neurodesk.localAiHistory.v1:r:w-extra-${i}-1`,
        JSON.stringify({ updatedAt: Date.now(), revokedRemoteIds: [`extra-${i}`] }),
      );
    }
    storage.setItem("neurodesk.localAiHistory.v1:r:w-corrupt-1", "{not-valid-json");
    const countBefore = storage.keys().filter((k) => k.includes(":r:w-")).length;
    const resCorrupt = await store.compactRevocationShards({ minShardCount: 16 });
    assert.equal(resCorrupt.compacted, 0);
    assert.equal(resCorrupt.skippedReason, "corrupt-or-error");
    assert.equal(storage.keys().filter((k) => k.includes(":r:w-")).length, countBefore);
  } finally {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
  }
});

test("Wave AE Track 1: subscribeLocalPrivacyQuotaWarning fires once when local shard OR revocation persistence hits quota", () => {
  const storage = new MemoryStorage();
  storage.setItem("unrelated-filler", "x".repeat(400));
  storage.quotaChars = 420; // leaves no room for local shard
  const warnings: string[] = [];
  const unsub = subscribeLocalPrivacyQuotaWarning((reason) => warnings.push(reason));
  try {
    const store = new LocalChatPrivacyStore(storage);
    store.markLocalChat("chat-quota-1");
    store.markLocalChat("chat-quota-2");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /quota/i);

    // Revocation persistence hitting full quota ALSO emits quota warning before early return,
    // and recovering quota + calling markRemoteMessages() persists pending revocation AND clears warning!
    const revStorage = new MemoryStorage();
    const revStore = new LocalChatPrivacyStore(revStorage);
    revStore.markRemoteMessages(["msg-rev-quota"]);
    revStorage.setItem("unrelated-filler", "y".repeat(600));
    revStorage.quotaChars = 610;
    let clearedCount = 0;
    const unsubCleared = subscribeLocalPrivacyQuotaCleared(() => {
      clearedCount += 1;
    });
    try {
      const beforeCount = warnings.length;
      revStore.markLocalChat("chat-rev-quota", ["msg-rev-quota"]);
      assert.equal(warnings.length, beforeCount + 1, "Failed revocation persistence at full quota must warn");
      assert.match(warnings.at(-1)!, /quota/i);
      assert.equal(clearedCount, 0);

      // Free quota and trigger retry via markRemoteMessages (even with no brand-new remote IDs)
      revStorage.quotaChars = undefined;
      revStore.markRemoteMessages([]);
      assert.equal(clearedCount, 1, "Successful revocation + local retry via markRemoteMessages must clear quota warning");
      const reloaded = new LocalChatPrivacyStore(revStorage);
      assert.equal(
        reloaded.isMessageLocalOnly("chat-rev-quota", { id: "msg-rev-quota", sender: { bot: false } }, () => false),
        true,
      );
    } finally {
      unsubCleared();
    }

    // Transient storage probe error on chat-only markLocalChat must still retry on next markRemoteMessages
    const flakyStorage = new MemoryStorage();
    let failProbe = true;
    const flakyProxy = new Proxy(flakyStorage, {
      get(target, prop, receiver) {
        if (prop === "length" && failProbe) throw new Error("transient storage probe failure");
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const flakyStore = new LocalChatPrivacyStore(flakyProxy);
    flakyStore.markLocalChat("chat-transient-local");
    failProbe = false;
    flakyStore.markRemoteMessages(["msg-remote-after-recovery"]);
    const reopenedFlaky = new LocalChatPrivacyStore(flakyStorage);
    assert.equal(
      reopenedFlaky.isLocalChat("chat-transient-local"),
      true,
      "Chat-only local marker from transient probe error must persist once storage recovers",
    );
  } finally {
    unsub();
  }
});

// ============================================================================
// Track 2: New Zero-Egress Neuroimaging AI Tools & Local AI Cache Detection
// ============================================================================

test("Wave AE Track 2: computeBrainMaskNiftiBytes & runBrainMask preserve UINT32/scl_slope=0, reject ni1 & overwrites, and match .nii encoding", async () => {
  const rawNii = makeSyntheticNifti1(16, 16, 16);
  const rawGz = new Uint8Array(gzipSync(rawNii));

  for (const input of [rawNii, rawGz]) {
    const out = await computeBrainMaskNiftiBytes(input);
    assert.equal(out.gzipped, true);
    assert.equal(out.geometryPreservedFromRawHeader, true);
    assert.ok(out.result.brainVoxels > 50, `expected >50 brain voxels, got ${out.result.brainVoxels}`);
    const decompressed = new Uint8Array(gunzipSync(out.bytes));
    assert.equal(String.fromCharCode(decompressed[344], decompressed[345], decompressed[346]), "n+1");
  }

  // UINT32 values > 2^24 that collide in Float32 stay distinct in Float64Array, and scl_slope=0 disables scl_inter
  const u32Nii = new Uint8Array(352 + 10 * 10 * 10 * 4);
  const dv = new DataView(u32Nii.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, 10, true);
  dv.setInt16(44, 10, true);
  dv.setInt16(46, 10, true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, 768, true); // DT_UINT32
  dv.setInt16(72, 32, true);
  dv.setFloat32(80, 2, true);
  dv.setFloat32(84, 2, true);
  dv.setFloat32(88, 2, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 0, true); // scl_slope = 0 -> disables BOTH slope and intercept
  dv.setFloat32(116, 500, true);
  u32Nii[344] = 0x6e;
  u32Nii[345] = 0x2b;
  u32Nii[346] = 0x31;
  u32Nii[347] = 0x00;
  for (let i = 0; i < 1000; i++) {
    const z = Math.floor(i / 100);
    const y = Math.floor((i % 100) / 10);
    const x = i % 10;
    const r2 = (x - 5) ** 2 + (y - 5) ** 2 + (z - 5) ** 2;
    dv.setUint32(352 + i * 4, r2 <= 9 ? 1_000_000_002 : 1_000_000_001, true);
  }
  const u32Out = await computeBrainMaskNiftiBytes(u32Nii, { gzip: false });
  assert.equal(u32Out.gzipped, false);
  assert.ok(u32Out.result.brainVoxels > 20, "UINT32 high-base values should remain distinct");
  assert.equal(String.fromCharCode(u32Out.bytes[344], u32Out.bytes[345], u32Out.bytes[346]), "n+1");

  // Rejects dual-file ni1 magic
  const badMagic = new Uint8Array(rawNii);
  badMagic[344] = 0x6e;
  badMagic[345] = 0x69;
  badMagic[346] = 0x31;
  badMagic[347] = 0x00;
  await assert.rejects(() => computeBrainMaskNiftiBytes(badMagic), /ni1/i);

  // runBrainMask refuses to overwrite input or existing files and honors uncompressed `.nii`
  const ws = new Workspace(new LocalMemoryFs());
  await ws.write("scan.nii", rawNii);
  await ws.write("existing.nii.gz", rawGz);
  const bridgeCtx = {
    workspace: ws,
    opfs: { isReadOnly: () => false } as never,
    dirMtimes: new DirMtimeCache(),
    getActiveDiskCache: () => undefined,
    getRunningRuntime: () => undefined,
    getActiveBusyPaths: () => new Set<string>(),
    getArchiveLibrary: async () => ({}) as never,
    syncPersistUi: () => {},
    errorText: (e: unknown) => String(e),
  };
  await assert.rejects(() => runBrainMask(bridgeCtx, "scan.nii", "scan.nii"), /overwrite the input/i);
  await assert.rejects(() => runBrainMask(bridgeCtx, "scan.nii", "./scan.nii"), /overwrite the input/i);
  await assert.rejects(() => runBrainMask(bridgeCtx, "scan.nii", "mask.txt"), /\.nii/i);
  await assert.rejects(() => runBrainMask(bridgeCtx, "scan.nii", "existing.nii.gz"), /already exists/i);

  // Two concurrent runBrainMask calls targeting the same explicit destination must NOT overwrite each other
  const [c1, c2] = await Promise.allSettled([
    runBrainMask(bridgeCtx, "scan.nii", "race_mask.nii.gz"),
    runBrainMask(bridgeCtx, "scan.nii", "race_mask.nii.gz"),
  ]);
  const fulfilled = [c1, c2].filter((r) => r.status === "fulfilled");
  const rejected = [c1, c2].filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1, "Exactly one concurrent call to the same explicit output may succeed");
  assert.equal(rejected.length, 1, "Second concurrent call to the same explicit output must reject");

  // Mounted host folders (even read-write) are ALWAYS refused for explicit runBrainMask output,
  // and default outputs preserve `<mount>/<subpath>` under in-memory `derivatives/`
  const mountMem = new LocalMemoryFs();
  mountMem.mkdir("/sub-01", 0o755);
  mountMem.mkdir("/sub-01/anat", 0o755);
  mountMem.writeFile("/sub-01/anat/sub-01_T1w.nii", rawNii);
  const realWs = new Workspace(new LocalMemoryFs());
  const mountedFs = {
    isReadOnly: () => false,
    getattr: (p: string) => mountMem.getattr(p),
    readdir: (p: string) => mountMem.readdir(p),
    open: (p: string, flags: Parameters<LocalMemoryFs["open"]>[1]) => mountMem.open(p, flags),
    mkdir: (p: string) => mountMem.mkdir(p, 0o755),
    writeFile: (p: string, bytes: Uint8Array) => mountMem.writeFile(p, bytes),
  };
  realWs.folders.set("dsA", mountedFs as never);
  const realCtx = { ...bridgeCtx, workspace: realWs };

  await assert.rejects(
    () => runBrainMask(realCtx, "dsA/sub-01/anat/sub-01_T1w.nii", "dsA/sub-01/anat/out_mask.nii"),
    /mounted host folder/i,
  );
  const autoRedirected = await runBrainMask(realCtx, "dsA/sub-01/anat/sub-01_T1w.nii");
  assert.equal(
    autoRedirected.maskPath,
    "derivatives/dsA/sub-01/anat/sub-01_T1w_brainmask.nii.gz",
    "Mounted default output must preserve mount name and BIDS subfolders under derivatives/",
  );
  assert.equal(mountMem.exists("/sub-01/anat/sub-01_T1w_brainmask.nii.gz"), false, "Mounted host folder must remain untouched");

  const niiRes = await runBrainMask(bridgeCtx, "scan.nii", "out_mask.nii");
  assert.equal(niiRes.maskPath, "out_mask.nii");
  const savedUncompressed = await ws.read("out_mask.nii");
  assert.equal(String.fromCharCode(savedUncompressed[344], savedUncompressed[345], savedUncompressed[346]), "n+1");
});

test("Wave AE Track 2: new AI tools (open_in_eeg, compare_volumes, run_brain_mask, offline_status) validate inputs & execute cleanly", async () => {
  const executedCommands: Array<{ id: string; args: unknown }> = [];
  const tools = createNeurodeskAiTools({
    getBridge: () =>
      ({
        stat: async () => ({ dir: false, size: 1024, mtimeMs: Date.now() }),
        isReadOnly: (p: string) => p.startsWith("ro_mount/"),
        outputPathFor: (p: string) =>
          p.startsWith("ro_mount/")
            ? { path: `derivatives/${p.slice("ro_mount/".length)}`, redirected: true, mountName: "ro_mount" }
            : { path: p, redirected: false },
        runBrainMask: async (_inputPath: string, outputPath?: string) => ({
          maskPath: outputPath ?? "derivatives/t1_brainmask.nii.gz",
          threshold: 42.5,
          brainVoxels: 910,
          holesFilled: 4,
          brainVolumeMl: 1234.56,
          bytes: 512,
          geometryPreservedFromRawHeader: true,
        }),
        offlineReadiness: async () => ({
          online: true,
          overall: "partial",
          tutorialsInstalled: 12,
          tutorialsTotal: 12,
          savedContainers: [],
          localAiModelsCached: ["onnx-community/Qwen2.5-0.5B-Instruct"],
          checks: [{ id: "local-ai", label: "Local AI", status: "ready", detail: "1 cached" }],
        }),
      }) as never,
    executeCommand: async (id: string, args: unknown) => {
      executedCommands.push({ id, args });
      return { ok: true };
    },
  });
  const byName = new Map(tools.map((t) => [t.name, t.tool]));

  // 1. open_in_eeg
  const eegBad = (await byName.get("neurodesk_open_in_eeg")!.execute({ path: "scan.nii.gz" })) as { success: boolean; error: string };
  assert.equal(eegBad.success, false);
  const eegOk = (await byName.get("neurodesk_open_in_eeg")!.execute({ path: "sub-01_eeg.edf" })) as { success: boolean; opened: string };
  assert.equal(eegOk.success, true);
  assert.equal(eegOk.opened, "/data/sub-01_eeg.edf");

  // 2. compare_volumes
  const cmpOk = (await byName.get("neurodesk_compare_volumes")!.execute({
    basePath: "t1.nii.gz",
    overlayPath: "bold.nii.gz",
    mode: "checkerboard",
  })) as { success: boolean; mode: string };
  assert.equal(cmpOk.success, true);
  assert.equal(cmpOk.mode, "checkerboard");
  assert.equal(executedCommands.at(-1)?.id, "neurodesk:compare-in-niivue");

  // 3. run_brain_mask (including read-only mount rejection + redirect hint)
  const maskRo = (await byName.get("neurodesk_run_brain_mask")!.execute({
    path: "t1.nii.gz",
    outputPath: "ro_mount/t1_mask.nii.gz",
  })) as { success: boolean; suggestedOutputPath?: string };
  assert.equal(maskRo.success, false);
  assert.equal(maskRo.suggestedOutputPath, "derivatives/t1_mask.nii.gz");

  const maskOk = (await byName.get("neurodesk_run_brain_mask")!.execute({
    path: "t1.nii.gz",
    openInNiivue: true,
  })) as { success: boolean; maskPath: string; openedInNiivue: boolean; brainVolumeMl: number };
  assert.equal(maskOk.success, true);
  assert.equal(maskOk.maskPath, "/data/derivatives/t1_brainmask.nii.gz");
  assert.equal(maskOk.openedInNiivue, true);
  assert.equal(maskOk.brainVolumeMl, 1234.56);

  // 4. offline_status
  const off = (await byName.get("neurodesk_offline_status")!.execute({})) as { success: boolean; localAiModelsCached: string[] };
  assert.equal(off.success, true);
  assert.deepEqual(off.localAiModelsCached, ["onnx-community/Qwen2.5-0.5B-Instruct"]);
});

test("Wave AE Track 2: LOCAL_AI_OFFLINE_MODELS matches BROWSER_LOCAL_MODELS, enforces exact paths+device dtype, isolates lmLite, and clears only transformers-cache", async () => {
  assert.deepEqual([...LOCAL_AI_OFFLINE_MODELS], [...BROWSER_LOCAL_MODELS]);
  for (const modelId of BROWSER_LOCAL_MODELS) {
    assert.deepEqual(LOCAL_AI_OFFLINE_MODEL_DTYPES[modelId], BROWSER_LOCAL_MODEL_DTYPES[modelId]);
  }

  // Weight alone, .onnx_data alone, or missing either tokenizer.json / config.json is incomplete
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/onnx/model_q4.onnx",
    ]),
    [],
  );
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/onnx/model_q4.onnx_data",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/config.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer.json",
    ]),
    [],
    ".onnx_data without .onnx graph must not be reported as cached",
  );
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/onnx/model_q4.onnx",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer.json",
    ]),
    [],
    "Missing config.json must not be reported as cached",
  );
  // Prefix-colliding model ID, split revisions, split /models/ prefix, wrong paths/nested JSON, and unusable dtypes must NEVER match
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct-Extra/resolve/main/onnx/model_q4.onnx",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct-Extra/resolve/main/tokenizer.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct-Extra/resolve/main/config.json",
    ]),
    [],
    "Prefix-colliding model ID must not match base model",
  );
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/rev-a/onnx/model_q4.onnx",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/rev-b/tokenizer.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/rev-b/config.json",
    ]),
    [],
    "Artifacts from different revisions must not combine to report model cached",
  );
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/onnx/model_q4.onnx",
      "https://huggingface.co/models/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer.json",
      "https://huggingface.co/models/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/config.json",
    ]),
    [],
    "Artifacts split across /<model>/ and /models/<model>/ prefixes must not combine",
  );
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/unrelated/encoder_q4.onnx",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/nested/tokenizer.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/nested/config.json",
    ]),
    [],
    "Unrelated graph path or nested tokenizer/config JSON must not report model ready",
  );
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/onnx/model_fp16.onnx",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/config.json",
    ], { hasWebGpu: true }),
    [],
    "ONNX graph for a dtype the runner never requests (fp16) must not report model ready",
  );
  // Missing tokenizer_config.json is incomplete (vendored Transformers.js requires it offline)
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/onnx/model_q4.onnx",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/config.json",
    ]),
    [],
    "Missing tokenizer_config.json must not report model ready",
  );
  // Uppercase path, extra query string, or non-main revision must NOT match runner's exact CacheStorage keys
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/ONNX/model_q4.onnx",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer_config.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/config.json",
    ]),
    [],
    "Case-mismatched cache key must not report model ready",
  );
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/onnx/model_q4.onnx?download=true",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer_config.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/config.json",
    ]),
    [],
    "Query-string cache key must not report model ready",
  );
  assert.deepEqual(
    detectCachedLocalAiModels([
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/v1/onnx/model_q4.onnx",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/v1/tokenizer.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/v1/tokenizer_config.json",
      "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/v1/config.json",
    ]),
    [],
    "Non-main revision cache key must not report model ready",
  );
  // WebGPU-only q4f16 graph is NOT ready in a WASM-only browser, but IS ready when hasWebGpu=true
  const webGpuOnlyUrls = [
    "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/onnx/model_q4f16.onnx",
    "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer.json",
    "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer_config.json",
    "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/config.json",
  ];
  assert.deepEqual(detectCachedLocalAiModels(webGpuOnlyUrls, { hasWebGpu: false }), []);
  assert.deepEqual(detectCachedLocalAiModels(webGpuOnlyUrls, { hasWebGpu: true }), [
    "onnx-community/Qwen2.5-0.5B-Instruct",
  ]);

  // Complete SmolLM2 + Qwen2.5 (exact .onnx graph + tokenizer.json + tokenizer_config.json + config.json)
  const models = detectCachedLocalAiModels([
    "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/onnx/model_q4.onnx",
    "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer.json",
    "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/tokenizer_config.json",
    "https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/config.json",
    "https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct/resolve/main/onnx/model_q4.onnx",
    "https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct/resolve/main/tokenizer.json",
    "https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct/resolve/main/tokenizer_config.json",
    "https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct/resolve/main/config.json",
  ]);
  assert.deepEqual(models, [
    "onnx-community/Qwen2.5-0.5B-Instruct",
    "HuggingFaceTB/SmolLM2-135M-Instruct",
  ]);

  // lmLite-only ML cache (summary.mlCacheEntries > 0, localAiCacheEntries = 0) must NOT mark Local AI "partial"
  const ws = new Workspace(new LocalMemoryFs());
  const lmLiteOnlyReport = await inspectOfflineReadiness({
    workspace: ws,
    opfs: {
      state: () => "disabled",
      isEnabled: () => false,
      isReadOnly: () => false,
      probeWriterLockAvailable: async () => false,
      lastError: () => undefined,
    },
    repository: "neurodesk.ardc.edu.au",
    getSummary: async () => ({
      opfsSupported: true,
      persistEnabled: false,
      opfsState: "disabled",
      opfsFiles: 0,
      opfsBytes: 0,
      cvmfsObjects: 0,
      cvmfsBytes: 0,
      cvmfsBudgetPreset: "auto",
      archiveRangeEntries: 0,
      mlCacheEntries: 5,
      mlCacheBytes: 12_000_000,
      mlCacheUnknownSizeEntries: 0,
      pyodideCacheEntries: 0,
      pyodideCacheBytes: 0,
      pyodideCacheUnknownSizeEntries: 0,
      assetCacheEntries: 0,
      assetCacheBytes: 0,
      containerSource: "auto",
    }),
    listSavedArchives: async () => [],
    hasServiceWorkerController: () => false,
    isOnline: () => true,
    inspectCaches: async () => ({
      shellHtmlPaths: [],
      currentShellCached: false,
      requiredShellAssets: 0,
      cachedRequiredShellAssets: 0,
      pyodideCoreComplete: false,
      localAiModelsCached: [],
      localAiCacheEntries: 0,
      localAiCacheBytes: 0,
      localAiCacheUnknownSizeEntries: 0,
    }),
  });
  assert.equal(
    lmLiteOnlyReport.checks.find((c) => c.id === "local-ai")?.status,
    "missing",
    "lmLite-only cache entries must not mark Browser-Local AI as partial",
  );

  const deleted: string[] = [];
  const fakeCaches = {
    keys: async () => ["transformers-cache", "lmlite-onnx-models", "neurodesk-shell-v1"],
    delete: async (name: string) => {
      deleted.push(name);
      return true;
    },
  } as unknown as CacheStorage;
  const deletedCount = await clearLocalAiModelCache(fakeCaches);
  assert.equal(deletedCount, 1);
  assert.deepEqual(deleted, ["transformers-cache"]);
});

// ============================================================================
// Track 3: NiiVue v5 Histogram, Quantitative RegQC (NMI + Dice) & Surface Layers
// ============================================================================

test("Wave AE Track 3: computeVolumeHistogram computes accurate percentiles & handles constant volumes", () => {
  const img = new Float32Array(200);
  // 100 zero background voxels + 100 linearly increasing foreground voxels [1..100]
  for (let i = 0; i < 100; i++) img[100 + i] = i + 1;
  const hist = computeVolumeHistogram({ id: "v1", img, hdr: { dims: [3, 10, 10, 2] } }, 0, undefined, 64);
  assert.ok(hist);
  assert.equal(hist.bins.length, 64);
  assert.equal(hist.sampleCount, 100);
  assert.equal(hist.excludedZeros, true);
  assert.ok(hist.p2 >= 1 && hist.p2 <= 5, `unexpected p2=${hist.p2}`);
  assert.ok(hist.p98 >= 95 && hist.p98 <= 100, `unexpected p98=${hist.p98}`);
  assert.ok(hist.p1 <= hist.p2 && hist.p98 <= hist.p99);

  // Constant volume guard: exact stats (no synthetic epsilon) and no NaN
  const flat = new Float32Array(64).fill(7);
  const flatHist = computeVolumeHistogram({ id: "v2", img: flat, hdr: { dims: [3, 4, 4, 4] } }, 0, undefined, 32);
  assert.ok(flatHist);
  assert.equal(Number.isFinite(flatHist.mean), true);
  assert.equal(flatHist.std, 0);
  assert.equal(flatHist.min, 7);
  assert.equal(flatHist.max, 7);
  assert.equal(flatHist.p1, 7);
  assert.equal(flatHist.p2, 7);
  assert.equal(flatHist.p98, 7);
  assert.equal(flatHist.p99, 7);

  // Periodic alternating >131k volume: reservoir sampling must not alias stride-2 populations
  const periodic = new Float32Array(200_000);
  for (let i = 0; i < periodic.length; i++) periodic[i] = i % 2 === 0 ? 10 : 20;
  const perHist = computeVolumeHistogram({ id: "v-per", img: periodic, hdr: { dims: [3, 100, 100, 20] } }, 0, undefined, 64);
  assert.ok(perHist);
  assert.equal(perHist.p1, 10);
  assert.equal(perHist.p2, 10);
  assert.equal(perHist.p98, 20);
  assert.equal(perHist.p99, 20);

  // Extreme outlier regression: 99 voxels at 1 and 1 outlier at 1e9 must NOT invent phantom p2/p98
  const outlier = new Float32Array(100).fill(1);
  outlier[99] = 1e9;
  const outHist = computeVolumeHistogram({ id: "v3", img: outlier, hdr: { dims: [3, 10, 10, 1] } }, 0, undefined, 64);
  assert.ok(outHist);
  assert.equal(outHist.p1, 1);
  assert.equal(outHist.p2, 1);
  assert.equal(outHist.p98, 1);
});

test("Wave AE Track 3: computeRegistrationQcMetrics handles equal-dim translations, LAS-vs-RAS native affines, and 4D frames", () => {
  const buildVol = (nx: number, ny: number, nz: number, shiftMm = 0, voxelMm = 2, translateAffX = 0, flipX = false) => {
    const img = new Float32Array(nx * ny * nz);
    const sx = flipX ? -voxelMm : voxelMm;
    const ox = (flipX ? (nx - 1) * voxelMm * 0.5 : -nx * voxelMm * 0.5) + translateAffX;
    const oy = -ny * voxelMm * 0.5;
    const oz = -nz * voxelMm * 0.5;
    let i = 0;
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++, i++) {
          const wx = ox + x * sx - shiftMm;
          const wy = oy + y * voxelMm;
          const wz = oz + z * voxelMm;
          // Asymmetric off-center ellipsoid so X-flip would break alignment if wrong affine were used
          const rMm2 = (wx - 4) ** 2 + (wy + 2) ** 2 + wz ** 2;
          img[i] = rMm2 <= 64 ? 60 + Math.abs(wx) * 2 + Math.abs(wy) + Math.abs(wz) : 0;
        }
      }
    }
    return {
      id: `v-${nx}-${shiftMm}-${translateAffX}-${flipX}`,
      img,
      // Intentionally set a misleading matRAS when flipX=true (simulating NiiVue's RAS-reoriented matRAS)
      // to verify computeRegistrationQcMetrics prefers native hdr.affine matching vol.img!
      matRAS: flipX
        ? new Float64Array([voxelMm, 0, 0, -nx * voxelMm * 0.5, 0, voxelMm, 0, oy, 0, 0, voxelMm, oz, 0, 0, 0, 1])
        : undefined,
      hdr: {
        dims: [3, nx, ny, nz],
        pixDims: [1, voxelMm, voxelMm, voxelMm],
        affine: [
          [sx, 0, 0, ox],
          [0, voxelMm, 0, oy],
          [0, 0, voxelMm, oz],
          [0, 0, 0, 1],
        ],
      },
    };
  };

  const base = buildVol(16, 16, 16, 0, 2);
  const same = buildVol(16, 16, 16, 0, 2);
  const shifted = buildVol(16, 16, 16, 8, 2);
  const coarse = buildVol(8, 8, 8, 0, 4);

  const mSame = computeRegistrationQcMetrics(base, same);
  assert.ok(mSame);
  assert.equal(mSame.gridMatched, true);
  assert.ok(mSame.nmi >= 1.95 && mSame.nmi <= 2.001, `expected identical NMI~2, got ${mSame.nmi}`);
  assert.equal(mSame.dice, 1);
  assert.equal(mSame.jaccard, 1);

  const mShifted = computeRegistrationQcMetrics(base, shifted);
  assert.ok(mShifted);
  assert.ok(mShifted.nmi < mSame.nmi);
  assert.ok(mShifted.dice < 0.8);

  const mResampled = computeRegistrationQcMetrics(base, coarse);
  assert.ok(mResampled);
  assert.equal(mResampled.gridMatched, false);
  assert.equal(mResampled.usedWorldAffine, true);
  assert.ok(mResampled.nmi >= 1 && mResampled.nmi <= 2);
  assert.ok(mResampled.dice > 0.5 && mResampled.dice <= 1);

  // Equal dimensions but translated 40 mm apart in affine -> MUST NOT take fast path or return Dice=1
  const disjointSameDims = {
    id: "disjoint-same-dims",
    img: new Float32Array(base.img),
    hdr: {
      dims: [3, 16, 16, 16],
      pixDims: [1, 2, 2, 2],
      affine: [
        [2, 0, 0, -16 + 40],
        [0, 2, 0, -16],
        [0, 0, 2, -16],
        [0, 0, 0, 1],
      ],
    },
  };
  const mDisjoint = computeRegistrationQcMetrics(base, disjointSameDims);
  assert.ok(mDisjoint === undefined || mDisjoint.dice < 0.05, `Disjoint 40mm scan should have ~0 Dice, got ${JSON.stringify(mDisjoint)}`);

  // Mixed orientation: LAS (flipX=true) 16^3 vs RAS (flipX=false) 32^3 of the SAME world-space object
  const lasVol = buildVol(16, 16, 16, 0, 2, 0, true);
  const rasFine = buildVol(32, 32, 32, 0, 1, 0, false);
  const mLasRas = computeRegistrationQcMetrics(lasVol, rasFine);
  assert.ok(mLasRas);
  assert.equal(mLasRas.usedWorldAffine, true);
  assert.ok(mLasRas.dice > 0.8, `Expected high Dice on aligned LAS vs RAS, got ${mLasRas.dice}`);
  assert.ok(mLasRas.nmi > 1.5, `Expected high NMI on aligned LAS vs RAS, got ${mLasRas.nmi}`);

  // 4D frames: frame 0 identical, frame 1 shifted -> frame 1 metrics must reflect frame 1!
  const img4d = new Float32Array(base.img.length * 2);
  img4d.set(base.img, 0);
  img4d.set(shifted.img, base.img.length);
  const vol4d = {
    id: "v4d",
    img: img4d,
    nFrame4D: 2,
    hdr: { dims: [4, 16, 16, 16, 2], pixDims: [1, 2, 2, 2, 1], affine: base.hdr.affine },
  };
  const mFrame0 = computeRegistrationQcMetrics(base, vol4d, { baseFrame4D: 0, overlayFrame4D: 0 });
  const mFrame1 = computeRegistrationQcMetrics(base, vol4d, { baseFrame4D: 0, overlayFrame4D: 1 });
  assert.ok(mFrame0 && mFrame1);
  assert.equal(mFrame0.dice, 1);
  assert.ok(mFrame1.dice < 0.8, `Expected frame 1 shifted Dice < 0.8, got ${mFrame1.dice}`);
});

test("Wave AE Track 3: surface overlay classifier & live-layer-identity bookmark pairing (embedded + workspace layers)", () => {
  assert.equal(isSurfaceOverlayFile("lh.thickness"), true);
  assert.equal(isSurfaceOverlayFile("lh.curv"), true);
  assert.equal(isSurfaceOverlayFile("stat.func.gii"), true);
  assert.equal(isSurfaceOverlayFile("map.dscalar.nii"), true);
  assert.equal(isSurfaceOverlayFile("brain.nii.gz"), false);

  const embeddedLayer = { colormap: "gray", opacity: 0.3, cal_min: 0, cal_max: 1 };
  const workspaceLayer = { colormap: "hot", opacity: 0.8, cal_min: 1.5, cal_max: 5.0 };
  const snapshot = buildSceneBookmarkSnapshot({
    volumes: [],
    meshes: [
      {
        id: "m0",
        opacity: 0.9,
        layers: [embeddedLayer, workspaceLayer],
      },
    ],
    volumeWorkspacePaths: new Map(),
    meshWorkspacePaths: new Map([["m0", "surf/lh.pial"]]),
    meshLayerWorkspacePaths: new Map<object, string>([[workspaceLayer, "surf/lh.thickness"]]),
    meshShaderNames: new Map([["m0", "Phong"]]),
    validColormaps: COLORMAPS,
    sliceType: "render",
    currentFrame4D: 0,
    totalFrames4D: 1,
  });
  assert.equal(snapshot.meshes?.length, 1);
  assert.equal(snapshot.meshes![0].layers?.length, 1);
  assert.equal(snapshot.meshes![0].layers![0].path, "surf/lh.thickness");

  const parsed = parseAndValidateSceneBookmark(JSON.stringify(snapshot));
  // Must preserve workspaceLayer's own colormap/opacity, NOT embeddedLayer's index-0 settings!
  assert.equal(parsed.meshes![0].layers![0].colormap, "hot");
  assert.equal(parsed.meshes![0].layers![0].opacity, 0.8);

  // Rejects traversal in mesh layer path
  assert.throws(
    () =>
      parseAndValidateSceneBookmark(
        JSON.stringify({
          schemaVersion: 1,
          sliceType: "render",
          volumes: [],
          meshes: [{ path: "surf/lh.pial", layers: [{ path: "../secret.curv" }] }],
        }),
      ),
    /traversal|invalid|path/i,
  );
});

// ============================================================================
// Track 4: Hosted Workshop Bundles (?bundle=) & Resumable Pipelines
// ============================================================================

test("Wave AE Track 4: validateHostedBundleUrl enforces HTTPS, credentials, GitHub rewrite, and trust allowlist", () => {
  assert.equal(
    rewriteHostedBundleUrl("https://github.com/neurodesk/workshop/blob/main/day1.neurodesk-session.zip"),
    "https://raw.githubusercontent.com/neurodesk/workshop/main/day1.neurodesk-session.zip",
  );

  const zenodo = validateHostedBundleUrl("https://zenodo.org/records/12345/files/workshop.neurodesk-session.zip");
  assert.equal(zenodo.trustedHost, true);
  assert.equal(zenodo.filename, "workshop.neurodesk-session.zip");

  const thirdParty = validateHostedBundleUrl("https://example.org/course/bundle.zip");
  assert.equal(thirdParty.trustedHost, false);

  // Malformed percent encoding does not throw URIError
  const weird = validateHostedBundleUrl("https://zenodo.org/files/bad%ZZname.zip");
  assert.equal(weird.filename, "bad_ZZname.zip");

  // Rejects non-HTTPS, credentials, and loopback when not allowed
  assert.throws(() => validateHostedBundleUrl("http://zenodo.org/a.zip"), /HTTPS/i);
  assert.throws(() => validateHostedBundleUrl("https://user:pass@zenodo.org/a.zip"), /credentials/i);
  assert.throws(() => validateHostedBundleUrl("http://127.0.0.1:8080/a.zip", { allowLoopback: false }), /HTTPS/i);
  assert.equal(validateHostedBundleUrl("http://127.0.0.1:8080/a.zip", { allowLoopback: true }).trustedHost, true);
});

test("Wave AE Track 4: fetchHostedSessionBundle enforces allowlist, redirects, byte cap, and ZIP magic", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  await ws.write("notes.md", new TextEncoder().encode("# Workshop\n"));
  const { zipBytes } = await exportSessionBundleZip(ws, { sourceView: "jupyter" });
  const zipBody = new Uint8Array(zipBytes);

  // Rejects untrusted host without opt-in
  await assert.rejects(
    () => fetchHostedSessionBundle("https://evil.example/bundle.zip", { fetchImpl: async () => new Response(zipBody) }),
    /allowlist/i,
  );

  const makeRespWithUrl = (body: BodyInit | null, finalUrl: string, redirected = true): Response => {
    const r = new Response(body, { status: 200 });
    Object.defineProperty(r, "url", { value: finalUrl });
    Object.defineProperty(r, "redirected", { value: redirected });
    return r;
  };

  // Canonical OSF redirect (osf.io -> files.us.osf.io) works in browsers with redirect: "follow"
  const osfOk = await fetchHostedSessionBundle("https://osf.io/abc12/download", {
    fetchImpl: async (_url, init) => {
      assert.equal(init?.redirect, "follow");
      return makeRespWithUrl(zipBody, "https://files.us.osf.io/v1/resources/abc12/providers/osfstorage/workshop.zip");
    },
  });
  assert.equal(osfOk.bytes.byteLength, zipBytes.byteLength);

  // Rejects redirect from trusted host to untrusted host
  await assert.rejects(
    () =>
      fetchHostedSessionBundle("https://zenodo.org/records/1/files/a.zip", {
        fetchImpl: async () => makeRespWithUrl(zipBody, "https://untrusted.example/a.zip"),
      }),
    /Redirected/i,
  );

  // Explicitly approved external host uses redirect: "manual" so Fetch never contacts unapproved hosts
  let extCalls = 0;
  await assert.rejects(
    () =>
      fetchHostedSessionBundle("https://host-a.example/a.zip", {
        allowUntrustedHost: true,
        fetchImpl: async (_url, init) => {
          extCalls += 1;
          assert.equal(init?.redirect, "manual");
          assert.equal(init?.referrerPolicy, "no-referrer");
          return new Response(null, { status: 302, headers: { Location: "https://host-b.example/b.zip" } });
        },
      }),
    /Redirected/i,
  );
  assert.equal(extCalls, 1, "External host redirect to host B must be rejected before contacting host B");

  await assert.rejects(
    () =>
      fetchHostedSessionBundle("https://host-a.example/a.zip", {
        allowUntrustedHost: true,
        fetchImpl: async () => new Response(null, { status: 302, headers: { Location: "https://zenodo.org/records/1/files/a.zip" } }),
      }),
    /Redirected/i,
  );

  // External host browser opaqueredirect is rejected immediately without following
  await assert.rejects(
    () =>
      fetchHostedSessionBundle("https://host-a.example/bounce.zip", {
        allowUntrustedHost: true,
        fetchImpl: async (_url, init) => {
          assert.equal(init?.redirect, "manual");
          const r = new Response(null, { status: 200 });
          Object.defineProperty(r, "type", { value: "opaqueredirect" });
          return r;
        },
      }),
    /cannot be verified before following/i,
  );

  // Rejects opaque/unverifiable redirects
  await assert.rejects(
    () =>
      fetchHostedSessionBundle("https://zenodo.org/records/1/files/opaque.zip", {
        fetchImpl: async () => {
          const r = new Response(null, { status: 200 });
          Object.defineProperty(r, "type", { value: "opaqueredirect" });
          return r;
        },
      }),
    /unverifiable/i,
  );
  await assert.rejects(
    () =>
      fetchHostedSessionBundle("https://zenodo.org/records/1/files/empty-url.zip", {
        fetchImpl: async () => makeRespWithUrl(zipBody, "", true),
      }),
    /unverifiable/i,
  );

  // Rejects non-ZIP payload
  await assert.rejects(
    () =>
      fetchHostedSessionBundle("https://zenodo.org/records/1/files/notazip.zip", {
        fetchImpl: async () => new Response("<html>not a zip</html>", { status: 200 }),
      }),
    /not a valid ZIP/i,
  );

  // Enforces streamed byte cap
  const big = new Uint8Array(4096);
  big[0] = 0x50;
  big[1] = 0x4b;
  big[2] = 0x03;
  big[3] = 0x04;
  await assert.rejects(
    () =>
      fetchHostedSessionBundle("https://zenodo.org/records/1/files/big.zip", {
        maxBytes: 1024,
        fetchImpl: async () => new Response(big, { status: 200 }),
      }),
    /limit/i,
  );

  // Succeeds on valid ZIP from trusted host
  const ok = await fetchHostedSessionBundle("https://zenodo.org/records/1/files/ok.neurodesk-session.zip", {
    fetchImpl: async () => new Response(zipBody, { status: 200 }),
  });
  assert.equal(ok.bytes.byteLength, zipBytes.byteLength);
});

test("Wave AE Track 4: computePipelineResumePlan identifies first failed/cancelled step after completed steps", () => {
  const makeStep = (stepId: string, status: CompiledStep["step"]["status"], outPath: string): CompiledStep =>
    ({
      step: { stepId, descriptorId: "bet", values: {}, bindings: {}, status },
      descriptor: {} as never,
      effectiveValues: {},
      argv: ["bet"],
      outputs: [{ id: "o", name: "out", path: outPath, kind: "nifti" }],
      errors: [],
    }) as CompiledStep;

  // Step 1 failed -> cannot resume (must run from Step 1)
  const p0 = computePipelineResumePlan([makeStep("s1", "error", "a.nii.gz"), makeStep("s2", "idle", "b.nii.gz")]);
  assert.equal(p0.canResume, false);

  // All done -> cannot resume
  const pAll = computePipelineResumePlan([makeStep("s1", "done", "a.nii.gz"), makeStep("s2", "done", "b.nii.gz")]);
  assert.equal(pAll.canResume, false);

  // Step 1 done, Step 2 error -> resumes at index 1 requiring Step 1's output
  const pResume = computePipelineResumePlan([
    makeStep("s1", "done", "/a.nii.gz"),
    makeStep("s2", "error", "b.nii.gz"),
    makeStep("s3", "idle", "c.nii.gz"),
  ]);
  assert.equal(pResume.canResume, true);
  assert.equal(pResume.startIndex, 1);
  assert.deepEqual(pResume.priorCompletedStepIds, ["s1"]);
  assert.deepEqual(pResume.requiredPriorOutputs, [{ path: "a.nii.gz", kind: "file" }]);
});

// ============================================================================
// Track 5: VS Code Native EEG Preview Parsers (EDF + BrainVision)
// ============================================================================

test("Wave AE Track 5: parseEdfBdfPreview & parseBrainVisionPreview decode channels, rates, and markers accurately", async () => {
  const edfBytes = makeSyntheticEdf(2, 100);
  const edf = parseEdfBdfPreview(edfBytes, "sub-01_task-rest_eeg.edf");
  assert.equal(edf.format, "EDF");
  assert.equal(edf.totalChannels, 2); // EDF Annotations skipped
  assert.equal(edf.sampleRateHz, 100);
  assert.equal(edf.durationSec, 2);
  assert.equal(edf.channels[0].label, "Fp1");
  assert.equal(edf.channels[1].label, "Fp2");
  // Constant +50 uV channel matches within 1 LSB (~0.02 uV)
  assert.ok(Math.abs(edf.channels[1].samples[10] - 50) < 0.1, `expected ~50 uV, got ${edf.channels[1].samples[10]}`);

  // BrainVision .vhdr + .eeg (2 channels, 250 Hz, 10 frames, INT_16, resolution 0.5 uV) + .vmrk
  const vhdrText = [
    "Brain Vision Data Exchange Header File Version 1.0",
    "[Common Infos]",
    "DataFile=demo.eeg",
    "MarkerFile=demo.vmrk",
    "DataFormat=BINARY",
    "DataOrientation=MULTIPLEXED",
    "NumberOfChannels=2",
    "SamplingInterval=4000",
    "[Binary Infos]",
    "BinaryFormat=INT_16",
    "[Channel Infos]",
    "Ch1=Cz,,0.5,uV",
    "Ch2=Pz,,0.5,uV",
  ].join("\n");
  const eegRaw = new Uint8Array(10 * 2 * 2);
  const dv = new DataView(eegRaw.buffer);
  for (let f = 0; f < 10; f++) {
    dv.setInt16(f * 4, 20 * f, true); // Cz -> 10 * f uV
    dv.setInt16(f * 4 + 2, -100, true); // Pz -> -50 uV
  }
  const vmrkText = "[Marker Infos]\nMk1=Stimulus,S  1,5,1,0\n";

  const bv = await parseBrainVisionPreview(
    new TextEncoder().encode(vhdrText),
    "demo.vhdr",
    async (sibling) => {
      if (sibling === "demo.eeg") return eegRaw;
      if (sibling === "demo.vmrk") return new TextEncoder().encode(vmrkText);
      return undefined;
    },
  );
  assert.equal(bv.format, "BrainVision");
  assert.equal(bv.sampleRateHz, 250);
  assert.equal(bv.totalChannels, 2);
  assert.equal(bv.channels[0].label, "Cz");
  assert.equal(bv.channels[0].samples[3], 30);
  assert.equal(bv.channels[1].samples[0], -50);
  assert.equal(bv.markers.length, 1);
  assert.equal(bv.markers[0].label, "S  1");
  assert.ok(Math.abs(bv.markers[0].onsetSec - 4 / 250) < 1e-6);

  // BrainVision INT_32 & UINT_32 exact 64-bit precision decoding (>2^24 values stay distinct in Float64Array)
  const vhdr32 = [
    "[Common Infos]",
    "DataFile=i32.eeg",
    "DataOrientation=MULTIPLEXED",
    "NumberOfChannels=1",
    "SamplingInterval=10000",
    "[Binary Infos]",
    "BinaryFormat=INT_32",
    "[Channel Infos]",
    "Ch1=Oz,,1,uV",
  ].join("\n");
  const i32Raw = new Uint8Array(8);
  const i32Dv = new DataView(i32Raw.buffer);
  i32Dv.setInt32(0, 1_000_000_001, true);
  i32Dv.setInt32(4, -1_000_000_002, true);
  const bv32 = await parseBrainVisionPreview(
    new TextEncoder().encode(vhdr32),
    "i32.vhdr",
    async (s) => (s === "i32.eeg" ? i32Raw : undefined),
  );
  assert.equal(bv32.channels[0].samples.length, 2);
  assert.equal(bv32.channels[0].samples[0], 1_000_000_001);
  assert.equal(bv32.channels[0].samples[1], -1_000_000_002);

  const u32Raw = new Uint8Array(8);
  const u32Dv = new DataView(u32Raw.buffer);
  u32Dv.setUint32(0, 3_000_000_001, true);
  u32Dv.setUint32(4, 3_000_000_002, true);
  const bvU32 = await parseBrainVisionPreview(
    new TextEncoder().encode(vhdr32.replace("INT_32", "UINT_32")),
    "u32.vhdr",
    async (s) => (s === "i32.eeg" ? u32Raw : undefined),
  );
  assert.equal(bvU32.channels[0].samples[0], 3_000_000_001);
  assert.equal(bvU32.channels[0].samples[1], 3_000_000_002);

  // Unsupported BrainVision format rejected cleanly without garbage traces
  const bvBad = await parseBrainVisionPreview(
    new TextEncoder().encode(vhdr32.replace("INT_32", "IEEE_FLOAT_64")),
    "f64.vhdr",
    async () => i32Raw,
  );
  assert.equal(bvBad.channels.length, 0);
  assert.ok(bvBad.notes.some((n) => /Unsupported BrainVision BinaryFormat/i.test(n)));

  // Discontinuous EDF+D does NOT flatten gaps onto a continuous timeline
  const edfD = new Uint8Array(edfBytes);
  const tag = "EDF+D";
  for (let i = 0; i < tag.length; i++) edfD[192 + i] = tag.charCodeAt(i);
  const parsedD = parseEdfBdfPreview(edfD, "discontinuous.edf");
  assert.equal(parsedD.channels.length, 0);
  assert.ok(parsedD.notes.some((n) => /Discontinuous EDF\+D/i.test(n)));
});
