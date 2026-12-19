import { afterEach, describe, expect, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import type { Repos } from "../src/db/repo";
import type { ModelMeta } from "../src/db/repo/providers";
import type { ModelInfo } from "../src/llm/fallback";
import { mediaKindOf } from "../src/llm/model-catalog";
import { registerSecret } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { endpointTail, kindFromName, withoutTail } from "../web-admin/src/views/models/validate";
import { freshRepos, TEST_KEY, TEST_KEYS } from "./helpers";

// v0.6.24 V24-3: what the console's model picker and the batch health check talk to. A provider's whole listing
// (no 200 cut), labelled by kind and folded by dated snapshot; the saved models it no longer lists, reported and
// never removed; several models saved or removed in one request; and a health check that sends no billed media
// request unless the operator asks (decision 2A): a text, embedding or decision model gets a real request, a decision
// model on the Decisions endpoint. Every route is behind the admin session; a change also needs the CSRF token.

const ADMIN = { username: "admin", password: "correct horse battery" };
const PASSWORD_HASH = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const GATEWAY = "gateway";
const models = "providers/" + GATEWAY + "/models";

const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

/** One model as a provider lists it; only what a test names is stated. */
function listed(id: string, extra: Partial<ModelInfo> = {}): ModelInfo {
  return { id, name: id, type: null, tools: null, free: null, training: null, limitedRegions: false, beta: false, apis: [], ...extra };
}

type Llm = WebAdminDeps["llm"];
function fixture(llm: Partial<Llm> = {}, overrides: Partial<WebAdminDeps> = {}) {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: ADMIN.username, passwordHash: PASSWORD_HASH, bootstrapTokenHash: null, mustSetup: false });
  repos.providers.upsert({ id: GATEWAY, protocol: "openai", baseUrl: "https://example.test/v1", apiKey: "k", extraHeaders: {}, enabled: true });
  const deps: WebAdminDeps = {
    repos, owners: new OwnerDirectory(repos.owners), playbooks: new PlaybookRegistry(),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }), ...llm },
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
    ...overrides,
  };
  const { adminAuth, adminSessions, settings } = repos as Repos;
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, deps, { adminAuth, adminSessions, settings, keys: TEST_KEYS });
  server.start();
  disposers.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port;
  let cookie = "";
  let csrf = "";
  /** `signedIn: false` sends neither the session nor the token; `extra` may replace the token. */
  async function call(path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}, signedIn = true) {
    return fetch(base + "/api/" + path, {
      method,
      headers: {
        ...(signedIn && cookie ? { cookie } : {}),
        ...(signedIn && csrf && method !== "GET" ? { "x-csrf-token": csrf } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }
  async function login() {
    const response = await call("auth/login", "POST", ADMIN);
    expect(response.status).toBe(200);
    cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    csrf = (await response.json() as { csrfToken: string }).csrfToken;
  }
  const save = (modelId: string, extra: Partial<ModelMeta> & { supportsVision?: boolean | null; contextWindow?: number | null; metaSource?: "manual" | "provider" } = {}) =>
    repos.providers.upsertModel({ providerId: GATEWAY, modelId, displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, ...extra });
  return { repos, deps, call, login, save };
}

interface Upstream {
  id: string; kind: string; kindKnown: boolean; supportsVision: boolean; visionStated: boolean;
  contextWindow: number | null; maxOutputTokens: number | null; meta?: Partial<ModelMeta>; baseId: string; snapshotTag: string | null;
}
interface Listing {
  saved: Array<{ modelId: string; apiKey?: unknown }>; upstream: Upstream[]; totalCount: number; truncated: boolean; removedSaved: string[]; upstreamError?: string;
}
interface ProbeResult {
  modelId: string; kind: string; ok: boolean; mode: "live" | "presence" | "unsupported"; latencyMs: number; skippedExpensive?: true; reason?: string; detail?: string;
}

/**
 * A provider that answers `POST /v1/decisions` on a loopback port, the way the Decisions API does: one probability
 * per question. `status` makes it refuse instead. Every request is kept.
 */
function decisionsEndpoint(status = 200) {
  const requests: Array<{ method: string; path: string; authorization: string | null; body: { model?: string; input?: unknown; questions?: Array<{ type: string; name: string }> } }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (request) => {
      const body = await request.json().catch(() => ({})) as (typeof requests)[number]["body"];
      requests.push({ method: request.method, path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), body });
      if (status !== 200) return Response.json({ error: { message: "no such endpoint sk-live-DECISION-0123456789abcdef" } }, { status });
      return Response.json({
        answers: (body.questions ?? []).map((question) => ({ type: "predicate", name: question.name, probability: 0.97 })),
        usage: { input_tokens: 21 },
      });
    },
  });
  disposers.push(() => server.stop(true));
  return { requests, baseUrl: "http://127.0.0.1:" + server.port + "/v1" };
}

describe("GET /api/providers/<id>/models", () => {
  /** 260 plain chat models and one of everything the picker labels. */
  const BULK = Array.from({ length: 260 }, (_, index) => listed("bulk-" + String(index).padStart(3, "0")));
  const SPECIAL = [
    listed("text-embedding-3-small", { contextWindow: 8_191 }),
    listed("whisper-1"),
    listed("gpt-4o-mini-tts"),
    listed("gpt-image-1"),
    listed("dall-e-3"),
    listed("gpt-4o-realtime-preview"),
    listed("omni-moderation-latest"),
    listed("sora-2"),
    listed("lyria-2"),
    // A listing's own word about a name that says nothing.
    listed("acme-vec-1", { type: "embedding" }),
    listed("acme-reader-1", { vision: true, contextWindow: 200_000, maxOutputTokens: 8_192, meta: { supportsTools: true, supportsReasoning: false, priceIn: 1.5, priceOut: 6 } }),
    // The listing says it reads no images, whatever its name suggests.
    listed("gpt-4o", { vision: false }),
    listed("gpt-5.1"),
    listed("gpt-5.1-2025-11-13"),
    listed("claude-3-5-sonnet-20241022"),
    listed("claude-3-5-sonnet@20240620"),
    listed("tts-1-hd-1106"),
    // Four digits that are no month and day; eight digits are a release tag, as the gateway groups them.
    listed("qwen-2048"),
    listed("model-99999999"),
    listed("acme-wide-1024"),
    // What a Gemini listing says about a model from its methods outweighs the name.
    listed("gemini-embedding-flash", { meta: { kind: "chat" } }),
    listed("acme-vec-2", { meta: { kind: "embedding" } }),
    listed("gpt-6-luna"),
    listed("gpt-6-luna-2026-03-01"),
  ];

  test("answers with the whole listing, beyond 200, labelled by kind and snapshot", async () => {
    const { call, login } = fixture({ listModelInfo: async () => [...BULK, ...SPECIAL] });
    await login();
    const response = await call(models);
    expect(response.status).toBe(200);
    const listing = await response.json() as Listing;
    expect(listing.totalCount).toBe(BULK.length + SPECIAL.length);
    expect(listing.upstream).toHaveLength(BULK.length + SPECIAL.length);
    expect(listing.truncated).toBe(false);
    expect(listing.upstream.at(259)!.id).toBe("bulk-259");
    const of = (id: string) => listing.upstream.find((m) => m.id === id)!;

    expect(Object.fromEntries(["text-embedding-3-small", "whisper-1", "gpt-4o-mini-tts", "gpt-image-1", "gpt-4o-realtime-preview", "omni-moderation-latest", "sora-2", "lyria-2", "acme-vec-1", "acme-reader-1", "bulk-000"]
      .map((id) => [id, of(id).kind]))).toEqual({
      "text-embedding-3-small": "embedding", "whisper-1": "stt", "gpt-4o-mini-tts": "tts", "gpt-image-1": "image",
      "gpt-4o-realtime-preview": "realtime", "omni-moderation-latest": "moderation", "sora-2": "video", "lyria-2": "music",
      "acme-vec-1": "embedding", "acme-reader-1": "chat", "bulk-000": "chat",
    });
    // A kind read from the name or the listing is known; a name that says nothing is only assumed to be a chat model.
    expect(of("whisper-1").kindKnown).toBe(true);
    expect(of("acme-vec-1").kindKnown).toBe(true);
    expect(of("gpt-4o-realtime-preview").kindKnown).toBe(true);
    expect(of("bulk-000").kindKnown).toBe(false);

    expect(of("gpt-5.1")).toMatchObject({ baseId: "gpt-5.1", snapshotTag: null });
    expect(of("gpt-5.1-2025-11-13")).toMatchObject({ baseId: "gpt-5.1", snapshotTag: "2025-11-13" });
    expect(of("claude-3-5-sonnet-20241022")).toMatchObject({ baseId: "claude-3-5-sonnet", snapshotTag: "20241022" });
    expect(of("claude-3-5-sonnet@20240620")).toMatchObject({ baseId: "claude-3-5-sonnet", snapshotTag: "20240620" });
    expect(of("tts-1-hd-1106")).toMatchObject({ baseId: "tts-1-hd", snapshotTag: "1106" });
    expect(of("qwen-2048")).toMatchObject({ baseId: "qwen-2048", snapshotTag: null });
    expect(of("model-99999999")).toMatchObject({ baseId: "model", snapshotTag: "99999999" });
    expect(of("acme-wide-1024")).toMatchObject({ baseId: "acme-wide-1024", snapshotTag: null });
    // A decision model is known by its name, dated or not, and a listing's own kind is taken as stated.
    expect(of("gpt-6-luna")).toMatchObject({ kind: "decision", kindKnown: true });
    expect(of("gpt-6-luna-2026-03-01")).toMatchObject({ kind: "decision", baseId: "gpt-6-luna", snapshotTag: "2026-03-01" });
    expect(of("gemini-embedding-flash")).toMatchObject({ kind: "chat", kindKnown: true, meta: { kind: "chat" } });
    expect(of("acme-vec-2")).toMatchObject({ kind: "embedding", kindKnown: true });
    expect(of("bulk-131")).toMatchObject({ baseId: "bulk-131", snapshotTag: null });
  });

  test("keeps what the listing says about vision, limits and capabilities", async () => {
    const { call, login } = fixture({ listModelInfo: async () => SPECIAL });
    await login();
    const listing = await (await call(models)).json() as Listing;
    const of = (id: string) => listing.upstream.find((m) => m.id === id)!;
    expect(of("acme-reader-1")).toMatchObject({
      supportsVision: true, visionStated: true, contextWindow: 200_000, maxOutputTokens: 8_192,
      meta: { supportsTools: true, supportsReasoning: false, priceIn: 1.5, priceOut: 6 },
    });
    // The listing's "no" outweighs a name the built-in rules take for a vision model.
    expect(of("gpt-4o")).toMatchObject({ supportsVision: false, visionStated: true });
    // Nothing said: no mark from a provider's default. The gateway's own rules still count (an image model that
    // edits pictures reads them, one that only draws does not), as they will for the saved model.
    expect(of("gpt-image-1")).toMatchObject({ supportsVision: true, visionStated: false });
    expect(of("dall-e-3")).toMatchObject({ supportsVision: false, visionStated: false });
    expect(of("gpt-6-luna")).toMatchObject({ supportsVision: true, visionStated: false });
    expect(of("whisper-1")).toMatchObject({ supportsVision: false, visionStated: false, contextWindow: null, maxOutputTokens: null });
    expect(of("whisper-1").meta).toBeUndefined();
    expect(of("text-embedding-3-small").contextWindow).toBe(8_191);
  });

  test("a listing of names only is labelled the same way", async () => {
    const { call, login } = fixture({ listModels: async () => ["plain-model", "whisper-1", "gpt-5.1-2025-11-13"] });
    await login();
    const listing = await (await call(models)).json() as Listing;
    expect(listing.totalCount).toBe(3);
    expect(listing.upstream.map((m) => [m.id, m.kind, m.baseId, m.snapshotTag])).toEqual([
      ["plain-model", "chat", "plain-model", null], ["whisper-1", "stt", "whisper-1", null], ["gpt-5.1-2025-11-13", "chat", "gpt-5.1", "2025-11-13"],
    ]);
  });

  test("names the saved models the provider no longer lists, and removes none", async () => {
    const { call, login, save, repos } = fixture({ listModelInfo: async () => [listed("kept"), listed("other")] });
    save("kept");
    save("retired-1");
    save("retired-2");
    await login();
    const listing = await (await call(models)).json() as Listing;
    expect(listing.removedSaved.sort()).toEqual(["retired-1", "retired-2"]);
    expect(listing.saved.map((m) => m.modelId).sort()).toEqual(["kept", "retired-1", "retired-2"]);
    expect(repos.providers.listModels(GATEWAY)).toHaveLength(3);
  });

  test("a cut, failed or empty listing flags no saved model", async () => {
    const long = Array.from({ length: 2_050 }, (_, index) => listed("long-" + index));
    const cut = fixture({ listModelInfo: async () => long });
    cut.save("retired");
    await cut.login();
    const cutListing = await (await cut.call(models)).json() as Listing;
    expect(cutListing).toMatchObject({ totalCount: 2_050, truncated: true, removedSaved: [] });
    expect(cutListing.upstream).toHaveLength(2_000);

    const secret = "sk-live-LISTING-0123456789abcdef";
    registerSecret(secret);
    const failed = fixture({ listModelInfo: async () => { throw new Error("upstream HTTP 401: invalid key " + secret); } });
    failed.save("retired");
    await failed.login();
    const failedListing = await (await failed.call(models)).json() as Listing;
    expect(failedListing).toMatchObject({ totalCount: 0, truncated: false, removedSaved: [], upstream: [] });
    expect(failedListing.upstreamError).toContain("401");
    expect(JSON.stringify(failedListing)).not.toContain(secret);

    const empty = fixture({ listModelInfo: async () => [] });
    empty.save("retired");
    await empty.login();
    expect(await (await empty.call(models)).json()).toMatchObject({ totalCount: 0, truncated: false, removedSaved: [], upstream: [] });
  });

  test("needs the admin session", async () => {
    const { call } = fixture({ listModelInfo: async () => [listed("a")] });
    expect((await call(models)).status).toBe(401);
  });
});

describe("POST /api/providers/<id>/models/batch", () => {
  test("saves several models with what the listing said, marked as the provider's", async () => {
    const { call, login, repos } = fixture();
    await login();
    const response = await call(models + "/batch", "POST", { models: [
      { modelId: "acme-reader-1", supportsVision: true, contextWindow: 200_000, maxOutputTokens: 8_192, meta: { supportsTools: true, supportsReasoning: false, priceIn: 1.5, priceOut: 6 }, metaSource: "provider" },
      { modelId: "acme-vec-1", kind: "embedding", contextWindow: 512 },
      { modelId: "sora-2", kind: "video" },
      { modelId: "plain" },
    ] });
    expect(response.status).toBe(200);
    const body = await response.json() as { added: string[]; updated: string[]; saved: Array<{ modelId: string; metaSource: string }> };
    expect(body.added).toEqual(["acme-reader-1", "acme-vec-1", "sora-2", "plain"]);
    expect(body.updated).toEqual([]);
    expect(body.saved.map((m) => [m.modelId, m.metaSource])).toEqual([["acme-reader-1", "provider"], ["acme-vec-1", "provider"], ["sora-2", "provider"], ["plain", "provider"]]);
    expect(JSON.stringify(body)).not.toContain('"apiKey":"k"');

    expect(repos.providers.getModel(GATEWAY, "acme-reader-1")).toMatchObject({
      supportsVision: true, contextWindow: 200_000, maxOutputTokens: 8_192, supportsTools: true, supportsReasoning: false,
      priceIn: 1.5, priceOut: 6, supportsStreaming: null, kind: null, metaSource: "provider", enabled: true,
    });
    // An embedding model's input limit is no chat window: listed, not stored.
    expect(repos.providers.getModel(GATEWAY, "acme-vec-1")).toMatchObject({ kind: "embedding", contextWindow: null, metaSource: "provider" });
    expect(repos.providers.getModel(GATEWAY, "sora-2")).toMatchObject({ kind: "video" });
    expect(repos.providers.getModel(GATEWAY, "plain")).toMatchObject({ supportsVision: null, kind: null, contextWindow: null });
  });

  test("takes the kind and the speech price a listing states in its own meta", async () => {
    // What `GET …/models` hands the picker for a Gemini listing goes back as it came.
    const { call, login, repos } = fixture({
      listModelInfo: async () => [listed("gemini-embedding-flash", { meta: { kind: "chat" } }), listed("acme-vec-2", { meta: { kind: "embedding" } })],
    });
    await login();
    const listing = await (await call(models)).json() as Listing;
    const echoed = await call(models + "/batch", "POST", { models: listing.upstream.map((m) => ({ modelId: m.id, kind: m.kind, meta: m.meta, metaSource: "provider" })) });
    expect(echoed.status).toBe(200);
    expect(repos.providers.getModel(GATEWAY, "gemini-embedding-flash")).toMatchObject({ kind: "chat", metaSource: "provider" });
    expect(repos.providers.getModel(GATEWAY, "acme-vec-2")).toMatchObject({ kind: "embedding" });

    const response = await call(models + "/batch", "POST", { models: [
      { modelId: "acme-clip-1", meta: { kind: "video" } },
      { modelId: "acme-tune-1", meta: { kind: "music" } },
      { modelId: "acme-judge-1", meta: { kind: "decision", priceIn: 0.2 } },
      { modelId: "acme-live-1", meta: { kind: "realtime" } },
      { modelId: "acme-safe-1", meta: { kind: "moderation" } },
      { modelId: "acme-voice-1", meta: { kind: "tts", pricePerMChars: 15 } },
      // The picker's own label wins over the listing's meta; a kind nobody states stays unset.
      { modelId: "acme-both-1", kind: "image", meta: { kind: "chat" } },
      { modelId: "acme-none-1", meta: { kind: null, pricePerMChars: null } },
    ] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ added: ["acme-clip-1", "acme-tune-1", "acme-judge-1", "acme-live-1", "acme-safe-1", "acme-voice-1", "acme-both-1", "acme-none-1"], updated: [] });
    const kindOf = (id: string) => repos.providers.getModel(GATEWAY, id)!.kind;
    expect(["acme-clip-1", "acme-tune-1", "acme-judge-1", "acme-live-1", "acme-safe-1", "acme-voice-1", "acme-both-1", "acme-none-1"].map(kindOf))
      .toEqual(["video", "music", "decision", "realtime", "moderation", "tts", "image", null]);
    expect(repos.providers.getModel(GATEWAY, "acme-judge-1")).toMatchObject({ priceIn: 0.2, metaSource: "provider" });
    expect(repos.providers.getModel(GATEWAY, "acme-voice-1")).toMatchObject({ pricePerMChars: 15 });
    expect(repos.providers.getModel(GATEWAY, "acme-none-1")).toMatchObject({ pricePerMChars: null });

    // A kind the row already states is not replaced by a later listing, and an unknown kind is still refused.
    expect((await call(models + "/batch", "POST", { models: [{ modelId: "acme-clip-1", meta: { kind: "music", pricePerMChars: 3 } }] })).status).toBe(200);
    expect(repos.providers.getModel(GATEWAY, "acme-clip-1")).toMatchObject({ kind: "video", pricePerMChars: 3 });
    expect((await call(models + "/batch", "POST", { models: [{ modelId: "acme-odd-1", meta: { kind: "banana" } }] })).status).toBe(400);
    expect((await call(models + "/batch", "POST", { models: [{ modelId: "acme-odd-1", meta: { pricePerMChars: -1 } }] })).status).toBe(400);
    expect(repos.providers.getModel(GATEWAY, "acme-odd-1")).toBeNull();
  });

  test("never replaces what a saved model already states", async () => {
    const { call, login, save, repos } = fixture();
    save("typed", { supportsTools: false, contextWindow: 32_000, supportsVision: false, metaSource: "manual" });
    save("blank");
    await login();
    const response = await call(models + "/batch", "POST", { models: [
      { modelId: "typed", supportsVision: true, contextWindow: 200_000, maxOutputTokens: 4_096, meta: { supportsTools: true, priceIn: 2 } },
      { modelId: "blank", supportsVision: true, meta: { supportsTools: true } },
    ] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ added: [], updated: ["typed", "blank"] });
    // The operator's answers stay; only what was missing is filled, and the row is still the operator's.
    expect(repos.providers.getModel(GATEWAY, "typed")).toMatchObject({
      supportsTools: false, contextWindow: 32_000, supportsVision: false, maxOutputTokens: 4_096, priceIn: 2, metaSource: "manual",
    });
    // A row that stated nothing holds only the listing's values afterwards.
    expect(repos.providers.getModel(GATEWAY, "blank")).toMatchObject({ supportsVision: true, supportsTools: true, metaSource: "provider" });
  });

  test("refuses a malformed batch and an unknown provider", async () => {
    const { call, login, repos } = fixture();
    await login();
    const bad = async (body: unknown) => (await call(models + "/batch", "POST", body)).status;
    expect(await bad({ models: [] })).toBe(400);
    expect(await bad({ models: Array.from({ length: 201 }, (_, index) => ({ modelId: "m-" + index })) })).toBe(400);
    expect(await bad({ models: [{ modelId: "twice" }, { modelId: "twice" }] })).toBe(400);
    expect(await bad({ models: [{ modelId: "a", kind: "banana" }] })).toBe(400);
    expect(await bad({ models: [{ modelId: "a", metaSource: "preset" }] })).toBe(400);
    expect(await bad({ models: [{ modelId: "a", baseUrl: "https://elsewhere.test" }] })).toBe(400);
    expect(repos.providers.listModels(GATEWAY)).toEqual([]);
    expect((await call("providers/nobody/models/batch", "POST", { models: [{ modelId: "a" }] })).status).toBe(404);
    expect((await call(models + "/batch/more", "POST", { models: [{ modelId: "a" }] })).status).toBe(404);
    // Two hundred is one request.
    expect(await bad({ models: Array.from({ length: 200 }, (_, index) => ({ modelId: "m-" + index })) })).toBe(200);
    expect(repos.providers.listModels(GATEWAY)).toHaveLength(200);
  });

  test("needs the admin session and the CSRF token", async () => {
    const { call, login, repos } = fixture();
    const body = { models: [{ modelId: "a" }] };
    expect((await call(models + "/batch", "POST", body, {}, false)).status).toBe(401);
    await login();
    expect((await call(models + "/batch", "POST", body, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect((await call(models + "/batch", "POST", body, { "x-csrf-token": "" })).status).toBe(403);
    expect(repos.providers.listModels(GATEWAY)).toEqual([]);
  });
});

describe("DELETE /api/providers/<id>/models/batch", () => {
  test("removes what no slot names and says which slots hold the rest", async () => {
    const { call, login, save, repos } = fixture();
    for (const id of ["pinned", "backup", "free-1", "free-2", "text-embedding-3-small"]) save(id);
    repos.providers.upsert({ id: "other", protocol: "openai", baseUrl: "https://other.test/v1", apiKey: "k", extraHeaders: {}, enabled: true });
    repos.providers.upsertModel({ providerId: "other", modelId: "free-1", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true });
    repos.providers.assignSlot({ slot: "chat", providerId: GATEWAY, modelId: "pinned", temperature: 0.7, maxTokens: 1024, timeoutMs: 60_000, fallbacks: [{ providerId: GATEWAY, modelId: "backup" }] });
    repos.providers.assignSlot({ slot: "fast", providerId: "other", modelId: "free-1", temperature: 0.7, maxTokens: 1024, timeoutMs: 60_000, fallbacks: [{ providerId: GATEWAY, modelId: "backup" }] });
    repos.providers.assignSlot({ slot: "embedding", providerId: GATEWAY, modelId: "text-embedding-3-small", temperature: 0, maxTokens: 1024, timeoutMs: 60_000 });
    await login();
    const response = await call(models + "/batch", "DELETE", { modelIds: ["pinned", "backup", "free-1", "free-2", "text-embedding-3-small", "never-saved"] });
    expect(response.status).toBe(200);
    const body = await response.json() as { deleted: string[]; skippedInUse: Array<{ modelId: string; slots: string[] }> };
    // The same id under another provider is another model: `free-1` here is in no slot.
    expect(body.deleted).toEqual(["free-1", "free-2"]);
    expect(body.skippedInUse).toEqual([
      { modelId: "pinned", slots: ["chat"] },
      { modelId: "backup", slots: ["chat", "fast"] },
      { modelId: "text-embedding-3-small", slots: ["embedding"] },
    ]);
    expect(repos.providers.listModels(GATEWAY).map((m) => m.modelId).sort()).toEqual(["backup", "pinned", "text-embedding-3-small"]);
    expect(repos.providers.getModel("other", "free-1")).not.toBeNull();
    expect(repos.providers.getSlot("chat")).toMatchObject({ modelId: "pinned", fallbacks: [{ providerId: GATEWAY, modelId: "backup" }] });
  });

  test("refuses a malformed request, and needs the admin session and the CSRF token", async () => {
    const { call, login, save, repos } = fixture();
    save("a");
    const body = { modelIds: ["a"] };
    expect((await call(models + "/batch", "DELETE", body, {}, false)).status).toBe(401);
    await login();
    expect((await call(models + "/batch", "DELETE", body, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect((await call(models + "/batch", "DELETE", { modelIds: [] })).status).toBe(400);
    expect((await call(models + "/batch", "DELETE", { modelIds: ["a", "a"] })).status).toBe(400);
    expect((await call(models + "/batch", "DELETE", { modelIds: Array.from({ length: 201 }, (_, index) => "m-" + index) })).status).toBe(400);
    expect((await call("providers/nobody/models/batch", "DELETE", body)).status).toBe(404);
    expect(repos.providers.listModels(GATEWAY)).toHaveLength(1);
    expect((await call(models + "/batch", "DELETE", body)).status).toBe(200);
    expect(repos.providers.listModels(GATEWAY)).toEqual([]);
  });
});

describe("POST /api/providers/<id>/models/probe-batch (decision 2A)", () => {
  const CHAT = Array.from({ length: 9 }, (_, index) => "chat-" + index);
  const MEDIA = ["gpt-image-1", "whisper-1", "gpt-4o-mini-tts"];
  const ALL = [...CHAT, "text-embedding-3-small", ...MEDIA, "sora-2", "gpt-4o-realtime-preview", "omni-moderation-latest"];

  /** A gateway whose text and media tests are counted; every model named here is listed by the provider. */
  function probes(options: { llm?: Partial<Llm>; multimodal?: boolean } = {}) {
    const text: string[] = [];
    const media: Array<[string, string]> = [];
    let running = 0;
    let peak = 0;
    let listings = 0;
    const busy = async <T>(work: () => T): Promise<T> => {
      running += 1;
      peak = Math.max(peak, running);
      await Bun.sleep(15);
      running -= 1;
      return work();
    };
    const made = fixture({
      listModelInfo: async () => { listings += 1; return ALL.map((id) => listed(id)); },
      probe: (providerId, modelId) => busy(() => {
        text.push(modelId);
        return { providerId, modelId, ok: true, steps: [{ name: "basic_inference", ok: true, latencyMs: 40, detail: "" }, { name: "tool_calling", ok: true, latencyMs: 60, detail: "" }] };
      }),
      ...options.llm,
    }, options.multimodal === false ? {} : {
      multimodal: { probe: (slot, _signal, model) => busy(() => { media.push([slot, model!.modelId]); return { ok: true as const, latencyMs: 25 }; }) },
    });
    for (const id of ALL) made.save(id);
    const run = async (body: unknown) => {
      const response = await made.call(models + "/probe-batch", "POST", body);
      expect(response.status).toBe(200);
      const { results } = await response.json() as { results: ProbeResult[] };
      return results;
    };
    return { ...made, text, media, run, peak: () => peak, listings: () => listings };
  }

  test("by default sends no billed media request: text and embedding models are tested, media models only checked for presence", async () => {
    const h = probes();
    await h.login();
    const results = await h.run({ modelIds: ALL });
    expect(results.map((r) => r.modelId)).toEqual(ALL);
    for (const modelId of ["gpt-4o-realtime-preview", "omni-moderation-latest"]) {
      expect((await h.call(models + "/" + modelId + "/test", "POST")).status).toBe(400);
      expect(results.find((r) => r.modelId === modelId)).toMatchObject({
        modelId, ok: false, mode: "unsupported", latencyMs: 0, reason: "unsupported_kind",
      });
    }
    const of = (id: string) => results.find((r) => r.modelId === id)!;

    for (const id of CHAT) expect(of(id)).toEqual({ modelId: id, kind: "chat", ok: true, mode: "live", latencyMs: 100 });
    expect(of("text-embedding-3-small")).toEqual({ modelId: "text-embedding-3-small", kind: "embedding", ok: true, mode: "live", latencyMs: 25 });
    expect(of("gpt-image-1")).toMatchObject({ kind: "image", ok: true, mode: "presence", skippedExpensive: true });
    expect(of("whisper-1")).toMatchObject({ kind: "stt", ok: true, mode: "presence", skippedExpensive: true });
    expect(of("gpt-4o-mini-tts")).toMatchObject({ kind: "tts", ok: true, mode: "presence", skippedExpensive: true });
    expect(of("sora-2")).toMatchObject({ kind: "video", ok: true, mode: "presence", skippedExpensive: true });

    expect(h.text.sort()).toEqual(CHAT);
    expect(h.media).toEqual([["embedding", "text-embedding-3-small"]]);
    // The presence checks share one listing.
    expect(h.listings()).toBe(1);
  });

  test("stored video and music models are only checked for presence, whatever their names say", async () => {
    const h = probes({ llm: { listModelInfo: async () => ["acme-clip-1", "acme-tune-1"].map((id) => listed(id)) } });
    h.save("acme-clip-1", { kind: "video" });
    h.save("acme-tune-1", { kind: "music" });
    await h.login();
    const byDefault = await h.run({ modelIds: ["acme-clip-1", "acme-tune-1"] });
    expect(byDefault).toEqual([
      { modelId: "acme-clip-1", kind: "video", ok: true, mode: "presence", latencyMs: expect.any(Number), skippedExpensive: true },
      { modelId: "acme-tune-1", kind: "music", ok: true, mode: "presence", latencyMs: expect.any(Number), skippedExpensive: true },
    ]);
    // Asked for the billed tests too, there is still none for these kinds: presence, and it says why.
    const asked = await h.run({ modelIds: ["acme-clip-1", "acme-tune-1"], includeExpensive: true });
    expect(asked.map((r) => [r.kind, r.ok, r.mode, r.reason, r.skippedExpensive])).toEqual([
      ["video", true, "presence", "no_live_probe", undefined], ["music", true, "presence", "no_live_probe", undefined],
    ]);
    // Not one live request, of either sort.
    expect(h.text).toEqual([]);
    expect(h.media).toEqual([]);
  });

  test("a decision model is asked on the Decisions endpoint by default", async () => {
    const upstream = decisionsEndpoint();
    const h = probes();
    h.repos.providers.upsert({ id: GATEWAY, protocol: "openai", baseUrl: upstream.baseUrl, apiKey: "k", extraHeaders: {}, enabled: true });
    h.save("acme-judge-1", { kind: "decision", priceIn: 0.2 });
    // A name the gateway knows needs no stated kind.
    h.save("gpt-6-luna");
    await h.login();
    const results = await h.run({ modelIds: ["acme-judge-1", "gpt-6-luna", "chat-0"] });
    expect(results[0]).toEqual({ modelId: "acme-judge-1", kind: "decision", ok: true, mode: "live", latencyMs: expect.any(Number) });
    expect(results[1]).toEqual({ modelId: "gpt-6-luna", kind: "decision", ok: true, mode: "live", latencyMs: expect.any(Number) });
    expect(results[2]).toMatchObject({ kind: "chat", ok: true, mode: "live" });
    // One real request per decision model, with its own model id and one yes-or-no question; no chat request stood in.
    expect(upstream.requests.map((r) => [r.method, r.path, r.body.model]).sort()).toEqual([["POST", "/v1/decisions", "acme-judge-1"], ["POST", "/v1/decisions", "gpt-6-luna"]]);
    expect(upstream.requests[0]!.body.questions).toEqual([expect.objectContaining({ type: "predicate", name: "probe" })]);
    expect(upstream.requests[0]!.authorization).toBe("Bearer k");
    expect(h.text).toEqual(["chat-0"]);
    expect(h.media).toEqual([]);
    // The listing was not needed: nothing was a presence check.
    expect(h.listings()).toBe(0);
    // The requests are accounted for like every model call.
    expect(h.repos.usage.countPurpose("probe", 0)).toMatchObject({ calls: 2, tokens: 42 });

    // The same for the one-model test of the catalog.
    const single = await h.call("providers/" + GATEWAY + "/test", "POST", { modelId: "acme-judge-1" });
    expect(single.status).toBe(200);
    expect(await single.json()).toMatchObject({ ok: true, kind: "decision", steps: [{ name: "decision", ok: true }] });
    expect(upstream.requests).toHaveLength(3);
  });

  test("a decision model whose endpoint refuses fails its test: no chat model answers for it", async () => {
    const upstream = decisionsEndpoint(404);
    const h = probes();
    h.repos.providers.upsert({ id: GATEWAY, protocol: "openai", baseUrl: upstream.baseUrl, apiKey: "k", extraHeaders: {}, enabled: true });
    h.save("acme-judge-1", { kind: "decision" });
    await h.login();
    const [refused] = await h.run({ modelIds: ["acme-judge-1"] });
    expect(refused).toMatchObject({ kind: "decision", ok: false, mode: "live" });
    expect(refused!.reason).toBeUndefined();
    expect(refused!.detail).toContain("404");
    // The provider's own words stay out of the answer.
    expect(JSON.stringify(refused)).not.toContain("DECISION");
    expect(upstream.requests).toHaveLength(1);
    expect(h.text).toEqual([]);

    // A provider of another protocol has no such endpoint: said without a request.
    h.repos.providers.upsert({ id: GATEWAY, protocol: "anthropic", baseUrl: upstream.baseUrl, apiKey: "k", extraHeaders: {}, enabled: true });
    expect(await h.run({ modelIds: ["acme-judge-1"] })).toEqual([
      { modelId: "acme-judge-1", kind: "decision", ok: false, mode: "unsupported", latencyMs: 0, reason: "unsupported_kind" },
    ]);
    expect(upstream.requests).toHaveLength(1);
    expect(h.text).toEqual([]);
  });

  test("an explicit `includeExpensive: false` is the default", async () => {
    const h = probes();
    await h.login();
    const results = await h.run({ modelIds: MEDIA, includeExpensive: false });
    expect(results.map((r) => [r.mode, r.skippedExpensive])).toEqual([["presence", true], ["presence", true], ["presence", true]]);
    expect(h.media).toEqual([]);
    expect(h.text).toEqual([]);
  });

  test("`includeExpensive: true` runs the live media tests", async () => {
    const h = probes();
    await h.login();
    const results = await h.run({ modelIds: [...MEDIA, "sora-2", "gpt-4o-realtime-preview"], includeExpensive: true });
    const of = (id: string) => results.find((r) => r.modelId === id)!;
    for (const id of MEDIA) {
      expect(of(id)).toMatchObject({ ok: true, mode: "live", latencyMs: 25 });
      expect(of(id).skippedExpensive).toBeUndefined();
    }
    expect(h.media.sort()).toEqual([["image", "gpt-image-1"], ["stt", "whisper-1"], ["tts", "gpt-4o-mini-tts"]]);
    // No live test of a video model exists here: it is still only checked for presence, and says why.
    expect(of("sora-2")).toMatchObject({ kind: "video", ok: true, mode: "presence", reason: "no_live_probe" });
    expect(of("sora-2").skippedExpensive).toBeUndefined();
    // Nothing here tests a realtime model, whatever was asked.
    expect(of("gpt-4o-realtime-preview")).toMatchObject({ ok: false, mode: "unsupported", latencyMs: 0, reason: "unsupported_kind" });
  });

  test("asks at most three models at a time", async () => {
    const h = probes();
    await h.login();
    const results = await h.run({ modelIds: [...CHAT, "text-embedding-3-small"] });
    expect(results.every((r) => r.ok && r.mode === "live")).toBe(true);
    expect(h.text).toHaveLength(9);
    expect(h.peak()).toBe(3);
  });

  test("a presence check fails for a model the provider does not list and for a disabled provider", async () => {
    const h = probes();
    h.save("dall-e-unlisted");
    // The operator's word about a model's kind is the kind that is checked.
    h.save("chat-0", { kind: "tts" });
    await h.login();
    const results = await h.run({ modelIds: ["dall-e-unlisted", "gpt-image-1", "chat-0"] });
    expect(results[0]).toMatchObject({ kind: "image", ok: false, mode: "presence", reason: "not_listed", skippedExpensive: true });
    expect(results[1]).toMatchObject({ ok: true, mode: "presence" });
    expect(results[2]).toMatchObject({ kind: "tts", ok: true, mode: "presence", skippedExpensive: true });
    expect(h.text).toEqual([]);

    h.repos.providers.upsert({ id: GATEWAY, protocol: "openai", baseUrl: "https://example.test/v1", apiKey: "k", extraHeaders: {}, enabled: false });
    expect((await h.run({ modelIds: ["gpt-image-1"] }))[0]).toMatchObject({ ok: false, mode: "presence", reason: "provider_disabled" });
    expect(h.media).toEqual([]);
  });

  test("a listing that fails or does not exist is said, with the provider's answer masked", async () => {
    const secret = "sk-live-PROBE-0123456789abcdef";
    registerSecret(secret);
    const failing = probes({ llm: { listModelInfo: async () => { throw new Error("upstream HTTP 500: key " + secret); } } });
    await failing.login();
    const failed = await failing.run({ modelIds: ["gpt-image-1", "whisper-1"] });
    expect(failed.map((r) => [r.ok, r.mode, r.reason])).toEqual([[false, "presence", "listing_failed"], [false, "presence", "listing_failed"]]);
    expect(failed[0]!.detail).toContain("500");
    expect(JSON.stringify(failed)).not.toContain(secret);

    // A provider without a model list cannot confirm a model: the check passes and says it was not verified.
    const silent = probes({ llm: { listModelInfo: undefined } });
    await silent.login();
    expect((await silent.run({ modelIds: ["gpt-image-1"] }))[0]).toMatchObject({ ok: true, mode: "presence", reason: "unverified", skippedExpensive: true });
  });

  test("a failed live test carries the failing step, masked", async () => {
    const secret = "sk-live-STEP-0123456789abcdef";
    registerSecret(secret);
    const h = probes({
      llm: {
        probe: async (providerId, modelId) => {
          if (modelId === "chat-1") throw new Error("socket hang up " + secret);
          return { providerId, modelId, ok: false, steps: [{ name: "basic_inference", ok: true, latencyMs: 30, detail: "" }, { name: "tool_calling", ok: false, latencyMs: 20, detail: "upstream HTTP 400: bad tools " + secret }] };
        },
      },
    });
    await h.login();
    const results = await h.run({ modelIds: ["chat-0", "chat-1"] });
    expect(results[0]).toMatchObject({ ok: false, mode: "live", latencyMs: 50 });
    expect(results[0]!.detail).toContain("400");
    expect(results[1]).toMatchObject({ ok: false, mode: "live" });
    expect(results[1]!.detail).toContain("socket hang up");
    expect(JSON.stringify(results)).not.toContain(secret);
  });

  test("without the media client an embedding model is only checked for presence", async () => {
    const h = probes({ multimodal: false });
    await h.login();
    expect((await h.run({ modelIds: ["text-embedding-3-small"] }))[0]).toMatchObject({ kind: "embedding", ok: true, mode: "presence", reason: "no_live_probe" });
  });

  test("refuses a malformed request, and needs the admin session and the CSRF token", async () => {
    const h = probes();
    const body = { modelIds: ["chat-0"] };
    expect((await h.call(models + "/probe-batch", "POST", body, {}, false)).status).toBe(401);
    await h.login();
    expect((await h.call(models + "/probe-batch", "POST", body, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect((await h.call(models + "/probe-batch", "POST", body, { "x-csrf-token": "" })).status).toBe(403);
    expect((await h.call(models + "/probe-batch", "POST", { modelIds: [] })).status).toBe(400);
    expect((await h.call(models + "/probe-batch", "POST", { modelIds: Array.from({ length: 31 }, (_, index) => "m-" + index) })).status).toBe(400);
    expect((await h.call(models + "/probe-batch", "POST", { modelIds: ["chat-0", "chat-0"] })).status).toBe(400);
    expect((await h.call(models + "/probe-batch", "POST", { modelIds: ["chat-0"], includeExpensive: "yes" })).status).toBe(400);
    expect((await h.call(models + "/probe-batch", "POST", { modelIds: ["chat-0", "gpt-image-1", "never-saved"], includeExpensive: true })).status).toBe(400);
    expect(h.listings()).toBe(0);
    expect((await h.call(models + "/probe-batch", "GET")).status).toBe(404);
    expect((await h.call("providers/nobody/models/probe-batch", "POST", body)).status).toBe(404);
    expect(h.text).toEqual([]);
    expect(h.media).toEqual([]);
  });
});

describe("the decision slot", () => {
  test("PUT /api/llm/slots/decision takes a decision model without generation settings, and round-trips", async () => {
    const { call, login, save, repos } = fixture();
    save("acme-judge-1", { kind: "decision" });
    save("whisper-1");
    await login();
    const put = await call("llm/slots/decision", "PUT", { providerId: GATEWAY, modelId: "acme-judge-1" });
    expect(put.status).toBe(200);
    // The slot's own defaults fill what the console leaves out.
    expect(await put.json()).toMatchObject({ slot: "decision", providerId: GATEWAY, modelId: "acme-judge-1", temperature: 0, maxTokens: 512, timeoutMs: 15_000, fallbacks: [] });
    const { slots } = await (await call("llm/slots")).json() as { slots: Array<{ slot: string; modelId: string; timeoutMs: number }> };
    expect(slots).toEqual([expect.objectContaining({ slot: "decision", modelId: "acme-judge-1", timeoutMs: 15_000 })]);
    // The catalog and the batch removal know the slot holds the model.
    expect(await (await call(models + "/batch", "DELETE", { modelIds: ["acme-judge-1"] })).json()).toEqual({ deleted: [], skippedInUse: [{ modelId: "acme-judge-1", slots: ["decision"] }] });

    // A timeout of its own is kept; a model of another kind is refused and the slot stays as it was.
    expect((await call("llm/slots/decision", "PUT", { providerId: GATEWAY, modelId: "acme-judge-1", timeoutMs: 8_000, fallbacks: [] })).status).toBe(200);
    expect(repos.providers.getSlot("decision")).toMatchObject({ modelId: "acme-judge-1", timeoutMs: 8_000 });
    const wrong = await call("llm/slots/decision", "PUT", { providerId: GATEWAY, modelId: "whisper-1" });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ code: "MODEL_KIND" });
    expect(repos.providers.getSlot("decision")).toMatchObject({ modelId: "acme-judge-1" });
    // A decision model is no chat model either.
    expect((await call("llm/slots/chat", "PUT", { providerId: GATEWAY, modelId: "acme-judge-1", temperature: 0.7, maxTokens: 1024, timeoutMs: 60_000 })).status).toBe(400);

    expect(await (await call("llm/slots/decision", "DELETE")).json()).toEqual({ cleared: true });
    expect(await (await call("llm/slots")).json()).toEqual({ slots: [] });
    expect((await call("llm/slots/decision", "PUT", { providerId: GATEWAY, modelId: "acme-judge-1" }, { "x-csrf-token": "wrong" })).status).toBe(403);
  });
});

describe("the console's own rules", () => {
  test("an endpoint path pasted after the base address is found and cut", () => {
    for (const tail of ["images/edits", "images/generations", "decisions", "interactions", "videos", "rerank", "chat/completions", "audio/speech"]) {
      expect(endpointTail("https://example.test/v1/" + tail), tail).toBe("/" + tail);
      expect(withoutTail("https://example.test/v1/" + tail), tail).toBe("https://example.test/v1");
    }
    expect(endpointTail("https://example.test/v1")).toBe("");
  });

  test("a name's kind is read the way the service reads it", () => {
    const names = [
      "gpt-4o-realtime-preview", "omni-moderation-latest", "sora-2", "lyria-2", "whisper-1", "gpt-image-1", "gpt-4o-mini-tts", "text-embedding-3-small", "plain-model",
      "gpt-6-luna", "gpt-6-luna-2026-03-01", "acme/gpt-6-luna:free", "bge-reranker-v2", "veo-3", "gemini-omni-1", "nano-banana-2", "gemini-2.5-flash-live", "kling-v2", "gpt-4o-transcribe-diarize",
    ];
    expect(names.map(kindFromName)).toEqual([
      "realtime", "moderation", "video", "music", "stt", "image", "tts", "embedding", "chat",
      "decision", "decision", "decision", "decision", "video", "video", "image", "realtime", "video", "stt",
    ]);
    // The same answers as the gateway's own rule, where it has one.
    for (const name of names) expect(mediaKindOf(name) ?? (name === "kling-v2" ? "video" : "chat"), name).toBe(kindFromName(name));
  });
});
