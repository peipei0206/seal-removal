/**
 * smartfix.js —— 「一键智能修复」的自适应诊断+规划（纯函数，Node 里也能跑）
 *
 * 拿到任意一枚章，先量它"是什么样"（墨量、色浓度、黑字占比、纸面斑驳、锐度），
 * 据此自动决定这一枚该走哪条修复路线、修到什么程度——不同章得到不同参数，不写死一套。
 *
 * 全部路线都走「保真底」（faithful）：1:1 保住字形/笔画/编号，绝不做阈值平涂重绘
 * （强平涂会把颗粒/密排细字切没，实测 2a39 丢字）。所以任意章都不会丢字迹。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SealSmartfix = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  // A. 保真匀色：保住字形，把有印像素提满 + 统一印色（去颗粒/浓淡）—— 干净/老/淡章基座
  // fairhRedGate 一律开：它按"通道专一度"把非印油色（灰/黑/偏色纸底）清零。
  //   · 白纸 + 淡红字：纸底专一度≈0，门控阈值自适应到 ≈5，浅红墨边缘保住（不削字）；
  //   · 米黄/旧纸：纸底专一度 6~8，阈值自适应抬到 ≈18~20，整片纸雾被压掉（否则淡章会过抠半张纸）。
  // 只有「去灰雾」需要更狠，显式传 satLo（如 18）。不传就自适应。
  function faithfulUniform(lo, hi, autoLevel, satLo, local) {
    var o = {
      faithful: true, faithRedGate: true,
      faithPush: true, faithPushLo: lo, faithPushHi: hi, faithPushTint: 1.0,
      sealColorStandard: true, smartRing: true, smartStar: true, blobReject: true,
      faithFillHoles: true
    };
    if (local) o.faithLocal = true;
    if (satLo !== undefined) o.faithSatLo = satLo;
    if (autoLevel) { o.faithAutoLevel = true; o.faithAutoLoFrac = 0.20; o.faithAutoHiFrac = 0.65; }
    return o;
  }
  // B. 去噪保真：闭运算把颗粒散点连成笔画、去散斑，再提实匀色 —— 颗粒/翻拍偏糊，去颗粒不丢字
  function faithfulDenoise(lo, hi, closeR, local) {
    var o = {
      faithful: true, faithRedGate: true,
      faithPush: true, faithPushLo: lo, faithPushHi: hi, faithPushTint: 1.0,
      faithClose: closeR, sealColorStandard: true,
      smartRing: true, smartStar: true, blobReject: true,
      faithFillHoles: true
    };
    if (local) o.faithLocal = true;
    return o;
  }

  /**
   * @param {Object} sig preset.js 的 stats：{inkRatio,meanChrom,darkRatio,paperStd,sharp}
   * @returns {{route:string, reason:string, opts:Object}}
   */
  function plan(sig) {
    sig = sig || {};
    var ink = sig.inkRatio || 0, chrom = sig.meanChrom || 0;
    var dark = sig.darkRatio || 0, pstd = sig.paperStd || 0, sharp = sig.sharp || 0;
    var gray = sig.grayShadow || 0;
    function pct(x) { return (x * 100).toFixed(1) + '%'; }

    // 0) 无色结构：几乎没有彩墨 → 再分两种
    //    · 有暗部(dark>0)：钢印/无色压痕（侧光有阴影）→ 引擎灰度浮雕路径出"压痕形状"
    //    · 无暗部(dark≈0)：重灰雾把彩墨抹平（连暗影都没了）→ 背景减除的"去雾结构"提取
    if (ink < 0.006 && chrom < 20) {
      if (dark > 0.001) {
        return { route: 'steel', reason: '无色压痕/钢印（彩墨 ' + pct(ink) + '）', opts: { colorMode: 'auto' } };
      }
      return { route: 'fog', reason: '重灰雾（彩墨被雾抹平）', opts: { fog: true, sealColor: '#cf0f1c' } };
    }
    // 1) 压在正文上：中性黑字比彩墨还多 → 红门控保真，去掉正文黑字（门控自适应即够，黑字专一度≈0）
    if (dark > 0.02 && dark > ink * 1.05) {
      return { route: 'overtext', reason: '压在正文上（黑字 ' + pct(dark) + '）', opts: faithfulUniform(0.10, 0.36, false) };
    }
    // 2) 灰雾/阴影：大面积中性中灰（拍照散射灰、遮挡）→ 固定较高门限 18 把灰色压掉，只留印墨
    if (gray > 0.04) {
      return { route: 'shadow', reason: '灰雾/阴影（中灰 ' + pct(gray) + '）', opts: faithfulUniform(0.10, 0.36, false, 18) };
    }
    // 3) 打印颗粒 / 翻拍偏糊 → 去噪保真（闭运算连笔画 + 提实匀色），不丢字迹
    if (sharp > 1.8) {
      // 轻量化（实测 u2 翻拍章"太重"）：① 闭运算只在**很糊**（sharp>5）时用且半径封顶 1，
      // 否则膨胀笔画、结块；② 提实上界抬到 0.30~0.42，抗锯齿边保留一点透明，笔画显细；
      // ③ 弱信号救援门槛 faithLocalG 0.22→0.12，只救"几乎完全看不见"的淡字，边沿/颗粒不再被抬粗。
      var closeR = sharp > 5 ? 1 : 0;
      var lo = clamp(0.06 - (sharp - 1.8) * 0.008, 0.04, 0.06);
      var hi = clamp(0.42 - (sharp - 1.8) * 0.015, 0.30, 0.42);
      var rbo = faithfulDenoise(lo, hi, closeR, true);
      rbo.faithLocalG = 0.12;
      rbo.faithOpen = 1;   // 开运算削掉笔画边缘粘着的纸纹/墨点颗粒（颗粒/翻拍图常见）
      return { route: 'rebuild', reason: '颗粒/翻拍偏糊（锐度 ' + sharp.toFixed(1) + '）', opts: rbo };
    }
    // 3) 纸面斑驳老章 → 保真匀色（保住字形，去掉斑驳浓淡）
    if (pstd > 2.5) {
      return { route: 'flatten', reason: '纸面斑驳老章（纸面花 ' + pstd.toFixed(1) + '）', opts: faithfulUniform(0.10, 0.36, false) };
    }
    // 4) 淡章 / 褪色：色浓度低 → 保真 + 逐块色素归一，把淡墨整体抬满
    if (chrom < 88 || ink < 0.012) {
      return { route: 'fade', reason: '淡章/褪色（饱和 ' + Math.round(chrom) + '）', opts: faithfulUniform(0.08, 0.32, true, undefined, true) };
    }
    // 5) 干净章：保真匀色（不动字形，轻度提实）
    return { route: 'clean', reason: '干净章（饱和 ' + Math.round(chrom) + '）', opts: faithfulUniform(0.12, 0.40, false) };
  }

  return { plan: plan };
});
