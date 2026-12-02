# -*- coding: utf-8 -*-
"""定位能力对照：整图缩略(现状) vs 原尺度滑窗 —— 只做测量，不改产品代码"""
import numpy as np, onnxruntime as ort, sys
from PIL import Image

MODEL = r"D:\cutout-tools\seal-ai\models\sealnet_int8.onnx"
IMG = sys.argv[1] if len(sys.argv) > 1 else r"D:\cutout-tools\seal-ai\samples\测试章\10_一页两章.png"
SIZE = 384

so = ort.SessionOptions()
so.intra_op_num_threads = 4
sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
inp = sess.get_inputs()[0]
outp = sess.get_outputs()[0]
print("input", inp.name, inp.shape, "| output", outp.name, outp.shape)

img = Image.open(IMG).convert("RGB")
W, H = img.size
print("image", W, H)

def infer(rgb_patch):
    """rgb_patch: PIL 图，缩放到 SIZE×SIZE 后推理，返回 SIZE×SIZE 概率图"""
    a = np.asarray(rgb_patch.resize((SIZE, SIZE), Image.BILINEAR), dtype=np.float32) / 255.0
    a = (a - 0.5) / 0.5
    t = a.transpose(2, 0, 1)[None]
    y = sess.run([outp.name], {inp.name: t})[0].astype(np.float32)
    y = y.reshape(-1)
    y = 1.0 / (1.0 + np.exp(-y))          # sigmoid (模型输出 logit)
    return y.reshape(SIZE, SIZE)

# ---------- A: 现状，整图 cover 缩放 ----------
scale = max(SIZE / W, SIZE / H)
dw, dh = W * scale, H * scale
ox, oy = (SIZE - dw) / 2, (SIZE - dh) / 2
m = infer(img)
# 把 384 mask 按 cover 映射回原图坐标
maskA = Image.fromarray((m * 255).astype(np.uint8))
cw, ch = int(round(SIZE / scale)), int(round(SIZE / scale))
maskA = maskA.resize((cw, ch), Image.BILINEAR)     # 这块区域对应原图坐标 (-ox/scale, -oy/scale)
maskA_np = np.zeros((H, W), np.uint8)
sx, sy = int(round(-ox / scale)), int(round(-oy / scale))
x0, y0 = max(0, sx), max(0, sy)
x1, y1 = min(W, sx + cw), min(H, sy + ch)
maskA_np[y0:y1, x0:x1] = np.asarray(maskA)[y0 - sy:y1 - sy, x0 - sx:x1 - sx]
print("A mask cover: %.1f%%" % (100.0 * (maskA_np > 100).mean()))

# ---------- B: 原尺度滑窗 ----------
STRIDE = 192
maskB = np.zeros((H, W), np.float32)
for ty in range(0, max(1, H - SIZE + 1), STRIDE):
    for tx in range(0, max(1, W - SIZE + 1), STRIDE):
        patch = img.crop((tx, ty, min(tx + SIZE, W), min(ty + SIZE, H)))
        pm = infer(patch)
        ph, pw = patch.size[1], patch.size[0]
        pm_c = pm[:int(round(SIZE * ph / SIZE)), :]
        pm_img = Image.fromarray((pm * 255).astype(np.uint8)).resize((pw, ph), Image.BILINEAR)
        np.maximum(maskB[ty:ty + ph, tx:tx + pw], np.asarray(pm_img, np.float32) / 255.0,
                   out=maskB[ty:ty + ph, tx:tx + pw])
print("B mask cover: %.1f%%" % (100.0 * (maskB > 0.39).mean()))

# ---------- findRegions 复现 ----------
def label_np(bin_np):
    """4 连通标记（简版），返回 count/areas/boxes"""
    h, w = bin_np.shape
    lab = np.zeros((h, w), np.int32)
    boxes, areas, cnt = [], [], 0
    for y in range(h):
        for x in range(w):
            if bin_np[y, x] and lab[y, x] == 0:
                cnt += 1
                stack = [(y, x)]
                lab[y, x] = cnt
                x0 = x1 = x; y0 = y1 = y; n = 0
                while stack:
                    cy, cx = stack.pop(); n += 1
                    x0 = min(x0, cx); x1 = max(x1, cx); y0 = min(y0, cy); y1 = max(y1, cy)
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = cy + dy, cx + dx
                        if 0 <= ny < h and 0 <= nx < w and bin_np[ny, nx] and lab[ny, nx] == 0:
                            lab[ny, nx] = cnt; stack.append((ny, nx))
                areas.append(n); boxes.append((x0, y0, x1, y1))
    return cnt, areas, boxes

def find_regions(mask_prob, label):
    h, w = mask_prob.shape
    b = (mask_prob > 0.39).astype(np.uint8)
    ink = int(b.sum())
    if ink == 0: return []
    f = max(2, int(round(max(w, h) / 160.0)))
    gw, gh = -(-w // f), -(-h // f)
    cnt = np.zeros((gh, gw), np.float32)
    ys, xs = np.nonzero(b)
    for y, x in zip(ys, xs):
        cnt[y // f, x // f] += 1
    cover = (cnt / (f * f) >= 0.02).astype(np.uint8)
    for _ in range(3):
        pad = np.pad(cover, 1, mode="constant")
        grow = np.zeros_like(cover)
        for dy in (0, 1, 2):
            for dx in (0, 1, 2):
                grow |= pad[dy:dy + gh, dx:dx + gw]
        cover = grow
    c, areas, boxes = label_np(cover)
    regions, minArea = [], max(6, ink * 0.004)
    for i in range(c):
        if areas[i] * f * f < minArea: continue
        bx0, by0, bx1, by1 = boxes[i]
        x0, y0 = bx0 * f, by0 * f
        x1, y1 = min(w - 1, bx1 * f + f - 1), min(h - 1, by1 * f + f - 1)
        bw, bh = x1 - x0 + 1, y1 - y0 + 1
        ar = bw / float(bh)
        if ar < 0.42 or ar > 2.35: continue
        regions.append((x0, y0, bw, bh, areas[i] * f * f))
    regions.sort(key=lambda r: -r[4])
    keep = []
    for r in regions:
        nested = False
        for big in keep:
            ix = max(0, min(r[0] + r[2], big[0] + big[2]) - max(r[0], big[0]))
            iy = max(0, min(r[1] + r[3], big[1] + big[3]) - max(r[1], big[1]))
            if ix * iy >= r[2] * r[3] * 0.8: nested = True; break
        if not nested: keep.append(r)
    return keep

print("\n[A 现状·整图缩略] 区域数 =", len(find_regions(maskA_np / 255.0, "A")))
for r in find_regions(maskA_np / 255.0, "A"): print("   x%d y%d w%d h%d area%d" % r)
print("\n[B 原尺度滑窗] 区域数 =", len(find_regions(maskB, "B")))
for r in find_regions(maskB, "B"): print("   x%d y%d w%d h%d area%d" % r)
print("\n真值：红章 x318-722 / 蓝章 x1038-1442, y698-1102")

# 存可视化
va = img.copy(); vb = img.copy()
from PIL import ImageDraw
da, db = ImageDraw.Draw(va), ImageDraw.Draw(vb)
for r in find_regions(maskA_np / 255.0, "A"): da.rectangle([r[0], r[1], r[0] + r[2], r[1] + r[3]], outline=(0, 255, 0), width=6)
for r in find_regions(maskB, "B"): db.rectangle([r[0], r[1], r[0] + r[2], r[1] + r[3]], outline=(0, 255, 0), width=6)
va.save(r"D:\cutout-tools\seal-ai\out\loc_A_thumb.png")
vb.save(r"D:\cutout-tools\seal-ai\out\loc_B_tile.png")
Image.fromarray(maskA_np).save(r"D:\cutout-tools\seal-ai\out\loc_mask_A.png")
Image.fromarray((maskB * 255).astype(np.uint8)).save(r"D:\cutout-tools\seal-ai\out\loc_mask_B.png")
print("saved out/loc_A_thumb.png out/loc_B_tile.png")

