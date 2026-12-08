import type { MarketplaceItem, PluginRisk, PluginSource, TemplateSource } from "../../lib/types";

export type Tone = "ok" | "warn" | "danger" | "neutral" | "accent";

export const RISKS: Record<PluginRisk, { tone: Tone; label: string; title: string }> = {
  safe: { tone: "ok", label: "安全", title: "插件声明的风险等级：常规能力" },
  elevated: { tone: "warn", label: "高权限", title: "插件声明的风险等级：会访问外部网络、使用凭据等更高权限的能力" },
  dangerous: { tone: "danger", label: "危险", title: "插件声明的风险等级：默认禁止启用，启用后它的工具只有主人在私聊里可以使用" },
};

export const PLUGIN_SOURCES: Record<PluginSource, { label: string; title: string; tone: Tone }> = {
  declarative: { label: "数据卷插件", title: "从 JSON 安装，保存在 /data/plugins，可导出和卸载", tone: "accent" },
  compiled: { label: "内置编译", title: "编译进程序的插件，只能停用，不能在这里卸载", tone: "neutral" },
};

export const TEMPLATE_SOURCES: Record<TemplateSource, { label: string; title: string; tone: Tone }> = {
  declarative: { label: "独立模板", title: "从 JSON 导入，保存在 /data/templates，可导出和删除", tone: "accent" },
  plugin: { label: "插件提供", title: "由插件注册，随插件启停", tone: "neutral" },
};

export const KIND_LABELS: Record<MarketplaceItem["kind"], string> = { plugin: "插件", template: "任务模板" };

/** Store filter chips. `模板` filters by kind; the rest by the item's category. */
export const CATEGORIES = ["全部", "安全巡检", "监控", "效率", "工具", "模板"] as const;
export type Category = (typeof CATEGORIES)[number];

const CATEGORY_ALIASES: Record<string, Category> = {
  security: "安全巡检", "安全": "安全巡检", "安全巡检": "安全巡检",
  monitor: "监控", monitoring: "监控", "监控": "监控",
  productivity: "效率", efficiency: "效率", "效率": "效率",
  tool: "工具", tools: "工具", utility: "工具", utilities: "工具", "工具": "工具",
  template: "模板", templates: "模板", "模板": "模板",
};

export function categoryOf(item: MarketplaceItem): Category | null {
  const raw = item.category?.trim().toLowerCase();
  return raw ? (CATEGORY_ALIASES[raw] ?? null) : null;
}

export function matchesCategory(item: MarketplaceItem, category: Category): boolean {
  if (category === "全部") return true;
  if (category === "模板") return item.kind === "template" || categoryOf(item) === "模板";
  return categoryOf(item) === category;
}

/** First 16 hex characters of a SHA-256, grouped for reading. */
export function shortHash(sha256: string): string {
  return (sha256.slice(0, 16).match(/.{1,4}/g) ?? []).join(" ");
}
