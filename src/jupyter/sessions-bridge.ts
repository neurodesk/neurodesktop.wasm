import type { Pty } from "unkernel";
import type { PythonKernel } from "../container/kernel.ts";
import type { ModuleSystem } from "../container/modules.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import type {
  BridgeExecuteOptions,
  BridgeKernelHandle,
  BridgeTerminalHandle,
} from "../../jupyter/src/bridge.ts";

export interface SessionsBridgeDeps {
  ensureRuntime: (expectedStopCount?: number) => Promise<ContainerRuntime>;
  getCurrentRuntime: () => ContainerRuntime | undefined;
  getModuleSystem: (run: ContainerRuntime) => Promise<ModuleSystem>;
  normalizePath: (path: string) => string;
  activeKernels: Set<PythonKernel>;
  activeTerminals: Set<Pty>;
  /** Optional seam for unit tests to inject PythonKernel and prelude builder. */
  loadKernelModules?: (build: string) => Promise<{
    PythonKernel: Pick<typeof PythonKernel, "start">;
    prelude: string;
  }>;
}

/**
 * Factory for the JupyterLite bridge's container kernel and terminal lifecycle methods.
 * Extracted from `src/jupyter/main.ts` to keep the host shell modular while preserving
 * lazy dynamic imports of `kernel.ts` and `runtime-host.ts`.
 */
export function createSessionsBridge(deps: SessionsBridgeDeps) {
  return {
    async startKernel(build: string, cwd: string, expectedStopCount?: number): Promise<BridgeKernelHandle> {
      const run = await deps.ensureRuntime(expectedStopCount);
      if (deps.getCurrentRuntime() !== run) {
        throw new Error("Container runtime was stopped during kernel startup.");
      }
      const modules = await deps.getModuleSystem(run).catch((error) => {
        console.warn(`[neurodesk] Could not pre-bind /run/modules into ${build}:`, error);
        return undefined;
      });
      if (deps.getCurrentRuntime() !== run) {
        throw new Error("Container runtime was stopped during kernel startup.");
      }
      if (modules) {
        try {
          await modules.bindForCaller(build);
        } catch (error) {
          console.warn(`[neurodesk] Could not pre-bind /run/modules into ${build}:`, error);
        }
      }
      if (deps.getCurrentRuntime() !== run) {
        throw new Error("Container runtime was stopped during kernel startup.");
      }
      const { PythonKernel, prelude } = deps.loadKernelModules
        ? await deps.loadKernelModules(build)
        : await Promise.all([
            import("../container/kernel.ts"),
            import("./runtime-host.ts").then(({ buildKernelPrelude }) => buildKernelPrelude(build)),
          ]).then(([{ PythonKernel: PK }, p]) => ({ PythonKernel: PK, prelude: p }));
      if (deps.getCurrentRuntime() !== run) {
        throw new Error("Container runtime was stopped during kernel startup.");
      }
      const kernel = await PythonKernel.start(run, build, {
        cwd: deps.normalizePath(cwd),
        prelude,
      });
      if (deps.getCurrentRuntime() !== run) {
        try {
          kernel.shutdown();
        } catch {}
        throw new Error("Container runtime was stopped during kernel startup.");
      }
      deps.activeKernels.add(kernel);
      kernel.onState((state) => {
        if (state === "dead") deps.activeKernels.delete(kernel);
      });
      return {
        build: kernel.build,
        python: kernel.python,
        ipython: kernel.ipython,
        isDead() {
          return kernel.state === "dead";
        },
        execute(code: string, onMessage, options?: BridgeExecuteOptions) {
          return kernel.execute(
            code,
            (msg) => {
              if (msg.type === "done") return;
              onMessage(msg);
            },
            options
              ? {
                  allowStdin: options.allowStdin,
                  onInputRequest: options.onInputRequest
                    ? (req) => options.onInputRequest!({
                        requestId: req.requestId,
                        prompt: req.prompt,
                        password: req.password,
                      })
                    : undefined,
                }
              : undefined,
          );
        },
        sendInputReply(requestId: string, value: string, options?: { cancelled?: boolean; eof?: boolean }) {
          return kernel.sendInputReply(requestId, value, options);
        },
        async complete(code, cursorPos) {
          const reply = await kernel.complete(code, cursorPos);
          return {
            matches: reply.matches,
            cursorStart: reply.cursor_start,
            cursorEnd: reply.cursor_end,
          };
        },
        inspect(code, cursorPos, detailLevel = 0) {
          return kernel.inspect(code, cursorPos, detailLevel);
        },
        interrupt() {
          kernel.interrupt();
        },
        shutdown() {
          deps.activeKernels.delete(kernel);
          kernel.shutdown();
        },
      };
    },

    async startTerminal(
      cols: number,
      rows: number,
      cwd: string,
      onData: (text: string) => void,
      onExit: (code: number | null) => void,
      isCancelled?: () => boolean,
      expectedStopCount?: number,
    ): Promise<BridgeTerminalHandle> {
      if (isCancelled?.()) throw new Error("Terminal closed before startup.");
      const run = await deps.ensureRuntime(expectedStopCount);
      if (isCancelled?.()) throw new Error("Terminal closed during VM startup.");
      if (deps.getCurrentRuntime() !== run) {
        throw new Error("Container runtime was stopped during terminal startup.");
      }
      const modules = await deps.getModuleSystem(run);
      if (isCancelled?.()) throw new Error("Terminal closed before shell launch.");
      if (deps.getCurrentRuntime() !== run) {
        throw new Error("Container runtime was stopped during terminal startup.");
      }
      const pty = await modules.shell(cols, rows, cwd);
      if (deps.getCurrentRuntime() !== run || isCancelled?.()) {
        try { pty.kill("HUP"); } catch {}
        throw new Error(
          isCancelled?.()
            ? "Terminal closed during shell launch."
            : "Container runtime was stopped during terminal startup.",
        );
      }
      deps.activeTerminals.add(pty);
      let exited = false;
      const finish = (code: number | null) => {
        if (exited) return;
        exited = true;
        deps.activeTerminals.delete(pty);
        try { onExit(code); } catch {}
      };
      const decoder = new TextDecoder("utf-8");
      void pty.output.pipeTo(new WritableStream({
        write: (bytes) => {
          const text = decoder.decode(bytes, { stream: true });
          if (text) {
            try { onData(text); } catch {}
          }
        },
        close: () => {
          const tail = decoder.decode();
          if (tail) {
            try { onData(tail); } catch {}
          }
        },
      })).catch(() => {}).finally(() => {
        void pty.ended.then(() => finish(pty.exitCode ?? 0), () => finish(pty.exitCode ?? 1));
      });
      return {
        write(data: string) {
          if (!exited) void pty.write(data).catch(() => {});
        },
        resize(newCols: number, newRows: number) {
          if (!exited) {
            try { pty.resize(newCols, newRows); } catch {}
          }
        },
        kill() {
          deps.activeTerminals.delete(pty);
          try { pty.kill("HUP"); } catch {}
        },
      };
    },
  };
}
