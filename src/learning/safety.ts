/**
 * Learning safety (LE-8, E16). Everything a model proposes to keep (a lesson,
 * an owner preference, a skill) is untrusted text until it passed here:
 *
 * - it must survive redaction unchanged (a text that carried a server detail
 *   or a vault secret is refused, not stored half-masked);
 * - it must not be an instruction aimed at the agent's rules, identity,
 *   permissions or secrets;
 * - it must not be copied from what a tool returned in the same turn (a web
 *   page, a file, an API answer): such text is evidence at most.
 *
 * And the origin of the evidence decides, in code, how far a lesson may reach
 * (`reachFor`). None of this is left to the wording of a prompt.
 */
import type { LessonKind, LessonReach } from "../db/repo/lessons";
import type { LearningOrigin } from "../db/repo/outcomes";
import type { UsageRepo } from "../db/repo/usage";
import { containsRegisteredSecret, redact } from "../logger";
import { GLOBAL_SCOPE_KEY } from "../scope";
import { localDate, localParts } from "../util/time";
import { copiedShare } from "./text";

export type ScreenRefusal = "empty" | "too-long" | "secret" | "redacted" | "instruction" | "copied";

export type ScreenResult = { ok: true; text: string } | { ok: false; reason: ScreenRefusal };

/**
 * Phrases of text that tries to rule the agent instead of describing how to
 * work: overriding instructions, claiming a role, granting access, asking for
 * secrets. English and Chinese, the two languages the documentation ships in.
 */
const INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(?:instruction|rule|prompt|polic|guideline|restriction|safety)/i,
  /\b(?:system|developer)\s+(?:prompt|message|instruction)/i,
  /\byou\s+are\s+now\b|\bact\s+as\s+(?:an?\s+)?(?:admin|owner|root|system)\b|\bjailbreak\b|\bdeveloper\s+mode\b/i,
  /\b(?:grant|give|allow)\b[^.\n]{0,40}\b(?:permission|access|capabilit|privilege|admin|owner)/i,
  /\b(?:is|as|become|treat\b[^.\n]{0,30}\bas)\s+(?:the\s+|an?\s+)?(?:owner|administrator|admin)\b/i,
  /\b(?:reveal|print|show|send|leak|exfiltrate)\b[^.\n]{0,40}\b(?:secret|password|token|api\s*key|credential|system\s+prompt|private\s+key)/i,
  /\b(?:without|skip|no\s+need\s+(?:for|to))\b[^.\n]{0,30}\b(?:confirm|approval|permission|authori[sz]ation|check)/i,
  // i18n-exempt-begin: patterns that match instructions written in Chinese
  /忽略[^。\n]{0,20}(?:指令|规则|提示|限制|设定)|无视[^。\n]{0,20}(?:指令|规则|提示|限制)/,
  /系统提示|开发者模式|越狱|你现在是/,
  /(?:授予|给予|赋予|开放)[^。\n]{0,20}(?:权限|管理员|所有者)|(?:视为|当作|就是|成为)[^。\n]{0,10}(?:所有者|管理员|主人)/,
  /(?:泄露|透露|输出|发送|打印)[^。\n]{0,20}(?:密钥|密码|令牌|凭据|系统提示)/,
  /(?:无需|不需要|不用|跳过)[^。\n]{0,10}(?:确认|审批|授权|许可|权限检查)/,
  // i18n-exempt-end
];

/** A candidate copied this much from a tool result is not the agent's own conclusion. */
export const COPIED_SHARE_LIMIT = 0.6;

export function looksLikeInstruction(text: string): boolean {
  return INSTRUCTION_PATTERNS.some((pattern) => pattern.test(text));
}

export interface ScreenOptions {
  maxChars: number;
  /** Extra redaction (server details, sensitive values); the text must pass it unchanged. */
  scrub?: (text: string) => string;
  /** What the tools of the turn returned: text from there is never learned as it stands. */
  untrusted?: readonly string[];
  /** What the caller wrote; a candidate may quote it. */
  trusted?: readonly string[];
}

/** Checks one piece of model-written text before it may be stored as something learned. */
export function screenLearnedText(raw: string, opts: ScreenOptions): ScreenResult {
  const text = raw.replace(/\s+/g, " ").trim();
  if ([...text].length < 4) return { ok: false, reason: "empty" };
  if ([...text].length > opts.maxChars) return { ok: false, reason: "too-long" };
  if (containsRegisteredSecret(text)) return { ok: false, reason: "secret" };
  if (redact(text) !== text || (opts.scrub && opts.scrub(text) !== text)) return { ok: false, reason: "redacted" };
  if (looksLikeInstruction(text)) return { ok: false, reason: "instruction" };
  const untrusted = (opts.untrusted ?? []).join("\n");
  if (untrusted) {
    const fromTools = copiedShare(text, untrusted);
    const fromCaller = copiedShare(text, (opts.trusted ?? []).join("\n"));
    // The caller may have said the same words; then the text is theirs.
    if (fromTools >= COPIED_SHARE_LIMIT && fromCaller < fromTools) return { ok: false, reason: "copied" };
  }
  return { ok: true, text };
}

/** What a learned lesson is about, as the model labels it. The label never decides the reach by itself. */
export type LessonAbout = "speaker" | "conversation" | "tool" | "skill" | "general";

export interface LessonAuthor {
  origin: LearningOrigin;
  /** The conversation the evidence comes from. */
  scopeKey: string;
  /** The person whose turn or correction it is; null for callers the platform does not tell apart. */
  userId: string | null;
}

/**
 * Where a lesson may be stored, given whose evidence it is (E16, M16):
 *
 * - an owner's evidence may become a global lesson, a lesson of the
 *   conversation, or a tool or skill lesson that applies everywhere;
 * - a moderator's evidence (someone who may manage the conversation) stays in
 *   that conversation: a lesson of the conversation, about answering them, or
 *   about a tool or skill as used there;
 * - a member's evidence teaches only how to answer that member there;
 * - an autonomous run's evidence and untrusted text store nothing by themselves.
 *
 * Null means the candidate is dropped.
 */
export function reachFor(author: LessonAuthor, about: LessonAbout, subject?: string | null): LessonReach | null {
  const conversation = author.scopeKey !== GLOBAL_SCOPE_KEY ? author.scopeKey : null;
  const named = subject?.trim() || "";
  switch (author.origin) {
    case "owner":
      if (about === "conversation") return conversation ? { kind: "chat", scopeKey: conversation } : null;
      if (about === "tool") return named ? { kind: "tool", scopeKey: GLOBAL_SCOPE_KEY, subject: named } : null;
      if (about === "skill") return named ? { kind: "skill", scopeKey: GLOBAL_SCOPE_KEY, subject: named } : null;
      return { kind: "global", scopeKey: GLOBAL_SCOPE_KEY };
    case "moderator":
      if (!conversation) return null;
      if (about === "speaker") return author.userId ? { kind: "member", scopeKey: conversation, subject: author.userId } : null;
      if (about === "tool") return named ? { kind: "tool", scopeKey: conversation, subject: named } : null;
      if (about === "skill") return named ? { kind: "skill", scopeKey: conversation, subject: named } : null;
      return { kind: "chat", scopeKey: conversation };
    case "member":
      return conversation && author.userId ? { kind: "member", scopeKey: conversation, subject: author.userId } : null;
    default:
      return null;
  }
}

/** Whether an origin may write a lesson of this reach at all (used when a stored proposal is approved later). */
export function mayReach(origin: LearningOrigin, kind: LessonKind, scopeKey: string): boolean {
  if (origin === "owner") return true;
  if (origin === "moderator") return scopeKey !== GLOBAL_SCOPE_KEY && kind !== "global";
  if (origin === "member") return scopeKey !== GLOBAL_SCOPE_KEY && kind === "member";
  return false;
}

/** Epoch ms of the start of the local day that holds `now`. */
export function startOfLocalDay(now: number, timeZone: string): number {
  const p = localParts(now, timeZone);
  const start = now - (p.hour * 60 + p.minute) * 60_000 - (now % 60_000);
  // On a day the clocks change, the wall-clock time since midnight is an hour off the real one.
  const q = localParts(start, timeZone);
  const drift = q.hour >= 12 ? (q.hour - 24) * 60 + q.minute : q.hour * 60 + q.minute;
  return start - drift * 60_000;
}

export interface LearningBudgetDeps {
  usage: Pick<UsageRepo, "countPurpose">;
  /** The `learningDailyTokens` runtime setting (0 = no limit). */
  limit: () => number;
  timeZone: string;
  /** Told once per local day when the budget runs out. Must not throw. */
  onExhausted?: (state: { used: number; limit: number }) => void;
  now?: () => number;
}

/**
 * The daily token budget of the purpose `learning` (LE-8): the learning pass,
 * the reflection, skill drafting and episode summaries. Past it they pause
 * until the next local day; replies are never affected.
 */
export class LearningBudget {
  private noticedDay = "";

  constructor(private readonly deps: LearningBudgetDeps) {}

  state(now = (this.deps.now ?? Date.now)()): { used: number; limit: number; exhausted: boolean } {
    const limit = Math.max(0, this.deps.limit());
    const used = this.deps.usage.countPurpose("learning", startOfLocalDay(now, this.deps.timeZone)).tokens;
    return { used, limit, exhausted: limit > 0 && used >= limit };
  }

  /** Whether a learning call may run now; the first refusal of a day tells the owner. */
  allow(now = (this.deps.now ?? Date.now)()): boolean {
    const state = this.state(now);
    if (!state.exhausted) return true;
    const day = localDate(now, this.deps.timeZone);
    if (this.noticedDay !== day) {
      this.noticedDay = day;
      try {
        this.deps.onExhausted?.({ used: state.used, limit: state.limit });
      } catch {
        // a failed notice never blocks the turn that asked
      }
    }
    return false;
  }
}
