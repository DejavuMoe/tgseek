import { z } from "zod";
import { JOB_KINDS, type JobKind, type ScheduledJob } from "../db/repo/jobs";
import {
  inspectCron,
  MIN_CRON_GAP_MS,
  MIN_WEB_PUSH_GAP_MS,
  parseLocalDateTime,
  ScheduleError,
} from "../scheduler/schedule";
import { scopeForChatType, type Scope } from "../scope";
import { formatLocal, HHMM_RE } from "../util/time";
import { defineTool, type ToolContext, ToolError } from "./types";

/** Enabled jobs a non-owner may keep per conversation. */
export const MAX_JOBS_PER_SCOPE = 5;
/** Enabled jobs overall (owner included). */
export const MAX_JOBS_TOTAL = 100;
const MAX_ONE_SHOT_AHEAD_MS = 366 * 86_400_000;

/** Tools an agent job may never use, whatever its creator holds. */
const NEVER_IN_JOBS = /^(job_manage|acl_|sys_)/;

const KIND_LABELS: Record<JobKind, string> = {
  digest: "群聊/频道摘要",
  web_push: "网页/RSS 推送",
  mod_curfew: "夜间宵禁",
  active_chat: "冷场主动开话题",
  agent: "自定义指令",
};

function describeSchedule(job: ScheduledJob, timeZone: string): string {
  if (job.jobKind === "mod_curfew") return `每天 ${String(job.params.start)}–${String(job.params.end)}`;
  if (job.jobKind === "active_chat") return `每 10 分钟检查，安静超过 ${String(job.params.idleMinutes ?? 180)} 分钟时开话题`;
  if (job.cronExpr) return `cron: ${job.cronExpr}`;
  if (job.runAt !== null) return `一次性：${formatLocal(job.runAt, timeZone)}`;
  return "—";
}

function jobView(job: ScheduledJob, ctx: ToolContext) {
  const { repos, timeZone, jobs } = ctx.services;
  const next = job.enabled ? jobs.nextRun(job.id) : null;
  return {
    id: job.id,
    title: job.title,
    kind: `${job.jobKind}（${KIND_LABELS[job.jobKind] ?? job.jobKind}）`,
    schedule: describeSchedule(job, timeZone),
    target: { chatId: job.targetChatId, title: repos.settings.getChat(job.targetChatId)?.title ?? "" },
    enabled: job.enabled,
    nextRun: next ? formatLocal(next, timeZone) : null,
    lastRun: job.lastRunAt ? formatLocal(job.lastRunAt, timeZone) : null,
    lastError: job.lastError ?? undefined,
    instruction: job.instructionPrompt ? job.instructionPrompt.slice(0, 200) : undefined,
    params: Object.keys(job.params).length ? job.params : undefined,
    locked: job.jobKind === "mod_curfew" ? job.state.locked === true : undefined,
  };
}

function findJob(ctx: ToolContext, ref: string | undefined): ScheduledJob {
  if (!ref) throw new ToolError("需要 jobId（可先用 action=list 查看）。");
  const job = ctx.services.repos.jobs.find(ref);
  if (!job) throw new ToolError(`找不到任务 ${ref}（可以用完整 id 或末尾至少 6 位）。`);
  if (!ctx.caller.isOwner && job.scopeKey !== ctx.scope.key) throw new ToolError("只能管理当前会话里的任务。");
  return job;
}

const Schema = z.object({
  action: z.enum(["create", "list", "pause", "resume", "delete", "run_now"]),
  jobId: z.string().trim().optional().describe("pause / resume / delete / run_now 时必填：任务 id 或其末尾 6 位以上"),
  kind: z
    .enum(JOB_KINDS)
    .optional()
    .describe(
      "create 时必填。digest=定时群聊/频道摘要；web_push=定时抓取网页/RSS 推送新内容；mod_curfew=每日宵禁（定时全员禁言再解除）；active_chat=群冷场时主动开话题；agent=按自定义指令定时执行并发送结果",
    ),
  title: z.string().trim().min(1).max(40).optional().describe("任务的简短名称"),
  cron: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe("5 段 cron「分 时 日 月 周」，时区为机器人配置的时区。例：每天 22:00 → '0 22 * * *'；每周日 21:00 → '0 21 * * 0'；工作日 9:30 → '30 9 * * 1-5'"),
  runAt: z.string().trim().optional().describe("一次性任务的执行时间 'YYYY-MM-DD HH:MM'（机器人时区）；与 cron 二选一，仅 digest / agent 可用"),
  targetChatId: z.number().int().optional().describe("仅主人可用：任务输出到哪个会话；默认当前会话"),
  instruction: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .describe("agent 必填：每次执行的指令；web_push：推送风格要求；digest：额外关注点；active_chat：话题偏好"),
  hours: z.number().int().min(1).max(168).optional().describe("digest：汇总最近多少小时（日报 24，周报 168），默认 24"),
  sourceChatId: z.number().int().optional().describe("digest，仅主人可用：要汇总的群/频道，默认等于 targetChatId"),
  urls: z.array(z.url({ protocol: /^https?$/ })).min(1).max(5).optional().describe("web_push 必填：要抓取的网页或 RSS/Atom 链接"),
  maxItems: z.number().int().min(1).max(10).optional().describe("web_push：每次最多推送几条，默认 5"),
  start: z.string().regex(HHMM_RE, "格式为 HH:MM").optional().describe("mod_curfew 必填：宵禁开始时间 HH:MM"),
  end: z.string().regex(HHMM_RE, "格式为 HH:MM").optional().describe("mod_curfew 必填：宵禁结束时间 HH:MM"),
  notice: z.boolean().optional().describe("mod_curfew：开始/结束时是否在群里发提示，默认 true"),
  idleMinutes: z.number().int().min(30).max(1440).optional().describe("active_chat：群里安静多少分钟后开话题，默认 180"),
  all: z.boolean().optional().describe("list，仅主人可用：列出所有会话的任务"),
});

type Args = z.output<typeof Schema>;

async function createJob(args: Args, ctx: ToolContext) {
  const { repos, jobs, auth, timeZone, web } = ctx.services;
  const owner = ctx.caller.isOwner;
  const creatorId = ctx.caller.id;
  if (creatorId === null) throw new ToolError("匿名管理员无法创建任务，请用个人身份发言。");
  const kind = args.kind;
  if (!kind) throw new ToolError("create 需要 kind。");

  // Target: the owner may aim anywhere the bot knows; everyone else only at the current conversation.
  const target = args.targetChatId ?? ctx.scope.chatId;
  if (!owner && target !== ctx.scope.chatId) throw new ToolError("只有主人可以为其他会话创建任务。");
  const targetCfg = repos.settings.getChat(target);
  if (!targetCfg) throw new ToolError(`机器人还不认识会话 ${target}。`);
  const targetScope: Scope | null = scopeForChatType(target, targetCfg.chatType);
  if (!targetScope) throw new ToolError(`不支持的会话类型：${targetCfg.chatType}`);
  const isGroup = targetScope.type === "chat";

  const caps = targetScope.key === ctx.scope.key ? ctx.caller.caps : await auth.capabilitiesFor(creatorId, targetScope);
  if (!caps.has("task")) throw new ToolError("你在目标会话没有 task 权限。");

  if (repos.jobs.countEnabled() >= MAX_JOBS_TOTAL) throw new ToolError(`启用中的任务已达全局上限 ${MAX_JOBS_TOTAL} 个。`);
  if (!owner && repos.jobs.countEnabled(targetScope.key) >= MAX_JOBS_PER_SCOPE) {
    throw new ToolError(`每个会话最多 ${MAX_JOBS_PER_SCOPE} 个启用中的任务，请先删除或暂停一些。`);
  }
  const sameKindHere = () =>
    repos.jobs.list(targetScope.key).some((j) => j.enabled && j.jobKind === kind && j.targetChatId === target);

  let cronExpr: string | null = null;
  let runAt: number | null = null;
  const params: Record<string, unknown> = {};
  let instruction = args.instruction ?? "";

  const needSchedule = (allowOneShot: boolean, minGap: number) => {
    if (args.cron && args.runAt) throw new ToolError("cron 和 runAt 只能二选一。");
    if (args.cron) {
      const info = inspectCron(args.cron, timeZone);
      if (info.minGapMs < minGap) throw new ToolError(`执行太频繁：两次执行至少间隔 ${Math.round(minGap / 60_000)} 分钟。`);
      cronExpr = args.cron;
    } else if (args.runAt && allowOneShot) {
      const at = parseLocalDateTime(args.runAt, timeZone);
      const now = Date.now();
      if (at <= now + 30_000) throw new ToolError("runAt 必须是将来的时间。");
      if (at > now + MAX_ONE_SHOT_AHEAD_MS) throw new ToolError("runAt 不能超过一年之后。");
      runAt = at;
    } else {
      throw new ToolError(allowOneShot ? "需要 cron（周期任务）或 runAt（一次性任务）。" : "需要 cron。");
    }
  };

  switch (kind) {
    case "digest": {
      const source = owner && args.sourceChatId !== undefined ? args.sourceChatId : target;
      const sourceCfg = repos.settings.getChat(source);
      if (!sourceCfg || (sourceCfg.chatType !== "group" && sourceCfg.chatType !== "supergroup" && sourceCfg.chatType !== "channel")) {
        throw new ToolError("摘要的来源必须是机器人所在的群组或频道。");
      }
      needSchedule(true, MIN_CRON_GAP_MS);
      params.hours = args.hours ?? 24;
      if (source !== target) params.sourceChatId = source;
      break;
    }
    case "web_push": {
      if (!args.urls?.length) throw new ToolError("web_push 需要 urls。");
      needSchedule(false, MIN_WEB_PUSH_GAP_MS);
      const problems: string[] = [];
      for (const url of args.urls) {
        try {
          await web.fetchClean(url, "auto", undefined, { byOwner: owner });
        } catch (err) {
          problems.push(`${url}：${(err as Error).message}`);
        }
      }
      if (problems.length) throw new ToolError(`链接无法抓取，任务未创建：${problems.join("；")}`);
      params.urls = args.urls;
      params.maxItems = args.maxItems ?? 5;
      break;
    }
    case "mod_curfew": {
      if (!isGroup) throw new ToolError("宵禁只能用于群组。");
      if (!caps.has("mod")) throw new ToolError("创建宵禁需要你在该群拥有 mod 权限。");
      if (!args.start || !args.end || args.start === args.end) throw new ToolError("宵禁需要不同的 start 和 end（HH:MM）。");
      if (sameKindHere()) throw new ToolError("这个群已经有一个启用中的宵禁任务了。");
      params.start = args.start;
      params.end = args.end;
      params.notice = args.notice ?? true;
      break;
    }
    case "active_chat": {
      if (!isGroup) throw new ToolError("主动开话题只能用于群组。");
      if (sameKindHere()) throw new ToolError("这个群已经有一个启用中的主动开话题任务了。");
      params.idleMinutes = args.idleMinutes ?? 180;
      break;
    }
    case "agent": {
      if (!instruction) throw new ToolError("agent 任务需要 instruction。");
      needSchedule(true, MIN_CRON_GAP_MS);
      break;
    }
  }
  if (kind === "mod_curfew") instruction = "";

  // Agent jobs freeze the creator's current tool set in the target (minus management tools).
  let allowedTools: string[] = [];
  if (kind === "agent") {
    allowedTools = ctx.services.tools
      .visibleNames({
        ...ctx,
        caller: { ...ctx.caller, caps },
        scope: targetScope,
        isOwnerDm: false,
        job: { id: "pending", title: args.title ?? "" },
      })
      .filter((n) => !NEVER_IN_JOBS.test(n));
  }

  const job = jobs.create({
    title: args.title ?? KIND_LABELS[kind],
    scopeKey: targetScope.key,
    jobKind: kind,
    cronExpr,
    runAt,
    instructionPrompt: instruction,
    allowedTools,
    params,
    targetChatId: target,
    createdBy: creatorId,
  });
  return {
    created: true,
    job: jobView(job, ctx),
    allowedTools: allowedTools.length ? allowedTools : undefined,
  };
}

export const jobManage = defineTool({
  name: "job_manage",
  description:
    "用自然语言管理持久化定时任务：create 创建（kind 决定类型）、list 列出、pause 暂停、resume 恢复、delete 删除、run_now 立即执行一次。时间一律按机器人配置的时区理解。创建前请把用户说的时间换算成 cron 或 runAt。",
  schema: Schema,
  anyOf: ["task", "system"],
  scopes: ["chat", "dm"],
  phase: 3,
  visible: (ctx) => !ctx.job,
  async execute(args, ctx) {
    const { repos, jobs } = ctx.services;
    try {
      switch (args.action) {
        case "create":
          return await createJob(args, ctx);
        case "list": {
          const all = ctx.caller.isOwner && (args.all || ctx.isOwnerDm);
          const list = all ? repos.jobs.list() : repos.jobs.list(ctx.scope.key);
          return { count: list.length, jobs: list.slice(0, 50).map((j) => jobView(j, ctx)) };
        }
        case "pause":
        case "resume": {
          const job = findJob(ctx, args.jobId);
          const updated = await jobs.setEnabled(job.id, args.action === "resume");
          return { ok: true, job: updated ? jobView(updated, ctx) : null };
        }
        case "delete": {
          const job = findJob(ctx, args.jobId);
          return { ok: await jobs.remove(job.id), deleted: job.title };
        }
        case "run_now": {
          const job = findJob(ctx, args.jobId);
          if (!job.enabled) throw new ToolError("任务已暂停，请先 resume。");
          jobs.runNow(job.id);
          return { ok: true, note: "已在后台触发，结果会直接发到目标会话。" };
        }
      }
    } catch (err) {
      if (err instanceof ScheduleError) throw new ToolError(err.message);
      throw err;
    }
  },
});

export const JOB_TOOLS = [jobManage];
