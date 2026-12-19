/**
 * The approval gate (v0.7 preview, V22-2).
 *
 * Some actions do not run when they are asked for: an MCP tool the operator
 * put on `askTools`, or a moderation action a member asked the group's
 * moderators for (AD-6). The request is posted as a card with two buttons,
 * Approve and Decline, and the action runs only when someone who may decide
 * presses Approve.
 *
 * - The two buttons are persisted action tokens (`action_tokens`), so a
 *   request survives a restart. Each carries the other's id; pressing either
 *   revokes both, and a request being decided is held in memory
 *   (`inFlight`), so two presses can never run an action twice.
 * - Who may press is checked three times: by the token itself (its
 *   conversation and `requiredCaps`, in `InboundPipeline`), here against the
 *   approver's live capabilities, and by the executor of the request kind
 *   against its own live state (the MCP tool still switched on, the approver's
 *   own moderation limits, the target still someone who may be acted on).
 *   A member's request is never approved by the member who made it, unless
 *   they are an owner.
 * - A platform that cannot show buttons gets no card, and nothing runs.
 * - The card shows the action, who asked and its arguments, scrubbed and cut;
 *   once decided it is edited (or answered, where messages cannot be edited)
 *   to say who decided and what came of it.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AuthService } from "../auth";
import type { ActionPort } from "../channels/action-port";
import type { Db } from "../db/client";
import type { SettingsRepo } from "../db/repo/settings";
import { newActionTokenId, type ActionContext, type ActionTokenStore } from "../format/action-tokens";
import { escapeHtml, htmlToPlain } from "../format/html";
import { chatLocale, errorText, t, type Key, type Locale, type Params } from "../i18n";
import type { Logger } from "../logger";
import { CAPABILITIES, type Capability, type Scope } from "../scope";

export const APPROVAL_APPROVE = "approval:approve";
export const APPROVAL_DECLINE = "approval:decline";
/** A request lapses after this long. */
export const APPROVAL_TTL_MS = 15 * 60_000;
export const APPROVAL_KINDS = ["mcp_tool", "mod_action"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
/** Requests one member may make in one conversation within `REQUEST_WINDOW_MS`. */
export const REQUEST_LIMIT = 3;
export const REQUEST_WINDOW_MS = 10 * 60_000;
/** Members whose recent requests are remembered at once; the oldest go first. */
const MAX_TRACKED_REQUESTERS = 5_000;
const DETAILS_MAX = 300;
const OUTCOME_MAX = 1_500;
const NAME_MAX = 80;

const envelopeSchema = z.strictObject({
  approvalId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  /** The other button of the pair. */
  peer: z.string().regex(/^act:[A-Za-z0-9_-]{22}$/),
  kind: z.enum(APPROVAL_KINDS),
  scopeKey: z.string().min(1).max(300),
  requiredCaps: z.union([z.literal("owner"), z.array(z.enum(CAPABILITIES)).min(1)]),
  requesterId: z.string().min(1).max(128),
  requesterName: z.string().max(200),
  /** The card as it was posted (HTML, already scrubbed and escaped), without the expiry line. */
  card: z.string().max(4_000),
  /** What the request kind needs to run it; only the Approve button carries it. */
  payload: z.unknown(),
});
type Envelope = z.output<typeof envelopeSchema>;

export interface PendingApprovalView {
  approvalId: string;
  kind: ApprovalKind;
  scopeKey: string;
  requesterId: string;
  requesterName: string;
  /** Scrubbed plain text from the posted card. */
  summary: string;
  createdAt: number;
  expiresAt: number;
}

export interface ApprovalSubmission {
  kind: ApprovalKind;
  /** The conversation the card is posted in and pressed in. */
  scopeKey: string;
  /** Who may press: `owner`, or every one of these capabilities. */
  requiredCaps: readonly Capability[] | "owner";
  requester: { id: string; name: string };
  /** The action, worded for the conversation's locale (plain text; escaped here). */
  action: (locale: Locale) => string;
  /** Arguments or targets shown on the card: scrubbed, cut and escaped here. */
  details?: string;
  /** Why it was asked for (a member's words): scrubbed, cut and escaped here. */
  reason?: string;
  /** JSON-safe data the kind's executor runs it with; frozen at the request. */
  payload: unknown;
  threadId?: string;
  replyTo?: string;
}

export type ApprovalSubmitResult =
  | { ok: true; approvalId: string; expiresAt: number }
  | { ok: false; reason: "no_buttons" | "unavailable" | "send_failed" };

/** Who pressed Approve, with what they hold in that conversation right now. */
export interface ApprovalApprover {
  id: string;
  name: string;
  isOwner: boolean;
  caps: ReadonlySet<Capability>;
  tools: Partial<Record<Capability, ReadonlySet<string>>>;
}

export interface ApprovalDecision<P = unknown> {
  approvalId: string;
  kind: ApprovalKind;
  scope: Scope;
  approver: ApprovalApprover;
  requester: { id: string; name: string };
  payload: P;
}

/** Why an approved request does not run. `keep`: it stays open for someone else; otherwise it is closed. */
export interface ApprovalRefusal {
  key: Key;
  params?: Params;
  keep?: boolean;
}

/** What a request kind does once approved. */
export interface ApprovalExecutor<P = unknown> {
  /** Reads the stored payload; throwing closes the request. */
  parse(payload: unknown): P;
  /** Live checks right before running: null lets it run. */
  check(decision: ApprovalDecision<P>): Promise<ApprovalRefusal | null>;
  /** Runs it. Returns the outcome as plain text (untrusted: scrubbed and cut before it is shown), or throws. */
  run(decision: ApprovalDecision<P>): Promise<string>;
}

export interface ApprovalServiceDeps {
  actions: Pick<ActionTokenStore, "issue" | "registerKind" | "revoke" | "get">;
  /** The token store's database, when persisted. */
  db?: Db;
  port: Pick<ActionPort, "sendHtml" | "editHtml" | "capabilities">;
  settings: Pick<SettingsRepo, "getChat">;
  auth: Pick<AuthService, "accessFor" | "isOwner">;
  /** Hides secrets and server details in what a card shows. */
  scrub: (text: string) => string;
  log?: Pick<Logger, "warn" | "info" | "debug">;
  now?: () => number;
  ttlMs?: number;
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class ApprovalService {
  private readonly executors = new Map<ApprovalKind, ApprovalExecutor>();
  /** Requests being decided right now: a second press of either button does nothing. */
  private readonly inFlight = new Set<string>();
  private readonly pending = new Map<string, { token: string; createdAt: number; expiresAt: number }>();
  /** Recent request times per conversation and member (`takeRequestSlot`). */
  private readonly requests = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(private readonly deps: ApprovalServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  get ttlMs(): number {
    return this.deps.ttlMs ?? APPROVAL_TTL_MS;
  }

  /** Sets what a request kind does once approved; returns a disposer. */
  handle<P>(kind: ApprovalKind, executor: ApprovalExecutor<P>): () => void {
    if (this.executors.has(kind)) throw new Error(`duplicate approval kind: ${kind}`);
    const e = executor as ApprovalExecutor;
    this.executors.set(kind, e);
    return () => {
      if (this.executors.get(kind) === e) this.executors.delete(kind);
    };
  }

  /** Registers the two buttons with the token store; returns a disposer. */
  register(): () => void {
    const approve = this.deps.actions.registerKind(APPROVAL_APPROVE, (ctx) => this.press(ctx, true));
    const decline = this.deps.actions.registerKind(APPROVAL_DECLINE, (ctx) => this.press(ctx, false));
    // Restore only the index. The token store remains authoritative for the request and its expiry.
    const rows = this.deps.db?.query<{ token: string }, [string, number]>(
      "SELECT token FROM action_tokens WHERE action_kind = ? AND expires_at > ?",
    ).all(APPROVAL_APPROVE, this.now());
    for (const { token } of rows ?? []) {
      const request = this.requestFor(token);
      if (request) {
        const { env, expiresAt } = request;
        this.pending.set(env.approvalId, { token, createdAt: expiresAt - this.ttlMs, expiresAt });
      }
    }
    return () => {
      approve();
      decline();
    };
  }

  private requestFor(token: string) {
    const action = this.deps.actions.get(token);
    if (action?.kind !== APPROVAL_APPROVE) return null;
    const parsed = envelopeSchema.safeParse(action.payload);
    if (!parsed.success || parsed.data.scopeKey !== action.scopeKey) return null;
    return { env: parsed.data, expiresAt: action.expiresAt };
  }

  private pruneExpired(now: number): void {
    for (const [id, entry] of this.pending) if (entry.expiresAt <= now) this.pending.delete(id);
  }

  listPending(): PendingApprovalView[] {
    this.pruneExpired(this.now());
    const views: PendingApprovalView[] = [];
    const plain = (value: string) => this.deps.scrub(value)
      .replace(/act:[A-Za-z0-9_-]{22}/g, "[redacted]").replace(/<redacted>/g, "[redacted]").replace(/<[^>]*>/g, "");
    for (const [approvalId, { token, createdAt, expiresAt }] of this.pending) {
      const request = this.requestFor(token);
      if (request?.env.approvalId !== approvalId) {
        this.pending.delete(approvalId);
        continue;
      }
      const { kind, scopeKey, requesterId, requesterName, card } = request.env;
      views.push({
        approvalId, kind, scopeKey: plain(scopeKey), requesterId: plain(requesterId), requesterName: plain(requesterName),
        summary: plain(htmlToPlain(card)), createdAt, expiresAt,
      });
    }
    return views;
  }

  async cancel(approvalId: string, by = "console"): Promise<boolean> {
    if (this.inFlight.has(approvalId)) return false;
    const entry = this.pending.get(approvalId);
    if (!entry || entry.expiresAt <= this.now()) return false;
    const request = this.requestFor(entry.token);
    if (request?.env.approvalId !== approvalId) return false;
    this.consume(entry.token, request.env);
    this.deps.log?.info("approval cancelled", { approvalId, by });
    return true;
  }

  /** Whether the conversation's channel can show the buttons of a card (false when it is not connected). */
  supportsButtons(scopeKey: string): boolean {
    try {
      return this.deps.port.capabilities(scopeKey).supportsButtons === true;
    } catch {
      return false;
    }
  }

  /**
   * Takes one of a member's request slots in a conversation: false when they already made `REQUEST_LIMIT`
   * requests there within `REQUEST_WINDOW_MS`. Old entries are dropped as it goes.
   */
  takeRequestSlot(scopeKey: string, userId: string): boolean {
    const now = this.now();
    for (const [key, times] of this.requests) {
      const kept = times.filter((at) => now - at < REQUEST_WINDOW_MS);
      if (kept.length) this.requests.set(key, kept);
      else this.requests.delete(key);
    }
    const key = `${scopeKey}\n${userId}`;
    const times = this.requests.get(key) ?? [];
    if (times.length >= REQUEST_LIMIT) return false;
    this.requests.delete(key);
    this.requests.set(key, [...times, now]);
    while (this.requests.size > MAX_TRACKED_REQUESTERS) this.requests.delete(this.requests.keys().next().value!);
    return true;
  }

  /** Posts the card of a request. Nothing runs here; a platform without buttons gets nothing. */
  async submit(request: ApprovalSubmission): Promise<ApprovalSubmitResult> {
    const { actions, port, settings, log } = this.deps;
    if (!this.executors.has(request.kind)) throw new Error(`approval kind not handled: ${request.kind}`);
    let supportsButtons: boolean;
    try {
      supportsButtons = port.capabilities(request.scopeKey).supportsButtons === true;
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    if (!supportsButtons) return { ok: false, reason: "no_buttons" };
    const locale = chatLocale(settings, request.scopeKey);
    const card = this.cardOf(locale, request);
    const approvalId = randomBytes(12).toString("base64url");
    const approveToken = newActionTokenId();
    const declineToken = newActionTokenId();
    const requiredCaps = request.requiredCaps === "owner" ? "owner" as const : [...request.requiredCaps];
    const base = {
      approvalId, kind: request.kind, scopeKey: request.scopeKey, requiredCaps,
      requesterId: request.requester.id, requesterName: cut(request.requester.name, 200), card,
    };
    const spec = { scopeKey: request.scopeKey, requiredCaps, createdBy: request.requester.id, ttlMs: this.ttlMs };
    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlMs;
    this.pruneExpired(createdAt);
    actions.issue({ ...spec, id: approveToken, kind: APPROVAL_APPROVE, payload: { ...base, peer: declineToken, payload: request.payload } satisfies Envelope });
    actions.issue({ ...spec, id: declineToken, kind: APPROVAL_DECLINE, payload: { ...base, peer: approveToken, payload: null } satisfies Envelope });
    this.pending.set(approvalId, { token: approveToken, createdAt, expiresAt });
    const minutes = Math.max(1, Math.round(this.ttlMs / 60_000));
    try {
      await port.sendHtml(request.scopeKey, `${card}\n${t(locale, "approval.card.expiry", { minutes })}`, {
        buttons: [[
          { text: t(locale, "approval.button.approve"), data: approveToken },
          { text: t(locale, "approval.button.decline"), data: declineToken },
        ]],
        record: false,
        markdown: false,
        ...(request.threadId ? { threadId: request.threadId } : {}),
        ...(request.replyTo ? { replyTo: request.replyTo } : {}),
      });
    } catch (err) {
      this.consume(approveToken, { approvalId, peer: declineToken });
      log?.warn("approval card could not be sent", { scopeKey: request.scopeKey, kind: request.kind, err });
      return { ok: false, reason: "send_failed" };
    }
    log?.info("approval requested", { scopeKey: request.scopeKey, kind: request.kind, approvalId, requesterId: request.requester.id });
    return { ok: true, approvalId, expiresAt };
  }

  private cardOf(locale: Locale, request: ApprovalSubmission): string {
    const { scrub } = this.deps;
    const clean = (text: string, max: number) => escapeHtml(cut(scrub(text).replace(/\s+/g, " ").trim(), max));
    const lines = [
      t(locale, "approval.card.title"),
      clean(request.action(locale), DETAILS_MAX),
      t(locale, "approval.card.requester", { name: clean(request.requester.name, NAME_MAX) || "?" }),
    ];
    if (request.details?.trim()) lines.push(t(locale, "approval.card.details", { details: clean(request.details, DETAILS_MAX) }));
    if (request.reason?.trim()) lines.push(t(locale, "approval.card.reason", { reason: clean(request.reason, DETAILS_MAX) }));
    return lines.join("\n");
  }

  private async press(ctx: ActionContext<unknown>, approve: boolean): Promise<void> {
    const { log } = this.deps;
    const parsed = envelopeSchema.safeParse(ctx.payload);
    if (!parsed.success) {
      log?.warn("approval button with an unreadable request", { kind: ctx.kind });
      return;
    }
    const env = parsed.data;
    // The pipeline matched the token to the conversation it was pressed in; the stored request must agree.
    if (ctx.scope.key !== env.scopeKey || !ctx.token || !this.deps.actions.get(ctx.token)) return;
    const executor = this.executors.get(env.kind);
    if (!executor) return;
    const locale = chatLocale(this.deps.settings, env.scopeKey);
    if (this.inFlight.has(env.approvalId)) {
      await this.notice(env, ctx, locale, "approval.refused.busy");
      return;
    }
    this.inFlight.add(env.approvalId);
    try {
      const approver = await this.approverOf(env, ctx);
      if (!approver) {
        await this.notice(env, ctx, locale, "approval.refused.authority");
        return;
      }
      const name = escapeHtml(cut(this.deps.scrub(approver.name), NAME_MAX));
      if (!approve) {
        this.consume(ctx.token, env);
        log?.info("approval declined", { scopeKey: env.scopeKey, approvalId: env.approvalId, by: approver.id });
        await this.close(env, ctx, t(locale, "approval.state.declined", { name }));
        return;
      }
      // A member's request needs someone else: the member who asked never approves it, unless an owner.
      if (env.kind === "mod_action" && approver.id === env.requesterId && !approver.isOwner) {
        await this.notice(env, ctx, locale, "approval.refused.self");
        return;
      }
      let payload: unknown;
      try {
        payload = executor.parse(env.payload);
      } catch {
        this.consume(ctx.token, env);
        await this.close(env, ctx, t(locale, "approval.state.closed", { reason: t(locale, "approval.closed.unsupported") }));
        return;
      }
      const decision: ApprovalDecision = {
        approvalId: env.approvalId, kind: env.kind, scope: ctx.scope, approver,
        requester: { id: env.requesterId, name: env.requesterName }, payload,
      };
      const refusal = await executor.check(decision);
      if (refusal?.keep) {
        await this.notice(env, ctx, locale, refusal.key, refusal.params);
        return;
      }
      // From here on neither button does anything again.
      this.consume(ctx.token, env);
      if (refusal) {
        await this.close(env, ctx, t(locale, "approval.state.closed", { reason: t(locale, refusal.key, refusal.params) }));
        return;
      }
      log?.info("approval granted", { scopeKey: env.scopeKey, kind: env.kind, approvalId: env.approvalId, by: approver.id });
      let result: string;
      try {
        const outcome = this.deps.scrub(await executor.run(decision)).trim();
        result = outcome ? t(locale, "approval.result.done", { outcome: escapeHtml(cut(outcome, OUTCOME_MAX)) }) : t(locale, "approval.result.doneEmpty");
      } catch (err) {
        log?.warn("approved action failed", { scopeKey: env.scopeKey, kind: env.kind, approvalId: env.approvalId, err });
        result = t(locale, "approval.result.failed", { reason: escapeHtml(cut(this.deps.scrub(errorText(err, locale)), DETAILS_MAX)) });
      }
      await this.close(env, ctx, `${t(locale, "approval.state.approved", { name })}\n${result}`);
    } finally {
      this.inFlight.delete(env.approvalId);
    }
  }

  /** The presser with what they hold now, when that covers what the request asks of its approver; else null. */
  private async approverOf(env: Envelope, ctx: ActionContext<unknown>): Promise<ApprovalApprover | null> {
    const { auth } = this.deps;
    const isOwner = auth.isOwner(ctx.scope.instanceId, ctx.fromId);
    const base = { id: ctx.fromId, name: ctx.fromName ?? ctx.fromId, isOwner };
    if (env.requiredCaps === "owner") return isOwner ? { ...base, caps: new Set(CAPABILITIES), tools: {} } : null;
    const access = await auth.accessFor(ctx.fromId, ctx.scope);
    if (!env.requiredCaps.every((cap) => access.caps.has(cap))) return null;
    return { ...base, caps: access.caps, tools: access.tools };
  }

  private consume(token: string, { approvalId, peer }: Pick<Envelope, "approvalId" | "peer">): void {
    const revoke = () => {
      this.deps.actions.revoke(token);
      this.deps.actions.revoke(peer);
    };
    if (this.deps.db) this.deps.db.transaction(revoke)();
    else revoke();
    this.pending.delete(approvalId);
  }

  /** A short answer to whoever pressed, under the card; the request stays as it is. */
  private async notice(env: Envelope, ctx: ActionContext<unknown>, locale: Locale, key: Key, params?: Params): Promise<void> {
    await this.deps.port
      .sendHtml(env.scopeKey, t(locale, key, params), { record: false, markdown: false, ...(ctx.messageId ? { replyTo: ctx.messageId } : {}) })
      .then(() => undefined, (err: unknown) => this.deps.log?.warn("approval notice could not be sent", { scopeKey: env.scopeKey, err }));
  }

  /** The card says how the request ended: edited in place where the platform can, else answered under it. */
  private async close(env: Envelope, ctx: ActionContext<unknown>, state: string): Promise<void> {
    const { port, log } = this.deps;
    const html = `${env.card}\n\n${state}`;
    let canEdit = false;
    try {
      canEdit = port.capabilities(env.scopeKey).supportsEdit === true;
    } catch {
      canEdit = false;
    }
    if (ctx.messageId && canEdit) {
      try {
        await port.editHtml(env.scopeKey, ctx.messageId, html, { buttons: [], markdown: false });
        return;
      } catch (err) {
        log?.debug("approval card could not be edited; answering under it", { scopeKey: env.scopeKey, err });
      }
    }
    await port
      .sendHtml(env.scopeKey, html, { record: false, markdown: false, ...(ctx.messageId ? { replyTo: ctx.messageId } : {}) })
      .then(() => undefined, (err: unknown) => log?.warn("approval outcome could not be sent", { scopeKey: env.scopeKey, err }));
  }
}
