# Neurodesktop Web

A static Neurodesktop prototype that boots an arm64 Debian guest into LXDE. Unkernel runs in a browser worker. TigerVNC runs on the guest's loopback interface, and noVNC draws the desktop using Unkernel's vsock connection. The page and guest image can both be served by static hosting.

## Run locally

Use Node.js 24 or later, Docker with Buildx, and a browser with WebAssembly JSPI. The guest build runs on `linux/arm64`. An Apple Silicon or Linux arm64 Docker host can build it natively.

```sh
npm ci
sh guest/build.sh
npm run dev
```

Open the local URL printed by Vite. The desktop starts automatically, and the header reports the mounted CVMFS revision. Open the LXDE applications menu and choose **Neurodesk (arm64)**. The menu groups published build dates by tool. Each build has a container shell, and compatible published graphical commands appear alongside it. For example, select **S–Z → sigviewer → sigviewer · 0.6.4 (2026-10-24)**.

Container launches read the expanded filesystem from CVMFS and provide read/write access to the guest home and `/data`. Lmod still exposes NiftyReg in LXTerminal with `module load niftyreg`. Guest changes are session-local.

Run `npm run build` after building the image to create `dist/`. Serve the directory on HTTPS with `.wasm` served as `application/wasm` and HTTP byte ranges enabled for `images/neurodesktop.erofs`.

## GitHub Pages

The Pages workflow builds the arm64 guest and the site on pushes to `main`. It publishes the contents of `dist/`, including the guest image, as a GitHub Pages artifact. The image is generated in CI and stays out of Git. Set the Pages source to **GitHub Actions** when using this workflow in another repository.

## CVMFS

The TypeScript client verifies the Neurodesk repository whitelist, publisher certificate, signed manifest, and content hashes. It pins one signed revision per mount and reads SQLite catalogs and file objects lazily over HTTPS. Reads of chunked files fetch only the overlapping chunks. Unkernel mounts the filesystem read-only at `/cvmfs/neurodesk.ardc.edu.au` using 9P over vsock. Browser fetches use the Brisbane and Perth mirrors directly.

The driver implements the SHA-1 catalog format used by Neurodesk, including nested catalogs, symlinks, and chunked files. The desktop menu is generated from the mounted `containers` catalog, including legacy arm64 build names. GUI commands come from the signed `neurocommand/neurodesk/apps.json` metadata. The shell, GUI, and NiftyReg launchers all use Apptainer 1.5.5 inside the guest with unprivileged user namespaces. The current Unkernel build has Linux kernel module loading disabled. LXDE and Lmod use the drivers built into the kernel.

```sh
npm run smoke:cvmfs
npm run smoke:guest
npm run smoke:menu
```

The CVMFS smoke test uses the live Neurodesk repository. The guest smoke test checks the RFB listener and LXDE panel, then loads NiftyReg and verifies that identity resampling preserves every voxel in a small NIfTI volume. The menu smoke test checks every listed build against the signed catalog and checks that SigViewer opens an X11 window.
