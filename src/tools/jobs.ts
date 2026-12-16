import { z } from "zod";
import { ENDED_ARCHIVE_MS, JOB_KINDS, jobEndedAt, type JobKind, type JobPatch, type ScheduledJob } from "../db/repo/jobs";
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

function jobView(job: ScheduledJob, ctx: ToolContext) {
  const { repos, timeZone, jobs } = ctx.services;
  const next = job.enabled ? jobs.nextRun(job.id) : null;
  const target = repos.settings.getChat(job.scopeKey);
  return {
    id: job.id,
    title: job.title,
    kind: `${job.jobKind} (${KIND_NAMES[job.jobKind] ?? job.jobKind})`,
    schedule: describeSchedule(job, timeZone),
    target: {
      scopeKey: job.scopeKey,
      chatId: target?.chatId,
      title: target?.title ?? "",
      ...(target?.username ? { username: `@${target.username}` } : {}),
    },
    enabled: job.enabled,
    // A one-time job that ran: nothing more will happen unless it is given a new time (DU-95).
    ended: jobEndedAt(job, Date.now()) !== null ? true : undefined,
    nextRun: next ? formatLocal(next, timeZone) : null,
    lastRun: job.lastRunAt ? formatLocal(job.lastRunAt, timeZone) : null,
    lastError: job.lastError ?? undefined,
    playbookId: job.playbookId ?? undefined,
    instruction: job.instructionPrompt ? job.instructionPrompt.slice(0, 200) : undefined,
    params: Object.keys(job.params).length ? job.params : undefined,
    locked: job.jobKind === "mod_curfew" ? job.state.locked === true : undefined,
  };
}

/** A curfew that could not give the group its permissions back is not deleted or moved; anything else passes through. */
function curfewLocked(err: unknown): unknown {
  if (!(err instanceof CurfewLockedError)) return err;
  return new ToolError("This curfew still holds the group locked: the mute could not be lifted just now, so the curfew was left in place (deleting or moving it would lose the permissions to restore). Lifting it is tried again automatically. Check that the bot is still an administrator in that group, then repeat this.");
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
  action: z.enum(["create", "update", "list", "pause", "resume", "delete", "run_now", "templates"]),
  jobId: z.string().trim().optional().describe("Required for update / pause / resume / delete / run_now: the job id or at least its last 6 characters"),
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
    "Where the job posts its results: a chat_id, @username or group/channel name, written as the user said it, no need to look up the id first; default the current conversation. Only the owner can name another conversation",
  ),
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

/** Where a job should post. Non-owners may only name the current conversation, and only by what the bot already knows. */
async function resolveTarget(ctx: ToolContext, ref: string | undefined): Promise<Target> {
  if (ref === undefined) {
    const cfg = ctx.services.repos.settings.getChat(ctx.scope.key);
    if (!cfg) throw new ToolError("The bot does not know the current conversation yet.");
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
  if (creatorId === null) throw new ToolError("An anonymous admin cannot create jobs. Post as yourself.");
  const kind = args.kind;
  if (!kind) throw new ToolError("create needs kind.");

  const target = await resolveTarget(ctx, args.target);
  const targetScope = target.scope;
  const isGroup = targetScope.type === "chat";
  const caps = targetScope.key === ctx.scope.key ? ctx.caller.caps : await auth.capabilitiesFor(creatorId, targetScope);
  if (!caps.has("task")) throw new ToolError("You do not have the task permission in the target conversation.");

  if (repos.jobs.countEnabled() >= MAX_JOBS_TOTAL) throw new ToolError(`Enabled jobs have reached the global limit of ${MAX_JOBS_TOTAL}.`);
  if (!owner && repos.jobs.countEnabled(targetScope.key) >= MAX_JOBS_PER_SCOPE) {
    throw new ToolError(`Each conversation may have at most ${MAX_JOBS_PER_SCOPE} enabled jobs. Delete or pause some first.`);
  }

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
      if (hasActiveTwin(ctx, kind, target)) throw new ToolError("This group already has an enabled curfew job.");
      params.start = args.start;
      params.end = args.end;
      params.notice = args.notice ?? true;
      instruction = "";
      break;
    }
    case "active_chat": {
      if (!isGroup) throw new ToolError("Proactive topics can only be used in a group.");
      if (hasActiveTwin(ctx, kind, target)) throw new ToolError("This group already has an enabled proactive topic job.");
      params.idleMinutes = args.idleMinutes ?? 180;
      break;
    }
    case "agent": {
      if (!instruction) throw new ToolError("An agent job needs instruction.");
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
  if (updaterId === null) throw new ToolError("An anonymous admin cannot change jobs. Post as yourself.");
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

  // ---- target -----------------------------------------------------------------
  if (args.target !== undefined) {
    const next = await resolveTarget(ctx, args.target);
    if (next.cfg.scopeKey !== job.scopeKey) {
      if ((job.jobKind === "mod_curfew" || job.jobKind === "active_chat") && next.scope.type !== "chat") {
        throw new ToolError(`A ${KIND_NAMES[job.jobKind]} job can only be used in a group.`);
      }
      const updaterCaps = next.scope.key === ctx.scope.key ? ctx.caller.caps : await auth.capabilitiesFor(updaterId, next.scope);
      if (!updaterCaps.has("task")) throw new ToolError("You do not have the task permission in the target conversation.");
      // The job keeps running on its creator's authority, so the creator must hold it there too.
      const creatorIsOwner = owners.isOwner(next.scope.instanceId, job.createdBy);
      const creatorCaps: ReadonlySet<Capability> =
        job.createdBy === updaterId ? updaterCaps : await auth.capabilitiesFor(job.createdBy, next.scope);
      if (!creatorCaps.has("task")) throw new ToolError("The job's creator does not have the task permission in the target conversation, so the job cannot be moved there.");
      if (job.jobKind === "mod_curfew" && !creatorCaps.has("mod")) throw new ToolError("The curfew's creator does not have the mod permission in the target group.");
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
      if (job.jobKind === "agent") {
        const creator = repos.acl.getUser(platformOf(ctx, next.scope.instanceId), job.createdBy);
        patch.allowedTools = freezeTools(
          ctx,
          { id: job.createdBy, displayName: creator?.displayName ?? "job creator", caps: creatorCaps, isOwner: creatorIsOwner },
          next.scope,
          args.title ?? job.title,
        );
      }
      patch.scopeKey = next.scope.key;
      target = next;
      changed.push(`target changed to ${describeChat(next.cfg)}`);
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
    throw new ToolError("Nothing to change: you can change target, cron / runAt, instruction, title, enabled or the parameters of this job kind.");
  }
  let updated: ScheduledJob | null;
  try {
    updated = Object.keys(patch).length ? await jobs.update(job.id, patch) : job;
  } catch (err) {
    throw curfewLocked(err);
  }
  if (!updated) throw new ToolError("The job was deleted while it was being changed.");
  if (args.enabled !== undefined && args.enabled !== updated.enabled) {
    if (args.enabled && repos.jobs.countEnabled() >= MAX_JOBS_TOTAL) throw new ToolError(`Enabled jobs have reached the global limit of ${MAX_JOBS_TOTAL}.`);
    updated = (await jobs.setEnabled(job.id, args.enabled)) ?? updated;
    changed.push(args.enabled ? "enabled" : "paused");
  }
  return { ok: true, changed, job: jobView(updated, ctx) };
}

export const jobManage = defineTool({
  name: "job_manage",
  description:
    "For a one-time reminder to the speaker in this group, prefer self_remind when offered. Manage persistent scheduled jobs from natural language: templates lists job templates, their required parameters and whether their credentials are ready (call it first when the user mentions a template or a check); create creates one (kind sets the type; kind=playbook creates a read-only check from a job template); update changes a job in place by jobId (target conversation, cron / runAt, instruction, title, enabled state and kind parameters; do not delete and recreate); list lists; pause pauses; resume resumes; delete deletes; run_now runs it once now. " +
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
          const updated = await jobs.setEnabled(job.id, args.action === "resume");
          return { ok: true, job: updated ? jobView(updated, ctx) : null };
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
          if (!job.enabled) throw new ToolError("The job is paused; resume it first.");
          if (!jobs.runNow(job.id)) throw new ToolError("This job cannot run right now. Check whether the job and its template are enabled.");
          return { ok: true, note: "Triggered in the background; the result goes straight to the target conversation." };
        }
      }
    } catch (err) {
      if (err instanceof ScheduleError) throw new ToolError(err.msg ?? err.message);
      throw err;
    }
  },
});

export const JOB_TOOLS = [jobManage];
