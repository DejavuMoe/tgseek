import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { AdminWebConfig } from "../config";
import { registerSecret } from "../logger";
import { KeyedSerialQueue } from "../util/tasks";

const COOKIE = "tgseek_admin";
const SESSION_SECONDS = 43_200;
const LOCK_MS = 15 * 60_000;
const MAX_FAILURES = 5;
const digest = (value: string) => createHash("sha256").update(value).digest();
const nonce = () => randomBytes(32).toString("base64url");

interface Session {
  exp: number;
  nonce: string;
  csrf: string;
}

class LoginAttempts {
  private readonly clients = new Map<string, { failures: number[]; lockedUntil: number }>();
  private sweptAt = 0;

  retryAfter(ip: string, now: number): number {
    if (now >= this.sweptAt + LOCK_MS) {
      for (const [key, entry] of this.clients) {
        if (entry.lockedUntil <= now && (entry.failures.at(-1) ?? 0) <= now - LOCK_MS) this.clients.delete(key);
      }
      this.sweptAt = now;
    }
    return Math.max(0, Math.ceil(((this.clients.get(ip)?.lockedUntil ?? 0) - now) / 1000));
  }

  fail(ip: string, now: number): number {
    const failures = (this.clients.get(ip)?.failures ?? []).filter((at) => at > now - LOCK_MS);
    failures.push(now);
    const lockedUntil = failures.length >= MAX_FAILURES ? now + LOCK_MS : 0;
    this.clients.set(ip, { failures: lockedUntil ? [] : failures, lockedUntil });
    return lockedUntil ? LOCK_MS / 1000 : 0;
  }

  clear(ip: string): void {
    this.clients.delete(ip);
  }
}

export class AdminAuth {
  private readonly signingKey = randomBytes(32);
  private readonly tokenDigest: Buffer | undefined;
  private readonly attempts = new LoginAttempts();
  private readonly logins = new KeyedSerialQueue(MAX_FAILURES);
  private readonly revoked = new Map<string, number>();

  constructor(private readonly config: Pick<AdminWebConfig, "authToken" | "passwordHash">) {
    this.tokenDigest = config.authToken ? digest(config.authToken) : undefined;
    registerSecret(config.authToken);
    registerSecret(config.passwordHash);
  }

  async login(req: Request, ip: string): Promise<Response> {
    const throttled = (retryAfterSec: number) => Response.json(
      { error: "登录尝试过多，请稍后再试。", retryAfterSec },
      { status: 429, headers: { "Retry-After": String(retryAfterSec) } },
    );
    let response: Response | undefined;
    const pending = this.logins.enqueue(ip, async () => {
      const retry = this.attempts.retryAfter(ip, Date.now());
      if (retry) {
        response = throttled(retry);
        return;
      }
      const body: unknown = req.headers.get("content-type")?.split(";")[0]?.trim() === "application/json"
        ? await req.json().catch(() => null)
        : null;
      const credential = body && typeof body === "object" && "credential" in body ? body.credential : undefined;
      if (typeof credential !== "string" || credential.length === 0 || Buffer.byteLength(credential) > 4096) {
        response = Response.json({ error: "请输入登录凭据。" }, { status: 400 });
        return;
      }
      const tokenOk = this.tokenDigest && timingSafeEqual(this.tokenDigest, digest(credential));
      const passwordOk = !tokenOk && this.config.passwordHash
        ? await Bun.password.verify(credential, this.config.passwordHash).catch(() => false)
        : false;
      if (!tokenOk && !passwordOk) {
        const retryAfter = this.attempts.fail(ip, Date.now());
        response = retryAfter
          ? throttled(retryAfter)
          : Response.json({ error: "登录凭据不正确。" }, { status: 401 });
        return;
      }
      this.attempts.clear(ip);
      const session: Session = { exp: Date.now() + SESSION_SECONDS * 1000, nonce: nonce(), csrf: nonce() };
      const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
      const value = payload + "." + this.sign(payload).toString("base64url");
      response = Response.json(
        { authenticated: true, csrfToken: session.csrf },
        { headers: { "Set-Cookie": this.cookie(req, value, SESSION_SECONDS) } },
      );
    });
    if (!pending) return throttled(this.attempts.retryAfter(ip, Date.now()) || 1);
    await pending;
    return response!;
  }

  session(req: Request): Session | undefined {
    const cookie = req.headers.get("cookie")?.split(/;\s*/).find((item) => item.startsWith(COOKIE + "="));
    const match = /^([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/.exec(cookie?.slice(COOKIE.length + 1) ?? "");
    if (!match) return undefined;
    const payload = match[1]!;
    if (!timingSafeEqual(this.sign(payload), Buffer.from(match[2]!, "base64url"))) return undefined;
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Session;
    return session.exp > Date.now() && !this.revoked.has(session.nonce) ? session : undefined;
  }

  validCsrf(req: Request, session: Session): boolean {
    const token = req.headers.get("x-csrf-token");
    return Boolean(token && timingSafeEqual(digest(token), digest(session.csrf)));
  }

  logout(req: Request, session: Session): Response {
    for (const [key, exp] of this.revoked) {
      if (exp <= Date.now()) this.revoked.delete(key);
    }
    this.revoked.set(session.nonce, session.exp);
    return Response.json({ authenticated: false }, { headers: { "Set-Cookie": this.cookie(req, "", 0) } });
  }

  private sign(payload: string): Buffer {
    return createHmac("sha256", this.signingKey).update(payload).digest();
  }

  private cookie(req: Request, value: string, maxAge: number): string {
    const secure = new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
    return COOKIE + "=" + value + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + maxAge + (secure ? "; Secure" : "");
  }
}
