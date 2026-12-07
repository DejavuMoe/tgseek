import { randomBytes } from "node:crypto";
import type { Capability, Scope } from "../scope";

export interface ActionContext<T> {
  kind: string;
  scope: Scope;
  fromId: number;
  payload: T;
}

export interface ActionSpec<T> {
  kind: string;
  scopeKey: string;
  requiredCaps: readonly Capability[] | "owner";
  allowedUserId?: number;
  payload: T;
  handler: (context: ActionContext<T>) => void | Promise<void>;
}

export interface ActionToken extends Omit<ActionSpec<unknown>, "handler"> {
  expiresAt: number;
  run: (scope: Scope, fromId: number) => void | Promise<void>;
}

export class ActionTokenStore {
  private readonly tokens = new Map<string, ActionToken>();

  constructor(
    private readonly options: { maxTokens?: number; ttlMs?: number } = {},
  ) {
    const { maxTokens = 1_000, ttlMs = 86_400_000 } = options;
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw new RangeError("maxTokens must be a positive integer");
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError("ttlMs must be positive and finite");
  }

  issue<T>(spec: ActionSpec<T>): string {
    const now = Date.now();
    for (const [id, action] of this.tokens) {
      if (action.expiresAt <= now) this.tokens.delete(id);
    }
    if (this.tokens.size >= (this.options.maxTokens ?? 1_000)) {
      this.tokens.delete(this.tokens.keys().next().value!);
    }
    const id = "act:" + randomBytes(16).toString("base64url");
    const { kind, scopeKey, requiredCaps, allowedUserId, handler, payload } = spec;
    this.tokens.set(id, {
      kind, scopeKey, allowedUserId, payload,
      requiredCaps: requiredCaps === "owner" ? "owner" : [...requiredCaps],
      expiresAt: now + (this.options.ttlMs ?? 86_400_000),
      run: (scope, fromId) => handler({ kind, scope, fromId, payload }),
    });
    return id;
  }

  get(id: string): ActionToken | undefined {
    const token = this.tokens.get(id);
    if (token && token.expiresAt <= Date.now()) {
      this.tokens.delete(id);
      return undefined;
    }
    return token;
  }

  revoke(id: string): void {
    this.tokens.delete(id);
  }
}
