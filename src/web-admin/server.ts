import { isIP } from "node:net";
import { APP_VERSION, type AdminWebConfig } from "../config";
import { t, td } from "../i18n";
import { KB_MAX_FILE_BYTES, KB_MAX_PATH } from "../memory/kb";
import { KB_IMPORT_BODY_LIMIT, KB_IMPORT_PATH } from "./kb-routes";
import { DEV_UPLOAD_PATH, handleDevUpload } from "./plugin-routes";
import { MAX_BUNDLE_BYTES, MAX_MANIFEST_BYTES } from "../plugins/esm-loader";
import { isValidPluginId } from "../plugins/ids";
import { isValidInstanceId } from "../scope";
import { MAX_SKILL_FILE_PATH, MAX_SKILL_FILES, MAX_SKILL_FILES_TOTAL_BYTES } from "../skills/files";
import { MAX_SKILL_BYTES } from "../skills/manager";
import type { ChannelSocket, ChannelSocketHandlers } from "../sdk/types";
import { ADMIN_SETUP_REQUIRED, AdminAuth, requestLocale, SETUP_ALLOWED_PATHS, type AdminAuthDeps } from "./auth";
import { handleAdminApi, type WebAdminDeps } from "./routes";
import { ADMIN_ASSETS, FAVICON_FALLBACK } from "./ui";

/**
 * Whether the console answers to `hostname` (the request's Host, as `URL.hostname` gives it): a listed name, an IP
 * address or `localhost`. An address cannot be the target of DNS rebinding, and keeping it lets the operator in
 * through an SSH tunnel or the container's own address after listing a wrong name.
 */
export function consoleHostAllowed(hostname: string, hosts: readonly string[]): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, "");
  const bare = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
  return isIP(bare) !== 0 || name === "localhost" || hosts.includes(name);
}

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

const LONG_TEXT_BODY_LIMIT = 128 * 1024;
const API_BODY_LIMIT = 64 * 1024;
/** JSON may encode each byte of a note or path as a six-byte escape. */
const KB_BODY_LIMIT = 6 * (KB_MAX_FILE_BYTES + KB_MAX_PATH) + 1024;
/** A skill save: `SKILL.md` and its script files (SK-1), each byte of which JSON may encode as a six-byte escape. */
const SKILL_BODY_LIMIT = 6 * (MAX_SKILL_BYTES + MAX_SKILL_FILES_TOTAL_BYTES + MAX_SKILL_FILES * MAX_SKILL_FILE_PATH) + 4096;
const SKILL_ITEM_PATH = /^\/api\/skills\/[^/]+$/;
/** A platform's webhook delivery (one event, sometimes a small batch). */
const HOOK_BODY_LIMIT = 1024 * 1024;
/** A plugin upload: the bundle, its manifest and the multipart framing. */
const UPLOAD_BODY_LIMIT = MAX_BUNDLE_BYTES + MAX_MANIFEST_BYTES + 64 * 1024;
const UPLOAD_PATH = "/api/plugins/upload";
/** Unified channel ingress: `/webhooks/channel/<instanceId>[/<sub-path>]` and `/ws/channel/<instanceId>`. */
const WEBHOOK_PATH = /^\/webhooks\/channel\/([^/]+)(?:\/[^?#]*)?$/;
/** Feature plugin inbound webhooks: `/webhooks/plugin/<pluginId>[/<sub-path>]`. */
const PLUGIN_WEBHOOK_PATH = /^\/webhooks\/plugin\/([^/]+)(?:\/[^?#]*)?$/;
const SOCKET_PATH = /^\/ws\/channel\/([^/]+)\/?$/;
/** Long-lived responses (server-sent events): no idle timeout, the handler sends heartbeats. */
const STREAM_ROUTES: ReadonlySet<string> = new Set(["/api/logs/stream"]);

/** Requests that wait on a download, a model provider or a plugin's own startup. */
const SLOW_ROUTES: ReadonlyArray<readonly [method: string, path: RegExp]> = [
  ["GET", /^\/api\/jobs\/review$/],
  ["POST", /^\/api\/jobs\/review$/],
  ["POST", /^\/api\/(providers\/[^/]+\/test|jobs\/[^/]+\/run|playground\/run|skills\/import-url)$/],
  ["POST", /^\/api\/(?:llm\/)?slots\/[^/]+\/test$/],
  // The batch health check probes up to thirty models, three at a time, and ends on its own after 140 s.
  ["POST", /^\/api\/providers\/[^/]+\/models\/probe-batch$/],
  ["POST", /^\/api\/providers\/[^/]+\/probe-endpoints$/],
  ["POST", /^\/api\/(mcp\/servers|mcp\/servers\/[^/]+\/(sync|test)|channels|channels\/[^/]+\/(start|stop|restart))$/],
  ["PATCH", /^\/api\/(mcp\/servers|channels)\/[^/]+$/],
  ["GET", /^\/api\/providers\/[^/]+\/models$/],
  ["GET", /^\/api\/(marketplace|plugins\/[^/]+\/upgrade)$/],
  ["POST", /^\/api\/(marketplace\/(sources|preview|install)|plugins\/(preview|install|upload)|plugins\/[^/]+\/(upgrade|enable|reload))$/],
  ["PUT", /^\/api\/plugins\/[^/]+\/config$/],
  // A PDF is transcribed by a model, a web page is fetched, a search may wait for the query embedding.
  ["POST", /^\/api\/kb\/(import|import-url|search|reindex)$/],
  // Up to ten stretches are summarized by the fast model.
  ["POST", /^\/api\/episodes\/sweep$/],
  // Pinning fallback models probes each new one (up to 30 s; side by side for a chain).
  ["PUT", /^\/api\/llm\/fallback$/],
  // The egress latency test waits on the proxy and the probe target (10 s each, side by side).
  ["POST", /^\/api\/proxy\/test$/],
  // One real search through a search service or the chat model (up to 140 s: a Chat Completions model is asked in up to five ways).
  ["POST", /^\/api\/search\/(detect|test)$/],
  ["DELETE", /^\/api\/plugins\/[^/]+$/],
];

/** What a WebSocket accepted on `/ws/channel/<instanceId>` carries. */
interface HookSocket {
  handlers: ChannelSocketHandlers;
  socket?: ChannelSocket;
}

export class AdminConfigError extends Error {
  override name = "AdminConfigError";
}

export function isLoopbackBind(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host.toLowerCase() === "localhost";
}

function secured(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
}

/** Runs a plugin's socket handler; a handler that throws only loses its socket. */
function guardSocket(ws: Bun.ServerWebSocket<HookSocket>, run: () => void): void {
  try {
    run();
  } catch {
    try { ws.close(1011, "handler error"); } catch { /* already closed */ }
  }
}

function error(status: number, message: string, code?: string): Response {
  return Response.json(code ? { error: message, code } : { error: message }, { status });
}

/**
 * The always-on Web Admin Console. It needs no channel and no LLM provider:
 * on a fresh install it is the only way to configure either.
 */
export class WebAdminServer {
  private listener: Bun.Server<HookSocket> | undefined;
  private draining: Promise<void> | undefined;
  readonly auth: AdminAuth;

  constructor(
    private readonly config: AdminWebConfig,
    private readonly deps: WebAdminDeps,
    auth: AdminAuth | AdminAuthDeps,
  ) {
    // The language chosen during setup becomes the installation's default, through the runtime settings.
    const settings = deps.runtimeSettings;
    this.auth = auth instanceof AdminAuth ? auth : new AdminAuth({
      ...auth,
      setupLocale: auth.setupLocale ?? (settings ? (locale) => { settings.update({ defaultLocale: locale }); } : undefined),
    });
  }

  get running(): boolean { return Boolean(this.listener); }
  get port(): number | undefined { return this.listener?.port; }

  start(): void {
    if (this.listener) return;
    const { bind, port, trustProxyBind } = this.config;
    if (!isLoopbackBind(bind) && !trustProxyBind) {
      throw new AdminConfigError(
        "A non-loopback bind needs ADMIN_WEB_TRUST_PROXY_BIND=true. With Docker, publish only 127.0.0.1:8787:8787, or reach the console only through an internal reverse proxy.",
      );
    }
    this.listener = Bun.serve<HookSocket>({
      hostname: bind,
      port,
      // A failed bind must never silently share the admin port with another instance.
      reusePort: false,
      // The ceiling of the largest route (plugin upload); `respond` enforces the limit of each route.
      maxRequestBodySize: Math.max(UPLOAD_BODY_LIMIT, KB_IMPORT_BODY_LIMIT, SKILL_BODY_LIMIT),
      idleTimeout: 15,
      fetch: async (req, server) => {
        const url = new URL(req.url);
        const socket = SOCKET_PATH.exec(url.pathname);
        if (socket && req.method === "GET" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const handlers = await this.socketHandlers(socket[1] ?? "", req);
          if (!handlers) return secured(error(404, t(requestLocale(req), "api.server.notFound")));
          if (server.upgrade(req, { data: { handlers } })) return undefined;
          return secured(error(400, t(requestLocale(req), "api.server.socketFailed")));
        }
        // Forwarded client addresses are untrusted. A reverse proxy shares its socket IP.
        const ip = server.requestIP(req)?.address ?? "unknown";
        return secured(await this.respond(req, url, ip, (seconds = 150) => server.timeout(req, seconds)));
      },
      // Sockets of channel plugins. A handler that throws closes its own socket and nothing else.
      websocket: {
        maxPayloadLength: HOOK_BODY_LIMIT,
        open: (ws) => {
          ws.data.socket = {
            send: (data) => { ws.send(data); },
            close: (code, reason) => { ws.close(code, reason); },
          };
          guardSocket(ws, () => ws.data.handlers.open?.(ws.data.socket!));
        },
        message: (ws, data) => {
          guardSocket(ws, () => ws.data.handlers.message(ws.data.socket!, typeof data === "string" ? data : new Uint8Array(data)));
        },
        close: (ws, code, reason) => {
          guardSocket(ws, () => ws.data.handlers.close?.(ws.data.socket!, code, reason));
        },
      },
      // No request at hand here: the installation's default language.
      error: () => secured(error(500, td("api.server.unavailable"))),
    });
  }

  /** Asks the channel instance whether it accepts a WebSocket; a failing plugin refuses it. */
  private async socketHandlers(instanceId: string, req: Request): Promise<ChannelSocketHandlers | null> {
    if (!isValidInstanceId(instanceId)) return null;
    try {
      return (await this.ingress()?.handleWebSocketUpgrade(instanceId, req)) ?? null;
    } catch {
      return null;
    }
  }

  /** The channel manager when wired, else the bare driver registry (tests). */
  private ingress(): Pick<NonNullable<WebAdminDeps["channelManager"]>, "handleWebhook" | "handleWebSocketUpgrade"> | undefined {
    return this.deps.channelManager ?? this.deps.channelDrivers;
  }

  /**
   * `/webhooks/channel/<instanceId>[/<sub-path>]`: a platform calling a channel
   * instance. The path is outside `/api/` and carries no admin session: the
   * driver authenticates the request (signature or secret token), and an
   * instance that is not running or takes no webhooks answers 404.
   */
  private async webhook(req: Request, instanceId: string): Promise<Response> {
    const locale = requestLocale(req);
    if (!isValidInstanceId(instanceId)) return error(404, t(locale, "api.server.notFound"));
    if (req.method !== "POST" && req.method !== "GET" && req.method !== "PUT") return error(405, t(locale, "api.server.methodNotAllowed"));
    try {
      return (await this.ingress()?.handleWebhook(instanceId, req)) ?? error(404, t(locale, "api.server.notFound"));
    } catch {
      return error(500, t(locale, "api.server.channelFailed"));
    }
  }

  /**
   * `/webhooks/plugin/<pluginId>[/<sub-path>]`: an external system calling a
   * feature plugin. Outside `/api/` with no admin session: the plugin
   * authenticates the request itself (Bearer token or HMAC).
   */
  private async pluginWebhook(req: Request, pluginId: string): Promise<Response> {
    const locale = requestLocale(req);
    if (!isValidPluginId(pluginId)) return error(404, t(locale, "api.server.notFound"));
    if (req.method !== "POST" && req.method !== "GET" && req.method !== "PUT") return error(405, t(locale, "api.server.methodNotAllowed"));
    try {
      return (await this.deps.pluginWebhooks?.handle(pluginId, req)) ?? error(404, t(locale, "api.server.notFound"));
    } catch {
      return error(500, t(locale, "api.server.pluginFailed"));
    }
  }

  stop(): Promise<void> {
    if (!this.listener) return this.draining ?? Promise.resolve();
    const listener = this.listener;
    this.listener = undefined;
    this.draining = listener.stop();
    return this.draining;
  }

  /** Request handling without the socket, so tests can drive it directly. */
  async respond(req: Request, url: URL, ip: string, allowSlowResponse: (seconds?: number) => void = () => {}): Promise<Response> {
    const { pathname } = url;
    const { method } = req;
    const { auth } = this;
    const locale = requestLocale(req);
    const hook = WEBHOOK_PATH.exec(pathname);
    const pluginHook = hook ? null : PLUGIN_WEBHOOK_PATH.exec(pathname);

    // Body limits per route. A body without a declared length is refused, so the limit cannot be sidestepped by chunking.
    if (req.headers.has("transfer-encoding")) return error(411, t(locale, "api.server.lengthRequired"));
    const declared = req.headers.get("content-length");
    const limit = pathname === UPLOAD_PATH || pathname === DEV_UPLOAD_PATH ? UPLOAD_BODY_LIMIT
      : hook || pluginHook ? HOOK_BODY_LIMIT
      : method === "PUT" && /^\/api\/(?:summaries|agent\/persona(?:\/scopes\/[^/]+)?)$/.test(pathname) ? LONG_TEXT_BODY_LIMIT
      : pathname === "/api/kb/file" && method === "PUT" ? KB_BODY_LIMIT
      : pathname === KB_IMPORT_PATH && method === "POST" ? KB_IMPORT_BODY_LIMIT
      : (pathname === "/api/skills" && method === "POST") || (SKILL_ITEM_PATH.test(pathname) && (method === "PUT" || method === "PATCH"))
        ? SKILL_BODY_LIMIT
      : API_BODY_LIMIT;
    if (declared !== null && !(Number(declared) <= limit)) return error(413, t(locale, "api.server.tooLarge"));

    if (hook) return this.webhook(req, hook[1] ?? "");
    if (pluginHook) return this.pluginWebhook(req, pluginHook[1] ?? "");
    // A socket path without an upgrade is not a webhook.
    if (SOCKET_PATH.test(pathname)) return error(404, t(locale, "api.server.notFound"));
    // The console answers only to the host names the operator listed, when there are any (DU-86). The liveness
    // check stays open to any name: a reverse proxy may probe it with its own upstream name.
    const hosts = this.deps.runtimeSettings?.values.adminHosts ?? [];
    if (hosts.length && pathname !== "/api/healthz" && !consoleHostAllowed(url.hostname, hosts)) return error(421, t(locale, "api.server.hostRefused"), "HOST_NOT_ALLOWED");
    if (!pathname.startsWith("/api/")) {
      const asset = ADMIN_ASSETS.get(pathname);
      if (!asset && pathname === FAVICON_FALLBACK && (method === "GET" || method === "HEAD")) {
        return new Response(null, { status: 301, headers: { Location: "/favicon.svg" } });
      }
      if (!asset) return error(404, t(locale, "api.common.pageNotFound"));
      if (method !== "GET" && method !== "HEAD") return error(405, t(locale, "api.server.viewOnly"));
      return new Response(method === "HEAD" ? null : asset.body, { headers: { "Content-Type": asset.type, "Cache-Control": "no-cache" } });
    }

    // Liveness for `--healthcheck` and load balancers: no session, no secrets.
    if (pathname === "/api/healthz" && (method === "GET" || method === "HEAD")) {
      return Response.json({ ok: true, version: APP_VERSION, setupRequired: auth.setupRequired });
    }
    // Development mode: `tgseek-plugin dev` uploads with its own token instead of a session. Nothing is installed
    // before the admin account exists, and the handler refuses everything while the mode is off.
    if (pathname === DEV_UPLOAD_PATH) {
      if (auth.setupRequired) return error(403, ADMIN_SETUP_REQUIRED, ADMIN_SETUP_REQUIRED);
      allowSlowResponse();
      const { repos, pluginEngine, runtimeSettings } = this.deps;
      return handleDevUpload(req, { repos, engine: pluginEngine, devMode: runtimeSettings ? () => runtimeSettings.values.pluginDevMode : undefined });
    }
    if (pathname === "/api/auth/login" && method === "POST") return auth.login(req, ip);
    const session = auth.session(req);
    if (pathname === "/api/auth/me" && method === "GET") return auth.me(session);
    if (!session) return error(401, t(locale, "api.server.unauthenticated"), "UNAUTHENTICATED");
    if (method !== "GET" && method !== "HEAD" && !auth.validCsrf(req, session)) {
      return error(403, t(locale, "api.server.invalidCsrf"), "INVALID_CSRF");
    }

    // Hard gate: until the admin account exists, a session can only finish the setup.
    if (session.scope === "setup_only" && !SETUP_ALLOWED_PATHS.has(pathname)) {
      return error(403, ADMIN_SETUP_REQUIRED, ADMIN_SETUP_REQUIRED);
    }

    if (method === "POST") {
      switch (pathname) {
        case "/api/auth/logout": return auth.logout(req, session);
        case "/api/auth/totp/init": return auth.totpInit(req, session);
        case "/api/auth/complete-setup": return auth.completeSetup(req, session);
        case "/api/auth/password": return auth.changePassword(req, session, ip);
        case "/api/auth/totp/enable": return auth.totpEnable(req, session);
        case "/api/auth/totp/disable": return auth.totpDisable(req, session, ip);
      }
    }
    if (pathname.startsWith("/api/auth/")) return error(404, t(locale, "api.server.notFound"));
    // Defence in depth: nothing below this line is reachable without a full admin session.
    if (session.scope !== "admin") return error(403, ADMIN_SETUP_REQUIRED, ADMIN_SETUP_REQUIRED);

    if (STREAM_ROUTES.has(pathname) && method === "GET") allowSlowResponse(0);
    // Sync owns its ten-minute deadline and shutdown signal, including when deletion waits for it.
    else if ((method === "POST" && /^\/api\/kb-sources\/[1-9]\d*\/run$/.test(pathname)) ||
             (method === "DELETE" && /^\/api\/kb-sources\/[1-9]\d*$/.test(pathname))) allowSlowResponse(0);
    else if (SLOW_ROUTES.some(([slowMethod, path]) => slowMethod === method && path.test(pathname))) allowSlowResponse();
    return handleAdminApi(req, url, this.deps);
  }
}
