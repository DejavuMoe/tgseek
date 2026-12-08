import type { MarketplaceCategory, MarketplaceItem, PluginRisk, PluginSource, TemplateSource } from "../../lib/types";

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

export type Category = MarketplaceCategory | "all" | "template";
export const CATEGORIES: Record<Category, string> = {
  all: "全部",
  security: "安全巡检",
  monitoring: "监控",
  productivity: "效率",
  utility: "工具",
  general: "通用",
  template: "模板",
};

export function matchesCategory(item: MarketplaceItem, category: Category): boolean {
  if (category === "all") return true;
  if (category === "template") return item.kind === "template";
  return item.category === category;
}

/** The whole digest in 4-character groups (16 groups for a SHA-256), for display only. */
export function hashGroups(sha256: string): string[] {
  return sha256.toLowerCase().match(/.{1,4}/g) ?? [];
}
