// DSH Edge Bridge — MV3 service worker
// 出站 WebSocket 连到本地桥接（默认 ws://127.0.0.1:8766/ws），充当 CDP 执行器。
// 消息形状对齐 Playwright MCP Bridge：请求 {id,method,params} / 响应 {id,result|error} / 通知 {method,params}。
// 本文件不含任何智能：只执行命令、渲染侧边栏、转发事件。大脑在 DeepSeek Harness 侧。

const DEFAULT_URL = "ws://127.0.0.1:8766/ws";
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30000;

let ws = null;
let config = { url: DEFAULT_URL, token: "" };
let installId = "";
let backoffMs = RECONNECT_MIN_MS;
let reconnectTimer = null;
let userDisconnected = false;
let nextId = 1;
const ports = new Set(); // 侧边栏/设置页的长连接

/** 侧边栏页面是否真的开着（有 port 才算，服务 worker 连着不算）。 */
function syncPanelState() {
  let open = false;
  for (const p of ports) {
    if (p && p.name === "sidepanel") { open = true; break; }
  }
  bridgeCall("uiState", { panelOpen: open }).catch(() => {});
}

// ---------- 侧边栏/设置页通信 ----------

function notifyPorts(msg) {
  for (const p of ports) {
    try { p.postMessage(msg); } catch {}
  }
}

function currentStatus() {
  return {
    type: "status",
    connected: !!(ws && ws.readyState === 1),
    url: config.url,
    version: chrome.runtime.getManifest().version,
  };
}

/** 等 WebSocket 恢复可写；用于"发送时恰好断线"的一次性重试。 */
function waitWsOpen(timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  return new Promise((resolve) => {
    const tick = () => {
      if (ws && ws.readyState === 1) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, 200);
    };
    tick();
  });
}

async function pushTabsToPort(port) {
  try {
    const tabs = await chrome.tabs.query({});
    const list = tabs.map((t) => ({
      tabId: t.id, index: t.index, active: t.active,
      title: t.title || "", url: t.url || "", windowId: t.windowId,
    }));
    const msg = { type: "tabs", tabs: list };
    if (port) { try { port.postMessage(msg); } catch {} }
    else notifyPorts(msg);
  } catch {}
}

async function pushEngineToPort(port) {
  try {
    const r = await bridgeCall("sessionStatus", {});
    const msg = { type: "engine", engine: r };
    if (port) { try { port.postMessage(msg); } catch {} }
    else notifyPorts(msg);
  } catch {}
}

chrome.runtime.onConnect.addListener((port) => {
  ports.add(port);
  port.onDisconnect.addListener(() => { ports.delete(port); syncPanelState(); });
  port.postMessage(currentStatus());
  if (port.name === "sidepanel") {
    syncPanelState();
    pushTabsToPort(port);
    pushEngineToPort(port);
  }
  port.onMessage.addListener(async (m) => {
    if (!m || typeof m !== "object") return;
    if (m.type === "promptSeen" && typeof m.id === "string") {
      // 侧边栏确认提问/审批卡已渲染：宿主据此取消"未送达→交还客户端"的兜底。
      bridgeCall("promptSeen", { id: m.id }).catch(() => {});
      return;
    }
    if (m.type === "promptRelease" && typeof m.id === "string") {
      bridgeCall("promptRelease", { id: m.id }).catch(() => {});
      return;
    }
    if (m.type === "getTabs") pushTabsToPort(port);
    if (m.type === "getEngine") pushEngineToPort(port);
    if (m.type === "say" && (typeof m.text === "string" || Array.isArray(m.images))) {
      const payload = { text: typeof m.text === "string" ? m.text : "" };
      if (Array.isArray(m.images) && m.images.length) payload.images = m.images;
      try {
        let r;
        try {
          r = await bridgeCall("sessionSay", payload, 60000);
        } catch (e) {
          const text = String((e && e.message) || e);
          // 超时说明这条 WS 可能"看起来活着但发不出去"（僵尸连接）：先强制重连再重试。
          if (text.indexOf("timeout") >= 0) {
            forceReconnect();
            await waitWsOpen(5000);
            if (!ws || ws.readyState !== 1) throw e;
            r = await bridgeCall("sessionSay", payload, 60000);
          } else {
            // 一次瞬时断线不该让用户重发：等套接字回来再试一次。
            await waitWsOpen(4000);
            if (!ws || ws.readyState !== 1) throw e;
            r = await bridgeCall("sessionSay", payload, 60000);
          }
        }
        port.postMessage({ type: "sayOk", ...r });
        pushEngineToPort(port);
      } catch (e) {
        port.postMessage({ type: "sayError", error: String((e && e.message) || e) });
      }
    }
    if (m.type === "approvalAnswer" && typeof m.id === "string") {
      try {
        const r = await bridgeCall("approvalAnswer", { id: m.id, decision: m.decision }, 30000);
        port.postMessage({ type: "promptAck", id: m.id, ok: !(r && r.ok === false), error: r && r.ok === false ? r.error : undefined });
      } catch (e) {
        port.postMessage({ type: "promptAck", id: m.id, ok: false, error: String((e && e.message) || e) });
      }
    }
    if (m.type === "questionAnswer" && typeof m.id === "string") {
      try {
        const r = await bridgeCall("questionAnswer", { id: m.id, answer: m.answer }, 30000);
        port.postMessage({ type: "promptAck", id: m.id, ok: !(r && r.ok === false), error: r && r.ok === false ? r.error : undefined });
      } catch (e) {
        port.postMessage({ type: "promptAck", id: m.id, ok: false, error: String((e && e.message) || e) });
      }
    }
    if (m.type === "stop") {
      try {
        const r = await bridgeCall("sessionStop", {}, 20000);
        port.postMessage({ type: "sayOk", ...r });
        pushEngineToPort(port);
      } catch (e) {
        port.postMessage({ type: "sayError", error: "停止失败：" + String((e && e.message) || e) });
      }
    }
    if (m.type === "loadEvents") {
      try {
        const params = { since: Number(m.since || 0) };
        if (Number(m.tail || 0) > 0) params.tail = Number(m.tail);
        const r = await bridgeCall("sessionEvents", params);
        port.postMessage({ type: "events", ...r, tail: Number(m.tail || 0), older: m.older === true });
      } catch (e) {
        port.postMessage({ type: "eventsError", error: String((e && e.message) || e) });
      }
    }
    // ---- 真实会话（与 DSH 双向同步）----
    if (m.type === "getSessions") {
      try {
        const r = await bridgeCall("sessions", { refresh: !!m.refresh });
        port.postMessage({ type: "sessions", ...r });
      } catch (e) {
        port.postMessage({ type: "sessionsError", error: String((e && e.message) || e) });
      }
    }
    if (m.type === "selectSession" && typeof m.id === "string" && m.id) {
      try {
        const r = await bridgeCall("sessionSelect", { id: m.id }, 20000);
        port.postMessage({ type: "sessions", sessions: (await bridgeCall("sessions", {})).sessions, current: r.sessionId });
        pushEngineToPort(port);
      } catch (e) {
        port.postMessage({ type: "sessionsError", error: String((e && e.message) || e) });
      }
    }
    if (m.type === "newSession") {
      try {
        const r = await bridgeCall("sessionNew", {});
        port.postMessage({ type: "sessions", sessions: (await bridgeCall("sessions", {})).sessions, current: r.sessionId });
        pushEngineToPort(port);
      } catch (e) {
        port.postMessage({ type: "sessionsError", error: String((e && e.message) || e) });
      }
    }
    // ---- 模型切换（无头引擎使用）----
    if (m.type === "getModels") {
      try {
        const r = await bridgeCall("models", { refresh: m.refresh === true }, 25000);
        port.postMessage({ type: "models", ...r });
      } catch {}
    }
    if (m.type === "setModel" && typeof m.model === "string" && m.model) {
      try {
        const params = { model: m.model };
        if (m.provider) params.provider = m.provider;
        if (m.reasoningEffort) params.reasoningEffort = m.reasoningEffort;
        const r = await bridgeCall("setModel", params, 25000);
        port.postMessage({ type: "models", ...r });
        pushEngineToPort(port);
      } catch (e) {
        port.postMessage({ type: "sayError", error: String((e && e.message) || e) });
      }
    }
    if (m.type === "reconnect") { userDisconnected = false; await init(); }
    if (m.type === "disconnect") { userDisconnected = true; clearTimeout(reconnectTimer); closeWs(); setBadge("off"); }
    if (m.type === "activate" && Number.isFinite(m.tabId)) {
      try {
        const t = await chrome.tabs.update(m.tabId, { active: true });
        await chrome.windows.update(t.windowId, { focused: true });
      } catch {}
    }
  });
});

chrome.runtime.onMessage.addListener((m, _sender, sendResponse) => {
  if (m && m.type === "configSaved") {
    sendResponse({ ok: true });
    init();
  }
  if (m && m.type === "getStatus") sendResponse(currentStatus());
  return false;
});

// ---------- 图标角标 ----------

function setBadge(state) {
  const map = {
    on: { text: "●", color: "#22c55e" },
    off: { text: "○", color: "#94a3b8" },
    err: { text: "!", color: "#ef4444" },
  };
  const s = map[state] || map.off;
  try {
    chrome.action.setBadgeText({ text: s.text });
    chrome.action.setBadgeBackgroundColor({ color: s.color });
  } catch {}
  notifyPorts(currentStatus());
}

// ---------- WebSocket 连接 ----------

async function loadConfig() {
  const stored = await chrome.storage.local.get(["bridgeUrl", "bridgeToken", "installId"]);
  config = {
    url: stored.bridgeUrl || DEFAULT_URL,
    token: stored.bridgeToken || "",
  };
  // 每个扩展安装一个稳定 id：桥接据此判断"同一个浏览器重连"还是"另一个浏览器"
  installId = stored.installId || "";
  if (!installId) {
    try {
      installId = (typeof crypto !== "undefined" && crypto.randomUUID)
        ? crypto.randomUUID()
        : "inst-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
      await chrome.storage.local.set({ installId });
    } catch {
      installId = "inst-" + Date.now().toString(36);
    }
  }
}

function closeWs() {
  if (ws) {
    const s = ws;
    ws = null;
    try { s.onclose = null; s.close(); } catch {}
  }
}

function scheduleReconnect() {
  if (userDisconnected) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connect(), backoffMs);
  backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_MS);
}

function connect() {
  if (userDisconnected) return;
  clearTimeout(reconnectTimer);
  closeWs();
  let sock;
  try { sock = new WebSocket(config.url); } catch { setBadge("err"); scheduleReconnect(); return; }
  ws = sock;
  sock.onopen = () => {
    backoffMs = RECONNECT_MIN_MS;
    setBadge("on");
    send({
      id: nextId++,
      method: "hello",
      params: {
        token: config.token,
        installId,
        extVersion: chrome.runtime.getManifest().version,
        userAgent: navigator.userAgent,
      },
    });
    notifyPorts(currentStatus());
    pushEngineToPort(null);
  };
  sock.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleFrame(msg);
  };
  sock.onclose = () => {
    if (ws === sock) ws = null;
    // 连接断了就立刻让所有等待中的请求失败（否则调用方要干等到超时，
    // 表现为"消息被吞"）。超时文本统一带 timeout，便于上层触发重连重试。
    for (const [id, p] of [...pendingBridgeCalls]) {
      pendingBridgeCalls.delete(id);
      clearTimeout(p.timer);
      try { p.reject(new Error(p.method + " timeout（桥接连接已断开，正在重连）")); } catch {}
    }
    setBadge("off");
    scheduleReconnect();
  };
  sock.onerror = () => { /* onclose 随后触发 */ };
}

function send(obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
}

/** 强制丢弃当前连接并重连：用于"readyState=1 但实际发不出去"的僵尸 WebSocket。 */
function forceReconnect() {
  const dead = ws;
  ws = null;
  try { if (dead) dead.close(); } catch {}
  try { setBadge("off"); } catch {}
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  connect();
}

/** 保活探测：桥接必须回应；连续失败说明连接已死，主动重连。 */
async function keepalive() {
  if (!ws || ws.readyState !== 1) { connect(); return false; }
  try {
    await bridgeCall("ka", { t: Date.now() }, 8000);
    return true;
  } catch (e) {
    if (String((e && e.message) || e).includes("timeout")) {
      forceReconnect();
      return false;
    }
    return false;
  }
}

// 扩展主动请求桥接（会话联动）：请求-响应配对
const pendingBridgeCalls = new Map();
function bridgeCall(method, params = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error("桥接未连接")); return; }
    const id = nextId++;
    const timer = setTimeout(() => {
      pendingBridgeCalls.delete(id);
      reject(new Error(method + " timeout"));
    }, timeoutMs);
    pendingBridgeCalls.set(id, { resolve, reject, timer, method });
    send({ id, method, params });
  });
}

async function handleFrame(msg) {
  // 桥接对我们请求的响应
  if (msg && msg.id != null && !msg.method && (msg.result !== undefined || msg.error !== undefined)) {
    const p = pendingBridgeCalls.get(msg.id);
    if (p) {
      pendingBridgeCalls.delete(msg.id);
      clearTimeout(p.timer);
      msg.error !== undefined ? p.reject(new Error(String(msg.error))) : p.resolve(msg.result);
    }
    return;
  }
  // 桥接发来的请求（带 id）
  if (msg && msg.id != null && msg.method) {
    try {
      const result = await handleCommand(msg.method, msg.params || {});
      send({ id: msg.id, result });
    } catch (e) {
      send({ id: msg.id, error: String((e && e.message) || e) });
    }
    return;
  }
  // 桥接推送：会话事件 → 转发侧边栏
  if (msg && msg.method === "session") {
    notifyPorts({ type: "session", event: msg.params && msg.params.event });
    return;
  }
  // 桥接推送：桌面客户端运行状态（停止按钮 / Codex 标识）
  if (msg && msg.method === "status") {
    notifyPorts({ type: "status", ...(msg.params || {}) });
    return;
  }
  // 桥接推送：模型/推理等级等引擎状态变化（双端同步）
  if (msg && msg.method === "engine") {
    notifyPorts({ type: "engine", engine: msg.params && msg.params.engine });
    return;
  }
  // 桥接推送：切换会话 → 让侧边栏清空并重载历史
  if (msg && msg.method === "sessionReset") {
    notifyPorts({ type: "reset" });
    return;
  }
  if (msg && msg.method === "reconnect") connect();
}

// ---------- 命令实现（桥接 → 扩展） ----------

function normalizeUrl(u) {
  if (!u) return "about:blank";
  if (/^(https?|file|data|about:blank|edge|chrome)/i.test(u)) return u;
  return "https://" + u;
}

const alreadyAttached = (e) => /already attached/i.test(String((e && e.message) || e));

const handlers = {
  async ping() { return { pong: true, t: Date.now() }; },

  async listTabs() {
    const tabs = await chrome.tabs.query({});
    return tabs.map((t) => ({
      tabId: t.id, index: t.index, windowId: t.windowId, active: t.active,
      title: t.title || "", url: t.url || "", favIconUrl: t.favIconUrl || "",
    }));
  },

  async newTab(p) {
    const t = await chrome.tabs.create({ url: normalizeUrl(p.url), active: p.active !== false });
    return { tabId: t.id, url: t.url || p.url, title: t.title || "" };
  },

  async activateTab(p) {
    const t = await chrome.tabs.update(p.tabId, { active: true });
    try {
      const w = await chrome.windows.get(t.windowId);
      // 最小化的窗口没有合成帧（截图会挂起），先恢复
      if (w.state === "minimized") await chrome.windows.update(t.windowId, { state: "normal", focused: true });
      else await chrome.windows.update(t.windowId, { focused: true });
    } catch {}
    return { ok: true };
  },

  async closeTab(p) {
    await chrome.tabs.remove(p.tabId);
    return { ok: true };
  },

  async navigate(p) {
    const t = await chrome.tabs.update(p.tabId, { url: normalizeUrl(p.url) });
    return { tabId: t.id, url: t.url || p.url };
  },

  async attachToTab(p) {
    try {
      await chrome.debugger.attach({ tabId: p.tabId }, "1.3");
    } catch (e) {
      if (!alreadyAttached(e)) throw e;
    }
    return { targetId: String(p.tabId), attached: true };
  },

  async detachTab(p) {
    try { await chrome.debugger.detach({ tabId: p.tabId }); } catch {}
    return { ok: true };
  },

  // CDP 直通：桥接 /tabs/{id}/cdp 的落点
  async cdpCommand(p) {
    return await chrome.debugger.sendCommand({ tabId: p.tabId }, p.method, p.params || {});
  },
};

async function handleCommand(method, params) {
  const fn = handlers[method];
  if (!fn) throw new Error("unknown method: " + method);
  return await fn(params);
}

// ---------- debugger / tabs 事件转发 ----------

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source == null || source.tabId == null) return;
  send({ method: "cdpEvent", params: { tabId: source.tabId, method, params: params || {} } });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source && source.tabId;
  send({ method: "debuggerDetached", params: { tabId, reason: reason || "" } });
});

let tabsNotifyTimer = null;
function queueTabsChanged() {
  if (tabsNotifyTimer) return;
  tabsNotifyTimer = setTimeout(() => {
    tabsNotifyTimer = null;
    send({ method: "tabsChanged", params: {} });
    pushTabsToPort(null);
  }, 400);
}

chrome.tabs.onCreated.addListener(queueTabsChanged);
chrome.tabs.onRemoved.addListener(queueTabsChanged);
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "complete" || info.url || info.title) queueTabsChanged();
});

// ---------- 保活：WS 流量 + alarm 兜底唤醒 ----------

chrome.alarms.create("dsh-ka", { periodInMinutes: 0.4 }); // ~24s
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "dsh-ka") return;
  keepalive().catch(() => {});
});

// 点击工具栏图标 → 打开侧边栏
try {
  chrome.sidePanel &&
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
} catch {}

// ---------- 启动 ----------

async function init() {
  await loadConfig();
  connect();
}

chrome.runtime.onInstalled.addListener(() => { init(); });
chrome.runtime.onStartup.addListener(() => { init(); });
init();
