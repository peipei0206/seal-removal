/**
 * preset.js —— 按"章"本身的样子推荐一套预设（纯函数，Node 里也能跑）
 *
 * 推荐只看图的物理特征，不看文件名：
 *   色相（红/蓝/无彩色）、墨量、平均浓度、纸面是否平、黑字是否比印油多、锐度。
 * 输出 key 只落在界面现有的几档上：std（新章）/ hybrid（老章偏糊）/ faint（淡章）/ overtext（压在黑字上）。
 */
(function () {
  'use strict';

  /** 缩到长边 ≤ max（最近邻，够用且快） */
  function shrink(img, max) {
    var w = img.width, h = img.height;
    var k = Math.min(1, max / Math.max(w, h));
    if (k >= 1) return img;
    var tw = Math.max(1, Math.round(w * k)), th = Math.max(1, Math.round(h * k));
    var o = new Uint8ClampedArray(tw * th * 4);
    for (var y = 0; y < th; y++) {
      var sy = Math.min(h - 1, Math.floor((y + 0.5) / k));
      for (var x = 0; x < tw; x++) {
        var sx = Math.min(w - 1, Math.floor((x + 0.5) / k));
        var s = (sy * w + sx) * 4, d = (y * tw + x) * 4;
        o[d] = img.data[s]; o[d + 1] = img.data[s + 1]; o[d + 2] = img.data[s + 2]; o[d + 3] = 255;
      }
    }
    return { width: tw, height: th, data: o };
  }

  function histMedian(h, total) {
    var acc = 0, half = total * 0.5;
    for (var i = 0; i < h.length; i++) { acc += h[i]; if (acc >= half) return i; }
    return 0;
  }

  function stats(img) {
    var w = img.width, h = img.height, d = img.data, n = w * h;
    var hl = new Int32Array(256), i, p = 0;
    for (i = 0; i < n; i++, p += 4) {
      hl[Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2])]++;
    }
    var paperL = histMedian(hl, n);

    var hr = new Int32Array(256), hb = new Int32Array(256);
    var chromaN = 0, darkN = 0, grayN = 0, chromaSum = 0;
    var sharpSum = 0, sharpN = 0;
    var GB = 8, gw = Math.ceil(w / GB), gh = Math.ceil(h / GB);
    var bSum = new Float64Array(gw * gh), bN = new Int32Array(gw * gh);
    p = 0;
    for (i = 0; i < n; i++, p += 4) {
      var r = d[p], g = d[p + 1], b = d[p + 2];
      var L = 0.299 * r + 0.587 * g + 0.114 * b;
      var mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      var mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      var ch = mx - mn;
      var rm = r - (g > b ? g : b); if (rm > 0) hr[Math.round(rm)]++;
      var bm = b - (r > g ? r : g); if (bm > 0) hb[Math.round(bm)]++;
      if (ch > 25) { chromaN++; chromaSum += ch; }
      else if (L < paperL - 45) darkN++;      // 中性深灰/黑字
      else if (L < paperL - 22) grayN++;      // 中性中灰（灰雾/阴影/糊边）
      if (ch <= 12 && Math.abs(L - paperL) < 25) {
        var gx = Math.min(gw - 1, Math.floor((i % w) / GB)), gy = Math.min(gh - 1, Math.floor(Math.floor(i / w) / GB));
        bSum[gy * gw + gx] += L; bN[gy * gw + gx]++;
        if (i % w < w - 1) { sharpSum += Math.abs(L - (0.299 * d[p + 4] + 0.587 * d[p + 5] + 0.114 * d[p + 6])); sharpN++; }
      }
    }
    var paperStd = 0, bm2 = [];
    for (i = 0; i < bSum.length; i++) if (bN[i] > 30) bm2.push(bSum[i] / bN[i]);
    if (bm2.length) {
      var mu = bm2.reduce(function (a, c) { return a + c; }, 0) / bm2.length;
      paperStd = Math.sqrt(bm2.reduce(function (a, c) { return a + (c - mu) * (c - mu); }, 0) / bm2.length);
    }
    var sharp = sharpN ? sharpSum / sharpN : 0;
    var pRed = histMedian(hr, n), pBlue = histMedian(hb, n);
    var mR = 0, mB = 0;
    p = 0;
    for (i = 0; i < n; i++, p += 4) {
      var r2 = d[p], g2 = d[p + 1], b2 = d[p + 2];
      var er = (r2 - (g2 > b2 ? g2 : b2)) - pRed - 10;
      var eb = (b2 - (r2 > g2 ? r2 : g2)) - pBlue - 10;
      if (er > 0) mR += er;
      if (eb > 0) mB += eb;
    }
    return {
      w: w, h: h, n: n,
      paperL: paperL,
      paperStd: paperStd,
      inkRatio: chromaN / n,             // 彩色墨占比
      darkRatio: darkN / n,              // 中性黑字占比
      grayShadow: grayN / n,             // 中性中灰占比（灰雾/阴影/糊边）
      meanChrom: chromaN ? chromaSum / chromaN : 0,
      sharp: sharp,                      // 纸面高频能量（糊不糊）
      massRed: mR / n,                   // 超纸色基线的红/蓝色彩量（每像素均值）
      massBlue: mB / n
    };
  }

  /**
   * 推荐只落在界面现有的几档：
   *   淡章/褪色  → faint
   *   压在黑字上  → overtext
   *   新章(干净锐利鲜艳) → std
   *   其余(老章/翻拍偏糊) → hybrid
   * @param {ImageData|{width,height,data}} imgData 任意尺寸（内部缩到 520 判断）
   * @param {Object} [o] {side: 章体短边像素(可选)}
   * @returns {{key:string, type:string, reason:string, sig:Object}}
   */
  function recommend(imgData, o) {
    o = o || {};
    var s = stats(shrink(imgData, 520));
    function pct(x) { return (x * 100).toFixed(1) + '%'; }

    // 1) 淡章 / 褪色老章：墨少或平均饱和度低
    if (s.inkRatio < 0.012 || s.meanChrom < 42) {
      return { key: 'faint', type: '淡章 / 褪色老章', reason: '墨量 ' + pct(s.inkRatio) + '，平均饱和 ' + Math.round(s.meanChrom), sig: s };
    }
    // 2) 压在黑字上：中性黑字比彩色墨还多
    if (s.darkRatio > 0.02 && s.darkRatio > s.inkRatio * 1.05) {
      return { key: 'overtext', type: '压在黑字上', reason: '黑字 ' + pct(s.darkRatio) + ' / 红墨 ' + pct(s.inkRatio), sig: s };
    }
    // 3) 老淡印章（纸面斑驳 / 翻拍、墨偏淡偏糊）：推荐「保真补章」——它保真提实、
    //    不从阈值平涂，数字/细笔画不会被切糊，比强平涂的 faint 更适合"字迹还在、
    //    只是淡 / 空心 / 带印泥污渍"的老章。判据主要看纸面不平（斑驳）程度。
    if (s.paperStd > 2.5 && s.meanChrom < 110 && s.sharp < 1.6) {
      return { key: 'refix', type: '老淡印章（纸面斑驳）', reason: '纸面花 ' + s.paperStd.toFixed(1) + '，饱和 ' + Math.round(s.meanChrom), sig: s };
    }
    // 4) 新章：干净、鲜艳、锐利、纸面平整
    if (s.sharp >= 1.8 && s.meanChrom >= 95 && s.paperStd <= 6 &&
        s.inkRatio >= 0.012 && s.inkRatio <= 0.30) {
      return { key: 'std', type: '新章（干净锐利）', reason: '饱和 ' + Math.round(s.meanChrom) + '，锐度 ' + s.sharp.toFixed(1), sig: s };
    }
    // 4) 其余老章 / 翻拍偏糊：质感清晰，保印泥柔边、不把笔画切碎
    return { key: 'hybrid', type: '老章 / 翻拍偏糊', reason: '锐度 ' + s.sharp.toFixed(2) + '，饱和 ' + Math.round(s.meanChrom), sig: s };
  }

  var API = { recommend: recommend, stats: stats, shrink: shrink };
  if (typeof window !== 'undefined') window.SealPreset = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
