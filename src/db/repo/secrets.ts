import type { Db } from "../client";

export interface SecretMetadata {
  name: string;
  kind: string;
  allowedPlaybooks: string[];
  updatedAt: number;
  description?: string;
  headerHint?: string;
  bindings?: SecretBinding[];
}

export interface SecretBinding {
  consumer: string;
  origin: string;
  header?: string;
}

export type SecretMeta = SecretMetadata;

export interface EncryptedSecret extends Omit<SecretMetadata, "description" | "headerHint" | "bindings"> {
  iv: string;
  ciphertext: string;
  authTag: string;
  policyJson: string | null;
}

type Row = Omit<EncryptedSecret, "allowedPlaybooks"> & { allowlist: string };
const SELECT = `SELECT name, kind, iv, ciphertext, auth_tag AS authTag,
  allowed_playbooks_json AS allowlist, updated_at AS updatedAt, policy_json AS policyJson FROM secrets`;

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
      `INSERT INTO secrets (name, kind, iv, ciphertext, auth_tag, allowed_playbooks_json, updated_at, policy_json)
       VALUES ($name, $kind, $iv, $ciphertext, $authTag, $allowlist, $updatedAt, $policyJson)
       ON CONFLICT(name) DO UPDATE SET kind = excluded.kind, iv = excluded.iv, ciphertext = excluded.ciphertext,
         auth_tag = excluded.auth_tag, allowed_playbooks_json = excluded.allowed_playbooks_json,
         updated_at = excluded.updated_at, policy_json = excluded.policy_json`,
    ).run({ ...secret, allowlist: JSON.stringify(allowedPlaybooks) });
  }

  update(name: string, seal: (existing: EncryptedSecret | null) => EncryptedSecret): EncryptedSecret {
    return this.db.transaction(() => {
      const encrypted = seal(this.get(name));
      this.upsert(encrypted);
      return encrypted;
    }).immediate();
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
