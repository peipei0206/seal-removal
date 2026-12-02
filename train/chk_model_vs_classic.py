# -*- coding: utf-8 -*-
"""模型 mask 与经典 alpha 的互补性测量：模型到底能补多少、会不会乱补"""
import numpy as np, onnxruntime as ort, sys, os
from PIL import Image

ROOT = r"D:\cutout-tools\seal-ai"
MODEL = ROOT + r"\models\sealnet_int8.onnx"
SIZE = 384
CASES = [
    ("01_圆形红章_干净扫描", "01_圆形红章_干净扫描"),
    ("03_圆形淡章_印油不足", "03_圆形淡章_印油不足"),
    ("07_圆章_压在正文上", "07_圆章_压在正文上"),
    ("09_圆章_斑驳老章", "09_圆章_斑驳老章"),
]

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
    xs = list(range(0, max(1, W - SIZE + 1), stride))
    ys = list(range(0, max(1, H - SIZE + 1), stride))
    if xs[-1] != W - SIZE: xs.append(max(0, W - SIZE))
    if ys[-1] != H - SIZE: ys.append(max(0, H - SIZE))
    for ty in ys:
        for tx in xs:
            pw, ph = min(SIZE, W - tx), min(SIZE, H - ty)
            pm = infer(img.crop((tx, ty, tx + pw, ty + ph)))[:ph, :pw]
            pm = np.asarray(Image.fromarray((pm * 255).astype(np.uint8)).resize((pw, ph), Image.BILINEAR), np.float32) / 255.0
            np.maximum(m[ty:ty + ph, tx:tx + pw], pm, out=m[ty:ty + ph, tx:tx + pw])
    return m

print("%-26s %8s %8s %8s %8s %8s" % ("样图", "经典%", "模型%", "IoU", "模型漏", "模型补"))
rows = []
for src, res in CASES:
    p1 = os.path.join(ROOT, "samples", "测试章", src + ".png")
    p2 = os.path.join(ROOT, "samples", "测试章_抠图结果", res + "_透明.png")
    img = Image.open(p1).convert("RGB")
    a = np.asarray(Image.open(p2).convert("RGBA"))[:, :, 3].astype(np.float32) / 255.0
    m = sliding(img)
    cb = a > 0.35
    mb = m > 0.39
    inter = (cb & mb).sum(); union = (cb | mb).sum()
    # 只在章盘附近统计"补"：经典框外扩 6% 范围内
    if cb.sum():
        ys, xs = np.nonzero(cb); pad = int(0.06 * max(xs.max() - xs.min(), ys.max() - ys.min()))
        gx0, gx1 = max(0, xs.min() - pad), min(m.shape[1], xs.max() + pad)
        gy0, gy1 = max(0, ys.min() - pad), min(m.shape[0], ys.max() + pad)
    else:
        gy0, gy1, gx0, gx1 = 0, m.shape[0], 0, m.shape[1]
    miss = (cb & ~mb)[gy0:gy1, gx0:gx1].sum() / max(1, cb.sum())
    add = (mb & ~cb)[gy0:gy1, gx0:gx1].sum() / max(1, cb.sum())
    print("%-26s %7.2f%% %7.2f%% %7.3f %7.2f%% %7.2f%%" % (src, 100 * cb.mean(), 100 * mb.mean(),
           inter / max(1, union), 100 * miss, 100 * add))
    # 叠加图：白=一致 红=仅经典 绿=仅模型
    ov = np.zeros((m.shape[0], m.shape[1], 3), np.uint8)
    ov[cb & mb] = (245, 245, 245)
    ov[cb & ~mb] = (235, 60, 60)
    ov[mb & ~cb] = (40, 200, 80)
    ov[~cb & ~mb] = np.asarray(img)[~cb & ~mb]
    Image.fromarray(ov).save(os.path.join(ROOT, "out", "ov_" + src[:2] + ".png"))
print("叠加图已存 out\\ov_01/03/07/09.png（白=一致 红=仅经典 绿=仅模型）")
