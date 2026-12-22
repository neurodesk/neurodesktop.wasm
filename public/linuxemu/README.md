# `linuxemu` Prebuilt Artifacts

Prebuilt WebAssembly runtime and static Linux `x86_64` binaries for the opt-in `linuxemu` (`x86_64` WebGPU Beta) runtime engine.

Keeping these artifacts checked in lets the GitHub Pages workflow (`.github/workflows/pages.yml`) deploy cleanly without requiring the Ren compiler in CI.

## Source Provenance

- **Emulator / WebGPU WM / `strace`:** `r2` branch `feat/linuxemu-webgpu-desktop`, commit `db8be3299978efed6ffc5578a4c1dafb8f4dcfdd`
- **Native X11 Desktop Apps (`neuro-term`, `neuro-files`):** [`scripts/x11-apps/`](../../scripts/x11-apps/) in this repository
- **Shell & Coreutils (`busybox`):** Static Linux `x86_64` BusyBox binary

## Artifacts

| File | Purpose |
|---|---|
| `linuxemu.wasm` | Single-vCPU growable WebAssembly module (16 MiB initial, lazy 4 MiB growth up to 512 MiB; used on iOS/mobile and as SMP fallback) |
| `linuxemu-smp.wasm` | Multi-vCPU WebAssembly Threads (`SharedArrayBuffer`) module with `vcpu.worker.mjs` (used on desktop) |
| `vcpu.worker.mjs` | Secondary vCPU worker script for SMP mode |
| `neuro-term` | Static `x86_64` pure-Ren X11 terminal emulator (`/run/ren-apps/neuro-term`) |
| `neuro-files` | Static `x86_64` pure-Ren X11 file manager (`/run/ren-apps/neuro-files`) |
| `strace` | Static `x86_64` pure-Ren `ptrace` syscall tracer (`/usr/bin/strace`) |
| `busybox` | Static `x86_64` BusyBox shell & coreutils (`/bin/busybox`) |

## Rebuild Commands

From the `r2` repository at commit `db8be3299978efed6ffc5578a4c1dafb8f4dcfdd`:

```sh
# Single-vCPU lazily-growing runtime
ren run scripts/build-linuxemu-wasm.ren -- -o <repo>/public/linuxemu/linuxemu.wasm

# Multi-vCPU SMP runtime
ren run scripts/build-linuxemu-smp-wasm.ren -- -o <repo>/public/linuxemu/linuxemu-smp.wasm

# Static x86_64 strace binary
ren build --target linux/amd64 --release -o <repo>/public/linuxemu/strace world/linuxemu/tools/strace.ren
```

From this repository (`scripts/x11-apps/`):

```sh
cd scripts/x11-apps
ren build --target linux/amd64 --release -o ../../public/linuxemu/neuro-term neuro_term.ren
ren build --target linux/amd64 --release -o ../../public/linuxemu/neuro-files neuro_files.ren
```
