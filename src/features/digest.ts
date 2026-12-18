import type { Repos } from "../db/repo";
import type { StoredMessage } from "../db/repo/messages";
import { DIGEST_MAP_PROMPT, digestReducePrompt } from "../llm/prompts";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import type { ActionPort } from "../channels/action-port";
import { escapeHtml } from "../format/html";
import { chatLocale, defaultLocale, msg, t, td, type Locale, type Msg } from "../i18n";
import { instanceIdOfScope } from "../scope";
import { localParts } from "../util/time";

/** Fewer messages than this in the window: nothing worth summarizing. */
export const DIGEST_MIN_MESSAGES = 5;
const MAX_LINE_CHARS = 280;
const CHUNK_CHARS = 20_000;
const MAX_CHUNKS = 8;
const MAX_SOURCE_MESSAGES = 5000;

export interface DigestRequest {
  /** Scope key of the group or channel to summarize. */
  sourceScopeKey: string;
  budgetScopeKey?: string;
  callerKey?: string;
  /** Window length ending now: 24 = daily, 168 = weekly. */
  hours: number;
  sessionKey: string;
  /** Optional extra focus from the requester. */
  instruction?: string;
  /** Language of the header: the chat the digest is posted to (default: the source's). */
  locale?: Locale;
  now?: number;
  signal?: AbortSignal;
}

export interface DigestResult {
  /** Ready-to-send HTML, or null when skipped. */
  html: string | null;
  messageCount: number;
  participants: number;
  /** Why the digest was skipped, in the installation's default locale (a job's stored detail). */
  reason?: string;
  /** The same reason, to be worded for its reader (`render`). */
  reasonMsg?: Msg;
}

/** Builds a link to a stored message, or null when the channel has no message links. */
export type MessageLinker = (messageId: string) => string | null;

const MSG_ID = "[A-Za-z0-9_.@!+=-]+";

/**
 * Rewrites the model's `<a href="msg:ID">` (or Markdown `[…](msg:ID)`) placeholders into real message
 * links. Unknown ids (hallucinated) and chats without linkable ids lose the
 * anchor; a bare "↗" anchor disappears entirely.
 */
export function resolveMessageLinks(html: string, link: MessageLinker, known: ReadonlySet<string>): string {
  const resolve = (id: string) => (known.has(id) ? link(id) : null);
  // Markdown `[text](msg:ID)` first (defense in depth: it would otherwise reach the sanitizer as an unsupported scheme).
  const md = html.replace(new RegExp(`\\[([^\\]\\n]*)\\]\\(\\s*msg:#?(${MSG_ID})\\s*\\)`, "gi"), (_m, text: string, id: string) => {
    const url = resolve(id);
    if (url) return `[${text}](${url})`;
    return text.trim() === "↗" ? "" : text;
  });
  return md.replace(new RegExp(`<a\\s+href\\s*=\\s*["']msg:#?(${MSG_ID})["']\\s*>([\\s\\S]*?)<\\/a>`, "gi"), (_m, id: string, text: string) => {
    const url = resolve(id);
    if (url) return `<a href="${escapeHtml(url)}">${text}</a>`;
    return text.trim() === "↗" ? "" : text;
  });
}

export function digestLabel(hours: number, locale: Locale = defaultLocale()): string {
  if (hours === 24) return t(locale, "digest.label.daily");
  if (hours === 168) return t(locale, "digest.label.weekly");
  return t(locale, "digest.label.hours", { n: hours });
}

/** The digest's name as the model sees it (the header the code writes stays localized in `digestLabel`). */
function promptLabel(hours: number): string {
  if (hours === 24) return "daily digest";
  if (hours === 168) return "weekly digest";
  return `digest of the last ${hours} hours`;
}

function dateLabel(ms: number, timeZone: string, locale: Locale): string {
  const p = localParts(ms, timeZone);
  // English names the month ("Dec 7"); Chinese writes its number.
  const month = locale === "en" ? new Intl.DateTimeFormat("en-US", { timeZone, month: "short" }).format(ms) : Number(p.month);
  return t(locale, "digest.date", { month, day: Number(p.day) });
}

function skipped(messageCount: number, participants: number, reason: Msg): DigestResult {
  return { html: null, messageCount, participants, reason: td(reason.key, reason.params), reasonMsg: reason };
}

function transcriptLine(m: StoredMessage, timeZone: string): string {
  const p = localParts(m.createdAt, timeZone);
  const hhmm = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  const reply = m.replyToId ? ` ↩#${m.replyToId}` : "";
  const body = m.content.replace(/\s+/g, " ").trim();
  const clipped = body.length > MAX_LINE_CHARS ? `${body.slice(0, MAX_LINE_CHARS)}…` : body;
  return `[#${m.messageId} ${hhmm} ${m.senderName || "anonymous"}${reply}] ${clipped}`;
}

function chunk(lines: string[], size: number): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let len = 0;
  for (const line of lines) {
    if (len + line.length > size && cur.length) {
      out.push(cur.join("\n"));
      cur = [];
      len = 0;
    }
    cur.push(line);
    len += line.length + 1;
  }
  if (cur.length) out.push(cur.join("\n"));
  return out;
}

/**
 * Daily/weekly digests for groups and channels (§7.6): transcript → (map:
 * per-chunk notes when long) → reduce: tgseek HTML with real message links
 * (where the channel has them), under a header the code writes itself.
 */
export class DigestService {
  constructor(
    private readonly repos: Repos,
    private readonly llm: LlmClient,
    private readonly timeZone: string,
    private readonly log: Logger,
    /** Identifies the bot's own messages (left out of the source) and builds message links. */
    private readonly channel: Pick<ActionPort, "identity" | "messageLink"> | null = null,
  ) {}

  async generate(req: DigestRequest): Promise<DigestResult> {
    const now = req.now ?? Date.now();
    const from = now - req.hours * 3_600_000;
    const source = req.sourceScopeKey;
    const cfg = this.repos.settings.getChat(source);
    const isChannel = cfg?.chatType === "channel";
    const instanceId = instanceIdOfScope(source);
    const botId = (instanceId ? this.channel?.identity(instanceId)?.id : undefined) ?? null;
    const all = this.repos.messages.latestBetween(source, from, now + 1, MAX_SOURCE_MESSAGES);
    // Media placeholders carry no content worth summarizing; the bot's own chatter is excluded too.
    const messages = all.filter((m) => m.kind !== "media" && (botId === null || m.senderId !== botId) && m.content.trim());
    const participants = new Set(messages.map((m) => m.senderId ?? m.senderName)).size;
    if (messages.length < DIGEST_MIN_MESSAGES) {
      return skipped(messages.length, participants, msg("digest.skip.tooFew", { n: messages.length }));
    }

    const lines = messages.map((m) => transcriptLine(m, this.timeZone));
    let chunks = chunk(lines, CHUNK_CHARS);
    const dropped = Math.max(0, chunks.length - MAX_CHUNKS);
    if (dropped) chunks = chunks.slice(-MAX_CHUNKS); // keep the most recent part

    let material: string;
    if (chunks.length === 1) {
      material = chunks[0] as string;
    } else {
      const notes: string[] = [];
      for (const [i, c] of chunks.entries()) {
        const res = await this.llm.generate({
          slot: "digest",
          purpose: "digest",
          scopeKey: req.budgetScopeKey ?? req.sourceScopeKey,
          callerKey: req.callerKey,
          sessionKey: req.sessionKey,
          messages: [
            { role: "system", content: DIGEST_MAP_PROMPT },
            { role: "user", content: `Chat log segment ${i + 1}/${chunks.length}:\n${c}` },
          ],
          abortSignal: req.signal,
        });
        notes.push(res.text.trim());
      }
      material = `(Key-point notes below, written segment by segment in chronological order${dropped ? "; the earliest part of the log was left out for length" : ""})\n${notes.join("\n")}`;
    }

    const locale = req.locale ?? chatLocale(this.repos.settings, source);
    const label = digestLabel(req.hours, locale);
    const res = await this.llm.generate({
      slot: "digest",
      purpose: "digest",
      scopeKey: req.budgetScopeKey ?? req.sourceScopeKey,
      callerKey: req.callerKey,
      sessionKey: req.sessionKey,
      messages: [
        {
          role: "system",
          content: digestReducePrompt({ label: promptLabel(req.hours), isChannel, focus: req.instruction }),
        },
        { role: "user", content: material },
      ],
      abortSignal: req.signal,
    });
    const known = new Set(messages.map((m) => m.messageId));
    const linker: MessageLinker = (id) => (cfg && this.channel ? this.channel.messageLink(source, cfg, id) : null);
    const body = resolveMessageLinks(res.text.trim(), linker, known);
    if (!body) return skipped(messages.length, participants, msg("digest.skip.empty"));

    const title = cfg?.title ? escapeHtml(cfg.title) : t(locale, isChannel ? "digest.title.channel" : "digest.title.group");
    const date = (ms: number) => dateLabel(ms, this.timeZone, locale);
    const range = req.hours > 24 ? `${date(from)} – ${date(now)}` : date(now);
    const stats = isChannel
      ? t(locale, "digest.stats.posts", { n: messages.length })
      : t(locale, "digest.stats.messages", { n: messages.length, people: participants });
    const header = `<b>${isChannel ? "📰" : "📋"} ${title} ${label} · ${range}</b>\n<i>${stats}</i>`;
    this.log.info("digest generated", { scopeKey: source, hours: req.hours, messages: messages.length, chunks: chunks.length });
    return { html: `${header}\n\n${body}`, messageCount: messages.length, participants };
  }
}
