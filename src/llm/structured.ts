/**
 * Schema-validated structured output (ME-0).
 *
 * A caller hands over a zod schema and gets a validated value: the model is
 * asked for one JSON object (`jsonMode`), the answer is cut out of whatever
 * surrounds it (code fences, a sentence before or after) and checked against
 * the schema. An answer that fails is sent back once with the reason, and the
 * second answer is checked the same way. Provider-native schemas (MG-7) can
 * later replace the prompt-level request without changing the callers.
 */
import type { z } from "zod";
import type { LlmClient, LlmGenerateParams, LlmGenerateResult } from "./types";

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
  const issues = parsed.error.issues
    .slice(0, MAX_ISSUES)
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`);
  return { ok: false, reason: `the JSON object did not match the required shape (${issues.join("; ")})` };
}

export type StructuredOutcome<T> =
  | { ok: true; value: T; result: LlmGenerateResult; repaired: boolean }
  | { ok: false; reason: string; result: LlmGenerateResult };

export type StructuredParams = Omit<LlmGenerateParams, "jsonMode" | "tools" | "toolChoice">;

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
  const first = await llm.generate({ ...params, jsonMode: true });
  const parsed = parseJsonAnswer(first.text, schema);
  if (parsed.ok) return { ok: true, value: parsed.value, result: first, repaired: false };
  // An answer cut off by the output limit would be cut off again.
  if (first.finishReason === "length" || params.abortSignal?.aborted) return { ok: false, reason: parsed.reason, result: first };
  const second = await llm.generate({
    ...params,
    jsonMode: true,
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
