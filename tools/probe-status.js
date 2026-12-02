/* tools/probe-status.js —— 打开一个 demo URL，等待处理完成后打印状态栏文本（检出区域数等）
 * 用法：node tools/probe-status.js "<URL>"   [等待秒数]
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const WebSocket = require('./ws.js');

const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9355);
const URL_ = process.argv[2];
const WAIT = Number(process.argv[3] || 20) * 1000;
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
  const udd = path.join(os.tmpdir(), 'seal-status-' + Date.now());
  const cp = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + udd, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  let info = null;
  for (let i = 0; i < 60 && !info; i++) { try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/version'); if (r.ok) info = await r.json(); } catch (_) {} if (!info) await sleep(200); }
  if (!info) { console.error('Chrome 未就绪'); spawn('taskkill', ['/PID', String(cp.pid), '/T', '/F'], { stdio: 'ignore' }); process.exit(1); }
  let t;
  try { const r = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent(URL_), { method: 'PUT' }); t = await r.json(); }
  catch (_) { const r = await fetch('http://127.0.0.1:' + PORT + '/json/new?' + encodeURIComponent(URL_)); t = await r.json(); }
  const c = await connect(t.webSocketDebuggerUrl);

  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < WAIT) {
    const s = await evalJS(c, "JSON.stringify({status:(document.getElementById('statusText')||{}).textContent||'', perf:(document.getElementById('perfText')||{}).textContent||''})");
    const st = JSON.parse(s);
    if (st.status && st.status !== last) { last = st.status; console.log('  status: ' + st.status + '  |  ' + st.perf); }
    if (/检出|出错/.test(st.status)) break;
    await sleep(300);
  }
  if (process.argv[4]) {
    try {
      await c.send('Page.enable');
      const r2 = await c.send('Page.captureScreenshot', { format: 'png' });
      require('fs').writeFileSync(process.argv[4], Buffer.from(r2.data, 'base64'));
      console.log('截图已保存: ' + process.argv[4]);
    } catch (e) { console.log('截图失败: ' + e.message); }
  }
  c.close();
  spawn('taskkill', ['/PID', String(cp.pid), '/T', '/F'], { stdio: 'ignore' });
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error(e); process.exit(1); });
