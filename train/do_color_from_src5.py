# -*- coding: utf-8 -*-
"""原图重抠 v5：压雾 -> 编号带暗墨补回 -> 连通块去杂点"""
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
red = np.asarray(Image.fromarray(np.clip(red, 0, 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3)), np.float32)
a_red = np.clip((red - 10) / 72.0, 0, 1)

ys, xs = np.nonzero(a_red > 0.35)
cx, cy = (xs.min() + xs.max()) / 2, (ys.min() + ys.max()) / 2
R = max(xs.max() - xs.min(), ys.max() - ys.min()) / 2
yy, xx = np.mgrid[0:h0, 0:w0]
dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
ang = (np.degrees(np.arctan2(yy - cy, xx - cx)) + 360) % 360
paper = np.median(lum[dist > R * 1.12])
numband = (dist > 0.82 * R) & (dist < 1.06 * R) & (ang > 226) & (ang < 274)
a_dark = np.clip((paper - lum - 24) / 48.0, 0, 1) * numband

alpha = np.maximum(a_red, a_dark * 0.95)
alpha = np.asarray(Image.fromarray((alpha * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3)), np.float32) / 255
alpha = np.clip((alpha - 0.20) / 0.44, 0, 1)          # 压雾
alpha = np.maximum(alpha, a_dark * 0.98)              # 编号补回

# 连通块去杂点
b = alpha > 0.10
lab = np.zeros(b.shape, np.int32); keep = np.zeros_like(b, bool)
for y in range(h0):
    for x in range(w0):
        if b[y, x] and lab[y, x] == 0:
            q = deque([(y, x)]); lab[y, x] = 1; pts = []
            while q:
                a, c = q.popleft(); pts.append((a, c))
                for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                    ny, nx = a + dy, c + dx
                    if 0 <= ny < h0 and 0 <= nx < w0 and b[ny, nx] and lab[ny, nx] == 0:
                        lab[ny, nx] = 1; q.append((ny, nx))
            if len(pts) >= 36:
                for (a2, c2) in pts: keep[a2, c2] = True
alpha[~keep] = 0
print("去杂点后 墨覆盖 %.2f%%" % (100 * (alpha > 0.3).mean()))

core = alpha > 0.7
seal = np.median(arr[core], 0)
print("主色 RGB=(%.0f,%.0f,%.0f)" % tuple(seal))

src_rgb = arr.copy()
only_dark = (a_dark > 0.25) & (a_red < 0.30)
src_rgb[only_dark] = 0.8 * seal + 0.2 * arr[only_dark]
cut_rgb = 0.5 * seal[None, None, :] + 0.5 * src_rgb
a2 = 1 - (1 - alpha) ** 1.30
out_rgb = 0.5 * seal[None, None, :] + 0.5 * cut_rgb

cut_img = Image.fromarray(np.dstack([cut_rgb.clip(0, 255).astype(np.uint8), (alpha * 255).astype(np.uint8)]), "RGBA")
res_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8), (np.clip(a2, 0, 1) * 255).astype(np.uint8)]), "RGBA")

def on_white(imga):
    a = np.asarray(imga)[..., 3:4].astype(np.float32) / 255
    return (np.asarray(imga)[..., :3].astype(np.float32) * a + 255 * (1 - a)).clip(0, 255).astype(np.uint8)

src_look = np.asarray(im).astype(np.uint8)
cut_flat, res_flat = on_white(cut_img), on_white(res_img)
z = 0.62; W, H = int(w0 * z), int(h0 * z)
panel = Image.new("RGB", (W * 3 + 40, H + 34), (250, 250, 250))
panel.paste(Image.fromarray(src_look).resize((W, H), Image.LANCZOS), (0, 30))
panel.paste(Image.fromarray(cut_flat).resize((W, H), Image.LANCZOS), (W + 20, 30))
panel.paste(Image.fromarray(res_flat).resize((W, H), Image.LANCZOS), (2 * W + 40, 30))
d = ImageDraw.Draw(panel)
d.text((6, 9), "1 原始图", fill=(20, 20, 20))
d.text((W + 26, 9), "2 重抠", fill=(20, 20, 20))
d.text((2 * W + 46, 9), "3 补色后", fill=(20, 20, 20))
panel.save(os.path.join(OUT, "src_vs_cut_vs_restored.png"))
res_img.save(os.path.join(OUT, "src_restored.png"))
cut_img.save(os.path.join(OUT, "src_cutout.png"))
crops = {"num": (0.04, 0.02, 0.50, 0.16), "right": (0.50, 0.13, 0.94, 0.62), "left": (0.04, 0.26, 0.44, 0.74)}
for tag, (fx1, fy1, fx2, fy2) in crops.items():
    xa, ya, xb, yb = int(fx1 * w0), int(fy1 * h0), int(fx2 * w0), int(fy2 * h0)
    c1 = Image.fromarray(src_look[ya:yb, xa:xb]); c2 = Image.fromarray(res_flat[ya:yb, xa:xb])
    sc = 2.0; cw, ch = int((xb - xa) * sc), int((yb - ya) * sc)
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(c1.resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(c2.resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "原始图 / 重抠+补色  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "src_zoom_" + tag + ".png"))
print("done")
