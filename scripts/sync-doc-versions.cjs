// 把文档里"当前版本"的引用改成统一版本（历史 CHANGELOG / release notes 不动）。
// 用法：node scripts/sync-doc-versions.cjs <version>
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const version = String(process.argv[2] || '').trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('usage: node scripts/sync-doc-versions.cjs <version>');
  process.exit(2);
}

const targets = ['README.md', '安装到新电脑.md', 'scripts/pack-portable.ps1'];
const results = [];

for (const rel of targets) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) continue;
  const before = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let after = before
    // Release 徽章
    .replace(/(badge\/release-v)\d+\.\d+\.\d+/g, `$1${version}`)
    // 分发文件名
    .replace(/dsh-edge-companion-\d+\.\d+\.\d+\.(zip|tgz)/g, `dsh-edge-companion-${version}.$1`)
    // 安装说明里"应出现 DSH Edge Bridge x.y.z"
    .replace(/(DSH Edge Bridge\s+)\d+\.\d+\.\d+/g, `$1${version}`)
    // pack-portable 注释示例
    .replace(/(-Version\s+)\d+\.\d+\.\d+/g, `$1${version}`);
  if (after !== before) {
    fs.writeFileSync(file, after, 'utf8');
    results.push({ file: rel, status: 'updated' });
  } else {
    results.push({ file: rel, status: 'unchanged' });
  }
}
console.log(JSON.stringify({ version, results }, null, 2));