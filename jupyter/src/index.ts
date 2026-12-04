import type { ServiceManagerPlugin } from "@jupyterlab/services";
import { drivePlugin } from "./drive";
import { kernelClientPlugin, kernelPlugin } from "./kernel";
import { terminalManagerPlugin, terminalRestoreGuardPlugin } from "./terminal";

const plugins: ServiceManagerPlugin<unknown>[] = [
  drivePlugin,
  kernelClientPlugin,
  kernelPlugin,
  terminalManagerPlugin,
  terminalRestoreGuardPlugin,
];

export default plugins;
