/* tools/smoke.js —— 引擎烟测（零依赖，不加载模型）
 * 合成一张「白纸 + 红环」，断言经典引擎能抠出墨迹；再用纯白图做反向对照，断言不误检。
 * 用于回归：改完引擎/参数后 `npm run smoke` 应恒为 OK。
 */
const path = require('path');
const CS = require(path.join(__dirname, '..', 'js', 'classic.js'));

function synthRing(w, h) {
  const data = new Uint8ClampedArray(w * h * 4);
  const cx = w / 2, cy = h / 2;
  const r0 = Math.min(w, h) * 0.34;
  const th = Math.max(4, Math.min(w, h) * 0.03);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const d = Math.hypot(x - cx, y - cy);
      const onRing = Math.abs(d - r0) <= th / 2;
      data[i] = 255; data[i + 1] = 255; data[i + 2] = 255; data[i + 3] = 255;
      if (onRing) { data[i] = 192; data[i + 1] = 26; data[i + 2] = 36; }
    }
  }
  for (let k = 0; k < data.length; k += 4) {
    const n = ((Math.random() - 0.5) * 8) | 0;
    data[k] = data[k] + n;
    data[k + 1] = data[k + 1] + n;
    data[k + 2] = data[k + 2] + n;
  }
  return { width: w, height: h, data: data };
}

const W = 320, H = 320;
let fail = 0;

const ring = synthRing(W, H);
const r = CS.extract(ring, { colorMode: 'auto' });
let ink = 0;
for (let i = 0; i < r.alpha.length; i++) if (r.alpha[i] > 128) ink++;
const ringPx = 2 * Math.PI * (Math.min(W, H) * 0.34) * 8;
console.log('[smoke] 合成 ' + W + '×' + H + ' 红环 → alpha>128 像素 = ' + ink + '（环理论量级 ~' + Math.round(ringPx) + '）');
if (!r.rgba || r.rgba.length !== W * H * 4) { console.error('FAIL: rgba 尺寸异常'); fail++; }
if (ink < 1500) { console.error('FAIL: 检出墨迹过少(' + ink + ')，引擎可能失效'); fail++; }

const blank = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4).fill(255) };
const rb = CS.extract(blank, { colorMode: 'auto' });
let ink2 = 0;
for (let i = 0; i < rb.alpha.length; i++) if (rb.alpha[i] > 128) ink2++;
console.log('[smoke] 纯白对照图 → alpha>128 像素 = ' + ink2);
if (ink2 > ink * 0.05 + 50) { console.error('FAIL: 空白图误检过多(' + ink2 + ')'); fail++; }

if (fail) { console.error('[smoke] 失败 ' + fail + ' 项'); process.exit(1); }
console.log('[smoke] OK');
