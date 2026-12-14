import type { ChatConfig, ChatConfigPatch, SettingsRepo } from "../db/repo/settings";
import { SELF_SERVICE_KINDS, type SelfServiceKind } from "../tools/groups";

export const SELF_REQUESTS = "self_service_requests";
export const DAY = 86_400_000;
const MAX_ENTRIES = 300;
const RETENTION = 30 * DAY;

/** The only changes a private owner button may make. */
export const SWITCHES = {
  self_mute: { selfMuteMaxSec: 600 },
  self_kick: { selfKick: true },
  self_delete: { selfDeleteMaxMin: 60 },
  self_remind: { selfRemind: true },
} as const satisfies Record<SelfServiceKind, ChatConfigPatch>;

export function enabled(chat: ChatConfig, kind: SelfServiceKind): boolean {
  switch (kind) {
    case "self_mute": return chat.selfMuteMaxSec > 0;
    case "self_kick": return chat.selfKick;
    case "self_delete": return chat.selfDeleteMaxMin > 0;
    case "self_remind": return chat.selfRemind;
  }
}

/** A request longer than this (in characters, after Unicode normalization) is talk about the subject, not the request. */
const SELF_REQUEST_MAX_CHARS = 80;
/** Characters that show nothing and would let a text slip past a pattern. */
const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;
const POLITE = "(?:please,? |pls,? |can you |could you |would you |hey,? )*";
/** How an English request may end: a word of courtesy and punctuation, nothing else. */
const THANKS = "(?:,? ?(?:please|pls|thanks|thank you|now))*[\\s.!]*$";
const DURATION = "(?:\\d+|an?|one|two|three|five|ten|half an?) ?(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)";
// i18n-exempt-begin: matches how people word a request, in the languages the console ships
/** The only words that may stand before a request: courtesy, never a subject, a negation or a quotation. */
const QING = "(?:请|麻烦|拜托|劳驾|帮忙|快点?|来)*";
const NUM = "[\\d一二两三四五六七八九十百半几]+";
const HOW_LONG = `(?:${NUM}个?(?:秒钟?|分钟?|小时|钟头|天|日|周|星期|礼拜|个月|月)半?)`;
/** How a Chinese request ends: a particle, a word of courtesy and punctuation, nothing else. */
const END = "(?:吧|啊|呗|嘛|好吗|可以吗|行吗|谢谢|[\\p{P}])*$";
/** A time may stand before "remind me" (in ten minutes, tomorrow at eight); a subject or a negation may not. */
const WHEN = "在?[\\d一二两三四五六七八九十半个点分秒钟小时天周月号日年明后今早晚上下午中凌晨每星期礼拜:.过再等]{0,14}";
const WHICH = "(?:刚才|刚刚|刚|上面|前面|之前|最近)?发?的?(?:那|这|上)?(?:\\d+|[几一二两三四五六七八九十])?条?(?:消息|发言|话)";
/**
 * How members ask for each action without calling the bot, in the words people use. A fixed list, on purpose:
 * whether a message wakes the bot is decided by rules, never by a model. CJK patterns are matched with the
 * spaces taken out. A request for a mute, for leaving or for deleting is the whole message: the action, how long
 * or how many, a word of courtesy. Anything more ("mute me? no thanks", "the one who muted me", another person as
 * the object) is talk about the subject and wakes nobody. A reminder carries free text, so only its opening is
 * fixed: an optional time, then "remind me" with the speaker as the one reminded.
 */
const SELF_REQUEST_PATTERNS: Record<SelfServiceKind, { latin: RegExp; cjk: RegExp }> = {
  self_mute: {
    latin: new RegExp(`^${POLITE}(?:mute|silence|gag) me(?: (?:for )?${DURATION})?${THANKS}`, "i"),
    cjk: new RegExp(`^${QING}(?:(?:禁言|口球|封口)(?:一下)?我|(?:把|给|让|帮)我(?:禁言|闭嘴|口球|封口)|我(?:想|要|申请|求)被?(?:禁言|口球)|求(?:禁言|口球))(?:一下)?${HOW_LONG}?${END}`, "u"),
  },
  self_kick: {
    latin: new RegExp(`^${POLITE}(?:(?:kick|boot) me(?: out)?|remove me|let me leave)(?: (?:from|out of) (?:here|(?:the|this) (?:group|chat)))?(?: (?:the|this) (?:group|chat))?${THANKS}`, "i"),
    cjk: new RegExp(`^${QING}(?:踢我|(?:把|给|让|帮)我(?:踢了?|移出|请出|送走)|送我(?:飞机|出群)|我(?:想|要|申请|求)被(?:踢|移出)|让我(?:退出?|离开|退群))(?:出去|出群聊?|群聊?|本群|这个群)?${END}`, "u"),
  },
  self_delete: {
    latin: new RegExp(`^${POLITE}(?:delete|remove) my (?:(?:last|recent|previous|latest) )?(?:(?:\\d+|two|three|four|five|few) )?(?:messages?|msgs?)${THANKS}`, "i"),
    cjk: new RegExp(`^${QING}(?:(?:删|撤回)(?:掉|除|了)?我${WHICH}|把我${WHICH}(?:都|全)?(?:删|撤回)(?:掉|除|了)?)${END}`, "u"),
  },
  self_remind: {
    latin: new RegExp(`^${POLITE}(?:remind me(?=$| (?:in|at|to|on|about|of|tomorrow|tonight|today|every|when|that|next|this|after|later|\\d))|set (?:me )?a reminder(?=$|[\\s.!,:]))`, "i"),
    cjk: new RegExp(`^${QING}${WHEN}提醒我(?!们|俩|妈|爸|爷|奶|哥|姐|弟|妹|老|儿子|女儿|女朋|男朋|家|朋友|同|的)`, "u"),
  },
};
// i18n-exempt-end

/**
 * The self-service action a message asks for by a fixed phrase, when this group has switched that action on.
 * It only decides that the bot looks at the message; the tool still checks the speaker and the group's limit.
 * The text is compared in its compatibility form (full-width letters and digits count as plain ones) without
 * invisible characters; a mention of anyone is never a request of one's own.
 */
export function selfRequest(text: string, chat: ChatConfig): SelfServiceKind | null {
  const plain = text.normalize("NFKC").replace(INVISIBLE, "").trim();
  if (!plain || [...plain].length > SELF_REQUEST_MAX_CHARS || plain.includes("@")) return null;
  const latin = plain.replace(/\s+/g, " ").replace(/[‘’]/g, "'");
  const cjk = latin.replace(/ /g, "");
  for (const kind of SELF_SERVICE_KINDS) {
    if (!enabled(chat, kind)) continue;
    const { latin: a, cjk: b } = SELF_REQUEST_PATTERNS[kind];
    if (a.test(latin) || b.test(cjk)) return kind;
  }
  return null;
}

interface Signal {
  count: number;
  lastAt: number;
  noticeAt?: number;
  resolvedAt?: number;
  keptOffAt?: number;
}

export const requestKey = (scopeKey: string, kind: SelfServiceKind) => scopeKey + "|" + kind;
export const keptOff = (row: Signal, now: number) => row.keptOffAt !== undefined && now - row.keptOffAt < RETENTION;

/** No identities, prompts, titles or message text. A single save can cover many groups. */
export function requests(settings: SettingsRepo, now: number): Map<string, Signal> {
  const rows = new Map<string, Signal>();
  try {
    const stored = JSON.parse(settings.get(SELF_REQUESTS) ?? "{}") as Record<string, Signal>;
    for (const [key, row] of Object.entries(stored)) {
      if (Number.isSafeInteger(row?.count) && row.count > 0 && Number.isFinite(row.lastAt) &&
          (now - row.lastAt < RETENTION || keptOff(row, now))) rows.set(key, row);
    }
  } catch {
    // A damaged hint has no effect on the switches.
  }
  return rows;
}

export function record(rows: Map<string, Signal>, key: string, now: number): Signal | undefined {
  const previous = rows.get(key);
  // Dropping an active cooldown would allow repeated notices. Prefer missing a hint instead.
  if (!previous && rows.size >= MAX_ENTRIES) {
    const oldest = [...rows].find(([, row]) => !keptOff(row, now) && now - (row.noticeAt ?? -Infinity) >= DAY);
    if (!oldest) return;
    rows.delete(oldest[0]);
  }
  const row = { ...previous, resolvedAt: undefined, count: (previous?.resolvedAt === undefined ? previous?.count ?? 0 : 0) + 1, lastAt: now };
  rows.delete(key);
  rows.set(key, row);
  return row;
}

export function saveRequests(settings: SettingsRepo, rows: Map<string, Signal>): void {
  settings.set(SELF_REQUESTS, JSON.stringify(Object.fromEntries(rows)));
}

export function wanted(settings: SettingsRepo, groups: ChatConfig[], now: number) {
  const rows = requests(settings, now);
  const hints = [];
  if (!rows.size) return [];
  for (const chat of groups) {
    for (const kind of SELF_SERVICE_KINDS) {
      const row = rows.get(requestKey(chat.scopeKey, kind));
      if (!row || row.resolvedAt !== undefined || now - row.lastAt >= 7 * DAY || keptOff(row, now) || enabled(chat, kind)) continue;
      hints.push({ code: "self_service_wanted" as const, scopeKey: chat.scopeKey, title: chat.title || chat.chatId, kind, count: row.count });
    }
  }
  return hints;
}
