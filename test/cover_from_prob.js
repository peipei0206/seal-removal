const roi = require('../js/roi.js');

const W = 300, H = 300, f = 5;
const prob = new Float32Array(W * H);
const cx = 150, cy = 150;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const dx = x - cx, dy = y - cy, d = Math.sqrt(dx * dx + dy * dy);
    let p = 0;
    if (d >= 98 && d <= 102) p = 0.9;                    // 环：高概率核心
    else if (d > 102 && d <= 120) p = 0.3;               // 环外淡光晕：低概率，紧贴核心
    else if (x >= 8 && x <= 28 && y >= 8 && y <= 28) p = 0.3;   // 角落孤立低概率噪声（远离环）
    else if (x >= 245 && x <= 265 && y >= 245 && y <= 265) p = 0.9; // 孤立高概率小块
    prob[y * W + x] = p;
  }
}

const r = roi.coverFromProb(prob, W, H, { f: f, hi: 0.55, lo: 0.22, tStrong: 0.10, tWeak: 0.02, grow: 0 });
function cov(x, y) {
  const gx = Math.floor(x / f), gy = Math.floor(y / f);
  return r.cover[gy * r.gw + gx];
}
// 角落噪声区是否有任何 cover
let cornerHits = 0;
for (let y = 8; y <= 28; y++) for (let x = 8; x <= 28; x++) if (cov(x, y)) cornerHits++;

const checks = [];
function check(name, cond, info) { checks.push({ name, ok: !!cond, info }); }
check('环核心保留 cover=1', cov(150, 50) === 1, cov(150, 50));
check('紧贴核心的淡光晕被并入 cover=1', cov(150, 35) === 1, cov(150, 35));
check('远处孤立低概率噪声被丢弃', cornerHits === 0, 'cornerHits=' + cornerHits);
check('孤立高概率核心保留 cover=1', cov(255, 255) === 1, cov(255, 255));

let pass = 0;
checks.forEach(c => { if (c.ok) pass++; console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`, JSON.stringify(c.info)); });
console.log(`\n双阈值单测 ${pass}/${checks.length}`);
if (pass !== checks.length) { console.log('[FAIL]'); process.exit(1); }
console.log('[PASS]');
