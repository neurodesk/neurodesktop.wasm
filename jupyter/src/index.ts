import type { JupyterFrontEndPlugin } from "@jupyterlab/application";
import type { ServiceManagerPlugin } from "@jupyterlab/services";
import { neurodeskBidsPlugin } from "./bids";
import { neurodeskCohortPlugin } from "./cohort";
import { neurodeskDicomBidsPlugin } from "./dicom-bids";
import { drivePlugin } from "./drive";
import { neurodeskEegPlugin } from "./eeg";
import { neurodeskFormsPlugin } from "./forms";
import { neurodeskCommandsPlugin } from "./frontend";
import { neurodeskGitPlugin } from "./git-panel";
import { kernelClientPlugin, kernelPlugin } from "./kernel";
import { niivueMimePlugin, niivueViewerPlugin } from "./niivue";
import { neurodeskPinningPlugin } from "./pinning";
import { neurodeskPipelinePlugin } from "./pipeline";
import { neurodeskPortsPlugin } from "./ports";
import { neurodeskQcGalleryPlugin } from "./qc-gallery";
import { terminalManagerPlugin, terminalRestoreGuardPlugin } from "./terminal";
import { neurodeskToolsPlugin } from "./tools";
import { neurodeskWebappsPlugin } from "./webapps";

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
