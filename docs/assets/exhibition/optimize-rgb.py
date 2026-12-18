"""Scale and compress finished Blender PNGs for GitHub (requires Pillow)."""
from pathlib import Path
from sys import argv
from PIL import Image, ImageFilter

for arg in argv[2:]:
    src = Path(arg)
    with Image.open(src) as source:
        img = source.convert("RGB")
    img.thumbnail((1440, 1280), Image.Resampling.LANCZOS)
    # The raw CPU render contains subtle high-frequency noise. Preserve etched
    # text while reducing noise enough to keep repo images compact.
    img = img.filter(ImageFilter.GaussianBlur(0.45)).quantize(
        256, Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    dest = Path(argv[1]) / src.name
    img.save(dest, optimize=True)
    print(dest.name, img.size, dest.stat().st_size)
