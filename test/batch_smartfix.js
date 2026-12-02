// 批量评测「一键智能修复」(smartfix 逐图路由) 对 faded-seal-100 的表现
// 用法: node test/batch_smartfix.js [srcDir] [gtDir] [outDir] [manifestCsv] [--no-sheet] [--gtfull=dir]
//   gtDir   = 退化后真值（gt/，评测"分离退化墨层"）
//   gtfull  = 干净真值（gt_full/，评测"去淡增强是否还原干净电子章"）——产品目标口径
const fs = require('fs');
const path = require('path');
const { decodePNG } = require('./tmp/pngdec.js');
const { encodePNG, composeChecker } = require('./io.js');
const ClassicSeal = require('../js/classic.js');
const SealPreset = require('../js/preset.js');
const SealSmartfix = require('../js/smartfix.js');

const argv = process.argv.slice(2);
const noSheet = argv.includes('--no-sheet');
const gtfArg = argv.find(a => a.startsWith('--gtfull='));
const posArgs = argv.filter(a => !a.startsWith('--'));
const srcDir = posArgs[0] || 'D:/cutout-tools/faded-seal-100/images';
const gtDir = posArgs[1] || 'D:/cutout-tools/faded-seal-100/gt';
const outDir = posArgs[2] || 'D:/cutout-tools/seal-ai/train/eval/faded_smartfix';
const manifestCsv = posArgs[3] || 'D:/cutout-tools/faded-seal-100/manifest.csv';
const gtFullDir = gtfArg ? gtfArg.split('=')[1] : 'D:/cutout-tools/faded-seal-100/gt_full';
fs.mkdirSync(outDir, { recursive: true });
const hasFull = fs.existsSync(gtFullDir);

const BASE = {
  colorMode: 'auto', sensitivity: 58, softness: 72, strength: 32, crisp: 28, autoNarrow: 58,
  weight: -15, bridge: 32, despeckle: 45, circleTrim: 60, colorize: 26, sealColor: '#cf0f1c',
  closeK: 1, fillHoles: true, solidify: true, deink: true, pureInk: true, thinRecover: 60,
  faithPushStrength: 1, softEdge: true, repair: true, microStroke: true, smallTextBoost: true,
  endGuard: true, mirror: false, flatInk: false, smallTextConnect: false, blobReject: false,
  finalClean: true, auto: false
};

const tagsOf = {};
if (fs.existsSync(manifestCsv)) {
  const lines = fs.readFileSync(manifestCsv, 'utf8').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(','); const fi = head.indexOf('file'), ti = head.indexOf('tags');
  for (let i = 1; i < lines.length; i++) { const c = lines[i].split(','); tagsOf[c[fi]] = c[ti] || ''; }
}

// 单口径指标：与真值 alpha 逐像素比
function evalMask(pred, gtA, w, h) {
  let gmax = 0; for (let i = 0; i < w * h; i++) if (gtA[i] > gmax) gmax = gtA[i];
  const gth = Math.max(gmax * 0.15, 0.02);
  let inter = 0, uni = 0, tp = 0, fp = 0, fn = 0, mae = 0, gtInk = 0, predInk = 0;
  let sgi = 0, spi = 0, stp = 0, softI = 0, softU = 0, c2gt = 0, c2pc = 0, c2hit = 0;
  for (let i = 0; i < w * h; i++) {
    const p = pred[i] > 0.5, g25 = gtA[i] > 0.25;
    if (p && g25) inter++; if (p || g25) uni++;
    if (p) { tp++; predInk++; } if (p && !g25) fp++; if (!p && g25) fn++;
    mae += Math.abs(pred[i] - gtA[i]);
    const gb = gtA[i] > gth, pb = pred[i] > 0.5;
    if (gb) sgi++; if (pb) spi++; if (gb && pb) stp++;
    softI += Math.min(pred[i], gtA[i]); softU += Math.max(pred[i], gtA[i]);
    if (gb) gtInk++;
    const gm = gtA[i] > 0.05, pm = pred[i] > 0.30;
    if (gm) c2gt++; if (pm) c2pc++; if (gm && pm) c2hit++;
  }
  const iou = inter / (uni + 1e-6), prec = tp / (tp + fp + 1e-6), rec = tp / (tp + fn + 1e-6), f1 = 2 * prec * rec / (prec + rec + 1e-6);
  return {
    iou, prec, rec, f1, mae: mae / (w * h), gtInk: gtInk / (w * h), predInk: predInk / (w * h),
    sIou: softU > 0 ? softI / softU : 0, sPrec: spi > 0 ? stp / spi : 0, sRec: sgi > 0 ? stp / sgi : 0, sRatio: sgi > 0 ? spi / sgi : 1,
    covRec: c2hit / (c2gt + 1e-6), covPrec: c2hit / (c2pc + 1e-6)
  };
}

const files = fs.readdirSync(srcDir).filter(f => /\.png$/i.test(f)).sort();
const rows = []; const sheets = [];

for (const f of files) {
  const src = decodePNG(fs.readFileSync(path.join(srcDir, f)));
  const gt = decodePNG(fs.readFileSync(path.join(gtDir, f)));
  const w = src.width, h = src.height;
  const sig = SealPreset.stats(SealPreset.shrink(src, 520));
  const plan = SealSmartfix.plan(sig);
  if (process.env.SF_NOLOCAL) delete plan.opts.faithLocal;
  if (process.env.SF_LOCAL_FL) plan.opts.faithLocalFl = +process.env.SF_LOCAL_FL;
  if (process.env.SF_LOCAL_R) plan.opts.faithLocalR = +process.env.SF_LOCAL_R;
  if (process.env.SF_GATEK) plan.opts.faithGateK = +process.env.SF_GATEK;
  const opts = Object.assign({}, BASE, plan.opts);
  const t0 = Date.now();
  const res = ClassicSeal.extract({ width: w, height: h, data: src.data }, opts);
  const ms = Date.now() - t0;

  const pred = res.alphaFloat;
  const gtA = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) gtA[i] = gt.data[i * 4 + 3] / 255;
  const m = evalMask(pred, gtA, w, h);
  let mF = null;
  if (hasFull) {
    const gtf = decodePNG(fs.readFileSync(path.join(gtFullDir, f)));
    const gtAf = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) gtAf[i] = gtf.data[i * 4 + 3] / 255;
    mF = evalMask(pred, gtAf, w, h);
  }

  rows.push({
    file: f, tags: tagsOf[f] || '', route: plan.route,
    iou: +m.iou.toFixed(3), prec: +m.prec.toFixed(3), rec: +m.rec.toFixed(3), f1: +m.f1.toFixed(3), mae: +m.mae.toFixed(4),
    gtInk: +m.gtInk.toFixed(4), predInk: +m.predInk.toFixed(4),
    sIou: +m.sIou.toFixed(4), sPrec: +m.sPrec.toFixed(4), sRec: +m.sRec.toFixed(4), sRatio: +m.sRatio.toFixed(4),
    covRec: +m.covRec.toFixed(4), covPrec: +m.covPrec.toFixed(4),
    fIou: mF ? +mF.iou.toFixed(3) : null, fF1: mF ? +mF.f1.toFixed(3) : null, fMae: mF ? +mF.mae.toFixed(4) : null,
    fsIou: mF ? +mF.sIou.toFixed(4) : null, fsPrec: mF ? +mF.sPrec.toFixed(4) : null, fsRec: mF ? +mF.sRec.toFixed(4) : null,
    fsRatio: mF ? +mF.sRatio.toFixed(4) : null, fcovRec: mF ? +mF.covRec.toFixed(4) : null, fcovPrec: mF ? +mF.covPrec.toFixed(4) : null,
    ms
  });

  if (!noSheet) {
    const gtRgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) { gtRgba[i * 4] = 190; gtRgba[i * 4 + 1] = 30; gtRgba[i * 4 + 2] = 36; gtRgba[i * 4 + 3] = Math.round(gtA[i] * 255); }
    sheets.push({ f, w, h, src: src.data, gt: composeChecker({ width: w, height: h }, gtRgba, w, h, 16), ex: composeChecker({ width: w, height: h }, res.rgba, w, h, 16), row: rows[rows.length - 1] });
  }
}

const avg = k => rows.filter(r => r[k] != null).reduce((s, r) => s + r[k], 0) / (rows.filter(r => r[k] != null).length || 1);
console.log('样本', rows.length, '张（smartfix 逐图路由）');
console.log('\n【淡 GT 口径 gt/  ·  分离退化墨层】');
console.log(`IoU(gt.25) ${avg('iou').toFixed(3)}  P ${avg('prec').toFixed(3)}  R ${avg('rec').toFixed(3)}  F1 ${avg('f1').toFixed(3)}  MAE ${avg('mae').toFixed(4)}`);
console.log(`soft-IoU ${avg('sIou').toFixed(4)}  soft-P ${avg('sPrec').toFixed(4)}  soft-R ${avg('sRec').toFixed(4)}  墨量比 ${avg('sRatio').toFixed(3)}`);
console.log(`覆盖召回 ${avg('covRec').toFixed(4)}  覆盖精度 ${avg('covPrec').toFixed(4)}`);
if (hasFull) {
  console.log('\n【干净 GT 口径 gt_full/  ·  去淡增强还原干净章 —— 产品目标】');
  console.log(`IoU ${avg('fIou').toFixed(3)}  F1 ${avg('fF1').toFixed(3)}  MAE ${avg('fMae').toFixed(4)}`);
  console.log(`soft-IoU ${avg('fsIou').toFixed(4)}  soft-P ${avg('fsPrec').toFixed(4)}  soft-R ${avg('fsRec').toFixed(4)}  墨量比 ${avg('fsRatio').toFixed(3)}`);
  console.log(`覆盖召回 ${avg('fcovRec').toFixed(4)}  覆盖精度 ${avg('fcovPrec').toFixed(4)}`);
}
const rc = {}; rows.forEach(r => rc[r.route] = (rc[r.route] || 0) + 1);
console.log('\n路由分布', JSON.stringify(rc));

const byTag = {};
for (const r of rows) for (const t of r.tags.split('; ').filter(Boolean)) (byTag[t] = byTag[t] || []).push(r);
const tagMean = (a, k) => a.reduce((s, r) => s + (r[k] || 0), 0) / a.length;
const tagStat = Object.entries(byTag).map(([t, a]) => ({ tag: t, n: a.length,
  sIou: +tagMean(a, 'sIou').toFixed(4), sPrec: +tagMean(a, 'sPrec').toFixed(3), sRec: +tagMean(a, 'sRec').toFixed(3), sRatio: +tagMean(a, 'sRatio').toFixed(3),
  fsIou: hasFull ? +tagMean(a, 'fsIou').toFixed(4) : null, fcovRec: hasFull ? +tagMean(a, 'fcovRec').toFixed(3) : null }))
  .sort((a, b) => (hasFull ? a.fcovRec - b.fcovRec : a.sIou - b.sIou));
console.log('\n按标签（' + (hasFull ? '干净GT覆盖召回' : 'soft-IoU') + ' 升序）:');
for (const t of tagStat) console.log(`  ${t.tag.padEnd(12)} n=${String(t.n).padStart(3)} ${hasFull ? `干净sIoU ${t.fsIou.toFixed(4)} 覆盖R ${t.fcovRec.toFixed(3)}` : `sIoU ${t.sIou.toFixed(4)} P ${t.sPrec.toFixed(3)} R ${t.sRec.toFixed(3)}`} 墨量比 ${t.sRatio.toFixed(3)}`);

const worst = [...rows].sort((a, b) => (hasFull ? a.fcovRec - b.fcovRec : a.sIou - b.sIou)).slice(0, 20);
console.log('\n最差 20 张:');
for (const r of worst) console.log(`  ${r.file} [${r.route}] ${hasFull ? `干净sIoU ${r.fsIou.toFixed(3)} 覆盖R ${r.fcovRec.toFixed(3)}` : `sIoU ${r.sIou.toFixed(4)}`} 墨量比 ${r.sRatio.toFixed(2)} | ${r.tags}`);

const cols = ['file', 'route', 'tags', 'iou', 'prec', 'rec', 'f1', 'mae', 'gtInk', 'predInk', 'sIou', 'sPrec', 'sRec', 'sRatio', 'covRec', 'covPrec',
  'fIou', 'fF1', 'fMae', 'fsIou', 'fsPrec', 'fsRec', 'fsRatio', 'fcovRec', 'fcovPrec', 'ms'];
fs.writeFileSync(path.join(outDir, 'metrics.csv'), '\ufeff' + [cols.join(',')].concat(rows.map(r => cols.map(c => /,/.test(String(r[c])) ? '"' + r[c] + '"' : r[c]).join(','))).join('\n'));
fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify({
  mean: { iou: avg('iou'), prec: avg('prec'), rec: avg('rec'), sIou: avg('sIou'), sPrec: avg('sPrec'), sRatio: avg('sRatio'), covRec: avg('covRec'), covPrec: avg('covPrec'),
    fIou: avg('fIou'), fsIou: avg('fsIou'), fsPrec: avg('fsPrec'), fsRec: avg('fsRec'), fcovRec: avg('fcovRec'), fcovPrec: avg('fcovPrec') },
  byTag: tagStat, routes: rc, rows
}, null, 1));

if (!noSheet) {
  const PANEL = 250, PER = 12;
  const PW = Math.floor(PANEL / 3) - 4, W = 3 * PANEL, H = PER * (PANEL + 26);
  const order = [...sheets].sort((a, b) => (hasFull ? a.row.fcovRec - b.row.fcovRec : a.row.sIou - b.row.sIou));
  for (let s = 0; s < order.length; s += PER) {
    const batch = order.slice(s, s + PER);
    const out = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < batch.length; i++) {
      const it = batch[i], cy = i * (PANEL + 26);
      [it.src, it.gt, it.ex].forEach((data, j) => {
        const ph = PANEL - 10;
        for (let y = 0; y < ph; y++) for (let x = 0; x < PW; x++) {
          const sx = Math.min(it.w - 1, Math.floor(x / PW * it.w)), sy = Math.min(it.h - 1, Math.floor(y / ph * it.h));
          const si = (sy * it.w + sx) * 4, di = ((cy + 20 + y) * W + (j * PANEL + 2 + x)) * 4;
          out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; out[di + 3] = 255;
        }
      });
    }
    const idx = String(Math.floor(s / PER) + 1).padStart(2, '0');
    fs.writeFileSync(path.join(outDir, `sheet_${idx}.png`), encodePNG(Buffer.from(out.buffer, out.byteOffset, out.byteLength), W, H));
  }
  console.log('\n联系表 ->', outDir);
}
console.log('\n产物目录', outDir);
