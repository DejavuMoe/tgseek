/** Store category filter; kept free of the UI runtime so the server tests can import it. */
import type { MarketplaceCategory, MarketplaceItem } from "../../lib/types";

/** `skill` filters by kind (SKILL.md packs); the others filter by category. */
export type Category = MarketplaceCategory | "all" | "skill";
export const CATEGORY_IDS: Category[] = ["all", "skill", "channel", "security", "monitoring", "productivity", "utility", "general"];

export function matchesCategory(item: Pick<MarketplaceItem, "category" | "kind">, category: Category): boolean {
  if (category === "skill") return item.kind === "skill";
  return category === "all" || item.category === category;
}
