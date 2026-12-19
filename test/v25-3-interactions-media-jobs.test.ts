import { afterEach, expect, test } from "bun:test";
import { MEDIA_CANCEL_ACTION, MediaJobManager, mediaJobsFor, mediaSessionReplyAnnotation } from "../src/agent/media-jobs";
import type { OutboundMedia } from "../src/channels/types";
import { SLOT_DEFAULTS } from "../src/config";
import { ActionTokenStore } from "../src/format/action-tokens";
import { t } from "../src/i18n";
import { setLlmEgress } from "../src/llm/adapters/http";
import { BudgetExhaustedError, BudgetService } from "../src/llm/budget";
import { detectedEndpointCaps } from "../src/llm/endpoint-caps";
import { geminiBetaUrl, requestInteraction } from "../src/llm/interactions";
import { MultimodalClient } from "../src/llm/multimodal";
import { LlmRegistry } from "../src/llm/registry";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/settings";
import { mediaGenerateImage } from "../src/tools/media";
import { ToolError } from "../src/tools/types";
import { freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_DM, OWNER_ID, silentLog, toolCtx } from "./helpers";

const image = { mimeType: "image/png", base64: "iVBORw0KGgo=" } as const;
const modelId = "gemini-nano-banana-3";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  setLlmEgress(null);
  while (cleanup.length) await cleanup.pop()!();
});

function fixture(reply?: (path: string) => Response | Promise<Response>) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const seen: { path: string; body: unknown; key: string | null }[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push({ path, body: await req.json(), key: req.headers.get("x-goog-api-key") });
      if (reply) return reply(path);
      return Response.json({
        interaction_id: "turn-" + seen.length,
        outputs: [{ type: "thought", text: "hidden" }, { type: "text", text: "caption" }, { type: "image", data: image.base64 }],
        usage: { total_input_tokens: 11, total_output_tokens: 12, total_cached_tokens: 3 },
      });
    },
  });
  cleanup.push(() => proxy.stop(true));
  setLlmEgress((id) => {
    expect(id).toBe("google");
    return { proxy: { url: proxy.url.href, respectNoProxy: false } };
  });
  repos.providers.upsert({ id: "google", protocol: "gemini", enabled: true, baseUrl: "http://gateway.invalid/v1/", extraHeaders: {}, apiKey: "test" });
  repos.providers.assignSlot({ slot: "image", modelId, providerId: "google", ...SLOT_DEFAULTS.image });
  const llm = new LlmRegistry(repos, silentLog);
  const multimodal = new MultimodalClient(llm, repos);
  const { port, fake } = makePort(repos);
  const sent: OutboundMedia[] = [];
  fake.port.sendMedia = async (_, media) => String(700 + sent.push(media));
  const services = makeServices(repos, port, { multimodal, llm });
  const ctx = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "7" });
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const jobs = mediaJobsFor(repos);
  jobs.register(actions);
  return { repos, seen, sent, ctx, fake, services, llm, multimodal, actions, jobs, url: proxy.url };
}

test("operator-configured loopback gateways serve Interactions and generateContent directly", async () => {
  let supported = true;
  const { repos, multimodal, url, seen } = fixture((path) => {
    if (path.endsWith("/interactions")) {
      return supported ? Response.json({ outputs: [{ data: image.base64 }] }) : new Response(null, { status: 404 });
    }
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image.base64 } }] } }] });
  });
  setLlmEgress(null);
  repos.providers.upsert({ ...repos.providers.get("google")!, baseUrl: `${url}v1/` });
  expect((await multimodal.generateImage("first")).transport).toBe("interactions");
  supported = false;
  expect((await multimodal.generateImage("second")).transport).toBe("generateContent");
  expect(seen.map((r) => r.path)).toEqual(["/v1beta/interactions", "/v1beta/interactions", `/v1beta/models/${modelId}:generateContent`]);
  expect(seen.every((r) => r.key === "test")).toBe(true);
  for (const base of ["ftp://gateway", "http://user:pass@gateway", "http://gateway/v1?x=1", "https://gateway/#frag"]) {
    expect(() => geminiBetaUrl(base, "interactions")).toThrow("Invalid Gemini endpoint");
  }
});

test("Interactions normalizes v1beta, routes through provider egress, meters tokens and reads visible parts", async () => {
  for (const base of ["", "/v1/", "/v1beta", "/v1beta/interactions/", "/v1/models"]) {
    expect(geminiBetaUrl("https://gateway.example/api" + base, "interactions")).toBe("https://gateway.example/api/v1beta/interactions");
  }
  const { multimodal, repos, seen, llm } = fixture();
  const result = await multimodal.generateImage("draw", { referenceImages: [image], resolution: "4K", aspectRatio: "3:2" });
  expect(result).toMatchObject({ mime: image.mimeType, interactionId: "turn-1", revisedPrompt: "caption", modelId, providerId: "google", transport: "interactions" });
  expect(seen).toEqual([{ path: "/v1beta/interactions", key: "test", body: {
    model: modelId, input: [{ type: "text", text: "draw" }, { type: "image", data: image.base64, mime_type: image.mimeType }],
    response_modalities: ["text", "image"], generation_config: { image_config: { image_size: "4K", aspect_ratio: "3:2" } },
  } }]);
  expect(repos.usage.summarize(0).bySlot[0]).toMatchObject({ calls: 1, inputTokens: 11, outputTokens: 12 });
  await expect(multimodal.generateImage("draw", { referenceImages: Array(5).fill(image) })).rejects.toThrow("four");
  expect(seen).toHaveLength(1);
  const target = llm.resolve("image");
  target.provider.baseUrl = "https://generativelanguage.googleapis.com/v1";
  const audio = { type: "audio", data: "QQ==", mime_type: "audio/wav" } as const;
  const native = await requestInteraction(repos, target, {
    input: [audio], response_modalities: ["image"], imageConfig: { image_size: "2K" },
  }, async (_, body) => {
    expect(body).toMatchObject({ input: [audio], response_format: [{ type: "image", image_size: "2K" }] });
    return { id: "native", steps: [{ type: "model_output", content: [{ inline_data: { data: image.base64 } }] }] };
  });
  expect(native).toMatchObject({ interactionId: "native", bytes: Buffer.from(image.base64, "base64") });
});

for (const status of [404, 405, 501]) {
  test(`HTTP ${status} remembers the unsupported endpoint and replays the signed model image`, async () => {
    const { repos, ctx, seen } = fixture((path) => path.endsWith("/interactions") ? new Response(null, { status }) :
      Response.json({ candidates: [{ content: { parts: [{ thought: true, text: "secret" },
        { inlineData: { data: image.base64 }, thought_signature: "signed" }] } }], usageMetadata: { candidatesTokenCount: 8 } }));
    await mediaGenerateImage.execute({ prompt: "draw" }, ctx);
    const session = repos.mediaSessions.getByMessage(GROUP_SCOPE, "701")!;
    expect(session).toMatchObject({ transport: "generateContent", thoughtSignature: "signed" });
    expect(repos.providers.get("google")?.endpointCaps.interactions).toBeUndefined();
    expect(detectedEndpointCaps(repos.providers.get("google")!).interactions).toBe(false);
    const extra = { mimeType: "image/jpeg", base64: "/9j/" } as const;
    const references = status === 405 ? [] : status === 404 ? [extra] : [image, extra];
    ctx.turn = { triggerMessageId: "9", images: references.map((ref) => ({ type: "image", ...ref })) };
    await mediaGenerateImage.execute({ prompt: "edit", session_id: session.id, resolution: "1K" }, ctx);
    expect(seen.map((s) => s.path)).toEqual(["/v1beta/interactions", ...Array(2).fill(`/v1beta/models/${modelId}:generateContent`)]);
    expect(seen[2]!.body).toMatchObject({
      contents: [{ role: "model", parts: [{ inlineData: { data: image.base64 }, thoughtSignature: "signed" }] },
        { role: "user", parts: [{ text: "edit" }, ...references.map((ref) => ({ inlineData: { data: ref.base64 } }))] }],
      generationConfig: { imageConfig: { imageSize: "1K" } },
    });
    expect(repos.usage.summarize(0).bySlot[0]).toMatchObject({ calls: 2, outputTokens: 16 });
  });
}

test("after a cache miss, supplied images remain unsigned user input", async () => {
  const { repos, multimodal, seen } = fixture(() =>
    Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image.base64 } }] } }] }));
  const session = repos.mediaSessions.create({
    scopeKey: GROUP_SCOPE, ownerUserId: "7", messageId: "77", mediaKind: "image",
    providerId: "google", modelId, transport: "generateContent", thoughtSignature: "old",
  });
  const opts = { sessionId: session.id, scopeKey: GROUP_SCOPE, callerId: "7" };
  await expect(multimodal.generateImage("edit", { ...opts, callerId: "8", referenceImages: [image] })).rejects.toThrow("expired");
  await expect(multimodal.generateImage("edit", opts)).rejects.toThrow("original image");
  await multimodal.generateImage("edit", { ...opts, referenceImages: [image] });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.path).toEndWith(":generateContent");
  expect((seen[0]!.body as { contents: unknown }).contents).toEqual([
    { role: "user", parts: [{ text: "edit" }, { inlineData: { mimeType: image.mimeType, data: image.base64 } }] },
  ]);
});

test("delivered images branch within one chat, keep original bytes and refuse expired or disabled edit targets", async () => {
  const { repos, ctx, seen, sent, services, multimodal } = fixture();
  const run = (args: object) => mediaGenerateImage.execute(mediaGenerateImage.schema.parse(args), ctx);
  await run({ prompt: "first" });
  const root = repos.mediaSessions.getByMessage(GROUP_SCOPE, "701")!;
  expect(root).toMatchObject({ ownerUserId: "7", interactionId: "turn-1", parentId: null });
  expect(mediaSessionReplyAnnotation(repos, GROUP_SCOPE, "701", "7")).toContain(root.id);
  expect(mediaSessionReplyAnnotation(repos, OWNER_DM, "701", "7")).toBeNull();
  const edit = { prompt: "second", session_id: root.id, resolution: "4K", send_original: true };
  const missing = new ToolError("This image session is missing or expired in this conversation. Generate a fresh image.");
  for (const callerId of ["8", null, ""]) {
    expect(mediaSessionReplyAnnotation(repos, GROUP_SCOPE, "701", callerId)).toBeNull();
    const other = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId });
    await expect(mediaGenerateImage.execute(mediaGenerateImage.schema.parse(edit), other)).rejects.toThrow(missing);
  }
  await expect(multimodal.generateImage("edit", { scopeKey: GROUP_SCOPE, sessionId: root.id })).rejects.toThrow(missing);
  await expect(run({ ...edit, session_id: crypto.randomUUID() })).rejects.toThrow(missing);
  expect(seen).toHaveLength(1);
  await run(edit);
  await run({ ...edit, prompt: "branch" });
  for (const id of ["702", "703"]) expect(repos.mediaSessions.getByMessage(GROUP_SCOPE, id)?.parentId).toBe(root.id);
  expect(seen.slice(1).every(({ body }) => (body as { previous_interaction_id: string }).previous_interaction_id === "turn-1")).toBe(true);
  expect(sent.map((m) => m.kind)).toEqual(["photo", "document", "document"]);
  expect(Buffer.from(sent[1]!.bytes).toString("base64")).toBe(image.base64);
  await expect(mediaGenerateImage.execute(mediaGenerateImage.schema.parse(edit), toolCtx(services))).rejects.toThrow("conversation");
  const provider = repos.providers.get("google")!;
  repos.providers.upsert({ ...provider, enabled: false });
  await expect(run(edit)).rejects.toThrow("disabled");
  repos.providers.upsert(provider);
  repos.providers.upsertModel({ providerId: "google", modelId, enabled: false, kind: "image", displayName: "", baseUrl: null, protocol: null, supportsVision: null });
  await expect(run(edit)).rejects.toThrow("disabled");
  repos.providers.deleteModel("google", modelId);
  repos.providers.assignSlot({ slot: "image", providerId: "google", modelId: "another-image", ...SLOT_DEFAULTS.image });
  await expect(run(edit)).rejects.toThrow("unavailable");
  repos.db.query("UPDATE media_sessions SET expires_at=0 WHERE id=?").run(root.id);
  expect(mediaSessionReplyAnnotation(repos, GROUP_SCOPE, "701", "7")).toBeNull();
  await expect(multimodal.generateImage("again", { scopeKey: GROUP_SCOPE, callerId: "7", sessionId: root.id })).rejects.toThrow(missing);
  expect(seen).toHaveLength(3);
});

test("duplicate and global admission are synchronous, locks release and lifecycle is durable", async () => {
  const { jobs, ctx, services, repos } = fixture();
  const gate = Promise.withResolvers<number>();
  const run = (callerId: string, kind: "image" | "music" = "image") =>
    jobs.run(toolCtx(services, { scopeKey: GROUP_SCOPE, callerId }), kind, () => gate.promise, async (x) => x);
  const first = run(ctx.caller.id!);
  expect(repos.durableTasks.list({ kind: "media_job" })[0]?.status).toBe("queued");
  await expect(run("7")).rejects.toThrow("already");
  const second = run("7", "music");
  await expect(run("9")).rejects.toThrow("busy");
  gate.resolve(1);
  expect(await Promise.all([first, second])).toEqual([1, 1]);
  expect(await run("7")).toBe(1);
  for (const task of repos.durableTasks.list()) {
    expect(task.status).toBe("done");
    expect(task.steps).toEqual(["queued", "running", "postprocessing", "delivered"]);
  }
});

test("a denied cancel is localized and leaves the job and button live until delivery", async () => {
  const { jobs, ctx, actions, fake, repos } = fixture();
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  const pending = jobs.run(ctx, "image", () => { ready.resolve(); return finish.promise; }, async (v) => v);
  await ready.promise;
  const data = fake.sent[0]!.opts!.buttons![0]![0]!.data!;
  const token = actions.get(data)!;
  await token.run(ctx.scope, "unrelated");
  expect(fake.sent[1]!.text).toBe(t(ctx.services.port.localeOf(GROUP_SCOPE), "chat.action.denied"));
  expect(actions.get(data)).toBe(token);
  expect(repos.actionTokens.get(data)?.actionKind).toBe(MEDIA_CANCEL_ACTION);
  finish.resolve("delivered");
  expect(await pending).toBe("delivered");
  expect(actions.get(data)).toBeUndefined();
});

for (const by of ["7", OWNER_ID]) {
  test(`persisted cancel checks scope and starter or live owner (${by}) before aborting the fetch`, async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<Response>();
    const { repos, ctx, services, actions, fake, seen } = fixture(() => { started.resolve(); return finish.promise; });
    const pending = mediaGenerateImage.execute({ prompt: "private prompt" }, ctx);
    await started.promise;
    const data = fake.sent[0]!.opts!.buttons![0]![0]!.data!;
    expect(repos.actionTokens.get(data)?.actionKind).toBe(MEDIA_CANCEL_ACTION);
    const token = actions.get(data)!;
    const task = repos.durableTasks.list()[0]!;
    expect(JSON.stringify(task)).not.toContain("private prompt");
    await token.run(ctx.scope, "unrelated");
    await token.run(toolCtx(services).scope, OWNER_ID);
    expect(repos.durableTasks.get(task.id)?.status).toBe("running");
    await token.run(ctx.scope, by);
    await expect(pending).rejects.toThrow("cancelled");
    finish.resolve(new Response(null, { status: 503 }));
    expect(repos.actionTokens.get(data)).toBeNull();
    expect(repos.durableTasks.get(task.id)?.status).toBe("cancelled");
    expect(fake.callsOf("edit")).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });
}

test("channel failure cannot retry or bypass the daily cap, even in another chat or after restart", async () => {
  const { ctx, fake, services, repos, seen, llm } = fixture();
  fake.port.sendMedia = async () => { throw new Error("private provider text"); };
  await expect(mediaGenerateImage.execute({ prompt: "draw" }, ctx)).rejects.toThrow("Do not regenerate");
  expect(seen).toHaveLength(1);
  expect(repos.mediaSessions.listByScope(GROUP_SCOPE)).toHaveLength(0);
  expect(repos.durableTasks.list()[0]).toMatchObject({ status: "failed", payload: { generated: true } });
  const manager = new MediaJobManager({ dailyLimit: (kind) => kind === "image" ? 1 : 0 });
  const run = (callerId: string) => manager.run(toolCtx(services, { scopeKey: "main:chat:2", callerId }), "image", async () => 1, async (v) => v);
  await expect(run("7")).rejects.toThrow("daily");
  expect(await run("8")).toBe(1);
  llm.budget = new BudgetService({ usage: repos.usage, settings: () => ({ ...DEFAULT_RUNTIME_SETTINGS, budgetDailyTokens: 1 }), timeZone: services.timeZone });
  await expect(run("9")).rejects.toThrow(BudgetExhaustedError);
});

test("a malformed successful image cannot silently downgrade the endpoint", async () => {
  const { repos, seen, multimodal } = fixture(() => Response.json({ outputs: [{ type: "image", data: "QQ==" }] }));
  repos.providers.assignSlot({ slot: "image", modelId, providerId: "google", ...SLOT_DEFAULTS.image,
    fallbacks: [{ modelId: "another-image", providerId: "google" }] });
  await expect(multimodal.generateImage("bad")).rejects.toThrow(ToolError);
  expect(seen).toHaveLength(1);
  expect(repos.providers.get("google")?.endpointCaps.interactions).toBeUndefined();
});

test("an existing interaction can fall back with the original image if its route disappears", async () => {
  let online = true;
  const { ctx, repos, seen } = fixture((path) => {
    if (online) return Response.json({ id: "old", outputs: [{ data: image.base64 }] });
    if (path.endsWith("interactions")) return new Response(null, { status: 404 });
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: image.base64 }, thoughtSignature: "next" }] } }] });
  });
  await mediaGenerateImage.execute({ prompt: "start" }, ctx);
  online = false;
  const parent = repos.mediaSessions.getByMessage(GROUP_SCOPE, "701")!;
  await mediaGenerateImage.execute({ prompt: "edit", session_id: parent.id }, ctx);
  expect(seen[1]!.body).toMatchObject({ previous_interaction_id: "old" });
  expect(seen[2]!.body).toMatchObject({ contents: [{ role: "model", parts: [{ inlineData: { data: image.base64 } }] }, { role: "user" }] });
  expect(repos.mediaSessions.getByMessage(GROUP_SCOPE, "702")).toMatchObject({ thoughtSignature: "next", parentId: parent.id });
});

test("timeouts and temporary HTTP failures do not disable Interactions", async () => {
  let slow = false;
  const gate = Promise.withResolvers<Response>();
  const { multimodal, repos, seen, llm } = fixture(() => slow ? gate.promise : new Response(null, { status: 503 }));
  await expect(multimodal.generateImage("busy")).rejects.toThrow(ToolError);
  slow = true;
  const target = llm.resolve("image");
  await expect(multimodal.generateImage("slow", { target: { ...target, timeoutMs: 150 } })).rejects.toThrow(/timed out/i);
  gate.resolve(new Response());
  expect(seen.map((s) => s.path)).toEqual(["/v1beta/interactions", "/v1beta/interactions"]);
  expect(repos.providers.get("google")?.endpointCaps.interactions).toBeUndefined();
});

test("the configurable global cap and daily owner exemption apply independently", async () => {
  const { services, ctx } = fixture();
  const owner = toolCtx(services);
  owner.turn = { triggerMessageId: "1" };
  const manager = new MediaJobManager({ concurrency: 1, dailyLimit: () => 1 });
  const run = (who: typeof owner) => manager.run(who, "video", async () => 42, async (value) => value);
  const first = run(owner);
  await expect(run(ctx)).rejects.toThrow("busy");
  expect(await first).toBe(42);
  expect(await run(owner)).toBe(42);
  const capped = new MediaJobManager({ ownersExempt: false, dailyLimit: () => 1 });
  await expect(capped.run(owner, "video", async () => 1, async (value) => value)).rejects.toThrow("daily");
});
