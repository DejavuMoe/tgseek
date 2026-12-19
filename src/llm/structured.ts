/**
 * Schema-validated structured output.
 *
 * A caller hands over a zod schema and gets a validated value: the model is
 * asked for one JSON object (`jsonMode`), the answer is cut out of whatever
 * surrounds it (code fences, a sentence before or after) and checked against
 * the schema. An answer that fails is sent back once with the reason, and the
 * second answer is checked the same way.
 *
 * The schema also travels with the request: a model whose provider
 * enforces a JSON schema is held to it there, every other model gets plain
 * JSON mode. Either way the answer is validated here, so a caller never
 * depends on which of the two happened.
 */
import { z } from "zod";
import { dropNulls } from "./adapters/http";
import type { LlmClient, LlmGenerateParams, LlmGenerateResult, LlmJsonSchema } from "./types";

/** Longest slice of a rejected answer shown back to the model. */
const REPAIR_ECHO_CHARS = 4_000;
const MAX_ISSUES = 5;

export type JsonParse<T> = { ok: true; value: T } | { ok: false; reason: string };

const JSON_FENCE_RE = /(?:^|\r?\n)[ \t]*```json(?=[ \t\r\n{])[ \t]*\r?\n?/gi;
const MAX_OBJECT_SCAN_ATTEMPTS = 64;

function isJsonObjectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function skipWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  return i;
}

/** Whether `{` at `braceIndex` can begin a JSON object (`{"...` or `{}`). */
function isJsonObjectStart(text: string, braceIndex: number): boolean {
  const next = text[skipWhitespace(text, braceIndex + 1)];
  return next === '"' || next === "}";
}

/** String-aware balanced `{ ... }` scan starting at an opening `{`; returns the closing `}` index or `-1`. */
function scanBalancedObject(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseObjectSlice(text: string, start: number, end: number): unknown {
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return isJsonObjectValue(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extracts a single JSON object from a model answer: checks fenced ```json blocks first,
 * then performs a string-aware balanced-brace scan. Returns `undefined` when none or more than one object is found.
 */
export function extractJsonObject(text: string): unknown {
  // Fast path: the entire answer is already a single valid JSON object (avoids matching fences inside JSON string values).
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const direct = parseObjectSlice(trimmed, 0, trimmed.length - 1);
    if (direct !== undefined) return direct;
  }

  // 1. Prefer fenced ```json ... ``` blocks over braces in surrounding prose.
  const fenced: unknown[] = [];
  JSON_FENCE_RE.lastIndex = 0;
  for (let match = JSON_FENCE_RE.exec(text); match !== null; match = JSON_FENCE_RE.exec(text)) {
    const open = skipWhitespace(text, match.index + match[0].length);
    if (text[open] !== "{" || !isJsonObjectStart(text, open)) continue;
    const close = scanBalancedObject(text, open);
    if (close < 0) continue;
    const after = skipWhitespace(text, close + 1);
    if (!text.startsWith("```", after)) continue;
    const parsed = parseObjectSlice(text, open, close);
    JSON_FENCE_RE.lastIndex = after + 3;
    if (parsed !== undefined) {
      fenced.push(parsed);
      if (fenced.length > 1) return undefined;
    }
  }
  if (fenced.length === 1) return fenced[0];

  // 2. Fallback: scan top-level `{ ... }` spans across the full text without ever stepping into a nested object.
  if (text.lastIndexOf("}") < 0) return undefined;
  let found: unknown;
  let count = 0;
  let attempts = 0;
  for (let i = text.indexOf("{"); i >= 0; ) {
    const end = scanBalancedObject(text, i);
    // An unbalanced (truncated) top-level object must fail immediately rather than extracting a nested object inside it.
    if (end < 0) return undefined;
    if (isJsonObjectStart(text, i)) {
      if (++attempts > MAX_OBJECT_SCAN_ATTEMPTS) return undefined;
      const parsed = parseObjectSlice(text, i, end);
      if (parsed !== undefined) {
        count++;
        if (count > 1) return undefined;
        found = parsed;
      }
    }
    // Always skip past the matching closing `}` of this top-level span; never step into its interior.
    i = text.indexOf("{", end + 1);
  }
  return count === 1 ? found : undefined;
}

/** Validates the JSON object inside a model answer; the reason of a failure is safe to send back to the model. */
export function parseJsonAnswer<S extends z.ZodType>(text: string, schema: S): JsonParse<z.output<S>> {
  const raw = extractJsonObject(text);
  if (raw === undefined) return { ok: false, reason: "the answer did not contain one valid JSON object" };
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  // A provider that enforces the schema writes `null` where a field was left out.
  const withoutNulls = schema.safeParse(dropNulls(raw));
  if (withoutNulls.success) return { ok: true, value: withoutNulls.data };
  const issues = parsed.error.issues
    .slice(0, MAX_ISSUES)
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`);
  return { ok: false, reason: `the JSON object did not match the required shape (${issues.join("; ")})` };
}

export type StructuredOutcome<T> =
  | { ok: true; value: T; result: LlmGenerateResult; repaired: boolean }
  | { ok: false; reason: string; result: LlmGenerateResult };

export type StructuredParams = Omit<LlmGenerateParams, "jsonMode" | "jsonSchema" | "tools" | "toolChoice">;

const SCHEMAS = new WeakMap<z.ZodType, LlmJsonSchema | null>();

/** The JSON schema of what a caller validates with, for providers that enforce one; null when it has none to give. */
export function jsonSchemaOf(schema: z.ZodType, name = "answer"): LlmJsonSchema | null {
  const known = SCHEMAS.get(schema);
  if (known !== undefined) return known;
  let built: LlmJsonSchema | null = null;
  try {
    const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete json.$schema;
    if (json.type === "object") built = { name, schema: json };
  } catch {
    // A schema that cannot be written down is checked here only.
  }
  SCHEMAS.set(schema, built);
  return built;
}

/**
 * One structured model call with a single repair retry. Provider failures
 * throw as they do for `generate`; an answer that is still invalid after the
 * retry comes back as `{ ok: false }`.
 */
export async function generateStructured<S extends z.ZodType>(
  llm: LlmClient,
  params: StructuredParams,
  schema: S,
): Promise<StructuredOutcome<z.output<S>>> {
  const jsonSchema = jsonSchemaOf(schema) ?? undefined;
  const first = await llm.generate({ ...params, jsonMode: true, jsonSchema });
  const parsed = parseJsonAnswer(first.text, schema);
  if (parsed.ok) return { ok: true, value: parsed.value, result: first, repaired: false };
  // An answer cut off by the output limit would be cut off again.
  if (first.finishReason === "length" || params.abortSignal?.aborted) return { ok: false, reason: parsed.reason, result: first };
  const second = await llm.generate({
    ...params,
    jsonMode: true,
    jsonSchema,
    messages: [
      ...params.messages,
      { role: "assistant", content: first.text.slice(0, REPAIR_ECHO_CHARS) },
      {
        role: "user",
        content: `Your previous answer could not be used: ${parsed.reason}. Answer again with exactly one JSON object in the required shape and nothing else.`,
      },
    ],
  });
  const repaired = parseJsonAnswer(second.text, schema);
  return repaired.ok
    ? { ok: true, value: repaired.value, result: second, repaired: true }
    : { ok: false, reason: repaired.reason, result: second };
}
