import type { MarketplaceItem, MarketplaceRetiredItem } from "../../lib/types";

/** The kind a retired entry is listed under: a template counts as a plugin, as it does in the retired list. */
const kindOf = (item: MarketplaceItem): "plugin" | "skill" => (item.kind === "skill" ? "skill" : "plugin");

/**
 * The retired official items a store search names, so a search for one that is gone says why and where it went.
 * An item that an active source still offers (a custom source, say) is not reported as gone.
 */
export function matchingRetired(
  retired: readonly MarketplaceRetiredItem[] | undefined,
  activeItems: readonly MarketplaceItem[],
  query: string,
  limit = 5,
): MarketplaceRetiredItem[] {
  const needle = query.trim().toLowerCase();
  if (needle.length < 2) return [];
  const activeKeys = new Set(activeItems.map((item) => `${kindOf(item)}:${item.id}`));
  return (retired ?? [])
    .filter((entry) => entry.id.toLowerCase().includes(needle) && !activeKeys.has(`${entry.kind}:${entry.id}`))
    .slice(0, limit);
}

/** Whether an active source offers this item, so a link to it finds a card. */
export function offersItem(activeItems: readonly MarketplaceItem[], id: string, kind: "plugin" | "skill"): boolean {
  return activeItems.some((item) => item.id === id && kindOf(item) === kind);
}
