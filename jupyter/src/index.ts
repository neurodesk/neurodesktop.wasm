import type { JupyterFrontEndPlugin } from "@jupyterlab/application";
import type { ServiceManagerPlugin } from "@jupyterlab/services";
import { neurodeskAiToolsPlugin } from "./ai-tools.ts";
import { drivePlugin } from "./drive.ts";
import { neurodeskCommandsPlugin } from "./frontend.ts";
import { kernelClientPlugin, kernelPlugin } from "./kernel.ts";
import {
  neurodeskBidsPlugin,
  neurodeskCohortPlugin,
  neurodeskDicomBidsPlugin,
  neurodeskDisplayPlugin,
  neurodeskEegPlugin,
  neurodeskFormsPlugin,
  neurodeskGitPlugin,
  neurodeskPipelinePlugin,
  neurodeskQcGalleryPlugin,
  neurodeskWebappsPlugin,
} from "./lazy-plugins.ts";
import { niivueMimePlugin, niivueViewerPlugin } from "./niivue.ts";
import { neurodeskPinningPlugin } from "./pinning.ts";
import { neurodeskPortsPlugin } from "./ports.ts";
import { terminalManagerPlugin, terminalRestoreGuardPlugin } from "./terminal.ts";
import { neurodeskToolsPlugin } from "./tools.ts";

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
  neurodeskDisplayPlugin,
  neurodeskAiToolsPlugin,
];

export default plugins;
