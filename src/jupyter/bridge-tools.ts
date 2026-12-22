import type {
  BridgeResolvedOutput,
  BridgeToolDescriptor,
  BridgeToolRunResult,
  BridgeTutorial,
  WorkspaceStat,
} from "../../jupyter/src/bridge.ts";
import type { Workspace } from "../app/files.ts";
import type { Values } from "../container/descriptor.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import type { LoadedToolRuntime } from "./tool-runner.ts";
import { installTutorialNotebook, TUTORIALS } from "./tutorials.ts";

export interface JupyterToolsSliceDeps {
  workspace: Workspace;
  normalizePath: (path: string) => string;
  ensureParentDirs: (wsPath: string) => Promise<void>;
  stableDirMtime: (path: string, mtimeMs?: number) => number;
  trackBusyPath: (path: string) => () => void;
  statPath: (path: string) => Promise<WorkspaceStat>;
  resolveBuild: (requested?: string) => Promise<string>;
  ensureRuntime: () => Promise<ContainerRuntime>;
}

/**
 * Tool descriptor registry, tool execution, tutorials, and share-URL slice of `NeurodeskBridge`.
 * Preserves synchronous `toolDescriptors()`, `buildToolArgv()`, `resolveToolOutputs()`, and `tutorials()`.
 */
export function createJupyterToolsSlice(deps: JupyterToolsSliceDeps) {
  let loadedToolRuntime: LoadedToolRuntime | undefined;
  let toolRuntimePromise: Promise<LoadedToolRuntime> | undefined;

  async function loadToolRuntime(): Promise<LoadedToolRuntime> {
    if (loadedToolRuntime) return loadedToolRuntime;
    if (!toolRuntimePromise) {
      toolRuntimePromise = Promise.all([
        import("../tools/registry.ts"),
        import("../container/descriptor.ts"),
      ])
        .then(([reg, desc]) => {
          loadedToolRuntime = {
            TOOL_DESCRIPTORS: reg.TOOL_DESCRIPTORS,
            findToolDescriptor: reg.findToolDescriptor,
            buildArgv: desc.buildArgv,
            resolveOutputs: desc.resolveOutputs,
          };
          return loadedToolRuntime;
        })
        .catch((err) => {
          toolRuntimePromise = undefined;
          throw err;
        });
    }
    return toolRuntimePromise;
  }

  function requireLoadedToolRuntime(): LoadedToolRuntime {
    if (!loadedToolRuntime) {
      throw new Error("Tool descriptor registry is not loaded yet; await bridge.loadToolDescriptors() first.");
    }
    return loadedToolRuntime;
  }

  return {
    async loadToolDescriptors(): Promise<BridgeToolDescriptor[]> {
      const rt = await loadToolRuntime();
      return rt.TOOL_DESCRIPTORS.map((d) => structuredClone(d) as BridgeToolDescriptor);
    },

    toolDescriptors(): BridgeToolDescriptor[] {
      const rt = requireLoadedToolRuntime();
      return rt.TOOL_DESCRIPTORS.map((d) => structuredClone(d) as BridgeToolDescriptor);
    },

    buildToolArgv(idOrName: string, values: Values): string[] {
      const rt = requireLoadedToolRuntime();
      const descriptor = rt.findToolDescriptor(idOrName);
      if (!descriptor) throw new Error(`Unknown tool descriptor "${idOrName}".`);
      return rt.buildArgv(descriptor, values);
    },

    resolveToolOutputs(idOrName: string, values: Values): BridgeResolvedOutput[] {
      const rt = requireLoadedToolRuntime();
      const descriptor = rt.findToolDescriptor(idOrName);
      if (!descriptor) throw new Error(`Unknown tool descriptor "${idOrName}".`);
      return rt.resolveOutputs(descriptor, values);
    },

    async runToolDescriptor(
      idOrName: string,
      values: Values,
      onOutput?: (text: string) => void,
      registerCancel?: (cancel: () => void) => void,
      options?: { stageOutputs?: boolean },
    ): Promise<BridgeToolRunResult> {
      const { executeToolDescriptor } = await import("./tool-runner.ts");
      return executeToolDescriptor(
        {
          workspace: deps.workspace,
          loadToolRuntime,
          normalizePath: deps.normalizePath,
          ensureParentDirs: deps.ensureParentDirs,
          stableDirMtime: deps.stableDirMtime,
          trackBusyPath: deps.trackBusyPath,
          statPath: deps.statPath,
          resolveBuild: deps.resolveBuild,
          ensureRuntime: deps.ensureRuntime,
        },
        idOrName,
        values,
        onOutput,
        registerCancel,
        options,
      );
    },

    tutorials(): BridgeTutorial[] {
      return TUTORIALS.map((t) => ({ ...t }));
    },

    installTutorial(id: string): Promise<string> {
      return installTutorialNotebook(deps.workspace, id);
    },

    shareUrl(params: {
      container?: string;
      notebook?: string;
      data?: string;
      repo?: string;
      pipeline?: string;
      pipelineFragment?: string;
    }): string {
      const url = new URL("./jupyter.html", location.href);
      url.search = "";
      url.hash = "";
      if (params.container?.trim()) url.searchParams.set("container", params.container.trim());
      if (params.notebook?.trim()) url.searchParams.set("notebook", params.notebook.trim());
      if (params.data?.trim()) url.searchParams.set("data", params.data.trim());
      if (params.repo?.trim()) url.searchParams.set("repo", params.repo.trim());
      if (params.pipeline?.trim()) url.searchParams.set("pipeline", params.pipeline.trim());
      if (params.pipelineFragment?.trim()) url.hash = `pipeline=${params.pipelineFragment.trim()}`;
      return url.href;
    },
  };
}
