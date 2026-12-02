# -*- coding: utf-8 -*-
"""原图重抠 v2：red 指数 + 盘内暗墨补捞（救深红/近黑编号），清背景雾"""
import numpy as np, os
from PIL import Image, ImageDraw, ImageFilter

SRC = r"C:\Users\Administrator\Desktop\微信图片_20261119173025_583_14.png"
PLAT = r"C:\Users\Administrator\AppData\Local\Doubao\User Data\ClipboardTemp\7e90664e-4928-4d3d-88d6-a7cff65622ef.png"
OUT = r"D:\cutout-tools\seal-ai\out"
im = Image.open(SRC).convert("RGB")
arr = np.asarray(im).astype(np.float32)
h0, w0 = arr.shape[:2]
lum = arr.mean(2)
wp = np.median(arr[lum > np.percentile(lum, 96)], 0)
arr = (arr * (np.array([245, 245, 245], np.float32) / np.maximum(wp, 1)).clip(0.7, 1.4)).clip(0, 255)
lum = arr.mean(2)

# red 指数
red = arr[..., 0] - np.maximum(arr[..., 1], arr[..., 2])
red = np.asarray(Image.fromarray(np.clip(red, 0, 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3)), np.float32)
a_red = np.clip((red - 10) / 72.0, 0, 1)

# 盘内暗墨（编号常是深红近黑）
core = a_red > 0.6
yy, xx = np.mgrid[0:h0, 0:w0]
cx, cy = xx[core].mean(), yy[core].mean()
dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
R = dist[core].max()
paper = np.median(lum[dist > R * 1.15])
a_dark = np.clip((paper - lum - 14) / 55.0, 0, 1) * (dist < R * 0.97)
print("圆心(%.0f,%.0f) R=%.0f | red 墨 %.2f%% | 盘内暗墨 %.2f%%" % (cx, cy, R, 100 * (a_red > 0.3).mean(), 100 * (a_dark > 0.3).mean()))

alpha = np.maximum(a_red, a_dark * 0.92)
# 清雾 + 去小孤点
alpha = np.asarray(Image.fromarray((alpha * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3)), np.float32) / 255
alpha[alpha < 0.16] = 0
near = np.asarray(Image.fromarray(((alpha > 0.2) * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5)), np.float32) / 255
alpha[(alpha < 0.3) & (near < 0.5)] = 0

core = alpha > 0.7
seal = np.median(arr[core], 0)
print("主色 RGB=(%.0f,%.0f,%.0f)" % tuple(seal))

# 颜色：有红墨保原色，只有暗墨的赋主色
src_rgb = arr.copy()
only_dark = (a_dark > 0.3) & (a_red < 0.35)
src_rgb[only_dark] = 0.85 * seal + 0.15 * arr[only_dark]
cut_rgb = 0.5 * seal[None, None, :] + 0.5 * src_rgb

a2 = 1 - (1 - alpha) ** 1.45
out_rgb = 0.5 * seal[None, None, :] + 0.5 * cut_rgb
A_out = np.clip(a2, 0, 1); A_out[A_out < 0.10] = 0

cut_img = Image.fromarray(np.dstack([cut_rgb.clip(0, 255).astype(np.uint8), (alpha * 255).astype(np.uint8)]), "RGBA")
res_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8), (A_out * 255).astype(np.uint8)]), "RGBA")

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
crops = {"num": (0.30, 0.05, 0.74, 0.23), "right": (0.50, 0.13, 0.94, 0.62), "left": (0.06, 0.28, 0.46, 0.74)}
for tag, (fx1, fy1, fx2, fy2) in crops.items():
    x1, y1, x2, y2 = int(fx1 * w0), int(fy1 * h0), int(fx2 * w0), int(fy2 * h0)
    c1 = Image.fromarray(src_look[y1:y2, x1:x2]); c2 = Image.fromarray(res_flat[y1:y2, x1:x2])
    sc = 2.0; cw, ch = int((x2 - x1) * sc), int((y2 - y1) * sc)
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(c1.resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(c2.resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "原始图 / 重抠+补色  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "src_zoom_" + tag + ".png"))
print("done")
