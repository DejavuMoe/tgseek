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

/** A request longer than this is talk about the subject, not the request itself. */
const SELF_REQUEST_MAX_CHARS = 80;
const POLITE = "(?:please |pls |can you |could you |would you |hey,? )*";
// i18n-exempt-begin: matches how people word a request, in the languages the console ships
/** The only words that may stand before a request: courtesy, never a subject, a negation or a quotation. */
const QING = "(?:请|麻烦|拜托|劳驾|帮忙|快点?|来)*";
/** What may follow a request for a mute: nothing, how long, a particle or punctuation; never who or what else. */
const AFTER_MUTE = "(?=$|[\\d一二两三四五六七八九十半几个吧了啊呗嘛\\p{P}])";
/** How a request to leave ends: a particle and punctuation, nothing more. */
const END = "(?:吧|啊|呗|嘛|了)*[\\p{P}]*$";
/** A time may stand before "remind me" (in ten minutes, tomorrow at eight); a subject or a negation may not. */
const WHEN = "[\\d一二两三四五六七八九十半个点分秒钟小时天周月号日年明后今早晚上下午中凌晨每星期礼拜:：.过再等]{0,14}";
/** A quotation, a mention or a question about the words is talk about a request, not a request. */
const NOT_A_REQUEST = /["“”„‟«»「」『』‘’@＠]|什么意思|啥意思|是什么|怎么|为什么|为啥|\b(?:what|why|how|mean|means)\b/i;
/**
 * How members ask for each action without calling the bot, in the words people use. A fixed list, on purpose:
 * whether a message wakes the bot is decided by rules, never by a model. CJK patterns are matched with the
 * spaces taken out. The request opens the message: a sentence about someone else ("he muted me"), a negation
 * ("don't mute me") and a quotation never match, because nothing but courtesy may stand before the request.
 */
const SELF_REQUEST_PATTERNS: Record<SelfServiceKind, { latin: RegExp; cjk: RegExp }> = {
  self_mute: {
    latin: new RegExp(`^${POLITE}(?:mute|silence|gag) me(?=$|[\\s\\p{P}])(?! (?:and|or|if|when|because|again)\\b)`, "iu"),
    cjk: new RegExp(`^${QING}(?:(?:禁言|口球|封口)(?:一下)?我|(?:把|给|让)我(?:禁言|闭嘴|口球|封口)|我(?:想|要|申请|求)被?(?:禁言|口球)|求(?:禁言|口球))${AFTER_MUTE}`, "u"),
  },
  self_kick: {
    latin: new RegExp(`^${POLITE}(?:(?:kick|boot) me(?: out)?|remove me)(?: (?:from|out of) (?:here|(?:the|this) (?:group|chat)))?[\\s\\p{P}]*$`, "iu"),
    cjk: new RegExp(`^${QING}(?:踢了?我|(?:把|给|让)我(?:踢了?|移出|请出|送走)|送我(?:飞机|出群)|我(?:想|要|申请|求)被(?:踢|移出))(?:出去|出群|群)?${END}`, "u"),
  },
  self_delete: {
    latin: new RegExp(`^${POLITE}(?:delete|remove) my (?:(?:last|recent|previous|latest) )?(?:\\d+ )?(?:messages?|msgs?)\\b`, "i"),
    cjk: new RegExp(`^${QING}(?:(?:删|撤回)(?:掉|除|了)?我(?:刚才|刚刚|上面|前面|之前|最近)?发?的?(?:那|这|上)?(?:\\d+|几|一|两|三)?条?(?:消息|发言|话)|把我(?:刚才|刚刚|上面|前面|之前|最近)?发?的[^他她它]{0,10}(?:删|撤回))`, "u"),
  },
  self_remind: {
    latin: new RegExp(`^${POLITE}(?:remind me\\b|set (?:me )?a reminder\\b)`, "i"),
    cjk: new RegExp(`^${QING}${WHEN}提醒我`, "u"),
  },
};
/** Someone else as the object: "mute him", "kick them". Reminders may name others ("remind me to call him"). */
const ABOUT_OTHERS = /他|她|它|别人|大家|你们|群主|管理|\b(?:him|her|them|everyone|admin)\b/i;
// i18n-exempt-end

/**
 * The self-service action a message asks for by a fixed phrase, when this group has switched that action on.
 * It only decides that the bot looks at the message; the tool still checks the speaker and the group's limit.
 */
export function selfRequest(text: string, chat: ChatConfig): SelfServiceKind | null {
  const latin = text.replace(/\s+/g, " ").trim();
  if (!latin || latin.length > SELF_REQUEST_MAX_CHARS || NOT_A_REQUEST.test(latin)) return null;
  const cjk = latin.replace(/ /g, "");
  for (const kind of SELF_SERVICE_KINDS) {
    if (!enabled(chat, kind)) continue;
    if (kind !== "self_remind" && ABOUT_OTHERS.test(latin)) continue;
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
