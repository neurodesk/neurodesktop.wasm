# Neurodesktop Web

A static Neurodesktop prototype that boots an arm64 Debian guest into Openbox. The browser toolbar launches applications, Terminal and Files. Xorg drives Unkernel’s virtio-gpu display, and the browser sends keyboard and pointer events through evdev. Xorg uses a private Mesa build with virgl for WebGL2 and softpipe for software rendering. Debian’s general-purpose Mesa and LLVM remain available in the guest, and applications launched through Apptainer use their container libraries. The browser batches guest scanout flushes and presents the latest image once per animation frame. The patch for the pinned Unkernel renderer is applied by npm during installation. On browsers with WebGPU, the guest also has a Vulkan device. The page and guest image can both be served by static hosting.

## Run locally

Use Node.js 24 or later, Docker with Buildx, and a browser with WebAssembly JSPI. The guest build runs on `linux/arm64`. An Apple Silicon or Linux arm64 Docker host can build it natively.

```sh
npm ci
sh guest/build.sh
npm run dev
```

Open the URL printed by Vite. The boot bar tracks kernel download, Linux startup, and Openbox readiness. The bottom toolbar opens **Terminal**, **Files**, and **Applications**. The **Desktop ready** launcher appears whenever the desktop is ready and no guest windows are open. **Applications** populates as the signed catalog loads in the background. The browser draws the pointer immediately and fits a guest display of up to 1440 × 900 into the available space. Open Session in the bottom toolbar to see the allocated RAM, online vCPUs, signed CVMFS revision and guest log. The CVMFS control shows the active file. Hover for the response-body rate and request counts, or open it for the last 100 loaded paths. In-memory object hits and shared in-flight reads generate no additional requests. The browser HTTP cache can also serve a fetch. The guest requests 4096 MiB at boot and tries progressively smaller allocations if the browser rejects it. By default desktops use up to four vCPUs and touch devices and Firefox use up to two. Use `?cpus=2` to request a specific count. Multiple vCPUs need a secure, cross-origin isolated context. A service worker sets the isolation headers on static hosts such as Pages and reloads the page once. Browsers without shared-memory support use one vCPU.

Phones use the available safe area, with larger tap targets in the toolbar. Terminals start maximized on touch-first devices and resize with the on-screen keyboard. Tap **Keyboard** to type in the focused Linux window. The accessory row includes Esc, Tab, arrow keys and Ctrl for the next key. Tap **Done** to return to the full desktop.

Open **Applications** and search by name, version, or discipline to pick a build and open its GUI. Application terminals show startup progress in LXTerminal while their module or container loads. Published module shell entries open a guest shell with the selected module loaded. In **Terminal** use `ml av`, `ml help niftyreg_arm64`, or `ml niftyreg` once the catalog is ready. The transparent command wrappers use Apptainer inside the guest.

Home, `/data`, `/mnt`, and `/neurodesktop-storage` are visible to container applications. In browsers with a directory picker, choose **Share folder** to give this session read/write access to a local folder at `/mnt/host`. Edits there are saved to the selected folder. Other guest changes last for the session.

Run `npm run build` after building the image to create `dist/`. Serve the directory on HTTPS with `.wasm` served as `application/wasm` and HTTP byte ranges enabled for `images/neurodesktop.erofs`.

The build records the compressed disk blocks used by an Openbox boot and puts them in a single file in first-read order. The startup bar shows bytes received and the total size of that stream. The service worker can reuse it on subsequent visits when browser storage permits. Other disk blocks are fetched on demand. The build packages the application catalog separately for the signed CVMFS revision it observed. If the live revision changes, the guest regenerates the catalog from CVMFS.

## Containers without the desktop

`containers.html` and `vscode.html` run Neurodesk containers without the desktop or the guest image. They boot Unkernel's built-in base system, mount CVMFS with the same client, and run a container by changing root into its expanded image on CVMFS. A memory layer over the image makes it writable, like `apptainer --writable-tmpfs`. Inside, the container sees `/proc`, `/dev`, a private `/tmp`, and `/data`, a workspace shared with the page and with every other container. Commands run through the image's `/.singularity.d/actions/exec`, so they get the same environment as `apptainer exec`. The pages use the same vCPU and memory settings as the desktop.

- `containers.html` lists every arm64 tool on CVMFS and opens a terminal in the chosen build. Its file explorer, tabs and editor work on `/data`. NiiVue opens volumes and meshes, CodeMirror edits text with syntax highlighting, and other tabs show Markdown, CSV, PDF and images. Jupyter notebooks run in any container with Python, through a small kernel (`src/container/kernel.py`) that uses the container's own `python3`. Tools with a Boutiques-style descriptor in `src/tools/` also get a form. Use `?container=fsl` to open a tool directly.
- `vscode.html` puts the same runtime behind a VS Code workbench (`@codingame/monaco-vscode-api`). It opens `/data` as the folder and offers container terminals, a Neurodesk containers view, notebooks, and NiiVue as the default editor for NIfTI.
- `jupyter.html` hosts a full JupyterLite (JupyterLab) interface with a fast in-browser **Python (Pyodide)** kernel, a lazy-loaded **Neurodesk Container (Python)** kernel (with native Tab completion, Shift+Tab inspection, interactive Python `input()` / `getpass.getpass()` prompts—note shell subprocesses such as `!read` still read `/dev/null`—per-notebook container pinning via `metadata.neurodesk`, `module`/`ml`, `!ml`, `git`, `curl`, `wget`, `datalad`, and inline `ipyniivue`), a **Modules shell** terminal (`ml` / `module load` across containers, WebAssembly fast paths for `niimath`/`dcm2niix`, plus `git`, `curl`, `wget`, and `datalad`), an upgraded **NiiVue** file viewer & inline notebook renderer (layer switcher/visibility, window/level `Min`/`Max`, 4D frame scrubber, live drawn-ROI volume/intensity statistics, 4D voxel signal plot, opt-in linked crosshairs across split NiiVue tabs in the same JupyterLite session, and ROI drawing saved directly to `/data/*_roi.nii.gz`), a **Visual Git** sidebar (branches, stage/unstage/discard, inline unified diffs, commits, push/pull/fetch with memory-only token auth), an **OpenNeuro & BIDS Explorer** sidebar (including a **Local BIDS** metadata & sidecar-inheritance inspector that distinguishes partial local downloads from metadata errors), browser-native **DICOM → NIfTI** conversion (`@niivue/dcm2niix` WebAssembly), interactive **Boutiques Tool Forms** (`niimath`, `fsl bet`, `fsl flirt`, `fsl fast`, `dcm2niix`), **Guest Web Server / Port Forwarding** tabs, opt-in **OPFS `/data` persistence** & **CVMFS Cache Manager**, built-in **Neurodesk Tutorial** notebooks, **Share Session Link…** URL generator (`?container=`, `?notebook=`, `?data=`, `?repo=`, `?gitproxy=`), and `.tar.gz` workspace export all over the same `/data` workspace (`/drive` in Pyodide). Anonymous public `git clone`/`fetch`/`pull` fall back to `https://cors.isomorphic-git.org` when a remote denies browser CORS (override with `git config --global http.corsProxy <url>`; tokens and `git push` never use the public proxy). Files saved inside a mounted local folder persist on disk across sessions (re-mount the folder after reloading the page), or enable **Persist /data** to mirror in-memory `/data` files to browser OPFS across reloads. To build it locally, run `npm --prefix jupyter ci` and install `jupyter/requirements.txt` (Python 3.11+); `npm run build` then bundles `dist/jupyter/` automatically.

These pages can mount a local folder at `/data/<name>` (Chrome or Edge). A web server started inside a container, such as `qsmbly start`, opens in a tab. The site's single service worker, `isolation.js`, imports `guest-proxy.js`, which forwards those requests to the page that runs the guest. The same worker sets the cross-origin isolation headers. Because browsers only route subresource requests through a service worker for same-origin documents, guest web apps on single-origin static hosting run on the site's origin and share its storage/DOM—only open guest web servers you started and trust (JupyterLite prompts before opening a port). Files in `/data` last only as long as the tab, unless they are in a mounted folder or **Persist /data** (OPFS) is enabled. When enabled, `containers.html`, `vscode.html`, and `jupyter.html` share the same persisted `/data` workspace (with single-writer tab locking so a second open tab stays read-only until reloaded, and automatic flush when switching views via the top view switcher or VS Code's interface picker; abrupt tab closes or address-bar navigation flush best-effort; `index.html` Desktop remains a separate session). All three container views also share the IndexedDB CVMFS object cache with configurable LRU size budgets (`Auto`, `1 GiB`, `4 GiB`, or `Unlimited`) and on-demand pruning in JupyterLite's Storage & CVMFS Cache panel. User programs run on Unkernel's emulated arm64 CPU, so heavy numerical work is slower than native, and the first use of a tool downloads its files from CVMFS.

The desktop and container pages use the Unkernel SDK from the Vbitz fork, pinned by release URL and checksum in the npm lockfile. This build includes the ARM64 floating-point JIT changes from Ashley Stewart’s prototype and the subsequent niimath optimisations. [SDK release](https://github.com/Vbitz/unkernel/releases/tag/neurodesk-sdk-654d4ee) · [SDK source at the packaged revision](https://github.com/Vbitz/unkernel/tree/654d4ee27a8e40b8d9021ef6047c7c1ebbc48c8b) · [Upstream pull request](https://github.com/pithings/unkernel/pull/151)

The arm64 niimath 1.0.20261016 build can stream its default `.nii.gz` output through the browser’s gzip compressor in both the desktop and the container pages. niimath still processes the image in the guest. Set `NIIMATH_GZ_LEVEL=6` inside the container to reproduce its built-in gzip output, or set another level from 1 to 9.

### Modules shell

The terminal on `containers.html` has two modes. **Container**, the default, is a shell inside the selected build. **Modules** is busybox `ash` in the base system, outside every container, starting in `/data`, with Lmod's `module` and `ml`:

```sh
module avail niimath          # every arm64 tool/version on CVMFS; D default, L loaded, W WebAssembly
module spider fsl             # search; module spider fsl/6.0.7.24 lists its commands
module load niimath fsl       # the newest builds; fsl/6.0.7.23 or fsl_6.0.7.23 pick a version
module list                   # 1) niimath/1.0.20261016 (wasm)  2) fsl/6.0.7.24
niimath mni152.nii.gz -s 1 s.nii.gz && fslstats s.nii.gz -M
module unload fsl; module purge; ml   # ml alone lists, ml name loads, ml -name unloads
```

Loading a module prepares its container root once and puts a directory of wrappers on `PATH`, one for each command in the build's `commands.txt`, as transparent-singularity does. Each wrapper runs `chroot <root> /.singularity.d/actions/exec <command> "$@"` from the same directory, so arguments, exit status, stdin, stdout and stderr behave as for a local program, and pipes between tools work. `module` is a shell function that evals what the `_module` host command (`src/container/modules.ts`) prints. The loaded modules live in the shell's environment (`LOADEDMODULES`, `PATH`). A version with no arm64 build loads the nearest newer one, with a note. In the tool panel, "Load module" types `module load <tool>/<version>` for the selected build.

Containers share only `/data`. Paths there are the same in every container, so pass files between tools through `/data`. Each container's `/tmp`, home and installed files are its own.

Tools with an upstream-maintained WebAssembly build run on the page instead, in a Web Worker on the same `/data` files, when the loaded container has the same version: `niimath` from `@niivue/niimath` 1.4.20261114 (niimath v1.0.20261016) and `dcm2niix` from `@niivue/dcm2niix` 1.4.20261029 (dcm2niix v1.0.20261029). `module load` says which runner it uses, and `module list` marks these modules `(wasm)`. Whatever the WebAssembly build cannot do runs in the container: reading stdin, files outside `/data`, help and version output, and `dcm2niix -r` or `-g`. `NEURODESK_NO_WASM=1` always uses the container (`src/container/wasm.ts`).

## GitHub Pages

The Pages workflow builds the arm64 guest and the site on pushes to `main`. It publishes the contents of `dist/`, including the guest image, as a GitHub Pages artifact. The image is generated in CI and stays out of Git. Set the Pages source to **GitHub Actions** when using this workflow in another repository.

## CVMFS

The TypeScript client verifies the Neurodesk repository whitelist, publisher certificate, signed manifest, and content hashes. It pins one signed revision per mount and reads SQLite catalogs and file objects lazily over HTTPS. Multi-chunk reads fetch up to six overlapping chunks concurrently. Sequential small reads can warm the next chunk near a boundary. Unkernel mounts the filesystem read-only at `/cvmfs/neurodesk.ardc.edu.au` using 9P over vsock. Browser fetches use the Brisbane and Perth mirrors directly.

**Applications** shows the dated arm64 and x86_64 builds from the mounted revision. Filter the list to applications that run here, have a locally saved archive, or are available only on x86_64. Tools with both architectures default to arm64. The command list comes from Neurocommand. **Open shell** and graphical launchers start inside the guest. Choosing an x86_64 build opens a browser dialog linking to the [Neurodesk Play guide](https://neurodesk.org/getting-started/hosted/play/) and [local installation guide](https://neurodesk.org/getting-started/app/neurodeskapp/).

### Container archives

On first access to an arm64 image, the browser streams the matching dated `.simg` directly from the Neurocontainers S3 bucket. It fetches compressed 512 KiB ranges on demand and shares concurrent reads. Indexed mirrors use their published 4 MiB verification blocks. Fetched ranges can be cached in browser storage, and up to 24 MiB of recent ranges per image stay in memory. The guest mounts the SquashFS partition read-only. Apptainer accesses that directory through its published CVMFS path. Catalogs, modulefiles, launchers and commands still come from signed CVMFS. If the archive cannot be opened, the original CVMFS directory supplies the files. A fresh session checks the mirror on first access. An open session retries on the next container launch after a five-minute cooldown. Selecting CVMFS explicitly keeps that build on CVMFS for the session.

**Save full archive** in Applications or in the streaming notification saves the compressed image in this browser’s origin-private file system. A save reuses cached ranges and requests the gaps. Cancelling preserves a resumable prefix when the mirror provides a stable validator. Saved images are available at the next boot. You can also import the exact dated file, or switch a build to CVMFS. **CVMFS → Manage cache** lists the individually cached CVMFS objects in IndexedDB. Both stores are subject to the browser's origin quota. A new session still verifies the signed CVMFS catalog online.

The S3 bucket permits any origin to make GET and HEAD requests with a Range header, returns HTTP 206 for byte ranges, and exposes Content-Range, Content-Length and ETag. Any additional static mirror must do the same for the site origin. A strong ETag keeps ranges from different object versions apart. To publish an additional static mirror with SHA-256 verification, place the archives in one directory, run `node scripts/index-archives.mjs <directory>`, and set `VITE_SIMG_INDEX` to the resulting index.json URL at build time.

The driver implements the SHA-1 catalog format used by Neurodesk, including nested catalogs, symlinks, and chunked files. The guest uses Neurocommand’s published desktop entry renderer, visibility flags, terminal settings, icons, and supported MIME associations. Lmod exposes the signed arm64 modulefiles and adds compatibility entries for historical builds and short tool names. The current Unkernel build has Linux kernel module loading disabled. The guest uses the drivers built into the kernel.

```sh
npm run smoke:desktop-stream
npm run smoke:cvmfs
npm run smoke:cache
npm run smoke:archive
npm run smoke:guest
npm run smoke:menu
npm run smoke:jupyter
```

The CVMFS smoke test uses the live Neurodesk repository. The guest smoke test checks Xorg scanout and input, Terminal and Files launching before CVMFS, four online CPUs, and NiftyReg identity resampling through Apptainer. The menu smoke test compares Lmod’s version list with the signed inventory, checks the published entries and their icons, loads a tool bundle, and launches the SigViewer desktop entry to verify its X11 window. The JupyterLite smoke test (`npm run smoke:jupyter`) runs against a built `dist/` using `uv` and Playwright Chromium (install once with `uv run --with playwright playwright install chromium`).
