/* tools/check.js —— 对 js/ 下所有脚本跑 node --check（语法门，无依赖） */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'js');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort();

let bad = 0;
for (const f of files) {
  const full = path.join(dir, f);
  try {
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    console.log('  ok   js/' + f);
  } catch (e) {
    bad++;
    console.error('  FAIL js/' + f + '\n' + (e.stderr ? e.stderr.toString() : e.message));
  }
}
console.log('[check] ' + (files.length - bad) + '/' + files.length + ' 个脚本通过语法检查');
if (bad) process.exit(1);
