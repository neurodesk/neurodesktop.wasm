# Neurodesktop Web

A static Neurodesktop prototype that boots an arm64 Debian guest into LXDE. Xorg drives Unkernel’s virtio-gpu display, and the browser sends keyboard and pointer events through evdev. Mesa renders GL through WebGL2. The browser batches guest scanout flushes and presents the latest image once per animation frame. The patch for the pinned Unkernel renderer is applied by npm during installation. On browsers with WebGPU, the guest also has a Vulkan device. The page and guest image can both be served by static hosting.

## Run locally

Use Node.js 24 or later, Docker with Buildx, and a browser with WebAssembly JSPI. The guest build runs on `linux/arm64`. An Apple Silicon or Linux arm64 Docker host can build it natively.

```sh
npm ci
sh guest/build.sh
npm run dev
```

Open the URL printed by Vite. The boot bar tracks kernel download, Linux startup, the signed catalog, and the LXDE panel. The browser draws the pointer immediately and fits a guest display of up to 1440 × 900 into the available space. Open Session in the top bar to see the allocated RAM, online vCPUs, signed CVMFS revision and guest log. The CVMFS control shows the active file. Hover for the response-body rate and request counts, or open it for the last 100 loaded paths. In-memory object hits and shared in-flight reads generate no additional requests. The browser HTTP cache can also serve a fetch. The guest requests 4096 MiB at boot and tries progressively smaller allocations if the browser rejects it. By default desktops use up to four vCPUs and touch devices and Firefox use up to two. Use `?cpus=2` to request a specific count. Multiple vCPUs need a secure, cross-origin isolated context. A service worker sets the isolation headers on static hosts such as Pages and reloads the page once. Browsers without shared-memory support use one vCPU.

Open **Neurodesk → All Applications** or browse by discipline. For example, **Neurodesk → Electrophysiology → sigviewer** includes the SigViewer GUI. The regular tool entry opens a guest shell with its module loaded, where commands can be combined with those from other modules. Historical builds have a separate submenu. In LXTerminal use `ml av`, `ml help niftyreg_arm64`, or `ml niftyreg`. The transparent command wrappers use Apptainer inside the guest.

Home, `/data`, `/mnt`, and `/neurodesktop-storage` are visible to container applications. In browsers with a directory picker, choose **Share folder** to give this session read/write access to a local folder at `/mnt/host`. Edits there are saved to the selected folder. Other guest changes last for the session.

Run `npm run build` after building the image to create `dist/`. Serve the directory on HTTPS with `.wasm` served as `application/wasm` and HTTP byte ranges enabled for `images/neurodesktop.erofs`.

## Containers without the desktop

`containers.html` and `vscode.html` run Neurodesk containers without the desktop or the guest image. They boot Unkernel's built-in base system, mount CVMFS with the same client, and run a container by changing root into its expanded image on CVMFS. A memory layer over the image makes it writable, like `apptainer --writable-tmpfs`. Inside, the container sees `/proc`, `/dev`, a private `/tmp`, and `/data`, a workspace shared with the page and with every other container. Commands run through the image's `/.singularity.d/actions/exec`, so they get the same environment as `apptainer exec`. The pages use the same vCPU and memory settings as the desktop.

- `containers.html` lists every arm64 tool on CVMFS and opens a terminal in the chosen build. Its file explorer, tabs and editor work on `/data`. NiiVue opens volumes and meshes, CodeMirror edits text with syntax highlighting, and other tabs show Markdown, CSV, PDF and images. Jupyter notebooks run in any container with Python, through a small kernel (`src/container/kernel.py`) that uses the container's own `python3`. Tools with a Boutiques-style descriptor in `src/tools/` also get a form. Use `?container=fsl` to open a tool directly.
- `vscode.html` puts the same runtime behind a VS Code workbench (`@codingame/monaco-vscode-api`). It opens `/data` as the folder and offers container terminals, a Neurodesk containers view, notebooks, and NiiVue as the default editor for NIfTI.

Both pages can mount a local folder at `/data/<name>` (Chrome or Edge). A web server started inside a container, such as `qsmbly start`, opens in a tab. The site's single service worker, `isolation.js`, imports `guest-proxy.js`, which forwards those requests to the page that runs the guest. The same worker sets the cross-origin isolation headers. Files in `/data` last only as long as the tab, unless they are in a mounted folder. User programs run on Unkernel's emulated arm64 CPU, so heavy numerical work is slower than native, and the first use of a tool downloads its files from CVMFS.

## GitHub Pages

The Pages workflow builds the arm64 guest and the site on pushes to `main`. It publishes the contents of `dist/`, including the guest image, as a GitHub Pages artifact. The image is generated in CI and stays out of Git. Set the Pages source to **GitHub Actions** when using this workflow in another repository.

## CVMFS

The TypeScript client verifies the Neurodesk repository whitelist, publisher certificate, signed manifest, and content hashes. It pins one signed revision per mount and reads SQLite catalogs and file objects lazily over HTTPS. Reads of chunked files fetch only the overlapping chunks. Unkernel mounts the filesystem read-only at `/cvmfs/neurodesk.ardc.edu.au` using 9P over vsock. Browser fetches use the Brisbane and Perth mirrors directly.

The driver implements the SHA-1 catalog format used by Neurodesk, including nested catalogs, symlinks, and chunked files. The guest uses Neurocommand’s published menu renderer, categories, visibility flags, terminal settings, icons, and supported MIME associations. Lmod exposes the signed arm64 modulefiles by category and adds compatibility entries for historical builds and short tool names. The current Unkernel build has Linux kernel module loading disabled. LXDE and Lmod use the drivers built into the kernel.

```sh
npm run smoke:cvmfs
npm run smoke:guest
npm run smoke:menu
```

The CVMFS smoke test uses the live Neurodesk repository. The guest smoke test checks Xorg scanout and input, four online CPUs, and NiftyReg identity resampling through Apptainer. The menu smoke test compares Lmod’s version list with the signed inventory, checks the running LXPanel menu cache, decodes its Neurodesk icons with GTK, loads a tool bundle, and launches the SigViewer desktop entry to verify its X11 window.
