// B 轮：模拟产品默认路径（先 roi 定位裁切，再 extract）
// 用法: node test/batch_roi.js <srcDir> <outDir> [manifestCsv]
const fs = require('fs');
const path = require('path');
const { decodePNG } = require('./tmp/pngdec.js');
const { encodePNG } = require('./io.js');
const ClassicSeal = require('../js/classic.js');
const SealRoi = require('../js/roi.js');

const argv = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const srcDir = argv[0] || 'D:/cutout-tools/seal-ai/test/tmp/real100_png';
const outDir = argv[1] || 'D:/cutout-tools/real-seal-100/eval_roi';
const manifestCsv = argv[2] || 'D:/cutout-tools/real-seal-100/manifest.csv';

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(path.join(outDir, 'extracted'), { recursive: true });

const metaOf = {};
if (fs.existsSync(manifestCsv)) {
  const lines = fs.readFileSync(manifestCsv, 'utf8').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(',').map((s) => s.replace(/^\uFEFF/, ''));
  const fi = head.indexOf('file'), ci = head.indexOf('category');
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(',');
    if (fi < 0) continue;
    const base = path.parse(c[fi] || '').name;
    metaOf[base] = ci >= 0 ? (c[ci] || '') : '';
  }
}

function crop(img, r) {
  const out = new Uint8ClampedArray(r.w * r.h * 4);
  for (let y = 0; y < r.h; y++) {
    const s = ((r.y + y) * img.width + r.x) * 4;
    out.set(img.data.subarray(s, s + r.w * 4), y * r.w * 4);
  }
  return { width: r.w, height: r.h, data: out };
}

function components(mask, w, h) {
  const lab = new Int32Array(w * h).fill(-1);
  const out = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || lab[i] >= 0) continue;
    const id = out.length;
    const st = [i]; lab[i] = id; const px = [];
    while (st.length) {
      const p = st.pop(); px.push(p);
      const x = p % w, y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (mask[q] && lab[q] < 0) { lab[q] = id; st.push(q); }
      }
    }
    out.push(px);
  }
  return out;
}

function ringCoverage(mask, w, h) {
  let n = 0, sx = 0, sy = 0;
  for (let i = 0; i < w * h; i++) if (mask[i]) { n++; sx += i % w; sy += (i - (i % w)) / w; }
  if (n < 50) return { cover: 0, R: 0 };
  const cx = sx / n, cy = sy / n, rmax = Math.min(w, h) / 2;
  const bins = new Int32Array(Math.ceil(rmax) + 2);
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    const x = i % w, y = (i - (i % w)) / w;
    const b = Math.round(Math.hypot(x - cx, y - cy));
    if (b < bins.length) bins[b]++;
  }
  let R = 0, best = 0;
  for (let b = Math.floor(rmax * 0.55); b < bins.length; b++) if (bins[b] > best) { best = bins[b]; R = b; }
  if (!R) return { cover: 0, R: 0 };
  let hit = 0;
  for (let d = 0; d < 360; d++) {
    const a = (d * Math.PI) / 180;
    let f = false;
    for (let q = R - 4; q <= R + 4; q++) {
      const x = Math.round(cx + q * Math.cos(a)), y = Math.round(cy + q * Math.sin(a));
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      if (mask[y * w + x]) { f = true; break; }
    }
    if (f) hit++;
  }
  return { cover: hit / 360, R };
}

const files = fs.readdirSync(srcDir).filter((f) => /\.png$/i.test(f)).sort();
const rows = [];

for (const f of files) {
  const rec = { file: f, category: metaOf[path.basename(f, '.png')] || '' };
  try {
    const src = decodePNG(fs.readFileSync(path.join(srcDir, f)));
    rec.w0 = src.width; rec.h0 = src.height;
    const t0 = Date.now();
    const roi = SealRoi.findRoi(src, {});
    let use = src, cropped = 0;
    if (roi && SealRoi.worthCropping(src, roi, {})) { use = crop(src, roi); cropped = 1; }
    rec.roi = roi ? +(roi.w * roi.h / (src.width * src.height)).toFixed(3) : 0;
    rec.cropped = cropped;
    rec.w = use.width; rec.h = use.height;

    const res = ClassicSeal.extract({ width: use.width, height: use.height, data: use.data }, {});
    rec.ms = Date.now() - t0;

    const n = use.width * use.height, a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = res.rgba[i * 4 + 3] / 255;
    const mask = new Uint8Array(n);
    let ink5 = 0, ink50 = 0, ink99 = 0;
    for (let i = 0; i < n; i++) {
      const v = a[i];
      if (v > 0.05) ink5++;
      if (v >= 0.5) { ink50++; mask[i] = 1; }
      if (v >= 0.99) ink99++;
    }
    rec.ink = +(ink5 / n).toFixed(4);
    rec.sat = +(ink99 / Math.max(1, ink5)).toFixed(3);
    const comps = components(mask, use.width, use.height).filter((c) => c.length >= 30).sort((x, y) => y.length - x.length);
    rec.blobs = comps.length;
    rec.bigRatio = comps.length ? +(comps[0].length / Math.max(1, ink50)).toFixed(3) : 0;
    rec.ring = +ringCoverage(mask, use.width, use.height).cover.toFixed(3);
    fs.writeFileSync(path.join(outDir, 'extracted', f),
      encodePNG(Buffer.from(res.rgba.buffer, res.rgba.byteOffset, res.rgba.byteLength), use.width, use.height));
    rec.ok = 1;
    console.log(`${f}  roi ${rec.roi} crop ${cropped} ${use.width}x${use.height} ink ${rec.ink} ring ${rec.ring} blobs ${rec.blobs} ${rec.ms}ms`);
  } catch (e) {
    rec.ok = 0; rec.err = String(e && e.message || e).slice(0, 120);
    console.log(`${f} ERR ${rec.err}`);
  }
  rows.push(rec);
}

fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify(rows, null, 1));
const head = ['file', 'category', 'w0', 'h0', 'roi', 'cropped', 'w', 'h', 'ok', 'ink', 'sat', 'blobs', 'bigRatio', 'ring', 'ms', 'err'];
fs.writeFileSync(path.join(outDir, 'metrics.csv'),
  '\uFEFF' + [head.join(',')].concat(rows.map((r) => head.map((k) => (r[k] === undefined ? '' : r[k])).join(','))).join('\n'));

const ok = rows.filter((r) => r.ok);
const avg = (k) => ok.reduce((s, r) => s + (r[k] || 0), 0) / Math.max(1, ok.length);
console.log('\n=== B 轮汇总 ===');
console.log(`跑通 ${ok.length}/${rows.length}`);
console.log(`触发裁切 ${ok.filter((r) => r.cropped).length} 张   roi 面积中位 ${ok.map((r) => r.roi).sort((a, b) => a - b)[Math.floor(ok.length / 2)]}`);
console.log(`墨量 均 ${avg('ink').toFixed(4)}  环覆盖 均 ${avg('ring').toFixed(3)}  块数 均 ${avg('blobs').toFixed(1)}  耗时 均 ${avg('ms').toFixed(0)}ms`);
