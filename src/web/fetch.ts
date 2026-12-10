import { USER_AGENT } from "../config";
import { imageMime, MAX_IMAGE_BYTES } from "../llm/media";
import type { LlmImagePart } from "../llm/types";
import { extractArticle, extractImageUrls, type FeedItem, imageUrl, parseFeed } from "./extract";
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
  images?: string[];
  truncated: boolean;
}

/** Who may make the bot fetch a page without a proxy (the target sees the server's IP). */
export type DirectAccess = "owner" | "all" | "none";
type FetchImpl = (url: URL, init: RequestInit & { proxy?: Bun.FetchProxyOption }) => Promise<Response>;

export interface WebFetcherOptions {
  lookup?: LookupFn;
  /** Address policy; tests may relax it to reach a local server. */
  isAllowedIp?: (ip: string) => boolean;
  fetchImpl?: FetchImpl;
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
  /** Per-request route from the `ProxyRouter`; overrides `proxy`, `remoteDns`, `directAccess` and `explainProxyError`. */
  route?: () => import("./proxy-router").EgressRoute;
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
 * Fetches public pages, feeds and images for tools and jobs, with SSRF checks
 * on every redirect and separate body caps for text and images.
 */
export class WebFetcher {
  private readonly lookup: LookupFn;
  private readonly isAllowedIp: (ip: string) => boolean;
  private readonly fetchImpl: FetchImpl;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly proxy: WebFetcherOptions["proxy"];
  private readonly remoteDns: boolean;
  private readonly directAccess: DirectAccess;
  private readonly redact: (text: string) => string;
  private readonly explainProxyError: (url: URL) => string | undefined;
  private readonly routeOf: (() => import("./proxy-router").EgressRoute) | undefined;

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
    this.routeOf = opts.route;
  }

  /** The route of the next request: the router's when one is wired, else the fixed options. */
  private egress(): { proxy?: Exclude<Bun.FetchProxyOption, false>; remoteDns: boolean; directAccess: DirectAccess; explain: (url: URL) => string | undefined; unavailable: boolean } {
    if (!this.routeOf) return { proxy: this.proxy, remoteDns: this.remoteDns, directAccess: this.directAccess, explain: this.explainProxyError, unavailable: false };
    const route = this.routeOf();
    return { proxy: route.proxy, remoteDns: route.remoteDns, directAccess: route.directAccess, explain: route.explainProxyError ?? (() => undefined), unavailable: route.unavailable };
  }

  get proxied(): boolean {
    return this.egress().proxy !== undefined;
  }

  async fetchDocument(rawUrl: string, signal?: AbortSignal, req: FetchRequestOptions = {}): Promise<FetchedDocument> {
    return this.fetchText(rawUrl, signal, req, "document");
  }

  private async fetchText(rawUrl: string, signal: AbortSignal | undefined, req: FetchRequestOptions, kind: "document" | "json"): Promise<FetchedDocument> {
    const { bytes, contentType, url, truncated } = await this.fetchBytes(rawUrl, signal, req, kind);
    return { url, contentType, body: this.redact(decode(bytes, charsetOf(contentType, bytes))), truncated };
  }

  async fetchImage(rawUrl: string, signal?: AbortSignal, req: FetchRequestOptions = {}): Promise<LlmImagePart> {
    const { bytes, truncated } = await this.fetchBytes(rawUrl, signal, req, "image");
    if (truncated) throw new FetchError("图片超过 4 MB");
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const mimeType = imageMime(buffer);
    if (!mimeType) throw new FetchError("图片内容不是 JPEG、PNG、WebP 或 GIF");
    return { type: "image", mimeType, base64: buffer.toString("base64") };
  }

  private async fetchBytes(rawUrl: string, signal: AbortSignal | undefined, req: FetchRequestOptions, kind: "document" | "json" | "image") {
    const egress = this.egress();
    if (egress.unavailable) throw new FetchError("出站代理已配置但当前不可用，为了不暴露服务器 IP，已暂停访问外部网站。");
    if (!egress.proxy && egress.directAccess !== "all" && !(egress.directAccess === "owner" && req.byOwner)) {
      throw new FetchError(
        egress.directAccess === "none"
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
    const accept = kind === "image" ? "image/jpeg,image/png,image/webp" : kind === "json" ? "application/json"
      : "text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml;q=0.9,text/plain;q=0.8";
    for (let hop = 0; ; hop++) {
      abort.throwIfAborted();
      let onAbort: (() => void) | undefined;
      try {
        const canceled = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new FetchError("请求超时或被取消"));
          abort.addEventListener("abort", onAbort, { once: true });
        });
        await Promise.race([assertPublicUrl(url, this.lookup, this.isAllowedIp, !egress.remoteDns), canceled]);
      } finally {
        if (onAbort) abort.removeEventListener("abort", onAbort);
      }
      abort.throwIfAborted();
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          redirect: "manual",
          signal: abort,
          ...(egress.proxy ? { proxy: egress.proxy } : {}),
          headers: {
            "user-agent": USER_AGENT,
            accept,
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
          },
        });
      } catch (err) {
        if (abort.aborted) throw new FetchError(`请求超时或被取消：${url.host}`);
        if (egress.proxy) throw new FetchError(`经代理请求失败：${egress.explain(url) ?? (err as Error).message}`);
        throw new FetchError(`请求失败：${(err as Error).message}`);
      }
      const bridgeError = egress.proxy ? res.headers.get(BRIDGE_ERROR_HEADER) : null;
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
      if (mime && (kind === "document" && !ACCEPTED_TYPES.includes(mime) && !mime.endsWith("+xml")
        || kind === "json" && mime !== "application/json" && !mime.endsWith("+json"))) {
        await res.body?.cancel();
        throw new FetchError(`不支持的内容类型：${mime}`);
      }
      if (kind === "image" && Number(res.headers.get("content-length")) > MAX_IMAGE_BYTES) {
        await res.body?.cancel();
        throw new FetchError("图片超过 4 MB");
      }
      const { bytes, truncated } = await this.readCapped(res, kind === "image" ? MAX_IMAGE_BYTES : this.maxBytes, abort);
      return { url: url.toString(), contentType, bytes, truncated };
    }
  }

  /** Fetches and cleans: feeds become items, pages become article text. */
  async fetchClean(rawUrl: string, mode: CleanMode = "auto", signal?: AbortSignal, req: FetchRequestOptions = {}): Promise<CleanResult> {
    const url = URL.parse(rawUrl);
    const status = url && !url.username && !url.password && !url.port && ["https:", "http:"].includes(url.protocol)
      && /^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(url.hostname)
      && /^(\/[a-z0-9_]+\/status\/\d+)(?:\/(?:photo|video)\/\d+)?\/?$/i.exec(url.pathname)?.[1];
    if (mode !== "rss" && url && status) {
      signal = AbortSignal.any([AbortSignal.timeout(this.timeoutMs), ...(signal ? [signal] : [])]);
      try {
        const api = await this.fetchText(`https://api.fxtwitter.com${status}`, signal, req, "json");
        const tweet = JSON.parse(api.body)?.tweet;
        if (!api.truncated && typeof tweet?.text === "string") {
          const photos: unknown[] = Array.isArray(tweet.media?.photos) ? tweet.media.photos : [];
          const images = new Set<string>();
          for (const photo of photos) {
            const raw: unknown = (photo as { url?: unknown } | null)?.url;
            const image = typeof raw === "string" ? imageUrl(raw) : undefined;
            if (image) images.add(image);
            if (images.size >= 10) break;
          }
          return {
            url: url.href, kind: "article", title: "X / Twitter", description: "", text: tweet.text.slice(0, 12_000),
            items: [], images: [...images], truncated: tweet.text.length > 12_000,
          };
        }
      } catch {
        signal?.throwIfAborted();
        // The public embed service is optional. Retry the original page through the same egress policy.
      }
    }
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
      images: extractImageUrls(doc.body, doc.url),
      truncated: doc.truncated,
    };
  }

  private async readCapped(res: Response, maxBytes: number, signal: AbortSignal): Promise<{ bytes: Uint8Array; truncated: boolean }> {
    if (!res.body) return { bytes: new Uint8Array(), truncated: false };
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        if (size + value.byteLength > maxBytes) {
          chunks.push(value.subarray(0, maxBytes - size));
          size = maxBytes;
          truncated = true;
          cancel();
          break;
        }
        chunks.push(value);
        size += value.byteLength;
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      reader.releaseLock();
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
