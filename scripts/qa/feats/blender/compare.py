"""Independent check of two Classroom PNGs. Requires Pillow on the host."""
import hashlib
from pathlib import Path
import sys

from PIL import Image


def read(path):
    with path.open("rb") as stream:
        header = stream.read(26)
    # Pillow also decodes 16-bit RGBA into mode RGBA. Require 8-bit truecolor
    # with alpha in the PNG's original IHDR, before any decoder conversion.
    if header[12:16] != b"IHDR" or header[24:26] != b"\x08\x06":
        raise ValueError(f"{path}: expected an RGBA8 PNG")
    with Image.open(path) as image:
        if image.format != "PNG" or image.mode != "RGBA" or image.size != (320, 180):
            raise ValueError(f"{path}: expected the 320 × 180 RGBA8 preview")
        rgba = image.tobytes()
        return rgba, image.info.copy()


def main(left, right):
    a, meta_a = read(left)
    b, meta_b = read(right)
    print("RGBA8 SHA256", hashlib.sha256(a).hexdigest(), hashlib.sha256(b).hexdigest())
    if a != b:
        channels = [i for i, (x, y) in enumerate(zip(a, b)) if x != y]
        i = channels[0]
        raise SystemExit(
            f"Differing channels: {len(channels)}. First at pixel ({i // 4 % 320}, {i // 1280}), "
            f"{'RGBA'[i % 4]} {a[i]} vs {b[i]}"
        )
    if meta_a != meta_b:
        raise SystemExit("PNG metadata differs")
    if left.read_bytes() != right.read_bytes():
        raise SystemExit("PNG bytes differ")
    print("Decoded pixels, metadata and PNG files match exactly.")


if __name__ == "__main__":
    main(*(Path(arg) for arg in sys.argv[1:]))
