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
BASE_RGB = (0x08, 0x08, 0x08)

CARD_HALF = 356.0
CARD_RADIUS = 84.0
CARD_RGB = (0x16, 0x16, 0x16)
CARD_RIM_RGB = (0x2D, 0x2D, 0x2D)
CARD_RIM_WIDTH = 3.0

WELL_HALF = 336.0
WELL_RADIUS = 30.0
WELL_RGB = (0x08, 0x08, 0x08)

TILE_RADIUS = 10.0
ACCENT_RGB = (0xFA, 0xFA, 0xFA)

SHADOW_OFFSET_Y = 18.0
SHADOW_SIGMA = 17.0
SHADOW_STRENGTH = 0.55

# (x0, y0, x1, y1, rgb). A hand-tuned architectural treemap: one hero tile,
# two stacked blocks, and a calm base row. The tiles sit on the deep #080808
# well, so the 10 px gutters read as crisp dark seams. Colors are the OpenCode
# Rune dark category tones: purple, blue, orange, green, red, and grey.
TILES = [
    (190.0, 190.0, 510.0, 534.0, (0x25, 0x23, 0x33)),
    (520.0, 190.0, 834.0, 382.0, (0x2D, 0x25, 0x1C)),
    (520.0, 392.0, 834.0, 534.0, (0x1E, 0x27, 0x34)),
    (190.0, 544.0, 420.0, 834.0, (0x1C, 0x2B, 0x22)),
    (430.0, 544.0, 620.0, 834.0, (0x2F, 0x20, 0x21)),
    (630.0, 544.0, 834.0, 834.0, (0x23, 0x23, 0x25)),
]

# (x, y, width, height, radius, alpha). Minimal label bars in #fafafa that
# echo the treemap cell captions without adding noise at small sizes.
ACCENTS = [
    (218.0, 218.0, 78.0, 14.0, 7.0, 0.88),
    (218.0, 242.0, 48.0, 9.0, 4.5, 0.30),
    (548.0, 218.0, 54.0, 12.0, 6.0, 0.50),
    (218.0, 572.0, 52.0, 11.0, 5.5, 0.42),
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

    card_x0 = CENTER - CARD_HALF
    card_y0 = CENTER - CARD_HALF
    card_x1 = CENTER + CARD_HALF
    card_y1 = CENTER + CARD_HALF
    well_x0 = CENTER - WELL_HALF
    well_y0 = CENTER - WELL_HALF
    well_x1 = CENTER + WELL_HALF
    well_y1 = CENTER + WELL_HALF

    base_r, base_g, base_b = BASE_RGB
    card_r, card_g, card_b = CARD_RGB
    rim_r, rim_g, rim_b = CARD_RIM_RGB
    well_r, well_g, well_b = WELL_RGB
    accent_r, accent_g, accent_b = ACCENT_RGB

    for y in range(MASTER):
        py = y + 0.5
        t_row = clamp((py - body_top_y) / body_span)
        # Faint top light on the base rim, fading toward the bottom.
        rim_light = 0.08 + (0.02 - 0.08) * t_row

        # Primitives that touch this scanline, pre-clipped to keep the loop light.
        row_tiles = [t for t in TILES if t[1] - 1.0 <= py <= t[3] + 1.0]
        row_accents = [a for a in ACCENTS if a[1] - 1.0 <= py <= a[1] + a[3] + 1.0]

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

            r = base_r
            g = base_g
            b = base_b

            # Faint highlight on the deep base edge.
            if sd > -3.0:
                w = clamp(1.0 + sd / 3.0)
                w = w * w * (3.0 - 2.0 * w)
                ra = w * rim_light
                r += (accent_r - r) * ra
                g += (accent_g - g) * ra
                b += (accent_b - b) * ra

            # Inner card with a hairline rim.
            sd_card = rounded_rect_sdf(px, py, card_x0, card_y0, card_x1, card_y1, CARD_RADIUS)
            card_cov = clamp(0.5 - sd_card)
            if card_cov > 0.0:
                rim_cov = clamp(CARD_RIM_WIDTH + sd_card + 0.5)
                if rim_cov > card_cov:
                    rim_cov = card_cov
                fill_cov = card_cov - rim_cov
                keep = 1.0 - card_cov
                r = r * keep + card_r * fill_cov + rim_r * rim_cov
                g = g * keep + card_g * fill_cov + rim_g * rim_cov
                b = b * keep + card_b * fill_cov + rim_b * rim_cov

            # Deep well behind the tiles, so the gutters read as #080808 seams.
            sd_well = rounded_rect_sdf(px, py, well_x0, well_y0, well_x1, well_y1, WELL_RADIUS)
            well_cov = clamp(0.5 - sd_well)
            if well_cov > 0.0:
                r += (well_r - r) * well_cov
                g += (well_g - g) * well_cov
                b += (well_b - b) * well_cov

            for x0, y0, x1, y1, tile in row_tiles:
                if px < x0 - 1.0 or px > x1 + 1.0:
                    continue
                sd_tile = rounded_rect_sdf(px, py, x0, y0, x1, y1, TILE_RADIUS)
                cov = clamp(0.5 - sd_tile)
                if cov <= 0.0:
                    continue
                r += (tile[0] - r) * cov
                g += (tile[1] - g) * cov
                b += (tile[2] - b) * cov

            for ax, ay, aw, ah, ar, alpha in row_accents:
                if px < ax - 1.0 or px > ax + aw + 1.0:
                    continue
                sd_bar = rounded_rect_sdf(px, py, ax, ay, ax + aw, ay + ah, ar)
                cov = clamp(0.5 - sd_bar) * alpha
                if cov <= 0.0:
                    continue
                r += (accent_r - r) * cov
                g += (accent_g - g) * cov
                b += (accent_b - b) * cov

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
