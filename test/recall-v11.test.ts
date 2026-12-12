/**
 * Recall by meaning and earlier work in the prompt (v0.6.6: RM-1, RM-2).
 *
 * Episodes and lessons are found by words and by vectors (merged by rank), fall back to words alone without an
 * embedding model, and an episode reaches a prompt only for the person whose work it was, in the conversation it
 * happened in, and only while that person still holds the authority it ran under.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Repos } from "../src/db/repo";
import type { NewEpisode } from "../src/db/repo/episodes";
import { LessonStore } from "../src/learning/lessons";
import {
  EPISODE_RECALL_HINT, EPISODE_RECALL_LIMIT, EPISODE_RECALL_TITLE, EpisodeRecall, mayRecallEpisode, type EpisodeReader,
} from "../src/memory/episode-recall";
import { MemoryRecall, type MemoryEmbedder } from "../src/memory/search";
import { SemanticIndex, SemanticRecall } from "../src/memory/semantic";
import { messageTextOf } from "../src/llm/types";
import { TaskTracker } from "../src/util/tasks";
import { GROUP_SCOPE, groupScope, inbound, makePort, OWNER_ID, sender, silentLog } from "./helpers";
import { closeAll, ledgerSetup, storeEpisode, T0 } from "./learning-helpers";

afterEach(closeAll);

const ALICE = "7";
const BOB = "8";
const OTHER_CHAT = groupScope("-100456");
const MEMBER_AUTHORITY = { owner: false, caps: ["chat"] };

/** A model that understands three concepts: it puts a text on the axis of the concept it mentions. */
function conceptEmbedder(opts: { model?: string; fail?: () => boolean } = {}): MemoryEmbedder & { calls: string[] } {
  const calls: string[] = [];
  const axes: Array<[RegExp, number]> = [[/deploy|ship|publish|release/i, 0], [/invoice|billing|payment/i, 1], [/holiday|vacation/i, 2]];
  return {
    model: opts.model ?? "fake-embed",
    calls,
    embed: async (text) => {
      calls.push(text);
      if (opts.fail?.()) return null;
      const v = new Float32Array(4);
      const hit = axes.find(([re]) => re.test(text));
      v[hit ? hit[1] : 3] = 1;
      return v;
    },
  };
}

function episodeIn(repos: Repos, over: Partial<NewEpisode>) {
  return storeEpisode(repos, { scopeKey: GROUP_SCOPE, laneKey: `${GROUP_SCOPE}#${ALICE}`, callerId: ALICE, authority: MEMBER_AUTHORITY, ...over });
}

function world(opts: { embedder?: MemoryEmbedder; mode?: "off" | "summary" | "outline" } = {}) {
  const s = ledgerSetup();
  const { repos } = s;
  const embedder = { current: opts.embedder };
  const recall = new MemoryRecall({ repos, embedder: () => embedder.current, scrub: (t) => t });
  const semantic = new SemanticRecall({ repos, recall });
  const tasks = new TaskTracker();
  const shutdown = new AbortController();
  const index = new SemanticIndex({ repos, embedder: () => embedder.current, scrub: (t) => t, tasks, signal: shutdown.signal, log: silentLog });
  const mode = { current: opts.mode ?? ("summary" as const) };
  const episodeRecall = new EpisodeRecall({ repos, semantic, mode: () => mode.current, timeZone: "Asia/Shanghai" });
  return { ...s, embedder, recall, semantic, tasks, index, mode, episodeRecall, stop: () => shutdown.abort() };
}

const alice = (over: Partial<EpisodeReader> = {}): EpisodeReader => ({ id: ALICE, isOwner: false, caps: new Set(["chat"]), ...over });

describe("RM-1: earlier work in the prompt", () => {
  test("a related episode of the same person in the same conversation is noted, at most two, with the hint", async () => {
    const w = world();
    for (let i = 0; i < 3; i++) {
      episodeIn(w.repos, { title: `Weekly release notes ${i}`, request: "Write the weekly release notes", result: `Notes ${i} written`, endedAt: T0 - i * 86_400_000 });
    }
    episodeIn(w.repos, { title: "Holiday planning", request: "Plan the summer vacation", result: "Plan made" });
    const out = await w.episodeRecall.forTurn({ scopeKey: GROUP_SCOPE, caller: alice(), query: "please write the weekly release notes again", now: T0 });
    expect(out.ids).toHaveLength(EPISODE_RECALL_LIMIT);
    const lines = out.section!.split("\n");
    expect(lines[0]).toBe(EPISODE_RECALL_TITLE);
    expect(lines[1]).toBe(EPISODE_RECALL_HINT);
    expect(lines[1]).toContain("Only your own past work in this conversation. Call session_search if you need the details.");
    expect(lines.slice(2)).toHaveLength(2);
    for (const line of lines.slice(2)) expect(line).toMatch(/^- \d{4}-\d{2}-\d{2} — Weekly release notes \d: Notes \d written$/);
    expect(out.section).not.toContain("Holiday");
    // Using an episode is counted.
    expect(w.repos.episodes.getById(out.ids[0]!)!.useCount).toBe(1);
  });

  test("another person's episode and another conversation's episode are never noted", async () => {
    const w = world();
    episodeIn(w.repos, { callerId: BOB, laneKey: `${GROUP_SCOPE}#${BOB}`, title: "Bob's release notes", request: "Write the weekly release notes", result: "Bob's done" });
    episodeIn(w.repos, { scopeKey: OTHER_CHAT, laneKey: `${OTHER_CHAT}#${ALICE}`, title: "Release notes elsewhere", request: "Write the weekly release notes", result: "Elsewhere done" });
    const out = await w.episodeRecall.forTurn({ scopeKey: GROUP_SCOPE, caller: alice(), query: "write the weekly release notes", now: T0 });
    expect(out).toEqual({ ids: [], section: null });
    // The same query from the owner of those records finds only their own in their own conversation.
    const bob = await w.episodeRecall.forTurn({ scopeKey: GROUP_SCOPE, caller: alice({ id: BOB }), query: "write the weekly release notes", now: T0 });
    expect(bob.section).toContain("Bob's release notes");
    expect(bob.section).not.toContain("elsewhere");
  });

  test("an episode whose authority is more than the caller holds now is never noted; an unknown authority is an owner's", async () => {
    const w = world();
    episodeIn(w.repos, { title: "Moderated release", request: "Write the weekly release notes", result: "Done as moderator", authority: { owner: false, caps: ["chat", "mod"] } });
    episodeIn(w.repos, { title: "Owner release", request: "Write the weekly release notes", result: "Done as owner", authority: { owner: true, caps: ["chat"] } });
    episodeIn(w.repos, { title: "Unrecorded release", request: "Write the weekly release notes", result: "No record", authority: undefined as never });
    const query = { scopeKey: GROUP_SCOPE, query: "write the weekly release notes", now: T0 };
    // A member who is no longer a moderator or an owner.
    expect((await w.episodeRecall.forTurn({ ...query, caller: alice() })).section).toBeNull();
    // Still a moderator: the moderated one only.
    const mod = await w.episodeRecall.forTurn({ ...query, caller: alice({ caps: new Set(["chat", "mod"]) }) });
    expect(mod.section).toContain("Moderated release");
    expect(mod.section).not.toContain("Owner release");
    expect(mod.section).not.toContain("Unrecorded release");
    // An owner reads their own, whatever the record says.
    const owner = await w.episodeRecall.forTurn({ ...query, caller: alice({ isOwner: true, caps: new Set(["chat"]) }) });
    expect(owner.ids).toHaveLength(2);
    expect(owner.section).toContain("Owner release");
  });

  test("the rule: no caller id, no episode, another scope", () => {
    const w = world();
    const e = w.repos.episodes.getById(episodeIn(w.repos, { title: "x" }).id)!;
    expect(mayRecallEpisode(alice(), GROUP_SCOPE, e)).toBe(true);
    expect(mayRecallEpisode(alice({ id: null }), GROUP_SCOPE, e)).toBe(false);
    expect(mayRecallEpisode(alice({ id: BOB }), GROUP_SCOPE, e)).toBe(false);
    expect(mayRecallEpisode(alice(), OTHER_CHAT, e)).toBe(false);
  });

  test("episodeMode off, an anonymous caller, a short message or no related episode give nothing", async () => {
    const w = world();
    episodeIn(w.repos, { title: "Release notes", request: "Write the weekly release notes", result: "Done" });
    const base = { scopeKey: GROUP_SCOPE, caller: alice(), query: "write the weekly release notes", now: T0 };
    expect((await w.episodeRecall.forTurn(base)).section).toContain("Release notes");
    w.mode.current = "off";
    expect(await w.episodeRecall.forTurn(base)).toEqual({ ids: [], section: null });
    w.mode.current = "summary";
    expect((await w.episodeRecall.forTurn({ ...base, caller: alice({ id: null }) })).section).toBeNull();
    expect((await w.episodeRecall.forTurn({ ...base, query: "ok" })).section).toBeNull();
    expect((await w.episodeRecall.forTurn({ ...base, query: "what is the weather like in Lisbon" })).section).toBeNull();
  });

  test("the inbound turn carries the note in the last, volatile system layer; a random remark and episodeMode off carry none", async () => {
    const h = await inboundHarness();
    episodeIn(h.repos, { title: "Weekly release notes", request: "Write the weekly release notes", result: "Notes written" });
    await h.send(inbound({ chatId: "-100123", chatTitle: "测试群", messageId: "1", sender: sender(ALICE, { name: "Alice" }), text: "@tgseek_bot please write the weekly release notes", mentionsSelf: true }));
    const system = h.llm.calls[0]!.messages.filter((m) => m.role === "system").map((m) => messageTextOf(m.content));
    expect(system.at(-1)).toContain(`${EPISODE_RECALL_TITLE}\n${EPISODE_RECALL_HINT}\n- `);
    expect(system.at(-1)).toContain("Weekly release notes: Notes written");
    expect(system.slice(0, -1).join("\n")).not.toContain(EPISODE_RECALL_TITLE);

    h.mode.current = "off";
    await h.send(inbound({ chatId: "-100123", chatTitle: "测试群", messageId: "2", sender: sender(ALICE, { name: "Alice" }), text: "@tgseek_bot please write the weekly release notes", mentionsSelf: true }));
    const again = h.llm.calls[1]!.messages.filter((m) => m.role === "system").map((m) => messageTextOf(m.content)).join("\n");
    expect(again).not.toContain(EPISODE_RECALL_TITLE);
  });
});

/** The inbound pipeline with the real episode recall. */
async function inboundHarness() {
  const { InboundPipeline } = await import("../src/agent/inbound");
  const { AdminCache, AuthService, OwnerDirectory } = await import("../src/auth");
  const { createToolExecutor } = await import("../src/tools");
  const { FakeLlm, makeServices, freshRepos } = await import("./helpers");
  const repos = freshRepos();
  const { port, channels } = makePort(repos);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const llm = new FakeLlm(() => ({ text: "ok" }));
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { llm: llm as never, admins, channels, tools: executor });
  const tasks = new TaskTracker();
  const mode = { current: "summary" as "off" | "summary" | "outline" };
  const recall = new MemoryRecall({ repos, embedder: () => undefined, scrub: (t) => t });
  const episodeRecall = new EpisodeRecall({ repos, semantic: new SemanticRecall({ repos, recall }), mode: () => mode.current, timeZone: "Asia/Shanghai" });
  const pipeline = new InboundPipeline({
    timeZone: "Asia/Shanghai", repos, port, llm, auth, admins, executor, services,
    verification: { startMemberVerification: async () => {}, startJoinRequestVerification: async () => {}, cancelOnLeave: async () => {}, handleAnswer: async () => {} },
    tasks, shutdown: new AbortController().signal, log: silentLog, runtime: () => ({ version: "v0.0.0-test", model: "mock-model" }),
    rateLimiter: null, compactor: null, episodeRecall,
  } as never);
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
  const send = async (message: ReturnType<typeof inbound>) => {
    await pipeline.handle({ type: "message", message });
    expect(await tasks.idle(5_000)).toBe(true);
  };
  return { repos, llm, send, mode };
}

describe("RM-2: episodes by meaning", () => {
  test("every new episode and every written or reworded lesson gets a vector, off the reply path", async () => {
    const w = world({ embedder: conceptEmbedder() });
    w.index.attach();
    const e = episodeIn(w.repos, { title: "Ship the app", request: "Deploy it", result: "Shipped" });
    const { lesson } = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Always publish on Friday.", origin: "owner", source: "admin" });
    expect(await w.tasks.idle(2_000)).toBe(true);
    expect(w.repos.episodes.embeddingModels(GROUP_SCOPE, ALICE)).toEqual(["fake-embed"]);
    expect(w.repos.episodes.embeddingVectors(GROUP_SCOPE, ALICE, "fake-embed").map((r) => r.id)).toEqual([e.id]);
    expect(w.repos.lessons.embeddingVectors([lesson.id], "fake-embed")).toHaveLength(1);
    // Rewording a lesson drops its vector (a trigger) and queues a new one.
    w.repos.lessons.update(lesson.id, { text: "Invoice every Monday." });
    expect(await w.tasks.idle(2_000)).toBe(true);
    expect(w.repos.lessons.embeddingVectors([lesson.id], "fake-embed")).toHaveLength(1);
    expect(w.embedder.current!.model).toBe("fake-embed");
    w.stop();
  });

  test("an episode that says it in other words is found by its vector; one on another subject is not", async () => {
    const w = world({ embedder: conceptEmbedder() });
    w.index.attach();
    const shipped = episodeIn(w.repos, { title: "Ship the app", request: "Deploy to production", result: "Shipped it" });
    episodeIn(w.repos, { title: "Holiday plan", request: "Plan the vacation", result: "Planned" });
    expect(await w.tasks.idle(2_000)).toBe(true);
    // "publish" shares no word with the stored text but means the same.
    const hits = await w.semantic.episodes({ scopeKey: GROUP_SCOPE, callerId: ALICE, query: "publish the new version", limit: 5, related: true, now: T0 });
    expect(hits.map((h) => h.episode.id)).toEqual([shipped.id]);
    expect(hits[0]).toMatchObject({ lexical: false });
    expect(hits[0]!.similarity).toBeGreaterThan(0.9);
    w.stop();
  });

  test("an episode found by both words and meaning ranks above one found by words alone", async () => {
    const w = world({ embedder: conceptEmbedder() });
    w.index.attach();
    const both = episodeIn(w.repos, { title: "Release the app", request: "Release the new version", result: "Released" });
    const wordsOnly = episodeIn(w.repos, { title: "Version numbers", request: "Explain the version numbers", result: "Explained" });
    expect(await w.tasks.idle(2_000)).toBe(true);
    const hits = await w.semantic.episodes({ scopeKey: GROUP_SCOPE, callerId: ALICE, query: "release the new version", limit: 5, related: true, now: T0 });
    expect(hits[0]!.episode.id).toBe(both.id);
    expect(hits.map((h) => h.episode.id)).toContain(wordsOnly.id);
    w.stop();
  });

  test("without an embedding model, or when it fails, the word index alone answers", async () => {
    const w = world();
    const e = episodeIn(w.repos, { title: "Release notes", request: "Write the weekly release notes", result: "Done" });
    const query = { scopeKey: GROUP_SCOPE, callerId: ALICE, query: "weekly release notes", limit: 3, related: true, now: T0 } as const;
    expect((await w.semantic.episodes(query)).map((h) => h.episode.id)).toEqual([e.id]);
    // A model assigned but erroring: still the same answer, no throw.
    let failing = false;
    const embedder = conceptEmbedder({ fail: () => failing });
    w.embedder.current = embedder;
    w.index.attach();
    episodeIn(w.repos, { title: "Another one", request: "Something else entirely", result: "Fine" });
    expect(await w.tasks.idle(2_000)).toBe(true);
    failing = true;
    expect((await w.semantic.episodes({ ...query, query: "weekly release notes please" })).map((h) => h.episode.id)).toEqual([e.id]);
    // Vectors of another model are not compared.
    w.embedder.current = conceptEmbedder({ model: "other-model" });
    expect((await w.semantic.episodes(query)).map((h) => h.episode.id)).toEqual([e.id]);
    w.stop();
  });

  test("meaning never crosses a person or a conversation, and the authority check runs before the cut", async () => {
    const w = world({ embedder: conceptEmbedder() });
    w.index.attach();
    episodeIn(w.repos, { callerId: BOB, laneKey: `${GROUP_SCOPE}#${BOB}`, title: "Ship the app", request: "Deploy", result: "Bob shipped" });
    episodeIn(w.repos, { scopeKey: OTHER_CHAT, laneKey: `${OTHER_CHAT}#${ALICE}`, title: "Ship the app", request: "Deploy", result: "Elsewhere" });
    const own = episodeIn(w.repos, { title: "Ship the app", request: "Deploy", result: "Alice shipped" });
    const higher = episodeIn(w.repos, { title: "Ship the app", request: "Deploy", result: "As moderator", authority: { owner: false, caps: ["chat", "mod"] } });
    expect(await w.tasks.idle(2_000)).toBe(true);
    const hits = await w.semantic.episodes({
      scopeKey: GROUP_SCOPE, callerId: ALICE, query: "publish", limit: 1, related: true, now: T0,
      allow: (episode) => mayRecallEpisode(alice(), GROUP_SCOPE, episode),
    });
    expect(hits.map((h) => h.episode.id)).toEqual([own.id]);
    expect(hits.map((h) => h.episode.id)).not.toContain(higher.id);
    w.stop();
  });
});

describe("RM-2: the date window is applied before the vector cut", () => {
  /** One recent episode (the lowest id) behind more older episodes than the vector depth, all equally close in meaning. */
  function crowded() {
    const w = world({ embedder: conceptEmbedder() });
    w.index.attach();
    const recent = episodeIn(w.repos, { title: "Ship the app", request: "Deploy to production", result: "Recent", endedAt: T0 - 86_400_000 });
    for (let i = 0; i < 45; i++) {
      episodeIn(w.repos, { title: "Ship the app", request: "Deploy to production", result: `Old ${i}`, endedAt: T0 - 60 * 86_400_000 - i });
    }
    return { w, recent };
  }

  test("a recent match is not lost behind older vectors", async () => {
    const { w, recent } = crowded();
    expect(await w.tasks.idle(5_000)).toBe(true);
    const hits = await w.semantic.episodes({ scopeKey: GROUP_SCOPE, callerId: ALICE, query: "publish", limit: 3, from: T0 - 7 * 86_400_000, now: T0 });
    expect(hits.map((h) => h.episode.id)).toEqual([recent.id]);
    w.stop();
  });

  test("session_search with sinceDays finds it through the tool", async () => {
    const { w, recent } = crowded();
    expect(await w.tasks.idle(5_000)).toBe(true);
    const { createToolExecutor } = await import("../src/tools");
    const { makeServices, toolCtx } = await import("./helpers");
    const executor = createToolExecutor(silentLog);
    const { port } = makePort(w.repos);
    const services = makeServices(w.repos, port, { tools: executor });
    services.semanticRecall = w.semantic;
    const ctx = toolCtx(services, { callerId: ALICE, scopeKey: GROUP_SCOPE, caps: ["chat"] });
    const realNow = Date.now;
    Date.now = () => T0;
    try {
      const out = await executor.execute({ id: "c1", name: "session_search", argumentsJson: JSON.stringify({ query: "publish", sinceDays: 7 }) }, ctx);
      expect(out.isError).toBe(false);
      expect((JSON.parse(out.content) as { episodes: Array<{ episodeId: number }> }).episodes.map((e) => e.episodeId)).toEqual([recent.id]);
    } finally {
      Date.now = realNow;
    }
    w.stop();
  });
});

describe("RM-2: lessons by meaning", () => {
  test("a lesson that says what the message is about in other words is picked, and a plain one without a word match is not", async () => {
    const w = world({ embedder: conceptEmbedder() });
    w.index.attach();
    const store = new LessonStore({ repos: w.repos, ledger: w.ledger, mode: () => "auto", toolExists: () => true, log: silentLog, now: w.clock.now });
    const { lesson: deploy } = w.repos.lessons.add({ kind: "chat", scopeKey: GROUP_SCOPE, text: "Announce each deploy in the channel first.", origin: "moderator", source: "turn", confidence: 0.5 });
    const { lesson: other } = w.repos.lessons.add({ kind: "chat", scopeKey: GROUP_SCOPE, text: "Use the holiday calendar for planning.", origin: "moderator", source: "turn", confidence: 0.5 });
    expect(await w.tasks.idle(2_000)).toBe(true);
    const scope = { scopeKey: GROUP_SCOPE, callerId: ALICE, includeGlobal: false };
    const similar = await w.semantic.lessonSimilarities({ candidates: store.candidatesFor(scope), query: "how do we publish releases" });
    expect([...similar.keys()]).toEqual([deploy.id]);
    // With the meaning the deploy lesson outranks the other one for the same confidence; both are carried (two lines fit).
    const picked = store.forTurn({ ...scope, query: "how do we publish releases", semantic: similar });
    expect(picked.ids[0]).toBe(deploy.id);
    expect(picked.ids).toContain(other.id);
    // Without an embedding model nothing is computed and the words decide as before.
    w.embedder.current = undefined;
    expect((await w.semantic.lessonSimilarities({ candidates: store.candidatesFor(scope), query: "how do we publish releases" })).size).toBe(0);
    w.stop();
  });

  test("rank fusion: a lesson ranked well by words and by meaning outranks one that only a single ranking likes; without meaning the words decide", () => {
    const w = world();
    const store = new LessonStore({ repos: w.repos, ledger: w.ledger, mode: () => "auto", toolExists: () => true, log: silentLog, now: w.clock.now });
    const add = (text: string) => w.repos.lessons.add({ kind: "chat", scopeKey: GROUP_SCOPE, text, origin: "moderator", source: "turn", confidence: 0.6 }).lesson;
    const both = add("alpha beta");
    const wordsOnly = add("alpha beta gamma");
    const meaningOnly = add("unrelated phrasing entirely");
    const scope = { scopeKey: GROUP_SCOPE, callerId: ALICE, includeGlobal: false, query: "alpha beta gamma delta" };
    // Words: wordsOnly (3 of 4 terms) first, both (2 of 4) second. Meaning: meaningOnly first, both second.
    const semantic = new Map([[meaningOnly.id, 0.95], [both.id, 0.8]]);
    expect(store.forTurn({ ...scope, semantic }).ids[0]).toBe(both.id);
    // Without meaning (no embedding slot) the words decide, exactly as before.
    const lexical = store.forTurn(scope).ids;
    expect(lexical[0]).toBe(wordsOnly.id);
    expect(lexical[1]).toBe(both.id);
  });
});
