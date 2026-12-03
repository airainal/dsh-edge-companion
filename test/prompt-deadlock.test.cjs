// 回归：提问/审批不能把回合挂死。
// A：没有侧边栏页面在线 → 直接交还客户端（不接管）。
// B：页面在线但卡片始终没被确认渲染 → ack 超时后交还客户端。
// 运行：node test/prompt-deadlock.test.cjs
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let crashed = null;
process.on('uncaughtException', (e) => { crashed = e; });
process.env.DSHEDGE_PROMPT_ACK_MS = '300';

let socket = null;
globalThis.WebSocket = class StubWebSocket {
  constructor() {
    this.readyState = 1;
    socket = this;
    setTimeout(() => this.onopen && this.onopen(), 0);
  }
  send() {}
  close() {}
};
function dispatch(msg) { if (socket && socket.onmessage) socket.onmessage({ data: JSON.stringify(msg) }); }

(async () => {
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'dsh-plugin', 'agent-host.js')).href);

  const handlers = new Map();
  const ctx = {
    sessionController: {
      list: async () => ({ items: [{ sessionId: 'session-test', running: false }] }),
      resolveAgent: async () => ({ agent: { id: 'session-test' } }),
      projections: async () => ({ values: {} }),
      prompt: async () => ({}),
      cancel: async () => ({}),
      modelCatalog: async () => ({ models: [] }),
      follow: () => (async function* () {})(),
    },
    agentPresets: { resolve: async () => ({ id: 'standard' }) },
    permissionPresets: { current: () => 'standard' },
    workingDirectory: { defaultDirectory: process.cwd() },
    effect: () => () => {},
    on: (name, handler) => { handlers.set(name, handler); return () => {}; },
  };
  mod.startAgentHost(ctx);
  await new Promise((r) => setTimeout(r, 60));

  const questions = handlers.get('user-questions/request');
  const approval = handlers.get('approval/request');
  if (!questions || !approval) { console.error('FAIL: prompt handlers not registered'); process.exit(1); }

  const question = {
    agent: { id: 'session-test' },
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '是' }, { label: '否' }] }],
    wait: { callId: 'call-1', timed: false },
  };
  const clientAnswer = async () => ({ answers: [{ id: 'q1', selected: ['是'] }] });

  // A) 页面没开 → 直接 next()
  let delegatedA = false;
  await questions(question, async () => { delegatedA = true; return clientAnswer(); });
  if (!delegatedA) { console.error('FAIL A: claimed without any side panel page'); process.exit(1); }

  // 进入"页面在线"状态：握手 + 跟随会话 + hostUi available
  dispatch({ method: 'agentReady', params: { bridgeVersion: 'test' } });
  dispatch({ id: 1, method: 'hostFollow', params: { sessionId: 'session-test' } });
  await new Promise((r) => setTimeout(r, 50));
  dispatch({ id: 2, method: 'hostUi', params: { available: true, extVersion: 'test' } });
  await new Promise((r) => setTimeout(r, 50));

  // B) 页面在线但从不确认渲染 → ack 超时后必须 next()
  let delegatedB = false;
  const startedAt = Date.now();
  await questions(question, async () => { delegatedB = true; return clientAnswer(); });
  const elapsed = Date.now() - startedAt;
  if (!delegatedB) { console.error('FAIL B: question stayed claimed although the card was never acknowledged'); process.exit(1); }
  if (elapsed < 200) { console.error('FAIL B: delegated too early without waiting for the ack timeout'); process.exit(1); }

  // C) 审批同理
  let delegatedC = false;
  await approval({ agent: { id: 'session-test' }, toolName: 'pwsh', reason: 'test' }, async () => {
    delegatedC = true;
    return 'rejected';
  });
  if (!delegatedC) { console.error('FAIL C: approval stayed claimed although never acknowledged'); process.exit(1); }

  if (crashed) { console.error('FAIL: uncaught error', crashed); process.exit(1); }
  console.log(`prompt deadlock tests: ok (A: no panel -> client; B: ack timeout -> client; C: approval ack timeout -> client; B waited ${elapsed}ms)`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });