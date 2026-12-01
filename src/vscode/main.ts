import { MemoryFs } from "unkernel/web";
import { Workspace } from "../app/files.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import { WorkspaceProvider } from "./files.ts";
import { ContainerTerminals } from "./terminal.ts";
import { startWorkbench } from "./workbench.ts";

const workspace = new Workspace(new MemoryFs());
const files = new WorkspaceProvider(workspace);
const runtime = new Promise<ContainerRuntime>(() => {});
const terminals = new ContainerTerminals({ runtime, defaultBuild: async () => "niimath", activity: () => files.touched() });
await startWorkbench(document.querySelector<HTMLElement>("#workbench")!, files, terminals);
