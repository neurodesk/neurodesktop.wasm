import type { JupyterFrontEndPlugin } from "@jupyterlab/application";
import type { ServiceManagerPlugin } from "@jupyterlab/services";
import { drivePlugin } from "./drive";
import { neurodeskCommandsPlugin } from "./frontend";
import { kernelClientPlugin, kernelPlugin } from "./kernel";
import {
  neurodeskBidsPlugin,
  neurodeskCohortPlugin,
  neurodeskDicomBidsPlugin,
  neurodeskEegPlugin,
  neurodeskFormsPlugin,
  neurodeskGitPlugin,
  neurodeskPipelinePlugin,
  neurodeskQcGalleryPlugin,
  neurodeskWebappsPlugin,
} from "./lazy-plugins";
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
  neurodeskEegPlugin,
  neurodeskCommandsPlugin,
  neurodeskToolsPlugin,
  neurodeskGitPlugin,
  neurodeskBidsPlugin,
  neurodeskDicomBidsPlugin,
  neurodeskPinningPlugin,
  neurodeskPortsPlugin,
  neurodeskFormsPlugin,
  neurodeskPipelinePlugin,
  neurodeskQcGalleryPlugin,
  neurodeskCohortPlugin,
  neurodeskWebappsPlugin,
];

export default plugins;
