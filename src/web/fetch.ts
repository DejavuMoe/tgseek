import { USER_AGENT } from "../config";
import { extractArticle, type FeedItem, parseFeed } from "./extract";
import { assertPublicUrl, BlockedUrlError, isPublicIp, type LookupFn, systemLookup } from "./ssrf";

export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_REDIRECTS = 3;

const ACCEPTED_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "application/rss+xml",
  "application/atom+xml",
  "application/rdf+xml",
  "application/xml",
  "text/xml",
  "text/plain",
];

export class FetchError extends Error {
  override name = "FetchError";
}

export interface FetchedDocument {
  /** Final URL after redirects. */
  url: string;
  contentType: string;
  body: string;
  truncated: boolean;
}

export type CleanMode = "auto" | "article" | "rss";

export interface CleanResult {
  url: string;
  kind: "feed" | "article";
  title: string;
  /** Article: description; feed: empty. */
  description: string;
  /** Article text (≤12k chars); empty for feeds. */
  text: string;
  items: FeedItem[];
  truncated: boolean;
}

export interface WebFetcherOptions {
  lookup?: LookupFn;
  /** Address policy; tests may relax it to reach a local server. */
  isAllowedIp?: (ip: string) => boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

function charsetOf(contentType: string, head: Uint8Array): string {
  const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader.toLowerCase();
  const sniff = new TextDecoder("windows-1252" as Encoding).decode(head.subarray(0, 2048));
  return (/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(sniff)?.[1] ?? /encoding\s*=\s*["']([\w-]+)/i.exec(sniff)?.[1] ?? "utf-8").toLowerCase();
}

type Encoding = ConstructorParameters<typeof TextDecoder>[0];

function decode(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset as Encoding).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/**
 * Fetches public web pages and feeds for tools and jobs: SSRF-checked on every
 * hop (manual redirects), 15 s timeout, 2 MB body cap, text content only.
 */
export class WebFetcher {
  private readonly lookup: LookupFn;
  private readonly isAllowedIp: (ip: string) => boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(opts: WebFetcherOptions = {}) {
    this.lookup = opts.lookup ?? systemLookup;
    this.isAllowedIp = opts.isAllowedIp ?? isPublicIp;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES;
  }

  async fetchDocument(rawUrl: string, signal?: AbortSignal): Promise<FetchedDocument> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new FetchError(`不是合法的链接：${rawUrl}`);
    }
    const abort = AbortSignal.any([AbortSignal.timeout(this.timeoutMs), ...(signal ? [signal] : [])]);
    for (let hop = 0; ; hop++) {
      await assertPublicUrl(url, this.lookup, this.isAllowedIp);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          redirect: "manual",
          signal: abort,
          headers: {
            "user-agent": USER_AGENT,
            accept: "text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml;q=0.9,text/plain;q=0.8",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
          },
        });
      } catch (err) {
        if (abort.aborted) throw new FetchError(`请求超时或被取消：${url.host}`);
        throw new FetchError(`请求失败：${(err as Error).message}`);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        await res.body?.cancel();
        if (hop >= MAX_REDIRECTS) throw new FetchError("重定向次数过多");
        url = new URL(res.headers.get("location") as string, url);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new FetchError(`HTTP ${res.status}：${url.host}`);
      }
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      const mime = contentType.split(";")[0]?.trim() ?? "";
      if (mime && !ACCEPTED_TYPES.includes(mime) && !mime.endsWith("+xml")) {
        await res.body?.cancel();
        throw new FetchError(`不支持的内容类型：${mime}`);
      }
      const { bytes, truncated } = await this.readCapped(res);
      return { url: url.toString(), contentType, body: decode(bytes, charsetOf(contentType, bytes)), truncated };
    }
  }

  /** Fetches and cleans: feeds become items, pages become article text. */
  async fetchClean(rawUrl: string, mode: CleanMode = "auto", signal?: AbortSignal): Promise<CleanResult> {
    const doc = await this.fetchDocument(rawUrl, signal);
    if (mode !== "article") {
      const feed = parseFeed(doc.body, doc.url);
      if (feed) {
        return { url: doc.url, kind: "feed", title: feed.title, description: "", text: "", items: feed.items, truncated: doc.truncated };
      }
      if (mode === "rss") throw new FetchError("该链接不是 RSS/Atom 订阅源");
    }
    const article = extractArticle(doc.body);
    return {
      url: doc.url,
      kind: "article",
      title: article.title,
      description: article.description,
      text: article.text,
      items: [],
      truncated: doc.truncated,
    };
  }

  private async readCapped(res: Response): Promise<{ bytes: Uint8Array; truncated: boolean }> {
    if (!res.body) return { bytes: new Uint8Array(), truncated: false };
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > this.maxBytes) {
        chunks.push(value.subarray(0, this.maxBytes - size));
        size = this.maxBytes;
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
    return { bytes, truncated };
  }
}

export { BlockedUrlError };
