#!/usr/bin/env python3
"""Generate the Bleed macOS app icon (AppIcon.icns) with only the standard library.

The icon is drawn at 1024x1024 with analytic anti-aliasing, then box-filtered
down to every size macOS expects in an .iconset. No third-party modules.
"""

import argparse
import math
import os
import struct
import subprocess
import sys
import tempfile
import zlib
from array import array

MASTER = 1024
CENTER = MASTER / 2.0
BODY_HALF = 412.0
BODY_EXP = 5.0
BODY_TOP = (0x24, 0x24, 0x24)
BODY_BOTTOM = (0x16, 0x16, 0x16)

TILE_RADIUS = 18.0
SHADOW_OFFSET_Y = 18.0
SHADOW_SIGMA = 17.0
SHADOW_STRENGTH = 0.55

# (x0, y0, x1, y1, rgb). A hand-tuned squarified layout: one hero tile,
# two medium blocks, and smaller tiles that read as a storage treemap.
# Colors are the OpenCode v2 dark category scales: purple-1000, blue-1000,
# orange-1100, red-1000, green-1000, and grey-800.
TILES = [
    (188.0, 188.0, 568.0, 500.0, (0x36, 0x1F, 0x83)),
    (586.0, 188.0, 836.0, 342.0, (0x26, 0x3F, 0xA9)),
    (586.0, 360.0, 836.0, 500.0, (0x72, 0x3D, 0x22)),
    (188.0, 518.0, 438.0, 836.0, (0x7A, 0x1F, 0x23)),
    (456.0, 518.0, 670.0, 708.0, (0x19, 0x61, 0x30)),
    (456.0, 726.0, 670.0, 836.0, (0x3A, 0x3A, 0x3A)),
    (688.0, 518.0, 836.0, 836.0, (0x19, 0x61, 0x30)),
]

ICONSET_NAMES = {
    16: "icon_16x16.png",
    32: "icon_32x32.png",
    64: "icon_32x32@2x.png",
    128: "icon_128x128.png",
    256: "icon_256x256.png",
    512: "icon_512x512.png",
    1024: "icon_512x512@2x.png",
}


def squircle_sdf(px, py, cx, cy, half, exp):
    """Approximate signed distance to a superellipse. Negative inside."""
    ax = abs(px - cx) / half
    ay = abs(py - cy) / half
    ax2 = ax * ax
    ay2 = ay * ay
    ax4 = ax2 * ax2
    ay4 = ay2 * ay2
    f = ax4 * ax + ay4 * ay - 1.0
    grad = (exp / half) * math.sqrt(ax4 * ax4 + ay4 * ay4)
    if grad < 1e-9:
        return -half
    return f / grad


def rounded_rect_sdf(px, py, x0, y0, x1, y1, r):
    """Exact signed distance to a rounded rectangle. Negative inside."""
    qx = abs(px - (x0 + x1) * 0.5) - ((x1 - x0) * 0.5 - r)
    qy = abs(py - (y0 + y1) * 0.5) - ((y1 - y0) * 0.5 - r)
    ox = qx if qx > 0.0 else 0.0
    oy = qy if qy > 0.0 else 0.0
    return math.hypot(ox, oy) + min(max(qx, qy), 0.0) - r


def clamp(value, lo=0.0, hi=1.0):
    if value < lo:
        return lo
    if value > hi:
        return hi
    return value


def render_master():
    """Render the 1024x1024 icon into premultiplied float RGBA channels."""
    count = MASTER * MASTER
    pr = array("f", [0.0]) * count
    pg = array("f", [0.0]) * count
    pb = array("f", [0.0]) * count
    pa = array("f", [0.0]) * count

    erfc = math.erfc
    inv_shadow = 1.0 / (SHADOW_SIGMA * math.sqrt(2.0))
    body_top_y = CENTER - BODY_HALF
    body_span = 2.0 * BODY_HALF
    shadow_cy = CENTER + SHADOW_OFFSET_Y

    for y in range(MASTER):
        py = y + 0.5
        t_row = clamp((py - body_top_y) / body_span)
        body_r = BODY_TOP[0] + (BODY_BOTTOM[0] - BODY_TOP[0]) * t_row
        body_g = BODY_TOP[1] + (BODY_BOTTOM[1] - BODY_TOP[1]) * t_row
        body_b = BODY_TOP[2] + (BODY_BOTTOM[2] - BODY_TOP[2]) * t_row
        rim_opacity = 0.16 + (0.045 - 0.16) * t_row

        # Tiles that touch this scanline, pre-clipped to keep the inner loop light.
        row_tiles = [t for t in TILES if t[1] - 1.0 <= py <= t[3] + 1.0]

        for x in range(MASTER):
            px = x + 0.5
            sd = squircle_sdf(px, py, CENTER, CENTER, BODY_HALF, BODY_EXP)
            cb = clamp(0.5 - sd)

            sa = 0.0
            if cb < 1.0:
                sd_shadow = squircle_sdf(px, py, CENTER, shadow_cy, BODY_HALF, BODY_EXP)
                sa = SHADOW_STRENGTH * 0.5 * erfc(sd_shadow * inv_shadow)
                if sa < 0.0:
                    sa = 0.0

            if cb <= 0.0 and sa <= 0.0:
                continue

            index = y * MASTER + x
            if cb <= 0.0:
                pa[index] = sa
                continue

            r = body_r
            g = body_g
            b = body_b

            # Subtle inner rim: brightest at the top edge, fading downward.
            if sd > -2.6:
                w = clamp(1.0 - (-sd) / 2.6)
                w = w * w * (3.0 - 2.0 * w)
                ra = w * rim_opacity
                r += (255.0 - r) * ra
                g += (255.0 - g) * ra
                b += (255.0 - b) * ra

            for x0, y0, x1, y1, tile in row_tiles:
                if px < x0 - 1.0 or px > x1 + 1.0:
                    continue
                sd_tile = rounded_rect_sdf(px, py, x0, y0, x1, y1, TILE_RADIUS)
                cov = clamp(0.5 - sd_tile)
                if cov <= 0.0:
                    continue
                # Barely-there vertical lift keeps the tiles crisp but not flat.
                tt = clamp((py - y0) / (y1 - y0))
                lift = 0.05 * (1.0 - tt)
                tr = tile[0] + (255.0 - tile[0]) * lift
                tg = tile[1] + (255.0 - tile[1]) * lift
                tb = tile[2] + (255.0 - tile[2]) * lift
                r += (tr - r) * cov
                g += (tg - g) * cov
                b += (tb - b) * cov

            pr[index] = r * cb
            pg[index] = g * cb
            pb[index] = b * cb
            pa[index] = cb + sa * (1.0 - cb)

    return pr, pg, pb, pa


def downsample(channels, size):
    """Box-filter premultiplied RGBA from 1024 to size, then unpremultiply."""
    pr, pg, pb, pa = channels
    factor = MASTER // size
    inv = 1.0 / (factor * factor)
    out = bytearray(size * size * 4)
    pos = 0
    for oy in range(size):
        sy0 = oy * factor
        for ox in range(size):
            sx0 = ox * factor
            sr = sg = sb = sa = 0.0
            for dy in range(factor):
                base = (sy0 + dy) * MASTER + sx0
                for dx in range(factor):
                    i = base + dx
                    sr += pr[i]
                    sg += pg[i]
                    sb += pb[i]
                    sa += pa[i]
            sr *= inv
            sg *= inv
            sb *= inv
            sa *= inv
            if sa <= 0.0:
                out[pos:pos + 4] = b"\x00\x00\x00\x00"
            else:
                # Colour channels are stored in 0..255, alpha in 0..1.
                out[pos] = int(clamp(sr / sa, 0.0, 255.0) + 0.5)
                out[pos + 1] = int(clamp(sg / sa, 0.0, 255.0) + 0.5)
                out[pos + 2] = int(clamp(sb / sa, 0.0, 255.0) + 0.5)
                out[pos + 3] = int(clamp(sa) * 255.0 + 0.5)
            pos += 4
    return out


def encode_png(width, height, rgba):
    def chunk(tag, data):
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    stride = width * 4
    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter: none
        raw += rgba[y * stride:(y + 1) * stride]
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )


def write_png(path, size, rgba):
    with open(path, "wb") as handle:
        handle.write(encode_png(size, size, rgba))


def main():
    parser = argparse.ArgumentParser(description="Generate Bleed's macOS app icon.")
    parser.add_argument("output", help="Output .icns path")
    parser.add_argument("--png", help="Also write the 1024x1024 master PNG here")
    args = parser.parse_args()

    output = os.path.abspath(args.output)
    out_dir = os.path.dirname(output)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    channels = render_master()

    with tempfile.TemporaryDirectory(prefix="bleed-icon-") as tmp:
        iconset = os.path.join(tmp, "AppIcon.iconset")
        os.makedirs(iconset)
        rendered = {}
        for size in (1024, 512, 256, 128, 64, 32, 16):
            rendered[size] = downsample(channels, size)

        for size, name in ICONSET_NAMES.items():
            write_png(os.path.join(iconset, name), size, rendered[size])
        # The 16pt slot has a 1x (16 px) and a 2x (32 px) variant.
        write_png(os.path.join(iconset, "icon_16x16@2x.png"), 32, rendered[32])

        if args.png:
            png_path = os.path.abspath(args.png)
            png_dir = os.path.dirname(png_path)
            if png_dir:
                os.makedirs(png_dir, exist_ok=True)
            write_png(png_path, 1024, rendered[1024])

        subprocess.run(
            ["iconutil", "-c", "icns", iconset, "-o", output],
            check=True,
        )

    print(f"ok: wrote {output}")


if __name__ == "__main__":
    sys.exit(main())
