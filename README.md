# Neurodesktop Web

A static Neurodesktop prototype that boots an arm64 Debian guest into LXDE. Xorg drives Unkernel’s virtio-gpu display, and the browser sends keyboard and pointer events through evdev. Xorg and LXDE use a private Mesa build with virgl for WebGL2 and softpipe for software rendering. Debian’s general-purpose Mesa and LLVM remain available in the guest, and applications launched through Apptainer use their container libraries. The browser batches guest scanout flushes and presents the latest image once per animation frame. The patch for the pinned Unkernel renderer is applied by npm during installation. On browsers with WebGPU, the guest also has a Vulkan device. The page and guest image can both be served by static hosting.

## Run locally

Use Node.js 24 or later, Docker with Buildx, and a browser with WebAssembly JSPI. The guest build runs on `linux/arm64`. An Apple Silicon or Linux arm64 Docker host can build it natively.

```sh
npm ci
sh guest/build.sh
npm run dev
```

Open the URL printed by Vite. The boot bar tracks kernel download, Linux startup, the signed catalog, and the LXDE panel. The browser draws the pointer immediately and fits a guest display of up to 1440 × 900 into the available space. Open Session in the top bar to see the allocated RAM, online vCPUs, signed CVMFS revision and guest log. The CVMFS control shows the active file. Hover for the response-body rate and request counts, or open it for the last 100 loaded paths. In-memory object hits and shared in-flight reads generate no additional requests. The browser HTTP cache can also serve a fetch. The guest requests 4096 MiB at boot and tries progressively smaller allocations if the browser rejects it. By default desktops use up to four vCPUs and touch devices and Firefox use up to two. Use `?cpus=2` to request a specific count. Multiple vCPUs need a secure, cross-origin isolated context. A service worker sets the isolation headers on static hosts such as Pages and reloads the page once. Browsers without shared-memory support use one vCPU.

Phones use the available safe area, with larger bottom-panel launchers and menu rows. The top-bar menu button and the bottom-panel launcher open a scrollable view of the LXDE menu. Search by tool, version or category, or filter by architecture. Terminals opened from applications start maximized on touch-first devices and resize with the on-screen keyboard. Tap **Keyboard** to type in the focused Linux window. The accessory row includes Esc, Tab, arrow keys and Ctrl for the next key. Tap **Done** to return to the full desktop.

Open **Neurodesk → All Applications** or browse by discipline. For example, **Neurodesk → Electrophysiology → sigviewer** includes the SigViewer GUI. The regular tool entry opens a guest shell with its module loaded, where commands can be combined with those from other modules. Historical builds have a separate submenu. In LXTerminal use `ml av`, `ml help niftyreg_arm64`, or `ml niftyreg`. The transparent command wrappers use Apptainer inside the guest.

Home, `/data`, `/mnt`, and `/neurodesktop-storage` are visible to container applications. In browsers with a directory picker, choose **Share folder** to give this session read/write access to a local folder at `/mnt/host`. Edits there are saved to the selected folder. Other guest changes last for the session.

Run `npm run build` after building the image to create `dist/`. Serve the directory on HTTPS with `.wasm` served as `application/wasm` and HTTP byte ranges enabled for `images/neurodesktop.erofs`.

The build records the compressed disk blocks used by a real LXDE boot and puts them in a single file in first-read order. The startup bar shows bytes received and the total size of that stream. The service worker can reuse it on subsequent visits when browser storage permits. Other disk blocks are fetched on demand. The build also packages the application menu for the signed CVMFS revision it observed. If the live revision changes, the guest regenerates the menu from CVMFS.

## Containers without the desktop

`containers.html` and `vscode.html` run Neurodesk containers without the desktop or the guest image. They boot Unkernel's built-in base system, mount CVMFS with the same client, and run a container by changing root into its expanded image on CVMFS. A memory layer over the image makes it writable, like `apptainer --writable-tmpfs`. Inside, the container sees `/proc`, `/dev`, a private `/tmp`, and `/data`, a workspace shared with the page and with every other container. Commands run through the image's `/.singularity.d/actions/exec`, so they get the same environment as `apptainer exec`. The pages use the same vCPU and memory settings as the desktop.

- `containers.html` lists every arm64 tool on CVMFS and opens a terminal in the chosen build. Its file explorer, tabs and editor work on `/data`. NiiVue opens volumes and meshes, CodeMirror edits text with syntax highlighting, and other tabs show Markdown, CSV, PDF and images. Jupyter notebooks run in any container with Python, through a small kernel (`src/container/kernel.py`) that uses the container's own `python3`. Tools with a Boutiques-style descriptor in `src/tools/` also get a form. Use `?container=fsl` to open a tool directly.
- Graphical apps open on a **Display** tab in `containers.html`. Their Launch buttons come from the GUI entries in Neurocommand's `apps.json`, and X programs started from a terminal (`DISPLAY=:0`) appear there too. The first launch starts Xorg and Openbox from the desktop's guest image, read on demand, on Unkernel's virtio-gpu display, with keyboard, mouse and resize. Xorg renders through WebGL2 where the browser has it. Apps render in software unless the page has `?appgpu=1`, because FSLeyes stopped updating on the virtio-gpu. Use `?gui=0` to boot without a display.
- `vscode.html` puts the same runtime behind a VS Code workbench (`@codingame/monaco-vscode-api`). It opens `/data` as the folder and offers container terminals, a Neurodesk containers view, notebooks, and NiiVue as the default editor for NIfTI.

Both pages can mount a local folder at `/data/<name>` (Chrome or Edge). A web server started inside a container, such as `qsmbly start`, opens in a tab. The site's single service worker, `isolation.js`, imports `guest-proxy.js`, which forwards those requests to the page that runs the guest. The same worker sets the cross-origin isolation headers. Files in `/data` last only as long as the tab, unless they are in a mounted folder. User programs run on Unkernel's emulated arm64 CPU, so heavy numerical work is slower than native, and the first use of a tool downloads its files from CVMFS.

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

**Applications** shows the dated arm64 and x86_64 builds from the mounted revision. Filter the list to applications that run here, have a locally saved archive, or are available only on x86_64. Tools with both architectures default to arm64. The command list comes from Neurocommand. **Open shell** and graphical launchers start inside the guest. Choosing an x86_64 build in Applications or LXDE opens a browser dialog linking to the [Neurodesk Play guide](https://neurodesk.org/getting-started/hosted/play/) and [local installation guide](https://neurodesk.org/getting-started/app/neurodeskapp/).

### Container archives

On first access to an arm64 image, the browser tries the matching dated `.simg` from Nectar and S3. It fetches compressed 4 MiB ranges on demand, shares concurrent reads and keeps fetched ranges in browser storage. The six most recently used ranges per image also stay in memory. The guest mounts the SquashFS partition read-only. Apptainer accesses that directory through its published CVMFS path. Catalogs, modulefiles, launchers and commands still come from signed CVMFS. If neither archive can be opened, the original CVMFS directory supplies the files. A fresh session checks the mirrors on first access. An open session retries on the next container launch after a five-minute cooldown. Selecting CVMFS explicitly keeps that build on CVMFS for the session. Updating mirror CORS takes effect without another Pages deployment.

**Save full archive** in Applications or in the streaming notification saves the compressed image in this browser’s origin-private file system. A save reuses cached ranges and requests the gaps. Cancelling preserves a resumable prefix when the mirror provides a stable validator. Saved images are available at the next boot. You can also choose a mirror, import the exact dated file, or switch a build to CVMFS. **CVMFS → Manage cache** lists the individually cached CVMFS objects in IndexedDB. Both stores are subject to the browser's origin quota. A new session still verifies the signed CVMFS catalog online.

Production works with static object storage. The bucket must permit the site origin to make GET and HEAD requests with a Range header, return HTTP 206 for byte ranges, and expose Content-Range, Content-Length and ETag to the browser. The default mirrors use HTTPS and a stable ETag to keep ranges from different object versions apart. To publish an additional static mirror with SHA-256 verification, place the archives in one directory, run `node scripts/index-archives.mjs <directory>`, and set `VITE_SIMG_INDEX` to the resulting index.json URL at build time.

For a tailnet preview while bucket CORS is being configured, run `node scripts/preview-archives.mjs 4198`, expose it on the existing preview with `tailscale serve --bg --https=8443 --set-path=/__neurodesk_archives http://127.0.0.1:4198`, and build the preview with `VITE_SIMG_PROXY=/__neurodesk_archives/ npm run build`. The proxy listens only on loopback and accepts archive reads from the two configured mirrors. The production build contacts the mirrors directly.

The driver implements the SHA-1 catalog format used by Neurodesk, including nested catalogs, symlinks, and chunked files. The guest uses Neurocommand’s published menu renderer, categories, visibility flags, terminal settings, icons, and supported MIME associations. Lmod exposes the signed arm64 modulefiles by category and adds compatibility entries for historical builds and short tool names. The current Unkernel build has Linux kernel module loading disabled. LXDE and Lmod use the drivers built into the kernel.

```sh
npm run smoke:desktop-stream
npm run smoke:cvmfs
npm run smoke:cache
npm run smoke:archive
npm run smoke:guest
npm run smoke:menu
```

The CVMFS smoke test uses the live Neurodesk repository. The guest smoke test checks Xorg scanout and input, four online CPUs, and NiftyReg identity resampling through Apptainer. The menu smoke test compares Lmod’s version list with the signed inventory, checks the running LXPanel menu cache, decodes its Neurodesk icons with GTK, loads a tool bundle, and launches the SigViewer desktop entry to verify its X11 window.
