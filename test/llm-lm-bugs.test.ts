import { afterAll, expect, test } from "bun:test";
import { z } from "zod";
import { pdfToMarkdown } from "../src/kb/pdf";
import { generateStructured } from "../src/llm/structured";
import type { Provider } from "../src/db/repo/providers";
import { sseEvents } from "../src/llm/adapters/sse";
import { BudgetExhaustedError, BudgetService } from "../src/llm/budget";
import { FallbackManager, type ModelInfo } from "../src/llm/fallback";
import { looksLikeMemberActionClaim, looksLikeOwnActionClaim, looksLikeUnperformedActionClaim } from "../src/llm/guards";
import { Playground, PLAYGROUND_MAX_ROUNDS } from "../src/llm/playground";
import { LlmRegistry, STREAM_REFUSAL_TTL_MS } from "../src/llm/registry";
import { isContextOverflowError } from "../src/llm/tokens";
import { LlmError, type LlmGenerateParams } from "../src/llm/types";
import { turnModelsSeeImages } from "../src/llm/vision";
import { runtimeSettingsSchema } from "../src/settings";
import { freshRepos, silentLog } from "./helpers";

type Body = { model: string; tools?: unknown[]; tool_choice?: string; response_format?: { type: string } };
const seen: Body[] = [];
const ok = () => Response.json({ choices: [{ message: { content: "ok" } }] });
let answer: (body: Body) => Response = ok;
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const body = await req.json() as Body;
    seen.push(body);
    return answer(body);
  },
});
afterAll(() => server.stop(true));

const model = { providerId: "p", modelId: "m", displayName: "", protocol: null, baseUrl: null, supportsVision: true, enabled: true };
const ask: LlmGenerateParams = { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "hi" }] };
const stream = { ...ask, onDelta: () => {} };
function setup(protocol: Provider["protocol"] = "openai", spare = false) {
  seen.length = 0;
  answer = ok;
  const repos = freshRepos();
  repos.providers.upsert({ id: "p", protocol, baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "local-test-key", extraHeaders: {}, enabled: true });
  repos.providers.upsertModel(model);
  repos.providers.assignSlot({ slot: "chat", providerId: "p", modelId: "m", temperature: 0, maxTokens: 500, timeoutMs: 1000,
    fallbacks: spare ? [{ providerId: "p", modelId: "spare" }] : [] });
  const clock = { now: Date.now() };
  const llm = new LlmRegistry(repos, silentLog, () => clock.now);
  return { repos, llm, clock };
}

const free: ModelInfo = { id: "free", name: "free", type: "chat", free: true, training: false, tools: true, limitedRegions: false, beta: false, apis: [] };
const probe = async (providerId: string, modelId: string) => ({ providerId, modelId, ok: true, steps: [] });
for (const change of [{ free: false }, { training: true }]) {
  test(`LM-01 transient listing failure vs explicit ${JSON.stringify(change)}`, async () => {
    const { repos } = setup();
    using db = repos.db;
    let count = 0;
    const manager = new FallbackManager({ repos, log: silentLog, llm: { probe, async listModelInfo() {
      if (++count === 2) throw new Error("offline");
      return [count === 1 ? free : { ...free, ...change }];
    } } });
    await manager.refresh({ force: true, allowTraining: false });
    expect((await manager.refresh()).modelId).toBe("free");
    expect((await manager.refresh()).backups).toEqual([]);
  });
}

test("LM-01 a transient probe cannot hide newly reported training", async () => {
  const { repos, llm } = setup();
  using db = repos.db;
  let training = false;
  const manager = new FallbackManager({ repos, log: silentLog, llm: {
    listModelInfo: async () => [{ ...free, training }],
    probe: async (providerId, modelId) => ({ providerId, modelId, ok: !training, steps: [] }),
  } });
  await manager.refresh({ allowTraining: true });
  training = true;
  expect((await manager.refresh()).backups[0]?.training).toBe(true);
  manager.setAuto(false);
  expect(llm.resolveFallbacks(llm.resolve("chat"))).toEqual([]);
  await manager.refresh();
});

for (const partial of [false, true]) {
  test(`LM-01 budget stop preserves the last completed discovery (partial success: ${partial})`, async () => {
    const { repos } = setup();
    using db = repos.db;
    const notices: string[] = [];
    let listing = [free];
    const manager = new FallbackManager({ repos, log: silentLog, notifyOwner: async text => { notices.push(text); }, llm: {
      listModelInfo: async () => listing,
      async probe(providerId, modelId) {
        if (modelId === "blocked") throw new BudgetExhaustedError({
          kind: "global", subject: null, limit: { tokens: 1, usd: 0 }, spent: { tokens: 1, costMicroUsd: 0 },
        });
        return probe(providerId, modelId);
      },
    } });
    await manager.refresh();
    const before = manager.status();
    listing = [{ ...free, free: partial }, { ...free, id: "blocked" }];
    if (partial) listing.unshift({ ...free, id: "new" });
    const after = await manager.refresh();
    expect(notices).toEqual([]);
    expect(after).toEqual(partial ? before : { ...before, backups: [], providerId: null, modelId: null, training: null, selectedAt: null });
    expect(manager.status()).toEqual(after);
  });
}

test("LM-05 disabled while probing", async () => {
  const { repos } = setup();
  using db = repos.db;
  const manager = new FallbackManager({ repos, log: silentLog, llm: { probe, listModelInfo: async () => [] } });
  const pending = manager.pin("p", "m");
  manager.disable();
  await pending;
  expect(manager.status().mode).toBe("off");
});

test("LM-06 latest policy wins with one trailing discovery", async () => {
  const { repos } = setup();
  using db = repos.db;
  let scans = 0;
  const manager = new FallbackManager({ repos, log: silentLog, llm: { probe, async listModelInfo() {
    scans++;
    return [{ ...free, training: true }];
  } } });
  manager.setAuto(false);
  manager.setAuto(true);
  manager.setAuto(true);
  expect((await manager.refresh()).modelId).toBe("free");
  expect(scans).toBe(2);
  expect(manager.status().modelId).toBe("free");
});

test("LM-07 explicit reset remains binding after restart near expiry", async () => {
  const { repos, llm, clock } = setup("openai", true);
  using db = repos.db;
  answer = b => b.model === "m" ? new Response("busy", { status: 429, headers: { "Retry-After": "7200" } }) : ok();
  await llm.generate(ask);
  clock.now += 6700_000;
  answer = () => new Response("down", { status: 500 });
  await expect(new LlmRegistry(repos, silentLog, () => clock.now).generate(ask)).rejects.toThrow();
  expect(seen.map(b => b.model)).toEqual(["m", "spare", "spare"]);
});

const tool = { id: "c", function: { name: "ping_probe", arguments: "{}" } };
const call = () => Response.json({ choices: [{ message: { tool_calls: [tool] } }] });
test("LM-08 negative tool capability can be reprobed", async () => {
  const { repos, llm } = setup();
  using db = repos.db;
  repos.providers.setModelFlag("p", "m", "supportsTools", false);
  answer = b => b.tools ? call() : ok();
  expect((await llm.probe("p", "m")).ok).toBe(true);
  expect(repos.providers.getModel("p", "m")?.supportsTools).toBe(true);
});

test("LM-09 Gemini gateways can return a JSON array instead of SSE", async () => {
  const { repos, llm } = setup("gemini");
  using db = repos.db;
  answer = () => Response.json([
    { candidates: [{ content: { parts: [{ text: "hello " }] } }] },
    { candidates: [{ content: { parts: [{ text: "world" }] }, finishReason: "STOP" }] },
  ]);
  expect((await llm.generate(stream)).text).toBe("hello world");
  expect(seen).toHaveLength(1);
});

test("LM-09 invalid stream envelopes stay typed provider failures", async () => {
  const { repos, llm } = setup("gemini");
  using db = repos.db;
  for (const body of [null, true, "invalid", [], [null], [{ candidates: [{}] }, false]]) {
    answer = () => Response.json(body);
    await expect(llm.generate(stream)).rejects.toBeInstanceOf(LlmError);
  }
});

test("LM-09 malformed success envelope falls back", async () => {
  const { repos, llm } = setup("openai", true);
  using db = repos.db;
  answer = b => b.model === "m" ? Response.json(null) : ok();
  expect((await llm.generate(ask)).fallback).toBe(true);
});

test("LM-10 image errors preserve overflow without the body", async () => {
  const { repos, llm } = setup();
  using db = repos.db;
  answer = () => new Response("context_length_exceeded private-data", { status: 400 });
  const err = await llm.generate({ ...ask, messages: [{ role: "user", toolImages: true, content: [{ type: "image", mimeType: "image/png", base64: "AAAA" }] }] }).catch(e => e);
  expect(err).toBeInstanceOf(LlmError);
  expect(JSON.stringify(err) + String(err)).not.toContain("private-data");
  expect(isContextOverflowError(err)).toBe(true);
});

test("LM-11 Gemini signatures are local to a target", async () => {
  const { repos, llm } = setup("gemini");
  using db = repos.db;
  answer = () => Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
  const tc = { id: "c", name: "mock", argumentsJson: "{}", providerData: { thoughtSignature: "signed" } };
  for (const providerTarget of ["other/m", "p/m"]) {
    await llm.generate({ ...ask, messages: [...ask.messages, { role: "assistant", content: "", providerTarget, toolCalls: [tc] },
      { role: "tool", toolCallId: "c", toolName: "mock", content: "{}" }] });
  }
  expect(seen.map(b => JSON.stringify(b).includes("signed"))).toEqual([false, true]);
});

test("LM-12 vision checks the slot chain", () => {
  const { repos } = setup("openai", true);
  using db = repos.db;
  repos.providers.upsertModel({ ...model, modelId: "spare", supportsVision: false });
  expect(turnModelsSeeImages(repos)).toBe(false);
});

const headers = { "content-type": "text/event-stream" };
const events = (...frames: unknown[]) => new Response(frames.map(f => "data: " + (typeof f === "string" ? f : JSON.stringify(f)) + "\n\n").join(""), { headers });
const fragment = (...tool_calls: unknown[]) => ({ choices: [{ delta: { tool_calls } }] });
const args = { function: { arguments: '{"n":2}' } };
const start = { id: "c", function: { name: "mock", arguments: "" } };

for (const protocol of ["gemini", "openai-responses"] as const) {
  test(`LM-02 ${protocol} truncation`, async () => {
    const { repos, llm } = setup(protocol);
    using db = repos.db;
    answer = () => Response.json(protocol === "gemini" ? { candidates: [{ finishReason: "MAX_TOKENS" }] }
      : { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] });
    expect((await llm.generate(ask)).finishReason).toBe("length");
    repos.providers.upsertModel({ ...model, supportsDocuments: true });
    await expect(pdfToMarkdown(new TextEncoder().encode("%PDF-1.7"), undefined, { llm, slot: "chat" })).rejects.toMatchObject({ code: "PDF_TRUNCATED" });
    expect((await generateStructured(llm, ask, z.object({ value: z.string() }))).ok).toBe(false);
    expect(seen).toHaveLength(3);
    if (protocol === "openai-responses") {
      answer = () => Response.json({ status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] });
      expect((await llm.generate(ask)).finishReason).toBe("incomplete");
    }
  });
}

test("LM-13 Responses terminal event ends an open stream", async () => {
  const { repos, llm } = setup("openai-responses");
  using db = repos.db;
  answer = () => new Response(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n'));
  } }), { headers });
  expect((await llm.generate(stream)).finishReason).toBe("completed");
});

test("LM-14 parallel indexless calls use their ids", async () => {
  const { repos, llm } = setup();
  using db = repos.db;
  answer = () => events(fragment(start, { ...start, id: "b" }), "ping", fragment({ ...args, id: "b" }), "[DONE]");
  expect((await llm.generate(stream)).toolCalls.map(tc => tc.argumentsJson)).toEqual(["{}", '{"n":2}']);
});

test("LM-14 single open call receives indexless arguments", async () => {
  const { repos, llm } = setup();
  using db = repos.db;
  answer = () => events(fragment(start), fragment(args), "[DONE]");
  expect((await llm.generate(stream)).toolCalls[0]?.argumentsJson).toBe('{"n":2}');
});
for (const [name, frames] of [
  ["LM-14 ambiguous continuation", [fragment(start, { ...start, id: "b" }), fragment(args)]],
  ["LM-15 corrupted data", [fragment(tool), "{broken"]],
] as const) {
  test(name, async () => {
    const { repos, llm } = setup();
    using db = repos.db;
    answer = () => events(...frames, "[DONE]");
    await expect(llm.generate(stream)).rejects.toBeInstanceOf(LlmError);
  });
}

for (const protocol of ["openai", "openai-responses", "gemini"] as const) {
  test(`LM-16 ${protocol} interrupted usage counted once`, async () => {
    const { repos, llm } = setup(protocol);
    using db = repos.db;
    answer = () => events(...[2, 9].map(n => protocol === "openai"
      ? { choices: [{ delta: { content: "hi" } }], usage: { prompt_tokens: 500, completion_tokens: n } }
      : protocol === "gemini" ? { candidates: [{}], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: n } }
      : { type: "response.in_progress", response: { usage: { input_tokens: 500, output_tokens: n } } }));
    await expect(llm.generate(stream)).rejects.toBeInstanceOf(LlmError);
    expect(db.query("SELECT input_tokens, output_tokens, ok FROM usage_events").all()).toEqual([{ input_tokens: 500, output_tokens: 9, ok: 0 }]);
  });
}

for (const [date, hour] of [["11-01T05:30", "04"], ["11-01T04:30", "04"], ["03-08T15:30", "05"]] as const) {
  test(`LM-18 Havana ${date}`, () => {
    const { repos } = setup();
    using db = repos.db;
    const budget = new BudgetService({ usage: repos.usage, settings: () => runtimeSettingsSchema.parse({}), timeZone: "America/Havana", now: () => Date.parse(`2026-${date}Z`) });
    expect(budget.dayStart()).toBe(Date.parse(`2026-${date.slice(0, 5)}T${hour}:00Z`));
  });
}

test("LM-22 byte limit on multibyte text", async () => {
  const source = sseEvents(new Response("data: " + "中".repeat(3_000_000) + "\n\n").body!);
  await expect(source.next().then(r => r.done)).rejects.toThrow("size limit");
});

test("LM-23 CR-only stream dispatches before EOF", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const source = sseEvents(new ReadableStream({ start(c) {
    controller = c;
    c.enqueue(new TextEncoder().encode("data: ok\r\r"));
  } }));
  const timer = setTimeout(() => controller.error(new Error("stalled")), 250);
  try {
    expect((await source.next()).value?.data).toBe("ok");
  } finally {
    clearTimeout(timer);
    await source.return(undefined);
  }
});

test("LM-25 contractions", () => {
  for (const claim of [looksLikeMemberActionClaim, looksLikeOwnActionClaim, looksLikeUnperformedActionClaim]) {
    expect(claim("I’ve banned Alice.")).toBe(true);
  }
});
test("LM-25 mute subject", () => {
  expect(looksLikeMemberActionClaim("The microphone is muted.")).toBe(false);
  expect(looksLikeMemberActionClaim("Alice is muted.")).toBe(true);
});

test("LM-26 schema refusal scope, manual override and expiry", async () => {
  const { repos, llm, clock } = setup();
  using db = repos.db;
  const save = () => repos.providers.upsertModel({ ...model, supportsJsonSchema: true });
  save();
  const send = (name: string) => llm.generate({ ...ask, jsonSchema: { name, schema: { type: "object", properties: { [name]: { type: "string" } } } } });
  let error = "invalid property in schema";
  answer = b => b.response_format?.type === "json_schema" ? new Response(error, { status: 400 }) : ok();
  await send("a");
  await send("a");
  await send("b");
  expect(seen.map(b => b.response_format?.type)).toEqual(["json_schema", "json_object", "json_object", "json_schema", "json_object"]);
  expect(repos.providers.getModel("p", "m")?.supportsJsonSchema).toBe(true);
  error = "response_format json_schema is not supported";
  await send("c");
  await send("d");
  save();
  await send("d");
  clock.now += STREAM_REFUSAL_TTL_MS + 1;
  await send("e");
  expect(seen.slice(5).map(b => b.response_format?.type)).toEqual(["json_schema", "json_object", "json_object", "json_schema", "json_object", "json_schema", "json_object"]);
});

test("LM-28 a model ignoring the final tool restriction fails explicitly", async () => {
  const { repos, llm } = setup();
  using db = repos.db;
  answer = call;
  await expect(new Playground({ repos, llm }).run({ message: "go", tools: [{ name: "ping_probe" }] })).rejects.toThrow();
});

test("LM-28 final round reserves a text answer", async () => {
  const { repos, llm } = setup();
  using db = repos.db;
  answer = b => b.tool_choice === "auto" ? call() : ok();
  const result = await new Playground({ repos, llm }).run({ message: "go", tools: [{ name: "ping_probe" }] });
  expect(seen.at(-1)?.tools).toEqual(seen[0]?.tools);
  expect(seen.at(-1)?.tool_choice).toBe("none");
  expect(result.toolCalls).toHaveLength(PLAYGROUND_MAX_ROUNDS - 1);
  expect(result.text).toBe("ok");
});

test("LM-28 Anthropic retains the tool definitions for earlier tool_use blocks", async () => {
  const { repos, llm } = setup("anthropic");
  using db = repos.db;
  answer = () => Response.json({ content: seen.length === PLAYGROUND_MAX_ROUNDS
    ? [{ type: "text", text: "ok" }]
    : [{ type: "tool_use", id: `call-${seen.length}`, name: "ping_probe", input: {} }] });
  const result = await new Playground({ repos, llm }).run({ message: "go", tools: [{ name: "ping_probe" }] });
  expect(result.text).toBe("ok");
  expect(seen.at(-1)).toMatchObject({ tools: [{ name: "ping_probe" }], tool_choice: { type: "none" } });
});
