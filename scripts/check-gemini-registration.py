"""Check the desk baseline and safe framing of all bundled desktop pet actions."""
import json
from pathlib import Path

from PIL import Image

assets = Path(__file__).resolve().parents[1] / "agy-capsule/sidecars/agy_capsule/pet-assets"
clips = json.loads((assets / "motion.json").read_text(encoding="utf-8"))
with Image.open(assets / "motion.png") as image:
    if image.width != 1536 or image.height % 208:
        raise SystemExit("Expected eight columns of 192 x 208 frames.")

    def bbox(cell):
        row, col = divmod(cell, 8)
        x, y = col * 192, row * 208
        alpha = image.crop((x, y, x + 192, y + 208)).convert("RGBA").getchannel("A")
        bounds = alpha.point(lambda a: 255 if a >= 100 else 0).getbbox()
        if not bounds:
            raise SystemExit(f"Empty frame at cell {cell}.")
        return bounds

    ground = bbox(0)[3]
    cells = {cell for clip in clips.values() for cell in clip["frames"]}
    for cell in sorted(cells):
        left, top, right, bottom = bbox(cell)
        if abs(bottom - ground) > 2 or min(left, top, 192 - right, 208 - bottom) < 2:
            raise SystemExit(f"Desk moved or sprite cropped at cell {cell}: {(left, top, right, bottom)}")

print(f"{len(clips)} actions, {len(cells)} cells: stable desk and safe framing.")
