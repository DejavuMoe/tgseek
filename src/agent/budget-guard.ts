/**
 * What happens when a daily model budget is used up (roadmap MG-3).
 *
 * Work is checked before it starts: a turn, a goal wakeup, a scheduled job or
 * a background task. When a budget is used up the member who asked gets one
 * short notice a day in that conversation, and the owners of that channel
 * instance get one message a day per budget. Autonomous work is skipped
 * without a word in the conversation.
 *
 * The owner's message names the conversation and the amounts, never what
 * anyone wrote. A budget decides only whether work starts; it grants and
 * removes no capability.
 */
import type { ActionPort } from "../channels/action-port";
import type { Repos } from "../db/repo";
import { escapeHtml } from "../format/html";
import { chatLocale, t, type Locale } from "../i18n";
import { callerKeyOf, type BudgetAdmission, type BudgetGate, type BudgetLimit, type BudgetService, type BudgetStop } from "../llm/budget";
import type { Logger } from "../logger";
import type { UsageSpend } from "../db/repo/usage";
import type { Scope } from "../scope";
import type { TaskTracker } from "../util/tasks";

const MAX_TRACKED = 4_000;

export interface BudgetGuardDeps {
  budget: Pick<BudgetService, "check" | "dayStart">;
  repos: Pick<Repos, "settings">;
  port: Pick<ActionPort, "sendHtml">;
  /** The owners' direct chats on one channel instance. */
  ownerDms: (instanceId: string) => Scope[];
  tasks?: Pick<TaskTracker, "spawn">;
  log?: Pick<Logger, "warn" | "info">;
}

/** `$1.20 / $2.00, 12,000 / 50,000 tokens`: what was spent against each limit that is set. */
export function formatBudget(locale: Locale, limit: BudgetLimit, spent: UsageSpend): string {
  const parts: string[] = [];
  const number = new Intl.NumberFormat(locale === "zh-CN" ? "zh-CN" : "en-US");
  if (limit.usd > 0) parts.push(`$${(spent.costMicroUsd / 1_000_000).toFixed(2)} / $${limit.usd.toFixed(2)}`);
  if (limit.tokens > 0) parts.push(t(locale, "budget.amount.tokens", { spent: number.format(spent.tokens), limit: number.format(limit.tokens) }));
  return parts.join(", ");
}

export class BudgetGuard implements BudgetGate {
  /** Notice key → the local day it was last sent on. */
  private readonly told = new Map<string, number>();

  constructor(private readonly deps: BudgetGuardDeps) {}

  /**
   * Whether work may start. Null when it may; otherwise the budget that is
   * used up, after the notices of the day were put on their way.
   */
  admit(input: BudgetAdmission): BudgetStop | null {
    const { scope } = input;
    const stop = this.deps.budget.check({
      scopeKey: scope.key,
      callerKey: callerKeyOf(scope.instanceId, input.callerId),
      exempt: input.isOwner,
    });
    if (!stop) return null;
    this.report(stop, input);
    return stop;
  }

  /** Tells who must know about a stop, once a day each. Never throws. */
  report(stop: BudgetStop, input: BudgetAdmission): void {
    const { scope } = input;
    const { port, repos, log } = this.deps;
    const sends: Array<() => Promise<unknown>> = [];
    if (input.messageId && this.first(`m|${scope.key}|${input.callerId ?? ""}`)) {
      sends.push(() =>
        port.sendHtml(scope.key, t(chatLocale(repos.settings, scope.key), "budget.member.stopped"), {
          replyTo: input.messageId, threadId: input.threadId, record: false, markdown: false,
        }));
    }
    if (this.first(`o|${stop.kind}|${stop.subject ?? ""}|${scope.instanceId}`)) {
      log?.info("model budget used up", { kind: stop.kind, scopeKey: scope.key, spent: stop.spent, limit: stop.limit });
      const chat = repos.settings.getChat(scope.key);
      const title = escapeHtml(chat?.title || scope.chatId);
      for (const owner of this.deps.ownerDms(scope.instanceId)) {
        // The owner who just got the notice in their own chat needs no second one.
        if (owner.key === scope.key && input.messageId) continue;
        const locale = chatLocale(repos.settings, owner.key);
        const amount = escapeHtml(formatBudget(locale, stop.limit, stop.spent));
        sends.push(() => port.sendHtml(owner.key, t(locale, `budget.owner.${stop.kind}`, { title, amount }), { record: false, markdown: false }));
      }
    }
    if (sends.length === 0) return;
    const run = async () => {
      for (const result of await Promise.allSettled(sends.map((send) => send()))) {
        if (result.status === "rejected") log?.warn("budget notice could not be sent", { scopeKey: scope.key, err: result.reason });
      }
    };
    if (this.deps.tasks) this.deps.tasks.spawn(run);
    else void run();
  }

  /** True the first time a notice is asked for on the current local day. */
  private first(key: string): boolean {
    const day = this.deps.budget.dayStart();
    if (this.told.get(key) === day) return false;
    this.told.delete(key);
    this.told.set(key, day);
    while (this.told.size > MAX_TRACKED) this.told.delete(this.told.keys().next().value!);
    return true;
  }
}
