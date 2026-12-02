# -*- coding: utf-8 -*-
"""补色 v4：用红色通道差值反解不透明度(不受棋盘格缩放影响)，再提色 + 填空心笔画"""
import numpy as np, colorsys, os
from PIL import Image, ImageDraw, ImageFilter

SRC = r"C:\Users\Administrator\AppData\Local\Doubao\User Data\ClipboardTemp\7e90664e-4928-4d3d-88d6-a7cff65622ef.png"
OUT = r"D:\cutout-tools\seal-ai\out"
im = Image.open(SRC).convert("RGB")
arr = np.asarray(im).astype(np.float32)
h0, w0 = arr.shape[:2]
# 裁到章的包围盒（用 redness 判断）
red = arr[..., 0] - (arr[..., 1] + arr[..., 2]) / 2
ys, xs = np.nonzero(red > 25)
bb = (max(0, xs.min() - 12), max(0, ys.min() - 12), min(w0, xs.max() + 13), min(h0, ys.max() + 13))
base = arr[bb[1]:bb[3], bb[0]:bb[2]]
h_, w_ = base.shape[:2]
print("章区 %dx%d" % (w_, h_))

BG = 50.0
red = base[..., 0] - (base[..., 1] + base[..., 2]) / 2
k = np.clip(red / 108.0, 0, 1)          # 章红 (167,55,62) 的 redness≈108
k[red < 12] = 0
k = np.asarray(Image.fromarray((k * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3)), np.float32) / 255
true_rgb = (BG + (base - BG) / np.maximum(k, 0.06)[..., None]).clip(0, 255)
print("不透明(k>0.5) %.2f%%  k 均值 %.2f" % (100 * (k > 0.5).mean(), k.mean()))

hs = Image.fromarray(np.dstack([true_rgb, (k * 255)]).astype(np.uint8), "RGBA").convert("HSV")
hsv = np.asarray(hs, np.float32)
H, S, V = hsv[..., 0], hsv[..., 1] / 255, hsv[..., 2] / 255
solid = (k > 0.6) & (S > 0.45)
h_med = float(np.median(H[solid])); s_med = float(np.median(S[solid])); v_med = float(np.median(V[solid]))
s_hi = float(np.percentile(S[solid], 80))
print("章色 H=%.0f(≈%d°) S_med=%.2f S_p80=%.2f V_med=%.2f" % (h_med, int(h_med / 255 * 360), s_med, s_hi, v_med))

def to_rgb(h, s, v): return np.array(colorsys.hsv_to_rgb(h / 255.0, min(1, s), min(1, v)), np.float32) * 255

out_rgb = true_rgb.copy()
s_t = max(s_hi * 0.98, 0.66)
dh = np.abs(H - h_med); dh = np.minimum(dh, 255 - dh) / 255 * 360
weak = (k > 0.28) & (S < s_t * 0.85) & (V > 0.10) & (dh < 26)
S2 = np.where(weak, np.minimum(s_t, S * 1.55 + 0.30), S)
V2 = np.where(weak, np.minimum(V * 1.15, 0.90), V)
r2 = np.asarray(Image.fromarray(np.dstack([H, S2 * 255, V2 * 255]).astype(np.uint8), "HSV").convert("RGB"), np.float32)
out_rgb[weak] = 0.7 * r2[weak] + 0.3 * true_rgb[weak]
print("提色 %d px (%.1f%%)" % (int(weak.sum()), 100 * weak.mean()))

# 空心笔画填充：闭运算后新增、面积小、四周有墨
bin0 = (k > 0.30).astype(np.uint8)
bimg = Image.fromarray(bin0 * 255)
R = 7
closed = np.asarray(bimg.filter(ImageFilter.MaxFilter(R)).filter(ImageFilter.MinFilter(R)), np.float32) / 255
newp = (closed > 0.5) & (bin0 == 0)
# 只保留被墨包围的新增小块
from collections import deque
filled = np.zeros_like(newp, bool)
lab = np.zeros(newp.shape, np.int16)
for yy in range(h_):
    for xx in range(w_):
        if newp[yy, xx] and lab[yy, xx] == 0:
            q = deque([(yy, xx)]); lab[yy, xx] = 1; pts = []
            while q:
                cy, cx = q.popleft(); pts.append((cy, cx))
                for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < h_ and 0 <= nx < w_ and newp[ny, nx] and lab[ny, nx] == 0:
                        lab[ny, nx] = 1; q.append((ny, nx))
            if len(pts) <= 1400:
                for (yy2, xx2) in pts: filled[yy2, xx2] = True
print("空心填充 %d px (%.2f%%)" % (int(filled.sum()), 100 * filled.mean()))
if filled.any():
    rng = np.random.default_rng(3)
    nz = rng.normal(1.0, 0.08, filled.shape).clip(0.76, 1.0)
    col = to_rgb(h_med, s_t * 0.94, max(v_med, 0.58))
    out_rgb[filled] = col[None, :] * nz[filled][:, None]

out_k = np.maximum(k, np.where(filled, 0.74, 0).astype(np.float32))
out_k[(out_k > 0) & (out_k < 0.16)] = 0
out_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8),
                                     (np.clip(out_k, 0, 1) * 255).astype(np.uint8)]), "RGBA")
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
dr.text((8, 9), "BEFORE", fill=(20, 20, 20)); dr.text((W2 + 32, 9), "AFTER", fill=(20, 20, 20))
canvas.save(os.path.join(OUT, "color_before_after.png"))

ov = bef.copy()
ov[filled] = (ov[filled] * 0.3 + np.array([30, 205, 90]) * 0.7).astype(np.uint8)
ov[weak & ~filled] = (ov[weak & ~filled] * 0.55 + np.array([255, 195, 40]) * 0.45).astype(np.uint8)
Image.fromarray(ov).resize((W2, H2), Image.LANCZOS).save(os.path.join(OUT, "color_diff.png"))
out_img.save(os.path.join(OUT, "color_restored.png"))
bef_img.save(os.path.join(OUT, "color_base_extracted.png"))

# 两处局部放大：左半空心字、右侧糊块
crops = [(40, 300, 300, 560, "hollow"), (430, 120, 700, 620, "blob")]
for (x1, y1, x2, y2, tag) in crops:
    x2, y2 = min(x2, w_), min(y2, h_)
    c1 = Image.fromarray(bef[y1:y2, x1:x2]); c2 = Image.fromarray(aft[y1:y2, x1:x2])
    sc = 2.2
    cw, ch = int((x2 - x1) * sc), int((y2 - y1) * sc)
    cc = Image.new("RGB", (cw * 2 + 20, ch + 28), (252, 252, 252))
    cc.paste(c1.resize((cw, ch), Image.LANCZOS), (0, 24))
    cc.paste(c2.resize((cw, ch), Image.LANCZOS), (cw + 20, 24))
    ImageDraw.Draw(cc).text((6, 6), "BEFORE / AFTER  " + tag, fill=(20, 20, 20))
    cc.save(os.path.join(OUT, "color_zoom_" + tag + ".png"))
print("存 out\\color_before_after.png / color_restored.png / color_diff.png / color_zoom_*.png")
