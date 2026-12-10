import { searchJson, type SearchHttpOptions } from "./http";
import { normalizeResults, SearchError, type SearchQuery, type SearchResult } from "./types";

interface SearxngResponse {
  results?: Array<{ title?: unknown; url?: unknown; content?: unknown; publishedDate?: unknown }>;
}

/** SearXNG knows `day`, `month` and `year`; a week is asked as a month. */
const TIME_RANGE = { day: "day", week: "month", month: "month", year: "year" } as const;

/**
 * A SearXNG instance (`GET <baseUrl>/search?format=json`). The instance must
 * list `json` under `search.formats` in its `settings.yml`; without it the
 * request is answered 403. A token, when one is configured, is sent as a
 * bearer token for a reverse proxy in front of the instance.
 */
export async function searchSearxng(
  baseUrl: string,
  token: string | undefined,
  query: SearchQuery,
  options: SearchHttpOptions & { signal?: AbortSignal } = {},
): Promise<SearchResult[]> {
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/search`);
  url.searchParams.set("q", query.site ? `site:${query.site} ${query.query}` : query.query);
  url.searchParams.set("format", "json");
  url.searchParams.set("pageno", "1");
  if (query.freshness) url.searchParams.set("time_range", TIME_RANGE[query.freshness]);
  let raw: SearxngResponse;
  try {
    raw = (await searchJson({ url, signal: options.signal, headers: token ? { authorization: `Bearer ${token}` } : undefined }, options)) as SearxngResponse;
  } catch (err) {
    if (err instanceof SearchError && err.status === 403) {
      throw new SearchError("the SearXNG instance refused the request (HTTP 403); enable the json format under search.formats in its settings.yml", 403);
    }
    throw err;
  }
  if (!Array.isArray(raw?.results)) throw new SearchError("the SearXNG answer has no result list");
  return normalizeResults(raw.results.map((r) => ({ title: r.title, url: r.url, snippet: r.content, publishedAt: r.publishedDate })), query.count);
}
