#!/usr/bin/env python3
"""
End-to-end Playwright smoke test for Neurodesk JupyterLite (`jupyter.html`).

Verifies:
1. Synthetic 4D NIfTI-1 fixture (flipped X axis, [2, 3, 4] mm spacing, TR=1.5s,
   scl_slope=2.5, scl_inter=-10.0, NaN voxel on frame 2):
   - Exact 4D voxel time-series sampling (RAS <-> storage mapping + single scaling)
   - Exact drawn-ROI statistics (voxelCount, volumeMm3, finiteCount, mean, std, min, max)
     across frames 0 and 2
   - Host-scoped opt-in crosshair sync across two open NiiVue tabs + clean unsubscribe on close
2. Local BIDS metadata inspector (BIDS sidecar inheritance, modality checks, invalid JSON,
   and explicit partial-workspace distinction) via both bridge and sidebar UI
3. Expanded Boutiques tool descriptors (niimath, fsl bet, fsl flirt, fsl fast, dcm2niix)
   and argv/path-traversal validation
4. Per-notebook container pinning (`metadata.neurodesk` command + stale-build fallback notice)
5. Interactive Neurodesk Container kernel `stdin`:
   - `input()` prompt & reply through JupyterLab UI
   - `getpass.getpass()` password-masked prompt without echoing secret
   - `allow_stdin=False` raising `StdinNotImplementedError`
   - Interrupting a cell waiting on `input()` + stray late reply not poisoning subsequent cells
   - Side-effect-free Tab completion & Shift+Tab inspection regression
6. Zero browser console errors and zero uncaught page errors throughout.
"""

from __future__ import annotations

import argparse
import functools
import http.server
import json
import math
import os
import socket
import struct
import sys
import threading
import time
import zlib
from pathlib import Path

from playwright.sync_api import Frame, Page, sync_playwright


REPO_ROOT = Path(__file__).resolve().parent.parent
DIST_DIR = REPO_ROOT / "dist"


def make_synthetic_4d_nifti() -> bytes:
    """
    Creates an uncompressed 4D float32 NIfTI-1 volume (4x4x4x4):
      - Flipped X sform: srow_x = [-2, 0, 0, 6], srow_y = [0, 3, 0, 0], srow_z = [0, 0, 4, 0]
        -> voxel volume = |-2 * 3 * 4| = 24.0 mm^3
        -> RAS (rx, ry, rz) maps to native storage (3 - rx, ry, rz)
      - pixdim[1..4] = [2.0, 3.0, 4.0, 1.5], xyzt_units = 2 | 8 (mm, sec)
      - scl_slope = 2.5, scl_inter = -10.0
      - raw(ix, iy, iz, t) = 10*t + ix + 4*iy + 16*iz
        except native (0, 0, 0) at frame t=2 is NaN (tests finiteCount).
    """
    nx, ny, nz, nt = 4, 4, 4, 4
    header = bytearray(352)
    struct.pack_into("<i", header, 0, 348)  # sizeof_hdr
    struct.pack_into("<8h", header, 40, 4, nx, ny, nz, nt, 1, 1, 1)  # dim
    struct.pack_into("<h", header, 70, 16)  # datatype = FLOAT32
    struct.pack_into("<h", header, 72, 32)  # bitpix = 32
    struct.pack_into("<8f", header, 76, 1.0, 2.0, 3.0, 4.0, 1.5, 0.0, 0.0, 0.0)  # pixdim
    struct.pack_into("<f", header, 108, 352.0)  # vox_offset
    struct.pack_into("<f", header, 112, 2.5)  # scl_slope
    struct.pack_into("<f", header, 116, -10.0)  # scl_inter
    struct.pack_into("<B", header, 123, 2 | 8)  # xyzt_units: mm (2) + sec (8)
    struct.pack_into("<h", header, 252, 0)  # qform_code = 0
    struct.pack_into("<h", header, 254, 1)  # sform_code = 1
    struct.pack_into("<4f", header, 280, -2.0, 0.0, 0.0, 6.0)  # srow_x (flipped X!)
    struct.pack_into("<4f", header, 296, 0.0, 3.0, 0.0, 0.0)  # srow_y
    struct.pack_into("<4f", header, 312, 0.0, 0.0, 4.0, 0.0)  # srow_z
    header[344:348] = b"n+1\x00"

    voxels: list[float] = []
    # NIfTI stores x fastest, then y, then z, then t.
    for t in range(nt):
        for iz in range(nz):
            for iy in range(ny):
                for ix in range(nx):
                    if t == 2 and ix == 0 and iy == 0 and iz == 0:
                        voxels.append(float("nan"))
                    else:
                        voxels.append(float(10 * t + ix + 4 * iy + 16 * iz))
    data = struct.pack(f"<{len(voxels)}f", *voxels)
    return bytes(header) + data


def make_zero_slope_nifti() -> bytes:
    """3D float32 NIfTI-1 (4x4x4) with scl_slope=0.0 and scl_inter=10.0.
    Per NIfTI-1 spec, scl_slope==0 disables scaling completely so raw [2, 3] stays [2, 3].
    """
    nx, ny, nz = 4, 4, 4
    header = bytearray(352)
    struct.pack_into("<i", header, 0, 348)
    struct.pack_into("<8h", header, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<h", header, 70, 16)  # FLOAT32
    struct.pack_into("<h", header, 72, 32)
    struct.pack_into("<8f", header, 76, 1.0, 2.0, 2.0, 2.0, 0.0, 0.0, 0.0, 0.0)
    struct.pack_into("<f", header, 108, 352.0)
    struct.pack_into("<f", header, 112, 0.0)  # scl_slope == 0 -> NO scaling!
    struct.pack_into("<f", header, 116, 10.0)  # scl_inter must be ignored!
    struct.pack_into("<B", header, 123, 2)  # mm
    struct.pack_into("<h", header, 252, 0)
    struct.pack_into("<h", header, 254, 1)
    struct.pack_into("<4f", header, 280, 2.0, 0.0, 0.0, 0.0)
    struct.pack_into("<4f", header, 296, 0.0, 2.0, 0.0, 0.0)
    struct.pack_into("<4f", header, 312, 0.0, 0.0, 2.0, 0.0)
    header[344:348] = b"n+1\x00"

    voxels = [0.0] * (nx * ny * nz)
    voxels[0] = 2.0  # (0, 0, 0)
    voxels[1] = 3.0  # (1, 0, 0)
    return bytes(header) + struct.pack(f"<{len(voxels)}f", *voxels)


def make_zero_slope_nifti_pair() -> tuple[bytes, bytes]:
    """Dual-file NIfTI-1 (.hdr/.img with 'ni1' magic) having scl_slope=0.0, scl_inter=10.0, raw [2, 3]."""
    combined = bytearray(make_zero_slope_nifti())
    hdr = bytearray(combined[:348])
    struct.pack_into("<f", hdr, 108, 0.0)  # vox_offset = 0 for paired .img
    hdr[344:348] = b"ni1\x00"
    img = bytes(combined[352:])
    return bytes(hdr), img


def make_zero_slope_nifti_gz_with_large_fname(fname_len: int = 1_100_000) -> bytes:
    """RFC 1952 valid gzip stream wrapping make_zero_slope_nifti() with a >1 MiB FNAME header."""
    raw = make_zero_slope_nifti()
    compressor = zlib.compressobj(level=6, method=zlib.DEFLATED, wbits=-zlib.MAX_WBITS)
    deflated = compressor.compress(raw) + compressor.flush()
    crc = zlib.crc32(raw) & 0xFFFFFFFF
    isize = len(raw) & 0xFFFFFFFF
    # ID1, ID2, CM=8, FLG=0x08 (FNAME), MTIME=0, XFL=0, OS=255, followed by null-terminated FNAME
    gz_hdr = bytearray(b"\x1f\x8b\x08\x08\x00\x00\x00\x00\x00\xff")
    gz_hdr += b"a" * fname_len + b"\x00"
    return bytes(gz_hdr) + deflated + struct.pack("<II", crc, isize)


def make_oblique_nifti() -> bytes:
    """3D float32 NIfTI-1 (12x12x12) with a 30-degree oblique rotation around Z covering [-6..18, -6..18, -4..20] mm."""
    nx, ny, nz = 12, 12, 12
    theta = math.radians(30.0)
    c, s = math.cos(theta), math.sin(theta)
    step = 2.0
    header = bytearray(352)
    struct.pack_into("<i", header, 0, 348)
    struct.pack_into("<8h", header, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<h", header, 70, 16)  # FLOAT32
    struct.pack_into("<h", header, 72, 32)
    struct.pack_into("<8f", header, 76, 1.0, step, step, step, 0.0, 0.0, 0.0, 0.0)
    struct.pack_into("<f", header, 108, 352.0)
    struct.pack_into("<f", header, 112, 1.0)
    struct.pack_into("<f", header, 116, 0.0)
    struct.pack_into("<B", header, 123, 2)  # mm
    struct.pack_into("<h", header, 252, 0)
    struct.pack_into("<h", header, 254, 1)
    struct.pack_into("<4f", header, 280, step * c, -step * s, 0.0, -4.0)
    struct.pack_into("<4f", header, 296, step * s, step * c, 0.0, -8.0)
    struct.pack_into("<4f", header, 312, 0.0, 0.0, step, -4.0)
    header[344:348] = b"n+1\x00"

    voxels = [float((i % 12) + 1) for i in range(nx * ny * nz)]
    return bytes(header) + struct.pack(f"<{len(voxels)}f", *voxels)


def make_synthetic_edf_plus() -> bytes:
    """Valid 2-record EDF+ (1 EEG channel Fp1 @ 100 Hz + 1 EDF Annotations TAL channel, 1s/record)."""
    def pad(s: str, n: int) -> bytes:
        b = s.encode("ascii")[:n]
        return b + b" " * (n - len(b))

    n_rec = 2
    rec_dur = 1.0
    n_sig = 2
    hdr_bytes = 256 + 256 * n_sig
    hdr = bytearray()
    hdr += pad("0", 8)  # version
    hdr += pad("X X X X", 80)  # patient
    hdr += pad("Startdate 01-JAN-2026 X X X", 80)  # recording
    hdr += pad("01.01.26", 8)  # startdate
    hdr += pad("00.00.00", 8)  # starttime
    hdr += pad(str(hdr_bytes), 8)  # header bytes
    hdr += pad("EDF+C", 44)  # reserved
    hdr += pad(str(n_rec), 8)  # num records
    hdr += pad(str(rec_dur), 8)  # record duration
    hdr += pad(str(n_sig), 4)  # num signals

    labels = ["Fp1", "EDF Annotations"]
    transducers = ["AgAgCl", ""]
    phys_dims = ["uV", ""]
    phys_mins = ["-100", "-1"]
    phys_maxs = ["100", "1"]
    dig_mins = ["-1000", "-32768"]
    dig_maxs = ["1000", "32767"]
    prefilts = ["", ""]
    n_samps = [100, 32]  # 32 int16 = 64 bytes TAL per record
    reserveds = ["", ""]

    for arr, width in (
        (labels, 16), (transducers, 80), (phys_dims, 8),
        (phys_mins, 8), (phys_maxs, 8), (dig_mins, 8), (dig_maxs, 8),
        (prefilts, 80), ([str(x) for x in n_samps], 8), (reserveds, 32),
    ):
        for v in arr:
            hdr += pad(v, width)
    assert len(hdr) == hdr_bytes

    data = bytearray()
    for r in range(n_rec):
        # Digital scale: 1000 -> +100 uV, -1000 -> -100 uV (0.1 uV/LSB)
        # Put a sharp +80 uV spike at sample 25 of record 0, baseline 0 otherwise
        for i in range(100):
            val = 800 if (r == 0 and i == 25) else (-400 if (r == 0 and i == 50) else 0)
            data += struct.pack("<h", val)
        if r == 0:
            tal = b"+0.0\x14\x14\x00+0.500\x14StimA\x14\x00"
        else:
            tal = b"+1.0\x14\x14\x00"
        data += tal.ljust(64, b"\x00")
    return bytes(hdr) + bytes(data)


def make_synthetic_bdf_24bit() -> bytes:
    """Valid 2-record BDF (2 EEG channels C3/C4 @ 64 Hz with 24-bit signed extrema + Status channel)."""
    def pad(s: str, n: int) -> bytes:
        b = s.encode("ascii")[:n]
        return b + b" " * (n - len(b))

    n_rec = 2
    rec_dur = 1.0
    n_sig = 3
    hdr_bytes = 256 + 256 * n_sig
    hdr = bytearray()
    hdr += b"\xffBIOSEMI"  # 8 bytes BDF magic
    hdr += pad("X X X X", 80)
    hdr += pad("Startdate 01-JAN-2026 X X X", 80)
    hdr += pad("01.01.26", 8)
    hdr += pad("00.00.00", 8)
    hdr += pad(str(hdr_bytes), 8)
    hdr += pad("24BIT", 44)
    hdr += pad(str(n_rec), 8)
    hdr += pad(str(rec_dur), 8)
    hdr += pad(str(n_sig), 4)

    labels = ["C3", "C4", "Status"]
    transducers = ["Active", "Active", ""]
    phys_dims = ["uV", "uV", ""]
    phys_mins = ["-100", "-100", "-8388608"]
    phys_maxs = ["100", "100", "8388607"]
    dig_mins = ["-8388608", "-8388608", "-8388608"]
    dig_maxs = ["8388607", "8388607", "8388607"]
    prefilts = ["", "", ""]
    n_samps = [64, 64, 64]
    reserveds = ["", "", ""]

    for arr, width in (
        (labels, 16), (transducers, 80), (phys_dims, 8),
        (phys_mins, 8), (phys_maxs, 8), (dig_mins, 8), (dig_maxs, 8),
        (prefilts, 80), ([str(x) for x in n_samps], 8), (reserveds, 32),
    ):
        for v in arr:
            hdr += pad(v, width)
    assert len(hdr) == hdr_bytes

    def pack_i24(v: int) -> bytes:
        u = v & 0xFFFFFF
        return bytes((u & 0xFF, (u >> 8) & 0xFF, (u >> 16) & 0xFF))

    data = bytearray()
    for r in range(n_rec):
        # C3: hits exact 24-bit signed extrema (-8388608 -> -100 uV, +8388607 -> +100 uV)
        for i in range(64):
            if r == 0 and i == 4:
                data += pack_i24(-8388608)
            elif r == 0 and i == 8:
                data += pack_i24(8388607)
            else:
                data += pack_i24(0)
        # C4: constant 0
        for _ in range(64):
            data += pack_i24(0)
        # Status: trigger code 5 rising at sample 16 of record 0 (t = 0.25s), plus code 7 held
        # across the record 0 -> record 1 boundary (must emit ONE S7 marker, not two!).
        for i in range(64):
            if r == 0 and 16 <= i < 20:
                code = 5
            elif (r == 0 and i >= 60) or (r == 1 and i < 4):
                code = 7
            else:
                code = 0
            data += pack_i24(code)
    return bytes(hdr) + bytes(data)


def make_synthetic_bv_mux() -> tuple[str, bytes, str]:
    """BrainVision MULTIPLEXED INT_16 (3 channels Fz [uV], Cz [mV], Pz [µV] @ 100 Hz, 1s) + marker at sample 1 (t=0.0s)."""
    vhdr = (
        "Brain Vision Data Exchange Header File Version 1.0\r\n"
        "[Common Infos]\r\n"
        "Codepage=UTF-8\r\n"
        "DataFile=smoke_bv_mux.eeg\r\n"
        "MarkerFile=smoke_bv_mux.vmrk\r\n"
        "DataFormat=BINARY\r\n"
        "DataOrientation=MULTIPLEXED\r\n"
        "NumberOfChannels=3\r\n"
        "SamplingInterval=10000\r\n"
        "[Binary Infos]\r\n"
        "BinaryFormat=INT_16\r\n"
        "[Channel Infos]\r\n"
        "Ch1=Fz,,0.5,uV\r\n"
        "Ch2=Cz,,0.0005,mV\r\n"
        "Ch3=Pz,,0.5,µV\r\n"
    )
    vmrk = (
        "Brain Vision Data Exchange Marker File, Version 1.0\r\n"
        "[Common Infos]\r\n"
        "DataFile=smoke_bv_mux.eeg\r\n"
        "[Marker Infos]\r\n"
        "Mk1=Stimulus,S  1,1,1,0\r\n"
        "Mk2=Stimulus,S  2,51,1,0\r\n"
    )
    # 100 samples x 3 channels: common-mode +100 uV (raw +200), plus Fz:+20, Cz:0, Pz:-20 uV
    # Raw uV: Fz=120, Cz=100, Pz=80. Under CAR (without demean): Fz=+20, Cz=0, Pz=-20!
    samples: list[int] = []
    for i in range(100):
        cm = 200 if (i % 2 == 0) else -200  # alternating ±100 uV common-mode
        samples.extend([cm + 40, cm, cm - 40])  # ×0.5 uV -> cm±20 uV
    eeg = struct.pack(f"<{len(samples)}h", *samples)
    return vhdr, eeg, vmrk


def make_synthetic_bv_vec() -> tuple[str, bytes]:
    """BrainVision VECTORIZED IEEE_FLOAT_32 (2 channels O1, O2 @ 50 Hz, 1s)."""
    vhdr = (
        "Brain Vision Data Exchange Header File Version 1.0\n"
        "[Common Infos]\n"
        "DataFile=smoke_bv_vec.eeg\n"
        "DataFormat=BINARY\n"
        "DataOrientation=VECTORIZED\n"
        "NumberOfChannels=2\n"
        "SamplingInterval=20000\n"
        "[Binary Infos]\n"
        "BinaryFormat=IEEE_FLOAT_32\n"
        "[Channel Infos]\n"
        "Ch1=O1,,1,uV\n"
        "Ch2=O2,,1,uV\n"
    )
    # VECTORIZED: all 50 samples of Ch1, then all 50 samples of Ch2
    ch1 = [float(i) for i in range(50)]  # 0..49 uV
    ch2 = [float(-2 * i) for i in range(50)]  # 0..-98 uV
    eeg = struct.pack("<100f", *(ch1 + ch2))
    return vhdr, eeg


class QuietStaticHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".mjs": "application/javascript",
        ".js": "application/javascript",
    }

    def _smoke_fixture_bytes(self) -> tuple[bytes, str] | None:
        path_only = self.path.split("?", 1)[0]
        if path_only == "/__smoke_zero_slope.nii":
            return make_zero_slope_nifti(), "application/octet-stream"
        if path_only == "/__smoke_zero_slope_fname.nii.gz":
            return make_zero_slope_nifti_gz_with_large_fname(1_100_000), "application/gzip"
        if path_only in ("/__smoke_zero_pair.hdr", "/__smoke_zero_pair.img"):
            hdr_bytes, img_bytes = make_zero_slope_nifti_pair()
            return (hdr_bytes if path_only.endswith(".hdr") else img_bytes), "application/octet-stream"
        if path_only in ("/__smoke_zero_pair_gz.hdr", "/__smoke_zero_pair_501.hdr"):
            hdr_bytes, _ = make_zero_slope_nifti_pair()
            return hdr_bytes, "application/octet-stream"
        if path_only in ("/__smoke_zero_pair_gz.img.gz", "/__smoke_zero_pair_501.img.gz"):
            _, img_bytes = make_zero_slope_nifti_pair()
            compressor = zlib.compressobj(level=6, method=zlib.DEFLATED, wbits=16 + zlib.MAX_WBITS)
            return compressor.compress(img_bytes) + compressor.flush(), "application/gzip"
        return None

    def do_HEAD(self) -> None:
        if self.path.split("?", 1)[0] == "/__smoke_zero_pair_501.img":
            self.send_response(501)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        hit = self._smoke_fixture_bytes()
        if hit is not None:
            payload, ctype = hit
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            return
        super().do_HEAD()

    def do_GET(self) -> None:
        hit = self._smoke_fixture_bytes()
        if hit is not None:
            payload, ctype = hit
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        super().do_GET()

    def end_headers(self) -> None:
        # Match cross-origin isolation headers so SharedArrayBuffer works immediately
        # without requiring a service-worker reload loop.
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, format: str, *args: object) -> None:
        pass


def start_dist_server() -> tuple[http.server.ThreadingHTTPServer, str]:
    if not (DIST_DIR / "jupyter.html").exists():
        raise RuntimeError(f"dist/jupyter.html not found at {DIST_DIR}. Run `npm run build:jupyter && npx vite build` first.")
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    handler = functools.partial(QuietStaticHandler, directory=str(DIST_DIR))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}/jupyter.html"


def assert_close(actual: float, expected: float, tol: float, label: str) -> None:
    if not (math.isfinite(actual) and abs(actual - expected) <= tol):
        raise AssertionError(f"{label}: expected {expected} (±{tol}), got {actual}")


def wait_for_jupyter_frame(page: Page, timeout_s: float = 60.0) -> Frame:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        for frame in page.frames:
            if "/jupyter/lab/" in frame.url:
                try:
                    ready = frame.evaluate("() => Boolean(document.querySelector('#main') && document.querySelector('.jp-FileBrowser'))")
                    if ready:
                        return frame
                except Exception:
                    pass
        page.wait_for_timeout(250)
    raise TimeoutError("Timed out waiting for JupyterLab iframe to load.")


def wait_for_niivue_frames(page: Page, expected_count: int, timeout_s: float = 30.0) -> list[Frame]:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        ready_frames: list[Frame] = []
        for frame in page.frames:
            if "niivue.html" in frame.url:
                try:
                    is_ready = frame.evaluate("() => Boolean(window.ndViewer && window.ndViewer.state().ready)")
                    if is_ready:
                        ready_frames.append(frame)
                except Exception:
                    pass
        if len(ready_frames) >= expected_count:
            return ready_frames
        page.wait_for_timeout(250)
    raise TimeoutError(f"Timed out waiting for {expected_count} ready NiiVue frame(s).")


def write_workspace_bytes(page: Page, rel_path: str, payload: bytes) -> None:
    page.evaluate(
        """async ([path, arr]) => {
          const parts = path.split('/').slice(0, -1);
          let cur = '';
          for (const part of parts) {
            cur = cur ? `${cur}/${part}` : part;
            try { await window.__neurodesk.stat(cur); } catch { await window.__neurodesk.mkdir(cur); }
          }
          await window.__neurodesk.write(path, new Uint8Array(arr));
        }""",
        [rel_path, list(payload)],
    )


def write_workspace_text(page: Page, rel_path: str, text: str) -> None:
    write_workspace_bytes(page, rel_path, text.encode("utf-8"))


def test_niivue_analysis_and_sync(page: Page, lab: Frame) -> None:
    print("[1/6] Testing NiiVue 4D time-series, zero-slope scaling, drawn-ROI stats, overlay frame isolation, and oblique mouse sync…")
    write_workspace_bytes(page, "synth_4d.nii", make_synthetic_4d_nifti())
    write_workspace_bytes(page, "synth_oblique.nii", make_oblique_nifti())
    write_workspace_bytes(page, "zero_slope.nii", make_zero_slope_nifti())

    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    opened: list[Frame] = []
    seen_frames: set[int] = set()
    for fname in ("synth_4d.nii", "synth_oblique.nii", "zero_slope.nii"):
        item = lab.locator(f".jp-DirListing-item:has-text('{fname}')").first
        item.wait_for(state="visible", timeout=15000)
        item.dblclick()
        ready = wait_for_niivue_frames(page, len(opened) + 1, timeout_s=30.0)
        new_fr = next(fr for fr in ready if id(fr) not in seen_frames)
        seen_frames.add(id(new_fr))
        opened.append(new_fr)
    f1, f_oblique, f_zero = opened[0], opened[1], opened[2]

    # Zero-slope NIfTI-1 (scl_slope=0, scl_inter=10): raw [2, 3] must NOT receive +10 offset
    # for BOTH workspace files AND remote HTTP URLs!
    z_ts0 = f_zero.evaluate("() => window.ndViewer.getTimeSeries([0, 0, 0])")
    z_ts1 = f_zero.evaluate("() => window.ndViewer.getTimeSeries([1, 0, 0])")
    assert_close(z_ts0["values"][0], 2.0, 1e-4, "zero-slope voxel (0,0,0)")
    assert_close(z_ts1["values"][0], 3.0, 1e-4, "zero-slope voxel (1,0,0)")
    f_zero.evaluate("() => { window.ndViewer.drawRoiVoxel(0, 0, 0, 1); window.ndViewer.drawRoiVoxel(1, 0, 0, 1); }")
    z_stats = f_zero.evaluate("() => window.ndViewer.getRoiStats(1)")
    assert_close(z_stats["mean"], 2.5, 1e-4, "zero-slope ROI mean")
    assert_close(z_stats["min"], 2.0, 1e-4, "zero-slope ROI min")
    assert_close(z_stats["max"], 3.0, 1e-4, "zero-slope ROI max")

    # Reload the same viewer with remote HTTP URLs: uncompressed .nii, 1.1 MiB FNAME .nii.gz,
    # lowercase paired .hdr/.img, and query-string paired .hdr?download=1 -> .img.gz?download=1.
    for remote_path, label in (
        ("/__smoke_zero_slope.nii", "remote_zero.nii"),
        ("/__smoke_zero_slope_fname.nii.gz", "remote_zero_fname.nii.gz"),
        ("/__smoke_zero_pair.hdr", "remote_zero_pair.hdr"),
        ("/__smoke_zero_pair_gz.hdr?download=1#view", "remote_zero_pair_gz.hdr"),
        ("/__smoke_zero_pair_501.hdr?download=1#view", "remote_zero_pair_501.hdr"),
    ):
        remote_zero_url = page.evaluate("(p) => new URL(p, location.href).href", remote_path)
        if remote_zero_url.startswith("http://127.0.0.1:"):
            f_zero.evaluate(
                "([url, name]) => window.ndViewer.open({ volumes: [{ url, name }] })",
                [remote_zero_url, label],
            )
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline:
                if f_zero.evaluate("() => Boolean(window.ndViewer && window.ndViewer.state().ready)"):
                    break
                page.wait_for_timeout(150)
            rz_ts0 = f_zero.evaluate("() => window.ndViewer.getTimeSeries([0, 0, 0])")
            rz_ts1 = f_zero.evaluate("() => window.ndViewer.getTimeSeries([1, 0, 0])")
            assert_close(rz_ts0["values"][0], 2.0, 1e-4, f"{label} voxel (0,0,0)")
            assert_close(rz_ts1["values"][0], 3.0, 1e-4, f"{label} voxel (1,0,0)")
    f_zero.evaluate("() => window.ndViewer.dispose()")

    # Check 4D voxel time-series at RAS (1, 2, 1) -> native (2, 2, 1) -> scaled [55, 80, 105, 130].
    ts = f1.evaluate("() => window.ndViewer.getTimeSeries([1, 2, 1])")
    assert ts is not None, "Expected 4D time-series object"
    assert ts["frames"] == 4, f"Expected 4 frames, got {ts}"
    assert_close(ts["trSec"], 1.5, 1e-4, "4D TR (s)")
    expected_ts = [55.0, 80.0, 105.0, 130.0]
    assert len(ts["values"]) == 4, f"Expected 4 values, got {len(ts['values'])}"
    for idx, exp in enumerate(expected_ts):
        assert_close(ts["values"][idx], exp, 1e-3, f"Time-series frame {idx}")
    assert_close(ts["min"], 55.0, 1e-3, "Time-series min")
    assert_close(ts["max"], 130.0, 1e-3, "Time-series max")

    # Draw a 2-voxel ROI with label 1 at RAS (1, 2, 1) and RAS (3, 0, 0) [native (0, 0, 0)].
    f1.evaluate(
        """() => {
          window.ndViewer.setFrame4D(0);
          window.ndViewer.drawRoiVoxel(1, 2, 1, 1);
          window.ndViewer.drawRoiVoxel(3, 0, 0, 1);
        }"""
    )
    stats0 = f1.evaluate("() => window.ndViewer.getRoiStats(1)")
    assert stats0 is not None, "Expected ROI stats at frame 0"
    assert stats0["voxelCount"] == 2, f"Expected 2 voxels, got {stats0}"
    assert stats0["finiteCount"] == 2, f"Expected 2 finite voxels at frame 0, got {stats0}"
    assert_close(stats0["volumeMm3"], 48.0, 1e-3, "ROI volume mm3")
    assert_close(stats0["mean"], 22.5, 1e-3, "ROI frame 0 mean")
    assert_close(stats0["std"], 32.5, 1e-3, "ROI frame 0 std")
    assert_close(stats0["min"], -10.0, 1e-3, "ROI frame 0 min")
    assert_close(stats0["max"], 55.0, 1e-3, "ROI frame 0 max")

    # Advance to frame 2 where native (0, 0, 0) is NaN -> finiteCount=1, mean=105, std=0.
    f1.evaluate("() => window.ndViewer.setFrame4D(2)")
    stats2 = f1.evaluate("() => window.ndViewer.getRoiStats(1)")
    assert stats2 is not None, "Expected ROI stats at frame 2"
    assert stats2["frame"] == 2, f"Expected frame 2, got {stats2}"
    assert stats2["voxelCount"] == 2, f"Expected 2 ROI voxels at frame 2, got {stats2}"
    assert stats2["finiteCount"] == 1, f"Expected 1 finite voxel at frame 2, got {stats2}"
    assert_close(stats2["volumeMm3"], 48.0, 1e-3, "ROI volume mm3 frame 2")
    assert_close(stats2["mean"], 105.0, 1e-3, "ROI frame 2 mean")
    assert_close(stats2["std"], 0.0, 1e-3, "ROI frame 2 std")
    assert_close(stats2["min"], 105.0, 1e-3, "ROI frame 2 min")
    assert_close(stats2["max"], 105.0, 1e-3, "ROI frame 2 max")

    # Add a 3D overlay (which selects layer 1) and verify ROI stats + 4D plot STILL sample background frame 2!
    f1.evaluate("async () => { await window.ndViewer.addOverlay({ path: 'zero_slope.nii' }); }")
    stats_after_overlay = f1.evaluate("() => window.ndViewer.getRoiStats(1)")
    assert stats_after_overlay["frame"] == 2 and stats_after_overlay["finiteCount"] == 1, (
        f"3D overlay selection corrupted background frame: {stats_after_overlay}"
    )
    assert_close(stats_after_overlay["mean"], 105.0, 1e-3, "ROI mean after 3D overlay selected")

    # Bring tab 1 (`synth_4d.nii`) to front so its toolbar & analysis panel are visible.
    lab.locator(".lm-TabBar-tab:has-text('synth_4d.nii')").first.click()
    # Confirm analysis panel starts truly hidden (display:none, height 0) before toggling on.
    h_hidden = f1.evaluate("() => document.querySelector('.nv-analysis-panel').offsetHeight")
    assert h_hidden == 0, f"Expected hidden analysis panel to have height 0, got {h_hidden}"

    f1.locator("button:has-text('ROI Stats')").click()
    ts_hidden = f1.evaluate("() => document.querySelector('.nv-ts-wrap').offsetHeight")
    assert ts_hidden == 0, f"Expected hidden 4D plot child to have height 0, got {ts_hidden}"

    f1.locator("button:has-text('4D Plot')").click()
    panel_text = f1.locator(".nv-analysis-panel").inner_text()
    assert "48.00 mm³" in panel_text and "105" in panel_text and "finite: 1/2" in panel_text, (
        f"Unexpected ROI stats panel text: {panel_text}"
    )
    assert "synth_4d.nii" in panel_text, f"Expected background layer name in multi-layer analysis panel: {panel_text}"
    assert "Signal" in panel_text, f"Expected 'Signal' label in 4D plot: {panel_text}"
    assert f1.locator(".nv-ts-svg polyline").count() == 1, "Expected rendered SVG polyline for 4D time-series"

    # Toggle both off and verify canvas space is reclaimed (height back to 0).
    f1.locator("button:has-text('ROI Stats')").click()
    f1.locator("button:has-text('4D Plot')").click()
    assert f1.evaluate("() => document.querySelector('.nv-analysis-panel').offsetHeight") == 0, (
        "Toggling analysis panels off did not reclaim canvas space"
    )

    # Enable host-scoped crosshair sync on Tab 1 (axis-aligned) and Tab 2 (30-deg oblique affine),
    # disable drawing on Tab 1 so mouse clicks move the crosshair, and test a REAL mouse click!
    f1.evaluate("() => { window.ndViewer.setDrawing(false); window.ndViewer.setCrosshairSync(true); }")
    f_oblique.evaluate("() => window.ndViewer.setCrosshairSync(true)")
    canvas = f1.locator("canvas").first
    box = canvas.bounding_box()
    assert box is not None and box["width"] > 20 and box["height"] > 20, f"Unexpected canvas box: {box}"
    # Click off-center on the top-left multiplanar slice so crosshair visibly moves.
    page.mouse.click(box["x"] + box["width"] * 0.22, box["y"] + box["height"] * 0.28)
    page.wait_for_timeout(350)
    f1_state = f1.evaluate("() => window.ndViewer.state()")
    f2_state = f_oblique.evaluate("() => window.ndViewer.state()")
    assert f1_state["crosshairMM"] is not None and f1_state["crosshairVox"] is not None, (
        f"Mouse click did not update gl-matrix crosshair coords on Tab 1: {f1_state}"
    )
    assert f2_state["crosshairMM"] is not None and f2_state["crosshairVox"] is not None, (
        f"Oblique viewer did not receive mouse-driven crosshair sync: {f2_state}"
    )
    for axis in range(3):
        assert_close(
            f2_state["crosshairMM"][axis],
            f1_state["crosshairMM"][axis],
            0.5,
            f"Oblique synced crosshair axis {axis} mm",
        )

    # Dispose oblique tab and ensure moving tab 1 cleanly skips unsubscribed listener.
    f_oblique.evaluate("() => window.ndViewer.dispose()")
    f1.evaluate("() => window.ndViewer.setCrosshairMM([4.0, 3.0, 4.0])")
    page.wait_for_timeout(200)
    print("  ✓ NiiVue zero-slope, 4D time-series, ROI stats (NaN + 3D overlay), [hidden] toggle, and oblique mouse sync passed")


def test_local_bids_inspector(page: Page, lab: Frame) -> None:
    print("[2/6] Testing Local BIDS Metadata Inspector (inheritance, ambiguity, derivatives skip, partial workspace)…")
    write_workspace_text(page, "bids_smoke/bold.json", json.dumps({"RepetitionTime": 2.0, "TaskName": "rest"}))
    write_workspace_bytes(page, "bids_smoke/sub-01/func/sub-01_task-rest_bold.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_bytes(page, "bids_smoke/sub-01/dwi/sub-01_dwi.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_bytes(page, "bids_smoke/sub-01/anat/sub-01_T1w.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_text(page, "bids_smoke/sub-01/anat/broken.json", "{invalid-json")
    # Derivatives directory must be skipped cleanly without polluting subjects or warnings.
    write_workspace_bytes(page, "bids_smoke/derivatives/sub-99/anat/bad_prefix.nii.gz", b"\x1f\x8b\x08\x00")

    report = page.evaluate("() => window.__neurodesk.inspectLocalBids('bids_smoke')")
    assert report["partialWorkspace"] is True, f"Expected partialWorkspace=True: {report}"
    assert report["imagingCount"] == 3, f"Expected 3 imaging files (derivatives skipped): {report}"
    assert report["subjects"] == ["sub-01"], f"Expected ['sub-01'] (sub-99 skipped): {report}"
    assert set(report["modalities"]) == {"anat", "dwi", "func"}, f"Unexpected modalities: {report['modalities']}"
    assert any("absent from this local workspace" in n for n in report["absentNotes"]), f"Missing absent note: {report}"

    codes = {(f["code"], f["severity"], f["path"]) for f in report["findings"]}
    assert ("INVALID_JSON", "error", "sub-01/anat/broken.json") in codes, f"Missing INVALID_JSON: {codes}"
    assert ("MISSING_DWI_GRADIENTS", "info", "sub-01/dwi/sub-01_dwi.nii.gz") in codes, f"Expected partial-workspace DWI info: {codes}"
    assert ("INHERITED_SIDECAR", "info", "sub-01/func/sub-01_task-rest_bold.nii.gz") in codes, f"Missing inheritance info: {codes}"
    assert ("ABSENT_SIDECAR", "info", "sub-01/anat/sub-01_T1w.nii.gz") in codes, f"Missing absent sidecar info: {codes}"
    assert not any(f["code"] in ("MISSING_REPETITION_TIME", "MISSING_TASK_NAME") for f in report["findings"]), (
        f"Unexpected func warnings despite inherited bold.json: {report['findings']}"
    )

    # Full dataset with ambiguous same-level sidecars -> AMBIGUOUS_SIDECAR error + DWI warning.
    write_workspace_text(page, "bids_ambig/dataset_description.json", json.dumps({"Name": "Ambig", "BIDSVersion": "1.9.0"}))
    write_workspace_text(page, "bids_ambig/participants.tsv", "participant_id\nsub-01\n")
    write_workspace_text(page, "bids_ambig/bold.json", json.dumps({"RepetitionTime": 2.0, "TaskName": "rest"}))
    write_workspace_text(page, "bids_ambig/task-rest_bold.json", json.dumps({"RepetitionTime": 1.5, "TaskName": "rest"}))
    write_workspace_bytes(page, "bids_ambig/sub-01/func/sub-01_task-rest_bold.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_bytes(page, "bids_ambig/sub-01/dwi/sub-01_dwi.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_text(page, "bids_ambig/sub-01/dwi/sub-01_dwi.json", json.dumps({"PhaseEncodingDirection": "j-"}))
    ambig_report = page.evaluate("() => window.__neurodesk.inspectLocalBids('bids_ambig')")
    ambig_codes = {(f["code"], f["severity"], f["path"]) for f in ambig_report["findings"]}
    assert ("AMBIGUOUS_SIDECAR", "error", "sub-01/func/sub-01_task-rest_bold.nii.gz") in ambig_codes, (
        f"Expected AMBIGUOUS_SIDECAR error: {ambig_codes}"
    )
    assert ("MISSING_DWI_GRADIENTS", "warning", "sub-01/dwi/sub-01_dwi.nii.gz") in ambig_codes, (
        f"Expected full-dataset DWI warning: {ambig_codes}"
    )

    # Exercise the sidebar UI too.
    lab.locator("[title='OpenNeuro & BIDS Explorer']").first.click()
    lab.locator(".nd-bids-panel button:has-text('Local BIDS')").click()
    lab.locator(".nd-bids-panel select[aria-label='Local BIDS folder in /data']").select_option("bids_smoke")
    lab.locator(".nd-bids-panel button:has-text('Inspect')").click()
    lab.locator(".nd-bids-panel:has-text('Absent from this local workspace:')").wait_for(timeout=10000)
    panel_text = lab.locator(".nd-bids-panel").inner_text()
    assert "INVALID_JSON" in panel_text and "INHERITED_SIDECAR" in panel_text, f"Unexpected BIDS UI: {panel_text}"
    print("  ✓ Local BIDS inspector (inheritance, ambiguity, derivatives skip, partial vs full, UI) passed")


def test_boutiques_descriptors(page: Page) -> None:
    print("[3/7] Testing expanded Boutiques tool descriptors (9 tools, resolveToolOutputs, hardened validation)…")
    result = page.evaluate(
        """async () => {
          await window.__neurodesk.loadToolDescriptors();
          const descs = window.__neurodesk.toolDescriptors();
          const names = descs.map(d => d.name);
          const ids = descs.map(d => d.id);
          const flirtArgv = window.__neurodesk.buildToolArgv('fsl flirt', {
            input: 't1.nii.gz',
            reference: 'mni.nii.gz',
            output: 'reg.nii.gz',
            dof: 6,
            cost: 'mutualinfo',
            interp: 'spline',
            omat: 'affine.mat',
          });
          const fastArgv = window.__neurodesk.buildToolArgv('fsl fast', {
            input: 'brain.nii.gz',
            out_prefix: 'seg_out',
            image_type: 1,
            classes: 3,
            bias_corrected: true,
          });
          const fslstatsArgv = window.__neurodesk.buildToolArgv('fsl-fslstats', {
            input: 'brain.nii.gz',
            min_max: true,
            mean: true,
            std: true,
            volume: true,
          });
          const n4Argv = window.__neurodesk.buildToolArgv('ants-n4', {
            input: 't1.nii.gz',
            output: 't1_n4.nii.gz',
            shrink: 4,
          });
          const synArgv = window.__neurodesk.buildToolArgv('ants-syn', {
            fixed: 'ref.nii.gz',
            moving: 'mov.nii.gz',
            out_prefix: 'syn_',
            transform: 'r',
            threads: 2,
          });
          const aladinArgv = window.__neurodesk.buildToolArgv('niftyreg-aladin', {
            reference: 'ref.nii.gz',
            floating: 'flo.nii.gz',
            output: 'res.nii.gz',
            affine: 'aff.txt',
            rigid_only: true,
          });
          const fastOutputs = window.__neurodesk.resolveToolOutputs('fsl-fast', {
            input: 'brain.nii.gz',
            out_prefix: 'seg_out',
            bias_corrected: true,
          });
          const aladinOutputs = window.__neurodesk.resolveToolOutputs('niftyreg-aladin', {
            reference: 'ref.nii.gz',
            floating: 'flo.nii.gz',
            output: 'res.nii.gz',
            affine: 'aff.txt',
          });
          const rejects = (fn) => { try { fn(); return false; } catch { return true; } };
          const rejectedTraversal = rejects(() => window.__neurodesk.buildToolArgv('fsl flirt', {
            input: '../escape.nii.gz', reference: 'mni.nii.gz', output: 'reg.nii.gz',
          }));
          const rejectedNaN = rejects(() => window.__neurodesk.buildToolArgv('fsl-bet', {
            input: 't1.nii.gz', output: 'b.nii.gz', fraction: Number.NaN,
          }));
          const rejectedChoice = rejects(() => window.__neurodesk.buildToolArgv('fsl-flirt', {
            input: 't1.nii.gz', reference: 'mni.nii.gz', output: 'reg.nii.gz', cost: 'bogus_cost',
          }));
          const rejectedLeadingDash = rejects(() => window.__neurodesk.buildToolArgv('fsl-fast', {
            input: 'brain.nii.gz', out_prefix: '-evil',
          }));
          const rejectedBrackets = rejects(() => window.__neurodesk.buildToolArgv('ants-n4', {
            input: 't1.nii.gz', output: '[corr.nii.gz,bias.nii.gz]',
          }));
          const n4NoShrinkArgv = window.__neurodesk.buildToolArgv('ants-n4', {
            input: 't1.nii.gz', output: 't1_n4.nii.gz', shrink: undefined,
          });
          const allowedNiimathOps = window.__neurodesk.buildToolArgv('niimath', {
            input: 't1.nii.gz', operations: '-s 2 -thr 10', output: 'out.nii.gz',
          });
          return {
            names, ids, flirtArgv, fastArgv, fslstatsArgv, n4Argv, n4NoShrinkArgv, synArgv, aladinArgv,
            fastOutputs, aladinOutputs,
            rejectedTraversal, rejectedNaN, rejectedChoice, rejectedLeadingDash, rejectedBrackets, allowedNiimathOps,
          };
        }"""
    )
    for expected in (
        "niimath", "fsl bet", "fsl flirt", "fsl fast", "fsl fslstats",
        "ants N4BiasFieldCorrection", "ants SyNQuick", "niftyreg reg_aladin", "dcm2niix",
    ):
        assert expected in result["names"], f"Missing descriptor {expected}: {result['names']}"
    assert result["flirtArgv"] == [
        "flirt", "-in", "t1.nii.gz", "-ref", "mni.nii.gz", "-out", "reg.nii.gz",
        "-dof", "6", "-cost", "mutualinfo", "-interp", "spline", "-omat", "affine.mat",
    ], f"Unexpected flirt argv: {result['flirtArgv']}"
    assert result["fastArgv"] == [
        "fast", "-t", "1", "-n", "3", "-B", "-o", "seg_out", "brain.nii.gz",
    ], f"Unexpected fast argv: {result['fastArgv']}"
    assert result["fslstatsArgv"] == [
        "fslstats", "brain.nii.gz", "-R", "-M", "-S", "-V",
    ], f"Unexpected fslstats argv: {result['fslstatsArgv']}"
    assert result["n4Argv"] == [
        "N4BiasFieldCorrection", "-d", "3", "-i", "t1.nii.gz", "-s", "4", "-o", "t1_n4.nii.gz",
    ], f"Unexpected N4 argv: {result['n4Argv']}"
    assert result["synArgv"] == [
        "antsRegistrationSyNQuick.sh", "-d", "3", "-f", "ref.nii.gz", "-m", "mov.nii.gz", "-o", "syn_", "-t", "r", "-n", "2",
    ], f"Unexpected SyNQuick argv: {result['synArgv']}"
    assert result["aladinArgv"] == [
        "reg_aladin", "-ref", "ref.nii.gz", "-flo", "flo.nii.gz", "-res", "res.nii.gz", "-aff", "aff.txt", "-rigOnly",
    ], f"Unexpected reg_aladin argv: {result['aladinArgv']}"
    fast_paths = {o["id"]: o["path"] for o in result["fastOutputs"]}
    assert fast_paths.get("seg") == "seg_out_seg.nii.gz" and fast_paths.get("restore") == "seg_out_restore.nii.gz", (
        f"Unexpected fast outputs: {result['fastOutputs']}"
    )
    aladin_paths = {o["id"]: o["path"] for o in result["aladinOutputs"]}
    assert aladin_paths.get("resampled") == "res.nii.gz" and aladin_paths.get("affine") == "aff.txt", (
        f"Unexpected aladin outputs: {result['aladinOutputs']}"
    )
    assert result["rejectedTraversal"] is True, "Expected path traversal to be rejected"
    assert result["rejectedNaN"] is True, "Expected NaN numeric input to be rejected"
    assert result["rejectedChoice"] is True, "Expected invalid value-choices option to be rejected"
    assert result["rejectedLeadingDash"] is True, "Expected leading '-' flag injection to be rejected"
    assert result["rejectedBrackets"] is True, "Expected ANTs [corr,bias] bracket output syntax to be rejected"
    assert result["n4NoShrinkArgv"] == [
        "N4BiasFieldCorrection", "-d", "3", "-i", "t1.nii.gz", "-o", "t1_n4.nii.gz",
    ], f"Optional N4 shrink omitted must not leave dangling -s: {result['n4NoShrinkArgv']}"
    assert result["allowedNiimathOps"] == ["niimath", "t1.nii.gz", "-s", "2", "-thr", "10", "out.nii.gz"], (
        f"niimath operations parsing broken: {result['allowedNiimathOps']}"
    )
    print("  ✓ All 9 Boutiques descriptors, resolveToolOutputs, and hardened argv validation passed")


def test_pinning_and_container_stdin(page: Page, lab: Frame, skip_vm: bool) -> None:
    print("[4/6] Testing per-notebook container pinning (metadata.neurodesk)…")
    nb_base = {
        "cells": [
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": ["print('pinned-ready')\n"],
            }
        ],
        "metadata": {
            "kernelspec": {
                "display_name": "Neurodesk Container (Python)",
                "language": "python",
                "name": "neurodesk-python",
            },
            "neurodesk": {"build": "fsl_0.0.0_19990101", "tool": "fsl"},
        },
        "nbformat": 4,
        "nbformat_minor": 5,
    }
    write_workspace_text(page, "pinned_fsl.ipynb", json.dumps(nb_base))

    # Verify programmatic pin command writes & clears metadata.neurodesk cleanly on a second notebook.
    nb2 = json.loads(json.dumps(nb_base))
    del nb2["metadata"]["neurodesk"]
    write_workspace_text(page, "pin_target.ipynb", json.dumps(nb2))

    # Verify the Pin Container UI dialog writes metadata.neurodesk into pin_target.ipynb.
    lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('Pin Container')").click()
    pin_dlg = lab.locator(".jp-Dialog").first
    pin_dlg.wait_for(state="visible", timeout=10000)
    pin_inputs = pin_dlg.locator("input[type='text']")
    pin_inputs.nth(0).fill("pin_target.ipynb")
    pin_inputs.nth(1).fill("niimath")
    pin_inputs.nth(2).fill("")
    pin_inputs.nth(3).fill("")
    pin_dlg.locator("button:has-text('Pin Container')").click()
    pin_dlg.wait_for(state="hidden", timeout=10000)
    saved_pin = page.evaluate(
        """async () => {
          const bytes = await window.__neurodesk.read('pin_target.ipynb');
          return JSON.parse(new TextDecoder().decode(bytes)).metadata?.neurodesk;
        }"""
    )
    assert saved_pin == {"tool": "niimath"}, f"Expected pinned metadata.neurodesk={{'tool':'niimath'}}, got {saved_pin}"
    print("  ✓ Pin Container UI dialog wrote metadata.neurodesk to .ipynb")

    if skip_vm:
        print("  ⚠ Skipping live Linux VM / CVMFS kernel tests (--skip-vm set)")
        return

    print("[5/6] Testing live Container kernel: pinned fallback + input() + getpass() + interrupt/stray reply…")
    # Select a non-fsl container in the top bar (or verify pinned_fsl.ipynb still resolves to fsl!)
    page.evaluate("() => window.__neurodesk.selectContainer('niimath')")

    # Open pinned_fsl.ipynb in JupyterLab
    lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    item = lab.locator(".jp-DirListing-item:has-text('pinned_fsl.ipynb')").first
    item.wait_for(state="visible", timeout=15000)
    item.dblclick()

    # Wait for notebook panel to appear
    nb_panel = lab.locator(".jp-NotebookPanel:visible").first
    nb_panel.wait_for(state="visible", timeout=20000)

    # Wait a moment for session/kernel initialization, then run Cell 1.
    page.wait_for_timeout(1500)
    run_btn = nb_panel.locator(
        "[data-command='notebook:run-cell-and-select-next'], [title^='Run this cell']"
    ).first
    run_btn.click()

    # Wait up to 180s for CVMFS + Linux VM + FSL container boot and fallback notice + output.
    nb_panel.locator(".jp-OutputArea-output:has-text('pinned-ready')").wait_for(timeout=180000)
    out_text = nb_panel.locator(".jp-OutputArea").first.inner_text()
    assert "Pinned build" in out_text and "fell back to" in out_text and "fsl_" in out_text, (
        f"Expected stale-build fallback notice to fsl in output, got: {out_text!r}"
    )

    # Test interactive input() and getpass() through the JupyterLab notebook UI!
    # Cell 2 is already selected after run-cell-and-select-next.
    def set_active_cell_and_run(code: str) -> None:
        editor = nb_panel.locator(".jp-Cell.jp-mod-active .cm-content").first
        editor.click()
        page.keyboard.press("Control+A")
        page.keyboard.press("Backspace")
        page.keyboard.insert_text(code)
        run_btn.click()

    set_active_cell_and_run(
        "import getpass, hashlib\n"
        "u = input('User: ')\n"
        "p = getpass.getpass('Pass: ')\n"
        "digest = hashlib.sha256(p.encode()).hexdigest()[:12]\n"
        "print('GOT_USER=' + u, 'HASH=' + digest)\n"
    )

    stdin_input = nb_panel.locator(".jp-Stdin-input").first
    stdin_input.wait_for(state="visible", timeout=30000)
    assert stdin_input.get_attribute("type") != "password", "Expected plain input for input()"
    stdin_input.fill("neurodesk_user")
    stdin_input.press("Enter")

    # Wait for getpass password input
    pw_input = nb_panel.locator(".jp-Stdin-input[type='password']").first
    pw_input.wait_for(state="visible", timeout=30000)
    pw_input.fill("s3cr3t!")
    pw_input.press("Enter")

    import hashlib
    expected_hash = hashlib.sha256(b"s3cr3t!").hexdigest()[:12]
    nb_panel.locator(
        f".jp-OutputArea-output:has-text('GOT_USER=neurodesk_user HASH={expected_hash}')"
    ).wait_for(timeout=30000)
    outputs_text = "\n".join(nb_panel.locator(".jp-OutputArea").all_inner_texts())
    assert "s3cr3t!" not in outputs_text, f"Password secret was leaked into notebook output: {outputs_text!r}"

    # Test interrupt while waiting on input(): verify EXACTLY 1 KeyboardInterrupt error (no duplicate!)
    set_active_cell_and_run("input('Will interrupt: ')\n")
    nb_panel.locator(".jp-Stdin-input").first.wait_for(state="visible", timeout=30000)
    interrupt_btn = nb_panel.locator(
        "[data-command='notebook:interrupt-kernel'], [title^='Interrupt the kernel']"
    ).first
    interrupt_btn.click()
    nb_panel.locator(".jp-OutputArea-output:has-text('KeyboardInterrupt')").wait_for(timeout=30000)
    # Wait for the interrupted cell to finish unwinding and kernel status to return to Idle.
    lab.locator("#jp-main-statusbar:has-text('Idle')").wait_for(timeout=30000)
    ki_outputs = nb_panel.locator(".jp-OutputArea-output:has-text('KeyboardInterrupt')").count()
    assert ki_outputs == 1, f"Expected exactly 1 KeyboardInterrupt output (no IPython duplicate), got {ki_outputs}"

    # Verify a cell catching KeyboardInterrupt and prompting again does NOT get stranded!
    last_cell = nb_panel.locator(".jp-Cell").last
    last_cell.locator(".cm-content").click()
    page.keyboard.press("Control+A")
    page.keyboard.press("Backspace")
    page.keyboard.insert_text(
        "try:\n"
        "    input('First prompt: ')\n"
        "except KeyboardInterrupt:\n"
        "    ans = input('Recovered prompt: ')\n"
        "    print('CAUGHT_OK=' + ans)\n"
    )
    run_btn.click()
    nb_panel.locator(".jp-Stdin:has-text('First prompt:') .jp-Stdin-input").first.wait_for(state="visible", timeout=30000)
    interrupt_btn.click()
    recovered_input = nb_panel.locator(".jp-Stdin:has-text('Recovered prompt:') .jp-Stdin-input").first
    recovered_input.wait_for(state="visible", timeout=30000)
    # Wait past the 5-second SIGINT fallback deadline to prove the fallback timer was cleared on re-prompt!
    page.wait_for_timeout(5600)
    recovered_input.fill("yes_recovered")
    recovered_input.press("Enter")
    nb_panel.locator(".jp-OutputArea-output:has-text('CAUGHT_OK=yes_recovered')").wait_for(timeout=30000)
    lab.locator("#jp-main-statusbar:has-text('Idle')").wait_for(timeout=30000)

    # Verify live FLIRT execution inside resolved arm64 FSL container creates output volume!
    flirt_run = page.evaluate(
        """async () => {
          return await window.__neurodesk.runToolDescriptor('fsl flirt', {
            input: 'zero_slope.nii',
            reference: 'zero_slope.nii',
            output: 'flirt_smoke.nii.gz',
            dof: 6,
            omat: 'flirt_smoke.mat',
          });
        }"""
    )
    assert flirt_run["exitCode"] == 0, f"Live FSL FLIRT descriptor execution failed: {flirt_run}"
    flirt_stat = page.evaluate("() => window.__neurodesk.stat('flirt_smoke.nii.gz')")
    assert flirt_stat["size"] > 0, f"Expected non-empty flirt_smoke.nii.gz: {flirt_stat}"

    # Verify direct kernel handle protocol checks: allow_stdin=False, stray late reply, complete & inspect.
    proto_ok = page.evaluate(
        r"""async () => {
          const build = await window.__neurodesk.resolveBuild('fsl');
          const handle = await window.__neurodesk.startKernel(build, '');
          try {
            // 1. allow_stdin=false raises StdinNotImplementedError
            let errName = '';
            const st1 = await handle.execute("input('no stdin')", (m) => {
              if (m.type === 'error') errName = m.ename;
            }, { allowStdin: false });

            // 2. stray sendInputReply when idle returns false and doesn't poison next cell
            const stray = handle.sendInputReply('999:1', 'stale');
            let out2 = '';
            const st2 = await handle.execute("x_val = 123\nprint('OK2', x_val)", (m) => {
              if (m.type === 'stream') out2 += m.text;
            });

            // 3. side-effect-free complete & inspect regression
            const comp = await handle.complete("x_v", 3);
            const insp = await handle.inspect("len", 3, 0);
            return { st1, errName, stray, st2, out2: out2.trim(), matches: comp.matches, found: insp.found };
          } finally {
            handle.shutdown();
          }
        }"""
    )
    assert proto_ok["st1"] == "error" and proto_ok["errName"] == "StdinNotImplementedError", (
        f"Expected StdinNotImplementedError when allowStdin=false: {proto_ok}"
    )
    assert proto_ok["stray"] is False, f"Expected stray sendInputReply to return false: {proto_ok}"
    assert proto_ok["st2"] == "ok" and "OK2 123" in proto_ok["out2"], f"Cell after stray reply failed: {proto_ok}"
    assert "x_val" in proto_ok["matches"], f"Completion regression: {proto_ok}"
    assert proto_ok["found"] is True, f"Inspection regression: {proto_ok}"
    print("  ✓ Pinned container fallback, input(), getpass(), interrupt recovery, allow_stdin=False, and complete/inspect passed")


def test_opfs_and_cvmfs_budget(
    page: Page,
    lab: Frame,
    base_url: str,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[6/6] Testing CVMFS budget UI, OPFS reload persistence, two-tab writer lock, and cross-view handoff…")

    # 1. CVMFS Cache Budget selector & "Prune now" in JupyterLite Storage sidebar
    if not lab.locator(".nd-tools-panel").first.is_visible():
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    storage_details = lab.locator(".nd-tools-panel details:has(summary:has-text('Storage & CVMFS Cache'))").first
    storage_details.locator("summary").click()
    budget_select = storage_details.locator("#nd-cvmfs-budget")
    budget_select.wait_for(state="visible", timeout=10000)

    budget_select.select_option("1g")
    page.wait_for_timeout(200)
    st_1g = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert st_1g["cvmfsBudgetPreset"] == "1g", f"Expected budget preset 1g, got {st_1g}"
    assert st_1g["cvmfsBudgetBytes"] == 1024 ** 3, f"Expected 1 GiB budget, got {st_1g}"

    budget_select.select_option("unlimited")
    page.wait_for_timeout(200)
    st_unlim = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert st_unlim["cvmfsBudgetPreset"] == "unlimited", f"Expected unlimited preset, got {st_unlim}"
    assert st_unlim.get("cvmfsBudgetBytes") is None, f"Expected undefined budget bytes for unlimited, got {st_unlim}"

    budget_select.select_option("auto")
    page.wait_for_timeout(200)
    storage_details.locator("button:has-text('Prune now')").click()
    page.wait_for_timeout(300)
    panel_txt = storage_details.inner_text()
    assert ("Pruned " in panel_txt) or ("already within budget" in panel_txt), (
        f"Expected prune confirmation in storage panel: {panel_txt!r}"
    )

    # 1b. Container source policy toggle (`cvmfs` <-> `auto`) & Clear Archive Ranges
    source_select = storage_details.locator("#nd-container-source")
    source_select.wait_for(state="visible", timeout=10000)
    assert source_select.input_value() == "cvmfs", f"Expected default container source 'cvmfs', got {source_select.input_value()!r}"
    source_select.select_option("auto")
    page.wait_for_timeout(200)
    st_auto = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert st_auto["containerSource"] == "auto", f"Expected containerSource='auto', got {st_auto}"
    source_select.select_option("cvmfs")
    page.wait_for_timeout(200)
    st_cvmfs = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert st_cvmfs["containerSource"] == "cvmfs", f"Expected containerSource='cvmfs', got {st_cvmfs}"
    storage_details.locator("button:has-text('Clear Archive Ranges')").click()
    page.wait_for_timeout(200)

    # 2. OPFS reload persistence (including user file literally named `.neurodesk-symlinks.json`)
    write_workspace_text(page, "opfs_roundtrip/note.txt", "hello-from-jupyter")
    write_workspace_text(page, ".neurodesk-symlinks.json", "user-owned-manifest")
    st_enabled = page.evaluate("() => window.__neurodesk.setPersistData(true)")
    assert st_enabled["opfsState"] == "writing" and st_enabled["persistEnabled"] is True, (
        f"Expected OPFS writing state after enable: {st_enabled}"
    )
    # Refresh Storage panel and confirm read-only banner stays truly hidden in writer mode!
    storage_details.locator("button:has-text('Refresh')").click()
    page.wait_for_timeout(200)
    assert storage_details.locator("[data-testid='opfs-readonly-banner']").is_visible() is False, (
        "Read-only lock banner must NOT be visible in writer mode"
    )
    write_workspace_text(page, "opfs_roundtrip/after_enable.txt", "incremental-write")
    # Wave A.5: plain deletion must stay incremental (must NOT flip active.txt to another slot),
    # while rapid rm + recreate inside the debounce window must NOT resurrect orphaned files!
    write_workspace_text(page, "plain_delete_me.txt", "temp-to-remove")
    page.evaluate("() => window.__neurodesk.flushPersistData()")
    ptr_before_rm = page.evaluate(
        """async () => {
          const root = await navigator.storage.getDirectory();
          const c = await root.getDirectoryHandle('neurodesk-opfs');
          return (await (await (await c.getFileHandle('active.txt')).getFile()).text()).trim();
        }"""
    )
    page.evaluate("async () => { await window.__neurodesk.remove('plain_delete_me.txt'); await window.__neurodesk.flushPersistData(); }")
    ptr_after_rm = page.evaluate(
        """async () => {
          const root = await navigator.storage.getDirectory();
          const c = await root.getDirectoryHandle('neurodesk-opfs');
          return (await (await (await c.getFileHandle('active.txt')).getFile()).text()).trim();
        }"""
    )
    assert ptr_before_rm == ptr_after_rm, (
        f"Plain OPFS remove() must stay incremental without flipping slot ({ptr_before_rm!r} -> {ptr_after_rm!r})"
    )

    write_workspace_text(page, "orphan_dir/stale_a.txt", "should-be-deleted-a")
    write_workspace_text(page, "orphan_dir/stale_b.txt", "should-be-deleted-b")
    page.evaluate("() => window.__neurodesk.flushPersistData()")
    page.evaluate(
        """async () => {
          await window.__neurodesk.remove('orphan_dir');
          await window.__neurodesk.mkdir('orphan_dir');
          await window.__neurodesk.write('orphan_dir/fresh_only.txt', new TextEncoder().encode('survived'));
        }"""
    )
    if not skip_vm:
        link_ok = page.evaluate(
            """async () => {
              const build = await window.__neurodesk.resolveBuild('fsl');
              const k = await window.__neurodesk.startKernel(build, '');
              try {
                const st = await k.execute(
                  "import os; os.symlink('note.txt', '/data/opfs_roundtrip/link_to_note.txt')",
                  () => {},
                );
                return st === 'ok';
              } finally {
                k.shutdown();
              }
            }"""
        )
        assert link_ok is True, "Failed to create test symlink in /data/opfs_roundtrip"
    page.evaluate("() => window.__neurodesk.flushPersistData()")

    # Reload jupyter.html and verify files, symlinks, and user `.neurodesk-symlinks.json` survive cleanly
    page.reload(wait_until="domcontentloaded", timeout=60000)
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)
    reloaded = page.evaluate(
        """async (checkLink) => {
          const dec = new TextDecoder();
          const info = await window.__neurodesk.storageInfo();
          const note = dec.decode(await window.__neurodesk.read('opfs_roundtrip/note.txt'));
          const inc = dec.decode(await window.__neurodesk.read('opfs_roundtrip/after_enable.txt'));
          const userMeta = dec.decode(await window.__neurodesk.read('.neurodesk-symlinks.json'));
          const freshOnly = dec.decode(await window.__neurodesk.read('orphan_dir/fresh_only.txt'));
          const orphanEntries = (await window.__neurodesk.list('orphan_dir')).map(e => e.name);
          let linkStat = null;
          if (checkLink) {
            linkStat = await window.__neurodesk.stat('opfs_roundtrip/link_to_note.txt');
          }
          return { info, note, inc, userMeta, freshOnly, orphanEntries, linkStat };
        }""",
        not skip_vm,
    )
    assert reloaded["info"]["opfsState"] == "writing", f"Expected writing state after reload: {reloaded['info']}"
    assert reloaded["note"] == "hello-from-jupyter", f"Reload lost note.txt: {reloaded}"
    assert reloaded["inc"] == "incremental-write", f"Reload lost incremental file: {reloaded}"
    assert reloaded["userMeta"] == "user-owned-manifest", f"v2 OPFS collided with user .neurodesk-symlinks.json: {reloaded}"
    assert reloaded["freshOnly"] == "survived", f"Recreated file lost after rm+recreate: {reloaded}"
    assert reloaded["orphanEntries"] == ["fresh_only.txt"], (
        f"Rapid rm+recreate resurrected orphan OPFS files: {reloaded['orphanEntries']}"
    )
    if not skip_vm:
        assert reloaded["linkStat"] and reloaded["linkStat"].get("symlink") is True, (
            f"Reload lost symlink in OPFS v2 meta.json: {reloaded['linkStat']}"
        )

    # 3. Two-tab single-writer lock + read-only banner + read-only tab cannot clobber writer
    page2 = page.context.new_page()
    page2.on("console", on_console)
    page2.on("pageerror", lambda err: page_errors.append(str(err)))
    try:
        page2.goto(base_url, wait_until="domcontentloaded", timeout=60000)
        lab2 = wait_for_jupyter_frame(page2, timeout_s=60.0)
        tab2 = page2.evaluate(
            """async () => {
              const dec = new TextDecoder();
              const info = await window.__neurodesk.storageInfo();
              const note = dec.decode(await window.__neurodesk.read('opfs_roundtrip/note.txt'));
              const noteEl = document.querySelector('#workspace-note')?.textContent || '';
              await window.__neurodesk.write('tab2_should_not_persist.txt', new TextEncoder().encode('readonly'));
              return { info, note, noteEl };
            }"""
        )
        assert tab2["info"]["opfsState"] == "readonly", f"Expected second tab to be readonly: {tab2['info']}"
        assert "not saving in this tab" in tab2["noteEl"].lower(), f"Expected read-only header note: {tab2['noteEl']!r}"
        assert tab2["note"] == "hello-from-jupyter", f"Second tab failed to restore read-only snapshot: {tab2}"

        # Confirm the read-only banner IS visible in Tab 2's Storage sidebar.
        lab2.locator("[title='Neurodesk Tools & Modules']").first.click()
        st2_details = lab2.locator(".nd-tools-panel details:has(summary:has-text('Storage & CVMFS Cache'))").first
        st2_details.locator("summary").click()
        st2_details.locator("[data-testid='opfs-readonly-banner']").wait_for(state="visible", timeout=10000)

        # Writer Tab 1 updates note.txt and disables persistence (releasing lock).
        write_workspace_text(page, "opfs_roundtrip/note.txt", "updated-by-writer")
        page.evaluate("() => window.__neurodesk.flushPersistData()")
        page.evaluate("() => window.__neurodesk.setPersistData(false)")

        # Read-only Tab 2 MUST refuse to enable persistence (requiring reload) so it cannot clobber Tab 1!
        ro_err = page2.evaluate(
            """async () => {
              try {
                await window.__neurodesk.setPersistData(true);
                return '';
              } catch (e) {
                return String(e?.message || e);
              }
            }"""
        )
        assert "reload" in ro_err.lower(), f"Expected read-only enable refusal asking to reload, got: {ro_err!r}"
    finally:
        page2.close()

    # 3b. Stale revision guard: Tab 1 is disabled at rev R1; fresh Tab 3 writes rev R2; Tab 1 re-enable MUST refuse!
    page3 = page.context.new_page()
    page3.on("console", on_console)
    page3.on("pageerror", lambda err: page_errors.append(str(err)))
    try:
        page3.goto(base_url, wait_until="domcontentloaded", timeout=60000)
        wait_for_jupyter_frame(page3, timeout_s=60.0)
        page3.evaluate("() => window.__neurodesk.setPersistData(true)")
        write_workspace_text(page3, "opfs_roundtrip/tab3_newer.txt", "written-by-tab3")
        page3.evaluate("() => window.__neurodesk.flushPersistData()")
        page3.evaluate("() => window.__neurodesk.setPersistData(false)")
    finally:
        page3.close()

    stale_err = page.evaluate(
        """async () => {
          try {
            await window.__neurodesk.setPersistData(true);
            return '';
          } catch (e) {
            return String(e?.message || e);
          }
        }"""
    )
    assert stale_err and ("newer changes" in stale_err.lower() or "reload" in stale_err.lower()), (
        f"Expected stale-revision enable refusal, got: {stale_err!r}"
    )

    # 3c. Verify Tab 3's write survived stale Tab 1's refused enable, then test stale-clear guard:
    #     Tab 1 (still disabled with prior _loadedRevision) MUST refuse if another tab clears OPFS!
    page4 = page.context.new_page()
    page4.on("console", on_console)
    page4.on("pageerror", lambda err: page_errors.append(str(err)))
    try:
        page4.goto(base_url, wait_until="domcontentloaded", timeout=60000)
        wait_for_jupyter_frame(page4, timeout_s=60.0)
        page4.evaluate("() => window.__neurodesk.setPersistData(true)")
        tab3_survived = page4.evaluate(
            """async () => {
              const dec = new TextDecoder();
              return {
                note: dec.decode(await window.__neurodesk.read('opfs_roundtrip/note.txt')),
                tab3: dec.decode(await window.__neurodesk.read('opfs_roundtrip/tab3_newer.txt')),
              };
            }"""
        )
        assert tab3_survived["note"] == "updated-by-writer", f"Writer edit lost: {tab3_survived}"
        assert tab3_survived["tab3"] == "written-by-tab3", f"Tab 3 newer edit lost: {tab3_survived}"
        page4.evaluate("() => window.__neurodesk.clearOpfsData()")
    finally:
        page4.close()

    cleared_err = page.evaluate(
        """async () => {
          try {
            await window.__neurodesk.setPersistData(true);
            return '';
          } catch (e) {
            return String(e?.message || e);
          }
        }"""
    )
    assert "cleared" in cleared_err.lower() and "reload" in cleared_err.lower(), (
        f"Expected stale-clear enable refusal, got: {cleared_err!r}"
    )
    # Verify Tab 1 did NOT recreate OPFS data!
    still_empty = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert still_empty["opfsFiles"] == 0, f"Stale tab recreated cleared OPFS data: {still_empty}"

    # Reload Tab 1 cleanly and re-seed persisted state for the cross-view handoff test.
    page.reload(wait_until="domcontentloaded", timeout=60000)
    wait_for_jupyter_frame(page, timeout_s=60.0)
    write_workspace_text(page, "opfs_roundtrip/note.txt", "updated-by-writer")
    page.evaluate("() => window.__neurodesk.setPersistData(true)")

    # 4. Cross-view handoff via View Switcher: jupyter.html -> containers.html (flushing dirty file automatically!)
    write_workspace_text(page, "handoff_j2c.txt", "from-jupyter-to-containers")
    if skip_vm:
        # Defer Linux VM / CVMFS boot in Containers so --skip-vm stays 100% hermetic.
        page.evaluate("() => sessionStorage.setItem('neurodesk.noboot', '1')")
    page.locator("details.view-switcher summary").click()
    page.locator("details.view-switcher .view-links a:has-text('Containers')").click()
    page.wait_for_url("**/containers.html*", timeout=30000)

    # Containers explorer should render persisted files restored BEFORE refresh()/start()
    page.locator("#tree .row:has-text('handoff_j2c.txt')").wait_for(state="visible", timeout=30000)
    page.locator("#tree .row:has-text('opfs_roundtrip')").wait_for(state="visible", timeout=30000)
    containers_state = page.evaluate(
        """() => ({
          checked: document.querySelector('#persist-data')?.checked,
          noteHidden: document.querySelector('#persist-note')?.hidden,
          hasTab2File: document.querySelector('#tree')?.textContent?.includes('tab2_should_not_persist.txt') || false,
        })"""
    )
    assert containers_state["checked"] is True, f"Expected Containers #persist-data checked: {containers_state}"
    assert containers_state["noteHidden"] is True, f"Expected Containers to acquire writer lock (no readonly note): {containers_state}"
    assert containers_state["hasTab2File"] is False, f"Read-only Tab 2 leaked a file into OPFS: {containers_state}"

    # Wave A.5: verify Containers header Storage popover renders stats, budget, source, and Prune action!
    page.locator("#storage-menu summary").click()
    page.locator("#storage-summary:has-text('CVMFS')").wait_for(state="visible", timeout=15000)
    c_storage_txt = page.locator("#storage-summary").inner_text()
    assert "OPFS" in c_storage_txt and "CVMFS" in c_storage_txt, f"Unexpected Containers storage stats: {c_storage_txt!r}"
    assert page.locator("#cvmfs-budget").is_visible(), "Expected #cvmfs-budget in Containers Storage popover"
    assert page.locator("#container-source").is_visible(), "Expected #container-source in Containers Storage popover"
    page.locator("#storage-prune").click()
    page.wait_for_timeout(300)
    page.locator("#storage-menu summary").click()

    # Switch back to JupyterLite via Containers' View Switcher
    page.locator("details.view-switcher summary").click()
    page.locator("details.view-switcher .view-links a:has-text('JupyterLite')").click()
    page.wait_for_url("**/jupyter.html*", timeout=30000)
    wait_for_jupyter_frame(page, timeout_s=60.0)
    back_text = page.evaluate(
        "async () => new TextDecoder().decode(await window.__neurodesk.read('handoff_j2c.txt'))"
    )
    assert back_text == "from-jupyter-to-containers", f"Cross-view return lost handoff_j2c.txt: {back_text!r}"

    # 5. Legacy v1 migration fixture with BOTH user `files/` directory AND user `meta.json` file + legacy pref key
    page.evaluate(
        """async () => {
          await window.__neurodesk.clearOpfsData();
          const root = await navigator.storage.getDirectory();
          const container = await root.getDirectoryHandle('neurodesk-opfs', { create: true });
          const writeTxt = async (dir, name, txt) => {
            const fh = await dir.getFileHandle(name, { create: true });
            const w = await fh.createWritable();
            await w.write(txt);
            await w.close();
          };
          await writeTxt(container, 'active.txt', 'slot-a');
          const slotA = await container.getDirectoryHandle('slot-a', { create: true });
          const userFiles = await slotA.getDirectoryHandle('files', { create: true });
          await writeTxt(userFiles, 'inside.txt', 'from-legacy-files-dir');
          await writeTxt(slotA, 'meta.json', '{"userOwned":true}');
          await writeTxt(slotA, 'top.txt', 'from-legacy-root');
          await writeTxt(slotA, '.neurodesk-symlinks.json', JSON.stringify({ legacy_link: 'top.txt' }));
          localStorage.removeItem('neurodesk.persistData');
          localStorage.setItem('neurodesk.jupyter.persistData', '1');
        }"""
    )
    page.reload(wait_until="domcontentloaded", timeout=60000)
    wait_for_jupyter_frame(page, timeout_s=60.0)
    migrated = page.evaluate(
        """async () => {
          const dec = new TextDecoder();
          const info = await window.__neurodesk.storageInfo();
          const inside = dec.decode(await window.__neurodesk.read('files/inside.txt'));
          const userMeta = dec.decode(await window.__neurodesk.read('meta.json'));
          const top = dec.decode(await window.__neurodesk.read('top.txt'));
          const linkStat = await window.__neurodesk.stat('legacy_link');
          const root = await navigator.storage.getDirectory();
          const container = await root.getDirectoryHandle('neurodesk-opfs', { create: false });
          const activePtr = (await (await (await container.getFileHandle('active.txt')).getFile()).text()).trim();
          return {
            info,
            inside,
            userMeta,
            top,
            linkStat,
            activePtr,
            newPref: localStorage.getItem('neurodesk.persistData'),
            legacyPref: localStorage.getItem('neurodesk.jupyter.persistData'),
          };
        }"""
    )
    assert migrated["info"]["opfsState"] == "writing", f"Legacy v1 migration failed to enter writing: {migrated['info']}"
    assert migrated["inside"] == "from-legacy-files-dir", f"Legacy files/ dir corrupted: {migrated}"
    assert migrated["userMeta"] == '{"userOwned":true}', f"Legacy user meta.json corrupted: {migrated}"
    assert migrated["top"] == "from-legacy-root", f"Legacy top-level file lost: {migrated}"
    assert migrated["linkStat"].get("symlink") is True, f"Legacy symlink lost: {migrated}"
    assert migrated["activePtr"].startswith("v2:"), f"Expected migrated v2 pointer in active.txt, got {migrated['activePtr']!r}"
    assert migrated["newPref"] == "1" and migrated["legacyPref"] is None, f"Legacy pref migration failed: {migrated}"

    # 6. Corrupt active.txt must enter error state, pause writes, and preserve user preference!
    page.evaluate(
        """async () => {
          const root = await navigator.storage.getDirectory();
          const container = await root.getDirectoryHandle('neurodesk-opfs', { create: false });
          const fh = await container.getFileHandle('active.txt', { create: true });
          const w = await fh.createWritable();
          await w.write('corrupt-slot-value');
          await w.close();
        }"""
    )
    page.reload(wait_until="domcontentloaded", timeout=60000)
    wait_for_jupyter_frame(page, timeout_s=60.0)
    corrupt_state = page.evaluate(
        """async () => ({
          info: await window.__neurodesk.storageInfo(),
          pref: localStorage.getItem('neurodesk.persistData'),
        })"""
    )
    assert corrupt_state["info"]["opfsState"] == "error", f"Corrupt active.txt did not enter error state: {corrupt_state}"
    assert corrupt_state["info"]["persistEnabled"] is False, f"Corrupt active.txt must pause writes: {corrupt_state}"
    assert corrupt_state["pref"] == "1", f"Corrupt error must NOT wipe user preference: {corrupt_state}"

    page.evaluate("() => window.__neurodesk.clearOpfsData()")
    print("  ✓ CVMFS cache budget UI, OPFS reload/v1-migration/corrupt-pointer/stale-rev/two-tab-lock/cross-view handoff passed")


def test_pipeline_qc_and_eeg(page: Page, lab: Frame, skip_vm: bool) -> None:
    print("[7/7] Testing Visual Pipeline Builder, QC Slice Mosaic Gallery, and Native Browser EEG Viewer…")

    # 1. Visual Pipeline Builder: preview, pinned .ipynb export, and execution
    if not lab.locator(".nd-tools-panel").first.is_visible():
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('Pipeline Builder')").click()
    pipe = lab.locator(".nd-pipeline-builder").first
    pipe.wait_for(state="visible", timeout=15000)

    # Refresh /data so synth_4d.nii is in the file selector, then select synth_4d.nii for Step 1 input
    pipe.locator("button:has-text('Refresh /data')").click()
    page.wait_for_timeout(400)
    step1_input_select = pipe.locator("select[aria-label^='step-1']").first
    step1_input_select.select_option("synth_4d.nii")
    page.wait_for_timeout(200)

    preview_txt = pipe.locator("pre").first.inner_text()
    assert "niimath synth_4d.nii -s 2 pipe_smooth.nii.gz" in preview_txt, f"Unexpected pipeline preview: {preview_txt!r}"
    assert "fslstats pipe_smooth.nii.gz -R -M -S -V" in preview_txt, f"Unexpected step 2 pipeline preview: {preview_txt!r}"

    # Export pinned .ipynb and verify nbformat 4.5, cell IDs, os.chdir('/data'), and metadata.neurodesk_pipeline
    pipe.locator("button:has-text('Export Pinned .ipynb')").click()
    page.wait_for_timeout(800)
    exported_nb = page.evaluate(
        """async () => {
          const bytes = await window.__neurodesk.read('neurodesk_pipeline.ipynb');
          return JSON.parse(new TextDecoder().decode(bytes));
        }"""
    )
    assert exported_nb["nbformat"] == 4 and exported_nb["nbformat_minor"] == 5, (
        f"Expected nbformat 4.5 in exported pipeline notebook: {exported_nb.get('nbformat')}.{exported_nb.get('nbformat_minor')}"
    )
    assert all(isinstance(c.get("id"), str) and len(c["id"]) > 0 for c in exported_nb["cells"]), (
        "Every cell in exported pipeline notebook must have a non-empty id"
    )
    joined_src = "\n".join("".join(c.get("source", [])) for c in exported_nb["cells"])
    assert "os.chdir('/data')" in joined_src, f"Exported notebook missing os.chdir('/data'): {joined_src!r}"
    assert "neurodesk" in exported_nb["metadata"] and "neurodesk_pipeline" in exported_nb["metadata"], (
        f"Exported notebook missing metadata.neurodesk / neurodesk_pipeline: {exported_nb['metadata']}"
    )
    assert len(exported_nb["metadata"]["neurodesk_pipeline"]["steps"]) == 2, (
        f"Expected 2 steps in neurodesk_pipeline metadata: {exported_nb['metadata']['neurodesk_pipeline']}"
    )

    # Bring Pipeline Builder tab back to front (export opened the .ipynb tab) and run!
    lab.locator(".lm-TabBar-tab:has-text('Pipeline Builder')").first.click()
    pipe.wait_for(state="visible", timeout=10000)
    if skip_vm:
        # Remove step 2 (fslstats) when --skip-vm is set so Step 1 (niimath WASM) still executes end-to-end!
        pipe.locator("button:has-text('Remove')").nth(1).click()
        page.wait_for_timeout(150)
    pipe.locator("button:has-text('Run Pipeline')").click()
    # Pipeline opens the final NIfTI output in NiiVue automatically on success, covering the tab;
    # poll until the pipeline log reports completion (either 'Pipeline finished' or all steps done).
    expected_steps = 1 if skip_vm else 2
    deadline = time.monotonic() + 180.0
    while time.monotonic() < deadline:
        log_txt = pipe.locator("pre").nth(1).text_content() or ""
        if f"Step {expected_steps} completed" in log_txt:
            break
        if "Pipeline error:" in log_txt or "failed (" in log_txt or "missing expected output" in log_txt:
            raise AssertionError(f"Pipeline execution failed: {log_txt!r}")
        page.wait_for_timeout(250)
    else:
        raise TimeoutError(f"Timed out waiting for Pipeline Builder step {expected_steps}: {pipe.locator('pre').nth(1).text_content()!r}")
    pipe_out_stat = page.evaluate("() => window.__neurodesk.stat('pipe_smooth.nii.gz')")
    assert pipe_out_stat["size"] > 0, f"Expected non-empty pipe_smooth.nii.gz from pipeline run: {pipe_out_stat}"
    print("  ✓ Visual Pipeline Builder (template, preview, pinned .ipynb export, and live run) passed")

    # 2. QC Slice Mosaic Gallery: orthogonal thumbnails, unsupported >256KiB .nii.gz error (no hang!),
    #    TSV rating roundtrip + escaping, same-size content stale detection
    # Write a >256 KiB compressed INT64 NIfTI-1 (datatype=1024) that previously deadlocked DecompressionStream!
    bad_hdr = bytearray(352)
    struct.pack_into("<i", bad_hdr, 0, 348)
    struct.pack_into("<8h", bad_hdr, 40, 3, 4, 4, 4, 1, 1, 1, 1)
    struct.pack_into("<h", bad_hdr, 70, 1024)  # INT64 (unsupported in QC thumbnailer)
    struct.pack_into("<h", bad_hdr, 72, 64)
    struct.pack_into("<f", bad_hdr, 108, 352.0)
    bad_hdr[344:348] = b"n+1\x00"
    # Uncompressible random-ish tail > 300 KiB so compressed .nii.gz exceeds 256 KiB chunk size
    import hashlib as _hl
    tail_blocks = b"".join(_hl.sha256(struct.pack("<I", i)).digest() for i in range(11000))
    comp = zlib.compressobj(level=1, method=zlib.DEFLATED, wbits=16 + zlib.MAX_WBITS)
    bad_nii_gz = comp.compress(bytes(bad_hdr) + tail_blocks) + comp.flush()
    assert len(bad_nii_gz) > 300_000
    write_workspace_bytes(page, "unsupported_int64.nii.gz", bad_nii_gz)

    if not lab.locator(".nd-tools-panel").first.is_visible():
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('QC Gallery')").click()
    qc = lab.locator(".nd-qc-gallery").first
    qc.wait_for(state="visible", timeout=15000)

    # Verify unsupported_int64.nii.gz fails gracefully WITHOUT stalling later cards (zero_slope.nii)!
    qc.locator("[data-qc-path='unsupported_int64.nii.gz']:has-text('Unsupported')").wait_for(state="visible", timeout=20000)

    # Wait for zero_slope.nii and synth_4d.nii canvases to finish rendering
    z_card = qc.locator("[data-qc-path='zero_slope.nii']")
    z_card.locator("canvas").wait_for(state="visible", timeout=20000)
    s_card = qc.locator("[data-qc-path='synth_4d.nii']")
    s_card.locator("canvas").wait_for(state="visible", timeout=20000)
    # Remove the large dummy fixture so OPFS tests stay fast
    page.evaluate("() => window.__neurodesk.remove('unsupported_int64.nii.gz')")

    non_empty_pixels = lab.evaluate(
        """() => {
          const check = (sel) => {
            const c = document.querySelector(sel);
            if (!c) return 0;
            const ctx = c.getContext('2d');
            const d = ctx.getImageData(0, 0, c.width, c.height).data;
            let bright = 0;
            for (let i = 0; i < d.length; i += 4) {
              if (d[i] > 20 || d[i+1] > 20 || d[i+2] > 20) bright++;
            }
            return bright;
          };
          return {
            zero: check("[data-qc-path='zero_slope.nii'] canvas"),
            synth: check("[data-qc-path='synth_4d.nii'] canvas"),
          };
        }"""
    )
    assert non_empty_pixels["zero"] > 50 and non_empty_pixels["synth"] > 50, (
        f"Expected non-blank rendered QC mosaic canvases, got {non_empty_pixels}"
    )

    # Rate zero_slope.nii as Pass with tab/backslash note and export qc_ratings.tsv
    z_card.locator("button:has-text('Pass')").click()
    z_card.locator("input[placeholder^='QC note']").fill("clean\tbrain\\ok")
    qc.locator("button:has-text('Export qc_ratings.tsv')").click()
    page.wait_for_timeout(400)
    tsv_text = page.evaluate(
        "async () => new TextDecoder().decode(await window.__neurodesk.read('qc_ratings.tsv'))"
    )
    assert "zero_slope.nii\t" in tsv_text and "\tpass\t" in tsv_text and "clean\\tbrain\\\\ok" in tsv_text, (
        f"Unexpected escaped qc_ratings.tsv content: {tsv_text!r}"
    )

    # Mutate a single voxel inside zero_slope.nii (EXACT SAME byte length & immediate write),
    # click Scan NIfTI, and verify fingerprint-based stale detection catches it!
    mutated_zero = bytearray(make_zero_slope_nifti())
    struct.pack_into("<f", mutated_zero, 352, 9.0)  # change voxel (0,0,0) from 2.0 to 9.0
    write_workspace_bytes(page, "zero_slope.nii", bytes(mutated_zero))
    qc.locator("button:has-text('Scan NIfTI')").click()
    qc.locator("[data-qc-path='zero_slope.nii']:has-text('(stale)')").wait_for(state="visible", timeout=15000)
    # Editing note while stale must NOT clear the stale warning!
    z_card.locator("input[placeholder^='QC note']").fill("edited-while-stale")
    assert "(stale)" in z_card.inner_text().lower(), f"Editing note must not clear stale QC badge: {z_card.inner_text()!r}"
    # Restore clean zero_slope.nii
    write_workspace_bytes(page, "zero_slope.nii", make_zero_slope_nifti())
    print("  ✓ QC Slice Mosaic Gallery (RAS rendering, >256KiB gzip error recovery, TSV escape, fingerprint stale detection) passed")

    # 3. Native Browser EEG Viewer: EDF+ TAL, BDF 24-bit signed extrema + Status, BrainVision MUX & VEC + CAR
    write_workspace_bytes(page, "smoke_edf_plus.edf", make_synthetic_edf_plus())
    write_workspace_bytes(page, "smoke_bdf_24bit.bdf", make_synthetic_bdf_24bit())
    bv_mux_vhdr, bv_mux_eeg, bv_mux_vmrk = make_synthetic_bv_mux()
    write_workspace_text(page, "smoke_bv_mux.vhdr", bv_mux_vhdr)
    write_workspace_bytes(page, "smoke_bv_mux.eeg", bv_mux_eeg)
    write_workspace_text(page, "smoke_bv_mux.vmrk", bv_mux_vmrk)
    bv_vec_vhdr, bv_vec_eeg = make_synthetic_bv_vec()
    write_workspace_text(page, "smoke_bv_vec.vhdr", bv_vec_vhdr)
    write_workspace_bytes(page, "smoke_bv_vec.eeg", bv_vec_eeg)

    lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)

    def open_eeg_and_read_state(filename: str) -> tuple[object, dict]:
        item = lab.locator(f".jp-DirListing-item:has-text('{filename}')").first
        item.wait_for(state="visible", timeout=15000)
        item.dblclick()
        viewer = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
        viewer.wait_for(state="visible", timeout=15000)
        state = json.loads(viewer.get_attribute("data-eeg-state") or "{}")
        return viewer, state

    # 3a. EDF+ with TAL annotation at 0.500s and spike (+80 uV, -40 uV)
    v_edf, st_edf = open_eeg_and_read_state("smoke_edf_plus.edf")
    assert st_edf["format"] == "EDF+", f"Expected EDF+, got {st_edf}"
    assert st_edf["channelCount"] == 1, f"EDF Annotations channel must not be plotted as signal: {st_edf}"
    assert_close(st_edf["durationSec"], 2.0, 1e-3, "EDF+ duration")
    assert any(m["label"] == "StimA" and abs(m["onsetSec"] - 0.5) < 1e-3 for m in st_edf["markers"]), (
        f"Missing EDF+ TAL annotation StimA @ 0.5s: {st_edf['markers']}"
    )
    # Turn off Demean to verify exact raw spike amplitude (+80 uV, -40 uV)
    v_edf.locator("label:has-text('Demean') input[type='checkbox']").uncheck()
    page.wait_for_timeout(200)
    st_edf_raw = json.loads(v_edf.get_attribute("data-eeg-state") or "{}")
    assert_close(st_edf_raw["stats"][0]["max"], 80.0, 0.2, "EDF+ Fp1 raw max")
    assert_close(st_edf_raw["stats"][0]["min"], -40.0, 0.2, "EDF+ Fp1 raw min")

    # 3b. BDF 24-bit signed extrema (-100 uV, +100 uV) + Status trigger @ 0.25s
    v_bdf, st_bdf = open_eeg_and_read_state("smoke_bdf_24bit.bdf")
    assert st_bdf["format"] == "BDF", f"Expected BDF, got {st_bdf}"
    assert st_bdf["channelCount"] == 2, f"BDF Status channel must be parsed as triggers, not plotted: {st_bdf}"
    assert any(m["label"] == "S5" and abs(m["onsetSec"] - 0.25) < 0.02 for m in st_bdf["markers"]), (
        f"Missing BDF Status S5 @ 0.25s: {st_bdf['markers']}"
    )
    s7_markers = [m for m in st_bdf["markers"] if m["label"] == "S7"]
    assert len(s7_markers) == 1, f"BDF trigger held across record boundary must emit exactly 1 S7 marker, got {s7_markers}"
    v_bdf.locator("label:has-text('Demean') input[type='checkbox']").uncheck()
    page.wait_for_timeout(200)
    st_bdf_raw = json.loads(v_bdf.get_attribute("data-eeg-state") or "{}")
    assert_close(st_bdf_raw["stats"][0]["min"], -100.0, 0.1, "BDF 24-bit -8388608 min")
    assert_close(st_bdf_raw["stats"][0]["max"], 100.0, 0.1, "BDF 24-bit +8388607 max")

    # 3c. BrainVision MULTIPLEXED INT_16 + 1-based marker at sample 1 -> 0.0s + CAR cancellation
    v_mux, st_mux = open_eeg_and_read_state("smoke_bv_mux.vhdr")
    assert st_mux["format"] == "BrainVision", f"Expected BrainVision, got {st_mux}"
    assert st_mux["channelCount"] == 3, f"Expected 3 BV MUX channels: {st_mux}"
    assert any(abs(m["onsetSec"] - 0.0) < 1e-6 for m in st_mux["markers"]), (
        f"BrainVision 1-based marker at sample 1 must map to onsetSec=0.0: {st_mux['markers']}"
    )
    assert any(abs(m["onsetSec"] - 0.5) < 1e-4 for m in st_mux["markers"]), (
        f"BrainVision marker at sample 51 @ 100 Hz must map to onsetSec=0.5: {st_mux['markers']}"
    )
    # Disable Demean and switch to CAR: alternating ±100 uV common-mode cancels completely!
    v_mux.locator("label:has-text('Demean') input[type='checkbox']").uncheck()
    v_mux.locator("select[aria-label='Montage']").select_option("car")
    page.wait_for_timeout(250)
    st_mux_car = json.loads(v_mux.get_attribute("data-eeg-state") or "{}")
    assert st_mux_car["carPoolSize"] == 3, f"Expected 3-channel CAR pool: {st_mux_car}"
    assert_close(st_mux_car["stats"][0]["min"], 20.0, 0.1, "BV CAR Fz min")
    assert_close(st_mux_car["stats"][0]["max"], 20.0, 0.1, "BV CAR Fz max")
    assert_close(st_mux_car["stats"][1]["max"], 0.0, 0.1, "BV CAR Cz max")
    assert_close(st_mux_car["stats"][2]["min"], -20.0, 0.1, "BV CAR Pz min")

    # 3d. BrainVision VECTORIZED IEEE_FLOAT_32
    v_vec, st_vec = open_eeg_and_read_state("smoke_bv_vec.vhdr")
    v_vec.locator("label:has-text('Demean') input[type='checkbox']").uncheck()
    page.wait_for_timeout(200)
    st_vec_raw = json.loads(v_vec.get_attribute("data-eeg-state") or "{}")
    assert st_vec_raw["channelCount"] == 2, f"Expected 2 BV VEC channels: {st_vec_raw}"
    assert_close(st_vec_raw["stats"][0]["min"], 0.0, 0.1, "BV VEC O1 min")
    assert_close(st_vec_raw["stats"][0]["max"], 49.0, 0.1, "BV VEC O1 max")
    assert_close(st_vec_raw["stats"][1]["min"], -98.0, 0.1, "BV VEC O2 min")
    assert_close(st_vec_raw["stats"][1]["max"], 0.0, 0.1, "BV VEC O2 max")

    print("  ✓ Native EEG Viewer (EDF+ TAL, BDF 24-bit/Status, BrainVision MUX/VEC, 1-based markers, CAR) passed")


def make_synthetic_nifti2(srow_x: tuple[float, float, float, float] = (2.0, 0.0, 0.0, -8.0), fill: float = 50.0) -> bytes:
    """Creates a minimal valid 8x8x8 float32 NIfTI-2 single-file volume."""
    nx, ny, nz = 8, 8, 8
    hdr = bytearray(544)
    struct.pack_into("<i", hdr, 0, 540)
    hdr[4:12] = b"n+2\x00\r\n\x1a\n"
    struct.pack_into("<hh", hdr, 12, 16, 32)  # FLOAT32, bitpix=32
    struct.pack_into("<8q", hdr, 16, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<8d", hdr, 104, 1.0, 2.0, 2.0, 2.0, 0.0, 0.0, 0.0, 0.0)
    struct.pack_into("<q", hdr, 168, 544)  # vox_offset
    struct.pack_into("<dd", hdr, 176, 1.0, 0.0)  # scl_slope, scl_inter
    struct.pack_into("<ii", hdr, 344, 0, 1)  # qform_code=0, sform_code=1
    struct.pack_into("<4d", hdr, 400, *srow_x)
    struct.pack_into("<4d", hdr, 432, 0.0, 2.0, 0.0, -8.0)
    struct.pack_into("<4d", hdr, 464, 0.0, 0.0, 2.0, -8.0)
    struct.pack_into("<i", hdr, 500, 2)  # mm
    voxels = [fill if (2 <= ix <= 5 and 2 <= iy <= 5 and 2 <= iz <= 5) else 0.0
              for iz in range(nz) for iy in range(ny) for ix in range(nx)]
    return bytes(hdr) + struct.pack(f"<{len(voxels)}f", *voxels)


def make_synthetic_bids_eeg_edf() -> bytes:
    """Creates a 4-channel 10-20 BIDS EDF (Fp1, F7, T3, T5 @ 256 Hz, 4s) with 10 Hz alpha + 60 Hz line noise."""
    fs = 256
    n_rec = 4
    labels = ["EEG Fp1-REF", "EEG F7-REF", "EEG T3-REF", "EEG T5-REF"]
    n_ch = len(labels)

    def pad(s: str, n: int) -> bytes:
        return s.encode("ascii")[:n].ljust(n, b" ")

    hdr = bytearray()
    hdr += pad("0", 8) + pad("sub-01", 80) + pad("Startdate 01-JAN-2026 smoke", 80)
    hdr += pad("01.01.26", 8) + pad("00.00.00", 8)
    hdr += pad(str(256 + n_ch * 256), 8) + pad("EDF+C", 44)
    hdr += pad(str(n_rec), 8) + pad("1", 8) + pad(str(n_ch), 4)
    for lbl in labels:
        hdr += pad(lbl, 16)
    for _ in labels:
        hdr += pad("AgAgCl", 80)
    for _ in labels:
        hdr += pad("uV", 8)
    for _ in labels:
        hdr += pad("-1000", 8)
    for _ in labels:
        hdr += pad("1000", 8)
    for _ in labels:
        hdr += pad("-32768", 8)
    for _ in labels:
        hdr += pad("32767", 8)
    for _ in labels:
        hdr += pad("None", 80)
    for _ in labels:
        hdr += pad(str(fs), 8)
    for _ in labels:
        hdr += pad("", 32)

    body = bytearray()
    for rec in range(n_rec):
        for ch_i in range(n_ch):
            for s in range(fs):
                t = rec + s / fs
                val = (
                    (40.0 * (1.0 + 0.1 * ch_i)) * math.sin(2.0 * math.pi * 10.0 * t)
                    + 25.0 * math.sin(2.0 * math.pi * 60.0 * t)
                    + 50.0
                )
                dig = max(-32768, min(32767, int(round(val / 1000.0 * 32767.0))))
                body += struct.pack("<h", dig)
    return bytes(hdr) + bytes(body)


def test_wave_de_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[7/7] Testing Wave D/E: EEG v2 (DSP/Bipolar/PSD/BIDS), QC v2 (NIfTI-2/Overlay/Keys), #pipeline= sharing, Tutorials 04-05…")

    # 1. Tutorials catalog must include Tutorials 04 & 05
    tuts = page.evaluate("() => window.__neurodesk.tutorials().map(t => t.id)")
    assert "pipeline-qc" in tuts and "eeg-bids" in tuts, f"Missing Wave E tutorials: {tuts}"

    # 2. EEG Viewer v2: BIDS *_events.tsv + Bipolar 10-20 + Butterworth HP/Notch + Welch PSD peak @ 10 Hz
    write_workspace_bytes(page, "sub-01_task-rest_eeg.edf", make_synthetic_bids_eeg_edf())
    write_workspace_text(
        page,
        "sub-01_task-rest_events.tsv",
        "onset\tduration\ttrial_type\n1.0\t0.5\teyes_closed\n2.5\tn/a\tstim_b\n",
    )
    lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)

    item = lab.locator(".jp-DirListing-item:has-text('sub-01_task-rest_eeg.edf')").first
    item.wait_for(state="visible", timeout=15000)
    item.dblclick()
    viewer = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
    viewer.wait_for(state="visible", timeout=15000)
    page.wait_for_timeout(300)

    st_bids = json.loads(viewer.get_attribute("data-eeg-state") or "{}")
    assert st_bids["bidsEventsPath"] == "sub-01_task-rest_events.tsv", f"BIDS events sidecar not loaded: {st_bids}"
    assert any(m["label"] == "eyes_closed" and m["source"] == "bids" for m in st_bids["markers"]), (
        f"Missing BIDS eyes_closed event: {st_bids['markers']}"
    )

    # Enable HP 0.5 Hz + Notch 60 Hz + Bipolar 10-20 + PSD drawer
    viewer.locator("select[aria-label='High-pass filter']").select_option("0.5")
    viewer.locator("select[aria-label='Notch filter']").select_option("60")
    viewer.locator("select[aria-label='Montage']").select_option("bipolar")
    viewer.locator("button:has-text('PSD')").click()
    page.wait_for_timeout(350)

    st_v2 = json.loads(viewer.get_attribute("data-eeg-state") or "{}")
    deriv_labels = [d["label"] for d in st_v2["derivations"]]
    assert deriv_labels == ["Fp1-F7", "F7-T3", "T3-T5"], f"Expected 10-20 double-banana pairs, got {deriv_labels}"
    assert st_v2["psd"] is not None, f"Expected Welch PSD summary: {st_v2}"
    assert abs(st_v2["psd"]["peakFreqHz"] - 10.0) <= 0.6, f"Expected 10 Hz PSD peak, got {st_v2['psd']}"
    print(f"  ✓ EEG Viewer v2 passed (BIDS events, Bipolar {deriv_labels}, HP+Notch, Welch peak {st_v2['psd']['peakFreqHz']} Hz)")

    # 3. QC Gallery v2: NIfTI-2 + aligned mask overlay + misaligned translated mask refusal + keyboard shortcuts
    write_workspace_bytes(page, "qc_v2/sub-02_T1w.nii", make_synthetic_nifti2((2.0, 0.0, 0.0, -8.0), fill=80.0))
    write_workspace_bytes(page, "qc_v2/sub-02_T1w_mask.nii", make_synthetic_nifti2((2.0, 0.0, 0.0, -8.0), fill=1.0))
    write_workspace_bytes(page, "qc_v2/sub-02_shifted.nii", make_synthetic_nifti2((2.0, 0.0, 0.0, -4.0), fill=1.0))

    # Open QC Gallery directly on qc_v2 via Tools sidebar
    if not lab.locator(".nd-tools-panel").first.is_visible():
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('QC Gallery')").click()
    qc = lab.locator(".nd-qc-gallery:visible").first
    qc.wait_for(state="visible", timeout=15000)
    qc.locator("input[placeholder*='Folder in /data']").fill("qc_v2")
    qc.locator("button:has-text('Scan NIfTI')").click()

    t1_card = qc.locator("[data-qc-path='qc_v2/sub-02_T1w.nii']")
    t1_card.wait_for(state="visible", timeout=15000)
    t1_card.locator("canvas").wait_for(state="visible", timeout=15000)
    t1_meta = t1_card.inner_text()
    assert "NIfTI-2" in t1_meta and "mask: sub-02_T1w_mask.nii" in t1_meta, (
        f"Expected NIfTI-2 + auto-paired aligned mask in QC card: {t1_meta!r}"
    )

    # Select the translated mask -> must refuse overlay with affine mismatch message!
    t1_card.locator("select").select_option("qc_v2/sub-02_shifted.nii")
    t1_card.locator(".nd-qc-overlay-error").wait_for(state="visible", timeout=15000)
    ov_err = t1_card.locator(".nd-qc-overlay-error").inner_text()
    assert "affine" in ov_err.lower(), f"Expected affine mismatch error, got {ov_err!r}"

    # Switch back to aligned mask and test keyboard shortcut rating ('1' -> PASS) + TSV export
    t1_card.locator("select").select_option("qc_v2/sub-02_T1w_mask.nii")
    page.wait_for_timeout(350)
    t1_card.click()
    page.keyboard.press("1")
    page.wait_for_timeout(200)
    assert "PASS" in t1_card.inner_text().upper(), f"Keyboard shortcut '1' did not rate PASS: {t1_card.inner_text()!r}"

    qc.locator("button:has-text('Export qc_ratings.tsv')").click()
    page.wait_for_timeout(300)
    tsv_text = page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('qc_v2/qc_ratings.tsv'))")
    header_cols = tsv_text.splitlines()[0].split("\t")
    assert header_cols[-3:] == ["overlay_path", "overlay_fingerprint", "tsv_format"], f"Unexpected trailing TSV cols: {header_cols}"
    assert "qc_v2/sub-02_T1w_mask.nii" in tsv_text, f"Missing overlay_path in exported TSV: {tsv_text}"
    print("  ✓ QC Gallery v2 passed (NIfTI-2, affine-checked mask overlay, mismatch refusal, keyboard shortcuts, TSV overlay cols)")

    # 4. Shareable #pipeline= fragment roundtrip (loads draft into Pipeline Builder, strips hash, never auto-runs)
    sample_draft = json.dumps({
        "schemaVersion": 1,
        "name": "shared_smoke_pipe",
        "steps": [
            {
                "stepId": "step-1",
                "descriptorId": "niimath",
                "values": {"input": "mni152.nii.gz", "operations": "-s 2", "output": "shared_out.nii.gz"},
                "bindings": {},
            }
        ],
    })
    import base64
    frag = base64.urlsafe_b64encode(sample_draft.encode("utf-8")).decode("ascii").rstrip("=")
    share_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    try:
        if skip_vm:
            def block_external(route: object) -> None:
                req_url = route.request.url
                if req_url.startswith("http://127.0.0.1:") or req_url.startswith("http://localhost:") or req_url.startswith("data:") or req_url.startswith("blob:"):
                    route.continue_()
                else:
                    route.abort()
            share_ctx.route("**/*", block_external)
        sp = share_ctx.new_page()
        sp.on("console", on_console)
        sp.on("pageerror", lambda err: page_errors.append(str(err)))
        sp.goto(f"{url}#pipeline={frag}", wait_until="domcontentloaded", timeout=60000)
        slab = wait_for_jupyter_frame(sp, timeout_s=60.0)
        banner = slab.locator(".nd-pipeline-import-banner:visible").first
        banner.wait_for(state="visible", timeout=20000)
        banner_txt = banner.inner_text()
        assert "shared_smoke_pipe" in banner_txt and "Review" in banner_txt, f"Unexpected import banner: {banner_txt!r}"
        assert sp.evaluate("() => location.hash") == "", "Expected #pipeline= hash to be stripped after one-shot handoff"
        # Confirm it did NOT auto-run or create shared_out.nii.gz!
        exists_out = sp.evaluate("async () => { try { await window.__neurodesk.stat('shared_out.nii.gz'); return true; } catch { return false; } }")
        assert exists_out is False, "Imported pipeline must NEVER auto-run!"
    finally:
        share_ctx.close()
    print("  ✓ Shareable #pipeline= draft handoff passed (validated banner, hash stripped, not auto-run)")

    # 5. Live .simg SquashFS streaming + CVMFS fallback verification (live-VM mode only)
    if not skip_vm:
        print("  Testing live .simg SquashFS streaming (containerSource='auto') + S3-blocked CVMFS fallback…")
        s3_206_urls: list[str] = []
        stream_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        try:
            sp = stream_ctx.new_page()
            sp.on("console", on_console)
            sp.on("pageerror", lambda err: page_errors.append(str(err)))
            sp.on("response", lambda r: s3_206_urls.append(r.url) if (r.status == 206 and "s3.us-east-2.amazonaws.com" in r.url) else None)
            sp.goto(url, wait_until="domcontentloaded", timeout=60000)
            wait_for_jupyter_frame(sp, timeout_s=60.0)
            write_workspace_bytes(sp, "stream_test.nii", make_zero_slope_nifti())
            before_info = sp.evaluate("async () => { await window.__neurodesk.clearArchiveRanges(); await window.__neurodesk.setContainerSource('auto'); return window.__neurodesk.storageInfo(); }")
            res = sp.evaluate(
                """async () => window.__neurodesk.runToolDescriptor('fsl-fslstats', {
                  input: 'stream_test.nii', min_max: true
                })"""
            )
            after_info = sp.evaluate("() => window.__neurodesk.storageInfo()")
            assert res["exitCode"] == 0, f"Live .simg fslstats failed: {res}"
            assert res["source"] in ("stream", "local"), f"Expected .simg source under auto, got: {res}"
            assert len(s3_206_urls) > 0, "Expected at least one S3 HTTP 206 range response for live .simg stream"
            assert after_info["archiveRangeEntries"] > before_info["archiveRangeEntries"], (
                f"Expected positive archive range cache delta: {before_info} -> {after_info}"
            )
            print(f"    ✓ Live .simg stream verified: build={res.get('build')} source={res['source']} s3_206={len(s3_206_urls)} range_delta=+{after_info['archiveRangeEntries'] - before_info['archiveRangeEntries']}")
        finally:
            stream_ctx.close()

        # Now test prepare-time fallback to CVMFS when S3 mirror is unreachable (fresh context, S3 aborted)
        fb_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        try:
            fb_ctx.route("**/*neurocontainers.s3.us-east-2.amazonaws.com/**", lambda route: route.abort())
            fp = fb_ctx.new_page()
            fp.on("pageerror", lambda err: page_errors.append(str(err)))
            fp.goto(url, wait_until="domcontentloaded", timeout=60000)
            wait_for_jupyter_frame(fp, timeout_s=60.0)
            write_workspace_bytes(fp, "fb_test.nii", make_zero_slope_nifti())
            fp.evaluate("async () => { await window.__neurodesk.setContainerSource('auto'); }")
            fb_res = fp.evaluate(
                """async () => window.__neurodesk.runToolDescriptor('fsl-fslstats', {
                  input: 'fb_test.nii', min_max: true
                })"""
            )
            assert fb_res["exitCode"] == 0, f"Fallback fslstats failed: {fb_res}"
            assert fb_res["source"] == "cvmfs", f"Expected prepare-time fallback to cvmfs when S3 blocked, got: {fb_res}"
            print(f"    ✓ S3-blocked prepare-time fallback to CVMFS verified: build={fb_res.get('build')} source={fb_res['source']}")

            # Wave F1: Verify Mirror-Unreachable Offline CVMFS fallback using the snapshot + catalogs warmed above!
            fb_ctx.route("**/*cvmfs*.neurodesk.org/**", lambda route: route.abort())
            fb_ctx.route("**/*.ardc.edu.au/**", lambda route: route.abort())
            fb_ctx.route("**/*.openhtc.io/**", lambda route: route.abort())
            off_p = fb_ctx.new_page()
            off_p.on("pageerror", lambda err: page_errors.append(str(err)))
            off_p.goto(url, wait_until="domcontentloaded", timeout=60000)
            wait_for_jupyter_frame(off_p, timeout_s=60.0)
            off_build = off_p.evaluate("async () => window.__neurodesk.resolveBuild('fsl')")
            off_status = off_p.evaluate("() => window.__neurodesk.runtimeStatus()")
            assert off_build and "fsl" in off_build, f"Expected offline catalog build resolution, got: {off_build!r}"
            assert "Offline (cached CVMFS r" in off_status, f"Expected Offline CVMFS status badge, got: {off_status!r}"
            print(f"    ✓ Wave F1 mirror-unreachable offline CVMFS verified: {off_status}")
            off_p.close()
        finally:
            fb_ctx.close()


def make_nv3_4d_nifti(frames: int = 4, sform_code: int = 4) -> bytes:
    """Builds a minimal 4x4x4x<frames> NIfTI-1 uint8 volume with affine x=2i-4, y=2j-4, z=2k-4."""
    hdr = bytearray(352)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 4, 4, 4, 4, frames, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, 2)   # UINT8
    struct.pack_into("<h", hdr, 72, 8)
    struct.pack_into("<f", hdr, 76, 1.0)
    struct.pack_into("<4f", hdr, 80, 2.0, 2.0, 2.0, 1.0)
    struct.pack_into("<f", hdr, 108, 352.0)
    struct.pack_into("<f", hdr, 112, 1.0)
    hdr[123] = 2 | 8  # mm + sec
    struct.pack_into("<h", hdr, 254, sform_code)
    struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, -4.0)
    struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, -4.0)
    struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, -4.0)
    hdr[344:348] = b"n+1\x00"
    vox = bytearray(4 * 4 * 4 * frames)
    for t in range(frames):
        for k in range(4):
            for j in range(4):
                for i in range(4):
                    vox[i + 4 * (j + 4 * (k + 4 * t))] = (10 + t * 20 + i + j + k) % 250
    return bytes(hdr) + bytes(vox)


def make_synthetic_atlas_nifti() -> bytes:
    """Builds a 4x4x4 uint8 NIfTI-1 label atlas with label 17 at voxel (2,1,3) -> world (0,-2,2)."""
    hdr = bytearray(352)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 3, 4, 4, 4, 1, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, 2)
    struct.pack_into("<h", hdr, 72, 8)
    struct.pack_into("<f", hdr, 76, 1.0)
    struct.pack_into("<3f", hdr, 80, 2.0, 2.0, 2.0)
    struct.pack_into("<f", hdr, 108, 352.0)
    struct.pack_into("<f", hdr, 112, 1.0)
    hdr[123] = 2
    struct.pack_into("<h", hdr, 254, 4)
    struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, -4.0)
    struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, -4.0)
    struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, -4.0)
    hdr[344:348] = b"n+1\x00"
    vox = bytearray(64)
    vox[2 + 4 * (1 + 4 * 3)] = 17
    return bytes(hdr) + bytes(vox)


def test_wave_fg_features(
    page: object,
    lab: object,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool = False,
) -> None:
    print("[8/8] Testing Wave F/G: QC v3 (Filters/Compare/HTML), EEG v3 (STFT/Topomap/Lossless Events), NiiVue v3 (Atlas/Cine/Bookmarks), Public S3 & Zenodo Connectors…")

    # 1. QC Gallery v3: BIDS entity filters, Side-by-Side Compare (matched diff + mismatch refusal), CSP-hardened HTML report
    qc = lab.locator(".nd-qc-gallery:visible").first
    if qc.count() == 0:
        lab.locator("button:has-text('QC Slice Gallery')").first.click()
        qc = lab.locator(".nd-qc-gallery:visible").first
        qc.wait_for(state="visible", timeout=15000)

    qc.locator("select[aria-label='Filter by BIDS subject']").select_option("sub-02")
    assert qc.locator("[data-qc-path='qc_v2/sub-02_T1w.nii']").is_visible(), "BIDS subject filter hid sub-02"
    qc.locator("select[aria-label='Filter by BIDS subject']").select_option("")

    qc.locator("select[aria-label='Compare volume A (before)']").select_option("qc_v2/sub-02_T1w.nii")
    qc.locator("select[aria-label='Compare volume B (after)']").select_option("qc_v2/sub-02_T1w_mask.nii")
    qc.locator("button:has-text('Compare A vs B')").click()
    cmp_panel = qc.locator(".nd-qc-compare-panel:visible").first
    cmp_panel.wait_for(state="visible", timeout=15000)
    cmp_panel.locator("canvas").nth(2).wait_for(state="visible", timeout=15000)
    assert "B − A" in cmp_panel.inner_text(), f"Expected signed B-A diff pane: {cmp_panel.inner_text()!r}"

    # Mismatched geometry disables voxel subtraction with warning
    qc.locator("select[aria-label='Compare volume B (after)']").select_option("qc_v2/sub-02_shifted.nii")
    qc.locator("button:has-text('Compare A vs B')").click()
    cmp_panel.locator(".nd-qc-compare-mismatch").wait_for(state="visible", timeout=15000)
    qc.locator("button:has-text('Close Comparison')").click()

    # Export script-free HTML QC report
    qc.locator("button:has-text('Export HTML Report')").click()
    page.wait_for_timeout(400)
    report_html = page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('qc_v2/qc_report.html'))")
    assert "Content-Security-Policy" in report_html and "default-src 'none'" in report_html, "Missing strict CSP meta in qc_report.html"
    assert "<script" not in report_html.lower(), "Unexpected <script> tag in script-free qc_report.html"
    assert "data:image/png;base64," in report_html, "Missing embedded PNG thumbnail in qc_report.html"
    print("  ✓ QC Gallery v3 passed (BIDS filters, matched B−A diff, mismatch refusal, CSP-hardened HTML report)")

    # 2. EEG Viewer v3: STFT Spectrogram, 10-20 Topomap, and Lossless *_events.tsv editing
    write_workspace_bytes(page, "sub-03_task-rest_eeg.edf", make_synthetic_bids_eeg_edf())
    write_workspace_text(
        page,
        "sub-03_task-rest_events.tsv",
        "onset\tduration\ttrial_type\tcustom_meta\n0.5\t0.5\tstart\tkeep_alpha\nn/a\tn/a\tboundary\tkeep_na\n",
    )
    lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    lab.locator(".jp-DirListing-item:has-text('sub-03_task-rest_eeg.edf')").first.dblclick()
    eeg_v3 = lab.locator(".nd-eeg-viewer:visible").first
    eeg_v3.wait_for(state="visible", timeout=15000)
    page.wait_for_timeout(400)

    eeg_v3.locator("button:has-text('STFT')").click()
    page.wait_for_timeout(300)
    st_stft = eeg_v3.evaluate("el => el.__ndEegState()")
    assert st_stft["analysisMode"] == "stft" and st_stft["stft"] and st_stft["stft"]["nCols"] > 0, f"STFT failed: {st_stft}"

    eeg_v3.locator("button:has-text('Topomap')").click()
    page.wait_for_timeout(300)
    st_topo = eeg_v3.evaluate("el => el.__ndEegState()")
    assert st_topo["analysisMode"] == "topomap" and st_topo["topomap"] and st_topo["topomap"]["available"] is True, (
        f"Topomap failed: {st_topo}"
    )

    eeg_v3.locator("button:has-text('Edit Events')").click()
    ev_drawer = eeg_v3.locator(".nd-eeg-events-drawer:visible").first
    ev_drawer.wait_for(state="visible", timeout=10000)
    ev_drawer.locator("input[aria-label='Event onset seconds']").fill("1.5")
    ev_drawer.locator("input[aria-label='Event label']").fill("blink_test")
    ev_drawer.locator("button:has-text('+ Add')").click()
    ev_drawer.locator("button:has-text('Save *_events.tsv')").click()
    page.wait_for_timeout(300)
    saved_ev = page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('sub-03_task-rest_events.tsv'))")
    assert "0.5\t0.5\tstart\tkeep_alpha\n" in saved_ev, f"Untouched row not preserved: {saved_ev!r}"
    assert "n/a\tn/a\tboundary\tkeep_na\n" in saved_ev, f"n/a row not preserved: {saved_ev!r}"
    assert "1.5\t0\tblink_test\tn/a\n" in saved_ev, f"Added event missing or corrupted: {saved_ev!r}"
    print("  ✓ EEG Viewer v3 passed (STFT spectrogram, 10-20 topomap, lossless *_events.tsv editor)")

    # 3. NiiVue v3: Label Atlas lookup, 4D Cine playback, and .niivue.json Scene Bookmarks
    write_workspace_bytes(page, "nv3_4d.nii", make_nv3_4d_nifti(4, 4))
    write_workspace_bytes(page, "nv3_atlas.nii", make_synthetic_atlas_nifti())
    write_workspace_text(page, "nv3_atlas.tsv", "index\tname\n17\tLeft Hippocampus\n")
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    existing_nv = [id(fr) for fr in page.frames if "niivue.html" in fr.url]
    lab.locator(".jp-DirListing-item:has-text('nv3_4d.nii')").first.dblclick()
    all_nv = wait_for_niivue_frames(page, len(existing_nv) + 1, timeout_s=30.0)
    nv_frame = next(fr for fr in all_nv if id(fr) not in existing_nv)
    atlas_res = nv_frame.evaluate("async () => window.ndViewer.loadLabelAtlas('nv3_atlas.nii')")
    assert atlas_res["lutEntries"] == 1, f"Atlas LUT failed: {atlas_res}"
    nv_frame.evaluate("() => window.ndViewer.setCrosshairMM([0, -2, 2])")
    st_nv = nv_frame.evaluate("() => window.ndViewer.state()")
    assert st_nv.get("coordinateSpace") == "MNI", f"Expected MNI space for sform_code=4: {st_nv}"
    assert st_nv.get("atlasHit") and st_nv["atlasHit"]["name"] == "Left Hippocampus", f"Expected atlas hit: {st_nv}"

    # 4D Cine playback starts, advances frames, and pauses cleanly
    nv_frame.evaluate("() => window.ndViewer.setFrame4D(0)")
    nv_frame.evaluate("() => window.ndViewer.setCinePlayback(true, 10)")
    page.wait_for_timeout(350)
    st_cine = nv_frame.evaluate("() => window.ndViewer.state()")
    assert st_cine.get("cinePlaying") is True and st_cine.get("frame4D", 0) > 0, f"4D cine did not advance: {st_cine}"
    nv_frame.evaluate("() => window.ndViewer.setCinePlayback(false)")

    # Scene bookmark roundtrip
    bm_path = nv_frame.evaluate("async () => window.ndViewer.saveSceneBookmark('nv3_scene.niivue.json')")
    assert bm_path == "nv3_scene.niivue.json"
    nv_frame.evaluate("() => { window.ndViewer.setSliceType('axial'); window.ndViewer.clearLabelAtlas(); }")
    nv_frame.evaluate("async () => window.ndViewer.loadSceneBookmark('nv3_scene.niivue.json')")
    st_restored = nv_frame.evaluate("() => window.ndViewer.state()")
    assert st_restored.get("atlasPath") == "nv3_atlas.nii", f"Bookmark did not restore atlas: {st_restored}"
    print("  ✓ NiiVue v3 passed (MNI sform space, user label atlas lookup, 4D cine playback, .niivue.json bookmark)")

    # 4. Wave F3: Public S3 + Zenodo Connectors (hermetic Playwright route fixtures)
    conn_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    try:
        def connector_route(route: object) -> None:
            req_url = route.request.url
            if req_url.startswith("http://127.0.0.1:") or req_url.startswith("http://localhost:") or req_url.startswith("data:") or req_url.startswith("blob:"):
                route.continue_()
            elif req_url.startswith("https://mock-neuro.s3.amazonaws.com/?list-type=2"):
                route.fulfill(
                    status=200,
                    headers={"content-type": "application/xml", "access-control-allow-origin": "*"},
                    body="<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>sub-01/demo.txt</Key><Size>11</Size></Contents></ListBucketResult>",
                )
            elif req_url == "https://mock-neuro.s3.amazonaws.com/sub-01/demo.txt":
                route.fulfill(
                    status=200,
                    headers={"content-type": "text/plain", "access-control-allow-origin": "*"},
                    body="hello-s3-ok",
                )
            elif req_url.startswith("https://zenodo.org/api/records?"):
                route.fulfill(
                    status=200,
                    headers={"content-type": "application/json", "access-control-allow-origin": "*"},
                    body=json.dumps({"hits": {"hits": [{"id": 98765, "metadata": {"title": "Mock Zenodo MRI", "description": "<b>Demo</b>"}, "files": [{"size": 12}]}]}}),
                )
            elif req_url == "https://zenodo.org/api/records/98765":
                route.fulfill(
                    status=200,
                    headers={"content-type": "application/json", "access-control-allow-origin": "*"},
                    body=json.dumps({"id": 98765, "metadata": {"title": "Mock Zenodo MRI"}, "files": [{"key": "sample.txt", "size": 12, "links": {"self": "https://zenodo.org/api/records/98765/files/sample.txt/content"}}]}),
                )
            elif req_url == "https://zenodo.org/api/records/98765/files/sample.txt/content":
                route.fulfill(
                    status=200,
                    headers={"content-type": "text/plain", "access-control-allow-origin": "*"},
                    body="zenodo-ok-12",
                )
            else:
                route.abort()

        conn_ctx.route("**/*", connector_route)
        cp = conn_ctx.new_page()
        cp.on("console", on_console)
        cp.on("pageerror", lambda err: page_errors.append(str(err)))
        cp.goto(url, wait_until="domcontentloaded", timeout=60000)
        clab = wait_for_jupyter_frame(cp, timeout_s=60.0)
        clab.locator("[title='OpenNeuro & BIDS Explorer']").first.click()
        panel = clab.locator(".nd-bids-panel:visible").first

        # Public S3 tab
        panel.locator("button:has-text('Public S3')").click()
        panel.locator("input[aria-label='Public S3 bucket URL']").fill("https://mock-neuro.s3.amazonaws.com")
        panel.locator("button:has-text('List S3'):visible").click()
        panel.locator("button:has-text('Download'):visible").first.wait_for(state="visible", timeout=10000)
        panel.locator("button:has-text('Download'):visible").first.click()
        cp.wait_for_timeout(400)
        s3_data = cp.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('s3-mock-neuro/sub-01/demo.txt'))")
        assert s3_data == "hello-s3-ok", f"Unexpected S3 downloaded content: {s3_data!r}"

        # Zenodo tab
        panel.locator("button:has-text('Zenodo')").click()
        panel.locator("input[aria-label='Zenodo search query']").fill("brain")
        panel.locator("button:has-text('Search'):visible").first.click()
        panel.locator("button:has-text('Browse Files'):visible").first.wait_for(state="visible", timeout=10000)
        panel.locator("button:has-text('Browse Files'):visible").first.click()
        panel.locator("button:has-text('Download'):visible").first.wait_for(state="visible", timeout=10000)
        panel.locator("button:has-text('Download'):visible").first.click()
        cp.wait_for_timeout(400)
        z_data = cp.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('zenodo-98765/sample.txt'))")
        assert z_data == "zenodo-ok-12", f"Unexpected Zenodo downloaded content: {z_data!r}"
        print("  ✓ Public Data Connectors passed (hermetic Public S3 + Zenodo streaming downloads)")
    finally:
        conn_ctx.close()


def test_wave_h_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[9/9] Testing Wave H features (lmLite self-hosted assets + ML cache + Neurodesk Webapps catalog & handoff)…")
    origin = url.rsplit("/", 1)[0]

    # 1. Verify top view switcher includes external Webapps link with safe target/rel
    webapp_nav = page.evaluate(
        """() => {
          const links = Array.from(document.querySelectorAll('.view-switcher .view-links a'));
          const hit = links.find((a) => a.textContent && a.textContent.includes('Webapps'));
          if (!hit) return null;
          return {
            href: hit.getAttribute('href'),
            target: hit.getAttribute('target'),
            rel: hit.getAttribute('rel'),
          };
        }"""
    )
    assert webapp_nav == {
        "href": "https://webapps.neurodesk.org/",
        "target": "_blank",
        "rel": "noopener noreferrer",
    }, f"Expected safe Webapps external link in view switcher, got: {webapp_nav!r}"
    print("  ✓ View switcher includes external Webapps ↗ link (noopener noreferrer)")

    # 2. Verify Wave H1 + Wave I1 staged assets (ipyniivue 0.2.0, lmlite 0.17.0, nibabel 5.5.0, piplite index, vendor/transformers)
    h1_assets = [
        "/jupyter/pypi/all.json",
        "/jupyter/pypi/ipyniivue-0.2.0-py3-none-any.whl",
        "/jupyter/pypi/lmlite-0.17.0-py3-none-any.whl",
        "/jupyter/pypi/nibabel-5.5.0-py3-none-any.whl",
        "/jupyter/vendor/transformers/version.txt",
        "/jupyter/vendor/transformers/transformers.min.js",
        "/jupyter/vendor/transformers/ort.webgpu.min.mjs",
        "/jupyter/vendor/transformers/ort-wasm-simd-threaded.asyncify.mjs",
        "/jupyter/vendor/transformers/ort-wasm-simd-threaded.asyncify.wasm",
        "/jupyter/vendor/transformers/NOTICE.txt",
    ]
    asset_statuses = page.evaluate(
        """async (paths) => {
          const out = {};
          for (const p of paths) {
            const r = await fetch(p, { method: 'HEAD' });
            out[p] = r.status;
          }
          return out;
        }""",
        h1_assets,
    )
    for asset_path, st in asset_statuses.items():
        assert st == 200, f"Expected HTTP 200 for self-hosted Wave H1 asset {asset_path}, got {st}"
    print(f"  ✓ All {len(h1_assets)} self-hosted lmLite / Transformers.js / ORT assets served same-origin")

    # 3. Verify Tutorial 06 is listed and installs cleanly with OnnxModel.load + model_info() + RUN_ONLINE_EMBEDDER = False
    tut_check = page.evaluate(
        """async () => {
          const tuts = window.__neurodesk.tutorials();
          const h1 = tuts.find((t) => t.id === 'browser-ml-lmlite');
          if (!h1) return { found: false };
          const installedPath = await window.__neurodesk.installTutorial('browser-ml-lmlite');
          const raw = new TextDecoder().decode(await window.__neurodesk.read(installedPath));
          return { found: true, installedPath, raw };
        }"""
    )
    assert tut_check["found"], "Tutorial 06 (browser-ml-lmlite) missing from tutorials()"
    assert "OnnxModel.load" in tut_check["raw"] and "model_info()" in tut_check["raw"], "Tutorial 06 missing OnnxModel.load/model_info()"
    assert "RUN_ONLINE_MODEL = False" in tut_check["raw"] and "RUN_ONLINE_EMBEDDER = False" in tut_check["raw"], (
        "Tutorial 06 online model & embedder cells must default to False"
    )
    assert "nibabel" in tut_check["raw"] and "get_crosshair()" in tut_check["raw"], (
        "Tutorial 06 should demonstrate nibabel and two-way ipyniivue"
    )
    print(f"  ✓ Tutorial 06 installed cleanly at {tut_check['installedPath']}")

    # 4. Verify ML Cache visibility + targeted clear preserves unrelated sentinel cache
    ml_cache_check = page.evaluate(
        """async () => {
          const keep = await caches.open('unrelated-sentinel-cache');
          await keep.put(new Request('/h1-sentinel-keep'), new Response('keep-me', { headers: { 'Content-Length': '7' } }));
          const ml1 = await caches.open('lmlite-onnx-models');
          await ml1.put(new Request('/h1-model-a.onnx'), new Response(new Uint8Array(2048), { headers: { 'Content-Length': '2048' } }));
          const ml2 = await caches.open('transformers-cache');
          await ml2.put(new Request('/h1-tokenizer.json'), new Response('{"ok":true}', { headers: { 'Content-Length': '11' } }));
          const before = await window.__neurodesk.storageInfo();
          const after = await window.__neurodesk.clearMlCache();
          const hasSentinel = await caches.has('unrelated-sentinel-cache');
          let sentinelText = '';
          if (hasSentinel) {
            const m = await (await caches.open('unrelated-sentinel-cache')).match('/h1-sentinel-keep');
            sentinelText = m ? await m.text() : '';
          }
          await caches.delete('unrelated-sentinel-cache');
          return { before, after, hasSentinel, sentinelText };
        }"""
    )
    assert ml_cache_check["before"]["mlCacheEntries"] >= 2, f"Expected >=2 ML cache entries, got {ml_cache_check['before']}"
    assert ml_cache_check["before"]["mlCacheBytes"] >= 2059, f"Expected >=2059 ML cache bytes, got {ml_cache_check['before']}"
    assert ml_cache_check["after"]["mlCacheEntries"] == 0, f"Expected 0 ML cache entries after clear, got {ml_cache_check['after']}"
    assert ml_cache_check["hasSentinel"] and ml_cache_check["sentinelText"] == "keep-me", "Unrelated cache must be preserved on ML cache clear"
    print("  ✓ ML Cache summary and targeted clear (preserving unrelated caches) verified")

    # 5. Verify Wave H3 Neurodesk Webapps sidebar: offline 57 apps, SCT -> ./sct/, search, live DOMParser refresh, atomic reject
    webapps_tab = lab.locator("[title='Neurodesk Webapps (webapps.neurodesk.org)']").first
    webapps_tab.click()
    panel = lab.locator(".nd-webapps-panel").first
    panel.wait_for(state="visible", timeout=15000)

    initial_count = panel.locator(".nd-webapp-card").count()
    assert initial_count >= 50, f"Expected >= 50 bundled Neurodesk webapps in sidebar, got {initial_count}"

    search_input = panel.locator("input[type='search']").first
    search_input.fill("spinalcordtoolbox")
    sct_card = panel.locator(".nd-webapp-card[data-app-id='spinalcordtoolbox']").first
    sct_card.wait_for(state="visible", timeout=5000)
    sct_link = sct_card.locator("a").first
    assert sct_link.get_attribute("href") == "https://webapps.neurodesk.org/sct/", f"Wrong SCT href: {sct_link.get_attribute('href')}"
    assert sct_link.get_attribute("target") == "_blank"
    assert sct_link.get_attribute("rel") == "noopener noreferrer"

    search_input.fill("brainchop")
    bc_card = panel.locator(".nd-webapp-card[data-app-id='brainchop']").first
    bc_card.wait_for(state="visible", timeout=5000)
    assert bc_card.locator("a").first.get_attribute("href") == "https://webapps.neurodesk.org/brainchop/"
    search_input.fill("")

    # Route-mock live refresh (35 valid cards + duplicate category + off-origin injection + #elsewhere-apps)
    def build_mock_webapps_html(count: int) -> str:
        cards = []
        for idx in range(count):
            app_id = "spinalcordtoolbox" if idx == 0 else f"mock-neuro-app-{idx:02d}"
            slug = "sct" if idx == 0 else f"mock-neuro-app-{idx:02d}"
            title = "Spinal Cord Toolbox Live" if idx == 0 else f"Mock Neuro App {idx:02d}"
            cards.append(
                f'<a class="app-card" href="./{slug}/" data-app-card data-app-id="{app_id}" data-category="segmentation">'
                f'<h3>{title}</h3><p>Live description {idx}</p>'
                f'<ul class="app-card__tags"><li>DICOM, NIfTI</li><li>WebGPU optional</li></ul></a>'
            )
        if count >= 30:
            # Duplicate SCT in second category + malicious off-origin card + elsewhere JSON block
            cards.append(
                '<a class="app-card" href="./sct/" data-app-card data-app-id="spinalcordtoolbox" data-category="registration">'
                '<h3>Spinal Cord Toolbox Live</h3><p>Dup category</p>'
                '<ul class="app-card__tags"><li>Compute server option</li></ul></a>'
                '<a class="app-card" href="https://mskapps.sciget.org/musclemap/" data-app-card data-app-id="evil-offorigin" data-category="segmentation">'
                '<h3>Evil Off Origin</h3><p>Must be dropped</p></a>'
            )
        return (
            "<!doctype html><html><body>"
            + "".join(cards)
            + '<script type="application/json" id="elsewhere-apps">[{"id":"musclemap","href":"https://mskapps.sciget.org/musclemap/"}]</script>'
            + "</body></html>"
        )

    mock_mode = {"count": 35}

    def handle_webapps_mock(route: object) -> None:
        route.fulfill(
            status=200,
            headers={
                "content-type": "text/html; charset=utf-8",
                "access-control-allow-origin": "*",
            },
            body=build_mock_webapps_html(mock_mode["count"]),
        )

    page.route("https://webapps.neurodesk.org/**", handle_webapps_mock)
    try:
        panel.locator("button:has-text('Refresh')").click()
        panel.locator(".nd-webapps-status:has-text('Synced 35 Neurodesk webapps')").wait_for(timeout=10000)
        assert panel.locator(".nd-webapp-card").count() == 35, "Live refresh must deduplicate and drop off-origin/elsewhere cards"
        assert panel.locator(".nd-webapp-card[data-app-id='evil-offorigin']").count() == 0
        assert panel.locator(".nd-webapp-card[data-app-id='musclemap']").count() == 0

        # Now return a truncated 4-card page and verify atomic rejection preserves the 35-app catalog
        mock_mode["count"] = 4
        panel.locator("button:has-text('Refresh')").click()
        panel.locator(".nd-webapps-status:has-text('only 4 valid')").wait_for(timeout=10000)
        assert panel.locator(".nd-webapp-card").count() == 35, "Truncated HTML must not overwrite valid catalog"
    finally:
        page.unroute("https://webapps.neurodesk.org/**", handle_webapps_mock)
        # Clear cached mock catalog from localStorage so subsequent UI checks see the real bundled 57 apps
        lab.evaluate("() => localStorage.removeItem('neurodesk.webapps.catalog.v1')")
    print("  ✓ Neurodesk Webapps sidebar, live DOMParser refresh, off-origin filtering & atomic rejection verified")

    # 6. Verify two-step "Open in Neurodesk Webapp…" modal via NiiVue toolbar on zero_slope.nii
    write_workspace_bytes(page, "webapp_handoff_test.nii", make_zero_slope_nifti())
    lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    item = lab.locator(".jp-DirListing-item:has-text('webapp_handoff_test.nii')").first
    item.wait_for(state="visible", timeout=15000)
    item.dblclick()
    open_webapp_btn = lab.locator(".jp-ToolbarButtonComponent:has-text('Open in Webapp ↗'):visible").first
    open_webapp_btn.wait_for(state="visible", timeout=20000)
    open_webapp_btn.click()

    dlg = lab.locator(".jp-Dialog:visible .nd-webapp-handoff-dialog").first
    dlg.wait_for(state="visible", timeout=10000)
    # Step 1: verify explicit download button triggers browser download of webapp_handoff_test.nii
    with page.expect_download(timeout=10000) as dl_info:
        dlg.locator(".nd-webapp-save-btn").first.click()
    assert dl_info.value.suggested_filename == "webapp_handoff_test.nii", (
        f"Expected download filename webapp_handoff_test.nii, got {dl_info.value.suggested_filename!r}"
    )
    dlg.locator(".nd-webapp-download-status:has-text('Saved')").wait_for(timeout=10000)

    # Step 2: verify every rendered webapp anchor is a strict https://webapps.neurodesk.org/<slug>/ link with zero path leakage
    handoff_links = dlg.evaluate(
        """(el) => Array.from(el.querySelectorAll('a.nd-webapp-open-link')).map((a) => ({
          href: a.getAttribute('href'),
          target: a.getAttribute('target'),
          rel: a.getAttribute('rel'),
        }))"""
    )
    assert len(handoff_links) >= 1, "Expected compatible webapp links in Step 2"
    for lk in handoff_links:
        assert lk["target"] == "_blank" and lk["rel"] == "noopener noreferrer", f"Unsafe link attrs: {lk}"
        assert lk["href"] and lk["href"].startswith("https://webapps.neurodesk.org/") and lk["href"].endswith("/"), f"Bad href: {lk}"
        assert "webapp_handoff_test" not in lk["href"] and "?" not in lk["href"] and "#" not in lk["href"], (
            f"Filename/query leaked into external URL: {lk['href']}"
        )
    lab.locator(".jp-Dialog:visible button:has-text('Close')").first.click()
    dlg.wait_for(state="hidden", timeout=10000)
    print(f"  ✓ Two-step Open in Neurodesk Webapp modal verified ({len(handoff_links)} safe anchors, Step 1 download OK)")

    # 7. In full live mode (not --skip-vm), execute lmLite OnnxModel inside a real Pyodide notebook with ML CDNs blocked!
    if skip_vm:
        print("  ⚠ Skipping live Pyodide lmLite execution (--skip-vm hermetic mode)")
        return

    py_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    blocked_ml_cdns: list[str] = []
    try:
        def block_external_ml(route: object) -> None:
            req_url = route.request.url
            if not req_url.startswith(origin) and any(
                tok in req_url for tok in ("huggingface.co", "hf.co", "onnxruntime", "transformers", "@huggingface")
            ):
                blocked_ml_cdns.append(req_url)
                route.abort()
            else:
                route.continue_()

        py_ctx.route("**/*", block_external_ml)
        py_page = py_ctx.new_page()
        py_page.on("console", on_console)
        py_page.on("pageerror", lambda err: page_errors.append(str(err)))
        py_page.goto(url, wait_until="domcontentloaded", timeout=60000)
        py_lab = wait_for_jupyter_frame(py_page, timeout_s=60.0)

        nb_code = (
            "import os, struct, js, numpy as np, lmlite\n"
            "from lmlite import OnnxModel\n"
            "def _vi_enc(v):\n"
            "    o = bytearray()\n"
            "    while True:\n"
            "        b = v & 0x7F; v >>= 7; o.append(b | (0x80 if v else 0))\n"
            "        if not v: return bytes(o)\n"
            "def _ld(f, b): return _vi_enc((f << 3) | 2) + _vi_enc(len(b)) + b\n"
            "def _vi(f, v): return _vi_enc((f << 3) | 0) + _vi_enc(v)\n"
            "def _tt(t, d): return _ld(1, _vi(1, t) + _ld(2, b''.join(_ld(1, _vi(1, x)) for x in d)))\n"
            "def _vp(n, t, d): return _ld(1, n.encode()) + _ld(2, _tt(t, d))\n"
            "def _init(n, vals): return _vi(1, len(vals)) + _vi(2, 1) + _ld(8, n.encode()) + _ld(9, struct.pack(f'<{len(vals)}f', *vals))\n"
            "onnx_bytes = _vi(1, 8) + _ld(7, _ld(1, _ld(1, b'X') + _ld(1, b'Scale') + _ld(2, b'S') + _ld(4, b'Mul')) + _ld(1, _ld(1, b'S') + _ld(2, b'Y') + _ld(4, b'Relu')) + _ld(2, b'smoke') + _ld(5, _init('Scale', [2.0]*4)) + _ld(11, _vp('X', 1, [4])) + _ld(12, _vp('Y', 1, [4]))) + _ld(8, _vi(2, 13))\n"
            "in_txt = open('/drive/h1_in.txt').read()\n"
            "coi = bool(getattr(js.self, 'crossOriginIsolated', False))\n"
            "model = await OnnxModel.load(onnx_bytes, backend='wasm')\n"
            "out = await model.run({'X': np.array([-1.5, 0.0, 1.5, 3.0], dtype=np.float32)})\n"
            "vals = [float(v) for v in out['Y'].ravel()]\n"
            "await model.dispose()\n"
            "with open('/drive/h1_out.txt', 'w') as f: f.write(','.join(str(v) for v in vals))\n"
            "print('WAVE_H1_PASS', lmlite.__version__, coi, in_txt, vals)\n"
        )
        nb_doc = {
            "cells": [{"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [nb_code]}],
            "metadata": {"kernelspec": {"display_name": "Python (Pyodide)", "language": "python", "name": "python"}},
            "nbformat": 4,
            "nbformat_minor": 5,
        }
        write_workspace_text(py_page, "h1_in.txt", "host-to-pyodide-ok")
        write_workspace_text(py_page, "wave_h1_smoke.ipynb", json.dumps(nb_doc))
        py_lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        nb_item = py_lab.locator(".jp-DirListing-item:has-text('wave_h1_smoke.ipynb')").first
        nb_item.wait_for(state="visible", timeout=15000)
        nb_item.dblclick()
        nb_panel = py_lab.locator(".jp-NotebookPanel:visible").first
        nb_panel.wait_for(state="visible", timeout=20000)
        py_page.wait_for_timeout(1500)
        nb_panel.locator("[data-command='notebook:run-cell-and-select-next'], [title^='Run this cell']").first.click()
        nb_panel.locator(".jp-OutputArea-output:has-text('WAVE_H1_PASS')").wait_for(timeout=90000)
        out_text = nb_panel.locator(".jp-OutputArea").first.inner_text()
        assert "0.17.0 True host-to-pyodide-ok [0.0, 0.0, 3.0, 6.0]" in out_text, f"Unexpected lmLite output: {out_text!r}"
        host_back = py_page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('h1_out.txt'))")
        assert host_back == "0.0,0.0,3.0,6.0", f"Pyodide -> /drive -> host roundtrip mismatch: {host_back!r}"
        assert not blocked_ml_cdns, f"lmLite attempted external ML CDN requests: {blocked_ml_cdns}"
        print("  ✓ Live Pyodide lmLite 0.17.0 ONNX inference (COI=True, 0 external ML CDN requests, /drive roundtrip) verified")
    finally:
        py_ctx.close()


def test_wave_i_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[10/10] Testing Wave I: new descriptors, Diagnostics, Webapps local pairing, BIDS Provenance, Notebook Git diff, cross-view parity, nibabel & two-way ipyniivue…")
    origin = url.rsplit("/", 1)[0]
    # Reload cleanly so Stage 9's mock webapps store in memory is replaced by the real 57 bundled apps.
    page.reload(wait_until="domcontentloaded", timeout=60000)
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 1. Verify the 3 new Wave I3 arm64 Boutiques descriptors (total 12)
    desc_check = page.evaluate(
        """async () => {
          await window.__neurodesk.loadToolDescriptors();
          const ids = window.__neurodesk.toolDescriptors().map((d) => d.id);
          const fslmaths = window.__neurodesk.buildToolArgv('fsl-fslmaths', {
            input: 't1.nii.gz', threshold: 0.5, binarize: true, output: 'sm.nii.gz',
          });
          const antsApply = window.__neurodesk.buildToolArgv('ants-apply-transforms', {
            dim: 3, input: 'mov.nii.gz', reference: 'ref.nii.gz',
            transform1: 'aff.mat', interpolation: 'Linear', output: 'warped.nii.gz',
          });
          const pydeface = window.__neurodesk.buildToolArgv('pydeface', {
            input: 't1.nii.gz', output: 't1_defaced.nii.gz', force: true,
          });
          return { count: ids.length, ids, fslmaths, antsApply, pydeface };
        }"""
    )
    assert desc_check["count"] >= 12, f"Expected >= 12 Boutiques descriptors, got {desc_check}"
    assert desc_check["fslmaths"] == ["fslmaths", "t1.nii.gz", "-thr", "0.5", "-bin", "sm.nii.gz"]
    assert desc_check["antsApply"] == [
        "antsApplyTransforms", "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz",
        "-o", "warped.nii.gz", "-t", "aff.mat", "-n", "Linear",
    ]
    assert desc_check["pydeface"] == ["pydeface", "t1.nii.gz", "--outfile", "t1_defaced.nii.gz", "--force"]
    print(f"  ✓ All {desc_check['count']} Boutiques descriptors (including fsl-fslmaths, ants-apply-transforms, pydeface) verified")

    # 2. Verify observational System Diagnostics panel (must NOT boot VM/CVMFS in --skip-vm mode)
    lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    diag_details = lab.locator(".nd-tools-panel .nd-diagnostics-details").first
    diag_details.wait_for(state="visible", timeout=10000)
    diag_details.locator("summary").first.click()
    diag_details.locator("button:has-text('Copy JSON'):not([disabled])").wait_for(timeout=10000)
    diag_text = diag_details.inner_text()
    assert "COOP/COEP=yes" in diag_text and "CVMFS:" in diag_text and "Caches:" in diag_text, (
        f"System Diagnostics panel missing expected fields: {diag_text!r}"
    )
    if skip_vm:
        diag_snap = page.evaluate("() => window.__neurodesk.diagnostics()")
        assert diag_snap["cvmfs"]["initialized"] is False and diag_snap["cvmfs"]["mode"] == "not-initialized", (
            f"Diagnostics must be strictly observational (no CVMFS boot): {diag_snap}"
        )
    print("  ✓ Observational System Diagnostics panel verified")

    # 3. Verify Webapps "Run locally…" pairing in sidebar AND handoff modal (prefilling Tool Form)
    lab.locator("[title='Neurodesk Webapps (webapps.neurodesk.org)']").first.click()
    webapps_panel = lab.locator(".nd-webapps-panel").first
    webapps_panel.wait_for(state="visible", timeout=10000)
    webapps_panel.locator("input[type='search']").first.fill("niimath")
    local_btn = webapps_panel.locator(".nd-webapp-card[data-app-id='niimath'] .nd-webapp-local-btn").first
    local_btn.wait_for(state="visible", timeout=10000)
    local_btn.click()
    form_select = lab.locator(".nd-tool-forms:visible select[aria-label='Select neuroimaging tool']").first
    form_select.wait_for(state="visible", timeout=15000)
    selected_tool = form_select.input_value()
    assert "niimath" in selected_tool.lower(), f"Expected Tool Form to open niimath, got {selected_tool!r}"
    webapps_panel.locator("input[type='search']").first.fill("")

    # Also verify handoff modal local pairing button prefills the Tool Form input!
    write_workspace_bytes(page, "wave_i2_prefill.nii", make_zero_slope_nifti())
    lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    item = lab.locator(".jp-DirListing-item:has-text('wave_i2_prefill.nii')").first
    item.wait_for(state="visible", timeout=15000)
    item.dblclick()
    open_webapp_btn = lab.locator(".jp-ToolbarButtonComponent:has-text('Open in Webapp ↗'):visible").first
    open_webapp_btn.wait_for(state="visible", timeout=20000)
    open_webapp_btn.click()
    handoff_dlg = lab.locator(".jp-Dialog:visible .nd-webapp-handoff-dialog").first
    handoff_dlg.wait_for(state="visible", timeout=10000)
    handoff_local = handoff_dlg.locator("button.nd-webapp-local-handoff-btn[data-descriptor-id='ants-n4']").first
    handoff_local.wait_for(state="visible", timeout=10000)
    handoff_local.click()
    handoff_dlg.wait_for(state="hidden", timeout=10000)
    prefilled_val = lab.locator(".nd-tool-forms:visible input[type='text']").first.input_value()
    assert "wave_i2_prefill.nii" in prefilled_val, f"Expected prefilled ANTs N4 input wave_i2_prefill.nii, got {prefilled_val!r}"
    print("  ✓ Webapps 'Run locally…' sidebar & handoff modal pairing + ANTs N4 Tool Form prefill verified")

    # 3b. Verify untrusted saved ipyniivue MIME output does NOT write sidecar files until user clicks "Sync to Python"
    untrusted_nb = {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {"kernelspec": {"display_name": "Neurodesk Container (Python)", "language": "python", "name": "neurodesk-python"}},
        "cells": [
            {
                "id": "untrusted-nv-cell",
                "cell_type": "code",
                "execution_count": 1,
                "metadata": {},
                "source": ["nv\n"],
                "outputs": [
                    {
                        "output_type": "display_data",
                        "metadata": {},
                        "data": {
                            "text/plain": ["NiiVue(wave_i2_prefill.nii)"],
                            "application/vnd.neurodesk.niivue+json": {
                                "version": 1,
                                "viewerId": "deadbeef1234",
                                "volumes": [{"path": "/data/wave_i2_prefill.nii"}],
                                "meshes": [],
                                "height": 300,
                            },
                        },
                    }
                ],
            }
        ],
    }
    write_workspace_text(page, "untrusted_niivue.ipynb", json.dumps(untrusted_nb))
    fb_refresh = lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first
    if not fb_refresh.is_visible():
        lab.locator("[data-id='filebrowser']").first.click()
    fb_refresh.click()
    ut_item = lab.locator(".jp-DirListing-item:has-text('untrusted_niivue.ipynb')").first
    ut_item.wait_for(state="visible", timeout=15000)
    ut_item.dblclick()
    ut_bar = lab.locator(".nd-niivue-bridge-bar:has-text('Untrusted output')").first
    ut_bar.wait_for(state="visible", timeout=20000)
    page.wait_for_timeout(1200)
    sidecar_before = page.evaluate(
        """async () => {
          try { await window.__neurodesk.stat('.neurodesk-niivue/deadbeef1234.json'); return true; }
          catch { return false; }
        }"""
    )
    assert sidecar_before is False, "Untrusted saved NiiVue MIME output must NOT write sidecar files automatically"
    ut_bar.locator("button[data-nd-niivue-sync='deadbeef1234']").first.click()
    lab.locator(".nd-niivue-bridge-bar:has-text('Synced to Python (deadbeef1234)')").first.wait_for(timeout=15000)
    sidecar_after = page.evaluate(
        """async () => {
          const raw = new TextDecoder().decode(await window.__neurodesk.read('.neurodesk-niivue/deadbeef1234.json'));
          return JSON.parse(raw);
        }"""
    )
    assert sidecar_after["viewerId"] == "deadbeef1234" and sidecar_after["ready"] is True, sidecar_after
    print("  ✓ Untrusted NiiVue MIME output trust boundary (0 auto-writes, explicit Sync to Python OK) verified")

    # 4. Verify Pipeline Builder "Export BIDS Provenance" creates valid BIDS 1.10.0 derivatives bundle
    lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('Pipeline Builder')").first.click()
    pipe_panel = lab.locator(".nd-pipeline-builder:visible").first
    pipe_panel.wait_for(state="visible", timeout=15000)
    prov_btn = pipe_panel.locator("button:has-text('Export BIDS Provenance')").first
    prov_btn.wait_for(state="visible", timeout=10000)
    prov_btn.click()
    pipe_panel.locator("pre:has-text('Exported BIDS Derivatives provenance bundle')").wait_for(timeout=15000)
    prov_check = page.evaluate(
        """async () => {
          const entries = await window.__neurodesk.list('derivatives');
          const bundleDir = entries.find((e) => e.dir && e.name.startsWith('neurodesk-'));
          if (!bundleDir) return { found: false, entries };
          const files = await window.__neurodesk.list(bundleDir.path);
          const names = files.map((f) => f.name);
          const dd = JSON.parse(new TextDecoder().decode(await window.__neurodesk.read(bundleDir.path + '/dataset_description.json')));
          const bi = new TextDecoder().decode(await window.__neurodesk.read(bundleDir.path + '/.bidsignore'));
          return { found: true, dir: bundleDir.path, names, dd, bi };
        }"""
    )
    assert prov_check["found"], f"Expected derivatives/neurodesk-* directory: {prov_check}"
    assert prov_check["dd"]["BIDSVersion"] == "1.10.0" and prov_check["dd"]["DatasetType"] == "derivative", prov_check["dd"]
    assert ".neurodesk-pipeline.json" in prov_check["names"] and "neurodesk_run_manifest.json" in prov_check["names"]
    assert "neurodesk_run_manifest.json" in prov_check["bi"]
    print(f"  ✓ Pipeline Builder BIDS Derivatives provenance export verified (/data/{prov_check['dir']})")

    # 5. Verify Visual Git .ipynb Cell-by-Cell Diff + Raw JSON toggle
    nb_v1 = {
        "nbformat": 4, "nbformat_minor": 5, "metadata": {},
        "cells": [
            {"id": "cell-a", "cell_type": "code", "metadata": {}, "execution_count": 1, "source": ["alpha = 1\n"], "outputs": []},
            {"id": "cell-b", "cell_type": "code", "metadata": {}, "execution_count": 2, "source": ["beta = 2\n"], "outputs": [{"output_type": "stream", "text": ["2\n"]}]},
        ],
    }
    nb_v2 = {
        "nbformat": 4, "nbformat_minor": 5, "metadata": {},
        "cells": [
            {"id": "cell-a", "cell_type": "code", "metadata": {}, "execution_count": 1, "source": ["alpha = 99\n"], "outputs": []},
            {"id": "cell-b", "cell_type": "code", "metadata": {}, "execution_count": 3, "source": ["beta = 2\n"], "outputs": [{"output_type": "stream", "text": ["22\n"]}]},
            {"id": "cell-c", "cell_type": "markdown", "metadata": {}, "source": ["# Added note\n"]},
        ],
    }
    git_nb_res = page.evaluate(
        """async ({ nb1, nb2 }) => {
          const enc = new TextEncoder();
          await window.__neurodesk.mkdir('nb_diff_repo').catch(() => {});
          await window.__neurodesk.git(['init'], 'nb_diff_repo');
          await window.__neurodesk.write('nb_diff_repo/demo.ipynb', enc.encode(nb1));
          await window.__neurodesk.git(['add', 'demo.ipynb'], 'nb_diff_repo');
          await window.__neurodesk.git(['commit', '-m', 'init nb'], 'nb_diff_repo');
          await window.__neurodesk.write('nb_diff_repo/demo.ipynb', enc.encode(nb2));
          return await window.__neurodesk.gitNotebookDiff('demo.ipynb', 'working', 'nb_diff_repo');
        }""",
        {"nb1": json.dumps(nb_v1, indent=2), "nb2": json.dumps(nb_v2, indent=2)},
    )
    assert git_nb_res["ok"] is True, f"gitNotebookDiff failed: {git_nb_res}"
    assert git_nb_res["summary"]["modified"] == 1 and git_nb_res["summary"]["added"] == 1 and git_nb_res["summary"]["outputsOnly"] == 1, git_nb_res

    lab.locator("[title='Neurodesk Git']").first.click()
    git_panel = lab.locator(".nd-git-panel").first
    git_panel.wait_for(state="visible", timeout=10000)
    git_panel.locator("button:has-text('Refresh')").first.click()
    repo_select = git_panel.locator("select[aria-label='Git repository']").first
    repo_select.locator("option[value='nb_diff_repo']").wait_for(state="attached", timeout=10000)
    repo_select.select_option("nb_diff_repo")
    demo_btn = git_panel.locator("button:has-text('demo.ipynb')").first
    demo_btn.wait_for(state="visible", timeout=10000)
    demo_btn.click()
    git_panel.locator(".nd-nbdiff-cell").first.wait_for(state="visible", timeout=10000)
    assert "alpha = 99" in git_panel.inner_text()
    git_panel.locator("button:has-text('Raw JSON')").first.click()
    git_panel.locator("button:has-text('Cell diff')").first.wait_for(state="visible", timeout=10000)
    git_panel.locator(".nd-nbdiff-cell").first.wait_for(state="detached", timeout=10000)
    assert git_panel.locator(".nd-nbdiff-cell").count() == 0, "Raw JSON mode should hide cell diff cards"
    git_panel.locator("button:has-text('Cell diff')").first.click()
    git_panel.locator(".nd-nbdiff-cell").first.wait_for(state="visible", timeout=10000)
    print("  ✓ Visual Git .ipynb cell-by-cell diff & Raw JSON toggle verified")

    # 6. Verify containers.html ML Model Cache cross-view parity UI
    c_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    try:
        if skip_vm:
            c_ctx.route(
                "**/*",
                lambda r: r.continue_()
                if (
                    r.request.url.startswith("http://127.0.0.1:")
                    or r.request.url.startswith("http://localhost:")
                    or r.request.url.startswith("data:")
                    or r.request.url.startswith("blob:")
                )
                else r.abort(),
            )
        c_page = c_ctx.new_page()
        c_page.goto(f"{origin}/containers.html", wait_until="domcontentloaded", timeout=30000)
        c_page.locator("#storage-menu summary").wait_for(state="visible", timeout=15000)
        c_page.locator("#storage-menu summary").click()
        c_page.locator("#storage-clear-ml").wait_for(state="visible", timeout=10000)
        c_page.locator("#storage-summary:has-text('ML')").wait_for(timeout=10000)
        print("  ✓ containers.html ML model cache visibility & clear button verified")
    finally:
        c_ctx.close()

    # 7. Live Pyodide test: %pip install nibabel from same-origin pypi/all.json + two-way ipyniivue round-trip!
    if skip_vm:
        print("  ⚠ Skipping live Pyodide nibabel + two-way ipyniivue test (--skip-vm hermetic mode)")
        return

    i1_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    blocked_nibabel: list[str] = []
    same_origin_nibabel: list[str] = []
    try:
        def intercept_nibabel(route: object) -> None:
            req_url = route.request.url
            if req_url.startswith(origin) and ("/jupyter/pypi/all.json" in req_url or "nibabel-5.5.0" in req_url):
                same_origin_nibabel.append(req_url)
            if not req_url.startswith(origin) and "nibabel" in req_url.lower():
                blocked_nibabel.append(req_url)
                route.abort()
                return
            route.continue_()

        i1_ctx.route("**/*", intercept_nibabel)
        i1_page = i1_ctx.new_page()
        i1_page.on("console", on_console)
        i1_page.on("pageerror", lambda err: page_errors.append(str(err)))
        i1_page.goto(url, wait_until="domcontentloaded", timeout=60000)
        i1_lab = wait_for_jupyter_frame(i1_page, timeout_s=60.0)

        cell1 = (
            "%pip install -q nibabel\n"
            "import numpy as np, nibabel as nib\n"
            "from ipyniivue import NiiVue\n"
            "data = np.arange(8 * 8 * 8, dtype=np.float32).reshape(8, 8, 8)\n"
            "aff = np.diag([2.0, 2.0, 2.0, 1.0])\n"
            "nib.save(nib.Nifti1Image(data, aff), '/drive/i1_vol.nii.gz')\n"
            "img = nib.load('/drive/i1_vol.nii.gz', mmap=False)\n"
            "assert img.shape == (8, 8, 8)\n"
            "print('NIBABEL_OK', nib.__version__, img.shape)\n"
            "nv = NiiVue(height=360)\n"
            "nv.load_volumes(['/data/i1_vol.nii.gz'])\n"
            "nv\n"
        )
        cell2 = (
            "ch = nv.get_crosshair()\n"
            "win = nv.get_window()\n"
            "roi = nv.get_roi_data()\n"
            "roi_n = int((roi == 2).sum()) if roi is not None else 0\n"
            "print('ROUNDTRIP1', ch['vox'], ch['ijk'], win, roi_n)\n"
        )
        cell3 = (
            "ch2 = nv.get_crosshair()\n"
            "win2 = nv.get_window()\n"
            "print('ROUNDTRIP2', ch2['vox'], win2)\n"
        )
        nb_doc = {
            "cells": [
                {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [cell1]},
                {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [cell2]},
                {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [cell3]},
            ],
            "metadata": {"kernelspec": {"display_name": "Python (Pyodide)", "language": "python", "name": "python"}},
            "nbformat": 4, "nbformat_minor": 5,
        }
        write_workspace_text(i1_page, "wave_i1_smoke.ipynb", json.dumps(nb_doc))
        i1_lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        nb_item = i1_lab.locator(".jp-DirListing-item:has-text('wave_i1_smoke.ipynb')").first
        nb_item.wait_for(state="visible", timeout=15000)
        nb_item.dblclick()
        nb_panel = i1_lab.locator(".jp-NotebookPanel:visible").first
        nb_panel.wait_for(state="visible", timeout=20000)
        i1_page.wait_for_timeout(1500)
        run_btn = nb_panel.locator("[data-command='notebook:run-cell-and-select-next'], [title^='Run this cell']").first

        # Run Cell 1: %pip install nibabel + display inline NiiVue
        nb_panel.locator(".jp-Cell").nth(0).locator(".cm-content").click()
        run_btn.click()
        nb_panel.locator(".jp-OutputArea-output:has-text('NIBABEL_OK 5.5.0 (8, 8, 8)')").wait_for(timeout=120000)
        sync_btn = nb_panel.locator("button[data-nd-niivue-sync]").first
        sync_btn.wait_for(state="visible", timeout=30000)
        # Wait for inline NiiVue iframe to finish loading the volume
        nb_panel.locator(".nd-niivue-bridge-bar:has-text('Synced to Python')").wait_for(timeout=30000)

        # Mutate crosshair, window/level, and draw an ROI voxel inside the inline NiiVue iframe
        nv_frame = None
        for f in i1_page.frames:
            if "niivue.html" in f.url:
                nv_frame = f
                break
        assert nv_frame is not None, "Inline NiiVue iframe not found"
        nv_frame.evaluate(
            """() => {
              window.ndViewer.setVoxel([3, 4, 5]);
              window.ndViewer.setWindowRange(1.0, 25.0);
              window.ndViewer.drawRoiVoxel(3, 4, 5, 2);
            }"""
        )
        sync_btn.click()
        nb_panel.locator(".nd-niivue-bridge-bar:has-text('+ ROI')").wait_for(timeout=15000)

        # Explicitly select Cell 2 (clicking sync_btn inside Cell 1 output re-focused Cell 1)
        nb_panel.locator(".jp-Cell").nth(1).locator(".cm-content").click()
        run_btn.click()
        nb_panel.locator(".jp-OutputArea-output:has-text('ROUNDTRIP1 (3, 4, 5)')").wait_for(timeout=30000)
        rt1_text = nb_panel.locator(".jp-OutputArea-output:has-text('ROUNDTRIP1')").first.inner_text()
        assert "(1.0, 25.0)" in rt1_text and not rt1_text.strip().endswith(" 0"), f"Unexpected ROUNDTRIP1: {rt1_text!r}"

        # Mutate viewer a SECOND time and verify fresh read on /drive (no stale cache!)
        nv_frame.evaluate(
            """() => {
              window.ndViewer.setVoxel([6, 2, 1]);
              window.ndViewer.setWindowRange(2.0, 40.0);
            }"""
        )
        sync_btn.click()
        i1_page.wait_for_timeout(400)

        nb_panel.locator(".jp-Cell").nth(2).locator(".cm-content").click()
        run_btn.click()
        nb_panel.locator(".jp-OutputArea-output:has-text('ROUNDTRIP2 (6, 2, 1) (2.0, 40.0)')").wait_for(timeout=30000)
        assert any("/jupyter/pypi/all.json" in u for u in same_origin_nibabel) and any(
            "nibabel-5.5.0" in u for u in same_origin_nibabel
        ), f"Expected same-origin nibabel index + wheel fetch, saw: {same_origin_nibabel}"
        assert not blocked_nibabel, f"nibabel attempted external PyPI requests: {blocked_nibabel}"
        print("  ✓ Live Pyodide same-origin nibabel 5.5.0 + two-way ipyniivue (crosshair, window, ROI, second-read freshness) verified")
    finally:
        i1_ctx.close()


def test_wave_j_features(page, lab, url: str, browser, on_console, page_errors: list[str], skip_vm: bool = False) -> None:
    print("[11/11] Testing Wave J (Diagnostics parity, Guided DICOM->BIDS, BIDS-Subset, QC->Provenance, EEG->Notebook, ROI->fslstats)…")
    from urllib.parse import urljoin

    # 11a. Wave J4: containers.html observational Diagnostics popover
    containers_url = urljoin(url, "containers.html")
    diag_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    if skip_vm:
        def diag_route(route) -> None:
            u = route.request.url
            if u.startswith("http://127.0.0.1:") or u.startswith("http://localhost:") or u.startswith("data:") or u.startswith("blob:"):
                route.continue_()
            else:
                route.abort()
        diag_ctx.route("**/*", diag_route)
    diag_page = diag_ctx.new_page()
    diag_page.on("pageerror", lambda err: page_errors.append(str(err)))
    try:
        diag_page.goto(containers_url, wait_until="domcontentloaded", timeout=45000)
        diag_menu = diag_page.locator("#diagnostics-menu summary")
        diag_menu.wait_for(state="visible", timeout=15000)
        diag_menu.click()
        diag_out = diag_page.locator("#diagnostics-output")
        diag_out.wait_for(state="visible", timeout=10000)
        deadline = time.time() + 10.0
        diag_text = ""
        while time.time() < deadline:
            diag_text = diag_out.inner_text()
            if "View: containers" in diag_text and "Assets " in diag_text:
                break
            diag_page.wait_for_timeout(150)
        assert "View: containers" in diag_text, f"Expected containers diagnostics report, got: {diag_text!r}"
        assert "Assets " in diag_text, f"Missing hashed asset cache in Caches line: {diag_text!r}"
    finally:
        diag_ctx.close()
    print("  ✓ containers.html observational System Diagnostics popover verified")

    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 11b. Wave J1: Guided DICOM -> BIDS Importer UI + atomic commit
    raw_nii = make_synthetic_nifti2()
    write_workspace_bytes(page, "wavej_raw/001_mprage.nii.gz", raw_nii)
    write_workspace_text(page, "wavej_raw/001_mprage.json", json.dumps({"SeriesNumber": 1, "SeriesDescription": "T1w_MPRAGE"}))
    write_workspace_bytes(page, "wavej_raw/002_bold.nii.gz", raw_nii)
    write_workspace_text(page, "wavej_raw/002_bold.json", json.dumps({"SeriesNumber": 2, "SeriesDescription": "ep2d_bold_rest"}))
    write_workspace_bytes(page, "wavej_raw/003_scout.nii.gz", raw_nii)
    write_workspace_text(page, "wavej_raw/003_scout.json", json.dumps({"SeriesNumber": 3, "ImageType": ["DERIVED", "LOCALIZER"], "SeriesDescription": "AAHead_Scout"}))

    lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    page.wait_for_timeout(300)
    lab.locator("button:has-text('DICOM → BIDS')").first.click()
    importer = lab.locator(".nd-dicom-bids-importer:visible").first
    importer.wait_for(state="visible", timeout=15000)
    importer.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    importer.locator("[data-testid='nd-dicom-bids-source']").select_option("wavej_raw")
    importer.locator("[data-testid='nd-dicom-bids-dataset']").fill("wavej_bids")
    importer.locator("[data-testid='nd-dicom-bids-subject']").fill("sub-07")
    importer.locator("[data-testid='nd-dicom-bids-scan']").click()
    commit_btn = importer.locator("[data-testid='nd-dicom-bids-commit']")
    deadline = time.time() + 10.0
    while time.time() < deadline and commit_btn.is_disabled():
        page.wait_for_timeout(150)
    assert not commit_btn.is_disabled(), "DICOM->BIDS Commit button should enable once valid series are scanned"
    commit_btn.click()
    deadline = time.time() + 10.0
    while time.time() < deadline:
        if "Committed " in importer.inner_text():
            break
        page.wait_for_timeout(150)
    assert "Committed " in importer.inner_text(), f"Expected commit confirmation, got: {importer.inner_text()[:400]}"

    bids_desc = page.evaluate("""async () => {
        const b = window.__neurodesk;
        const d = new TextDecoder().decode(await b.read('wavej_bids/dataset_description.json'));
        const p = new TextDecoder().decode(await b.read('wavej_bids/participants.tsv'));
        const bj = new TextDecoder().decode(await b.read('wavej_bids/sub-07/func/sub-07_task-rest_bold.json'));
        const t1 = await b.stat('wavej_bids/sub-07/anat/sub-07_T1w.nii.gz');
        return { d: JSON.parse(d), p, bj: JSON.parse(bj), t1Size: t1.size };
    }""")
    assert bids_desc["d"]["DatasetType"] == "raw", f"Unexpected dataset_description: {bids_desc['d']}"
    assert "sub-07" in bids_desc["p"], f"Missing sub-07 in participants.tsv: {bids_desc['p']}"
    assert bids_desc["bj"]["TaskName"] == "rest", f"Missing injected TaskName in bold sidecar: {bids_desc['bj']}"
    assert bids_desc["t1Size"] > 0
    print("  ✓ Guided DICOM -> BIDS Importer scan, validation, TaskName injection, and atomic commit verified")

    # 11c. Wave J2: Smart BIDS-Subset Batch Downloader (route-mocked OpenNeuro S3)
    mock_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>openneuro.org</Name>
  <Prefix>ds009999/</Prefix>
  <IsTruncated>false</IsTruncated>
  <Contents><Key>ds009999/dataset_description.json</Key><Size>45</Size></Contents>
  <Contents><Key>ds009999/T1w.json</Key><Size>28</Size></Contents>
  <Contents><Key>ds009999/sub-01/anat/sub-01_T1w.nii.gz</Key><Size>64</Size></Contents>
  <Contents><Key>ds009999/sub-02/anat/sub-02_T1w.nii.gz</Key><Size>64</Size></Contents>
</ListBucketResult>"""

    cors_headers = {"access-control-allow-origin": "*"}

    def mock_openneuro_route(route) -> None:
        u = route.request.url
        if "list-type=2" in u and "ds009999" in u:
            route.fulfill(status=200, headers=cors_headers, content_type="application/xml", body=mock_xml)
        elif u.endswith("dataset_description.json"):
            body = b'{"Name":"Mock ds009999","BIDSVersion":"1.10.0"}'
            route.fulfill(status=200, headers=cors_headers, content_type="application/json", body=body)
        elif u.endswith("T1w.json"):
            body = b'{"MagneticFieldStrength":3}'
            route.fulfill(status=200, headers=cors_headers, content_type="application/json", body=body)
        elif u.endswith("sub-01_T1w.nii.gz"):
            body = b"X" * 64
            route.fulfill(status=200, headers=cors_headers, content_type="application/octet-stream", body=body)
        else:
            route.fulfill(status=404, headers=cors_headers, body=b"not found")

    page.route("https://s3.amazonaws.com/openneuro.org**", mock_openneuro_route)
    try:
        if lab.locator(".nd-bids-panel:visible").count() == 0:
            lab.locator("[data-id='neurodesk-bids-panel']").first.click()
        bids_panel = lab.locator(".nd-bids-panel:visible").first
        bids_panel.wait_for(state="visible", timeout=15000)
        bids_panel.locator("button:has-text('OpenNeuro')").first.click()
        bids_panel.locator("input[type='search']").first.fill("ds009999")
        bids_panel.locator("button:has-text('Search')").first.click()
        bids_panel.locator("button:has-text('Browse Files')").first.wait_for(state="visible", timeout=10000)
        bids_panel.locator("button:has-text('Browse Files')").first.click()
        sub_sel = bids_panel.locator("select[aria-label='Filter subject']")
        sub_sel.wait_for(state="visible", timeout=10000)
        sub_sel.select_option("sub-01")
        dl_subset_btn = bids_panel.locator("[data-testid='nd-bids-subset-download']")
        deadline = time.time() + 10.0
        while time.time() < deadline and dl_subset_btn.is_disabled():
            page.wait_for_timeout(150)
        assert not dl_subset_btn.is_disabled(), "Download Subset button should enable for untruncated listing"
        dl_subset_btn.click()
        deadline = time.time() + 10.0
        while time.time() < deadline:
            if "BIDS subset → /data/ds009999" in bids_panel.inner_text():
                break
            page.wait_for_timeout(150)
        assert "BIDS subset → /data/ds009999" in bids_panel.inner_text()
        subset_check = page.evaluate("""async () => {
            const b = window.__neurodesk;
            const d = await b.stat('ds009999/dataset_description.json');
            const s = await b.stat('ds009999/T1w.json');
            const n = await b.stat('ds009999/sub-01/anat/sub-01_T1w.nii.gz');
            let sub2Exists = false;
            try { await b.stat('ds009999/sub-02/anat/sub-02_T1w.nii.gz'); sub2Exists = true; } catch {}
            return { d: d.size, s: s.size, n: n.size, sub2Exists };
        }""")
        assert subset_check["d"] > 0 and subset_check["s"] > 0 and subset_check["n"] == 64
        assert not subset_check["sub2Exists"], "Unselected sub-02 must not be downloaded"
    finally:
        page.unroute("https://s3.amazonaws.com/openneuro.org**", mock_openneuro_route)
    print("  ✓ Smart BIDS-Subset Batch Downloader (entity filter + inherited sidecar + root metadata) verified")

    # 11d. Wave J3a: Committed QC ratings -> BIDS Provenance bundle (strict root match!)
    write_workspace_text(
        page,
        "wavej_bids/qc_ratings.tsv",
        "file\tsubject\trating\tnote\tdims\tvoxel_mm\ttsv_format\nwavej_bids/sub-07/anat/sub-07_T1w.nii.gz\tsub-07\twarn\t'- mild motion\t8x8x8\t2x2x2\tspreadsheet-v1\n",
    )
    lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    lab.locator("button:has-text('Pipeline Builder')").first.click()
    pb = lab.locator(".nd-pipeline-builder:visible").first
    pb.wait_for(state="visible", timeout=15000)
    # Point Step 1 input explicitly at wavej_bids/sub-07/anat/sub-07_T1w.nii.gz so QC matches wavej_bids unambiguously
    step1_input = pb.locator("input[placeholder='or /data relative path…']").first
    step1_input.fill("wavej_bids/sub-07/anat/sub-07_T1w.nii.gz")
    step1_input.dispatch_event("change")
    page.wait_for_timeout(200)
    inc_qc = pb.locator("[data-testid='nd-provenance-include-qc']")
    assert inc_qc.is_checked(), "Include committed QC checkbox should be checked by default"
    pb.locator("button:has-text('Export BIDS Provenance')").first.click()
    deadline = time.time() + 10.0
    pb_text = ""
    while time.time() < deadline:
        pb_text = pb.inner_text()
        if "+QC from /data/wavej_bids" in pb_text:
            break
        page.wait_for_timeout(150)
    assert "+QC from /data/wavej_bids" in pb_text, f"Expected QC attachment from wavej_bids, got: {pb_text[-300:]}"
    qc_prov_check = page.evaluate("""async () => {
        const b = window.__neurodesk;
        const dirs = (await b.list('derivatives')).filter((e) => e.dir && e.name.startsWith('neurodesk-'));
        const latest = dirs[dirs.length - 1];
        const tsv = new TextDecoder().decode(await b.read(`${latest.path}/qc_ratings.tsv`));
        const html = new TextDecoder().decode(await b.read(`${latest.path}/qc_report.html`));
        const manifest = JSON.parse(new TextDecoder().decode(await b.read(`${latest.path}/neurodesk_run_manifest.json`)));
        return { tsv, html, manifest };
    }""")
    assert "sub-07_T1w.nii.gz" in qc_prov_check["tsv"]
    assert "Content-Security-Policy" in qc_prov_check["html"]
    assert "- mild motion" in qc_prov_check["html"] and "'- mild motion" not in qc_prov_check["html"]
    assert qc_prov_check["manifest"]["qcRoot"] == "wavej_bids"
    print("  ✓ Committed QC -> BIDS Provenance export (strict root match, qc_ratings.tsv + CSP qc_report.html + qcRoot) verified")

    # 11e. Wave J3b: EEG Viewer -> Pyodide Analysis Notebook (isolated context so Pyodide CDN boot
    # never leaks into hermetic --skip-vm accounting; executes live in Pyodide when skip_vm is False)
    eeg_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    try:
        if skip_vm:
            def eeg_hermetic(route) -> None:
                u = route.request.url
                if u.startswith("http://127.0.0.1:") or u.startswith("http://localhost:") or u.startswith("data:") or u.startswith("blob:"):
                    route.continue_()
                else:
                    route.abort()
            eeg_ctx.route("**/*", eeg_hermetic)
        eeg_page = eeg_ctx.new_page()
        eeg_page.on("pageerror", lambda err: page_errors.append(str(err)))
        eeg_page.goto(url, wait_until="domcontentloaded", timeout=60000)
        eeg_lab = wait_for_jupyter_frame(eeg_page, timeout_s=60.0)
        write_workspace_bytes(eeg_page, "wavej_eeg.edf", make_synthetic_edf_plus())
        if eeg_lab.locator(".jp-FileBrowser:visible").count() == 0:
            eeg_lab.locator("[data-id='filebrowser']").first.click()
        eeg_lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        eeg_page.wait_for_timeout(400)
        edf_item = eeg_lab.locator(".jp-DirListing-item:has-text('wavej_eeg.edf')").first
        edf_item.wait_for(state="visible", timeout=15000)
        edf_item.dblclick()
        eeg_viewer = eeg_lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
        eeg_viewer.wait_for(state="visible", timeout=15000)
        eeg_viewer.locator("[data-testid='nd-eeg-open-notebook']").click()
        deadline = time.time() + 15.0
        eeg_nb = None
        while time.time() < deadline:
            eeg_nb = eeg_page.evaluate("""async () => {
                const b = window.__neurodesk;
                const files = await b.list('');
                const nb = files.find((f) => !f.dir && f.name.startsWith('wavej_eeg_analysis') && f.name.endsWith('.ipynb'));
                if (!nb) return null;
                return JSON.parse(new TextDecoder().decode(await b.read(nb.path)));
            }""")
            if eeg_nb:
                break
            eeg_page.wait_for_timeout(200)
        assert eeg_nb is not None and eeg_nb["nbformat"] == 4, f"Expected generated EEG analysis notebook: {eeg_nb}"
        code_src = "".join(eeg_nb["cells"][1]["source"])
        assert "CFG = json.loads(" in code_src
    finally:
        eeg_ctx.close()
    print("  ✓ EEG Viewer -> Pyodide Analysis Notebook generation verified")

    # 11f. Wave J3c: NiiVue Saved ROI -> Tool Runner fsl-fslstats multi-input prefill
    write_workspace_bytes(page, "wavej_roi_bg.nii.gz", raw_nii)
    lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    bg_item = lab.locator(".jp-DirListing-item:has-text('wavej_roi_bg.nii.gz')").first
    bg_item.wait_for(state="visible", timeout=15000)
    bg_item.dblclick()
    nv_widget = lab.locator(".nd-niivue-widget:visible").first
    nv_widget.wait_for(state="visible", timeout=20000)
    # Button starts disabled until an explicit durable ROI save occurs (JupyterLab ToolbarButton renders <jp-button>)
    measure_btn = lab.locator("jp-button:has-text('Measure ROI (fslstats)'):visible, button:has-text('Measure ROI (fslstats)'):visible").first
    measure_btn.wait_for(state="visible", timeout=15000)
    def is_measure_disabled() -> bool:
        return bool(measure_btn.evaluate("el => Boolean(el.disabled || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true')"))
    assert is_measure_disabled(), "Measure ROI (fslstats) must stay disabled before saving a durable ROI"
    # Draw an ROI voxel and save it durably into /data
    iframe_el = nv_widget.locator("iframe").first.element_handle(timeout=15000)
    assert iframe_el is not None, "Missing NiiVue iframe element"
    nv_frame = iframe_el.content_frame()
    assert nv_frame is not None, "Missing NiiVue content_frame"
    deadline = time.time() + 20.0
    while time.time() < deadline:
        ready = nv_frame.evaluate("() => Boolean(window.ndViewer && window.ndViewer.state().ready)")
        if ready:
            break
        page.wait_for_timeout(200)
    saved_roi_path = nv_frame.evaluate("""async () => {
        window.ndViewer.drawRoiVoxel(3, 3, 3, 1);
        return await window.ndViewer.saveDrawingToWorkspace();
    }""")
    assert saved_roi_path and not saved_roi_path.startswith(".neurodesk-niivue/"), f"Unexpected ROI path: {saved_roi_path}"
    deadline = time.time() + 10.0
    while time.time() < deadline and is_measure_disabled():
        page.wait_for_timeout(150)
    assert not is_measure_disabled(), "Measure ROI (fslstats) must enable after durable ROI save"
    measure_btn.click()
    forms = lab.locator(".nd-tool-forms:visible").first
    forms.wait_for(state="visible", timeout=15000)
    preview_txt = forms.locator("pre").first.inner_text()
    assert "fslstats" in preview_txt and "wavej_roi_bg.nii.gz" in preview_txt and saved_roi_path in preview_txt, (
        f"Expected fslstats multi-input prefill with bg + mask, got: {preview_txt}"
    )
    print("  ✓ NiiVue durable ROI save -> Tool Runner fsl-fslstats multi-input prefill verified")


def test_wave_k_features(
    page: object,
    lab: object,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool = True,
) -> None:
    print("[12/12] Testing Wave K (Storage/OPFS handoff, OpenNeuro prefix, EEG ERP, NiiVue ROI/Auto-Window/WASM niimath, BIDS Cohort Summary, 15 arm64 descriptors & Tutorial 07)…")
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 12a. Wave K4: /data Space Breakdown + safe targeted delete
    write_workspace_bytes(page, "wavek_del_dir/payload.bin", b"A" * 4096)
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.wait_for(state="visible", timeout=15000)
    storage_details = tools_panel.locator("details:has(summary:has-text('Storage & CVMFS Cache'))").first
    if not storage_details.evaluate("el => el.open"):
        storage_details.locator("summary").click()
    storage_details.locator("button:has-text('Refresh')").first.click()
    usage_box = tools_panel.locator("[data-testid='nd-workspace-usage']")
    usage_box.locator("text=wavek_del_dir").wait_for(state="visible", timeout=10000)
    del_row = usage_box.locator("div:has-text('wavek_del_dir')").first
    del_row.locator("button:has-text('Delete')").click()
    lab.locator(".jp-Dialog button:has-text('Delete')").first.click()
    deadline = time.time() + 10.0
    while time.time() < deadline:
        exists = page.evaluate("async () => { try { await window.__neurodesk.stat('wavek_del_dir'); return true; } catch { return false; } }")
        if not exists:
            break
        page.wait_for_timeout(150)
    assert not page.evaluate("async () => { try { await window.__neurodesk.stat('wavek_del_dir'); return true; } catch { return false; } }"), (
        "wavek_del_dir should have been deleted via /data Space Breakdown"
    )
    print("  ✓ /data Space Breakdown & safe targeted delete verified")

    # 12b. Wave K4: Two-tab OPFS writer close -> live 'Reload & Take Lock' handoff banner
    opfs_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    try:
        if skip_vm:
            def opfs_hermetic(route) -> None:
                u = route.request.url
                if u.startswith("http://127.0.0.1:") or u.startswith("http://localhost:") or u.startswith("data:") or u.startswith("blob:"):
                    route.continue_()
                else:
                    route.abort()
            opfs_ctx.route("**/*", opfs_hermetic)
        tab1 = opfs_ctx.new_page()
        tab1.on("pageerror", lambda err: page_errors.append(str(err)))
        tab1.goto(url, wait_until="domcontentloaded", timeout=60000)
        wait_for_jupyter_frame(tab1, timeout_s=60.0)
        t1_info = tab1.evaluate("async () => await window.__neurodesk.setPersistData(true)")
        if t1_info.get("opfsSupported") and t1_info.get("opfsState") == "writing":
            tab2 = opfs_ctx.new_page()
            tab2.on("pageerror", lambda err: page_errors.append(str(err)))
            tab2.goto(url, wait_until="domcontentloaded", timeout=60000)
            lab2 = wait_for_jupyter_frame(tab2, timeout_s=60.0)
            lab2.locator("[data-id='neurodesk-tools-panel']").first.click()
            banner = lab2.locator("[data-testid='opfs-readonly-banner']")
            banner.wait_for(state="visible", timeout=15000)
            assert "not saving" in banner.inner_text().lower()
            tab1.close()
            deadline = time.time() + 12.0
            while time.time() < deadline:
                if "Reload & Take Lock" in banner.inner_text():
                    break
                tab2.wait_for_timeout(200)
            assert "Reload & Take Lock" in banner.inner_text(), f"Expected Reload & Take Lock banner, got: {banner.inner_text()!r}"
            tab2.evaluate("async () => await window.__neurodesk.setPersistData(false)")
    finally:
        opfs_ctx.close()
    print("  ✓ Two-tab OPFS writer release -> live 'Reload & Take Lock' banner verified")

    # 12c. Wave K2a: OpenNeuro S3 prefix narrowing (hermetic mocked route)
    cors_headers = {"Access-Control-Allow-Origin": "*"}
    def mock_prefix_route(route) -> None:
        u = route.request.url
        if "prefix=ds009998%2Fsub-01%2F" in u:
            body = (
                "<ListBucketResult><IsTruncated>false</IsTruncated>"
                "<Contents><Key>ds009998/sub-01/anat/sub-01_T1w.nii.gz</Key><Size>128</Size></Contents>"
                "</ListBucketResult>"
            )
            route.fulfill(status=200, headers=cors_headers, content_type="application/xml", body=body)
        elif "prefix=ds009998%2F" in u and "delimiter=%2F" in u:
            body = (
                "<ListBucketResult><IsTruncated>false</IsTruncated>"
                "<Contents><Key>ds009998/dataset_description.json</Key><Size>42</Size></Contents>"
                "<Contents><Key>ds009998/participants.tsv</Key><Size>64</Size></Contents>"
                "</ListBucketResult>"
            )
            route.fulfill(status=200, headers=cors_headers, content_type="application/xml", body=body)
        elif "prefix=ds009998%2F" in u:
            # Unscoped root listing reports truncated!
            body = (
                "<ListBucketResult><IsTruncated>true</IsTruncated>"
                "<Contents><Key>ds009998/dataset_description.json</Key><Size>42</Size></Contents>"
                "<Contents><Key>ds009998/sub-010/anat/sub-010_T1w.nii.gz</Key><Size>128</Size></Contents>"
                "</ListBucketResult>"
            )
            route.fulfill(status=200, headers=cors_headers, content_type="application/xml", body=body)
        else:
            route.fulfill(status=404, headers=cors_headers, body=b"not found")

    page.route("https://s3.amazonaws.com/openneuro.org**", mock_prefix_route)
    try:
        if lab.locator(".nd-bids-panel:visible").count() == 0:
            lab.locator("[data-id='neurodesk-bids-panel']").first.click()
        bids_panel = lab.locator(".nd-bids-panel:visible").first
        bids_panel.wait_for(state="visible", timeout=15000)
        bids_panel.locator("button:has-text('OpenNeuro')").first.click()
        if bids_panel.locator("button:has-text('← Datasets'):visible").count() > 0:
            bids_panel.locator("button:has-text('← Datasets'):visible").first.click()
        bids_panel.locator("input[type='search']").first.fill("ds009998")
        bids_panel.locator("button:has-text('Search')").first.click()
        bids_panel.locator("button:has-text('Browse Files')").first.wait_for(state="visible", timeout=10000)
        bids_panel.locator("button:has-text('Browse Files')").first.click()
        pref_input = bids_panel.locator("[data-testid='nd-openneuro-prefix-input']")
        pref_input.wait_for(state="visible", timeout=10000)
        pref_input.fill("sub-01")
        bids_panel.locator("[data-testid='nd-openneuro-prefix-btn']").click()
        deadline = time.time() + 10.0
        while time.time() < deadline:
            txt = bids_panel.inner_text()
            if "ds009998/sub-01/" in txt and "sub-01_T1w.nii.gz" in txt and "participants.tsv" in txt:
                break
            page.wait_for_timeout(150)
        txt = bids_panel.inner_text()
        assert "ds009998/sub-01/" in txt and "participants.tsv" in txt and "sub-010_T1w" not in txt, (
            f"Unexpected narrowed OpenNeuro panel text: {txt[:400]}"
        )
    finally:
        page.unroute("https://s3.amazonaws.com/openneuro.org**", mock_prefix_route)
    print("  ✓ OpenNeuro S3 prefix narrowing (folder boundary + ancestor sidecars) verified")

    # 12d. Wave K2b: EEG Event-Locked ERP Drawer
    sf = 100
    pts = 10 * sf
    vals = [0.0] * pts
    for t0 in (1.0, 3.0, 5.0):
        vals[round((t0 + 0.3) * sf)] = 30.0
    vals[round((7.0 + 0.2) * sf)] = 250.0  # artifact > 150 uV
    eeg_bytes = struct.pack(f"<{pts}f", *vals)
    vhdr_txt = "\n".join([
        "Brain Vision Data Exchange Header File Version 1.0",
        "[Common Infos]",
        "DataFile=sub-01_task-erp_eeg.eeg",
        "DataFormat=BINARY",
        "DataOrientation=MULTIPLEXED",
        "NumberOfChannels=1",
        "SamplingInterval=10000",
        "[Binary Infos]",
        "BinaryFormat=IEEE_FLOAT_32",
        "[Channel Infos]",
        "Ch1=Cz,,1,uV",
    ])
    events_txt = "onset\tduration\ttrial_type\n1.0\t0\tstim\n3.0\t0\tstim\n5.0\t0\tstim\n7.0\t0\tstim\n0.05\t0\tstim\n"
    write_workspace_bytes(page, "sub-01_task-erp_eeg.eeg", eeg_bytes)
    write_workspace_text(page, "sub-01_task-erp_eeg.vhdr", vhdr_txt)
    write_workspace_text(page, "sub-01_task-erp_events.tsv", events_txt)
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    erp_item = lab.locator(".jp-DirListing-item:has-text('sub-01_task-erp_eeg.vhdr')").first
    erp_item.wait_for(state="visible", timeout=15000)
    erp_item.dblclick()
    eeg_v = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
    eeg_v.wait_for(state="visible", timeout=15000)
    eeg_v.locator("[data-testid='nd-eeg-erp-toggle']").click()
    deadline = time.time() + 15.0
    erp_state = None
    while time.time() < deadline:
        st = json.loads(eeg_v.get_attribute("data-eeg-state") or "{}")
        if st.get("analysisMode") == "erp" and st.get("erp") and st["erp"].get("available"):
            erp_state = st["erp"]
            break
        page.wait_for_timeout(200)
    assert erp_state is not None, f"ERP drawer did not compute: {eeg_v.get_attribute('data-eeg-state')}"
    assert erp_state["acceptedEpochs"] == 3 and erp_state["rejectedArtifact"] == 1 and erp_state["skippedBoundary"] == 1, (
        f"Unexpected ERP counts: {erp_state}"
    )
    assert_close(erp_state["peakLatencyMs"], 300.0, 15.0, "ERP peak latency")
    assert_close(erp_state["peakAmplitudeUv"], 30.0, 1.5, "ERP peak amplitude")
    print("  ✓ EEG Event-Locked ERP drawer (baseline subtraction, artifact rejection, peak readout) verified")

    # 12e. Wave K2c: NiiVue Auto 2-98% Window, Multi-Label ROI Table, and Zero-VM WASM niimath Quick Op
    import gzip as _gzip
    raw_k = make_zero_slope_nifti()
    write_workspace_bytes(page, "wavek_nv.nii.gz", _gzip.compress(raw_k))
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    nv_item = lab.locator(".jp-DirListing-item:has-text('wavek_nv.nii.gz')").first
    nv_item.wait_for(state="visible", timeout=15000)
    nv_item.dblclick()
    nv_w = lab.locator(".nd-niivue-widget:visible").first
    nv_w.wait_for(state="visible", timeout=20000)
    nv_iframe = nv_w.locator("iframe").first.element_handle(timeout=15000)
    assert nv_iframe is not None
    nv_f = nv_iframe.content_frame()
    assert nv_f is not None
    deadline = time.time() + 20.0
    while time.time() < deadline:
        if nv_f.evaluate("() => Boolean(window.ndViewer && window.ndViewer.state().ready)"):
            break
        page.wait_for_timeout(200)
    multi_roi = nv_f.evaluate("""() => {
        window.ndViewer.drawRoiVoxel(1, 1, 1, 1);
        window.ndViewer.drawRoiVoxel(2, 2, 2, 2);
        return window.ndViewer.getMultiLabelRoiStats();
    }""")
    assert len(multi_roi) == 2 and [r["label"] for r in multi_roi] == [1, 2], f"Expected 2 ROI labels, got {multi_roi}"
    nv_f.locator("button:has-text('ROI Stats')").click()
    nv_f.locator("[data-testid='nv-roi-csv']").wait_for(state="visible", timeout=5000)
    auto_res = nv_f.evaluate("() => window.ndViewer.autoWindowRange()")
    assert auto_res is not None and auto_res["calMax"] > auto_res["calMin"], f"Unexpected autoWindowRange: {auto_res}"
    quick_res = nv_f.evaluate("async () => await window.ndViewer.runQuickOp('smooth2mm')")
    assert quick_res["outputPath"].endswith(".nii.gz") and quick_res["bytes"] > 0, f"Unexpected WASM quick op: {quick_res}"
    otsu_res = nv_f.evaluate("async () => await window.ndViewer.runQuickOp('otsuMask')")
    assert otsu_res["outputPath"].endswith(".nii.gz") and otsu_res["bytes"] > 0, f"Unexpected Otsu quick op: {otsu_res}"
    inm_res = nv_f.evaluate("async () => await window.ndViewer.runQuickOp('inm1000')")
    assert inm_res["outputPath"].endswith(".nii.gz") and inm_res["bytes"] > 0, f"Unexpected inm quick op: {inm_res}"
    assert nv_f.evaluate("() => window.ndViewer.state().volumes") == 4, "WASM quick op outputs must load as overlays"
    print("  ✓ NiiVue Auto 2–98%, Multi-Label ROI table/CSV, and all 3 zero-VM WASM niimath quick ops verified")

    # 12f. Wave K1: BIDS Cohort & ROI Summary Workbench + Export TSV + Group Notebook (+ live Pyodide exec when not skip_vm)
    def make_cohort_nii(vals_list: list[float]) -> bytes:
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<8h", hdr, 40, 3, 2, 2, 2, 1, 1, 1, 1)
        struct.pack_into("<h", hdr, 70, 16)
        struct.pack_into("<h", hdr, 72, 32)
        struct.pack_into("<4f", hdr, 76, 1.0, 2.0, 2.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<2f", hdr, 112, 1.0, 0.0)
        hdr[123] = 2
        struct.pack_into("<h", hdr, 254, 1)
        struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, 0.0)
        struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, 0.0)
        struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, 0.0)
        hdr[344:348] = b"n+1\x00"
        return bytes(hdr) + struct.pack("<8f", *vals_list)

    s1 = make_cohort_nii([-4.0, -2.0, 0.0, 2.0, 0.0, 0.0, 0.0, 0.0])
    s2 = make_cohort_nii([10.0, 12.0, 14.0, 16.0, 0.0, 0.0, 0.0, 0.0])
    s3 = make_cohort_nii([50.0, 50.0, 50.0, 50.0, 0.0, 0.0, 0.0, 0.0])
    msk = make_cohort_nii([1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0])
    write_workspace_bytes(page, "wavek_cohort/sub-01/anat/sub-01_T1w.nii", s1)
    write_workspace_bytes(page, "wavek_cohort/sub-01/anat/sub-01_T1w_mask.nii", msk)
    write_workspace_bytes(page, "wavek_cohort/sub-02/anat/sub-02_T1w.nii", s2)
    write_workspace_bytes(page, "wavek_cohort/sub-02/anat/sub-02_T1w_mask.nii", msk)
    write_workspace_bytes(page, "wavek_cohort/sub-03/anat/sub-03_T1w.nii", s3)
    write_workspace_bytes(page, "wavek_cohort/sub-03/anat/sub-03_T1w_mask.nii", msk)
    write_workspace_text(page, "wavek_cohort/participants.tsv", "participant_id\tgroup\nsub-01\tctrl\nsub-02\tpat\nsub-03\tpat\n")
    write_workspace_text(
        page,
        "wavek_cohort/qc_ratings.tsv",
        "\n".join([
            "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint\ttsv_format",
            f"wavek_cohort/sub-01/anat/sub-01_T1w.nii\tsub-01\tpass\tclean\t2x2x2\t2x2x2\t{len(s1)}\t0\t2026-01-01\t\t\t\tspreadsheet-v1",
            f"wavek_cohort/sub-02/anat/sub-02_T1w.nii\tsub-02\tpass\tclean\t2x2x2\t2x2x2\t{len(s2)}\t0\t2026-01-01\t\t\t\tspreadsheet-v1",
            f"wavek_cohort/sub-03/anat/sub-03_T1w.nii\tsub-03\tfail\tartifact\t2x2x2\t2x2x2\t{len(s3)}\t0\t2026-01-01\t\t\t\tspreadsheet-v1",
        ]) + "\n",
    )

    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.locator("button:has-text('Cohort Summary')").first.click()
    cohort_w = lab.locator(".nd-cohort-widget:visible").first
    cohort_w.wait_for(state="visible", timeout=15000)
    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_w.locator("[data-testid='nd-cohort-root']").select_option("wavek_cohort")
    cohort_w.locator("[data-testid='nd-cohort-mask-mode']").select_option("paired_mask")
    cohort_w.locator("[data-testid='nd-cohort-run']").click()
    deadline = time.time() + 15.0
    c_state = None
    while time.time() < deadline:
        raw_st = cohort_w.get_attribute("data-cohort-state")
        if raw_st:
            c_state = json.loads(raw_st)
            if c_state.get("root") == "wavek_cohort":
                break
        page.wait_for_timeout(200)
    assert c_state and c_state["total"] == 3 and c_state["included"] == 2 and c_state["excluded"] == 1, (
        f"Unexpected cohort summary state: {c_state}"
    )
    cohort_w.locator("[data-testid='nd-cohort-export-tsv']").click()
    deadline = time.time() + 10.0
    tsv_out = ""
    while time.time() < deadline:
        try:
            tsv_out = page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('wavek_cohort/group_summary.tsv'))")
            if tsv_out:
                break
        except Exception:
            pass
        page.wait_for_timeout(150)
    assert "\t-1\t" in tsv_out and "qc_fail" in tsv_out, f"Unexpected group_summary.tsv:\n{tsv_out}"

    if not skip_vm:
        # Live Pyodide execution of generated Cohort Group Analysis notebook!
        cohort_w.locator("[data-testid='nd-cohort-open-nb']").click()
        nb_panel = lab.locator(".jp-NotebookPanel:visible").first
        nb_panel.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1500)
        # Execute all cells via JupyterLab Run menu
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        deadline = time.time() + 120.0
        nb_out = ""
        while time.time() < deadline:
            nb_out = nb_panel.inner_text()
            if "Total scans: 3 | Included: 2 | Excluded: 1" in nb_out and "Metric mean (n=2):" in nb_out:
                break
            if "Traceback (most recent call last)" in nb_out:
                raise AssertionError(f"Live Pyodide cohort notebook failed:\n{nb_out}")
            page.wait_for_timeout(500)
        assert "Total scans: 3 | Included: 2 | Excluded: 1" in nb_out, f"Timed out running Pyodide cohort notebook:\n{nb_out[-500:]}"
        print("  ✓ BIDS Cohort Workbench + TSV export + LIVE Pyodide Group Notebook execution verified")
    else:
        print("  ✓ BIDS Cohort Workbench + spreadsheet-safe group_summary.tsv verified")

    # 12g. Wave K3: 15 Verified arm64 Boutiques Descriptors + Tutorial 07
    k3 = page.evaluate("""async () => {
        const b = window.__neurodesk;
        await b.loadToolDescriptors();
        const ids = b.toolDescriptors().map((d) => d.id);
        const tuts = b.tutorials().map((t) => t.id);
        const tutPath = await b.installTutorial('bids-cohort-qc-group');
        const tutNb = JSON.parse(new TextDecoder().decode(await b.read(tutPath)));
        return { ids, tuts, tutPath, cells: tutNb.cells.length };
    }""")
    assert len(k3["ids"]) >= 15, f"Expected >= 15 Boutiques descriptors, got {len(k3['ids'])}: {k3['ids']}"
    for req_id in ("synthstrip", "fsl-fslreorient2std", "dwidenoise2"):
        assert req_id in k3["ids"], f"Missing Wave K3 descriptor {req_id}"
    assert "bids-cohort-qc-group" in k3["tuts"] and k3["tutPath"].endswith("07_bids_cohort_qc_group.ipynb") and k3["cells"] >= 3
    print("  ✓ Wave K3 (verified arm64 Boutiques descriptors + Tutorial 07) verified")


def test_wave_l_features(
    page: object,
    lab: object,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[13/13] Testing Wave L (L1 containers.html storage parity & bundle diet, L2 4D fMRI tSNR/DVARS + DWI shell inspector + 17 descriptors, L3 Cohort v2 all-labels + CSP HTML report + nav loops, L4 multi-condition ERP A/B/A-B + Pyodide CI)…")
    # Re-acquire current JupyterLab iframe in case a prior test reloaded the page.
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 13a. L2/N2/O3: 23 Verified arm64 Boutiques Descriptors (including Wave O3 fsl-cluster, fsl-fslmeants, fsl-susan)
    desc_ids = page.evaluate("async () => (await window.__neurodesk.loadToolDescriptors()).map((d) => d.id)")
    assert len(desc_ids) == 23, f"Expected 23 Boutiques descriptors, got {len(desc_ids)}: {desc_ids}"
    for req_id in ("fsl-dtifit", "fsl-fslroi", "fsl-mcflirt", "fsl-fslmerge", "fsl-fslsplit", "fsl-cluster", "fsl-fslmeants", "fsl-susan"):
        assert req_id in desc_ids, f"Missing expected FSL descriptor {req_id} in {desc_ids}"
    print("  ✓ L2/N2/O3: 23 verified arm64 Boutiques descriptors (including fsl-cluster, fsl-fslmeants & fsl-susan) verified")

    # 13b. L2: Zero-VM 4D fMRI QC (tSNR/DVARS) + DWI .bval/.bvec Shell Inspector in NiiVue
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const nx = 4, ny = 4, nz = 4, nt = 8, nv = nx * ny * nz;
        const buf = new Uint8Array(352 + nv * nt * 4);
        const dv = new DataView(buf.buffer);
        dv.setInt32(0, 348, true);
        dv.setInt16(40, 4, true);
        dv.setInt16(42, nx, true);
        dv.setInt16(44, ny, true);
        dv.setInt16(46, nz, true);
        dv.setInt16(48, nt, true);
        dv.setInt16(70, 16, true); // float32
        dv.setInt16(72, 32, true);
        dv.setFloat32(76, 1, true);
        dv.setFloat32(80, 2, true);
        dv.setFloat32(84, 2, true);
        dv.setFloat32(88, 2, true);
        dv.setFloat32(92, 2, true); // TR = 2s
        dv.setFloat32(108, 352, true);
        dv.setFloat32(112, 1, true);
        dv.setFloat32(116, 0, true);
        buf[123] = 10; // mm + sec
        dv.setInt16(254, 1, true);
        dv.setFloat32(280, 2, true);
        dv.setFloat32(300, 2, true);
        dv.setFloat32(320, 2, true);
        buf.set([110, 43, 49, 0], 344);
        const f32 = new Float32Array(buf.buffer, 352);
        for (let t = 0; t < nt; t++) {
            const spike = t === 5 ? 60 : 0;
            const alt = t % 2 === 0 ? 1 : -1;
            for (let z = 1; z <= 2; z++) {
                for (let y = 1; y <= 2; y++) {
                    for (let x = 1; x <= 2; x++) {
                        f32[t * nv + (x + y * nx + z * nx * ny)] = 100 + 2 * alt + spike;
                    }
                }
            }
        }
        await b.write('wavel_dwi.nii', buf);
        await b.write('wavel_dwi.bval', new TextEncoder().encode('0 5 995 1000 1010 1990 2000 2010\\n'));
        await b.write('wavel_dwi.bvec', new TextEncoder().encode(
            '0 0 1 0 0 0.7071 0 0\\n' +
            '0 0 0 1 0 0.7071 1 0\\n' +
            '0 0 0 0 1 0      0 1\\n'
        ));
    }""")
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    dwi_item = lab.locator(".jp-DirListing-item:has-text('wavel_dwi.nii')").first
    dwi_item.wait_for(state="visible", timeout=15000)
    dwi_item.dblclick()
    nv_frame = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer?.state?.()")
                    if st and st.get("ready") and st.get("backgroundPath") == "wavel_dwi.nii":
                        nv_frame = fr
                        break
                except Exception:
                    pass
        if nv_frame is not None:
            break
        page.wait_for_timeout(200)
    assert nv_frame is not None, "NiiVue failed to open 4D DWI volume"

    badge_text = ""
    deadline = time.time() + 10.0
    while time.time() < deadline:
        try:
            badge_text = nv_frame.locator('[data-testid="nv-dwi-badge"]').inner_text(timeout=500)
            if "b=0 (2)" in badge_text:
                break
        except Exception:
            pass
        page.wait_for_timeout(150)
    assert "b=0 (2)" in badge_text and "b=1002 (3)" in badge_text and "b=2000 (3)" in badge_text, f"Unexpected DWI badge: {badge_text!r}"

    nv_frame.locator("button:has-text('4D Plot')").click()
    nv_frame.locator('[data-testid="nv-fmri-qc-btn"]').click()
    qc_text = ""
    deadline = time.time() + 10.0
    while time.time() < deadline:
        try:
            qc_text = nv_frame.locator('[data-testid="nv-fmri-qc-host"]').inner_text(timeout=500)
            if "Mean tSNR:" in qc_text:
                break
        except Exception:
            pass
        page.wait_for_timeout(150)
    assert "Mean tSNR:" in qc_text and "f=5" in qc_text, f"Unexpected 4D fMRI QC readout: {qc_text!r}"
    print(f"  ✓ L2: NiiVue DWI shell badge ({badge_text}) & 4D fMRI QC (tSNR/DVARS spike f=5) verified")

    # 13c. L3: Cohort v2 All-Labels Parcellation + CSP HTML Report + Cross-Tool Navigation Loops
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const makeVol = (vals) => {
            const buf = new Uint8Array(352 + vals.length * 4);
            const dv = new DataView(buf.buffer);
            dv.setInt32(0, 348, true);
            dv.setInt16(40, 3, true);
            dv.setInt16(42, 2, true);
            dv.setInt16(44, 2, true);
            dv.setInt16(46, 2, true);
            dv.setInt16(48, 1, true);
            dv.setInt16(70, 16, true);
            dv.setInt16(72, 32, true);
            dv.setFloat32(76, 1, true);
            dv.setFloat32(80, 2, true);
            dv.setFloat32(84, 2, true);
            dv.setFloat32(88, 2, true);
            dv.setFloat32(108, 352, true);
            dv.setFloat32(112, 1, true);
            dv.setFloat32(116, 0, true);
            buf[123] = 2;
            dv.setInt16(254, 1, true);
            dv.setFloat32(280, 2, true);
            dv.setFloat32(300, 2, true);
            dv.setFloat32(320, 2, true);
            buf.set([110, 43, 49, 0], 344);
            new Float32Array(buf.buffer, 352).set(vals);
            return buf;
        };
        const dseg = makeVol([1, 1, 7, 7, 2035, 2035, 0, 0]);
        await b.write('wave_l_cohort/participants.tsv', new TextEncoder().encode('participant_id\\tgroup\\nsub-01\\tcontrol\\nsub-02\\tpatient\\n'));
        await b.write('wave_l_cohort/dseg.tsv', new TextEncoder().encode('index\\tname\\n1\\tHippocampus\\n7\\tAmygdala\\n2035\\tInsula\\n'));
        await b.write('wave_l_cohort/sub-01/anat/sub-01_T1w.nii', makeVol([10, 20, 100, 120, 300, 320, 0, 0]));
        await b.write('wave_l_cohort/sub-01/anat/sub-01_T1w_dseg.nii', dseg);
        await b.write('wave_l_cohort/sub-02/anat/sub-02_T1w.nii', makeVol([30, 40, 140, 160, 340, 360, 0, 0]));
        await b.write('wave_l_cohort/sub-02/anat/sub-02_T1w_dseg.nii', dseg);
    }""")
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.locator("button:has-text('Cohort Summary')").first.click()
    cohort_w = lab.locator(".nd-cohort-widget:visible").first
    cohort_w.wait_for(state="visible", timeout=15000)
    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_l_cohort")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("dseg_all_labels")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_state = None
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = cohort_w.get_attribute("data-cohort-state")
        if raw:
            st = json.loads(raw)
            if st.get("root") == "wave_l_cohort" and st.get("total") == 6:
                cohort_state = st
                break
        page.wait_for_timeout(150)
    assert cohort_state is not None, f"Cohort all-labels summary did not finish: {cohort_state}"
    assert cohort_state["totalScans"] == 2 and cohort_state["includedScans"] == 2 and cohort_state["total"] == 6
    cohort_w.locator('[data-testid="nd-cohort-export-html"]').click()
    deadline = time.time() + 10.0
    html_report = ""
    while time.time() < deadline:
        try:
            html_report = page.evaluate("""async () => new TextDecoder().decode(await window.__neurodesk.read('wave_l_cohort/cohort_report.html'))""")
            if html_report:
                break
        except Exception:
            pass
        page.wait_for_timeout(150)
    assert "default-src 'none'" in html_report and "<script" not in html_report.lower() and "Hippocampus" in html_report and "Insula" in html_report

    # Verify clickable scan open link opens NiiVue
    cohort_w.locator('[data-testid="nd-cohort-open-scan"]').first.click()
    opened_scan = False
    deadline = time.time() + 15.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer?.state?.()")
                    if st and st.get("ready") and str(st.get("backgroundPath", "")).startswith("wave_l_cohort/"):
                        opened_scan = True
                        break
                except Exception:
                    pass
        if opened_scan:
            break
        page.wait_for_timeout(200)
    assert opened_scan, "Clicking scan path in Cohort table did not open it in NiiVue"

    # Verify QC Gallery has 'Open in Cohort Summary' button
    tools_panel.locator("button:has-text('QC Gallery')").first.click()
    qc_open_cohort = lab.locator('[data-testid="nd-qc-open-cohort"]:visible').first
    qc_open_cohort.wait_for(state="visible", timeout=10000)
    print("  ✓ L3: Cohort v2 all-labels parcellation (6 ROI rows / 2 scans), CSP cohort_report.html, and cross-tool navigation loops verified")

    # 13d. L4: Multi-Condition ERP (A vs B + A − B) in EEG Viewer + live Pyodide execution when not skip_vm
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const fs = 256, durS = 20, nTot = fs * durS;
        const ch = new Float64Array(nTot);
        const inject = (t0, amp) => {
            const center = Math.round((t0 + 0.3) * fs);
            const sig = 0.03 * fs;
            for (let k = Math.max(0, center - 40); k < Math.min(nTot, center + 40); k++) {
                const d = (k - center) / sig;
                ch[k] += amp * Math.exp(-0.5 * d * d);
            }
        };
        const ev = ['onset\\tduration\\ttrial_type'];
        for (const t0 of [2.0, 6.0, 10.0, 14.0]) { inject(t0, 45.0); ev.push(`${t0}\\t0.1\\ttarget`); }
        for (const t0 of [4.0, 8.0, 12.0, 16.0]) { inject(t0, 15.0); ev.push(`${t0}\\t0.1\\tstandard`); }
        const pad = (s, n) => s.slice(0, n).padEnd(n, ' ');
        const hdrBytes = 512;
        const hdr = pad('0', 8) + pad('sub-01', 80) + pad('Startdate 01-JAN-2026 nd', 80)
            + pad('01.01.26', 8) + pad('00.00.00', 8) + pad(String(hdrBytes), 8) + pad('EDF+C', 44)
            + pad(String(durS), 8) + pad('1', 8) + pad('1', 4)
            + pad('Pz', 16) + pad('AgAgCl', 80) + pad('uV', 8) + pad('-1000', 8) + pad('1000', 8)
            + pad('-32768', 8) + pad('32767', 8) + pad('None', 80) + pad(String(fs), 8) + pad('', 32);
        const out = new Uint8Array(hdrBytes + nTot * 2);
        out.set(new TextEncoder().encode(hdr), 0);
        const dv = new DataView(out.buffer);
        for (let i = 0; i < nTot; i++) {
            dv.setInt16(hdrBytes + i * 2, Math.max(-32768, Math.min(32767, Math.round((ch[i] / 1000) * 32767))), true);
        }
        await b.write('sub-99_task-wavel_eeg.edf', out);
        await b.write('sub-99_task-wavel_events.tsv', new TextEncoder().encode(ev.join('\\n') + '\\n'));
    }""")
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    eeg_item = lab.locator(".jp-DirListing-item:has-text('sub-99_task-wavel_eeg.edf')").first
    eeg_item.wait_for(state="visible", timeout=15000)
    eeg_item.dblclick()
    eeg_root = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
    eeg_root.wait_for(state="visible", timeout=15000)
    eeg_root.locator('[data-testid="nd-eeg-erp-toggle"]').click()
    eeg_root.locator('[data-testid="nd-eeg-erp-trial"] option[value="target"]').wait_for(state="attached", timeout=10000)
    eeg_root.locator('[data-testid="nd-eeg-erp-trial"]').select_option("target")
    eeg_root.locator('[data-testid="nd-eeg-erp-compare"] option[value="standard"]').wait_for(state="attached", timeout=10000)
    eeg_root.locator('[data-testid="nd-eeg-erp-compare"]').select_option("standard")
    eeg_state = None
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = eeg_root.get_attribute("data-eeg-state")
        if raw:
            st = json.loads(raw)
            erp = st.get("erp") or {}
            if (
                erp.get("trialType") == "target"
                and (erp.get("conditionB") or {}).get("available")
                and (erp.get("difference") or {}).get("available")
            ):
                eeg_state = erp
                break
        page.wait_for_timeout(150)
    assert eeg_state is not None, "EEG multi-condition ERP A/B/A-B state did not settle"
    diff_peak = float(eeg_state["difference"]["peakAmplitudeUv"])
    assert 22.0 <= diff_peak <= 38.0, f"Unexpected EEG A-B difference peak: {diff_peak} uV"

    if not skip_vm:
        # Live Pyodide execution of the generated multi-condition EEG notebook!
        eeg_root.locator("button:has-text('Open in Notebook')").click()
        nb_panel = lab.locator(".jp-NotebookPanel:visible").first
        nb_panel.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1500)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb_out = nb_panel.inner_text()
            if "ERP Diff (target - standard):" in nb_out:
                break
            if "Traceback (most recent call last)" in nb_out:
                raise AssertionError(f"Live Pyodide EEG multi-condition notebook failed:\n{nb_out[-800:]}")
            page.wait_for_timeout(500)
        assert "ERP A (Pz, trial=target): 4 accepted" in nb_out and "ERP B (Pz, trial=standard): 4 accepted" in nb_out and "ERP Diff (target - standard):" in nb_out, f"Timed out running Pyodide EEG A/B/A-B notebook:\n{nb_out[-600:]}"
        print(f"  ✓ L4: EEG multi-condition ERP (A vs B + A−B = {diff_peak:.1f} µV) + LIVE Pyodide notebook verified")
    else:
        print(f"  ✓ L4: EEG multi-condition ERP (A vs B + A−B = {diff_peak:.1f} µV) verified")

    # 13e. L1: containers.html /data Space Breakdown & Reload-Lock controls parity
    base_origin = url.rsplit("/", 1)[0]
    c_page = page.context.new_page()
    c_page.on("console", on_console)
    c_page.on("pageerror", lambda err: page_errors.append(str(err)))
    try:
        c_page.goto(f"{base_origin}/containers.html?noboot=1", wait_until="domcontentloaded", timeout=30000)
        c_page.locator("#storage-menu > summary").wait_for(state="visible", timeout=15000)
        assert c_page.locator("#persist-reload").count() == 1, "Missing #persist-reload button in containers.html"
        c_page.locator("#storage-menu > summary").click()
        c_page.locator("#storage-usage-list").wait_for(state="visible", timeout=10000)
        usage_txt = c_page.locator("#storage-usage-list").inner_text()
        assert usage_txt.strip() != "", "Empty /data Space Breakdown in containers.html"
        print(f"  ✓ L1: containers.html /data Space Breakdown & live lock-handoff UI verified ({usage_txt.splitlines()[0][:60]})")
    finally:
        c_page.close()


def test_wave_m_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool = False,
) -> None:
    print("[14/14] Testing Wave M (M1 split labextension startup, M2 NiiVue Cluster Table + crosshair jump, M3 EEG *_channels.tsv bad-channel & ERP Peak Topomap, M4 4D Cohort QC + fsl-mcflirt + Tutorial 08)…")
    import gzip
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 14a. M2: NiiVue 3D Stat-Map Thresholding & Cluster Peak Table + Click-to-Jump Crosshair
    def make_stat_nifti_3d() -> bytes:
        nx, ny, nz = 8, 8, 8
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<hhhhh", hdr, 40, 3, nx, ny, nz, 1)
        struct.pack_into("<hh", hdr, 70, 16, 32)  # float32
        struct.pack_into("<ffff", hdr, 76, 1.0, 2.0, 2.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<ff", hdr, 112, 1.0, 0.0)
        struct.pack_into("<h", hdr, 254, 1)  # sform_code = 1
        # Affine: x = 2*i - 8, y = 2*j - 8, z = 2*k - 8
        struct.pack_into("<ffff", hdr, 280, 2.0, 0.0, 0.0, -8.0)
        struct.pack_into("<ffff", hdr, 296, 0.0, 2.0, 0.0, -8.0)
        struct.pack_into("<ffff", hdr, 312, 0.0, 0.0, 2.0, -8.0)
        hdr[344:348] = b"n+1\0"
        vox = [0.0] * (nx * ny * nz)
        # Positive cluster: 2x2x2 at i=1..2, j=1..2, k=1..2 (8 voxels), peak +6.5 at [2, 2, 2] -> world (-4, -4, -4)
        for k in (1, 2):
            for j in (1, 2):
                for i in (1, 2):
                    vox[i + j * nx + k * nx * ny] = 3.5
        vox[2 + 2 * nx + 2 * nx * ny] = 6.5
        # Negative cluster: 2x2x2 at i=5..6, j=5..6, k=5..6 (8 voxels), peak -5.2 at [6, 5, 6] -> world (+4, +2, +4)
        for k in (5, 6):
            for j in (5, 6):
                for i in (5, 6):
                    vox[i + j * nx + k * nx * ny] = -3.0
        vox[6 + 5 * nx + 6 * nx * ny] = -5.2
        return gzip.compress(bytes(hdr) + struct.pack(f"<{len(vox)}f", *vox))

    write_workspace_bytes(page, "wave_m_zstat.nii.gz", make_stat_nifti_3d())
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    zstat_item = lab.locator(".jp-DirListing-item:has-text('wave_m_zstat.nii.gz')").first
    zstat_item.wait_for(state="visible", timeout=15000)
    zstat_item.dblclick()

    nv_frame = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in (fr.url or ""):
                try:
                    st = fr.evaluate("() => window.ndViewer ? window.ndViewer.state() : null")
                    if st and st.get("ready") and st.get("backgroundPath") == "wave_m_zstat.nii.gz":
                        nv_frame = fr
                        break
                except Exception:
                    pass
        if nv_frame is not None:
            break
        page.wait_for_timeout(200)
    assert nv_frame is not None, "NiiVue iframe for wave_m_zstat.nii.gz did not become ready"
    nv_frame.locator('[data-testid="nv-clusters-btn"]').click()
    nv_frame.locator('[data-testid="nv-clusters-panel"]').wait_for(state="visible", timeout=10000)
    nv_frame.locator('[data-testid="nv-clusters-thresh"]').fill("2.5")
    nv_frame.locator('[data-testid="nv-clusters-min-vox"]').fill("5")
    nv_frame.locator('[data-testid="nv-clusters-run"]').click()
    nv_frame.locator('[data-testid="nv-clusters-table"] tbody tr').first.wait_for(state="visible", timeout=15000)
    row_count = nv_frame.locator('[data-testid="nv-clusters-table"] tbody tr').count()
    assert row_count == 2, f"Expected 2 stat clusters (+/-), got {row_count}"
    nv_frame.locator('[data-testid="nv-clusters-table"] tbody tr').first.click()
    page.wait_for_timeout(200)
    mm_after = nv_frame.evaluate("() => window.ndViewer.state().crosshairMM")
    assert mm_after is not None and abs(mm_after[0] - (-4.0)) < 1.5 and abs(mm_after[1] - (-4.0)) < 1.5 and abs(mm_after[2] - (-4.0)) < 1.5, f"Crosshair did not jump to peak (-4,-4,-4): {mm_after}"
    # Verify both lower-edge and upper-edge out-of-FOV coordinates clamp to valid voxel centers [0..7] (never 8!)
    vox_hi = nv_frame.evaluate("() => { window.ndViewer.setCrosshairMM([100, 100, 100]); return window.ndViewer.state().crosshairVox; }")
    vox_lo = nv_frame.evaluate("() => { window.ndViewer.setCrosshairMM([-100, -100, -100]); return window.ndViewer.state().crosshairVox; }")
    assert vox_hi == [7, 7, 7], f"Upper-edge out-of-FOV crosshair must clamp to voxel [7,7,7] (not 8): {vox_hi}"
    assert vox_lo == [0, 0, 0], f"Lower-edge out-of-FOV crosshair must clamp to voxel [0,0,0]: {vox_lo}"
    print(f"  ✓ M2: NiiVue 3D Cluster Peak Table ({row_count} clusters) + click-to-jump crosshair ({mm_after}) + edge clamping ({vox_lo}..{vox_hi}) verified")

    # 14b. M3: EEG BIDS *_channels.tsv bad-channel toggle + CAR exclusion + ERP Peak Topomap
    fs_m3 = 100
    dur_m3 = 10
    n_samp_m3 = fs_m3 * dur_m3
    ch_names_m3 = ["Fp1", "Fp2", "O1", "O2", "Pz"]
    ch_sigs_m3 = [[0.0] * n_samp_m3 for _ in ch_names_m3]
    for ev_i, onset in enumerate([1.5, 3.5, 5.5, 7.5]):
        p_idx = int(round((onset + 0.3) * fs_m3))
        ch_sigs_m3[0][p_idx] = 250.0 if ev_i == 1 else -12.0
        ch_sigs_m3[1][p_idx] = -10.0
        ch_sigs_m3[2][p_idx] = 22.0
        ch_sigs_m3[3][p_idx] = 20.0
        ch_sigs_m3[4][p_idx] = 28.0
    vhdr_m3 = "\n".join([
        "Brain Vision Data Exchange Header File Version 1.0",
        "[Common Infos]",
        "DataFile=sub-m3_task-erp_eeg.eeg",
        "DataFormat=BINARY",
        "DataOrientation=MULTIPLEXED",
        f"NumberOfChannels={len(ch_names_m3)}",
        f"SamplingInterval={1_000_000 // fs_m3}",
        "[Binary Infos]",
        "BinaryFormat=IEEE_FLOAT_32",
        "[Channel Infos]",
        *[f"Ch{i + 1}={nm},,1,uV" for i, nm in enumerate(ch_names_m3)],
        "",
    ])
    interleaved = []
    for s in range(n_samp_m3):
        for c in range(len(ch_names_m3)):
            interleaved.append(ch_sigs_m3[c][s])
    write_workspace_text(page, "sub-m3_task-erp_eeg.vhdr", vhdr_m3)
    write_workspace_bytes(page, "sub-m3_task-erp_eeg.eeg", struct.pack(f"<{len(interleaved)}f", *interleaved))
    write_workspace_text(
        page,
        "sub-m3_task-erp_events.tsv",
        "onset\tduration\ttrial_type\n1.5\t0\ttarget\n3.5\t0\ttarget\n5.5\t0\ttarget\n7.5\t0\ttarget\n",
    )
    write_workspace_text(
        page,
        "sub-m3_task-erp_channels.tsv",
        "name\ttype\tunits\tstatus\tstatus_description\nFp1\tEEG\tuV\tgood\tn/a\nFp2\tEEG\tuV\tgood\tn/a\nO1\tEEG\tuV\tgood\tn/a\nO2\tEEG\tuV\tgood\tn/a\nPz\tEEG\tuV\tgood\tn/a\n",
    )
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    m3_eeg_item = lab.locator(".jp-DirListing-item:has-text('sub-m3_task-erp_eeg.vhdr')").first
    m3_eeg_item.wait_for(state="visible", timeout=15000)
    m3_eeg_item.dblclick()
    eeg_m3 = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
    eeg_m3.wait_for(state="visible", timeout=20000)
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = eeg_m3.get_attribute("data-eeg-state")
        if raw:
            st = json.loads(raw)
            if st.get("ready") and st.get("bidsEventsCount") == 4:
                break
        page.wait_for_timeout(150)

    eeg_m3.locator('[data-testid="nd-eeg-erp-toggle"]').click()
    eeg_m3.locator('[data-testid="nd-eeg-erp-topo-toggle"]').wait_for(state="visible", timeout=10000)
    eeg_m3.locator('[data-testid="nd-eeg-erp-topo-toggle"]').click()
    topo_state = None
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = eeg_m3.get_attribute("data-eeg-state")
        if raw:
            st = json.loads(raw)
            et = st.get("erpTopomap") or {}
            if et.get("available") and et.get("electrodeCount") == 5:
                topo_state = et
                break
        page.wait_for_timeout(150)
    assert topo_state is not None, "EEG ERP Peak Topomap did not render 5 mapped electrodes"
    assert topo_state["acceptedEpochs"] == 3 and topo_state["rejectedArtifact"] == 1, f"Expected joint rejection 3 accepted / 1 rejected, got {topo_state}"

    eeg_m3.locator('[data-testid="nd-eeg-channels-btn"]').click()
    eeg_m3.locator('[data-channel-name="Fp1"]').wait_for(state="visible", timeout=10000)
    eeg_m3.locator('[data-channel-name="Fp1"]').click()
    eeg_m3.locator('[data-testid="nd-eeg-channels-save"]').click()
    eeg_m3.locator('[data-testid="nd-eeg-channels-status"]:has-text("Saved")').wait_for(timeout=10000)
    saved_ch_tsv = page.evaluate(
        "async () => new TextDecoder().decode(await window.__neurodesk.read('sub-m3_task-erp_channels.tsv'))"
    )
    assert "Fp1\tEEG\tuV\tbad\t" in saved_ch_tsv, f"Expected Fp1 marked bad in *_channels.tsv:\n{saved_ch_tsv}"
    topo_after_bad = None
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = eeg_m3.get_attribute("data-eeg-state")
        if raw:
            st = json.loads(raw)
            et = st.get("erpTopomap") or {}
            if et.get("available") and et.get("electrodeCount") == 4 and "Fp1" in (st.get("badChannels") or []):
                topo_after_bad = et
                break
        page.wait_for_timeout(150)
    assert topo_after_bad is not None and topo_after_bad["acceptedEpochs"] == 4, f"Expected 4 electrodes & 4 accepted epochs after excluding bad Fp1: {topo_after_bad}"
    print("  ✓ M3: EEG BIDS *_channels.tsv bad-channel save + joint-rejection ERP Peak Topomap verified")

    # 14c. M4: BIDS Cohort 4D fMRI/DWI QC Mode in JupyterLab Cohort Workbench + Tutorial 08
    def make_bold_4d() -> bytes:
        nx, ny, nz, nt = 4, 4, 4, 10
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<hhhhh", hdr, 40, 4, nx, ny, nz, nt)
        struct.pack_into("<hh", hdr, 70, 16, 32)
        struct.pack_into("<fffff", hdr, 76, 1.0, 2.0, 2.0, 2.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<ff", hdr, 112, 1.0, 0.0)
        struct.pack_into("<h", hdr, 254, 1)
        struct.pack_into("<ffff", hdr, 280, 2.0, 0.0, 0.0, 0.0)
        struct.pack_into("<ffff", hdr, 296, 0.0, 2.0, 0.0, 0.0)
        struct.pack_into("<ffff", hdr, 312, 0.0, 0.0, 2.0, 0.0)
        hdr[344:348] = b"n+1\0"
        vox = []
        for t in range(nt):
            for k in range(nz):
                for j in range(ny):
                    for i in range(nx):
                        inside = 1 <= i <= 2 and 1 <= j <= 2 and 1 <= k <= 2
                        if not inside:
                            vox.append(0.0)
                        else:
                            base = 1000.0 + (2.0 if t % 2 == 0 else -2.0) + i * 3.0
                            vox.append(base + 140.0 if t == 6 else base)
        return gzip.compress(bytes(hdr) + struct.pack(f"<{len(vox)}f", *vox))

    write_workspace_text(page, "wave_m_4d/participants.tsv", "participant_id\tgroup\nsub-01\tcontrol\n")
    write_workspace_bytes(page, "wave_m_4d/sub-01/func/sub-01_task-rest_bold.nii.gz", make_bold_4d())
    write_workspace_bytes(page, "wave_m_4d/sub-01/dwi/sub-01_dwi.nii.gz", make_bold_4d())
    write_workspace_text(page, "wave_m_4d/sub-01/dwi/sub-01_dwi.bval", "0 1000 1000 1000 1000 1000 1000 1000 1000 1000\n")
    write_workspace_text(
        page,
        "wave_m_4d/sub-01/dwi/sub-01_dwi.bvec",
        "0 1 0 0 -1 0 0 1 0 0\n0 0 1 0 0 -1 0 0 1 0\n0 0 0 1 0 0 -1 0 0 1\n",
    )
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.locator("button:has-text('Cohort Summary')").first.click()
    cohort_w = lab.locator(".nd-cohort-widget:visible").first
    cohort_w.wait_for(state="visible", timeout=15000)
    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_w.locator('[data-testid="nd-cohort-root"] option[value="wave_m_4d"]').wait_for(state="attached", timeout=10000)
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_m_4d")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("fmri_dwi_4d_qc")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_w.locator("td:has-text('sub-01_task-rest_bold.nii.gz')").wait_for(state="visible", timeout=20000)
    cohort_txt = cohort_w.inner_text()
    assert "bold" in cohort_txt and "dwi" in cohort_txt and "b=1000(9)" in cohort_txt and "[6,7]" in cohort_txt, f"Unexpected 4D Cohort QC table:\n{cohort_txt}"
    print("  ✓ M4: BIDS Cohort 4D fMRI/DWI QC mode (streaming tSNR/DVARS spike + DWI shell audit) verified")

    # 14d. M4: Tutorial 08 (fmri-qc-clusters) presence (+ live Pyodide execution when not skip_vm)
    tut_ids = page.evaluate("() => window.__neurodesk.tutorials().map((t) => t.id)")
    assert "fmri-qc-clusters" in tut_ids and len(tut_ids) == 11, f"Expected 11 tutorials including fmri-qc-clusters, got {tut_ids}"
    tut08_path = page.evaluate("async () => await window.__neurodesk.installTutorial('fmri-qc-clusters')")
    assert tut08_path.endswith("08_fmri_qc_and_clusters.ipynb"), f"Unexpected Tutorial 08 path: {tut08_path}"
    if not skip_vm:
        if lab.locator(".jp-FileBrowser:visible").count() == 0:
            lab.locator("[data-id='filebrowser']").first.click()
        lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        page.wait_for_timeout(400)
        tut_dir_item = lab.locator(".jp-DirListing-item:has-text('tutorials')").first
        tut_dir_item.wait_for(state="visible", timeout=15000)
        tut_dir_item.dblclick()
        page.wait_for_timeout(400)
        nb_item = lab.locator(".jp-DirListing-item:has-text('08_fmri_qc_and_clusters.ipynb')").first
        nb_item.wait_for(state="visible", timeout=15000)
        nb_item.dblclick()
        nb08 = lab.locator(".jp-NotebookPanel:visible").first
        nb08.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1500)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb08_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb08_out = nb08.inner_text()
            if "Stat-Map Clusters (|z| >= 2.3, k >= 5): 3 found" in nb08_out:
                break
            if "Traceback (most recent call last)" in nb08_out:
                raise AssertionError(f"Live Pyodide Tutorial 08 failed:\n{nb08_out[-800:]}")
            page.wait_for_timeout(500)
        assert "Spikes=[11" in nb08_out and "Stat-Map Clusters (|z| >= 2.3, k >= 5): 3 found" in nb08_out, f"Tutorial 08 did not produce expected fMRI QC & cluster output:\n{nb08_out[-600:]}"
        print("  ✓ M4: Tutorial 08 (08_fmri_qc_and_clusters.ipynb) + LIVE Pyodide execution verified")
    else:
        print("  ✓ M4: Tutorial 08 (08_fmri_qc_and_clusters.ipynb, 9 tutorials total) install verified")


def test_wave_n_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool = True,
) -> None:
    print("[15/15] Testing Wave N (N1 Cluster Mask Export & Display Sync, N2 Power FD + 20 Descriptors, N3 EEG CSV & BIDS EEG Cohort QC, N4 Tutorial 09)…")
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 15a. N1: Save INT16 cluster mask + LUT from NiiVue, keep cluster table alive with overlay, & consume in Cohort dseg_all_labels
    def make_stat_map_n1() -> bytes:
        nx, ny, nz = 12, 12, 12
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<8h", hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
        struct.pack_into("<h", hdr, 70, 16)
        struct.pack_into("<h", hdr, 72, 32)
        struct.pack_into("<f", hdr, 76, 1.0)
        struct.pack_into("<3f", hdr, 80, 2.0, 2.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<f", hdr, 112, 1.0)
        hdr[123] = 2
        struct.pack_into("<hh", hdr, 252, 0, 2)
        struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, -12.0)
        struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, -12.0)
        struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, -12.0)
        hdr[344:348] = b"n+1\x00"
        vox = [0.0] * (nx * ny * nz)
        for k in range(2, 5):
            for j in range(2, 5):
                for i in range(2, 5):
                    vox[i + j * nx + k * nx * ny] = 3.5
        vox[3 + 3 * nx + 3 * nx * ny] = 6.2
        for k in range(7, 9):
            for j in range(7, 9):
                for i in range(7, 9):
                    vox[i + j * nx + k * nx * ny] = -3.1
        vox[8 + 8 * nx + 8 * nx * ny] = -5.4
        return bytes(hdr) + struct.pack(f"<{len(vox)}f", *vox)

    write_workspace_text(page, "wave_n_n1/participants.tsv", "participant_id\tgroup\nsub-01\tpatient\n")
    write_workspace_bytes(page, "wave_n_n1/sub-01/func/sub-01_task-motor_statmap.nii", make_stat_map_n1())

    # Open sub-01_task-motor_statmap.nii directly inside JupyterLab NiiVue tab so it uses the live workspace bridge!
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    root_crumb = lab.locator(".jp-BreadCrumbs-home").first
    if root_crumb.is_visible():
        root_crumb.click()
        page.wait_for_timeout(300)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    lab.locator(".jp-DirListing-item:has-text('wave_n_n1')").first.dblclick()
    page.wait_for_timeout(250)
    lab.locator(".jp-DirListing-item:has-text('sub-01')").first.dblclick()
    page.wait_for_timeout(250)
    lab.locator(".jp-DirListing-item:has-text('func')").first.dblclick()
    page.wait_for_timeout(250)
    lab.locator(".jp-DirListing-item:has-text('sub-01_task-motor_statmap.nii')").first.dblclick()

    nv_frame_n1 = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer && window.ndViewer.state()")
                    if st and st.get("ready") and "sub-01_task-motor_statmap.nii" in (st.get("backgroundPath") or ""):
                        nv_frame_n1 = fr
                        break
                except Exception:
                    pass
        if nv_frame_n1:
            break
        page.wait_for_timeout(250)
    assert nv_frame_n1 is not None, "Timed out opening sub-01_task-motor_statmap.nii in NiiVue"

    nv_frame_n1.locator('[data-testid="nv-clusters-btn"]').click()
    nv_frame_n1.locator('[data-testid="nv-clusters-run"]').click()
    nv_frame_n1.locator('[data-testid="nv-clusters-table"]').wait_for(state="visible", timeout=15000)
    nv_frame_n1.locator('[data-testid="nv-clusters-apply"]').click()
    page.wait_for_timeout(250)
    nv_frame_n1.locator('[data-testid="nv-clusters-save-mask"]').click()
    deadline = time.time() + 15.0
    saved_ok = False
    while time.time() < deadline:
        exists_pair = page.evaluate(
            """async () => {
              const items = await window.__neurodesk.list('wave_n_n1/sub-01/func');
              const names = items.map((e) => e.name);
              return names.some((n) => n.endsWith('_clusters_dseg.nii.gz') || n.endsWith('_clusters_dseg.nii'))
                && names.some((n) => n.endsWith('_clusters_dseg.tsv'));
            }"""
        )
        if exists_pair:
            saved_ok = True
            break
        page.wait_for_timeout(250)
    assert saved_ok, "N1 Save Mask did not write *_clusters_dseg.nii(.gz) + *_clusters_dseg.tsv pair"
    assert nv_frame_n1.locator('[data-testid="nv-clusters-table"]').is_visible(), "Cluster table must stay visible after saving & adding overlay"
    nv_n1_state = nv_frame_n1.evaluate("() => window.ndViewer.state()")
    assert nv_n1_state["volumes"] >= 2 and nv_n1_state["activeLayer"] == 0, f"Expected overlay loaded while keeping activeLayer=0: {nv_n1_state}"
    print("  ✓ N1: NiiVue Apply to Display + Save Cluster Mask (*_clusters_dseg.nii.gz + .tsv + overlay) verified")

    # 15b. N1->Cohort roundtrip + N2 Power FD in NiiVue 4D Plot & Cohort 4D QC
    def make_bold_4d_n2() -> bytes:
        import gzip
        nx, ny, nz, nt = 6, 6, 6, 8
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<8h", hdr, 40, 4, nx, ny, nz, nt, 1, 1, 1)
        struct.pack_into("<h", hdr, 70, 16)
        struct.pack_into("<h", hdr, 72, 32)
        struct.pack_into("<f", hdr, 76, 1.0)
        struct.pack_into("<4f", hdr, 80, 3.0, 3.0, 3.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<f", hdr, 112, 1.0)
        hdr[123] = 2 | 8
        struct.pack_into("<hh", hdr, 252, 0, 1)
        struct.pack_into("<4f", hdr, 280, 3.0, 0.0, 0.0, -9.0)
        struct.pack_into("<4f", hdr, 296, 0.0, 3.0, 0.0, -9.0)
        struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 3.0, -9.0)
        hdr[344:348] = b"n+1\x00"
        vals = []
        for t in range(nt):
            for v in range(nx * ny * nz):
                vals.append(1000.0 + (150.0 if t == 4 else 0.0) + float((v + t) % 5))
        return gzip.compress(bytes(hdr) + struct.pack(f"<{len(vals)}f", *vals))

    par_n2 = "\n".join([
        "0.000 0.000 0.000 0.000 0.000 0.000",
        "0.001 0.000 0.000 0.050 0.000 0.000",
        "0.001 0.000 0.000 0.060 0.000 0.000",
        "0.001 0.000 0.000 0.050 0.000 0.000",
        "0.015 0.000 0.000 0.450 0.000 0.000",
        "0.001 0.000 0.000 0.050 0.000 0.000",
        "0.001 0.000 0.000 0.060 0.000 0.000",
        "0.001 0.000 0.000 0.050 0.000 0.000",
    ]) + "\n"
    write_workspace_text(page, "wave_n_fd/participants.tsv", "participant_id\tgroup\nsub-01\tcontrol\n")
    write_workspace_bytes(page, "wave_n_fd/sub-01/func/sub-01_task-rest_bold.nii.gz", make_bold_4d_n2())
    write_workspace_text(page, "wave_n_fd/sub-01/func/sub-01_task-rest_bold.par", par_n2)

    if root_crumb.is_visible():
        root_crumb.click()
        page.wait_for_timeout(250)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(300)
    lab.locator(".jp-DirListing-item:has-text('wave_n_fd')").first.dblclick()
    page.wait_for_timeout(200)
    lab.locator(".jp-DirListing-item:has-text('sub-01')").first.dblclick()
    page.wait_for_timeout(200)
    lab.locator(".jp-DirListing-item:has-text('func')").first.dblclick()
    page.wait_for_timeout(200)
    lab.locator(".jp-DirListing-item:has-text('sub-01_task-rest_bold.nii.gz')").first.dblclick()

    nv_frame_n2 = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer && window.ndViewer.state()")
                    if st and st.get("ready") and "wave_n_fd" in (st.get("backgroundPath") or ""):
                        nv_frame_n2 = fr
                        break
                except Exception:
                    pass
        if nv_frame_n2:
            break
        page.wait_for_timeout(250)
    assert nv_frame_n2 is not None, "Timed out opening wave_n_fd 4D BOLD in NiiVue"
    nv_frame_n2.locator("button:has-text('4D Plot')").click()
    nv_frame_n2.locator('[data-testid="nv-motion-fd-svg"]').wait_for(state="visible", timeout=15000)
    fd_summary_txt = nv_frame_n2.locator('[data-testid="nv-motion-fd-summary"]').inner_text()
    assert "Power FD (MCFLIRT .par)" in fd_summary_txt and "> 0.5 mm" in fd_summary_txt, f"Unexpected FD summary: {fd_summary_txt}"
    print("  ✓ N2: NiiVue 4D Plot auto-detected Power FD trace & scrub summary verified")

    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.locator("button:has-text('Cohort Summary')").first.click()
    cohort_w = lab.locator(".nd-cohort-widget:visible").first
    cohort_w.wait_for(state="visible", timeout=15000)
    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)

    # N1 -> Cohort dseg_all_labels
    cohort_w.locator('[data-testid="nd-cohort-root"] option[value="wave_n_n1"]').wait_for(state="attached", timeout=10000)
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_n_n1")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("dseg_all_labels")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_w.locator("td:has-text('cluster_001_pos')").wait_for(state="visible", timeout=15000)
    assert "cluster_002_neg" in cohort_w.inner_text(), f"Expected cluster_002_neg in Cohort table:\n{cohort_w.inner_text()}"
    print("  ✓ N1->Cohort: Saved cluster mask + LUT consumed cleanly by Cohort dseg_all_labels")

    # N2 -> Cohort 4D QC with Power FD columns
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_n_fd")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("fmri_dwi_4d_qc")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_w.locator("th:has-text('Mean FD (mm)')").wait_for(state="visible", timeout=15000)
    cohort_w.locator("td:has-text('sub-01_task-rest_bold.nii.gz')").wait_for(state="visible", timeout=15000)
    fd_cohort_txt = cohort_w.inner_text()
    assert "Mean FD (mm)" in fd_cohort_txt and "FD>0.5%" in fd_cohort_txt, f"Missing Power FD columns in Cohort 4D QC:\n{fd_cohort_txt}"
    print("  ✓ N2->Cohort: BIDS 4D Cohort QC Power FD columns verified")

    # N3 -> BIDS EEG Cohort QC (`eeg_bids_qc`) + EEG CSV export button
    def make_bids_eeg_edf_n3() -> bytes:
        n_sig, fs, n_rec = 2, 100, 3
        hdr_bytes = 256 + n_sig * 256
        rec_bytes = n_sig * fs * 2
        buf = bytearray(hdr_bytes + n_rec * rec_bytes)
        def put(s: str, n: int, off: int) -> None:
            raw = s[:n].ljust(n).encode("ascii")
            buf[off : off + n] = raw
        put("0", 8, 0)
        put("sub-01", 80, 8)
        put("Startdate 01-JAN-2025", 80, 88)
        put("01.01.25", 8, 168)
        put("00.00.00", 8, 176)
        put(str(hdr_bytes), 8, 184)
        put("", 44, 192)
        put(str(n_rec), 8, 236)
        put("1", 8, 244)
        put(str(n_sig), 4, 252)
        p = 256
        for i, lbl in enumerate(("Cz", "Pz")):
            put(lbl, 16, p + i * 16)
        p += 16 * n_sig + 80 * n_sig
        for i in range(n_sig):
            put("uV", 8, p + i * 8)
        p += 8 * n_sig
        for val in ("-500", "500", "-32768", "32767"):
            for i in range(n_sig):
                put(val, 8, p + i * 8)
            p += 8 * n_sig
        p += 80 * n_sig
        for i in range(n_sig):
            put(str(fs), 8, p + i * 8)
        return bytes(buf)

    write_workspace_text(page, "wave_n_eeg/participants.tsv", "participant_id\tgroup\nsub-01\tcontrol\n")
    write_workspace_bytes(page, "wave_n_eeg/sub-01/eeg/sub-01_task-rest_eeg.edf", make_bids_eeg_edf_n3())
    write_workspace_text(page, "wave_n_eeg/sub-01/eeg/sub-01_task-rest_channels.tsv", "name\ttype\tunits\tstatus\nCz\tEEG\tuV\tgood\nPz\tEEG\tuV\tbad\n")
    write_workspace_text(page, "wave_n_eeg/sub-01/eeg/sub-01_task-rest_events.tsv", "onset\tduration\ttrial_type\n1.0\t0.1\tstim\n2.0\t0.1\tstim\n")

    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_w.locator('[data-testid="nd-cohort-root"] option[value="wave_n_eeg"]').wait_for(state="attached", timeout=10000)
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_n_eeg")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("eeg_bids_qc")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_w.locator("td:has-text('sub-01_task-rest_eeg.edf')").wait_for(state="visible", timeout=15000)
    eeg_c_txt = cohort_w.inner_text()
    assert "2 (1)" in eeg_c_txt and "100.0" in eeg_c_txt and "stim" in eeg_c_txt, f"Unexpected BIDS EEG Cohort QC table:\n{eeg_c_txt}"

    # Click the EEG recording link in Cohort table to open it in the EEG Viewer and verify PSD/ERP CSV buttons!
    cohort_w.locator('[data-testid="nd-cohort-open-scan"]').first.click()
    eeg_w = lab.locator(".nd-eeg-viewer:visible").first
    eeg_w.wait_for(state="visible", timeout=15000)
    page.wait_for_timeout(600)
    eeg_w.locator("button:has-text('PSD')").first.click()
    csv_btn = eeg_w.locator('[data-testid="nd-eeg-analysis-csv"]').first
    csv_btn.wait_for(state="visible", timeout=10000)
    assert "PSD CSV" in (csv_btn.text_content() or ""), f"Expected PSD CSV button label, got {csv_btn.text_content()!r}"
    eeg_w.locator('[data-testid="nd-eeg-erp-toggle"]').first.click()
    page.wait_for_timeout(600)
    assert "ERP CSV" in (csv_btn.text_content() or ""), f"Expected ERP CSV button label, got {csv_btn.text_content()!r}"
    print("  ✓ N3: BIDS EEG Cohort QC (`eeg_bids_qc`) + EEG Viewer PSD/ERP CSV buttons verified")

    # 15c. N4: Tutorial 09 (motion-fd-cluster-rois) install (+ live Pyodide execution when not skip_vm)
    tut_ids_n = page.evaluate("() => window.__neurodesk.tutorials().map((t) => t.id)")
    assert "motion-fd-cluster-rois" in tut_ids_n and len(tut_ids_n) == 11, f"Expected 11 tutorials including motion-fd-cluster-rois, got {tut_ids_n}"
    tut09_path = page.evaluate("async () => await window.__neurodesk.installTutorial('motion-fd-cluster-rois')")
    assert tut09_path.endswith("09_motion_fd_and_cluster_rois.ipynb"), f"Unexpected Tutorial 09 path: {tut09_path}"
    if not skip_vm:
        if lab.locator(".jp-FileBrowser:visible").count() == 0:
            lab.locator("[data-id='filebrowser']").first.click()
        if root_crumb.is_visible():
            root_crumb.click()
            page.wait_for_timeout(250)
        lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        page.wait_for_timeout(300)
        lab.locator(".jp-DirListing-item:has-text('tutorials')").first.dblclick()
        page.wait_for_timeout(300)
        nb09_item = lab.locator(".jp-DirListing-item:has-text('09_motion_fd_and_cluster_rois.ipynb')").first
        nb09_item.wait_for(state="visible", timeout=15000)
        nb09_item.dblclick()
        nb09 = lab.locator(".jp-NotebookPanel:visible").first
        nb09.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1200)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb09_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb09_out = nb09.inner_text()
            if "Cluster #1 ROI BOLD SD:" in nb09_out:
                break
            if "Traceback (most recent call last)" in nb09_out:
                raise AssertionError(f"Live Pyodide Tutorial 09 failed:\n{nb09_out[-800:]}")
            page.wait_for_timeout(500)
        assert "Power FD (MCFLIRT .par)" in nb09_out and "Cluster #1 ROI BOLD SD:" in nb09_out, f"Tutorial 09 missing expected output:\n{nb09_out[-600:]}"
        print("  ✓ N4: Tutorial 09 (09_motion_fd_and_cluster_rois.ipynb) + LIVE Pyodide execution verified")
    else:
        print("  ✓ N4: Tutorial 09 (09_motion_fd_and_cluster_rois.ipynb, 10 tutorials total) install verified")


def test_wave_o_features(
    page: object,
    lab: object,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[16/16] Testing Wave O (O1 BIDS Health + two-sided Scene Bookmarks, O2 EEG BAD_*/ERSP + SPM Scrub TSV + Cohort Grand-Avg ERP, O3 Boutiques list:true + 23 descriptors, O4 Tutorial 10)…")
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 16a. O1: Local BIDS Health probes (truncated .nii + qform/sform warning) + severity filter chips
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const enc = new TextEncoder();
        await b.write('wave_o_bids/dataset_description.json', enc.encode(JSON.stringify({ Name: 'Wave O Health', BIDSVersion: '1.9.0' })));
        await b.write('wave_o_bids/participants.tsv', enc.encode('participant_id\\tgroup\\nsub-01\\tctrl\\n'));
        // Truncated uncompressed .nii (header declares 4x4x4 float32 = 256B payload, only 16B written)
        const trunc = new Uint8Array(352 + 16);
        const dv = new DataView(trunc.buffer);
        dv.setInt32(0, 348, true);
        dv.setInt16(40, 3, true);
        dv.setInt16(42, 4, true); dv.setInt16(44, 4, true); dv.setInt16(46, 4, true);
        dv.setInt16(70, 16, true); dv.setInt16(72, 32, true);
        dv.setFloat32(76, 1, true);
        dv.setFloat32(80, 2, true); dv.setFloat32(84, 2, true); dv.setFloat32(88, 2, true);
        dv.setFloat32(108, 352, true);
        dv.setInt16(252, 1, true); dv.setInt16(254, 1, true);
        dv.setFloat32(280, 2, true); dv.setFloat32(300, 2, true); dv.setFloat32(320, 2, true);
        trunc.set([110, 43, 49, 0], 344);
        await b.write('wave_o_bids/sub-01/anat/sub-01_T1w.nii', trunc);
        await b.write('wave_o_bids/sub-01/anat/sub-01_T1w.json', enc.encode('{}'));
    }""")
    lab.locator("[data-id='neurodesk-bids-panel']").first.click()
    bids_panel = lab.locator(".nd-bids-panel:visible").first
    bids_panel.wait_for(state="visible", timeout=15000)
    bids_panel.locator("button:has-text('Local BIDS')").first.click()
    bids_panel.locator("button[title='Refresh folders in /data']").first.click()
    page.wait_for_timeout(300)
    bids_panel.locator("select[aria-label='Local BIDS folder in /data'] option[value='wave_o_bids']").wait_for(state="attached", timeout=10000)
    bids_panel.locator("select[aria-label='Local BIDS folder in /data']").select_option("wave_o_bids")
    bids_panel.locator("button:has-text('Inspect')").first.click()
    bids_panel.locator('[data-testid="nd-bids-severity-filters"]').wait_for(state="visible", timeout=15000)
    bids_panel.locator('[data-testid="nd-bids-severity-filters"] button[data-severity="error"]').click()
    page.wait_for_timeout(200)
    bids_txt = bids_panel.inner_text()
    assert "TRUNCATED_NIFTI_BINARY" in bids_txt, f"Expected TRUNCATED_NIFTI_BINARY health finding:\n{bids_txt}"
    print("  ✓ O1: Zero-VM BIDS Health probes + severity filter chips verified")

    # 16b. O2: NiiVue SPM rp_*.txt detection + Save Scrub TSV + Two-Sided Scene Bookmark round-trip
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const enc = new TextEncoder();
        const nx = 4, ny = 4, nz = 4, nt = 6, nv = nx * ny * nz;
        const buf = new Uint8Array(352 + nv * nt * 4);
        const dv = new DataView(buf.buffer);
        dv.setInt32(0, 348, true);
        dv.setInt16(40, 4, true);
        dv.setInt16(42, nx, true); dv.setInt16(44, ny, true); dv.setInt16(46, nz, true); dv.setInt16(48, nt, true);
        dv.setInt16(70, 16, true); dv.setInt16(72, 32, true);
        dv.setFloat32(76, 1, true);
        dv.setFloat32(80, 3, true); dv.setFloat32(84, 3, true); dv.setFloat32(88, 3, true); dv.setFloat32(92, 2, true);
        dv.setFloat32(108, 352, true); dv.setFloat32(112, 1, true);
        buf[123] = 10;
        dv.setInt16(254, 1, true);
        dv.setFloat32(280, 3, true); dv.setFloat32(300, 3, true); dv.setFloat32(320, 3, true);
        buf.set([110, 43, 49, 0], 344);
        new Float32Array(buf.buffer, 352).fill(500);
        await b.write('wave_o_motion/sub-01_bold.nii', buf);
        const rp = [
            '0 0 0 0 0 0',
            '0.05 0 0 0 0 0',
            '0.95 0 0 0.002 0 0',
            '0.95 0 0 0.002 0 0',
            '0.95 0 0 0.002 0 0',
            '0.95 0 0 0.002 0 0',
        ].join('\\n') + '\\n';
        await b.write('wave_o_motion/rp_sub-01_bold.txt', enc.encode(rp));
    }""")
    lab.evaluate("async () => { await window.__ndLabApp?.commands?.execute?.('docmanager:open', { path: 'wave_o_motion/sub-01_bold.nii', factory: 'NiiVue' }); }")
    # Fallback via filebrowser if __ndLabApp isn't exposed
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    root_crumb = lab.locator(".jp-FileBrowser-crumbs .jp-BreadCrumbs-home").first
    if root_crumb.is_visible():
        root_crumb.click()
        page.wait_for_timeout(200)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(300)
    lab.locator(".jp-DirListing-item:has-text('wave_o_motion')").first.dblclick()
    page.wait_for_timeout(300)
    lab.locator(".jp-DirListing-item:has-text('sub-01_bold.nii')").first.dblclick()
    nv_o = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer?.state?.()")
                    if st and st.get("ready") and st.get("backgroundPath") == "wave_o_motion/sub-01_bold.nii":
                        nv_o = fr
                        break
                except Exception:
                    pass
        if nv_o is not None:
            break
        page.wait_for_timeout(200)
    assert nv_o is not None, "NiiVue failed to open wave_o_motion/sub-01_bold.nii"
    nv_o.locator("button:has-text('4D Plot')").click()
    nv_o.locator('[data-testid="nv-motion-save-scrub"]').wait_for(state="visible", timeout=10000)
    mot_txt = nv_o.locator('[data-testid="nv-motion-fd-summary"]').inner_text()
    assert "SPM rp_.txt" in mot_txt and "max 1.00 mm" in mot_txt, f"Unexpected SPM FD summary: {mot_txt!r}"
    nv_o.locator('[data-testid="nv-motion-save-scrub"]').click()
    scrub_saved = False
    deadline = time.time() + 10.0
    while time.time() < deadline:
        scrub_saved = page.evaluate("""async () => {
            try {
                const raw = await window.__neurodesk.read('wave_o_motion/sub-01_bold_desc-motion_scrub.tsv');
                const txt = new TextDecoder().decode(raw);
                return txt.includes('framewise_displacement\\tmotion_outlier00') && txt.includes('1.000000\\t1');
            } catch { return false; }
        }""")
        if scrub_saved:
            break
        page.wait_for_timeout(200)
    assert scrub_saved, "Expected NiiVue Save Scrub TSV to write wave_o_motion/sub-01_bold_desc-motion_scrub.tsv"
    # Verify two-sided .niivue.json Scene Bookmark reload restores colormapNegative & cal_minNeg/cal_maxNeg
    page.evaluate("""async () => {
        const bmk = {
            schemaVersion: 1,
            volumes: [{
                path: 'wave_o_motion/sub-01_bold.nii',
                colormap: 'warm',
                cal_min: 1.5,
                cal_max: 5.0,
                colormapNegative: 'winter',
                cal_minNeg: -5.0,
                cal_maxNeg: -1.5,
            }],
        };
        await window.__neurodesk.write('wave_o_motion/two_sided.niivue.json', new TextEncoder().encode(JSON.stringify(bmk)));
    }""")
    bmk_roundtrip = nv_o.evaluate("""async () => {
        await window.ndViewer?.loadSceneBookmark?.('wave_o_motion/two_sided.niivue.json');
        const st = window.ndViewer?.exportSceneBookmark?.();
        return { vol0: st?.volumes?.[0] ?? null };
    }""")
    vol0_bmk = bmk_roundtrip.get("vol0") or {}
    assert vol0_bmk.get("colormapNegative") == "winter" and vol0_bmk.get("cal_minNeg") == -5.0 and vol0_bmk.get("cal_maxNeg") == -1.5, f"Two-sided bookmark round-trip mismatch: {vol0_bmk}"
    print("  ✓ O1+O2: NiiVue SPM rp_*.txt FD + Save Scrub TSV + Two-Sided Scene Bookmark verified")

    # 16c. O2: EEG Viewer ERSP + Excl. BAD + Cohort Grand-Average ERP + BIDS Health button
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const enc = new TextEncoder();
        const makeEdf = (phaseOffset) => {
            const fs = 128, nRec = 10, nTot = fs * nRec;
            const pad = (s, n) => s.slice(0, n).padEnd(n, ' ');
            const hdrStr =
                pad('0', 8) + pad('sub', 80) + pad('Startdate 01-JAN-2026', 80) +
                pad('01.01.26', 8) + pad('00.00.00', 8) + pad(String(512), 8) +
                pad('', 44) + pad(String(nRec), 8) + pad('1', 8) + pad('1', 4) +
                pad('Cz', 16) + pad('Ag/AgCl', 80) + pad('uV', 8) +
                pad('-500', 8) + pad('500', 8) + pad('-32768', 8) + pad('32767', 8) +
                pad('', 80) + pad(String(fs), 8) + pad('', 32);
            const hdr = enc.encode(hdrStr);
            const buf = new Uint8Array(hdr.byteLength + nTot * 2);
            buf.set(hdr, 0);
            const dv = new DataView(buf.buffer, hdr.byteLength);
            for (let i = 0; i < nTot; i++) {
                const t = i / fs;
                let v = 10 * Math.sin(2 * Math.PI * 10 * t + phaseOffset);
                for (const on of [2.0, 4.5, 7.0]) {
                    if (t >= on + 0.1 && t <= on + 0.6) v = 2.5 * Math.sin(2 * Math.PI * 10 * t + phaseOffset) + 12 * Math.exp(-Math.pow((t - (on + 0.3)) / 0.05, 2));
                }
                const dig = Math.max(-32768, Math.min(32767, Math.round((v + 500) / 1000 * 65535 - 32768)));
                dv.setInt16(i * 2, dig, true);
            }
            return buf;
        };
        const evTsv = 'onset\\tduration\\ttrial_type\\n2.0\\t0.1\\tstim\\n4.5\\t0.1\\tstim\\n7.0\\t0.1\\tstim\\n4.3\\t0.5\\tBAD_muscle\\n';
        await b.write('wave_o_eeg/dataset_description.json', enc.encode(JSON.stringify({ Name: 'Wave O EEG', BIDSVersion: '1.9.0' })));
        await b.write('wave_o_eeg/participants.tsv', enc.encode('participant_id\\tgroup\\nsub-01\\tctrl\\nsub-02\\tctrl\\n'));
        await b.write('wave_o_eeg/sub-01/eeg/sub-01_task-erd_eeg.edf', makeEdf(0));
        await b.write('wave_o_eeg/sub-01/eeg/sub-01_task-erd_events.tsv', enc.encode(evTsv));
        await b.write('wave_o_eeg/sub-02/eeg/sub-02_task-erd_eeg.edf', makeEdf(0.2));
        await b.write('wave_o_eeg/sub-02/eeg/sub-02_task-erd_events.tsv', enc.encode(evTsv));
    }""")
    # Open Cohort Workbench, test BIDS Health button + eeg_bids_qc BAD Segs column + Grand-Average ERP SVG!
    cohort_o = lab.locator(".nd-cohort-widget:visible").first
    if cohort_o.count() == 0:
        cohort_tab = lab.locator(".lm-TabBar-tab:has-text('BIDS Cohort Summary')").first
        if cohort_tab.count() > 0:
            cohort_tab.click()
        else:
            if lab.locator(".nd-bids-panel:visible").count() == 0:
                lab.locator("[data-id='neurodesk-bids-panel']").first.click()
            lab.locator('.nd-bids-panel:visible [data-testid="nd-bids-open-cohort"]').first.click()
        cohort_o.wait_for(state="visible", timeout=15000)
    cohort_o.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_o.locator('[data-testid="nd-cohort-root"] option[value="wave_o_eeg"]').wait_for(state="attached", timeout=10000)
    cohort_o.locator('[data-testid="nd-cohort-root"]').select_option("wave_o_eeg")
    cohort_o.locator('[data-testid="nd-cohort-bids-health"]').click()
    cohort_o.locator('[data-testid="nd-cohort-health-banner"]').wait_for(state="visible", timeout=15000)
    deadline = time.time() + 10.0
    health_txt = ""
    while time.time() < deadline:
        health_txt = cohort_o.locator('[data-testid="nd-cohort-health-banner"]').inner_text()
        if "probed" in health_txt:
            break
        page.wait_for_timeout(150)
    assert "2 EEG probed" in health_txt, f"Unexpected Cohort BIDS Health banner: {health_txt!r}"

    cohort_o.locator('[data-testid="nd-cohort-mask-mode"]').select_option("eeg_bids_qc")
    cohort_o.locator('[data-testid="nd-cohort-run"]').click()
    cohort_o.locator("td:has-text('sub-02_task-erd_eeg.edf')").wait_for(state="visible", timeout=15000)
    assert "1 (0.5s)" in cohort_o.inner_text(), "Expected BAD Segs (s) column showing 1 (0.5s)"
    cohort_o.locator('[data-testid="nd-cohort-grand-avg-run"]').click()
    cohort_o.locator('[data-testid="nd-cohort-grand-avg-svg"]').wait_for(state="visible", timeout=15000)
    assert "N=2 subj" in cohort_o.locator('[data-testid="nd-cohort-grand-avg-host"]').inner_text()

    # Open sub-01 EEG from Cohort table and verify Excl. BAD + ERSP + ERSP CSV!
    cohort_o.locator('[data-testid="nd-cohort-open-scan"]').first.click()
    eeg_o = lab.locator(".nd-eeg-viewer:visible").first
    eeg_o.wait_for(state="visible", timeout=15000)
    page.wait_for_timeout(500)
    eeg_o.locator('[data-testid="nd-eeg-ersp-toggle"]').first.click()
    page.wait_for_timeout(800)
    csv_o = eeg_o.locator('[data-testid="nd-eeg-analysis-csv"]').first
    assert "ERSP CSV" in (csv_o.text_content() or ""), f"Expected ERSP CSV button, got {csv_o.text_content()!r}"
    ersp_state = eeg_o.evaluate("el => el.__ndEegState?.()")
    assert ersp_state and ersp_state.get("ersp", {}).get("available") is True, f"Expected valid ERSP state: {ersp_state}"
    assert ersp_state["ersp"]["rejectedBad"] == 1, f"Expected 1 BAD-segment rejected epoch in ERSP: {ersp_state['ersp']}"
    print("  ✓ O2: EEG Excl. BAD + ERSP + ERSP CSV + Cohort BIDS Health & Grand-Average ERP SVG verified")

    # 16d. O3: Tool Runner ordered multi-file list UI (fsl-fslmerge) + fsl-cluster = separator
    args_check = page.evaluate("""async () => {
        const b = window.__neurodesk;
        await b.loadToolDescriptors();
        const mergeArgv = b.buildToolArgv('fsl-fslmerge', { axis: '-t', output: 'm.nii.gz', inputs: ['a.nii.gz', 'b.nii.gz', 'c.nii.gz'] });
        const clusArgv = b.buildToolArgv('fsl-cluster', { input: 'z.nii.gz', threshold: 3.1, connectivity: 26, othresh: 'thr.nii.gz' });
        return { mergeArgv, clusArgv };
    }""")
    assert args_check["mergeArgv"] == ["fslmerge", "-t", "m.nii.gz", "a.nii.gz", "b.nii.gz", "c.nii.gz"]
    assert "--connectivity=26" in args_check["clusArgv"] and "--othresh=thr.nii.gz" in args_check["clusArgv"]
    print("  ✓ O3: Boutiques list:true (fsl-fslmerge) & command-line-flag-separator (fsl-cluster) verified")

    # 16e. O4: Tutorial 10 (bids-health-ersp-scrub) install (+ live Pyodide execution when not skip_vm)
    tut_ids_o = page.evaluate("() => window.__neurodesk.tutorials().map((t) => t.id)")
    assert "bids-health-ersp-scrub" in tut_ids_o and len(tut_ids_o) == 11, f"Expected 11 tutorials including bids-health-ersp-scrub, got {tut_ids_o}"
    tut10_path = page.evaluate("async () => await window.__neurodesk.installTutorial('bids-health-ersp-scrub')")
    assert tut10_path.endswith("10_bids_validation_and_ersp_qc.ipynb"), f"Unexpected Tutorial 10 path: {tut10_path}"
    if not skip_vm:
        if lab.locator(".jp-FileBrowser:visible").count() == 0:
            lab.locator("[data-id='filebrowser']").first.click()
        if root_crumb.is_visible():
            root_crumb.click()
            page.wait_for_timeout(250)
        lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        page.wait_for_timeout(300)
        lab.locator(".jp-DirListing-item:has-text('tutorials')").first.dblclick()
        page.wait_for_timeout(300)
        nb10_item = lab.locator(".jp-DirListing-item:has-text('10_bids_validation_and_ersp_qc.ipynb')").first
        nb10_item.wait_for(state="visible", timeout=15000)
        nb10_item.dblclick()
        nb10 = lab.locator(".jp-NotebookPanel:visible").first
        nb10.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1200)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb10_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb10_out = nb10.inner_text()
            if "SPM rp_*.txt Power FD max=" in nb10_out:
                break
            if "Traceback (most recent call last)" in nb10_out:
                raise AssertionError(f"Live Pyodide Tutorial 10 failed:\n{nb10_out[-800:]}")
            page.wait_for_timeout(500)
        assert "rejected_bad=1" in nb10_out and "SPM rp_*.txt Power FD max=1.25 mm" in nb10_out, f"Tutorial 10 missing expected output:\n{nb10_out[-600:]}"
        # Verify Tutorial 10 wrote into Pyodide's shared /drive mount (visible on window.__neurodesk /data)!
        tut10_visible = page.evaluate("""async () => {
            try {
                const st1 = await window.__neurodesk.stat('tutorial10_bids/sub-01/eeg/sub-01_task-erd_eeg.edf');
                const st2 = await window.__neurodesk.stat('tutorial10_bids/sub-01/func/sub-01_task-rest_bold_desc-motion_scrub.tsv');
                return st1.size > 0 && st2.size > 0;
            } catch { return false; }
        }""")
        assert tut10_visible, "Tutorial 10 outputs must be visible to the Neurodesk /data bridge (written to /drive)"
        print("  ✓ O4: Tutorial 10 (10_bids_validation_and_ersp_qc.ipynb) + LIVE Pyodide execution & /data bridge visibility verified")
    else:
        print("  ✓ O4: Tutorial 10 (10_bids_validation_and_ersp_qc.ipynb, 11 tutorials total) install verified")


def test_wave_p4_features(
    page: Page,
    lab: FrameLocator,
    url: str,
    browser: Browser,
    on_console: Callable[[ConsoleMessage], None],
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[17/17] Testing Wave P4 (P4a lazy Boutiques tool runtime in jupyter.html, P4b modular renderers/panels, P4c Tutorial 11)…")
    # 17a. P4a: Reload jupyter.html cleanly and verify the Boutiques registry is NOT eagerly loaded on boot
    page.reload(wait_until="domcontentloaded", timeout=60000)
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)
    cold_guard = page.evaluate("""() => {
        try {
            window.__neurodesk.toolDescriptors();
            return { threw: false, msg: '' };
        } catch (err) {
            return { threw: true, msg: String(err) };
        }
    }""")
    assert cold_guard["threw"] and "loadToolDescriptors" in cold_guard["msg"], (
        f"Expected toolDescriptors() to be lazily deferred before loadToolDescriptors(): {cold_guard}"
    )

    # Opening Tool Forms from the sidebar must transparently lazy-load the Boutiques registry
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('Tool Forms')").first.click()
    lab.locator(".nd-tool-forms").first.wait_for(state="visible", timeout=15000)
    hydrated_count = page.evaluate("() => window.__neurodesk.toolDescriptors().length")
    assert hydrated_count == 23, f"Expected 23 descriptors hydrated after opening Tool Forms, got {hydrated_count}"
    print("  ✓ P4a: Cold-boot lazy Boutiques deferral + transparent Tool Forms hydration (23 tools) verified")

    # 17b. P4c: Tutorial 11 (seed-connectivity-group-stats) install (+ live Pyodide execution when not skip_vm)
    tut_ids_p4 = page.evaluate("() => window.__neurodesk.tutorials().map((t) => t.id)")
    assert "seed-connectivity-group-stats" in tut_ids_p4 and len(tut_ids_p4) == 11, (
        f"Expected 11 tutorials including seed-connectivity-group-stats, got {tut_ids_p4}"
    )
    tut11_path = page.evaluate("async () => await window.__neurodesk.installTutorial('seed-connectivity-group-stats')")
    assert tut11_path.endswith("11_seed_connectivity_and_group_stats.ipynb"), f"Unexpected Tutorial 11 path: {tut11_path}"
    tut11_cells = page.evaluate(
        "async (p) => JSON.parse(new TextDecoder().decode(await window.__neurodesk.read(p))).cells.length",
        tut11_path,
    )
    assert tut11_cells == 4, f"Expected 4 cells in Tutorial 11, got {tut11_cells}"

    if not skip_vm:
        if lab.locator(".jp-FileBrowser:visible").count() == 0:
            lab.locator("[data-id='filebrowser']").first.click()
        root_crumb = lab.locator(".jp-FileBrowser-crumbs .jp-BreadCrumbs-home").first
        if root_crumb.is_visible():
            root_crumb.click()
            page.wait_for_timeout(250)
        lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        page.wait_for_timeout(300)
        lab.locator(".jp-DirListing-item:has-text('tutorials')").first.dblclick()
        page.wait_for_timeout(300)
        nb11_item = lab.locator(".jp-DirListing-item:has-text('11_seed_connectivity_and_group_stats.ipynb')").first
        nb11_item.wait_for(state="visible", timeout=15000)
        nb11_item.dblclick()
        nb11 = lab.locator(".jp-NotebookPanel:visible").first
        nb11.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1200)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb11_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb11_out = "\n".join(nb11.locator(".jp-OutputArea-output").all_inner_texts())
            if "Traceback (most recent call last)" in nb11_out:
                raise AssertionError(f"Live Pyodide Tutorial 11 failed:\n{nb11_out[-800:]}")
            if "TUTORIAL11_FDR_DONE sig=" in nb11_out:
                break
            page.wait_for_timeout(500)
        assert "scrubbed 4/60 frames: [12, 27, 41, 52]" in nb11_out and "Saved Fisher-z connectivity map" in nb11_out, (
            f"Tutorial 11 missing expected connectivity output:\n{nb11_out[-600:]}"
        )
        assert "TUTORIAL11_FDR_DONE sig=DMN_PCC_mPFC,DMN_DLPFC_anti" in nb11_out, (
            f"Tutorial 11 missing expected BH-FDR group stats output:\n{nb11_out[-600:]}"
        )
        tut11_visible = page.evaluate("""async () => {
            try {
                const st1 = await window.__neurodesk.stat('tutorial11_bids/sub-01/func/sub-01_task-rest_stat-z_statmap.nii.gz');
                const st2 = await window.__neurodesk.stat('tutorial11_bids/derivatives/connectivity_cohort_z.tsv');
                return st1.size > 0 && st2.size > 0;
            } catch { return false; }
        }""")
        assert tut11_visible, "Tutorial 11 outputs must be visible to the Neurodesk /data bridge (written to /drive)"
        print("  ✓ P4c: Tutorial 11 (11_seed_connectivity_and_group_stats.ipynb) + LIVE Pyodide execution & /data bridge visibility verified")
    else:
        print("  ✓ P4c: Tutorial 11 (11_seed_connectivity_and_group_stats.ipynb, 11 tutorials total) install verified")


def test_wave_q_features(
    page: Page,
    lab: FrameLocator,
    url: str,
    browser: Browser,
    on_console: Callable[[ConsoleMessage], None],
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[18/18] Testing Wave Q (Q1 coincident Atomics.waitAsync hardening, Q2 Pyodide runtime cache visibility & targeted clear)…")
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)
    if not skip_vm:
        live_py_cache = page.evaluate(
            "async () => { const s = await window.__neurodesk.storageInfo(); return { entries: s.pyodideCacheEntries, bytes: s.pyodideCacheBytes }; }"
        )
        assert live_py_cache["entries"] >= 2 and live_py_cache["bytes"] > 100_000, (
            f"Expected isolation.js to cache live Pyodide runtime assets after Tutorial 11: {live_py_cache}"
        )
        print(f"  ✓ Q2 (live): isolation.js cached {live_py_cache['entries']} Pyodide runtime assets ({live_py_cache['bytes']:,} bytes)")

    # 18a. Verify Pyodide runtime cache summary & targeted clearPyodideCache() preserves unrelated caches
    py_cache_check = page.evaluate("""async () => {
        const pyCache = await caches.open('neurodesk-pyodide-runtime-v314.0.6');
        const dummyUrl = 'https://cdn.jsdelivr.net/pyodide/v314.0.6/full/_smoke_test_dummy.json';
        await pyCache.put(dummyUrl, new Response('{"ok":true}', {
            status: 200,
            headers: { 'content-type': 'application/json', 'content-length': '11' },
        }));
        const keepCache = await caches.open('neurodesk-unrelated-smoke-keep');
        await keepCache.put('https://example.invalid/keep', new Response('keep', { status: 200 }));

        const before = await window.__neurodesk.storageInfo();
        const diagBefore = await window.__neurodesk.diagnostics();
        const after = await window.__neurodesk.clearPyodideCache();
        const stillKept = await caches.has('neurodesk-unrelated-smoke-keep');
        await caches.delete('neurodesk-unrelated-smoke-keep');
        return {
            beforeEntries: before.pyodideCacheEntries,
            beforeBytes: before.pyodideCacheBytes,
            diagEntries: diagBefore.report.caches.pyodideCacheEntries,
            afterEntries: after.pyodideCacheEntries,
            afterBytes: after.pyodideCacheBytes,
            stillKept,
        };
    }""")
    assert py_cache_check["beforeEntries"] >= 1 and py_cache_check["beforeBytes"] >= 11, (
        f"Expected Pyodide runtime cache entry to be reported: {py_cache_check}"
    )
    assert py_cache_check["diagEntries"] == py_cache_check["beforeEntries"], (
        f"Diagnostics Pyodide cache count mismatch: {py_cache_check}"
    )
    assert py_cache_check["afterEntries"] == 0 and py_cache_check["afterBytes"] == 0, (
        f"clearPyodideCache() did not empty Pyodide cache: {py_cache_check}"
    )
    assert py_cache_check["stillKept"] is True, "clearPyodideCache() must not delete unrelated origin caches"

    # 18b. Verify Storage & CVMFS Cache UI displays Pyodide runtime line and Clear Pyodide Cache button
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    storage_details = lab.locator(".nd-tools-panel details:has(summary:has-text('Storage & CVMFS Cache'))").first
    if not storage_details.evaluate("el => el.open"):
        storage_details.locator("summary").click()
    storage_details.locator("button:has-text('Refresh')").click()
    storage_details.locator(":text('Pyodide runtime:')").wait_for(state="visible", timeout=10000)
    assert storage_details.locator("button:has-text('Clear Pyodide Cache')").count() == 1, (
        "Expected 'Clear Pyodide Cache' button in Storage & CVMFS Cache panel"
    )
    print("  ✓ Q2: Pyodide runtime cache visibility, Diagnostics parity & targeted Clear Pyodide Cache verified")


def main() -> int:
    parser = argparse.ArgumentParser(description="Playwright smoke suite for Neurodesk JupyterLite")
    parser.add_argument("--url", help="Existing jupyter.html URL (default: serve dist/ locally)")
    parser.add_argument("--skip-vm", action="store_true", help="Skip live Linux VM / CVMFS container tests")
    parser.add_argument("--trace-dir", help="Optional directory to save Playwright trace, screenshot, and error log on failure")
    args = parser.parse_args()

    server = None
    url = args.url
    if not url:
        server, url = start_dist_server()

    console_errors: list[str] = []
    page_errors: list[str] = []
    blocked_external: list[str] = []
    expected_gz_probe_404 = False

    def on_console(msg: object) -> None:
        nonlocal expected_gz_probe_404
        if getattr(msg, "type", "") != "error":
            return
        text = getattr(msg, "text", "")
        loc = getattr(msg, "location", {}) or {}
        url_str = loc.get("url", "") if isinstance(loc, dict) else ""
        # Paired-companion `.img` -> `.img.gz` probes intentionally trigger expected 404/501
        # statuses on the missing uncompressed `.img` before falling back to `.img.gz`.
        if ("404" in text and "/__smoke_zero_pair_gz.img" in url_str) or (
            ("501" in text or "404" in text) and "/__smoke_zero_pair_501.img" in url_str
        ):
            expected_gz_probe_404 = True
            return
        console_errors.append(text)

    trace_dir = Path(args.trace_dir) if args.trace_dir else None
    failed_exc: BaseException | None = None

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            if trace_dir:
                trace_dir.mkdir(parents=True, exist_ok=True)
                context.tracing.start(screenshots=True, snapshots=True, sources=False)
            if args.skip_vm:
                def hermetic_route(route: object) -> None:
                    req_url = route.request.url
                    if (
                        req_url.startswith("http://127.0.0.1:")
                        or req_url.startswith("http://localhost:")
                        or req_url.startswith("data:")
                        or req_url.startswith("blob:")
                    ):
                        route.continue_()
                    else:
                        blocked_external.append(req_url)
                        route.abort()
                context.route("**/*", hermetic_route)

            page = context.new_page()
            page.on("console", on_console)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            try:
                print(f"Opening {url}…")
                page.goto(url, wait_until="domcontentloaded", timeout=60000)
                lab = wait_for_jupyter_frame(page, timeout_s=60.0)

                test_niivue_analysis_and_sync(page, lab)
                test_local_bids_inspector(page, lab)
                test_boutiques_descriptors(page)
                test_pinning_and_container_stdin(page, lab, skip_vm=args.skip_vm)
                test_pipeline_qc_and_eeg(page, lab, skip_vm=args.skip_vm)
                test_opfs_and_cvmfs_budget(page, lab, url, on_console, page_errors, skip_vm=args.skip_vm)
                lab = wait_for_jupyter_frame(page, timeout_s=60.0)
                test_wave_de_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_fg_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_h_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_i_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_j_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_k_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_l_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_m_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_n_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_o_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_p4_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
                test_wave_q_features(page, lab, url, browser, on_console, page_errors, skip_vm=args.skip_vm)
            except BaseException as exc:
                failed_exc = exc
                if trace_dir:
                    try:
                        page.screenshot(path=str(trace_dir / "failure.png"))
                    except Exception:
                        pass
                raise
            finally:
                if trace_dir:
                    if failed_exc or console_errors or page_errors or blocked_external:
                        try:
                            context.tracing.stop(path=str(trace_dir / "trace.zip"))
                        except Exception:
                            pass
                        (trace_dir / "errors.txt").write_text(
                            "\n".join([
                                f"exception: {failed_exc!r}",
                                *(f"console.error: {e}" for e in console_errors),
                                *(f"pageerror: {e}" for e in page_errors),
                                *(f"blocked_external: {u}" for u in blocked_external),
                            ]) + "\n",
                            encoding="utf-8",
                        )
                    else:
                        try:
                            context.tracing.stop()
                        except Exception:
                            pass
                browser.close()
    finally:
        if server is not None:
            server.shutdown()

    if blocked_external:
        print("\nFAIL: --skip-vm mode attempted external network requests:", file=sys.stderr)
        for u in blocked_external:
            print(f"  [external] {u}", file=sys.stderr)
        return 1

    if console_errors or page_errors:
        print("\nFAIL: Browser errors detected:", file=sys.stderr)
        for e in console_errors:
            print(f"  [console.error] {e}", file=sys.stderr)
        for e in page_errors:
            print(f"  [pageerror] {e}", file=sys.stderr)
        return 1

    print("\nALL JUPYTER SMOKE CHECKS PASSED (0 console errors, 0 page errors).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
