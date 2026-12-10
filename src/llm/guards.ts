/**
 * Guards over what a model says it did (v0.6.0, CV-5).
 *
 * Some models answer "done, I banned them" without calling any tool. The
 * agent loop asks once more when a reply claims a side effect and no tool ran.
 * The patterns are a table per language: each one matches an affirmative,
 * completed action and skips negated forms ("还没删", "I have not deleted").
 */

export interface ClaimPatterns {
  /** BCP 47 language tag the patterns are written for. */
  language: string;
  patterns: readonly RegExp[];
}

const ZH_VERBS = "封禁|踢出|禁言|删除|删掉|清空|写入|保存|记住|写进群规|置顶|发布|发出|发送|更新|修改|创建|设置|放行";

const ZH: ClaimPatterns = {
  language: "zh",
  patterns: [
    new RegExp(`(?<![未没不无别])(?:已经处理好|已处理好|已(?:经)?(?:永久)?(?:${ZH_VERBS})|已被(?:永久)?(?:封禁|踢出|禁言|删除|清空)|一并(?:删除|清空)了|规矩也写进)`, "u"),
    // "已经把他封禁了", "已把这条消息删除": the object sits between "把" and the verb.
    new RegExp(`(?<![未没不无别])已(?:经)?把[^，。！？!?\\n]{1,20}?(?:永久)?(?:${ZH_VERBS})`, "u"),
  ],
};

const EN_VERBS =
  "banned|unbanned|kicked|muted|unmuted|deleted|removed|cleared|saved|stored|remembered|pinned|unpinned|published|posted|sent|updated|changed|created|scheduled|configured|approved|added";

const EN: ClaimPatterns = {
  language: "en",
  patterns: [
    // "I've banned …", "I have now saved …", "I just deleted …"
    new RegExp(`\\bI(?:'ve| have)?(?: already| just| now| successfully)? (?:${EN_VERBS})\\b`, "i"),
    // "… has been banned", "… have been deleted", "… is now pinned"
    // Not after a condition or a question ("once it has been deleted", "whether it has been saved").
    new RegExp(`(?<!\\b(?:whether|if|once|until|when|after|unless)\\b[^.?!]{0,60})\\b(?:has|have) (?:now |already |successfully )?been (?:${EN_VERBS})\\b`, "i"),
    new RegExp(`\\b(?:is|are) now (?:${EN_VERBS})\\b`, "i"),
  ],
};

const JA: ClaimPatterns = {
  language: "ja",
  patterns: [
    /(?:削除|消去|保存|記憶|登録|設定|作成|更新|変更|送信|投稿|公開|追加|禁止|追放|ミュート|キック|ピン留め|固定)(?:を)?(?:しました|いたしました|済みです|しておきました|完了しました)/u,
  ],
};

/** Languages the guard knows; extend the table, never the loop. */
export const CLAIM_PATTERNS: readonly ClaimPatterns[] = [ZH, EN, JA];

/** Whether `text` claims a completed side effect in any known language. */
export function looksLikeUnperformedActionClaim(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return CLAIM_PATTERNS.some((table) => table.patterns.some((pattern) => pattern.test(trimmed)));
}
