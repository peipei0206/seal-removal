/*!
 * seal-ai · 页面摆正估计（纯函数，Node / 浏览器通用）
 *
 * 从"彩色之外的黑灰文字像素"估整页倾斜角。印章本身（红/蓝）与彩色排字先被剔除，
 * 所以弧形章字、五角星不会把角度带偏；页上没有足够正文时 n 会很小，调用方据此跳过。
 *
 *   SealSkew.estimate(imgData, opts) -> { angle: 度, conf, n }
 *     opts.maxSide  估计前先缩到这个长边（默认 900，纯 JS 双线性）
 *     opts.range    搜索范围 ±度（默认 15）
 *     opts.coarse/fine  粗扫 / 精修步长（默认 1.0 / 0.1）
 *
 * 注意：像素必须逐点参与投影，跳点采样（step>1）会与文字笔画形成周期混叠，
 * 8° 的斜页会被判成 0°——这是踩过的坑，别再改回抽点。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SealSkew = factory();
})(typeof self !== 'undefined' ? self : this, function () {

  /** 双线性缩小到长边 maxSide 以内（小于就直接返回原图） */
  function shrink(imgData, maxSide) {
    var w0 = imgData.width, h0 = imgData.height;
    var k = Math.min(1, maxSide / Math.max(w0, h0));
    if (k >= 0.999) return imgData;
    var w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
    var src = imgData.data, out = new Uint8ClampedArray(w * h * 4);
    for (var y = 0; y < h; y++) {
      var sy = (y + 0.5) / k - 0.5, y0 = Math.max(0, Math.min(h0 - 1, Math.floor(sy)), 0);
      var fy = Math.min(1, Math.max(0, sy - y0));
      var y1 = Math.min(h0 - 1, y0 + 1);
      for (var x = 0; x < w; x++) {
        var sx = (x + 0.5) / k - 0.5, x0 = Math.max(0, Math.min(w0 - 1, Math.floor(sx)));
        var fx = Math.min(1, Math.max(0, sx - x0));
        var x1 = Math.min(w0 - 1, x0 + 1);
        var q = (y * w + x) * 4;
        var p00 = (y0 * w0 + x0) * 4, p10 = (y0 * w0 + x1) * 4, p01 = (y1 * w0 + x0) * 4, p11 = (y1 * w0 + x1) * 4;
        for (var c = 0; c < 3; c++) {
          out[q + c] = (src[p00 + c] * (1 - fx) + src[p10 + c] * fx) * (1 - fy) +
                       (src[p01 + c] * (1 - fx) + src[p11 + c] * fx) * fy;
        }
        out[q + 3] = 255;
      }
    }
    return { width: w, height: h, data: out };
  }

  function collect(img) {
    var w = img.width, h = img.height, d = img.data, n = w * h;
    // 纸色：亮度直方图里"最亮的 35%"的下沿
    var hist = new Float32Array(257), i, p = 0;
    for (i = 0; i < n; i += 3, p += 12) {
      hist[Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2])]++;
    }
    var sum = 0, cnt = 0;
    for (i = 0; i <= 256; i++) cnt += hist[i];
    var paper = 230;
    for (i = 256; i >= 0; i--) { sum += hist[i]; if (sum > cnt * 0.35) { paper = i; break; } }
    var darkGate = Math.min(paper - 45, 205);   // 比纸暗 45 以上；纸本身就暗时用绝对上限
    // 彩色印油的模糊边缘会退化成"低饱和灰"，正好沿弧形章字排布，会把角度估歪
    // （实测 报关/检验合格/归档 这类含大量红字的章图被估成 -8°）。先把彩色墨迹占的格子标出来跳过。
    var CELL = 12, gw = Math.ceil(w / CELL), gh = Math.ceil(h / CELL);
    var inkCell = new Uint8Array(gw * gh), i2, p2 = 0;
    for (i2 = 0; i2 < n; i2++, p2 += 4) {
      var rr = d[p2], gg = d[p2 + 1], bb = d[p2 + 2];
      var mx2 = rr > gg ? (rr > bb ? rr : bb) : (gg > bb ? gg : bb);
      var mn2 = rr < gg ? (rr < bb ? rr : bb) : (gg < bb ? gg : bb);
      if (mx2 - mn2 > 60) {
        inkCell[Math.min(gh - 1, Math.floor((i2 / w) / CELL)) * gw + Math.min(gw - 1, Math.floor((i2 % w) / CELL))] = 1;
      }
    }
    var xs = [], ys = [];
    p = 0;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++, p += 4) {
        var r = d[p], g = d[p + 1], b = d[p + 2];
        var L = 0.299 * r + 0.587 * g + 0.114 * b;
        if (L > darkGate || L < 24) continue;
        var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        if (mx - mn > 55) continue;             // 印油、彩色标题不要
        if (inkCell[Math.min(gh - 1, Math.floor(y / CELL)) * gw + Math.min(gw - 1, Math.floor(x / CELL))]) continue;
        xs.push(x); ys.push(y);
      }
    }
    return { xs: xs, ys: ys, paper: paper };
  }

  /** 投影到"水平行"上的聚集度（越大越像横排文字） */
  function rowBins(pts, angleDeg, w, h, bin) {
    var a = angleDeg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    var n = pts.xs.length;
    var off = w, B = bin || 1;
    var bins = new Int32Array(Math.ceil((h + 2 * off + 2) / B));
    for (var i = 0; i < n; i++) {
      var y = -pts.xs[i] * s + pts.ys[i] * c + off;
      var bi = (y / B) | 0;
      if (bi < 0) bi = 0; else if (bi >= bins.length) bi = bins.length - 1;
      bins[bi]++;
    }
    return bins;
  }

  function score(pts, angleDeg, w, h, bin) {
    var bins = rowBins(pts, angleDeg, w, h, bin);
    var acc2 = 0;
    for (var j = 0; j < bins.length; j++) acc2 += bins[j] * bins[j];
    return acc2 / (pts.xs.length || 1);
  }

  function estimate(imgData, opts) {
    opts = opts || {};
    var img = shrink(imgData, opts.maxSide || 900);
    var w = img.width, h = img.height;
    var pts = collect(img);
    var n = pts.xs.length;
    if (n < 400) return { angle: 0, conf: 0, n: n, ok: false };
    var range = opts.range || 15;
    var coarse = opts.coarse || 1.0;
    var fine = opts.fine || 0.1;
    var bin = opts.bin || 2;
    var base = score(pts, 0, w, h, bin);
    var best = 0, bestS = base;
    var a, sc;
    for (a = -range; a <= range + 1e-9; a += coarse) {
      if (Math.abs(a) < 1e-9) continue;
      sc = score(pts, a, w, h, bin);
      if (sc > bestS) { bestS = sc; best = a; }
    }
    for (var b2 = best - coarse; b2 <= best + coarse + 1e-9; b2 += fine) {
      sc = score(pts, b2, w, h, bin);
      if (sc > bestS) { bestS = sc; best = b2; }
    }
    var edge = (score(pts, -range, w, h, bin) + score(pts, range, w, h, bin) + base) / 3;
    var conf = edge > 0 ? bestS / edge : 0;
    // 有多少条"实心文字行"：整页正文几十行，只有几个黑字/表格线的图只有两三行
    var bins = rowBins(pts, best, w, h, bin);
    var rowMin = Math.max(3, Math.floor(n * 0.004));
    var rows = 0;
    for (var k = 0; k < bins.length; k++) if (bins[k] >= rowMin) rows++;
    // 横向铺开程度：正文几乎横贯整页；一枚章里的黑字只占中间一小段
    var xmin = 1e9, xmax = -1e9;
    for (var q = 0; q < n; q++) { if (pts.xs[q] < xmin) xmin = pts.xs[q]; if (pts.xs[q] > xmax) xmax = pts.xs[q]; }
    var span = (xmax - xmin) / w;
    var ok = n >= 1200 && conf >= 2.0 && Math.abs(best) <= range - 0.5 && rows >= 8 && span >= 0.5;
    return { angle: +best.toFixed(2), conf: +conf.toFixed(2), n: n, rows: rows, span: +span.toFixed(2), ok: ok };
  }

  /**
   * 面向"整页"的保守版：先整页估，再把左右两半各自估一遍，
   * 三者的角度必须彼此接近才认可（文字不够、或者只是一枚章加几行字的图，
   * 左右两半会给出互不相合的角度，这时宁可不转）。
   */
  function estimatePage(imgData, opts) {
    opts = opts || {};
    var img = shrink(imgData, opts.maxSide || 900);
    var w = img.width, h = img.height, d = img.data;
    var full = estimate(img, opts);
    if (!full.ok) return { angle: 0, conf: full.conf, n: full.n, ok: false, why: 'few' };

    function half(x0, x1) {
      var hw = x1 - x0, out = new Uint8ClampedArray(hw * h * 4);
      for (var y = 0; y < h; y++) {
        var s = (y * w + x0) * 4;
        out.set(d.subarray(s, s + hw * 4), y * hw * 4);
      }
      return { width: hw, height: h, data: out };
    }
    var L = estimate(half(0, Math.floor(w / 2)), opts);
    var R = estimate(half(Math.floor(w / 2), w), opts);
    var tol = opts.tol || 0.8;
    var okLR = L.ok && R.ok && Math.abs(L.angle - R.angle) <= tol;
    var okF = Math.abs(L.angle - full.angle) <= tol && Math.abs(R.angle - full.angle) <= tol;
    if (!okLR || !okF) {
      return { angle: 0, conf: full.conf, n: full.n, ok: false, why: 'disagree', L: L.angle, R: R.angle };
    }
    return { angle: full.angle, conf: full.conf, n: full.n, ok: true, L: L.angle, R: R.angle };
  }

  return { estimate: estimate, estimatePage: estimatePage, shrink: shrink };
});
