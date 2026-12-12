import type { UsageRepo, UsageSpend } from "../db/repo/usage";
import { startOfLocalDay } from "../learning/safety";
import type { Scope } from "../scope";
import type { RuntimeSettingsValues } from "../settings";

/** Whose budget a call is counted against, from the widest to the narrowest. */
export const BUDGET_KINDS = ["global", "chat", "member"] as const;
export type BudgetKind = (typeof BUDGET_KINDS)[number];

/** A daily limit: zero means none. A call counts against both the tokens and the money. */
export interface BudgetLimit {
  usd: number;
  tokens: number;
}

export interface BudgetSubject {
  /** Conversation the work belongs to. */
  scopeKey?: string | null;
  /** Whom the work is for (`<instanceId>:user:<userId>`). */
  callerKey?: string | null;
  /** An owner's own request. */
  exempt?: boolean;
  /** Usage of an unfinished multi-request answer, not yet in usage_events. */
  pending?: UsageSpend;
}

/** Why work was not started: which budget is used up, and what it has spent today. */
export interface BudgetStop {
  kind: BudgetKind;
  /** The conversation or person, for `chat` and `member`. */
  subject: string | null;
  limit: BudgetLimit;
  spent: UsageSpend;
}

/** A model call was refused because a daily budget is used up. Never retried on another model. */
export class BudgetExhaustedError extends Error {
  override name = "BudgetExhaustedError";
  constructor(readonly stop: BudgetStop) {
    super(`today's ${stop.kind} model budget is used up`);
  }
}

/** Work that is about to start, as an entry point describes it. */
export interface BudgetAdmission {
  scope: Scope;
  /** Whom the work is for; null for an anonymous sender or the console. */
  callerId: string | null;
  /** An owner's own live request (exempt while `budgetOwnersExempt` is on). Autonomous work never is. */
  isOwner: boolean;
  /**
   * The message that asked, when someone is waiting for an answer. Without it
   * the work is autonomous and nothing is said in the conversation.
   */
  messageId?: string;
  threadId?: string;
}

/** What a turn, a goal wakeup, a scheduled job and a background task ask before they start. */
export interface BudgetGate {
  /** Null when the work may start; otherwise the budget that is used up (whoever must know has been told). */
  admit(input: BudgetAdmission): BudgetStop | null;
  /** Tells who must know about a stop that happened while the work ran. */
  report(stop: BudgetStop, input: BudgetAdmission): void;
}

/** What is said, in the model's language, when autonomous work is skipped. */
export const BUDGET_SKIP_DETAIL = "today's model budget is used up";

export interface BudgetDeps {
  usage: Pick<UsageRepo, "spend" | "spendRevision">;
  settings: () => Pick<
    RuntimeSettingsValues,
    "budgetDailyUsd" | "budgetDailyTokens" | "budgetChatDailyUsd" | "budgetChatDailyTokens" | "budgetMemberDailyUsd" | "budgetMemberDailyTokens" | "budgetOwnersExempt"
  >;
  timeZone: string;
  now?: () => number;
}

/** Refresh even without a local write, e.g. after a database maintenance operation. */
const CACHE_MS = 3_000;

/** The profile scope of one person on one channel instance: what usage is filed under and the member budget counts. */
export function callerKeyOf(instanceId: string, userId: string | null | undefined): string | undefined {
  return userId ? `${instanceId}:user:${userId}` : undefined;
}

/**
 * Daily budgets for model use (MG-3): one for everything, one per
 * conversation, one per person. They are counted from `usage_events`, per
 * local day, in tokens and in money; a model without a known price counts
 * only against the tokens.
 *
 * A budget stops work before it starts. It decides nothing else: it is not a
 * permission and it never changes what a caller may do once the day is over.
 */
export class BudgetService {
  private readonly now: () => number;
  private readonly cache = new Map<string, { at: number; revision: number; spend: UsageSpend }>();

  constructor(private readonly deps: BudgetDeps) {
    this.now = deps.now ?? Date.now;
  }

  limits(): Record<BudgetKind, BudgetLimit> {
    const s = this.deps.settings();
    return {
      global: { usd: s.budgetDailyUsd, tokens: s.budgetDailyTokens },
      chat: { usd: s.budgetChatDailyUsd, tokens: s.budgetChatDailyTokens },
      member: { usd: s.budgetMemberDailyUsd, tokens: s.budgetMemberDailyTokens },
    };
  }

  /** Whether any budget is set at all (the checks cost nothing when none is). */
  active(): boolean {
    return Object.values(this.limits()).some((limit) => limit.usd > 0 || limit.tokens > 0);
  }

  dayStart(): number {
    return startOfLocalDay(this.now(), this.deps.timeZone);
  }

  /** What was spent today: by everything, by one conversation or by one person. */
  spent(by: { scopeKey?: string; callerKey?: string } = {}): UsageSpend {
    const day = this.dayStart();
    const key = `${day}|${by.scopeKey ?? ""}|${by.callerKey ?? ""}`;
    const known = this.cache.get(key);
    const now = this.now();
    const revision = this.deps.usage.spendRevision;
    if (known && known.revision === revision && now - known.at < CACHE_MS && now >= known.at) return known.spend;
    if (this.cache.size > 2_000) this.cache.clear();
    const spend = this.deps.usage.spend(day, by);
    this.cache.set(key, { at: now, revision, spend });
    return spend;
  }

  /** Forgets the cached sums (after a setting changed, or in tests). */
  reset(): void {
    this.cache.clear();
  }

  /** The first budget that is used up for this work, the widest first; null when it may run. */
  check(subject: BudgetSubject): BudgetStop | null {
    const limits = this.limits();
    if (subject.exempt && this.deps.settings().budgetOwnersExempt) return null;
    const withPending = (spent: UsageSpend): UsageSpend => subject.pending ? {
      tokens: spent.tokens + subject.pending.tokens, costMicroUsd: spent.costMicroUsd + subject.pending.costMicroUsd,
    } : spent;
    const over = (limit: BudgetLimit, spend: UsageSpend) =>
      (limit.tokens > 0 && spend.tokens >= limit.tokens) || (limit.usd > 0 && spend.costMicroUsd >= limit.usd * 1_000_000);
    const set = (limit: BudgetLimit) => limit.usd > 0 || limit.tokens > 0;
    if (set(limits.global)) {
      const spend = withPending(this.spent());
      if (over(limits.global, spend)) return { kind: "global", subject: null, limit: limits.global, spent: spend };
    }
    if (set(limits.chat) && subject.scopeKey) {
      const spend = withPending(this.spent({ scopeKey: subject.scopeKey }));
      if (over(limits.chat, spend)) return { kind: "chat", subject: subject.scopeKey, limit: limits.chat, spent: spend };
    }
    if (set(limits.member) && subject.callerKey) {
      const spend = withPending(this.spent({ callerKey: subject.callerKey }));
      if (over(limits.member, spend)) return { kind: "member", subject: subject.callerKey, limit: limits.member, spent: spend };
    }
    return null;
  }

  /** Throws `BudgetExhaustedError` when a budget is used up for this work. */
  assert(subject: BudgetSubject): void {
    const stop = this.check(subject);
    if (stop) throw new BudgetExhaustedError(stop);
  }
}
