import { expect, test } from "bun:test";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { ReadOnlyHttpClient } from "../src/connectors";
import { openDatabase } from "../src/db/client";
import { migrate, MIGRATIONS } from "../src/db/migrations";
import { SecretsRepo } from "../src/db/repo/secrets";
import { SecretsVault } from "../src/secrets/vault";
import { freshRepos } from "./helpers";

const encryptionKey = "stage-1-vault-test-key";
const name = "generic-key";
const value = "local-fixture-value";
const target = { url: "https://api.example.com/items", header: "X-Api-Key" };

test("v12 keeps a real v11 envelope readable and reseals it on metadata-only update", () => {
  using db = openDatabase(":memory:");
  for (const migration of MIGRATIONS.filter((entry) => entry.version <= 11)) db.run(migration.sql);
  db.run("PRAGMA user_version = 11");
  const iv = randomBytes(12);
  const key = hkdfSync("sha256", encryptionKey, "tgseek-secrets-v1", "aes-256-gcm", 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${name}:github_pat_ro`));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]).toString("base64");
  db.run(
    `INSERT INTO secrets (name, kind, iv, ciphertext, auth_tag, allowed_playbooks_json, updated_at)
     VALUES (?, 'github_pat_ro', ?, ?, ?, '["watch"]', 1)`,
    [name, iv.toString("base64"), ciphertext, cipher.getAuthTag().toString("base64")],
  );
  expect(migrate(db)).toEqual({ from: 11, to: 12 });
  db.run("INSERT INTO consolidation_runs (id, source, mode, status, started_at) VALUES ('run', 'manual', 'preview', 'running', 1)");
  expect(db.query("SELECT * FROM consolidation_runs").get()).toEqual({
    id: "run", source: "manual", mode: "preview", scope_key: null, status: "running",
    started_at: 1, finished_at: null, report_json: null,
  });
  const repo = new SecretsRepo(db);
  const vault = new SecretsVault(repo, { encryptionKey });
  expect(repo.get(name)?.policyJson).toBeNull();
  expect(vault.resolveForPlaybook(name, "watch").value).toBe(value);
  const updated = vault.set({ name, kind: "custom", description: "legacy value retained", allowedPlaybooks: ["template:new-watch"] });
  expect(updated).toEqual({
    name, kind: "custom", description: "legacy value retained", allowedPlaybooks: ["template:new-watch"], updatedAt: expect.any(Number),
  });
  expect(repo.get(name)?.ciphertext).not.toBe(ciphertext);
  expect(vault.resolveForPlaybook(name, "new-watch").value).toBe(value);
  expect(() => vault.resolveForPlaybook(name, "watch")).toThrow("not allowed");
  db.run("UPDATE secrets SET policy_json = NULL WHERE name = ?", [name]);
  expect(() => vault.resolveForPlaybook(name, "new-watch")).toThrow("Could not decrypt");
});

test("template wildcards exclude plugins and tools and explicit bindings enforce consumer, origin, and header", () => {
  const repos = freshRepos();
  using _db = repos.db;
  const vault = new SecretsVault(repos.secrets, { encryptionKey });
  vault.set({ name, kind: "header_token", value, allowedPlaybooks: ["*"] });
  expect(vault.resolveForPlaybook(name, "watch").value).toBe(value);
  expect(() => vault.resolveForPlaybook(name, "plugin:fetcher")).toThrow("not allowed");
  expect(() => vault.resolveForPlugin(name, "fetcher")).toThrow("not allowed");
  expect(() => vault.resolveForTool(name, "lookup_item")).toThrow("not allowed");

  vault.set({
    name, headerHint: "X-Api-Key", allowedPlaybooks: ["plugin:fetcher", "tool:lookup_item"],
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
  const vault = new SecretsVault(repos.secrets, { encryptionKey });
  const wrongVault = new SecretsVault(repos.secrets, { encryptionKey: "different-fixture-key" });
  vault.set({ name, kind: "api_key", value, allowedPlaybooks: ["template:watch"] });
  const original = repos.secrets.get(name);
  expect(() => wrongVault.set({ name, description: "cannot reseal" })).toThrow("Could not decrypt");
  expect(repos.secrets.get(name)).toEqual(original);
  repos.db.run("UPDATE secrets SET allowed_playbooks_json = ? WHERE name = ?", ['["tool:lookup_item"]', name]);
  expect(() => vault.resolveForTool(name, "lookup_item")).toThrow("Could not decrypt");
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
