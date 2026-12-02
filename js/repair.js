/**
 * repair.js —— 同章样章修复（配准 + 缺口补全）
 *
 * 场景：同一枚章有一张清晰样章、一张破损/残缺的目标图。
 *   把样章按 圆心 + 半径 + 旋转角 对齐到目标坐标系，只在"目标缺墨、样章有墨"
 *   且贴着目标已有笔迹的地方补上样章的字迹，染成目标印色，不凭空加整块内容。
 *
 * 纯函数（Node / 浏览器通用），不依赖 Canvas。
 *   ref / tgt 结构: { width, height, data(Uint8ClampedArray RGBA), alpha(Uint8ClampedArray 0-255), geom? }
 *   geom = { cx, cy, r }；缺省时用 alpha 外接框兜底估计。
 *
 * 入口:
 *   SealRepair.repair(ref, tgt, opts) -> {
 *     ok, angle, scale, dx, dy, alpha, rgba, gapAlpha, added, total,
 *     rotScore, refGeom, tgtGeom, reason
 *   }
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SealRepair = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var NB = 360;                 // 角能量分箱数
  var D2R = Math.PI / 180;

  /** 双线性采样单通道浮点图 */
  function bilinear(f, w, h, x, y) {
    if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return 0;
    var x0 = x | 0, y0 = y | 0;
    var x1 = x0 + 1 < w ? x0 + 1 : w - 1, y1 = y0 + 1 < h ? y0 + 1 : h - 1;
    var fx = x - x0, fy = y - y0;
    var a = f[y0 * w + x0], b = f[y0 * w + x1], c = f[y1 * w + x0], d = f[y1 * w + x1];
    return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
  }

  function bilinearChannel(data, w, h, x, y, c) {
    if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return 0;
    var x0 = x | 0, y0 = y | 0;
    var x1 = x0 + 1 < w ? x0 + 1 : w - 1, y1 = y0 + 1 < h ? y0 + 1 : h - 1;
    var fx = x - x0, fy = y - y0;
    var p00 = (y0 * w + x0) * 4 + c, p10 = (y0 * w + x1) * 4 + c;
    var p01 = (y1 * w + x0) * 4 + c, p11 = (y1 * w + x1) * 4 + c;
    return data[p00] * (1 - fx) * (1 - fy) + data[p10] * fx * (1 - fy) +
           data[p01] * (1 - fx) * fy + data[p11] * fx * fy;
  }

  /** 从 alpha(0-255) 用外接框估圆章几何（无经典算法几何时的兜底） */
  function fitGeometry(alpha, w, h) {
    var minx = w, maxx = -1, miny = h, maxy = -1, i;
    for (i = 0; i < w * h; i++) {
      if (alpha[i] > 40) {
        var x = i % w, y = (i - x) / w;
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
      }
    }
    if (maxx < 0) return null;
    return {
      cx: (minx + maxx) / 2,
      cy: (miny + maxy) / 2,
      r: Math.min(maxx - minx + 1, maxy - miny + 1) / 2
    };
  }

  /**
   * 极坐标"角能量"：环上文字/星的角向分布（半径带 [0.42r, 1.03r]）。
   * 外圆环各角度均匀只贡献常底；文字/星形成本征峰，用来定旋转。
   */
  function angularEnergy(alpha, w, h, cx, cy, r) {
    var acc = new Float64Array(NB);
    var r0 = r * 0.42, r1 = r * 1.03;
    for (var y = 0; y < h; y++) {
      var dy = y - cy;
      for (var x = 0; x < w; x++) {
        var v = alpha[y * w + x];
        if (v <= 20) continue;
        var dx = x - cx;
        var d = Math.sqrt(dx * dx + dy * dy);
        if (d < r0 || d > r1) continue;
        var a = Math.atan2(dy, dx);
        if (a < 0) a += Math.PI * 2;
        var b = (a / (Math.PI * 2) * NB) | 0;
        if (b >= NB) b = NB - 1;
        acc[b] += v;
      }
    }
    return acc;
  }

  /** 去均值，抑制外环均匀底对互相关的干扰 */
  function detrend(a) {
    var n = a.length, mu = 0, i;
    for (i = 0; i < n; i++) mu += a[i];
    mu /= n;
    var o = new Float64Array(n);
    for (i = 0; i < n; i++) o[i] = a[i] - mu;
    return o;
  }

  /**
   * 互相关求旋转角(度)：返回 δ，使"把 ref 旋转 +δ 后与 tgt 对齐"。
   * aTgt[i] ≈ aRef[i-δ] → score(s)=Σ aRef[i]*aTgt[i+s] 在 s=δ 取最大。
   */
  function estimateRotation(aRef, aTgt) {
    var r = detrend(aRef), t = detrend(aTgt);
    var best = 0, bestS = -Infinity;
    for (var s = 0; s < NB; s++) {
      var sc = 0;
      for (var i = 0; i < NB; i++) sc += r[i] * t[(i + s) % NB];
      if (sc > bestS) { bestS = sc; best = s; }
    }
    return { deg: best * 360 / NB, score: bestS };
  }

  /** 主入口，见文件头 */
  function repair(ref, tgt, opts) {
    opts = opts || {};
    var w = tgt.width, h = tgt.height, n = w * h;
    var rw = ref.width, rh = ref.height;
    var refAlpha = ref.alpha, tgtAlpha = tgt.alpha;
    var tgtData = tgt.data;

    var rg = opts.refGeom || fitGeometry(refAlpha, rw, rh);
    var tg = opts.tgtGeom || fitGeometry(tgtAlpha, w, h);
    if (!rg || !tg || rg.r < 8 || tg.r < 8) {
      return { ok: false, reason: '几何估计失败（没找到圆章）' };
    }

    var loThr = opts.loThr === undefined ? 40 : opts.loThr;
    var hiThr = opts.hiThr === undefined ? 110 : opts.hiThr;

    // 1) 旋转配准
    var aRef = angularEnergy(refAlpha, rw, rh, rg.cx, rg.cy, rg.r);
    var aTgt = angularEnergy(tgtAlpha, w, h, tg.cx, tg.cy, tg.r);
    var rot = estimateRotation(aRef, aTgt);

    // 2) 相似变换 ref -> tgt: p_tgt = c_t + scale*R(δ)*(p_ref - c_r)
    var scale = tg.r / rg.r;
    var deg = rot.deg, ca = Math.cos(deg * D2R), sa = Math.sin(deg * D2R);
    var invS = 1 / scale;

    // 3) 样章 alpha / 颜色 重采样到目标坐标（反变换 tgt -> ref）
    var warped = new Float32Array(n);
    var wr = new Float32Array(n), wg = new Float32Array(n), wb = new Float32Array(n);
    var refData = ref.data;
    var hasRefColor = !!refData && refData.length === rw * rh * 4;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var px = x - tg.cx, py = y - tg.cy;
        var rx = (ca * px + sa * py) * invS + rg.cx;
        var ry = (-sa * px + ca * py) * invS + rg.cy;
        var idx = y * w + x;
        var av = bilinear(refAlpha, rw, rh, rx, ry);
        warped[idx] = av;
        if (hasRefColor && av > 8) {
          wr[idx] = bilinearChannel(refData, rw, rh, rx, ry, 0);
          wg[idx] = bilinearChannel(refData, rw, rh, rx, ry, 1);
          wb[idx] = bilinearChannel(refData, rw, rh, rx, ry, 2);
        }
      }
    }

    // 4) 缺口：样章有墨 & 目标无墨
    var gap = new Uint8Array(n);
    for (var i2 = 0; i2 < n; i2++) {
      if (tgtAlpha[i2] < loThr && warped[i2] >= hiThr) gap[i2] = 1;
    }

    // 5) 结构过滤：只保留"贴近目标已有墨迹"的缺口（补断口/残笔，不凭空加整块内容）
    var win = opts.neighborWin || Math.max(4, Math.round(tg.r * 0.12));
    filterNearInk(gap, tgtAlpha, w, h, win, loThr, opts.strict !== false);

    // 6) 合并
    var outAlpha = new Uint8ClampedArray(n);
    var outRgba = new Uint8ClampedArray(n * 4);
    var avg = avgInkColor(tgtData, tgtAlpha, n);
    var added = 0;
    for (var i3 = 0; i3 < n; i3++) {
      var tA = tgtAlpha[i3], o = i3 * 4;
      if (gap[i3]) {
        var na = warped[i3];
        if (na < tA) na = tA;
        outAlpha[i3] = Math.round(na);
        if (hasRefColor && warped[i3] > 8 && (wr[i3] + wg[i3] + wb[i3]) > 0) {
          outRgba[o] = wr[i3]; outRgba[o + 1] = wg[i3]; outRgba[o + 2] = wb[i3];
        } else {
          outRgba[o] = avg[0]; outRgba[o + 1] = avg[1]; outRgba[o + 2] = avg[2];
        }
        outRgba[o + 3] = outAlpha[i3];
        added++;
      } else {
        outAlpha[i3] = tA;
        outRgba[o] = tgtData[o]; outRgba[o + 1] = tgtData[o + 1];
        outRgba[o + 2] = tgtData[o + 2]; outRgba[o + 3] = tgtData[o + 3];
      }
    }

    return {
      ok: true,
      angle: deg, scale: scale,
      dx: tg.cx - rg.cx, dy: tg.cy - rg.cy,
      alpha: outAlpha, rgba: outRgba,
      gapAlpha: gap, warped: warped,
      added: added, total: n, rotScore: rot.score,
      refGeom: rg, tgtGeom: tg,
      reason: '对齐 Δ' + deg.toFixed(1) + '° · 缩放 ' + scale.toFixed(3) + ' · 补 ' + added + ' px'
    };
  }

  /** 保留 win 邻域内存在目标墨迹(alpha>=lo)的缺口像素；strict=false 则全留 */
  function filterNearInk(gap, tgtAlpha, w, h, win, lo, strict) {
    if (!strict) return;
    var ink = new Uint8Array(w * h), i;
    for (i = 0; i < w * h; i++) ink[i] = tgtAlpha[i] >= lo ? 1 : 0;
    var dil = dilate(ink, w, h, win);
    for (i = 0; i < w * h; i++) if (gap[i] && !dil[i]) gap[i] = 0;
  }

  /** 二值膨胀（方形结构元，半径 r），分离式行列扫描 */
  function dilate(bin, w, h, r) {
    var tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    var x, y, k;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        var v = 0;
        for (k = -r; k <= r; k++) { var xx = x + k; if (xx >= 0 && xx < w && bin[y * w + xx]) { v = 1; break; } }
        tmp[y * w + x] = v;
      }
    }
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        var v2 = 0;
        for (k = -r; k <= r; k++) { var yy = y + k; if (yy >= 0 && yy < h && tmp[yy * w + x]) { v2 = 1; break; } }
        out[y * w + x] = v2;
      }
    }
    return out;
  }

  /** 目标图"有墨像素"平均 RGB */
  function avgInkColor(data, alpha, n) {
    var r = 0, g = 0, b = 0, c = 0, i;
    for (i = 0; i < n; i++) {
      if (alpha[i] > 100) { var o = i * 4; r += data[o]; g += data[o + 1]; b += data[o + 2]; c++; }
    }
    if (!c) return [200, 30, 40];
    return [r / c, g / c, b / c];
  }

  return {
    repair: repair,
    fitGeometry: fitGeometry,
    angularEnergy: angularEnergy,
    estimateRotation: estimateRotation,
    dilate: dilate
  };
});
