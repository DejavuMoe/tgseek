/**
 * The learning ledger: one record for every change the agent learned
 * (a fact, a profile entry, a lesson, a skill change, an owner preference),
 * with the state before and after, the evidence and who approved it.
 *
 * - An entry is `applied` (in effect), `pending` (waits for the owner),
 *   `rejected` or `undone`. Approving, rejecting and undoing go through the
 *   handler of the entry's kind, so each kind keeps its own rules (a memory is
 *   retired, a skill is rolled back or disabled, never deleted).
 * - Entries that need confirmation are sent to the owner at once, with
 *   approve and discard buttons; once a week the owner gets a summary of what
 *   was learned, with an undo button per item.
 * - What a member said in their own conversations is never pasted into the
 *   owner's direct chat: such entries are counted there and shown in the
 *   Web Admin Console.
 */
import { z } from "zod";
import type { ActionPort } from "../channels/action-port";
import type { ButtonRows } from "../channels/types";
import type { Repos } from "../db/repo";
import type { LearningEvent, LearningKind, NewLearningEvent } from "../db/repo/learning-events";
import type { ActionTokenStore } from "../format/action-tokens";
import { escapeHtml } from "../format/html";
import { chatLocale, errorText, LocalizedError, t, type Locale, type Msg } from "../i18n";
import type { Logger } from "../logger";
import type { Scope } from "../scope";

export const LEARNING_ACTION_APPROVE = "learning.approve";
export const LEARNING_ACTION_REJECT = "learning.reject";
export const LEARNING_ACTION_UNDO = "learning.undo";

/** `kv_settings` key: when the last weekly summary was sent (epoch ms). */
export const WEEKLY_SUMMARY_KEY = "learning_summary_at";
export const WEEK_MS = 7 * 86_400_000;
/** Confirmation notices sent to the owner per hour at most; the rest wait in the console. */
export const PENDING_NOTICES_PER_HOUR = 6;
/** Items a weekly summary lists with an undo button. */
export const WEEKLY_SUMMARY_ITEMS = 8;
const HOUR_MS = 3_600_000;

export class LedgerError extends LocalizedError {
  override name = "LedgerError";
  constructor(message: string | Msg, readonly code: "NOT_FOUND" | "WRONG_STATUS" | "UNSUPPORTED" | "FAILED", readonly status = 409, options?: ErrorOptions) {
    super(message, options);
  }
}

/** What a kind knows how to do with its own entries. Throwing a `LedgerError` refuses the step. */
export interface LedgerKindHandler {
  /** Puts a pending entry into effect; returns the item it created or changed. */
  apply?(event: LearningEvent): { targetId?: string | null; after?: Record<string, unknown> | null } | void;
  /** Takes an applied entry back. */
  undo(event: LearningEvent): void;
  /** Called when a pending entry is rejected (drop a stored draft). */
  reject?(event: LearningEvent): void;
}

export interface LedgerDeps {
  repos: Pick<Repos, "learningEvents" | "settings">;
  /** Owner direct chats that get notices. */
  ownerScopes: () => Scope[];
  port: Pick<ActionPort, "sendHtml">;
  actions?: Pick<ActionTokenStore, "issue" | "registerKind">;
  /** The `learningWeeklySummary` runtime setting. */
  weeklySummary?: () => boolean;
  log?: Pick<Logger, "debug" | "warn" | "info">;
  now?: () => number;
}

/** The name of a kind of learned change, for the owner's notices. */
export function kindLabel(locale: Locale, kind: LearningKind): string {
  return t(locale, `learning.kind.${kind}`);
}

/** A notice to the owner, worded per owner chat. */
export type OwnerNotice = string | ((locale: Locale) => string);

const payloadSchema = z.object({ eventId: z.number().int().positive() });

/** Whether the text of an entry may be shown in the owner's direct chat (see the file comment). */
export function shownToOwner(event: Pick<LearningEvent, "origin" | "kind" | "after" | "before">): boolean {
  if (event.origin === "owner") return true;
  if (event.kind === "skill" || event.kind === "preference") return true;
  if (event.kind !== "lesson") return false;
  const reach = (event.after ?? event.before)?.kind;
  return reach !== "member";
}

export class LearningLedger {
  private readonly handlers = new Map<LearningKind, LedgerKindHandler>();
  private noticeTimes: number[] = [];

  constructor(private readonly deps: LedgerDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Registers what a kind does on approve, reject and undo. */
  registerKind(kind: LearningKind, handler: LedgerKindHandler): void {
    this.handlers.set(kind, handler);
  }

  /**
   * Writes one entry. A pending one is sent to the owner at once (rate-limited)
   * unless `silent` is set (the caller tells the owner itself). Never throws for a failed notice.
   */
  record(event: NewLearningEvent, opts: { silent?: boolean } = {}): LearningEvent {
    const saved = this.deps.repos.learningEvents.record({ ...event, createdAt: event.createdAt ?? this.now() });
    if (saved.status === "pending" && !opts.silent) void this.announce(saved);
    return saved;
  }

  /** Sends a pending entry to the owner with approve and discard buttons (rate-limited). Never throws. */
  async announce(event: LearningEvent): Promise<void> {
    if (event.status !== "pending") return;
    try {
      await this.notifyPending(event);
    } catch (err) {
      this.deps.log?.debug("learning notice failed", { err });
    }
  }

  get(id: number): LearningEvent | null {
    return this.deps.repos.learningEvents.get(id);
  }

  /** The entry about one item that still waits for the owner, if any. */
  pendingFor(kind: LearningKind, targetId: string): LearningEvent | null {
    return this.deps.repos.learningEvents.latestFor(kind, targetId, "pending");
  }

  private mustGet(id: number): LearningEvent {
    const event = this.get(id);
    if (!event) throw new LedgerError("learning entry not found", "NOT_FOUND", 404);
    return event;
  }

  private handler(event: LearningEvent): LedgerKindHandler {
    const handler = this.handlers.get(event.kind);
    if (!handler) throw new LedgerError(`nothing handles ${event.kind} entries`, "UNSUPPORTED", 501);
    return handler;
  }

  /** Puts a pending entry into effect. `by` is `admin` or `owner:<userId>`. */
  approve(id: number, by: string): LearningEvent {
    return this.deps.repos.learningEvents.transaction(() => this.approveEntry(id, by));
  }

  private approveEntry(id: number, by: string): LearningEvent {
    const event = this.mustGet(id);
    if (event.status !== "pending") throw new LedgerError("this entry is not waiting for approval", "WRONG_STATUS");
    const handler = this.handler(event);
    if (!handler.apply) throw new LedgerError(`${event.kind} entries cannot be approved here`, "UNSUPPORTED", 501);
    const applied = handler.apply(event) ?? {};
    if (!this.deps.repos.learningEvents.resolve(id, "pending", "applied", by, { targetId: applied.targetId, after: applied.after, at: this.now() })) {
      throw new LedgerError("this entry was resolved meanwhile", "WRONG_STATUS");
    }
    return this.mustGet(id);
  }

  reject(id: number, by: string): LearningEvent {
    const event = this.mustGet(id);
    if (event.status !== "pending") throw new LedgerError("this entry is not waiting for approval", "WRONG_STATUS");
    this.handlers.get(event.kind)?.reject?.(event);
    if (!this.deps.repos.learningEvents.resolve(id, "pending", "rejected", by, { at: this.now() })) {
      throw new LedgerError("this entry was resolved meanwhile", "WRONG_STATUS");
    }
    return this.mustGet(id);
  }

  /**
   * Drops entries that waited longer than `olderThanMs` for an answer, through the handler of their kind, so what
   * stands behind an entry (a skill draft) is closed with it. Returns how many lapsed.
   */
  lapse(olderThanMs: number, now = this.now()): number {
    let lapsed = 0;
    const { learningEvents } = this.deps.repos;
    for (const event of learningEvents.all({ status: "pending", until: now - olderThanMs })) {
      try {
        learningEvents.transaction(() => {
          this.handlers.get(event.kind)?.reject?.(event);
          if (!learningEvents.resolve(event.id, "pending", "rejected", "expired", { at: now })) {
            throw new LedgerError("this entry was resolved meanwhile", "WRONG_STATUS");
          }
        });
        lapsed++;
      } catch (err) {
        this.deps.log?.debug("closing a lapsed learning entry failed", { event: event.id, err });
      }
    }
    return lapsed;
  }

  /** Takes an applied entry back (the item is retired, restored or rolled back; never deleted). */
  undo(id: number, by: string): LearningEvent {
    return this.deps.repos.learningEvents.transaction(() => this.undoEntry(id, by));
  }

  private undoEntry(id: number, by: string): LearningEvent {
    const event = this.mustGet(id);
    if (event.status !== "applied") throw new LedgerError("only an entry that is in effect can be undone", "WRONG_STATUS");
    this.handler(event).undo(event);
    if (!this.deps.repos.learningEvents.resolve(id, "applied", "undone", by, { at: this.now() })) {
      throw new LedgerError("this entry was resolved meanwhile", "WRONG_STATUS");
    }
    return this.mustGet(id);
  }

  /**
   * Marks the pending entry of an item as resolved when the item was approved
   * or rejected somewhere else (a skill draft through the skill buttons or the
   * Skills page). No handler runs: the change already happened.
   */
  settle(kind: LearningKind, targetId: string, to: "applied" | "rejected", by: string, patch: { targetId?: string } = {}): void {
    const event = this.deps.repos.learningEvents.latestFor(kind, targetId, "pending");
    if (event) this.deps.repos.learningEvents.resolve(event.id, "pending", to, by, { targetId: patch.targetId, at: this.now() });
  }

  // ---- notices ---------------------------------------------------------------

  private buttons(kind: string, scope: Scope, eventId: number, ttlMs?: number): string | null {
    if (!this.deps.actions) return null;
    try {
      return this.deps.actions.issue({ kind, scopeKey: scope.key, requiredCaps: "owner", payload: { eventId }, ...(ttlMs ? { ttlMs } : {}) });
    } catch (err) {
      this.deps.log?.debug("learning button was not issued", { err });
      return null;
    }
  }

  private locale(scopeKey: string): Locale {
    return chatLocale(this.deps.repos.settings, scopeKey);
  }

  private async toOwners(build: (scope: Scope, locale: Locale) => { html: string; buttons?: ButtonRows }): Promise<number> {
    const sends = this.deps.ownerScopes().map(async (scope) => {
      const { html, buttons } = build(scope, this.locale(scope.key));
      await this.deps.port.sendHtml(scope.key, html, { record: false, ...(buttons?.length ? { buttons } : {}) });
    });
    const results = await Promise.allSettled(sends);
    return results.filter((r) => r.status === "fulfilled").length;
  }

  /** Sends one pending entry to the owner with approve and discard buttons. */
  private async notifyPending(event: LearningEvent): Promise<void> {
    if (!shownToOwner(event)) return;
    const now = this.now();
    this.noticeTimes = this.noticeTimes.filter((at) => now - at < HOUR_MS);
    if (this.noticeTimes.length >= PENDING_NOTICES_PER_HOUR) return;
    this.noticeTimes.push(now);
    const evidence = typeof event.evidence.reason === "string" ? event.evidence.reason.trim() : "";
    await this.toOwners((scope, locale) => {
      const approve = this.buttons(LEARNING_ACTION_APPROVE, scope, event.id);
      const reject = this.buttons(LEARNING_ACTION_REJECT, scope, event.id);
      const reason = evidence ? t(locale, "learning.pending.reason", { reason: escapeHtml(evidence.slice(0, 300)) }) : "";
      return {
        html: t(locale, "learning.pending.notice", { kind: kindLabel(locale, event.kind), summary: escapeHtml(event.summary), reason }),
        buttons: approve && reject
          ? [[{ text: t(locale, "learning.button.approve"), data: approve }, { text: t(locale, "learning.button.discard"), data: reject }]]
          : undefined,
      };
    });
  }

  /** Tells the owner something that needs no decision (learning paused, a skill disabled). Never throws. */
  async notice(html: OwnerNotice, undoEventId?: number): Promise<void> {
    try {
      await this.toOwners((scope, locale) => {
        const undo = undoEventId ? this.buttons(LEARNING_ACTION_UNDO, scope, undoEventId) : null;
        return {
          html: typeof html === "string" ? html : html(locale),
          buttons: undo ? [[{ text: t(locale, "learning.button.undo"), data: undo }]] : undefined,
        };
      });
    } catch (err) {
      this.deps.log?.debug("learning notice failed", { err });
    }
  }

  /**
   * The weekly "what I learned" message. Sent at most once in seven
   * days, and only when something was learned or waits for approval. Returns
   * whether it was sent.
   */
  async weeklySummary(now = this.now()): Promise<boolean> {
    if (this.deps.weeklySummary?.() === false) return false;
    const { settings, learningEvents } = this.deps.repos;
    const last = Number(settings.get(WEEKLY_SUMMARY_KEY) ?? 0);
    if (!Number.isFinite(last) || last <= 0) {
      // The first week starts now: an upgrade must not summarize a week that was never recorded.
      settings.set(WEEKLY_SUMMARY_KEY, String(now));
      return false;
    }
    if (now - last < WEEK_MS) return false;
    settings.set(WEEKLY_SUMMARY_KEY, String(now));
    // What nightly care put away is counted on its own line, never listed or counted as something learned (DU-97 f).
    let pending = 0, undone = 0, tidied = 0, learned = 0;
    const counts = new Map<LearningKind, number>();
    for (const { status, source, kind, n } of learningEvents.weeklyTotals(last, now)) {
      if (status === "pending") pending += n;
      else if (status === "undone") undone += n;
      else if (source === "housekeeping") tidied += n;
      else {
        learned += n;
        counts.set(kind, (counts.get(kind) ?? 0) + n);
      }
    }
    if (!learned && !pending && !tidied && !undone) return false;
    const applied = learningEvents.list({ status: "applied", notSource: "housekeeping", since: last, until: now, byResolution: true, limit: 500 });
    // What changes how the agent works comes first; a member's own items are counted, not shown.
    const order: Record<LearningKind, number> = { preference: 0, skill: 1, lesson: 2, fact: 3, profile: 4 };
    const visible = applied.filter(shownToOwner).sort((a, b) => order[a.kind] - order[b.kind]);
    const listed = visible.slice(0, WEEKLY_SUMMARY_ITEMS);
    const rest = learned - listed.length;
    const summary = (locale: Locale) => {
      const totals = [...counts].map(([kind, n]) => `${kindLabel(locale, kind)} ${n}`).join(" · ") || t(locale, "learning.weekly.none");
      const lines = listed.map((event, i) => `${i + 1}. [${kindLabel(locale, event.kind)}] ${escapeHtml(event.summary)}`);
      const elsewhere = rest > 0
        ? t(locale, pending > 0 ? "learning.weekly.restAndPending" : "learning.weekly.rest", { n: rest })
        : pending > 0 ? t(locale, "learning.weekly.pendingOnly") : null;
      return [
        t(locale, "learning.weekly.title"),
        t(locale, "learning.weekly.learned", { totals })
          + (undone ? t(locale, "learning.weekly.undone", { n: undone }) : "")
          + (pending ? t(locale, "learning.weekly.pending", { n: pending }) : ""),
        ...lines,
        tidied ? t(locale, "learning.weekly.tidied", { n: tidied }) : null,
        elsewhere,
        listed.length ? t(locale, "learning.weekly.undoHint") : null,
      ].filter(Boolean).join("\n");
    };
    const sent = await this.toOwners((scope, locale) => {
      const row: ButtonRows[number] = [];
      const rows: ButtonRows = [];
      for (const [i, event] of listed.entries()) {
        const undo = this.buttons(LEARNING_ACTION_UNDO, scope, event.id, WEEK_MS);
        if (undo) row.push({ text: `↩️ ${i + 1}`, data: undo });
      }
      for (let i = 0; i < row.length; i += 4) rows.push(row.slice(i, i + 4));
      return { html: summary(locale), buttons: rows };
    });
    this.deps.log?.info("weekly learning summary sent", { owners: sent, learned, pending });
    return sent > 0;
  }

  /**
   * Handlers of the approve / discard / undo buttons. They are registered
   * kinds, so the tokens survive a restart; `InboundPipeline` has already
   * checked that the presser is an owner in their own direct chat.
   */
  registerActions(): () => void {
    const actions = this.deps.actions;
    if (!actions) return () => {};
    const reply = (scopeKey: string, html: string) =>
      this.deps.port.sendHtml(scopeKey, html, { record: false }).then(() => undefined, (err: unknown) => this.deps.log?.warn("learning action reply failed", { err }));
    const guarded = async (scopeKey: string, fn: (locale: Locale) => string) => {
      const locale = this.locale(scopeKey);
      let html: string;
      try {
        html = fn(locale);
      } catch (err) {
        if (!(err instanceof LedgerError)) throw err;
        html = err.code === "WRONG_STATUS"
          ? t(locale, "learning.action.handled")
          : err.code === "NOT_FOUND" ? t(locale, "learning.action.gone") : t(locale, "learning.action.failed", { error: escapeHtml(errorText(err, locale)) });
      }
      await reply(scopeKey, html);
    };
    const disposers = [
      actions.registerKind(LEARNING_ACTION_APPROVE, ({ scope, fromId, payload }) => guarded(scope.key, (locale) => {
        const event = this.approve(payloadSchema.parse(payload).eventId, `owner:${fromId}`);
        return t(locale, "learning.action.approved", { kind: kindLabel(locale, event.kind) });
      })),
      actions.registerKind(LEARNING_ACTION_REJECT, ({ scope, fromId, payload }) => guarded(scope.key, (locale) => {
        const event = this.reject(payloadSchema.parse(payload).eventId, `owner:${fromId}`);
        return t(locale, "learning.action.rejected", { kind: kindLabel(locale, event.kind) });
      })),
      actions.registerKind(LEARNING_ACTION_UNDO, ({ scope, fromId, payload }) => guarded(scope.key, (locale) => {
        const event = this.undo(payloadSchema.parse(payload).eventId, `owner:${fromId}`);
        return t(locale, "learning.action.undone", { kind: kindLabel(locale, event.kind), summary: escapeHtml(event.summary) });
      })),
    ];
    return () => {
      for (const dispose of disposers) dispose();
    };
  }
}
