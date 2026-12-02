/* tools/probe-worker.js —— 证明经典引擎确实跑在 Web Worker 线程里
 * 连接到页面目标并开启 Target.setAutoAttach：页面每创建一个 Worker 都会收到
 * Target.attachedToTarget 事件（含真实 URL）。处理期间应能看到 /js/work.js。
 * 用法：node tools/probe-worker.js "<页面URL>"
 */
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('./ws.js');

function findBrowser() {
  const cands = [
    process.env.CHROME,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA && (process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const p of cands) { try { if (p && fs.existsSync(p)) return p; } catch (_) {} }
  return null;
}

const CHROME = findBrowser();
const FIXED_PORT = process.env.CDP_PORT ? Number(process.env.CDP_PORT) : 0;
const URL_ = process.argv[2];
// 若调用方没给 demo 参数，自动补一张样例图触发处理（否则不会创建 work.js）
const NAV = /[?&]demo=/.test(URL_)
  ? URL_
  : URL_ + (URL_.indexOf('?') < 0 ? '?' : '&') + 'demo=' + encodeURIComponent('test_img/1795404062176.jpeg') + '&locate=1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(wsUrl, onEvent) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0; const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
      } else if (m.method && onEvent) { onEvent(m.method, m.params); }
    };
    ws.onerror = () => reject(new Error('ws error'));
    ws.onopen = () => resolve({
      send(method, params) { const mid = ++id; return new Promise((res, rej) => { pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params: params || {} })); }); },
      close() { ws.close(); }
    });
  });
}

(async () => {
  console.log('Node ' + process.version + '  fetch=' + (typeof fetch) + '  ws=' +
    (typeof WebSocket === 'function' ? '内置(ws.js)' : '缺失'));
  if (typeof fetch !== 'function') {
    console.log('需要 Node 18+（全局 fetch）。当前 node 过旧。');
    console.log('用 HBuilderX 自带的 node 运行即可（在 HBuilderX 设置里能找到路径），或升级 Node。');
    process.exit(1);
  }
  if (!CHROME) { console.log('没找到 chrome.exe / msedge.exe；可用环境变量 CHROME 指定完整路径后重试'); process.exit(1); }
  console.log('浏览器: ' + CHROME);
  const udd = path.join(os.tmpdir(), 'seal-wk-' + Date.now());
  const cp = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=' + FIXED_PORT, '--user-data-dir=' + udd,
    '--no-first-run', '--no-default-browser-check', '--window-size=1400,900',
    'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let errbuf = '';
  let dbgPort = FIXED_PORT;   // 0 = 让 Chrome 自选空闲端口
  cp.on('error', (e) => console.log('启动浏览器失败: ' + e.message));
  cp.stderr.on('data', (d) => {
    errbuf += d.toString();
    if (!dbgPort) {
      const m = errbuf.match(/DevTools listening on ws:\/\/[^\s:/]+:(\d+)\//);
      if (m) { dbgPort = Number(m[1]); console.log('调试端口: ' + dbgPort); }
    }
  });

  let list = null;
  for (let i = 0; i < 125 && !list; i++) {   // 最多等 ~25s
    if (dbgPort) {
      try { const r = await fetch('http://127.0.0.1:' + dbgPort + '/json/list'); if (r.ok) list = await r.json(); } catch (_) {}
    }
    if (!list) await sleep(200);
  }
  if (!list) {
    console.log('连不上调试端口（浏览器没起来，或该端口被占用）。');
    if (errbuf) console.log('浏览器输出：\n' + errbuf.slice(0, 600));
    console.log('可固定端口：设环境变量 CDP_PORT 后重试（如 $env:CDP_PORT=9399）。');
    try { cp.kill(); } catch (_) {}
    process.exit(1);
  }
  const page = list.find((t) => t.type === 'page') || list[0];

  const workers = [];
  const c = await connect(page.webSocketDebuggerUrl, (method, params) => {
    if (method === 'Target.attachedToTarget') {
      const ti = params.targetInfo || {};
      if (ti.type === 'worker') {
        workers.push(ti.url || '(url 空)');
        console.log('  Worker 线程出现: ' + (ti.url || '(url 空)'));
      }
    }
  });

  await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  console.log('打开页面：' + NAV);
  await c.send('Page.navigate', { url: NAV });

  await sleep(14000);

  const mine = workers.filter((u) => /work\.js/.test(u));
  console.log('\n共捕获 ' + workers.length + ' 个 Worker 线程');
  console.log(mine.length
    ? '=> 检测到 work.js：经典引擎运行在独立 Worker 线程上 ✅'
    : '=> 未检测到 work.js（可能回退主线程）');

  c.close();
  spawn('taskkill', ['/PID', String(cp.pid), '/T', '/F'], { stdio: 'ignore' });
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error(e); process.exit(1); });
