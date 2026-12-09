import { USER_AGENT } from "../../config";
import type { Provider } from "../../db/repo/providers";
import { LlmError } from "../types";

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

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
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
 * POSTs JSON and returns the parsed body. Retries once on transient upstream
 * failures (5xx gateway errors, overload, network errors) while the caller's
 * deadline allows it.
 */
export async function requestJson(
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  providerId?: string,
): Promise<unknown> {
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
    const text = await res.text();
    if (res.ok) {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new LlmError(`upstream returned non-JSON body (HTTP ${res.status})`, res.status, text.slice(0, MAX_ERROR_BODY));
      }
    }
    const err = new LlmError(
      `upstream HTTP ${res.status}: ${extractErrorMessage(text)}`,
      res.status,
      text.slice(0, MAX_ERROR_BODY),
    );
    if (!RETRYABLE_STATUS.has(res.status)) throw err;
    lastError = err;
  }
  throw lastError instanceof Error ? lastError : new LlmError(String(lastError));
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
  return body.slice(0, 200) || "(empty body)";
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
