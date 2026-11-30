// 发布前完整性检查：bridge.mjs 里的静态相对 import 必须都存在，且根 package.json
// 的 files 必须覆盖 bridge/ 下每个 .mjs。
// 背景：v1.7.5 的 zip/tgz 漏了 bridge/workdir.mjs、bridge/resume-gate.mjs，桥一启动就
// ERR_MODULE_NOT_FOUND 秒退（连 bridge.log 都不写）。这个脚本就是那道闸。
// 运行：node scripts/check-bridge-imports.cjs
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const bridgeDir = path.join(root, 'bridge');
const modules = fs.readdirSync(bridgeDir).filter((name) => name.endsWith('.mjs'));
const problems = [];

// 1) static relative imports must resolve
for (const name of modules) {
  const src = fs.readFileSync(path.join(bridgeDir, name), 'utf8');
  for (const match of src.matchAll(/from\s+"(\.\/[^"]+)"/g)) {
    const rel = match[1].slice(2);
    const target = path.join(bridgeDir, rel);
    if (!fs.existsSync(target)) problems.push(`${name}: missing import ./${rel}`);
  }
}

// 2) package.json files must include every bridge module
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const patterns = Array.isArray(pkg.files) ? pkg.files : [];
const covered = (rel) => patterns.some((pattern) => {
  if (pattern === rel) return true;
  if (pattern.endsWith('/*.mjs')) return rel.startsWith(pattern.slice(0, -6)) && rel.endsWith('.mjs');
  if (pattern.endsWith('/*')) return rel.startsWith(pattern.slice(0, -2));
  return false;
});
for (const name of modules) {
  const rel = `bridge/${name}`;
  if (!covered(rel)) problems.push(`package.json files does not include ${rel}`);
}

if (problems.length) {
  console.error('bridge packaging check failed:');
  for (const problem of problems) console.error('  - ' + problem);
  process.exit(1);
}
console.log(`bridge packaging check: ok (${modules.length} modules: ${modules.join(', ')})`);
