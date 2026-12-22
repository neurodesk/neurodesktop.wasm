/**
 * Lazy-loaded Boutiques tool execution engine extracted from `src/jupyter/main.ts`.
 *
 * Handles:
 *  - Per-run private UUID staging under `workspace.memory` for atomic BIDS batch commits
 *  - Busy-path tracking (preventing concurrent targeted delete of active inputs/outputs)
 *  - Zero-VM WebAssembly fast paths (`niimath`, `dcm2niix`)
 *  - Containerized arm64 execution with pre/post output snapshotting & abort support
 */

import type { BridgeToolRunResult, WorkspaceStat } from "../../jupyter/src/bridge.ts";
import type { Workspace } from "../app/files.ts";
import type { Values } from "../container/descriptor.ts";
import type { ContainerRuntime } from "../container/runtime.ts";

export interface LoadedToolRuntime {
  TOOL_DESCRIPTORS: typeof import("../tools/registry.ts").TOOL_DESCRIPTORS;
  findToolDescriptor: typeof import("../tools/registry.ts").findToolDescriptor;
  buildArgv: typeof import("../container/descriptor.ts").buildArgv;
  resolveOutputs: typeof import("../container/descriptor.ts").resolveOutputs;
}

export interface ToolRunnerDeps {
  workspace: Workspace;
  loadToolRuntime: () => Promise<LoadedToolRuntime>;
  normalizePath: (path: string) => string;
  ensureParentDirs: (wsPath: string) => Promise<void>;
  stableDirMtime: (path: string, mtimeMs?: number) => number;
  trackBusyPath: (rawPath: string) => () => void;
  statPath: (path: string) => Promise<WorkspaceStat>;
  resolveBuild: (requested?: string) => Promise<string>;
  ensureRuntime: () => Promise<ContainerRuntime>;
}

export async function executeToolDescriptor(
  deps: ToolRunnerDeps,
  idOrName: string,
  values: Values,
  onOutput?: (text: string) => void,
  registerCancel?: (cancel: () => void) => void,
  options?: { stageOutputs?: boolean },
): Promise<BridgeToolRunResult> {
  const {
    workspace,
    loadToolRuntime,
    normalizePath,
    ensureParentDirs,
    stableDirMtime,
    trackBusyPath,
    statPath,
    resolveBuild,
    ensureRuntime,
  } = deps;

  const rt = await loadToolRuntime();
  const descriptor = rt.findToolDescriptor(idOrName);
  if (!descriptor) throw new Error(`Unknown tool descriptor "${idOrName}".`);
  const argv = rt.buildArgv(descriptor, values);
  const declared = rt.resolveOutputs(descriptor, values);
  const nonStdoutDeclared = declared.filter((o) => o.kind !== "stdout" && Boolean(o.path));
  const hasStdoutOutput = descriptor["output-files"].some((o) => o.kind === "stdout");
  const hasUnconditionalFileOutput = descriptor["output-files"].some((o) => o.kind !== "stdout" && !o.when);
  if (
    options?.stageOutputs &&
    nonStdoutDeclared.length === 0 &&
    (hasUnconditionalFileOutput || !hasStdoutOutput)
  ) {
    throw new Error(`Refusing to run unstaged batch step "${descriptor.name}" without a declared output path.`);
  }
  const wantStaging = Boolean(options?.stageOutputs) && nonStdoutDeclared.length > 0;
  const emit = (text: string) => {
    try { onOutput?.(text); } catch {}
  };
  const controller = new AbortController();
  try { registerCancel?.(() => controller.abort()); } catch {}

  // When `stageOutputs` is enabled (BIDS batch runs), execute the tool (both WASM and
  // Linux container paths) writing strictly into a private per-run UUID directory under
  // `workspace.memory`, and commit atomically via `workspace.commitStagedMemoryFiles()`
  // ONLY on full success (exitCode === 0, not aborted, all declared outputs present).
  // Final destination paths are NEVER touched on failure, cancellation, or error, and
  // concurrent guest/host writers on other paths can never be misattributed or deleted.
  let stagePrefix: string | undefined;
  let stageOutPrefix: string | undefined;
  let runArgv = argv;
  let runDeclared = declared;
  if (wantStaging) {
    for (const out of nonStdoutDeclared) {
      const clean = normalizePath(out.path);
      const top = clean.split("/")[0];
      if (!top || workspace.folders.has(top)) {
        throw new Error(`Refusing to write batch output into mounted host folder "/data/${top}".`);
      }
    }
    const nonce = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    stagePrefix = `.neurodesk-stage-${nonce}`;
    stageOutPrefix = `${stagePrefix}/out`;
    const stagedValues: Values = { ...values };
    for (const inp of descriptor.inputs) {
      if (!inp.output) continue;
      const raw = values[inp.id];
      if (typeof raw === "string" && raw.trim()) {
        stagedValues[inp.id] = `${stageOutPrefix}/${normalizePath(raw)}`;
      }
    }
    runArgv = rt.buildArgv(descriptor, stagedValues);
    runDeclared = rt.resolveOutputs(descriptor, stagedValues);
    const stageSlash = `${stageOutPrefix}/`;
    for (const out of runDeclared) {
      if (out.kind === "stdout" || !out.path) continue;
      const cleanStaged = normalizePath(out.path);
      if (!cleanStaged.startsWith(stageSlash)) {
        throw new Error(`Staged output "${cleanStaged}" escaped per-run staging directory.`);
      }
    }
  }

  const touchCommittedParents = (committed: string[]) => {
    const nowMs = Date.now();
    for (const outPath of committed) {
      const segs = outPath.split("/").slice(0, -1);
      let cur = "";
      for (const seg of segs) {
        cur = cur ? `${cur}/${seg}` : seg;
        stableDirMtime(cur, nowMs);
      }
    }
  };

  const collectStagedDirFiles = (stagedDir: string, finalDir: string, into: Map<string, Uint8Array>): number => {
    let count = 0;
    const walk = (memDir: string, relPrefix: string) => {
      for (const entry of workspace.memory.readdir(memDir)) {
        if (entry.name === "." || entry.name === "..") continue;
        const childMem = `${memDir}/${entry.name}`;
        const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.type === "dir") {
          walk(childMem, childRel);
        } else if (entry.type === "file") {
          into.set(`${finalDir}/${childRel}`, workspace.memory.readFile(childMem));
          count++;
        }
      }
    };
    walk(`/${stagedDir}`, "");
    return count;
  };

  const busyReleases: (() => void)[] = [];
  for (const inp of descriptor.inputs) {
    if (inp.type !== "File") continue;
    const raw = values[inp.id];
    if (typeof raw === "string" && raw.trim()) {
      busyReleases.push(trackBusyPath(normalizePath(raw.trim())));
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.trim()) {
          busyReleases.push(trackBusyPath(normalizePath(item.trim())));
        }
      }
    }
  }
  for (const out of nonStdoutDeclared) {
    if (out.path) busyReleases.push(trackBusyPath(normalizePath(out.path.trim())));
  }

  try {
    if (stagePrefix && stageOutPrefix) {
      workspace.memory.mkdirp(`/${stageOutPrefix}`);
      workspace.memory.writeFile(
        `/${stagePrefix}/.neurodesk-stage-owner.json`,
        JSON.stringify({
          neurodeskBatchStage: 1,
          nonce: stagePrefix.slice(".neurodesk-stage-".length),
        }),
      );
      for (const out of runDeclared) {
        if (out.kind === "stdout" || !out.path) continue;
        const cleanStaged = normalizePath(out.path);
        if (out.kind === "dir") {
          workspace.memory.mkdirp(`/${cleanStaged}`);
        } else {
          const slash = cleanStaged.lastIndexOf("/");
          if (slash > 0) workspace.memory.mkdirp(`/${cleanStaged.slice(0, slash)}`);
        }
      }
    }

    const raceAbort = <T>(promise: Promise<T>): Promise<T> => {
      if (controller.signal.aborted) {
        // Attach a no-op rejection handler so an already-started promise cannot surface as unhandled.
        void promise.catch(() => {});
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        controller.signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (v) => { controller.signal.removeEventListener("abort", onAbort); resolve(v); },
          (e) => { controller.signal.removeEventListener("abort", onAbort); reject(e); },
        );
      });
    };

    const abortedResult = (viaWasm: boolean, source: "wasm" | "cvmfs" | "stream" | "saved" | "local", build?: string): BridgeToolRunResult => ({
      exitCode: 130,
      argv,
      outputs: [],
      resolvedOutputs: declared,
      viaWasm,
      build,
      source,
      aborted: true,
    });

    type PreSnap = { exists: boolean; dir: boolean; symlink: boolean; size: number; mtimeMs: number; children?: Map<string, string> };
    const snapDirFiles = async (dirPath: string): Promise<Map<string, string>> => {
      const files = new Map<string, string>();
      const walk = async (cur: string, depth: number) => {
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
        let entries;
        try {
          entries = await raceAbort(workspace.list(cur));
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
            throw err;
          }
          return;
        }
        for (const e of entries) {
          if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
          if (e.dir) {
            if (depth < 4) await walk(e.path, depth + 1);
          } else if (!e.symlink) {
            files.set(e.path, `${e.size ?? 0}:${e.mtimeMs ?? 0}`);
          }
        }
      };
      await walk(dirPath, 0);
      return files;
    };

    const captureOutputSnaps = async (): Promise<Map<string, PreSnap>> => {
      const snaps = new Map<string, PreSnap>();
      for (const out of declared) {
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (out.kind === "stdout" || !out.path) continue;
        const clean = normalizePath(out.path);
        try {
          const st = await raceAbort(statPath(clean));
          snaps.set(clean, {
            exists: true,
            dir: st.dir,
            symlink: Boolean(st.symlink),
            size: st.size,
            mtimeMs: st.mtimeMs,
            children: st.dir ? await snapDirFiles(clean) : undefined,
          });
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
            throw err;
          }
          snaps.set(clean, { exists: false, dir: false, symlink: false, size: 0, mtimeMs: 0 });
        }
      }
      return snaps;
    };

    if (controller.signal.aborted) {
      return abortedResult(false, "cvmfs");
    }

    // Prefer in-browser WebAssembly fast path (niimath, dcm2niix) with zero Linux VM boot.
    const { wasmTools } = await import("../container/wasm.ts");
    const wasmTool = wasmTools.find((t) => t.commands.includes(runArgv[0]));
    if (wasmTool) {
      // Ensure validated workspace output directory exists for dcm2niix before running WASM.
      if (!stagePrefix && runArgv[0] === "dcm2niix") {
        const oIdx = runArgv.indexOf("-o");
        const outDir = oIdx >= 0 ? runArgv[oIdx + 1] : undefined;
        if (outDir) {
          const clean = normalizePath(outDir);
          if (!clean || outDir.startsWith("/") || clean.split("/").some((p) => p === "." || p === "..")) {
            throw new Error("dcm2niix output directory must be a relative path inside /data.");
          }
          if (!(await workspace.exists(clean))) {
            await ensureParentDirs(`${clean}/_`);
            await workspace.mkdir(clean);
            stableDirMtime(clean, Date.now());
          }
        }
      }
      if (controller.signal.aborted) {
        return abortedResult(true, "wasm");
      }
      let wasmResult;
      try {
        wasmResult = await raceAbort(wasmTool.run({
          args: runArgv.slice(1),
          cwd: "/data",
          files: workspace,
          stdout: async (text) => emit(text),
          stderr: async (text) => emit(text),
          signal: controller.signal,
        }));
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          return abortedResult(true, "wasm");
        }
        throw err;
      }
      if (controller.signal.aborted) {
        return abortedResult(true, "wasm");
      }
      if (wasmResult) {
        if (stageOutPrefix) {
          if (wasmResult.exitCode !== 0 || controller.signal.aborted) {
            return {
              exitCode: wasmResult.exitCode,
              argv,
              outputs: [],
              resolvedOutputs: declared,
              viaWasm: true,
              source: "wasm",
              aborted: controller.signal.aborted,
            };
          }
          const stageSlash = `${stageOutPrefix}/`;
          const finalFiles = new Map<string, Uint8Array>();
          for (const [outPath, bytes] of wasmResult.outputs) {
            const cleanStaged = normalizePath(outPath);
            if (!cleanStaged.startsWith(stageSlash)) continue;
            finalFiles.set(cleanStaged.slice(stageSlash.length), bytes);
          }
          const missingDeclared = declared.some((out) => {
            if (out.kind === "stdout" || !out.path) return false;
            const clean = normalizePath(out.path);
            if (out.kind === "dir") {
              const prefix = `${clean}/`;
              return ![...finalFiles.keys()].some((k) => k.startsWith(prefix));
            }
            return !finalFiles.has(clean);
          });
          if (missingDeclared) {
            return {
              exitCode: wasmResult.exitCode,
              argv,
              outputs: [],
              resolvedOutputs: declared,
              viaWasm: true,
              source: "wasm",
              aborted: false,
            };
          }
          const outputs = workspace.commitStagedMemoryFiles(finalFiles);
          touchCommittedParents(outputs);
          const writtenSet = new Set<string>(outputs);
          for (const out of declared) {
            if (out.kind === "dir" && out.path) {
              const clean = normalizePath(out.path);
              const prefix = `${clean}/`;
              if ([...writtenSet].some((p) => p.startsWith(prefix)) && !outputs.includes(clean)) {
                outputs.push(clean);
              }
            }
          }
          return {
            exitCode: wasmResult.exitCode,
            argv,
            outputs,
            resolvedOutputs: declared,
            viaWasm: true,
            source: "wasm",
            aborted: false,
          };
        }
        const writtenSet = new Set<string>();
        const outputs: string[] = [];
        for (const [outPath, bytes] of wasmResult.outputs) {
          const clean = normalizePath(outPath);
          await ensureParentDirs(clean);
          await workspace.write(clean, bytes);
          writtenSet.add(clean);
          outputs.push(clean);
        }
        // Include declared output directories that actually received newly written files.
        for (const out of declared) {
          if (out.kind === "dir" && out.path) {
            const clean = normalizePath(out.path);
            const prefix = `${clean}/`;
            if ([...writtenSet].some((p) => p.startsWith(prefix)) && !outputs.includes(clean)) {
              outputs.push(clean);
            }
          }
        }
        return {
          exitCode: wasmResult.exitCode,
          argv,
          outputs,
          resolvedOutputs: declared,
          viaWasm: true,
          source: "wasm",
          aborted: controller.signal.aborted,
        };
      }
    }

    let build: string;
    let run: ContainerRuntime;
    try {
      build = await raceAbort(resolveBuild(descriptor["container-image"].image));
      run = await raceAbort(ensureRuntime());
      // Prepare the container root before snapshotting so concurrent writes during VM/CVMFS
      // boot cannot be mistakenly credited to the command's own execution.
      await raceAbort(run.prepare(build));
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return abortedResult(false, "cvmfs");
      }
      throw err;
    }

    // Ensure validated workspace output directory exists for dcm2niix container fallback.
    if (!stagePrefix && runArgv[0] === "dcm2niix") {
      const oIdx = runArgv.indexOf("-o");
      const outDir = oIdx >= 0 ? runArgv[oIdx + 1] : undefined;
      if (outDir) {
        const clean = normalizePath(outDir);
        if (!clean || outDir.startsWith("/") || clean.split("/").some((p) => p === "." || p === "..")) {
          throw new Error("dcm2niix output directory must be a relative path inside /data.");
        }
        if (!(await workspace.exists(clean))) {
          await ensureParentDirs(`${clean}/_`);
          await workspace.mkdir(clean);
          stableDirMtime(clean, Date.now());
        }
      }
    }

    if (controller.signal.aborted) {
      return abortedResult(false, run.source(build) ?? "cvmfs", build);
    }

    let preSnaps: Map<string, PreSnap> = new Map();
    if (!stagePrefix) {
      try {
        preSnaps = await raceAbort(captureOutputSnaps());
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          return abortedResult(false, run.source(build) ?? "cvmfs", build);
        }
        throw err;
      }
      if (controller.signal.aborted) {
        return abortedResult(false, run.source(build) ?? "cvmfs", build);
      }
    }

    emit(`Running in container ${build}: ${argv.join(" ")}\n`);
    const result = await run.runStreaming(build, runArgv, {
      signal: controller.signal,
      onStdout: emit,
      onStderr: emit,
    });

    if (result.aborted || controller.signal.aborted) {
      return abortedResult(false, run.source(build) ?? "cvmfs", build);
    }

    if (stageOutPrefix) {
      if (result.exitCode !== 0) {
        return {
          exitCode: result.exitCode ?? 1,
          argv,
          outputs: [],
          resolvedOutputs: declared,
          viaWasm: false,
          build,
          source: run.source(build) ?? "cvmfs",
          aborted: false,
        };
      }
      const stageSlash = `${stageOutPrefix}/`;
      const finalFiles = new Map<string, Uint8Array>();
      let allPresent = true;
      for (const out of runDeclared) {
        if (out.kind === "stdout" || !out.path) continue;
        const cleanStaged = normalizePath(out.path);
        const finalClean = cleanStaged.slice(stageSlash.length);
        const st = workspace.memory.stat(`/${cleanStaged}`);
        if (out.kind === "dir") {
          if (!st || st.type !== "dir") {
            allPresent = false;
            break;
          }
          const dirCount = collectStagedDirFiles(cleanStaged, finalClean, finalFiles);
          if (dirCount === 0) {
            allPresent = false;
            break;
          }
        } else {
          if (!st || st.type !== "file") {
            allPresent = false;
            break;
          }
          finalFiles.set(finalClean, workspace.memory.readFile(`/${cleanStaged}`));
        }
      }
      if (!allPresent || controller.signal.aborted) {
        return {
          exitCode: result.exitCode ?? 0,
          argv,
          outputs: [],
          resolvedOutputs: declared,
          viaWasm: false,
          build,
          source: run.source(build) ?? "cvmfs",
          aborted: controller.signal.aborted,
        };
      }
      const committed = workspace.commitStagedMemoryFiles(finalFiles);
      touchCommittedParents(committed);
      const writtenSet = new Set<string>(committed);
      for (const out of declared) {
        if (out.kind === "dir" && out.path) {
          const clean = normalizePath(out.path);
          const prefix = `${clean}/`;
          if ([...writtenSet].some((p) => p.startsWith(prefix)) && !committed.includes(clean)) {
            committed.push(clean);
          }
        }
      }
      return {
        exitCode: 0,
        argv,
        outputs: committed,
        resolvedOutputs: declared,
        viaWasm: false,
        build,
        source: run.source(build) ?? "cvmfs",
        aborted: false,
      };
    }

    // Verify declared outputs were actually produced or updated during THIS run (rejecting
    // stale pre-existing files, symlinks, wrong entry kinds, and empty pre-created directories).
    const verifiedOutputs: string[] = [];
    if (result.exitCode === 0) {
      for (const out of declared) {
        if (controller.signal.aborted) {
          return abortedResult(false, run.source(build) ?? "cvmfs", build);
        }
        if (out.kind === "stdout" || !out.path) continue;
        const clean = normalizePath(out.path);
        const pre = preSnaps.get(clean);
        try {
          const st = await raceAbort(statPath(clean));
          if (out.kind === "dir") {
            if (!st.dir || st.symlink) continue;
            const postChildren = await raceAbort(snapDirFiles(clean));
            const prevChildren = pre?.children ?? new Map<string, string>();
            let producedAny = false;
            for (const [childPath, sig] of postChildren) {
              if (prevChildren.get(childPath) !== sig) {
                producedAny = true;
                break;
              }
            }
            if (producedAny) verifiedOutputs.push(clean);
          } else {
            if (st.dir || st.symlink) continue;
            const changed = !pre?.exists || pre.dir || pre.symlink || st.size !== pre.size || st.mtimeMs !== pre.mtimeMs;
            if (changed) verifiedOutputs.push(clean);
          }
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
            return abortedResult(false, run.source(build) ?? "cvmfs", build);
          }
        }
      }
    }
    if (controller.signal.aborted) {
      return abortedResult(false, run.source(build) ?? "cvmfs", build);
    }
    return {
      exitCode: result.exitCode ?? 1,
      argv,
      outputs: verifiedOutputs,
      resolvedOutputs: declared,
      viaWasm: false,
      build,
      source: run.source(build) ?? "cvmfs",
      aborted: false,
    };
  } finally {
    for (const rel of busyReleases) rel();
    if (stagePrefix) {
      try {
        workspace.memory.rm(`/${stagePrefix}`, { recursive: true, force: true });
      } catch {}
    }
  }
}
