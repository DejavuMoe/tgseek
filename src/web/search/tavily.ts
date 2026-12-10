import { searchJson, type SearchHttpOptions } from "./http";
import { normalizeResults, SearchError, type SearchQuery, type SearchResult } from "./types";

export const TAVILY_SEARCH_URL = "https://api.tavily.com/search";

interface TavilyResponse {
  results?: Array<{ title?: unknown; url?: unknown; content?: unknown; published_date?: unknown }>;
}

/** Tavily Search API (`POST /search`, key as a bearer token). */
export async function searchTavily(
  apiKey: string,
  query: SearchQuery,
  options: SearchHttpOptions & { signal?: AbortSignal; endpoint?: string } = {},
): Promise<SearchResult[]> {
  const raw = (await searchJson(
    {
      url: new URL(options.endpoint ?? TAVILY_SEARCH_URL),
      method: "POST",
      signal: options.signal,
      headers: { authorization: `Bearer ${apiKey}` },
      body: {
        query: query.query,
        max_results: query.count,
        search_depth: "basic",
        include_published_date: true,
        ...(query.freshness ? { time_range: query.freshness } : {}),
        ...(query.site ? { include_domains: [query.site] } : {}),
      },
    },
    options,
  )) as TavilyResponse;
  if (!Array.isArray(raw?.results)) throw new SearchError("the Tavily answer has no result list");
  return normalizeResults(raw.results.map((r) => ({ title: r.title, url: r.url, snippet: r.content, publishedAt: r.published_date })), query.count);
}
