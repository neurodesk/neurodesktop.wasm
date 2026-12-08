"""Synthetic neuroimaging (NIfTI-1/2, 4D BOLD, atlas) and EEG (EDF+, BDF, BrainVision) fixtures."""

from __future__ import annotations

import math
import struct
import zlib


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
