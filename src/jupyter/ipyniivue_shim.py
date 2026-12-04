"""Lightweight browser-compatible ipyniivue shim for Neurodesk JupyterLite.

Works identically in both the Neurodesk Container (Python) kernel and Pyodide.
Emits `application/vnd.neurodesk.niivue+json` so JupyterLab's NiiVue MIME renderer
mounts an interactive NiiVue viewer backed by the shared /data workspace.
"""

from __future__ import annotations

import os
import re

NIIVUE_MIME = "application/vnd.neurodesk.niivue+json"
_URL_RE = re.compile(r"^[a-z][a-z0-9+.-]*://", re.IGNORECASE)


class SliceType:
    AXIAL = 0
    CORONAL = 1
    SAGITTAL = 2
    MULTIPLANAR = 3
    RENDER = 4


SLICE_TYPE = SliceType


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


class NiiVue:
    """Interactive NiiVue widget shim for Neurodesk notebooks."""

    def __init__(self, height: int = 460, slice_type=None, **options):
        self.volumes: list[dict] = []
        self.meshes: list[dict] = []
        self.height = height
        self.slice_type = slice_type
        self.options = dict(options)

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

    def _to_spec(self) -> dict:
        spec = {
            "version": 1,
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


__all__ = ["NiiVue", "SliceType", "SLICE_TYPE", "NIIVUE_MIME"]
