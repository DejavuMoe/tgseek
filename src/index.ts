import { InboundPipeline } from "./agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "./auth";
import { OwnerPairing } from "./auth/pairing";
import { announceFirstBoot, healthcheckUrl, loadMasterKeys, openStorage, probeHealth, runResetAdmin } from "./bootstrap";
import { ActionPort } from "./channels/action-port";
import { ChannelDriverRegistry } from "./channels/drivers";
import { ChannelRegistry } from "./channels/registry";
import { APP_REVISION, APP_VERSION, ConfigError, loadConfig } from "./config";
import { ReadOnlyHttpClient } from "./connectors";
import { closeDatabase } from "./db/client";
import { DigestService } from "./features/digest";
import { VerificationService } from "./features/verify";
import { VerifyPool } from "./features/verify-pool";
import { ActionTokenStore } from "./format/action-tokens";
import { createKernel } from "./kernel";
import { FallbackManager } from "./llm/fallback";
import { LlmRegistry } from "./llm/registry";
import { log, registerSecret, setLogLevel } from "./logger";
import { McpManager } from "./mcp/manager";
import { ConsolidationCoordinator } from "./memory/consolidator";
import { PlaybookRegistry, PlaybookRunner, type PlaybookRunnerDeps } from "./playbooks";
import { createPluginManager, MarketplaceService, PluginEngine, registerHostVirtualModules } from "./plugins";
import { PrivacyGuard } from "./privacy";
import { JobRunner } from "./scheduler/job-runner";
import { JobScheduler } from "./scheduler/jobs";
import { Runner } from "./scheduler/runner";
import { KeyfileError, SecretsVault } from "./secrets";
import { RuntimeSettings } from "./settings";
import { createToolExecutor } from "./tools";
import { createSecretManageTool } from "./tools/secrets";
import type { ToolServices } from "./tools/types";
import { ChatRateLimiter } from "./util/ratelimit";
import { TaskTracker } from "./util/tasks";
import { WebFetcher } from "./web/fetch";
import { checkWebProxy } from "./web/proxy-check";
import { SocksBridge } from "./web/socks";
import { AdminConfigError, createPlaybookPreview, WebAdminServer, type WebAdminDeps } from "./web-admin";

const INFLIGHT_GRACE_MS = 10_000;

async function main(): Promise<void> {
  const startedAt = Date.now();
  const args = new Set(process.argv.slice(2));
  if (args.has("--version")) {
    console.log(APP_REVISION ? `${APP_VERSION} (${APP_REVISION})` : APP_VERSION);
    return;
  }

  const config = loadConfig();
  // `tgseek --healthcheck`: exit 0 while the Web Admin Console answers (the image's HEALTHCHECK).
  if (args.has("--healthcheck")) process.exit((await probeHealth(healthcheckUrl(config.adminWeb))) ? 0 : 1);
  // `tgseek --reset-admin`: new one-time token, forced setup, every session signed out.
  if (args.has("--reset-admin")) {
    runResetAdmin(config);
    return;
  }

  log.info("tgseek starting", { version: APP_VERSION, revision: APP_REVISION || undefined, dataDir: config.dataDir, timeZone: config.timeZone });

  // ---- storage, master key, admin account -----------------------------------
  const { db, repos, schema } = openStorage(config);
  const settings = new RuntimeSettings(repos.settings);
  setLogLevel(settings.logLevel);
  const keys = loadMasterKeys(config, repos, log.child({ mod: "keyfile" }));
  const firstBoot = announceFirstBoot(repos, config.adminWeb.port);
  log.info("database ready", {
    path: config.dbPath,
    schemaFrom: schema.from,
    schemaTo: schema.to,
    channels: repos.channels.count(),
    providers: repos.providers.count(),
    owners: repos.owners.list().length,
    adminSetupRequired: firstBoot || repos.adminAuth.get()?.mustSetup === true,
  });

  // ---- privacy and outbound web access (§6.5) ---------------------------------
  const owners = new OwnerDirectory(repos.owners);
  const privacy = new PrivacyGuard({
    isOwnerDm: (scopeKey) => owners.isOwnerDm(scopeKey),
    log: log.child({ mod: "privacy" }),
    detectPublicIp: settings.values.detectPublicIp,
  });
  for (const value of settings.values.sensitiveValues) privacy.add(value);
  let proxy: RuntimeSettings["proxy"];
  try {
    proxy = settings.proxy;
  } catch (err) {
    // A stored proxy that no longer parses must not lock the operator out of the console that fixes it.
    log.error("stored web proxy is invalid; web fetching is disabled until it is corrected", { err });
  }
  const proxyBroken = settings.values.webProxy !== null && proxy === undefined;
  if (proxy?.kind === "socks") registerSecret(proxy.socks.password);
  if (proxy?.kind === "http") registerSecret(new URL(proxy.url).password);
  let bridge: SocksBridge | null = null;
  if (proxy?.kind === "socks") {
    bridge = new SocksBridge({ socks: proxy.socks, log: log.child({ mod: "proxy" }) });
    await bridge.start();
  }
  const outbound = {
    proxy: bridge ? bridge.fetchProxy : proxy?.kind === "http" ? { url: proxy.url, respectNoProxy: false } : undefined,
    remoteDns: proxy?.kind === "socks" && proxy.socks.remoteDns,
    // Fail closed: a configured proxy that cannot be used never turns into direct egress.
    directAccess: proxyBroken ? ("none" as const) : settings.values.webDirectAccess,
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

  // ---- secrets vault: sealed with a subkey of the master key file -----------------
  const secrets = new SecretsVault(repos.secrets, { key: keys.vault, privacy });
  const preloaded = secrets.preloadRedaction();
  log.info("secrets vault", { stored: preloaded.loaded + preloaded.failed, undecryptable: preloaded.failed || undefined });

  // ---- services ---------------------------------------------------------------
  const channels = new ChannelRegistry(log.child({ mod: "channels" }));
  const port = new ActionPort(channels, repos, log.child({ mod: "port" }), privacy);
  const llm = new LlmRegistry(repos, log.child({ mod: "llm" }));
  const fallback = new FallbackManager({
    repos,
    llm,
    log: log.child({ mod: "fallback" }),
    notifyOwner: async (html) => {
      await Promise.allSettled(owners.dmScopes().map((scope) => port.sendHtml(scope.key, html, { record: false })));
    },
  });
  llm.onFallback = (e) => fallback.reportFallbackUsed(e);
  const admins = new AdminCache(channels, log.child({ mod: "admins" }));
  const auth = new AuthService(repos.acl, admins, owners);
  const pairing = new OwnerPairing(repos.pairingCodes, repos.owners);
  const pool = new VerifyPool(
    llm,
    () => repos.settings.get("guard_session_uuid") ?? "guard",
    log.child({ mod: "verify-pool" }),
    undefined,
    () => llm.describeSlot("guard") !== null,
  );
  const verification = new VerificationService(repos, port, pool, log.child({ mod: "verify" }));
  const executor = createToolExecutor(log.child({ mod: "tools" }));
  executor.register(createSecretManageTool(secrets));
  const mcp = new McpManager(repos.settings, executor, {
    vault: secrets,
    proxy: outbound.proxy,
    allowDangerousPlugins: settings.values.allowDangerousPlugins,
    log: log.child({ mod: "mcp" }),
  });
  const playbooks = new PlaybookRegistry();
  const tasks = new TaskTracker();
  const shutdown = new AbortController();
  const consolidation = new ConsolidationCoordinator(repos, { llm, log, signal: shutdown.signal }, tasks);
  const digest = new DigestService(repos, llm, config.timeZone, log.child({ mod: "digest" }), port);
  const scheduler = new JobScheduler({
    repos,
    playbooks,
    // Resolved lazily: the runner needs `services`, which needs the scheduler.
    runner: { run: (job, opts) => jobRunner.run(job, opts) },
    port,
    owners,
    tasks,
    timeZone: config.timeZone,
    shutdown: shutdown.signal,
    log: log.child({ mod: "jobs" }),
  });
  const services: ToolServices = {
    runtimeInfo: { startedAt, channels: () => channels.health() },
    repos,
    port,
    llm,
    fallback,
    admins,
    owners,
    verification,
    auth,
    jobs: scheduler,
    digest,
    web,
    privacy,
    tools: executor,
    secrets,
    playbooks,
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
    owners,
    log: log.child({ mod: "playbooks" }),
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
    owners,
    timeZone: config.timeZone,
    log: log.child({ mod: "job-runner" }),
    playbooks: new PlaybookRunner(playbookRunnerDeps),
    playbookRegistry: playbooks,
  });
  const rateLimiter = new ChatRateLimiter({
    limits: () => ({ chatPerMin: settings.values.rateLimitChatPerMin, userPerMin: settings.values.rateLimitUserPerMin }),
  });
  const inbound = new InboundPipeline({
    timeZone: config.timeZone,
    repos,
    port,
    llm,
    auth,
    admins,
    executor,
    services,
    verification,
    tasks,
    shutdown: shutdown.signal,
    log: log.child({ mod: "inbound" }),
    actions,
    pairing,
    rateLimiter,
    runtime: () => ({
      version: APP_VERSION,
      model: llm.describeSlot("chat"),
      vaultConfigured: secrets.configured,
      playbookCount: playbooks.list().length,
      webAdminEnabled: true,
    }),
  });
  const runner = new Runner({ repos, verification, pool, timeZone: config.timeZone, log: log.child({ mod: "runner" }), memoryLlm: llm, consolidation });
  settings.onChange((next) => {
    setLogLevel(next.logLevel);
    for (const value of next.sensitiveValues) privacy.add(value);
  });

  // ---- kernel: core services on the root context; channels arrive as plugins (§12.2.1) ----
  // A channel instance uses the web proxy according to its own proxy mode; a broken proxy never becomes direct egress.
  const channelDrivers = new ChannelDriverRegistry(
    channels,
    repos.channels,
    { ...(outbound.proxy ? { proxy: outbound.proxy } : {}), proxyUnavailable: proxyBroken },
    log.child({ mod: "channel-drivers" }),
  );
  const kernel = createKernel(
    { db, repos, appConfig: config, runtimeSettings: settings, privacy, llm, fallback, tools: executor, channels, scheduler, tasks, log, secrets, playbooks, http, channelDrivers },
    log,
  );
  const plugins = createPluginManager(kernel, log.child({ mod: "plugins" }));
  // Installed bundles import `@tgseek/sdk`, `cordis` and `zod`: all three must resolve to this process's own modules.
  registerHostVirtualModules();
  const pluginEngine = new PluginEngine({ dataDir: config.dataDir, manager: plugins, repos, log: log.child({ mod: "plugin-engine" }) });
  await pluginEngine.loadInstalled();
  const marketplace = new MarketplaceService(repos.settings, http, pluginEngine, log.child({ mod: "marketplace" }));
  const webAdminDeps: WebAdminDeps = {
    pluginEngine,
    marketplace,
    channelDrivers,
    consolidation,
    repos,
    owners,
    pairing,
    runtimeSettings: settings,
    port,
    actions,
    llm,
    fallback,
    runtimeInfo: { startedAt, channels: () => channels.health() },
    plugins,
    jobs: scheduler,
    timeZone: config.timeZone,
    previewJob: createPlaybookPreview(playbookRunnerDeps),
    playbooks,
    secrets,
    mcp,
  };
  const webAdmin = new WebAdminServer(config.adminWeb, webAdminDeps, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, keys });

  // ---- lifecycle (PID 1 in the container: handle signals ourselves) -------------------
  let stopping = false;
  const stop = async (signal: string, exitCode = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    const started = performance.now();
    log.info("shutdown requested", { signal, inflight: tasks.size });
    const listener = webAdmin.stop();
    // Channels first: no new events arrive while the rest winds down.
    const stopped = channels.stopAll();
    const disposed = plugins.disposeAll();
    mcp.close();
    scheduler.stop();
    runner.stop();
    fallback.stop();
    privacy.stop();
    pool.stop();
    const drained = await tasks.drain(INFLIGHT_GRACE_MS);
    if (!drained) {
      log.warn("in-flight work did not finish in time; aborting it", { remaining: tasks.size });
      shutdown.abort(new Error("shutdown"));
    }
    await Promise.race([Promise.allSettled([listener, stopped, disposed]), Bun.sleep(3_000)]);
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

  // The console comes up before anything that needs the network: with no channel
  // and no model provider configured it is the only way to configure either.
  webAdmin.start();
  log.info("web admin listening", { bind: config.adminWeb.bind, port: webAdmin.port, setupRequired: webAdmin.auth.setupRequired });

  const privacyReady = privacy.start();
  log.info("web access", {
    proxy: proxy ? (proxy.kind === "socks" ? `${proxy.socks.remoteDns ? "socks5h" : "socks5"}://${proxy.socks.host}:${proxy.socks.port}` : new URL(proxy.url).host) : "none",
    directAccess: proxy ? undefined : outbound.directAccess,
  });
  void mcp.start();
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

  // Events of every channel instance (present or added later by a plugin) enter the same pipeline.
  await channels.startAll(inbound.handle);
  // One broken plugin must not keep the console, or the other plugins, from starting.
  await pluginEngine.startEnabled();
  scheduler.start();
  runner.start();
  log.info("tgseek ready", {
    channels: channels.size,
    providers: repos.providers.count(),
    ms: Date.now() - startedAt,
  });
}

main().catch((err) => {
  if (err instanceof ConfigError || err instanceof KeyfileError || err instanceof AdminConfigError) log.error(err.message);
  else log.error("fatal startup error", { err });
  process.exit(1);
});
