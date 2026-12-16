/** Helpers for write-only vault secrets that other screens create or release on the fly. */
import { api } from "./api";
import type { Secret, SecretConsumer } from "./types";

export const SECRET_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
export const SECRET_KIND_IDS = ["api_key", "bearer_token", "header_token", "github_pat", "basic_auth", "webhook_secret", "custom"] as const;

/** True when a consumer declares its secret kinds and `kind` is not one of them: the vault will not release it there. */
export function kindRefused(consumer: Pick<SecretConsumer, "kinds"> | undefined, kind: string): boolean {
  const kinds = consumer?.kinds;
  return Array.isArray(kinds) && !kinds.includes("*") && !kinds.includes(kind);
}

/** A secret the operator typed in a form; it is written when the form is saved. */
export interface SecretDraft { name: string; kind: string; value: string }

export function draftValid(draft: SecretDraft | null): boolean {
  return draft !== null && SECRET_NAME_RE.test(draft.name) && draft.kind.trim() !== "" && draft.value !== "";
}

/** Creates the drafted secret, readable only by `consumer`. */
export async function createSecret(draft: SecretDraft, consumer: string): Promise<void> {
  await api("secrets", "POST", { name: draft.name, kind: draft.kind.trim(), value: draft.value, allowedConsumers: [consumer], description: null, headerHint: null });
}

/** Adds `consumer` to an existing secret's list; the value is never touched. */
export async function releaseSecret(secret: Secret, consumer: string): Promise<void> {
  if (secret.allowedConsumers.includes(consumer)) return;
  await api("secrets", "POST", {
    name: secret.name, allowedConsumers: [...secret.allowedConsumers, consumer],
    description: secret.description ?? null, headerHint: secret.headerHint ?? null,
  });
}
