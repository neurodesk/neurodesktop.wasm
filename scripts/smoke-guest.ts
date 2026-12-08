import assert from "node:assert/strict";
import initSqlJs from "sql.js";
import { createKernel } from "unkernel/node";
import { Cvmfs } from "../src/cvmfs/filesystem.ts";
import { installNiimathGzip, niimathBuild } from "../src/container/niimath-gzip.ts";
import { launchDesktopEntry, waitForDesktop } from "../src/desktop-session.ts";
import { masterKey, mirrors, mountPath, repository } from "../src/repository.ts";

const signal = AbortSignal.timeout(240_000);
const image = process.argv[2] ?? "public/images/neurodesktop.erofs";
const vm = await createKernel({ distro: image, cmdline: "console=hvc0 rdinit=/init neurodesktop.touch=1",
  gpu: true, cpus: 4, display: { width: 1024, height: 768 }, memoryMiB: 4096, worker: true, signal });
const decoder = new TextDecoder();
let bootLog = "";
void vm.output.pipeTo(new WritableStream({
  write(bytes) { bootLog = (bootLog + decoder.decode(bytes, { stream: true })).slice(-16_000); },
})).catch(() => {});
try {
  const command = (args: string[], user = "user") => vm.exec("/bin/bash", ["-c", ...args], { user, signal });
  await waitForDesktop(vm, signal);
  const display = await command(["pgrep -x openbox && ! pgrep -x 'lxpanel|lxsession|pcmanfm|lxterminal'"]);
  assert.equal(display.exitCode, 0, display.stderr);
  assert(vm.display?.mode, "Xorg did not enable the virtio-gpu scanout");
  assert(vm.evdev?.tabletOpen && vm.evdev.keyboardOpen, "Xorg did not open the input devices");
  const graphics = await command([`
    set -e
    pid=$(pgrep -xo Xorg)
    awk '/libLLVM|libgallium/ {print $NF}' "/proc/$pid/maps" | sort -u
  `], "root");
  assert.equal(graphics.exitCode, 0, graphics.stderr);
  assert.match(graphics.stdout, /\/usr\/local\/lib\/neurodesktop\/mesa\/lib\/libgallium-/);
  assert.doesNotMatch(graphics.stdout, /libLLVM|\/usr\/lib\/aarch64-linux-gnu\/libgallium/);
  const cpus = await command(["getconf _NPROCESSORS_ONLN"]);
  assert.equal(cpus.stdout.trim(), "4");
  const vnc = await command(["command -v Xtigervnc || pgrep -x Xtigervnc"]);
  assert.equal(vnc.exitCode, 1);
  const uname = await command(["uname -m"]);
  assert.equal(uname.stdout.trim(), "aarch64");
  const runtime = await vm.exec("/usr/bin/apptainer", ["version"], { user: "user", signal });
  assert.equal(runtime.exitCode, 0, runtime.stderr);
  assert.match(runtime.stdout.trim(), /^1\.5\.5\b/);

  // Use the same launch path as the browser while CVMFS is still offline.
  const env = { DISPLAY: ":0", XAUTHORITY: "/run/user/1000/Xauthority" };
  await launchDesktopEntry(vm, "/usr/share/applications/lxterminal.desktop", signal);
  await launchDesktopEntry(vm, "/usr/share/applications/pcmanfm.desktop", signal);
  const windows = await vm.exec("/bin/bash", ["-ec", `
    terminal=$(xdotool search --sync --onlyvisible --class '^lxterminal$' | head -n1)
    files=$(xdotool search --sync --onlyvisible --class '^pcmanfm$' | head -n1)
    state=$(xprop -id "$terminal" _NET_WM_STATE)
    grep -qw _NET_WM_STATE_MAXIMIZED_VERT <<<"$state"
    grep -qw _NET_WM_STATE_MAXIMIZED_HORZ <<<"$state"
    xprop -id "$files" _NET_WM_WINDOW_TYPE | grep -qw _NET_WM_WINDOW_TYPE_NORMAL
  `], { user: "user", env, signal });
  assert.equal(windows.exitCode, 0, windows.stderr || "Terminal and Files must open before the catalog is ready");
  const earlyShell = vm.exec("/bin/bash", ["-ic", `
    set -e
    test ! -e "$HOME/.local/share/neurodesk-arm64"
    touch "$XDG_RUNTIME_DIR/early-shell-ready"
    until test -e "$HOME/.local/share/neurodesk-arm64/aliases.lua"; do sleep .2; done
    module load niftyreg
    command -v reg_aladin
  `], { user: "user", env: { XDG_RUNTIME_DIR: "/run/user/1000" }, timeout: 200_000, signal });
  void earlyShell.catch(() => {});
  const shellReady = await command(["until test -f /run/user/1000/early-shell-ready; do sleep .2; done"]);
  assert.equal(shellReady.exitCode, 0, shellReady.stderr);
  const filesystem = await Cvmfs.open({ repository, mirrors, masterKey, sqlite: await initSqlJs() });
  assert(await installNiimathGzip(vm, "apptainer"));
  const compressor = vm.commands.get("neurodesk-gzip")!;
  let compressed = 0;
  await vm.addCommand("neurodesk-gzip", async ctx => {
    const result = await compressor(ctx);
    compressed++;
    return result;
  });
  await vm.mount(mountPath, filesystem, { readOnly: true });
  const catalog = await vm.exec("/usr/local/libexec/neurodesk-menu", [], { user: "user", signal });
  assert.equal(catalog.exitCode, 0, catalog.stderr);
  const lateModules = await earlyShell;
  assert.equal(lateModules.exitCode, 0, lateModules.stderr);
  assert.match(lateModules.stdout, /reg_aladin/);

  const result = await command(["source /usr/local/lib/neurodesktop-profile; module load niftyreg && reg_aladin --help"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /Usage:.*reg_aladin/);

  // A small NIfTI-1 volume with known voxel values and an identity affine.
  const voxelCount = 8 ** 3;
  const input = Buffer.alloc(352 + voxelCount);
  input.writeInt32LE(348, 0);
  for (const [index, dimension] of [3, 8, 8, 8, 1, 1, 1, 1].entries()) input.writeInt16LE(dimension, 40 + index * 2);
  input.writeInt16LE(2, 70);
  input.writeInt16LE(8, 72);
  for (let i = 0; i < 8; i++) input.writeFloatLE(1, 76 + i * 4);
  input.writeFloatLE(352, 108);
  input.writeFloatLE(1, 112);
  input[123] = 2;
  input.writeInt16LE(1, 254);
  for (const offset of [280, 300, 320]) input.writeFloatLE(1, offset);
  input.write("n+1\0", 344);
  for (let i = 0; i < voxelCount; i++) input[352 + i] = i % 251;

  const resample = await vm.exec("/bin/bash", ["-c", `
    set -e
    cd /neurodesktop-storage
    cat > input.nii
    source /usr/local/lib/neurodesktop-profile
    module load niftyreg
    reg_resample -ref input.nii -flo input.nii -res output.nii -inter 0 >&2
    cat output.nii
  `], { user: "user", signal, input, encoding: "buffer" });
  assert.equal(resample.exitCode, 0, Buffer.from(resample.stderr).toString());
  const output = Buffer.from(resample.stdout);
  assert.equal(output.readInt16LE(70), 2);
  const outputOffset = output.readFloatLE(108);
  assert.deepEqual(output.subarray(outputOffset, outputOffset + voxelCount), input.subarray(352));
  // Exercise the same published wrapper that a desktop module puts on PATH.
  const gzip = await command([`
    set -eo pipefail
    cd /neurodesktop-storage
    source /usr/local/lib/neurodesktop-profile
    module load niimath/${niimathBuild.split("_")[2]}
    niimath input.nii -add 1 accelerated.nii.gz
    APPTAINERENV_NIIMATH_GZ_LEVEL=6 niimath input.nii -add 1 reference.nii.gz
    gzip -dc accelerated.nii.gz > accelerated.nii
    gzip -dc reference.nii.gz | cmp - accelerated.nii
  `]);
  assert.equal(gzip.exitCode, 0, gzip.stderr);
  assert.equal(compressed, 1, "Only the default niimath write should use the host compressor");
  console.log(`Openbox, Terminal and Files started before CVMFS. Lmod, NiftyReg identity resampling and niimath gzip passed through Apptainer ${runtime.stdout.trim()} and CVMFS revision ${filesystem.snapshot.revision}.`);
} catch (error) {
  console.error(bootLog);
  throw error;
} finally {
  await vm.stop();
}
