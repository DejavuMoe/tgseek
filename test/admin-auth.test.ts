import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { announceFirstBoot, healthcheckUrl, openStorage, probeHealth, runResetAdmin } from "../src/bootstrap";
import { APP_VERSION, DB_FILE_NAME } from "../src/config";
import { closeDatabase } from "../src/db/client";
import type { Repos } from "../src/db/repo";
import { redact } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { deriveMasterKeys, openValue } from "../src/secrets/keyfile";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { OwnerDirectory } from "../src/auth";
import { ensureAdminBootstrap, formatSetupBanner, resetAdmin, WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { AdminAuth, hashBootstrapToken, SETUP_ALLOWED_PATHS, TOTP_LAST_STEP_KEY } from "../src/web-admin/auth";
import {
  base32Decode, base32Encode, generateRecoveryCodes, generateTotpSecret, hashRecoveryCode, hotp, otpauthUri, totpCode, verifyTotp,
} from "../src/web-admin/totp";
import { freshRepos, TEST_KEY, TEST_KEYS } from "./helpers";

const IP = "203.0.113.7";
const PASSWORD = "a long first password";
const FIXED_NOW = 1_700_000_010_000;
const TOKEN_LINE = /ADMIN_AUTH_TOKEN: ([A-Za-z0-9_-]{43})\n/;

const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setSystemTime();
  while (disposers.length) await disposers.pop()!();
});

function depsFor(repos: Repos): WebAdminDeps {
  return {
    repos, owners: new OwnerDirectory(repos.owners), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), playbooks: new PlaybookRegistry(),
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }) },
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => false },
  };
}

/** A freshly migrated database on its very first boot, driven through `WebAdminServer.respond` (no socket). */
function firstBoot(keys = TEST_KEYS, now: () => number = Date.now) {
  const repos = freshRepos({ owner: false });
  disposers.push(() => repos.db.close());
  const printed: string[] = [];
  const announced = announceFirstBoot(repos, 8787, (text) => { printed.push(text); });
  const token = TOKEN_LINE.exec(printed.join(""))?.[1] ?? "";
  const serverFor = () => new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, depsFor(repos), {
    adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys, now,
  });
  return { repos, printed, announced, token, server: serverFor(), serverFor };
}

/** A cookie jar bound to one server: the browser of one operator. */
function browser(server: WebAdminServer, ip = IP, host = "admin.test") {
  const jar = new Map<string, string>();
  let csrf = "";
  async function call(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
    const url = new URL(`http://${host}/api/` + path);
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const request = new Request(url.href, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(csrf && method !== "GET" ? { "x-csrf-token": csrf } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const response = await server.respond(request, url, ip);
    const setCookies = response.headers.getSetCookie();
    if (response.ok && setCookies.length) {
      for (const line of setCookies) {
        const [pair = ""] = line.split(";");
        const at = pair.indexOf("=");
        jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
      const data = await response.clone().json() as { csrfToken?: string };
      if (data.csrfToken) csrf = data.csrfToken;
    }
    return response;
  }
  const json = async (path: string, method = "GET", body?: unknown) => {
    const response = await call(path, method, body);
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { call, json, jar, login: (credentials: Record<string, string>) => json("auth/login", "POST", credentials) };
}

describe("TOTP (RFC 6238) without dependencies", () => {
  // RFC 6238 Appendix B, SHA-1 rows, truncated from 8 to 6 digits; the shared secret is ASCII "12345678901234567890".
  const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));
  const VECTORS: Array<[number, string]> = [
    [59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"],
  ];

  test("matches the RFC test vectors", () => {
    expect(RFC_SECRET).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    for (const [seconds, code] of VECTORS) expect(totpCode(RFC_SECRET, seconds * 1000)).toBe(code);
    // RFC 4226 Appendix D: HOTP counters 0, 1 and 9.
    const key = Buffer.from("12345678901234567890");
    expect([0, 1, 9].map((counter) => hotp(key, counter))).toEqual(["755224", "287082", "520489"]);
  });

  test("accepts one step of clock drift and reports the step for replay protection", () => {
    const at = 1111111109 * 1000;
    const step = Math.floor(1111111109 / 30);
    expect(verifyTotp(RFC_SECRET, "081804", at)).toBe(step);
    expect(verifyTotp(RFC_SECRET, " 081 804 ", at)).toBe(step);
    expect(verifyTotp(RFC_SECRET, "081804", at + 30_000)).toBe(step);
    expect(verifyTotp(RFC_SECRET, "081804", at - 30_000)).toBe(step);
    expect(verifyTotp(RFC_SECRET, "081804", at + 60_000)).toBeNull();
    expect(verifyTotp(RFC_SECRET, "081804", at, 0)).toBe(step);
    for (const bad of ["081805", "81804", "0818044", "abcdef", ""]) expect(verifyTotp(RFC_SECRET, bad, at)).toBeNull();
    expect(verifyTotp("not base32 !", "081804", at)).toBeNull();
    expect(() => totpCode("not base32 !")).toThrow();
  });

  test("secrets, otpauth URIs and recovery codes", () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(generateTotpSecret()).not.toBe(secret);
    expect(base32Decode(secret)).toHaveLength(20);
    expect(base32Decode("mzxw 6ytb-oi======")?.toString()).toBe("foobar");
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("1!")).toBeNull();
    expect(otpauthUri("ops@example", secret)).toBe(`otpauth://totp/tgseek:ops%40example?secret=${secret}&issuer=tgseek`);
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(8);
    expect(new Set(codes).size).toBe(8);
    for (const code of codes) expect(code).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
    // Typed with different case or spacing, a recovery code is still the same code.
    expect(hashRecoveryCode(codes[0]!.toUpperCase().replaceAll("-", " "))).toBe(hashRecoveryCode(codes[0]!));
    expect(hashRecoveryCode(codes[0]!)).not.toBe(hashRecoveryCode(codes[1]!));
    expect(hashRecoveryCode(codes[0]!)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("first boot", () => {
  test("the setup token is printed exactly once and only its hash is stored", () => {
    const { repos, printed, announced, token } = firstBoot();
    expect(announced).toBe(true);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain("tgseek first boot");
    expect(printed[0]!.match(/ADMIN_AUTH_TOKEN/g)).toHaveLength(1);
    expect(token).toHaveLength(43);
    const account = repos.adminAuth.get()!;
    expect(account).toMatchObject({ mustSetup: true, passwordHash: null, totpEnabled: false, bootstrapTokenHash: hashBootstrapToken(token) });
    expect(JSON.stringify(account)).not.toContain(token);
    // From now on the redacting logger treats the token as a secret.
    expect(redact(`token=${token}`)).not.toContain(token);

    // Every later start (same database, new process) prints nothing, set up or not.
    for (let restart = 0; restart < 3; restart++) expect(announceFirstBoot(repos, 8787, (text) => { printed.push(text); })).toBe(false);
    expect(ensureAdminBootstrap(repos.adminAuth)).toBeNull();
    expect(printed).toHaveLength(1);
    expect(repos.adminAuth.get()!.bootstrapTokenHash).toBe(account.bootstrapTokenHash);
    repos.adminAuth.update({ mustSetup: false, bootstrapTokenHash: null, passwordHash: "x" });
    expect(announceFirstBoot(repos, 8787, (text) => { printed.push(text); })).toBe(false);
    expect(printed).toHaveLength(1);
  });

  test("the banner survives a real restart: a second process on the same data directory stays silent", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tgseek-boot-"));
    disposers.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const config = { dataDir, dbPath: join(dataDir, DB_FILE_NAME), adminWeb: { bind: "0.0.0.0", port: 8787, trustProxyBind: true } };
    const printed: string[] = [];
    const boot = () => {
      const { db, repos } = openStorage(config);
      try { return announceFirstBoot(repos, config.adminWeb.port, (text) => { printed.push(text); }); } finally { closeDatabase(db); }
    };
    expect(boot()).toBe(true);
    expect(boot()).toBe(false);
    expect(boot()).toBe(false);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatch(TOKEN_LINE);
  });

  test("healthz is open, reports setupRequired and leaks nothing", async () => {
    const { server, token } = firstBoot();
    const anonymous = browser(server);
    const health = await anonymous.json("healthz");
    expect(health).toEqual({ status: 200, body: { ok: true, version: APP_VERSION, setupRequired: true } });
    expect((await anonymous.call("healthz", "HEAD")).status).toBe(200);
    expect(JSON.stringify(health)).not.toContain(token);
    expect((await anonymous.json("auth/me")).body).toEqual({ authenticated: false, setupRequired: true });
    for (const path of ["overview", "providers", "secrets", "settings", "channels", "jobs"]) {
      expect(await anonymous.json(path)).toMatchObject({ status: 401, body: { code: "UNAUTHENTICATED" } });
    }
    expect((await anonymous.call("healthz", "POST")).status).toBe(401);
  });
});

describe("forced setup", () => {
  test("only the token signs in, and it yields a setup_only session", async () => {
    const { server, token } = firstBoot();
    const b = browser(server);
    expect(await b.login({ username: "admin", password: PASSWORD })).toMatchObject({ status: 400, body: { code: "SETUP_TOKEN_REQUIRED", setupRequired: true } });
    expect(await b.login({ token: token.slice(0, -1) + (token.endsWith("A") ? "B" : "A") })).toMatchObject({ status: 401, body: { code: "INVALID_CREDENTIALS" } });
    expect(await b.login({ token: "" })).toMatchObject({ status: 400 });
    const login = await b.call("auth/login", "POST", { token });
    expect(login.status).toBe(200);
    expect(await login.json()).toEqual({ authenticated: true, scope: "setup_only", csrfToken: expect.any(String), setupRequired: true });
    // A setup session is short-lived: long enough to fill in the form.
    expect(login.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Strict; Path=/; Max-Age=1800");
    expect((await b.json("auth/me")).body).toMatchObject({ authenticated: true, scope: "setup_only", setupRequired: true, totpEnabled: false });
  });

  test("a setup_only session gets 403 ADMIN_SETUP_REQUIRED everywhere but the setup endpoints", async () => {
    const { server, token, repos } = firstBoot();
    const b = browser(server);
    await b.login({ token });
    expect([...SETUP_ALLOWED_PATHS].sort()).toEqual([
      "/api/auth/complete-setup", "/api/auth/logout", "/api/auth/me", "/api/auth/totp/init", "/api/healthz",
    ]);
    const blocked: Array<[string, string, unknown?]> = [
      ["overview", "GET"], ["providers", "GET"], ["presets", "GET"], ["chats", "GET"], ["channels", "GET"], ["owners", "GET"],
      ["settings", "GET"], ["persona", "GET"], ["memories", "GET"], ["summaries", "GET"], ["jobs", "GET"], ["playbooks", "GET"],
      ["secrets", "GET"], ["secrets/consumers", "GET"], ["plugins", "GET"], ["marketplace", "GET"], ["permissions", "GET"],
      ["mcp/servers", "GET"], ["does-not-exist", "GET"], ["auth/unknown", "GET"],
      ["providers", "POST", { id: "gateway", protocol: "openai", baseUrl: "https://llm.example/v1", apiKey: "sk-setup-bypass" }],
      ["secrets", "POST", { name: "stolen", kind: "bearer", value: "setup-bypass-value" }],
      ["settings", "PUT", { allowDangerousPlugins: true }],
      ["persona", "PUT", { persona: "hijacked" }],
      ["owners/pairing-code", "POST"],
      ["acl", "PUT", { scopeKey: "global", subject: "everyone", capabilities: ["chat"] }],
      ["memories", "POST", { fact: "planted" }],
      ["auth/password", "POST", { currentPassword: "x", newPassword: "another long password" }],
      ["auth/totp/enable", "POST", { code: "123456" }],
      ["auth/totp/disable", "POST", { password: "x", code: "123456" }],
      ["secrets/anything", "DELETE"],
      ["plugins/demo/enable", "POST"],
      ["plugins/install", "POST", { manifestUrl: "https://example.com/plugin.json", bundleUrl: "https://example.com/plugin.mjs", bundleSha256: "0".repeat(64), approved: true, permissionsHash: "0".repeat(64) }],
      ["marketplace/install", "POST", { sourceId: "official", itemId: "demo", approved: true, permissionsHash: "0".repeat(64) }],
      ["marketplace/sources", "POST", { name: "Planted", url: "https://example.com/index.json" }],
      ["channels", "POST", { id: "planted", platform: "telegram", name: "Planted" }],
    ];
    for (const [path, method, body] of blocked) {
      const result = await b.json(path, method, body);
      expect(result, `${method} ${path}`).toEqual({ status: 403, body: { error: "ADMIN_SETUP_REQUIRED", code: "ADMIN_SETUP_REQUIRED" } });
    }
    // Nothing was written behind the gate.
    expect(repos.providers.count()).toBe(0);
    expect(repos.secrets.list()).toEqual([]);
    expect(repos.memories.listRecent("global")).toEqual([]);
    expect(repos.pairingCodes.listActive()).toEqual([]);
    expect(repos.adminAuth.get()).toMatchObject({ mustSetup: true, passwordHash: null });

    // The allowed paths answer normally.
    expect((await b.json("healthz")).body).toMatchObject({ ok: true, setupRequired: true });
    expect((await b.json("auth/me")).status).toBe(200);
    expect((await b.json("auth/totp/init", "POST", {})).status).toBe(200);
    // State-changing setup calls still need the CSRF token.
    expect(await b.call("auth/complete-setup", "POST", { username: "admin", password: PASSWORD }, { "x-csrf-token": "wrong" }))
      .toMatchObject({ status: 403 });
    expect((await b.json("auth/logout", "POST")).status).toBe(200);
    expect((await b.json("overview")).status).toBe(401);
  });

  test("complete-setup validates its input and leaves setup mode only on success", async () => {
    const { server, token, repos } = firstBoot();
    const b = browser(server);
    await b.login({ token });
    for (const [body, code] of [
      [{ username: "admin" }, "WEAK_PASSWORD"],
      [{ username: "admin", password: "short" }, "WEAK_PASSWORD"],
      [{ username: "bad name", password: PASSWORD }, "INVALID_USERNAME"],
      [{ username: "-leading", password: PASSWORD }, "INVALID_USERNAME"],
      [{ username: "admin", password: PASSWORD, totpCode: "123456" }, "TOTP_NOT_INITIALISED"],
    ] as const) {
      expect(await b.json("auth/complete-setup", "POST", body)).toMatchObject({ status: 400, body: { code } });
    }
    expect(repos.adminAuth.get()).toMatchObject({ mustSetup: true, passwordHash: null });
    const init = (await b.json("auth/totp/init", "POST", { username: "ops" })).body;
    expect(await b.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD, totpCode: "000000" === totpCode(init.secret) ? "000001" : "000000" }))
      .toMatchObject({ status: 400, body: { code: "INVALID_TOTP" } });
    expect(repos.adminAuth.get()).toMatchObject({ mustSetup: true, totpSecretEnc: null });
  });

  test("username and password only: the setup session becomes an admin session and the token dies", async () => {
    const { server, token, repos } = firstBoot();
    const b = browser(server);
    await b.login({ token });
    const stale = browser(server);
    await stale.login({ token });

    const done = await b.call("auth/complete-setup", "POST", { username: "ops", password: PASSWORD });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({
      authenticated: true, scope: "admin", csrfToken: expect.any(String), setupRequired: false, ok: true, username: "ops", totpEnabled: false,
    });
    expect(done.headers.get("set-cookie")).toContain("Max-Age=43200");
    const account = repos.adminAuth.get()!;
    expect(account).toMatchObject({ username: "ops", mustSetup: false, bootstrapTokenHash: null, totpEnabled: false, totpSecretEnc: null, recoveryCodeHashes: [] });
    expect(account.passwordHash).toStartWith("$argon2id$");
    expect(account.passwordHash).not.toContain(PASSWORD);

    // The same browser is now a full admin.
    expect((await b.json("overview")).status).toBe(200);
    expect((await b.json("auth/me")).body).toMatchObject({ scope: "admin", setupRequired: false, username: "ops" });
    expect((await b.json("healthz")).body).toMatchObject({ setupRequired: false });
    expect(await b.json("auth/complete-setup", "POST", { username: "x", password: PASSWORD })).toMatchObject({ status: 409, body: { code: "SETUP_ALREADY_COMPLETED" } });
    // Every other setup session ended with the setup, and the token no longer opens anything.
    expect((await stale.json("auth/me")).body).toEqual({ authenticated: false, setupRequired: false });
    expect((await stale.json("overview")).status).toBe(401);
    const late = browser(server);
    expect(await late.login({ token })).toMatchObject({ status: 400, body: { code: "CREDENTIALS_REQUIRED" } });
    expect(await late.login({ username: "ops", password: "wrong password!" })).toMatchObject({ status: 401, body: { code: "INVALID_CREDENTIALS" } });
    expect(await late.login({ username: "admin", password: PASSWORD })).toMatchObject({ status: 401, body: { code: "INVALID_CREDENTIALS" } });
    expect(await late.login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 200, body: { scope: "admin", setupRequired: false } });
    expect((await late.json("overview")).status).toBe(200);
  });

  test("the console's language chosen at setup becomes the default language; without it nothing is stored", async () => {
    const withSettings = (repos: Repos) => {
      const runtime = new RuntimeSettings(repos.settings);
      const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, { ...depsFor(repos), runtimeSettings: runtime }, {
        adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS,
      });
      return { runtime, server };
    };

    const english = firstBoot();
    const { runtime, server } = withSettings(english.repos);
    const b = browser(server);
    await b.login({ token: english.token });
    expect(runtime.values.defaultLocale).toBe("zh-CN");
    // A refused setup stores nothing.
    expect(await b.json("auth/complete-setup", "POST", { username: "ops", password: "short", locale: "en" })).toMatchObject({ status: 400 });
    expect(runtime.values.defaultLocale).toBe("zh-CN");
    expect(await b.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD, locale: "en" })).toMatchObject({ status: 200 });
    expect(runtime.values.defaultLocale).toBe("en");
    // Stored, not just held in memory: a restart reads it back.
    expect(new RuntimeSettings(english.repos.settings).values.defaultLocale).toBe("en");

    for (const body of [{}, { locale: "fr" }, { locale: 1 }]) {
      const quiet = firstBoot();
      const { runtime: values, server: quietServer } = withSettings(quiet.repos);
      const before = quiet.repos.settings.get("runtime_settings");
      const q = browser(quietServer);
      await q.login({ token: quiet.token });
      expect(await q.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD, ...body })).toMatchObject({ status: 200 });
      expect(values.values.defaultLocale).toBe("zh-CN");
      expect(quiet.repos.settings.get("runtime_settings")).toBe(before);
    }
  });

  test("setup and sign-in errors follow X-Tgseek-Locale", async () => {
    const { server, token } = firstBoot();
    const b = browser(server);
    const EN = { "x-tgseek-locale": "en" };
    const login = async (body: unknown, headers: Record<string, string> = {}) => (await b.call("auth/login", "POST", body, headers)).json();
    expect(await login({ username: "admin", password: PASSWORD }, EN)).toMatchObject({ error: "Enter the ADMIN_AUTH_TOKEN printed at first start.", code: "SETUP_TOKEN_REQUIRED" });
    await b.login({ token });
    const weak = { username: "ops", password: "short" };
    expect(await (await b.call("auth/complete-setup", "POST", weak, EN)).json()).toEqual({ error: "The password needs at least 10 characters.", code: "WEAK_PASSWORD" });
    expect(await (await b.call("auth/complete-setup", "POST", weak)).json()).toEqual({ error: "密码至少需要 10 个字符。", code: "WEAK_PASSWORD" });
  });

  test("setup with an authenticator: password + TOTP, replay protection and one-time recovery codes", async () => {
    setSystemTime(new Date(FIXED_NOW));
    const keys = deriveMasterKeys("0a".repeat(32));
    const { server, serverFor, token, repos } = firstBoot(keys);
    const b = browser(server);
    await b.login({ token });
    const init = (await b.json("auth/totp/init", "POST", { username: "ops" })).body as { secret: string; otpauthUri: string };
    expect(init.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(init.otpauthUri).toBe(`otpauth://totp/tgseek:ops?secret=${init.secret}&issuer=tgseek`);
    // Nothing is stored until a code proves the authenticator works.
    expect(repos.adminAuth.get()).toMatchObject({ totpSecretEnc: null, totpEnabled: false });

    const setupCode = totpCode(init.secret);
    const done = await b.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD, totpCode: setupCode });
    expect(done).toMatchObject({ status: 200, body: { scope: "admin", ok: true, username: "ops", totpEnabled: true } });
    const recoveryCodes = done.body.recoveryCodes as string[];
    expect(recoveryCodes).toHaveLength(8);
    const account = repos.adminAuth.get()!;
    expect(account).toMatchObject({ mustSetup: false, totpEnabled: true, bootstrapTokenHash: null });
    expect(account.recoveryCodeHashes).toEqual(recoveryCodes.map(hashRecoveryCode));
    // The secret is stored encrypted under the `totp` subkey, the recovery codes only as hashes.
    const stored = JSON.stringify(account);
    expect(stored).not.toContain(init.secret);
    for (const code of recoveryCodes) expect(stored).not.toContain(code);
    expect(openValue(keys.totp, account.totpSecretEnc!, "admin_auth:totp_secret")).toBe(init.secret);
    expect(openValue(keys.vault, account.totpSecretEnc!, "admin_auth:totp_secret")).toBeNull();
    expect((await b.json("auth/me")).body).toMatchObject({ totpEnabled: true, recoveryCodesLeft: 8 });

    const credentials = { username: "ops", password: PASSWORD };
    const second = browser(server);
    // The password alone is no longer enough, and asking for the code is not a failed attempt.
    for (let n = 0; n < 7; n++) expect(await second.login(credentials)).toMatchObject({ status: 401, body: { code: "TOTP_REQUIRED" } });
    expect(await second.login({ ...credentials, totp: "12345" })).toMatchObject({ status: 401, body: { code: "INVALID_TOTP" } });
    // The code that confirmed the setup cannot be replayed to sign in.
    expect(await second.login({ ...credentials, totp: setupCode })).toMatchObject({ status: 401, body: { code: "INVALID_TOTP" } });
    const nextCode = totpCode(init.secret, FIXED_NOW + 30_000);
    expect(await second.login({ ...credentials, totp: nextCode })).toMatchObject({ status: 200, body: { scope: "admin" } });
    expect((await second.json("overview")).status).toBe(200);
    expect(await browser(server).login({ ...credentials, totp: nextCode })).toMatchObject({ status: 401, body: { code: "INVALID_TOTP" } });

    // A recovery code signs in once, however it is typed.
    const third = browser(server, "203.0.113.8");
    expect(await third.login({ ...credentials, recoveryCode: recoveryCodes[0]!.toUpperCase().replaceAll("-", " ") })).toMatchObject({ status: 200, body: { scope: "admin" } });
    expect(await browser(server, "203.0.113.9").login({ ...credentials, recoveryCode: recoveryCodes[0]! })).toMatchObject({ status: 401, body: { code: "INVALID_TOTP" } });
    expect(await browser(server, "203.0.113.9").login({ ...credentials, code: recoveryCodes[1]! })).toMatchObject({ status: 200 });
    expect((await third.json("auth/me")).body).toMatchObject({ recoveryCodesLeft: 6 });
    // A recovery code never replaces the password.
    expect(await browser(server, "203.0.113.10").login({ username: "ops", password: "wrong password!", recoveryCode: recoveryCodes[2]! }))
      .toMatchObject({ status: 401, body: { code: "INVALID_CREDENTIALS" } });
    expect(repos.adminAuth.get()!.recoveryCodeHashes).toHaveLength(6);

    // A restarted process with the same key file still accepts the authenticator (once the next step comes); another key file cannot.
    const restarted = browser(serverFor(), "203.0.113.11");
    expect(await restarted.login({ ...credentials, totp: nextCode })).toMatchObject({ status: 401, body: { code: "INVALID_TOTP" } });
    setSystemTime(new Date(FIXED_NOW + 60_000));
    expect(await restarted.login({ ...credentials, totp: totpCode(init.secret, FIXED_NOW + 60_000) })).toMatchObject({ status: 200 });
    const foreign = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, depsFor(repos), {
      adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: deriveMasterKeys("0b".repeat(32)),
    });
    expect(await browser(foreign, "203.0.113.12").login({ ...credentials, totp: totpCode(init.secret) })).toMatchObject({ status: 401, body: { code: "INVALID_TOTP" } });
  });
});

describe("TOTP replay protection across restarts", () => {
  test("a code accepted before a restart is still rejected by a new AdminAuth on the same database", async () => {
    const now = () => FIXED_NOW;
    const { server, serverFor, token, repos } = firstBoot(TEST_KEYS, now);
    const b = browser(server);
    await b.login({ token });
    const { secret } = (await b.json("auth/totp/init", "POST", {})).body as { secret: string };
    const setupCode = totpCode(secret, FIXED_NOW);
    expect(await b.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD, totpCode: setupCode })).toMatchObject({ status: 200 });
    // The confirming code's step is persisted in kv_settings, not just in memory.
    const confirmedStep = Number(repos.settings.get(TOTP_LAST_STEP_KEY));
    expect(confirmedStep).toBe(verifyTotp(secret, setupCode, FIXED_NOW)!);
    const credentials = { username: "ops", password: PASSWORD };
    // "Restart": a brand new AdminAuth (inside a new server) over the same SQLite database.
    const restarted = serverFor();
    expect(await browser(restarted, "203.0.113.41").login({ ...credentials, totp: setupCode })).toMatchObject({ status: 401, body: { code: "INVALID_TOTP" } });
    expect(await browser(restarted, "203.0.113.42").login({ ...credentials, totp: setupCode })).toMatchObject({ status: 401, body: { code: "INVALID_TOTP" } });
    const nextCode = totpCode(secret, FIXED_NOW + 30_000);
    expect(await browser(restarted, "203.0.113.43").login({ ...credentials, totp: nextCode })).toMatchObject({ status: 200 });
    expect(Number(repos.settings.get(TOTP_LAST_STEP_KEY))).toBe(confirmedStep + 1);
    const direct = new AdminAuth({ adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS, now });
    const req = new Request("http://admin.test/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...credentials, totp: nextCode }),
    });
    expect((await direct.login(req, "203.0.113.43")).status).toBe(401);
  });

  test("disabling the authenticator and --reset-admin clear the persisted step", async () => {
    setSystemTime(new Date(FIXED_NOW));
    const { server, token, repos } = firstBoot();
    const b = browser(server);
    await b.login({ token });
    const { secret } = (await b.json("auth/totp/init", "POST", {})).body as { secret: string };
    await b.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD, totpCode: totpCode(secret) });
    expect(repos.settings.get(TOTP_LAST_STEP_KEY)).not.toBeNull();
    expect(await b.json("auth/totp/disable", "POST", { password: PASSWORD, code: totpCode(secret, FIXED_NOW + 30_000) })).toMatchObject({ status: 200 });
    expect(repos.settings.get(TOTP_LAST_STEP_KEY)).toBeNull();

    // Enabling a new secret records the step of the code that confirmed it.
    const next = (await b.json("auth/totp/init", "POST", {})).body as { secret: string };
    const confirm = totpCode(next.secret);
    expect(await b.json("auth/totp/enable", "POST", { code: confirm })).toMatchObject({ status: 200 });
    expect(Number(repos.settings.get(TOTP_LAST_STEP_KEY))).toBe(verifyTotp(next.secret, confirm)!);
    expect(await browser(server, "203.0.113.44").login({ username: "ops", password: PASSWORD, totp: confirm })).toMatchObject({ status: 401, body: { code: "INVALID_TOTP" } });

    resetAdmin(repos);
    expect(repos.settings.get(TOTP_LAST_STEP_KEY)).toBeNull();
  });
});

describe("account changes after setup", () => {
  async function ready() {
    const boot = firstBoot();
    const b = browser(boot.server);
    await b.login({ token: boot.token });
    await b.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD });
    return { ...boot, b };
  }

  test("changing the password needs the current one and signs every other session out", async () => {
    const { server, b, repos } = await ready();
    const other = browser(server, "203.0.113.20");
    await other.login({ username: "ops", password: PASSWORD });
    const next = "an even longer second password";
    expect(await b.json("auth/password", "POST", { currentPassword: "not the password", newPassword: next })).toMatchObject({ status: 401, body: { code: "INVALID_CREDENTIALS" } });
    expect(await b.json("auth/password", "POST", { currentPassword: PASSWORD, newPassword: "short" })).toMatchObject({ status: 400, body: { code: "WEAK_PASSWORD" } });
    const before = repos.adminAuth.get()!.passwordHash;
    expect(await b.json("auth/password", "POST", { currentPassword: PASSWORD, newPassword: next })).toEqual({ status: 200, body: { ok: true, otherSessionsSignedOut: 1 } });
    expect(repos.adminAuth.get()!.passwordHash).not.toBe(before);
    expect((await b.json("overview")).status).toBe(200);
    expect((await other.json("overview")).status).toBe(401);
    expect(await other.login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 401 });
    expect(await other.login({ username: "ops", password: next })).toMatchObject({ status: 200 });
  });

  test("an authenticator can be enabled later and disabled with password plus code", async () => {
    const { server, b, repos } = await ready();
    expect(await b.json("auth/totp/enable", "POST", { code: "123456" })).toMatchObject({ status: 400, body: { code: "TOTP_NOT_INITIALISED" } });
    expect(await b.json("auth/totp/disable", "POST", { password: PASSWORD, code: "123456" })).toMatchObject({ status: 409, body: { code: "TOTP_NOT_ENABLED" } });
    const { secret } = (await b.json("auth/totp/init", "POST", {})).body as { secret: string };
    // Another session cannot confirm a secret it was never shown.
    const other = browser(server, "203.0.113.21");
    await other.login({ username: "ops", password: PASSWORD });
    expect(await other.json("auth/totp/enable", "POST", { code: totpCode(secret) })).toMatchObject({ status: 400, body: { code: "TOTP_NOT_INITIALISED" } });
    expect(await b.json("auth/totp/enable", "POST", { code: "000000" === totpCode(secret) ? "000001" : "000000" })).toMatchObject({ status: 400, body: { code: "INVALID_TOTP" } });
    const enabled = await b.json("auth/totp/enable", "POST", { code: totpCode(secret) });
    expect(enabled).toMatchObject({ status: 200, body: { ok: true, totpEnabled: true } });
    const codes = enabled.body.recoveryCodes as string[];
    expect(codes).toHaveLength(8);
    expect(await b.json("auth/totp/init", "POST", {})).toMatchObject({ status: 409, body: { code: "TOTP_ALREADY_ENABLED" } });
    expect(await b.json("auth/totp/enable", "POST", { code: totpCode(secret) })).toMatchObject({ status: 409, body: { code: "TOTP_ALREADY_ENABLED" } });
    expect(await browser(server, "203.0.113.22").login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 401, body: { code: "TOTP_REQUIRED" } });

    expect(await b.json("auth/totp/disable", "POST", { password: PASSWORD })).toMatchObject({ status: 401 });
    expect(await b.json("auth/totp/disable", "POST", { password: "not the password", code: codes[0] })).toMatchObject({ status: 401 });
    expect(repos.adminAuth.get()!.recoveryCodeHashes).toHaveLength(8);
    expect(await b.json("auth/totp/disable", "POST", { password: PASSWORD, code: codes[0] })).toEqual({ status: 200, body: { ok: true, totpEnabled: false } });
    expect(repos.adminAuth.get()).toMatchObject({ totpEnabled: false, totpSecretEnc: null, recoveryCodeHashes: [] });
    expect(await browser(server, "203.0.113.23").login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 200 });
  });

  test("five wrong sign-ins lock the address; the lock also covers the setup token", async () => {
    const { server, token } = firstBoot();
    const attacker = browser(server, "198.51.100.1");
    for (let n = 0; n < 5; n++) {
      const result = await attacker.login({ token: "guess-" + n });
      expect(result.status).toBe(n < 4 ? 401 : 429);
    }
    const locked = await attacker.call("auth/login", "POST", { token });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(890);
    // Another address is unaffected.
    expect(await browser(server, "198.51.100.2").login({ token })).toMatchObject({ status: 200 });
  });
});

describe("sign-in lockout per browser (DU-86)", () => {
  /** A console set up as `ops` with `PASSWORD`, every browser behind one proxy address unless told otherwise. */
  async function setUp() {
    const boot = firstBoot();
    const b = browser(boot.server);
    await b.login({ token: boot.token });
    expect(await b.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD })).toMatchObject({ status: 200 });
    return boot;
  }
  const PROXY = "10.0.0.2";
  const lockAddress = async (server: WebAdminServer, ip = PROXY) => {
    const attacker = browser(server, ip);
    for (let n = 0; n < 5; n++) await attacker.login({ username: "ops", password: "guess " + n });
    expect((await attacker.login({ username: "ops", password: PASSWORD })).status).toBe(429);
  };

  test("a browser that signed in before is not locked out by a stranger's failures on the same address", async () => {
    const { server } = await setUp();
    const operator = browser(server, PROXY);
    const first = await operator.call("auth/login", "POST", { username: "ops", password: PASSWORD });
    expect(first.status).toBe(200);
    const device = first.headers.getSetCookie().find((line) => line.startsWith("tgseek_device="))!;
    expect(device).toContain("HttpOnly; SameSite=Strict; Path=/api/auth/login; Max-Age=2592000");
    await operator.json("auth/logout", "POST", {});

    await lockAddress(server);
    expect(await operator.login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 200, body: { scope: "admin" } });
    // A browser without the cookie on that address still waits, and so does one with a forged cookie.
    expect((await browser(server, PROXY).login({ username: "ops", password: PASSWORD })).status).toBe(429);
    const forged = browser(server, PROXY);
    forged.jar.set("tgseek_device", "A".repeat(43) + "." + "B".repeat(43));
    expect((await forged.login({ username: "ops", password: PASSWORD })).status).toBe(429);
  });

  test("a known browser's own failures lock only that browser", async () => {
    const { server } = await setUp();
    const operator = browser(server, PROXY);
    await operator.login({ username: "ops", password: PASSWORD });
    for (let n = 0; n < 5; n++) await operator.login({ username: "ops", password: "typo " + n });
    expect((await operator.login({ username: "ops", password: PASSWORD })).status).toBe(429);
    expect(await browser(server, PROXY).login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 200 });
  });

  test("many addresses guessing together pause every unknown browser, not a known one", async () => {
    const { server } = await setUp();
    const operator = browser(server, "192.0.2.1");
    await operator.login({ username: "ops", password: PASSWORD });
    for (let n = 0; n < 20; n++) expect((await browser(server, `198.51.100.${n + 10}`).login({ username: "ops", password: "guess" })).status).toBe(n < 19 ? 401 : 429);
    const stranger = await browser(server, "203.0.113.99").call("auth/login", "POST", { username: "ops", password: PASSWORD });
    expect(stranger.status).toBe(429);
    expect(Number(stranger.headers.get("retry-after"))).toBeGreaterThan(890);
    expect(await operator.login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 200 });
    // The pause ends with its window.
    setSystemTime(new Date(Date.now() + 15 * 60_000 + 1000));
    expect(await browser(server, "203.0.113.99").login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 200 });
  });

  test("a password change ends the old device cookies and gives the browser a new one", async () => {
    const { server } = await setUp();
    const operator = browser(server, PROXY);
    await operator.login({ username: "ops", password: PASSWORD });
    const old = operator.jar.get("tgseek_device")!;
    await lockAddress(server);
    // Signed-in account changes count per session, so the locked address does not block them.
    expect(await operator.json("auth/password", "POST", { currentPassword: PASSWORD, newPassword: "a long second password" }))
      .toMatchObject({ status: 200 });
    expect(operator.jar.get("tgseek_device")).not.toBe(old);
    const stale = browser(server, PROXY);
    stale.jar.set("tgseek_device", old);
    expect((await stale.login({ username: "ops", password: "a long second password" })).status).toBe(429);
    await operator.json("auth/logout", "POST", {});
    expect(await operator.login({ username: "ops", password: "a long second password" })).toMatchObject({ status: 200 });
  });

  test("guesses sent together from many addresses still stop at the overall budget", async () => {
    const { server } = await setUp();
    // Every body waits on one gate, so all 30 guesses are past the lock check before any password is compared.
    const gate = Promise.withResolvers<void>();
    const guess = (n: number) => {
      const url = new URL("http://admin.test/api/auth/login");
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await gate.promise;
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ username: "ops", password: "guess" })));
          controller.close();
        },
      });
      return server.respond(new Request(url.href, { method: "POST", body, headers: { "content-type": "application/json" } }), url, `198.51.100.${n + 10}`);
    };
    // Count the passwords actually compared: that is what the budget bounds.
    const verify = Bun.password.verify;
    let compared = 0;
    Bun.password.verify = ((...args: Parameters<typeof verify>) => { compared += 1; return verify(...args); }) as typeof verify;
    disposers.push(() => { Bun.password.verify = verify; });
    const pending = Array.from({ length: 30 }, (_, n) => guess(n));
    await Bun.sleep(20);
    gate.resolve();
    const statuses = (await Promise.all(pending)).map((response) => response.status);
    expect(compared).toBe(20);
    // The twentieth failure starts the pause and is answered with it.
    expect(statuses.filter((status) => status === 401)).toHaveLength(19);
    expect(statuses.filter((status) => status === 429)).toHaveLength(11);
    expect((await browser(server, "203.0.113.99").login({ username: "ops", password: PASSWORD })).status).toBe(429);
  });

  test("a known browser's failures do not count towards the overall pause", async () => {
    const { server } = await setUp();
    const operator = browser(server, "192.0.2.1");
    await operator.login({ username: "ops", password: PASSWORD });
    for (let n = 0; n < 4; n++) expect((await operator.login({ username: "ops", password: "typo" })).status).toBe(401);
    for (let n = 0; n < 16; n++) await browser(server, `198.51.100.${n + 10}`).login({ username: "ops", password: "guess" });
    expect(await browser(server, "203.0.113.99").login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 200 });
  });

  test("the setup token is never held by the overall pause, so --reset-admin always lets the operator back in", async () => {
    const { server, token } = firstBoot();
    for (let n = 0; n < 25; n++) expect((await browser(server, `198.51.100.${n + 10}`).login({ token: "guess-" + n })).status).toBe(401);
    expect(await browser(server, "203.0.113.99").login({ token })).toMatchObject({ status: 200, body: { scope: "setup_only" } });
  });

  test("finishing the setup makes the browser known; the cookie stops counting after 30 days", async () => {
    const { server, token } = firstBoot();
    const operator = browser(server, PROXY);
    await operator.login({ token });
    expect(operator.jar.has("tgseek_device")).toBe(false);
    expect(await operator.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD })).toMatchObject({ status: 200 });
    expect(operator.jar.get("tgseek_device")).toMatch(/^[A-Za-z0-9_-]{43}\.\d+\.[A-Za-z0-9_-]{43}$/);
    await operator.json("auth/logout", "POST", {});
    await lockAddress(server);
    expect(await operator.login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 200 });
    await operator.json("auth/logout", "POST", {});

    // A cookie copied and kept past its 30 days is an unknown browser again, whatever its Max-Age said.
    const kept = operator.jar.get("tgseek_device")!;
    setSystemTime(new Date(Date.now() + 31 * 86_400_000));
    await lockAddress(server);
    const copy = browser(server, PROXY);
    copy.jar.set("tgseek_device", kept);
    expect((await copy.login({ username: "ops", password: PASSWORD })).status).toBe(429);
  });

  test("a setup-token sign-in sets no device cookie", async () => {
    const { server, token } = firstBoot();
    const response = await browser(server).call("auth/login", "POST", { token });
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().some((line) => line.startsWith("tgseek_device="))).toBe(false);
  });
});

describe("console host names (DU-86)", () => {
  test("only listed names, addresses and localhost reach the console; webhooks are not affected", async () => {
    const { repos, token } = firstBoot();
    const runtime = new RuntimeSettings(repos.settings);
    const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, { ...depsFor(repos), runtimeSettings: runtime }, {
      adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS,
    });
    // Nothing listed: any name.
    expect((await browser(server, IP, "rebound.example").json("auth/me")).status).not.toBe(421);

    runtime.update({ adminHosts: ["console.example.com"] });
    const refused = await browser(server, IP, "rebound.example").json("auth/me");
    expect(refused).toMatchObject({ status: 421, body: { code: "HOST_NOT_ALLOWED" } });
    // The liveness check answers any name, so a proxy probing with its upstream name keeps the console up.
    expect((await browser(server, IP, "tgseek:8787").json("healthz")).status).toBe(200);
    expect((await server.respond(new Request("http://rebound.example/"), new URL("http://rebound.example/"), IP)).status).toBe(421);
    for (const host of ["console.example.com", "CONSOLE.example.com.", "localhost", "127.0.0.1", "192.0.2.4:8787", "[::1]:8787"]) {
      expect((await browser(server, IP, host).json("auth/me")).status).not.toBe(421);
    }
    expect(await browser(server, IP, "console.example.com").login({ token })).toMatchObject({ status: 200 });
    // A channel webhook keeps its own route: it reaches the driver lookup (no such instance here), not the host check.
    const hook = await server.respond(new Request("http://rebound.example/webhooks/channel/nope", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
      new URL("http://rebound.example/webhooks/channel/nope"), IP);
    expect(hook.status).not.toBe(421);
  });

  test("the setting accepts plain host names only", () => {
    const repos = freshRepos({ owner: false });
    disposers.push(() => repos.db.close());
    const runtime = new RuntimeSettings(repos.settings);
    expect(runtime.update({ adminHosts: [" Console.Example.com "] }).adminHosts).toEqual(["console.example.com"]);
    for (const bad of ["console.example.com:8787", "https://console.example.com", "a..b", ".example", "example.", "a b"]) {
      expect(() => runtime.update({ adminHosts: [bad] })).toThrow();
    }
  });
});

describe("--reset-admin", () => {
  test("drops credentials, authenticator and sessions, and issues a new one-time token", async () => {
    const { server, token, repos } = firstBoot();
    const b = browser(server);
    await b.login({ token });
    const { secret } = (await b.json("auth/totp/init", "POST", {})).body as { secret: string };
    await b.json("auth/complete-setup", "POST", { username: "ops", password: PASSWORD, totpCode: totpCode(secret) });
    expect((await b.json("overview")).status).toBe(200);
    // Data outside the account is not part of a reset.
    const vault = new SecretsVault(repos.secrets, { key: TEST_KEY });
    vault.set({ name: "kept", kind: "bearer", value: "kept-secret-value", allowedConsumers: ["plugin:demo"] });
    repos.owners.add({ channelInstanceId: "main", platform: "fake", platformUserId: "1", displayName: "Owner", verifiedVia: "pairing_code" });

    const fresh = resetAdmin(repos);
    expect(fresh).toHaveLength(43);
    expect(fresh).not.toBe(token);
    expect(repos.adminAuth.get()).toMatchObject({
      username: "ops", mustSetup: true, passwordHash: null, totpSecretEnc: null, totpEnabled: false, recoveryCodeHashes: [],
      bootstrapTokenHash: hashBootstrapToken(fresh),
    });
    expect(vault.resolveForPlugin("kept", "demo").value).toBe("kept-secret-value");
    expect(repos.owners.list()).toHaveLength(1);

    // The running instance notices at once: the old admin session, password and first token are all dead.
    expect((await b.json("overview")).status).toBe(401);
    expect((await b.json("healthz")).body).toMatchObject({ setupRequired: true });
    const again = browser(server, "203.0.113.30");
    expect(await again.login({ username: "ops", password: PASSWORD })).toMatchObject({ status: 400, body: { code: "SETUP_TOKEN_REQUIRED" } });
    expect(await again.login({ token })).toMatchObject({ status: 401 });
    expect(await again.login({ token: fresh })).toMatchObject({ status: 200, body: { scope: "setup_only", setupRequired: true } });
    expect(await again.json("overview")).toEqual({ status: 403, body: { error: "ADMIN_SETUP_REQUIRED", code: "ADMIN_SETUP_REQUIRED" } });
    expect(await again.json("auth/complete-setup", "POST", { username: "ops", password: "a brand new password" })).toMatchObject({ status: 200, body: { scope: "admin", totpEnabled: false } });
    expect((await again.json("overview")).status).toBe(200);
  });

  test("the CLI path prints a reset banner once and works on a data directory that is not running", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tgseek-reset-"));
    disposers.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const config = { dataDir, dbPath: join(dataDir, DB_FILE_NAME), adminWeb: { bind: "0.0.0.0", port: 9001, trustProxyBind: true } };
    const first = openStorage(config);
    const printed: string[] = [];
    announceFirstBoot(first.repos, 9001, (text) => { printed.push(text); });
    first.repos.adminAuth.update({ mustSetup: false, bootstrapTokenHash: null, passwordHash: "$argon2id$placeholder", username: "ops" });
    first.repos.adminSessions.create({ nonce: "n".repeat(43), scope: "admin", csrf: "c", expiresAt: Date.now() + 60_000 });
    closeDatabase(first.db);

    const banner: string[] = [];
    runResetAdmin(config, (text) => { banner.push(text); });
    expect(banner).toHaveLength(1);
    expect(banner[0]).toContain("tgseek admin access was reset.");
    expect(banner[0]).toContain("container port 9001");
    const token = TOKEN_LINE.exec(banner[0]!)![1]!;
    expect(token).not.toBe(TOKEN_LINE.exec(printed[0]!)![1]);

    const after = openStorage(config);
    try {
      expect(after.repos.adminAuth.get()).toMatchObject({ username: "ops", mustSetup: true, passwordHash: null, bootstrapTokenHash: hashBootstrapToken(token) });
      expect(after.repos.adminSessions.get("n".repeat(43))?.revoked).toBe(true);
      // The next start does not print a second token over the one just issued.
      expect(announceFirstBoot(after.repos, 9001, (text) => { banner.push(text); })).toBe(false);
      expect(banner).toHaveLength(1);
    } finally {
      closeDatabase(after.db);
    }
    // On a data directory that never booted, the reset doubles as the first token.
    const emptyDir = join(dataDir, "never-started");
    const fresh: string[] = [];
    runResetAdmin({ ...config, dataDir: emptyDir, dbPath: join(emptyDir, DB_FILE_NAME) }, (text) => { fresh.push(text); });
    expect(fresh[0]).toMatch(TOKEN_LINE);
  });

  test("banner text names the token once and says how to recover", () => {
    const text = formatSetupBanner("T".repeat(43), 8787, "first-boot");
    expect(text.match(/ADMIN_AUTH_TOKEN: /g)).toHaveLength(1);
    expect(text).toContain("--reset-admin");
    expect(text.startsWith("\n") && text.endsWith("\n")).toBe(true);
  });
});

describe("--healthcheck", () => {
  test("probes the loopback address unless the console is bound to a specific one", () => {
    expect(healthcheckUrl({ bind: "0.0.0.0", port: 8787 })).toBe("http://127.0.0.1:8787/api/healthz");
    expect(healthcheckUrl({ bind: "::", port: 8787 })).toBe("http://127.0.0.1:8787/api/healthz");
    expect(healthcheckUrl({ bind: "localhost", port: 1 })).toBe("http://127.0.0.1:1/api/healthz");
    expect(healthcheckUrl({ bind: "10.0.0.5", port: 9000 })).toBe("http://10.0.0.5:9000/api/healthz");
    expect(healthcheckUrl({ bind: "::1", port: 9000 })).toBe("http://[::1]:9000/api/healthz");
  });

  test("passes only when the live console answers ok", async () => {
    const { repos } = firstBoot();
    const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, depsFor(repos), {
      adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS,
    });
    server.start();
    const url = healthcheckUrl({ bind: "127.0.0.1", port: server.port! });
    // No channel, no provider, setup not finished: the instance is still healthy.
    expect(await probeHealth(url)).toBe(true);
    await server.stop();
    expect(await probeHealth(url, 500)).toBe(false);

    const answer = (response: Response | Error) => (async () => { if (response instanceof Error) throw response; return response; }) as unknown as typeof fetch;
    expect(await probeHealth(url, 100, answer(Response.json({ ok: true })))).toBe(true);
    expect(await probeHealth(url, 100, answer(Response.json({ ok: false })))).toBe(false);
    expect(await probeHealth(url, 100, answer(Response.json({ ok: true }, { status: 503 })))).toBe(false);
    expect(await probeHealth(url, 100, answer(new Response("<html>")))).toBe(false);
    expect(await probeHealth(url, 100, answer(new Error("connection refused")))).toBe(false);
  });
});
