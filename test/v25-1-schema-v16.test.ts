import { expect, spyOn, test } from "bun:test";
import { rerunnable, TaskRecovery } from "../src/agent/recovery";
import type { Provider } from "../src/db/repo/providers";
import { ActionTokenStore } from "../src/format/action-tokens";
import { setLlmEgress } from "../src/llm/adapters/http";
import { defaultEndpointCaps, effectiveEndpointCaps, noteEndpointUnsupported, probeProviderEndpoints } from "../src/llm/endpoint-caps";
import { PROVIDER_PRESETS } from "../src/llm/presets";
import { Runner } from "../src/scheduler/runner";
import * as ssrf from "../src/web/ssrf";
import { freshRepos, GROUP_SCOPE, OWNER_DM, silentLog } from "./helpers";

const provider: Provider = {
  id: "p", protocol: "openai", baseUrl: "https://provider.invalid/v1", apiKey: "never-print-this-key",
  apiKeys: [], extraHeaders: {}, enabled: true, updatedAt: 0,
};

test("endpoint overrides survive edits, invalid flags, and runtime observations on pinned endpoints", () => {
  const repos = freshRepos();
  using db = repos.db;
  const { providers } = repos;
  expect(providers.upsert(provider).endpointCaps).toEqual({});
  providers.updateEndpointCaps("p", { responses: true, files: null });
  providers.updateEndpointCaps("p", { models: false });
  noteEndpointUnsupported(repos, "p", "responses");
  noteEndpointUnsupported(repos, "p", "files");
  expect(providers.upsert(provider).endpointCaps).toEqual({ responses: true, models: false });
  expect(effectiveEndpointCaps(providers.get("p")!)).toMatchObject({ files: false, responses: true });
  db.run(`UPDATE providers SET endpoint_caps_json = '{"images":true,"models":0,"unexpected":true}'`);
  expect(providers.get("p")?.endpointCaps).toEqual({ images: true });
  db.run("UPDATE providers SET endpoint_caps_json = 'broken'");
  expect(providers.get("p")?.endpointCaps).toEqual({});
});

test("model capabilities and probe history survive unrelated updates and stay on their own model", () => {
  const { db, providers } = freshRepos();
  using _db = db;
  providers.upsert(provider);
  const model = { providerId: "p", modelId: "m", displayName: "", enabled: true, protocol: null, baseUrl: null, supportsVision: true };
  providers.upsertModel({ ...model, capabilities: { videoIn: true, resolutions: ["1K", "2K"] } });
  expect(providers.recordModelProbe("p", "missing", true, 1)).toBe(false);
  expect(providers.recordModelProbe("p", "m", false, 2)).toBe(true);
  providers.upsertModel({ ...model, capabilities: { audioIn: false } });
  expect(providers.upsertModel(model)).toMatchObject({
    capabilities: { videoIn: true, resolutions: ["1K", "2K"], audioIn: false }, lastProbedAt: 2, lastProbeOk: false,
  });
  providers.upsertModel({ ...model, capabilities: { videoIn: null, audioIn: null } });
  expect(db.query("SELECT capabilities_json FROM provider_models").get()).toEqual({ capabilities_json: '{"resolutions":["1K","2K"]}' });
  providers.recordModelProbe("p", "m", true, 3);
  expect(providers.getModel("p", "m")).toMatchObject({ lastProbedAt: 3, lastProbeOk: true });
  expect(providers.upsertModel({ ...model, modelId: "n" })).toMatchObject({ capabilities: {}, lastProbedAt: null, lastProbeOk: null });
});

const session = {
  scopeKey: GROUP_SCOPE, ownerUserId: "7", messageId: "42", mediaKind: "image",
  providerId: "p", modelId: "m", transport: "interactions", interactionId: "i", thoughtSignature: "sig",
};

test("scoped media lookups, uniqueness, ordering, expiry and safe metadata", () => {
  const { db, mediaSessions: sessions } = freshRepos();
  using _db = db;
  const first = sessions.create({ ...session, meta: {
    width: 512, prompt: "private".repeat(2000), apiKey: provider.apiKey, nested: { token: "secret" },
  } });
  expect(first.expiresAt - first.createdAt).toBe(14 * 86_400_000);
  expect(db.query("SELECT meta_json FROM media_sessions").get()).toEqual({ meta_json: '{"width":512}' });
  expect(sessions.getById(first.id, GROUP_SCOPE)).toEqual(first);
  expect(sessions.getById(first.id, OWNER_DM)).toBeNull();
  expect(sessions.getByMessage(OWNER_DM, "42")).toBeNull();
  expect(() => sessions.create(session)).toThrow(/UNIQUE/);
  const other = sessions.create({ ...session, scopeKey: OWNER_DM });
  expect(sessions.getByMessage(OWNER_DM, "42")).toEqual(other);
  const child = sessions.create({ ...session, messageId: "43", parentId: first.id });
  const now = Date.now();
  const expired = sessions.create({ ...session, messageId: "44", expiresAt: now });
  expect(sessions.getById(expired.id, GROUP_SCOPE)).toBeNull();
  expect(sessions.getByMessage(GROUP_SCOPE, "44")).toBeNull();
  expect(sessions.listByScope(GROUP_SCOPE)).toEqual([child, first]);
  expect(sessions.listByScope(GROUP_SCOPE, 1)).toEqual([child]);
  expect(sessions.pruneExpired(now - 1)).toBe(0);
  expect(sessions.pruneExpired(now)).toBe(1);
  expect(sessions.getByMessage(GROUP_SCOPE, "42")).toEqual(first);
});

test("media session page sizes default to 20 for non-finite values and stay within 1..200", () => {
  const { db, mediaSessions } = freshRepos();
  using _db = db;
  for (let i = 0; i < 201; i++) mediaSessions.create({ ...session, messageId: String(i) });
  for (const limit of [NaN, Infinity, -Infinity]) expect(mediaSessions.listByScope(GROUP_SCOPE, limit)).toHaveLength(20);
  expect(mediaSessions.listByScope(GROUP_SCOPE, 0)).toHaveLength(1);
  expect(mediaSessions.listByScope(GROUP_SCOPE, 201)).toHaveLength(200);
});

test("daily housekeeping removes media references at the expiry boundary", () => {
  const repos = freshRepos();
  using db = repos.db;
  const now = Date.now();
  repos.mediaSessions.create({ ...session, expiresAt: now });
  repos.mediaSessions.create({ ...session, messageId: "43", expiresAt: now + 1 });
  const runner = new Runner({ repos, verification: { expireDue: async () => 0 }, pool: { refill: () => undefined }, timeZone: "UTC", log: silentLog });
  expect(runner.housekeeping(now)).toBe(true);
  expect(db.query("SELECT message_id FROM media_sessions").all()).toEqual([{ message_id: "43" }]);
});

test("preset hosts use protocol-specific defaults and only explicit non-null overrides", () => {
  expect(defaultEndpointCaps(PROVIDER_PRESETS.openai)).toMatchObject({
    responses: true, decisions: true, files: true, images: true, embeddings: true, audioSpeech: true, audioTranscriptions: true,
  });
  expect(defaultEndpointCaps(PROVIDER_PRESETS.gemini)).toMatchObject({ interactions: true, files: true, images: true, embeddings: true });
  expect(defaultEndpointCaps(PROVIDER_PRESETS.anthropic).chatCompletions).toBe(false);
  expect(defaultEndpointCaps({ ...provider, baseUrl: "https://api.openai.com.example.org/v1" })).toMatchObject({
    chatCompletions: true, models: true, responses: null, decisions: null, files: null,
  });
  expect(effectiveEndpointCaps({ ...PROVIDER_PRESETS.openai, endpointCaps: { files: false, responses: null, interactions: true } }))
    .toMatchObject({ responses: true, files: false, interactions: false });
});

test("route probes use provider egress, at most three bodyless requests, and classify only conclusive statuses", async () => {
  const seen: Array<[string, string | undefined, unknown, unknown, unknown]> = [];
  const status: Record<string, number> = { models: 400, responses: 422, decisions: 404, files: 405 };
  let active = 0, peak = 0;
  setLlmEgress((id) => ({ proxy: `http://proxy.example/${id}` }));
  try {
    const result = await probeProviderEndpoints(provider, async (url, init) => {
      const path = new URL(url).pathname;
      seen.push([path, init.method, init.body, init.redirect, init.proxy]);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      if (path.endsWith("/responses")) return Response.json({ error: { param: "input" } }, { status: 422 });
      return new Response(null, { status: status[path.slice(4)] });
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(seen).toEqual(Object.keys(status).map((key) => [
      "/v1/" + key, key === "models" || key === "files" ? "GET" : "POST", undefined, "error", "http://proxy.example/p",
    ]));
    expect(result).toEqual({ caps: { responses: true, decisions: false, files: false }, errors: { models: "HTTP 400" } });
  } finally {
    setLlmEgress(null);
  }
});

test("proxy routing and refusal both precede any local destination lookup", async () => {
  const relay = { ...provider, baseUrl: "https://relay.example/v1" };
  const pin = spyOn(ssrf, "pinPublicDestination").mockRejectedValue(new Error("unexpected local DNS"));
  const requests: string[] = [];
  const send = async (url: string, init: BunFetchRequestInit) => {
    requests.push(url);
    expect(init.proxy).toBe("http://proxy.example");
    expect(init.tls).toBeUndefined();
    expect(new Headers(init.headers).has("host")).toBe(false);
    return Response.json({ data: [], id: "ok" });
  };
  try {
    setLlmEgress(() => ({ proxy: "http://proxy.example" }));
    expect((await probeProviderEndpoints(relay, send)).errors).toEqual({});
    expect(requests).toEqual(["models", "responses", "decisions", "files"].map((key) => relay.baseUrl + "/" + key));
    requests.length = 0;
    for (const baseUrl of ["file:///tmp", "https://user@relay.example", "https://:pass@relay.example", "https://relay.example?q", "https://relay.example/#x"]) {
      await expect(probeProviderEndpoints({ ...relay, baseUrl }, send)).rejects.toThrow("Invalid provider address");
    }
    setLlmEgress(() => { throw new Error(provider.apiKey); });
    await expect(probeProviderEndpoints(relay, send)).rejects.toThrow(/blocked/);
    expect(requests).toHaveLength(0);
    expect(pin).not.toHaveBeenCalled();
  } finally {
    pin.mockRestore();
    setLlmEgress(null);
  }
});

test("direct probes reach an operator's loopback gateway and stop at redirects", async () => {
  const paths: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    paths.push(path);
    if (path === "/v1/files") return Response.redirect(new URL("/redirected", req.url));
    return Response.json({ data: [], id: "ok" });
  } });
  try {
    const result = await probeProviderEndpoints({ ...provider, baseUrl: server.url + "v1" });
    expect(paths.sort()).toEqual(["/v1/decisions", "/v1/files", "/v1/models", "/v1/responses"]);
    expect(result.caps).toEqual({ models: true, decisions: true, responses: true });
    expect(result.errors.files).toBeDefined();
  } finally {
    server.stop(true);
  }
});

test("auth, transport and temporary errors leave support unknown and never expose the key", async () => {
  const result = await probeProviderEndpoints(provider, async (url) => {
    if (url.endsWith("/files")) throw new Error(provider.apiKey);
    const status = url.endsWith("/responses") ? 401 : url.endsWith("/decisions") ? 403 : url.endsWith("/models") ? 200 : 429;
    return new Response(provider.apiKey, { status });
  });
  expect(result.caps).toEqual({});
  expect(result.errors.responses).toMatch(/auth.*401/i);
  expect(result.errors.decisions).toMatch(/auth.*403/i);
  expect(result.errors.models).toContain("200");
  expect(result.errors.interactions).toBeUndefined();
  expect(result.errors.files).toBeDefined();
  expect(JSON.stringify(result)).not.toContain(provider.apiKey);
  let requests = 0;
  const send = async () => { requests++; return new Response(); };
  await expect(probeProviderEndpoints(provider, send, AbortSignal.abort(provider.apiKey))).rejects.toThrow("Endpoint probe aborted");
  expect(requests).toBe(0);
});

test("interrupted media jobs issue one localized notice without a rerun button even with a prompt", async () => {
  const { db, durableTasks: tasks, settings } = freshRepos();
  using _db = db;
  const task = tasks.insert({
    id: "job", kind: "media_job", scopeKey: GROUP_SCOPE, instanceId: "main", chatId: "1", title: "Image",
    status: "running", payload: { prompt: "private" }, caller: { id: "7", name: "user", isOwner: true, caps: [] },
  });
  expect(rerunnable(task)).toBe(false);
  const notices: string[] = [];
  const recovery = new TaskRecovery({
    tasks, settings, actions: new ActionTokenStore(), log: silentLog,
    port: {
      localeOf: () => "en", sendHtml: async () => [],
      sendRichMarkdown: async (_scope, text, options) => {
        expect(options?.buttons).toBeUndefined();
        notices.push(text);
        return [];
      },
    },
    owners: { isOwner: () => true }, auth: { capabilitiesFor: async () => new Set() },
    background: { spawn: () => { throw new Error("unexpected rerun"); } },
    services: () => { throw new Error("unexpected service lookup"); },
  });
  expect(recovery.markInterrupted()).toHaveLength(1);
  expect(tasks.get(task.id)?.status).toBe("interrupted");
  expect(await recovery.deliverPending()).toBe(0);
  expect(await recovery.deliverPending()).toBe(0);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("media job");
  expect(notices[0]).not.toContain("private");
});
