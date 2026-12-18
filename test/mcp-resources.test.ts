/**
 * MCP resources, read-only (v0.6.5): `McpClient.listResources` /
 * `readResource` (paging, caps, blob decoding, the 5 MiB limit, only on a
 * server that advertised resources), and the knowledge-base source "MCP
 * resources" end to end: a scripted Streamable HTTP server, a real
 * `McpManager` and a real `KbSyncService` over `KbImporter`, `KnowledgeBase`
 * and `KbIndex` in a temporary directory.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { KbImporter } from "../src/kb/import";
import { KbIndex } from "../src/kb/index";
import { KB_CORE_OWNER, KbSyncError, KbSyncService } from "../src/kb/sync";
import { containsRegisteredSecret, registerSecret } from "../src/logger";
import { McpClient, MCP_RESOURCE_MAX_BYTES } from "../src/mcp/client";
import { mcpResourceImporter, MCP_RESOURCES_IMPORTER_ID, resourceKind, resourcePath } from "../src/mcp/kb-importer";
import { McpManager } from "../src/mcp/manager";
import { mcpServerConfigSchema } from "../src/mcp/types";
import { KnowledgeBase } from "../src/memory/kb";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { handlePluginRuntimeApi } from "../src/web-admin/plugin-routes";
import { FakeLlm, freshRepos, groupScope, silentLog, TEST_KEY } from "./helpers";

const SCOPE = groupScope("-100555");
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface Entry { uri: string; name?: string; title?: string; mimeType?: string }
type ReadAnswer = { contents: unknown[] } | "error";

/** A Streamable HTTP server with resources: `entries` paged `pageSize` at a time, `read` answers one URI. */
function resourceServer(opts: { onlyResources?: boolean; resources?: boolean; entries: () => unknown[]; pageSize?: number; read: (uri: string) => ReadAnswer }) {
  const calls: { method: string; params?: { cursor?: string; uri?: string } }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { id, method, params } = await req.json() as { id?: number; method: string; params?: { cursor?: string; uri?: string } };
      calls.push({ method, ...(params ? { params } : {}) });
      if (method === "initialize") {
        return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { ...(opts.onlyResources ? {} : { tools: {} }), ...(opts.resources !== false ? { resources: {} } : {}) } } },
          { headers: { "Mcp-Session-Id": "r1" } });
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/list") return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
      if (method === "resources/list") {
        const all = opts.entries();
        const size = opts.pageSize ?? 100;
        const offset = Number(params?.cursor ?? 0);
        const next = offset + size < all.length ? String(offset + size) : undefined;
        return Response.json({ jsonrpc: "2.0", id, result: { resources: all.slice(offset, offset + size), ...(next ? { nextCursor: next } : {}) } });
      }
      if (method === "resources/read") {
        const answer = opts.read(params?.uri ?? "");
        if (answer === "error") return Response.json({ jsonrpc: "2.0", id, error: { code: -32002, message: "Resource not found" } });
        return Response.json({ jsonrpc: "2.0", id, result: answer });
      }
      return new Response(null, { status: 404 });
    },
  });
  cleanup.push(() => server.stop(true));
  return { url: server.url.href, calls };
}

async function client(server: { url: string }) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const vault = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const config = mcpServerConfigSchema.parse({ id: "res", name: "Res", url: server.url, allowPrivateNetwork: true, timeoutMs: 10_000 });
  const mcp = new McpClient(config, { vault });
  cleanup.push(() => mcp.close());
  await mcp.discover();
  return mcp;
}

const entries = (n: number, prefix = "file:///docs/") => Array.from({ length: n }, (_, i): Entry => ({ uri: `${prefix}${i}.md`, name: `doc ${i}`, mimeType: "text/markdown" }));

describe("McpClient resources", () => {
  test("LM-27: padding is excluded from the cumulative 5 MiB limit and must be valid", async () => {
    const blob = Buffer.alloc(MCP_RESOURCE_MAX_BYTES).toString("base64");
    const mcp = await client(resourceServer({
      entries: () => [],
      read: (uri) => ({ contents: uri === "bad" ? [{ blob: "AA=" }] : [{ blob }, ...(uri === "over" ? [{ blob: "AA==" }] : [])] }),
    }));
    expect((await mcp.readResource("exact"))[0]?.bytes?.byteLength).toBe(MCP_RESOURCE_MAX_BYTES);
    await expect(mcp.readResource("over")).rejects.toThrow("exceeds 5 MiB");
    await expect(mcp.readResource("bad")).rejects.toThrow("base64");
  });

  test("lists every page up to the end; a cut-off or malformed list is incomplete", async () => {
    const resourceOnly = resourceServer({ onlyResources: true, entries: () => entries(1), read: () => "error" });
    await client(resourceOnly);
    expect(resourceOnly.calls.some((call) => call.method === "tools/list")).toBe(false);
    const three = await client(resourceServer({ entries: () => entries(3), pageSize: 2, read: () => "error" }));
    expect(three.features).toEqual({ toolsListChanged: false, resources: true });
    expect(await three.listResources()).toEqual({ complete: true, resources: entries(3) });

    // 501 entries: the first 500, incomplete.
    const many = await client(resourceServer({ entries: () => entries(501), pageSize: 100, read: () => "error" }));
    const capped = await many.listResources();
    expect(capped.resources).toHaveLength(500);
    expect(capped.complete).toBe(false);

    // 25 pages of one: twenty are read.
    const pages = await client(resourceServer({ entries: () => entries(25), pageSize: 1, read: () => "error" }));
    const paged = await pages.listResources();
    expect(paged.resources).toHaveLength(20);
    expect(paged.complete).toBe(false);

    const odd = await client(resourceServer({ entries: () => [{ name: "no uri" }, ...entries(1)], read: () => "error" }));
    expect(await odd.listResources()).toEqual({ complete: false, resources: entries(1) });
  });

  test("reads text as sent and decodes blobs; above 5 MiB is refused; a larger message than tools get is allowed", async () => {
    const big = "x".repeat(1024 * 1024);
    const over = Buffer.alloc(MCP_RESOURCE_MAX_BYTES + 1, 7).toString("base64");
    const mcp = await client(resourceServer({
      entries: () => [],
      read: (uri) => {
        if (uri === "mem://text") return { contents: [{ uri, mimeType: "text/plain", text: "hello" }] };
        if (uri === "mem://blob") return { contents: [{ uri, mimeType: "application/octet-stream", blob: Buffer.from("héllo").toString("base64") }] };
        if (uri === "mem://big") return { contents: [{ uri, text: big }] };
        if (uri === "mem://over") return { contents: [{ uri, blob: over }] };
        if (uri === "mem://bad") return { contents: [{ uri, blob: "not base64!" }] };
        return "error";
      },
    }));
    expect(await mcp.readResource("mem://text")).toEqual([{ uri: "mem://text", mimeType: "text/plain", text: "hello" }]);
    const [blob] = await mcp.readResource("mem://blob");
    expect(new TextDecoder().decode(blob!.bytes)).toBe("héllo");
    expect((await mcp.readResource("mem://big"))[0]!.text).toHaveLength(big.length);
    await expect(mcp.readResource("mem://over")).rejects.toThrow("exceeds 5 MiB");
    await expect(mcp.readResource("mem://bad")).rejects.toThrow("base64");
    await expect(mcp.readResource("mem://missing")).rejects.toThrow("JSON-RPC error");
  });

  test("a server that did not advertise resources is never asked", async () => {
    const server = resourceServer({ resources: false, entries: () => entries(1), read: () => ({ contents: [] }) });
    const mcp = await client(server);
    expect(mcp.features.resources).toBe(false);
    await expect(mcp.listResources()).rejects.toThrow("does not offer resources");
    await expect(mcp.readResource("file:///docs/0.md")).rejects.toThrow("does not offer resources");
    expect(server.calls.map((call) => call.method)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  });
});

describe("resource kinds and paths", () => {
  test("only kinds the converter handles in code are taken", () => {
    expect(resourceKind("file:///a/b.md", "text/markdown")).toBe("markdown");
    expect(resourceKind("file:///a/b", "text/x-python")).toBe("text");
    expect(resourceKind("file:///a/b.md", "text/plain")).toBe("markdown");
    expect(resourceKind("file:///a/b", "application/vnd.api+json")).toBe("json");
    expect(resourceKind("file:///a/b.csv", undefined)).toBe("csv");
    expect(resourceKind("file:///a/b.docx", undefined)).toBe("docx");
    expect(resourceKind("file:///a/b.pdf", "application/pdf")).toBeNull();
    expect(resourceKind("file:///a/b.png", "image/png")).toBeNull();
    expect(resourceKind("file:///a/b", undefined)).toBeUndefined();
  });

  test("a URI becomes a safe relative path with an extension of its kind", () => {
    const none = new Set<string>();
    expect(resourcePath("file:///docs/guide/install.md", "file:///docs/", "markdown", none)).toBe("guide/install.md");
    expect(resourcePath("docs://guide/install", "", "markdown", none)).toBe("guide/install.md");
    expect(resourcePath("file:///docs/a%2F..%2F..%2Fetc/passwd", "file:///docs/", "text", none)).toBe("a-..-..-etc/passwd.txt");
    expect(resourcePath("file:///docs/../../x.md", "file:///docs/", "markdown", none)).toBe("x.md");
    expect(resourcePath("file:///1/2/3/4/5/6/7/8.md", "", "markdown", none)).toBe("1-2-3/4/5/6/7/8.md");
    expect(resourcePath("db://rows?id=3", "", "json", none)).toMatch(/^rows-[0-9a-f]{8}\.json$/);
    expect(resourcePath("mem://", "", "text", none)).toMatch(/^resource-[0-9a-f]{8}\.txt$/);
    expect(resourcePath("file:///docs/x.md", "file:///docs/", "markdown", new Set(["x.md"]))).toMatch(/^x-[0-9a-f]{8}\.md$/);
  });
});

/** A real knowledge base, sync service and MCP manager over one scripted server. */
async function world(server: { url: string }, opts: { resources?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-mcp-kb-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const kb = new KnowledgeBase(dir);
  const index = new KbIndex({
    repos, files: kb, embedder: () => null, scrub: (t) => t, maxChunks: () => 100_000, tasks: new TaskTracker(), signal: new AbortController().signal, log: silentLog,
  });
  kb.onChange = (scopeKey, path, content) => {
    try {
      if (content === null) index.remove(scopeKey, path);
      else index.indexContent(scopeKey, path, content);
    } catch { /* a full index leaves the file */ }
  };
  const importer = new KbImporter({
    repos, files: kb, index,
    web: { fetchDocument: async () => { throw new Error("network disabled in tests"); } } as unknown as ConstructorParameters<typeof KbImporter>[0]["web"],
    llm: new FakeLlm(() => ({ text: "" })), documentSlot: () => null, carriesSecret: containsRegisteredSecret,
  });
  const sync = new KbSyncService({ repos, importer, files: kb, tasks: new TaskTracker(), log: silentLog });
  const vault = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const manager = new McpManager(repos.mcpServers, new ToolExecutor([], silentLog), { vault, allowDangerousPlugins: false, log: silentLog });
  cleanup.push(() => manager.close());
  sync.registerCoreImporter(mcpResourceImporter(manager));
  await manager.create({ id: "res", name: "Res", url: server.url, allowPrivateNetwork: true, enabled: true, resources: opts.resources ?? true, timeoutMs: 10_000 });
  const source = sync.create({
    pluginId: KB_CORE_OWNER, importerId: MCP_RESOURCES_IMPORTER_ID, name: "Docs", scopeKey: SCOPE, folder: "docs",
    config: { server: "res", uriPrefix: "file:///docs/" }, createdBy: "system:web-admin",
  });
  return { repos, sync, manager, source };
}

async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
  } catch (err) {
    if (err instanceof KbSyncError) return err.code;
    throw err;
  }
  return undefined;
}

describe("knowledge-base source: MCP resources", () => {
  test("LM-24: title-only changes update the KB once", async () => {
    const entry = { uri: "file:///docs/a.md", title: "Old title" };
    const { repos, sync, source } = await world(resourceServer({
      entries: () => [entry], read: () => ({ contents: [{ text: "hi" }] }),
    }));
    expect((await sync.run(source.id)).added).toBe(1);
    entry.title = "New title";
    expect((await sync.run(source.id)).updated).toBe(1);
    expect(repos.kb.getDocument(SCOPE, "sources/docs/a.md")?.title).toBe(entry.title);
    expect((await sync.run(source.id)).unchanged).toBe(1);
  });

  const SECRET = "mcp-resource-vault-value-91c2e7";

  test("pulls the matching text resources into the source folder; removes a vanished one only after a complete run", async () => {
    registerSecret(SECRET);
    const files: Record<string, { mimeType?: string; text?: string; blob?: string } | "error"> = {
      "file:///docs/guide/install.md": { mimeType: "text/markdown", text: "# Install\n\nRun the installer." },
      "file:///docs/data.json": { mimeType: "application/json", text: '{"name":"tgseek","port":8080}' },
      "file:///docs/notes": { text: "Plain notes about the setup." },
      "file:///docs/readme.txt": { blob: Buffer.from("A readme sent as a blob.").toString("base64") },
      "file:///docs/logo.png": { mimeType: "image/png", blob: Buffer.from([137, 80, 78, 71]).toString("base64") },
      "file:///docs/leak.md": { mimeType: "text/markdown", text: `# Deploy\n\nUse ${SECRET} to deploy.` },
      "file:///other/outside.md": { mimeType: "text/markdown", text: "# Not in the prefix" },
    };
    const listing = () => Object.entries(files).map(([uri, file]) => ({
      uri, name: uri.split("/").pop(), ...(file !== "error" && file.mimeType ? { mimeType: file.mimeType } : {}),
    }));
    const server = resourceServer({
      entries: listing, pageSize: 3,
      read: (uri) => {
        const file = files[uri];
        if (!file || file === "error") return "error";
        return { contents: [{ uri, ...file }] };
      },
    });
    const { repos, sync, source } = await world(server);
    const view = sync.importerViews().find((importer) => importer.pluginId === KB_CORE_OWNER);
    expect(view).toMatchObject({ id: MCP_RESOURCES_IMPORTER_ID, name: "MCP resources" });

    const first = await sync.run(source.id);
    const path = (p: string) => `sources/docs/${p}`;
    for (const p of ["guide/install.md", "data.json.md", "notes.md", "readme.md"]) expect(repos.kb.getDocument(SCOPE, path(p))).not.toBeNull();
    expect(first).toMatchObject({ added: 4, removed: 0 });
    // The leaking resource was refused, not stored masked; the image and the other folder were never imported.
    expect(repos.kb.getDocument(SCOPE, path("leak.md"))).toBeNull();
    expect(first.notes.join("\n")).toContain("stored secret");
    expect(first.notes.join("\n")).not.toContain(SECRET);
    expect(server.calls.filter((call) => call.method === "resources/read").map((call) => call.params?.uri)).not.toContain("file:///docs/logo.png");
    expect(server.calls.filter((call) => call.method === "resources/read").map((call) => call.params?.uri)).not.toContain("file:///other/outside.md");
    // Attributed to the server, not to a plugin.
    expect(repos.kb.getDocument(SCOPE, path("guide/install.md"))).toMatchObject({
      createdBy: "mcp:res", sourceKind: "import", sourceRef: "mcp:res file:///docs/guide/install.md",
    });

    // `notes` vanishes, but `data.json` cannot be read: the run is incomplete and nothing is removed.
    delete files["file:///docs/notes"];
    files["file:///docs/data.json"] = "error";
    const second = await sync.run(source.id);
    expect(second).toMatchObject({ removed: 0 });
    expect(repos.kb.getDocument(SCOPE, path("notes.md"))).not.toBeNull();
    expect(repos.kb.getDocument(SCOPE, path("data.json.md"))).not.toBeNull();

    files["file:///docs/data.json"] = { mimeType: "application/json", text: "   " };
    expect(await sync.run(source.id)).toMatchObject({ removed: 0 });
    expect(repos.kb.getDocument(SCOPE, path("data.json.md"))).not.toBeNull();

    // Everything reads again: the run is complete and the vanished document goes; unchanged ones are kept.
    files["file:///docs/data.json"] = { mimeType: "application/json", text: '{"name":"tgseek","port":8080}' };
    const third = await sync.run(source.id);
    expect(third).toMatchObject({ removed: 1, added: 0, updated: 0 });
    expect(third.unchanged).toBeGreaterThanOrEqual(3);
    expect(repos.kb.getDocument(SCOPE, path("notes.md"))).toBeNull();
    expect(repos.kb.getDocument(SCOPE, path("guide/install.md"))).not.toBeNull();
  });

  test("refuses with a clear error when resources are off, the server is missing, or it offers none", async () => {
    const server = resourceServer({ entries: () => entries(1), read: (uri) => ({ contents: [{ uri, text: "# Zero" }] }) });
    const { sync, manager, source, repos } = await world(server, { resources: false });
    expect(await codeOf(sync.run(source.id))).toBe("KB_MCP_RESOURCES_OFF");
    expect(sync.get(source.id)).toMatchObject({ lastStatus: "error", lastError: "KB_MCP_RESOURCES_OFF" });
    expect(server.calls.some((call) => call.method.startsWith("resources/"))).toBe(false);

    await manager.update("res", { resources: true });
    expect(await sync.run(source.id)).toMatchObject({ added: 1 });
    expect(repos.kb.getDocument(SCOPE, "sources/docs/0.md")).not.toBeNull();

    await manager.update("res", { enabled: false });
    expect(await codeOf(sync.run(source.id))).toBe("KB_MCP_SERVER");
    const missing = sync.create({
      pluginId: KB_CORE_OWNER, importerId: MCP_RESOURCES_IMPORTER_ID, name: "Missing", scopeKey: SCOPE, folder: "missing",
      config: { server: "nope" }, createdBy: "system:web-admin",
    });
    expect(await codeOf(sync.run(missing.id))).toBe("KB_MCP_SERVER");

    const bare = resourceServer({ resources: false, entries: () => [], read: () => "error" });
    const other = await world(bare);
    expect(await codeOf(other.sync.run(other.source.id))).toBe("KB_MCP_NO_RESOURCES");
  });

  test("the owner id core is the core's alone, and the console may add a source for it", async () => {
    const server = resourceServer({ entries: () => [], read: () => "error" });
    const { sync, repos } = await world(server);
    expect(() => sync.registerImporter({
      pluginId: "core", id: "fake", name: "Fake", sourceSchema: mcpServerConfigSchema, fetch: async () => ({ documents: [], complete: false }),
    })).toThrow("invalid id");

    const call = async (body: unknown) => {
      const url = new URL("http://console.local/api/kb-sources");
      const req = new Request(url, { method: "POST", headers: { "content-type": "application/json", "x-tgseek-locale": "en" }, body: JSON.stringify(body) });
      const res = await handlePluginRuntimeApi(req, url, { repos, kbSync: sync });
      return { status: res!.status, body: (await res!.json()) as Record<string, unknown> };
    };
    const base = { importerId: MCP_RESOURCES_IMPORTER_ID, name: "Docs 2", scopeKey: SCOPE, folder: "docs-two", config: { server: "res" } };
    const created = await call({ pluginId: "core", ...base });
    expect(created.status).toBe(201);
    expect(created.body.source).toMatchObject({ pluginId: "core", importerId: MCP_RESOURCES_IMPORTER_ID, available: true });
    expect((await call({ pluginId: "sdk", ...base, folder: "docs-three" })).status).toBe(400);
    expect((await call({ pluginId: "core", ...base, folder: "docs-four", config: { server: "res", max: 0 } })).body.code).toBe("KB_SOURCE_CONFIG");
  });
});
