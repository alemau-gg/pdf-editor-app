#!/usr/bin/env python3
"""Debug: draw ground-truth word boxes over a rendered corpus item. usage: overlay.py <id> [out.png]"""
import json, subprocess, sys, tempfile
from pathlib import Path
from PIL import Image, ImageDraw
H = Path(__file__).resolve().parent / "corpus"
iid = sys.argv[1]; out = sys.argv[2] if len(sys.argv) > 2 else f"/tmp/overlay-{iid}.png"
items = []
for f in H.glob("*.manifest.json"): items += json.load(open(f))
it = next(i for i in items if i["id"] == iid)
with tempfile.TemporaryDirectory() as td:
    subprocess.run(["pdftoppm", "-r", "72", "-f", "1", "-l", "1", "-png", "-singlefile", str(H / it["file"]), td + "/p"], check=True)
    im = Image.open(td + "/p.png").convert("RGB")
d = ImageDraw.Draw(im); pg = it["pages"][0]; W, Hh, R = pg["w"], pg["h"], pg["rot"]
def vis(x, y):
    return {0: (x, y), 90: (Hh - y, x), 180: (W - x, Hh - y), 270: (y, W - x)}[R]
for w in pg["words"]:
    if len(w) < 5: continue
    pts = [vis(w[1], w[2]), vis(w[3], w[4])]
    d.rectangle([min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts)], outline=(255, 0, 0))
im.save(out); print(out, im.size)
