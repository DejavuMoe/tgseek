/** Same-origin JSON client: session cookie + CSRF header, 401 drops back to the login screen. */
import { i18n, t, type Key } from "./i18n.svelte";
import type {
  KbAnswerMode, KbBinding, KbChatView, KbChunk, KbCoverage, KbDocument, KbDocumentsResponse, KbImportResult, KbOverview, KbSearchHit,
  KnowledgeNote,
} from "./types";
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
  ITEM_RETIRED: "err.itemRetired",
  MEMORY_DUPLICATE: "err.memoryDuplicate",
  MEMORY_FULL: "err.memoryFull",
  MEMORY_NOT_FOUND: "err.memoryNotFound",
  EPISODE_NOT_FOUND: "err.episodeNotFound",
  CHAT_NOT_FOUND: "err.chatNotFound",
  KB_EMPTY: "err.kbEmpty",
  KB_TOO_LARGE: "err.kbTooLarge",
  KB_UNSUPPORTED: "err.kbUnsupported",
  KB_MALFORMED: "err.kbMalformed",
  KB_SECRET: "err.kbSecret",
  KB_PATH: "err.kbPath",
  KB_SCOPE: "err.kbScope",
  KB_SIZE: "err.kbSize",
  KB_LIMIT: "err.kbLimit",
  KB_NOT_FOUND: "err.kbNotFound",
  KB_CHUNK_LIMIT: "err.kbChunkLimit",
  KB_FETCH_FAILED: "err.kbFetchFailed",
  KB_NOT_INDEXED: "err.kbNotIndexed",
  KB_BINDING_NOT_FOUND: "err.kbBindingNotFound",
  PDF_NO_MODEL: "err.pdfNoModel",
  PDF_TOO_LARGE: "err.pdfTooLarge",
  PDF_NOT_PDF: "err.pdfNotPdf",
  PDF_TRUNCATED: "err.pdfTruncated",
  PDF_EMPTY: "err.pdfEmpty",
  PDF_FAILED: "err.pdfFailed",
};

/**
 * Codes whose service message is written in English (or differs by where the error came from): the console
 * always shows its own wording for them, in either language.
 */
const ALWAYS_LOCAL = /^(?:KB_|PDF_)|^ITEM_RETIRED$/;
/** Codes whose service message carries a useful reason (what the fetch or the model said): it follows the wording. */
const WITH_DETAIL = new Set(["KB_FETCH_FAILED", "PDF_FAILED"]);

/** The part of a service message after its first colon: "The address could not be fetched: timeout" gives "timeout". */
function detailOf(text: string): string {
  const at = text.indexOf(": ");
  return (at >= 0 ? text.slice(at + 2) : text).trim().replace(/\.$/, "");
}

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
    const code = typeof data.code === "string" ? data.code : "";
    const known = code ? CODE_TEXT[code] : undefined;
    const field = typeof data.field === "string" && data.field ? data.field : "";
    const serverText = typeof data.error === "string" ? data.error : "";
    const detail = WITH_DETAIL.has(code) && serverText ? detailOf(serverText) : "";
    const message = known === "err.invalidInput" ? (field ? t("err.invalidField", { field }) : t(known))
      : known && (i18n.lang === "en" || !serverText || ALWAYS_LOCAL.test(code)) ? t(known) + (detail ? " " + t("err.detail", { detail }) : "")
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

const query = (params: Record<string, string | number | undefined>) =>
  new URLSearchParams(Object.entries(params).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]]))).toString();

export const kbApi = {
  list: (scope: string) => api<{ notes: KnowledgeNote[] }>("kb?scope=" + enc(scope)),
  read: (scope: string, path: string) => api<{ content: string }>(noteUrl(scope, path)),
  write: (scope: string, path: string, content: string) => api<{ content: string }>("kb/file", "PUT", { scope, path, content }),
  remove: (scope: string, path: string) => api(noteUrl(scope, path), "DELETE"),
  overview: () => api<KbOverview>("kb/overview"),
  documents: (scope: string) => api<KbDocumentsResponse>("kb/documents?scope=" + enc(scope)),
  chunks: (scope: string, path: string, offset = 0) =>
    api<{ document: KbDocument; chunks: KbChunk[]; nextOffset: number | null }>("kb/chunks?" + query({ scope, path, offset })),
  reindex: (scope: string) => api<{ indexed: number; removed: number; failed: number; coverage: KbCoverage }>("kb/reindex", "POST", { scope }),
  /** The raw file is the request body; it may take a minute (a PDF is transcribed by a model). */
  importFile: (scope: string, file: File, path?: string) =>
    uploadRaw<KbImportResult>("kb/import?" + query({ scope, filename: file.name, path }), file, file.type || "application/octet-stream"),
  importUrl: (scope: string, url: string, path?: string) => api<KbImportResult>("kb/import-url", "POST", { scope, url, ...(path ? { path } : {}) }),
  search: (input: { scope: string; query: string; limit?: number; threshold?: number; asOwner?: boolean; related?: boolean }) =>
    api<{ embeddingModel: string | null; hits: KbSearchHit[] }>("kb/search", "POST", input),
  bindings: (path?: string) => api<{ bindings: KbBinding[] }>("kb/bindings" + (path === undefined ? "" : "?" + query({ path }))),
  bind: (path: string, scope: string) => api<{ created: boolean; bindings: KbBinding[] }>("kb/bindings", "POST", { path, scope }),
  unbind: (path: string, scope: string) => api("kb/bindings?" + query({ path, scope }), "DELETE"),
  chat: (scope: string) => api<KbChatView>("kb/chat?scope=" + enc(scope)),
  setAnswerMode: (scope: string, kbAnswerMode: KbAnswerMode) => api<KbChatView>("kb/chat?scope=" + enc(scope), "PUT", { kbAnswerMode }),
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

/** Sends one file as the raw request body (`POST`), typed by `contentType`. */
export async function uploadRaw<T = unknown>(path: string, body: Blob, contentType: string): Promise<T> {
  return send<T>(path, { method: "POST", body }, { accept: "application/json", "content-type": contentType, ...(csrf ? { "x-csrf-token": csrf } : {}) });
}
