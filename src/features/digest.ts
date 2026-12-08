import type { Repos } from "../db/repo";
import type { StoredMessage } from "../db/repo/messages";
import { DEFAULT_PERSONA, DIGEST_MAP_PROMPT, digestReducePrompt } from "../llm/prompts";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import { escapeHtml } from "../bot/format";
import { localParts } from "../util/time";

/** Fewer messages than this in the window: nothing worth summarizing. */
export const DIGEST_MIN_MESSAGES = 5;
const MAX_LINE_CHARS = 280;
const CHUNK_CHARS = 20_000;
const MAX_CHUNKS = 8;
const MAX_SOURCE_MESSAGES = 5000;

export interface DigestRequest {
  sourceChatId: number;
  /** Window length ending now: 24 = daily, 168 = weekly. */
  hours: number;
  sessionKey: string;
  /** Optional extra focus from the requester. */
  instruction?: string;
  now?: number;
  signal?: AbortSignal;
}

export interface DigestResult {
  /** Ready-to-send HTML, or null when skipped. */
  html: string | null;
  messageCount: number;
  participants: number;
  reason?: string;
}

/** `https://t.me/c/<internal id>/<msg>` works for supergroups and channels (ids starting with -100). */
export function messageLink(chatId: number, msgId: number): string | null {
  const s = String(chatId);
  return s.startsWith("-100") ? `https://t.me/c/${s.slice(4)}/${msgId}` : null;
}

/**
 * Rewrites the model's `<a href="msg:ID">` (or Markdown `[…](msg:ID)`) placeholders into real message
 * links. Unknown ids (hallucinated) and chats without linkable ids lose the
 * anchor; a bare "↗" anchor disappears entirely.
 */
export function resolveMessageLinks(html: string, chatId: number, known: ReadonlySet<number>): string {
  // Markdown `[text](msg:ID)` first (defense in depth: it would otherwise reach the sanitizer as an unsupported scheme).
  const md = html.replace(/\[([^\]\n]*)\]\(\s*msg:#?(\d+)\s*\)/gi, (_m, text: string, id: string) => {
    const link = known.has(Number(id)) ? messageLink(chatId, Number(id)) : null;
    if (link) return `[${text}](${link})`;
    return text.trim() === "↗" ? "" : text;
  });
  return md.replace(/<a\s+href\s*=\s*["']msg:#?(\d+)["']\s*>([\s\S]*?)<\/a>/gi, (_m, id: string, text: string) => {
    const link = known.has(Number(id)) ? messageLink(chatId, Number(id)) : null;
    if (link) return `<a href="${link}">${text}</a>`;
    return text.trim() === "↗" ? "" : text;
  });
}

export function digestLabel(hours: number): string {
  if (hours === 24) return "日报";
  if (hours === 168) return "周报";
  return `近 ${hours} 小时摘要`;
}

function dateLabel(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  return `${Number(p.month)}月${Number(p.day)}日`;
}

function transcriptLine(m: StoredMessage, timeZone: string): string {
  const p = localParts(m.createdAt, timeZone);
  const hhmm = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  const reply = m.replyToMsgId ? ` ↩#${m.replyToMsgId}` : "";
  const body = m.content.replace(/\s+/g, " ").trim();
  const clipped = body.length > MAX_LINE_CHARS ? `${body.slice(0, MAX_LINE_CHARS)}…` : body;
  return `[#${m.msgId} ${hhmm} ${m.senderName || "匿名"}${reply}] ${clipped}`;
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
 * per-chunk notes when long) → reduce: Telegram HTML with real message links,
 * under a header the code writes itself.
 */
export class DigestService {
  constructor(
    private readonly repos: Repos,
    private readonly llm: LlmClient,
    private readonly timeZone: string,
    private readonly log: Logger,
    /** The bot's own user id; its messages are left out of the source. */
    private readonly botId: () => number | null = () => null,
  ) {}

  async generate(req: DigestRequest): Promise<DigestResult> {
    const now = req.now ?? Date.now();
    const from = now - req.hours * 3_600_000;
    const cfg = this.repos.settings.getChat(req.sourceChatId);
    const isChannel = cfg?.chatType === "channel";
    const botId = this.botId();
    const all = this.repos.messages.between(req.sourceChatId, from, now + 1, MAX_SOURCE_MESSAGES);
    // Media placeholders carry no content worth summarizing; the bot's own chatter is excluded too.
    const messages = all.filter((m) => m.kind !== "media" && m.senderId !== botId && m.content.trim());
    const participants = new Set(messages.map((m) => m.senderId ?? m.senderName)).size;
    if (messages.length < DIGEST_MIN_MESSAGES) {
      return { html: null, messageCount: messages.length, participants, reason: `这段时间只有 ${messages.length} 条消息，不值得生成摘要` };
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
          sessionKey: req.sessionKey,
          messages: [
            { role: "system", content: DIGEST_MAP_PROMPT },
            { role: "user", content: `第 ${i + 1}/${chunks.length} 段聊天记录：\n${c}` },
          ],
          abortSignal: req.signal,
        });
        notes.push(res.text.trim());
      }
      material = `（以下是按时间顺序分段整理的要点笔记${dropped ? "，最早的一部分记录因篇幅省略" : ""}）\n${notes.join("\n")}`;
    }

    const persona = this.repos.settings.get("base_persona") ?? DEFAULT_PERSONA;
    const label = digestLabel(req.hours);
    const res = await this.llm.generate({
      slot: "digest",
      sessionKey: req.sessionKey,
      messages: [
        {
          role: "system",
          content: digestReducePrompt({ label, isChannel, whale: persona.includes("本鲸"), focus: req.instruction }),
        },
        { role: "user", content: material },
      ],
      abortSignal: req.signal,
    });
    const known = new Set(messages.map((m) => m.msgId));
    const body = resolveMessageLinks(res.text.trim(), req.sourceChatId, known);
    if (!body) return { html: null, messageCount: messages.length, participants, reason: "模型没有返回内容" };

    const title = cfg?.title ? escapeHtml(cfg.title) : isChannel ? "频道" : "本群";
    const range = req.hours > 24 ? `${dateLabel(from, this.timeZone)} – ${dateLabel(now, this.timeZone)}` : dateLabel(now, this.timeZone);
    const stats = isChannel ? `${messages.length} 篇帖子` : `${messages.length} 条消息 · ${participants} 人参与`;
    const header = `<b>${isChannel ? "📰" : "📋"} ${title} ${label} · ${range}</b>\n<i>${stats}</i>`;
    this.log.info("digest generated", { chatId: req.sourceChatId, hours: req.hours, messages: messages.length, chunks: chunks.length });
    return { html: `${header}\n\n${body}`, messageCount: messages.length, participants };
  }
}
