import { isDeepStrictEqual } from "node:util";
import { formatHistoryLine } from "../agent/conversation";
import { TurnTranscript } from "../agent/transcript";
import { skillIdOfCall, type AutonomousRun } from "../learning/autonomous";
import { personOriginOf } from "../learning/safety";
import { personaFor } from "../llm/persona";
import type { AuthService, CallerAccess, OwnerDirectory } from "../auth";
import { type ActionPort, ChannelUnsupportedError } from "../channels/action-port";
import type { Repos } from "../db/repo";
import type { ScheduledJob } from "../db/repo/jobs";
import type { DigestService } from "../features/digest";
import { escapeHtml, sanitizeHtml } from "../format/html";
import { chatLocale, errorParam, LocalizedError, type Msg, msg, t, type Param } from "../i18n";
import { runAgentLoop } from "../llm/agent-loop";
import { BUDGET_SKIP_DETAIL, BudgetExhaustedError, callerKeyOf, type BudgetGate } from "../llm/budget";
import {
  activeChatRules,
  agentJobRules,
  FORMAT_RULES,
  GROUNDING_RULE,
  isSkipMarker,
  SECURITY_RULES,
  webPushPrompt,
} from "../llm/prompts";
import type { LlmClient, LlmMessage } from "../llm/types";
import { redact, type Logger } from "../logger";
import { type PlaybookRegistry, TemplateUnavailableError } from "../playbooks/types";
import { listMsg, paramText } from "../playbooks/util";
import type { PlaybookRunner } from "../playbooks/runner";
import { ADMIN_ACTOR, type Capability, instanceIdOfScope, type Scope, scopeFromKey } from "../scope";
import type { ChatConfig } from "../db/repo/settings";
import type { TaskRunDetail } from "../db/repo/task-states";
import { ToolAuditRecorder } from "../tools/audit";
import type { ToolExecutor } from "../tools/executor";
import { isJobFinishCall, RunCompletion, withJobFinish } from "../tools/job-finish";
import { botMembership } from "../tools/resolve";
import type { ToolContext, ToolServices } from "../tools/types";
import {
  checkRequirements,
  classifySendFailure,
  checkRunSkills,
  dependencyGap,
  skillInstruction,
  JobRunFailure,
  parseFailMarker,
  requirementLabel,
  type RunDoneCode,
  type RunFailureCode,
} from "./completion";
import { formatLocal, inQuietHours } from "../util/time";
import type { FeedItem } from "../web/extract";
import type { WebFetcher } from "../web/fetch";
import { inDailyWindow } from "./schedule";

export type CurfewAction = "lock" | "unlock" | "reconcile";

export interface JobOutcome {
  status: "done" | "skipped";
  /** What happened, for the log only (English). */
  detail: string;
  /** How an agent job's run ended (DU-110): its result was posted, its tools did the work, or nothing was to be posted. */
  outcome?: RunDoneCode;
  /** The run's turn in the session transcript and the tool record. */
  turnId?: string;
  /** What the run's record keeps beside the status: where it ran and posted, its declared tools, its side effects. */
  facts?: TaskRunDetail;
}

/** Who started a run: its schedule, a person who pressed "run now", or the "Run again" of an interrupted one. */
export type RunInitiator = "schedule" | "manual" | "rerun";

/** The port methods that put something in a conversation. */
const SENDING = new Set(["sendHtml", "sendRichMarkdown", "sendPlain", "replaceHtml", "sendDocumentBuffer", "sendMedia", "sendPoll"]);

/** The port methods that post a text message. */
const TEXT_SENDS = new Set(["sendHtml", "sendRichMarkdown", "sendPlain", "replaceHtml"]);

/** What a run's own tools posted (DU-110): where a send went through, where one may have, and where a text went. */
interface RunPosts {
  sure: Set<string>;
  maybe: Set<string>;
  /** Where a tool posted a text message (not a picture, a file or a poll). */
  texts: Set<string>;
}

/**
 * The run's port, noting each conversation one of its tools posted to (DU-110), and whether that send went through or
 * may have, so that a result is not posted a second time and a send nobody could confirm is not taken as done.
 */
function notingSends(port: ActionPort, posts: RunPosts): ActionPort {
  return new Proxy(port, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || !SENDING.has(prop) || typeof value !== "function") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (scopeKey: string, ...rest: unknown[]) => {
        try {
          const result = await (value as (...args: unknown[]) => Promise<unknown>).call(target, scopeKey, ...rest);
          posts.sure.add(scopeKey);
          if (TEXT_SENDS.has(prop)) posts.texts.add(scopeKey);
          return result;
        } catch (err) {
          if (classifySendFailure(err) === "uncertain") posts.maybe.add(scopeKey);
          throw err;
        }
      };
    },
  });
}

/** The grounds of a verdict, as short English facts (DU-112): never text of the model or of a tool. */
function verdictBasis(facts: TaskRunDetail): string[] {
  const basis: string[] = [];
  if (facts.toolCalls !== undefined) basis.push(`tool calls: ${facts.toolCalls}${facts.toolErrors ? ` (${facts.toolErrors} failed)` : ""}`);
  for (const req of facts.requirements ?? []) basis.push(`required ${req.tool}: ${req.met ? "done" : req.attempted ? "failed" : "not called"}`);
  if (facts.sideEffects?.length) basis.push(`side effects: ${facts.sideEffects.join(", ")}`);
  if (facts.delivery) basis.push(`delivery: ${facts.delivery}`);
  if (facts.finish) basis.push(`job_finish: ${facts.finish}`);
  return basis;
}

/** The model the last request of a run went to, as the record names it. */
function modelOf(audit: ToolAuditRecorder): string {
  const requests = audit.record.requests;
  return requests[requests.length - 1]?.model ?? "?";
}

/** A failure that retrying cannot fix (lost permission, bad target): the job is paused at once. */
export class JobPermanentError extends LocalizedError {
  override name = "JobPermanentError";
}

export interface JobRunnerDeps {
  repos: Repos;
  port: ActionPort;
  llm: LlmClient;
  auth: Pick<AuthService, "accessFor"> | Pick<AuthService, "capabilitiesFor">;
  executor: Pick<ToolExecutor, "runner"> & Partial<Pick<ToolExecutor, "explain">>;
  services: ToolServices;
  digest: Pick<DigestService, "generate">;
  web: Pick<WebFetcher, "fetchClean">;
  owners: Pick<OwnerDirectory, "isOwner">;
  timeZone: string;
  log: Logger;
  /** Phase 5 Hybrid Playbook engine; `playbook` jobs fail permanently without it. */
  playbooks?: Pick<PlaybookRunner, "run">;
  /** Used to see which params bind vault secrets (owner-only). */
  playbookRegistry?: Pick<PlaybookRegistry, "get">;
  /** Tool-calling round limit of `agent` jobs (the `chatMaxIterations` runtime setting), read on every run. */
  maxIterations?: () => number;
  /** Live runtime snapshot injected into scheduled `agent` job runs (optional). */
  snapshot?: (ctx: ToolContext) => string | null;
  /**
   * The lessons an autonomous run carries, as a complete prompt section: those of the conversation, of the
   * tools on offer and, when the run has an owner's authority, the global ones. Advice only; it grants nothing.
   */
  lessons?: (ctx: ToolContext, query: string) => string | null;
  /** Daily model budgets: a run that needs a model is skipped, not failed, once one is used up. */
  budget?: Pick<BudgetGate, "admit">;
  /** Told once when an agent job that ran ended (its outcome is recorded and it may teach under its creator's authority; LN-1). Must not throw. */
  autonomous?: (run: AutonomousRun) => void;
  now?: () => number;
}

function parseSandboxExecResult(content: string): Record<string, unknown> | null {
  const trimmed = content.trim();
  let json: string | null;
  if (trimmed.startsWith("{")) {
    json = trimmed;
  } else {
    const nlIdx = trimmed.indexOf("\n{");
    const braceIdx = nlIdx >= 0 ? nlIdx + 1 : trimmed.startsWith("<") ? trimmed.indexOf("{") : -1;
    json = braceIdx >= 0 ? trimmed.slice(braceIdx) : null;
  }
  if (!json) return null;
  const cleaned = json.replace(/\s*<\/[a-z_][a-z0-9_-]*>\s*$/i, "");
  try {
    const parsed: unknown = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    // Tool output above 6,000 chars is truncated, breaking JSON; `sandbox_exec` emits `exitCode` near the start.
    const exitMatch = /["']exitCode["']\s*:\s*(-?\d+|null)/.exec(cleaned);
    if (!exitMatch) return null;
    const raw = exitMatch[1]!;
    return { exitCode: raw === "null" ? null : Number(raw) };
  }
}

function hasReportedSandboxChanges(parsed: Record<string, unknown> | null): boolean {
  if (!parsed) return false;
  const changes = parsed.changes;
  if (Array.isArray(changes) && changes.length > 0) return true;
  if (changes && typeof changes === "object" && !Array.isArray(changes)) {
    const files = (changes as { files?: unknown }).files;
    if (Array.isArray(files) && files.length > 0) return true;
  }
  for (const key of ["written", "modified", "created"] as const) {
    const val = parsed[key];
    if (Array.isArray(val) && val.length > 0) return true;
  }
  return false;
}

async function lookupAccess(
  auth: JobRunnerDeps["auth"],
  uid: string | null,
  scope: Scope,
): Promise<Pick<CallerAccess, "caps" | "tools">> {
  if ("accessFor" in auth && typeof auth.accessFor === "function") return auth.accessFor(uid, scope);
  return { caps: await (auth as Pick<AuthService, "capabilitiesFor">).capabilitiesFor(uid, scope), tools: {} };
}

const MAX_SEEN_IDS = 500;
const ACTIVE_CHAT_MIN_HISTORY = 10;
const ACTIVE_CHAT_CONTEXT = 30;

const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
const strArray = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function hashText(text: string): string {
  return new Bun.CryptoHasher("sha1").update(text).digest("hex").slice(0, 16);
}

/** Removes anchors whose target is not one of `allowed` (keeps their text). */
export function restrictLinks(html: string, allowed: ReadonlySet<string>): string {
  return html.replace(/<a\s+href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href: string, text: string) =>
    allowed.has(href.replace(/&amp;/g, "&")) ? m : text,
  );
}

function durationText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.floor(minutes / 60);
  const label = minutes % 60 >= 30 ? `${hours}.5` : String(hours);
  return `${label} ${label === "1" ? "hour" : "hours"}`;
}

/**
 * Executes one run of a scheduled job (§7.8). Every run re-checks that the
 * creator still holds the capabilities the job needs; outputs go through the
 * same HTML gateway as live replies.
 */
export class JobRunner {
  private readonly now: () => number;

  constructor(private readonly deps: JobRunnerDeps) {
    this.now = deps.now ?? Date.now;
  }

  async run(job: ScheduledJob, opts: { signal?: AbortSignal; action?: CurfewAction; initiator?: RunInitiator } = {}): Promise<JobOutcome> {
    // A curfew uses no model, and a playbook may not: those meet the budget only when they ask a model.
    if (job.jobKind !== "mod_curfew" && job.jobKind !== "playbook") {
      const callerId = this.deps.owners.isOwner(job.channelInstanceId, job.createdBy) || job.createdBy !== ADMIN_ACTOR ? job.createdBy : null;
      if (this.deps.budget?.admit({ scope: scopeFromKey(job.scopeKey), callerId, isOwner: false })) return { status: "skipped", detail: BUDGET_SKIP_DETAIL };
    }
    try {
      return await this.dispatch(job, opts);
    } catch (err) {
      if (err instanceof BudgetExhaustedError) return { status: "skipped", detail: BUDGET_SKIP_DETAIL };
      throw err;
    }
  }

  private dispatch(job: ScheduledJob, opts: { signal?: AbortSignal; action?: CurfewAction; initiator?: RunInitiator }): Promise<JobOutcome> {
    switch (job.jobKind) {
      case "digest":
        return this.runDigest(job, opts.signal);
      case "web_push":
        return this.runWebPush(job, opts.signal);
      case "mod_curfew":
        return this.runCurfew(job, opts.action ?? "reconcile", opts.signal);
      case "active_chat":
        return this.runActiveChat(job, opts.signal);
      case "agent":
        return this.runAgent(job, opts.signal, opts.initiator ?? "schedule");
      case "playbook":
        return this.runPlaybook(job, opts.signal);
      default:
        throw new JobPermanentError(msg("jobs.error.unknownKind", { kind: String(job.jobKind) }));
    }
  }

  // ---- permissions ----------------------------------------------------------

  private createdByOwner(job: ScheduledJob): boolean {
    return this.deps.owners.isOwner(job.channelInstanceId, job.createdBy);
  }

  private async creatorAccess(job: ScheduledJob): Promise<Pick<CallerAccess, "caps" | "tools">> {
    return lookupAccess(this.deps.auth, job.createdBy, scopeFromKey(job.scopeKey));
  }

  private async requireAccess(job: ScheduledJob, needed: Capability[]): Promise<Pick<CallerAccess, "caps" | "tools">> {
    const access = await this.creatorAccess(job);
    const missing = needed.filter((c) => !access.caps.has(c));
    if (missing.length) throw new JobPermanentError(msg("jobs.error.creatorLostCaps", { caps: listMsg("jobs.list.comma", missing) }));
    return access;
  }

  // ---- digest ---------------------------------------------------------------

  private jobCaller(job: ScheduledJob) {
    return callerKeyOf(job.channelInstanceId, job.createdBy === ADMIN_ACTOR ? null : job.createdBy);
  }

  private async runDigest(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    await this.requireAccess(job, ["task"]);
    const source = str(job.params.sourceScopeKey, job.scopeKey);
    const hours = num(job.params.hours, 24);
    const r = await this.deps.digest.generate({
      sourceScopeKey: source,
      callerKey: this.jobCaller(job),
      budgetScopeKey: job.scopeKey,
      hours,
      sessionKey: job.id,
      instruction: job.instructionPrompt || undefined,
      // The header is read where the digest is posted.
      locale: chatLocale(this.deps.repos.settings, job.scopeKey),
      now: this.now(),
      signal,
    });
    if (!r.html) return { status: "skipped", detail: r.reason ?? "nothing to summarize" };
    signal?.throwIfAborted();
    await this.deps.port.sendHtml(job.scopeKey, r.html);
    return { status: "done", detail: `digest sent (${r.messageCount} messages)` };
  }

  // ---- web push -------------------------------------------------------------

  private async runWebPush(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    await this.requireAccess(job, ["task"]);
    const urls = strArray(job.params.urls);
    if (!urls.length) throw new JobPermanentError(msg("jobs.error.noUrls"));
    const maxItems = Math.min(10, Math.max(1, num(job.params.maxItems, 5)));
    const firstRun = !Array.isArray(job.state.seen);
    const seen = new Set(strArray(job.state.seen));

    const fresh: FeedItem[] = [];
    /** Everything the links list now, new or not. */
    const current: string[] = [];
    const errors: Array<{ url: string; error: Param }> = [];
    for (const url of urls) {
      try {
        const r = await this.deps.web.fetchClean(url, "auto", signal, { byOwner: this.createdByOwner(job) });
        const items: FeedItem[] =
          r.kind === "feed"
            ? r.items
            : [
                {
                  id: `${r.url}#${hashText(`${r.title}\n${r.text.slice(0, 4000)}`)}`,
                  title: r.title,
                  link: r.url,
                  summary: clip(r.description || r.text, 1500),
                },
              ];
        for (const item of items) {
          // A feed's own id (an RSS guid such as "1") is unique only within that feed: two links of one job may both
          // have an item "1" (BUG-18). Such an id is remembered under its link; an address is unique as it is. A
          // bare id remembered before this change still counts as seen, so nothing is pushed again after an upgrade.
          const key = feedItemKey(url, item.id);
          current.push(key);
          if (!seen.has(key) && !seen.has(item.id) && !fresh.some((f) => f.id === key)) fresh.push({ ...item, id: key });
        }
      } catch (err) {
        errors.push({ url, error: errorParam(err) });
      }
    }
    if (errors.length === urls.length) {
      const each = errors.map(({ url, error }) => msg("jobs.webPush.linkError", { url, error }));
      throw new LocalizedError(msg("jobs.webPush.allFailed", { errors: listMsg("jobs.list.semicolon", each) }));
    }
    // What a link still lists stays remembered ahead of what it no longer lists: a busy feed must not push a quiet
    // one's entries out of the memory, or they would be pushed again as new.
    const nextSeen = [...new Set([...fresh.map((f) => f.id), ...current, ...seen])].slice(0, MAX_SEEN_IDS);
    const saveSeen = () => {
      const live = this.deps.repos.jobs.get(job.id);
      if (!live || live.scopeKey !== job.scopeKey || !isDeepStrictEqual(live.params, job.params)) return;
      this.deps.repos.jobs.saveState(job.id, { ...live.state, seen: nextSeen });
    };
    if (!fresh.length) {
      // Nothing new, but the order is kept current for the round in which a link cannot be read.
      if (!firstRun && nextSeen.some((id, i) => id !== strArray(job.state.seen)[i])) saveSeen();
      return { status: "skipped", detail: "no new items" };
    }

    // Feeds list newest first; a flood (or the first run) only pushes the newest few, the rest are marked seen.
    const batch = fresh.slice(0, maxItems);
    const html = await this.composePush(job, batch, signal);
    signal?.throwIfAborted();
    if (html === null) {
      saveSeen();
      return { status: "skipped", detail: "the model found nothing worth pushing" };
    }
    await this.deps.port.sendHtml(job.scopeKey, html);
    saveSeen();
    const failedLinks = errors.map(({ url, error }) => `${url}: ${paramText("en", error)}`);
    return {
      status: "done",
      detail: `pushed ${batch.length} item(s)${firstRun ? " (the first run only pushes the newest few)" : ""}${failedLinks.length ? `; some links failed: ${failedLinks.join("; ")}` : ""}`,
    };
  }

  private async composePush(job: ScheduledJob, items: FeedItem[], signal?: AbortSignal): Promise<string | null> {
    const material = items
      .map((it, i) => `[${i + 1}] Title: ${it.title || "(untitled)"}\nLink: ${it.link || "(none)"}${it.published ? `\nPublished: ${it.published}` : ""}\nContent: ${clip(it.summary, 800)}`)
      .join("\n\n");
    const res = await this.deps.llm.generate({
      slot: "planner",
      purpose: "job",
      callerKey: this.jobCaller(job),
      scopeKey: job.scopeKey,
      sessionKey: job.id,
      messages: [
        { role: "system", content: `${webPushPrompt(job.instructionPrompt)}\n\n${FORMAT_RULES}` },
        { role: "user", content: `${items.length} new item${items.length === 1 ? "" : "s"}:\n\n${material}` },
      ],
      abortSignal: signal,
    });
    const text = res.text.trim();
    if (!text || isSkipMarker(text)) return null;
    // Compile Markdown first: `[label](url)` only becomes an anchor here, and the allowlist must see it.
    return restrictLinks(sanitizeHtml(text), new Set(items.map((i) => i.link).filter(Boolean)));
  }

  // ---- curfew ---------------------------------------------------------------

  /** The curfews of one group change its lock one at a time: the lock record below is read and written as one step. */
  private readonly curfewTurns = new Map<string, Promise<void>>();

  private runCurfew(job: ScheduledJob, action: CurfewAction, signal?: AbortSignal): Promise<JobOutcome> {
    const key = job.scopeKey;
    const run = (this.curfewTurns.get(key) ?? Promise.resolve()).then(() => this.curfewStep(job, action, signal));
    const turn = run.then(() => undefined, () => undefined);
    this.curfewTurns.set(key, turn);
    void turn.then(() => {
      if (this.curfewTurns.get(key) === turn) this.curfewTurns.delete(key);
    });
    return run;
  }

  /**
   * One group has one lock record: `state.locked` and `state.saved` (what the channel needs to put the group's
   * permissions back) of the curfew that holds it. A second curfew of the same group never locks a locked group,
   * whose snapshot would be the locked state itself: it takes the record over, so that whichever curfew lifts the
   * lock restores what the group had before the first one. For the same reason a curfew that ends while another
   * enabled curfew of the group is inside its own window hands the record to that one instead of unlocking.
   */
  private async curfewStep(asLoaded: ScheduledJob, action: CurfewAction, signal?: AbortSignal): Promise<JobOutcome> {
    // Read now, inside the group's turn: the job was loaded before it waited for another curfew of this group, and
    // may have been deleted, paused, moved or have lost its record since. The caller may only narrow `enabled`.
    const stored = this.deps.repos.jobs.get(asLoaded.id);
    if (!stored || stored.scopeKey !== asLoaded.scopeKey) return { status: "skipped", detail: "curfew removed or moved" };
    const job: ScheduledJob = { ...stored, enabled: stored.enabled && asLoaded.enabled };
    const state = job.state;
    const start = str(job.params.start);
    const end = str(job.params.end);
    const inside = inDailyWindow(this.now(), start, end, this.deps.timeZone);
    let effective: "lock" | "unlock" = action === "reconcile" ? (inside ? "lock" : "unlock") : action;
    // Unlocking is always allowed (a paused or orphaned curfew must never leave a group muted).
    if (effective === "lock") {
      if (!job.enabled) effective = "unlock";
      else await this.requireAccess(job, ["task", "mod"]);
    }
    const locked = state.locked === true;
    const scopeKey = job.scopeKey;
    const notice = job.params.notice !== false;
    let target: ReturnType<ActionPort["moderation"]>;
    try {
      target = this.deps.port.moderation(scopeKey);
    } catch (err) {
      if (err instanceof ChannelUnsupportedError) throw new JobPermanentError(msg("jobs.error.curfewNoModeration"));
      throw err;
    }
    const { chatId, moderation } = target;
    if (!moderation.lockChat || !moderation.unlockChat) throw new JobPermanentError(msg("jobs.error.curfewNoLock"));

    if (effective === "lock") {
      if (locked) return { status: "skipped", detail: "already locked" };
      signal?.throwIfAborted();
      const { jobs } = this.deps.repos;
      const holder = jobs.list(scopeKey).find((other) => other.id !== job.id && other.jobKind === "mod_curfew" && other.state.locked === true);
      if (holder) {
        const { saved: held, ...rest } = holder.state;
        this.deps.repos.db.transaction(() => {
          jobs.saveState(job.id, { ...state, locked: true, saved: held ?? null, lockedAt: holder.state.lockedAt ?? this.now() });
          jobs.saveState(holder.id, { ...rest, locked: false, unlockedAt: this.now() });
        })();
        return { status: "done", detail: "curfew taken over" };
      }
      // The channel returns whatever it needs to restore the chat afterwards.
      const saved = await moderation.lockChat(chatId, "all");
      jobs.saveState(job.id, { ...state, locked: true, saved: saved ?? null, lockedAt: this.now() });
      const live = jobs.get(job.id);
      if (live && (!live.enabled || (inside && !inDailyWindow(this.now(), start, end, this.deps.timeZone)))) {
        // Still inside this group's serialized turn. Re-entering the queue would wait on ourselves.
        return this.curfewStep(live, "unlock");
      }
      if (notice && !signal?.aborted) {
        const text = str(job.params.lockMessage) || t(chatLocale(this.deps.repos.settings, scopeKey), "jobs.curfew.lockNotice", { end });
        await this.deps.port.sendHtml(scopeKey, escapeHtml(text), { silent: true });
      }
      return { status: "done", detail: "curfew started" };
    }

    if (!locked) return { status: "skipped", detail: "not locked" };
    signal?.throwIfAborted();
    const heir = await this.curfewHeir(job);
    if (heir) {
      const { saved: held, ...rest } = state;
      this.deps.repos.db.transaction(() => {
        this.deps.repos.jobs.saveState(heir.id, { ...heir.state, locked: true, saved: held ?? null, lockedAt: state.lockedAt ?? this.now() });
        this.deps.repos.jobs.saveState(job.id, { ...rest, locked: false, unlockedAt: this.now() });
      })();
      return { status: "done", detail: "curfew handed over" };
    }
    await moderation.unlockChat(chatId, state.saved ?? null);
    this.deps.repos.jobs.saveState(job.id, { ...state, locked: false, saved: undefined, unlockedAt: this.now() });
    if (notice && !signal?.aborted) {
      const text = str(job.params.unlockMessage) || t(chatLocale(this.deps.repos.settings, scopeKey), "jobs.curfew.unlockNotice");
      await this.deps.port.sendHtml(scopeKey, escapeHtml(text), { silent: true });
    }
    return { status: "done", detail: "curfew lifted" };
  }

  /**
   * Another enabled curfew of the same group that is inside its own window now and whose creator may still lock
   * the group: it keeps the group locked when this one ends.
   */
  private async curfewHeir(job: ScheduledJob): Promise<ScheduledJob | null> {
    const { jobs } = this.deps.repos;
    const fits = (other: ScheduledJob | null): other is ScheduledJob =>
      other !== null && other.id !== job.id && other.jobKind === "mod_curfew" && other.enabled && other.scopeKey === job.scopeKey &&
      other.state.locked !== true && inDailyWindow(this.now(), str(other.params.start), str(other.params.end), this.deps.timeZone);
    for (const other of jobs.list(job.scopeKey)) {
      if (!fits(other)) continue;
      try {
        await this.requireAccess(other, ["task", "mod"]);
      } catch {
        continue;
      }
      // Read again after the check: it may have been paused, moved or given other times meanwhile.
      const fresh = jobs.get(other.id);
      if (fits(fresh)) return fresh;
    }
    return null;
  }

  // ---- proactive topic ------------------------------------------------------

  private async runActiveChat(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    await this.requireAccess(job, ["task"]);
    const { repos, timeZone } = this.deps;
    const scopeKey = job.scopeKey;
    const now = this.now();
    const cfg = repos.settings.getChat(scopeKey);
    if (!cfg || cfg.lastMessageAt === 0) return { status: "skipped", detail: "no chat history yet" };
    const idleMs = now - cfg.lastMessageAt;
    const threshold = num(job.params.idleMinutes, 180) * 60_000;
    if (idleMs < threshold) return { status: "skipped", detail: "the group is not quiet yet" };
    if (inQuietHours(cfg.quietHours, now, timeZone)) return { status: "skipped", detail: "quiet hours" };
    const me = this.deps.port.identity(job.channelInstanceId);
    if (!me) return { status: "skipped", detail: "the channel is not connected" };
    const recent = repos.messages.recent(scopeKey, ACTIVE_CHAT_CONTEXT);
    if (recent.at(-1)?.senderId === me.id) return { status: "skipped", detail: "the last message is the bot's own; waiting for members to speak first" };
    if (repos.messages.countByScope(scopeKey) < ACTIVE_CHAT_MIN_HISTORY) return { status: "skipped", detail: "too little chat history" };

    const persona = personaFor(repos.settings, scopeKey);
    const recentText = recent.map((m) => m.content).join("\n").slice(-600);
    const memories = repos.memories.related(scopeKey, recentText, 8).map((m) => `#${m.id} ${m.fact}`);
    const env = [
      "## Runtime environment",
      `- Now: ${formatLocal(now, timeZone, true, "en")} (${timeZone})`,
      `- Location: group "${cfg.title}" (chat_id: ${cfg.chatId})`,
      `- You: ${me.name}${me.username ? ` (@${me.username})` : ""}`,
      GROUNDING_RULE,
    ].join("\n");
    const messages: LlmMessage[] = [
      { role: "system", content: `${persona}\n\n${FORMAT_RULES}` },
      {
        role: "system",
        content: [
          env,
          activeChatRules(durationText(idleMs), job.instructionPrompt),
          SECURITY_RULES,
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
      { role: "system", content: ["## Long-term memory of this conversation", ...(memories.length ? memories : ["(none yet)"])].join("\n") },
      {
        role: "user",
        content: `${recent.map((m) => formatHistoryLine(m)).join("\n") || "(no recent chat history)"}\n\n[System notice: the group has been quiet for ${durationText(idleMs)}. Bring up a new topic naturally now.]`,
      },
    ];
    const res = await this.deps.llm.generate({ slot: "chat", purpose: "job", scopeKey, callerKey: this.jobCaller(job), sessionKey: cfg.sessionUuid, messages, abortSignal: signal });
    signal?.throwIfAborted();
    return this.deliver(scopeKey, res.text, "new topic posted");
  }

  // ---- agent ----------------------------------------------------------------

  /**
   * Where an agent job's result goes, checked again before every run (DU-108): the conversation it runs in, or the
   * one an owner named, on the same channel instance, which the bot still knows and may post to. A creator who is no
   * longer an owner, or a target that is gone, stops the job; a bot that was removed or lost its rights fails the run.
   */
  private async deliveryOf(job: ScheduledJob): Promise<{ scopeKey: string; cfg: ChatConfig | null; elsewhere: boolean }> {
    const key = job.jobKind === "agent" && job.deliveryScopeKey ? job.deliveryScopeKey : job.scopeKey;
    const cfg = this.deps.repos.settings.getChat(key);
    if (key === job.scopeKey) return { scopeKey: key, cfg, elsewhere: false };
    if (instanceIdOfScope(key) !== job.channelInstanceId) throw new JobPermanentError(msg("jobs.error.deliveryOtherInstance"));
    if (!this.createdByOwner(job)) throw new JobPermanentError(msg("jobs.error.deliveryOwnerOnly"));
    if (!cfg) throw new JobPermanentError(msg("jobs.error.deliveryUnknown", { scopeKey: key }));
    const unavailable = (reason: Param) => new JobRunFailure("delivery_unavailable", msg("jobs.fail.deliveryUnavailable", { chat: cfg.title || key, reason }), {
      executionScopeKey: job.scopeKey, deliveryScopeKey: key, delivery: "not_sent",
    });
    if (!this.deps.port.identity(job.channelInstanceId)) throw unavailable(msg("jobs.fail.delivery.disconnected"));
    if (cfg.chatType !== "private") {
      // Asked of the platform once per run; an answer that cannot be had leaves the send to tell.
      const probe = { services: { port: this.deps.port }, log: this.deps.log } as unknown as ToolContext;
      const member = await botMembership(probe, { instanceId: cfg.instanceId, chatId: cfg.chatId });
      if (member && !member.inChat) throw unavailable(msg("jobs.fail.delivery.notMember"));
      if (member && cfg.chatType === "channel" && !member.canPost) throw unavailable(msg("jobs.fail.delivery.cannotPost"));
    }
    return { scopeKey: key, cfg, elsewhere: true };
  }

  private async runAgent(job: ScheduledJob, signal: AbortSignal | undefined, initiator: RunInitiator): Promise<JobOutcome> {
    const { repos, timeZone } = this.deps;
    const isOwner = this.createdByOwner(job);
    const access = isOwner ? await this.creatorAccess(job) : await this.requireAccess(job, ["task"]);
    const caps = access.caps;
    const callerTools = Object.keys(access.tools).length ? access.tools : undefined;
    const scope = scopeFromKey(job.scopeKey);
    const cfg = repos.settings.getChat(job.scopeKey);
    // Where it runs, checked again like where it posts (DU-108): a conversation the bot still knows, and a private
    // chat only when it is the creator's own (its memory and workspace are that person's).
    if (!cfg) throw new JobPermanentError(msg("jobs.error.executionUnknown", { scopeKey: job.scopeKey }));
    if (scope.type === "dm" && scope.chatId !== job.createdBy && !(job.createdBy === ADMIN_ACTOR && this.deps.owners.isOwner(scope.instanceId, scope.chatId))) {
      throw new JobPermanentError(msg("jobs.error.runInOthersDm"));
    }
    const delivery = await this.deliveryOf(job);
    const describe = (chat: ChatConfig | null, key: string) =>
      chat ? (chat.chatType === "private" ? "the private chat" : `${chat.chatType === "channel" ? "the channel" : "the group"} "${chat.title}"`) : `conversation ${key}`;
    const runsIn = describe(cfg, job.scopeKey);
    const postsTo = delivery.elsewhere ? `${describe(delivery.cfg, delivery.scopeKey)} (scope: ${delivery.scopeKey})` : runsIn;
    const now = this.now();
    // The voice is the one of the conversation that reads the result.
    const persona = personaFor(repos.settings, delivery.scopeKey);
    const creator = cfg ? repos.acl.getUser(cfg.platform, job.createdBy) : null;
    // Every send the run's own tools make is noted, so that a result one of them already posted is not posted twice.
    const posts: RunPosts = { sure: new Set(), maybe: new Set(), texts: new Set() };
    const uncertainPost = new AbortController();
    const ctx: ToolContext = {
      caller: {
        id: job.createdBy,
        displayName: creator?.displayName ?? "job creator",
        caps,
        ...(callerTools ? { tools: callerTools } : {}),
        isOwner,
      },
      scope,
      chatTitle: cfg?.title ?? "",
      isOwnerDm: false,
      services: { ...this.deps.services, port: notingSends(this.deps.services.port, posts) },
      log: this.deps.log.child({ jobId: job.id }),
      job: {
        id: job.id, title: job.title, ...(delivery.elsewhere ? { deliveryScopeKey: delivery.scopeKey } : {}),
        notePost(scopeKey, kind, certainty) {
          if (certainty === "uncertain") {
            posts.maybe.add(scopeKey);
            // Stop before the next tool, even if the model requested another send in this batch.
            if (scopeKey === delivery.scopeKey) uncertainPost.abort();
          } else {
            posts.sure.add(scopeKey);
            if (kind === "text") posts.texts.add(scopeKey);
          }
        },
      },
    };
    const allow = new Set(job.allowedTools);
    // `job_finish` belongs to this run alone: its signal is recorded here and weighed below, never by the executor.
    const completion = new RunCompletion();
    const tools = withJobFinish(this.deps.executor.runner(ctx, allow), completion);
    const privacy = this.deps.services.privacy;
    // Session transcript: every run of an agent job is one turn of the lane `job:<id>`.
    const transcript = new TurnTranscript(
      { repo: repos.sessionEvents, scrub: (value) => privacy.forModel(redact(value), false), log: this.deps.log },
      { scopeKey: job.scopeKey, laneKey: `job:${job.id}`, callerId: job.createdBy },
    );
    const availability = this.deps.executor.explain?.(ctx, allow) ?? { offered: [...allow], deferred: [], excluded: {}, missing: [] };
    const audit = new ToolAuditRecorder({
      turnId: transcript.turnId, laneKey: `job:${job.id}`, runKind: "job", jobId: job.id,
      initiator,
      identity: { callerId: job.createdBy === ADMIN_ACTOR ? null : job.createdBy, role: isOwner ? "owner" : caps.has("mod") ? "moderator" : "member" },
      executionScope: job.scopeKey, deliveryScope: delivery.scopeKey, slot: "agent", jobTools: allow.size, availability,
    }, this.now());
    const facts: TaskRunDetail = { executionScopeKey: job.scopeKey, deliveryScopeKey: delivery.scopeKey };
    const fail = (code: RunFailureCode, reason: Msg, more: TaskRunDetail = {}, modelReason: string | null = null, cause?: unknown) => {
      const failure = new JobRunFailure(code, reason, { ...facts, ...more }, modelReason, transcript.turnId, cause === undefined ? undefined : { cause });
      audit.verdict({ status: failure.uncertain ? "uncertain" : "failed", outcome: code, basis: verdictBasis(failure.facts) });
      audit.save(repos.toolAudits, this.deps.log);
      return failure;
    };

    const skills = checkRunSkills(ctx.services, scope.key, job.params.skills);
    if (skills.error) throw fail("missing_dependency", skills.error);
    if (skills.ids.length && !availability.offered.includes("skill_read")) {
      throw fail("missing_dependency", msg("jobs.fail.missingDependency", { tools: "skill_read" }));
    }

    // DU-109: a declared tool that is not there now fails the run before any model is asked.
    const gaps = job.requires.map((req) => ({ req, gap: dependencyGap(req.tool, availability) })).filter((item) => item.gap !== null);
    if (gaps.length) {
      const items = gaps.map(({ req, gap }) => msg(`jobs.fail.dep.${gap!}`, { tool: requirementLabel(req) }));
      throw fail("missing_dependency", msg("jobs.fail.missingDependency", { tools: listMsg("jobs.list.semicolon", items) }), {
        requirements: job.requires.map((req) => ({ tool: req.tool, met: false, attempted: false })),
      });
    }

    const snapshot = this.deps.snapshot?.(ctx);
    const lessons = this.deps.lessons?.(ctx, `${job.title} ${job.instructionPrompt}`);
    const env = [
      "## Runtime environment",
      `- Now: ${formatLocal(now, timeZone, true, "en")} (${timeZone})`,
      `- You run in: ${runsIn} (scope: ${scope.key})`,
      `- Your output is sent to: ${postsTo}`,
      GROUNDING_RULE,
    ].join("\n");
    const rules = agentJobRules({ title: job.title, runsIn, postsTo, elsewhere: delivery.elsewhere, requires: job.requires.map(requirementLabel) });
    const messages: LlmMessage[] = [
      { role: "system", content: `${persona}\n\n${FORMAT_RULES}` },
      { role: "system", content: [env, rules, SECURITY_RULES, snapshot, lessons, skills.ids.length && skillInstruction(skills.ids)].filter(Boolean).join("\n\n") },
      { role: "user", content: `Job instruction: ${job.instructionPrompt}` },
    ];
    transcript.user(job.instructionPrompt);
    // The run's own record, for the outcome and for what it may teach: tool names and skills, never what the tools returned.
    const toolRuns: Array<{ name: string; isError: boolean }> = [];
    const calls: Array<{ name: string; argumentsJson: string; ok: boolean }> = [];
    const sideEffects = new Set<string>();
    let sandboxHadNonZeroExit = false;
    const skillsRead = new Set<string>();
    const startedAt = this.now();
    const ended = (status: AutonomousRun["status"], summary: string) => {
      try {
        const creatorId = job.createdBy === ADMIN_ACTOR ? null : job.createdBy;
        this.deps.autonomous?.({
          runKind: "job", turnId: transcript.turnId, scopeKey: job.scopeKey, laneKey: `job:${job.id}`,
          creatorUserId: creatorId, creatorOrigin: personOriginOf({ isOwner, caps, scope, userId: creatorId }),
          trigger: "creator", title: job.title, objective: job.instructionPrompt, status, summary, toolRuns,
          skillIds: [...skillsRead], startedAt, endedAt: this.now(),
        });
      } catch (err) {
        this.deps.log.debug("recording the job run for learning failed", { jobId: job.id, err });
      }
    };
    // Where the result stands after the run's own tools: posted there, perhaps posted there, or not.
    const byToolsOf = (): TaskRunDetail["delivery"] =>
      posts.sure.has(delivery.scopeKey) ? "by_tool" : posts.maybe.has(delivery.scopeKey) ? "uncertain" : "none";
    let result: Awaited<ReturnType<typeof runAgentLoop>>;
    try {
      result = await runAgentLoop(this.deps.llm, {
        slot: "agent",
        purpose: "job",
        scopeKey: job.scopeKey,
        callerKey: this.jobCaller(job),
        sessionKey: job.id,
        messages,
        tools,
        signal: signal ? AbortSignal.any([signal, uncertainPost.signal]) : uncertainPost.signal,
        request: job.instructionPrompt,
        maxIterations: this.deps.maxIterations?.(),
        onRequest: (info) => audit.request(info),
        onCorrection: (correction) => audit.correction(correction),
        onToolRun: (call, outcome, ms) => {
          transcript.tool(call, outcome);
          audit.call(call, outcome, ms);
          // The run's own end signal is not work: it never meets a requirement, counts as a call or changes anything.
          if (outcome.refused || isJobFinishCall(call)) return;
          toolRuns.push({ name: call.name, isError: outcome.isError });
          calls.push({ name: call.name, argumentsJson: call.argumentsJson, ok: !outcome.isError });
          if (call.name === "sandbox_exec") {
            if (!outcome.isError) {
              const parsed = parseSandboxExecResult(outcome.content);
              const exitCode = typeof parsed?.exitCode === "number" ? parsed.exitCode : null;
              if (exitCode !== null && exitCode !== 0) {
                sandboxHadNonZeroExit = true;
              } else if (hasReportedSandboxChanges(parsed)) {
                sideEffects.add(call.name);
              }
            }
          } else if (!outcome.isError && !tools.readOnly?.(call.name)) {
            sideEffects.add(call.name);
          }
          if (call.name === "skill_read" && !outcome.isError) {
            const id = skillIdOfCall(call.argumentsJson);
            if (id) skillsRead.add(id);
          }
        },
        log: this.deps.log,
      });
      uncertainPost.signal.throwIfAborted();
      signal?.throwIfAborted();
    } catch (err) {
      // A used-up budget is not a run that failed.
      if (err instanceof BudgetExhaustedError) throw err;
      ended(signal?.aborted ? "timeout" : "failed", "");
      if (sandboxHadNonZeroExit) sideEffects.delete("sandbox_exec");
      const more: TaskRunDetail = { toolCalls: calls.length, ...(sideEffects.size ? { sideEffects: [...sideEffects] } : {}), delivery: byToolsOf() };
      if (uncertainPost.signal.aborted) throw fail("delivery_uncertain", msg("jobs.fail.toolPostUncertain"), { ...more, delivery: "uncertain" });
      if (signal?.aborted) throw fail("timeout", msg("jobs.fail.timeout"), more, null, err);
      throw fail("model_error", msg("jobs.fail.modelError", { error: errorParam(err) }), more, null, err);
    }
    transcript.assistant(result.text);
    const text = result.text.trim();
    // DU-110: the run is judged on what it did. A model's word that it failed is enough; its word that it did well never is.
    const requirements = checkRequirements(job.requires, calls);
    if (!sandboxHadNonZeroExit && requirements.some((req) => req.tool === "sandbox_exec" && req.met)) {
      sideEffects.add("sandbox_exec");
    }
    if (sandboxHadNonZeroExit) sideEffects.delete("sandbox_exec");
    // What the run declared with `job_finish`, if it did: a fail always stands, a skip or a done is weighed like the
    // markers below and never passes over a declared requirement (DU-109) or a send that may have arrived (DU-110).
    const finish = completion.result;
    const runFacts: TaskRunDetail = {
      llmCalls: result.llmCalls, toolCalls: calls.length, toolErrors: calls.filter((call) => !call.ok).length,
      ...(sideEffects.size ? { sideEffects: [...sideEffects] } : {}),
      ...(finish ? { finish: finish.status } : {}),
    };
    const reqFacts = requirements.length ? { requirements: requirements.map(({ tool, met, attempted }) => ({ tool, met, attempted })) } : {};
    const byTools = byToolsOf();
    const unmet = requirements.filter((req) => !req.met);
    // A model that could not take tools is the reason only when something the job needs was not done.
    if (result.toolsDropped && unmet.length) {
      ended("failed", "");
      throw fail("model_unsuitable", msg("jobs.fail.modelUnsuitable", { model: modelOf(audit) }), { ...runFacts, ...reqFacts, delivery: byTools });
    }
    const failReason = finish?.status === "fail" ? finish.reason ?? "" : parseFailMarker(text);
    if (failReason !== null) {
      ended("failed", "");
      const reason = clip(redact(failReason), 300);
      // The model's own words stay out of the stored error and the owners' pause notice: the console and the creator's private notice show them.
      throw fail("model_reported_failure", msg("jobs.fail.modelReportedPlain"),
        { ...runFacts, ...reqFacts, delivery: byTools, ...(reason ? { modelSaid: reason } : {}) }, reason || null);
    }
    if (unmet.length) {
      ended("failed", "");
      const labels = listMsg("jobs.list.comma", unmet.map((req) => requirementLabel(req)));
      const tried = unmet.every((req) => req.attempted);
      throw fail(tried ? "required_step_failed" : "required_step_missing", msg(tried ? "jobs.fail.requiredStepFailed" : "jobs.fail.requiredStepMissing", { tools: labels }),
        { ...runFacts, ...reqFacts, delivery: byTools });
    }
    // An explicit done without a final reply posts its summary; a skip posts nothing, whatever the reply says.
    const reply = finish?.status === "done" && !text ? finish.summary ?? "" : text;
    const declared = finish ? ` (job_finish: ${finish.status})` : "";
    const done = (status: JobOutcome["status"], outcome: RunDoneCode, detail: string, deliveryState: TaskRunDetail["delivery"]): JobOutcome => {
      const all = { ...facts, ...runFacts, ...reqFacts, delivery: deliveryState };
      audit.verdict({ status: status === "done" ? "success" : "skipped", outcome, basis: verdictBasis(all) });
      audit.save(repos.toolAudits, this.deps.log);
      ended("ok", status === "done" ? reply : "");
      return { status, detail, outcome, turnId: transcript.turnId, facts: all };
    };
    // A tool's unconfirmed send may have arrived. Do not send the result again.
    if (byTools === "uncertain") {
      ended("failed", "");
      throw fail("delivery_uncertain", msg("jobs.fail.toolPostUncertain"), { ...runFacts, ...reqFacts, delivery: "uncertain" });
    }
    if (finish?.status === "skip" || !reply || isSkipMarker(reply)) {
      // `[SKIP]` after the run's own tools posted or changed something: the work was done, nothing more is sent.
      if (posts.sure.size || sideEffects.size) return done("done", "done_by_tools", `done by its tools (${calls.length} tool calls); nothing more to send${declared}`, byTools);
      return done("skipped", "skipped", finish ? `the run declared it had nothing to send${declared}` : text ? "the model decided nothing needed sending" : "the model produced no output", "none");
    }
    // A message one of the run's tools already posted where the result goes is the result: the reply is not posted a
    // second time. A picture, a file or a poll a tool posted there does not stand for it: then the reply is sent.
    if (posts.texts.has(delivery.scopeKey)) {
      return done("done", "done_by_tools", `already posted by its tools (${calls.length} tool calls)${declared}`, "by_tool");
    }
    try {
      await this.deps.port.sendHtml(delivery.scopeKey, reply);
    } catch (err) {
      // What nobody received is not a success, and what may have arrived is not sent again.
      ended("failed", "");
      const state = classifySendFailure(err);
      throw fail(state === "uncertain" ? "delivery_uncertain" : "delivery_failed",
        msg(state === "uncertain" ? "jobs.fail.deliveryUncertain" : "jobs.fail.deliveryFailed", { error: errorParam(err) }),
        { ...runFacts, ...reqFacts, delivery: state }, null, err);
    }
    return done("done", "done", `sent (${calls.length} tool calls)${declared}`, "sent");
  }

  // ---- playbook ---------------------------------------------------------------

  private async runPlaybook(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    const runner = this.deps.playbooks;
    if (this.deps.playbookRegistry && !this.deps.playbookRegistry.get(job.playbookId ?? "")) throw new TemplateUnavailableError();
    if (!runner) throw new JobPermanentError(msg("jobs.error.noPlaybookEngine"));
    const isOwner = this.createdByOwner(job);
    if (!isOwner) {
      await this.requireAccess(job, ["task"]);
      // Only the owner may bind vault secrets; a non-owner job that references one never runs.
      const def = job.playbookId ? this.deps.playbookRegistry?.get(job.playbookId) : undefined;
      const bound = (def?.secretParams ?? ["secretName"]).filter((k) => job.params[k] !== undefined);
      if (bound.length) throw new JobPermanentError(msg("jobs.error.ownerOnlySecret"));
    }
    const result = await runner.run(job, signal ? { signal } : {});
    // The run's own reason keeps its words for every reader (stored error, owner notice).
    if (result.status === "failed") throw new LocalizedError(result.reason ?? result.error ?? result.summary);
    if (result.status === "skipped") return { status: "skipped", detail: result.summary };
    return { status: "done", detail: result.summary };
  }

  /** Sends model output unless it is empty or [SKIP]. */
  private async deliver(scopeKey: string, raw: string, doneText: string): Promise<JobOutcome> {
    const body = raw.trim();
    if (!body) return { status: "skipped", detail: "the model produced no output" };
    if (isSkipMarker(body)) return { status: "skipped", detail: "the model decided nothing needed sending" };
    await this.deps.port.sendHtml(scopeKey, body);
    return { status: "done", detail: doneText };
  }
}

/** The key a web push remembers an item by: an absolute address as it is, any other id together with its link. */
function feedItemKey(url: string, id: string): string {
  return /^[a-z][a-z0-9+.-]*:/i.test(id) && URL.canParse(id) ? id : `${url}\n${id}`;
}
