# -*- coding: utf-8 -*-
"""补色 v5：反解不透明度 -> 提色 -> 填笔画封闭内孔(空心字变实心)，糊块不碰"""
import numpy as np, colorsys, os
from PIL import Image, ImageDraw, ImageFilter
from collections import deque

SRC = r"C:\Users\Administrator\AppData\Local\Doubao\User Data\ClipboardTemp\7e90664e-4928-4d3d-88d6-a7cff65622ef.png"
OUT = r"D:\cutout-tools\seal-ai\out"
arr = np.asarray(Image.open(SRC).convert("RGB")).astype(np.float32)
h0, w0 = arr.shape[:2]
red0 = arr[..., 0] - (arr[..., 1] + arr[..., 2]) / 2
ys, xs = np.nonzero(red0 > 25)
bb = (max(0, xs.min() - 10), max(0, ys.min() - 10), min(w0, xs.max() + 11), min(h0, ys.max() + 11))
base = arr[bb[1]:bb[3], bb[0]:bb[2]]
h_, w_ = base.shape[:2]
print("章区 %dx%d" % (w_, h_))

BG = 50.0
red = base[..., 0] - (base[..., 1] + base[..., 2]) / 2
k = np.clip(red / 108.0, 0, 1); k[red < 12] = 0
k = np.asarray(Image.fromarray((k * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3)), np.float32) / 255
true_rgb = (BG + (base - BG) / np.maximum(k, 0.06)[..., None]).clip(0, 255)
hsv = np.asarray(Image.fromarray(np.dstack([true_rgb, (k * 255)]).astype(np.uint8), "RGBA").convert("HSV"), np.float32)
H, S, V = hsv[..., 0], hsv[..., 1] / 255, hsv[..., 2] / 255
solid = (k > 0.6) & (S > 0.45)
h_med = float(np.median(H[solid])); s_hi = float(np.percentile(S[solid], 80)); v_med = float(np.median(V[solid]))
print("章色 H≈%d° S_p80=%.2f V_med=%.2f" % (int(h_med / 255 * 360), s_hi, v_med))
def to_rgb(h, s, v): return np.array(colorsys.hsv_to_rgb(h / 255.0, min(1, s), min(1, v)), np.float32) * 255

# ---- 提色 ----
out_rgb = true_rgb.copy()
s_t = max(s_hi * 0.98, 0.66)
dh = np.abs(H - h_med); dh = np.minimum(dh, 255 - dh) / 255 * 360
weak = (k > 0.28) & (S < s_t * 0.85) & (V > 0.10) & (dh < 26)
S2 = np.where(weak, np.minimum(s_t, S * 1.55 + 0.30), S)
V2 = np.where(weak, np.minimum(V * 1.15, 0.90), V)
r2 = np.asarray(Image.fromarray(np.dstack([H, S2 * 255, V2 * 255]).astype(np.uint8), "HSV").convert("RGB"), np.float32)
out_rgb[weak] = 0.7 * r2[weak] + 0.3 * true_rgb[weak]
print("提色 %d px (%.1f%%)" % (int(weak.sum()), 100 * weak.mean()))

# ---- 找笔画封闭内孔（空心字） ----
bin0 = (k > 0.30)
bimg = Image.fromarray((bin0 * 255).astype(np.uint8))
flood = bimg.copy()
for pt in [(0, 0), (w_ - 1, 0), (0, h_ - 1), (w_ - 1, h_ - 1)]:
    ImageDraw.floodfill(flood, pt, 200, thresh=1)
outside = np.asarray(flood) == 200
holes = (~bin0) & (~outside)
maxhole = int(0.006 * bin0.sum())   # 限制单孔面积，防把环内大空腔填成红饼
lab = np.zeros(holes.shape, np.int32); fill_mask = np.zeros_like(holes, bool); nH = 0
for yy in range(h_):
    for xx in range(w_):
        if holes[yy, xx] and lab[yy, xx] == 0:
            q = deque([(yy, xx)]); lab[yy, xx] = 1; pts = []
            while q:
                cy, cx = q.popleft(); pts.append((cy, cx))
                for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < h_ and 0 <= nx < w_ and holes[ny, nx] and lab[ny, nx] == 0:
                        lab[ny, nx] = 1; q.append((ny, nx))
            if len(pts) <= maxhole:
                nH += 1
                for (yy2, xx2) in pts: fill_mask[yy2, xx2] = True
print("封闭内孔 %d 处，填入 %d px (%.2f%%)" % (nH, int(fill_mask.sum()), 100 * fill_mask.mean()))
if fill_mask.any():
    rng = np.random.default_rng(5)
    nz = rng.normal(1.0, 0.08, fill_mask.shape).clip(0.78, 1.0)
    col = to_rgb(h_med, s_t * 0.94, max(v_med, 0.60))
    out_rgb[fill_mask] = col[None, :] * nz[fill_mask][:, None]

out_k = np.maximum(k, np.where(fill_mask, 0.76, 0).astype(np.float32))
out_k[(out_k > 0) & (out_k < 0.14)] = 0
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
dr.text((8, 9), "BEFORE", fill=(18, 18, 18)); dr.text((W2 + 32, 9), "AFTER", fill=(18, 18, 18))
canvas.save(os.path.join(OUT, "color_before_after.png"))
ov = bef.copy()
ov[fill_mask] = (ov[fill_mask] * 0.28 + np.array([30, 205, 90]) * 0.72).astype(np.uint8)
ov[weak & ~fill_mask] = (ov[weak & ~fill_mask] * 0.5 + np.array([255, 195, 40]) * 0.5).astype(np.uint8)
Image.fromarray(ov).resize((W2, H2), Image.LANCZOS).save(os.path.join(OUT, "color_diff.png"))
out_img.save(os.path.join(OUT, "color_restored.png"))
bef_img.save(os.path.join(OUT, "color_base_extracted.png"))
for tag, (x1, y1, x2, y2) in {"hollow": (30, 300, 300, 580), "blob": (430, 110, 700, 620)}.items():
    x2, y2 = min(x2, w_), min(y2, h_)
    cw, ch = int((x2 - x1) * 2.1), int((y2 - y1) * 2.1)
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(Image.fromarray(bef[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(Image.fromarray(aft[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "BEFORE / AFTER  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "color_zoom_" + tag + ".png"))
print("存 out\\color_before_after.png / color_zoom_hollow.png / color_zoom_blob.png")
