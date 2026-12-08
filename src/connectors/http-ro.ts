import { USER_AGENT } from "../config";
import { BRIDGE_ERROR_HEADER } from "../web/socks";
import { assertPublicUrl, isPublicIp, type LookupFn, systemLookup } from "../web/ssrf";

/**
 * Read-only outbound connector (§12.3.3): the only HTTP surface playbooks use
 * to collect data. Writes are blocked at the protocol layer: requests are
 * GET/HEAD only, and the single POST path carries a GraphQL document that was
 * lexically verified to contain nothing but queries and fragments. Every hop is
 * SSRF-checked, leaves through `WEB_PROXY` when configured and is byte-capped.
 */

export const CONNECTOR_TIMEOUT_MS = 20_000;
export const CONNECTOR_MAX_BYTES = 4 * 1024 * 1024;
export const CONNECTOR_MAX_REDIRECTS = 3;
export const DEFAULT_MAX_PAGES = 20;
const SNIPPET_BYTES = 2048;
const JSON_SCALAR = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;

/** A request that could change remote state was attempted. Never retried. */
export class ReadOnlyViolationError extends Error {
  override name = "ReadOnlyViolationError";
}

/** Transport, policy or decoding failure (no HTTP status to report). */
export class ConnectorError extends Error {
  override name = "ConnectorError";
}

/** The server answered with a non-2xx status. */
export class ConnectorHttpError extends ConnectorError {
  override name = "ConnectorHttpError";
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
    readonly bodySnippet: string,
    readonly rateLimitRemaining?: number,
    readonly rateLimitReset?: number,
    readonly retryAfter?: string,
    readonly acceptedPermissions?: string,
  ) {
    super(message);
  }
}

/** The GraphQL endpoint returned an `errors` array. `data` keeps any partial result. */
export class GraphqlResponseError extends ConnectorError {
  override name = "GraphqlResponseError";
  constructor(
    message: string,
    readonly errors: Array<{ message: string; type?: string; path?: unknown }>,
    readonly data: unknown,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------- GraphQL guard

type GqlToken = { kind: "name"; value: string } | { kind: "punct"; value: string };

/** Lexes a GraphQL document, dropping comments, strings, commas and whitespace. */
function lexGraphql(src: string): GqlToken[] {
  const out: GqlToken[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i] as string;
    if (c === "#") {
      while (i < n && src[i] !== "\n" && src[i] !== "\r") i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c.charCodeAt(0) === 0xfeff) {
      i++;
      continue;
    }
    if (src.startsWith('"""', i)) {
      const end = findBlockStringEnd(src, i + 3);
      if (end < 0) throw new ReadOnlyViolationError("GraphQL 文档包含未闭合的块字符串");
      i = end + 3;
      continue;
    }
    if (c === '"') {
      i++;
      let closed = false;
      while (i < n) {
        const d = src[i];
        if (d === "\\") {
          i += 2;
          continue;
        }
        if (d === "\n" || d === "\r") break;
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) throw new ReadOnlyViolationError("GraphQL 文档包含未闭合的字符串");
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /\w/.test(src[j] as string)) j++;
      out.push({ kind: "name", value: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[-0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.+-]/.test(src[j] as string)) j++;
      i = j; // numbers carry no structure
      continue;
    }
    if (src.startsWith("...", i)) {
      out.push({ kind: "punct", value: "..." });
      i += 3;
      continue;
    }
    if ("{}()[]:=@$!|&".includes(c)) {
      out.push({ kind: "punct", value: c });
      i++;
      continue;
    }
    throw new ReadOnlyViolationError(`GraphQL 文档包含无法识别的字符：${JSON.stringify(c)}`);
  }
  return out;
}

function findBlockStringEnd(src: string, from: number): number {
  for (let i = from; i < src.length; i++) {
    if (src[i] === "\\" && src.startsWith('\\"""', i)) {
      i += 3;
      continue;
    }
    if (src.startsWith('"""', i)) return i;
  }
  return -1;
}

/**
 * Throws ReadOnlyViolationError unless `query` is a GraphQL document made only
 * of query operations (named or `{ … }` shorthand) and fragment definitions.
 * Mutations, subscriptions, type-system definitions and malformed documents are
 * all refused, so a write can never be smuggled through the POST transport.
 */
export function assertReadOnlyGraphql(query: string): void {
  if (typeof query !== "string" || !query.trim()) throw new ReadOnlyViolationError("GraphQL 查询为空");
  const tokens = lexGraphql(query);
  if (!tokens.length) throw new ReadOnlyViolationError("GraphQL 查询为空");
  let i = 0;
  let operations = 0;
  const isPunct = (t: GqlToken | undefined, v: string) => t?.kind === "punct" && t.value === v;

  /** Consumes a balanced selection set starting at `{`; returns the index after it. */
  const skipSelectionSet = (start: number): number => {
    let brace = 0;
    let paren = 0;
    for (let k = start; k < tokens.length; k++) {
      const t = tokens[k] as GqlToken;
      if (t.kind !== "punct") continue;
      if (t.value === "{") brace++;
      else if (t.value === "}") brace--;
      else if (t.value === "(") paren++;
      else if (t.value === ")") paren--;
      if (brace < 0 || paren < 0) throw new ReadOnlyViolationError("GraphQL 文档括号不匹配");
      if (brace === 0) {
        if (paren !== 0) throw new ReadOnlyViolationError("GraphQL 文档括号不匹配");
        return k + 1;
      }
    }
    throw new ReadOnlyViolationError("GraphQL 文档括号不匹配");
  };

  while (i < tokens.length) {
    const t = tokens[i] as GqlToken;
    if (isPunct(t, "{")) {
      operations++;
      i = skipSelectionSet(i);
      continue;
    }
    if (t.kind !== "name") throw new ReadOnlyViolationError(`GraphQL 文档顶层出现意外的符号：${t.value}`);
    const keyword = t.value;
    if (keyword === "mutation" || keyword === "subscription") {
      throw new ReadOnlyViolationError(`只读连接器禁止 GraphQL ${keyword} 操作`);
    }
    if (keyword !== "query" && keyword !== "fragment") {
      throw new ReadOnlyViolationError(`GraphQL 文档顶层只允许 query 与 fragment：${keyword}`);
    }
    if (keyword === "query") operations++;
    // Header: name, variable definitions (may contain object defaults), directives.
    let paren = 0;
    let k = i + 1;
    for (; k < tokens.length; k++) {
      const h = tokens[k] as GqlToken;
      if (h.kind !== "punct") continue;
      if (h.value === "(") paren++;
      else if (h.value === ")") {
        paren--;
        if (paren < 0) throw new ReadOnlyViolationError("GraphQL 文档括号不匹配");
      } else if (h.value === "{" && paren === 0) break;
      else if (h.value === "}" && paren === 0) throw new ReadOnlyViolationError("GraphQL 文档括号不匹配");
    }
    if (k >= tokens.length) throw new ReadOnlyViolationError(`GraphQL ${keyword} 缺少选择集`);
    i = skipSelectionSet(k);
  }
  if (operations === 0) throw new ReadOnlyViolationError("GraphQL 文档没有任何 query 操作");
}

// ---------------------------------------------------------------- Link header

/** Parses an RFC 5988 / 8288 `Link` header and returns the `rel="next"` target. */
export function parseNextLink(linkHeader: string | null | undefined): string | null {
  if (!linkHeader) return null;
  const re = /<([^>]*)>([^<]*)/g;
  for (const m of linkHeader.matchAll(re)) {
    const params = m[2] ?? "";
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/i.exec(params);
    const rels = (rel?.[1] ?? rel?.[2] ?? "").toLowerCase().split(/\s+/);
    if (rels.includes("next")) return m[1] ?? null;
  }
  return null;
}

// ---------------------------------------------------------------- client

import type { DirectAccess } from "../web/fetch";

export type { DirectAccess };

export interface ReadOnlyHttpClientOptions {
  /** Proxy for every request; never falls back to a direct connection. */
  proxy?: Exclude<Bun.FetchProxyOption, false>;
  /** The proxy resolves host names (socks5h): skip local DNS. */
  remoteDns?: boolean;
  /** Without a proxy: who may trigger requests. Default "all". */
  directAccess?: DirectAccess;
  lookup?: LookupFn;
  /** Address policy; tests may relax it to reach a local server. */
  isAllowedIp?: (ip: string) => boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Default response cap in bytes (4 MB). */
  maxBytes?: number;
  /** Applied to every response body before parsing. */
  redact?: (text: string) => string;
  /** The proxy's own reason for a failed request. */
  explainProxyError?: (url: URL) => string | undefined;
  /** Per-request route from the `ProxyRouter`; overrides `proxy`, `remoteDns`, `directAccess` and `explainProxyError`. */
  route?: () => import("../web/proxy-router").EgressRoute;
}

export type ReadOnlyMethod = "GET" | "HEAD";

/** A vault header supplied by trusted runtime code, scoped to the initial origin. */
export interface RequestCredential {
  header: string;
  value: string;
  scheme?: string;
}

export interface RequestJsonInput {
  url: string;
  method?: ReadOnlyMethod;
  headers?: Record<string, string>;
  credential?: RequestCredential;
  signal?: AbortSignal;
  byOwner?: boolean;
  maxBytes?: number;
}

export interface JsonResponse<T> {
  status: number;
  ok: boolean;
  /** Final URL after redirects. */
  url: string;
  headers: Headers;
  /** Parsed JSON body; null for HEAD, empty or non-JSON error bodies. */
  data: T | null;
  rawText: string;
}

export interface GraphqlQueryInput {
  url: string;
  query: string;
  variables?: Record<string, unknown>;
  headers?: Record<string, string>;
  credential?: RequestCredential;
  signal?: AbortSignal;
  byOwner?: boolean;
  maxBytes?: number;
}

export interface PaginateRestOptions<T> {
  credential?: RequestCredential;
  url: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  byOwner?: boolean;
  maxPages?: number;
  /** Pulls the page's items out of the body. Default: the body must be an array. */
  extract?: (data: unknown) => T[];
}

export interface PaginatedResult<T> {
  items: T[];
  pages: number;
  /** More pages existed beyond `maxPages` (or a cursor loop was cut). */
  truncated: boolean;
}

export interface PaginateGraphqlOptions<TNode> {
  url: string;
  query: string;
  variables?: Record<string, unknown>;
  /** Variable that receives the cursor. Default "after". */
  cursorVariable?: string;
  extractPage: (data: unknown) => { nodes: TNode[]; hasNextPage: boolean; endCursor?: string | null };
  headers?: Record<string, string>;
  signal?: AbortSignal;
  byOwner?: boolean;
  maxPages?: number;
}

interface RawRequest {
  httpsOnly?: boolean;
  url: string;
  method: "GET" | "HEAD" | "POST";
  headers: Record<string, string>;
  credential?: RequestCredential;
  body?: string;
  signal?: AbortSignal;
  byOwner?: boolean;
  maxBytes?: number;
}

function numHeader(h: Headers, name: string): number | undefined {
  const v = h.get(name);
  if (v === null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export class ReadOnlyHttpClient {
  readonly #lookup: LookupFn;
  readonly #isAllowedIp: (ip: string) => boolean;
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #proxy: ReadOnlyHttpClientOptions["proxy"];
  readonly #remoteDns: boolean;
  readonly #directAccess: DirectAccess;
  readonly #redact: (text: string) => string;
  readonly #explainProxyError: (url: URL) => string | undefined;
  readonly #route: ReadOnlyHttpClientOptions["route"];

  constructor(opts: ReadOnlyHttpClientOptions = {}) {
    this.#lookup = opts.lookup ?? systemLookup;
    this.#isAllowedIp = opts.isAllowedIp ?? isPublicIp;
    this.#fetchImpl = opts.fetchImpl ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? CONNECTOR_TIMEOUT_MS;
    this.#maxBytes = opts.maxBytes ?? CONNECTOR_MAX_BYTES;
    this.#proxy = opts.proxy;
    this.#remoteDns = opts.proxy !== undefined && opts.remoteDns === true;
    this.#directAccess = opts.directAccess ?? "all";
    this.#redact = opts.redact ?? ((t) => t);
    this.#explainProxyError = opts.explainProxyError ?? (() => undefined);
    this.#route = opts.route;
  }

  /** The route of the next request: the router's when one is wired, else the fixed options. */
  #egress(): { proxy?: Exclude<Bun.FetchProxyOption, false>; remoteDns: boolean; directAccess: DirectAccess; explain: (url: URL) => string | undefined; unavailable: boolean } {
    if (!this.#route) return { proxy: this.#proxy, remoteDns: this.#remoteDns, directAccess: this.#directAccess, explain: this.#explainProxyError, unavailable: false };
    const route = this.#route();
    return { proxy: route.proxy, remoteDns: route.remoteDns, directAccess: route.directAccess, explain: route.explainProxyError ?? (() => undefined), unavailable: route.unavailable };
  }

  async assertPublicDestination(url: string): Promise<void> {
    await assertPublicUrl(new URL(url), this.#lookup, this.#isAllowedIp, !this.#egress().remoteDns);
  }

  async getBytes(input: Pick<RequestJsonInput, "url" | "headers" | "byOwner" | "maxBytes" | "signal"> & { httpsOnly?: boolean }) {
    const { status, ok, url, bytes } = await this.#send({ ...input, method: "GET", headers: input.headers ?? {} }, true);
    return { status, ok, url, bytes: bytes ?? new Uint8Array() };
  }

  get proxied(): boolean {
    return this.#egress().proxy !== undefined;
  }

  /**
   * GET/HEAD a JSON resource. HTTP error statuses are returned (`ok: false`),
   * not thrown; policy, transport and size failures throw.
   */
  async requestJson<T = unknown>(input: RequestJsonInput): Promise<JsonResponse<T>> {
    const method: unknown = input.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      throw new ReadOnlyViolationError(`只读连接器禁止 ${String(method)} 请求，仅允许 GET / HEAD`);
    }
    if ((input as { body?: unknown }).body !== undefined) throw new ReadOnlyViolationError("只读连接器的请求不能携带请求体");
    return this.#send<T>({
      url: input.url,
      method,
      headers: { accept: "application/json", ...input.headers },
      credential: input.credential,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.byOwner !== undefined ? { byOwner: input.byOwner } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
    });
  }

  /** Runs a verified read-only GraphQL query and returns its `data`. */
  async graphqlQuery<T = unknown>(input: GraphqlQueryInput): Promise<T> {
    assertReadOnlyGraphql(input.query);
    const res = await this.#send<{ data?: T; errors?: Array<{ message: string; type?: string; path?: unknown }> }>({
      url: input.url,
      method: "POST",
      headers: { accept: "application/json", ...input.headers, "content-type": "application/json" },
      credential: input.credential,
      body: JSON.stringify({ query: input.query, variables: input.variables ?? {} }),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.byOwner !== undefined ? { byOwner: input.byOwner } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
    });
    if (!res.ok) throw httpError(res);
    const body = res.data;
    if (!body || typeof body !== "object") throw new ConnectorError(`GraphQL 响应格式无效：${new URL(res.url).host}`);
    if (Array.isArray(body.errors) && body.errors.length) {
      const errors = body.errors.map((e) => ({ ...e, message: String(e?.message ?? "unknown error") }));
      throw new GraphqlResponseError(`GraphQL 错误：${errors.map((e) => e.message).join("; ")}`, errors, body.data ?? null);
    }
    if (body.data === undefined || body.data === null) throw new ConnectorError("GraphQL 响应缺少 data");
    return body.data;
  }

  /** Follows `Link: rel="next"` across every page (same origin only) up to `maxPages`. */
  async paginateRest<T = unknown>(opts: PaginateRestOptions<T>): Promise<PaginatedResult<T>> {
    const maxPages = Math.max(1, opts.maxPages ?? DEFAULT_MAX_PAGES);
    const origin = new URL(opts.url).origin;
    const seen = new Set<string>();
    const items: T[] = [];
    let next: string | null = opts.url;
    let pages = 0;
    while (next) {
      if (pages >= maxPages) return { items, pages, truncated: true };
      if (seen.has(next)) return { items, pages, truncated: true };
      seen.add(next);
      const res: JsonResponse<unknown> = await this.requestJson({
        url: next,
        credential: opts.credential,
        ...(opts.headers ? { headers: opts.headers } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.byOwner !== undefined ? { byOwner: opts.byOwner } : {}),
      });
      if (!res.ok) throw httpError(res);
      pages++;
      const pageItems = opts.extract ? opts.extract(res.data) : res.data;
      if (!Array.isArray(pageItems)) throw new ConnectorError(`分页响应不是数组：${new URL(res.url).pathname}`);
      items.push(...(pageItems as T[]));
      const link = parseNextLink(res.headers.get("link"));
      if (!link) return { items, pages, truncated: false };
      const nextUrl = new URL(link, res.url);
      if (nextUrl.origin !== origin) throw new ConnectorError(`分页链接跨域，已拒绝：${nextUrl.origin}`);
      next = nextUrl.toString();
    }
    return { items, pages, truncated: false };
  }

  /** Cursor pagination over a read-only GraphQL connection, with loop and page guards. */
  async paginateGraphql<TNode = unknown>(opts: PaginateGraphqlOptions<TNode>): Promise<PaginatedResult<TNode>> {
    assertReadOnlyGraphql(opts.query);
    const maxPages = Math.max(1, opts.maxPages ?? DEFAULT_MAX_PAGES);
    const cursorVar = opts.cursorVariable ?? "after";
    const seen = new Set<string>();
    const items: TNode[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      if (pages >= maxPages) return { items, pages, truncated: true };
      const data = await this.graphqlQuery<unknown>({
        url: opts.url,
        query: opts.query,
        variables: { ...opts.variables, [cursorVar]: cursor },
        ...(opts.headers ? { headers: opts.headers } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.byOwner !== undefined ? { byOwner: opts.byOwner } : {}),
      });
      pages++;
      const page = opts.extractPage(data);
      items.push(...page.nodes);
      if (!page.hasNextPage) return { items, pages, truncated: false };
      const end = page.endCursor ?? null;
      if (!end || seen.has(end)) return { items, pages, truncated: true };
      seen.add(end);
      cursor = end;
    }
  }

  async #send<T>(req: RawRequest, raw = false): Promise<JsonResponse<T> & { bytes?: Uint8Array }> {
    const egress = this.#egress();
    if (egress.unavailable) throw new ConnectorError("出站代理已配置但当前不可用，为了不暴露服务器 IP，已暂停访问外部接口。");
    if (!egress.proxy && egress.directAccess !== "all" && !(egress.directAccess === "owner" && req.byOwner)) {
      throw new ConnectorError(
        egress.directAccess === "none"
          ? "机器人没有配置出站代理（WEB_PROXY），为了不暴露服务器 IP，已禁止直接访问外部接口。"
          : "机器人没有配置出站代理（WEB_PROXY），为了不暴露服务器 IP，只有主人的任务可以直接访问外部接口。",
      );
    }
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      throw new ConnectorError(`不是合法的链接：${req.url}`);
    }
    const headers: Record<string, string> = Object.assign(Object.create(null), { "user-agent": USER_AGENT });
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
    const credential = req.credential;
    const credentialHeader = credential?.header.toLowerCase();
    if (credential && credentialHeader !== undefined) {
      if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(credentialHeader) ||
          ["host", "connection", "content-length", "transfer-encoding", "proxy-authorization"].includes(credentialHeader) ||
          /[\r\n\0]/.test(credential.value + (credential.scheme ?? ""))) {
        throw new ConnectorError("凭据无法作为请求头发送。");
      }
      headers[credentialHeader] = credential.scheme ? `${credential.scheme} ${credential.value}` : credential.value;
    }
    const redactCredential = (text: string) => credential?.value ? text.split(credential.value).join("[redacted]") : text;
    const redactBody = (body: string) => {
      if (!credential?.value) return this.#redact(body);
      // Scrub decoded JSON strings without breaking syntax for short or escaped credentials.
      return body.replace(JSON_SCALAR, (token) => {
        if (token.startsWith('"')) return JSON.stringify(this.#redact(redactCredential(JSON.parse(token))));
        return token === credential.value ? '"[redacted]"' : token;
      });
    };
    const maxBytes = req.maxBytes ?? this.#maxBytes;
    const abort = AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), ...(req.signal ? [req.signal] : [])]);
    let method = req.method;
    for (let hop = 0; ; hop++) {
      if (req.httpsOnly && url.protocol !== "https:") throw new ReadOnlyViolationError("HTTPS is required");
      await assertPublicUrl(url, this.#lookup, this.#isAllowedIp, !egress.remoteDns);
      let res: Response;
      try {
        res = await this.#fetchImpl(url, {
          method,
          redirect: "manual",
          signal: abort,
          headers,
          ...(method === "POST" && req.body !== undefined ? { body: req.body } : {}),
          ...(egress.proxy ? { proxy: egress.proxy } : {}),
        });
      } catch (err) {
        if (abort.aborted) throw new ConnectorError(`请求超时或被取消：${url.host}`);
        const detail = redactCredential((egress.proxy ? egress.explain(url) : undefined) ?? (err as Error).message);
        throw new ConnectorError(`${egress.proxy ? "经代理请求失败" : "请求失败"}：${detail}`);
      }
      const bridgeError = egress.proxy ? res.headers.get(BRIDGE_ERROR_HEADER) : null;
      if (bridgeError !== null) {
        await res.body?.cancel();
        throw new ConnectorError(`经代理请求失败：${redactCredential(decodeURIComponent(bridgeError))}`);
      }
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (hop >= CONNECTOR_MAX_REDIRECTS) throw new ConnectorError("重定向次数过多");
        // Never turn a GraphQL POST into something else, and never replay it via 301/302/303.
        if (method === "POST" && res.status !== 307 && res.status !== 308) {
          throw new ConnectorError(`GraphQL 请求被重定向（HTTP ${res.status}），已拒绝跟随`);
        }
        const next = new URL(location, url);
        const destination = next.pathname + next.search;
        if (credential?.value && (destination.includes(credential.value) || destination.includes(encodeURIComponent(credential.value)))) {
          throw new ConnectorError("重定向地址包含凭据，已拒绝跟随。");
        }
        if (next.origin !== url.origin) {
          delete headers.authorization;
          delete headers.cookie;
          delete headers["proxy-authorization"];
          if (credentialHeader !== undefined) delete headers[credentialHeader];
        }
        url = next;
        continue;
      }
      const responseHeaders = credential
        ? new Headers([...res.headers].map(([key, value]) => [key, redactCredential(value)]))
        : res.headers;
      if (method === "HEAD") {
        await res.body?.cancel();
        return { status: res.status, ok: res.ok, url: url.toString(), headers: responseHeaders, data: null, rawText: "" };
      }
      const { bytes, truncated } = await readCapped(res, res.ok ? maxBytes : SNIPPET_BYTES);
      if (truncated && res.ok) throw new ConnectorError(`响应超过 ${maxBytes} 字节上限：${url.host}${url.pathname}`);
      if (raw) return { status: res.status, ok: res.ok, url: url.toString(), headers: responseHeaders, data: null, rawText: "", bytes };
      const text = new TextDecoder("utf-8").decode(bytes);
      let rawText = "";
      let data: T | null = null;
      try {
        rawText = redactBody(text);
        if (rawText.trim()) data = JSON.parse(rawText) as T;
      } catch {
        if (res.ok) throw new ConnectorError(`响应不是合法的 JSON：${url.host}${url.pathname}`);
        rawText = this.#redact(redactCredential(text));
      }
      return { status: res.status, ok: res.ok, url: url.toString(), headers: responseHeaders, data, rawText };
    }
  }
}

/** Builds the error for a non-2xx JSON response (bodies are never echoed beyond a short snippet). */
export function httpError(res: JsonResponse<unknown>): ConnectorHttpError {
  const snippet = res.rawText.slice(0, 500);
  const u = new URL(res.url);
  let detail = "";
  const message = (res.data as { message?: unknown } | null)?.message;
  if (typeof message === "string") detail = `：${message.slice(0, 200)}`;
  return new ConnectorHttpError(
    `HTTP ${res.status}：${u.host}${u.pathname}${detail}`,
    res.status,
    res.url,
    snippet,
    numHeader(res.headers, "x-ratelimit-remaining"),
    numHeader(res.headers, "x-ratelimit-reset"),
    res.headers.get("retry-after") ?? undefined,
    res.headers.get("x-accepted-github-permissions") ?? undefined,
  );
}

async function readCapped(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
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
