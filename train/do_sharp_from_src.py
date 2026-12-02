# -*- coding: utf-8 -*-
"""清晰版：保留原色不混色、alpha 硬边化、2x 输出 + 锐化"""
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

# 红色指数（不做中值滤波，保细节）
red = arr[..., 0] - np.maximum(arr[..., 1], arr[..., 2])
a_red = np.clip((red - 12) / 66.0, 0, 1)

ys, xs = np.nonzero(a_red > 0.4)
cx, cy = (xs.min() + xs.max()) / 2, (ys.min() + ys.max()) / 2
R = max(xs.max() - xs.min(), ys.max() - ys.min()) / 2
yy, xx = np.mgrid[0:h0, 0:w0]
dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
ang = (np.degrees(np.arctan2(yy - cy, xx - cx)) + 360) % 360
paper = np.median(lum[dist > R * 1.12])
numband = (dist > 0.82 * R) & (dist < 1.06 * R) & (ang > 226) & (ang < 274)
a_dark = np.clip((paper - lum - 26) / 46.0, 0, 1) * numband

alpha = np.maximum(a_red, a_dark)
# 硬边化：只保留 0.5 宽的过渡带，中心直接到 1
alpha = np.clip((alpha - 0.28) / 0.30, 0, 1)
alpha[alpha > 0.88] = 1.0

# 去杂点（小连通块）
b = alpha > 0.15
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
            if len(pts) >= 34:
                for (a2, c2) in pts: keep[a2, c2] = True
alpha[~keep] = 0

# 颜色：原色为准，只把"灰的/暗的"纠成章色
hsv = np.asarray(Image.fromarray(np.dstack([arr, (alpha * 255)]).astype(np.uint8), "RGBA").convert("HSV"), np.float32)
Ss = hsv[..., 1] / 255
core = (alpha > 0.75) & (Ss > 0.45)
seal = np.median(arr[core], 0) if core.sum() > 200 else np.array([170, 60, 65], np.float32)
rgb = arr.copy()
dull = (alpha > 0.2) & (Ss < 0.30)
rgb[dull] = seal
very_dark = (a_dark > 0.2) & (a_red < 0.2)
rgb[very_dark] = 0.85 * seal + 0.15 * arr[very_dark]
print("主色 RGB=(%.0f,%.0f,%.0f) | 墨覆盖 %.2f%% | 纠色 %d" % (seal[0], seal[1], seal[2], 100 * (alpha > 0.4).mean(), int(dull.sum())))

base_img = Image.fromarray(np.dstack([rgb.clip(0, 255).astype(np.uint8), (alpha * 255).astype(np.uint8)]), "RGBA")
# 2x + 锐化
W2, H2 = w0 * 2, h0 * 2
up = base_img.resize((W2, H2), Image.LANCZOS)
flat = np.asarray(up).astype(np.float32)
a_up = flat[..., 3:4] / 255
rgb_up = flat[..., :3]
sharp = np.asarray(Image.fromarray(rgb_up.clip(0, 255).astype(np.uint8)).filter(
    ImageFilter.UnsharpMask(radius=2.2, percent=110, threshold=2)), np.float32)
# 只在墨内锐化，白底区不产生光晕
mask = np.clip((a_up - 0.05) / 0.5, 0, 1)
final_rgb = (rgb_up * (1 - mask) + sharp * mask)
final = Image.fromarray(np.dstack([final_rgb.clip(0, 255).astype(np.uint8),
                                   (a_up * 255).clip(0, 255).astype(np.uint8)]), "RGBA")
final.save(os.path.join(OUT, "src_restored_sharp2x.png"))

# 旧版
old = Image.open(os.path.join(OUT, "src_restored.png")).convert("RGBA")

def on_white(imga):
    a = np.asarray(imga)[..., 3:4].astype(np.float32) / 255
    return (np.asarray(imga)[..., :3].astype(np.float32) * a + 255 * (1 - a)).clip(0, 255).astype(np.uint8)

w, h = int(w0 * 0.62), int(h0 * 0.62)
panel = Image.new("RGB", (w * 3 + 40, h + 34), (250, 250, 250))
panel.paste(Image.fromarray(np.asarray(Image.open(SRC).convert("RGB"))).resize((w, h), Image.LANCZOS), (0, 30))
panel.paste(Image.fromarray(on_white(old)).resize((w, h), Image.LANCZOS), (w + 20, 30))
panel.paste(Image.fromarray(on_white(final)).resize((w, h), Image.LANCZOS), (2 * w + 40, 30))
d = ImageDraw.Draw(panel)
d.text((6, 9), "1 原图", fill=(20, 20, 20))
d.text((w + 26, 9), "2 上一版（偏软）", fill=(20, 20, 20))
d.text((2 * w + 46, 9), "3 清晰版（硬边+锐化+2x）", fill=(20, 20, 20))
panel.save(os.path.join(OUT, "src_sharp_compare.png"))

# 局部放大（1:1 像素级，看边缘）
crops = {"num": (0.05, 0.03, 0.40, 0.14), "stroke": (0.10, 0.42, 0.40, 0.66)}
for tag, (fx1, fy1, fx2, fy2) in crops.items():
    xa, ya, xb, yb = int(fx1 * w0), int(fy1 * h0), int(fx2 * w0), int(fy2 * h0)
    c1 = Image.open(SRC).convert("RGB").crop((xa, ya, xb, yb))
    c2 = Image.fromarray(on_white(final)).crop((xa * 2, ya * 2, xb * 2, yb * 2))
    cw, ch = (xb - xa) * 3, (yb - ya) * 3
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(c1.resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(c2.resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "原图 / 清晰版  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "src_sharp_zoom_" + tag + ".png"))
print("done")


