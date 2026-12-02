// 回归护栏：一次跑全部测试集，出路由/指标 + 联系表，并与基线比对（防"改坏"）
// 用法: node test/regression.js            # 跑并输出
//       node test/regression.js --save     # 把当前结果存为基线
// 覆盖：实拍7 + 常规11 + 特殊10(有gt) + faded-seal-100(有gt/gt_full)
const fs = require('fs');
const path = require('path');
const { decodePNG } = require('./tmp/pngdec.js');
const { encodePNG, composeChecker } = require('./io.js');
const ClassicSeal = require('../js/classic.js');
const SealPreset = require('../js/preset.js');
const SealSmartfix = require('../js/smartfix.js');

const ROOT = 'D:/cutout-tools/seal-ai';
const OUT = path.join(ROOT, 'test/tmp/regression');
fs.mkdirSync(OUT, { recursive: true });
const BASE = {
  colorMode: 'auto', sensitivity: 58, softness: 72, strength: 32, crisp: 28, autoNarrow: 58,
  weight: -15, bridge: 32, despeckle: 45, circleTrim: 60, colorize: 26, sealColor: '#cf0f1c',
  closeK: 1, fillHoles: true, solidify: true, deink: true, pureInk: true, thinRecover: 60,
  faithPushStrength: 1, softEdge: true, repair: true, microStroke: true, smallTextBoost: true,
  endGuard: true, mirror: false, flatInk: false, smallTextConnect: false, blobReject: false, finalClean: true, auto: false
};

const f11 = ['test/tmp/_2a39.png', 'samples/原本章.png'];
for (let i = 1; i <= 9; i++) {
  const g = fs.readdirSync(path.join(ROOT, 'samples/测试章')).find(f => f.startsWith('0' + i + '_'));
  f11.push('samples/测试章/' + g);
}
const SETS = [
  { name: '实拍7', dir: path.join(ROOT, 'test/tmp/user'), files: ['u1.png', 'u2.png', 'u3.png', 'u4.png', 'u5.png', 'u6.png', 'u7.png'] },
  { name: '常规11', dir: ROOT, files: f11 },
  { name: '特殊10', dir: 'D:/cutout-tools/批量文件/特殊10/images', gt: 'D:/cutout-tools/批量文件/特殊10/gt' },
  { name: 'faded100', dir: 'D:/cutout-tools/faded-seal-100/images', gt: 'D:/cutout-tools/faded-seal-100/gt', gtFull: 'D:/cutout-tools/faded-seal-100/gt_full' },
];

function cov(pred, gtA, w, h) {
  let g = 0, pc = 0, hit = 0, sgi = 0, spi = 0, stp = 0;
  for (let i = 0; i < w * h; i++) {
    const gm = gtA[i] > 0.05, pm = pred[i] > 0.30, gb = gtA[i] > 0.25, pb = pred[i] > 0.5;
    if (gm) g++; if (pm) pc++; if (gm && pm) hit++;
    if (gb) sgi++; if (pb) spi++; if (gb && pb) stp++;
  }
  return { covRec: hit / (g + 1e-6), covPrec: hit / (pc + 1e-6), ratio: sgi ? spi / sgi : 1 };
}

const report = {}; const sheetRows = [];
for (const S of SETS) {
  const files = S.files || fs.readdirSync(S.dir).filter(f => /\.png$/i.test(f)).sort();
  report[S.name] = [];
  const avg = { covRec: 0, covPrec: 0, ratio: 0, n: 0, fcovRec: 0, fcovPrec: 0, fn: 0 };
  for (const f of files) {
    let p; try { p = path.join(S.dir, f); } catch (e) { }
    if (!fs.existsSync(p)) continue;
    const src = decodePNG(fs.readFileSync(p));
    const w = src.width, h = src.height;
    const sig = SealPreset.stats(SealPreset.shrink(src, 520));
    const plan = SealSmartfix.plan(sig);
    const res = ClassicSeal.extract({ width: w, height: h, data: src.data.slice() }, Object.assign({}, BASE, plan.opts));
    let af = res.alphaFloat;
    if (!af && res.alpha) { af = new Float32Array(w * h); for (let i = 0; i < w * h; i++) af[i] = res.alpha[i] / 255; }
    let rec = { file: f, route: plan.route };
    if (S.gt && af) {
      const gtf = fs.existsSync(path.join(S.gt, f)) ? decodePNG(fs.readFileSync(path.join(S.gt, f))) : null;
      if (gtf) { const gtA = new Float32Array(w * h); for (let i = 0; i < w * h; i++) gtA[i] = gtf.data[i * 4 + 3] / 255; const c = cov(af, gtA, w, h); rec.covRec = +c.covRec.toFixed(3); rec.ratio = +c.ratio.toFixed(3); avg.covRec += c.covRec; avg.ratio += c.ratio; avg.n++; }
      if (S.gtFull && fs.existsSync(path.join(S.gtFull, f))) {
        const gtf = decodePNG(fs.readFileSync(path.join(S.gtFull, f)));
        const gtA = new Float32Array(w * h); for (let i = 0; i < w * h; i++) gtA[i] = gtf.data[i * 4 + 3] / 255; const c = cov(af, gtA, w, h);
        rec.fcovRec = +c.covRec.toFixed(3); rec.fcovPrec = +c.covPrec.toFixed(3);
        avg.fcovRec += c.covRec; avg.fcovPrec += c.covPrec; avg.fn++;
      }
    }
    report[S.name].push(rec);
    sheetRows.push({ set: S.name, file: f, rgba: res.rgba, w, h });
  }
  if (avg.n) report[S.name + '_avg'] = { covRec: +(avg.covRec / avg.n).toFixed(3), ratio: +(avg.ratio / avg.n).toFixed(3) };
  if (avg.fn) report[S.name + '_favg'] = { fcovRec: +(avg.fcovRec / avg.fn).toFixed(3), fcovPrec: +(avg.fcovPrec / avg.fn).toFixed(3) };
}

// 联系表：每个样本 = 原图缩略（这里只放输出），最多 60
const PER = 10, PANEL = 150;
function sheet(rows, name, tag) {
  const cols = PER, rn = Math.ceil(rows.length / cols);
  const W = cols * PANEL, H = rn * PANEL;
  const out = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { out[i * 4] = 40; out[i * 4 + 1] = 40; out[i * 4 + 2] = 40; out[i * 4 + 3] = 255; }
  rows.forEach((r, i) => {
    const cx = (i % cols) * PANEL, cy = Math.floor(i / cols) * PANEL, ph = PANEL - 4;
    for (let y = 0; y < ph; y++) for (let x = 0; x < ph; x++) {
      const sx = Math.min(r.w - 1, Math.floor(x * r.w / ph)), sy = Math.min(r.h - 1, Math.floor(y * r.h / ph));
      const s = (sy * r.w + sx) * 4, di = ((cy + 2 + y) * W + (cx + 2 + x)) * 4;
      out[di] = r.rgba[s]; out[di + 1] = r.rgba[s + 1]; out[di + 2] = r.rgba[s + 2]; out[di + 3] = 255;
    }
  });
  fs.writeFileSync(path.join(OUT, `sheet_${tag}.png`), encodePNG(Buffer.from(out.buffer, out.byteOffset, out.byteLength), W, H));
}
sheet(sheetRows, 'all', 'all');

const baseFile = path.join(ROOT, 'test/regression_baseline.json');
if (process.argv.includes('--save')) {
  fs.writeFileSync(baseFile, JSON.stringify(report, null, 1));
  console.log('已保存基线 ->', baseFile);
} else {
  console.log('== 回归结果 ==');
  for (const S of SETS) {
    const rs = report[S.name] || [];
    const rc = {}; rs.forEach(r => rc[r.route] = (rc[r.route] || 0) + 1);
    const av = report[S.name + '_avg'], fv = report[S.name + '_favg'];
    console.log(`\n[${S.name}] ${rs.length} 张  路由 ${JSON.stringify(rc)}` + (av ? `  墨量比 ${av.ratio}` : '') + (fv ? `  干净GT覆盖召回 ${fv.fcovRec} 覆盖精度 ${fv.fcovPrec}` : ''));
  }
  console.log('\n输出联系表 ->', OUT);
  if (fs.existsSync(baseFile)) {
    const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
    let diffs = 0;
    for (const S of SETS) {
      const b = base[S.name] || [], c = report[S.name] || [];
      const bm = {}; b.forEach(r => bm[r.file] = r.route);
      c.forEach(r => { if (bm[r.file] && bm[r.file] !== r.route) { console.log(`⚠ 路由变化 ${S.name}/${r.file}: ${bm[r.file]} -> ${r.route}`); diffs++; } });
    }
    console.log(diffs ? `⚠ 路由差异 ${diffs} 处` : '✓ 路由与基线一致');
    for (const S of SETS) {
      const bf = base[S.name + '_favg'], cf = report[S.name + '_favg'];
      if (bf && cf && cf.fcovRec < bf.fcovRec - 0.02) console.log(`⚠ ${S.name} 干净GT覆盖召回下降 ${bf.fcovRec} -> ${cf.fcovRec}`);
      const ba = base[S.name + '_avg'], ca = report[S.name + '_avg'];
      if (ba && ca && Math.abs(ca.ratio - ba.ratio) > 0.15) console.log(`⚠ ${S.name} 墨量比变化 ${ba.ratio} -> ${ca.ratio}`);
    }
  } else console.log('（无基线，跑 --save 保存当前为基线）');
}
