const html = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>tgseek 管理后台</title>
  <link rel="stylesheet" href="/app.css">
  <script src="/app.js" defer></script>
</head>
<body>
  <div id="notice" role="status" aria-live="polite"></div>
  <main id="login" class="login" hidden>
    <form id="login-form" class="panel">
      <span class="wordmark">tgseek</span>
      <h1>登录管理后台</h1>
      <label>登录凭据<input name="credential" type="password" autocomplete="current-password" required></label>
      <button class="primary">登录</button>
      <p id="login-error" role="alert" hidden></p>
    </form>
  </main>
  <div id="console" class="layout" hidden>
    <aside>
      <header class="brand"><span class="wordmark">tgseek</span> 管理后台</header>
      <nav id="nav" aria-label="管理页面"></nav>
      <button id="logout" class="logout">退出登录</button>
    </aside>
    <main id="page" class="page" tabindex="-1"></main>
  </div>
</body>
</html>`;

const css = String.raw`
:root {
  color-scheme: light dark;
  --bg: #f3f5f7; --surface: #fff; --soft: #eef3f4; --text: #172329;
  --muted: #52636b; --line: #d7e0e4; --accent: #126656; --accent-text: #fff;
  --danger: #a43740;
  font: 15px/1.55 system-ui, "Microsoft YaHei UI", "PingFang SC", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141a1d; --surface: #1b2428; --soft: #27343a; --text: #e7eff0;
    --muted: #afc1c7; --line: #3a4a50; --accent: #89d9c6; --accent-text: #122826;
    --danger: #ff9aa3;
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--text); }
button, input, textarea, select { font: inherit; }
button, input, textarea, select {
  border: 1px solid var(--line); border-radius: .55rem; background: var(--surface); color: var(--text); padding: .55rem .75rem;
}
button { cursor: pointer; }
button:hover { background: var(--soft); }
button:disabled { cursor: wait; opacity: .6; }
button.primary { background: var(--accent); color: var(--accent-text); border-color: var(--accent); font-weight: 650; }
button.danger { color: var(--danger); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
h1, h2, p { margin: 0; }
h1 { font-size: clamp(1.6rem, 4vw, 2.25rem); line-height: 1.2; letter-spacing: -.03em; }
h2 { font-size: 1.12rem; }
label { display: grid; gap: .3rem; color: var(--muted); min-width: 0; }
label.check { display: flex; align-items: center; gap: .5rem; }
input, select, textarea { width: 100%; min-width: 0; }
input[type=checkbox] { width: auto; }
textarea { resize: vertical; min-height: 6rem; }
.layout { display: grid; grid-template-columns: 14rem minmax(0, 1fr); min-height: 100dvh; }
aside {
  position: sticky; top: 0; align-self: start; min-height: 100dvh;
  background: var(--surface); border-right: 1px solid var(--line); padding: 1.5rem 1rem;
  display: grid; grid-template-rows: auto auto 1fr; gap: 1.5rem;
}
.brand { padding: .25rem .5rem; color: var(--muted); }
.wordmark { font-size: 1.2rem; font-weight: 800; letter-spacing: -.04em; color: var(--accent); }
nav { display: grid; gap: .35rem; }
nav a { color: var(--muted); text-decoration: none; padding: .55rem .75rem; border-radius: .5rem; }
nav a:hover, nav a[aria-current] { background: var(--soft); color: var(--accent); }
nav a[aria-current] { font-weight: 700; }
.logout { align-self: end; justify-self: start; }
.page { padding: clamp(1rem, 4vw, 3rem); width: 100%; max-width: 88rem; margin-inline: auto; }
.page > * + *, .panel > * + *, details > * + * { margin-top: .9rem; }
.panel {
  padding: clamp(.85rem, 2vw, 1.35rem); background: var(--surface);
  border: 1px solid var(--line); border-radius: .85rem; min-width: 0;
}
.muted { color: var(--muted); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: .8rem; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: .8rem; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.metric { display: grid; gap: .15rem; }
.metric strong { font-size: 1.4rem; font-variant-numeric: tabular-nums; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; font-variant-numeric: tabular-nums; }
th, td { padding: .6rem .65rem; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
th { color: var(--muted); font-size: .88rem; font-weight: 650; }
tbody tr:last-child td { border-bottom: 0; }
details { padding: .7rem 0; border-bottom: 1px solid var(--line); }
details:last-child { border-bottom: 0; }
summary { cursor: pointer; font-weight: 650; overflow-wrap: anywhere; }
pre { background: var(--soft); border-radius: .55rem; padding: .8rem; max-height: 25rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.login { min-height: 100dvh; display: grid; align-items: center; justify-items: center; padding: 1rem; }
.login .panel { width: min(100%, 25rem); padding: 1.6rem; }
.login button { width: 100%; }
#notice { position: fixed; z-index: 1; bottom: 1rem; right: 1rem; max-width: min(28rem, calc(100% - 2rem)); }
#notice:not(:empty) { border: 1px solid var(--line); background: var(--surface); border-radius: .65rem; padding: .75rem 1rem; box-shadow: 0 .35rem 1.5rem #0002; }
#login-error { color: var(--danger); }
@media (max-width: 760px) {
  .layout { grid-template-columns: 1fr; }
  aside { position: static; min-height: auto; border-right: 0; border-bottom: 1px solid var(--line); grid-template: auto auto / 1fr auto; gap: .6rem; padding: .65rem; }
  nav { grid-area: 2 / 1 / 3 / 3; display: flex; overflow-x: auto; white-space: nowrap; }
  .logout { grid-area: 1 / 2; justify-self: end; align-self: center; }
}
`;

const script = String.raw`
"use strict";

const $ = (id) => document.getElementById(id);
let csrf = "";
let renderId = 0;
let noticeTimer;
let scope = "global";
let memoryOffset = 0;
let activePage = "";
const number = new Intl.NumberFormat("zh-CN");
const fmt = (value) => number.format(value);
const time = (value) => value ? new Date(value).toLocaleString("zh-CN") : "—";
const mib = (bytes) => (bytes / 1048576).toFixed(1) + " MiB";
const yesNo = (value) => value ? "开启" : "关闭";
const path = encodeURIComponent;
const categories = { fact: "事实", preference: "偏好", rule: "规则", event: "事件" };
const powers = { chat: "聊天", mod: "群组管理", acl: "分配权限", task: "管理任务" };
const roles = { everyone: "所有人", tg_admin: "群管理员" };
const slotNames = { chat: "聊天", guard: "入群验证", digest: "摘要", planner: "计划" };
const runStatus = { success: "完成", failed: "失败", skipped: "跳过" };

function el(tag, content, className) {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = String(content);
  if (className) node.className = className;
  return node;
}
function toast(text) {
  clearTimeout(noticeTimer);
  $("notice").textContent = text;
  noticeTimer = setTimeout(() => { $("notice").textContent = ""; }, 4800);
}
function loginScreen() {
  ++renderId;
  csrf = "";
  $("console").hidden = true;
  $("page").replaceChildren();
  $("login").hidden = false;
  $("login-form").elements.credential.focus();
}
async function api(url, method = "GET", body) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && csrf) headers["x-csrf-token"] = csrf;
  const response = await fetch("/api/" + url, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && url !== "auth/login") loginScreen();
    const wait = data.retryAfterSec ? " 请在 " + data.retryAfterSec + " 秒后重试。" : "";
    throw new Error((data.error || "请求失败。") + wait);
  }
  return data;
}
function errorText(err) {
  return err instanceof TypeError ? "连接中断，请稍后重试。" : err.message;
}
function action(label, work, className) {
  const button = el("button", label, className);
  button.type = "button";
  button.onclick = async () => {
    button.disabled = true;
    try { await work(); } catch (err) { toast(errorText(err)); }
    finally { button.disabled = false; }
  };
  return button;
}
function row(...items) {
  const box = el("div", undefined, "actions");
  box.append(...items);
  return box;
}
function panel(parent, title) {
  const box = el("section", undefined, "panel");
  if (title) box.append(el("h2", title));
  parent.append(box);
  return box;
}
function details(parent, title) {
  const box = el("details");
  box.append(el("summary", title));
  parent.append(box);
  return box;
}
function pretty(value) {
  return el("pre", typeof value === "string" ? value : JSON.stringify(value, null, 2));
}
function table(parent, headers, rows, empty = "暂无记录。") {
  if (!rows.length) { parent.append(el("p", empty, "muted")); return; }
  const wrap = el("div", undefined, "scroll");
  const grid = el("table");
  const heading = grid.createTHead().insertRow();
  for (const text of headers) {
    const th = el("th", text);
    th.scope = "col";
    heading.append(th);
  }
  const body = grid.createTBody();
  for (const values of rows) {
    const tr = body.insertRow();
    for (const value of values) {
      const td = tr.insertCell();
      if (value instanceof Node) td.append(value);
      else td.textContent = value ?? "—";
    }
  }
  wrap.append(grid);
  parent.append(wrap);
}
function optionList(values) { return Object.entries(values); }
function form(parent, fields, buttonLabel, save) {
  const root = el("form");
  const inputs = el("div", undefined, "fields");
  for (const field of fields) {
    const [key, title, type, value, options] = field;
    const label = el("label", title, type === "checkbox" ? "check" : undefined);
    const input = el(type === "select" ? "select" : type === "textarea" ? "textarea" : "input");
    input.name = key;
    if (type === "select") {
      for (const [id, text] of options) {
        const item = el("option", text);
        item.value = id;
        input.append(item);
      }
    } else if (type !== "textarea") input.type = type;
    if (type === "checkbox") input.checked = Boolean(value);
    else input.value = value ?? "";
    if (["headers", "extraHeaders", "apiKey", "value"].includes(key)) input.autocomplete = "off";
    if (type === "number") input.step = "any";
    label.append(input);
    inputs.append(label);
  }
  const submit = el("button", buttonLabel, "primary");
  root.append(inputs, row(submit));
  root.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    const data = {};
    for (const [key, , type] of fields) {
      const field = root.elements.namedItem(key);
      data[key] = type === "checkbox" ? field.checked : type === "number" ? field.valueAsNumber : field.value;
    }
    try { await save(data); } catch (err) { toast(errorText(err)); }
    finally { submit.disabled = false; }
  };
  root.className = "form panel";
  parent.append(root);
  return root;
}
async function save(url, method, body, message = "已保存。") {
  await api(url, method, body);
  toast(message);
  await render();
}
function parseDate(text) {
  if (!text) return null;
  const value = Date.parse(text);
  if (!Number.isFinite(value)) throw new Error("请输入有效的日期和时间。");
  return value;
}
function localInputTime(value) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(value - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

async function overview(parent) {
  const data = await api("overview");
  const cards = el("div", undefined, "grid");
  const minutes = Math.floor(data.uptimeSec / 60);
  const polling = data.polling === null ? "未知" : data.polling ? "运行中" : "已停止";
  for (const [label, value] of [
    ["Telegram 消息接收", polling], ["运行时长", Math.floor(minutes / 60) + " 小时 " + minutes % 60 + " 分"],
    ["内存占用", mib(data.memory.rss)], ["当前版本", [data.version, data.revision].filter(Boolean).join(" · ")],
  ]) {
    const card = el("div", undefined, "panel metric");
    card.append(el("span", label, "muted"), el("strong", value));
    cards.append(card);
  }
  parent.append(cards);
  const activity = panel(parent, "运行记录");
  activity.append(el("p", "最近心跳 " + time(data.heartbeatAt) + " · 程序堆内存 " + mib(data.memory.heapUsed)));
  const names = { chats: "会话", messages: "消息", memories: "记忆", jobs: "任务", providers: "模型供应商" };
  activity.append(el("p", Object.entries(data.counts).map(([key, count]) => names[key] + " " + fmt(count)).join(" · "), "muted"));
  const usage = panel(parent, "模型用量");
  const periods = [["近 24 小时", data.usage24h], ["近 7 天", data.usage7d], ["近 30 天", data.usage30d]];
  table(usage, ["时段", "调用", "失败", "输入词元", "输出词元"],
    periods.map(([label, entry]) => [label, fmt(entry.calls), fmt(entry.failures), fmt(entry.inputTokens), fmt(entry.outputTokens)]));
  for (const [label, entry] of periods) {
    table(details(usage, label + " · 按模型"), ["供应商", "模型", "调用", "失败", "词元"],
      entry.byModel.map((model) => [model.providerId, model.modelId, fmt(model.calls), fmt(model.failures), fmt(model.inputTokens + model.outputTokens)]));
  }
  table(details(usage, "近 30 天每日明细（UTC）"), ["日期", "调用", "词元", "平均耗时"],
    data.usageTrend.map((entry) => [entry.date, fmt(entry.calls), fmt(entry.tokens), fmt(entry.latencyMs) + " 毫秒"]));
  const fallback = panel(parent, "备用模型");
  const backup = data.fallback;
  const modes = { auto: "自动选择", manual: "手动指定", off: "关闭" };
  fallback.append(el("p", backup ? modes[backup.mode] + " · " + backup.note : "备用模型服务尚未启用。"));
  table(fallback, ["供应商", "模型"], (backup?.backups || []).map((item) => [item.providerId, item.modelId]), "暂无备用模型。");
  table(details(fallback, "暂缓调用的模型"), ["模型", "恢复时间"],
    data.cooldowns.map((item) => [item.target, time(item.until)]), "没有处于等待期的模型。");
}

async function plugins(parent) {
  const data = await api("plugins");
  const box = panel(parent, "已安装");
  if (!data.plugins.length) box.append(el("p", "暂无可管理的插件。", "muted"));
  const titles = { "playbooks-builtin": "内置任务模板", "channel-telegram": "Telegram 消息接收", "web-admin": "管理后台" };
  for (const plugin of data.plugins) {
    const item = details(box, titles[plugin.id] || plugin.name);
    const status = plugin.active ? "运行中" : plugin.enabled ? "等待启动" : "已关闭";
    item.append(el("p", [status, plugin.error].filter(Boolean).join(" · "), "muted"));
    item.append(action(plugin.enabled ? "关闭" : "开启", async () => {
      const self = plugin.id === "web-admin" && plugin.enabled;
      if (self && !window.confirm("关闭管理后台后，此页面将断开。确定关闭？")) return;
      const data = { enabled: !plugin.enabled, ...(self ? { confirmSelfDisable: true } : {}) };
      await api("plugins/" + path(plugin.id) + "/toggle", "POST", data);
      if (self) { loginScreen(); toast("管理后台已关闭。"); } else { toast("已更新。"); await render(); }
    }, plugin.enabled ? "danger" : undefined));
    if (plugin.id === "web-admin") continue;
    const endpoint = "plugins/" + path(plugin.id) + "/config";
    if (plugin.id === "channel-telegram") {
      form(item, [
        ["polling", "接收 Telegram 消息", "checkbox", plugin.config?.polling],
        ["runner", "定期检查与清理", "checkbox", plugin.config?.runner],
      ], "保存并重启", (config) => save(endpoint, "PUT", { config }));
      continue;
    }
    if (plugin.id === "playbooks-builtin") {
      form(item, [["disabled", "停用的模板编号（每行一个）", "textarea", plugin.config?.disabled.join("\n")]],
        "保存并重启", ({ disabled }) => save(endpoint, "PUT", {
          config: { disabled: disabled.split(/\r?\n/).map((id) => id.trim()).filter(Boolean) },
        }));
      continue;
    }
    item.append(el("p", "编辑框中的内容会替换现有设置。", "muted"));
    form(item, [["config", "配置（JSON）", "textarea", "{}"]], "保存并重启", async ({ config }) => {
      let value;
      try { value = JSON.parse(config); } catch { throw new Error("配置格式有误，请检查 JSON。"); }
      await save(endpoint, "PUT", { config: value });
    });
  }
}

async function models(parent) {
  const [{ providers, slots }, { presets }] = await Promise.all([api("providers"), api("presets")]);
  const box = panel(parent, "模型供应商");
  const protocols = [["openai", "OpenAI 聊天"], ["openai-responses", "OpenAI Responses"], ["anthropic", "Anthropic"], ["gemini", "Google Gemini"]];
  function providerForm(target, provider = {}) {
    return form(target, [
      ["id", "供应商名称", "text", provider.id],
      ["protocol", "接口类型", "select", provider.protocol || "openai", protocols],
      ["baseUrl", "服务地址", "url", provider.baseUrl],
      ["apiKey", provider.id ? "新密钥（留空保留现有密钥）" : "密钥", "password", ""],
      ["enabled", "启用", "checkbox", provider.enabled ?? true],
    ], "保存供应商", (data) => save("providers", "POST", { ...data, apiKey: data.apiKey || undefined }));
  }
  const add = details(box, "添加供应商");
  const picker = el("select");
  picker.append(el("option", "手动填写"));
  picker.firstChild.value = "";
  for (const preset of presets) {
    const option = el("option", preset.name);
    option.value = preset.id;
    picker.append(option);
  }
  const label = el("label", "使用预设");
  label.append(picker);
  add.append(label);
  const create = providerForm(add);
  picker.onchange = () => {
    const preset = presets.find((entry) => entry.id === picker.value);
    if (!preset) { create.reset(); return; }
    create.elements.id.value = preset.id;
    create.elements.protocol.value = preset.protocol;
    create.elements.baseUrl.value = preset.baseUrl;
    create.elements.apiKey.value = preset.requiresApiKey ? "" : preset.id;
  };
  for (const provider of providers) {
    const item = details(box, provider.id + " · " + yesNo(provider.enabled));
    item.append(el("p", "已保存密钥 " + provider.apiKey, "muted"));
    const edit = providerForm(item, provider);
    edit.elements.id.readOnly = true;
    const assigned = slots.find((slot) => slot.providerId === provider.id);
    const result = el("p", "", "muted");
    form(item, [["modelId", "要测试的模型", "text", assigned?.modelId]], "测试连接", async (body) => {
      const report = await api("providers/" + path(provider.id) + "/test", "POST", body);
      const labels = { basic_inference: "生成回复", tool_calling: "调用工具" };
      result.textContent = (report.ok ? "测试通过。" : "测试失败。") + " " + report.steps.map((step) =>
        (labels[step.name] || step.name) + "：" + (step.ok ? "通过" : "失败") + "（" + step.latencyMs + " 毫秒）").join(" · ");
    });
    item.append(result);
  }
  const assignments = panel(parent, "模型分工");
  for (const [id, label] of Object.entries(slotNames)) {
    const slot = slots.find((entry) => entry.slot === id);
    const item = details(assignments, label + (slot ? " · " + slot.modelId : ""));
    if (slot) item.append(el("p", slot.supportsVision ? "当前模型可识别图片。" : "当前模型按纯文字模型使用。", "muted"));
    if (!providers.length) { item.append(el("p", "先添加一个模型供应商。", "muted")); continue; }
    form(item, [
      ["providerId", "供应商", "select", slot?.providerId || providers[0].id, providers.map(({ id }) => [id, id])],
      ["modelId", "模型名称", "text", slot?.modelId],
      ["temperature", "生成随机程度（0–2）", "number", slot?.temperature ?? 0.7],
      ["maxTokens", "回复长度上限（词元）", "number", slot?.maxTokens ?? 4096],
      ["timeoutMs", "最长等待时间（毫秒）", "number", slot?.timeoutMs ?? 45000],
    ], "保存分工", (body) => save("slots/" + id, "PUT", body));
  }
}

async function chats(parent) {
  const [groups, persona, summaries, memories] = await Promise.all([
    api("chats"), api("persona"), api("summaries"), api("memories?scope=" + path(scope) + "&limit=50&offset=" + memoryOffset),
  ]);
  const personaBox = panel(parent, "基础人设");
  form(personaBox, [["persona", "人设内容", "textarea", persona.persona]], "保存人设", (body) => save("persona", "PUT", body));
  const box = panel(parent, "群组与会话");
  table(box, ["名称", "编号", "最近消息"], groups.chats.map((group) => [
    group.title || group.username || "未命名会话", group.chatId, time(group.lastMessageAt),
  ]), "暂无已记录的会话。");
  const memoryBox = panel(parent, "记忆");
  const scopes = [["global", "所有会话共用"], ...groups.chats.filter((group) => group.scopeKey).map((group) =>
    [group.scopeKey, group.title || String(group.chatId)])];
  const select = el("select");
  for (const [id, title] of scopes) {
    const option = el("option", title);
    option.value = id;
    select.append(option);
  }
  select.value = scope;
  select.onchange = () => { scope = select.value; memoryOffset = 0; void render(); };
  const label = el("label", "选择范围");
  label.append(select);
  memoryBox.append(label);
  const query = "?scope=" + path(scope);
  function editFields(memory = {}) {
    return [
      ["fact", "记忆内容", "textarea", memory.fact],
      ["category", "类别", "select", memory.category || "fact", optionList(categories)],
      ["pinned", "置顶", "checkbox", memory.pinned],
      ["expiresAt", "到期时间（留空为永久）", "datetime-local", localInputTime(memory.expiresAt)],
    ];
  }
  form(details(memoryBox, "添加记忆"), editFields(), "保存记忆", (data) =>
    save("memories" + query, "POST", { ...data, expiresAt: parseDate(data.expiresAt) }));
  for (const memory of memories.memories) {
    const title = [memory.pinned ? "置顶" : "", categories[memory.category], memory.fact.slice(0, 90)].filter(Boolean).join(" · ");
    const item = details(memoryBox, title);
    const endpoint = "memories/" + memory.id + query;
    form(item, editFields(memory), "保存修改", (data) =>
      save(endpoint, "PATCH", { ...data, expiresAt: parseDate(data.expiresAt) }));
    item.append(action("删除记忆", async () => {
      if (window.confirm("确定删除这条记忆？")) {
        if (memoryOffset && memories.memories.length === 1) memoryOffset -= 50;
        await save(endpoint, "DELETE", undefined, "记忆已删除。");
      }
    }, "danger"));
  }
  if (!memories.memories.length) memoryBox.append(el("p", "这个范围内暂无记忆。", "muted"));
  const pagination = row();
  if (memoryOffset) pagination.append(action("上一页", async () => { memoryOffset -= 50; await render(); }));
  if (memories.memories.length === 50) pagination.append(action("下一页", async () => { memoryOffset += 50; await render(); }));
  if (pagination.childElementCount) memoryBox.append(pagination);

  const acl = panel(parent, "访问权限");
  table(acl, ["范围", "成员", "权限", "操作"], groups.acl.map((item) => [
    scopes.find(([id]) => id === item.scopeKey)?.[1] || item.scopeKey,
    roles[item.subjectId] || item.subjectId, item.capabilities.map((power) => powers[power]).join("、"),
    action("撤销", async () => {
      if (!window.confirm("确定撤销这条授权？")) return;
      await save("acl", "DELETE", {
        scopeKey: item.scopeKey, subject: item.subjectType === "user" ? Number(item.subjectId) : item.subjectId,
      }, "授权已撤销。");
    }, "danger"),
  ]));
  form(details(acl, "添加授权"), [
    ["scopeKey", "范围", "select", scope, scopes],
    ["subject", "Telegram 用户编号", "text", ""],
    ["role", "群组角色", "select", "", [["", "指定用户"], ...optionList(roles)]],
    ["capability", "权限", "select", "chat", optionList(powers)],
  ], "授予权限", ({ scopeKey, subject, role, capability }) =>
    save("acl", "PUT", { scopeKey, subject: role || Number(subject), capabilities: [capability] }));
  const summaryBox = panel(parent, "会话摘要");
  if (!summaries.available || !summaries.summaries.length) {
    summaryBox.append(el("p", summaries.available ? "暂无摘要。" : "会话摘要服务尚未启用。", "muted"));
  }
  for (const summary of summaries.summaries) {
    const title = groups.chats.find((group) => group.chatId === summary.chatId)?.title || summary.chatId;
    const label = title + (summary.threadId ? " · 话题 " + summary.threadId : "") + " · " + time(summary.updatedAt);
    const item = details(summaryBox, label);
    if (summaries.editable) {
      form(item, [["summary", "摘要", "textarea", summary.summary]], "保存摘要", (body) =>
        save("summaries", "PUT", { ...body, chatId: summary.chatId, threadId: summary.threadId, updatedAt: summary.updatedAt }));
    } else item.append(pretty(summary.summary));
  }
}

async function scheduled(parent) {
  const [{ jobs }, { playbooks }] = await Promise.all([api("jobs"), api("playbooks")]);
  const box = panel(parent, "定时任务");
  if (!jobs.length) box.append(el("p", "暂无定时任务。", "muted"));
  for (const job of jobs) {
    const item = details(box, job.title + " · " + yesNo(job.enabled));
    item.append(el("p", "下次运行 " + time(job.nextRunAt) + " · 上次运行 " + time(job.lastRunAt), "muted"));
    if (job.playbookId) item.append(el("p", "任务模板 " + (playbooks.find((entry) => entry.id === job.playbookId)?.title || job.playbookId)));
    if (job.cronExpr || job.runAt) item.append(el("p", "计划 " + (job.cronExpr || time(job.runAt))));
    if (job.lastError) item.append(el("p", "上次运行失败，请查看运行记录。", "muted"));
    const view = el("div");
    const base = "jobs/" + path(job.id);
    const actions = row(
      action("立即运行", async () => { await api(base + "/run", "POST"); toast("已提交运行请求。"); }, "primary"),
      action(job.enabled ? "暂停" : "启用", () => save(base + "/toggle", "POST", { enabled: !job.enabled })),
    );
    if (job.playbookId) actions.append(
      action("试跑", async () => {
        const data = await api(base + "/run", "POST", { dryRun: true });
        view.replaceChildren(el("h2", "试跑 · " + (runStatus[data.status] || "结果")), pretty(data.markdown ?? data.summary),
          el("h2", "数据缺口"), pretty(data.coverageGaps));
      }),
      action("查看状态", async () => {
        const data = await api(base + "/state");
        view.replaceChildren(el("h2", "任务状态"), data.state ? pretty(data.state) : el("p", "暂无任务状态。"));
      }),
      action("运行记录", async () => {
        const data = await api(base + "/runs");
        view.replaceChildren(el("h2", "运行记录"));
        if (!data.runs.length) view.append(el("p", "暂无运行记录。", "muted"));
        for (const run of data.runs) {
          const entry = details(view, time(run.startedAt) + " · " + (runStatus[run.status] || run.status));
          entry.append(el("p", run.summary || "—"), el("h2", "数据缺口"), pretty(run.coverageGaps));
          if (run.prevState) details(entry, "运行前状态").append(pretty(run.prevState));
        }
      }),
      action("重置状态", async () => {
        if (!window.confirm("确定重置此任务的对比基线？")) return;
        const result = await api(base + "/state", "DELETE");
        view.replaceChildren();
        toast(result.deleted ? "任务状态已重置。" : "暂无可重置的任务状态。");
      }, "danger"),
    );
    item.append(actions, view);
  }
  const templates = panel(parent, "任务模板");
  table(templates, ["名称", "说明"], playbooks.map((entry) => [entry.title, entry.description]));
}

async function vault(parent) {
  const [{ configured, secrets }, { playbooks }] = await Promise.all([api("secrets"), api("playbooks")]);
  const box = panel(parent, "已保存的凭据");
  if (!configured) box.append(el("p", "凭据保险箱尚未配置。", "muted"));
  table(box, ["名称", "类型", "授权的任务模板", "更新时间", "操作"], secrets.map((secret) => [
    secret.name, secret.kind, secret.allowedPlaybooks.join("、"), time(secret.updatedAt),
    configured ? action("吊销", async () => {
      if (window.confirm("确定吊销凭据「" + secret.name + "」？")) {
        await save("secrets/" + path(secret.name), "DELETE", undefined, "凭据已吊销。");
      }
    }, "danger") : "—",
  ]));
  if (!configured) return;
  const entry = panel(parent, "新增或替换凭据");
  entry.append(el("p", "输入已有名称可替换凭据。同一凭据可授权给多个任务模板。", "muted"));
  const formElement = form(entry, [
    ["name", "凭据名称", "text", ""], ["kind", "凭据类型", "text", "bearer"],
    ["value", "凭据内容", "password", ""],
  ], "保存凭据", async (body) => {
    const allowedPlaybooks = Array.from(formElement.querySelectorAll("input[data-playbook]:checked"), (item) => item.value);
    if (!allowedPlaybooks.length) throw new Error("请至少选择一个任务模板。");
    await save("secrets", "POST", { ...body, allowedPlaybooks });
  });
  const grants = el("fieldset");
  grants.append(el("legend", "授权的任务模板"));
  for (const playbook of playbooks) {
    const label = el("label", playbook.title, "check");
    const check = el("input");
    check.type = "checkbox";
    check.value = playbook.id;
    check.dataset.playbook = "";
    label.prepend(check);
    grants.append(label);
  }
  formElement.insertBefore(grants, formElement.lastElementChild);
}

const pages = {
  overview: ["概览", overview], plugins: ["插件", plugins], models: ["模型", models],
  chats: ["群组与记忆", chats], jobs: ["定时任务", scheduled], secrets: ["凭据保险箱", vault],
};
for (const [id, [name]] of Object.entries(pages)) {
  const link = el("a", name);
  link.href = "#" + id;
  $("nav").append(link);
}

async function render(focus = false) {
  if (!csrf) return;
  const id = ++renderId;
  const hash = window.location.hash.slice(1);
  const key = Object.hasOwn(pages, hash) ? hash : "overview";
  const changed = activePage !== key;
  activePage = key;
  const [title, view] = pages[key];
  for (const link of $("nav").children) {
    if (link.hash === "#" + key) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const page = $("page");
  const content = el("div");
  content.className = "page-content";
  const heading = el("h1", title);
  if (changed) page.replaceChildren(heading, el("p", "载入中…", "muted"));
  try { await view(content); }
  catch (err) { content.replaceChildren(el("p", errorText(err), "muted"), action("重试", () => render())); }
  if (id !== renderId) return;
  page.replaceChildren(heading, ...content.children);
  if (focus) page.focus();
}
async function consoleScreen(token) {
  csrf = token;
  $("login").hidden = true;
  $("console").hidden = false;
  await render(true);
}
$("login-form").onsubmit = async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector("button");
  button.disabled = true;
  $("login-error").hidden = true;
  try {
    const result = await api("auth/login", "POST", { credential: form.elements.credential.value });
    form.reset();
    await consoleScreen(result.csrfToken);
  } catch (err) {
    $("login-error").textContent = errorText(err);
    $("login-error").hidden = false;
  } finally { button.disabled = false; }
};
$("logout").onclick = async () => {
  try { await api("auth/logout", "POST"); loginScreen(); }
  catch (err) { toast(errorText(err)); }
};
window.addEventListener("hashchange", () => { void render(true); });
api("auth/me").then((state) => state.authenticated ? consoleScreen(state.csrfToken) : loginScreen()).catch((err) => {
  loginScreen();
  toast(errorText(err));
});
`;

export const ADMIN_ASSETS: ReadonlyMap<string, { type: string; body: string }> = new Map([
  ["/", { type: "text/html; charset=utf-8", body: html }],
  ["/app.css", { type: "text/css; charset=utf-8", body: css }],
  ["/app.js", { type: "text/javascript; charset=utf-8", body: script }],
]);
