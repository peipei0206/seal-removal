# -*- coding: utf-8 -*-
"""补色 v9：补内弧断口 + 编号带提浓 + 清灰色残边"""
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
Hh, Ss, Vv = hsv[..., 0], hsv[..., 1] / 255, hsv[..., 2] / 255
solid = (k > 0.6) & (Ss > 0.45)
h_med = float(np.median(Hh[solid])); s_hi = float(np.percentile(Ss[solid], 80)); v_med = float(np.median(Vv[solid]))
def to_rgb(h, s, v): return np.array(colorsys.hsv_to_rgb(h / 255.0, min(1, s), min(1, v)), np.float32) * 255
col = to_rgb(h_med, max(s_hi, 0.66) * 0.96, max(v_med, 0.62))
print("章区 %dx%d 主色 RGB=(%.0f,%.0f,%.0f)" % (w_, h_, col[0], col[1], col[2]))

# 几何：中心与半径
yy, xx = np.mgrid[0:h_, 0:w_]
cx, cy = (xx[k > 0.3].mean(), yy[k > 0.3].mean())
prof = []
for rr in np.arange(0.30, 1.02, 0.005):
    t = np.linspace(0, 2 * np.pi, 720, endpoint=False)
    xi = (cx + rr * min(h_, w_) / 2 * np.cos(t)).astype(int)
    yi = (cy + rr * min(h_, w_) / 2 * np.sin(t)).astype(int)
    ok = (xi >= 0) & (xi < w_) & (yi >= 0) & (yi < h_)
    kv = k[yi[ok], xi[ok]]
    prof.append((rr, (kv > 0.25).mean(), kv.mean()))
prof = np.array(prof)
print("半径剖面(覆盖率>0.5 的圈):", [(round(p[0], 2), round(p[1], 2)) for p in prof if p[1] > 0.5][:8])

# 外环 = 覆盖率最高的圈；内弧 = 内侧另一个局部峰值
order = prof[np.argsort(-prof[:, 1])]
r_out = order[0][0]
cands = prof[(prof[:, 1] > 0.35) & (prof[:, 0] < r_out - 0.04)]
r_in = cands[np.argsort(-cands[:, 0])][0][0] if len(cands) else r_out * 0.82
print("外环 r=%.2f  内弧 r=%.2f" % (r_out, r_in))

out_rgb = true_rgb.copy()
out_k = k.copy()

# 1) 提色
s_t = max(s_hi * 0.98, 0.66)
dh = np.abs(Hh - h_med); dh = np.minimum(dh, 255 - dh) / 255 * 360
weak = (k > 0.25) & (Ss < s_t * 0.88) & (Vv > 0.10) & (dh < 28)
S2 = np.where(weak, np.minimum(s_t, Ss * 1.5 + 0.28), Ss)
V2 = np.where(weak, np.minimum(Vv * 1.12, 0.90), Vv)
r2 = np.asarray(Image.fromarray(np.dstack([Hh, S2 * 255, V2 * 255]).astype(np.uint8), "HSV").convert("RGB"), np.float32)
out_rgb[weak] = 0.7 * r2[weak] + 0.3 * true_rgb[weak]
# 灰色残边：有墨但没色 → 直接给主色
gray = (k > 0.18) & (Ss < 0.22)
out_rgb[gray] = col
print("提色 %d | 灰边纠正 %d" % (int(weak.sum()), int(gray.sum())))

# 2) 浅粉提浓（字与编号）
bin0 = Image.fromarray(((k > 0.25) * 255).astype(np.uint8))
near = np.asarray(bin0.filter(ImageFilter.MaxFilter(9)), np.float32) / 255 > 0.5
cand = near & (k >= 0.025) & (k < 0.38)
out_rgb[cand] = col
rng = np.random.default_rng(41)
nz = rng.normal(1.0, 0.09, cand.shape).clip(0.78, 1.0)
out_k[cand] = np.maximum(out_k[cand], 0.66 * nz[cand])
print("浅粉提浓 %d px" % int(cand.sum()))

# 3) 内弧断口补线
t = np.linspace(0, 2 * np.pi, 1440, endpoint=False)
xi = (cx + r_in * min(h_, w_) / 2 * np.cos(t)).astype(int)
yi = (cy + r_in * min(h_, w_) / 2 * np.sin(t)).astype(int)
kv = k[np.clip(yi, 0, h_ - 1), np.clip(xi, 0, w_ - 1)]
hit = kv > 0.22
gap = ~hit
arc = np.zeros_like(k, bool)
n_arc = 0
i = 0
while i < len(t):
    if gap[i]:
        j = i
        while j < len(t) and gap[j]: j += 1
        seg = j - i
        # 补：短缺口(3~28°)，两端 8° 内有墨
        a, b = (i - 8) % len(t), (j + 8) % len(t)
        if 3 <= seg <= int(0.078 * len(t)) and hit[a] and hit[b]:
            for q in range(i, j):
                for dr in np.arange(-2.2, 2.3, 1.0):
                    XI = int(round(cx + (r_in * min(h_, w_) / 2 + dr) * np.cos(t[q])))
                    YI = int(round(cy + (r_in * min(h_, w_) / 2 + dr) * np.sin(t[q])))
                    if 0 <= YI < h_ and 0 <= XI < w_:
                        arc[YI, XI] = True
            n_arc += 1
        i = j
    else:
        i += 1
print("内弧断口补线 %d 段，%d px" % (n_arc, int(arc.sum())))
if arc.any():
    out_rgb[arc] = col
    out_k[arc] = 0.60

out_k = np.where(out_k < 0.05, 0, out_k).clip(0, 1)
out_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8), (out_k * 255).astype(np.uint8)]), "RGBA")
bef_img = Image.fromarray(np.dstack([true_rgb.clip(0, 255).astype(np.uint8), (k * 255).astype(np.uint8)]), "RGBA")

def on_white(img):
    a = np.asarray(img)[..., 3:4].astype(np.float32) / 255
    return (np.asarray(img)[..., :3].astype(np.float32) * a + 255 * (1 - a)).clip(0, 255).astype(np.uint8)
bef, aft = on_white(bef_img), on_white(out_img)
z = 1.30; W2, H2 = int(w_ * z), int(h_ * z)
canvas = Image.new("RGB", (W2 * 2 + 24, H2 + 36), (252, 252, 252))
canvas.paste(Image.fromarray(bef).resize((W2, H2), Image.LANCZOS), (0, 30))
canvas.paste(Image.fromarray(aft).resize((W2, H2), Image.LANCZOS), (W2 + 24, 30))
d = ImageDraw.Draw(canvas)
d.text((8, 9), "BEFORE", fill=(18, 18, 18)); d.text((W2 + 32, 9), "AFTER", fill=(18, 18, 18))
canvas.save(os.path.join(OUT, "color_before_after.png"))
ov = bef.copy()
ov[cand] = (ov[cand] * 0.25 + np.array([20, 200, 80]) * 0.75).astype(np.uint8)
ov[gray] = (ov[gray] * 0.3 + np.array([180, 180, 20]) * 0.7).astype(np.uint8)
ov[arc] = (ov[arc] * 0.2 + np.array([40, 120, 255]) * 0.8).astype(np.uint8)
Image.fromarray(ov).resize((W2, H2), Image.LANCZOS).save(os.path.join(OUT, "color_diff.png"))
out_img.save(os.path.join(OUT, "color_restored.png"))
for tag, (x1, y1, x2, y2) in {"ring": (40, 10, 420, 300), "num": (150, 40, 420, 190)}.items():
    x2, y2 = min(x2, w_), min(y2, h_)
    cw, ch = int((x2 - x1) * 2.4), int((y2 - y1) * 2.4)
    cc = Image.new("RGB", (cw * 2 + 20, ch + 26), (252, 252, 252))
    cc.paste(Image.fromarray(bef[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (0, 22))
    cc.paste(Image.fromarray(aft[y1:y2, x1:x2]).resize((cw, ch), Image.LANCZOS), (cw + 20, 22))
    ImageDraw.Draw(cc).text((6, 5), "BEFORE / AFTER  " + tag, fill=(18, 18, 18))
    cc.save(os.path.join(OUT, "color_zoom_" + tag + ".png"))
print("done")
