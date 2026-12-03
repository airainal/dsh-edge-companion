// 回归：WebSocket 分片消息（opcode=1 fin=0 + opcode=0 fin=1）必须被正确重组。
// 浏览器发送较大消息时会自动分片；旧实现丢弃 continuation 帧，导致图片消息被静默丢弃。
// 运行：node test-ws-fragment.cjs <repo>
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { spawn } = require('child_process');

const NODE = process.execPath;
const REPO = process.argv[2] || path.resolve(__dirname, '..');
const PORT = 8779;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect() {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/ws', method: 'GET',
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': key, 'sec-websocket-version': '13' },
    });
    req.on('upgrade', (res, socket) => resolve(socket));
    req.on('error', reject);
    req.end();
  });
}
function frame(opcode, fin, payload) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = 0x80 | len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeUInt32BE(0, 2); header.writeUInt32BE(len, 6); }
  header[0] = (fin ? 0x80 : 0) | opcode;
  const mask = crypto.randomBytes(4);
  const out = Buffer.concat([header, mask, payload]);
  for (let i = 0; i < len; i++) out[out.length - len + i] = payload[i] ^ mask[i & 3];
  return out;
}
function next(socket, timeoutMs) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f; let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 1) { clearTimeout(timer); socket.off('data', onData); resolve(payload.toString('utf8')); return; }
      }
    };
    socket.on('data', onData);
  });
}

(async () => {
  const child = spawn(NODE, [path.join(REPO, 'bridge', 'bridge.mjs'), `--port=${PORT}`], {
    cwd: path.join(REPO, 'bridge'),
    env: { ...process.env, DSHEDGE_PORT: String(PORT), DSHEDGE_CWD: REPO },
    stdio: 'ignore', windowsHide: true,
  });
  let ok = false;
  try {
    for (let i = 0; i < 25; i++) {
      await sleep(400);
      const up = await new Promise((r) => {
        const q = http.get({ host: '127.0.0.1', port: PORT, path: '/status', timeout: 2000 }, (s) => { s.resume(); r(true); });
        q.on('error', () => r(false));
      });
      if (up) break;
    }
    const socket = await connect();
    socket.write(frame(1, true, Buffer.from(JSON.stringify({ id: 1, method: 'hello', params: { installId: 'frag-test', extVersion: 'test' } }))));
    await next(socket, 5000);

    // 一条约 300KB 的 sessionSay，故意拆成两帧发送
    const b64 = crypto.randomBytes(220 * 1024).toString('base64');
    const payload = Buffer.from(JSON.stringify({ id: 2, method: 'sessionSay', params: { text: '分片测试', images: [{ mediaType: 'image/png', data: b64, name: 'big.png' }] } }));
    const half = Math.floor(payload.length / 2);
    socket.write(Buffer.concat([
      frame(1, false, payload.subarray(0, half)),
      frame(0, true, payload.subarray(half)),
    ]));

    const reply = await next(socket, 15000);
    ok = !!reply && reply.indexOf('"method":"session"') >= 0;
    console.log(JSON.stringify({ ok, reply: reply ? reply.slice(0, 160) : null }));
    socket.destroy();
  } finally {
    try { child.kill(); } catch {}
    await sleep(300);
  }
  process.exit(ok ? 0 : 1);
})();