/**
 * SM-16: which vault secret a settings field names. A field names nothing, an existing secret, or a secret being
 * written in the form (`draft`), which remembers what was bound before it, so "back to the list" returns to that
 * name and never leaves the typed name of a secret that does not exist. Saving (`commit`) creates the drafted
 * secret, or releases it when that name exists already, and always ends on `existing`: a retry never creates it
 * twice. The API calls are parameters, so this is tested without `fetch`.
 */
import type { SecretDraft } from "./secrets";
import type { Secret } from "./types";

export type SecretBinding =
  | { mode: "none" }
  | { mode: "existing"; name: string }
  | { mode: "draft"; draft: SecretDraft; previous: string };

export const unbound: { mode: "none" } = { mode: "none" };

/** The binding a stored name stands for. */
export function pick(name: string): SecretBinding {
  return name ? { mode: "existing", name } : unbound;
}

/** The bound name before the draft opened, or "". */
export function previousOf(binding: SecretBinding): string {
  return binding.mode === "draft" ? binding.previous : binding.mode === "existing" ? binding.name : "";
}

/** Opens the "new secret" form; what was bound stays remembered. */
export function startDraft(binding: SecretBinding, draft: SecretDraft): SecretBinding {
  return { mode: "draft", draft, previous: previousOf(binding) };
}

/** Back to the list: the name bound before the draft, never the typed one. */
export function back(binding: SecretBinding): SecretBinding {
  return binding.mode === "draft" ? pick(binding.previous) : binding;
}

/** What the form saves as the field's value; `null` names no secret. */
export function boundName(binding: SecretBinding): string | null {
  if (binding.mode === "none") return null;
  if (binding.mode === "existing") return binding.name;
  return binding.draft.name || null;
}

/** The two legacy bound values (`name`, `draft`) of `SecretBinder` as one binding. */
export function fromFields(name: string, draft: SecretDraft | null, previous = ""): SecretBinding {
  return draft ? { mode: "draft", draft, previous } : pick(name);
}

export interface SecretWriter {
  create(draft: SecretDraft, consumer: string): Promise<void>;
  release(secret: Secret, consumer: string): Promise<void>;
}

export interface CommitResult {
  binding: Exclude<SecretBinding, { mode: "draft" }>;
  created: boolean;
  released: boolean;
}

/**
 * Writes what the binding needs before the form is saved: a draft is created (or, when a secret of that name
 * exists, released to `consumer`), an existing secret is released when it is not yet. Ends on `existing`.
 */
export async function commit(binding: SecretBinding, secrets: readonly Secret[], consumer: string, writer: SecretWriter): Promise<CommitResult> {
  if (binding.mode === "none") return { binding, created: false, released: false };
  const name = binding.mode === "draft" ? binding.draft.name : binding.name;
  const found = secrets.find((secret) => secret.name === name);
  if (binding.mode === "draft" && !found) {
    await writer.create(binding.draft, consumer);
    return { binding: { mode: "existing", name }, created: true, released: false };
  }
  if (found && !found.allowedConsumers.includes(consumer)) {
    await writer.release(found, consumer);
    return { binding: { mode: "existing", name }, created: false, released: true };
  }
  return { binding: { mode: "existing", name }, created: false, released: false };
}

/**
 * The name each field had bound before its "new secret" form opened, kept apart from the field (`SecretBinder`)
 * so a field drawn again while the form is open (the parent re-renders it, a mode toggle) still goes back to that
 * name. Keyed by the field (consumer and label).
 */
export class PreviousNames {
  #names = new Map<string, string>();

  /** The form of field `key` opens over `binding`: what it bound is remembered and returned. */
  enter(key: string, binding: SecretBinding): string {
    const previous = previousOf(binding);
    this.#names.set(key, previous);
    return previous;
  }

  /**
   * The name "back to the list" restores for field `key`: the `previous` its parent passes, else the one
   * remembered when the form opened, else (a form the parent opened itself) the name the field held unless that
   * is the typed one. Nothing while no form is open.
   */
  recall(key: string, explicit: string, name: string, draft: SecretDraft | null): string {
    if (!draft) return "";
    if (explicit) return explicit;
    const kept = this.#names.get(key);
    if (kept !== undefined) return kept;
    return name !== draft.name ? name : "";
  }

  /** A form the field did not open through `enter` (the parent opened it): remember what it held before. */
  adopt(key: string, name: string, draft: SecretDraft): void {
    if (!this.#names.has(key)) this.#names.set(key, name !== draft.name ? name : "");
  }

  /** The form closed (back to the list, a secret picked, saved). */
  forget(key: string): void {
    this.#names.delete(key);
  }
}
