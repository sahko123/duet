"""Draws Duet's own icon: two overlapping rings in the two profile accents on a dark tile.

Run from the repo root:  python build/make-icon.py
Writes build/icon.png (1024 px) and build/icon.ico (16-256 px).
"""
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

SIZE = 1024
BLUE = (74, 123, 208, 255)   # Personal accent
GREEN = (63, 163, 107, 255)  # second account's accent
TILE = (30, 31, 36, 255)

out = Path(__file__).parent


def disc(center_x: int, color: tuple[int, int, int, int]) -> Image.Image:
    layer = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    r = 300
    cy = SIZE // 2
    ImageDraw.Draw(layer).ellipse((center_x - r, cy - r, center_x + r, cy + r), fill=color)
    return layer


tile = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
ImageDraw.Draw(tile).rounded_rectangle((32, 32, SIZE - 32, SIZE - 32), radius=200, fill=TILE)

left = disc(SIZE // 2 - 150, BLUE)
right = disc(SIZE // 2 + 150, GREEN)
art = Image.alpha_composite(tile, left)
art = Image.alpha_composite(art, right)

# The lens where the two accounts overlap gets a lighter mix of both colours.
overlap_mask = ImageChops.multiply(left.getchannel("A"), right.getchannel("A"))
mix = Image.new("RGBA", (SIZE, SIZE), (150, 205, 200, 255))
art.paste(mix, (0, 0), overlap_mask)

art.save(out / "icon.png")
art.save(out / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("wrote", out / "icon.png", "and", out / "icon.ico")
