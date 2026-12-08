import { expect, mock, test } from "bun:test";
import { runLiveAcceptance } from "../scripts/live-accept";

const env = {
  LIVE_TG_TOKEN: "12345:telegram-secret",
  LIVE_DISCORD_TOKEN: "discord-secret",
  LIVE_FEISHU_APP_ID: "feishu-app",
  LIVE_FEISHU_APP_SECRET: "feishu-secret",
  LIVE_FEISHU_DOMAIN: "lark",
  LIVE_SLACK_BOT_TOKEN: "slack-secret",
  LIVE_ONEBOT_URL: "http://onebot.test/bridge/",
  LIVE_ONEBOT_TOKEN: "onebot-secret",
  LIVE_WECOM_CORP_ID: "corp-id",
  LIVE_WECOM_CORP_SECRET: "wecom-app & secret",
  LIVE_TGSEEK_URL: "https://tgseek.test/",
  LIVE_TGSEEK_HEALTH: "1",
};
const botEnv = { LIVE_WECOM_BOT_ID: "bot-id", LIVE_WECOM_BOT_SECRET: "wecom-bot-secret" };
const urls = {
  telegram: "https://api.telegram.org/bot12345:telegram-secret/getMe",
  discord: "https://discord.com/api/v10/users/@me",
  lark: "https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal",
  feishu: "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
  slack: "https://slack.com/api/auth.test",
  onebot: "http://onebot.test/bridge/get_login_info",
  wecom: "https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=corp-id&corpsecret=wecom-app+%26+secret",
  healthz: "https://tgseek.test/api/healthz",
};

function httpMock(responses: Record<string, Response>) {
  return mock(async (url: string, _init: RequestInit) => {
    const response = responses[url];
    if (!response) throw new Error("Unexpected URL");
    return response;
  });
}

function wsMock(errcode?: number, errmsg?: string) {
  const instances: MockSocket[] = [];
  class MockSocket extends EventTarget {
    sent: { cmd: string; headers: { req_id: string }; body: { bot_id: string; secret: string } }[] = [];
    close = mock(() => this.dispatchEvent(new Event("close")));

    constructor(readonly url: string) {
      super();
      instances.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }

    send(data: string) {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      this.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ headers: { req_id: "unrelated" }, errcode: 0 }),
      }));
      if (errcode !== undefined) {
        this.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({ headers: frame.headers, errcode, errmsg }),
        }));
      }
    }
  }
  return { wsImpl: MockSocket, instances };
}

test("empty credentials skip every check without opening a connection", async () => {
  const fetchImpl = httpMock({});
  const { wsImpl, instances } = wsMock();
  const { results, failed } = await runLiveAcceptance({}, { fetchImpl, wsImpl });

  expect(failed).toBe(0);
  expect(results).toHaveLength(7);
  for (const row of results) expect(row).toMatchObject({ status: "skip", latencyMs: null });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(instances).toHaveLength(0);
});

test("every platform passes and sends the expected authentication request", async () => {
  const fetchImpl = httpMock({
    [urls.telegram]: Response.json({ ok: true, result: { username: "tg_bot" } }),
    [urls.discord]: Response.json({ username: "discord_bot" }),
    [urls.lark]: Response.json({ code: 0, tenant_access_token: "issued-lark-token" }),
    [urls.slack]: Response.json({ ok: true, team: "My Team", user: "slack_bot" }),
    [urls.onebot]: Response.json({ retcode: 0, data: { nickname: "QQ bot", user_id: 123 } }),
    [urls.wecom]: Response.json({ errcode: 0, access_token: "issued-wecom-token" }),
    [urls.healthz]: Response.json({ ok: true }),
  });
  const { wsImpl, instances } = wsMock(0);
  const { results, failed } = await runLiveAcceptance({ ...env, ...botEnv }, { fetchImpl, wsImpl });

  expect(failed).toBe(0);
  expect(results.map(({ detail }) => detail)).toEqual([
    "@tg_bot", "discord_bot", "Tenant access token issued", "My Team / slack_bot",
    "QQ bot / 123", "App authenticated", "AI Bot subscribed", "Healthy",
  ]);
  for (const row of results) expect(row).toMatchObject({ status: "pass", latencyMs: expect.any(Number) });
  expect(fetchImpl.mock.calls.map(([url, init]) => [url, init.method, new Headers(init.headers).get("Authorization")])).toEqual([
    [urls.telegram, "GET", null],
    [urls.discord, "GET", `Bot ${env.LIVE_DISCORD_TOKEN}`],
    [urls.lark, "POST", null],
    [urls.slack, "POST", `Bearer ${env.LIVE_SLACK_BOT_TOKEN}`],
    [urls.onebot, "POST", `Bearer ${env.LIVE_ONEBOT_TOKEN}`],
    [urls.wecom, "GET", null],
    [urls.healthz, "GET", null],
  ]);
  expect(fetchImpl.mock.calls.every(([, init]) => init.redirect === "error")).toBe(true);
  const larkRequest = fetchImpl.mock.calls.find(([url]) => url === urls.lark)![1];
  expect(new Headers(larkRequest.headers).get("Content-Type")).toBe("application/json");
  expect(JSON.parse(larkRequest.body as string)).toEqual({ app_id: "feishu-app", app_secret: "feishu-secret" });
  expect(instances).toHaveLength(1);
  expect(instances[0]?.url).toBe("wss://openws.work.weixin.qq.com");
  expect(instances[0]?.sent).toEqual([{
    cmd: "aibot_subscribe",
    headers: { req_id: expect.stringMatching(/^aibot_subscribe_.+/) },
    body: { bot_id: botEnv.LIVE_WECOM_BOT_ID, secret: botEnv.LIVE_WECOM_BOT_SECRET },
  }]);
  expect(instances[0]?.close).toHaveBeenCalledTimes(1);
});

test("HTTP, API and WebSocket rejections fail without logging response payloads or credentials", async () => {
  const fetchImpl = httpMock({
    [urls.telegram]: Response.json({ ok: false, description: env.LIVE_TG_TOKEN }),
    [urls.discord]: Response.json({ message: env.LIVE_DISCORD_TOKEN }, { status: 401 }),
    [urls.lark]: Response.json({ code: 3, msg: env.LIVE_FEISHU_APP_SECRET }),
    [urls.slack]: Response.json({ ok: false, error: env.LIVE_SLACK_BOT_TOKEN }),
    [urls.onebot]: Response.json({ retcode: 100, status: "failed", message: env.LIVE_ONEBOT_TOKEN }),
    [urls.wecom]: Response.json({ errcode: 40001, errmsg: env.LIVE_WECOM_CORP_SECRET }),
    [urls.healthz]: Response.json({ ok: false, message: env.LIVE_TG_TOKEN }),
  });
  const { wsImpl, instances } = wsMock(40001, botEnv.LIVE_WECOM_BOT_SECRET);
  const { results, failed } = await runLiveAcceptance({ ...env, ...botEnv }, { fetchImpl, wsImpl });

  expect(failed).toBe(8);
  expect(results.map(({ status, detail }) => [status, detail])).toEqual([
    ["fail", "getMe rejected"], ["fail", "HTTP 401"], ["fail", "Tenant access token unavailable"],
    ["fail", "auth.test rejected"], ["fail", "get_login_info rejected"],
    ["fail", "App authentication rejected"], ["fail", "AI Bot subscription rejected"],
    ["fail", "Unhealthy response"],
  ]);
  expect(instances[0]?.close).toHaveBeenCalledTimes(1);
});

test("credentials echoed as names are redacted, and thrown transport errors are suppressed", async () => {
  const fetchImpl = mock(async (url: string) => {
    if (url === urls.telegram) throw new Error(`Connection to ${url} failed`);
    if (url === urls.discord) return Response.json({ username: `${env.LIVE_TG_TOKEN}\n| ${env.LIVE_DISCORD_TOKEN}` });
    return Response.json({ ok: true, team: "wecom-app+%26+secret" });
  });
  const { results } = await runLiveAcceptance({
    LIVE_TG_TOKEN: env.LIVE_TG_TOKEN,
    LIVE_DISCORD_TOKEN: env.LIVE_DISCORD_TOKEN,
    LIVE_SLACK_BOT_TOKEN: env.LIVE_SLACK_BOT_TOKEN,
    LIVE_WECOM_CORP_SECRET: env.LIVE_WECOM_CORP_SECRET,
  }, { fetchImpl });

  expect(results.filter(({ status }) => status !== "skip").map(({ detail }) => detail)).toEqual([
    "Request failed", "[redacted]  [redacted]", "[redacted]",
  ]);
});

test("default Feishu domain and tokenless OneBot work, and health needs explicit opt-in", async () => {
  const fetchImpl = httpMock({
    [urls.feishu]: Response.json({ code: 0, tenant_access_token: "issued-feishu-token" }),
    [urls.onebot]: Response.json({ status: "ok", data: { nickname: "QQ bot", user_id: "456" } }),
  });
  const { results, failed } = await runLiveAcceptance({
    LIVE_FEISHU_APP_ID: env.LIVE_FEISHU_APP_ID, LIVE_FEISHU_APP_SECRET: env.LIVE_FEISHU_APP_SECRET,
    LIVE_ONEBOT_URL: env.LIVE_ONEBOT_URL, LIVE_TGSEEK_URL: env.LIVE_TGSEEK_URL,
    LIVE_WECOM_BOT_ID: botEnv.LIVE_WECOM_BOT_ID,
  }, { fetchImpl });

  expect(failed).toBe(0);
  expect(results.filter(({ status }) => status === "pass").map(({ detail }) => detail)).toEqual([
    "Tenant access token issued", "QQ bot / 456",
  ]);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  const oneBotRequest = fetchImpl.mock.calls.find(([url]) => url === urls.onebot)![1];
  expect(new Headers(oneBotRequest.headers).has("Authorization")).toBe(false);
});

test("Feishu rejects a successful code with no token and Discord requires HTTP 200", async () => {
  const fetchImpl = httpMock({
    [urls.lark]: Response.json({ code: 0, tenant_access_token: " " }),
    [urls.discord]: Response.json({ username: "discord_bot" }, { status: 201 }),
  });
  const { results, failed } = await runLiveAcceptance({
    LIVE_DISCORD_TOKEN: env.LIVE_DISCORD_TOKEN, LIVE_FEISHU_APP_ID: env.LIVE_FEISHU_APP_ID,
    LIVE_FEISHU_APP_SECRET: env.LIVE_FEISHU_APP_SECRET, LIVE_FEISHU_DOMAIN: "lark",
  }, { fetchImpl });

  expect(failed).toBe(2);
  expect(results.filter(({ status }) => status === "fail").map(({ detail }) => detail)).toEqual([
    "HTTP 201", "Tenant access token unavailable",
  ]);
});

test("a common timeout bounds stalled HTTP requests, response bodies and AI Bot subscription", async () => {
  const fetchImpl = mock((url: string, _init: RequestInit) => url === urls.healthz
    ? Promise.resolve(new Response(new ReadableStream()))
    : new Promise<Response>(() => {}));
  const { wsImpl, instances } = wsMock();
  const { results, failed } = await runLiveAcceptance({
    ...botEnv, LIVE_TG_TOKEN: env.LIVE_TG_TOKEN, LIVE_TGSEEK_URL: env.LIVE_TGSEEK_URL, LIVE_TGSEEK_HEALTH: "1",
  }, { fetchImpl, wsImpl, timeoutMs: 10 });

  expect(failed).toBe(3);
  expect(results.filter(({ status }) => status === "fail").map(({ detail }) => detail)).toEqual([
    "Timed out after 10 ms", "Timed out after 10 ms", "Timed out after 10 ms",
  ]);
  expect(fetchImpl.mock.calls.every(([, { signal }]) => signal?.aborted)).toBe(true);
  expect(instances[0]?.close).toHaveBeenCalledTimes(1);
});
