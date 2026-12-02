# -*- coding: utf-8 -*-
"""补色 v11：细线补弧(只保留弧半径±3px) + 编号带局部增强"""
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
yy, xx = np.mgrid[0:h_, 0:w_]
cx, cy = xx[k > 0.3].mean(), yy[k > 0.3].mean()
dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
R = dist[k > 0.3].max()
ang = (np.degrees(np.arctan2(yy - cy, xx - cx)) + 360) % 360

out_rgb = true_rgb.copy(); out_k = k.copy()

s_t = max(s_hi * 0.98, 0.66)
dh = np.abs(Hh - h_med); dh = np.minimum(dh, 255 - dh) / 255 * 360
weak = (k > 0.22) & (Ss < s_t * 0.88) & (Vv > 0.10) & (dh < 30)
S2 = np.where(weak, np.minimum(s_t, Ss * 1.5 + 0.28), Ss)
V2 = np.where(weak, np.minimum(Vv * 1.12, 0.90), Vv)
r2 = np.asarray(Image.fromarray(np.dstack([Hh, S2 * 255, V2 * 255]).astype(np.uint8), "HSV").convert("RGB"), np.float32)
out_rgb[weak] = 0.7 * r2[weak] + 0.3 * true_rgb[weak]
gray = (k > 0.15) & (Ss < 0.22)
out_rgb[gray] = col

bin0 = Image.fromarray(((k > 0.25) * 255).astype(np.uint8))
near = np.asarray(bin0.filter(ImageFilter.MaxFilter(11)), np.float32) / 255 > 0.5
cand = near & (k >= 0.022) & (k < 0.40)
out_rgb[cand] = 0.55 * col[None, :] + 0.45 * true_rgb[cand]
rng = np.random.default_rng(77)
nz = rng.normal(1.0, 0.09, cand.shape).clip(0.80, 1.0)
out_k[cand] = np.maximum(out_k[cand], 0.70 * nz[cand])

# 编号带局部增强（顶部偏左）
numband = (dist > 0.52 * R) & (dist < 0.80 * R) & (ang > 250) & (ang < 292)
nb = numband & (k > 0.015)
boost = np.where(nb, np.power(k, 0.42) * 1.25, 0)
out_k[nb] = np.maximum(out_k[nb], np.clip(boost[nb], 0, 0.85))
pass  # 编号只提浓度，不改色
print("编号带增强 %d px" % int(nb.sum()))

# 细线补弧：环带闭运算后只保留弧半径±3px
ringband = (dist > 0.70 * R) & (dist < 1.02 * R)
bimg = Image.fromarray(((k > 0.22) * 255).astype(np.uint8))
for Rr in (9, 13):
    cl = np.asarray(bimg.filter(ImageFilter.MaxFilter(Rr)).filter(ImageFilter.MinFilter(Rr)), np.float32) / 255 > 0.5
    newp = cl & ~(k > 0.22) & ringband
    if not newp.any(): continue
    # 分连通块，按"弧中位半径"取细线
    lab = np.zeros(newp.shape, np.int32); keep = np.zeros_like(newp, bool)
    for yy2 in range(h_):
        for xx2 in range(w_):
            if newp[yy2, xx2] and lab[yy2, xx2] == 0:
                q = deque([(yy2, xx2)]); lab[yy2, xx2] = 1; pts = []
                while q:
                    a, b = q.popleft(); pts.append((a, b))
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = a + dy, b + dx
                        if 0 <= ny < h_ and 0 <= nx < w_ and newp[ny, nx] and lab[ny, nx] == 0:
                            lab[ny, nx] = 1; q.append((ny, nx))
                if 400 <= len(pts) <= 2400:
                    ds = np.array([dist[a2, b2] for a2, b2 in pts])
                    rr = np.median(ds)
                    for (a2, b2) in pts:
                        if abs(dist[a2, b2] - rr) < 3.2: keep[a2, b2] = True
    if keep.any():
        out_rgb[keep] = col
        out_k[keep] = 0.55
        print("闭合半径 %d：细线补弧 %d px" % (Rr, int(keep.sum())))
        break

out_k = np.where(out_k < 0.05, 0, out_k).clip(0, 1)
out_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8), (out_k * 255).astype(np.uint8)]), "RGBA")
bef_img = Image.fromarray(np.dstack([true_rgb.clip(0, 255).astype(np.uint8), (k * 255).astype(np.uint8)]), "RGBA")
def on_white(img):
    a = np.asarray(img)[..., 3:4].astype(np.float32) / 255
    return (np.asarray(img)[..., :3].astype(np.float32) * a + 255 * (1 - a)).clip(0, 255).astype(np.uint8)
bef, aft = on_white(bef_img), on_white(out_img)
z = 1.30; W2, H2 = int(w_ * z), int(h_ * z)
cvv = Image.new("RGB", (W2 * 2 + 24, H2 + 36), (252, 252, 252))
cvv.paste(Image.fromarray(bef).resize((W2, H2), Image.LANCZOS), (0, 30))
cvv.paste(Image.fromarray(aft).resize((W2, H2), Image.LANCZOS), (W2 + 24, 30))
ImageDraw.Draw(cvv).text((8, 9), "BEFORE", fill=(18, 18, 18)); ImageDraw.Draw(cvv).text((W2 + 32, 9), "AFTER", fill=(18, 18, 18))
cvv.save(os.path.join(OUT, "color_before_after.png"))
ov = bef.copy()
ov[cand] = (ov[cand] * 0.25 + np.array([20, 200, 80]) * 0.75).astype(np.uint8)
ov[nb] = (ov[nb] * 0.2 + np.array([250, 120, 20]) * 0.8).astype(np.uint8)
Image.fromarray(ov).resize((W2, H2), Image.LANCZOS).save(os.path.join(OUT, "color_diff.png"))
out_img.save(os.path.join(OUT, "color_restored.png"))
for tag, (x1, y1, x2, y2) in {"ring": (60, 20, 430, 330), "num": (170, 45, 400, 165)}.items():
    x2, y2 = min(x2, w_), min(y2, h_)
    cw, ch = int((x2 - x1) * 2.4), int((y2 - y1) * 2.4)
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(Image.fromarray(bef[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(Image.fromarray(aft[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "BEFORE / AFTER  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "color_zoom_" + tag + ".png"))
print("done")

