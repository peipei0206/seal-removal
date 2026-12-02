# -*- coding: utf-8 -*-
"""清晰版 v2：墨区内部填实 + 边界单像素过渡 + 轻锐化（不砍淡墨）"""
import numpy as np, os
from PIL import Image, ImageDraw, ImageFilter
from collections import deque

SRC = r"C:\Users\Administrator\Desktop\微信图片_20261119173025_583_14.png"
OUT = r"D:\cutout-tools\seal-ai\out"
im = Image.open(SRC).convert("RGB")
arr = np.asarray(im).astype(np.float32)
h0, w0 = arr.shape[:2]
lum = arr.mean(2)
wp = np.median(arr[lum > np.percentile(lum, 96)], 0)
arr = (arr * (np.array([245, 245, 245], np.float32) / np.maximum(wp, 1)).clip(0.7, 1.4)).clip(0, 255)
lum = arr.mean(2)

red = arr[..., 0] - np.maximum(arr[..., 1], arr[..., 2])
a_red = np.clip((red - 12) / 64.0, 0, 1)

ys, xs = np.nonzero(a_red > 0.4)
cx, cy = (xs.min() + xs.max()) / 2, (ys.min() + ys.max()) / 2
R = max(xs.max() - xs.min(), ys.max() - ys.min()) / 2
yy, xx = np.mgrid[0:h0, 0:w0]
dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
ang = (np.degrees(np.arctan2(yy - cy, xx - cx)) + 360) % 360
paper = np.median(lum[dist > R * 1.12])
numband = (dist > 0.82 * R) & (dist < 1.06 * R) & (ang > 226) & (ang < 274)
a_dark = np.clip((paper - lum - 26) / 46.0, 0, 1) * numband
a0 = np.maximum(a_red, a_dark)

# alpha 轻锐化（提高边缘陡度但不砍中间值）
blur = np.asarray(Image.fromarray((a0 * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(1.2)), np.float32) / 255
a1 = np.clip(a0 + (a0 - blur) * 0.0, 0, 1)
a1 = np.clip((a1 - 0.12) / 0.55, 0, 1)   # 压掉印油晕，不走锐化

# 墨区内部填实（腐蚀 2 次得到"内部"）
bm = Image.fromarray(((a1 > 0.22) * 255).astype(np.uint8))
inner = np.asarray(bm.filter(ImageFilter.MinFilter(3)).filter(ImageFilter.MinFilter(3)), np.float32) / 255 > 0.5
a2 = np.where(inner, 1.0, a1)

# 去小杂点
b = a2 > 0.14
lab = np.zeros(b.shape, np.int32); keep = np.zeros_like(b, bool)
for y in range(h0):
    for x in range(w0):
        if b[y, x] and lab[y, x] == 0:
            q = deque([(y, x)]); lab[y, x] = 1; pts = []
            while q:
                p, c = q.popleft(); pts.append((p, c))
                for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                    ny, nx = p + dy, c + dx
                    if 0 <= ny < h0 and 0 <= nx < w0 and b[ny, nx] and lab[ny, nx] == 0:
                        lab[ny, nx] = 1; q.append((ny, nx))
            if len(pts) >= 34:
                for (p, c) in pts: keep[p, c] = True
a2[~keep] = 0
a2[a2 < 0.10] = 0

hsv = np.asarray(Image.fromarray(np.dstack([arr, (a2 * 255)]).astype(np.uint8), "RGBA").convert("HSV"), np.float32)
Ss = hsv[..., 1] / 255
core = (a2 > 0.75) & (Ss > 0.45)
seal = np.median(arr[core], 0)
rgb = arr.copy()
dull = (a2 > 0.15) & (Ss < 0.28)
rgb[dull] = seal
very_dark = (a_dark > 0.2) & (a_red < 0.22)
rgb[very_dark] = seal
print("主色 RGB=(%.0f,%.0f,%.0f) | 墨覆盖 %.2f%% | 内部填实 %.2f%%" % (seal[0], seal[1], seal[2], 100 * (a2 > 0.4).mean(), 100 * (inner & (a0 < 0.7)).mean()))

# RGB 轻锐化（只在一像素边界带）
rs = np.asarray(Image.fromarray(rgb.clip(0, 255).astype(np.uint8)).filter(
    ImageFilter.UnsharpMask(radius=1.2, percent=55, threshold=2)), np.float32)
edgeband = (a2 > 0.05) & (a2 < 0.95)
rgb2 = rgb.copy()
mk = a2 > 0.22
tex = np.clip(arr.mean(2) / max(paper, 1), 0.75, 1.15)[..., None]
base = seal[None, :] * (0.70 + 0.32 * a2[mk])[:, None]
rgb2[mk] = np.clip(base * (tex[mk] * 0.92 + 0.08), 0, 255)

im1 = Image.fromarray(np.dstack([rgb2.clip(0, 255).astype(np.uint8), (a2 * 255).astype(np.uint8)]), "RGBA")
im2 = im1.resize((w0 * 2, h0 * 2), Image.LANCZOS)
im1.save(os.path.join(OUT, "src_restored_sharp.png"))
im2.save(os.path.join(OUT, "src_restored_sharp2x.png"))

def on_white(imga):
    a = np.asarray(imga)[..., 3:4].astype(np.float32) / 255
    return (np.asarray(imga)[..., :3].astype(np.float32) * a + 255 * (1 - a)).clip(0, 255).astype(np.uint8)
old = Image.open(os.path.join(OUT, "src_restored.png")).convert("RGBA")
w, h = int(w0 * 0.62), int(h0 * 0.62)
panel = Image.new("RGB", (w * 3 + 40, h + 34), (250, 250, 250))
panel.paste(Image.open(SRC).convert("RGB").resize((w, h), Image.LANCZOS), (0, 30))
panel.paste(Image.fromarray(on_white(old)).resize((w, h), Image.LANCZOS), (w + 20, 30))
panel.paste(Image.fromarray(on_white(im1)).resize((w, h), Image.LANCZOS), (2 * w + 40, 30))
d = ImageDraw.Draw(panel)
d.text((6, 9), "1 原图", fill=(20, 20, 20))
d.text((w + 26, 9), "2 上一版（偏软）", fill=(20, 20, 20))
d.text((2 * w + 46, 9), "3 清晰版（内部填实+边缘单像素）", fill=(20, 20, 20))
panel.save(os.path.join(OUT, "src_sharp_compare.png"))

for tag, (fx1, fy1, fx2, fy2) in {"num": (0.05, 0.03, 0.40, 0.15), "stroke": (0.10, 0.42, 0.40, 0.66)}.items():
    xa, ya, xb, yb = int(fx1 * w0), int(fy1 * h0), int(fx2 * w0), int(fy2 * h0)
    c1 = Image.open(SRC).convert("RGB").crop((xa, ya, xb, yb))
    c2 = Image.fromarray(on_white(im2)).crop((xa * 2, ya * 2, xb * 2, yb * 2))
    cw, ch = (xb - xa) * 3, (yb - ya) * 3
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(c1.resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(c2.resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "原图 / 清晰版  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "src_sharp_zoom_" + tag + ".png"))
print("done")

