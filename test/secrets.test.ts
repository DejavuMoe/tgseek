import { expect, test } from "bun:test";
import { ReadOnlyHttpClient } from "../src/connectors";
import { deriveMasterKeys } from "../src/secrets/keyfile";
import { SecretsVault } from "../src/secrets/vault";
import { freshRepos, TEST_KEY } from "./helpers";

const key = TEST_KEY;
const name = "generic-key";
const value = "local-fixture-value";
const target = { url: "https://api.example.com/items", header: "X-Api-Key" };

test("template wildcards exclude plugins, tools, channels and MCP servers; explicit bindings enforce consumer, origin, and header", () => {
  const repos = freshRepos();
  using _db = repos.db;
  const vault = new SecretsVault(repos.secrets, { key });
  vault.set({ name, kind: "header_token", value, allowedConsumers: ["*"] });
  expect(vault.resolveForPlaybook(name, "watch").value).toBe(value);
  expect(() => vault.resolveForPlaybook(name, "plugin:fetcher")).toThrow("not allowed");
  expect(() => vault.resolveForPlugin(name, "fetcher")).toThrow("not allowed");
  expect(() => vault.resolveForTool(name, "lookup_item")).toThrow("not allowed");
  expect(() => vault.resolveForChannel(name, "main")).toThrow("not allowed");
  expect(() => vault.resolveForMcp(name, "remote")).toThrow("not allowed");

  vault.set({ name, allowedConsumers: ["channel:main", "mcp:remote"] });
  expect(vault.resolveForChannel(name, "main").value).toBe(value);
  expect(vault.resolveForMcp(name, "remote").value).toBe(value);
  expect(() => vault.resolveForChannel(name, "other")).toThrow("not allowed");
  expect(() => vault.resolveForPlaybook(name, "watch")).toThrow("not allowed");

  vault.set({
    name, headerHint: "X-Api-Key", allowedConsumers: ["plugin:fetcher", "tool:lookup_item"],
    bindings: [
      { consumer: "plugin:fetcher", origin: "https://api.example.com/", header: "x-api-key" },
      { consumer: "tool:lookup_item", origin: "https://api.example.com" },
    ],
  });
  expect(vault.resolveForPlugin(name, "fetcher", target).value).toBe(value);
  expect(vault.resolveForTool(name, "lookup_item", target).value).toBe(value);
  expect(() => vault.resolveForPlugin(name, "fetcher")).toThrow("not bound");
  expect(() => vault.resolveForPlugin(name, "fetcher", { ...target, header: "Authorization" })).toThrow("not bound");
  expect(() => vault.resolveForTool(name, "lookup_item", { ...target, url: "https://other.example.com" })).toThrow("not bound");

  repos.db.run("UPDATE secrets SET policy_json = '{}' WHERE name = ?", [name]);
  expect(() => vault.resolveForTool(name, "lookup_item", target)).toThrow("Could not decrypt");
  expect(() => vault.set({ name, value: "replacement" })).toThrow("Could not decrypt");
});

test("the new envelope authenticates the allowlist and a wrong key cannot replace a stored value", () => {
  const repos = freshRepos();
  using _db = repos.db;
  const vault = new SecretsVault(repos.secrets, { key });
  const wrongVault = new SecretsVault(repos.secrets, { key: deriveMasterKeys("07".repeat(32)).vault });
  vault.set({ name, kind: "api_key", value, allowedConsumers: ["template:watch"] });
  const original = repos.secrets.get(name);
  expect(() => wrongVault.set({ name, description: "cannot reseal" })).toThrow("Could not decrypt");
  expect(repos.secrets.get(name)).toEqual(original);
  repos.db.run("UPDATE secrets SET allowed_consumers_json = ? WHERE name = ?", ['["tool:lookup_item"]', name]);
  expect(() => vault.resolveForTool(name, "lookup_item")).toThrow("Could not decrypt");
});

test("a vault without a key is read-only metadata: nothing can be stored or resolved", () => {
  const repos = freshRepos();
  using _db = repos.db;
  const vault = new SecretsVault(repos.secrets, {});
  expect(vault.configured).toBe(false);
  expect(() => vault.set({ name, kind: "api_key", value })).toThrow();
  expect(vault.list()).toEqual([]);
});

test("stored secrets are registered with the privacy redactor on write and on preload", () => {
  const repos = freshRepos();
  using _db = repos.db;
  const seen: string[] = [];
  const vault = new SecretsVault(repos.secrets, { key, onSecretPlaintext: (v) => seen.push(v) });
  vault.set({ name, kind: "api_key", value, allowedConsumers: ["template:watch"] });
  expect(seen).toContain(value);
  const added: string[] = [];
  const reopened = new SecretsVault(repos.secrets, { key, privacy: { add: (v: string) => added.push(v) > 0 } });
  expect(reopened.preloadRedaction()).toEqual({ loaded: 1, failed: 0 });
  expect(added).toContain(value);
  // The public listing never carries the value or the ciphertext.
  expect(JSON.stringify(reopened.list())).not.toContain(value);
  expect(Object.keys(reopened.list()[0]!).sort()).toEqual(["allowedConsumers", "kind", "name", "updatedAt"]);
});

test("connector sends a custom vault header only within its original origin and redacts echoes", async () => {
  const seen: Array<string | null> = [];
  const client = new ReadOnlyHttpClient({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: (async (url: URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get(target.header));
      if (url.pathname === "/items") return Response.redirect("https://api.example.com/page");
      if (url.pathname === "/page") return Response.redirect("https://other.example.com/final");
      return Response.json({ echo: value }, { headers: { "x-echo": value } });
    }) as typeof fetch,
  });
  const res = await client.requestJson({ url: target.url, credential: { header: target.header, value } });
  expect(seen).toEqual([value, value, null]);
  expect(res.rawText).not.toContain(value);
  expect(res.data).toEqual({ echo: "[redacted]" });
  expect(res.headers.get("x-echo")).toBe("[redacted]");
});

test("connector redacts escaped credential echoes and keeps JSON numbers valid", async () => {
  const client = new ReadOnlyHttpClient({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: (async (_url: URL) => new Response('{"key":"\\u0031","number":1,"count":12}')) as typeof fetch,
  });
  const res = await client.requestJson({ url: target.url, credential: { header: target.header, value: "1" } });
  expect(res.data).toEqual({ key: "[redacted]", number: "[redacted]", count: 12 });
});
