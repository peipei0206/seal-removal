# -*- coding: utf-8 -*-
"""补色 v10：环带内闭运算补断口(外环+内弧) + 浅粉提浓 + 灰边纠色"""
import numpy as np, colorsys, os
from PIL import Image, ImageDraw, ImageFilter
from collections import deque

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
Hh, Ss, Vv = hsv[..., 0], hsv[..., 1] / 255, hsv[..., 2] / 255
solid = (k > 0.6) & (Ss > 0.45)
h_med = float(np.median(Hh[solid])); s_hi = float(np.percentile(Ss[solid], 80)); v_med = float(np.median(Vv[solid]))
def to_rgb(h, s, v): return np.array(colorsys.hsv_to_rgb(h / 255.0, min(1, s), min(1, v)), np.float32) * 255
col = to_rgb(h_med, max(s_hi, 0.66) * 0.96, max(v_med, 0.62))
print("章区 %dx%d 主色 RGB=(%.0f,%.0f,%.0f)" % (w_, h_, col[0], col[1], col[2]))

yy, xx = np.mgrid[0:h_, 0:w_]
cx, cy = xx[k > 0.3].mean(), yy[k > 0.3].mean()
dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
R = dist[k > 0.3].max()
print("圆心 (%.0f,%.0f) 半径 %.0f" % (cx, cy, R))

out_rgb = true_rgb.copy(); out_k = k.copy()

# 1) 提色 + 灰边纠正
s_t = max(s_hi * 0.98, 0.66)
dh = np.abs(Hh - h_med); dh = np.minimum(dh, 255 - dh) / 255 * 360
weak = (k > 0.22) & (Ss < s_t * 0.88) & (Vv > 0.10) & (dh < 30)
S2 = np.where(weak, np.minimum(s_t, Ss * 1.5 + 0.28), Ss)
V2 = np.where(weak, np.minimum(Vv * 1.12, 0.90), Vv)
r2 = np.asarray(Image.fromarray(np.dstack([Hh, S2 * 255, V2 * 255]).astype(np.uint8), "HSV").convert("RGB"), np.float32)
out_rgb[weak] = 0.7 * r2[weak] + 0.3 * true_rgb[weak]
gray = (k > 0.15) & (Ss < 0.22)
out_rgb[gray] = col
print("提色 %d | 灰边纠色 %d" % (int(weak.sum()), int(gray.sum())))

# 2) 浅粉提浓（字/编号）
bin0 = Image.fromarray(((k > 0.25) * 255).astype(np.uint8))
near = np.asarray(bin0.filter(ImageFilter.MaxFilter(11)), np.float32) / 255 > 0.5
cand = near & (k >= 0.022) & (k < 0.40)
out_rgb[cand] = col
rng = np.random.default_rng(77)
nz = rng.normal(1.0, 0.09, cand.shape).clip(0.80, 1.0)
out_k[cand] = np.maximum(out_k[cand], 0.70 * nz[cand])
print("浅粉提浓 %d px (%.2f%%)" % (int(cand.sum()), 100 * cand.mean()))

# 3) 环带内闭运算补断口：外环 + 内弧
ringband = (dist > 0.70 * R) & (dist < 1.02 * R)
bimg = Image.fromarray(((k > 0.22) * 255).astype(np.uint8))
for Rr in (5, 9, 13):
    cl = np.asarray(bimg.filter(ImageFilter.MaxFilter(Rr)).filter(ImageFilter.MinFilter(Rr)), np.float32) / 255 > 0.5
    newp = cl & ~(k > 0.22) & ringband
    if newp.any():
        lab = np.zeros(newp.shape, np.int32); arc = np.zeros_like(newp, bool)
        for yy2 in range(h_):
            for xx2 in range(w_):
                if newp[yy2, xx2] and lab[yy2, xx2] == 0:
                    q = deque([(yy2, xx2)]); lab[yy2, xx2] = 1; pts = []
                    while q:
                        a, b = q.popleft(); pts.append((a, b))
                        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                            ny, nx = a + dy, b + dx
                            if 0 <= ny < h_ and 0 <= nx < w_ and newp[ny, nx] and lab[ny, nx] == 0:
                                lab[ny, nx] = 1; q.append((ny, nx))
                    if 300 <= len(pts) <= 2600:
                        for (a2, b2) in pts: arc[a2, b2] = True
        if arc.any():
            out_rgb[arc] = col
            out_k[arc] = 0.58
            print("闭合半径 %d：补环断口 %d px" % (Rr, int(arc.sum())))
            break
        else:
            print("闭合半径 %d：无可采纳断口" % Rr)

out_k = np.where(out_k < 0.05, 0, out_k).clip(0, 1)
out_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8), (out_k * 255).astype(np.uint8)]), "RGBA")
bef_img = Image.fromarray(np.dstack([true_rgb.clip(0, 255).astype(np.uint8), (k * 255).astype(np.uint8)]), "RGBA")

def on_white(img):
    a = np.asarray(img)[..., 3:4].astype(np.float32) / 255
    return (np.asarray(img)[..., :3].astype(np.float32) * a + 255 * (1 - a)).clip(0, 255).astype(np.uint8)
bef, aft = on_white(bef_img), on_white(out_img)
z = 1.30; W2, H2 = int(w_ * z), int(h_ * z)
cv = Image.new("RGB", (W2 * 2 + 24, H2 + 36), (252, 252, 252))
cv.paste(Image.fromarray(bef).resize((W2, H2), Image.LANCZOS), (0, 30))
cv.paste(Image.fromarray(aft).resize((W2, H2), Image.LANCZOS), (W2 + 24, 30))
d = ImageDraw.Draw(cv)
d.text((8, 9), "BEFORE", fill=(18, 18, 18)); d.text((W2 + 32, 9), "AFTER", fill=(18, 18, 18))
cv.save(os.path.join(OUT, "color_before_after.png"))
ov = bef.copy()
ov[cand] = (ov[cand] * 0.25 + np.array([20, 200, 80]) * 0.75).astype(np.uint8)
ov[gray] = (ov[gray] * 0.3 + np.array([190, 190, 20]) * 0.7).astype(np.uint8)
Image.fromarray(ov).resize((W2, H2), Image.LANCZOS).save(os.path.join(OUT, "color_diff.png"))
out_img.save(os.path.join(OUT, "color_restored.png"))
for tag, (x1, y1, x2, y2) in {"ring": (60, 20, 430, 330), "num": (170, 40, 400, 170)}.items():
    x2, y2 = min(x2, w_), min(y2, h_)
    cw, ch = int((x2 - x1) * 2.4), int((y2 - y1) * 2.4)
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(Image.fromarray(bef[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(Image.fromarray(aft[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "BEFORE / AFTER  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "color_zoom_" + tag + ".png"))
print("done")
