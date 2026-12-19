/**
 * Builds the learning services in the one order they depend on each other,
 * for `src/index.ts`, the real-process tests and the prompt evaluation:
 * ledger → budget → lessons → fact write path → skill lifecycle → owner
 * preferences → post-turn pipeline → reflection.
 *
 * Nothing here decides a permission: the services only record what was
 * learned and hand prompt text to turns that are already authorized.
 */
import type { AuthService, OwnerDirectory } from "../auth";
import type { ActionPort } from "../channels/action-port";
import type { Repos } from "../db/repo";
import { LEDGER_PENDING_MS } from "../db/repo/learning-events";
import { LESSON_RETIRED_RETENTION_MS, type Lesson } from "../db/repo/lessons";
import type { ActionTokenStore } from "../format/action-tokens";
import { t } from "../i18n";
import type { DecisionPort } from "../llm/decisions";
import type { LlmClient, ModelSlotName } from "../llm/types";
import { redact, type Logger } from "../logger";
import { AutoExtractService, type AutoExtractDeps } from "../memory/auto-extract";
import type { KnowledgeBase } from "../memory/kb";
import { GLOBAL_SCOPE_KEY, parseScopeKey } from "../scope";
import type { RuntimeSettingsValues, SearchSettings } from "../settings";
import type { SkillManager } from "../skills/manager";
import type { ToolExecutor } from "../tools/executor";
import type { ToolContext } from "../tools/types";
import type { TaskTracker } from "../util/tasks";
import { AutonomousLearning } from "./autonomous";
import type { EnvironmentCapabilities } from "./environment";
import { LearningLedger } from "./ledger";
import { LESSONS_FILE, LessonStore } from "./lessons";
import { LearningPipeline } from "./pipeline";
import { PreferenceLearner } from "./preferences";
import { ReflectionService } from "./reflection";
import { LearningBudget, personOriginOf, type CreatorCheck } from "./safety";
import { SkillLifecycle, type SkillLifecycleDeps } from "./skills";

/** How often the early-reflection check runs. */
export const SIGNAL_CHECK_MS = 5 * 60_000;

export interface LearningWiringDeps {
  repos: Repos;
  llm: LlmClient;
  decisions?: DecisionPort;
  /** Whether a request on the slot can be served (by its own model or a stand-in). */
  slotAvailable: (slot: ModelSlotName) => boolean;
  settings: { readonly values: RuntimeSettingsValues };
  port: Pick<ActionPort, "sendHtml">;
  actions?: Pick<ActionTokenStore, "issue" | "registerKind">;
  /** Owner direct chats for the notices, and who is an owner (the creator of an autonomous run is looked up again). */
  owners: Pick<OwnerDirectory, "dmScopes" | "isOwner">;
  /** What the creator of an autonomous run may do in a conversation right now. */
  auth: Pick<AuthService, "capabilitiesFor">;
  kb?: Pick<KnowledgeBase, "read" | "write">;
  skills: SkillManager;
  /** The owner's sandbox workspace, where a skill draft reads the scripts the work wrote and ran (SK-3). */
  scripts?: SkillLifecycleDeps["scripts"];
  executor: Pick<ToolExecutor, "has" | "visibleNames" | "onFailure" | "schemaVersion"> & Partial<Pick<ToolExecutor, "specs">>;
  /**
   * Whether a web search could run right now. Absent: judged from the search settings (a backend that is chosen and has
   * what it needs); the provider's own search is not counted, so nothing is retired on a guess.
   */
  searchAvailable?: () => boolean;
  /** Lessons that mean nearly the same by the embedding index (DU-97); without it, word overlap alone. */
  lessonSimilarities?: (candidates: readonly Lesson[], text: string) => Promise<Map<number, number>>;
  recall?: AutoExtractDeps["recall"];
  onOwnerRule?: AutoExtractDeps["onOwnerRule"];
  tasks: TaskTracker;
  timeZone: string;
  /** Redaction something learned must pass unchanged (server details, sensitive values). */
  scrub: (text: string) => string;
  /** Redaction of prompt text for a turn (`PrivacyGuard.forModel`). */
  forModel?: (text: string, isOwnerDm: boolean) => string;
  signal?: AbortSignal;
  log: Logger;
  now?: () => number;
}

export interface Learning {
  ledger: LearningLedger;
  budget: LearningBudget;
  lessons: LessonStore;
  autoExtract: AutoExtractService;
  skillLifecycle: SkillLifecycle;
  preferences: PreferenceLearner;
  pipeline: LearningPipeline;
  /** Goal runs, scheduled agent jobs and background tasks: their outcome and what they may teach (LN-1). */
  autonomous: AutonomousLearning;
  reflection: ReflectionService;
  /** Whether a conversation learns at all (its own switch; default on). */
  enabledFor(scopeKey: string): boolean;
  /** The lessons section of an autonomous run (a goal wakeup, a background task, an agent job). */
  autonomousLessons(ctx: ToolContext, query: string, semantic?: ReadonlyMap<number, number>): string | null;
  /** Async variant that resolves semantic lesson similarities before selecting lessons for an autonomous run. */
  autonomousLessonsAsync(ctx: ToolContext, query: string): Promise<string | null>;
  /** Knowledge-base file hook: an edit of `global/LESSONS.md` is taken over. */
  onKbChange(scopeKey: string, path: string, content: string | null): void;
  /** Daily housekeeping: retention, skill retirement, the weekly summary. Never throws. */
  nightly(now?: number): void;
  /** Registers the buttons and the tool-failure listener, reconciles `LESSONS.md` and starts the signal check. Returns the stop function. */
  start(): () => void;
}

/** Whether the search settings name a backend that has what it needs (an address, a key or a plugin). */
function searchConfigured(search: SearchSettings | undefined): boolean {
  if (!search) return false;
  if (search.mode !== "auto" && search.mode !== "backend") return false;
  if (search.backend === "searxng") return search.baseUrl !== null;
  if (search.backend === "plugin") return search.plugin !== null;
  return search.backend !== null && search.secret !== null;
}

/** An error that points at a bug in this service rather than at a provider that failed. */
function isProgrammerError(err: unknown): boolean {
  return err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError || err instanceof SyntaxError;
}

export function createLearning(deps: LearningWiringDeps): Learning {
  const { repos, llm, settings, skills, log } = deps;
  const now = deps.now ?? Date.now;
  const values = () => settings.values;
  const enabledFor = (scopeKey: string) => scopeKey === GLOBAL_SCOPE_KEY || repos.settings.getChat(scopeKey)?.learningEnabled !== false;

  const ledger = new LearningLedger({
    repos,
    ownerScopes: () => deps.owners.dmScopes(),
    port: deps.port,
    actions: deps.actions,
    weeklySummary: () => values().learningWeeklySummary,
    log: log.child({ mod: "learning" }),
    now,
  });
  const budget = new LearningBudget({
    usage: repos.usage,
    limit: () => values().learningDailyTokens,
    timeZone: deps.timeZone,
    onExhausted: ({ limit }) => {
      log.info("the daily learning budget is used up; learning pauses until tomorrow", { limit });
      void ledger.notice((locale) => t(locale, "learning.budget.exhausted", { limit }));
    },
    now,
  });
  const lessons = new LessonStore({
    enabledFor,
    repos,
    ledger,
    mode: () => values().lessonLearningMode,
    kb: deps.kb,
    scrub: deps.scrub,
    toolExists: (name) => deps.executor.has(name),
    toolVersion: (name, scopeKey) => deps.executor.schemaVersion(name, scopeKey),
    similarities: deps.lessonSimilarities,
    skillExists: (id) => skills.get(id) !== null,
    environmentCapabilities: (): EnvironmentCapabilities => ({
      sandboxEnabled: values().sandboxEnabled === true,
      sandboxMode: values().sandboxMode,
      searchAvailable: deps.searchAvailable ? deps.searchAvailable() : searchConfigured(values().search),
      activeTools: new Set(deps.executor.specs?.().map((spec) => spec.name) ?? []),
    }),
    log: log.child({ mod: "lessons" }),
    now,
  });
  const autoExtract = new AutoExtractService({
    repos,
    llm,
    decisions: deps.decisions,
    slotAvailable: deps.slotAvailable,
    enabled: () => values().factLearningMode !== "off",
    mode: () => values().factLearningMode,
    ledger,
    recall: deps.recall,
    onOwnerRule: deps.onOwnerRule,
    tasks: deps.tasks,
    log: log.child({ mod: "auto-extract" }),
    scrub: deps.scrub,
    signal: deps.signal,
  });
  const skillLifecycle = new SkillLifecycle({
    enabledFor,
    repos,
    skills,
    ledger,
    llm,
    slotAvailable: deps.slotAvailable,
    budget,
    mode: () => values().learningMode,
    autonomousEnabled: () => values().autonomousLearningEnabled,
    tasks: deps.tasks,
    scrub: deps.scrub,
    ...(deps.scripts ? { scripts: deps.scripts } : {}),
    log: log.child({ mod: "skill-lifecycle" }),
    signal: deps.signal,
    now,
  });
  repos.learningEvents.reconcileExpiredDrafts();
  skills.onProposal = (input, result) => skillLifecycle.onProposal(input, result);
  skills.onDraftResolved = (draft, status, applied) => skillLifecycle.onDraftResolved(draft, status, applied);
  skills.lessonsFor = (skillId, scopeKey) => lessons.forSkill(skillId, scopeKey);
  skills.onRollback = (skillId, revisionId) => skillLifecycle.onRollback(skillId, revisionId);
  const preferences = new PreferenceLearner({
    repos,
    ledger,
    mode: () => values().preferenceLearningMode,
    scrub: deps.scrub,
    log: log.child({ mod: "preferences" }),
    now,
  });
  const pipeline = new LearningPipeline({
    enabledFor,
    repos,
    llm,
    slotAvailable: deps.slotAvailable,
    autoExtract,
    lessons,
    skills: skillLifecycle,
    budget,
    settings: values,
    tasks: deps.tasks,
    scrub: deps.scrub,
    log: log.child({ mod: "learning" }),
    signal: deps.signal,
    now,
  });
  // What the creator of an autonomous run is now, from the owner directory and the access rules (never from the run's record).
  const creator: CreatorCheck = async (scopeKey, userId) => {
    const scope = parseScopeKey(scopeKey);
    if (!scope) return null;
    const isOwner = deps.owners.isOwner(scope.instanceId, userId);
    const caps = isOwner ? new Set<string>() : await deps.auth.capabilitiesFor(userId, scope);
    return personOriginOf({ isOwner, caps, scope, userId });
  };
  const autonomous = new AutonomousLearning({
    repos,
    llm,
    slotAvailable: deps.slotAvailable,
    lessons,
    skills: skillLifecycle,
    budget,
    settings: () => ({ autonomousLearningEnabled: values().autonomousLearningEnabled, lessonLearningMode: values().lessonLearningMode }),
    learningEnabled: enabledFor,
    creator,
    tasks: deps.tasks,
    scrub: deps.scrub,
    log: log.child({ mod: "autonomous-learning" }),
    signal: deps.signal,
    now,
  });
  const reflection = new ReflectionService({
    repos,
    llm,
    slotAvailable: deps.slotAvailable,
    lessons,
    preferences,
    skillLifecycle,
    skills,
    budget,
    creator,
    learningEnabled: enabledFor,
    settings: values,
    timeZone: deps.timeZone,
    tasks: deps.tasks,
    log: log.child({ mod: "reflection" }),
    scrub: deps.scrub,
    signal: deps.signal,
    now,
  });

  const AUTONOMOUS_SEMANTIC_TTL_MS = 10 * 60_000;
  const AUTONOMOUS_SEMANTIC_CACHE_MAX = 64;
  const semanticCache = new Map<string, { at: number; scores: ReadonlyMap<number, number> }>();
  /** One lookup per key at a time: the warm-up of a synchronous run and an awaited run share it. */
  const semanticInFlight = new Map<string, Promise<ReadonlyMap<number, number> | undefined>>();
  const cacheKeyOf = (scope: { scopeKey: string; callerId: string | null; includeGlobal: boolean }, candidates: readonly Lesson[], query: string) =>
    `${scope.scopeKey}\n${scope.callerId ?? ""}\n${scope.includeGlobal ? 1 : 0}\n${candidates.map((l) => `${l.id}:${l.updatedAt}`).join(",")}\n${query}`;
  const rememberSemantic = (key: string, scores: ReadonlyMap<number, number>) => {
    const at = now();
    for (const [k, v] of semanticCache) if (at - v.at >= AUTONOMOUS_SEMANTIC_TTL_MS) semanticCache.delete(k);
    if (semanticCache.size >= AUTONOMOUS_SEMANTIC_CACHE_MAX) semanticCache.delete(semanticCache.keys().next().value as string);
    semanticCache.set(key, { at, scores });
  };
  const cachedScores = (key: string): ReadonlyMap<number, number> | undefined => {
    const hit = semanticCache.get(key);
    return hit && now() - hit.at < AUTONOMOUS_SEMANTIC_TTL_MS ? hit.scores : undefined;
  };
  /**
   * Looks the candidates up by meaning, once per key at a time. A provider that fails leaves the words alone to decide
   * (`undefined`); a failure that points at a bug here is logged as a warning, not hidden at debug level.
   */
  const lookupSemantic = (
    scope: { scopeKey: string }, candidates: readonly Lesson[], query: string, key: string,
  ): Promise<ReadonlyMap<number, number> | undefined> => {
    const running = semanticInFlight.get(key);
    if (running) return running;
    const lookup = Promise.resolve().then(async () => {
      try {
        const scores = await deps.lessonSimilarities!(candidates, query);
        if (!deps.signal?.aborted) rememberSemantic(key, scores);
        return scores as ReadonlyMap<number, number>;
      } catch (err) {
        if (!deps.signal?.aborted) {
          log[isProgrammerError(err) ? "warn" : "debug"]("autonomous semantic lesson lookup failed", { scopeKey: scope.scopeKey, err });
        }
        return undefined;
      } finally {
        semanticInFlight.delete(key);
      }
    });
    semanticInFlight.set(key, lookup);
    return lookup;
  };
  /** What a synchronous run can use now; the lookup it starts is for the next run of the same kind. */
  const cachedSemantic = (scope: { scopeKey: string; callerId: string | null; includeGlobal: boolean }, query: string): ReadonlyMap<number, number> | undefined => {
    if (!deps.lessonSimilarities || !query.trim()) return undefined;
    const candidates = lessons.candidatesFor(scope);
    if (candidates.length === 0) return undefined;
    const key = cacheKeyOf(scope, candidates, query);
    const hit = cachedScores(key);
    if (hit) return hit;
    if (!semanticInFlight.has(key) && !deps.signal?.aborted) {
      // Tracked, so a shutdown waits for it; a bug in the lookup is reported by `lookupSemantic`, not swallowed here.
      deps.tasks.spawn(() => lookupSemantic(scope, candidates, query, key), (err) => log.warn("autonomous semantic lesson warm-up failed", { scopeKey: scope.scopeKey, err }));
    }
    return undefined;
  };
  const autonomousLessons = (ctx: ToolContext, query: string, semantic?: ReadonlyMap<number, number>): string | null => {
    try {
      const scope = { scopeKey: ctx.scope.key, callerId: ctx.caller.id, includeGlobal: ctx.caller.isOwner };
      const picked = lessons.forTurn({
        ...scope, query,
        tools: deps.executor.visibleNames(ctx),
        semantic: semantic ?? cachedSemantic(scope, query),
        now: now(),
      });
      if (!picked.section) return null;
      const clean = redact(picked.section);
      return deps.forModel ? deps.forModel(clean, ctx.isOwnerDm) : clean;
    } catch (err) {
      log.warn("loading lessons for an autonomous run failed", { scopeKey: ctx.scope.key, err });
      return null;
    }
  };
  const autonomousLessonsAsync = async (ctx: ToolContext, query: string): Promise<string | null> => {
    let semantic: ReadonlyMap<number, number> | undefined;
    if (deps.lessonSimilarities && query.trim()) {
      const scope = { scopeKey: ctx.scope.key, callerId: ctx.caller.id, includeGlobal: ctx.caller.isOwner };
      const candidates = lessons.candidatesFor(scope);
      if (candidates.length > 0) {
        const key = cacheKeyOf(scope, candidates, query);
        semantic = cachedScores(key) ?? await lookupSemantic(scope, candidates, query, key);
      }
    }
    return autonomousLessons(ctx, query, semantic);
  };

  return {
    ledger, budget, lessons, autoExtract, skillLifecycle, preferences, pipeline, autonomous, reflection, enabledFor,
    autonomousLessons,
    autonomousLessonsAsync,
    onKbChange(scopeKey, path, content) {
      if (scopeKey !== GLOBAL_SCOPE_KEY || path !== LESSONS_FILE) return;
      try {
        lessons.onFileChanged(content);
      } catch (err) {
        log.warn("an edit of LESSONS.md was not taken over", { err });
      }
    },
    nightly(at = now()) {
      try {
        const outcomes = repos.outcomes.prune(at);
        const ledgerPruned = { lapsed: ledger.lapse(LEDGER_PENDING_MS, at), deleted: repos.learningEvents.prune(at) };
        const lessonsPurged = repos.lessons.purgeRetired(at - LESSON_RETIRED_RETENTION_MS);
        const skillsRetired = skillLifecycle.retireStale(at);
        const care = lessons.care(at);
        if (outcomes || ledgerPruned.lapsed || ledgerPruned.deleted || lessonsPurged || skillsRetired || care.retired || care.stamped) {
          log.info("learning housekeeping done", { outcomes, ...ledgerPruned, lessonsPurged, skillsRetired, lessonsRetired: care.retired, lessonsStamped: care.stamped });
        }
      } catch (err) {
        log.warn("learning housekeeping failed", { err });
      }
      deps.tasks.spawn(
        () => ledger.weeklySummary(at),
        (err) => log.warn("the weekly learning summary failed", { err }),
      );
    },
    start() {
      const unregister = ledger.registerActions();
      deps.executor.onFailure((failure) => reflection.recordToolError(failure));
      lessons.reconcileMirror();
      const timer = setInterval(() => reflection.checkSignals(), SIGNAL_CHECK_MS);
      return () => {
        clearInterval(timer);
        deps.executor.onFailure(null);
        unregister();
      };
    },
  };
}
