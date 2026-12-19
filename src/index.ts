import { BackgroundTaskManager } from "./agent/background";
import { chatBudget } from "./agent/context";
import { knownDisplayName } from "./agent/conversation";
import { GoalEngine } from "./goals/engine";
import { CommandRouter } from "./agent/commands";
import { startFreshContext } from "./agent/fresh-context";
import { InboundPipeline } from "./agent/inbound";
import { mediaJobsFor, mediaLimitKeys } from "./agent/media-jobs";
import { createApprovals, createSnapshotFor, registerCoreTools } from "./agent/wiring";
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
import { DigestService } from "./features/digest";
import { GroupRuleEngine } from "./features/group-rules";
import { ProfileInspector, slotSupportsVision } from "./features/profile-inspect";
import { ReminderService } from "./features/reminders";
import { VerificationService } from "./features/verify";
import { VERIFY_LIBRARY_KEY, VerifyPool } from "./features/verify-pool";
import { ActionTokenStore } from "./format/action-tokens";
import { createKernel } from "./kernel";
import { FallbackManager } from "./llm/fallback";
import { loadCatalogOverlay, MAX_CATALOG_RESPONSE_BYTES } from "./llm/model-catalog";
import { setLlmEgress } from "./llm/adapters/http";
import { effectiveEndpointCaps, noteEndpointUnsupported } from "./llm/endpoint-caps";
import { MultimodalClient } from "./llm/multimodal";
import { PluginMediaProviders } from "./llm/plugin-media";
import { rememberChatSearchDialect } from "./llm/search-dialects";
import { Playground } from "./llm/playground";
import { LlmRegistry } from "./llm/registry";
import { createPromiseCheck, SelfServiceGuide } from "./agent/self-service-guide";
import { AccessGuide } from "./agent/access-guide";
import { BudgetGuard } from "./agent/budget-guard";
import { BudgetExhaustedError, BudgetService } from "./llm/budget";
import { DecisionClient } from "./llm/decisions";
import { chatLocale, setDefaultLocale } from "./i18n";
import { containsRegisteredSecret, log, redact, setLogLevel, setLogViewRedactor } from "./logger";
import { mcpResourceImporter } from "./mcp/kb-importer";
import { McpManager } from "./mcp/manager";
import { activeConversations, ContextCompactor } from "./memory/compaction";
import { ConsolidationCoordinator } from "./memory/consolidator";
import { EpisodeRecall } from "./memory/episode-recall";
import { EPISODE_SWEEP_MS, EpisodeWriter } from "./memory/episodes";
import { KbImporter } from "./kb/import";
import { KbIndex } from "./kb/index";
import { KbSyncService } from "./kb/sync";
import { documentSlot } from "./kb/pdf";
import { KnowledgeBase } from "./memory/kb";
import { createLearning } from "./learning/wiring";
import { CuratedNotes } from "./memory/notes";
import { ProfileStore } from "./memory/profile";
import { proposeOwnerRule, registerRuleProposalActions, type RuleProposalDeps } from "./memory/proposals";
import { GlobalRuleWriter, modelCombiner } from "./memory/rule-merge";
import { MemoryIndexer, MemoryRecall } from "./memory/search";
import { SemanticIndex, SemanticRecall } from "./memory/semantic";
import { PlaybookRegistry, PlaybookRunner, type PlaybookRunnerDeps } from "./playbooks";
import {
  createHistoryReader, createMemoryBridge, createPluginManager, MarketplaceService, PluginEngine, PluginHooks, PluginLlmGateway, PluginScopes,
  PluginWebhookRegistry, registerHostVirtualModules, type PluginHost,
} from "./plugins";
import { PrivacyGuard } from "./privacy";
import { JobRunner } from "./scheduler/job-runner";
import { JobReviewer } from "./scheduler/review";
import { JobScheduler } from "./scheduler/jobs";
import { Runner } from "./scheduler/runner";
import { KeyfileError, SecretsVault } from "./secrets";
import { hardenProcess } from "./sandbox/harden";
import { SandboxRunner } from "./sandbox/runner";
import { SandboxJobManager } from "./sandbox/jobs";
import { TaskRecovery } from "./agent/recovery";
import { GLOBAL_SCOPE_KEY, instanceIdOfScope } from "./scope";
import { nativeSearchPolicy, RuntimeSettings } from "./settings";
import { SkillManager } from "./skills/manager";
import { createToolExecutor, registerSkillActions } from "./tools";
import { createPluginScopeTool } from "./tools/plugins";
import type { ToolServices } from "./tools/types";
import { ChatRateLimiter } from "./util/ratelimit";
import { TaskTracker } from "./util/tasks";
import { WebFetcher } from "./web/fetch";
import { SearchService } from "./web/search";
import { checkWebProxy, createEgressTester, EGRESS_TEST_TIMEOUT_MS, PROXY_PROBE_URL } from "./web/proxy-check";
import { ProxyRouter } from "./web/proxy-router";
import { SandboxEgress } from "./web/sandbox-proxy";
import { AdminConfigError, createPlaybookPreview, WebAdminServer, type WebAdminDeps } from "./web-admin";

const INFLIGHT_GRACE_MS = 10_000;

async function main(): Promise<void> {
  // First of all: sandbox commands run as this user, so this process's /proc entries are closed to them (SB-3).
  const hardened = hardenProcess();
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
  if (hardened.dumpable && process.platform === "linux") {
    log.warn("the service process stays dumpable; sandbox commands get no /proc", { reason: hardened.reason });
  }

  // ---- storage, master key, admin account -----------------------------------
  const { db, repos, schema } = openStorage(config);
  loadCatalogOverlay(repos.settings);
  const settings = new RuntimeSettings(repos.settings);
  setLogLevel(settings.logLevel);
  setDefaultLocale(settings.values.defaultLocale);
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
  llm.filesEndpointSupported = (providerId) => {
    const provider = repos.providers.get(providerId);
    return provider ? effectiveEndpointCaps(provider).files ?? undefined : undefined;
  };
  llm.onFilesUnsupported = (providerId) => noteEndpointUnsupported(repos, providerId, "files");
  // Daily model budgets: the registry refuses a request once one is used up, and the entry points ask first.
  const budget = new BudgetService({ usage: repos.usage, settings: () => settings.values, timeZone: config.timeZone });
  llm.budget = budget;
  const decisions = new DecisionClient({
    llm,
    resolveTarget: () => llm.resolveDecisionTarget(),
    budget,
    recordUsage: (ev) => repos.usage.record(ev),
  });
  // The operator's switch of each provider's own web search (DU-36), read per request.
  llm.nativeSearchPolicy = (providerId) => nativeSearchPolicy(settings.values.nativeSearchProviders, providerId);
  const budgetGuard = new BudgetGuard({
    budget,
    repos,
    port,
    ownerDms: (instanceId) => owners.dmScopes(instanceId),
    // Resolved lazily: the tracker of background work is created further down.
    tasks: { spawn: (fn, onError) => tasks.spawn(fn, onError) },
    log: log.child({ mod: "budget" }),
  });
  // Speech, transcription and image backends of running plugins (DU-31); the operator picks one per slot (`mediaPlugins`).
  const pluginMedia = new PluginMediaProviders();
  const multimodal = new MultimodalClient(llm, repos, log.child({ mod: "multimodal" }), {
    voice: () => settings.values.ttsVoice,
    plugins: pluginMedia,
    pluginFor: (kind) => settings.values.mediaPlugins[kind],
  });
  const fallback = new FallbackManager({
    repos,
    llm,
    log: log.child({ mod: "fallback" }),
    // Each owner reads the notice in the language of their own direct chat.
    notifyOwners: async (compose) => {
      await Promise.allSettled(owners.dmScopes().map((scope) => port.sendHtml(scope.key, compose(chatLocale(repos.settings, scope.key)), { record: false })));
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
    { load: () => repos.settings.get(VERIFY_LIBRARY_KEY), save: (json) => repos.settings.set(VERIFY_LIBRARY_KEY, json) },
  );
  const profiles = new ProfileInspector({
    llm,
    decisions,
    slotAvailable: (slot) => llm.describeSlot(slot) !== null,
    slotSupportsVision: (slot) => slotSupportsVision(repos.providers, slot),
    sessionKey: "profile-inspect",
    log: log.child({ mod: "profile-inspect" }),
  });
  const verification = new VerificationService(repos, port, pool, log.child({ mod: "verify" }), profiles);
  const executor = createToolExecutor(log.child({ mod: "tools" }));
  // Sandbox presets and member access are checked on each tool call.
  // Network access of sandbox commands follows the `sandbox` proxy route (a local forwarder; fail closed).
  const sandboxEgress = new SandboxEgress(proxyRouter, log.child({ mod: "sandbox-proxy" }));
  // A command sees, read-only, the scripts of the skills that are on in its conversation (SK-2); resolved at run time.
  const sandbox = new SandboxRunner({
    dataDir: config.dataDir, settings: () => settings.values, privacy, egress: sandboxEgress, skillScripts: (scopeKey) => skills.scriptsFor(scopeKey),
  });
  let pluginsRef: { status(): Array<{ id: string; name: string; active: boolean; source: string; category?: string }> } | undefined;
  let pluginScopesRef: PluginScopes | undefined;
  const background = new BackgroundTaskManager({
    llm,
    port,
    executor,
    privacy,
    log: log.child({ mod: "background" }),
    maxIterations: () => settings.values.bgMaxIterations,
    // Resolved lazily: `snapshotFor` is built once the goals and the knowledge-base index exist.
    snapshot: (ctx) => snapshotFor(ctx),
    lessons: (ctx, query) => learning.autonomousLessons(ctx, query),
    autonomous: (run) => learning.autonomous.runEnded(run),
    budget: budgetGuard,
    // Every task is a row with its steps (DT-1); one the stop cut off is marked interrupted at the next start.
    store: repos.durableTasks,
  });
  // Owner-only long-running sandbox jobs (SB-7): same launcher and limits as a command, rows in durable_tasks and sandbox_runs.
  const sandboxJobs = new SandboxJobManager({
    runner: sandbox,
    tasks: repos.durableTasks,
    runs: repos.sandboxRuns,
    port,
    scrub: (text) => privacy.hideServerDetails(text),
    log: log.child({ mod: "sandbox-jobs" }),
  });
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
  // Episodes and lessons are found by meaning as well as by words (RM-2); vectors are made off the reply path.
  const semanticIndex = new SemanticIndex({
    repos,
    embedder: () => multimodal.memoryEmbedder(embeddingShutdown.signal),
    scrub: redactOutbound,
    tasks,
    signal: embeddingShutdown.signal,
    log: log.child({ mod: "semantic-index" }),
  });
  semanticIndex.attach();
  const semanticRecall = new SemanticRecall({ repos, recall: memoryRecall });
  const episodeRecall = new EpisodeRecall({ repos, semantic: semanticRecall, mode: () => settings.values.episodeMode, timeZone: config.timeZone });
  const episodeWriter = new EpisodeWriter({
    repos,
    llm,
    // Episode summaries count toward the daily learning budget; past it an episode keeps its skeleton.
    summaryAvailable: () => llm.usable("fast") && learning.budget.allow(),
    mode: () => settings.values.episodeMode,
    onEpisode: (episode, turns) => learning.skillLifecycle.onEpisode(episode, turns),
    scrub: (text) => privacy.forModel(text, false),
    // Resolved lazily: the pipeline is built further down.
    busy: (laneKey) => inbound.scheduler.depth(laneKey) > 0,
    signal: shutdown.signal,
    log: log.child({ mod: "episodes" }),
  });
  let episodeTimer: ReturnType<typeof setInterval> | undefined;
  let stopLearning: (() => void) | undefined;
  // Knowledge base: the files stay the source of truth, the index follows them (hook on write, sync at start).
  const kbIndex = new KbIndex({
    repos,
    files: kb,
    embedder: () => multimodal.memoryEmbedder(embeddingShutdown.signal) ?? null,
    calibrator: memoryRecall.calibrator,
    scrub: (text) => privacy.forModel(text, false),
    maxChunks: () => settings.values.kbMaxChunks,
    ownersExempt: () => settings.values.budgetOwnersExempt,
    budgetStop: (subject) => {
      try {
        llm.budget?.assert(subject);
        return null;
      } catch (err) {
        if (err instanceof BudgetExhaustedError) return err.stop.kind;
        throw err;
      }
    },
    tasks,
    signal: embeddingShutdown.signal,
    log: log.child({ mod: "kb" }),
  });
  kb.onChange = (scopeKey, path, content, charge, deferIndex) => {
    try {
      if (content === null) kbIndex.remove(scopeKey, path);
      else if (!deferIndex) kbIndex.indexContent(scopeKey, path, content, charge ? { charge } : {});
    } catch (err) {
      // A full index leaves the file in place; the document row says why it is not searchable.
      log.debug("knowledge base file was not indexed", { scopeKey, path, err });
    }
    learning.onKbChange(scopeKey, path, content);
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
    lessons: (ctx, query) => learning.autonomousLessons(ctx, query),
    autonomous: (run) => learning.autonomous.runEnded(run),
    budget: budgetGuard,
  });
  // Reminders members set for themselves (`self_remind`): the stored note is posted back, no model runs.
  const reminders = new ReminderService({ repos, port, log: log.child({ mod: "reminders" }) });
  // Web search: a configured backend, or the chat model's own search; follows the web proxy policy.
  const search = new SearchService({
    settings: () => settings.values.search,
    nativeSearchPolicy: (providerId) => nativeSearchPolicy(settings.values.nativeSearchProviders, providerId),
    vault: secrets,
    llm,
    noteNativeSearch: (providerId, modelId, works) => repos.providers.noteNativeSearch(providerId, modelId, works),
    noteSearchDialect: (providerId, modelId, dialect) => rememberChatSearchDialect(repos.settings, providerId, modelId, dialect),
    route: () => proxyRouter.route("webAndPlugins"),
    scrub: redactOutbound,
  });
  const enabledPluginsFor = (scopeKey: string) => {
    if (!pluginsRef || !pluginScopesRef) return [];
    return pluginsRef.status()
      .filter((p) => p.active && p.source === "installed" && p.category !== "channel" && pluginScopesRef!.isEnabled(p.id, scopeKey))
      .map((p) => p.id);
  };
  const snapshotFor = createSnapshotFor({
    settings,
    sandbox,
    multimodal,
    vault: secrets,
    playbooks,
    goals,
    background,
    kb,
    kbIndex,
    search,
    activePlugins: () => pluginsRef?.status().filter((p) => p.active).length,
    enabledPluginsFor,
  });
  const services: ToolServices = {
    enabledPluginsFor,
    runtimeInfo: { startedAt, channels: () => channels.health() },
    repos,
    port,
    llm,
    fallback,
    admins,
    owners,
    verification,
    verifyPool: pool,
    auth,
    jobs: scheduler,
    skills,
    digest,
    web,
    search,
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
    semanticRecall,
    profileStore,
    kbIndex,
    kbImport,
    timeZone: config.timeZone,
  };
  // DU-111: reads a job against what its creator holds now; repairs only what a person applies.
  const jobReview = new JobReviewer({ repos, auth, owners, tools: executor, services: () => services, log: log.child({ mod: "job-review" }) });
  services.jobReview = jobReview;
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const mediaJobs = mediaJobsFor(repos, {
    concurrency: () => settings.values.mediaConcurrency,
    dailyLimit: (kind) => settings.values[mediaLimitKeys[kind]],
  });
  mediaJobs.register(actions);
  const mediaJobAdmin = mediaJobs as unknown as Partial<{ hasLive(id: string): boolean; cancelById(id: string): boolean }>;
  const ruleProposals: RuleProposalDeps = { repos, actions, port, log: log.child({ mod: "memory" }) };
  registerRuleProposalActions(ruleProposals);
  // A group that is not open to its members: one notice there, and the owners are asked who may talk.
  const accessGuide = new AccessGuide({ repos, actions, port, ownerDms: (instanceId) => owners.dmScopes(instanceId), log: log.child({ mod: "access" }),
    // The engine is made further down; a notice is only ever sent once the service runs.
    removeNoticeLater: (scopeKey, ids) => groupRules.removeNoticeLater(scopeKey, ids) });
  accessGuide.register();
  // The approval gate (V22-2): MCP tools on `askTools` and members' requests to the moderators (AD-6) run only once
  // someone who may decide presses Approve; the buttons are persisted tokens and survive a restart.
  const { approvals } = createApprovals({
    actions, db: repos.db, port, settings: repos.settings, auth, mcp, services: () => services, log,
    scrub: (text) => redactOutbound(redact(text)),
  });
  services.approvals = approvals;
  // Self-learning (v0.6.2): the ledger, lessons, the fact write path, the skill lifecycle, the post-turn pipeline and
  // the reflection. "Available" means a request can be served, by the slot's own model or by its stand-in (`SLOT_FALLBACKS`).
  const learning = createLearning({
    repos,
    llm,
    decisions,
    slotAvailable: (slot) => llm.usable(slot),
    searchAvailable: () => search.status().provider !== null,
    settings,
    port,
    actions,
    owners,
    auth,
    kb,
    skills,
    scripts: sandbox,
    executor,
    // Counted against the conversation the lessons belong to, under a short wait: words alone when it runs out.
    lessonSimilarities: (candidates, text) =>
      semanticRecall.lessonSimilarities({ candidates, query: text, subject: { scopeKey: candidates[0]?.scopeKey ?? null }, embedBudgetMs: 3000 }),
    recall: (query) => memoryRecall.recall(query),
    // A rule picked up from an owner's direct chat is only a proposal until the owner pins it.
    onOwnerRule: (memory, turn) => {
      if (!turn.callerId) return;
      tasks.spawn(() => proposeOwnerRule(ruleProposals, turn.scopeKey, turn.callerId!, memory));
    },
    tasks,
    timeZone: config.timeZone,
    scrub: redactOutbound,
    forModel: (text, isOwnerDm) => privacy.forModel(text, isOwnerDm),
    signal: shutdown.signal,
    log,
  });
  // An owner's global rules merge themselves when they are full (DU-96), recorded in the ledger with undo.
  const ruleWriter = new GlobalRuleWriter({
    repos,
    ledger: learning.ledger,
    combine: modelCombiner(llm, () => llm.usable("fast"), shutdown.signal),
    // A merged text that redaction would change (a secret, a server detail) is not kept.
    scrub: (text) => redactOutbound(redact(text)),
  });
  services.ruleWriter = ruleWriter;
  ruleProposals.writer = ruleWriter;
  const selfService = new SelfServiceGuide({
    settings: repos.settings, actions, port, ownerDms: (id) => owners.dmScopes(id), log: log.child({ mod: "selfService" }),
  });
  selfService.register();
  services.selfService = selfService;
  services.promiseCheck = createPromiseCheck({
    settings: repos.settings, llm, decisions, signal: shutdown.signal, scrub: (text) => privacy.forModel(text, false),
    available: () => llm.servingSlot("fast") === "fast" && llm.usable("fast"),
    allow: () => learning.budget.allow(),
  });
  // The vault, sandbox and skill tools; MCP, plugins and channel drivers add theirs once they start.
  registerCoreTools(executor, { vault: secrets, sandbox, jobs: sandboxJobs, skills, actions, settings });
  // Restart recovery (DT-1, P6): what the stop cut off is interrupted now, before anything new starts; its chats are
  // told once the channels are up, with a "Run again" button bound to whoever started it.
  const recovery = new TaskRecovery({
    tasks: repos.durableTasks,
    runs: repos.sandboxRuns,
    settings: repos.settings,
    port,
    actions,
    owners,
    auth,
    background,
    jobs: sandboxJobs,
    scheduled: scheduler,
    services: () => services,
    log: log.child({ mod: "recovery" }),
  });
  recovery.markInterrupted();
  recovery.register();
  // A channel that comes up later (or again) gets its waiting notices at once (`poke` does nothing before `start`).
  channels.onStarted(() => recovery.poke());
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
    chats: repos.settings,
    pluginEnabledIn: (pluginId, scopeKey) => pluginScopes.isEnabled(pluginId, scopeKey),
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
    snapshot: snapshotFor,
    lessons: (ctx, query) => learning.autonomousLessons(ctx, query),
    autonomous: (run) => learning.autonomous.runEnded(run),
    budget: budgetGuard,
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
      await learning.autoExtract.extractSegment(segment, signal);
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
            (scopeKey) => {
              const chat = repos.settings.getChat(scopeKey);
              return chatBudget(repos.providers, chat?.contextBudget, settings.values.contextBudget, chat?.modelOverride);
            },
            shutdown.signal,
          );
          if (done > 0) log.info("nightly compaction done", { conversations: done });
        },
        (err) => log.warn("nightly compaction failed", { err }),
      );
    },
  };
  // What plugins hang on the conversation flow (SDK 2.2): where each is switched on, the readers of messages and
  // member events, slash commands, and the narrow services the plugin runtime reaches the core through.
  const pluginScopes = new PluginScopes(repos.pluginScopes);
  pluginScopesRef = pluginScopes;
  const pluginHooks = new PluginHooks({ scopes: pluginScopes, log: log.child({ mod: "plugin-hooks" }) });
  const kbSync = new KbSyncService({ repos, importer: kbImport, files: kb, tasks, log: log.child({ mod: "kb-sync" }), signal: shutdown.signal });
  // The core's own source: the resources of an MCP server the operator switched them on for.
  kbSync.registerCoreImporter(mcpResourceImporter(mcp));
  const pluginHost: PluginHost = {
    scopes: pluginScopes,
    hooks: pluginHooks,
    port,
    actions,
    llm: new PluginLlmGateway({ llm, usage: repos.usage, plugins: repos.plugins, timeZone: config.timeZone, forModel: (text) => privacy.forModel(text, false) }),
    history: createHistoryReader(repos.messages),
    memory: createMemoryBridge({ recall: (query) => memoryRecall.recall(query), writer: learning.autoExtract }),
    learning: learning.pipeline,
    skills,
    search,
    kbImporters: kbSync,
    media: pluginMedia,
  };
  const commands = new CommandRouter({ repos, port, profiles: profileStore, hooks: pluginHooks, scrub: redactOutbound, log: log.child({ mod: "commands" }),
    stopTurn: (scope, callerId, threadId) => inbound.stopTurn(scope, callerId, threadId),
    freshContext: (scope, callerId, threadId) => startFreshContext(repos, scope, callerId, threadId),
    skills,
  });
  const groupRules = new GroupRuleEngine({ repos, port, admins, isOwner: (instanceId, userId) => auth.isOwner(instanceId, userId), log: log.child({ mod: "rules" }) });
  const inbound = new InboundPipeline({
    timeZone: config.timeZone,
    repos,
    port,
    commands,
    hooks: pluginHooks,
    accessGuide,
    rules: groupRules,
    budget: budgetGuard,
    llm,
    decisions,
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
    lessons: learning.lessons,
    semantic: semanticRecall,
    episodeRecall,
    learning: learning.pipeline,
    goals,
    notes,
    runtime: (opts) => ({
      version: APP_VERSION,
      model: llm.describeSlot("chat", opts?.modelOverride),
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
  verification.onMemberPassed = (scopeKey, userId) => inbound.memberVerified(scopeKey, userId);
  const runner = new Runner({ repos, verification, pool, timeZone: config.timeZone, log: log.child({ mod: "runner" }), memoryLlm: llm, consolidation, reflection: learning.reflection, learning, compaction: nightlyCompaction, sandboxJobs, pruneTemporary: now => sandbox.files.pruneTemporary(now), groupRules });
  settings.onChange((next, previous) => {
    setLogLevel(next.logLevel);
    setDefaultLocale(next.defaultLocale);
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
  const channelManager = new ChannelManager({ drivers: channelDrivers, repo: repos.channels, channels, settings: repos.settings, log: log.child({ mod: "channels" }) });
  const playground = new Playground({ llm, repos, skills });
  const pluginWebhooks = new PluginWebhookRegistry();
  const kernel = createKernel(
    {
      db, repos, appConfig: config, runtimeSettings: settings, privacy, llm, fallback, tools: executor,
      channels, scheduler, tasks, log, secrets, playbooks, http, channelDrivers,
      pluginWebhooks, actionPort: port, goals, pluginHost,
    },
    log,
  );
  const plugins = createPluginManager(kernel, log.child({ mod: "plugins" }));
  pluginsRef = plugins;
  // Installed bundles import `@tgseek/sdk`, `cordis` and `zod`: all three must resolve to this process's own modules.
  registerHostVirtualModules();
  const pluginEngine = new PluginEngine({
    dataDir: config.dataDir,
    manager: plugins,
    repos,
    channelDrivers,
    log: log.child({ mod: "plugin-engine" }),
    // An uninstalled plugin is switched on nowhere; with its data purged, the sources its importers filled go too
    // (the documents they delivered stay in the knowledge base until the operator removes them).
    onUninstalled: (id, purgedData) => {
      pluginScopes.purge(id);
      if (purgedData) for (const source of repos.kbSources.listForPlugin(id)) repos.kbSources.delete(source.id);
    },
  });
  await pluginEngine.loadInstalled();
  // A moderator switches a running feature plugin on or off in their own conversation; a channel plugin has no such switch.
  executor.register(createPluginScopeTool({
    scopes: pluginScopes,
    running: () =>
      plugins.status().flatMap((status) => {
        const permissions = pluginEngine.manifestOf(status.id)?.permissions;
        if (!status.active || status.source !== "installed" || status.category === "channel" || !permissions) return [];
        const uses = [...permissions.automation.filter((entry) => !entry.startsWith("command:")), ...permissions.storage.filter((entry) => entry === "chat-history" || entry === "memory")];
        return [{ id: status.id, name: status.name, description: status.description, uses }];
      }),
  }));
  const marketplace = new MarketplaceService(repos.settings, http, pluginEngine, log.child({ mod: "marketplace" }), { skills });
  // The command menu a platform shows follows the plugins: the core's own commands, and those of plugins that are on
  // by default or switched on in a conversation of that channel instance. Sent only when it changed.
  const publishedMenus = new Map<string, string>();
  let menuTimer: ReturnType<typeof setTimeout> | undefined;
  const publishCommandMenus = () => {
    for (const adapter of channels.list()) {
      const { port: channelPort, instanceId } = adapter;
      if (!channelPort.setCommands || !adapter.isRunning()) continue;
      const offered = (pluginId: string) =>
        pluginScopes.defaultFor(pluginId) || pluginScopes.enabledOverrides(pluginId).some((scopeKey) => scopeKey.startsWith(`${instanceId}:`));
      const menu = commands.menu(settings.values.defaultLocale, offered);
      const fingerprint = JSON.stringify(menu);
      if (publishedMenus.get(instanceId) === fingerprint) continue;
      publishedMenus.set(instanceId, fingerprint);
      void channelPort.setCommands(menu).catch((err) => {
        publishedMenus.delete(instanceId);
        log.debug("publishing the command menu failed", { instanceId, err });
      });
    }
  };
  const scheduleCommandMenus = () => {
    clearTimeout(menuTimer);
    menuTimer = setTimeout(publishCommandMenus, 2_000);
    menuTimer.unref?.();
  };
  pluginHooks.onCommandsChanged(scheduleCommandMenus);
  pluginScopes.onChange(scheduleCommandMenus);
  // A channel instance that starts later gets its menu on the next round.
  const menuInterval = setInterval(publishCommandMenus, 5 * 60_000);
  menuInterval.unref?.();
  const webAdminDeps: WebAdminDeps = {
    fetchCatalogText: (url) => web.fetchJsonText(url, { byOwner: true, maxBytes: MAX_CATALOG_RESPONSE_BYTES }),
    budget,
    verifyPool: pool,
    tools: executor,
    pluginEngine,
    pluginWebhooks,
    marketplace,
    channelDrivers,
    channelManager,
    pluginScopes,
    pluginHooks,
    pluginLlm: pluginHost.llm,
    kbSync,
    skills,
    kb,
    kbIndex,
    kbImport,
    embeddingModel: () => multimodal.memoryEmbedder()?.model ?? null,
    kbMaxChunks: () => settings.values.kbMaxChunks,
    recordEpisodes: () => episodeWriter.sweep({ force: true }),
    background,
    ...(mediaJobAdmin.hasLive && mediaJobAdmin.cancelById ? { mediaJobs: mediaJobAdmin as { hasLive(id: string): boolean; cancelById(id: string): boolean } } : {}),
    sandboxJobs,
    goals,
    playground,
    multimodal,
    proxyRouter,
    proxyTest: egressTest,
    consolidation,
    reflection: learning.reflection,
    learning,
    repos,
    owners,
    search,
    pairing,
    runtimeSettings: settings,
    port,
    actions,
    llm,
    fallback,
    runtimeInfo: { startedAt, channels: () => channels.health() },
    plugins,
    jobs: scheduler,
    jobReview,
    timeZone: config.timeZone,
    previewJob: createPlaybookPreview(playbookRunnerDeps),
    playbooks,
    secrets,
    mcp,
    approvals,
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
    recovery.stop();
    // A running job is ended; its row stays running, so the next start marks it interrupted (P6).
    const jobsStopped = sandboxJobs.shutdown();
    const goalsDrain = goals.drain(INFLIGHT_GRACE_MS);
    // Channels first: no new events arrive while the rest winds down.
    const stopped = channels.stopAll();
    const disposed = plugins.disposeAll();
    mcp.close();
    scheduler.stop();
    runner.stop();
    reminders.stop();
    clearInterval(embeddingTimer);
    clearInterval(episodeTimer);
    clearInterval(menuInterval);
    clearTimeout(menuTimer);
    kbSync.stop();
    stopLearning?.();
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
    await Promise.race([Promise.allSettled([listener, stopped, disposed, jobsStopped]), Bun.sleep(3_000)]);
    await sandboxEgress.stop();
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
  // Channel drivers are plugins: the interrupted tasks' chats are reachable from here on (retried with backoff, and whenever a channel starts).
  recovery.start();
  kbSync.start();
  scheduleCommandMenus();
  scheduler.start();
  goals.start();
  reminders.start();
  runner.start();
  stopLearning = learning.start();
  memoryIndexer.tick();
  semanticIndex.tick();
  embeddingTimer = setInterval(() => {
    memoryIndexer.tick();
    semanticIndex.tick();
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
