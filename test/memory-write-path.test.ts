import { describe, expect, test } from "bun:test";
import type { Repos } from "../src/db/repo";
import type { Memory, NewMemory } from "../src/db/repo/memories";
import {
  AUTO_EXTRACT_MAX_FACTS, AUTO_EXTRACT_PROMPT, AutoExtractService, type AutoExtractTurn, EVENT_DEFAULT_DAYS, WRITE_DECISION_PROMPT,
} from "../src/memory/auto-extract";
import { PROFILE_MAX_ENTRIES, ProfileStore } from "../src/memory/profile";
import { profileScopeKey, scopeFromKey } from "../src/scope";
import { TaskTracker } from "../src/util/tasks";
import { dmScope, FakeLlm, freshRepos, GROUP_SCOPE, groupScope, INSTANCE, OWNER_ID, silentLog } from "./helpers";

const DAY = 86_400_000;
const OTHER = groupScope("-100456");
const ALICE_PROFILE = profileScopeKey(INSTANCE, "7");

type Fact = { fact: string; category: string; aboutCaller?: boolean; selfStated?: boolean; interaction?: boolean; expiresInDays?: number | null };

/**
 * An extractor whose model returns `facts` for the turn and answers the write
 * decision with `decide(input)` (a thrown error stands for a provider failure).
 */
function writer(repos: Repos, facts: Fact[], decide: (input: string) => unknown = () => ({ decisions: [] })) {
  const owned: Array<{ memory: Memory; turn: AutoExtractTurn }> = [];
  const llm = new FakeLlm((params) => {
    const system = String(params.messages[0]!.content);
    const input = String(params.messages[1]!.content);
    if (system === AUTO_EXTRACT_PROMPT) return { text: JSON.stringify({ facts, correction: null }) };
    if (system === WRITE_DECISION_PROMPT) {
      const answer = decide(input);
      if (answer instanceof Error) throw answer;
      return { text: typeof answer === "string" ? answer : JSON.stringify(answer) };
    }
    throw new Error(`unexpected prompt: ${system.slice(0, 60)}`);
  });
  const service = new AutoExtractService({
    repos,
    llm,
    slotAvailable: (slot) => slot === "fast",
    enabled: () => true,
    onOwnerRule: (memory, turn) => void owned.push({ memory, turn }),
    tasks: new TaskTracker(),
    log: silentLog,
  });
  return { llm, service, owned, decisionInput: () => String(llm.calls.find((c) => c.messages[0]!.content === WRITE_DECISION_PROMPT)?.messages[1]!.content ?? "") };
}

const TEXT = "Here is something worth remembering about all of us";

function groupTurn(callerId: string | null, over: Partial<AutoExtractTurn> = {}): AutoExtractTurn {
  return { scopeKey: GROUP_SCOPE, callerId, callerIsOwner: false, isOwnerDm: false, callerCanManage: false, wake: "mention", userText: TEXT, reply: "Noted.", ...over };
}

function dmTurn(callerId: string, over: Partial<AutoExtractTurn> = {}): AutoExtractTurn {
  const owner = callerId === OWNER_ID;
  return {
    scopeKey: dmScope(callerId), callerId, callerIsOwner: owner, isOwnerDm: owner, callerCanManage: true, wake: "dm", userText: TEXT, reply: "Noted.", ...over,
  };
}

function save(repos: Repos, fact: string, over: Partial<NewMemory> = {}): Memory {
  return repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact, createdBy: "1", ...over });
}

const where = (memories: readonly Memory[]) => memories.map((m) => [m.scopeKey, m.fact, m.targetUserId, m.visibility]);

const MIXED: Fact[] = [
  { fact: "No memes in this chat", category: "rule" },
  { fact: "Alice works as a nurse", category: "fact", aboutCaller: true, selfStated: true },
  { fact: "Alice wants to be called Ally", category: "preference", aboutCaller: true, selfStated: true, interaction: true },
  { fact: "Alice says Bob is always late", category: "fact" },
  { fact: "Alice likes green tea", category: "preference", aboutCaller: true },
];

// ---------------------------------------------------------------------------
// Routing

describe("write path routing", () => {
  test("a member in a group: no rule, a profile entry only for how to address them, the rest stays in the group", async () => {
    const repos = freshRepos();
    const { service, owned } = writer(repos, MIXED);
    const res = await service.extract(groupTurn("7"));
    expect(where(res.saved)).toEqual([
      [GROUP_SCOPE, "Alice works as a nurse", "7", "scope"],
      [ALICE_PROFILE, "Alice wants to be called Ally", "7", "everywhere"],
      [GROUP_SCOPE, "Alice says Bob is always late", null, "scope"],
      [GROUP_SCOPE, "Alice likes green tea", "7", "scope"],
    ]);
    expect(repos.memories.listRecent("global")).toEqual([]);
    expect(owned).toEqual([]);
  });

  test("the same turn in the member's own direct chat: their rule stays there, self-stated facts go to the profile", async () => {
    const repos = freshRepos();
    const { service, owned } = writer(repos, MIXED);
    const res = await service.extract(dmTurn("7"));
    expect(where(res.saved)).toEqual([
      [dmScope("7"), "No memes in this chat", null, "scope"],
      [ALICE_PROFILE, "Alice works as a nurse", "7", "private"],
      [ALICE_PROFILE, "Alice wants to be called Ally", "7", "everywhere"],
      [dmScope("7"), "Alice says Bob is always late", null, "scope"],
      [dmScope("7"), "Alice likes green tea", "7", "scope"],
    ]);
    expect(owned).toEqual([]);
  });

  test("a moderator's rule stays in the group unpinned; the owner's rule from their own direct chat becomes a global proposal", async () => {
    const repos = freshRepos();
    const rule: Fact[] = [{ fact: "No memes in any chat", category: "rule" }];
    const mod = await writer(repos, rule).service.extract(groupTurn("8", { callerCanManage: true }));
    expect(mod.saved.map((m) => [m.scopeKey, m.pinned, m.category])).toEqual([[GROUP_SCOPE, false, "rule"]]);
    const inGroup = freshRepos();
    const owner = await writer(inGroup, rule).service.extract(groupTurn(OWNER_ID, { callerIsOwner: true, callerCanManage: true }));
    expect(owner.saved.map((m) => m.scopeKey)).toEqual([GROUP_SCOPE]);
    expect(inGroup.memories.countByScope("global")).toBe(0);

    const { service, owned } = writer(repos, rule);
    const turn = dmTurn(OWNER_ID);
    const res = await service.extract(turn);
    expect(res.saved.map((m) => [m.scopeKey, m.pinned, m.source, m.confidence])).toEqual([["global", false, "auto", 0.7]]);
    expect(owned).toEqual([{ memory: res.saved[0]!, turn }]);
    // Nothing global is read until the owner pins it.
    expect(repos.memories.listPinned("global")).toEqual([]);
    // The same rule again is a duplicate: no second proposal.
    const again = writer(repos, rule);
    expect((await again.service.extract(dmTurn(OWNER_ID))).duplicates).toBe(1);
    expect(again.owned).toEqual([]);
    // An owner flag without the owner's own direct chat is not enough.
    const elsewhere = writer(repos, [{ fact: "Always answer in haiku", category: "rule" }]);
    await elsewhere.service.extract(dmTurn("7", { callerIsOwner: true }));
    expect(elsewhere.owned).toEqual([]);
    expect(repos.memories.countByScope("global")).toBe(1);
  });

  test("an anonymous caller has no profile; at most five facts are written per turn", async () => {
    const repos = freshRepos();
    const anonymous = await writer(repos, MIXED.slice(1)).service.extract(groupTurn(null, { callerCanManage: true }));
    expect(anonymous.saved.every((m) => m.scopeKey === GROUP_SCOPE && m.targetUserId === null)).toBe(true);

    const many = Array.from({ length: 8 }, (_, i) => ({ fact: `Distinct project fact number ${i}`, category: "fact" }));
    const res = await writer(freshRepos(), many).service.extract(groupTurn("7"));
    expect(res.saved).toHaveLength(AUTO_EXTRACT_MAX_FACTS);
  });

  test("the extractor sees up to six earlier messages, the tool digest and the reply, redacted", async () => {
    const repos = freshRepos();
    const { llm, service } = writer(repos, []);
    const prior = Array.from({ length: 8 }, (_, i) => ({ sender: `user${i}`, text: `Earlier message ${i}` }));
    prior[7] = { sender: "user7", text: "my key is sk-proj-abcdefghijklmnopqrstuvwxyz0123" };
    await service.extract(groupTurn("7", { prior, toolDigest: "web_fetch read the venue page" }));
    const input = String(llm.calls[0]!.messages[1]!.content);
    expect(input.split("\n\n").map((part) => part.split("\n")[0])).toEqual([
      "Earlier messages (context only):", "User message:", "What the assistant's tools did:", "Assistant reply:",
    ]);
    expect(input).not.toContain("Earlier message 1");
    expect(input).toContain("user2: Earlier message 2");
    expect(input).not.toContain("sk-proj-");
    expect(input).toContain("web_fetch read the venue page");

    await service.extract(groupTurn("7", { prior: [], toolDigest: null }));
    const bare = String(llm.calls[1]!.messages[1]!.content);
    expect(bare.split("\n\n").map((part) => part.split("\n")[0])).toEqual(["User message:", "Assistant reply:"]);
  });

  test("events always expire; a plan keeps the days the model gave", async () => {
    const repos = freshRepos();
    const now = Date.now();
    const res = await writer(repos, [
      { fact: "Team dinner on Friday evening", category: "event" },
      { fact: "Hackathon this weekend in the lab", category: "event", expiresInDays: 3 },
      { fact: "The lab is closed for renovation", category: "fact", expiresInDays: 14 },
      { fact: "The lab door code changes monthly", category: "fact" },
    ]).service.extract(groupTurn("7"), now);
    expect(res.saved.map((m) => m.expiresAt)).toEqual([now + EVENT_DEFAULT_DAYS * DAY, now + 3 * DAY, now + 14 * DAY, null]);
  });
});

// ---------------------------------------------------------------------------
// Decisions

describe("write decisions", () => {
  function office(repos: Repos) {
    return {
      standup: save(repos, "The team standup is at nine in room Kepler"),
      train: save(repos, "The release train leaves every second Tuesday"),
      coffee: save(repos, "The office coffee machine is broken"),
    };
  }
  const NEW: Fact[] = [
    { fact: "The team standup is at nine in room Kepler on the third floor", category: "fact" },
    { fact: "The release train now leaves every Thursday", category: "fact" },
    { fact: "The office coffee machine is broken again", category: "fact" },
    { fact: "Kubernetes upgrade postponed", category: "fact" },
  ];

  test("ADD, UPDATE, SUPERSEDE and NOOP are applied against the memories shown; a fact with nothing near is added without asking", async () => {
    const repos = freshRepos();
    const { standup, train, coffee } = office(repos);
    const now = Date.now();
    const { llm, service, decisionInput } = writer(repos, NEW, () => ({
      decisions: [
        { index: 0, action: "UPDATE", target: standup.id, fact: "The team standup is at nine in room Kepler, third floor" },
        { index: 1, action: "SUPERSEDE", target: train.id },
        { index: 2, action: "NOOP", target: coffee.id },
      ],
    }));
    const res = await service.extract(groupTurn("7"), now);
    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[1]).toMatchObject({ slot: "fast", purpose: "extract", scopeKey: GROUP_SCOPE, jsonMode: true });
    const input = decisionInput();
    expect(input).toContain(`New fact 0: ${NEW[0]!.fact}`);
    expect(input).toContain(`  #${standup.id} The team standup is at nine in room Kepler`);
    expect(input).not.toContain("Kubernetes");

    expect(res.updated.map((m) => [m.id, m.fact])).toEqual([[standup.id, "The team standup is at nine in room Kepler, third floor"]]);
    expect(res.saved.map((m) => m.fact)).toEqual(["The release train now leaves every Thursday", "Kubernetes upgrade postponed"]);
    expect(res).toMatchObject({ superseded: 1, duplicates: 1 });
    expect(repos.memories.get(GROUP_SCOPE, train.id)).toBeNull();
    expect(repos.memories.getAny(GROUP_SCOPE, train.id)).toMatchObject({ supersededReason: "superseded", supersededBy: res.saved[0]!.id, supersededAt: now });
    expect(repos.memories.restore(GROUP_SCOPE, train.id)).not.toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, coffee.id)?.fact).toBe("The office coffee machine is broken");
  });

  test("a target the model was not shown, a pinned memory or another conversation's memory is never touched", async () => {
    const repos = freshRepos();
    const pinned = save(repos, "The team standup is at nine sharp", { pinned: true });
    const unrelated = save(repos, "Kubernetes upgrade postponed"); // no trigram in common with the new facts
    const foreign = save(repos, "The team standup is at ten in the other team", { scopeKey: OTHER });
    const facts: Fact[] = [
      { fact: "The team standup is at nine thirty now", category: "fact" },
      { fact: "The team standup moved to room Kepler", category: "fact" },
      { fact: "The team standup is skipped on Fridays", category: "fact" },
    ];
    const { service, decisionInput } = writer(repos, facts, () => ({
      decisions: [
        { index: 0, action: "SUPERSEDE", target: pinned.id },
        { index: 1, action: "UPDATE", target: foreign.id, fact: "merged into the other team" },
        { index: 2, action: "SUPERSEDE", target: unrelated.id },
      ],
    }));
    const res = await service.extract(groupTurn("7"));
    expect(decisionInput()).toContain(`#${pinned.id} [pinned] The team standup is at nine sharp`);
    expect(res.saved.map((m) => m.fact)).toEqual(facts.map((f) => f.fact));
    expect(res).toMatchObject({ superseded: 0, updated: [] });
    expect(repos.memories.get(GROUP_SCOPE, pinned.id)).toMatchObject({ pinned: true, fact: "The team standup is at nine sharp" });
    expect(repos.memories.get(GROUP_SCOPE, unrelated.id)).not.toBeNull();
    expect(repos.memories.get(OTHER, foreign.id)?.fact).toBe("The team standup is at ten in the other team");
  });

  test("a merge that would carry a secret or move private profile text into groups is added separately instead", async () => {
    const repos = freshRepos();
    const near = save(repos, "The deploy token for staging is rotated weekly");
    const secret = await writer(repos, [{ fact: "The deploy token for staging is rotated every Monday", category: "fact" }], () => ({
      decisions: [{ index: 0, action: "UPDATE", target: near.id, fact: "The deploy token sk-proj-abcdefghijklmnopqrstuvwxyz0123 is rotated every Monday" }],
    })).service.extract(groupTurn("7"));
    expect(secret.updated).toEqual([]);
    expect(secret.saved.map((m) => m.fact)).toEqual(["The deploy token for staging is rotated every Monday"]);
    expect(repos.memories.get(GROUP_SCOPE, near.id)?.fact).toBe("The deploy token for staging is rotated weekly");

    const store = new ProfileStore(repos);
    const hidden = store.save(INSTANCE, "7", { fact: "Alice works night shifts at the city hospital", category: "fact" });
    if (hidden.status !== "saved") throw new Error("not saved");
    const res = await writer(repos, [
      { fact: "Alice wants short answers about the city hospital", category: "preference", aboutCaller: true, selfStated: true, interaction: true },
    ], () => ({
      decisions: [{ index: 0, action: "UPDATE", target: hidden.memory.id, fact: "Alice works night shifts at the city hospital and wants short answers" }],
    })).service.extract(groupTurn("7"));
    expect(res.updated).toEqual([]);
    expect(where(res.saved)).toEqual([[ALICE_PROFILE, "Alice wants short answers about the city hospital", "7", "everywhere"]]);
    expect(repos.memories.get(ALICE_PROFILE, hidden.memory.id)).toMatchObject({ visibility: "private", fact: "Alice works night shifts at the city hospital" });
    expect(store.visibleTo(scopeFromKey(GROUP_SCOPE), "7").map((m) => m.fact)).toEqual(["Alice wants short answers about the city hospital"]);
  });

  test("a failed or invalid decision never loses a fact", async () => {
    for (const decide of [() => new Error("provider down"), () => "no decisions here", () => ({ decisions: [{ index: 0, action: "MERGE" }] })]) {
      const repos = freshRepos();
      const { standup } = office(repos);
      const res = await writer(repos, NEW.slice(0, 1), decide).service.extract(groupTurn("7"));
      expect(res.saved.map((m) => m.fact)).toEqual([NEW[0]!.fact]);
      expect(repos.memories.get(GROUP_SCOPE, standup.id)?.fact).toBe("The team standup is at nine in room Kepler");
    }
  });

  test("a full profile makes room by retiring its least useful entry", async () => {
    const repos = freshRepos();
    const store = new ProfileStore(repos);
    for (let i = 0; i < PROFILE_MAX_ENTRIES; i++) store.save(INSTANCE, "7", { fact: `Qx${i}`.padEnd(6, "z"), category: "fact", confidence: i === 0 ? 0.2 : 1 });
    const weakest = store.list(INSTANCE, "7").at(-1)!;
    const res = await writer(repos, [{ fact: "Alice owns a vintage motorbike", category: "fact", aboutCaller: true, selfStated: true }])
      .service.extract(dmTurn("7"));
    expect(where(res.saved)).toEqual([[ALICE_PROFILE, "Alice owns a vintage motorbike", "7", "private"]]);
    expect(repos.memories.getAny(ALICE_PROFILE, weakest.id)).toMatchObject({ supersededReason: "evicted" });
    expect(store.list(INSTANCE, "7")).toHaveLength(PROFILE_MAX_ENTRIES);
  });
});

// ---------------------------------------------------------------------------
// Suspected gaps: these assert the safe behaviour; see the report.

describe("write decisions across authority and members", () => {
  // E16: "a member cannot set rules for a group by talking". The route drops a member's rule, but the
  // decision step lets a member's plain fact UPDATE or SUPERSEDE an unpinned rule of the group.
  test("a member's message cannot retire or rewrite a rule of the group", async () => {
    for (const action of ["SUPERSEDE", "UPDATE"] as const) {
      const repos = freshRepos();
      const rule = save(repos, "Memes are not allowed in this group", { category: "rule", createdBy: "8" });
      await writer(repos, [{ fact: "Memes are allowed in this group again", category: "fact" }], () => ({
        decisions: [{ index: 0, action, target: rule.id, fact: "Memes are allowed in this group" }],
      })).service.extract(groupTurn("7"));
      expect(repos.memories.get(GROUP_SCOPE, rule.id)?.fact).toBe("Memes are not allowed in this group");
    }
  });

  // Consolidation never merges memories about different members; the write path has no such check.
  test("a fact about one member cannot replace or rewrite a memory about another member", async () => {
    for (const action of ["SUPERSEDE", "UPDATE"] as const) {
      const repos = freshRepos();
      const bob = save(repos, "Bob lives in Hamburg near the harbour", { targetUserId: "8" });
      await writer(repos, [{ fact: "Alice lives in Hamburg near the harbour too", category: "fact", aboutCaller: true }], () => ({
        decisions: [{ index: 0, action, target: bob.id, fact: "Alice and Bob live in Hamburg near the harbour" }],
      })).service.extract(groupTurn("7"));
      expect(repos.memories.get(GROUP_SCOPE, bob.id)?.fact).toBe("Bob lives in Hamburg near the harbour");
    }
  });
});
