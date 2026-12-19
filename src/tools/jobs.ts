import { z } from "zod";
import { ENDED_ARCHIVE_MS, JOB_KINDS, jobEndedAt, type JobKind, type JobPatch, type JobsRepo, type ScheduledJob } from "../db/repo/jobs";
import type { ChatConfig } from "../db/repo/settings";
import { td, type Key } from "../i18n";
import { autofillSecrets, DEFAULT_TEMPLATE_CRON, describeTemplate, TemplateError, validateTemplateParams } from "../playbooks/templates";
import type { AnyPlaybookDefinition } from "../playbooks/types";
import {
  CurfewLockedError,
  inspectCron,
  MIN_CRON_GAP_MS,
  MIN_WEB_PUSH_GAP_MS,
  parseLocalDateTime,
  ScheduleError,
} from "../scheduler/schedule";
import { ADMIN_ACTOR, type Capability, instanceIdOfScope, type Scope, scopeFromKey } from "../scope";
import { checkRunSkills, mayHavePosted, requirementLabel } from "../scheduler/completion";
import { type EnabledJob, JobRunningError } from "../scheduler/jobs";
import { inferRequirements, NEVER_IN_JOBS } from "../scheduler/review";
import { FAILURE_NOTICES_OFF, MAX_JOB_REQUIREMENTS, type JobRequirement } from "../db/repo/jobs";
import { formatLocal, HHMM_RE } from "../util/time";
import { describeChat, platformOf, resolveChat, scopeOfChat } from "./resolve";
import { defineTool, type ToolContext, ToolError } from "./types";

/** Enabled jobs a non-owner may keep per conversation. */
export const MAX_JOBS_PER_SCOPE = 5;
/** Enabled jobs overall (owner included). */
export const MAX_JOBS_TOTAL = 100;
const MAX_ONE_SHOT_AHEAD_MS = 366 * 86_400_000;


/**
 * High-risk / privileged tools omitted from an agent job's default tool freeze when `tools` is not explicitly passed
 * on create (SEC-03). Creators who hold permission can still opt in via `tools` or `requires`.
 */
export const OPT_IN_JOB_TOOLS =
  /^(?:mod_|tg_manage_|tg_ban_|tg_set_chat_permissions$|sandbox_exec$|sandbox_job_start$|skill_create$|skill_update$|kb_share$|memory_delete$|goal_manage$|schedule_followup$|spawn_background_task$)/;

const SUMMARIZABLE = ["group", "channel"] as const;

const NOT_OWNER_TARGET = "Only the owner can point a job at another group or channel.";

/** Default job titles: stored with the job (installation's default locale) and shown to people (chat notices, console). */
const KIND_LABELS: Record<JobKind, Key> = {
  digest: "jobs.kind.digest",
  web_push: "jobs.kind.webPush",
  mod_curfew: "jobs.kind.modCurfew",
  active_chat: "jobs.kind.activeChat",
  agent: "jobs.kind.agent",
  playbook: "jobs.kind.playbook",
};

/** Kind names in model-facing tool results and errors. */
const KIND_NAMES: Record<JobKind, string> = {
  digest: "group/channel digest",
  web_push: "web/RSS push",
  mod_curfew: "nightly curfew",
  active_chat: "proactive topic when quiet",
  agent: "custom instruction",
  playbook: "Playbook check",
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
  if (job.jobKind === "mod_curfew") return `daily ${String(job.params.start)}–${String(job.params.end)}`;
  if (job.jobKind === "active_chat") return `checks every 10 minutes; starts a topic after more than ${String(job.params.idleMinutes ?? 180)} minutes of quiet`;
  if (job.cronExpr) return `cron: ${job.cronExpr}`;
  if (job.runAt !== null) return `one-shot: ${formatLocal(job.runAt, timeZone)}`;
  return "—";
}

/** A conversation as a job's view names it. */
function chatView(ctx: ToolContext, scopeKey: string) {
  const cfg = ctx.services.repos.settings.getChat(scopeKey);
  return { scopeKey, chatId: cfg?.chatId, title: cfg?.title ?? "", ...(cfg?.username ? { username: `@${cfg.username}` } : {}) };
}

function failureNoticesView(job: ScheduledJob): string {
  if (job.failureScopeKey === FAILURE_NOTICES_OFF) return "off (console only)";
  return job.failureScopeKey ? `to ${job.failureScopeKey}` : "to the creator's private chat";
}

function jobView(job: ScheduledJob, ctx: ToolContext) {
  const { repos, timeZone, jobs } = ctx.services;
  // Where someone else's job runs and where it tells its failures is that person's (or an owner's) business.
  const mine = ctx.caller.isOwner || (ctx.caller.id !== null && ctx.caller.id === job.createdBy);
  const place = (scopeKey: string) => (mine || scopeKey === ctx.scope.key ? chatView(ctx, scopeKey) : { scopeKey: "another conversation" });
  const next = job.enabled ? jobs.nextRun(job.id) : null;
  const agent = job.jobKind === "agent";
  // Where the job's results go: for an agent job its destination, which may differ from where it runs.
  const targetKey = agent && job.deliveryScopeKey ? job.deliveryScopeKey : job.scopeKey;
  const shown = mine || targetKey === ctx.scope.key;
  const target = shown ? repos.settings.getChat(targetKey) : null;
  const last = repos.taskStates.lastRun(job.id);
  return {
    id: job.id,
    title: job.title,
    kind: `${job.jobKind} (${KIND_NAMES[job.jobKind] ?? job.jobKind})`,
    schedule: describeSchedule(job, timeZone),
    target: shown
      ? {
        scopeKey: targetKey,
        chatId: target?.chatId,
        title: target?.title ?? "",
        ...(target?.username ? { username: `@${target.username}` } : {}),
      }
      : { scopeKey: "another conversation" },
    enabled: job.enabled,
    // A one-time job that ran: nothing more will happen unless it is given a new time (DU-95).
    ended: jobEndedAt(job, Date.now()) !== null ? true : undefined,
    nextRun: next ? formatLocal(next, timeZone) : null,
    lastRun: job.lastRunAt ? formatLocal(job.lastRunAt, timeZone) : null,
    // A stored error may name where the job posts: someone else's job shows it only when it posts here.
    lastError: shown ? job.lastError ?? undefined : job.lastError ? "the last run failed" : undefined,
    playbookId: job.playbookId ?? undefined,
    instruction: job.instructionPrompt ? job.instructionPrompt.slice(0, 200) : undefined,
    params: Object.keys(job.params).length ? job.params : undefined,
    locked: job.jobKind === "mod_curfew" ? job.state.locked === true : undefined,
    // DU-108: an agent job runs in one conversation (its tools, memory and workspace) and may post to another.
    runsIn: agent ? place(job.scopeKey) : undefined,
    postsTo: agent && job.deliveryScopeKey ? place(job.deliveryScopeKey) : undefined,
    skills: agent ? job.params.skills : undefined,
    tools: agent ? job.allowedTools.length : undefined,
    // The arguments of a requirement (a file in the creator's workspace) are the creator's.
    requires: job.requires.length ? (mine ? job.requires.map(requirementLabel) : job.requires.map((req) => req.tool)) : undefined,
    failureNotices: agent || job.jobKind === "digest" || job.jobKind === "web_push" || job.jobKind === "active_chat"
      ? (mine ? failureNoticesView(job) : "set by its creator")
      : undefined,
    lastOutcome: last ? { status: last.status, outcome: last.outcome || undefined, at: formatLocal(last.startedAt, timeZone) } : undefined,
  };
}

/**
 * A curfew that could not give the group its permissions back is not deleted or moved, and a one-time job in the middle
 * of its run is not moved (BUG-09); anything else passes through.
 */
function curfewLocked(err: unknown): unknown {
  if (err instanceof JobRunningError) {
    return new ToolError("This one-time job is running right now, so it cannot move to another conversation until that run ends. Nothing was changed; try again once it has finished.");
  }
  if (!(err instanceof CurfewLockedError)) return err;
  return new ToolError("This curfew still holds the group locked: the mute could not be lifted just now, so the curfew was left in place (deleting or moving it would lose the permissions to restore). Lifting it is tried again automatically. Check that the bot is still an administrator in that group, then repeat this.");
}

/** Why a job may not be switched on (BUG-13): the same limits whether it is created, updated, resumed or toggled. */
export type ActivationRefusal = { code: "total" } | { code: "scope" } | { code: "twin"; kind: "mod_curfew" | "active_chat" };

/**
 * Whether switching a job on would pass a limit: the global count of enabled jobs (owners included), the count per
 * conversation (`exemptFromScopeLimit` for an owner's or the console's), and one enabled curfew and one proactive topic
 * job per group. A job that is already on passes: switching it on again changes nothing. `job.id` is left out when
 * the job does not exist yet.
 */
export function activationRefusal(
  repo: Pick<JobsRepo, "countEnabled" | "list">,
  job: { id?: string; scopeKey: string; jobKind: JobKind; enabled?: boolean },
  exemptFromScopeLimit: boolean,
): ActivationRefusal | null {
  if (job.enabled) return null;
  if (repo.countEnabled() >= MAX_JOBS_TOTAL) return { code: "total" };
  if (!exemptFromScopeLimit && repo.countEnabled(job.scopeKey) >= MAX_JOBS_PER_SCOPE) return { code: "scope" };
  const kind = job.jobKind;
  if ((kind === "mod_curfew" || kind === "active_chat") && repo.list(job.scopeKey).some((j) => j.id !== job.id && j.enabled && j.jobKind === kind)) {
    return { code: "twin", kind };
  }
  return null;
}

function activationError(refusal: ActivationRefusal): ToolError {
  switch (refusal.code) {
    case "total": return new ToolError(`Enabled jobs have reached the global limit of ${MAX_JOBS_TOTAL}.`);
    case "scope": return new ToolError(`Each conversation may have at most ${MAX_JOBS_PER_SCOPE} enabled jobs. Delete or pause some first.`);
    case "twin": return new ToolError(refusal.kind === "mod_curfew" ? "This group already has an enabled curfew job." : "This group already has an enabled proactive topic job.");
  }
}

/**
 * Refuses switching a job on that would pass a limit; an owner, and a job an owner made, are not held to the
 * per-conversation one. It reads the job and the counts as they are now: called with nothing awaited between it and the
 * write it guards, no other activation can slip in between.
 */
function assertActivatable(ctx: ToolContext, job: ScheduledJob, scopeKey?: string): void {
  const current = ctx.services.repos.jobs.get(job.id) ?? job;
  const exempt = ctx.caller.isOwner || current.createdBy === ADMIN_ACTOR || ctx.services.owners.isOwner(current.channelInstanceId, current.createdBy);
  const refusal = activationRefusal(ctx.services.repos.jobs, { id: current.id, scopeKey: scopeKey ?? current.scopeKey, jobKind: current.jobKind, enabled: current.enabled }, exempt);
  if (refusal) throw activationError(refusal);
}

/**
 * Refuses moving a job that is on into a conversation where it would pass a limit: the per-conversation one (an owner,
 * and a job an owner made, are not held to it) and the one curfew or proactive topic job per group. The global count
 * does not change with a move. Like `assertActivatable`, called with nothing awaited between it and the write.
 */
function assertMovable(ctx: ToolContext, job: ScheduledJob, scopeKey: string): void {
  const current = ctx.services.repos.jobs.get(job.id) ?? job;
  if (!current.enabled || current.scopeKey === scopeKey) return;
  const repo = ctx.services.repos.jobs;
  const exempt = ctx.caller.isOwner || current.createdBy === ADMIN_ACTOR || ctx.services.owners.isOwner(current.channelInstanceId, current.createdBy);
  if (!exempt && repo.countEnabled(scopeKey) >= MAX_JOBS_PER_SCOPE) throw activationError({ code: "scope" });
  const kind = current.jobKind;
  if ((kind === "mod_curfew" || kind === "active_chat") && repo.list(scopeKey).some((j) => j.id !== current.id && j.enabled && j.jobKind === kind)) {
    throw new ToolError(`The target group already has an enabled ${KIND_NAMES[kind]} job.`);
  }
}

/** What switching a job on did (DU-118c), for the model to tell the user: a late one-time job may run at once. */
function schedulingReport(job: EnabledJob | null) {
  switch (job?.scheduling) {
    case "ran_now":
      return { scheduling: job.scheduling, note: "Its one-time run time had already passed (by less than 6 hours), so it is running now. Tell the user." };
    case "closed_missed":
      return { scheduling: job.scheduling, note: "Its one-time run time has passed and it is not run again (it already ran, or the time is more than 6 hours past), so it stays ended. Give it a new time with runAt to run it." };
    case "unchanged":
      return { scheduling: job.scheduling, note: "It was already enabled: nothing changed." };
    case "scheduled":
      return { scheduling: job.scheduling };
    default:
      return {};
  }
}

/**
 * What a job does, and when it runs on request, is its creator's or an owner's to decide: a job runs with its
 * creator's authority, so anyone else who could rewrite its instruction or start it would act as that person. Others
 * who may manage jobs here may still pause, resume or delete it.
 */
function assertMayDirect(job: ScheduledJob, ctx: ToolContext): void {
  if (ctx.caller.isOwner || (ctx.caller.id !== null && ctx.caller.id === job.createdBy)) return;
  throw new ToolError("Only the job's creator or an owner can change this job or run it now: it runs with its creator's permissions. You can pause, resume or delete it.");
}

function findJob(ctx: ToolContext, ref: string | undefined): ScheduledJob {
  if (!ref) throw new ToolError("jobId is required (use action=list to see jobs first).");
  const job = ctx.services.repos.jobs.find(ref);
  if (!job) throw new ToolError(`Job ${ref} not found (use the full id or at least its last 6 characters).`);
  if (!ctx.caller.isOwner && job.scopeKey !== ctx.scope.key) throw new ToolError("You can only manage jobs in the current conversation.");
  return job;
}

const ChatRef = z.coerce.string().trim().min(1).max(200);

const Schema = z.object({
  action: z.enum(["create", "update", "list", "get", "pause", "resume", "delete", "run_now", "templates", "check"]),
  jobId: z.string().trim().optional().describe("Required for get / update / pause / resume / delete / run_now: the job id or at least its last 6 characters; check: one job, default every job here"),
  kind: z
    .enum(JOB_KINDS)
    .optional()
    .describe(
      "Required for create. digest=scheduled group/channel digest; web_push=fetch web pages/RSS on a schedule and push new content; mod_curfew=daily curfew (mute everyone at a set time, then lift it); active_chat=start a topic when the group goes quiet; agent=run a custom instruction on a schedule and send the result; playbook=read-only check created from a job template (needs playbookId and playbookParams; view the templates with action=templates first)",
    ),
  title: z.string().trim().min(1).max(40).optional().describe("Short name of the job"),
  cron: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe("5-field cron 'minute hour day month weekday' in the bot's configured time zone. Examples: every day at 22:00 → '0 22 * * *'; every Sunday at 21:00 → '0 21 * * 0'; weekdays at 9:30 → '30 9 * * 1-5'"),
  runAt: z.string().trim().optional().describe("Run time of a one-shot job 'YYYY-MM-DD HH:MM' (bot time zone); use either this or cron; only for digest / agent / playbook"),
  target: ChatRef.optional().describe(
    "Where the job posts its results: a chat_id, @username or group/channel name, written as the user said it, no need to look up the id first; default the current conversation. Only the owner can name another conversation. For an agent job, update with target changes only where results go, never where it runs or its tools",
  ),
  runIn: ChatRef.optional().describe(
    "agent only: the conversation the job runs in (its tools, memory and workspace); 'here' for the current one. Default on create: the target. Set it to 'here' from the owner's private chat to give a job posting to a channel the tools of that private chat (sandbox files). Only the owner can name another conversation",
  ),
  requires: z
    .array(z.object({
      tool: z.string().trim().min(1).max(64),
      args: z.record(z.string(), z.union([z.string().max(1024), z.number(), z.boolean()])).optional().describe("Arguments a call must carry to count, e.g. {\"path\":\"notes/list.md\"}"),
    }))
    .max(MAX_JOB_REQUIREMENTS)
    .optional()
    .describe("agent only: tools every run must call successfully, or the run fails and is not reported as done (e.g. the file a report is built from). Checked before each run; [] clears"),
  skills: z.array(z.string().trim().min(1).max(64)).max(5).optional()
    .describe("agent only: distinct skill IDs enabled where the job runs. Read them first on every run using skill_read. [] clears."),
  tools: z.array(z.string().trim().min(1).max(64)).max(200).optional().describe("agent only: the exact tools the job may use (default on create: least-privilege set of tools you may use where it runs, excluding high-privilege tools like moderation, shell execution, skill/goal creation, kb_share and memory_delete; pass tools explicitly if needed)"),
  failureTarget: z.string().trim().max(200).optional().describe(
    "Where failed runs are told: 'default' (the creator's private chat), 'off' (console only), or, owner only, a private chat or group of this channel",
  ),
  confirm: z.boolean().optional().describe("run_now: true after the user checked that an uncertain earlier result did not arrive"),
  instruction: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .describe("Required for agent: the instruction run each time; web_push: style requirements for the pushes; digest: extra points to focus on; active_chat: topic preferences"),
  hours: z.number().int().min(1).max(168).optional().describe("digest: how many recent hours to summarize (24 for a daily digest, 168 for a weekly one), default 24"),
  source: ChatRef.optional().describe("digest, owner only: the group/channel to summarize (written like target), default the target itself"),
  urls: z.array(z.url({ protocol: /^https?$/ })).min(1).max(5).optional().describe("Required for web_push: web pages or RSS/Atom links to fetch"),
  maxItems: z.number().int().min(1).max(10).optional().describe("web_push: maximum items pushed each time, default 5"),
  start: z.string().regex(HHMM_RE, "Format is HH:MM").optional().describe("Required for mod_curfew: curfew start time HH:MM"),
  end: z.string().regex(HHMM_RE, "Format is HH:MM").optional().describe("Required for mod_curfew: curfew end time HH:MM"),
  notice: z.boolean().optional().describe("mod_curfew: whether to post a notice in the group when it starts/ends, default true"),
  idleMinutes: z.number().int().min(30).max(1440).optional().describe("active_chat: minutes of quiet in the group before starting a topic, default 180"),
  playbookId: z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe("Required for playbook: the job template id (see action=templates); cannot be changed after creation"),
  playbookParams: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "The playbook's parameter object; its fields are listed in the fields returned by action=templates. When the owner has exactly one usable credential, secretName may be omitted and is bound automatically. update merges only the keys passed; a null value deletes that key. Only the owner can set secretName",
    ),
  enabled: z.boolean().optional().describe("update: true enables, false pauses"),
  all: z.boolean().optional().describe("list, owner only: list the jobs of every conversation"),
});

type Args = z.output<typeof Schema>;

interface Target {
  cfg: ChatConfig;
  scope: Scope;
}

const HERE = /^(here|this|current)$/i;

function currentTarget(ctx: ToolContext): Target {
  const cfg = ctx.services.repos.settings.getChat(ctx.scope.key);
  if (!cfg) throw new ToolError("The bot does not know the current conversation yet.");
  return { cfg, scope: ctx.scope };
}

/** Where a job should post. Non-owners may only name the current conversation, and only by what the bot already knows. */
async function resolveTarget(ctx: ToolContext, ref: string | undefined): Promise<Target> {
  if (ref === undefined || HERE.test(ref)) return currentTarget(ctx);
  const owner = ctx.caller.isOwner;
  const cfg = await resolveChat(ctx, ref, owner ? { post: true } : { localOnly: true });
  if (!owner && cfg.scopeKey !== ctx.scope.key) throw new ToolError(NOT_OWNER_TARGET);
  return { cfg, scope: cfg.scopeKey === ctx.scope.key ? ctx.scope : scopeOfChat(cfg) };
}

/** Where an agent job runs (DU-108): the current conversation, or for the owner one the bot knows. */
async function resolveRunIn(ctx: ToolContext, ref: string, creatorId: string | null): Promise<Target> {
  const owner = ctx.caller.isOwner;
  const here = HERE.test(ref);
  const cfg = here ? currentTarget(ctx).cfg : await resolveChat(ctx, ref, owner ? {} : { localOnly: true });
  if (!owner && cfg.scopeKey !== ctx.scope.key) throw new ToolError("Only the owner can make a job run in another conversation.");
  // A job uses the memory and files of where it runs: a private chat is its creator's own, never another person's
  // (another owner's included).
  if (cfg.chatType === "private" && cfg.chatId !== creatorId) {
    throw new ToolError("A job can run in a private chat only when it is its creator's own private chat with the bot.");
  }
  if (here) return currentTarget(ctx);
  return { cfg, scope: cfg.scopeKey === ctx.scope.key ? ctx.scope : scopeOfChat(cfg) };
}

/**
 * Where failed runs are told (DU-114): `default` (null, the creator's private chat), `off`, or, for an owner's job and
 * set by an owner, a private chat or group of the same channel instance; never a channel. Undefined keeps the setting.
 */
async function resolveFailureTarget(ctx: ToolContext, ref: string | undefined, instanceId: string, creatorIsOwner: boolean): Promise<string | null | undefined> {
  if (ref === undefined) return undefined;
  if (/^default$/i.test(ref)) return null;
  if (/^off$/i.test(ref)) return FAILURE_NOTICES_OFF;
  if (!ctx.caller.isOwner || !creatorIsOwner) throw new ToolError("Only the owner can send an owner's job's failure notices somewhere else; use 'default' or 'off'.");
  const cfg = HERE.test(ref) ? currentTarget(ctx).cfg : await resolveChat(ctx, ref, { types: ["private", "group"] });
  if (cfg.instanceId !== instanceId) throw new ToolError("Failure notices go to a conversation of the job's own channel.");
  if (cfg.chatType === "channel") throw new ToolError("Failure notices are private: they never go to a channel.");
  if (cfg.chatType === "private" && !isOwnerDm(ctx, cfg.scopeKey)) throw new ToolError("Failure notices go to an owner's own private chat, never to another person's.");
  return cfg.scopeKey;
}

/** Whether `scopeKey` is the private chat of an owner of its channel instance. */
function isOwnerDm(ctx: ToolContext, scopeKey: string): boolean {
  return ctx.services.owners.dmScopes(instanceIdOfScope(scopeKey) ?? undefined).some((scope) => scope.key === scopeKey);
}

/** The context a job's run has in `scope` under its creator's authority, for freezing and explaining its tools. */
function creatorContext(ctx: ToolContext, caller: ToolContext["caller"], scope: Scope, title: string): ToolContext {
  return { ...ctx, caller, scope, isOwnerDm: false, job: { id: "pending", title } };
}

/** Tool names with the reason each cannot be used in `jobCtx`, for an error the model can relay. */
function whyNot(ctx: ToolContext, jobCtx: ToolContext, names: readonly string[]): string {
  const availability = ctx.services.tools.explain?.(jobCtx);
  return names.map((name) => {
    if (NEVER_IN_JOBS.test(name)) return `${name} (never available to scheduled jobs)`;
    const reason = availability ? Object.entries(availability.excluded).find(([, list]) => list.includes(name))?.[0] : undefined;
    const label = !availability ? "" : availability.missing.includes(name) ? "not installed" : reason === undefined
      ? "not a tool"
      : reason === "scope" || reason === "owner_dm_only" ? "not available in this kind of conversation"
      : reason === "permission" ? "the job's creator lacks the permission there"
      : reason.startsWith("unavailable:sandbox") ? `sandbox unavailable there (${reason.slice("unavailable:".length)})`
      : "unavailable there now";
    return label ? `${name} (${label})` : name;
  }).join(", ");
}

interface ToolPlan {
  allowed: string[];
  requires: JobRequirement[];
  added: string[];
  removed: string[];
  omittedHighPrivilegeTools: string[];
}

/**
 * An agent job's tool list and requirements (DU-108, DU-109, SEC-03), checked against what its creator may use where
 * it runs. On create without explicit `tools`, high-privilege `OPT_IN_JOB_TOOLS` are omitted by default (unless named
 * in `requires`). Nothing is widened on its own: `current` (null when creating) keeps only what is still allowed there;
 * only the creator or an owner can add tools via `tools`, `requires` or named skills (`skill_read` only).
 */
function planTools(ctx: ToolContext, jobCtx: ToolContext, input: {
  current: string[] | null;
  needsSkillRead: boolean;
  tools?: string[];
  requires?: JobRequirement[];
  existingRequires: JobRequirement[];
  mayWiden: boolean;
}): ToolPlan {
  const frozen = new Set(freezeTools(jobCtx));
  const current = input.current;
  let allowed: string[];
  if (input.tools) {
    const unique = [...new Set(input.tools)];
    const bad = unique.filter((name) => !frozen.has(name));
    if (bad.length) throw new ToolError(`These tools cannot be given to the job where it runs: ${whyNot(ctx, jobCtx, bad)}.`);
    const wider = current ? unique.filter((name) => !current.includes(name)) : [];
    if (wider.length && !input.mayWiden) throw new ToolError(`Only the job's creator or an owner can add tools to it: ${wider.join(", ")}.`);
    allowed = unique;
  } else {
    allowed = current === null
      ? [...frozen].filter((name) => !OPT_IN_JOB_TOOLS.test(name))
      : current.filter((name) => frozen.has(name));
  }
  if (input.needsSkillRead) {
    if (!frozen.has("skill_read")) throw new ToolError("Named skills require skill_read where the job runs.");
    if (!allowed.includes("skill_read")) {
      if (!input.mayWiden) throw new ToolError("Only the job's creator or an owner can add skill_read to it.");
      allowed.push("skill_read");
    }
  }
  const requires = input.requires ?? input.existingRequires;
  const seen = new Set<string>();
  for (const req of requires) {
    const key = `${req.tool} ${JSON.stringify(req.args ?? {})}`;
    if (seen.has(key)) throw new ToolError(`${requirementLabel(req)} is listed twice in requires.`);
    seen.add(key);
    if (!frozen.has(req.tool)) throw new ToolError(`The job cannot require ${whyNot(ctx, jobCtx, [req.tool])}: it would fail every run. Make it run where that tool is available (runIn), or leave it out.`);
    if (allowed.includes(req.tool)) continue;
    if (current && !current.includes(req.tool) && !input.mayWiden) throw new ToolError(`Only the job's creator or an owner can add ${req.tool} to it.`);
    allowed.push(req.tool);
  }
  const omittedHighPrivilegeTools = current === null && input.tools === undefined
    ? [...frozen].filter((name) => OPT_IN_JOB_TOOLS.test(name) && !allowed.includes(name))
    : [];
  const before = current ?? [];
  return {
    allowed,
    requires,
    added: allowed.filter((name) => !before.includes(name)),
    removed: before.filter((name) => !allowed.includes(name)),
    omittedHighPrivilegeTools,
  };
}

/** Requirements the instruction's wording suggests and the job does not declare: hints, labelled as inferred. */
function suggestions(instruction: string, requires: readonly JobRequirement[]) {
  const list = inferRequirements(instruction).filter((s) => !requires.some((r) => r.tool === s.tool && JSON.stringify(r.args ?? {}) === JSON.stringify(s.args ?? {})));
  return list.length
    ? {
      inferredRequirements: list.map((s) => ({ tool: s.tool, ...(s.args ? { args: s.args } : {}), why: s.why === "names_file" ? "the instruction names this file" : "the instruction names a web address" })),
      inferredNote: "Guessed from the instruction's wording, not declared: ask the user before adding them with requires. A declared requirement makes a run fail instead of reporting success when that tool was not used.",
    }
    : {};
}

/** A digest's source: the owner may name any group or channel; others only the target itself. */
async function resolveSource(ctx: ToolContext, ref: string | undefined, target: ChatConfig): Promise<ChatConfig> {
  let source = target;
  if (ref !== undefined) {
    source = await resolveChat(ctx, ref, ctx.caller.isOwner ? { types: SUMMARIZABLE } : { localOnly: true });
    if (!ctx.caller.isOwner && source.scopeKey !== target.scopeKey) throw new ToolError("Only the owner can summarize another group or channel.");
  }
  if (!(SUMMARIZABLE as readonly string[]).includes(source.chatType)) throw new ToolError("The digest source must be a group or channel the bot is in.");
  return source;
}

/** Parses cron / runAt for a kind; null when neither was given. */
function scheduleFrom(args: Args, kind: JobKind, timeZone: string): { cronExpr: string | null; runAt: number | null } | null {
  if (args.cron && args.runAt) throw new ToolError("Use either cron or runAt, not both.");
  if (args.cron) {
    const minGap = kind === "web_push" ? MIN_WEB_PUSH_GAP_MS : MIN_CRON_GAP_MS;
    const info = inspectCron(args.cron, timeZone);
    if (info.minGapMs < minGap) throw new ToolError(`Runs too often: two runs must be at least ${Math.round(minGap / 60_000)} minutes apart.`);
    return { cronExpr: args.cron, runAt: null };
  }
  if (args.runAt) {
    if (kind !== "digest" && kind !== "agent" && kind !== "playbook") {
      throw new ToolError("Only digest / agent / playbook jobs can run once with runAt; other kinds need cron.");
    }
    const at = parseLocalDateTime(args.runAt, timeZone);
    const now = Date.now();
    if (at <= now + 30_000) throw new ToolError("runAt must be in the future.");
    if (at > now + MAX_ONE_SHOT_AHEAD_MS) throw new ToolError("runAt cannot be more than one year ahead.");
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
      problems.push(`${url}: ${(err as Error).message}`);
    }
  }
  if (problems.length) throw new ToolError(`The links cannot be fetched, so the job ${verb}: ${problems.join("; ")}`);
}

function findPlaybook(ctx: ToolContext, id: string | null | undefined): AnyPlaybookDefinition {
  const registry = ctx.services.playbooks;
  if (!registry) throw new ToolError("The Playbook engine is not enabled.");
  const available = registry.list().map((p) => p.id).join(", ") || "(none)";
  if (!id) throw new ToolError(`A playbook job needs playbookId. Available: ${available}.`);
  const def = registry.get(id);
  if (!def) throw new ToolError(`Playbook "${id}" not found. Available: ${available}.`);
  return def;
}

/** Validates a playbook's params; binding a vault secret is owner-only and the secret must allow this playbook. */
function playbookParams(ctx: ToolContext, def: AnyPlaybookDefinition, raw: Record<string, unknown>, isOwner = ctx.caller.isOwner): Record<string, unknown> {
  try {
    return validateTemplateParams(def, raw, { isOwner, vault: ctx.services.secrets });
  } catch (err) {
    if (err instanceof TemplateError) throw new ToolError(err.msg ?? err.message);
    throw err;
  }
}

/** Templates the caller can create jobs from; credential names are owner-only. */
function listTemplates(ctx: ToolContext) {
  const registry = ctx.services.playbooks;
  if (!registry) throw new ToolError("The job template service is not enabled.");
  const owner = ctx.caller.isOwner;
  const templates = registry.list().map((def) => {
    const view = describeTemplate(def, ctx.services.secrets, "en");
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
      "A template is not a job: an enabled template only means jobs can be created from it. When the user wants to \"enable\" or \"turn on\" a template: if ready=false, tell the user what is in missing (credentials are saved in the Web Admin Console; never ask the user to send a token in chat); " +
      "if ready=true, ask for the required fields, then create it with action=create kind=playbook, using defaultCron when the user gave no time.",
    templates,
  };
}

/** Agent jobs freeze their creator's tool set where they run (minus management tools). */
function freezeTools(jobCtx: ToolContext): string[] {
  return jobCtx.services.tools.visibleNames(jobCtx).filter((n) => !NEVER_IN_JOBS.test(n));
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
  if (creatorId === null) throw new ToolError("An anonymous admin cannot create jobs. Post as yourself.");
  const kind = args.kind;
  if (!kind) throw new ToolError("create needs kind.");

  if (kind !== "agent") {
    const agentOnly = (["runIn", "requires", "tools", "skills"] as const).filter((k) => args[k] !== undefined);
    if (agentOnly.length) throw new ToolError(`${agentOnly.join(", ")} apply only to agent jobs.`);
  }
  const delivery = await resolveTarget(ctx, args.target);
  // An agent job runs where it is asked to, and posts to its target (DU-108); every other kind runs where it posts.
  const target = kind === "agent" && args.runIn !== undefined ? await resolveRunIn(ctx, args.runIn, ctx.caller.id) : delivery;
  const targetScope = target.scope;
  const elsewhere = delivery.scope.key !== targetScope.key;
  if (elsewhere) {
    if (!owner) throw new ToolError(NOT_OWNER_TARGET);
    if (delivery.scope.instanceId !== targetScope.instanceId) throw new ToolError("A job posts only to a conversation of the channel it runs in.");
  }
  const isGroup = targetScope.type === "chat";
  const access = targetScope.key === ctx.scope.key
    ? { caps: ctx.caller.caps, tools: ctx.caller.tools ?? {} }
    : await auth.accessFor(creatorId, targetScope);
  const caps = access.caps;
  if (!caps.has("task")) throw new ToolError("You do not have the task permission in the target conversation.");
  const failureScopeKey = await resolveFailureTarget(ctx, args.failureTarget, targetScope.instanceId, owner);

  const refusal = activationRefusal(repos.jobs, { scopeKey: targetScope.key, jobKind: kind }, owner);
  if (refusal) throw activationError(refusal);

  let schedule: { cronExpr: string | null; runAt: number | null } = { cronExpr: null, runAt: null };
  const needSchedule = () => {
    const s = scheduleFrom(args, kind, timeZone);
    if (!s) throw new ToolError(kind === "web_push" ? "cron is required." : "cron (recurring job) or runAt (one-shot job) is required.");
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
      if (!args.urls?.length) throw new ToolError("web_push needs urls.");
      needSchedule();
      await checkUrls(args.urls, ctx, "was not created");
      params.urls = args.urls;
      params.maxItems = args.maxItems ?? 5;
      break;
    }
    case "mod_curfew": {
      if (!isGroup) throw new ToolError("A curfew can only be used in a group.");
      if (!caps.has("mod")) throw new ToolError("Creating a curfew requires you to have the mod permission in that group.");
      if (!args.start || !args.end || args.start === args.end) throw new ToolError("A curfew needs different start and end times (HH:MM).");
      params.start = args.start;
      params.end = args.end;
      params.notice = args.notice ?? true;
      instruction = "";
      break;
    }
    case "active_chat": {
      if (!isGroup) throw new ToolError("Proactive topics can only be used in a group.");
      params.idleMinutes = args.idleMinutes ?? 180;
      break;
    }
    case "agent": {
      if (!instruction) throw new ToolError("An agent job needs instruction.");
      const checked = checkRunSkills(ctx.services, targetScope.key, args.skills);
      if (checked.error) throw new ToolError(checked.error);
      if (checked.ids.length) params.skills = checked.ids;
      needSchedule();
      break;
    }
    case "playbook": {
      const def = findPlaybook(ctx, args.playbookId);
      const raw = args.playbookParams ?? {};
      Object.assign(params, playbookParams(ctx, def, owner ? autofillSecrets(describeTemplate(def, ctx.services.secrets, "en"), raw) : raw));
      if (!args.cron && !args.runAt) args.cron = def.setup?.defaultCron ?? DEFAULT_TEMPLATE_CRON;
      needSchedule();
      playbookId = def.id;
      defaultTitle = def.title;
      break;
    }
  }

  const title = args.title ?? defaultTitle ?? td(KIND_LABELS[kind]);
  const creatorTools = Object.keys(access.tools).length ? access.tools : undefined;
  const plan = kind === "agent"
    ? planTools(ctx, creatorContext(ctx, { ...ctx.caller, caps, tools: creatorTools }, targetScope, title), {
      current: null, needsSkillRead: !!args.skills?.length, tools: args.tools, requires: args.requires, existingRequires: [], mayWiden: true,
    })
    : null;
  const allowedTools = plan?.allowed ?? [];
  // Checked again after everything awaited above (links fetched, chats resolved): another job may have been switched on
  // meanwhile. From here to the write nothing is awaited.
  const late = activationRefusal(repos.jobs, { scopeKey: targetScope.key, jobKind: kind }, owner);
  if (late) throw activationError(late);
  const job = jobs.create({
    title,
    scopeKey: targetScope.key,
    ...(elsewhere ? { deliveryScopeKey: delivery.scope.key } : {}),
    ...(failureScopeKey !== undefined ? { failureScopeKey } : {}),
    ...(plan?.requires.length ? { requires: plan.requires } : {}),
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
    ...(plan?.omittedHighPrivilegeTools.length
      ? {
        omittedHighPrivilegeTools: plan.omittedHighPrivilegeTools,
        defaultToolsNote: "High-privilege tools are excluded from agent jobs by default; pass tools explicitly if this job genuinely needs any of them.",
      }
      : {}),
    ...(elsewhere
      ? { note: `It runs in ${describeChat(target.cfg)} with the tools and memory there, and posts only its final result to ${describeChat(delivery.cfg)}.` }
      : {}),
    ...(kind === "agent" ? suggestions(instruction, plan?.requires ?? []) : {}),
  };
}

/** Changes a job in place (§7.8.1): target, schedule, instruction, title, enabled and kind parameters. */
async function updateJob(args: Args, ctx: ToolContext) {
  const { repos, jobs, auth, timeZone, owners } = ctx.services;
  const job = findJob(ctx, args.jobId);
  const updaterId = ctx.caller.id;
  if (updaterId === null) throw new ToolError("An anonymous admin cannot change jobs. Post as yourself.");
  // Switching a job on or off is open to whoever may manage it here; anything else is its creator's or an owner's.
  const onlySwitch = Object.entries(args).every(([key, value]) => value === undefined || key === "action" || key === "jobId" || key === "enabled");
  if (!onlySwitch) assertMayDirect(job, ctx);
  if (args.kind && args.kind !== job.jobKind) throw new ToolError("The job kind cannot be changed: create a new job for another kind.");
  if (args.playbookId !== undefined && args.playbookId !== job.playbookId) throw new ToolError("The Playbook cannot be changed: create a new job for another Playbook.");
  const foreign = ALL_KIND_PARAMS.filter((k) => args[k] !== undefined && !KIND_PARAMS[job.jobKind].includes(k));
  if (foreign.length) throw new ToolError(`${foreign.join(", ")} do not apply to ${job.jobKind} (${KIND_NAMES[job.jobKind]}) jobs.`);

  const patch: JobPatch = {};
  const changed: string[] = [];
  const params: Record<string, unknown> = { ...job.params };
  let paramsChanged = false;
  let target: Target = (() => {
    const cfg = repos.settings.getChat(job.scopeKey);
    if (!cfg) throw new ToolError(`The job's target conversation ${job.scopeKey} no longer exists.`);
    return { cfg, scope: scopeFromKey(job.scopeKey) };
  })();

  const agent = job.jobKind === "agent";
  if (!agent) {
    const agentOnly = (["runIn", "requires", "tools", "skills"] as const).filter((k) => args[k] !== undefined);
    if (agentOnly.length) throw new ToolError(`${agentOnly.join(", ")} apply only to agent jobs.`);
  }
  const creatorIsOwner = owners.isOwner(job.channelInstanceId, job.createdBy);
  // The creator or an owner may give a job more tools; anyone else who may change it may only take some away.
  const mayWiden = ctx.caller.isOwner || job.createdBy === updaterId;
  let toolsReport: { added?: string[]; removed?: string[]; availableToAdd?: string[] } = {};

  // ---- where it runs (agent jobs, DU-108) ---------------------------------------
  let delivery: string = job.deliveryScopeKey ?? job.scopeKey;
  let execution: Target = target;
  let creatorAccess: { caps: ReadonlySet<Capability>; tools?: Partial<Record<Capability, ReadonlySet<string>>> } | null = null;
  if (agent && args.runIn !== undefined) {
    const next = await resolveRunIn(ctx, args.runIn, job.createdBy);
    if (next.scope.key !== job.scopeKey) {
      if (next.scope.instanceId !== job.channelInstanceId) throw new ToolError("A job runs only in a conversation of the channel it belongs to.");
      const updaterAccess = next.scope.key === ctx.scope.key
        ? { caps: ctx.caller.caps, tools: ctx.caller.tools }
        : await auth.accessFor(updaterId, next.scope);
      if (!updaterAccess.caps.has("task")) throw new ToolError("You do not have the task permission in that conversation.");
      creatorAccess = job.createdBy === updaterId ? updaterAccess : await auth.accessFor(job.createdBy, next.scope);
      if (!creatorAccess.caps.has("task") && !creatorIsOwner) throw new ToolError("The job's creator does not have the task permission in that conversation, so the job cannot run there.");
      execution = next;
      patch.scopeKey = next.scope.key;
      changed.push(`now runs in ${describeChat(next.cfg)}`);
    }
  }

  // ---- where it posts ------------------------------------------------------------
  if (args.target !== undefined) {
    const next = await resolveTarget(ctx, args.target);
    if (agent) {
      // Only where the result goes changes: never where the job runs, its tools or its memory.
      if (next.scope.key !== execution.scope.key) {
        if (next.scope.instanceId !== job.channelInstanceId) throw new ToolError("A job posts only to a conversation of the channel it runs in.");
        if (!creatorIsOwner) throw new ToolError("Only a job the owner created can post to another conversation than the one it runs in.");
      }
      if (next.scope.key !== delivery) changed.push(`results now go to ${describeChat(next.cfg)}; where it runs and its tools are unchanged`);
      delivery = next.scope.key;
    } else if (next.cfg.scopeKey !== job.scopeKey) {
      if ((job.jobKind === "mod_curfew" || job.jobKind === "active_chat") && next.scope.type !== "chat") {
        throw new ToolError(`A ${KIND_NAMES[job.jobKind]} job can only be used in a group.`);
      }
      const updaterAccess = next.scope.key === ctx.scope.key
        ? { caps: ctx.caller.caps, tools: ctx.caller.tools }
        : await auth.accessFor(updaterId, next.scope);
      if (!updaterAccess.caps.has("task")) throw new ToolError("You do not have the task permission in the target conversation.");
      // The job keeps running on its creator's authority, so the creator must hold it there too.
      const nextCreatorAccess =
        job.createdBy === updaterId ? updaterAccess : await auth.accessFor(job.createdBy, next.scope);
      if (!nextCreatorAccess.caps.has("task")) throw new ToolError("The job's creator does not have the task permission in the target conversation, so the job cannot be moved there.");
      if (job.jobKind === "mod_curfew" && !nextCreatorAccess.caps.has("mod")) throw new ToolError("The curfew's creator does not have the mod permission in the target group.");
      if ((job.jobKind === "mod_curfew" || job.jobKind === "active_chat") && hasActiveTwin(ctx, job.jobKind, next, job.id)) {
        throw new ToolError(`The target group already has an enabled ${KIND_NAMES[job.jobKind]} job.`);
      }
      // A digest keeps summarizing what it summarized before.
      if (job.jobKind === "digest") {
        const source = typeof params.sourceScopeKey === "string" ? params.sourceScopeKey : job.scopeKey;
        if (source === next.cfg.scopeKey) delete params.sourceScopeKey;
        else params.sourceScopeKey = source;
        paramsChanged = true;
      }
      patch.scopeKey = next.scope.key;
      target = next;
      changed.push(`target changed to ${describeChat(next.cfg)}`);
    }
  }
  if (agent) {
    // A run moved elsewhere keeps posting where it posted; a result posted where the job runs needs no second key.
    const deliveryKey = delivery === execution.scope.key ? null : delivery;
    if (deliveryKey !== null && !creatorIsOwner) {
      // Kept from when its creator was an owner (DU-118e): every run fails like this, and only bringing the results
      // back where it runs makes it a job its creator may have again.
      if (deliveryKey === job.deliveryScopeKey) {
        const back = execution.scope.key === ctx.scope.key ? `target="here"` : `target="${execution.cfg.chatId}"`;
        throw new ToolError(`This job's creator is no longer an owner, and only an owner's job may post to another conversation than the one it runs in, so its runs fail and it cannot be changed as it is. First bring its results back to where it runs: update it with ${back} alone (that changes nothing else). Then make the other changes.`);
      }
      throw new ToolError("Only a job the owner created can post to another conversation than the one it runs in.");
    }
    if (deliveryKey !== job.deliveryScopeKey) patch.deliveryScopeKey = deliveryKey;
    target = execution;

    const checked = checkRunSkills(ctx.services, execution.scope.key, onlySwitch && args.enabled === false ? [] : args.skills ?? job.params.skills);
    if (checked.error) throw new ToolError(checked.error);
    if (args.skills !== undefined) {
      if (checked.ids.length) params.skills = checked.ids;
      else delete params.skills;
      paramsChanged = true;
      changed.push(checked.ids.length ? `skills: ${checked.ids.join(", ")}` : "no named skills");
    }

    // ---- tools and requirements (DU-109) -------------------------------------------
    if (patch.scopeKey !== undefined || args.tools !== undefined || args.requires !== undefined || args.skills !== undefined) {
      creatorAccess ??= job.createdBy === updaterId && execution.scope.key === ctx.scope.key
        ? { caps: ctx.caller.caps, tools: ctx.caller.tools }
        : await auth.accessFor(job.createdBy, execution.scope);
      const creatorTools = creatorAccess.tools && Object.keys(creatorAccess.tools).length ? creatorAccess.tools : undefined;
      const creator = repos.acl.getUser(platformOf(ctx, execution.scope.instanceId), job.createdBy);
      const jobCtx = creatorContext(
        ctx,
        {
          id: job.createdBy,
          displayName: creator?.displayName ?? "job creator",
          caps: new Set(creatorAccess.caps),
          ...(creatorTools ? { tools: creatorTools } : {}),
          isOwner: creatorIsOwner,
        },
        execution.scope,
        args.title ?? job.title,
      );
      const plan = planTools(ctx, jobCtx, {
        current: job.allowedTools, needsSkillRead: checked.ids.length > 0, tools: args.tools,
        requires: args.requires, existingRequires: job.requires, mayWiden,
      });
      if (plan.added.length || plan.removed.length) {
        patch.allowedTools = plan.allowed;
        changed.push(`tools: ${plan.added.length} added, ${plan.removed.length} removed`);
      }
      if (args.requires !== undefined) {
        patch.requires = plan.requires;
        changed.push(plan.requires.length ? `requires ${plan.requires.map(requirementLabel).join("; ")}` : "no required tools");
      }
      const available = freezeTools(jobCtx).filter((name) => !plan.allowed.includes(name));
      toolsReport = {
        ...(plan.added.length ? { added: plan.added } : {}),
        ...(plan.removed.length ? { removed: plan.removed } : {}),
        // What it could be given on request: never added on its own.
        ...(patch.scopeKey !== undefined && available.length ? { availableToAdd: available.slice(0, 40) } : {}),
      };
    }
  }
  if (args.failureTarget !== undefined) {
    const failure = await resolveFailureTarget(ctx, args.failureTarget, job.channelInstanceId, creatorIsOwner || job.createdBy === ADMIN_ACTOR);
    if (failure !== undefined && failure !== job.failureScopeKey) {
      patch.failureScopeKey = failure;
      changed.push(failure === null ? "failure notices go to the creator's private chat" : failure === FAILURE_NOTICES_OFF ? "failure notices off (console only)" : `failure notices go to ${failure}`);
    }
  }

  // ---- schedule, title, instruction ---------------------------------------------
  if (args.cron !== undefined || args.runAt !== undefined) {
    if (job.jobKind === "mod_curfew") throw new ToolError("Adjust a curfew's times with start / end.");
    if (job.jobKind === "active_chat") throw new ToolError("A proactive topic job has no cron; adjust it with idleMinutes.");
    const s = scheduleFrom(args, job.jobKind, timeZone);
    if (s) {
      patch.cronExpr = s.cronExpr;
      patch.runAt = s.runAt;
      changed.push(s.cronExpr ? `schedule changed to cron ${s.cronExpr}` : `changed to one-shot: ${formatLocal(s.runAt!, timeZone)}`);
    }
  }
  if (args.title !== undefined && args.title !== job.title) {
    patch.title = args.title;
    changed.push(`title changed to "${args.title}"`);
  }
  if (args.instruction !== undefined) {
    if (job.jobKind === "mod_curfew") throw new ToolError("A curfew job has no instruction.");
    if (job.jobKind === "agent" && !args.instruction) throw new ToolError("An agent job's instruction cannot be empty.");
    patch.instructionPrompt = args.instruction;
    changed.push("instruction updated");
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
      setParam("hours", args.hours, `digest span changed to ${args.hours} hours`);
      if (args.source !== undefined) {
        const source = await resolveSource(ctx, args.source, target.cfg);
        if (source.scopeKey === target.cfg.scopeKey) delete params.sourceScopeKey;
        else params.sourceScopeKey = source.scopeKey;
        paramsChanged = true;
        changed.push(`digest source changed to ${describeChat(source)}`);
      }
      break;
    }
    case "web_push": {
      if (args.urls) await checkUrls(args.urls, ctx, "was not changed");
      setParam("urls", args.urls, "links updated");
      setParam("maxItems", args.maxItems, `at most ${args.maxItems} items each time`);
      break;
    }
    case "mod_curfew": {
      setParam("start", args.start, `start time ${args.start}`);
      setParam("end", args.end, `end time ${args.end}`);
      setParam("notice", args.notice, args.notice ? "notices on" : "notices off");
      if (params.start === params.end) throw new ToolError("A curfew's start and end cannot be the same.");
      break;
    }
    case "active_chat":
      setParam("idleMinutes", args.idleMinutes, `starts a topic after ${args.idleMinutes} minutes of quiet`);
      break;
    case "agent":
      break;
    case "playbook": {
      if (args.playbookParams === undefined) break;
      const def = findPlaybook(ctx, job.playbookId);
      // A secret-bound job runs on the owner's credential: nobody else may retarget its requests.
      const secretBound = (def.secretParams ?? []).some((k) => job.params[k] !== undefined);
      if (secretBound && !ctx.caller.isOwner) throw new ToolError("This job is bound to a credential; only the owner can change its parameters.");
      const merged: Record<string, unknown> = { ...job.params };
      for (const [k, v] of Object.entries(args.playbookParams)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      patch.params = playbookParams(ctx, def, merged, ctx.caller.isOwner && (job.createdBy === ADMIN_ACTOR || owners.isOwner(job.channelInstanceId, job.createdBy)));
      changed.push(`Playbook parameters updated (${Object.keys(args.playbookParams).join(", ")})`);
      break;
    }
  }
  if (paramsChanged) patch.params = params;

  if (Object.keys(patch).length === 0 && args.enabled === undefined) {
    throw new ToolError("Nothing to change: you can change target, runIn, tools, requires, skills, failureTarget, cron / runAt, instruction, title, enabled or the parameters of this job kind.");
  }
  // Switching it on is checked before anything is written (BUG-12): a refusal leaves the job as it was. It is checked
  // again where the change is written, after whatever the scheduler waits for, and the job is switched on in that same
  // write, so that no other activation slips in between.
  // A job that is on and moves is held to the same limits where it goes, checked again at the write: whatever was
  // switched on there while the scheduler waited (a curfew's lock being lifted) is seen.
  const enabling = args.enabled === true;
  if (enabling) assertActivatable(ctx, job, patch.scopeKey ?? job.scopeKey);
  const checkAt = (current: ScheduledJob) => {
    const scopeKey = patch.scopeKey ?? current.scopeKey;
    if (enabling) assertActivatable(ctx, current, scopeKey);
    assertMovable(ctx, current, scopeKey);
  };
  const combined = Object.keys(patch).length > 0;
  let updated: EnabledJob | null;
  try {
    updated = combined
      ? await jobs.update(job.id, patch, {
          ...(enabling ? { enable: true } : {}),
          ...(enabling || patch.scopeKey !== undefined ? { check: checkAt } : {}),
        })
      : job;
  } catch (err) {
    throw curfewLocked(err);
  }
  if (!updated) throw new ToolError("The job was deleted while it was being changed.");
  // Switched on together with the change: what the scheduler decided is final (a one-time job it closed stays off).
  const settled = combined && enabling && updated.scheduling !== undefined;
  if (args.enabled !== undefined && args.enabled !== updated.enabled && !settled) {
    // Nothing is awaited between this check and the switch.
    if (args.enabled) assertActivatable(ctx, updated);
    updated = (await jobs.setEnabled(job.id, args.enabled)) ?? updated;
  }
  if (args.enabled !== undefined && args.enabled !== job.enabled && updated.enabled === args.enabled) changed.push(args.enabled ? "enabled" : "paused");
  return {
    ok: true, changed, job: jobView(updated, ctx), ...(args.enabled ? schedulingReport(updated) : {}),
    ...(Object.keys(toolsReport).length ? { tools: toolsReport } : {}),
  };
}

export const jobManage = defineTool({
  name: "job_manage",
  description:
    "For a one-time reminder to the speaker in this group, prefer self_remind when offered. Manage persistent scheduled jobs from natural language: templates lists job templates, their required parameters and whether their credentials are ready (call it first when the user mentions a template or a check); create creates one (kind sets the type; kind=playbook creates a read-only check from a job template); update changes a job in place by jobId (target conversation, cron / runAt, instruction, title, enabled state and kind parameters; do not delete and recreate); list lists; get shows one job by jobId; pause pauses; resume resumes; delete deletes; run_now runs it once now; check reviews jobs read-only (missing tools, delivery problems, last outcome) and proposes a fix. " +
    "An agent job runs in one conversation (runIn: its tools, memory and workspace) and posts its final result to target; changing target never changes where it runs or its tools. Declare with requires the tools a run must use (a file it reads, a page it fetches), so that a run without them fails instead of reporting success. " +
    "For target / source, pass the @username, group/channel name or chat_id the user gave; the system resolves it. All times are in the bot's configured time zone; convert the user's time to cron or runAt before creating.",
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
        case "get":
          return jobView(findJob(ctx, args.jobId), ctx);
        case "list": {
          const all = ctx.caller.isOwner && (args.all || ctx.isOwnerDm);
          const now = Date.now();
          // One-time jobs that ended more than a week ago are archived: left out of the list, still found by id.
          const listed = all ? repos.jobs.list() : repos.jobs.list(ctx.scope.key);
          const archived = (j: ScheduledJob) => { const ended = jobEndedAt(j, now); return ended !== null && now - ended >= ENDED_ARCHIVE_MS; };
          const list = listed.filter((j) => !archived(j));
          return { count: list.length, archived: listed.length - list.length || undefined, jobs: list.slice(0, 50).map((j) => jobView(j, ctx)) };
        }
        case "pause":
        case "resume": {
          const job = findJob(ctx, args.jobId);
          const resume = args.action === "resume";
          // Resuming is held to the same limits as creating (BUG-13).
          if (resume) assertActivatable(ctx, job);
          const updated = await jobs.setEnabled(job.id, resume);
          return { ok: true, job: updated ? jobView(updated, ctx) : null, ...(resume ? schedulingReport(updated) : {}) };
        }
        case "delete": {
          const job = findJob(ctx, args.jobId);
          try {
            return { ok: await jobs.remove(job.id), deleted: job.title };
          } catch (err) {
            throw curfewLocked(err);
          }
        }
        case "run_now": {
          const job = findJob(ctx, args.jobId);
          // An agent job's run does what its instruction says with its creator's tools: starting one is theirs to do.
          if (job.jobKind === "agent") assertMayDirect(job, ctx);
          if (!job.enabled) throw new ToolError("The job is paused; resume it first.");
          // DU-110: a result that may already have arrived is not sent again on a guess.
          const last = repos.taskStates.lastRun(job.id);
          if (mayHavePosted(last) && !args.confirm) {
            throw new ToolError("The last run may already have posted its result (its delivery could not be confirmed, or one of its tools posted before it failed). Ask the user to check the target conversation first, and call run_now again with confirm=true only if the result did not arrive.");
          }
          // A run in progress would swallow this one (BUG-25): say so instead of acknowledging it.
          if (jobs.isRunning?.(job.id)) throw new ToolError("This job is still running: a run now would do nothing. Wait for that run to end, then run it again if needed.");
          if (!jobs.runNow(job.id)) throw new ToolError("This job cannot run right now. Check whether the job and its template are enabled.");
          return { ok: true, note: "Triggered in the background; the result goes straight to the target conversation, and a failure is told to the job's creator in private." };
        }
        case "check": {
          const reviewer = ctx.services.jobReview;
          if (!reviewer) throw new ToolError("Job checks are not available here.");
          const list = args.jobId ? [findJob(ctx, args.jobId)] : (ctx.caller.isOwner && (args.all || ctx.isOwnerDm) ? repos.jobs.list() : repos.jobs.list(ctx.scope.key)).slice(0, 20);
          const reviews = [];
          for (const job of list) {
            // A review reads the job under its creator's authority: it is shown to that person and to owners only.
            if (!ctx.caller.isOwner && ctx.caller.id !== job.createdBy) {
              reviews.push({ id: job.id, title: job.title, kind: job.jobKind, note: "Only its creator or an owner can check this job." });
              continue;
            }
            const review = await reviewer.review(job);
            reviews.push({
              id: job.id, title: job.title, kind: job.jobKind, runsIn: review.executionScopeKey,
              ...(review.deliveryScopeKey !== review.executionScopeKey ? { postsTo: review.deliveryScopeKey } : {}),
              findings: review.findings, lastRun: review.lastRun ? { status: review.lastRun.status, outcome: review.lastRun.outcome || undefined } : undefined,
              ...(review.suggestedRequires.length ? { inferredRequirements: review.suggestedRequires.map((r) => requirementLabel(r)) } : {}),
              ...(review.proposal ? {
                proposedFix: {
                  reason: review.proposal.reason,
                  ...(review.proposal.after.scopeKey !== review.proposal.before.scopeKey ? { runIn: review.proposal.after.scopeKey } : {}),
                  addTools: review.proposal.addedTools,
                  removeTools: review.proposal.removedTools.length ? review.proposal.removedTools : undefined,
                  requires: review.proposal.after.requires.map(requirementLabel),
                },
              } : {}),
            });
          }
          return {
            note: "Read-only: nothing was changed. Findings marked inferred are guesses from the instruction's wording. A proposedFix is applied only when the user agrees, with action=update (runIn, requires, tools) or in the console.",
            jobs: reviews,
          };
        }
      }
    } catch (err) {
      if (err instanceof ScheduleError) throw new ToolError(err.msg ?? err.message);
      throw err;
    }
  },
});

export const JOB_TOOLS = [jobManage];
