import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { KB_IMPORT_BODY_LIMIT, handleKbApi, type KbApiDeps } from "../src/web-admin/kb-routes";
import { KbImporter } from "../src/kb/import";
import { KbIndex } from "../src/kb/index";
import { registerSecret } from "../src/logger";
import { KnowledgeBase } from "../src/memory/kb";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, PLATFORM } from "./helpers";

const GROUP_B_ID = "-100999";
const GROUP_B = `${INSTANCE}:chat:${GROUP_B_ID}`;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rig(opts: { withIndex?: boolean; withImporter?: boolean } = {}) {
  const repos = freshRepos();
  const dir = mkdtempSync(join(tmpdir(), "tgseek-kbroutes-"));
  dirs.push(dir);
  const kb = new KnowledgeBase(dir);
  const index = new KbIndex({ repos, files: kb, embedder: () => null, scrub: (t) => t, tasks: new TaskTracker(), signal: new AbortController().signal });
  kb.onChange = (scopeKey, path, content) => (content === null ? index.remove(scopeKey, path) : void index.indexContent(scopeKey, path, content));
  const web = {
    fetchDocument: async () => ({
      url: "https://docs.example.com/guide", contentType: "text/markdown", body: "# Remote guide\n\nThe gibbon page body.", truncated: false,
    }),
  };
  const importer = new KbImporter({
    repos, files: kb, index, web: web as never, llm: { generate: async () => { throw new Error("no model"); } }, documentSlot: () => null, carriesSecret: () => false,
  });
  for (const chatId of [GROUP_ID, GROUP_B_ID]) repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId, chatType: "group", title: `Group ${chatId}` });
  const deps: KbApiDeps = {
    kb, repos, ...(opts.withIndex === false ? {} : { index }), ...(opts.withImporter === false ? {} : { importer }), embeddingModel: () => null, maxChunks: () => 1000,
  };
  /** Calls the handler like the console server does: `rest` is the path after /api/kb. */
  const call = async (
    method: string, rest: string[], init: { query?: Record<string, string>; json?: unknown; body?: BodyInit; contentType?: string } = {},
  ) => {
    const url = new URL(`http://localhost/api/kb${rest.length ? `/${rest.join("/")}` : ""}`);
    for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = {};
    if (init.json !== undefined) headers["content-type"] = "application/json";
    if (init.contentType) headers["content-type"] = init.contentType;
    const req = new Request(url, { method, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
    const res = await handleKbApi(req, url, rest, deps);
    if (res === null) return { status: null as number | null, body: null as any, raw: "" };
    const raw = await res.text();
    return { status: res.status as number | null, body: raw ? JSON.parse(raw) : null, raw };
  };
  return { repos, kb, index, dir, call, web };
}

describe("files", () => {
  test("lists notes and round-trips a file", async () => {
    const r = rig();
    expect((await r.call("GET", [], { query: { scope: GROUP_SCOPE } })).body).toEqual({ notes: [] });
    const put = await r.call("PUT", ["file"], { json: { scope: GROUP_SCOPE, path: "a.md", content: "# A\n\nhello" } });
    expect(put.status).toBe(200);
    expect((await r.call("GET", ["file"], { query: { scope: GROUP_SCOPE, path: "a.md" } })).body.content).toBe("# A\n\nhello");
    expect((await r.call("GET", [], { query: { scope: GROUP_SCOPE } })).body.notes.map((n: { path: string }) => n.path)).toEqual(["a.md"]);
    expect((await r.call("DELETE", ["file"], { query: { scope: GROUP_SCOPE, path: "a.md" } })).body).toEqual({ ok: true });
    const gone = await r.call("GET", ["file"], { query: { scope: GROUP_SCOPE, path: "a.md" } });
    expect(gone.status).toBe(404);
  });
});

describe("documents, chunks, overview, reindex", () => {
  test("documents lists status and chunk counts and picks up a file changed on disk", async () => {
    const r = rig();
    r.kb.write(GROUP_SCOPE, "a.md", "# A\n\nfirst body");
    const first = await r.call("GET", ["documents"], { query: { scope: GROUP_SCOPE } });
    expect(first.status).toBe(200);
    expect(first.body.documents).toHaveLength(1);
    expect(first.body.documents[0]).toMatchObject({ path: "a.md", title: "A", status: "ready", chunkCount: 1, sourceKind: "note" });
    expect(first.body.coverage).toEqual({ chunks: 1, embedded: 0 });
    expect(first.body.bindings).toEqual([]);

    // Changed by hand, behind the write hook.
    const namespace = join(r.dir, "memory", "scopes", createHash("sha256").update(GROUP_SCOPE).digest("hex").slice(0, 24));
    writeFileSync(join(namespace, "b.md"), "# B\n\nadded by hand");
    const second = await r.call("GET", ["documents"], { query: { scope: GROUP_SCOPE } });
    expect(second.body.documents.map((d: { path: string }) => d.path).sort()).toEqual(["a.md", "b.md"]);
  });

  test("documents of global list every binding; of a conversation only its own", async () => {
    const r = rig();
    r.kb.write("global", "h/faq.md", "# FAQ\n\nbody");
    r.repos.kb.bind("h/faq.md", GROUP_SCOPE, "test");
    r.repos.kb.bind("h/", GROUP_B, "test");
    const global = await r.call("GET", ["documents"], { query: { scope: "global" } });
    expect(global.body.bindings.map((b: { scopeKey: string }) => b.scopeKey).sort()).toEqual([GROUP_SCOPE, GROUP_B].sort());
    const own = await r.call("GET", ["documents"], { query: { scope: GROUP_SCOPE } });
    expect(own.body.bindings).toEqual([{ path: "h/faq.md", scopeKey: GROUP_SCOPE }]);
  });

  test("chunks pages the passages and 404s for an unknown document", async () => {
    const r = rig();
    const sections = Array.from({ length: 80 }, (_, i) => `## Section ${i}\n\n${`word${i} `.repeat(400)}`).join("\n\n");
    r.kb.write(GROUP_SCOPE, "long.md", `# Long\n\n${sections}`);
    const first = await r.call("GET", ["chunks"], { query: { scope: GROUP_SCOPE, path: "long.md" } });
    expect(first.status).toBe(200);
    expect(first.body.chunks).toHaveLength(50);
    expect(first.body.nextOffset).toBe(50);
    expect(first.body.document.path).toBe("long.md");
    const next = await r.call("GET", ["chunks"], { query: { scope: GROUP_SCOPE, path: "long.md", offset: "50" } });
    expect(next.body.chunks[0].seq).toBe(50);
    expect(next.body.nextOffset).toBeNull();
    const missing = await r.call("GET", ["chunks"], { query: { scope: GROUP_SCOPE, path: "nope.md" } });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("KB_NOT_INDEXED");
    expect((await r.call("GET", ["chunks"], { query: { scope: GROUP_SCOPE, path: "long.md", offset: "-1" } })).body.field).toBe("offset");
  });

  test("overview totals documents and chunks per scope", async () => {
    const r = rig();
    r.kb.write(GROUP_SCOPE, "a.md", "# A\n\nbody");
    r.kb.write("global", "g.md", "# G\n\nbody");
    const out = await r.call("GET", ["overview"]);
    expect(out.status).toBe(200);
    expect(out.body.chunks).toBe(2);
    expect(out.body.maxChunks).toBe(1000);
    expect(out.body.indexing).toBe(true);
    expect(out.body.embeddingModel).toBeNull();
    const byScope = Object.fromEntries(out.body.scopes.map((s: { scopeKey: string }) => [s.scopeKey, s]));
    expect(byScope[GROUP_SCOPE]).toMatchObject({ documents: 1, chunks: 1, embedded: 0 });
    expect(byScope.global).toMatchObject({ documents: 1, chunks: 1 });
    expect((await rig({ withIndex: false }).call("GET", ["overview"])).body.indexing).toBe(false);
  });

  test("reindex syncs a scope with its files", async () => {
    const r = rig();
    r.kb.write(GROUP_SCOPE, "a.md", "# A\n\nbody");
    r.repos.kb.deleteDocument(GROUP_SCOPE, "a.md");
    const out = await r.call("POST", ["reindex"], { json: { scope: GROUP_SCOPE } });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ indexed: 1, removed: 0, failed: 0 });
    expect(r.repos.kb.getDocument(GROUP_SCOPE, "a.md")?.status).toBe("ready");
    // Without the index service the route is unavailable.
    expect((await rig({ withIndex: false }).call("POST", ["reindex"], { json: { scope: GROUP_SCOPE } })).status).toBe(503);
  });
});

describe("import", () => {
  test("a raw body is stored and indexed", async () => {
    const r = rig();
    const res = await r.call("POST", ["import"], {
      query: { scope: GROUP_SCOPE, filename: "notes.md" }, body: "# Notes\n\nThe heron schedule.", contentType: "text/markdown",
    });
    expect(res.status).toBe(201);
    expect(res.body.kind).toBe("markdown");
    expect(res.body.replaced).toBe(false);
    expect(res.body.document).toMatchObject({ status: "ready", sourceKind: "upload", createdBy: "console" });
    expect(r.repos.kb.getDocument(GROUP_SCOPE, res.body.document.path)?.chunkCount).toBeGreaterThan(0);
    // Importing again replaces.
    const again = await r.call("POST", ["import"], { query: { scope: GROUP_SCOPE, filename: "notes.md" }, body: "# Notes\n\nThe heron schedule.", contentType: "text/markdown" });
    expect(again.body.replaced).toBe(true);
  });

  test("an unsupported file gives 415 with a code", async () => {
    const r = rig();
    const res = await r.call("POST", ["import"], { query: { scope: GROUP_SCOPE, filename: "tool.exe" }, body: new Uint8Array([1, 2, 3]), contentType: "application/octet-stream" });
    expect(res.status).toBe(415);
    expect(res.body.code).toBe("KB_UNSUPPORTED");
  });

  test("a body over the limit gives 413", async () => {
    const r = rig();
    const res = await r.call("POST", ["import"], {
      query: { scope: GROUP_SCOPE, filename: "big.md" }, body: new Uint8Array(KB_IMPORT_BODY_LIMIT + 1), contentType: "text/markdown",
    });
    expect(res.status).toBe(413);
    expect(res.body.code).toBe("KB_TOO_LARGE");
  });

  test("an empty body and a missing filename are refused", async () => {
    const r = rig();
    expect((await r.call("POST", ["import"], { query: { scope: GROUP_SCOPE, filename: "a.md" }, body: new Uint8Array(0), contentType: "text/markdown" })).body.code).toBe("KB_EMPTY");
    const noName = await r.call("POST", ["import"], { query: { scope: GROUP_SCOPE }, body: "# x", contentType: "text/markdown" });
    expect(noName.status).toBe(400);
    expect(noName.body.field).toBe("filename");
    expect((await rig({ withImporter: false }).call("POST", ["import"], { query: { scope: GROUP_SCOPE, filename: "a.md" }, body: "# x" })).status).toBe(503);
  });

  test("import-url goes through the importer and records the source", async () => {
    const r = rig();
    const res = await r.call("POST", ["import-url"], { json: { scope: GROUP_SCOPE, url: "https://docs.example.com/guide" } });
    expect(res.status).toBe(201);
    expect(res.body.document).toMatchObject({ sourceKind: "url", sourceRef: "https://docs.example.com/guide", title: "Remote guide" });
    const bad = await r.call("POST", ["import-url"], { json: { scope: GROUP_SCOPE, url: "not a url" } });
    expect(bad.status).toBe(400);
    expect((await r.call("POST", ["import-url"], { json: { scope: GROUP_SCOPE, url: "https://docs.example.com/guide", extra: 1 } })).status).toBe(400);
  });

  test("a fetch failure is reported with its code, not thrown", async () => {
    const r = rig();
    r.web.fetchDocument = async () => { throw new Error("connection refused"); };
    const res = await r.call("POST", ["import-url"], { json: { scope: GROUP_SCOPE, url: "https://docs.example.com/guide" } });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe("KB_FETCH_FAILED");
  });
});

describe("search", () => {
  test("returns hits with score, lexical and similarity", async () => {
    const r = rig();
    r.kb.write(GROUP_SCOPE, "a.md", "# Herons\n\nThe heron nests by the river.");
    const res = await r.call("POST", ["search"], { json: { scope: GROUP_SCOPE, query: "heron" } });
    expect(res.status).toBe(200);
    expect(res.body.embeddingModel).toBeNull();
    expect(res.body.hits).toHaveLength(1);
    expect(res.body.hits[0]).toMatchObject({ scopeKey: GROUP_SCOPE, path: "a.md", lexical: true, similarity: null });
    expect(res.body.hits[0].score).toBeGreaterThan(0);
    expect(res.body.hits[0].text).toContain("heron nests");
  });

  test("asOwner reads unbound global documents from a conversation scope, false does not", async () => {
    const r = rig();
    r.kb.write("global", "private/p.md", "# P\n\nThe lynx budget.");
    const search = (asOwner?: boolean) => r.call("POST", ["search"], { json: { scope: GROUP_SCOPE, query: "lynx", ...(asOwner === undefined ? {} : { asOwner }) } });
    expect((await search(true)).body.hits.map((h: { scopeKey: string }) => h.scopeKey)).toEqual(["global"]);
    expect((await search(false)).body.hits).toEqual([]);
    expect((await search()).body.hits).toEqual([]);
    r.repos.kb.bind("private/", GROUP_SCOPE, "test");
    expect((await search(false)).body.hits).toHaveLength(1);
  });

  test("validates the body strictly", async () => {
    const r = rig();
    expect((await r.call("POST", ["search"], { json: { scope: GROUP_SCOPE, query: "" } })).status).toBe(400);
    expect((await r.call("POST", ["search"], { json: { scope: GROUP_SCOPE, query: "x", unknown: 1 } })).status).toBe(400);
    expect((await r.call("POST", ["search"], { body: "{}", contentType: "text/plain" })).status).toBe(415);
    expect((await rig({ withIndex: false }).call("POST", ["search"], { json: { scope: GROUP_SCOPE, query: "x" } })).status).toBe(503);
  });
});

describe("bindings", () => {
  test("create is 201 then idempotent 200; list by path; delete then 404", async () => {
    const r = rig();
    const create = () => r.call("POST", ["bindings"], { json: { path: "handbook/faq.md", scope: GROUP_SCOPE } });
    const first = await create();
    expect(first.status).toBe(201);
    expect(first.body.created).toBe(true);
    expect(first.body.bindings).toEqual([expect.objectContaining({ path: "handbook/faq.md", scopeKey: GROUP_SCOPE })]);
    const second = await create();
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(false);

    await r.call("POST", ["bindings"], { json: { path: "other/", scope: GROUP_B } });
    expect((await r.call("GET", ["bindings"])).body.bindings).toHaveLength(2);
    const byPath = await r.call("GET", ["bindings"], { query: { path: "other/" } });
    expect(byPath.body.bindings.map((b: { scopeKey: string }) => b.scopeKey)).toEqual([GROUP_B]);
    expect((await r.call("GET", ["bindings"], { query: { path: "../x.md" } })).status).toBe(400);

    const del = await r.call("DELETE", ["bindings"], { query: { path: "handbook/faq.md", scope: GROUP_SCOPE } });
    expect(del.body).toEqual({ deleted: true });
    expect(r.repos.kb.boundPaths(GROUP_SCOPE)).toEqual([]);
    const again = await r.call("DELETE", ["bindings"], { query: { path: "handbook/faq.md", scope: GROUP_SCOPE } });
    expect(again.status).toBe(404);
    expect(again.body.code).toBe("KB_BINDING_NOT_FOUND");
  });

  test("refuses a reserved note, malformed paths, the global scope and an unknown conversation", async () => {
    const r = rig();
    const post = (path: string, scope: string) => r.call("POST", ["bindings"], { json: { path, scope } });
    const reserved = await post("MEMORY.md", GROUP_SCOPE);
    expect(reserved.status).toBe(400);
    expect(reserved.body.code).toBe("KB_PATH");
    for (const bad of ["../x.md", "/abs.md", "a\\b.md", "notes.txt", "a//b.md", "a/./b.md", ""]) {
      const res = await post(bad, GROUP_SCOPE);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_INPUT");
    }
    const toGlobal = await post("a.md", "global");
    expect(toGlobal.status).toBe(400);
    expect(toGlobal.body.field).toBe("scope");
    const unknown = await post("a.md", `${INSTANCE}:chat:-424242`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe("CHAT_NOT_FOUND");
    expect(r.repos.kb.listBindings()).toEqual([]);
  });

  test("a binding made here opens the document to that conversation only", async () => {
    const r = rig();
    r.kb.write("global", "handbook/faq.md", "# FAQ\n\nThe lynx rule.");
    await r.call("POST", ["bindings"], { json: { path: "handbook/", scope: GROUP_SCOPE } });
    const hits = (scope: string) => r.call("POST", ["search"], { json: { scope, query: "lynx" } }).then((res) => res.body.hits.length);
    expect(await hits(GROUP_SCOPE)).toBe(1);
    expect(await hits(GROUP_B)).toBe(0);
  });
});

describe("chat answer mode", () => {
  test("reads and sets kbAnswerMode", async () => {
    const r = rig();
    r.kb.write(GROUP_SCOPE, "a.md", "# A\n\nbody");
    r.repos.kb.bind("h/", GROUP_SCOPE, "test");
    const read = await r.call("GET", ["chat"], { query: { scope: GROUP_SCOPE } });
    expect(read.body).toEqual({ scopeKey: GROUP_SCOPE, kbAnswerMode: "assist", documents: 1, boundPaths: ["h/"] });
    const set = await r.call("PUT", ["chat"], { query: { scope: GROUP_SCOPE }, json: { kbAnswerMode: "strict" } });
    expect(set.body.kbAnswerMode).toBe("strict");
    expect(r.repos.settings.getChat(GROUP_SCOPE)?.kbAnswerMode).toBe("strict");
    expect((await r.call("GET", ["chat"], { query: { scope: GROUP_SCOPE } })).body.kbAnswerMode).toBe("strict");
    await r.call("PUT", ["chat"], { query: { scope: GROUP_SCOPE }, json: { kbAnswerMode: "assist" } });
    expect(r.repos.settings.getChat(GROUP_SCOPE)?.kbAnswerMode).toBe("assist");
  });

  test("an invalid mode is 400 and an unknown conversation is 404", async () => {
    const r = rig();
    const bad = await r.call("PUT", ["chat"], { query: { scope: GROUP_SCOPE }, json: { kbAnswerMode: "wild" } });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("INVALID_INPUT");
    expect((await r.call("PUT", ["chat"], { query: { scope: GROUP_SCOPE }, json: { kbAnswerMode: "strict", extra: 1 } })).status).toBe(400);
    const unknown = await r.call("GET", ["chat"], { query: { scope: `${INSTANCE}:chat:-424242` } });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe("CHAT_NOT_FOUND");
    expect((await r.call("GET", ["chat"], { query: { scope: "global" } })).status).toBe(400);
  });
});

describe("input validation and routing", () => {
  test("an invalid scope is 400 with field scope", async () => {
    const r = rig();
    for (const [method, rest] of [["GET", []], ["GET", ["documents"]], ["GET", ["chunks"]], ["GET", ["file"]], ["DELETE", ["bindings"]]] as const) {
      const res = await r.call(method, [...rest], { query: { scope: "not a scope", path: "a.md" } });
      expect(res.status).toBe(400);
      expect(res.body.field).toBe("scope");
    }
    expect((await r.call("GET", ["documents"])).body.field).toBe("scope");
    expect((await r.call("POST", ["reindex"], { json: { scope: "nope" } })).status).toBe(400);
  });

  test("an unknown sub-path or a wrong method gives null", async () => {
    const r = rig();
    expect((await r.call("GET", ["nonsense"])).status).toBeNull();
    expect((await r.call("GET", ["documents", "extra"])).status).toBeNull();
    expect((await r.call("POST", [])).status).toBeNull();
    expect((await r.call("POST", ["documents"], { query: { scope: GROUP_SCOPE } })).status).toBeNull();
    expect((await r.call("GET", ["reindex"])).status).toBeNull();
    expect((await r.call("GET", ["search"])).status).toBeNull();
    expect((await r.call("PATCH", ["bindings"])).status).toBeNull();
    expect((await r.call("POST", ["chat"], { query: { scope: GROUP_SCOPE } })).status).toBeNull();
    expect((await r.call("POST", ["overview"])).status).toBeNull();
    expect((await r.call("POST", ["file"])).status).toBeNull();
  });
});

describe("redaction", () => {
  test("responses show a registered secret masked", async () => {
    const r = rig();
    const secret = "kb-routes-secret-5d7e2b9f41";
    // Indexed before the secret is registered, as when a secret is added to the vault later.
    const content = `# Title ${secret}\n\nThe ibex password is ${secret}.`;
    r.kb.write(GROUP_SCOPE, "creds.md", content);
    r.index.indexContent(GROUP_SCOPE, "creds.md", content, { sourceKind: "url", sourceRef: `https://example.com/?k=${secret}` });
    registerSecret(secret);
    const calls = [
      await r.call("GET", ["documents"], { query: { scope: GROUP_SCOPE } }),
      await r.call("GET", ["chunks"], { query: { scope: GROUP_SCOPE, path: "creds.md" } }),
      await r.call("POST", ["search"], { json: { scope: GROUP_SCOPE, query: "ibex password" } }),
    ];
    for (const res of calls) {
      expect(res.status).toBe(200);
      expect(res.raw).not.toContain(secret);
    }
    expect(calls[0]!.raw).toContain("<redacted>");
    expect(calls[1]!.raw).toContain("<redacted>");
    expect(calls[2]!.body.hits[0].text).toContain("<redacted>");
  });
});
