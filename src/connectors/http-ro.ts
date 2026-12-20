import { isIP } from "node:net";
import { USER_AGENT } from "../config";
import { errorParam, LocalizedError, msg, type Msg, type Param } from "../i18n";
import { pinCheckedAddress, tlsServerName } from "../web/fetch";
import { BRIDGE_ERROR_HEADER, proxyReason } from "../web/socks";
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
/** The most a caller may ask for with `maxBytes`; a larger, non-finite or non-positive value falls back to a cap. */
export const CONNECTOR_MAX_BYTES_CEILING = 32 * 1024 * 1024;
export const CONNECTOR_MAX_REDIRECTS = 3;
export const DEFAULT_MAX_PAGES = 20;
const SNIPPET_BYTES = 2048;
const JSON_SCALAR = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;

/** A request that could change remote state was attempted. Never retried. */
export class ReadOnlyViolationError extends LocalizedError {
  override name = "ReadOnlyViolationError";
  constructor(message?: string | Msg, options?: ErrorOptions) {
    super(message ?? "", options);
  }
}

/** Transport, policy or decoding failure (no HTTP status to report). */
export class ConnectorError extends LocalizedError {
  override name = "ConnectorError";
  constructor(message?: string | Msg, options?: ErrorOptions) {
    super(message ?? "", options);
  }
}

/** The answer is larger than the cap of the request (`maxBytes`). Asking again gives the same result. */
export class ConnectorTooLargeError extends ConnectorError {
  override name = "ConnectorTooLargeError";
}

/** The server answered with a non-2xx status. */
export class ConnectorHttpError extends ConnectorError {
  override name = "ConnectorHttpError";
  constructor(
    message: string | Msg,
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
    message: string | Msg,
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
      if (end < 0) throw new ReadOnlyViolationError(msg("connectors.graphql.unclosedBlockString"));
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
      if (!closed) throw new ReadOnlyViolationError(msg("connectors.graphql.unclosedString"));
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
    throw new ReadOnlyViolationError(msg("connectors.graphql.badCharacter", { char: JSON.stringify(c) }));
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
  if (typeof query !== "string" || !query.trim()) throw new ReadOnlyViolationError(msg("connectors.graphql.empty"));
  const tokens = lexGraphql(query);
  if (!tokens.length) throw new ReadOnlyViolationError(msg("connectors.graphql.empty"));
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
      if (brace < 0 || paren < 0) throw new ReadOnlyViolationError(msg("connectors.graphql.unbalanced"));
      if (brace === 0) {
        if (paren !== 0) throw new ReadOnlyViolationError(msg("connectors.graphql.unbalanced"));
        return k + 1;
      }
    }
    throw new ReadOnlyViolationError(msg("connectors.graphql.unbalanced"));
  };

  while (i < tokens.length) {
    const t = tokens[i] as GqlToken;
    if (isPunct(t, "{")) {
      operations++;
      i = skipSelectionSet(i);
      continue;
    }
    if (t.kind !== "name") throw new ReadOnlyViolationError(msg("connectors.graphql.unexpectedToken", { token: t.value }));
    const keyword = t.value;
    if (keyword === "mutation" || keyword === "subscription") {
      throw new ReadOnlyViolationError(msg("connectors.graphql.writeOperation", { keyword }));
    }
    if (keyword !== "query" && keyword !== "fragment") {
      throw new ReadOnlyViolationError(msg("connectors.graphql.topLevel", { keyword }));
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
        if (paren < 0) throw new ReadOnlyViolationError(msg("connectors.graphql.unbalanced"));
      } else if (h.value === "{" && paren === 0) break;
      else if (h.value === "}" && paren === 0) throw new ReadOnlyViolationError(msg("connectors.graphql.unbalanced"));
    }
    if (k >= tokens.length) throw new ReadOnlyViolationError(msg("connectors.graphql.noSelection", { keyword }));
    i = skipSelectionSet(k);
  }
  if (operations === 0) throw new ReadOnlyViolationError(msg("connectors.graphql.noQuery"));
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
  /** Connect to the checked address while retaining the original host. Defaults on with the real fetch implementation. */
  pin?: boolean;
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
  /** Called with every redirect target before it is requested; throws to refuse the hop. */
  allowRedirect?: (next: URL) => void;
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
  allowRedirect?: (next: URL) => void;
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
  allowRedirect?: (next: URL) => void;
}

function numHeader(h: Headers, name: string): number | undefined {
  const v = h.get(name);
  if (v === null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Limit a wait even when the underlying operation cannot itself be canceled. */
export async function waitForConnector<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([start(), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export class ReadOnlyHttpClient {
  readonly #lookup: LookupFn;
  readonly #isAllowedIp: (ip: string) => boolean;
  readonly #pin: boolean;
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
    this.#pin = opts.pin ?? opts.fetchImpl === undefined;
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
    await waitForConnector(AbortSignal.timeout(this.#timeoutMs), () =>
      assertPublicUrl(new URL(url), this.#lookup, this.#isAllowedIp, !this.#egress().remoteDns));
  }

  async getBytes(input: Pick<RequestJsonInput, "url" | "headers" | "byOwner" | "maxBytes" | "signal" | "credential" | "allowRedirect"> & { httpsOnly?: boolean }) {
    const { status, ok, url, headers, bytes } = await this.#send({ ...input, method: "GET", headers: input.headers ?? {} }, true);
    return { status, ok, url, headers, bytes: bytes ?? new Uint8Array() };
  }

  get proxied(): boolean {
    return this.#egress().proxy !== undefined;
  }

  /** Host only. Media sockets follow the same live webAndPlugins policy as plugin HTTP. */
  mediaSocketRoute() {
    const { proxy, unavailable, directAccess } = this.#egress();
    return { proxy, unavailable, directAccess };
  }

  /**
   * GET/HEAD a JSON resource. HTTP error statuses are returned (`ok: false`),
   * not thrown; policy, transport and size failures throw.
   */
  async requestJson<T = unknown>(input: RequestJsonInput): Promise<JsonResponse<T>> {
    const method: unknown = input.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      throw new ReadOnlyViolationError(msg("connectors.http.methodNotAllowed", { method: String(method) }));
    }
    if ((input as { body?: unknown }).body !== undefined) throw new ReadOnlyViolationError(msg("connectors.http.bodyNotAllowed"));
    return this.#send<T>({
      url: input.url,
      method,
      headers: { accept: "application/json", ...input.headers },
      credential: input.credential,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.byOwner !== undefined ? { byOwner: input.byOwner } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.allowRedirect ? { allowRedirect: input.allowRedirect } : {}),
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
      ...(input.allowRedirect ? { allowRedirect: input.allowRedirect } : {}),
    });
    if (!res.ok) throw httpError(res);
    const body = res.data;
    if (!body || typeof body !== "object") throw new ConnectorError(msg("connectors.graphql.invalidResponse", { host: new URL(res.url).host }));
    if (Array.isArray(body.errors) && body.errors.length) {
      const errors = body.errors.map((e) => ({ ...e, message: String(e?.message ?? "unknown error") }));
      throw new GraphqlResponseError(msg("connectors.graphql.errors", { errors: errors.map((e) => e.message).join("; ") }), errors, body.data ?? null);
    }
    if (body.data === undefined || body.data === null) throw new ConnectorError(msg("connectors.graphql.noData"));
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
      if (!Array.isArray(pageItems)) throw new ConnectorError(msg("connectors.http.pageNotArray", { path: new URL(res.url).pathname }));
      items.push(...(pageItems as T[]));
      const link = parseNextLink(res.headers.get("link"));
      if (!link) return { items, pages, truncated: false };
      const nextUrl = new URL(link, res.url);
      if (nextUrl.origin !== origin) throw new ConnectorError(msg("connectors.http.crossOriginPage", { origin: nextUrl.origin }));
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
    if (egress.unavailable) throw new ConnectorError(msg("connectors.http.proxyUnavailable"));
    if (!egress.proxy && egress.directAccess !== "all" && !(egress.directAccess === "owner" && req.byOwner)) {
      throw new ConnectorError(msg(egress.directAccess === "none" ? "connectors.http.directBlocked" : "connectors.http.directOwnerOnly"));
    }
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      throw new ConnectorError(msg("net.request.invalidUrl", { url: req.url }));
    }
    const headers: Record<string, string> = Object.assign(Object.create(null), { "user-agent": USER_AGENT });
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
    const credential = req.credential;
    const credentialHeader = credential?.header.toLowerCase();
    if (credential && credentialHeader !== undefined) {
      if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(credentialHeader) ||
          ["host", "connection", "content-length", "transfer-encoding", "proxy-authorization"].includes(credentialHeader) ||
          /[\r\n\0]/.test(credential.value + (credential.scheme ?? ""))) {
        throw new ConnectorError(msg("connectors.http.credentialHeader"));
      }
      headers[credentialHeader] = credential.scheme ? `${credential.scheme} ${credential.value}` : credential.value;
    }
    // The value as it stands, and as a JSON string or a query string would carry it.
    const credentialForms = credential?.value
      ? [...new Set([credential.value, JSON.stringify(credential.value).slice(1, -1), encodeURIComponent(credential.value)])]
      : [];
    const redactCredential = (text: string) => credentialForms.reduce((out, form) => out.split(form).join("[redacted]"), text);
    /** A body that was cut off may end in the beginning of the value: the tail that could hold it is dropped. */
    const cutTail = (text: string, truncated: boolean) => {
      if (!truncated || !credentialForms.length) return text;
      const longest = Math.max(...credentialForms.map((form) => form.length));
      return text.slice(0, Math.max(0, text.length - longest));
    };
    const redactParam = (value: Param): Param => typeof value === "string" ? redactCredential(value)
      : typeof value === "number" ? value
      : msg(value.key, value.params && Object.fromEntries(Object.entries(value.params).map(([name, inner]) => [name, redactParam(inner)])));
    const redactBody = (body: string) => {
      if (!credential?.value) return this.#redact(body);
      // Scrub decoded JSON strings without breaking syntax for short or escaped credentials.
      return body.replace(JSON_SCALAR, (token) => {
        if (token.startsWith('"')) return JSON.stringify(this.#redact(redactCredential(JSON.parse(token))));
        return token === credential.value ? '"[redacted]"' : token;
      });
    };
    const asked = req.maxBytes;
    const maxBytes = asked === undefined ? this.#maxBytes
      : Number.isFinite(asked) && asked >= 1 ? Math.min(Math.floor(asked), CONNECTOR_MAX_BYTES_CEILING)
      : this.#maxBytes;
    const abort = AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), ...(req.signal ? [req.signal] : [])]);
    let method = req.method;
    for (let hop = 0; ; hop++) {
      if (req.httpsOnly && url.protocol !== "https:") throw new ReadOnlyViolationError("HTTPS is required");
      const direct = !egress.proxy && !egress.remoteDns;
      let checkedAddress: string | undefined;
      try {
        await waitForConnector(abort, () => assertPublicUrl(url, async (host) => {
          const addresses = await this.#lookup(host);
          checkedAddress = addresses.find((address) => isIP(address) === 4) ?? addresses[0];
          return addresses;
        }, this.#isAllowedIp, !egress.remoteDns));
      } catch (err) {
        if (abort.aborted) throw new ConnectorError(msg("net.request.canceledHost", { host: url.host }));
        throw err;
      }
      const literal = url.hostname.replace(/^\[|\]$/g, "");
      const address = checkedAddress ?? (isIP(literal) ? literal : undefined);
      const pin = direct && this.#pin;
      const target = pin && address ? pinCheckedAddress(url, address) : url;
      let res: Response;
      try {
        res = await this.#fetchImpl(target, {
          method,
          redirect: "manual",
          signal: abort,
          headers: pin && address ? { ...headers, host: url.host } : headers,
          ...(method === "POST" && req.body !== undefined ? { body: req.body } : {}),
          ...(egress.proxy ? { proxy: egress.proxy } : {}),
          ...(pin && address ? { tls: { serverName: tlsServerName(url) } } : {}),
        });
      } catch (err) {
        if (abort.aborted) throw new ConnectorError(msg("net.request.canceledHost", { host: url.host }));
        const why = egress.proxy ? egress.explain(url) : undefined;
        const detail = redactParam(why === undefined ? errorParam(err) : proxyReason(why));
        throw new ConnectorError(msg(egress.proxy ? "net.request.viaProxyFailed" : "net.request.failed", { reason: detail }));
      }
      const bridgeError = egress.proxy ? res.headers.get(BRIDGE_ERROR_HEADER) : null;
      if (bridgeError !== null) {
        await res.body?.cancel();
        throw new ConnectorError(msg("net.request.viaProxyFailed", { reason: redactParam(proxyReason(decodeURIComponent(bridgeError))) }));
      }
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (hop >= CONNECTOR_MAX_REDIRECTS) throw new ConnectorError(msg("net.request.tooManyRedirects"));
        // Never turn a GraphQL POST into something else, and never replay it via 301/302/303.
        if (method === "POST" && res.status !== 307 && res.status !== 308) {
          throw new ConnectorError(msg("connectors.http.postRedirect", { status: res.status }));
        }
        const next = new URL(location, url);
        const destination = next.pathname + next.search;
        if (credential?.value && (destination.includes(credential.value) || destination.includes(encodeURIComponent(credential.value)))) {
          throw new ConnectorError(msg("connectors.http.credentialRedirect"));
        }
        // The caller's own rule for where a request may go applies to every hop, before it is made.
        req.allowRedirect?.(next);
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
      if (truncated && res.ok) throw new ConnectorTooLargeError(msg("connectors.http.tooLarge", { max: maxBytes, target: `${url.host}${url.pathname}` }));
      if (raw) {
        // A body fetched with a credential is text for its caller: the credential never comes back in it.
        const body = credential?.value ? new TextEncoder().encode(cutTail(redactCredential(new TextDecoder("utf-8").decode(bytes)), truncated)) : bytes;
        return { status: res.status, ok: res.ok, url: url.toString(), headers: responseHeaders, data: null, rawText: "", bytes: body };
      }
      const text = cutTail(new TextDecoder("utf-8").decode(bytes), truncated);
      let rawText = "";
      let data: T | null = null;
      try {
        rawText = redactBody(text);
        if (rawText.trim()) data = JSON.parse(rawText) as T;
      } catch {
        if (res.ok) throw new ConnectorError(msg("connectors.http.invalidJson", { target: `${url.host}${url.pathname}` }));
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
  const target = `${u.host}${u.pathname}`;
  const message = (res.data as { message?: unknown } | null)?.message;
  return new ConnectorHttpError(
    typeof message === "string"
      ? msg("connectors.http.statusDetail", { status: res.status, target, detail: message.slice(0, 200) })
      : msg("connectors.http.status", { status: res.status, target }),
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
