import type { Db } from "../client";

/** A persisted message-button action (`act:*` callback data) that survives restarts. */
export interface StoredActionToken {
  token: string;
  actionKind: string;
  scopeKey: string;
  payload: unknown;
  /** Platform user id of the issuer; null for tokens issued by the system. */
  createdBy: string | null;
  expiresAt: number;
}

interface ActionTokenRow {
  token: string;
  action_kind: string;
  scope_key: string;
  payload_json: string;
  created_by: string | null;
  expires_at: number;
}

function toToken(row: ActionTokenRow): StoredActionToken {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = null;
  }
  return {
    token: row.token,
    actionKind: row.action_kind,
    scopeKey: row.scope_key,
    payload,
    createdBy: row.created_by,
    expiresAt: row.expires_at,
  };
}

export class ActionTokensRepo {
  constructor(private readonly db: Db) {}

  save(t: StoredActionToken): void {
    this.db
      .query(
        `INSERT INTO action_tokens (token, action_kind, scope_key, payload_json, created_by, expires_at)
         VALUES ($token, $kind, $scope_key, $payload, $created_by, $expires_at)
         ON CONFLICT(token) DO UPDATE SET action_kind = excluded.action_kind, scope_key = excluded.scope_key,
           payload_json = excluded.payload_json, created_by = excluded.created_by, expires_at = excluded.expires_at`,
      )
      .run({
        token: t.token,
        kind: t.actionKind,
        scope_key: t.scopeKey,
        payload: JSON.stringify(t.payload ?? null),
        created_by: t.createdBy,
        expires_at: t.expiresAt,
      });
  }

  /** The stored token, expired or not (callers check `expiresAt`). */
  get(token: string): StoredActionToken | null {
    const row = this.db.query<ActionTokenRow, [string]>("SELECT * FROM action_tokens WHERE token = ?").get(token);
    return row ? toToken(row) : null;
  }

  delete(token: string): boolean {
    return this.db.query("DELETE FROM action_tokens WHERE token = ?").run(token).changes > 0;
  }

  purgeExpired(now = Date.now()): number {
    return this.db.query("DELETE FROM action_tokens WHERE expires_at <= ?").run(now).changes;
  }
}
