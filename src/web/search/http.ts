import { USER_AGENT } from "../../config";
import type { EgressRoute } from "../proxy-router";
import { isIP } from "node:net";
import { assertPublicUrl, BlockedUrlError, isInternalHostname, isPublicIp, systemLookup, type LookupFn } from "../ssrf";
import { SearchError } from "./types";

export const SEARCH_TIMEOUT_MS = 15_000;
export const SEARCH_MAX_BYTES = 1024 * 1024;

export interface SearchHttpOptions {
  /** How the request leaves the host (`ProxyRouter.route("webAndPlugins")`), asked per request. */
  route?: () => EgressRoute;
  /**
   * The address is on a private network by the operator's choice: reached
   * directly, without the public-address check. An address that turns out to be
   * public is treated like any other, proxy policy included.
   */
  allowPrivateNetwork?: boolean;
  lookup?: LookupFn;
  isAllowedIp?: (ip: string) => boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface SearchRequest {
  url: URL;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

/**
 * One JSON request to a search service. It follows the web proxy policy and
 * fails closed with it, never follows a redirect, checks that the destination
 * is public (unless the operator allowed a private one), and caps the answer.
 */
export async function searchJson(request: SearchRequest, options: SearchHttpOptions = {}): Promise<unknown> {
  const { url } = request;
  const privateNetwork = options.allowPrivateNetwork === true && (await isPrivateDestination(url, options.lookup ?? systemLookup));
  // A service on the operator's own network is never reached through the web proxy.
  const route = privateNetwork ? undefined : options.route?.();
  if (route?.unavailable) throw new SearchError("the web proxy is required for search but is not configured or not working");
  if (route && !route.proxy && route.directAccess === "none") throw new SearchError("direct web access is switched off and no web proxy is configured");
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? SEARCH_TIMEOUT_MS), ...(request.signal ? [request.signal] : [])]);
  if (!privateNetwork) {
    try {
      await assertPublicUrl(url, options.lookup ?? systemLookup, options.isAllowedIp ?? isPublicIp, !route?.remoteDns);
    } catch (err) {
      if (err instanceof BlockedUrlError) throw new SearchError(`the search address is not allowed: ${err.message}`);
      throw err;
    }
  } else if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SearchError("the search address must be http or https");
  }
  let res: Response;
  try {
    res = await (options.fetchImpl ?? fetch)(url, {
      method: request.method ?? "GET",
      redirect: "manual",
      signal,
      ...(route?.proxy ? { proxy: route.proxy } : {}),
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/json",
        ...(request.body !== undefined ? { "content-type": "application/json" } : {}),
        ...request.headers,
      },
      ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
    });
  } catch {
    if (request.signal?.aborted) throw new SearchError("the search was cancelled");
    if (signal.aborted) throw new SearchError("the search service did not answer in time");
    throw new SearchError(route?.proxy ? "the search service could not be reached through the web proxy" : "the search service could not be reached");
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new SearchError("the search service answered with a redirect; check its address", res.status);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new SearchError(statusMessage(res.status), res.status);
  }
  const text = await readCapped(res, signal);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SearchError("the search service did not answer with JSON", res.status);
  }
}

/** Whether the host is an internal name or resolves to an address that is not public. A name that does not resolve is left to the request to fail on. */
async function isPrivateDestination(url: URL, lookup: LookupFn): Promise<boolean> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) return !isPublicIp(host);
  if (isInternalHostname(host)) return true;
  try {
    const addresses = await lookup(host);
    return addresses.length === 0 || addresses.some((address) => !isPublicIp(address));
  } catch {
    return true;
  }
}

function statusMessage(status: number): string {
  if (status === 401 || status === 403) return `the search service refused the request (HTTP ${status}); check the API key or the service's settings`;
  if (status === 429 || status === 432 || status === 433) return `the search service's rate or usage limit is reached (HTTP ${status})`;
  return `the search service answered HTTP ${status}`;
}

async function readCapped(res: Response, signal: AbortSignal): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SEARCH_MAX_BYTES) throw new SearchError("the search service's answer is too large");
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (err instanceof SearchError) throw err;
    throw new SearchError(signal.aborted ? "the search service did not answer in time" : "the search service's answer was cut off");
  }
  return Buffer.concat(chunks).toString("utf8");
}
