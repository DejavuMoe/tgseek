type Env = Readonly<Record<string, string | undefined>>;
type Socket = Pick<WebSocket, "addEventListener" | "send" | "close">;
type Deps = {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  wsImpl?: new (url: string) => Socket;
  timeoutMs?: number;
};
type Check = (signal: AbortSignal) => Promise<string>;
type Result = {
  platform: string;
  status: "pass" | "fail" | "skip";
  detail: string;
  latencyMs: number | null;
};

class CheckError extends Error {}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function nameOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function endpoint(base: string, path: string): string {
  const url = new URL(base);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CheckError("URL must use HTTP or HTTPS");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path}`;
  return url.href;
}

async function subscribe(WS: NonNullable<Deps["wsImpl"]>, botId: string, secret: string, signal: AbortSignal) {
  const socket = new WS("wss://openws.work.weixin.qq.com");
  const cmd = "aibot_subscribe";
  const reqId = `${cmd}_${crypto.randomUUID()}`;
  try {
    return await new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      socket.addEventListener("open", () => {
        try {
          socket.send(JSON.stringify({ cmd, headers: { req_id: reqId }, body: { bot_id: botId, secret } }));
        } catch {
          reject(new CheckError("WebSocket send failed"));
        }
      }, { once: true, signal });
      socket.addEventListener("message", ({ data }) => {
        if (typeof data !== "string") return;
        try {
          const reply = objectOf(JSON.parse(data));
          if (objectOf(reply.headers).req_id !== reqId) return;
          if (reply.errcode === 0) resolve("AI Bot subscribed");
          else reject(new CheckError("AI Bot subscription rejected"));
        } catch {
          reject(new CheckError("Invalid WebSocket JSON"));
        }
      }, { signal });
      socket.addEventListener("error", () => reject(new CheckError("WebSocket connection failed")), { signal });
      socket.addEventListener("close", () => reject(new CheckError("WebSocket closed before subscription")), { signal });
    });
  } finally {
    socket.close();
  }
}

export async function runLiveAcceptance(env: Env, deps: Deps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const WS = deps.wsImpl ?? WebSocket;
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const {
    LIVE_TG_TOKEN: telegram, LIVE_DISCORD_TOKEN: discord,
    LIVE_FEISHU_APP_ID: appId, LIVE_FEISHU_APP_SECRET: appSecret, LIVE_FEISHU_DOMAIN: domain,
    LIVE_SLACK_BOT_TOKEN: slack, LIVE_ONEBOT_URL: oneBot, LIVE_ONEBOT_TOKEN: oneBotToken,
    LIVE_WECOM_CORP_ID: corpId, LIVE_WECOM_CORP_SECRET: corpSecret,
    LIVE_WECOM_BOT_ID: botId, LIVE_WECOM_BOT_SECRET: botSecret,
    LIVE_TGSEEK_URL: tgseek, LIVE_TGSEEK_HEALTH: health,
  } = env;
  const secrets = [telegram, discord, appSecret, slack, oneBotToken, corpSecret, botSecret]
    .filter((secret): secret is string => Boolean(secret))
    .flatMap((secret) => [secret, new URLSearchParams({ secret }).toString().slice("secret=".length)])
    .sort((a, b) => b.length - a.length);

  function safeDetail(detail: string): string {
    for (const secret of secrets) detail = detail.replaceAll(secret, "[redacted]");
    return detail.replace(/[\p{Cc}\p{Cf}|]+/gu, " ");
  }

  async function request(signal: AbortSignal, url: string, init?: RequestInit, status?: number) {
    const response = await fetchImpl(url, { method: "GET", ...init, signal, redirect: "error" });
    if (!response.ok || (status !== undefined && response.status !== status)) {
      throw new CheckError(`HTTP ${response.status}`);
    }
    try {
      return objectOf(await response.json());
    } catch {
      throw new CheckError("Invalid response JSON");
    }
  }

  async function run(platform: string, check?: Check): Promise<Result> {
    if (!check) return { platform, status: "skip", detail: "Not configured", latencyMs: null };

    const started = performance.now();
    const controller = new AbortController();
    const timeout = new CheckError(`Timed out after ${timeoutMs} ms`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(timeout);
          controller.abort(timeout);
        }, timeoutMs);
      });
      const detail = await Promise.race([check(controller.signal), deadline]);
      return { platform, status: "pass", detail: safeDetail(detail), latencyMs: Math.round(performance.now() - started) };
    } catch (error) {
      const detail = error instanceof CheckError ? error.message : "Request failed";
      return { platform, status: "fail", detail: safeDetail(detail), latencyMs: Math.round(performance.now() - started) };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  const wecomApp: Check | undefined = corpId && corpSecret ? async (signal) => {
    const query = new URLSearchParams({ corpid: corpId, corpsecret: corpSecret });
    const reply = await request(signal, `https://qyapi.weixin.qq.com/cgi-bin/gettoken?${query}`);
    if (reply.errcode !== 0) throw new CheckError("App authentication rejected");
    return "App authenticated";
  } : undefined;
  const wecomBot: Check | undefined = botId && botSecret
    ? (signal) => subscribe(WS, botId, botSecret, signal) : undefined;

  const results = await Promise.all([
    run("Telegram", telegram ? async (signal) => {
      const token = encodeURIComponent(telegram).replaceAll("%3A", ":");
      const reply = await request(signal, `https://api.telegram.org/bot${token}/getMe`);
      if (reply.ok !== true) throw new CheckError("getMe rejected");
      const username = nameOf(objectOf(reply.result).username);
      return username ? `@${username}` : "Authenticated";
    } : undefined),
    run("Discord", discord ? async (signal) => {
      const reply = await request(signal, "https://discord.com/api/v10/users/@me", {
        headers: { Authorization: `Bot ${discord}` },
      }, 200);
      return nameOf(reply.username) || "Authenticated";
    } : undefined),
    run("Feishu / Lark", appId && appSecret ? async (signal) => {
      if (domain && domain !== "feishu" && domain !== "lark") {
        throw new CheckError("LIVE_FEISHU_DOMAIN must be feishu or lark");
      }
      const host = domain === "lark" ? "open.larksuite.com" : "open.feishu.cn";
      const reply = await request(signal, `https://${host}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      });
      if (reply.code !== 0 || !nameOf(reply.tenant_access_token)) {
        throw new CheckError("Tenant access token unavailable");
      }
      return "Tenant access token issued";
    } : undefined),
    run("Slack", slack ? async (signal) => {
      const reply = await request(signal, "https://slack.com/api/auth.test", {
        method: "POST",
        headers: { Authorization: `Bearer ${slack}` },
      });
      if (reply.ok !== true) throw new CheckError("auth.test rejected");
      return [nameOf(reply.team), nameOf(reply.user)].filter(Boolean).join(" / ") || "Authenticated";
    } : undefined),
    run("OneBot v11", oneBot ? async (signal) => {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (oneBotToken) headers.set("Authorization", `Bearer ${oneBotToken}`);
      const reply = await request(signal, endpoint(oneBot, "get_login_info"), { method: "POST", headers, body: "{}" });
      if (reply.retcode !== 0 && reply.status !== "ok") throw new CheckError("get_login_info rejected");
      const { nickname, user_id } = objectOf(reply.data);
      const id = typeof user_id === "number" ? String(user_id) : nameOf(user_id);
      return [nameOf(nickname), id].filter(Boolean).join(" / ") || "Authenticated";
    } : undefined),
    run("WeCom", wecomApp ?? wecomBot),
    ...(wecomApp && wecomBot ? [run("WeCom (AI Bot)", wecomBot)] : []),
    run("tgseek healthz", tgseek && health === "1" ? async (signal) => {
      const reply = await request(signal, endpoint(tgseek, "api/healthz"));
      if (reply.ok !== true) throw new CheckError("Unhealthy response");
      return "Healthy";
    } : undefined),
  ]);
  return { results, failed: results.filter(({ status }) => status === "fail").length };
}

async function main() {
  const { results, failed } = await runLiveAcceptance(process.env);
  console.log("Platform | Status | Detail | Latency");
  for (const row of results) {
    const elapsed = row.latencyMs === null ? "-" : `${row.latencyMs} ms`;
    console.log(`${row.platform} | ${row.status.toUpperCase()} | ${row.detail} | ${elapsed}`);
  }
  process.exitCode = failed ? 1 : 0;
}

if (import.meta.main) await main();
