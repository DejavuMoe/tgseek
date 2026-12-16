import { money } from "../../lib/format";
import { t } from "../../lib/i18n.svelte";
import type { JobSpend } from "../../lib/types";

/** The cost of a job's model calls; a model without a price is not shown as free (DU-94). */
export function spendCost(spend: JobSpend): string {
  if (spend.tokens > 0 && spend.unpricedTokens >= spend.tokens) return t("hist.unpriced");
  return money(spend.costMicroUsd) + (spend.unpricedTokens > 0 ? "+" : "");
}
