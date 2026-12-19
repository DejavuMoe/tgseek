import { redact } from "../../logger";
import { USER_AGENT } from "../../config";
import type { Provider } from "../../db/repo/providers";
import { LlmError, type AdapterRequest, type LlmErrorHint, type LlmUsage, TRAINING_REJECTED_RE } from "../types";
import { retryAfterHeadersMs, retryAfterTextMs } from "../retry-hint";
import { sseEvents, type SseEvent } from "./sse";

const RETRYABLE_STATUS = new Set([408, 409, 502, 503, 504, 529]);
const MAX_ERROR_BODY = 600;

/** OpenCode Go expects `ses_`-prefixed session ids (https://opencode.ai/docs/console/harnesses/). */
export function sessionHeaderValue(sessionKey: string): string {
  if (sessionKey.startsWith("ses_")) return sessionKey;
  return `ses_${sessionKey.replace(/[^A-Za-z0-9]/g, "")}`;
}

/**
 * Headers shared by every protocol: JSON content type, an honest client
 * User-Agent, and the sticky session header. `extra_headers_json` on the
 * provider row overrides any of them at runtime.
 */
export function baseHeaders(
  provider: Provider,
  sessionKey: string | null,
  auth: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": USER_AGENT,
    ...auth,
  };
  if (sessionKey && (provider.id === "opencode-go" || /\/inference\/go(\/|$)/.test(provider.baseUrl))) {
    headers["x-opencode-session"] = sessionHeaderValue(sessionKey);
  }
  for (const [k, v] of Object.entries(provider.extraHeaders)) headers[k.toLowerCase()] = v;
  return headers;
}

/** Proxy of one provider's requests, or nothing for a direct connection; throws to refuse the request. */
export type LlmEgressResolver = (providerId: string | undefined) => { proxy?: Exclude<Bun.FetchProxyOption, false> };

let llmEgress: LlmEgressResolver = () => ({});

/** Wires the `ProxyRouter` into provider requests (`llm` domain plus per-provider overrides). */
export function setLlmEgress(resolver: LlmEgressResolver | null): void {
  llmEgress = resolver ?? (() => ({}));
}

export function llmFetchOptions(providerId: string | undefined): ReturnType<LlmEgressResolver> {
  return llmEgress(providerId);
}

/** An endpoint an operator may have pasted as the end of a base address. */
const ENDPOINT_TAIL = /\/(?:chat\/completions|responses|audio\/speech|audio\/transcriptions|embeddings|images\/(?:generations|edits)|messages|models|decisions|interactions|videos|rerank)$/i;

/**
 * The address of one endpoint under a provider's base address. An operator often pastes the whole address of an
 * endpoint (`…/v1/chat/completions`, `…/v1/audio/speech`): that tail is not part of the base and is left out, as is
 * a version segment the path would repeat (`…/v1` + `v1/messages`).
 */
export function joinUrl(base: string, path: string): string {
  const tail = path.replace(/^\/+/, "");
  let root = base.replace(/\/+$/, "");
  // Only the path is looked at: a host named `models` or `v1` is a host.
  const pathAt = root.indexOf("/", root.indexOf("://") + 3);
  if (!root.includes("?") && root.includes("://") && pathAt > 0) {
    const origin = root.slice(0, pathAt);
    let path = root.slice(pathAt).replace(ENDPOINT_TAIL, "");
    const first = tail.split("/")[0]!;
    if (tail.includes("/") && /^v\d+[a-z]*$/i.test(first) && path.toLowerCase().endsWith("/" + first.toLowerCase())) path = path.slice(0, -first.length - 1);
    root = origin + path;
  }
  return `${root}/${tail}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/**
 * Sends the request and returns the response once its status says it worked.
 * Retries once on transient upstream failures (5xx gateway errors, overload,
 * network errors) while the caller's deadline allows it; nothing of the body
 * has been read by then, so a retry never repeats part of an answer.
 */
async function send(
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  providerId?: string,
): Promise<Response> {
  let egress: { proxy?: Exclude<Bun.FetchProxyOption, false> };
  try {
    egress = llmFetchOptions(providerId);
  } catch (err) {
    // Fail closed: a provider routed through an unusable proxy is never called directly.
    throw new LlmError(`egress refused: ${(err as Error).message}`);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(800, signal);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(body) : undefined,
        signal,
        ...(egress.proxy ? { proxy: egress.proxy } : {}),
      });
    } catch (err) {
      if (signal.aborted) throw new LlmError(`request aborted: ${String(signal.reason ?? "timeout")}`);
      lastError = new LlmError(`network error: ${(err as Error).message}`);
      continue;
    }
    if (res.ok) return res;
    let text: string;
    try {
      text = await res.text();
    } catch (cause) {
      if (signal.aborted) throw new LlmError(`request aborted: ${String(signal.reason ?? "timeout")}`);
      lastError = new LlmError(`network error: ${(cause as Error).message}`);
      continue;
    }
    const message = extractErrorMessage(text);
    const err = new LlmError(
      `upstream HTTP ${res.status}: ${redact(message)}`,
      res.status,
      redact(text).slice(0, MAX_ERROR_BODY),
      errorHint(message, res.headers),
    );
    // A provider that names a wait is not asked again a moment later: the next attempt would only hide the wait.
    if (!RETRYABLE_STATUS.has(res.status) || err.retryAfterMs !== undefined) throw err;
    lastError = err;
  }
  throw lastError instanceof Error ? lastError : new LlmError(String(lastError));
}

async function readText(res: Response, signal: AbortSignal): Promise<string> {
  try {
    return await res.text();
  } catch (err) {
    if (signal.aborted) throw new LlmError(`request aborted: ${String(signal.reason ?? "timeout")}`);
    throw new LlmError(`network error: ${(err as Error).message}`);
  }
}

export type MeteredRequest = AdapterRequest & { onUsage?: (usage: LlmUsage) => void };

function isRecord(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function responseItems<T>(items: T[] | null | undefined): T[] {
  if (items == null) return [];
  if (!Array.isArray(items) || !items.every(isRecord)) throw new LlmError("malformed provider response items");
  return items;
}

function parseJsonBody(text: string, status: number): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new LlmError(`upstream returned non-JSON body (HTTP ${status})`, status, redact(text).slice(0, MAX_ERROR_BODY));
  }
}

/** Sends a request and returns the parsed JSON body. */
export async function requestJson(
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  providerId?: string,
): Promise<unknown> {
  const res = await send(method, url, headers, body, signal, providerId);
  const value = parseJsonBody(await readText(res, signal), res.status);
  if (method === "POST" && !isRecord(value)) throw new LlmError("malformed provider response");
  return value;
}

/** What a streaming request came back with: events, or one JSON body from a provider that ignored `stream`. */
export type StreamResponse = { events: AsyncGenerator<SseEvent> } | { json: unknown };

/**
 * POSTs a request that asks for a stream. `onActivity` is called for every
 * chunk received. A broken connection or an aborted read ends the event
 * iteration with an `LlmError`.
 */
export async function requestStream(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  providerId?: string,
  onActivity?: () => void,
): Promise<StreamResponse> {
  const res = await send("POST", url, { ...headers, accept: "text/event-stream" }, body, signal, providerId);
  onActivity?.();
  const type = res.headers.get("content-type") ?? "";
  if (!res.body || /\bjson\b/i.test(type)) {
    const json = parseJsonBody(await readText(res, signal), res.status);
    // Gemini gateways may return the entire stream as a JSON array of chunks.
    if (!isRecord(json) && !(Array.isArray(json) && json.length && json.every(isRecord))) {
      throw new LlmError("malformed provider response");
    }
    return { json };
  }
  const source = sseEvents(res.body, onActivity);
  async function* events(): AsyncGenerator<SseEvent> {
    try {
      yield* source;
    } catch (err) {
      if (err instanceof LlmError) throw err;
      if (signal.aborted) throw new LlmError(`request aborted: ${String(signal.reason ?? "timeout")}`);
      throw new LlmError(`stream interrupted: ${(err as Error).message}`);
    }
  }
  return { events: events() };
}

/** Only keepalives and the completion marker may be ignored. */
export function eventJson<T>(event: SseEvent): T | null {
  if (!event.data.trim() || /^(?:\[DONE\]|ping|keep-alive)$/i.test(event.data)) return null;
  let value: unknown;
  try {
    value = JSON.parse(event.data);
  } catch {
    throw new LlmError("stream interrupted: malformed JSON event");
  }
  if (!isRecord(value)) throw new LlmError("stream interrupted: malformed event");
  return value as T;
}

/** Raises the error a provider reports inside a stream that started with HTTP 200. */
export function streamError(error: unknown, status?: number): LlmError {
  const e = error as { message?: unknown; type?: unknown; code?: unknown } | string | null | undefined;
  const message = typeof e === "string" ? e : typeof e?.message === "string" ? e.message : redact(JSON.stringify(e ?? "unknown error")).slice(0, 200);
  return new LlmError(`upstream stream error: ${redact(message)}`, status, undefined, errorHint(message));
}

/** What an error text (and `Retry-After`) says about when, or whether, the model may be asked again. */
function errorHint(message: string, headers?: { get(name: string): string | null }): LlmErrorHint {
  return {
    retryAfterMs: (headers ? retryAfterHeadersMs(headers, Date.now()) : undefined) ?? retryAfterTextMs(message),
    kind: TRAINING_REJECTED_RE.test(message) ? "policy" : undefined,
  };
}

function extractErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error?.message) return parsed.error.message;
    if (parsed.message) return parsed.message;
  } catch {
    // fall through to raw text
  }
  return redact(body).slice(0, 200) || "(empty body)";
}

/** Parses tool-call arguments, tolerating empty strings from some providers. */
export function parseArgs(json: string): Record<string, unknown> {
  if (!json.trim()) return {};
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { _raw: json };
  }
}

const GEMINI_ALLOWED_KEYS = new Set([
  "type",
  "format",
  "description",
  "nullable",
  "enum",
  "properties",
  "required",
  "items",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
]);

/**
 * Normalizes a zod-generated JSON Schema for upstream APIs. Removes `$schema`
 * and noise like `maximum: MAX_SAFE_INTEGER`; in `gemini` mode reduces the
 * schema to the OpenAPI subset accepted by `functionDeclarations.parameters`.
 */
/** Keywords a provider's schema-enforced output does not take; the caller validates them afterwards. */
const UNENFORCED_KEYS = new Set([
  "$schema", "minLength", "maxLength", "pattern", "format", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minItems", "maxItems", "uniqueItems", "minProperties", "maxProperties", "default", "propertyNames", "contains",
]);

/**
 * A JSON Schema in the form providers enforce: every object closed
 * (`additionalProperties: false`) and the constraints they do not take left
 * out. With `allRequired` (OpenAI's strict mode) every property is required
 * and one that was optional may be `null` instead. Returns null for a schema
 * that cannot be put in that form (an open map, `allOf`, `not`), so the caller
 * falls back to plain JSON mode.
 */
export function strictJsonSchema(schema: unknown, allRequired: boolean): Record<string, unknown> | null {
  let ok = true;
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== "object") return node;
    const src = node as Record<string, unknown>;
    if ("allOf" in src || "not" in src || "if" in src || "patternProperties" in src) ok = false;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(src)) {
      if (UNENFORCED_KEYS.has(key)) continue;
      if (key === "properties" || key === "$defs" || key === "definitions") {
        out[key] = Object.fromEntries(Object.entries((value ?? {}) as Record<string, unknown>).map(([k, v]) => [k, visit(v)]));
      } else if (key === "oneOf") {
        out.anyOf = visit(value);
      } else if (key === "items" || key === "anyOf" || key === "prefixItems") {
        out[key] = visit(value);
      } else if (key !== "additionalProperties" && key !== "required") {
        out[key] = value;
      }
    }
    if (src.type === "object" || "properties" in src) {
      if (src.additionalProperties !== undefined && src.additionalProperties !== false) ok = false;
      const properties = (out.properties ?? {}) as Record<string, unknown>;
      const required = Array.isArray(src.required) ? (src.required as unknown[]).filter((k): k is string => typeof k === "string") : [];
      if (allRequired) {
        for (const key of Object.keys(properties)) {
          if (!required.includes(key)) properties[key] = { anyOf: [properties[key], { type: "null" }] };
        }
        out.required = Object.keys(properties);
      } else {
        out.required = required.filter((key) => key in properties);
      }
      out.properties = properties;
      out.additionalProperties = false;
    }
    return out;
  };
  const result = visit(schema);
  return ok && result && typeof result === "object" && !Array.isArray(result) && (result as Record<string, unknown>).type === "object"
    ? (result as Record<string, unknown>)
    : null;
}

/** A parsed answer without its `null` members: what a strict schema wrote where a field was optional. */
export function dropNulls<T>(value: T): T {
  if (Array.isArray(value)) return value.map(dropNulls) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, dropNulls(v)])) as T;
}

export function cleanSchema(schema: unknown, mode: "standard" | "gemini"): unknown {
  if (Array.isArray(schema)) return schema.map((s) => cleanSchema(s, mode));
  if (!schema || typeof schema !== "object") return schema;
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    if (key === "$schema") continue;
    if ((key === "maximum" || key === "minimum") && Math.abs(Number(value)) >= Number.MAX_SAFE_INTEGER) continue;
    if (key === "exclusiveMinimum" && typeof value === "number") {
      if (mode === "gemini") out.minimum = value + (src.type === "integer" ? 1 : 0);
      else out[key] = value;
      continue;
    }
    if (mode === "gemini" && !GEMINI_ALLOWED_KEYS.has(key)) continue;
    if (key === "properties" && value && typeof value === "object") {
      out.properties = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, cleanSchema(v, mode)]),
      );
    } else if (key === "items") {
      out.items = cleanSchema(value, mode);
    } else {
      out[key] = value;
    }
  }
  if (mode === "gemini" && Array.isArray(out.type)) {
    // Gemini only takes a single type; ["string","null"] -> nullable string.
    const types = (out.type as string[]).filter((t) => t !== "null");
    out.type = types[0] ?? "string";
    if ((src.type as string[]).includes("null")) out.nullable = true;
  }
  return out;
}
