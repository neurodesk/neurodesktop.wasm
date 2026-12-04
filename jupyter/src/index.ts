import type { JupyterFrontEndPlugin } from "@jupyterlab/application";
import type { ServiceManagerPlugin } from "@jupyterlab/services";
import { drivePlugin } from "./drive";
import { neurodeskCommandsPlugin } from "./frontend";
import { kernelClientPlugin, kernelPlugin } from "./kernel";
import { niivueMimePlugin, niivueViewerPlugin } from "./niivue";
import { terminalManagerPlugin, terminalRestoreGuardPlugin } from "./terminal";
import { neurodeskToolsPlugin } from "./tools";

const plugins: (ServiceManagerPlugin<unknown> | JupyterFrontEndPlugin<unknown>)[] = [
  drivePlugin,
  kernelClientPlugin,
  kernelPlugin,
  terminalManagerPlugin,
  terminalRestoreGuardPlugin,
  niivueViewerPlugin,
  niivueMimePlugin,
  neurodeskCommandsPlugin,
  neurodeskToolsPlugin,
];

export default plugins;
