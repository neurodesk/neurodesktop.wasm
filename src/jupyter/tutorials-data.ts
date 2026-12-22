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

export function tutorialNotebook(id: string) {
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
    case "pipeline-qc":
      return makeNotebook("neurodesk-python", [
        nbCell("markdown", "# Visual Pipeline & QC Gallery Workflow\n\nThis tutorial builds a deterministic synthetic NIfTI-1 phantom (`sub-01_T1w.nii.gz`) plus an aligned brain mask (`sub-01_T1w_mask.nii.gz`), runs `niimath` smoothing, writes an importable `.neurodesk-pipeline.json` draft, and opens the result in NiiVue and the **QC Slice Mosaic Gallery**."),
        nbCell("code", `import json, os, struct, gzip
import numpy as np

os.makedirs("/data/qc_demo", exist_ok=True)
nx, ny, nz = 48, 48, 48
x, y, z = np.ogrid[-24:24, -24:24, -24:24]
r2 = x * x + y * y + z * z
brain = np.where(r2 <= 16 * 16, 100.0 + 40.0 * np.exp(-r2 / 140.0), 0.0).astype("<f4")
mask = (r2 <= 16 * 16).astype("<u1")

def write_nifti1(path, arr, datatype, bitpix):
    hdr = bytearray(352)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 3, arr.shape[0], arr.shape[1], arr.shape[2], 1, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, datatype)
    struct.pack_into("<h", hdr, 72, bitpix)
    struct.pack_into("<8f", hdr, 76, 1.0, 2.0, 2.0, 2.0, 0.0, 0.0, 0.0, 0.0)
    struct.pack_into("<f", hdr, 108, 352.0)
    struct.pack_into("<f", hdr, 112, 1.0)
    struct.pack_into("<B", hdr, 123, 2)  # mm
    struct.pack_into("<h", hdr, 254, 1)  # sform_code = 1
    struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, -48.0)
    struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, -48.0)
    struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, -48.0)
    hdr[344:348] = b"n+1\\x00"
    with gzip.open(path, "wb") as f:
        f.write(hdr)
        f.write(np.asfortranarray(arr).tobytes(order="F"))

write_nifti1("/data/qc_demo/sub-01_T1w.nii.gz", brain, 16, 32)
write_nifti1("/data/qc_demo/sub-01_T1w_mask.nii.gz", mask, 2, 8)
print("Wrote /data/qc_demo/sub-01_T1w.nii.gz and aligned sub-01_T1w_mask.nii.gz")`),
        nbCell("code", `import module
module.load("niimath")
!niimath /data/qc_demo/sub-01_T1w.nii.gz -s 2 /data/qc_demo/sub-01_T1w_smooth.nii.gz
!ls -lh /data/qc_demo`),
        nbCell("code", `import json
pipeline = {
    "schemaVersion": 1,
    "name": "qc_demo_smooth_stats",
    "steps": [
        {
            "stepId": "step-1",
            "descriptorId": "niimath",
            "values": {
                "input": "qc_demo/sub-01_T1w.nii.gz",
                "operations": "-s 2",
                "output": "qc_demo/sub-01_T1w_pipe.nii.gz"
            },
            "bindings": {}
        },
        {
            "stepId": "step-2",
            "descriptorId": "fsl-fslstats",
            "values": {"min_max": True, "mean": True, "std": True, "volume": True},
            "bindings": {"input": {"fromStepId": "step-1", "outputId": "result"}}
        }
    ]
}
with open("/data/qc_demo/demo_smooth_stats.neurodesk-pipeline.json", "w") as f:
    json.dump(pipeline, f, indent=2)
print("Saved /data/qc_demo/demo_smooth_stats.neurodesk-pipeline.json — open Visual Pipeline Builder → Import JSON or open QC Slice Mosaic Gallery on 'qc_demo'!")`),
        nbCell("code", 'from ipyniivue import NiiVue\nnv = NiiVue(height=420)\nnv.load_volumes([\n    {"path": "/data/qc_demo/sub-01_T1w.nii.gz", "colormap": "gray"},\n    {"path": "/data/qc_demo/sub-01_T1w_mask.nii.gz", "colormap": "winter", "opacity": 0.35},\n])\nnv'),
      ]);
    case "eeg-bids":
      return makeNotebook("python", [
        nbCell("markdown", "# EEG DSP, Welch PSD & BIDS Events (Pyodide)\n\nThis notebook runs entirely in browser-native **Python (Pyodide)** using `numpy` and `scipy`.\nIt synthesizes a 10–20 BIDS EDF recording (`sub-01_task-rest_eeg.edf`) containing a calibrated 10 Hz alpha sine (`A = 40 µV`, exact theoretical power `A²/2 = 800 µV²`) plus 60 Hz line noise, writes a matching `sub-01_task-rest_events.tsv`, and verifies zero-phase Butterworth `filtfilt` and Welch PSD power."),
        nbCell("code", `import os, struct
import numpy as np
from scipy import signal

fs = 256
dur_sec = 12
n_samples = fs * dur_sec
t = np.arange(n_samples) / fs

# 10 Hz alpha (A = 40 uV -> theoretical power A^2/2 = 800 uV^2) + 60 Hz line noise (25 uV) + DC offset
alpha = 40.0 * np.sin(2.0 * np.pi * 10.0 * t)
line60 = 25.0 * np.sin(2.0 * np.pi * 60.0 * t)
ch_labels = ["Fp1", "F7", "T7", "P7", "O1", "Fp2", "F8", "T8", "P8", "O2"]
signals = np.stack([
    alpha * (1.0 + 0.05 * i) + line60 + (15.0 * (i - 4))
    for i in range(len(ch_labels))
], axis=0)

os.makedirs("eeg_bids_demo", exist_ok=True)
edf_path = "eeg_bids_demo/sub-01_task-rest_eeg.edf"
tsv_path = "eeg_bids_demo/sub-01_task-rest_events.tsv"

def pad(s, n):
    return s.encode("ascii")[:n].ljust(n, b" ")

n_ch = len(ch_labels)
n_rec = dur_sec
hdr = bytearray()
hdr += pad("0", 8) + pad("sub-01", 80) + pad("Startdate 01-JAN-2026 neurodesk", 80)
hdr += pad("01.01.26", 8) + pad("00.00.00", 8)
hdr += pad(str(256 + n_ch * 256), 8) + pad("EDF+C", 44)
hdr += pad(str(n_rec), 8) + pad("1", 8) + pad(str(n_ch), 4)

for lbl in ch_labels: hdr += pad(lbl, 16)
for _ in ch_labels: hdr += pad("AgAgCl", 80)
for _ in ch_labels: hdr += pad("uV", 8)
for _ in ch_labels: hdr += pad("-1000", 8)
for _ in ch_labels: hdr += pad("1000", 8)
for _ in ch_labels: hdr += pad("-32768", 8)
for _ in ch_labels: hdr += pad("32767", 8)
for _ in ch_labels: hdr += pad("None", 80)
for _ in ch_labels: hdr += pad(str(fs), 8)
for _ in ch_labels: hdr += pad("", 32)

with open(edf_path, "wb") as f:
    f.write(hdr)
    for rec_i in range(n_rec):
        s0, s1 = rec_i * fs, (rec_i + 1) * fs
        for c in range(n_ch):
            dig = np.clip(np.round(signals[c, s0:s1] / 1000.0 * 32767.0), -32768, 32767).astype("<i2")
            f.write(dig.tobytes())

with open(tsv_path, "w") as f:
    f.write("onset\\tduration\\ttrial_type\\n")
    f.write("2.0\\t0.5\\teyes_closed\\n")
    f.write("6.0\\t1.0\\talpha_burst\\n")
    f.write("9.5\\t0.0\\tstimulus\\n")

print(f"Wrote {edf_path} and {tsv_path}. Double-click the .edf in the file browser to inspect in EEG Viewer!")`),
        nbCell("code", `# Verify zero-phase Butterworth filtfilt + Welch PSD integrated power in SciPy
b_notch, a_notch = signal.iirnotch(60.0, 30.0, fs)
b_hp, a_hp = signal.butter(2, 0.5 / (fs / 2), btype="high")
cleaned = signal.filtfilt(b_notch, a_notch, signal.filtfilt(b_hp, a_hp, signals[0]))

freqs, psd = signal.welch(cleaned, fs=fs, window="hann", nperseg=512, noverlap=256, detrend="constant")
df = freqs[1] - freqs[0]
peak_hz = freqs[np.argmax(psd)]
alpha_power = np.sum(psd[(freqs >= 8) & (freqs <= 13)]) * df
line_power = np.sum(psd[(freqs >= 58) & (freqs <= 62)]) * df
print(f"Peak frequency: {peak_hz:.2f} Hz (expected 10.00 Hz)")
print(f"Alpha band integrated power: {alpha_power:.1f} uV^2 (theoretical A^2/2 = 800.0 uV^2)")
print(f"60 Hz residual power after notch: {line_power:.3f} uV^2 (suppressed)")`),
      ]);
    case "browser-ml-lmlite":
      return makeNotebook("python", [
        nbCell(
          "markdown",
          "# In-Browser ONNX & ML with `lmLite` + `nibabel` (Pyodide)\n\n"
          + "Run ONNX models, embeddings, classifiers, and local LLMs directly inside your browser via **ONNX Runtime Web** (multi-threaded WASM + WebGPU) with zero data leaving your device.\n\n"
          + "- **Cell 1** installs same-origin `nibabel` (`%pip install -q nibabel`), runs a 100% offline float32 ONNX graph (`y = Relu(x * 2.0 + 10.0)`) on a synthetic 3D brain phantom, writes NIfTI-1 volumes via `nib.Nifti1Image` + `nib.save`, and verifies shape & affine via `nib.load(..., mmap=False)`.\n"
          + "- **Cell 2 & 3** display both volumes inline with `ipyniivue` and read live crosshair / window state back into Python (`nv.get_crosshair()`, `nv.state()`).\n"
          + "- **Cell 4** is an opt-in online demo (`RUN_ONLINE_MODEL = False`) inspecting a real SHA-256-verified Apache-2.0 neuroimaging ONNX model (**BLAST-CT**, research-only head CT lesion segmentation, ~4.2 MB) and optional `Embedder` search.",
        ),
        nbCell("code", `%pip install -q nibabel
import os
import numpy as np
import nibabel as nib
from lmlite import OnnxModel

def _varint(v):
    out = bytearray()
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)

def _ld(field, payload):
    return _varint((field << 3) | 2) + _varint(len(payload)) + payload

def _vi(field, val):
    return _varint((field << 3) | 0) + _varint(val)

def _tensor_f32(name, vals, dims):
    raw = np.asarray(vals, dtype="<f4").tobytes()
    return b"".join(_vi(1, d) for d in dims) + _vi(2, 1) + _ld(8, name.encode()) + _ld(9, raw)

def _value_info_f32(name, dims):
    shape = b"".join(_ld(1, _vi(1, d)) for d in dims)
    ttype = _vi(1, 1) + _ld(2, shape)
    return _ld(1, name.encode()) + _ld(2, _ld(1, ttype))

def build_demo_onnx(shape):
    # Graph: y = Relu(Add(Mul(x, 2.0), 10.0)) (opset 13, float32)
    n1 = _ld(1, b"x") + _ld(1, b"scale") + _ld(2, b"scaled") + _ld(4, b"Mul")
    n2 = _ld(1, b"scaled") + _ld(1, b"bias") + _ld(2, b"shifted") + _ld(4, b"Add")
    n3 = _ld(1, b"shifted") + _ld(2, b"y") + _ld(4, b"Relu")
    graph = (
        _ld(1, n1) + _ld(1, n2) + _ld(1, n3)
        + _ld(2, b"neurodesk_demo")
        + _ld(5, _tensor_f32("scale", [2.0], [1]))
        + _ld(5, _tensor_f32("bias", [10.0], [1]))
        + _ld(11, _value_info_f32("x", shape))
        + _ld(12, _value_info_f32("y", shape))
    )
    opset = _vi(2, 13)
    return _vi(1, 7) + _ld(7, graph) + _ld(8, opset)

nx, ny, nz = 24, 24, 24
gx, gy, gz = np.ogrid[-12:12, -12:12, -12:12]
r2 = gx * gx + gy * gy + gz * gz
phantom = np.where(r2 <= 8 * 8, 40.0 * np.exp(-r2 / 40.0), -10.0).astype(np.float32)

onnx_bytes = build_demo_onnx(phantom.shape)
model = await OnnxModel.load(onnx_bytes, backend="wasm")
outputs = await model.run({"x": phantom})
pred = np.asarray(outputs["y"], dtype=np.float32)
info = model.model_info()
await model.dispose()
expected = np.maximum(phantom * 2.0 + 10.0, 0.0)
assert np.allclose(pred, expected, atol=1e-4), "ONNX inference output mismatch!"
print(f"ONNX Runtime Web OK! backend={info['backend']!r}, shape={pred.shape}, max_err={np.max(np.abs(pred - expected)):.2e}")

out_dir = "/drive/ml_demo" if os.path.isdir("/drive") else "ml_demo"
os.makedirs(out_dir, exist_ok=True)
affine = np.array([[2.0, 0.0, 0.0, -24.0], [0.0, 2.0, 0.0, -24.0], [0.0, 0.0, 2.0, -24.0], [0.0, 0.0, 0.0, 1.0]], dtype=np.float64)
nib.save(nib.Nifti1Image(np.maximum(phantom, 0.0).astype(np.float32), affine), f"{out_dir}/brain_input.nii.gz")
nib.save(nib.Nifti1Image(pred.astype(np.float32), affine), f"{out_dir}/brain_onnx.nii.gz")

reloaded = nib.load(f"{out_dir}/brain_onnx.nii.gz", mmap=False)
assert reloaded.shape == pred.shape and np.allclose(reloaded.affine, affine)
print(f"nibabel {nib.__version__} verified: shape={reloaded.shape}, zooms={reloaded.header.get_zooms()}")`),
        nbCell("code", `from ipyniivue import NiiVue
nv = NiiVue(height=400)
nv.load_volumes([
    {"path": "/data/ml_demo/brain_input.nii.gz", "colormap": "gray"},
    {"path": "/data/ml_demo/brain_onnx.nii.gz", "colormap": "hot", "opacity": 0.45},
])
nv`),
        nbCell("code", `# After interacting with the NiiVue viewer above (clicking a slice, adjusting window/level, or painting an ROI),
# click "Sync to Python" (or run this cell directly on a trusted notebook) to read live viewer state into Python!
print("Crosshair:", nv.get_crosshair())
print("Window:", nv.get_window(), "Frame:", nv.get_frame())`),
        nbCell("code", `# Optional online demos (kept False by default so the tutorial runs 100% offline):
# 1) Inspect a real SHA-256-verified Apache-2.0 neuroimaging ONNX model from neurodesk/webapps
#    (BLAST-CT DeepMedic v2, research-only head CT lesion segmentation, ~4.2 MB, cached in lmlite-onnx-models).
#    Note: actual BLAST-CT clinical/research inference requires CT Hounsfield-unit preprocessing & tiling.
RUN_ONLINE_MODEL = False
if RUN_ONLINE_MODEL:
    from lmlite import OnnxModel
    blastct_url = "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/825597325b33f0119dc0c61b51ce7667a232b078/blastct/models/blastct-deepmedic-m1.onnx"
    blastct_sha256 = "e7ea71e4a869e484ceaf3d0988e8a1af452791e870a6414751d64265af3e15cd"
    ct_model = await OnnxModel.load(blastct_url, sha256=blastct_sha256, backend="wasm", licence="Apache-2.0")
    print("BLAST-CT verified! inputs:", ct_model.inputs)
    print("BLAST-CT outputs:", ct_model.outputs)
    await ct_model.dispose()

# 2) Set RUN_ONLINE_EMBEDDER = True to download all-MiniLM-L6-v2 (~23 MB) for local private BIDS semantic search.
RUN_ONLINE_EMBEDDER = False
if RUN_ONLINE_EMBEDDER:
    from lmlite import Embedder
    embedder = await Embedder.create("all-MiniLM-L6-v2")
    studies = [
        "ds000001: Balloon Analog Risk-taking Task (BART) fMRI in 16 healthy adults",
        "ds000224: Midnight Scan Club high-precision resting-state and task fMRI",
        "ds002785: AOMIC-PIOP1 multimodal structural, diffusion, and task MRI",
    ]
    hits = await embedder.similarity_search("Which dataset includes diffusion MRI?", studies)
    for hit in hits:
        print(hit)
    await embedder.dispose()
if not RUN_ONLINE_MODEL and not RUN_ONLINE_EMBEDDER:
    print("Set RUN_ONLINE_MODEL = True (~4.2 MB BLAST-CT ONNX) or RUN_ONLINE_EMBEDDER = True (~23 MB) to try online models.")`),
      ]);
    case "bids-cohort-qc-group":
      return makeNotebook("python", [
        nbCell("markdown", `# Tutorial 07 · BIDS Cohort QC & Group ROI Summary (Zero-VM Pyodide)

This 100% offline tutorial demonstrates an end-to-end multi-subject BIDS neuroimaging workflow in the browser:
1. Create a deterministic 3-subject BIDS dataset under \`/data/cohort_demo\` with \`participants.tsv\`, anatomical NIfTI volumes, aligned binary ROI masks, and a committed \`qc_ratings.tsv\` (including one \`fail\` scan).
2. Inspect and aggregate the cohort directly in the **Neurodesk Tools → Cohort Summary** workbench (or compute matching population SD \`ddof=0\` & median/IQR metrics in Python below).
3. Visualize group differences and verify QC exclusion counts with **NumPy**, **SciPy**, and **Matplotlib**.`),
        nbCell("code", `import os, json
import numpy as np
import nibabel as nib

root = "/drive/cohort_demo" if os.path.isdir("/drive") else "cohort_demo"
os.makedirs(root, exist_ok=True)
with open(f"{root}/dataset_description.json", "w") as f:
    json.dump({"Name": "Neurodesk Offline Cohort Demo", "BIDSVersion": "1.9.0"}, f, indent=2)

# Deterministic 3-subject BIDS fixture (2 controls pass, 1 patient passes, 1 patient fails QC)
subjects = [
    ("sub-01", "control", 26, 100.0, "pass", "Clean T1w"),
    ("sub-02", "control", 31, 108.0, "pass", "Good contrast"),
    ("sub-03", "patient", 29, 134.0, "pass", "Slight motion"),
    ("sub-04", "patient", 35, 90.0,  "fail", "Severe ringing artifact"),
]
with open(f"{root}/participants.tsv", "w") as f:
    f.write("participant_id\\tgroup\\tage\\n")
    for sub, grp, age, *_ in subjects:
        f.write(f"{sub}\\t{grp}\\t{age}\\n")

affine = np.diag([2.0, 2.0, 2.0, 1.0])
zz, yy, xx = np.ogrid[:16, :16, :16]
sphere = ((xx - 8) ** 2 + (yy - 8) ** 2 + (zz - 8) ** 2) <= 25
rng = np.random.default_rng(42)

qc_rows = ["file\\tsubject\\trating\\tnote\\tdims\\tvoxel_mm\\tsize_bytes\\tmtime_ms\\tupdated_at\\tfingerprint\\toverlay_path\\toverlay_fingerprint\\ttsv_format"]
for sub, grp, age, mean_val, rating, note in subjects:
    anat_dir = f"{root}/{sub}/anat"
    os.makedirs(anat_dir, exist_ok=True)
    vol = np.zeros((16, 16, 16), dtype=np.float32)
    vol[sphere] = mean_val + rng.normal(0.0, 5.0, size=int(sphere.sum())).astype(np.float32)
    scan_file = f"{anat_dir}/{sub}_T1w.nii.gz"
    mask_file = f"{anat_dir}/{sub}_T1w_mask.nii.gz"
    nib.save(nib.Nifti1Image(vol, affine), scan_file)
    nib.save(nib.Nifti1Image(sphere.astype(np.uint8), affine), mask_file)
    st = os.stat(scan_file)
    rel = f"cohort_demo/{sub}/anat/{sub}_T1w.nii.gz"
    qc_rows.append(f"{rel}\\t{sub}\\t{rating}\\t{note}\\t16x16x16\\t2x2x2\\t{st.st_size}\\t{int(st.st_mtime * 1000)}\\t2026-01-01T00:00:00Z\\t\\t\\t\\tspreadsheet-v1")

with open(f"{root}/qc_ratings.tsv", "w") as f:
    f.write("\\n".join(qc_rows) + "\\n")

print(f"Created 4-subject BIDS cohort fixture in {root} (3 pass, 1 QC fail).")
print("Tip: Open Neurodesk Tools -> Cohort Summary, select cohort_demo, and click Run Summary!")`),
        nbCell("code", `import numpy as np
import nibabel as nib
from scipy import stats
import matplotlib.pyplot as plt

root = "/drive/cohort_demo" if os.path.isdir("/drive") else "cohort_demo"
rows = []
with open(f"{root}/participants.tsv") as f:
    p_hdr = f.readline().strip().split("\\t")
    p_map = {ln.split("\\t")[0]: dict(zip(p_hdr, ln.strip().split("\\t"))) for ln in f if ln.strip()}

with open(f"{root}/qc_ratings.tsv") as f:
    q_hdr = f.readline().strip().split("\\t")
    q_rows = [dict(zip(q_hdr, ln.strip().split("\\t"))) for ln in f if ln.strip()]

for qr in q_rows:
    sub = qr["subject"]
    if qr["rating"] == "fail":
        print(f"Excluding {sub} (QC fail: {qr['note']})")
        continue
    img = nib.load(f"{root}/{sub}/anat/{sub}_T1w.nii.gz", mmap=False)
    msk = nib.load(f"{root}/{sub}/anat/{sub}_T1w_mask.nii.gz", mmap=False)
    assert img.shape == msk.shape and np.allclose(img.affine, msk.affine, atol=1e-3)
    vals = img.get_fdata()[msk.get_fdata() > 0]
    q25, med, q75 = np.percentile(vals, [25, 50, 75])
    vol_mm3 = int(vals.size) * abs(float(np.linalg.det(img.affine[:3, :3])))
    rows.append((sub, p_map[sub]["group"], vol_mm3, float(np.mean(vals)), float(np.std(vals, ddof=0)), float(med), float(q75 - q25)))

for sub, grp, vol_mm3, m, sd, med, iqr in rows:
    print(f"{sub} ({grp:7s}): vol={vol_mm3:.1f} mm3 | mean={m:.2f} | std(ddof=0)={sd:.2f} | median={med:.2f} | IQR={iqr:.2f}")

fig, ax = plt.subplots(figsize=(6, 3.2))
ax.bar([r[0] for r in rows], [r[3] for r in rows], yerr=[r[4] for r in rows], capsize=4)
ax.set_ylabel("Mean ROI Intensity (a.u.)")
ax.set_title("QC-Filtered BIDS Cohort ROI Means (± population SD)")
plt.tight_layout()
plt.show()`),
      ]);
    case "fmri-qc-clusters":
      return makeNotebook("python", [
        nbCell("markdown", `# 08 · 4D fMRI QC (tSNR & DVARS) & Statistical Map Cluster Peaks (Pyodide)\n\nThis offline Pyodide tutorial builds two synthetic NIfTI volumes in \`/data/fmri_clusters_demo/\` without booting the Linux VM:\n\n1. **4D BOLD fMRI run** (\`sub-01_task-rest_bold.nii.gz\`, 16×16×16×20) with a deterministic motion spike at frame 11 — inspectable in **NiiVue → 4D Plot → Compute fMRI QC** or **BIDS Cohort Summary → 4D fMRI/DWI QC**.\n2. **3D Z-statistic map** (\`sub-01_task-motor_stat-z_statmap.nii.gz\`) with positive and negative activation clusters — inspectable in **NiiVue → Clusters** (click any peak row to jump the crosshair!).`),
        nbCell("code", `import os, json
import piplite
await piplite.install("nibabel")
import numpy as np
import nibabel as nib

root = "/drive/fmri_clusters_demo" if os.path.isdir("/drive") else "fmri_clusters_demo"
func_dir = f"{root}/sub-01/func"
os.makedirs(func_dir, exist_ok=True)
with open(f"{root}/dataset_description.json", "w") as f:
    json.dump({"Name": "Neurodesk 4D fMRI QC & Clusters Demo", "BIDSVersion": "1.9.0"}, f, indent=2)
with open(f"{root}/participants.tsv", "w") as f:
    f.write("participant_id\\tgroup\\n")
    f.write("sub-01\\tcontrol\\n")

affine = np.array([
    [3.0, 0.0, 0.0, -24.0],
    [0.0, 3.0, 0.0, -24.0],
    [0.0, 0.0, 3.0, -24.0],
    [0.0, 0.0, 0.0,   1.0],
], dtype=np.float64)

# 1. Synthetic 4D BOLD run with brain sphere + motion spike at frame 11
rng = np.random.default_rng(123)
xx, yy, zz = np.ogrid[:16, :16, :16]
brain = ((xx - 8) ** 2 + (yy - 8) ** 2 + (zz - 8) ** 2) <= 28
bold = np.zeros((16, 16, 16, 20), dtype=np.float32)
for t in range(20):
    frame = np.zeros((16, 16, 16), dtype=np.float32)
    frame[brain] = 1000.0 + rng.normal(0.0, 12.0, size=int(brain.sum())).astype(np.float32)
    if t == 11:
        frame[brain] += 180.0  # deterministic motion spike
    bold[..., t] = frame

bold_path = f"{func_dir}/sub-01_task-rest_bold.nii.gz"
bold_img = nib.Nifti1Image(bold, affine)
bold_img.header.set_zooms((3.0, 3.0, 3.0, 2.0))
nib.save(bold_img, bold_path)

# 2. Synthetic 3D Z-stat map with 2 positive clusters and 1 negative cluster
zmap = np.zeros((16, 16, 16), dtype=np.float32)
zmap[3:6, 4:7, 5:8] = 3.2
zmap[4, 5, 6] = 6.4   # peak #1 (+6.4, 27 voxels)
zmap[10:12, 10:12, 9:11] = 2.9
zmap[11, 11, 10] = 4.8  # peak #2 (+4.8, 8 voxels)
zmap[3:5, 11:13, 3:5] = -3.1
zmap[4, 12, 4] = -5.3   # peak #3 (-5.3, 8 voxels)

stat_path = f"{func_dir}/sub-01_task-motor_stat-z_statmap.nii.gz"
nib.save(nib.Nifti1Image(zmap, affine), stat_path)
print("Saved:", bold_path)
print("Saved:", stat_path)`),
        nbCell("code", `import os
import numpy as np
import nibabel as nib
from scipy import ndimage
import matplotlib.pyplot as plt

root = "/drive/fmri_clusters_demo" if os.path.isdir("/drive") else "fmri_clusters_demo"
bold_img = nib.load(f"{root}/sub-01/func/sub-01_task-rest_bold.nii.gz", mmap=False)
data = bold_img.get_fdata(dtype=np.float64)

# Foreground tSNR & DVARS (exact match to NiiVue & Cohort 4D QC)
t_mean = np.mean(data, axis=3)
t_std = np.std(data, axis=3, ddof=0)
p98 = float(np.percentile(t_mean[t_mean > 0], 98))
fg = t_mean > (0.1 * p98)
tsnr_vals = t_mean[fg & (t_std > 0)] / t_std[fg & (t_std > 0)]
diffs = np.diff(data[fg], axis=1)
dvars = np.sqrt(np.mean(diffs ** 2, axis=0))
q25, med, q75 = np.percentile(dvars, [25, 50, 75])
thresh = med + 1.5 * (q75 - q25)
spikes = [int(i + 1) for i, v in enumerate(dvars) if v > thresh]
print(f"4D BOLD QC | FG voxels={int(fg.sum())} | Mean tSNR={tsnr_vals.mean():.2f} (med {np.median(tsnr_vals):.2f}) | DVARS med={med:.2f} | Spikes={spikes}")

# 26-connectivity positive & negative cluster peak table (exact match to NiiVue Clusters)
z_img = nib.load(f"{root}/sub-01/func/sub-01_task-motor_stat-z_statmap.nii.gz", mmap=False)
z = z_img.get_fdata(dtype=np.float64)
aff = z_img.affine
vox_vol = abs(float(np.linalg.det(aff[:3, :3])))
struct26 = ndimage.generate_binary_structure(3, 3)

clusters = []
for sign, mask in (("+", z >= 2.3), ("-", z <= -2.3)):
    lbl, n = ndimage.label(mask, structure=struct26)
    for cid in range(1, n + 1):
        coords = np.argwhere(lbl == cid)
        if len(coords) < 5:
            continue
        vals = z[lbl == cid]
        p_idx = int(np.argmax(np.abs(vals)))
        ijk = coords[p_idx]
        mm = (aff @ np.array([ijk[0], ijk[1], ijk[2], 1.0]))[:3]
        clusters.append((len(coords), float(vals[p_idx]), sign, mm, ijk))

clusters.sort(key=lambda c: (-c[0], -abs(c[1])))
print(f"\\nStat-Map Clusters (|z| >= 2.3, k >= 5): {len(clusters)} found")
for rank, (cnt, peak, sign, mm, ijk) in enumerate(clusters, 1):
    print(f"  #{rank} ({sign}): {cnt} vox ({cnt * vox_vol:.1f} mm3) | peak={peak:+.2f} @ world=({mm[0]:.1f}, {mm[1]:.1f}, {mm[2]:.1f}) mm")

fig, ax = plt.subplots(figsize=(6.4, 2.8))
ax.plot(np.arange(1, len(dvars) + 1), dvars, marker="o", lw=1.5)
ax.axhline(thresh, color="#f87171", ls="--", lw=1.0, label=f"Spike thresh ({thresh:.1f})")
ax.set_xlabel("Frame Transition")
ax.set_ylabel("DVARS")
ax.set_title("4D BOLD DVARS Trace (Spike Detected at Frame 11)")
ax.legend(fontsize=8)
plt.tight_layout()
plt.show()`),
      ]);
    case "motion-fd-cluster-rois":
      return makeNotebook("python", [
        nbCell("markdown", `# 09 · 6-DOF Head Motion (Power FD) & Cluster ROI Masks (Pyodide)\n\nThis completely offline Pyodide tutorial (no Linux VM or \`piplite\` needed!) generates a BIDS mini-dataset in \`/data/motion_clusters_demo/\`:\n\n1. **4D BOLD fMRI** (\`sub-01_task-rest_bold.nii.gz\`) paired with an **FSL MCFLIRT 6-DOF motion file** (\`sub-01_task-rest_bold.par\`) containing deterministic head-motion spikes at frames 9 and 14 — inspectable in **NiiVue → 4D Plot** (synchronized DVARS + Power FD trace) and **BIDS Cohort Summary → 4D fMRI/DWI QC**.\n2. **3D Z-stat map** (\`sub-01_task-motor_stat-z_statmap.nii.gz\`) plus its ranked **INT16 cluster parcellation mask** (\`*_clusters_dseg.nii.gz\`, \`intent_code=1002\`) and BIDS LUT (\`*_clusters_dseg.tsv\`). Note: masks exported from subject-level stat maps auto-pair in Cohort \`dseg_all_labels\`, whereas group-level stat masks do not auto-pair with individual subject scans.`),
        nbCell("code", `import gzip, json, os, struct
import numpy as np

root = "/drive/motion_clusters_demo" if os.path.isdir("/drive") else "motion_clusters_demo"
func_dir = f"{root}/sub-01/func"
os.makedirs(func_dir, exist_ok=True)
with open(f"{root}/dataset_description.json", "w") as f:
    json.dump({"Name": "Neurodesk Motion FD & Cluster ROI Demo", "BIDSVersion": "1.9.0"}, f, indent=2)
with open(f"{root}/participants.tsv", "w") as f:
    f.write("participant_id\\tgroup\\n")
    f.write("sub-01\\tcontrol\\n")

def write_nifti1_gz(path, arr, zooms=(3.0, 3.0, 3.0, 2.0), origin=(-18.0, -18.0, -18.0), datatype=16, intent_code=0):
    hdr = bytearray(352)
    struct.pack_into("<i", hdr, 0, 348)
    ndim = arr.ndim
    dims = [ndim] + list(arr.shape) + [1] * (7 - ndim)
    struct.pack_into("<8h", hdr, 40, *dims)
    bitpix = 16 if datatype == 4 else 32
    struct.pack_into("<hhh", hdr, 68, intent_code, datatype, bitpix)
    pix = [1.0] + list(zooms[:ndim]) + [0.0] * (7 - ndim)
    struct.pack_into("<8f", hdr, 76, *pix)
    struct.pack_into("<fff", hdr, 108, 352.0, 1.0, 0.0)
    hdr[123] = 2 | (8 if ndim == 4 else 0)  # mm (+ sec if 4D)
    struct.pack_into("<hh", hdr, 252, 0, 1)  # sform_code = 1
    struct.pack_into("<4f", hdr, 280, zooms[0], 0.0, 0.0, origin[0])
    struct.pack_into("<4f", hdr, 296, 0.0, zooms[1], 0.0, origin[1])
    struct.pack_into("<4f", hdr, 312, 0.0, 0.0, zooms[2], origin[2])
    hdr[344:348] = b"n+1\\x00"
    dtype = "<i2" if datatype == 4 else "<f4"
    payload = np.asfortranarray(arr, dtype=dtype).tobytes(order="F")
    with gzip.open(path, "wb") as gz:
        gz.write(hdr)
        gz.write(payload)

# 1. Synthetic 4D BOLD (12x12x12x20) + paired MCFLIRT .par with motion spikes at frames 9 & 14
rng = np.random.default_rng(42)
xx, yy, zz = np.ogrid[:12, :12, :12]
brain = ((xx - 6) ** 2 + (yy - 6) ** 2 + (zz - 6) ** 2) <= 18
bold = np.zeros((12, 12, 12, 20), dtype=np.float32)
par_rows = np.zeros((20, 6), dtype=np.float64)
for t in range(20):
    frame = np.zeros((12, 12, 12), dtype=np.float32)
    frame[brain] = 900.0 + rng.normal(0.0, 10.0, size=int(brain.sum())).astype(np.float32)
    if t == 9:
        frame[brain] += 160.0
        par_rows[t] = [0.006, 0.004, 0.002, 0.45, -0.25, 0.15]  # FD ~ 1.45 mm
    elif t == 14:
        frame[brain] -= 140.0
        par_rows[t] = [-0.004, 0.005, -0.003, -0.30, 0.40, -0.10]  # FD ~ 1.40 mm
    elif t > 0:
        par_rows[t] = [0.0002 * (t % 3), -0.0001 * (t % 2), 0.0, 0.03 * (t % 2), -0.02, 0.01]
    bold[..., t] = frame

bold_path = f"{func_dir}/sub-01_task-rest_bold.nii.gz"
par_path = f"{func_dir}/sub-01_task-rest_bold.par"
write_nifti1_gz(bold_path, bold, zooms=(3.0, 3.0, 3.0, 2.0), datatype=16)
with open(par_path, "w") as f:
    for r in par_rows:
        f.write("  ".join(f"{v:.6f}" for v in r) + "\\n")

# 2. Synthetic 3D Z-stat map (2 positive clusters + 1 negative cluster)
zmap = np.zeros((12, 12, 12), dtype=np.float32)
zmap[3:6, 4:7, 4:7] = 3.4
zmap[4, 5, 5] = 6.2   # Cluster #1 (+, 27 voxels)
zmap[7:9, 7:9, 5:7] = 2.8
zmap[8, 8, 6] = 4.5   # Cluster #3 (+, 8 voxels, |peak|=4.5)
zmap[3:5, 7:9, 3:5] = -3.0
zmap[4, 8, 4] = -5.1  # Cluster #2 (-, 8 voxels, |peak|=5.1)
stat_path = f"{func_dir}/sub-01_task-motor_stat-z_statmap.nii.gz"
write_nifti1_gz(stat_path, zmap, zooms=(3.0, 3.0, 3.0), datatype=16)
print("Saved:", bold_path)
print("Saved:", par_path)
print("Saved:", stat_path)`),
        nbCell("code", `import gzip, os, struct
import numpy as np
from scipy import ndimage
import matplotlib.pyplot as plt

root = "/drive/motion_clusters_demo" if os.path.isdir("/drive") else "motion_clusters_demo"
func_dir = f"{root}/sub-01/func"

def read_nifti1_gz(path):
    with gzip.open(path, "rb") as gz:
        raw = gz.read()
    dims = struct.unpack_from("<8h", raw, 40)
    ndim = dims[0]
    shape = dims[1 : 1 + ndim]
    datatype = struct.unpack_from("<h", raw, 70)[0]
    vox_off = int(struct.unpack_from("<f", raw, 108)[0])
    srow = [struct.unpack_from("<4f", raw, 280 + 16 * r) for r in range(3)]
    affine = np.vstack([srow, [0.0, 0.0, 0.0, 1.0]])
    dtype = "<i2" if datatype == 4 else "<f4"
    arr = np.frombuffer(raw, dtype=dtype, offset=vox_off).reshape(shape, order="F").astype(np.float64)
    return arr, affine

# 1. Power (2012) Framewise Displacement (50 mm radius sphere, exact match to motion-core.ts)
par = np.loadtxt(f"{func_dir}/sub-01_task-rest_bold.par")
diff = np.abs(np.diff(par, axis=0))
fd = np.zeros(len(par), dtype=np.float64)
fd[1:] = diff[:, 3:6].sum(axis=1) + 50.0 * diff[:, 0:3].sum(axis=1)
mean_fd = float(np.mean(fd[1:]))
max_fd = float(np.max(fd[1:]))
scrub_frames = [int(t) for t in range(1, len(fd)) if fd[t] > 0.5]
pct_over = 100.0 * len(scrub_frames) / max(1, len(fd) - 1)
print(f"Power FD (MCFLIRT .par) | mean={mean_fd:.3f} mm | max={max_fd:.3f} mm | >0.5 mm: {len(scrub_frames)}/{len(fd)-1} ({pct_over:.1f}%) | scrub={scrub_frames}")

# 2. Build ranked 1..K INT16 cluster parcellation mask & BIDS *_clusters_dseg.tsv LUT
zmap, aff = read_nifti1_gz(f"{func_dir}/sub-01_task-motor_stat-z_statmap.nii.gz")
struct26 = ndimage.generate_binary_structure(3, 3)
clusters = []
for sign, mask in (("pos", zmap >= 2.3), ("neg", zmap <= -2.3)):
    lbl, n = ndimage.label(mask, structure=struct26)
    for cid in range(1, n + 1):
        vox = lbl == cid
        coords = np.argwhere(vox)
        if len(coords) < 5:
            continue
        vals = zmap[vox]
        p_idx = int(np.argmax(np.abs(vals)))
        ijk = coords[p_idx]
        mm = (aff @ np.array([ijk[0], ijk[1], ijk[2], 1.0]))[:3]
        clusters.append((len(coords), float(vals[p_idx]), sign, mm, vox))

clusters.sort(key=lambda c: (-c[0], -abs(c[1])))
dseg = np.zeros(zmap.shape, dtype=np.int16)
lut_lines = ["index\\tname\\tsign\\tvoxels\\tpeak_val\\tpeak_x_mm\\tpeak_y_mm\\tpeak_z_mm"]
for rank, (cnt, peak, sign, mm, vox) in enumerate(clusters, 1):
    dseg[vox] = rank
    lut_lines.append(f"{rank}\\tcluster_{rank:03d}_{sign}\\t{sign}\\t{cnt}\\t{peak}\\t{mm[0]}\\t{mm[1]}\\t{mm[2]}")

dseg_path = f"{func_dir}/sub-01_task-motor_stat-z_statmap_clusters_dseg.nii.gz"
lut_path = f"{func_dir}/sub-01_task-motor_stat-z_statmap_clusters_dseg.tsv"
write_nifti1_gz(dseg_path, dseg, zooms=(3.0, 3.0, 3.0), datatype=4, intent_code=1002)
with open(lut_path, "w") as f:
    f.write("\\n".join(lut_lines) + "\\n")
print(f"Exported cluster parcellation: {dseg_path} ({len(clusters)} labels) + {lut_path}")

# 3. Extract BOLD ROI time-series inside Cluster #1 before vs after FD > 0.5 mm scrubbing
bold, _ = read_nifti1_gz(f"{func_dir}/sub-01_task-rest_bold.nii.gz")
roi1_ts = bold[dseg == 1].mean(axis=0)
clean_mask = fd <= 0.5
print(f"Cluster #1 ROI BOLD SD: raw={np.std(roi1_ts, ddof=0):.2f} -> scrubbed (FD<=0.5 mm)={np.std(roi1_ts[clean_mask], ddof=0):.2f}")

fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(7.0, 4.4), sharex=True)
t_idx = np.arange(len(fd))
ax1.plot(t_idx, fd, marker="o", lw=1.4, color="#3b82f6", label="Power FD (mm)")
ax1.axhline(0.5, color="#f97316", ls="--", lw=1.0, label="Scrub threshold (0.5 mm)")
ax1.set_ylabel("FD (mm)")
ax1.set_title("Power (2012) Framewise Displacement & Cluster #1 ROI BOLD")
ax1.legend(fontsize=8)
ax2.plot(t_idx, roi1_ts, marker="o", lw=1.3, color="#10b981", label="Cluster #1 Mean BOLD")
for sf in scrub_frames:
    ax2.axvline(sf, color="#ef4444", ls=":", lw=1.0, alpha=0.8)
ax2.set_xlabel("Frame")
ax2.set_ylabel("Signal (a.u.)")
ax2.legend(fontsize=8)
plt.tight_layout()
plt.show()`),
      ]);
    case "bids-health-ersp-scrub":
      return makeNotebook("python", [
        nbCell("markdown", `# Tutorial 10: BIDS Health, EEG \`BAD_*\` / ERSP & SPM Motion Scrubbing (Pyodide)

This **100% offline** Pyodide tutorial (zero Linux VM boot) demonstrates the Wave O workflows end-to-end:

1. **Generate a valid BIDS dataset** in \`/data/tutorial10_bids/\` with both **EEG** (synthetic 256 Hz EDF+ recording with event-locked 10 Hz alpha desynchronization + a \`BAD_muscle\` burst in \`*_events.tsv\`) and **fMRI** (synthetic 4D BOLD \`.nii\` + SPM \`rp_*.txt\` translation-first 6-DOF motion sidecar).
2. **Verify MNE-aligned \`BAD_*\` exclusion & Total-Power ERSP** using \`scipy.signal.spectrogram(..., detrend='constant', scaling='density', mode='psd')\` with full-support baseline frames (\`[-600, -50] ms\`).
3. **Export BIDS/fMRIPrep motion-scrubbing confounds** (\`framewise_displacement\` + \`motion_outlier00\` one-hot spike regressors) from SPM \`rp_*.txt\`.
4. **Inspect interactively**: open \`tutorial10_bids\` in **Local BIDS Inspector**, **EEG Viewer** (click **ERSP** & toggle **Excl. BAD**), or **NiiVue** (**4D Plot → Save Scrub TSV**).`),
        nbCell("code", `import json, os, struct
import numpy as np

root = "/drive/tutorial10_bids" if os.path.isdir("/drive") else ("/data/tutorial10_bids" if os.path.isdir("/data") else "tutorial10_bids")
eeg_dir = f"{root}/sub-01/eeg"
func_dir = f"{root}/sub-01/func"
os.makedirs(eeg_dir, exist_ok=True)
os.makedirs(func_dir, exist_ok=True)

with open(f"{root}/dataset_description.json", "w") as f:
    json.dump({"Name": "Tutorial 10 BIDS Health & ERSP Demo", "BIDSVersion": "1.9.0"}, f, indent=2)
with open(f"{root}/participants.tsv", "w") as f:
    f.write("participant_id\\tage\\tgroup\\nsub-01\\t27\\tcontrol\\n")

# 1. Synthetic 256 Hz, 18 s EDF+ recording on Cz with 10 Hz alpha ERD after 'stim' events + a BAD_muscle burst
fs = 256
n_rec = 18
n_tot = fs * n_rec
rng = np.random.default_rng(10)
t = np.arange(n_tot, dtype=np.float64) / fs
# Baseline 10 Hz alpha (12 uV) + light noise
sig = 12.0 * np.sin(2.0 * np.pi * 10.0 * t) + rng.normal(0.0, 1.5, n_tot)
stim_onsets = [2.0, 5.0, 8.0, 11.0, 14.0]
for on in stim_onsets:
    # Event-related desynchronization (alpha suppression -75% from +150..+750 ms)
    m = (t >= on + 0.15) & (t <= on + 0.75)
    sig[m] *= 0.25
# Inject a massive muscle artifact burst overlapping the 3rd event (onset=8.0 s)
bad_start, bad_dur = 7.7, 0.8
bad_mask = (t >= bad_start) & (t < bad_start + bad_dur)
sig[bad_mask] += 350.0 * np.sin(2.0 * np.pi * 28.0 * t[bad_mask])

def write_single_ch_edf(path, data_uv, sfreq, label="Cz"):
    pmin, pmax = -500.0, 500.0
    dmin, dmax = -32768, 32767
    clipped = np.clip(data_uv, pmin, pmax)
    dig = np.round((clipped - pmin) / (pmax - pmin) * (dmax - dmin) + dmin).astype("<i2")
    n_records = len(dig) // sfreq
    def pad(s, n): return s.encode("ascii")[:n].ljust(n, b" ")
    hdr = b"".join([
        pad("0", 8), pad("sub-01", 80), pad("Startdate 01-JAN-2026", 80),
        pad("01.01.26", 8), pad("00.00.00", 8), pad(str(256 + 256), 8),
        pad("", 44), pad(str(n_records), 8), pad("1", 8), pad("1", 4),
        pad(label, 16), pad("Ag/AgCl", 80), pad("uV", 8),
        pad(f"{pmin:.1f}", 8), pad(f"{pmax:.1f}", 8),
        pad(str(dmin), 8), pad(str(dmax), 8),
        pad("", 80), pad(str(sfreq), 8), pad("", 32),
    ])
    with open(path, "wb") as f:
        f.write(hdr)
        f.write(dig[: n_records * sfreq].tobytes())

edf_path = f"{eeg_dir}/sub-01_task-erd_eeg.edf"
write_single_ch_edf(edf_path, sig, fs, "Cz")
with open(f"{eeg_dir}/sub-01_task-erd_eeg.json", "w") as f:
    json.dump({"TaskName": "erd", "SamplingFrequency": fs, "PowerLineFrequency": 50, "EEGReference": "Cz"}, f, indent=2)
with open(f"{eeg_dir}/sub-01_task-erd_channels.tsv", "w") as f:
    f.write("name\\ttype\\tunits\\tsampling_frequency\\tstatus\\nCz\\tEEG\\tuV\\t256\\tgood\\n")
ev_lines = ["onset\\tduration\\ttrial_type"]
for on in stim_onsets:
    ev_lines.append(f"{on:.3f}\\t0.100\\tstim")
ev_lines.append(f"{bad_start:.3f}\\t{bad_dur:.3f}\\tBAD_muscle")
with open(f"{eeg_dir}/sub-01_task-erd_events.tsv", "w") as f:
    f.write("\\n".join(ev_lines) + "\\n")

# 2. Synthetic uncompressed 4D BOLD .nii + SPM rp_*.txt (translation-first: tx ty tz rx ry rz)
nx, ny, nz, nt = 8, 8, 6, 20
bold = (500.0 + rng.normal(0.0, 4.0, (nx, ny, nz, nt))).astype("<f4")
hdr = bytearray(352)
struct.pack_into("<i", hdr, 0, 348)
struct.pack_into("<5h", hdr, 40, 4, nx, ny, nz, nt)
struct.pack_into("<2h", hdr, 70, 16, 32)
struct.pack_into("<5f", hdr, 76, 1.0, 3.0, 3.0, 3.0, 2.0)
struct.pack_into("<f", hdr, 108, 352.0)
struct.pack_into("<2f", hdr, 112, 1.0, 0.0)
hdr[123] = 2  # mm
struct.pack_into("<2h", hdr, 252, 1, 1)
struct.pack_into("<4f", hdr, 280, 3.0, 0.0, 0.0, 0.0)
struct.pack_into("<4f", hdr, 296, 0.0, 3.0, 0.0, 0.0)
struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 3.0, 0.0)
hdr[344:348] = b"n+1\\x00"
nii_path = f"{func_dir}/sub-01_task-rest_bold.nii"
with open(nii_path, "wb") as f:
    f.write(hdr)
    f.write(bold.tobytes(order="F"))
with open(f"{func_dir}/sub-01_task-rest_bold.json", "w") as f:
    json.dump({"TaskName": "rest", "RepetitionTime": 2.0}, f, indent=2)

# SPM rp_*.txt: [trans_x(mm), trans_y(mm), trans_z(mm), rot_x(rad), rot_y(rad), rot_z(rad)]
rp = np.zeros((nt, 6), dtype=np.float64)
rp[10, 0] = 0.85   # 0.85 mm translation jump at frame 10
rp[10, 3] = 0.008  # + 50*0.008 = 0.40 mm rotational displacement -> FD = 1.25 mm!
rp_path = f"{func_dir}/rp_sub-01_task-rest_bold.txt"
np.savetxt(rp_path, rp, fmt="%.6f")
print("Created Tutorial 10 BIDS dataset in", root)`),
        nbCell("code", `from scipy import signal
import matplotlib.pyplot as plt

# 1. Compute ERSP on Cz rejecting BAD_muscle-overlapping epochs (matches browser computeErsp)
W = 128  # 0.5 s periodic Hann window at 256 Hz
half_w = W // 2
hop = max(1, int(round(0.02 * fs)))
pre_s, post_s = 0.6, 1.0
n_pre, n_post = int(round(pre_s * fs)), int(round(post_s * fs))
n_samp = n_pre + n_post + 1 + 2 * half_w

epochs_clean = []
rejected_bad = 0
for on in stim_onsets:
    ep_s = on - pre_s - half_w / fs
    ep_e_incl = ep_s + n_samp / fs
    if ep_s < bad_start + bad_dur and ep_e_incl > bad_start:
        rejected_bad += 1
        continue
    i0 = int(round(ep_s * fs))
    epochs_clean.append(sig[i0 : i0 + n_samp])

spec_sum = None
for ep in epochs_clean:
    f_e, t_e, Sxx = signal.spectrogram(
        ep, fs=fs, window="hann", nperseg=W, noverlap=W - hop,
        detrend="constant", scaling="density", mode="psd",
    )
    spec_sum = Sxx if spec_sum is None else (spec_sum + Sxx)

p_mean = spec_sum / len(epochs_clean)
times_sec = t_e - (n_pre + half_w) / fs
half_sec = (W / 2.0) / fs
base_mask = ((times_sec - half_sec) >= -pre_s - 1e-9) & ((times_sec + half_sec) <= -0.05 + 1e-9)
b_pow = np.mean(p_mean[:, base_mask], axis=1, keepdims=True)
ersp_db = 10.0 * np.log10(np.maximum(p_mean, 1e-30) / np.maximum(b_pow, 1e-30))

alpha_idx = int(np.argmin(np.abs(f_e - 10.0)))
post_mask = (times_sec >= 0.25) & (times_sec <= 0.65)
alpha_erd_db = float(np.mean(ersp_db[alpha_idx, post_mask]))
print(f"ERSP accepted={len(epochs_clean)}, rejected_bad={rejected_bad}, base_frames={int(np.sum(base_mask))}, 10 Hz ERD={alpha_erd_db:.2f} dB")

# 2. Compute Power (2012) FD from SPM rp_*.txt (translation-first!) and write BIDS scrub confounds TSV
fd = np.zeros(nt, dtype=np.float64)
d = np.abs(np.diff(rp, axis=0))
fd[1:] = d[:, 0] + d[:, 1] + d[:, 2] + 50.0 * (d[:, 3] + d[:, 4] + d[:, 5])
outliers = [i for i in range(1, nt) if fd[i] > 0.5]
scrub_path = f"{func_dir}/sub-01_task-rest_bold_desc-motion_scrub.tsv"
hdr_cols = ["framewise_displacement"] + [f"motion_outlier{k:02d}" for k in range(len(outliers))]
rows_out = ["\\t".join(hdr_cols)]
for i in range(nt):
    fd_str = "n/a" if i == 0 else f"{fd[i]:.6f}"
    flags = ["1" if outliers[k] == i else "0" for k in range(len(outliers))]
    rows_out.append("\\t".join([fd_str] + flags))
with open(scrub_path, "w") as f:
    f.write("\\n".join(rows_out) + "\\n")
print(f"SPM rp_*.txt Power FD max={np.max(fd[1:]):.2f} mm, outliers={outliers} -> saved {scrub_path}")

fig, ax = plt.subplots(figsize=(7.0, 3.2))
f_mask = f_e <= 35.0
im = ax.pcolormesh(times_sec * 1000.0, f_e[f_mask], ersp_db[f_mask, :], shading="auto", cmap="RdBu_r", vmin=-12, vmax=12)
ax.axvline(0.0, color="#f59e0b", ls="--", lw=1.2)
ax.set_xlabel("Time relative to stimulus (ms)")
ax.set_ylabel("Frequency (Hz)")
ax.set_title(f"Total-Power ERSP (Cz, n={len(epochs_clean)}, 10 Hz ERD = {alpha_erd_db:.1f} dB)")
fig.colorbar(im, ax=ax, label="dB rel. baseline")
plt.tight_layout()
plt.show()`),
      ]);
    case "seed-connectivity-group-stats":
      return makeNotebook("python", [
        nbCell("markdown", `# Tutorial 11: Seed-Based fMRI Connectivity & Group FDR Statistics (Pyodide)

This notebook runs **in-browser inside the Pyodide kernel** with **zero Linux VM boot and no external dataset downloads** (synthetic resting-state BOLD and cohort tables are generated deterministically in-memory; Pyodide loads its WebAssembly runtime once on cold start):

1. Creates a deterministic BIDS dataset in \`/drive/tutorial11_bids\` (visible in NiiVue & BIDS Inspector as \`/data/tutorial11_bids\`) containing a 4D resting-state BOLD run (\`sub-01_task-rest_bold.nii.gz\`) paired with an FSL MCFLIRT 6-DOF motion file (\`sub-01_task-rest_bold.par\`, rotation-first \`[rx, ry, rz, tx, ty, tz]\`) with 4 high-motion spike frames.
2. Demonstrates how **Power (2012) FD > 0.5 mm scrubbing** removes motion-induced spurious correlation on a noise ROI while preserving strong positive (PCC↔mPFC) and negative (PCC↔DLPFC) seed connectivity, and saves the whole-brain Fisher-$z$ stat-map (\`sub-01_task-rest_stat-z_statmap.nii.gz\`) ready for NiiVue's 3D Cluster Finder.
3. Runs a 10-subject 2-group multi-ROI cohort analysis (Welch's $t$, Mann-Whitney $U$, small-sample Hedges' $g$, and Benjamini-Hochberg FDR $q$-values) in SciPy.`),
        nbCell("code", `import gzip, json, os, struct
import numpy as np

root = "/drive/tutorial11_bids" if os.path.isdir("/drive") else ("/data/tutorial11_bids" if os.path.isdir("/data") else "tutorial11_bids")
func_dir = f"{root}/sub-01/func"
deriv_dir = f"{root}/derivatives"
os.makedirs(func_dir, exist_ok=True)
os.makedirs(deriv_dir, exist_ok=True)

with open(f"{root}/dataset_description.json", "w") as f:
    json.dump({"Name": "Tutorial 11 Seed Connectivity & Group Stats", "BIDSVersion": "1.9.0"}, f, indent=2)

# 10-subject BIDS participants table (5 control, 5 patient)
p_lines = ["participant_id\\tage\\tgroup"]
for i in range(1, 11):
    grp = "control" if i <= 5 else "patient"
    p_lines.append(f"sub-{i:02d}\\t{24 + i}\\t{grp}")
with open(f"{root}/participants.tsv", "w") as f:
    f.write("\\n".join(p_lines) + "\\n")

def write_nifti1_gz(path, arr, voxel_mm=(3.0, 3.0, 3.0), tr_sec=2.0):
    data = np.asarray(arr, dtype="<f4")
    ndim = data.ndim
    hdr = bytearray(352)
    struct.pack_into("<i", hdr, 0, 348)
    dims = [ndim] + list(data.shape) + [1] * (7 - ndim)
    struct.pack_into("<8h", hdr, 40, *dims)
    struct.pack_into("<2h", hdr, 70, 16, 32)  # FLOAT32
    pixdim = [1.0, float(voxel_mm[0]), float(voxel_mm[1]), float(voxel_mm[2]), float(tr_sec) if ndim >= 4 else 1.0]
    struct.pack_into("<5f", hdr, 76, *pixdim)
    struct.pack_into("<f", hdr, 108, 352.0)
    struct.pack_into("<2f", hdr, 112, 1.0, 0.0)
    hdr[123] = 2 | (8 if ndim >= 4 else 0)  # mm (+ sec for 4D)
    ox = -float(voxel_mm[0]) * data.shape[0] * 0.5
    oy = -float(voxel_mm[1]) * data.shape[1] * 0.5
    oz = -float(voxel_mm[2]) * data.shape[2] * 0.5
    struct.pack_into("<2h", hdr, 252, 1, 1)  # qform/sform = scanner anat (identical affine)
    struct.pack_into("<3f", hdr, 268, ox, oy, oz)  # qoffset_x/y/z matching sform origin
    struct.pack_into("<4f", hdr, 280, float(voxel_mm[0]), 0.0, 0.0, ox)
    struct.pack_into("<4f", hdr, 296, 0.0, float(voxel_mm[1]), 0.0, oy)
    struct.pack_into("<4f", hdr, 312, 0.0, 0.0, float(voxel_mm[2]), oz)
    hdr[344:348] = b"n+1\\x00"
    with gzip.open(path, "wb", compresslevel=1) as gz:
        gz.write(hdr)
        gz.write(data.tobytes(order="F"))

# Synthetic 4D resting-state BOLD (16x16x12x60, TR=2.0s) with planted networks + 4 motion spikes
rng = np.random.default_rng(11)
nx, ny, nz, nt = 16, 16, 12, 60
tr = 2.0
t = np.arange(nt, dtype=np.float64) * tr

xx, yy, zz = np.meshgrid(np.arange(nx), np.arange(ny), np.arange(nz), indexing="ij")
brain = (((xx - 7.5) / 6.5) ** 2 + ((yy - 7.5) / 6.5) ** 2 + ((zz - 5.5) / 4.8) ** 2) <= 1.0
seed_mask = (xx >= 6) & (xx <= 9) & (yy >= 3) & (yy <= 5) & (zz >= 4) & (zz <= 7)      # PCC-like seed
target_mask = (xx >= 6) & (xx <= 9) & (yy >= 10) & (yy <= 12) & (zz >= 4) & (zz <= 7)  # mPFC-like (+)
anti_mask = (xx >= 11) & (xx <= 13) & (yy >= 7) & (yy <= 9) & (zz >= 4) & (zz <= 7)    # DLPFC-like (-)
noise_mask = (xx >= 2) & (xx <= 4) & (yy >= 7) & (yy <= 9) & (zz >= 4) & (zz <= 7)     # Motion-corrupted null ROI

rsn = np.sin(2.0 * np.pi * 0.04 * t) + 0.6 * np.cos(2.0 * np.pi * 0.07 * t)
rsn = (rsn - rsn.mean()) / rsn.std()

# FSL MCFLIRT .par: [rx(rad), ry(rad), rz(rad), tx(mm), ty(mm), tz(mm)]
par = rng.normal(0.0, 0.0005, (nt, 6))
par[:, 3:6] = rng.normal(0.0, 0.03, (nt, 3))
spike_frames = [12, 27, 41, 52]
motion_artifact = np.zeros(nt, dtype=np.float64)
for sf in spike_frames:
    par[sf:, 3] += 0.95   # +0.95 mm step translation shift at frame sf
    par[sf:, 0] += 0.008  # +50*0.008 = 0.40 mm rotational step -> FD > 1.3 mm strictly on frame sf
    motion_artifact[sf] = 28.0

bold = np.zeros((nx, ny, nz, nt), dtype=np.float32)
base_noise = rng.normal(0.0, 2.0, (nx, ny, nz, nt))
bold[brain] = (1000.0 + base_noise[brain] + motion_artifact[None, :]).astype(np.float32)
bold[seed_mask] += (10.0 * rsn)[None, :].astype(np.float32)
bold[target_mask] += (9.5 * rsn)[None, :].astype(np.float32)
bold[anti_mask] += (-9.0 * rsn)[None, :].astype(np.float32)
# noise_mask carries only baseline noise + global motion spikes (no true RSN coupling!)

bold_path = f"{func_dir}/sub-01_task-rest_bold.nii.gz"
par_path = f"{func_dir}/sub-01_task-rest_bold.par"
write_nifti1_gz(bold_path, bold, voxel_mm=(3.0, 3.0, 3.0), tr_sec=tr)
with open(f"{func_dir}/sub-01_task-rest_bold.json", "w") as f:
    json.dump({"TaskName": "rest", "RepetitionTime": tr}, f, indent=2)
np.savetxt(par_path, par, fmt="%.6f")

# Deterministic 10-subject 4-ROI cohort Fisher-z table (control vs patient)
roi_specs = [
    ("DMN_PCC_mPFC",   0.95, 0.42, 0.09),  # strong true decrease in patients
    ("DMN_DLPFC_anti", -0.66, -0.24, 0.10), # reduced anti-correlation in patients
    ("Motor_L_R",      0.56, 0.54, 0.11),  # null ROI
    ("Visual_V1_V2",   0.71, 0.69, 0.10),  # null ROI
]
cohort_rows = ["participant_id\\tgroup\\troi\\tfisher_z"]
for roi_name, mu_c, mu_p, sd in roi_specs:
    for i in range(1, 11):
        grp = "control" if i <= 5 else "patient"
        mu = mu_c if grp == "control" else mu_p
        val = mu + rng.normal(0.0, sd)
        cohort_rows.append(f"sub-{i:02d}\\t{grp}\\t{roi_name}\\t{val:.4f}")
cohort_tsv = f"{deriv_dir}/connectivity_cohort_z.tsv"
with open(cohort_tsv, "w") as f:
    f.write("\\n".join(cohort_rows) + "\\n")

print(f"Created Tutorial 11 BIDS dataset in {root} (4D BOLD={bold.shape}, spikes={spike_frames})")`),
        nbCell("code", `# Part 1: Power (2012) FD motion scrubbing & whole-brain seed Pearson r / Fisher-z stat-map
d_par = np.abs(np.diff(par, axis=0))
fd = np.zeros(nt, dtype=np.float64)
# MCFLIRT .par is rotation-first: cols 0..2 = rad (50 mm sphere), cols 3..5 = mm
fd[1:] = 50.0 * (d_par[:, 0] + d_par[:, 1] + d_par[:, 2]) + (d_par[:, 3] + d_par[:, 4] + d_par[:, 5])
keep = fd <= 0.5
scrubbed_idx = [int(i) for i in np.where(~keep)[0]]

def seed_corr_map(vol4d, mask3d, seed3d, frame_mask):
    ts = vol4d[:, :, :, frame_mask].astype(np.float64)
    seed_ts = ts[seed3d].mean(axis=0)
    seed_c = seed_ts - seed_ts.mean()
    seed_norm = np.linalg.norm(seed_c)
    vox = ts[mask3d]
    vox_c = vox - vox.mean(axis=1, keepdims=True)
    vox_norm = np.linalg.norm(vox_c, axis=1)
    r_vals = np.zeros(vox.shape[0], dtype=np.float64)
    good = (vox_norm > 1e-12) & (seed_norm > 1e-12)
    r_vals[good] = (vox_c[good] @ seed_c) / (vox_norm[good] * seed_norm)
    r_map = np.zeros(vol4d.shape[:3], dtype=np.float32)
    r_map[mask3d] = np.clip(r_vals, -0.9999, 0.9999).astype(np.float32)
    return r_map

r_unscrub = seed_corr_map(bold, brain, seed_mask, np.ones(nt, dtype=bool))
r_scrub = seed_corr_map(bold, brain, seed_mask, keep)
z_scrub = np.arctanh(np.clip(r_scrub.astype(np.float64), -0.9999, 0.9999)).astype(np.float32)

statmap_path = f"{func_dir}/sub-01_task-rest_stat-z_statmap.nii.gz"
write_nifti1_gz(statmap_path, z_scrub, voxel_mm=(3.0, 3.0, 3.0))

target_r = float(r_scrub[target_mask].mean())
anti_r = float(r_scrub[anti_mask].mean())
noise_r_raw = float(r_unscrub[noise_mask].mean())
noise_r_scrub = float(r_scrub[noise_mask].mean())

print(f"Power FD max={fd.max():.2f} mm, scrubbed {len(scrubbed_idx)}/{nt} frames: {scrubbed_idx}")
print(f"Seed PCC -> mPFC target (scrubbed):    r = {target_r:+.3f} (z = {float(z_scrub[target_mask].mean()):+.3f})")
print(f"Seed PCC -> DLPFC anti  (scrubbed):    r = {anti_r:+.3f} (z = {float(z_scrub[anti_mask].mean()):+.3f})")
print(f"Seed PCC -> Noise ROI (unscrub -> scrub): r = {noise_r_raw:+.3f} -> {noise_r_scrub:+.3f}")
print(f"Saved Fisher-z connectivity map to {statmap_path}")`),
        nbCell("code", `# Part 2: 10-subject 2-group ROI statistics (Welch t, Mann-Whitney U, Hedges' g, BH-FDR)
from scipy import stats
import matplotlib.pyplot as plt

by_roi = {}
with open(cohort_tsv, "r") as f:
    f.readline()
    for line in f:
        pid, grp, roi, val = line.strip().split("\\t")
        by_roi.setdefault(roi, {"control": [], "patient": []})[grp].append(float(val))

roi_names = [r[0] for r in roi_specs]
results = []
raw_p = []
for roi in roi_names:
    g1 = np.asarray(by_roi[roi]["control"], dtype=np.float64)
    g2 = np.asarray(by_roi[roi]["patient"], dtype=np.float64)
    t_res = stats.ttest_ind(g1, g2, equal_var=False)
    u_res = stats.mannwhitneyu(g1, g2, alternative="two-sided")
    n1, n2 = len(g1), len(g2)
    sp = np.sqrt(((n1 - 1) * g1.var(ddof=1) + (n2 - 1) * g2.var(ddof=1)) / (n1 + n2 - 2))
    d = (g1.mean() - g2.mean()) / sp if sp > 0 else 0.0
    j = 1.0 - 3.0 / (4.0 * (n1 + n2 - 2) - 1.0)  # Hedges' small-sample correction
    g_hedges = d * j
    p_val = float(t_res.pvalue)
    raw_p.append(p_val)
    results.append({
        "roi": roi,
        "ctrl_mean": float(g1.mean()),
        "pat_mean": float(g2.mean()),
        "welch_t": float(t_res.statistic),
        "p_welch": p_val,
        "p_mwu": float(u_res.pvalue),
        "hedges_g": float(g_hedges),
    })

# Exact Benjamini-Hochberg FDR adjustment
m = len(raw_p)
order = np.argsort(raw_p)
q_bh = np.empty(m, dtype=np.float64)
running_min = 1.0
for rank_rev in range(m - 1, -1, -1):
    idx = order[rank_rev]
    q_val = min(running_min, raw_p[idx] * m / (rank_rev + 1))
    running_min = q_val
    q_bh[idx] = min(1.0, q_val)

print(f"{'ROI':<16} {'Ctrl z':>7} {'Pat z':>7} {'Welch t':>8} {'p_welch':>9} {'q_FDR':>9} {'p_MWU':>9} {'Hedges g':>9}")
for i, row in enumerate(results):
    row["q_fdr"] = float(q_bh[i])
    sig = "*" if row["q_fdr"] < 0.05 else ""
    print(f"{row['roi']:<16} {row['ctrl_mean']:+7.3f} {row['pat_mean']:+7.3f} {row['welch_t']:+8.2f} {row['p_welch']:9.4f} {row['q_fdr']:9.4f}{sig:<1} {row['p_mwu']:9.4f} {row['hedges_g']:+9.2f}")

fig, axes = plt.subplots(1, 2, figsize=(9.2, 3.6))
im = axes[0].imshow(z_scrub[:, :, 5].T, origin="lower", cmap="RdBu_r", vmin=-2.0, vmax=2.0)
axes[0].set_title("Scrubbed Seed Connectivity (Fisher z, z=5)")
axes[0].set_xlabel("X (vox)")
axes[0].set_ylabel("Y (vox)")
fig.colorbar(im, ax=axes[0], label="Fisher z")

x = np.arange(len(results))
w = 0.36
axes[1].bar(x - w / 2, [r["ctrl_mean"] for r in results], w, label="Control (n=5)", color="#5aa9ff")
axes[1].bar(x + w / 2, [r["pat_mean"] for r in results], w, label="Patient (n=5)", color="#f59e0b")
axes[1].axhline(0.0, color="#666", lw=0.8)
axes[1].set_xticks(x)
axes[1].set_xticklabels([r["roi"] + (" *" if r["q_fdr"] < 0.05 else "") for r in results], rotation=18, ha="right", fontsize=8)
axes[1].set_ylabel("Mean Fisher z")
axes[1].set_title("Cohort Connectivity (* BH-FDR q < 0.05)")
axes[1].legend(fontsize=8)
plt.tight_layout()
plt.show()
sig_rois = [r["roi"] for r in results if r["q_fdr"] < 0.05]
print(f"TUTORIAL11_FDR_DONE sig={','.join(sig_rois)}")`),
      ]);
    case "ai-assisted-neuroimaging":
      return makeNotebook("python", [
        nbCell(
          "markdown",
          [
            "# Tutorial 12: AI-Assisted Neuroimaging with Jupyternaut",
            "",
            "Neurodesk JupyterLite ships with **Jupyternaut (Jupyter AI Lite)** wired to **11 Neurodesk neuroimaging AI tools** and three privacy tiers:",
            "",
            "1. **Neurodesk Local (WebGPU/WASM — Zero Egress)**: Runs compact ONNX instruct models (`Qwen2.5-0.5B-Instruct`, `SmolLM2-360M-Instruct`, `SmolLM2-135M-Instruct`) directly inside your browser via self-hosted Transformers.js + ONNX Runtime Web. **Zero API key, zero prompt egress** — weights download once from Hugging Face Hub into local browser storage (`Storage → Clear ML Cache`) with live download progress in the top bar, and browser-local tool calling (`supportsToolCalling: true`) obeys the exact same approval guardrails as Ollama and cloud models.",
            "2. **Local Ollama**: Connect to `http://localhost:11434` on your own workstation (supports automatic tool calling across all 11 Neurodesk tools with tool-capable models).",
            "3. **Cloud Providers (OpenAI / Anthropic / Google / OpenRouter)**: Bring your own API key in **AI Settings** (supports automatic tool calling across all 11 Neurodesk tools).",
            "",
            "All mutating tools (`neurodesk_pin_container`, `neurodesk_create_pipeline`, `neurodesk_run_boutiques_tool`) and mutating JupyterLab commands are **approval-gated by default**.",
          ].join("\n"),
        ),
        nbCell(
          "code",
          `import array, gzip, json, math, os, struct

# Pyodide mounts Neurodesk's shared /data workspace at /drive; container kernels mount it at /data.
workspace_root = "/drive" if os.path.isdir("/drive") else "/data"
root = os.path.join(workspace_root, "ai_demo_bids")
anat_dir = os.path.join(root, "sub-01", "anat")
eeg_dir = os.path.join(root, "sub-01", "eeg")
os.makedirs(anat_dir, exist_ok=True)
os.makedirs(eeg_dir, exist_ok=True)

with open(os.path.join(root, "dataset_description.json"), "w", encoding="utf-8") as f:
    json.dump({"Name": "Neurodesk AI Demo BIDS", "BIDSVersion": "1.9.0", "DatasetType": "raw"}, f, indent=2)

# 1. Deterministic synthetic MNI-space NIfTI-1 T1w phantom + BIDS JSON sidecar (pure stdlib)
nx, ny, nz = 24, 24, 20
voxels = array.array("f")
for zi in range(nz):
    dz = zi - 10
    for yi in range(ny):
        dy = yi - 12
        for xi in range(nx):
            dx = xi - 12
            r2 = dx * dx + dy * dy + dz * dz
            voxels.append(120.0 + 30.0 * math.exp(-r2 / 36.0) if r2 <= 64 else 0.0)
if struct.pack("=H", 1) != struct.pack("<H", 1):
    voxels.byteswap()

hdr = bytearray(352)
struct.pack_into("<i", hdr, 0, 348)
struct.pack_into("<8h", hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
struct.pack_into("<h", hdr, 70, 16)  # FLOAT32
struct.pack_into("<h", hdr, 72, 32)
struct.pack_into("<8f", hdr, 76, 1.0, 2.0, 2.0, 2.0, 0.0, 0.0, 0.0, 0.0)
struct.pack_into("<f", hdr, 108, 352.0)
struct.pack_into("<f", hdr, 112, 1.0)
struct.pack_into("<B", hdr, 123, 2)  # mm
struct.pack_into("<h", hdr, 254, 4)  # sform_code = 4 (MNI-152)
struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, -24.0)
struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, -24.0)
struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, -20.0)
hdr[344:348] = b"n+1\\x00"

t1_path = os.path.join(anat_dir, "sub-01_T1w.nii.gz")
with gzip.open(t1_path, "wb") as f:
    f.write(hdr)
    f.write(voxels.tobytes())

with open(os.path.join(anat_dir, "sub-01_T1w.json"), "w", encoding="utf-8") as f:
    json.dump({"Modality": "MR", "MagneticFieldStrength": 3.0, "EchoTime": 0.003, "RepetitionTime": 2.3}, f, indent=2)

# 2. Deterministic synthetic 2-channel EDF + BIDS channels/events TSV sidecars
n_ch, fs, n_rec = 2, 100, 2
header_bytes = 256 + n_ch * 256
edf = bytearray()
edf.extend(b"0       ")
edf.extend(b"sub-01".ljust(80))
edf.extend(b"Startdate 01-JAN-2026 neurodesk".ljust(80))
edf.extend(b"01.01.26")
edf.extend(b"00.00.00")
edf.extend(str(header_bytes).ljust(8).encode("ascii"))
edf.extend(b"".ljust(44))
edf.extend(str(n_rec).ljust(8).encode("ascii"))
edf.extend(b"1       ")
edf.extend(str(n_ch).ljust(4).encode("ascii"))
for vals, width in [
    (["Fp1", "Oz"], 16),
    (["EEG", "EEG"], 80),
    (["uV", "uV"], 8),
    (["-100", "-100"], 8),
    (["100", "100"], 8),
    (["-32768", "-32768"], 8),
    (["32767", "32767"], 8),
    (["HP:0.1Hz", "HP:0.1Hz"], 80),
    ([str(fs), str(fs)], 8),
    (["", ""], 32),
]:
    for v in vals:
        edf.extend(v.ljust(width).encode("ascii"))
for _ in range(n_rec * n_ch * fs):
    edf.extend(struct.pack("<h", 0))

eeg_path = os.path.join(eeg_dir, "sub-01_task-rest_eeg.edf")
with open(eeg_path, "wb") as f:
    f.write(edf)

with open(os.path.join(eeg_dir, "sub-01_task-rest_channels.tsv"), "w", encoding="utf-8") as f:
    f.write("name\\ttype\\tunits\\tstatus\\nFp1\\tEEG\\tuV\\tgood\\nOz\\tEEG\\tuV\\tgood\\n")
with open(os.path.join(eeg_dir, "sub-01_task-rest_events.tsv"), "w", encoding="utf-8") as f:
    f.write("onset\\tduration\\ttrial_type\\n0.5\\t0.2\\teyes_closed\\n")

print(f"TUTORIAL12_DEMO_DATA_READY t1={t1_path} eeg={eeg_path}")`),
        nbCell(
          "code",
          `import gzip, json, os, struct

# Verify NIfTI header geometry and write a reproducible .neurodesk-pipeline.json + .niivue.json bookmark
workspace_root = "/drive" if os.path.isdir("/drive") else "/data"
root = os.path.join(workspace_root, "ai_demo_bids")
t1_path = os.path.join(root, "sub-01", "anat", "sub-01_T1w.nii.gz")
with gzip.open(t1_path, "rb") as f:
    head = f.read(352)

dims = struct.unpack_from("<8h", head, 40)
pixdim = struct.unpack_from("<8f", head, 76)
sform_code = struct.unpack_from("<h", head, 254)[0]
assert dims[1:4] == (24, 24, 20), f"Unexpected dims {dims}"
assert sform_code == 4, f"Expected MNI-152 sform_code=4, got {sform_code}"

pipeline = {
    "schemaVersion": 1,
    "name": "ai_demo_smooth",
    "steps": [
        {
            "stepId": "step_1",
            "descriptorId": "niimath",
            "values": {
                "input": "ai_demo_bids/sub-01/anat/sub-01_T1w.nii.gz",
                "operations": "-s 2",
                "output": "derivatives/ai_demo/sub-01_T1w_smooth2mm.nii.gz",
            },
            "bindings": {},
        }
    ],
}
pipe_path = os.path.join(root, "ai_demo_smooth.neurodesk-pipeline.json")
with open(pipe_path, "w", encoding="utf-8") as f:
    json.dump(pipeline, f, indent=2)

bookmark = {
    "schemaVersion": 1,
    "sliceType": "multiplanar",
    "crosshairMM": [0.0, 0.0, 0.0],
    "volumes": [{"path": "ai_demo_bids/sub-01/anat/sub-01_T1w.nii.gz", "colormap": "gray", "opacity": 1.0}],
}
bm_path = os.path.join(root, "sub-01_T1w.niivue.json")
with open(bm_path, "w", encoding="utf-8") as f:
    json.dump(bookmark, f, indent=2)

print(f"TUTORIAL12_ARTIFACTS_READY dims={dims[1:4]} pixdim={tuple(round(v, 1) for v in pixdim[1:4])} pipeline={pipe_path}")`),
        nbCell(
          "markdown",
          [
            "## Try Jupyternaut Prompts on This Dataset",
            "",
            "Open the **Jupyternaut** chat sidebar on the left (with a tool-calling provider such as Ollama or Cloud) and ask:",
            "- *\"Inspect `/data/ai_demo_bids/sub-01/anat/sub-01_T1w.nii.gz` and tell me its voxel size, coordinate space, and BIDS TR/TE.\"* (calls `neurodesk_inspect_nifti_header`)",
            "- *\"Inspect `/data/ai_demo_bids/sub-01/eeg/sub-01_task-rest_eeg.edf` and list channels and events.\"* (calls `neurodesk_inspect_eeg_header`)",
            "- *\"Open `ai_demo_bids/sub-01/anat/sub-01_T1w.nii.gz` in NiiVue.\"* (calls `neurodesk_open_in_niivue`)",
            "- *\"Create a 2-step smoothing pipeline in `/data/ai_demo_bids/my_pipe.neurodesk-pipeline.json`.\"* (approval-gated `neurodesk_create_pipeline`)",
            "- Use **Neurodesk → Export Session Bundle (.neurodesk-session.zip)** from the command palette to package your notebook, pipeline, and NiiVue bookmark into a single reproducible ZIP.",
          ].join("\n"),
        ),
      ]);
    default:
      throw new Error(`Unknown tutorial "${id}"`);
  }
}
