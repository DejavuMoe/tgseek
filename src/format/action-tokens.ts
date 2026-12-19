import { randomBytes } from "node:crypto";
import type { ActionTokensRepo } from "../db/repo/action-tokens";
import type { Capability, Scope } from "../scope";

/** Longest life one token may ask for (`ActionSpec.ttlMs`). */
export const MAX_TOKEN_TTL_MS = 30 * 86_400_000;

const TOKEN_ID_RE = /^act:[A-Za-z0-9_-]{22}$/;

/**
 * A fresh token id, for a caller that must know the ids of several tokens before issuing them (the two buttons of an
 * approval name each other, so pressing one can revoke both). Pass it as `ActionSpec.id`.
 */
export function newActionTokenId(): string {
  return "act:" + randomBytes(16).toString("base64url");
}

export interface ActionContext<T> {
  kind: string;
  /** The id of the pressed token, so a handler can revoke it. */
  token?: string;
  scope: Scope;
  /** Platform user id of whoever pressed the button. */
  fromId: string;
  payload: T;
  /** Display name of whoever pressed the button, when the channel event carried it. */
  fromName?: string;
  /** The message the button is under, when the platform reports it. */
  messageId?: string;
}

/** What the channel event adds to a button press besides who pressed it. */
export interface ActionPress {
  fromName?: string;
  messageId?: string;
}

export type ActionHandler<T = unknown> = (context: ActionContext<T>) => void | Promise<void>;

export interface ActionSpec<T> {
  kind: string;
  scopeKey: string;
  requiredCaps: readonly Capability[] | "owner";
  /** Only this user may press the button. */
  allowedUserId?: string;
  payload: T;
  /**
   * In-memory handler (the token dies with the process). Leave it out for a
   * kind registered with `registerKind`: the token is then persisted (when the
   * store has a repo) and survives restarts. The payload must be JSON-safe.
   */
  handler?: ActionHandler<T>;
  /** Recorded on persisted tokens; defaults to `allowedUserId`. */
  createdBy?: string;
  /** How long this token lives, when it should outlast the store's default (a weekly summary's buttons); at most 30 days. */
  ttlMs?: number;
  /** A token id made with `newActionTokenId` that is not in use; a fresh one when left out. */
  id?: string;
}

export interface ActionToken extends Omit<ActionSpec<unknown>, "handler" | "createdBy" | "id"> {
  expiresAt: number;
  run: (scope: Scope, fromId: string, press?: ActionPress) => void | Promise<void>;
}

/** What a persisted token stores besides kind/scope (the table has a single payload column). */
interface PersistedEnvelope {
  payload: unknown;
  requiredCaps: readonly Capability[] | "owner";
  allowedUserId?: string;
}

function isEnvelope(value: unknown): value is PersistedEnvelope {
  if (!value || typeof value !== "object") return false;
  const caps = (value as PersistedEnvelope).requiredCaps;
  return caps === "owner" || (Array.isArray(caps) && caps.every((c) => typeof c === "string"));
}

export interface ActionTokenStoreOptions {
  maxTokens?: number;
  ttlMs?: number;
  /** Persists tokens of registered kinds so they survive restarts. */
  repo?: Pick<ActionTokensRepo, "save" | "get" | "delete">;
}

/**
 * Scoped `act:*` callback tokens. Tokens with an inline handler live only in
 * memory; tokens of a kind registered via `registerKind` are also written to
 * `action_tokens` (when a repo is given) and resolved again after a restart.
 */
export class ActionTokenStore {
  private readonly tokens = new Map<string, ActionToken>();
  private readonly persisted = new WeakSet<ActionToken>();
  private uncached?: { id: string; ref: WeakRef<ActionToken> };
  private readonly kinds = new Map<string, ActionHandler>();

  constructor(private readonly options: ActionTokenStoreOptions = {}) {
    const { maxTokens = 1_000, ttlMs = 86_400_000 } = options;
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw new RangeError("maxTokens must be a positive integer");
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError("ttlMs must be positive and finite");
  }

  /** Registers the handler of a named action kind; returns a disposer. */
  registerKind<T>(kind: string, handler: ActionHandler<T>): () => void {
    if (this.kinds.has(kind)) throw new Error(`duplicate action kind: ${kind}`);
    const h = handler as ActionHandler;
    this.kinds.set(kind, h);
    return () => {
      if (this.kinds.get(kind) === h) this.kinds.delete(kind);
    };
  }

  issue<T>(spec: ActionSpec<T>): string {
    const now = Date.now();
    const { kind, scopeKey, requiredCaps, allowedUserId, handler, payload } = spec;
    if (spec.ttlMs !== undefined && !(Number.isFinite(spec.ttlMs) && spec.ttlMs > 0 && spec.ttlMs <= MAX_TOKEN_TTL_MS)) {
      throw new RangeError("ttlMs must be positive and at most 30 days");
    }
    if (!handler && !this.kinds.has(kind)) throw new Error(`action kind not registered: ${kind}`);
    if (spec.id !== undefined && (!TOKEN_ID_RE.test(spec.id) || this.tokens.has(spec.id) || this.options.repo?.get(spec.id))) {
      throw new Error("action token id is malformed or already in use");
    }
    const id = spec.id ?? newActionTokenId();
    const expiresAt = now + (spec.ttlMs ?? this.options.ttlMs ?? 86_400_000);
    const caps = requiredCaps === "owner" ? "owner" : [...requiredCaps];
    const token = this.build(id, kind, scopeKey, caps, allowedUserId, payload, expiresAt, handler as ActionHandler | undefined);
    if (!handler && this.options.repo) {
      const envelope: PersistedEnvelope = { payload, requiredCaps: caps, allowedUserId };
      this.options.repo.save({
        token: id,
        actionKind: kind,
        scopeKey,
        payload: envelope,
        createdBy: spec.createdBy ?? allowedUserId ?? null,
        expiresAt,
      });
      this.persisted.add(token);
    }
    this.cache(id, token, now);
    return id;
  }

  private cache(id: string, token: ActionToken, now: number): void {
    let recoverable: string | undefined;
    for (const [key, action] of this.tokens) {
      if (action.expiresAt <= now) this.tokens.delete(key);
      else if (this.persisted.has(action)) recoverable ??= key;
    }
    if (this.tokens.size >= (this.options.maxTokens ?? 1_000)) {
      if (!recoverable && this.persisted.has(token)) {
        // All slots hold irreplaceable handlers. Preserve identity for the callback's second check without retaining the token.
        this.uncached = { id, ref: new WeakRef(token) };
        return;
      }
      this.tokens.delete(recoverable ?? this.tokens.keys().next().value!);
    }
    this.tokens.set(id, token);
  }

  get(id: string): ActionToken | undefined {
    const now = Date.now();
    const token = this.tokens.get(id);
    if (token) {
      if (token.expiresAt > now) return token;
      this.revoke(id);
      return undefined;
    }
    const stored = this.options.repo?.get(id);
    if (!stored) return undefined;
    if (stored.expiresAt <= now || !this.kinds.has(stored.actionKind) || !isEnvelope(stored.payload)) {
      if (stored.expiresAt <= now) this.options.repo?.delete(id);
      return undefined;
    }
    const { payload, requiredCaps, allowedUserId } = stored.payload;
    // Cached so repeated lookups return the same object (the callback handler compares identities).
    const previous = this.uncached?.id === id ? this.uncached.ref.deref() : undefined;
    const restored = previous ?? this.build(id, stored.actionKind, stored.scopeKey, requiredCaps, allowedUserId, payload, stored.expiresAt);
    this.persisted.add(restored);
    this.cache(id, restored, now);
    return restored;
  }

  revoke(id: string): void {
    if (this.uncached?.id === id) this.uncached = undefined;
    this.tokens.delete(id);
    this.options.repo?.delete(id);
  }

  /** Drops cached tokens after the chat purge transaction removes persisted tokens. */
  forgetScope(scopeKey: string): void {
    if (this.uncached?.ref.deref()?.scopeKey === scopeKey) this.uncached = undefined;
    for (const [id, token] of this.tokens) {
      if (token.scopeKey === scopeKey) this.tokens.delete(id);
    }
  }

  private build(
    id: string,
    kind: string,
    scopeKey: string,
    requiredCaps: readonly Capability[] | "owner",
    allowedUserId: string | undefined,
    payload: unknown,
    expiresAt: number,
    handler?: ActionHandler,
  ): ActionToken {
    return {
      kind,
      scopeKey,
      allowedUserId,
      payload,
      requiredCaps,
      expiresAt,
      run: (scope, fromId, press) => {
        const h = handler ?? this.kinds.get(kind);
        if (!h) throw new Error(`action kind not registered: ${kind}`);
        return h({ kind, token: id, scope, fromId, payload, ...(press?.fromName ? { fromName: press.fromName } : {}), ...(press?.messageId ? { messageId: press.messageId } : {}) });
      },
    };
  }
}
