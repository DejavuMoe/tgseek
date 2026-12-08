import type { ChatPermissions } from "grammy/types";
import type { TelegramActionPort } from "../bot/action-port";
import { escapeHtml, extractWhaleStickers, sanitizeHtml } from "../bot/format";
import { formatHistoryLine, toneFor } from "../bot/handlers/chat";
import type { AuthService } from "../bot/middlewares/auth";
import type { StickerService } from "../bot/stickers";
import type { Repos } from "../db/repo";
import type { ScheduledJob } from "../db/repo/jobs";
import type { DigestService } from "../features/digest";
import { runAgentLoop } from "../llm/agent-loop";
import {
  activeChatRules,
  agentJobRules,
  DEFAULT_PERSONA,
  FORMAT_RULES,
  GROUNDING_RULE,
  SECURITY_RULES,
  webPushPrompt,
} from "../llm/prompts";
import type { LlmClient, LlmMessage } from "../llm/types";
import type { Logger } from "../logger";
import { type PlaybookRegistry, TemplateUnavailableError } from "../playbooks/types";
import type { PlaybookRunner } from "../playbooks/runner";
import { type Capability, scopeFromKey } from "../scope";
import type { ToolExecutor } from "../tools/executor";
import type { ToolServices } from "../tools/types";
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
  port: TelegramActionPort;
  llm: LlmClient;
  auth: Pick<AuthService, "capabilitiesFor">;
  executor: Pick<ToolExecutor, "runner">;
  services: ToolServices;
  digest: Pick<DigestService, "generate">;
  web: Pick<WebFetcher, "fetchClean">;
  stickers: Pick<StickerService, "promptBlock" | "sendReferenced">;
  timeZone: string;
  ownerId: number;
  log: Logger;
  /** Phase 5 Hybrid Playbook engine; `playbook` jobs fail permanently without it. */
  playbooks?: Pick<PlaybookRunner, "run">;
  /** Used to see which params bind vault secrets (owner-only). */
  playbookRegistry?: Pick<PlaybookRegistry, "get">;
  now?: () => number;
}

const SEND_FIELDS = [
  "can_send_messages",
  "can_send_audios",
  "can_send_documents",
  "can_send_photos",
  "can_send_videos",
  "can_send_video_notes",
  "can_send_voice_notes",
  "can_send_polls",
  "can_send_other_messages",
  "can_add_web_page_previews",
] as const;

/** Everything a normal member gets when no snapshot is available. */
export const OPEN_PERMISSIONS: ChatPermissions = Object.fromEntries(SEND_FIELDS.map((f) => [f, true])) as ChatPermissions;

/** The saved permissions with every send right switched off; other rights are kept. */
export function lockedPermissions(saved: ChatPermissions | undefined): ChatPermissions {
  const base: ChatPermissions = { ...(saved ?? {}) };
  for (const f of SEND_FIELDS) base[f] = false;
  return base;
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
  if (minutes < 60) return ` ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 >= 30 ? ` ${hours} 个半小时` : ` ${hours} 个小时`;
}

/**
 * Executes one run of a scheduled job (§7.8). Every run re-checks that the
 * creator still holds the capabilities the job needs; outputs go through the
 * same HTML gateway and sticker handling as live replies.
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
    const source = num(job.params.sourceChatId, job.targetChatId);
    const hours = num(job.params.hours, 24);
    const r = await this.deps.digest.generate({
      sourceChatId: source,
      hours,
      sessionKey: job.id,
      instruction: job.instructionPrompt || undefined,
      now: this.now(),
      signal,
    });
    if (!r.html) return { status: "skipped", detail: r.reason ?? "没有可汇总的内容" };
    signal?.throwIfAborted();
    await this.deps.port.sendHtml(job.targetChatId, r.html);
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
        const r = await this.deps.web.fetchClean(url, "auto", signal, { byOwner: job.createdBy === this.deps.ownerId });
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
    await this.deps.port.sendHtml(job.targetChatId, html);
    this.deps.repos.jobs.saveState(job.id, { ...job.state, seen: nextSeen });
    return { status: "done", detail: `推送了 ${batch.length} 条${firstRun ? "（首次运行只推送最新几条）" : ""}${errors.length ? `；部分链接失败：${errors.join("；")}` : ""}` };
  }

  private async composePush(job: ScheduledJob, items: FeedItem[], signal?: AbortSignal): Promise<string | null> {
    const material = items
      .map((it, i) => `【${i + 1}】标题：${it.title || "（无标题）"}\n链接：${it.link || "（无）"}${it.published ? `\n时间：${it.published}` : ""}\n内容：${clip(it.summary, 800)}`)
      .join("\n\n");
    const res = await this.deps.llm.generate({
      slot: "planner",
      sessionKey: job.id,
      messages: [
        { role: "system", content: `${webPushPrompt(job.instructionPrompt)}\n\n${FORMAT_RULES}` },
        { role: "user", content: `以下是 ${items.length} 条新内容：\n\n${material}` },
      ],
      abortSignal: signal,
    });
    const text = extractWhaleStickers(res.text).text.trim();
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
    const chatId = job.targetChatId;
    const notice = job.params.notice !== false;

    if (effective === "lock") {
      if (locked) return { status: "skipped", detail: "已处于宵禁状态" };
      const chat = await this.deps.port.getChat(chatId);
      const saved = ("permissions" in chat ? chat.permissions : undefined) ?? OPEN_PERMISSIONS;
      signal?.throwIfAborted();
      await this.deps.port.setChatPermissions(chatId, lockedPermissions(saved));
      this.deps.repos.jobs.saveState(job.id, { ...job.state, locked: true, saved, lockedAt: this.now() });
      if (notice && !signal?.aborted) {
        const text = str(job.params.lockMessage) || `🌙 夜间宵禁开始，${end} 自动恢复发言。晚安~`;
        await this.deps.port.sendHtml(chatId, escapeHtml(text), { disableNotification: true });
      }
      return { status: "done", detail: "已开启宵禁" };
    }

    if (!locked) return { status: "skipped", detail: "当前不在宵禁状态" };
    const saved = (job.state.saved as ChatPermissions | undefined) ?? OPEN_PERMISSIONS;
    signal?.throwIfAborted();
    await this.deps.port.setChatPermissions(chatId, saved);
    this.deps.repos.jobs.saveState(job.id, { ...job.state, locked: false, saved: undefined, unlockedAt: this.now() });
    if (notice && !signal?.aborted) {
      const text = str(job.params.unlockMessage) || "☀️ 宵禁结束，大家可以正常发言了。";
      await this.deps.port.sendHtml(chatId, escapeHtml(text), { disableNotification: true });
    }
    return { status: "done", detail: "已解除宵禁" };
  }

  // ---- proactive topic ------------------------------------------------------

  private async runActiveChat(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    await this.requireCaps(job, ["task"]);
    const { repos, timeZone } = this.deps;
    const chatId = job.targetChatId;
    const now = this.now();
    const cfg = repos.settings.getChat(chatId);
    if (!cfg || cfg.lastMessageAt === 0) return { status: "skipped", detail: "还没有聊天记录" };
    const idleMs = now - cfg.lastMessageAt;
    const threshold = num(job.params.idleMinutes, 180) * 60_000;
    if (idleMs < threshold) return { status: "skipped", detail: "群里还不算冷场" };
    if (inQuietHours(cfg.quietHours, now, timeZone)) return { status: "skipped", detail: "处于免打扰时段" };
    const me = this.deps.port.identity;
    const recent = repos.messages.recent(chatId, ACTIVE_CHAT_CONTEXT);
    if (recent.at(-1)?.senderId === me.id) return { status: "skipped", detail: "上一条消息就是机器人发的，等群友先开口" };
    if (repos.messages.countByChat(chatId) < ACTIVE_CHAT_MIN_HISTORY) return { status: "skipped", detail: "聊天记录太少" };

    const persona = repos.settings.get("base_persona") ?? DEFAULT_PERSONA;
    const recentText = recent.map((m) => m.content).join("\n").slice(-600);
    const memories = repos.memories.related(`chat:${chatId}`, recentText, 8).map((m) => `#${m.id} ${m.fact}`);
    const env = [
      "【运行环境】",
      `- 现在：${formatLocal(now, timeZone, true)}（${timeZone}）`,
      `- 所在位置：群组「${cfg.title}」（chat_id: ${chatId}）`,
      `- 你自己：${me.name}（@${me.username}）`,
      GROUNDING_RULE,
    ].join("\n");
    const messages: LlmMessage[] = [
      { role: "system", content: `${persona}\n\n${FORMAT_RULES}` },
      {
        role: "system",
        content: [
          env,
          toneFor(persona),
          this.deps.stickers.promptBlock(chatId),
          activeChatRules(durationText(idleMs), job.instructionPrompt),
          SECURITY_RULES,
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
      { role: "system", content: ["【本会话长期记忆】", ...(memories.length ? memories : ["（暂无）"])].join("\n") },
      {
        role: "user",
        content: `${recent.map((m) => formatHistoryLine(m)).join("\n") || "（没有最近的聊天记录）"}\n\n[系统提示：群里已经安静了${durationText(idleMs)}，请现在自然地开一个新话题]`,
      },
    ];
    const res = await this.deps.llm.generate({ slot: "chat", sessionKey: cfg.sessionUuid, messages, abortSignal: signal });
    signal?.throwIfAborted();
    return this.deliver(chatId, res.text, "已抛出新话题");
  }

  // ---- agent ----------------------------------------------------------------

  private async runAgent(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    const { repos, timeZone } = this.deps;
    const isOwner = job.createdBy === this.deps.ownerId;
    const caps = isOwner ? await this.creatorCaps(job) : await this.requireCaps(job, ["task"]);
    const scope = scopeFromKey(job.scopeKey);
    const cfg = repos.settings.getChat(job.targetChatId);
    const targetText = cfg ? (cfg.chatType === "private" ? "私聊" : `「${cfg.title}」`) : `会话 ${job.targetChatId}`;
    const now = this.now();
    const persona = repos.settings.get("base_persona") ?? DEFAULT_PERSONA;
    const creator = repos.acl.getUser(job.createdBy);
    const tools = this.deps.executor.runner(
      {
        caller: { id: job.createdBy, displayName: creator?.displayName ?? "任务创建者", caps, isOwner },
        scope,
        chatTitle: cfg?.title ?? "",
        isOwnerDm: false,
        services: this.deps.services,
        log: this.deps.log.child({ jobId: job.id }),
        job: { id: job.id, title: job.title },
      },
      new Set(job.allowedTools),
    );
    const env = [
      "【运行环境】",
      `- 现在：${formatLocal(now, timeZone, true)}（${timeZone}）`,
      `- 输出会发送到：${targetText}（scope: ${scope.key}）`,
      GROUNDING_RULE,
    ].join("\n");
    const messages: LlmMessage[] = [
      { role: "system", content: `${persona}\n\n${FORMAT_RULES}` },
      {
        role: "system",
        content: [env, toneFor(persona), this.deps.stickers.promptBlock(job.targetChatId), agentJobRules(job.title, targetText), SECURITY_RULES]
          .filter(Boolean)
          .join("\n\n"),
      },
      { role: "user", content: `任务指令：${job.instructionPrompt}` },
    ];
    const result = await runAgentLoop(this.deps.llm, {
      slot: "planner",
      sessionKey: job.id,
      messages,
      tools,
      signal,
      log: this.deps.log,
    });
    signal?.throwIfAborted();
    return this.deliver(job.targetChatId, result.text, `已发送（调用工具 ${result.toolRuns.length} 次）`);
  }

  // ---- playbook ---------------------------------------------------------------

  private async runPlaybook(job: ScheduledJob, signal?: AbortSignal): Promise<JobOutcome> {
    const runner = this.deps.playbooks;
    if (this.deps.playbookRegistry && !this.deps.playbookRegistry.get(job.playbookId ?? "")) throw new TemplateUnavailableError();
    if (!runner) throw new JobPermanentError("Playbook 引擎未启用");
    const isOwner = job.createdBy === this.deps.ownerId;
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

  /** Sends model output (sticker tag stripped, sticker after the text) unless it is empty or [SKIP]. */
  private async deliver(chatId: number, raw: string, doneText: string): Promise<JobOutcome> {
    const { text, ids } = extractWhaleStickers(raw);
    const body = text.trim();
    if (!body && !ids.length) return { status: "skipped", detail: "模型没有输出内容" };
    if (body === "[SKIP]") return { status: "skipped", detail: "模型判断本次无需发送" };
    if (body) await this.deps.port.sendHtml(chatId, body);
    if (ids.length) {
      try {
        await this.deps.stickers.sendReferenced(chatId, ids);
      } catch (err) {
        this.deps.log.warn("job sticker send failed", { chatId, err });
      }
    }
    return { status: "done", detail: doneText };
  }
}
