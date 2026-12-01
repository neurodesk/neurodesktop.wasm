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

## GitHub Pages

The Pages workflow builds the arm64 guest and the site on pushes to `main`. It publishes the contents of `dist/`, including the guest image, as a GitHub Pages artifact. The image is generated in CI and stays out of Git. Set the Pages source to **GitHub Actions** when using this workflow in another repository.

## CVMFS

The TypeScript client verifies the Neurodesk repository whitelist, publisher certificate, signed manifest, and content hashes. It pins one signed revision per mount and reads SQLite catalogs and file objects lazily over HTTPS. Multi-chunk reads fetch up to six overlapping chunks concurrently. Sequential small reads can warm the next chunk near a boundary. Unkernel mounts the filesystem read-only at `/cvmfs/neurodesk.ardc.edu.au` using 9P over vsock. Browser fetches use the Brisbane and Perth mirrors directly.

Open **Applications** in the browser's top bar to search tools and select a dated arm64 build. **Open shell** starts that build in a guest terminal. Published launchers open through LXDE, including graphical applications. The command list comes from the selected build's Neurocommand inventory. **Download container** saves the full build to this browser while the guest keeps running. The first on-demand image read that needs the mirror also offers to download the rest. Cancelling keeps completed objects for resume.

**CVMFS → Manage cache** lists locally saved objects, including their paths, compressed sizes and content IDs. Downloads populate the same IndexedDB store as guest Apptainer reads. The cache is scoped to the site and browser profile and subject to the browser’s storage quota and eviction policy. Each new mount still verifies signed repository metadata online.

The driver implements the SHA-1 catalog format used by Neurodesk, including nested catalogs, symlinks, and chunked files. The guest uses Neurocommand’s published menu renderer, categories, visibility flags, terminal settings, icons, and supported MIME associations. Lmod exposes the signed arm64 modulefiles by category and adds compatibility entries for historical builds and short tool names. The current Unkernel build has Linux kernel module loading disabled. LXDE and Lmod use the drivers built into the kernel.

```sh
npm run smoke:cvmfs
npm run smoke:cache
npm run smoke:guest
npm run smoke:menu
```

The CVMFS smoke test uses the live Neurodesk repository. The guest smoke test checks Xorg scanout and input, four online CPUs, and NiftyReg identity resampling through Apptainer. The menu smoke test compares Lmod’s version list with the signed inventory, checks the running LXPanel menu cache, decodes its Neurodesk icons with GTK, loads a tool bundle, and launches the SigViewer desktop entry to verify its X11 window.
