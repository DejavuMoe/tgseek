/**
 * Console API of learning (v0.6.2), behind the admin session like the rest of
 * `/api`:
 *
 * - `/api/learning/overview`: the modes, the daily budget, what waits for the
 *   owner and the weekly figures (corrections, repeated requests, tool
 *   failures, lessons, skills, tokens) for the dashboard;
 * - `/api/learning/events`: the ledger, with approve, reject and undo;
 * - `/api/learning/lessons`: the lessons by reach, with add, edit, retire and
 *   restore;
 * - `/api/learning/chat`: one conversation's own learning switch.
 *
 * Text goes through the log redactor on the way out. Approving or undoing
 * runs the same handlers as the buttons in the owner's direct chat.
 */
import { z } from "zod";

import type { Repos } from "../db/repo";
import { errorText, LocalizedError, msg, t, type Msg } from "../i18n";
import { LEARNING_KINDS, LEARNING_STATUSES, type LearningEvent } from "../db/repo/learning-events";
import type { LearningOrigin } from "../db/repo/outcomes";
import { SIGNAL_TRACE_KINDS } from "../db/repo/traces";
import { LESSON_CAPS, LESSON_KINDS, MAX_LESSON_CHARS, validReach, type Lesson } from "../db/repo/lessons";
import { LedgerError } from "../learning/ledger";
import type { Learning } from "../learning/wiring";
import { redact } from "../logger";
import { GLOBAL_SCOPE_KEY, isValidScopeKey, parseScopeKey } from "../scope";
import type { RuntimeSettingsValues } from "../settings";
import { requestLocale } from "./auth";

export interface LearningApiDeps {
  repos: Pick<Repos, "acl" | "channels" | "settings" | "usage"> & Partial<Pick<Repos, "learningEvents" | "lessons" | "outcomes" | "owners" | "traces" | "toolAudits">>;
  learning?: Pick<Learning, "ledger" | "lessons" | "budget">;
  settings?: () => RuntimeSettingsValues;
}

/** A failure of these routes; its message is worded for the console's language when the answer is sent. */
class LearningRouteError extends LocalizedError {
  constructor(readonly status: number, message: string | Msg, readonly code?: string, readonly field?: string) {
    super(message);
  }
}

const json = Response.json;
const WEEK_MS = 7 * 86_400_000;
const WEEKS = 8;
/** Counting the lessons of a scope reads them in pages of this size (the listing's own maximum), at most this many pages. */
const COUNT_PAGE = 500;
const COUNT_PAGES = 40;
const anyScope = z.string().refine((key) => isValidScopeKey(key));
const conversationScope = z.string().refine((key) => isValidScopeKey(key) && key !== GLOBAL_SCOPE_KEY);
const positiveId = z.coerce.number().int().positive();
const lessonText = z.string().trim().min(4).max(MAX_LESSON_CHARS);

function validate<T>(schema: z.ZodType<T>, value: unknown, field: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new LearningRouteError(400, msg("api.common.invalidInput"), "INVALID_INPUT", field);
  return parsed.data;
}

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") throw new LearningRouteError(415, msg("api.common.jsonRequired"));
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    throw new LearningRouteError(400, msg("api.common.invalidInput"), "INVALID_INPUT", parsed.error.issues[0]?.path.map(String).join(".") ?? "");
  }
  return parsed.data;
}

function redactState(state: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!state) return null;
  return Object.fromEntries(Object.entries(state).map(([key, value]) => [key, typeof value === "string" ? redact(value) : value]));
}

/** What the console shows of the records behind a ledger entry: bounded, and never what a member wrote. */
export interface EventEvidenceView {
  reason?: string;
  turnId?: string;
  turns?: string[];
  traces?: number[];
  episodes?: number[];
  environment?: string;
  origin: LearningOrigin;
  toolNames?: string[];
  errorClasses?: string[];
  conflictsWith?: number[];
  signalCount?: number;
  confidence?: number;
}

const EVIDENCE_TURNS = 5;
const EVIDENCE_IDS = 20;
const EVIDENCE_TOOLS = 8;
const EVIDENCE_CLASSES = 6;
const EVIDENCE_CONFLICTS = 10;
const EVIDENCE_NAME_CHARS = 64;
const EVIDENCE_REASON_CHARS = 400;

const clipText = (text: string, max: number): string => {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};
const ids = (value: unknown, max: number): number[] =>
  Array.isArray(value) ? [...new Set(value.filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0))].slice(0, max) : [];
const names = (value: Iterable<string>, max: number): string[] => [...new Set([...value].filter(Boolean))].slice(0, max);

/**
 * The evidence of a ledger entry: what the entry itself recorded (the turns, traces and episodes behind it, why, which
 * lessons it contradicts, the environment nightly care saw) plus what the linked records add: the names of the tools
 * involved, how they failed (the status of a call, the kind of a signal) and how many signals there were. Only names,
 * statuses, kinds and counts are taken from those records, never a summary or a message, and only from records of the
 * entry's own conversation (a `global` entry may draw on the owner's turns anywhere). Strings are redacted and clipped.
 */
function evidenceView(event: LearningEvent, repos: LearningApiDeps["repos"]): EventEvidenceView {
  const stored = event.evidence;
  const inScope = (scopeKey: string) => scopeKey === event.scopeKey || event.scopeKey === GLOBAL_SCOPE_KEY;
  const turnIds = names([stored.turnId, ...(Array.isArray(stored.turns) ? stored.turns : [])]
    .filter((v): v is string => typeof v === "string").map((v) => clipText(v, EVIDENCE_NAME_CHARS)), EVIDENCE_TURNS);
  const traceIds = ids(stored.traces, EVIDENCE_IDS);
  const traces = repos.traces?.byIds(traceIds).filter((trace) => inScope(trace.scopeKey)) ?? [];
  const audits = repos.toolAudits && turnIds.length ? [...repos.toolAudits.forTurns(turnIds).values()].filter((row) => inScope(row.scopeKey)) : [];
  const calls = audits.flatMap((row) => row.audit?.calls ?? []);
  const subject = event.kind === "lesson" && event.after?.kind === "tool" && typeof event.after.subject === "string" ? [event.after.subject] : [];
  const toolNames = names(
    [...subject, ...calls.map((call) => call.name), ...traces.flatMap((trace) => (trace.toolName ? [trace.toolName] : []))]
      .filter((name) => name !== "<invalid>").map((name) => redact(clipText(name, EVIDENCE_NAME_CHARS))),
    EVIDENCE_TOOLS,
  );
  const errorClasses = names(
    [...calls.filter((call) => call.status !== "ok").map((call) => String(call.status)),
      ...traces.filter((trace) => SIGNAL_TRACE_KINDS.includes(trace.kind)).map((trace) => trace.kind)],
    EVIDENCE_CLASSES,
  );
  const failedCalls = calls.filter((call) => call.status !== "ok").length;
  let signalCount = traces.length > 0 ? traces.length : failedCalls;
  if (signalCount === 0 && turnIds[0] && repos.outcomes) {
    const outcome = repos.outcomes.get(turnIds[0]);
    if (outcome && inScope(outcome.scopeKey)) signalCount = outcome.toolErrors + (outcome.feedback < 0 ? 1 : 0) + (outcome.retried ? 1 : 0);
  }
  const conflictsWith = ids(stored.conflictsWith, EVIDENCE_CONFLICTS);
  const confidence = typeof event.after?.confidence === "number" && Number.isFinite(event.after.confidence)
    ? Math.round(Math.min(1, Math.max(0, event.after.confidence)) * 100) / 100 : undefined;
  const episodes = ids(stored.episodes, EVIDENCE_IDS);
  return {
    ...(stored.reason ? { reason: redact(clipText(stored.reason, EVIDENCE_REASON_CHARS)) } : {}),
    ...(turnIds[0] ? { turnId: turnIds[0] } : {}),
    ...(turnIds.length ? { turns: turnIds } : {}),
    ...(traceIds.length ? { traces: traceIds } : {}),
    ...(episodes.length ? { episodes } : {}),
    ...(typeof stored.environment === "string" && stored.environment ? { environment: clipText(stored.environment, 32) } : {}),
    origin: event.origin,
    ...(toolNames.length ? { toolNames } : {}),
    ...(errorClasses.length ? { errorClasses } : {}),
    ...(conflictsWith.length ? { conflictsWith } : {}),
    ...(signalCount > 0 ? { signalCount: Math.min(signalCount, 999) } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

function lessonView(lesson: Lesson) {
  return { ...lesson, text: redact(lesson.text) };
}

/** Handles the routes above; null when the path belongs to someone else. */
export async function handleLearningApi(req: Request, url: URL, deps: LearningApiDeps): Promise<Response | null> {
  if (url.pathname.split("/")[2] !== "learning") return null;
  try {
    return await dispatch(req, url, deps);
  } catch (err) {
    const locale = requestLocale(req);
    if (err instanceof LearningRouteError) {
      return json({ error: errorText(err, locale), ...(err.code ? { code: err.code } : {}), ...(err.field ? { field: err.field } : {}) }, { status: err.status });
    }
    if (err instanceof LedgerError) {
      const message = err.code === "WRONG_STATUS" ? t(locale, "api.learning.resolved")
        : err.code === "NOT_FOUND" ? t(locale, "api.learning.notFound")
        : t(locale, "api.learning.failed", { reason: redact(errorText(err, locale)) });
      return json({ error: message, code: `LEARNING_${err.code}` }, { status: err.code === "NOT_FOUND" ? 404 : err.status });
    }
    throw err;
  }
}

async function dispatch(req: Request, url: URL, deps: LearningApiDeps): Promise<Response | null> {
  const [, , , first, second, third, extra] = url.pathname.split("/");
  if (extra !== undefined) return null;
  const { repos } = deps;
  const { learningEvents, lessons, outcomes } = repos;
  const learning = deps.learning;
  if (!learning || !learningEvents || !lessons || !outcomes) throw new LearningRouteError(503, msg("api.learning.unavailable"), "LEARNING_UNAVAILABLE");
  const method = req.method;
  const query = (key: string) => url.searchParams.get(key);

  // Names for the people entries come from, so the console need not show bare ids.
  const names = new Map<string, string | null>();
  const known = (platform: string, userId: string): string | null => {
    const user = repos.acl.getUser(platform, userId);
    return user?.displayName || (user?.username ? `@${user.username}` : null);
  };
  /**
   * A `global` entry names a person without a channel instance (DEF-08): an owner is looked up by id across the
   * instances, then anyone known under that id on a platform in use. One id that carries two different names says
   * nothing about who it is, so the bare id stays.
   */
  const nameAnywhere = (userId: string): string | null => {
    const found = new Set<string>();
    for (const owner of repos.owners?.list() ?? []) {
      if (owner.platformUserId === userId && owner.displayName) found.add(owner.displayName);
    }
    if (found.size === 0) {
      for (const platform of new Set(repos.channels.list().map((instance) => instance.platform))) {
        const name = known(platform, userId);
        if (name) found.add(name);
      }
    }
    return found.size === 1 ? [...found][0]! : null;
  };
  const nameOf = (scopeKey: string, userId: string | null): string | null => {
    if (!userId) return null;
    const instanceId = parseScopeKey(scopeKey)?.instanceId;
    // `global` is no instance id, so a name looked up everywhere never shares an entry with a scope that names no instance.
    const key = `${scopeKey === GLOBAL_SCOPE_KEY ? "global" : instanceId ?? ""}\n${userId}`;
    if (!names.has(key)) {
      const platform = instanceId ? repos.channels.platformOf(instanceId) : null;
      names.set(key, platform ? known(platform, userId) : scopeKey === GLOBAL_SCOPE_KEY ? nameAnywhere(userId) : null);
    }
    return names.get(key) ?? null;
  };
  const eventView = (event: LearningEvent) => ({
    ...event,
    summary: redact(event.summary),
    before: redactState(event.before),
    after: redactState(event.after),
    evidence: evidenceView(event, repos),
    originName: nameOf(event.scopeKey, event.originUserId),
  });

  if (first === "overview" && second === undefined && method === "GET") {
    const now = Date.now();
    const values = deps.settings?.();
    const weeks = Array.from({ length: WEEKS }, (_, i) => {
      const until = now - (WEEKS - 1 - i) * WEEK_MS;
      const since = until - WEEK_MS;
      const events = learningEvents.stats(since, until);
      const count = (match: (e: (typeof events)[number]) => boolean) => events.filter(match).reduce((sum, e) => sum + e.n, 0);
      const tokensUntil = repos.usage.countPurpose("learning", until).tokens;
      return {
        since, until,
        ...outcomes.stats(since, until),
        lessonsAdded: count((e) => e.kind === "lesson" && e.action === "add" && e.status === "applied"),
        lessonsRetired: count((e) => e.kind === "lesson" && (e.action === "retire" || e.action === "merge") && e.status === "applied"),
        facts: count((e) => (e.kind === "fact" || e.kind === "profile") && e.status === "applied"),
        skillsCreated: count((e) => e.kind === "skill" && e.action === "create" && e.status === "applied"),
        skillsUpdated: count((e) => e.kind === "skill" && e.action === "update" && e.status === "applied"),
        skillsRetired: count((e) => e.kind === "skill" && e.action === "disable" && e.status === "applied"),
        preferences: count((e) => e.kind === "preference" && e.status === "applied"),
        undone: count((e) => e.status === "undone"),
        rejected: count((e) => e.status === "rejected"),
        tokens: Math.max(0, repos.usage.countPurpose("learning", since).tokens - tokensUntil),
      };
    });
    return json({
      modes: values ? {
        factLearningMode: values.factLearningMode, lessonLearningMode: values.lessonLearningMode,
        preferenceLearningMode: values.preferenceLearningMode, learningMode: values.learningMode,
        reflectionEnabled: values.reflectionEnabled, learningDailyTokens: values.learningDailyTokens,
        learningWeeklySummary: values.learningWeeklySummary, autonomousLearningEnabled: values.autonomousLearningEnabled,
      } : null,
      budget: learning.budget.state(now),
      pending: learningEvents.countPending(),
      // One source for the week's lesson figures (DU-99): the ledger, as in `weeks`, so the dashboard and this page agree
      // and an undone change counts nowhere; how many are live comes from the lessons themselves.
      lessons: { added: weeks.at(-1)!.lessonsAdded, retired: weeks.at(-1)!.lessonsRetired, live: lessons.stats(now - WEEK_MS, now).live },
      weeks,
    });
  }

  if (first === "events") {
    if (second === undefined && method === "GET") {
      const status = query("status") === null ? undefined : validate(z.enum(LEARNING_STATUSES), query("status"), "status");
      const kind = query("kind") === null ? undefined : validate(z.enum(LEARNING_KINDS), query("kind"), "kind");
      const scopeKey = query("scope") === null ? undefined : validate(anyScope, query("scope"), "scope");
      const limit = validate(z.coerce.number().int().min(1).max(200), query("limit") ?? "50", "limit");
      const beforeId = query("before") === null ? undefined : validate(positiveId, query("before"), "before");
      const rows = learningEvents.list({ status, kind, scopeKey, limit, beforeId });
      return json({
        events: rows.map(eventView),
        pending: learningEvents.countPending(),
        nextBefore: rows.length === limit ? rows[rows.length - 1]!.id : null,
      });
    }
    if (second !== undefined && third !== undefined && method === "POST") {
      const id = validate(positiveId, second, "id");
      const event = third === "approve" ? learning.ledger.approve(id, "admin")
        : third === "reject" ? learning.ledger.reject(id, "admin")
          : third === "undo" ? learning.ledger.undo(id, "admin")
            : null;
      return event ? json({ event: eventView(event) }) : null;
    }
    return null;
  }

  if (first === "lessons") {
    if (second === undefined && method === "GET") {
      const scopeKey = query("scope") === null ? undefined : validate(anyScope, query("scope"), "scope");
      const kind = query("kind") === null ? undefined : validate(z.enum(LESSON_KINDS), query("kind"), "kind");
      const retired = query("retired") === "1";
      const limit = validate(z.coerce.number().int().min(1).max(200), query("limit") ?? "100", "limit");
      const beforeId = query("before") === null ? undefined : validate(positiveId, query("before"), "before");
      const rows = lessons.list({ scopeKey, kind, retired, limit, beforeId });
      // How many lessons of each reach this scope and view hold in all (DEF-03): a page shows the newest `limit`, and
      // its groups would otherwise pass for the whole. A first page that holds everything is counted as it stands.
      const kindCounts = Object.fromEntries(LESSON_KINDS.map((k) => [k, 0])) as Record<(typeof LESSON_KINDS)[number], number>;
      if (beforeId === undefined && kind === undefined && rows.length < limit) {
        for (const lesson of rows) kindCounts[lesson.kind]++;
      } else {
        let cursor: number | undefined;
        for (let pages = 0; pages < COUNT_PAGES; pages++) {
          const page = lessons.list({ scopeKey, retired, limit: COUNT_PAGE, beforeId: cursor });
          // An empty page ends the count, whatever page size the repository grants.
          if (page.length === 0) break;
          for (const lesson of page) kindCounts[lesson.kind]++;
          cursor = page[page.length - 1]!.id;
        }
      }
      return json({
        lessons: rows.map((lesson) => ({ ...lessonView(lesson), subjectName: lesson.kind === "member" ? nameOf(lesson.scopeKey, lesson.subject) : null })),
        scopes: lessons.scopes(),
        caps: LESSON_CAPS,
        kindCounts,
        nextBefore: rows.length === limit ? rows[rows.length - 1]!.id : null,
      });
    }
    if (second === undefined && method === "POST") {
      const input = await body(req, z.strictObject({
        scopeKey: anyScope, kind: z.enum(LESSON_KINDS), subject: z.string().trim().max(64).optional(), text: lessonText,
      }));
      const reach = { kind: input.kind, scopeKey: input.scopeKey, subject: input.subject ?? "" };
      if (!validReach(reach)) throw new LearningRouteError(400, msg("api.learning.lessonReach"), "LESSON_REACH_INVALID", "kind");
      return json({ lesson: lessonView(learning.lessons.adminAdd(reach, input.text)) }, { status: 201 });
    }
    if (second !== undefined && third === undefined && (method === "PUT" || method === "DELETE")) {
      const id = validate(positiveId, second, "id");
      if (method === "DELETE") {
        if (!learning.lessons.adminRetire(id)) throw new LearningRouteError(404, msg("api.learning.lessonNotFound"), "LESSON_NOT_FOUND");
        return json({ retired: true });
      }
      const input = await body(req, z.strictObject({ text: lessonText }));
      const lesson = learning.lessons.adminEdit(id, input.text);
      if (!lesson) throw new LearningRouteError(404, msg("api.learning.lessonNotFound"), "LESSON_NOT_FOUND");
      return json({ lesson: lessonView(lesson) });
    }
    if (second !== undefined && third === "restore" && method === "POST") {
      const lesson = learning.lessons.adminRestore(validate(positiveId, second, "id"));
      if (!lesson) throw new LearningRouteError(404, msg("api.learning.retiredLessonNotFound"), "LESSON_NOT_FOUND");
      return json({ lesson: lessonView(lesson) });
    }
    return null;
  }

  // One conversation's own switch: off means nothing is learned from it (what was learned before stays in use).
  if (first === "chat" && second === undefined && (method === "GET" || method === "PUT")) {
    const scopeKey = validate(conversationScope, query("scope"), "scope");
    const chat = method === "PUT"
      ? repos.settings.updateChatConfig(scopeKey, await body(req, z.strictObject({ learningEnabled: z.boolean() })))
      : repos.settings.getChat(scopeKey);
    if (!chat) throw new LearningRouteError(404, msg("api.common.chatNotFound"), "CHAT_NOT_FOUND");
    return json({ scopeKey, learningEnabled: chat.learningEnabled });
  }
  return null;
}
