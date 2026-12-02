/* tools/stamp.js —— 手动把 index.html 里的 ?v=NNN 全部刷成当前时间戳
 * （serve.js 已能在响应时自动注入时间戳，此脚本为 file:// 或手动发布时的备用）
 */
const fs = require('fs');
const path = require('path');

const f = path.resolve(__dirname, '..', 'index.html');
const s = fs.readFileSync(f, 'utf8');
const v = Date.now();
const out = s.replace(/(\?v=)\d+/g, '$1' + v);
if (out === s) {
  console.log('[stamp] 未发现 ?v= 引用，未改动');
} else {
  fs.writeFileSync(f, out, 'utf8');
  console.log('[stamp] 已把 index.html 的 ?v= 刷成 ' + v);
}
