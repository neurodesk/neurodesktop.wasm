import type { JupyterFrontEndPlugin } from "@jupyterlab/application";
import type { ServiceManagerPlugin } from "@jupyterlab/services";
import { neurodeskBidsPlugin } from "./bids";
import { drivePlugin } from "./drive";
import { neurodeskFormsPlugin } from "./forms";
import { neurodeskCommandsPlugin } from "./frontend";
import { neurodeskGitPlugin } from "./git-panel";
import { kernelClientPlugin, kernelPlugin } from "./kernel";
import { niivueMimePlugin, niivueViewerPlugin } from "./niivue";
import { neurodeskPinningPlugin } from "./pinning";
import { neurodeskPortsPlugin } from "./ports";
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
  neurodeskGitPlugin,
  neurodeskBidsPlugin,
  neurodeskPinningPlugin,
  neurodeskPortsPlugin,
  neurodeskFormsPlugin,
];

export default plugins;
