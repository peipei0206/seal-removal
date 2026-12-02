# -*- coding: utf-8 -*-
"""从原始图重抠 + 补色：保住字内部墨量，清掉灰色残边"""
import numpy as np, colorsys, os
from PIL import Image, ImageDraw, ImageFilter

SRC = r"C:\Users\Administrator\Desktop\微信图片_20261119173025_583_14.png"
PLAT = r"C:\Users\Administrator\AppData\Local\Doubao\User Data\ClipboardTemp\7e90664e-4928-4d3d-88d6-a7cff65622ef.png"
OUT = r"D:\cutout-tools\seal-ai\out"

im = Image.open(SRC).convert("RGB")
arr = np.asarray(im).astype(np.float32)
h0, w0 = arr.shape[:2]
print("原图 %dx%d" % (w0, h0))

# 1) 白平衡（纸当白点）
lum = arr.mean(2)
wp = np.median(arr[lum > np.percentile(lum, 96)], 0)
arr = (arr * (np.array([245, 245, 245], np.float32) / np.maximum(wp, 1)).clip(0.7, 1.4)).clip(0, 255)
print("白点 %.0f/%.0f/%.0f" % tuple(wp))

# 2) 红色指数抠图
red = arr[..., 0] - np.maximum(arr[..., 1], arr[..., 2])
red = np.asarray(Image.fromarray(np.clip(red, 0, 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3), ), np.float32)
alpha = np.clip((red - 8) / 78.0, 0, 1)
a_img = Image.fromarray((alpha * 255).astype(np.uint8))
alpha = np.asarray(a_img.filter(ImageFilter.MedianFilter(3)), np.float32) / 255
# 去孤点：只有自己 5x5 内有足够墨的像素才保留
near = np.asarray(Image.fromarray((alpha > 0.18) .astype(np.uint8) * 255).filter(ImageFilter.MaxFilter(5)), np.float32) / 255
alpha[alpha < 0.25] *= 0.55 + 0.45 * (near > 0.5)[alpha < 0.25]
print("抠图：alpha>0.5 占 %.2f%%，alpha>0.2 占 %.2f%%" % (100 * (alpha > 0.5).mean(), 100 * (alpha > 0.2).mean()))

# 3) 主色
core = alpha > 0.75
seal = np.median(arr[core], 0)
hsv = np.asarray(Image.fromarray(np.dstack([arr, alpha[..., None] * 255]).astype(np.uint8), "RGBA").convert("HSV"), np.float32)
Hh, Ss, Vv = hsv[..., 0], hsv[..., 1] / 255, hsv[..., 2] / 255
print("原图主色 RGB=(%.0f,%.0f,%.0f)" % tuple(seal))

# 4) 提浓 + 统一颜色(保留纹理)
a2 = 1 - (1 - alpha) ** 1.55
ink = a2 > 0.03
out = arr.copy()
blend = np.zeros_like(arr)
rgb = 0.62 * seal[None, None, :] + 0.38 * arr
out[ink] = rgb[ink]
# 淡区稍微压掉偏灰的成分
A_out = np.clip(a2, 0, 1); A_out[A_out < 0.06] = 0

cut_img = Image.fromarray(np.dstack([(0.62 * seal + 0.38 * arr).clip(0, 255).astype(np.uint8), (alpha * 255).astype(np.uint8)]), "RGBA")
res_img = Image.fromarray(np.dstack([out.clip(0, 255).astype(np.uint8), (A_out * 255).astype(np.uint8)]), "RGBA")

def on_white(imga):
    a = np.asarray(imga)[..., 3:4].astype(np.float32) / 255
    return (np.asarray(imga)[..., :3].astype(np.float32) * a + 255 * (1 - a)).clip(0, 255).astype(np.uint8)

def on_checker(a, w, h, s=16):
    yy, xx = np.mgrid[0:h, 0:w]
    v = np.where(((xx // s) + (yy // s)) % 2 == 0, 58, 42).astype(np.float32)
    return (np.asarray(a)[..., :3].astype(np.float32) * (np.asarray(a)[..., 3:4] / 255) +
            np.stack([v] * 3, -1) * (1 - np.asarray(a)[..., 3:4] / 255)).clip(0, 255).astype(np.uint8)

src_look = np.asarray(im).astype(np.uint8)
cut_flat = on_white(cut_img)
res_flat = on_white(res_img)

z = 0.62
W, H = int(w0 * z), int(h0 * z)
panel = Image.new("RGB", (W * 3 + 40, H + 34), (250, 250, 250))
panel.paste(Image.fromarray(src_look).resize((W, H), Image.LANCZOS), (0, 30))
panel.paste(Image.fromarray(cut_flat).resize((W, H), Image.LANCZOS), (W + 20, 30))
panel.paste(Image.fromarray(res_flat).resize((W, H), Image.LANCZOS), (2 * W + 40, 30))
d = ImageDraw.Draw(panel)
d.text((6, 9), "1 原始图", fill=(20, 20, 20))
d.text((W + 26, 9), "2 重抠（保住字内部）", fill=(20, 20, 20))
d.text((2 * W + 46, 9), "3 补色后", fill=(20, 20, 20))
panel.save(os.path.join(OUT, "src_vs_cut_vs_restored.png"))
res_img.save(os.path.join(OUT, "src_restored.png"))
cut_img.save(os.path.join(OUT, "src_cutout.png"))

# 5) 和平台成品并排比
try:
    pl = Image.open(PLAT).convert("RGB")
    red0 = np.asarray(pl).astype(np.float32)
    rp = red0[..., 0] - (red0[..., 1] + red0[..., 2]) / 2
    ys, xs = np.nonzero(rp > 25)
    pl = pl.crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))
    pl = np.asarray(pl)
except Exception as e:
    pl = None
    print("平台图读取失败", e)

# 6) 局部放大：顶部编号 / 右糊块 / 左字
crops = {"num": (0.30, 0.06, 0.72, 0.22), "right": (0.52, 0.14, 0.92, 0.60), "left": (0.08, 0.30, 0.45, 0.72)}
for tag, (fx1, fy1, fx2, fy2) in crops.items():
    x1, y1, x2, y2 = int(fx1 * w0), int(fy1 * h0), int(fx2 * w0), int(fy2 * h0)
    c1 = Image.fromarray(src_look[y1:y2, x1:x2])
    c2 = Image.fromarray(res_flat[y1:y2, x1:x2])
    sc = 2.0
    cw, ch = int((x2 - x1) * sc), int((y2 - y1) * sc)
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(c1.resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(c2.resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "原始图 / 重抠+补色  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "src_zoom_" + tag + ".png"))
print("输出: src_vs_cut_vs_restored.png / src_restored.png / src_zoom_*.png")
