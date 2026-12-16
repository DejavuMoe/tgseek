/**
 * DU-99: a failed model call keeps the class of its failure (never the provider's text) with its usage, and
 * the console reads failures by model and purpose.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BudgetExhaustedError } from "../src/llm/budget";
import { usageErrorClass } from "../src/llm/error-class";
import { LlmRegistry } from "../src/llm/registry";
import { LlmError } from "../src/llm/types";
import { freshRepos, silentLog } from "./helpers";

describe("usageErrorClass", () => {
  test("each failure gets one class, from its status, kind and words; never more than the class", () => {
    const cases: Array<[unknown, string, { timedOut?: boolean; aborted?: boolean }?]> = [
      [new LlmError("x", 429), "rate-limit"],
      [new LlmError("x", 401), "auth"],
      [new LlmError("x", 402), "auth"],
      [new LlmError("x", 403, "content_filter triggered"), "refusal"],
      [new LlmError("x", 400, "Input data may contain inappropriate content. data_inspection_failed"), "refusal"],
      [new LlmError("x", 400, "maximum context length is 8192 tokens"), "too-long"],
      [new LlmError("x", 413), "too-long"],
      [new LlmError("x", 400, "unknown field"), "bad-request"],
      [new LlmError("x", 404), "not-found"],
      [new LlmError("x", 502), "server"],
      [new LlmError("x", 504), "timeout"],
      [new LlmError("provider request timed out"), "timeout"],
      [new LlmError("Native search is disabled for this model.", undefined, undefined, { kind: "unsuitable" }), "unsuitable"],
      [new LlmError("x", 400, undefined, { kind: "policy" }), "refusal"],
      [new TypeError("fetch failed"), "network"],
      [Object.assign(new Error("The operation was aborted."), { name: "AbortError" }), "cancelled"],
      [Object.assign(new Error("signal timed out"), { name: "TimeoutError" }), "timeout"],
      [new BudgetExhaustedError({ kind: "global", subject: null, limit: { usd: 1, tokens: 0 }, spent: { tokens: 0, costMicroUsd: 1 } }), "budget"],
      [new Error("something odd"), "other"],
      [new LlmError("x", 500), "timeout", { timedOut: true }],
      [new LlmError("x", 500), "cancelled", { aborted: true }],
    ];
    for (const [err, expected, opts] of cases) expect([String((err as Error).message), usageErrorClass(err, opts)]).toEqual([String((err as Error).message), expected]);
  });
});

describe("the gateway records the class of a failure", () => {
  let server: ReturnType<typeof Bun.serve>;
  let reply: () => Response = () => Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
  beforeAll(() => {
    server = Bun.serve({ port: 0, fetch: () => reply() });
  });
  afterAll(() => server.stop(true));

  test("a rate limit and a refusal are stored as classes; the provider's text, which may carry a key, is not", async () => {
    const repos = freshRepos();
    try {
      repos.providers.upsert({ id: "mock", protocol: "openai", baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "sk-test-usage-err-0001", extraHeaders: {}, enabled: true });
      repos.providers.assignSlot({ slot: "fast", providerId: "mock", modelId: "m", temperature: 0.3, maxTokens: 100, timeoutMs: 5_000 });
      const registry = new LlmRegistry(repos, silentLog);
      const call = () => registry.generate({ slot: "fast", purpose: "compaction", sessionKey: "s", messages: [{ role: "user", content: "a" }] });
      await call();
      reply = () => new Response(JSON.stringify({ error: { message: "slow down, key sk-live-secret-9999" } }), { status: 429 });
      await expect(call()).rejects.toThrow();
      reply = () => new Response(JSON.stringify({ error: { message: "content_filter: request blocked" } }), { status: 400 });
      await expect(call()).rejects.toThrow();
      const rows = repos.db.query<{ ok: number; error_class: string }, []>("SELECT ok, error_class FROM usage_events ORDER BY id").all();
      expect(rows.map((r) => [r.ok, r.error_class])).toContainEqual([1, ""]);
      expect(rows.filter((r) => r.ok === 0).map((r) => r.error_class)).toEqual(expect.arrayContaining(["rate-limit", "refusal"]));
      const dump = JSON.stringify(repos.db.query("SELECT * FROM usage_events").all());
      expect(dump).not.toContain("sk-live-secret-9999");
      expect(dump).not.toContain("slow down");
      const [row] = repos.usage.failures(0);
      expect(row).toMatchObject({ providerId: "mock", modelId: "m", purpose: "compaction", failures: rows.filter((r) => r.ok === 0).length });
      expect(row!.byClass).toMatchObject({ "rate-limit": expect.any(Number), refusal: expect.any(Number) });
    } finally {
      repos.db.close();
    }
  });

  test("failures from before classes were kept count as other; purposes from before v7 as other", () => {
    const repos = freshRepos();
    try {
      repos.db.run("INSERT INTO usage_events (created_at, slot, purpose, provider_id, model_id, ok) VALUES (5, 'chat', '', 'p', 'm', 0)");
      expect(repos.usage.failures(0)).toEqual([{ providerId: "p", modelId: "m", purpose: "other", calls: 1, failures: 1, lastAt: 5, lastClass: "other", byClass: { other: 1 } }]);
    } finally {
      repos.db.close();
    }
  });
});
