import type { Workspace } from "../app/files.ts";

export interface TutorialSpec {
  id: string;
  filename: string;
  title: string;
  description: string;
  kernel: "neurodesk-python" | "python";
}

export const TUTORIALS: TutorialSpec[] = [
  {
    id: "niivue-niimath",
    filename: "01_niivue_and_niimath.ipynb",
    title: "NiiVue + niimath (WASM) Quickstart",
    description: "Download MNI152, smooth it with WebAssembly niimath, and display a 2-layer interactive overlay inline.",
    kernel: "neurodesk-python",
  },
  {
    id: "modules-git",
    filename: "02_modules_and_git_workflow.ipynb",
    title: "Neurodesk Modules & Git Versioning",
    description: "Load cross-container tools with `import module` / `%%bash` + version scripts and results with `git`.",
    kernel: "neurodesk-python",
  },
  {
    id: "openneuro-bids",
    filename: "03_openneuro_bids_exploration.ipynb",
    title: "OpenNeuro & BIDS with DataLad",
    description: "Install an OpenNeuro BIDS dataset (`ds000001`), inspect participants.tsv, fetch an anatomical scan, and view it in NiiVue.",
    kernel: "neurodesk-python",
  },
];

function nbCell(type: "markdown" | "code", source: string) {
  const lines = source.split("\n").map((l, i, arr) => (i < arr.length - 1 ? `${l}\n` : l));
  if (type === "markdown") {
    return { cell_type: "markdown", metadata: {}, source: lines };
  }
  return { cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: lines };
}

function makeNotebook(kernel: "neurodesk-python" | "python", cells: ReturnType<typeof nbCell>[]) {
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        name: kernel,
        display_name: kernel === "neurodesk-python" ? "Neurodesk Container (Python)" : "Python (Pyodide)",
        language: "python",
      },
      language_info: { name: "python" },
    },
    cells,
  };
}

function tutorialNotebook(id: string) {
  switch (id) {
    case "niivue-niimath":
      return makeNotebook("neurodesk-python", [
        nbCell("markdown", "# NiiVue + `niimath` (WebAssembly) Quickstart\n\nThis notebook downloads the MNI152 template into `/data`, smooths it with WebAssembly `niimath`, and displays both layers interactively with `ipyniivue`."),
        nbCell("code", '!curl -sO https://niivue.github.io/niivue-demo-images/mni152.nii.gz\n!ls -lh /data/mni152.nii.gz'),
        nbCell("code", 'import module\nmodule.load("niimath")\n!niimath /data/mni152.nii.gz -s 2 /data/mni152_smooth.nii.gz'),
        nbCell("code", 'from ipyniivue import NiiVue\nnv = NiiVue(height=420)\nnv.load_volumes([\n    {"path": "/data/mni152.nii.gz", "colormap": "gray"},\n    {"path": "/data/mni152_smooth.nii.gz", "colormap": "hot", "opacity": 0.5},\n])\nnv'),
      ]);
    case "modules-git":
      return makeNotebook("neurodesk-python", [
        nbCell("markdown", "# Neurodesk Modules & Git Workflow\n\nCombine tools across Neurodesk containers using `import module`, `%ml`, or `%%bash`, and track reproducible analysis scripts with `git`."),
        nbCell("code", 'import module\nmodule.avail("niimath")'),
        nbCell("code", '%%bash\nml niimath\nwhich niimath\nml'),
        nbCell("code", '!mkdir -p /data/analysis && cd /data/analysis && git init\n!printf "print(\'hello neurodesk\')\\n" > /data/analysis/run.py\n!git -C /data/analysis add run.py && git -C /data/analysis commit -m "Initial analysis script"\n!git -C /data/analysis log --oneline'),
      ]);
    case "openneuro-bids":
      return makeNotebook("neurodesk-python", [
        nbCell("markdown", "# OpenNeuro & BIDS Exploration\n\nInstall OpenNeuro dataset `ds000001` via browser-bridged `datalad`, inspect `participants.tsv`, download one anatomical T1w volume, and inspect it in NiiVue."),
        nbCell("code", '!datalad install https://github.com/OpenNeuroDatasets/ds000001\n!head -n 10 /data/ds000001/participants.tsv'),
        nbCell("code", '!cd /data/ds000001 && datalad get sub-01/anat/sub-01_T1w.nii.gz'),
        nbCell("code", 'from ipyniivue import NiiVue\nnv = NiiVue(height=420)\nnv.load_volumes([{"path": "/data/ds000001/sub-01/anat/sub-01_T1w.nii.gz"}])\nnv'),
      ]);
    default:
      throw new Error(`Unknown tutorial "${id}"`);
  }
}

/**
 * Writes the selected tutorial notebook into `/data/tutorials/<filename>` (or
 * `/data/neurodesk_tutorials/` if a local folder named `tutorials` is mounted).
 * If the tutorial already exists, preserves user edits and returns its path unchanged.
 */
export async function installTutorialNotebook(workspace: Workspace, id: string): Promise<string> {
  const spec = TUTORIALS.find((t) => t.id === id);
  if (!spec) throw new Error(`Unknown tutorial: ${id}`);
  const dir = workspace.folders.has("tutorials") ? "neurodesk_tutorials" : "tutorials";
  if (!(await workspace.exists(dir))) {
    await workspace.mkdir(dir);
  }
  const dest = `${dir}/${spec.filename}`;
  if (await workspace.exists(dest)) {
    return dest;
  }
  const nb = tutorialNotebook(spec.id);
  await workspace.write(dest, new TextEncoder().encode(JSON.stringify(nb, null, 2)));
  return dest;
}
