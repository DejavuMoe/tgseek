/** One hit of a web search, the same shape whatever produced it. */
export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** When the page was published or last changed, as the source words it; absent when unknown. */
  publishedAt?: string;
}

export const SEARCH_FRESHNESS = ["day", "week", "month", "year"] as const;
export type SearchFreshness = (typeof SEARCH_FRESHNESS)[number];

export interface SearchQuery {
  query: string;
  /** Results wanted (1–10). */
  count: number;
  freshness?: SearchFreshness;
  /** Restrict the search to this domain (`example.com`). */
  site?: string;
}

export interface SearchOutcome {
  /** What answered: a backend, or the chat model's own search. */
  source: "searxng" | "brave" | "tavily" | "native" | `plugin:${string}`;
  results: SearchResult[];
  /** The model's own summary of what it found (native search only). */
  answer?: string;
}

/**
 * A search that could not be made or gave no usable answer. The message is
 * English and safe to show a model: it never carries a credential or a
 * response body.
 */
export class SearchError extends Error {
  override name = "SearchError";
  constructor(
    message: string,
    /** HTTP status of the search service, when it answered. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** A bare host name with at least one dot: what `site` may be. */
export const SITE_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const MAX_TITLE = 200;
const MAX_SNIPPET = 500;

function clean(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/<[^>]{0,200}>/g, "").replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) =>
    ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " })[name] ?? " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Bounded, tag-free results with http(s) addresses only, one per address, at most `count`. */
export function normalizeResults(items: ReadonlyArray<{ title?: unknown; url?: unknown; snippet?: unknown; publishedAt?: unknown }>, count: number): SearchResult[] {
  const seen = new Set<string>();
  const results: SearchResult[] = [];
  for (const item of items) {
    if (results.length >= count) break;
    const url = typeof item.url === "string" ? URL.parse(item.url.trim()) : null;
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const publishedAt = clean(item.publishedAt, 40);
    results.push({
      title: clean(item.title, MAX_TITLE) || url.hostname,
      url: url.href,
      snippet: clean(item.snippet, MAX_SNIPPET),
      ...(publishedAt ? { publishedAt } : {}),
    });
  }
  return results;
}
