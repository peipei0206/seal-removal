"""
在真实章上验证 SealNet：输入用**原始真图**的裁切（真实纸/字/噪点/偏色），
参考用经典算法在同一张图上的 alpha（当作近似真相），看模型能还原到什么程度。

python train/eval_real.py [onnx] [输出目录]
"""
import json, os, sys, time
import numpy as np
from PIL import Image, ImageDraw
import onnxruntime as ort

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ALPHA_DIR = os.path.join(ROOT, 'train', 'alpha')


def load_bin(p):
    meta = json.loads(open(p.replace('.bin', '.json'), encoding='utf-8-sig').read())
    b = np.frombuffer(open(p, 'rb').read(), np.uint8).reshape(meta['height'], meta['width'], 4)
    rgb = b[:, :, [2, 1, 0]].astype(np.float32)
    a = b[:, :, 3].astype(np.float32) / 255.0
    if a.min() < 0.99:
        rgb = np.where(a[:, :, None] > 0, rgb / np.maximum(a[:, :, None], 1e-3), 0)
    return np.clip(rgb, 0, 255)


# 中间产物（.bin）在沙箱里会被清掉，所以默认直接回原始图；找不到再退回落 bin。
SRC_DIRS = [
    (r'raw_seal100', r'D:\cutout-tools\old-seal-100\images'),
    (r'raw_batch', r'D:\cutout-tools\批量文件'),
    (r'raw_any', os.path.join(ROOT, 'test_img')),
]


def _norm(s):
    return s.replace(' ', '').replace('_', '').lower()


_IDX = {}


def _dir_index(d):
    if d not in _IDX:
        m = {}
        for f in os.listdir(d):
            if os.path.splitext(f)[1].lower() in ('.png', '.jpg', '.jpeg', '.bmp'):
                m[_norm(os.path.splitext(f)[0])] = os.path.join(d, f)
        _IDX[d] = m
    return _IDX[d]


def load_source(bin_path):
    stem = os.path.splitext(os.path.basename(bin_path))[0]
    for tag, d in SRC_DIRS:
        if tag in bin_path and os.path.isdir(d):
            hit = _dir_index(d).get(_norm(stem))
            if hit:
                im = Image.open(hit).convert('RGBA')
                rgb = np.array(im, np.float32)[:, :, :3]
                al = np.array(im, np.float32)[:, :, 3] / 255.0
                if al.min() < 0.99:
                    rgb = np.where(al[:, :, None] > 0, rgb / np.maximum(al[:, :, None], 1e-3), 0)
                return np.clip(rgb, 0, 255)
    return load_bin(bin_path)


def checker(w, h, cs=12):
    yy, xx = np.mgrid[0:h, 0:w]
    return np.where(((xx // cs) + (yy // cs)) % 2 == 0, 236, 200).astype(np.float32)


def comp(rgb, a):
    bg = checker(rgb.shape[1], rgb.shape[0])[:, :, None]
    return np.clip(rgb * a[:, :, None] + bg * (1 - a[:, :, None]), 0, 255).astype(np.uint8)


def run(sess, name, pic, long_side=512):
    h, w = pic.shape[:2]
    k = long_side / max(w, h)
    tw, th = max(32, int(w * k)), max(32, int(h * k))
    x = np.array(Image.fromarray(pic.astype(np.uint8)).resize((tw, th), Image.LANCZOS), np.float32) / 255.0
    x = (x - 0.5) / 0.5
    t0 = time.time()
    logit = sess.run(None, {name: x.transpose(2, 0, 1)[None].astype(np.float32)})[0][0, 0]
    ms = (time.time() - t0) * 1000
    a = 1 / (1 + np.exp(-logit))
    a = np.array(Image.fromarray((a * 255).astype(np.uint8)).resize((w, h), Image.BILINEAR), np.float32) / 255.0
    return a, ms


def main():
    onnx_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'models', 'sealnet_int8.onnx')
    out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(ROOT, 'train', 'eval')
    os.makedirs(out_dir, exist_ok=True)
    man = json.load(open(os.path.join(ALPHA_DIR, 'manifest.json'), encoding='utf-8'))
    prefix = sys.argv[3] if len(sys.argv) > 3 else ''
    if prefix:
        man = [e for e in man if e['alpha'].startswith(prefix)]
        out_dir = out_dir or os.path.join(ROOT, 'train', 'eval')
    sess = ort.InferenceSession(onnx_path, providers=['CPUExecutionProvider'])
    name = sess.get_inputs()[0].name
    print('模型 %s (%.2fMB)  样本 %d' % (os.path.basename(onnx_path), os.path.getsize(onnx_path) / 1e6, len(man)))

    rows = []
    for e in man:
        try:
            src = load_source(e['src'])
        except Exception:
            continue
        x0, y0 = max(0, e['x']), max(0, e['y'])
        x1, y1 = min(src.shape[1], x0 + e['w']), min(src.shape[0], y0 + e['h'])
        crop = src[y0:y1, x0:x1]
        truth = Image.open(os.path.join(ALPHA_DIR, e['alpha'])).convert('RGBA')
        if truth.size != (crop.shape[1], crop.shape[0]):
            crop = np.array(Image.fromarray(crop.astype(np.uint8)).resize(truth.size, Image.LANCZOS), np.float32)
        A = np.array(truth, np.float32)[:, :, 3] / 255.0
        pred, ms = run(sess, name, crop)
        inter = ((pred > 0.5) & (A > 0.5)).sum()
        uni = ((pred > 0.5) | (A > 0.5)).sum() + 1e-6
        rows.append({'n': e['alpha'], 'iou': inter / uni, 'mae': float(np.abs(pred - A).mean()),
                     'ms': ms, 'fg': float(A.mean()), 'crop': crop, 'A': A})
    ious = [r['iou'] for r in rows]
    print('IoU 平均 %.3f  中位 %.3f  p10 %.3f  最差 %.3f' % (
        np.mean(ious), np.median(ious), np.percentile(ious, 10), np.min(ious)))
    print('alpha MAE 平均 %.4f  推理 %.0fms(512 长边)' % (
        np.mean([r['mae'] for r in rows]), np.mean([r['ms'] for r in rows])))

    picks = sorted(rows, key=lambda r: r['iou'])[:6] + sorted(rows, key=lambda r: r['fg'])[:3]
    uniq = []
    for r in picks:
        if r not in uniq:
            uniq.append(r)
    cw, ch, cols = 300, 210, 3
    sheet = Image.new('RGB', (cols * cw, ((len(uniq) + cols - 1) // cols) * ch), (18, 22, 28))
    d = ImageDraw.Draw(sheet)
    for i, r in enumerate(uniq):
        cx, cy = (i % cols) * cw, (i // cols) * ch
        crop, A = r['crop'], r['A']
        solid = A > 0.7
        ink = np.median(crop[solid], axis=0) if solid.sum() > 10 else np.array([180, 40, 45], np.float32)
        mod, _ = run(sess, name, crop)
        trio = [crop.astype(np.uint8), comp(np.ones_like(crop) * ink, A), comp(np.ones_like(crop) * ink, mod)]
        for j, im in enumerate(trio):
            p = Image.fromarray(im)
            p.thumbnail(((cw - 8) // 3, ch - 34), Image.LANCZOS)
            sheet.paste(p, (cx + 4 + j * (cw - 8) // 3, cy + 30))
        d.text((cx + 5, cy + 8), '%s IoU%.2f' % (r['n'][:22], r['iou']), fill=(225, 225, 228))
        d.text((cx + 5, cy + 19), '真图 / 经典 / 模型', fill=(130, 135, 145))
    p = os.path.join(out_dir, ('sealnet_' + prefix.strip('_') if prefix else 'sealnet_vs_classic') + '.png')
    sheet.save(p)
    print('对比图 %s' % p)
    json.dump([{k: v for k, v in r.items() if k not in ('crop', 'A')} for r in rows],
              open(os.path.join(out_dir, 'metrics.json'), 'w'), ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()


