import { formatHistoryLine } from "../agent/conversation";
import { TurnTranscript } from "../agent/transcript";
import { personaFor } from "../llm/persona";
import type { AuthService, OwnerDirectory } from "../auth";
import { type ActionPort, ChannelUnsupportedError } from "../channels/action-port";
import type { Repos } from "../db/repo";
import type { ScheduledJob } from "../db/repo/jobs";
import type { DigestService } from "../features/digest";
import { escapeHtml, sanitizeHtml } from "../format/html";
import { runAgentLoop } from "../llm/agent-loop";
import {
  activeChatRules,
  agentJobRules,
  FORMAT_RULES,
  GROUNDING_RULE,
  SECURITY_RULES,
  webPushPrompt,
} from "../llm/prompts";
import type { LlmClient, LlmMessage } from "../llm/types";
import { redact, type Logger } from "../logger";
import { type PlaybookRegistry, TemplateUnavailableError } from "../playbooks/types";
import type { PlaybookRunner } from "../playbooks/runner";
import { type Capability, scopeFromKey } from "../scope";
import type { ToolExecutor } from "../tools/executor";
import type { ToolContext, ToolServices } from "../tools/types";
import { formatLocal, inQuietHours } from "../util/time";
import type { FeedItem } from "../web/extract";
import type { WebFetcher } from "../web/fetch";
import { inDailyWindow } from "./schedule";

export type CurfewAction = "lock" | "unlock" | "reconcile";

export interface JobOutcome {
  status: "done" | "skipped";
  detail: string;
}

/** A failure that retrying cannot fix (lost permission, bad target): the job is paused at once. */
export class JobPermanentError extends Error {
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
   * The lessons an autonomous run carries (LE-3), as a complete prompt section: those of the conversation, of the
   * tools on offer and, when the run has an owner's authority, the global ones. Advice only; it grants nothing.
   */
  lessons?: (ctx: ToolContext, query: string) => string | null;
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
        throw new JobPermanentError(`未知的任务类型：${String(job.jobKind)}`);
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
    if (missing.length) throw new JobPermanentError(`任务创建者在目标会话已不再拥有 ${missing.join("、")} 权限`);
    return caps;
  }

  // ---- digest ---------------------------------------------------------------

  private async runDigest(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    await this.requireCaps(job, ["task"]);
    const source = str(job.params.sourceScopeKey, job.scopeKey);
    const hours = num(job.params.hours, 24);
    const r = await this.deps.digest.generate({
      sourceScopeKey: source,
      hours,
      sessionKey: job.id,
      instruction: job.instructionPrompt || undefined,
      now: this.now(),
      signal,
    });
    if (!r.html) return { status: "skipped", detail: r.reason ?? "没有可汇总的内容" };
    signal?.throwIfAborted();
    await this.deps.port.sendHtml(job.scopeKey, r.html);
    return { status: "done", detail: `已发送摘要（${r.messageCount} 条消息）` };
  }

  // ---- web push -------------------------------------------------------------

  private async runWebPush(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    await this.requireCaps(job, ["task"]);
    const urls = strArray(job.params.urls);
    if (!urls.length) throw new JobPermanentError("任务没有配置抓取链接");
    const maxItems = Math.min(10, Math.max(1, num(job.params.maxItems, 5)));
    const firstRun = !Array.isArray(job.state.seen);
    const seen = new Set(strArray(job.state.seen));

    const fresh: FeedItem[] = [];
    const errors: string[] = [];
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
        for (const item of items) if (!seen.has(item.id) && !fresh.some((f) => f.id === item.id)) fresh.push(item);
      } catch (err) {
        errors.push(`${url}：${(err as Error).message}`);
      }
    }
    if (errors.length === urls.length) throw new Error(`全部链接抓取失败：${errors.join("；")}`);
    if (!fresh.length) return { status: "skipped", detail: "没有新内容" };

    // Feeds list newest first; a flood (or the first run) only pushes the newest few, the rest are marked seen.
    const batch = fresh.slice(0, maxItems);
    const html = await this.composePush(job, batch, signal);
    signal?.throwIfAborted();
    const nextSeen = [...fresh.map((f) => f.id), ...seen].slice(0, MAX_SEEN_IDS);
    if (html === null) {
      this.deps.repos.jobs.saveState(job.id, { ...job.state, seen: nextSeen });
      return { status: "skipped", detail: "模型判断新内容不值得推送" };
    }
    await this.deps.port.sendHtml(job.scopeKey, html);
    this.deps.repos.jobs.saveState(job.id, { ...job.state, seen: nextSeen });
    return { status: "done", detail: `推送了 ${batch.length} 条${firstRun ? "（首次运行只推送最新几条）" : ""}${errors.length ? `；部分链接失败：${errors.join("；")}` : ""}` };
  }

  private async composePush(job: ScheduledJob, items: FeedItem[], signal?: AbortSignal): Promise<string | null> {
    const material = items
      .map((it, i) => `[${i + 1}] Title: ${it.title || "(untitled)"}\nLink: ${it.link || "(none)"}${it.published ? `\nPublished: ${it.published}` : ""}\nContent: ${clip(it.summary, 800)}`)
      .join("\n\n");
    const res = await this.deps.llm.generate({
      slot: "planner",
      purpose: "job",
      scopeKey: job.scopeKey,
      sessionKey: job.id,
      messages: [
        { role: "system", content: `${webPushPrompt(job.instructionPrompt)}\n\n${FORMAT_RULES}` },
        { role: "user", content: `${items.length} new item${items.length === 1 ? "" : "s"}:\n\n${material}` },
      ],
      abortSignal: signal,
    });
    const text = res.text.trim();
    if (!text || text === "[SKIP]") return null;
    // Compile Markdown first: `[label](url)` only becomes an anchor here, and the allowlist must see it.
    return restrictLinks(sanitizeHtml(text), new Set(items.map((i) => i.link).filter(Boolean)));
  }

  // ---- curfew ---------------------------------------------------------------

  private async runCurfew(job: ScheduledJob, action: CurfewAction, signal?: AbortSignal): Promise<JobOutcome> {
    const start = str(job.params.start);
    const end = str(job.params.end);
    let effective: "lock" | "unlock" = action === "reconcile" ? (inDailyWindow(this.now(), start, end, this.deps.timeZone) ? "lock" : "unlock") : action;
    // Unlocking is always allowed (a paused or orphaned curfew must never leave a group muted).
    if (effective === "lock") {
      if (!job.enabled) effective = "unlock";
      else await this.requireCaps(job, ["task", "mod"]);
    }
    const locked = job.state.locked === true;
    const scopeKey = job.scopeKey;
    const notice = job.params.notice !== false;
    let target: ReturnType<ActionPort["moderation"]>;
    try {
      target = this.deps.port.moderation(scopeKey);
    } catch (err) {
      if (err instanceof ChannelUnsupportedError) throw new JobPermanentError("这个通道不支持群管操作，无法执行宵禁");
      throw err;
    }
    const { chatId, moderation } = target;
    if (!moderation.lockChat || !moderation.unlockChat) throw new JobPermanentError("这个通道不支持全员禁言，无法执行宵禁");

    if (effective === "lock") {
      if (locked) return { status: "skipped", detail: "已处于宵禁状态" };
      signal?.throwIfAborted();
      // The channel returns whatever it needs to restore the chat afterwards.
      const saved = await moderation.lockChat(chatId, "all");
      this.deps.repos.jobs.saveState(job.id, { ...job.state, locked: true, saved: saved ?? null, lockedAt: this.now() });
      if (notice && !signal?.aborted) {
        const text = str(job.params.lockMessage) || `🌙 夜间宵禁开始，${end} 自动恢复发言。晚安~`;
        await this.deps.port.sendHtml(scopeKey, escapeHtml(text), { silent: true });
      }
      return { status: "done", detail: "已开启宵禁" };
    }

    if (!locked) return { status: "skipped", detail: "当前不在宵禁状态" };
    signal?.throwIfAborted();
    await moderation.unlockChat(chatId, job.state.saved ?? null);
    this.deps.repos.jobs.saveState(job.id, { ...job.state, locked: false, saved: undefined, unlockedAt: this.now() });
    if (notice && !signal?.aborted) {
      const text = str(job.params.unlockMessage) || "☀️ 宵禁结束，大家可以正常发言了。";
      await this.deps.port.sendHtml(scopeKey, escapeHtml(text), { silent: true });
    }
    return { status: "done", detail: "已解除宵禁" };
  }

  // ---- proactive topic ------------------------------------------------------

  private async runActiveChat(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    await this.requireCaps(job, ["task"]);
    const { repos, timeZone } = this.deps;
    const scopeKey = job.scopeKey;
    const now = this.now();
    const cfg = repos.settings.getChat(scopeKey);
    if (!cfg || cfg.lastMessageAt === 0) return { status: "skipped", detail: "还没有聊天记录" };
    const idleMs = now - cfg.lastMessageAt;
    const threshold = num(job.params.idleMinutes, 180) * 60_000;
    if (idleMs < threshold) return { status: "skipped", detail: "群里还不算冷场" };
    if (inQuietHours(cfg.quietHours, now, timeZone)) return { status: "skipped", detail: "处于免打扰时段" };
    const me = this.deps.port.identity(job.channelInstanceId);
    if (!me) return { status: "skipped", detail: "通道未连接" };
    const recent = repos.messages.recent(scopeKey, ACTIVE_CHAT_CONTEXT);
    if (recent.at(-1)?.senderId === me.id) return { status: "skipped", detail: "上一条消息就是机器人发的，等群友先开口" };
    if (repos.messages.countByScope(scopeKey) < ACTIVE_CHAT_MIN_HISTORY) return { status: "skipped", detail: "聊天记录太少" };

    const persona = personaFor(repos.settings, scopeKey);
    const recentText = recent.map((m) => m.content).join("\n").slice(-600);
    const memories = repos.memories.related(scopeKey, recentText, 8).map((m) => `#${m.id} ${m.fact}`);
    const env = [
      "## Runtime environment",
      `- Now: ${formatLocal(now, timeZone, true)} (${timeZone})`,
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
    const res = await this.deps.llm.generate({ slot: "chat", purpose: "job", scopeKey, sessionKey: cfg.sessionUuid, messages, abortSignal: signal });
    signal?.throwIfAborted();
    return this.deliver(scopeKey, res.text, "已抛出新话题");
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
      caller: { id: job.createdBy, displayName: creator?.displayName ?? "任务创建者", caps, isOwner },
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
      `- Now: ${formatLocal(now, timeZone, true)} (${timeZone})`,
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
    const result = await runAgentLoop(this.deps.llm, {
      slot: "agent",
      purpose: "job",
      scopeKey: job.scopeKey,
      sessionKey: job.id,
      messages,
      tools,
      signal,
      maxIterations: this.deps.maxIterations?.(),
      onToolRun: (call, outcome) => transcript.tool(call, outcome),
      log: this.deps.log,
    });
    signal?.throwIfAborted();
    transcript.assistant(result.text);
    return this.deliver(job.scopeKey, result.text, `已发送（调用工具 ${result.toolRuns.length} 次）`);
  }

  // ---- playbook ---------------------------------------------------------------

  private async runPlaybook(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    const runner = this.deps.playbooks;
    if (this.deps.playbookRegistry && !this.deps.playbookRegistry.get(job.playbookId ?? "")) throw new TemplateUnavailableError();
    if (!runner) throw new JobPermanentError("Playbook 引擎未启用");
    const isOwner = this.createdByOwner(job);
    if (!isOwner) {
      await this.requireCaps(job, ["task"]);
      // Only the owner may bind vault secrets; a non-owner job that references one never runs.
      const def = job.playbookId ? this.deps.playbookRegistry?.get(job.playbookId) : undefined;
      const bound = (def?.secretParams ?? ["secretName"]).filter((k) => job.params[k] !== undefined);
      if (bound.length) throw new JobPermanentError("只有主人创建的任务可以使用凭据（secretName）");
    }
    const result = await runner.run(job, signal ? { signal } : {});
    if (result.status === "failed") throw new Error(result.error ?? result.summary);
    if (result.status === "skipped") return { status: "skipped", detail: result.summary };
    return { status: "done", detail: result.summary };
  }

  /** Sends model output unless it is empty or [SKIP]. */
  private async deliver(scopeKey: string, raw: string, doneText: string): Promise<JobOutcome> {
    const body = raw.trim();
    if (!body) return { status: "skipped", detail: "模型没有输出内容" };
    if (body === "[SKIP]") return { status: "skipped", detail: "模型判断本次无需发送" };
    await this.deps.port.sendHtml(scopeKey, body);
    return { status: "done", detail: doneText };
  }
}
