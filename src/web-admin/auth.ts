import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { AdminAuthRepo, AdminSessionScope, AdminSessionsRepo } from "../db/repo/admin-auth";
import type { SettingsRepo } from "../db/repo/settings";
import { defaultLocale, isLocale, msg, parseLocale, render, t, type Locale, type Msg } from "../i18n";
import { log, registerSecret } from "../logger";
import { openValue, sealValue, type MasterKeys } from "../secrets/keyfile";
import { KeyedSerialQueue } from "../util/tasks";
import { generateRecoveryCodes, generateTotpSecret, hashRecoveryCode, otpauthUri, verifyTotp } from "./totp";

const COOKIE = "tgseek_admin";
const ADMIN_SESSION_SECONDS = 43_200;
/** A setup session only has to last long enough to fill in the form. */
const SETUP_SESSION_SECONDS = 1_800;
const PENDING_TOTP_MS = 15 * 60_000;
const LOCK_MS = 15 * 60_000;
const MAX_FAILURES = 5;
const MAX_CREDENTIAL_BYTES = 1024;
export const MIN_PASSWORD_LENGTH = 10;
export const DEFAULT_ADMIN_USERNAME = "admin";
export const ADMIN_SETUP_REQUIRED = "ADMIN_SETUP_REQUIRED";
const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
const TOTP_AAD = "admin_auth:totp_secret";

/** `/api/*` paths a `setup_only` session may call; everything else answers 403 `ADMIN_SETUP_REQUIRED`. */
export const SETUP_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  "/api/healthz",
  "/api/auth/me",
  "/api/auth/logout",
  "/api/auth/totp/init",
  "/api/auth/complete-setup",
]);

const digest = (value: string) => createHash("sha256").update(value).digest();
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");
const randomToken = () => randomBytes(32).toString("base64url");

export interface AdminSession {
  nonce: string;
  scope: AdminSessionScope;
  csrf: string;
  exp: number;
}

/** The header in which the console sends its language (`zh-CN` or `en`) with every request. */
export const LOCALE_HEADER = "x-tgseek-locale";

/** The language of whoever reads the answer to a console request: the console's own, else the installation's default. */
export function requestLocale(req: Request): Locale {
  return parseLocale(req.headers.get(LOCALE_HEADER)) ?? defaultLocale();
}

/** Hash of a setup token as stored in `admin_auth.bootstrap_token_hash`. */
export function hashBootstrapToken(token: string): string {
  return sha256Hex(token);
}

/**
 * First boot: when no admin account exists, creates the account row in setup
 * mode and returns the one-time token (only its SHA-256 hash is stored).
 * Returns null on every later start, so the token can never be shown again.
 */
export function ensureAdminBootstrap(repo: AdminAuthRepo): string | null {
  if (repo.get()) return null;
  const token = randomToken();
  repo.beginSetup(hashBootstrapToken(token));
  return token;
}

/**
 * `--reset-admin`: drops the password, authenticator and recovery codes,
 * signs every session out and returns a fresh one-time setup token.
 */
export function resetAdmin(repos: { adminAuth: AdminAuthRepo; adminSessions: AdminSessionsRepo; settings: TotpStepStore }): string {
  const token = randomToken();
  repos.adminAuth.beginSetup(hashBootstrapToken(token));
  repos.adminSessions.revokeAll();
  repos.settings.delete(TOTP_LAST_STEP_KEY);
  return token;
}

/** The single stdout banner that carries the setup token. */
export function formatSetupBanner(token: string, port: number, reason: "first-boot" | "reset"): string {
  const rule = "=".repeat(72);
  return [
    "",
    rule,
    reason === "reset" ? "  tgseek admin access was reset." : "  tgseek first boot: finish the admin setup in the Web Admin Console.",
    "",
    `  ADMIN_AUTH_TOKEN: ${token}`,
    "",
    `  1. Open the console (container port ${port}) and sign in with this token.`,
    "  2. Choose a username and password (an authenticator app is optional).",
    "",
    "  This token is shown once and stops working when setup is finished.",
    "  Lost it? Run the binary with --reset-admin to get a new one.",
    rule,
    "",
  ].join("\n");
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

/** `kv_settings` key holding the step of the last accepted TOTP code, so a code stays used across restarts. */
export const TOTP_LAST_STEP_KEY = "admin.totp_last_step";

/** The slice of `SettingsRepo` (`kv_settings`) the TOTP replay guard needs. */
export type TotpStepStore = Pick<SettingsRepo, "get" | "set" | "delete">;

export interface AdminAuthDeps {
  adminAuth: AdminAuthRepo;
  adminSessions: AdminSessionsRepo;
  /** `kv_settings`: persists the last accepted TOTP step. */
  settings: TotpStepStore;
  keys: Pick<MasterKeys, "session" | "totp">;
  /**
   * Stores the language the operator used during the first-run setup as the
   * installation's default locale (E12). Without it the setup stores none.
   */
  setupLocale?: (locale: Locale) => void;
}

function fail(status: number, error: string, code: string, extra: Record<string, unknown> = {}, headers?: Record<string, string>): Response {
  return Response.json({ error, code, ...extra }, { status, headers });
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return null;
  const body: unknown = await req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

function field(body: Record<string, unknown> | null, name: string): string | undefined {
  const value = body?.[name];
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= MAX_CREDENTIAL_BYTES ? value : undefined;
}

function passwordProblem(password: string | undefined): Msg | null {
  if (password === undefined) return msg("api.auth.passwordRequired");
  if ([...password].length < MIN_PASSWORD_LENGTH) return msg("api.auth.passwordTooShort", { n: MIN_PASSWORD_LENGTH });
  return null;
}

const hashPassword = (password: string) => Bun.password.hash(password, { algorithm: "argon2id" });
const verifyPassword = (password: string, hash: string) => Bun.password.verify(password, hash).catch(() => false);

/**
 * Sign-in for the Web Admin Console.
 *
 * - While `must_setup = 1` the only credential is the one-time setup token; it
 *   yields a `setup_only` session that can do nothing but finish the setup.
 * - Afterwards sign-in needs the username and password, plus a TOTP or
 *   recovery code when an authenticator is enabled.
 *
 * Sessions live in `admin_sessions`; the cookie carries the session nonce and
 * an HMAC-SHA256 tag made with the `session` subkey of the master key file.
 */
export class AdminAuth {
  private readonly attempts = new LoginAttempts();
  private readonly logins = new KeyedSerialQueue(MAX_FAILURES);
  /** TOTP secrets offered by `totp/init` and not yet confirmed, by session nonce. */
  private readonly pendingTotp = new Map<string, { secret: string; exp: number }>();
  constructor(private readonly deps: AdminAuthDeps) {}

  /**
   * Step of the last accepted TOTP code: a code is good for one sign-in only,
   * also after a restart (it lives in `kv_settings`, not in memory).
   */
  private get lastTotpStep(): number {
    const raw = this.deps.settings.get(TOTP_LAST_STEP_KEY);
    const step = raw === null ? Number.NaN : Number(raw);
    return Number.isSafeInteger(step) && step >= 0 ? step : -1;
  }

  private set lastTotpStep(step: number) {
    this.deps.settings.set(TOTP_LAST_STEP_KEY, String(step));
  }

  /** True until the first-run setup has been completed. */
  get setupRequired(): boolean {
    return this.deps.adminAuth.get()?.mustSetup !== false;
  }

  // ---- sign-in ---------------------------------------------------------------

  async login(req: Request, ip: string): Promise<Response> {
    const locale = requestLocale(req);
    const throttled = (retryAfterSec: number) => fail(429, t(locale, "api.auth.tooManyLogins"), "TOO_MANY_ATTEMPTS", { retryAfterSec }, {
      "Retry-After": String(retryAfterSec),
    });
    let response: Response | undefined;
    const pending = this.logins.enqueue(ip, async () => {
      const retry = this.attempts.retryAfter(ip, Date.now());
      if (retry) {
        response = throttled(retry);
        return;
      }
      const result = await this.authenticate(await readJson(req), locale);
      if ("scope" in result) {
        this.attempts.clear(ip);
        response = this.startSession(req, result.scope);
        return;
      }
      if (!result.countsAsFailure) {
        response = result.response;
        return;
      }
      const retryAfter = this.attempts.fail(ip, Date.now());
      response = retryAfter ? throttled(retryAfter) : result.response;
    });
    if (!pending) return throttled(this.attempts.retryAfter(ip, Date.now()) || 1);
    await pending;
    return response!;
  }

  private async authenticate(
    body: Record<string, unknown> | null,
    locale: Locale,
  ): Promise<{ scope: AdminSessionScope } | { response: Response; countsAsFailure: boolean }> {
    const account = this.deps.adminAuth.get();
    if (!account) return { response: fail(503, t(locale, "api.auth.notInitialised"), "NOT_INITIALISED"), countsAsFailure: false };

    if (account.mustSetup) {
      const token = field(body, "token");
      if (!token) {
        return {
          response: fail(400, t(locale, "api.auth.tokenRequired"), "SETUP_TOKEN_REQUIRED", { setupRequired: true }),
          countsAsFailure: false,
        };
      }
      const expected = account.bootstrapTokenHash;
      const ok = expected !== null && timingSafeEqual(digest(hashBootstrapToken(token)), digest(expected));
      return ok
        ? { scope: "setup_only" }
        : { response: fail(401, t(locale, "api.auth.tokenInvalid"), "INVALID_CREDENTIALS", { setupRequired: true }), countsAsFailure: true };
    }

    const username = field(body, "username");
    const password = field(body, "password");
    if (!username || !password) {
      return { response: fail(400, t(locale, "api.auth.credentialsRequired"), "CREDENTIALS_REQUIRED"), countsAsFailure: false };
    }
    const invalid = { response: fail(401, t(locale, "api.auth.credentialsInvalid"), "INVALID_CREDENTIALS"), countsAsFailure: true };
    // Always run the password hash so a wrong username costs the same time.
    const usernameOk = timingSafeEqual(digest(username), digest(account.username));
    const passwordOk = account.passwordHash ? await verifyPassword(password, account.passwordHash) : false;
    if (!usernameOk || !passwordOk) return invalid;

    if (account.totpEnabled) {
      const code = field(body, "totp") ?? field(body, "recoveryCode") ?? field(body, "code");
      if (!code) {
        return { response: fail(401, t(locale, "api.auth.totpRequired"), "TOTP_REQUIRED"), countsAsFailure: false };
      }
      if (!this.checkSecondFactor(code)) {
        return { response: fail(401, t(locale, "api.auth.totpInvalid"), "INVALID_TOTP"), countsAsFailure: true };
      }
    }
    return { scope: "admin" };
  }

  /** Accepts a current TOTP code (once) or an unused recovery code (consumed). */
  private checkSecondFactor(code: string): boolean {
    const account = this.deps.adminAuth.get();
    if (!account?.totpEnabled || !account.totpSecretEnc) return false;
    if (/^\s*\d{3}\s?\d{3}\s*$/.test(code)) {
      const secret = openValue(this.deps.keys.totp, account.totpSecretEnc, TOTP_AAD);
      if (!secret) return false;
      const step = verifyTotp(secret, code);
      if (step === null || step <= this.lastTotpStep) return false;
      this.lastTotpStep = step;
      return true;
    }
    return this.deps.adminAuth.consumeRecoveryCode(hashRecoveryCode(code));
  }

  // ---- sessions --------------------------------------------------------------

  private startSession(req: Request, scope: AdminSessionScope, extra: Record<string, unknown> = {}): Response {
    const seconds = scope === "admin" ? ADMIN_SESSION_SECONDS : SETUP_SESSION_SECONDS;
    const session = this.deps.adminSessions.create({
      nonce: randomToken(),
      scope,
      csrf: randomToken(),
      expiresAt: Date.now() + seconds * 1000,
    });
    this.deps.adminSessions.purgeExpired();
    const value = `${session.nonce}.${this.sign(session.nonce).toString("base64url")}`;
    return Response.json(
      { authenticated: true, scope, csrfToken: session.csrf, setupRequired: scope === "setup_only", ...extra },
      { headers: { "Set-Cookie": this.cookie(req, value, seconds) } },
    );
  }

  session(req: Request): AdminSession | undefined {
    const cookie = req.headers.get("cookie")?.split(/;\s*/).find((item) => item.startsWith(COOKIE + "="));
    const match = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(cookie?.slice(COOKIE.length + 1) ?? "");
    if (!match) return undefined;
    const nonce = match[1]!;
    if (!timingSafeEqual(this.sign(nonce), Buffer.from(match[2]!, "base64url"))) return undefined;
    const stored = this.deps.adminSessions.get(nonce);
    if (!stored || stored.revoked || stored.expiresAt <= Date.now()) return undefined;
    // An admin session never outlives a reset, and a setup session never outlives the setup.
    const mustSetup = this.setupRequired;
    if ((stored.scope === "admin") === mustSetup) return undefined;
    return { nonce, scope: stored.scope, csrf: stored.csrf, exp: stored.expiresAt };
  }

  validCsrf(req: Request, session: AdminSession): boolean {
    const token = req.headers.get("x-csrf-token");
    return Boolean(token && timingSafeEqual(digest(token), digest(session.csrf)));
  }

  me(session: AdminSession | undefined): Response {
    if (!session) return Response.json({ authenticated: false, setupRequired: this.setupRequired });
    const account = this.deps.adminAuth.get();
    return Response.json({
      authenticated: true,
      scope: session.scope,
      csrfToken: session.csrf,
      setupRequired: session.scope === "setup_only",
      username: account?.username ?? DEFAULT_ADMIN_USERNAME,
      totpEnabled: account?.totpEnabled ?? false,
      recoveryCodesLeft: account?.recoveryCodeHashes.length ?? 0,
    });
  }

  logout(req: Request, session: AdminSession): Response {
    this.deps.adminSessions.revoke(session.nonce);
    this.pendingTotp.delete(session.nonce);
    return Response.json({ authenticated: false }, { headers: { "Set-Cookie": this.cookie(req, "", 0) } });
  }

  // ---- setup and account changes -------------------------------------------

  /** Offers a new TOTP secret to this session; nothing is stored until a code confirms it. */
  async totpInit(req: Request, session: AdminSession): Promise<Response> {
    const body = await readJson(req);
    const account = this.deps.adminAuth.get();
    if (session.scope === "admin" && account?.totpEnabled) {
      return fail(409, t(requestLocale(req), "api.auth.totpReplace"), "TOTP_ALREADY_ENABLED");
    }
    const requested = field(body, "username");
    const username = requested && USERNAME_RE.test(requested) ? requested : account?.username ?? DEFAULT_ADMIN_USERNAME;
    const now = Date.now();
    for (const [nonce, pending] of this.pendingTotp) if (pending.exp <= now) this.pendingTotp.delete(nonce);
    const secret = generateTotpSecret();
    this.pendingTotp.set(session.nonce, { secret, exp: now + PENDING_TOTP_MS });
    return Response.json({ secret, otpauthUri: otpauthUri(username, secret) });
  }

  /** Confirms the pending secret of this session with a code from the authenticator. */
  /** Checks the first code of a pending secret; the caller records its step once the secret is stored. */
  private confirmPendingTotp(session: AdminSession, code: string | undefined, locale: Locale): { secret: string; step: number } | Response {
    const pending = this.pendingTotp.get(session.nonce);
    if (!pending || pending.exp <= Date.now()) {
      return fail(400, t(locale, "api.auth.totpExpired"), "TOTP_NOT_INITIALISED");
    }
    const step = code ? verifyTotp(pending.secret, code) : null;
    if (step === null) return fail(400, t(locale, "api.auth.totpCodeInvalid"), "INVALID_TOTP");
    return { secret: pending.secret, step };
  }

  private enrolTotp({ secret }: { secret: string }): { totpSecretEnc: string; recoveryCodes: string[]; recoveryCodeHashes: string[] } {
    const recoveryCodes = generateRecoveryCodes();
    return {
      totpSecretEnc: sealValue(this.deps.keys.totp, secret, TOTP_AAD),
      recoveryCodes,
      recoveryCodeHashes: recoveryCodes.map(hashRecoveryCode),
    };
  }

  /**
   * Finishes the first-run setup: stores the username and Argon2id password
   * hash (and the confirmed authenticator, if one was set up), burns the setup
   * token and replaces the `setup_only` session with an `admin` session. An
   * optional `locale` (`zh-CN` or `en`, the console's language) becomes the
   * installation's default locale.
   */
  async completeSetup(req: Request, session: AdminSession): Promise<Response> {
    const locale = requestLocale(req);
    if (session.scope !== "setup_only" || !this.setupRequired) {
      return fail(409, t(locale, "api.auth.setupDone"), "SETUP_ALREADY_COMPLETED");
    }
    const body = await readJson(req);
    const username = field(body, "username") ?? DEFAULT_ADMIN_USERNAME;
    if (!USERNAME_RE.test(username)) {
      return fail(400, t(locale, "api.auth.usernameInvalid"), "INVALID_USERNAME");
    }
    const password = field(body, "password");
    const problem = passwordProblem(password);
    if (problem) return fail(400, render(locale, problem), "WEAK_PASSWORD");

    const totpCode = field(body, "totpCode");
    let enrolment: (ReturnType<AdminAuth["enrolTotp"]> & { step: number }) | undefined;
    if (totpCode !== undefined) {
      const confirmed = this.confirmPendingTotp(session, totpCode, locale);
      if (confirmed instanceof Response) return confirmed;
      enrolment = { ...this.enrolTotp(confirmed), step: confirmed.step };
    }
    const passwordHash = await hashPassword(password!);
    registerSecret(passwordHash);
    // The setup may have been finished by another tab while the hash was computed.
    if (!this.setupRequired) return fail(409, t(locale, "api.auth.setupDone"), "SETUP_ALREADY_COMPLETED");
    this.deps.adminAuth.update({
      username,
      passwordHash,
      bootstrapTokenHash: null,
      mustSetup: false,
      totpSecretEnc: enrolment?.totpSecretEnc ?? null,
      totpEnabled: Boolean(enrolment),
      recoveryCodeHashes: enrolment?.recoveryCodeHashes ?? [],
    });
    // A new secret starts a new replay history; the code that confirmed it is already used.
    if (enrolment) this.lastTotpStep = enrolment.step;
    else this.deps.settings.delete(TOTP_LAST_STEP_KEY);
    this.pendingTotp.delete(session.nonce);
    // A new installation speaks the language its operator set it up in (E12). The account is stored either way.
    const chosen = body?.locale;
    if (isLocale(chosen) && this.deps.setupLocale) {
      try {
        this.deps.setupLocale(chosen);
      } catch (err) {
        log.warn("could not store the setup language", { errorType: err instanceof Error ? err.name : "unknown" });
      }
    }
    // Every setup session (this one included) ends here; the caller gets a fresh admin session.
    this.deps.adminSessions.revokeAll();
    return this.startSession(req, "admin", {
      ok: true,
      username,
      totpEnabled: Boolean(enrolment),
      ...(enrolment ? { recoveryCodes: enrolment.recoveryCodes } : {}),
    });
  }

  async changePassword(req: Request, session: AdminSession, ip: string): Promise<Response> {
    const locale = requestLocale(req);
    const retry = this.attempts.retryAfter(ip, Date.now());
    if (retry) return fail(429, t(locale, "api.auth.tooManyAttempts"), "TOO_MANY_ATTEMPTS", { retryAfterSec: retry }, { "Retry-After": String(retry) });
    const body = await readJson(req);
    const account = this.deps.adminAuth.get();
    const current = field(body, "currentPassword");
    if (!account?.passwordHash || !current || !(await verifyPassword(current, account.passwordHash))) {
      this.attempts.fail(ip, Date.now());
      return fail(401, t(locale, "api.auth.currentPasswordInvalid"), "INVALID_CREDENTIALS");
    }
    const next = field(body, "newPassword");
    const problem = passwordProblem(next);
    if (problem) return fail(400, render(locale, problem), "WEAK_PASSWORD");
    const passwordHash = await hashPassword(next!);
    registerSecret(passwordHash);
    this.deps.adminAuth.update({ passwordHash });
    const signedOut = this.deps.adminSessions.revokeAll(session.nonce);
    return Response.json({ ok: true, otherSessionsSignedOut: signedOut });
  }

  async totpEnable(req: Request, session: AdminSession): Promise<Response> {
    const locale = requestLocale(req);
    const account = this.deps.adminAuth.get();
    if (!account || account.totpEnabled) return fail(409, t(locale, "api.auth.totpAlreadyEnabled"), "TOTP_ALREADY_ENABLED");
    const body = await readJson(req);
    const confirmed = this.confirmPendingTotp(session, field(body, "code") ?? field(body, "totpCode"), locale);
    if (confirmed instanceof Response) return confirmed;
    const enrolment = this.enrolTotp(confirmed);
    this.deps.adminAuth.update({
      totpSecretEnc: enrolment.totpSecretEnc,
      totpEnabled: true,
      recoveryCodeHashes: enrolment.recoveryCodeHashes,
    });
    // A new secret starts a new replay history; the code that confirmed it is already used.
    this.lastTotpStep = confirmed.step;
    this.pendingTotp.delete(session.nonce);
    return Response.json({ ok: true, totpEnabled: true, recoveryCodes: enrolment.recoveryCodes });
  }

  /** Turning the second factor off needs the password and a current code or recovery code. */
  async totpDisable(req: Request, _session: AdminSession, ip: string): Promise<Response> {
    const locale = requestLocale(req);
    const retry = this.attempts.retryAfter(ip, Date.now());
    if (retry) return fail(429, t(locale, "api.auth.tooManyAttempts"), "TOO_MANY_ATTEMPTS", { retryAfterSec: retry }, { "Retry-After": String(retry) });
    const account = this.deps.adminAuth.get();
    if (!account?.totpEnabled) return fail(409, t(locale, "api.auth.totpNotEnabled"), "TOTP_NOT_ENABLED");
    const body = await readJson(req);
    const password = field(body, "password");
    const code = field(body, "code") ?? field(body, "totp") ?? field(body, "recoveryCode");
    const passwordOk = Boolean(password && account.passwordHash && (await verifyPassword(password, account.passwordHash)));
    if (!passwordOk || !code || !this.checkSecondFactor(code)) {
      this.attempts.fail(ip, Date.now());
      return fail(401, t(locale, "api.auth.passwordOrCodeInvalid"), "INVALID_CREDENTIALS");
    }
    this.deps.adminAuth.update({ totpSecretEnc: null, totpEnabled: false, recoveryCodeHashes: [] });
    this.deps.settings.delete(TOTP_LAST_STEP_KEY);
    return Response.json({ ok: true, totpEnabled: false });
  }

  // ---- helpers ---------------------------------------------------------------

  private sign(nonce: string): Buffer {
    return createHmac("sha256", this.deps.keys.session).update(`tgseek-admin-session:${nonce}`).digest();
  }

  private cookie(req: Request, value: string, maxAge: number): string {
    const secure = new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
    return COOKIE + "=" + value + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + maxAge + (secure ? "; Secure" : "");
  }
}
