// P4：ROI 裁切 + 产品参数 + smartfix 路由（最接近产品真实路径）
const fs = require('fs');
const path = require('path');
const { decodePNG } = require('./tmp/pngdec.js');
const { encodePNG } = require('./io.js');
const ClassicSeal = require('../js/classic.js');
const SealPreset = require('../js/preset.js');
const SealSmartfix = require('../js/smartfix.js');
const SealRoi = require('../js/roi.js');

const argv = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const srcDir = argv[0] || 'D:/cutout-tools/seal-ai/test/tmp/real_snap/png';
const outDir = argv[1] || 'D:/cutout-tools/real-seal-100/eval_prod_roi';
const manifestCsv = argv[2] || 'D:/cutout-tools/seal-ai/test/tmp/real_snap/snap_manifest_id.csv';

const BASE = {
  colorMode: 'auto', sensitivity: 58, softness: 72, strength: 32, crisp: 28, autoNarrow: 58,
  weight: -15, bridge: 32, despeckle: 45, circleTrim: 60, colorize: 26, sealColor: '#cf0f1c',
  closeK: 1, fillHoles: true, solidify: true, deink: true, pureInk: true, thinRecover: 60,
  faithPushStrength: 1, softEdge: true, repair: true, microStroke: true, smallTextBoost: true,
  endGuard: true, mirror: false, flatInk: false, smallTextConnect: false, blobReject: false,
  finalClean: true, auto: false
};

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(path.join(outDir, 'extracted'), { recursive: true });

const catOf = {};
if (fs.existsSync(manifestCsv)) {
  const lines = fs.readFileSync(manifestCsv, 'utf8').replace(/^\ufeff/, '').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(','), ii = head.indexOf('id'), ci = head.indexOf('category');
  for (let i = 1; i < lines.length; i++) { const c = lines[i].split(','); catOf[c[ii]] = c[ci] || ''; }
}

function crop(img, r) {
  const out = new Uint8ClampedArray(r.w * r.h * 4);
  for (let y = 0; y < r.h; y++) {
    const s = ((r.y + y) * img.width + r.x) * 4;
    out.set(img.data.subarray(s, s + r.w * 4), y * r.w * 4);
  }
  return { width: r.w, height: r.h, data: out };
}

const files = fs.readdirSync(srcDir).filter((f) => /\.png$/i.test(f)).sort();
const rows = [];

for (const f of files) {
  const id = f.replace(/\.png$/i, '');
  const rec = { id, cat: catOf[id] || '' };
  try {
    const src = decodePNG(fs.readFileSync(path.join(srcDir, f)));
    rec.w0 = src.width; rec.h0 = src.height;
    const roi = SealRoi.findRoi(src, {});
    let img = src, cropped = 0;
    if (roi && SealRoi.worthCropping(src, roi, {})) { img = crop(src, roi); cropped = 1; }
    rec.roi = roi ? +(roi.w * roi.h / (src.width * src.height)).toFixed(3) : 0;
    rec.cropped = cropped;
    rec.w = img.width; rec.h = img.height;

    const sig = SealPreset.stats(SealPreset.shrink(img, 520));
    const plan = SealSmartfix.plan(sig);
    rec.route = plan.route;
    const opts = Object.assign({}, BASE, plan.opts);

    const t0 = Date.now();
    const res = ClassicSeal.extract({ width: img.width, height: img.height, data: img.data }, opts);
    rec.ms = Date.now() - t0;

    const a = res.alphaFloat || null;
    let ink = 0, solid = 0, n = img.width * img.height;
    if (a) { for (let i = 0; i < n; i++) { if (a[i] > 0.05) ink++; if (a[i] >= 0.99) solid++; } }
    else { for (let i = 0; i < n * 4; i += 4) { const v = res.rgba[i + 3] / 255; if (v > 0.05) ink++; if (v >= 0.99) solid++; } }
    rec.ink = +(ink / n).toFixed(4);
    rec.sat = +(solid / Math.max(1, ink)).toFixed(3);
    rec.ok = 1;
    fs.writeFileSync(path.join(outDir, 'extracted', f),
      encodePNG(Buffer.from(res.rgba.buffer, res.rgba.byteOffset, res.rgba.byteLength), img.width, img.height));
    console.log(`${id}  ${rec.route}  crop ${cropped} roi ${rec.roi}  ${img.width}x${img.height}  ink ${rec.ink} sat ${rec.sat}  ${rec.ms}ms`);
  } catch (e) {
    rec.ok = 0; rec.err = String(e && e.message || e).slice(0, 100);
    console.log(`${id} ERR ${rec.err}`);
  }
  rows.push(rec);
}

fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify(rows, null, 1));
const head = ['id', 'cat', 'route', 'w0', 'h0', 'roi', 'cropped', 'w', 'h', 'ok', 'ink', 'sat', 'ms', 'err'];
fs.writeFileSync(path.join(outDir, 'metrics.csv'),
  '\uFEFF' + [head.join(',')].concat(rows.map((r) => head.map((k) => (r[k] === undefined ? '' : r[k])).join(','))).join('\n'));

const ok = rows.filter((r) => r.ok);
const avg = (k) => ok.reduce((s, r) => s + (r[k] || 0), 0) / Math.max(1, ok.length);
const rc = {}; ok.forEach((r) => rc[r.route] = (rc[r.route] || 0) + 1);
console.log('\n=== P4 汇总 ===');
console.log(`跑通 ${ok.length}/${rows.length}  裁切 ${ok.filter((r) => r.cropped).length} 张`);
console.log('路由', JSON.stringify(rc));
console.log(`墨量 均 ${avg('ink').toFixed(4)}  sat 均 ${avg('sat').toFixed(3)}  耗时 均 ${avg('ms').toFixed(0)}ms  max ${Math.max(...ok.map((r) => r.ms))}ms`);
