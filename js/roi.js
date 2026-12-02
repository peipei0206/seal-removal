/**
 * roi.js —— ROI 裁剪规划（零模型，可作为模型 bbox 的后处理）
 *
 * 为什么需要它：
 *   模型给的 bbox 是"显著性区域"，经常把整页正文/落款一起圈进来（有时又偏紧）。
 *   classic 的笔画提取是逐像素的，ROI 大小本身不改变分辨率，但它决定两件事：
 *     1) 能不能吃到 2 倍超采样（max(w,h)*2 > 3200 就退回 1 倍，细笔画直接掉档）
 *     2) 纸色估计的尺度、radialTrim 找圆的范围、去杂阈值（都按面积算）
 *   所以先把 ROI 收紧到"真正的墨迹外接框 + 少量留白"，再交给 classic。
 *
 * 纯函数（Node / 浏览器通用）：输入 ImageData 风格对象，输出 {x,y,w,h}。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SealRoi = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  /** 粗估纸色（大块 + 分位），只要够判"比纸暗"即可 */
  function paperGrid(L, w, h, bs) {
    var gw = Math.ceil(w / bs), gh = Math.ceil(h / bs);
    var g = new Float32Array(gw * gh);
    for (var gy = 0; gy < gh; gy++) {
      for (var gx = 0; gx < gw; gx++) {
        var x0 = gx * bs, x1 = Math.min(w, x0 + bs);
        var y0 = gy * bs, y1 = Math.min(h, y0 + bs);
        var vals = [];
        var step = Math.max(1, Math.floor(bs / 10));
        for (var y = y0; y < y1; y += step) {
          for (var x = x0; x < x1; x += step) vals.push(L[y * w + x]);
        }
        if (!vals.length) { g[gy * gw + gx] = 235; continue; }
        vals.sort(function (a, b) { return a - b; });
        g[gy * gw + gx] = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.90))];
      }
    }
    return { g: g, gw: gw, gh: gh, bs: bs };
  }

  function label(bin, w, h) {
    var labels = new Int32Array(w * h);
    // 这里必须用普通数组：TypedArray 定长且越界写入会被静默丢弃，
    // 之前用 Int32Array(1) 导致 areas[c] 全是 undefined，按面积过滤整段失效。
    var areas = [0], boxes = [null];
    var stack = new Int32Array(w * h);
    var count = 0;
    for (var i = 0; i < w * h; i++) {
      if (!bin[i] || labels[i]) continue;
      count++;
      var sp = 0, area = 0;
      var x0 = w, y0 = h, x1 = 0, y1 = 0;
      stack[sp++] = i;
      labels[i] = count;
      while (sp) {
        var p = stack[--sp];
        var px = p % w, py = (p - px) / w;
        area++;
        if (px < x0) x0 = px; if (px > x1) x1 = px;
        if (py < y0) y0 = py; if (py > y1) y1 = py;
        var q;
        if (px > 0) { q = p - 1; if (bin[q] && !labels[q]) { labels[q] = count; stack[sp++] = q; } }
        if (px < w - 1) { q = p + 1; if (bin[q] && !labels[q]) { labels[q] = count; stack[sp++] = q; } }
        if (py > 0) { q = p - w; if (bin[q] && !labels[q]) { labels[q] = count; stack[sp++] = q; } }
        if (py < h - 1) { q = p + w; if (bin[q] && !labels[q]) { labels[q] = count; stack[sp++] = q; } }
      }
      areas[count] = area;
      boxes[count] = [x0, y0, x1, y1];
    }
    return { count: count, areas: areas, boxes: boxes, labels: labels };
  }

  function normBox(b) {
    if (!b) return { x0: 0, y0: 0, x1: 0, y1: 0 };
    if (b.x0 !== undefined) return { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
    return { x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h };
  }

  /**
   * 这些碎片是否其实属于"同一枚章"（断环/淡章被连通块切碎）——拆章护栏的统一判据。
   * boxes 兼容两种格式：{x0,y0,x1,y1} 或 {x,y,w,h}。满足任一即判为同一枚：
   *   a) 多数块明显细长（宽高比 > 2）——断环弧段/字条；
   *   b) 整体近正方/椭圆(宽高比 0.6~1.7)、有块占据整体中心(五星/内圈字)、
   *      且其余块沿圆周分布(角向覆盖 ≥ 30~40%，块多时放宽到 30%)。
   * 2×2 等多章页整体中心是空隙、centerHit=false，不会被误并。
   */
  function looksLikeOneSeal(boxes) {
    if (!boxes || boxes.length < 3) return false;
    var B = boxes.map(normBox), i;
    var ux0 = 1e9, uy0 = 1e9, ux1 = -1e9, uy1 = -1e9;
    for (i = 0; i < B.length; i++) {
      if (B[i].x0 < ux0) ux0 = B[i].x0;
      if (B[i].y0 < uy0) uy0 = B[i].y0;
      if (B[i].x1 > ux1) ux1 = B[i].x1;
      if (B[i].y1 > uy1) uy1 = B[i].y1;
    }
    var uw = ux1 - ux0, uh = uy1 - uy0, uside = Math.max(uw, uh);
    if (uside <= 0) return false;
    var ucx = (ux0 + ux1) / 2, ucy = (uy0 + uy1) / 2, uar = uw / Math.max(1, uh);
    var elong = 0;
    for (i = 0; i < B.length; i++) {
      var w = B[i].x1 - B[i].x0, h = B[i].y1 - B[i].y0;
      var ar = Math.max(w, h) / Math.max(1, Math.min(w, h));
      if (ar > 2.0) elong++;
    }
    if (elong >= Math.ceil(B.length * 0.5)) return true;
    var centerHit = false;
    for (i = 0; i < B.length; i++) {
      var cx = (B[i].x0 + B[i].x1) / 2, cy = (B[i].y0 + B[i].y1) / 2;
      if ((ucx >= B[i].x0 - 2 && ucx <= B[i].x1 + 2 && ucy >= B[i].y0 - 2 && ucy <= B[i].y1 + 2) ||
          Math.sqrt((cx - ucx) * (cx - ucx) + (cy - ucy) * (cy - ucy)) <= uside * 0.2) { centerHit = true; break; }
    }
    var BINS = 12, bins = new Array(BINS), k;
    for (k = 0; k < BINS; k++) bins[k] = 0;
    for (i = 0; i < B.length; i++) {
      var mcx = (B[i].x0 + B[i].x1) / 2, mcy = (B[i].y0 + B[i].y1) / 2;
      var dx = mcx - ucx, dy = mcy - ucy;
      if (Math.sqrt(dx * dx + dy * dy) <= uside * 0.12) continue;  // 中心块不计入环向覆盖
      var a = Math.atan2(dy, dx);
      var bi = Math.floor(((a + Math.PI) / (2 * Math.PI)) * BINS) % BINS;
      if (bi < 0) bi += BINS;
      bins[bi] = 1;
    }
    var angN = 0;
    for (k = 0; k < BINS; k++) if (bins[k]) angN++;
    var angular = angN / BINS;
    var nearSquare = uar >= 0.6 && uar <= 1.7;
    // 块数较多(≥5)且有中心内容时，方位覆盖只需 1/3 即可（断环段少/分布不均，可能低到 4/12）；
    // 2×2 等真多章布局 centerHit 为 false，不受此放宽影响。
    var angNeed = B.length >= 5 ? 0.30 : 0.40;
    return nearSquare && centerHit && angular >= angNeed;
  }

  /**
   * 极坐标环形覆盖率（V2 定位增强）：把框归一化为椭圆，统计外环带(0.72~1.10R)
   * 在 N 个角向扇区里"有墨"的比例，并检查中心区(0~0.35R)是否有墨。
   * 对断环/椭圆章比连通性更稳，可作为"像一枚章"的几何证据；不强制圆章（椭圆分别归一）。
   * bin: Uint8Array 长 w*h 的墨迹二值（全图）；box 支持 {x,y,w,h} 或 {x0,y0,x1,y1}。
   * 返回 { ring∈[0,1], center∈{0,1}, sectors }。
   */
  function ringCoverage(bin, w, h, box, opts) {
    opts = opts || {};
    var NB = opts.sectors || 16;
    var b = normBox(box);
    var bw = b.x1 - b.x0, bh = b.y1 - b.y0;
    if (bw < 4 || bh < 4) return { ring: 0, center: 0, sectors: NB };
    var cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    var rx = bw / 2, ry = bh / 2;
    var step = Math.max(1, Math.floor(Math.min(rx, ry) / 60));
    var x0 = Math.max(0, Math.floor(cx - rx)), x1 = Math.min(w - 1, Math.ceil(cx + rx));
    var y0 = Math.max(0, Math.floor(cy - ry)), y1 = Math.min(h - 1, Math.ceil(cy + ry));
    var cov = new Uint8Array(NB), center = 0, x, y;
    for (y = y0; y <= y1; y += step) {
      for (x = x0; x <= x1; x += step) {
        if (!bin[y * w + x]) continue;
        var nx = (x - cx) / rx, ny = (y - cy) / ry;
        var r = Math.sqrt(nx * nx + ny * ny);
        if (r >= 0.72 && r <= 1.10) {
          var a = Math.atan2(ny, nx);
          var bi = Math.floor(((a + Math.PI) / (2 * Math.PI)) * NB) % NB;
          if (bi < 0) bi += NB;
          cov[bi] = 1;
        } else if (r < 0.35) {
          center = 1;
        }
      }
    }
    var k, cn = 0;
    for (k = 0; k < NB; k++) if (cov[k]) cn++;
    return { ring: cn / NB, center: center, sectors: NB };
  }

  /**
   * 双阈值 + 连通生长（V2 3.2）：输入像素概率图，输出覆盖率网格的二值 cover。
   * 高阈值(hi)区域作可靠核心种子；低阈值(lo)在网格上作候选外围；
   * 只保留与核心连通的低阈值格（hysteresis），远处孤立的低概率噪声被丢弃——
   * 既救回淡章外围，又避免旧"单阈值 + 无条件膨胀"把相邻块/噪声并进来。
   * grow>0 时在 cover 上再做 grow 次 8 邻域膨胀（保留原断环连接能力）。
   * prob: Float32Array 长 w*h（0~1）；返回 { cover:Uint8Array(gw*gh), gw, gh, f }。
   */
  function coverFromProb(prob, w, h, opts) {
    opts = opts || {};
    var f = Math.max(2, opts.f || 2);
    var hi = opts.hi === undefined ? 0.55 : opts.hi;
    var lo = opts.lo === undefined ? 0.22 : opts.lo;
    var tS = opts.tStrong === undefined ? 0.10 : opts.tStrong;
    var tW = opts.tWeak === undefined ? 0.02 : opts.tWeak;
    var grow = opts.grow || 0;
    var gw = Math.ceil(w / f), gh = Math.ceil(h / f), cells = f * f;
    var sc = new Float32Array(gw * gh), wc = new Float32Array(gw * gh);
    var x, y, c;
    for (y = 0; y < h; y++) {
      var gy = (y / f) | 0, row = gy * gw;
      for (x = 0; x < w; x++) {
        var p = prob[y * w + x], cc = row + ((x / f) | 0);
        if (p > hi) sc[cc] += 1;
        if (p > lo) wc[cc] += 1;
      }
    }
    var strong = new Uint8Array(gw * gh), weak = new Uint8Array(gw * gh);
    for (c = 0; c < strong.length; c++) {
      strong[c] = sc[c] / cells >= tS ? 1 : 0;
      weak[c] = wc[c] / cells >= tW ? 1 : 0;
    }
    var cover = new Uint8Array(gw * gh), stack = new Int32Array(gw * gh), sp = 0;
    for (c = 0; c < strong.length; c++) if (strong[c]) { cover[c] = 1; stack[sp++] = c; }
    while (sp) {
      var q = stack[--sp], qx = q % gw, qy = (q - qx) / gw;
      for (var dy = -1; dy <= 1; dy++) {
        var ny = qy + dy; if (ny < 0 || ny >= gh) continue;
        for (var dx = -1; dx <= 1; dx++) {
          var nx = qx + dx; if (nx < 0 || nx >= gw) continue;
          var nq = ny * gw + nx;
          if (weak[nq] && !cover[nq]) { cover[nq] = 1; stack[sp++] = nq; }
        }
      }
    }
    for (var g = 0; g < grow; g++) {
      var out = new Uint8Array(cover);
      for (var yy = 0; yy < gh; yy++) {
        for (var xx = 0; xx < gw; xx++) {
          if (cover[yy * gw + xx]) continue;
          var hit = 0;
          for (var ddy = -1; ddy <= 1 && !hit; ddy++) {
            for (var ddx = -1; ddx <= 1; ddx++) {
              var y2 = yy + ddy, x2 = xx + ddx;
              if (y2 >= 0 && y2 < gh && x2 >= 0 && x2 < gw && cover[y2 * gw + x2]) { hit = 1; break; }
            }
          }
          if (hit) out[yy * gw + xx] = 1;
        }
      }
      cover = out;
    }
    return { cover: cover, gw: gw, gh: gh, f: f };
  }

  /**
   * 在 imgData 里找墨迹外接框。

   * opts.padPct   外扩比例（占 max(w,h) 的比例，默认 0.06）
   * opts.square   是否强制正方形（圆章/方章用；长条章关掉）
   * opts.minGrow  最少外扩像素
   */
  function findRoi(imgData, opts) {
    opts = opts || {};
    var w = imgData.width, h = imgData.height, d = imgData.data, n = w * h;
    var padPct = opts.padPct === undefined ? 0.05 : opts.padPct;
    var square = opts.square !== false;
    var minGrow = opts.minGrow === undefined ? 8 : opts.minGrow;
    // 2 倍超采样的硬门槛：classic 里 max(w,h)*ss > 3200 就退回 1 倍，
    // 所以收紧后的框长边要尽量压在 1580 以内（留 20px 余量），细笔画才不掉档。
    var maxSide = opts.maxSide === undefined ? 1596 : opts.maxSide;

    var L = new Float32Array(n), ink = new Float32Array(n);
    for (var i = 0, p = 0; i < n; i++, p += 4) {
      var r = d[p], g = d[p + 1], b = d[p + 2];
      L[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      var mxGB = g > b ? g : b, mxRG = r > g ? r : g;
      var s1 = r - mxGB, s2 = b - mxRG;
      ink[i] = s1 > s2 ? (s1 > 0 ? s1 : 0) : (s2 > 0 ? s2 : 0);
    }
    var pm = paperGrid(L, w, h, Math.max(24, Math.round(Math.min(w, h) / 18)));

    // 墨迹判定：有色彩 + 明显比纸暗（宽松一点，淡章的尾巴也能带上）
    var bin = new Uint8Array(n);
    var inkN = 0;
    for (var y = 0; y < h; y++) {
      var gy = Math.min(pm.gh - 1, Math.floor(y / pm.bs));
      for (var x = 0; x < w; x++) {
        var idx = y * w + x;
        var gx = Math.min(pm.gw - 1, Math.floor(x / pm.bs));
        var paper = pm.g[gy * pm.gw + gx];
        if (paper < 40) paper = 40;
        var dark = (paper - L[idx]) / paper;
        if (ink[idx] > 24 && dark > 0.10) { bin[idx] = 1; inkN++; }
      }
    }
    if (inkN < 200) return null;

    var lab = label(bin, w, h);
    var maxA = 0;
    for (var c = 1; c <= lab.count; c++) if (lab.areas[c] > maxA) maxA = lab.areas[c];
    // 只认"够大"的块（环、正文、编号弧），碎点、纸屑不参与定框；
    // 门槛放得比较低（最大块的 1.5%）——顶部的编号弧比主环小得多，漏掉它就会把数字切掉。
    var keepA = Math.max(150, maxA * 0.015);
    var bx0 = w, by0 = h, bx1 = 0, by1 = 0, kept = 0;
    for (var c2 = 1; c2 <= lab.count; c2++) {
      if (lab.areas[c2] < keepA) continue;
      var b2 = lab.boxes[c2];
      if (b2[0] < bx0) bx0 = b2[0];
      if (b2[1] < by0) by0 = b2[1];
      if (b2[2] > bx1) bx1 = b2[2];
      if (b2[3] > by1) by1 = b2[3];
      kept++;
    }
    if (!kept) return null;

    var bw = bx1 - bx0 + 1, bh = by1 - by0 + 1;
    var grow = Math.max(minGrow, Math.round(Math.max(bw, bh) * padPct));
    // 长边要压到 2 倍超采样的门槛以内：先按比例留白，超了就只留"最少的边"
    var side0 = Math.max(bw, bh);
    if (side0 + grow * 2 > maxSide && side0 + minGrow * 2 <= maxSide) {
      grow = Math.max(minGrow, Math.floor((maxSide - side0) / 2));
    }
    var cx = (bx0 + bx1) / 2, cy = (by0 + by1) / 2;
    var halfW = bw / 2 + grow, halfH = bh / 2 + grow;

    var ar = bw / bh;
    var isStrip = ar > 1.9 || ar < 0.52;      // 长条章/骑缝章：保持长宽比
    if (square && !isStrip) {
      var half = Math.max(halfW, halfH);
      halfW = halfH = half;
    }

    var x0f = Math.max(0, Math.round(cx - halfW));
    var y0f = Math.max(0, Math.round(cy - halfH));
    var x1f = Math.min(w, Math.round(cx + halfW));
    var y1f = Math.min(h, Math.round(cy + halfH));

    var out = { x: x0f, y: y0f, w: x1f - x0f, h: y1f - y0f, ink: inkN / n, kept: kept, strip: isStrip };
    // 边上有"半截"的邻居：框架外的小字/编号带一旦被框切成半行，导出图底边就留一条红糊噪点。
    // 处理原则——被切的那块如果大部分在框外（>60%），说明它不是这枚章的一部分，
    // 把边往里收到它的外沿、整块排除；如果大部分在框内，说明是本该带上的小字，别动（宁可带上也不能切）。
    // 实测 48_校对章：底部"校对专用"只有 1/4 在框内 → 收边后整块排除，导出图干净。
    if (opts.edgeSnap !== false && kept) {
      var c3, bb3, a3, ov, len;
      for (c3 = 1; c3 <= lab.count; c3++) {
        a3 = lab.areas[c3]; bb3 = lab.boxes[c3];
        if (a3 < 60) continue;  // 面积不设上限：正文小字经常比环还"重"
        // 下边
        if (bb3[1] < out.y + out.h && bb3[3] >= out.y + out.h - 3) {
          len = bb3[3] - bb3[1] + 1; if (len > out.h * 0.3) continue; ov = out.y + out.h - bb3[1];
          if (ov / len < 0.4) out.h = Math.max(32, bb3[1] - 2 - out.y);
        }
        // 上边
        if (bb3[3] > out.y && bb3[1] <= out.y + 3) {
          len = bb3[3] - bb3[1] + 1; if (len > out.h * 0.3) continue; ov = bb3[3] - out.y;
          if (ov / len < 0.4) { var ny = bb3[3] + 2; out.h = Math.max(32, out.h - (ny - out.y)); out.y = ny; }
        }
        // 右边
        if (bb3[0] < out.x + out.w && bb3[2] >= out.x + out.w - 3) {
          len = bb3[2] - bb3[0] + 1; if (len > out.w * 0.3) continue; ov = out.x + out.w - bb3[0];
          if (ov / len < 0.4) out.w = Math.max(32, bb3[0] - 2 - out.x);
        }
        // 左边
        if (bb3[2] > out.x && bb3[0] <= out.x + 3) {
          len = bb3[2] - bb3[0] + 1; if (len > out.w * 0.3) continue; ov = bb3[2] - out.x;
          if (ov / len < 0.4) { var nx = bb3[2] + 2; out.w = Math.max(32, out.w - (nx - out.x)); out.x = nx; }
        }
      }
    }
    // 兜底：框几乎等于整图（说明这图里到处是红字/红框），不如别裁
    if (out.w * out.h > n * 0.985) return null;
    if (out.w < 32 || out.h < 32) return null;
    return out;
  }

  /** 是否需要裁：墨迹框只占整图一小部分时才有收益（否则裁了只是多一次重采样） */
  function worthCropping(imgData, roi, opts) {
    opts = opts || {};
    var lim = opts.minShrink === undefined ? 0.86 : opts.minShrink;
    if (!roi) return false;
    return (roi.w * roi.h) / (imgData.width * imgData.height) < lim;
  }

  /**
   * 一页多章：把彩色墨迹按"连通块 + 邻近合并"分组成一枚枚章，返回各自外接框。
   *
   * 为什么不用模型的区域：u2netp 只输出一张显著性 mask，章靠得近就会整片连成一个 blob
   * （合成 2×2 / 3×3 章页实测 mask 覆盖率 67%/77%，只返回 1 个区域）。这里用颜色更可靠的
   * 连通块补上这一刀：先按连通块，再按"外扩后相交"合并（环形框会把内部星、字一起并进来），
   * 最后按面积/尺寸过滤掉碎点和单字。
   *
   * 返回 [{x,y,w,h,area,share}]，按面积从大到小；判定不了（<2 组）时返回 []，调用方按原框处理。
   */
  function splitInk(imgData, opts) {
    opts = opts || {};
    var w = imgData.width, h = imgData.height, d = imgData.data, n = w * h;
    var minShare = opts.minShare === undefined ? 0.03 : opts.minShare;   // 每组至少占墨量 3%
    var maxGroups = opts.maxGroups || 16;

    var L = new Float32Array(n), ink = new Float32Array(n);
    for (var i = 0, p = 0; i < n; i++, p += 4) {
      var r = d[p], g = d[p + 1], b = d[p + 2];
      L[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      var mxGB = g > b ? g : b, mxRG = r > g ? r : g;
      var s1 = r - mxGB, s2 = b - mxRG;
      ink[i] = s1 > s2 ? (s1 > 0 ? s1 : 0) : (s2 > 0 ? s2 : 0);
    }
    var pm = paperGrid(L, w, h, Math.max(24, Math.round(Math.min(w, h) / 18)));
    var bin = new Uint8Array(n), inkN = 0;
    for (var y = 0; y < h; y++) {
      var gy = Math.min(pm.gh - 1, Math.floor(y / pm.bs));
      for (var x = 0; x < w; x++) {
        var idx = y * w + x;
        var gx = Math.min(pm.gw - 1, Math.floor(x / pm.bs));
        var paper = pm.g[gy * pm.gw + gx];
        if (paper < 40) paper = 40;
        var dark = (paper - L[idx]) / paper;
        if (ink[idx] > 28 && dark > 0.06) { bin[idx] = 1; inkN++; }
      }
    }
    if (inkN < 400) return [];
    var lab = label(bin, w, h);

    // 只留"像一枚章"的块：面积 ≥ 最大块的 1.2%，且不是细线
    var maxA = 0, c;
    for (c = 1; c <= lab.count; c++) if (lab.areas[c] > maxA) maxA = lab.areas[c];
    var keepA = Math.max(120, maxA * 0.012);
    var comps = [];
    for (c = 1; c <= lab.count; c++) {
      if (lab.areas[c] < keepA) continue;
      var bx = lab.boxes[c];
      comps.push({ x0: bx[0], y0: bx[1], x1: bx[2], y1: bx[3], area: lab.areas[c] });
    }
    if (!comps.length) return [];

    // 合并半径：按最大块的尺寸取，别用图幅（整页图会把相邻两枚章直接并掉）
    var bigSide = 0;
    for (var k = 0; k < comps.length; k++) {
      bigSide = Math.max(bigSide, comps[k].x1 - comps[k].x0, comps[k].y1 - comps[k].y0);
    }
    var grow = Math.max(6, Math.round(bigSide * 0.07));

    // 两轮合并：
    //   1) 包含关系——环形/方框的 bbox 把内部的星、字、编号整块包住，直接并进去（不扩边）
    //   2) 间距 ≤ max(6, 2% 最大块) 的相贴块——断成两截的环、骑缝章被切开的边
    // 不用"按百分比外扩"来并：外扩 5% 会把相邻两枚章也并成一坨（合成 2×2 页实测会全并）。
    var par = comps.map(function (_, i2) { return i2; });
    function find(a) { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; }
    function uni(a, b) { a = find(a); b = find(b); if (a !== b) par[a] = b; }
    function inside(A, B) {           // A 被 B 包住（容差 2px）
      return A.x0 >= B.x0 - 2 && A.y0 >= B.y0 - 2 && A.x1 <= B.x1 + 2 && A.y1 <= B.y1 + 2;
    }
    for (var i3 = 0; i3 < comps.length; i3++) {
      for (var j3 = 0; j3 < comps.length; j3++) {
        if (i3 === j3) continue;
        var A = comps[i3], B = comps[j3];
        if (inside(A, B) && (B.area >= A.area * 3)) uni(i3, j3);   // 小的并进大的
      }
    }
    var gapTol = Math.max(6, Math.round(bigSide * 0.02));
    for (var i5 = 0; i5 < comps.length; i5++) {
      for (var j5 = i5 + 1; j5 < comps.length; j5++) {
        var A2 = comps[i5], B2 = comps[j5];
        var dx = Math.max(0, Math.max(A2.x0 - B2.x1, B2.x0 - A2.x1));
        var dy = Math.max(0, Math.max(A2.y0 - B2.y1, B2.y0 - A2.y1));
        if (dx <= gapTol && dy <= gapTol) uni(i5, j5);
      }
    }
    var groups = {};
    for (var i4 = 0; i4 < comps.length; i4++) {
      var root = find(i4), cm = comps[i4];
      var gp = groups[root];
      if (!gp) gp = groups[root] = { x0: cm.x0, y0: cm.y0, x1: cm.x1, y1: cm.y1, area: 0 };
      gp.x0 = Math.min(gp.x0, cm.x0); gp.y0 = Math.min(gp.y0, cm.y0);
      gp.x1 = Math.max(gp.x1, cm.x1); gp.y1 = Math.max(gp.y1, cm.y1);
      gp.area += cm.area;
    }
    var listAll = Object.keys(groups).map(function (key) {
      var gp2 = groups[key], gw = gp2.x1 - gp2.x0 + 1, gh2 = gp2.y1 - gp2.y0 + 1;
      return { x0: gp2.x0, y0: gp2.y0, x1: gp2.x1, y1: gp2.y1, w: gw, h: gh2, area: gp2.area, ar: gw / gh2 };
    });
    if (opts.dbg) opts.dbg({ inkN: inkN, comps: comps.length, groups: listAll.length, all: listAll.map(function (o) { return [o.w, o.h, o.area, +o.ar.toFixed(2)]; }) });
    var list = listAll.filter(function (gp3) {
      return gp3.area >= inkN * minShare && Math.max(gp3.w, gp3.h) >= Math.min(w, h) * 0.06 &&
             gp3.ar >= 0.18 && gp3.ar <= 5.5;
    });
    list.sort(function (a2, b2) { return b2.area - a2.area; });
    // 大块旁边的小碎块（章的编号带、日期行、纸上的一个小墨点）不能当成第二枚章输出：
    // 真章彼此面积是同一量级，碎片只有主块的百分之几。实测 46_校对章 会多出一张 89x40 的碎块。
    var maxArea = list.length ? list[0].area : 0;
    list = list.filter(function (gp5, i5) { return i5 === 0 || gp5.area >= maxArea * 0.08; });
    list = list.slice(0, maxGroups);
    if (opts.dbg) opts.dbg({ inkN: inkN, comps: comps.length, groups: Object.keys(groups).length, kept: list.length });
    if (list.length < 2) return [];

    // 断环/圆章误拆护栏：这些碎片若其实属于同一枚章，就不拆（返回空，调用方按整框处理）。
    if (looksLikeOneSeal(list)) return [];



    // 每个框按 max(w,h)*5% 外扩，并夹在图内
    return list.map(function (gp4) {
      var pad = Math.max(8, Math.round(Math.max(gp4.w, gp4.h) * 0.05));
      var x0 = Math.max(0, gp4.x0 - pad), y0 = Math.max(0, gp4.y0 - pad);
      var x1 = Math.min(w, gp4.x1 + pad + 1), y1 = Math.min(h, gp4.y1 + pad + 1);
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, area: gp4.area, share: gp4.area / inkN };
    });
  }

  return { findRoi: findRoi, worthCropping: worthCropping, splitInk: splitInk, label: label, looksLikeOneSeal: looksLikeOneSeal, ringCoverage: ringCoverage, coverFromProb: coverFromProb };
});



