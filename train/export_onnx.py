"""把已训好的 sealnet.pt 导成 onnx（fp32 + int8），并检查能不能跑。"""
import os, sys
import numpy as np
import torch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from train_sealnet import SealNet, S

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'models')

m = SealNet(16)
m.load_state_dict(torch.load(os.path.join(OUT, 'sealnet.pt'), map_location='cpu'))
m.eval()

fp32 = os.path.join(OUT, 'sealnet.onnx')
torch.onnx.export(m, torch.randn(1, 3, S, S), fp32, input_names=['input'], output_names=['alpha'],
                  dynamic_axes={'input': {2: 'h', 3: 'w'}, 'alpha': {2: 'h', 3: 'w'}}, opset_version=13)
print('fp32 %.2fMB %s' % (os.path.getsize(fp32) / 1e6, fp32))

from onnxruntime.quantization import quantize_dynamic, QuantType
q = os.path.join(OUT, 'sealnet_int8.onnx')
quantize_dynamic(fp32, q, weight_type=QuantType.QInt8)
print('int8 %.2fMB %s' % (os.path.getsize(q) / 1e6, q))

import onnxruntime as ort
for p in (fp32, q):
    s = ort.InferenceSession(p, providers=['CPUExecutionProvider'])
    for hw in ((256, 256), (512, 512)):
        x = np.random.rand(1, 3, hw[0], hw[1]).astype(np.float32)
        y = s.run(None, {'input': x})[0]
        print('  %s %s → %s  %.2f~%.2f' % (os.path.basename(p), hw, y.shape, y.min(), y.max()))
