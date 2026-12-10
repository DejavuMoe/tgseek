import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { extractJsonObject, generateStructured, parseJsonAnswer } from "../src/llm/structured";
import type { LlmGenerateParams, LlmGenerateResult } from "../src/llm/types";
import { FakeLlm } from "./helpers";

const Shape = z.object({ facts: z.array(z.object({ fact: z.string().min(2) })).max(3) });
const params: Omit<LlmGenerateParams, "jsonMode"> = {
  slot: "fast",
  purpose: "extract",
  scopeKey: "main:chat:-100123",
  sessionKey: "structured-test",
  messages: [
    { role: "system", content: "Answer with JSON." },
    { role: "user", content: "Input" },
  ],
};

function scripted(...answers: Array<Partial<LlmGenerateResult> | Error>) {
  return new FakeLlm((_params, call) => {
    const answer = answers[call];
    if (answer === undefined) throw new Error(`unexpected call ${call}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
}

describe("extractJsonObject / parseJsonAnswer", () => {
  test("finds the object inside code fences or surrounding prose", () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('Sure! Here it is: {"a":{"b":[1,2]}} Hope that helps.')).toEqual({ a: { b: [1, 2] } });
    expect(extractJsonObject("no json here")).toBeUndefined();
    expect(extractJsonObject("} backwards {")).toBeUndefined();
    expect(extractJsonObject('{"a":1')).toBeUndefined();
    // Two objects side by side are not one object.
    expect(extractJsonObject('{"a":1} and {"b":2}')).toBeUndefined();
  });

  test("validates against the schema and explains a failure in words the model can act on", () => {
    expect(parseJsonAnswer('```\n{"facts":[{"fact":"ok fact"}]}\n```', Shape)).toEqual({ ok: true, value: { facts: [{ fact: "ok fact" }] } });
    const missing = parseJsonAnswer("I cannot answer that.", Shape);
    expect(missing).toEqual({ ok: false, reason: "the answer did not contain one valid JSON object" });
    const wrong = parseJsonAnswer('{"facts":[{"fact":"x"}]}', Shape);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) {
      expect(wrong.reason).toContain("did not match the required shape");
      expect(wrong.reason).toContain("facts.0.fact");
    }
    const root = parseJsonAnswer("[1,2]", Shape);
    expect(root.ok).toBe(false);
  });
});

describe("generateStructured", () => {
  test("a valid first answer is returned without a retry, in JSON mode", async () => {
    const llm = scripted({ text: '{"facts":[{"fact":"Alice likes tea"}]}' });
    const out = await generateStructured(llm, params, Shape);
    expect(out).toMatchObject({ ok: true, repaired: false, value: { facts: [{ fact: "Alice likes tea" }] } });
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]).toMatchObject({ jsonMode: true, slot: "fast", purpose: "extract", scopeKey: "main:chat:-100123" });
  });

  test("a schema failure is sent back once with the reason, and the repaired answer is used", async () => {
    const llm = scripted({ text: '{"facts":[{"fact":"x"}]}' }, { text: '```json\n{"facts":[{"fact":"Alice likes tea"}]}\n```' });
    const out = await generateStructured(llm, params, Shape);
    expect(out).toMatchObject({ ok: true, repaired: true, value: { facts: [{ fact: "Alice likes tea" }] } });
    expect(llm.calls).toHaveLength(2);
    const retry = llm.calls[1]!;
    expect(retry.jsonMode).toBe(true);
    // The original conversation, then the rejected answer, then the reason.
    expect(retry.messages.slice(0, 2)).toEqual(params.messages);
    expect(retry.messages[2]).toEqual({ role: "assistant", content: '{"facts":[{"fact":"x"}]}' });
    expect(retry.messages[3]!.role).toBe("user");
    expect(String(retry.messages[3]!.content)).toContain("facts.0.fact");
    expect(String(retry.messages[3]!.content)).toContain("exactly one JSON object");
  });

  test("a very long rejected answer is echoed back clipped", async () => {
    const long = `{"facts":[{"fact":"x"}],"pad":"${"p".repeat(10_000)}"}`;
    const llm = scripted({ text: long }, { text: '{"facts":[]}' });
    expect(await generateStructured(llm, params, Shape)).toMatchObject({ ok: true, repaired: true });
    expect(String(llm.calls[1]!.messages[2]!.content).length).toBe(4_000);
  });

  test("no retry after an answer cut off by the output limit, nor after the caller aborted", async () => {
    const cut = scripted({ text: '{"facts":[{"fact":"Alice li', finishReason: "length" });
    const out = await generateStructured(cut, params, Shape);
    expect(out.ok).toBe(false);
    expect(cut.calls).toHaveLength(1);

    const controller = new AbortController();
    const aborted = new FakeLlm(() => {
      controller.abort();
      return { text: "not json" };
    });
    expect((await generateStructured(aborted, { ...params, abortSignal: controller.signal }, Shape)).ok).toBe(false);
    expect(aborted.calls).toHaveLength(1);
  });

  test("two bad answers fail with the second reason; provider errors are thrown, not swallowed", async () => {
    const llm = scripted({ text: "nope" }, { text: '{"facts":"none"}' });
    const out = await generateStructured(llm, params, Shape);
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.reason).toContain("did not match the required shape");
      expect(out.result.text).toBe('{"facts":"none"}');
    }
    expect(llm.calls).toHaveLength(2);

    await expect(generateStructured(scripted(new Error("upstream down")), params, Shape)).rejects.toThrow("upstream down");
    await expect(generateStructured(scripted({ text: "nope" }, new Error("retry down")), params, Shape)).rejects.toThrow("retry down");
  });
});
