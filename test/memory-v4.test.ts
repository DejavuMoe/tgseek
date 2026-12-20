import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import { openDatabase } from "../src/db/client";
import { LATEST_SCHEMA_VERSION, migrate, MIGRATIONS } from "../src/db/migrations";
import { createRepos, type Repos } from "../src/db/repo";
import { registerSecret } from "../src/logger";
import { KB_MAX_FILE_BYTES, KnowledgeBase } from "../src/memory/kb";
import { searchMemoriesHybrid } from "../src/memory/search";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { createToolExecutor } from "../src/tools";
import { WebAdminServer } from "../src/web-admin";
import { dmScope, freshRepos, GROUP_SCOPE, groupScope, makePort, makeServices, OWNER_DM, OWNER_ID, silentLog, TEST_KEY, TEST_KEYS, toolCtx } from "./helpers";

const other = groupScope("other");
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-memory-v4-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function save(repos: Repos, fact: string, scopeKey = GROUP_SCOPE, expiresAt?: number) {
  return repos.memories.save({ fact, scopeKey, expiresAt, targetUserId: null, createdBy: OWNER_ID });
}

test("v2 idempotently rebuilds legacy trigram data and maintains edits and deletes", () => {
  using db = openDatabase(":memory:");
  db.run(MIGRATIONS[0]!.sql);
  db.run("PRAGMA user_version = 1");
  // A v1 row carries only the v1 columns; the repository needs the v7 ones, so it is written by hand.
  const id = db
    .query<{ id: number }, [string, string]>(
      "INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at, updated_at) VALUES (?, NULL, '服务器配置指引', ?, 1, 0) RETURNING id",
    )
    .get(GROUP_SCOPE, OWNER_ID)!.id;
  db.run("INSERT INTO memories_fts(memories_fts) VALUES ('delete-all')");
  expect(migrate(db)).toEqual({ from: 1, to: LATEST_SCHEMA_VERSION });
  const repos = createRepos(db);
  const a = repos.memories.get(GROUP_SCOPE, id)!;
  expect(repos.memories.search(GROUP_SCOPE, "务器配")).toEqual([a]);
  expect(repos.memories.saveEmbedding(a, "mock", new Float32Array([3, 4]))).toBe(true);
  db.run(MIGRATIONS[1]!.sql);
  expect(migrate(db)).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
  expect(repos.memories.search(GROUP_SCOPE, "务器配")).toEqual([a]);
  expect(repos.memories.embeddings(GROUP_SCOPE, "mock", Date.now())).toHaveLength(1);
  const b = repos.memories.update(GROUP_SCOPE, a.id, { fact: "backup rotation" })!;
  expect(repos.memories.search(GROUP_SCOPE, "务器配")).toEqual([]);
  expect(repos.memories.search(GROUP_SCOPE, "ackup")).toEqual([b]);
  expect(repos.memories.saveEmbedding(a, "mock", new Float32Array([1, 0]))).toBe(false);
  expect(repos.memories.hasEmbeddings(GROUP_SCOPE, null, Date.now())).toBe(false);
  expect(repos.memories.saveEmbedding(b, "mock", new Float32Array([1, 0]))).toBe(true);
  expect(repos.memories.delete(GROUP_SCOPE, a.id)).toBe(true);
  expect(repos.memories.search(GROUP_SCOPE, "backup")).toEqual([]);
  expect(db.query("SELECT * FROM memory_embeddings").all()).toHaveLength(0);
});

test("hybrid search fuses lexical and cosine rank, with short-query fallback and scope filtering", async () => {
  const repos = freshRepos();
  using _db = repos.db;
  const cjk = save(repos, "冰箱里有火锅材料");
  const lexical = save(repos, "release release release");
  const shared = save(repos, "release checklist and approval");
  const semantic = save(repos, "ship the binary");
  const foreign = save(repos, "release", other);
  const expired = save(repos, "release", GROUP_SCOPE, 1);
  // Shares no 3-character window with "release": the keyword search below must not find it lexically.
  const mixedModel = save(repos, "other vector model");
  expect(await searchMemoriesHybrid(repos, { scopeKey: GROUP_SCOPE, query: "冰箱里" })).toEqual([cjk]);
  expect(await searchMemoriesHybrid(repos, { scopeKey: GROUP_SCOPE, query: "火锅" })).toEqual([cjk]);
  expect(await searchMemoriesHybrid(repos, { scopeKey: GROUP_SCOPE, query: "锅", related: true, limit: 1 })).toEqual([cjk]);
  expect(repos.memories.search(GROUP_SCOPE, 'release AND "NEAR" ^ :')).toContainEqual(shared);
  const opts = { scopeKey: GROUP_SCOPE, query: "release", model: "mock" };
  const embed = async () => new Float32Array([1, 0]);
  expect(await searchMemoriesHybrid(repos, { ...opts, embed: async () => { throw new Error("must degrade"); } })).toEqual([lexical, shared]);
  repos.memories.saveEmbedding(shared, "mock", new Float32Array([1, 1]));
  for (const row of [semantic, foreign, expired]) repos.memories.saveEmbedding(row, "mock", new Float32Array([2, 0]));
  repos.memories.saveEmbedding(mixedModel, "different", new Float32Array([1, 0]));
  // The expired memory takes no semantic rank, so the nearest live vector ties with the best keyword match (newer first).
  expect(await searchMemoriesHybrid(repos, { ...opts, embed, limit: 3 })).toEqual([shared, semantic, lexical]);
  expect(await searchMemoriesHybrid(repos, { ...opts, model: undefined, embed })).toEqual([lexical, shared]);
  expect(await searchMemoriesHybrid(repos, { ...opts, embed: async () => new Float32Array([1]) })).toEqual([lexical, shared]);
});

test("KB contains paths, rejects link aliases, caps bytes and notes, and redacts content on disk and read", () => {
  const dir = tempDir();
  const kb = new KnowledgeBase(dir, undefined, 200);
  const secret = "memory_fixture_redaction_token";
  registerSecret(secret);
  kb.write(GROUP_SCOPE, "项目/火锅.md", `# 菜单\n今天准备火锅 ${secret}`);
  expect(kb.search(GROUP_SCOPE, "菜单")).toMatchObject([{ path: "项目/火锅.md", snippet: expect.stringContaining("准备") }]);
  expect(kb.search(GROUP_SCOPE, "火锅.md")).toHaveLength(1);
  expect(kb.list(other)).toEqual([]);
  expect(() => kb.read(other, "项目/火锅.md")).toThrow("not found");
  for (const path of ["../x.md", "x/../../x.md", "/x.md", "x\\y.md", "x.md\u0000", "C:/x.md", "x.md:stream", "x.txt", `${secret}.md`]) {
    expect(() => kb.write(GROUP_SCOPE, path, "bad")).toThrow("relative Markdown path");
  }
  expect(() => kb.write(GROUP_SCOPE, "big.md", "鲤".repeat(KB_MAX_FILE_BYTES / 3 + 1))).toThrow("1 MiB");

  const namespace = join(dir, "memory", "scopes", createHash("sha256").update(GROUP_SCOPE).digest("hex").slice(0, 24));
  const note = join(namespace, "项目", "火锅.md");
  expect(readFileSync(note, "utf8")).not.toContain(secret);
  writeFileSync(note, secret);
  expect(kb.read(GROUP_SCOPE, "项目/火锅.md")).not.toContain(secret);
  const outside = tempDir();
  const outsideFile = join(outside, "secret.md");
  writeFileSync(outsideFile, "unshared");
  linkSync(outsideFile, join(namespace, "hard.md"));
  symlinkSync(outside, join(namespace, "escaped"), "junction");
  for (const path of ["escaped/secret.md", "hard.md"]) {
    expect(() => kb.read(GROUP_SCOPE, path)).toThrow("relative Markdown path");
    expect(() => kb.write(GROUP_SCOPE, path, "replacement")).toThrow("relative Markdown path");
    expect(() => kb.remove(GROUP_SCOPE, path)).toThrow("relative Markdown path");
  }
  expect(kb.list(GROUP_SCOPE).map((row) => row.path)).toEqual(["项目/火锅.md"]);
  expect(readFileSync(outsideFile, "utf8")).toBe("unshared");
  for (let n = 0; n < 199; n++) kb.write(GROUP_SCOPE, `note-${n}.md`, "");
  expect(() => kb.write(GROUP_SCOPE, "excess.md", "")).toThrow("200");
  expect(kb.write(GROUP_SCOPE, "note-0.md", "updated")).toBe("updated");
  kb.remove(GROUP_SCOPE, "note-1.md");
  expect(kb.write(GROUP_SCOPE, "replacement.md", "")).toBe("");
});

test("KB tools authorize global access and derive the scope from trusted context", async () => {
  const repos = freshRepos();
  using _db = repos.db;
  const kb = new KnowledgeBase(tempDir());
  const services = makeServices(repos, makePort(repos).port, { kb });
  const executor = createToolExecutor(silentLog);
  const owner = toolCtx(services, { scopeKey: OWNER_DM });
  const ownerGroup = toolCtx(services, { scopeKey: GROUP_SCOPE });
  const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "23", caps: ["chat", "mod", "acl"] });
  const talk = (ctx: typeof owner, name: string, args: Record<string, unknown>) =>
    executor.execute({ id: "call", name, argumentsJson: JSON.stringify(args) }, ctx);
  const note = { path: "NOTES.md", content: "# confidential plan", scope: "global" };
  expect((await talk(member, "kb_write", note)).isError).toBe(true);
  expect(kb.list("global")).toEqual([]);
  expect((await talk(owner, "kb_write", note)).isError).toBe(false);
  expect((await talk(owner, "kb_search", { query: "plan" })).content).toContain("confidential plan");
  expect((await talk(ownerGroup, "kb_read", note)).isError).toBe(true);
  expect((await talk(member, "kb_list", {})).content).not.toContain("NOTES.md");
  expect((await talk(member, "kb_write", { ...note, scope: "current", scope_key: other })).isError).toBe(false);
  expect(kb.list(other)).toEqual([]);
  expect(kb.read(GROUP_SCOPE, note.path)).toBe(note.content);
  const maxExcerpt = kb.write(GROUP_SCOPE, "large.md", "中".repeat(12000));
  const excerpt = JSON.parse((await talk(member, "kb_read", { path: "large.md" })).content);
  expect(excerpt.truncated).toBe(true);
  expect(Buffer.byteLength(excerpt.content)).toBe(32766);
  expect(maxExcerpt.startsWith(excerpt.content)).toBe(true);
});

test("kb_write needs mod in a group, while a member still writes notes in their own DM", async () => {
  const repos = freshRepos();
  using _db = repos.db;
  const kb = new KnowledgeBase(tempDir());
  const services = makeServices(repos, makePort(repos).port, { kb });
  const executor = createToolExecutor(silentLog);
  const write = (ctx: ReturnType<typeof toolCtx>, path: string) =>
    executor.execute({ id: "call", name: "kb_write", argumentsJson: JSON.stringify({ path, content: "# note" }) }, ctx);
  const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "23", caps: ["chat"] });
  expect(executor.visibleNames(member)).toContain("kb_read");
  expect(executor.visibleNames(member)).not.toContain("kb_write");
  expect((await write(member, "NOTES.md")).isError).toBe(true);
  expect(kb.list(GROUP_SCOPE)).toEqual([]);
  const memberDm = toolCtx(services, { scopeKey: dmScope("23"), callerId: "23", caps: ["chat"] });
  expect((await write(memberDm, "mine.md")).isError).toBe(false);
  expect(kb.list(dmScope("23")).map((note) => note.path)).toEqual(["mine.md"]);
  const mod = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "24", caps: ["chat", "mod"] });
  expect((await write(mod, "NOTES.md")).isError).toBe(false);
  expect(kb.list(GROUP_SCOPE).map((note) => note.path)).toEqual(["NOTES.md"]);
});

test("Web Admin KB CRUD requires an admin session and CSRF and accepts a 128 KiB note", async () => {
  const repos = freshRepos();
  using _db = repos.db;
  const kb = new KnowledgeBase(tempDir());
  const credentials = { username: "admin", password: "memory fixture password" };
  const passwordHash = await Bun.password.hash(credentials.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: credentials.username, passwordHash, bootstrapTokenHash: null, mustSetup: false });
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, kb, owners: new OwnerDirectory(repos.owners),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    playbooks: new PlaybookRegistry(),
    llm: { probe: async () => { throw new Error("unexpected probe"); }, clearCooldown: () => 0, cooldowns: () => [] },
    jobs: { runNow: () => false, setEnabled: async () => null, nextRun: () => null },
  }, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS });
  server.start();
  try {
    const base = `http://127.0.0.1:${server.port}/api`;
    const scope = GROUP_SCOPE;
    const path = "项目/NOTE.md";
    const list = `${base}/kb?scope=${encodeURIComponent(scope)}`;
    const file = `${base}/kb/file?` + new URLSearchParams({ scope, path });
    expect((await fetch(list)).status).toBe(401);
    const login = await fetch(`${base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(credentials) });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const { csrfToken } = (await login.json()) as { csrfToken: string };
    const auth = { cookie, "x-csrf-token": csrfToken };
    const put = (content: string, headers: Record<string, string> = auth, draftPath = path) =>
      fetch(`${base}/kb/file`, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ scope, path: draftPath, content }) });
    const large = "\n".repeat(KB_MAX_FILE_BYTES);
    expect((await put("blocked", { cookie })).status).toBe(403);
    expect((await put("blocked", auth, "../outside.md")).status).toBe(400);
    expect((await put("中".repeat(KB_MAX_FILE_BYTES / 3 + 1))).status).toBe(413);
    expect((await put(large)).status).toBe(200);
    expect(await (await fetch(list, { headers: auth })).json()).toMatchObject({ notes: [{ path, bytes: KB_MAX_FILE_BYTES }] });
    expect(await (await fetch(file, { headers: auth })).json()).toEqual({ content: large });
    expect((await put("# revised")).status).toBe(200);
    expect(await (await fetch(file, { headers: auth })).json()).toEqual({ content: "# revised" });
    expect((await fetch(file, { method: "DELETE", headers: auth })).status).toBe(200);
    expect((await fetch(file, { headers: auth })).status).toBe(404);
    expect(await (await fetch(list, { headers: auth })).json()).toEqual({ notes: [] });
  } finally {
    await server.stop();
  }
}, 15_000);
