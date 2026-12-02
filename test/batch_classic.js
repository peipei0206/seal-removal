// 批量跑经典（零模型）印章提取引擎，对照合成真值 alpha 出指标与对比图
// 用法: node test/batch_classic.js [srcDir] [gtDir] [outDir] [manifestCsv]
const fs = require('fs');
const path = require('path');
const { decodePNG } = require('./tmp/pngdec.js');
const { encodePNG, composeChecker } = require('./io.js');
const ClassicSeal = require('../js/classic.js');

// 位置参数：[srcDir] [gtDir] [outDir] [manifestCsv]；--开头的当开关。
// --no-sheet   跳过联系表合成（最耗时的一步）
// --no-extract 连每张提取结果 PNG 都不落盘（最快，只出指标）
const argv = process.argv.slice(2);
const FLAGS = new Set(argv.filter((a) => a.startsWith('--')));
const posArgs = argv.filter((a) => !a.startsWith('--'));
const noExtract = FLAGS.has('--no-extract');
const noSheet = FLAGS.has('--no-sheet') || noExtract;

const srcDir = posArgs[0] || 'D:/cutout-tools/faded-seal-100/images';
const gtDir = posArgs[1] || 'D:/cutout-tools/faded-seal-100/gt';
const outDir = posArgs[2] || 'D:/cutout-tools/seal-ai/train/eval/faded_batch';
const manifestCsv = posArgs[3] || 'D:/cutout-tools/faded-seal-100/manifest.csv';

fs.mkdirSync(outDir, { recursive: true });
if (!noExtract) fs.mkdirSync(path.join(outDir, 'extracted'), { recursive: true });

// ---------- manifest tags ----------
const tagsOf = {};
if (fs.existsSync(manifestCsv)) {
  const lines = fs.readFileSync(manifestCsv, 'utf8').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(',');
  const fi = head.indexOf('file'), ti = head.indexOf('tags');
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(',');
    tagsOf[c[fi]] = c[ti] || '';
  }
}

// ---------- 小连通域统计（降采样到 256 边长做 BFS） ----------
function smallBlobs(alpha, w, h, th) {
  const k = Math.max(1, Math.round(Math.max(w, h) / 256));
  const sw = Math.ceil(w / k), sh = Math.ceil(h / k);
  const bin = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    bin[y * sw + x] = alpha[Math.min(h - 1, y * k) * w + Math.min(w - 1, x * k)] > th ? 1 : 0;
  }
  const vis = new Uint8Array(sw * sh);
  let small = 0, total = 0;
  for (let i = 0; i < bin.length; i++) {
    if (!bin[i] || vis[i]) continue;
    const q = [i]; vis[i] = 1; let area = 0;
    while (q.length) {
      const c = q.pop(); area++;
      const cx = c % sw;
      const nb = [c - 1, c + 1, c - sw, c + sw];
      for (const n of nb) {
        if (n < 0 || n >= bin.length) continue;
        if ((n === c - 1 && cx === 0) || (n === c + 1 && cx === sw - 1)) continue;
        if (bin[n] && !vis[n]) { vis[n] = 1; q.push(n); }
      }
    }
    total++;
    if (area < 12) small++;
  }
  return { small, total };
}

// ---------- 主循环 ----------
const files = fs.readdirSync(srcDir).filter(f => /\.png$/i.test(f)).sort();
const rows = [];
const sheets = [];

for (const f of files) {
  const src = decodePNG(fs.readFileSync(path.join(srcDir, f)));
  const gt = decodePNG(fs.readFileSync(path.join(gtDir, f)));
  const w = src.width, h = src.height;

  const t0 = Date.now();
  const res = ClassicSeal.extract({ width: w, height: h, data: src.data }, {});
  const ms = Date.now() - t0;

  const pred = res.alphaFloat;
  const gtA = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) gtA[i] = gt.data[i * 4 + 3] / 255;

  let inter = 0, uni = 0, tp = 0, fp = 0, fn = 0, mae = 0;
  let inter25 = 0, uni25 = 0;
  let gtInk = 0, predInk = 0, halo = 0;
  for (let i = 0; i < w * h; i++) {
    const p = pred[i] > 0.5, g = gtA[i] > 0.5, g25 = gtA[i] > 0.25;
    if (p && g) inter++;
    if (p || g) uni++;
    if (p && g25) inter25++;
    if (p || g25) uni25++;
    if (p) tp++;
    if (p && !g) fp++;
    if (!p && g) fn++;
    mae += Math.abs(pred[i] - gtA[i]);
    if (g) gtInk++;
    if (pred[i] > 0.05) { predInk++; if (pred[i] <= 0.35) halo++; }
  }
  const iou = inter / (uni + 1e-6);
  const iou25 = inter25 / (uni25 + 1e-6);
  const prec = tp / (tp + fp + 1e-6);
  const rec = tp / (tp + fn + 1e-6);
  const f1 = 2 * prec * rec / (prec + rec + 1e-6);
  const blobs = smallBlobs(pred, w, h, 0.25);

  // 修正口径（A1）：真值按自身峰值归一化（15% 阈值），不与预测共用一个固定 0.5。
  // 避免极淡真值被判"无墨"后产出占位值 0 / 0.5 / 1。
  let gmax = 0;
  for (let k = 0; k < w * h; k++) if (gtA[k] > gmax) gmax = gtA[k];
  const gth = Math.max(gmax * 0.15, 0.02);
  let softInter = 0, softUnion = 0, sgi = 0, spi = 0, stp = 0;
  for (let k = 0; k < w * h; k++) {
    softInter += Math.min(pred[k], gtA[k]);
    softUnion += Math.max(pred[k], gtA[k]);
    const gb = gtA[k] > gth, pb = pred[k] > 0.5;
    if (gb) sgi++;
    if (pb) spi++;
    if (gb && pb) stp++;
  }
  const sIou = softUnion > 0 ? softInter / softUnion : 0;
  const sHard = (sgi + spi - stp) > 0 ? stp / (sgi + spi - stp) : 0;
  const sPrec = spi > 0 ? stp / spi : 0;
  const sRec = sgi > 0 ? stp / sgi : 0;
  const sRatio = sgi > 0 ? spi / sgi : 1;

  // 环外残留：以 GT 外接圆为基准
  let gx0 = w, gy0 = h, gx1 = 0, gy1 = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (gtA[y * w + x] > 0.5) {
      if (x < gx0) gx0 = x; if (x > gx1) gx1 = x;
      if (y < gy0) gy0 = y; if (y > gy1) gy1 = y;
    }
  }
  const gcx = (gx0 + gx1) / 2, gcy = (gy0 + gy1) / 2;
  const gr = Math.max(gx1 - gx0, gy1 - gy0) / 2 || 1;
  let outside = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (pred[y * w + x] > 0.5) {
      const d = Math.hypot(x - gcx, y - gcy);
      if (d > gr * 1.14) outside++;
    }
  }

  const st = res.stats || {};
  rows.push({
    file: f, tags: tagsOf[f] || '',
    iou: +iou.toFixed(3), iou25: +iou25.toFixed(3), prec: +prec.toFixed(3), rec: +rec.toFixed(3),
    f1: +f1.toFixed(3), mae: +(mae / (w * h)).toFixed(4),
    gtInk: +(gtInk / (w * h)).toFixed(4), predInk: +(predInk / (w * h)).toFixed(4),
    halo: +(halo / (predInk + 1e-6)).toFixed(3),
    outside: +(outside / (tp + 1e-6)).toFixed(3),
    softIou: +sIou.toFixed(4), sHard: +sHard.toFixed(4), sPrec: +sPrec.toFixed(4), sRec: +sRec.toFixed(4), sRatio: +sRatio.toFixed(4),
    gPeak: +gmax.toFixed(3),
    smallBlobs: blobs.small, blobTotal: blobs.total,
    mode: st.mode || '', faint: !!st.faint, repair: !!st.repair,
    fragSmall: st.frag ? st.frag.small : 0, ms
  });

  if (!noExtract) {
    fs.writeFileSync(path.join(outDir, 'extracted', f),
      encodePNG(Buffer.from(res.rgba.buffer, res.rgba.byteOffset, res.rgba.byteLength), w, h));
  }

  if (noSheet) continue;

  const gtRgba = new Uint8ClampedArray(w * h * 4);
  const inkCol = [190, 30, 36];
  for (let i = 0; i < w * h; i++) {
    gtRgba[i * 4] = inkCol[0]; gtRgba[i * 4 + 1] = inkCol[1]; gtRgba[i * 4 + 2] = inkCol[2];
    gtRgba[i * 4 + 3] = Math.round(gtA[i] * 255);
  }
  const gtChk = composeChecker({ width: w, height: h }, gtRgba, w, h, 16);
  const exChk = composeChecker({ width: w, height: h }, res.rgba, w, h, 16);
  sheets.push({ f, w, h, src: src.data, gt: gtChk, ex: exChk, row: rows[rows.length - 1] });
}

// ---------- 汇总 ----------
const avg = k => rows.reduce((s, r) => s + r[k], 0) / rows.length;
const sortedIou = [...rows].sort((a, b) => a.iou - b.iou);
console.log('样本', rows.length, '张');
console.log(`IoU 平均 ${avg('iou').toFixed(3)}  中位 ${(rows.reduce((s, r) => s + r.iou, 0) / rows.length).toFixed(3)}  最差 ${sortedIou[0].iou}`);
console.log(`召回 ${avg('rec').toFixed(3)}  精度 ${avg('prec').toFixed(3)}  F1 ${avg('f1').toFixed(3)}  MAE ${avg('mae').toFixed(4)}`);
console.log(`GT墨量 ${avg('gtInk').toFixed(4)}  提取墨量 ${avg('predInk').toFixed(4)}  环外残留 ${avg('outside').toFixed(3)}  晕边 ${avg('halo').toFixed(3)}`);
console.log('\n— 修正口径（真值按峰值 15% 归一化，修 A1 的阈值污染）—');
console.log(`soft-IoU 平均 ${avg('softIou').toFixed(4)}   hard-IoU ${avg('sHard').toFixed(4)}`);
console.log(`precision ${avg('sPrec').toFixed(4)}   recall ${avg('sRec').toFixed(4)}   墨量比 pred/gt ${avg('sRatio').toFixed(4)}`);
const faintN = rows.filter(r => r.gPeak < 130 / 255).length;
console.log(`极淡样本(gPeak<130): ${faintN} 张`);
const bad = rows.filter(r => r.iou < 0.5).length;
const empty = rows.filter(r => r.predInk < 0.004).length;
const over = rows.filter(r => r.predInk > avg('gtInk') * 1.8).length;
console.log(`IoU<0.5: ${bad}  近空输出: ${empty}  墨量超GT 1.8x: ${over}`);

const byTag = {};
for (const r of rows) {
  for (const t of r.tags.split('; ').filter(Boolean)) {
    (byTag[t] = byTag[t] || []).push(r);
  }
}
const tagStat = Object.entries(byTag).map(([t, arr]) => ({
  tag: t, n: arr.length,
  iou: +(arr.reduce((s, r) => s + r.iou, 0) / arr.length).toFixed(3),
  rec: +(arr.reduce((s, r) => s + r.rec, 0) / arr.length).toFixed(3),
  prec: +(arr.reduce((s, r) => s + r.prec, 0) / arr.length).toFixed(3),
}));
tagStat.sort((a, b) => a.iou - b.iou);
console.log('\n按标签分组（IoU 升序）:');
for (const t of tagStat) console.log(`  ${t.tag.padEnd(12)} n=${String(t.n).padStart(3)} IoU ${t.iou.toFixed(3)} 召回 ${t.rec.toFixed(3)} 精度 ${t.prec.toFixed(3)}`);

// ---------- CSV ----------
const cols = ['file', 'tags', 'iou', 'iou25', 'prec', 'rec', 'f1', 'mae', 'gtInk', 'predInk', 'halo', 'outside', 'smallBlobs', 'blobTotal', 'mode', 'faint', 'repair', 'fragSmall', 'ms'];
const csv = [cols.join(',')].concat(rows.map(r => cols.map(c => /,/.test(String(r[c])) ? '"' + r[c] + '"' : r[c]).join(',')));
fs.writeFileSync(path.join(outDir, 'metrics.csv'), '\ufeff' + csv.join('\n'));

// ---------- 对比图：每张 3 联（原图 / GT / 提取） ----------
const PANEL = 250, PER_SHEET = 12;
const PW = Math.floor(PANEL / 3) - 4;
const W = 3 * PANEL, H = PER_SHEET * (PANEL + 26);
for (let s = 0; s < sheets.length; s += PER_SHEET) {
  const batch = sheets.slice(s, s + PER_SHEET);
  const out = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < batch.length; i++) {
    const it = batch[i];
    const cy = Math.floor(i) * (PANEL + 26);
    const panels = [it.src, it.gt, it.ex];
    panels.forEach((data, j) => {
      const ph = PANEL - 10;
      for (let y = 0; y < ph; y++) for (let x = 0; x < PW; x++) {
        const sx = Math.min(it.w - 1, Math.floor(x / PW * it.w));
        const sy = Math.min(it.h - 1, Math.floor(y / ph * it.h));
        const si = (sy * it.w + sx) * 4, di = ((cy + 20 + y) * W + (j * PANEL + 2 + x)) * 4;
        out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; out[di + 3] = 255;
      }
    });
  }
  const idx = String(Math.floor(s / PER_SHEET) + 1).padStart(2, '0');
  fs.writeFileSync(path.join(outDir, `sheet_${idx}.png`),
    encodePNG(Buffer.from(out.buffer, out.byteOffset, out.byteLength), W, H));
}

fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify({
  total: rows.length,
  mean: { iou: avg('iou'), prec: avg('prec'), rec: avg('rec'), f1: avg('f1'), mae: avg('mae'),
    gtInk: avg('gtInk'), predInk: avg('predInk'), outside: avg('outside'), halo: avg('halo') },
  badIou: rows.filter(r => r.iou < 0.5).map(r => r.file),
  empty: rows.filter(r => r.predInk < 0.004).map(r => r.file),
  byTag: tagStat, rows
}, null, 1));

console.log('\n产物目录', outDir);
