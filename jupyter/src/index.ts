import type { ServiceManagerPlugin } from "@jupyterlab/services";
import { drivePlugin } from "./drive";
import { kernelClientPlugin, kernelPlugin } from "./kernel";

const plugins: ServiceManagerPlugin<unknown>[] = [
  drivePlugin,
  kernelClientPlugin,
  kernelPlugin,
];

export default plugins;
