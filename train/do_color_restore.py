# -*- coding: utf-8 -*-
"""对平台抠图结果跑一次补色：提色 + 内部空心填充 + 环断口补弧；只输出结果，不产产品代码"""
import numpy as np, colorsys, os
from PIL import Image, ImageDraw, ImageFilter

SRC = r"C:\Users\Administrator\AppData\Local\Doubao\User Data\ClipboardTemp\7e90664e-4928-4d3d-88d6-a7cff65622ef.png"
OUT = r"D:\cutout-tools\seal-ai\out"

im = Image.open(SRC).convert("RGBA")
arr = np.asarray(im).astype(np.float32)
A = arr[..., 3] / 255.0
RGB = arr[..., :3]

ys, xs = np.nonzero(A > 0.2)
bbox = (xs.min(), ys.min(), xs.max() + 1, ys.max() + 1)
print("章区 bbox", bbox, "尺寸", bbox[2] - bbox[0], bbox[3] - bbox[1])
base = im.crop(bbox)
a0 = np.asarray(base)[..., 3].astype(np.float32) / 255.0
rgb0 = np.asarray(base)[..., :3].astype(np.float32)

# ---------- 1. 取主色 ----------
hsv = np.asarray(base.convert("HSV"), dtype=np.float32)  # H 0-255
H, S, V = hsv[..., 0], hsv[..., 1] / 255.0, hsv[..., 2] / 255.0
solid = (a0 > 0.5) & (S > 0.35) & (V > 0.25)
if solid.sum() < 50: solid = a0 > 0.5
print("用于取色的实心像素", int(solid.sum()), "占比 %.1f%%" % (100 * solid.mean()))
h_med = float(np.median(H[solid]))
s_med = float(np.median(S[solid]))
s_hi = float(np.percentile(S[solid], 80))
v_med = float(np.median(V[solid]))
print("主色 H=%.1f/255 (≈%d°) S_med=%.3f S_p80=%.3f V_med=%.3f" % (h_med, int(h_med / 255 * 360), s_med, s_hi, v_med))

def to_rgb(h, s, v):
    return np.array(colorsys.hsv_to_rgb(h / 255.0, min(1, max(0, s)), min(1, max(0, v))), np.float32) * 255

# ---------- 2. 提色：淡/发灰但确有墨的像素 ----------
out_rgb = rgb0.copy()
s_target = max(s_hi * 0.95, 0.55)
gain = np.zeros_like(a0)
weak = (a0 > 0.35) & (S < s_target * 0.85)
if weak.any():
    # 逐像素提到目标饱和度，保持色相；色相偏离主色的（不是印油色）不动
    dh = np.abs(H.astype(np.float32) - h_med); dh = np.minimum(dh, 255 - dh) / 255.0 * 360
    okhue = dh < 25
    wm = weak & okhue
    S2 = np.where(wm, np.maximum(S, s_target), S)
    hsv2 = np.stack([H, S2 * 255, V * 255], -1).astype(np.uint8)
    img2 = Image.fromarray(hsv2, "HSV").convert("RGB")
    r2 = np.asarray(img2, np.float32)
    out_rgb[wm] = (0.55 * r2[wm] + 0.45 * rgb0[wm])
    gain[wm] = 1
print("提色像素 %d（占章区 %.2f%%）" % (int(wm.sum()), 100 * wm.mean()))

# ---------- 3. 内部空心：被墨围住的透明洞 ----------
bin0 = (a0 > 0.25)
bimg = Image.fromarray((bin0 * 255).astype(np.uint8))
# 外部：从边框 flood fill
flood = bimg.copy()
d = ImageDraw.floodfill
d(flood, (0, 0), 128, thresh=1)
d(flood, (flood.width - 1, 0), 128, thresh=1)
d(flood, (0, flood.height - 1), 128, thresh=1)
d(flood, (flood.width - 1, flood.height - 1), 128, thresh=1)
fl = np.asarray(flood)
outside = (fl == 128)
holes = (~bin0) & (~outside)
# 去掉碎小洞（<0.002% 面积）
from collections import deque
def comps(mask, minarea):
    h_, w_ = mask.shape; lab = np.zeros((h_, w_), np.int32); res = []
    for yy in range(h_):
        for xx in range(w_):
            if mask[yy, xx] and lab[yy, xx] == 0:
                q = deque([(yy, xx)]); lab[yy, xx] = 1; pts = []
                while q:
                    cy, cx = q.popleft(); pts.append((cy, cx))
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = cy + dy, cx + dx
                        if 0 <= ny < h_ and 0 <= nx < w_ and mask[ny, nx] and lab[ny, nx] == 0:
                            lab[ny, nx] = 1; q.append((ny, nx))
                if len(pts) >= minarea: res.append(pts)
    return res
minhole = int(bin0.sum() * 0.0008)
hole_list = comps(holes, minhole)
print("内部空洞 %d 处，总面积 %d" % (len(hole_list), sum(len(p) for p in hole_list)))
fill_mask = np.zeros_like(a0, bool)
for pts in hole_list:
    for (yy, xx) in pts: fill_mask[yy, xx] = True
# 填洞：主色，浓度和气孔感由周围平均浓度决定
if fill_mask.any():
    # 用原 alpha 做轻度噪点，避免补成一块死板
    ring = np.asarray(Image.fromarray((bin0 * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(7)), np.float32) / 255
    rng = np.random.default_rng(7)
    noise = rng.normal(1.0, 0.10, fill_mask.shape).clip(0.72, 1.0)
    col = to_rgb(h_med, s_target * 0.9, max(v_med, 0.55))
    out_rgb[fill_mask] = col[None, :] * noise[fill_mask][:, None]

# ---------- 4. 环断口补弧 ----------
cy, cx = float(np.mean(ys - bbox[1])), float(np.mean(xs - bbox[0]))
r_est = np.sqrt(bin0.sum() / np.pi)
print("圆心 ≈ (%.0f,%.0f) 环半径≈%.0f" % (cx, cy, r_est))
theta = np.linspace(0, 2 * np.pi, 720, endpoint=False)
for r_ in np.arange(r_est * 0.55, r_est * 0.99, 2.0):
    samp = np.zeros(len(theta))
    for i, t in enumerate(theta):
        xi, yi = int(round(cx + r_ * np.cos(t))), int(round(cy + r_ * np.sin(t)))
        if 0 <= yi < a0.shape[0] and 0 <= xi < a0.shape[1]:
            samp[i] = a0[yi, xi]
    if (samp > 0.4).mean() > 0.55:      # 找到环所在的半径
        ring_r = r_; ring_s = samp; break
else:
    ring_r = r_est
gap = ring_s < 0.2
arc = np.zeros_like(a0, bool)
if gap.any():
    # 只补"两侧都有笔画、跨度不大"的断口
    k = 3
    pad = np.concatenate([ring_s[-k:], ring_s, ring_s[:k]])
    ok = (np.convolve(pad, np.ones(k), "same")[k:k + len(ring_s)] > 0.35)
    for i in range(1, len(theta) - 1):
        if gap[i] and ok[i - 6] and ok[i + 6]: arc[i] = True
    n_arc = int(arc.sum())
    print("环半径 %.0f，断口采样点 %d，可补 %d" % (ring_r, int(gap.sum()), n_arc))
    if n_arc:
        width = 1.0 + 0.6 * (bin0.sum() > 0)
        for i in np.nonzero(arc)[0]:
            t = theta[i]
            for rr in np.arange(ring_r - 1.6, ring_r + 1.7, 1.0):
                for ww in (-1.0, 0.0, 1.0):
                    xi = int(round(cx + rr * np.cos(t) - ww * np.sin(t)))
                    yi = int(round(cy + rr * np.sin(t) + ww * np.cos(t)))
                    if 0 <= yi < a0.shape[0] and 0 <= xi < a0.shape[1]:
                        arc[yi, xi] = True
        col = to_rgb(h_med, s_target * 0.9, max(v_med, 0.55))
        out_rgb[arc] = col[None, :]
else:
    print("环连续，无需补弧")

# ---------- 5. 合成、诊断图 ----------
out_A = np.maximum(a0, np.where(fill_mask | arc, 0.75, 0).astype(np.float32))
out_img = Image.fromarray(np.dstack([out_rgb.clip(0, 255).astype(np.uint8),
                                     (out_A * 255).clip(0, 255).astype(np.uint8)]), "RGBA")

def checkboard(w, h, s=16):
    c = np.zeros((h, w, 3), np.uint8)
    for y in range(h):
        for x in range(w):
            v = 60 if ((x // s) + (y // s)) % 2 else 74
            c[y, x] = (v, v, v)
    return c

def flatten(img, cb):
    a = np.asarray(img)[..., 3:4].astype(np.float32) / 255
    rgb = np.asarray(img)[..., :3].astype(np.float32)
    return (rgb * a + cb * (1 - a)).clip(0, 255).astype(np.uint8)

h_, w_ = a0.shape
cb = checkboard(w_, h_)
before = flatten(base, cb)
after = flatten(out_img, cb)
# 差异：绿=补入/提色，红=糊块（饱和高、实心、面积大）
diff = (before * 0.35 + 255 * 0.0).astype(np.uint8)
marked = np.zeros((h_, w_, 3), np.uint8)
gb = np.zeros_like(a0, bool); gb[fill_mask | arc] = True
yb = gain.astype(bool)
marked[gb] = (40, 220, 90)
marked[yb & ~gb] = (255, 210, 40)
diff = ((before.astype(np.float32) * 0.45 + 255 * 0.55 * 0.0).astype(np.uint8))
overlay = before.copy()
overlay[gb] = (overlay[gb] * 0.25 + np.array([40, 220, 90]) * 0.75).clip(0, 255).astype(np.uint8)
overlay[yb & ~gb] = (overlay[yb & ~gb] * 0.7 + np.array([255, 210, 40]) * 0.3).clip(0, 255).astype(np.uint8)

z = 1.35
W2, H2 = int(w_ * z), int(h_ * z)
cmp_img = Image.new("RGB", (W2 * 2 + 24, H2 + 40), (250, 250, 250))
cmp_img.paste(Image.fromarray(before).resize((W2, H2), Image.LANCZOS), (0, 32))
cmp_img.paste(Image.fromarray(after).resize((W2, H2), Image.LANCZOS), (W2 + 24, 32))
dr = ImageDraw.Draw(cmp_img)
dr.text((8, 8), "BEFORE  platform cutout", fill=(30, 30, 30))
dr.text((W2 + 32, 8), "AFTER  auto color-restore", fill=(30, 30, 30))
cmp_img.save(os.path.join(OUT, "color_before_after.png"))
Image.fromarray(overlay).resize((W2, H2), Image.LANCZOS).save(os.path.join(OUT, "color_diff.png"))
out_img.save(os.path.join(OUT, "color_restored.png"))
print("存 out\\color_before_after.png / color_diff.png / color_restored.png")
print("补入：空洞 %d px、补弧 %d px、提色 %d px" % (int((fill_mask & (a0 < 0.3)).sum()), int(arc.sum()), int(wm.sum())))
