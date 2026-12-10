import { searchJson, type SearchHttpOptions } from "./http";
import { normalizeResults, SearchError, type SearchQuery, type SearchResult } from "./types";

export const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";

interface BraveResponse {
  web?: { results?: Array<{ title?: unknown; url?: unknown; description?: unknown; page_age?: unknown; age?: unknown }> };
}

const FRESHNESS = { day: "pd", week: "pw", month: "pm", year: "py" } as const;

/** Brave Search API (`GET /res/v1/web/search`, key in `X-Subscription-Token`). */
export async function searchBrave(
  apiKey: string,
  query: SearchQuery,
  options: SearchHttpOptions & { signal?: AbortSignal; endpoint?: string } = {},
): Promise<SearchResult[]> {
  const url = new URL(options.endpoint ?? BRAVE_SEARCH_URL);
  url.searchParams.set("q", query.site ? `site:${query.site} ${query.query}` : query.query);
  url.searchParams.set("count", String(query.count));
  url.searchParams.set("text_decorations", "false");
  url.searchParams.set("extra_snippets", "false");
  if (query.freshness) url.searchParams.set("freshness", FRESHNESS[query.freshness]);
  const raw = (await searchJson({ url, signal: options.signal, headers: { "x-subscription-token": apiKey } }, options)) as BraveResponse;
  // A query without web results has no `web` section at all.
  const results = raw?.web?.results ?? [];
  if (!Array.isArray(results)) throw new SearchError("the Brave Search answer has no result list");
  return normalizeResults(results.map((r) => ({ title: r.title, url: r.url, snippet: r.description, publishedAt: r.page_age ?? r.age })), query.count);
}
