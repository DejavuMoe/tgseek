import { BackgroundTaskManager } from "./agent/background";
import { chatBudget } from "./agent/context";
import { knownDisplayName } from "./agent/conversation";
import { GoalEngine } from "./goals/engine";
import { InboundPipeline } from "./agent/inbound";
import { buildRuntimeSnapshot } from "./agent/runtime-snapshot";
import { AdminCache, AuthService, OwnerDirectory } from "./auth";
import { OwnerPairing } from "./auth/pairing";
import { announceFirstBoot, healthcheckUrl, loadMasterKeys, openStorage, probeHealth, runResetAdmin } from "./bootstrap";
import { ActionPort } from "./channels/action-port";
import { ChannelDriverRegistry } from "./channels/drivers";
import { ChannelManager } from "./channels/manager";
import { ChannelRegistry } from "./channels/registry";
import { APP_REVISION, APP_VERSION, ConfigError, loadConfig } from "./config";
import { ReadOnlyHttpClient } from "./connectors";
import { closeDatabase } from "./db/client";
import { MULTIMODAL_SLOTS } from "./db/repo/providers";
import { DigestService } from "./features/digest";
import { ProfileInspector, slotSupportsVision } from "./features/profile-inspect";
import { VerificationService } from "./features/verify";
import { VerifyPool } from "./features/verify-pool";
import { ActionTokenStore } from "./format/action-tokens";
import { createKernel } from "./kernel";
import { FallbackManager } from "./llm/fallback";
import { setLlmEgress } from "./llm/adapters/http";
import { MultimodalClient } from "./llm/multimodal";
import { Playground } from "./llm/playground";
import { LlmRegistry } from "./llm/registry";
import { containsRegisteredSecret, log, redact, setLogLevel, setLogViewRedactor } from "./logger";
import { McpManager } from "./mcp/manager";
import { AutoExtractService } from "./memory/auto-extract";
import { activeConversations, ContextCompactor } from "./memory/compaction";
import { ConsolidationCoordinator } from "./memory/consolidator";
import { EPISODE_SWEEP_MS, EpisodeWriter } from "./memory/episodes";
import { KbImporter } from "./kb/import";
import { KbIndex } from "./kb/index";
import { documentSlot } from "./kb/pdf";
import { KnowledgeBase } from "./memory/kb";
import { ReflectionService } from "./memory/reflection";
import { CuratedNotes } from "./memory/notes";
import { ProfileStore } from "./memory/profile";
import { proposeOwnerRule, registerRuleProposalActions } from "./memory/proposals";
import { MemoryIndexer, MemoryRecall } from "./memory/search";
import { PlaybookRegistry, PlaybookRunner, type PlaybookRunnerDeps } from "./playbooks";
import { createPluginManager, MarketplaceService, PluginEngine, PluginWebhookRegistry, registerHostVirtualModules } from "./plugins";
import { PrivacyGuard } from "./privacy";
import { JobRunner } from "./scheduler/job-runner";
import { JobScheduler } from "./scheduler/jobs";
import { Runner } from "./scheduler/runner";
import { KeyfileError, SecretsVault } from "./secrets";
import { SandboxRunner } from "./sandbox/runner";
import { GLOBAL_SCOPE_KEY, instanceIdOfScope, type Capability, type Scope } from "./scope";
import { RuntimeSettings, SANDBOX_TIMEOUT_MAX_SEC } from "./settings";
import { SkillManager } from "./skills/manager";
import { createSkillTools, createToolExecutor, registerSkillActions } from "./tools";
import { createSandboxTools } from "./tools/sandbox";
import { createSecretManageTool } from "./tools/secrets";
import type { ToolServices } from "./tools/types";
import { ChatRateLimiter } from "./util/ratelimit";
import { TaskTracker } from "./util/tasks";
import { WebFetcher } from "./web/fetch";
import { checkWebProxy, createEgressTester, EGRESS_TEST_TIMEOUT_MS, PROXY_PROBE_URL } from "./web/proxy-check";
import { ProxyRouter } from "./web/proxy-router";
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
  // Lines shown in the console (recent logs, live stream) also hide the server's own addresses.
  setLogViewRedactor((text) => privacy.hideServerDetails(text));
  // Egress routing: the proxy and per-domain policies apply at once when the operator saves them (no restart).
  const proxyRouter = new ProxyRouter({ settings, log: log.child({ mod: "proxy-router" }) });
  await proxyRouter.start();
  const redactOutbound = (text: string) => privacy.hideServerDetails(text);
  const kb = new KnowledgeBase(config.dataDir, redactOutbound);
  const web = new WebFetcher({ route: () => proxyRouter.route("webAndPlugins"), redact: redactOutbound });
  // Playbook connectors, plugin HTTP and marketplace downloads share the fetcher's SSRF policy, egress and redaction (§12.3.3).
  const http = new ReadOnlyHttpClient({ route: () => proxyRouter.route("webAndPlugins"), redact: redactOutbound });
  // Model providers: the `llm` policy (direct by default) or a per-provider override; a closed route never goes direct.
  setLlmEgress((providerId) => proxyRouter.fetchOptions("llm", providerId ? settings.values.proxyRouting.providers[providerId] ?? null : null));
  // Console latency test: the self-check's fixed target, each request pinned to exactly one route (no fallback).
  const egressTest = createEgressTester({
    router: proxyRouter,
    fetchTrace: async (route, signal) =>
      (await new WebFetcher({ route: () => route, redact: redactOutbound, timeoutMs: EGRESS_TEST_TIMEOUT_MS }).fetchDocument(PROXY_PROBE_URL, signal, { byOwner: true })).body,
  });

  // ---- secrets vault: sealed with a subkey of the master key file -----------------
  const secrets = new SecretsVault(repos.secrets, { key: keys.vault, privacy });
  const preloaded = secrets.preloadRedaction();
  log.info("secrets vault", { stored: preloaded.loaded + preloaded.failed, undecryptable: preloaded.failed || undefined });

  // ---- services ---------------------------------------------------------------
  const channels = new ChannelRegistry(log.child({ mod: "channels" }));
  const port = new ActionPort(channels, repos, log.child({ mod: "port" }), privacy);
  const llm = new LlmRegistry(repos, log.child({ mod: "llm" }));
  const multimodal = new MultimodalClient(llm, repos);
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
  const profiles = new ProfileInspector({
    llm,
    slotAvailable: (slot) => llm.describeSlot(slot) !== null,
    slotSupportsVision: (slot) => slotSupportsVision(repos.providers, slot),
    sessionKey: "profile-inspect",
    log: log.child({ mod: "profile-inspect" }),
  });
  const verification = new VerificationService(repos, port, pool, log.child({ mod: "verify" }), profiles);
  const executor = createToolExecutor(log.child({ mod: "tools" }));
  // Sandbox presets and member access are checked on each tool call.
  const sandbox = new SandboxRunner({ dataDir: config.dataDir, settings: () => settings.values });
  let pluginsRef: { status(): Array<{ active: boolean }> } | undefined;
  const snapshotFor = (actor: {
    scope: Scope;
    caller: { id: string | null; isOwner: boolean; caps: ReadonlySet<Capability> };
    isOwnerDm: boolean;
  }) => {
    const s = settings.values;
    const isOwner = actor.caller.isOwner;
    const sandboxAvailable = sandbox.canUse(actor);
    const activeGoals = goals.store.list({ scopeKey: actor.scope.key, status: "active" })
      .map((g) => ({ id: g.id, title: g.title }));
    const runningTasks = background.list(actor.scope.key)
      .filter((t) => t.status === "queued" || t.status === "running")
      .map((t) => ({ id: t.id, title: t.title }));
    // Only what `kb_read` will actually open here: the conversation's own files and the shared ones bound to it.
    const readable = kbIndex.readableFor(actor.scope.key, actor.isOwnerDm);
    const kbPaths = [
      ...kb.list(GLOBAL_SCOPE_KEY).map((e) => e.path).filter((path) => kbIndex.mayRead(readable, GLOBAL_SCOPE_KEY, path)),
      ...kb.list(actor.scope.key).map((e) => e.path),
    ];
    return buildRuntimeSnapshot({
      callerIsOwner: isOwner,
      sandbox: {
        available: sandboxAvailable,
        isOwner,
        networkAllowed: isOwner || s.sandboxCodeAllowNetwork,
        timeoutMaxSec: isOwner ? SANDBOX_TIMEOUT_MAX_SEC : s.sandboxCodeTimeoutSec,
        mountEnabled: isOwner && s.sandboxMountEnabled,
      },
      chatMaxIterations: s.chatMaxIterations,
      bgMaxIterations: s.bgMaxIterations,
      canSpawnBackground: isOwner || actor.caller.caps.has("task") || actor.caller.caps.has("code"),
      multimodalSlots: MULTIMODAL_SLOTS.filter((slot) => multimodal.configured(slot)),
      vaultConfigured: secrets.configured,
      playbookCount: playbooks.list().length,
      activePlugins: pluginsRef?.status().filter((p) => p.active).length,
      webAdminEnabled: true,
      activeGoals,
      runningTasks,
      kbPaths,
    });
  };
  const background = new BackgroundTaskManager({
    llm,
    port,
    executor,
    privacy,
    log: log.child({ mod: "background" }),
    maxIterations: () => settings.values.bgMaxIterations,
    snapshot: (ctx) => snapshotFor(ctx),
  });
  executor.register(createSecretManageTool(secrets));
  for (const tool of createSandboxTools(sandbox)) executor.register(tool);
  const mcp = new McpManager(repos.mcpServers, executor, {
    vault: secrets,
    egress: (mode) => proxyRouter.fetchOptions("webAndPlugins", mode),
    allowDangerousPlugins: () => settings.values.allowDangerousPlugins,
    dataDir: config.dataDir,
    log: log.child({ mod: "mcp" }),
  });
  const skills = new SkillManager({
    repo: repos.skills, revisions: repos.skillRevisions, drafts: repos.skillDrafts, dataDir: config.dataDir, http, log: log.child({ mod: "skills" }),
  });
  const adopted = skills.syncFromDisk();
  if (adopted.imported.length) log.info("skill files adopted from the data directory (disabled)", { skills: adopted.imported });
  executor.register(skills.tool());
  const playbooks = new PlaybookRegistry();
  const tasks = new TaskTracker();
  const shutdown = new AbortController();
  const embeddingShutdown = new AbortController();
  let embeddingTimer: ReturnType<typeof setInterval> | undefined;
  // Memories are embedded as they are written; a sweep picks up what a start, a newly assigned model or a failed request left behind.
  const memoryIndexer = new MemoryIndexer({
    repos,
    embedder: () => multimodal.memoryEmbedder(embeddingShutdown.signal),
    scrub: redactOutbound,
    tasks,
    signal: embeddingShutdown.signal,
    log: log.child({ mod: "memory-index" }),
  });
  repos.memories.onChange = (memory) => memoryIndexer.enqueue(memory);
  const memoryRecall = new MemoryRecall({
    repos,
    embedder: () => multimodal.memoryEmbedder(shutdown.signal),
    scrub: (query) => privacy.forModel(query, false),
  });
  const episodeWriter = new EpisodeWriter({
    repos,
    llm,
    summaryAvailable: () => llm.usable("fast"),
    mode: () => settings.values.episodeMode,
    scrub: (text) => privacy.forModel(text, false),
    signal: shutdown.signal,
    log: log.child({ mod: "episodes" }),
  });
  let episodeTimer: ReturnType<typeof setInterval> | undefined;
  // Knowledge base: the files stay the source of truth, the index follows them (hook on write, sync at start).
  const kbIndex = new KbIndex({
    repos,
    files: kb,
    embedder: () => multimodal.memoryEmbedder(embeddingShutdown.signal) ?? null,
    calibrator: memoryRecall.calibrator,
    scrub: (text) => privacy.forModel(text, false),
    maxChunks: () => settings.values.kbMaxChunks,
    tasks,
    signal: embeddingShutdown.signal,
    log: log.child({ mod: "kb" }),
  });
  kb.onChange = (scopeKey, path, content) => {
    try {
      if (content === null) kbIndex.remove(scopeKey, path);
      else kbIndex.indexContent(scopeKey, path, content);
    } catch (err) {
      // A full index leaves the file in place; the document row says why it is not searchable.
      log.debug("knowledge base file was not indexed", { scopeKey, path, err });
    }
  };
  const kbImport = new KbImporter({
    repos,
    files: kb,
    index: kbIndex,
    web,
    llm,
    documentSlot: () =>
      documentSlot(
        (["digest", "chat", "agent"] as const).flatMap((slot) => {
          try {
            const target = llm.resolveForRequest(slot);
            return [{ slot, protocolOrProvider: target.provider.protocol, modelId: target.modelId }];
          } catch {
            return [];
          }
        }),
      ),
    carriesSecret: containsRegisteredSecret,
    signal: shutdown.signal,
  });
  const profileStore = new ProfileStore(repos);
  const notes = new CuratedNotes(kb);
  const consolidation = new ConsolidationCoordinator(
    repos,
    {
      llm,
      log,
      signal: shutdown.signal,
      notes,
      nameOf: (scopeKey, userId) => knownDisplayName(repos, scopeKey, userId),
      scrub: (text) => privacy.forModel(text, false),
    },
    tasks,
  );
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
  const goals = new GoalEngine({
    repos,
    llm,
    port,
    executor,
    auth,
    owners,
    // Resolved lazily: `services` holds the engine itself.
    services: () => services,
    privacy,
    timeZone: config.timeZone,
    log: log.child({ mod: "goals" }),
    maxIterations: () => settings.values.chatMaxIterations,
    snapshot: (ctx) => snapshotFor(ctx),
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
    profiles,
    kb,
    background,
    goals,
    multimodal,
    runtimeSettings: settings,
    get memoryEmbedder() { return multimodal.memoryEmbedder(shutdown.signal); },
    memoryRecall,
    profileStore,
    kbIndex,
    kbImport,
    timeZone: config.timeZone,
  };
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const ruleProposals = { repos, actions, port, log: log.child({ mod: "memory" }) };
  registerRuleProposalActions(ruleProposals);
  // Self-learning: post-turn extraction (stage 1) and the daily reflection over traces (stage 2).
  // "Available" here means a request can be served, by the slot's own model or by its stand-in (`SLOT_FALLBACKS`).
  const slotAvailable = (slot: Parameters<LlmRegistry["usable"]>[0]) => llm.usable(slot);
  const autoExtract = new AutoExtractService({
    repos,
    llm,
    slotAvailable,
    enabled: () => settings.values.autoExtractEnabled,
    recall: (query) => memoryRecall.recall(query),
    // A rule picked up from an owner's direct chat is only a proposal until the owner pins it.
    onOwnerRule: (memory, turn) => {
      if (!turn.callerId) return;
      tasks.spawn(() => proposeOwnerRule(ruleProposals, turn.scopeKey, turn.callerId!, memory));
    },
    recordTraces: () => settings.values.reflectionEnabled,
    tasks,
    log: log.child({ mod: "auto-extract" }),
    scrub: redactOutbound,
    signal: shutdown.signal,
  });
  const reflection = new ReflectionService({
    repos,
    llm,
    slotAvailable,
    kb,
    skills,
    settings: () => settings.values,
    timeZone: config.timeZone,
    tasks,
    log: log.child({ mod: "reflection" }),
    scrub: redactOutbound,
    signal: shutdown.signal,
    notify: async (r) => {
      const parts = [
        r.lessonsAdded ? `新增 ${r.lessonsAdded} 条经验（global/LESSONS.md）` : null,
        r.applied ? `已应用 ${r.applied} 个技能改动` : null,
        r.drafts ? `${r.drafts} 个技能草稿待审批（Web 管理后台 → 技能 → 待审批草稿）` : null,
      ].filter(Boolean);
      const html = `🧠 每日复盘完成：${parts.join("；")}。`;
      await Promise.allSettled(owners.dmScopes().map((scope) => port.sendHtml(scope.key, html, { record: false })));
    },
  });
  executor.onFailure((failure) => reflection.recordToolError(failure));
  // Owner-only self-authoring of skills; `learningMode` decides between applying at once and drafts.
  for (const tool of createSkillTools({ skills, learningMode: () => settings.values.learningMode, actions })) executor.register(tool);
  registerSkillActions(actions, skills, port, log.child({ mod: "skills" }));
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
    maxIterations: () => settings.values.chatMaxIterations,
  });
  const rateLimiter = new ChatRateLimiter({
    limits: () => ({ chatPerMin: settings.values.rateLimitChatPerMin, userPerMin: settings.values.rateLimitUserPerMin }),
  });
  // Context compaction: one compactor serves the turns and the nightly refresh; a segment's durable
  // facts are saved (memory flush) before its detail is folded into the summary.
  const compactor = new ContextCompactor({
    repos,
    llm,
    log: log.child({ mod: "compaction" }),
    tasks,
    flush: async (segment, signal) => {
      await autoExtract.extractSegment(segment, signal);
    },
    isSelf: (message) => message.senderId !== null && port.identity(instanceIdOfScope(message.scopeKey) ?? "")?.id === message.senderId,
    scrub: (text) => redactOutbound(redact(text)),
  });
  const nightlyCompaction = {
    startNightly: (now: number) => {
      tasks.spawn(
        async () => {
          const done = await compactor.refresh(
            activeConversations(repos, now),
            (scopeKey) => chatBudget(repos.providers, repos.settings.getChat(scopeKey)?.contextBudget, settings.values.contextBudget),
            shutdown.signal,
          );
          if (done > 0) log.info("nightly compaction done", { conversations: done });
        },
        (err) => log.warn("nightly compaction failed", { err }),
      );
    },
  };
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
    skills,
    sandbox,
    autoExtract,
    reflection,
    goals,
    notes,
    runtime: () => ({
      version: APP_VERSION,
      model: llm.describeSlot("chat"),
      vaultConfigured: secrets.configured,
      playbookCount: playbooks.list().length,
      webAdminEnabled: true,
    }),
    runtimeSnapshot: (actor) => snapshotFor(actor),
    chatMaxIterations: () => settings.values.chatMaxIterations,
    contextBudget: () => settings.values.contextBudget,
    kbAutoRetrieve: () => settings.values.kbAutoRetrieve,
    compactor,
    chatTurnTimeoutSec: () => settings.values.chatTurnTimeoutSec,
  });
  const runner = new Runner({ repos, verification, pool, timeZone: config.timeZone, log: log.child({ mod: "runner" }), memoryLlm: llm, consolidation, reflection, compaction: nightlyCompaction });
  settings.onChange((next, previous) => {
    setLogLevel(next.logLevel);
    for (const value of next.sensitiveValues) privacy.add(value);
    if (next.allowDangerousPlugins !== previous.allowDangerousPlugins) void mcp.refreshPolicies();
  });

  // ---- kernel: core services on the root context; channels arrive as plugins (§12.2.1) ----
  // A channel instance uses the web proxy according to its own proxy mode; a broken proxy never becomes direct egress.
  const channelDrivers = new ChannelDriverRegistry(
    channels,
    repos.channels,
    { route: (mode) => proxyRouter.route("channelsDefault", mode) },
    log.child({ mod: "channel-drivers" }),
    { actions, verifications: repos.verifications },
    // Native tools of running instances (e.g. `tg_manage_topic`), offered only in that instance's chats.
    executor,
  );
  const channelManager = new ChannelManager({ drivers: channelDrivers, repo: repos.channels, channels, log: log.child({ mod: "channels" }) });
  const playground = new Playground({ llm, repos, skills });
  const pluginWebhooks = new PluginWebhookRegistry();
  const kernel = createKernel(
    {
      db, repos, appConfig: config, runtimeSettings: settings, privacy, llm, fallback, tools: executor,
      channels, scheduler, tasks, log, secrets, playbooks, http, channelDrivers,
      pluginWebhooks, actionPort: port, goals,
    },
    log,
  );
  const plugins = createPluginManager(kernel, log.child({ mod: "plugins" }));
  pluginsRef = plugins;
  // Installed bundles import `@tgseek/sdk`, `cordis` and `zod`: all three must resolve to this process's own modules.
  registerHostVirtualModules();
  const pluginEngine = new PluginEngine({ dataDir: config.dataDir, manager: plugins, repos, log: log.child({ mod: "plugin-engine" }) });
  await pluginEngine.loadInstalled();
  const marketplace = new MarketplaceService(repos.settings, http, pluginEngine, log.child({ mod: "marketplace" }), { skills });
  const webAdminDeps: WebAdminDeps = {
    pluginEngine,
    pluginWebhooks,
    marketplace,
    channelDrivers,
    channelManager,
    skills,
    kb,
    kbIndex,
    kbImport,
    embeddingModel: () => multimodal.memoryEmbedder()?.model ?? null,
    kbMaxChunks: () => settings.values.kbMaxChunks,
    background,
    goals,
    playground,
    multimodal,
    proxyRouter,
    proxyTest: egressTest,
    consolidation,
    reflection,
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
    sandbox,
  };
  const webAdmin = new WebAdminServer(config.adminWeb, webAdminDeps, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys });

  // ---- lifecycle (PID 1 in the container: handle signals ourselves) -------------------
  let stopping = false;
  const stop = async (signal: string, exitCode = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    const started = performance.now();
    log.info("shutdown requested", { signal, inflight: tasks.size });
    const listener = webAdmin.stop();
    const backgroundDrain = background.drain(INFLIGHT_GRACE_MS);
    const goalsDrain = goals.drain(INFLIGHT_GRACE_MS);
    // Channels first: no new events arrive while the rest winds down.
    const stopped = channels.stopAll();
    const disposed = plugins.disposeAll();
    mcp.close();
    scheduler.stop();
    runner.stop();
    clearInterval(embeddingTimer);
    clearInterval(episodeTimer);
    embeddingShutdown.abort();
    fallback.stop();
    privacy.stop();
    pool.stop();
    const [drained, backgroundDrained, goalsDrained] = await Promise.all([tasks.drain(INFLIGHT_GRACE_MS), backgroundDrain, goalsDrain]);
    if (!backgroundDrained) log.warn("background tasks did not settle before shutdown");
    if (!goalsDrained) log.warn("goal wakeups did not settle before shutdown");
    if (!drained) {
      log.warn("in-flight work did not finish in time; aborting it", { remaining: tasks.size });
      shutdown.abort(new Error("shutdown"));
    }
    await Promise.race([Promise.allSettled([listener, stopped, disposed]), Bun.sleep(3_000)]);
    await proxyRouter.stop();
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
  const egress = proxyRouter.status();
  log.info("web access", {
    proxy: egress.kind === "none" ? "none" : `${egress.kind}://${egress.endpoint}`,
    broken: egress.broken || undefined,
    directAccess: egress.kind === "none" ? egress.directAccess : undefined,
    routing: egress.routing,
  });
  void mcp.start();
  fallback.start(); // first discovery shortly after start, then daily
  if (egress.kind !== "none" && !egress.broken) {
    void privacyReady.then(() =>
      checkWebProxy({
        fetchTrace: async (signal) => (await web.fetchDocument(PROXY_PROBE_URL, signal, { byOwner: true })).body,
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
  goals.start();
  runner.start();
  memoryIndexer.tick();
  embeddingTimer = setInterval(() => {
    memoryIndexer.tick();
    kbIndex.tick();
  }, 30_000);
  // The knowledge-base index is rebuilt from the files by content hash: what changed while the service was down is picked up here.
  tasks.spawn(async () => {
    for (const scopeKey of new Set([GLOBAL_SCOPE_KEY, ...repos.kb.documentScopes(), ...repos.settings.listChats().map((chat) => chat.scopeKey)])) {
      if (shutdown.signal.aborted) return;
      try {
        kbIndex.syncScope(scopeKey);
      } catch (err) {
        log.debug("knowledge base sync failed", { scopeKey, err });
      }
      await Bun.sleep(0); // one scope at a time, without holding the event loop
    }
    kbIndex.tick();
  });
  // Episodes: a lane that went quiet half an hour ago gets its record; the first pass waits for the start to settle.
  episodeTimer = setInterval(() => {
    tasks.spawn(async () => {
      const report = await episodeWriter.sweep();
      if (report.written > 0) log.debug("episodes written", { ...report });
    });
  }, EPISODE_SWEEP_MS);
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
