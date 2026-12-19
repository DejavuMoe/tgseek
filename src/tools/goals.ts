import { z } from "zod";
import { GOAL_ID_RE, MAX_GOAL_KEYWORD_CHARS, MAX_GOAL_KEYWORDS, MAX_GOAL_STATE_BYTES, type Goal, type GoalPatch } from "../db/repo/goals";
import {
  GOAL_CRITERIA_MAX,
  GOAL_OBJECTIVE_MAX,
  GOAL_TITLE_MAX,
  GoalError,
  MAX_GOAL_CADENCE_MIN,
  type GoalEngine,
} from "../goals/engine";
import { ENDED_ARCHIVE_MS } from "../db/repo/jobs";
import { td } from "../i18n";
import { formatLocal, HHMM_RE } from "../util/time";
import { defineTool, ToolError, type ToolContext } from "./types";

const MAX_LISTED = 50;
const MAX_FOLLOWUP_MINUTES = 43_200;
const SELF_TOOL_MENTION = /\bself_(?:delete|mute|unmute|ban|kick)\b/i;

function assertNoSelfServiceInGoal(ctx: ToolContext, title: string, detail: string): void {
  if (ctx.caller.isOwner || ctx.caller.caps.has("mod") || (ctx.caller.tools?.mod?.size ?? 0) > 0) return;
  if (SELF_TOOL_MENTION.test(`${title} ${detail}`)) {
    throw new ToolError(
      "Self-service tools (self_delete, self_mute, self_kick, etc.) cannot run in scheduled follow-ups or goals. Perform the action in the current turn instead, or ask a moderator.",
    );
  }
}

function engine(ctx: ToolContext): GoalEngine {
  const goals = ctx.services.goals;
  if (!goals) throw new ToolError("Goals are not enabled.");
  return goals;
}

/** Engine validation errors are user-facing: they go back to the model verbatim. */
function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof GoalError) throw new ToolError(err.msg ?? err.message);
    throw err;
  }
}

function at(ctx: ToolContext, ms: number | null): string | null {
  return ms === null ? null : formatLocal(ms, ctx.services.timeZone, true, "en");
}

/**
 * Owners reach goals in every scope; anyone else only sees the goals of the
 * current conversation and changes only the goals they created, because a
 * goal runs with its creator's capabilities.
 */
function load(ctx: ToolContext, id: string | undefined, mutate: boolean): Goal {
  const goalId = id ?? ctx.goalId;
  if (!goalId) throw new ToolError("Provide the goal ID (goal_id).");
  const goal = ctx.services.repos.goals.get(goalId);
  if (!goal || (!ctx.caller.isOwner && goal.scopeKey !== ctx.scope.key)) throw new ToolError("Goal not found.");
  if (mutate && !ctx.caller.isOwner && goal.ownerId !== ctx.caller.id) {
    throw new ToolError("You can only change goals you created.");
  }
  return goal;
}

function creatorId(ctx: ToolContext): string {
  if (ctx.caller.id === null) throw new ToolError("An anonymous admin cannot create goals. Post as yourself and try again.");
  return ctx.caller.id;
}

function summary(ctx: ToolContext, g: Goal) {
  return {
    id: g.id,
    title: g.title,
    status: g.status,
    scopeKey: g.scopeKey,
    cadenceMinutes: g.cadenceMin,
    ...(g.settings.skills ? { skills: g.settings.skills } : {}),
    ...(g.settings.activeHours ? { activeHours: g.settings.activeHours } : {}),
    nextWake: at(ctx, g.nextWakeAt),
    lastRun: at(ctx, g.lastRunAt),
  };
}

function detail(ctx: ToolContext, g: Goal) {
  return {
    ...summary(ctx, g),
    objective: g.objective,
    successCriteria: g.successCriteria,
    eventTrigger: g.eventTrigger,
    stateMd: g.stateMd,
    recentRuns: ctx.services.repos.goals.runs(g.id, 5).map((r) => ({
      trigger: r.trigger, status: r.status, summary: r.summary, at: at(ctx, r.startedAt),
    })),
  };
}

const keywords = z.array(z.string().trim().min(1).max(MAX_GOAL_KEYWORD_CHARS)).max(MAX_GOAL_KEYWORDS);

const goalManage = defineTool({
  name: "goal_manage",
  description:
    "Manage long-running goals: a goal wakes you automatically on its heartbeat interval or on a keyword / member-join event, so you keep working on it with your progress notes until it is done. "
    + "create creates one in the current conversation; list/get view goals; update changes the content, heartbeat interval or triggers; pause/resume/complete/cancel change the status; "
    + "update_state overwrites the progress notes (Markdown). During a goal wakeup, goal_id may be omitted to mean the current goal. "
    + "Self-service tools (self_delete, self_mute, etc.) are never available in goal wakeups or background tasks; do not schedule a goal or follow-up that relies on them.",
  schema: z.object({
    action: z.enum(["create", "list", "get", "update", "pause", "resume", "complete", "cancel", "update_state"]),
    goal_id: z.string().regex(GOAL_ID_RE).optional(),
    title: z.string().trim().min(1).max(GOAL_TITLE_MAX).optional(),
    objective: z.string().trim().min(1).max(GOAL_OBJECTIVE_MAX).optional(),
    success_criteria: z.string().trim().max(GOAL_CRITERIA_MAX).optional(),
    cadence_minutes: z.number().int().min(0).max(MAX_GOAL_CADENCE_MIN).optional()
      .describe("Heartbeat interval in minutes; 0 means no fixed schedule; if not 0, at least 5 minutes"),
    keywords: keywords.optional().describe("Wake the goal when any of these keywords appears in the conversation (case-insensitive)"),
    on_member_join: z.boolean().optional().describe("Wake the goal when a new member joins"),
    next_wake_minutes: z.number().int().min(1).max(MAX_GOAL_CADENCE_MIN).optional().describe("Wake once after this many minutes"),
    skills: z.array(z.string().trim().min(1).max(64)).max(5).optional()
      .describe("Distinct skill IDs enabled here. Read them first on every wakeup using skill_read. [] clears."),
    active_hours: z.object({ start: z.string().regex(HHMM_RE), end: z.string().regex(HHMM_RE) }).nullable().optional()
      .describe("Daily window (HH:MM, the service's time zone, may wrap midnight) in which the goal wakes on its own; outside it a timed wakeup waits for the window and events do not wake it. null removes the window"),
    state_md: z.string().max(MAX_GOAL_STATE_BYTES).optional().describe("The complete progress notes to write with update_state"),
  }),
  anyOf: ["task", "system"],
  scopes: ["dm", "chat"],
  phase: 1,
  maxResultChars: 32_000,
  visible: (ctx) => !!ctx.services.goals,
  async execute(args, ctx) {
    const hasTaskPrivilege = ctx.caller.isOwner || ctx.caller.caps.has("task") || ctx.caller.caps.has("system");
    if (!hasTaskPrivilege) {
      if (!ctx.goalId) throw new ToolError("You do not have permission to manage goals.");
      if (args.action !== "get" && args.action !== "update_state" && args.action !== "complete") {
        throw new ToolError("During this wakeup, only get, update_state, and complete on the current goal are allowed.");
      }
      if (args.goal_id !== undefined && args.goal_id !== ctx.goalId) {
        throw new ToolError("You can only update the current goal during this wakeup.");
      }
    }
    const goals = engine(ctx);
    const { repos } = ctx.services;
    const now = Date.now();
    const trigger = (base: Goal["eventTrigger"]) =>
      args.keywords === undefined && args.on_member_join === undefined
        ? undefined
        : {
          ...base,
          keywords: args.keywords ?? base.keywords,
          onMemberJoin: args.on_member_join ?? base.onMemberJoin,
        };
    switch (args.action) {
      case "create": {
        if (!args.title || !args.objective) throw new ToolError("Creating a goal needs title and objective.");
        assertNoSelfServiceInGoal(ctx, args.title, args.objective);
        const goal = guard(() => goals.create({
          scopeKey: ctx.scope.key,
          ownerId: creatorId(ctx),
          byOwner: ctx.caller.isOwner,
          title: args.title!,
          objective: args.objective!,
          successCriteria: args.success_criteria,
          cadenceMin: args.cadence_minutes ?? 0,
          eventTrigger: trigger({}),
          settings: { activeHours: args.active_hours ?? undefined, skills: args.skills },
          stateMd: args.state_md,
          ...(args.next_wake_minutes ? { nextWakeAt: now + args.next_wake_minutes * 60_000 } : {}),
        }));
        return { created: summary(ctx, goal) };
      }
      case "list": {
        // Goals that ended more than a week ago are archived: left out of the list, still found by id (DU-95).
        const now = Date.now();
        const archived = (g: Goal) => (g.status === "completed" || g.status === "cancelled") && now - g.updatedAt >= ENDED_ARCHIVE_MS;
        const all = repos.goals.list({ scopeKey: ctx.caller.isOwner ? undefined : ctx.scope.key });
        const listed = all.filter((g) => !archived(g)).slice(0, MAX_LISTED);
        const left = all.filter(archived).length;
        return { goals: listed.map((g) => summary(ctx, g)), ...(left ? { archived: left } : {}) };
      }
      case "get":
        return detail(ctx, load(ctx, args.goal_id, false));
      case "update": {
        const goal = load(ctx, args.goal_id, true);
        const patch: GoalPatch = {};
        if (args.title !== undefined) patch.title = args.title;
        if (args.objective !== undefined) patch.objective = args.objective;
        if (args.success_criteria !== undefined) patch.successCriteria = args.success_criteria;
        if (args.cadence_minutes !== undefined) patch.cadenceMin = args.cadence_minutes;
        if (args.next_wake_minutes !== undefined) patch.nextWakeAt = now + args.next_wake_minutes * 60_000;
        if (args.state_md !== undefined) patch.stateMd = args.state_md;
        if (args.active_hours !== undefined || args.skills !== undefined) {
          patch.settings = {
            activeHours: args.active_hours === undefined ? goal.settings.activeHours : args.active_hours ?? undefined,
            skills: args.skills ?? goal.settings.skills,
          };
        }
        const eventTrigger = trigger(goal.eventTrigger);
        if (eventTrigger) patch.eventTrigger = eventTrigger;
        if (!Object.keys(patch).length) throw new ToolError("There is nothing to change.");
        return { updated: summary(ctx, guard(() => goals.update(goal.id, patch))) };
      }
      case "update_state": {
        const goal = load(ctx, args.goal_id, true);
        if (args.state_md === undefined) throw new ToolError("Provide state_md.");
        const updated = guard(() => goals.update(goal.id, { stateMd: args.state_md }));
        return { goalId: goal.id, stateBytes: new TextEncoder().encode(updated.stateMd).byteLength };
      }
      case "pause":
      case "resume":
      case "complete":
      case "cancel": {
        const goal = load(ctx, args.goal_id, true);
        const status = ({ pause: "paused", resume: "active", complete: "completed", cancel: "cancelled" } as const)[args.action];
        return { updated: summary(ctx, guard(() => goals.update(goal.id, { status }))) };
      }
    }
  },
});

const scheduleFollowup = defineTool({
  name: "schedule_followup",
  description:
    "Schedule one wakeup for yourself: at that time you come back to the current conversation with this note and follow up (e.g. a reminder later, or checking a result after a while). "
    + "Called during a goal wakeup, it reschedules the current goal's next wakeup instead. "
    + "Self-service tools (self_delete, self_mute, etc.) are never available in goal wakeups or background tasks; do not schedule a goal or follow-up that relies on them.",
  schema: z.object({
    delay_minutes: z.number().int().min(1).max(MAX_FOLLOWUP_MINUTES),
    title: z.string().trim().min(1).max(GOAL_TITLE_MAX),
    note: z.string().trim().max(GOAL_OBJECTIVE_MAX).default("").describe("What to do then, and the context needed"),
  }),
  anyOf: ["chat", "task", "system"],
  scopes: ["dm", "chat"],
  phase: 1,
  visible: (ctx) => !!ctx.services.goals,
  async execute({ delay_minutes, title, note }, ctx) {
    const goals = engine(ctx);
    const wakeAt = Date.now() + delay_minutes * 60_000;
    if (ctx.goalId) {
      const goal = load(ctx, ctx.goalId, true);
      // The progress notes are a stored record: written in the installation's default locale.
      const when = formatLocal(wakeAt, ctx.services.timeZone, true);
      const line = note ? td("goals.followup.noteWithDetail", { at: when, title, note }) : td("goals.followup.note", { at: when, title });
      const updated = guard(() => goals.update(goal.id, {
        nextWakeAt: wakeAt,
        stateMd: goal.stateMd ? `${goal.stateMd}\n${line}` : line,
      }));
      return { goalId: updated.id, rescheduled: true, nextWake: at(ctx, wakeAt) };
    }
    assertNoSelfServiceInGoal(ctx, title, note);
    const goal = guard(() => goals.create({
      scopeKey: ctx.scope.key,
      ownerId: creatorId(ctx),
      byOwner: ctx.caller.isOwner,
      title,
      objective: note || title,
      cadenceMin: 0,
      nextWakeAt: wakeAt,
    }));
    return { goalId: goal.id, scheduled: true, nextWake: at(ctx, wakeAt) };
  },
});

export const GOAL_TOOLS = [goalManage, scheduleFollowup] as const;
