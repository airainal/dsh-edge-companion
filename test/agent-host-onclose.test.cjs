// 回归：宿主插件在桥接未启动/断开时必须不抛未捕获异常。
// 复现路径：new WebSocket(...) 立刻触发 onclose → socket.onclose 回调。
// 运行：node test/agent-host-onclose.test.cjs
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let crashed = null;
process.on('uncaughtException', (e) => { crashed = e; });
process.on('unhandledRejection', (e) => { crashed = e; });

globalThis.WebSocket = class StubWebSocket {
  constructor() {
    this.readyState = 1;
    setTimeout(() => {
      try { this.onopen && this.onopen(); } catch (e) { crashed = e; }
      setTimeout(() => {
        this.readyState = 3;
        try { this.onclose && this.onclose(); } catch (e) { crashed = e; }
      }, 0);
    }, 0);
  }
  send() {}
  close() {}
};

(async () => {
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'dsh-plugin', 'agent-host.js')).href);
  const pluginCtx = {
    sessionController: { list: async () => ({ items: [] }) },
    agentPresets: { resolve: async () => ({ id: 'standard' }) },
    permissionPresets: {},
    workingDirectory: {},
    effect: () => () => {},
  };
  mod.startAgentHost(pluginCtx);
  await new Promise((r) => setTimeout(r, 250));

  if (crashed) {
    console.error('FAIL: uncaught error from onclose:', crashed && crashed.stack ? crashed.stack : crashed);
    process.exit(1);
  }
  console.log('agent-host onclose tests: ok (no uncaught exception)');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
