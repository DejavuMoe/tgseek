import { USER_AGENT } from "../config";
import { extractArticle, type FeedItem, parseFeed } from "./extract";
import { BRIDGE_ERROR_HEADER } from "./socks";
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

/** Who may make the bot fetch a page without a proxy (the target sees the server's IP). */
export type DirectAccess = "owner" | "all" | "none";

export interface WebFetcherOptions {
  lookup?: LookupFn;
  /** Address policy; tests may relax it to reach a local server. */
  isAllowedIp?: (ip: string) => boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  /** Proxy for every request; never falls back to a direct connection. Unset: direct. */
  proxy?: Exclude<Bun.FetchProxyOption, false>;
  /** The proxy resolves host names (socks5h): skip local DNS so lookups also leave through the proxy. */
  remoteDns?: boolean;
  /** Without a proxy: who may trigger fetches. Default "all". */
  directAccess?: DirectAccess;
  /** Applied to every fetched body before parsing, e.g. to hide the server's own addresses. */
  redact?: (text: string) => string;
  /** The proxy's own reason for a failed request (fetch only says the CONNECT was refused). */
  explainProxyError?: (url: URL) => string | undefined;
}

export interface FetchRequestOptions {
  /** The owner asked for it (directly or through a job the owner created). */
  byOwner?: boolean;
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
  private readonly proxy: WebFetcherOptions["proxy"];
  private readonly remoteDns: boolean;
  private readonly directAccess: DirectAccess;
  private readonly redact: (text: string) => string;
  private readonly explainProxyError: (url: URL) => string | undefined;

  constructor(opts: WebFetcherOptions = {}) {
    this.lookup = opts.lookup ?? systemLookup;
    this.isAllowedIp = opts.isAllowedIp ?? isPublicIp;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES;
    this.proxy = opts.proxy;
    this.remoteDns = opts.proxy !== undefined && opts.remoteDns === true;
    this.directAccess = opts.directAccess ?? "all";
    this.redact = opts.redact ?? ((t) => t);
    this.explainProxyError = opts.explainProxyError ?? (() => undefined);
  }

  get proxied(): boolean {
    return this.proxy !== undefined;
  }

  async fetchDocument(rawUrl: string, signal?: AbortSignal, req: FetchRequestOptions = {}): Promise<FetchedDocument> {
    if (!this.proxy && this.directAccess !== "all" && !(this.directAccess === "owner" && req.byOwner)) {
      throw new FetchError(
        this.directAccess === "none"
          ? "机器人没有配置出站代理（WEB_PROXY），为了不暴露服务器 IP，已禁止直接访问外部网站。"
          : "机器人没有配置出站代理（WEB_PROXY），为了不暴露服务器 IP，只有主人可以让它直接访问外部网站。",
      );
    }
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new FetchError(`不是合法的链接：${rawUrl}`);
    }
    const abort = AbortSignal.any([AbortSignal.timeout(this.timeoutMs), ...(signal ? [signal] : [])]);
    for (let hop = 0; ; hop++) {
      await assertPublicUrl(url, this.lookup, this.isAllowedIp, !this.remoteDns);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          redirect: "manual",
          signal: abort,
          ...(this.proxy ? { proxy: this.proxy } : {}),
          headers: {
            "user-agent": USER_AGENT,
            accept: "text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml;q=0.9,text/plain;q=0.8",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
          },
        });
      } catch (err) {
        if (abort.aborted) throw new FetchError(`请求超时或被取消：${url.host}`);
        if (this.proxy) throw new FetchError(`经代理请求失败：${this.explainProxyError(url) ?? (err as Error).message}`);
        throw new FetchError(`请求失败：${(err as Error).message}`);
      }
      const bridgeError = this.proxy ? res.headers.get(BRIDGE_ERROR_HEADER) : null;
      if (bridgeError !== null) {
        await res.body?.cancel();
        throw new FetchError(`经代理请求失败：${decodeURIComponent(bridgeError)}`);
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
      return { url: url.toString(), contentType, body: this.redact(decode(bytes, charsetOf(contentType, bytes))), truncated };
    }
  }

  /** Fetches and cleans: feeds become items, pages become article text. */
  async fetchClean(rawUrl: string, mode: CleanMode = "auto", signal?: AbortSignal, req: FetchRequestOptions = {}): Promise<CleanResult> {
    const doc = await this.fetchDocument(rawUrl, signal, req);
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
