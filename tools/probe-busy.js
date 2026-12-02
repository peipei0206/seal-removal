/* tools/probe-busy.js —— 采样处理期间 #busy 药丸的可见状态与主线程冻结段
 * 用法：node tools/probe-busy.js "<页面URL>"
 * 通过 CDP 在真实 Chrome 里注入 rAF 采样器，触发一次重算，记录每次重绘时 busy 的文案与帧间隔。
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const WebSocket = require('./ws.js');

const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9344);
const URL_ = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) rej(new Error(JSON.stringify(m.error))); else res(m.result);
      }
    };
    ws.onerror = () => reject(new Error('ws error'));
    ws.onopen = () => resolve({
      send(method, params) {
        const mid = ++id;
        return new Promise((res, rej) => { pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params: params || {} })); });
      },
      close() { ws.close(); }
    });
  });
}

async function evalJS(c, expr) {
  const r = await c.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result.value;
}

(async () => {
  const udd = path.join(os.tmpdir(), 'seal-probe-' + Date.now());
  const cp = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + udd,
    '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });

  let info = null;
  for (let i = 0; i < 60 && !info; i++) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) info = await r.json(); } catch (_) {}
    if (!info) await sleep(200);
  }
  if (!info) { console.error('Chrome 未就绪'); spawn('taskkill', ['/PID', String(cp.pid), '/T', '/F'], { stdio: 'ignore' }); process.exit(1); }

  let t;
  try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent(URL_), { method: 'PUT' }); t = await r.json(); }
  catch (_) { const r = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent(URL_)); t = await r.json(); }

  const c = await connect(t.webSocketDebuggerUrl);

  for (let i = 0; i < 120; i++) {
    const done = await evalJS(c, "(document.getElementById('perfText')||{}).textContent||''");
    if (done) { console.log('首次处理完成:', done); break; }
    await sleep(200);
  }

  await evalJS(c,
    "window.__s=[];window.__t0=performance.now();window.__raf=function(){window.__s.push([Math.round(performance.now()-window.__t0),(document.getElementById('busy')||{}).className||'',(document.getElementById('busyMsg')||{}).textContent||'',(document.getElementById('perfText')||{}).textContent||'']);if(window.__s.length<500)requestAnimationFrame(window.__raf);};requestAnimationFrame(window.__raf);'on'");

  const clicked = await evalJS(c,
    "var b=document.querySelector('#presetRow button[data-preset=\"extreme\"]'); b?b.click():0; b?b.textContent.trim():'未找到预设按钮'");
  console.log('触发重算:', clicked);

  await sleep(8000);
  const s = JSON.parse(await evalJS(c, 'JSON.stringify(window.__s)'));
  console.log('采样点数:', s.length);
  let last = null;
  for (const row of s) {
    const key = row[1] + '|' + row[2];
    if (key !== last) { console.log('  t=' + row[0] + 'ms  busy=\"' + row[2] + '\"  cls=' + JSON.stringify(row[1]) + '  perf=' + JSON.stringify(row[3])); last = key; }
  }
  console.log('--- 帧间隔 > 200ms 的主线程冻结段 ---');
  for (let i = 1; i < s.length; i++) {
    const dt = s[i][0] - s[i - 1][0];
    if (dt > 200) console.log('  ' + s[i - 1][0] + '→' + s[i][0] + ' = ' + dt + 'ms 无重绘');
  }

  c.close();
  spawn('taskkill', ['/PID', String(cp.pid), '/T', '/F'], { stdio: 'ignore' });
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error(e); process.exit(1); });
