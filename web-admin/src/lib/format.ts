const pad = (n: number) => String(n).padStart(2, "0");

export function compact(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (Math.abs(v) >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
  if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (Math.abs(v) >= 1e4) return (v / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return v.toLocaleString("en-US");
}

export function bytes(n: number): string {
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + " GB";
  return Math.round(n / 1024 ** 2) + " MB";
}

export function duration(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d) return d + " 天 " + h + " 小时";
  if (h) return h + " 小时 " + m + " 分";
  return Math.max(m, 1) + " 分钟";
}

/** Share of a whole as a short percentage ("61%", "0.4%"). */
export function percent(part: number, whole: number): string {
  if (!whole) return "0%";
  const v = (part / whole) * 100;
  return (v >= 10 || v === 0 ? Math.round(v) : v.toFixed(1)) + "%";
}

export function ms(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (!v) return "—";
  return v >= 1000 ? (v / 1000).toFixed(v >= 10_000 ? 0 : 1) + "s" : Math.round(v) + "ms";
}

export function relative(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return "—";
  const diff = Math.round((ts - now) / 1000);
  const abs = Math.abs(diff);
  const unit = abs < 60 ? [abs, "秒"] : abs < 3600 ? [Math.round(abs / 60), "分钟"] : abs < 86400 ? [Math.round(abs / 3600), "小时"] : [Math.round(abs / 86400), "天"];
  if (abs < 5) return "刚刚";
  return diff < 0 ? unit[0] + " " + unit[1] + "前" : unit[0] + " " + unit[1] + "后";
}

export function datetime(ts: number | null | undefined): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const now = new Date();
  const time = pad(d.getHours()) + ":" + pad(d.getMinutes());
  if (d.getFullYear() === now.getFullYear()) return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + time;
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + time;
}

export function chatKind(type: string): string {
  if (type === "channel") return "频道";
  if (type === "private") return "私聊";
  return "群";
}

export const SLOT_LABELS: Record<string, string> = { chat: "对话", guard: "入群审核", digest: "摘要", planner: "规划" };
export const CATEGORY_LABELS: Record<string, string> = { fact: "事实", preference: "偏好", rule: "规则", event: "事件" };
export const JOB_KIND_LABELS: Record<string, string> = {
  playbook: "模板", digest: "摘要", web_push: "网页推送", active_chat: "主动开话题", agent: "Agent", mod_curfew: "宵禁",
};
/** Friendly names for template choice values (GitHub patrol `checks`); unknown values show as-is. */
export const CHOICE_LABELS: Record<string, { label: string; meta?: string }> = {
  "issues-prs": { label: "Issues / PR 新动态", meta: "公开仓库无需凭据" },
  dependabot: { label: "Dependabot 依赖漏洞告警", meta: "需要 PAT" },
  "code-scanning": { label: "Code Scanning 代码扫描告警", meta: "需要 PAT" },
  "secret-scanning": { label: "Secret Scanning 密钥泄露告警", meta: "需要 PAT" },
  notifications: { label: "未读通知", meta: "需要经典 PAT" },
};
export const CAPABILITY_LABELS: Record<string, string> = { chat: "对话", mod: "管理", task: "任务", acl: "授权", system: "系统" };
export const CAPABILITY_HINTS: Record<string, string> = {
  chat: "和机器人对话", mod: "禁言、踢人等群管理，只在群聊里生效", task: "创建和管理定时任务", acl: "给别人授权或撤销授权",
};
/** Display order of capabilities, weakest first. */
export const CAPABILITY_ORDER = ["chat", "mod", "task", "acl", "system"];
export const ROLE_LABELS: Record<string, string> = { everyone: "所有人", chat_admin: "群管理员" };

export function sortCapabilities(caps: readonly string[]): string[] {
  const rank = (cap: string) => { const index = CAPABILITY_ORDER.indexOf(cap); return index < 0 ? CAPABILITY_ORDER.length : index; };
  return [...caps].sort((a, b) => rank(a) - rank(b));
}

/** Vault secret kinds offered in the form; anything else is kept as a custom kind. */
export const SECRET_KINDS: Array<{ value: string; label: string; hint: string }> = [
  { value: "github_pat", label: "GitHub PAT", hint: "GitHub 个人访问令牌" },
  { value: "api_key", label: "API Key", hint: "服务商签发的接口密钥" },
  { value: "bearer_token", label: "Bearer Token", hint: "以 Authorization: Bearer 发送" },
  { value: "header_token", label: "请求头 Token", hint: "放在自定义请求头里发送" },
  { value: "basic_auth", label: "Basic 认证", hint: "user:password 形式" },
  { value: "webhook_secret", label: "Webhook 密钥", hint: "用于校验回调签名" },
  { value: "custom", label: "自定义", hint: "填写模板或插件要求的类型标识" },
];
export function secretKindLabel(kind: string): string {
  return SECRET_KINDS.find((item) => item.value === kind)?.label ?? kind;
}
export const PROTOCOL_OPTIONS = ["openai", "openai-responses", "anthropic", "gemini"] as const;
