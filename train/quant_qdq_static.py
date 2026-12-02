"""静态 QDQ 量化：产出浏览器可跑的 int8（QLinearConv/QuantizeLinear 系算子）。

动态量化会给 ConvInteger，onnxruntime-web 的 wasm 后端没有这个 kernel（实测报
"Could not find an implementation for ConvInteger(10)"），所以只能走 QDQ 静态量化，
用一小批合成图做校准（校准只定激活的 scale，不改变输出语义）。

用法：python train/quant_qdq_static.py [src.onnx] [dst.onnx]
"""
import glob
import os
import sys

import numpy as np
from PIL import Image
import onnx
from onnxruntime.quantization import (
    CalibrationDataReader, QuantFormat, QuantType, quantize_static,
)

SRC = sys.argv[1] if len(sys.argv) > 1 else 'models/sealnet.onnx'
DST = sys.argv[2] if len(sys.argv) > 2 else 'models/sealnet_q8.onnx'
SIZE = 384
ALPHA_DIR = os.path.join(os.path.dirname(__file__), 'alpha')


def render(alpha_path, paper=(252, 250, 246), ink=(198, 32, 38)):
    """把母版 alpha 重新印到纸上：RGB 墨色 * a + 纸色 * (1-a)"""
    a = Image.open(alpha_path).convert('L').resize((SIZE - 60, SIZE - 60), Image.BICUBIC)
    canvas = Image.new('RGB', (SIZE, SIZE), paper)
    ink_layer = Image.new('RGB', a.size, ink)
    canvas.paste(ink_layer, (30, 30), a)
    return np.asarray(canvas, dtype=np.float32) / 255.0


class Cals(CalibrationDataReader):
    def __init__(self, files):
        self.files = files
        self.done = False

    def get_next(self):
        if self.done or not self.files:
            return None
        p = self.files.pop(0)
        x = render(p)
        x = (x - 0.5) / 0.5                      # 训练时的归一化
        x = np.transpose(x, (2, 0, 1))[None]     # 1x3xHxW
        if not self.files:
            self.done = True
        return {'input': np.ascontiguousarray(x, dtype=np.float32)}


def main():
    m = onnx.load(SRC, load_external_data=True)
    onnx.save_model(m, SRC, save_as_external_data=False)
    print('input:', m.graph.input[0].name, [d.dim_value or d.dim_param for d in m.graph.input[0].type.tensor_type.shape.dim])

    files = sorted(glob.glob(os.path.join(ALPHA_DIR, '*.png')))[:16]
    print('calibration images:', len(files))

    quantize_static(
        SRC, DST, Cals(files),
        quant_format=QuantFormat.QDQ,
        activation_type=QuantType.QUInt8,
        weight_type=QuantType.QInt8,
        per_channel=True,
        reduce_range=False,
        calibrate_method=__import__('onnxruntime.quantization', fromlist=['CalibrationMethod']).CalibrationMethod.MinMax,
    )

    q = onnx.load(DST)
    ops = sorted({n.op_type for n in q.graph.node})
    print('quantized ops:', ops)
    assert 'ConvInteger' not in ops
    print('size MB', round(os.path.getsize(DST) / 1048576, 2))


if __name__ == '__main__':
    main()
