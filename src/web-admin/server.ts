import type { AdminWebConfig } from "../config";
import { AdminAuth } from "./auth";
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

function error(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

export class WebAdminServer {
  private listener: Bun.Server<undefined> | undefined;
  private draining: Promise<void> | undefined;

  constructor(private readonly config: Omit<AdminWebConfig, "enabled">, private readonly deps: WebAdminDeps) {}

  get running(): boolean { return Boolean(this.listener); }
  get port(): number | undefined { return this.listener?.port; }

  start(): void {
    if (this.listener) return;
    const { bind, port, trustProxyBind, authToken, passwordHash } = this.config;
    if (!authToken?.trim() && !passwordHash?.trim()) {
      throw new AdminConfigError("请设置 ADMIN_AUTH_TOKEN 或 ADMIN_PASSWORD_HASH 后再启动管理后台。");
    }
    if (!isLoopbackBind(bind) && !trustProxyBind) {
      throw new AdminConfigError(
        "非回环监听需要 ADMIN_WEB_TRUST_PROXY_BIND=true。Docker 部署仅可映射 127.0.0.1:8787:8787，或只通过内部反向代理访问。",
      );
    }
    const auth = new AdminAuth(this.config);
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
        return secured(await this.respond(req, url, ip, auth, () => server.timeout(req, 150)));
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

  private async respond(req: Request, url: URL, ip: string, auth: AdminAuth, allowSlowResponse: () => void): Promise<Response> {
    const { pathname } = url;
    const { method } = req;
    if (!pathname.startsWith("/api/")) {
      const asset = ADMIN_ASSETS.get(pathname);
      if (!asset && pathname === FAVICON_FALLBACK && (method === "GET" || method === "HEAD")) {
        return new Response(null, { status: 301, headers: { Location: "/favicon.svg" } });
      }
      if (!asset) return error(404, "找不到这个页面。");
      if (method !== "GET" && method !== "HEAD") return error(405, "此页面仅支持查看。");
      return new Response(method === "HEAD" ? null : asset.body, { headers: { "Content-Type": asset.type } });
    }
    if (pathname === "/api/auth/login" && method === "POST") return auth.login(req, ip);
    const session = auth.session(req);
    if (pathname === "/api/auth/me" && method === "GET") {
      return Response.json(session ? { authenticated: true, csrfToken: session.csrf } : { authenticated: false });
    }
    if (!session) return error(401, "请先登录。");
    if (method !== "GET" && method !== "HEAD" && !auth.validCsrf(req, session)) return error(403, "登录校验已失效，请刷新页面后重试。");
    if (pathname === "/api/auth/logout" && method === "POST") return auth.logout(req, session);
    if (
      (method === "POST" && /^\/api\/(providers\/[^/]+\/test|jobs\/[^/]+\/run)$/.test(pathname)) ||
      (method === "GET" && /^\/api\/providers\/[^/]+\/models$/.test(pathname))
    ) {
      allowSlowResponse();
    }
    return handleAdminApi(req, url, this.deps);
  }
}
