/* tools/probe-coi.js —— 检查某 URL 是否处于「跨源隔离」（SharedArrayBuffer 可用）
 * 用法：node tools/probe-coi.js "<URL>"
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const WebSocket = require('./ws.js');

const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9370);
const URL_ = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0; const pending = new Map();
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } };
    ws.onerror = () => reject(new Error('ws error'));
    ws.onopen = () => resolve({
      send(method, params) { const mid = ++id; return new Promise((res, rej) => { pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params: params || {} })); }); },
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
  const udd = path.join(os.tmpdir(), 'seal-coi-' + Date.now());
  const cp = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + udd,
    '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  let info = null;
  for (let i = 0; i < 60 && !info; i++) { try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) info = await r.json(); } catch (_) {} if (!info) await sleep(200); }
  if (!info) { console.error('Chrome 未就绪'); process.exit(1); }
  let t;
  try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent(URL_), { method: 'PUT' }); t = await r.json(); }
  catch (_) { const r = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent(URL_)); t = await r.json(); }
  const c = await connect(t.webSocketDebuggerUrl);
  await sleep(1500);
  const r = await evalJS(c, "JSON.stringify({ coi: self.crossOriginIsolated === true, sab: (typeof SharedArrayBuffer !== 'undefined'), origin: location.origin })");
  console.log(URL_ + '\n  ' + r);
  c.close();
  spawn('taskkill', ['/PID', String(cp.pid), '/T', '/F'], { stdio: 'ignore' });
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error(e); process.exit(1); });
