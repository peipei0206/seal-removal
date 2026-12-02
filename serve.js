/**
 * serve.js —— 零依赖静态服务器（只为让浏览器能用 fetch 加载本地模型）
 * 用法：node serve.js  →  自动打开 http://127.0.0.1:9368
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec } = require('child_process');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 9368);

// 版本令牌 = js/ 与 css/ 下所有文件的最大 mtime；任一文件变动即变，稳定时不抖动。
let _build = { t: 0, token: '0' };
function buildToken() {
  const now = Date.now();
  if (now - _build.t < 2000) return _build.token;
  let max = 0;
  for (const d of ['js', 'css']) {
    try {
      for (const f of fs.readdirSync(path.join(ROOT, d))) {
        const m = fs.statSync(path.join(ROOT, d, f)).mtimeMs;
        if (m > max) max = m;
      }
    } catch (_) {}
  }
  _build = { t: now, token: String(Math.floor(max) || now) };
  return _build.token;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.onnx': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

const server = http.createServer((req, res) => {
  // 允许浏览器启用 SharedArrayBuffer → ONNX Runtime Web 的多线程 WASM
  // （推理线程数由 js/onnx.js 按硬件并发数决定；双击 file:// 打开时不生效、自动退回单线程）
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.join(ROOT, path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if (!file.startsWith(ROOT)) {
    res.writeHead(403); res.end('403');
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 ' + p);
      return;
    }
    // index.html 里的 ?v=NNN 每次响应都注入「js/css 最新修改时间」时间戳：
    // 改完脚本刷新即生效，不用再手改版本号，也不会漏掉某个引用的缓存。
    if (/index\.html$/i.test(file)) {
      fs.readFile(file, (e2, buf) => {
        if (e2) { res.writeHead(500); res.end('500'); return; }
        const html = buf.toString('utf8').replace(/(\?v=)\d+/g, '$1' + buildToken());
        const out = Buffer.from(html, 'utf8');
        res.writeHead(200, {
          'Content-Type': MIME['.html'],
          'Content-Length': out.length,
          'Cache-Control': 'no-cache'
        });
        res.end(out);
      });
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(file).pipe(res);
  });
});

server.listen(PORT, () => {
  const local = 'http://127.0.0.1:' + PORT + '/';
  let lip = null;
  for (const name of Object.keys(os.networkInterfaces())) {
    for (const a of os.networkInterfaces()[name] || []) {
      if (a.family === 'IPv4' && !a.internal) { lip = a.address; break; }
    }
    if (lip) break;
  }
  console.log('印章提取工作台已启动：');
  console.log('  本机（可信源·自动启用 ONNX 多线程）：' + local);
  if (lip) console.log('  局域网设备：http://' + lip + ':' + PORT + '/');
  console.log('说明：用局域网 IP 打开时浏览器会忽略 COOP/COEP（非可信源），ONNX 退回单线程，');
  console.log('      只是模型略慢、不影响结果；想多线程就用上面的 127.0.0.1。');
  console.log('关闭这个窗口即停止服务。');
  if (process.argv.includes('--open')) {
    exec('start "" "' + local + '"', { shell: 'cmd.exe' });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`端口 ${PORT} 被占用，换个端口：set PORT=8124 && node serve.js`);
  else console.error(e);
});
