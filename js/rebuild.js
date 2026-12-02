/**
 * rebuild.js —— 「按文字重建」：按国标公章的几何规矩，用文字重绘一枚 300dpi 的电子章。
 *
 * 这不是抠图，是重绘：抠图只能搬源图里已有的像素，源图上被打成散点、缺笔画的章，
 * 抠完永远是断的。这里用同一枚章自己的几何参数（直径、环宽、星径、环绕角度）重新排版，
 * 输出干净的 40mm / 300dpi 透明 PNG。
 *
 * 纯 Canvas 2D，不依赖任何外部字体文件（用系统自带的宋体）。
 */
(function (root) {
  'use strict';

  var D2R = Math.PI / 180;

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  /**
   * opts:
   *   text     环绕的公司/单位名称（必填）
   *   sub      下方横排的章名，如「合同专用章」（可空）
   *   no       底部编号（可空）
   *   mm       外径毫米，默认 40
   *   dpi      默认 300
   *   color    印色，默认 #cf0f1c
   *   star     是否画中央五角星，默认 true
   *   double   是否画内细环（双环），默认 true
   *   font     字体族
   * 返回 { canvas, size, px }
   */
  function renderSeal(opts) {
    var o = opts || {};
    var mm = Number(o.mm) || 40;
    var dpi = Number(o.dpi) || 300;
    var size = Math.round(mm * dpi / 25.4);      // 40mm@300dpi = 472px
    var SS = 3;                                  // 3 倍超采样，缩回去边缘才干净
    var S = size * SS;
    var D = S;

    var cv = document.createElement('canvas');
    cv.width = cv.height = S;
    var ctx = cv.getContext('2d', { willReadFrequently: true });
    var color = o.color || '#cf0f1c';
    var font = o.font || '"SimSun", "宋体", "Songti SC", serif';

    ctx.clearRect(0, 0, S, S);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineJoin = 'miter';
    ctx.lineCap = 'butt';

    var cx = S / 2, cy = S / 2;
    var Rout = D * 0.5 - D * 0.012;              // 外边沿（留一点点空边，和素材图一致）
    var ringT = D * 0.028;                       // 环宽 ≈1.1mm（40mm 章）
    var innerGap = D * 0.014;                    // 双环之间的空
    var innerT = D * 0.008;                      // 内细线 ≈0.32mm

    // 1) 外环
    ctx.beginPath();
    ctx.arc(cx, cy, Rout - ringT / 2, 0, Math.PI * 2);
    ctx.lineWidth = ringT;
    ctx.stroke();

    // 2) 内细环（双线章）
    if (o.double !== false) {
      ctx.beginPath();
      ctx.arc(cx, cy, Rout - ringT - innerGap - innerT / 2, 0, Math.PI * 2);
      ctx.lineWidth = innerT;
      ctx.stroke();
    }

    // 3) 中央五角星（外接圆直径约 0.34D）
    if (o.star !== false) {
      var Rs = D * 0.168, r5 = Rs * 0.382;
      ctx.beginPath();
      for (var i = 0; i < 5; i++) {
        var a1 = -90 * D2R + i * 72 * D2R;
        var a2 = a1 + 36 * D2R;
        ctx.lineTo(cx + Rs * Math.cos(a1), cy + Rs * Math.sin(a1));
        ctx.lineTo(cx + r5 * Math.cos(a2), cy + r5 * Math.sin(a2));
      }
      ctx.closePath();
      ctx.fill();
    }

    // 4) 环绕文字：8 点钟 → 4 点钟（200° → 340°，经过正上方 270°）
    var text = String(o.text || '').trim();
    var chars = Array.from(text);
    if (chars.length) {
      var spanDeg = clamp(118 + chars.length * 4.4, 150, 208);
      var Rc = Rout - ringT - innerGap - D * 0.020;
      var fs0 = D * 0.112;                        // 字高 ≈4.45mm
      var pitch = (spanDeg * D2R * Rc) / chars.length;
      var fs = Math.min(fs0, pitch * 1.04);       // 字多就自动缩字号
      Rc = Rout - ringT - innerGap - D * 0.018 - fs * 0.56;
      pitch = (spanDeg * D2R * Rc) / chars.length;
      fs = Math.min(fs0, pitch * 1.04);
      var sx = clamp(pitch / fs * 0.98, 0.62, 1);  // 字太密就横向压窄一点，像真实铜章

      ctx.font = '600 ' + fs.toFixed(1) + 'px ' + font;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      var start = (270 - spanDeg / 2) * D2R;
      var step = spanDeg / chars.length * D2R;
      for (var k = 0; k < chars.length; k++) {
        var ang = start + (k + 0.5) * step;
        var px = cx + Rc * Math.cos(ang), py = cy + Rc * Math.sin(ang);
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(ang + Math.PI / 2);
        ctx.scale(sx, 1);
        ctx.fillText(chars[k], 0, 0);
        ctx.restore();
      }
    }

    // 5) 下方横排章名（合同专用章 / 财务专用章 …）
    var sub = String(o.sub || '').trim();
    if (sub) {
      var fsSub = D * 0.078;
      ctx.font = '600 ' + fsSub.toFixed(1) + 'px ' + font;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      var ySub = cy + D * (o.star === false ? 0.20 : 0.238);
      if (ctx.letterSpacing !== undefined) ctx.letterSpacing = (D * 0.006).toFixed(1) + 'px';
      ctx.fillText(sub, cx, ySub);
      if (ctx.letterSpacing !== undefined) ctx.letterSpacing = '0px';
    }

    // 6) 底部编号
    var no = String(o.no || '').trim();
    if (no) {
      var fsNo = D * 0.050;
      ctx.font = '600 ' + fsNo.toFixed(1) + 'px ' + font;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      var yNo = cy + D * (sub ? 0.338 : (o.star === false ? 0.245 : 0.30));
      ctx.fillText(no, cx, yNo);
    }

    // 缩回目标尺寸（面积平均，得到柔边）
    var out = document.createElement('canvas');
    out.width = out.height = size;
    var octx = out.getContext('2d', { willReadFrequently: true });
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    octx.drawImage(cv, 0, 0, size, size);
    return { canvas: out, size: size, px: size };
  }

  root.SealRebuild = { renderSeal: renderSeal };
})(typeof window !== 'undefined' ? window : globalThis);
