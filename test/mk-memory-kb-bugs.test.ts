import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Repos } from "../src/db/repo";
import { chunkMarkdown } from "../src/kb/chunk";
import { KbCitations } from "../src/kb/citations";
import { convertToMarkdown } from "../src/kb/convert";
import { KbImporter } from "../src/kb/import";
import { KbIndex } from "../src/kb/index";
import { KbSyncService, type KbImporterRegistration } from "../src/kb/sync";
import { LearningLedger } from "../src/learning/ledger";
import { AutoExtractService } from "../src/memory/auto-extract";
import { consolidateDeterministic, refreshMemoryNote } from "../src/memory/consolidator";
import { KnowledgeBase, KnowledgeBaseError } from "../src/memory/kb";
import { CuratedNotes } from "../src/memory/notes";
import { GlobalRuleWriter } from "../src/memory/rule-merge";
import { recallMemories } from "../src/memory/search";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, GROUP_SCOPE as scopeKey, makePort, silentLog } from "./helpers";

let repos: Repos;
let dir: string | undefined;
beforeEach(() => { repos = freshRepos(); });
afterEach(() => {
  repos.db.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});
const base = { scopeKey, targetUserId: null, createdBy: "1" };
const bytes = (s: string) => new TextEncoder().encode(s);

for (const edit of ["manual", "same marker", "unreadable"]) {
  test(`MK-01 nightly refresh skips a concurrent edit without cache invalidation: ${edit}`, async () => {
    for (let i = 0; i < 8; i++) repos.memories.save({ ...base, fact: "Project fact " + i });
    let file = "";
    let unreadable = false;
    const notes = new CuratedNotes({
      read() {
        if (unreadable) throw new KnowledgeBaseError(413, "KB_SIZE", "too large");
        return file;
      },
      write: (_, __, body) => file = body,
    });
    if (edit === "same marker") notes.writeMemoryNote(scopeKey, "old", "12345678");
    notes.memoryNote(scopeKey);
    const llm = new FakeLlm(() => {
      file += "handwritten";
      unreadable = edit === "unreadable";
      return { text: "model text" };
    });
    expect(await refreshMemoryNote(repos, scopeKey, { notes, llm }, Date.now())).toBe(false);
    expect(file).toContain("handwritten");
  });
}

for (const proposal of [false, true]) {
  test(`MK-02 concurrent edit defers merge of ${proposal ? "proposal" : "rule"}`, async () => {
    const rule = { ...base, scopeKey: "global", category: "rule" as const };
    const pinned = Array.from({ length: 10 }, (_, i) => repos.memories.save({ ...rule, pinned: true, fact: "Set project date " + i }));
    const target = proposal ? repos.memories.save({ ...rule, fact: "Speak Spanish", targetUserId: "2" }) : pinned[0]!;
    const writer = new GlobalRuleWriter({ repos, combine: async () => {
      repos.memories.update("global", target.id, { fact: "Keep this edit", updatedAt: target.updatedAt });
      return null;
    } });
    if (proposal) await writer.pin(target, "1");
    else await writer.save({ ...rule, fact: "Set project date today" });
    expect(repos.memories.get("global", target.id)).toMatchObject({ fact: "Keep this edit", pinned: !proposal });
    expect(repos.memories.countRetired("global")).toBe(0);
  });
}

const extractDeps = () => ({ repos, tasks: new TaskTracker(), enabled: () => true, slotAvailable: () => true });
for (const action of ["UPDATE", "SUPERSEDE", "same batch"]) {
  test(`MK-03 stale ${action} cannot replace a newer edit`, async () => {
    const memory = repos.memories.save({ ...base, fact: "The project starts in May" });
    const facts = ["The project starts on May 5", "The project starts on June 1"].map(fact => ({ fact, category: "fact" }));
    if (action !== "same batch") facts.pop();
    const llm = new FakeLlm((_, i) => {
      if (!i) return { text: JSON.stringify({ facts }) };
      if (action !== "same batch") repos.memories.update(scopeKey, memory.id, { fact: "Cancelled", updatedAt: memory.updatedAt });
      return { text: JSON.stringify({ decisions: facts.map(({ fact }, index) => ({
        index, fact, target: memory.id, action: action === "same batch" ? "UPDATE" : action,
      })) }) };
    });
    const ledger = new LearningLedger({ repos, ownerScopes: () => [], port: makePort(repos).port });
    const service = new AutoExtractService({ ...extractDeps(), llm, ledger, recall: async () => [{ memory, score: 1, lexical: true }] });
    const messages = ["1", "2", "3"].map(messageId => ({
      scopeKey, messageId, senderId: "1", senderName: "A", replyToId: null, kind: "text" as const, content: facts[0]!.fact, createdAt: Date.now(),
    }));
    const result = await service.extractSegment({ scopeKey, messages });
    expect(llm.calls).toHaveLength(2);
    expect(result.updated).toHaveLength(action === "same batch" ? 1 : 0);
    expect(result.saved.map(m => m.fact)).toEqual([facts.at(-1)!.fact]);
    expect(result.superseded).toBe(0);
    expect(result.duplicates).toBe(0);
    expect(repos.learningEvents.list()).toContainEqual(expect.objectContaining({
      action: "add", status: "applied", targetId: String(result.saved[0]!.id), summary: facts.at(-1)!.fact,
    }));
    expect(repos.memories.get(scopeKey, memory.id)?.fact).toBe(action === "same batch" ? facts[0]!.fact : "Cancelled");
  });
}

test("MK-04 identical concurrent plugin writes consume one slot", async () => {
  const service = new AutoExtractService({ ...extractDeps(), llm: new FakeLlm(() => ({})), recall: async () => [] });
  const save = () => service.writeFromPlugin({ ...base, pluginId: "sample", fact: "Project Indigo phase 4", category: "fact" });
  const results = await Promise.all([save(), save()]);
  expect(results.flatMap(r => r.saved)).toHaveLength(1);
  expect(results.reduce((n, r) => n + r.duplicates, 0)).toBe(1);
});

test("MK-05 a recent edit prevents archival and wins an eviction tie", () => {
  const a = repos.memories.save({ ...base, fact: "Old", confidence: 0.7 });
  const b = repos.memories.save({ ...base, fact: "Other", confidence: 0.7 });
  const now = b.createdAt + 181 * 86400000;
  repos.memories.markUsed([a.id], a.createdAt);
  repos.memories.markUsed([b.id], now - 1000);
  repos.memories.update(scopeKey, a.id, { fact: "Edited", updatedAt: now - 1 });
  const victim = repos.memories.evictionCandidate(scopeKey, now);
  expect(consolidateDeterministic(repos, { now }).archived ?? 0).toBe(0);
  expect(repos.memories.get(scopeKey, a.id)?.fact).toBe("Edited");
  expect(victim?.id).toBe(b.id);
});

test("MK-06 expired nearest neighbours do not take semantic ranks", async () => {
  const at = Date.now();
  const q = new Float32Array([1, 0]);
  for (let i = 0; i <= 80; i++) {
    const m = repos.memories.save({ ...base, fact: "item" + i, expiresAt: i < 80 ? at + 10000 : null });
    repos.memories.saveEmbedding(m, "mock", i < 80 ? q : new Float32Array([0.8, 0.6]));
  }
  const hits = await recallMemories(repos, { scopeKey, query: "unrelated", embed: async () => q, threshold: 0.5, limit: 1, now: at + 20000 });
  expect(hits.map(h => h.memory.fact)).toEqual(["item80"]);
});

function setupKb(fetch: KbImporterRegistration["fetch"]) {
  dir = mkdtempSync(join(tmpdir(), "mk-kb-"));
  const files = new KnowledgeBase(dir);
  const tasks = new TaskTracker();
  const charges: unknown[] = [];
  const changes: string[] = [];
  const index = new KbIndex({
    repos, files, tasks, signal: new AbortController().signal, log: silentLog, scrub: t => t,
    embedder: () => ({ model: "mock", embed: async (_, subject) => {
      charges.push(subject);
      return new Float32Array([1, 0]);
    } }),
  });
  files.onChange = (scope, path, content, charge, deferIndex = false) => {
    changes.push(path);
    if (content === null) index.remove(scope, path);
    else if (!deferIndex) index.indexContent(scope, path, content, { charge });
  };
  const importer = new KbImporter({
    repos, files, index, llm: new FakeLlm(() => ({})), documentSlot: () => null, carriesSecret: () => false,
    web: { fetchDocument: async () => { throw new Error("offline"); } },
  });
  const sync = new KbSyncService({ repos, importer, files, tasks, log: silentLog });
  sync.registerImporter({ pluginId: "sample", id: "docs", name: "Docs", sourceSchema: z.object({}), fetch });
  const { id } = sync.create({ scopeKey, name: "Docs", pluginId: "sample", importerId: "docs", folder: "s", config: {}, createdBy: "1" });
  return { files, tasks, sync, id, importer, changes, charges };
}

const first = { path: "a.md", content: "first" };
const second = { path: "a.txt", content: "second" };
const kbPath = "sources/s/a.md";

test("MK-07 a collision cannot steal an existing path or leave stale hashes", async () => {
  let documents = [first];
  const { sync, id, files, tasks } = setupKb(async () => ({ documents, complete: true }));
  await sync.run(id);
  documents = [second, first];
  expect(await sync.run(id)).toMatchObject({ skipped: 1, unchanged: 1 });
  documents = [first];
  await sync.run(id);
  await tasks.idle(2000);
  expect(files.read(scopeKey, kbPath)).toContain("first");
  expect(repos.kbSources.docs(id).map(d => d.path)).toEqual(["a.md"]);
});

test("MK-07 reserve unchanged owners and force reimport of legacy aliases", async () => {
  let round = 0;
  const { sync, id, files, tasks } = setupKb(async (_, { previous }) => {
    if (++round === 2) return { documents: [second], unchanged: ["a.md"], complete: true };
    return previous.has(first.path) ? { documents: [], unchanged: [first.path], complete: true } : { documents: [first], complete: true };
  });
  await sync.run(id);
  await sync.run(id);
  const retained = files.read(scopeKey, kbPath);
  const doc = repos.kbSources.docs(id).find(d => d.path === first.path)!;
  repos.kbSources.putDoc(id, { ...doc, path: second.path });
  files.write(scopeKey, kbPath, "wrong");
  await sync.run(id);
  await tasks.idle(2000);
  expect(retained).toContain("first");
  expect(files.read(scopeKey, kbPath)).toContain("first");
  expect(repos.kbSources.docs(id)).toHaveLength(1);
});

test("MK-08 remove closes the run gate before yielding", async () => {
  const { sync, id, tasks } = setupKb(async () => ({ documents: [first], complete: true }));
  const [removed, run] = await Promise.allSettled([sync.remove(id, { deleteDocuments: true }), sync.run(id)]);
  await tasks.idle(2000);
  expect(removed.status).toBe("fulfilled");
  expect(run.status).toBe("rejected");
  expect(repos.kbSources.docs(id)).toEqual([]);
  expect(repos.kb.getDocument(scopeKey, kbPath)).toBeNull();
});

test("MK-08 removal waits for the active pull and rejects new runs and removals", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pulls = 0;
  const { sync, id, tasks } = setupKb(async () => {
    pulls++;
    started.resolve();
    await release.promise;
    return { documents: [first], complete: true };
  });
  const active = sync.run(id);
  await started.promise;
  const removal = sync.remove(id, { deleteDocuments: true });
  const conflicts = Promise.allSettled([sync.run(id), sync.remove(id)]);
  expect(repos.kbSources.get(id)).not.toBeNull();
  release.resolve();
  await expect(active).rejects.toMatchObject({ status: 409, code: "KB_SOURCE_STALE" });
  expect(await removal).toEqual({ removed: true, documents: 0 });
  await tasks.idle(2000);
  for (const conflict of await conflicts) {
    expect(conflict).toMatchObject({ status: "rejected", reason: { status: 409, code: "KB_SOURCE_REMOVING" } });
  }
  expect(pulls).toBe(1);
  expect(repos.kbSources.get(id)).toBeNull();
  expect(repos.kbSources.docs(id)).toEqual([]);
  expect(repos.kb.getDocument(scopeKey, kbPath)).toBeNull();
});

test("MK-09 one import notifies once and embeds only with caller and provenance", async () => {
  const { tasks, importer, charges, changes } = setupKb(async () => ({ documents: [], complete: true }));
  const callerKey = "tg:user:1";
  const { document, path } = await importer.importFile({ scopeKey, filename: "a.md", bytes: bytes("hello"), createdBy: "1", budget: { callerKey } });
  expect(await tasks.idle(2000)).toBe(true);
  expect(changes).toEqual([path]);
  expect(document).toMatchObject({ createdBy: "1", sourceRef: "a.md" });
  expect(charges).toEqual([{ scopeKey, callerKey }]);
});

test("MK-10 a single long code line is split into bounded fenced passages", () => {
  const body = JSON.stringify({ a: "alpha ".repeat(10000) });
  const chunks = chunkMarkdown("~~~json\n" + body + "\n~~~");
  expect(Math.max(...chunks.map(c => c.tokensEst))).toBeLessThanOrEqual(800);
  expect(chunks.map(c => c.text.match(/^~~~json\n([\s\S]*)\n~~~$/)?.[1]).join("")).toBe(body);
});

test("MK-11 missing JSON table fields never use inherited methods", () => {
  const { markdown } = convertToMarkdown({ kind: "json", bytes: bytes('[{"constructor":"yes","toString":"ok"},{"other":"x"}]') });
  expect(markdown).toContain("yes");
  expect(markdown).not.toContain("[native code]");
});

test("MK-12 three-digit citations count toward the six-source limit", () => {
  const c = new KbCitations();
  for (let id = 1; id <= 100; id++) c.mark({
    id, documentId: 1, scopeKey, seq: id, headingPath: "", text: "text", tokensEst: 1,
    path: "a.md", title: "t", sourceKind: "note", sourceRef: "",
  });
  expect(c.footer("[K101][K999999999999999999999][K100]")).toBe("[K100] t");
  expect(c.footer("[K100][K1][K2][K3][K4][K5][K6]")?.split("\n")).toHaveLength(6);
});
