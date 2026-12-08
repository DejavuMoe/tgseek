import { APP_VERSION, type AdminWebConfig } from "../config";
import { ADMIN_SETUP_REQUIRED, AdminAuth, SETUP_ALLOWED_PATHS, type AdminAuthDeps } from "./auth";
import { handleAdminApi, type WebAdminDeps } from "./routes";
import { ADMIN_ASSETS, FAVICON_FALLBACK } from "./ui";

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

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

function error(status: number, message: string, code?: string): Response {
  return Response.json(code ? { error: message, code } : { error: message }, { status });
}

/**
 * The always-on Web Admin Console. It needs no channel and no LLM provider:
 * on a fresh install it is the only way to configure either.
 */
export class WebAdminServer {
  private listener: Bun.Server<undefined> | undefined;
  private draining: Promise<void> | undefined;
  readonly auth: AdminAuth;

  constructor(
    private readonly config: AdminWebConfig,
    private readonly deps: WebAdminDeps,
    auth: AdminAuth | AdminAuthDeps,
  ) {
    this.auth = auth instanceof AdminAuth ? auth : new AdminAuth(auth);
  }

  get running(): boolean { return Boolean(this.listener); }
  get port(): number | undefined { return this.listener?.port; }

  start(): void {
    if (this.listener) return;
    const { bind, port, trustProxyBind } = this.config;
    if (!isLoopbackBind(bind) && !trustProxyBind) {
      throw new AdminConfigError(
        "非回环监听需要 ADMIN_WEB_TRUST_PROXY_BIND=true。Docker 部署仅可映射 127.0.0.1:8787:8787，或只通过内部反向代理访问。",
      );
    }
    this.listener = Bun.serve({
      hostname: bind,
      port,
      // A failed bind must never silently share the admin port with another instance.
      reusePort: false,
      maxRequestBodySize: 64 * 1024,
      idleTimeout: 15,
      fetch: async (req, server) => {
        const url = new URL(req.url);
        // Forwarded client addresses are untrusted. A reverse proxy shares its socket IP.
        const ip = server.requestIP(req)?.address ?? "unknown";
        return secured(await this.respond(req, url, ip, () => server.timeout(req, 150)));
      },
      error: () => secured(error(500, "管理后台暂时无法处理该请求。")),
    });
  }

  stop(): Promise<void> {
    if (!this.listener) return this.draining ?? Promise.resolve();
    const listener = this.listener;
    this.listener = undefined;
    this.draining = listener.stop();
    return this.draining;
  }

  /** Request handling without the socket, so tests can drive it directly. */
  async respond(req: Request, url: URL, ip: string, allowSlowResponse: () => void = () => {}): Promise<Response> {
    const { pathname } = url;
    const { method } = req;
    const { auth } = this;
    if (!pathname.startsWith("/api/")) {
      const asset = ADMIN_ASSETS.get(pathname);
      if (!asset && pathname === FAVICON_FALLBACK && (method === "GET" || method === "HEAD")) {
        return new Response(null, { status: 301, headers: { Location: "/favicon.svg" } });
      }
      if (!asset) return error(404, "找不到这个页面。");
      if (method !== "GET" && method !== "HEAD") return error(405, "此页面仅支持查看。");
      return new Response(method === "HEAD" ? null : asset.body, { headers: { "Content-Type": asset.type } });
    }

    // Liveness for `--healthcheck` and load balancers: no session, no secrets.
    if (pathname === "/api/healthz" && (method === "GET" || method === "HEAD")) {
      return Response.json({ ok: true, version: APP_VERSION, setupRequired: auth.setupRequired });
    }
    if (pathname === "/api/auth/login" && method === "POST") return auth.login(req, ip);
    const session = auth.session(req);
    if (pathname === "/api/auth/me" && method === "GET") return auth.me(session);
    if (!session) return error(401, "请先登录。", "UNAUTHENTICATED");
    if (method !== "GET" && method !== "HEAD" && !auth.validCsrf(req, session)) {
      return error(403, "登录校验已失效，请刷新页面后重试。", "INVALID_CSRF");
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
    if (pathname.startsWith("/api/auth/")) return error(404, "找不到这个接口。");
    // Defence in depth: nothing below this line is reachable without a full admin session.
    if (session.scope !== "admin") return error(403, ADMIN_SETUP_REQUIRED, ADMIN_SETUP_REQUIRED);

    if (
      (method === "POST" && /^\/api\/(providers\/[^/]+\/test|jobs\/[^/]+\/run)$/.test(pathname)) ||
      (method === "GET" && /^\/api\/providers\/[^/]+\/models$/.test(pathname))
    ) {
      allowSlowResponse();
    }
    return handleAdminApi(req, url, this.deps);
  }
}
