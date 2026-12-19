import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { freshRepos, makePort, silentLog, groupScope, inbound } from "./helpers";
import { MemoryRecall, recallMemories } from "../src/memory/search";
import { KbIndex } from "../src/kb/index";
import { KnowledgeBase } from "../src/memory/kb";
import { KbSyncError, KbSyncService } from "../src/kb/sync";
import { TaskTracker } from "../src/util/tasks";
import { GroupRuleEngine, DEFAULT_GROUP_RULES } from "../src/features/group-rules";
import { AdminCache } from "../src/auth";
import { ChannelRegistry } from "../src/channels/registry";
import { StdioTransport } from "../src/mcp/stdio-client";
import { mcpServerConfigSchema } from "../src/mcp/types";
import { SecretsVault } from "../src/secrets/vault";
import { TEST_KEY } from "./helpers";

const SCOPE = groupScope("hardening");

function hangingEmbedder(aborted: { value: boolean }) {
  return async (_text: string, _subject?: unknown, signal?: AbortSignal): Promise<Float32Array | null> => {
    await new Promise<void>((resolve) => signal?.addEventListener("abort", () => {
      aborted.value = signal.aborted;
      resolve();
    }, { once: true }));
    return null;
  };
}

describe("v0.6.34 core hardening", () => {
  test("memory recall aborts a timed-out embedding and keeps lexical hits", async () => {
    const repos = freshRepos();
    const memory = repos.memories.save({ scopeKey: SCOPE, targetUserId: null, fact: "The venue is Hall B", createdBy: "test" });
    repos.memories.saveEmbedding(memory, "test", Float32Array.from([1]));
    const aborted = { value: false };
    const hits = await recallMemories(repos, {
      scopeKey: SCOPE, query: "venue", related: true, embed: hangingEmbedder(aborted), embedBudgetMs: 5,
    });
    expect(aborted.value).toBe(true);
    expect(hits.map((hit) => hit.memory.id)).toEqual([memory.id]);
    expect(hits[0]!.similarity).toBeUndefined();
  });

  test("budgeted MemoryRecall lookups reuse a successful query memo", async () => {
    const repos = freshRepos();
    let calls = 0;
    const embedder = { model: "test", embed: async () => {
      calls++;
      return Float32Array.from([1, 0]);
    } };
    const recall = new MemoryRecall({ repos, embedder: () => embedder, scrub: (text) => text });
    expect(await recall.queryVector("same query", { scopeKey: SCOPE }, 100)).not.toBeNull();
    expect(await recall.queryVector("same query", { scopeKey: SCOPE }, 100)).not.toBeNull();
    expect(calls).toBe(1);
    const aborted = new AbortController();
    aborted.abort();
    expect(await recall["embedQuery"](embedder, "new query", { scopeKey: SCOPE }, aborted.signal)).toBeNull();
    expect(calls).toBe(1);
  });

  test("KB semantic search aborts a timed-out embedding and keeps lexical hits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-v34-kb-"));
    try {
      const repos = freshRepos();
      const kb = new KnowledgeBase(dir);
      const index = new KbIndex({
        repos, files: kb, embedder: () => null, scrub: (text) => text,
        tasks: new TaskTracker(), signal: new AbortController().signal, log: silentLog,
      });
      index.indexContent(SCOPE, "lexical.md", "# Venue\n\nThe venue is Hall B.");
      const aborted = { value: false };
      const embedder = { model: "test", embed: hangingEmbedder(aborted) };
      const search = new KbIndex({
        repos, files: kb, embedder: () => embedder, scrub: (text) => text,
        tasks: new TaskTracker(), signal: new AbortController().signal, log: silentLog,
      });
      // Seed one model marker so the semantic branch is entered.
      const doc = repos.kb.getDocument(SCOPE, "lexical.md")!;
      const chunk = repos.kb.chunksOf(doc.id)[0]!;
      repos.kb.saveEmbedding(chunk.id, "test", new Int8Array([127]), 1);
      const hits = await search.search({ readable: search.readableFor(SCOPE, false), query: "venue", related: true, embedBudgetMs: 5 });
      expect(aborted.value).toBe(true);
      expect(hits.map((hit) => hit.chunk.path)).toEqual(["lexical.md"]);
      expect(hits[0]!.similarity).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a KB pull discards its result when source settings change in flight", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-v34-sync-"));
    try {
      const repos = freshRepos();
      const kb = new KnowledgeBase(dir);
      const tasks = new TaskTracker();
      let release!: (result: { documents: Array<{ path: string; content: string; format: "markdown" }>; complete: boolean }) => void;
      let paused = false;
      const importer = {
        importFile: async (input: { scopeKey: string; path?: string; bytes: Uint8Array }) => {
          kb.write(input.scopeKey, input.path!, new TextDecoder().decode(input.bytes), undefined, true);
          return { replaced: false } as never;
        },
      };
      const sync = new KbSyncService({ repos, importer, files: kb, tasks, log: silentLog });
      sync.registerImporter({
        pluginId: "test-plugin", id: "source", name: "Source", sourceSchema: z.object({ value: z.string() }),
        fetch: async () => {
          if (!paused) return { documents: [{ path: "old.md", content: "# Old", format: "markdown" }], complete: true };
          return new Promise((resolve) => { release = resolve; });
        },
      });
      const source = repos.kbSources.create({ pluginId: "test-plugin", importerId: "source", name: "Source", scopeKey: SCOPE, folder: "docs", config: { value: "old" }, intervalMinutes: 15, enabled: true, createdBy: "test" });
      await sync.run(source.id);
      expect(kb.list(SCOPE).map((file) => file.path)).toEqual(["sources/docs/old.md"]);
      paused = true;
      const pending = sync.run(source.id);
      repos.kbSources.update(source.id, { config: { value: "new" } });
      release({ documents: [{ path: "new.md", content: "# New", format: "markdown" }], complete: true });
      await expect(pending).rejects.toMatchObject({ code: "KB_SOURCE_STALE" });
      expect(kb.list(SCOPE).map((file) => file.path)).toEqual(["sources/docs/old.md"]);
      expect(repos.kbSources.get(source.id)!.config).toEqual({ value: "new" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a source edit during a two-document import removes files and rows, then retries unchanged content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-v34-sync-mid-import-"));
    try {
      const repos = freshRepos();
      const kb = new KnowledgeBase(dir);
      const tasks = new TaskTracker();
      let secondStarted!: () => void;
      let releaseSecond!: () => void;
      let runNumber = 0;
      const importer = {
        importFile: async (input: { scopeKey: string; path?: string; bytes: Uint8Array }) => {
          kb.write(input.scopeKey, input.path!, new TextDecoder().decode(input.bytes), undefined, true);
          if (runNumber === 1 && input.path?.endsWith("second.md")) {
            secondStarted();
            await new Promise<void>((resolve) => { releaseSecond = resolve; });
          }
          return { replaced: false } as never;
        },
      };
      const sync = new KbSyncService({ repos, importer, files: kb, tasks, log: silentLog });
      sync.registerImporter({
        pluginId: "test-plugin", id: "source", name: "Source", sourceSchema: z.object({ value: z.string() }),
        fetch: async () => {
          runNumber++;
          return runNumber === 1
            ? { documents: [
                { path: "first.md", content: "# First", format: "markdown" },
                { path: "second.md", content: "# Second", format: "markdown" },
              ], complete: true }
            : { documents: [{ path: "first.md", content: "# First", format: "markdown" }], complete: true };
        },
      });
      const source = repos.kbSources.create({ pluginId: "test-plugin", importerId: "source", name: "Source", scopeKey: SCOPE, folder: "docs", config: { value: "old" }, intervalMinutes: 15, enabled: true, createdBy: "test" });
      const pending = sync.run(source.id);
      await new Promise<void>((resolve) => { secondStarted = resolve; });
      repos.kbSources.update(source.id, { config: { value: "new" } });
      releaseSecond();
      await expect(pending).rejects.toMatchObject({ code: "KB_SOURCE_STALE" });
      expect(kb.list(SCOPE)).toEqual([]);
      expect(repos.kbSources.docs(source.id)).toEqual([]);
      await sync.run(source.id);
      expect(kb.list(SCOPE).map((file) => file.path)).toEqual(["sources/docs/first.md"]);
      expect(kb.read(SCOPE, "sources/docs/first.md")).toContain("# First");
      expect(repos.kbSources.docs(source.id).map((doc) => doc.path)).toEqual(["first.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("group cooldown and raid maps prune expired entries and stay capped", async () => {
    const repos = freshRepos();
    const { port } = makePort(repos);
    const admins = new AdminCache(new ChannelRegistry(), silentLog);
    let now = 1_000_000;
    const engine = new GroupRuleEngine({ repos, port, admins, isOwner: () => false, log: silentLog, now: () => now });
    const called = engine["calledAdmins"];
    called.set("expired", 1);
    for (let i = 0; i < 1_005; i++) called.set(`scope-${i}`, now);
    await engine["callAdmins"]({ scopeKey: "new", instanceId: "main", chatId: "new" }, inbound({ sender: { id: "u", name: "U", kind: "user", isBot: false }, text: "@admin" }), DEFAULT_GROUP_RULES);
    expect(called.size).toBeLessThanOrEqual(1_000);
    now += 5 * 60_000;
    await engine["callAdmins"]({ scopeKey: "later", instanceId: "main", chatId: "later" }, inbound({ sender: { id: "u", name: "U", kind: "user", isBot: false }, text: "@admin" }), DEFAULT_GROUP_RULES);
    expect(called.has("expired")).toBe(false);
    const raids = engine["raids"];
    raids.set("expired", 1);
    for (let i = 0; i < 1_005; i++) raids.set(`raid-${i}`, now + 60_000);
    expect(engine.raidActive("read")).toBe(false);
    expect(raids.size).toBeLessThanOrEqual(1_000);
  });

  test("scheduled deletions retry false and thrown deletes, then drop success and old rows", async () => {
    const repos = freshRepos();
    const { port, fake } = makePort(repos);
    let now = 1_000;
    const engine = new GroupRuleEngine({ repos, port, admins: new AdminCache(new ChannelRegistry(), silentLog), isOwner: () => false, log: silentLog, now: () => now });
    let attempt = 0;
    fake.handlers.deleteMessage = () => {
      attempt++;
      if (attempt === 1) return false;
      if (attempt === 2) throw new Error("temporary");
      return true;
    };
    repos.moderation.scheduleDeletion(SCOPE, "m", now, now);
    expect(await engine.sweepDeletions()).toBe(0);
    expect(repos.moderation.dueDeletions(now)).toHaveLength(0);
    now += 10 * 60_000;
    expect(await engine.sweepDeletions()).toBe(0);
    const postponed = repos.moderation.dueDeletions(now + 5 * 60_000)[0];
    expect(postponed?.dueAt).toBe(now + 5 * 60_000);
    now = postponed!.dueAt;
    expect(await engine.sweepDeletions()).toBe(1);
    expect(repos.moderation.dueDeletions(now)).toHaveLength(0);
    repos.moderation.scheduleDeletion(SCOPE, "old", now, now - 3 * 24 * 60 * 60_000);
    expect(await engine.sweepDeletions()).toBe(0);
    expect(repos.moderation.dueDeletions(now)).toHaveLength(0);
  });

  test("stdio flush rejection fails the client and server-request paths without an unhandled rejection", async () => {
    const transport = new StdioTransport(mcpServerConfigSchema.parse({ id: "flush", name: "Flush", transport: "stdio", command: "bun" }), { vault: new SecretsVault(freshRepos().secrets, { key: TEST_KEY }) });
    const deaths: Error[] = [];
    transport.onDead = (error) => deaths.push(error);
    const child = {
      stdin: { write() {}, flush: () => Promise.reject(new Error("closed stdin")) },
      stdout: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => undefined }) },
      stderr: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => undefined }) },
      exitCode: null, signalCode: null, exited: new Promise(() => {}), kill() {},
    } as unknown as Bun.Subprocess<"pipe", "pipe", "pipe">;
    transport["child"] = child;
    await expect(transport.request("ping", {}, AbortSignal.timeout(100))).rejects.toThrow("closed stdin");
    expect(deaths).toHaveLength(1);
    transport["failure"] = null;
    transport["handleLine"](JSON.stringify({ jsonrpc: "2.0", id: "srv", method: "ping" }), 40);
    await Bun.sleep(10);
    expect(deaths).toHaveLength(2);
    transport.close();
  });
});
