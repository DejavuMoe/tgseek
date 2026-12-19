/** Same-origin JSON client: session cookie + CSRF header, 401 drops back to the login screen. */
import { i18n, t, type Key } from "./i18n.svelte";
import type {
  KbAnswerMode, KbBinding, KbChatView, KbChunk, KbCoverage, KbDocument, KbDocumentsResponse, KbEmbeddingStatus, KbImportResult, KbOverview, KbSearchHit,
  KnowledgeNote, LearningChatView, LearningEvent, LearningEventsResponse, LearningKind, LearningOverview, LearningStatus, Lesson, LessonKind,
  KbSourcesResponse, KbSourceStats, KbSourceView, LessonsResponse, PluginDevStatus, PluginRuntimeView,
} from "./types";
import { RequestCache } from "./request-cache";
import { connection } from "./ui.svelte";

/**
 * Error codes the service sends with its message. The service words its message in the language the console
 * sends with every request (`X-Tgseek-Locale`), so the console shows that message as it is; these entries stand
 * in when the service sent none, and input errors always name the field.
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
  LEARNING_WRONG_STATUS: "err.learningResolved",
  LEARNING_NOT_FOUND: "err.learningNotFound",
  LEARNING_UNSUPPORTED: "err.learningUnsupported",
  LEARNING_FAILED: "err.learningFailed",
  LESSON_REACH_INVALID: "err.lessonReach",
  LESSON_NOT_FOUND: "err.lessonNotFound",
};

/**
 * Codes whose service message differs by where the error came from (the importer, the converter, the model, the
 * marketplace): the console always shows its own wording for them.
 */
const ALWAYS_LOCAL = /^(?:KB_|PDF_)|^ITEM_RETIRED$/;
/** Of those, the codes whose service message carries a useful reason (what the fetch or the model said): it follows the wording. */
const WITH_DETAIL = new Set(["KB_FETCH_FAILED", "PDF_FAILED"]);

/**
 * The part of a service message after its first colon: "The address could not be fetched: timeout" gives "timeout",
 * and so does a Chinese message with a full-width colon ("请求失败：timeout").
 */
function detailOf(text: string): string {
  const colon = /: |：/.exec(text);
  return (colon ? text.slice(colon.index + colon[0].length) : text).trim().replace(/\.$/, "");
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly data: Record<string, unknown> = {}) {
    super(message);
  }
}

let csrf = "";
let onUnauthorized: () => void = () => {};

/**
 * The page-level GET answers of this session and the requests on the way (SM-02): an answer fetched before a
 * change, or in the previous session, is neither kept nor handed to a later caller.
 */
const cache = new RequestCache();
/** Aborts every request of the session when it ends (signed out, expired, or a new sign-in). */
let session = new AbortController();

function newSession(): void {
  session.abort(new DOMException("The session ended.", "AbortError"));
  session = new AbortController();
  cache.newEpoch();
}

/** A new session (or none): requests still on the way are cancelled and nothing fetched before is kept. */
export function setCsrf(token: string): void {
  csrf = token;
  newSession();
}
/** The session ended (SM-01 effects `abortRequests`, `clearCsrf`, `clearCache`). */
export function endSession(): void {
  csrf = "";
  newSession();
}
/** The signal every request of the current session carries. */
export function sessionSignal(): AbortSignal {
  return session.signal;
}
/** The session counter of the cache: an answer tagged with an older one belongs to a previous session. */
export function sessionEpoch(): number {
  return cache.epoch;
}
export function handleUnauthorized(fn: () => void): void { onUnauthorized = fn; }

/** The caller's signal and the session's together: either one cancels the request. */
function withSession(signal?: AbortSignal): AbortSignal {
  const own = session.signal;
  if (!signal) return own;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([own, signal]);
  const both = new AbortController();
  const stop = (from: AbortSignal) => () => both.abort(from.reason);
  if (own.aborted || signal.aborted) both.abort((own.aborted ? own : signal).reason);
  else {
    own.addEventListener("abort", stop(own), { once: true });
    signal.addEventListener("abort", stop(signal), { once: true });
  }
  return both.signal;
}

// ---- Stale-while-revalidate -------------------------------------------------------

/**
 * Answers of the page-level GET requests, kept for this session in memory only: a page shows the last answer at
 * once and its own refresh replaces it a moment later; pointing at a navigation link fetches them ahead.
 */
const CACHED = new Set(["overview", "providers", "channels", "jobs", "onboarding", "secrets", "presets", "settings"]);

/** The last answer to `path` (a copy the caller may change) and when it came; undefined when there is none. */
export function peek<T>(path: string): { data: T; at: number } | undefined {
  return cache.peek<T>(path);
}

/** Fetches `paths` ahead of a page that needs them, unless a recent answer is cached or one is on the way. */
export function prefetch(paths: readonly string[], maxAge = 15_000): void {
  if (!csrf) return;
  for (const path of paths) {
    if (cache.fresh(path, maxAge)) continue;
    api(path).catch(() => {});
  }
}

const isAbort = (err: unknown): boolean => err instanceof DOMException && err.name === "AbortError";

/** The reason `signal` carries, as the `AbortError` a cancelled `fetch` throws. */
function abortError(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason;
  return isAbort(reason) ? reason : new DOMException("The request was cancelled.", "AbortError");
}

async function send<T>(path: string, init: RequestInit, headers: Record<string, string>): Promise<T> {
  // The session this request belongs to: an answer that comes after it ended speaks for nobody.
  const epoch = cache.epoch;
  const signal = withSession(init.signal ?? undefined);
  let response: Response;
  try {
    // The service words its errors in the console's language. A DELETE also goes out while the page closes
    // (a removal whose Undo window had not ended yet).
    response = await fetch("/api/" + path, {
      ...init, signal,
      headers: { ...headers, "x-tgseek-locale": i18n.lang }, credentials: "same-origin", keepalive: init.method === "DELETE",
    });
  } catch (err) {
    // A request the caller cancelled (or that the end of the session cancelled) is not a connection problem.
    if (isAbort(err) || signal.aborted) throw signal.aborted ? abortError(signal) : err;
    connection.online = false;
    throw new ApiError(0, t("common.connectFailed"));
  }
  connection.online = true;
  let data: Record<string, unknown>;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch (err) {
    // A body cut off by a cancel is a cancel, never an empty success; any other unreadable body reads as `{}`.
    if (isAbort(err) || signal.aborted) throw signal.aborted ? abortError(signal) : err;
    data = {};
  }
  // Cancelled while the body was read (an engine may still hand it over): the caller asked not to hear it.
  if (signal.aborted) throw abortError(signal);
  if (!response.ok) {
    // An expired session also ends the sign-in screens that call auth/* routes (password change, setup). A 401
    // of a request of an earlier session (or one cancelled meanwhile) does not end the session that holds now.
    const current = epoch === cache.epoch && !signal.aborted;
    if (current && response.status === 401 && (data.code === "UNAUTHENTICATED" || !path.startsWith("auth/"))) onUnauthorized();
    const code = typeof data.code === "string" ? data.code : "";
    const known = code ? CODE_TEXT[code] : undefined;
    const field = typeof data.field === "string" && data.field ? data.field : "";
    const serverText = typeof data.error === "string" ? data.error : "";
    const detail = WITH_DETAIL.has(code) && serverText ? detailOf(serverText) : "";
    const message = known === "err.invalidInput" ? (field ? t("err.invalidField", { field }) : t(known))
      : known && (!serverText || ALWAYS_LOCAL.test(code)) ? t(known) + (detail ? " " + t("err.detail", { detail }) : "")
      : serverText || t("common.requestFailed", { status: response.status });
    throw new ApiError(response.status, message, data);
  }
  return data as T;
}

/** Something changes: answers fetched before it (or still on the way while it runs) would show the state before it. */
async function mutation<T>(request: () => Promise<T>): Promise<T> {
  cache.mutated();
  try {
    return await request();
  } finally {
    cache.mutated();
  }
}

export async function api<T = unknown>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && csrf) headers["x-csrf-token"] = csrf;
  const request = () => send<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body), ...(signal ? { signal } : {}) }, headers);
  if (method !== "GET") return mutation(request);
  if (!CACHED.has(path)) return request();
  // A caller with its own signal may cancel its request: it neither joins nor is joined.
  if (signal) {
    const ticket = cache.begin();
    const data = await request();
    cache.commit(path, ticket, data);
    return data;
  }
  // One request per path at a time (a double click, a prefetch racing the page's own load), within one session
  // and between two changes only.
  return cache.share(path, request);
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
    api<{ embeddingModel: string | null; embeddingStatus?: KbEmbeddingStatus; hits: KbSearchHit[] }>("kb/search", "POST", input),
  bindings: (path?: string) => api<{ bindings: KbBinding[] }>("kb/bindings" + (path === undefined ? "" : "?" + query({ path }))),
  bind: (path: string, scope: string) => api<{ created: boolean; bindings: KbBinding[] }>("kb/bindings", "POST", { path, scope }),
  unbind: (path: string, scope: string) => api("kb/bindings?" + query({ path, scope }), "DELETE"),
  chat: (scope: string) => api<KbChatView>("kb/chat?scope=" + enc(scope)),
  setAnswerMode: (scope: string, kbAnswerMode: KbAnswerMode) => api<KbChatView>("kb/chat?scope=" + enc(scope), "PUT", { kbAnswerMode }),
};

/** Learning (v0.6.2): the ledger, the lessons and one conversation's own switch. */
export const learningApi = {
  overview: () => api<LearningOverview>("learning/overview"),
  events: (q: { status?: LearningStatus; kind?: LearningKind; scope?: string; limit?: number; before?: number }, signal?: AbortSignal) =>
    api<LearningEventsResponse>("learning/events?" + query(q), "GET", undefined, signal),
  resolve: (id: number, step: "approve" | "reject" | "undo") => api<{ event: LearningEvent }>("learning/events/" + id + "/" + step, "POST"),
  lessons: (q: { scope?: string; kind?: LessonKind; retired?: boolean; limit?: number; before?: number }, signal?: AbortSignal) =>
    api<LessonsResponse>("learning/lessons?" + query({ ...q, retired: q.retired ? 1 : undefined }), "GET", undefined, signal),
  addLesson: (input: { scopeKey: string; kind: LessonKind; subject?: string; text: string }) => api<{ lesson: Lesson }>("learning/lessons", "POST", input),
  editLesson: (id: number, text: string) => api<{ lesson: Lesson }>("learning/lessons/" + id, "PUT", { text }),
  retireLesson: (id: number) => api<{ retired: boolean }>("learning/lessons/" + id, "DELETE"),
  restoreLesson: (id: number) => api<{ lesson: Lesson }>("learning/lessons/" + id + "/restore", "POST"),
  chat: (scope: string) => api<LearningChatView>("learning/chat?scope=" + enc(scope)),
  setChat: (scope: string, learningEnabled: boolean) => api<LearningChatView>("learning/chat?scope=" + enc(scope), "PUT", { learningEnabled }),
};

/** Plugin SDK 2.2 (v0.6.4): where a plugin runs, its model budget, and development mode. */
export const pluginRuntimeApi = {
  runtime: (id: string) => api<{ runtime: PluginRuntimeView }>("plugins/" + enc(id) + "/runtime"),
  /** `enabled: null` returns the conversation to the plugin's default. */
  setScope: (id: string, scopeKey: string, enabled: boolean | null) =>
    api<{ runtime: PluginRuntimeView }>("plugins/" + enc(id) + "/scopes", "PUT", { scopeKey, enabled }),
  /** `tokens: null` goes back to the default limit; 0 allows no model calls. */
  setBudget: (id: string, tokens: number | null) => api<{ runtime: PluginRuntimeView }>("plugins/" + enc(id) + "/llm-budget", "PUT", { tokens }),
  dev: () => api<PluginDevStatus>("plugin-dev"),
  /** The token is in this answer only. */
  createToken: () => api<PluginDevStatus & { token: string }>("plugin-dev/token", "POST"),
  revokeToken: () => api<PluginDevStatus>("plugin-dev/token", "DELETE"),
};

/** Knowledge-base sources a plugin's importer fills on a schedule (v0.6.4). */
export interface KbSourceInput {
  pluginId: string; importerId: string; name: string; scopeKey: string; folder: string;
  config: Record<string, unknown>; intervalMinutes?: number; enabled?: boolean;
}
export const kbSourcesApi = {
  list: () => api<KbSourcesResponse>("kb-sources"),
  create: (input: KbSourceInput) => api<{ source: KbSourceView }>("kb-sources", "POST", input),
  update: (id: number, patch: { name?: string; config?: Record<string, unknown>; intervalMinutes?: number; enabled?: boolean }) =>
    api<{ source: KbSourceView }>("kb-sources/" + id, "PATCH", patch),
  /** `documents`: the documents it delivered leave the knowledge base too. */
  remove: (id: number, documents: boolean) => api<{ removed: true; documents: number }>("kb-sources/" + id + (documents ? "?documents=1" : ""), "DELETE"),
  run: (id: number) => api<{ stats: KbSourceStats; source: KbSourceView | null }>("kb-sources/" + id + "/run", "POST"),
};

/**
 * The service has no learning (503: not wired up; 404 without a code: an older build without the routes). The console
 * hides what depends on it. A 404 with a code (a conversation or a lesson that is gone) is an ordinary error.
 */
export function learningUnavailable(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 503 || (err.status === 404 && !err.data.code));
}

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
  return mutation(() => send<T>(path, { method: "POST", body: form }, { accept: "application/json", ...(csrf ? { "x-csrf-token": csrf } : {}) }));
}

/** Sends one file as the raw request body (`POST`), typed by `contentType`. */
export async function uploadRaw<T = unknown>(path: string, body: Blob, contentType: string): Promise<T> {
  return mutation(() => send<T>(path, { method: "POST", body }, { accept: "application/json", "content-type": contentType, ...(csrf ? { "x-csrf-token": csrf } : {}) }));
}
