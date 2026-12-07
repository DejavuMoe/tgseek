import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { EncryptedSecret, SecretMetadata, SecretsRepo } from "../db/repo/secrets";
import { log, registerSecret } from "../logger";
import type { PrivacyGuard } from "../privacy";

export const SECRET_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

/** Consumer name of an extension plugin in `allowedPlaybooks` (§8.3); `*` never covers plugins. */
export const pluginConsumer = (pluginId: string): string => `plugin:${pluginId}`;

export class SecretVaultError extends Error {
  override name = "SecretVaultError";
}

export interface SecretsVaultOptions {
  encryptionKey?: string;
  privacy?: Pick<PrivacyGuard, "add">;
  onSecretPlaintext?: (value: string) => void;
}

function metadata({ name, kind, allowedPlaybooks, updatedAt }: SecretMetadata): SecretMetadata {
  return { name, kind, allowedPlaybooks, updatedAt };
}

export class SecretsVault {
  private readonly key: ArrayBuffer | undefined;

  constructor(private readonly repo: SecretsRepo, private readonly options: SecretsVaultOptions = {}) {
    const { encryptionKey } = options;
    if (encryptionKey) {
      this.key = hkdfSync("sha256", encryptionKey, "tgseek-secrets-v1", "aes-256-gcm", 32);
      registerSecret(encryptionKey);
    }
  }

  get configured(): boolean {
    return this.key !== undefined;
  }

  private requireKey(): ArrayBuffer {
    if (!this.key) throw new SecretVaultError("Configure SECRET_ENCRYPTION_KEY in .env to use the secrets vault.");
    return this.key;
  }

  private protect(value: string): void {
    registerSecret(value);
    this.options.privacy?.add(value);
    this.options.onSecretPlaintext?.(value);
  }

  set(input: { name: string; kind: string; value: string; allowedPlaybooks: string[] }): SecretMetadata {
    const key = this.requireKey();
    const { name, kind, value, allowedPlaybooks } = input;
    if (!SECRET_NAME_RE.test(name)) throw new SecretVaultError("Invalid secret name.");
    if (value.length === 0) throw new SecretVaultError("Secret value must be non-empty.");
    if (kind.trim().length === 0) throw new SecretVaultError("Secret kind must be non-empty.");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`${name}:${kind}`));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const secret: SecretMetadata = { name, kind, allowedPlaybooks: [...allowedPlaybooks], updatedAt: Date.now() };
    this.repo.upsert({
      ...secret,
      iv: iv.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
    });
    this.protect(value);
    return secret;
  }

  private decrypt(secret: EncryptedSecret, key: ArrayBuffer): string {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(secret.iv, "base64"), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(`${secret.name}:${secret.kind}`));
      decipher.setAuthTag(Buffer.from(secret.authTag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(secret.ciphertext, "base64")), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretVaultError("Could not decrypt secret. Check the vault key and stored data.");
    }
  }

  resolveForPlaybook(name: string, playbookId: string): { name: string; kind: string; value: string } {
    const key = this.requireKey();
    const secret = this.repo.get(name);
    if (!secret) throw new SecretVaultError("Secret not found.");
    const allowed = secret.allowedPlaybooks;
    if (!allowed.includes(playbookId) && !allowed.includes("*")) {
      throw new SecretVaultError("Secret is not allowed for this playbook.");
    }
    const value = this.decrypt(secret, key);
    this.protect(value);
    return { name, kind: secret.kind, value };
  }

  /**
   * Decrypts a secret for an extension plugin's own outbound request. Unlike
   * playbooks, the wildcard does not apply: the owner must list `plugin:<id>`.
   */
  resolveForPlugin(name: string, pluginId: string): { name: string; kind: string; value: string } {
    const key = this.requireKey();
    const secret = this.repo.get(name);
    if (!secret) throw new SecretVaultError("Secret not found.");
    if (!secret.allowedPlaybooks.includes(pluginConsumer(pluginId))) {
      throw new SecretVaultError("Secret is not allowed for this plugin.");
    }
    const value = this.decrypt(secret, key);
    this.protect(value);
    return { name, kind: secret.kind, value };
  }

  list(): SecretMetadata[] {
    return this.repo.list().map(metadata);
  }

  delete(name: string): boolean {
    return this.repo.delete(name);
  }

  preloadRedaction(): { loaded: number; failed: number } {
    const secrets = this.repo.list();
    const key = this.key;
    if (!key) {
      if (secrets.length) log.warn("Configure SECRET_ENCRYPTION_KEY in .env to preload stored secret redaction.");
      return { loaded: 0, failed: secrets.length };
    }
    let loaded = 0;
    let failed = 0;
    for (const secret of secrets) {
      try {
        this.protect(this.decrypt(secret, key));
        loaded++;
      } catch {
        failed++;
      }
    }
    if (failed) log.warn("Could not preload redaction for stored secrets", { failed });
    return { loaded, failed };
  }
}
