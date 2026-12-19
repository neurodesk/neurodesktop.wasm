# Phase 1 Measurement Spike: FSL arm64 on Neurodesktop WebAssembly (`ContainerRuntime`)

- **Date:** 2026-12-19
- **CVMFS revision:** `71443`
- **FSL arm64 build tested:** `fsl_arm64_6.0.7.24_20261202` (3 arm64 builds on CVMFS: `6.0.7.24_20261202`, `6.0.7.24_20261128`, `6.0.7.23_20261013`)
- **FSL arm64 `.simg` archive (S3 HEAD):**
  - URL: `https://neurocontainers.s3.us-east-2.amazonaws.com/fsl_arm64_6.0.7.24_20261202.simg`
  - Size: **`5,616,156,672 bytes` (`5,355.98 MiB` / `5.23 GiB`)**
  - ETag: `"febb73ada8cf8f18191d28134514e2a6-670"` (multipart), `x-amz-version-id: null`, `Accept-Ranges: bytes`
- **Host hardware:** Linux x86_64, 16 logical CPUs, Node.js `v24.19.0`, HeadlessChrome `161.0.8219.4`, Firefox `162.0.1`
- **Reproducible scripts:**
  - Node/Unkernel harness: `scripts/bench-fsl-spike.ts`
  - Real-browser Playwright harness (Chromium & Firefox): `scripts/bench-fsl-browser.py`

## Pre-Committed Go/No-Go Thresholds (Set Before Running)

| Criterion | GO | CONDITIONAL | NO-GO |
| --- | --- | --- | --- |
| First-use download per tool (cold) | `<= 250 MiB` | `250–500 MiB` | `> 500 MiB` |
| `bet` warm (2mm T1w `91×109×91`) | `<= 30 s` | `30–90 s` | `> 90 s` |
| `flirt` warm (12-DOF, 2mm `91×109×91`) | `<= 60 s` | `60–180 s` | `> 180 s` |
| `fast` warm (3-class, 2mm `91×109×91`) | `<= 180 s` | `180–420 s` | `> 420 s` |
| `mcflirt` warm (4D EPI `46×55×46×30`) | `<= 90 s` | `90–240 s` | `> 240 s` |
| `dtifit` warm (4D DWI `46×55×46×7`) | `<= 45 s` | `45–150 s` | `> 150 s` |
| Peak memory | Runs within `<= 2048 MiB` guest RAM and `<= 3.0 GiB` browser RSS without OOM | — | OOM / `> 3.0 GiB` |
| Browser compatibility | End-to-end pass in both Chromium and Firefox | — | Fails in either |

## Results

### 1. Node/Unkernel (`4 vCPUs`, `2048 MiB` guest RAM)

Test inputs were constructed on the host from FSL's `MNI152_T1_2mm*.nii.gz` templates (zero guest Python fetched) so first-use download bytes reflect only the C++ binaries and shared libraries.

| Tool | Source | Input | Cold time | Warm time | Cold download (reqs) | Peak RSS | Time verdict | Download verdict |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| `dtifit` | CVMFS | `46×55×46×7` DWI | `37.61 s` | **`14.06 s`** (`11.51 s` after `mcflirt`) | `12.72 MiB` (20) | `868.35 MiB` | **GO** | **GO** |
| `bet` | `.simg` stream | `91×109×91` 2mm T1w | `62.30 s` | **`36.25 s`** | `33.00 MiB` (66 HTTP 206) | `715.54 MiB` | **CONDITIONAL** | **GO** |
| `bet` | CVMFS | `91×109×91` 2mm T1w | `71.56 s` | **`57.24 s`** | `16.21 MiB` (67) | `842.27 MiB` | **CONDITIONAL** | **GO** |
| `mcflirt` | CVMFS | `46×55×46×30` EPI (30 vols) | `278.14 s` | **`306.16 s`** | `47.56 MiB` (23) | `913.25 MiB` | **NO-GO** | **GO** |
| `fast` | CVMFS | `91×109×91` 2mm T1w brain | **`> 423 s`** (hit 450 s cap) | — | — | — | **NO-GO** | — |
| `flirt` | CVMFS | `91×109×91` 2mm 12-DOF | **`> 569 s`** (still running) | — | — | — | **NO-GO** | — |

### 2. Real Browsers (`containers.html?container=fsl&gui=0`, CVMFS)

Both Chromium 161 and Firefox 162 had `crossOriginIsolated: true`, `hasSharedArrayBuffer: true`, and `hasWasmJSPI: true`.

| Metric | Chromium 161 (`4 vCPUs`, `3987 MiB` guest) | Firefox 162 (`2 vCPUs`, `4006 MiB` guest) |
| --- | ---: | ---: |
| Boot + FSL shell ready | `19.55 s` (`55.15 MiB`) | `48.81 s` (`54.59 MiB`) |
| `bet` cold (`MNI152_T1_2mm`) | `59.47–70.16 s` (`+12.96 MiB`, 59 reqs) | `139.80 s` (`+15.16 MiB`, 67 reqs) |
| `bet` warm (`MNI152_T1_2mm`) | **`43.27–51.66 s`** (`0 MiB`) | **`46.17 s`** (`0 MiB`) |
| `mcflirt` cold (`46×55×46×10`, 10 vols) | `131.16 s` (`+4.08 MiB` incremental) | `149.95 s` (`+4.08 MiB` incremental) |
| `mcflirt` warm (`46×55×46×10`, 10 vols) | **`140.52 s`** (~14.1 s/vol) | **`143.26 s`** (~14.3 s/vol) |
| `flirt` cold (`MNI152_T1_2mm`, 12-DOF) | **`> 418 s`** (cancelled > 2× NO-GO) | not run (already > 2× NO-GO in Chrome/Node) |
| Peak browser process-tree RSS | **`1,277–1,306 MiB`** (JS heap `189.78 MiB`) | **`1,683.22 MiB`** |
| Console errors | 2 transient CVMFS mirror HTTP 521 (auto-failed over) | `0` |

## Overall Phase 1 Verdict: **NO-GO for general FSL container-backed webapps (Path 1)**

1. **Downloads & Memory PASS decisively:** Lazy CVMFS / `.simg` byte-range streaming is remarkably efficient—pulling only **`13–48 MiB`** per tool out of a **`5.23 GiB`** FSL `.simg` archive, and browser process-tree RSS stayed at **`1.28–1.68 GiB`** (well below 3.0 GiB) in both Chromium and Firefox with zero OOMs.
2. **Emulated arm64 compute FAILS the latency gate for core iterative FSL tools:**
   - **3 of 5 tested FSL tools (`flirt`, `fast`, `mcflirt`) hit hard `NO-GO`** even on coarse 2mm templates (`91×109×91`) and tiny 4mm-like EPI volumes (`46×55×46`): `flirt` > 7–9.5 min, `fast` > 7 min, `mcflirt` ~14 s/vol (~5 min for 30 vols, ~23 min for a realistic 100-vol BOLD).
   - **`bet`** lands in **CONDITIONAL** (`43–52 s` warm in browsers on 2mm T1w; a standard 1mm T1w has 8× more voxels) — far slower than native WebAssembly/WebGPU brain extraction already shipped in `webapps`.
   - **`dtifit`** (closed-form linear least squares) is the only **GO** (`11.5–14.1 s` warm on 7-dir EPI), showing that **only lightweight, non-iterative C/C++ utilities** (tensor fits, header/stats tools, mask/math helpers, lightweight CLIs) are interactively viable under arm64 emulation today.
3. **Offline archive size blocker confirmed:** `fsl_arm64_6.0.7.24_20261202.simg` is **`5.23 GiB`** and lacks S3 version IDs—making offline Electron desktop bundling of a single FSL `.simg` nearly as large as the entire existing cross-platform model pack (~6 GB).

### Concrete Decision Following Pre-Committed Gate

- **Stop Path 1 as a general FSL / heavy-CLI webapp backend.** Do not extract `@neurodesk/container-runtime` into `webapps` for iterative registration/segmentation/motion-correction tools (`flirt`, `fast`, `mcflirt`)—native Emscripten WASM, Rust WASM, or WebGPU remains the right architecture for `webapps`.
- **Keep `neurodesktop.wasm` on its own origin** as the interactive full-environment / notebook / terminal companion where minutes-long background jobs and live CVMFS streaming are expected, connected cleanly via the Phase 0 `/catalog.json` feed.
- **Re-evaluate only if** a high-value tool is lightweight/non-iterative (like `dtifit`-class CLIs where warm runtime is `< 30 s` and `< 50 MiB` CVMFS) **or** when Unkernel JIT performance improves by ~5–10× on scalar/FP C++ loops.
