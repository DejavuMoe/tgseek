/**
 * Client application for the embedded Web Admin Console, served as `/app.js`.
 *
 * Authoring rules (enforced by test/web-admin.test.ts):
 * - Ordinary template literal only — never String.raw tags. `bun build --compile`
 *   rewrites non-ASCII characters to `\uXXXX` escapes; inside String.raw tags those
 *   escapes would reach the browser as literal text.
 * - The client code contains no backticks, no `${`, and no backslashes, so the
 *   literal's runtime value is exactly the source below.
 * - DOM is built with createElement / createElementNS / textContent only (no
 *   innerHTML) and never sets inline `style`, to satisfy the strict CSP.
 */
export const ADMIN_JS = `"use strict";
(function () {
  var NL = String.fromCharCode(10);
  var SVG_NS = "http://www.w3.org/2000/svg";
  var MODEL_SLOTS = ["chat", "guard", "digest", "planner"];
  var PROTOCOLS = ["openai", "openai-responses", "anthropic", "gemini"];

  var state = { csrf: "", renderId: 0, presets: null };
  var ui = {
    usageRange: "24h", chartMetric: "tokens",
    memScope: "global", memCat: "all", memQuery: "",
    upstream: {}, upstreamQuery: {},
  };

  // ------------------------------------------------------------------ DOM helpers
  function $(id) { return document.getElementById(id); }
  function append(el, kids) {
    for (var i = 0; i < kids.length; i++) {
      var kid = kids[i];
      if (kid === null || kid === undefined || kid === false) continue;
      if (Array.isArray(kid)) { append(el, kid); continue; }
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  var PROPS = { value: 1, checked: 1, selected: 1, disabled: 1, hidden: 1, required: 1, readOnly: 1 };
  function apply(el, props, isSvg) {
    if (!props) return el;
    Object.keys(props).forEach(function (key) {
      var v = props[key];
      if (v === undefined || v === null || v === false) return;
      if (key === "class") el.setAttribute("class", Array.isArray(v) ? v.filter(Boolean).join(" ") : v);
      else if (key === "text") el.textContent = String(v);
      else if (key.slice(0, 2) === "on" && typeof v === "function") el.addEventListener(key.slice(2), v);
      else if (!isSvg && PROPS[key]) el[key] = v;
      else el.setAttribute(key, v === true ? "" : String(v));
    });
    return el;
  }
  function h(tag, props) {
    var el = document.createElement(tag);
    append(el, Array.prototype.slice.call(arguments, 2));
    return apply(el, props, false);
  }
  function s(tag, props) {
    var el = document.createElementNS(SVG_NS, tag);
    append(el, Array.prototype.slice.call(arguments, 2));
    return apply(el, props, true);
  }
  var ICONS = {
    overview: ["M3 3h7v9H3z", "M14 3h7v5h-7z", "M14 12h7v9h-7z", "M3 16h7v5H3z"],
    models: ["M9 3v2", "M15 3v2", "M9 19v2", "M15 19v2", "M3 9h2", "M3 15h2", "M19 9h2", "M19 15h2", "M7 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z", "M10 10h4v4h-4z"],
    memory: ["M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M22 21v-2a4 4 0 0 0-3-3.87", "M16 3.13a4 4 0 0 1 0 7.75"],
    plugins: ["M9 2v6", "M15 2v6", "M6 8h12v4a6 6 0 0 1-12 0z", "M12 18v4"],
    jobs: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "M12 6v6l4 2"],
    vault: ["M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 10 0v4"],
    logout: ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4", "M16 17l5-5-5-5", "M21 12H9"],
    refresh: ["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"],
    alert: ["M12 9v4", "M12 17h.01", "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"],
    info: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "M12 16v-4", "M12 8h.01"],
    inbox: ["M22 12h-6l-2 3h-4l-2-3H2", "M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"],
  };
  function icon(name, cls) {
    return s("svg", { class: cls || "nav-icon", viewBox: "0 0 24 24", "aria-hidden": "true" },
      (ICONS[name] || []).map(function (d) { return s("path", { d: d }); }));
  }

  // ------------------------------------------------------------------ Formatting
  var numberFmt = new Intl.NumberFormat("zh-CN");
  var timeFmt = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  function fmtNum(n) { return numberFmt.format(Number(n) || 0); }
  function fmtCompact(n) {
    n = Number(n) || 0;
    if (Math.abs(n) >= 1e8) return trimNum(n / 1e8) + " 亿";
    if (Math.abs(n) >= 1e4) return trimNum(n / 1e4) + " 万";
    return fmtNum(n);
  }
  function trimNum(x) { return x >= 100 ? String(Math.round(x)) : String(Math.round(x * 10) / 10); }
  function fmtBytes(b) {
    b = Number(b) || 0;
    var units = ["B", "KB", "MB", "GB"];
    var i = 0;
    while (b >= 1024 && i < units.length - 1) { b /= 1024; i++; }
    return (i === 0 ? String(b) : b.toFixed(b >= 100 ? 0 : 1)) + " " + units[i];
  }
  function fmtDuration(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var d = Math.floor(sec / 86400), hr = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
    if (d > 0) return d + " 天 " + hr + " 小时";
    if (hr > 0) return hr + " 小时 " + m + " 分";
    if (m > 0) return m + " 分 " + (sec % 60) + " 秒";
    return sec + " 秒";
  }
  function fmtTime(ms) { return ms ? timeFmt.format(new Date(ms)) : "—"; }
  function fmtRelative(ms) {
    if (!ms) return "—";
    var diff = ms - Date.now();
    var abs = Math.abs(diff);
    var suffix = diff < 0 ? "前" : "后";
    if (abs < 45000) return diff < 0 ? "刚刚" : "即将";
    if (abs < 3600000) return Math.round(abs / 60000) + " 分钟" + suffix;
    if (abs < 86400000) return Math.round(abs / 3600000) + " 小时" + suffix;
    return Math.round(abs / 86400000) + " 天" + suffix;
  }
  function pad(n) { return n < 10 ? "0" + n : String(n); }
  function toLocalInput(ms) {
    if (!ms) return "";
    var d = new Date(ms);
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function fromLocalInput(value) {
    if (!value) return null;
    var t = new Date(value).getTime();
    return isFinite(t) && t > 0 ? t : null;
  }

  // ------------------------------------------------------------------ Labels
  var PROTOCOL_LABELS = { openai: "OpenAI 聊天", "openai-responses": "OpenAI Responses", anthropic: "Anthropic", gemini: "Google Gemini" };
  var SLOT_INFO = {
    chat: { name: "对话", desc: "日常聊天、回答问题与调用工具" },
    guard: { name: "入群审核", desc: "加群验证与内容安全判断" },
    digest: { name: "摘要", desc: "群聊摘要、日报与记忆整理" },
    planner: { name: "规划", desc: "定时任务与多步骤规划" },
  };
  var CATEGORY_LABELS = { rule: "规则", preference: "偏好", fact: "事实", event: "事件" };
  var CATEGORY_TONE = { rule: "accent", preference: "info", fact: "", event: "warning" };
  var CAP_LABELS = { chat: "对话", mod: "群管理", acl: "分配权限", task: "定时任务" };
  var ROLE_LABELS = { tg_admin: "群管理员", everyone: "所有成员" };
  var CHAT_TYPES = { group: "群组", supergroup: "超级群组", channel: "频道", private: "私聊" };
  var JOB_KINDS = { digest: "群聊摘要", web_push: "网页推送", mod_curfew: "定时宵禁", active_chat: "主动聊天", agent: "智能任务", playbook: "任务模板" };
  var RUN_STATUS = { success: ["成功", "success"], failed: ["失败", "danger"], skipped: ["已跳过", "warning"] };
  var PROBE_STEPS = { basic_inference: "基础对话", tool_calling: "工具调用", ping_probe: "连通检测" };
  var PRESET_HINTS = {
    "opencode-go": "OpenCode Go 订阅网关，一个密钥可使用多家模型。添加后可在模型目录中拉取或自定义模型。",
    openai: "OpenAI 官方 Chat Completions 接口。",
    "openai-responses": "OpenAI Responses 接口，支持推理内容回传。",
    anthropic: "Anthropic 官方接口，地址无需包含 /v1/messages。",
    gemini: "Google Gemini 原生接口。",
    openrouter: "OpenRouter 聚合网关，模型 ID 需带厂商前缀，例如 anthropic/claude-sonnet-4。",
    deepseek: "DeepSeek 官方接口（兼容 OpenAI 格式）。",
    xai: "xAI 官方接口（兼容 OpenAI 格式）。",
    groq: "Groq 官方接口（兼容 OpenAI 格式）。",
    ollama: "本地 Ollama 服务。请填写机器人运行环境可以访问到的地址，密钥可随意填写。",
  };

  function badge(text, tone, extra) { return h("span", { class: ["badge", tone, extra] , text: text }); }
  function pill(text, tone, live) { return h("span", { class: ["badge", "pill", tone, live && "live"], text: text }); }
  function protocolBadge(p) { return badge(PROTOCOL_LABELS[p] || p || "未知协议", "info"); }
  function visionBadge(v) { return v ? badge("支持看图", "success") : badge("仅文本", ""); }

  // ------------------------------------------------------------------ API
  function ApiError(status, message, data) {
    this.name = "ApiError"; this.status = status; this.message = message; this.data = data || {};
  }
  ApiError.prototype = Object.create(Error.prototype);
  ApiError.prototype.constructor = ApiError;

  function api(path, method, body, opts) {
    method = method || "GET";
    var headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET") headers["x-csrf-token"] = state.csrf;
    var init = { method: method, headers: headers, credentials: "same-origin", cache: "no-store" };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (opts && opts.signal) init.signal = opts.signal;
    return fetch("/api/" + path, init).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (res.status === 401 && path !== "auth/login") {
          showLogin("登录已失效，请重新登录。");
          var lost = new ApiError(401, "登录已失效，请重新登录。", data);
          lost.silent = true;
          throw lost;
        }
        if (!res.ok) throw new ApiError(res.status, (data && data.error) || ("请求失败（HTTP " + res.status + "）"), data);
        return data;
      });
    }, function (err) {
      if (err && err.name === "AbortError") throw err;
      throw new ApiError(0, "无法连接到管理后台，请检查网络或服务状态。");
    });
  }
  function errorText(err) { return (err && err.message) || "操作失败，请稍后重试。"; }

  // ------------------------------------------------------------------ Toasts
  function toast(message, kind) {
    var box = $("toasts");
    var close = h("button", { class: "btn ghost sm icon close-x", type: "button", "aria-label": "关闭通知", text: "×" });
    var item = h("div", { class: ["toast", kind || "info"], role: kind === "error" ? "alert" : "status" },
      h("span", { class: "dot", "aria-hidden": "true" }), h("div", { class: "msg", text: message }), close);
    var timer;
    function dismiss() {
      clearTimeout(timer);
      item.classList.add("leaving");
      setTimeout(function () { item.remove(); }, 200);
    }
    close.addEventListener("click", dismiss);
    item.addEventListener("mouseenter", function () { clearTimeout(timer); });
    item.addEventListener("mouseleave", function () { timer = setTimeout(dismiss, 2500); });
    box.append(item);
    while (box.children.length > 4) box.firstElementChild.remove();
    timer = setTimeout(dismiss, kind === "error" ? 7000 : 4000);
  }
  function fail(err) { if (!err || !err.silent) toast(errorText(err), "error"); }

  // ------------------------------------------------------------------ Buttons & controls
  function btn(label, opts) {
    opts = opts || {};
    return h("button", {
      class: ["btn", opts.tone, opts.size], type: opts.type || "button", text: label,
      title: opts.title, "aria-label": opts.aria, disabled: opts.disabled, onclick: opts.onclick,
    });
  }
  function setBusy(button, busy) {
    if (!button) return;
    button.disabled = busy;
    button.classList.toggle("busy", busy);
    if (busy) button.setAttribute("aria-busy", "true"); else button.removeAttribute("aria-busy");
  }
  function busyRun(button, task) {
    setBusy(button, true);
    return Promise.resolve().then(task).catch(fail).then(function (result) {
      if (button.isConnected) setBusy(button, false);
      return result;
    });
  }
  function switchButton(checked, label, onToggle) {
    var el = h("button", { class: "switch", type: "button", role: "switch", "aria-checked": checked ? "true" : "false", "aria-label": label, title: label });
    el.addEventListener("click", function () {
      var next = el.getAttribute("aria-checked") !== "true";
      var result = onToggle ? onToggle(next, el) : true;
      if (result && typeof result.then === "function") {
        el.disabled = true;
        result.then(function (ok) {
          if (ok !== false) el.setAttribute("aria-checked", next ? "true" : "false");
        }, fail).then(function () { el.disabled = false; });
      } else if (result !== false) {
        el.setAttribute("aria-checked", next ? "true" : "false");
      }
    });
    return el;
  }
  function switchValue(el) { return el.getAttribute("aria-checked") === "true"; }
  function field(label, control, hint) {
    return h("label", { class: "field" }, h("span", { class: "label", text: label }), control,
      hint instanceof Node ? hint : hint ? h("span", { class: "hint", text: hint }) : null);
  }
  function plainField(label, control, hint) {
    return h("div", { class: "field" }, h("span", { class: "label", text: label }), control,
      hint instanceof Node ? hint : hint ? h("span", { class: "hint", text: hint }) : null);
  }
  function select(options, value) {
    var el = h("select", null, options.map(function (o) { return h("option", { value: o[0], text: o[1] }); }));
    if (value !== undefined && value !== null) el.value = value;
    return el;
  }
  function checkRow(label, checked, name) {
    var box = h("input", { type: "checkbox", checked: checked, name: name });
    return { row: h("label", { class: "check-row" }, box, h("span", { text: label })), input: box };
  }
  function emptyState(title, desc, action, iconName) {
    return h("div", { class: "empty" }, icon(iconName || "inbox", "empty-icon"),
      h("div", { class: "empty-title", text: title }), desc ? h("div", { class: "small", text: desc }) : null, action || null);
  }
  function callout(tone, title, desc, extra) {
    return h("div", { class: ["callout", tone], role: tone === "danger" ? "alert" : null },
      icon(tone === "info" ? "info" : "alert", "callout-icon"),
      h("div", { class: "body" }, h("div", { class: "title", text: title }), desc ? h("div", { class: "small", text: desc }) : null, extra || null));
  }
  function card(opts) {
    var head = (opts.title || opts.actions) ? h("div", { class: "card-head" },
      h("div", { class: "titles" }, h("h2", { text: opts.title }), opts.desc ? h("div", { class: "desc", text: opts.desc }) : null),
      opts.actions ? h("div", { class: "btn-row" }, opts.actions) : null) : null;
    return h("section", { class: ["card", opts.cls] }, head,
      opts.body !== undefined ? h("div", { class: ["card-body", opts.flush && "flush"] }, opts.body) : null,
      opts.after || null);
  }
  function kv(pairs) {
    return h("dl", { class: "kv" }, pairs.filter(Boolean).map(function (p) {
      return [h("dt", { text: p[0] }), h("dd", { class: p[2] }, p[1])];
    }));
  }
  function table(columns, rows, emptyText) {
    if (!rows.length) return emptyState(emptyText || "暂无数据");
    return h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, columns.map(function (c) { return h("th", { class: c.cls, text: c.label }); }))),
      h("tbody", null, rows.map(function (r) {
        return h("tr", null, columns.map(function (c) { return h("td", { class: c.cls }, c.render(r)); }));
      }))));
  }

  // ------------------------------------------------------------------ Modal dialogs
  var modalSeq = 0;
  function openModal(opts) {
    var titleId = "modal-title-" + (++modalSeq);
    var dialog = h("dialog", { class: ["modal", opts.wide && "wide"], "aria-labelledby": titleId });
    var closeBtn = h("button", { class: "btn ghost sm icon close-x", type: "button", "aria-label": "关闭", text: "×" });
    var body = h("div", { class: "modal-body" });
    var foot = h("div", { class: "modal-foot" });
    var container = opts.form ? h("form", { novalidate: opts.novalidate }) : h("div", { class: "modal-inner" });
    var errorBox = h("div", { class: "form-error", role: "alert", hidden: true });
    body.append(errorBox);
    append(container, [body, foot]);
    dialog.append(
      h("div", { class: "modal-head" },
        h("div", { class: "titles" }, h("h2", { id: titleId, text: opts.title }), opts.desc ? h("div", { class: "desc", text: opts.desc }) : null),
        closeBtn),
      container);
    var ctl = {
      dialog: dialog, body: body, foot: foot, form: opts.form ? container : null,
      close: function () { if (dialog.open) dialog.close(); },
      error: function (msg) { errorBox.textContent = msg || ""; errorBox.hidden = !msg; if (msg) errorBox.scrollIntoView({ block: "nearest" }); },
      setBody: function (nodes) { body.replaceChildren(errorBox); append(body, [nodes]); },
      setFoot: function (nodes) { foot.replaceChildren(); append(foot, [nodes]); foot.hidden = !foot.children.length; },
    };
    closeBtn.addEventListener("click", ctl.close);
    dialog.addEventListener("close", function () { dialog.remove(); if (opts.onClose) opts.onClose(); });
    if (opts.dismissable) {
      dialog.addEventListener("click", function (e) { if (e.target === dialog) ctl.close(); });
    }
    if (opts.body) append(body, [opts.body]);
    if (opts.foot) append(foot, [opts.foot]);
    foot.hidden = !foot.children.length;
    document.body.append(dialog);
    dialog.showModal();
    return ctl;
  }
  function formModal(opts) {
    var submit = h("button", { class: ["btn", opts.danger ? "danger-solid" : "primary"], type: "submit", text: opts.submitLabel || "保存" });
    var cancel = btn("取消", { tone: "ghost" });
    var ctl = openModal({ title: opts.title, desc: opts.desc, wide: opts.wide, form: true, body: opts.fields,
      foot: [opts.footLeft ? h("div", { class: "left btn-row" }, opts.footLeft) : null, cancel, submit] });
    cancel.addEventListener("click", ctl.close);
    ctl.submit = submit;
    ctl.form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!ctl.form.reportValidity()) return;
      ctl.error("");
      setBusy(submit, true);
      Promise.resolve().then(function () { return opts.onSubmit(ctl); }).then(function (keepOpen) {
        if (keepOpen !== true) ctl.close();
      }, function (err) {
        if (!err || !err.silent) ctl.error(errorText(err));
      }).then(function () { if (submit.isConnected) setBusy(submit, false); });
    });
    var first = ctl.form.querySelector("input:not([type=hidden]):not(:disabled):not([readonly]), select:not(:disabled), textarea:not(:disabled)");
    if (first) first.focus();
    return ctl;
  }
  function confirmAction(opts) {
    return new Promise(function (resolve) {
      var done = false;
      var ok = h("button", { class: ["btn", opts.danger === false ? "primary" : "danger-solid"], type: "button", text: opts.confirmLabel || "确认" });
      var cancel = btn("取消", { tone: "ghost" });
      var ctl = openModal({ title: opts.title, body: h("p", { class: "break", text: opts.message }),
        foot: [cancel, ok], onClose: function () { if (!done) resolve(false); } });
      cancel.addEventListener("click", ctl.close);
      ok.addEventListener("click", function () {
        ctl.error("");
        setBusy(ok, true);
        Promise.resolve().then(opts.action).then(function (value) {
          done = true; ctl.close(); resolve(value === undefined ? true : value);
        }, function (err) {
          setBusy(ok, false);
          if (!err || !err.silent) ctl.error(errorText(err));
        });
      });
      cancel.focus();
    });
  }

  // ------------------------------------------------------------------ Probe result
  function probeView(result) {
    var ok = Boolean(result && result.ok);
    var steps = (result && result.steps) || [];
    var total = steps.reduce(function (sum, st) { return sum + (Number(st.latencyMs) || 0); }, 0);
    return h("div", { class: ["probe", ok ? "ok" : "fail"], role: "status" },
      h("div", { class: "headline" }, ok ? "连通正常" : "连通失败", steps.length ? h("span", { class: "small muted num", text: "共 " + fmtNum(total) + " ms" }) : null),
      steps.map(function (st) {
        return h("div", { class: "probe-step" },
          h("span", { class: ["mark", st.ok ? "ok" : "fail"], text: st.ok ? "✓" : "✕" }),
          h("span", { text: PROBE_STEPS[st.name] || st.name }),
          h("span", { class: "latency", text: fmtNum(st.latencyMs) + " ms" }),
          st.detail ? h("span", { class: "detail", text: st.detail }) : null);
      }));
  }
  function runProbe(button, box, providerId, modelId) {
    if (!providerId || !modelId) { toast("请先选择供应商并填写模型 ID。", "warning"); return Promise.resolve(); }
    box.replaceChildren(h("div", { class: "loading-line" }, h("span", { class: "spinner" }), "正在测试 " + providerId + " / " + modelId + " …"));
    return busyRun(button, function () {
      return api("providers/" + encodeURIComponent(providerId) + "/test", "POST", { modelId: modelId }).then(function (r) {
        box.replaceChildren(probeView(r));
      }, function (err) { box.replaceChildren(); throw err; });
    });
  }

  // ------------------------------------------------------------------ Shell & routing
  var ROUTES = [
    { id: "overview", label: "概览", title: "概览", subtitle: "运行状态、资源占用与模型用量", render: renderOverview },
    { id: "models", label: "模型", title: "模型与供应商", subtitle: "为不同用途分配模型，管理接口与模型目录", render: renderModels },
    { id: "memory", label: "群组与记忆", title: "群组与记忆", subtitle: "记忆、会话摘要、人设与群组权限", render: renderMemoryPage },
    { id: "plugins", label: "插件", title: "插件", subtitle: "启用或停用功能模块，调整模块设置", render: renderPlugins },
    { id: "jobs", label: "定时任务", title: "定时任务", subtitle: "查看计划、立即运行或预览任务报告", render: renderJobs },
    { id: "vault", label: "凭据保险箱", title: "凭据保险箱", subtitle: "加密保存任务模板所需的访问凭据", render: renderVault },
  ];
  function parseHash() {
    var parts = location.hash.replace("#", "").split("/").filter(Boolean);
    var route = ROUTES.filter(function (r) { return r.id === parts[0]; })[0] || ROUTES[0];
    return { route: route, sub: parts[1] || "" };
  }
  function buildNav() {
    var nav = $("nav");
    nav.replaceChildren();
    ROUTES.forEach(function (r) {
      nav.append(h("a", { class: "nav-link", href: "#/" + r.id, "data-route": r.id }, icon(r.id), h("span", { text: r.label })));
    });
  }
  function markNav(id) {
    Array.prototype.forEach.call(document.querySelectorAll(".nav-link"), function (a) {
      if (a.getAttribute("data-route") === id) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    });
  }
  function skeleton() {
    return h("div", { class: "skeleton", "aria-hidden": "true" },
      h("div", { class: "grid kpis" }, [1, 2, 3, 4].map(function () { return h("div", { class: "skel h-kpi" }); })),
      h("div", { class: "skel h-block" }), h("div", { class: "skel h-row" }), h("div", { class: "skel h-row" }));
  }
  function refreshButton() {
    var b = h("button", { class: "btn", type: "button", title: "重新加载当前页面" }, icon("refresh", "nav-icon"), h("span", { text: "刷新" }));
    b.addEventListener("click", function () { busyRun(b, function () { return render({ quiet: true }); }); });
    return b;
  }

  function render(opts) {
    opts = opts || {};
    var id = ++state.renderId;
    var parsed = parseHash();
    var route = parsed.route;
    var view = $("view");
    var actions = $("page-actions");
    markNav(route.id);
    $("page-title").textContent = route.title;
    $("page-subtitle").textContent = route.subtitle;
    document.title = route.title + " · tgseek 管理后台";
    if (!opts.quiet) { view.replaceChildren(skeleton()); actions.replaceChildren(); view.setAttribute("aria-busy", "true"); }
    var pendingActions = [];
    var ctx = {
      sub: parsed.sub,
      actions: function () { pendingActions = Array.prototype.slice.call(arguments); },
      current: function () { return id === state.renderId; },
      refresh: function () { return render({ quiet: true }); },
    };
    return Promise.resolve().then(function () { return route.render(ctx); }).then(function (content) {
      if (id !== state.renderId) return;
      var scrollY = window.scrollY;
      actions.replaceChildren();
      append(actions, pendingActions);
      view.replaceChildren();
      append(view, [content]);
      view.removeAttribute("aria-busy");
      if (opts.quiet) window.scrollTo(0, scrollY);
      if (opts.focus) view.focus({ preventScroll: true });
    }, function (err) {
      if (id !== state.renderId || (err && err.silent)) return;
      view.removeAttribute("aria-busy");
      actions.replaceChildren(refreshButton());
      view.replaceChildren(card({ body: emptyState("页面加载失败", errorText(err), btn("重试", { tone: "primary", onclick: function () { render(); } }), "alert") }));
    });
  }

  function showLogin(message) {
    state.csrf = "";
    state.renderId++;
    Array.prototype.forEach.call(document.querySelectorAll("dialog[open]"), function (d) { d.close(); });
    $("app").hidden = true;
    $("login").hidden = false;
    var note = $("login-note");
    note.textContent = message || "";
    note.hidden = !message;
    var input = $("login-credential");
    if (input) setTimeout(function () { input.focus(); }, 0);
  }
  function showConsole(csrf) {
    state.csrf = csrf || "";
    $("login").hidden = true;
    $("app").hidden = false;
    if (!location.hash) history.replaceState(null, "", "#/overview");
    return render({ focus: true });
  }

  // ------------------------------------------------------------------ Login
  var lockTimer = null;
  function startLockout(seconds) {
    var button = $("login-submit");
    var err = $("login-error");
    var remaining = Math.max(1, Math.ceil(seconds));
    clearInterval(lockTimer);
    function tick() {
      if (remaining <= 0) {
        clearInterval(lockTimer); lockTimer = null;
        button.disabled = false; err.hidden = true;
        return;
      }
      button.disabled = true;
      err.hidden = false;
      err.textContent = "登录尝试次数过多，请在 " + Math.floor(remaining / 60) + ":" + pad(remaining % 60) + " 后重试。";
      remaining--;
    }
    tick();
    lockTimer = setInterval(tick, 1000);
  }
  function initLogin() {
    var form = $("login-form");
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (lockTimer) return;
      var button = $("login-submit");
      var err = $("login-error");
      var input = $("login-credential");
      if (!input.value) { input.focus(); return; }
      err.hidden = true;
      $("login-note").hidden = true;
      setBusy(button, true);
      api("auth/login", "POST", { credential: input.value }).then(function (res) {
        setBusy(button, false);
        form.reset();
        return showConsole(res.csrfToken);
      }, function (error) {
        setBusy(button, false);
        if (error.status === 429) { startLockout(Number(error.data.retryAfterSec) || 60); return; }
        err.textContent = errorText(error);
        err.hidden = false;
        input.select();
      });
    });
    $("logout").addEventListener("click", function () {
      var b = $("logout");
      busyRun(b, function () {
        return api("auth/logout", "POST").then(function () { showLogin("已安全退出登录。"); });
      });
    });
  }

  // ================================================================== Overview
  function renderOverview(ctx) {
    return api("overview").then(function (data) {
      ctx.actions(refreshButton());
      var meta = $("build-meta");
      if (meta) meta.textContent = "v" + data.version + (data.revision ? " · " + String(data.revision).slice(0, 7) : "");
      return [kpiGrid(data), countsStrip(data), h("div", { class: "grid split" }, usageCard(data), fallbackCard(data))];
    });
  }
  function kpi(label, value, sub, extra) {
    return h("div", { class: "card kpi" }, h("div", { class: "kpi-label", text: label }), h("div", { class: "kpi-value" }, value), extra || null,
      sub ? h("div", { class: "kpi-sub" }, sub) : null);
  }
  function kpiGrid(d) {
    var polling = d.polling === true ? pill("正在接收", "success", true) : d.polling === false ? pill("已暂停", "warning") : pill("状态未知", "");
    var heap = d.memory || {};
    var mem = h("progress", { class: "meter", max: String(heap.heapTotal || 1), value: String(heap.heapUsed || 0), "aria-label": "堆内存使用比例" });
    return h("div", { class: "grid kpis" },
      kpi("Telegram 接收状态", polling, "最近心跳 " + (d.heartbeatAt ? fmtRelative(d.heartbeatAt) : "暂无记录")),
      kpi("运行时长", fmtDuration(d.uptimeSec), "启动于 " + fmtTime(Date.now() - d.uptimeSec * 1000)),
      kpi("内存占用", fmtBytes(heap.rss), "堆 " + fmtBytes(heap.heapUsed) + " / " + fmtBytes(heap.heapTotal), mem),
      kpi("当前版本", h("span", { class: "break" }, "v" + d.version),
        [d.revision ? h("span", { class: "mono", text: String(d.revision).slice(0, 7) }) : "开发版本", d.heartbeatAt ? " · 心跳 " + fmtTime(d.heartbeatAt) : ""]));
  }
  function countsStrip(d) {
    var c = d.counts || {};
    var items = [["会话", c.chats], ["消息", c.messages], ["记忆", c.memories], ["定时任务", c.jobs], ["模型供应商", c.providers]];
    return h("section", { class: "card counts", "aria-label": "数据统计" }, items.map(function (it) {
      return h("div", { class: "count" }, h("span", { class: "label", text: it[0] }), h("span", { class: "value", text: fmtNum(it[1]) }));
    }));
  }
  var RANGES = [["24h", "近 24 小时", "usage24h"], ["7d", "近 7 天", "usage7d"], ["30d", "近 30 天", "usage30d"]];
  function segmented(options, value, onChange, label) {
    var wrap = h("div", { class: "segmented", role: "group", "aria-label": label });
    options.forEach(function (o) {
      var b = h("button", { type: "button", text: o[1], "aria-pressed": o[0] === value ? "true" : "false" });
      b.addEventListener("click", function () {
        Array.prototype.forEach.call(wrap.children, function (x) { x.setAttribute("aria-pressed", "false"); });
        b.setAttribute("aria-pressed", "true");
        onChange(o[0]);
      });
      wrap.append(b);
    });
    return wrap;
  }
  function usageCard(d) {
    var body = h("div", { class: "stack" });
    var chartBox = h("div", { class: "stack" });
    function draw() {
      var range = RANGES.filter(function (r) { return r[0] === ui.usageRange; })[0] || RANGES[0];
      var u = d[range[2]] || { calls: 0, failures: 0, fallbackCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, bySlot: [], byModel: [] };
      var rate = u.calls ? ((u.calls - u.failures) / u.calls * 100).toFixed(1) + "%" : "—";
      var stats = [["调用次数", fmtNum(u.calls)], ["成功率", rate], ["输入 Token", fmtCompact(u.inputTokens)], ["输出 Token", fmtCompact(u.outputTokens)],
        ["缓存命中 Token", fmtCompact(u.cachedTokens)], ["保底模型调用", fmtNum(u.fallbackCalls)]];
      body.replaceChildren(
        h("div", { class: "stats" }, stats.map(function (st) {
          return h("div", { class: "stat" }, h("span", { class: "label", text: st[0] }), h("span", { class: "value", text: st[1] }));
        })),
        (u.bySlot || []).length ? h("div", { class: "badges" }, h("span", { class: "small muted", text: "按用途：" }), u.bySlot.map(function (b) {
          return badge(((SLOT_INFO[b.slot] && SLOT_INFO[b.slot].name) || b.slot) + " " + fmtNum(b.calls) + " 次", "");
        })) : null,
        table([
          { label: "供应商 / 模型", render: function (r) { return h("div", { class: "break" }, h("span", { class: "muted", text: r.providerId + " / " }), h("span", { class: "mono", text: r.modelId })); } },
          { label: "调用", cls: "num", render: function (r) { return fmtNum(r.calls); } },
          { label: "失败", cls: "num", render: function (r) { return r.failures ? h("span", { class: "badge danger", text: fmtNum(r.failures) }) : "0"; } },
          { label: "输入 Token", cls: "num", render: function (r) { return fmtNum(r.inputTokens); } },
          { label: "输出 Token", cls: "num", render: function (r) { return fmtNum(r.outputTokens); } },
          { label: "缓存", cls: "num", render: function (r) { return fmtNum(r.cachedTokens); } },
        ], u.byModel || [], "这段时间内还没有模型调用"));
    }
    function drawChart() {
      chartBox.replaceChildren(
        h("div", { class: "row between" },
          h("h3", { text: "近 30 天趋势" }),
          segmented([["tokens", "Token"], ["calls", "调用次数"]], ui.chartMetric, function (v) { ui.chartMetric = v; drawChart(); }, "图表指标")),
        trendChart(d.usageTrend || [], ui.chartMetric));
    }
    draw();
    drawChart();
    return card({
      title: "模型用量", desc: "按时间范围统计的调用与 Token 消耗",
      actions: segmented(RANGES.map(function (r) { return [r[0], r[1]]; }), ui.usageRange, function (v) { ui.usageRange = v; draw(); }, "统计范围"),
      body: [chartBox, body],
    });
  }
  function niceMax(v) {
    if (v <= 0) return 4;
    var p = Math.pow(10, Math.floor(Math.log10(v)));
    var steps = [1, 2, 2.5, 5, 10];
    for (var i = 0; i < steps.length; i++) if (steps[i] * p >= v) return steps[i] * p;
    return 10 * p;
  }
  function trendChart(trend, metric) {
    var byDate = {};
    trend.forEach(function (r) { byDate[r.date] = r; });
    var days = [];
    for (var i = 29; i >= 0; i--) {
      var key = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      days.push(byDate[key] || { date: key, calls: 0, tokens: 0, latencyMs: null });
    }
    var total = days.reduce(function (sum, x) { return sum + (Number(x[metric]) || 0); }, 0);
    if (!total) return emptyState("近 30 天暂无调用记录", "机器人开始调用模型后，这里会显示每日趋势。");
    var W = 720, H = 220, L = 52, R = 8, T = 12, B = 28;
    var pw = W - L - R, ph = H - T - B;
    var max = niceMax(Math.max.apply(null, days.map(function (x) { return Number(x[metric]) || 0; })));
    var col = pw / days.length;
    var bw = Math.max(4, col * 0.64);
    var svg = s("svg", { class: "chart", viewBox: "0 0 " + W + " " + H, role: "img",
      "aria-label": "近 30 天每日" + (metric === "tokens" ? " Token 用量" : "调用次数") + "柱状图" });
    for (var g = 0; g <= 4; g++) {
      var y = T + ph - ph * g / 4;
      svg.append(s("line", { class: "grid-line", x1: L, x2: W - R, y1: y, y2: y }));
      svg.append(s("text", { class: "axis-label", x: L - 8, y: y + 4, "text-anchor": "end" }, fmtCompact(max * g / 4)));
    }
    days.forEach(function (x, idx) {
      var v = Number(x[metric]) || 0;
      var bh = v ? Math.max(2, ph * v / max) : 1;
      var bx = L + idx * col + (col - bw) / 2;
      var tip = x.date + NL + "调用 " + fmtNum(x.calls) + " 次" + NL + "Token " + fmtNum(x.tokens) +
        (x.latencyMs !== null && x.latencyMs !== undefined ? NL + "平均延迟 " + fmtNum(x.latencyMs) + " ms" : "");
      svg.append(s("g", null,
        s("title", null, tip),
        s("rect", { class: "hit", x: L + idx * col, y: T, width: col, height: ph }),
        s("rect", { class: v ? "bar" : "bar zero", x: bx.toFixed(1), y: (T + ph - bh).toFixed(1), width: bw.toFixed(1), height: bh.toFixed(1), rx: 2 })));
      if (idx % 7 === 0 || idx === days.length - 1) {
        svg.append(s("text", { class: "axis-label", x: (L + idx * col + col / 2).toFixed(1), y: H - 8, "text-anchor": "middle" }, x.date.slice(5)));
      }
    });
    return h("div", { class: "chart-wrap" }, svg);
  }
  function fallbackCard(d) {
    var fb = d.fallback;
    var parts = [];
    if (!fb) {
      parts.push(emptyState("未启用保底模型", "主模型不可用时不会自动切换。"));
    } else {
      var modes = { auto: ["自动选择", "accent"], manual: ["手动指定", "info"], off: ["已关闭", ""] };
      var mode = modes[fb.mode] || [fb.mode, ""];
      parts.push(h("div", { class: "row between" },
        h("div", { class: "slot-model" }, h("span", { class: "provider", text: "当前保底模型" }),
          h("span", { class: "model", text: fb.providerId && fb.modelId ? fb.providerId + " / " + fb.modelId : "暂未找到可用模型" })),
        h("div", { class: "badges" }, badge(mode[0], mode[1]),
          fb.training === true ? badge("可能用于训练", "warning") : fb.training === false ? badge("不用于训练", "success") : null)));
      parts.push(kv([
        ["选定时间", fmtTime(fb.selectedAt)], ["最近检查", fmtTime(fb.checkedAt)],
        fb.note ? ["说明", fb.note, "break"] : null,
      ]));
      if ((fb.backups || []).length > 1) {
        parts.push(h("div", { class: "stack" }, h("h3", { text: "备用顺序" }), h("ol", { class: "small" }, fb.backups.map(function (b) {
          return h("li", { class: "mono", text: b.providerId + " / " + b.modelId });
        }))));
      }
      if ((fb.candidates || []).length) {
        var list = h("div", { class: "stack small", hidden: true }, fb.candidates.map(function (c) {
          return h("div", null, h("div", { class: "mono", text: c.providerId + " / " + c.modelId }), h("div", { class: "muted break", text: c.result }));
        }));
        var toggle = btn("查看候选检测结果（" + fb.candidates.length + "）", { size: "sm", tone: "ghost" });
        toggle.setAttribute("aria-expanded", "false");
        toggle.addEventListener("click", function () {
          list.hidden = !list.hidden;
          toggle.setAttribute("aria-expanded", list.hidden ? "false" : "true");
          toggle.textContent = list.hidden ? "查看候选检测结果（" + fb.candidates.length + "）" : "收起候选检测结果";
        });
        parts.push(h("div", { class: "stack" }, toggle, list));
      }
    }
    var cds = (d.cooldowns || []).filter(function (c) { return c.until > Date.now(); });
    parts.push(h("div", { class: "stack" }, h("h3", { text: "冷却中的模型" }),
      cds.length ? cds.map(function (c) {
        return h("div", { class: "row between" }, h("span", { class: "mono break", text: c.target }), badge(fmtRelative(c.until) + "恢复", "warning"));
      }) : h("div", { class: "row" }, pill("所有模型当前可用", "success"))));
    return card({ title: "保底与冷却", desc: "主模型出错时自动切换到备用模型", body: parts });
  }

  // ================================================================== Models
  function renderModels(ctx) {
    return Promise.all([api("providers"), state.presets ? Promise.resolve(state.presets) : api("presets")]).then(function (res) {
      var data = res[0];
      state.presets = res[1];
      ctx.actions(refreshButton(), btn("+ 添加供应商", { tone: "primary", onclick: function () { providerModal(null, ctx); } }));
      return [slotsSection(data, ctx), providersSection(data, ctx)];
    });
  }
  function findProvider(data, id) { return data.providers.filter(function (p) { return p.id === id; })[0]; }
  function slotsSection(data, ctx) {
    return h("section", { class: "section" },
      h("div", { class: "section-head" }, h("div", { class: "titles" }, h("h2", { text: "模型分配" }),
        h("div", { class: "desc", text: "机器人在不同场景下使用的模型。可以给每个用途单独选择供应商和模型。" }))),
      h("div", { class: "grid slots" }, MODEL_SLOTS.map(function (name) {
        var slot = data.slots.filter(function (x) { return x.slot === name; })[0];
        return slotCard(name, slot, data, ctx);
      })));
  }
  function slotCard(name, slot, data, ctx) {
    var info = SLOT_INFO[name];
    var probeBox = h("div");
    var provider = slot && findProvider(data, slot.providerId);
    var model = slot ? h("div", { class: "slot-model" }, h("span", { class: "provider", text: slot.providerId }), h("span", { class: "model", text: slot.modelId }))
      : h("div", { class: "slot-model empty" }, h("span", { class: "model", text: "尚未分配模型" }));
    var testBtn = btn("测试连通", { size: "sm" });
    testBtn.addEventListener("click", function () { runProbe(testBtn, probeBox, slot.providerId, slot.modelId); });
    return h("article", { class: "card slot-card" },
      h("div", { class: "card-body" },
        h("div", { class: "slot-role" }, h("span", { class: "name", text: info.name }), h("span", { class: "key", text: name })),
        h("div", { class: "small muted", text: info.desc }),
        model,
        slot ? h("div", { class: "badges" }, protocolBadge(slot.effectiveProtocol), visionBadge(slot.supportsVision),
          provider && !provider.enabled ? badge("供应商已停用", "danger") : null, !provider ? badge("供应商不存在", "danger") : null) : null,
        slot ? h("div", { class: "slot-params", text: "温度 " + slot.temperature + " · 最多 " + fmtNum(slot.maxTokens) + " Token · 超时 " + (slot.timeoutMs / 1000) + " 秒" }) : null,
        probeBox),
      h("div", { class: "card-foot btn-row" },
        btn(slot ? "修改" : "分配模型", { size: "sm", tone: slot ? "" : "primary", onclick: function () { slotModal(name, slot, data, ctx); } }),
        slot ? testBtn : null));
  }
  function slotModal(name, slot, data, ctx) {
    if (!data.providers.length) {
      openModal({ title: "分配模型", dismissable: true, body: emptyState("还没有供应商", "请先添加一个模型供应商，再为用途分配模型。",
        btn("+ 添加供应商", { tone: "primary", onclick: function () { document.querySelector("dialog[open]").close(); providerModal(null, ctx); } })) });
      return;
    }
    var info = SLOT_INFO[name];
    var providerSel = select(data.providers.map(function (p) { return [p.id, p.id + (p.enabled ? "" : "（已停用）")]; }), slot ? slot.providerId : data.providers[0].id);
    var listId = "slot-models-" + name;
    var datalist = h("datalist", { id: listId });
    var modelInput = h("input", { required: true, list: listId, value: slot ? slot.modelId : "", placeholder: "从目录选择或直接输入模型 ID", autocomplete: "off", spellcheck: "false" });
    var chips = h("div", { class: "chips" });
    var temp = h("input", { type: "number", min: "0", max: "2", step: "0.1", required: true, value: String(slot ? slot.temperature : 0.7) });
    var maxTok = h("input", { type: "number", min: "1", step: "1", required: true, value: String(slot ? slot.maxTokens : 4096) });
    var timeout = h("input", { type: "number", min: "0.1", max: "600", step: "0.1", required: true, value: String(slot ? slot.timeoutMs / 1000 : 60) });
    var probeBox = h("div");
    function syncModels() {
      var p = findProvider(data, providerSel.value);
      var models = (p && p.models) || [];
      datalist.replaceChildren();
      chips.replaceChildren();
      models.forEach(function (m) {
        datalist.append(h("option", { value: m.modelId, text: m.displayName || m.modelId }));
        if (!m.enabled) return;
        var chip = h("button", { class: "chip", type: "button", text: m.displayName ? m.displayName + " · " + m.modelId : m.modelId });
        chip.addEventListener("click", function () { modelInput.value = m.modelId; modelInput.focus(); });
        chips.append(chip);
      });
      if (!models.length) chips.append(h("span", { class: "small muted", text: "这个供应商的模型目录为空，可以直接输入模型 ID。" }));
    }
    providerSel.addEventListener("change", syncModels);
    syncModels();
    var testBtn = btn("测试连通", { size: "sm" });
    testBtn.addEventListener("click", function () { runProbe(testBtn, probeBox, providerSel.value, modelInput.value.trim()); });
    formModal({
      title: "分配模型 · " + info.name, desc: info.desc, wide: true, submitLabel: "保存分配",
      fields: [
        h("div", { class: "form-grid two" },
          field("供应商", providerSel),
          field("模型 ID", modelInput)),
        plainField("目录中的模型", chips, "点击即可填入。也可以输入目录以外的任意模型 ID。"),
        datalist,
        h("div", { class: "form-grid three" },
          field("温度", temp, "0 ~ 2，越高回答越发散"),
          field("最大输出 Token", maxTok),
          field("超时（秒）", timeout)),
        probeBox,
      ],
      footLeft: testBtn,
      onSubmit: function () {
        var body = {
          providerId: providerSel.value, modelId: modelInput.value.trim(),
          temperature: Number(temp.value), maxTokens: Math.round(Number(maxTok.value)), timeoutMs: Math.round(Number(timeout.value) * 1000),
        };
        return api("slots/" + name, "PUT", body).then(function () {
          toast("已更新「" + info.name + "」使用的模型。", "success");
          ctx.refresh();
        });
      },
    });
  }
  function providersSection(data, ctx) {
    var presetNames = {};
    ((state.presets && state.presets.presets) || []).forEach(function (p) { presetNames[p.id] = p.name; });
    return h("section", { class: "section" },
      h("div", { class: "section-head" }, h("div", { class: "titles" }, h("h2", { text: "供应商与模型目录" }),
        h("div", { class: "desc", text: "管理接口地址与密钥。多模型网关（如 OpenCode Go）可以在目录中保存多个模型并单独设置协议。" }))),
      data.providers.length ? h("div", { class: "stack" }, data.providers.map(function (p) { return providerCard(p, data, presetNames, ctx); }))
        : card({ body: emptyState("还没有添加供应商", "添加一个模型供应商后，就可以为各个用途分配模型。",
          btn("+ 添加供应商", { tone: "primary", onclick: function () { providerModal(null, ctx); } })) }));
  }
  function providerCard(p, data, presetNames, ctx) {
    var usedBy = data.slots.filter(function (x) { return x.providerId === p.id; }).map(function (x) { return (SLOT_INFO[x.slot] || {}).name || x.slot; });
    var toggle = switchButton(p.enabled, p.enabled ? "停用供应商" : "启用供应商", function (next) {
      if (p.baseUrl.indexOf("…") >= 0) { toast("请先编辑供应商并重新填写完整的接口地址。", "warning"); return false; }
      return api("providers", "POST", { id: p.id, protocol: p.protocol, baseUrl: p.baseUrl, enabled: next }).then(function () {
        toast(next ? "已启用 " + p.id : "已停用 " + p.id, "success");
        ctx.refresh();
      });
    });
    var del = btn("删除", { size: "sm", tone: "danger" });
    del.addEventListener("click", function () {
      if (usedBy.length) { toast("「" + usedBy.join("、") + "」仍在使用这个供应商，请先切换到其他模型。", "warning"); return; }
      confirmAction({
        title: "删除供应商 " + p.id + "？",
        message: "供应商的密钥和模型目录（" + p.models.length + " 个模型）会一并删除，且无法恢复。",
        confirmLabel: "删除",
        action: function () { return api("providers/" + encodeURIComponent(p.id), "DELETE"); },
      }).then(function (ok) { if (ok) { toast("已删除供应商 " + p.id, "success"); ctx.refresh(); } });
    });
    return h("article", { class: "card provider-card" },
      h("div", { class: "card-head" },
        h("div", { class: "titles" },
          h("div", { class: "row" }, h("span", { class: "id", text: p.id }), presetNames[p.id] ? h("span", { class: "small muted", text: presetNames[p.id] }) : null),
          h("div", { class: "badges" }, protocolBadge(p.protocol), p.enabled ? pill("已启用", "success") : pill("已停用", ""),
            usedBy.length ? badge("用于：" + usedBy.join("、"), "accent") : null)),
        h("div", { class: "btn-row" }, toggle,
          btn("编辑", { size: "sm", onclick: function () { providerModal(p, ctx); } }), del)),
      h("div", { class: "card-body" }, kv([
        ["接口地址", h("span", { class: "mono", text: p.baseUrl }), "break"],
        ["密钥", h("span", { class: "mono", text: p.apiKey })],
        (p.headerNames || []).length ? ["额外请求头", p.headerNames.join("、"), "break"] : null,
        ["更新时间", fmtTime(p.updatedAt)],
      ])),
      catalogSection(p, ctx));
  }
  function catalogSection(p, ctx) {
    var wrap = h("div", { class: "catalog" });
    var upstreamBox = h("div");
    var fetchBtn = btn("拉取上游模型", { size: "sm" });
    fetchBtn.addEventListener("click", function () {
      busyRun(fetchBtn, function () {
        return api("providers/" + encodeURIComponent(p.id) + "/models").then(function (r) {
          ui.upstream[p.id] = r;
          drawUpstream();
        });
      });
    });
    function drawUpstream() {
      var r = ui.upstream[p.id];
      if (!r) { upstreamBox.replaceChildren(); return; }
      var saved = {};
      p.models.forEach(function (m) { saved[m.modelId] = true; });
      var search = h("input", { type: "search", placeholder: "搜索上游模型…", value: ui.upstreamQuery[p.id] || "", "aria-label": "搜索上游模型" });
      var list = h("div", { class: "upstream-list" });
      function drawList() {
        var q = search.value.trim().toLowerCase();
        ui.upstreamQuery[p.id] = search.value;
        var rows = (r.upstream || []).filter(function (m) { return !q || m.id.toLowerCase().indexOf(q) >= 0; });
        list.replaceChildren();
        if (!rows.length) { list.append(h("div", { class: "empty small", text: q ? "没有匹配的模型" : "上游没有返回模型" })); return; }
        rows.forEach(function (m) {
          var add = saved[m.id] ? badge("已在目录", "success") : btn("添加到目录", { size: "sm" });
          if (!saved[m.id]) {
            add.addEventListener("click", function () {
              busyRun(add, function () {
                return api("providers/" + encodeURIComponent(p.id) + "/models", "POST", { modelId: m.id }).then(function () {
                  toast("已将 " + m.id + " 添加到目录", "success");
                  ctx.refresh();
                });
              });
            });
          }
          list.append(h("div", { class: "upstream-row" }, h("span", { class: "id", text: m.id }),
            h("div", { class: "badges" }, visionBadge(m.supportsVision), add)));
        });
      }
      search.addEventListener("input", drawList);
      var close = btn("收起", { size: "sm", tone: "ghost", onclick: function () { delete ui.upstream[p.id]; drawUpstream(); } });
      upstreamBox.replaceChildren(h("div", { class: "upstream" },
        h("div", { class: "row between" }, h("h3", { text: "上游可用模型（" + (r.upstream || []).length + "）" }), close),
        r.upstreamError ? callout("danger", "无法获取上游模型列表", r.upstreamError) : null,
        (r.upstream || []).length ? [search, list] : null));
      if ((r.upstream || []).length) drawList();
    }
    drawUpstream();
    wrap.append(
      h("div", { class: "catalog-head" },
        h("div", { class: "row" }, h("h3", { text: "模型目录" }), badge(String(p.models.length), "")),
        h("div", { class: "btn-row" }, fetchBtn, btn("+ 自定义模型", { size: "sm", onclick: function () { modelModal(p, null, ctx); } }))),
      upstreamBox);
    if (!p.models.length) {
      wrap.append(h("div", { class: "model-row" }, h("span", { class: "small muted", text: "目录为空。可以拉取上游模型一键添加，或手动添加自定义模型。" })));
    }
    p.models.forEach(function (m) { wrap.append(modelRow(p, m, ctx)); });
    return wrap;
  }
  function modelRow(p, m, ctx) {
    var probeBox = h("div");
    var testBtn = btn("测试", { size: "sm" });
    testBtn.addEventListener("click", function () { runProbe(testBtn, probeBox, p.id, m.modelId); });
    var del = btn("删除", { size: "sm", tone: "danger" });
    del.addEventListener("click", function () {
      confirmAction({
        title: "从目录删除 " + m.modelId + "？",
        message: "只会删除这条目录配置（别名、协议与看图设置），不会影响已经分配给用途的模型 ID。",
        confirmLabel: "删除",
        action: function () { return api("providers/" + encodeURIComponent(p.id) + "/models", "DELETE", { modelId: m.modelId }); },
      }).then(function (ok) { if (ok) { toast("已删除 " + m.modelId, "success"); ctx.refresh(); } });
    });
    var customUrl = m.effectiveBaseUrl && m.effectiveBaseUrl !== p.baseUrl;
    return h("div", { class: ["model-row", !m.enabled && "disabled"] },
      h("div", { class: "top" },
        h("div", { class: "ident" }, h("span", { class: "id", text: m.modelId }), m.displayName ? h("span", { class: "alias", text: m.displayName }) : null),
        h("div", { class: "btn-row" }, testBtn, btn("编辑", { size: "sm", onclick: function () { modelModal(p, m, ctx); } }), del)),
      h("div", { class: "badges" },
        protocolBadge(m.effectiveProtocol), m.protocol ? badge("协议已覆盖", "accent") : null,
        visionBadge(m.effectiveVision), m.supportsVision === null || m.supportsVision === undefined ? badge("自动识别", "") : null,
        m.enabled ? null : badge("已停用", "warning"),
        customUrl ? h("span", { class: "small muted mono break", text: m.effectiveBaseUrl }) : null),
      probeBox);
  }
  function modelModal(p, m, ctx) {
    var goUrls = (state.presets && state.presets.opencodeGoBaseUrls) || {};
    var isGo = p.id === "opencode-go";
    var idInput = h("input", { required: true, maxlength: "128", value: m ? m.modelId : "", disabled: Boolean(m), placeholder: "例如 kimi-k2 或 anthropic/claude-sonnet-4", spellcheck: "false", autocomplete: "off" });
    var alias = h("input", { maxlength: "128", value: m ? m.displayName : "", placeholder: "可选，方便识别的名字" });
    var protocol = select([["", "继承供应商默认（" + (PROTOCOL_LABELS[p.protocol] || p.protocol) + "）"]].concat(PROTOCOLS.map(function (x) { return [x, PROTOCOL_LABELS[x]]; })), m && m.protocol ? m.protocol : "");
    var baseUrl = h("input", { type: "url", value: m && m.baseUrl ? m.baseUrl : "", spellcheck: "false", autocomplete: "off" });
    var urlHint = h("span", { class: "hint" });
    var vision = select([["auto", "自动识别"], ["yes", "支持看图"], ["no", "仅文本"]],
      !m || m.supportsVision === null || m.supportsVision === undefined ? "auto" : m.supportsVision ? "yes" : "no");
    var enabled = checkRow("在目录中启用", m ? m.enabled : true);
    function syncUrl() {
      var proto = protocol.value;
      if (isGo && proto && goUrls[proto]) {
        baseUrl.placeholder = goUrls[proto];
        urlHint.textContent = "留空将自动使用 OpenCode Go 的对应地址：" + goUrls[proto];
        urlHint.className = "hint accent";
      } else {
        baseUrl.placeholder = p.baseUrl;
        urlHint.textContent = "留空则使用供应商的接口地址。";
        urlHint.className = "hint";
      }
    }
    protocol.addEventListener("change", syncUrl);
    syncUrl();
    formModal({
      title: m ? "编辑模型" : "添加自定义模型", desc: "供应商：" + p.id, wide: true,
      fields: [
        h("div", { class: "form-grid two" }, field("模型 ID", idInput, m ? "模型 ID 保存后不能修改" : null), field("显示名称", alias)),
        h("div", { class: "form-grid two" }, field("接口协议", protocol, "同一网关下不同厂商的模型可以使用不同协议"), field("看图能力", vision, "自动识别会根据模型名称判断")),
        field("接口地址（可选）", baseUrl, urlHint),
        enabled.row,
      ],
      onSubmit: function () {
        var v = vision.value;
        var body = {
          modelId: m ? m.modelId : idInput.value.trim(),
          displayName: alias.value.trim(),
          protocol: protocol.value || null,
          baseUrl: baseUrl.value.trim() || null,
          supportsVision: v === "auto" ? null : v === "yes",
          enabled: enabled.input.checked,
        };
        return api("providers/" + encodeURIComponent(p.id) + "/models", "POST", body).then(function () {
          toast(m ? "已更新 " + body.modelId : "已添加 " + body.modelId, "success");
          ctx.refresh();
        });
      },
    });
  }
  function providerModal(p, ctx) {
    var presets = (state.presets && state.presets.presets) || [];
    var presetSel = select([["", "自定义（手动填写）"]].concat(presets.map(function (x) { return [x.id, x.name]; })),
      p && presets.some(function (x) { return x.id === p.id; }) ? p.id : "");
    var hint = h("span", { class: "hint" });
    var idInput = h("input", { required: true, pattern: "[a-z0-9][a-z0-9-]{0,31}", maxlength: "32", value: p ? p.id : "", disabled: Boolean(p), placeholder: "例如 opencode-go", spellcheck: "false", autocomplete: "off" });
    var protocol = select(PROTOCOLS.map(function (x) { return [x, PROTOCOL_LABELS[x]]; }), p ? p.protocol : "openai");
    var baseUrl = h("input", { type: "url", required: true, value: p ? p.baseUrl : "", placeholder: "https://…", spellcheck: "false", autocomplete: "off" });
    var apiKey = h("input", { type: "password", required: !p, autocomplete: "new-password", spellcheck: "false",
      placeholder: p ? "留空则保留当前密钥（" + p.apiKey + "）" : "粘贴 API 密钥" });
    var enabled = checkRow("启用这个供应商", p ? p.enabled : true);
    var lastAuto = "";
    function applyPreset(fill) {
      var preset = presets.filter(function (x) { return x.id === presetSel.value; })[0];
      hint.textContent = preset ? (PRESET_HINTS[preset.id] || preset.note) : "填写任意兼容 OpenAI / Anthropic / Gemini 协议的接口。";
      if (!preset || !fill) return;
      if (!p && (!idInput.value || idInput.value === lastAuto)) { idInput.value = preset.id; lastAuto = preset.id; }
      protocol.value = preset.protocol;
      baseUrl.value = preset.baseUrl;
    }
    presetSel.addEventListener("change", function () { applyPreset(true); });
    applyPreset(false);
    formModal({
      title: p ? "编辑供应商 " + p.id : "添加供应商", wide: true,
      fields: [
        field("预设", presetSel, hint),
        h("div", { class: "form-grid two" },
          field("供应商 ID", idInput, p ? "ID 保存后不能修改" : "小写字母、数字和短横线，最多 32 个字符"),
          field("接口协议", protocol)),
        field("接口地址", baseUrl, p && p.baseUrl.indexOf("…") >= 0 ? "地址中包含已隐藏的密钥，请重新填写完整地址。" : null),
        field("API 密钥", apiKey, p ? "密钥只会保存，不会再显示。" : "密钥保存后只显示首尾几位。"),
        enabled.row,
      ],
      onSubmit: function () {
        var body = { id: p ? p.id : idInput.value.trim(), protocol: protocol.value, baseUrl: baseUrl.value.trim(), enabled: enabled.input.checked };
        if (apiKey.value.trim()) body.apiKey = apiKey.value.trim();
        return api("providers", "POST", body).then(function () {
          toast(p ? "已保存供应商 " + body.id : "已添加供应商 " + body.id, "success");
          ctx.refresh();
        });
      },
    });
  }

  // ================================================================== Chats & memory
  var MEMORY_TABS = [["memories", "记忆管理"], ["summaries", "会话摘要"], ["persona", "人设配置"], ["access", "群组与权限"]];
  function renderMemoryPage(ctx) {
    var sub = MEMORY_TABS.some(function (t) { return t[0] === ctx.sub; }) ? ctx.sub : "memories";
    var tabs = h("nav", { class: "tabs", role: "tablist", "aria-label": "群组与记忆" }, MEMORY_TABS.map(function (t) {
      return h("a", { class: "tab", role: "tab", href: "#/memory/" + t[0], "aria-selected": t[0] === sub ? "true" : "false", text: t[1] });
    }));
    var loader = { memories: memoriesTab, summaries: summariesTab, persona: personaTab, access: accessTab }[sub];
    return loader(ctx).then(function (content) { return [tabs, content]; });
  }
  function chatTitle(chats, chatId) {
    var c = chats.filter(function (x) { return x.chatId === chatId; })[0];
    return c ? (c.title || (c.username ? "@" + c.username : "会话 " + chatId)) : "会话 " + chatId;
  }
  function scopeLabel(chats, key) {
    if (key === "global") return "全局约定";
    var c = chats.filter(function (x) { return x.scopeKey === key; })[0];
    return c ? (c.title || key) : key;
  }

  function memoriesTab(ctx) {
    return Promise.all([api("chats").catch(function () { return { chats: [], acl: [] }; })]).then(function (r) {
      var chats = r[0].chats || [];
      var scopes = [["global", "全局约定（对所有群组生效）"]].concat(chats.filter(function (c) { return c.scopeKey; }).map(function (c) {
        return [c.scopeKey, (c.title || c.scopeKey) + " · " + (CHAT_TYPES[c.chatType] || c.chatType)];
      }));
      if (!scopes.some(function (x) { return x[0] === ui.memScope; })) ui.memScope = "global";
      return api("memories?scope=" + encodeURIComponent(ui.memScope) + "&limit=200").then(function (res) {
        var memories = res.memories || [];
        ctx.actions(refreshButton(), btn("+ 新增记忆", { tone: "primary", onclick: function () { memoryModal(null, chats, ctx); } }));
        var scopeSel = select(scopes, ui.memScope);
        scopeSel.setAttribute("aria-label", "记忆范围");
        scopeSel.addEventListener("change", function () { ui.memScope = scopeSel.value; ctx.refresh(); });
        var search = h("input", { type: "search", class: "grow", placeholder: "搜索记忆内容…", value: ui.memQuery, "aria-label": "搜索记忆" });
        var listBox = h("div", { class: "list" });
        var countText = h("span", { class: "small muted" });
        var pills = h("div", { class: "filter-pills", role: "group", "aria-label": "按分类筛选" });
        [["all", "全部"]].concat(Object.keys(CATEGORY_LABELS).map(function (k) { return [k, CATEGORY_LABELS[k]]; })).forEach(function (c) {
          var n = c[0] === "all" ? memories.length : memories.filter(function (m) { return m.category === c[0]; }).length;
          var b = h("button", { type: "button", "aria-pressed": ui.memCat === c[0] ? "true" : "false", text: c[1] + " " + n });
          b.addEventListener("click", function () {
            ui.memCat = c[0];
            Array.prototype.forEach.call(pills.children, function (x) { x.setAttribute("aria-pressed", x === b ? "true" : "false"); });
            drawList();
          });
          pills.append(b);
        });
        function drawList() {
          var q = search.value.trim().toLowerCase();
          ui.memQuery = search.value;
          var rows = memories.filter(function (m) {
            return (ui.memCat === "all" || m.category === ui.memCat) && (!q || m.fact.toLowerCase().indexOf(q) >= 0);
          });
          countText.textContent = "显示 " + rows.length + " / " + memories.length + " 条";
          listBox.replaceChildren();
          if (!rows.length) {
            listBox.append(memories.length ? emptyState("没有符合条件的记忆", "试试更换分类或搜索词。")
              : emptyState("这里还没有记忆", ui.memScope === "global" ? "全局约定会应用到所有群组，最多保存 10 条。" : "机器人在这个会话中学到的内容会显示在这里。"));
            return;
          }
          rows.forEach(function (m) { listBox.append(memoryItem(m, chats, ctx)); });
        }
        search.addEventListener("input", drawList);
        drawList();
        return h("div", { class: "stack" },
          h("div", { class: "toolbar" }, scopeSel, search),
          h("div", { class: "row between" }, pills, countText),
          card({ body: listBox, flush: true }));
      });
    });
  }
  function memoryItem(m, chats, ctx) {
    var expired = m.expiresAt && m.expiresAt < Date.now();
    var scopeQ = "?scope=" + encodeURIComponent(ui.memScope);
    var del = btn("删除", { size: "sm", tone: "danger" });
    del.addEventListener("click", function () {
      confirmAction({
        title: "删除这条记忆？", message: m.fact.length > 140 ? m.fact.slice(0, 140) + "…" : m.fact, confirmLabel: "删除",
        action: function () { return api("memories/" + m.id + scopeQ, "DELETE"); },
      }).then(function (ok) { if (ok) { toast("已删除记忆", "success"); ctx.refresh(); } });
    });
    return h("div", { class: "list-item" },
      h("div", { class: "main-col" },
        h("div", { class: "text", text: m.fact }),
        h("div", { class: "meta" },
          badge(CATEGORY_LABELS[m.category] || m.category, CATEGORY_TONE[m.category]),
          m.pinned ? badge("置顶", "accent") : null,
          m.expiresAt ? (expired ? badge("已过期", "danger") : badge(fmtRelative(m.expiresAt) + "过期", "warning")) : null,
          m.targetUserId ? h("span", { text: "仅针对用户 " + m.targetUserId }) : null,
          h("span", { text: (m.updatedAt ? "更新于 " + fmtTime(m.updatedAt) : "创建于 " + fmtTime(m.createdAt)) }))),
      h("div", { class: "side-col" }, btn("编辑", { size: "sm", onclick: function () { memoryModal(m, chats, ctx); } }), del));
  }
  function memoryModal(m, chats, ctx) {
    var fact = h("textarea", { required: true, maxlength: "16000", rows: "5", value: m ? m.fact : "", placeholder: "例如：本群禁止发送广告链接" });
    var cat = select(Object.keys(CATEGORY_LABELS).map(function (k) { return [k, CATEGORY_LABELS[k]]; }), m ? m.category : "fact");
    var pinned = checkRow("置顶（每次对话都会参考）", m ? m.pinned : false);
    var expires = h("input", { type: "datetime-local", value: m ? toLocalInput(m.expiresAt) : "" });
    var scope = ui.memScope;
    formModal({
      title: m ? "编辑记忆" : "新增记忆", desc: "保存到：" + scopeLabel(chats, scope),
      fields: [
        field("内容", fact),
        h("div", { class: "form-grid two" }, field("分类", cat), field("过期时间", expires, "留空表示永不过期")),
        pinned.row,
      ],
      onSubmit: function () {
        var exp = fromLocalInput(expires.value);
        var body = { fact: fact.value.trim(), category: cat.value, pinned: pinned.input.checked };
        if (!body.fact) throw new ApiError(400, "请填写记忆内容。");
        var q = "?scope=" + encodeURIComponent(scope);
        var req;
        if (m) { body.expiresAt = exp; req = api("memories/" + m.id + q, "PATCH", body); }
        else { body.scopeKey = scope; if (exp) body.expiresAt = exp; req = api("memories" + q, "POST", body); }
        return req.then(function () { toast(m ? "已更新记忆" : "已新增记忆", "success"); ctx.refresh(); });
      },
    });
  }

  function summariesTab(ctx) {
    return Promise.all([api("summaries?limit=200"), api("chats").catch(function () { return { chats: [] }; })]).then(function (r) {
      var data = r[0];
      var chats = r[1].chats || [];
      ctx.actions(refreshButton());
      if (!data.available) return card({ body: emptyState("会话摘要未启用", "当前运行环境没有提供会话摘要服务。") });
      var list = data.summaries || [];
      if (!list.length) return card({ body: emptyState("还没有会话摘要", "群聊消息积累到一定数量后，机器人会自动生成滚动摘要。") });
      return card({ flush: true, body: h("div", { class: "list" }, list.map(function (sm) {
        var text = h("div", { class: "text clamp", text: sm.summary });
        var more = sm.summary.length > 240 ? btn("展开全文", { size: "sm", tone: "ghost" }) : null;
        if (more) more.addEventListener("click", function () {
          var open = text.classList.toggle("clamp");
          more.textContent = open ? "展开全文" : "收起";
        });
        var del = data.deletable ? btn("清空摘要", { size: "sm", tone: "danger" }) : null;
        if (del) del.addEventListener("click", function () {
          confirmAction({
            title: "清空这条会话摘要？",
            message: "「" + chatTitle(chats, sm.chatId) + " · " + threadLabel(sm.threadId) + "」的摘要会被删除，机器人之后会根据新消息重新生成。",
            confirmLabel: "清空",
            action: function () { return api("summaries", "DELETE", { chatId: sm.chatId, threadId: sm.threadId }); },
          }).then(function (ok) { if (ok) { toast("已清空摘要", "success"); ctx.refresh(); } });
        });
        return h("div", { class: "list-item" },
          h("div", { class: "main-col" },
            h("div", { class: "row" }, h("h3", { text: chatTitle(chats, sm.chatId) }), badge(threadLabel(sm.threadId), sm.threadId ? "info" : "")),
            text,
            h("div", { class: "meta" }, h("span", { text: "已汇总 " + fmtNum(sm.msgCount) + " 条消息" }), h("span", { text: "更新于 " + fmtTime(sm.updatedAt) }), more)),
          h("div", { class: "side-col" },
            data.editable ? btn("编辑", { size: "sm", onclick: function () { summaryModal(sm, chats, ctx); } }) : null, del));
      })) });
    });
  }
  function threadLabel(id) { return id ? "话题 #" + id : "主群"; }
  function summaryModal(sm, chats, ctx) {
    var text = h("textarea", { class: "tall", required: true, maxlength: "32000", value: sm.summary });
    formModal({
      title: "编辑会话摘要", desc: chatTitle(chats, sm.chatId) + " · " + threadLabel(sm.threadId), wide: true,
      fields: [field("摘要内容", text, "机器人会在后续对话中参考这段摘要。")],
      onSubmit: function () {
        return api("summaries", "PUT", { chatId: sm.chatId, threadId: sm.threadId, summary: text.value.trim(), updatedAt: sm.updatedAt }).then(function () {
          toast("已保存摘要", "success");
          ctx.refresh();
        });
      },
    });
  }

  function personaTab(ctx) {
    return api("persona").then(function (data) {
      ctx.actions(refreshButton());
      var saved = data.persona || "";
      var text = h("textarea", { class: "tall", maxlength: "32000", value: saved, "aria-label": "人设内容", spellcheck: "false" });
      var counter = h("span", { class: "small muted num" });
      var dirty = h("span", { class: "badge warning", text: "有未保存的修改", hidden: true });
      var save = btn("保存人设", { tone: "primary" });
      var reset = btn("撤销修改", { tone: "ghost" });
      function sync() {
        var changed = text.value !== saved;
        counter.textContent = fmtNum(text.value.length) + " / 32,000 字";
        dirty.hidden = !changed;
        save.disabled = !changed || !text.value.trim();
        reset.disabled = !changed;
      }
      text.addEventListener("input", sync);
      reset.addEventListener("click", function () { text.value = saved; sync(); });
      save.addEventListener("click", function () {
        busyRun(save, function () {
          return api("persona", "PUT", { persona: text.value.trim() }).then(function (r) {
            saved = r.persona; text.value = saved; toast("人设已保存，将用于之后的对话。", "success");
          });
        }).then(sync);
      });
      sync();
      return card({
        title: "机器人人设", desc: "描述机器人的身份、语气与行为准则。修改会应用到之后的所有对话。",
        body: [text, h("div", { class: "row between" }, h("div", { class: "row" }, counter, dirty), h("div", { class: "btn-row" }, reset, save))],
      });
    });
  }

  function subjectLabel(rule) {
    return rule.subjectType === "role" ? (ROLE_LABELS[rule.subjectId] || rule.subjectId) : "用户 " + rule.subjectId;
  }
  function accessTab(ctx) {
    return api("chats").then(function (data) {
      var chats = data.chats || [];
      var acl = data.acl || [];
      ctx.actions(refreshButton(), btn("+ 授予权限", { tone: "primary", onclick: function () { grantModal(chats, ctx); } }));
      var chatTable = table([
        { label: "名称", render: function (c) { return h("div", null, h("div", { text: c.title || "（未命名）" }), c.username ? h("div", { class: "small muted", text: "@" + c.username }) : null); } },
        { label: "类型", render: function (c) { return badge(CHAT_TYPES[c.chatType] || c.chatType, ""); } },
        { label: "状态", render: function (c) { return c.isMember ? pill("机器人在群内", "success") : pill("已不在群内", ""); } },
        { label: "最近消息", cls: "num", render: function (c) { return c.lastMessageAt ? fmtRelative(c.lastMessageAt) : "—"; } },
        { label: "范围标识", render: function (c) { return c.scopeKey ? h("span", { class: "mono small", text: c.scopeKey }) : "—"; } },
      ], chats, "机器人还没有加入任何群组");
      var aclTable = table([
        { label: "群组", render: function (r) { return scopeLabel(chats, r.scopeKey); } },
        { label: "对象", render: function (r) { return subjectLabel(r); } },
        { label: "权限", render: function (r) { return h("div", { class: "badges" }, r.capabilities.map(function (c) { return badge(CAP_LABELS[c] || c, "accent"); })); } },
        { label: "授予时间", cls: "num", render: function (r) { return fmtTime(r.createdAt); } },
        { label: "", cls: "actions", render: function (r) {
          var b = btn("撤销", { size: "sm", tone: "danger" });
          b.addEventListener("click", function () {
            confirmAction({
              title: "撤销权限？", message: "将撤销「" + scopeLabel(chats, r.scopeKey) + "」中" + subjectLabel(r) + "的全部授权。", confirmLabel: "撤销",
              action: function () {
                return api("acl", "DELETE", { scopeKey: r.scopeKey, subject: r.subjectType === "user" ? Number(r.subjectId) : r.subjectId });
              },
            }).then(function (ok) { if (ok) { toast("已撤销权限", "success"); ctx.refresh(); } });
          });
          return b;
        } },
      ], acl, "还没有额外授权。默认只有机器人主人可以管理。");
      return h("div", { class: "stack" },
        card({ title: "群组列表", desc: "机器人已知的群组、频道与私聊", body: chatTable, flush: true }),
        card({ title: "权限规则", desc: "允许指定成员在某个群组中使用机器人功能", body: aclTable, flush: true }));
    });
  }
  function grantModal(chats, ctx) {
    var options = chats.filter(function (c) { return c.scopeKey && c.chatType !== "private"; });
    if (!options.length) {
      openModal({ title: "授予权限", dismissable: true, body: emptyState("没有可授权的群组", "机器人加入群组后才能为成员授权。") });
      return;
    }
    var scope = select(options.map(function (c) { return [c.scopeKey, (c.title || c.scopeKey) + " · " + (CHAT_TYPES[c.chatType] || c.chatType)]; }));
    var kind = "tg_admin";
    var userId = h("input", { type: "number", min: "1", step: "1", placeholder: "Telegram 用户 ID", disabled: true });
    var radios = h("div", { class: "radio-group", role: "radiogroup" }, [["tg_admin", "群管理员"], ["everyone", "所有成员"], ["user", "指定用户"]].map(function (o) {
      var input = h("input", { type: "radio", name: "subject", value: o[0], checked: o[0] === kind });
      input.addEventListener("change", function () { kind = o[0]; userId.disabled = kind !== "user"; userId.required = kind === "user"; if (kind === "user") userId.focus(); });
      return h("label", { class: "check-row" }, input, h("span", { text: o[1] }));
    }));
    var caps = Object.keys(CAP_LABELS).map(function (k) { var c = checkRow(CAP_LABELS[k] + "（" + k + "）", k === "chat"); c.key = k; return c; });
    formModal({
      title: "授予权限", submitLabel: "授予",
      fields: [
        field("群组", scope),
        plainField("授予对象", h("div", { class: "stack" }, radios, userId)),
        plainField("权限", h("div", { class: "check-list" }, caps.map(function (c) { return c.row; })), "对话：可以与机器人聊天；群管理：可让机器人执行管理操作；分配权限：可为他人授权；定时任务：可创建定时任务。"),
      ],
      onSubmit: function () {
        var chosen = caps.filter(function (c) { return c.input.checked; }).map(function (c) { return c.key; });
        if (!chosen.length) throw new ApiError(400, "请至少选择一项权限。");
        var subject = kind === "user" ? Number(userId.value) : kind;
        if (kind === "user" && !(subject > 0)) throw new ApiError(400, "请填写有效的 Telegram 用户 ID。");
        return api("acl", "PUT", { scopeKey: scope.value, subject: subject, capabilities: chosen }).then(function () {
          toast("已授予权限", "success");
          ctx.refresh();
        });
      },
    });
  }

  // ================================================================== Plugins
  function renderPlugins(ctx) {
    return Promise.all([api("plugins"), api("playbooks").catch(function () { return { playbooks: [] }; })]).then(function (r) {
      var plugins = r[0].plugins || [];
      var playbooks = r[1].playbooks || [];
      ctx.actions(refreshButton());
      if (!plugins.length) return card({ body: emptyState("没有可管理的插件", "当前运行模式未加载插件管理器。") });
      return h("div", { class: "grid cards" }, plugins.map(function (p) { return pluginCard(p, playbooks, ctx); }));
    });
  }
  function pluginStatus(p) {
    if (p.active) return pill("运行中", "success", true);
    if (p.enabled) return pill(p.error ? "启动失败" : "未运行", "danger");
    return pill("已停用", "");
  }
  function pluginCard(p, playbooks, ctx) {
    var toggle = switchButton(p.enabled, p.enabled ? "停用插件" : "启用插件", function (next) {
      if (p.id === "web-admin" && !next) {
        confirmAction({
          title: "关闭管理后台？",
          message: "关闭后此页面会立即断开，之后需要通过机器人命令或配置重新启用管理后台。",
          confirmLabel: "确认关闭",
          action: function () { return api("plugins/web-admin/toggle", "POST", { enabled: false, confirmSelfDisable: true }); },
        }).then(function (ok) { if (ok) showLogin("管理后台已关闭，本页面将无法继续使用。"); });
        return false;
      }
      return api("plugins/" + encodeURIComponent(p.id) + "/toggle", "POST", { enabled: next }).then(function (res) {
        toast((next ? "已启用 " : "已停用 ") + p.name, res.error ? "warning" : "success");
        ctx.refresh();
      });
    });
    var editor = pluginEditor(p, playbooks, ctx);
    return h("article", { class: "card" },
      h("div", { class: "card-head" },
        h("div", { class: "titles" }, h("h2", { text: p.name }), h("span", { class: "desc mono", text: p.id })),
        h("div", { class: "row" }, pluginStatus(p), toggle)),
      p.error || p.id === "web-admin" || editor ? h("div", { class: "card-body" },
        p.error ? callout("danger", "插件出现错误", p.error) : null,
        p.id === "web-admin" ? callout("info", "这是当前正在使用的管理后台", "关闭它会让本页面立即断开。") : null,
        editor) : null);
  }
  function pluginEditor(p, playbooks, ctx) {
    if (!p.config) return null;
    var rows = [];
    var read;
    if (p.id === "channel-telegram") {
      var polling = switchButton(p.config.polling !== false, "接收 Telegram 消息");
      var runner = switchButton(p.config.runner !== false, "定时清理与心跳维护");
      rows.push(switchRow("接收 Telegram 消息", "关闭后机器人将不再接收群聊与私聊消息。", polling));
      rows.push(switchRow("定时清理与心跳维护", "处理入群验证超时、数据清理并记录运行心跳。", runner));
      read = function () { return { polling: switchValue(polling), runner: switchValue(runner) }; };
    } else if (p.id === "playbooks-builtin") {
      var disabled = p.config.disabled || [];
      var known = playbooks.slice();
      disabled.forEach(function (id) { if (!known.some(function (x) { return x.id === id; })) known.push({ id: id, title: id, description: "当前已停用" }); });
      if (!known.length) return h("div", { class: "small muted", text: "当前没有内置任务模板。" });
      var switches = known.map(function (pb) {
        var sw = switchButton(disabled.indexOf(pb.id) < 0, pb.title);
        rows.push(switchRow(pb.title, null, sw, pb.id, pb.description));
        return { id: pb.id, sw: sw };
      });
      read = function () { return { disabled: switches.filter(function (x) { return !switchValue(x.sw); }).map(function (x) { return x.id; }) }; };
    } else {
      return null;
    }
    var save = btn("保存设置", { tone: "primary", size: "sm" });
    save.addEventListener("click", function () {
      busyRun(save, function () {
        return api("plugins/" + encodeURIComponent(p.id) + "/config", "PUT", { config: read() }).then(function () {
          toast("已保存 " + p.name + " 的设置", "success");
          ctx.refresh();
        });
      });
    });
    return h("div", { class: "stack" }, h("h3", { text: "设置" }), h("div", null, rows), h("div", { class: "btn-row end" }, save));
  }
  function switchRow(title, desc, sw, id, extra) {
    return h("div", { class: "switch-row" },
      h("div", { class: "text" }, h("span", { class: "title" }, title, id ? h("span", { class: "small muted mono", text: "  " + id }) : null),
        desc || extra ? h("span", { class: "desc", text: desc || extra }) : null),
      sw);
  }

  // ================================================================== Jobs
  function renderJobs(ctx) {
    return Promise.all([
      api("jobs"),
      api("chats").catch(function () { return { chats: [] }; }),
      api("playbooks").catch(function () { return { playbooks: [] }; }),
    ]).then(function (r) {
      var jobs = r[0].jobs || [];
      var chats = r[1].chats || [];
      var playbooks = r[2].playbooks || [];
      ctx.actions(refreshButton());
      if (!jobs.length) return card({ body: emptyState("还没有定时任务", "在 Telegram 中让机器人创建定时任务后，会显示在这里。") });
      var active = jobs.filter(function (j) { return j.enabled; }).length;
      return h("div", { class: "stack" },
        h("div", { class: "row" }, badge("共 " + jobs.length + " 项", ""), badge(active + " 项已启用", "success")),
        card({ flush: true, body: h("div", { class: "list" }, jobs.map(function (j) { return jobItem(j, chats, playbooks, ctx); })) }));
    });
  }
  function playbookTitle(playbooks, id) {
    var pb = playbooks.filter(function (x) { return x.id === id; })[0];
    return pb ? pb.title : id;
  }
  function jobItem(j, chats, playbooks, ctx) {
    var toggle = switchButton(j.enabled, j.enabled ? "暂停任务" : "启用任务", function (next) {
      return api("jobs/" + encodeURIComponent(j.id) + "/toggle", "POST", { enabled: next }).then(function () {
        toast(next ? "已启用「" + j.title + "」" : "已暂停「" + j.title + "」", "success");
        ctx.refresh();
      });
    });
    var run = btn("立即运行", { size: "sm", disabled: !j.enabled, title: j.enabled ? "" : "请先启用任务" });
    run.addEventListener("click", function () {
      busyRun(run, function () {
        return api("jobs/" + encodeURIComponent(j.id) + "/run", "POST").then(function () { toast("已开始运行「" + j.title + "」", "success"); });
      });
    });
    var schedule = j.cronExpr ? h("span", null, "周期 ", h("code", { text: j.cronExpr })) : j.runAt ? h("span", { text: "单次 · " + fmtTime(j.runAt) }) : h("span", { text: "内置周期" });
    return h("div", { class: "list-item" },
      h("div", { class: "main-col" },
        h("div", { class: "row" }, h("h3", { text: j.title }),
          badge(JOB_KINDS[j.jobKind] || j.jobKind, "accent"),
          j.playbookId ? badge(playbookTitle(playbooks, j.playbookId), "info") : null,
          j.enabled ? pill("已启用", "success") : pill("已暂停", ""),
          j.failCount ? badge("连续失败 " + j.failCount + " 次", "danger") : null),
        h("div", { class: "meta" },
          h("span", { text: "发送到 " + chatTitle(chats, j.targetChatId) }), schedule,
          h("span", { text: "下次运行 " + (j.nextRunAt ? fmtTime(j.nextRunAt) + "（" + fmtRelative(j.nextRunAt) + "）" : "—") }),
          h("span", { text: "上次运行 " + (j.lastRunAt ? fmtTime(j.lastRunAt) : "从未运行") })),
        j.lastError ? h("div", { class: "small break", role: "note" }, badge("最近错误", "danger"), " ", j.lastError) : null),
      h("div", { class: "side-col" }, toggle, run,
        j.playbookId ? btn("试跑预览", { size: "sm", onclick: function () { previewModal(j); } }) : null,
        btn("记录与状态", { size: "sm", onclick: function () { historyModal(j); } })));
  }
  function previewModal(j) {
    var controller = new AbortController();
    var ctl = openModal({ title: "试跑预览 · " + j.title, desc: "只生成报告预览，不会发送消息，也不会更新状态基线。", wide: true, dismissable: true,
      body: h("div", { class: "loading-line" }, h("span", { class: "spinner" }), "正在采集数据并生成报告，可能需要一两分钟…"),
      onClose: function () { controller.abort(); } });
    api("jobs/" + encodeURIComponent(j.id) + "/run", "POST", { dryRun: true }, { signal: controller.signal }).then(function (r) {
      var st = RUN_STATUS[r.status] || [r.status, ""];
      var gaps = r.coverageGaps || [];
      ctl.setBody([
        h("div", { class: "row" }, pill(st[0], st[1]), r.summary ? h("span", { class: "break", text: r.summary }) : null),
        gaps.length ? callout("warning", "部分数据未能覆盖（" + gaps.length + "）", null,
          h("ul", { class: "small" }, gaps.map(function (g) { return h("li", { text: g.area + (g.reason ? "：" + g.reason : "") }); }))) : null,
        r.markdown ? h("div", { class: "stack" }, h("h3", { text: "报告内容" }), h("pre", { class: "code report", text: r.markdown }))
          : emptyState("本次没有需要发送的报告", "数据与上次相比没有变化，或者没有发现需要报告的内容。"),
      ]);
    }, function (err) {
      if (err && err.name === "AbortError") return;
      if (err && err.silent) return;
      ctl.setBody(callout("danger", "试跑失败", errorText(err)));
    });
  }
  function historyModal(j) {
    var ctl = openModal({ title: "记录与状态 · " + j.title, wide: true, dismissable: true,
      body: h("div", { class: "loading-line" }, h("span", { class: "spinner" }), "正在加载…") });
    function load() {
      var base = "jobs/" + encodeURIComponent(j.id);
      return Promise.all([api(base + "/runs?limit=30"), api(base + "/state")]).then(function (r) {
        var runs = r[0].runs || [];
        var st = r[1].state;
        var reset = st ? btn("重置状态基线", { size: "sm", tone: "danger" }) : null;
        if (reset) reset.addEventListener("click", function () {
          confirmAction({
            title: "重置状态基线？",
            message: "下次运行会把所有内容当作新内容重新报告一次。运行记录不受影响。",
            confirmLabel: "重置",
            action: function () { return api(base + "/state", "DELETE"); },
          }).then(function (ok) { if (ok) { toast("已重置状态基线", "success"); load(); } });
        });
        ctl.setBody([
          h("section", { class: "stack" },
            h("div", { class: "row between" }, h("h3", { text: "状态基线" }), reset),
            st ? [kv([
              ["任务模板", st.playbookId], ["结构版本", String(st.schemaVersion)],
              ["上次成功", fmtTime(st.lastSuccessfulRunAt)], ["更新时间", fmtTime(st.updatedAt)],
            ]), h("pre", { class: "code", text: JSON.stringify(st.state, null, 2) })]
              : h("div", { class: "small muted", text: "暂无状态基线。任务下次成功运行后会自动建立。" })),
          h("section", { class: "stack" },
            h("h3", { text: "运行记录（最近 " + runs.length + " 次）" }),
            runs.length ? h("div", { class: "timeline" }, runs.map(function (run) {
              var rs = RUN_STATUS[run.status] || [run.status, ""];
              var gaps = run.coverageGaps || [];
              return h("div", { class: "tl-item" },
                h("span", { class: ["tl-dot", run.status] }),
                h("div", { class: "tl-body" },
                  h("div", { class: "row" }, pill(rs[0], rs[1]), h("span", { class: "small muted num", text: fmtTime(run.startedAt) + " · 用时 " + fmtDuration((run.finishedAt - run.startedAt) / 1000) })),
                  run.summary ? h("div", { class: "break", text: run.summary }) : null,
                  run.error ? h("div", { class: "small break", role: "note" }, badge("错误", "danger"), " ", run.error) : null,
                  gaps.length ? h("div", { class: "small muted", text: "未覆盖：" + gaps.map(function (g) { return (g && g.area) || String(g); }).join("、") }) : null));
            })) : h("div", { class: "small muted", text: "还没有运行记录。" })),
        ]);
      }).catch(function (err) {
        if (err && err.silent) return;
        ctl.setBody(callout("danger", "加载失败", errorText(err)));
      });
    }
    load();
  }

  // ================================================================== Vault
  function renderVault(ctx) {
    return Promise.all([api("secrets"), api("playbooks").catch(function () { return { playbooks: [] }; })]).then(function (r) {
      var data = r[0];
      var playbooks = r[1].playbooks || [];
      var add = btn("+ 添加凭据", { tone: "primary", disabled: !data.configured, onclick: function () { secretModal(null, playbooks, ctx); } });
      ctx.actions(refreshButton(), add);
      var secrets = data.secrets || [];
      return h("div", { class: "stack" },
        data.configured ? callout("info", "只写不读", "凭据加密保存，保存后任何人都无法在此查看明文，只能轮换或删除。")
          : callout("warning", "凭据保险箱尚未启用", "请在 .env 中设置 SECRET_ENCRYPTION_KEY 并重启机器人，之后才能保存凭据。"),
        card({ title: "已保存的凭据", desc: "任务模板只能使用明确授权给它的凭据", flush: true, body: table([
          { label: "名称", render: function (x) { return h("span", { class: "mono", text: x.name }); } },
          { label: "类型", render: function (x) { return badge(x.kind, ""); } },
          { label: "可用的任务模板", render: function (x) {
            return h("div", { class: "badges" }, x.allowedPlaybooks.map(function (id) { return badge(playbookTitle(playbooks, id), "info"); }));
          } },
          { label: "更新时间", cls: "num", render: function (x) { return fmtTime(x.updatedAt); } },
          { label: "", cls: "actions", render: function (x) {
            var del = btn("删除", { size: "sm", tone: "danger", disabled: !data.configured });
            del.addEventListener("click", function () {
              confirmAction({
                title: "删除凭据 " + x.name + "？", message: "依赖这个凭据的任务模板将无法继续访问对应服务。", confirmLabel: "删除",
                action: function () { return api("secrets/" + encodeURIComponent(x.name), "DELETE"); },
              }).then(function (ok) { if (ok) { toast("已删除凭据 " + x.name, "success"); ctx.refresh(); } });
            });
            return h("div", { class: "btn-row end" },
              btn("轮换", { size: "sm", disabled: !data.configured, onclick: function () { secretModal(x, playbooks, ctx); } }), del);
          } },
        ], secrets, data.configured ? "还没有保存任何凭据" : "保险箱未启用") }));
    });
  }
  function secretModal(x, playbooks, ctx) {
    var name = h("input", { required: true, pattern: "[a-z0-9][a-z0-9_-]{1,47}", maxlength: "48", value: x ? x.name : "", readOnly: Boolean(x),
      placeholder: "例如 github-token", spellcheck: "false", autocomplete: "off" });
    var kinds = h("datalist", { id: "secret-kinds" }, ["bearer", "token", "api_key", "basic"].map(function (k) { return h("option", { value: k }); }));
    var kind = h("input", { required: true, maxlength: "128", list: "secret-kinds", value: x ? x.kind : "bearer", spellcheck: "false", autocomplete: "off" });
    var value = h("input", { type: "password", required: true, maxlength: "32000", autocomplete: "new-password", spellcheck: "false",
      placeholder: x ? "输入新的凭据值" : "粘贴凭据值" });
    var all = playbooks.slice();
    (x ? x.allowedPlaybooks : []).forEach(function (id) { if (!all.some(function (p) { return p.id === id; })) all.push({ id: id, title: id }); });
    var checks = all.map(function (pb) {
      var c = checkRow(pb.title + "（" + pb.id + "）", x ? x.allowedPlaybooks.indexOf(pb.id) >= 0 : all.length === 1);
      c.id = pb.id;
      return c;
    });
    formModal({
      title: x ? "轮换凭据 " + x.name : "添加凭据", submitLabel: x ? "保存新值" : "保存凭据",
      desc: "保存后无法再次查看明文。",
      fields: [
        h("div", { class: "form-grid two" },
          field("名称", name, x ? "轮换时名称保持不变" : "小写字母、数字、下划线或短横线，2 ~ 48 个字符"),
          field("类型", kind, "例如 bearer、token")),
        kinds,
        field("凭据值", value),
        plainField("允许使用的任务模板", checks.length ? h("div", { class: "check-list" }, checks.map(function (c) { return c.row; }))
          : h("div", { class: "small muted", text: "当前没有可用的任务模板。" }), "至少选择一个。"),
      ],
      onSubmit: function () {
        var allowed = checks.filter(function (c) { return c.input.checked; }).map(function (c) { return c.id; });
        if (!allowed.length) throw new ApiError(400, "请至少选择一个允许使用的任务模板。");
        var body = { name: name.value.trim(), kind: kind.value.trim(), value: value.value, allowedPlaybooks: allowed };
        return api("secrets", "POST", body).then(function () {
          toast(x ? "已轮换凭据 " + body.name : "已保存凭据 " + body.name, "success");
          ctx.refresh();
        });
      },
    });
  }

  // ------------------------------------------------------------------ Boot
  function boot() {
    buildNav();
    initLogin();
    window.addEventListener("hashchange", function () { if (!$("app").hidden) render({ focus: true }); });
    api("auth/me").then(function (me) {
      if (me && me.authenticated) return showConsole(me.csrfToken);
      showLogin();
    }, function (err) {
      showLogin();
      fail(err);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
`;
