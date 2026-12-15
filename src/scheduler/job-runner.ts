import { formatHistoryLine } from "../agent/conversation";
import { TurnTranscript } from "../agent/transcript";
import { skillIdOfCall, type AutonomousRun } from "../learning/autonomous";
import { personOriginOf } from "../learning/safety";
import { personaFor } from "../llm/persona";
import type { AuthService, OwnerDirectory } from "../auth";
import { type ActionPort, ChannelUnsupportedError } from "../channels/action-port";
import type { Repos } from "../db/repo";
import type { ScheduledJob } from "../db/repo/jobs";
import type { DigestService } from "../features/digest";
import { escapeHtml, sanitizeHtml } from "../format/html";
import { chatLocale, errorParam, LocalizedError, msg, t, type Param } from "../i18n";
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
import { ADMIN_ACTOR, type Capability, scopeFromKey } from "../scope";
import type { ToolExecutor } from "../tools/executor";
import type { ToolContext, ToolServices } from "../tools/types";
import { formatLocal, inQuietHours } from "../util/time";
import type { FeedItem } from "../web/extract";
import type { WebFetcher } from "../web/fetch";
import { inDailyWindow } from "./schedule";

export type CurfewAction = "lock" | "unlock" | "reconcile";

export interface JobOutcome {
  status: "done" | "skipped";
  /** What happened, for the log only (English). */
  detail: string;
}

/** A failure that retrying cannot fix (lost permission, bad target): the job is paused at once. */
export class JobPermanentError extends LocalizedError {
  override name = "JobPermanentError";
}

export interface JobRunnerDeps {
  repos: Repos;
  port: ActionPort;
  llm: LlmClient;
  auth: Pick<AuthService, "capabilitiesFor">;
  executor: Pick<ToolExecutor, "runner">;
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

  async run(job: ScheduledJob, opts: { signal?: AbortSignal; action?: CurfewAction } = {}): Promise<JobOutcome> {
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

  private dispatch(job: ScheduledJob, opts: { signal?: AbortSignal; action?: CurfewAction }): Promise<JobOutcome> {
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
        return this.runAgent(job, opts.signal);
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

  private async creatorCaps(job: ScheduledJob): Promise<Set<Capability>> {
    return this.deps.auth.capabilitiesFor(job.createdBy, scopeFromKey(job.scopeKey));
  }

  private async requireCaps(job: ScheduledJob, needed: Capability[]): Promise<Set<Capability>> {
    const caps = await this.creatorCaps(job);
    const missing = needed.filter((c) => !caps.has(c));
    if (missing.length) throw new JobPermanentError(msg("jobs.error.creatorLostCaps", { caps: listMsg("jobs.list.comma", missing) }));
    return caps;
  }

  // ---- digest ---------------------------------------------------------------

  private jobCaller(job: ScheduledJob) {
    return callerKeyOf(job.channelInstanceId, job.createdBy === ADMIN_ACTOR ? null : job.createdBy);
  }

  private async runDigest(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    await this.requireCaps(job, ["task"]);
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
    await this.requireCaps(job, ["task"]);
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
          current.push(item.id);
          if (!seen.has(item.id) && !fresh.some((f) => f.id === item.id)) fresh.push(item);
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
    if (!fresh.length) {
      // Nothing new, but the order is kept current for the round in which a link cannot be read.
      if (!firstRun && nextSeen.some((id, i) => id !== strArray(job.state.seen)[i])) this.deps.repos.jobs.saveState(job.id, { ...job.state, seen: nextSeen });
      return { status: "skipped", detail: "no new items" };
    }

    // Feeds list newest first; a flood (or the first run) only pushes the newest few, the rest are marked seen.
    const batch = fresh.slice(0, maxItems);
    const html = await this.composePush(job, batch, signal);
    signal?.throwIfAborted();
    if (html === null) {
      this.deps.repos.jobs.saveState(job.id, { ...job.state, seen: nextSeen });
      return { status: "skipped", detail: "the model found nothing worth pushing" };
    }
    await this.deps.port.sendHtml(job.scopeKey, html);
    this.deps.repos.jobs.saveState(job.id, { ...job.state, seen: nextSeen });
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
    let effective: "lock" | "unlock" = action === "reconcile" ? (inDailyWindow(this.now(), start, end, this.deps.timeZone) ? "lock" : "unlock") : action;
    // Unlocking is always allowed (a paused or orphaned curfew must never leave a group muted).
    if (effective === "lock") {
      if (!job.enabled) effective = "unlock";
      else await this.requireCaps(job, ["task", "mod"]);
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
        await this.requireCaps(other, ["task", "mod"]);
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
    await this.requireCaps(job, ["task"]);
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

  private async runAgent(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    const { repos, timeZone } = this.deps;
    const isOwner = this.createdByOwner(job);
    const caps = isOwner ? await this.creatorCaps(job) : await this.requireCaps(job, ["task"]);
    const scope = scopeFromKey(job.scopeKey);
    const cfg = repos.settings.getChat(job.scopeKey);
    const targetText = cfg ? (cfg.chatType === "private" ? "the private chat" : `"${cfg.title}"`) : `conversation ${job.scopeKey}`;
    const now = this.now();
    const persona = personaFor(repos.settings, job.scopeKey);
    const creator = cfg ? repos.acl.getUser(cfg.platform, job.createdBy) : null;
    const ctx: ToolContext = {
      caller: { id: job.createdBy, displayName: creator?.displayName ?? "job creator", caps, isOwner },
      scope,
      chatTitle: cfg?.title ?? "",
      isOwnerDm: false,
      services: this.deps.services,
      log: this.deps.log.child({ jobId: job.id }),
      job: { id: job.id, title: job.title },
    };
    const tools = this.deps.executor.runner(ctx, new Set(job.allowedTools));
    const lessons = this.deps.lessons?.(ctx, `${job.title} ${job.instructionPrompt}`);
    const env = [
      "## Runtime environment",
      `- Now: ${formatLocal(now, timeZone, true, "en")} (${timeZone})`,
      `- Your output is sent to: ${targetText} (scope: ${scope.key})`,
      GROUNDING_RULE,
    ].join("\n");
    const messages: LlmMessage[] = [
      { role: "system", content: `${persona}\n\n${FORMAT_RULES}` },
      {
        role: "system",
        content: [env, agentJobRules(job.title, targetText), SECURITY_RULES, lessons]
          .filter(Boolean)
          .join("\n\n"),
      },
      { role: "user", content: `Job instruction: ${job.instructionPrompt}` },
    ];
    // Session transcript: every run of an agent job is one turn of the lane `job:<id>`.
    const privacy = this.deps.services.privacy;
    const transcript = new TurnTranscript(
      { repo: repos.sessionEvents, scrub: (value) => privacy.forModel(redact(value), false), log: this.deps.log },
      { scopeKey: job.scopeKey, laneKey: `job:${job.id}`, callerId: job.createdBy },
    );
    transcript.user(job.instructionPrompt);
    // The run's own record, for the outcome and for what it may teach: tool names and skills, never what the tools returned.
    const toolRuns: Array<{ name: string; isError: boolean }> = [];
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
        signal,
        maxIterations: this.deps.maxIterations?.(),
        onToolRun: (call, outcome) => {
          transcript.tool(call, outcome);
          toolRuns.push({ name: call.name, isError: outcome.isError });
          if (call.name === "skill_read" && !outcome.isError) {
            const id = skillIdOfCall(call.argumentsJson);
            if (id) skillsRead.add(id);
          }
        },
        log: this.deps.log,
      });
      signal?.throwIfAborted();
    } catch (err) {
      // A used-up budget is not a run that failed.
      if (!(err instanceof BudgetExhaustedError)) ended(signal?.aborted ? "timeout" : "failed", "");
      throw err;
    }
    transcript.assistant(result.text);
    let delivered: JobOutcome;
    try {
      delivered = await this.deliver(job.scopeKey, result.text, `sent (${result.toolRuns.length} tool calls)`);
    } catch (err) {
      // What nobody received is not a success.
      ended(signal?.aborted ? "timeout" : "failed", "");
      throw err;
    }
    ended("ok", result.text);
    return delivered;
  }

  // ---- playbook ---------------------------------------------------------------

  private async runPlaybook(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    const runner = this.deps.playbooks;
    if (this.deps.playbookRegistry && !this.deps.playbookRegistry.get(job.playbookId ?? "")) throw new TemplateUnavailableError();
    if (!runner) throw new JobPermanentError(msg("jobs.error.noPlaybookEngine"));
    const isOwner = this.createdByOwner(job);
    if (!isOwner) {
      await this.requireCaps(job, ["task"]);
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
