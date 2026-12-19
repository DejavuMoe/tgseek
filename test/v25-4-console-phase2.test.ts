import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OwnerDirectory } from "../src/auth";
import { endpointSchema, extendedSchema, type Provider } from "../src/db/repo/providers";
import { setLlmEgress } from "../src/llm/adapters/http";
import { probeProviderEndpoints } from "../src/llm/endpoint-caps";
import { LlmRegistry } from "../src/llm/registry";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings, runtimeSettingsSchema } from "../src/settings";
import { WebAdminServer } from "../src/web-admin";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import type { EndpointProbeReport, Provider as ProviderView, ProviderModel, RuntimeSettingsValues } from "../web-admin/src/lib/types";
import {
  endpointPin, endpointPinValue, endpointProbeProblem, endpointState, EXTENDED_CAPS, extendedCapsPatch, lastProbe, PROVIDER_ENDPOINTS, statedOf,
} from "../web-admin/src/views/models/capabilities";
import {
  MEDIA_BOUNDS, MEDIA_DAILY_LIMITS, mediaNumberOk, mediaPatch, mediaSettingsOf, VIDEO_READ_MODES, type MediaNumberKey,
} from "../web-admin/src/views/models/media";
import { freshRepos, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";

// v0.6.25 V25-4: what the console's Phase 2 controls talk to and how they read it. A provider's sub-endpoints with a
// manual answer each and the probe that asks which routes exist; a saved model's last live test and its stated
// multimodal abilities; the media part of the runtime settings. Every route is behind the admin session.

const zh = ZH as Record<string, string>;
const en = EN as Record<string, string>;
const ADMIN = { username: "admin", password: "correct horse battery" };
const PASSWORD_HASH = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const KEY = "test-provider-key-never-in-an-answer";
const VIEWS = join(import.meta.dir, "../web-admin/src/views");

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  setLlmEgress(null);
  while (cleanup.length) await cleanup.pop()!();
});

/** The service with its console API and a provider `p`; `upstream` answers for the provider, by path. */
async function fixture(upstream: (path: string, method: string) => Response = () => new Response(null, { status: 400 })) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const asked: string[] = [];
  // The provider is reached through a proxy, as an operator may route it: the probe then needs no public address.
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    asked.push(req.method + " " + path);
    return upstream(path, req.method);
  } });
  cleanup.push(() => proxy.stop(true));
  setLlmEgress(() => ({ proxy: { url: proxy.url.href, respectNoProxy: false } }));
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: ADMIN.username, passwordHash: PASSWORD_HASH, bootstrapTokenHash: null, mustSetup: false });
  const runtimeSettings = new RuntimeSettings(repos.settings);
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, owners: new OwnerDirectory(repos.owners), playbooks: new PlaybookRegistry(),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), llm: new LlmRegistry(repos, silentLog), runtimeSettings,
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
  }, { ...repos, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port + "/api/";
  const headers = new Headers({ "content-type": "application/json" });
  const call = (path: string, method = "GET", body?: unknown) =>
    fetch(base + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  async function login() {
    const response = await call("auth/login", "POST", ADMIN);
    expect(response.status).toBe(200);
    headers.set("cookie", response.headers.get("set-cookie")!.split(";")[0]!);
    headers.set("x-csrf-token", (await response.json() as { csrfToken: string }).csrfToken);
  }
  repos.providers.upsert({ id: "p", protocol: "openai", baseUrl: "http://provider.invalid/v1", apiKey: KEY, extraHeaders: { "x-team": "blue" }, enabled: true });
  const providerView = async () => (await (await call("providers")).json() as { providers: ProviderView[] }).providers.find((item) => item.id === "p")!;
  return { repos, runtimeSettings, asked, call, login, providerView };
}

describe("console Phase 2: the dictionary and the views", () => {
  const NEW_KEYS = Object.keys(zh).filter((key) => /^(?:ep|media)\.|^mdrawer\.ext|^probe\.last/.test(key));

  test("every new text exists in both languages, with the same values in it", () => {
    expect(NEW_KEYS.length).toBeGreaterThanOrEqual(60);
    const names = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))].sort().join(",");
    for (const key of NEW_KEYS) {
      expect(en[key], key).toBeString();
      expect(zh[key]!.trim().length, key).toBeGreaterThan(0);
      expect(en[key]!.trim().length, key).toBeGreaterThan(0);
      expect(names(en[key]!), key).toBe(names(zh[key]!));
      // An English text is English: no key was left with its Chinese wording.
      expect(/[\u3400-\u9fff]/.test(en[key]!), key).toBe(false);
    }
    expect(Object.keys(en).filter((key) => /^(?:ep|media)\.|^mdrawer\.ext|^probe\.last/.test(key)).sort()).toEqual([...NEW_KEYS].sort());
  });

  test("every name the helper modules point at is a key of the dictionary", () => {
    const pointed = [
      ...PROVIDER_ENDPOINTS.map((item) => item.name), ...EXTENDED_CAPS.flatMap((item) => [item.label, item.hint]),
      ...VIDEO_READ_MODES.flatMap((item) => [item.label, item.hint]), ...MEDIA_DAILY_LIMITS.map((item) => item.label),
    ];
    for (const key of pointed) {
      expect(zh[key], key).toBeString();
      expect(en[key], key).toBeString();
    }
    expect(new Set(pointed).size).toBe(pointed.length);
  });

  test("the new views render text only through t(), never as HTML, and carry no text of their own", () => {
    for (const file of ["models/EndpointPanel.svelte", "models/MediaDrawer.svelte", "models/ModelDrawer.svelte", "Models.svelte"]) {
      const text = readFileSync(join(VIEWS, file), "utf8");
      expect(text.includes("{@html"), file).toBe(false);
      expect(/[\u3400-\u9fff]/.test(text), file).toBe(false);
      expect(/\sstyle=/.test(text), file).toBe(false);
    }
    // A reason from the probe reaches the page only as one of five fixed texts.
    const panel = readFileSync(join(VIEWS, "models/EndpointPanel.svelte"), "utf8");
    expect(panel).toContain("{reasonText(reason)}");
    expect(panel).not.toMatch(/\{reason\}/);
  });
});

describe("console Phase 2: sub-endpoints", () => {
  test("the console lists every sub-endpoint the service stores, apart from chat completions", () => {
    const stored = Object.keys(endpointSchema.shape).filter((key) => key !== "chatCompletions").sort();
    expect(PROVIDER_ENDPOINTS.map((item): string => item.key).sort()).toEqual(stored);
    expect(PROVIDER_ENDPOINTS).toHaveLength(9);
  });

  test("a pin reads and writes the three stored answers", () => {
    const caps = { responses: true, files: false, decisions: null };
    expect([endpointPin(caps, "responses"), endpointPin(caps, "files"), endpointPin(caps, "decisions"), endpointPin(caps, "images"), endpointPin(undefined, "models")])
      .toEqual(["on", "off", "auto", "auto", "auto"]);
    expect([endpointPinValue("on"), endpointPinValue("off"), endpointPinValue("auto")]).toEqual([true, false, null]);
    expect(endpointState({ models: true, files: false, images: null }, "models")).toBe("on");
    expect(endpointState({ models: true, files: false, images: null }, "files")).toBe("off");
    expect(endpointState({ models: true, files: false, images: null }, "images")).toBe("auto");
    // What the console sends for a pin is what the service's schema takes.
    for (const pin of ["auto", "on", "off"] as const) {
      expect(endpointSchema.strict().safeParse({ decisions: endpointPinValue(pin) }).success, pin).toBe(true);
    }
  });

  test("every reason the probe can give is one the console words; anything else is never repeated", async () => {
    const provider: Provider = {
      id: "p", protocol: "openai", baseUrl: "http://provider.invalid/v1", apiKey: KEY, apiKeys: [], extraHeaders: {}, endpointCaps: {}, enabled: true, updatedAt: 0,
    };
    setLlmEgress(() => ({ proxy: { url: "http://127.0.0.1:9", respectNoProxy: false } }));
    const statuses: Record<string, number> = { models: 401, responses: 403, decisions: 500, files: 429 };
    const report = await probeProviderEndpoints(provider, async (url) => {
      const key = new URL(url).pathname.split("/").pop()!;
      if (key === "interactions") throw new Error("socket closed: " + KEY);
      return new Response(KEY, { status: statuses[key] ?? 400 });
    });
    expect(Object.keys(report.errors).sort()).toEqual(["decisions", "files", "models", "responses"]);
    expect(endpointProbeProblem(report.errors.models!)).toEqual({ kind: "auth", status: "401" });
    expect(endpointProbeProblem(report.errors.responses!)).toEqual({ kind: "auth", status: "403" });
    expect(endpointProbeProblem(report.errors.decisions!)).toEqual({ kind: "http", status: "500" });
    expect(endpointProbeProblem(report.errors.files!)).toEqual({ kind: "http", status: "429" });
    expect(report.errors.interactions).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain(KEY);
    const aborted = new AbortController();
    const late = probeProviderEndpoints(provider, async () => { aborted.abort(); throw new Error("aborted"); }, aborted.signal);
    await expect(late).rejects.toThrow("Endpoint probe aborted");
    expect(endpointProbeProblem("Endpoint probe aborted")).toEqual({ kind: "aborted" });
    for (const other of ["", "HTTP 5000", "HTTP 401 " + KEY, "Authentication or permission denied (HTTP 401) " + KEY, "<b>HTTP 500</b>", "upstream said " + KEY]) {
      expect(endpointProbeProblem(other), other).toEqual({ kind: "unknown" });
    }
  });

  test("a probe needs the session and the token; its answer names what was found, why the rest is open, and no key", async () => {
    const { repos, asked, call, login, providerView } = await fixture((path) => {
      if (path.endsWith("/models")) return Response.json({ data: [] });
      if (path.endsWith("/responses")) return Response.json({ error: { param: "model", message: KEY } }, { status: 400 });
      if (path.endsWith("/decisions")) return new Response(KEY, { status: 404 });
      if (path.endsWith("/files")) return new Response(KEY, { status: 401 });
      return new Response(KEY, { status: 500 });
    });
    const probe = "providers/p/probe-endpoints";
    expect((await call(probe, "POST")).status).toBe(401);
    await login();
    expect((await call("providers/nobody/probe-endpoints", "POST")).status).toBe(404);
    expect(asked).toEqual([]);

    const before = await providerView();
    expect(before.endpointCaps).toEqual({});
    expect(Object.keys(before.effectiveEndpointCaps!).sort()).toEqual([...PROVIDER_ENDPOINTS.map((item) => item.key), "chatCompletions"].sort());
    expect(PROVIDER_ENDPOINTS.map((item) => endpointState(before.effectiveEndpointCaps, item.key))).toEqual(["auto", "auto", "off", "auto", "auto", "auto", "auto", "auto", "on"]);

    const response = await call(probe, "POST");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(KEY);
    const report = JSON.parse(text) as EndpointProbeReport;
    const probed = { models: true, responses: true, decisions: false };
    expect(report).toMatchObject({
      endpointCaps: {}, probed, detectedEndpointCaps: probed,
      applicableEndpointCaps: ["models", "chatCompletions", "responses", "decisions", "files", "audioSpeech", "audioTranscriptions", "images", "embeddings"],
      probeableEndpointCaps: ["models", "responses", "decisions", "files"], effectiveEndpointCaps: report.effective,
    });
    expect(report.caps).toEqual({});
    expect(PROVIDER_ENDPOINTS.map((item) => endpointState(report.effective, item.key))).toEqual(["on", "off", "off", "auto", "auto", "auto", "auto", "auto", "on"]);
    expect(endpointProbeProblem(report.errors.files!)).toEqual({ kind: "auth", status: "401" });
    expect(Object.keys(report.errors)).toEqual(["files"]);
    // The probe asks four routes once each, with no model and no upload.
    expect([...asked].sort()).toEqual(["GET /v1/files", "GET /v1/models", "POST /v1/decisions", "POST /v1/responses"]);

    // The next page load shows the same answers, and the provider is otherwise as it was.
    const after = await providerView();
    expect(after.endpointCaps).toEqual({});
    expect(after).toMatchObject({ detectedEndpointCaps: probed });
    expect(after.effectiveEndpointCaps).toEqual(report.effective);
    expect(JSON.stringify(after)).not.toContain(KEY);
    expect(repos.providers.get("p")).toMatchObject({ apiKey: KEY, baseUrl: "http://provider.invalid/v1", extraHeaders: { "x-team": "blue" }, enabled: true });
  });

  test("a provider on this machine is probed directly; an address that is not a plain http(s) one fails as a whole, and a redirect is not followed", async () => {
    const { repos, call, login } = await fixture();
    await login();
    // No proxy from here on: the probe connects to the address itself.
    setLlmEgress(null);
    const asked: string[] = [];
    const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      const path = new URL(req.url).pathname;
      asked.push(req.method + " " + path);
      if (path.startsWith("/moved/")) return new Response(null, { status: 302, headers: { location: "/v1/models" } });
      if (path.endsWith("/models")) return Response.json({ data: [] });
      return new Response(KEY, { status: path.endsWith("/files") ? 404 : 400 });
    } });
    cleanup.push(() => local.stop(true));
    const origin = "http://127.0.0.1:" + local.port;
    const provider = (id: string, baseUrl: string) => repos.providers.upsert({ id, protocol: "openai", baseUrl, apiKey: KEY, extraHeaders: {}, enabled: true });

    // A local model server (a loopback address) answers like any other provider.
    provider("local", origin + "/v1");
    const probed = await call("providers/local/probe-endpoints", "POST");
    expect(probed.status).toBe(200);
    const text = await probed.text();
    expect(text).not.toContain(KEY);
    const report = JSON.parse(text) as EndpointProbeReport;
    expect(report.caps).toEqual({});
    expect(report).toMatchObject({ probed: { models: true, files: false } });
    expect(report.errors).toEqual({ responses: "HTTP 400", decisions: "HTTP 400" });
    expect(PROVIDER_ENDPOINTS.map((item) => endpointState(report.effective, item.key))).toEqual(["auto", "auto", "off", "off", "auto", "auto", "auto", "auto", "on"]);
    expect([...asked].sort()).toEqual(["GET /v1/files", "GET /v1/models", "POST /v1/decisions", "POST /v1/responses"]);
    expect(repos.providers.get("local")!.endpointCaps).toEqual({});

    // Not http(s), credentials in the address, a query or a fragment: refused before any request, in the service's
    // own words, and nothing is stored.
    asked.length = 0;
    const refused = { scheme: "ftp://127.0.0.1:" + local.port + "/v1", credentials: "http://user:secret@127.0.0.1:" + local.port + "/v1", query: origin + "/v1?team=blue", fragment: origin + "/v1#top" };
    for (const [id, baseUrl] of Object.entries(refused)) {
      provider(id, baseUrl);
      const response = await call("providers/" + id + "/probe-endpoints", "POST");
      expect(response.status, id).toBe(502);
      const body = await response.text();
      expect(JSON.parse(body), id).toMatchObject({ code: "ENDPOINT_PROBE_FAILED" });
      for (const hidden of [KEY, "127.0.0.1", "secret", "team=blue"]) expect(body.includes(hidden), id + " " + hidden).toBe(false);
      expect(repos.providers.get(id)!.endpointCaps, id).toEqual({});
    }
    expect(asked).toEqual([]);

    // A redirect is not followed: every route stays open with a reason the console words, and the place it pointed
    // to is never asked.
    provider("moved", origin + "/moved");
    const moved = await call("providers/moved/probe-endpoints", "POST");
    expect(moved.status).toBe(200);
    const movedReport = await moved.json() as EndpointProbeReport;
    expect(movedReport.caps).toEqual({});
    expect(Object.keys(movedReport.errors).sort()).toEqual(["decisions", "files", "models", "responses"]);
    for (const reason of Object.values(movedReport.errors)) expect(endpointProbeProblem(reason!)).toEqual({ kind: "network" });
    expect(asked.filter((line) => !line.includes(" /moved/"))).toEqual([]);
    expect(repos.providers.get("moved")!.endpointCaps).toEqual({});
  });

  test("a manual answer goes alone, is kept beside the others and leaves the key, the address and the headers alone", async () => {
    const { repos, call, login, providerView } = await fixture();
    expect((await call("providers/p", "PUT", { endpointCaps: { decisions: true } })).status).toBe(401);
    await login();
    const pinned = await call("providers/p", "PUT", { endpointCaps: { decisions: endpointPinValue("on") } });
    expect(pinned.status).toBe(200);
    const pinnedText = await pinned.text();
    expect(pinnedText).not.toContain(KEY);
    expect(JSON.parse(pinnedText)).toMatchObject({ id: "p", endpointCaps: { decisions: true }, effectiveEndpointCaps: { decisions: true, models: true } });
    expect((await call("providers/p", "PUT", { endpointCaps: { files: endpointPinValue("off") } })).status).toBe(200);
    expect((await providerView()).endpointCaps).toEqual({ decisions: true, files: false });
    // "Auto" clears one answer and no other.
    const cleared = await (await call("providers/p", "PUT", { endpointCaps: { decisions: endpointPinValue("auto") } })).json() as ProviderView;
    expect(cleared.endpointCaps).toEqual({ files: false });
    expect([endpointPin(cleared.endpointCaps, "decisions"), endpointState(cleared.effectiveEndpointCaps, "decisions"), endpointState(cleared.effectiveEndpointCaps, "files")])
      .toEqual(["auto", "auto", "off"]);
    expect(repos.providers.get("p")).toMatchObject({ apiKey: KEY, baseUrl: "http://provider.invalid/v1", extraHeaders: { "x-team": "blue" }, enabled: true, protocol: "openai" });
    // Anything but true, false or null, and a name the service does not know, is refused and changes nothing.
    for (const endpointCaps of [{ files: "on" }, { files: 1 }, { nothing: true }]) {
      expect((await call("providers/p", "PUT", { endpointCaps })).status, JSON.stringify(endpointCaps)).toBe(400);
    }
    expect(repos.providers.get("p")!.endpointCaps).toEqual({ files: false });
  });
});

describe("console Phase 2: a model's last test and its multimodal abilities", () => {
  test("model tests follow effective protocol and kind, and presence never generates media", async () => {
    const { call, login, providerView, asked } = await fixture(() => Response.json({ data: [{ id: "lyria-4" }] }));
    await login();
    const path = "providers/p/models";
    for (const model of [{ modelId: "lyria-4" }, { modelId: "speech", kind: "realtime", protocol: "gemini" },
      { modelId: "gpt-6.2-sol", kind: "tts" }]) expect((await call(path, "POST", model)).status).toBe(200);
    expect((await providerView()).models).toEqual(expect.arrayContaining([
      expect.objectContaining({ modelId: "lyria-4", testMode: "presence" }),
      expect.objectContaining({ modelId: "speech", testMode: "none" }),
      expect.objectContaining({ modelId: "gpt-6.2-sol", effectiveVision: false, testMode: "live" }),
    ]));
    expect((await call(path + "/speech/test", "POST")).status).toBe(400);
    expect((await call("providers/p/test", "POST", { modelId: "speech" })).status).toBe(400);
    const batch = await call(path + "/probe-batch", "POST", { modelIds: ["speech"], includeExpensive: true });
    expect(batch.status).toBe(200);
    expect(await batch.json()).toEqual({ results: [
      { modelId: "speech", kind: "realtime", ok: false, mode: "unsupported", latencyMs: 0, reason: "unsupported_kind" },
    ] });
    expect(await (await call(path + "/lyria-4/test", "POST")).json()).toMatchObject({ ok: true, mode: "presence" });
    expect(asked).toEqual(["GET /v1/models"]);
  });

  test("the mark needs both a time and an outcome", () => {
    expect(lastProbe({ lastProbedAt: 1_700_000_000_000, lastProbeOk: true })).toEqual({ ok: true, at: 1_700_000_000_000 });
    expect(lastProbe({ lastProbedAt: 1_700_000_000_000, lastProbeOk: false })).toEqual({ ok: false, at: 1_700_000_000_000 });
    for (const never of [{}, { lastProbedAt: null, lastProbeOk: null }, { lastProbedAt: 5, lastProbeOk: null }, { lastProbedAt: null, lastProbeOk: true }]) {
      expect(lastProbe(never), JSON.stringify(never)).toBeNull();
    }
  });

  test("the abilities the console edits are ones the service stores", () => {
    expect(EXTENDED_CAPS.map((item) => item.key)).toEqual(["audioIn", "videoIn", "interactions", "multiTurnImage"]);
    for (const { key } of EXTENDED_CAPS) expect(Object.keys(extendedSchema.shape), key).toContain(key);
  });

  test("only an ability that changed is sent, and auto takes a stated one back with null", () => {
    const untouched = { audioIn: "auto", videoIn: "auto", interactions: "auto", multiTurnImage: "auto" } as const;
    expect(statedOf(undefined)).toBe("auto");
    expect(extendedCapsPatch(undefined, untouched)).toBeUndefined();
    expect(extendedCapsPatch({}, { ...untouched, audioIn: "yes", multiTurnImage: "no" })).toEqual({ audioIn: true, multiTurnImage: false });
    const stored = { audioIn: true, interactions: false };
    expect(extendedCapsPatch(stored, { ...untouched, audioIn: "yes", interactions: "no" })).toBeUndefined();
    expect(extendedCapsPatch(stored, { ...untouched, audioIn: "no", interactions: "no" })).toEqual({ audioIn: false });
    // Back to "auto": null for what was stated, nothing for what never was.
    expect(extendedCapsPatch(stored, untouched)).toEqual({ audioIn: null, interactions: null });
    expect(extendedCapsPatch(stored, { ...untouched, audioIn: "yes", videoIn: "yes" })).toEqual({ videoIn: true, interactions: null });
    expect(JSON.stringify({ modelId: "m", capabilities: extendedCapsPatch(stored, { ...untouched, interactions: "no" }) })).toBe('{"modelId":"m","capabilities":{"audioIn":null}}');
    expect(JSON.stringify({ modelId: "m", capabilities: extendedCapsPatch({}, untouched) })).toBe('{"modelId":"m"}');
    // What the form sends is what the service's schema takes.
    expect(extendedSchema.strict().safeParse(extendedCapsPatch(stored, untouched)).success).toBe(true);
  });

  test("a model's abilities and last test come back with the provider list; a stated ability is kept until auto clears it", async () => {
    const { repos, call, login, providerView } = await fixture();
    await login();
    const models = "providers/p/models";
    expect((await call(models, "POST", { modelId: "chat-a" })).status).toBe(200);
    const model = async () => (await providerView()).models.find((item) => item.modelId === "chat-a") as ProviderModel;
    const fresh = await model();
    expect(fresh.capabilities).toEqual({});
    expect(lastProbe(fresh)).toBeNull();
    expect([typeof fresh.effective.audioIn, typeof fresh.effective.videoIn]).toEqual(["boolean", "boolean"]);

    const form = { audioIn: "yes", videoIn: "auto", interactions: "auto", multiTurnImage: "no" } as const;
    expect((await call(models, "POST", { modelId: "chat-a", capabilities: extendedCapsPatch(fresh.capabilities, form) })).status).toBe(200);
    expect((await model()).capabilities).toEqual({ audioIn: true, multiTurnImage: false });
    // A later save without abilities, or with one more, keeps what was stated.
    expect((await call(models, "POST", { modelId: "chat-a", displayName: "Chat A" })).status).toBe(200);
    expect((await call(models, "POST", { modelId: "chat-a", capabilities: { videoIn: true } })).status).toBe(200);
    expect((await model()).capabilities).toEqual({ audioIn: true, videoIn: true, multiTurnImage: false });
    // "Auto" on a stated ability: the form sends null for it alone, and the service forgets that one and no other.
    const stated = (await model()).capabilities;
    const back = extendedCapsPatch(stated, { audioIn: "auto", videoIn: "yes", interactions: "auto", multiTurnImage: "no" });
    expect(back).toEqual({ audioIn: null });
    const cleared = await call(models, "POST", { modelId: "chat-a", capabilities: back });
    expect(cleared.status).toBe(200);
    expect((await cleared.json() as ProviderModel).capabilities).toEqual({ videoIn: true, multiTurnImage: false });
    expect((await model()).capabilities).toEqual({ videoIn: true, multiTurnImage: false });
    expect(repos.providers.getModel("p", "chat-a")!.capabilities).toEqual({ videoIn: true, multiTurnImage: false });
    expect(statedOf((await model()).capabilities?.audioIn)).toBe("auto");
    // Clearing what was never stated changes nothing, and it can be stated again.
    expect((await call(models, "POST", { modelId: "chat-a", capabilities: { audioIn: null, interactions: null } })).status).toBe(200);
    expect((await model()).capabilities).toEqual({ videoIn: true, multiTurnImage: false });
    expect((await call(models, "POST", { modelId: "chat-a", capabilities: { audioIn: false } })).status).toBe(200);
    expect((await model()).capabilities).toEqual({ audioIn: false, videoIn: true, multiTurnImage: false });
    // Anything but true, false or null, and a name the service does not know, is refused and changes nothing.
    for (const capabilities of [{ audioIn: "yes" }, { audioIn: 1 }, { unknown: true }]) {
      expect((await call(models, "POST", { modelId: "chat-a", capabilities })).status, JSON.stringify(capabilities)).toBe(400);
    }
    expect((await model()).capabilities).toEqual({ audioIn: false, videoIn: true, multiTurnImage: false });

    repos.providers.recordModelProbe("p", "chat-a", false, 1_700_000_000_000);
    expect(lastProbe(await model())).toEqual({ ok: false, at: 1_700_000_000_000 });
    repos.providers.recordModelProbe("p", "chat-a", true, 1_700_000_060_000);
    expect(lastProbe(await model())).toEqual({ ok: true, at: 1_700_000_060_000 });
    expect(JSON.stringify(await providerView())).not.toContain(KEY);
  });
});

describe("console Phase 2: media settings", () => {
  const defaults = runtimeSettingsSchema.parse({});

  test("the form's modes, bounds and defaults are the service's", () => {
    expect(VIDEO_READ_MODES.map((item) => item.value)).toEqual([...runtimeSettingsSchema.shape.openaiVideoReadMode.unwrap().options]);
    expect(mediaSettingsOf({})).toEqual({
      openaiVideoReadMode: defaults.openaiVideoReadMode, mediaConcurrency: defaults.mediaConcurrency,
      mediaDailyLimitImage: defaults.mediaDailyLimitImage, mediaDailyLimitMusic: defaults.mediaDailyLimitMusic, mediaDailyLimitVideo: defaults.mediaDailyLimitVideo,
    });
    expect(MEDIA_DAILY_LIMITS.map((item) => item.key)).toEqual(["mediaDailyLimitImage", "mediaDailyLimitMusic", "mediaDailyLimitVideo"]);
    const takes = (key: MediaNumberKey, value: unknown) => runtimeSettingsSchema.partial().safeParse({ [key]: value }).success;
    for (const key of Object.keys(MEDIA_BOUNDS) as MediaNumberKey[]) {
      const { min, max } = MEDIA_BOUNDS[key];
      for (const value of [min, max, min - 1, max + 1, min + 0.5, null, "3"]) {
        expect(mediaNumberOk(key, value), key + " " + String(value)).toBe(takes(key, value));
      }
      expect([mediaNumberOk(key, min), mediaNumberOk(key, max), mediaNumberOk(key, min - 1), mediaNumberOk(key, max + 1)], key).toEqual([true, true, false, false]);
    }
    // Zero is "no limit" for a daily limit and never a valid number of jobs at once.
    expect([MEDIA_BOUNDS.mediaDailyLimitImage.min, MEDIA_BOUNDS.mediaDailyLimitMusic.min, MEDIA_BOUNDS.mediaDailyLimitVideo.min, MEDIA_BOUNDS.mediaConcurrency.min]).toEqual([0, 0, 0, 1]);
  });

  test("only what changed is sent; a cleared field sends nothing", () => {
    const current = mediaSettingsOf({});
    const same = { mediaConcurrency: 2, mediaDailyLimitImage: 20, mediaDailyLimitMusic: 2, mediaDailyLimitVideo: 2 };
    expect(mediaPatch(current, "auto", same)).toEqual({});
    expect(mediaPatch(current, "client", { ...same, mediaDailyLimitImage: 0, mediaConcurrency: 3 }))
      .toEqual({ openaiVideoReadMode: "client", mediaDailyLimitImage: 0, mediaConcurrency: 3 });
    expect(mediaPatch(current, "auto", { ...same, mediaDailyLimitVideo: null })).toEqual({});
  });

  test("the settings are saved field by field, read back, and refused outside their bounds", async () => {
    const { repos, runtimeSettings, call, login } = await fixture();
    expect((await call("settings", "PUT", { mediaConcurrency: 3 })).status).toBe(401);
    await login();
    const read = async () => mediaSettingsOf((await (await call("settings")).json() as { settings: Partial<RuntimeSettingsValues> }).settings);
    expect(await read()).toEqual(mediaSettingsOf({}));
    const ownersExempt = async () => (await (await call("settings")).json() as { settings: { budgetOwnersExempt: boolean } }).settings.budgetOwnersExempt;
    expect(await ownersExempt()).toBe(true);

    const patch = mediaPatch(await read(), "client", { mediaConcurrency: 3, mediaDailyLimitImage: 0, mediaDailyLimitMusic: 2, mediaDailyLimitVideo: 100 });
    expect(patch).toEqual({ openaiVideoReadMode: "client", mediaConcurrency: 3, mediaDailyLimitImage: 0, mediaDailyLimitVideo: 100 });
    const saved = await call("settings", "PUT", patch);
    expect(saved.status).toBe(200);
    const stored = { openaiVideoReadMode: "client", mediaConcurrency: 3, mediaDailyLimitImage: 0, mediaDailyLimitMusic: 2, mediaDailyLimitVideo: 100 } as const;
    expect(mediaSettingsOf((await saved.json() as { settings: Partial<RuntimeSettingsValues> }).settings)).toEqual(stored);
    expect(await read()).toEqual(stored);
    expect(runtimeSettings.values).toMatchObject(stored);
    // A second reader of the same database sees them: they are stored, not held in memory.
    expect(new RuntimeSettings(repos.settings).values).toMatchObject(stored);

    for (const bad of [{ mediaConcurrency: 0 }, { mediaConcurrency: 9 }, { mediaConcurrency: 2.5 }, { mediaDailyLimitImage: 1001 }, { mediaDailyLimitMusic: 101 },
      { mediaDailyLimitVideo: -1 }, { openaiVideoReadMode: "always" }, { mediaConcurrency: 4, mediaDailyLimitVideo: 101 }]) {
      expect((await call("settings", "PUT", bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await read()).toEqual(stored);
    // The owners' exemption the limits follow is the budgets' own switch.
    expect((await call("settings", "PUT", { budgetOwnersExempt: false })).status).toBe(200);
    expect(await ownersExempt()).toBe(false);
    expect(await read()).toEqual(stored);
  });
});
