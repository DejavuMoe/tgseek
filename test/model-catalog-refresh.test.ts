import { afterEach, expect, spyOn, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import { msg } from "../src/i18n";
import { log } from "../src/logger";
import {
  catalogRow, catalogStatus, clearCatalogOverlayInMemory, loadCatalogOverlay, MODEL_CATALOG_URL,
  modelCapabilities, refreshModelCatalog, resetCatalogOverlay,
} from "../src/llm/model-catalog";
import { MODEL_CATALOG, MODEL_CATALOG_DATE } from "../src/llm/model-catalog.data";
import { parseModelsDevCatalog } from "../src/llm/model-catalog-parse";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { FetchError, WebFetcher } from "../src/web/fetch";
import { BlockedUrlError } from "../src/web/ssrf";
import { WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { freshRepos, TEST_KEY, TEST_KEYS } from "./helpers";

const chat = { modalities: { input: ["text"], output: ["text"] }, cost: { input: 7, output: 8 } };
const listing = (models: Record<string, unknown>) => ({ openai: { models } });
const body = JSON.stringify(listing({ "gpt-5.4": chat, nova: { ...chat, tool_call: true } }));
const key = "model_catalog_overlay";
const now = () => Date.UTC(2026, 11, 19);
const defaults = {
  bundledDate: MODEL_CATALOG_DATE, bundledCount: Object.keys(MODEL_CATALOG).length,
  overlayDate: null, overlayCount: 0, sourceUrl: "https://models.dev/api.json",
};

afterEach(clearCatalogOverlayInMemory);

test("catalog JSON transport pins the public address and refuses credentials, private addresses and redirects", async () => {
  const requests: Array<{ host: string; headers: Headers }> = [];
  const web = new WebFetcher({
    pin: true, lookup: async () => ["93.184.216.34"],
    fetchImpl: async (url, init) => {
      requests.push({ host: url.hostname, headers: new Headers(init.headers) });
      return Response.redirect("https://127.0.0.1/internal");
    },
  });
  for (const url of ["https://127.0.0.1/", "https://user:pass@models.dev/", MODEL_CATALOG_URL]) {
    await expect(web.fetchJsonText(url, { byOwner: true })).rejects.toBeInstanceOf(BlockedUrlError);
  }
  expect(requests).toHaveLength(1);
  expect(requests[0]?.host).toBe("93.184.216.34");
  const headers = requests[0]!.headers;
  expect(headers.get("host")).toBe("models.dev");
  expect(headers.get("accept")).toBe("application/json");
  expect([...headers.keys()].sort()).toEqual(["accept", "accept-language", "host", "user-agent"]);
});

test("catalog JSON transport returns complete text only and caps even oversized byte limits", async () => {
  let data = '"鲸"';
  const web = new WebFetcher({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async () => new Response(data, { headers: { "content-type": "application/json" } }),
  });
  expect(await web.fetchJsonText(MODEL_CATALOG_URL, { maxBytes: 5 })).toBe(data);
  for (const maxBytes of [4, 0, -1, NaN, Infinity]) {
    await expect(web.fetchJsonText(MODEL_CATALOG_URL, { maxBytes })).rejects.toThrow();
  }
  data = " ".repeat(16 * 1024 * 1024 - 2) + "{}";
  expect((await web.fetchJsonText(MODEL_CATALOG_URL, { maxBytes: 16 * 1024 * 1024 })).length).toBe(data.length);
  data += " ";
  await expect(web.fetchJsonText(MODEL_CATALOG_URL, { maxBytes: 32 * 1024 * 1024 })).rejects.toBeInstanceOf(FetchError);
});

test("first-party order, chat filters, normalized ids and all seven flags", () => {
  expect(parseModelsDevCatalog({
    anthropic: { models: { a: {
      id: "vendor/Nova", modalities: { input: ["text", "image", "pdf"], output: ["text"] },
      reasoning: true, reasoning_options: [{ type: "effort" }], tool_call: true, structured_output: true, temperature: false,
      cost: { input: 0, output: 4, cache_read: 0.2 }, limit: { context: 1234, output: 456 },
    } } },
    ...listing({
      nova: chat, deprecated: { ...chat, status: "deprecated" }, embedding: chat, whisper: chat,
      audio: { modalities: { input: ["text"], output: ["text", "audio"] } },
      vision: { modalities: { input: ["image"], output: ["text"] } },
    }),
    alibaba: { models: { qwen: { ...chat, cost: { input: 2 } }, resold: chat } },
    reseller: { models: { other: chat } },
  })).toEqual({ nova: [0, 4, 0.2, 1234, 456, "vdtresf"], qwen: [null, null, null, null, null, ""] });
});

test("malformed listings and unsafe, empty or excessive rows fail closed", () => {
  for (const value of [null, [], {}, { openai: { models: [] } }, listing({}), listing({ bad: null }),
    listing({ m: { ...chat, cost: { input: -1 } } }), listing({ m: { ...chat, limit: { output: Infinity } } }),
    listing({ m: { ...chat, tool_call: "false" } }), listing({ "bad id": chat }), listing({ ["x".repeat(161)]: chat }),
    listing({ ["__proto__"]: chat }), listing(Object.fromEntries(Array.from({ length: 2001 }, (_, i) => ["m" + i, chat]))),
  ]) expect(() => parseModelsDevCatalog(value)).toThrow();
});

test("refresh changes defaults and relatives immediately, preserves bundled gaps and defers to saved values", async () => {
  const { db, settings, providers } = freshRepos();
  using _db = db;
  const provider = providers.upsert({ id: "p", protocol: "openai", baseUrl: "https://p.example", apiKey: "unused", extraHeaders: {}, enabled: true });
  providers.upsertModel({ providerId: "p", modelId: "gpt-5.4", displayName: "", protocol: null, baseUrl: null,
    supportsVision: true, enabled: true, priceIn: 0, priceOut: 2, metaSource: "manual" });
  const refresh = () => refreshModelCatalog({ settings, fetchText: async () => body, now });
  expect(await refresh()).toMatchObject({ added: 1, updated: 1, overlayDate: "2026-12-19" });
  expect(modelCapabilities(provider, "gpt-5.4")).toMatchObject({ vision: false, priceIn: 7, tools: false });
  expect(modelCapabilities(provider, "nova-custom")).toMatchObject({ vision: false, priceIn: null, tools: true });
  expect(modelCapabilities(provider, "gpt-5.4", providers.getModel("p", "gpt-5.4"))).toMatchObject({ vision: true, priceIn: 0, priceOut: 2 });
  expect(catalogRow("claude-opus-5-5")).toBe(MODEL_CATALOG["claude-opus-5-5"]!);
  expect(await refresh()).toMatchObject({ added: 0, updated: 0 });
  clearCatalogOverlayInMemory();
  expect(catalogStatus()).toEqual(defaults);
  loadCatalogOverlay(settings);
  expect(catalogStatus()).toEqual({ ...defaults, overlayDate: "2026-12-19", overlayCount: 2 });
  expect(catalogRow("nova")?.[0]).toBe(7);
  resetCatalogOverlay(settings);
  expect(settings.get(key)).toBeNull();
  expect(catalogRow("nova")).toBeUndefined();
  expect(catalogRow("gpt-5.4")).toBe(MODEL_CATALOG["gpt-5.4"]!);
});

test("corrupt or oversized stored data cannot enter the catalog", () => {
  const { db, settings } = freshRepos();
  using _db = db;
  const stored = (row: unknown, fetchedAt = "2026-12-19") => JSON.stringify({ rows: { nova: row }, fetchedAt });
  const row = [1, 2, null, null, null, "v"];
  for (const raw of ["{", stored(row, "2026-02-31"), stored([1]), stored([...row.slice(0, 5), "x"]),
    stored([-1, 2, null, null, null, ""]), " ".repeat(256 * 1024) + stored(row)]) {
    settings.set(key, raw);
    loadCatalogOverlay(settings);
    expect(catalogStatus()).toEqual(defaults);
  }
});

test("concurrent refreshes share one result and failed writes never activate a snapshot", async () => {
  const { db, settings } = freshRepos();
  using _db = db;
  let calls = 0;
  const fetchText = async () => { calls++; return body.padEnd(16 * 1024 * 1024); };
  const [first, second] = await Promise.all([refreshModelCatalog({ settings, fetchText }), refreshModelCatalog({ settings, fetchText })]);
  expect(calls).toBe(1);
  expect(second).toEqual(first);
  const failing = { set: () => { throw new Error("write failed"); } };
  await expect(refreshModelCatalog({ settings: failing, fetchText: async () => JSON.stringify(listing({ other: chat })) })).rejects.toThrow("write failed");
  await expect(refreshModelCatalog({ settings, fetchText: async () => " ".repeat(16 * 1024 * 1024) + body })).rejects.toThrow();
  expect(catalogRow("nova")?.[0]).toBe(7);
  expect(catalogRow("other")).toBeUndefined();
});

test("write bounds and reset during a pending fetch", async () => {
  const { db, settings } = freshRepos();
  using _db = db;
  let calls = 0;
  const pending = Promise.withResolvers<string>();
  const refresh = () => refreshModelCatalog({ settings, fetchText: () => { calls++; return pending.promise; } });
  const both = Promise.allSettled([refresh(), refresh()]);
  resetCatalogOverlay(settings);
  pending.resolve(body);
  await both;
  expect(calls).toBe(1);
  expect(settings.get(key)).toBeNull();
  const huge = listing(Object.fromEntries(Array.from({ length: 1800 }, (_, i) => ["m".repeat(150) + i, chat])));
  await expect(refreshModelCatalog({ settings, fetchText: async () => JSON.stringify(huge) })).rejects.toThrow();
  expect(catalogStatus()).toEqual(defaults);
  expect(settings.get(key)).toBeNull();
});

test("admin HTTP requires auth and CSRF, refreshes only on POST and preserves the last good snapshot on 503", async () => {
  const r = freshRepos();
  using _db = r.db;
  const admin = { username: "admin", password: "correct horse battery" };
  r.adminAuth.beginSetup("unused");
  r.adminAuth.update({ username: admin.username, passwordHash: await Bun.password.hash(admin.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 }), bootstrapTokenHash: null, mustSetup: false });
  const urls: string[] = [];
  let reply = body;
  const deps: WebAdminDeps = {
    repos: r, owners: new OwnerDirectory(r.owners), secrets: new SecretsVault(r.secrets, { key: TEST_KEY }), playbooks: new PlaybookRegistry(),
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }) },
    jobs: { nextRun: () => null, setEnabled: async (id) => r.jobs.get(id), runNow: () => true },
    fetchCatalogText: async (url) => {
      urls.push(url);
      if (!reply) throw new FetchError(msg("net.fetch.httpStatus", { status: 429, host: "models.dev" }));
      if (reply === "network") throw new Error("Bearer private-token " + "x".repeat(300));
      return reply;
    },
  };
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, deps, {
    adminAuth: r.adminAuth, adminSessions: r.adminSessions, settings: r.settings, keys: TEST_KEYS,
  });
  server.start();
  try {
    const base = "http://127.0.0.1:" + server.port + "/api/";
    const headers = new Headers();
    const call = (method = "GET") => fetch(base + "models/catalog" + (method === "POST" ? "/refresh" : ""), { method, headers });
    expect((await call()).status).toBe(401);
    const login = await fetch(base + "auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(admin) });
    headers.set("cookie", login.headers.get("set-cookie")!.split(";")[0]!);
    expect(await (await call()).json()).toEqual(defaults);
    for (const method of ["POST", "DELETE"]) expect((await call(method)).status).toBe(403);
    expect(urls).toEqual([]);
    headers.set("x-csrf-token", ((await login.json()) as { csrfToken: string }).csrfToken);
    expect(await (await call("POST")).json()).toMatchObject({ added: 1, updated: 1, overlayCount: 2 });
    expect(urls).toEqual([MODEL_CATALOG_URL]);
    const saved = r.settings.get(key);
    using warnings = spyOn(log, "warn").mockImplementation(() => {});
    for (reply of ["{}", "{private details", "network", ""]) {
      const failed = await call("POST");
      expect(failed.status).toBe(503);
      expect(await failed.text()).not.toContain("private details");
      expect(r.settings.get(key)).toBe(saved);
      expect(catalogRow("nova")?.[0]).toBe(7);
    }
    expect(warnings).toHaveBeenCalledWith("model catalog refresh failed", { reason: expect.stringContaining("429") });
    expect(JSON.stringify(warnings.mock.calls)).not.toContain("private");
    expect(JSON.stringify(warnings.mock.calls)).not.toContain("x".repeat(201));
    expect(await (await call("DELETE")).json()).toEqual(defaults);
    expect(r.settings.get(key)).toBeNull();
  } finally {
    await server.stop();
  }
});
