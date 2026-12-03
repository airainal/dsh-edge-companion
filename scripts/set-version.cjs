// 统一所有组件的版本号（下次更新用，避免 root/plugin/host/bridge/extension 各自为政）。
//
// 用法：
//   node scripts/set-version.cjs 3.0.0           # 真正写入（含扩展资源改名）
//   node scripts/set-version.cjs 3.0.0 --dry-run # 只打印计划，不动文件
//
// 写入点（缺一不可）：
//   1. package.json            version            仓库/Release 版本
//   2. dsh-plugin/package.json version            宿主插件包版本
//   3. dsh-plugin/agent-host.js VERSION           宿主握手版本
//   4. bridge/bridge.mjs        VERSION           桥接版本
//   5. dsh-plugin/index.js      BRIDGE_VERSION    插件期望的桥接版本
//   6. extension/manifest.json  version           Edge 扩展版本
//   7. extension/sidepanel-<ver>.js/.css          静态资源改名（绕 MV3 页面缓存）+ sidepanel.html 引用
// 全程用 UTF-8（无 BOM）读写：PowerShell 5.1 的 Set-Content 会加 BOM，DSH 加载器会因此丢弃插件。
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const target = String(process.argv[2] || '').trim();
const dryRun = process.argv.includes('--dry-run');

if (!/^\d+\.\d+\.\d+$/.test(target)) {
  console.error('usage: node scripts/set-version.cjs <major.minor.patch> [--dry-run]');
  process.exit(2);
}

const edits = []; // { file, pattern, replacement, label }
function plan(rel, pattern, replacement, label) {
  edits.push({ file: path.join(root, rel), pattern, replacement, label, rel });
}
plan('package.json', /"version":\s*"[^"]+"/, `"version": "${target}"`, 'root package.json');
plan('dsh-plugin/package.json', /"version":\s*"[^"]+"/, `"version": "${target}"`, 'dsh-plugin/package.json');
plan('dsh-plugin/agent-host.js', /const VERSION = "[^"]+"/, `const VERSION = "${target}"`, 'agent-host VERSION');
plan('bridge/bridge.mjs', /const VERSION = "[^"]+"/, `const VERSION = "${target}"`, 'bridge VERSION');
plan('dsh-plugin/index.js', /const BRIDGE_VERSION = "[^"]+"/, `const BRIDGE_VERSION = "${target}"`, 'BRIDGE_VERSION');
plan('extension/manifest.json', /"version":\s*"[^"]+"/, `"version": "${target}"`, 'extension manifest');

const results = [];
for (const edit of edits) {
  const before = fs.readFileSync(edit.file, 'utf8').replace(/^\uFEFF/, '');
  const after = before.replace(edit.pattern, edit.replacement);
  if (after === before) {
    results.push({ label: edit.label, file: edit.rel, status: 'unchanged' });
    continue;
  }
  if (!dryRun) fs.writeFileSync(edit.file, after, 'utf8');
  results.push({ label: edit.label, file: edit.rel, status: dryRun ? 'would-update' : 'updated' });
}

// 扩展静态资源改名：sidepanel-<旧版本>.js/.css -> sidepanel-<target>.js/.css
const extDir = path.join(root, 'extension');
const assets = fs.readdirSync(extDir).filter((name) => /^sidepanel-[\d.]+\.(js|css)$/.test(name));
for (const asset of assets) {
  const next = asset.replace(/^sidepanel-[\d.]+\./, `sidepanel-${target}.`);
  const from = path.join(extDir, asset);
  const to = path.join(extDir, next);
  if (from === to) {
    results.push({ label: 'extension asset', file: `extension/${asset}`, status: 'unchanged' });
    continue;
  }
  if (!dryRun) fs.renameSync(from, to);
  results.push({ label: 'extension asset', file: `extension/${asset} -> ${next}`, status: dryRun ? 'would-rename' : 'renamed' });
}

const htmlPath = path.join(extDir, 'sidepanel.html');
const html = fs.readFileSync(htmlPath, 'utf8').replace(/^\uFEFF/, '');
const nextHtml = html.replace(/sidepanel-[\d.]+\.(css|js)/g, `sidepanel-${target}.$1`);
if (nextHtml !== html) {
  if (!dryRun) fs.writeFileSync(htmlPath, nextHtml, 'utf8');
  results.push({ label: 'sidepanel.html refs', file: 'extension/sidepanel.html', status: dryRun ? 'would-update' : 'updated' });
} else {
  results.push({ label: 'sidepanel.html refs', file: 'extension/sidepanel.html', status: 'unchanged' });
}

console.log(JSON.stringify({ target, dryRun, results }, null, 2));
