/** Same-origin JSON client: session cookie + CSRF header, 401 drops back to the login screen. */
import { i18n, t, type Key } from "./i18n.svelte";
import type { KnowledgeNote } from "./types";
import { connection } from "./ui.svelte";

/**
 * Error codes the service sends with its message. The service words its messages in Chinese, so the
 * English console shows its own wording for these codes; input errors always name the field.
 * Codes without an entry keep the service's message.
 */
const CODE_TEXT: Partial<Record<string, Key>> = {
  INVALID_INPUT: "err.invalidInput",
  INVALID_CREDENTIALS: "err.invalidCredentials",
  TOTP_REQUIRED: "err.totpRequired",
  INVALID_TOTP: "err.invalidTotp",
  TOO_MANY_ATTEMPTS: "err.tooManyAttempts",
  WEAK_PASSWORD: "err.weakPassword",
  INVALID_USERNAME: "err.invalidUsername",
  TOTP_NOT_INITIALISED: "err.totpNotInitialised",
  TOTP_ALREADY_ENABLED: "err.totpAlreadyEnabled",
  TOTP_NOT_ENABLED: "err.totpNotEnabled",
  SETUP_ALREADY_COMPLETED: "err.setupDone",
  UNAUTHENTICATED: "err.unauthenticated",
  INVALID_CSRF: "err.invalidCsrf",
  INTERNAL: "err.internal",
};

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly data: Record<string, unknown> = {}) {
    super(message);
  }
}

let csrf = "";
let onUnauthorized: () => void = () => {};

export function setCsrf(token: string): void { csrf = token; }
export function handleUnauthorized(fn: () => void): void { onUnauthorized = fn; }

async function send<T>(path: string, init: RequestInit, headers: Record<string, string>): Promise<T> {
  let response: Response;
  try {
    response = await fetch("/api/" + path, { ...init, headers, credentials: "same-origin" });
  } catch (err) {
    // A request the caller cancelled is not a connection problem.
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    connection.online = false;
    throw new ApiError(0, t("common.connectFailed"));
  }
  connection.online = true;
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    // An expired session also ends the sign-in screens that call auth/* routes (password change, setup).
    if (response.status === 401 && (data.code === "UNAUTHENTICATED" || !path.startsWith("auth/"))) onUnauthorized();
    const known = typeof data.code === "string" ? CODE_TEXT[data.code] : undefined;
    const field = typeof data.field === "string" && data.field ? data.field : "";
    const serverText = typeof data.error === "string" ? data.error : "";
    const message = known === "err.invalidInput" ? (field ? t("err.invalidField", { field }) : t(known))
      : known && (i18n.lang === "en" || !serverText) ? t(known)
      : serverText || t("common.requestFailed", { status: response.status });
    throw new ApiError(response.status, message, data);
  }
  return data as T;
}

export async function api<T = unknown>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && csrf) headers["x-csrf-token"] = csrf;
  return send<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body), ...(signal ? { signal } : {}) }, headers);
}

export const enc = encodeURIComponent;

function noteUrl(scope: string, path: string): string {
  return "kb/file?" + new URLSearchParams({ scope, path });
}

export const kbApi = {
  list: (scope: string) => api<{ notes: KnowledgeNote[] }>("kb?scope=" + enc(scope)),
  read: (scope: string, path: string) => api<{ content: string }>(noteUrl(scope, path)),
  write: (scope: string, path: string, content: string) => api<{ content: string }>("kb/file", "PUT", { scope, path, content }),
  remove: (scope: string, path: string) => api(noteUrl(scope, path), "DELETE"),
};

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `templates` is the alternate response field for the playbook list. */
export async function loadTemplates<T>(): Promise<T[]> {
  const data = await api<{ templates?: T[]; playbooks?: T[] }>("playbooks");
  return data.templates ?? data.playbooks ?? [];
}

/** Sends `multipart/form-data` (a plugin upload); the browser sets the boundary itself. */
export async function upload<T = unknown>(path: string, form: FormData): Promise<T> {
  return send<T>(path, { method: "POST", body: form }, { accept: "application/json", ...(csrf ? { "x-csrf-token": csrf } : {}) });
}
