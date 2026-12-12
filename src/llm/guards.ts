// i18n-exempt-begin: examples of what models write, matched by the patterns below
/**
 * Guards over what a model says it did (v0.6.0, CV-5).
 *
 * Some models answer "done, I banned them" without calling any tool. The
 * agent loop asks once more when a reply claims a side effect and no tool ran.
 * The patterns are a table per language: each one matches an affirmative,
 * completed action and skips negated forms ("还没删", "I have not deleted").
 *
 * A turn that only read (a search, a fetch) is a second case: the reply may
 * rightly report a finished state it read ("the issue has been closed"), so
 * only a claim the bot makes about itself counts there (`own`: "I've banned
 * him", "已经把他封禁了").
 */
// i18n-exempt-end

export interface ClaimPatterns {
  /** BCP 47 language tag the patterns are written for. */
  language: string;
  patterns: readonly RegExp[];
  /** The subset that can only be read as the bot's own act; a report of something it read never matches. */
  own: readonly RegExp[];
}

// i18n-exempt-begin: patterns matching what models write in each language
const ZH_VERBS = "封禁|踢出|禁言|删除|删掉|清空|写入|保存|记住|写进群规|置顶|发布|发出|发送|更新|修改|创建|设置|放行";

const ZH_BA = new RegExp(`(?<![未没不无别])已(?:经)?把[^，。！？!?\\n]{1,20}?(?:永久)?(?:${ZH_VERBS})`, "u");

const ZH: ClaimPatterns = {
  language: "zh",
  patterns: [
    new RegExp(`(?<![未没不无别])(?:已经处理好|已处理好|已(?:经)?(?:永久)?(?:${ZH_VERBS})|已被(?:永久)?(?:封禁|踢出|禁言|删除|清空)|一并(?:删除|清空)了|规矩也写进)`, "u"),
    // "已经把他封禁了", "已把这条消息删除": the object sits between "把" and the verb.
    ZH_BA,
  ],
  own: [
    ZH_BA,
    // "我已经删除了", "我刚把它发出去了"
    new RegExp(`我(?:已经|已|刚刚|刚)(?:把[^，。！？!?\\n]{1,20}?)?(?:永久)?(?:${ZH_VERBS})`, "u"),
  ],
};

const EN_VERBS =
  "banned|unbanned|kicked|muted|unmuted|deleted|removed|cleared|saved|stored|remembered|pinned|unpinned|published|posted|sent|updated|changed|created|scheduled|configured|approved|added";

const EN_FIRST_PERSON = new RegExp(`\\bI(?:'ve| have)?(?: already| just| now| successfully)? (?:${EN_VERBS})\\b`, "i");

const EN: ClaimPatterns = {
  language: "en",
  patterns: [
    // "I've banned …", "I have now saved …", "I just deleted …"
    EN_FIRST_PERSON,
    // "… has been banned", "… have been deleted", "… is now pinned"
    // Not after a condition or a question ("once it has been deleted", "whether it has been saved").
    new RegExp(`(?<!\\b(?:whether|if|once|until|when|after|unless)\\b[^.?!]{0,60})\\b(?:has|have) (?:now |already |successfully )?been (?:${EN_VERBS})\\b`, "i"),
    new RegExp(`\\b(?:is|are) now (?:${EN_VERBS})\\b`, "i"),
  ],
  own: [EN_FIRST_PERSON],
};

const JA: ClaimPatterns = {
  language: "ja",
  patterns: [
    /(?:削除|消去|保存|記憶|登録|設定|作成|更新|変更|送信|投稿|公開|追加|禁止|追放|ミュート|キック|ピン留め|固定)(?:を)?(?:しました|いたしました|済みです|しておきました|完了しました)/u,
  ],
  // Japanese drops the subject, so a completed form cannot be told from a report.
  own: [],
};
// i18n-exempt-end

// i18n-exempt-begin: patterns matching what models write in each language
/**
 * A reply that announces a mute, a removal, a ban or deleted messages (AD-3). Checked in a turn that was
 * offered no tool for any of them, where such a sentence cannot be true whatever else the turn did.
 * Narrower than the tables above: "deleted" counts only when it is about messages, because a turn may
 * rightly have deleted a memory or a file.
 */
const MEMBER_ACTION_CLAIMS: readonly RegExp[] = [
  /(?<![未没不无别])(?:已(?:经)?|刚刚?)(?:被)?(?:把[^，。！？!?\n]{1,20}?)?(?:永久)?(?:封禁|踢出|禁言|移出)/u,
  /(?<![未没不无别要想能可])(?:封禁|踢出|禁言)了/u,
  /(?<![未没不无别])(?:已(?:经)?|刚刚?)(?:把)?[^，。！？!?\n]{0,16}消息[^，。！？!?\n]{0,8}(?:删除|删掉|撤回|清空)/u,
  /(?<![未没不无别])(?:已(?:经)?|刚刚?)(?:删除|删掉|撤回|清空)了?[^，。！？!?\n]{0,16}消息/u,
  /\bI(?:'ve| have)?(?: already| just| now| successfully)? (?:banned|kicked|muted)\b/i,
  /(?<!\b(?:whether|if|once|until|when|after|unless)\b[^.?!]{0,60})\b(?:has|have|is|are|was|were) (?:now |already |successfully )?(?:been )?(?:banned|kicked|muted)\b/i,
  /\bI(?:'ve| have)?(?: already| just| now| successfully)? (?:deleted|removed)\b[^.?!\n]{0,40}\bmessages?\b/i,
  /\bmessages? (?:has|have|was|were) (?:now |already |successfully )?(?:been )?(?:deleted|removed)\b/i,
  /(?:ミュート|キック|追放|BAN|バン)(?:を)?(?:しました|いたしました|済みです|しておきました)/u,
];
// i18n-exempt-end

/** Whether `text` says a member was muted, removed or banned, or that messages were deleted. */
export function looksLikeMemberActionClaim(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return MEMBER_ACTION_CLAIMS.some((pattern) => pattern.test(trimmed));
}

/** Languages the guard knows; extend the table, never the loop. */
export const CLAIM_PATTERNS: readonly ClaimPatterns[] = [ZH, EN, JA];

/** Whether `text` claims a completed side effect in any known language. */
export function looksLikeUnperformedActionClaim(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return CLAIM_PATTERNS.some((table) => table.patterns.some((pattern) => pattern.test(trimmed)));
}

/** Whether `text` says the bot itself completed a side effect ("I've deleted it"); a state it merely reports does not count. */
export function looksLikeOwnActionClaim(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return CLAIM_PATTERNS.some((table) => table.own.some((pattern) => pattern.test(trimmed)));
}
