import { afterEach, expect, spyOn, test } from "bun:test";
import { SLOT_DEFAULTS } from "../src/config";
import { DecisionClient } from "../src/llm/decisions";
import { applicableEndpointCaps, detectedEndpointCaps, effectiveEndpointCaps, noteEndpointUnsupported, probeProviderEndpoints } from "../src/llm/endpoint-caps";
import { modelCapabilities, modelTestMode } from "../src/llm/model-catalog";
import { mediaFailureClass, MultimodalClient } from "../src/llm/multimodal";
import { LlmRegistry } from "../src/llm/registry";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { mediaGenerateVideo } from "../src/tools/media";
import { ToolError } from "../src/tools/types";
import { handleAdminApi } from "../src/web-admin/routes";
import { freshRepos, silentLog, TEST_KEY } from "./helpers";

const native = "https://generativelanguage.googleapis.com/v1beta";
const gateway = { id: "v27", baseUrl: native, protocol: "gemini", apiKey: "dummy", enabled: true, extraHeaders: {} } as const;
const realFetch = globalThis.fetch;
const cleanup: (() => void)[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  while (cleanup.length) cleanup.pop()!();
});

function media(reply: () => Response) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  repos.providers.upsert(gateway);
  repos.providers.assignSlot({ slot: "music", modelId: "lyria-3.5", providerId: gateway.id, ...SLOT_DEFAULTS.music,
    fallbacks: [{ providerId: gateway.id, modelId: "lyria-4" }] });
  repos.providers.assignSlot({ slot: "video", modelId: "gemini-omni-1.2-flash", providerId: gateway.id, ...SLOT_DEFAULTS.video });
  const seen: { url: string; body: object; revision: string | null }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init.body)), revision: new Headers(init.headers).get("api-revision") });
    return reply();
  }) as typeof fetch;
  return { repos, client: new MultimodalClient(new LlmRegistry(repos, silentLog), repos), seen };
}

const mp3 = Buffer.from("ID3-song").toString("base64");
test("native music leaves MP3 to Google, decodes by content and refuses single-turn edits before calling", async () => {
  const { client, repos, seen } = media(() => Response.json({ outputs: [{ data: mp3, mime_type: "audio/mp3" }] }));
  expect((await client.generateMusic("Piano")).mime).toBe("audio/mpeg");
  expect(seen).toEqual([{ url: native + "/interactions", revision: "2026-05-20",
    body: { model: "lyria-3.5", input: [{ type: "text", text: "Piano" }] } }]);
  const session = repos.mediaSessions.create({ scopeKey: "main:dm:1", ownerUserId: "1", messageId: "3", mediaKind: "music",
    providerId: gateway.id, modelId: "lyria-3.5", transport: "interactions", interactionId: "turn" });
  await expect(client.generateMusic("Edit", { scopeKey: session.scopeKey, callerId: "1", sessionId: session.id })).rejects.toThrow("Lyria 4");
  expect(seen).toHaveLength(1);
  repos.providers.assignSlot({ slot: "music", providerId: gateway.id, modelId: "lyria-4.1", ...SLOT_DEFAULTS.music });
  const newer = repos.mediaSessions.create({ scopeKey: session.scopeKey, ownerUserId: "1", messageId: "4", mediaKind: "music",
    providerId: gateway.id, modelId: "lyria-4.1", transport: "interactions", interactionId: "turn-2" });
  await client.generateMusic("Edit", { scopeKey: newer.scopeKey, callerId: "1", sessionId: newer.id });
  expect(seen[1]!.body).toMatchObject({ model: "lyria-4.1", previous_interaction_id: "turn-2" });
});

test("Omni rejects square output and excessive interpolation durations and sends lowercase 4k", async () => {
  const { client, seen } = media(() => Response.json({ outputs: [{ data: Buffer.from("0000ftypisom").toString("base64") }] }));
  expect(mediaGenerateVideo.schema.safeParse({ prompt: "x", aspect_ratio: "1:1" }).success).toBeFalse();
  expect(mediaGenerateVideo.schema.safeParse({ prompt: "x", first_frame_index: 0, last_frame_index: 1, duration_sec: 11 }).success).toBeFalse();
  const frames = { firstFrameIndex: 0, lastFrameIndex: 1, referenceImages: [1, 2].map((n) =>
    ({ mimeType: "image/gif", base64: Buffer.from("GIF89a" + n).toString("base64") })) };
  await expect(client.generateVideo("x", { ...frames, durationSec: 11 })).rejects.toThrow("3 to 10");
  for (const durationSec of [2, 16, 4.5]) await expect(client.generateVideo("x", { durationSec })).rejects.toThrow("3 to 15");
  await client.generateVideo("x", { ...frames, durationSec: 10, aspectRatio: "9:16", resolution: "4K" });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.body).toMatchObject({ response_format: { type: "video", aspect_ratio: "9:16", resolution: "4k", duration: "10s" } });
});

test("only fixed diagnostic codes and localized text survive rejected requests, without backup billing", async () => {
  const privateText = "secret-prompt sk-dummy person@example.test https://example.test/private";
  let response: Response;
  const { repos, client, seen } = media(() => response);
  const cases = [
    [400, { code: "unsupported_endpoint", details: [{ reason: "PROHIBITED_CONTENT" }] }, "content_blocked"],
    [400, { details: [{ fieldViolations: [{ field: "response_format.aspect_ratio" }] }] }, "invalid_parameter"],
    [422, { status: "INVALID_ARGUMENT", param: "response_format.mime_type" }, "unsupported_format"],
    [400, { type: "model_not_found" }, "model_unavailable"],
    [400, { param: "previous_interaction_id" }, "session_expired"],
    [400, { code: "INVALID_ARGUMENT" }, undefined],
    [422, { type: "unsupported_endpoint" }, "unsupported_format"],
  ] as const;
  for (const [status, error, reason] of cases) {
    response = Response.json({ error: { ...error, message: privateText } }, { status, headers: { "Retry-After": "10" } });
    const err = await client.generateMusic("x").catch((e: unknown) => e);
    if (!(err instanceof ToolError)) throw new Error("Expected an HTTP rejection");
    expect(err.msg?.params?.status).toBe(status);
    expect(err.msg?.params?.reason).toBe(reason);
    expect(mediaFailureClass(err)).toBe("bad-request");
    expect(err.text("zh-CN")).toContain("HTTP " + status);
    for (const part of privateText.split(" ")) expect(JSON.stringify([err, err.message, err.text("zh-CN")])).not.toContain(part);
  }
  expect(seen).toHaveLength(cases.length);
  expect(repos.db.query("SELECT error_class FROM usage_events").all()).toEqual(cases.map(() => ({ error_class: "bad-request" })));
});

test("oversized and malformed rejections are generic, and a successful bad body is never retried", async () => {
  let cancelled = false;
  const responses = [
    new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('{"error":{"code":"safety"}}' + " ".repeat(8192))); },
      cancel() { cancelled = true; } }), { status: 400 }),
    new Response("<html>response_format</html>", { status: 422 }),
    Response.json({ outputs: [] }),
  ];
  const { client, seen } = media(() => responses.shift()!);
  await expect(client.generateMusic("x")).rejects.toThrow("The model request failed (HTTP 400).");
  expect(cancelled).toBeTrue();
  await expect(client.generateMusic("x")).rejects.toThrow("The model request failed (HTTP 422).");
  await expect(client.generateMusic("x")).rejects.toThrow(ToolError);
  expect(seen).toHaveLength(3);
});

test("a stalled rejection is cancelled at the request deadline, preserving the HTTP status", async () => {
  let cancelled = false;
  const { client, repos, seen } = media(() => new Response(new ReadableStream({
    cancel() { cancelled = true; },
  }), { status: 400 }));
  repos.providers.assignSlot({ ...repos.providers.getSlot("music")!, timeoutMs: 50 });
  await expect(client.generateMusic("x")).rejects.toThrow("HTTP 400");
  expect(cancelled).toBeTrue();
  expect(seen).toHaveLength(1);
});

test("a structured protocol rejection switches once on music and never on video", async () => {
  const incompatible = () => Response.json({ error: { code: "unsupported_endpoint" } }, { status: 400 });
  const replies = [incompatible(), Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: mp3 } }] } }] }), incompatible()];
  const { client, seen } = media(() => replies.shift()!);
  expect((await client.generateMusic("Piano")).transport).toBe("generateContent");
  await expect(client.generateVideo("x")).rejects.toThrow("HTTP 400");
  expect(seen.map(({ url }) => url)).toEqual([native + "/interactions", native + "/models/lyria-3.5:generateContent", native + "/interactions"]);
  expect(seen[1]!.body).toEqual({ contents: [{ role: "user", parts: [{ text: "Piano" }] }], generationConfig: { responseModalities: ["TEXT", "AUDIO"] } });
});

test("an edit with only a previous ID cannot be replayed on another transport", async () => {
  const { client, repos, seen } = media(() => Response.json({ error: { code: "unsupported_endpoint" } }, { status: 400 }));
  const session = repos.mediaSessions.create({ scopeKey: "main:dm:1", ownerUserId: "1", messageId: "4", mediaKind: "music",
    providerId: gateway.id, modelId: "lyria-4", transport: "interactions", interactionId: "turn" });
  await expect(client.generateMusic("Edit", { scopeKey: session.scopeKey, callerId: "1", sessionId: session.id })).rejects.toThrow("HTTP 400");
  expect(seen).toHaveLength(1);
  expect(seen[0]!.body).toEqual({ model: "lyria-4", previous_interaction_id: "turn", input: [{ type: "text", text: "Edit" }] });
});

test("each protocol probes only its own routes and HTML and unrelated errors never confirm an endpoint", async () => {
  const repos = freshRepos();
  using db = repos.db;
  const openai = ["GET /v1/models", "POST /v1/responses", "POST /v1/decisions", "GET /v1/files"];
  for (const [protocol, routes] of [
    ["openai", openai], ["openai-responses", openai], ["anthropic", ["GET /v1/models"]],
    ["gemini", ["GET /v1beta/models", "POST /v1beta/interactions", "GET /v1beta/files"]],
  ] as const) {
    const p = repos.providers.upsert({ ...gateway, protocol, baseUrl: "https://gateway.test/v1" });
    const asked: string[] = [];
    const result = await probeProviderEndpoints(p, async (url, init) => {
      asked.push(init.method + " " + new URL(url).pathname);
      return init.method === "GET" ? new Response("<html>ok</html>") : Response.json({ error: { message: "Bad request" } }, { status: 400 });
    });
    expect(asked).toEqual([...routes]);
    expect(result.caps).toEqual({});
    expect(Object.keys(result.errors)).toHaveLength(routes.length);
  }
});

test("legacy pins are filtered and observations respect pins, expiry and address changes", async () => {
  const repos = freshRepos();
  using db = repos.db;
  const { providers } = repos;
  providers.upsert(gateway);
  db.run(`UPDATE providers SET endpoint_caps_json = '{"decisions":true,"responses":false,"files":false}'`);
  const p = providers.get(gateway.id)!;
  expect(p.endpointCaps).toEqual({ files: false });
  expect(applicableEndpointCaps(p.protocol)).toEqual(["models", "interactions", "files", "images", "embeddings"]);
  await probeProviderEndpoints(p, async () => Response.json({ files: [], models: [], id: "ok" }));
  expect(detectedEndpointCaps(p).files).toBeTrue();
  expect(effectiveEndpointCaps(p)).toMatchObject({ files: false, decisions: false, responses: false });
  providers.updateEndpointCaps(p.id, { files: null, decisions: true });
  const auto = providers.get(p.id)!;
  expect(auto.endpointCaps).toEqual({});
  expect(effectiveEndpointCaps(auto).files).toBeTrue();
  noteEndpointUnsupported(repos, p.id, "files");
  expect(effectiveEndpointCaps(auto).files).toBeFalse();
  expect(detectedEndpointCaps({ ...auto, baseUrl: native + "/" }).files).toBeFalse();
  expect(detectedEndpointCaps({ ...auto, baseUrl: "https://other.test" })).toEqual({});
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now + 86_400_001);
  try { expect(detectedEndpointCaps(auto)).toEqual({}); } finally { clock.mockRestore(); }
  noteEndpointUnsupported(repos, p.id, "files");
  providers.upsert({ ...gateway, baseUrl: "https://other.test" });
  expect(detectedEndpointCaps(auto)).toEqual({});
  const provider = providers.upsert({ ...gateway, protocol: "openai", endpointCaps: { decisions: false } });
  const decisions = new DecisionClient({ llm: new LlmRegistry(repos, silentLog),
    resolveTarget: () => ({ provider, modelId: "gpt-6-luna", timeoutMs: 1000 }) });
  expect(decisions.hasNative()).toBeFalse();
});

test("a Files refusal at a model override never disables the provider address", async () => {
  const repos = freshRepos();
  using db = repos.db;
  const saved = repos.providers.upsert({ ...gateway, baseUrl: "https://default.test/v1", protocol: "openai-responses" });
  const modelId = "gpt-6.3-astra";
  repos.providers.upsertModel({ providerId: saved.id, modelId, displayName: "", enabled: true, supportsVision: null,
    baseUrl: "https://override.test/v1", protocol: null });
  repos.providers.assignSlot({ slot: "chat", modelId, providerId: saved.id, ...SLOT_DEFAULTS.chat });
  const llm = new LlmRegistry(repos, silentLog);
  llm.filesEndpointSupported = (id) => effectiveEndpointCaps(repos.providers.get(id)!).files ?? undefined;
  llm.onFilesUnsupported = (id) => noteEndpointUnsupported(repos, id, "files");
  const paths: string[] = [];
  globalThis.fetch = (async (url: string) => {
    paths.push(String(url));
    if (String(url).endsWith("/files")) return new Response(null, { status: 404 });
    return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  }) as typeof fetch;
  for (let i = 0; i < 2; i++) await llm.generate({ slot: "chat", purpose: "chat", sessionKey: "av", messages: [{ role: "user", content: [
    { type: "video", mimeType: "video/mp4", base64: Buffer.from("0000ftypisom").toString("base64") },
  ] }] });
  expect(paths.filter((url) => url.endsWith("/files"))).toEqual(["https://override.test/v1/files"]);
  expect(detectedEndpointCaps(saved)).toEqual({});
  expect(detectedEndpointCaps(llm.effectiveProvider(saved, modelId))).toEqual({ files: false });
});

test("Gemini batch probes skip unsupported saved models without charging or marking them as tested", async () => {
  const repos = freshRepos();
  using db = repos.db;
  repos.providers.upsert(gateway);
  const healthy = "gemini-4-carbon";
  const unsupported = ["gemini-4-live", "gemini-3.8-flash-tts", "gpt-6-luna", "omni-moderation-latest"];
  for (const modelId of [healthy, ...unsupported]) {
    repos.providers.upsertModel({ providerId: gateway.id, modelId, displayName: "", enabled: true,
      baseUrl: null, protocol: null, supportsVision: null });
  }
  const calls: string[] = [];
  const post = (path: string, body?: object) => {
    const url = new URL("http://localhost/api/providers/v27/models/" + path);
    return handleAdminApi(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), url, {
      repos, owners: { isOwner: () => false }, playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
      jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
      llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => {
        calls.push(modelId);
        return { providerId, modelId, ok: true, steps: [] };
      } },
    });
  };
  for (const id of unsupported) expect((await post(id + "/test")).status).toBe(400);
  const response = await post("probe-batch", { modelIds: [...unsupported, healthy], includeExpensive: true });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ results: [
    ...unsupported.map((modelId) => ({ modelId, ok: false, mode: "unsupported", latencyMs: 0, reason: "unsupported_kind" })),
    { modelId: healthy, ok: true, mode: "live" },
  ] });
  expect(calls).toEqual([healthy]);
  for (const id of unsupported) expect(repos.providers.getModel(gateway.id, id)?.lastProbedAt).toBeNull();
  expect(repos.usage.countPurpose("probe", 0).calls).toBe(0);
});

test("model inputs and testability follow the effective protocol", () => {
  for (const [id, kind, vision, audioIn, videoIn, mode] of [
    ["gemini-4-helium", "chat", true, false, false, "live"],
    ["gemini-3-pro-image", "image", true, false, false, "live"],
    ["gemini-nano-banana-3", "image", true, false, false, "live"],
    ["lyria-3.5", "music", true, false, false, "presence"],
    ["lyria-4", "music", false, true, false, "presence"],
    ["gemini-omni-1.2-flash", "video", true, false, true, "presence"],
    ["gpt-6-luna", "decision", true, false, false, "live"],
    ["gpt-6.2-sol", "chat", true, false, false, "live"],
    ["gpt-6.3-astra", "chat", true, true, true, "live"],
    ["gpt-image-2", "image", true, false, false, "live"],
    ["omni-moderation-latest", "moderation", true, false, false, "none"],
    ["gemini-4-live", "realtime", true, true, true, "none"],
    ["gemini-4-live-translate", "realtime", false, true, false, "none"],
  ] as const) {
    const protocol = /^(gpt|omni)/.test(id) ? "openai-responses" : "gemini";
    const caps = modelCapabilities({ id: "p", protocol }, id);
    expect(caps, id).toMatchObject({ kind, vision, audioIn, videoIn });
    expect(modelTestMode(caps.kind, protocol)).toBe(mode);
  }
  expect(modelTestMode("tts", "gemini")).toBe("none");
  expect(modelTestMode("tts", "openai")).toBe("live");
});
