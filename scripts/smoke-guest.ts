import assert from "node:assert/strict";
import initSqlJs from "sql.js";
import { createKernel } from "unkernel/node";
import { Cvmfs } from "../src/cvmfs/filesystem.ts";
import { masterKey, mirrors, mountPath, repository } from "../src/repository.ts";

const signal = AbortSignal.timeout(240_000);
const image = process.argv[2] ?? "public/images/neurodesktop.erofs";
const vm = await createKernel({ distro: image, gpu: true, cpus: 4, display: { width: 1024, height: 768 }, memoryMiB: 4096, worker: true, signal });
const decoder = new TextDecoder();
let bootLog = "";
void vm.output.pipeTo(new WritableStream({
  write(bytes) { bootLog = (bootLog + decoder.decode(bytes, { stream: true })).slice(-16_000); },
})).catch(() => {});
try {
  const filesystem = await Cvmfs.open({ repository, mirrors, masterKey, sqlite: await initSqlJs() });
  await vm.mount(mountPath, filesystem, { readOnly: true });
  const catalog = await vm.exec("/usr/local/libexec/neurodesk-menu", [], { user: "user", signal });
  assert.equal(catalog.exitCode, 0, catalog.stderr);
  const command = (args: string[], user = "user") => vm.exec("/bin/bash", ["-c", ...args], { user, signal });
  const display = await command(["for ((i=0; i<60; i++)); do pgrep -x lxpanel >/dev/null && exit 0; sleep 0.5; done; exit 1"]);
  assert.equal(display.exitCode, 0, display.stderr);
  assert(vm.display?.mode, "Xorg did not enable the virtio-gpu scanout");
  assert(vm.evdev?.tabletOpen && vm.evdev.keyboardOpen, "Xorg did not open the input devices");
  const graphics = await command([`
    set -e
    for name in Xorg lxsession; do
      pid=$(pgrep -xo "$name")
      awk '/libLLVM|libgallium/ {print $NF}' "/proc/$pid/maps" | sort -u
    done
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
  console.log(`LXDE, Lmod and NiftyReg arm64 identity resampling passed through Apptainer ${runtime.stdout.trim()} and CVMFS revision ${filesystem.snapshot.revision}.`);
} catch (error) {
  console.error(bootLog);
  throw error;
} finally {
  await vm.stop();
}
