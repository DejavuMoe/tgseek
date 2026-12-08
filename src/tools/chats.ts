import { z } from "zod";
import { parseForwardTag } from "../agent/inbound";
import type { StoredMessage } from "../db/repo/messages";
import type { ChatConfig } from "../db/repo/settings";
import { parseLocalDateTime, ScheduleError } from "../scheduler/schedule";
import { MESSAGE_RETENTION_MS } from "../scheduler/runner";
import { scopeKeyOf } from "../scope";
import { formatLocal, localParts } from "../util/time";
import { CHAT_TYPE_LABELS, describeChat, platformOf, resolveChat } from "./resolve";
import { defineTool, type ToolContext, ToolError } from "./types";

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
  return "这是其他会话的内容：只用来完成主人交代的事，在当前群里不要复述，只回复简短的执行确认。";
}

// ---------------------------------------------------------------------------
// chat_lookup

export const chatLookup = defineTool({
  name: "chat_lookup",
  description:
    "主人专用的跨会话查询（任何群里都能用）：list 列出机器人认识的群和频道；resolve 把 @用户名、名称或 chat_id 解析成具体会话（必要时向平台查询并检查机器人在那里的权限）；" +
    "owner_dm 读取主人私聊里最近几条消息（含转发来源，如「刚私聊发你了」「转发给你的那个频道」时使用）。在公开群里只用结果去办事，不要复述内容。",
  schema: z.object({
    action: z.enum(["list", "resolve", "owner_dm"]),
    query: ChatRef.optional().describe("resolve 必填：要解析的会话；list 可选：按名称过滤"),
    count: z.number().int().min(1).max(20).default(5).describe("owner_dm：读取最近几条，默认 5"),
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
        if (!args.query) throw new ToolError("resolve 需要 query。");
        const cfg = await resolveChat(ctx, args.query);
        return { chat: view(cfg), summary: describeChat(cfg) };
      }
      case "owner_dm": {
        // The caller is an owner (see `visible`), so their direct chat is the owner DM of this channel.
        const ownerId = ctx.caller.id;
        if (!ownerId) throw new ToolError("无法确定主人的私聊。");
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
                ? { type: origin.kind === "channel" ? "频道" : "群", title: origin.title, chatId: origin.chatId, username: origin.username ? `@${origin.username}` : undefined }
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
  chat: ChatRef.optional().describe("要查的会话，默认当前群；只有主人能查别的会话（@用户名、名称或 chat_id 都行）"),
  since: z.string().trim().max(32).optional().describe("开始时间 'YYYY-MM-DD' 或 'YYYY-MM-DD HH:MM'（机器人时区）"),
  until: z.string().trim().max(32).optional().describe("结束时间（不含），格式同 since；只写日期表示到那天结束"),
  hours: z.number().int().min(1).max(24 * 366).optional().describe("最近多少小时（没有 since 时生效）"),
  sender: ChatRef.optional().describe("只看某人：user_id、@用户名、显示名，或「主人」「机器人」"),
  keyword: z.string().trim().min(1).max(100).optional().describe("内容或昵称包含的关键词"),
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
    if (err instanceof ScheduleError) throw new ToolError(err.message);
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
  senderLabel?: string;
}

async function resolveHistory(args: HistoryArgs, ctx: ToolContext, defaultHours?: number): Promise<ResolvedHistory> {
  const { repos, timeZone, owners, port } = ctx.services;
  let chat: ChatConfig | null;
  if (args.chat !== undefined) {
    chat = await resolveChat(ctx, args.chat, ctx.caller.isOwner ? {} : { localOnly: true });
    if (!ctx.caller.isOwner && chat.scopeKey !== ctx.scope.key) {
      throw new ToolError("你又不是主人，只能查这个群自己的聊天记录。");
    }
  } else {
    chat = repos.settings.getChat(ctx.scope.key);
  }
  if (!chat) throw new ToolError("机器人还不认识这个会话。");

  const now = Date.now();
  const from = args.since ? parseWhen(args.since, timeZone, false) : args.hours ? now - args.hours * 3_600_000 : defaultHours ? now - defaultHours * 3_600_000 : undefined;
  const to = args.until ? parseWhen(args.until, timeZone, true) : undefined;
  if (from !== undefined && to !== undefined && from >= to) throw new ToolError("开始时间要早于结束时间。");

  let senderId: string | undefined;
  let senderLabel: string | undefined;
  if (args.sender) {
    const s = args.sender.trim();
    const me = port.identity(chat.instanceId);
    const platform = platformOf(ctx, chat.instanceId);
    if (/^(主人|owner)$/i.test(s)) {
      const ownerId = ctx.caller.isOwner && ctx.caller.id ? ctx.caller.id : owners.dmScopes(chat.instanceId)[0]?.chatId;
      if (!ownerId) throw new ToolError("这个通道还没有绑定主人。");
      [senderId, senderLabel] = [ownerId, "主人"];
    } else if (me && (/^(bot|你|你自己|机器人)$/i.test(s) || (me.username && s.replace(/^@/, "").toLowerCase() === me.username.toLowerCase()))) {
      [senderId, senderLabel] = [me.id, "机器人"];
    } else if (/^-?\d{1,32}$/.test(s) || repos.acl.getUser(platform, s)) {
      senderId = s;
      senderLabel = repos.acl.getUser(platform, s)?.displayName ?? s;
    } else {
      const hits = repos.acl.searchUsers(platform, s, 5, chat.scopeKey);
      if (!hits.length) throw new ToolError(`机器人不认识「${s}」这个人，换成 @用户名或 user_id 试试。`);
      const exact = hits.filter((u) => u.displayName === s || (u.username && `@${u.username}` === s.toLowerCase()));
      const pick = exact.length === 1 ? exact[0]! : hits.length === 1 ? hits[0]! : null;
      if (!pick) throw new ToolError(`「${s}」对得上好几个人：${hits.map((u) => `${u.displayName}(user_id:${u.userId})`).join("、")}，请说得更具体些。`);
      [senderId, senderLabel] = [pick.userId, pick.displayName];
    }
  }
  return { chat, from, to, senderId, senderLabel };
}

/** Sender labels for exports: [主人], [机器人], otherwise the member's known display name. */
function labeler(ctx: ToolContext, chat: Pick<ChatConfig, "instanceId">): (m: StoredMessage) => string {
  const { repos, owners, port } = ctx.services;
  const botId = port.identity(chat.instanceId)?.id;
  const platform = platformOf(ctx, chat.instanceId);
  const names = new Map<string, string>();
  return (m) => {
    if (m.senderId === null) return m.senderName || "频道";
    if (owners.isOwner(chat.instanceId, m.senderId)) return "主人";
    if (m.senderId === botId) return "机器人";
    let name = names.get(m.senderId);
    if (name === undefined) {
      name = repos.acl.getUser(platform, m.senderId)?.displayName || m.senderName || `user:${m.senderId}`;
      names.set(m.senderId, name);
    }
    return name;
  };
}

function rangeText(h: ResolvedHistory, timeZone: string, messages: StoredMessage[]): string {
  const start = h.from ?? messages[0]?.createdAt;
  const end = h.to ?? Date.now();
  return `${start !== undefined ? formatLocal(start, timeZone) : "最早"} — ${formatLocal(end, timeZone)}`;
}

// ---------------------------------------------------------------------------
// chat_history_query

export const chatHistoryQuery = defineTool({
  name: "chat_history_query",
  description:
    `按时间段、发言人、关键词查询群聊记录（机器人保存最近 ${RETENTION_DAYS} 天的全部消息，比聊天上下文里看到的多得多）。` +
    "有人问更早说过什么、某人说过什么、某个话题时先查这里，不要说拿不到更早的记录。管理员和主人可用；只有主人能查别的会话。",
  schema: z.object({
    ...HistoryFilters,
    limit: z.number().int().min(1).max(MAX_QUERY_ROWS).default(40).describe("最多返回几条"),
    order: z.enum(["newest", "oldest"]).default("newest").describe("newest：取最新的若干条；oldest：从时间段开头取"),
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
    const label = labeler(ctx, h.chat);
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
      range: rangeText(h, timeZone, messages),
      sender: h.senderLabel,
      keyword: args.keyword,
      totalMatches: total,
      returned: rows.length,
      omittedForLength: omitted || undefined,
      oldestStored: oldest ? formatLocal(oldest, timeZone) : null,
      messages: rows,
      hint: total > rows.length ? "匹配的更多：缩小时间段、换关键词或用 chat_history_export 导出完整文件。" : undefined,
      note: otherChatNote(ctx, h.chat.scopeKey),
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
  meta: { range: string; timeZone: string; truncated: boolean; now: number },
): ExportDoc {
  const p = localParts(meta.now, meta.timeZone);
  const stamp = `${p.year}${p.month}${p.day}-${String(p.hour).padStart(2, "0")}${String(p.minute).padStart(2, "0")}`;
  const base = `chat-${safeFileName(chat.title) || safeFileName(chat.chatId) || "export"}-${stamp}`;
  const time = (ms: number) => formatLocal(ms, meta.timeZone);
  const header = [
    `会话：${chat.title || "未命名"}（chat_id ${chat.chatId}${chat.username ? `，@${chat.username}` : ""}）`,
    `时间范围：${meta.range}（${meta.timeZone}）`,
    `消息数：${messages.length}${meta.truncated ? `（超过 ${MAX_EXPORT_ROWS} 条，只导出了最近的 ${MAX_EXPORT_ROWS} 条）` : ""}`,
    `导出时间：${time(meta.now)}`,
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
      const out = [`# 聊天记录：${chat.title || chat.chatId}`, "", ...header.map((l) => `- ${l}`)];
      let day = "";
      for (const m of messages) {
        const stampText = time(m.createdAt);
        const d = stampText.slice(0, 10);
        if (d !== day) {
          day = d;
          out.push("", `## ${d}`, "");
        }
        const reply = m.replyToId ? ` ↩#${m.replyToId}` : "";
        out.push(`- \`${stampText.slice(11)}\` **[${label(m)}]** #${m.messageId}${reply}：${indent(m.content, "  ")}`);
      }
      return { filename: `${base}.md`, content: `${out.join("\n")}\n` };
    }
  }
}

export const chatHistoryExport = defineTool({
  name: "chat_history_export",
  description:
    "把聊天记录导出成 .md / .txt / .json 文件发出（文件由系统生成，发言人标为 [主人]、[机器人] 或群友昵称）。默认导出最近 24 小时，可用 since / until / hours / sender / keyword 筛选。" +
    "导出当前群的记录发到当前群；主人在群里导出别的会话时，文件会私聊发给主人。管理员和主人可用。",
  schema: z.object({
    ...HistoryFilters,
    format: z.enum(["md", "txt", "json"]).default("md").describe("文件格式"),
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
    if (!messages.length) return { sent: false, reason: "这个范围内没有消息。", oldestStored: formatStoredOldest(ctx, h.chat.scopeKey) };
    const now = Date.now();
    const doc = buildExport(args.format, h.chat, messages, labeler(ctx, h.chat), {
      range: rangeText(h, timeZone, messages),
      timeZone,
      truncated: total > messages.length,
      now,
    });
    // Another chat's history never lands in a public group: it goes to the owner privately.
    const here = h.chat.scopeKey === ctx.scope.key || ctx.isOwnerDm;
    // Only an owner can name another chat (see `resolveHistory`), so the caller's direct chat is the owner DM.
    if (!here && !ctx.caller.id) throw new ToolError("无法确定主人的私聊。");
    const dest = here ? ctx.scope.key : scopeKeyOf(ctx.scope.instanceId, "dm", ctx.caller.id as string);
    const caption = `${h.chat.title || h.chat.chatId} 的聊天记录（${messages.length} 条${h.senderLabel ? `，只含 ${h.senderLabel}` : ""}${args.keyword ? `，关键词「${args.keyword}」` : ""}）`;
    await port.sendDocumentBuffer(dest, doc.filename, doc.content, caption);
    return {
      sent: true,
      to: dest === ctx.scope.key ? "当前会话" : "主人私聊",
      file: doc.filename,
      messages: messages.length,
      truncated: total > messages.length || undefined,
      note: "文件已经发出，回复里一句话确认即可，不要复述内容。",
    };
  },
});

function formatStoredOldest(ctx: ToolContext, scopeKey: string): string | null {
  const t = ctx.services.repos.messages.oldestAt(scopeKey);
  return t ? formatLocal(t, ctx.services.timeZone) : null;
}

export const CHAT_TOOLS = [chatLookup, chatHistoryQuery, chatHistoryExport];
