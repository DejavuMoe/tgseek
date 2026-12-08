import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TelegramActionPort, type BotIdentity } from "./bot/action-port";
import { createBot } from "./bot/instance";
import { AdminCache, AuthService } from "./bot/middlewares/auth";
import { StickerService } from "./bot/stickers";
import { VerificationService } from "./bot/verification";
import { VerifyPool } from "./bot/verify-pool";
import { ChannelRegistry } from "./channels/registry";
import { ReadOnlyHttpClient } from "./connectors";
import { APP_REVISION, APP_VERSION, ConfigError, loadConfig, seedDefaults } from "./config";
import { closeDatabase, openDatabase } from "./db/client";
import { migrate } from "./db/migrations";
import { createRepos } from "./db/repo";
import { DigestService } from "./features/digest";
import { ActionTokenStore } from "./format/action-tokens";
import { createKernel } from "./kernel";
import { FallbackManager } from "./llm/fallback";
import { LlmRegistry } from "./llm/registry";
import { log, registerSecret, setLogLevel } from "./logger";
import { DeclarativeStore } from "./declarative/store";
import { MarketplaceService } from "./declarative/marketplace";
import { PlaybookRegistry, PlaybookRunner, type PlaybookRunnerDeps } from "./playbooks";
import { ConsolidationCoordinator } from "./memory/consolidator";
import { createPluginManager, initialPluginSettings } from "./plugins";
import { PrivacyGuard } from "./privacy";
import { JobRunner } from "./scheduler/job-runner";
import { JobScheduler } from "./scheduler/jobs";
import { HEARTBEAT_FILE, HEARTBEAT_MS } from "./scheduler/runner";
import { SecretsVault } from "./secrets";
import { createToolExecutor } from "./tools";
import { createSecretManageTool } from "./tools/secrets";
import type { ToolServices } from "./tools/types";
import { ChatRateLimiter } from "./util/ratelimit";
import { TaskTracker } from "./util/tasks";
import { WebFetcher } from "./web/fetch";
import { checkWebProxy } from "./web/proxy-check";
import { McpManager } from "./mcp/manager";
import { SocksBridge } from "./web/socks";
import { createPlaybookPreview, type WebAdminDeps } from "./web-admin";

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
  const outbound = {
    proxy: bridge ? bridge.fetchProxy : proxy?.kind === "http" ? { url: proxy.url, respectNoProxy: false } : undefined,
    remoteDns: proxy?.kind === "socks" && proxy.socks.remoteDns,
    directAccess: config.web.directAccess,
    redact: (text: string) => privacy.hideServerDetails(text),
    explainProxyError: bridge ? (url: URL) => bridge?.explain(url) : undefined,
  };
  const web = new WebFetcher(outbound);
  // Playbook connectors share the fetcher's SSRF policy, proxy egress and redaction (§12.3.3).
  const http = new ReadOnlyHttpClient({
    ...(outbound.proxy ? { proxy: outbound.proxy, remoteDns: outbound.remoteDns } : {}),
    directAccess: outbound.directAccess,
    redact: outbound.redact,
    ...(outbound.explainProxyError ? { explainProxyError: outbound.explainProxyError } : {}),
  });

  // ---- secrets vault (§12.3.1): the key lives only in the environment ----------------
  const secrets = new SecretsVault(repos.secrets, { encryptionKey: config.secrets.encryptionKey, privacy });
  const preloaded = secrets.preloadRedaction();
  log.info("secrets vault", { configured: secrets.configured, stored: preloaded.loaded + preloaded.failed, undecryptable: preloaded.failed || undefined });
  log.info("web access", {
    proxy: proxy ? (proxy.kind === "socks" ? `${proxy.socks.remoteDns ? "socks5h" : "socks5"}://${proxy.socks.host}:${proxy.socks.port}` : new URL(proxy.url).host) : "none",
    proxied: proxy ? "web_fetch_clean, web push and agent jobs" : undefined,
    direct: "Telegram Bot API, model providers",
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
  executor.register(createSecretManageTool(secrets));
  const mcp = new McpManager(repos.settings, executor, {
    vault: secrets,
    proxy: outbound.proxy,
    allowDangerousPlugins: config.allowDangerousPlugins,
    log: log.child({ mod: "mcp" }),
  });
  const playbooks = new PlaybookRegistry();
  const tasks = new TaskTracker();
  const shutdown = new AbortController();
  const consolidation = new ConsolidationCoordinator(repos, { llm, log, signal: shutdown.signal }, tasks);
  const digest = new DigestService(repos, llm, config.timeZone, log.child({ mod: "digest" }), () => identity.id);
  const scheduler = new JobScheduler({
    repos,
    playbooks,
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
    secrets,
    playbooks,
    ownerId: config.ownerId,
    timeZone: config.timeZone,
  };
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const playbookRunnerDeps: PlaybookRunnerDeps = {
    registry: playbooks,
    taskStates: repos.taskStates,
    port,
    llm,
    http,
    vault: secrets,
    actions,
    jobs: scheduler,
    jobExists: (id) => repos.jobs.get(id) !== null,
    timeZone: config.timeZone,
    ownerId: config.ownerId,
    log: log.child({ mod: "playbooks" }),
  };
  const playbookRunner = new PlaybookRunner(playbookRunnerDeps);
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
    playbooks: playbookRunner,
    playbookRegistry: playbooks,
  });

  const rateLimiter = new ChatRateLimiter({
    chatPerMin: config.rateLimit.chatPerMin,
    userPerMin: config.rateLimit.userPerMin,
    ownerId: config.ownerId,
  });

  // ---- kernel: core services on the root context, channels as plugins (§12.2.1) ----
  const channels = new ChannelRegistry(log.child({ mod: "channels" }));
  const kernel = createKernel(
    {
      db,
      repos,
      appConfig: config,
      privacy,
      llm,
      fallback,
      tools: executor,
      channels,
      scheduler,
      tasks,
      log,
      secrets,
      playbooks,
      http,
    },
    log,
  );
  kernel.provide("telegram", {
    consolidation,
    bot,
    port,
    identity,
    auth,
    admins,
    verification,
    pool,
    stickers,
    services,
    shutdown: shutdown.signal,
    // Evaluated per turn (after startup), so `plugins` below is initialized by then.
    runtime: () => ({
      version: APP_VERSION,
      model: llm.describeSlot("chat"),
      vaultConfigured: secrets.configured,
      playbookCount: playbooks.list().length,
      webAdminEnabled: plugins.status().some((p) => p.id === "web-admin" && p.active),
    }),
    rateLimiter,
    actions,
    onPollingError: () => void stop("polling-error", 1),
  });
  const plugins = createPluginManager(kernel, log.child({ mod: "plugins" }));
  const declarative = new DeclarativeStore(config.dataDir, plugins, playbooks, repos, log, config.allowDangerousPlugins);
  declarative.loadAll();
  const marketplace = new MarketplaceService(repos.settings, http, declarative);
  const webAdminDeps: WebAdminDeps = {
    declarative,
    marketplace,
    consolidation,
    repos,
    ownerId: config.ownerId,
    telegram: port,
    actions,
    llm,
    fallback,
    runtimeInfo: {
      startedAt,
      isPolling: () => bot.isRunning(),
      heartbeatAt: async () => {
        try {
          const ts = Number(readFileSync(join(config.dataDir, HEARTBEAT_FILE), "utf8"));
          return Number.isFinite(ts) ? ts : null;
        } catch {
          return null;
        }
      },
    },
    plugins,
    onPluginConfigChange: (id, enabled, cfg) => {
      repos.plugins.upsert(id, enabled, cfg);
    },
    jobs: scheduler,
    timeZone: config.timeZone,
    previewJob: createPlaybookPreview(playbookRunnerDeps),
    playbooks,
    secrets,
    mcp,
  };
  kernel.provide("webAdminDeps", webAdminDeps);

  // ---- lifecycle (PID 1 in distroless: handle signals ourselves) ------------
  let stopping = false;
  const stop = async (signal: string, exitCode = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    const started = performance.now();
    log.info("shutdown requested", { signal, inflight: tasks.size });
    // Plugins go first: polling stops, the runner halts and the update pipeline detaches (LIFO).
    const polling = plugins.disposeAll();
    mcp.close();
    scheduler.stop();
    fallback.stop();
    privacy.stop();
    pool.stop();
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
  void mcp.start();
  process.on("unhandledRejection", (reason) => log.error("unhandled promise rejection", { err: reason }));

  fallback.start(); // first discovery shortly after start, then daily
  if (proxy) {
    void privacyReady.then(() =>
      checkWebProxy({
        fetchTrace: async (signal) => (await web.fetchDocument("https://www.cloudflare.com/cdn-cgi/trace", signal, { byOwner: true })).body,
        log,
        signal: shutdown.signal,
      }),
    );
  }
  tasks.spawn(() => stickers.syncAll()); // best-effort; failures are logged per pack
  try {
    const savedPlugins = new Map(repos.plugins.list().map((p) => [p.pluginId, p]));
    const definitions = plugins.definitions().sort((a, b) => Number(b.source === "declarative") - Number(a.source === "declarative"));
    for (const def of definitions) {
      const saved = initialPluginSettings(def, savedPlugins);
      const enabled = def.id === "web-admin" ? config.adminWeb.enabled && (savedPlugins.get(def.id)?.enabled ?? true) : saved.enabled;
      if (!enabled) continue;
      if (def.kind === "extension" || def.templateIds) await plugins.enable(def.id, saved.config).catch(() => undefined);
      else await plugins.enable(def.id, saved.config);
    }
    scheduler.start();
  } catch {
    // Already logged by the plugin manager ("polling stopped with an error" / "plugin failed to start").
    await stop("polling-error", 1);
  }
}

main().catch((err) => {
  if (err instanceof ConfigError) log.error(err.message);
  else log.error("fatal startup error", { err });
  process.exit(1);
});
