# -*- coding: utf-8 -*-
"""补色 v7：在墨轮廓附近的"浅粉区"直接补成章色（把空心字内部填实），糊块不动"""
import numpy as np, colorsys, os
from PIL import Image, ImageDraw, ImageFilter

SRC = r"C:\Users\Administrator\AppData\Local\Doubao\User Data\ClipboardTemp\7e90664e-4928-4d3d-88d6-a7cff65622ef.png"
OUT = r"D:\cutout-tools\seal-ai\out"
arr = np.asarray(Image.open(SRC).convert("RGB")).astype(np.float32)
h0, w0 = arr.shape[:2]
r0 = arr[..., 0] - (arr[..., 1] + arr[..., 2]) / 2
ys, xs = np.nonzero(r0 > 25)
bb = (max(0, xs.min() - 10), max(0, ys.min() - 10), min(w0, xs.max() + 11), min(h0, ys.max() + 11))
base = arr[bb[1]:bb[3], bb[0]:bb[2]]
h_, w_ = base.shape[:2]

BG = 50.0
red = base[..., 0] - (base[..., 1] + base[..., 2]) / 2
k = np.clip(red / 108.0, 0, 1); k[red < 10] = 0
k = np.asarray(Image.fromarray((k * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3)), np.float32) / 255
true_rgb = (BG + (base - BG) / np.maximum(k, 0.06)[..., None]).clip(0, 255)
hsv = np.asarray(Image.fromarray(np.dstack([true_rgb, (k * 255)]).astype(np.uint8), "RGBA").convert("HSV"), np.float32)
H, S, V = hsv[..., 0], hsv[..., 1] / 255, hsv[..., 2] / 255
solid = (k > 0.6) & (S > 0.45)
h_med = float(np.median(H[solid])); s_hi = float(np.percentile(S[solid], 80)); v_med = float(np.median(V[solid]))
def to_rgb(h, s, v): return np.array(colorsys.hsv_to_rgb(h / 255.0, min(1, s), min(1, v)), np.float32) * 255
col = to_rgb(h_med, max(s_hi, 0.66) * 0.96, max(v_med, 0.62))
print("章区 %dx%d | 主色 RGB=(%.0f,%.0f,%.0f) H≈%d°" % (w_, h_, col[0], col[1], col[2], int(h_med / 255 * 360)))

out_rgb = true_rgb.copy()
# 1) 提色：有墨但发灰
s_t = max(s_hi * 0.98, 0.66)
dh = np.abs(H - h_med); dh = np.minimum(dh, 255 - dh) / 255 * 360
weak = (k > 0.28) & (S < s_t * 0.85) & (V > 0.10) & (dh < 26)
S2 = np.where(weak, np.minimum(s_t, S * 1.55 + 0.30), S)
V2 = np.where(weak, np.minimum(V * 1.15, 0.90), V)
r2 = np.asarray(Image.fromarray(np.dstack([H, S2 * 255, V2 * 255]).astype(np.uint8), "HSV").convert("RGB"), np.float32)
out_rgb[weak] = 0.7 * r2[weak] + 0.3 * true_rgb[weak]

# 2) 浅粉区（贴墨轮廓、但浓度极低）补成章色 —— 这正是"空心字内部"
bin0 = Image.fromarray(((k > 0.25) * 255).astype(np.uint8))
near = np.asarray(bin0.filter(ImageFilter.MaxFilter(13)), np.float32) / 255 > 0.5   # 半径 6
cand = near & (k > 0.018) & (k < 0.50)
print("浅粉补色区 %d px (%.2f%%)" % (int(cand.sum()), 100 * cand.mean()))
rng = np.random.default_rng(21)
nz = rng.normal(1.0, 0.10, cand.shape).clip(0.74, 1.0)
out_rgb[cand] = col[None, :] * nz[cand][:, None]

k_out = k.copy()
k_out[cand] = np.maximum(k_out[cand], 0.58 * nz[cand])
k_out = np.where(k_out > 0.06, np.power(k_out, 0.62), 0).clip(0, 1)

out_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8),
                                     (np.clip(k_out, 0, 1) * 255).astype(np.uint8)]), "RGBA")
bef_img = Image.fromarray(np.dstack([true_rgb.clip(0, 255).astype(np.uint8),
                                     (np.clip(k, 0, 1) * 255).astype(np.uint8)]), "RGBA")

def on_white(img):
    a = np.asarray(img)[..., 3:4].astype(np.float32) / 255
    return (np.asarray(img)[..., :3].astype(np.float32) * a + 255 * (1 - a)).clip(0, 255).astype(np.uint8)
bef, aft = on_white(bef_img), on_white(out_img)
z = 1.30; W2, H2 = int(w_ * z), int(h_ * z)
canvas = Image.new("RGB", (W2 * 2 + 24, H2 + 36), (252, 252, 252))
canvas.paste(Image.fromarray(bef).resize((W2, H2), Image.LANCZOS), (0, 30))
canvas.paste(Image.fromarray(aft).resize((W2, H2), Image.LANCZOS), (W2 + 24, 30))
dr = ImageDraw.Draw(canvas)
dr.text((8, 9), "BEFORE  平台抠图", fill=(18, 18, 18)); dr.text((W2 + 32, 9), "AFTER  自动补色", fill=(18, 18, 18))
canvas.save(os.path.join(OUT, "color_before_after.png"))
ov = bef.copy()
ov[cand] = (ov[cand] * 0.25 + np.array([25, 205, 85]) * 0.75).astype(np.uint8)
ov[weak & ~cand] = (ov[weak & ~cand] * 0.5 + np.array([255, 190, 35]) * 0.5).astype(np.uint8)
Image.fromarray(ov).resize((W2, H2), Image.LANCZOS).save(os.path.join(OUT, "color_diff.png"))
out_img.save(os.path.join(OUT, "color_restored.png"))
for tag, (x1, y1, x2, y2) in {"hollow": (20, 290, 300, 590), "blob": (420, 100, 690, 620)}.items():
    x2, y2 = min(x2, w_), min(y2, h_)
    cw, ch = int((x2 - x1) * 2.1), int((y2 - y1) * 2.1)
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(Image.fromarray(bef[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(Image.fromarray(aft[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "BEFORE / AFTER  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "color_zoom_" + tag + ".png"))
print("done")
