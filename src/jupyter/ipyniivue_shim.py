"""Lightweight browser-compatible ipyniivue shim for Neurodesk JupyterLite.

Works identically in both the Neurodesk Container (Python) kernel and Pyodide.
Emits `application/vnd.neurodesk.niivue+json` so JupyterLab's NiiVue MIME renderer
mounts an interactive NiiVue viewer backed by the shared workspace, and reads back
interactive crosshair, window/level, 4D frame, and drawn ROI mask snapshots via
workspace sidecar files under `.neurodesk-niivue/`.
"""

from __future__ import annotations

import gzip
import json
import math
import os
import re
import struct
import uuid

__version__ = "0.2.0"

NIIVUE_MIME = "application/vnd.neurodesk.niivue+json"
_URL_RE = re.compile(r"^[a-z][a-z0-9+.-]*://", re.IGNORECASE)
_VIEWER_ID_RE = re.compile(r"^[a-z0-9]{8,32}$")
_SIDECAR_DIR = ".neurodesk-niivue"


class SliceType:
    AXIAL = 0
    CORONAL = 1
    SAGITTAL = 2
    MULTIPLANAR = 3
    RENDER = 4


SLICE_TYPE = SliceType


def _workspace_root() -> str:
    """Resolve the active workspace root (/drive in Pyodide, /data in Container)."""
    for candidate in ("/drive", "/data"):
        if os.path.isdir(candidate):
            return candidate
    return os.getcwd()


def _resolve_layer(item):
    if isinstance(item, (str, os.PathLike)):
        entry = {"path": os.fspath(item)}
    elif isinstance(item, dict):
        entry = dict(item)
    else:
        entry = {
            k: getattr(item, k)
            for k in ("path", "url", "name", "colormap", "opacity", "cal_min", "cal_max")
            if hasattr(item, k) and getattr(item, k) is not None
        }
    if "path" in entry and entry["path"] is not None:
        raw = os.fspath(entry["path"])
        if _URL_RE.match(raw):
            entry["url"] = raw
            entry.pop("path", None)
        else:
            entry["path"] = os.path.abspath(raw)
    return entry


def _load_nifti_without_nibabel(path: str):
    """Minimal pure-NumPy NIfTI-1 (.nii / .nii.gz) reader preserving native storage order."""
    import numpy as np

    with open(path, "rb") as fh:
        magic2 = fh.read(2)
    if magic2 == b"\x1f\x8b":
        with gzip.open(path, "rb") as gz:
            raw = gz.read()
    else:
        with open(path, "rb") as fh:
            raw = fh.read()

    if len(raw) < 348:
        raise ValueError(f"File too small to be a NIfTI-1 image: {path}")

    le_size = struct.unpack_from("<i", raw, 0)[0]
    be_size = struct.unpack_from(">i", raw, 0)[0]
    if le_size == 348:
        endian = "<"
    elif be_size == 348:
        endian = ">"
    else:
        raise ValueError(f"Unsupported NIfTI header size (expected 348): {path}")

    dims = struct.unpack_from(f"{endian}8h", raw, 40)
    ndim = max(1, min(int(dims[0]), 7))
    shape = tuple(int(dims[i + 1]) for i in range(ndim))
    datatype = struct.unpack_from(f"{endian}h", raw, 70)[0]
    vox_offset = max(348, int(struct.unpack_from(f"{endian}f", raw, 108)[0]))
    scl_slope = struct.unpack_from(f"{endian}f", raw, 112)[0]
    scl_inter = struct.unpack_from(f"{endian}f", raw, 116)[0]

    dtype_map = {
        2: np.uint8,
        4: np.int16,
        8: np.int32,
        16: np.float32,
        64: np.float64,
        256: np.int8,
        512: np.uint16,
        768: np.uint32,
    }
    base_dtype = dtype_map.get(datatype)
    if base_dtype is None:
        raise ValueError(f"Unsupported NIfTI datatype code {datatype}; install nibabel to read it.")

    dt = np.dtype(base_dtype).newbyteorder(endian)
    count = 1
    for s in shape:
        count *= s
    arr = np.frombuffer(raw, dtype=dt, count=count, offset=vox_offset).copy()
    arr = arr.reshape(shape, order="F")
    if math.isfinite(scl_slope) and scl_slope != 0.0:
        inter = float(scl_inter) if math.isfinite(scl_inter) else 0.0
        if scl_slope != 1.0 or inter != 0.0:
            arr = arr.astype(np.float64) * float(scl_slope) + inter
    return arr


class NiiVue:
    """Interactive NiiVue widget shim for Neurodesk notebooks with two-way state bridge."""

    def __init__(self, height: int = 460, slice_type=None, viewer_id: str | None = None, **options):
        self.volumes: list[dict] = []
        self.meshes: list[dict] = []
        self.height = height
        self.slice_type = slice_type
        self.options = dict(options)
        if viewer_id is not None:
            if not isinstance(viewer_id, str) or not _VIEWER_ID_RE.match(viewer_id):
                raise ValueError("viewer_id must match ^[a-z0-9]{8,32}$")
            self.viewer_id = viewer_id
        else:
            self.viewer_id = uuid.uuid4().hex[:12]

    def load_volumes(self, volumes):
        self.volumes = [_resolve_layer(v) for v in volumes]
        return self

    def add_volume(self, volume):
        self.volumes.append(_resolve_layer(volume))
        return self

    def load_meshes(self, meshes):
        self.meshes = [_resolve_layer(m) for m in meshes]
        return self

    def add_mesh(self, mesh):
        self.meshes.append(_resolve_layer(mesh))
        return self

    def set_slice_type(self, slice_type):
        self.slice_type = slice_type
        return self

    def _snapshot_path(self) -> str:
        return os.path.join(_workspace_root(), _SIDECAR_DIR, f"{self.viewer_id}.json")

    def state(self) -> dict | None:
        """Read the latest interactive viewer state snapshot from the workspace bridge."""
        path = self._snapshot_path()
        if not os.path.isfile(path):
            return None
        try:
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def get_crosshair(self) -> dict | None:
        """Return the current crosshair as {'mm': ..., 'vox': ..., 'ijk': ...}, or None."""
        st = self.state()
        if not st:
            return None
        mm = st.get("crosshairMM")
        vox = st.get("crosshairVox")
        ijk = st.get("crosshairIjk")
        return {
            "mm": tuple(float(v) for v in mm[:3]) if isinstance(mm, list) and len(mm) >= 3 else None,
            "vox": tuple(int(round(v)) for v in vox[:3]) if isinstance(vox, list) and len(vox) >= 3 else None,
            "ijk": tuple(int(round(v)) for v in ijk[:3]) if isinstance(ijk, list) and len(ijk) >= 3 else None,
        }

    def get_window(self) -> tuple[float, float] | None:
        """Return the active layer's intensity window (cal_min, cal_max), or None."""
        st = self.state()
        if not st:
            return None
        lo = st.get("calMin")
        hi = st.get("calMax")
        if isinstance(lo, (int, float)) and isinstance(hi, (int, float)):
            return (float(lo), float(hi))
        return None

    def get_frame(self) -> int:
        """Return the active 4D frame index (0 for 3D volumes or before sync)."""
        st = self.state()
        if not st:
            return 0
        val = st.get("frame4D", 0)
        return int(val) if isinstance(val, (int, float)) else 0

    def get_roi_path(self) -> str | None:
        """Return the workspace path to the latest synced drawn ROI NIfTI, or None."""
        st = self.state()
        if not st:
            return None
        rel = st.get("roiPath")
        if not isinstance(rel, str) or not rel:
            return None
        norm = os.path.normpath(rel.replace("\\", "/"))
        if os.path.isabs(norm) or norm.startswith("..") or not norm.startswith(f"{_SIDECAR_DIR}{os.sep}"):
            return None
        base = os.path.basename(norm)
        if not base.startswith(f"{self.viewer_id}.") or not (base.endswith(".nii.gz") or base.endswith(".nii")):
            return None
        root = _workspace_root()
        sidecar_root = os.path.realpath(os.path.join(root, _SIDECAR_DIR))
        candidate = os.path.join(root, norm)
        if os.path.islink(candidate):
            return None
        full = os.path.realpath(candidate)
        if not full.startswith(sidecar_root + os.sep):
            return None
        return full if os.path.isfile(full) else None

    def get_roi_data(self):
        """Load the latest synced drawn ROI mask as a NumPy array (native NIfTI label integers)."""
        path = self.get_roi_path()
        if not path:
            return None
        try:
            import nibabel as nib
            import numpy as np

            img = nib.load(path, mmap=False)
            return np.asanyarray(img.dataobj)
        except ImportError:
            return _load_nifti_without_nibabel(path)

    def _to_spec(self) -> dict:
        spec = {
            "version": 1,
            "viewerId": self.viewer_id,
            "volumes": list(self.volumes),
            "meshes": list(self.meshes),
            "height": self.height,
        }
        if self.slice_type is not None:
            spec["sliceType"] = self.slice_type
        return spec

    def _repr_mimebundle_(self, include=None, exclude=None):
        names = [
            os.path.basename(v.get("name") or v.get("path") or v.get("url") or "layer")
            for v in (self.volumes + self.meshes)
        ]
        summary = f"NiiVue({', '.join(names) or 'empty'})"
        return {
            NIIVUE_MIME: self._to_spec(),
            "text/plain": summary,
        }

    def __repr__(self) -> str:
        return self._repr_mimebundle_()["text/plain"]


__all__ = ["NiiVue", "SliceType", "SLICE_TYPE", "NIIVUE_MIME", "__version__"]
