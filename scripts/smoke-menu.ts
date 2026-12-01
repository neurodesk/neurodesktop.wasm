import assert from "node:assert/strict";
import initSqlJs from "sql.js";
import { createKernel } from "unkernel/node";
import { Cvmfs } from "../src/cvmfs/filesystem.ts";
import { masterKey, mirrors, mountPath, niftyReg, repository } from "../src/repository.ts";
import { connectDesktop } from "../src/vnc.ts";

const signal = AbortSignal.timeout(120_000);
const vm = await createKernel({
  distro: "public/images/neurodesktop.erofs", memoryMiB: 1024, worker: true, signal,
});
void vm.output.pipeTo(new WritableStream({ write() {} })).catch(() => {});

try {
  const fs = await Cvmfs.open({ repository, mirrors, masterKey, sqlite: await initSqlJs() });
  const builds = (await fs.readdir("/containers"))
    .filter(({ name, type }) => type === "dir" && /(?:_arm64_[^_]+|_[^_]+_arm64)_\d{8}$/.test(name))
    .map(({ name }) => `${name}-shell.desktop`).sort();
  assert(builds.length > 0);
  await vm.mount(mountPath, fs, { readOnly: true });
  const menu = await vm.exec("/usr/local/libexec/neurodesk-menu", [], { user: "user", signal });
  assert.equal(menu.exitCode, 0, menu.stderr);
  const collected = await vm.exec("/usr/bin/python3", ["-c", `
import xml.etree.ElementTree as ET
from pathlib import Path

tree = ET.parse(Path.home() / '.config/menus/applications-merged/neurodesk-arm64.menu')
for entry in tree.iter('Filename'):
    if entry.text.endswith('-shell.desktop'):
        print(entry.text)
  `], { user: "user", signal });
  assert.equal(collected.exitCode, 0, collected.stderr);
  assert.deepEqual(collected.stdout.trim().split("\n").sort(), builds);
  const cache = await vm.exec("/bin/sh", ["-c", `
    set -e
    output=$(mktemp)
    trap 'rm -f "$output"' EXIT
    /usr/lib/menu-cache/menu-cache-gen -i applications.menu -o "$output"
    cat "$output"
  `], { user: "user", signal, env: { XDG_MENU_PREFIX: "lxde-" } });
  assert.equal(cache.exitCode, 0, cache.stderr);
  const installed = cache.stdout.split("\n").filter((line) => line.endsWith("-shell.desktop"));
  assert.deepEqual(installed.map((line) => line.replace(/^[-+]/, "")).sort(), builds);
  console.log(menu.stdout.trim());

  const terminal = await vm.spawn("/usr/local/libexec/neurodesk-container", ["shell", niftyReg], {
    user: "user", signal,
  });
  const terminalOutput = new Response(terminal.output).text();
  await terminal.write('printf "APPTAINER_PATH=%s\\n" "$APPTAINER_CONTAINER"\nexit\n');
  assert((await terminalOutput).includes(`APPTAINER_PATH=${mountPath}/containers/${niftyReg}/${niftyReg}.simg`));

  await using desktop = await connectDesktop(vm, signal);
  const gui = await vm.exec("/bin/bash", ["-c", `
    set -eu
    export DISPLAY=:0 XAUTHORITY=/run/user/1000/Xauthority
    launcher=$(find "$HOME/.local/share/neurodesk-arm64/launchers" -name 'sigviewer_arm64_0.6.4_20261024-gui-*.desktop' -print -quit)
    test -n "$launcher"
    read -r -a args < <(sed -n 's/^Exec=//p' "$launcher")
    # Use the menu command directly so any launch error reaches this check.
    "\${args[0]}" exec "\${args[@]:2}" >/tmp/neurodesk-sigviewer.log 2>&1 &
    app=$!
    trap 'kill "$app" 2>/dev/null || true' EXIT
    for ((i = 0; i < 150; i++)); do
      for window in $(xprop -root _NET_CLIENT_LIST | grep -oE '0x[a-f0-9]+'); do
        info=$(xprop -id "$window" WM_CLASS _NET_WM_NAME)
        if grep -q '"sigviewer"' <<<"$info" && xwininfo -id "$window" | grep -q 'Map State: IsViewable'; then
          printf '%s\n' "$info"
          exit 0
        fi
      done
      kill -0 "$app" 2>/dev/null || break
      sleep 0.5
    done
    xwininfo -root -tree >&2
    cat /tmp/neurodesk-sigviewer.log >&2
    exit 1
  `], { user: "user", signal });
  assert.equal(gui.exitCode, 0, gui.stderr);
  console.log(gui.stdout.trim());
} finally {
  await vm.stop();
}
