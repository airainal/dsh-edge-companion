// 版本一致性检查：所有组件版本必须相同，且扩展静态资源名与版本一致。
// 每次发版前跑；不一致直接失败（历史上 root 1.x / plugin 2.x / bridge 1.x / ext 1.x 各自漂移）。
// 运行：node scripts/check-versions.cjs
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/^\uFEFF/, '');
const grab = (rel, pattern) => {
  const match = read(rel).match(pattern);
  return match ? match[1] : '';
};

const versions = {
  'package.json': JSON.parse(read('package.json')).version,
  'dsh-plugin/package.json': JSON.parse(read('dsh-plugin/package.json')).version,
  'dsh-plugin/agent-host.js': grab('dsh-plugin/agent-host.js', /const VERSION = "([^"]+)"/),
  'bridge/bridge.mjs': grab('bridge/bridge.mjs', /const VERSION = "([^"]+)"/),
  'dsh-plugin/index.js BRIDGE_VERSION': grab('dsh-plugin/index.js', /const BRIDGE_VERSION = "([^"]+)"/),
  'extension/manifest.json': JSON.parse(read('extension/manifest.json')).version,
};

const values = new Set(Object.values(versions));
const problems = [];
if (values.size !== 1) {
  problems.push('component versions differ: ' + JSON.stringify(versions, null, 2));
}

const version = [...values][0] || '';
const assets = fs.readdirSync(path.join(root, 'extension')).filter((name) => /^sidepanel-.*\.(js|css)$/.test(name));
const wanted = [`sidepanel-${version}.js`, `sidepanel-${version}.css`];
const missing = wanted.filter((name) => !assets.includes(name));
if (missing.length) problems.push(`extension assets missing for ${version}: ${missing.join(', ')} (found: ${assets.join(', ')})`);

const html = read('extension/sidepanel.html');
for (const name of wanted) {
  if (!html.includes(name)) problems.push(`sidepanel.html does not reference ${name}`);
}

if (problems.length) {
  console.error('version check failed:');
  for (const problem of problems) console.error('  - ' + problem);
  process.exit(1);
}
console.log(`version check: ok (all components ${version}, assets sidepanel-${version}.js/.css)`);
