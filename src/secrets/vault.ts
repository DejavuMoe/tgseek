import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import type { EncryptedSecret, SecretMetadata, SecretsRepo } from "../db/repo/secrets";
import { log, registerSecret } from "../logger";
import type { PrivacyGuard } from "../privacy";

export const SECRET_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
export type { SecretBinding, SecretMeta } from "../db/repo/secrets";

/**
 * Who may read a secret. Every consumer names its kind:
 * `channel:<instanceId>`, `plugin:<id>`, `mcp:<id>`, `template:<id>` or `tool:<name>`.
 */
export const SECRET_CONSUMER_RE = /^(?:channel|plugin|mcp|template|tool):[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
export const channelConsumer = (instanceId: string): string => `channel:${instanceId}`;
export const templateConsumer = (id: string): string => `template:${id}`;
export const pluginConsumer = (pluginId: string): string => `plugin:${pluginId}`;
export const toolConsumer = (name: string): string => `tool:${name}`;
export const mcpConsumer = (id: string): string => `mcp:${id}`;
const consumer = z.string().regex(SECRET_CONSUMER_RE);
const headerName = z.string().max(128).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
const policySchema = z.strictObject({
  description: z.string().max(2_000).optional(),
  headerHint: headerName.optional(),
  bindings: z.array(z.strictObject({
    consumer,
    origin: z.url({ protocol: /^https?$/ }).refine((url) => {
      const parsed = new URL(url);
      return url === parsed.origin || url === parsed.origin + "/";
    }).transform((url) => new URL(url).origin),
    header: headerName.optional(),
  })).max(100).optional(),
});

export const secretWriteSchema = z.strictObject({
  name: z.string().regex(SECRET_NAME_RE),
  kind: z.string().trim().min(1).max(128).optional(),
  value: z.string().min(1).max(32_000).optional(),
  /** `*` admits every template and nothing else. */
  allowedConsumers: z.array(z.union([z.literal("*"), consumer])).max(100).optional(),
  description: policySchema.shape.description.nullable(),
  headerHint: policySchema.shape.headerHint.nullable(),
  bindings: policySchema.shape.bindings,
});

type SecretWrite = z.input<typeof secretWriteSchema>;
type SecretPolicy = z.output<typeof policySchema>;
export interface SecretTarget { url: string; header: string }
export interface ResolvedSecret { name: string; kind: string; value: string }

/** Channels, plugins, MCP servers and tools must be listed by name; `*` only covers templates. */
export function isSecretConsumerAllowed(allowed: readonly string[], consumer: string): boolean {
  if (!SECRET_CONSUMER_RE.test(consumer)) return false;
  if (allowed.includes(consumer)) return true;
  return consumer.startsWith("template:") && allowed.includes("*");
}

export type SecretVaultErrorCode = "BINDING_MISMATCH";

export class SecretVaultError extends Error {
  override name = "SecretVaultError";
  readonly code?: SecretVaultErrorCode;

  constructor(message: string, code?: SecretVaultErrorCode) {
    super(message);
    if (code) this.code = code;
  }
}

export interface SecretsVaultOptions {
  /** The `vault` subkey derived from `<DATA_DIR>/.secret_key`. */
  key?: Buffer;
  privacy?: Pick<PrivacyGuard, "add">;
  onSecretPlaintext?: (value: string) => void;
}

function policyOf(policyJson: string | null): SecretPolicy {
  if (policyJson === null) return {};
  try {
    return policySchema.parse(JSON.parse(policyJson));
  } catch {
    throw new SecretVaultError("Invalid stored secret policy.");
  }
}

function metadata({ name, kind, allowedConsumers, updatedAt, policyJson }: EncryptedSecret): SecretMetadata {
  let policy: SecretPolicy = {};
  try { policy = policyOf(policyJson); } catch { /* A damaged row can still be listed or deleted. */ }
  return { name, kind, allowedConsumers, updatedAt, ...policy };
}

function aad({ name, kind, allowedConsumers, policyJson }: Pick<EncryptedSecret, "name" | "kind" | "allowedConsumers" | "policyJson">): Buffer {
  return Buffer.from(JSON.stringify([name, kind, allowedConsumers, policyJson]));
}

export class SecretsVault {
  private readonly key: Buffer | undefined;

  constructor(private readonly repo: SecretsRepo, private readonly options: SecretsVaultOptions = {}) {
    if (options.key && options.key.length !== 32) throw new SecretVaultError("The vault key must be 32 bytes.");
    this.key = options.key;
  }

  get configured(): boolean {
    return this.key !== undefined;
  }

  private requireKey(): Buffer {
    if (!this.key) throw new SecretVaultError("The secrets vault has no key: the master key file was not loaded.");
    return this.key;
  }

  private protect(value: string): void {
    registerSecret(value);
    this.options.privacy?.add(value);
    this.options.onSecretPlaintext?.(value);
  }

  set(input: SecretWrite): SecretMetadata {
    const key = this.requireKey();
    const parsed = secretWriteSchema.safeParse(input);
    if (!parsed.success) throw new SecretVaultError("Invalid secret settings.");
    return metadata(this.repo.update(parsed.data.name, (existing) => this.seal(parsed.data, key, existing)));
  }

  private seal(changes: z.output<typeof secretWriteSchema>, key: Buffer, existing: EncryptedSecret | null): EncryptedSecret {
    const { name } = changes;
    const kind = changes.kind ?? existing?.kind;
    const previousValue = existing ? this.decrypt(existing, key) : undefined;
    const value = changes.value ?? previousValue;
    if (!kind || value === undefined) throw new SecretVaultError("A new secret requires a kind and value.");
    const previous = policyOf(existing?.policyJson ?? null);
    const policy = policySchema.parse({
      description: changes.description === null ? undefined : changes.description ?? previous.description,
      headerHint: changes.headerHint === null ? undefined : changes.headerHint ?? previous.headerHint,
      bindings: changes.bindings ?? previous.bindings,
    });
    const secret = {
      name, kind, allowedConsumers: changes.allowedConsumers ?? existing?.allowedConsumers ?? [],
      updatedAt: Date.now(), policyJson: JSON.stringify(policy),
    };
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(secret));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    this.protect(value);
    return {
      ...secret,
      iv: iv.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
    };
  }

  private decrypt(secret: EncryptedSecret, key: Buffer): string {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(secret.iv, "base64"), { authTagLength: 16 });
      decipher.setAAD(aad(secret));
      decipher.setAuthTag(Buffer.from(secret.authTag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(secret.ciphertext, "base64")), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretVaultError("Could not decrypt secret. Check the vault key and stored data.");
    }
  }

  resolveForChannel(name: string, instanceId: string, target?: SecretTarget): ResolvedSecret {
    return this.resolve(name, channelConsumer(instanceId), target);
  }

  resolveForPlaybook(name: string, playbookId: string, target?: SecretTarget): ResolvedSecret {
    return this.resolve(name, templateConsumer(playbookId), target);
  }

  resolveForPlugin(name: string, pluginId: string, target?: SecretTarget): ResolvedSecret {
    return this.resolve(name, pluginConsumer(pluginId), target);
  }

  resolveForTool(name: string, toolName: string, target?: SecretTarget): ResolvedSecret {
    return this.resolve(name, toolConsumer(toolName), target);
  }

  resolveForMcp(name: string, serverId: string, target?: SecretTarget): ResolvedSecret {
    return this.resolve(name, mcpConsumer(serverId), target);
  }

  private resolve(name: string, consumer: string, target?: SecretTarget): ResolvedSecret {
    const key = this.requireKey();
    const secret = this.repo.get(name);
    if (!secret) throw new SecretVaultError("Secret not found.");
    if (!isSecretConsumerAllowed(secret.allowedConsumers, consumer)) {
      throw new SecretVaultError("Secret is not allowed for this consumer.");
    }
    const { bindings } = policyOf(secret.policyJson);
    const origin = target && URL.parse(target.url)?.origin;
    if (bindings?.length && !bindings.some((binding) =>
      binding.consumer === consumer &&
      target && binding.origin === origin &&
      (!binding.header || binding.header.toLowerCase() === target.header.toLowerCase()),
    )) {
      throw new SecretVaultError("Secret is not bound to this consumer and destination.", "BINDING_MISMATCH");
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
      if (secrets.length) log.warn("The secrets vault has no key; stored secrets are not preloaded for redaction.");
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
