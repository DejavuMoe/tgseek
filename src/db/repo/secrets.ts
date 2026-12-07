import type { Db } from "../client";

export interface SecretMetadata {
  name: string;
  kind: string;
  allowedPlaybooks: string[];
  updatedAt: number;
}

export interface EncryptedSecret extends SecretMetadata {
  iv: string;
  ciphertext: string;
  authTag: string;
}

type Row = Omit<EncryptedSecret, "allowedPlaybooks"> & { allowlist: string };
const SELECT = `SELECT name, kind, iv, ciphertext, auth_tag AS authTag,
  allowed_playbooks_json AS allowlist, updated_at AS updatedAt FROM secrets`;

function toSecret({ allowlist, ...row }: Row): EncryptedSecret {
  let allowedPlaybooks: string[] = [];
  try {
    const parsed: unknown = JSON.parse(allowlist);
    if (Array.isArray(parsed) && parsed.every((id) => typeof id === "string")) allowedPlaybooks = parsed;
  } catch {
    // A corrupt allowlist grants no access.
  }
  return { ...row, allowedPlaybooks };
}

export class SecretsRepo {
  constructor(private readonly db: Db) {}

  upsert({ allowedPlaybooks, ...secret }: EncryptedSecret): void {
    this.db.query(
      `INSERT INTO secrets (name, kind, iv, ciphertext, auth_tag, allowed_playbooks_json, updated_at)
       VALUES ($name, $kind, $iv, $ciphertext, $authTag, $allowlist, $updatedAt)
       ON CONFLICT(name) DO UPDATE SET kind = excluded.kind, iv = excluded.iv, ciphertext = excluded.ciphertext,
         auth_tag = excluded.auth_tag, allowed_playbooks_json = excluded.allowed_playbooks_json,
         updated_at = excluded.updated_at`,
    ).run({ ...secret, allowlist: JSON.stringify(allowedPlaybooks) });
  }

  get(name: string): EncryptedSecret | null {
    const row = this.db.query<Row, [string]>(`${SELECT} WHERE name = ?`).get(name);
    return row ? toSecret(row) : null;
  }

  list(): EncryptedSecret[] {
    return this.db.query<Row, []>(`${SELECT} ORDER BY name`).all().map(toSecret);
  }

  delete(name: string): boolean {
    return this.db.query("DELETE FROM secrets WHERE name = ?").run(name).changes > 0;
  }
}
