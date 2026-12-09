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
import { formatLocal } from "../util/time";
import { defineTool, ToolError, type ToolContext } from "./types";

const MAX_LISTED = 50;
const MAX_FOLLOWUP_MINUTES = 43_200;

function engine(ctx: ToolContext): GoalEngine {
  const goals = ctx.services.goals;
  if (!goals) throw new ToolError("目标功能未启用。");
  return goals;
}

/** Engine validation errors are user-facing: they go back to the model verbatim. */
function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof GoalError) throw new ToolError(err.message);
    throw err;
  }
}

function at(ctx: ToolContext, ms: number | null): string | null {
  return ms === null ? null : formatLocal(ms, ctx.services.timeZone, true);
}

/**
 * Owners reach goals in every scope; anyone else only sees the goals of the
 * current conversation and changes only the goals they created, because a
 * goal runs with its creator's capabilities.
 */
function load(ctx: ToolContext, id: string | undefined, mutate: boolean): Goal {
  const goalId = id ?? ctx.goalId;
  if (!goalId) throw new ToolError("请提供目标 ID（goal_id）。");
  const goal = ctx.services.repos.goals.get(goalId);
  if (!goal || (!ctx.caller.isOwner && goal.scopeKey !== ctx.scope.key)) throw new ToolError("未找到此目标。");
  if (mutate && !ctx.caller.isOwner && goal.ownerId !== ctx.caller.id) {
    throw new ToolError("只能修改自己创建的目标。");
  }
  return goal;
}

function creatorId(ctx: ToolContext): string {
  if (ctx.caller.id === null) throw new ToolError("匿名管理员无法创建目标，请以个人身份发言后再试。");
  return ctx.caller.id;
}

function summary(ctx: ToolContext, g: Goal) {
  return {
    id: g.id,
    title: g.title,
    status: g.status,
    scopeKey: g.scopeKey,
    cadenceMinutes: g.cadenceMin,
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
    "管理长期目标：目标会按心跳间隔或关键词/入群事件自动唤醒你，带着进度笔记继续推进，直到完成。"
    + "create 在当前会话创建；list/get 查看；update 修改内容、心跳间隔或触发条件；pause/resume/complete/cancel 改变状态；"
    + "update_state 覆盖写入进度笔记（Markdown）。在目标唤醒中可省略 goal_id，表示当前目标。",
  schema: z.object({
    action: z.enum(["create", "list", "get", "update", "pause", "resume", "complete", "cancel", "update_state"]),
    goal_id: z.string().regex(GOAL_ID_RE).optional(),
    title: z.string().trim().min(1).max(GOAL_TITLE_MAX).optional(),
    objective: z.string().trim().min(1).max(GOAL_OBJECTIVE_MAX).optional(),
    success_criteria: z.string().trim().max(GOAL_CRITERIA_MAX).optional(),
    cadence_minutes: z.number().int().min(0).max(MAX_GOAL_CADENCE_MIN).optional()
      .describe("心跳间隔（分钟），0 表示不定时；非 0 时至少 5 分钟"),
    keywords: keywords.optional().describe("会话中出现这些关键词时唤醒目标（不区分大小写）"),
    on_member_join: z.boolean().optional().describe("有新成员入群时唤醒目标"),
    next_wake_minutes: z.number().int().min(1).max(MAX_GOAL_CADENCE_MIN).optional().describe("多少分钟后唤醒一次"),
    state_md: z.string().max(MAX_GOAL_STATE_BYTES).optional().describe("update_state 时写入的完整进度笔记"),
  }),
  anyOf: ["task", "system"],
  scopes: ["dm", "chat"],
  phase: 1,
  maxResultChars: 32_000,
  visible: (ctx) => !!ctx.services.goals,
  async execute(args, ctx) {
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
        if (!args.title || !args.objective) throw new ToolError("创建目标需要 title 和 objective。");
        const goal = guard(() => goals.create({
          scopeKey: ctx.scope.key,
          ownerId: creatorId(ctx),
          byOwner: ctx.caller.isOwner,
          title: args.title!,
          objective: args.objective!,
          successCriteria: args.success_criteria,
          cadenceMin: args.cadence_minutes ?? 0,
          eventTrigger: trigger({}),
          stateMd: args.state_md,
          ...(args.next_wake_minutes ? { nextWakeAt: now + args.next_wake_minutes * 60_000 } : {}),
        }));
        return { created: summary(ctx, goal) };
      }
      case "list": {
        const listed = repos.goals.list({ scopeKey: ctx.caller.isOwner ? undefined : ctx.scope.key, limit: MAX_LISTED });
        return { goals: listed.map((g) => summary(ctx, g)) };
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
        const eventTrigger = trigger(goal.eventTrigger);
        if (eventTrigger) patch.eventTrigger = eventTrigger;
        if (!Object.keys(patch).length) throw new ToolError("没有需要修改的内容。");
        return { updated: summary(ctx, guard(() => goals.update(goal.id, patch))) };
      }
      case "update_state": {
        const goal = load(ctx, args.goal_id, true);
        if (args.state_md === undefined) throw new ToolError("请提供 state_md。");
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
    "预约一次自我唤醒：到时间后你会带着这条备注回到当前会话继续跟进（例如稍后提醒、过一会儿再检查结果）。"
    + "在目标唤醒中调用时，改约的是当前目标的下次唤醒时间。",
  schema: z.object({
    delay_minutes: z.number().int().min(1).max(MAX_FOLLOWUP_MINUTES),
    title: z.string().trim().min(1).max(GOAL_TITLE_MAX),
    note: z.string().trim().max(GOAL_OBJECTIVE_MAX).default("").describe("到时需要做什么、需要的背景"),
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
      const line = `- 跟进（${at(ctx, wakeAt)}）：${title}${note ? `：${note}` : ""}`;
      const updated = guard(() => goals.update(goal.id, {
        nextWakeAt: wakeAt,
        stateMd: goal.stateMd ? `${goal.stateMd}\n${line}` : line,
      }));
      return { goalId: updated.id, rescheduled: true, nextWake: at(ctx, wakeAt) };
    }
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
