# 印章专用分割模型 SealNet —— 训练说明

一个 1.22M 参数的小 U-Net，专门干一件事：**把章从纸上分出来（笔画级 alpha）**。
纯离线训练、纯离线推理，不依赖任何在线服务；模型 1.3MB（int8），可以直接放进前端工程。

## 为什么不用现成的 u2netp

`models/u2netp.onnx` 是通用"显著物体"抠图模型，它认的是"画面里最显眼的那坨东西"。
章压在正文上、淡章、蓝章、钢印这些情况它没有概念，输出的 alpha 是"物体轮廓"而不是"油墨覆盖"，
细笔画（编号、五角星外环）一律断。所以这里从头训一个印章专用的。

## 标签从哪来（没有人工标注）

1. `test/dump_alpha.js`：用**已经调好的经典算法**在 114 张真实章上抠一遍，
   得到 `train/alpha/*.png`（RGB = 墨色，A = alpha 真相）+ `manifest.json`（记录来源图与裁切框）。
   经典算法在 100 张红章集上判别 100/100 正确、蓝章 7 种成色 7/7 正确，用它当"老师"够稳。
2. `train/train_sealnet.py` 的 `composite()`：把这份墨迹**重新印到各种纸上**——
   纸色/渐变/颗粒、正文黑字与表格线、别的章压上来、印得淡、印泥干湿斑驳；
   再模拟翻拍：高斯模糊（σ 0~1.35）、先缩后放的相机软、噪点、欠曝/加对比、暖光冷光偏色、JPEG 块效应。
   **标签始终是那份干净的 alpha**（透明度只影响输入，不影响标签）。
   所以模型每见一张"糊的、淡的、偏色的、压在字上的"，都在学同一件事：把笔画级 alpha 还原回来。
3. 按需扩大：真实样本只要把新图丢进 `raw_*` 目录再跑 `dump_alpha.js` 即可，
   不需要人肉描边——这是这套流程最大的价值（标注成本≈0，只花机器时间）。

## 训练

```powershell
python -m venv train\.venv
train\.venv\Scripts\pip install torch onnx onnxruntime pillow onnxscript

$env:POOL='1000'; $env:EPOCHS='6'; $env:BATCH='8'
train\.venv\Scripts\python.exe train\train_sealnet.py

# 二阶段（接着已训权重、降 lr 再磨）
$env:INIT='D:\cutout-tools\seal-ai\models\sealnet.pt'; $env:LR='8e-4'
$env:POOL='900'; $env:EPOCHS='5'; train\.venv\Scripts\python.exe train\train_sealnet.py
```

- 输入 256（训练）/ 长边 512（推理，全卷积不限尺寸）；损失 `BCE(pos_weight=3) + Dice + 0.5×边缘 L1`。
- 每轮重新生成数据池（种子随轮变），等于无限数据，过拟合风险低。
- CPU（i5-12400，6 核）实测每步约 1.6s（batch 8 / 256²），一轮 112~125 步 ≈ 3.5 分钟。

## 导出与量化

`train/export_onnx.py`：`torch.onnx.export`（opset 13、H/W 动态）→ `onnx.save_model(..., save_as_external_data=False)` 内联权重 →
量化。**注意：`quantize_dynamic` 出的是 `ConvInteger`，onnxruntime-web 的 wasm 后端跑不了**
（实测报 `Could not find an implementation for ConvInteger(10)`），所以浏览器用的那份必须用 **QDQ 静态量化**：

```powershell
$env:PYTHONPATH='D:\cutout-tools\seal-ai\train\pylibs'
python train\quant_qdq_static.py models\sealnet.onnx models\sealnet_int8.onnx   # QDQ + 16 张合成图校准
```

| 文件 | 大小 | 说明 |
| --- | --- | --- |
| `models/sealnet.onnx` | 4.96MB | fp32，单文件（无 .data 外挂） |
| `models/sealnet_int8.onnx` | 1.33MB | **QDQ 静态量化**，浏览器可跑；IoU 0.810（fp32 0.805） |
| `models/sealnet_int8_convint8.onnx` | 1.30MB | 早期动态量化产物，**只能 Python 侧用**，浏览器加载会报错；**未随发布包提供**（仓库 `models/` 下不存在），仅训练侧历史备份 |

## 指标（以经典算法在同一张真图上的 alpha 作参考，114 张真实章）

见 `train/eval/metrics.json` 与 `train/eval/*.png`。脚本：

```powershell
train\.venv\Scripts\python.exe train\eval_real.py            # 真图 → IoU/MAE + 对比图
train\.venv\Scripts\python.exe train\compare_models.py       # 旧 u2netp vs 新 sealnet
```

> 具体数字见本次交付，两阶段训练后的最终值记录在此处下方（生成时自动写入）。

**本轮实测（stage-1，6 轮 / 6000 样本，int8）**

| 指标 | 值 |
| --- | --- |
| 与经典算法 alpha 的 IoU（114 张真实章） | 平均 **0.814**、中位 0.826、p10 0.708、最差 0.338 |
| alpha MAE | 0.0224 |
| 对比旧 u2netp（同一批、原始 mask 二值化口径） | 旧 0.176 → 新 0.814，114:0 全胜 |
| 推理耗时（CPU onnxruntime，int8） | 512 长边 1.2s / 384 长边 0.7s / 320 长边 0.46s / 256 长边 0.31s |
| 尺寸 | fp32 4.96MB 单文件 / int8 1.30MB |

**加入 `D:\cutout-tools\批量文件` 的 7 张常用章后重训（stage-2）**

- 母版 114 → 121，常用章按 3 倍加权采样（121 → 135 张采样表），从 stage-1 权重续训 6 轮。
- 全量（107 张可解析样本）：stage-1 IoU 0.811 → stage-2 0.804，中位 0.831→0.832 —— **持平（噪声级）**。
- 常用 7 张单独看：IoU 0.615（0.68 / 0.31 / 0.95 / 0.31 / 0.36 / 0.79 / 0.90）。
  0.95、0.92、0.79 这 3 张本来就好；0.31~0.36 的 3 张都是 320px 小图（笔宽 1~2px）、弱印，其中一张里还有两枚章。
- 结论：**瓶颈不在"多看几张常见章"**。模型目前的上限是"复刻经典算法的判决"，加数据只能让它更稳，不会更好。
  要真提升得换打法：① 对 200~300 张难例做人工修正 alpha 当真标签（现在标签是经典算法的结果，天花板就是经典）；
  ② 训练分辨率提到 384 并加容量（base 24~32），CPU 每步成本 ×3~4；③ 钢印单独一个分支（无色素压痕，现在的 RGB 输入信息量不够）。

## 接进前端（已接，2026-11-24 完成）

`models/models.json` 里三档都在，`active` 是 `sealnet_int8`（量化版最快，浏览器实测能跑）：

| 档位 | 文件 | 输入 | 归一化 | 备注 |
| --- | --- | --- | --- | --- |
| SealNet 量化 | `sealnet_int8.onnx` | 384 | `(px/255-0.5)/0.5` | 默认；QDQ，浏览器可直接加载 |
| SealNet 全精度 | `sealnet.onnx` | 384 | 同上 | 想极稳/和训练一致时切它 |
| u2netp | `u2netp.onnx` | 320 | ImageNet | 只作对比，输出实心盘面 |

前端接线要点：

1. `js/onnx.js` 的 `BUILTIN` / `MANIFEST` 默认就是 SealNet，`sigmoid: true` 逐像素还原概率；
2. `findRegions` 换成"覆盖率图 + 膨胀 + 连通域"：细线 mask 直接连通会被拆成一堆单字，先缩到 1/160 格统计占比再膨胀 3 格，两种模型都能得到"一枚章一个框"；
3. 同一处加了**有色墨筛**：模型会被正文黑字点亮一点，框内饱和度占比 < 0.04 的假框直接丢，整页无色（钢印）时自动退回；
4. `js/app.js` 的「模型分割」把 mask 当 alpha 时会先做一次对比度收紧（`(a-0.28)/0.62`），否则环会偏粗。

浏览器实测（headless Chrome + 8124 端口）：7 张真图定位全中；`sealnet_int8` 加载 + 分割共 38ms（含 wasm 初始化）；`models.json` 三档在下拉框里都正常出现、默认加载 badge 显示"模型 sealnet_int8 · 就绪"。

