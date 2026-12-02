const roi = require('../js/roi.js');

function makeBin(w, h) { return { w: w, h: h, bin: new Uint8Array(w * h) }; }
function set(b, x, y) {
  x = Math.round(x); y = Math.round(y);
  if (x < 0 || y < 0 || x >= b.w || y >= b.h) return;
  b.bin[y * b.w + x] = 1;
}
function disk(b, cx, cy, r) {
  for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++)
    if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r) set(b, x, y);
}
function ringB(b, cx, cy, r, th, skipFn) {
  for (let deg = 0; deg < 360; deg += 0.5) {
    if (skipFn && skipFn(deg)) continue;
    const a = deg * Math.PI / 180;
    const px = cx + r * Math.cos(a), py = cy + r * Math.sin(a);
    for (let dy = -th; dy <= th; dy++) for (let dx = -th; dx <= th; dx++) set(b, px + dx, py + dy);
  }
}

const results = [];
function check(name, cond, info) { results.push({ name, ok: !!cond, info }); }

// 1) 干净圆环（整图框，环落在归一化 0.72~1.10R 带内）→ ring 高、center=0
{
  const b = makeBin(400, 400);
  ringB(b, 200, 200, 150, 2, null);
  const rc = roi.ringCoverage(b.bin, b.w, b.h, { x: 0, y: 0, w: 400, h: 400 });
  check('干净环 ring≥0.9 且 center=0', rc.ring >= 0.9 && rc.center === 0, rc);
}
// 2) 干净环 + 中心块 → center=1
{
  const b = makeBin(400, 400);
  ringB(b, 200, 200, 150, 2, null); disk(b, 200, 200, 25);
  const rc = roi.ringCoverage(b.bin, b.w, b.h, { x: 0, y: 0, w: 400, h: 400 });
  check('环+中心块 center=1 且 ring≥0.9', rc.center === 1 && rc.ring >= 0.9, rc);
}
// 3) 断环（连续缺 80° 的一大段）→ ring 明显下降但仍有覆盖；小缺口被相邻弧补满属正常
{
  const b = makeBin(400, 400);
  ringB(b, 200, 200, 150, 2, d => d >= 100 && d < 180);
  const rc = roi.ringCoverage(b.bin, b.w, b.h, { x: 0, y: 0, w: 400, h: 400 });
  check('断环 ring 在 0.4~0.9', rc.ring >= 0.4 && rc.ring <= 0.9, rc);
}
// 4) 2×2 四环当"一个大框" → 环带覆盖应明显低于单枚整环
let ringClean = 0, ringQuad = 1;
{
  const b = makeBin(400, 400);
  ringB(b, 200, 200, 150, 2, null);
  ringClean = roi.ringCoverage(b.bin, b.w, b.h, { x: 0, y: 0, w: 400, h: 400 }).ring;
}
{
  const b = makeBin(400, 400);
  [[100, 100], [300, 100], [100, 300], [300, 300]].forEach(([cx, cy]) => ringB(b, cx, cy, 50, 2, null));
  ringQuad = roi.ringCoverage(b.bin, b.w, b.h, { x: 0, y: 0, w: 400, h: 400 }).ring;
  check('2×2 大框 ring 低于单枚整环', ringQuad < ringClean, { ringClean, ringQuad });
}

let pass = 0;
results.forEach(r => { if (r.ok) pass++; console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name}`, JSON.stringify(r.info)); });
console.log(`\n环覆盖单测 ${pass}/${results.length}`);
if (pass !== results.length) { console.log('[FAIL]'); process.exit(1); }
console.log('[PASS]');
