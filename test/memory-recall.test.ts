import { describe, expect, test } from "bun:test";
import type { Repos } from "../src/db/repo";
import type { Memory, NewMemory } from "../src/db/repo/memories";
import {
  DEFAULT_SIMILARITY_THRESHOLD, defaultThresholdFor, type MemoryEmbedder, MemoryIndexer, MemoryRecall, MemoryVectorCache,
  passesLexicalFloor, queryTermsOf, recallMemories, SimilarityCalibrator, SWEEP_INTERVAL_MS,
} from "../src/memory/search";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_SCOPE, groupScope } from "./helpers";

const DAY = 86_400_000;
const OTHER = groupScope("-100456");
const MODEL = "mock-embed";
/** The query vector of every semantic test below. */
const Q = new Float32Array([1, 0, 0]);
/** Text with no word, trigram or bigram in common with any fact below. */
const NO_WORDS = "xyzzy plugh";

/** A unit vector whose similarity to `Q` is `s`. */
const at = (s: number) => new Float32Array([s, Math.sqrt(1 - s * s), 0]);

function save(repos: Repos, fact: string, over: Partial<NewMemory> = {}): Memory {
  return repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact, createdBy: "1", ...over });
}

function withVector(repos: Repos, fact: string, vector: Float32Array, over: Partial<NewMemory> = {}, model = MODEL): Memory {
  const memory = save(repos, fact, over);
  expect(repos.memories.saveEmbedding(memory, model, vector)).toBe(true);
  return memory;
}

const facts = (hits: ReadonlyArray<{ memory: Memory }>) => hits.map((hit) => hit.memory.fact);

// ---------------------------------------------------------------------------
// Lexical floor

describe("lexical floor", () => {
  test("one shared long word is enough; short words need company; a query without terms is not judged", () => {
    const venue = queryTermsOf("Where is the venue?");
    expect([...venue.words]).toEqual(["venue"]);
    expect(passesLexicalFloor(venue, "The venue is Hall B")).toBe(true);
    expect(passesLexicalFloor(venue, "Conference location is Berlin")).toBe(false);

    const car = queryTermsOf("red car big");
    expect(passesLexicalFloor(car, "Kim drives a red car")).toBe(true);
    expect(passesLexicalFloor(car, "Kim rides a red bike")).toBe(false);

    // Common words never count.
    const common = queryTermsOf("what about that thing there");
    expect([...common.words]).toEqual(["thing"]);
    expect(passesLexicalFloor(common, "What about that over there")).toBe(false);

    expect(passesLexicalFloor(queryTermsOf("?"), "anything")).toBe(true);
    expect(passesLexicalFloor(queryTermsOf("ok"), "anything")).toBe(true);
  });

  test("CJK text is compared by two-character windows, common function words removed", () => {
    const terms = queryTermsOf("下周的周会改到周三");
    expect(terms.words.size).toBe(0);
    expect(passesLexicalFloor(terms, "周会改到周三下午")).toBe(true); // 周会, 会改, 改到, 到周, 周三
    expect(passesLexicalFloor(terms, "周二举行周会")).toBe(false); // only 周会 of eight windows
    expect(passesLexicalFloor(terms, "今天天气很好")).toBe(false);
    expect(queryTermsOf("你们知道什么时候").grams.size).toBe(2); // 们知, 道什 survive; 你们, 知道, 什么, 么时, 时候 do not
  });

  // passesLexicalFloor's own comment: "A query with at most two terms needs only one of them".
  // The code asks for `Math.min(2, total)` shared terms, i.e. both terms of a two-term query.
  test("a query with two terms needs only one of them (as documented on passesLexicalFloor)", async () => {
    expect(passesLexicalFloor(queryTermsOf("Kim's cat?"), "Kim has a dog")).toBe(true);
    expect(passesLexicalFloor(queryTermsOf("群规是什么"), "群规：禁止发广告")).toBe(true);
    // What that means for automatic recall: the group's rule is not recalled for "what are the group rules".
    const repos = freshRepos();
    save(repos, "群规：禁止发广告");
    expect(facts(await recallMemories(repos, { scopeKey: GROUP_SCOPE, query: "群规是什么", related: true }))).toEqual(["群规：禁止发广告"]);
  });
});

// ---------------------------------------------------------------------------
// Recall

describe("recall", () => {
  test("automatic recall applies the floor and may return nothing; a blank query or a zero limit returns nothing", async () => {
    const repos = freshRepos();
    save(repos, "Conference location is Berlin");
    save(repos, "The venue is Hall B");
    // `related()` finds both (the trigram "ere" is in "Conference"); only the venue passes the floor.
    expect(repos.memories.related(GROUP_SCOPE, "Where is the venue?").length).toBe(2);
    expect(facts(await recallMemories(repos, { scopeKey: GROUP_SCOPE, query: "Where is the venue?", related: true }))).toEqual([
      "The venue is Hall B",
    ]);
    expect(await recallMemories(repos, { scopeKey: GROUP_SCOPE, query: "Where is the reception desk?", related: true })).toEqual([]);
    expect(await recallMemories(repos, { scopeKey: GROUP_SCOPE, query: "   ", related: true })).toEqual([]);
    expect(await recallMemories(repos, { scopeKey: GROUP_SCOPE, query: "venue", limit: 0 })).toEqual([]);
    // Another scope's memories never come back.
    expect(await recallMemories(repos, { scopeKey: OTHER, query: "Where is the venue?", related: true })).toEqual([]);
  });

  test("the semantic floor is the model's default threshold unless calibrated or overridden", async () => {
    const run = async (model: string, threshold?: number) => {
      const repos = freshRepos();
      withVector(repos, "Alpha note", at(0.9), {}, model);
      withVector(repos, "Bravo note", at(0.5), {}, model);
      withVector(repos, "Charlie note", at(0.35), {}, model);
      const hits = await recallMemories(repos, { scopeKey: GROUP_SCOPE, query: NO_WORDS, related: true, embed: async () => Q, threshold });
      expect(hits.every((hit) => !hit.lexical && hit.similarity !== undefined)).toBe(true);
      return facts(hits);
    };
    expect(await run(MODEL)).toEqual(["Alpha note", "Bravo note"]); // 0.45
    expect(await run("text-embedding-3-small")).toEqual(["Alpha note", "Bravo note", "Charlie note"]); // 0.3
    expect(await run("text-embedding-ada-002")).toEqual(["Alpha note"]); // 0.78
    expect(await run(MODEL, 0.95)).toEqual([]);
    expect(await run(MODEL, 0.3)).toEqual(["Alpha note", "Bravo note", "Charlie note"]);

    expect(DEFAULT_SIMILARITY_THRESHOLD).toBe(0.45);
    expect(defaultThresholdFor("text-embedding-3-large")).toBe(0.3);
    expect(defaultThresholdFor("gemini-embedding-001")).toBe(0.55);
    expect(defaultThresholdFor("BAAI/bge-m3")).toBe(0.55);
    expect(defaultThresholdFor("nomic-embed-text")).toBe(0.55);
    expect(defaultThresholdFor("some-new-model")).toBe(0.45);
  });

  test("lexical and semantic ranks are fused: a memory found both ways outranks a closer vector alone", async () => {
    const repos = freshRepos();
    withVector(repos, "The venue is Hall B", at(0.5));
    withVector(repos, "Alpha note", at(0.95));
    const hits = await recallMemories(repos, { scopeKey: GROUP_SCOPE, query: "Where is the venue?", related: true, embed: async () => Q });
    expect(hits.map(({ memory, lexical, similarity }) => ({ fact: memory.fact, lexical, similarity: Number(similarity?.toFixed(2)) }))).toEqual([
      { fact: "The venue is Hall B", lexical: true, similarity: 0.5 },
      { fact: "Alpha note", lexical: false, similarity: 0.95 },
    ]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  test("vectors of another scope, an expired memory or a second model are never used", async () => {
    const repos = freshRepos();
    const now = Date.now();
    withVector(repos, "Alpha note", at(0.6));
    withVector(repos, "Expired note", at(0.99), { expiresAt: now - 1 });
    withVector(repos, "Other chat's note", at(1), { scopeKey: OTHER });
    const recall = (model?: string) =>
      recallMemories(repos, { scopeKey: GROUP_SCOPE, query: NO_WORDS, related: true, embed: async () => Q, model, now });
    expect(facts(await recall())).toEqual(["Alpha note"]);
    // Two models in one scope: without a model named, vectors are not compared at all.
    withVector(repos, "Bravo note", at(0.9), {}, "other-model");
    expect(await recall()).toEqual([]);
    expect(facts(await recall(MODEL))).toEqual(["Alpha note"]);
    expect(facts(await recall("other-model"))).toEqual(["Bravo note"]);
    expect(await recall("missing-model")).toEqual([]);
  });

  describe("ranking nudges", () => {
    /** Two memories with the same vector: `b` (newer id) ranks first unless something nudges `a` ahead. */
    function pair(overA: Partial<NewMemory> = {}, overB: Partial<NewMemory> = {}) {
      const repos = freshRepos();
      const a = withVector(repos, "Alpha note", at(0.9), overA);
      const b = withVector(repos, "Bravo note", at(0.9), overB);
      const now = Date.now() + 365 * DAY;
      const order = async () => facts(await recallMemories(repos, { scopeKey: GROUP_SCOPE, query: NO_WORDS, related: true, embed: async () => Q, now }));
      return { repos, a, b, now, order };
    }

    test("without a nudge the tie goes to the newer memory", async () => {
      expect(await pair().order()).toEqual(["Bravo note", "Alpha note"]);
    });

    test("a recently touched memory moves ahead", async () => {
      const { repos, a, now, order } = pair();
      repos.memories.update(GROUP_SCOPE, a.id, { updatedAt: now });
      expect(await order()).toEqual(["Alpha note", "Bravo note"]);
    });

    test("a memory recall has used often moves ahead", async () => {
      const { repos, a, order } = pair();
      for (let i = 0; i < 10; i++) repos.memories.markUsed([a.id], a.createdAt);
      expect(await order()).toEqual(["Alpha note", "Bravo note"]);
    });

    test("an unsure memory falls behind", async () => {
      expect(await pair({}, { confidence: 0.1 }).order()).toEqual(["Alpha note", "Bravo note"]);
    });
  });

  test("a slow or failing embedding provider leaves lexical recall working within the budget", async () => {
    const repos = freshRepos();
    withVector(repos, "The venue is Hall B", at(0.9));
    const started = performance.now();
    const slow = await recallMemories(repos, {
      scopeKey: GROUP_SCOPE, query: "Where is the venue?", related: true, embed: () => new Promise(() => {}), embedBudgetMs: 30,
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(slow.map(({ memory, lexical, similarity }) => ({ fact: memory.fact, lexical, similarity }))).toEqual([
      { fact: "The venue is Hall B", lexical: true, similarity: undefined },
    ]);
    const failing = await recallMemories(repos, {
      scopeKey: GROUP_SCOPE, query: "Where is the venue?", related: true, embed: () => Promise.reject(new Error("provider down")),
    });
    expect(facts(failing)).toEqual(["The venue is Hall B"]);
    expect(failing[0]!.similarity).toBeUndefined();
    // A useless vector (all zeros) is ignored the same way.
    const zero = await recallMemories(repos, { scopeKey: GROUP_SCOPE, query: "Where is the venue?", related: true, embed: async () => new Float32Array(3) });
    expect(zero[0]!.similarity).toBeUndefined();
  });

  test("MemoryRecall scrubs the query before it leaves for the embedding provider", async () => {
    const repos = freshRepos();
    withVector(repos, "Alpha note", at(0.9));
    const sent: string[] = [];
    const embedder: MemoryEmbedder = { model: MODEL, embed: async (text) => (sent.push(text), Q) };
    const recall = new MemoryRecall({ repos, embedder: () => embedder, scrub: (text) => text.replaceAll("sk-secret-1234", "[REDACTED]") });
    expect(facts(await recall.recall({ scopeKey: GROUP_SCOPE, query: "token sk-secret-1234", related: true }))).toEqual(["Alpha note"]);
    expect(sent).toEqual(["token [REDACTED]"]);
    const none = new MemoryRecall({ repos, embedder: () => undefined, scrub: (text) => text });
    expect(await none.recall({ scopeKey: GROUP_SCOPE, query: "token", related: true })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Calibration and the vector cache

describe("similarity calibration", () => {
  function fill(repos: Repos, vectors: Float32Array[], scopeKey = OTHER, model = MODEL) {
    vectors.forEach((vector, i) => withVector(repos, `Filler fact ${i}`, vector, { scopeKey }, model));
  }
  const oneHot = (i: number, dim = 40) => {
    const v = new Float32Array(dim);
    v[i] = 1;
    return v;
  };

  test("below 30 vectors the model default applies; above it the baseline of random pairs, clamped to 0.2–0.85", () => {
    const few = freshRepos();
    fill(few, Array.from({ length: 29 }, () => at(0.9)));
    expect(new SimilarityCalibrator(few).thresholdFor(MODEL)).toBe(0.45);
    expect(new SimilarityCalibrator(few).thresholdFor("text-embedding-3-small")).toBe(0.3);

    const same = freshRepos();
    fill(same, Array.from({ length: 40 }, () => at(0.9)));
    expect(new SimilarityCalibrator(same).thresholdFor(MODEL)).toBe(0.85);

    const orthogonal = freshRepos();
    fill(orthogonal, Array.from({ length: 40 }, (_, i) => oneHot(i)));
    expect(new SimilarityCalibrator(orthogonal).thresholdFor(MODEL)).toBe(0.2);

    // Every pair shares half its direction: mean 0.5, no spread.
    const half = freshRepos();
    fill(half, Array.from({ length: 40 }, (_, i) => {
      const v = oneHot(i + 1, 42);
      v[0] = 1;
      return v;
    }));
    expect(new SimilarityCalibrator(half).thresholdFor(MODEL)).toBeCloseTo(0.5, 5);
  });

  test("a measured threshold is reused for six hours", () => {
    const repos = freshRepos();
    let clock = 1_000_000;
    const calibrator = new SimilarityCalibrator(repos, () => clock);
    fill(repos, Array.from({ length: 10 }, () => at(0.9)));
    expect(calibrator.thresholdFor(MODEL)).toBe(0.45);
    fill(repos, Array.from({ length: 30 }, () => at(0.9)));
    clock += 6 * 3_600_000 - 1;
    expect(calibrator.thresholdFor(MODEL)).toBe(0.45);
    clock += 1;
    expect(calibrator.thresholdFor(MODEL)).toBe(0.85);
  });

  test("recall uses the calibrated threshold instead of the model default", async () => {
    const repos = freshRepos();
    fill(repos, Array.from({ length: 40 }, () => at(0.9)), OTHER, "text-embedding-3-small");
    withVector(repos, "Alpha note", at(0.5), {}, "text-embedding-3-small");
    const opts = { scopeKey: GROUP_SCOPE, query: NO_WORDS, related: true, embed: async () => Q };
    expect(facts(await recallMemories(repos, opts))).toEqual(["Alpha note"]); // 0.5 ≥ 0.3
    expect(await recallMemories(repos, { ...opts, calibrator: new SimilarityCalibrator(repos) })).toEqual([]); // 0.5 < 0.85
  });
});

describe("vector cache", () => {
  test("a scope's vectors are reused while unchanged and reloaded after a new vector, an edit or a retirement", async () => {
    const repos = freshRepos();
    const cache = new MemoryVectorCache();
    const a = withVector(repos, "Alpha note", at(0.9));
    const first = cache.load(repos.memories, GROUP_SCOPE, MODEL, 3);
    expect(first.ids).toEqual([a.id]);
    expect(cache.load(repos.memories, GROUP_SCOPE, MODEL, 3)).toBe(first);

    const b = withVector(repos, "Bravo note", at(0.8));
    const second = cache.load(repos.memories, GROUP_SCOPE, MODEL, 3);
    expect(second).not.toBe(first);
    expect(second.ids).toEqual([a.id, b.id]);

    // Rewording drops the old vector at once (the trigger), so recall cannot match the old text.
    repos.memories.update(GROUP_SCOPE, a.id, { fact: "Alpha note, reworded" });
    expect(cache.load(repos.memories, GROUP_SCOPE, MODEL, 3).ids).toEqual([b.id]);
    repos.memories.retire(GROUP_SCOPE, b.id, "forgotten");
    expect(cache.load(repos.memories, GROUP_SCOPE, MODEL, 3).ids).toEqual([]);

    // Through recall: a memory saved after the first query is found by the next one.
    const opts = { scopeKey: GROUP_SCOPE, query: NO_WORDS, related: true, embed: async () => Q, cache };
    expect(await recallMemories(repos, opts)).toEqual([]);
    withVector(repos, "Charlie note", at(0.9));
    expect(facts(await recallMemories(repos, opts))).toEqual(["Charlie note"]);
  });

  test("a query of another size does not reuse vectors of the wrong length", () => {
    const repos = freshRepos();
    const cache = new MemoryVectorCache();
    withVector(repos, "Alpha note", at(0.9));
    expect(cache.load(repos.memories, GROUP_SCOPE, MODEL, 3).ids).toHaveLength(1);
    expect(cache.load(repos.memories, GROUP_SCOPE, MODEL, 4).ids).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Indexing queue

describe("MemoryIndexer", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function setup() {
    const repos = freshRepos();
    const tasks = new TaskTracker();
    const shutdown = new AbortController();
    const calls: string[] = [];
    let current: MemoryEmbedder | undefined;
    let answer: (text: string) => Promise<Float32Array | null> = async () => at(0.9);
    const use = (model: string | undefined) => {
      current = model ? { model, embed: (text) => (calls.push(text), answer(text)) } : undefined;
    };
    const indexer = new MemoryIndexer({
      repos, embedder: () => current, scrub: (text) => text.replaceAll("hunter2", "[REDACTED]"), tasks, signal: shutdown.signal,
    });
    const vectorModel = (id: number) =>
      repos.db.query<{ model: string }, [number]>("SELECT model FROM memory_embeddings WHERE memory_id = ?").get(id)?.model ?? null;
    return {
      repos, tasks, shutdown, calls, indexer, use, vectorModel,
      answer: (fn: typeof answer) => void (answer = fn),
      idle: () => tasks.idle(2_000),
    };
  }

  test("a written memory is embedded with its scrubbed text; nothing is queued without a model or after shutdown", async () => {
    const t = setup();
    t.repos.memories.onChange = (memory) => t.indexer.enqueue(memory);
    const early = save(t.repos, "Saved before any model");
    expect(t.indexer.pending).toBe(0);
    t.use(MODEL);
    const m = save(t.repos, "The wifi password is hunter2");
    await t.idle();
    expect(t.calls).toEqual(["The wifi password is [REDACTED]"]);
    expect(t.vectorModel(m.id)).toBe(MODEL);
    expect(t.vectorModel(early.id)).toBeNull();
    // A rewording is embedded again, from the new text.
    t.repos.memories.update(GROUP_SCOPE, m.id, { fact: "The wifi is open now" });
    expect(t.vectorModel(m.id)).toBeNull();
    await t.idle();
    expect(t.calls.at(-1)).toBe("The wifi is open now");
    expect(t.vectorModel(m.id)).toBe(MODEL);
    t.shutdown.abort();
    save(t.repos, "Saved during shutdown");
    expect(t.indexer.pending).toBe(0);
    expect(t.calls).toHaveLength(2);
  });

  test("a vector is not stored for a memory that was reworded, retired or whose model changed meanwhile", async () => {
    const t = setup();
    t.use(MODEL);
    const gate = deferred<Float32Array | null>();
    t.answer(() => gate.promise);
    const a = save(t.repos, "Alpha note");
    const b = save(t.repos, "Bravo note");
    t.indexer.enqueue(a);
    t.indexer.enqueue(b);
    t.indexer.enqueue(b); // queued once
    expect(t.indexer.pending).toBe(1); // `a` is in flight
    t.repos.memories.update(GROUP_SCOPE, a.id, { fact: "Alpha note, reworded" });
    t.repos.memories.retire(GROUP_SCOPE, b.id, "forgotten");
    gate.resolve(at(0.9));
    await t.idle();
    expect(t.calls).toEqual(["Alpha note"]); // `b` was skipped once retired
    expect(t.vectorModel(a.id)).toBeNull();
    expect(t.vectorModel(b.id)).toBeNull();

    const c = save(t.repos, "Charlie note");
    const slow = deferred<Float32Array | null>();
    t.answer(() => slow.promise);
    t.indexer.enqueue(c);
    t.use("new-model");
    slow.resolve(at(0.9));
    await t.idle();
    expect(t.vectorModel(c.id)).toBeNull();
  });

  test("a provider failure backs off the affected scope without hammering or wiping the queue; the next sweep retries", async () => {
    const t = setup();
    t.use(MODEL);
    const gate = deferred<Float32Array | null>();
    t.answer(() => gate.promise);
    const memories = ["Alpha note", "Bravo note", "Charlie note"].map((fact) => save(t.repos, fact));
    for (const m of memories) t.indexer.enqueue(m);
    gate.reject(new Error("429 rate limited"));
    await t.idle();
    expect(t.calls).toEqual(["Alpha note"]);
    expect(t.indexer.pending).toBe(2);
    t.answer(async () => at(0.9));
    t.indexer.sweep();
    await t.idle();
    expect(memories.map((m) => t.vectorModel(m.id))).toEqual([MODEL, MODEL, MODEL]);
  });

  test("tick sweeps when a model appears or changes and otherwise every sweep interval", async () => {
    const t = setup();
    const a = save(t.repos, "Alpha note");
    let now = 1_000_000;
    t.indexer.tick(now);
    expect(t.indexer.pending).toBe(0);
    t.use(MODEL);
    t.indexer.tick(now);
    await t.idle();
    expect(t.vectorModel(a.id)).toBe(MODEL);

    // Saved without the write hook: only a later sweep finds it.
    const b = save(t.repos, "Bravo note");
    now += SWEEP_INTERVAL_MS - 1;
    t.indexer.tick(now);
    await t.idle();
    expect(t.vectorModel(b.id)).toBeNull();
    now += 1;
    t.indexer.tick(now);
    await t.idle();
    expect(t.vectorModel(b.id)).toBe(MODEL);

    t.use("new-model");
    t.indexer.tick(now + 1);
    await t.idle();
    expect([t.vectorModel(a.id), t.vectorModel(b.id)]).toEqual(["new-model", "new-model"]);

    // Removing the model and assigning it again sweeps at once.
    t.use(undefined);
    t.indexer.tick(now + 2);
    const c = save(t.repos, "Charlie note");
    t.use("new-model");
    t.indexer.tick(now + 3);
    await t.idle();
    expect(t.vectorModel(c.id)).toBe("new-model");
  });
});
