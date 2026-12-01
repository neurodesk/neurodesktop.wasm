import { Niivue } from "@niivue/niivue";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import kernelWasm from "unkernel/unkernel.wasm?url";
import { createKernel, MemoryFs, type Fs, type Pty } from "unkernel/web";
import { buildArgv, type Descriptor, type Input, type Values } from "../container/descriptor.ts";
import { FolderFs } from "../container/folder.ts";
import { ContainerRuntime } from "../container/runtime.ts";
import niimath from "../tools/niimath.json";
import "./style.css";

const descriptor = niimath as Descriptor;
const EXAMPLE = "https://niivue.github.io/niivue-demo-images/mni152.nii.gz";
const NIFTI = /\.nii(\.gz)?$/;

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const buildSelect = $<HTMLSelectElement>("#build");
const runButton = $<HTMLButtonElement>("#run");
const command = $("#command");
const output = $("#console");
const runtimeStatus = $("#runtime");
const log = $("#log");
const tree = $("#tree");
const uploadInput = $<HTMLInputElement>("#upload-input");
const restart = $<HTMLButtonElement>("#restart");

const workspace = new MemoryFs();
const folders = new Map<string, Fs>();
const values: Values = {};
const fileSelects = new Map<string, HTMLSelectElement>();
const open = new Set<string>();
let runtime: ContainerRuntime | undefined;
let running = false;
let viewing: string | undefined;

function appendLog(message: string): void {
  log.textContent = ((log.textContent ?? "") + message).slice(-20_000);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Workspace access from the page. Mounted folders are read through their
// own file system, since the workspace only holds their mount points.

function source(path: string): [Fs, string] {
  const [top, ...rest] = path.split("/");
  const folder = folders.get(top);
  return folder ? [folder, `/${rest.join("/")}`] : [workspace, `/${path}`];
}

async function list(path: string): Promise<{ name: string; dir: boolean }[]> {
  const [fs, inner] = source(path);
  const entries = await fs.readdir(inner);
  return entries.map((entry) => ({ name: entry.name, dir: entry.type === "dir" || (!path && folders.has(entry.name)) }))
    .filter((entry) => entry.name !== "." && entry.name !== "..")
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

async function readBytes(path: string): Promise<Uint8Array> {
  const [fs, inner] = source(path);
  const size = (await fs.getattr(inner)).size ?? 0;
  const file = await fs.open(inner, { read: true, write: false, truncate: false, append: false });
  try {
    return await file.read(0, size);
  } finally {
    await file.close?.();
  }
}

async function niftiFiles(path = "", depth = 0, found: string[] = []): Promise<string[]> {
  for (const entry of await list(path).catch(() => [])) {
    const child = path ? `${path}/${entry.name}` : entry.name;
    if (entry.dir && depth < 3) await niftiFiles(child, depth + 1, found);
    else if (!entry.dir && NIFTI.test(entry.name)) found.push(child);
  }
  return found;
}

// Workspace tree.

async function renderTree(parent: HTMLElement, path: string): Promise<void> {
  const items: HTMLElement[] = [];
  for (const entry of await list(path).catch(() => [])) {
    const child = path ? `${path}/${entry.name}` : entry.name;
    const item = document.createElement("li");
    const row = document.createElement("button");
    row.type = "button";
    row.className = entry.dir ? "dir" : NIFTI.test(entry.name) ? "file nifti" : "file";
    if (child === viewing) row.classList.add("current");
    row.textContent = entry.name + (entry.dir ? "/" : "");
    if (!path && folders.has(entry.name)) row.title = "Mounted folder from this computer";
    item.append(row);
    if (entry.dir) {
      const children = document.createElement("ul");
      item.append(children);
      if (open.has(child)) {
        row.classList.add("open");
        await renderTree(children, child);
      }
      row.addEventListener("click", () => {
        if (open.has(child)) open.delete(child);
        else open.add(child);
        void refresh();
      });
    } else {
      row.addEventListener("click", () => void show(child));
    }
    items.push(item);
  }
  if (!path && !items.length) {
    const empty = document.createElement("li");
    empty.className = "muted";
    empty.textContent = "Empty";
    items.push(empty);
  }
  parent.replaceChildren(...items);
}

let refreshing: Promise<void> | undefined;
let refreshAgain = false;
async function refresh(): Promise<void> {
  if (refreshing) {
    refreshAgain = true;
    return refreshing;
  }
  refreshing = (async () => {
    do {
      refreshAgain = false;
      const fresh = document.createElement("ul");
      await renderTree(fresh, "");
      tree.replaceChildren(...fresh.childNodes);
      const files = await niftiFiles();
      for (const [id, select] of fileSelects) {
        const current = String(values[id] ?? "");
        select.replaceChildren(new Option(files.length ? "Choose a NIfTI file…" : "Add a NIfTI file to the workspace", ""),
          ...files.map((file) => new Option(file, file)));
        select.value = files.includes(current) ? current : "";
        if (select.value !== current && !current) {
          // Pick the first image so a fresh workspace is ready to run.
          select.value = files[0] ?? "";
        }
        values[id] = select.value;
      }
      updateCommand();
    } while (refreshAgain);
  })().finally(() => { refreshing = undefined; });
  return refreshing;
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function refreshSoon(delay = 300): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh(), delay);
}
workspace.onChange(() => refreshSoon());

async function addFiles(files: Iterable<File>): Promise<void> {
  for (const file of files) workspace.writeFile(`/${file.name}`, new Uint8Array(await file.arrayBuffer()));
  await refresh();
}

uploadInput.addEventListener("change", () => {
  if (uploadInput.files) void addFiles(uploadInput.files);
  uploadInput.value = "";
});
$("#upload").addEventListener("click", () => uploadInput.click());
$("#refresh").addEventListener("click", () => void refresh());
$("#example").addEventListener("click", async (event) => {
  const button = event.currentTarget as HTMLButtonElement;
  button.disabled = true;
  try {
    const response = await fetch(EXAMPLE);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    workspace.writeFile("/mni152.nii.gz", new Uint8Array(await response.arrayBuffer()));
    await refresh();
    await show("mni152.nii.gz");
  } catch (error) {
    appendLog(`Example failed: ${errorText(error)}\n`);
  } finally {
    button.disabled = false;
  }
});

const mountButton = $<HTMLButtonElement>("#mount");
const picker = (window as unknown as { showDirectoryPicker?: (options: object) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
if (!picker) {
  mountButton.disabled = true;
  mountButton.title = "This browser cannot share folders (try Chrome or Edge).";
}
async function mountHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  if (!runtime) throw new Error("Wait for the container runtime to start");
  let name = handle.name.replace(/[^\w.+-]/g, "_") || "folder";
  while (folders.has(name) || workspace.exists(`/${name}`)) name += "_";
  const fs = new FolderFs(handle);
  await runtime.mountFolder(name, fs);
  folders.set(name, fs);
  open.add(name);
  await refresh();
}
mountButton.addEventListener("click", async () => {
  try {
    await mountHandle(await picker!.call(window, { mode: "readwrite" }));
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) appendLog(`Mount failed: ${errorText(error)}\n`);
  }
});
// Lets automated tests mount an origin-private folder without a picker.
(window as unknown as Record<string, unknown>).neurodeskMount = mountHandle;

const aside = $("#workspace");
aside.addEventListener("dragover", (event) => { event.preventDefault(); aside.classList.add("over"); });
aside.addEventListener("dragleave", () => aside.classList.remove("over"));
aside.addEventListener("drop", (event) => {
  event.preventDefault();
  aside.classList.remove("over");
  if (event.dataTransfer?.files.length) void addFiles(event.dataTransfer.files);
});

// Viewer.

const nv = new Niivue({ backColor: [0.08, 0.09, 0.11, 1], show3Dcrosshair: true, dragAndDropEnabled: false });
await nv.attachToCanvas($<HTMLCanvasElement>("#canvas"));
nv.setSliceType(nv.sliceTypeMultiplanar);
let downloadUrl: string | undefined;

async function show(path: string): Promise<void> {
  const name = path.split("/").pop()!;
  const bytes = await readBytes(path);
  const blob = new Blob([bytes.slice()]);
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = URL.createObjectURL(blob);
  const download = $<HTMLAnchorElement>("#download");
  download.href = downloadUrl;
  download.download = name;
  download.hidden = false;
  $("#viewing-name").textContent = `/data/${path}`;
  viewing = path;
  void refresh();
  if (!NIFTI.test(name)) return;
  $("#empty").hidden = true;
  await nv.loadVolumes([{ url: downloadUrl, name, colormap: "gray" }]);
}

// Tool form generated from the descriptor.

function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function updateCommand(): void {
  try {
    command.textContent = buildArgv(descriptor, values).map(quote).join(" ");
    command.classList.remove("invalid");
  } catch (error) {
    command.textContent = errorText(error);
    command.classList.add("invalid");
  }
  runButton.disabled = !runtime || running || command.classList.contains("invalid");
}

function renderField(input: Input): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "field";
  const label = document.createElement("label");
  label.textContent = input.name + (input.optional ? " (optional)" : "");
  label.htmlFor = `input-${input.id}`;
  wrapper.append(label);
  if (input.description) {
    const hint = document.createElement("small");
    hint.textContent = input.description;
    wrapper.append(hint);
  }
  if (input.type === "File" || input["value-choices"]) {
    const select = document.createElement("select");
    select.id = `input-${input.id}`;
    if (input.type === "File") {
      fileSelects.set(input.id, select);
    } else {
      for (const choice of [...(input.optional ? [""] : []), ...input["value-choices"]!]) {
        select.add(new Option(choice === "" ? "default" : String(choice), String(choice)));
      }
      select.value = String(input["default-value"] ?? "");
    }
    values[input.id] = select.value;
    select.addEventListener("change", () => { values[input.id] = select.value; updateCommand(); });
    wrapper.append(select);
  } else if (input.type === "Flag") {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = `input-${input.id}`;
    box.checked = input["default-value"] === true;
    values[input.id] = box.checked;
    box.addEventListener("change", () => { values[input.id] = box.checked; updateCommand(); });
    wrapper.append(box);
  } else {
    const text = document.createElement("input");
    text.id = `input-${input.id}`;
    text.type = input.type === "Number" ? "number" : "text";
    text.spellcheck = false;
    text.value = String(input["default-value"] ?? "");
    values[input.id] = text.value;
    text.addEventListener("input", () => { values[input.id] = text.value; updateCommand(); });
    wrapper.append(text);
    const presets = descriptor.custom?.neurodesk?.presets?.[input.id];
    if (presets) {
      const chips = document.createElement("div");
      chips.className = "presets";
      for (const preset of presets) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.textContent = preset.label;
        chip.title = preset.value;
        chip.addEventListener("click", () => {
          text.value = preset.value;
          values[input.id] = preset.value;
          updateCommand();
        });
        chips.append(chip);
      }
      wrapper.append(chips);
    }
  }
  return wrapper;
}

async function run(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (!runtime || running) return;
  running = true;
  updateCommand();
  runButton.textContent = "Running…";
  output.hidden = false;
  output.textContent = `$ ${command.textContent}\n`;
  try {
    const result = await runtime.run(buildSelect.value, buildArgv(descriptor, values));
    output.textContent += result.stdout + result.stderr;
    output.textContent += `[exit ${result.exitCode} · ${(result.milliseconds / 1000).toFixed(1)} s]\n`;
    await refresh();
    const image = result.changed.find((path) => NIFTI.test(path));
    if (image) await show(image);
  } catch (error) {
    output.textContent += `${errorText(error)}\n`;
  } finally {
    running = false;
    runButton.textContent = "Run";
    updateCommand();
  }
}

// Terminal inside the selected container.

const terminal = new Terminal({
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSize: 13,
  cursorBlink: true,
  theme: { background: "#0d0f13" },
});
const fit = new FitAddon();
terminal.loadAddon(fit);
terminal.open($("#terminal"));
fit.fit();
new ResizeObserver(() => fit.fit()).observe($("#terminal"));
terminal.writeln("\x1b[2mThe terminal opens once the container runtime has started.\x1b[0m");

let pty: Pty | undefined;
let shellGeneration = 0;
terminal.onData((data) => {
  if (pty) void pty.write(data);
  else if (data === "\r" && runtime) void startShell();
});
terminal.onResize(({ cols, rows }) => pty?.resize(cols, rows));

async function startShell(): Promise<void> {
  if (!runtime) return;
  const generation = ++shellGeneration;
  const previous = pty;
  pty = undefined;
  previous?.kill("HUP");
  const build = buildSelect.value;
  $("#terminal-build").textContent = build;
  terminal.reset();
  terminal.writeln(`\x1b[2mShell in ${build}. Your workspace is /data.\x1b[0m`);
  try {
    const shell = await runtime.shell(build, terminal.cols, terminal.rows);
    if (generation !== shellGeneration) {
      shell.kill("HUP");
      return;
    }
    pty = shell;
    const decoder = new TextDecoder();
    await shell.output.pipeTo(new WritableStream({
      write: (bytes) => {
        terminal.write(decoder.decode(bytes, { stream: true }));
        // Pick up files the shell writes into mounted folders.
        refreshSoon(800);
      },
    }));
  } catch (error) {
    if (generation === shellGeneration) terminal.writeln(`\r\n\x1b[31m${errorText(error)}\x1b[0m`);
  }
  if (generation === shellGeneration) {
    pty = undefined;
    terminal.writeln("\r\n\x1b[2m[shell exited · press Enter for a new one]\x1b[0m");
  }
}
restart.addEventListener("click", () => void startShell());
buildSelect.addEventListener("change", () => void startShell());

// Start-up.

async function start(): Promise<void> {
  const started = performance.now();
  runtimeStatus.textContent = "Booting Linux and mounting CVMFS…";
  try {
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    runtime = await ContainerRuntime.start({
      sqlite,
      workspace,
      boot: (mounts) => createKernel({ kernel: kernelWasm, worker: true, memoryMiB: 1024, mounts,
        log: (message) => appendLog(`${message}\n`) }),
    });
    const builds = await runtime.builds(descriptor["container-image"].image);
    if (!builds.length) throw new Error("No arm64 build of niimath on this CVMFS revision");
    buildSelect.replaceChildren(...builds.map((build) => new Option(build, build)));
    buildSelect.disabled = false;
    restart.disabled = false;
    runtimeStatus.textContent = `Ready · CVMFS revision ${runtime.cvmfs.snapshot.revision} · ${((performance.now() - started) / 1000).toFixed(1)} s`;
    runtimeStatus.classList.add("ready");
    void startShell();
  } catch (error) {
    runtimeStatus.textContent = `Failed: ${errorText(error)}`;
    runtimeStatus.classList.add("failed");
    appendLog(`\n${errorText(error)}\n`);
  }
  updateCommand();
}

$("#description").textContent = descriptor.description;
$("#fields").append(...descriptor.inputs.map(renderField));
$<HTMLFormElement>("#tool").addEventListener("submit", (event) => void run(event));
void refresh();
void start();
