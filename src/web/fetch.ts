import { isIP } from "node:net";
import { USER_AGENT } from "../config";
import { imageMime, MAX_IMAGE_BYTES } from "../llm/media";
import type { LlmImagePart } from "../llm/types";
import { extractArticle, extractImageUrls, type FeedItem, imageUrl, parseFeed } from "./extract";
import { errorParam, LocalizedError, msg, type Msg } from "../i18n";
import { BRIDGE_ERROR_HEADER, proxyReason } from "./socks";
import { assertPublicUrl, BlockedUrlError, isPublicIp, type LookupFn, systemLookup } from "./ssrf";

export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_REDIRECTS = 3;
/** Article text kept by default, and for a caller that pages through a long page (`full`). */
export const ARTICLE_MAX_CHARS = 12_000;
export const ARTICLE_FULL_MAX_CHARS = 200_000;
/** How long a cleaned page is kept for a caller that asks for the cache, and how many are kept. */
export const CLEAN_CACHE_TTL_MS = 10 * 60_000;
export const CLEAN_CACHE_ENTRIES = 24;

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

function isJsonMime(mime: string): boolean {
  return mime === "application/json" || mime.endsWith("+json");
}

/**
 * A JSON page as indented text, so it pages and reads line by line. Only the whitespace changes: every string,
 * number and literal is copied exactly as received, so a 64-bit id, `-0`, `1e400` and repeated keys survive
 * (`JSON.parse` and back would round, drop or merge them). Text that is cut off by the byte cap or is not
 * valid JSON stays exactly as received. Formatting stops once the output passes what a caller can page through.
 */
export function prettyJson(body: string, truncated: boolean): string {
  if (truncated) return body;
  try {
    JSON.parse(body);
  } catch {
    return body;
  }
  const limit = ARTICLE_FULL_MAX_CHARS + 1;
  const space = /[ \t\n\r]/;
  const stop = /[ \t\n\r,:[\]{}"]/;
  const pad = (depth: number) => "\n" + "  ".repeat(depth);
  let out = "";
  let depth = 0;
  let i = 0;
  while (i < body.length && out.length <= limit) {
    const c = body[i]!;
    if (space.test(c)) {
      i++;
    } else if (c === '"') {
      let j = i + 1;
      while (body[j] !== '"') j += body[j] === "\\" ? 2 : 1;
      out += body.slice(i, j + 1);
      i = j + 1;
    } else if (c === "{" || c === "[") {
      let j = i + 1;
      while (space.test(body[j]!)) j++;
      if (body[j] === (c === "{" ? "}" : "]")) {
        out += c + body[j];
        i = j + 1;
      } else {
        depth++;
        out += c + pad(depth);
        i++;
      }
    } else if (c === "}" || c === "]") {
      depth--;
      out += pad(depth) + c;
      i++;
    } else if (c === ",") {
      out += "," + pad(depth);
      i++;
    } else if (c === ":") {
      out += ": ";
      i++;
    } else {
      let j = i;
      while (j < body.length && !stop.test(body[j]!)) j++;
      out += body.slice(i, j);
      i = j;
    }
  }
  return out;
}

export class FetchError extends LocalizedError {
  override name = "FetchError";
  constructor(message?: string | Msg, options?: ErrorOptions) {
    super(message ?? "", options);
  }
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
  /** Article text (at most `ARTICLE_MAX_CHARS`, or `ARTICLE_FULL_MAX_CHARS` when asked in full); empty for feeds. */
  text: string;
  items: FeedItem[];
  images?: string[];
  truncated: boolean;
}

/** Who may make the bot fetch a page without a proxy (the target sees the server's IP). */
export type DirectAccess = "owner" | "all" | "none";
type FetchImpl = (url: URL, init: RequestInit & { proxy?: Bun.FetchProxyOption; tls?: { serverName: string } }) => Promise<Response>;

/** Replaces a checked endpoint address while retaining its original host for HTTP and TLS. */
export function pinCheckedAddress(endpoint: URL, address: string): URL {
  const target = new URL(endpoint);
  target.hostname = isIP(address) === 6 ? `[${address}]` : address;
  return target;
}

export function tlsServerName(endpoint: URL): string {
  return endpoint.hostname.replace(/^\[|\]$/g, "");
}

export interface WebFetcherOptions {
  lookup?: LookupFn;
  /** Address policy; tests may relax it to reach a local server. */
  isAllowedIp?: (ip: string) => boolean;
  fetchImpl?: FetchImpl;
  /**
   * Connect to the address the public-address check saw, with the page's own
   * host name in the `Host` header and the TLS handshake. On unless `fetchImpl`
   * replaces the network (a stand-in has no connection to pin).
   */
  pin?: boolean;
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
  /** Clock of the page cache, for tests. */
  now?: () => number;
  /** The proxy's own reason for a failed request (fetch only says the CONNECT was refused). */
  explainProxyError?: (url: URL) => string | undefined;
}

export interface FetchRequestOptions {
  /** The owner asked for it (directly or through a job the owner created). */
  byOwner?: boolean;
  /** Keep the whole article text (for paging) instead of its first part. */
  full?: boolean;
  /** Reuse a page cleaned in the last ten minutes, and keep this one. The access rules are checked first either way. */
  cache?: boolean;
}

function charsetOf(contentType: string, head: Uint8Array): string {
  const mime = contentType.split(";")[0]?.trim() ?? "";
  if (isJsonMime(mime)) return "utf-8";
  const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader.toLowerCase();
  const html = mime === "text/html" || mime === "";
  if (!html && mime !== "application/xml" && mime !== "text/xml" && !mime.endsWith("+xml")) return "utf-8";
  const sniff = new TextDecoder("windows-1252" as Encoding).decode(head.subarray(0, 2048));
  const declaration = html ? /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i : /<\?xml\s+[^>]*encoding\s*=\s*["']([\w-]+)/i;
  return declaration.exec(sniff)?.[1]?.toLowerCase() ?? "utf-8";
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
  private readonly pin: boolean;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly proxy: WebFetcherOptions["proxy"];
  private readonly remoteDns: boolean;
  private readonly directAccess: DirectAccess;
  private readonly redact: (text: string) => string;
  private readonly explainProxyError: (url: URL) => string | undefined;
  private readonly routeOf: (() => import("./proxy-router").EgressRoute) | undefined;
  private readonly now: () => number;
  /** Cleaned pages by URL and mode, oldest first. */
  private readonly cleaned = new Map<string, { at: number; result: CleanResult }>();

  constructor(opts: WebFetcherOptions = {}) {
    this.lookup = opts.lookup ?? systemLookup;
    this.isAllowedIp = opts.isAllowedIp ?? isPublicIp;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.pin = opts.pin ?? opts.fetchImpl === undefined;
    this.timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES;
    this.proxy = opts.proxy;
    this.remoteDns = opts.proxy !== undefined && opts.remoteDns === true;
    this.directAccess = opts.directAccess ?? "all";
    this.redact = opts.redact ?? ((t) => t);
    this.explainProxyError = opts.explainProxyError ?? (() => undefined);
    this.routeOf = opts.route;
    this.now = opts.now ?? Date.now;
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

  /** Complete JSON text for a caller with its own parser. Never return a truncated snapshot. */
  async fetchJsonText(rawUrl: string, opts: { byOwner?: boolean; signal?: AbortSignal; maxBytes?: number } = {}): Promise<string> {
    const limit = opts.maxBytes ?? this.maxBytes;
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Invalid JSON byte limit");
    const max = Math.min(limit, MAX_JSON_BYTES);
    const doc = await this.fetchText(rawUrl, opts.signal, opts, "json", max);
    if (doc.truncated) throw new FetchError(msg("connectors.http.tooLarge", { max, target: new URL(doc.url).host }));
    return doc.body;
  }

  private async fetchText(rawUrl: string, signal: AbortSignal | undefined, req: FetchRequestOptions, kind: "document" | "json" | "page", maxBytes = this.maxBytes): Promise<FetchedDocument> {
    const { bytes, contentType, url, truncated } = await this.fetchBytes(rawUrl, signal, req, kind, maxBytes);
    const charset = kind === "json" ? "utf-8" : charsetOf(contentType, bytes);
    return { url, contentType, body: this.redact(decode(bytes, charset)), truncated };
  }

  async fetchImage(rawUrl: string, signal?: AbortSignal, req: FetchRequestOptions = {}): Promise<LlmImagePart> {
    const { bytes, truncated } = await this.fetchBytes(rawUrl, signal, req, "image");
    if (truncated) throw new FetchError(msg("net.fetch.imageTooLarge"));
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const mimeType = imageMime(buffer);
    if (!mimeType) throw new FetchError(msg("net.fetch.notImage"));
    return { type: "image", mimeType, base64: buffer.toString("base64") };
  }

  /** Whether the proxy and direct-access rules let this caller fetch at all (a tool that could only fail is not offered). */
  allows(req: FetchRequestOptions = {}): boolean {
    try {
      this.admit(req);
      return true;
    } catch {
      return false;
    }
  }

  /** The route of this request, or a `FetchError` when the proxy and direct-access rules refuse it. */
  private admit(req: FetchRequestOptions) {
    const egress = this.egress();
    if (egress.unavailable) throw new FetchError(msg("net.fetch.proxyUnavailable"));
    if (!egress.proxy && egress.directAccess !== "all" && !(egress.directAccess === "owner" && req.byOwner)) {
      throw new FetchError(msg(egress.directAccess === "none" ? "net.fetch.directBlocked" : "net.fetch.directOwnerOnly"));
    }
    return egress;
  }

  private async fetchBytes(rawUrl: string, signal: AbortSignal | undefined, req: FetchRequestOptions, kind: "document" | "json" | "page" | "image", maxBytes = this.maxBytes) {
    const egress = this.admit(req);
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new FetchError(msg("net.request.invalidUrl", { url: rawUrl }));
    }
    const abort = AbortSignal.any([AbortSignal.timeout(this.timeoutMs), ...(signal ? [signal] : [])]);
    const accept = kind === "image" ? "image/jpeg,image/png,image/webp" : kind === "json" ? "application/json"
      : kind === "page" ? "text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml;q=0.9,application/json;q=0.9,text/plain;q=0.8"
      : "text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml;q=0.9,text/plain;q=0.8";
    for (let hop = 0; ; hop++) {
      abort.throwIfAborted();
      let onAbort: (() => void) | undefined;
      let resolved: string[] = [];
      try {
        const canceled = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new FetchError(msg("net.request.canceled")));
          abort.addEventListener("abort", onAbort, { once: true });
        });
        const lookup: LookupFn = async (host) => (resolved = await this.lookup(host));
        await Promise.race([assertPublicUrl(url, lookup, this.isAllowedIp, !egress.remoteDns), canceled]);
      } finally {
        if (onAbort) abort.removeEventListener("abort", onAbort);
      }
      abort.throwIfAborted();
      // The address that was checked is the one connected to: a name that resolves elsewhere a moment
      // later leads nowhere new. A proxy that resolves names itself gives nothing to pin.
      const address = this.pin ? (resolved.find((ip) => isIP(ip) === 4) ?? resolved[0]) : undefined;
      const target = address ? pinCheckedAddress(url, address) : new URL(url);
      let res: Response;
      try {
        res = await this.fetchImpl(target, {
          redirect: "manual",
          signal: abort,
          ...(egress.proxy ? { proxy: egress.proxy } : {}),
          ...(address ? { tls: { serverName: tlsServerName(url) } } : {}),
          headers: {
            "user-agent": USER_AGENT,
            accept,
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
            ...(address ? { host: url.host } : {}),
          },
        });
      } catch (err) {
        if (abort.aborted) throw new FetchError(msg("net.request.canceledHost", { host: url.host }));
        if (egress.proxy) {
          const why = egress.explain(target);
          throw new FetchError(msg("net.request.viaProxyFailed", { reason: why === undefined ? errorParam(err) : proxyReason(why) }));
        }
        throw new FetchError(msg("net.request.failed", { reason: errorParam(err) }));
      }
      const bridgeError = egress.proxy ? res.headers.get(BRIDGE_ERROR_HEADER) : null;
      if (bridgeError !== null) {
        await res.body?.cancel();
        throw new FetchError(msg("net.request.viaProxyFailed", { reason: proxyReason(decodeURIComponent(bridgeError)) }));
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        await res.body?.cancel();
        if (hop >= MAX_REDIRECTS) throw new FetchError(msg("net.request.tooManyRedirects"));
        url = new URL(res.headers.get("location") as string, url);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new FetchError(msg("net.fetch.httpStatus", { status: res.status, host: url.host }));
      }
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      const mime = contentType.split(";")[0]?.trim() ?? "";
      const readable = ACCEPTED_TYPES.includes(mime) || mime.endsWith("+xml");
      if (mime && (kind === "document" && !readable
        || kind === "json" && !isJsonMime(mime)
        || kind === "page" && !readable && !isJsonMime(mime))) {
        await res.body?.cancel();
        throw new FetchError(msg("net.fetch.unsupportedType", { mime }));
      }
      if (kind === "image" && Number(res.headers.get("content-length")) > MAX_IMAGE_BYTES) {
        await res.body?.cancel();
        throw new FetchError(msg("net.fetch.imageTooLarge"));
      }
      const { bytes, truncated } = await this.readCapped(res, kind === "image" ? MAX_IMAGE_BYTES : maxBytes, abort);
      return { url: url.toString(), contentType, bytes, truncated };
    }
  }

  /** Fetches and cleans: feeds become items, pages become article text. */
  async fetchClean(rawUrl: string, mode: CleanMode = "auto", signal?: AbortSignal, req: FetchRequestOptions = {}): Promise<CleanResult> {
    if (!req.cache) return this.clean(rawUrl, mode, signal, req);
    // A kept page is only handed to a request that would have been allowed to fetch it.
    const egress = this.admit(req);
    // A site may answer the proxy's address and the server's own differently: a page is kept per route.
    const key = `${mode}${req.full ? "+full" : ""} ${egress.proxy ? "proxy" : "direct"} ${URL.parse(rawUrl)?.href ?? rawUrl}`;
    const now = this.now();
    for (const [k, entry] of this.cleaned) {
      if (now - entry.at < CLEAN_CACHE_TTL_MS) break;
      this.cleaned.delete(k);
    }
    const kept = this.cleaned.get(key);
    if (kept) return kept.result;
    const result = await this.clean(rawUrl, mode, signal, req);
    this.cleaned.delete(key);
    this.cleaned.set(key, { at: this.now(), result });
    while (this.cleaned.size > CLEAN_CACHE_ENTRIES) this.cleaned.delete(this.cleaned.keys().next().value!);
    return result;
  }

  private async clean(rawUrl: string, mode: CleanMode, signal: AbortSignal | undefined, req: FetchRequestOptions): Promise<CleanResult> {
    const maxChars = req.full ? ARTICLE_FULL_MAX_CHARS : ARTICLE_MAX_CHARS;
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
            url: url.href, kind: "article", title: "X / Twitter", description: "", text: tweet.text.slice(0, maxChars),
            items: [], images: [...images], truncated: tweet.text.length > maxChars,
          };
        }
      } catch {
        signal?.throwIfAborted();
        // The public embed service is optional. Retry the original page through the same egress policy.
      }
    }
    // A page a person asks to read may be a JSON endpoint; `fetchDocument` (feeds, connectors) stays strict.
    const doc = await this.fetchText(rawUrl, signal, req, "page");
    if (isJsonMime(doc.contentType.split(";")[0]?.trim() ?? "")) {
      if (mode === "rss") throw new FetchError(msg("net.fetch.notFeed"));
      const text = prettyJson(doc.body, doc.truncated);
      return {
        url: doc.url, kind: "article", title: "", description: "", text: text.slice(0, maxChars),
        items: [], images: [], truncated: doc.truncated || text.length > maxChars,
      };
    }
    if (mode !== "article") {
      const feed = parseFeed(doc.body, doc.url);
      if (feed) {
        return { url: doc.url, kind: "feed", title: feed.title, description: "", text: "", items: feed.items, truncated: doc.truncated };
      }
      if (mode === "rss") throw new FetchError(msg("net.fetch.notFeed"));
    }
    const article = extractArticle(doc.body, maxChars);
    return {
      url: doc.url,
      kind: "article",
      title: article.title,
      description: article.description,
      text: article.text,
      items: [],
      images: extractImageUrls(doc.body, doc.url),
      truncated: doc.truncated || article.clipped,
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
