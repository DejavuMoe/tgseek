import type { Db } from "../client";

/** The single Web Admin Console account (`admin_auth`, row id 1). */
export interface AdminAuthRecord {
  username: string;
  /** Argon2id hash; null until setup is completed. */
  passwordHash: string | null;
  /** SHA-256 (hex) of the one-time setup token; null once setup is completed. */
  bootstrapTokenHash: string | null;
  mustSetup: boolean;
  /** TOTP secret encrypted with the `totp` subkey; null when no authenticator is set up. */
  totpSecretEnc: string | null;
  totpEnabled: boolean;
  /** SHA-256 (hex) hashes of the unused recovery codes. */
  recoveryCodeHashes: string[];
  updatedAt: number;
}

export type AdminAuthPatch = Partial<Omit<AdminAuthRecord, "updatedAt">>;

export type AdminSessionScope = "setup_only" | "admin";

export interface AdminSessionRecord {
  nonce: string;
  scope: AdminSessionScope;
  csrf: string;
  expiresAt: number;
  revoked: boolean;
  createdAt: number;
}

interface AuthRow {
  username: string;
  password_hash: string | null;
  bootstrap_token_hash: string | null;
  must_setup: number;
  totp_secret_enc: string | null;
  totp_enabled: number;
  recovery_codes_json: string;
  updated_at: number;
}

interface SessionRow {
  nonce: string;
  scope: string;
  csrf: string;
  expires_at: number;
  revoked: number;
  created_at: number;
}

function parseHashes(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((h): h is string => typeof h === "string") : [];
  } catch {
    return [];
  }
}

function toAuth(row: AuthRow): AdminAuthRecord {
  return {
    username: row.username,
    passwordHash: row.password_hash,
    bootstrapTokenHash: row.bootstrap_token_hash,
    mustSetup: row.must_setup === 1,
    totpSecretEnc: row.totp_secret_enc,
    totpEnabled: row.totp_enabled === 1,
    recoveryCodeHashes: parseHashes(row.recovery_codes_json),
    updatedAt: row.updated_at,
  };
}

function toSession(row: SessionRow): AdminSessionRecord {
  return {
    nonce: row.nonce,
    scope: row.scope === "admin" ? "admin" : "setup_only",
    csrf: row.csrf,
    expiresAt: row.expires_at,
    revoked: row.revoked === 1,
    createdAt: row.created_at,
  };
}

export class AdminAuthRepo {
  constructor(private readonly db: Db) {}

  /** The account row; null on a database that has never been bootstrapped. */
  get(): AdminAuthRecord | null {
    const row = this.db.query<AuthRow, []>("SELECT * FROM admin_auth WHERE id = 1").get();
    return row ? toAuth(row) : null;
  }

  /** True when the account stores an encrypted TOTP secret (needs the master key file). */
  hasEncryptedSecret(): boolean {
    return this.get()?.totpSecretEnc != null;
  }

  /**
   * Puts the account into first-run setup: stores the hash of a new one-time
   * token and drops the password, authenticator and recovery codes. The
   * username is kept as the default offered by the setup form.
   */
  beginSetup(bootstrapTokenHash: string): AdminAuthRecord {
    this.db
      .query(
        `INSERT INTO admin_auth (id, bootstrap_token_hash, must_setup, updated_at) VALUES (1, $hash, 1, $now)
         ON CONFLICT(id) DO UPDATE SET
           bootstrap_token_hash = excluded.bootstrap_token_hash,
           must_setup = 1,
           password_hash = NULL,
           totp_secret_enc = NULL,
           totp_enabled = 0,
           recovery_codes_json = '[]',
           updated_at = excluded.updated_at`,
      )
      .run({ hash: bootstrapTokenHash, now: Date.now() });
    const saved = this.get();
    if (!saved) throw new Error("admin_auth row was not saved");
    return saved;
  }

  /** Updates the given fields of the existing account row. */
  update(patch: AdminAuthPatch): AdminAuthRecord {
    const current = this.get();
    if (!current) throw new Error("admin_auth is not initialised");
    const next = { ...current, ...patch };
    this.db
      .query(
        `UPDATE admin_auth SET username = $username, password_hash = $password_hash,
           bootstrap_token_hash = $bootstrap_token_hash, must_setup = $must_setup,
           totp_secret_enc = $totp_secret_enc, totp_enabled = $totp_enabled,
           recovery_codes_json = $recovery, updated_at = $now
         WHERE id = 1`,
      )
      .run({
        username: next.username,
        password_hash: next.passwordHash,
        bootstrap_token_hash: next.bootstrapTokenHash,
        must_setup: next.mustSetup ? 1 : 0,
        totp_secret_enc: next.totpSecretEnc,
        totp_enabled: next.totpEnabled ? 1 : 0,
        recovery: JSON.stringify(next.recoveryCodeHashes),
        now: Date.now(),
      });
    return this.get() as AdminAuthRecord;
  }

  /**
   * Removes one recovery-code hash if it is still unused. The check and the
   * write share one immediate transaction, so a code is never redeemed twice.
   */
  consumeRecoveryCode(hash: string): boolean {
    return this.db.transaction(() => {
      const current = this.get();
      if (!current || !current.recoveryCodeHashes.includes(hash)) return false;
      this.db
        .query("UPDATE admin_auth SET recovery_codes_json = $recovery, updated_at = $now WHERE id = 1")
        .run({ recovery: JSON.stringify(current.recoveryCodeHashes.filter((h) => h !== hash)), now: Date.now() });
      return true;
    }).immediate();
  }
}

export class AdminSessionsRepo {
  constructor(private readonly db: Db) {}

  create(s: Omit<AdminSessionRecord, "revoked" | "createdAt">): AdminSessionRecord {
    const now = Date.now();
    this.db
      .query(
        "INSERT INTO admin_sessions (nonce, scope, csrf, expires_at, revoked, created_at) VALUES ($nonce, $scope, $csrf, $expires_at, 0, $now)",
      )
      .run({ nonce: s.nonce, scope: s.scope, csrf: s.csrf, expires_at: s.expiresAt, now });
    return { ...s, revoked: false, createdAt: now };
  }

  get(nonce: string): AdminSessionRecord | null {
    const row = this.db.query<SessionRow, [string]>("SELECT * FROM admin_sessions WHERE nonce = ?").get(nonce);
    return row ? toSession(row) : null;
  }

  /** Changes the scope of a live session (setup → admin). */
  setScope(nonce: string, scope: AdminSessionScope): boolean {
    return this.db.query("UPDATE admin_sessions SET scope = ? WHERE nonce = ? AND revoked = 0").run(scope, nonce).changes > 0;
  }

  revoke(nonce: string): boolean {
    return this.db.query("UPDATE admin_sessions SET revoked = 1 WHERE nonce = ?").run(nonce).changes > 0;
  }

  /** Revokes every session, optionally sparing one (the session that changed the password). */
  revokeAll(exceptNonce = ""): number {
    return this.db.query("UPDATE admin_sessions SET revoked = 1 WHERE revoked = 0 AND nonce <> ?").run(exceptNonce).changes;
  }

  purgeExpired(now = Date.now()): number {
    return this.db.query("DELETE FROM admin_sessions WHERE expires_at <= ?").run(now).changes;
  }

  countActive(now = Date.now()): number {
    return this.db
      .query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM admin_sessions WHERE revoked = 0 AND expires_at > ?")
      .get(now)?.n ?? 0;
  }
}
