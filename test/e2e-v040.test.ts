import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_VERSION } from "../src/config";
import { compareVersions } from "../src/plugins/permissions";
import { totpCode } from "../src/web-admin/totp";

/**
 * v0.4.0 end to end: the real entrypoint as a child process on an empty data
 * directory, driven only over HTTP the way an operator and a chat platform
 * would drive it.
 *
 * zero-config boot → one-time token → setup with password + TOTP → sign-in with
 * the second factor → upload of the official OneBot v11 channel plugin (a real
 * bundle) with permission approval → vault secret → channel instance against
 * a mock OneBot implementation → owner pairing through a signed
 * `/webhooks/channel/<id>` event → mock OpenAI-compatible provider → an owner
 * turn answered in the chat → skills → playground → recent logs → SIGTERM.
 */

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const FIXTURE = join(import.meta.dir, "fixtures", "channel-onebot");
const BUNDLE_SHA256 = "3ba1e60670022da09333405c589f9fb5538fa0ceabde1cc7b89dcc85e83276be";
const PASSWORD = "E2e-test-passphrase-0042";
const SIGNATURE_SECRET = "onebot-e2e-signature-secret";
const BOT_QQ = 10001;
const OWNER_QQ = 20002;
const LLM_REPLY = "e2e-pong from the mock model";

const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

async function until<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

// ---- mock services ------------------------------------------------------------

interface OneBotCall { action: string; params: Record<string, unknown> }

/** A OneBot v11 implementation's HTTP API: records every action and answers like NapCat would. */
function mockOneBot() {
  const calls: OneBotCall[] = [];
  let nextMessageId = 500;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const action = new URL(req.url).pathname.replace(/^\/+/, "");
      const params = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      calls.push({ action, params });
      const ok = (data: unknown) => Response.json({ status: "ok", retcode: 0, data });
      switch (action) {
        case "get_login_info": return ok({ user_id: BOT_QQ, nickname: "tgseek-e2e" });
        case "get_group_list": return ok([]);
        case "send_private_msg":
        case "send_group_msg":
        case "send_msg": return ok({ message_id: nextMessageId++ });
        default: return ok(null);
      }
    },
  });
  cleanups.push(() => server.stop(true));
  /** Plain text of every message sent to `userId`. */
  const sentTo = (userId: number) => calls
    .filter((c) => c.action === "send_private_msg" && Number(c.params.user_id) === userId)
    .map((c) => (c.params.message as Array<{ type: string; data: { text?: string } }>).map((s) => s.data.text ?? "").join(""));
  return { url: `http://127.0.0.1:${server.port}`, calls, sentTo };
}

/** An OpenAI-compatible Chat Completions endpoint that always answers `LLM_REPLY`. */
function mockLlm() {
  const requests: Array<{ path: string; auth: string | null; body: { model?: string; messages?: Array<{ role: string; content: unknown }> } }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/models")) return Response.json({ data: [{ id: "mock-model" }] });
      requests.push({ path, auth: req.headers.get("authorization"), body: (await req.json()) as never });
      return Response.json({
        id: "chatcmpl-e2e",
        object: "chat.completion",
        model: "mock-model",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: LLM_REPLY } }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      });
    },
  });
  cleanups.push(() => server.stop(true));
  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, requests };
}

// ---- the tgseek process ---------------------------------------------------------

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port as number;
  await probe.stop(true);
  return port;
}

async function startTgseek() {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-e2e-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const port = await freePort();
  // Nothing of the host but what a process needs to run, plus the supported variables.
  const env: Record<string, string> = {};
  for (const name of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, { DATA_DIR: dataDir, ADMIN_WEB_BIND: "127.0.0.1", ADMIN_WEB_PORT: String(port), TZ: "UTC" });
  const child = Bun.spawn([process.execPath, "run", ENTRY], { env, stdout: "pipe", stderr: "pipe" });
  cleanups.push(() => child.kill("SIGKILL"));
  let stdout = "";
  const pump = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) stdout += decoder.decode(chunk, { stream: true });
  })();
  const base = `http://127.0.0.1:${port}`;
  await until("the Web Admin Console", async () => {
    if (child.exitCode !== null) throw new Error(`tgseek exited (${child.exitCode}):\n${stdout}`);
    return (await fetch(`${base}/api/healthz`, { signal: AbortSignal.timeout(1000) }).catch(() => null))?.ok || undefined;
  }, 30_000);
  await until("tgseek ready", () => stdout.includes('"msg":"tgseek ready"') || undefined, 10_000);
  return {
    base,
    output: () => stdout,
    async stop(): Promise<number> {
      child.kill("SIGTERM");
      const code = await child.exited;
      await pump.catch(() => undefined);
      return code;
    },
  };
}

/** A browser of the Web Admin Console: session cookie plus CSRF token. */
class Console {
  cookie = "";
  csrf = "";
  constructor(readonly base: string) {}

  async login(credentials: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${this.base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(credentials) });
    return { status: res.status, body: this.adopt(res, (await res.json()) as Record<string, unknown>) };
  }

  /** Takes the session a response hands out. */
  adopt<T extends Record<string, unknown>>(res: Response, body: T): T {
    const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => !c.endsWith("="));
    if (cookie) this.cookie = cookie;
    if (typeof body.csrfToken === "string") this.csrf = body.csrfToken;
    return body;
  }

  async call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any; res: Response }> {
    const headers: Record<string, string> = { cookie: this.cookie };
    if (method !== "GET") headers["x-csrf-token"] = this.csrf;
    let payload: FormData | string | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${this.base}${path}`, { method, headers, body: payload });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch { /* not JSON */ }
    return { status: res.status, body: parsed, res };
  }

  async ok(method: string, path: string, body?: unknown): Promise<any> {
    const { status, body: parsed } = await this.call(method, path, body);
    if (status >= 300) throw new Error(`${method} ${path} → ${status}: ${JSON.stringify(parsed)}`);
    return parsed;
  }
}

/** A OneBot implementation posting an event to tgseek, signed with the shared secret. */
async function postEvent(base: string, instanceId: string, event: Record<string, unknown>, secret = SIGNATURE_SECRET): Promise<number> {
  const raw = JSON.stringify({ time: Math.floor(Date.now() / 1000), self_id: BOT_QQ, ...event });
  const signature = createHmac("sha1", secret).update(raw).digest("hex");
  const res = await fetch(`${base}/webhooks/channel/${instanceId}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature": `sha1=${signature}`, "x-self-id": String(BOT_QQ) },
    body: raw,
  });
  return res.status;
}

let messageSeq = 1;
const privateMessage = (text: string) => ({
  post_type: "message", message_type: "private", sub_type: "friend", message_id: messageSeq++,
  user_id: OWNER_QQ, message: [{ type: "text", data: { text } }], raw_message: text,
  sender: { user_id: OWNER_QQ, nickname: "Owner" },
});

// ---- the walk-through ------------------------------------------------------------

describe("v0.4.0 end to end", () => {
  test("zero-config boot → 2FA setup → official channel plugin → owner pairing → model turn → skills, playground, logs → SIGTERM", async () => {
    const onebot = mockOneBot();
    const llm = mockLlm();
    const app = await startTgseek();
    const admin = new Console(app.base);

    // ---- zero configuration, forced setup ------------------------------------------
    expect(app.output()).toContain('"channels":0');
    expect(app.output()).toContain('"providers":0');
    expect(await (await fetch(`${app.base}/api/healthz`)).json()).toMatchObject({ ok: true, setupRequired: true });
    const token = /ADMIN_AUTH_TOKEN: (\S+)/.exec(app.output())?.[1];
    expect(token).toBeDefined();

    expect((await admin.login({ token: token! })).status).toBe(200);
    const gated = await admin.call("GET", "/api/channels");
    expect(gated.status).toBe(403);
    expect(gated.body).toMatchObject({ code: "ADMIN_SETUP_REQUIRED" });

    // ---- password + authenticator ---------------------------------------------------
    const { secret: totpSecret, otpauthUri } = await admin.ok("POST", "/api/auth/totp/init", { username: "operator" });
    expect(otpauthUri).toStartWith("otpauth://totp/tgseek:operator?");
    const setup = await admin.call("POST", "/api/auth/complete-setup", { username: "operator", password: PASSWORD, totpCode: totpCode(totpSecret) });
    expect(setup.status).toBe(200);
    admin.adopt(setup.res, setup.body);
    expect(setup.body).toMatchObject({ ok: true, username: "operator", totpEnabled: true });
    const recoveryCodes = setup.body.recoveryCodes as string[];
    expect(recoveryCodes.length).toBeGreaterThan(0);
    expect(await (await fetch(`${app.base}/api/healthz`)).json()).toMatchObject({ setupRequired: false });
    // The token is spent, and a password alone is not enough any more.
    expect((await new Console(app.base).login({ token: token! })).status).toBe(400);
    const noSecondFactor = await new Console(app.base).login({ username: "operator", password: PASSWORD });
    expect(noSecondFactor).toMatchObject({ status: 401, body: { code: "TOTP_REQUIRED" } });
    // The setup used this step's code already; a recovery code is the other second factor.
    const signedIn = new Console(app.base);
    expect((await signedIn.login({ username: "operator", password: PASSWORD, recoveryCode: recoveryCodes[0]! })).status).toBe(200);
    expect((await signedIn.ok("GET", "/api/auth/me"))).toMatchObject({ scope: "admin", totpEnabled: true, recoveryCodesLeft: recoveryCodes.length - 1 });

    // ---- the official OneBot v11 channel plugin, uploaded and approved ------------------
    const bundle = new Uint8Array(readFileSync(join(FIXTURE, "bundle.mjs")));
    expect(sha256(bundle)).toBe(BUNDLE_SHA256);
    const official = JSON.parse(readFileSync(join(FIXTURE, "plugin.json"), "utf8")) as { id: string; minCoreVersion: string };
    // Until the release commit sets package.json to 0.4.0 the core reports an older
    // version than the plugin asks for; only then is the requirement relaxed here.
    const manifest = compareVersions(APP_VERSION, official.minCoreVersion) < 0 ? { ...official, minCoreVersion: APP_VERSION.replace(/^v/, "") } : official;
    const upload = (fields: Record<string, string> = {}) => {
      const form = new FormData();
      form.set("manifest", JSON.stringify(manifest));
      form.set("bundle", new Blob([bundle], { type: "text/javascript" }), "bundle.mjs");
      form.set("bundleSha256", BUNDLE_SHA256);
      for (const [key, value] of Object.entries(fields)) form.set(key, value);
      return form;
    };
    const { preview } = await signedIn.ok("POST", "/api/plugins/upload?preview=1", upload());
    expect(preview).toMatchObject({ action: "install", id: "channel-onebot", risk: "elevated", requiresApproval: true, compatible: true, sha256: BUNDLE_SHA256 });
    expect(preview.permissions.channel).toEqual(["onebot"]);
    // Without the operator's approval nothing is installed.
    expect((await signedIn.call("POST", "/api/plugins/upload", upload())).status).toBe(409);
    const { plugin } = await signedIn.ok("POST", "/api/plugins/upload", upload({ approved: "true", permissionsHash: preview.permissionsHash }));
    expect(plugin).toMatchObject({ id: "channel-onebot", version: "1.0.0", enabled: false });
    expect(await signedIn.ok("POST", "/api/plugins/channel-onebot/enable")).toMatchObject({ plugin: { id: "channel-onebot", enabled: true } });
    const { drivers } = await signedIn.ok("GET", "/api/channels/drivers");
    expect(drivers.map((d: { platform: string }) => d.platform)).toContain("onebot");

    // ---- a channel instance with its credential in the vault ----------------------------
    await signedIn.ok("POST", "/api/secrets", { name: "onebot-sig", kind: "onebot_secret", value: SIGNATURE_SECRET, allowedConsumers: ["channel:qq-main"] });
    const created = await signedIn.ok("POST", "/api/channels", {
      id: "qq-main", platform: "onebot", name: "QQ (e2e)",
      config: { mode: "http", httpApiUrl: onebot.url, signatureSecret: "onebot-sig", selfId: String(BOT_QQ), segmentDelayMs: 0 },
      proxyMode: "direct",
    });
    expect(created.channel).toMatchObject({ id: "qq-main", pluginId: "channel-onebot", webhookPath: "/webhooks/channel/qq-main" });
    const started = await signedIn.ok("POST", "/api/channels/qq-main/start");
    expect(started.channel).toMatchObject({ id: "qq-main", running: true });
    expect(onebot.calls.map((c) => c.action)).toContain("get_login_info");

    // The ingress belongs to the driver: unsigned or wrongly signed events are refused.
    expect(await postEvent(app.base, "qq-main", privateMessage("hello?"), "not-the-secret")).toBe(401);
    expect(await postEvent(app.base, "nope", privateMessage("hello?"))).toBe(404);

    // ---- owner pairing from the chat --------------------------------------------------
    const { code } = await signedIn.ok("POST", "/api/owners/pairing-code");
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(await postEvent(app.base, "qq-main", privateMessage(`/pair ${code}`))).toBe(204);
    const owners = await until("the paired owner", async () => {
      const list = (await signedIn.ok("GET", "/api/owners")).owners as Array<{ channelInstanceId: string; platformUserId: string; verifiedVia: string }>;
      return list.length ? list : undefined;
    });
    expect(owners).toEqual([expect.objectContaining({ channelInstanceId: "qq-main", platform: "onebot", platformUserId: String(OWNER_QQ), verifiedVia: "pairing_code" })]);
    await until("the pairing notice", () => onebot.sentTo(OWNER_QQ).length > 0 || undefined);

    // ---- a model provider, and an owner turn answered in the chat ----------------------
    await signedIn.ok("POST", "/api/providers", { id: "mock", protocol: "openai", baseUrl: llm.baseUrl, apiKey: "sk-e2e-mock-key-0123456789" });
    await signedIn.ok("POST", "/api/providers/mock/models", { modelId: "mock-model" });
    await signedIn.ok("PUT", "/api/slots/chat", { providerId: "mock", modelId: "mock-model", temperature: 0.2, maxTokens: 512, timeoutMs: 30_000 });
    const before = onebot.sentTo(OWNER_QQ).length;
    expect(await postEvent(app.base, "qq-main", privateMessage("ping from the owner"))).toBe(204);
    const replies = await until("the model's reply in the chat", () => {
      const sent = onebot.sentTo(OWNER_QQ).slice(before);
      return sent.some((text) => text.includes(LLM_REPLY)) ? sent : undefined;
    }, 20_000);
    expect(replies.join("\n")).toContain(LLM_REPLY);
    const turn = llm.requests.find((r) => JSON.stringify(r.body.messages).includes("ping from the owner"));
    expect(turn).toMatchObject({ path: "/v1/chat/completions", auth: "Bearer sk-e2e-mock-key-0123456789", body: { model: "mock-model" } });

    // ---- skills ---------------------------------------------------------------------------
    const skill = await signedIn.ok("POST", "/api/skills", {
      content: "---\nname: E2E Checklist\ndescription: Walks through the end-to-end checklist.\n---\n1. Boot.\n2. Pair.\n3. Answer.",
      enabled: true,
    });
    expect(skill.skill).toMatchObject({ id: "e2e-checklist", enabled: true });
    const { skills } = await signedIn.ok("GET", "/api/skills");
    expect(skills.map((s: { id: string }) => s.id)).toContain("e2e-checklist");

    // ---- playground ---------------------------------------------------------------------
    const { result } = await signedIn.ok("POST", "/api/playground/run", { slot: "chat", message: "playground ping", skills: true });
    expect(result).toMatchObject({ text: LLM_REPLY, model: { providerId: "mock", modelId: "mock-model", protocol: "openai", slot: "chat" }, rounds: 1 });
    expect(result.systemPrompt).toContain("E2E Checklist");
    expect(result.usage).toMatchObject({ inputTokens: 12, outputTokens: 6 });

    // ---- recent logs, without secrets ------------------------------------------------------
    const { entries } = await signedIn.ok("GET", "/api/logs/recent?limit=500");
    const messages = (entries as Array<{ msg: string }>).map((e) => e.msg);
    expect(messages).toContain("tgseek ready");
    expect(messages).toContain("owner identity paired");
    expect(messages).toContain("channel instance created");
    const serialized = JSON.stringify(entries);
    for (const secret of [SIGNATURE_SECRET, "sk-e2e-mock-key-0123456789", PASSWORD, token!, totpSecret]) expect(serialized).not.toContain(secret);
    expect((await signedIn.ok("GET", "/api/logs/recent?level=warn&limit=50")).entries.every((e: { level: string }) => e.level === "warn" || e.level === "error")).toBe(true);

    // ---- clean shutdown ----------------------------------------------------------------
    const exit = await app.stop();
    // PID 1 behaviour: SIGTERM stops the channel and drains (Windows has no SIGTERM; the process is simply ended there).
    if (process.platform !== "win32") {
      expect(exit).toBe(0);
      expect(app.output()).toContain("shutdown complete");
    }
    for (const secret of [SIGNATURE_SECRET, "sk-e2e-mock-key-0123456789", PASSWORD, totpSecret]) expect(app.output()).not.toContain(secret);
  }, 90_000);
});
