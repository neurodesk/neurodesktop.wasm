/// <reference lib="webworker" />
// Runs niimath's WebAssembly build (@niivue/niimath) for the Modules shell (see wasm.ts).
import createNiimath from "@niivue/niimath/niimath.js";

interface Request {
  id: number;
  args: string[];
  inputs: { name: string; data: Uint8Array }[];
  /** Names niimath may have written, read back in order. */
  outputs: string[];
}

let log: [stream: "stdout" | "stderr", text: string][] = [];
const ready = createNiimath({
  print: (text: string) => log.push(["stdout", text]),
  printErr: (text: string) => log.push(["stderr", text]),
});

function unlink(module: Awaited<typeof ready>, name: string): void {
  try {
    module.FS_unlink(name);
  } catch {}
}

self.onmessage = async (event: MessageEvent<Request>) => {
  const { id, args, inputs, outputs } = event.data;
  const module = await ready;
  log = [];
  const found: { name: string; data: Uint8Array }[] = [];
  try {
    for (const input of inputs) {
      unlink(module, input.name);
      module.FS_createDataFile(".", input.name, input.data, true, true);
    }
    let exitCode: number;
    try {
      exitCode = module.callMain(args);
    } catch (error) {
      if (error && typeof error === "object" && "status" in error) exitCode = Number(error.status);
      else throw error;
    }
    for (const name of outputs) {
      try {
        found.push({ name, data: module.FS_readFile(name) });
      } catch {
        continue;
      }
      unlink(module, name);
    }
    self.postMessage({ id, exitCode, log, outputs: found }, found.map((output) => output.data.buffer as ArrayBuffer));
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error), log, outputs: [] });
  } finally {
    for (const input of inputs) unlink(module, input.name);
  }
};
