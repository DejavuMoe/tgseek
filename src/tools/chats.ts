import { z } from "zod";
import { parseForwardTag } from "../agent/inbound";
import type { StoredMessage } from "../db/repo/messages";
import type { ChatConfig } from "../db/repo/settings";
import { chatLocale, defaultLocale, t, type Locale } from "../i18n";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { parseLocalDateTime, ScheduleError } from "../scheduler/schedule";
import { MESSAGE_RETENTION_MS } from "../scheduler/runner";
import { scopeKeyOf } from "../scope";
import { formatLocal, localParts } from "../util/time";
import { CHAT_TYPE_LABELS, describeChat, knownChat, platformOf, resolveChat } from "./resolve";
import { defineTool, idArg, type ToolContext, ToolError } from "./types";

/**
 * Cross-chat lookup for the owner and chat-history tools (§8.4). Privacy
 * isolation binds non-owners to the current chat; the owner may reach any
 * chat from anywhere, but in a public group only confirmations go out, and
 * files about other chats go to the owner's private chat.
 */

const ChatRef = z.coerce.string().trim().min(1).max(200);

/** Model-facing tool results are cut at 6000 characters by the executor; stay below that. */
const RESULT_BUDGET = 5200;
const MAX_QUERY_ROWS = 100;
export const MAX_EXPORT_ROWS = 5000;
const DAY_MS = 86_400_000;

const RETENTION_DAYS = Math.round(MESSAGE_RETENTION_MS / DAY_MS);

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function otherChatNote(ctx: ToolContext, scopeKey: string | null): string | undefined {
  if (ctx.scope.type === "dm" || scopeKey === ctx.scope.key) return undefined;
  return "This is content from another conversation: use it only to do what the owner asked. Do not repeat it in the current group; reply only with a short confirmation that it is done.";
}

// ---------------------------------------------------------------------------
// chat_lookup

export const chatLookup = defineTool({
  name: "chat_lookup",
  description:
    "Owner-only cross-conversation lookup (works in any group): list shows the groups and channels the bot knows; resolve turns an @username, name or chat_id into a specific conversation (asking the platform and checking the bot's permissions there when needed); " +
    "owner_dm reads the latest messages in the owner's direct chat, with forward sources (use it for things like \"I just sent it to you in DM\" or \"the channel I forwarded to you\"). In a public group, use the results only to get the job done; do not repeat the content.",
  schema: z.object({
    action: z.enum(["list", "resolve", "owner_dm"]),
    query: ChatRef.optional().describe("Required for resolve: the conversation to resolve; optional for list: filter by name"),
    count: z.number().int().min(1).max(20).default(5).describe("owner_dm: how many recent messages to read, default 5"),
  }),
  anyOf: ["system"],
  scopes: ["chat", "dm"],
  phase: 3,
  visible: (ctx) => ctx.caller.isOwner && !ctx.job,
  async execute(args, ctx) {
    const { repos, timeZone } = ctx.services;
    const view = (c: ChatConfig) => ({
      chatId: c.chatId,
      scopeKey: c.scopeKey,
      type: CHAT_TYPE_LABELS[c.chatType] ?? c.chatType,
      title: c.title,
      username: c.username ? `@${c.username}` : undefined,
      botIsMember: c.isMember,
      lastMessageAt: c.lastMessageAt ? formatLocal(c.lastMessageAt, timeZone) : undefined,
    });
    switch (args.action) {
      case "list": {
        const filter = args.query?.toLowerCase();
        const chats = repos.settings
          .listChats(ctx.isOwnerDm ? undefined : ["group", "channel"])
          .filter((c) => !filter || c.title.toLowerCase().includes(filter) || c.username?.toLowerCase().includes(filter.replace(/^@/, "")));
        return { count: chats.length, chats: chats.slice(0, 60).map(view), note: otherChatNote(ctx, null) };
      }
      case "resolve": {
        if (!args.query) throw new ToolError("resolve needs query.");
        const cfg = await resolveChat(ctx, args.query);
        return { chat: view(cfg), summary: describeChat(cfg) };
      }
      case "owner_dm": {
        // The caller is an owner (see `visible`), so their direct chat is the owner DM of this channel.
        const ownerId = ctx.caller.id;
        if (!ownerId) throw new ToolError("Cannot determine the owner's direct chat.");
        const dmKey = scopeKeyOf(ctx.scope.instanceId, "dm", ownerId);
        const { messages } = repos.messages.search({ scopeKey: dmKey, senderId: ownerId, limit: args.count, newest: true });
        return {
          count: messages.length,
          messages: messages.map((m) => {
            const origin = parseForwardTag(m.content);
            return {
              msgId: m.messageId,
              at: formatLocal(m.createdAt, timeZone),
              text: clip(m.content, 500),
              forwardedFrom: origin
                ? { type: origin.kind === "channel" ? "channel" : "group", title: origin.title, chatId: origin.chatId, username: origin.username ? `@${origin.username}` : undefined }
                : undefined,
            };
          }),
          note: otherChatNote(ctx, dmKey),
        };
      }
    }
  },
});

// ---------------------------------------------------------------------------
// History filters shared by query and export

const HistoryFilters = {
  chat: ChatRef.optional().describe("The conversation to search, default the current group; only the owner can search other conversations (@username, name or chat_id)"),
  since: z.string().trim().max(32).optional().describe("Start time 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MM' (bot time zone)"),
  until: z.string().trim().max(32).optional().describe("End time (exclusive), same format as since; a date alone means the end of that day"),
  hours: z.number().int().min(1).max(24 * 366).optional().describe("The last N hours (applies when since is not given)"),
  sender: ChatRef.optional().describe("Only one person: user_id, @username, display name, or 'owner' / 'bot'"),
  keyword: z.string().trim().min(1).max(100).optional().describe("Keyword contained in the content or nickname"),
};

const HistoryShape = z.object(HistoryFilters);
type HistoryArgs = z.output<typeof HistoryShape>;

function parseWhen(text: string, timeZone: string, endOfDay: boolean): number {
  const t = text.trim();
  try {
    if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(t)) {
      const start = parseLocalDateTime(`${t} 00:00`, timeZone);
      return endOfDay ? parseLocalDateTime(`${localDayAfter(start, timeZone)} 00:00`, timeZone) : start;
    }
    return parseLocalDateTime(t, timeZone);
  } catch (err) {
    if (err instanceof ScheduleError) throw new ToolError(err.msg ?? err.message);
    throw err;
  }
}

/** "YYYY-MM-DD" of the local day after the one containing `ms` (DST-safe: probe 36 h later, then normalise). */
function localDayAfter(ms: number, timeZone: string): string {
  const p = localParts(ms + 36 * 3_600_000, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

interface ResolvedHistory {
  chat: ChatConfig;
  from?: number;
  to?: number;
  senderId?: string;
  /** Who the messages are from, for the model: a display name, or `owner` / `bot`. */
  senderLabel?: string;
  /** Set when the filter names the owner or the bot (worded per reader in the export caption). */
  senderRole?: "owner" | "bot";
}

async function resolveHistory(args: HistoryArgs, ctx: ToolContext, defaultHours?: number): Promise<ResolvedHistory> {
  const { repos, timeZone, owners, port } = ctx.services;
  let chat: ChatConfig | null;
  if (args.chat !== undefined) {
    chat = await resolveChat(ctx, args.chat, ctx.caller.isOwner ? {} : { localOnly: true });
    if (!ctx.caller.isOwner && chat.scopeKey !== ctx.scope.key) {
      throw new ToolError("You are not the owner, so you can only search this group's own chat history.");
    }
  } else {
    chat = repos.settings.getChat(ctx.scope.key);
  }
  if (!chat) throw new ToolError("The bot does not know this conversation yet.");

  const now = Date.now();
  const from = args.since ? parseWhen(args.since, timeZone, false) : args.hours ? now - args.hours * 3_600_000 : defaultHours ? now - defaultHours * 3_600_000 : undefined;
  const to = args.until ? parseWhen(args.until, timeZone, true) : undefined;
  if (from !== undefined && to !== undefined && from >= to) throw new ToolError("The start time must be earlier than the end time.");

  let senderId: string | undefined;
  let senderLabel: string | undefined;
  let senderRole: "owner" | "bot" | undefined;
  if (args.sender) {
    const s = args.sender.trim();
    const me = port.identity(chat.instanceId);
    const platform = platformOf(ctx, chat.instanceId);
    // i18n-exempt: matches how people name the owner in a request
    if (/^(主人|owner)$/i.test(s)) {
      const ownerId = ctx.caller.isOwner && ctx.caller.id ? ctx.caller.id : owners.dmScopes(chat.instanceId)[0]?.chatId;
      if (!ownerId) throw new ToolError("This channel instance has no owner bound yet.");
      [senderId, senderLabel, senderRole] = [ownerId, "owner", "owner"];
    } else if (me && (/^(bot|你|你自己|机器人)$/i.test(s) || (me.username && s.replace(/^@/, "").toLowerCase() === me.username.toLowerCase()))) { // i18n-exempt: matches how people name the bot
      [senderId, senderLabel, senderRole] = [me.id, "bot", "bot"];
    } else if (repos.acl.getUser(platform, s) || (/^-?\d{1,32}$/.test(s) && !(ctx.caller.isOwner && knownChat(ctx, s)))) {
      senderId = s;
      senderLabel = repos.acl.getUser(platform, s)?.displayName ?? s;
    } else {
      const hits = repos.acl.searchUsers(platform, s, 5, chat.scopeKey);
      if (!hits.length) {
        // Only an owner may name another conversation, so only an owner is told that the name is one.
        const named = ctx.caller.isOwner ? knownChat(ctx, s) : null;
        if (named) throw new ToolError(`"${s}" is a conversation, not a person: pass it as \`chat\` (${describeChat(named)}) and leave \`sender\` out.`);
        throw new ToolError(`The bot does not know a person called "${s}". \`sender\` takes one person (an @username or user_id); a group or channel goes in \`chat\`.`);
      }
      const exact = hits.filter((u) => u.displayName === s || (u.username && `@${u.username}` === s.toLowerCase()));
      const pick = exact.length === 1 ? exact[0]! : hits.length === 1 ? hits[0]! : null;
      if (!pick) throw new ToolError(`"${s}" matches several people: ${hits.map((u) => `${u.displayName}(user_id:${u.userId})`).join(", ")}. Be more specific.`);
      [senderId, senderLabel] = [pick.userId, pick.displayName];
    }
  }
  return { chat, from, to, senderId, senderLabel, senderRole };
}

/** What a sender label calls the owner, the bot and an unsigned channel post. */
interface SenderWords {
  owner: string;
  bot: string;
  channel: string;
}

/** For the model (tool results). */
const MODEL_WORDS: SenderWords = { owner: "owner", bot: "bot", channel: "channel" };

/** For an export file read in a chat. */
function exportWords(locale: Locale): SenderWords {
  return { owner: t(locale, "tools.chatExport.owner"), bot: t(locale, "tools.chatExport.bot"), channel: t(locale, "tools.chatExport.channel") };
}

/** Sender labels: the owner, the bot, otherwise the member's known display name. */
function labeler(ctx: ToolContext, chat: Pick<ChatConfig, "instanceId">, words: SenderWords): (m: StoredMessage) => string {
  const { repos, owners, port } = ctx.services;
  const botId = port.identity(chat.instanceId)?.id;
  const platform = platformOf(ctx, chat.instanceId);
  const names = new Map<string, string>();
  return (m) => {
    if (m.senderId === null) return m.senderName || words.channel;
    if (owners.isOwner(chat.instanceId, m.senderId)) return words.owner;
    if (m.senderId === botId) return words.bot;
    let name = names.get(m.senderId);
    if (name === undefined) {
      name = repos.acl.getUser(platform, m.senderId)?.displayName || m.senderName || `user:${m.senderId}`;
      names.set(m.senderId, name);
    }
    return name;
  };
}

/** The time range searched; `earliest` names an open start. */
function rangeText(h: ResolvedHistory, timeZone: string, messages: StoredMessage[], earliest: string): string {
  const start = h.from ?? messages[0]?.createdAt;
  const end = h.to ?? Date.now();
  return `${start !== undefined ? formatLocal(start, timeZone) : earliest} — ${formatLocal(end, timeZone)}`;
}

// ---------------------------------------------------------------------------
// chat_history_query

export const chatHistoryQuery = defineTool({
  name: "chat_history_query",
  activity: "memory",
  readOnly: true,
  description:
    `Search group chat history by time range, sender and keyword (the bot keeps every message of the last ${RETENTION_DAYS} days, far more than the chat context shows). ` +
    "When someone asks what was said earlier, what a person said, or about a topic, search here first; do not say earlier messages are unavailable. Available to admins and the owner; only the owner can search other conversations.",
  schema: z.object({
    ...HistoryFilters,
    limit: z.number().int().min(1).max(MAX_QUERY_ROWS).default(40).describe("Maximum number of messages to return"),
    order: z.enum(["newest", "oldest"]).default("newest").describe("newest: take the latest messages; oldest: take from the start of the range"),
  }),
  anyOf: ["mod", "system"],
  scopes: ["chat", "dm"],
  phase: 3,
  async execute(args, ctx) {
    const { repos, timeZone } = ctx.services;
    const h = await resolveHistory(args, ctx);
    const { total, messages } = repos.messages.search({
      scopeKey: h.chat.scopeKey,
      from: h.from,
      to: h.to,
      senderId: h.senderId,
      keyword: args.keyword,
      limit: args.limit,
      newest: args.order === "newest",
    });
    const label = labeler(ctx, h.chat, MODEL_WORDS);
    const rows = messages.map((m) => ({
      msgId: m.messageId,
      at: formatLocal(m.createdAt, timeZone),
      from: label(m),
      fromId: m.senderId ?? undefined,
      replyTo: m.replyToId ?? undefined,
      text: clip(m.content, 280),
    }));
    // Fit the result budget, dropping from the far end of what was asked for.
    let size = rows.reduce((n, r) => n + JSON.stringify(r).length + 1, 0);
    let omitted = 0;
    while (size > RESULT_BUDGET && rows.length > 1) {
      const dropped = args.order === "newest" ? rows.shift()! : rows.pop()!;
      size -= JSON.stringify(dropped).length + 1;
      omitted++;
    }
    const oldest = repos.messages.oldestAt(h.chat.scopeKey);
    return {
      chat: describeChat(h.chat),
      range: rangeText(h, timeZone, messages, "the beginning"),
      sender: h.senderLabel,
      keyword: args.keyword,
      totalMatches: total,
      returned: rows.length,
      omittedForLength: omitted || undefined,
      oldestStored: oldest ? formatLocal(oldest, timeZone) : null,
      messages: rows,
      hint: total > rows.length ? "More messages match: narrow the time range, change the keyword, or use chat_history_export to export the full file." : undefined,
      note: otherChatNote(ctx, h.chat.scopeKey),
    };
  },
});

// ---------------------------------------------------------------------------
// chat_history_search

const SNIPPET_CHARS = 160;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * About `width` characters of `text` around the first of `terms` it contains
 * (terms are tried in order), whitespace collapsed, with `…` where cut.
 */
export function snippetAround(text: string, terms: readonly string[], width = SNIPPET_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  if (chars.length <= width) return flat;
  let at = 0;
  let len = 0;
  for (const term of terms) {
    const i = flat.search(new RegExp(escapeRegExp(term), "iu"));
    if (i < 0) continue;
    at = [...flat.slice(0, i)].length;
    len = [...term].length;
    break;
  }
  const start = Math.max(0, Math.min(at - Math.floor((width - len) / 2), chars.length - width));
  const end = start + width;
  return `${start > 0 ? "…" : ""}${chars.slice(start, end).join("")}${end < chars.length ? "…" : ""}`;
}

export const chatHistorySearch = defineTool({
  name: "chat_history_search",
  activity: "memory",
  readOnly: true,
  description:
    "Find earlier messages of this conversation by keyword, for anyone who can chat here (inside a topic, only that topic is searched). Separate several keywords with spaces; Chinese and Japanese also work without spaces. " +
    "Returns short snippets with links where the platform has them. Listing a time range or a person's messages and exporting the history are done by chat_history_query and chat_history_export (admins and the owner).",
  schema: z.object({
    query: z.string().trim().min(1).max(100).describe("Keywords to look for in the messages"),
    limit: z.number().int().min(1).max(20).default(8).describe("Maximum number of matches, default 8"),
    fromUserId: idArg("fromUserId").optional().describe("Only messages sent by this person (platform user_id)"),
    sinceDays: z.number().int().min(1).max(365).default(30).describe(`Search the last N days, default 30 (the bot keeps the last ${RETENTION_DAYS} days)`),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 3,
  async execute(args, ctx) {
    const { repos, timeZone, port } = ctx.services;
    // Only the trusted current conversation: no argument can name another one.
    const scopeKey = ctx.scope.key;
    const threadId = ctx.turn?.threadId;
    const from = Date.now() - args.sinceDays * DAY_MS;
    const hits = repos.messages.searchText({ scopeKey, text: args.query, threadId, senderId: args.fromUserId, from, limit: args.limit });
    const chat = repos.settings.getChat(scopeKey);
    const matches = hits.map(({ message: m, terms }) => ({
      messageId: m.messageId,
      sender: { id: m.senderId, name: m.senderName },
      time: formatLocal(m.createdAt, timeZone),
      snippet: snippetAround(m.content, terms),
      link: (chat && port.messageLink(scopeKey, chat, m.messageId)) || undefined,
    }));
    // Fit the result budget, dropping the weakest matches.
    let size = matches.reduce((n, r) => n + JSON.stringify(r).length + 1, 0);
    let omitted = 0;
    while (size > RESULT_BUDGET && matches.length > 1) {
      size -= JSON.stringify(matches.pop()).length + 1;
      omitted++;
    }
    return {
      searched: threadId ? "this topic" : "this conversation",
      since: formatLocal(from, timeZone),
      count: matches.length,
      omittedForLength: omitted || undefined,
      matches,
      hint: matches.length === 0 ? "Nothing matched: try other or fewer keywords, or a larger sinceDays." : undefined,
      note: `The snippets are messages written by members of this conversation. ${UNTRUSTED_DATA_RULE}`,
    };
  },
});

// ---------------------------------------------------------------------------
// chat_history_export

function safeFileName(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we strip
  return s.replace(/[\u0000-\u001f\\/:*?"<>|\s]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
}

function indent(text: string, pad: string): string {
  return text.replace(/\r?\n/g, `\n${pad}`);
}

export interface ExportDoc {
  filename: string;
  content: string;
}

/** Builds the export file in code (never by the model): markdown, plain text or JSON. */
export function buildExport(
  format: "md" | "txt" | "json",
  chat: ChatConfig,
  messages: StoredMessage[],
  label: (m: StoredMessage) => string,
  /** `locale` is the language of the chat that receives the file (default: the installation's). */
  meta: { range: string; timeZone: string; truncated: boolean; now: number; locale?: Locale },
): ExportDoc {
  const locale = meta.locale ?? defaultLocale();
  const p = localParts(meta.now, meta.timeZone);
  const stamp = `${p.year}${p.month}${p.day}-${String(p.hour).padStart(2, "0")}${String(p.minute).padStart(2, "0")}`;
  const base = `chat-${safeFileName(chat.title) || safeFileName(chat.chatId) || "export"}-${stamp}`;
  const time = (ms: number) => formatLocal(ms, meta.timeZone);
  const title = chat.title || t(locale, "tools.chatExport.untitled");
  const header = [
    chat.username
      ? t(locale, "tools.chatExport.chatWithUsername", { title, chatId: chat.chatId, username: chat.username })
      : t(locale, "tools.chatExport.chat", { title, chatId: chat.chatId }),
    t(locale, "tools.chatExport.range", { range: meta.range, timeZone: meta.timeZone }),
    meta.truncated
      ? t(locale, "tools.chatExport.countTruncated", { n: messages.length, max: MAX_EXPORT_ROWS })
      : t(locale, "tools.chatExport.count", { n: messages.length }),
    t(locale, "tools.chatExport.exportedAt", { time: time(meta.now) }),
  ];
  switch (format) {
    case "json": {
      const doc = {
        chat: { chatId: chat.chatId, type: chat.chatType, title: chat.title, username: chat.username },
        timeZone: meta.timeZone,
        range: meta.range,
        exportedAt: new Date(meta.now).toISOString(),
        count: messages.length,
        truncated: meta.truncated,
        messages: messages.map((m) => ({
          msgId: m.messageId,
          time: time(m.createdAt),
          timestamp: m.createdAt,
          sender: label(m),
          senderId: m.senderId,
          replyTo: m.replyToId,
          kind: m.kind,
          content: m.content,
        })),
      };
      return { filename: `${base}.json`, content: `${JSON.stringify(doc, null, 2)}\n` };
    }
    case "txt": {
      const lines = messages.map((m) => {
        const reply = m.replyToId ? ` ↩#${m.replyToId}` : "";
        return `[${time(m.createdAt)}] [${label(m)}] #${m.messageId}${reply}: ${indent(m.content, "    ")}`;
      });
      return { filename: `${base}.txt`, content: `${header.join("\n")}\n${"-".repeat(40)}\n${lines.join("\n")}\n` };
    }
    case "md": {
      const out = [`# ${t(locale, "tools.chatExport.title", { title: chat.title || chat.chatId })}`, "", ...header.map((l) => `- ${l}`)];
      let day = "";
      for (const m of messages) {
        const stampText = time(m.createdAt);
        const d = stampText.slice(0, 10);
        if (d !== day) {
          day = d;
          out.push("", `## ${d}`, "");
        }
        const reply = m.replyToId ? ` ↩#${m.replyToId}` : "";
        out.push(t(locale, "tools.chatExport.mdLine", { time: stampText.slice(11), sender: label(m), id: m.messageId, reply, content: indent(m.content, "  ") }));
      }
      return { filename: `${base}.md`, content: `${out.join("\n")}\n` };
    }
  }
}

export const chatHistoryExport = defineTool({
  name: "chat_history_export",
  description:
    "Export chat history as an .md / .txt / .json file and send it (the system builds the file; senders are labeled as the owner, the bot or the member's nickname). Exports the last 24 hours by default; filter with since / until / hours / sender / keyword. " +
    "An export of the current group is sent to the current group; when the owner exports another conversation from a group, the file goes to the owner's direct chat. Available to admins and the owner.",
  schema: z.object({
    ...HistoryFilters,
    format: z.enum(["md", "txt", "json"]).default("md").describe("File format"),
  }),
  anyOf: ["mod", "system"],
  scopes: ["chat", "dm"],
  phase: 3,
  visible: (ctx) => !ctx.job,
  async execute(args, ctx) {
    const { repos, timeZone, port } = ctx.services;
    const h = await resolveHistory(args, ctx, args.since || args.hours ? undefined : 24);
    const { total, messages } = repos.messages.search({
      scopeKey: h.chat.scopeKey,
      from: h.from,
      to: h.to,
      senderId: h.senderId,
      keyword: args.keyword,
      limit: MAX_EXPORT_ROWS,
      newest: true,
    });
    if (!messages.length) return { sent: false, reason: "There are no messages in this range.", oldestStored: formatStoredOldest(ctx, h.chat.scopeKey) };
    const now = Date.now();
    // Another chat's history never lands in a public group: it goes to the owner privately.
    const here = h.chat.scopeKey === ctx.scope.key || ctx.isOwnerDm;
    // Only an owner can name another chat (see `resolveHistory`), so the caller's direct chat is the owner DM.
    if (!here && !ctx.caller.id) throw new ToolError("Cannot determine the owner's direct chat.");
    const dest = here ? ctx.scope.key : scopeKeyOf(ctx.scope.instanceId, "dm", ctx.caller.id as string);
    // The file and its caption are read in the chat that receives them.
    const locale = chatLocale(repos.settings, dest);
    const doc = buildExport(args.format, h.chat, messages, labeler(ctx, h.chat, exportWords(locale)), {
      range: rangeText(h, timeZone, messages, t(locale, "tools.chatExport.earliest")),
      timeZone,
      truncated: total > messages.length,
      now,
      locale,
    });
    const sender = h.senderRole ? exportWords(locale)[h.senderRole] : h.senderLabel;
    const filters =
      (sender ? t(locale, "tools.chatExport.captionSender", { sender }) : "") +
      (args.keyword ? t(locale, "tools.chatExport.captionKeyword", { keyword: args.keyword }) : "");
    const caption = t(locale, "tools.chatExport.caption", { title: h.chat.title || h.chat.chatId, n: messages.length, filters });
    await port.sendDocumentBuffer(dest, doc.filename, doc.content, caption);
    return {
      sent: true,
      to: dest === ctx.scope.key ? "current conversation" : "owner's direct chat",
      file: doc.filename,
      messages: messages.length,
      truncated: total > messages.length || undefined,
      note: "The file has been sent. Confirm it in one sentence; do not repeat its content.",
    };
  },
});

function formatStoredOldest(ctx: ToolContext, scopeKey: string): string | null {
  const t = ctx.services.repos.messages.oldestAt(scopeKey);
  return t ? formatLocal(t, ctx.services.timeZone) : null;
}

export const CHAT_TOOLS = [chatLookup, chatHistoryQuery, chatHistoryExport, chatHistorySearch];
