"""两个模型在真实章上的直观对比：旧 u2netp（通用抠图）vs 新 sealnet（印章专用）。
IoU 以经典算法在同一张真图上的 alpha 作参考。python train/compare_models.py
"""
import json, os, sys, time
import numpy as np
from PIL import Image, ImageDraw
import onnxruntime as ort

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'train'))
import eval_real as E

MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)


def run_u2(sess, crop):
    h, w = crop.shape[:2]
    x = np.array(Image.fromarray(crop.astype(np.uint8)).resize((320, 320), Image.BILINEAR), np.float32) / 255.0
    x = (x - MEAN) / STD
    t0 = time.time()
    out = sess.run(None, {sess.get_inputs()[0].name: x.transpose(2, 0, 1)[None].astype(np.float32)})[0][0, 0]
    ms = (time.time() - t0) * 1000
    out = (out - out.min()) / (out.max() - out.min() + 1e-6)
    return np.array(Image.fromarray((out * 255).astype(np.uint8)).resize((w, h), Image.BILINEAR), np.float32) / 255.0, ms


def main():
    man = json.load(open(os.path.join(E.ALPHA_DIR, 'manifest.json'), encoding='utf-8'))
    old = ort.InferenceSession(os.path.join(ROOT, 'models', 'u2netp.onnx'), providers=['CPUExecutionProvider'])
    new = ort.InferenceSession(os.path.join(ROOT, 'models', 'sealnet_int8.onnx'), providers=['CPUExecutionProvider'])
    rows = []
    for e in man:
        try:
            src = E.load_source(e['src'])
        except Exception:
            continue
        x0, y0 = max(0, e['x']), max(0, e['y'])
        crop = src[y0:y0 + e['h'], x0:x0 + e['w']]
        A = np.array(Image.open(os.path.join(E.ALPHA_DIR, e['alpha'])).convert('RGBA'), np.float32)[:, :, 3] / 255.0
        if A.shape != crop.shape[:2]:
            crop = np.array(Image.fromarray(crop.astype(np.uint8)).resize((A.shape[1], A.shape[0]), Image.LANCZOS), np.float32)
        p_old, ms_old = run_u2(old, crop)
        p_new, ms_new = E.run(new, new.get_inputs()[0].name, crop)

        def iou(p):
            return ((p > 0.5) & (A > 0.5)).sum() / (((p > 0.5) | (A > 0.5)).sum() + 1e-6)
        rows.append({'n': e['alpha'], 'old': iou(p_old), 'new': iou(p_new),
                     'ms_old': ms_old, 'ms_new': ms_new, 'fg': float(A.mean()),
                     'crop': crop, 'A': A})
    print('旧 u2netp  IoU 平均 %.3f (%.0fms 320²)' % (np.mean([r['old'] for r in rows]), np.mean([r['ms_old'] for r in rows])))
    print('新 sealnet IoU 平均 %.3f (%.0fms 512 长边)' % (np.mean([r['new'] for r in rows]), np.mean([r['ms_new'] for r in rows])))
    better = sum(1 for r in rows if r['new'] > r['old'] + 0.02)
    worse = sum(1 for r in rows if r['old'] > r['new'] + 0.02)
    print('新胜 %d / 旧胜 %d / 平 %d（共 %d）' % (better, worse, len(rows) - better - worse, len(rows)))

    picks = sorted(rows, key=lambda r: -(r['new'] - r['old']))[:6]
    cw, ch, cols = 320, 260, 2
    sheet = Image.new('RGB', (cols * cw, ((len(picks) + cols - 1) // cols) * ch), (18, 22, 28))
    d = ImageDraw.Draw(sheet)
    for i, r in enumerate(picks):
        cx, cy = (i % cols) * cw, (i // cols) * ch
        crop, A = r['crop'], r['A']
        solid = A > 0.7
        ink = np.median(crop[solid], axis=0) if solid.sum() > 10 else np.array([180, 40, 45], np.float32)
        p_old, _ = run_u2(old, crop)
        p_new, _ = E.run(new, new.get_inputs()[0].name, crop)
        trio = [crop.astype(np.uint8), E.comp(np.ones_like(crop) * ink, p_old), E.comp(np.ones_like(crop) * ink, p_new)]
        for j, im in enumerate(trio):
            p = Image.fromarray(im)
            p.thumbnail(((cw - 8) // 3, ch - 46), Image.LANCZOS)
            sheet.paste(p, (cx + 4 + j * (cw - 8) // 3, cy + 42))
        d.text((cx + 6, cy + 8), r['n'][:30], fill=(228, 228, 230))
        d.text((cx + 6, cy + 22), '真图 / 旧 u2netp IoU%.2f / 新 sealnet IoU%.2f' % (r['old'], r['new']), fill=(130, 190, 150))
    p = os.path.join(ROOT, 'train', 'eval', 'old_vs_new.png')
    sheet.save(p)
    print('对比图 %s' % p)


if __name__ == '__main__':
    main()

