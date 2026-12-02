# -*- coding: utf-8 -*-
"""补色 v3：这张 PNG 其实是带棋盘格的预览截图(alpha 是整块矩形)，先从 RGB 反解真实章，再补色"""
import numpy as np, colorsys, os
from PIL import Image, ImageDraw, ImageFilter

SRC = r"C:\Users\Administrator\AppData\Local\Doubao\User Data\ClipboardTemp\7e90664e-4928-4d3d-88d6-a7cff65622ef.png"
OUT = r"D:\cutout-tools\seal-ai\out"
im = Image.open(SRC).convert("RGBA")
arr = np.asarray(im).astype(np.float32)
A, RGB = arr[..., 3] / 255.0, arr[..., :3]
ys, xs = np.nonzero(A > 0.15)
bb = (xs.min(), ys.min(), xs.max() + 1, ys.max() + 1)
base = np.asarray(im.crop(bb).convert("RGB")).astype(np.float32)
h_, w_ = base.shape[:2]
print("章区 %dx%d" % (w_, h_))

# ---- 1. 拟合棋盘格 ----
g = base.mean(2)
graypx = (g > 33) & (g < 68)
best = (0, 14, 0, 0)
for s in range(8, 26):
    for phx in range(0, s, 2):
        for phy in range(0, s, 2):
            yy, xx = np.mgrid[0:h_, 0:w_]
            pred = (((xx + phx) // s) + ((yy + phy) // s)) % 2
            if graypx.sum() < 5000: continue
            acc = float((((pred == 0) & (g < 50)) | ((pred == 1) & (g >= 50)))[graypx].mean())
            if acc > best[0]: best = (acc, s, phx, phy)
acc, s, phx, phy = best
print("棋盘格 %dpx 相位(%d,%d) 一致率 %.3f" % (s, phx, phy, acc))
yy, xx = np.mgrid[0:h_, 0:w_]
pattern = (((xx + phx) // s) + ((yy + phy) // s)) % 2
bg = np.stack([np.where(pattern == 1, 58.0, 42.0)] * 3, -1)[..., :3]

# ---- 2. 主色与不透明度反解 ----
r_ = base[..., 0]; gg = base[..., 1]; bb_ = base[..., 2]
core = (r_ > 110) & (r_ - gg > 45) & (r_ - bb_ > 40)
seal = np.median(base[core], 0) if core.sum() > 200 else np.array([170, 60, 60], np.float32)
d = seal - bg
k = ((base - bg) * d).sum(2) / (d * d).sum(2).clip(1e-3)   # 投影求混合系数
k = np.clip(k, 0, 1.08).clip(0, 1)
# 去掉棋盘格造成的噪点：只有当观测真的偏离背景才保留
dev = np.abs(base - bg).mean(2)
k[dev < 8] = 0
ka = np.asarray(Image.fromarray((k * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3)), np.float32) / 255
true_rgb = bg + (base - bg) / np.maximum(ka, 1e-2)[..., None]
true_rgb = true_rgb.clip(0, 255)
print("反解：seal≈(%.0f,%.0f,%.0f)  不透明像素(k>0.5) %.2f%%  k 均值 %.2f" % (seal[0], seal[1], seal[2], 100 * (ka > 0.5).mean(), ka.mean()))

hsv = np.asarray(Image.fromarray(np.dstack([true_rgb, (ka * 255)]).astype(np.uint8), "RGBA").convert("HSV"), np.float32)
H, S, V = hsv[..., 0], hsv[..., 1] / 255.0, hsv[..., 2] / 255.0
solid = (ka > 0.65) & (S > 0.4)
h_med = float(np.median(H[solid])); s_med = float(np.median(S[solid])); v_med = float(np.median(V[solid]))
s_hi = float(np.percentile(S[solid], 75))
print("章色 H=%.0f(≈%d°) S_med=%.2f S_p75=%.2f V_med=%.2f  实心 %.1f%%" % (h_med, int(h_med / 255 * 360), s_med, s_hi, v_med, 100 * solid.mean()))

def to_rgb(h, s, v): return np.array(colorsys.hsv_to_rgb(h / 255.0, min(1, s), min(1, v)), np.float32) * 255

# ---- 3. 提色 ----
out_rgb = true_rgb.copy()
s_t = max(s_hi, 0.62)
dh = np.abs(H - h_med); dh = np.minimum(dh, 255 - dh) / 255 * 360
weak = (ka > 0.35) & (S < s_t * 0.82) & (V > 0.15) & (dh < 24)
if weak.sum():
    S2 = np.where(weak, np.minimum(s_t, S * 1.5 + 0.3), S)
    hsv2 = np.stack([H, S2 * 255, np.minimum(V * 1.12, 0.92) * 255], -1).astype(np.uint8)
    r2 = np.asarray(Image.fromarray(hsv2, "HSV").convert("RGB"), np.float32)
    out_rgb[weak] = 0.65 * r2[weak] + 0.35 * true_rgb[weak]
print("提色 %d px (%.1f%%)" % (int(weak.sum()), 100 * weak.mean()))

# ---- 4. 笔画内部填充 ----
bin0 = (ka > 0.32).astype(np.uint8)
bimg = Image.fromarray(bin0 * 255)
closed = np.asarray(bimg.filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.MinFilter(5)), np.float32) / 255
near = np.asarray(bimg.filter(ImageFilter.MaxFilter(3)), np.float32) / 255
fill = (closed > 0.5) & (ka < 0.35) & (near > 0.5)
print("笔画内部填充 %d px (%.2f%%)" % (int(fill.sum()), 100 * fill.mean()))
if fill.any():
    rng = np.random.default_rng(9)
    nz = rng.normal(1.0, 0.09, fill.shape).clip(0.74, 1.0)
    col = to_rgb(h_med, s_t * 0.92, max(v_med, 0.55))
    out_rgb[fill] = col[None, :] * nz[fill][:, None]

out_A = np.maximum(ka, np.where(fill, 0.74, 0).astype(np.float32))
out_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8),
                                     (np.clip(out_A, 0, 1) * 255).astype(np.uint8)]), "RGBA")
before_img = Image.fromarray(np.dstack([true_rgb.astype(np.uint8), (np.clip(ka, 0, 1) * 255).astype(np.uint8)]), "RGBA")
before_img.save(os.path.join(OUT, "color_base_extracted.png"))

# ---- 5. 输出对照 ----
def on_bg(img, bgc, checker=False):
    a = np.asarray(img)[..., 3:4].astype(np.float32) / 255
    rgb = np.asarray(img)[..., :3].astype(np.float32)
    if checker:
        return (rgb * a + bg * 1.0 * (1 - a)).clip(0, 255).astype(np.uint8)
    return (rgb * a + np.array(bgc, np.float32) * (1 - a)).clip(0, 255).astype(np.uint8)

bef_cb = on_bg(before_img, None, True)
aft_cb = on_bg(out_img, None, True)
ov = bef_cb.copy()
ov[fill] = (ov[fill] * 0.3 + np.array([30, 205, 90]) * 0.7).astype(np.uint8)
ov[weak & ~fill] = (ov[weak & ~fill] * 0.6 + np.array([255, 198, 40]) * 0.4).astype(np.uint8)

z = 1.35; W2, H2 = int(w_ * z), int(h_ * z)
canvas = Image.new("RGB", (W2 * 2 + 24, H2 + 40), (252, 252, 252))
canvas.paste(Image.fromarray(bef_cb).resize((W2, H2), Image.LANCZOS), (0, 32))
canvas.paste(Image.fromarray(aft_cb).resize((W2, H2), Image.LANCZOS), (W2 + 24, 32))
dr = ImageDraw.Draw(canvas)
dr.text((8, 10), "BEFORE  (从预览截图反解出来的真实抠图)", fill=(20, 20, 20))
dr.text((W2 + 32, 10), "AFTER  自动补色（提色 + 笔画内部填充）", fill=(20, 20, 20))
canvas.save(os.path.join(OUT, "color_before_after.png"))
Image.fromarray(ov).resize((W2, H2), Image.LANCZOS).save(os.path.join(OUT, "color_diff.png"))
out_img.save(os.path.join(OUT, "color_restored.png"))
print("存 out\\color_before_after.png / color_diff.png / color_restored.png / color_base_extracted.png")
