"""对比几种"模型 alpha"的落地方式，找回最接近经典算法的观感。

读：原图（eval_real.load_source 从原始目录找）+ 经典算法母版 alpha（train/alpha）
出：一张横排对比图（源图 / 经典alpha / mask原样 / 对比度拉伸 / ROI 高分辨率）
"""
import json, os, sys
import numpy as np
from PIL import Image
import onnxruntime as ort

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import eval_real  # noqa: E402

ROOT = os.path.dirname(HERE)
MODEL = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'models', 'sealnet_int8.onnx')
SIZE = 384
MAN = json.load(open(os.path.join(HERE, 'alpha', 'manifest.json'), encoding='utf-8'))
SESS = ort.InferenceSession(MODEL, providers=['CPUExecutionProvider'])
IN = SESS.get_inputs()[0].name


def to_u8(x):
    return np.clip(x, 0, 255).astype(np.uint8)


def cover(x, size):
    """等比铺满 + 居中裁切（和前端 buildTensor 一致）"""
    h, w = x.shape[:2]
    s = size / max(w, h)
    nw, nh = max(size, int(round(w * s))), max(size, int(round(h * s)))
    im = Image.fromarray(to_u8(x)).resize((nw, nh), Image.BICUBIC)
    ox, oy = (nw - size) // 2, (nh - size) // 2
    return np.asarray(im.crop((ox, oy, ox + size, oy + size))), (ox, oy, nw, nh)


def infer(x, size=SIZE):
    crop, (ox, oy, nw, nh) = cover(x, size)
    t = ((crop.astype(np.float32) / 255.0) - 0.5) / 0.5
    t = np.transpose(t, (2, 0, 1))[None]
    m = 1 / (1 + np.exp(-SESS.run(None, {IN: t})[0][0, 0]))
    full = np.zeros((nh, nw), np.float32)
    full[oy:oy + size, ox:ox + size] = m
    return np.asarray(Image.fromarray((full * 255).astype(np.uint8)).resize((x.shape[1], x.shape[0]), Image.BILINEAR)) / 255.0


def stretch(a, lo=0.30, hi=0.80):
    return np.clip((a - lo) / (hi - lo), 0, 1)


def iou(a, b):
    A, B = a > 0.5, b > 0.5
    return (A & B).sum() / max(1, (A | B).sum())


def ink_rgb(alpha, tint=(200, 26, 40)):
    a = alpha[..., None]
    return np.clip(np.array(tint, np.float32) * a + 255 * (1 - a), 0, 255).astype(np.uint8)


def main():
    entries = [e for e in MAN if '副本' in e['alpha']]
    if not entries:
        print('no 759-style entry'); return
    e = entries[0]
    src = eval_real.load_source(os.path.join(r'D:\cutout-tools\seal-ai\test\raw_batch',
                                             e['alpha'].split('__', 1)[1].replace('.png', '.bin')))
    if src is None:
        print('source not found for', e['alpha']); return
    x = np.clip(src, 0, 255)
    klass = np.asarray(Image.open(os.path.join(HERE, 'alpha', e['alpha'])).convert('RGBA').split()[3], np.float32) / 255.0
    print('src', x.shape, 'alpha', klass.shape)

    m384 = infer(x, 384)
    m384s = stretch(m384)
    ys, xs = np.where(m384 > 0.4)
    pad = 40
    box = (max(0, xs.min() - pad), max(0, ys.min() - pad), min(x.shape[1], xs.max() + pad), min(x.shape[0], ys.max() + pad))
    roi = x[box[1]:box[3], box[0]:box[2]]
    mroi = np.zeros_like(m384)
    mroi[box[1]:box[3], box[0]:box[2]] = infer(roi, 640)

    print('IoU mask384 %.3f | 384+stretch %.3f | roi640 %.3f | roi640+stretch %.3f' % (
        iou(m384, klass), iou(m384s, klass), iou(mroi, klass), iou(stretch(mroi), klass)))

    tiles = [
        to_u8(x),
        ink_rgb(klass),
        ink_rgb(m384),
        ink_rgb(m384s),
        ink_rgb(mroi),
        ink_rgb(stretch(mroi)),
    ]
    h = x.shape[0]
    sheet = Image.new('RGB', (sum(t.shape[1] for t in tiles) + 8 * 7, h + 8), (25, 25, 25))
    ox = 8
    for arr in tiles:
        sheet.paste(Image.fromarray(arr), (ox, 4))
        ox += arr.shape[1] + 8
    out = os.path.join(HERE, 'eval', 'alpha_tune.png')
    sheet.save(out)
    print('saved', out, sheet.size)


if __name__ == '__main__':
    main()



