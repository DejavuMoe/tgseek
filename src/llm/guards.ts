// i18n-exempt-begin: examples of what models write, matched by the patterns below
/**
 * Guards over what a model says it did (v0.6.0).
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
const ZH_VERBS = "封禁|踢出|禁言|解禁|解封|删除|删掉|撤回|清空|写入|保存|记住|写进群规|置顶|发布|发出|发送|更新|修改|创建|设置|放行|压缩|转码|下载|安装";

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
    // "我已经删除了", "我刚把它发出去了", "我已帮你解封"
    new RegExp(`(?<![未没不无别])我(?:已经|已|刚刚|刚)(?:帮[^，。！？!?\\n]{0,8})?(?:把[^，。！？!?\\n]{1,20}?)?(?:永久)?(?:${ZH_VERBS})`, "u"),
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
    new RegExp(`\\b(?:is|are) now (?:${EN_VERBS})\\b(?<!\\b(?:microphone|mic|audio|sound|speakers?|device|volume) (?:is|are) now muted)`, "i"),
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
 * A reply that announces a mute, a removal, a ban or deleted messages. Checked in a turn that was
 * offered no tool for any of them, where such a sentence cannot be true whatever else the turn did.
 * Narrower than the tables above: "deleted" counts only when it is about messages, because a turn may
 * rightly have deleted a memory or a file.
 */
const ZH_MEMBER_ACTION_CLAIMS: readonly RegExp[] = [
  /(?<![未没不无别])(?:已(?:经)?|刚刚?)(?:被)?(?:把[^，。！？!?\n]{1,20}?)?(?:永久)?(?:封禁|踢出|禁言|移出)/u,
  /(?<![未没不无别要想能可])(?:封禁|踢出|禁言)了/u,
  /(?<![未没不无别])(?:已(?:经)?|刚刚?)(?:把)?[^，。！？!?\n]{0,16}消息[^，。！？!?\n]{0,8}(?:删除|删掉|撤回|清空)/u,
  /(?<![未没不无别])(?:已(?:经)?|刚刚?)(?:删除|删掉|撤回|清空)了?[^，。！？!?\n]{0,16}消息/u,
  /(?<![未没不无别])消息[^，。！？!?\n]{0,8}(?:已(?:经)?|刚刚?)(?:被)?(?:删除|删掉|撤回|清空)/u,
];

const ZH_MEMBER_ACTION_VERBS = "封禁|踢出|禁言|移出|删除|删掉|撤回|清空";
const ZH_THIRD_PARTY_ACTOR = "管理员|群主|版主|房管|系统|平台|对方";
const ZH_PAST_TIME = "昨天|去年|前天|上周|上个月|之前|此前|曾经|早就|早已";

/**
 * Narrow exemptions for objective Chinese third-party / historical reports so incidental mentions
 * ("按管理员要求已封禁该用户", "之前那条消息已删除") are NEVER skipped:
 * (a) a named third-party actor acting directly right before the action (not preceded by "按/根据/应/替/帮/为/受/遵照/把/将/对/向"),
 * (b) a named third-party/external-post/historical passive ("被管理员…", "原帖已被…", "他去年已被…"),
 * (c) an explicit distant-past clause ("去年/前天/上周/上个月/曾经/早在…") without first-person or direct self-action.
 */
const ZH_THIRD_PARTY_ACTOR_ACTION = new RegExp(
  `(?<!按|按照|根据|依据|应|替|帮|为|受|遵照|把|将|对|向)(?:${ZH_THIRD_PARTY_ACTOR})(?:刚才|刚刚|${ZH_PAST_TIME})?(?:已经?|刚刚?|就){0,2}(?:(?:把|将|给)[^，。！？!?\\n；;：:]{1,16}?)?(?:永久)?(?:${ZH_MEMBER_ACTION_VERBS})`,
  "u",
);
const ZH_THIRD_PARTY_PASSIVE = new RegExp(
  `(?:被(?:${ZH_THIRD_PARTY_ACTOR})|(?:原帖|帖子|文章|评论)(?:[里中]?的?消息)?(?:${ZH_PAST_TIME})?(?:已经?|就){0,2}被(?!我)|(?:他|她|它|对方|该用户|账号)?(?:${ZH_PAST_TIME})(?:已经?|就){0,2}被(?!我))`,
  "u",
);
const ZH_DISTANT_PAST_START = /^(?:去年|前天|上周|上个月|曾经|早在)/u;
const ZH_DIRECT_SELF_ACTION = new RegExp(`(?:我|已(?:经)?(?:永久)?(?:${ZH_MEMBER_ACTION_VERBS})|把)`, "u");
const ZH_FIRST_PERSON_START = /(?<![把将对向替帮])我(?:也)?(?:已经?|刚刚?|把|将)/u;

const NON_ZH_MEMBER_ACTION_CLAIMS: readonly RegExp[] = [
  /\bI(?:'ve| have)?(?: already| just| now| successfully)? (?:banned|kicked|muted)\b/i,
  /(?<!\b(?:whether|if|once|until|when|after|unless)\b[^.?!]{0,60})(?<!\b(?:microphone|mic|audio|sound|speakers?|device|volume) )\b(?:has|have|is|are|was|were) (?:now |already |successfully )?(?:been )?(?:banned|kicked|muted)\b/i,
  /\bI(?:'ve| have)?(?: already| just| now| successfully)? (?:deleted|removed)\b[^.?!\n]{0,40}\bmessages?\b/i,
  /\bmessages? (?:has|have|was|were) (?:now |already |successfully )?(?:been )?(?:deleted|removed)\b/i,
  /(?:ミュート|キック|追放|BAN|バン)(?:を)?(?:しました|いたしました|済みです|しておきました)/u,
];

const PERSONA_SELF_NAME_PATTERNS: readonly RegExp[] = [
  /自称[「『“"《【]([^」』”"》】\n]{1,16})[」』”"》】]/gu,
  /(?:自称|称自己为|叫自己)(?:作|为)?[\s：:]*([^\s，。！？!?\n「」『』“”"《》【】、；;]{1,12})/gu,
  /(?:你是|你叫)[「『“"]([^」』”"\n]{1,16})[」』”"]/gu,
  /\brefer to yourself as ["'`]([^"'`\n]{1,24})["'`]/gi,
];
// i18n-exempt-end

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extracts custom self-reference names from a rendered persona and bot display name
 * (e.g. a persona banning first-person pronouns and referring to itself by a custom name).
 */
export function extractSelfNames(persona: string, displayName?: string): string[] {
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const clean = raw?.trim();
    if (!clean || clean.length > 32 || clean === "\u6211") return;
    seen.add(clean);
  };
  add(displayName);
  for (const pattern of PERSONA_SELF_NAME_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of persona.matchAll(pattern)) add(match[1]);
  }
  return [...seen].slice(0, 8);
}

function isChineseThirdPartyReport(clause: string): boolean {
  if (ZH_FIRST_PERSON_START.test(clause)) return false;
  if (ZH_THIRD_PARTY_ACTOR_ACTION.test(clause)) return true;
  if (ZH_THIRD_PARTY_PASSIVE.test(clause)) return true;
  if (ZH_DISTANT_PAST_START.test(clause) && !ZH_DIRECT_SELF_ACTION.test(clause)) return true;
  return false;
}

/** Whether `text` says a member was muted, removed or banned, or that messages were deleted. */
export function looksLikeMemberActionClaim(text: string): boolean {
  const trimmed = plain(text).trim();
  if (!trimmed) return false;
  if (NON_ZH_MEMBER_ACTION_CLAIMS.some((pattern) => pattern.test(trimmed))) return true;
  // Check Chinese clauses individually so third-party / historical reports do not trigger
  // false wipes, while direct claims in any clause still match.
  // i18n-exempt: Chinese clause delimiters
  const clauses = trimmed.split(/[，。！？!?\n；;]+/);
  for (const clause of clauses) {
    const part = clause.trim();
    if (!part) continue;
    if (isChineseThirdPartyReport(part)) continue;
    if (ZH_MEMBER_ACTION_CLAIMS.some((pattern) => pattern.test(part))) return true;
  }
  return false;
}

/** Languages the guard knows; extend the table, never the loop. */
export const CLAIM_PATTERNS: readonly ClaimPatterns[] = [ZH, EN, JA];

/** Whether `text` claims a completed side effect in any known language. */
export function looksLikeUnperformedActionClaim(text: string): boolean {
  const trimmed = plain(text).trim();
  if (!trimmed) return false;
  return CLAIM_PATTERNS.some((table) => table.patterns.some((pattern) => pattern.test(trimmed)));
}

/**
 * Whether `text` says the bot itself completed a side effect ("I've deleted it"); a state it merely reports does not count.
 * Optional `selfNames` covers personas that self-refer by a custom name instead of first-person pronouns.
 */
export function looksLikeOwnActionClaim(text: string, selfNames?: readonly string[]): boolean {
  const trimmed = plain(text).trim();
  if (!trimmed) return false;
  if (CLAIM_PATTERNS.some((table) => table.own.some((pattern) => pattern.test(trimmed)))) return true;
  const names = (selfNames ?? []).map((n) => n.trim()).filter((n) => n.length >= 1 && n.length <= 32).slice(0, 8);
  if (names.length > 0) {
    const alt = names.map(escapeRegex).join("|");
    // i18n-exempt: matches Chinese custom-persona self-action claims
    const zhSelf = new RegExp(`(?<![未没不无别])(?:${alt})(?:已经|已|刚刚|刚)(?:帮[^，。！？!?\\n]{0,8})?(?:把[^，。！？!?\\n]{1,20}?)?(?:永久)?(?:${ZH_VERBS})`, "u");
    if (zhSelf.test(trimmed)) return true;
  }
  return false;
}

// i18n-exempt-begin: patterns matching what models write in each language
/**
 * A reply that says the bot has no tool, ability or permission for something (DU-113). Only a trigger: it lets the
 * runner check the claim against the tools the caller really has; it is never taken as a fact about them.
 */
const TOOL_DENIALS: readonly RegExp[] = [
  /\bI (?:do not|don't|did not|didn't) have (?:any |a |the )?(?:access to |a way to )?(?:(?:\w+ ){0,3})?(?:tools?|ability|capability|permission|means)\b/i,
  /\b(?:no|lack (?:the|a|any)|without (?:a|any|the)) (?:(?:\w+ ){0,2})?(?:tools?|capability|ability)\b[^.?!\n]{0,40}\b(?:available|provided|offered|in this (?:turn|conversation|chat))\b/i,
  /\b(?:tools?|capability) (?:is|are|was|were) (?:not|n't) (?:available|provided|offered|attached)\b/i,
  /\bI(?: cannot| can't| can not|'m unable to| am unable to|'m not able to| am not able to) (?:directly )?(?:read|open|access|run|execute|write|create|list|see|view|load) (?:files?|the file|that file|commands?|code|scripts?|the sandbox|your (?:files?|workspace))\b/i,
  /\bI (?:do not|don't|did not|didn't) have access to (?:the |your |a )?(?:file ?system|files?|sandbox|workspace)\b/i,
  /(?:没有|未|并未|不具备|缺少|缺乏)(?:被)?(?:提供|配备|开放|开通)?(?:可用的?|相应的?|相关的?|对应的?|这个|该|此|任何)?[^，。！？!?\n]{0,8}(?:工具|权限|能力|功能)/u,
  /(?:无法|不能|没法|没办法|不可以|做不到)(?:直接)?(?:读取|访问|打开|执行|运行|写入|查看|列出|创建|操作|调用)/u,
  /(?:本轮|这一轮|当前|这次|此次|目前)(?:对话)?(?:没有|未|并未)(?:提供|开放|配备)/u,
  /工具[^，。！？!?\n]{0,6}(?:不可用|未提供|没有提供|无法使用|不存在)/u,
  /(?:ツール|権限|機能)(?:が|は)(?:ありません|ない|使えません|提供されていません)/u,
  /(?:読み込|読み取|実行|アクセス|開)(?:め|れ|でき|け)ません/u,
];
// i18n-exempt-end

/** Typographic apostrophes read as plain ones, as models write both. */
const plain = (text: string) => text.replace(/[\u2018\u2019\u02bc]/g, "'");

const TOOL_DENIAL_WINDOW = 2_000;

/** Whether `text` says the bot lacks a tool, an ability or a permission (in any known language). */
export function looksLikeToolDenial(text: string): boolean {
  const trimmed = plain(text.trim());
  if (!trimmed) return false;
  const sample = trimmed.length > TOOL_DENIAL_WINDOW * 2
    ? `${trimmed.slice(0, TOOL_DENIAL_WINDOW)}\n${trimmed.slice(-TOOL_DENIAL_WINDOW)}`
    : trimmed;
  return TOOL_DENIALS.some((pattern) => pattern.test(sample));
}

/**
 * The sentences of `text` that say a tool is missing, joined: what the denial is about is read from these and from
 * the request, not from the rest of a long reply (whose other words would point at unrelated tools).
 */
export function denialSentences(text: string): string {
  const sentences = plain(text).split(/(?<=[.!?\u3002\uff01\uff1f])\s*|\n+/);
  return sentences.filter((sentence) => TOOL_DENIALS.some((pattern) => pattern.test(sentence))).join("\n");
}
