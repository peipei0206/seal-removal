/**
 * 拆章评测（合成已知真值）：验证 roi.splitInk 的实例拆分/合并是否正确。
 *
 * 指标：
 *   Split Error    单枚章被错拆（期望1，实际>1）
 *   Merge Error    多枚章被错并（期望>1，实际<期望）
 *   Instance P/R   以"期望实例"为准的实例级准确率/召回
 * 任一项 Split/Merge Error > 0 则以非 0 退出，作为回归门禁。
 *
 * 说明：这是"合成带真值"的专项集，可零成本回归；真实实拍集需人工标注
 * （每枚章框 + 碎片归属），格式建议见文末注释，后续可接入同一套指标。
 */
const roi = require('../js/roi.js');

function blank(w, h) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { d[i * 4] = 255; d[i * 4 + 1] = 255; d[i * 4 + 2] = 255; d[i * 4 + 3] = 255; }
  return { width: w, height: h, data: d };
}
function setInk(im, x, y) {
  x = Math.round(x); y = Math.round(y);
  if (x < 0 || y < 0 || x >= im.width || y >= im.height) return;
  const p = (y * im.width + x) * 4;
  im.data[p] = 200; im.data[p + 1] = 20; im.data[p + 2] = 30; im.data[p + 3] = 255;
}
// 椭圆环；gapFn(angleDeg)->true 的角段留空（制造断环/碎片）。笔画画细(~8-10px)，符合真实印章。
function ellipseRing(im, cx, cy, rx, ry, th, gapFn) {
  for (let y = Math.floor(cy - ry - 2); y <= cy + ry + 2; y++) {
    for (let x = Math.floor(cx - rx - 2); x <= cx + rx + 2; x++) {
      const nx = (x - cx) / rx, ny = (y - cy) / ry;
      const d = Math.sqrt(nx * nx + ny * ny);
      if (d < 0.7 || d > 1.3) continue;
      const edge = Math.abs(d - 1) * Math.min(rx, ry);
      if (edge > th / 2) continue;
      const ang = Math.atan2(y - cy, x - cx) * 180 / Math.PI;
      const a = (ang + 360) % 360;
      if (gapFn && gapFn(a)) continue;
      setInk(im, x, y);
    }
  }
}
function ring(im, cx, cy, r, th, gapFn) { ellipseRing(im, cx, cy, r, r, th, gapFn); }

const cases = [];
function addCase(name, expect, im) { cases.push({ name, expect, im }); }

// 1) 断环单章（5 段弧 + 中心星环）
{
  const im = blank(600, 600);
  ring(im, 300, 300, 250, 10, a => { const m = a % 72; return m >= 28 && m <= 40; });
  ring(im, 300, 300, 30, 8, null);
  addCase('断环单章', 1, im);
}
// 2) 散成一圈的小块 + 中心块（字块 + 五角星）
{
  const im = blank(700, 700);
  for (let k = 0; k < 8; k++) {
    const ang = k * Math.PI / 4;
    ring(im, 350 + Math.cos(ang) * 220, 350 + Math.sin(ang) * 220, 28, 8, null);
  }
  ring(im, 350, 350, 30, 8, null);
  addCase('散圈+中心', 1, im);
}
// 3) 2x2 四枚紧凑章
{
  const im = blank(700, 700);
  [[170, 170], [530, 170], [170, 530], [530, 530]].forEach(([sx, sy]) => ring(im, sx, sy, 60, 10, null));
  addCase('2x2', 4, im);
}
// 4) 左右两枚
{
  const im = blank(800, 500);
  ring(im, 200, 250, 80, 10, null); ring(im, 600, 250, 80, 10, null);
  addCase('左右两枚', 2, im);
}
// 5) 上下两枚
{
  const im = blank(500, 800);
  ring(im, 250, 200, 80, 10, null); ring(im, 250, 600, 80, 10, null);
  addCase('上下两枚', 2, im);
}
// 6) 椭圆单章（带断环 + 中心）
{
  const im = blank(700, 600);
  ellipseRing(im, 350, 300, 250, 150, 10, a => { const m = a % 60; return m >= 24 && m <= 34; });
  ring(im, 350, 300, 30, 8, null);
  addCase('椭圆单章', 1, im);
}
// 7) 干净连通单环（无断）
{
  const im = blank(500, 500);
  ring(im, 250, 250, 200, 10, null);
  addCase('干净单环', 1, im);
}

let tp = 0, fp = 0, fn = 0, splitErr = 0, mergeErr = 0, pass = 0;
const rows = [];
cases.forEach(c => {
  let dbg = null;
  const groups = roi.splitInk(c.im, { maxGroups: 24, dbg: d => { if (!dbg || d.all) dbg = d; } });
  const A = groups.length >= 2 ? groups.length : 1;   // splitInk 不拆时返回空 → 1 枚
  if (A !== c.expect && dbg && dbg.all) {
    console.log('  dbg', c.name, 'inkN', dbg.inkN, 'all[w,h,area,ar]=', JSON.stringify(dbg.all));
    console.log('  groups', JSON.stringify(groups.map(g => [g.x, g.y, g.w, g.h])));
    console.log('  oneSeal(groups)=', roi.looksLikeOneSeal(groups));
  }
  const ok = A === c.expect;
  if (ok) pass++;
  if (c.expect === 1 && A > 1) splitErr++;
  if (c.expect > 1 && A < c.expect) mergeErr++;
  tp += Math.min(A, c.expect); fp += Math.max(0, A - c.expect); fn += Math.max(0, c.expect - A);
  rows.push({ case: c.name, expect: c.expect, actual: A, ok });
});

const P = tp + fp ? tp / (tp + fp) : 1;
const R = tp + fn ? tp / (tp + fn) : 1;
console.log('拆章评测（合成真值）');
rows.forEach(r => console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.case}  期望 ${r.expect} 实际 ${r.actual}`));
console.log(`\n用例 ${cases.length}，通过 ${pass}/${cases.length}`);
console.log(`Split Error = ${splitErr}   Merge Error = ${mergeErr}`);
console.log(`Instance Precision = ${P.toFixed(3)}   Recall = ${R.toFixed(3)}`);

if (splitErr > 0 || mergeErr > 0) { console.log('\n[FAIL] 有拆/并错误'); process.exit(1); }
console.log('\n[PASS] 无拆/并错误');

/*
真实实拍集接入格式（后续）：
  { id, file, scenarioTags:[], expectInstances:[{x,y,w,h}, ...] }
指标复用同一套：actual = splitInk 区域数；按框 IoU 匹配算 P/R、Split/Merge。
*/
