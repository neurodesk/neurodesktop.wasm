#!/usr/bin/env python3
"""
Bake genuine anti-aliased Inter & JetBrains Mono font atlases + Cairo vector icons
into compact RLE+Base64 Ren modules for:
  1. /Users/joshua/dev/projects/r2/world/linuxemu/wm_font.ren  (WebGPU WM 2x R8 atlas)
  2. /Users/joshua/dev/projects/unkerneltest/scripts/x11-apps/term_fonts.ren  (JetBrains Mono 14px 400/600 @ 1x & 2x)
  3. /Users/joshua/dev/projects/unkerneltest/scripts/x11-apps/files_fonts.ren (Inter + JetBrains Mono + Cairo icons @ 1x & 2x)
"""
import base64
import ctypes
import math
import os
import struct
import cairo

FT_LIB = ctypes.CDLL("/opt/homebrew/lib/libfreetype.dylib")

# FreeType structures (64-bit macOS ABI)
class FT_Vector(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

class FT_BBox(ctypes.Structure):
    _fields_ = [("xMin", ctypes.c_long), ("yMin", ctypes.c_long),
                ("xMax", ctypes.c_long), ("yMax", ctypes.c_long)]

class FT_Glyph_Metrics(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_long), ("height", ctypes.c_long),
        ("horiBearingX", ctypes.c_long), ("horiBearingY", ctypes.c_long),
        ("horiAdvance", ctypes.c_long),
        ("vertBearingX", ctypes.c_long), ("vertBearingY", ctypes.c_long),
        ("vertAdvance", ctypes.c_long),
    ]

class FT_Bitmap(ctypes.Structure):
    _fields_ = [
        ("rows", ctypes.c_uint), ("width", ctypes.c_uint), ("pitch", ctypes.c_int),
        ("buffer", ctypes.POINTER(ctypes.c_ubyte)),
        ("num_grays", ctypes.c_ushort), ("pixel_mode", ctypes.c_ubyte),
        ("palette_mode", ctypes.c_ubyte), ("palette", ctypes.c_void_p),
    ]

class FT_GlyphSlotRec(ctypes.Structure):
    _fields_ = [
        ("library", ctypes.c_void_p), ("face", ctypes.c_void_p),
        ("next", ctypes.c_void_p), ("glyph_index", ctypes.c_uint),
        ("generic_data", ctypes.c_void_p), ("generic_finalizer", ctypes.c_void_p),
        ("metrics", FT_Glyph_Metrics),
        ("linearHoriAdvance", ctypes.c_long), ("linearVertAdvance", ctypes.c_long),
        ("advance", FT_Vector),
        ("format", ctypes.c_uint),
        ("bitmap", FT_Bitmap),
        ("bitmap_left", ctypes.c_int), ("bitmap_top", ctypes.c_int),
    ]

class FT_Size_Metrics(ctypes.Structure):
    _fields_ = [
        ("x_ppem", ctypes.c_ushort), ("y_ppem", ctypes.c_ushort),
        ("x_scale", ctypes.c_long), ("y_scale", ctypes.c_long),
        ("ascender", ctypes.c_long), ("descender", ctypes.c_long),
        ("height", ctypes.c_long), ("max_advance", ctypes.c_long),
    ]

class FT_SizeRec(ctypes.Structure):
    _fields_ = [
        ("face", ctypes.c_void_p),
        ("generic_data", ctypes.c_void_p), ("generic_finalizer", ctypes.c_void_p),
        ("metrics", FT_Size_Metrics),
    ]

class FT_FaceRec(ctypes.Structure):
    _fields_ = [
        ("num_faces", ctypes.c_long), ("face_index", ctypes.c_long),
        ("face_flags", ctypes.c_long), ("style_flags", ctypes.c_long),
        ("num_glyphs", ctypes.c_long), ("family_name", ctypes.c_char_p),
        ("style_name", ctypes.c_char_p),
        ("num_fixed_sizes", ctypes.c_int), ("available_sizes", ctypes.c_void_p),
        ("num_charmaps", ctypes.c_int), ("charmaps", ctypes.c_void_p),
        ("generic_data", ctypes.c_void_p), ("generic_finalizer", ctypes.c_void_p),
        ("bbox", FT_BBox),
        ("units_per_EM", ctypes.c_ushort), ("ascender", ctypes.c_short),
        ("descender", ctypes.c_short), ("height", ctypes.c_short),
        ("max_advance_width", ctypes.c_short), ("max_advance_height", ctypes.c_short),
        ("underline_position", ctypes.c_short), ("underline_thickness", ctypes.c_short),
        ("glyph", ctypes.POINTER(FT_GlyphSlotRec)),
        ("size", ctypes.POINTER(FT_SizeRec)),
    ]

FT_LIB.FT_Init_FreeType.argtypes = [ctypes.POINTER(ctypes.c_void_p)]
FT_LIB.FT_New_Face.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.POINTER(ctypes.POINTER(FT_FaceRec))]
FT_LIB.FT_Set_Pixel_Sizes.argtypes = [ctypes.POINTER(FT_FaceRec), ctypes.c_uint, ctypes.c_uint]
FT_LIB.FT_Get_Char_Index.argtypes = [ctypes.POINTER(FT_FaceRec), ctypes.c_ulong]
FT_LIB.FT_Get_Char_Index.restype = ctypes.c_uint
FT_LIB.FT_Load_Glyph.argtypes = [ctypes.POINTER(FT_FaceRec), ctypes.c_uint, ctypes.c_int32]

FT_LOAD_RENDER = 1 << 2
FT_LOAD_TARGET_LIGHT = 1 << 16

ft_lib = ctypes.c_void_p()
assert FT_LIB.FT_Init_FreeType(ctypes.byref(ft_lib)) == 0

FONT_DIR = "/Users/joshua/dev/projects/unkerneltest/scripts/x11-apps/fonts"
INTER_REG = os.path.join(FONT_DIR, "Inter-Regular.ttf")
INTER_MED = os.path.join(FONT_DIR, "Inter-Medium.ttf")
INTER_SEMI = os.path.join(FONT_DIR, "Inter-SemiBold.ttf")
JBM_REG = os.path.join(FONT_DIR, "JetBrainsMono-Regular.ttf")
JBM_SEMI = os.path.join(FONT_DIR, "JetBrainsMono-SemiBold.ttf")

# Rich UTF-8 codepoint tables
COMMON_EXTRA = [
    0x25A1,  # □ fallback
    0x00A0, 0x00B0, 0x00B1, 0x00B5, 0x00B7, 0x00D7, 0x00F7,
    0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2026,
    0x03B1, 0x03B2, 0x03B3, 0x03B4, 0x03BB, 0x03BC, 0x03C0, 0x03C3, 0x03A9,
    0x2190, 0x2191, 0x2192, 0x2193, 0x2713, 0x2717,
    # Accented Latin
    0x00C0, 0x00C1, 0x00C2, 0x00C4, 0x00C7, 0x00C8, 0x00C9, 0x00CA, 0x00CB,
    0x00CD, 0x00D1, 0x00D3, 0x00D6, 0x00DA, 0x00DC, 0x00DF,
    0x00E0, 0x00E1, 0x00E2, 0x00E3, 0x00E4, 0x00E5, 0x00E7, 0x00E8, 0x00E9,
    0x00EA, 0x00EB, 0x00EC, 0x00ED, 0x00EE, 0x00EF, 0x00F1, 0x00F2, 0x00F3,
    0x00F4, 0x00F5, 0x00F6, 0x00F8, 0x00F9, 0x00FA, 0x00FB, 0x00FC, 0x00FF,
]

TERM_BOX = [
    0x2500, 0x2502, 0x250C, 0x2510, 0x2514, 0x2518, 0x251C, 0x2524, 0x252C, 0x2534, 0x253C,
    0x2550, 0x2551, 0x2554, 0x2557, 0x255A, 0x255D, 0x2560, 0x2563, 0x2566, 0x2569, 0x256C,
    0x2580, 0x2584, 0x2588, 0x258C, 0x2590, 0x2591, 0x2592, 0x2593,
]

UI_CPS = list(range(32, 127)) + COMMON_EXTRA
TERM_CPS = list(range(32, 127)) + COMMON_EXTRA + TERM_BOX


def rle_encode(raw: bytes) -> bytes:
    """Compact byte RLE:
       0x00..0x7F: literal run of (b + 1) bytes? Wait — simple & ultra-fast:
       Bit 7 set (0x80 | count): repeat next byte (count + 3) times (count in 0..127 -> 3..130)
       Bit 7 clear (0x00 | count): literal run of (count + 1) bytes (count in 0..127 -> 1..128)
    """
    out = bytearray()
    n = len(raw)
    i = 0
    while i < n:
        # Check for run of >= 3 identical bytes
        b = raw[i]
        run = 1
        while i + run < n and raw[i + run] == b and run < 130:
            run += 1
        if run >= 3:
            out.append(0x80 | (run - 3))
            out.append(b)
            i += run
        else:
            start = i
            lit = 0
            while i < n and lit < 128:
                # Stop literal if >= 3 identical bytes start here
                if i + 2 < n and raw[i] == raw[i + 1] == raw[i + 2]:
                    break
                i += 1
                lit += 1
            out.append(lit - 1)
            out.extend(raw[start:start + lit])
    return bytes(out)


def rasterize_font(ttf_path: str, px_size: int, codepoints: list[int], fixed_advance: int = 0):
    face = ctypes.POINTER(FT_FaceRec)()
    assert FT_LIB.FT_New_Face(ft_lib, ttf_path.encode(), 0, ctypes.byref(face)) == 0
    assert FT_LIB.FT_Set_Pixel_Sizes(face, 0, px_size) == 0

    metrics = face.contents.size.contents.metrics
    ascender = int(round(metrics.ascender / 64.0))
    descender = int(round(metrics.descender / 64.0))
    line_h = int(round(metrics.height / 64.0))

    glyphs = []
    for cp in codepoints:
        gi = FT_LIB.FT_Get_Char_Index(face, cp)
        if gi == 0 and cp != 0x25A1:
            # Fallback to space for NBSP, or box for missing
            if cp == 0x00A0:
                gi = FT_LIB.FT_Get_Char_Index(face, 32)
            else:
                gi = FT_LIB.FT_Get_Char_Index(face, 0x25A1)
        assert FT_LIB.FT_Load_Glyph(face, gi, FT_LOAD_RENDER | FT_LOAD_TARGET_LIGHT) == 0
        slot = face.contents.glyph.contents
        bm = slot.bitmap
        w = int(bm.width)
        h = int(bm.rows)
        pitch = int(bm.pitch)
        adv = fixed_advance if fixed_advance > 0 else int(round(slot.advance.x / 64.0))
        left = int(slot.bitmap_left)
        top = int(slot.bitmap_top)
        pix = bytearray(w * h)
        if w > 0 and h > 0 and bm.buffer:
            for y in range(h):
                row_off = y * pitch
                for x in range(w):
                    pix[y * w + x] = bm.buffer[row_off + x]
        glyphs.append({
            "cp": cp, "adv": adv, "left": left, "top": top,
            "w": w, "h": h, "pix": bytes(pix),
        })
    return {
        "px_size": px_size, "ascender": ascender, "descender": descender,
        "line_h": line_h, "glyphs": glyphs,
    }


def render_cairo_alpha(size: int, draw_fn) -> bytes:
    surf = cairo.ImageSurface(cairo.FORMAT_A8, size, size)
    ctx = cairo.Context(surf)
    ctx.set_antialias(cairo.ANTIALIAS_BEST)
    ctx.set_source_rgba(1, 1, 1, 1)
    draw_fn(ctx, size)
    surf.flush()
    stride = surf.get_stride()
    data = surf.get_data()
    out = bytearray(size * size)
    for y in range(size):
        out[y * size:(y + 1) * size] = data[y * stride:y * stride + size]
    return bytes(out)


def render_cairo_rgba(size: int, draw_fn) -> bytes:
    """Returns straight-alpha RGBA bytes (un-premultiplied from Cairo ARGB32)."""
    surf = cairo.ImageSurface(cairo.FORMAT_ARGB32, size, size)
    ctx = cairo.Context(surf)
    ctx.set_antialias(cairo.ANTIALIAS_BEST)
    draw_fn(ctx, size)
    surf.flush()
    stride = surf.get_stride()
    data = surf.get_data()
    out = bytearray(size * size * 4)
    for y in range(size):
        for x in range(size):
            off = y * stride + x * 4
            # Little-endian Cairo ARGB32 is [B, G, R, A] premultiplied
            b, g, r, a = data[off], data[off + 1], data[off + 2], data[off + 3]
            if a > 0 and a < 255:
                r = min(255, int(round(r * 255.0 / a)))
                g = min(255, int(round(g * 255.0 / a)))
                b = min(255, int(round(b * 255.0 / a)))
            dst = (y * size + x) * 4
            out[dst] = r
            out[dst + 1] = g
            out[dst + 2] = b
            out[dst + 3] = a
    return bytes(out)


def rounded_rect_path(ctx, x, y, w, h, r):
    ctx.new_sub_path()
    ctx.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    ctx.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    ctx.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    ctx.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    ctx.close_path()


# ---------- Icon definitions (drawn in normalized 24x24 viewBox) ----------
def icon_terminal(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.8)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    rounded_rect_path(ctx, 2.5, 4.0, 19.0, 16.0, 2.6)
    ctx.stroke()
    ctx.move_to(6.5, 9.5)
    ctx.line_to(10.0, 12.5)
    ctx.line_to(6.5, 15.5)
    ctx.stroke()
    ctx.move_to(12.5, 15.5)
    ctx.line_to(17.5, 15.5)
    ctx.stroke()

def icon_files_outline(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.8)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(3.0, 6.5)
    ctx.arc(5.2, 6.5, 2.2, math.pi, 1.5 * math.pi)
    ctx.line_to(9.5, 4.3)
    ctx.line_to(11.6, 7.0)
    ctx.line_to(18.8, 7.0)
    ctx.arc(18.8, 9.2, 2.2, -0.5 * math.pi, 0)
    ctx.line_to(21.0, 17.3)
    ctx.arc(18.8, 17.3, 2.2, 0, 0.5 * math.pi)
    ctx.line_to(5.2, 19.5)
    ctx.arc(5.2, 17.3, 2.2, 0.5 * math.pi, math.pi)
    ctx.close_path()
    ctx.stroke()

def icon_cube(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.8)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(12.0, 2.8)
    ctx.line_to(20.0, 7.3)
    ctx.line_to(20.0, 16.7)
    ctx.line_to(12.0, 21.2)
    ctx.line_to(4.0, 16.7)
    ctx.line_to(4.0, 7.3)
    ctx.close_path()
    ctx.stroke()
    ctx.move_to(4.0, 7.3)
    ctx.line_to(12.0, 11.8)
    ctx.line_to(20.0, 7.3)
    ctx.stroke()
    ctx.move_to(12.0, 11.8)
    ctx.line_to(12.0, 21.2)
    ctx.stroke()

def icon_window(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.8)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    rounded_rect_path(ctx, 3.0, 4.0, 18.0, 16.0, 2.4)
    ctx.stroke()
    ctx.move_to(3.0, 9.0)
    ctx.line_to(21.0, 9.0)
    ctx.stroke()

def icon_back(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(2.0)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(15.0, 5.5)
    ctx.line_to(8.5, 12.0)
    ctx.line_to(15.0, 18.5)
    ctx.stroke()

def icon_forward(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(2.0)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(9.0, 5.5)
    ctx.line_to(15.5, 12.0)
    ctx.line_to(9.0, 18.5)
    ctx.stroke()

def icon_up(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(2.0)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(12.0, 19.0)
    ctx.line_to(12.0, 5.5)
    ctx.stroke()
    ctx.move_to(6.5, 11.0)
    ctx.line_to(12.0, 5.5)
    ctx.line_to(17.5, 11.0)
    ctx.stroke()

def icon_refresh(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(2.0)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.arc(12.0, 12.0, 6.8, -0.35 * math.pi, 1.35 * math.pi)
    ctx.stroke()
    ctx.move_to(18.6, 5.2)
    ctx.line_to(18.6, 9.6)
    ctx.line_to(14.2, 9.6)
    ctx.stroke()

def icon_chevron_right(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(2.2)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(9.0, 6.0)
    ctx.line_to(15.0, 12.0)
    ctx.line_to(9.0, 18.0)
    ctx.stroke()

def icon_chevron_up(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(2.4)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(6.5, 14.5)
    ctx.line_to(12.0, 9.0)
    ctx.line_to(17.5, 14.5)
    ctx.stroke()

def icon_database(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.9)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.save()
    ctx.translate(12.0, 6.0)
    ctx.scale(7.5, 2.8)
    ctx.arc(0, 0, 1.0, 0, 2 * math.pi)
    ctx.restore()
    ctx.stroke()
    ctx.move_to(4.5, 6.0)
    ctx.line_to(4.5, 18.0)
    ctx.stroke()
    ctx.move_to(19.5, 6.0)
    ctx.line_to(19.5, 18.0)
    ctx.stroke()
    for cy in (12.0, 18.0):
        ctx.save()
        ctx.translate(12.0, cy)
        ctx.scale(7.5, 2.8)
        ctx.arc(0, 0, 1.0, 0, math.pi)
        ctx.restore()
        ctx.stroke()

def icon_home(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.9)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(3.5, 11.2)
    ctx.line_to(12.0, 4.0)
    ctx.line_to(20.5, 11.2)
    ctx.stroke()
    ctx.move_to(5.8, 10.0)
    ctx.line_to(5.8, 19.5)
    ctx.line_to(18.2, 19.5)
    ctx.line_to(18.2, 10.0)
    ctx.stroke()
    ctx.move_to(9.8, 19.5)
    ctx.line_to(9.8, 14.0)
    ctx.line_to(14.2, 14.0)
    ctx.line_to(14.2, 19.5)
    ctx.stroke()

def icon_layers(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.9)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(12.0, 4.0)
    ctx.line_to(20.5, 8.5)
    ctx.line_to(12.0, 13.0)
    ctx.line_to(3.5, 8.5)
    ctx.close_path()
    ctx.stroke()
    ctx.move_to(3.5, 12.8)
    ctx.line_to(12.0, 17.3)
    ctx.line_to(20.5, 12.8)
    ctx.stroke()
    ctx.move_to(3.5, 16.8)
    ctx.line_to(12.0, 21.0)
    ctx.line_to(20.5, 16.8)
    ctx.stroke()

def icon_ext_drive(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.9)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    rounded_rect_path(ctx, 3.5, 5.5, 17.0, 13.0, 2.5)
    ctx.stroke()
    ctx.move_to(3.5, 13.5)
    ctx.line_to(20.5, 13.5)
    ctx.stroke()
    ctx.arc(16.5, 16.0, 1.0, 0, 2 * math.pi)
    ctx.fill()

def icon_hard_drive(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.9)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(6.2, 5.0)
    ctx.line_to(17.8, 5.0)
    ctx.line_to(20.5, 13.5)
    ctx.line_to(3.5, 13.5)
    ctx.close_path()
    ctx.stroke()
    rounded_rect_path(ctx, 3.5, 13.5, 17.0, 5.5, 1.8)
    ctx.stroke()
    ctx.arc(16.5, 16.2, 1.0, 0, 2 * math.pi)
    ctx.fill()

def icon_file_folded(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(1.8)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(6.5, 3.5)
    ctx.line_to(14.0, 3.5)
    ctx.line_to(18.5, 8.0)
    ctx.line_to(18.5, 20.5)
    ctx.line_to(6.5, 20.5)
    ctx.close_path()
    ctx.stroke()
    ctx.move_to(14.0, 3.5)
    ctx.line_to(14.0, 8.0)
    ctx.line_to(18.5, 8.0)
    ctx.stroke()

def icon_close_x(ctx, sz):
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_line_width(2.0)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.move_to(6.5, 6.5)
    ctx.line_to(17.5, 17.5)
    ctx.stroke()
    ctx.move_to(17.5, 6.5)
    ctx.line_to(6.5, 17.5)
    ctx.stroke()

def icon_folder_two_tone(ctx, sz):
    """Two-tone Neurodesk olive folder: #829F61 back tab, #A4C77E rounded front with small separation."""
    s = sz / 24.0
    ctx.scale(s, s)
    # Back tab (#829F61)
    ctx.set_source_rgba(0x82 / 255.0, 0x9F / 255.0, 0x61 / 255.0, 1.0)
    ctx.move_to(2.5, 7.0)
    ctx.arc(4.5, 7.0, 2.0, math.pi, 1.5 * math.pi)
    ctx.line_to(9.5, 5.0)
    ctx.line_to(11.3, 7.2)
    ctx.line_to(19.5, 7.2)
    ctx.arc(19.5, 9.2, 2.0, -0.5 * math.pi, 0)
    ctx.line_to(21.5, 12.0)
    ctx.line_to(2.5, 12.0)
    ctx.close_path()
    ctx.fill()
    # Front body (#A4C77E) separated by subtle gap at y=9.4
    ctx.set_source_rgba(0xA4 / 255.0, 0xC7 / 255.0, 0x7E / 255.0, 1.0)
    rounded_rect_path(ctx, 2.5, 9.3, 19.0, 10.5, 2.2)
    ctx.fill()

def icon_symlink_badge(ctx, sz):
    """Small cyan arrow badge for symlinks (#78C5C1)."""
    s = sz / 24.0
    ctx.scale(s, s)
    ctx.set_source_rgba(0x15 / 255.0, 0x15 / 255.0, 0x17 / 255.0, 0.92)
    rounded_rect_path(ctx, 11.5, 11.5, 11.0, 11.0, 3.0)
    ctx.fill()
    ctx.set_source_rgba(0x78 / 255.0, 0xC5 / 255.0, 0xC1 / 255.0, 1.0)
    ctx.set_line_width(2.0)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.move_to(14.5, 19.5)
    ctx.line_to(19.5, 14.5)
    ctx.stroke()
    ctx.move_to(15.5, 14.5)
    ctx.line_to(19.5, 14.5)
    ctx.line_to(19.5, 18.5)
    ctx.stroke()


def b64_lines(data: bytes, indent: str = "    ") -> str:
    s = base64.b64encode(data).decode("ascii")
    chunks = [s[i:i + 100] for i in range(0, len(s), 100)]
    return "\n".join(f'{indent}"{c}"' for c in chunks)


def emit_b64_concat(name: str, data: bytes) -> str:
    s = base64.b64encode(data).decode("ascii")
    if len(s) <= 100:
        return f'def {name}() -> str:\n    return "{s}"\n'
    chunks = [s[i:i + 100] for i in range(0, len(s), 100)]
    lines = [f"def {name}() -> str:"]
    lines.append("    b = ByteBuf.with_cap(" + str(len(s)) + ")")
    for c in chunks:
        lines.append(f'    b.push_str("{c}")')
    lines.append("    return b.to_str()")
    return "\n".join(lines) + "\n"


def pack_font_blob(finfo: dict) -> tuple[bytes, bytes]:
    """
    Pack glyph table & RLE bitmap payload:
      table: 14 bytes per glyph: u32 cp, i16 adv, i16 left, i16 top, u8 w, u8 h, u32 pix_off -> 16 bytes!
      header: 16 bytes: u16 count, u16 px_size, i16 ascender, i16 descender, u16 line_h, u16 pad, u32 raw_pix_len
    """
    glyphs = sorted(finfo["glyphs"], key=lambda g: g["cp"])
    pix_buf = bytearray()
    tbl = bytearray()
    for g in glyphs:
        off = len(pix_buf)
        pix_buf.extend(g["pix"])
        tbl.extend(struct.pack("<IhhhBBI", g["cp"], g["adv"], g["left"], g["top"], g["w"], g["h"], off))
    hdr = struct.pack("<HHhhHHI", len(glyphs), finfo["px_size"], finfo["ascender"], finfo["descender"], finfo["line_h"], 0, len(pix_buf))
    blob = hdr + bytes(tbl) + bytes(pix_buf)
    return blob, rle_encode(blob)


# ===========================================================================
# 1. Build WM 2x R8 Texture Atlas (Inter SemiBold 26px + 36x36 app icons)
# ===========================================================================
def build_wm_font_ren():
    f = rasterize_font(INTER_SEMI, 26, UI_CPS)
    icons = [
        ("term", 36, render_cairo_alpha(36, icon_terminal)),
        ("files", 36, render_cairo_alpha(36, icon_files_outline)),
        ("cube", 36, render_cairo_alpha(36, icon_cube)),
        ("win", 36, render_cairo_alpha(36, icon_window)),
    ]
    # Pack glyphs + icons into a 512-wide R8 atlas with 2px transparent padding
    AW = 512
    pad = 2
    cx, cy, row_h = pad, pad, 0
    placements = []
    # Place icons first
    icon_rects = []
    for name, sz, pix in icons:
        if cx + sz + pad > AW:
            cx = pad
            cy += row_h + pad
            row_h = 0
        icon_rects.append((name, cx, cy, sz, sz, pix))
        cx += sz + pad
        if sz > row_h:
            row_h = sz
    # Place glyphs sorted by codepoint
    glyphs = sorted(f["glyphs"], key=lambda g: g["cp"])
    g_entries = []
    for g in glyphs:
        w, h = g["w"], g["h"]
        if w > 0 and h > 0:
            if cx + w + pad > AW:
                cx = pad
                cy += row_h + pad
                row_h = 0
            ax, ay = cx, cy
            placements.append((ax, ay, w, h, g["pix"]))
            cx += w + pad
            if h > row_h:
                row_h = h
        else:
            ax, ay = 0, 0
        g_entries.append((g["cp"], g["adv"], g["left"], g["top"], w, h, ax, ay))

    AH = ((cy + row_h + pad + 15) // 16) * 16
    atlas = bytearray(AW * AH)
    for _, ax, ay, w, h, pix in icon_rects:
        for y in range(h):
            atlas[(ay + y) * AW + ax:(ay + y) * AW + ax + w] = pix[y * w:(y + 1) * w]
    for ax, ay, w, h, pix in placements:
        for y in range(h):
            atlas[(ay + y) * AW + ax:(ay + y) * AW + ax + w] = pix[y * w:(y + 1) * w]

    # Pack table + atlas RLE
    tbl = bytearray()
    for cp, adv, left, top, w, h, ax, ay in g_entries:
        tbl.extend(struct.pack("<IhhhBBHH", cp, adv, left, top, w, h, ax, ay))
    icon_tbl = bytearray()
    for _, ax, ay, w, h, _ in icon_rects:
        icon_tbl.extend(struct.pack("<HHHH", ax, ay, w, h))

    atlas_rle = rle_encode(bytes(atlas))
    tbl_rle = rle_encode(bytes(tbl))
    out_path = "/Users/joshua/dev/projects/r2/world/linuxemu/wm_font.ren"
    code = f'''# Auto-generated by scripts/x11-apps/bake_fonts.py
# Inter SemiBold 13px @ 2x DPR (26px physical) + 18px @ 2x (36px) Cairo app icons
# Packed into one {AW}x{AH} R8_UNORM WebGPU texture atlas with 2px glyph padding.

from @std/buf import ByteBuf

const WM_ATLAS_W = {AW}
const WM_ATLAS_H = {AH}
const WM_FONT_ASCENDER = {f["ascender"]}
const WM_FONT_LINE_H = {f["line_h"]}
const WM_GLYPH_COUNT = {len(g_entries)}
const WM_ICON_TERM = 0
const WM_ICON_FILES = 1
const WM_ICON_CUBE = 2
const WM_ICON_WIN = 3

def _b64_val(c: word) -> word:
    if c >= 65 and c <= 90: return c - 65
    if c >= 97 and c <= 122: return c - 71
    if c >= 48 and c <= 57: return c + 4
    if c == 43: return 62
    if c == 47: return 63
    return -1

def wm_decode_b64_rle(src: str, out_cap: word) -> ByteBuf:
    # Step 1: base64 decode
    raw = ByteBuf.with_cap((src.len * 3) // 4 + 8)
    defer @free(raw)
    i = 0
    while i + 3 < src.len:
        a = _b64_val(@load8(src.ptr + i))
        b = _b64_val(@load8(src.ptr + i + 1))
        c = _b64_val(@load8(src.ptr + i + 2))
        d = _b64_val(@load8(src.ptr + i + 3))
        if a >= 0 and b >= 0:
            raw.push_byte(((a << 2) | (b >> 4)) & 255)
            if c >= 0:
                raw.push_byte((((b & 15) << 4) | (c >> 2)) & 255)
                if d >= 0:
                    raw.push_byte((((c & 3) << 6) | d) & 255)
        i += 4
    # Step 2: RLE decode
    out = ByteBuf.with_cap(out_cap)
    p = 0
    while p < raw.len:
        hdr = @load8(raw.data + p) & 255
        p += 1
        if (hdr & 0x80) != 0:
            cnt = (hdr & 0x7f) + 3
            val = @load8(raw.data + p) & 255 if p < raw.len else 0
            p += 1
            k = 0
            while k < cnt:
                out.push_byte(val)
                k += 1
        else:
            cnt = (hdr & 0x7f) + 1
            if p + cnt <= raw.len:
                out.push_mem(raw.data + p, cnt)
            p += cnt
    return out

def wm_icon_rect(icon_id: word, out_xywh: word):
    # Returns ax, ay, w, h in atlas pixels (4 words)
    if icon_id == 0:
        @store64(out_xywh + 0, {icon_rects[0][1]}); @store64(out_xywh + 8, {icon_rects[0][2]}); @store64(out_xywh + 16, {icon_rects[0][3]}); @store64(out_xywh + 24, {icon_rects[0][4]})
    elif icon_id == 1:
        @store64(out_xywh + 0, {icon_rects[1][1]}); @store64(out_xywh + 8, {icon_rects[1][2]}); @store64(out_xywh + 16, {icon_rects[1][3]}); @store64(out_xywh + 24, {icon_rects[1][4]})
    elif icon_id == 2:
        @store64(out_xywh + 0, {icon_rects[2][1]}); @store64(out_xywh + 8, {icon_rects[2][2]}); @store64(out_xywh + 16, {icon_rects[2][3]}); @store64(out_xywh + 24, {icon_rects[2][4]})
    else:
        @store64(out_xywh + 0, {icon_rects[3][1]}); @store64(out_xywh + 8, {icon_rects[3][2]}); @store64(out_xywh + 16, {icon_rects[3][3]}); @store64(out_xywh + 24, {icon_rects[3][4]})

{emit_b64_concat("_wm_tbl_b64", tbl_rle)}
{emit_b64_concat("_wm_atlas_b64", atlas_rle)}

def wm_load_glyph_table() -> ByteBuf:
    return wm_decode_b64_rle(_wm_tbl_b64(), {len(tbl)})

def wm_load_atlas_r8() -> ByteBuf:
    return wm_decode_b64_rle(_wm_atlas_b64(), {len(atlas)})
'''
    with open(out_path, "w") as fp:
        fp.write(code)
    print(f"Wrote {out_path}: atlas {AW}x{AH} ({len(atlas)}B -> {len(atlas_rle)}B RLE), {len(g_entries)} glyphs")


# ===========================================================================
# 2. Build term_fonts.ren (JetBrains Mono 14px 400 & 600 @ 1x and 2x)
# ===========================================================================
def build_term_fonts_ren():
    specs = [
        ("reg1", JBM_REG, 14, 9),
        ("semi1", JBM_SEMI, 14, 9),
        ("reg2", JBM_REG, 28, 18),
        ("semi2", JBM_SEMI, 28, 18),
    ]
    out_path = "/Users/joshua/dev/projects/unkerneltest/scripts/x11-apps/term_fonts.ren"
    parts = [
        "# Auto-generated by scripts/x11-apps/bake_fonts.py",
        "# JetBrains Mono 14px Regular (400) & SemiBold (600) @ 1x and 2x DPR.",
        "from @std/buf import ByteBuf",
        "",
    ]
    total_rle = 0
    for name, path, px, adv in specs:
        f = rasterize_font(path, px, TERM_CPS, fixed_advance=adv)
        raw, rle = pack_font_blob(f)
        total_rle += len(rle)
        parts.append(f"const TERM_FONT_{name.upper()}_RAW_LEN = {len(raw)}")
        parts.append(emit_b64_concat(f"term_font_{name}_b64", rle))
    with open(out_path, "w") as fp:
        fp.write("\n".join(parts))
    print(f"Wrote {out_path}: 4 JetBrains Mono styles, {total_rle}B total RLE")


# ===========================================================================
# 3. Build files_fonts.ren (Inter 400/500/600 + JetBrains Mono + Cairo icons @ 1x & 2x)
# ===========================================================================
def build_files_fonts_ren():
    font_specs = [
        ("inter13r_1", INTER_REG, 13),
        ("inter13m_1", INTER_MED, 13),
        ("inter12r_1", INTER_REG, 12),
        ("inter12m_1", INTER_MED, 12),
        ("inter11s_1", INTER_SEMI, 11),
        ("mono13_1", JBM_REG, 13),
        ("mono12_1", JBM_REG, 12),
        ("inter13r_2", INTER_REG, 26),
        ("inter13m_2", INTER_MED, 26),
        ("inter12r_2", INTER_REG, 24),
        ("inter12m_2", INTER_MED, 24),
        ("inter11s_2", INTER_SEMI, 22),
        ("mono13_2", JBM_REG, 26),
        ("mono12_2", JBM_REG, 24),
    ]
    alpha_icons = [
        ("back", 16, icon_back),
        ("forward", 16, icon_forward),
        ("up", 16, icon_up),
        ("refresh", 16, icon_refresh),
        ("terminal", 16, icon_terminal),
        ("chevron", 12, icon_chevron_right),
        ("sort_up", 10, icon_chevron_up),
        ("data", 16, icon_database),
        ("home", 16, icon_home),
        ("cvmfs", 16, icon_layers),
        ("host", 16, icon_ext_drive),
        ("root", 16, icon_hard_drive),
        ("file", 18, icon_file_folded),
        ("close", 14, icon_close_x),
        ("empty_folder", 28, icon_files_outline),
    ]
    rgba_icons = [
        ("folder", 18, icon_folder_two_tone),
        ("symlink", 18, icon_symlink_badge),
    ]

    # Pack all icons for a given scale into a single blob:
    # Header: u16 count, then per icon: u8 kind (0=alpha, 1=rgba), u8 size, u32 offset
    def pack_icons(scale: int) -> tuple[bytes, bytes]:
        entries = []
        pix = bytearray()
        for name, base_sz, fn in alpha_icons:
            sz = base_sz * scale
            p = render_cairo_alpha(sz, fn)
            entries.append((0, sz, len(pix)))
            pix.extend(p)
        for name, base_sz, fn in rgba_icons:
            sz = base_sz * scale
            p = render_cairo_rgba(sz, fn)
            entries.append((1, sz, len(pix)))
            pix.extend(p)
        out = bytearray()
        out.extend(struct.pack("<HH", len(entries), 0))
        for kind, sz, off in entries:
            out.extend(struct.pack("<BBHI", kind, sz, 0, off))
        out.extend(pix)
        return bytes(out), rle_encode(bytes(out))

    out_path = "/Users/joshua/dev/projects/unkerneltest/scripts/x11-apps/files_fonts.ren"
    parts = [
        "# Auto-generated by scripts/x11-apps/bake_fonts.py",
        "# Inter (400/500/600) + JetBrains Mono + Cairo vector icons @ 1x and 2x DPR.",
        "from @std/buf import ByteBuf",
        "",
    ]
    idx = 0
    for name, _, _ in alpha_icons:
        parts.append(f"const FICON_{name.upper()} = {idx}")
        idx += 1
    for name, _, _ in rgba_icons:
        parts.append(f"const FICON_{name.upper()} = {idx}")
        idx += 1
    parts.append("")

    total_rle = 0
    for name, path, px in font_specs:
        f = rasterize_font(path, px, UI_CPS)
        raw, rle = pack_font_blob(f)
        total_rle += len(rle)
        parts.append(f"const FFONT_{name.upper()}_RAW_LEN = {len(raw)}")
        parts.append(emit_b64_concat(f"ffont_{name}_b64", rle))

    for sc in (1, 2):
        raw, rle = pack_icons(sc)
        total_rle += len(rle)
        parts.append(f"const FICONS_{sc}X_RAW_LEN = {len(raw)}")
        parts.append(emit_b64_concat(f"ficons_{sc}x_b64", rle))

    with open(out_path, "w") as fp:
        fp.write("\n".join(parts))
    print(f"Wrote {out_path}: {len(font_specs)} fonts + {len(alpha_icons)+len(rgba_icons)} icons @ 1x & 2x, {total_rle}B total RLE")


if __name__ == "__main__":
    build_wm_font_ren()
    build_term_fonts_ren()
    build_files_fonts_ren()
