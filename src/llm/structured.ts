/**
 * Schema-validated structured output (ME-0).
 *
 * A caller hands over a zod schema and gets a validated value: the model is
 * asked for one JSON object (`jsonMode`), the answer is cut out of whatever
 * surrounds it (code fences, a sentence before or after) and checked against
 * the schema. An answer that fails is sent back once with the reason, and the
 * second answer is checked the same way.
 *
 * The schema also travels with the request (MG-7): a model whose provider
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

/** The first `{` to the last `}` of a model answer, parsed; `undefined` when there is no JSON object. */
export function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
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
