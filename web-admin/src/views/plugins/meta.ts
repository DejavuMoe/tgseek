import type { MarketplaceCategory, MarketplaceItem, PermissionDomain, PluginRisk, PluginSource } from "../../lib/types";

export type Tone = "ok" | "warn" | "danger" | "neutral" | "accent";

export const RISKS: Record<PluginRisk, { tone: Tone; label: string; title: string }> = {
  safe: { tone: "ok", label: "安全", title: "风险等级：不访问外部网络，不使用凭据" },
  standard: { tone: "accent", label: "标准", title: "风险等级：会访问清单里列出的外部网络地址" },
  elevated: { tone: "warn", label: "高权限", title: "风险等级：会使用凭据，或者接入聊天平台" },
};

export const PLUGIN_SOURCES: Record<PluginSource, { label: string; title: string; tone: Tone }> = {
  installed: { label: "数据卷插件", title: "安装在 /data/plugins 的 ES 模块，可以升级和卸载", tone: "accent" },
  compiled: { label: "内置编译", title: "编译进程序的插件，只能停用，不能在这里卸载", tone: "neutral" },
};

export const KIND_LABELS: Record<MarketplaceItem["kind"], string> = { plugin: "插件", template: "任务模板", skill: "技能" };

/** The six permission domains, in the order they are reviewed. */
export const PERMISSION_DOMAINS: readonly PermissionDomain[] = ["channel", "tools", "storage", "network", "secrets", "automation"];
export const PERMISSIONS: Record<PermissionDomain, { label: string; icon: string; none: string; hint: string }> = {
  channel: { label: "聊天平台", icon: "plug", none: "不接入聊天平台", hint: "可以注册这些平台的通道驱动，收发该平台上的消息。" },
  tools: { label: "工具", icon: "zap", none: "不注册工具", hint: "可以注册这些名称的工具，按权限交给模型调用。" },
  storage: { label: "存储", icon: "layers", none: "不使用存储", hint: "plugin：插件自己的全局数据；chat：按会话隔离的数据。" },
  network: { label: "出站网络", icon: "globe", none: "不访问外部网络", hint: "只能访问这些主机名；* 表示任意主机。" },
  secrets: { label: "凭据类型", icon: "key", none: "不使用凭据", hint: "只能使用这些类型、并且你在保险箱里授权给它的凭据；* 表示任意类型。" },
  automation: { label: "自动化", icon: "clock", none: "不注册后台任务", hint: "interval：后台循环；playbook:<id>：任务模板。" },
};

export type Category = MarketplaceCategory | "all";
export const CATEGORIES: Record<Category, string> = {
  all: "全部",
  channel: "聊天通道",
  security: "安全巡检",
  monitoring: "监控",
  productivity: "效率",
  utility: "工具",
  general: "通用",
};

export function matchesCategory(item: Pick<MarketplaceItem, "category">, category: Category): boolean {
  return category === "all" || item.category === category;
}

/** The whole digest in 4-character groups (16 groups for a SHA-256), for display only. */
export function hashGroups(sha256: string): string[] {
  return sha256.toLowerCase().match(/.{1,4}/g) ?? [];
}
