/**
 * Web Admin API of the v0.4.0 agent core: channel instances, the layered
 * persona, `SKILL.md` skills, MCP servers, live logs, proxy status and the
 * test playground. Every route here sits behind the admin session, CSRF and
 * setup gates of `server.ts`; `handleAgentApi` returns null for paths it does
 * not own so `routes.ts` can carry on.
 */
import { z } from "zod";
import { HHMM_RE } from "../util/time";
import type { BackgroundTaskManager } from "../agent/background";
import { GOAL_STATUSES, MAX_GOAL_KEYWORD_CHARS, MAX_GOAL_KEYWORDS, MAX_GOAL_STATE_BYTES, type Goal, type GoalRun } from "../db/repo/goals";
import { GOAL_CRITERIA_MAX, GOAL_OBJECTIVE_MAX, GOAL_TITLE_MAX, GoalError, MAX_GOAL_CADENCE_MIN, type GoalEngine } from "../goals/engine";
import { ChannelManagerError, type ChannelManager } from "../channels/manager";
import { errorText, LocalizedError, msg, t, type Msg } from "../i18n";
import { PROXY_MODES } from "../db/repo/channels";
import { ENDED_ARCHIVE_MS } from "../db/repo/jobs";
import type { Repos } from "../db/repo";
import { SKILL_DRAFT_STATUSES } from "../db/repo/skill-evolution";
import { DEFAULT_PERSONA_LAYERS, loadPersona, MAX_PERSONA_LAYER_CHARS, mergePersona, overrideOf, personaOverrideSchema, renderPersona, resetPersona, savePersona } from "../llm/persona";
import { PlaygroundError, type Playground } from "../llm/playground";
import { LlmError } from "../llm/types";
import { isLogLevel, matchesLogFilter, recentLogs, redact, subscribeLogs, type LogEntry, type LogFilter } from "../logger";
import { McpManagerError, type McpManager } from "../mcp/manager";
import { MCP_TRANSPORTS, mcpServerPatchSchema, STDIO_COMMANDS } from "../mcp/types";
import type { SessionEventsRepo } from "../db/repo/session-events";
import { TRACE_KINDS } from "../db/repo/traces";
import { KnowledgeBaseError, type KnowledgeBase } from "../memory/kb";
import { requestLocale } from "./auth";
import { handleKbApi, type KbApiDeps } from "./kb-routes";
import type { ReflectionService } from "../learning/reflection";
import type { RetirementNotice } from "../plugins/retired";
import { ADMIN_ACTOR, GLOBAL_SCOPE_KEY, isValidInstanceId, isValidScopeKey, parseScopeKey } from "../scope";
import { MAX_SKILL_FILE_BYTES, MAX_SKILL_FILE_PATH, MAX_SKILL_FILES } from "../skills/files";
import { SkillError, skillIdSchema, skillScopeSchema, type SkillManager } from "../skills/manager";
import type { EgressTestResult } from "../web/proxy-check";
import type { ProxyRouter } from "../web/proxy-router";
import { SANDBOX_RUN_KINDS, SANDBOX_RUN_ORIGINS, SANDBOX_RUN_STATUSES, type SandboxRun } from "../db/repo/sandbox-runs";
import type { SandboxJobManager } from "../sandbox/jobs";

export interface AgentApiDeps {
  repos: Pick<Repos, "settings"> & Partial<Pick<Repos, "sessionEvents" | "kb" | "sandboxRuns" | "providers" | "acl" | "channels" | "durableTasks">>;
  channelManager?: ChannelManager;
  skills?: SkillManager;
  mcp?: McpManager;
  playground?: Pick<Playground, "run">;
  proxyRouter?: Pick<ProxyRouter, "status"> & Partial<Pick<ProxyRouter, "settled">>;
  /** Latency test of the saved egress routes against the fixed probe target (one run at a time). */
  proxyTest?: () => Promise<EgressTestResult>;
  kb?: KnowledgeBase;
  /** Knowledge-base index and importer (documents, passages, test box, uploads). */
  kbIndex?: KbApiDeps["index"];
  kbImport?: KbApiDeps["importer"];
  /** The embedding model in use right now, or null. */
  embeddingModel?: () => string | null;
  /** The media gateway's own account of the embedding slot, where it gives one (DEF-01). */
  multimodal?: { embeddingStatus?: KbApiDeps["embeddingStatus"] };
  /** The models resting after a failure: why an embedding slot that is set up serves nothing right now. */
  llm?: { cooldowns?: KbApiDeps["cooldowns"] };
  kbMaxChunks?: () => number;
  /** Whether an installed skill is an official pack the marketplace no longer maintains. */
  retiredSkill?: (skill: { id: string; sourceUrl: string | null }) => RetirementNotice | null;
  background?: BackgroundTaskManager;
  /** Live media-job cancellation, when the media manager version provides it. */
  mediaJobs?: { hasLive(id: string): boolean; cancelById(id: string): boolean };
  /** Long-running sandbox jobs (SB-7): the console lists them and stops one. */
  sandboxJobs?: Pick<SandboxJobManager, "list" | "stop" | "get">;
  sandbox?: { files?: Pick<import("../sandbox/files").SandboxFiles, "readSandboxAdminAudit"> };
  /** Persistent goals (heartbeat, follow-ups, event triggers). */
  goals?: GoalEngine;
  /** Daily deep reflection (on-demand runs and recent traces). */
  reflection?: Pick<ReflectionService, "run" | "recentTraces">;
}

/** Dotted path of the first invalid input field, so the console can name it. */
function issueField(error: z.ZodError): string {
  return error.issues[0]?.path.map(String).join(".") ?? "";
}

/** A failure of these routes; its message is worded for the console's language when the answer is sent. */
class RouteError extends LocalizedError {
  constructor(readonly status: number, message: string | Msg, readonly code?: string, readonly field?: string) {
    super(message);
  }
}

/** At most this many live log streams at once. */
export const MAX_LOG_STREAMS = 8;
const LOG_QUEUE_BYTES = 256 * 1024;
const LOG_HEARTBEAT_MS = 10_000;
let openStreams = 0;

function need<T>(value: T | undefined): T {
  if (value === undefined) throw new RouteError(503, msg("api.common.unavailable"));
  return value;
}

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new RouteError(400, msg("api.common.invalidInput"), "INVALID_INPUT", issueField(parsed.error));
  return parsed.data;
}

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") throw new RouteError(415, msg("api.common.jsonRequired"));
  return validate(schema, await req.json().catch(() => null));
}

async function optionalBody<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  return req.headers.has("content-type") ? body(req, schema) : validate(schema, {});
}

function segments(pathname: string): string[] {
  try {
    return pathname.split("/").slice(2).map((part) => decodeURIComponent(part));
  } catch {
    throw new RouteError(400, msg("api.common.badId"));
  }
}

const json = Response.json;
const jsonObject = z.record(z.string(), z.unknown());
const name = z.string().trim().min(1).max(128);

/** Handles the agent-core routes; null when the path belongs to someone else. */
export async function handleAgentApi(req: Request, url: URL, deps: AgentApiDeps): Promise<Response | null> {
  try {
    return await dispatch(req, url, deps);
  } catch (err) {
    // The console sends its language with each request; errors are worded for it.
    const locale = requestLocale(req);
    const error = errorText(err, locale);
    if (err instanceof RouteError) return json({ error, ...(err.code ? { code: err.code } : {}), ...(err.field ? { field: err.field } : {}) }, { status: err.status });
    if (err instanceof KnowledgeBaseError) return json({ error, code: err.code }, { status: err.status });
    if (err instanceof ChannelManagerError || err instanceof SkillError || err instanceof PlaygroundError) {
      return json({ error, ...(err.code ? { code: err.code } : {}) }, { status: err.status });
    }
    if (err instanceof McpManagerError || err instanceof GoalError) return json({ error }, { status: err.status });
    if (err instanceof LlmError) return json({ error: redact(error).slice(0, 300), code: "LLM_ERROR" }, { status: 502 });
    if (err instanceof z.ZodError) return json({ error: t(locale, "api.common.invalidInput"), code: "INVALID_INPUT", field: issueField(err) }, { status: 400 });
    throw err;
  }
}

async function dispatch(req: Request, url: URL, deps: AgentApiDeps): Promise<Response | null> {
  const [resource, ...rest] = segments(url.pathname);
  const method = req.method;
  switch (resource) {
    case "channels": return deps.channelManager ? channels(req, method, rest, deps.channelManager, deps) : null;
    case "agent":
      if (rest[0] === "persona") return persona(req, method, rest.slice(1), deps);
      if (rest.length === 1 && rest[0] === "reflect" && method === "POST") return json(await need(deps.reflection).run({ manual: true }));
      if (rest.length === 1 && rest[0] === "traces" && method === "GET") return traces(url, need(deps.reflection));
      return null;
    case "sessions":
      if (rest.length === 0 && method === "GET") return sessions(url, need(deps.repos.sessionEvents), deps.repos.settings, (deps.repos as Partial<Pick<Repos, "toolAudits">>).toolAudits, deps.repos);
      return null;
    case "skills": return skills(req, method, rest, need(deps.skills), deps.retiredSkill);
    case "skill-drafts": return skillDrafts(req, url, rest, need(deps.skills));
    case "kb":
      return handleKbApi(req, url, rest, {
        kb: need(deps.kb),
        repos: { settings: deps.repos.settings, kb: need(deps.repos.kb), providers: deps.repos.providers },
        index: deps.kbIndex,
        importer: deps.kbImport,
        embeddingModel: deps.embeddingModel,
        // Called on their owners: both are methods of live services.
        embeddingStatus: deps.multimodal?.embeddingStatus ? () => deps.multimodal!.embeddingStatus!() : undefined,
        cooldowns: deps.llm?.cooldowns ? () => deps.llm!.cooldowns!() : undefined,
        maxChunks: deps.kbMaxChunks,
      });
    case "tasks":
    case "background-tasks": {
      if (rest.length === 0 && method === "GET") {
        const title = (scopeKey: string) => deps.repos.settings.getChat(scopeKey)?.title ?? null;
        const scrub = (value: string | null | undefined, max = 500) => value === null || value === undefined ? null : redact(value).slice(0, max);
        const background = need(deps.background).list().map((task) => ({
          id: task.id, kind: "background" as const, scopeKey: task.scopeKey, instanceId: task.instanceId, chatId: task.chatId,
          scopeName: title(task.scopeKey), title: scrub(task.title, 120) ?? "", prompt: scrub(task.prompt, 4_000) ?? "",
          status: task.status, steps: task.steps.map((step) => scrub(step, 160) ?? ""), startedAt: task.startedAt, finishedAt: task.finishedAt,
          resultSummary: scrub(task.resultSummary, 2_000), error: scrub(task.error), summary: scrub(task.resultSummary ?? task.error),
          cancellable: task.status === "queued" || task.status === "running",
        }));
        const cutoff = Date.now() - 7 * 86_400_000;
        const media = deps.repos.durableTasks?.list({ kind: "media_job", limit: 50 })
          .filter((task) => task.status === "queued" || task.status === "running" || Math.max(task.createdAt, task.updatedAt) >= cutoff)
          .slice(0, 50)
          .map((task) => ({
            id: task.id, kind: "media_job" as const, scopeKey: task.scopeKey, instanceId: task.instanceId, chatId: task.chatId,
            scopeName: title(task.scopeKey), title: scrub(task.title, 120) ?? "", prompt: "",
            status: task.status === "queued" || task.status === "running" ? "running" : task.status === "timeout" ? "failed" : task.status,
            steps: task.steps.map((step) => scrub(step, 160) ?? ""), startedAt: task.startedAt, finishedAt: task.finishedAt,
            resultSummary: scrub(task.resultSummary, 2_000), error: scrub(task.error), summary: scrub(task.resultSummary ?? task.error),
            createdAt: task.createdAt, updatedAt: task.updatedAt,
            cancellable: task.status === "running" && Boolean(deps.mediaJobs?.hasLive(task.id)),
          })) ?? [];
        const taskTime = (task: typeof background[number] | typeof media[number]) => "updatedAt" in task ? task.updatedAt : task.finishedAt ?? task.startedAt ?? 0;
        return json({ tasks: [...background, ...media].sort((a, b) => Number((b.status === "running")) - Number((a.status === "running")) || taskTime(b) - taskTime(a)).slice(0, 100) });
      }
      if (rest.length === 2 && rest[0] && rest[1] === "cancel" && method === "POST") {
        const background = need(deps.background);
        const task = background.get(rest[0]);
        if (!task) {
          if (deps.mediaJobs?.cancelById(rest[0])) return json({ ok: true, cancelled: true });
          const media = deps.repos.durableTasks?.get(rest[0]);
          if (media?.kind === "media_job") throw new RouteError(409, msg("api.background.finished"));
          throw new RouteError(404, msg("api.background.notFound"));
        }
        if (!background.cancel(task.id)) throw new RouteError(409, msg("api.background.finished"));
        return json({ ok: true });
      }
      return null;
    }
    case "sandbox": return sandboxActivity(url, method, rest, deps);
    case "goals": return goals(req, url, rest, need(deps.goals));
    case "mcp": return deps.mcp ? mcp(req, method, rest, deps.mcp) : null;
    case "logs": return logs(req, method, rest, url);
    case "playground":
      if (rest.length === 1 && rest[0] === "run" && method === "POST") {
        return json({ result: await need(deps.playground).run(await body(req, jsonObject), req.signal) });
      }
      return null;
    case "proxy":
      if (rest.length === 1 && rest[0] === "status" && method === "GET") {
        // A proxy saved a moment ago is still being applied: answer with the result, not the previous endpoint.
        const router = need(deps.proxyRouter);
        await router.settled?.();
        return json({ proxy: router.status() });
      }
      if (rest.length === 1 && rest[0] === "test" && method === "POST") {
        // The saved settings against a fixed probe target: the request carries nothing, least of all a URL.
        await optionalBody(req, z.strictObject({}));
        return json({ test: await need(deps.proxyTest)() });
      }
      return null;
    default: return null;
  }
}

const goalTriggerSchema = z.object({
  keywords: z.array(z.string().trim().min(1).max(MAX_GOAL_KEYWORD_CHARS)).max(MAX_GOAL_KEYWORDS).optional(),
  onMemberJoin: z.boolean().optional(),
  webhookTag: z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,64}$/).optional(),
}).strict();
const goalFields = {
  title: z.string().trim().min(1).max(GOAL_TITLE_MAX),
  objective: z.string().trim().min(1).max(GOAL_OBJECTIVE_MAX),
  successCriteria: z.string().trim().max(GOAL_CRITERIA_MAX),
  cadenceMin: z.number().int().min(0).max(MAX_GOAL_CADENCE_MIN),
  eventTrigger: goalTriggerSchema,
  stateMd: z.string().refine((text) => Buffer.byteLength(text, "utf8") <= MAX_GOAL_STATE_BYTES),
  nextWakeAt: z.number().int().positive().nullable(),
  /** DU-21: the daily window in which the goal wakes on its own; null for none. */
  settings: z.object({ activeHours: z.object({ start: z.string().regex(HHMM_RE), end: z.string().regex(HHMM_RE) }).strict().nullable().optional() }).strict()
    .transform((s) => (s.activeHours ? { activeHours: s.activeHours } : {})),
};
const goalCreateSchema = z.object({
  scopeKey: z.string().refine((key) => parseScopeKey(key) !== null),
  title: goalFields.title,
  objective: goalFields.objective,
  successCriteria: goalFields.successCriteria.optional(),
  cadenceMin: goalFields.cadenceMin.optional(),
  eventTrigger: goalTriggerSchema.optional(),
  stateMd: goalFields.stateMd.optional(),
  nextWakeAt: goalFields.nextWakeAt.optional(),
  settings: goalFields.settings.optional(),
  status: z.enum(["active", "paused"]).optional(),
}).strict();
const goalPatchSchema = z.object({
  title: goalFields.title.optional(),
  objective: goalFields.objective.optional(),
  successCriteria: goalFields.successCriteria.optional(),
  cadenceMin: goalFields.cadenceMin.optional(),
  eventTrigger: goalTriggerSchema.optional(),
  stateMd: goalFields.stateMd.optional(),
  nextWakeAt: goalFields.nextWakeAt.optional(),
  settings: goalFields.settings.optional(),
  status: z.enum(GOAL_STATUSES).optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0);
const goalListQuery = z.object({ scope: z.string().refine(isValidScopeKey).optional() });
const goalRunsQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

function runView(r: GoalRun): GoalRun {
  return { ...r, summary: redact(r.summary) };
}

function goalView(engine: GoalEngine, g: Goal, now = Date.now()) {
  const latest = engine.store.latestRun(g.id);
  // A completed or cancelled goal is ended (DU-95): out of the default list, archived a week after it ended.
  const endedAt = g.status === "completed" || g.status === "cancelled" ? g.updatedAt : null;
  return {
    ...g,
    endedAt,
    archived: endedAt !== null && now - endedAt >= ENDED_ARCHIVE_MS,
    title: redact(g.title),
    objective: redact(g.objective),
    successCriteria: redact(g.successCriteria),
    stateMd: redact(g.stateMd),
    running: engine.isRunning(g.id),
    latestRun: latest ? runView(latest) : null,
  };
}

/** Goals created here act on owner authority (`ADMIN_ACTOR`). */
async function goals(req: Request, url: URL, rest: string[], engine: GoalEngine): Promise<Response | null> {
  const method = req.method;
  if (rest.length === 0) {
    if (method === "GET") {
      const q = validate(goalListQuery, { scope: url.searchParams.get("scope") ?? undefined });
      return json({ goals: engine.store.listForConsole(q.scope).map((g) => goalView(engine, g)) });
    }
    if (method === "POST") {
      const input = await body(req, goalCreateSchema);
      const goal = engine.create({ ...input, ownerId: ADMIN_ACTOR, byOwner: true });
      return json({ goal: goalView(engine, goal) }, { status: 201 });
    }
    return null;
  }
  const id = rest[0]!;
  const patch = rest.length === 1 && method === "PATCH" ? await body(req, goalPatchSchema) : null;
  const goal = engine.store.get(id);
  if (rest.length === 1) {
    if (patch) {
      if (!goal) throw new RouteError(404, msg("api.goals.notFound"));
      return json({ goal: goalView(engine, engine.update(id, patch)) });
    }
    if (method === "DELETE") {
      if (!engine.delete(id)) throw new RouteError(404, msg("api.goals.notFound"));
      return json({ ok: true });
    }
    if (method === "GET") {
      if (!goal) throw new RouteError(404, msg("api.goals.notFound"));
      return json({ goal: goalView(engine, goal) });
    }
    return null;
  }
  if (rest.length !== 2) return null;
  if (rest[1] === "run" && method === "POST") {
    if (!goal) throw new RouteError(404, msg("api.goals.notFound"));
    if (goal.status === "completed" || goal.status === "cancelled") throw new RouteError(409, msg("api.goals.ended"));
    if (!engine.trigger(id, "manual")) throw new RouteError(409, msg("api.goals.busy"));
    return json({ started: true }, { status: 202 });
  }
  if (rest[1] === "runs" && method === "GET") {
    if (!goal) throw new RouteError(404, msg("api.goals.notFound"));
    const q = validate(goalRunsQuery, { limit: url.searchParams.get("limit") ?? undefined });
    return json({ runs: engine.store.runs(id, q.limit).map(runView) });
  }
  return null;
}

const traceQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  kind: z.enum(TRACE_KINDS).optional(),
});

function traces(url: URL, reflection: Pick<ReflectionService, "recentTraces">): Response {
  const q = validate(traceQuery, {
    limit: url.searchParams.get("limit") ?? undefined,
    kind: url.searchParams.get("kind") ?? undefined,
  });
  return json({ traces: reflection.recentTraces(q).map((t) => ({ ...t, summary: redact(t.summary) })) });
}

const sessionQuery = z.object({
  scope: z.string().refine(isValidScopeKey).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  before: z.coerce.number().int().min(1).optional(),
});

/**
 * Session transcripts (read-only). Without `scope`: the conversations that
 * have one. With `scope`: its turns, newest first, `before` paging by the last
 * event id of a turn. Stored content was redacted when it was written; secrets registered
 * since are masked again here.
 */
function sessions(
  url: URL,
  repo: SessionEventsRepo,
  settings: Pick<Repos["settings"], "getChat">,
  audits?: Pick<Repos["toolAudits"], "forTurns">,
  people: Partial<Pick<Repos, "acl" | "channels">> = {},
): Response {
  const q = validate(sessionQuery, {
    scope: url.searchParams.get("scope") ?? undefined,
    limit: url.searchParams.get("limit") ?? undefined,
    before: url.searchParams.get("before") ?? undefined,
  });
  if (!q.scope) {
    return json({ scopes: repo.scopes(200).map((s) => ({ ...s, title: settings.getChat(s.scopeKey)?.title ?? "" })) });
  }
  const turns = repo.scopeTurns(q.scope, q.limit, q.before);
  // The paging key is a turn's last event id, the key `scopeTurns` orders by.
  const oldest = turns.length ? Math.min(...turns.map((turn) => turn.events.at(-1)!.id)) : null;
  // Each turn's tool record (DU-112): which tools it had, why others were missing, what it called. Names and codes only.
  const records = audits?.forTurns(turns.map((turn) => turn.turnId));
  // The name a caller is known by on this conversation's platform, as the episodes give it, so the console need not show a bare id.
  const instanceId = parseScopeKey(q.scope)?.instanceId;
  const platform = instanceId ? people.channels?.platformOf(instanceId) ?? null : null;
  const names = new Map<string, string | null>();
  const nameOf = (callerId: string | null): string | null => {
    if (!callerId || !platform || !people.acl) return null;
    if (!names.has(callerId)) {
      const user = people.acl.getUser(platform, callerId);
      names.set(callerId, user?.displayName || (user?.username ? `@${user.username}` : null));
    }
    return names.get(callerId) ?? null;
  };
  return json({
    turns: turns.map((turn) => ({
      turnId: turn.turnId,
      laneKey: turn.laneKey,
      callerId: turn.callerId,
      callerName: nameOf(turn.callerId),
      startedAt: turn.startedAt,
      events: turn.events.map((e) => ({
        id: e.id,
        seq: e.seq,
        kind: e.kind,
        messageId: e.messageId,
        toolName: e.toolName,
        content: redact(e.content),
        isError: e.meta.isError === true,
        ...(typeof e.meta.ms === "number" ? { ms: e.meta.ms } : {}),
        tokensEst: e.tokensEst,
        createdAt: e.createdAt,
      })),
      toolAudit: records?.get(turn.turnId)?.audit ?? null,
    })),
    nextBefore: turns.length === q.limit ? oldest : null,
  });
}

// ---- channels ------------------------------------------------------------------

async function channels(req: Request, method: string, path: string[], manager: ChannelManager, deps: AgentApiDeps & { repos: Pick<Repos, "settings"> }): Promise<Response | null> {
  const [id, action, extra] = path;
  if (extra !== undefined) return null;
  const settings = { name, config: jsonObject, proxyMode: z.enum(PROXY_MODES), enabled: z.boolean() };
  if (id === undefined) {
    if (method === "GET") {
      const owners = (deps.repos as Partial<Pick<Repos, "owners">>).owners;
      return json({ channels: manager.list(), drivers: manager.drivers(), owners: owners?.list() ?? [] });
    }
    if (method === "POST") {
      const input = await body(req, z.strictObject({
        id: z.string().max(64).refine((id) => id !== "drivers"), platform: z.string().max(32), name, config: jsonObject.optional(),
        proxyMode: settings.proxyMode.optional(), enabled: z.boolean().optional(),
      }));
      return json({ channel: await manager.create(input) }, { status: 201 });
    }
    return null;
  }
  if (id === "drivers" && !action && method === "GET") return json({ drivers: manager.drivers() });
  if (id === "validate" && !action && method === "POST") {
    const { platform, config } = await body(req, z.strictObject({ platform: z.string().max(32), config: jsonObject }));
    return json(manager.validateConfig(platform, config));
  }
  if (!isValidInstanceId(id)) throw new RouteError(404, msg("api.common.channelNotFound"), "CHANNEL_NOT_FOUND");
  if (!action) {
    if (method === "GET") return json({ channel: found(manager.get(id), msg("api.common.channelNotFound")) });
    if (method === "PATCH") return json({ channel: await manager.update(id, await body(req, z.strictObject(settings).partial())) });
    if (method === "DELETE") {
      if (!(await manager.delete(id))) throw new RouteError(404, msg("api.common.channelNotFound"), "CHANNEL_NOT_FOUND");
      return json({ deleted: true });
    }
    return null;
  }
  if (action === "status" && method === "GET") return json({ channel: found(manager.get(id), msg("api.common.channelNotFound")) });
  if (method === "POST") {
    if (action === "start") return json({ channel: await manager.start(id) });
    if (action === "stop") return json({ channel: await manager.stop(id) });
    if (action === "restart") return json({ channel: await manager.restart(id) });
  }
  return null;
}

function found<T>(value: T | null | undefined, message: Msg): T {
  if (value === null || value === undefined) throw new RouteError(404, message);
  return value;
}

// ---- persona -------------------------------------------------------------------

const layerPatch = z.strictObject({
  identity: z.string().trim().min(1).max(MAX_PERSONA_LAYER_CHARS).optional(),
  rules: z.string().trim().min(1).max(MAX_PERSONA_LAYER_CHARS).optional(),
  ownerPrefs: z.string().trim().max(MAX_PERSONA_LAYER_CHARS).optional(),
});

async function persona(req: Request, method: string, path: string[], deps: AgentApiDeps): Promise<Response | null> {
  const store = deps.repos.settings;
  const [section, rawScope, extra] = path;
  if (section === undefined) {
    if (method === "GET") {
      const layers = loadPersona(store);
      return json({ persona: layers, defaults: DEFAULT_PERSONA_LAYERS, rendered: renderPersona(layers), maxLayerChars: MAX_PERSONA_LAYER_CHARS });
    }
    if (method === "PUT") {
      const layers = savePersona(store, await body(req, layerPatch));
      return json({ persona: layers, rendered: renderPersona(layers) });
    }
    return null;
  }
  if (section === "reset" && rawScope === undefined && method === "POST") {
    const layers = resetPersona(store);
    return json({ persona: layers, rendered: renderPersona(layers) });
  }
  if (section !== "scopes" || extra !== undefined) return null;
  if (rawScope === undefined) {
    if (method !== "GET") return null;
    const overrides = store.listChats()
      .map((chat) => ({ scopeKey: chat.scopeKey, title: chat.title, override: overrideOf(chat.personaOverride) }))
      .filter((chat) => chat.override !== null);
    return json({ overrides });
  }
  const scopeKey = validate(z.string().refine((key) => isValidScopeKey(key) && key !== GLOBAL_SCOPE_KEY), rawScope);
  if (method !== "GET" && method !== "PUT" && method !== "DELETE") return null;
  const input = method === "PUT" ? await body(req, personaOverrideSchema) : {};
  const override = Object.fromEntries(Object.entries(input).filter(([, value]) => typeof value === "string" && value.trim() !== ""));
  const chat = method === "GET" ? store.getChat(scopeKey)
    : store.updateChatConfig(scopeKey, { personaOverride: Object.keys(override).length ? override : null });
  if (!chat) throw new RouteError(404, msg("api.common.chatUnknown"), "CHAT_NOT_FOUND");
  const saved = overrideOf(chat.personaOverride);
  const effective = mergePersona(loadPersona(store), saved);
  return json({ scopeKey, override: saved, effective, rendered: renderPersona(effective) });
}

// ---- skills --------------------------------------------------------------------

const skillScopes = z.array(skillScopeSchema).min(1).max(32);
/** The whole script files map of a skill (SK-1); the manager checks paths, caps and secrets. */
const skillFiles = z.record(z.string().min(1).max(MAX_SKILL_FILE_PATH), z.string().max(MAX_SKILL_FILE_BYTES)).refine(
  (files) => Object.keys(files).length <= MAX_SKILL_FILES,
);

async function skills(
  req: Request, method: string, path: string[], manager: SkillManager, retiredSkill?: AgentApiDeps["retiredSkill"],
): Promise<Response | null> {
  const [id, action, extra] = path;
  if (extra !== undefined) return null;
  if (id === undefined) {
    // `retired`: an official skill pack the marketplace dropped; the console suggests removing it.
    if (method === "GET") return json({ skills: manager.list().map((skill) => ({ ...skill, retired: retiredSkill?.(skill) ?? null })) });
    if (method === "POST") {
      const input = await body(req, z.strictObject({
        id: skillIdSchema.optional(), content: z.string().min(1).max(64 * 1024), files: skillFiles.optional(), enabled: z.boolean().optional(),
        scopes: skillScopes.optional(),
      }));
      return json({ skill: manager.create(input) }, { status: 201 });
    }
    return null;
  }
  if (id === "import-url" && !action && method === "POST") {
    const input = await body(req, z.strictObject({
      url: z.string().max(2_048), id: skillIdSchema.optional(), enabled: z.boolean().optional(), scopes: skillScopes.optional(),
    }));
    return json({ skill: await manager.importUrl(input.url, { ...input, signal: req.signal }) }, { status: 201 });
  }
  const skillId = validate(skillIdSchema, id);
  if (!action) {
    if (method === "GET") return json({ skill: found(manager.get(skillId), msg("api.skills.notFound")) });
    if (method === "PUT" || method === "PATCH") {
      const patch = await body(req, z.strictObject({
        content: z.string().min(1).max(64 * 1024).optional(), files: skillFiles.optional(), enabled: z.boolean().optional(), scopes: skillScopes.optional(),
      }));
      return json({ skill: manager.update(skillId, patch) });
    }
    if (method === "DELETE") {
      if (!manager.delete(skillId)) throw new RouteError(404, msg("api.skills.notFound"), "SKILL_NOT_FOUND");
      return json({ deleted: true });
    }
  }
  if ((action === "enable" || action === "disable") && method === "POST") {
    return json({ skill: manager.update(skillId, { enabled: action === "enable" }) });
  }
  if (action === "revisions" && method === "GET") return json({ revisions: manager.listRevisions(skillId) });
  if (action === "rollback" && method === "POST") {
    const { revisionId } = await body(req, z.strictObject({ revisionId: z.number().int().positive() }));
    return json(manager.rollback(skillId, revisionId));
  }
  return null;
}

const draftId = z.string().regex(/^[0-9a-f-]{36}$/);

async function skillDrafts(req: Request, url: URL, path: string[], manager: SkillManager): Promise<Response | null> {
  const [id, action, extra] = path;
  if (extra !== undefined) return null;
  if (id === undefined) {
    if (req.method !== "GET") return null;
    const status = validate(z.enum(SKILL_DRAFT_STATUSES).optional(), url.searchParams.get("status") ?? undefined);
    return json({ drafts: manager.listDrafts(status) });
  }
  const target = validate(draftId, id);
  if (!action && req.method === "GET") return json({ draft: found(manager.getDraft(target), msg("api.skills.draftNotFound")) });
  if (action === "approve" && req.method === "POST") return json(manager.approveDraft(target));
  if (action === "reject" && req.method === "POST") return json({ draft: manager.rejectDraft(target) });
  return null;
}

// ---- MCP -----------------------------------------------------------------------

async function mcp(req: Request, method: string, path: string[], manager: McpManager): Promise<Response | null> {
  const [section, id, action, tool, extra] = path;
  if (section === "transports" && id === undefined && method === "GET") {
    return json({ transports: MCP_TRANSPORTS, stdioCommands: STDIO_COMMANDS, stdioMissing: manager.missingStdioCommands(), proxyModes: PROXY_MODES });
  }
  if (section !== "servers" || extra !== undefined) return null;
  if (id === undefined) {
    if (method === "GET") return json({ servers: manager.list() });
    if (method === "POST") return json({ server: await manager.create(await body(req, jsonObject)) }, { status: 201 });
    return null;
  }
  const serverId = validate(z.string().regex(/^[a-z][a-z0-9-]{1,31}$/), id);
  if (!action) {
    if (method === "GET") return json({ server: manager.get(serverId) });
    if (method === "PATCH") {
      const patch = await body(req, jsonObject);
      if (Object.hasOwn(patch, "id")) throw new RouteError(400, msg("api.mcp.idReadOnly"));
      return json({ server: await manager.update(serverId, validate(mcpServerPatchSchema, patch)) });
    }
    if (method === "DELETE") {
      manager.remove(serverId);
      return json({ removed: true });
    }
    return null;
  }
  if ((action === "sync" || action === "test") && tool === undefined && method === "POST") return json({ server: await manager.syncServer(serverId) });
  // Per-tool switches: `enabled` (off wins over every hint), `read` approval of a read-only tool, `write` and `destructive` permissions.
  if (action === "tools" && tool !== undefined && method === "PUT") {
    const input = await body(req, z.strictObject({
      enabled: z.boolean().optional(), read: z.boolean().optional(), write: z.boolean().optional(), destructive: z.boolean().optional(),
    }));
    const current = manager.get(serverId);
    const toggle = (list: string[], on: boolean | undefined) => on === undefined ? list : on ? [...new Set([...list, tool])] : list.filter((item) => item !== tool);
    const patch = {
      disabledTools: toggle(current.disabledTools, input.enabled === undefined ? undefined : !input.enabled),
      // A server stored before approvals has `null` (its first sync records its read-only tools); a switch starts the list.
      ...(input.read !== undefined || current.allowedReadTools !== null
        ? { allowedReadTools: toggle(current.allowedReadTools ?? [], input.read) }
        : {}),
      allowedWriteTools: toggle(current.allowedWriteTools, input.write),
      allowedDestructiveTools: toggle(current.allowedDestructiveTools, input.destructive),
    };
    // `update` validates the whole configuration again.
    return json({ server: await manager.update(serverId, patch) });
  }
  return null;
}

// ---- logs ----------------------------------------------------------------------

function logFilter(url: URL): LogFilter {
  const query = url.searchParams;
  const level = query.get("level");
  if (level !== null && !isLogLevel(level)) throw new RouteError(400, msg("api.logs.badLevel"));
  const mod = query.get("mod");
  if (mod !== null && !/^[a-z0-9:_*-]{1,64}$/i.test(mod)) throw new RouteError(400, msg("api.logs.badModule"));
  const limit = validate(z.coerce.number().int().min(1).max(500), query.get("limit") ?? 200);
  const after = query.get("after");
  return {
    ...(level ? { level } : {}),
    ...(mod ? { mod } : {}),
    limit,
    ...(after !== null ? { after: validate(z.coerce.number().int().nonnegative(), after) } : {}),
  };
}

function logs(req: Request, method: string, path: string[], url: URL): Response | null {
  if (path.length !== 1 || method !== "GET") return null;
  if (path[0] === "recent") return json({ entries: recentLogs(logFilter(url)) });
  if (path[0] !== "stream") return null;
  const filter = logFilter(url);
  if (openStreams >= MAX_LOG_STREAMS) throw new RouteError(429, msg("api.logs.tooManyStreams"), "TOO_MANY_STREAMS");
  const backlog = validate(z.coerce.number().int().min(0).max(500), url.searchParams.get("backlog") ?? 0);
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      openStreams++;
      let closed = false;
      const send = (text: string) => {
        if (closed) return;
        try {
          const bytes = encoder.encode(text);
          if (bytes.byteLength > (controller.desiredSize ?? 0)) return cleanup();
          controller.enqueue(bytes);
        } catch {
          cleanup();
        }
      };
      const event = (entry: LogEntry) => send(`id: ${entry.seq}\nevent: log\ndata: ${JSON.stringify(entry)}\n\n`);
      const live = { ...filter, after: undefined };
      const unsubscribe = subscribeLogs((entry) => {
        if (matchesLogFilter(entry, live)) event(entry);
      });
      const heartbeat = setInterval(() => send(`: ping ${Date.now()}\n\n`), LOG_HEARTBEAT_MS);
      cleanup = () => {
        if (closed) return;
        closed = true;
        openStreams--;
        unsubscribe();
        clearInterval(heartbeat);
        req.signal.removeEventListener("abort", cleanup);
        try {
          controller.close();
        } catch { /* already closed */ }
      };
      if (req.signal.aborted) return cleanup();
      req.signal.addEventListener("abort", cleanup, { once: true });
      send(`retry: 3000\n: tgseek log stream\n\n`);
      if (backlog > 0) for (const entry of recentLogs({ ...filter, limit: backlog })) event(entry);
    },
    cancel() {
      cleanup();
    },
  }, { highWaterMark: LOG_QUEUE_BYTES, size: (bytes) => bytes?.byteLength ?? 0 });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}

/** Live log streams currently open (tests, diagnostics). */
export function openLogStreams(): number {
  return openStreams;
}

const runsQuery = z.object({
  kind: z.enum(SANDBOX_RUN_KINDS).optional(),
  status: z.enum(SANDBOX_RUN_STATUSES).optional(),
  origin: z.enum(SANDBOX_RUN_ORIGINS).optional(),
  scopeKey: z.string().min(1).max(300).optional(),
  callerId: z.string().min(1).max(128).optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

function sandboxRunView(run: SandboxRun, title: (scopeKey: string) => string | null) {
  return { ...run, scopeTitle: title(run.scopeKey) };
}

/**
 * Sandbox → Activity (SB-8): every recorded command, job and file sent, and the running jobs with a stop button.
 * The console is the operator's own view, so it lists everyone's runs (D15 limits the agent's tool, not this).
 * `/api/sandbox/status`, `/toolbox` and `/reset` stay with `routes.ts`.
 */
function sandboxActivity(url: URL, method: string, rest: string[], deps: AgentApiDeps): Response | null {
  const [section, id, action, extra] = rest;
  const title = (scopeKey: string) => deps.repos.settings.getChat(scopeKey)?.title ?? null;
  if (section === "runs" && id === undefined && method === "GET") {
    const q = runsQuery.parse(Object.fromEntries(url.searchParams));
    const runs = need(deps.repos.sandboxRuns).list({
      ...(q.kind ? { kind: q.kind } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.origin ? { runOrigin: q.origin } : {}),
      ...(q.scopeKey ? { scopeKey: q.scopeKey } : {}),
      ...(q.callerId ? { callerId: q.callerId } : {}),
      ...(q.before ? { beforeId: q.before } : {}),
      limit: q.limit,
    });
    return json({ runs: runs.map((run) => sandboxRunView(run, title)) });
  }
  if (section === "jobs" && id === undefined && method === "GET") {
    const jobs = deps.sandboxJobs?.list(undefined, 50) ?? [];
    return json({ jobs: jobs.map((job) => ({ ...job, scopeTitle: title(job.scopeKey) })) });
  }
  if (section === "jobs" && id && action === "stop" && extra === undefined && method === "POST") {
    const manager = need(deps.sandboxJobs);
    if (!manager.get(id)) throw new RouteError(404, msg("api.common.notFound"));
    if (!manager.stop(id)) throw new RouteError(409, msg("api.sandbox.jobNotRunning"));
    return json({ ok: true });
  }
  return null;
}
