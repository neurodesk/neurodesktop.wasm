import assert from "node:assert/strict";
import initSqlJs from "sql.js";
import { createKernel } from "unkernel/node";
import { Cvmfs } from "../src/cvmfs/filesystem.ts";
import { createApplicationCatalog } from "../src/applications.ts";
import { waitForDesktop } from "../src/desktop-session.ts";
import { masterKey, mirrors, mountPath, niftyReg, repository } from "../src/repository.ts";

const signal = AbortSignal.timeout(240_000);
const vm = await createKernel({
  distro: process.argv[2] ?? "public/images/neurodesktop.erofs", gpu: true, display: true, memoryMiB: 2048, worker: true, signal,
});
void vm.output.pipeTo(new WritableStream({ write() {} })).catch(() => {});

try {
  await waitForDesktop(vm, signal);
  const loading = new Set<string>();
  const fs = await Cvmfs.open({ repository, mirrors, masterKey, sqlite: await initSqlJs(), onContainerLoading: id => loading.add(id) });
  const versions = new Set<string>();
  for (const { name, type } of await fs.readdir("/containers")) {
    const parts = /^(.+)_arm64_([^_]+)_\d{8}$/.exec(name) ?? /^(.+)_([^_]+)_arm64_\d{8}$/.exec(name);
    if (type === "dir" && parts) versions.add(`${parts[1]}_arm64/${parts[2]}`);
  }
  assert(versions.size > 0);
  await vm.mount(mountPath, fs, { readOnly: true });
  const menu = await vm.exec("/usr/local/libexec/neurodesk-menu", [], { user: "user", signal });
  assert.equal(menu.exitCode, 0, menu.stderr);
  const catalog = await createApplicationCatalog(vm, fs);
  assert.deepEqual(new Set(catalog.builds.filter(b => b.architecture === "arm64").map(b => b.name + "_arm64/" + b.version)), versions);
  const unavailable = catalog.builds.find(b => b.architecture === "x86_64")!;
  assert(unavailable);
  await assert.rejects(catalog.launch(unavailable.id), /arm64/);
  assert((await catalog.commands(niftyReg)).includes("reg_aladin"));
  assert.equal(loading.size, 0, "Catalog setup and reading commands must not trigger a download offer");
  const available = await vm.exec("/bin/bash", ["-ic", "ml -t av 2>&1"], { user: "user", signal });
  assert.equal(available.exitCode, 0, available.stderr);
  const modules = new Set(available.stdout.split("\n").map(line => line.trim()).filter(line => /^[\w.+-]+_arm64\/[^\s(@]+$/.test(line)));
  assert.deepEqual(modules, versions);
  const bundle = await vm.exec("/bin/bash", ["-iec", `
    ml bidstools/2026.10
    ml is-loaded bidscoin_arm64/4.6.2
    ml unload bidstools/2026.10
  `], { user: "user", signal });
  assert.equal(bundle.exitCode, 0, bundle.stderr);
  const icons = await vm.exec("/usr/bin/python3", ["-c", `
import configparser
import ctypes as C
from pathlib import Path
from xml.etree import ElementTree
root = Path.home() / ".local/share/neurodesk-arm64"
menu = ElementTree.parse(root / "applications.menu")
published = {item.text for item in menu.findall(".//Filename")}
assert published == {p.name for p in (root / "applications").glob("*.desktop")}
categories = {item.text for item in menu.findall(".//Menu/Name")}
assert {"all applications", "electrophysiology"} <= {name.lower() for name in categories}
assert "workshopdemo_arm64-1_0_0.desktop" not in published
icons = set()
for entry in [*root.glob("applications/*.desktop"), *root.glob("directories/*.directory")]:
    config = configparser.RawConfigParser()
    config.read(entry)
    icon = Path(config["Desktop Entry"]["Icon"])
    assert icon.parent == root / "icons", (entry, icon)
    if entry.name.startswith("sigviewergui-sigviewer_arm64-"):
        assert icon.name.startswith("sigviewerGUI-sigviewer"), (entry, icon)
    icons.add(icon)
pixbuf = C.CDLL("libgdk_pixbuf-2.0.so.0").gdk_pixbuf_new_from_file_at_scale
pixbuf.restype = C.c_void_p
unref = C.CDLL("libgobject-2.0.so.0").g_object_unref
unref.argtypes = [C.c_void_p]
for icon in icons:
    image = pixbuf(bytes(icon), 24, 24, 1, None)
    assert image, f"GTK cannot decode {icon}"
    unref(image)
print(f"GTK decoded all {len(icons)} distinct Neurodesk menu icons")
  `], { user: "user", signal });
  assert.equal(icons.exitCode, 0, icons.stderr);
  console.log(icons.stdout.trim());
  console.log(menu.stdout.trim());

  const installed = "/home/user/.local/share/neurodesk-arm64";
  const hostEntry = await vm.exec("/usr/bin/sed", ["-n", "s/^Exec=//p", installed + "/applications/niftyreg_arm64-2_1_2.desktop"],
    { user: "user", signal });
  assert.equal(hostEntry.exitCode, 0, hostEntry.stderr);
  const hostCommand = hostEntry.stdout.trim().split(" ");
  assert.deepEqual(hostCommand.slice(0, 2), ["/bin/bash", installed + "/terminal-launch.bash"]);
  const host = await vm.spawn(hostCommand[0], hostCommand.slice(1), { user: "user", signal });
  const hostOutput = new Response(host.output).text();
  await host.write('ml is-loaded niftyreg_arm64/2.1.2 && test -z "$APPTAINER_CONTAINER" && command -v reg_jacobian && ml amide_arm64/1.0.6 && printf "HOST_%s_OK\\n" SHELL\nexit\n');
  const moduleOutput = await hostOutput;
  assert.match(moduleOutput, /Starting Neurodesk application\.\.\.[\s\S]*Loading niftyreg\/2\.1\.2\.\.\.[\s\S]*Module loaded\./);
  assert(moduleOutput.includes("HOST_SHELL_OK"), "The normal menu shell could not combine two native modules");

  const terminal = await vm.spawn("/usr/local/libexec/neurodesk-container", ["shell", niftyReg], {
    user: "user", signal,
  });
  const terminalOutput = new Response(terminal.output).text();
  await terminal.write('printf "APPTAINER_PATH=%s\\n" "$APPTAINER_CONTAINER"\nexit\n');
  const containerOutput = await terminalOutput;
  assert.match(containerOutput, /Preparing the container image\.\.\.[\s\S]*Starting the Apptainer shell\.\.\./);
  assert(containerOutput.includes(`APPTAINER_PATH=${mountPath}/containers/${niftyReg}/${niftyReg}.simg`));

  assert(catalog.builds.some(build => build.launchers.some(row => row.id === "niftyreg_arm64-2_1_2.desktop")),
    "Applications should include published module shell entries");

  const sigviewer = catalog.builds.find(build => build.launchers.some(row => row.id.startsWith("sigviewergui-")))!;
  await catalog.launch(sigviewer.id, sigviewer.launchers.find(row => row.id.startsWith("sigviewergui-"))!.id);
  const gui = await vm.exec("/bin/bash", ["-c", `
    set -eu
    export DISPLAY=:0 XAUTHORITY=/run/user/1000/Xauthority
    for ((i = 0; i < 150; i++)); do
      for window in $(xprop -root _NET_CLIENT_LIST | grep -oE '0x[a-f0-9]+'); do
        info=$(xprop -id "$window" WM_CLASS _NET_WM_NAME)
        if grep -q '"sigviewer"' <<<"$info" && xwininfo -id "$window" | grep -q 'Map State: IsViewable'; then
          printf '%s\n' "$info"
          exit 0
        fi
      done
      sleep 0.5
    done
    xwininfo -root -tree >&2
    exit 1
  `], { user: "user", signal });
  assert.equal(gui.exitCode, 0, gui.stderr);
  console.log(gui.stdout.trim());
  assert(loading.has(sigviewer.id), "GUI launch must detect demand reads inside the selected build");
  const shell = catalog.builds.find(build => build.name === "workshopdemo" && build.architecture === "arm64")!;
  await catalog.launch(shell.id);
  const terminalApp = await vm.exec("/bin/bash", ["-c", `
    for ((i=0; i<120; i++)); do
      # Wait for a process inside the container. The launcher appears before its first image read.
      for env in /proc/[0-9]*/environ; do
        grep -zFqx -- "APPTAINER_CONTAINER=$2/containers/$1/$1.simg" "$env" 2>/dev/null && exit 0
      done
      sleep 0.5
    done
    ps -ef >&2; exit 1
  `, "shell-check", shell.id, mountPath], { user: "root", signal });
  assert.equal(terminalApp.exitCode, 0, terminalApp.stderr);
  assert(loading.has(shell.id));
} finally {
  await vm.stop();
}
