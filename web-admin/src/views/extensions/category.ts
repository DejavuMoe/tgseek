/** Store category filter; kept free of the UI runtime so the server tests can import it. */
import type { MarketplaceCategory, MarketplaceItem } from "../../lib/types";

export type Category = MarketplaceCategory | "all";
export const CATEGORY_IDS: Category[] = ["all", "channel", "security", "monitoring", "productivity", "utility", "general"];

export function matchesCategory(item: Pick<MarketplaceItem, "category">, category: Category): boolean {
  return category === "all" || item.category === category;
}
