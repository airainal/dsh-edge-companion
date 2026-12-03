// 侧边栏：DSH 会话镜像（查看进展 + 下达指令）+ 会话选择 / 新建 + 模型切换 + 标签页列表。
// 这里没有任何智能：只渲染桥接推来的事件、把输入送回桥接。
let port = null;
const $ = (id) => document.getElementById(id);
const pendingEl = () => $("pending");

let lastSeq = 0;
let connected = false;
let lastToolBody = null;   // 待配对结果的工具折叠块
let lastToolSummary = null;
let currentSessionId = null;
let sessionTitle = "";
let currentModel = "";
let currentProvider = "";
let currentEffort = "";
let models = [];
let running = false;
const liveStreams = new Map(); // streamId -> { textEl, thinkEl }

// ---------- 视图切换（横向滑动） ----------
$("view-chat").addEventListener("click", () => switchView("chat"));
$("view-tabs").addEventListener("click", () => switchView("tabs"));
function switchView(v) {
  const chat = v === "chat";
  $("views").classList.toggle("show-tabs", !chat);
  $("view-chat").className = "seg-btn" + (chat ? " active" : "");
  $("view-tabs").className = "seg-btn" + (chat ? "" : " active");
  closeMenus();
  if (chat) refreshSessions(false);
}

// ---------- 自定义下拉（浮层 + 动画） ----------
function closeMenus(except) {
  for (const dd of document.querySelectorAll(".dd.open")) {
    if (dd === except) continue;
    dd.classList.remove("open");
    const btn = dd.querySelector(".dd-btn");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }
}
document.addEventListener("click", (e) => {
  if (!e.target.closest(".dd")) closeMenus();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeMenus();
});
function bindDropdown(ddId, btnId) {
  const dd = $(ddId);
  const btn = $(btnId);
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = !dd.classList.contains("open");
    closeMenus(dd);
    dd.classList.toggle("open", willOpen);
    btn.setAttribute("aria-expanded", String(willOpen));
  });
}

// ---------- 连接状态 ----------
const SEND_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" /></svg>';
const STOP_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1.2" /></svg>';

function updateSendButton() {
  const b = $("btn-send");
  if (!b) return;
  b.classList.toggle("stop", running);
  b.title = running ? "停止当前会话" : "发送";
  b.setAttribute("aria-label", running ? "停止当前会话" : "发送");
  b.innerHTML = running ? STOP_ICON : SEND_ICON;
}

function setRunning(next) {
  running = !!next;
  workerRunning = running;
  if (running) lastEventAt = Date.now();
  updateSendButton();
  if (running) {
    pendingEl().textContent = "DSH 正在执行…";
    pendingEl().classList.remove("hidden");
  } else {
    pendingEl().classList.remove("running");
    if (!lastUserSeq) pendingEl().classList.add("hidden");
  }
}

let disconnectTimer = null;
let zcodeWarned = false;

function applyConnectionState(next) {
  connected = !!next;
  $("dot").classList.toggle("on", connected);
  updateBanner();
  updateDisabled();
}

function renderStatus(m) {
  const isConn = m.connected === true;
  // 桥接重连往往只有几百毫秒：先不认断线，避免横幅/输入框闪一下。
  // 恢复则立刻生效。
  if (isConn) {
    if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = null; }
    applyConnectionState(true);
  } else if (!disconnectTimer) {
    if (connected) {
      disconnectTimer = setTimeout(() => { disconnectTimer = null; applyConnectionState(false); }, 1200);
    } else {
      applyConnectionState(false);
    }
  }
  if (typeof m.running === "boolean") setRunning(m.running);
  const warnings = m.warnings || {};
  if (warnings.zcodeBridge && !zcodeWarned) {
    zcodeWarned = true;
    const d = document.createElement("div");
    d.className = "sysline warn";
    d.textContent = "⚠ 检测到 ZCode 桥接（127.0.0.1:8765）同时运行：两套扩展会抢同一标签页的调试会话，任务可能卡住。建议在 edge://extensions 停用 “ZCode Edge Bridge”。";
    $("chat").appendChild(d);
    scrollBottom();
  }
}
function updateBanner() {
  const b = $("banner");
  if (connected) { b.classList.add("hidden"); return; }
  b.classList.remove("hidden");
  b.innerHTML =
    '<div class="banner-title">⟳ 桥接未连接（正在自动重连…）</div>' +
    '<div class="banner-actions">' +
      '<a class="pill-btn" href="dshedge://start" target="_blank" rel="noopener">启动桥接</a>' +
      '<a class="pill-btn ghost" href="dshedge://open" target="_blank" rel="noopener">启动并打开 DSH</a>' +
    '</div>' +
    '<div class="banner-sub">点「启动桥接」即可（首次点击若弹出确认窗，选「打开」）。若按钮无效，双击 bridge\\start-bridge.cmd。</div>';
}
function updateDisabled() {
  const off = !connected;
  $("input").disabled = off;
  $("btn-send").disabled = off;
  $("session-btn").disabled = off;
  $("btn-new-session").disabled = off;
  $("model-btn").disabled = off || !models.length;
}

// ---------- 引擎标签 / 模型 ----------
function renderEngine(e) {
  const el = $("engine");
  if (!e) { el.classList.add("hidden"); return; }
  const host = e.host || {};
  // 客户端里切换模型/推理等级时，桥接会广播 engine（modelCurrent）。
  // 这里同步刷新选择器，避免侧边栏显示旧等级（如客户端 High、插件仍显示 Max）。
  if (host.connected && e.modelCurrent && e.modelCurrent.model && Array.isArray(models) && models.length) {
    renderModels({ models, current: e.modelCurrent });
  }
  if (host.connected) {
    el.textContent = host.codex ? "DSH · Codex" : "DSH";
    el.title = "侧边栏直接驱动 DSH 客户端里的同一会话，实时同步对话、思考与停止状态";
    el.classList.toggle("live", !!host.running);
    setRunning(!!host.running);
  } else {
    const mode = e.mode === "dsh" ? "DSH" : "队列";
    const model = (e.model || "").replace(/^deepseek-/, "");
    el.textContent = mode + (model ? " · " + model : "");
    el.title = e.mode === "dsh"
      ? "侧边栏指令会自动唤醒 DSH headless 执行（模型：" + (e.provider || "?") + "/" + (e.model || "?") + "）"
      : "队列模式：指令排队，等你当前的 DSH 会话领取";
    el.classList.toggle("live", !!e.worker && e.worker.running);
    setRunning(!!e.worker && e.worker.running);
  }
  el.classList.remove("hidden");
  if (e.session) {
    currentSessionId = e.session.sessionId || null;
    if (e.session.title) sessionTitle = e.session.title;
    const hint = e.session.sessionId
      ? "已连接 DSH 会话" + (e.session.title ? "「" + e.session.title + "」" : "")
      : "新会话（下条指令创建）";
    $("session-hint").textContent = hint;
    $("session-hint").title = e.session.sessionId || "";
    $("session-label").textContent = e.session.sessionId ? (sessionTitle || "新会话") : "＋ 新会话";
  }
  if (Array.isArray(e.models) && e.models.length) {
    renderModels({ models: e.models, current: e.modelCurrent, provider: e.provider, selected: e.model });
  }
}

function modelMatches(item) {
  return item && item.id === currentModel && (!currentProvider || !item.provider || item.provider === currentProvider);
}

function effortName(item, id) {
  if (!item || !item.reasoning || !id) return "";
  const hit = (item.reasoning.efforts || []).find((e) => e.id === id);
  return hit ? (hit.name || hit.id) : id;
}

function displayProvider(item) {
  const raw = item.providerName || item.provider || "";
  return raw === "DeepSeek Account" ? "DeepSeek 账号" : raw;
}

let pickerPage = "root";

function setPickerPage(page) {
  pickerPage = page;
  $("picker-root").classList.toggle("hidden", page !== "root");
  $("picker-models").classList.toggle("hidden", page !== "models");
  $("picker-efforts").classList.toggle("hidden", page !== "efforts");
}

function renderModels(m) {
  if (!m || !Array.isArray(m.models)) return;
  models = m.models;
  const cur = m.current;
  if (cur && cur.model) {
    currentProvider = cur.provider || "";
    currentModel = cur.model;
    currentEffort = cur.reasoningEffort || "";
  } else {
    if (m.provider) currentProvider = m.provider;
    if (m.selected) currentModel = m.selected;
  }

  const curItem = models.find(modelMatches);
  const efforts = curItem && curItem.reasoning && Array.isArray(curItem.reasoning.efforts) ? curItem.reasoning.efforts : [];
  const effective = currentEffort || (curItem && curItem.reasoning && curItem.reasoning.defaultEffort) || "";
  const effectiveName = effortName(curItem, effective);
  const modelName = curItem ? (curItem.label || curItem.id) : (currentModel || "模型");

  // trigger: model + effort, like the client composer
  $("model-label").textContent = modelName;
  $("model-btn").title = modelName + (effectiveName ? " · " + effectiveName : "");
  const effortEl = $("effort-label");
  effortEl.textContent = effectiveName;
  effortEl.classList.toggle("hidden", !effectiveName);

  // root rows
  $("pick-model-value").textContent = modelName;
  $("pick-effort-value").textContent = effectiveName || "默认";
  $("pick-effort").classList.toggle("hidden", !efforts.length);

  // grouped model list
  const groups = [];
  const byProvider = new Map();
  for (const item of models) {
    const key = item.provider || "";
    if (!byProvider.has(key)) {
      const group = { id: key, name: displayProvider(item), models: [] };
      byProvider.set(key, group);
      groups.push(group);
    }
    byProvider.get(key).models.push(item);
  }
  const groupHost = $("model-groups");
  groupHost.innerHTML = "";
  for (const group of groups) {
    if (group.name) {
      const title = document.createElement("div");
      title.className = "picker-group-title";
      title.textContent = group.name;
      groupHost.appendChild(title);
    }
    for (const item of group.models) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "picker-item" + (modelMatches(item) ? " current" : "");
      b.innerHTML = '<span class="t"></span><span class="check"></span>';
      b.querySelector(".t").textContent = item.label || item.id;
      b.title = item.description || item.label || item.id;
      b.querySelector(".check").textContent = modelMatches(item) ? "✓" : "";
      b.addEventListener("click", () => {
        closeMenus();
        currentProvider = item.provider || "";
        currentModel = item.id;
        currentEffort = (item.reasoning && item.reasoning.defaultEffort) || "";
        const msg = { type: "setModel", provider: item.provider, model: item.id };
        if (currentEffort) msg.reasoningEffort = currentEffort;
        port.postMessage(msg);
        renderModels({ models, current: { provider: currentProvider, model: currentModel, reasoningEffort: currentEffort } });
      });
      groupHost.appendChild(b);
    }
  }

  // reasoning efforts
  const effortHost = $("effort-list");
  effortHost.innerHTML = "";
  for (const effort of efforts) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "picker-item" + (effort.id === effective ? " current" : "");
    b.innerHTML = '<span class="t"></span><span class="check"></span>';
    b.querySelector(".t").textContent = effort.name || effort.id;
    b.title = effort.description || effort.name || effort.id;
    b.querySelector(".check").textContent = effort.id === effective ? "✓" : "";
    b.addEventListener("click", () => {
      closeMenus();
      currentEffort = effort.id;
      port.postMessage({
        type: "setModel",
        provider: curItem ? curItem.provider : currentProvider,
        model: curItem ? curItem.id : currentModel,
        reasoningEffort: effort.id,
      });
      renderModels({ models, current: { provider: currentProvider, model: currentModel, reasoningEffort: currentEffort } });
    });
    effortHost.appendChild(b);
  }

  updateDisabled();
}

// ---------- 会话列表 / 选择 ----------
function shortId(id) { return id && id.length > 16 ? id.slice(0, 16) + "…" : (id || ""); }

function sessionItem({ id, title, meta, current }) {
  const b = document.createElement("button");
  b.type = "button";
  b.setAttribute("role", "option");
  b.className = "dd-item" + (current ? " current" : "");
  b.innerHTML = '<span class="t"></span><span class="meta"></span><span class="check"></span>';
  b.querySelector(".t").textContent = title;
  b.querySelector(".meta").textContent = meta || "";
  b.querySelector(".check").textContent = current ? "✓" : "";
  b.addEventListener("click", () => {
    closeMenus();
    if (id) port.postMessage({ type: "selectSession", id });
    else port.postMessage({ type: "newSession" });
  });
  return b;
}

function renderSessions(m) {
  const list = (m && m.sessions) || [];
  currentSessionId = (m && m.current) || null;
  const menu = $("session-menu");
  menu.innerHTML = "";
  menu.appendChild(sessionItem({ id: "", title: "＋ 新会话", meta: "", current: !currentSessionId }));
  for (const s of list) {
    const when = s.updatedAt
      ? new Date(s.updatedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
      : "";
    menu.appendChild(sessionItem({ id: s.id, title: s.title || "新会话", meta: when, current: s.id === currentSessionId }));
  }
  const hit = list.find((s) => s.id === currentSessionId);
  sessionTitle = hit ? (hit.title || "") : "";
  $("session-label").textContent = currentSessionId ? (sessionTitle || "新会话") : "＋ 新会话";
  $("session-hint").textContent = currentSessionId
    ? "当前会话：" + (sessionTitle || "新会话")
    : "新会话（下条指令创建）";
  updateDisabled();
}

function refreshSessions(refresh) { port.postMessage({ type: "getSessions", refresh: !!refresh }); }

bindDropdown("session-dd", "session-btn");
bindDropdown("model-dd", "model-btn");

// two-level picker: root -> model list / reasoning list
$("pick-model").addEventListener("click", () => setPickerPage("models"));
$("pick-effort").addEventListener("click", () => setPickerPage("efforts"));
$("picker-back-models").addEventListener("click", () => setPickerPage("root"));
$("picker-back-efforts").addEventListener("click", () => setPickerPage("root"));
$("model-btn").addEventListener("click", () => {
  setPickerPage("root");
  port.postMessage({ type: "getModels", refresh: true });
});
$("btn-new-session").addEventListener("click", () => { closeMenus(); port.postMessage({ type: "newSession" }); });

// ---------- 会话渲染 ----------
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function mdLite(s) {
  let t = esc(s);
  t = t.replace(/```([\s\S]*?)```/g, (_, code) => "<pre><code>" + code.replace(/^\n|\n$/g, "") + "</code></pre>");
  t = t.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  t = t.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  t = t.replace(/(https?:\/\/[^\s<)"']+)/g, '<a href="$1" target="_blank">$1</a>');
  t = t.replace(/\n/g, "<br>");
  return t;
}

function nearBottom() {
  const c = $("chat");
  return c.scrollHeight - c.scrollTop - c.clientHeight < 90;
}
function scrollBottom() { $("chat").scrollTop = $("chat").scrollHeight; }

let lastUserSeq = 0;
let workerRunning = false;

// ---------- 历史分页（先加载最新一段，上拉再取更早） ----------
const HISTORY_PAGE = 30;
let historyWindow = HISTORY_PAGE;
let historyTotal = 0;
let historyHasMore = false;
let loadingOlder = false;
let lastEventAt = Date.now();

/** 用一批事件重画聊天区；preserve=true 时保持当前阅读位置（上拉加载更早）。 */
function renderHistory(events, { preserve = false } = {}) {
  const chat = $("chat");
  const prevHeight = preserve ? chat.scrollHeight : 0;
  const prevTop = preserve ? chat.scrollTop : 0;

  chat.innerHTML = "";
  lastSeq = 0;
  lastUserSeq = 0;
  workerRunning = false;
  running = false;
  liveStreams.clear();
  lastToolBody = null;
  lastToolSummary = null;
  $("pending").classList.add("hidden");

  const frag = document.createDocumentFragment();
  renderTarget = frag;
  try {
    if (!historyHasMore) {
      const cap = document.createElement("div");
      cap.className = "history-cap";
      cap.textContent = "— 会话开头 —";
      frag.appendChild(cap);
    }
    for (const ev of events || []) appendEvent(ev, { scroll: false });
  } finally {
    renderTarget = null;
  }
  chat.appendChild(frag);
  updateSendButton();
  lastEventAt = Date.now();
  if (preserve && prevHeight) chat.scrollTop = chat.scrollHeight - prevHeight + prevTop;
  else scrollBottom();
}

function requestOlderHistory() {
  const chat = $("chat");
  if (!historyHasMore || loadingOlder) return;
  if (historyTotal && historyWindow >= historyTotal) return;
  loadingOlder = true;
  historyWindow += HISTORY_PAGE;
  port.postMessage({ type: "loadEvents", tail: historyWindow, older: true });
}

function clearPendingIfAfter(seq) {
  if (lastUserSeq && seq > lastUserSeq && !workerRunning) {
    $("pending").classList.add("hidden");
    lastUserSeq = 0;
  }
}

function getLive(streamId) {
  let live = liveStreams.get(streamId);
  if (!live) {
    live = { textEl: null, bubble: null, thinkEl: null, thinkBody: null };
    liveStreams.set(streamId, live);
  }
  return live;
}

// 批量渲染历史时把事件写进离屏 fragment，避免逐条触发滚动/布局。
let renderTarget = null;
function appendEvent(ev, { scroll = true } = {}) {
  const chat = renderTarget || $("chat");
  if (renderTarget) scroll = false;
  lastEventAt = Date.now();
  const empty = chat.querySelector(".empty");
  if (empty) empty.remove();
  const stick = scroll && nearBottom();

  if (ev.kind === "user") {
    const d = document.createElement("div");
    d.className = "msg user";
    d.innerHTML = '<div class="who">我</div><div class="bubble"></div>';
    d.querySelector(".bubble").textContent = ev.text || "";
    if (Array.isArray(ev.images) && ev.images.length) {
      const row = document.createElement("div");
      row.className = "msg-images";
      for (const im of ev.images) {
        const tag = document.createElement("span");
        tag.className = "msg-image";
        const label = im.name || String(im.mediaType || "image").replace("image/", "").toUpperCase();
        const size = im.bytes ? " · " + Math.max(1, Math.round(im.bytes / 1024)) + "KB" : "";
        tag.textContent = "🖼 " + label + size;
        row.appendChild(tag);
      }
      d.appendChild(row);
    }
    chat.appendChild(d);
    lastUserSeq = ev.seq;
    $("pending").classList.remove("hidden");
  } else if (ev.kind === "assistant_delta") {
    const live = getLive(ev.streamId || "stream");
    if (!live.textEl) {
      const d = document.createElement("div");
      d.className = "msg left";
      d.innerHTML = '<div class="who">DSH</div><div class="bubble"></div>';
      live.textEl = d;
      live.bubble = d.querySelector(".bubble");
      chat.appendChild(d);
    }
    live.bubble.textContent += ev.text || "";
  } else if (ev.kind === "thinking_delta") {
    const live = getLive(ev.streamId || "stream");
    if (!live.thinkEl) {
      const d = document.createElement("details");
      d.className = "think";
      d.open = true;
      const sum = document.createElement("summary");
      sum.textContent = "💭 思考过程（实时）";
      const body = document.createElement("div");
      body.className = "think-body";
      d.appendChild(sum);
      d.appendChild(body);
      live.thinkEl = d;
      live.thinkBody = body;
      chat.appendChild(d);
    }
    live.thinkBody.textContent += ev.text || "";
  } else if (ev.kind === "assistant_final") {
    const live = liveStreams.get(ev.streamId || "stream") || { textEl: null };
    if (live.textEl) {
      live.bubble.innerHTML = mdLite(ev.text || "");
    } else {
      const d = document.createElement("div");
      d.className = "msg left";
      d.innerHTML = '<div class="who">DSH</div><div class="bubble"></div>';
      d.querySelector(".bubble").innerHTML = mdLite(ev.text || "");
      chat.appendChild(d);
    }
    if (live.thinkEl && live.thinkEl.querySelector("summary")) {
      live.thinkEl.open = false;
      live.thinkEl.querySelector("summary").textContent = "💭 思考过程";
    }
    liveStreams.delete(ev.streamId || "stream");
    lastUserSeq = 0;
    setRunning(false);
  } else if (ev.kind === "stream_end") {
    const live = liveStreams.get(ev.streamId || "stream");
    if (live) {
      if (live.thinkEl && live.thinkEl.querySelector("summary")) {
        live.thinkEl.open = false;
        live.thinkEl.querySelector("summary").textContent = "💭 思考过程";
      }
      if (live.textEl && !live.bubble.textContent) live.textEl.remove();
      liveStreams.delete(ev.streamId || "stream");
    }
  } else if (ev.kind === "assistant") {
    const d = document.createElement("div");
    d.className = "msg left";
    d.innerHTML = '<div class="who">DSH</div><div class="bubble"></div>';
    d.querySelector(".bubble").innerHTML = mdLite(ev.text || "");
    chat.appendChild(d);
    clearPendingIfAfter(ev.seq);
    setRunning(false);
  } else if (ev.kind === "activity") {
    const d = document.createElement("div");
    d.className = "activity";
    d.textContent = ev.text || "";
    chat.appendChild(d);
    clearPendingIfAfter(ev.seq);
  } else if (ev.kind === "image") {
    const d = document.createElement("div");
    d.className = "shot";
    const img = document.createElement("img");
    img.src = "data:" + (ev.mime || "image/png") + ";base64," + ev.base64;
    d.appendChild(img);
    chat.appendChild(d);
    clearPendingIfAfter(ev.seq);
  } else if (ev.kind === "thinking") {
    const d = document.createElement("details");
    d.className = "think";
    const sum = document.createElement("summary");
    sum.textContent = "💭 思考过程";
    const body = document.createElement("div");
    body.className = "think-body";
    body.textContent = ev.text || "";
    d.appendChild(sum);
    d.appendChild(body);
    chat.appendChild(d);
  } else if (ev.kind === "tool") {
    // 工具行默认收起：🔧 开启一个新的折叠块，↳ 结果并入其中
    const t = ev.text || "";
    if (t.startsWith("↳")) {
      if (lastToolBody) {
        const r = document.createElement("div");
        r.className = "tool-result";
        r.textContent = t;
        lastToolBody.appendChild(r);
        if (lastToolSummary) lastToolSummary.classList.add(t.includes("✗") ? "fail" : "done");
        lastToolBody = null; // 结果已配对
      } else {
        const d = document.createElement("div");
        d.className = "toolline";
        d.textContent = t;
        chat.appendChild(d);
      }
    } else {
      const oneLine = t.replace(/\s+/g, " ");
      const d = document.createElement("details");
      d.className = "tool";
      const sum = document.createElement("summary");
      sum.textContent = oneLine.length > 72 ? oneLine.slice(0, 72) + "…" : oneLine;
      const body = document.createElement("div");
      body.className = "tool-body";
      const pre = document.createElement("pre");
      pre.textContent = t;
      body.appendChild(pre);
      d.appendChild(sum);
      d.appendChild(body);
      chat.appendChild(d);
      lastToolBody = body;
      lastToolSummary = sum;
    }
  } else if (ev.kind === "approval") {
    chat.appendChild(buildPromptSafely(() => buildApprovalCard(ev), ev));
    port.postMessage({ type: "promptSeen", id: String(ev.id || "") });
  } else if (ev.kind === "question") {
    chat.appendChild(buildPromptSafely(() => buildQuestionCard(ev), ev));
    port.postMessage({ type: "promptSeen", id: String(ev.id || "") });
  } else if (ev.kind === "system") {
    const d = document.createElement("div");
    d.className = "sysline";
    d.textContent = ev.text || "";
    chat.appendChild(d);
    clearPendingIfAfter(ev.seq);
  }
  if (ev.seq > lastSeq) lastSeq = ev.seq;
  if (stick) scrollBottom();
}

// 单条坏数据不能把整条消息流卡死：渲染失败时退化成一行系统提示。
function buildPromptSafely(build, ev) {
  try {
    return build();
  } catch (e) {
    const d = document.createElement("div");
    d.className = "sysline warn";
    d.textContent = "⚠ 无法渲染" + (ev.kind === "approval" ? "审批" : "提问") + "卡片（" + String((e && e.message) || e) + "）；请到 DSH 客户端处理。";
    port.postMessage({ type: "promptRelease", id: String((ev && ev.id) || "") });
    return d;
  }
}

function resetChat(text) {
  const chat = $("chat");
  chat.innerHTML = "";
  const d = document.createElement("div");
  d.className = "empty";
  d.textContent = text || "正在加载会话…";
  chat.appendChild(d);
  lastSeq = 0;
  lastUserSeq = 0;
  workerRunning = false;
  running = false;
  liveStreams.clear();
  updateSendButton();
  lastToolBody = null;
  lastToolSummary = null;
  $("pending").classList.add("hidden");
  // 只取最新一页；更早的在用户上拉时按需加载，避免长会话一次灌入几百条。
  historyWindow = HISTORY_PAGE;
  historyTotal = 0;
  historyHasMore = false;
  loadingOlder = false;
  port.postMessage({ type: "loadEvents", tail: historyWindow });
}

// ---------- 审批 / 提问作答（窗口结构照客户端 ApprovalCard / QuestionComposer） ----------
function promptCardShell(id, kind) {
  const card = document.createElement("div");
  card.className = "prompt-card " + kind;
  card.dataset.promptId = String(id || "");
  return card;
}

function finishPrompt(card, status, message) {
  if (card.dataset.answered === "1") return;
  card.dataset.answered = "1";
  card.classList.add("answered");
  for (const b of card.querySelectorAll("button")) b.disabled = true;
  const el = card.querySelector(".prompt-status");
  if (el) el.textContent = status;
  port.postMessage(message);
}

function buildApprovalCard(ev) {
  const card = promptCardShell(ev.id, "approval");
  card.innerHTML =
    '<div class="prompt-strip"><span class="prompt-dot"></span>等待审批</div>' +
    '<div class="prompt-body">' +
      '<div class="prompt-headline"></div>' +
      '<p class="prompt-desc"></p>' +
    '</div>' +
    '<div class="prompt-actions">' +
      '<button type="button" class="prompt-btn" data-act="reject">拒绝</button>' +
      '<button type="button" class="prompt-btn primary" data-act="allow">允许一次</button>' +
    '</div>' +
    '<div class="prompt-status"></div>';
  const tool = String(ev.toolName || "").trim();
  const reason = String(ev.reason || "").trim();
  const headline = card.querySelector(".prompt-headline");
  headline.textContent = tool ? "工具 " + tool + " 请求越权执行" : "操作需要你的确认";
  const desc = card.querySelector(".prompt-desc");
  if (reason) desc.textContent = reason; else desc.remove();
  const act = (decision) => finishPrompt(
    card,
    decision === "allowed-once" ? "已允许（一次）" : "已拒绝",
    { type: "approvalAnswer", id: String(ev.id || ""), decision },
  );
  card.querySelector('[data-act="allow"]').addEventListener("click", () => act("allowed-once"));
  card.querySelector('[data-act="reject"]').addEventListener("click", () => act("rejected"));
  return card;
}

function showPromptError(card, text) {
  const el = card.querySelector(".prompt-error");
  if (el) el.textContent = text;
}

function buildQuestionCard(ev) {
  const card = promptCardShell(ev.id, "question");
  const questions = Array.isArray(ev.questions) ? ev.questions : [];
  card.innerHTML =
    '<div class="prompt-strip"><span class="prompt-dot"></span>等待回答</div>' +
    '<div class="prompt-body"><div class="prompt-list"></div></div>' +
    '<div class="prompt-error"></div>' +
    '<div class="prompt-actions"><button type="button" class="prompt-btn primary" data-act="submit">提交</button></div>' +
    '<div class="prompt-status"></div>';
  const list = card.querySelector(".prompt-list");
  const states = new Map();

  for (const q of questions) {
    const state = { selected: new Set(), custom: "", intent: "" };
    states.set(String(q.id || ""), state);
    const block = document.createElement("div");
    block.className = "prompt-q";
    const head = document.createElement("div");
    head.className = "prompt-q-head";
    head.textContent = q.header ? q.header + " · " + q.question : q.question;
    block.appendChild(head);
    if (q.detail) {
      const d = document.createElement("p");
      d.className = "prompt-desc";
      d.textContent = q.detail;
      block.appendChild(d);
    }
    const intent = q.intent && q.intent.kind === "approval" ? q.intent : null;
    if (intent) {
      const row = document.createElement("div");
      row.className = "prompt-options";
      const mk = (label, value, primary) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "prompt-opt" + (primary ? " selected" : "");
        b.textContent = label;
        b.addEventListener("click", () => {
          state.intent = value;
          for (const s of row.querySelectorAll(".prompt-opt")) s.classList.remove("selected");
          b.classList.add("selected");
        });
        row.appendChild(b);
      };
      mk(intent.rejectLabel || intent.reject || "拒绝", "reject", false);
      mk(intent.approveLabel || intent.approve || "允许", "approve", false);
      block.appendChild(row);
      if (intent.question) {
        const q2 = document.createElement("p");
        q2.className = "prompt-desc";
        q2.textContent = intent.question;
        block.insertBefore(q2, row);
      }
    } else if (Array.isArray(q.options) && q.options.length) {
      const row = document.createElement("div");
      row.className = "prompt-options";
      for (const o of q.options) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "prompt-opt";
        b.textContent = o.label;
        if (o.description) b.title = o.description;
        b.addEventListener("click", () => {
          if (q.multiSelect === true) {
            if (state.selected.has(o.label)) { state.selected.delete(o.label); b.classList.remove("selected"); }
            else { state.selected.add(o.label); b.classList.add("selected"); }
          } else {
            state.selected = new Set([o.label]);
            for (const s of row.querySelectorAll(".prompt-opt")) s.classList.remove("selected");
            b.classList.add("selected");
          }
        });
        row.appendChild(b);
      }
      block.appendChild(row);
    }
    const input = document.createElement("input");
    input.type = "text";
    input.className = "prompt-custom";
    input.placeholder = "输入你的答案";
    input.addEventListener("input", () => { state.custom = input.value; });
    block.appendChild(input);
    list.appendChild(block);
  }

  card.querySelector('[data-act="submit"]').addEventListener("click", () => {
    const out = [];
    for (const q of questions) {
      const id = String(q.id || "");
      const s = states.get(id) || { selected: new Set(), custom: "", intent: "" };
      const custom = String(s.custom || "").trim();
      if (q.intent && q.intent.kind === "approval") {
        if (!s.intent) { showPromptError(card, "请选择允许或拒绝。"); return; }
        const label = s.intent === "approve"
          ? String(q.intent.approve || "approve")
          : String(q.intent.reject || "reject");
        out.push({ id, selected: [label] });
        continue;
      }
      if (s.selected.size === 0 && !custom) { showPromptError(card, "请选择一个选项或填写自定义答案。"); return; }
      const item = {
        id,
        selected: q.multiSelect === true ? [...s.selected] : (custom ? [] : [...s.selected]),
      };
      if (custom) item.custom = custom;
      out.push(item);
    }
    finishPrompt(card, "已发送", { type: "questionAnswer", id: String(ev.id || ""), answer: { answers: out } });
  });
  return card;
}

function applyPromptAck(m) {
  const card = document.querySelector('.prompt-card[data-prompt-id="' + String(m.id || "").replace(/"/g, "") + '"]');
  if (!card) return;
  const status = card.querySelector(".prompt-status");
  if (m.ok) {
    card.classList.add("answered");
    card.dataset.answered = "1";
    for (const b of card.querySelectorAll("button")) b.disabled = true;
    return;
  }
  card.dataset.answered = "0";
  card.classList.remove("answered");
  for (const b of card.querySelectorAll("button")) b.disabled = false;
  if (status) status.textContent = "提交失败：" + (m.error || "未知错误");
}

// ---------- 端口消息 ----------
function handlePortMessage(m) {
  if (!m || typeof m !== "object") return;
  if (m.type === "promptAck") { applyPromptAck(m); return; }
  if (m.type === "status") renderStatus(m);
  if (m.type === "engine") renderEngine(m.engine);
  if (m.type === "sessions") renderSessions(m);
  if (m.type === "sessionsError") { $("session-hint").textContent = "会话列表加载失败：" + (m.error || ""); }
  if (m.type === "models") renderModels(m);
  if (m.type === "reset") resetChat("正在切换会话…");
  if (m.type === "tabs") renderTabs(m.tabs);
  if (m.type === "session" && m.event) {
    const ev = m.event;
    appendEvent(ev);
    if (ev.kind === "system" && /^⚡/.test(ev.text || "")) {
      workerRunning = true;
      pendingEl().textContent = "⚙ DSH 正在后台执行…（无界面，进展看上方事件流）";
      pendingEl().classList.remove("hidden");
    } else if (ev.kind === "assistant") {
      workerRunning = false;
      lastUserSeq = 0;
      pendingEl().classList.add("hidden");
    } else if (ev.kind === "system" && /^(⚠|⏱)/.test(ev.text || "")) {
      workerRunning = false;
      lastUserSeq = 0;
      pendingEl().classList.add("hidden");
    }
  }
  if (m.type === "events") {
    const rawList = Array.isArray(m.events) ? m.events : [];
    const serverTotal = Number(m.total || 0);
    const win = Math.max(1, Number(m.tail) || (m.older ? historyWindow : HISTORY_PAGE));
    let list = rawList;
    let hasMore;
    if (serverTotal > 0) {
      historyTotal = serverTotal;
      hasMore = m.hasMore === true;
    } else {
      // 旧版桥接不认识 tail：它会把全部事件发回来，这里自己裁到窗口，
      // 保证升级顺序（先换扩展、后重启桥）也不会一次性渲染几百条。
      historyTotal = rawList.length;
      if (rawList.length > win) list = rawList.slice(-win);
      hasMore = rawList.length > win;
    }
    historyWindow = win;
    historyHasMore = hasMore;
    if (m.older) loadingOlder = false;
    if (m.older) {
      renderHistory(list, { preserve: true });
    } else if (list.length) {
      renderHistory(list, { preserve: false });
    } else {
      const e0 = $("chat").querySelector(".empty");
      if (e0) e0.textContent = "已连上 DSH 会话通道。下第一条指令试试（例如：打开 example.com 告诉我标题）";
    }
  }
  if (m.type === "eventsError") {
    const chat = $("chat");
    if (!chat.children.length) {
      chat.innerHTML = '<div class="empty">无法加载会话历史：' + esc(m.error || "") + "</div>";
    }
  }
  if (m.type === "sayError") {
    const d = document.createElement("div");
    d.className = "sysline";
    d.textContent = "发送失败：" + (m.error || "");
    $("chat").appendChild(d);
    $("pending").classList.add("hidden");
    // 失败后必须恢复成"发送"按钮，否则箭头一直停在方块（停止态），看起来像发不出去。
    setRunning(false);
    scrollBottom();
  }
  if (m.type === "sayOk") port.postMessage({ type: "getEngine" });
}

// ---------- 图片附件（逻辑对齐客户端 composer：粘贴 / 拖入 / 缩略图 / ✕ 移除） ----------
const MAX_ATTACH = 8;
// 桥接单帧/总量上限（base64 ≈ 6MB）。大截图直接发会被拒，所以这里统一压缩后再发。
const MAX_ATTACH_BYTES = 20 * 1024 * 1024;   // 原图允许大一些，交给下面的压缩处理
const MAX_IMAGE_BASE64 = 1.5 * 1024 * 1024;  // 压缩后单张目标
const MAX_TOTAL_BASE64 = 5 * 1024 * 1024;    // 压缩后总量目标
const MAX_EDGE_PX = 1568;
const ATTACH_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
let attachments = [];
let attachSeq = 0;

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("图片解码失败"));
    img.src = src;
  });
}

/**
 * 发送前压缩：大截图缩到最长边 1568px 并转 JPEG（质量逐步下调到 0.5），
 * 保证 base64 体积落在桥接上限内。GIF（可能动图）保持原样，超限则提示。
 * @returns {Promise<{mediaType:string,data:string,bytes:number}|null>}
 */
async function compressImage(file) {
  if (file.type === "image/gif") {
    const dataUrl = await readFileAsDataUrl(file);
    const m = /^data:([^;]+);base64,([\s\S]*)$/.exec(dataUrl);
    if (!m) return null;
    if (m[2].length > MAX_IMAGE_BASE64) return { tooLarge: true };
    return { mediaType: m[1].toLowerCase(), data: m[2], bytes: file.size };
  }
  const dataUrl = await readFileAsDataUrl(file);
  const img = await loadImageElement(dataUrl);
  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;
  if (!width || !height) return null;
  const scale = Math.min(1, MAX_EDGE_PX / Math.max(width, height));
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, width, height);
  // 带透明通道的 PNG 转 JPEG 会发黑，先铺白底。
  const useJpeg = true;
  if (useJpeg) {
    const flat = document.createElement("canvas");
    flat.width = width;
    flat.height = height;
    const fctx = flat.getContext("2d");
    if (!fctx) return null;
    fctx.fillStyle = "#ffffff";
    fctx.fillRect(0, 0, width, height);
    fctx.drawImage(canvas, 0, 0);
    for (let q = 0.86; q >= 0.5; q -= 0.08) {
      const out = flat.toDataURL("image/jpeg", q);
      const m = /^data:([^;]+);base64,([\s\S]*)$/.exec(out);
      if (m && m[2].length <= MAX_IMAGE_BASE64) return { mediaType: "image/jpeg", data: m[2], bytes: out.length };
    }
    const last = flat.toDataURL("image/jpeg", 0.5);
    const lm = /^data:([^;]+);base64,([\s\S]*)$/.exec(last);
    return lm ? { mediaType: "image/jpeg", data: lm[2], bytes: last.length } : null;
  }
  return null;
}

function attachNotice(text) {
  const d = document.createElement("div");
  d.className = "sysline";
  d.textContent = text;
  $("chat").appendChild(d);
  scrollBottom();
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("读取失败"));
    reader.readAsDataURL(file);
  });
}

async function addImageFiles(fileList) {
  const files = [...(fileList || [])].filter((f) => f && ATTACH_TYPES.has(f.type));
  if (!files.length) return;
  for (const file of files) {
    if (attachments.length >= MAX_ATTACH) { attachNotice("⚠ 最多附 " + MAX_ATTACH + " 张图片"); break; }
    if (file.size > MAX_ATTACH_BYTES) {
      attachNotice("⚠ 已跳过「" + (file.name || "图片") + "」：超过 20MB");
      continue;
    }
    try {
      const packed = await compressImage(file);
      if (!packed) { attachNotice("⚠ 无法处理「" + (file.name || "图片") + "」"); continue; }
      if (packed.tooLarge) { attachNotice("⚠ 已跳过「" + (file.name || "图片") + "」：动图过大"); continue; }
      const total = attachments.reduce((sum, a) => sum + a.data.length, 0) + packed.data.length;
      if (total > MAX_TOTAL_BASE64) { attachNotice("⚠ 图片总量过大，请先发送部分图片"); continue; }
      attachments.push({
        id: "a" + (++attachSeq),
        name: file.name || "粘贴的图片",
        mediaType: packed.mediaType,
        data: packed.data,
        bytes: packed.bytes,
        preview: "data:" + packed.mediaType + ";base64," + packed.data,
      });
    } catch {
      attachNotice("⚠ 无法处理「" + (file.name || "图片") + "」");
    }
  }
  renderAttachTray();
}

function renderAttachTray() {
  const tray = $("attach-tray");
  tray.innerHTML = "";
  if (!attachments.length) { tray.classList.add("hidden"); return; }
  tray.classList.remove("hidden");
  for (const item of attachments) {
    const chip = document.createElement("div");
    chip.className = "attach-chip";
    chip.title = item.name + " · " + Math.max(1, Math.round(item.bytes / 1024)) + "KB";
    const img = document.createElement("img");
    img.src = item.preview;
    img.alt = item.name;
    const x = document.createElement("button");
    x.type = "button";
    x.className = "attach-x";
    x.setAttribute("aria-label", "移除图片");
    x.title = "移除";
    x.textContent = "✕";
    x.addEventListener("click", () => {
      attachments = attachments.filter((a) => a.id !== item.id);
      renderAttachTray();
    });
    chip.appendChild(img);
    chip.appendChild(x);
    tray.appendChild(chip);
  }
}

// ---------- 发送 ----------
function autoGrow() {
  const t = $("input");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, 120) + "px";
}

function send(text) {
  const t = $("input");
  const value = (text != null ? text : t.value).trim();
  const images = text == null ? attachments : [];
  if (!value && !images.length) return;
  if (!connected) return;
  if (text == null) {
    t.value = "";
    autoGrow();
    attachments = [];
    renderAttachTray();
  }
  setRunning(true);
  const pendingBox = pendingEl();
  pendingBox.textContent = images.length ? "正在发送（含 " + images.length + " 张图片）…" : "正在发送…";
  pendingBox.classList.remove("hidden");
  try {
    port.postMessage({
      type: "say",
      text: value,
      images: images.map((a) => ({ mediaType: a.mediaType, data: a.data, name: a.name })),
    });
  } catch (e) {
    setRunning(false);
    const d = document.createElement("div");
    d.className = "sysline";
    d.textContent = "发送失败：" + String((e && e.message) || e) + "（请关掉侧边栏重开）";
    $("chat").appendChild(d);
    scrollBottom();
  }
}

function stopSession() {
  if (!running) return;
  port.postMessage({ type: "stop" });
  pendingEl().textContent = "正在停止…";
  pendingEl().classList.remove("hidden");
}

$("btn-send").addEventListener("click", () => {
  if (running) stopSession();
  else send();
});
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (running) stopSession(); else send(); }
});
$("input").addEventListener("input", autoGrow);

// 粘贴图片：与客户端一致，图片进托盘，不把二进制塞进 textarea
$("input").addEventListener("paste", (e) => {
  const files = [...((e.clipboardData && e.clipboardData.files) || [])].filter((f) => f.type && f.type.indexOf("image/") === 0);
  if (!files.length) return;
  e.preventDefault();
  void addImageFiles(files);
});

// 拖入图片：覆盖整个 composer 区域
(() => {
  const composer = document.querySelector(".composer");
  if (!composer) return;
  const hasFiles = (e) => {
    const types = e.dataTransfer && e.dataTransfer.types;
    return types ? [...types].indexOf("Files") >= 0 : false;
  };
  composer.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    composer.classList.add("drag-over");
  });
  composer.addEventListener("dragleave", (e) => {
    if (composer.contains(e.relatedTarget)) return;
    composer.classList.remove("drag-over");
  });
  composer.addEventListener("drop", (e) => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    e.preventDefault();
    composer.classList.remove("drag-over");
    void addImageFiles(files);
  });
})();

// ---------- 历史分页触发器 / 卡住自愈 ----------
$("chat").addEventListener("scroll", () => {
  const c = $("chat");
  if (c.scrollTop > 60) return;
  requestOlderHistory();
});

// 长时间没有任何事件但界面仍显示"正在执行"时，向宿主核对一次真实状态，
// 避免侧边栏停在过期状态（例如 turn/end 帧在断线期间丢失）。
setInterval(() => {
  if (!running) return;
  const idle = Date.now() - lastEventAt;
  if (idle < 60000) return;
  port.postMessage({ type: "getEngine" });
  if (idle > 5 * 60000) {
    pendingEl().textContent = "⚠ 超过 5 分钟没有进展：可点停止按钮，或关掉侧边栏重开";
    pendingEl().classList.remove("hidden");
  }
}, 20000);

// ---------- 标签页 ----------
function renderTabs(tabs) {
  const ul = $("tab-list");
  ul.innerHTML = "";
  if (!tabs || !tabs.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "没有打开的标签页";
    ul.appendChild(li);
    return;
  }
  for (const t of tabs) {
    const li = document.createElement("li");
    if (t.active) li.classList.add("active");
    const title = document.createElement("span");
    title.className = "t-title";
    title.textContent = t.title || t.url || "(无标题)";
    const url = document.createElement("span");
    url.className = "t-url";
    url.textContent = t.url || "";
    li.appendChild(title);
    li.appendChild(url);
    li.addEventListener("click", () => port.postMessage({ type: "activate", tabId: t.tabId }));
    ul.appendChild(li);
  }
}

$("btn-refresh").addEventListener("click", () => {
  port.postMessage({ type: "getTabs" });
  port.postMessage({ type: "getEngine" });
  refreshSessions(true);
});
$("btn-settings").addEventListener("click", () => chrome.runtime.openOptionsPage());

// ---------- 初始化 / 断线重连 ----------
function bootstrap() {
  resetChat("正在连接 DSH 会话…");
  port.postMessage({ type: "getTabs" });
  port.postMessage({ type: "getEngine" });
  port.postMessage({ type: "getModels" });
  refreshSessions(false);
  setTimeout(() => {
    if (!connected) updateBanner();
  }, 1200);
}

function connectPort() {
  let p;
  try {
    p = chrome.runtime.connect({ name: "sidepanel" });
  } catch {
    setTimeout(() => { port = connectPort(); if (port) bootstrap(); }, 800);
    return null;
  }
  p.onMessage.addListener(handlePortMessage);
  p.onDisconnect.addListener(() => {
    if (port !== p) return;
    connected = false;
    updateBanner();
    updateDisabled();
    setTimeout(() => {
      if (port !== p) return;
      port = connectPort();
      if (port) bootstrap();
    }, 600);
  });
  return p;
}

port = connectPort();
if (port) bootstrap();
