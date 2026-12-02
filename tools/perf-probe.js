/* tools/perf-probe.js —— 在「真 GPU 的 Chrome」里跑 canvas 读回基准
 * 起一个带远程调试端口的 Chrome 窗口，用 CDP 在页面里执行基准，取中位数。
 * 需要 Node 18+（全局 fetch；WebSocket 由 tools/ws.js 内置提供）。仅测量，不改任何文件。
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const WebSocket = require('./ws.js');

const CHROME = process.env.CHROME
  || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9333);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EXPR = `(function () {
  function bench(wf, show) {
    var N = 20, W = 1000, H = 1000;
    var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    if (show) { cv.style.cssText = 'position:fixed;left:0;top:0;width:300px;height:300px;z-index:9'; document.body.appendChild(cv); }
    var ctx = cv.getContext('2d', wf ? { willReadFrequently: true } : undefined);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    ctx.lineWidth = 12; ctx.strokeStyle = '#c0121f';
    ctx.beginPath(); ctx.arc(W / 2, H / 2, 300, 0, 7); ctx.stroke();
    for (var w = 0; w < 3; w++) { var dw = ctx.getImageData(0, 0, W, H); ctx.putImageData(dw, 0, 0); }
    var t0 = performance.now();
    for (var i = 0; i < N; i++) {
      var d = ctx.getImageData(0, 0, W, H); var px = d.data;
      for (var k = 0; k < px.length; k += 448) px[k + 1] = (px[k + 1] + 1) & 255;
      ctx.putImageData(d, 0, 0);
      ctx.fillStyle = 'rgba(0,0,0,0.02)'; ctx.fillRect(0, 0, W, H);
      ctx.getImageData(0, 0, W, H);
    }
    var dt = performance.now() - t0;
    if (show) cv.remove();
    return dt;
  }
  function med(a) { a = a.slice().sort(function (x, y) { return x - y; }); return a[a.length >> 1]; }
  function many(wf, show) { var r = []; for (var i = 0; i < 5; i++) r.push(bench(wf, show)); return med(r); }
  var off_d = many(false, false), off_f = many(true, false);
  var on_d = many(false, true), on_f = many(true, true);
  return JSON.stringify({
    offscreen_default_ms: +off_d.toFixed(1), offscreen_wrf_ms: +off_f.toFixed(1), offscreen_speedup: +(off_d / off_f).toFixed(2),
    displayed_default_ms: +on_d.toFixed(1), displayed_wrf_ms: +on_f.toFixed(1), displayed_speedup: +(on_d / on_f).toFixed(2),
    ua: navigator.userAgent
  });
})()`;

(async () => {
  const udd = path.join(os.tmpdir(), 'seal-perf-' + Date.now());
  const cp = spawn(CHROME, [
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + udd,
    '--no-first-run', '--no-default-browser-check',
    'about:blank'
  ], { stdio: 'ignore' });

  let info = null;
  for (let i = 0; i < 60 && !info; i++) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) info = await r.json(); } catch (_) {}
    if (!info) await sleep(200);
  }
  if (!info) { console.error('Chrome 调试端口未就绪'); spawn('taskkill', ['/PID', String(cp.pid), '/T', '/F'], { stdio: 'ignore' }); process.exit(1); }
  console.log('浏览器:', info.Browser);

  let target;
  try {
    const r = await fetch('http://127.0.0.1:' + PORT + '/json/new?about:blank', { method: 'PUT' });
    target = await r.json();
  } catch (_) {
    const r = await fetch('http://127.0.0.1:' + PORT + '/json/new?about:blank');
    target = await r.json();
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const value = await new Promise((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression: EXPR, returnByValue: true, awaitPromise: true }
    }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === 1 && m.result && m.result.result) resolve(m.result.result.value);
      if (m.id === 1 && m.result && m.result.exceptionDetails) reject(new Error(JSON.stringify(m.result.exceptionDetails)));
    };
    ws.onerror = (e) => reject(new Error('ws error'));
  });

  const r = JSON.parse(value);
  console.log('UA   :', r.ua);
  console.log('离屏画布（不贴界面）：默认 ' + r.offscreen_default_ms + ' ms / wrf ' + r.offscreen_wrf_ms + ' ms → ' + r.offscreen_speedup + '×');
  console.log('显示画布（贴界面）  ：默认 ' + r.displayed_default_ms + ' ms / wrf ' + r.displayed_wrf_ms + ' ms → ' + r.displayed_speedup + '×');
  ws.close();
  spawn('taskkill', ['/PID', String(cp.pid), '/T', '/F'], { stdio: 'ignore' });
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error(e); process.exit(1); });
