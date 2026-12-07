import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TelegramActionPort, type BotIdentity } from "./bot/action-port";
import { registerCallbackHandlers } from "./bot/handlers/callback";
import { createChatHandler } from "./bot/handlers/chat";
import { registerMemberHandlers } from "./bot/handlers/member";
import { ALLOWED_UPDATES, createBot } from "./bot/instance";
import { AdminCache, AuthService, dmGate } from "./bot/middlewares/auth";
import { recorder } from "./bot/middlewares/recorder";
import { StickerService } from "./bot/stickers";
import { VerificationService } from "./bot/verification";
import { VerifyPool } from "./bot/verify-pool";
import { APP_REVISION, APP_VERSION, ConfigError, loadConfig, seedDefaults } from "./config";
import { closeDatabase, openDatabase } from "./db/client";
import { migrate } from "./db/migrations";
import { createRepos } from "./db/repo";
import { DigestService } from "./features/digest";
import { FallbackManager } from "./llm/fallback";
import { LlmRegistry } from "./llm/registry";
import { log, registerSecret, setLogLevel } from "./logger";
import { HIDDEN, PrivacyGuard } from "./privacy";
import { JobRunner } from "./scheduler/job-runner";
import { JobScheduler } from "./scheduler/jobs";
import { HEARTBEAT_FILE, HEARTBEAT_MS, Runner } from "./scheduler/runner";
import { createToolExecutor } from "./tools";
import type { ToolServices } from "./tools/types";
import { TaskTracker } from "./util/tasks";
import { WebFetcher } from "./web/fetch";
import { SocksBridge } from "./web/socks";

const INFLIGHT_GRACE_MS = 10_000;

/** `tgseek --healthcheck`: exit 0 while the heartbeat file is fresh (distroless has no shell). */
function healthcheck(): never {
  const dataDir = process.env.DATA_DIR || "/data";
  try {
    const last = Number(readFileSync(join(dataDir, HEARTBEAT_FILE), "utf8"));
    process.exit(Date.now() - last < HEARTBEAT_MS * 3 ? 0 : 1);
  } catch {
    process.exit(1);
  }
}

/**
 * Startup self-check of the web proxy: Cloudflare's trace shows the egress IP
 * and whether it is WARP. The body went through the privacy guard, so a hidden
 * `ip=` means the proxy leaves from the server's own address.
 */
async function checkWebProxy(web: WebFetcher): Promise<void> {
  try {
    const doc = await web.fetchDocument("https://www.cloudflare.com/cdn-cgi/trace", undefined, { byOwner: true });
    const field = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(doc.body)?.[1]?.trim();
    if (field("ip") === HIDDEN) log.warn("web proxy exits from the server's own IP address; it does not hide the server");
    else log.info("web proxy ready", { warp: field("warp") ?? "unknown", colo: field("colo") });
  } catch (err) {
    log.warn("web proxy self-check failed; web fetches will fail until the proxy is reachable", { err });
  }
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  if (process.argv.includes("--healthcheck")) healthcheck();
  if (process.argv.includes("--version")) {
    console.log(APP_REVISION ? `${APP_VERSION} (${APP_REVISION})` : APP_VERSION);
    return;
  }

  const config = loadConfig();
  setLogLevel(config.logLevel);
  registerSecret(config.botToken);
  registerSecret(config.seed.apiKey);
  const proxy = config.web.proxy;
  if (proxy?.kind === "socks") registerSecret(proxy.socks.password);
  if (proxy?.kind === "http") registerSecret(new URL(proxy.url).password);
  log.info("tgseek starting", { version: APP_VERSION, revision: APP_REVISION || undefined, dataDir: config.dataDir, timeZone: config.timeZone });

  // ---- storage --------------------------------------------------------------
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDatabase(config.dbPath);
  const schema = migrate(db);
  const repos = createRepos(db);
  seedDefaults(repos, config, log);
  log.info("database ready", {
    path: config.dbPath,
    schemaFrom: schema.from,
    schemaTo: schema.to,
    providers: repos.providers.list().map((p) => `${p.id}(${p.protocol}${p.enabled ? "" : ", disabled"})`),
    slots: repos.providers.listSlots().map((s) => `${s.slot}=${s.providerId}/${s.modelId}`),
    pendingVerifications: repos.verifications.count(),
  });

  // ---- telegram -------------------------------------------------------------
  const bot = createBot(config.botToken, config.telegramApiRoot);
  await bot.init(); // getMe: fails fast on a bad token
  const identity: BotIdentity = {
    id: bot.botInfo.id,
    name: bot.botInfo.first_name,
    username: bot.botInfo.username ?? "",
  };
  if (!bot.botInfo.can_read_all_group_messages) {
    log.warn("Group Privacy is enabled in BotFather: the bot will only see commands and mentions in groups");
  }

  // ---- privacy and outbound web access (§6.5) -------------------------------------
  const privacy = new PrivacyGuard({ ownerId: config.ownerId, log: log.child({ mod: "privacy" }), detectPublicIp: config.privacy.detectPublicIp });
  for (const value of config.privacy.sensitiveValues) {
    if (!privacy.add(value)) log.warn("ignored a SENSITIVE_VALUES entry (shorter than 4 characters or repeated)", { length: value.length });
  }
  const privacyReady = privacy.start();
  let bridge: SocksBridge | null = null;
  if (proxy?.kind === "socks") {
    bridge = new SocksBridge({ socks: proxy.socks, log: log.child({ mod: "proxy" }) });
    await bridge.start();
  }
  const web = new WebFetcher({
    proxy: bridge ? bridge.fetchProxy : proxy?.kind === "http" ? { url: proxy.url, respectNoProxy: false } : undefined,
    remoteDns: proxy?.kind === "socks" && proxy.socks.remoteDns,
    directAccess: config.web.directAccess,
    redact: (text) => privacy.hideServerDetails(text),
    explainProxyError: bridge ? (url) => bridge?.explain(url) : undefined,
  });
  log.info("web access", {
    proxy: proxy ? (proxy.kind === "socks" ? `${proxy.socks.remoteDns ? "socks5h" : "socks5"}://${proxy.socks.host}:${proxy.socks.port}` : new URL(proxy.url).host) : "none",
    directAccess: proxy ? undefined : config.web.directAccess,
  });

  // ---- services -------------------------------------------------------------
  const port = new TelegramActionPort(bot.api, repos, log.child({ mod: "port" }), () => identity, privacy);
  const llm = new LlmRegistry(repos, log.child({ mod: "llm" }));
  const fallback = new FallbackManager({
    repos,
    llm,
    preferredProviderId: config.seed.providerId,
    log: log.child({ mod: "fallback" }),
    notifyOwner: async (html) => {
      await port.sendHtml(config.ownerId, html, { record: false });
    },
  });
  llm.onFallback = (e) => fallback.reportFallbackUsed(e);
  const admins = new AdminCache(port, log.child({ mod: "admins" }));
  const auth = new AuthService(repos, admins, config.ownerId);
  const pool = new VerifyPool(
    llm,
    () => repos.settings.get("guard_session_uuid") ?? "guard",
    log.child({ mod: "verify-pool" }),
  );
  const verification = new VerificationService(repos, port, pool, log.child({ mod: "verify" }));
  const stickers = new StickerService(repos, port, log.child({ mod: "stickers" }));
  const executor = createToolExecutor(log.child({ mod: "tools" }));
  const tasks = new TaskTracker();
  const shutdown = new AbortController();
  const digest = new DigestService(repos, llm, config.timeZone, log.child({ mod: "digest" }), () => identity.id);
  const scheduler = new JobScheduler({
    repos,
    // Resolved lazily: the runner needs `services`, which needs the scheduler.
    runner: { run: (job, opts) => jobRunner.run(job, opts) },
    port,
    tasks,
    timeZone: config.timeZone,
    ownerId: config.ownerId,
    shutdown: shutdown.signal,
    log: log.child({ mod: "jobs" }),
  });
  const services: ToolServices = {
    runtimeInfo: { startedAt, isPolling: () => bot.isRunning() },
    repos,
    port,
    llm,
    fallback,
    admins,
    verification,
    stickers,
    auth,
    jobs: scheduler,
    digest,
    web,
    privacy,
    tools: executor,
    ownerId: config.ownerId,
    timeZone: config.timeZone,
  };
  const jobRunner = new JobRunner({
    repos,
    port,
    llm,
    auth,
    executor,
    services,
    digest,
    web,
    stickers,
    timeZone: config.timeZone,
    ownerId: config.ownerId,
    log: log.child({ mod: "job-runner" }),
  });

  // ---- pipeline: gate → record → handlers -------------------------------------
  bot.use(dmGate(auth, log.child({ mod: "gate" })));
  bot.use(recorder(repos, log.child({ mod: "recorder" })));
  registerMemberHandlers(bot, {
    repos,
    port,
    admins,
    verification,
    tasks,
    ownerId: config.ownerId,
    log: log.child({ mod: "member" }),
  });
  registerCallbackHandlers(bot, { verification, port, log: log.child({ mod: "callback" }) });
  bot.on("message", createChatHandler({
    config,
    repos,
    port,
    llm,
    auth,
    executor,
    services,
    tasks,
    shutdown: shutdown.signal,
    log: log.child({ mod: "chat" }),
    runtime: () => ({ version: APP_VERSION, model: llm.describeSlot("chat") }),
  }));
  bot.catch((err) => log.error("unhandled update error", { updateId: err.ctx.update.update_id, err: err.error }));

  const runner = new Runner({
    repos,
    verification,
    pool,
    dataDir: config.dataDir,
    isHealthy: () => bot.isRunning(),
    timeZone: config.timeZone,
    log: log.child({ mod: "runner" }),
  });

  // ---- lifecycle (PID 1 in distroless: handle signals ourselves) ------------
  let stopping = false;
  const stop = async (signal: string, exitCode = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    const started = performance.now();
    log.info("shutdown requested", { signal, inflight: tasks.size });
    runner.stop();
    scheduler.stop();
    fallback.stop();
    privacy.stop();
    pool.stop();
    const polling = bot.isRunning() ? bot.stop().catch((err) => log.warn("bot.stop failed", { err })) : Promise.resolve();
    const drained = await tasks.drain(INFLIGHT_GRACE_MS);
    if (!drained) {
      log.warn("in-flight work did not finish in time; aborting it", { remaining: tasks.size });
      shutdown.abort(new Error("shutdown"));
    }
    await Promise.race([polling, Bun.sleep(3_000)]);
    await bridge?.stop();
    try {
      closeDatabase(db);
    } catch (err) {
      log.error("closing database failed", { err });
    }
    log.info("shutdown complete", { ms: Math.round(performance.now() - started) });
    process.exit(exitCode);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("unhandledRejection", (reason) => log.error("unhandled promise rejection", { err: reason }));

  scheduler.start();
  fallback.start(); // first discovery shortly after start, then daily
  if (proxy) void privacyReady.then(() => checkWebProxy(web));
  tasks.spawn(() => stickers.syncAll()); // best-effort; failures are logged per pack
  try {
    await bot.start({
      allowed_updates: ALLOWED_UPDATES,
      onStart: (info) => {
        runner.start();
        log.info("polling started", { bot: `@${info.username}`, botId: info.id, owner: config.ownerId });
      },
    });
  } catch (err) {
    log.error("polling stopped with an error", { err });
    await stop("polling-error", 1);
  }
}

main().catch((err) => {
  if (err instanceof ConfigError) log.error(err.message);
  else log.error("fatal startup error", { err });
  process.exit(1);
});
