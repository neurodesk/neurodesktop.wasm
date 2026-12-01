import assert from "node:assert/strict";
import initSqlJs from "sql.js";
import { createKernel } from "unkernel/node";
import { Cvmfs } from "../src/cvmfs/filesystem.ts";
import { createApplicationCatalog } from "../src/applications.ts";
import { masterKey, mirrors, mountPath, niftyReg, repository } from "../src/repository.ts";

const signal = AbortSignal.timeout(240_000);
const vm = await createKernel({
  distro: process.argv[2] ?? "public/images/neurodesktop.erofs", gpu: true, display: true, memoryMiB: 2048, worker: true, signal,
});
void vm.output.pipeTo(new WritableStream({ write() {} })).catch(() => {});

try {
  const loading = new Set<string>();
  const fs = await Cvmfs.open({ repository, mirrors, masterKey, sqlite: await initSqlJs(), onContainerLoading: id => loading.add(id) });
  const versions = new Set<string>();
  for (const { name, type } of await fs.readdir("/containers")) {
    const parts = /^(.+)_arm64_([^_]+)_\d{8}$/.exec(name) ?? /^(.+)_([^_]+)_arm64_\d{8}$/.exec(name);
    if (type === "dir" && parts) versions.add(`${parts[1]}_arm64/${parts[2]}`);
  }
  assert(versions.size > 0);
  await vm.mount(mountPath, fs, { readOnly: true });
  // Exercise installation after LXPanel has cached the stock desktop menu.
  const panel = await vm.exec("/bin/bash", ["-c", `
    for ((i = 0; i < 120; i++)); do
      grep -lFxq 'lxde-applications.menu+hidden' "$HOME"/.cache/menus/* 2>/dev/null && exit 0
      sleep 0.25
    done
    exit 1
  `], { user: "user", signal });
  assert.equal(panel.exitCode, 0, "LXPanel did not create its menu cache");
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
  const cache = await vm.exec("/bin/bash", ["-ic", `
    set -e
    ml bidstools/2026.10
    ml is-loaded bidscoin_arm64/4.6.2
    ml unload bidstools/2026.10
    output=""
    for ((i = 0; i < 120; i++)); do
      for candidate in "$HOME"/.cache/menus/*; do
        if grep -Fxq 'lxde-applications.menu+hidden' "$candidate" 2>/dev/null && grep -Fxq '+Neurodesk' "$candidate"; then
          output="$candidate"
          break 2
        fi
      done
      sleep 0.25
    done
    test -n "$output" || { echo "LXPanel is missing the Neurodesk menu" >&2; exit 1; }
    python3 - "$output" <<'PYTHON'
from pathlib import Path
import sys
published = set(Path(sys.argv[1]).read_text().splitlines())
missing = [p.name for p in (Path.home() / ".local/share/neurodesk-arm64/applications").glob("*.desktop")
           if "-" + p.name not in published]
assert not missing, missing
PYTHON
    grep -Fi 'All Applications' "$output"
    grep -Fi 'Electrophysiology' "$output"
    ! grep -Fi -- 'workshopdemo_arm64-1_0_0.desktop' "$output"
  `], { user: "user", signal });
  assert.equal(cache.exitCode, 0, cache.stderr);
  const icons = await vm.exec("/usr/bin/python3", ["-c", `
import configparser
import ctypes as C
from pathlib import Path
root = Path.home() / ".local/share/neurodesk-arm64"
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

gtk = C.CDLL("libgtk-3.so.0")
gtk.gtk_init(None, None)
gtk.gtk_icon_theme_get_default.restype = C.c_void_p
theme = gtk.gtk_icon_theme_get_default()
gtk.gtk_icon_theme_load_icon.argtypes = [C.c_void_p, C.c_char_p, C.c_int, C.c_int, C.c_void_p]
gtk.gtk_icon_theme_load_icon.restype = C.c_void_p
apps = Path("/usr/share/applications")
panel = Path("/etc/xdg/lxpanel/LXDE/panels/panel").read_text()
assert "lxde-x-www-browser" not in panel and not (apps / "lxde-x-www-browser.desktop").exists()
assert "pcmanfm.desktop" in panel and "lxterminal.desktop" in panel
names = {"system-log-out", "user-desktop", "user-home", "user-trash", "folder", "text-x-generic"}
for entry in [*apps.glob("*.desktop"), *Path("/usr/share/desktop-directories").glob("*.directory")]:
    config = configparser.RawConfigParser(strict=False)
    config.read(entry)
    app = config["Desktop Entry"]
    if app.getboolean("NoDisplay", False) or app.getboolean("Hidden", False): continue
    if app.get("OnlyShowIn") and "LXDE" not in app["OnlyShowIn"].split(";"): continue
    names.add(app["Icon"])
for name in names:
    image = gtk.gtk_icon_theme_load_icon(theme, name.encode(), 24, 0, None)
    assert image, f"LXDE cannot load stock icon {name}"
    unref(image)
print(f"LXDE loaded all {len(names)} stock panel and menu icon names")
  `], { user: "user", env: { DISPLAY: ":0", XAUTHORITY: "/run/user/1000/Xauthority" }, signal });
  assert.equal(icons.exitCode, 0, icons.stderr);
  console.log(icons.stdout.trim());
  const files = await vm.exec("/bin/bash", ["-ec", `
    read -r width height < <(xdotool getdisplaygeometry)
    xdotool mousemove 48 "$((height - 13))" click 1
    for ((i = 0; i < 80; i++)); do
      for id in $(xdotool search --onlyvisible --class pcmanfm); do
        if xprop -id "$id" _NET_WM_WINDOW_TYPE | grep -q _NORMAL; then
          xdotool windowclose "$id"
          exit 0
        fi
      done
      sleep .25
    done
    echo "The panel's file manager launcher did not open a file window" >&2
    exit 1
  `], { user: "user", env: { DISPLAY: ":0", XAUTHORITY: "/run/user/1000/Xauthority" }, signal });
  assert.equal(files.exitCode, 0, files.stderr);
  console.log(menu.stdout.trim());

  const host = await vm.spawn("/bin/bash", ["-i", "/home/user/.local/share/neurodesk-arm64/bin/niftyreg_arm64-2_1_2.sh"], { user: "user", signal });
  const hostOutput = new Response(host.output).text();
  await host.write('ml is-loaded niftyreg_arm64/2.1.2 && test -z "$APPTAINER_CONTAINER" && command -v reg_jacobian && ml amide_arm64/1.0.6 && printf "HOST_%s_OK\\n" SHELL\nexit\n');
  assert((await hostOutput).includes("HOST_SHELL_OK"), "The normal menu shell could not combine two native modules");

  const terminal = await vm.spawn("/usr/local/libexec/neurodesk-container", ["shell", niftyReg], {
    user: "user", signal,
  });
  const terminalOutput = new Response(terminal.output).text();
  await terminal.write('printf "APPTAINER_PATH=%s\\n" "$APPTAINER_CONTAINER"\nexit\n');
  assert((await terminalOutput).includes(`APPTAINER_PATH=${mountPath}/containers/${niftyReg}/${niftyReg}.simg`));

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
