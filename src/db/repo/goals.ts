import { randomBytes } from "node:crypto";
import type { Db } from "../client";

/**
 * Persistent goals (schema v5). A goal belongs to one conversation scope and
 * runs with the live capabilities of its creator; it wakes on its heartbeat
 * (`cadenceMin`), on a one-shot time (`nextWakeAt`) or on a chat event.
 */
export const GOAL_STATUSES = ["active", "paused", "completed", "cancelled"] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const GOAL_TRIGGERS = ["heartbeat", "followup", "event", "manual"] as const;
export type GoalTrigger = (typeof GOAL_TRIGGERS)[number];

export const GOAL_RUN_STATUSES = ["acted", "skipped", "completed", "failed"] as const;
export type GoalRunStatus = (typeof GOAL_RUN_STATUSES)[number];

export const GOAL_ID_RE = /^goal_[0-9a-f]{8}$/;
/** Largest `state_md`, in UTF-8 bytes. */
export const MAX_GOAL_STATE_BYTES = 16 * 1024;
export const MAX_GOAL_RUN_SUMMARY_CHARS = 500;
export const MAX_GOAL_KEYWORDS = 10;
export const MAX_GOAL_KEYWORD_CHARS = 64;
const MAX_WEBHOOK_TAG_CHARS = 64;
const MAX_LIST = 500;
const RUN_RETENTION_PER_GOAL = 200;

export interface GoalEventTrigger {
  /** Case-insensitive substrings matched against new chat messages in the goal's scope. */
  keywords?: string[];
  /** Wake when a member joins the goal's group. */
  onMemberJoin?: boolean;
  /** Wake on a webhook event carrying this tag. */
  webhookTag?: string;
}

/** Settings of a goal beside its schedule and its trigger (`settings_json`, schema v12). */
export interface GoalSettings {
  skills?: string[];
  /**
   * DU-21: the daily window (`HH:MM`, the service's time zone, may wrap midnight) in which the goal wakes on its own.
   * Outside it a timed wakeup waits for the window to open and an event does not wake the goal.
   */
  activeHours?: { start: string; end: string };
}

const GOAL_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Only what a goal's settings may hold, in its stored form; anything malformed is left out. */
export function normalizeGoalSettings(value: unknown): GoalSettings {
  const { activeHours: hours, skills } = (value ?? {}) as GoalSettings;
  const settings: GoalSettings = {};
  if (hours && typeof hours.start === "string" && typeof hours.end === "string"
    && GOAL_HHMM_RE.test(hours.start) && GOAL_HHMM_RE.test(hours.end) && hours.start !== hours.end) {
    settings.activeHours = { start: hours.start, end: hours.end };
  }
  if (Array.isArray(skills) && skills.length && skills.every((id) => typeof id === "string")) settings.skills = skills;
  return settings;
}

export interface Goal {
  id: string;
  scopeKey: string;
  /** Platform user id of the creator, or `ADMIN_ACTOR` for the Web Admin Console. */
  ownerId: string;
  /** The creator was an owner when the goal was created. */
  byOwner: boolean;
  title: string;
  objective: string;
  successCriteria: string;
  /** Heartbeat interval in minutes; 0 is a one-shot or event-only goal. */
  cadenceMin: number;
  eventTrigger: GoalEventTrigger;
  settings: GoalSettings;
  status: GoalStatus;
  stateMd: string;
  nextWakeAt: number | null;
  lastRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewGoal {
  scopeKey: string;
  ownerId: string;
  byOwner: boolean;
  title: string;
  objective: string;
  successCriteria?: string;
  cadenceMin?: number;
  eventTrigger?: GoalEventTrigger;
  settings?: GoalSettings;
  status?: GoalStatus;
  stateMd?: string;
  nextWakeAt?: number | null;
  createdAt?: number;
}

export type GoalPatch = Partial<Pick<Goal,
  "title" | "objective" | "successCriteria" | "cadenceMin" | "eventTrigger" | "settings" | "status" | "stateMd" | "nextWakeAt" | "lastRunAt">>;

export interface GoalRun {
  id: number;
  goalId: string;
  trigger: GoalTrigger;
  status: GoalRunStatus;
  summary: string;
  startedAt: number;
  finishedAt: number;
}

interface GoalRow {
  id: string;
  scope_key: string;
  owner_id: string;
  by_owner: number;
  title: string;
  objective: string;
  success_criteria: string;
  cadence_min: number;
  event_trigger_json: string;
  settings_json: string;
  status: string;
  state_md: string;
  next_wake_at: number | null;
  last_run_at: number | null;
  created_at: number;
  updated_at: number;
}

interface GoalRunRow {
  id: number;
  goal_id: string;
  trigger: string;
  status: string;
  summary: string;
  started_at: number;
  finished_at: number;
}

const oneOf = <T extends string>(values: readonly T[], value: string, fallback: T): T =>
  (values as readonly string[]).includes(value) ? (value as T) : fallback;

/** Drops anything but the known, well-formed trigger fields. */
export function normalizeEventTrigger(raw: unknown): GoalEventTrigger {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: GoalEventTrigger = {};
  if (Array.isArray(r.keywords)) {
    const keywords = [...new Set(r.keywords
      .filter((k): k is string => typeof k === "string")
      .map((k) => k.trim().slice(0, MAX_GOAL_KEYWORD_CHARS))
      .filter(Boolean))].slice(0, MAX_GOAL_KEYWORDS);
    if (keywords.length) out.keywords = keywords;
  }
  if (r.onMemberJoin === true) out.onMemberJoin = true;
  if (typeof r.webhookTag === "string" && r.webhookTag.trim()) out.webhookTag = r.webhookTag.trim().slice(0, MAX_WEBHOOK_TAG_CHARS);
  return out;
}

export function hasEventTrigger(t: GoalEventTrigger): boolean {
  return !!(t.keywords?.length || t.onMemberJoin || t.webhookTag);
}

function parseTrigger(json: string): GoalEventTrigger {
  try {
    return normalizeEventTrigger(JSON.parse(json));
  } catch {
    return {};
  }
}

/** Cuts `text` to at most `max` UTF-8 bytes without splitting a character. */
export function clipUtf8(text: string, max = MAX_GOAL_STATE_BYTES): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= max) return text;
  let end = max;
  // Step back over continuation bytes so the cut lands on a character boundary.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function clipChars(text: string, max: number): string {
  const chars = [...text.trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

function parseSettings(text: string): GoalSettings {
  try {
    return normalizeGoalSettings(JSON.parse(text));
  } catch {
    return {};
  }
}

function toGoal(row: GoalRow): Goal {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    ownerId: row.owner_id,
    byOwner: row.by_owner === 1,
    title: row.title,
    objective: row.objective,
    successCriteria: row.success_criteria,
    cadenceMin: row.cadence_min,
    eventTrigger: parseTrigger(row.event_trigger_json),
    settings: parseSettings(row.settings_json),
    status: oneOf(GOAL_STATUSES, row.status, "paused"),
    stateMd: row.state_md,
    nextWakeAt: row.next_wake_at,
    lastRunAt: row.last_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRun(row: GoalRunRow): GoalRun {
  return {
    id: row.id,
    goalId: row.goal_id,
    trigger: oneOf(GOAL_TRIGGERS, row.trigger, "manual"),
    status: oneOf(GOAL_RUN_STATUSES, row.status, "failed"),
    summary: row.summary,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/** `goals` and `goal_runs`. */
export class GoalsRepo {
  constructor(private readonly db: Db) {}

  create(g: NewGoal): Goal {
    const now = g.createdAt ?? Date.now();
    let id: string;
    do {
      id = `goal_${randomBytes(4).toString("hex")}`;
    } while (this.get(id));
    const row = this.db
      .query<GoalRow, Record<string, string | number | null>>(
        `INSERT INTO goals (id, scope_key, owner_id, by_owner, title, objective, success_criteria, cadence_min,
           event_trigger_json, settings_json, status, state_md, next_wake_at, last_run_at, created_at, updated_at)
         VALUES ($id, $scope, $owner, $by_owner, $title, $objective, $criteria, $cadence,
           $trigger, $settings, $status, $state, $next, NULL, $now, $now) RETURNING *`,
      )
      .get({
        id,
        scope: g.scopeKey,
        owner: g.ownerId,
        by_owner: g.byOwner ? 1 : 0,
        title: g.title,
        objective: g.objective,
        criteria: g.successCriteria ?? "",
        cadence: Math.max(0, Math.trunc(g.cadenceMin ?? 0)),
        trigger: JSON.stringify(normalizeEventTrigger(g.eventTrigger)),
        settings: JSON.stringify(normalizeGoalSettings(g.settings)),
        status: g.status ?? "active",
        state: clipUtf8(g.stateMd ?? ""),
        next: g.nextWakeAt ?? null,
        now,
      });
    return toGoal(row!);
  }

  get(id: string): Goal | null {
    const row = this.db.query<GoalRow, [string]>("SELECT * FROM goals WHERE id = ?").get(id);
    return row ? toGoal(row) : null;
  }

  /** The console caps only history. Every open goal remains manageable. */
  listForConsole(scopeKey?: string): Goal[] {
    return this.db.query<GoalRow, [string | null, number]>(
      `WITH scoped AS (SELECT * FROM goals WHERE (?1 IS NULL OR scope_key = ?1)),
       history AS (SELECT * FROM scoped WHERE status IN ('completed', 'cancelled') ORDER BY created_at DESC, id LIMIT ?2)
       SELECT * FROM scoped WHERE status IN ('active', 'paused')
       UNION ALL SELECT * FROM history ORDER BY created_at DESC, id`,
    ).all(scopeKey ?? null, MAX_LIST).map(toGoal);
  }

  /** Newest first. */
  list(q: { scopeKey?: string; status?: GoalStatus; limit?: number } = {}): Goal[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { n: Math.max(1, Math.min(q.limit ?? MAX_LIST, MAX_LIST)) };
    if (q.scopeKey !== undefined) {
      where.push("scope_key = $scope");
      params.scope = q.scopeKey;
    }
    if (q.status) {
      where.push("status = $status");
      params.status = q.status;
    }
    return this.db
      .query<GoalRow, Record<string, string | number>>(
        `SELECT * FROM goals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id LIMIT $n`,
      )
      .all(params)
      .map(toGoal);
  }

  /** Active goals whose wake time has come, earliest first. */
  listDue(now: number, limit = 20): Goal[] {
    return this.db
      .query<GoalRow, [number, number]>(
        "SELECT * FROM goals WHERE status = 'active' AND next_wake_at IS NOT NULL AND next_wake_at <= ? ORDER BY next_wake_at, id LIMIT ?",
      )
      .all(now, Math.max(1, Math.min(limit, MAX_LIST)))
      .map(toGoal);
  }

  /** Active goals with at least one event trigger, in one scope or (without `scopeKey`) everywhere. */
  listEventCandidates(scopeKey?: string, webhookTag?: string): Goal[] {
    const params: Record<string, string> = {};
    let condition = "";
    if (scopeKey !== undefined) {
      condition += " AND scope_key = $scope";
      params.scope = scopeKey;
    }
    if (webhookTag !== undefined) {
      condition += " AND CASE WHEN json_valid(event_trigger_json) THEN json_extract(event_trigger_json, '$.webhookTag') END = $tag";
      params.tag = webhookTag;
    }
    const rows = this.db.query<GoalRow, typeof params>(
      `SELECT * FROM goals WHERE status = 'active' AND event_trigger_json <> '{}'${condition} ORDER BY id`,
    ).all(params);
    return rows.map(toGoal).filter((g) => hasEventTrigger(g.eventTrigger));
  }

  countActive(scopeKey: string): number {
    return this.db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM goals WHERE scope_key = ? AND status IN ('active', 'paused')")
      .get(scopeKey)?.n ?? 0;
  }

  update(id: string, patch: GoalPatch, now = Date.now()): Goal | null {
    const sets: string[] = [];
    const params: Record<string, string | number | null> = { id, now };
    const set = (column: string, value: string | number | null) => {
      sets.push(`${column} = $${column}`);
      params[column] = value;
    };
    if (patch.title !== undefined) set("title", patch.title);
    if (patch.objective !== undefined) set("objective", patch.objective);
    if (patch.successCriteria !== undefined) set("success_criteria", patch.successCriteria);
    if (patch.cadenceMin !== undefined) set("cadence_min", Math.max(0, Math.trunc(patch.cadenceMin)));
    if (patch.eventTrigger !== undefined) set("event_trigger_json", JSON.stringify(normalizeEventTrigger(patch.eventTrigger)));
    if (patch.settings !== undefined) set("settings_json", JSON.stringify(normalizeGoalSettings(patch.settings)));
    if (patch.status !== undefined) set("status", patch.status);
    if (patch.stateMd !== undefined) set("state_md", clipUtf8(patch.stateMd));
    if (patch.nextWakeAt !== undefined) set("next_wake_at", patch.nextWakeAt);
    if (patch.lastRunAt !== undefined) set("last_run_at", patch.lastRunAt);
    if (!sets.length) return this.get(id);
    const row = this.db
      .query<GoalRow, Record<string, string | number | null>>(
        `UPDATE goals SET ${sets.join(", ")}, updated_at = $now WHERE id = $id RETURNING *`,
      )
      .get(params);
    return row ? toGoal(row) : null;
  }

  delete(id: string): boolean {
    return this.db.query("DELETE FROM goals WHERE id = ?").run(id).changes > 0;
  }

  /** Records one wakeup (summary already redacted by the caller) and keeps the newest 200 per goal. */
  recordRun(r: Omit<GoalRun, "id">): GoalRun {
    return this.db.transaction(() => {
      const row = this.db
        .query<GoalRunRow, Record<string, string | number>>(
          `INSERT INTO goal_runs (goal_id, trigger, status, summary, started_at, finished_at)
           VALUES ($goal, $trigger, $status, $summary, $started, $finished) RETURNING *`,
        )
        .get({
          goal: r.goalId,
          trigger: r.trigger,
          status: r.status,
          summary: clipChars(r.summary, MAX_GOAL_RUN_SUMMARY_CHARS),
          started: r.startedAt,
          finished: r.finishedAt,
        });
      this.db.query(
        `DELETE FROM goal_runs WHERE goal_id = ? AND id NOT IN (
           SELECT id FROM goal_runs WHERE goal_id = ? ORDER BY started_at DESC, id DESC LIMIT ?)`,
      ).run(r.goalId, r.goalId, RUN_RETENTION_PER_GOAL);
      return toRun(row!);
    })();
  }

  /** Newest first. */
  runs(goalId: string, limit = 20): GoalRun[] {
    return this.db
      .query<GoalRunRow, [string, number]>("SELECT * FROM goal_runs WHERE goal_id = ? ORDER BY started_at DESC, id DESC LIMIT ?")
      .all(goalId, Math.max(1, Math.min(limit, RUN_RETENTION_PER_GOAL)))
      .map(toRun);
  }

  latestRun(goalId: string): GoalRun | null {
    return this.runs(goalId, 1)[0] ?? null;
  }
}
