// 无真值批量稳定性测试：只跑经典引擎，不给 gt，输出「可自检」的过程指标
// 用法: node test/batch_nogt.js <srcDir> <outDir> [manifestCsv]
const fs = require('fs');
const path = require('path');
const { decodePNG } = require('./tmp/pngdec.js');
const { encodePNG } = require('./io.js');
const ClassicSeal = require('../js/classic.js');

const argv = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const srcDir = argv[0] || 'D:/cutout-tools/seal-ai/test/tmp/real100_png';
const outDir = argv[1] || 'D:/cutout-tools/real-seal-100/eval_nogt';
const manifestCsv = argv[2] || 'D:/cutout-tools/real-seal-100/manifest.csv';

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(path.join(outDir, 'extracted'), { recursive: true });

// ---------- manifest: category ----------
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

const files = fs.readdirSync(srcDir).filter((f) => /\.png$/i.test(f)).sort();

/** alpha>0.5 的连通块（8 邻） */
function components(mask, w, h) {
  const lab = new Int32Array(w * h).fill(-1);
  const out = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || lab[i] >= 0) continue;
    const id = out.length;
    const stack = [i];
    lab[i] = id;
    let px = [];
    while (stack.length) {
      const p = stack.pop();
      px.push(p);
      const x = p % w, y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const q = ny * w + nx;
          if (mask[q] && lab[q] < 0) { lab[q] = id; stack.push(q); }
        }
      }
    }
    out.push(px);
  }
  return out;
}

/** 外环角度覆盖率：定圆心→径向峰值定 R→在 R±4 上每度采样 */
function ringCoverage(mask, w, h) {
  let n = 0, sx = 0, sy = 0;
  for (let i = 0; i < w * h; i++) if (mask[i]) { n++; sx += i % w; sy += (i - (i % w)) / w; }
  if (n < 50) return { cover: 0, R: 0, cx: 0, cy: 0 };
  const cx = sx / n, cy = sy / n;
  const rmax = Math.min(w, h) / 2;
  const bins = new Int32Array(Math.ceil(rmax) + 2);
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    const x = i % w, y = (i - (i % w)) / w;
    const r = Math.hypot(x - cx, y - cy);
    const b = Math.round(r);
    if (b < bins.length) bins[b]++;
  }
  // 只在外圈找峰（排除中心星/字）
  let R = 0, best = 0;
  for (let b = Math.floor(rmax * 0.55); b < bins.length; b++) if (bins[b] > best) { best = bins[b]; R = b; }
  if (!R) return { cover: 0, R: 0, cx, cy };
  let hit = 0;
  for (let d = 0; d < 360; d++) {
    const a = (d * Math.PI) / 180;
    let found = false;
    for (let q = R - 4; q <= R + 4; q++) {
      const x = Math.round(cx + q * Math.cos(a)), y = Math.round(cy + q * Math.sin(a));
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      if (mask[y * w + x]) { found = true; break; }
    }
    if (found) hit++;
  }
  return { cover: hit / 360, R, cx, cy };
}

const rows = [];
for (const f of files) {
  let rec = { file: f, category: metaOf[path.basename(f, '.png')] || '', w: 0, h: 0 };
  try {
    const src = decodePNG(fs.readFileSync(path.join(srcDir, f)));
    const w = src.width, h = src.height;
    rec.w = w; rec.h = h;
    const t0 = Date.now();
    const res = ClassicSeal.extract({ width: w, height: h, data: src.data }, {});
    rec.ms = Date.now() - t0;

    const n = w * h;
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = res.rgba[i * 4 + 3] / 255;
    const mask = new Uint8Array(n);
    let ink5 = 0, ink50 = 0, ink99 = 0, sum = 0;
    for (let i = 0; i < n; i++) {
      const v = a[i];
      if (v > 0.05) ink5++;
      if (v >= 0.5) { ink50++; mask[i] = 1; }
      if (v >= 0.99) ink99++;
      sum += v;
    }
    rec.ink = +(ink5 / n).toFixed(4);
    rec.solid = +(ink50 / n).toFixed(4);
    rec.sat = +(ink99 / Math.max(1, ink5)).toFixed(3);   // 二值化程度（高=像电子章）
    rec.meanA = +(sum / n).toFixed(4);

    const comps = components(mask, w, h).filter((c) => c.length >= 30).sort((x, y) => y.length - x.length);
    rec.blobs = comps.length;
    rec.bigRatio = comps.length ? +(comps[0].length / Math.max(1, ink50)).toFixed(3) : 0;

    const rc = ringCoverage(mask, w, h);
    rec.ring = +rc.cover.toFixed(3);
    rec.R = +(rc.R / Math.max(w, h)).toFixed(3);

    // 最外沿「贴着画面边」的墨量（边缘裁切/留白判断）
    let edge = 0;
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue;
      const x = i % w, y = (i - (i % w)) / w;
      if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) edge++;
    }
    rec.edge = +(edge / Math.max(1, ink50)).toFixed(3);

    rec.stats = res.stats ? Object.keys(res.stats).length : 0;
    fs.writeFileSync(path.join(outDir, 'extracted', f),
      encodePNG(Buffer.from(res.rgba.buffer, res.rgba.byteOffset, res.rgba.byteLength), w, h));
    rec.ok = 1;
  } catch (e) {
    rec.ok = 0;
    rec.err = String(e && e.message || e).slice(0, 120);
  }
  rows.push(rec);
  const tag = rec.ok ? `ink ${rec.ink}  ring ${rec.ring}  blobs ${rec.blobs}  ${rec.ms}ms` : `ERR ${rec.err}`;
  console.log(`${f}  ${tag}`);
}

fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify(rows, null, 1));
const head = ['file', 'category', 'w', 'h', 'ok', 'ink', 'solid', 'sat', 'meanA', 'blobs', 'bigRatio', 'ring', 'R', 'edge', 'ms', 'err'];
const csv = [head.join(',')].concat(rows.map((r) => head.map((k) => (r[k] === undefined ? '' : r[k])).join(','))).join('\n');
fs.writeFileSync(path.join(outDir, 'metrics.csv'), '\uFEFF' + csv);

// ---------- 汇总 ----------
const ok = rows.filter((r) => r.ok);
const bad = rows.filter((r) => !r.ok);
const avg = (k) => ok.reduce((s, r) => s + (r[k] || 0), 0) / Math.max(1, ok.length);
const med = (k) => { const v = ok.map((r) => r[k] || 0).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : 0; };
console.log('\n=== 汇总 ===');
console.log(`跑通 ${ok.length}/${rows.length}  失败 ${bad.length}`);
console.log(`墨量(>0.05) 均 ${avg('ink').toFixed(4)} 中位 ${med('ink').toFixed(4)}`);
console.log(`实心(>=0.5) 均 ${avg('solid').toFixed(4)}  二值化 sat 均 ${avg('sat').toFixed(3)}`);
console.log(`环覆盖 均 ${avg('ring').toFixed(3)} 中位 ${med('ring').toFixed(3)}`);
console.log(`块数 均 ${avg('blobs').toFixed(1)}  最大块占比 均 ${avg('bigRatio').toFixed(3)}`);
console.log(`耗时 均 ${avg('ms').toFixed(0)}ms  最大 ${Math.max(...ok.map((r) => r.ms || 0))}ms`);
const empty = ok.filter((r) => r.ink < 0.004).length;
const thin = ok.filter((r) => r.ring < 0.35).length;
const over = ok.filter((r) => r.ink > 0.25).length;
console.log(`近空输出(<0.4%): ${empty}   环覆盖<35%: ${thin}   墨量>25%(疑似糊): ${over}`);
if (bad.length) console.log('失败清单: ' + bad.map((r) => r.file + ' :: ' + r.err).join(' | '));
