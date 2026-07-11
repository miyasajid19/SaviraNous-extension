"""Generate the four PNG icons referenced by manifest.json.

Re-creating the icons from code (instead of committing binary blobs)
means the asset can be tweaked by editing one file and re-running:

    python tools/make_icons.py

Requires Pillow. Tested with Pillow 12.x.

Design: a dark navy rounded square (matching the Synapse app palette)
with the Synapse glyph — three stacked rhombi — drawn in the accent
blue. Same colours as frontend/styles.css :root tokens so the
extension's toolbar icon matches the product.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw
except ImportError:  # pragma: no cover
    sys.exit("Pillow is required: pip install Pillow")

# --- Palette (mirror of frontend/styles.css :root) ------------------------
BG_DEEP = (10, 22, 40, 255)        # #0a1628
BG_DEEPER = (6, 16, 32, 255)       # #061020
ACCENT = (59, 130, 246, 255)       # #3b82f6
ACCENT_HOVER = (37, 99, 235, 255)  # #2563eb
TEXT = (241, 245, 249, 255)        # #f1f5f9


def draw_glyph(draw: ImageDraw.ImageDraw, size: int) -> None:
    """Draw the three-rhombus synapse mark centred in a square of side `size`.

    Geometry: the rhombi are equilateral diamonds stacked vertically.
    Each rhombus spans ~75% of the icon width and they overlap by ~25%.
    """
    cx = size / 2
    # Each rhombus: width factor 0.78, height factor 0.22 of size.
    w = size * 0.78
    h = size * 0.22
    # Vertical step between rhombus centres.
    step = size * 0.22

    # Top, middle, bottom.
    centres = [
        (cx, size * 0.22),
        (cx, size * 0.22 + step),
        (cx, size * 0.22 + 2 * step),
    ]

    line_w = max(2, int(round(size / 24)))
    for (x, y) in centres:
        diamond = [
            (x, y - h / 2),     # top
            (x + w / 2, y),     # right
            (x, y + h / 2),     # bottom
            (x - w / 2, y),     # left
        ]
        draw.polygon(diamond, outline=ACCENT, width=line_w)


def make_icon(size: int) -> Image.Image:
    """Render a single icon at the given pixel size."""
    # 4x supersample for smooth edges, then downscale with LANCZOS.
    scale = 4
    big = size * scale
    img = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Rounded square background with a vertical gradient.
    radius = int(big * 0.22)
    # Top half — accent-blue tint over deep navy.
    draw.rounded_rectangle((0, 0, big, big // 2), radius=radius,
                           fill=ACCENT_HOVER)
    # Bottom half — deeper navy. Use a separate rectangle to
    # approximate the gradient; the rounded mask below crops it.
    draw.rounded_rectangle((0, big // 2, big, big), radius=radius,
                           fill=BG_DEEPER)
    # Mask off the corners using a rounded-rectangle alpha.
    mask = Image.new("L", (big, big), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, big - 1, big - 1), radius=radius, fill=255
    )
    img.putalpha(mask)

    # Draw the glyph on top.
    draw_glyph(draw, big)

    # Downscale.
    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    out_dir = Path(__file__).resolve().parent.parent / "icons"
    out_dir.mkdir(parents=True, exist_ok=True)

    sizes = [16, 32, 48, 128]
    for size in sizes:
        img = make_icon(size)
        path = out_dir / f"icon-{size}.png"
        img.save(path, format="PNG", optimize=True)
        print(f"wrote {path.relative_to(out_dir.parent.parent.parent.parent)}")

    # Also write a 256-px source for any future use (manifest doesn't
    # need it but it's handy as a reference).
    src = make_icon(256)
    src.save(out_dir / "icon-256.png", format="PNG", optimize=True)


if __name__ == "__main__":
    main()