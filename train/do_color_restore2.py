# -*- coding: utf-8 -*-
"""补色 v2：先反混合(去掉棋盘格对 RGB 的稀释)，再统计主色/提色/填笔画内部"""
import numpy as np, colorsys, os
from PIL import Image, ImageDraw, ImageFilter

SRC = r"C:\Users\Administrator\AppData\Local\Doubao\User Data\ClipboardTemp\7e90664e-4928-4d3d-88d6-a7cff65622ef.png"
OUT = r"D:\cutout-tools\seal-ai\out"
im = Image.open(SRC).convert("RGBA")
arr = np.asarray(im).astype(np.float32)
A, RGB = arr[..., 3] / 255.0, arr[..., :3]
ys, xs = np.nonzero(A > 0.2)
bb = (xs.min(), ys.min(), xs.max() + 1, ys.max() + 1)
base = im.crop(bb)
a0 = np.asarray(base)[..., 3].astype(np.float32) / 255.0
rgb0 = np.asarray(base)[..., :3].astype(np.float32)

# ---- 检测棋盘格周期与相位 ----
h_, w_ = a0.shape
g = rgb0.mean(2)
trans = a0 < 0.05
best = None
for s in range(8, 25):
    for ph in range(s):
        for q in range(s):
            yy, xx = np.mgrid[0:h_, 0:w_]
            pred = (((xx + ph) // s) + ((yy + q) // s)) % 2
            m = trans & (g > 30) & (g < 90)
            if m.sum() < 1000: continue
            acc = float(((pred[m] == 1) & (g[m] > 55)).mean() + ((pred[m] == 0) & (g[m] < 50)).mean())
            if best is None or acc > best[0]: best = (acc, s, ph, q)
acc, s, ph, q = best
print("棋盘格 周期=%d 相位=(%d,%d) 拟合准确率=%.3f" % (s, ph, q, acc))
yy, xx = np.mgrid[0:h_, 0:w_]
dark = (((xx + ph) // s) + ((yy + q) // s)) % 2 == 0
bg = np.where(dark[..., None], 42.0, 58.0) * np.ones((1, 1, 3), np.float32)

# ---- 反混合 ----
a_safe = np.maximum(a0, 1e-3)[..., None]
true_rgb = (rgb0 - bg * (1 - a0[..., None])) / a_safe
true_rgb[a0 < 0.02] = 0
true_rgb = true_rgb.clip(0, 255)
print("反混合后 半透明区(0.15<a<0.7) 平均RGB", true_rgb[(a0 > 0.15) & (a0 < 0.7)].mean(0).round(1))

# ---- 主色 ----
hsv = np.asarray(Image.fromarray(np.dstack([true_rgb, (a0 * 255)]).astype(np.uint8), "RGBA").convert("HSV"), np.float32)
H, S, V = hsv[..., 0], hsv[..., 1] / 255.0, hsv[..., 2] / 255.0
solid = (a0 > 0.6) & (S > 0.45)
h_med = float(np.median(H[solid])); s_med = float(np.median(S[solid])); v_med = float(np.median(V[solid]))
s_hi = float(np.percentile(S[solid], 75))
print("主色 H=%.1f (≈%d°) S_med=%.2f S_p75=%.2f V_med=%.2f | 实心像素 %.1f%%" % (
    h_med, int(h_med / 255 * 360), s_med, s_hi, v_med, 100 * solid.mean()))

def to_rgb(h, s, v): return np.array(colorsys.hsv_to_rgb(h / 255.0, min(1, s), min(1, v)), np.float32) * 255

# ---- 1) 提色：确有墨但饱和度不足 ----
out_rgb = true_rgb.copy()
s_t = max(s_hi * 0.95, 0.60)
dh = np.abs(H - h_med); dh = np.minimum(dh, 255 - dh) / 255 * 360
weak = (a0 > 0.30) & (S < s_t * 0.80) & (V > 0.18) & (dh < 22)
if weak.sum():
    S2 = np.where(weak, np.minimum(s_t, S * 1.6 + 0.25), S)
    img2 = Image.fromarray(np.dstack([H, S2 * 255, V * 255]).astype(np.uint8), "HSV").convert("RGB")
    r2 = np.asarray(img2, np.float32)
    out_rgb[weak] = 0.6 * r2[weak] + 0.4 * true_rgb[weak]
print("提色 %d px (%.2f%%)" % (int(weak.sum()), 100 * weak.mean()))

# ---- 2) 笔画内部填充（空心字变实心），半径按笔宽 ----
bin0 = (a0 > 0.30).astype(np.uint8)
bimg = Image.fromarray(bin0 * 255)
closed = np.asarray(bimg.filter(ImageFilter.MaxFilter(7)).filter(ImageFilter.MinFilter(7)), np.float32) / 255
fill = (closed > 0.5) & (a0 < 0.30)
# 只留"被墨包围"的新增区：与原墨的距离 ≤ 3px
near = np.asarray(bimg.filter(ImageFilter.MaxFilter(7)), np.float32) / 255
fill &= near > 0.5
print("笔画内部填充 %d px (%.2f%%)" % (int(fill.sum()), 100 * fill.mean()))
if fill.any():
    rng = np.random.default_rng(11)
    nz = rng.normal(1.0, 0.09, fill.shape).clip(0.74, 1.0)
    col = to_rgb(h_med, s_t * 0.92, max(v_med, 0.55))
    out_rgb[fill] = col[None, :] * nz[fill][:, None]

out_A = a0.copy()
out_A[fill] = 0.72
out_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8),
                                      (out_A * 255).clip(0, 255).astype(np.uint8)]), "RGBA")

# ---- 输出：白底前后对照 + 差异 ----
def on_white(img, bgc=(255, 255, 255)):
    a = np.asarray(img)[..., 3:4].astype(np.float32) / 255
    rgb = np.asarray(img)[..., :3].astype(np.float32)
    b = np.array(bgc, np.float32)
    return (rgb * a + b * (1 - a)).clip(0, 255).astype(np.uint8)

before_flat = on_white(Image.fromarray(np.dstack([true_rgb, (a0 * 255)]).astype(np.uint8), "RGBA"))
after_flat = on_white(out_img)
ov = before_flat.copy()
gb = fill; yb = weak & ~fill
ov[gb] = (ov[gb] * 0.3 + np.array([30, 200, 80]) * 0.7).astype(np.uint8)
ov[yb] = (ov[yb] * 0.65 + np.array([255, 200, 50]) * 0.35).astype(np.uint8)

z = 1.35; W2, H2 = int(w_ * z), int(h_ * z)
canvas = Image.new("RGB", (W2 * 2 + 24, H2 + 40), (245, 245, 245))
canvas.paste(Image.fromarray(before_flat).resize((W2, H2), Image.LANCZOS), (0, 32))
canvas.paste(Image.fromarray(after_flat).resize((W2, H2), Image.LANCZOS), (W2 + 24, 32))
d = ImageDraw.Draw(canvas)
d.text((8, 10), "BEFORE  platform cutout (unmixed)", fill=(20, 20, 20))
d.text((W2 + 32, 10), "AFTER  color restored", fill=(20, 20, 20))
canvas.save(os.path.join(OUT, "color_before_after.png"))
Image.fromarray(ov).resize((W2, H2), Image.LANCZOS).save(os.path.join(OUT, "color_diff.png"))
out_img.save(os.path.join(OUT, "color_restored.png"))
print("存 out\\color_before_after.png / color_diff.png / color_restored.png")
