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
export const CAPABILITY_LABELS: Record<string, string> = { chat: "对话", mod: "管理", acl: "授权", task: "任务" };
export const PROTOCOL_OPTIONS = ["openai", "openai-responses", "anthropic", "gemini"] as const;
