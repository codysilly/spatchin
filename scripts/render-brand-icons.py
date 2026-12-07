#!/usr/bin/env python3
"""Build the favicon and Apple touch PNGs from the canonical paper plane."""

from pathlib import Path

try:
    from PIL import Image
except ImportError as error:
    raise SystemExit("Install the development dependency: pip install Pillow") from error

ROOT = Path(__file__).resolve().parents[1]
BRANDING = ROOT / "assets" / "branding"
MASTER = BRANDING / "paperplane-blue-glow.webp"


def main():
    with Image.open(MASTER) as source:
        color_profile = source.info.get("icc_profile")
        master = source.convert("RGBA")
    if master.size != (1254, 1254):
        raise ValueError("The canonical paper plane must be 1254 × 1254 pixels")

    for size in (16, 32, 180):
        icon = master.resize((size, size), Image.Resampling.LANCZOS)
        output = BRANDING / f"paperplane-blue-glow-{size}.png"
        icon.save(output, optimize=True, icc_profile=color_profile)
        print(f"{output.relative_to(ROOT)} ({size} x {size})")


if __name__ == "__main__":
    main()
