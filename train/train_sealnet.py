"""
印章分割小模型（SealNet）—— 自监督式的"合成训练"：
  真相 alpha 用经典算法在真实章上抠出来的结果（train/alpha/*.png，RGB=墨色 A=alpha），
  然后把这份墨迹重新"印"到各种纸上（纸色/渐变/噪点/正文黑字/别的章压上来），
  再模拟翻拍：模糊、偏色、欠曝、噪点、JPEG。标签始终是那份干净的 alpha。

  所以模型学的是：给定"糊的、淡的、压在字上的、偏色的"图，把笔画级 alpha 还原回来。
  训练只用 CPU，输入 256（推理可以喂 512，全卷积不限尺寸）。
"""
import math, os, random, sys, time
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import torch
import torch.nn as nn
import torch.nn.functional as F

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ALPHA_DIR = os.path.join(ROOT, 'train', 'alpha')
OUT_DIR = os.path.join(ROOT, 'models')
S = 256                     # 训练分辨率
POOL = int(os.environ.get('POOL', 1200))
EPOCHS = int(os.environ.get('EPOCHS', 12))
BATCH = int(os.environ.get('BATCH', 8))
STEPS_PER_EPOCH = POOL // BATCH

FONTS = [r'C:\Windows\Fonts\simsun.ttc', r'C:\Windows\Fonts\simhei.ttf',
         r'C:\Windows\Fonts\msyh.ttc', r'C:\Windows\Fonts\simkai.ttf']
INK_RED = [(190, 40, 45), (176, 32, 38), (205, 55, 48), (168, 28, 34)]
INK_BLUE = [(28, 62, 170), (36, 70, 190), (22, 52, 148)]

masters = [os.path.join(ALPHA_DIR, f) for f in sorted(os.listdir(ALPHA_DIR)) if f.endswith('.png')]
print('墨迹母版 %d 张' % len(masters))

# "常见章"那批（raw_batch，来自 D:\cutout-tools\批量文件）按 BOOST 倍加权采样，
# 让模型多见常见章型，而不是被 100 张多样集里那些罕见的（钢印、表格底）主导。
BOOST = int(os.environ.get('BOOST', 3))
PICK = [i for i, m in enumerate(masters)
        for _ in range(BOOST if 'raw_batch' in os.path.basename(m).lower() else 1)]
print('加权采样表 %d（常见章 ×%d）' % (len(PICK), BOOST))

_font_cache = {}


def font(size):
    p = FONTS[random.randrange(len(FONTS))]
    key = (p, size)
    if key not in _font_cache:
        try:
            _font_cache[key] = ImageFont.truetype(p, size)
        except Exception:
            _font_cache[key] = ImageFont.load_default()
    return _font_cache[key]


def load_master(i):
    im = Image.open(masters[i % len(masters)]).convert('RGBA')
    return im


def paper_canvas(rng):
    base = random.choice([(252, 252, 250), (245, 242, 234), (232, 231, 233),
                          (238, 234, 222), (250, 248, 244), (229, 226, 220)])
    n = np.array(base, np.float32)
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32) / S
    ang = random.random() * math.pi * 2
    g = (math.cos(ang) * xx + math.sin(ang) * yy)
    grad = random.uniform(-22, 22)
    canvas = n[None, None, :] + g[:, :, None] * grad
    # 纸面颗粒 + 大尺度斑
    canvas += np.random.normal(0, random.uniform(2, 7), (S, S, 1)).astype(np.float32)
    small = np.random.normal(0, 1, (S // 16, S // 16, 1)).astype(np.float32)
    small = np.array(Image.fromarray(small[:, :, 0], mode='F').resize((S, S), Image.BICUBIC))[:, :, None]
    canvas += small * random.uniform(2, 10)
    return np.clip(canvas, 0, 255)


def text_layer(size_hint):
    """正文：黑字横排（会被章盖住）+ 可能的表格线"""
    layer = Image.new('L', (S, S), 0)
    d = ImageDraw.Draw(layer)
    fs = random.randint(9, 15)
    f = font(fs)
    pitch = int(fs * random.uniform(1.5, 2.1))
    y = random.randint(-fs, 6)
    while y < S:
        x = random.randint(-40, 5)
        while x < S:
            w = random.randint(fs * 2, fs * 9)
            txt = ''.join(random.choice('登记备案证明有限公司合同编号日期金额审核专用章') for _ in range(max(1, w // fs)))
            d.text((x, y), txt, fill=random.randint(120, 205), font=f)
            x += w + random.randint(fs, fs * 2)
        y += pitch
    if random.random() < 0.25:
        for gy in range(0, S, random.randint(24, 40)):
            d.line([(0, gy), (S, gy)], fill=random.randint(90, 150), width=1)
    return np.array(layer, np.float32)


def composite(rng):
    # 1) 墨迹母版 → 缩放/旋转/翻转
    mi = PICK[random.randrange(len(PICK))]
    m = load_master(mi)
    scale = random.uniform(0.62, 1.0) * S / max(m.width, m.height)
    nw, nh = max(8, int(m.width * scale)), max(8, int(m.height * scale))
    m = m.resize((nw, nh), Image.LANCZOS)
    if random.random() < 0.5:
        m = m.transpose(Image.FLIP_LEFT_RIGHT)
    ang = random.uniform(-14, 14)
    m = m.rotate(ang, expand=True, resample=Image.BICUBIC)

    ink_layer = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    ox = random.randint(0, max(0, S - m.width))
    oy = random.randint(0, max(0, S - m.height))
    ink_layer.paste(m, (ox, oy))
    arr = np.array(ink_layer, np.float32)
    A = arr[:, :, 3] / 255.0                          # 干净 alpha（形状真相）
    ink_rgb = arr[:, :, :3]

    # 2) 墨色：保留原色以外的场合换成常见红/蓝，并加一点墨色不均
    if random.random() < 0.6:
        pal = random.choice(INK_BLUE if random.random() < 0.3 else INK_RED)
        ink_rgb = np.repeat(np.array(pal, np.float32)[None, None, :], S, 0).repeat(S, 1)
        ink_rgb += np.random.normal(0, 10, (S, S, 3)).astype(np.float32)
    ink_rgb = np.clip(ink_rgb, 0, 255)

    # 3) 印得淡不淡 + 印泥干湿（逐像素轻微斑驳，但标签仍是 A）
    opacity = random.uniform(0.42, 1.0)
    mottle = 1.0 - random.uniform(0, 0.35) * np.clip(
        np.random.normal(0, 1, (S, S)), 0, None).astype(np.float32) * (random.random() < 0.5)
    a = np.clip(A * opacity * mottle, 0, 1)[:, :, None]

    paper = paper_canvas(rng)
    img = paper.copy()

    # 4) 正文黑字（在章下面），再压一枚别人的章（可选）
    if random.random() < 0.62:
        t = text_layer(S)
        tt = np.repeat(t[:, :, None], 3, axis=2)
        img = img * (1 - 0.92 * (tt / 255.0)) + np.array([26, 26, 28], np.float32) * (0.92 * (tt / 255.0))
    if random.random() < 0.28:
        m2 = load_master(PICK[random.randrange(len(PICK))])
        sc2 = random.uniform(0.4, 0.8) * S / max(m2.width, m2.height)
        m2 = m2.resize((max(6, int(m2.width * sc2)), max(6, int(m2.height * sc2))), Image.LANCZOS)
        m2 = m2.rotate(random.uniform(-20, 20), expand=True, resample=Image.BICUBIC)
        lay = Image.new('RGBA', (S, S), (0, 0, 0, 0))
        lay.paste(m2, (random.randint(-m2.width // 2, S - m2.width // 2),
                       random.randint(-m2.height // 2, S - m2.height // 2)))
        a2 = np.array(lay, np.float32)
        A2 = (a2[:, :, 3] / 255.0 * random.uniform(0.1, 0.3))[:, :, None]
        c2 = np.array(random.choice(INK_RED + INK_BLUE), np.float32)
        img = img * (1 - A2) + c2 * A2

    # 5) 印上去
    img = img * (1 - a) + ink_rgb * a

    # 6) 翻拍劣化
    pil = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8))
    sigma = random.uniform(0.0, 1.35)
    if sigma > 0.1:
        pil = pil.filter(ImageFilter.GaussianBlur(sigma))
    img = np.array(pil, np.float32)
    if random.random() < 0.35:                       # 相机软：先缩再放大
        k = random.choice([2, 3])
        small = np.array(Image.fromarray(img.astype(np.uint8)).resize((S // k, S // k), Image.BILINEAR), np.float32)
        img = np.array(Image.fromarray(small.astype(np.uint8)).resize((S, S), Image.BILINEAR), np.float32)
    img += np.random.normal(0, random.uniform(1.5, 7), (S, S, 1)).astype(np.float32)
    g = random.uniform(0.85, 1.15)
    img = (img - 128) * g + 128 + random.uniform(-14, 14)
    if random.random() < 0.45:                       # 暖光/冷光偏色
        cast = np.array([random.uniform(0.9, 1.08), 1.0, random.uniform(0.9, 1.06)], np.float32)
        img = img * cast[None, None, :]
    if random.random() < 0.4:                        # JPEG 块效应
        buf = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8))
        import io as _io
        b = _io.BytesIO()
        buf.save(b, 'JPEG', quality=random.randint(45, 88))
        b.seek(0)
        img = np.array(Image.open(b).convert('RGB'), np.float32)

    img = np.clip(img, 0, 255).astype(np.uint8)
    gt = (np.clip(A, 0, 1) * 255).astype(np.uint8)
    return img, gt


def build_pool(n, seed):
    random.seed(seed)
    np.random.seed(seed)
    X = np.zeros((n, S, S, 3), np.uint8)
    Y = np.zeros((n, S, S), np.uint8)
    t0 = time.time()
    for i in range(n):
        X[i], Y[i] = composite(random)
        if (i + 1) % 200 == 0:
            print('  生成 %d/%d  %.1fs' % (i + 1, n, time.time() - t0), flush=True)
    return X, Y


class DoubleConv(nn.Module):
    def __init__(self, i, o):
        super().__init__()
        self.b = nn.Sequential(nn.Conv2d(i, o, 3, padding=1), nn.BatchNorm2d(o), nn.ReLU(True),
                               nn.Conv2d(o, o, 3, padding=1), nn.BatchNorm2d(o), nn.ReLU(True))

    def forward(self, x):
        return self.b(x)


class SealNet(nn.Module):
    def __init__(self, base=16):
        super().__init__()
        c = [base, base * 2, base * 4, base * 6]
        self.e1 = DoubleConv(3, c[0])
        self.e2 = DoubleConv(c[0], c[1])
        self.e3 = DoubleConv(c[1], c[2])
        self.e4 = DoubleConv(c[2], c[3])
        self.mid = DoubleConv(c[3], c[3] * 2)
        self.d4 = DoubleConv(c[3] * 2 + c[3], c[3])
        self.d3 = DoubleConv(c[3] + c[2], c[2])
        self.d2 = DoubleConv(c[2] + c[1], c[1])
        self.d1 = DoubleConv(c[1] + c[0], c[0])
        self.out = nn.Conv2d(c[0], 1, 1)
        self.pool = nn.MaxPool2d(2)

    def forward(self, x):
        e1 = self.e1(x)
        e2 = self.e2(self.pool(e1))
        e3 = self.e3(self.pool(e2))
        e4 = self.e4(self.pool(e3))
        m = self.mid(self.pool(e4))
        u = F.interpolate(m, size=e4.shape[2:], mode='bilinear', align_corners=False)
        d4 = self.d4(torch.cat([u, e4], 1))
        u = F.interpolate(d4, size=e3.shape[2:], mode='bilinear', align_corners=False)
        d3 = self.d3(torch.cat([u, e3], 1))
        u = F.interpolate(d3, size=e2.shape[2:], mode='bilinear', align_corners=False)
        d2 = self.d2(torch.cat([u, e2], 1))
        u = F.interpolate(d2, size=e1.shape[2:], mode='bilinear', align_corners=False)
        d1 = self.d1(torch.cat([u, e1], 1))
        return self.out(d1)


def edge(t):
    k = torch.tensor([[0., 1., 0.], [1., -4., 1.], [0., 1., 0.]]).view(1, 1, 3, 3)
    return F.conv2d(t, k.to(t.device), padding=1).abs()


def main():
    torch.manual_seed(0)
    torch.set_num_threads(max(1, os.cpu_count() or 4))
    model = SealNet(int(os.environ.get('BASE', 16)))
    init = os.environ.get('INIT')
    if init and os.path.exists(init):
        model.load_state_dict(torch.load(init, map_location='cpu'))
        print('从 %s 继续（lr=%s）' % (os.path.basename(init), os.environ.get('LR', '2e-3')))
    print('参数量 %.2fM' % (sum(p.numel() for p in model.parameters()) / 1e6))
    lr = float(os.environ.get('LR', 2e-3))
    opt = torch.optim.Adam(model.parameters(), lr=lr)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=lr, total_steps=EPOCHS * STEPS_PER_EPOCH)
    total = EPOCHS * STEPS_PER_EPOCH
    step = 0
    t0 = time.time()
    val = None
    for ep in range(EPOCHS + 1):
        X, Y = build_pool(POOL, 1000 + ep * 7)
        if ep == EPOCHS:
            break
        model.train()
        idx = np.random.permutation(POOL)
        for b in range(STEPS_PER_EPOCH):
            sel = idx[b * BATCH:(b + 1) * BATCH]
            xb = torch.from_numpy(X[sel].astype(np.float32)).permute(0, 3, 1, 2) / 255.0
            yb = torch.from_numpy(Y[sel].astype(np.float32)).unsqueeze(1) / 255.0
            pred = model(xb)
            bce = F.binary_cross_entropy_with_logits(pred, yb, pos_weight=torch.tensor(3.0))
            pr = torch.sigmoid(pred)
            inter = (pr * yb).sum((1, 2, 3))
            dice = 1 - (2 * inter + 1) / (pr.sum((1, 2, 3)) + yb.sum((1, 2, 3)) + 1)
            el = (torch.abs(edge(pr) - edge(yb))).mean()
            loss = bce + dice.mean() + 0.5 * el
            opt.zero_grad(); loss.backward(); opt.step(); sched.step()
            step += 1
            if step % 20 == 0:
                print('epoch %d step %d/%d loss %.4f (bce %.4f dice %.4f edge %.4f) %.0fs' %
                      (ep, b, STEPS_PER_EPOCH, loss.item(), bce.item(), dice.mean().item(), el.item(),
                       time.time() - t0), flush=True)
            if step % 100 == 0:
                model.eval()
                with torch.no_grad():
                    xv = torch.from_numpy(X[:16].astype(np.float32)).permute(0, 3, 1, 2) / 255.0
                    yv = torch.from_numpy(Y[:16].astype(np.float32)).unsqueeze(1) / 255.0
                    pv = torch.sigmoid(model(xv))
                    iou = ((pv > 0.5) & (yv > 0.5)).sum((1, 2, 3)) / (((pv > 0.5) | (yv > 0.5)).sum((1, 2, 3)) + 1e-6)
                    print('  [val] IoU %.3f' % iou.mean().item(), flush=True)
                model.train()

    os.makedirs(OUT_DIR, exist_ok=True)
    model.eval()
    torch.save(model.state_dict(), os.path.join(OUT_DIR, 'sealnet.pt'))
    dummy = torch.randn(1, 3, S, S)
    onnx_path = os.path.join(OUT_DIR, 'sealnet.onnx')
    torch.onnx.export(model, dummy, onnx_path, input_names=['input'], output_names=['alpha'],
                      dynamic_axes={'input': {2: 'h', 3: 'w'}, 'alpha': {2: 'h', 3: 'w'}}, opset_version=13)
    print('导出 %s' % onnx_path)
    try:
        from onnxruntime.quantization import quantize_dynamic, QuantType
        q = os.path.join(OUT_DIR, 'sealnet_int8.onnx')
        quantize_dynamic(onnx_path, q, weight_type=QuantType.QInt8)
        print('量化 %s (%.2fMB)' % (q, os.path.getsize(q) / 1e6))
    except Exception as e:
        print('量化跳过：%s' % e)
    print('fp32 %.2fMB' % (os.path.getsize(onnx_path) / 1e6))


if __name__ == '__main__':
    main()


