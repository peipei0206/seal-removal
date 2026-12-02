/**
 * onnx.js —— 模型推理（纯前端，ONNX Runtime Web / WASM）
 *
 * 附带的 u2netp 是"通用显著性分割"模型，实测行为：
 *   - 它能稳定地把整枚印章所在的圆形区域找出来（定位准）
 *   - 但它不会区分"印油笔画"和"圆内的纸面"，会把整个盘面当成主体
 * 所以本工具里模型的用途是【自动定位印章区域 / 多章分块 / 判断是不是章】，
 * 真正的笔画抠图交给经典算法 classic.js。
 */
(function () {
  'use strict';

  // 内置模型；外部模型通过 models/models.json 追加（见 README「换模型」）
  // SealNet 是刻意为印章训的（笔画级 alpha，输出 logit 要过 sigmoid），u2netp 留作对比。
  var BUILTIN = {
    sealnet_int8: {
      label: 'SealNet 量化（印章专用·1.3MB·最快）',
      file: 'models/sealnet_int8.onnx',
      size: 384,
      mean: [0.5, 0.5, 0.5],
      std: [0.5, 0.5, 0.5],
      sigmoid: true
    },
    sealnet: {
      label: 'SealNet 全精度（印章专用·5.0MB）',
      file: 'models/sealnet.onnx',
      size: 384,
      mean: [0.5, 0.5, 0.5],
      std: [0.5, 0.5, 0.5],
      sigmoid: true
    },
    u2netp: {
      label: 'u2netp（通用显著性·4.4MB·只作对比）',
      file: 'models/u2netp.onnx',
      size: 320,
      mean: [0.485, 0.456, 0.406],
      std: [0.229, 0.224, 0.225]
    }
  };
  var MODELS = Object.assign({}, BUILTIN);
  var MANIFEST = { active: 'sealnet_int8', order: ['sealnet_int8', 'sealnet', 'u2netp'] };

  // 以 js/onnx.js 自身位置为基准（页面在子目录 test/ 里打开时也能找到 models/ 和 vendor/）
  var ROOT = (function () {
    var s = document.currentScript && document.currentScript.src;
    if (!s) return new URL('./', document.baseURI).href;
    return new URL('../', s).href;
  })();

  var state = {
    ort: null,
    session: null,
    key: '',
    name: '',
    cfg: null,
    loading: false
  };

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (window.ort) return resolve(window.ort);
      var s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(window.ort); };
      s.onerror = function () { reject(new Error('ONNX Runtime 加载失败：' + src)); };
      document.head.appendChild(s);
    });
  }

  function ensureOrt() {
    if (state.ort) return Promise.resolve(state.ort);
    return loadScript(ROOT + 'vendor/ort.min.js').then(function (ort) {
      // 必须是绝对 URL：ORT 内部用动态 import 加载 .mjs，相对路径会解析失败
      ort.env.wasm.wasmPaths = ROOT + 'vendor/';
      // 多线程需要页面处于 cross-origin isolated 状态（serve.js 已发 COOP/COEP 头）；
      // 双击 file:// 打开时 crossOriginIsolated=false，自动退回单线程，不会报错。
      var hw = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 1;
      var isolated = typeof self !== 'undefined' && !!self.crossOriginIsolated;
      var threads = isolated ? Math.max(1, Math.min(4, hw)) : 1;   // 上限 4，避免小机器线程过多反而抖动
      ort.env.wasm.numThreads = threads;
      ort.env.wasm.simd = true;
      if (typeof console !== 'undefined') {
        console.log('[SealAI] wasm 线程数=' + threads + ' (CPU 并发 ' + hw + ', crossOriginIsolated=' + isolated + ')');
      }
      state.ort = ort;
      return ort;
    });
  }

  /** 读 models/models.json：往里加一条就能在界面上选，不用改代码 */
  function loadManifest() {
    return fetch(ROOT + 'models/models.json', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('no manifest');
      return r.json();
    }).then(function (m) {
      if (!m || !m.models) return { active: 'sealnet_int8', order: [] };
      Object.keys(m.models).forEach(function (k) {
        var c = m.models[k];
        if (!c || !c.file) return;
        MODELS[k] = {
          label: c.label || k,
          file: c.file,
          size: Number(c.size) || 320,
          mean: c.mean || [0.485, 0.456, 0.406],
          std: c.std || [0.229, 0.224, 0.225],
          sigmoid: !!c.sigmoid        // 输出是 logit 的模型（如自训的 SealNet）需要过 sigmoid
        };
      });
      MANIFEST = {
        active: (m.active && MODELS[m.active]) ? m.active : 'sealnet_int8',
        order: Array.isArray(m.order) ? m.order.filter(function (k) { return MODELS[k]; }) : Object.keys(MODELS)
      };
      return MANIFEST;
    }).catch(function () {
      MANIFEST = { active: 'sealnet_int8', order: Object.keys(BUILTIN) };
      return MANIFEST;
    });
  }

  function list() {
    var order = MANIFEST.order && MANIFEST.order.length ? MANIFEST.order : Object.keys(MODELS);
    return order.map(function (k) {
      return { key: k, label: MODELS[k].label || k, size: MODELS[k].size, file: MODELS[k].file };
    });
  }

  function loadModel(key) {
    var cfg = MODELS[key];
    if (!cfg) return Promise.reject(new Error('未知模型: ' + key + '（检查 models/models.json）'));
    if (state.session && state.key === key) {
      return Promise.resolve({ name: key, size: cfg.size, cached: true });
    }
    if (state.pending && state.pendingKey === key) return state.pending;   // 同一模型在加载：复用
    state.loading = true;
    var t0 = performance.now();
    var old = state.session;
    var p = ensureOrt().then(function (ort) {
      return fetch(ROOT + cfg.file).then(function (res) {
        if (!res.ok) throw new Error('模型文件缺失：' + cfg.file);
        return res.arrayBuffer();
      }).then(function (buf) {
        return ort.InferenceSession.create(buf, { executionProviders: ['wasm'] });
      }).then(function (session) {
        if (old && old !== session && old.release) { try { old.release(); } catch (e) {} }  // 换模型时释放旧会话
        state.session = session;
        state.key = key;
        state.name = key;
        state.cfg = cfg;
        state.loading = false;
        state.pending = null;
        return { name: key, size: cfg.size, ms: Math.round(performance.now() - t0) };
      });
    }).catch(function (e) {
      state.loading = false;
      state.pending = null;
      throw e;
    });
    state.pending = p;
    state.pendingKey = key;
    return p;
  }

  /** 画到 size×size 的离屏画布，取归一化后的 CHW 张量 */
  function buildTensor(source, size, mean, std) {
    var cv = document.createElement('canvas');
    cv.width = size; cv.height = size;
    var ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    var sw = source.width, sh = source.height;
    // 等比留边（letterbox）：整页缩进 size×size，不足处补中性灰，绝不裁掉页边。
    // 旧版用"铺满 + 居中裁切"（Math.max），会把非正方形页的左右/上下页边切掉——
    // 靠边的印章直接被裁没（P0-3 一页两章丢章），故改为留边。
    var scale = Math.min(size / sw, size / sh);
    var dw = sw * scale, dh = sh * scale;
    var ox = (size - dw) / 2, oy = (size - dh) / 2;
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(source, ox, oy, dw, dh);
    var px = ctx.getImageData(0, 0, size, size).data;
    var n = size * size;
    var t = new Float32Array(3 * n);
    for (var i = 0; i < n; i++) {
      var p = i * 4;
      for (var c = 0; c < 3; c++) {
        t[c * n + i] = (px[p + c] / 255 - mean[c]) / std[c];
      }
    }
    // 记录留边映射，后面把 mask 画回原图要按同一比例（并去掉补边）
    return { data: t, n: n, scale: scale, dw: dw, dh: dh, ox: ox, oy: oy, size: size, letterbox: true };
  }

  /** 模型输出的 320×320 mask 映射回 source 的原尺寸（借用 canvas 双线性） */
  function maskToCanvas(mask, mw, mh, source, tensorInfo) {
    var gc = document.createElement('canvas');
    gc.width = mw; gc.height = mh;
    var gctx = gc.getContext('2d', { willReadFrequently: true });
    var img = gctx.createImageData(mw, mh);
    var d = img.data;
    for (var i = 0; i < mw * mh; i++) {
      var v = Math.max(0, Math.min(1, mask[i])) * 255;
      d[i * 4] = v; d[i * 4 + 1] = v; d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
    }
    gctx.putImageData(img, 0, 0);

    var out = document.createElement('canvas');
    out.width = source.width; out.height = source.height;
    var octx = out.getContext('2d', { willReadFrequently: true });
    octx.fillStyle = '#000';
    octx.fillRect(0, 0, out.width, out.height);
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    if (tensorInfo.letterbox) {
      // 留边模式：mask 只取「内容区」（去掉补的边），等比铺回整幅原图
      var k = mw / tensorInfo.size;
      octx.drawImage(gc, tensorInfo.ox * k, tensorInfo.oy * k, tensorInfo.dw * k, tensorInfo.dh * k, 0, 0, out.width, out.height);
    } else {
      var s = tensorInfo.scale;
      // 旧「铺满 + 居中裁切」的反向映射：先画整幅，再按比例放大
      octx.drawImage(gc, 0, 0, mw, mh, tensorInfo.ox / s, tensorInfo.oy / s, tensorInfo.dw / s, tensorInfo.dh / s);
    }
    return out;
  }

  /**
   * 从 mask canvas 里找印章区域（连通域 + 面积过滤）
   *
   * 两代模型的 mask 形态不一样，所以先做"覆盖率图"再连通：
   *   - u2netp 给的是**实心盘面**（整枚章一块大斑）；
   *   - SealNet 给的是**笔画级细线**（外环、字、五角星各是一条线）。
   * 直接把细线连通会得到"每个字一块"，全被下面的宽高比/面积过滤掉 → 找章失败。
   * 所以先把 mask 缩到 1/160 的格子、算每格"有墨像素占比"，再膨胀 3 格把断开的环连成一片，
   * 最后取这些格子的外接框 —— 两种模型都能得到"一枚章一个框"。
   */
  /**
   * 框内"有色墨迹"占比：红章/蓝章饱和度明显，正文黑字几乎没有色差。
   * 模型只在印章上训过 alpha，但正文黑字仍会被点亮一点，靠这一步把假框筛掉。
   */
  function colorScore(sourceCanvas, box) {
    var sc = document.createElement('canvas');
    var sw = sourceCanvas.width, sh = sourceCanvas.height;
    var k = Math.min(1, 900 / Math.max(sw, sh));      // 小图直接算，大图先缩小
    sc.width = Math.max(1, Math.round(sw * k));
    sc.height = Math.max(1, Math.round(sh * k));
    var sctx = sc.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(sourceCanvas, 0, 0, sc.width, sc.height);
    var x0 = Math.max(0, Math.round(box.x * k)), y0 = Math.max(0, Math.round(box.y * k));
    var w = Math.min(sc.width - x0, Math.round(box.w * k)), h = Math.min(sc.height - y0, Math.round(box.h * k));
    if (w < 2 || h < 2) return 0;
    var d = sctx.getImageData(x0, y0, w, h).data;
    var hit = 0, tot = 0;
    for (var y = 0; y < h; y += 2) {
      for (var x = 0; x < w; x += 2) {
        var i = ((y * w) + x) * 4;
        var r = d[i], g = d[i + 1], b = d[i + 2];
        var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        tot++;
        if (mx > 45 && (mx - mn) / mx > 0.15) hit++;
      }
    }
    return tot ? hit / tot : 0;
  }

  function findRegions(maskCanvas, sourceCanvas) {
    var w = maskCanvas.width, h = maskCanvas.height;
    var ctx = maskCanvas.getContext('2d', { willReadFrequently: true });
    var data = ctx.getImageData(0, 0, w, h).data;
    var n = w * h;
    var bin = new Uint8Array(n), prob = new Float32Array(n);
    var ink = 0;
    for (var i = 0; i < n; i++) {
      var pr = data[i * 4] / 255;
      prob[i] = pr;
      if (pr > 0.39) { bin[i] = 1; ink++; }
    }
    if (!ink) return [];

    // ---- 覆盖率图（V2 双阈值 + 连通生长）----
    var f = Math.max(2, Math.round(Math.max(w, h) / 160));
    var cover, gw, gh, cells = f * f;
    if (window.SealRoi && window.SealRoi.coverFromProb) {
      // 高阈值核心 + 低阈值外围，只并入与核心连通的淡区（hysteresis），再膨胀 1 格连断环
      var cv = window.SealRoi.coverFromProb(prob, w, h, { f: f, hi: 0.55, lo: 0.22, tStrong: 0.10, tWeak: 0.02, grow: 1 });
      cover = cv.cover; gw = cv.gw; gh = cv.gh;
    } else {
      gw = Math.ceil(w / f); gh = Math.ceil(h / f);
      var cnt = new Float32Array(gw * gh);
      for (var ym = 0; ym < h; ym++) {
        var gym = (ym / f) | 0;
        for (var xm = 0; xm < w; xm++) { if (bin[ym * w + xm]) cnt[gym * gw + ((xm / f) | 0)] += 1; }
      }
      cover = new Uint8Array(gw * gh);
      for (var cm = 0; cm < cover.length; cm++) cover[cm] = cnt[cm] / cells >= 0.02 ? 1 : 0;
      for (var dm = 0; dm < 3; dm++) {
        var outm = new Uint8Array(cover);
        for (var ymm = 0; ymm < gh; ymm++) {
          for (var xmm = 0; xmm < gw; xmm++) {
            if (cover[ymm * gw + xmm]) continue;
            var hitm = 0;
            for (var dym = -1; dym <= 1 && !hitm; dym++) {
              for (var dxm = -1; dxm <= 1; dxm++) {
                var nym = ymm + dym, nxm = xmm + dxm;
                if (nym >= 0 && nym < gh && nxm >= 0 && nxm < gw && cover[nym * gw + nxm]) { hitm = 1; break; }
              }
            }
            if (hitm) outm[ymm * gw + xmm] = 1;
          }
        }
        cover = outm;
      }
    }

    var lab = window.ClassicSeal._internals.label(cover, gw, gh);
    var regions = [];
    var minArea = Math.max(6, ink * 0.004);
    for (var c = 1; c <= lab.count; c++) {
      var cellsIn = lab.areas[c];
      if (cellsIn * cells < minArea) continue;
      var b = lab.boxes[c];
      var x0 = b[0] * f, y0 = b[1] * f;
      var x1 = Math.min(w - 1, b[2] * f + f - 1), y1 = Math.min(h - 1, b[3] * f + f - 1);
      var bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      var ar = bw / bh;
      if (ar < 0.42 || ar > 2.35) continue;              // 印章基本是圆的/方的/长条
      regions.push({
        x: x0, y: y0, w: bw, h: bh,
        cx: (x0 + x1) / 2, cy: (y0 + y1) / 2,
        area: cellsIn * cells
      });
    }
    regions.sort(function (a, b) { return b.area - a.area; });
    // 去掉"套在别的区域里"的小块（星、单字会被当成独立区域）
    var keep = [];
    for (var i2 = 0; i2 < regions.length; i2++) {
      var r = regions[i2], nested = false;
      for (var j2 = 0; j2 < keep.length; j2++) {
        var big = keep[j2];
        var ix = Math.max(0, Math.min(r.x + r.w, big.x + big.w) - Math.max(r.x, big.x));
        var iy = Math.max(0, Math.min(r.y + r.h, big.y + big.h) - Math.max(r.y, big.y));
        if (ix * iy >= r.w * r.h * 0.8) { nested = true; break; }
      }
      if (!nested) keep.push(r);
    }
    // 有色墨筛：正文黑字被模型点亮的那几块没有饱和度，直接丢掉；
    // 钢印/灰色件整页都没色 → 全部低于阈值时退回原列表，不能一刀切空。
    if (sourceCanvas) {
      var colored = [];
      for (var i3 = 0; i3 < keep.length; i3++) {
        var cs = colorScore(sourceCanvas, keep[i3]);
        keep[i3].color = cs;
        if (cs >= 0.04) colored.push(keep[i3]);
      }
      if (colored.length) keep = colored;
    }

    // 单枚断环章护栏（与 roi.looksLikeOneSeal 共用判据，含角向环覆盖、支持椭圆）。
    // 若这些区域其实属于同一枚章，合并成一个区域返回；2×2 等中心是空的多章页不会被并。
    if (keep.length >= 3 && window.SealRoi && window.SealRoi.looksLikeOneSeal &&
        window.SealRoi.looksLikeOneSeal(keep)) {
      var ux0 = 1e9, uy0 = 1e9, ux1 = -1e9, uy1 = -1e9, k1;
      for (k1 = 0; k1 < keep.length; k1++) {
        var Rb = keep[k1];
        if (Rb.x < ux0) ux0 = Rb.x;
        if (Rb.y < uy0) uy0 = Rb.y;
        if (Rb.x + Rb.w > ux1) ux1 = Rb.x + Rb.w;
        if (Rb.y + Rb.h > uy1) uy1 = Rb.y + Rb.h;
      }
      var sumArea = 0;
      for (k1 = 0; k1 < keep.length; k1++) sumArea += keep[k1].area;
      keep = [{ x: ux0, y: uy0, w: ux1 - ux0, h: uy1 - uy0, cx: (ux0 + ux1) / 2, cy: (uy0 + uy1) / 2, area: sumArea }];
    }

    // V2 定位增强：为每个区域附极坐标环形覆盖/几何分/状态（accepted/uncertain）。
    // 只增信息，不改变命中与合并结果——供上层策略/UI 消费，避免静默误处理。
    if (window.SealRoi && window.SealRoi.ringCoverage) {
      for (var gi = 0; gi < keep.length; gi++) {
        var rc = window.SealRoi.ringCoverage(bin, w, h, keep[gi]);
        var arG = keep[gi].w / Math.max(1, keep[gi].h);
        var sqG = (arG >= 0.55 && arG <= 1.8) ? 1 : 0;
        keep[gi].radialCoverage = rc.ring;
        keep[gi].geometryScore = 0.7 * rc.ring + 0.3 * sqG;
        keep[gi].status = keep[gi].geometryScore >= 0.7 ? 'accepted' : 'uncertain';
      }
    }
    return keep.slice(0, 10);
  }

  /** 原始输出 → 0~1 概率（logit 过 sigmoid；已归一化的做自适应拉伸） */
  function normalizeOut(md, len, cfg) {
    var norm = new Float32Array(len);
    if (cfg.sigmoid) {
      for (var j0 = 0; j0 < len; j0++) norm[j0] = 1 / (1 + Math.exp(-md[j0]));
    } else {
      var mn = Infinity, mx = -Infinity;
      for (var i = 0; i < len; i++) { if (md[i] < mn) mn = md[i]; if (md[i] > mx) mx = md[i]; }
      for (var j = 0; j < len; j++) norm[j] = mx > mn ? (md[j] - mn) / (mx - mn) : 0;
    }
    return norm;
  }

  /** 单窗口推理：把 source 的 (tx,ty,WIN,WIN) 区域直接喂进去（不缩放），返回 WIN×WIN 概率 */
  function inferWindow(source, tx, ty, WIN, cfg, ort) {
    var cv = document.createElement('canvas');
    cv.width = WIN; cv.height = WIN;
    var cx = cv.getContext('2d', { willReadFrequently: true });
    cx.drawImage(source, tx, ty, WIN, WIN, 0, 0, WIN, WIN);
    var px = cx.getImageData(0, 0, WIN, WIN).data;
    var n = WIN * WIN;
    var t = new Float32Array(3 * n);
    var mean = cfg.mean, std = cfg.std;
    for (var i = 0; i < n; i++) {
      var p = i * 4;
      for (var c = 0; c < 3; c++) t[c * n + i] = (px[p + c] / 255 - mean[c]) / std[c];
    }
    var inputName = (state.session.inputNames && state.session.inputNames[0]) || 'input_1';
    var input = new ort.Tensor('float32', t, [1, 3, WIN, WIN]);
    var feed = {}; feed[inputName] = input;
    return state.session.run(feed).then(function (out) {
      var name = state.session.outputNames[0];
      var tensor = out[name];
      var md = tensor.data, dims = tensor.dims;
      var mw = dims[dims.length - 1], mh = dims[dims.length - 2];
      var norm = normalizeOut(md, md.length, cfg);
      if (mw === WIN && mh === WIN) return norm;
      // 输出不是方形：先缩到 WIN×WIN
      var g = document.createElement('canvas'); g.width = mw; g.height = mh;
      var gc = g.getContext('2d', { willReadFrequently: true });
      var im = gc.createImageData(mw, mh);
      for (var q = 0; q < mw * mh; q++) { var v = Math.max(0, Math.min(1, norm[q])) * 255; im.data[q * 4] = v; im.data[q * 4 + 1] = v; im.data[q * 4 + 2] = v; im.data[q * 4 + 3] = 255; }
      gc.putImageData(im, 0, 0);
      var g2 = document.createElement('canvas'); g2.width = WIN; g2.height = WIN;
      var g2c = g2.getContext('2d', { willReadFrequently: true }); g2c.imageSmoothingQuality = 'high';
      g2c.drawImage(g, 0, 0, mw, mh, 0, 0, WIN, WIN);
      var d2 = g2c.getImageData(0, 0, WIN, WIN).data;
      var nn = new Float32Array(WIN * WIN);
      for (var r = 0; r < nn.length; r++) nn[r] = d2[r * 4] / 255;
      return nn;
    });
  }

  /**
   * 滑窗推理（窗口=模型输入边长，stride=半窗）：
   * 整图缩略输入时，正文段落、日期会被当候选（见 README 8.4），多章页还会丢章；
   * 逐窗推理每个窗口只装一小块，响应更准。各窗 mask 逐像素取最大值拼回整幅。
   * 原始尺度窗口数会随整页尺寸平方增长（1800px 页 100+ 窗、几十秒），
   * 故当窗口数超过 CAP 时把整图等比缩小到 CAP 附近，再映射回整图坐标——仍远优于整图缩略。
   */
  function segmentSliding(source, cfg, t0) {
    var ort = state.ort;
    var WIN = cfg.size, stride = WIN >> 1;
    var W = source.width, H = source.height;
    var CAP = 40;
    function gridN(w, h) {
      var nx = w <= WIN ? 1 : Math.ceil((w - WIN) / stride) + 1;
      var ny = h <= WIN ? 1 : Math.ceil((h - WIN) / stride) + 1;
      return nx * ny;
    }
    var ws = 1;
    var native = gridN(W, H);
    if (native > CAP) ws = Math.sqrt(CAP / native);
    var SW = Math.max(1, Math.round(W * ws)), SH = Math.max(1, Math.round(H * ws));
    var src = source;
    if (ws < 1) {
      var sc = document.createElement('canvas'); sc.width = SW; sc.height = SH;
      var sctx = sc.getContext('2d', { willReadFrequently: true }); sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(source, 0, 0, SW, SH);
      src = sc;
    }
    var xs = [], ys = [], x;
    if (SW <= WIN) xs = [0]; else { for (x = 0; x <= SW - WIN; x += stride) xs.push(x); if (xs[xs.length - 1] !== SW - WIN) xs.push(SW - WIN); }
    if (SH <= WIN) ys = [0]; else { for (x = 0; x <= SH - WIN; x += stride) ys.push(x); if (ys[ys.length - 1] !== SH - WIN) ys.push(SH - WIN); }
    var maskCanvas = document.createElement('canvas');
    maskCanvas.width = SW; maskCanvas.height = SH;
    var mctx = maskCanvas.getContext('2d', { willReadFrequently: true });
    mctx.fillStyle = '#000'; mctx.fillRect(0, 0, SW, SH);
    var jobs = [];
    ys.forEach(function (ty) { xs.forEach(function (tx) { jobs.push([tx, ty]); }); });
    var g = document.createElement('canvas'); g.width = WIN; g.height = WIN;
    var gc = g.getContext('2d', { willReadFrequently: true });
    return jobs.reduce(function (p, j) {
      return p.then(function () {
        return inferWindow(src, j[0], j[1], WIN, cfg, ort).then(function (norm) {
          var im = gc.createImageData(WIN, WIN);
          for (var i = 0; i < WIN * WIN; i++) { var v = Math.max(0, Math.min(1, norm[i])) * 255; im.data[i * 4] = v; im.data[i * 4 + 1] = v; im.data[i * 4 + 2] = v; im.data[i * 4 + 3] = 255; }
          gc.putImageData(im, 0, 0);
          mctx.globalCompositeOperation = 'lighten';   // 逐像素取最大值
          mctx.drawImage(g, j[0], j[1]);
          mctx.globalCompositeOperation = 'source-over';
        });
      });
    }, Promise.resolve()).then(function () {
      var regions = findRegions(maskCanvas, src);
      if (ws < 1) {   // 区域坐标映射回整图
        var inv = 1 / ws, inv2 = inv * inv;
        regions.forEach(function (r) {
          r.x *= inv; r.y *= inv; r.w *= inv; r.h *= inv; r.cx *= inv; r.cy *= inv; r.area *= inv2;
        });
      }
      return { maskCanvas: maskCanvas, regions: regions, ms: Math.round(performance.now() - t0), dims: 'slide' + xs.length + 'x' + ys.length };
    });
  }

  /**
   * 跑一次分割：入参是 HTMLCanvasElement / HTMLImageElement / ImageBitmap
   * opts.slide=true 走逐窗滑窗定位（多章页更准，慢），否则走整图缩略。
   * 返回 { maskCanvas, regions, ms, dims }
   */
  function segment(source, opts) {
    if (!state.session) return Promise.reject(new Error('模型未加载'));
    var cfg = state.cfg;
    var ort = state.ort;
    var t0 = performance.now();
    if (opts && opts.slide) {
      return segmentSliding(source, cfg, t0);
    }
    var info = buildTensor(source, cfg.size, cfg.mean, cfg.std);
    var input = new ort.Tensor('float32', info.data, [1, 3, cfg.size, cfg.size]);
    var inputName = (state.session.inputNames && state.session.inputNames[0]) || 'input_1';
    var feed = {};
    feed[inputName] = input;
    return state.session.run(feed).then(function (out) {
      var name = state.session.outputNames[0];
      var tensor = out[name];
      var md = tensor.data, len = md.length;
      var dims = tensor.dims;
      var mw = dims[dims.length - 1], mh = dims[dims.length - 2];
      var norm = normalizeOut(md, len, cfg);
      var maskCanvas = maskToCanvas(norm, mw, mh, source, info);
      var regions = findRegions(maskCanvas, source);
      return {
        maskCanvas: maskCanvas,
        regions: regions,
        ms: Math.round(performance.now() - t0),
        dims: dims.join('x')
      };
    });
  }

  window.SealAI = {
    loadModel: loadModel,
    loadManifest: loadManifest,
    list: list,
    active: function () { return MANIFEST.active; },
    segment: segment,
    status: function () {
      return { ready: !!state.session, name: state.name, loading: state.loading, size: state.cfg ? state.cfg.size : 0 };
    }
  };
})();



