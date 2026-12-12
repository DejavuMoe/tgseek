import { type Logger, redact } from "../logger";
import { isHiddenMarker } from "../privacy";
import type { EgressRoute, ProxyDomain, ProxyRouter } from "./proxy-router";

/**
 * The fixed, well-known target of the proxy self-check and the console's
 * latency test: Cloudflare's trace shows the egress IP, the data center and
 * whether the exit is WARP. Nobody can point either check anywhere else.
 */
export const PROXY_PROBE_URL = "https://www.cloudflare.com/cdn-cgi/trace";

/**
 * Waits between self-check attempts. A proxy container started alongside the
 * bot (warpsocks registers a WARP device and brings its tunnel up) usually
 * needs a few seconds to tens of seconds: about two minutes in total.
 */
export const PROXY_CHECK_RETRY_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000, 60_000];

export type ProxyCheckResult = "ready" | "own-ip" | "failed" | "aborted";

export interface ProxyCheckDeps {
  /** Fetches `PROXY_PROBE_URL` through the proxy; the body has passed the privacy guard. */
  fetchTrace: (signal: AbortSignal) => Promise<string>;
  log: Logger;
  signal: AbortSignal;
  retryMs?: readonly number[];
}

/** What a trace body (after the privacy guard) says; the address itself is never kept. */
export interface TraceInfo {
  /** The exit is the server's own address: the privacy guard hid it. */
  ownIp: boolean;
  warp?: string;
  colo?: string;
}

export function parseTrace(body: string): TraceInfo {
  const field = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(body)?.[1]?.trim();
  const short = (value: string | undefined) => (value && /^[\w-]{1,16}$/.test(value) ? value : undefined);
  return { ownIp: isHiddenMarker(field("ip")), warp: short(field("warp")), colo: short(field("colo")) };
}

function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Startup self-check of the web proxy (§6.5): Cloudflare's trace shows the
 * egress IP and whether it is WARP. A hidden `ip=` means the proxy leaves from
 * the server's own address. Failures are retried while the proxy starts up;
 * only the last one is a warning. Channel and model API traffic never uses
 * this proxy, so nothing else waits for it.
 */
export async function checkWebProxy(deps: ProxyCheckDeps): Promise<ProxyCheckResult> {
  const retryMs = deps.retryMs ?? PROXY_CHECK_RETRY_MS;
  for (let attempt = 1; ; attempt++) {
    if (deps.signal.aborted) return "aborted";
    try {
      const trace = parseTrace(await deps.fetchTrace(deps.signal));
      if (trace.ownIp) {
        deps.log.warn("web proxy exits from the server's own IP address; it does not hide the server");
        return "own-ip";
      }
      deps.log.info("web proxy ready", { warp: trace.warp ?? "unknown", colo: trace.colo, attempt });
      return "ready";
    } catch (err) {
      if (deps.signal.aborted) return "aborted";
      const wait = retryMs[attempt - 1];
      if (wait === undefined) {
        deps.log.warn("web proxy self-check failed; web fetches will fail until the proxy is reachable", { attempts: attempt, err });
        return "failed";
      }
      deps.log.info("web proxy not reachable yet; retrying", { attempt, retryInMs: wait, reason: (err as Error).message });
      if (!(await pause(wait, deps.signal))) return "aborted";
    }
  }
}

// ---- Latency test (Web Admin Console) ---------------------------------------------

/** One route of a latency test. */
export type EgressProbe =
  | ({ status: "ok"; ms: number } & TraceInfo)
  /** `unavailable`: the proxy is required but not usable, so nothing was sent (fail closed). */
  | { status: "failed"; reason: "unavailable" | "timeout" | "error"; detail: string }
  /** `notConfigured`: no proxy is saved. `notAllowed`: no traffic is routed directly, so a direct probe would break the policy. */
  | { status: "skipped"; reason: "notConfigured" | "notAllowed" };

export interface EgressTestResult {
  testedAt: number;
  /** The router generation that was tested: the console compares it with the settings it shows. */
  generation: number;
  /** Through the saved proxy, whatever the per-domain policies say. */
  proxy: EgressProbe;
  /** Straight out of the host; only when a domain's saved policy routes it that way. */
  direct: EgressProbe;
  /** Domains whose saved policy sends their traffic directly right now. */
  directDomains: ProxyDomain[];
}

export interface EgressTestDeps {
  router: Pick<ProxyRouter, "status" | "route"> & Partial<Pick<ProxyRouter, "settled">>;
  /**
   * One GET of `PROXY_PROBE_URL` over exactly this route (no fallback of any kind); resolves with
   * the body after the privacy guard. Throws when the request fails.
   */
  fetchTrace: (route: EgressRoute, signal: AbortSignal) => Promise<string>;
  timeoutMs?: number;
  now?: () => number;
  clock?: () => number;
}

export const EGRESS_TEST_TIMEOUT_MS = 10_000;
const DOMAINS: readonly ProxyDomain[] = ["webAndPlugins", "llm", "channelsDefault", "sandbox"];
const MAX_DETAIL = 300;

/**
 * Measures one request to the fixed probe target through the saved proxy and,
 * when some domain's saved policy sends traffic directly, without it. Routing
 * fails closed: a proxy that is required but unusable is reported, never
 * replaced by a direct connection. Results carry no address and no credential.
 */
export async function testEgress(deps: EgressTestDeps): Promise<EgressTestResult> {
  // A proxy saved a moment ago is still being applied: test the result, not the previous one.
  await deps.router.settled?.();
  const status = deps.router.status();
  const directDomains = DOMAINS.filter((domain) => {
    const route = deps.router.route(domain);
    // A web domain without direct access (broken proxy, or "nobody") sends nothing directly.
    return !route.unavailable && !route.proxy && route.directAccess !== "none";
  });
  const timeoutMs = deps.timeoutMs ?? EGRESS_TEST_TIMEOUT_MS;
  const clock = deps.clock ?? (() => performance.now());

  async function measure(route: EgressRoute, expectOwnIp: boolean): Promise<EgressProbe> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const started = clock();
    try {
      const trace = parseTrace(await deps.fetchTrace(route, timeout));
      const ms = Math.max(0, Math.round(clock() - started));
      // A direct exit is the server's own address by definition; only a proxy that leaks it is worth a warning.
      return { status: "ok", ms, ...trace, ownIp: expectOwnIp ? false : trace.ownIp };
    } catch (err) {
      if (timeout.aborted) return { status: "failed", reason: "timeout", detail: "" };
      return { status: "failed", reason: "error", detail: redact(err instanceof Error ? err.message : String(err)).slice(0, MAX_DETAIL) };
    }
  }

  let proxy: Promise<EgressProbe>;
  if (status.kind === "none" && !status.broken) proxy = Promise.resolve({ status: "skipped", reason: "notConfigured" });
  else {
    const route = deps.router.route("webAndPlugins", "proxy");
    proxy = route.unavailable || !route.proxy
      ? Promise.resolve({ status: "failed", reason: "unavailable", detail: redact(status.error ?? "").slice(0, MAX_DETAIL) })
      : measure(route, false);
  }
  const firstDirect = directDomains[0];
  const direct: Promise<EgressProbe> = firstDirect
    ? measure(deps.router.route(firstDirect), true)
    : Promise.resolve({ status: "skipped", reason: "notAllowed" });
  const [proxyResult, directResult] = await Promise.all([proxy, direct]);
  return { testedAt: (deps.now ?? Date.now)(), generation: status.generation, proxy: proxyResult, direct: directResult, directDomains };
}

/** `testEgress` with one run at a time: a second request while one runs gets the same result. */
export function createEgressTester(deps: EgressTestDeps): () => Promise<EgressTestResult> {
  let running: Promise<EgressTestResult> | null = null;
  return () => (running ??= testEgress(deps).finally(() => { running = null; }));
}
