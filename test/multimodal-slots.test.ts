import { afterEach, expect, test } from "bun:test";
import { InboundPipeline } from "../src/agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { InboundAttachment, OutboundMedia } from "../src/channels/types";
import { SLOT_DEFAULTS } from "../src/config";
import { MULTIMODAL_SLOTS, type MultimodalSlotName } from "../src/db/repo/providers";
import { joinUrl, setLlmEgress } from "../src/llm/adapters/http";
import { MAX_TRANSCRIPTION_BYTES, mediaKindOf, MultimodalClient } from "../src/llm/multimodal";
import { BudgetExhaustedError, BudgetService } from "../src/llm/budget";
import { LlmRegistry } from "../src/llm/registry";
import { messageTextOf } from "../src/llm/types";
import { MemoryIndexer, searchMemoriesHybrid } from "../src/memory/search";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { createToolExecutor } from "../src/tools";
import { ToolError } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { WebAdminServer } from "../src/web-admin";
import { ProxyRouter } from "../src/web/proxy-router";
import { FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, inbound, makePort, OWNER_ID, makeServices, silentLog, TEST_KEY, TEST_KEYS, toolCtx } from "./helpers";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const API_KEY = "multimodal-test-secret-472";
const AUDIO = new Uint8Array([1, 2, 3, 4]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGE_DATA = Buffer.from(PNG).toString("base64");

function fixture() {
  const repos = freshRepos();
  cleanups.push(() => repos.db.close());
  const seen: Array<{ path: string; headers: Headers; body: unknown }> = [];
  const mock = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = req.method === "GET" ? null
        : req.headers.get("content-type")?.startsWith("multipart/form-data") ? await req.formData() : await req.json();
      seen.push({ path, headers: req.headers, body });
      if (path === "/v1/audio/speech" && (body as { model?: string }).model === "rate-limited"
        && req.headers.get("authorization") === "Bearer " + API_KEY) return new Response(null, { status: 429 });
      // A speech service with voices of its own that answers MP3 only (Edge speech behind an OpenAI-shaped route).
      if (path === "/edge/v1/audio/speech") {
        const { voice, response_format: format } = body as { voice?: string; response_format?: string };
        return voice === "zh-CN-XiaoxiaoNeural" && format === "mp3" ? new Response(AUDIO, { headers: { "content-type": "audio/mpeg" } }) : Response.json({ error: { code: "INVALID_REQUEST" } }, { status: 400 });
      }
      switch (path) {
        case "/v1/audio/transcriptions": return Response.json({ text: `你好，语音已转写 ${API_KEY}` });
        case "/v1/audio/speech": return new Response(AUDIO, { headers: { "content-type": "audio/ogg" } });
        case "/v1/images/generations":
          return (body as { model: string }).model === "url-image"
            ? Response.json({ data: [{ url: new URL("/private.png", req.url).href }] })
            : Response.json({ data: [{ b64_json: IMAGE_DATA, revised_prompt: "A blue circle" }] });
        case "/v1/embeddings":
          if ((body as { model: string }).model === "limited") return new Response(null, { status: 429, headers: { "retry-after": "600" } });
          return (body as { model: string }).model === "failing"
            ? new Response(API_KEY, { status: 503 })
            : Response.json({ data: [{ embedding: [1, 0, 0.5] }], usage: { prompt_tokens: 9 } });
        case "/v1beta/models/asr:generateContent":
          return Response.json({ candidates: [{ content: { parts: [{ thought: true, text: "hidden" }, { text: "录音内容" }] } }] });
        case "/v1beta/models/visual:generateContent":
          return Response.json({ candidates: [{ content: { parts: [{ thought: true, inlineData: { data: "ignored" } }, { inlineData: { data: IMAGE_DATA, mimeType: "image/png" } }] } }] });
        case "/v1beta/models/imagen-test:predict":
          return Response.json({ predictions: [{ bytesBase64Encoded: IMAGE_DATA }] });
        case "/v1beta/models/vectors:embedContent":
          return Response.json({ embedding: { values: [0, 0.25, 1] } });
        default: return new Response(null, { status: 404 });
      }
    },
  });
  cleanups.push(() => mock.stop(true));
  repos.providers.upsert({ id: "gateway", protocol: "openai", baseUrl: `${mock.url}v1`, apiKey: API_KEY, enabled: true, extraHeaders: { "x-vendor": "configured" } });
  repos.providers.upsert({ id: "google", protocol: "gemini", baseUrl: `${mock.url}v1beta`, apiKey: API_KEY, enabled: true, extraHeaders: {} });
  const clock = { now: Date.now() };
  const llm = new LlmRegistry(repos, silentLog, () => clock.now);
  const warnings: Array<{ message: string; data: unknown }> = [];
  const multimodal = new MultimodalClient(llm, repos, { warn: (message: string, data?: unknown) => { warnings.push({ message, data }); } });
  const assign = (slot: MultimodalSlotName, modelId: string = slot, providerId = "gateway") =>
    repos.providers.assignSlot({ slot, providerId, modelId, ...SLOT_DEFAULTS[slot] });
  return { repos, mock, seen, assign, llm, multimodal, warnings, clock };
}

test("OpenAI-compatible slots use provider auth and the multipart, speech, image and embeddings endpoints", async () => {
  const { assign, multimodal, seen, repos } = fixture();
  for (const slot of MULTIMODAL_SLOTS) assign(slot);
  const transcript = await multimodal.transcribe(AUDIO, { mime: "audio/ogg", filename: "memo.ogg" });
  const speech = await multimodal.synthesize("Read aloud", { voice: "nova", format: "opus" });
  const image = await multimodal.generateImage("Circle", { size: "1024x1024", quality: "high" });
  expect(transcript?.text ?? "").toContain("你好，语音已转写");
  expect(transcript?.text ?? "").not.toContain(API_KEY);
  expect(transcript?.latencyMs).toBeGreaterThanOrEqual(0);
  expect(speech).toEqual({ bytes: AUDIO, mime: "audio/ogg", extension: "ogg" });
  expect(image.bytes).toEqual(Buffer.from(PNG));
  expect(image).toMatchObject({ mime: "image/png", revisedPrompt: "A blue circle" });
  expect(await multimodal.embed("Semantic query")).toEqual(new Float32Array([1, 0, 0.5]));
  expect(seen.map(({ path }) => path)).toEqual(["/v1/audio/transcriptions", "/v1/audio/speech", "/v1/images/generations", "/v1/embeddings"]);
  const multipart = seen[0]!.body as FormData;
  const file = multipart.get("file") as File;
  expect(multipart.get("model")).toBe("stt");
  expect(file).toMatchObject({ name: "memo.ogg", type: "audio/ogg" });
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(AUDIO);
  expect(seen[1]!.body).toEqual({ model: "tts", input: "Read aloud", voice: "nova", response_format: "opus" });
  expect(seen[2]!.body).toMatchObject({ model: "image", prompt: "Circle", size: "1024x1024", quality: "high", response_format: "b64_json" });
  expect(seen[3]!.body).toEqual({ model: "embedding", input: "Semantic query" });
  expect(seen.every(({ headers }) => headers.get("authorization") === `Bearer ${API_KEY}` && headers.get("x-vendor") === "configured")).toBe(true);
  expect(repos.usage.summarize(0).bySlot.find((x) => x.slot === "embedding")).toMatchObject({ calls: 1, failures: 0, inputTokens: 9 });
  // A speech endpoint reports no usage: the text spoken is counted, so speech adds to the daily budgets.
  expect(repos.usage.summarize(0).bySlot.find((x) => x.slot === "tts")).toMatchObject({ calls: 1, failures: 0, inputTokens: 3 });
  const lastSpeechCost = () => (repos.db.query("SELECT cost_micro_usd AS cost FROM usage_events WHERE slot = 'tts' ORDER BY rowid DESC LIMIT 1").get() as { cost: number | null }).cost;
  expect(lastSpeechCost()).toBeNull();
  // DU-91: a speech model priced per million characters costs what it read aloud ("Read aloud": 10 characters at $16 per million).
  repos.providers.upsertModel({ providerId: "gateway", modelId: "tts", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, kind: "tts", pricePerMChars: 16 });
  await multimodal.synthesize("Read aloud", { voice: "nova", format: "opus" });
  expect(lastSpeechCost()).toBe(160);
  // A price per character wins over a token price; characters are counted, not UTF-16 units.
  repos.providers.upsertModel({ ...repos.providers.getModel("gateway", "tts")!, priceIn: 1000, pricePerMChars: 1_000_000 });
  await multimodal.synthesize("你好😀", { voice: "nova", format: "opus" });
  expect(lastSpeechCost()).toBe(3_000_000);

  assign("image", "gpt-image-2");
  await multimodal.generateImage("Circle");
  expect(seen.at(-1)!.body).not.toHaveProperty("response_format");
  assign("image", "url-image");
  await expect(multimodal.generateImage("Circle")).rejects.toThrow(ToolError);
  expect(seen.at(-1)!.path).toBe("/v1/images/generations");
});

test("Gemini sends inline audio, parses generated images, and uses embedContent", async () => {
  const { assign, multimodal, seen } = fixture();
  assign("stt", "models/asr", "google");
  assign("image", "visual", "google");
  assign("embedding", "vectors", "google");
  expect(await multimodal.transcribe(AUDIO, { filename: "recording.wav" })).toMatchObject({ text: "录音内容" });
  expect(await multimodal.generateImage("A circle")).toMatchObject({ bytes: Buffer.from(PNG), transport: "generateContent" });
  expect(await multimodal.embed("vector input")).toEqual(new Float32Array([0, 0.25, 1]));
  expect(seen[0]!.body).toMatchObject({
    contents: [{ parts: [expect.any(Object), { inlineData: { mimeType: "audio/wav", data: Buffer.from(AUDIO).toString("base64") } }] }],
  });
  expect(seen[1]!.path).toBe("/v1beta/interactions");
  expect(seen[2]!.body).toMatchObject({ generationConfig: { responseModalities: ["TEXT", "IMAGE"] } });
  expect(seen[3]!.body).toEqual({ content: { parts: [{ text: "vector input" }] } });
  expect(seen.every(({ headers }) => headers.get("x-goog-api-key") === API_KEY && !headers.has("authorization"))).toBe(true);
  assign("image", "imagen-test", "google");
  expect((await multimodal.generateImage("A circle")).mime).toBe("image/png");
  expect(seen.at(-1)!.path).toBe("/v1beta/models/imagen-test:predict");
});

test("image URL downloads use the provider's proxy and omit provider credentials", async () => {
  const { assign, multimodal } = fixture();
  const requests: { url: string; headers: Headers }[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      requests.push({ url: req.url, headers: new Headers(req.headers) });
      if (req.method === "POST") return Response.json({ data: [{ url: "http://8.8.8.8/generated.png?signature=test" }] });
      return new Response(PNG);
    },
  });
  cleanups.push(() => proxy.stop(true), () => setLlmEgress(null));
  const routed: (string | undefined)[] = [];
  setLlmEgress((id) => {
    routed.push(id);
    return { proxy: { url: proxy.url.href, respectNoProxy: false } };
  });
  assign("image");
  const image = await multimodal.generateImage("Circle");
  expect(image.mime).toBe("image/png");
  expect(new Uint8Array(image.bytes)).toEqual(PNG);
  expect(routed).toEqual(["gateway", "gateway"]);
  expect(requests).toHaveLength(2);
  expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
  expect(requests[1]!.url).toContain("/generated.png?signature=test");
  expect(requests[1]!.headers.has("authorization")).toBe(false);
  expect(requests[1]!.headers.has("x-vendor")).toBe(false);
});

test("unassigned slots and failed egress degrade safely", async () => {
  const { assign, multimodal, seen, repos, warnings } = fixture();
  expect(await multimodal.transcribe(AUDIO, {})).toBeNull();
  expect(await multimodal.embed("query")).toBeNull();
  await expect(multimodal.synthesize("test")).rejects.toThrow(ToolError);
  await expect(multimodal.generateImage("test")).rejects.toThrow(ToolError);
  expect(seen).toHaveLength(0);

  assign("embedding", "failing");
  expect(await multimodal.embed("query")).toBeNull();
  // A server error is tried once more before the model rests.
  expect(repos.usage.summarize(0).bySlot[0]).toMatchObject({ calls: 2, failures: 2 });
  // The log says which model and why (a status), never the body of the refusal, which quoted the key here.
  expect(warnings).toHaveLength(1);
  expect(warnings[0]!.data).toEqual({ model: "gateway/failing", reason: "The model request failed (HTTP 503)." });
  expect(JSON.stringify(warnings)).not.toContain(API_KEY);
  const settings = new RuntimeSettings(repos.settings);
  settings.update({ proxyRouting: { ...settings.values.proxyRouting, providers: { gateway: "proxy" } } });
  const router = new ProxyRouter({ settings });
  await router.start();
  setLlmEgress((id) => router.fetchOptions("llm", id ? settings.values.proxyRouting.providers[id] : undefined));
  cleanups.push(async () => { setLlmEgress(null); await router.stop(); });
  assign("embedding");
  expect(await multimodal.embed("blocked")).toBeNull();
  // Still only the two attempts of the failing model above: the blocked request never left.
  expect(seen).toHaveLength(2);
});

test("an embedding model rests as long as its provider asked", async () => {
  const { assign, multimodal, llm, seen, warnings, clock } = fixture();
  assign("embedding", "limited");
  const target = llm.resolve("embedding")!;
  expect(await multimodal.embed("query")).toBeNull();
  // A refusal for rate is not tried again at once.
  expect(seen).toHaveLength(1);
  expect(warnings[0]!.data).toMatchObject({ model: "gateway/limited", retryAfterSec: 600 });
  // Past the fixed minute the model still rests; past the ten minutes named (and a margin) it is asked again.
  clock.now += 5 * 60_000;
  expect(llm.isCooling(target)).toBe(true);
  clock.now += 6 * 60_000;
  expect(llm.isCooling(target)).toBe(false);
});

test("an authorized turn transcribes incoming and replied audio, skips oversize and redacts", async () => {
  const { assign, multimodal, repos, seen } = fixture();
  const { port, channels } = makePort(repos);
  const admins = new AdminCache(channels, silentLog);
  const services = makeServices(repos, port, { admins, multimodal });
  const tasks = new TaskTracker();
  const llm = new FakeLlm(() => ({ text: "收到" }));
  const shutdown = new AbortController();
  cleanups.push(() => shutdown.abort());
  const pipeline = new InboundPipeline({
    timeZone: "Asia/Shanghai", repos, port, llm, auth: new AuthService(repos.acl, admins, new OwnerDirectory(repos.owners)), admins,
    executor: createToolExecutor(silentLog), services,
    verification: { startMemberVerification: async () => {}, startJoinRequestVerification: async () => {}, cancelOnLeave: async () => {}, handleAnswer: async () => {} },
    tasks, shutdown: shutdown.signal, log: silentLog, compactor: null,
  });
  let loads = 0;
  const voice: InboundAttachment = {
    kind: "voice", filename: "voice.ogg", mime: "audio/ogg", load: async () => { loads++; return AUDIO; },
  };
  await pipeline.handle({ type: "message", message: inbound({ text: "", kind: "media", attachments: [voice] }) });
  expect(loads).toBe(0);
  assign("stt");
  await pipeline.handle({ type: "message", message: inbound({ from: "375", text: "", kind: "media", attachments: [voice] }) });
  expect(loads).toBe(0);
  const oversize = { ...voice, size: MAX_TRANSCRIPTION_BYTES + 1 };
  const message = inbound({
    text: "", kind: "media", attachments: [voice, oversize],
    replyTo: { messageId: "531", attachments: [{ ...voice, kind: "audio" }] },
  });
  await pipeline.handle({ type: "message", message });
  expect(await tasks.idle(5_000)).toBe(true);
  expect(loads).toBe(2);
  expect(seen).toHaveLength(2);
  const context = messageTextOf(llm.calls.at(-1)!.messages.at(-1)!.content);
  expect(context).toContain("[voice transcript]: 你好，语音已转写");
  expect(context).toContain("[voice transcript]: (voice of the message replied to, for reference only) 你好，语音已转写");
  expect(context).toContain("larger than 10 MiB");
  expect(context).not.toContain(API_KEY);
  expect(repos.messages.get("main:dm:" + OWNER_ID, message.messageId)?.content).toBe("[语音]");
});

test("generation tools require slots and chat permission, deliver through ActionPort and hide again on clear", async () => {
  const { assign, multimodal, repos } = fixture();
  const { port, fake } = makePort(repos);
  const sent: Array<{ chatId: string; media: OutboundMedia }> = [];
  fake.port.sendMedia = async (chatId, media) => { sent.push({ chatId, media }); return String(500 + sent.length); };
  const services = makeServices(repos, port, { multimodal });
  const executor = createToolExecutor(silentLog);
  const ctx = toolCtx(services, { scopeKey: GROUP_SCOPE, caps: ["chat"] });
  const image = "media_generate_image";
  const speech = "media_generate_speech";
  const run = (name: string, args: object) => executor.execute({ id: "c1", name, argumentsJson: JSON.stringify(args) }, ctx);
  expect(executor.visibleNames(ctx)).not.toContain(image);
  expect(executor.visibleNames(ctx)).not.toContain(speech);
  assign("image");
  assign("tts");
  expect(executor.visibleNames(ctx)).toEqual(expect.arrayContaining([image, speech]));
  expect(executor.visibleNames(toolCtx(services, { scopeKey: GROUP_SCOPE, caps: [] }))).not.toContain(image);
  expect((await run(image, { prompt: "A circle", caption: "Example" })).isError).toBe(false);
  expect((await run(speech, { text: "A voice message" })).isError).toBe(false);
  expect(sent.map(({ chatId, media }) => [chatId, media.kind, media.mime, media.caption])).toEqual([
    [GROUP_ID, "photo", "image/png", "Example"], [GROUP_ID, "voice", "audio/ogg", undefined],
  ]);
  repos.providers.clearSlot("tts");
  expect(executor.visibleNames(ctx)).not.toContain(speech);
  expect((await run(speech, { text: "Blocked" })).isError).toBe(true);
  expect(sent).toHaveLength(2);
});

test("a backup embedding model has its own index key and cannot answer a request pinned to the primary", async () => {
  const { repos, multimodal, llm, seen } = fixture();
  repos.providers.assignSlot({
    slot: "embedding", providerId: "gateway", modelId: "failing", ...SLOT_DEFAULTS.embedding,
    fallbacks: [{ providerId: "google", modelId: "vectors" }],
  });
  const pinned = multimodal.memoryEmbedder()!;
  expect(await pinned.embed("index")).toBeNull();
  const backup = multimodal.memoryEmbedder()!;
  expect(backup.model).not.toBe(pinned.model);
  expect(await backup.embed("index")).toEqual(new Float32Array([0, 0.25, 1]));
  expect(seen.map((r) => r.path)).toEqual(["/v1/embeddings", "/v1/embeddings", "/v1beta/models/vectors:embedContent"]);
  llm.clearCooldown("gateway");
  expect(multimodal.memoryEmbedder()!.model).toBe(pinned.model);
  expect(await multimodal.embed("probe")).toEqual(new Float32Array([0, 0.25, 1]));
});

test("media uses the common key rotation and checks the caller's budget before sending", async () => {
  const { repos, assign, llm, multimodal, seen } = fixture();
  repos.providers.upsert({ ...repos.providers.get("gateway")!, apiKeys: [API_KEY + "-spare"] });
  assign("tts", "rate-limited");
  const subject = { scopeKey: GROUP_SCOPE, callerKey: "alpha:user:42" };
  await multimodal.synthesize("read this", { subject });
  expect(seen).toHaveLength(2);
  expect(llm.keyCooldowns()[0]?.resting).toBe(1);
  expect(repos.db.query("SELECT scope_key, caller_key FROM usage_events WHERE slot = 'tts'").get())
    .toEqual({ scope_key: subject.scopeKey, caller_key: subject.callerKey });
  const settings = { ...new RuntimeSettings(repos.settings).values, budgetMemberDailyTokens: 1 };
  llm.budget = new BudgetService({ usage: repos.usage, settings: () => settings, timeZone: "UTC" });
  repos.usage.record({ slot: "chat", providerId: "gateway", modelId: "mock", inputTokens: 1, ...subject });
  await expect(multimodal.synthesize("stop", { subject })).rejects.toThrow(BudgetExhaustedError);
  expect(seen).toHaveLength(2);
});

test("the active embedding slot indexes old facts and updates hybrid recall after reassignment", async () => {
  const { assign, multimodal, repos, seen } = fixture();
  const memory = repos.memories.save({ scopeKey: GROUP_SCOPE, fact: "Conference location", createdBy: OWNER_ID, targetUserId: null });
  const signal = new AbortController().signal;
  const current = () => multimodal.memoryEmbedder(signal);
  const tasks = new TaskTracker();
  const indexer = new MemoryIndexer({ repos, embedder: current, scrub: (text) => text, tasks, signal });
  indexer.tick();
  expect(await tasks.idle(5_000)).toBe(true);
  expect(seen).toHaveLength(0);
  assign("embedding");
  const openai = current()!;
  indexer.tick();
  expect(await tasks.idle(5_000)).toBe(true);
  // Automatic recall (`related`): the question shares no word with the fact, so only the vectors can find it.
  const recall = { scopeKey: GROUP_SCOPE, query: "Where is the venue?", related: true };
  expect(await searchMemoriesHybrid(repos, { ...recall, ...openai })).toEqual([memory]);
  assign("embedding", "vectors", "google");
  const gemini = current()!;
  // Vectors of another model are never compared: nothing is found until the new model has indexed the fact.
  expect(await searchMemoriesHybrid(repos, { ...recall, ...gemini })).toEqual([]);
  indexer.tick();
  expect(await tasks.idle(5_000)).toBe(true);
  expect(await searchMemoriesHybrid(repos, { ...recall, ...gemini })).toEqual([memory]);
  expect(repos.memories.hasEmbeddings(GROUP_SCOPE, openai.model, Date.now())).toBe(false);
});

test("the authenticated Web Admin API assigns and clears multimodal slots and probes supported endpoints", async () => {
  const { llm, multimodal, repos } = fixture();
  const { owners, jobs } = makeServices(repos, makePort(repos).port);
  const username = "admin";
  const password = "test-only multimodal password";
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({
    username, passwordHash: await Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 }),
    bootstrapTokenHash: null, mustSetup: false,
  });
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, llm, multimodal, owners, jobs, playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
  }, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS });
  server.start();
  cleanups.push(() => server.stop());
  const base = `http://127.0.0.1:${server.port}/api/`;
  const login = await fetch(base + "auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }),
  });
  expect(login.status).toBe(200);
  const { csrfToken } = await login.json() as { csrfToken: string };
  const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0]!, "x-csrf-token": csrfToken };
  for (const slot of MULTIMODAL_SLOTS) {
    const url = base + "llm/slots/" + slot;
    const saved = await fetch(url, {
      method: "PUT", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ providerId: "gateway", modelId: slot }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ slot, providerId: "gateway", modelId: slot });
    const probe = await fetch(url + "/test", { method: "POST", headers });
    if (slot === "music" || slot === "video") {
      expect(probe.status).toBe(400);
      expect(await probe.json()).toMatchObject({ error: expect.stringContaining(slot) });
    } else expect(probe.status).toBe(200);
  }
  // DU-98: a slot takes only a model of its kind. A known name of another kind is refused, an unknown name is let through,
  // and a kind the operator stated wins over the name.
  const put = (slot: string, body: object) => fetch(base + "llm/slots/" + slot, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  for (const [slot, modelId, wrong] of [["music", "lyria-4", "gemini-omni-1.2"], ["video", "gemini-omni-1.2", "lyria-4"]] as const) {
    const valid = { providerId: "gateway", modelId, ...SLOT_DEFAULTS[slot] };
    expect((await put(slot, valid)).status).toBe(200);
    for (const bad of [wrong, "claude-sonnet-4-6", "dall-e-3"]) {
      const refused = await put(slot, { ...valid, modelId: bad });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ code: "MODEL_KIND", field: "providerId" });
    }
    expect((await put(slot, { ...valid, fallbacks: [{ providerId: "gateway", modelId: wrong }] })).status).toBe(400);
    expect(repos.providers.getSlot(slot)).toMatchObject(valid);
  }
  for (const modelId of ["text-embedding-3-small", "whisper-1", "claude-sonnet-4-6"]) {
    const refused = await put("tts", { providerId: "gateway", modelId });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "MODEL_KIND", field: "providerId" });
  }
  // The error names the kinds in words, not as their ids.
  const worded = await (await fetch(base + "llm/slots/tts", {
    method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ providerId: "gateway", modelId: "whisper-1" }),
  })).json() as { error: string };
  expect(worded.error).toContain("gateway/whisper-1 是语音转文字模型，这里只接受文字转语音模型");
  // A slot set up before kinds existed keeps its model when its other settings change; only a new model is judged.
  repos.providers.assignSlot({ slot: "tts", providerId: "gateway", modelId: "claude-sonnet-4-6", ...SLOT_DEFAULTS.tts });
  expect((await put("tts", { providerId: "gateway", modelId: "claude-sonnet-4-6", timeoutMs: 45_000 })).status).toBe(200);
  expect((await put("tts", { providerId: "gateway", modelId: "claude-sonnet-4-6", fallbacks: [{ providerId: "gateway", modelId: "whisper-1" }] })).status).toBe(400);
  expect((await put("chat", { providerId: "gateway", modelId: "claude-sonnet-4-6", fallbacks: [{ providerId: "gateway", modelId: "tts-1" }] })).status).toBe(400);
  expect((await put("chat", { providerId: "gateway", modelId: "dall-e-3" })).status).toBe(400);
  expect((await put("tts", { providerId: "gateway", modelId: "house-model" })).status).toBe(200);
  const stated = await fetch(base + "providers/gateway/models", {
    method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ modelId: "house-model", kind: "embedding", pricePerMChars: 12.5 }),
  });
  expect(stated.status).toBe(200);
  expect(repos.providers.getModel("gateway", "house-model")).toMatchObject({ kind: "embedding", pricePerMChars: 12.5 });
  // The tts slot holds house-model now: once it moves to another model, house-model (stated: embedding) cannot come back.
  expect((await put("tts", { providerId: "gateway", modelId: "tts" })).status).toBe(200);
  expect((await put("tts", { providerId: "gateway", modelId: "house-model" })).status).toBe(400);
  expect((await put("embedding", { providerId: "gateway", modelId: "house-model" })).status).toBe(200);
  expect((await put("embedding", { providerId: "gateway", modelId: "embedding" })).status).toBe(200);
  // A conversation answers with a chat model.
  const group = repos.settings.ensureChat({ instanceId: "main", platform: "fake", chatId: "-100777", chatType: "group", title: "Kinds" });
  const conversation = (modelId: string) => fetch(base + "chats/" + encodeURIComponent(group.scopeKey) + "/conversation", {
    method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ modelOverride: { providerId: "gateway", modelId } }),
  });
  const wrongOverride = await conversation("tts-1");
  expect(wrongOverride.status).toBe(400);
  expect(await wrongOverride.json()).toMatchObject({ code: "MODEL_KIND", field: "modelOverride" });
  expect((await conversation("claude-sonnet-4-6")).status).toBe(200);
  const badKind = await fetch(base + "providers/gateway/models", {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ modelId: "house-model", kind: "bogus" }),
  });
  expect(badKind.status).toBe(400);
  const list = async () => (await (await fetch(base + "llm/slots", { headers })).json()) as { slots: { slot: string }[] };
  expect((await list()).slots.map((slot) => slot.slot)).toEqual(expect.arrayContaining([...MULTIMODAL_SLOTS]));
  for (const slot of MULTIMODAL_SLOTS) {
    const url = base + "llm/slots/" + slot;
    expect((await fetch(url, { method: "DELETE", headers: { cookie: headers.cookie } })).status).toBe(403);
    expect(await (await fetch(url, { method: "DELETE", headers })).json()).toEqual({ cleared: true });
    expect(multimodal.configured(slot)).toBe(false);
  }
  expect((await list()).slots).toEqual([]);
  expect((await fetch(base + "llm/slots/chat", { method: "DELETE", headers })).status).toBe(400);
});

test("a speech service with its own voices and MP3 only is asked again in a form it has", async () => {
  const { repos, mock, seen, llm, assign } = fixture();
  // The whole address of the endpoint was pasted as the base address: the tail is not repeated.
  repos.providers.upsert({ id: "edge", protocol: "openai", baseUrl: `${mock.url}edge/v1/audio/speech`, apiKey: API_KEY, enabled: true, extraHeaders: {} });
  assign("tts", "tts-1-hd", "edge");
  let voice = "";
  const multimodal = new MultimodalClient(llm, repos, undefined, { voice: () => voice });
  const speechCalls = () => seen.filter(({ path }) => path === "/edge/v1/audio/speech").map(({ body }) => body as { voice: string; response_format: string });

  // No voice of the service's own is set: every form is refused, and the error names the voice that was asked for.
  const refusal = await multimodal.synthesize("Read aloud", { format: "opus" }).catch((err: unknown) => err);
  expect(refusal).toBeInstanceOf(ToolError);
  expect((refusal as ToolError).msg).toMatchObject({ key: "llm.media.speechRefused", params: { status: 400, voice: "alloy" } });
  expect(speechCalls().map((b) => [b.voice, b.response_format])).toEqual([["alloy", "opus"], ["alloy", "mp3"]]);

  voice = "zh-CN-XiaoxiaoNeural";
  seen.length = 0;
  expect(await multimodal.synthesize("Read aloud", { format: "opus" })).toEqual({ bytes: AUDIO, mime: "audio/mpeg", extension: "mp3" });
  expect(speechCalls().map((b) => b.response_format)).toEqual(["opus", "mp3"]);
  // It is remembered that this model answers MP3 only; a voice the service does not know falls back to the operator's.
  seen.length = 0;
  expect((await multimodal.synthesize("Read aloud", { format: "opus", voice: "nova" })).extension).toBe("mp3");
  expect(speechCalls().map((b) => [b.voice, b.response_format])).toEqual([["nova", "mp3"], ["zh-CN-XiaoxiaoNeural", "mp3"]]);

  // The test of a model row reaches the speech endpoint, whatever slot uses the model.
  seen.length = 0;
  repos.providers.clearSlot("tts");
  expect(await multimodal.probe("tts", undefined, { providerId: "edge", modelId: "tts-1-hd" })).toMatchObject({ ok: true });
  expect(seen.map(({ path }) => path)).toEqual(["/edge/v1/audio/speech"]);
});

test("what a model is for is read from its name, and an endpoint pasted as the base address is not repeated", () => {
  expect(["tts-1-hd", "gpt-4o-mini-tts", "whisper-1", "gpt-4o-transcribe", "text-embedding-3-small", "bge-m3", "gpt-image-1", "imagen-4", "gpt-4o", "claude-sonnet-4", "gemini-2.5-flash"].map(mediaKindOf))
    .toEqual(["tts", "tts", "stt", "stt", "embedding", "embedding", "image", "image", null, null, null]);
  expect(joinUrl("https://a.test/v1/", "/chat/completions")).toBe("https://a.test/v1/chat/completions");
  expect(joinUrl("https://a.test/v1/chat/completions", "chat/completions")).toBe("https://a.test/v1/chat/completions");
  expect(joinUrl("https://a.test/v1/audio/speech", "chat/completions")).toBe("https://a.test/v1/chat/completions");
  expect(joinUrl("https://a.test/v1/messages", "v1/messages")).toBe("https://a.test/v1/messages");
  expect(joinUrl("https://a.test/v1", "v1/models")).toBe("https://a.test/v1/models");
  expect(joinUrl("https://a.test", "v1/messages")).toBe("https://a.test/v1/messages");
  // A host is never taken for an endpoint or a version.
  expect(joinUrl("http://models", "chat/completions")).toBe("http://models/chat/completions");
  expect(joinUrl("http://v1", "v1/messages")).toBe("http://v1/v1/messages");
  expect(joinUrl("http://embeddings/v1/embeddings", "embeddings")).toBe("http://embeddings/v1/embeddings");
  expect(joinUrl("https://a.test/v1beta/models", "models/x:generateContent")).toBe("https://a.test/v1beta/models/x:generateContent");
});
