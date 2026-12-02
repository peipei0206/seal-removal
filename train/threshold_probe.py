"""alpha 阈值扫描：看形状对不对（IoU 随阈值怎么变），顺便分 all / batch 两组。"""
import json, sys
import numpy as np
sys.path.insert(0, 'train')
import eval_real as E
import onnxruntime as ort

man = json.load(open('train/alpha/manifest.json', encoding='utf-8'))
s = ort.InferenceSession('models/sealnet_int8.onnx', providers=['CPUExecutionProvider'])
n = s.get_inputs()[0].name
res, cnt, per = {}, {'all': 0, 'batch': 0}, {}
for e in man:
    try:
        src = E.load_source(e['src'])
    except Exception:
        continue
    x0, y0 = max(0, e['x']), max(0, e['y'])
    crop = src[y0:y0 + e['h'], x0:x0 + e['w']]
    A = np.array(E.Image.open('train/alpha/' + e['alpha']).convert('RGBA'), np.float32)[:, :, 3] / 255.
    if A.shape != crop.shape[:2]:
        crop = np.array(E.Image.fromarray(crop.astype(np.uint8)).resize((A.shape[1], A.shape[0]), E.Image.LANCZOS), np.float32)
    p, _ = E.run(s, n, crop)
    tag = 'batch' if e['alpha'].startswith('raw_batch') else 'all'
    cnt[tag] += 1
    for t in (0.2, 0.3, 0.4, 0.5, 0.6):
        res.setdefault((tag, t), []).append(((p > t) & (A > 0.5)).sum() / ((((p > t) | (A > 0.5)).sum()) + 1e-6))
    per[e['alpha']] = (((p > 0.4) & (A > 0.5)).sum() / ((((p > 0.4) | (A > 0.5)).sum()) + 1e-6))

print('样本 all=%d batch=%d' % (cnt['all'], cnt['batch']))
for tag in ('all', 'batch'):
    if (tag, 0.2) in res:
        print(tag, '  '.join('t%.1f=%.3f' % (t, np.mean(res[(tag, t)])) for t in (0.2, 0.3, 0.4, 0.5, 0.6)))
b = [(k, v) for k, v in per.items() if k.startswith('raw_batch')]
print('batch 逐张(t=0.4) 平均 %.3f' % np.mean([v for _, v in b]))
for k, v in b:
    print('   %.2f  %s' % (v, k[9:40]))

