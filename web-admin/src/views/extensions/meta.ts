import { t } from "../../lib/i18n.svelte";
import type { IconName } from "../../components/icons.generated";
import type { MarketplaceItem, PermissionDomain, PluginAction, PluginRisk, PluginSource, PluginState } from "../../lib/types";

export type Tone = "ok" | "warn" | "danger" | "neutral" | "accent";

const RISK_TONE: Record<PluginRisk, Tone> = { safe: "ok", standard: "accent", elevated: "warn" };
export function riskMeta(risk: PluginRisk): { tone: Tone; label: string; title: string } {
  return {
    tone: RISK_TONE[risk],
    label: t(risk === "safe" ? "risk.safe" : risk === "standard" ? "risk.standard" : "risk.elevated"),
    title: t(risk === "safe" ? "risk.safe.tip" : risk === "standard" ? "risk.standard.tip" : "risk.elevated.tip"),
  };
}

/** The badge of where a plugin's code comes from. An installed bundle is the rule on this list and gets none. */
export function sourceMeta(source: PluginSource): { label: string; title: string; tone: Tone } | null {
  return source === "installed" ? null : { label: t("psrc.compiled"), title: t("psrc.compiled.tip"), tone: "neutral" };
}

/** Toast after an install, worded for what the server's review said it would do. */
export function installedToast(action: PluginAction, name: string, v: string): string {
  switch (action) {
    case "install": return t("install.doneInstall", { name, v });
    case "downgrade": return t("install.doneDowngrade", { name, v });
    case "reinstall": return t("install.doneReinstall", { name, v });
    default: return t("install.doneUpgrade", { name, v });
  }
}

export function kindLabel(kind: MarketplaceItem["kind"]): string {
  return t(kind === "plugin" ? "kind.plugin" : kind === "template" ? "kind.template" : "kind.skill");
}

/** The six permission domains, in the order they are reviewed. */
export const PERMISSION_DOMAINS: readonly PermissionDomain[] = ["channel", "tools", "storage", "network", "secrets", "automation"];
const ICONS: Record<PermissionDomain, IconName> = { channel: "plug", tools: "zap", storage: "layers", network: "globe", secrets: "key", automation: "clock" };
export function permissionMeta(domain: PermissionDomain): { label: string; icon: IconName; none: string; hint: string } {
  switch (domain) {
    case "channel": return { label: t("perm.channel"), icon: ICONS.channel, none: t("perm.channel.none"), hint: t("perm.channel.hint") };
    case "tools": return { label: t("perm.tools"), icon: ICONS.tools, none: t("perm.tools.none"), hint: t("perm.tools.hint") };
    case "storage": return { label: t("perm.storage"), icon: ICONS.storage, none: t("perm.storage.none"), hint: t("perm.storage.hint") };
    case "network": return { label: t("perm.network"), icon: ICONS.network, none: t("perm.network.none"), hint: t("perm.network.hint") };
    case "secrets": return { label: t("perm.secrets"), icon: ICONS.secrets, none: t("perm.secrets.none"), hint: t("perm.secrets.hint") };
    default: return { label: t("perm.automation"), icon: ICONS.automation, none: t("perm.automation.none"), hint: t("perm.automation.hint") };
  }
}

export { CATEGORY_IDS, matchesCategory, type Category } from "./category";
export function categoryName(category: string): string {
  switch (category) {
    case "all": return t("pcat.all");
    case "skill": return t("pcat.skill");
    case "channel": return t("pcat.channel");
    case "security": return t("pcat.security");
    case "monitoring": return t("pcat.monitoring");
    case "productivity": return t("pcat.productivity");
    case "utility": return t("pcat.utility");
    default: return t("pcat.general");
  }
}

/** The whole digest in 4-character groups (16 groups for a SHA-256), for display only. */
export function hashGroups(sha256: string): string[] {
  return sha256.toLowerCase().match(/.{1,4}/g) ?? [];
}

const STATE_VIEW: Record<PluginState, { tone: Tone; dot: "ok" | "warn" | "danger" | "off"; busy?: boolean }> = {
  registered: { tone: "neutral", dot: "off" },
  mounting: { tone: "accent", dot: "warn", busy: true },
  active: { tone: "ok", dot: "ok" },
  reloading: { tone: "accent", dot: "warn", busy: true },
  draining: { tone: "warn", dot: "warn", busy: true },
  disabled: { tone: "neutral", dot: "off" },
  error: { tone: "danger", dot: "danger" },
};
export function stateMeta(state: PluginState): { tone: Tone; dot: "ok" | "warn" | "danger" | "off"; busy: boolean; label: string; title: string } {
  const view = STATE_VIEW[state];
  const key = (suffix: "" | ".tip") => ("pstate." + state + suffix) as "pstate.active";
  return { tone: view.tone, dot: view.dot, busy: view.busy ?? false, label: t(key("")), title: t(key(".tip")) };
}
export const isPluginState = (value: string): value is PluginState => value in STATE_VIEW;
