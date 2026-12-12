/**
 * Hot-reloadable egress routing (§6.5).
 *
 * One place decides how each kind of outbound traffic leaves the host: through
 * the configured web proxy or directly. The proxy URL and the per-domain
 * policies live in the runtime settings; saving them in the Web Admin Console
 * swaps the SOCKS bridge or HTTP proxy at once, without restarting the process.
 *
 * Every consumer asks for its route per request, so a change applies to the
 * next request. Routing fails closed: traffic that should use the proxy never
 * falls back to a direct connection when the proxy is missing or broken.
 */
import { Logger, registerSecret } from "../logger";
import type { ProxyPolicy, ProxyRouting, RuntimeSettingsValues } from "../settings";
import type { DirectAccess } from "./fetch";
import { parseProxyUrl, SocksBridge, type ProxySetting, type SocksEndpoint } from "./socks";

export type FetchProxy = Exclude<Bun.FetchProxyOption, false>;

/** Kinds of outbound traffic with their own policy. */
export type ProxyDomain = "webAndPlugins" | "llm" | "channelsDefault" | "sandbox";

/** How one request leaves the host. */
export interface EgressRoute {
  /** The proxy to use; undefined connects directly. */
  proxy?: FetchProxy;
  /** The proxy resolves host names (socks5h): skip local DNS. */
  remoteDns: boolean;
  /** The request must use the proxy, but none is configured or it is broken: refuse it. */
  unavailable: boolean;
  /** Without a proxy: who may trigger requests (web domain only; `all` elsewhere). */
  directAccess: DirectAccess;
  /** The proxy's own reason for a failed request (SOCKS bridge). */
  explainProxyError?: (url: URL) => string | undefined;
}

export class ProxyUnavailableError extends Error {
  override name = "ProxyUnavailableError";
}

/** What the router needs from a running bridge (tests may substitute one). */
export interface BridgeLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly fetchProxy: FetchProxy;
  explain(url: URL): string | undefined;
}

export interface ProxyRouterOptions {
  settings: { readonly values: RuntimeSettingsValues; onChange(listener: (next: RuntimeSettingsValues, previous: RuntimeSettingsValues) => void): () => void };
  log?: Pick<Logger, "info" | "warn" | "error">;
  createBridge?: (socks: SocksEndpoint) => BridgeLike;
}

export interface ProxyStatus {
  /** `none`, `socks5`, `socks5h` or `http`. */
  kind: "none" | "socks5" | "socks5h" | "http";
  /** Host and port of the proxy, never its credentials. */
  endpoint: string | null;
  /** Configured but unusable (does not parse, or the bridge failed to start). */
  broken: boolean;
  error: string | null;
  /** Increments on every reload. */
  generation: number;
  routing: ProxyRouting;
  directAccess: DirectAccess;
}

interface Active {
  raw: string | null;
  setting?: ProxySetting;
  bridge: BridgeLike | null;
  proxy?: FetchProxy;
  broken: boolean;
  error: string | null;
}

const NONE: Active = { raw: null, bridge: null, broken: false, error: null };

function describe(setting: ProxySetting | undefined): Pick<ProxyStatus, "kind" | "endpoint"> {
  if (!setting) return { kind: "none", endpoint: null };
  if (setting.kind === "socks") {
    return { kind: setting.socks.remoteDns ? "socks5h" : "socks5", endpoint: `${setting.socks.host}:${setting.socks.port}` };
  }
  return { kind: "http", endpoint: new URL(setting.url).host };
}

export class ProxyRouter {
  private active: Active = NONE;
  private generation = 0;
  private chain: Promise<void> = Promise.resolve();
  private unsubscribe: (() => void) | undefined;
  private stopped = false;
  private readonly listeners = new Set<(status: ProxyStatus) => void>();

  constructor(private readonly opts: ProxyRouterOptions) {}

  /** Applies the stored proxy and follows later settings changes. */
  async start(): Promise<void> {
    this.unsubscribe ??= this.opts.settings.onChange((next, previous) => {
      if (next.webProxy !== previous.webProxy) void this.reload();
      else if (JSON.stringify(next.proxyRouting) !== JSON.stringify(previous.proxyRouting) || next.webDirectAccess !== previous.webDirectAccess) {
        this.generation++;
        this.notify();
      }
    });
    await this.reload();
  }

  /**
   * Re-reads the proxy URL and swaps the bridge. Serialized; never throws. An
   * unchanged, working proxy is kept; a broken one is tried again.
   */
  reload(): Promise<void> {
    const run = this.chain.then(() => this.apply());
    this.chain = run.catch(() => undefined);
    return this.chain;
  }

  /** Resolves once every reload queued so far (including ones a settings change started) has finished. */
  settled(): Promise<void> {
    return this.chain;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.chain;
    const previous = this.active;
    this.active = NONE;
    await previous.bridge?.stop().catch(() => undefined);
  }

  /** Called with the new status after every change. */
  onChange(listener: (status: ProxyStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  status(): ProxyStatus {
    const { values } = this.opts.settings;
    return {
      ...describe(this.active.setting),
      broken: this.active.broken,
      error: this.active.error,
      generation: this.generation,
      routing: values.proxyRouting,
      directAccess: this.active.broken ? "none" : values.webDirectAccess,
    };
  }

  /** The policy that applies to `domain` after an optional per-provider or per-instance override. */
  policy(domain: ProxyDomain, override?: ProxyPolicy | null): ProxyPolicy {
    if (override && override !== "inherit") return override;
    return this.opts.settings.values.proxyRouting[domain];
  }

  /** How the next request of `domain` leaves the host. */
  route(domain: ProxyDomain, override?: ProxyPolicy | null): EgressRoute {
    const policy = this.policy(domain, override);
    const { values } = this.opts.settings;
    const { proxy, broken, bridge, setting } = this.active;
    const configured = values.webProxy !== null;
    const directAccess: DirectAccess = domain === "webAndPlugins" ? values.webDirectAccess : "all";
    if (policy === "direct" || (policy === "inherit" && !configured)) {
      // A broken proxy keeps the web domain closed even when it would otherwise go direct.
      return { remoteDns: false, unavailable: false, directAccess: domain === "webAndPlugins" && broken ? "none" : directAccess };
    }
    if (!configured || broken || !proxy) return { remoteDns: false, unavailable: true, directAccess: "none" };
    return {
      proxy,
      remoteDns: setting?.kind === "socks" && setting.socks.remoteDns,
      unavailable: false,
      directAccess,
      ...(bridge ? { explainProxyError: (url: URL) => bridge.explain(url) } : {}),
    };
  }

  /** The `proxy` option for one fetch of `domain`; throws `ProxyUnavailableError` when the route is closed. */
  fetchOptions(domain: ProxyDomain, override?: ProxyPolicy | null): { proxy?: FetchProxy } {
    const route = this.route(domain, override);
    if (route.unavailable) throw new ProxyUnavailableError("the web proxy is required for this request but is not configured or not working");
    return route.proxy ? { proxy: route.proxy } : {};
  }

  private notify(): void {
    const status = this.status();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch { /* a listener never blocks the swap */ }
    }
  }

  private async apply(): Promise<void> {
    if (this.stopped) return;
    const raw = this.opts.settings.values.webProxy;
    const previous = this.active;
    if (raw === previous.raw && !previous.broken) return;
    let next: Active;
    if (raw === null) {
      next = NONE;
    } else {
      let setting: ProxySetting | undefined;
      try {
        setting = parseProxyUrl(raw);
      } catch (err) {
        next = { raw, bridge: null, broken: true, error: err instanceof Error ? err.message : "invalid proxy URL" };
        setting = undefined;
      }
      if (setting?.kind === "socks") {
        registerSecret(setting.socks.password);
        const bridge = (this.opts.createBridge ?? ((socks) => new SocksBridge({ socks, log: this.bridgeLog() })))(setting.socks);
        try {
          await bridge.start();
          next = { raw, setting, bridge, proxy: bridge.fetchProxy, broken: false, error: null };
        } catch (err) {
          next = { raw, setting, bridge: null, broken: true, error: `proxy bridge failed to start: ${err instanceof Error ? err.message : String(err)}` };
        }
      } else if (setting?.kind === "http") {
        registerSecret(new URL(setting.url).password);
        next = { raw, setting, bridge: null, proxy: { url: setting.url, respectNoProxy: false } as FetchProxy, broken: false, error: null };
      } else {
        next ??= { raw, bridge: null, broken: true, error: "invalid proxy URL" };
      }
    }
    if (this.stopped) {
      await next.bridge?.stop().catch(() => undefined);
      return;
    }
    this.active = next;
    this.generation++;
    const described = describe(next.setting);
    if (next.broken) this.opts.log?.error("web proxy is configured but unusable; proxied traffic fails closed", { error: next.error });
    else this.opts.log?.info("web proxy applied", { kind: described.kind, endpoint: described.endpoint, generation: this.generation });
    this.notify();
    // The old bridge goes last: requests already routed through it finish or fail on their own.
    if (previous.bridge && previous.bridge !== next.bridge) await previous.bridge.stop().catch(() => undefined);
  }

  private bridgeLog(): Logger {
    return this.opts.log instanceof Logger ? this.opts.log.child({ mod: "proxy" }) : new Logger({ mod: "proxy" });
  }
}
