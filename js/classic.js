/**
 * classic.js —— 经典（零模型）印章提取核心
 *
 * 思路：
 *   1) 分块估出"纸色"亮度，逐像素算"比纸暗多少"（阴影、偏色、渐变一起消掉）
 *   2) 用"红/蓝色门控"确保判为墨迹的像素确实是印油，黑字/灰字/黄纸自动归零
 *   3) 淡墨 → 半透明，浓墨 → 不透明，天然成比例；再用软阈值给亚像素边缘
 *   4) 形态学补断线 + 连通域去杂点 + 小洞填充
 *   5) 可选印色归一化：把褪色老章拉回标准红
 *
 * 纯函数，不依赖 DOM，可直接在 Node 里跑单测。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ClassicSeal = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULTS = {
    colorMode: 'auto',     // auto | red | blue
    sensitivity: 55,       // 0-100 越小越保守（少留纸雾），越大越吃淡墨
    softness: 45,          // 0-100 边缘过渡宽度
    strength: 50,          // 0-100 淡墨提实（把半透明淡笔画拉实）
    crisp: 40,             // 0-100 边缘收锋（砍掉外沿糊边，笔画不虚胖）
    bridge: 30,            // 0-100 断线桥接（只补笔画断口，不撑外轮廓）
    despeckle: 45,         // 0-100 去杂点强度
    colorize: 45,          // 0-100 印色归一化
    sealColor: '#cf0f1c',  // 归一化目标色
    fillHoles: true,
    repair: true,          // 残章修复：点状/断续印泥自动判出来后，降阈值 + 闭运算把墨点连成笔画
    hiRes: true,           // 2 倍超采样：轮廓更圆滑、边缘更柔（超大图自动退回 1 倍）
    softEdge: true,        // 超采样下补一道轻模糊，消掉像素台阶
    // 标准透明章（对齐 WPS / 电子章素材观感）：内部实心、1px 抗锯齿边、印色平涂。
    // 关掉时保持原有的"保留印泥/质感"路线（内部保留浓淡与纸纹）。
    flatInk: false,
    flatLo: 0.42,          // 平涂时的下阈值（按 alpha 计）
    flatHi: 0.74,          // 上阈值：之上直接 100% 不透明
    smallTextConnect: false, // 只对小字/编号块做 1px 闭运算，把点状笔画连成线
    blobReject: false,     // 剔除章内大块实心污渍（指纹、印泥团）
    // 红专一度门槛（仅红章生效，默认 0=关闭）：用 (红通道-蓝通道) 区分"鲜红印墨"与"中灰阴影/污渍"。
    // 红墨 red-blue 通常 80~150，灰阴影/白高光 red-blue 只有 20~45（R≈B）。设 satLo=50、satHi=80
    // 可把拍照图的灰色阴影压掉而不误伤淡章（淡红墨 red-blue≈82）。蓝章不启用。
    satLo: 0,
    satHi: 0,
    // 智能补环（结构感知 + 章内取色）：把断掉的圆/椭圆环按左右几何与实时印色插值补回。
    // 默认关；只在认得出是"环"（有效弧>55%）且缺口不大（单段<80°）时才补，方章/异形自动跳过。
    smartRing: false,
    // 智能补星：公章中心五角星缺角/白缝，按标准正立五角星多边形补实心 + 星内印色。
    // 默认关；只在"确认为标准星（cover>0.72）且有缺口"时补，旋转/异形星自动跳过。
    smartStar: false,
    // 智能补字：文字带内沿切向补 ≤0.5° 的极细断笔（接断不连字、不重绘），印色取文字带实时色。
    smartText: false,
    finalClean: true,      // 输出前再清一次孤立小碎点（配合 flatInk）
    lowCut: 0,             // 低 alpha 截止：裁掉纸雾/淡噪（保留印泥档用）
    // 忠实去底：不做红/蓝门控，按"离纸白多远"（取 R/G/B 最小通道）定 alpha，
    // 并保留原始像素颜色。用于源图已经够清楚、只想 1:1 去掉纸底的场景——
    // 红门控会把深色/黑色编号当"压在章上的黑字"削淡，这条路不会。
    faithful: false,
    faithT0: 200,          // 纸白最小通道参考值（≥此值判为透明）
    faithT1: 80,           // 墨最深处（≤此值判为全不透明）
    faithFloor: 0.20       // 低于此 alpha 的淡雾直接清零，消掉纸纹灰雾
  };

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  function smoothstep(a, b, x) {
    if (b <= a) return x >= b ? 1 : 0;
    var t = (x - a) / (b - a);
    t = clamp(t, 0, 1);
    return t * t * (3 - 2 * t);
  }

  function hexToRgb(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return [207, 15, 28];
    var v = parseInt(m[1], 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }

  /**
   * 从印章里提取"较浓的印色"：只统计不透明度高的实墨像素，并按色相过滤
   * （红章看 r−b、蓝章看 b−r，把压正文的黑字、阴影灰、金属反光排除掉），
   * 再做不透明度加权平均。比固定 #cf0f1c 更贴合这张章的真实印色
   * （深红/鲜红/偏暗各不相同）。取不到（墨太少或无饱和色）时返回 null，由调用方回退。
   */
  function pickSealColor(data, alpha, w, h, prefer) {
    var n = w * h, i, sw = 0, sr = 0, sg = 0, sb = 0, cnt = 0;
    var blue = prefer === 'blue';
    for (i = 0; i < n; i++) {
      var a = alpha[i];
      if (a < 0.75) continue;                     // 只看浓墨
      var p4 = i * 4, r = data[p4], g = data[p4 + 1], b = data[p4 + 2];
      var sat = blue ? (b - r) : (r - b);
      if (sat < 15) continue;                     // 没有颜色倾向（灰/黑）的排除
      sw += a; sr += r * a; sg += g * a; sb += b * a; cnt++;
    }
    if (cnt < 80 || sw <= 0) return null;
    return [Math.round(sr / sw), Math.round(sg / sw), Math.round(sb / sw)];
  }

  /**
   * 提实 + 统一纯色：把"有印但不透明"的像素按墨量拉满（纯纸不提，故数字 0 的空心/字间空白仍在），
   * 并统一成印色，得到"实心、涂得均匀"的章。轮廓不变（不是重绘）。保真系和强平涂档共用。
   * plo/phi：直接把 [plo,phi] 的 alpha 用 smoothstep 推到 1；0.25 以上一律上印色。
   */
  function applyFaithPush(alphaF, rgba, w, h, seal, plo, phi, tint, strength) {
    var n = w * h, i;
    if (plo === undefined) plo = 0.10;
    if (phi === undefined) phi = 0.45;
    if (phi <= plo) phi = plo + 0.01;
    var tt = tint === undefined ? 1 : tint;   // 1=涂成纯印色（均匀）；0=不动色（保留原章浓淡）；中间=按比例混
    if (tt < 0) tt = 0; if (tt > 1) tt = 1;
    var st = strength === undefined ? 1 : strength;  // 提实强度：1=推到实心（默认）；0=不提实；中间按比例
    if (st <= 0) return;
    if (st > 1) st = 1;
    for (i = 0; i < n; i++) {
      var fx = alphaF[i];
      if (fx > plo) {
        var ft = (fx - plo) / (phi - plo);
        if (ft > 1) ft = 1;
        ft = ft * ft * (3 - 2 * ft);
        ft = fx + (ft - fx) * st;               // 在"原值"和"推满"之间按强度取，st 小则保留更多原来的半透明字缘
        if (ft > fx) { fx = ft; alphaF[i] = fx; }
      }
      if (fx > 0.25) {
        var q = i * 4;
        if (tt >= 1) {
          rgba[q] = seal[0]; rgba[q + 1] = seal[1]; rgba[q + 2] = seal[2];
        } else {
          rgba[q] = Math.round(rgba[q] * (1 - tt) + seal[0] * tt);
          rgba[q + 1] = Math.round(rgba[q + 1] * (1 - tt) + seal[1] * tt);
          rgba[q + 2] = Math.round(rgba[q + 2] * (1 - tt) + seal[2] * tt);
        }
      }
    }
  }

  /** 取 sum(hist[0..i]) 首次达到 q 的位置 */
  function histPercentile(hist, total, q) {
    var target = total * q, acc = 0;
    for (var i = 0; i < hist.length; i++) {
      acc += hist[i];
      if (acc >= target) return i;
    }
    return hist.length - 1;
  }

  /* ---------------- 1. 逐像素基底量 ---------------- */

  function buildChannels(imgData) {
    var w = imgData.width, h = imgData.height, data = imgData.data, n = w * h;
    var L = new Float32Array(n);
    var red = new Float32Array(n);
    var blue = new Float32Array(n);
    var p = 0;
    for (var i = 0; i < n; i++, p += 4) {
      var r = data[p], g = data[p + 1], b = data[p + 2];
      L[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      var mxGB = g > b ? g : b;
      var s = r - mxGB;
      red[i] = s > 0 ? s : 0;
      var mxRG = r > g ? r : g;
      var s2 = b - mxRG;
      blue[i] = s2 > 0 ? s2 : 0;
    }
    return { L: L, red: red, blue: blue, n: n, w: w, h: h };
  }

  /**
   * 自动判别红蓝：先用原来的"高饱和像素计数"（对正常色浓的章最稳），
   * 计数都很少时（说明是淡章/褪色章）再退到"超纸色基线的总量比"。
   *
   * 旧写法的坑：`blueN/redN` 用的是 45 门槛，淡蓝章降饱和后 b-max(r,g) 掉到 45 以下 →
   * blueN=0 → 一律判 red → 拿红通道去抠蓝章，alpha 全 0，界面上就是"蓝章显示不出来"。
   * 实测同一张蓝章降到 50%~70% 饱和：旧逻辑 ink=0.00% 全空，判 blue 时仍有 5.1%~5.4% 墨量。
   *
   * 也不能只看总量：照片偏暖时白纸会被算成"红墨"（R 抬高 8% 就有 255-245=10/px），
   * 1M 像素能压过蓝章本身，所以低阈值那一路必须先扣掉纸色基线。
   */
  function guessMode(ch) {
    var redN = 0, blueN = 0, i;
    for (i = 0; i < ch.n; i++) {
      if (ch.red[i] > 45) redN++;
      if (ch.blue[i] > 45) blueN++;
    }
    if (blueN > 200 && blueN > redN * 1.3) return 'blue';
    if (redN > 200) return 'red';
    if (blueN > 200) return 'blue';

    // —— 淡章兜底：取纸色基线（中位数），再算"超基线的色彩总量" ——
    var hr = new Int32Array(256), hb = new Int32Array(256), sum = 0;
    for (i = 0; i < ch.n; i++) {
      hr[Math.round(ch.red[i])]++;
      hb[Math.round(ch.blue[i])]++;
      sum++;
    }
    var half = sum * 0.5, acc = 0, pR = 0, pB = 0, k;
    for (k = 0; k < 256; k++) { acc += hr[k]; if (acc >= half) { pR = k; break; } }
    acc = 0;
    for (k = 0; k < 256; k++) { acc += hb[k]; if (acc >= half) { pB = k; break; } }
    var mR = 0, mB = 0, base = -10;
    for (i = 0; i < ch.n; i++) {
      var er = ch.red[i] - pR + base, eb = ch.blue[i] - pB + base;
      if (er > 0) mR += er;
      if (eb > 0) mB += eb;
    }
    if (mB > mR * 1.15) return 'blue';
    return mR > 0 ? 'red' : (mB > 0 ? 'blue' : 'red');
  }

  /* ---------------- 2. 分块估纸色 ---------------- */

  function paperMap(L, w, h, bs) {
    // 块大小必须跟"物理像素"对齐：超采样时按倍数放大，
    // 否则一块只盖住 14px，实心大色块（五角星、墨团）内部会被当成纸色，抠出空洞。
    var BS = bs || 28;
    var gw = Math.ceil(w / BS), gh = Math.ceil(h / BS);
    var grid = new Float32Array(gw * gh);
    var step = Math.max(1, Math.floor(BS / 14));
    var buf = new Float32Array(24 * 24);

    for (var gy = 0; gy < gh; gy++) {
      for (var gx = 0; gx < gw; gx++) {
        var cnt = 0;
        var x0 = gx * BS, x1 = Math.min(w, x0 + BS);
        var y0 = gy * BS, y1 = Math.min(h, y0 + BS);
        for (var y = y0; y < y1; y += step) {
          var row = y * w;
          for (var x = x0; x < x1; x += step) {
            if (cnt < buf.length) buf[cnt++] = L[row + x];
          }
        }
        if (cnt === 0) { grid[gy * gw + gx] = 235; continue; }
        // 取该块内偏亮的样本当纸色（92 分位），避免被墨迹拉低
        var arr = Array.prototype.slice.call(buf, 0, cnt).sort(function (a, b) { return a - b; });
        grid[gy * gw + gx] = arr[Math.min(cnt - 1, Math.floor(cnt * 0.92))];
      }
    }

    // 整块被墨盖住时纸色会偏低 → 借邻居最大值
    var fixed = new Float32Array(gw * gh);
    for (var y2 = 0; y2 < gh; y2++) {
      for (var x2 = 0; x2 < gw; x2++) {
        var mx = 0;
        for (var dy = -1; dy <= 1; dy++) {
          for (var dx = -1; dx <= 1; dx++) {
            var yy = y2 + dy, xx = x2 + dx;
            if (yy < 0 || yy >= gh || xx < 0 || xx >= gw) continue;
            var v = grid[yy * gw + xx];
            if (v > mx) mx = v;
          }
        }
        fixed[y2 * gw + x2] = mx;
      }
    }
    // 平滑，防止块边界出现台阶
    var smooth = new Float32Array(gw * gh);
    for (var y3 = 0; y3 < gh; y3++) {
      for (var x3 = 0; x3 < gw; x3++) {
        var s = 0, c = 0;
        for (var dy2 = -1; dy2 <= 1; dy2++) {
          for (var dx2 = -1; dx2 <= 1; dx2++) {
            var yy2 = y3 + dy2, xx2 = x3 + dx2;
            if (yy2 < 0 || yy2 >= gh || xx2 < 0 || xx2 >= gw) continue;
            s += fixed[yy2 * gw + xx2]; c++;
          }
        }
        smooth[y3 * gw + x3] = s / c;
      }
    }
    return { grid: smooth, gw: gw, gh: gh, BS: BS };
  }

  function paperAt(pm, w, x, y) {
    var fx = (x + 0.5) / pm.BS - 0.5;
    var fy = (y + 0.5) / pm.BS - 0.5;
    var x0 = Math.floor(fx), y0 = Math.floor(fy);
    var tx = fx - x0, ty = fy - y0;
    function g(ix, iy) {
      ix = ix < 0 ? 0 : ix >= pm.gw ? pm.gw - 1 : ix;
      iy = iy < 0 ? 0 : iy >= pm.gh ? pm.gh - 1 : iy;
      return pm.grid[iy * pm.gw + ix];
    }
    var a = g(x0, y0), b = g(x0 + 1, y0), c = g(x0, y0 + 1), d = g(x0 + 1, y0 + 1);
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  }

  /* ---------------- 3. 墨迹响应 ---------------- */

  function inkScore(ch, mode, pm, gLo, gHi, sLo, sHi) {
    var n = ch.n, w = ch.w, h = ch.h;
    var score = new Float32Array(n);
    var src = mode === 'blue' ? ch.blue : ch.red;
    var gateLo = gLo === undefined ? 8 : gLo, gateHi = gHi === undefined ? 40 : gHi;
    // 红专一度门槛：用 (红-蓝) 区分鲜红印墨与中灰阴影（仅红章、且 sHi>0 时启用）
    var useSat = mode !== 'blue' && sHi > 0;
    var satLo = sLo === undefined ? 50 : sLo, satHi = sHi;
    for (var y = 0; y < h; y++) {
      var row = y * w;
      for (var x = 0; x < w; x++) {
        var i = row + x;
        var L = ch.L[i];
        var paper = paperAt(pm, w, x, y);
        if (paper < 40) paper = 40;
        var dark = (paper - L) / paper;
        if (dark < 0) dark = 0;
        var gate = smoothstep(gateLo, gateHi, src[i]);
        if (useSat) {
          var rb = ch.red[i] - ch.blue[i];
          if (rb < 0) rb = 0;
          gate *= smoothstep(satLo, satHi, rb);
        }
        score[i] = dark * gate;
      }
    }
    return score;
  }

  /* ---------------- 4. 形态学 ---------------- */

  /** 积分图求局部均值，用于"细笔画找回" */
  function boxMean(a, w, h, r) {
    var out = new Float32Array(w * h);
    var sum = new Float64Array((w + 1) * (h + 1));
    for (var y = 0; y < h; y++) {
      var rowSum = 0;
      for (var x = 0; x < w; x++) {
        rowSum += a[y * w + x];
        sum[(y + 1) * (w + 1) + (x + 1)] = sum[y * (w + 1) + (x + 1)] + rowSum;
      }
    }
    for (var y2 = 0; y2 < h; y2++) {
      for (var x2 = 0; x2 < w; x2++) {
        var x0 = x2 - r; if (x0 < 0) x0 = 0;
        var x1 = x2 + r + 1; if (x1 > w) x1 = w;
        var y0 = y2 - r; if (y0 < 0) y0 = 0;
        var y1 = y2 + r + 1; if (y1 > h) y1 = h;
        var s = sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0];
        out[y2 * w + x2] = s / ((x1 - x0) * (y1 - y0));
      }
    }
    return out;
  }

  /* 圆外清场：印章是圆的，圆环外的一切（渗出来的墨、手抹的一道、双线外的影）
     都不属于印章本体。做法：先拟合出印章的圆（用最外墨点迭代拟合重心，再取半径），
     按角度记录"圆环外沿"的半径并做中值平滑（抹掉局部凸出的涂抹），
     圆外的一律清掉。方章这种轮廓半径变化很大的，自动跳过。 */
  function castRays(alpha, w, h, cx, cy, AN, thr) {
    var out = new Float32Array(AN), k, d, o, px, py, best, last, cs, sn, th;
    var lim = Math.max(w, h) * 1.1;
    for (k = 0; k < AN; k++) {
      th = k / AN * Math.PI * 2; cs = Math.cos(th); sn = Math.sin(th);
      last = 0;
      for (d = 8; d < lim; d++) {
        best = 0;
        for (o = -1; o <= 1; o++) {                 // 半径上采 ±1px，防栅格漏采
          px = Math.round(cx + d * cs - sn * o);
          py = Math.round(cy + d * sn + cs * o);
          if (px < 0 || py < 0 || px >= w || py >= h) continue;
          if (alpha[py * w + px] > best) best = alpha[py * w + px];
        }
        if (best > thr) last = d;
      }
      out[k] = last;
    }
    return out;
  }

  function fitCircle(rmax, AN, cx, cy) {
    var k, Sx = 0, Sy = 0, Sxx = 0, Syy = 0, Sxy = 0, Sxz = 0, Syz = 0, Sz = 0, n = 0;
    for (k = 0; k < AN; k++) {
      if (!rmax[k]) continue;
      var th = k / AN * Math.PI * 2;
      var x = cx + rmax[k] * Math.cos(th), y = cy + rmax[k] * Math.sin(th), z = x * x + y * y;
      Sx += x; Sy += y; Sxx += x * x; Syy += y * y; Sxy += x * y; Sxz += x * z; Syz += y * z; Sz += z; n++;
    }
    if (n < 8) return null;
    var a11 = 2 * (Sxx - Sx * Sx / n), a12 = 2 * (Sxy - Sx * Sy / n), a22 = 2 * (Syy - Sy * Sy / n);
    var b1 = Sxz - Sx * Sz / n, b2 = Syz - Sy * Sz / n;
    var det = a11 * a22 - a12 * a12;
    if (Math.abs(det) < 1e-6) return null;
    return { cx: (b1 * a22 - a12 * b2) / det, cy: (a11 * b2 - b1 * a12) / det };
  }

  function radialTrim(alpha, w, h, level) {
    var i, x, y, k, AN = 360;
    var cx = w / 2, cy = h / 2, rmax, c, it;
    for (it = 0; it < 3; it++) {
      rmax = castRays(alpha, w, h, cx, cy, AN, 0.55);
      c = fitCircle(rmax, AN, cx, cy);
      if (!c) return null;
      cx = c.cx; cy = c.cy;
    }

    // 半径覆盖：从中心向外扫，成圈"覆盖率高"的那一段就是外圆环。
    // 环外的涂抹/渗墨只有很窄的角度范围，覆盖率上不去，自然被排除。
    var scanMax = Math.min(w, h) * 1.15, AN2 = 360;
    var cov = new Float32Array(Math.ceil(scanMax) + 2);
    var rr2, kk, hit;
    for (rr2 = 1; rr2 <= Math.ceil(scanMax); rr2++) {
      hit = 0;
      for (kk = 0; kk < AN2; kk++) {
        var th2 = kk / AN2 * Math.PI * 2, cs2 = Math.cos(th2), sn2 = Math.sin(th2);
        var best2 = 0;
        for (var o3 = -1; o3 <= 1; o3++) {
          var px2 = Math.round(cx + rr2 * cs2 - sn2 * o3);
          var py2 = Math.round(cy + rr2 * sn2 + cs2 * o3);
          if (px2 < 0 || py2 < 0 || px2 >= w || py2 >= h) continue;
          if (alpha[py2 * w + px2] > best2) best2 = alpha[py2 * w + px2];
        }
        if (best2 > 0.55) hit++;
      }
      cov[rr2] = hit / AN2;
    }
    var R50 = 0, Rout = 0;
    for (rr2 = 1; rr2 <= Math.ceil(scanMax); rr2++) {
      if (!R50 && cov[rr2] > 0.5) R50 = rr2;
      if (cov[rr2] > 0.7) Rout = rr2;
    }
    if (!R50 || !Rout) return null;
    if (Rout < Math.min(w, h) * 0.12) return null;

    // 只清"整个都在圆环外面"的连通块：手抹的一道、掉在外面的墨点。
    // 逐块比对最小半径，完全在环外的才删，环内/环上的一律不动（椭圆章也安全）。
    var binT = new Uint8Array(w * h);
    for (i = 0; i < w * h; i++) binT[i] = alpha[i] > 0.25 ? 1 : 0;
    var lab = label(binT, w, h);
    var minR = new Float32Array(lab.count + 1);
    for (var c3 = 1; c3 <= lab.count; c3++) minR[c3] = 1e9;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        var lb3 = lab.labels[y * w + x];
        if (!lb3) continue;
        var ddx = x - cx, ddy = y - cy;
        var d3 = Math.sqrt(ddx * ddx + ddy * ddy);
        if (d3 < minR[lb3]) minR[lb3] = d3;
      }
    }
    var keepCut = 1.0 + (100 - clamp(level, 0, 100)) / 100 * 3.0;
    var cleared = 0;
    // 小巧的"浮空碎块"：整个都在主环之外、面积很小的连通块（双线外圈被打散后的碎点、
    // 纸屑、手抹痕迹残余）直接清掉 —— 它们看上去就是"章外面多出来的一笔"。
    // 双线外圈是长弧，面积远大于阈值，不会被误删。
    var specMax = Math.max(60, Math.round(w * h * 0.0006));
    var specKill = new Uint8Array(lab.count + 1);
    for (var c4 = 1; c4 <= lab.count; c4++) {
      // 判"在环外"用 Rout（成圈覆盖率 > 70% 的最大半径），碎点只要整块在环外就清掉
      if (lab.areas[c4] < specMax && minR[c4] > Rout + 2) specKill[c4] = 1;
    }
    for (i = 0; i < w * h; i++) {
      var lbk = lab.labels[i];
      if (!lbk || alpha[i] <= 0) continue;
      if (specKill[lbk] || minR[lbk] > Rout + keepCut) { alpha[i] = 0; cleared++; }
    }
    // 再扫一遍：环外 2~4px 之外的浅杂墨（碎片太小没进连通域的）也清掉。
    // 分两档：淡的（alpha<0.72）在环外一点点就清；实的墨块要放到 1.3 倍半径才清 ——
    // 方章（尤其斜着盖的）四条边的角落比外接圆还远，一律按圆半径清会把方框角削掉、
    // 方章被切成四条弧（实测 64 号民国篆书印），而环外的实墨涂抹仍然会被清掉。
    var farCut = Rout + 2 + (100 - clamp(level, 0, 100)) / 100 * 3;
    var farCutStrong = farCut * 1.3;
    // "强墨可以放到 1.3 倍半径"这条豁免，只给"大片的结构"（方章的四条边、斜盖的整块章），
    // 不给环外那些几像素的浓碎点 —— 否则碎点浓度够高就赖在环外不走，
    // 看着就是"章上方浮着的一小笔/小钩"（用户箭头指的地方）。
    var bigKeep = null, labS = null;
    if (clamp(level, 0, 100) > 0) {
      var binS = new Uint8Array(w * h);
      for (i = 0; i < w * h; i++) binS[i] = alpha[i] > 0.55 ? 1 : 0;
      labS = label(binS, w, h);
      var bigMin = Math.round(w * h * 0.02);
      bigKeep = new Uint8Array(labS.count + 1);
      for (var cS = 1; cS <= labS.count; cS++) if (labS.areas[cS] >= bigMin) bigKeep[cS] = 1;
    }
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        i = y * w + x;
        if (alpha[i] <= 0) continue;
        var dx4 = x - cx, dy4 = y - cy;
        var d4 = Math.sqrt(dx4 * dx4 + dy4 * dy4);
        if (d4 > farCut) {
          var keepBig = alpha[i] >= 0.72 && labS && labS.labels[i] && bigKeep[labS.labels[i]];
          var limit = keepBig ? farCutStrong : farCut;
          if (d4 > limit) { alpha[i] = 0; cleared++; }
        }
      }
    }
    return { cx: cx, cy: cy, r: Rout, r50: R50, cleared: cleared };
  }

  /**
   * 圆环补全：沿拟合圆把外环断掉的那几段接上。
   * 只做"几何上确定是同一个圆环"的补（覆盖率 ≥ 55%），且补的是同一圈的外环，
   * 内圈、文字、五角星一概不动 —— 所以不会把方章/椭圆章画成圆。
   */
  function completeRing(alpha, w, h, cx, cy, R) {
    var AN = 360, k, rr;
    var covAt = new Float32Array(Math.ceil(R * 1.15) + 3);
    for (rr = Math.max(2, Math.floor(R * 0.55)); rr <= Math.ceil(R * 1.08); rr++) {
      var hit = 0;
      for (k = 0; k < AN; k++) {
        var th = k / AN * Math.PI * 2, cs = Math.cos(th), sn = Math.sin(th), best = 0;
        for (var oo = -1; oo <= 1; oo++) {
          var px = Math.round(cx + rr * cs - sn * oo);
          var py = Math.round(cy + rr * sn + cs * oo);
          if (px < 0 || py < 0 || px >= w || py >= h) continue;
          var v = alpha[py * w + px];
          if (v > best) best = v;
        }
        if (best > 0.5) hit++;
      }
      covAt[rr] = hit / AN;
    }
    // 外沿：半径最大、且覆盖率仍够的那一圈；内沿：从外沿往里收到覆盖率掉下来的位置
    var Ro = 0, maxCov = 0;
    for (rr = Math.floor(R * 0.55); rr <= Math.ceil(R * 1.08); rr++) {
      if (covAt[rr] > 0.55 && rr > Ro) Ro = rr;
      if (covAt[rr] > maxCov) maxCov = covAt[rr];
    }
    if (!Ro || maxCov < 0.62) return null;         // 不是一个完整的圆环（方章、半圈章），不补
    var Ri = Ro;
    while (Ri > Ro * 0.6 && covAt[Ri - 1] > 0.45) Ri--;

    // 补法：环带 [Ri, Ro] 内本来空着的像素填成实墨；已有墨的保持原 alpha（不额外加粗）
    var filled = 0, feat = 1.2;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var dx = x - cx, dy = y - cy;
        var d = Math.sqrt(dx * dx + dy * dy);
        if (d < Ri - feat || d > Ro + feat) continue;
        var i = y * w + x;
        if (alpha[i] >= 0.98) continue;
        // 环带边界做一点羽化，避免多出一条生硬的圆边
        var fe = Math.min(d - (Ri - feat), (Ro + feat) - d) / (2 * feat);
        if (fe > 1) fe = 1;
        if (fe < 0) continue;
        var target = smoothstep(0.15, 0.85, fe);
        if (target > alpha[i]) { alpha[i] = target; filled++; }
      }
    }
    return { ri: Ri, ro: Ro, cov: maxCov, filled: filled };
  }

  /* ---------------- 智能补环（结构感知 + 章内取色） ----------------
   * 把圆/椭圆环按角度切成 AN 个 bin，沿每个角度射线测出环的中径/线宽/峰值 alpha/实时印色。
   * 断掉的连续角度段，用它左右两侧"完好环"的几何与颜色做角度插值，把缺的那段弧补回来：
   *   · 位置：由左右几何插值给出（不是瞎长）；
   *   · alpha：由左右峰值插值 + 环带羽化（1px 渐变，不出硬边）；
   *   · 颜色：从这张章自己的 `rgba` 里按 alpha 加权采到的真实印色（浓淡/偏色都跟着原章）。
   * 护栏：有效弧不足 55%（认不出是环）、或单段缺口 >80°（大半个章没了不硬补）就跳过不动。
   * alpha 是 0~1 的 Float32，rgba 是 0~255；两路同步写，输出才是"实心 + 本图印色"。
   */
  function smartRingFill(rgba, alpha, w, h, cx, cy, R) {
    var AN = 720, k, d, i;
    // 没拿到现成几何（circleTrim:0、或椭圆章 radialTrim 拟合失败 stats 为 NaN）时自己求。
    // 用"墨迹 bbox 中心 + p98 距离半径"——圆和椭圆通用：圆心取墨迹外框中心，R 取墨像素到中心
    // 距离的 98 分位（圆≈半径，椭圆≈长轴半径，作为逐角度搜索的外接上限）。逐角度 bin 会自适应椭圆。
    if (!(R > 6) || cx === undefined || cy === undefined || isNaN(cx) || isNaN(cy) || isNaN(R)) {
      var minX = w, maxX = -1, minY = h, maxY = -1, kk;
      for (kk = 0; kk < w * h; kk++) {
        if (alpha[kk] <= 0.5) continue;
        var pxx = kk % w, pyy = (kk - pxx) / w;
        if (pxx < minX) minX = pxx; if (pxx > maxX) maxX = pxx;
        if (pyy < minY) minY = pyy; if (pyy > maxY) maxY = pyy;
      }
      if (maxX < 0) return null;
      cx = (minX + maxX) / 2; cy = (minY + maxY) / 2;
      var rd = [];
      for (kk = 0; kk < w * h; kk++) {
        if (alpha[kk] <= 0.5) continue;
        var px2 = kk % w, py2 = (kk - px2) / w;
        var ex = px2 - cx, ey = py2 - cy;
        rd.push(Math.sqrt(ex * ex + ey * ey));
      }
      if (rd.length < 50) return null;
      rd.sort(function (a, b) { return a - b; });
      R = rd[Math.floor(rd.length * 0.98)];
      if (!(R > 6)) return null;
      if (cx < w * 0.05 || cx > w * 0.95 || cy < h * 0.05 || cy > h * 0.95) return null;
    }
    var rMid = new Float32Array(AN), rWid = new Float32Array(AN), aPk = new Float32Array(AN);
    var has = new Uint8Array(AN), colR = new Float32Array(AN), colG = new Float32Array(AN), colB = new Float32Array(AN), outerK = new Float32Array(AN);
    var dMin = Math.max(3, Math.floor(R * 0.42)), dMax = Math.ceil(R * 1.15);
    for (k = 0; k < AN; k++) {
      var th = k / AN * Math.PI * 2, cs = Math.cos(th), sn = Math.sin(th);
      // 从外向内找最外墨带 [inner, outer]
      var outer = -1, inner = -1, bestA = 0, prevInk = false;
      for (d = dMax; d >= dMin; d--) {
        var x = Math.round(cx + d * cs), y = Math.round(cy + d * sn);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        var a = alpha[y * w + x];
        if (a > bestA) bestA = a;
        if (a > 0.5) {
          if (outer < 0) outer = d;      // 第一次进入墨带 = 外沿
          inner = d;                      // 持续更新 = 内沿
          prevInk = true;
        } else if (prevInk && d < inner - 2) {
          break;                          // 已穿出墨带内沿
        }
      }
      if (outer < 0 || inner < 0) { continue; }   // 该角度无环
      var mid = (outer + inner) / 2, wid = (outer - inner) / 2;
      if (wid < 0.4 || wid > R * 0.45 || mid < dMin) continue;   // 线宽异常（不是环）
      // 在环带 [inner,outer] 内按 alpha 加权采真实印色
      var sa = 0, sr = 0, sg = 0, sb = 0;
      for (d = inner; d <= outer; d++) {
        var x2 = Math.round(cx + d * cs), y2 = Math.round(cy + d * sn);
        if (x2 < 0 || y2 < 0 || x2 >= w || y2 >= h) continue;
        var j = y2 * w + x2, aw = alpha[j];
        if (aw <= 0.3) continue;
        var p4 = j * 4;
        sa += aw; sr += rgba[p4] * aw; sg += rgba[p4 + 1] * aw; sb += rgba[p4 + 2] * aw;
      }
      outerK[k] = outer; rMid[k] = mid; rWid[k] = wid; aPk[k] = bestA;
      if (sa > 0) { colR[k] = sr / sa; colG[k] = sg / sa; colB[k] = sb / sa; }
    }
    // 尺度基准：各角度"外沿半径"的中位数。断环处的角度找不到外环，最外的墨其实是环内侧的
    // 弧形文字，外沿明显偏小 —— 低于中位 0.7 倍就判成断口。椭圆各角度半径不同，用中位数自适应，
    // 不再假设"环在同一个半径圈上"（这是原来椭圆补不了的根因）。
    var outs = [];
    for (k = 0; k < AN; k++) if (outerK[k] > 0) outs.push(outerK[k]);
    outs.sort(function (a, b) { return a - b; });
    var medOut = outs.length ? outs[Math.floor(outs.length * 0.5)] : 0;
    // 椭圆每角度期望半径：以中心为原点、长短轴对齐的椭圆，拟合 u=1/a²、v=1/b²，
    // 使 (u·cos²θ + v·sin²θ) ≈ 1/outerK²（线性最小二乘）。拟合出 E(θ) 后，各角度的几何
    // 半径差异被消掉，只剩"断口"这一个信号：某角度外沿明显小于该角度的椭圆期望 = 环断了。
    // （这是椭圆补环的关键——原来用单一半径/中位判断会把椭圆本身的半径变化误当断口或反之。）
    var Earr = new Float32Array(AN);
    var A11 = 0, A12 = 0, A22 = 0, B1 = 0, B2 = 0, nP = 0;
    for (k = 0; k < AN; k++) {
      if (outerK[k] <= 0) continue;
      var thk = k / AN * Math.PI * 2, cc = Math.cos(thk), ss = Math.sin(thk);
      var c2 = cc * cc, s2 = ss * ss, inv = 1 / (outerK[k] * outerK[k]);
      A11 += c2 * c2; A12 += c2 * s2; A22 += s2 * s2; B1 += c2 * inv; B2 += s2 * inv; nP++;
    }
    if (nP >= 12) {
      var det = A11 * A22 - A12 * A12;
      if (Math.abs(det) > 1e-9) {
        var eu = (B1 * A22 - A12 * B2) / det, ev = (A11 * B2 - B1 * A12) / det;
        if (eu > 1e-12 && ev > 1e-12) {
          for (k = 0; k < AN; k++) {
            var tk = k / AN * Math.PI * 2, ck = Math.cos(tk), sk = Math.sin(tk);
            Earr[k] = 1 / Math.sqrt(eu * ck * ck + ev * sk * sk);
          }
        }
      }
    }
    for (k = 0; k < AN; k++) {
      var Ek = Earr[k] > 0 ? Earr[k] : medOut;
      has[k] = (outerK[k] > 0 && Ek > 0 && outerK[k] >= Ek * 0.95) ? 1 : 0;
    }
    var validN = 0;
    for (k = 0; k < AN; k++) if (has[k]) validN++;
    var validFrac = validN / AN;
    // >0.997 才当"根本没缺口"：原来 0.985 会把只断了几度的小口（如 09 环左下/右上
    // 各约 4° 的真空白）误判为完整环而不补。补只发生在 has=0 的真空段、用两侧实测插值，
    // 所以放宽上限只是让小缺口也能被认出来，不会去动已有墨。
    if (validFrac < 0.55 || validFrac > 0.997) return null;      // 不是环 / 根本没缺口
    // 护栏：缺口碎成很多小段（淡章/纸噪/文字撞环）或总缺口过大，都不是"干净断环"，不补。
    // 否则淡章会被当成"几十处断点"各补一小截，补出内外双线，越补越碎（实测 03 淡章 frag 84→163）。
    var preSegs = 0, preMiss = 0, pk;
    for (pk = 0; pk < AN;) { if (has[pk]) { pk++; continue; } preSegs++; while (pk < AN && !has[pk]) { preMiss++; pk++; } }
    if (preSegs > 24 || preMiss > AN * 0.45) return null;

    // 全环平均印色（补的弧用它上色）
    var nv = 0, gR = 0, gG = 0, gB = 0, gPk = 0;
    for (k = 0; k < AN; k++) {
      if (!has[k]) continue;
      nv++; gR += colR[k]; gG += colG[k]; gB += colB[k]; gPk += aPk[k];
    }
    if (!nv) return null;
    var gcR = gR / nv, gcG = gG / nv, gcB = gB / nv, gcPk = gPk / nv;
    if (gcPk > 0.96) gcPk = 0.96;
    if (gcPk < 0.5) gcPk = 0.85;

    // 逐缺失 bin 独立补，但严格"保真"：位置用断口两侧**实测**外沿 outerK 按角度插值定，
    // 宽度用两侧实测半宽 rWid 插值 —— 补出的弧紧贴原有环、宽窄一致，绝不用全局平均去补粗/补偏。
    // 且只在原本"空"的地方补（alpha>0.25 的已有墨一律不动），所以不会和外沿/文字叠加变粗、不覆盖字。
    var filled = 0, filledBins = 0;
    for (k = 0; k < AN; k++) {
      if (has[k]) continue;
      var kL = -1, kR = -1, t;
      for (t = 1; t <= AN; t++) { var kl = (k - t + AN) % AN; if (has[kl]) { kL = kl; break; } }
      for (t = 1; t <= AN; t++) { var kr = (k + t) % AN; if (has[kr]) { kR = kr; break; } }
      if (kL < 0 || kR < 0) continue;
      var dL = (k - kL + AN) % AN, dR = (kR - k + AN) % AN, tt = dL / (dL + dR);
      var outerL = outerK[kL] * (1 - tt) + outerK[kR] * tt;   // 局部外沿，贴合真实环位置
      var widL = rWid[kL] * (1 - tt) + rWid[kR] * tt;          // 局部半宽，保真不外扩
      if (!(outerL > 2) || !(widL > 0.3)) continue;
      var outR = outerL, inR = Math.max(1, outerL - widL * 2);
      var th2 = k / AN * Math.PI * 2, cs2 = Math.cos(th2), sn2 = Math.sin(th2), wrote = false;
      for (d = Math.floor(inR - 0.5); d <= Math.ceil(outR + 0.5); d++) {
        var fe = Math.min(d - (inR - 0.5), (outR + 0.5) - d);   // 内外沿 1px 羽化
        if (fe > 1) fe = 1;
        if (fe <= 0) continue;
        var x3 = Math.round(cx + d * cs2), y3 = Math.round(cy + d * sn2);
        if (x3 < 0 || y3 < 0 || x3 >= w || y3 >= h) continue;
        var jj = y3 * w + x3;
        if (alpha[jj] > 0.25) continue;              // 只补真空处，已有墨不动（防变粗/覆盖字）
        var ta = gcPk * fe;
        alpha[jj] = ta;
        var q4 = jj * 4;
        rgba[q4] = gcR < 0 ? 0 : gcR > 255 ? 255 : gcR;
        rgba[q4 + 1] = gcG < 0 ? 0 : gcG > 255 ? 255 : gcG;
        rgba[q4 + 2] = gcB < 0 ? 0 : gcB > 255 ? 255 : gcB;
        rgba[q4 + 3] = Math.round(ta * 255);
        filled++; wrote = true;
      }
      if (wrote) filledBins++;
    }
    if (!filled) return null;
    return { valid: validN, validFrac: Math.round(validFrac * 100) / 100, segs: preSegs, filled: filled, bins: filledBins };
  }

  /* 射线法判点在多边形内（五角星补全用） */
  function pointInPoly(px, py, v) {
    var ins = false, i, j;
    for (i = 0, j = v.length - 1; i < v.length; j = i++) {
      var xi = v[i][0], yi = v[i][1], xj = v[j][0], yj = v[j][1];
      if (((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi)) ins = !ins;
    }
    return ins;
  }

  /* ---------------- 智能补星（结构感知 + 章内取色） ----------------
   * 公章中心的五角星是"标准正立五角星"规则多边形。做法：
   *   1) 在中心盘内取最大实心块，求质心与半径（p97 抗噪）；
   *   2) 以质心为心、尖朝上，构造标准五角星 10 顶点多边形（内/外半径比 0.382）；
   *   3) 用"星像素覆盖率 cover"校验形状是否吻合（旋转/变形星 cover 低 → 不补）；
   *   4) 只在多边形内部、当前没墨的地方补：alpha 实心、颜色取星内实时印色。
   * 护栏：cover<0.72（不是标准星）、缺失<2%（无缺口）、缺失>35%（缺太多别硬补）都跳过。
   * 注意：五角星是星形不是圆盘，尖角之间是空的 —— 绝不能旋转对称叠加（会把间隙填死），
   * 必须用多边形掩膜，只在星形内部补。
   */
  function smartStarFill(rgba, alpha, w, h, cx, cy, R) {
    if (cx === undefined) { cx = w / 2; cy = h / 2; }
    if (!(R > 8)) R = Math.min(w, h) / 2;
    var rDisk = R * 0.55, x, y, i;
    var dMinX = Math.max(0, Math.floor(cx - rDisk)), dMaxX = Math.min(w - 1, Math.ceil(cx + rDisk));
    var dMinY = Math.max(0, Math.floor(cy - rDisk)), dMaxY = Math.min(h - 1, Math.ceil(cy + rDisk));
    var sx = 0, sy = 0, cnt = 0, r2 = rDisk * rDisk;
    for (y = dMinY; y <= dMaxY; y++) {
      for (x = dMinX; x <= dMaxX; x++) {
        if (alpha[y * w + x] <= 0.5) continue;
        var dx = x - cx, dy = y - cy;
        if (dx * dx + dy * dy > r2) continue;
        sx += x; sy += y; cnt++;
      }
    }
    if (cnt < 80) return null;                       // 中心没有实心块（可能无星/星太小）
    var csx = sx / cnt, csy = sy / cnt;
    // 半径：中心盘内星像素到质心的距离，取 97 分位抗噪
    var dists = [];
    for (y = dMinY; y <= dMaxY; y++) {
      for (x = dMinX; x <= dMaxX; x++) {
        if (alpha[y * w + x] <= 0.5) continue;
        var ddx = x - csx, ddy = y - csy, dd = Math.sqrt(ddx * ddx + ddy * ddy);
        if (dd <= rDisk) dists.push(dd);
      }
    }
    if (dists.length < 60) return null;
    dists.sort(function (a, b) { return a - b; });
    var rO = dists[Math.floor(dists.length * 0.97)];
    if (!(rO > 6)) return null;
    var rI = rO * 0.382;
    // 标准正立五角星多边形（尖朝上：第一个外尖在 -90°）
    var verts = [], vv;
    for (vv = 0; vv < 5; vv++) {
      var aOut = -Math.PI / 2 + vv * 2 * Math.PI / 5;
      verts.push([csx + rO * Math.cos(aOut), csy + rO * Math.sin(aOut)]);
      var aIn = -Math.PI / 2 + (vv + 0.5) * 2 * Math.PI / 5;
      verts.push([csx + rI * Math.cos(aIn), csy + rI * Math.sin(aIn)]);
    }
    // 统计：多边形内像素数、其中已有墨的（=星真实覆盖）、星内实时印色
    var bx0 = Math.max(0, Math.floor(csx - rO - 1)), bx1 = Math.min(w - 1, Math.ceil(csx + rO + 1));
    var by0 = Math.max(0, Math.floor(csy - rO - 1)), by1 = Math.min(h - 1, Math.ceil(csy + rO + 1));
    var inPoly = 0, starInPoly = 0, sw = 0, sr = 0, sg = 0, sb = 0;
    for (y = by0; y <= by1; y++) {
      for (x = bx0; x <= bx1; x++) {
        if (!pointInPoly(x + 0.5, y + 0.5, verts)) continue;
        inPoly++;
        var a = alpha[y * w + x];
        if (a > 0.5) {
          starInPoly++;
          var p4 = (y * w + x) * 4;
          sw += a; sr += rgba[p4] * a; sg += rgba[p4 + 1] * a; sb += rgba[p4 + 2] * a;
        }
      }
    }
    if (inPoly < 60) return null;
    var cover = starInPoly / inPoly, miss = (inPoly - starInPoly) / inPoly;
    if (cover < 0.72 || miss < 0.006 || miss > 0.35) return null;   // 非标准星 / 无缺口 / 缺太多
    if (sw <= 0) return null;
    var cr = sr / sw, cg = sg / sw, cb = sb / sw;
    // 补：多边形内、当前没实心的地方，填实心 alpha + 星内印色
    var filled = 0;
    for (y = by0; y <= by1; y++) {
      for (x = bx0; x <= bx1; x++) {
        if (!pointInPoly(x + 0.5, y + 0.5, verts)) continue;
        i = y * w + x;
        if (alpha[i] >= 0.85) continue;
        var ta = 0.92;
        if (ta > alpha[i]) {
          alpha[i] = ta;
          var q4 = i * 4;
          rgba[q4] = cr < 0 ? 0 : cr > 255 ? 255 : cr;
          rgba[q4 + 1] = cg < 0 ? 0 : cg > 255 ? 255 : cg;
          rgba[q4 + 2] = cb < 0 ? 0 : cb > 255 ? 255 : cb;
          rgba[q4 + 3] = Math.round(ta * 255);
          filled++;
        }
      }
    }
    if (!filled) return null;
    return { cover: Math.round(cover * 100) / 100, miss: Math.round(miss * 100) / 100, filled: filled, rO: Math.round(rO), rI: Math.round(rI) };
  }

  /* ---------------- 智能补字（文字带切向断口补齐） ----------------
   * 弧形文字/编号的断笔沿"文字走向"（圆周切向）出现。把文字带按半径一圈圈采样成角度序列，
   * 沿角度方向做 1px 闭运算：只补"被两端墨夹住的极细缝"（≤1 个 bin ≈0.5°），径向完全不动
   * （所以上下相邻的两行字不会被粘到一起），也不重绘任何字形。补的像素用文字带实时印色。
   * 目标只是"把断成虚线的笔画接上"，不是画字。护栏：只补 arr<0.35 且闭后>0.6 的单点细缝。
   */
  function smartTextFill(rgba, alpha, w, h, cx, cy, R) {
    if (cx === undefined || isNaN(cx)) { cx = w / 2; cy = h / 2; }
    if (!(R > 8) || isNaN(R)) R = Math.min(w, h) / 2;
    var rIn = Math.floor(R * 0.42), rOut = Math.ceil(R * 0.80), AN = 720, k, ri, x, y, a;
    if (rOut - rIn < 4) return null;
    // 文字带实时印色（alpha 加权平均）
    var sw = 0, sr = 0, sg = 0, sb = 0;
    for (ri = rIn; ri <= rOut; ri++) {
      for (k = 0; k < AN; k++) {
        var th = k / AN * Math.PI * 2, cs = Math.cos(th), sn = Math.sin(th);
        x = Math.round(cx + ri * cs); y = Math.round(cy + ri * sn);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        a = alpha[y * w + x];
        if (a <= 0.5) continue;
        var p4 = (y * w + x) * 4;
        sw += a; sr += rgba[p4] * a; sg += rgba[p4 + 1] * a; sb += rgba[p4 + 2] * a;
      }
    }
    if (sw <= 0) return null;
    var cr = sr / sw, cg = sg / sw, cb = sb / sw;
    var arr = new Float32Array(AN), dil = new Float32Array(AN), ero = new Float32Array(AN);
    var filled = 0, bands = 0;
    for (ri = rIn; ri <= rOut; ri++) {
      var any = false;
      for (k = 0; k < AN; k++) {
        var t2 = k / AN * Math.PI * 2, c2 = Math.cos(t2), s2 = Math.sin(t2);
        x = Math.round(cx + ri * c2); y = Math.round(cy + ri * s2);
        if (x < 0 || y < 0 || x >= w || y >= h) { arr[k] = 0; continue; }
        arr[k] = alpha[y * w + x];
        if (arr[k] > 0.5) any = true;
      }
      if (!any) continue;
      for (k = 0; k < AN; k++) {
        var m = 0, o;
        for (o = -2; o <= 2; o++) { var va = arr[(k + o + AN) % AN]; if (va > m) m = va; }
        dil[k] = m;
      }
      for (k = 0; k < AN; k++) {
        var mn = 1, o2;
        for (o2 = -2; o2 <= 2; o2++) { var ve = dil[(k + o2 + AN) % AN]; if (ve < mn) mn = ve; }
        ero[k] = mn;
      }
      for (k = 0; k < AN; k++) {
        if (ero[k] > 0.6 && arr[k] < 0.35) {
          var t3 = k / AN * Math.PI * 2, c3 = Math.cos(t3), s3 = Math.sin(t3);
          x = Math.round(cx + ri * c3); y = Math.round(cy + ri * s3);
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          var jj = y * w + x;
          if (alpha[jj] < 0.85) {
            alpha[jj] = 0.9;
            var q4 = jj * 4;
            rgba[q4] = cr < 0 ? 0 : cr > 255 ? 255 : cr;
            rgba[q4 + 1] = cg < 0 ? 0 : cg > 255 ? 255 : cg;
            rgba[q4 + 2] = cb < 0 ? 0 : cb > 255 ? 255 : cb;
            rgba[q4 + 3] = Math.round(0.9 * 255);
            filled++;
          }
        }
      }
      bands++;
    }
    if (!filled) return null;
    return { filled: filled, bands: bands };
  }

  /* ---------------- 编号带（小字带）通道 ----------------
   * 编号 / 备案号这类小字，笔画只有 1~2px，却和 4.5mm 的正文共用同一套参数：
   *   · 按正文调（提实/补洞/闭运算）→ 小字被撑成一条红杠；
   *   · 按小字调（低门控/不收窄/保小连通块）→ 正文的斑驳噪点全留下。
   * 所以单独给"小字带"跑一遍：先按连通块找带（小、矮、沿环连续、贴着外环），
   * 找到就只在这一条带里用低门控 + 局部峰值迟滞重算 alpha，带外一个像素不动。
   * 找不到（方章、无编号、字太杂）就整段跳过，结果与不开时完全一致。
   */
  function codeBandPass(alpha, score, w, h, ss, coreV, stats) {
    var cx = stats.trimCx, cy = stats.trimCy, R = stats.trimR;
    if (cx === undefined || !(R > 4) || !score || coreV <= 0) return null;

    var i;
    var bin = new Uint8Array(w * h), ink = 0;
    for (i = 0; i < w * h; i++) if (alpha[i] > 0.28) { bin[i] = 1; ink++; }
    if (ink < 50) return null;

    var lab = label(bin, w, h);
    var D = 2 * R, cands = [], c, b, bw, bh;
    for (c = 1; c <= lab.count; c++) {
      if (lab.areas[c] < 3 || lab.areas[c] > ink * 0.008) continue;
      b = lab.boxes[c];
      bw = b[2] - b[0] + 1; bh = b[3] - b[1] + 1;
      // 只认"小字"：高度/宽度都不到正文（0.11D）的一半；正文的方块也在这里被排除
      if (bw > D * 0.055 || bh > D * 0.055 || bh < Math.max(2, 1.5 * ss)) continue;
      var mx = (b[0] + b[2]) / 2, my = (b[1] + b[3]) / 2;
      var rr = Math.sqrt((mx - cx) * (mx - cx) + (my - cy) * (my - cy));
      // 编号既可能贴着环内侧（顶部编号），也可能在外环外面（底部备案号），两头都留
      if (rr < R * 0.42 || rr > R * 1.22) continue;
      cands.push({ ang: Math.atan2(my - cy, mx - cx), rr: rr });
    }
    if (cands.length < 4) return null;

    // 按角度排序，找沿环连续的一串（相邻角差 ≤ 6°、半径相近）
    cands.sort(function (p, q) { return p.ang - q.ang; });
    var best = null, run = [cands[0]];
    function flushRun() {
      if (run.length >= 4) {
        var span = run[run.length - 1].ang - run[0].ang;
        if (span <= 60 * Math.PI / 180) {
          if (!best || run.length > best.length) best = run.slice();
        }
      }
    }
    for (var k = 1; k < cands.length; k++) {
      var prev = run[run.length - 1];
      if (cands[k].ang - prev.ang <= 6 * Math.PI / 180 && Math.abs(cands[k].rr - prev.rr) < R * 0.12) run.push(cands[k]);
      else { flushRun(); run = [cands[k]]; }
    }
    flushRun();
    if (!best) return null;

    var aMin = best[0].ang, aMax = best[best.length - 1].ang;
    var rMin = 1e9, rMax = 0;
    for (k = 0; k < best.length; k++) { if (best[k].rr < rMin) rMin = best[k].rr; if (best[k].rr > rMax) rMax = best[k].rr; }
    var padA = 4 * Math.PI / 180, padR = 3 * ss;
    aMin -= padA; aMax += padA;
    rMin = Math.max(R * 0.40, rMin - padR);
    rMax = Math.min(R * 1.25, rMax + padR);
    if (rMax - rMin < 3 * ss) return null;
    if (rMax - rMin > R * 0.26) return null;        // 带太厚 → 不是编号带，宁可不做

    // 带内的专用 alpha：低门控 + 局部峰值相对阈值（迟滞），不做任何形态学
    var sMax = maxFilter(score, w, h, 2 * ss);
    var sMean = boxMean(score, w, h, 4 * ss);
    var tw = 0.42, ts = 0.80, touched = 0;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var dx = x - cx, dy = y - cy;
        var d = Math.sqrt(dx * dx + dy * dy);
        if (d < rMin || d > rMax) continue;
        var ang = Math.atan2(dy, dx);
        // 角度区间（不跨 ±π 时按区间判；跨了就放宽）
        if (aMax - aMin < Math.PI) {
          if (aMin < -Math.PI || aMax > Math.PI) { /* 跨边界：放宽 */ }
          else if (ang < aMin || ang > aMax) continue;
        }
        var ix = y * w + x;
        var pk = sMax[ix];
        if (pk < 0.10) continue;
        if (pk < sMean[ix] * 1.45) continue;                   // 实心区（环、墨团），不归这条通道
        var rel = (score[ix] || 0) / pk;
        var a = smoothstep(tw, ts, rel) * (pk > 0.5 ? 1 : 0.94);
        if (a > 0.02) {
          alpha[ix] = a;                                        // 替换：把撑粗的淡边砍掉，把太淡的提回来
          touched++;
        } else if (alpha[ix] > 0 && alpha[ix] < 0.9) {
          alpha[ix] = 0;
        }
      }
    }
    if (!touched) return null;
    return { count: best.length, r0: rMin, r1: rMax, ahead: rMin + rMax, touched: touched };
  }

  /* 可分离滑动窗口极值：单调双端队列，每像素 O(1)，总 O(w·h)。
     与朴素 O(w·h·r) 版本输出完全一致（对非负数组；alpha/score 均 >=0）。 */
  function slideExtreme(a, w, h, r, wantMax) {
    if (r <= 0) return a;
    var tmp = new Float32Array(w * h);
    var out = new Float32Array(w * h);
    var dq = new Int32Array(Math.max(w, h) + 1);
    var x, y, head, tail, next, R, L, v;
    for (y = 0; y < h; y++) {
      var row = y * w;
      head = 0; tail = 0; next = 0;
      for (x = 0; x < w; x++) {
        R = x + r; if (R > w - 1) R = w - 1;
        while (next <= R) {
          v = a[row + next];
          while (tail > head && (wantMax ? a[row + dq[tail - 1]] <= v : a[row + dq[tail - 1]] >= v)) tail--;
          dq[tail++] = next; next++;
        }
        L = x - r;
        while (dq[head] < L) head++;
        tmp[row + x] = a[row + dq[head]];
      }
    }
    for (x = 0; x < w; x++) {
      head = 0; tail = 0; next = 0;
      for (y = 0; y < h; y++) {
        R = y + r; if (R > h - 1) R = h - 1;
        while (next <= R) {
          v = tmp[next * w + x];
          while (tail > head && (wantMax ? tmp[dq[tail - 1] * w + x] <= v : tmp[dq[tail - 1] * w + x] >= v)) tail--;
          dq[tail++] = next; next++;
        }
        L = y - r;
        while (dq[head] < L) head++;
        out[y * w + x] = tmp[dq[head] * w + x];
      }
    }
    return out;
  }
  function maxFilter(a, w, h, r) { return slideExtreme(a, w, h, r, true); }
  function minFilter(a, w, h, r) { return slideExtreme(a, w, h, r, false); }

  /** 灰度闭运算：先膨胀再腐蚀，接断线 */
  function grayClose(a, w, h, r) {
    if (r <= 0) return a;
    return minFilter(maxFilter(a, w, h, r), w, h, r);
  }

  /**
   * 定向补缝：只补"笔画断口"，不沿着外轮廓往外撑。
   * 做法：空像素若在某个方向的正反两侧都能在 r 像素内碰到墨迹，才按两端 alpha 补上。
   * 这样 2px 的细笔画不会被撑粗，圆环外沿也不会长出一圈糊边。
   */
  function bridgeGaps(alpha, w, h, r, dirsIn) {
    if (r <= 0) return alpha;
    var out = new Float32Array(alpha);
    // 默认只补横/竖/两条对角：正章里的笔画多为这几个方向，补得多会把字撑胖。
    // 点状印泥（打印点阵）的笔画什么角度都有，修复档会传进来 8 个方向的加强版。
    var dirs = dirsIn || [[1, 0], [0, 1], [1, 1], [1, -1]];
    var minInk = 0.35;
    for (var y = 0; y < h; y++) {
      var row = y * w;
      for (var x = 0; x < w; x++) {
        var i = row + x;
        if (alpha[i] >= 0.45) continue;          // 已经有墨，不用补
        var best = 0;
        for (var d = 0; d < 4; d++) {
          var dx = dirs[d][0], dy = dirs[d][1];
          var aVal = 0, aDist = 0, bVal = 0, bDist = 0, k, px, py, p;
          // 正向
          for (k = 1; k <= r + 1; k++) {
            px = x + dx * k; py = y + dy * k;
            if (px < 0 || px >= w || py < 0 || py >= h) break;
            p = py * w + px;
            if (alpha[p] > minInk) { aVal = alpha[p]; aDist = k; break; }
          }
          // 反向
          for (k = 1; k <= r + 1; k++) {
            px = x - dx * k; py = y - dy * k;
            if (px < 0 || px >= w || py < 0 || py >= h) break;
            p = py * w + px;
            if (alpha[p] > minInk) { bVal = alpha[p]; bDist = k; break; }
          }
          // 断口宽度 = 两侧距离之和 - 1
          if (aDist && bDist && (aDist + bDist - 1) <= r) {
            var v = Math.min(aVal, bVal) * 0.9;
            if (v > best) best = v;
          }
        }
        if (best > out[i]) out[i] = best;
      }
    }
    return out;
  }

  /**
   * 小字/编号实心化：编号、备案号、日期这类只有 1~2px 的字，放大后是一串"点"，
   * 平涂之后会变成忽粗忽细的虚边。这里只挑"小连通块"（尺寸远小于正文），
   *   1) 按它自己的峰值把整块填到同一个实度（点 → 实心笔画，外轮廓不变）；
   *   2) 块与块之间 r 像素内的断口，两侧都是小字才补一条（不碰正文/环/星）。
   * 找不到小字就原样返回，结果与不开时一致。
   */
  function connectSmallText(alpha, w, h, ss, D, r) {
    var n = w * h, i;
    var bin = new Uint8Array(n), ink = 0;
    for (i = 0; i < n; i++) if (alpha[i] > 0.30) { bin[i] = 1; ink++; }
    if (!ink) return null;
    var lab = label(bin, w, h);
    // 方章/长条章圆柱拟合会失败（D=0）。这时用最大连通块的外接框当"章体尺寸"，
    // 否则尺寸过滤失效 —— 所有文字都会被当成"小字"整体归一化 + 闭运算，正文会变粗。
    var Duse = D;
    if (!(Duse > 0)) {
      var maxA0 = 0, best0 = 0;
      for (var c0 = 1; c0 <= lab.count; c0++) if (lab.areas[c0] > maxA0) { maxA0 = lab.areas[c0]; best0 = c0; }
      if (best0) {
        var bb0 = lab.boxes[best0];
        Duse = Math.max(bb0[2] - bb0[0] + 1, bb0[3] - bb0[1] + 1);
      }
    }
    var small = new Uint8Array(lab.count + 1), anyC = 0, c, b, bw, bh;
    for (c = 1; c <= lab.count; c++) {
      b = lab.boxes[c]; bw = b[2] - b[0] + 1; bh = b[3] - b[1] + 1;
      if (lab.areas[c] < 5 * ss) continue;
      // 只认真正的"编号/小字"：高度和宽度都远小于正文（正文约占 0.10~0.13D）。
      // 早期用 0.12D/0.30D，会把环绕的单位名称整颗字也选进来，
      // 结果被按峰值填实 → 正文平白变粗（红章上表现为"字糊成一坨"）。
      if (Duse > 0 && (bh > Duse * 0.06 || bw > Duse * 0.06)) continue;
      small[c] = 1; anyC++;
    }
    if (!anyC) return null;

    // 1) 按自身峰值归一：只把"淡掉的同一颗字"拉回同一实度，保持相对浓淡，
    //    不把整块填平 —— 早期版本统一填到 0.92*peak，细弧会被填成一个个圆坨（数字变形）。
    var peak = new Float32Array(lab.count + 1);
    for (i = 0; i < n; i++) {
      var l0 = lab.labels[i];
      if (l0 && small[l0] && alpha[i] > peak[l0]) peak[l0] = alpha[i];
    }
    var filled = 0;
    for (i = 0; i < n; i++) {
      var l1 = lab.labels[i];
      if (!l1 || !small[l1]) continue;
      var pk1 = peak[l1];
      if (pk1 <= 0) continue;
      var nv = alpha[i] / pk1 * 1.06;
      if (nv > 1) nv = 1;
      if (nv > alpha[i]) { alpha[i] = nv; filled++; }
    }

    // 2) 只在"小字块"上做 1px 灰度闭运算，把点状笔画的断口接起来。
    //    闭运算 = 先膨胀后腐蚀，宽度不变（保形），不会像"填实"那样把字糊成块。
    var sel = new Uint8Array(n);
    for (i = 0; i < n; i++) { var l2 = lab.labels[i]; if (l2 && small[l2]) sel[i] = 1; }
    var closedBin = minFilter(maxFilter(sel, w, h, r), w, h, r);
    var near = maxFilter(closedBin, w, h, r);
    var closedVal = minFilter(maxFilter(alpha, w, h, r), w, h, r);
    var bridged = 0;
    for (i = 0; i < n; i++) {
      if (!near[i]) continue;                       // 只在小字块附近补
      if (closedVal[i] > alpha[i]) { alpha[i] = closedVal[i]; bridged++; }
    }
    return { comps: anyC, filled: filled, bridged: bridged };
  }

  /* 章内大块实心污渍剔除：指纹、蹭上的印泥团
   * 加盖时手指按上去的一串指纹、蹭到纸面的印泥团，特征是"又大又胖的实心块"：
   *   外接框填充率高（>=0.50）、长宽比接近 1、面积占全图 >= 2%。
   * 正文/编号笔画细长（填充率 < 0.4）、五角星填充率只有 ~0.33、外环约 0.08，
   * 都不会被误伤；320px 小章个别字块虽偏胖，但面积只有 ~1%n，被面积门槛挡掉。
   * 中心星区（0.18R 以内）一律不动。
   * 只在"标准透明"（flatInk）且非干净扫描件时启用。
   */
  function rejectInkBlobs(alpha, w, h, ss, D, cx, cy, R, binT, strict) {
    var n = w * h, i, c;
    // binT 可调：默认 0.45 只圈"实心核"；faithful 传更低的阈值，把墨团外圈那层
    // 淡晕也并进同一块，整团一起删掉（否则核删了、淡边留成孤立的粉色残影）。
    var bt = binT === undefined ? 0.45 : binT;
    var bin = new Uint8Array(n);
    for (i = 0; i < n; i++) bin[i] = alpha[i] > bt ? 1 : 0;
    var lab = label(bin, w, h);
    if (lab.count < 2) return 0;
    var big = 0, ba = 0;
    for (c = 1; c <= lab.count; c++) if (lab.areas[c] > ba) { ba = lab.areas[c]; big = c; }
    // strict（保真/一键修复档）：印泥团往往只有图面积的千分之几、直径不足 0.18×章径，
    // 老的 2% 面积 + 0.18D 尺寸门槛会把它们整片放过（实测 B3 三个墨团全漏）。
    // 放宽尺寸门槛，改用"更实心"的判据把密排汉字挡在外面（见下 fill 要求）。
    var minA = strict ? Math.max(Math.round(n * 0.0018), 64 * ss * ss) : Math.max(Math.round(n * 0.02), 64 * ss * ss);
    var minDim = D > 0 ? D * (strict ? 0.10 : 0.18) : 0;
    var kill = new Uint8Array(lab.count + 1), killed = 0;
    for (c = 1; c <= lab.count; c++) {
      if (c === big) continue;                        // 外环/整章主体不动
      var b = lab.boxes[c], ar = lab.areas[c];
      var bw = b[2] - b[0] + 1, bh = b[3] - b[1] + 1;
      var fill = ar / (bw * bh);
      if (ar < minA) continue;
      if (fill < 0.22) continue;                      // 细长笔画(fill<0.22)不算；多个圆坨粘连(fill≈0.3)也算污渍
      var asp = bw / bh;
      if (asp < 0.45 || asp > 2.2) continue;
      if (minDim > 0 && Math.max(bw, bh) < minDim) continue;
      // strict 下：中小块要够"实"才算印泥团，避免误杀笔画密的字（字多带内部留白，fill 偏低）。
      // 判据：实心圆坨(fill≥0.48) 或 又大又圆(直径≥0.12×章径且 fill≥0.30) —— 后者专治
      // 大印泥团中间带小空白被拉低 fill 的情况（实测 B1 的 120px 墨团 fill 0.39 被漏）。
      if (strict && ar < n * 0.02) {
        var solid = fill >= 0.48 || (fill >= 0.30 && Math.max(bw, bh) >= D * 0.12);
        if (!solid) continue;
      }
      if (R > 0) {
        var mx = (b[0] + b[2]) / 2 - cx, my = (b[1] + b[3]) / 2 - cy;
        if (Math.sqrt(mx * mx + my * my) < R * 0.18) continue;   // 中心星保护区
      }
      kill[c] = 1; killed++;
    }
    if (!killed) return 0;
    for (i = 0; i < n; i++) { var l = lab.labels[i]; if (l && kill[l]) alpha[i] = 0; }
    return killed;
  }

  /* ---------------- 5. 连通域 ---------------- */

  function label(bin, w, h) {
    var n = w * h;
    var labels = new Int32Array(n);
    var stack = new Int32Array(n);
    var areas = [0];
    var boxes = [null];
    var cur = 0;
    for (var i = 0; i < n; i++) {
      if (!bin[i] || labels[i]) continue;
      cur++;
      var sp = 0;
      stack[sp++] = i;
      labels[i] = cur;
      var area = 0, minx = w, maxx = 0, miny = h, maxy = 0;
      while (sp > 0) {
        var p = stack[--sp];
        var y = Math.floor(p / w), x = p - y * w;
        area++;
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
        for (var dy = -1; dy <= 1; dy++) {
          var ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (var dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            var nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            var q = ny * w + nx;
            if (bin[q] && !labels[q]) { labels[q] = cur; stack[sp++] = q; }
          }
        }
      }
      areas.push(area);
      boxes.push([minx, miny, maxx, maxy]);
    }
    return { labels: labels, count: cur, areas: areas, boxes: boxes };
  }

  /* ---------------- 6. 后处理（AI 模式也复用） ---------------- */

  function postProcess(alphaIn, imgData, opts, ctx) {
    var o = Object.assign({}, DEFAULTS, opts || {});
    // AI 通道（mask 当 alpha）也要认蓝章：auto 时补一次判别，否则蓝章会被归一化成红色
    if (o.colorMode === 'auto' && !o._mode) {
      try { o._mode = guessMode(buildChannels(imgData)); } catch (e) { o._mode = 'red'; }
    }
    var ss = o._ss || 1;
    var inkMap = (ctx && ctx.score) || null;   // 墨迹响应（0~1），用于按"墨的浓度"决定颜色归一化力度
    var coreV = (ctx && ctx.core) || 0;
    var w = imgData.width, h = imgData.height, n = w * h;
    var data = imgData.data;
    var alpha = new Float32Array(n);
    var i;
    for (i = 0; i < n; i++) alpha[i] = clamp(alphaIn[i], 0, 1);

    // 大面积"淡雾"抑制：纸色按 28px 方格取 92 分位，压了墨迹的方格会把纸估暗，
    // 于是一整片纸面被算成淡墨，输出上就是一层方格状的淡红色"玻璃"（椭圆章 L4/L5 最明显）。
    // 做法：形态学开运算（先腐蚀后膨胀）只会留下"大片而且平"的淡区，细笔画全部消失；
    // 把开运算结果从 alpha 里减掉，淡雾没了，笔画还在；实心墨（五角星、实心块）不参与减法。
    if (o.washSuppress === true) {
      var wR = Math.max(2, Math.round(7 * ss));
      var opA = minFilter(alpha, w, h, wR);
      opA = maxFilter(opA, w, h, wR);
      for (i = 0; i < n; i++) {
        var a0 = alpha[i];
        // a≥0.62 是实心墨，保护；a≤0.30 是淡雾，全减；中间线性过渡
        var guard = a0 >= 0.62 ? 0 : (a0 <= 0.30 ? 1 : (0.62 - a0) / 0.32);
        if (guard <= 0 || opA[i] <= 0) continue;
        var cut = opA[i] * guard * 0.95;
        alpha[i] = a0 > cut ? a0 - cut : 0;
      }
    }

    // 断线桥接：只补断口，不撑外轮廓
    var r = o.bridge > 5 ? (1 + Math.round(o.bridge / 100 * 3)) * ss : 0;
    var bridgeDirs = o.bridge8 ? [[1, 0], [0, 1], [1, 1], [1, -1], [2, 1], [1, 2], [2, -1], [1, -2]] : null;
    if (r > 0) alpha = bridgeGaps(alpha, w, h, r, bridgeDirs);

    // 低 alpha 截止（纸雾/淡噪）：保留印泥档的过渡带很宽（softness 70+），
    // 纸面 0.1~0.25 的淡色会成片留下，叠在浅底上就是"整片粉雾/脏背景"。
    // 0 = 不裁；只裁最淡、且不参与笔画结构的那一段。
    if (o.lowCut) {
      var lc0 = clamp(o.lowCut, 0, 0.6);
      for (i = 0; i < n; i++) if (alpha[i] > 0 && alpha[i] < lc0) alpha[i] = 0;
    }

    var stats = { removed: 0, kept: 0, holes: 0 };

    // 去杂点：按连通域面积过滤
    var bin = new Uint8Array(n);
    var ink = 0;
    for (i = 0; i < n; i++) { if (alpha[i] > 0.28) { bin[i] = 1; ink++; } }

    if (ink > 0) {
      var lab = label(bin, w, h);
      var minArea = Math.max(12 * ss * ss, Math.round(ink * 0.0006 * (0.4 + o.despeckle / 100 * 1.2)));
      var keep = new Uint8Array(lab.count + 1);
      // 光按面积判"杂点"太粗，实测量级完全对不上：
      //   B 图（1188×1205，ss=2）minArea 被 ink 比例推到 572px，一个编号笔画段才 40~60px；
      //   C 图（320×307 小图）minArea 48px，汉字斜撇碎段 20~30px。于是编号、细笔画全被判成
      //   杂点删掉 —— 用户看到的"碎屑"，一半是这里"删出了断笔"，另一半才真是纸面脏点。
      // 修法改成两道判据（都不再只看面积）：
      //   ① 细长 = 笔画：最长边 ≥ 5*ss 且面积 ≥ 4*ss²，一律当笔画碎段保留（stats.rescued）；
      //   ② 孤立 = 碎屑：只有方圆 3*ss 内找不到"比自己大 3 倍"的成分，才算真杂点删掉。
      //      贴着别的笔画的碎点（断口、编号小段）一律留，避免"越清越碎"。
      var minDim = 5 * ss, rescued = 0, linked2 = 0, gapP = 3 * ss;
      for (var c = 1; c <= lab.count; c++) {
        if (lab.areas[c] >= minArea) { keep[c] = 1; stats.kept++; continue; }
        var b0 = lab.boxes[c], bw0 = b0[2] - b0[0] + 1, bh0 = b0[3] - b0[1] + 1;
        if (Math.max(bw0, bh0) >= minDim && lab.areas[c] >= 4 * ss * ss) { keep[c] = 1; rescued++; continue; }
        var ax0 = b0[0] - gapP < 0 ? 0 : b0[0] - gapP, ay0 = b0[1] - gapP < 0 ? 0 : b0[1] - gapP;
        var ax1 = b0[2] + gapP >= w ? w - 1 : b0[2] + gapP, ay1 = b0[3] + gapP >= h ? h - 1 : b0[3] + gapP;
        var near = false;
        for (var yy0 = ay0; yy0 <= ay1 && !near; yy0++) {
          var ro = yy0 * w;
          for (var xx0 = ax0; xx0 <= ax1; xx0++) {
            var li = lab.labels[ro + xx0];
            if (li && li !== c && lab.areas[li] >= lab.areas[c] * 3) { near = true; break; }
          }
        }
        if (near) { keep[c] = 1; linked2++; continue; }
        stats.removed++;
      }
      stats.rescued = rescued;
      stats.linked = linked2;
      for (i = 0; i < n; i++) {
        if (bin[i] && !keep[lab.labels[i]]) alpha[i] = 0;
      }

      // 小洞填充（墨点空洞、扫描噪点），小于阈值的内部空洞补实
      var fillMark = null;   // 记录"这一像素是补出来的（原本是纸）"，输出时不能沿用纸色
      if (o.fillHoles) {
        fillMark = new Uint8Array(n);
        var bg = new Uint8Array(n);
        for (i = 0; i < n; i++) bg[i] = alpha[i] > 0.28 ? 0 : 1;
        var lb = label(bg, w, h);
        // 阈值要低于"汉字内部的小空白"（细笔画小字里这些空只有几个像素），
        // 否则小章上的字会被糊成实心块：按 despeckle 档位只放到 ~70px(2×)
        var holeMax = (4 + Math.round(o.despeckle / 100 * 30)) * ss * ss;
        var fill = new Uint8Array(lb.count + 1);
        // 局部墨量：用来判断"这个空洞是不是真的被实心墨包住"
        var binF = new Float32Array(n);
        for (i = 0; i < n; i++) binF[i] = bin[i] ? 1 : 0;
        var densB = boxMean(binF, w, h, 4 * ss);
        // 一次 O(n) 前缀累加：每个空洞标签的 densB 之和 / 像素数。
        // 旧写法对每个空洞块再扫一遍全图（O(n×空洞块数)），整页票据图的空洞极多
        // （单张可达 2万~4万块），1.8k 图要十几秒、5.9k 图到分钟级；改成查表后整体 O(n)。
        var sumByLabel = new Float32Array(lb.count + 1);
        var cntByLabel = new Int32Array(lb.count + 1);
        for (i = 0; i < n; i++) {
          var lv = lb.labels[i];
          if (lv) { sumByLabel[lv] += densB[i]; cntByLabel[lv]++; }
        }
        for (var c2 = 1; c2 <= lb.count; c2++) {
          var box = lb.boxes[c2];
          var touchBorder = box[0] === 0 || box[1] === 0 || box[2] === w - 1 || box[3] === h - 1;
          if (touchBorder) continue;
          if (lb.areas[c2] <= holeMax) { fill[c2] = 1; stats.holes++; continue; }
          // 大一点的空洞：如果整个洞都被实心墨围着（平均局部墨量 > 0.70），也补实。
          // 这样"压在黑字上"压出来的洞、实拍墨团里的纸纤维洞能补掉，
          // 而"回"字内部的空白周围墨量低，不会被误填。
          if (lb.areas[c2] > n * 0.06) continue;
          var cc = cntByLabel[c2];
          if (cc && sumByLabel[c2] / cc > 0.70) { fill[c2] = 1; stats.holes++; }
        }
        for (i = 0; i < n; i++) {
          if (bg[i] && fill[lb.labels[i]]) { alpha[i] = 1; fillMark[i] = 1; }
        }
        // 逐像素补：整块都被实心墨包着（局部墨量很高）就不可能是纸面。
        // 但必须"这像素本身就沾了墨"（score 有值）：汉字的缝、字的内部空白
        // 也在实心墨包围里，光看局部墨量会把整块糊死（小图上的字就是这样粘成团）。
        for (i = 0; i < n; i++) {
          if (bg[i] && densB[i] > 0.80) {
            // 只有"这像素自己就有墨"才补，否则汉字的缝和内部空白会被补成一块
            var sOK = !inkMap || coreV <= 0 ? 1 : (inkMap[i] > coreV * 0.45 ? 1 : 0);
            if (sOK > 0.5) { alpha[i] = 1; fillMark[i] = 1; stats.holes++; }
          }
        }
      }
    }

    // 收锋/腐蚀/闭运算之前的快照：细结构（内弧、编号笔画）的"末端渐隐"全靠它还原。
    // 收锋曲线是按"实墨尺度"定的，末端 alpha 只有 0.2~0.4 的淡尾巴会被一刀切平，
    // 输出上就是"平切口 + 小翘角"（用户箭头指的就是这个）。
    var aPre = (o.endGuard === false) ? null : alpha.slice(0);

    // 补针孔：印面纸纤维留下的亮点用闭运算封掉，顺带把轮廓的小锯齿抹平（半径按超采样比例）
    // closeK：小图（笔画只有 2-3px）必须把半径压小，否则汉字的细缝被糊死、字糊成块
    var closeR = Math.max(0, Math.round(ss * (o.closeK === undefined ? 1 : o.closeK)));
    if (ss > 0 && closeR > 0) alpha = minFilter(maxFilter(alpha, w, h, closeR), w, h, closeR);
    // 柔化轮廓：超采样下先做一次轻模糊再走收锋曲线，边缘台阶就没了，过渡也变柔
    if (o.softEdge !== false) { alpha = boxMean(alpha, w, h, Math.max(1, Math.round(ss * 0.8))); }

    // 边缘收锋：砍掉外沿的弱值糊边，同时把实的部分拉到不透明
    // 这一步解决"圆环外圈一圈半透明毛边"和"细笔画虚胖"
    //
    // 但要分两种像素走：贴着实心墨团的糊边要砍狠一点，孤立细笔画（编号、小字）
    // 周围根本没有实心墨，砍狠了整段就没了 —— 所以按局部墨量分两档。
    var crisp = clamp(o.crisp === undefined ? 45 : o.crisp, 0, 100) / 100;
    var dens = boxMean(alpha, w, h, 3 * ss);
    var lone = new Uint8Array(n);           // 1 = 孤立细笔画，走温和曲线
    for (i = 0; i < n; i++) {
      if (alpha[i] > 0.02 && dens[i] < 0.40) lone[i] = 1;
    }
    if (crisp > 0) {
      var c0 = 0.10 + crisp * 0.26;                 // 脚下砍到哪
      var c1 = Math.max(c0 + 0.12, 0.62 - crisp * 0.20);  // 上肩
      var g0 = c0 * 0.35, g1 = Math.max(g0 + 0.16, c1 * 0.68);  // 细笔画用的温和曲线
      for (i = 0; i < n; i++) {
        var av = alpha[i];
        if (av <= 0) continue;
        alpha[i] = lone[i] ? smoothstep(g0, g1, av) : smoothstep(c0, c1, av);
      }
    } else {
      for (i = 0; i < n; i++) {
        if (alpha[i] > 0 && alpha[i] < 0.12) alpha[i] = 0;
      }
    }

    // 笔画保真（自适应收锋）：按"笔画自身的峰值"归一化，再按比例收。
    // 模糊照片里同一根笔画的核心 0.9、边缘 0.5，这里把边缘压回去；整根都淡的章不受影响。
    var an = clamp(o.autoNarrow === undefined ? 70 : o.autoNarrow, 0, 100) / 100;
    // 小图（章本身只有两三百像素）笔画本来就一两像素，收狠了会断，按尺寸自动衰减。
    // 注意 w/h 这里是超采样后的尺寸，必须除掉 ss 才是"源图"的短边，
    // 否则 320px 的源图会被当成 640px，本该关掉的收窄还在以 0.54 的强度执行。
    an *= clamp((Math.min(w, h) / ss - 450) / 350, 0, 1);
    if (an > 0) {
      var lmax = maxFilter(alpha, w, h, 2 * ss);
      for (i = 0; i < n; i++) {
        if (lone[i]) {
          // 孤立细笔画：只做"按自身峰值提实"，不做收窄，保住笔画本身
          var lm = lmax[i];
          if (lm > 0.06) alpha[i] = Math.min(1, alpha[i] / lm * 1.25);
          continue;
        }
        alpha[i] = lmax[i] > 0.02 ? alpha[i] / lmax[i] : 0;
      }
      var n0 = 0.30 + an * 0.30, n1 = Math.min(0.99, n0 + 0.20);
      for (i = 0; i < n; i++) {
        if (alpha[i] <= 0) continue;
        if (lone[i]) continue;
        alpha[i] = smoothstep(n0, n1, alpha[i]);
      }
    }

    // 细线收边（编号 / 小字 / 细横竖）：模糊照片里 2px 的线被晕边撑成 5~6px 的一坨。
    // 做法按"局部峰值"做一次迟滞阈值（类似 Canny 的双阈值 + 连通保留）：
    //   · 相对峰值 ≥72% 的像素直接留实；
    //   · 42%~72% 只有和"实芯"连在一起才留（半透明），否则砍掉；
    //   · 低于 42% 全砍。
    // 这样数字能被收细，又不会像硬阈值那样把 1 收成两截。
    if (o.thinSharp !== false && inkMap && coreV > 0 && !o._clean && Math.min(w, h) / ss >= 560) {
      var smax2 = maxFilter(inkMap, w, h, 2 * ss);
      var smean2 = boxMean(inkMap, w, h, 4 * ss);
      var st = new Uint8Array(n);         // 0 砍 1 弱 2 强
      var weak = [];
      for (i = 0; i < n; i++) {
        if (alpha[i] <= 0) continue;
        var pk = smax2[i];
        if (pk < 0.15) continue;
        if (pk < smean2[i] * 1.75) continue;      // 实心墨团：峰值≈邻域均值，不动
        var rl = (inkMap[i] || 0) / pk;
        if (rl >= 0.72) st[i] = 2;
        else if (rl >= 0.42) { st[i] = 1; weak.push(i); }
      }
      // 从强芯向弱像素生长（8 邻域，迭代到稳定，最多 3 轮）
      for (var it = 0; it < 3; it++) {
        var changed = false;
        for (var wi = 0; wi < weak.length; wi++) {
          var q = weak[wi];
          if (st[q] !== 1) continue;
          var qx = q % w, qy = (q - qx) / w;
          for (var dy = -1; dy <= 1 && st[q] === 1; dy++) {
            for (var dx = -1; dx <= 1; dx++) {
              var nx2 = qx + dx, ny2 = qy + dy;
              if (nx2 < 0 || ny2 < 0 || nx2 >= w || ny2 >= h) continue;
              if (st[ny2 * w + nx2] === 2) { st[q] = 2; changed = true; break; }
            }
          }
        }
        if (!changed) break;
      }
      for (i = 0; i < n; i++) {
        if (st[i] === 2) continue;                 // 实芯：保持原样
        if (st[i] === 1 && alpha[i] > 0.30) alpha[i] = 0.30;   // 连着实芯的淡边：压成细边
        else if (st[i] === 0 && !lone[i]) {
          // 非线状结构里的低值像素不在这里砍，避免把实心区打出斑点
        }
      }
    }

    // 微笔画通道（小字 / 编号 / 细横竖）：照片里 1~2px 的小字，超采样时被双线性
    // 插值抹平，字与字之间那道 1px 的缝就没了；全局参数一收边，它们就被连成一条红杠。
    // 这里对 ink 图做"反锐化"（unsharp）把被抹平的缝重新拉开，再按相对峰值卡阈值，
    // 只往下压不再往上放 —— 所以只会把粘连处切开，不会平白长出白边。
    // 判据用"局部峰值远高于邻域均值"来区分小笔画与实心墨团（星、粗环），实心区不动。
    if (o.microStroke !== false && inkMap && coreV > 0 && !o._clean && !o.repairStipple) {
      var msK = o.microK === undefined ? 1.2 : o.microK;
      var msR = Math.max(1, Math.round(1.2 * ss));
      var msBase = boxMean(inkMap, w, h, msR);
      var msSh = new Float32Array(n);
      for (i = 0; i < n; i++) {
        var msv = inkMap[i] + msK * (inkMap[i] - msBase[i]);
        msSh[i] = msv > 0 ? msv : 0;
      }
      var msPk = maxFilter(msSh, w, h, 2 * ss);
      var msPk0 = maxFilter(inkMap, w, h, 2 * ss);
      var msMean = boxMean(inkMap, w, h, 4 * ss);
      var msSolid = boxMean(alpha, w, h, 6 * ss);      // 邻域已经"实心"（星、粗环、大墨块）→ 一律不动
      for (i = 0; i < n; i++) {
        if (alpha[i] <= 0) continue;
        if (msSolid[i] > 0.80) continue;
        var pk0 = msPk0[i];
        if (pk0 < 0.12) continue;
        if (pk0 < msMean[i] * 1.6) continue;          // 实心墨团：不动
        var mrel = msSh[i] / (msPk[i] || 1);
        var ma = smoothstep(0.55, 0.95, mrel) * (pk0 > 0.5 ? 1 : 0.94);
        // 只收不放：这里不要再叠加任何"不透明下限"。旧版给了一个 0.62 的 floor，
        // 结果是把细笔画的淡边整体抬到 62%（粉光晕），与"切开粘连"的初衷相反。
        // 需要保留一点底线时由 o.microFloor 显式指定，默认 0。
        var msFl = clamp(o.microFloor === undefined ? 0 : o.microFloor, 0, 1);
        if (msFl > 0) ma = msFl + (1 - msFl) * ma;
        if (ma < alpha[i]) alpha[i] = ma;             // 只收不放
      }
    }

    // 笔画粗细微调：负值收 1~2px（照片糊开的笔画收回来），正值放粗
    var wgt = clamp(o.weight || 0, -100, 100);
    if (wgt < -10) {
      var wr = (wgt <= -55 ? 2 : 1) * ss;
      alpha = minFilter(alpha, w, h, wr);
      for (i = 0; i < n; i++) alpha[i] = alpha[i] > 0 ? smoothstep(0.16, 0.44, alpha[i]) : 0;
    } else if (wgt > 10) {
      var wr2 = (wgt >= 55 ? 2 : 1) * ss;
      alpha = maxFilter(alpha, w, h, wr2);
      for (i = 0; i < n; i++) alpha[i] = alpha[i] > 0 ? smoothstep(0.32, 0.62, alpha[i]) : 0;
    }

    // 笔画内心硬化：细笔画的中心常常只到 0.6~0.8 的不透明度，放大后笔画里透出纸色，
    // 看着就是"字肚子里一片白"。这里把中高不透明度往 1 推，边缘（<0.5）保持原样不动。
    // 但必须同时满足"这像素真的有墨"：抗锯齿边缘上那圈淡粉像素 alpha 也常在 0.5 以上，
    // 一律硬化会把它们变成不透明的白边（白底就是这么来的）。
    if (o.solidify !== false) {
      for (i = 0; i < n; i++) {
        var s1 = alpha[i];
        if (s1 > 0.5) {
          var d1 = (inkMap && coreV > 0) ? inkMap[i] / coreV : s1;
          if (d1 < 0.45) continue;
          var t1 = (s1 - 0.5) / 0.35;
          if (t1 > 1) t1 = 1;
          t1 = t1 * t1 * (3 - 2 * t1);
          t1 = t1 * (d1 > 0.8 ? 1 : (d1 - 0.45) / 0.35);
          alpha[i] = s1 + (1 - s1) * t1;
        }
      }
    }

    // 实心区补洞：整片都是墨的地方（五角星、墨团、压在黑字上的位置），
    // 中间漏出来的浅色纸纤维不该变成透明小孔。判据用"大窗口墨覆盖率"：
    // 星心覆盖率高 -> 补实；圆环里的纸面、字与字之间的空白覆盖率低 -> 不动。
    if (o.fillHoles) {
      var binA = new Float32Array(n);
      for (i = 0; i < n; i++) binA[i] = alpha[i] > 0.28 ? 1 : 0;
      var cov = boxMean(binA, w, h, 14 * ss);
      for (i = 0; i < n; i++) {
        if (alpha[i] < 0.85 && cov[i] > 0.72) {
          // 同上：必须自身有墨，否则汉字内部的空白会被一起补实糊成一团
          var sOK2 = !inkMap || coreV <= 0 ? 1 : (inkMap[i] > coreV * 0.45 ? 1 : 0);
          if (sOK2 > 0.5) {
            alpha[i] = 1;
            if (fillMark) fillMark[i] = 1;
            stats.holes++;
          }
        }
      }
    }
    // 小针孔收口（只在小图/白底净化时开）：小图笔画只有 1-2px，纸纤维亮点会把笔画
    // 打断成"红点+白点"，扫一眼就是脏。局部墨覆盖率高的小孔直接补实。
    if (o.pureInk !== false && o.fillHoles) {
      var binH = new Float32Array(n);
      for (i = 0; i < n; i++) binH[i] = alpha[i] > 0.5 ? 1 : 0;
      var covH = boxMean(binH, w, h, Math.max(2, 2 * ss));
      for (i = 0; i < n; i++) {
        if (alpha[i] < 0.6 && covH[i] > 0.88) { alpha[i] = 1; if (fillMark) fillMark[i] = 1; }
      }
    }

    // 抑制孤立噪点：淡淡的、四周也没有实墨的孤立像素（纸面杂色、缩略图插值噪），直接清掉。
    // 笔画边缘的柔过渡因为邻居有实墨，不会被误伤。
    var dnr = boxMean(alpha, w, h, 2 * ss);
    for (i = 0; i < n; i++) {
      if (alpha[i] > 0 && alpha[i] < 0.75 && dnr[i] < 0.35) alpha[i] = 0;
    }

    // 圆外清场：把圆环以外的渗墨、手抹痕迹、双线外的影清掉（方章不成圈会自动跳过）
    var trimLv = clamp(o.circleTrim === undefined ? 60 : o.circleTrim, 0, 100);
    if (trimLv > 0) {
      var trimInfo = radialTrim(alpha, w, h, trimLv);
      if (trimInfo) {
        stats.trimR = trimInfo.r; stats.trimCleared = trimInfo.cleared;
        stats.trimCx = trimInfo.cx; stats.trimCy = trimInfo.cy;
        stats.trimR50 = trimInfo.r50;
      }
    }

    // 环外小碎块：双线外圈被打散后剩下的碎点、纸屑、手抹痕迹的残余，
    // 它们常常"浮"在外环上方，看着像多出来的一笔（用户箭头指的那处）。
    // 只清"整个都在主环之外 + 面积很小"的连通块：双线外圈是长弧、面积远大于阈值，不会被误删。
    if (trimLv > 0 && stats.trimR > 4 && stats.trimCx !== undefined) {
      var binX = new Uint8Array(n);
      for (i = 0; i < n; i++) binX[i] = alpha[i] > 0.22 ? 1 : 0;
      var lbX = label(binX, w, h), cxX = stats.trimCx, cyX = stats.trimCy;
      var minRX = new Float32Array(lbX.count + 1);
      for (var cX = 1; cX <= lbX.count; cX++) minRX[cX] = 1e9;
      for (i = 0; i < n; i++) {
        var lX = lbX.labels[i];
        if (!lX) continue;
        var dxX = i % w - cxX, dyX = Math.floor(i / w) - cyX;
        var dX = Math.sqrt(dxX * dxX + dyX * dyX);
        if (dX < minRX[lX]) minRX[lX] = dX;
      }
      var specMax = Math.max(28 * ss * ss, Math.round(n * 0.0006));
      var specN = 0;
      for (i = 0; i < n; i++) {
        var lX2 = lbX.labels[i];
        if (!lX2 || !binX[i]) continue;
        if (lbX.areas[lX2] < specMax && minRX[lX2] > stats.trimR) { alpha[i] = 0; specN++; }
      }
      if (specN) stats.ringSpecks = specN;
    }

    // 弱小字回捞：编号 / 备案号 / 日期这类"很淡的小字"，全局阈值是按正文定的，
    // 只有正文 20~40% 浓度的字会被整段丢掉 —— 表现就是"章是完整的，编号没了"。
    // 这里用一条很低的阈值专门找"小而紧凑、又在章体内部"的连通块（字），
    // 再按它自身的墨浓度把 alpha 恢复回来；纸屑、噪点因为没有字的尺寸/形状被排除。
    if (o.rescueFaint !== false && inkMap && coreV > 0) {
      var rfLv = clamp(o.rescueLevel === undefined ? 60 : o.rescueLevel, 0, 100);
      var rT = Math.max(0.02, coreV * (0.10 + (100 - rfLv) / 100 * 0.22));
      var rCap = coreV * 0.85;
      var binR = new Uint8Array(n), anyR = 0;
      for (i = 0; i < n; i++) {
        if (alpha[i] < 0.42 && inkMap[i] > rT && inkMap[i] < rCap) { binR[i] = 1; anyR++; }
      }
      if (anyR) {
        var lbR = label(binR, w, h), keepR = 0;
        var D2 = stats.trimR ? stats.trimR * 2 : 0;
        for (var cR = 1; cR <= lbR.count; cR++) {
          var bR = lbR.boxes[cR];
          var bwR = bR[2] - bR[0] + 1, bhR = bR[3] - bR[1] + 1;
          if (lbR.areas[cR] < 8 * ss) continue;                      // 太小：纸屑、噪点
          if (bhR < 3 * ss || bwR < 2 * ss) continue;
          if (D2 > 0 && (bwR > D2 * 0.16 || bhR > D2 * 0.16)) continue;  // 太大：正文 / 笔画本体，不归这条通道
          if (D2 > 0 && stats.trimCx !== undefined) {                // 只在章体内部捞，圆外的手抹痕迹不要
            var mxR = (bR[0] + bR[2]) / 2 - stats.trimCx, myR = (bR[1] + bR[3]) / 2 - stats.trimCy;
            if (Math.sqrt(mxR * mxR + myR * myR) > D2 * 0.495) continue;
          }
          var pkR = 0, yy0, xx0;
          for (yy0 = bR[1]; yy0 <= bR[3]; yy0++) {
            for (xx0 = bR[0]; xx0 <= bR[2]; xx0++) {
              var iR0 = yy0 * w + xx0;
              if (inkMap[iR0] > pkR) pkR = inkMap[iR0];
            }
          }
          if (pkR <= 0) continue;
          // 按"这颗字自己的峰值"归一化再补：不同字淡得不一样，用全局阈值一定有的丢、有的糊。
          // 注意：只能写"这个连通块自己覆盖到的像素"。按整块 bbox 写会把块内的纸面也
          // 抬到 0.18，输出上就是一格一格的淡红方块（椭圆章 L4/L5 实测）。
          var loR = pkR * 0.30, hiR = pkR * 0.72, loHard = pkR * 0.16;
          for (var yyR = bR[1]; yyR <= bR[3]; yyR++) {
            for (var xxR = bR[0]; xxR <= bR[2]; xxR++) {
              var iR = yyR * w + xxR;
              if (lbR.labels[iR] !== cR) continue;
              var sR = inkMap[iR];
              if (sR < loHard) continue;
              var aSet = 0.18 + 0.74 * smoothstep(loR, hiR, sR);
              if (aSet > alpha[iR]) alpha[iR] = aSet;
            }
          }
          keepR++;
        }
        if (keepR) stats.rescue = keepR;
      }
    }

    // 小字整块重归一化（默认开，o.smallTextBoost === false 可关）：
    // 编号 / 日期 / 小方章里的字，全局阈值只让它们的"芯"过，边缘半透明 → 出来是忽粗忽细的细丝。
    // 这里按连通块自己的峰值整块抬到 0.42~1.0，形状由连通块本身保证（不按外接框写）。
    if (o.smallTextBoost !== false && inkMap && coreV > 0) {
      var sT = Math.max(0.02, coreV * 0.12);
      var binS = new Uint8Array(n), anyS = 0;
      for (i = 0; i < n; i++) { if (inkMap[i] > sT) { binS[i] = 1; anyS++; } }
      if (anyS) {
        var lbS = label(binS, w, h), keepS = 0;
        var DS = stats.trimR ? stats.trimR * 2 : 0;
        for (var cS = 1; cS <= lbS.count; cS++) {
          var bS = lbS.boxes[cS];
          var bwS = bS[2] - bS[0] + 1, bhS = bS[3] - bS[1] + 1;
          if (bhS < 2 * ss || bwS < 2 * ss) continue;
          if (DS > 0 && (bhS > DS * 0.09 || bwS > DS * 0.22)) continue;   // 只接小字，正文/环不进来
          if (lbS.areas[cS] < 6 * ss) continue;
          var pkS = 0, yyS, xxS;
          for (yyS = bS[1]; yyS <= bS[3]; yyS++) {
            for (xxS = bS[0]; xxS <= bS[2]; xxS++) {
              var iS0 = yyS * w + xxS;
              if (inkMap[iS0] > pkS) pkS = inkMap[iS0];
            }
          }
          if (pkS < coreV * 0.22) continue;      // 太淡的纸噪不算字
          // 按"这颗字自己的峰值"归一，保留笔画内部的浓淡（之前给 0.42 的不透明底线，
          // 结果每颗字外面镶一圈粉光晕：小字四周的抗锯齿/JPEG 振铃全被抬到 42%）。
          var gS = o.smallTextGain === undefined ? 1.22 : o.smallTextGain;
          for (yyS = bS[1]; yyS <= bS[3]; yyS++) {
            for (xxS = bS[0]; xxS <= bS[2]; xxS++) {
              var iS = yyS * w + xxS;
              if (lbS.labels[iS] !== cS) continue;
              var relS = inkMap[iS] / pkS;
              if (relS < 0.10) continue;                 // 连"字边"都算不上的淡振铃不补
              var aS = Math.min(1, relS * gS);
              aS = aS * aS * (3 - 2 * aS) * 0.15 + aS * 0.85;   // 轻微抬中段，别把边缘拉硬
              if (aS > alpha[iS]) alpha[iS] = aS;
            }
          }
          keepS++;
        }
        if (keepS) stats.smallText = keepS;
      }
    }

    // 小字实心化 + 断口连线：编号/备案号这类字放大后是一串"点"，
    // 平涂会变成忽粗忽细的虚边。只挑远小于正文的小连通块处理，正文/环/星不动。
    if (o.smallTextConnect && !o._clean && inkMap && coreV > 0) {
      var csD = stats.trimR ? stats.trimR * 2 : 0;
      // 单位是"源图像素"，乘 ss 换到超采样坐标
      var csR = Math.max(1, Math.round((o.smallTextR === undefined ? 1 : o.smallTextR) * ss));
      var cs = connectSmallText(alpha, w, h, ss, csD, csR);
      if (cs) stats.smallConnect = cs;
    }

    // 编号带通道：编号/备案号这类 1~2px 小字，单独用低门控 + 局部峰值重算，
    // 只改这一条带，带外不动；识别不到带就跳过（其余图零变化）
    if (o.codeBand === true) {          // 默认关：按位置找"编号带"对小图误命中率高，用 microStroke 的结构判据更稳
      var cb = codeBandPass(alpha, inkMap, w, h, ss, coreV, stats);
      if (cb) stats.codeBand = { count: cb.count, touched: cb.touched };
    }

    // 圆环补全：点状/褪色印泥打出来的章，圆环总在最淡的那几段断开，
    // 抠出来就是"一个缺口的圈"，一眼就不像完整的章。
    // 印章的外圆是几何圆：先量出环的实际内外半径和"成圈覆盖率"，
    // 只有覆盖率够高（确实是一个圆环）才沿拟合圆把缺的那几段补上，方章/异形章不动。
    if (o.completeRing && stats.trimR > 4 && stats.trimCx !== undefined) {
      var ringDone = completeRing(alpha, w, h, stats.trimCx, stats.trimCy, stats.trimR);
      if (ringDone) stats.ringFill = ringDone;
    }

    // ④ 印泥均匀化：局部自适应拉伸，只作用在 alpha 区的墨（不动纸面）。
    // 环外小碎块（最后一道）：圆外清场是在"回捞小字/重归一"之前做的，
    // 回捞和小字通道会把环外那些淡碎点重新抬起来 —— 输出上就是"章外面浮着几笔"。
    // 两步：① 先把环外"淡连接"掐断（alpha<0.60），碎点跟主环断开；
    //       ② 再把"整个都在环外 + 面积很小"的碎块整块清掉。
    if (o.circleTrim !== 0 && stats.trimR > 4 && stats.trimCx !== undefined) {
      var Rout2 = stats.trimR + 2, cX0 = stats.trimCx, cY0 = stats.trimCy;
      for (i = 0; i < n; i++) {
        if (alpha[i] <= 0 || alpha[i] >= 0.60) continue;
        var dxY0 = i % w - cX0, dyY0 = Math.floor(i / w) - cY0;
        if (dxY0 * dxY0 + dyY0 * dyY0 > Rout2 * Rout2) alpha[i] = 0;
      }
      var binY = new Uint8Array(n);
      for (i = 0; i < n; i++) binY[i] = alpha[i] > 0.35 ? 1 : 0;
      var lbY = label(binY, w, h);
      var minRY = new Float32Array(lbY.count + 1);
      for (var cY = 1; cY <= lbY.count; cY++) minRY[cY] = 1e9;
      for (i = 0; i < n; i++) {
        var lY = lbY.labels[i];
        if (!lY) continue;
        var dxY = i % w - cX0, dyY = Math.floor(i / w) - cY0;
        var dY = Math.sqrt(dxY * dxY + dyY * dyY);
        if (dY < minRY[lY]) minRY[lY] = dY;
      }
      var specMax2 = Math.max(80, Math.round(n * 0.0012));
      var specN2 = 0;
      for (i = 0; i < n; i++) {
        var lY2 = lbY.labels[i];
        if (!lY2 || !binY[i]) continue;
        // 只在主环之外（留 3px 余量给环自己的毛边），整块都在外才删
        if (lbY.areas[lY2] < specMax2 && minRY[lY2] > stats.trimR + 3) { alpha[i] = 0; specN2++; }
      }
      if (specN2) stats.ringSpecks = (stats.ringSpecks || 0) + specN2;
    }

    // 端头保护（细结构豁免）：收锋、腐蚀、闭运算都是按"实墨尺度"干的，
    // 一根本来只有 2~3px 宽的内弧/编号笔画，末端那 2~3px 淡尾巴会被整段切掉，
    // 输出上就是"平切口"或"翘起来的小钩"。这里把"笔画的末端"找出来
    // （二值化后 3×3 邻域里墨像素 ≤2 的像素 = 端点），再在端点周围小范围
    // 把收锋前的原始 alpha 还回去，末端就恢复成源图那种渐隐。
    if (aPre) {
      var epB = new Uint8Array(n), ep = new Uint8Array(n), epN = 0;
      for (i = 0; i < n; i++) epB[i] = alpha[i] > 0.30 ? 1 : 0;
      for (var ey = 1; ey < h - 1; ey++) {
        for (var ex = 1; ex < w - 1; ex++) {
          var ei = ey * w + ex;
          if (!epB[ei]) continue;
          var nb = epB[ei - 1] + epB[ei + 1] + epB[ei - w] + epB[ei + w]
            + epB[ei - w - 1] + epB[ei - w + 1] + epB[ei + w - 1] + epB[ei + w + 1];
          if (nb <= 2) { ep[ei] = 1; epN++; }
        }
      }
      if (epN) {
        var epR = Math.max(1, Math.round(1.5 * ss));
        var epCount = 0;
        for (var yEp = 0; yEp < h; yEp++) {
          for (var xEp = 0; xEp < w; xEp++) {
            var iEp = yEp * w + xEp;
            if (!ep[iEp]) continue;
            for (var dyE = -epR; dyE <= epR; dyE++) {
              var nyE = yEp + dyE;
              if (nyE < 0 || nyE >= h) continue;
              for (var dxE = -epR; dxE <= epR; dxE++) {
                var nxE = xEp + dxE;
                if (nxE < 0 || nxE >= w) continue;
                var qi = nyE * w + nxE;
                var av2 = aPre[qi];
                if (av2 < 0.06 || av2 <= alpha[qi]) continue;
                // 只还"淡尾巴"：最多到 0.52，免得把端点周围又糊成实心
                var back = av2 * 0.60;
                if (back > 0.52) back = 0.52;
                if (back > alpha[qi]) { alpha[qi] = back; epCount++; }
              }
            }
          }
        }
        stats.endGuard = epN;
        if (epCount) stats.endPx = epCount;
      }
    }

    // 标准透明章（对齐 WPS / 电子章素材的观感）：把 alpha 收成"内部实心 + 1px 抗锯齿边"。
    // 放在所有形态学之后、输出之前，只做一次，专门解决两件事：
    //   1) 章内半透明纸纹/灰雾 → 低于 flatLo 的一律归零，章内只剩实墨；
    //   2) 细笔画/编号放大后重心不足、边缘一层层变淡 → 统一到实心，再靠 1 个像素的过渡带抗锯齿。
    // 颜色平涂由 colorize=100 完成，所以这档出来是"纯色实心 + 柔边"，不是"半透明印泥"。
    if (o.flatInk) {
      // 干净素材（电子章/矢量出图/白底截图）的 alpha 本身就是锐的、笔画只有 1~2px，
      // 用同一套硬阈值会把细环切成一截截。这种图只做"很轻的一致性收拢"，
      // 主要靠 colorize 平涂；粗糙照片才用"内部实心"的强档。
      var fLo = o._clean
        ? clamp(o.flatCleanLo === undefined ? 0.18 : o.flatCleanLo, 0.02, 0.96)
        : clamp(o.flatLo === undefined ? 0.42 : o.flatLo, 0.02, 0.96);
      var fHi = o._clean
        ? clamp(o.flatCleanHi === undefined ? 0.46 : o.flatCleanHi, fLo + 0.02, 1)
        : clamp(o.flatHi === undefined ? 0.74 : o.flatHi, fLo + 0.02, 1);
      // 阈值前先取邻域最大值：1~2px 的细环/编号在阈值化时容易断成虚线。
      // 干净素材（笔画本身就只有 1~2px）需要 0.6px 的邻域保护；
      // 糊照片默认 0（不额外加粗，避免字糊成一坨）。
      var growBase = o._clean
        ? (o.flatCleanGrow === undefined ? 0.6 : o.flatCleanGrow)
        : (o.flatGrow === undefined ? 0 : o.flatGrow);
      var fR = Math.max(0, Math.round(growBase * ss));
      var fSrc = fR > 0 ? maxFilter(alpha, w, h, fR) : alpha;
      for (i = 0; i < n; i++) {
        var fa = fSrc[i];
        if (fa <= 0) continue;
        alpha[i] = smoothstep(fLo, fHi, fa);
      }
      stats.flat = true;
    }

    // 指纹/印泥团等章内大块实心污渍：放在平涂之后（此时 alpha 已收成实心，
    // 指纹块的"胖实心"特征最明显），输出之前。
    if (o.blobReject && !o._clean) {
      var brD = stats.trimR ? stats.trimR * 2 : 0;
      var brN = rejectInkBlobs(alpha, w, h, ss, brD, stats.trimCx, stats.trimCy, stats.trimR || 0);
      if (brN) stats.blobRej = brN;
    }

    // 末道碎点清理：去杂点是在流程开头做的，后面的细笔画回捞、小字连线、平涂、
    // 收边（weight 负值时先 minFilter 再硬阈值）又会补回/切出一堆孤立小点。
    // 第一版做成"小且矮就删"，结果把汉字的斜笔画碎段也删了 —— 越改越碎（实测 A 图 6 处断笔）。
    // 现在加一道"孤立判据"：只有离任何更大结构都超过 5px 的才叫碎屑；
    // 贴着别的笔画的碎段（斜撇、编号断点）一律留。
    if (o.finalClean !== false) {
      var fb = new Uint8Array(n), fi = 0;
      for (i = 0; i < n; i++) { fb[i] = alpha[i] > 0.45 ? 1 : 0; if (fb[i]) fi++; }
      if (fi) {
        var flab = label(fb, w, h);
        var fmax = Math.max(12 * ss * ss, Math.min(Math.round(n * 0.00012), 120 * ss * ss));
        var fdim = 11 * ss;
        var gapPx = 5 * ss;
        var fkill = new Uint8Array(flab.count + 1), fk = 0;
        for (var fc = 1; fc <= flab.count; fc++) {
          var fa2 = flab.areas[fc], fb0 = flab.boxes[fc];
          var fw = fb0[2] - fb0[0] + 1, fh = fb0[3] - fb0[1] + 1;
          if (fa2 > fmax || Math.max(fw, fh) > fdim) continue;      // 够大/够长：不是碎屑
          // 孤立判据：膨胀 bbox 内有没有"比自己大 3 倍以上"的别的成分
          var x0 = Math.max(0, fb0[0] - gapPx), y0 = Math.max(0, fb0[1] - gapPx);
          var x1 = Math.min(w - 1, fb0[2] + gapPx), y1 = Math.min(h - 1, fb0[3] + gapPx);
          var linked = false;
          for (var yy2 = y0; yy2 <= y1 && !linked; yy2++) {
            var rowOff = yy2 * w;
            for (var xx2 = x0; xx2 <= x1; xx2++) {
              var lb2 = flab.labels[rowOff + xx2];
              if (lb2 && lb2 !== fc && flab.areas[lb2] >= fa2 * 3) { linked = true; break; }
            }
          }
          if (!linked) { fkill[fc] = 1; fk++; }
        }
        if (fk) {
          for (i = 0; i < n; i++) { var fl = flab.labels[i]; if (fl && fkill[fl]) alpha[i] = 0; }
          stats.finalSpecks = fk;
        }
      }
    }

    // 输出：标准档保持"电子章鲜红"观感——#cf0f1c 是约定俗成的透明章红；实测直接取原图浓墨会偏暗、
    // 把干净的电子章也染成酒红（回归）。所以只有保真系档（faithful/refix）才用"从原章提取的浓印色"。
    var seal = hexToRgb(o.sealColor);
    var isBlu3 = o.colorMode === 'blue' || o._mode === 'blue';
    if (isBlu3 && (!o.sealColorCustom)) seal = hexToRgb(o.blueSealColor || '#1a44b4');
    var mixF = clamp(o.colorize / 100, 0, 1);
    // 纸色取值：ctx.paper 是 paperMap 生成的网格对象（不是逐像素数组），必须插值取
    var pMap = (ctx && ctx.paper) ? ctx.paper : null;
    function paperLum(i) {
      if (!pMap) return 248;
      if (typeof pMap.grid === 'object') return paperAt(pMap, w, i % w, Math.floor(i / w));
      var v0 = pMap[i];
      return typeof v0 === 'number' && isFinite(v0) ? v0 : 248;
    }
    var rgba = new Uint8ClampedArray(n * 4);
    var p = 0, inkPx = 0;
    for (i = 0; i < n; i++, p += 4) {
      var a2 = alpha[i];
      var r2 = data[p], g2 = data[p + 1], b2 = data[p + 2];
      // 去纸色（unpremultiply）：半透明像素 = 印油 × 覆盖度 + 纸色 × (1-覆盖度)。
      // 不还原的话，覆盖度只有 0.5 的笔画看着就是"粉白"，放大后字肚子里一片白 —— 就是用户说的白底。
      // 覆盖度取 alpha 和墨浓度里更大的那个：JPEG 小图里笔画心往往"alpha 满、颜色淡"，
      // 光靠 alpha 判断不出来，必须看墨浓度。
      if (o.deink !== false && a2 > 0.05 && (a2 < 0.985 || (inkMap && coreV > 0 && inkMap[i] < coreV * 0.95))) {
        var dens = (inkMap && coreV > 0) ? clamp(inkMap[i] / coreV, 0, 1) : a2;
        var cov = a2 > dens * 0.92 ? a2 : dens * 0.92;
        if (cov < 0.985 && cov > 0.05) {
          var pa = 1 - cov;
          var pl = paperLum(i);
          var nr = (r2 - pl * pa) / cov;
          var ng = (g2 - pl * pa) / cov;
          var nb = (b2 - pl * pa) / cov;
          r2 = nr < 0 ? 0 : nr > 255 ? 255 : nr;
          g2 = ng < 0 ? 0 : ng > 255 ? 255 : ng;
          b2 = nb < 0 ? 0 : nb > 255 ? 255 : nb;
        }
      }
      // 补出来的像素（原本是纸纤维/纸色），颜色不能沿用纸色，否则就是"字肚子里一片白"。
      // 直接吃满印色。
      if (fillMark && fillMark[i]) {
        a2 = 1;
        r2 = seal[0]; g2 = seal[1]; b2 = seal[2];
      }
      // 白底净化（按颜色反解出"这一像素到底有多少印油"）：
      // 小图/JPEG 上细笔画只有 1-2px，源像素往往是"纸色掺了大半"的淡粉，
      // 之前靠 alpha 判不出来（形态学会把这里的 alpha 顶到 255），放大后就是一片白。
      // 做法：把像素颜色投影到 纸色→印色 这条线上，得到混合比例 t，
      // t 够大就是真墨（拉满不透明、颜色校正到印色），t 很小就是纸（放透明）。
      if (o.pureInk !== false && a2 > 0.12 && !stats.faint) {
        var pl0 = paperLum(i);
        if (pl0 > 24) {
          var dr0 = seal[0] - pl0, dg0 = seal[1] - pl0, db0 = seal[2] - pl0;
          var dd0 = dr0 * dr0 + dg0 * dg0 + db0 * db0;
          if (dd0 > 4000) {
            var vr0 = r2 - pl0, vg0 = g2 - pl0, vb0 = b2 - pl0;
            var t0 = (vr0 * dr0 + vg0 * dg0 + vb0 * db0) / dd0;
            if (t0 < 0) t0 = 0;
            if (t0 > 1) t0 = 1;
            var need = clamp(t0 / 0.30, 0, 1);
            // 只在"本来就是实墨"的像素上补实；这版默认不改 alpha（改 alpha 会在小图上
            // 把字缝糊死、还容易补出花斑），只把颜色校正回印色
            if (o.pureInkGain === true && a2 > 0.7 && need > a2) a2 = need;
            var cf = a2 > 0.7 ? clamp((t0 - 0.12) / 0.25, 0, 1) : 0; // 墨色校正：只修实墨
            cf = cf * cf * (3 - 2 * cf);
            r2 = Math.round(r2 * (1 - cf) + seal[0] * cf);
            g2 = Math.round(g2 * (1 - cf) + seal[1] * cf);
            b2 = Math.round(b2 * (1 - cf) + seal[2] * cf);
          }
        }
      }
      if (mixF > 0 && a2 > 0) {
        // 边缘像素更狠地归一化：半透明的地方往往是纸色渗进来，留着就是脏边
        var f = Math.min(1, mixF * (1 + (1 - a2) * 0.75));
        // 实心墨必须吃满印色：不然压在黑字上/纸纤维的位置会留下深色小点（星里那些黑渣）
        // 再按"这像素到底有多少墨"补一道：淡墨/纸色渗边的像素颜色本身偏白，
        // 只归一化 75% 会留下一条粉色光晕，这里让它直接吃满印色。
        if (inkMap && coreV > 0) {
          var solidT = clamp(inkMap[i] / (coreV * 1.05), 0, 1);
          f = f + (1 - f) * (1 - solidT);
        }
        r2 = Math.round(r2 * (1 - f) + seal[0] * f);
        g2 = Math.round(g2 * (1 - f) + seal[1] * f);
        b2 = Math.round(b2 * (1 - f) + seal[2] * f);
      }
      rgba[p] = r2; rgba[p + 1] = g2; rgba[p + 2] = b2;
      rgba[p + 3] = Math.round(a2 * 255);
      if (a2 > 0.28) inkPx++;
    }

    // 平涂均匀化（强平涂档用）：把墨按量提实并统一成印色，消掉字里的斑驳/深浅不一，
    // 得到"涂得均匀"的实心章。印色默认从本图浓墨提取（贴原章），提取不到回退标准印色。
    if (o.solidUniform) {
      var suSeal = (o.sealColorCustom || o.sealColorStandard) ? seal : (pickSealColor(data, alpha, w, h, isBlu3 ? 'blue' : 'red') || seal);
      applyFaithPush(alpha, rgba, w, h, suSeal, o.solidUniformLo, o.solidUniformHi, o.solidUniformTint);
    }

    var alphaOut = new Uint8ClampedArray(n);
    for (i = 0; i < n; i++) alphaOut[i] = Math.round(alpha[i] * 255);

    // 智能补环：在 alpha/颜色都已定稿之后做，才能"章内取色"（用本图真实印色填缺失弧段）
    if (o.smartRing) {
      var smartRing = smartRingFill(rgba, alpha, w, h, stats.trimCx, stats.trimCy, stats.trimR);
      if (smartRing) {
        stats.smartRing = smartRing;
        for (i = 0; i < n; i++) alphaOut[i] = Math.round(alpha[i] * 255);
      }
    }
    // 智能补星：同样在颜色定稿后做，用星内实时印色补五角星缺角/白缝
    if (o.smartStar) {
      var smartStar = smartStarFill(rgba, alpha, w, h, stats.trimCx, stats.trimCy, stats.trimR);
      if (smartStar) {
        stats.smartStar = smartStar;
        for (i = 0; i < n; i++) alphaOut[i] = Math.round(alpha[i] * 255);
      }
    }
    // 智能补字：文字带切向极细断笔补齐（在颜色定稿后做，用文字带实时印色）
    if (o.smartText) {
      var smartText = smartTextFill(rgba, alpha, w, h, stats.trimCx, stats.trimCy, stats.trimR);
      if (smartText) {
        stats.smartText = smartText;
        for (i = 0; i < n; i++) alphaOut[i] = Math.round(alpha[i] * 255);
      }
    }
    stats.inkRatio = n ? inkPx / n : 0;
    return { rgba: rgba, alpha: alphaOut, alphaFloat: alpha, stats: stats };
  }

  /* ---------------- 7. 主入口 ---------------- */

  /* 2× 双线性放大：小图直接抠，边缘全是 1px 台阶；放大后再算、最后缩回去，
     等于给轮廓做了 4 倍超采样，曲线自然变圆滑（和参考效果那种"柔边"一致）。 */
  function upscaleImage(imgData, ss) {
    var sw = imgData.width, sh = imgData.height, src = imgData.data;
    var dw = sw * ss, dh = sh * ss;
    var out = new Uint8ClampedArray(dw * dh * 4);
    var x, y, k, c;
    for (y = 0; y < dh; y++) {
      var fy = (y + 0.5) / ss - 0.5;
      var y0 = Math.floor(fy), wy = fy - y0, y1 = y0 + 1;
      if (y0 < 0) y0 = 0; if (y1 < 0) y1 = 0;
      if (y0 > sh - 1) y0 = sh - 1; if (y1 > sh - 1) y1 = sh - 1;
      for (x = 0; x < dw; x++) {
        var fx = (x + 0.5) / ss - 0.5;
        var x0 = Math.floor(fx), wx = fx - x0, x1 = x0 + 1;
        if (x0 < 0) x0 = 0; if (x1 < 0) x1 = 0;
        if (x0 > sw - 1) x0 = sw - 1; if (x1 > sw - 1) x1 = sw - 1;
        var i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4;
        var i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
        var p = (y * dw + x) * 4;
        for (k = 0; k < 4; k++) {
          c = src[i00 + k] * (1 - wx) * (1 - wy) + src[i10 + k] * wx * (1 - wy)
            + src[i01 + k] * (1 - wx) * wy + src[i11 + k] * wx * wy;
          out[p + k] = c;
        }
      }
    }
    return { width: dw, height: dh, data: out };
  }

  /* 缩回原尺寸：alpha 与颜色都按 2×2 面积平均（颜色按 alpha 加权，免得边缘发暗） */
  function downscaleResult(res, w, h, ss) {
    var W = w * ss;
    var a2 = res.alphaFloat, rgba2 = res.rgba;
    var out = new Uint8ClampedArray(w * h * 4), al = new Float32Array(w * h), ao = new Uint8ClampedArray(w * h);
    var x, y, i, j, sumA, r, g, b, cnt, p, q;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        sumA = 0; r = 0; g = 0; b = 0; cnt = 0;
        for (j = 0; j < ss; j++) {
          for (i = 0; i < ss; i++) {
            p = ((y * ss + j) * W + (x * ss + i));
            var av = a2[p];
            sumA += av; cnt++;
            if (av > 0) {
              q = p * 4;
              r += rgba2[q] * av; g += rgba2[q + 1] * av; b += rgba2[q + 2] * av;
            }
          }
        }
        var mean = sumA / cnt;
        var oi = y * w + x;
        al[oi] = mean;
        ao[oi] = Math.round(mean * 255);
        var q2 = oi * 4;
        if (sumA > 0.0001) {
          out[q2] = Math.round(r / sumA); out[q2 + 1] = Math.round(g / sumA); out[q2 + 2] = Math.round(b / sumA);
        } else {
          out[q2] = rgba2[(y * ss * W + x * ss) * 4];
          out[q2 + 1] = rgba2[(y * ss * W + x * ss) * 4 + 1];
          out[q2 + 2] = rgba2[(y * ss * W + x * ss) * 4 + 2];
        }
        out[q2 + 3] = ao[oi];
      }
    }
    return { rgba: out, alpha: ao, alphaFloat: al, stats: res.stats };
  }

  /* 碎点比例：点状/断续印泥打出来的章（喷墨、干印台、褪色老章）抠完会剩下
     一大堆 1~3px 的小碎块 —— 这就是"章不完整"的直接表现。
     统计"面积 ≤ 24px 的连通块占总墨量多少"，以及碎块个数。 */
  function fragOf(alphaFloat, w, h) {
    var n = w * h;
    var bin = new Uint8Array(n);
    var i;
    for (i = 0; i < n; i++) bin[i] = alphaFloat[i] > 0.25 ? 1 : 0;
    var lb = label(bin, w, h);
    var small = 0, smallPx = 0, total = 0;
    for (var c = 1; c <= lb.count; c++) {
      var a = lb.areas[c];
      total += a;
      if (a <= 24) { small++; smallPx += a; }
    }
    return { ratio: total ? smallPx / total : 0, small: small, total: total };
  }

  /* ---------------- 钢印（无色素压痕）专用路径 ----------------
   * 钢印不是"印油压在纸上"，是"金属模把纸压出凹凸"：整张图几乎没有彩色，
   * 靠红/蓝门控的经典路径会判成"没有墨"，输出一片空白（100 张测试集里 5 张全空）。
   * 这种图要换个物理量：不是"比纸红多少"，而是"偏离纸面亮度多少（亮棱 + 暗槽都算）"。
   * 所以单独走一条灰度浮雕路径：偏离量 → 局部归一到 0~1 → 软 alpha → 轻闭运算合拢双棱。
   */
  function chromaFrac(imgData) {
    var d = imgData.data, n = imgData.width * imgData.height;
    var step = Math.max(1, Math.round(n / 24000)), c = 0, tot = 0;
    for (var i = 0; i < n; i += step) {
      var p = i * 4, r = d[p], g = d[p + 1], b = d[p + 2];
      var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      if (mx - mn > 14) c++;
      tot++;
    }
    return tot ? c / tot : 0;
  }

  /* 判"这是不是钢印（无色素压痕）"。
   * 不能只看整图有没有彩色：泛黄的纸、牛皮纸、老照片本身整张都有色偏（实测 84/85 号
   * 钢印图的"有彩色像素"占比是 96%），只看颜色占比会把它们误判成红章。
   * 该看的是"**比纸暗的那些像素**有没有颜色"：
   *   · 红/蓝章：暗的地方就是印油，饱和度很高（0.4~0.8）；
   *   · 钢印：暗的地方是压痕的阴影，颜色和纸一样（饱和度 ≈ 0.02）。
   */
  function steelProbe(imgData) {
    var ch = buildChannels(imgData);
    var w = ch.w, h = ch.h, data = imgData.data;
    var pm = paperMap(ch.L, w, h, 28);
    var stepX = Math.max(1, Math.round(w / 300)), stepY = Math.max(1, Math.round(h / 300));
    var sum = 0, cnt = 0, colored = 0, strong = 0, veryDark = 0, total = 0;
    for (var y = 0; y < h; y += stepY) {
      for (var x = 0; x < w; x += stepX) {
        var i = y * w + x;
        total++;
        var paper = paperAt(pm, w, x, y);
        if (paper < 40) paper = 40;
        var dark = (paper - ch.L[i]) / paper;
        // 只统计"确实比纸暗"的像素：纸面噪点通常只暗 3%~8%，
        // 印油/压痕暗 15% 以上，用 0.12 把纸噪挡掉，否则整张纸会稀释饱和度统计
        if (dark <= 0.12) continue;
        cnt++;
        if (dark > 0.28) strong++;
        // 墨色很实的像素（暗 55% 以上）：印油/黑墨才有，钢印压痕到不了
        if (dark > 0.55) veryDark++;
        var p = i * 4, r = data[p], g = data[p + 1], b = data[p + 2];
        var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        var sat = mx > 10 ? (mx - mn) / mx : 0;
        sum += sat;
        if (sat > 0.22) colored++;
      }
    }
    return {
      n: cnt,
      meanSat: cnt ? sum / cnt : 0,
      colFrac: cnt ? colored / cnt : 0,
      strong: strong,
      vdFrac: total ? veryDark / total : 0
    };
  }

  function extractSteel(imgData, opts) {
    var o = Object.assign({}, DEFAULTS, opts || {});
    var ss = o.hiRes === false ? 1 : 2;
    var w0 = imgData.width, h0 = imgData.height;
    if (ss > 1 && Math.max(w0, h0) * ss > 3200) ss = 1;
    var big = ss > 1 ? upscaleImage(imgData, ss) : imgData;
    var w = big.width, h = big.height, n = w * h, data = big.data;

    var ch = buildChannels(big);
    var pm = paperMap(ch.L, w, h, 28 * ss);
    var dev = new Float32Array(n);     // 偏离纸面的绝对量（亮棱/暗槽都算）
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = y * w + x;
        var paper = paperAt(pm, w, x, y);
        if (paper < 40) paper = 40;
        var dv = (ch.L[i] - paper) / paper;
        dev[i] = Math.abs(dv);
      }
    }

    // 大尺度底纹（纸面起伏、渐变）削掉：只留"比周围明显更亮/更暗"的压痕
    var bgv = boxMean(dev, w, h, Math.max(3, Math.round(6 * ss)));
    var idx = new Float32Array(n), maxV = 0;
    for (i = 0; i < n; i++) {
      var v = dev[i] - bgv[i];
      if (v < 0) v = 0;
      idx[i] = v;
      if (v > maxV) maxV = v;
    }
    var hist = new Float32Array(1024);
    for (i = 0; i < n; i++) {
      var b0 = Math.round(Math.min(1, idx[i]) * 1023);
      hist[b0 < 0 ? 0 : b0 > 1023 ? 1023 : b0] += 1;
    }
    var ref = Math.max(histPercentile(hist, n, 0.995) / 1023, maxV * 0.5, 0.004);
    if (ref < 0.008) return null;      // 真的什么都没有，交给原路径

    var ratio = 0.34 + (100 - clamp(o.sensitivity, 0, 100)) / 100 * 0.42;
    var core = clamp(ratio, 0.12, 0.9);
    var band = 0.25 + clamp(o.softness, 0, 100) / 100 * 0.9;
    var lo = Math.max(0.05, core * (1 - band));
    var alpha = new Float32Array(n);
    for (i = 0; i < n; i++) alpha[i] = smoothstep(lo, core, idx[i] / ref);

    // 压痕是一条"亮棱 + 暗槽"，直接取绝对偏离会得到双线；轻闭运算把双线合拢成一根
    var rC = Math.max(1, Math.round(1.2 * ss));
    var cl = minFilter(maxFilter(alpha, w, h, rC), w, h, rC);
    for (i = 0; i < n; i++) alpha[i] = cl[i];

    // 去碎点 + 小洞填充（钢印的印面常有纸纹噪声）
    var bin = new Uint8Array(n), ink = 0;
    for (i = 0; i < n; i++) { if (alpha[i] > 0.3) { bin[i] = 1; ink++; } }
    var removed = 0, kept = 0, holes = 0;
    if (ink) {
      var lb = label(bin, w, h);
      var minArea = Math.max(10 * ss * ss, Math.round(ink * 0.0008));
      var keep = new Uint8Array(lb.count + 1);
      for (var c = 1; c <= lb.count; c++) {
        if (lb.areas[c] >= minArea) { keep[c] = 1; kept++; } else removed++;
      }
      for (i = 0; i < n; i++) if (bin[i] && !keep[lb.labels[i]]) alpha[i] = 0;

      var bgM = new Uint8Array(n);
      for (i = 0; i < n; i++) bgM[i] = alpha[i] > 0.3 ? 0 : 1;
      var lbH = label(bgM, w, h);
      var holeMax = Math.round(60 * ss * ss);
      for (var c2 = 1; c2 <= lbH.count; c2++) {
        var bx = lbH.boxes[c2];
        if (bx[0] === 0 || bx[1] === 0 || bx[2] === w - 1 || bx[3] === h - 1) continue;
        if (lbH.areas[c2] <= holeMax) holes++;
      }
      if (holes) {
        for (var c3 = 1; c3 <= lbH.count; c3++) {
          var bx3 = lbH.boxes[c3];
          if (bx3[0] === 0 || bx3[1] === 0 || bx3[2] === w - 1 || bx3[3] === h - 1) continue;
          if (lbH.areas[c3] > holeMax) continue;
          for (i = 0; i < n; i++) if (lbH.labels[i] === c3) alpha[i] = 0.85;
        }
      }
    }

    // 柔边（超采样下的像素台阶）
    if (ss > 1) {
      var sm = boxMean(alpha, w, h, 1);
      for (i = 0; i < n; i++) alpha[i] = sm[i];
    }

    var seal = hexToRgb(o.steelColor || '#4f4f4f');
    var res, inkPx = 0, q, a8;
    if (ss > 1) {
      var al = new Float32Array(w0 * h0), ao = new Uint8ClampedArray(w0 * h0);
      var rgba2 = new Uint8ClampedArray(w0 * h0 * 4);
      for (var yy = 0; yy < h0; yy++) {
        for (var xx = 0; xx < w0; xx++) {
          var sA = 0, cnt = 0;
          for (var jj = 0; jj < ss; jj++) {
            for (var ii = 0; ii < ss; ii++) sA += alpha[((yy * ss + jj) * w + (xx * ss + ii))], cnt++;
          }
          var meanA = sA / cnt, oi = yy * w0 + xx;
          al[oi] = meanA; ao[oi] = Math.round(meanA * 255);
          rgba2[oi * 4] = seal[0]; rgba2[oi * 4 + 1] = seal[1]; rgba2[oi * 4 + 2] = seal[2];
          rgba2[oi * 4 + 3] = ao[oi];
        }
      }
      for (q = 0; q < al.length; q++) if (al[q] > 0.12) inkPx++;
      res = { rgba: rgba2, alpha: ao, alphaFloat: al };
    } else {
      var rgba1 = new Uint8ClampedArray(n * 4);
      a8 = new Uint8ClampedArray(n);
      for (var m = 0; m < n; m++) {
        var a2 = clamp(alpha[m], 0, 1);
        rgba1[m * 4] = seal[0]; rgba1[m * 4 + 1] = seal[1]; rgba1[m * 4 + 2] = seal[2];
        rgba1[m * 4 + 3] = Math.round(a2 * 255);
        a8[m] = Math.round(a2 * 255);
        if (a2 > 0.12) inkPx++;
      }
      res = { rgba: rgba1, alpha: a8, alphaFloat: alpha };
    }
    res.stats = {
      mode: 'steel', ss: ss,
      inkRatio: inkPx / (ss > 1 ? w0 * h0 : n),
      kept: kept, removed: removed, holes: holes,
      auto: { steel: true }
    };
    return res;
  }

  /**
   * 忠实去底：不做红/蓝门控，按"离纸白多远"（R/G/B 最小通道）定 alpha，保留原始颜色。
   * 用于源图已够清楚、只想 1:1 去纸底的场景；红门控会削淡深色编号，这条路不会。
   */
  /** 估算图中透明像素占比（用来判断是不是"已经是透明 PNG"） */
  function alphaCoverage(imgData) {
    var d = imgData.data, n = imgData.width * imgData.height;
    var step = n > 500000 ? 2 : 1, t = 0, c = 0;
    for (var i = 0; i < n; i += step) {
      c++;
      if (d[i * 4 + 3] < 250) { t++; if (t > c * 0.02) return t / c; }
    }
    return c ? t / c : 0;
  }

  /**
   * 直通：输入本身已经是透明 PNG（等于已经抠好的结果），不再重复抠图，
   * 原样沿用输入的颜色 + alpha（避免二次门控把编号/笔画削没，或透明区被当成黑墨）。
   */
  function extractPassthrough(imgData) {
    var w = imgData.width, h = imgData.height, d = imgData.data, n = w * h;
    var rgba = new Uint8ClampedArray(n * 4);
    var alpha = new Uint8ClampedArray(n);
    var alphaF = new Float32Array(n);
    var ink = 0, minX = w, minY = h, maxX = -1, maxY = -1;
    for (var i = 0; i < n; i++) {
      var p = i * 4, a = d[p + 3];
      rgba[p] = d[p]; rgba[p + 1] = d[p + 1]; rgba[p + 2] = d[p + 2]; rgba[p + 3] = a;
      alpha[i] = a; alphaF[i] = a / 255;
      if (a > 72) {
        ink++;
        var x = i % w, y = (i - x) / w;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    var stats = { mode: 'passthrough', removed: 0, kept: ink, holes: 0, inkRatio: ink / n, passthrough: true };
    if (maxX >= minX && maxY >= minY) {
      stats.trimCx = (minX + maxX) / 2 + 0.5;
      stats.trimCy = (minY + maxY) / 2 + 0.5;
      stats.trimR = Math.max(maxX - minX, maxY - minY) / 2;
      stats.trimR50 = stats.trimR;
    }
    return { rgba: rgba, alpha: alpha, alphaFloat: alphaF, stats: stats };
  }

  function extractFaithful(imgData, opts) {
    var o = opts || {};
    var w = imgData.width, h = imgData.height, data = imgData.data, n = w * h;
    var t0 = o.faithT0 === undefined ? 200 : o.faithT0;
    var t1 = o.faithT1 === undefined ? 80 : o.faithT1;
    var fl = o.faithFloor === undefined ? 0.20 : o.faithFloor;
    var span = t0 - t1; if (span <= 0) span = 1;
    var alphaF = new Float32Array(n);
    var i;
    if (o.faithLocal) {
      // 局部对比拉伸基底（faithLocal）：老淡章/米黄纸上，固定 t0=200 会让"只比纸底暗一点点"
      // 的弧排细字/编号落到 floor 以下丢掉。改为以**邻域纸底最小通道**（大半径最大值滤波）为参照，
      // 求逐像素"相对本处纸底的暗度" d，再按**本图墨对比度 dRef**（正暗度 95 分位）归一。
      // 这样淡字的微弱暗度会被本图尺度放大回来，而不受全局纸白/偏色影响。
      var mnA = new Float32Array(n);
      for (i = 0; i < n; i++) {
        var p = i * 4, ia = data[p + 3];
        if (ia < 16) { mnA[i] = 255; alphaF[i] = 0; continue; }
        var r = data[p], g = data[p + 1], b = data[p + 2];
        mnA[i] = r < g ? (r < b ? r : b) : (g < b ? g : b);
      }
      var lr = Math.max(8, Math.round(Math.min(w, h) * (o.faithLocalR === undefined ? 0.05 : o.faithLocalR)));
      var bgMn = maxFilter(mnA, w, h, lr);
      var dHist = new Int32Array(256), dPos = 0;
      for (i = 0; i < n; i++) {
        if (data[i * 4 + 3] < 16) continue;
        var dd = bgMn[i] - mnA[i];
        if (dd > 2) { var dv = dd | 0; dHist[dv > 255 ? 255 : dv]++; dPos++; }
      }
      var minRef = o.faithLocalRef === undefined ? 12 : o.faithLocalRef;
      var dRef = minRef, acc2 = 0, tgt2 = dPos * 0.95;
      for (var v2 = 0; v2 < 256; v2++) { acc2 += dHist[v2]; if (acc2 >= tgt2) { dRef = v2; break; } }
      if (dRef < minRef) dRef = minRef; if (dRef > 90) dRef = 90;
      var lf = o.faithLocalFl === undefined ? 0.08 : o.faithLocalFl;
      // 弱信号救援：只在"全局几乎不可见(aG<rg) 且 局部是细笔画(邻域墨占比<irf)"处按局部值抬上来。
      // 粗结构（外环/五角星/油渍团）邻域墨占比高 → 不抬 → 既不整体加粗、也不放大墨团。
      var rg = o.faithLocalG === undefined ? 0.22 : o.faithLocalG;
      var irf = o.faithLocalInk === undefined ? 0.55 : o.faithLocalInk;
      var aG = new Float32Array(n), gb = new Float32Array(n);
      for (i = 0; i < n; i++) {
        if (data[i * 4 + 3] < 16) { gb[i] = 0; continue; }
        var gv = (t0 - mnA[i]) / span; gv = gv < 0 ? 0 : gv > 1 ? 1 : gv;
        aG[i] = gv; gb[i] = gv > 0.15 ? 1 : 0;
      }
      var inkf = boxMean(gb, w, h, Math.max(3, Math.round(lr * 0.7)));
      for (i = 0; i < n; i++) {
        if (data[i * 4 + 3] < 16) { alphaF[i] = 0; continue; }
        var aL = (bgMn[i] - mnA[i]) / dRef;
        aL = aL < 0 ? 0 : aL > 1 ? 1 : aL;
        var a = aG[i];
        if (aG[i] < rg && inkf[i] < irf && aL > a) a = aL;
        if (a < lf) a = 0;
        alphaF[i] = a * a * (3 - 2 * a);
      }
    } else {
      for (i = 0; i < n; i++) {
        var p2 = i * 4, r2 = data[p2], g2 = data[p2 + 1], b2 = data[p2 + 2], ia2 = data[p2 + 3];
        // 来源已透明的像素不许变墨：透明 PNG 经 canvas 预乘/反预乘后 RGB 会被清零成黑，
        // 若不看输入 alpha，"透明黑"就会被当成深墨，整片糊成黑盘。
        if (ia2 < 16) { alphaF[i] = 0; continue; }
        var mn2 = r2 < g2 ? (r2 < b2 ? r2 : b2) : (g2 < b2 ? g2 : b2);
        var a2 = (t0 - mn2) / span;
        a2 = a2 < 0 ? 0 : a2 > 1 ? 1 : a2;
        if (a2 < fl) a2 = 0;
        alphaF[i] = a2 * a2 * (3 - 2 * a2);
      }
    }

    // 可信红/蓝门控（faithRedGate）：faithful 默认按"离纸白多远"定 alpha，黑字/灰字离纸白也远，
    // 于是压在章上的正文会整段留下（07 合同压字实测）。开这个门控后，用通道专一度把"非印油色"
    // （灰/黑：r≈g≈b）的像素清零，只留红墨（r-max(g,b) 大）/蓝墨（b-max(r,g) 大）。
    // 章内红色编号、淡红墨边缘仍有专一度，不会被误删。
    if (o.faithRedGate) {
      var gateBlu;
      if (o.colorMode === 'blue' || o._mode === 'blue') gateBlu = true;
      else if (o.colorMode === 'red') gateBlu = false;
      else {
        // auto：全局比"红专一度"与"蓝专一度"的量，决定按红还是按蓝去门控
        var sR = 0, sB = 0;
        for (var q = 0; q < n; q++) {
          var qp = q * 4;
          if (data[qp + 3] < 16) continue;
          var qr = data[qp], qg = data[qp + 1], qb = data[qp + 2];
          var dmx = qg > qb ? qg : qb, dmxb = qr > qg ? qr : qg;
          if (qr - dmx > 0) sR += qr - dmx;
          if (qb - dmxb > 0) sB += qb - dmxb;
        }
        gateBlu = sB > sR;
      }
      // 门控阈值 gateLo：显式给了 faithSatLo 就用它；否则**按纸底色自适应**。
      // 白纸纸底专一度≈0（浅红墨边缘专一度 5~15 要留住）→ 阈值 ≈5；
      // 米黄/旧纸纸底本身专一度 6~8（要压掉整片纸雾）→ 阈值 ≈纸底×2.2+4 ≈ 18~20。
      var gateLo;
      if (o.faithSatLo !== undefined) {
        gateLo = o.faithSatLo;
      } else {
        var hL = new Int32Array(256), Lf = new Float32Array(n);
        for (i = 0; i < n; i++) {
          var lp = i * 4;
          var lval = 0.299 * data[lp] + 0.587 * data[lp + 1] + 0.114 * data[lp + 2];
          Lf[i] = lval;
          var lv = lval | 0; hL[lv < 0 ? 0 : lv > 255 ? 255 : lv]++;
        }
        var thr = 0, acc = 0, tgt = n * 0.30;
        for (var vv = 255; vv >= 0; vv--) { acc += hL[vv]; if (acc >= tgt) { thr = vv; break; } }
        var pSum = 0, pCnt = 0;
        for (i = 0; i < n; i++) {
          if (Lf[i] < thr) continue;
          var pp = i * 4;
          if (data[pp + 3] < 16) continue;
          var pr2 = data[pp], pg2 = data[pp + 1], pb2 = data[pp + 2];
          var pex = gateBlu ? (pb2 - (pr2 > pg2 ? pr2 : pg2)) : (pr2 - (pg2 > pb2 ? pg2 : pb2));
          if (pex > 0) pSum += pex;
          pCnt++;
        }
        var paperExcl = pCnt ? pSum / pCnt : 0;
        var gk = o.faithGateK === undefined ? 1.6 : o.faithGateK;
        gateLo = Math.min(24, Math.max(4, paperExcl * gk + 4));
      }
      for (i = 0; i < n; i++) {
        var gp = i * 4;
        if (data[gp + 3] < 16 || alphaF[i] <= 0) continue;
        var gr = data[gp], gg = data[gp + 1], gb = data[gp + 2];
        var gsat = gateBlu ? (gb - (gr > gg ? gr : gg)) : (gr - (gg > gb ? gg : gb));
        if (gsat < gateLo) alphaF[i] = 0;
      }
    }

    // 颗粒/翻拍图：闭运算（先胀后腐）把散落的墨点连成笔画、填掉细缝，去颗粒但不丢字迹。
    // 放在门控之后、清场之前，补上字迹再让外圈裁切兜底。
    if (o.faithClose) {
      var fr = o.faithClose === true ? 1 : (o.faithClose | 0);
      if (fr > 0) {
        alphaF = maxFilter(alphaF, w, h, fr);
        alphaF = minFilter(alphaF, w, h, fr);
      }
    }

    // 外圈清场：拟合外圆，圈外一律透明（faithful 只保章体，不留圈外涂抹/浮墨/纸屑）。
    // radialTrim 会顺手清掉"整块在环外"的碎块，这里再补一道硬圆裁 + 边缘羽化。
    var geom = null;
    if (o.faithClear !== false) {
      var t = radialTrim(alphaF, w, h, 60);
      if (t && t.r > 4) {
        geom = { cx: t.cx, cy: t.cy, r: t.r, r50: t.r50 };
        var cutR = t.r + 2, feather = 3;
        for (var y = 0; y < h; y++) {
          for (var x = 0; x < w; x++) {
            var idx = y * w + x;
            if (alphaF[idx] <= 0) continue;
            var dx = x - t.cx, dy = y - t.cy;
            var d = Math.sqrt(dx * dx + dy * dy);
            if (d <= cutR - feather) continue;
            if (d >= cutR) { alphaF[idx] = 0; continue; }
            var f = (cutR - d) / feather;   // 1→0 羽化
            alphaF[idx] *= f * f * (3 - 2 * f);
          }
        }
      }
    }

    var rgba = new Uint8ClampedArray(n * 4);
    var alpha = new Uint8ClampedArray(n);
    var ink = 0, minX = w, minY = h, maxX = -1, maxY = -1;
    for (i = 0; i < n; i++) {
      var pp = i * 4, a8 = Math.round(alphaF[i] * 255);
      rgba[pp] = data[pp]; rgba[pp + 1] = data[pp + 1]; rgba[pp + 2] = data[pp + 2]; rgba[pp + 3] = a8;
      alpha[i] = a8;
      if (alphaF[i] > 0.28) {
        ink++;
        var xx = i % w, yy = (i - xx) / w;
        if (xx < minX) minX = xx; if (xx > maxX) maxX = xx;
        if (yy < minY) minY = yy; if (yy > maxY) maxY = yy;
      }
    }
    var stats = { mode: 'raw', removed: 0, kept: ink, holes: 0, inkRatio: ink / n, faithful: true };
    if (geom) {
      stats.trimCx = geom.cx; stats.trimCy = geom.cy; stats.trimR = geom.r; stats.trimR50 = geom.r50 || geom.r;
    } else if (maxX >= minX && maxY >= minY) {
      stats.trimCx = (minX + maxX) / 2 + 0.5;
      stats.trimCy = (minY + maxY) / 2 + 0.5;
      stats.trimR = Math.max(maxX - minX, maxY - minY) / 2;
      stats.trimR50 = stats.trimR;
    }

    // 保真补章：在上面这份"1:1 忠实去底"的原色结果上做结构补全——
    // 补环/补星从本图真实印色取色、只补真空处，绝不改字形，所以书法体的飞白/粗细
    // 原样保留。和强平涂档（flatInk+colorize）不同：这里没有阈值化重绘，字不会被削变形。
    // 泛洪护栏（faithFlood）：老纸/红底会把"整张纸"都判成印油色，faithPush 再把它整片提满，
    // 输出就是一大块实心红（章反而成了白缝，实测 002 旧纸老章）。提实/补结构前先量
    // "有印像素是否已铺满整帧"：真正的章无论多大都存在纸缝（环内、字间、星周），候选墨占比
    // 远低于整帧；若高到"整帧几乎全是墨"，判为泛洪 → 直接清空输出，避免产出废图。
    var flood = false;
    if (o.faithFlood !== false && o.faithPush) {
      var floodFrac = o.faithFloodFrac === undefined ? 0.55 : o.faithFloodFrac;
      var cand = 0;
      for (i = 0; i < n; i++) if (alphaF[i] > 0.05) cand++;
      if (cand / n > floodFrac) flood = true;
    }
    if (flood) {
      // 泛洪：整帧几乎全是墨，说明根本没有可抠的章 → 直接清空输出（宁可不给，也别给废图），
      // 并置 stats.flood 供 UI 提示"未识别到印章"。faithful 原结果本身已是整片墨，不清理等于废图。
      stats.flood = 1;
      for (i = 0; i < n; i++) { alphaF[i] = 0; alpha[i] = 0; rgba[i * 4 + 3] = 0; }
    }

    // 边缘去颗粒（faithOpen）：翻拍/颗粒图里，笔画边缘会粘着一圈细小的"毛刺/颗粒"（纸纹、墨点），
    // 它们和主笔画连成一个大连通块，面积过滤删不掉。用形态学开运算（先腐蚀后膨胀）削掉这些细毛刺，
    // 主笔画/环/星不受影响。放在提实前做，边沿先干净再提实。
    if (!flood && o.faithOpen) {
      var orr = o.faithOpen === true ? 1 : (o.faithOpen | 0);
      if (orr > 0) { alphaF = minFilter(alphaF, w, h, orr); alphaF = maxFilter(alphaF, w, h, orr); }
    }

    // 小洞填补（faithFillHoles）：印面纸纤维/印油不足会在实心笔画里留下细小白点（"小空洞"），
    // 尤其是圆环上。这里把"被墨包围、且面积很小"的背景块补实。阈值按图幅缩放，且刻意**小于
    // 数字/汉字里的合法孔（0/6/8/回/口 的中心）**——实测 u3：颗粒洞 ≤114px、数字孔 ≥269px，
    // 取 ~180px 恰好只填颗粒、保住字孔。整块章内大白底（几十万 px）远大于阈值，不会被填。
    if (!flood && o.faithFillHoles) {
      var hfMax = o.faithFillMax !== undefined ? o.faithFillMax
        : Math.max(12, Math.min(300, Math.round(n * 0.000045)));
      var fbg = new Uint8Array(n);
      for (i = 0; i < n; i++) fbg[i] = alphaF[i] < 0.28 ? 1 : 0;
      var flb = label(fbg, w, h);
      var fFill = new Uint8Array(flb.count + 1);
      for (var fc = 1; fc <= flb.count; fc++) {
        var fbx = flb.boxes[fc];
        if (fbx[0] === 0 || fbx[1] === 0 || fbx[2] === w - 1 || fbx[3] === h - 1) continue;
        if (flb.areas[fc] <= hfMax) fFill[fc] = 1;
      }
      var fcount = 0;
      for (i = 0; i < n; i++) { var fL = flb.labels[i]; if (fL && fFill[fL]) { alphaF[i] = 1; fcount++; } }
      if (fcount) stats.holeFill = fcount;
    }

    // 保真提实：忠实去底会把"淡而细"的笔画抠成半透明/空心。这里按本图墨量把**有印**的像素
    // 拉实（纯纸不提，所以数字 0 的内孔、字间空白仍是空的），并统一成本图印色——得到"实心、
    // 均匀、数字仍清晰"的章。轮廓仍是忠实去底的真实轮廓，所以字形不变形（不是重绘）。
    if (o.faithPush && !flood) {
      // 自适应色素归一（faithAutoLevel）：按本图"有印像素"的稳健峰值把淡墨整体抬满。
      // 不改变笔画几何（不是阈值重绘），但让褪色/印油不足的章也变成实心满色——"色素计算+补色"。
      if (o.faithAutoLevel) {
        var pv = [];
        for (var pvi = 0; pvi < n; pvi++) { if (alphaF[pvi] > 0.03) pv.push(alphaF[pvi]); }
        if (pv.length > 48) {
          pv.sort(function (a, b) { return a - b; });
          var pk = pv[Math.min(pv.length - 1, Math.floor(pv.length * 0.90))];
          if (pk < 0.06) pk = 0.06;
          var loF = o.faithAutoLoFrac === undefined ? 0.30 : o.faithAutoLoFrac;
          var hiF = o.faithAutoHiFrac === undefined ? 0.80 : o.faithAutoHiFrac;
          o.faithPushLo = pk * loF;
          o.faithPushHi = pk * hiF;
        }
      }
      var isBlu = o.colorMode === 'blue' || o._mode === 'blue';
      var puls;
      if (o.faithSeal) puls = hexToRgb(o.faithSeal);
      else if (o.sealColorCustom) puls = hexToRgb(o.sealColor);
      else if (o.sealColorStandard) puls = hexToRgb(isBlu ? (o.blueSealColor || '#1a44b4') : (o.sealColor || '#cf0f1c'));
      else puls = pickSealColor(data, alphaF, w, h, isBlu ? 'blue' : 'red') || hexToRgb(o.sealColor || '#cf0f1c');
      applyFaithPush(alphaF, rgba, w, h, puls, o.faithPushLo, o.faithPushHi, o.faithPushTint, o.faithPushStrength);
    }
    if (!flood && o.blobReject) {
      var brD = stats.trimR ? stats.trimR * 2 : 0;
      var brT = o.blobBinT === undefined ? 0.30 : o.blobBinT;   // faithful 用低阈值连淡边一起删
      var brN = rejectInkBlobs(alphaF, w, h, 1, brD, stats.trimCx, stats.trimCy, stats.trimR || 0, brT, false);
      if (brN) stats.blobRej = brN;
    }
    if (!flood && o.smartRing) {
      var sr = smartRingFill(rgba, alphaF, w, h, stats.trimCx, stats.trimCy, stats.trimR);
      if (sr) stats.smartRing = sr;
    }
    if (!flood && o.smartStar) {
      var ss2 = smartStarFill(rgba, alphaF, w, h, stats.trimCx, stats.trimCy, stats.trimR);
      if (ss2) stats.smartStar = ss2;
    }
    if (!flood && (o.blobReject || o.smartRing || o.smartStar || o.faithPush)) {
      for (i = 0; i < n; i++) {
        var a8b = Math.round(alphaF[i] * 255);
        alpha[i] = a8b;
        rgba[i * 4 + 3] = a8b;
      }
    }
    return { rgba: rgba, alpha: alpha, alphaFloat: alphaF, stats: stats };
  }

  /* 去雾/无色结构提取：灰雾把颜色抹没后，用"亮度 - 局部背景"（背景减除 + 轻度降噪）
   * 把比周围暗的压痕/印迹抠出来，输出成印色。用于重灰雾、褪色到无色的章。 */
  function extractFog(imgData, opts) {
    var o = opts || {};
    var w = imgData.width, h = imgData.height, d = imgData.data, n = w * h, i;
    var L = new Float32Array(n);
    for (i = 0; i < n; i++) {
      var p = i * 4;
      if (d[p + 3] < 16) { L[i] = 255; continue; }
      L[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    }
    var Lb = boxMean(L, w, h, 1);                       // 轻度降噪
    var bgR = Math.max(8, Math.round(Math.min(w, h) * 0.05));
    var bg = boxMean(Lb, w, h, bgR);                    // 大尺度背景（雾底）
    var lo = o.fogLo === undefined ? 5 : o.fogLo;
    var hi = o.fogHi === undefined ? 18 : o.fogHi;
    var seal = hexToRgb(o.sealColor || '#cf0f1c');
    var rgba = new Uint8ClampedArray(n * 4), alpha = new Uint8ClampedArray(n);
    var ink = 0, minX = w, minY = h, maxX = -1, maxY = -1;
    for (i = 0; i < n; i++) {
      var diff = bg[i] - Lb[i];
      var a = smoothstep(lo, hi, diff);
      var a8 = Math.round(a * 255);
      var q = i * 4;
      rgba[q] = seal[0]; rgba[q + 1] = seal[1]; rgba[q + 2] = seal[2]; rgba[q + 3] = a8;
      alpha[i] = a8;
      if (a > 0.28) { ink++; var xx = i % w, yy = (i - xx) / w; if (xx < minX) minX = xx; if (xx > maxX) maxX = xx; if (yy < minY) minY = yy; if (yy > maxY) maxY = yy; }
    }
    var stats = { mode: 'fog', inkRatio: ink / n, kept: ink };
    if (maxX >= minX) {
      stats.trimCx = (minX + maxX) / 2; stats.trimCy = (minY + maxY) / 2;
      stats.trimR = Math.max(maxX - minX, maxY - minY) / 2; stats.trimR50 = stats.trimR;
    }
    return { rgba: rgba, alpha: alpha, stats: stats };
  }

  function extract(imgData, opts) {
    var o = Object.assign({}, DEFAULTS, opts || {});
    // 已经是透明 PNG（本身即抠图结果）→ 不再抠图，原样沿用
    if (o.passthrough !== false && alphaCoverage(imgData) > 0.02) return extractPassthrough(imgData);
    // 重灰雾：颜色被雾抹没 → 走背景减除的"去雾结构"提取
    if (o.fog) return extractFog(imgData, o);
    if (o.faithful) {
      // 保真路径也要先判红/蓝：否则蓝章会被当红章输出（faithful 内部只看 _mode）
      if (o.colorMode === 'auto' && !o._mode) {
        try { o._mode = guessMode(buildChannels(imgData)); } catch (e) { o._mode = 'red'; }
      }
      return extractFaithful(imgData, o);
    }
    var ss = o.hiRes === false ? 1 : 2;
    var w0 = imgData.width, h0 = imgData.height;
    if (ss > 1 && Math.max(w0, h0) * ss > 3200) ss = 1;   // 太大就别超采样，保时间

    // 整张图几乎没有彩色 → 钢印（无色素压痕）走灰度浮雕路径
    if (o.steel !== false && (o.steel === true || o.colorMode === 'auto')) {
      var sp = steelProbe(imgData);
      if (sp.n >= 600 && sp.meanSat < 0.10 && sp.colFrac < 0.15 && sp.vdFrac < 0.012) {
        var sr = extractSteel(imgData, Object.assign({}, o, { _ss: ss, hiRes: ss > 1 ? true : false }));
        if (sr) { sr.stats.probe = sp; return sr; }
      }
    }

    function pass(oo) {
      if (ss > 1) {
        var big = upscaleImage(imgData, ss);
        var r = extractCore(big, Object.assign({}, oo, { _ss: ss }));
        var s = downscaleResult(r, w0, h0, ss);
        s.stats.ss = ss;
        // 几何量也要缩回最终分辨率：alpha/rgba 是最终分辨率，而拟合的圆心/半径
        // 是在 2× 超采样空间里算的。不缩回去，外部（样章修复/编号展开）拿 stats
        // 里的圆心去配最终分辨率 alpha 就会整体错位一倍。
        var gs = s.stats;
        if (gs.trimCx != null) gs.trimCx /= ss;
        if (gs.trimCy != null) gs.trimCy /= ss;
        if (gs.trimR != null) gs.trimR /= ss;
        if (gs.trimR50 != null) gs.trimR50 /= ss;
        return s;
      }
      return extractCore(imgData, oo);
    }

    var res = pass(o);

    // 用户明确选了红/蓝，但这张图上该颜色几乎没有墨（比如红章上点了「蓝章」）：
    // 不要输出一张全透明的空白图，而是退回按墨色自动判别，并在 stats 里标记，
    // 让界面提示"这张图没有蓝色墨迹，已按红色输出"。
    // 注意这里不能加 `!res.stats.faint` 的条件：对着一张红章选「蓝章」时，
    // 蓝通道本来就全空，会被 faint 自检判成"淡章"，反而把这个兜底挡住了。
    // 只看"这个色到底有没有墨"就够了。
    if (o.colorMode === 'red' || o.colorMode === 'blue') {
      var inkFrac0 = res.stats.inkRatio || 0;
      if (inkFrac0 < 0.002) {
        var autoRes = pass(Object.assign({}, o, { colorMode: 'auto' }));
        if ((autoRes.stats.inkRatio || 0) > Math.max(0.004, inkFrac0 * 3)) {
          autoRes.stats.modeFallback = o.colorMode;
          autoRes.stats.modeFallbackTo = autoRes.stats.mode;
          res = autoRes;
        }
      }
    }
    if (o.repair === false || res.stats.faint) return res;

    // 判"点状印泥"：碎块占比高就说明章被打成了一个个墨点（喷墨/干印台/褪色老章），
    // 这种图按默认阈值抠出来必然是"断成一截截"，需要再跑一遍"残章修复"档。
    var fg = fragOf(res.alphaFloat, w0, h0);
    res.stats.frag = fg;
    if (!(fg.ratio > 0.06 && fg.small >= 25)) return res;

    var rOpts = Object.assign({}, o, {
      auto: false,
      repairStipple: true,
      sensitivity: Math.min(o.sensitivity === undefined ? DEFAULTS.sensitivity : o.sensitivity, 18)
    });
    var res2 = pass(rOpts);
    var fg2 = fragOf(res2.alphaFloat, w0, h0);
    res2.stats.repair = true;
    res2.stats.frag = fg2;
    // 只认"碎块明显变少、墨量没有暴涨"的修复结果，否则保留原图（宁缺勿滥）
    if (fg2.ratio < fg.ratio * 0.75 && res2.stats.inkRatio < res.stats.inkRatio * 1.8) return res2;
    res.stats.repairTried = fg2.ratio;
    return res;
  }

  function extractCore(imgData, opts) {
    var o = Object.assign({}, DEFAULTS, opts || {});
    var faint = false;
    var ch = buildChannels(imgData);
    var mode = o.colorMode;
    if (mode !== 'red' && mode !== 'blue') mode = guessMode(ch);
    var pm = paperMap(ch.L, ch.w, ch.h, 28 * (o._ss || 1));
    var score = inkScore(ch, mode, pm, o.gateLo, o.gateHi, o.satLo, o.satHi);

    // 笔画锐度：对墨迹响应做一次反锐化（USM），把模糊照片里"糊开的笔画"收回来。
    // 这是解决"编号、细字被加粗"的关键：不收缩整张图，只让笔画两侧的过渡变陡。
    var acut = clamp(o.acutance === undefined ? 45 : o.acutance, 0, 100) / 100;
    if (acut > 0) {
      var blurMean = boxMean(score, ch.w, ch.h, 2);
      var gain = acut * 1.5;
      for (i = 0; i < ch.n; i++) {
        var sv = score[i] + gain * (score[i] - blurMean[i]);
        score[i] = sv < 0 ? 0 : sv > 1 ? 1 : sv;
      }
    }

    // 参考强度：99 分位，淡章会自动把阈值拉低，浓章自动拉高
    var hist = new Float32Array(1024);
    var maxS = 0, i;
    for (i = 0; i < ch.n; i++) {
      var s = score[i];
      if (s > maxS) maxS = s;
      var b = Math.round(s * 1023);
      if (b > 1023) b = 1023;
      if (b < 0) b = 0;
      hist[b] += 1;
    }
    var p99 = histPercentile(hist, ch.n, 0.99) / 1023;
    var ref = Math.max(p99, maxS * 0.55, 0.05);

    // 自动匹配：按图片本身的情况挑参数（小图 / 淡章 / 蓝章各走各的档）
    // 小图（网上素材常见 320-500px）笔画只有 2-3px，用大图那套形态学半径会把字糊成块，
    // 必须关掉闭运算、轻收锋、少减笔画。
    var autoInfo = null;
    if (o.repairStipple) {
      // 残章修复（点状印泥）：笔画被打印成一颗颗墨点，中间全是纸缝。
      // 阈值必须压得很低（把点与点之间的淡墨也算进来），再让闭运算把点连成线；
      // 但同时要把"提实/收锋/加粗"全部关掉，否则连成线的笔画又会涨粗、把字缝糊死。
      o.closeK = 1.6;
      o.softEdge = true;
      o.bridge = Math.max(o.bridge, 55);
      o.despeckle = Math.max(o.despeckle, 26);
      o.weight = 0;
      o.autoNarrow = Math.min(o.autoNarrow, 8);
      o.crisp = Math.min(o.crisp, 14);
      o.sensitivity = Math.min(o.sensitivity, 18);
      o.strength = Math.min(o.strength, 14);
      o.fillHoles = true;
      o.solidify = false;
      o.completeRing = true;
      o.bridge8 = true;
      autoInfo = { repairStipple: true, small: false, blue: mode === 'blue' };
    }
    // 结构判定（clean / small / big / blue）是"这张图长什么样"，和用户有没有接管参数无关。
    // 以前整段包在 if (o.auto) 里：用户拖一下滑块（auto=false），干净扫描件就被当成
    // "糊照片"，强档平涂把细外环切成一截截、编号碎成一堆点（实测"越调越离谱"）。
    // 现在：结构永远判；只有"自动改参数"这部分才受 auto 控制。
    autoInfo = autoInfo || {};
    autoInfo.small = Math.min(ch.w, ch.h) / (o._ss || 1) < 560;
    autoInfo.blue = mode === 'blue';

    // 先判"干净素材"（电子章 / 矢量出图 / 白底干净的截图）：
    // 这种图笔画本身就是锐的，任何形态学（补洞、提实、收锋、加粗）都只会把字糊成一坨，
    // 正确做法是几乎原样搬 alpha —— 只在颜色上做去白底。
    var pmMean = 0, pmStd = 0, k0;
    for (k0 = 0; k0 < pm.grid.length; k0++) pmMean += pm.grid[k0];
    pmMean /= Math.max(1, pm.grid.length);
    for (k0 = 0; k0 < pm.grid.length; k0++) pmStd += (pm.grid[k0] - pmMean) * (pm.grid[k0] - pmMean);
    pmStd = Math.sqrt(pmStd / Math.max(1, pm.grid.length));
    var inkCh = mode === 'blue' ? ch.blue : ch.red;
    // 判"干净素材"不能用固定阈值：蓝章的蓝通道整体比红章低一档，
    // 用固定 >115 卡蓝章会永远判不干净（实测蓝章 hi=0，一整个通道都落在 27~115），
    // 于是细外环被当成"糊掉的粗照片"处理，平涂后断成一截截。
    // 改成用这条通道自己的 p98 做相对阈值：只看"有多少像素落在峰值附近 / 中间过渡带有多宽"。
    var inkHist = new Int32Array(256), k1, vv;
    for (k1 = 0; k1 < ch.n; k1++) {
      vv = Math.round(inkCh[k1]);
      if (vv < 0) vv = 0; else if (vv > 255) vv = 255;
      inkHist[vv]++;
    }
    var pAcc = 0, p98 = 255;
    for (k1 = 0; k1 < 256; k1++) { pAcc += inkHist[k1]; if (pAcc >= ch.n * 0.98) { p98 = k1; break; } }
    // 阈值必须是整数下标（float 当数组下标会读到 undefined，累加出 NaN，
    // 结果是 clean 恒为 false —— 蓝章/干净扫描都掉进"糊照片"分支）。
    var hiT = Math.max(20, Math.floor(p98 * 0.65)), midT = Math.max(6, Math.floor(p98 * 0.22));
    var hn = 0, mn = 0;
    for (k1 = hiT + 1; k1 < 256; k1++) hn += inkHist[k1];
    for (k1 = midT + 1; k1 <= hiT; k1++) mn += inkHist[k1];
    // midFrac 门槛对"纸色极均匀"的图放宽到 0.95：400px 干净白底素材的字边缘
    // 被 JPEG 抗锯齿摊出大量中间调（实测 0.93），卡在 0.8 会误判成"糊照片"
    // → 强档平涂在字周围留一圈半透明浅色，就是用户说的"文字底部一层白底"。
    // 放宽只给 pmStd < 1 的图（纸面几乎纯白），纸色不均的照片仍按 0.8 的严门槛。
    // 墨峰强度：真正的实红/实蓝电子章或锐利扫描，墨通道的 p98 都在 200+；
    // 而"纯白底但笔画软淡"的浅章 p98 只有 ~80。用它当"锐利干净素材"的硬判据，
    // 比单看 midFrac 稳（midFrac 会随裁切紧度从 0.93 一路涨到 1.2+，无法区分这两种图）。
    var sharp = p98 >= 150;
    // pmStd<1 是纸面纯白；锐利图放宽到 midFrac<1.3，覆盖 AI 定位把章裁成紧框后
    // midFrac 升高（0.93→1.2）不再翻判成"糊照片"、避免强档平涂把细笔画切碎（断笔/镂空）。
    // 软淡图（p98<150）即使纯白底也不放宽，仍按原 midFrac<0.8 的严门槛走强档。
    var clean = pmStd < 2.5 && hn > ch.n * 0.008 && sharp &&
                (mn < hn * 0.8 || (pmStd < 1.0 && mn < hn * 1.3));
    autoInfo.clean = clean;
    autoInfo.pmStd = Math.round(pmStd * 100) / 100;
    autoInfo.midFrac = Math.round(mn / Math.max(1, hn) * 100) / 100;
    autoInfo.sharp = sharp;
    autoInfo.big = !clean && !autoInfo.small && Math.min(ch.w, ch.h) / (o._ss || 1) > 1400;

    if (o.auto) {
      if (clean) {
        o.closeK = 0;
        o.softEdge = false;
        o.bridge = 0;
        o.weight = 0;
        o.autoNarrow = 0;
        o.crisp = 12;
        o.strength = 0;
        o.softness = Math.min(o.softness, 14);
        o.despeckle = Math.min(o.despeckle, 18);
        o.fillHoles = false;
        o.solidify = false;
      } else if (autoInfo.small) {
        // 小图的关键是"别把笔画加粗、别把字缝糊死"：
        // 阈值要更严（paper 在密集笔画里估不准，放宽就会把整个字块判成墨）、
        // 淡墨提实和补洞都要收着来（提实一提，字缝就粘成一片）。
        o.closeK = 0;
        o.softEdge = false;
        o.bridge = Math.min(o.bridge, 10);
        o.despeckle = Math.min(o.despeckle, 28);
        o.weight = Math.max(o.weight, -4);
        o.autoNarrow = Math.min(o.autoNarrow, 34);
        o.crisp = Math.max(o.crisp, 46);
        o.sensitivity = Math.min(o.sensitivity, 32);
        o.strength = Math.min(o.strength, 18);
        // 细笔画找回必须拉满：小图（320px 那种）笔画本身只有 1px 宽、还是淡红，
        // 全局阈值只能吃下半截。实测 C 图 thinRecover 60 → 100，墨量 12.1% → 16.5%，
        // 汉字从"碎点"变回连续笔画。灵敏度反而要压着（不然纸纹成片进来）。
        o.thinRecover = Math.max(o.thinRecover === undefined ? 60 : o.thinRecover, 100);
      } else if (autoInfo.big) {
        // 大幅扫描件：笔画本身就糊，收锋要更狠一点，否则出来比原件粗一圈
        o.weight = Math.min(o.weight, -20);
        o.autoNarrow = Math.max(o.autoNarrow, 64);
        o.crisp = Math.max(o.crisp, 38);
        o.strength = Math.max(o.strength, 40);
        o.softness = Math.min(o.softness, 60);
      }
    } else if (clean && !o.repairStipple && o.flatInk) {
      // 用户接管了灵敏度/提实等滑块，但这是"干净素材"：至少要把会切碎细线的
      // 形态学关掉（这几项本来也不是滑块）。否则干净章/扫描件的细外环依旧会断。
      // 只对标准透明（flatInk）生效：保留印泥档要 softEdge 的柔边，不能被关。
      o.closeK = 0;
      o.softEdge = false;
      o.fillHoles = false;
      o.solidify = false;
    }

    // `_clean` 只对"标准透明（flatInk）"有意义：它是给平涂选轻档用的。
    // 不能让它去关 microStroke / thinSharp / smallTextConnect —— 那些是"保留印泥/质感"
    // 档保笔画用的，一旦被 clean 误关，细字粘连、编号断开（实测保留印泥档变差）。
    o._clean = !!(autoInfo && autoInfo.clean) && !!o.flatInk;

    function coreOf(sens) {
      var r0 = 0.30 + (100 - clamp(sens, 0, 100)) / 100 * 0.45;
      return clamp(ref * r0, 0.04, 1);
    }

    var ratio = 0.30 + (100 - clamp(o.sensitivity, 0, 100)) / 100 * 0.45;
    var core = clamp(ref * ratio, 0.04, 1);

    // 淡章：参考强度低到一定程度，自动加重（不然细笔画全丢）
    if (o.auto && core < 0.16) {
      autoInfo.faint = true;
      o.sensitivity = Math.max(o.sensitivity, 78);
      o.strength = Math.max(o.strength, 75);
      o.colorize = Math.max(o.colorize, 60);
      o.bridge = Math.max(o.bridge, 30);
      core = coreOf(o.sensitivity);
    }
    var bandFrac = 0.20 + clamp(o.softness, 0, 100) / 100 * 0.90;
    var lo = Math.max(0.015, core * (1 - bandFrac));

    function buildAlpha(coreV, loV) {
      var arr = new Float32Array(ch.n);
      for (var j = 0; j < ch.n; j++) arr[j] = smoothstep(loV, coreV, score[j]);
      return arr;
    }

    var alpha = buildAlpha(core, lo);

    // 细笔画找回：淡而细的笔画（编号、细横竖）全局阈值会漏，
    // 这里用"局部对比度"补一层，只补比周围明显更暗的孤立细结构
    var thin = clamp(o.thinRecover === undefined ? 60 : o.thinRecover, 0, 100) / 100;
    if (thin > 0) {
      var mean = boxMean(score, ch.w, ch.h, 4);
      var minScore = 0.020 + (1 - thin) * 0.030;
      var ratioLo = 1.55 - thin * 0.45;
      var ratioHi = 3.2 - thin * 0.9;
      for (i = 0; i < ch.n; i++) {
        var s0 = score[i];
        if (s0 < minScore) continue;
        var local = mean[i] + 0.006;
        var r = s0 / local;
        var a1 = smoothstep(ratioLo, ratioHi, r);
        if (a1 > alpha[i]) alpha[i] = a1;
      }
    }

    // 淡章自检：印章整体很淡时，默认阈值会把细笔画（编号、细横竖）切掉
    // 自动降阈值 + 提实，用户也可以手动用滑块覆盖
    if (o.autoTune !== false) {
      var cov = 0;
      for (i = 0; i < ch.n; i++) if (alpha[i] > 0.35) cov++;
      var covRatio = cov / ch.n;
      if (covRatio < 0.03) {
        core = clamp(ref * 0.26, 0.03, 1);
        var lo2 = Math.max(0.012, core * (1 - Math.max(bandFrac, 0.62)));
        alpha = buildAlpha(core, lo2);
        o = Object.assign({}, o, { strength: Math.max(o.strength, 72), sensitivity: Math.max(o.sensitivity, 78) });
        faint = true;
      }
    }

    // 淡墨提实：单调曲线，把半透明的淡笔画抬起来，浓墨不受影响
    var boost = clamp(o.strength, 0, 100) / 100;
    if (boost > 0) {
      var k = 1 + boost * 1.15;
      for (i = 0; i < ch.n; i++) {
        var a0 = alpha[i];
        if (a0 > 0) alpha[i] = Math.pow(a0, 1 / k);
      }
    }

    o._mode = mode;
    var res = postProcess(alpha, imgData, o, { score: score, core: core, paper: pm });
    if (o.debugScore) { res.score = score; res.alpha0 = alpha; }
    res.stats.mode = mode;
    res.stats.auto = autoInfo;
    res.stats.ref = ref;
    res.stats.core = core;
    res.stats.faint = faint;
    return res;
  }

  return {
    DEFAULTS: DEFAULTS,
    extract: extract,
    postProcess: postProcess,
    guessMode: function (imgData) { return guessMode(buildChannels(imgData)); },
    _internals: { buildChannels: buildChannels, paperMap: paperMap, label: label, grayClose: grayClose }
  };
});



