import { z } from "zod";
import { JOB_KINDS, type JobKind, type JobPatch, type ScheduledJob } from "../db/repo/jobs";
import type { ChatConfig } from "../db/repo/settings";
import { autofillSecrets, DEFAULT_TEMPLATE_CRON, describeTemplate, TemplateError, validateTemplateParams } from "../playbooks/templates";
import type { AnyPlaybookDefinition } from "../playbooks/types";
import {
  inspectCron,
  MIN_CRON_GAP_MS,
  MIN_WEB_PUSH_GAP_MS,
  parseLocalDateTime,
  ScheduleError,
} from "../scheduler/schedule";
import { ADMIN_ACTOR, type Capability, type Scope, scopeFromKey } from "../scope";
import { formatLocal, HHMM_RE } from "../util/time";
import { describeChat, platformOf, resolveChat, scopeOfChat } from "./resolve";
import { defineTool, type ToolContext, ToolError } from "./types";

/** Enabled jobs a non-owner may keep per conversation. */
export const MAX_JOBS_PER_SCOPE = 5;
/** Enabled jobs overall (owner included). */
export const MAX_JOBS_TOTAL = 100;
const MAX_ONE_SHOT_AHEAD_MS = 366 * 86_400_000;

/** Tools an agent job may never use, whatever its creator holds. */
const NEVER_IN_JOBS = /^(job_manage|acl_|sys_|chat_lookup$)/;

const SUMMARIZABLE = ["group", "channel"] as const;

const NOT_OWNER_TARGET = "只有主人可以把任务指向别的群或频道。";

const KIND_LABELS: Record<JobKind, string> = {
  digest: "群聊/频道摘要",
  web_push: "网页/RSS 推送",
  mod_curfew: "夜间宵禁",
  active_chat: "冷场主动开话题",
  agent: "自定义指令",
  playbook: "Playbook 巡检",
};

/** Kind-specific arguments, so `update` can reject ones that do not apply. */
const KIND_PARAMS: Record<JobKind, ReadonlyArray<keyof Args>> = {
  digest: ["hours", "source"],
  web_push: ["urls", "maxItems"],
  mod_curfew: ["start", "end", "notice"],
  active_chat: ["idleMinutes"],
  agent: [],
  playbook: ["playbookId", "playbookParams"],
};
const ALL_KIND_PARAMS = [...new Set(Object.values(KIND_PARAMS).flat())];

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
  const target = repos.settings.getChat(job.scopeKey);
  return {
    id: job.id,
    title: job.title,
    kind: `${job.jobKind}（${KIND_LABELS[job.jobKind] ?? job.jobKind}）`,
    schedule: describeSchedule(job, timeZone),
    target: {
      scopeKey: job.scopeKey,
      chatId: target?.chatId,
      title: target?.title ?? "",
      ...(target?.username ? { username: `@${target.username}` } : {}),
    },
    enabled: job.enabled,
    nextRun: next ? formatLocal(next, timeZone) : null,
    lastRun: job.lastRunAt ? formatLocal(job.lastRunAt, timeZone) : null,
    lastError: job.lastError ?? undefined,
    playbookId: job.playbookId ?? undefined,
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

const ChatRef = z.coerce.string().trim().min(1).max(200);

const Schema = z.object({
  action: z.enum(["create", "update", "list", "pause", "resume", "delete", "run_now", "templates"]),
  jobId: z.string().trim().optional().describe("update / pause / resume / delete / run_now 时必填：任务 id 或其末尾 6 位以上"),
  kind: z
    .enum(JOB_KINDS)
    .optional()
    .describe(
      "create 时必填。digest=定时群聊/频道摘要；web_push=定时抓取网页/RSS 推送新内容；mod_curfew=每日宵禁（定时全员禁言再解除）；active_chat=群冷场时主动开话题；agent=按自定义指令定时执行并发送结果；playbook=按任务模板创建只读巡检（需要 playbookId 与 playbookParams，先用 action=templates 查看模板）",
    ),
  title: z.string().trim().min(1).max(40).optional().describe("任务的简短名称"),
  cron: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe("5 段 cron「分 时 日 月 周」，时区为机器人配置的时区。例：每天 22:00 → '0 22 * * *'；每周日 21:00 → '0 21 * * 0'；工作日 9:30 → '30 9 * * 1-5'"),
  runAt: z.string().trim().optional().describe("一次性任务的执行时间 'YYYY-MM-DD HH:MM'（机器人时区）；与 cron 二选一，仅 digest / agent / playbook 可用"),
  target: ChatRef.optional().describe(
    "任务结果发到哪里：chat_id、@用户名或群/频道名都可以，直接照用户说的写，不需要先查 id；默认当前会话。只有主人可以指定别的会话",
  ),
  instruction: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .describe("agent 必填：每次执行的指令；web_push：推送风格要求；digest：额外关注点；active_chat：话题偏好"),
  hours: z.number().int().min(1).max(168).optional().describe("digest：汇总最近多少小时（日报 24，周报 168），默认 24"),
  source: ChatRef.optional().describe("digest，仅主人可用：要汇总的群/频道（写法同 target），默认就是 target"),
  urls: z.array(z.url({ protocol: /^https?$/ })).min(1).max(5).optional().describe("web_push 必填：要抓取的网页或 RSS/Atom 链接"),
  maxItems: z.number().int().min(1).max(10).optional().describe("web_push：每次最多推送几条，默认 5"),
  start: z.string().regex(HHMM_RE, "格式为 HH:MM").optional().describe("mod_curfew 必填：宵禁开始时间 HH:MM"),
  end: z.string().regex(HHMM_RE, "格式为 HH:MM").optional().describe("mod_curfew 必填：宵禁结束时间 HH:MM"),
  notice: z.boolean().optional().describe("mod_curfew：开始/结束时是否在群里发提示，默认 true"),
  idleMinutes: z.number().int().min(30).max(1440).optional().describe("active_chat：群里安静多少分钟后开话题，默认 180"),
  playbookId: z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe("playbook 必填：任务模板 id（用 action=templates 查看）；创建后不能修改"),
  playbookParams: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "playbook 的参数对象，字段见 action=templates 返回的 fields。主人只有一条可用凭据时 secretName 可省略，会自动绑定。update 时只合并传入的键，值为 null 表示删除该键。secretName 只有主人可以设置",
    ),
  enabled: z.boolean().optional().describe("update：true 启用、false 暂停"),
  all: z.boolean().optional().describe("list，仅主人可用：列出所有会话的任务"),
});

type Args = z.output<typeof Schema>;

interface Target {
  cfg: ChatConfig;
  scope: Scope;
}

/** Where a job should post. Non-owners may only name the current conversation, and only by what the bot already knows. */
async function resolveTarget(ctx: ToolContext, ref: string | undefined): Promise<Target> {
  if (ref === undefined) {
    const cfg = ctx.services.repos.settings.getChat(ctx.scope.key);
    if (!cfg) throw new ToolError("机器人还不认识当前会话。");
    return { cfg, scope: ctx.scope };
  }
  const owner = ctx.caller.isOwner;
  const cfg = await resolveChat(ctx, ref, owner ? { post: true } : { localOnly: true });
  if (!owner && cfg.scopeKey !== ctx.scope.key) throw new ToolError(NOT_OWNER_TARGET);
  return { cfg, scope: cfg.scopeKey === ctx.scope.key ? ctx.scope : scopeOfChat(cfg) };
}

/** A digest's source: the owner may name any group or channel; others only the target itself. */
async function resolveSource(ctx: ToolContext, ref: string | undefined, target: ChatConfig): Promise<ChatConfig> {
  let source = target;
  if (ref !== undefined) {
    source = await resolveChat(ctx, ref, ctx.caller.isOwner ? { types: SUMMARIZABLE } : { localOnly: true });
    if (!ctx.caller.isOwner && source.scopeKey !== target.scopeKey) throw new ToolError("只有主人可以汇总别的群或频道。");
  }
  if (!(SUMMARIZABLE as readonly string[]).includes(source.chatType)) throw new ToolError("摘要的来源必须是机器人所在的群组或频道。");
  return source;
}

/** Parses cron / runAt for a kind; null when neither was given. */
function scheduleFrom(args: Args, kind: JobKind, timeZone: string): { cronExpr: string | null; runAt: number | null } | null {
  if (args.cron && args.runAt) throw new ToolError("cron 和 runAt 只能二选一。");
  if (args.cron) {
    const minGap = kind === "web_push" ? MIN_WEB_PUSH_GAP_MS : MIN_CRON_GAP_MS;
    const info = inspectCron(args.cron, timeZone);
    if (info.minGapMs < minGap) throw new ToolError(`执行太频繁：两次执行至少间隔 ${Math.round(minGap / 60_000)} 分钟。`);
    return { cronExpr: args.cron, runAt: null };
  }
  if (args.runAt) {
    if (kind !== "digest" && kind !== "agent" && kind !== "playbook") {
      throw new ToolError("只有 digest / agent / playbook 任务可以用 runAt 一次性执行，其他类型需要 cron。");
    }
    const at = parseLocalDateTime(args.runAt, timeZone);
    const now = Date.now();
    if (at <= now + 30_000) throw new ToolError("runAt 必须是将来的时间。");
    if (at > now + MAX_ONE_SHOT_AHEAD_MS) throw new ToolError("runAt 不能超过一年之后。");
    return { cronExpr: null, runAt: at };
  }
  return null;
}

async function checkUrls(urls: readonly string[], ctx: ToolContext, verb: string): Promise<void> {
  const problems: string[] = [];
  for (const url of urls) {
    try {
      await ctx.services.web.fetchClean(url, "auto", undefined, { byOwner: ctx.caller.isOwner });
    } catch (err) {
      problems.push(`${url}：${(err as Error).message}`);
    }
  }
  if (problems.length) throw new ToolError(`链接无法抓取，任务${verb}：${problems.join("；")}`);
}

function findPlaybook(ctx: ToolContext, id: string | null | undefined): AnyPlaybookDefinition {
  const registry = ctx.services.playbooks;
  if (!registry) throw new ToolError("Playbook 引擎未启用。");
  const available = registry.list().map((p) => p.id).join("、") || "（无）";
  if (!id) throw new ToolError(`playbook 任务需要 playbookId，可用：${available}。`);
  const def = registry.get(id);
  if (!def) throw new ToolError(`找不到 Playbook「${id}」，可用：${available}。`);
  return def;
}

/** Validates a playbook's params; binding a vault secret is owner-only and the secret must allow this playbook. */
function playbookParams(ctx: ToolContext, def: AnyPlaybookDefinition, raw: Record<string, unknown>, isOwner = ctx.caller.isOwner): Record<string, unknown> {
  try {
    return validateTemplateParams(def, raw, { isOwner, vault: ctx.services.secrets });
  } catch (err) {
    if (err instanceof TemplateError) throw new ToolError(err.message);
    throw err;
  }
}

/** Templates the caller can create jobs from; credential names are owner-only. */
function listTemplates(ctx: ToolContext) {
  const registry = ctx.services.playbooks;
  if (!registry) throw new ToolError("任务模板服务未启用。");
  const owner = ctx.caller.isOwner;
  const templates = registry.list().map((def) => {
    const view = describeTemplate(def, ctx.services.secrets);
    return {
      id: view.id,
      title: view.title,
      description: view.description,
      defaultCron: view.defaultCron,
      fields: view.fields.map(({ key, label, type, required, hint, choices }) => ({ key, label, type, required, choices, ...(hint ? { hint } : {}) })),
      credentials: view.secrets.map((s) => ({
        param: s.param,
        label: s.label,
        kind: s.kind,
        optional: s.optional,
        ...(owner ? { available: s.candidates } : {}),
      })),
      ready: view.ready,
      missing: view.missing.length ? view.missing : undefined,
    };
  });
  return {
    note:
      "模板不是任务：模板启用只代表可以用它创建任务。用户想“启用/开启”某个模板时：ready=false 就把 missing 告诉用户（凭据请到管理后台保存，不要让用户把 token 发到聊天里）；" +
      "ready=true 就问清必填字段，再用 action=create kind=playbook 创建，用户没说时间就用 defaultCron。",
    templates,
  };
}

/** Agent jobs freeze their creator's tool set in the target (minus management tools). */
function freezeTools(ctx: ToolContext, caller: ToolContext["caller"], scope: Scope, title: string): string[] {
  return ctx.services.tools
    .visibleNames({ ...ctx, caller, scope, isOwnerDm: false, job: { id: "pending", title } })
    .filter((n) => !NEVER_IN_JOBS.test(n));
}

function hasActiveTwin(ctx: ToolContext, kind: JobKind, target: Target, exceptId?: string): boolean {
  return ctx.services.repos.jobs
    .list(target.scope.key)
    .some((j) => j.id !== exceptId && j.enabled && j.jobKind === kind);
}

async function createJob(args: Args, ctx: ToolContext) {
  const { repos, jobs, auth, timeZone } = ctx.services;
  const owner = ctx.caller.isOwner;
  const creatorId = ctx.caller.id;
  if (creatorId === null) throw new ToolError("匿名管理员无法创建任务，请用个人身份发言。");
  const kind = args.kind;
  if (!kind) throw new ToolError("create 需要 kind。");

  const target = await resolveTarget(ctx, args.target);
  const targetScope = target.scope;
  const isGroup = targetScope.type === "chat";
  const caps = targetScope.key === ctx.scope.key ? ctx.caller.caps : await auth.capabilitiesFor(creatorId, targetScope);
  if (!caps.has("task")) throw new ToolError("你在目标会话没有 task 权限。");

  if (repos.jobs.countEnabled() >= MAX_JOBS_TOTAL) throw new ToolError(`启用中的任务已达全局上限 ${MAX_JOBS_TOTAL} 个。`);
  if (!owner && repos.jobs.countEnabled(targetScope.key) >= MAX_JOBS_PER_SCOPE) {
    throw new ToolError(`每个会话最多 ${MAX_JOBS_PER_SCOPE} 个启用中的任务，请先删除或暂停一些。`);
  }

  let schedule: { cronExpr: string | null; runAt: number | null } = { cronExpr: null, runAt: null };
  const needSchedule = () => {
    const s = scheduleFrom(args, kind, timeZone);
    if (!s) throw new ToolError(kind === "web_push" ? "需要 cron。" : "需要 cron（周期任务）或 runAt（一次性任务）。");
    schedule = s;
  };
  const params: Record<string, unknown> = {};
  let instruction = args.instruction ?? "";
  let playbookId: string | undefined;
  let defaultTitle: string | undefined;

  switch (kind) {
    case "digest": {
      const source = await resolveSource(ctx, args.source, target.cfg);
      needSchedule();
      params.hours = args.hours ?? 24;
      if (source.scopeKey !== target.cfg.scopeKey) params.sourceScopeKey = source.scopeKey;
      break;
    }
    case "web_push": {
      if (!args.urls?.length) throw new ToolError("web_push 需要 urls。");
      needSchedule();
      await checkUrls(args.urls, ctx, "未创建");
      params.urls = args.urls;
      params.maxItems = args.maxItems ?? 5;
      break;
    }
    case "mod_curfew": {
      if (!isGroup) throw new ToolError("宵禁只能用于群组。");
      if (!caps.has("mod")) throw new ToolError("创建宵禁需要你在该群拥有 mod 权限。");
      if (!args.start || !args.end || args.start === args.end) throw new ToolError("宵禁需要不同的 start 和 end（HH:MM）。");
      if (hasActiveTwin(ctx, kind, target)) throw new ToolError("这个群已经有一个启用中的宵禁任务了。");
      params.start = args.start;
      params.end = args.end;
      params.notice = args.notice ?? true;
      instruction = "";
      break;
    }
    case "active_chat": {
      if (!isGroup) throw new ToolError("主动开话题只能用于群组。");
      if (hasActiveTwin(ctx, kind, target)) throw new ToolError("这个群已经有一个启用中的主动开话题任务了。");
      params.idleMinutes = args.idleMinutes ?? 180;
      break;
    }
    case "agent": {
      if (!instruction) throw new ToolError("agent 任务需要 instruction。");
      needSchedule();
      break;
    }
    case "playbook": {
      const def = findPlaybook(ctx, args.playbookId);
      const raw = args.playbookParams ?? {};
      Object.assign(params, playbookParams(ctx, def, owner ? autofillSecrets(describeTemplate(def, ctx.services.secrets), raw) : raw));
      if (!args.cron && !args.runAt) args.cron = def.setup?.defaultCron ?? DEFAULT_TEMPLATE_CRON;
      needSchedule();
      playbookId = def.id;
      defaultTitle = def.title;
      break;
    }
  }

  const title = args.title ?? defaultTitle ?? KIND_LABELS[kind];
  const allowedTools = kind === "agent" ? freezeTools(ctx, { ...ctx.caller, caps }, targetScope, title) : [];
  const job = jobs.create({
    title,
    scopeKey: targetScope.key,
    jobKind: kind,
    ...(playbookId ? { playbookId } : {}),
    cronExpr: schedule.cronExpr,
    runAt: schedule.runAt,
    instructionPrompt: instruction,
    allowedTools,
    params,
    createdBy: creatorId,
  });
  return {
    created: true,
    job: jobView(job, ctx),
    allowedTools: allowedTools.length ? allowedTools : undefined,
  };
}

/** Changes a job in place (§7.8.1): target, schedule, instruction, title, enabled and kind parameters. */
async function updateJob(args: Args, ctx: ToolContext) {
  const { repos, jobs, auth, timeZone, owners } = ctx.services;
  const job = findJob(ctx, args.jobId);
  const updaterId = ctx.caller.id;
  if (updaterId === null) throw new ToolError("匿名管理员无法修改任务，请用个人身份发言。");
  if (args.kind && args.kind !== job.jobKind) throw new ToolError("任务类型不能修改：需要换类型请新建任务。");
  if (args.playbookId !== undefined && args.playbookId !== job.playbookId) throw new ToolError("Playbook 不能修改：需要换 Playbook 请新建任务。");
  const foreign = ALL_KIND_PARAMS.filter((k) => args[k] !== undefined && !KIND_PARAMS[job.jobKind].includes(k));
  if (foreign.length) throw new ToolError(`${foreign.join("、")} 不适用于 ${job.jobKind}（${KIND_LABELS[job.jobKind]}）任务。`);

  const patch: JobPatch = {};
  const changed: string[] = [];
  const params: Record<string, unknown> = { ...job.params };
  let paramsChanged = false;
  let target: Target = (() => {
    const cfg = repos.settings.getChat(job.scopeKey);
    if (!cfg) throw new ToolError(`任务的目标会话 ${job.scopeKey} 已经不存在了。`);
    return { cfg, scope: scopeFromKey(job.scopeKey) };
  })();

  // ---- target -----------------------------------------------------------------
  if (args.target !== undefined) {
    const next = await resolveTarget(ctx, args.target);
    if (next.cfg.scopeKey !== job.scopeKey) {
      if ((job.jobKind === "mod_curfew" || job.jobKind === "active_chat") && next.scope.type !== "chat") {
        throw new ToolError(`${KIND_LABELS[job.jobKind]}只能用于群组。`);
      }
      const updaterCaps = next.scope.key === ctx.scope.key ? ctx.caller.caps : await auth.capabilitiesFor(updaterId, next.scope);
      if (!updaterCaps.has("task")) throw new ToolError("你在目标会话没有 task 权限。");
      // The job keeps running on its creator's authority, so the creator must hold it there too.
      const creatorIsOwner = owners.isOwner(next.scope.instanceId, job.createdBy);
      const creatorCaps: ReadonlySet<Capability> =
        job.createdBy === updaterId ? updaterCaps : await auth.capabilitiesFor(job.createdBy, next.scope);
      if (!creatorCaps.has("task")) throw new ToolError("任务创建者在目标会话没有 task 权限，没法把任务搬过去。");
      if (job.jobKind === "mod_curfew" && !creatorCaps.has("mod")) throw new ToolError("宵禁的创建者在目标群没有 mod 权限。");
      if ((job.jobKind === "mod_curfew" || job.jobKind === "active_chat") && hasActiveTwin(ctx, job.jobKind, next, job.id)) {
        throw new ToolError(`目标群已经有一个启用中的${KIND_LABELS[job.jobKind]}任务了。`);
      }
      // A digest keeps summarizing what it summarized before.
      if (job.jobKind === "digest") {
        const source = typeof params.sourceScopeKey === "string" ? params.sourceScopeKey : job.scopeKey;
        if (source === next.cfg.scopeKey) delete params.sourceScopeKey;
        else params.sourceScopeKey = source;
        paramsChanged = true;
      }
      if (job.jobKind === "agent") {
        const creator = repos.acl.getUser(platformOf(ctx, next.scope.instanceId), job.createdBy);
        patch.allowedTools = freezeTools(
          ctx,
          { id: job.createdBy, displayName: creator?.displayName ?? "任务创建者", caps: creatorCaps, isOwner: creatorIsOwner },
          next.scope,
          args.title ?? job.title,
        );
      }
      patch.scopeKey = next.scope.key;
      target = next;
      changed.push(`目标改为${describeChat(next.cfg)}`);
    }
  }

  // ---- schedule, title, instruction ---------------------------------------------
  if (args.cron !== undefined || args.runAt !== undefined) {
    if (job.jobKind === "mod_curfew") throw new ToolError("宵禁用 start / end 调整时间。");
    if (job.jobKind === "active_chat") throw new ToolError("主动开话题没有 cron，用 idleMinutes 调整。");
    const s = scheduleFrom(args, job.jobKind, timeZone);
    if (s) {
      patch.cronExpr = s.cronExpr;
      patch.runAt = s.runAt;
      changed.push(s.cronExpr ? `时间改为 cron ${s.cronExpr}` : `改为一次性：${formatLocal(s.runAt!, timeZone)}`);
    }
  }
  if (args.title !== undefined && args.title !== job.title) {
    patch.title = args.title;
    changed.push(`标题改为「${args.title}」`);
  }
  if (args.instruction !== undefined) {
    if (job.jobKind === "mod_curfew") throw new ToolError("宵禁任务没有指令。");
    if (job.jobKind === "agent" && !args.instruction) throw new ToolError("agent 任务的 instruction 不能为空。");
    patch.instructionPrompt = args.instruction;
    changed.push("指令已更新");
  }

  // ---- kind parameters ---------------------------------------------------------
  const setParam = (key: string, value: unknown, label: string) => {
    if (value === undefined) return;
    params[key] = value;
    paramsChanged = true;
    changed.push(label);
  };
  switch (job.jobKind) {
    case "digest": {
      setParam("hours", args.hours, `汇总时长改为 ${args.hours} 小时`);
      if (args.source !== undefined) {
        const source = await resolveSource(ctx, args.source, target.cfg);
        if (source.scopeKey === target.cfg.scopeKey) delete params.sourceScopeKey;
        else params.sourceScopeKey = source.scopeKey;
        paramsChanged = true;
        changed.push(`汇总来源改为${describeChat(source)}`);
      }
      break;
    }
    case "web_push": {
      if (args.urls) await checkUrls(args.urls, ctx, "未修改");
      setParam("urls", args.urls, "链接已更新");
      setParam("maxItems", args.maxItems, `每次最多 ${args.maxItems} 条`);
      break;
    }
    case "mod_curfew": {
      setParam("start", args.start, `开始时间 ${args.start}`);
      setParam("end", args.end, `结束时间 ${args.end}`);
      setParam("notice", args.notice, args.notice ? "开启提示" : "关闭提示");
      if (params.start === params.end) throw new ToolError("宵禁的 start 和 end 不能相同。");
      break;
    }
    case "active_chat":
      setParam("idleMinutes", args.idleMinutes, `安静 ${args.idleMinutes} 分钟后开话题`);
      break;
    case "agent":
      break;
    case "playbook": {
      if (args.playbookParams === undefined) break;
      const def = findPlaybook(ctx, job.playbookId);
      // A secret-bound job runs on the owner's credential: nobody else may retarget its requests.
      const secretBound = (def.secretParams ?? []).some((k) => job.params[k] !== undefined);
      if (secretBound && !ctx.caller.isOwner) throw new ToolError("这个任务绑定了凭据，只有主人可以修改它的参数。");
      const merged: Record<string, unknown> = { ...job.params };
      for (const [k, v] of Object.entries(args.playbookParams)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      patch.params = playbookParams(ctx, def, merged, ctx.caller.isOwner && (job.createdBy === ADMIN_ACTOR || owners.isOwner(job.channelInstanceId, job.createdBy)));
      changed.push(`Playbook 参数已更新（${Object.keys(args.playbookParams).join("、")}）`);
      break;
    }
  }
  if (paramsChanged) patch.params = params;

  if (Object.keys(patch).length === 0 && args.enabled === undefined) {
    throw new ToolError("没有要修改的内容：可以改 target、cron / runAt、instruction、title、enabled 或该类任务的参数。");
  }
  let updated = Object.keys(patch).length ? await jobs.update(job.id, patch) : job;
  if (!updated) throw new ToolError("任务在修改过程中被删除了。");
  if (args.enabled !== undefined && args.enabled !== updated.enabled) {
    if (args.enabled && repos.jobs.countEnabled() >= MAX_JOBS_TOTAL) throw new ToolError(`启用中的任务已达全局上限 ${MAX_JOBS_TOTAL} 个。`);
    updated = (await jobs.setEnabled(job.id, args.enabled)) ?? updated;
    changed.push(args.enabled ? "已启用" : "已暂停");
  }
  return { ok: true, changed, job: jobView(updated, ctx) };
}

export const jobManage = defineTool({
  name: "job_manage",
  description:
    "用自然语言管理持久化定时任务：templates 列出任务模板、所需参数和凭据是否就绪（用户提到某个模板或巡检时先调用它）、create 创建（kind 决定类型；kind=playbook 按任务模板创建只读巡检）、update 按 jobId 原地修改（目标会话、cron / runAt、指令、标题、启用状态和该类参数；不要删了重建）、list 列出、pause 暂停、resume 恢复、delete 删除、run_now 立即执行一次。" +
    "target / source 直接写用户给的 @用户名、群/频道名或 chat_id，系统会自己解析。时间一律按机器人配置的时区理解，创建前把用户说的时间换算成 cron 或 runAt。",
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
        case "update":
          return await updateJob(args, ctx);
        case "templates":
          return listTemplates(ctx);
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
          if (!jobs.runNow(job.id)) throw new ToolError("当前无法运行这项任务，请检查任务和模板的启用状态。");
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
