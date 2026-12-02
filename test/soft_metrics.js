// 用「软指标」重算印章提取的真实水平（不依赖 Python/PIL，纯 Node）
// 与旧批量脚本的区别：真值按自身峰值归一化（15% 阈值），不再和预测共用一个固定 0.5。
// 用法: node test/soft_metrics.js <gtDir> <predDir> [maxN]
const fs = require('fs');
const path = require('path');
const { decodePNG } = require('./tmp/pngdec.js');

const gtDir = process.argv[2] || 'D:/cutout-tools/faded-seal-100/gt';
const predDir = process.argv[3] || 'D:/cutout-tools/seal-ai/test/tmp/rerun1127/extracted';
const maxN = Number(process.argv[4] || 0);

function alphaOf(buf) {
  const im = decodePNG(buf);
  const n = im.width * im.height;
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = im.data[i * 4 + 3] / 255;
  return { w: im.width, h: im.height, a };
}

const gtFiles = fs.readdirSync(gtDir).filter(f => /\.png$/i.test(f)).sort();
const predMap = {};
for (const f of fs.readdirSync(predDir)) if (/\.png$/i.test(f)) predMap[f] = path.join(predDir, f);

const soft = [], hard = [], prec = [], rec = [], ratio = [], names = [], peaks = [];
let missing = 0;

for (const f of gtFiles) {
  if (maxN && names.length >= maxN) break;
  const pf = predMap[f];
  if (!pf) { missing++; continue; }
  const g = alphaOf(fs.readFileSync(path.join(gtDir, f)));
  const p = alphaOf(fs.readFileSync(pf));
  if (g.w !== p.w || g.h !== p.h) { console.log('  尺寸不一致:', f); continue; }

  let inter = 0, union = 0;
  let gmax = 0;
  for (let i = 0; i < g.a.length; i++) {
    inter += Math.min(g.a[i], p.a[i]);
    union += Math.max(g.a[i], p.a[i]);
    if (g.a[i] > gmax) gmax = g.a[i];
  }
  const sIou = union > 0 ? inter / union : 0;

  const gth = Math.max(gmax * 0.15, 0.02);
  let gi = 0, pi = 0, tp = 0;
  for (let i = 0; i < g.a.length; i++) {
    const gb = g.a[i] > gth, pb = p.a[i] > 0.5;
    if (gb) gi++;
    if (pb) pi++;
    if (gb && pb) tp++;
  }
  const hIou = (gi + pi - tp) > 0 ? tp / (gi + pi - tp) : 0;
  const pr = pi > 0 ? tp / pi : 0;
  const rc = gi > 0 ? tp / gi : 0;
  const r = gi > 0 ? pi / gi : Infinity;

  soft.push(sIou); hard.push(hIou); prec.push(pr); rec.push(rc); names.push(f); peaks.push(gmax);
  if (r !== Infinity) ratio.push(r);
}

function stat(a, label) {
  const s = [...a].sort((x, y) => x - y);
  const mean = s.reduce((t, x) => t + x, 0) / s.length;
  const q = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
  console.log(`${label.padEnd(10)} n=${String(s.length).padStart(3)}  均值=${mean.toFixed(4)}  中位=${q(0.5).toFixed(4)}  p10=${q(0.1).toFixed(4)}  p90=${q(0.9).toFixed(4)}  min=${s[0].toFixed(4)}  max=${s[s.length - 1].toFixed(4)}`);
}

console.log(`gt=${gtFiles.length}  配对成功=${names.length}  缺失=${missing}`);
console.log('--- 软指标（连续 alpha，无阈值）---');
stat(soft, 'soft-IoU');
console.log('--- 硬指标（真值自适应 15% 峰值 / 预测 0.5）---');
stat(hard, 'hard-IoU');
stat(prec, 'precision');
stat(rec, 'recall');
stat(ratio, '墨量倍数');

console.log('--- soft-IoU 分档 ---');
for (const [lo, hi] of [[0, 0.2], [0.2, 0.4], [0.4, 0.6], [0.6, 0.8], [0.8, 1.01]]) {
  console.log(`  [${lo},${hi}) : ${soft.filter(x => x >= lo && x < hi).length} 张`);
}

const order = names.map((_, i) => i).sort((a, b) => soft[a] - soft[b]);
console.log('--- 最差 5 张（soft-IoU）---');
order.slice(0, 5).forEach(i => console.log(`   ${soft[i].toFixed(4)}  ${names[i]}  gtPeak=${peaks[i].toFixed(3)}`));
console.log('--- 最好 5 张（soft-IoU）---');
order.slice(-5).reverse().forEach(i => console.log(`   ${soft[i].toFixed(4)}  ${names[i]}  gtPeak=${peaks[i].toFixed(3)}`));

const faint = peaks.filter(p => p < 130 / 255).length;
console.log(`--- gtPeak<130 的极淡样本: ${faint} 张（A3）---`);
