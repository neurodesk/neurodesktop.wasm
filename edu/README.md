# NeurodeskEDU runtime

Runs the code cells of selected [NeurodeskEDU](https://github.com/neurodesk/neurodeskedu)
tutorials in the reader's browser, in Neurodesk arm64 containers loaded from CVMFS.

MyST's Thebe button starts a JupyterLite "lite" kernel by loading
`thebe-lite.min.js` from the site root. This bundle replaces that file: its
kernel runs each cell with the container's own Python (`src/container/kernel.ts`,
`kernel.py`) through `ContainerRuntime`.

- `src/lite.ts`: the JupyterLite server and kernel that Thebe talks to.
- `src/session.ts`: one runtime per page, shared by the cells and the workspace dock.
- `src/prelude.py`: Python run in the kernel first. It stands in for Lmod's
  `module` (tools load from CVMFS, nearest newer arm64 version), for `curl`,
  `wget`, `datalad` and `pip` (downloads go through the page), and for
  ipyniivue's viewer (shown with NiiVue on the page).
- `src/modules.ts`: loads a tool's container and puts wrappers for its
  commands on the kernel's PATH; each command runs in its own container.
- `src/fetchers.ts`: downloads for the stand-ins, with the page's data
  manifest (URL replacements, DataLad datasets from OpenNeuro's S3 or a file index).
- `src/dock.ts`: the Workspace drawer, a terminal and a file browser for `/data`.
- `src/page.ts`: the small script interactive pages load; it adds the
  Workspace button and resumes after the reload that makes the page
  cross-origin isolated (`public/neurodesk-sw.js`), which allows several vCPUs.

The bundle includes the pinned Neurodesk kernel, renderer assets, SQL.js WebAssembly,
and third-party license notices (`dist/licenses/`).

Build with `npm ci && npm run build` (in the repository root and here), then
package `dist/` as a release archive (or copy `dist/` to NeurodeskEDU).
The site's `books/interactive.yml` lists the pages and their settings.
