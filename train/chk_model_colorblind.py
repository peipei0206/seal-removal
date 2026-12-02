# -*- coding: utf-8 -*-
"""模型是不是"色盲"：同一枚章换色后 mask 是否稳定 —— 决定"补色"能不能靠模型"""
import numpy as np, onnxruntime as ort
from PIL import Image
import colorsys

ROOT = r"D:\cutout-tools\seal-ai"
MODEL = ROOT + r"\models\sealnet_int8.onnx"
SIZE = 384
SRC = ROOT + r"\samples\测试章\01_圆形红章_干净扫描.png"

so = ort.SessionOptions(); so.intra_op_num_threads = 4
sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
inp, outp = sess.get_inputs()[0], sess.get_outputs()[0]

def infer(patch):
    a = np.asarray(patch.resize((SIZE, SIZE), Image.BILINEAR), dtype=np.float32) / 255.0
    a = (a - 0.5) / 0.5
    y = sess.run([outp.name], {inp.name: a.transpose(2, 0, 1)[None]})[0].astype(np.float32).reshape(SIZE, SIZE)
    return 1.0 / (1.0 + np.exp(-y))

def sliding(img):
    W, H = img.size; stride = 192
    m = np.zeros((H, W), np.float32)
    xs = list(range(0, max(1, W - SIZE + 1), stride)); ys = list(range(0, max(1, H - SIZE + 1), stride))
    if xs[-1] != W - SIZE: xs.append(max(0, W - SIZE))
    if ys[-1] != H - SIZE: ys.append(max(0, H - SIZE))
    for ty in ys:
        for tx in xs:
            pw, ph = min(SIZE, W - tx), min(SIZE, H - ty)
            pm = infer(img.crop((tx, ty, tx + pw, ty + ph)))[:ph, :pw]
            pm = np.asarray(Image.fromarray((pm * 255).astype(np.uint8)).resize((pw, ph), Image.BILINEAR), np.float32) / 255.0
            np.maximum(m[ty:ty + ph, tx:tx + pw], pm, out=m[ty:ty + ph, tx:tx + pw])
    return m

def recolor(img, hue_deg, sat=1.0):
    """按像素色相整体旋转，保留明度/饱和度结构"""
    a = np.asarray(img, dtype=np.uint8)
    out = a.copy()
    nonwhite = a.reshape(-1, 3).max(1) < 235
    px = a.reshape(-1, 3)[nonwhite].astype(np.float32) / 255.0
    res = np.zeros_like(px)
    for i, (r, g, b) in enumerate(px):
        h, l, s = colorsys.rgb_to_hls(r, g, b)
        h = (h + hue_deg / 360.0) % 1.0
        rr, gg, bb = colorsys.hls_to_rgb(h, l, min(1.0, s * sat))
        res[i] = (rr, gg, bb)
    flat = out.reshape(-1, 3); flat[nonwhite] = (res * 255).astype(np.uint8)
    return Image.fromarray(flat.reshape(a.shape))

base = Image.open(SRC).convert("RGB")
variants = {
    "原图(红)": base,
    "灰度": base.convert("L").convert("RGB"),
    "转绿": recolor(base, 120),
    "转蓝": recolor(base, 240),
    "去饱和70%": recolor(base, 0, sat=0.3),
}
masks = {k: sliding(v) for k, v in variants.items()}
b0 = masks["原图(红)"] > 0.39
print("%-10s %8s %8s %8s" % ("变体", "覆盖率", "vs原图IoU", "alpha均值"))
for k, m in masks.items():
    b = m > 0.39
    iou = (b & b0).sum() / max(1, (b | b0).sum())
    print("%-10s %7.2f%% %8.3f %8.3f" % (k, 100 * b.mean(), iou, m[b0].mean() if b0.sum() else 0))
strip = np.hstack([np.asarray(Image.fromarray((m * 255).astype(np.uint8)).resize((320, 320)), np.float32) / 255.0
                   for m in masks.values()])
Image.fromarray((strip * 255).astype(np.uint8)).save(ROOT + r"\out\hue_mask_strip.png")
print("存 out\\hue_mask_strip.png（原图/灰度/转绿/转蓝/低饱和 五联 mask）")
