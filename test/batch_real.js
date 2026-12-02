// 实拍批量评测（无真值）：对 real-seal-100 逐图跑 smartfix 路由，出 [源 | 输出] 联系表
// 用法: node test/batch_real.js [srcDir] [outDir] [manifestUtf8] [--no-sheet]
const fs = require('fs');
const path = require('path');
const { decodePNG } = require('./tmp/pngdec.js');
const { encodePNG, composeChecker } = require('./io.js');
const ClassicSeal = require('../js/classic.js');
const SealPreset = require('../js/preset.js');
const SealSmartfix = require('../js/smartfix.js');

const argv = process.argv.slice(2);
const noSheet = argv.includes('--no-sheet');
const posArgs = argv.filter(a => !a.startsWith('--'));
const srcDir = posArgs[0] || 'D:/cutout-tools/seal-ai/test/tmp/real';
const outDir = posArgs[1] || 'D:/cutout-tools/seal-ai/test/tmp/real_eval';
const manifestCsv = posArgs[2] || 'D:/cutout-tools/seal-ai/test/tmp/real_manifest_utf8.csv';
fs.mkdirSync(outDir, { recursive: true });

const BASE = {
  colorMode: 'auto', sensitivity: 58, softness: 72, strength: 32, crisp: 28, autoNarrow: 58,
  weight: -15, bridge: 32, despeckle: 45, circleTrim: 60, colorize: 26, sealColor: '#cf0f1c',
  closeK: 1, fillHoles: true, solidify: true, deink: true, pureInk: true, thinRecover: 60,
  faithPushStrength: 1, softEdge: true, repair: true, microStroke: true, smallTextBoost: true,
  endGuard: true, mirror: false, flatInk: false, smallTextConnect: false, blobReject: false,
  finalClean: true, auto: false
};

// id -> category
const catOf = {};
if (fs.existsSync(manifestCsv)) {
  const lines = fs.readFileSync(manifestCsv, 'utf8').replace(/^\ufeff/, '').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(','); const ii = head.indexOf('id'), ci = head.indexOf('category');
  for (let i = 1; i < lines.length; i++) { const c = lines[i].split(','); catOf[c[ii]] = c[ci] || ''; }
}

const files = fs.readdirSync(srcDir).filter(f => /\.png$/i.test(f)).sort();
const rows = []; const sheets = [];

for (const f of files) {
  const id = f.replace(/\.png$/i, '');
  const src = decodePNG(fs.readFileSync(path.join(srcDir, f)));
  const w = src.width, h = src.height;
  const sig = SealPreset.stats(SealPreset.shrink(src, 520));
  const plan = SealSmartfix.plan(sig);
  const opts = Object.assign({}, BASE, plan.opts);
  const t0 = Date.now();
  const res = ClassicSeal.extract({ width: w, height: h, data: src.data }, opts);
  const ms = Date.now() - t0;

  let predInk = 0;
  for (let i = 0; i < w * h; i++) if (res.alphaFloat[i] > 0.5) predInk++;
  predInk /= (w * h);

  const st = res.stats || {};
  rows.push({ id: id, file: f, cat: catOf[id] || '', route: plan.route,
    ink: +sig.inkRatio.toFixed(4), chrom: +Math.round(sig.meanChrom), sharp: +sig.sharp.toFixed(2),
    paperStd: +sig.paperStd.toFixed(2), dark: +sig.darkRatio.toFixed(4), grayShadow: +sig.grayShadow.toFixed(4),
    predInk: +predInk.toFixed(4), ms, w, h,
    cx: st.trimCx != null ? Math.round(st.trimCx) : Math.round(w / 2),
    cy: st.trimCy != null ? Math.round(st.trimCy) : Math.round(h / 2),
    cr: st.trimR != null ? Math.round(st.trimR) : Math.round(Math.min(w, h) / 2) });

  if (!noSheet) sheets.push({ id, w, h, src: src.data, ex: res.rgba, cx: rows[rows.length - 1].cx, cy: rows[rows.length - 1].cy, cr: rows[rows.length - 1].cr });
}

const rc = {}; rows.forEach(r => rc[r.route] = (rc[r.route] || 0) + 1);
console.log('样本', rows.length, '张（无真值 · smartfix 逐图路由）');
console.log('路由分布', JSON.stringify(rc));
const avgInk = rows.reduce((s, r) => s + r.predInk, 0) / rows.length;
const avgMs = rows.reduce((s, r) => s + r.ms, 0) / rows.length;
console.log('平均墨量比', avgInk.toFixed(4), ' 平均耗时', Math.round(avgMs), 'ms');

console.log('\n逐图:');
for (const r of rows) console.log(`  ${r.id} [${r.cat.padEnd(6)}] ${String(r.route).padEnd(8)} ink ${r.ink.toFixed(3)} chrom ${String(r.chrom).padStart(3)} sharp ${String(r.sharp).padStart(5)} pStd ${String(r.paperStd).padStart(5)} dark ${r.dark.toFixed(3)} gShd ${r.grayShadow.toFixed(3)} → 出墨 ${r.predInk.toFixed(3)} ${r.ms}ms`);

const byCat = {};
for (const r of rows) (byCat[r.cat] = byCat[r.cat] || []).push(r);
console.log('\n按类别:');
for (const [cat, a] of Object.entries(byCat)) {
  const c = {}; a.forEach(r => c[r.route] = (c[r.route] || 0) + 1);
  const ik = a.reduce((s, r) => s + r.predInk, 0) / a.length;
  console.log(`  ${cat.padEnd(8)} n=${String(a.length).padStart(3)} 墨量比 ${ik.toFixed(3)}  ${JSON.stringify(c)}`);
}

fs.writeFileSync(path.join(outDir, 'metrics_real.json'), JSON.stringify({ routes: rc, rows }, null, 1));

if (!noSheet) {
  const PANEL = 260, PER = 20;
  const PW = Math.floor(PANEL / 2) - 4, PH = PANEL - 10, W = 2 * PANEL, H = PER * (PANEL + 26);
  const sample = (data, w, h, cx, cy, r, x, y) => {
    const sx = Math.max(0, Math.min(w - 1, Math.round(cx - r + x / PW * 2 * r)));
    const sy = Math.max(0, Math.min(h - 1, Math.round(cy - r + y / PH * 2 * r)));
    return (sy * w + sx) * 4;
  };
  for (let s = 0; s < sheets.length; s += PER) {
    const batch = sheets.slice(s, s + PER);
    const out = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < batch.length; i++) {
      const it = batch[i], cy0 = i * (PANEL + 26);
      const r = Math.min(Math.max(it.cr * 1.15, 40), Math.max(it.w, it.h));
      const ck = composeChecker({ width: it.w, height: it.h }, it.ex, it.w, it.h, 16);
      [it.src, ck].forEach((data, j) => {
        for (let y = 0; y < PH; y++) for (let x = 0; x < PW; x++) {
          const si = sample(data, it.w, it.h, it.cx, it.cy, r, x, y);
          const di = ((cy0 + 20 + y) * W + (j * PANEL + 2 + x)) * 4;
          out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; out[di + 3] = 255;
        }
      });
    }
    const idx = String(Math.floor(s / PER) + 1).padStart(2, '0');
    fs.writeFileSync(path.join(outDir, `sheet_${idx}.png`), encodePNG(Buffer.from(out.buffer, out.byteOffset, out.byteLength), W, H));
  }
  console.log('\n联系表 [源|输出](按章区域裁剪) ->', outDir);
}
