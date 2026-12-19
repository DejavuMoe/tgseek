import { afterEach, expect, test } from "bun:test";
import { InboundPipeline } from "../src/agent/inbound";
import { mediaJobsFor, mediaLimitKeys } from "../src/agent/media-jobs";
import { AuthService, OwnerDirectory } from "../src/auth";
import { SLOT_DEFAULTS } from "../src/config";
import { ActionTokenStore } from "../src/format/action-tokens";
import { t } from "../src/i18n";
import { setLlmEgress } from "../src/llm/adapters/http";
import { effectiveEndpointCaps, noteEndpointUnsupported } from "../src/llm/endpoint-caps";
import { requestInteraction } from "../src/llm/interactions";
import { LlmRegistry } from "../src/llm/registry";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings, runtimeSettingsSchema } from "../src/settings";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import { WebAdminServer } from "../src/web-admin";
import { FakeLlm, freshRepos, GROUP_SCOPE, inbound, makePort, makeServices, OWNER_DM, OWNER_ID, sender, silentLog, TEST_KEY, TEST_KEYS, toolCtx } from "./helpers";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  setLlmEgress(null);
  while (cleanup.length) await cleanup.pop()!();
});

function fixture() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  return repos;
}

const gemini = { id: "g", protocol: "gemini", baseUrl: "https://g.invalid", apiKey: "test", extraHeaders: {}, enabled: true } as const;
const model = { providerId: gemini.id, displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true };

test("saved audio and video flags override both native and unknown model defaults", () => {
  const repos = fixture();
  const provider = repos.providers.upsert(gemini);
  const llm = new LlmRegistry(repos, silentLog);
  for (const [modelId, native] of [["gemini-2.5-flash", true], ["custom", false]] as const) {
    expect(llm.capabilities(provider, modelId)).toMatchObject({ audioIn: native, videoIn: native });
    const capabilities = { audioIn: !native, videoIn: !native };
    repos.providers.upsertModel({ ...model, modelId, capabilities });
    expect(llm.capabilities(provider, modelId)).toMatchObject(capabilities);
  }
});

test("a model can bypass Interactions without disabling it for its provider", async () => {
  const repos = fixture();
  const provider = repos.providers.upsert({ ...gemini, endpointCaps: { interactions: true } });
  const modelId = "custom";
  repos.providers.upsertModel({ ...model, modelId, capabilities: { interactions: false } });
  const paths: string[] = [];
  await requestInteraction(repos, { provider, modelId, ...SLOT_DEFAULTS.chat }, {
    input: [{ type: "text", text: "draw" }], response_modalities: ["image"],
  }, async (path) => {
    paths.push(path);
    return { candidates: [{ content: { parts: [{ inlineData: { data: "QQ==" } }] } }] };
  });
  expect(paths).toEqual(["models/custom:generateContent"]);
  expect(repos.providers.get(provider.id)?.endpointCaps.interactions).toBeTrue();
});

test("a changed host or protocol keeps only the explicitly supplied endpoint flags", () => {
  const { providers } = fixture();
  providers.upsert({ ...gemini, endpointCaps: { files: false } });
  const moved = { ...gemini, baseUrl: "https://other.invalid" };
  expect(providers.upsert({ ...moved, endpointCaps: { interactions: true } }).endpointCaps).toEqual({ interactions: true });
  expect(providers.upsert({ ...moved, protocol: "openai", endpointCaps: { responses: false } }).endpointCaps).toEqual({ responses: false });
});

test("a Files 404 persists across fresh registries and suppresses the next video upload", async () => {
  const repos = fixture();
  const paths: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    paths.push(path);
    if (path === "/v1/files") return new Response(null, { status: 404 });
    return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  } });
  cleanup.push(() => server.stop(true));
  repos.providers.upsert({ id: "av", protocol: "openai-responses", baseUrl: server.url + "v1", apiKey: "test", extraHeaders: {}, enabled: true });
  repos.providers.assignSlot({ slot: "chat", providerId: "av", modelId: "gpt-6.3-astra", ...SLOT_DEFAULTS.chat });
  for (let i = 0; i < 2; i++) {
    const llm = new LlmRegistry(repos, silentLog);
    llm.filesEndpointSupported = (id) => effectiveEndpointCaps(repos.providers.get(id)!).files ?? undefined;
    llm.onFilesUnsupported = (id) => noteEndpointUnsupported(repos, id, "files");
    await llm.generate({ slot: "chat", purpose: "chat", sessionKey: "av", messages: [{ role: "user", content: [
      { type: "video", mimeType: "video/mp4", base64: Buffer.from("0000ftypisom").toString("base64") },
    ] }] });
    expect(repos.providers.get("av")?.endpointCaps.files).toBeUndefined();
    expect(effectiveEndpointCaps(repos.providers.get("av")!).files).toBeFalse();
  }
  expect(paths).toEqual(["/v1/files", "/v1/responses", "/v1/responses"]);
});

test("media settings enforce their bounds and the registered manager observes changes between jobs", async () => {
  for (const [name, min, max] of [["mediaConcurrency", 1, 8], ["mediaDailyLimitImage", 0, 1000],
    ["mediaDailyLimitMusic", 0, 100], ["mediaDailyLimitVideo", 0, 100]] as const) {
    for (const value of [min - 1, min + 0.5, max + 1]) expect(runtimeSettingsSchema.shape[name].safeParse(value).success).toBeFalse();
    for (const value of [min, max]) expect(runtimeSettingsSchema.shape[name].safeParse(value).success).toBeTrue();
  }
  const repos = fixture();
  const { port, fake } = makePort(repos);
  const settings = new RuntimeSettings(repos.settings);
  const services = makeServices(repos, port, { runtimeSettings: settings });
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  mediaJobsFor(repos, {
    concurrency: () => settings.values.mediaConcurrency,
    dailyLimit: (kind) => settings.values[mediaLimitKeys[kind]],
  }).register(actions);
  const jobs = mediaJobsFor(repos);
  const ctx = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "7" });
  const owner = toolCtx(services);
  owner.turn = { triggerMessageId: "1" };
  const run = (who: typeof ctx) => jobs.run(who, "image", async () => 1, async (v) => v);
  const ready = Promise.withResolvers<AbortSignal>();
  const pending = jobs.run(ctx, "image", (signal) => new Promise<void>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    ready.resolve(signal);
  }), async () => { throw new Error("cancelled media must not be delivered"); });
  const signal = await ready.promise;
  const data = fake.sent[0]!.opts!.buttons![0]![0]!.data!;
  await actions.get(data)!.run(ctx.scope, "8");
  expect(fake.sent.at(-1)?.text).toBe(t(port.localeOf(GROUP_SCOPE), "chat.action.denied"));
  expect(signal.aborted).toBeFalse();
  settings.update({ mediaConcurrency: 1, mediaDailyLimitImage: 1 });
  await expect(run(owner)).rejects.toThrow("busy");
  await actions.get(data)!.run(ctx.scope, "7");
  await expect(pending).rejects.toThrow("cancelled");
  expect(actions.get(data)).toBeUndefined();
  expect(await run(ctx)).toBe(1);
  await expect(run(ctx)).rejects.toThrow("daily");
  expect(await run(owner)).toBe(1);
  expect(await run(owner)).toBe(1);
  settings.update({ budgetOwnersExempt: false });
  await expect(run(owner)).rejects.toThrow("daily");
  settings.update({ mediaDailyLimitImage: 0 });
  expect(await run(ctx)).toBe(1);
});

test("a reply to a generated image supplies the session hint and passes the reference to the image tool", async () => {
  const repos = fixture();
  const { port, fake, channels } = makePort(repos);
  fake.port.sendMedia = async () => "88";
  const source = { scopeKey: OWNER_DM, ownerUserId: OWNER_ID, messageId: "77", mediaKind: "image",
    providerId: "google", modelId: "image", transport: "interactions" };
  const session = repos.mediaSessions.create(source);
  const llm = new FakeLlm((_, index) => index ? { text: "ok" } : { toolCalls: [
    { id: "edit", name: "media_generate_image", argumentsJson: JSON.stringify({ prompt: "red", session_id: session.id }) },
  ] });
  const executor = createToolExecutor(silentLog);
  const tasks = new TaskTracker();
  const image = Buffer.from("GIF89a");
  let received: unknown;
  const services = makeServices(repos, port, { channels, tools: executor, multimodal: {
    configured: (slot) => slot === "image",
    transcribe: async () => { throw new Error("unexpected transcription"); },
    synthesize: async () => { throw new Error("unexpected speech"); },
    generateMusic: async () => { throw new Error("unexpected music request"); },
    generateVideo: async () => { throw new Error("unexpected video request"); },
    generateImage: async (_, opts) => {
      received = opts?.referenceImages;
      return { ...source, bytes: image, mime: "image/gif" };
    },
  } });
  const pipeline = new InboundPipeline({
    repos, port, llm, executor, tasks, services, admins: services.admins, timeZone: services.timeZone,
    auth: new AuthService(repos.acl, services.admins, new OwnerDirectory(repos.owners)),
    verification: { startMemberVerification: async () => {}, startJoinRequestVerification: async () => {}, cancelOnLeave: async () => {}, handleAnswer: async () => {} },
    shutdown: new AbortController().signal, log: silentLog, compactor: null,
  });
  await pipeline.handle({ type: "message", message: inbound({ text: "make it red", replyTo: {
    messageId: "77", fromSelf: true, sender: sender("999", { isBot: true }), images: [{ mime: "image/gif", load: async () => image }],
  } }) });
  expect(await tasks.idle(5000)).toBeTrue();
  expect(JSON.stringify(llm.calls[0]?.messages)).toContain("session_id=" + session.id);
  expect(received).toEqual([{ type: "image", mimeType: "image/gif", base64: image.toString("base64") }]);
  expect(repos.mediaSessions.getByMessage(OWNER_DM, "88")?.parentId).toBe(session.id);
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
  const groupImage = repos.mediaSessions.create({ ...source, scopeKey: GROUP_SCOPE, ownerUserId: "7" });
  for (const from of ["8", "7"]) {
    const before = llm.calls.length;
    await pipeline.handle({ type: "message", message: inbound({ chatType: "group", from, text: "make it blue", replyTo: {
      messageId: "77", fromSelf: true, sender: sender("999", { isBot: true }),
    } }) });
    expect(await tasks.idle(5000)).toBeTrue();
    expect(llm.calls.length).toBeGreaterThan(before);
    expect(JSON.stringify(llm.calls[before]!.messages).includes(groupImage.id)).toBe(from === "7");
  }
});

test("admin probes persist confirmed endpoint and live model results, including per-model Decisions overrides", async () => {
  const repos = fixture();
  const key = "test-provider-key-not-in-reports";
  const paths: string[] = [];
  let refused = false;
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    paths.push(path);
    if (path === "/override/decisions") return refused ? new Response(key, { status: 404 })
      : Response.json({ answers: [{ type: "predicate", name: "probe", probability: 0.97 }], usage: { input_tokens: 10 } });
    if (path.endsWith("/files")) return new Response(key, { status: 404 });
    if (path.endsWith("/interactions")) return new Response(key, { status: 403 });
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "picture" }] });
    return new Response(null, { status: 400 });
  } });
  cleanup.push(() => proxy.stop(true));
  setLlmEgress(() => ({ proxy: { url: proxy.url.href, respectNoProxy: false } }));
  const credentials = { username: "admin", password: "correct horse battery" };
  const passwordHash = await Bun.password.hash(credentials.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: credentials.username, passwordHash, bootstrapTokenHash: null, mustSetup: false });
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, owners: new OwnerDirectory(repos.owners), playbooks: new PlaybookRegistry(),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), llm: new LlmRegistry(repos, silentLog),
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
  }, { ...repos, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port + "/api/";
  const headers = new Headers({ "content-type": "application/json" });
  const call = (path: string, method = "GET", body?: unknown) => fetch(base + path, { method, headers, body: JSON.stringify(body) });
  const probe = "providers/p/probe-endpoints";
  const models = "providers/p/models";
  expect((await call(probe, "POST")).status).toBe(401);
  const login = await call("auth/login", "POST", credentials);
  headers.set("cookie", login.headers.get("set-cookie")!.split(";")[0]!);
  expect((await call(probe, "POST")).status).toBe(403);
  headers.set("x-csrf-token", (await login.json() as { csrfToken: string }).csrfToken);
  expect((await call("providers", "POST", { id: "p", baseUrl: "http://provider.invalid/v1", apiKey: key,
    protocol: "openai", endpointCaps: { interactions: true, responses: false } })).status).toBe(200);
  expect((await call("providers", "PUT", { id: "p", endpointCaps: { responses: null } })).status).toBe(200);
  expect(repos.providers.get("p")?.endpointCaps).toEqual({});
  for (const endpointCaps of [{ files: 1 }, { unknown: true }]) {
    expect((await call("providers/p", "PUT", { endpointCaps })).status).toBe(400);
  }
  const report = await (await call(probe, "POST")).json();
  expect(report).toMatchObject({ caps: {}, probed: { files: false }, effective: { files: false, interactions: false },
    errors: { responses: expect.stringContaining("400") } });
  expect(JSON.stringify(report)).not.toContain(key);
  const views = await (await call("providers")).json();
  expect(views).toMatchObject({ providers: [{ endpointCaps: {}, detectedEndpointCaps: { files: false }, effectiveEndpointCaps: { responses: null } }] });
  expect(JSON.stringify(views)).not.toContain(key);
  expect((await call("providers/p", "PUT", { protocol: "anthropic", endpointCaps: { files: null } })).status).toBe(200);
  expect((await call(models, "POST", { modelId: "judge", kind: "decision", baseUrl: "http://provider.invalid/override",
    protocol: "openai", capabilities: { audioIn: true } })).status).toBe(200);
  expect((await call(models, "PUT", { modelId: "judge", capabilities: { videoIn: false } })).status).toBe(200);
  expect((await call(models, "POST", { modelId: "judge", capabilities: { audioIn: 1 } })).status).toBe(400);
  expect((await call(models, "POST", { modelId: "picture", kind: "image", protocol: "openai" })).status).toBe(200);
  expect(await (await call("providers/p/test", "POST", { modelId: "judge" })).json()).toMatchObject({ ok: true });
  expect(repos.providers.getModel("p", "judge")).toMatchObject({ lastProbeOk: true, lastProbedAt: expect.any(Number) });
  refused = true;
  const batch = await call(models + "/probe-batch", "POST", { modelIds: ["judge", "picture"] });
  expect(await batch.json()).toMatchObject({ results: [{ mode: "live", ok: false }, { mode: "presence" }] });
  expect(paths.filter((path) => path === "/override/decisions")).toHaveLength(2);
  expect(await (await call(models)).json()).toMatchObject({ saved: expect.arrayContaining([
    expect.objectContaining({ modelId: "judge", capabilities: { audioIn: true, videoIn: false }, lastProbeOk: false, lastProbedAt: expect.any(Number) }),
    expect.objectContaining({ modelId: "picture", lastProbeOk: null, lastProbedAt: null }),
  ]) });
  expect((await call(models, "PUT", { modelId: "judge", capabilities: { audioIn: null } })).status).toBe(200);
  expect(repos.providers.getModel("p", "judge")?.capabilities).toEqual({ videoIn: false });
  expect((await call("providers/p", "PUT", { enabled: false })).status).toBe(200);
  expect(repos.providers.get("p")?.endpointCaps.files).toBeUndefined();
  expect((await call("providers/p", "PUT", { protocol: "openai" })).status).toBe(200);
  expect(repos.providers.get("p")?.endpointCaps).toEqual({});
  repos.providers.updateEndpointCaps("p", { files: false });
  expect((await call("providers", "POST", { id: "p", protocol: "openai", baseUrl: "http://other.invalid/v1" })).status).toBe(200);
  expect(repos.providers.get("p")?.endpointCaps).toEqual({});
});
