/**
 * Which models are known to report a prompt-cache count (DU-35). `usage_events.cached_tokens` stores 0 both for a
 * call whose provider said "nothing came from the cache" and for one whose provider says nothing about a cache at
 * all, so the low prompt-cache hint would blame a provider that simply does not report it. The registry notes here
 * every model whose answer carried a cache count, even 0; the hint weighs only those.
 *
 * Kept in `kv_settings` (no schema change): `{ "<provider>/<model>": <first seen, epoch ms> }`, at most
 * `MAX_CACHE_REPORTERS` entries, the oldest forgotten first.
 */
import type { Repos } from "../db/repo";

export const CACHE_REPORTING_KEY = "llm_cache_reporting";
export const MAX_CACHE_REPORTERS = 500;

type Store = Pick<Repos["settings"], "get" | "set">;

function read(settings: Pick<Repos["settings"], "get">): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const stored: unknown = JSON.parse(settings.get(CACHE_REPORTING_KEY) ?? "{}");
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [key, at] of Object.entries(stored)) if (typeof at === "number" && Number.isFinite(at)) out.set(key, at);
    }
  } catch {
    // A damaged record only delays the hint until the next answer is noted.
  }
  return out;
}

/** Whether a model's answers were seen carrying a prompt-cache count. */
export function reportsPromptCache(settings: Pick<Repos["settings"], "get">, providerId: string, modelId: string): boolean {
  return read(settings).has(`${providerId}/${modelId}`);
}

/** Notes the models whose answers carry a cache count; writes only when a model is new, so a busy model costs nothing. */
export class CacheReportingBook {
  private known: Map<string, number> | null = null;

  constructor(
    private readonly settings: Store,
    private readonly now: () => number = Date.now,
  ) {}

  note(providerId: string, modelId: string): void {
    const known = (this.known ??= read(this.settings));
    const key = `${providerId}/${modelId}`;
    if (known.has(key)) return;
    // Another process may have noted others meanwhile: merge with what is stored.
    for (const [stored, at] of read(this.settings)) if (!known.has(stored)) known.set(stored, at);
    known.set(key, this.now());
    const oldestFirst = [...known].sort((a, b) => a[1] - b[1]);
    while (oldestFirst.length > MAX_CACHE_REPORTERS) known.delete(oldestFirst.shift()![0]);
    try {
      this.settings.set(CACHE_REPORTING_KEY, JSON.stringify(Object.fromEntries(known)));
    } catch {
      // Telemetry never changes a model call.
    }
  }
}
