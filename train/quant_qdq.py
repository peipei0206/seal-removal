"""把 fp32 SealNet 量化成浏览器可跑的 int8（QDQ 格式）。

为什么不用默认的动态量化：onnxruntime 的 quantize_dynamic 会生成 ConvInteger，
onnxruntime-web（wasm 后端）没有 ConvInteger 的 kernel，加载直接报
"Could not find an implementation for ConvInteger(10)"。
QDQ（QuantizeLinear / DequantizeLinear 夹在 Conv 两侧）ort-web 支持，故这里用 QDQ。

用法：python train/quant_qdq.py [src.onnx] [dst.onnx]
"""
import sys
import onnx
from onnxruntime.quantization import quantize_dynamic, QuantFormat, QuantType, quantize
from onnxruntime.quantization.shape_inference import quant_pre_process

SRC = sys.argv[1] if len(sys.argv) > 1 else 'models/sealnet.onnx'
DST = sys.argv[2] if len(sys.argv) > 2 else 'models/sealnet_q8.onnx'


def main():
    # 先内联外部权重，保证 quantize 读得到
    m = onnx.load(SRC, load_external_data=True)
    onnx.save_model(m, SRC, save_as_external_data=False)
    print('ops in model:', sorted({n.op_type for n in m.graph.node})[:40])

    pre = DST.replace('.onnx', '_pre.onnx')
    quant_pre_process(SRC, pre, skip_symbolic_shape=True)

    quantize_dynamic(
        pre,
        DST,
        weight_type=QuantType.QInt8,
        quant_format=QuantFormat.QDQ,     # ← 关键：产出 QDQ 而不是 ConvInteger
        per_channel=True,
        reduce_range=False,
        op_types_to_quantize=['Conv', 'MatMul'],
    )

    q = onnx.load(DST)
    ops = sorted({n.op_type for n in q.graph.node})
    print('quantized ops:', ops)
    assert 'ConvInteger' not in ops, 'still ConvInteger → 浏览器跑不了'
    print('saved', DST)


if __name__ == '__main__':
    main()
