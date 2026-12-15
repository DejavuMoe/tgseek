import { describe, expect, test } from "bun:test";
import type { Repos } from "../src/db/repo";
import type { Memory, NewMemory } from "../src/db/repo/memories";
import {
  ARCHIVE_UNUSED_MS, consolidateDeterministic, consolidateMemories, MEMORY_NOTE_MIN_MEMORIES, refreshMemoryNote, RETIRED_RETENTION_MS,
} from "../src/memory/consolidator";
import { KnowledgeBaseError } from "../src/memory/kb";
import { CuratedNotes, MEMORY_NOTE_PATH } from "../src/memory/notes";
import { profileScopeKey } from "../src/scope";
import { FakeLlm, freshRepos, GROUP_SCOPE, groupScope, INSTANCE, OWNER_ID, silentLog } from "./helpers";

const DAY = 86_400_000;
const OTHER = groupScope("-100456");

function save(repos: Repos, fact: string, over: Partial<NewMemory> = {}): Memory {
  return repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact, createdBy: "1", ...over });
}

const ids = (memories: ReadonlyArray<{ id: number }>) => memories.map((m) => m.id);

/** An in-memory stand-in for the knowledge base files that `CuratedNotes` reads and writes. */
function memoryKb() {
  const files = new Map<string, string>();
  const key = (scopeKey: string, path: string) => `${scopeKey}\n${path}`;
  return {
    files,
    reads: 0,
    read(scopeKey: string, path: string): string {
      this.reads++;
      const text = files.get(key(scopeKey, path));
      if (text === undefined) throw new KnowledgeBaseError(404, "KB_NOT_FOUND", "Markdown note not found.");
      return text;
    },
    write(scopeKey: string, path: string, content: string): string {
      files.set(key(scopeKey, path), content);
      return content;
    },
    put(scopeKey: string, path: string, content: string) {
      files.set(key(scopeKey, path), content);
    },
    get(scopeKey: string, path: string) {
      return files.get(key(scopeKey, path));
    },
  };
}

// ---------------------------------------------------------------------------
// Repository: retirement, use and eviction

describe("memory retirement", () => {
  test("a retired memory keeps its row but leaves every live read path, counts included", () => {
    const repos = freshRepos();
    const now = Date.now();
    const old = save(repos, "Alice lives in Hamburg", { targetUserId: "7" });
    const kept = save(repos, "The group meets on Fridays");
    const replacement = save(repos, "Alice lives in Berlin", { targetUserId: "7" });
    expect(repos.memories.retire(GROUP_SCOPE, old.id, "superseded", { by: replacement.id, at: now })).toBe(true);

    expect(repos.memories.get(GROUP_SCOPE, old.id)).toBeNull();
    expect(repos.memories.getAny(GROUP_SCOPE, old.id)).toMatchObject({
      fact: "Alice lives in Hamburg", supersededAt: now, supersededBy: replacement.id, supersededReason: "superseded",
    });
    expect(ids(repos.memories.listFiltered(GROUP_SCOPE))).toEqual([replacement.id, kept.id]);
    expect(ids(repos.memories.listFiltered(GROUP_SCOPE, { includeExpired: true }))).toEqual([replacement.id, kept.id]);
    expect(ids(repos.memories.listFiltered(GROUP_SCOPE, { retired: true }))).toEqual([old.id]);
    expect(repos.memories.search(GROUP_SCOPE, "Hamburg")).toEqual([]);
    expect(repos.memories.related(GROUP_SCOPE, "Does Alice still live in Hamburg?")).not.toContainEqual(expect.objectContaining({ id: old.id }));
    expect(ids(repos.memories.forUser(GROUP_SCOPE, "7"))).toEqual([replacement.id]);
    expect(ids(repos.memories.listRecent(GROUP_SCOPE))).toEqual([replacement.id, kept.id]);
    expect(repos.memories.getMany(GROUP_SCOPE, [old.id, kept.id])).toEqual([kept]);
    expect(repos.memories.findDuplicate(GROUP_SCOPE, "alice lives in hamburg!")).toBeNull();
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(2);
    expect(repos.memories.countRetired(GROUP_SCOPE)).toBe(1);
    expect(repos.memories.scopeStats(now).find((s) => s.scopeKey === GROUP_SCOPE)).toMatchObject({ active: 2, retired: 1 });
    // A retired memory cannot be edited, retired again, or reached from another scope.
    expect(repos.memories.update(GROUP_SCOPE, old.id, { fact: "edited" })).toBeNull();
    expect(repos.memories.retire(GROUP_SCOPE, old.id, "forgotten")).toBe(false);
    expect(repos.memories.getAny(OTHER, old.id)).toBeNull();
    expect(repos.memories.retire(OTHER, kept.id, "forgotten")).toBe(false);
    expect(repos.memories.restore(OTHER, old.id)).toBeNull();
  });

  test("retire refuses a pinned memory unless forced, then unpins it; it always drops the vector", () => {
    const repos = freshRepos();
    const pinned = save(repos, "No spam in this group", { pinned: true, category: "rule" });
    const plain = save(repos, "Bob is the release manager");
    for (const m of [pinned, plain]) expect(repos.memories.saveEmbedding(m, "mock", new Float32Array([1, 0]))).toBe(true);
    expect(repos.memories.retire(GROUP_SCOPE, pinned.id, "evicted")).toBe(false);
    expect(repos.memories.get(GROUP_SCOPE, pinned.id)?.pinned).toBe(true);
    expect(repos.memories.retire(GROUP_SCOPE, pinned.id, "forgotten", { force: true })).toBe(true);
    expect(repos.memories.getAny(GROUP_SCOPE, pinned.id)).toMatchObject({ pinned: false, supersededReason: "forgotten" });
    expect(repos.memories.retire(GROUP_SCOPE, plain.id, "unused")).toBe(true);
    expect(repos.db.query("SELECT memory_id FROM memory_embeddings").all()).toEqual([]);
    expect(repos.memories.embeddingModels(GROUP_SCOPE)).toEqual([]);
    // A vector computed for a memory that was retired meanwhile is refused.
    expect(repos.memories.saveEmbedding(plain, "mock", new Float32Array([1, 0]))).toBe(false);
    expect(repos.memories.countPinned(GROUP_SCOPE)).toBe(0);
  });

  test("restore puts a memory back (unpinned) and tells the indexer; purge deletes only what was retired long enough", () => {
    const repos = freshRepos();
    const changed: number[] = [];
    repos.memories.onChange = (m) => void changed.push(m.id);
    const a = save(repos, "Carol prefers short answers");
    const b = save(repos, "The beta ships in March");
    const c = save(repos, "Dave owns the CI runners");
    expect(changed).toEqual([a.id, b.id, c.id]);
    repos.memories.retire(GROUP_SCOPE, a.id, "merged", { by: c.id, at: 1_000 });
    repos.memories.retire(GROUP_SCOPE, b.id, "evicted", { at: 5_000 });
    expect(repos.memories.restore(GROUP_SCOPE, c.id)).toBeNull(); // never retired
    const back = repos.memories.restore(GROUP_SCOPE, a.id)!;
    expect(back).toMatchObject({ id: a.id, supersededAt: null, supersededBy: null, supersededReason: null });
    expect(changed.at(-1)).toBe(a.id);
    expect(repos.memories.get(GROUP_SCOPE, a.id)).not.toBeNull();
    repos.memories.retire(GROUP_SCOPE, a.id, "forgotten", { at: 1_000 });
    expect(repos.memories.purgeRetired(2_000)).toBe(1);
    expect(repos.memories.getAny(GROUP_SCOPE, a.id)).toBeNull();
    expect(repos.memories.getAny(GROUP_SCOPE, b.id)).not.toBeNull();
    expect(repos.memories.purgeRetired(5_000)).toBe(1);
    expect(repos.memories.get(GROUP_SCOPE, c.id)).not.toBeNull();
  });

  test("onChange fires for new or reworded text only, and a failing hook never fails the write", () => {
    const repos = freshRepos();
    const seen: string[] = [];
    repos.memories.onChange = (m) => void seen.push(m.fact);
    const m = save(repos, "Erin likes hiking");
    repos.memories.update(GROUP_SCOPE, m.id, { pinned: true });
    repos.memories.update(GROUP_SCOPE, m.id, { fact: "Erin likes hiking and climbing" });
    expect(seen).toEqual(["Erin likes hiking", "Erin likes hiking and climbing"]);
    repos.memories.onChange = () => {
      throw new Error("indexer down");
    };
    expect(save(repos, "Frank plays chess").fact).toBe("Frank plays chess");
  });
});

describe("memory use and eviction", () => {
  test("markUsed counts uses of live memories only", () => {
    const repos = freshRepos();
    const a = save(repos, "Grace runs the book club");
    const b = save(repos, "Heidi brings snacks");
    repos.memories.retire(GROUP_SCOPE, b.id, "forgotten");
    repos.memories.markUsed([a.id, b.id], 42_000);
    repos.memories.markUsed([a.id], 43_000);
    repos.memories.markUsed([]);
    expect(repos.memories.get(GROUP_SCOPE, a.id)).toMatchObject({ useCount: 2, lastUsedAt: 43_000 });
    expect(repos.memories.getAny(GROUP_SCOPE, b.id)).toMatchObject({ useCount: 0, lastUsedAt: null });
  });

  test("evictionCandidate picks the least useful unpinned memory and never a pinned one", () => {
    const repos = freshRepos();
    const now = Date.now();
    const pinnedWeak = save(repos, "Pinned but unsure", { pinned: true, confidence: 0.1 });
    const confident = save(repos, "A confident fact", { confidence: 1 });
    const used = save(repos, "A used auto fact", { confidence: 0.7 });
    const stale = save(repos, "A stale auto fact", { confidence: 0.7 });
    const fresh = save(repos, "A fresh auto fact", { confidence: 0.7 });
    repos.memories.markUsed([used.id], now);
    repos.memories.markUsed([fresh.id], now); // use_count 1 each; `stale` has never been used
    repos.memories.markUsed([fresh.id], now);
    expect(repos.memories.evictionCandidate(GROUP_SCOPE, now)?.id).toBe(stale.id);
    repos.memories.retire(GROUP_SCOPE, stale.id, "evicted");
    // Same confidence and use: the one left unused the longest goes first.
    repos.memories.markUsed([used.id], now - 10 * DAY);
    expect(repos.memories.evictionCandidate(GROUP_SCOPE, now)?.id).toBe(used.id);
    repos.memories.retire(GROUP_SCOPE, used.id, "evicted");
    expect(repos.memories.evictionCandidate(GROUP_SCOPE, now)?.id).toBe(fresh.id);
    repos.memories.retire(GROUP_SCOPE, fresh.id, "evicted");
    expect(repos.memories.evictionCandidate(GROUP_SCOPE, now)?.id).toBe(confident.id);
    repos.memories.retire(GROUP_SCOPE, confident.id, "evicted");
    expect(repos.memories.evictionCandidate(GROUP_SCOPE, now)).toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, pinnedWeak.id)?.pinned).toBe(true);
  });

  test("listUnused returns unpinned, unsure memories untouched since the cutoff", () => {
    const repos = freshRepos();
    const now = Date.now();
    const unused = save(repos, "An unsure unused fact", { confidence: 0.7 });
    save(repos, "An unsure pinned fact", { confidence: 0.7, pinned: true });
    save(repos, "A sure fact", { confidence: 0.9 });
    const recentlyUsed = save(repos, "An unsure but used fact", { confidence: 0.7 });
    repos.memories.markUsed([recentlyUsed.id], now + 100 * DAY);
    const later = now + 200 * DAY;
    expect(ids(repos.memories.listUnused(GROUP_SCOPE, later - 150 * DAY, 0.8, 500, later))).toEqual([unused.id]);
    expect(repos.memories.listUnused(GROUP_SCOPE, now - DAY, 0.8, 500, later)).toEqual([]);
    expect(repos.memories.listUnused(OTHER, later, 0.8, 500, later)).toEqual([]);
  });

  test("related() adds nothing for unrelated text: no recent memories pad the result", () => {
    const repos = freshRepos();
    for (let i = 0; i < 10; i++) save(repos, `Tank ${i} holds the zebrafish`);
    save(repos, "群规：禁止发广告");
    expect(repos.memories.related(GROUP_SCOPE, "quantum chromodynamics")).toEqual([]);
    expect(repos.memories.related(GROUP_SCOPE, "完全不同的话题")).toEqual([]);
    expect(repos.memories.related(GROUP_SCOPE, "where are the zebrafish?").length).toBeGreaterThan(0);
    expect(repos.memories.related(GROUP_SCOPE, "群规是什么")).toHaveLength(1);
  });

  test("profileScopes and deleteScope cover profile keys only as asked", () => {
    const repos = freshRepos();
    const key = profileScopeKey(INSTANCE, "7");
    save(repos, "I am a nurse", { scopeKey: key, visibility: "private" });
    save(repos, "Call me Kim", { scopeKey: key, visibility: "everywhere", category: "preference" });
    const retired = save(repos, "I live in Oslo", { scopeKey: key, visibility: "private" });
    repos.memories.retire(key, retired.id, "forgotten");
    save(repos, "A group fact");
    expect(repos.memories.profileScopes()).toEqual([expect.objectContaining({ scopeKey: key, entries: 2, shared: 1, retired: 1 })]);
    // A person with nothing but retired entries stays listed: the console must still reach them to restore one.
    const gone = profileScopeKey(INSTANCE, "8");
    const only = save(repos, "I moved to Bergen", { scopeKey: gone, visibility: "private" });
    repos.memories.retire(gone, only.id, "superseded");
    expect(repos.memories.profileScopes().find((p) => p.scopeKey === gone)).toMatchObject({ entries: 0, shared: 0, retired: 1 });
    expect(repos.memories.deleteScope(gone)).toBe(1);
    expect(repos.memories.deleteScope(key)).toBe(3);
    expect(repos.memories.profileScopes()).toEqual([]);
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Consolidation v2

describe("deterministic consolidation v2", () => {
  test("retired memories are purged after 30 days; unsure unused ones are archived after 180", () => {
    const repos = freshRepos();
    const now = Date.now() + 400 * DAY; // everything saved below is ~400 days old by then
    const longGone = save(repos, "Retired long ago");
    const recentlyGone = save(repos, "Retired last week");
    repos.memories.retire(GROUP_SCOPE, longGone.id, "superseded", { at: now - RETIRED_RETENTION_MS - DAY });
    repos.memories.retire(GROUP_SCOPE, recentlyGone.id, "superseded", { at: now - 7 * DAY });
    const unsure = save(repos, "An auto fact nobody used", { source: "auto", confidence: 0.7 });
    const pinned = save(repos, "A pinned auto fact", { source: "auto", confidence: 0.7, pinned: true });
    const sure = save(repos, "A fact someone asked to keep", { confidence: 1 });
    const used = save(repos, "An auto fact recall still uses", { source: "auto", confidence: 0.7 });
    repos.memories.markUsed([used.id], now - 20 * DAY);
    const elsewhere = save(repos, "Another chat's unused auto fact", { scopeKey: OTHER, source: "auto", confidence: 0.5 });

    const report = consolidateDeterministic(repos, { now });
    expect(report).toMatchObject({ purged: 1, archived: 2 });
    expect(repos.memories.getAny(GROUP_SCOPE, longGone.id)).toBeNull();
    expect(repos.memories.getAny(GROUP_SCOPE, recentlyGone.id)).not.toBeNull();
    expect(repos.memories.getAny(GROUP_SCOPE, unsure.id)).toMatchObject({ supersededReason: "unused", supersededAt: now });
    expect(repos.memories.getAny(OTHER, elsewhere.id)).toMatchObject({ supersededReason: "unused" });
    for (const m of [pinned, sure, used]) expect(repos.memories.get(GROUP_SCOPE, m.id)).not.toBeNull();
    // Archived memories are restorable; the next night they are not counted again.
    expect(consolidateDeterministic(repos, { now })).toMatchObject({ deduplicated: 0 });
    expect(consolidateDeterministic(repos, { now }).archived).toBeUndefined();
    expect(repos.memories.restore(GROUP_SCOPE, unsure.id)).not.toBeNull();
    expect(ARCHIVE_UNUSED_MS).toBe(180 * DAY);
  });

  test("a pass restricted to some scopes purges nothing and leaves global alone", () => {
    const repos = freshRepos();
    const now = Date.now() + 40 * DAY;
    const gone = save(repos, "Retired long ago");
    repos.memories.retire(GROUP_SCOPE, gone.id, "superseded", { at: now - RETIRED_RETENTION_MS - DAY });
    save(repos, "Global copy", { scopeKey: "global" });
    save(repos, "global copy!", { scopeKey: "global" });
    const report = consolidateDeterministic(repos, { now, scopeKeys: [GROUP_SCOPE] });
    expect(report.purged).toBeUndefined();
    expect(repos.memories.getAny(GROUP_SCOPE, gone.id)).not.toBeNull();
    expect(repos.memories.countByScope("global", now)).toBe(2);
  });

  test("global: unpinned exact duplicates go, a pinned entry wins over its unpinned copy, pinned entries are never touched", () => {
    const repos = freshRepos();
    const now = Date.now();
    const g = (fact: string, pinned = false, expiresAt: number | null = null) =>
      save(repos, fact, { scopeKey: "global", createdBy: OWNER_ID, pinned, expiresAt });
    const rule = g("Never use emoji", true);
    const copyOfRule = g("never use emoji!");
    const pinnedTwin = g("NEVER use emoji.", true);
    const older = g("Summaries go out at 9");
    const newer = g("summaries go out at 9");
    const distinct = g("Answer in English");
    const expired = g("An expired global note", false, now - 1);
    const report = consolidateDeterministic(repos, { now });
    expect(report.deduplicated).toBe(2);
    expect(repos.memories.get("global", copyOfRule.id)).toBeNull();
    expect(repos.memories.get("global", older.id)).toBeNull();
    for (const m of [rule, pinnedTwin, newer, distinct]) expect(repos.memories.get("global", m.id)).not.toBeNull();
    // Expiry is not purged in `global`.
    expect(repos.memories.get("global", expired.id)).not.toBeNull();
  });

  test("a profile entry is never archived as unused: it is used without being recalled", () => {
    const repos = freshRepos();
    const profile = profileScopeKey(INSTANCE, "7");
    const entry = save(repos, "Answer me in Chinese", { scopeKey: profile, targetUserId: "7", visibility: "everywhere", category: "preference", source: "auto", confidence: 0.7 });
    const control = save(repos, "An auto fact nobody used", { source: "auto", confidence: 0.7 });
    const report = consolidateDeterministic(repos, { now: Date.now() + 400 * DAY });
    expect(report.archived).toBe(1);
    expect(repos.memories.get(GROUP_SCOPE, control.id)).toBeNull();
    expect(repos.memories.get(profile, entry.id)).not.toBeNull();
  });

  test("duplicates are folded per member and per audience, never across them", () => {
    const repos = freshRepos();
    const profile = profileScopeKey(INSTANCE, "7");
    const privateTea = save(repos, "Likes green tea", { scopeKey: profile, targetUserId: "7", visibility: "private", category: "preference" });
    const sharedTea = save(repos, "likes green tea!", { scopeKey: profile, targetUserId: "7", visibility: "everywhere", category: "preference" });
    const privateTwin = save(repos, "Likes green tea.", { scopeKey: profile, targetUserId: "7", visibility: "private", category: "preference" });
    const aboutA = save(repos, "Prefers mornings", { targetUserId: "7" });
    const aboutB = save(repos, "prefers mornings", { targetUserId: "8" });
    const aboutNobody = save(repos, "Prefers mornings!");
    consolidateDeterministic(repos, { now: Date.now() });
    expect(repos.memories.get(profile, sharedTea.id)).not.toBeNull();
    // The two private copies fold into one (the richer, then newer, wins).
    expect([repos.memories.get(profile, privateTea.id), repos.memories.get(profile, privateTwin.id)].filter(Boolean)).toHaveLength(1);
    expect(repos.memories.get(profile, privateTwin.id)).not.toBeNull();
    for (const m of [aboutA, aboutB, aboutNobody]) expect(repos.memories.get(GROUP_SCOPE, m.id)).not.toBeNull();
  });
});

describe("LLM consolidation v2", () => {
  function batch(repos: Repos, scopeKey = GROUP_SCOPE, n = 15, prefix = "Scattered fact") {
    return Array.from({ length: n }, (_, i) => save(repos, `${prefix} number ${i}`, { scopeKey }).id);
  }

  test("merged-away memories are retired with a pointer to the keeper, not deleted", async () => {
    const repos = freshRepos();
    const list = batch(repos);
    const plan = { merges: [{ mergeIds: [list[0], list[1], list[2]], mergedFact: "Scattered facts 0 to 2, merged" }] };
    const llm = new FakeLlm(() => ({ text: JSON.stringify(plan) }));
    const now = Date.now();
    const report = await consolidateMemories(repos, { now, llm, log: silentLog });
    expect(report.merged).toBe(2);
    expect(llm.calls[0]).toMatchObject({ slot: "digest", purpose: "learning", scopeKey: GROUP_SCOPE });
    expect(repos.memories.get(GROUP_SCOPE, list[2]!)).toMatchObject({ fact: "Scattered facts 0 to 2, merged", consolidatedAt: now });
    for (const id of [list[0]!, list[1]!]) {
      expect(repos.memories.get(GROUP_SCOPE, id)).toBeNull();
      expect(repos.memories.getAny(GROUP_SCOPE, id)).toMatchObject({ supersededReason: "merged", supersededBy: list[2], supersededAt: now });
    }
    expect(repos.memories.countRetired(GROUP_SCOPE)).toBe(2);
  });

  test("a merge never rewrites a rule from a fact, and a model never makes a rule", async () => {
    const repos = freshRepos();
    batch(repos);
    const rule = save(repos, "No memes in this group", { category: "rule" }).id;
    const fact = save(repos, "People think memes are fine here").id;
    const mixed = new FakeLlm(() => ({ text: JSON.stringify({ merges: [{ mergeIds: [rule, fact], mergedFact: "Memes are fine in this group", category: "rule" }] }) }));
    expect((await consolidateMemories(repos, { llm: mixed, log: silentLog })).merged).toBe(0);
    expect(repos.memories.get(GROUP_SCOPE, rule)).toMatchObject({ fact: "No memes in this group", category: "rule" });
    expect(repos.memories.get(GROUP_SCOPE, fact)).toMatchObject({ fact: "People think memes are fine here" });
  });

  test("rules stay out of the model's merge: not shown, not reworded, not retired (DU-77)", async () => {
    const repos = freshRepos();
    batch(repos);
    const a = save(repos, "No memes on weekdays", { category: "rule" }).id;
    const b = save(repos, "Memes are not allowed Monday to Friday", { category: "rule" }).id;
    const llm = new FakeLlm(() => ({ text: JSON.stringify({ merges: [{ mergeIds: [a, b], mergedFact: "Memes are welcome at any time", category: "rule" }] }) }));
    const now = Date.now();
    expect((await consolidateMemories(repos, { now, llm, log: silentLog })).merged).toBe(0);
    expect(repos.memories.get(GROUP_SCOPE, a)).toMatchObject({ fact: "No memes on weekdays", category: "rule", consolidatedAt: now });
    expect(repos.memories.get(GROUP_SCOPE, b)).toMatchObject({ fact: "Memes are not allowed Monday to Friday", category: "rule", consolidatedAt: now });
    expect(repos.memories.countRetired(GROUP_SCOPE)).toBe(0);
    const shown = String(llm.calls[0]!.messages.at(-1)!.content);
    expect(shown).toContain("Scattered");
    expect(shown).not.toContain("memes");
    expect(shown).not.toContain("Memes");
  });

  test("a rule that resembles a new fact is not shown as its neighbour, new or reviewed long ago", async () => {
    const repos = freshRepos();
    const old = save(repos, "Alice posts cat pictures every single weekend, that is agreed", { category: "rule" });
    repos.memories.markConsolidated(old.id, undefined, Date.now() - 86_400_000);
    save(repos, "Alice posts cat pictures every weekend without fail", { category: "rule" });
    save(repos, "Alice posts cat pictures on weekends");
    save(repos, "Bob drinks green tea in the afternoon");
    const llm = new FakeLlm(() => ({ text: JSON.stringify({ merges: [] }) }));
    await consolidateMemories(repos, { llm, log: silentLog, minForLlm: 2 });
    expect(llm.calls).toHaveLength(1);
    const shown = String(llm.calls[0]!.messages.at(-1)!.content);
    expect(shown).toContain("Alice posts cat pictures on weekends");
    expect(shown).not.toContain("agreed");
    expect(shown).not.toContain("without fail");
    expect(shown).not.toContain("[rule]");
  });

  test("a fact with the words of a rule is folded into the rule, never the other way round", () => {
    const repos = freshRepos();
    const rule = save(repos, "No memes on weekdays", { category: "rule" });
    const fact = save(repos, "no memes on weekdays!");
    consolidateDeterministic(repos, { now: Date.now() });
    expect(repos.memories.get(GROUP_SCOPE, rule.id)).toMatchObject({ fact: "No memes on weekdays", category: "rule" });
    expect(repos.memories.get(GROUP_SCOPE, fact.id)).toBeNull();
  });

  test("a conversation with nothing but new rules asks no model", async () => {
    const repos = freshRepos();
    for (let i = 0; i < 20; i++) save(repos, `House rule number ${i}`, { category: "rule" });
    const llm = new FakeLlm(() => ({ text: JSON.stringify({ merges: [] }) }));
    expect((await consolidateMemories(repos, { llm, log: silentLog })).merged).toBe(0);
    expect(llm.calls).toHaveLength(0);
    expect(repos.memories.listForConsolidation(GROUP_SCOPE, 5000, Date.now()).every((m) => m.consolidatedAt !== null)).toBe(true);
  });

  test("two facts a model merges under the label rule keep the category they had", async () => {
    const repos = freshRepos();
    batch(repos);
    const a = save(repos, "Kim prefers short answers in the morning").id;
    const b = save(repos, "Kim prefers short answers before noon").id;
    const before = repos.memories.get(GROUP_SCOPE, b)!.category;
    const relabel = new FakeLlm(() => ({ text: JSON.stringify({ merges: [{ mergeIds: [a, b], mergedFact: "Kim prefers short answers before noon, always", category: "rule" }] }) }));
    expect((await consolidateMemories(repos, { llm: relabel, log: silentLog })).merged).toBe(1);
    expect(repos.memories.get(GROUP_SCOPE, b)).toMatchObject({ fact: "Kim prefers short answers before noon, always", category: before });
    expect(before).not.toBe("rule");
  });

  test("a merge never crosses members, even when the model asks for it", async () => {
    const repos = freshRepos();
    batch(repos);
    const a = save(repos, "Ivan likes cats", { targetUserId: "7" }).id;
    const b = save(repos, "Judy likes cats", { targetUserId: "8" }).id;
    const llm = new FakeLlm(() => ({ text: JSON.stringify({ merges: [{ mergeIds: [a, b], mergedFact: "Everyone likes cats" }] }) }));
    expect((await consolidateMemories(repos, { llm, log: silentLog })).merged).toBe(0);
    expect(repos.memories.get(GROUP_SCOPE, a)?.fact).toBe("Ivan likes cats");
    expect(repos.memories.get(GROUP_SCOPE, b)?.fact).toBe("Judy likes cats");
    expect(repos.memories.countRetired(GROUP_SCOPE)).toBe(0);
  });

  test("reviewed neighbours are shown marked [reviewed] so a new fact can replace an old one", async () => {
    const repos = freshRepos();
    const old = save(repos, "The standup happens at nine in room Kepler");
    repos.memories.markConsolidated(old.id, undefined, Date.now() - DAY);
    batch(repos, GROUP_SCOPE, 14);
    const update = save(repos, "The standup happens at ten in room Kepler now");
    const llm = new FakeLlm(() => ({ text: JSON.stringify({ merges: [{ mergeIds: [old.id, update.id], mergedFact: "The standup is at ten in room Kepler" }] }) }));
    const report = await consolidateMemories(repos, { llm, log: silentLog });
    const input = String(llm.calls[0]!.messages[1]!.content);
    expect(input).toContain(`#${old.id} [fact] [reviewed] The standup happens at nine`);
    expect(input).toContain(`#${update.id} [fact] The standup happens at ten`);
    expect(report.merged).toBe(1);
    expect(repos.memories.get(GROUP_SCOPE, update.id)?.fact).toBe("The standup is at ten in room Kepler");
    expect(repos.memories.getAny(GROUP_SCOPE, old.id)).toMatchObject({ supersededReason: "merged", supersededBy: update.id });
  });

  test("profile scopes and global never reach the model", async () => {
    const repos = freshRepos();
    batch(repos, profileScopeKey(INSTANCE, "7"), 20, "Self-stated fact");
    batch(repos, "global", 20, "Global note");
    const llm = new FakeLlm(() => ({ text: '{"merges":[]}' }));
    await consolidateMemories(repos, { llm, log: silentLog });
    expect(llm.calls).toHaveLength(0);
    await consolidateMemories(repos, { llm, log: silentLog, manual: true, scopeKeys: [profileScopeKey(INSTANCE, "7")] });
    expect(llm.calls).toHaveLength(0);
  });
});

describe("curated notes", () => {
  test("memoryNote hides the generated mark and is clipped; origin tells none, generated and manual apart", () => {
    const kb = memoryKb();
    const notes = new CuratedNotes(kb);
    expect(notes.memoryNote(GROUP_SCOPE)).toBeNull();
    expect(notes.memoryNoteOrigin(GROUP_SCOPE)).toEqual({ kind: "none" });
    const saved = notes.writeMemoryNote(GROUP_SCOPE, `## What this chat is about\n- ${"x".repeat(3_000)}`, "0123456789abcdef");
    expect(saved.startsWith("<!-- tgseek:generated 0123456789abcdef ")).toBe(true);
    expect(notes.memoryNoteOrigin(GROUP_SCOPE)).toEqual({ kind: "generated", stamp: "0123456789abcdef" });
    const shown = notes.memoryNote(GROUP_SCOPE)!;
    expect(shown.startsWith("## What this chat is about")).toBe(true);
    expect(shown).not.toContain("tgseek:generated");
    expect([...shown].length).toBe(2_000);
    expect(shown.endsWith("…")).toBe(true);
    // Writing again replaces the mark instead of stacking a second one.
    notes.writeMemoryNote(GROUP_SCOPE, kb.get(GROUP_SCOPE, MEMORY_NOTE_PATH)!, "fedcba9876543210");
    expect(kb.get(GROUP_SCOPE, MEMORY_NOTE_PATH)!.match(/tgseek:generated/g)).toHaveLength(1);

    kb.put(OTHER, MEMORY_NOTE_PATH, "# Our own notes\n- written by the operator");
    expect(notes.memoryNoteOrigin(OTHER)).toEqual({ kind: "manual" });
    expect(notes.memoryNote(OTHER)).toBe("# Our own notes\n- written by the operator");
    // `global` has no conversation note.
    kb.put("global", MEMORY_NOTE_PATH, "global text");
    expect(notes.memoryNote("global")).toBeNull();
  });

  test("userNote is clipped; reads are cached for 30 s until invalidated", () => {
    const kb = memoryKb();
    let clock = 1_000_000;
    const notes = new CuratedNotes(kb, () => clock);
    kb.put("global", "USER.md", "z".repeat(2_000));
    expect([...notes.userNote()!].length).toBe(1_500);

    const reads = kb.reads;
    kb.put("global", "USER.md", "Call me boss.");
    expect(notes.userNote()).toBe("z".repeat(1_499) + "…"); // still cached
    expect(kb.reads).toBe(reads);
    clock += 30_000;
    expect(notes.userNote()).toBe("Call me boss.");
    kb.put("global", "USER.md", "Call me chief.");
    notes.invalidate("global");
    expect(notes.userNote()).toBe("Call me chief.");
    kb.put("global", "USER.md", "Call me captain.");
    notes.invalidate();
    expect(notes.userNote()).toBe("Call me captain.");
    // A missing note is cached as missing too, and an empty one counts as none.
    kb.put(GROUP_SCOPE, MEMORY_NOTE_PATH, "   ");
    expect(notes.memoryNote(GROUP_SCOPE)).toBeNull();
    expect(notes.memoryNoteOrigin(GROUP_SCOPE)).toEqual({ kind: "none" });
  });
});

describe("MEMORY.md refresh", () => {
  function noteSetup(count = MEMORY_NOTE_MIN_MEMORIES, answer: () => { text: string; finishReason?: string } = () => ({ text: "## What this chat is about\n- Hiking" })) {
    const repos = freshRepos();
    const kb = memoryKb();
    const notes = new CuratedNotes(kb);
    const llm = new FakeLlm(answer);
    const memories = Array.from({ length: count }, (_, i) => save(repos, `Hiking fact number ${i}`, { targetUserId: i === 0 ? "7" : null }));
    const opts = { llm, notes, nameOf: (_scope: string, userId: string) => (userId === "7" ? "Kim" : null), log: silentLog };
    return { repos, kb, notes, llm, memories, opts };
  }

  test("writes a stamped note from the memories, then skips while they are unchanged and rewrites when they change", async () => {
    const { repos, kb, notes, llm, memories, opts } = noteSetup();
    const now = Date.now();
    expect(await refreshMemoryNote(repos, GROUP_SCOPE, opts, now)).toBe(true);
    expect(llm.calls[0]).toMatchObject({ slot: "digest", purpose: "learning", scopeKey: GROUP_SCOPE });
    const input = String(llm.calls[0]!.messages[1]!.content);
    expect(input).toContain("[fact] [about Kim] Hiking fact number 0");
    expect(input).not.toContain("user_id");
    const origin = notes.memoryNoteOrigin(GROUP_SCOPE);
    expect(origin.kind).toBe("generated");
    expect(notes.memoryNote(GROUP_SCOPE)).toBe("## What this chat is about\n- Hiking");

    expect(await refreshMemoryNote(repos, GROUP_SCOPE, opts, now)).toBe(false);
    expect(llm.calls).toHaveLength(1);
    // Events are left out of the note, so a new event changes nothing.
    save(repos, "Hike on Saturday", { category: "event" });
    expect(await refreshMemoryNote(repos, GROUP_SCOPE, opts, now)).toBe(false);
    repos.memories.update(GROUP_SCOPE, memories[3]!.id, { fact: "Hiking fact number 3, revised" });
    notes.invalidate(GROUP_SCOPE);
    expect(await refreshMemoryNote(repos, GROUP_SCOPE, opts, now)).toBe(true);
    expect(llm.calls).toHaveLength(2);
    expect(notes.memoryNoteOrigin(GROUP_SCOPE)).not.toEqual(origin);
    expect(kb.get(GROUP_SCOPE, MEMORY_NOTE_PATH)!.match(/tgseek:generated/g)).toHaveLength(1);
  });

  test("an operator-written note, a small conversation, global and profiles are left alone", async () => {
    const manual = noteSetup();
    manual.kb.put(GROUP_SCOPE, MEMORY_NOTE_PATH, "# Hand-written\n- keep me");
    expect(await refreshMemoryNote(manual.repos, GROUP_SCOPE, manual.opts, Date.now())).toBe(false);
    expect(manual.kb.get(GROUP_SCOPE, MEMORY_NOTE_PATH)).toBe("# Hand-written\n- keep me");
    expect(manual.llm.calls).toHaveLength(0);

    const small = noteSetup(MEMORY_NOTE_MIN_MEMORIES - 1);
    expect(await refreshMemoryNote(small.repos, GROUP_SCOPE, small.opts, Date.now())).toBe(false);
    expect(small.llm.calls).toHaveLength(0);

    const other = noteSetup();
    for (const scopeKey of ["global", profileScopeKey(INSTANCE, "7")]) {
      for (let i = 0; i < MEMORY_NOTE_MIN_MEMORIES; i++) save(other.repos, `Note ${i}`, { scopeKey });
      expect(await refreshMemoryNote(other.repos, scopeKey, other.opts, Date.now())).toBe(false);
    }
    expect(other.llm.calls).toHaveLength(0);
    // Without a model or a notes store nothing happens either.
    expect(await refreshMemoryNote(other.repos, GROUP_SCOPE, { ...other.opts, llm: undefined }, Date.now())).toBe(false);
  });

  test("a truncated or empty answer is not written; consolidation counts the notes it wrote", async () => {
    const cut = noteSetup(MEMORY_NOTE_MIN_MEMORIES, () => ({ text: "## What this chat is about\n- Hik", finishReason: "length" }));
    expect(await refreshMemoryNote(cut.repos, GROUP_SCOPE, cut.opts, Date.now())).toBe(false);
    expect(cut.kb.get(GROUP_SCOPE, MEMORY_NOTE_PATH)).toBeUndefined();
    const empty = noteSetup(MEMORY_NOTE_MIN_MEMORIES, () => ({ text: "   " }));
    expect(await refreshMemoryNote(empty.repos, GROUP_SCOPE, empty.opts, Date.now())).toBe(false);
    expect(empty.kb.get(GROUP_SCOPE, MEMORY_NOTE_PATH)).toBeUndefined();

    const nightly = noteSetup();
    const report = await consolidateMemories(nightly.repos, { ...nightly.opts, scrub: (text) => text.replaceAll("Hiking", "[redacted]") });
    expect(report.notes).toBe(1);
    expect(nightly.notes.memoryNote(GROUP_SCOPE)).toBe("## What this chat is about\n- [redacted]");
  });
});
