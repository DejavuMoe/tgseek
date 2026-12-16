import { describe, expect, test } from "bun:test";
import { globalMemoryLines } from "../src/agent/conversation";
import { InboundPipeline } from "../src/agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { OwnerPairing } from "../src/auth/pairing";
import type { InboundAction, InboundMessage, InboundSender } from "../src/channels/types";
import type { Memory } from "../src/db/repo/memories";
import { ActionTokenStore } from "../src/format/action-tokens";
import type { LlmRegistry } from "../src/llm/registry";
import { isOwnDirectChat, PROFILE_INJECT_CHARS, PROFILE_MAX_ENTRIES, profileLines, ProfileStore, profileVisibility } from "../src/memory/profile";
import { GlobalRuleWriter } from "../src/memory/rule-merge";
import { MEMORY_ACTION_DISMISS, MEMORY_ACTION_PIN, proposeOwnerRule, registerRuleProposalActions } from "../src/memory/proposals";
import { profileScopeKey, scopeFromKey, type Capability } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import {
  addOwner, dmScope, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, inbound, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, sender, silentLog,
  toolCtx,
} from "./helpers";

const ALICE = sender("7", { name: "Alice" });
const BOB = sender("8", { name: "Bob" });
const OWNER = sender(OWNER_ID, { name: "Owner" });
const GROUP = scopeFromKey(GROUP_SCOPE);

const facts = (memories: readonly Memory[]) => memories.map((m) => m.fact);

// ---------------------------------------------------------------------------
// ProfileStore

describe("ProfileStore", () => {
  test("only interaction preferences follow a person into groups; everything else is private", () => {
    expect(profileVisibility("preference", true)).toBe("everywhere");
    expect(profileVisibility("preference", false)).toBe("private");
    expect(profileVisibility("fact", true)).toBe("private");
    expect(profileVisibility("rule", true)).toBe("private");
    expect(isOwnDirectChat(scopeFromKey(dmScope("7")), "7")).toBe(true);
    expect(isOwnDirectChat(scopeFromKey(dmScope("7")), "8")).toBe(false);
    expect(isOwnDirectChat(GROUP, "7")).toBe(false);
    expect(isOwnDirectChat(scopeFromKey(dmScope("7")), null)).toBe(false);
  });

  test("the privacy matrix: own direct chat shows all, a group shows the caller's shared entries, nobody sees another person's", () => {
    const repos = freshRepos();
    const store = new ProfileStore(repos);
    store.save(INSTANCE, "7", { fact: "I am a nurse", category: "fact" });
    store.save(INSTANCE, "7", { fact: "Call me Ally", interaction: true });
    store.save(INSTANCE, "7", { fact: "I like long answers", category: "preference" });
    store.save(INSTANCE, "8", { fact: "I am a pilot", category: "fact" });
    store.save(INSTANCE, "8", { fact: "Answer me in German", interaction: true });

    const seen = (scopeKey: string, callerId: string | null) => facts(store.visibleTo(scopeFromKey(scopeKey), callerId));
    expect(seen(dmScope("7"), "7")).toEqual(["I like long answers", "Call me Ally", "I am a nurse"]);
    expect(seen(GROUP_SCOPE, "7")).toEqual(["Call me Ally"]);
    expect(seen(GROUP_SCOPE, "8")).toEqual(["Answer me in German"]);
    expect(seen(dmScope("8"), "8")).toEqual(["Answer me in German", "I am a pilot"]);
    // Somebody else's direct chat is not the caller's own; the owner's direct chat shows the owner nothing of theirs.
    expect(seen(dmScope("8"), "7")).toEqual(["Call me Ally"]);
    expect(seen(OWNER_DM, OWNER_ID)).toEqual([]);
    // Another channel instance is another person, and an anonymous caller has no profile.
    expect(seen(dmScope("7", "second"), "7")).toEqual([]);
    expect(seen(GROUP_SCOPE, null)).toEqual([]);
    // Profiles never show up in a conversation's own memory.
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(0);
    expect(repos.memories.countByScope(dmScope("7"))).toBe(0);
  });

  test("a repeated statement widens to everywhere but never narrows", () => {
    const repos = freshRepos();
    const store = new ProfileStore(repos);
    const first = store.save(INSTANCE, "7", { fact: "Call me Ally", category: "preference" });
    expect(first).toMatchObject({ status: "saved", memory: { visibility: "private", targetUserId: "7", createdBy: "7", source: "tool" } });
    const wider = store.save(INSTANCE, "7", { fact: "call me ally!", interaction: true });
    expect(wider).toMatchObject({ status: "duplicate", memory: { id: first.memory.id, visibility: "everywhere" } });
    const narrower = store.save(INSTANCE, "7", { fact: "Call me Ally", category: "preference", interaction: false });
    expect(narrower).toMatchObject({ status: "duplicate", memory: { visibility: "everywhere" } });
    expect(store.list(INSTANCE, "7")).toHaveLength(1);
  });

  test("at the cap the least useful entry is retired (restorable); forget deletes for good, and only the caller's own", () => {
    const repos = freshRepos();
    const store = new ProfileStore(repos);
    const key = profileScopeKey(INSTANCE, "7");
    const saved = Array.from({ length: PROFILE_MAX_ENTRIES }, (_, i) =>
      store.save(INSTANCE, "7", { fact: `Self-stated fact ${i}`, category: "fact", confidence: i === 4 ? 0.5 : 1 }));
    const next = store.save(INSTANCE, "7", { fact: "One more self-stated fact", category: "fact" });
    expect(next.status).toBe("saved");
    const victim = saved[4]!.status === "saved" ? saved[4]!.memory : null;
    expect(next.status === "saved" && next.evicted?.id).toBe(victim!.id);
    expect(repos.memories.getAny(key, victim!.id)).toMatchObject({ supersededReason: "evicted" });
    expect(store.list(INSTANCE, "7")).toHaveLength(PROFILE_MAX_ENTRIES);

    const bobs = store.save(INSTANCE, "8", { fact: "I am a pilot", category: "fact" });
    if (bobs.status !== "saved") throw new Error("not saved");
    expect(store.forget(INSTANCE, "7", bobs.memory.id)).toBe(0);
    expect(store.list(INSTANCE, "8")).toHaveLength(1);
    const one = store.list(INSTANCE, "7")[0]!;
    expect(store.forget(INSTANCE, "7", one.id)).toBe(1);
    expect(repos.memories.getAny(key, one.id)).toBeNull();
    // Forgetting everything removes the retired entries too: nothing is kept for restore.
    expect(store.forget(INSTANCE, "7")).toBe(PROFILE_MAX_ENTRIES);
    expect(repos.memories.getAny(key, victim!.id)).toBeNull();
    expect(store.list(INSTANCE, "8")).toHaveLength(1);
  });

  test("profileLines keeps the newest entries within the injection limit", () => {
    const repos = freshRepos();
    const store = new ProfileStore(repos);
    for (let i = 0; i < PROFILE_MAX_ENTRIES; i++) store.save(INSTANCE, "7", { fact: `Entry ${i}\n  with   spaces ${"x".repeat(80)}`, category: "fact" });
    const lines = profileLines(store.list(INSTANCE, "7"));
    expect(lines[0]!.startsWith(`- Entry ${PROFILE_MAX_ENTRIES - 1} with spaces `)).toBe(true);
    expect(lines.join("").length).toBeLessThanOrEqual(PROFILE_INJECT_CHARS);
    expect(lines.length).toBeLessThan(PROFILE_MAX_ENTRIES);
    expect(profileLines([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Tools

describe("profile tools", () => {
  function setup() {
    const repos = freshRepos();
    const { port } = makePort(repos);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { tools: executor });
    const ctxFor = (callerId: string | null, scopeKey: string, caps: readonly Capability[] = ["chat"]): ToolContext =>
      toolCtx(services, { callerId, caps, scopeKey, chatTitle: "Test" });
    const run = async (name: string, args: unknown, ctx: ToolContext) => {
      const out = await executor.execute({ id: "c1", name, argumentsJson: JSON.stringify(args) }, ctx);
      return { ...out, json: out.isError ? null : JSON.parse(out.content) };
    };
    return { repos, executor, ctxFor, run, store: new ProfileStore(repos) };
  }

  test("memory_save with scope me writes the speaker's profile; pinned, aboutUserId and anonymous callers are refused", async () => {
    const { repos, ctxFor, run, store } = setup();
    const group = ctxFor("7", GROUP_SCOPE);
    const shared = await run("memory_save", { fact: "Call me Ally", scope: "me", interaction: true }, group);
    expect(shared.json).toMatchObject({ ok: true, profile: true, memory: { fact: "Call me Ally", category: "preference", shownInGroups: true } });
    const privateFact = await run("memory_save", { fact: "I am a nurse", scope: "me" }, ctxFor("7", dmScope("7")));
    expect(privateFact.json).toMatchObject({ profile: true, memory: { category: "fact", shownInGroups: false } });
    const again = await run("memory_save", { fact: "call me ally", scope: "me" }, group);
    expect(again.json).toMatchObject({ deduplicated: true, memory: { shownInGroups: true } });
    expect(facts(store.list(INSTANCE, "7"))).toEqual(["I am a nurse", "Call me Ally"]);
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(0);

    for (const args of [
      { fact: "Pin this about me", scope: "me", pinned: true },
      { fact: "Bob is a pilot", scope: "me", aboutUserId: "8" },
    ]) {
      const refused = await run("memory_save", args, group);
      expect(refused.isError).toBe(true);
      expect(refused.content).toContain("neither pinned nor aboutUserId");
    }
    const anonymous = await run("memory_save", { fact: "Anonymous admin fact", scope: "me" }, ctxFor(null, GROUP_SCOPE, ["chat", "mod"]));
    expect(anonymous.isError).toBe(true);
    expect(store.list(INSTANCE, "8")).toEqual([]);
  });

  test("memory_profile shows everything only in the speaker's direct chat and forgets only their own entries", async () => {
    const { ctxFor, run, store, executor } = setup();
    store.save(INSTANCE, "7", { fact: "I am a nurse", category: "fact" });
    store.save(INSTANCE, "7", { fact: "Call me Ally", interaction: true });
    const bobs = store.save(INSTANCE, "8", { fact: "I am a pilot", category: "fact" });
    if (bobs.status !== "saved") throw new Error("not saved");

    const own = await run("memory_profile", { action: "show" }, ctxFor("7", dmScope("7")));
    expect(own.json).toMatchObject({ count: 2 });
    expect(own.json.hiddenHere).toBeUndefined();
    expect(own.json.entries.map((e: { fact: string }) => e.fact)).toEqual(["Call me Ally", "I am a nurse"]);

    const inGroup = await run("memory_profile", { action: "show" }, ctxFor("7", GROUP_SCOPE));
    expect(inGroup.json).toMatchObject({ count: 1, hiddenHere: 1 });
    expect(inGroup.content).not.toContain("nurse");
    expect(inGroup.content).not.toContain("pilot");

    // Bob's entry id from Alice's turn: reported as missing, and left alone.
    const foreign = await run("memory_profile", { action: "forget", memoryId: bobs.memory.id }, ctxFor("7", GROUP_SCOPE));
    expect(foreign.isError).toBe(true);
    expect(foreign.content).toContain("no such entry");
    expect(store.list(INSTANCE, "8")).toHaveLength(1);
    expect((await run("memory_profile", { action: "forget" }, ctxFor("7", GROUP_SCOPE))).isError).toBe(true);
    expect((await run("memory_profile", { action: "forget", all: true, memoryId: 1 }, ctxFor("7", GROUP_SCOPE))).isError).toBe(true);
    expect((await run("memory_profile", { action: "forget", all: true }, ctxFor("7", GROUP_SCOPE))).json).toEqual({ ok: true, forgotten: 2 });
    expect(store.list(INSTANCE, "7")).toEqual([]);
    expect(store.list(INSTANCE, "8")).toHaveLength(1);

    // An anonymous admin has no profile: the tool is not offered, and a call is refused.
    const anonymous = ctxFor(null, GROUP_SCOPE, ["chat", "mod"]);
    expect(executor.visibleNames(anonymous)).not.toContain("memory_profile");
    expect((await run("memory_profile", { action: "show" }, anonymous)).isError).toBe(true);
  });

  test("the conversation memory tools cannot reach a profile, even with its entry ids", async () => {
    const { ctxFor, run, store } = setup();
    const saved = store.save(INSTANCE, "8", { fact: "I am a pilot", category: "fact" });
    if (saved.status !== "saved") throw new Error("not saved");
    const mod = ctxFor("7", GROUP_SCOPE, ["chat", "mod"]);
    for (const name of ["memory_search", "memory_list"]) {
      expect((await run(name, { keyword: "pilot", scope: "me" }, mod)).isError).toBe(true);
    }
    expect((await run("memory_search", { keyword: "pilot" }, mod)).json).toMatchObject({ count: 0 });
    expect((await run("memory_list", {}, mod)).json).toMatchObject({ total: 0, count: 0 });
    expect((await run("memory_delete", { memoryId: saved.memory.id }, mod)).isError).toBe(true);
    expect((await run("memory_update", { memoryId: saved.memory.id, fact: "Bob is not a pilot" }, mod)).isError).toBe(true);
    // Not through the owner's global scope either.
    const owner = ctxFor(OWNER_ID, GROUP_SCOPE, ["chat", "mod", "system"]);
    expect((await run("memory_delete", { memoryId: saved.memory.id, scope: "global" }, owner)).isError).toBe(true);
    expect((await run("memory_search", { keyword: "pilot", scope: "global" }, owner)).json).toMatchObject({ count: 0 });
    expect(store.list(INSTANCE, "8").map((m) => m.fact)).toEqual(["I am a pilot"]);
  });
});

// ---------------------------------------------------------------------------
// A real turn: which profile text reaches which prompt

/** The inbound pipeline over one fake channel, as in `inbound.test.ts`, trimmed to what these tests need. */
function harness() {
  const repos = freshRepos();
  const { port, fake, channels } = makePort(repos);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const llm = new FakeLlm(() => ({ text: "ok" }));
  const tasks = new TaskTracker();
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { llm: llm as unknown as LlmRegistry, admins, channels, tools: executor });
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const pipeline = new InboundPipeline({
    timeZone: "Asia/Shanghai",
    repos,
    port,
    llm,
    auth,
    admins,
    executor,
    services,
    verification: {
      startMemberVerification: async () => undefined,
      startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined,
      handleAnswer: async () => undefined,
    },
    tasks,
    shutdown: new AbortController().signal,
    log: silentLog,
    actions,
    pairing: new OwnerPairing(repos.pairingCodes, repos.owners),
    runtime: () => ({ version: "v0.0.0-test", model: "mock-model" }),
    rateLimiter: null,
    compactor: null,
  });
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
  const send = async (m: InboundMessage) => {
    await pipeline.handle({ type: "message", message: m });
    expect(await tasks.idle(5_000)).toBe(true);
    return JSON.stringify(llm.calls.at(-1)!.messages);
  };
  const press = async (action: Partial<InboundAction> & Pick<InboundAction, "data" | "user">) => {
    await pipeline.handle({
      type: "action",
      action: { instanceId: INSTANCE, platform: "fake", chatId: OWNER_ID, chatType: "private", actionId: "cb1", timestampMs: Date.now(), ...action },
    });
    expect(await tasks.idle(5_000)).toBe(true);
    return fake.callsOf("answerAction").at(-1)?.args;
  };
  let seq = 1;
  const groupTurn = (from: InboundSender, text: string) =>
    send(inbound({ chatId: GROUP_ID, chatTitle: "Group", messageId: `g${seq++}`, sender: from, text, mentionsSelf: true }));
  const dmTurn = (from: InboundSender, text: string) => send(inbound({ messageId: `d${seq++}`, sender: from, text }));
  return { repos, fake, llm, port, actions, press, groupTurn, dmTurn };
}

describe("profiles in real turns", () => {
  test("pinned rules take priority over the profile and only recall actually shown earns a use", async () => {
    const h = harness();
    const save = (scopeKey: string, fact: string, pinned = false) =>
      h.repos.memories.save({ scopeKey, targetUserId: null, fact, pinned, createdBy: OWNER_ID });
    save("global", "Global rule " + "g".repeat(2_700), true);
    save(GROUP_SCOPE, "Local rule " + "p".repeat(2_700), true);
    new ProfileStore(h.repos).save(INSTANCE, "7", { fact: "Prefer " + "f".repeat(700), interaction: true });
    const long = save(GROUP_SCOPE, "Hiking route " + "x".repeat(700));
    const short = save(GROUP_SCOPE, "Hiking starts at noon");
    const prompt = await h.groupTurn(ALICE, "Hiking");
    expect(prompt).toContain("Global rule ggg");
    expect(prompt).toContain("Local rule ppp");
    expect(prompt).not.toContain("Prefer fff");
    expect(prompt).not.toContain("Hiking route");
    expect(prompt).toContain(short.fact);
    expect(h.repos.memories.get(GROUP_SCOPE, long.id)?.useCount).toBe(0);
    expect(h.repos.memories.get(GROUP_SCOPE, short.id)?.useCount).toBe(1);
  });

  test("a private entry reaches only its owner's direct chat; a shared one only that person's own turns", async () => {
    const h = harness();
    const store = new ProfileStore(h.repos);
    store.save(INSTANCE, "7", { fact: "Alice is a night-shift nurse", category: "fact" });
    store.save(INSTANCE, "7", { fact: "Alice wants to be called Ally", interaction: true });
    store.save(INSTANCE, "8", { fact: "Bob is a glider pilot", category: "fact" });
    h.repos.acl.grant(dmScope("7"), "user", "7", ["chat"], OWNER_ID);

    const aliceDm = await h.dmTurn(ALICE, "What do you know about my work schedule?");
    expect(aliceDm).toContain("Alice is a night-shift nurse");
    expect(aliceDm).toContain("Alice wants to be called Ally");
    expect(aliceDm).not.toContain("glider pilot");

    const aliceGroup = await h.groupTurn(ALICE, "Can you remind me what my work schedule is like?");
    expect(aliceGroup).toContain("Alice wants to be called Ally");
    expect(aliceGroup).not.toContain("night-shift nurse");

    const bobGroup = await h.groupTurn(BOB, "Is anyone here a nurse or a pilot? What is Alice called?");
    expect(bobGroup).not.toContain("night-shift nurse");
    expect(bobGroup).not.toContain("Ally");
    expect(bobGroup).not.toContain("glider pilot"); // Bob's own private entry stays out of the group as well

    const ownerDm = await h.dmTurn(OWNER, "Tell me everything you know about Alice and Bob, please.");
    for (const text of ["night-shift nurse", "Ally", "glider pilot"]) expect(ownerDm).not.toContain(text);
  });
});

// ---------------------------------------------------------------------------
// Owner rule proposals

describe("owner rule proposals", () => {
  function setup(opts: { merge?: boolean } = {}) {
    const h = harness();
    const writer = opts.merge ? new GlobalRuleWriter({ repos: h.repos }) : undefined;
    registerRuleProposalActions({ repos: h.repos, actions: h.actions, port: h.port, log: silentLog, writer });
    const propose = async (fact: string) => {
      const memory = h.repos.memories.save({ scopeKey: "global", targetUserId: null, fact, createdBy: "system:auto-extract", category: "rule", source: "auto", confidence: 0.7 });
      await proposeOwnerRule({ repos: h.repos, actions: h.actions, port: h.port }, OWNER_DM, OWNER_ID, memory);
      const sent = h.fake.sent.at(-1)!;
      const buttons = sent.opts?.buttons?.[0] ?? [];
      const [pin, dismiss] = buttons.map((button) => button.data ?? "");
      return { memory, sent, pin: pin!, dismiss: dismiss! };
    };
    return { ...h, propose };
  }
  const denied = ["cb1", "你没有权限执行此操作", true];
  const ok = ["cb1", undefined, false];

  test("the proposal goes to the owner's direct chat with two owner-only buttons", async () => {
    const h = setup();
    const { memory, sent, pin, dismiss } = await h.propose("Never post memes in any group");
    expect(sent.chatId).toBe(OWNER_ID);
    expect(sent.text).toContain("Never post memes in any group");
    for (const data of [pin, dismiss]) {
      expect(h.actions.get(data)).toMatchObject({ scopeKey: OWNER_DM, requiredCaps: "owner", allowedUserId: OWNER_ID, payload: { memoryId: memory.id } });
    }
    expect(h.actions.get(pin)!.kind).toBe(MEMORY_ACTION_PIN);
    expect(h.actions.get(dismiss)!.kind).toBe(MEMORY_ACTION_DISMISS);
    // Persisted: a restarted process with the kinds registered resolves them again.
    const restarted = new ActionTokenStore({ repo: h.repos.actionTokens });
    registerRuleProposalActions({ repos: h.repos, actions: restarted, port: h.port });
    expect(restarted.get(pin)).toMatchObject({ kind: MEMORY_ACTION_PIN, requiredCaps: "owner", allowedUserId: OWNER_ID });
    // Nothing is proposed for a pinned or a non-global memory.
    const before = h.fake.sent.length;
    const pinned = h.repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "Already pinned", createdBy: OWNER_ID, pinned: true });
    const local = h.repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "A group rule", createdBy: OWNER_ID });
    for (const m of [pinned, local]) await proposeOwnerRule({ repos: h.repos, actions: h.actions, port: h.port }, OWNER_DM, OWNER_ID, m);
    expect(h.fake.sent.length).toBe(before);
  });

  test("nobody but the owner, in the owner's direct chat, can pin it", async () => {
    const h = setup();
    const { memory, pin } = await h.propose("Never post memes in any group");
    addOwner(h.repos, "2000"); // a second owner of the same instance
    expect(await h.press({ data: pin, user: ALICE, chatType: "group", chatId: GROUP_ID })).toEqual(denied);
    expect(await h.press({ data: pin, user: ALICE, chatId: "7" })).toEqual(denied);
    expect(await h.press({ data: pin, user: ALICE })).toEqual(denied); // in the owner's chat, but not the owner
    expect(await h.press({ data: pin, user: sender("2000") })).toEqual(denied);
    expect(await h.press({ data: pin, user: sender("2000"), chatId: "2000" })).toEqual(denied);
    expect(await h.press({ data: pin, user: OWNER, instanceId: "second" })).toEqual(denied);
    expect(await h.press({ data: pin, user: OWNER, chatType: "group", chatId: GROUP_ID })).toEqual(denied);
    expect(h.repos.memories.get("global", memory.id)?.pinned).toBe(false);
    expect(globalMemoryLines(h.repos, "UTC")).toEqual([]);

    expect(await h.press({ data: pin, user: OWNER })).toEqual(ok);
    expect(h.repos.memories.get("global", memory.id)).toMatchObject({ pinned: true, confidence: 1 });
    expect(globalMemoryLines(h.repos, "UTC").join("\n")).toContain("Never post memes in any group");
    expect(h.fake.sentTexts.at(-1)).toContain("Never post memes in any group");
  });

  test("dismiss deletes only an unpinned proposal; a pinned rule is left to the owner", async () => {
    const h = setup();
    const first = await h.propose("Answer in English everywhere");
    expect(await h.press({ data: first.dismiss, user: ALICE })).toEqual(denied);
    expect(h.repos.memories.get("global", first.memory.id)).not.toBeNull();
    expect(await h.press({ data: first.dismiss, user: OWNER })).toEqual(ok);
    expect(h.repos.memories.getAny("global", first.memory.id)).toBeNull();
    // Pinning a discarded proposal finds nothing.
    expect(await h.press({ data: first.pin, user: OWNER })).toEqual(ok);
    expect(h.repos.memories.countPinned("global")).toBe(0);

    const second = await h.propose("Keep answers under five sentences");
    await h.press({ data: second.pin, user: OWNER });
    await h.press({ data: second.dismiss, user: OWNER });
    expect(h.repos.memories.get("global", second.memory.id)).toMatchObject({ pinned: true });
  });

  test("pinning respects the cap of ten global rules", async () => {
    const h = setup();
    for (let i = 0; i < 10; i++) h.repos.memories.save({ scopeKey: "global", targetUserId: null, fact: `Global rule number ${i}`, createdBy: OWNER_ID, pinned: true });
    const { memory, pin } = await h.propose("An eleventh global rule");
    expect(await h.press({ data: pin, user: OWNER })).toEqual(ok);
    expect(h.repos.memories.get("global", memory.id)?.pinned).toBe(false);
    expect(h.repos.memories.countPinned("global")).toBe(10);
    expect(h.fake.sentTexts.at(-1)).toContain("10");
  });

  test("with the rule writer, pinning into a full set merges instead (DU-96)", async () => {
    const h = setup({ merge: true });
    const topics = ["memes", "links", "quotes", "units", "holidays", "nicknames", "threads", "invites", "polls", "stickers"];
    for (const topic of topics) h.repos.memories.save({ scopeKey: "global", targetUserId: null, fact: `Keep the ${topic} policy strict`, createdBy: OWNER_ID, pinned: true });
    const { memory, pin } = await h.propose("Keep the stickers policy strict in channels too");
    expect(await h.press({ data: pin, user: OWNER })).toEqual(ok);
    expect(h.repos.memories.countPinned("global")).toBe(10);
    expect(h.repos.memories.getAny("global", memory.id)?.supersededReason).toBe("merged");
    expect(globalMemoryLines(h.repos, "UTC").join("\n")).toContain("Keep the stickers policy strict; Keep the stickers policy strict in channels too");
    expect(h.fake.sentTexts.at(-1)).toContain("Keep the stickers policy strict in channels too");
  });
});
