# -*- coding: utf-8 -*-
"""三联终版对比：原图 / 平台抠图成品 / 我的重抠清晰版"""
import numpy as np, os
from PIL import Image, ImageDraw

OUT = r"D:\cutout-tools\seal-ai\out"
SRC = r"C:\Users\Administrator\Desktop\微信图片_20261119173025_583_14.png"
PLAT = r"C:\Users\Administrator\AppData\Local\Doubao\User Data\ClipboardTemp\7e90664e-4928-4d3d-88d6-a7cff65622ef.png"

def on_white(p):
    im = Image.open(p).convert("RGBA")
    a = np.asarray(im).astype(np.float32)
    al = a[..., 3:4] / 255
    return Image.fromarray((a[..., :3] * al + 255 * (1 - al)).clip(0, 255).astype(np.uint8))

def tight(im, thr=250):
    g = np.asarray(im.convert("L"))
    ys, xs = np.nonzero(g < thr)
    if len(xs) == 0:
        return im
    pad = int(min(g.shape) * 0.03)
    return im.crop((max(xs.min() - pad, 0), max(ys.min() - pad, 0),
                    min(xs.max() + pad, g.shape[1]), min(ys.max() + pad, g.shape[0])))

imgs = [("1 原图（拍照 759×747）", tight(Image.open(SRC).convert("RGB"))),
        ("2 平台抠图结果（你发我的成品）", tight(on_white(PLAT))),
        ("3 原图重抠 + 补色清晰版", tight(on_white(os.path.join(OUT, "src_restored_sharp.png"))))]

H = 520
panel_w = 0
tops = []
for t, im in imgs:
    w = int(im.width * H / im.height)
    tops.append(im.resize((w, H), Image.LANCZOS))
    panel_w += w
panel = Image.new("RGB", (panel_w + 40, H + 46), (252, 252, 252))
d = ImageDraw.Draw(panel)
x = 0
for (t, _), im in zip(imgs, tops):
    panel.paste(im, (x, 40))
    d.text((x + 8, 14), t, fill=(15, 15, 15))
    d.line([(x - 1, 40), (x - 1, H + 40)], fill=(225, 225, 225))
    x += im.width + 20
panel.save(os.path.join(OUT, "final_compare.png"))
print("final_compare:", panel.size)
